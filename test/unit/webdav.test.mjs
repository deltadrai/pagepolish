import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PreconditionFailed, WebDav, WebDavError } from '../../src/webdav.mjs';
import { startFakeWebdav } from '../fake-webdav.mjs';
import { rawGet, startApp, tmpDir } from '../helpers.mjs';

const BAR = '<script src="/_pagepolish/bar.js" defer></script>';
const ANNOTATE = '<script src="https://cdn.jsdelivr.net/npm/@reviewjs/annotate@1.6.0/dist/annotate.js"></script>';
const sha1 = (content) => `"${crypto.createHash('sha1').update(content).digest('hex')}"`;

const FILES = {
  'angebot.html': `<html><body><h1>Angebot</h1>${ANNOTATE}</body></html>`,
  'team x/angebot ü.html': '<html><body><p>Grüße aus dem Ordner</p></body></html>',
  'team x/index.html': '<html><body><p>Team X</p></body></html>',
  'team x/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'team x/.secret.html': '<p>dotfile</p>',
  'bom/index.html': '<html><body><p>folder bom</p></body></html>',
  'blob': 'no extension',
};

// A WebDav client against a fresh fake server; `files` are written to its root.
async function davSetup(t, files = FILES) {
  const root = tmpDir('dav-');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const dav = await startFakeWebdav({ root });
  t.after(() => dav.close());
  const cacheDir = tmpDir('cache-');
  const logs = [];
  const client = (options = {}) => new WebDav({
    url: dav.url, user: dav.user, password: dav.password, cacheDir, cacheSeconds: 60, log: (m) => logs.push(m), ...options,
  });
  return { dav, root, cacheDir, logs, client };
}

test('get caches and revalidates', async (t) => {
  const { dav, root, client } = await davSetup(t);
  const warm = client();
  const first = await warm.get('angebot.html');
  assert.equal(first.body.toString(), FILES['angebot.html']);
  assert.equal(first.etag, sha1(FILES['angebot.html']));
  assert.equal(first.type, 'text/html; charset=utf-8'); // by extension, not the upstream's octet-stream
  assert.equal((await warm.get('angebot.html')).body.toString(), FILES['angebot.html']);
  assert.deepEqual(dav.stats(), { GET: 1 }); // the second one came from the cache

  // Another instance (a restart) on the same cache directory, always revalidating.
  const eager = client({ cacheSeconds: 0 });
  const again = await eager.get('angebot.html');
  assert.equal(again.body.toString(), FILES['angebot.html']);
  assert.deepEqual(dav.stats(), { GET: 2 });
  const conditional = dav.requests[1];
  assert.equal(conditional.headers['if-none-match'], first.etag);
  assert.equal(conditional.status, 304);

  fs.writeFileSync(path.join(root, 'angebot.html'), '<p>neu</p>');
  const changed = await eager.get('angebot.html');
  assert.equal(changed.body.toString(), '<p>neu</p>');
  assert.equal(changed.etag, sha1('<p>neu</p>'));
  assert.equal(dav.requests[2].status, 200);
});

test('get answers null on 404 and forgets the cached copy', async (t) => {
  const { dav, root, client } = await davSetup(t);
  const eager = client({ cacheSeconds: 0 });
  assert.ok(await eager.get('angebot.html'));
  fs.rmSync(path.join(root, 'angebot.html'));
  assert.equal(await eager.get('angebot.html'), null);
  await dav.close();
  // Nothing is left to serve stale.
  await assert.rejects(eager.get('angebot.html'), WebDavError);
});

test('a folder is not a file; the type falls back to the upstream header', async (t) => {
  const { client } = await davSetup(t);
  const webdav = client();
  assert.equal(await webdav.get('team x'), null); // sabre answers 501 to GET on a collection
  assert.equal((await webdav.get('blob')).type, 'application/octet-stream');
});

