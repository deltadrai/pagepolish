import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { Oidc, clearLoginCookie } from '../../src/oidc.mjs';
import { startFakeOidc } from '../fake-oidc.mjs';

const REDIRECT = 'http://127.0.0.1:8080/_pagepolish/callback';
const fakeUser = { sub: 'u-1', name: 'Anna Beispiel', email: 'anna@example.com', groups: ['pages', 'pages-write'] };

async function setup(t, { fake = {}, oidc = {} } = {}) {
  const provider = await startFakeOidc(fake);
  t.after(() => provider.close());
  provider.setUser(fakeUser);
  const key = crypto.randomBytes(32);
  const client = new Oidc({
    issuer: provider.issuer, clientId: 'test-client', clientSecret: 'test-secret',
    redirectUri: REDIRECT, groupsClaim: 'groups', key, ...oidc,
  });
  await client.discover();
  return { provider, client, key };
}

// Plays the browser: follows /authorize without following the final redirect.
async function authorize(location) {
  const res = await fetch(location, { redirect: 'manual' });
  assert.equal(res.status, 302);
  return new URL(res.headers.get('location')).searchParams;
}
const loginCookie = (setCookie) => setCookie.split(';')[0];

test('startLogin asks for openid profile email by default', async (t) => {
  const { client } = await setup(t);
  assert.equal(new URL(client.startLogin('/').location).searchParams.get('scope'), 'openid profile email');
});

test('configured scopes reach the authorize URL and the round trip still works', async (t) => {
  const { client } = await setup(t, { oidc: { scopes: 'openid profile email groups' } });
  const { location, cookie } = client.startLogin('/x.html');
  assert.equal(new URL(location).searchParams.get('scope'), 'openid profile email groups');
  const { user } = await client.finishLogin(await authorize(location), loginCookie(cookie));
  assert.equal(user.id, 'u-1');
});

test('OIDC round trip against the fake provider', async (t) => {
  const { client } = await setup(t);
  const { location, cookie } = client.startLogin('/bom/x.html');
  const query = await authorize(location);
  assert.equal(query.get('state'), new URL(location).searchParams.get('state'));
  const { user, returnTo } = await client.finishLogin(query, loginCookie(cookie));
  assert.deepEqual(user, { id: 'u-1', name: 'Anna Beispiel', email: 'anna@example.com', groups: ['pages', 'pages-write'] });
  assert.equal(returnTo, '/bom/x.html');
});

test('startLogin builds an authorization request with PKCE S256, state and nonce', async (t) => {
  const { client, provider } = await setup(t);
  const { location, cookie } = client.startLogin('/');
  const url = new URL(location);
  assert.equal(url.origin + url.pathname, `${provider.issuer}/authorize`);
  const p = url.searchParams;
  assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('client_id'), 'test-client');
  assert.equal(p.get('redirect_uri'), REDIRECT);
  assert.equal(p.get('scope'), 'openid profile email');
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.match(p.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.ok(p.get('state').length >= 22);
  assert.ok(p.get('nonce').length >= 22);
  assert.notEqual(client.startLogin('/').location, location);
  for (const a of ['HttpOnly', 'SameSite=Lax', 'Path=/_pagepolish/', 'Max-Age=600']) {
    assert.ok(cookie.split('; ').includes(a), a);
  }
  assert.ok(cookie.startsWith('pagepolish_login='));
  assert.ok(!cookie.split('; ').includes('Secure'));
});

test('the login cookie is Secure when the redirect URI is https', async (t) => {
  const { client } = await setup(t, { oidc: { redirectUri: 'https://pages.example.org/_pagepolish/callback' } });
  assert.ok(client.startLogin('/').cookie.split('; ').includes('Secure'));
  assert.ok(clearLoginCookie(true).split('; ').includes('Secure'));
  const c = clearLoginCookie(false);
  assert.match(c, /^pagepolish_login=;/);
  for (const a of ['Max-Age=0', 'HttpOnly', 'Path=/_pagepolish/']) assert.ok(c.split('; ').includes(a), a);
});

test('finishLogin rejects a wrong state', async (t) => {
  const { client } = await setup(t);
  const { location, cookie } = client.startLogin('/');
  const query = await authorize(location);
  query.set('state', 'forged');
  await assert.rejects(client.finishLogin(query, loginCookie(cookie)), /state/);
  query.delete('state');
  await assert.rejects(client.finishLogin(query, loginCookie(cookie)), /state/);
});

test('finishLogin rejects a wrong nonce', async (t) => {
  const { client, provider } = await setup(t);
  const { location, cookie } = client.startLogin('/');
  const query = await authorize(location);
  provider.setClaims({ nonce: 'someone-elses-nonce' });
  await assert.rejects(client.finishLogin(query, loginCookie(cookie)), /nonce/);
});

