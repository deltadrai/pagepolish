import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../helpers.mjs';

const BASE = '/_pagepolish/api/v1/annotate/reviews';
const PAGE = '/sample/001 beispiel-blatt-ü×.html';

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

// Signs `sub` in with `groups` in a browser of its own; returns the browser
// and the session's bearer token (read from the sealed cookie's payload).
async function signIn(app, sub, groups) {
  app.provider.setUser({ sub, name: sub[0].toUpperCase() + sub.slice(1), email: `${sub}@example.com`, groups });
  const b = app.browser();
  assert.equal((await b.follow('/sample/')).status, 200);
  const sealed = b.jar.get('pagepolish_session');
  const { token } = JSON.parse(Buffer.from(sealed.split('.')[0], 'base64url').toString('utf8'));
  return { b, token };
}

// A request the way Annotate sends it (same-origin fetch: Origin on writes).
function call(app, who, method, path, { body, token = who?.token, origin = method === 'GET' ? undefined : app.env.origin, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (origin) h.Origin = origin;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (who) h.cookie = who.b.cookie();
  return fetch(new URL(path, app.base), { method, headers: h, body: typeof body === 'string' ? body : body && JSON.stringify(body) });
}

function draft(id, extra = {}) {
  const now = new Date().toISOString();
  return {
    schema: 2, id, page: PAGE, url: 'http://x/', type: 'note', author: 'Mallory', authorId: 'mallory', text: 'Preis fehlt',
    color: '#f59e0b', anchor: null, geom: null, visibility: 'shared', status: 'open', resolved: false, resolvedBy: null,
    resolvedAt: null, assignee: null, assignedAt: null, replies: [], createdAt: now, updatedAt: now, editedAt: null, ...extra,
  };
}

const commentsUrl = (page = PAGE, scope = 'live~sample') => `${BASE}/${scope}/comments?page=${encodeURIComponent(page)}`;

test('API: missing bearer 401, viewer 403, wrong Origin on PUT 403', async (t) => {
  const app = await startApp(t, { toml });
  const anon = await call(app, null, 'GET', commentsUrl());
  assert.equal(anon.status, 401);
  assert.equal((await anon.json()).error, 'Not signed in');

  const anna = await signIn(app, 'anna', ['team']);
  const noBearer = await call(app, anna, 'GET', commentsUrl(), { token: null });
  assert.equal(noBearer.status, 401);
  assert.match(noBearer.headers.get('content-type'), /^application\/json; charset=utf-8$/);
  assert.equal(noBearer.headers.get('cache-control'), 'no-store');
  assert.equal((await call(app, anna, 'GET', commentsUrl(), { token: `${anna.token}x` })).status, 401);
  assert.equal((await call(app, anna, 'PUT', `${BASE}/live~sample/comments/c1`, { body: draft('c1'), token: null })).status, 401);

  const crossSite = await call(app, anna, 'PUT', `${BASE}/live~sample/comments/c1`, { body: draft('c1'), origin: 'https://evil.example' });
  assert.equal(crossSite.status, 403);
  assert.match(crossSite.headers.get('content-type'), /^application\/json/);
  assert.equal((await call(app, anna, 'PUT', `${BASE}/live~sample/comments/c1`, { body: draft('c1'), origin: null })).status, 403);
  assert.equal((await (await call(app, anna, 'GET', commentsUrl())).json()).comments.length, 0);

  const viewer = await signIn(app, 'vera', ['pages']);
  const viewed = await call(app, viewer, 'GET', commentsUrl());
  assert.equal(viewed.status, 403);
  assert.match(viewed.headers.get('content-type'), /^application\/json/);
  assert.equal((await call(app, viewer, 'PUT', `${BASE}/live~sample/comments/c1`, { body: draft('c1') })).status, 403);

  // Scopes that do not exist here.
  for (const scope of ['live~nosuch', 'folder', 'abcdef0123', 'nonsense']) {
    const res = await call(app, anna, 'GET', commentsUrl(PAGE, scope));
    assert.equal(res.status, 404, scope);
    assert.match(res.headers.get('content-type'), /^application\/json/);
  }
});

test('API: the requests Annotate 1.6.0 makes, end to end', async (t) => {
  const app = await startApp(t, { toml });
  const anna = await signIn(app, 'anna', ['team']);
  const ben = await signIn(app, 'ben', ['team']);
  const lead = await signIn(app, 'lead', ['leads']);
  const url = `${BASE}/live~sample/comments/c1`;

  const session = await call(app, anna, 'POST', `${BASE}/live~sample/session`, { body: {} });
  assert.equal(session.status, 200);
  const s = await session.json();
  assert.equal(s.token, anna.token);
  assert.ok(Date.parse(s.expiresAt) > Date.now());
  assert.deepEqual(s.reviewer, { id: 'anna', name: 'Anna', role: 'reviewer' });
  assert.equal((await (await call(app, lead, 'POST', `${BASE}/live~sample/session`)).json()).reviewer.role, 'author');

  const body = draft('c1');
  const created = await call(app, anna, 'PUT', url, { body, headers: { 'Idempotency-Key': 'k1' } });
  assert.equal(created.status, 201);
  const { comment } = await created.json();
  assert.equal(comment.author, 'Anna');
  assert.equal(comment.authorId, 'anna');
  assert.equal(comment.page, PAGE);
  assert.equal(comment.pagepolish.events, undefined); // the history travels on its own endpoint

  // A retry of the same request (the response was lost) answers the same.
  const retried = await call(app, anna, 'PUT', url, { body, headers: { 'Idempotency-Key': 'k1' } });
  assert.equal(retried.status, 201);
  assert.deepEqual((await retried.json()).comment, comment);
  // Without the key it is a second write from an old base: stale.
  const stale = await call(app, anna, 'PUT', url, { body: { ...body, text: 'other' }, headers: { 'Idempotency-Key': 'k2' } });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).comment.text, 'Preis fehlt');

  const listed = await call(app, ben, 'GET', commentsUrl());
  assert.equal(listed.status, 200);
  const etag = listed.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]{40}"$/);
  assert.deepEqual((await listed.json()).comments.map((c) => [c.id, c.author]), [['c1', 'Anna']]);
  const unchanged = await call(app, ben, 'GET', commentsUrl(), { headers: { 'If-None-Match': etag } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), etag);

  const notHis = await call(app, ben, 'PUT', url, { body: { ...body, text: 'mine now', updatedAt: comment.updatedAt } });
  assert.equal(notHis.status, 403);
  assert.equal(typeof (await notHis.json()).error, 'string');

  const replied = await call(app, ben, 'POST', `${url}/replies`, { body: { id: 'r1', text: 'Stimmt' }, headers: { 'Idempotency-Key': 'k3' } });
  assert.equal(replied.status, 200);
  assert.deepEqual((await replied.json()).comment.replies.map((r) => [r.id, r.author, r.text]), [['r1', 'Ben', 'Stimmt']]);
  assert.equal((await call(app, anna, 'GET', commentsUrl(), { headers: { 'If-None-Match': etag } })).status, 200);

  const history = await call(app, anna, 'GET', `${url}/activity`);
  assert.equal(history.status, 200);
  const { events } = await history.json();
  assert.deepEqual(events.map((e) => [e.kind, e.by.name]), [['created', 'Anna'], ['replied', 'Ben']]);
  assert.ok(events.every((e) => typeof e.at === 'string'));

  assert.equal((await call(app, anna, 'DELETE', `${url}/replies/r1`)).status, 403);
  const unreplied = await call(app, ben, 'DELETE', `${url}/replies/r1`);
  assert.equal(unreplied.status, 200);
  assert.deepEqual((await unreplied.json()).comment.replies, []);

  // Any commenter may resolve a colleague's thread (and nothing else of it).
  const latest = (await (await call(app, ben, 'GET', commentsUrl())).json()).comments[0];
  const resolvedByBen = await call(app, ben, 'PUT', url, { body: { ...body, status: 'resolved', resolved: true, updatedAt: latest.updatedAt } });
  assert.equal(resolvedByBen.status, 200);
  const afterResolve = (await resolvedByBen.json()).comment;
  assert.equal(afterResolve.resolved, true);
  assert.equal(afterResolve.text, 'Preis fehlt');
  assert.deepEqual((await (await call(app, anna, 'GET', `${url}/activity`)).json()).events.at(-1).by, { id: 'ben', name: 'Ben' });
  const benEdits = await call(app, ben, 'PUT', url, { body: { ...body, text: 'mine now', status: 'resolved', updatedAt: afterResolve.updatedAt } });
  assert.equal(benEdits.status, 403);
  assert.equal((await benEdits.json()).error, 'not_owner');
  const tooLong = await call(app, ben, 'POST', `${url}/replies`, { body: { id: 'r2', text: 'x'.repeat(5001) } });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).error, 'reply_too_long');

  assert.equal((await call(app, ben, 'DELETE', url)).status, 403);
  const deleted = await call(app, anna, 'DELETE', url, { headers: { 'Idempotency-Key': 'k4' } });
  assert.equal(deleted.status, 204);
  assert.equal(await deleted.text(), '');
  assert.equal((await call(app, anna, 'DELETE', url)).status, 410);
  assert.equal((await call(app, anna, 'PUT', url, { body })).status, 410);
  assert.deepEqual((await (await call(app, anna, 'GET', commentsUrl())).json()).comments, []);
});