test('put with a stale etag throws PreconditionFailed and leaves the file', async (t) => {
  const { root, client } = await davSetup(t);
  const webdav = client();
  const file = path.join(root, 'angebot.html');
  const loaded = await webdav.get('angebot.html');
  fs.writeFileSync(file, '<p>changed behind our back</p>');
  await assert.rejects(webdav.put('angebot.html', Buffer.from('<p>mine</p>'), loaded.etag), PreconditionFailed);
  assert.equal(fs.readFileSync(file, 'utf8'), '<p>changed behind our back</p>');
  await assert.rejects(webdav.put('angebot.html', Buffer.from('x'), ''), /etag/);
});

test('put with the current etag writes, returns the new etag and drops the cache', async (t) => {
  const { dav, root, client } = await davSetup(t);
  const webdav = client(); // would serve the cache for a minute
  const loaded = await webdav.get('angebot.html');
  const { etag } = await webdav.put('angebot.html', Buffer.from('<p>mine</p>'), loaded.etag);
  assert.equal(etag, sha1('<p>mine</p>'));
  assert.equal(fs.readFileSync(path.join(root, 'angebot.html'), 'utf8'), '<p>mine</p>');
  assert.equal(dav.requests.find((r) => r.method === 'PUT').headers['if-match'], loaded.etag);
  assert.equal((await webdav.get('angebot.html')).body.toString(), '<p>mine</p>');
  assert.equal(dav.stats().GET, 2);
});

test('put with force writes without If-Match (putting back a file this client wrote)', async (t) => {
  const { dav, root, client } = await davSetup(t);
  const webdav = client();
  fs.writeFileSync(path.join(root, 'angebot.html'), '<p>changed</p>');
  await webdav.put('angebot.html', Buffer.from('<p>back</p>'), null, { force: true });
  assert.equal(fs.readFileSync(path.join(root, 'angebot.html'), 'utf8'), '<p>back</p>');
  assert.equal(dav.requests.find((r) => r.method === 'PUT').headers['if-match'], undefined);
});

test('copy refuses to overwrite and keeps both files', async (t) => {
  const { root, client } = await davSetup(t);
  const webdav = client();
  await webdav.copy('angebot.html', 'angebot.2026-12-11-1030.html');
  assert.equal(fs.readFileSync(path.join(root, 'angebot.2026-12-11-1030.html'), 'utf8'), FILES['angebot.html']);

  fs.writeFileSync(path.join(root, 'angebot.2026-12-11-1030.html'), 'an earlier backup');
  await assert.rejects(webdav.copy('angebot.html', 'angebot.2026-12-11-1030.html'), PreconditionFailed);
  assert.equal(fs.readFileSync(path.join(root, 'angebot.2026-12-11-1030.html'), 'utf8'), 'an earlier backup');
  await assert.rejects(webdav.copy('missing.html', 'x.html'), WebDavError);
});

test('copy encodes the Destination, spaces and umlauts included', async (t) => {
  const { dav, root, client } = await davSetup(t);
  await client().copy('team x/angebot ü.html', 'team x/angebot ü.2026-12-11-1030.html');
  assert.ok(fs.existsSync(path.join(root, 'team x', 'angebot ü.2026-12-11-1030.html')));
  const copy = dav.requests.find((r) => r.method === 'COPY');
  assert.equal(copy.path, '/dav/team%20x/angebot%20%C3%BC.html');
  assert.equal(copy.headers.destination, `${dav.url}team%20x/angebot%20%C3%BC.2026-12-11-1030.html`);
  assert.equal(copy.headers.overwrite, 'F');
});

test('a copy is not served from a cache that a copy made stale: invalidate drops the entry', async (t) => {
  const { dav, root, client } = await davSetup(t);
  const webdav = client();
  await webdav.get('angebot.html');
  fs.writeFileSync(path.join(root, 'angebot.html'), '<p>edited by hand</p>');
  assert.match((await webdav.get('angebot.html')).body.toString(), /Angebot/); // cached
  webdav.invalidate('angebot.html');
  assert.equal((await webdav.get('angebot.html')).body.toString(), '<p>edited by hand</p>');
  assert.equal(dav.stats().GET, 2);
});