test('returnTo that is not a local path becomes /', async (t) => {
  const { client } = await setup(t);
  for (const bad of ['//evil.example/x', 'https://evil.example/', '/\\evil.example', 'evil', '', undefined, '/a\r\nSet-Cookie: x=y']) {
    const { location, cookie } = client.startLogin(bad);
    const { returnTo } = await client.finishLogin(await authorize(location), loginCookie(cookie));
    assert.equal(returnTo, '/', String(bad));
  }
  const { location, cookie } = client.startLogin('/a/b.html?x=1#h');
  assert.equal((await client.finishLogin(await authorize(location), loginCookie(cookie))).returnTo, '/a/b.html?x=1#h');
});

test('finishLogin rejects an expired ID token, a wrong aud and a wrong iss', async (t) => {
  const { client, provider } = await setup(t);
  const attempt = async () => {
    const { location, cookie } = client.startLogin('/');
    return client.finishLogin(await authorize(location), loginCookie(cookie));
  };
  provider.setClaims({ exp: Math.floor(Date.now() / 1000) - 120 });
  await assert.rejects(attempt(), /expired/);
  provider.setClaims({ aud: 'someone-else' });
  await assert.rejects(attempt(), /audience/);
  provider.setClaims({ iss: 'https://evil.example' });
  await assert.rejects(attempt(), /issuer/);
  provider.setClaims({});
  assert.equal((await attempt()).user.id, 'u-1');
});

test('finishLogin tolerates 60 s of clock skew and accepts aud as an array', async (t) => {
  const { client, provider } = await setup(t);
  provider.setClaims({ exp: Math.floor(Date.now() / 1000) - 30, aud: ['other', 'test-client'] });
  const { location, cookie } = client.startLogin('/');
  const { user } = await client.finishLogin(await authorize(location), loginCookie(cookie));
  assert.equal(user.id, 'u-1');
});

test('finishLogin without a login cookie, with a foreign or garbled one', async (t) => {
  const { client, provider } = await setup(t);
  const { location } = client.startLogin('/');
  const query = await authorize(location);
  await assert.rejects(client.finishLogin(query, ''), /login/);
  await assert.rejects(client.finishLogin(query, undefined), /login/);
  await assert.rejects(client.finishLogin(query, 'pagepolish_login=garbage'), /login/);
  await assert.rejects(client.finishLogin(query, 'pagepolish_session=x'), /login/);
  const other = new Oidc({ issuer: provider.issuer, clientId: 'test-client', clientSecret: 'test-secret', redirectUri: REDIRECT, groupsClaim: 'groups', key: crypto.randomBytes(32) });
  await other.discover();
  const foreign = other.startLogin('/').cookie;
  await assert.rejects(client.finishLogin(query, loginCookie(foreign)), /login/);
});

test('finishLogin treats an error from the provider as a failure', async (t) => {
  const { client } = await setup(t);
  const { cookie } = client.startLogin('/');
  const q = new URLSearchParams({ error: 'access_denied', error_description: 'nope', state: 'x' });
  await assert.rejects(client.finishLogin(q, loginCookie(cookie)), /access_denied/);
  const hostile = new URLSearchParams({ error: '<script>alert(1)</script>' });
  await assert.rejects(client.finishLogin(hostile, loginCookie(cookie)), (e) => !e.message.includes('<script>'));
});

test('finishLogin fails when the provider refuses the client credentials', async (t) => {
  const { provider, key } = await setup(t);
  const client = new Oidc({
    issuer: provider.issuer, clientId: 'test-client', clientSecret: 'wrong',
    redirectUri: REDIRECT, groupsClaim: 'groups', key,
  });
  await client.discover();
  const { location, cookie } = client.startLogin('/');
  await assert.rejects(client.finishLogin(await authorize(location), loginCookie(cookie)), /token/);
});

test('finishLogin fails without a code', async (t) => {
  const { client } = await setup(t);
  const { location, cookie } = client.startLogin('/');
  const query = new URLSearchParams({ state: new URL(location).searchParams.get('state') });
  await assert.rejects(client.finishLogin(query, loginCookie(cookie)), /code/);
});

