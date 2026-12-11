// Hand-written OIDC authorization-code flow with PKCE. The ID token comes
// straight from the token endpoint over TLS, so its signature is not checked
// (spec 6.2); its claims are.
import crypto from 'node:crypto';
import { buildCookie, parseCookies, seal, unseal } from './session.mjs';

const LOGIN_COOKIE = 'pagepolish_login';
const LOGIN_PATH = '/_pagepolish/';
const LOGIN_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 60;
const HTTP_TIMEOUT_MS = 10_000;

const random = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const trimSlash = (s) => s.replace(/\/+$/, '');
const formEncode = (s) => new URLSearchParams({ x: s }).toString().slice(2);

// Only a local absolute path may be a post-login target. A backslash or a
// control character is out too: browsers treat `/\host` like `//host`.
function safeReturnTo(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return '/';
  return value;
}

export function clearLoginCookie(secure) {
  return buildCookie(LOGIN_COOKIE, '', { secure, maxAge: 0, path: LOGIN_PATH });
}

async function fetchJson(url, init, what) {
  let res;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch {
    throw new Error(`${what}: request failed`);
  }
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw new Error(`${what}: HTTP ${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`${what}: response is not JSON`);
  }
}

function decodeIdToken(idToken) {
  const parts = typeof idToken === 'string' ? idToken.split('.') : [];
  if (parts.length !== 3) throw new Error('ID token is malformed');
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (claims && typeof claims === 'object' && !Array.isArray(claims)) return claims;
  } catch { /* fall through */ }
  throw new Error('ID token is malformed');
}

const str = (v) => (typeof v === 'string' && v ? v : undefined);

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

function parseUrl(value, what) {
  try {
    return new URL(value);
  } catch {
    throw new Error(`OIDC discovery: ${what} is not a valid URL`);
  }
}

// The unsigned ID token and the client secret are only safe over TLS. Plain
// http is tolerated for a provider on this very machine (tests, local dev).
function requireSecureTransport(issuer, endpoints) {
  const loopbackIssuer = issuer.protocol === 'http:' && LOOPBACK.has(issuer.hostname);
  if (issuer.protocol !== 'https:' && !loopbackIssuer) throw new Error('OIDC discovery: the issuer must use https');
  for (const [what, url] of Object.entries(endpoints)) {
    if (loopbackIssuer ? !LOOPBACK.has(url.hostname) : url.protocol !== 'https:') {
      throw new Error(`OIDC discovery: ${what} must use https${loopbackIssuer ? ' on the loopback host' : ''}`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`OIDC discovery: ${what} must use https`);
  }
}

export class Oidc {
  #issuer;
  #clientId;
  #clientSecret;
  #redirectUri;
  #groupsClaim;
  #scopes;
  #key;
  #endpoints = null;

  constructor({ issuer, clientId, clientSecret, redirectUri, groupsClaim = 'groups', scopes = 'openid profile email', key }) {
    this.#issuer = issuer;
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.#redirectUri = redirectUri;
    this.#groupsClaim = groupsClaim;
    this.#scopes = scopes;
    this.#key = key;
  }

  get #secure() {
    return this.#redirectUri.startsWith('https:');
  }

  async discover() {
    const issuerUrl = parseUrl(this.#issuer, 'issuer');
    requireSecureTransport(issuerUrl, {});
    const url = `${trimSlash(this.#issuer)}/.well-known/openid-configuration`;
    const doc = await fetchJson(url, { headers: { accept: 'application/json' } }, 'OIDC discovery');
    if (typeof doc?.issuer !== 'string' || trimSlash(doc.issuer) !== trimSlash(this.#issuer)) {
      throw new Error('OIDC discovery: issuer in the discovery document does not match the configured issuer');
    }
    for (const field of ['authorization_endpoint', 'token_endpoint']) {
      if (!str(doc[field])) throw new Error(`OIDC discovery: ${field} is missing`);
    }
    requireSecureTransport(issuerUrl, {
      authorization_endpoint: parseUrl(doc.authorization_endpoint, 'authorization_endpoint'),
      token_endpoint: parseUrl(doc.token_endpoint, 'token_endpoint'),
    });
    this.#endpoints = { authorize: doc.authorization_endpoint, token: doc.token_endpoint };
  }

  startLogin(returnTo) {
    if (!this.#endpoints) throw new Error('OIDC: discover() has not run');
    const state = random(16);
    const nonce = random(16);
    const verifier = random(32);
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

    const url = new URL(this.#endpoints.authorize);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.#clientId);
    url.searchParams.set('redirect_uri', this.#redirectUri);
    url.searchParams.set('scope', this.#scopes);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');

    const sealed = seal({ state, nonce, verifier, returnTo: safeReturnTo(returnTo), exp: Date.now() + LOGIN_SECONDS * 1000 }, this.#key);
    const cookie = buildCookie(LOGIN_COOKIE, sealed, { secure: this.#secure, maxAge: LOGIN_SECONDS, path: LOGIN_PATH });
    return { location: url.toString(), cookie };
  }

  async finishLogin(query, cookieHeader) {
    if (!this.#endpoints) throw new Error('OIDC: discover() has not run');
    const providerError = query.get('error');
    if (providerError) {
      throw new Error(`login refused by the provider: ${/^[A-Za-z0-9_.-]{1,64}$/.test(providerError) ? providerError : 'error'}`);
    }
    const login = unseal(parseCookies(cookieHeader).get(LOGIN_COOKIE), this.#key);
    if (!login || ![login.state, login.nonce, login.verifier].every((v) => typeof v === 'string')) {
      throw new Error('login cookie is missing, invalid or expired');
    }
    const state = query.get('state') ?? '';
    if (state.length !== login.state.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(login.state))) {
      throw new Error('state does not match the login attempt');
    }
    const code = query.get('code');
    if (!code) throw new Error('authorization code is missing');

    const claims = await this.#exchange(code, login.verifier);
    this.#validate(claims, login.nonce);
    return { user: this.#userFrom(claims), returnTo: safeReturnTo(login.returnTo) };
  }

  async #exchange(code, verifier) {
    const basic = Buffer.from(`${formEncode(this.#clientId)}:${formEncode(this.#clientSecret)}`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: this.#redirectUri, code_verifier: verifier,
    });
    const tokens = await fetchJson(this.#endpoints.token, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    }, 'token endpoint');
    return decodeIdToken(tokens?.id_token);
  }

  #validate(claims, nonce) {
    if (typeof claims.iss !== 'string' || trimSlash(claims.iss) !== trimSlash(this.#issuer)) throw new Error('ID token issuer does not match');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.#clientId)) throw new Error('ID token audience does not include this client');
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now() - CLOCK_SKEW_SECONDS * 1000) throw new Error('ID token has expired');
    if (typeof claims.nonce !== 'string' || claims.nonce !== nonce) throw new Error('ID token nonce does not match');
    if (!str(claims.sub)) throw new Error('ID token has no subject');
  }

  #userFrom(claims) {
    const groups = claims[this.#groupsClaim];
    return {
      id: claims.sub,
      name: str(claims.name) || str(claims.preferred_username) || str(claims.email) || claims.sub,
      email: str(claims.email) || '',
      groups: Array.isArray(groups) && groups.every((g) => typeof g === 'string') ? groups : [],
    };
  }
}
