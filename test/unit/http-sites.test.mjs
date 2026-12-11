import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv, parseSettings } from '../../src/config.mjs';
import { configureGit } from '../../src/git.mjs';
import { createHandler } from '../../src/http.mjs';
import { Oidc } from '../../src/oidc.mjs';
import { Sites } from '../../src/sites.mjs';
import { bareRepo, gitHttpServer, sh, tmpDir } from '../helpers.mjs';
import { startFakeOidc } from '../fake-oidc.mjs';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'sample');
const PAGE = '/sample/001%20beispiel-blatt-%C3%BC%C3%97.html';
const BAR = '<script src="/_pagepolish/bar.js" defer></script>';

function readTree(dir, base = dir) {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, readTree(abs, base));
    else files[path.relative(base, abs)] = fs.readFileSync(abs);
  }
  return files;
}

// A browser: cookies by hand, redirects followed on request.
function browser(base) {
  const jar = new Map();
  const origin = new URL(base).origin;
  async function request(url, { method = 'GET', headers = {} } = {}) {
    const target = new URL(url, base);
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(target, {
      method, redirect: 'manual', headers: { ...(cookie && target.origin === origin ? { cookie } : {}), ...headers },
    });
    if (target.origin === origin) {
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split('; ');
        const i = pair.indexOf('=');
        if (pair.slice(i + 1) === '' || attrs.includes('Max-Age=0')) jar.delete(pair.slice(0, i));
        else jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
    }
    return res;
  }
  async function follow(url) {
    let res = await request(url);
    for (let hops = 0; res.status >= 300 && res.status < 400 && hops < 8; hops++) {
      res = await request(new URL(res.headers.get('location'), new URL(url, base)).toString());
      url = res.url || url;
    }
    return res;
  }
  return { request, follow, jar, cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
}

async function setup(t, { groups = ['pages'], toml, siteGit } = {}) {
  const root = tmpDir('bare-');
  const bare = bareRepo('sample', readTree(FIXTURE), { branch: 'master', root });
  const gitServer = await gitHttpServer(root);
  const provider = await startFakeOidc();
  provider.setUser({ sub: 'anna', name: 'Anna', email: 'anna@example.com', groups });
  configureGit({ dataDir: tmpDir('data-'), credentials: '', author: { name: 'Pagepolish', email: 'bot@example.com' } });

  let handler;
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await provider.close();
    await gitServer.close();
  });

  const env = loadEnv({
    PAGEPOLISH_PUBLIC_URL: base, PAGEPOLISH_STATE_REPO: 'unused', PAGEPOLISH_OIDC_ISSUER: provider.issuer,
    PAGEPOLISH_OIDC_CLIENT_ID: 'test-client', PAGEPOLISH_OIDC_CLIENT_SECRET: 'test-secret',
  });
  const settings = parseSettings(toml ?? `
[roles]
view = ["pages"]

[[site]]
name = "sample"
git = "${siteGit ?? `${gitServer.url}/sample.git`}"
`);
  const key = crypto.randomBytes(32);
  const oidc = new Oidc({
    issuer: provider.issuer, clientId: 'test-client', clientSecret: 'test-secret',
    redirectUri: `${env.origin}/_pagepolish/callback`, groupsClaim: 'groups', key,
  });
  const logs = [];
  const serverDir = tmpDir('server-');
  const sites = new Sites({ dataDir: serverDir, log: (m) => logs.push(m) });
  await sites.apply(settings.sites);
  handler = createHandler({ env, settings: () => settings, key, oidc, sites, log: (m) => logs.push(m) });
  return { base, bare, sites, serverDir, settings, provider, logs, env, gitServer, browser: () => browser(base) };
}

// A raw request: fetch() would normalise "/sample/../x".
function rawGet(base, rawPath, headers = {}) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    http.get({ host: url.hostname, port: url.port, path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject);
  });
}

