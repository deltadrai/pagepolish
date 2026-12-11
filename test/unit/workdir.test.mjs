import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { diffWorkdir, isRisky, prepareWorkdir } from '../../src/workdir.mjs';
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
  assert.equal(isRisky('a.html', '<p>a</p>', '<p>b</p>'), false);
  assert.equal(isRisky('a.html', '<p>a</p>', '<p>a</p>\n<script>x()</script>'), true);
  assert.equal(isRisky('a.html', '<script src="a.js"></script>', '<script src="a.js"></script>'), false);
  assert.equal(isRisky('a.html', '', '<a href="https://evil.example">x</a>'), true);
  assert.equal(isRisky('a.html', 'a\r\nb', 'b\r\na'), false, 'moving lines around adds nothing');
  assert.equal(isRisky('a.html', '<a href="https://x.example/">x</a>', '<a href="https://x.example/">link</a>'), false, 'an existing link kept');
  assert.equal(isRisky('a.html', '<a href="https://x.example/">x</a>', '<a href="https://x.example/">x</a> <a href="https://x.example/">y</a>'), true, 'one more external link');
});

test('isRisky: any change to a script file', () => {
  assert.equal(isRisky('lib/app.js', 'let a = 1;\n', 'let a = 2;\n'), true);
  assert.equal(isRisky('x.MJS', 'a', 'b'), true);
  assert.equal(isRisky('lib/app.js', 'let a = 1;\n', 'let a = 1;\n'), false);
  assert.equal(isRisky('style.css', 'a { color: red }', 'a { color: blue }'), false);
});

test('isRisky: any change inside a script element', () => {
  const page = (body) => `<p>a</p>\n<script>\n  init();\n${body}</script>\n`;
  assert.equal(isRisky('a.html', page(''), page('')), false);
  assert.equal(isRisky('a.html', page(''), page('  fetch("/steal");\n')), true);
  assert.equal(isRisky('a.svg', '<svg><script>a()</script></svg>', '<svg><script>b()</script></svg>'), true);
  assert.equal(isRisky('a.html', '<script>a()</script><script>b()</script>', '<script>b()</script><script>a()</script>'), true, 'regions compared in order');
  assert.equal(isRisky('a.html', '<script>a()</script>\n<p>x</p>', '<script>a()</script>\n<p>y</p>'), false);
});

test('isRisky: the old line-membership bypasses', () => {
  // A second inline script whose lines each already exist elsewhere on the page.
  const before = '<script>\nfetch(x)\n</script>\n<p>a</p>';
  assert.equal(isRisky('a.html', before, `${before}\n<script>\nfetch(x)\n</script>`), true);
  // A handler split over lines.
  assert.equal(isRisky('a.html', '<img src="a.png">', '<img src="a.png" onerror\n="alert(1)">'), true);
  assert.equal(isRisky('a.html', '<div\n  class="a">', '<div\nonmouseover="x()"\n  class="a">'), true);
  // A script file.
  assert.equal(isRisky('app.js', 'ok()', 'ok(); steal()'), true);
});