test('API: bad requests', async (t) => {
  const app = await startApp(t, { toml });
  const anna = await signIn(app, 'anna', ['team']);
  const url = `${BASE}/live~sample/comments/c1`;

  assert.equal((await call(app, anna, 'PUT', url, { body: '{"page":' })).status, 400);
  assert.equal((await call(app, anna, 'PUT', url, { body: { ...draft('c1'), text: 'x'.repeat(300 * 1024) } })).status, 413);
  assert.equal((await call(app, anna, 'PUT', `${BASE}/live~sample/comments/a%20b`, { body: draft('a b') })).status, 400);
  assert.equal((await call(app, anna, 'PUT', url, { body: draft('c1', { page: 'a\u0001b' }) })).status, 400);
  assert.equal((await call(app, anna, 'GET', `${BASE}/live~sample/comments`)).status, 400);
  assert.equal((await call(app, anna, 'GET', `${BASE}/live~sample/nothing`)).status, 404);
  assert.equal((await call(app, anna, 'GET', `${BASE}/live~sample/comments/c1/activity`)).status, 404);
  const wrongMethod = await call(app, anna, 'POST', url, { body: draft('c1') });
  assert.equal(wrongMethod.status, 405);
  assert.match(wrongMethod.headers.get('content-type'), /^application\/json/);
  assert.equal((await call(app, anna, 'PUT', url, { body: draft('c1') })).status, 201);
});

test('API: the folder scope exists when a folder is configured', async (t) => {
  const app = await startApp(t, { toml, dav: { 'angebot.html': '<p>Angebot</p>' } });
  const anna = await signIn(app, 'anna', ['team']);
  const put = await call(app, anna, 'PUT', `${BASE}/folder/comments/c1`, { body: draft('c1', { page: '/angebot.html' }) });
  assert.equal(put.status, 201);
  const listed = await call(app, anna, 'GET', commentsUrl('/angebot.html', 'folder'));
  assert.deepEqual((await listed.json()).comments.map((c) => c.id), ['c1']);
  // Scopes keep their discussions apart.
  assert.deepEqual((await (await call(app, anna, 'GET', commentsUrl('/angebot.html'))).json()).comments, []);
});