test('git site served behind login', async (t) => {
  const { base, browser: newBrowser } = await setup(t);
  const b = newBrowser();

  const anon = await b.request('/sample/');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/_pagepolish/login?next=%2Fsample%2F');
  const api = await b.request('/_pagepolish/api/me');
  assert.equal(api.status, 401);
  assert.match(api.headers.get('content-type'), /^application\/json/);
  assert.equal((await api.json()).error, 'Not signed in');

  const loggedIn = await b.follow('/sample/');
  assert.equal(loggedIn.status, 200);
  assert.match(await loggedIn.text(), /<h1>Beispiel<\/h1>/);
  const cookies = b.cookie();
  assert.match(cookies, /pagepolish_session=/);
  assert.doesNotMatch(cookies, /pagepolish_login/);

  const sheet = await b.request(PAGE);
  assert.equal(sheet.status, 200);
  assert.equal(sheet.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(sheet.headers.get('cache-control'), 'no-cache');
  assert.equal(sheet.headers.get('x-content-type-options'), 'nosniff');
  const html = await sheet.text();
  assert.equal(html.split(BAR).length - 1, 1);
  assert.match(html, /Stückliste \(Beispiel\)/);
  assert.doesNotMatch(html, /<script[^>]*@reviewjs\/annotate/);
  assert.doesNotMatch(html, /data-project/);

  const logo = await b.request('/sample/img/logo.svg');
  assert.equal(logo.status, 200);
  assert.equal(logo.headers.get('content-type'), 'image/svg+xml');
  assert.deepEqual(Buffer.from(await logo.arrayBuffer()), fs.readFileSync(path.join(FIXTURE, 'site', 'img', 'logo.svg')));

  const head = await b.request('/sample/img/logo.svg', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(fs.statSync(path.join(FIXTURE, 'site', 'img', 'logo.svg')).size));
  assert.equal((await head.text()), '');

  const traversal = await rawGet(base, '/sample/../PAGEPOLISH.md', { cookie: b.cookie() });
  assert.equal(traversal.status, 404);
  // Each of these would be served, or routed elsewhere, if the path were
  // normalised before the segments are checked.
  for (const bad of [
    '/sample/%2e%2e/PAGEPOLISH.md', '/sample/%2E%2E%2FPAGEPOLISH.md', '/sample/.git/config', '/sample/img%5C..%5Clogo.svg', '/sample/a%00b',
    '/sample/%2e%2e/index.html', '/sample/../sample/index.html', '/sample/.%2e/sample/index.html', '/sample/%2e/index.html', '/sample/./index.html',
    '/sample/a%5Cb', '/sample/img\\..\\index.html', '/sample/img/%2e%2e/index.html', '/sample//index.html', '/healthz/../sample/index.html',
  ]) {
    assert.equal((await rawGet(base, bad, { cookie: b.cookie() })).status, 404, bad);
  }
  assert.equal((await rawGet(base, '/sample/%E0%A4%A', { cookie: b.cookie() })).status, 400);
});

test('directories, the site list and unknown paths', async (t) => {
  const { browser: newBrowser } = await setup(t);
  const b = newBrowser();
  await b.follow('/');
  const home = await b.request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<a href="\/sample\/">sample<\/a>/);

  const noSlash = await b.request('/sample');
  assert.equal(noSlash.status, 301);
  assert.equal(noSlash.headers.get('location'), '/sample/');
  assert.equal((await b.request('/sample/img')).status, 404); // a folder without index.html
  assert.equal((await b.request('/sample/img/')).status, 404);
  assert.equal((await b.request('/nosuchsite/')).status, 404);
  assert.equal((await b.request('/sample/missing.html')).status, 404);
  assert.equal((await b.request('/healthz')).status, 200);
});

test('/healthz needs no login', async (t) => {
  const { browser: newBrowser } = await setup(t);
  const res = await newBrowser().request('/healthz');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'OK');
});