test('isRisky: the tokens', () => {
  const adds = (snippet) => isRisky('a.html', '<p>a</p>', `<p>a</p>${snippet}`);
  for (const snippet of [
    '<SCRIPT>x()</SCRIPT>', '<iframe src="x.html"></iframe>', '<frame src="x.html">', '<frameset>', '<object data="x">', '<EMBED src=x>',
    '<base href="/x/">', '<form action="send">', '<meta http-equiv="refresh" content="0;url=a.html">', "<meta http-equiv='Refresh' content=0>",
    '<link rel="import" href="x.html">', '<link rel="stylesheet" href="x.css">', '<iframe srcdoc="<b>x</b>">', '<p srcdoc = "x">',
    '<p onclick="x()">', '<a/onclick="x()">', '<a href="b.html"onclick="x()">', '<p ONLOAD = x>',
    '<a href="javascript:alert(1)">', '<a href="JaVaScRiPt:alert(1)">', '<a href="java\tscript:alert(1)">', '<a href="vbscript:x">',
    '<a href="data:text/html,<b>x</b>">', '<a href="java&#x73;cript:alert(1)">', '<a href="&#106;avascript:alert(1)">',
    '<a href="javascript&colon;alert(1)">', '<a href="javascript%3Aalert(1)">', '<a href="java%73cript:x">',
    '<a href="https://evil.example">', '<img src="http://evil.example/a.png">', '<img src="//evil.example/a.png">', '<img src=//evil.example/a.png>',
    "<a href='//evil.example'>", '<a href="/\\evil.example">', '<a href="&sol;&sol;evil.example">', '<a href="ftp://evil.example/x">',
    '<a href="wss://evil.example/x">', '<div style="background:url(//evil.example/a.png)">',
    "<style>p { background: url( '//evil.example/a.png' ) }</style>", '<a href="https://cdn.jsdelivr.net/x">',
    '<p>&lt;script&gt; is escaped</p>', '<p>a // b</p>', // false alarms squash-and-count accepts
  ]) assert.equal(adds(snippet), true, snippet);
  for (const snippet of [
    '<a href="b.html">b</a>', '<img src="img/a.png">', '<a href="/b.html">', '<a href="#top">', '<p>scripted reality</p>',
    '<div style="background:url(img/a.png)">', '<p>Reviews: 3, news: none</p>', '<section id="s"><button type="button">x</button></section>',
    '<p>Mehr Informationen über İstanbul</p>',
  ]) assert.equal(adds(snippet), false, snippet);
  assert.equal(isRisky('a.css', 'p { color: red }', 'p { background: url("https://evil.example/a.png") }'), true);
  assert.equal(isRisky('a.css', 'p { color: red }', '@import "//evil.example/a.css";'), true);
});

test('isRisky: a new host, new handler code or a new javascript: body is risky', () => {
  const P = (before, after) => isRisky('a.html', before, after);
  assert.equal(P('<a href="https://a.example/">a</a>', '<a href="https://evil.example/">a</a>'), true);
  assert.equal(P('<img src=x onerror="a()">', '<img src=x onerror="steal()">'), true);
  assert.equal(P('<a href="javascript:a()">a</a>', '<a href="javascript:steal()">a</a>'), true);
  // Not risky: the same host with another path, a link's text, a handler
  // untouched, an edit far from any code.
  assert.equal(P('<a href="https://a.example/x">a</a>', '<a href="https://a.example/y/z?q=1#f">a</a>'), false);
  assert.equal(P('<a href="https://a.example/">a</a>', '<a href="https://a.example/">a link</a>'), false);
  assert.equal(P('<a href="https://a.example/">a</a><p>Write to me@b.example</p>', '<a href="https://a.example/">a link</a><p>Write to me@b.example</p>'), false, 'an e-mail address kept');
  assert.equal(P('<p onclick="a()">x</p>', '<p onclick="a()" >x</p>'), false, 'same code');
  const filler = '<p>' + 'lorem ipsum '.repeat(200) + '</p>';
  const page = (text) => `<button onclick="buy()">b</button>${filler}<p>${text}</p><a href="javascript:void(0)">x</a>`;
  assert.equal(P(page('old text'), page('new text')), false, 'more than 2000 characters after the handler, before the link');
  assert.equal(P('<p onclick="a()">x</p><p>old</p>', '<p onclick="a()">x</p><p>new</p>'), true, 'within reach of a handler counts as its code');
});

test('isRisky: what the old target comparison missed: code past "(", quote references, tabs, swaps, lists', () => {
  const P = (before, after) => isRisky('a.html', before, after);
  // A javascript: body that grows past a "(".
  assert.equal(P('<a href="javascript:void(0)">a</a>', `<a href="javascript:void(eval(atob('c3RlYWwoKQ==')))">a</a>`), true);
  // Handler code hidden behind character references of quotes.
  assert.equal(P('<button onclick="track(&quot;buy&quot;)">b</button>', '<button onclick="track(&quot;);fetch(atob(&quot;Ly9ldmlsLmV4YW1wbGU=&quot;));(&quot;)">b</button>'), true);
  assert.equal(P(`<button onclick='track(&#39;buy&#39;)'>b</button>`, `<button onclick='track(&#39;);steal();(&#39;)'>b</button>`), true);
  // A host changed with whitespace inside the URL.
  assert.equal(P('<img src="https://a.example/x.png">', '<img src="ht\ttps:/\t/evil.example/x.png">'), true);
  // Swaps: one URL or "//" gone, another added.
  assert.equal(P('<p>a</p><a href="https://a.example/">a</a>', '<p>a</p><a href="/x">a</a><img src="h\tttps:/\t/evil.example/a.png">'), true);
  assert.equal(P('<p>a // b</p>', '<p>a b</p><img src="/\t/evil.example/a.png">'), true);
  // A second URL in a whitespace-separated list.
  assert.equal(P('<p>a</p>', '<p>a</p><a href="a.html" ping="/a https:evil.example/b">x</a>'), true);
  assert.equal(P('<p>a</p>', '<p>a</p><img srcset="a.png 1x,https:evil.example/b.png 2x">'), true);
});