test('requests carry Basic auth and nothing else of ours; paths cannot leave the folder', async (t) => {
  const { dav, client } = await davSetup(t);
  const webdav = client();
  await webdav.get('angebot.html');
  const headers = dav.requests[0].headers;
  assert.equal(headers.authorization, `Basic ${Buffer.from(`${dav.user}:${dav.password}`).toString('base64')}`);
  assert.equal(headers.cookie, undefined);
  // An uncompressed answer keeps the ETag that If-Match needs later (Apache's
  // mod_deflate suffixes it with -gzip otherwise).
  assert.equal(headers['accept-encoding'], 'identity');
  for (const bad of ['../x', 'a/../../x', 'a//b', '', './x', '/x']) {
    await assert.rejects(webdav.get(bad), /path/, bad);
  }
  assert.equal(dav.stats().GET, 1);
});

test('the cache of another server or user is not used', async (t) => {
  const one = await davSetup(t, { 'a.html': 'from one' });
  const two = await davSetup(t, { 'a.html': 'from two' });
  const cacheDir = tmpDir('cache-');
  const make = (dav, user = dav.user) => new WebDav({ url: dav.url, user, password: dav.password, cacheDir, cacheSeconds: 60, log: () => {} });
  assert.equal((await make(one.dav).get('a.html')).body.toString(), 'from one');
  assert.equal((await make(two.dav).get('a.html')).body.toString(), 'from two');
  // The cache now belongs to server two; the same server, another user: no hit either.
  await assert.rejects(make(two.dav, 'someone-else').get('a.html'), WebDavError);
});

test('upstream down: the stale copy is served and the error logged once; without a copy get throws', async (t) => {
  const { dav, logs, client } = await davSetup(t);
  const webdav = client({ cacheSeconds: 0 });
  await webdav.get('angebot.html');
  await dav.close();
  for (let i = 0; i < 3; i++) assert.equal((await webdav.get('angebot.html')).body.toString(), FILES['angebot.html']);
  assert.equal(logs.length, 1);
  await assert.rejects(webdav.get('team x/index.html'), WebDavError);
  assert.equal(logs.length, 1); // the same error again
});

test('a 5xx with a cached copy serves it, once logged; recovery is picked up', async (t) => {
  const { dav, logs, client } = await davSetup(t);
  const webdav = client({ cacheSeconds: 0 });
  await webdav.get('angebot.html');
  dav.setFailure(503);
  for (let i = 0; i < 2; i++) assert.equal((await webdav.get('angebot.html')).body.toString(), FILES['angebot.html']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /503/);
  await assert.rejects(webdav.get('team x/index.html'), (error) => error instanceof WebDavError && error.status === 503);
  dav.setFailure(null);
  fs.writeFileSync(path.join(dav.root, 'angebot.html'), '<p>back</p>');
  assert.equal((await webdav.get('angebot.html')).body.toString(), '<p>back</p>');
  dav.setFailure(503);
  await webdav.get('angebot.html');
  assert.equal(logs.length, 2); // the same failure after a success is news again
});

test('a wrong password is an error even with a cached copy, and no credentials are in it', async (t) => {
  const { logs, client } = await davSetup(t);
  await client({ cacheSeconds: 0 }).get('angebot.html');
  const wrong = client({ cacheSeconds: 0, password: 'not-the-password' });
  await assert.rejects(wrong.get('angebot.html'), (error) => {
    assert.ok(error instanceof WebDavError);
    assert.equal(error.status, 401);
    assert.doesNotMatch(`${error.message}${logs.join()}`, /not-the-password|dav-secret|Basic /);
    return true;
  });
});

// Through the app.

test('non-ASCII and spaces round-trip', async (t) => {
  const { browser, dav } = await startApp(t, { dav: FILES });
  const b = browser();
  const res = await b.follow('/team%20x/angebot%20%C3%BC.html');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const html = await res.text();
  assert.match(html, /Grüße aus dem Ordner/);
  assert.equal(html.split(BAR).length - 1, 1);
  assert.equal(dav.requests.at(-1).path, '/dav/team%20x/angebot%20%C3%BC.html');
});