test('a new commit on the remote is served after syncAll', async (t) => {
  const { bare, sites, browser: newBrowser } = await setup(t);
  const b = newBrowser();
  await b.follow('/sample/');
  const before = await (await b.request('/sample/')).text();
  assert.doesNotMatch(before, /Neu aus dem Remote/);

  const work = tmpDir('work-');
  sh('git', ['clone', '-q', bare, work]);
  fs.writeFileSync(path.join(work, 'site', 'index.html'), '<html><body><p>Neu aus dem Remote</p></body></html>');
  fs.writeFileSync(path.join(work, 'site', 'neu.html'), '<p>neu</p>');
  fs.mkdirSync(path.join(work, 'site', 'sub'));
  fs.writeFileSync(path.join(work, 'site', 'sub', 'index.html'), '<p>sub</p>');
  sh('git', ['add', '-A'], work);
  sh('git', ['commit', '-qm', 'update'], work);
  sh('git', ['push', '-q', 'origin', 'master'], work);

  assert.equal((await b.request('/sample/neu.html')).status, 404);
  await sites.syncAll();
  assert.match(await (await b.request('/sample/')).text(), /Neu aus dem Remote/);
  assert.equal((await b.request('/sample/neu.html')).status, 200);
  const sub = await b.request('/sample/sub?x=1');
  assert.equal(sub.status, 301);
  assert.equal(sub.headers.get('location'), '/sample/sub/?x=1');
  assert.match(await (await b.request('/sample/sub/')).text(), /<p>sub<\/p>/);
  assert.equal(sites.get('sample').head, sh('git', ['--git-dir', bare, 'rev-parse', 'master']).trim());
});

test('POST /_pagepolish/logout needs the right Origin, then ends the session', async (t) => {
  const { env, browser: newBrowser } = await setup(t);
  const b = newBrowser();
  await b.follow('/sample/');

  const anon = await newBrowser().request('/_pagepolish/logout', { method: 'POST', headers: { origin: env.origin } });
  assert.equal(anon.status, 403);
  for (const origin of [undefined, 'https://evil.example', `${env.origin}.evil.example`]) {
    const res = await b.request('/_pagepolish/logout', { method: 'POST', headers: origin ? { origin } : {} });
    assert.equal(res.status, 403, String(origin));
  }
  assert.equal((await b.request('/sample/')).status, 200);

  const ok = await b.request('/_pagepolish/logout', { method: 'POST', headers: { origin: env.origin } });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/');
  assert.match(ok.headers.getSetCookie()[0], /^pagepolish_session=; .*Max-Age=0/);
  assert.equal((await b.request('/sample/')).status, 302);
});

test('callback with a bad state is a 400 and no session', async (t) => {
  const { provider, base, browser: newBrowser, logs } = await setup(t);
  const b = newBrowser();
  const start = await b.request('/_pagepolish/login?next=%2Fsample%2F');
  assert.equal(start.status, 302);
  assert.match(start.headers.get('location'), new RegExp(`^${provider.issuer}/authorize\\?`));
  const authorized = await fetch(start.headers.get('location'), { redirect: 'manual' });
  const back = new URL(authorized.headers.get('location'));
  back.searchParams.set('state', 'forged');
  const res = await b.request(`${base}${back.pathname}${back.search}`);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Sign-in failed/);
  assert.equal(res.headers.getSetCookie().some((c) => c.startsWith('pagepolish_session=') && !/Max-Age=0/.test(c)), false);
  assert.doesNotMatch(b.cookie(), /pagepolish_session/);
  assert.match(logs.join('\n'), /sign-in failed: state does not match/);
  assert.equal((await b.request('/sample/')).status, 302);
});

test('a user with no role gets 403, not the site', async (t) => {
  const { browser: newBrowser } = await setup(t, { groups: ['somebody-else'] });
  const b = newBrowser();
  const res = await b.follow('/sample/');
  assert.equal(res.status, 403);
  assert.match(await res.text(), /not allowed/);
  assert.equal((await b.request(PAGE)).status, 403);
  assert.equal((await b.request('/_pagepolish/api/me')).status, 403);
});

