// Sealed values (HMAC-SHA256), the session cookie and role resolution.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_BYTES = 32;
const SESSION_COOKIE = 'pagepolish_session';

// The signing key lives in the data dir; sessions survive restarts, and a key
// file of the wrong size is a mistake to surface, never to paper over.
export function loadOrCreateKey(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, crypto.randomBytes(KEY_BYTES), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const key = fs.readFileSync(file);
  if (key.length !== KEY_BYTES) throw new Error(`${file} must hold exactly ${KEY_BYTES} bytes (found ${key.length})`);
  return key;
}

const mac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

export function seal(payload, key) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${mac(key, body).toString('base64url')}`;
}

// Returns the payload, or null for anything that is not a valid, unexpired
// value sealed with `key`. Never throws. `payload.exp` is in ms since epoch.
export function unseal(value, key, now = Date.now()) {
  try {
    if (typeof value !== 'string') return null;
    const parts = value.split('.');
    if (parts.length !== 2) return null;
    const [body, tag] = parts;
    // Compare the canonical encoding: decoding a tag first would let spare
    // bits and invalid characters through.
    const expected = Buffer.from(mac(key, body).toString('base64url'));
    const given = Buffer.from(tag);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (payload.exp !== undefined && !(payload.exp >= now)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function rolesFor(groups, roles) {
  const has = (list) => list.some((g) => groups.includes(g));
  const edit = has(roles.edit);
  const comment = edit || has(roles.comment);
  return { view: comment || has(roles.view), comment, edit };
}

export function parseCookies(header) {
  const out = new Map();
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const name = part.slice(0, i).trim();
    if (name && !out.has(name)) out.set(name, part.slice(i + 1).trim());
  }
  return out;
}

export function buildCookie(name, value, { secure, maxAge, path: cookiePath }) {
  const attrs = [`${name}=${value}`, 'HttpOnly', 'SameSite=Lax', `Path=${cookiePath}`, `Max-Age=${maxAge}`];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function readSession(req, key) {
  const value = parseCookies(req.headers?.cookie).get(SESSION_COOKIE);
  const p = unseal(value, key);
  if (!p || typeof p.exp !== 'number') return null;
  if (typeof p.id !== 'string' || typeof p.token !== 'string') return null;
  const groups = Array.isArray(p.groups) && p.groups.every((g) => typeof g === 'string') ? p.groups : [];
  return {
    id: p.id,
    name: typeof p.name === 'string' ? p.name : p.id,
    email: typeof p.email === 'string' ? p.email : '',
    groups,
    token: p.token,
    exp: p.exp,
  };
}

// No Domain attribute: the cookie stays host-only.
export function sessionCookie(user, key, { secure, hours }) {
  const exp = Date.now() + hours * 3600 * 1000;
  const { id, name, email, groups, token } = user;
  const value = seal({ id, name, email, groups, token, exp }, key);
  return buildCookie(SESSION_COOKIE, value, { secure, maxAge: Math.round(hours * 3600), path: '/' });
}

export function clearSessionCookie(secure) {
  return buildCookie(SESSION_COOKIE, '', { secure, maxAge: 0, path: '/' });
}

// Whether the request carries `Authorization: Bearer <token>` (timing-safe).
export function bearerMatches(req, token) {
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  if (!bearer || typeof token !== 'string') return false;
  const a = Buffer.from(bearer[1]);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
