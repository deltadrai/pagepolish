import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from '../helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHEET = '/sample/001%20beispiel-blatt-%C3%BC%C3%97.html';
const ANNOTATE = '/_pagepolish/api/v1/annotate/reviews';

const toml = ({ gitServer, dav }) => `
[roles]
view = ["pages"]
comment = ["team"]
edit = ["leads"]
${dav ? `[folder]\nwebdav = "${dav.url}"\nuser = "${dav.user}"\n` : ''}
[[site]]
name = "sample"
git = "${gitServer.url}/sample.git"
`;

async function signIn(app, sub, groups) {
  app.provider.setUser({ sub, name: sub[0].toUpperCase() + sub.slice(1), email: `${sub}@example.com`, groups });
  const b = app.browser();
  assert.equal((await b.follow('/sample/')).status, 200);
  const { token } = JSON.parse(Buffer.from(b.jar.get('pagepolish_session').split('.')[0], 'base64url').toString('utf8'));
  return { b, token };
}

const me = (who, pathname) => who.b.request(`/_pagepolish/api/me?path=${encodeURIComponent(pathname)}`);

test('api/me: who is signed in and where the page discussion lives', async (t) => {
  const app = await startApp(t, { toml, dav: { 'angebot.html': '<p>Angebot</p>', 'team x/plan ü.html': '<p>Plan</p>' } });
  const lead = await signIn(app, 'lead', ['leads']);

  const res = await me(lead, SHEET);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json; charset=utf-8$/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), {
    user: { id: 'lead', name: 'Lead', roles: { view: true, comment: true, edit: true } },
    token: lead.token,
    context: { kind: 'site', site: 'sample', scope: 'live~sample', page: '001 beispiel-blatt-ü×.html', live: SHEET, openThreads: 0 },
    reviews: [],
  });

  const index = await (await me(lead, '/sample/')).json();
  assert.deepEqual(index.context, { kind: 'site', site: 'sample', scope: 'live~sample', page: 'index.html', live: '/sample/', openThreads: 0 });

  const plan = await (await me(lead, '/team%20x/plan%20%C3%BC.html')).json();
  assert.deepEqual(plan.context, {
    kind: 'folder', site: null, scope: 'folder', page: 'team x/plan ü.html', live: '/team%20x/plan%20%C3%BC.html', openThreads: 0,
  });
  assert.equal((await (await me(lead, '/')).json()).context.page, 'index.html');
  assert.equal((await (await me(lead, '/')).json()).context.scope, 'folder');
});

test('api/me: open threads for editors only', async (t) => {
  const app = await startApp(t, { toml });
  const lead = await signIn(app, 'lead', ['leads']);
  const anna = await signIn(app, 'anna', ['team']);
  const now = new Date().toISOString();
  const put = await fetch(new URL(`${ANNOTATE}/live~sample/comments/c1`, app.base), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${anna.token}`, Origin: app.env.origin, 'Content-Type': 'application/json', cookie: anna.b.cookie() },
    body: JSON.stringify({
      schema: 2, id: 'c1', page: 'index.html', url: 'http://x/', type: 'note', author: 'Anna', text: 'Preis fehlt', color: '#f59e0b',
      anchor: null, geom: null, visibility: 'shared', status: 'open', resolved: false, replies: [], createdAt: now, updatedAt: now,
    }),
  });
  assert.equal(put.status, 201);

  assert.equal((await (await me(lead, '/sample/')).json()).context.openThreads, 1);
  const forAnna = await (await me(anna, '/sample/')).json();
  assert.equal(forAnna.context.openThreads, 0);
  assert.deepEqual(forAnna.user.roles, { view: true, comment: true, edit: false });
  assert.equal(forAnna.token, anna.token);
});

test('api/me: needs a session but no bearer; bad paths are 400/404; no context outside sites and folder', async (t) => {
  const app = await startApp(t, { toml });
  const anon = await app.browser().request(`/_pagepolish/api/me?path=${encodeURIComponent(SHEET)}`);
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get('content-type'), /^application\/json/);

  const anna = await signIn(app, 'anna', ['team']);
  for (const [pathname, status] of [['/sample/%2e%2e/x.html', 404], ['/sample/.git/config', 404], ['/sample//x', 404], ['/sample/%E0', 400], ['sample/', 400]]) {
    const res = await me(anna, pathname);
    assert.equal(res.status, status, pathname);
    assert.match(res.headers.get('content-type'), /^application\/json/, pathname);
  }
  const missing = await anna.b.request('/_pagepolish/api/me');
  assert.equal(missing.status, 400);

  // No folder is configured: a path outside the sites has no discussion.
  assert.equal((await (await me(anna, '/angebot.html')).json()).context, null);
  assert.equal((await (await me(anna, '/_pagepolish/login')).json()).context, null);

  const viewer = await signIn(app, 'vera', ['pages']);
  const viewed = await (await me(viewer, SHEET)).json();
  assert.deepEqual(viewed.user.roles, { view: true, comment: false, edit: false });
  assert.equal(viewed.context.scope, 'live~sample');
});

test('bar.js and annotate.js: scripts behind the session, never redirected', async (t) => {
  const app = await startApp(t, { toml });
  const anon = app.browser();
  const anna = await signIn(app, 'anna', ['team']);
  for (const [url, file] of [['/_pagepolish/bar.js', 'public/bar.js'], ['/_pagepolish/annotate.js', 'vendor/annotate/annotate.js']]) {
    const refused = await anon.request(url);
    assert.equal(refused.status, 401, url);
    assert.equal(refused.headers.get('location'), null, url);

    const res = await anna.b.request(url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8', url);
    assert.equal(res.headers.get('cache-control'), 'no-cache', url);
    assert.equal(await res.text(), fs.readFileSync(path.join(ROOT, file), 'utf8'), url);
  }
});
