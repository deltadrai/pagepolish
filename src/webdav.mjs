// A small WebDAV client for the folder pages: read files through a disk cache,
// write one with If-Match, copy one without overwriting. Only the Basic
// Authorization header is ever sent; credentials appear in no error or log.
//
// The cache holds, per file, the body and a small JSON meta ({ rel, etag, type,
// checkedAt, origin }) named after the sha1 of the decoded path. A cached file
// is served without a request for `cacheSeconds` after it was last checked, then
// revalidated with If-None-Match.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { TYPES } from './serve.mjs';

// The server did not give us what we asked for (or could not be reached).
export class WebDavError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'WebDavError';
    this.status = status;
  }
}

// put or copy refused (412): the file changed since `etag`, or the copy's target exists.
export class PreconditionFailed extends Error {
  constructor(message) {
    super(message);
    this.name = 'PreconditionFailed';
  }
}

const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');
// Network errors and 5xx may pass; a stale copy stands in for them.
const transient = (error) => error.status === null || error.status >= 500;
let tmpCounter = 0;

export class WebDav {
  #base;
  #auth;
  #origin;
  #cacheDir;
  #cacheMs;
  #timeoutMs;
  #log;
  #inflight = new Map(); // rel -> the get() in progress
  #lastLogged = null;

  constructor({ url, user, password, cacheDir, cacheSeconds, timeoutMs = 15000, log = (m) => console.error(`[webdav] ${m}`) }) {
    this.#base = url.endsWith('/') ? url : `${url}/`;
    this.#auth = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
    // Cache entries of another server or user are not ours to serve.
    this.#origin = sha1(`${this.#base}\n${user}`);
    this.#cacheDir = path.resolve(cacheDir);
    this.#cacheMs = cacheSeconds * 1000;
    this.#timeoutMs = timeoutMs;
    this.#log = log;
  }

