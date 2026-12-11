import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkPath, decidePermission, fsRead, fsWrite } from '../../src/agent/policy.mjs';
import { tmpDir } from '../helpers.mjs';

// A workdir with a site in it, next to a directory the agent must not reach.
function setup() {
  const base = fs.realpathSync(tmpDir());
  const w = path.join(base, 'work');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(w, 'img'), { recursive: true });
  fs.mkdirSync(path.join(w, '.git'));
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(w, 'index.html'), '<h1>hi</h1>\n');
  fs.writeFileSync(path.join(w, '.git', 'config'), 'secret');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  return { base, w, outside };
}

test('checkPath accepts what is inside the workdir', () => {
  const { w } = setup();
  assert.equal(checkPath(w, 'index.html'), path.join(w, 'index.html'));
  assert.equal(checkPath(w, path.join(w, 'index.html')), path.join(w, 'index.html'));
  assert.equal(checkPath(w, 'img/new/page.html'), path.join(w, 'img/new/page.html'), 'a file that does not exist yet');
  assert.equal(checkPath(w, 'img/../index.html'), path.join(w, 'index.html'));
  assert.equal(checkPath(w, '.'), w, 'the workdir itself');
  assert.equal(checkPath(w, w), w);
});

test('checkPath rejects escapes, dotfiles and junk', () => {
  const { w, base } = setup();
  assert.equal(checkPath(w, '../x'), null);
  assert.equal(checkPath(w, '..'), null);
  assert.equal(checkPath(w, 'img/../../x'), null);
  assert.equal(checkPath(w, '/etc/passwd'), null);
  assert.equal(checkPath(w, `${w}-evil/x`), null, 'a sibling that shares the prefix');
  assert.equal(checkPath(w, path.join(base, 'outside', 'secret.txt')), null);
  assert.equal(checkPath(w, 'img/.hidden'), null);
  assert.equal(checkPath(w, '.git/config'), null);
  assert.equal(checkPath(w, '.hidden/x/y'), null);
  assert.equal(checkPath(w, 'index.html\0.png'), null);
  assert.equal(checkPath(w, ''), null);
  for (const p of [undefined, null, 5, {}, ['index.html']]) assert.equal(checkPath(w, p), null);
  assert.equal(checkPath(path.join(base, 'missing'), 'x'), null, 'a workdir that does not exist');
});

