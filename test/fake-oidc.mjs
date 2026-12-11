// A fake OpenID provider on 127.0.0.1 for tests. It enforces what a real one
// does, so a round trip proves the client really sends them: PKCE (the
// code_verifier must hash to the code_challenge) and client_secret_basic.
// ID tokens are unsigned (`alg: none`); pagepolish does not check signatures.
import crypto from 'node:crypto';
import http from 'node:http';

const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const formDecode = (s) => new URLSearchParams(`x=${s}`).get('x');

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { data += c; });
    req.on('end', () => resolve(data));
  });
}

// Options: port; clientId, clientSecret, groupsClaim (defaults below);
// discoveryIssuer (advertise a different issuer); omitFromDiscovery (field
// names to leave out); discoveryOverrides (fields to replace). setClaims() merges extra or overriding claims into the
// next ID tokens (use it to break iss, aud, exp or nonce). setUser() names who
// signs in next; addUser() adds a user that a browser picks with the cookie
// `fake_oidc_user=<sub>` (so several browsers sign in as different people).
export async function startFakeOidc({
  port = 0, clientId = 'test-client', clientSecret = 'test-secret', groupsClaim = 'groups',
  discoveryIssuer, omitFromDiscovery = [], discoveryOverrides = {},
} = {}) {
  let user = { sub: 'anna', name: 'Anna', email: 'anna@example.com', groups: [] };
  let claims = {};
  const users = new Map();
  const codes = new Map();
  let issuer = '';

  const fail = (res, status, error) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
  };

  function authorize(req, url, res) {
    const q = url.searchParams;
    const picked = /(?:^|;\s*)fake_oidc_user=([^;]*)/.exec(req.headers.cookie || '');
    const challenge = q.get('code_challenge');
    if (q.get('response_type') !== 'code' || q.get('client_id') !== clientId || !q.get('redirect_uri')
      || !challenge || q.get('code_challenge_method') !== 'S256' || !q.get('state') || !q.get('nonce')) {
      return fail(res, 400, 'invalid_request');
    }
    const code = crypto.randomBytes(16).toString('base64url');
    codes.set(code, {
      nonce: q.get('nonce'), challenge, redirectUri: q.get('redirect_uri'), user: (picked && users.get(picked[1])) || user,
    });
    const back = new URL(q.get('redirect_uri'));
    back.searchParams.set('code', code);
    back.searchParams.set('state', q.get('state'));
    res.writeHead(302, { location: back.toString() }).end();
  }

  async function token(req, res) {
    const auth = /^Basic (.+)$/.exec(req.headers.authorization || '');
    const [id, secret] = auth ? Buffer.from(auth[1], 'base64').toString().split(/:(.*)/s) : [];
    const form = new URLSearchParams(await readBody(req));
    if (!auth || formDecode(id) !== clientId || formDecode(secret ?? '') !== clientSecret) return fail(res, 401, 'invalid_client');
    const entry = codes.get(form.get('code'));
    codes.delete(form.get('code'));
    if (form.get('grant_type') !== 'authorization_code' || !entry || entry.redirectUri !== form.get('redirect_uri')) {
      return fail(res, 400, 'invalid_grant');
    }
    const verifier = form.get('code_verifier') || '';
    if (crypto.createHash('sha256').update(verifier).digest('base64url') !== entry.challenge) return fail(res, 400, 'invalid_grant');

    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: issuer, sub: entry.user.sub, aud: clientId, iat: now, exp: now + 300, nonce: entry.nonce,
      ...(entry.user.name === undefined ? {} : { name: entry.user.name }),
      ...(entry.user.email === undefined ? {} : { email: entry.user.email }),
      ...(entry.user.groups === undefined ? {} : { [groupsClaim]: entry.user.groups }),
      ...claims,
    };
    const idToken = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.`;
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ access_token: crypto.randomBytes(8).toString('hex'), token_type: 'Bearer', id_token: idToken }));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      const doc = {
        issuer: discoveryIssuer ?? issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
      };
      Object.assign(doc, discoveryOverrides);
      for (const field of omitFromDiscovery) delete doc[field];
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
    } else if (req.method === 'GET' && url.pathname === '/authorize') {
      authorize(req, url, res);
    } else if (req.method === 'POST' && url.pathname === '/token') {
      await token(req, res);
    } else {
      fail(res, 404, 'not_found');
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${server.address().port}`;

  return {
    issuer,
    setUser(next) { user = { ...next }; },
    addUser(next) { users.set(next.sub, { ...next }); },
    setClaims(next) { claims = { ...next }; },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