test('the session cookie keeps only groups that matter for a role', async (t) => {
  const { browser: newBrowser } = await setup(t, { groups: ['pages', ...Array.from({ length: 300 }, (_, i) => `unrelated-group-${i}`)] });
  const b = newBrowser();
  assert.equal((await b.follow('/sample/')).status, 200);
  assert.ok(b.jar.get('pagepolish_session').length < 1000);
});

test('the login redirect target is a local path only', async (t) => {
  const { browser: newBrowser, base } = await setup(t);
  const b = newBrowser();
  const start = await b.request('/_pagepolish/login?next=https%3A%2F%2Fevil.example%2F');
  const authorized = await fetch(start.headers.get('location'), { redirect: 'manual' });
  const back = new URL(authorized.headers.get('location'));
  const done = await b.request(`${base}${back.pathname}${back.search}`);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get('location'), '/');
  assert.equal(done.headers.getSetCookie().length, 2);
});

test('an identity provider that is down gives a short 503, and sign-in recovers later', async (t) => {
  const { browser: newBrowser, provider, logs } = await setup(t);
  const port = new URL(provider.issuer).port;
  await provider.close();
  const b = newBrowser();
  const res = await b.request('/_pagepolish/login?next=%2F');
  assert.equal(res.status, 503);
  assert.doesNotMatch(await res.text(), /ECONN|at .*\.mjs/);
  assert.match(logs.join('\n'), /sign-in is unavailable/);
  const again = await startFakeOidc({ port: Number(port) });
  t.after(() => again.close());
  again.setUser({ sub: 'anna', name: 'Anna', groups: ['pages'] });
  const ok = await b.follow('/sample/');
  assert.equal(ok.status, 200);
});

test('a site that cannot be cloned is a 503 and logged once, credentials redacted', async (t) => {
  const { browser: newBrowser, sites, logs } = await setup(t, { siteGit: 'http://user:s3cret@127.0.0.1:1/none.git' });
  const b = newBrowser();
  assert.equal((await b.follow('/sample/')).status, 503);
  assert.equal((await b.request(PAGE)).status, 503);
  const state = sites.get('sample');
  assert.ok(state.error);
  await sites.syncAll();
  await sites.syncAll();
  const mine = logs.filter((l) => l.startsWith('sample:'));
  assert.equal(mine.length, 1);
  assert.doesNotMatch(logs.join('\n') + state.error, /s3cret/);
});

test('a cloned site keeps serving when the remote goes away; the error is kept and logged once', async (t) => {
  const { browser: newBrowser, sites, gitServer, logs } = await setup(t);
  const b = newBrowser();
  assert.equal((await b.follow(PAGE)).status, 200);
  await gitServer.close();

  await sites.syncAll();
  await sites.syncAll();
  const state = sites.get('sample');
  assert.match(state.error, /git .*failed/);
  assert.ok(state.siteDir);
  const res = await b.request(PAGE);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Stückliste/);
  assert.equal((await b.request('/sample/img/logo.svg')).status, 200);
  assert.equal(logs.filter((l) => l.startsWith('sample:')).length, 1);
});

test('after a restart with the remote down, the clone of the earlier run is served', async (t) => {
  const { sites, serverDir, gitServer } = await setup(t);
  const first = sites.get('sample');
  assert.equal(first.error, null);
  await gitServer.close();

  const logs = [];
  const again = new Sites({ dataDir: serverDir, log: (m) => logs.push(m) });
  await again.apply([{ name: 'sample', git: first.url, branch: null, dir: null, publish: 'push' }]);
  const state = again.get('sample');
  assert.equal(state.branch, 'master'); // read from the clone: the remote cannot be asked
  assert.equal(state.dir, 'site');
  assert.equal(state.siteDir, first.siteDir);
  assert.equal(state.head, first.head);
  assert.ok(state.error);
  assert.equal(logs.length, 1);
  assert.ok(fs.existsSync(path.join(state.siteDir, 'index.html')));
});