test('groups come from the configured claim; missing or malformed means none', async (t) => {
  const { client, provider } = await setup(t, { oidc: { groupsClaim: 'roles' } });
  const login = async () => {
    const { location, cookie } = client.startLogin('/');
    return (await client.finishLogin(await authorize(location), loginCookie(cookie))).user;
  };
  provider.setClaims({ roles: ['x', 'y'] });
  assert.deepEqual((await login()).groups, ['x', 'y']);
  provider.setClaims({ roles: 'x' });
  assert.deepEqual((await login()).groups, []);
  provider.setClaims({ roles: ['x', 3] });
  assert.deepEqual((await login()).groups, []);
  provider.setClaims({});
  assert.deepEqual((await login()).groups, []);
});

test('name falls back to preferred_username, email, then sub', async (t) => {
  const { client, provider } = await setup(t);
  const login = async () => {
    const { location, cookie } = client.startLogin('/');
    return (await client.finishLogin(await authorize(location), loginCookie(cookie))).user;
  };
  provider.setUser({ sub: 's', email: 'e@example.com' });
  provider.setClaims({ preferred_username: 'pu' });
  assert.equal((await login()).name, 'pu');
  provider.setClaims({});
  assert.equal((await login()).name, 'e@example.com');
  provider.setUser({ sub: 's' });
  const u = await login();
  assert.equal(u.name, 's');
  assert.equal(u.email, '');
});

test('discover rejects an issuer mismatch and an incomplete document', async (t) => {
  const mismatch = await startFakeOidc({ discoveryIssuer: 'https://evil.example' });
  t.after(() => mismatch.close());
  const mk = (issuer) => new Oidc({ issuer, clientId: 'c', clientSecret: 's', redirectUri: REDIRECT, groupsClaim: 'groups', key: crypto.randomBytes(32) });
  await assert.rejects(mk(mismatch.issuer).discover(), /issuer/);

  const incomplete = await startFakeOidc({ omitFromDiscovery: ['token_endpoint'] });
  t.after(() => incomplete.close());
  await assert.rejects(mk(incomplete.issuer).discover(), /token_endpoint/);

  const dead = await startFakeOidc({});
  const url = dead.issuer;
  await dead.close();
  await assert.rejects(mk(url).discover());
});

test('discover ignores a trailing slash on the configured issuer', async (t) => {
  const provider = await startFakeOidc({});
  t.after(() => provider.close());
  const client = new Oidc({ issuer: `${provider.issuer}/`, clientId: 'test-client', clientSecret: 'test-secret', redirectUri: REDIRECT, groupsClaim: 'groups', key: crypto.randomBytes(32) });
  await client.discover();
  assert.match(client.startLogin('/').location, /\/authorize\?/);
});

test('startLogin before discover is an error', () => {
  const client = new Oidc({ issuer: 'http://x', clientId: 'c', clientSecret: 's', redirectUri: REDIRECT, groupsClaim: 'groups', key: crypto.randomBytes(32) });
  assert.throws(() => client.startLogin('/'), /discover/);
});

const mkClient = (issuer) => new Oidc({ issuer, clientId: 'c', clientSecret: 's', redirectUri: REDIRECT, groupsClaim: 'groups', key: crypto.randomBytes(32) });

// One mock per test (stacked mocks do not restore cleanly); `doc` can be changed between calls.
function stubDiscovery(t, issuer, doc) {
  const state = { doc };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ issuer, ...state.doc }), { status: 200 }));
  return state;
}

test('discover requires https endpoints for an https issuer', async (t) => {
  const issuer = 'https://idp.example.org';
  const good = { authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` };
  const stub = stubDiscovery(t, issuer, good);
  await mkClient(issuer).discover();
  for (const bad of [
    { token_endpoint: `http://idp.example.org/token` },
    { token_endpoint: `http://127.0.0.1/token` },
    { authorization_endpoint: `http://idp.example.org/authorize` },
    { token_endpoint: 'not a url' },
    { token_endpoint: 'ftp://idp.example.org/token' },
  ]) {
    stub.doc = { ...good, ...bad };
    await assert.rejects(mkClient(issuer).discover(), /https|valid URL/, JSON.stringify(bad));
  }
});

test('discover rejects a non-loopback http issuer and a malformed issuer without a request', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not be called'); });
  await assert.rejects(mkClient('http://idp.example.org').discover(), /https/);
  await assert.rejects(mkClient('http://127.0.0.1.example.org').discover(), /https/);
  await assert.rejects(mkClient('idp.example.org').discover(), /valid URL/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('a loopback http issuer may only name loopback endpoints', async (t) => {
  const evil = await startFakeOidc({ discoveryOverrides: { token_endpoint: 'https://idp.example.org/token' } });
  t.after(() => evil.close());
  await assert.rejects(mkClient(evil.issuer).discover(), /loopback/);
  const ok = await startFakeOidc({});
  t.after(() => ok.close());
  await mkClient(ok.issuer).discover();
});
