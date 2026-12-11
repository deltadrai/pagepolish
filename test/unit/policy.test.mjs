import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkPath, decidePermission } from '../../src/agent/policy.mjs';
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