test('folder pages: bar added, page-own Annotate removed, directories and other files', async (t) => {
  const { browser, dav } = await startApp(t, { dav: FILES });
  const b = browser();
  const page = await b.follow('/angebot.html');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>Angebot<\/h1>/);
  assert.doesNotMatch(html, /@reviewjs\/annotate/);
  assert.equal(html.split(BAR).length - 1, 1);

  const dir = await b.request('/team%20x/');
  assert.equal(dir.status, 200);
  assert.match(await dir.text(), /Team X/);
  const noSlash = await b.request('/team%20x?v=1');
  assert.equal(noSlash.status, 301);
  assert.equal(noSlash.headers.get('location'), '/team%20x/?v=1');
  assert.equal((await b.request('/blob')).status, 200); // a file without an extension is a file
  assert.equal((await b.request('/nothing')).status, 404);
  assert.equal((await b.request('/nothing/')).status, 404);
  assert.equal((await b.request('/angebot.htm')).status, 404);

  const svg = await b.request('/team%20x/logo.svg');
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
  assert.equal(await svg.text(), FILES['team x/logo.svg']);
  const head = await b.request('/team%20x/logo.svg', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(FILES['team x/logo.svg'].length));
  assert.equal(await head.text(), '');

  // The browser's own headers never reach the WebDAV server.
  for (const request of dav.requests) {
    assert.equal(request.headers.cookie, undefined);
    assert.match(request.headers.authorization, /^Basic /);
  }
});

test('folder pages need the same login and view role as sites', async (t) => {
  const anon = await startApp(t, { dav: FILES });
  const res = await anon.browser().request('/angebot.html');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/_pagepolish/login?next=%2Fangebot.html');
  assert.equal(anon.dav.requests.length, 0);

  const nobody = await startApp(t, { dav: FILES, groups: ['somebody-else'] });
  const b = nobody.browser();
  assert.equal((await b.follow('/angebot.html')).status, 403);
  assert.equal(nobody.dav.requests.length, 0);
});

test('dotfiles, dot segments and the app path never reach the folder', async (t) => {
  const { base, browser, dav } = await startApp(t, { dav: FILES });
  const b = browser();
  await b.follow('/'); // signs in; the folder is asked for its index
  const asked = dav.requests.length;
  for (const bad of [
    '/.env', '/team%20x/.secret.html', '/.git/config', '/%2e%2e/angebot.html', '/team%20x/../angebot.html', '/a%2Fb.html', '/a%5Cb.html',
    '/team%20x//angebot.html', '/_pagepolish/anything', '/_pagepolish/', '/_pagepolish', '/%5Fpagepolish/anything',
  ]) {
    assert.equal((await rawGet(base, bad, { cookie: b.cookie() })).status, 404, bad);
  }
  assert.equal((await rawGet(base, '/%E0%A4%A', { cookie: b.cookie() })).status, 400);
  assert.equal(dav.requests.length, asked);
});