test('isRisky: another host behind userinfo or past the end of an unquoted value', () => {
  const P = (before, after) => isRisky('a.html', before, after);
  // The host is what follows the last "@" before the URL ends; a quote, ">"
  // or "(" inside a double-quoted value is userinfo.
  for (const tail of ["'@evil.example/", '>@evil.example/', '(@evil.example/']) {
    assert.equal(P('<a href="https://partner.example">p</a>', `<a href="https://partner.example${tail}">p</a>`), true, tail);
  }
  assert.equal(P('<iframe src="https://www.youtube-nocookie.com"></iframe>', '<iframe src="https://www.youtube-nocookie.com(@evil.example/"></iframe>'), true);
  assert.equal(P('<link rel=stylesheet href="https://cdn.example/a.css">', `<link rel=stylesheet href="https://cdn.example'@evil.example/a.css">`), true);
  // The same with a decoy "@" of the old host after the value: in an
  // attribute, in the link text, far behind long userinfo, behind %2f (which
  // does not end userinfo).
  const link = '<a href="https://a.example/">x</a>';
  assert.equal(P(link, `<a href="https://a.example'@evil.example" title="z@a.example">x</a>`), true, 'decoy in an attribute');
  assert.equal(P(link, `<a href="https://a.example'@evil.example">mail z@a.example</a>`), true, 'decoy in the text');
  assert.equal(P(link, `<a href="https://a.example'${'x'.repeat(300)}@evil.example" title="z@a.example">x</a>`), true, 'long userinfo');
  assert.equal(P(link, `<a href="https://a.example%2f${'x'.repeat(300)}@evil.example" title="z@a.example">x</a>`), true, 'long userinfo behind %2f');
  // An unquoted value ends at whitespace (a tab too); what follows is another attribute.
  assert.equal(P('<img src="https://a.example/x.png">', '<img src=https://evil.example alt=x@a.example>'), true);
  assert.equal(P('<img src="https://a.example/x.png">', '<img src=https://evil.example\talt=x@a.example>'), true, 'tab');
  assert.equal(P('<iframe src="https://www.youtube-nocookie.com/embed/x"></iframe>', '<iframe src=https://evil.example title=v@www.youtube-nocookie.com></iframe>'), true);
  assert.equal(P(link, '<a href=https://evil.example>mail z@a.example</a>'), true, 'unquoted, decoy in the text');
  assert.equal(P('<div style="background:url(https://a.example/x.png)">', '<div style="background:url(https://evil.example) ;--x:a@a.example">'), true);
  // Accepted false alarms (R26 over-approximates the host): an "@" in the path, a new e-mail address right after a link.
  assert.equal(P('<img src="https://a.example/x.png">', '<img src="https://a.example/x.png\'@evil.example/x.png">'), true, 'the "@" is in the path');
  assert.equal(P(link, '<a href="https://a.example/">x</a> or me@b.example'), true, 'e-mail address after a link');
  // The "@" written as a character reference (R28).
  for (const tail of ["'&commat;", '(&commat;', '&gt;&commat;', "'&COMMAT;", '&#64;', "'&commat"]) {
    assert.equal(P(link, `<a href="https://a.example${tail}evil.example/">x</a>`), true, tail);
  }
  assert.equal(P('<img src="https://a.example/x.png">', `<img src="https://a.example'&commat;evil.example/x.png">`), true);
  assert.equal(P('<img src="https://a.example/x.png">', `<img src=https://a.example'&commat;evil.example/x.png>`), true, 'unquoted');
  assert.equal(P('<iframe src="https://www.youtube-nocookie.com/embed/x"></iframe>', `<iframe src="https://www.youtube-nocookie.com'&commat;evil.example/embed/x"></iframe>`), true);
  const css = `<div style="background:url('https://a.example/x.png')"></div>`;
  assert.equal(P(css, `<div style="background:url('https://a.example\\'\\40 evil.example/x.png')"></div>`), true, 'CSS \\40');
  assert.equal(P(css, `<div style="background:url('https://a.example\\'\\@evil.example/x.png')"></div>`), true, 'CSS \\@');
  // A host may hold ' " ( ) , ; (R28): a.example'.evil.example is under evil.example.
  for (const c of ["'", '(', ')', ',', ';', '&quot;', '&semi;']) {
    assert.equal(P(link, `<a href="https://a.example${c}.evil.example/">x</a>`), true, c);
  }
  assert.equal(P(link, `<a href='https://a.example".evil.example/'>x</a>`), true, '" in a single-quoted value');
  // Accepted false alarm of that: another attribute after a quoted URL without a path.
  assert.equal(P('<a href="https://a.example" title="old">x</a>', '<a href="https://a.example" title="new">x</a>'), true, 'title after a path-less URL');
  assert.equal(P('<a href="https://a.example/" title="old">x</a>', '<a href="https://a.example/" title="new">x</a>'), false, 'title after a URL with a path');
  // A host ends at its port, an IPv6 address at "]".
  assert.equal(P(link, '<a href="https://a.example:8443/">x</a>'), false, 'the same host on another port');
  assert.equal(P(link, `<a href="https://evil.example:${'0'.repeat(300)}443/">x</a>`), true, 'another host, long port');
  assert.equal(P('<a href="http://[::1]:8080/">x</a>', '<a href="http://[::2]:8080/">x</a>'), true, 'IPv6');
});