test('a repository without a site folder reports it', async (t) => {
  const root = tmpDir('bare-');
  const bare = bareRepo('plain', { 'README.md': 'x' }, { root });
  const server = await gitHttpServer(root);
  t.after(() => server.close());
  const logs = [];
  configureGit({ dataDir: tmpDir('data-'), credentials: '', author: { name: 'P', email: 'p@example.com' } });
  const sites = new Sites({ dataDir: tmpDir('server-'), log: (m) => logs.push(m) });
  await sites.apply([{ name: 'plain', git: `${server.url}/plain.git`, branch: null, dir: null, publish: 'push' }]);
  const state = sites.get('plain');
  assert.equal(state.error, 'no site folder (pages/ page/ site/ www/)');
  assert.equal(state.branch, 'main'); // the remote's default branch
  assert.equal(state.siteDir, null);

  // The folder appears later: the next sync recovers.
  const work = tmpDir('work-');
  sh('git', ['clone', '-q', bare, work]); // sh() blocks the event loop: never against the in-process git server
  fs.mkdirSync(path.join(work, 'www'));
  fs.writeFileSync(path.join(work, 'www', 'index.html'), 'x');
  sh('git', ['add', '-A'], work);
  sh('git', ['commit', '-qm', 'www'], work);
  sh('git', ['push', '-q', 'origin', 'main'], work);
  await sites.syncAll();
  assert.equal(state.error, null);
  assert.equal(state.dir, 'www');
});

test('Sites.apply clones new sites, keeps existing ones, forgets removed ones', async (t) => {
  const root = tmpDir('bare-');
  bareRepo('one', { 'pages/index.html': '1', 'docs/a.html': 'a' }, { root, branch: 'main' });
  bareRepo('two', { 'site/index.html': '2' }, { root, branch: 'dev' });
  const server = await gitHttpServer(root);
  t.after(() => server.close());
  configureGit({ dataDir: tmpDir('data-'), credentials: '', author: { name: 'P', email: 'p@example.com' } });
  const sites = new Sites({ dataDir: tmpDir('server-'), log: () => {} });
  const one = { name: 'one', git: `${server.url}/one.git`, branch: null, dir: null, publish: 'push' };
  const two = { name: 'two', git: `${server.url}/two.git`, branch: 'dev', dir: null, publish: 'branch' };

  await sites.apply([one, two]);
  assert.deepEqual(sites.list().map((s) => s.name), ['one', 'two']);
  const first = sites.get('one');
  assert.equal(first.dir, 'pages');
  assert.equal(first.siteDir, path.join(first.repoDir, 'pages'));
  assert.equal(first.root, path.join(path.dirname(first.root), 'one'));
  assert.equal(sites.get('two').branch, 'dev');
  assert.equal(sites.get('two').publish, 'branch');
  assert.equal(sites.get('nope'), null);
  fs.writeFileSync(path.join(first.repoDir, 'marker'), 'kept');

  await sites.apply([{ ...one, dir: 'docs', publish: 'branch' }]);
  assert.equal(sites.get('one'), first); // the same site, not re-cloned
  assert.equal(fs.readFileSync(path.join(first.repoDir, 'marker'), 'utf8'), 'kept');
  assert.equal(first.dir, 'docs');
  assert.equal(first.publish, 'branch');
  assert.equal(sites.get('two'), null);
  assert.equal(fs.existsSync(path.join(path.dirname(first.root), 'two')), false);

  await sites.apply([{ ...one, dir: '../etc' }]);
  assert.match(first.error, /does not exist/);
  assert.equal(first.siteDir, null);
  await sites.apply([{ ...one, dir: null }]);
  assert.equal(first.error, null);
  assert.equal(first.dir, 'pages');

  await sites.apply([]);
  assert.deepEqual(sites.list(), []);
  assert.equal(fs.existsSync(first.root), false);
});
