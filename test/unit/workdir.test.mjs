import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { diffWorkdir, isRisky, prepareWorkdir, RISKY_LINE } from '../../src/workdir.mjs';
import { readTree, tmpDir } from '../helpers.mjs';

const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');
const mode = (p) => fs.statSync(p).mode & 0o7777;
const tree = (dir) => Object.fromEntries(Object.entries(readTree(dir)).map(([k, v]) => [k, v.toString('utf8')]));

// A site folder with what must not reach the agent next to what must.
function source() {
  const from = tmpDir('from-');
  const put = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(from, rel)), { recursive: true });
    fs.writeFileSync(path.join(from, rel), content);
  };
  put('index.html', '<h1>hi</h1>\n');
  put('img/logo.svg', '<svg/>');
  put('team x/plan ü.html', '<p>plan</p>');
  put('.git/config', 'secret');
  put('.env', 'SECRET=1');
  put('img/.hidden', 'x');
  const outside = tmpDir('outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(from, 'steal.html'));
  fs.symlinkSync(outside, path.join(from, 'linked'));
  return from;
}

test('prepareWorkdir copies the site without dotfiles or links, group-writable', async () => {
  const from = source();
  const base = path.join(tmpDir('base-'), 'runs');
  const { dir, snapshot } = await prepareWorkdir({ base, from, files: null });
  assert.equal(path.dirname(dir), base);
  assert.deepEqual(tree(dir), {
    'index.html': '<h1>hi</h1>\n',
    'img/logo.svg': '<svg/>',
    'team x/plan ü.html': '<p>plan</p>',
  });
  assert.deepEqual(Object.fromEntries(snapshot), {
    'img/logo.svg': sha1('<svg/>'),
    'index.html': sha1('<h1>hi</h1>\n'),
    'team x/plan ü.html': sha1('<p>plan</p>'),
  });
  assert.equal(mode(dir), 0o2770);
  assert.equal(mode(path.join(dir, 'img')), 0o2770);
  assert.equal(mode(path.join(dir, 'index.html')), 0o660);
  assert.equal(mode(path.join(dir, 'team x', 'plan ü.html')), 0o660);

  const second = await prepareWorkdir({ base, from, files: null });
  assert.notEqual(second.dir, dir, 'every round gets a fresh directory');
});

test('prepareWorkdir with a file list copies only those', async () => {
  const from = source();
  const base = tmpDir('base-');
  const { dir, snapshot } = await prepareWorkdir({ base, from, files: ['team x/plan ü.html', 'img/logo.svg'] });
  assert.deepEqual(tree(dir), { 'team x/plan ü.html': '<p>plan</p>', 'img/logo.svg': '<svg/>' });
  assert.deepEqual([...snapshot.keys()].sort(), ['img/logo.svg', 'team x/plan ü.html']);
  assert.equal(mode(path.join(dir, 'team x')), 0o2770);
});

test('prepareWorkdir refuses list entries that leave the folder, are dotfiles, links or missing', async () => {
  const from = source();
  const base = tmpDir('base-');
  for (const bad of ['../x', '/etc/passwd', '.env', 'img/.hidden', '.git/config', 'steal.html', 'linked/secret.txt', 'missing.html', 'img', '']) {
    await assert.rejects(prepareWorkdir({ base, from, files: [bad] }), Error, `refuses ${JSON.stringify(bad)}`);
  }
});

test('diffWorkdir sees modified, added, deleted, dotfiles and special files', async () => {
  const from = source();
  const { dir, snapshot } = await prepareWorkdir({ base: tmpDir('base-'), from, files: null });
  const before = await diffWorkdir(dir, snapshot);
  assert.deepEqual(before, { modified: [], added: [], deleted: [], dotfiles: [], special: [] });

  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hello</h1>\n');
  fs.writeFileSync(path.join(dir, 'team x', 'plan ü.html'), '<p>plan</p>', 'utf8'); // rewritten, same content
  fs.writeFileSync(path.join(dir, 'new.html'), 'new');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'deep.css'), 'a{}');
  fs.rmSync(path.join(dir, 'img', 'logo.svg'));
  fs.writeFileSync(path.join(dir, '.secret'), 'x');
  fs.writeFileSync(path.join(dir, 'img', '.x'), 'x');
  fs.mkdirSync(path.join(dir, '.hidden', 'inner'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.hidden', 'inner', 'page.html'), 'x');
  fs.symlinkSync('/etc/passwd', path.join(dir, 'passwd.html'));
  fs.symlinkSync('/etc', path.join(dir, 'sub', 'etc'));
  execFileSync('mkfifo', [path.join(dir, 'pipe')]);

  assert.deepEqual(await diffWorkdir(dir, snapshot), {
    modified: ['index.html'],
    added: ['new.html', 'sub/deep.css'],
    deleted: ['img/logo.svg'],
    dotfiles: ['.hidden', '.secret', 'img/.x'],
    special: ['passwd.html', 'pipe', 'sub/etc'],
  });
});

test('diffWorkdir: a file replaced by a link is special and deleted', async () => {
  const from = source();
  const { dir, snapshot } = await prepareWorkdir({ base: tmpDir('base-'), from, files: null });
  fs.rmSync(path.join(dir, 'index.html'));
  fs.symlinkSync('/etc/hostname', path.join(dir, 'index.html'));
  const diff = await diffWorkdir(dir, snapshot);
  assert.deepEqual(diff.special, ['index.html']);
  assert.deepEqual(diff.deleted, ['index.html']);
  assert.deepEqual(diff.modified, []);
});

test('isRisky', () => {
  assert.equal(isRisky('<p>a</p>', '<p>b</p>'), false);
  assert.equal(isRisky('<p>a</p>', '<p>a</p>\n<script>x()</script>'), true);
  assert.equal(isRisky('<script src="a.js"></script>', '<script src="a.js"></script>'), false);
  assert.equal(isRisky('', '<a href="https://evil.example">x</a>'), true);
  assert.equal(isRisky('<p>a</p>', '<p>a</p>\n<iframe src="x.html"></iframe>'), true);
  assert.equal(isRisky('<p>a</p>', '<p onclick="x()">a</p>'), true);
  assert.equal(isRisky('<div\n  class="a">', '<div\nonmouseover="x()"\n  class="a">'), true, 'a handler at the start of a line');
  assert.equal(isRisky('<a href="b.html">b</a>', '<a href="javascript:alert(1)">b</a>'), true);
  assert.equal(isRisky('a\r\nb', 'b\r\na'), false, 'moving lines around adds nothing');
  assert.equal(RISKY_LINE.test('<EMBED src=x>'), true);
});