test('a git site name shadows a same-named folder', async (t) => {
  const { browser, dav } = await startApp(t, {
    dav: { ...FILES, 'sample/index.html': '<p>the folder named like the site</p>' },
  });
  const b = browser();
  const res = await b.follow('/sample/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<h1>Beispiel<\/h1>/);
  assert.doesNotMatch(html, /the folder named like the site/);
  assert.equal(dav.requests.length, 0);
  // Other folders are still reachable.
  assert.match(await (await b.request('/bom/')).text(), /folder bom/);
});

test('/ is the folder index if there is one, else the site list', async (t) => {
  const withIndex = await startApp(t, { dav: { ...FILES, 'index.html': '<html><body><p>Startseite</p></body></html>' } });
  const home = await withIndex.browser().follow('/');
  assert.match(await home.text(), /Startseite/);

  const without = await startApp(t, { dav: FILES });
  const list = await without.browser().follow('/');
  assert.equal(list.status, 200);
  assert.match(await list.text(), /<a href="\/sample\/"><span>sample<\/span>/);
});

test('without a [folder] section every other path is a 404', async (t) => {
  const { browser, webdav } = await startApp(t);
  assert.equal(webdav, null);
  const b = browser();
  assert.equal((await b.follow('/angebot.html')).status, 404);
  assert.equal((await b.request('/')).status, 200);
});

test('upstream down: a cached page is still served, an uncached one is a 502', async (t) => {
  const { browser, dav, logs } = await startApp(t, { dav: FILES, cacheSeconds: 1 });
  const b = browser();
  assert.equal((await b.follow('/angebot.html')).status, 200);
  await dav.close();
  await new Promise((resolve) => setTimeout(resolve, 1100)); // let the cache entry expire
  const stale = await b.request('/angebot.html');
  assert.equal(stale.status, 200);
  assert.match(await stale.text(), /<h1>Angebot<\/h1>/);
  const missing = await b.request('/team%20x/index.html');
  assert.equal(missing.status, 502);
  assert.doesNotMatch(await missing.text(), /ECONN|127\.0\.0\.1|at .*\.mjs/);
  assert.equal(logs.filter((l) => /webdav/i.test(l)).length, 1);
  // The site list is not taken down with the folder.
  assert.equal((await b.request('/')).status, 200);
});

test('a wrong WebDAV password is a 502 with no credentials in the body or the log', async (t) => {
  const { browser, logs } = await startApp(t, { dav: FILES, webdavPassword: 'wrong-pw-123' });
  const b = browser();
  const res = await b.follow('/angebot.html');
  assert.equal(res.status, 502);
  const body = await res.text();
  assert.doesNotMatch(body, /wrong-pw-123|dav-secret|Basic/);
  assert.match(logs.join('\n'), /401/);
  assert.doesNotMatch(logs.join('\n'), /wrong-pw-123|dav-secret|Basic /);
});

test('/_pagepolish/plain/ serves folder pages as they are, behind the same login', async (t) => {
  const anon = await startApp(t, { dav: FILES });
  const refused = await anon.browser().request('/_pagepolish/plain/angebot.html');
  assert.equal(refused.status, 302);
  assert.equal(refused.headers.get('location'), '/_pagepolish/login?next=%2F_pagepolish%2Fplain%2Fangebot.html');
  assert.equal(anon.dav.requests.length, 0);

  const { base, browser, dav } = await startApp(t, { dav: FILES });
  const b = browser();
  const page = await b.follow('/_pagepolish/plain/angebot.html');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(await page.text(), FILES['angebot.html']); // byte for byte: no bar, the page's own script kept

  const dir = await b.request('/_pagepolish/plain/team%20x/');
  assert.equal(await dir.text(), FILES['team x/index.html']);
  const noSlash = await b.request('/_pagepolish/plain/team%20x?v=1');
  assert.equal(noSlash.status, 301);
  assert.equal(noSlash.headers.get('location'), '/_pagepolish/plain/team%20x/?v=1');
  assert.equal(await (await b.request('/_pagepolish/plain/team%20x/logo.svg')).text(), FILES['team x/logo.svg']);
  assert.equal((await b.request('/_pagepolish/plain/nothing.html')).status, 404);

  const asked = dav.requests.length;
  for (const bad of ['/_pagepolish/plain/.env', '/_pagepolish/plain/%2e%2e/angebot.html', '/_pagepolish/plain/_pagepolish/plain/angebot.html',
    '/_pagepolish/plain/_pagepolish/bar.js', '/_pagepolish/plain']) {
    assert.equal((await rawGet(base, bad, { cookie: b.cookie() })).status, 404, bad);
  }
  assert.equal(dav.requests.length, asked);

  const nobody = await startApp(t, { dav: FILES, groups: ['somebody-else'] });
  assert.equal((await nobody.browser().follow('/_pagepolish/plain/angebot.html')).status, 403);
  assert.equal(nobody.dav.requests.length, 0);
});
