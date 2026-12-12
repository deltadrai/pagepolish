import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyChanges, diffWorkdir, isRisky, newWorkdirName, prepareWorkdir, readRegular, riskyFindings } from '../../src/workdir.mjs';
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

test('prepareWorkdir with a name: the same path every time, nothing left from before', async () => {
  const from = tmpDir('site-');
  fs.writeFileSync(path.join(from, 'index.html'), 'x');
  const base = tmpDir('work-');
  const name = newWorkdirName();
  assert.match(name, /^w-[A-Za-z0-9_-]{24}$/);
  const { dir } = await prepareWorkdir({ base, from, name });
  assert.equal(dir, path.join(base, name));
  assert.equal(fs.statSync(dir).mode & 0o7777, 0o2770);
  fs.writeFileSync(path.join(dir, 'left-over.html'), 'y');
  const again = await prepareWorkdir({ base, from, name });
  assert.equal(again.dir, dir);
  assert.deepEqual(fs.readdirSync(dir), ['index.html']);
  for (const bad of ['../w-aaaaaaaaaaaaaaaaaaaaaa', 'w-short', 'x-aaaaaaaaaaaaaaaaaaaaaa', 'w-aaaaaaaaaaaaaaaa/b']) {
    await assert.rejects(prepareWorkdir({ base, from, name: bad }), /invalid workdir name/);
  }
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
  assert.deepEqual(before, { modified: [], added: [], deleted: [], dotfiles: [], special: [], limit: null });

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
    limit: null,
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

// The agent writes the workdir and the server reads what changed into
// memory: a file over 10 MiB is not read but refused like a special file.
test('diffWorkdir: a file over 10 MiB is special, not read', async () => {
  const from = source();
  const { dir, snapshot } = await prepareWorkdir({ base: tmpDir('base-'), from, files: null });
  const MAX = 10 * 1024 * 1024;
  fs.writeFileSync(path.join(dir, 'limit.txt'), '');
  fs.truncateSync(path.join(dir, 'limit.txt'), MAX); // sparse: no disk used
  fs.writeFileSync(path.join(dir, 'huge.txt'), '');
  fs.truncateSync(path.join(dir, 'huge.txt'), MAX + 1);
  fs.truncateSync(path.join(dir, 'index.html'), 2 * 1024 * 1024 * 1024);
  const diff = await diffWorkdir(dir, snapshot);
  assert.deepEqual(diff.added, ['limit.txt']);
  assert.deepEqual(diff.special, ['huge.txt', 'index.html']);
  assert.deepEqual(diff.modified, []);
});

// The descriptor's own size counts, not an earlier lstat: what is opened is what is read.
test('readRegular with a limit refuses a larger file unread', async () => {
  const dir = tmpDir('read-');
  const sparse = (name, size) => {
    fs.writeFileSync(path.join(dir, name), '');
    fs.truncateSync(path.join(dir, name), size);
    return path.join(dir, name);
  };
  assert.equal((await readRegular(sparse('at.bin', 1024), 1024)).length, 1024);
  await assert.rejects(readRegular(sparse('over.bin', 1025), 1024), (e) => e.code === 'EFBIG');
  await assert.rejects(readRegular(sparse('huge.bin', 4 * 1024 * 1024 * 1024), 1024), (e) => e.code === 'EFBIG');
  assert.equal((await readRegular(path.join(dir, 'over.bin'))).length, 1025, 'no limit by default');
});

// All that changed is read into memory: past 50 MiB or 500 files in total
// the rest is special, and `limit` says why.
test('diffWorkdir: more than 50 MiB of changed files in total', async () => {
  const from = source();
  const { dir, snapshot } = await prepareWorkdir({ base: tmpDir('base-'), from, files: null });
  const MiB = 1024 * 1024;
  for (const name of ['a.bin', 'b.bin', 'c.bin', 'd.bin', 'e.bin']) {
    fs.writeFileSync(path.join(dir, name), '');
    fs.truncateSync(path.join(dir, name), 9 * MiB);
  }
  fs.truncateSync(path.join(dir, 'index.html'), 6 * MiB); // modified: 51 MiB
  fs.writeFileSync(path.join(dir, 'z.txt'), 'small, but past the limit');
  const diff = await diffWorkdir(dir, snapshot);
  assert.deepEqual(diff.added, ['a.bin', 'b.bin', 'c.bin', 'd.bin', 'e.bin']);
  assert.deepEqual(diff.modified, []);
  assert.deepEqual(diff.special, ['index.html', 'z.txt']);
  assert.match(diff.limit, /more than 50 MiB/);
});

// Given the folder the workdir was copied from, deleted files and what
// modified files were count too, by their size: their content is not read.
test('diffWorkdir: deleted files and the old size of modified ones count, unread', async () => {
  const MiB = 1024 * 1024;
  const sized = (dir, names, size) => names.forEach((name) => {
    fs.writeFileSync(path.join(dir, name), '');
    fs.truncateSync(path.join(dir, name), size);
  });
  const from = source();
  sized(from, ['a.bin', 'b.bin', 'c.bin'], 9 * MiB);
  sized(from, ['m1.bin', 'm2.bin', 'm3.bin'], 9 * MiB);
  sized(from, ['old.bin'], 11 * MiB);
  const { dir, snapshot } = await prepareWorkdir({ base: tmpDir('base-'), from, files: null });
  for (const name of ['a.bin', 'b.bin', 'c.bin']) fs.rmSync(path.join(dir, name));
  for (const name of ['m1.bin', 'm2.bin', 'm3.bin', 'old.bin']) fs.writeFileSync(path.join(dir, name), 'x');
  for (const name of ['a.bin', 'b.bin', 'c.bin', 'm1.bin', 'm2.bin', 'm3.bin', 'old.bin']) fs.chmodSync(path.join(from, name), 0);

  const diff = await diffWorkdir(dir, snapshot, from);
  assert.deepEqual(diff.modified, ['m1.bin', 'm2.bin', 'm3.bin'], 'in name order: 27 MiB');
  assert.deepEqual(diff.deleted, ['a.bin', 'b.bin'], '45 MiB');
  assert.deepEqual(diff.special, ['c.bin', 'old.bin'], 'past 50 MiB; over 10 MiB before');
  assert.match(diff.limit, /more than 50 MiB/);
  const small = await diffWorkdir(dir, new Map([...snapshot].filter(([rel]) => !/^[abc]\.bin$/.test(rel))), from);
  assert.deepEqual([small.special, small.limit], [['old.bin'], null]);
});

test('diffWorkdir: more than 500 changed files', async () => {
  const from = source();
  const { dir, snapshot } = await prepareWorkdir({ base: tmpDir('base-'), from, files: null });
  const name = (i) => `n${String(i).padStart(3, '0')}.txt`;
  fs.writeFileSync(path.join(dir, 'index.html'), 'changed');
  for (let i = 1; i < 500; i++) fs.writeFileSync(path.join(dir, name(i)), 'x');
  const full = await diffWorkdir(dir, snapshot);
  assert.equal(full.added.length + full.modified.length, 500);
  assert.deepEqual([full.special, full.limit], [[], null], '500 is still fine');

  fs.writeFileSync(path.join(dir, name(500)), 'x');
  const over = await diffWorkdir(dir, snapshot);
  assert.deepEqual([over.added.length, over.modified], [499, ['index.html']], 'in name order');
  assert.deepEqual(over.special, [name(500)]);
  assert.match(over.limit, /more than 500 changed files/);
});

test('applyChanges writes, creates and deletes files', async () => {
  const dir = tmpDir('target-');
  fs.writeFileSync(path.join(dir, 'a.html'), 'old');
  fs.writeFileSync(path.join(dir, 'gone.html'), 'bye');
  const refused = await applyChanges(dir, [
    { path: 'a.html', data: Buffer.from('new') },
    { path: 'sub dir/b ü.html', data: Buffer.from('added') },
    { path: 'gone.html', data: null },
  ]);
  assert.equal(refused, null);
  assert.deepEqual(tree(dir), { 'a.html': 'new', 'sub dir/b ü.html': 'added' });
  assert.equal((await readRegular(path.join(dir, 'a.html'))).toString(), 'new');
});

test('applyChanges refuses a path through a symlink of the target and writes nothing', async () => {
  const dir = tmpDir('target-');
  const outside = tmpDir('outside-');
  fs.writeFileSync(path.join(dir, 'a.html'), 'old');
  fs.writeFileSync(path.join(outside, 'secret.html'), 'secret');
  fs.symlinkSync(outside, path.join(dir, 'link'));
  fs.symlinkSync(path.join(outside, 'secret.html'), path.join(dir, 'file-link.html'));
  for (const bad of [
    { path: 'link/x.html', data: Buffer.from('x') },
    { path: 'file-link.html', data: Buffer.from('x') },
    { path: 'link/secret.html', data: null },
  ]) {
    assert.equal(await applyChanges(dir, [{ path: 'a.html', data: Buffer.from('new') }, bad]), bad.path);
    assert.equal(fs.readFileSync(path.join(dir, 'a.html'), 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(outside), ['secret.html']);
    assert.equal(fs.readFileSync(path.join(outside, 'secret.html'), 'utf8'), 'secret');
  }
  await assert.rejects(readRegular(path.join(dir, 'file-link.html')));
});

test('isRisky: the floor catches added code and embeds', () => {
  const adds = (snippet) => isRisky('a.html', '<p>a</p>', `<p>a</p>${snippet}`);
  for (const snippet of [
    '<script>x()</script>', '<SCRIPT src="a.js"></SCRIPT>',
    '<img src=x onerror="a()">', '<img src=x\tONERROR = "a()">', '<a/onclick="x()">', '<a href="b.html"onclick="x()">', '<img src="a.png" onerror\n="a()">',
    '<a href="javascript:alert(1)">', '<a href="java\tscript:x">', '<a href="&#106;avascript:x">', '<a href="java&#x73;cript:x">', '<a href="&#X6A;avascript:x">',
    '<iframe src="x.html"></iframe>', '<frame src="x.html">', '<object data="x">', '<EMBED src=x>',
  ]) assert.equal(adds(snippet), true, snippet);
  assert.equal(isRisky('lib/app.js', 'let a = 1;\n', 'let a = 2;\n'), true, 'a changed .js file');
  assert.equal(isRisky('x.MJS', 'a', 'b'), true);
  assert.equal(isRisky('x.cjs', 'a', 'b'), true);
});

test('isRisky: the floor lets text, layout and plain links pass', () => {
  assert.equal(isRisky('a.html', '<p>a</p>', '<p>b</p>'), false);
  assert.equal(isRisky('a.html', '<p>a</p>', '<p>a</p><section id="x"><p>new</p></section>'), false, 'id= is no handler');
  assert.equal(isRisky('a.html', '<p>a</p>', '<p>a</p><a href="https://example.com/">x</a>'), false, 'a plain link is for the reviewer');
  assert.equal(isRisky('a.html', '<script src="a.js"></script><p>a</p>', '<script src="a.js"></script><p>b</p>'), false, 'an unchanged script');
  assert.equal(isRisky('a.html', '<p onclick="a()">a</p>', '<p onclick="a()">b</p>'), false, 'an existing handler kept');
  assert.equal(isRisky('a.html', '<p>a</p>', '<p>Mehr über İstanbul, a=1, conditions online</p>'), false);
  assert.equal(isRisky('lib/app.js', 'let a = 1;\n', 'let a = 1;\n'), false, 'an unchanged .js file');
  assert.equal(isRisky('style.css', 'a { color: red }', 'a { color: blue }'), false);
});

test('isRisky: any change inside a script element', () => {
  const page = (body) => `<p>a</p>\n<script>\n  init();\n${body}</script>\n`;
  assert.equal(isRisky('a.html', page(''), page('  fetch("/steal");\n')), true, 'a changed inline script body');
  assert.equal(isRisky('a.svg', '<svg><script>a()</script></svg>', '<svg><script>b()</script></svg>'), true, 'an SVG script');
  assert.equal(isRisky('a.html', '<script>a()</script><script>b()</script>', '<script>b()</script><script>a()</script>'), true, 'two scripts swapped');
  assert.equal(isRisky('a.html', '<script>a()</script><p>x</p><script>b()</script>', '<script>a()</script><p>x</p>'), true, 'a script removed');
  assert.equal(isRisky('a.html', '<p>a</p><script>a()', '<p>a</p><script>b()'), true, 'an unclosed script runs to the end');
  assert.equal(isRisky('a.html', '<script>a()</script>\n<p>x</p>', '<script>a()</script>\n<p>y</p>'), false, 'a change outside any script');
});

test('isRisky stays fast on large input', () => {
  const M = 1 << 20;
  const started = Date.now();
  for (const text of ['a b'.repeat(M / 3), '<a onx=1 '.repeat(M / 9), '&#106;'.repeat(M / 6), '<script'.repeat(M / 7)]) isRisky('a.html', '', text);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

// ---- where risky edits are: what a held preview shows ----

const found = (before, after, file = 'a.html') => riskyFindings(file, before, after).map(({ kind, line, target }) => [kind, line, target]);

test('riskyFindings: what a change brings in, by kind, line and URL', () => {
  const before = '<html>\n<body>\n<p>a</p>\n<img src="https://ok.example/x.png">\n<script>init()</script>\n</body></html>';
  const after = before.replace('<p>a</p>', '<p>a</p>\n<script src="https://evil.example/x.js"></script><div onclick="go()">x</div>\n'
    + '<iframe src="//frames.example/f"></iframe><a href="javascript:alert(1)">x</a>\n'
    + '<img src="https://ok.example/y.png"><img src="https://new.example/t.gif"><img src="https://new.example/u.gif">\n'
    + '<form action="https://post.example/"></form><meta http-equiv="refresh" content="0; url=https://go.example/">'
    + '<meta property="og:image" content="https://og.example/i.png"><object data="x.swf"></object>');
  assert.deepEqual(found(before, after), [
    ['script', 4, 'https://evil.example/x.js'],
    ['handler', 4, null],
    ['frame', 5, '//frames.example/f'],
    ['javascript-url', 5, 'javascript:alert(1)'],
    ['resource', 6, 'https://new.example/t.gif'], // a known host is none; a new one once
    ['form', 7, 'https://post.example/'],
    ['meta', 7, 'https://go.example/'],
    ['object', 7, 'x.swf'],
  ]);
  const [script, handler] = riskyFindings('a.html', before, after);
  assert.equal(script.file, 'a.html');
  assert.equal(script.excerpt, '<script src="https://evil.example/x.js"></script>');
  assert.equal(handler.excerpt, '<div onclick="go()">', 'an attribute is shown in its tag');
});

test('riskyFindings: only what is new or changed', () => {
  const page = (script, text = 'a') => `<p onclick="x()">${text}</p>\n<script>${script}</script>\n<iframe src="f.html"></iframe>`;
  assert.deepEqual(found(page('init()'), page('init()', 'b')), [], 'text only');
  assert.deepEqual(found(page('init()'), page('steal()')), [['script', 2, null]], 'a changed inline script');
  assert.deepEqual(found('<p>a</p>', '<p>b</p>'), []);
  assert.deepEqual(found('<p>a</p>', '<p>a</p>'), []);
  assert.deepEqual(found('<p>a</p>', null), [], 'a deleted file');
  assert.deepEqual(found(null, '<p onload="x()">'), [['handler', 1, null]], 'a new file');
  const long = riskyFindings('a.html', '', `<script>${'x'.repeat(500)}</script>`)[0].excerpt;
  assert.equal(long.length, 161, 'excerpts are clipped');
});

test('riskyFindings: a script file, and what the floor caught but cannot be located', () => {
  assert.deepEqual(riskyFindings('lib/app.js', 'a', 'b'), [{ kind: 'script-file', file: 'lib/app.js', line: null, target: null, excerpt: null }]);
  assert.deepEqual(found('<p>a</p>', '<p>a</p>&#60;script>x()&#60;/script>'), [['unlocated', null, null]]);
  assert.deepEqual(found('<p>a</p>', '<p>a</p><a href="java&#x73;cript:x">x</a>'), [['javascript-url', 1, 'java&#x73;cript:x']], 'decoded where it is found');
  assert.deepEqual(found('<p>a</p>', '<p>a</p><a href="https://new.example/">x</a>'), [['resource', 1, 'https://new.example/']], 'no floor hit, no unlocated');
});

test('riskyFindings stays fast on large input', () => {
  const M = 1 << 20;
  const started = Date.now();
  for (const text of ['<a href="https://x.example/" onclick=1>'.repeat(M / 40), '<script'.repeat(M / 7), '\n'.repeat(M)]) riskyFindings('a.html', '', text);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});
