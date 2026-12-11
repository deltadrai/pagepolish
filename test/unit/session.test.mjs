import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  clearSessionCookie, loadOrCreateKey, readSession, rolesFor, seal, sessionCookie, unseal,
} from '../../src/session.mjs';
import { tmpDir } from '../helpers.mjs';

const user = { id: 'anna', name: 'Anna', email: 'anna@example.com', groups: ['pages'], token: 'tok' };
const cookieValue = (setCookie) => setCookie.split(';')[0].split('=').slice(1).join('=');
const reqWith = (cookie) => ({ headers: cookie === undefined ? {} : { cookie } });

test('seal/unseal round trip, tamper and expiry', () => {
  const key = crypto.randomBytes(32);
  const v = seal({ id: 'anna', exp: 2000 }, key);
  assert.deepEqual(unseal(v, key, 1000), { id: 'anna', exp: 2000 });
  assert.equal(unseal(v.slice(0, -2) + 'xx', key, 1000), null);
  assert.equal(unseal(v, key, 3000), null);
  assert.equal(unseal(v, crypto.randomBytes(32), 1000), null);
});

test('unseal never throws on malformed input', () => {
  const key = crypto.randomBytes(32);
  const mac = (s) => crypto.createHmac('sha256', key).update(s).digest('base64url');
  const notJson = Buffer.from('not json').toString('base64url');
  const notObject = Buffer.from('42').toString('base64url');
  for (const bad of [undefined, null, 42, {}, '', '.', 'abc', 'a.b', 'a.b.c', '.x', 'x.', `${notJson}.${mac(notJson)}`, `${notObject}.${mac(notObject)}`]) {
    assert.equal(unseal(bad, key), null, String(bad));
  }
});

test('rolesFor: edit implies comment implies view', () => {
  assert.deepEqual(rolesFor(['pages-write'], { view: ['pages'], comment: ['pages'], edit: ['pages-write'] }),
    { view: true, comment: true, edit: true });
  assert.deepEqual(rolesFor(['other'], { view: ['pages'], comment: [], edit: [] }),
    { view: false, comment: false, edit: false });
  assert.deepEqual(rolesFor(['c'], { view: ['v'], comment: ['c'], edit: ['e'] }),
    { view: true, comment: true, edit: false });
  assert.deepEqual(rolesFor([], { view: ['v'], comment: ['c'], edit: ['e'] }),
    { view: false, comment: false, edit: false });
});

test('loadOrCreateKey creates a private 32 byte key once and reuses it', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'nested', 'deeper', 'session.key');
  const key = loadOrCreateKey(file);
  assert.equal(key.length, 32);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(loadOrCreateKey(file), key);
});

test('loadOrCreateKey refuses a key file of the wrong length and leaves it alone', () => {
  const file = path.join(tmpDir(), 'session.key');
  fs.writeFileSync(file, 'short');
  assert.throws(() => loadOrCreateKey(file), /32 bytes/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'short');
});

test('session cookie round trip', () => {
  const key = crypto.randomBytes(32);
  const set = sessionCookie(user, key, { secure: true, hours: 12 });
  const got = readSession(reqWith(`other=1; pagepolish_session=${cookieValue(set)}; x=y`), key);
  assert.deepEqual({ ...got, exp: undefined }, { ...user, exp: undefined });
  assert.ok(Math.abs(got.exp - (Date.now() + 12 * 3600 * 1000)) < 5000);
});

test('session cookie attributes', () => {
  const key = crypto.randomBytes(32);
  const secure = sessionCookie(user, key, { secure: true, hours: 2 });
  assert.match(secure, /^pagepolish_session=[A-Za-z0-9_.-]+;/);
  for (const a of ['HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=7200', 'Secure']) {
    assert.ok(secure.split('; ').includes(a), a);
  }
  assert.ok(!/Domain/i.test(secure));
  assert.ok(!sessionCookie(user, key, { secure: false, hours: 2 }).split('; ').includes('Secure'));
});

test('readSession rejects missing, tampered, foreign-key and expired cookies', () => {
  const key = crypto.randomBytes(32);
  const value = cookieValue(sessionCookie(user, key, { secure: false, hours: 1 }));
  assert.equal(readSession(reqWith(undefined), key), null);
  assert.equal(readSession(reqWith(''), key), null);
  assert.equal(readSession(reqWith('pagepolish_session='), key), null);
  assert.equal(readSession(reqWith(`pagepolish_session=${value.slice(0, -2)}xx`), key), null);
  assert.equal(readSession(reqWith(`pagepolish_session=${value}`), crypto.randomBytes(32)), null);
  const expired = seal({ ...user, exp: Date.now() - 1000 }, key);
  assert.equal(readSession(reqWith(`pagepolish_session=${expired}`), key), null);
  // a validly sealed value without the user fields is no session
  assert.equal(readSession(reqWith(`pagepolish_session=${seal({ exp: Date.now() + 1000 }, key)}`), key), null);
  // the login cookie is not a session
  assert.equal(readSession(reqWith(`pagepolish_login=${value}`), key), null);
});

test('clearSessionCookie expires the cookie', () => {
  const c = clearSessionCookie(true);
  assert.match(c, /^pagepolish_session=;/);
  for (const a of ['Max-Age=0', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Secure']) assert.ok(c.split('; ').includes(a), a);
  assert.ok(!clearSessionCookie(false).split('; ').includes('Secure'));
});

test('a MAC tag only verifies in its canonical encoding', () => {
  const key = crypto.randomBytes(32);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  for (let i = 0; i < 300; i += 1) {
    const v = seal({ n: i, exp: 2000 }, key);
    assert.ok(unseal(v, key, 1000));
    assert.equal(unseal(`${v}!`, key, 1000), null);
    assert.equal(unseal(`${v}=`, key, 1000), null);
    assert.equal(unseal(`${v}A`, key, 1000), null);
    // every other final character decodes to the same bytes for some of
    // these, so none may be accepted
    for (const c of alphabet) {
      if (c !== v.at(-1)) assert.equal(unseal(v.slice(0, -1) + c, key, 1000), null, `${v} -> ${c}`);
    }
    assert.equal(unseal(`${v.slice(0, -2)}xx`, key, 1000) === null, !v.endsWith('xx'));
  }
});