  // `rel` is a decoded path ("team x/angebot ü.html"); each segment is encoded here.
  #url(rel) {
    const parts = rel.split('/');
    if (parts.some((p) => !p || p === '.' || p === '..' || p.includes('\0'))) throw new Error(`WebDAV: bad path ${JSON.stringify(rel)}`);
    return this.#base + parts.map(encodeURIComponent).join('/');
  }

  async #request(method, rel, headers = {}, body) {
    const url = this.#url(rel);
    try {
      const res = await fetch(url, {
        method, body, redirect: 'manual', signal: AbortSignal.timeout(this.#timeoutMs),
        headers: { Authorization: this.#auth, ...headers },
      });
      return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
    } catch (error) {
      throw new WebDavError(`WebDAV ${method} failed: ${error.cause?.code ?? error.name}`);
    }
  }

  // Logs an error unless it is the one logged last; a good answer resets that.
  #note(error) {
    if (error.message === this.#lastLogged) return;
    this.#lastLogged = error.message;
    this.#log(error.message);
  }

  #files(rel) {
    const key = sha1(rel);
    return { body: path.join(this.#cacheDir, `${key}.body`), meta: path.join(this.#cacheDir, `${key}.json`) };
  }

  async #readCache(rel) {
    const files = this.#files(rel);
    try {
      const meta = JSON.parse(await fsp.readFile(files.meta, 'utf8'));
      if (meta.rel !== rel || meta.origin !== this.#origin) return null;
      return { meta, body: await fsp.readFile(files.body) };
    } catch {
      return null; // missing, half-written or corrupt: as good as not cached
    }
  }

  async #writeFile(file, content) {
    const tmp = `${file}.${process.pid}.${tmpCounter++}.tmp`;
    await fsp.writeFile(tmp, content);
    await fsp.rename(tmp, file);
  }

  async #writeMeta(rel, meta) {
    await this.#writeFile(this.#files(rel).meta, JSON.stringify({ rel, origin: this.#origin, ...meta }));
  }

  async #store(rel, body, meta) {
    await fsp.mkdir(this.#cacheDir, { recursive: true });
    await this.#writeFile(this.#files(rel).body, body);
    await this.#writeMeta(rel, meta);
  }

  invalidate(rel) {
    this.#inflight.delete(rel);
    const files = this.#files(rel);
    fs.rmSync(files.meta, { force: true });
    fs.rmSync(files.body, { force: true });
  }

  // { body, etag, type } or null when the file does not exist. Throws
  // WebDavError when the server cannot be asked and nothing usable is cached.
  get(rel) {
    let pending = this.#inflight.get(rel);
    if (!pending) {
      pending = this.#load(rel).finally(() => {
        if (this.#inflight.get(rel) === pending) this.#inflight.delete(rel);
      });
      this.#inflight.set(rel, pending);
    }
    return pending;
  }

  async #load(rel) {
    this.#url(rel); // refuse a bad path before touching the disk
    const cached = await this.#readCache(rel);
    const result = ({ meta, body }) => ({ body, etag: meta.etag, type: meta.type });
    if (cached && Date.now() - cached.meta.checkedAt < this.#cacheMs) return result(cached);

    let res;
    try {
      // Uncompressed: a server may suffix the ETag of a compressed answer
      // (Apache's mod_deflate adds -gzip), and If-Match needs the real one.
      const headers = { 'Accept-Encoding': 'identity', ...(cached?.meta.etag && { 'If-None-Match': cached.meta.etag }) };
      res = await this.#request('GET', rel, headers);
      if (res.status === 304 && cached) {
        this.#lastLogged = null;
        cached.meta.checkedAt = Date.now();
        await this.#writeMeta(rel, cached.meta).catch(() => {});
        return result(cached);
      }
      // 405 and 501 are how a server says "that is a folder".
      if ([404, 405, 501].includes(res.status)) {
        this.#lastLogged = null;
        this.invalidate(rel);
        return null;
      }
      if (res.status !== 200) throw new WebDavError(`WebDAV GET answered ${res.status}`, res.status);
    } catch (error) {
      if (!(error instanceof WebDavError)) throw error;
      this.#note(error);
      if (cached && transient(error)) return result(cached);
      throw error;
    }

    this.#lastLogged = null;
    const entry = {
      etag: res.headers.get('etag') ?? '',
      type: TYPES[path.extname(rel).toLowerCase()] ?? res.headers.get('content-type') ?? 'application/octet-stream',
      checkedAt: Date.now(),
    };
    // A cache that cannot be written (full disk) must not fail a good answer.
    await this.#store(rel, res.body, entry).catch((error) => this.#log(`cannot write the cache: ${error.code ?? error.name}`));
    return { body: res.body, etag: entry.etag, type: entry.type };
  }

  // Replaces `rel` if it still has `etag`. Returns the new etag (null if the
  // server did not send one). `force` writes whatever `rel` holds now: only
  // for putting back a file this client has just written.
  async put(rel, body, etag, { force = false } = {}) {
    if (!etag && !force) throw new Error('WebDAV put needs the etag of the version being replaced');
    const headers = { ...(!force && { 'If-Match': etag }), 'Content-Type': 'application/octet-stream' };
    const res = await this.#request('PUT', rel, headers, body);
    if (res.status === 412) throw new PreconditionFailed('the file has changed since it was read');
    if (res.status < 200 || res.status > 299) throw new WebDavError(`WebDAV PUT answered ${res.status}`, res.status);
    this.invalidate(rel);
    return { etag: res.headers.get('etag') ?? res.headers.get('oc-etag') };
  }

  // Copies `rel` to `destRel`, never replacing a file that is there.
  async copy(rel, destRel) {
    const res = await this.#request('COPY', rel, { Destination: this.#url(destRel), Overwrite: 'F' });
    if (res.status === 412) throw new PreconditionFailed('the copy already exists');
    if (res.status < 200 || res.status > 299) throw new WebDavError(`WebDAV COPY answered ${res.status}`, res.status);
    this.invalidate(destRel);
  }
}