test('isRisky: bypasses found in review', () => {
  const base = '<p>a</p>';
  const adds = (snippet) => isRisky('a.html', base, base + snippet);
  // A quote that is no attribute value must not hide the handler after it.
  assert.equal(adds(`<img src=x a' title="'>" onerror=alert(1)>`), true);
  // Characters whose lower case is longer than they are.
  assert.equal(adds('İİİİİ<img onerror=alert(1)>'), true);
  assert.equal(adds('İİİİİİ<meta http-equiv=refresh content="0;url=/x">'), true);
  assert.equal(adds(`<p>${'İ'.repeat(11)}</p><img src=x onerror=alert(1)>`), true);
  const turkish = '<p>İstanbul İzmir İçel İnebolu İğdır İskenderun</p>\n<p>x</p>';
  for (let pad = 0; pad < 40; pad++) assert.equal(isRisky('a.html', turkish, `${turkish}\n${' '.repeat(pad)}<img src=x onerror=alert(1)>`), true, `pad ${pad}`);
  // URLs a browser reads as external.
  for (const snippet of [
    '<img src="http:evil.example/a.png">', '<a href="https:/evil.example/">x</a>', '<img src="/\t/evil.example/a.png">',
    '<img src="/&#9;/evil.example/a.png">', '<img src="a.png" srcset="a.png 1x, //evil.example/b.png 2x">',
    `<div style="background:url('\\2f\\2f evil.example/a.png')">`, `<div style="background-image:image-set('//evil.example/a.png' 1x)">`,
  ]) assert.equal(adds(snippet), true, snippet);
});

test('isRisky stays fast on hostile input (the agent writes it)', () => {
  const M = 1 << 20;
  const started = Date.now();
  for (const text of ['<meta '.repeat(M / 6), '<link rel='.repeat(M / 10), 'a.'.repeat(M / 2), '<a onx="'.repeat(M / 8), '<script>'.repeat(M / 8),
    '//'.repeat(M / 2), '&#47;'.repeat(M / 5), 'url( '.repeat(M / 5), '\\2f'.repeat(M / 3), '<a onx=1 '.repeat(M / 9),
    'https:'.repeat(M / 6), 'h t t p s :'.repeat(M / 11), 'a@'.repeat(M / 2), 'javascript:'.repeat(M / 11)]) {
    isRisky('a.html', '', text);
  }
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test('isRisky stays fast when the page already is hostile and the edit keeps its tokens', () => {
  const M = 1 << 20;
  const started = Date.now();
  for (const unit of ['ws:', 'w s :', 'https:a', 'ws:@', '//a@', ' onx=', 'h t t p s : / /', '//&commat;']) {
    const text = unit.repeat(Math.floor(M / unit.length));
    const mid = text.length >> 1;
    isRisky('a.html', text, `${text.slice(0, mid)}Q${text.slice(mid + 1)}`);
    isRisky('a.html', text, text.slice(1) + text[0]); // shifted: nothing lines up with the old text
  }
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});