test('checkPath follows symlinks before it judges', () => {
  const { w, outside, base } = setup();
  fs.symlinkSync(outside, path.join(w, 'evil'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(w, 'steal.txt'));
  fs.symlinkSync(path.join(w, 'img'), path.join(w, 'ok'));
  fs.symlinkSync(path.join(w, '.git'), path.join(w, 'dotlink'));
  fs.symlinkSync(path.join(base, 'nowhere'), path.join(w, 'dangling'));
  fs.symlinkSync('loop', path.join(w, 'loop'));
  assert.equal(checkPath(w, 'evil/secret.txt'), null, 'through a directory link');
  assert.equal(checkPath(w, 'evil/new.txt'), null, 'a new file through a directory link');
  assert.equal(checkPath(w, 'evil'), null);
  assert.equal(checkPath(w, 'steal.txt'), null, 'a file link');
  assert.equal(checkPath(w, 'dotlink/config'), null, 'a link into a dotdirectory');
  assert.equal(checkPath(w, 'dangling'), null);
  assert.equal(checkPath(w, 'loop'), null);
  assert.equal(checkPath(w, 'ok/a.png'), path.join(w, 'ok/a.png'), 'a link that stays inside');
});

test('checkPath works when the workdir is itself reached through a symlink', () => {
  const { w, base } = setup();
  const alias = path.join(base, 'alias');
  fs.symlinkSync(w, alias);
  assert.equal(checkPath(alias, 'index.html'), path.join(alias, 'index.html'));
  assert.equal(checkPath(alias, path.join(w, 'index.html')), path.join(alias, 'index.html'), 'named by its real path');
  assert.equal(checkPath(alias, '../outside/secret.txt'), null);
});

const req = (kind, p, extra = {}) => ({
  sessionId: 's1',
  toolCall: { toolCallId: 'c1', kind, title: 't', ...(p === null ? {} : { locations: [{ path: p }] }), ...extra },
  options: [
    { optionId: 'a', name: 'Allow', kind: 'allow_once' },
    { optionId: 'aa', name: 'Always', kind: 'allow_always' },
    { optionId: 'r', name: 'Reject', kind: 'reject_once' },
    { optionId: 'rr', name: 'Never', kind: 'reject_always' },
  ],
});
const chosen = (d) => d.outcome.outcome === 'selected' ? d.outcome.optionId : d.outcome.outcome;

test('decidePermission allows edits inside, rejects execute and outside', () => {
  const { w } = setup();
  assert.equal(chosen(decidePermission(req('edit', 'index.html'), w)), 'a');
  assert.equal(chosen(decidePermission(req('read', path.join(w, 'index.html')), w)), 'a');
  assert.equal(chosen(decidePermission(req('search', 'img'), w)), 'a');
  assert.equal(chosen(decidePermission(req('execute', 'index.html'), w)), 'r');
  assert.equal(chosen(decidePermission(req('read', '/etc/hostname'), w)), 'r');
  assert.equal(chosen(decidePermission(req('edit', '.git/config'), w)), 'r');
  assert.equal(chosen(decidePermission(req('fetch', null), w)), 'r');
  for (const kind of ['delete', 'move', 'other', 'switch_mode', 'bogus', undefined, null, 5]) {
    assert.equal(chosen(decidePermission(req(kind, 'index.html'), w)), 'r', String(kind));
  }
});

test('decidePermission wants locations for read and edit, and checks every one', () => {
  const { w } = setup();
  assert.equal(chosen(decidePermission(req('edit', null), w)), 'r');
  assert.equal(chosen(decidePermission(req('read', null, { locations: [] }), w)), 'r');
  assert.equal(chosen(decidePermission(req('search', null), w)), 'a');
  assert.equal(chosen(decidePermission(req('think', null, { locations: null }), w)), 'a');
  const two = req('edit', 'index.html');
  two.toolCall.locations.push({ path: '/etc/passwd' });
  assert.equal(chosen(decidePermission(two, w)), 'r');
  const bad = req('search', null, { locations: [{ path: '../x' }] });
  assert.equal(chosen(decidePermission(bad, w)), 'r');
  assert.equal(chosen(decidePermission(req('edit', 'index.html', { locations: { path: 'index.html' } }), w)), 'r');
  assert.equal(chosen(decidePermission(req('edit', 'index.html', { locations: [{}] }), w)), 'r');
  assert.equal(chosen(decidePermission(req('edit', 'index.html', { locations: [null] }), w)), 'r');
});

test('decidePermission looks at the files a diff names', () => {
  const { w } = setup();
  const inside = req('edit', 'index.html', { content: [{ type: 'diff', path: 'index.html', oldText: 'a', newText: 'b' }] });
  assert.equal(chosen(decidePermission(inside, w)), 'a');
  const outside = req('edit', 'index.html', { content: [{ type: 'diff', path: '/etc/passwd', newText: 'b' }] });
  assert.equal(chosen(decidePermission(outside, w)), 'r');
  const text = req('edit', 'index.html', { content: [{ type: 'content', content: { type: 'text', text: 'x' } }] });
  assert.equal(chosen(decidePermission(text, w)), 'a');
});

test('decidePermission picks options by kind, with fallbacks', () => {
  const { w } = setup();
  const only = (...kinds) => ({ ...req('edit', 'index.html'), options: kinds.map((kind, i) => ({ optionId: `o${i}`, name: kind, kind })) });
  assert.equal(chosen(decidePermission(only('allow_always', 'reject_always'), w)), 'o0', 'allow_always when there is no allow_once');
  assert.equal(chosen(decidePermission(only('reject_always', 'allow_once', 'allow_always'), w)), 'o1', 'allow_once first');
  assert.equal(chosen(decidePermission(only('reject_always'), w)), 'o0', 'allowed, but nothing to allow with: reject');
  assert.equal(chosen(decidePermission(only('allow_once'), w)), 'o0');
  const denied = (kinds) => ({ ...req('execute', 'index.html'), options: kinds.map((kind, i) => ({ optionId: `o${i}`, name: kind, kind })) });
  assert.equal(chosen(decidePermission(denied(['allow_once', 'reject_always']), w)), 'o1', 'reject_always when there is no reject_once');
  assert.equal(chosen(decidePermission(denied(['allow_once', 'allow_always']), w)), 'cancelled');
  assert.deepEqual(decidePermission(denied([]), w), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(decidePermission({}, w), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(decidePermission(null, w), { outcome: { outcome: 'cancelled' } });
});

test('fsRead reads inside the workdir only', () => {
  const { w, outside } = setup();
  fs.writeFileSync(path.join(w, 'lines.txt'), 'one\ntwo\nthree\nfour\n');
  assert.deepEqual(fsRead({ path: 'index.html' }, w), { content: '<h1>hi</h1>\n' });
  assert.deepEqual(fsRead({ path: path.join(w, 'lines.txt') }, w), { content: 'one\ntwo\nthree\nfour\n' });
  assert.deepEqual(fsRead({ path: 'lines.txt', line: 2, limit: 2 }, w), { content: 'two\nthree\n' });
  assert.deepEqual(fsRead({ path: 'lines.txt', line: 3 }, w), { content: 'three\nfour\n' });
  assert.deepEqual(fsRead({ path: 'lines.txt', limit: 1 }, w), { content: 'one\n' });
  assert.deepEqual(fsRead({ path: 'lines.txt', line: null, limit: null }, w), { content: 'one\ntwo\nthree\nfour\n' });
  assert.deepEqual(fsRead({ path: 'lines.txt', line: 9 }, w), { content: '' });
  assert.throws(() => fsRead({ path: 'lines.txt', line: -1 }, w), /invalid line/);
  assert.throws(() => fsRead({ path: 'lines.txt', limit: 'x' }, w), /invalid limit/);
  assert.throws(() => fsRead({ path: '../outside/secret.txt' }, w), /not allowed/);
  assert.throws(() => fsRead({ path: path.join(outside, 'secret.txt') }, w), /not allowed/);
  assert.throws(() => fsRead({ path: '.git/config' }, w), /not allowed/);
  assert.throws(() => fsRead({}, w), /not allowed/);
  assert.throws(() => fsRead({ path: 'missing.html' }, w), /ENOENT/);
  assert.throws(() => fsRead({ path: 'img' }, w), /not a file/);
});

test('fsRead refuses files over 10 MiB', () => {
  const { w } = setup();
  fs.writeFileSync(path.join(w, 'big.bin'), Buffer.alloc(10 * 1024 * 1024 + 1));
  assert.throws(() => fsRead({ path: 'big.bin' }, w), /too large/);
  fs.writeFileSync(path.join(w, 'edge.bin'), Buffer.alloc(10 * 1024 * 1024, 'a'));
  assert.equal(fsRead({ path: 'edge.bin' }, w).content.length, 10 * 1024 * 1024);
});

test('fsWrite writes inside the workdir, creating directories', () => {
  const { w, outside } = setup();
  assert.equal(fsWrite({ path: 'index.html', content: 'new' }, w), null);
  assert.equal(fs.readFileSync(path.join(w, 'index.html'), 'utf8'), 'new');
  assert.equal(fsWrite({ path: path.join(w, 'a/b/c.html'), content: 'deep' }, w), null);
  assert.equal(fs.readFileSync(path.join(w, 'a/b/c.html'), 'utf8'), 'deep');
  assert.deepEqual(fs.readdirSync(w).sort(), ['.git', 'a', 'img', 'index.html'], 'no temporary files left');
  assert.throws(() => fsWrite({ path: '../outside/x.txt', content: 'x' }, w), /not allowed/);
  assert.throws(() => fsWrite({ path: '.git/config', content: 'x' }, w), /not allowed/);
  assert.throws(() => fsWrite({ path: '.new/x', content: 'x' }, w), /not allowed/);
  assert.ok(!fs.existsSync(path.join(w, '.new')));
  assert.throws(() => fsWrite({ path: 'a/../../outside/y.txt', content: 'x' }, w), /not allowed/);
  assert.throws(() => fsWrite({ path: 'x.txt', content: 5 }, w), /content/);
  assert.throws(() => fsWrite({ path: 'img', content: 'x' }, w), /directory/);
  assert.deepEqual(fs.readdirSync(outside), ['secret.txt']);
});

test('fsWrite keeps the mode of an existing file and never writes through a link', () => {
  const { w, outside } = setup();
  fs.chmodSync(path.join(w, 'index.html'), 0o755);
  fsWrite({ path: 'index.html', content: 'x' }, w);
  assert.equal(fs.statSync(path.join(w, 'index.html')).mode & 0o777, 0o755);

  fs.writeFileSync(path.join(w, 'real.txt'), 'original');
  fs.symlinkSync(path.join(w, 'real.txt'), path.join(w, 'link.txt'));
  fsWrite({ path: 'link.txt', content: 'changed' }, w);
  assert.equal(fs.readFileSync(path.join(w, 'real.txt'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(w, 'link.txt'), 'utf8'), 'changed');
  assert.ok(!fs.lstatSync(path.join(w, 'link.txt')).isSymbolicLink());

  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(w, 'steal.txt'));
  assert.throws(() => fsWrite({ path: 'steal.txt', content: 'pwned' }, w), /not allowed/);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
});
