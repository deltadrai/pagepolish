import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { injectBar, resolveFile, stripAnnotate, TYPES } from '../../src/serve.mjs';
import { tmpDir } from '../helpers.mjs';

const BAR = '<script src="/_pagepolish/bar.js" defer></script>';
const countBar = (html) => html.split(BAR).length - 1;

test('injectBar: once, before the last </BODY>, with BOM and without body', () => {
  const withBom = injectBar('﻿<HTML><BODY>x</BODY></HTML>');
  assert.equal(countBar(withBom), 1);
  assert.ok(withBom.startsWith('﻿<HTML>'));
  assert.ok(withBom.indexOf(BAR) < withBom.indexOf('</BODY>'));
  assert.match(injectBar('<p>x</p>'), /<p>x<\/p><script src="\/_pagepolish\/bar.js" defer><\/script>/);
  assert.equal(countBar(injectBar(injectBar('<body></body>'))), 1);
});

test('injectBar uses the last </body>, also when lowercasing would shift offsets', () => {
  const html = '<body><pre>&lt;/body&gt; </body> İİİ</pre></body>\n';
  const out = injectBar(html);
  assert.equal(out, `<body><pre>&lt;/body&gt; </body> İİİ</pre>${BAR}</body>\n`);
  const tricky = '<body>İİİİ</body>';
  assert.equal(injectBar(tricky), `<body>İİİİ${BAR}</body>`);
});

test('stripAnnotate removes the page\'s own Annotate tag with any attributes', () => {
  const html = '<script defer data-project="x" src="https://cdn.jsdelivr.net/npm/@reviewjs/annotate@1/annotate.js"></script><p>k</p>';
  assert.equal(stripAnnotate(html), '<p>k</p>');
});

test('stripAnnotate handles multi-line tags, quotes, repeats and leaves other scripts alone', () => {
  const tag = `<script src='https://cdn.example/@reviewjs/annotate@1.6.0/annotate.js'
        integrity="sha384-abc" data-note="a > b, „quoted“"
        defer></SCRIPT >`;
  const other = '<script src="/app.js"></script><script>var annotate = "@reviewjs/annotate";</script>';
  assert.equal(stripAnnotate(`${tag}${other}${tag}<p>x</p>`), `${other}<p>x</p>`);
  assert.equal(stripAnnotate('<script data-src="@reviewjs/annotate" src="/a.js"></script>'), '<script data-src="@reviewjs/annotate" src="/a.js"></script>');
});

test('resolveFile stays inside the site folder', () => {
  const root = tmpDir('site-');
  fs.mkdirSync(path.join(root, 'img'));
  fs.writeFileSync(path.join(root, 'index.html'), 'x');
  fs.writeFileSync(path.join(root, 'img', 'a.svg'), 'x');
  fs.writeFileSync(path.join(root, 'data.xyz'), 'x');
  fs.writeFileSync(path.join(root, '.secret'), 'x');
  const outside = tmpDir('outside-');
  fs.writeFileSync(path.join(outside, 'leak.html'), 'x');
  fs.symlinkSync(path.join(outside, 'leak.html'), path.join(root, 'link.html'));
  fs.symlinkSync(outside, path.join(root, 'linkdir'));
  fs.symlinkSync(path.join(root, 'index.html'), path.join(root, 'inside.html'));

  const real = fs.realpathSync(root);
  assert.equal(resolveFile(root, 'index.html'), path.join(real, 'index.html'));
  assert.equal(resolveFile(root, 'img/a.svg'), path.join(real, 'img', 'a.svg'));
  assert.equal(resolveFile(root, 'data.xyz'), path.join(real, 'data.xyz'));
  assert.equal(resolveFile(root, 'inside.html'), path.join(real, 'index.html'));
  for (const bad of ['', '../x.html', 'img/../index.html', '.secret', 'link.html', 'linkdir/leak.html', 'img', 'missing.html', 'a\0.html', '/index.html', 'img//a.svg']) {
    assert.equal(resolveFile(root, bad), null, JSON.stringify(bad));
  }
});

// A committed link that stays inside the folder but leads to a dotfile, or
// into .git when the site's dir is the repository root, is refused too.
test('resolveFile refuses links to dotfiles and dot-directories inside the folder', () => {
  const root = tmpDir('site-');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'config'), '[remote]');
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'ok.html'), 'x');
  fs.symlinkSync('.env', path.join(root, 'foo.html'));
  fs.symlinkSync('.git', path.join(root, 'x'));
  fs.symlinkSync('sub', path.join(root, 'fine'));

  for (const bad of ['foo.html', 'x/config']) assert.equal(resolveFile(root, bad), null, bad);
  assert.equal(resolveFile(root, 'fine/ok.html'), path.join(fs.realpathSync(root), 'sub', 'ok.html'));
});

test('TYPES covers the usual static site types', () => {
  assert.equal(TYPES['.svg'], 'image/svg+xml');
  assert.equal(TYPES['.html'], 'text/html; charset=utf-8');
});
