// A fake WebDAV server on 127.0.0.1 for tests: GET, HEAD, PUT and COPY on the
// files under `root`, behind Basic auth, below the path prefix /dav/ (so URL
// joining is exercised). It enforces what Nextcloud does for the calls
// pagepolish makes: strong ETags (the quoted sha1 of the content), If-Match,
// If-None-Match and Overwrite. A directory answers GET with 501, as sabre does.
// Tests may change files in `root` directly. Every request is recorded,
// setFailure(503) makes the server fail them all, and failOnce(...) fails
// the next request of one kind on one file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const PREFIX = '/dav/';
const etagOf = (content) => `"${crypto.createHash('sha1').update(content).digest('hex')}"`;
const matches = (header, etag) => header.split(',').some((v) => v.trim() === '*' || v.trim().replace(/^W\//, '') === etag);

// The absolute path inside `root` for a request path below PREFIX, or null:
// every segment is decoded, and dot segments, dotfiles and separators are refused.
function localPath(root, pathname) {
  if (!pathname.startsWith(PREFIX)) return null;
  try {
    const parts = pathname.slice(PREFIX.length).split('/').map(decodeURIComponent);
    if (parts.some((p) => !p || p.startsWith('.') || /[/\\\0]/.test(p))) return null;
    return path.join(root, ...parts);
  } catch {
    return null;
  }
}

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});

const statOrNull = (file) => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};

export async function startFakeWebdav({ root, user = 'pages-bot', password = 'dav-secret', port = 0 }) {
  const expected = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  const requests = [];
  let failure = null;
  const once = [];

  async function handle(req, res, entry) {
    let forced = null;
    const reply = (status, headers = {}, body) => {
      if (forced) [status, headers, body] = [forced, {}, undefined];
      entry.status = status;
      res.writeHead(status, headers);
      res.end(body);
    };
    const body = await readBody(req);
    if (failure) return reply(failure);
    if (req.headers.authorization !== expected) return reply(401, { 'WWW-Authenticate': 'Basic realm="dav"' });
    const file = localPath(root, req.url.split('?', 1)[0]);
    if (!file) return reply(404);
    const armed = once.findIndex((f) => f.method === req.method && f.file === file);
    if (armed !== -1) {
      const [{ status, apply }] = once.splice(armed, 1);
      if (!apply) return reply(status);
      forced = status;
    }
    const stat = statOrNull(file);
    const isFile = Boolean(stat?.isFile());
    const etag = isFile ? etagOf(fs.readFileSync(file)) : null;

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (stat?.isDirectory()) return reply(501);
      if (!isFile) return reply(404);
      if (req.headers['if-none-match'] && matches(req.headers['if-none-match'], etag)) return reply(304, { ETag: etag });
      const content = fs.readFileSync(file);
      return reply(200, { ETag: etag, 'Content-Type': 'application/octet-stream', 'Content-Length': content.length }, req.method === 'HEAD' ? undefined : content);
    }
    if (req.method === 'PUT') {
      if (stat?.isDirectory() || !statOrNull(path.dirname(file))?.isDirectory()) return reply(409);
      if (req.headers['if-match'] && !(isFile && matches(req.headers['if-match'], etag))) return reply(412);
      if (req.headers['if-none-match'] === '*' && isFile) return reply(412);
      fs.writeFileSync(file, body);
      return reply(isFile ? 204 : 201, { ETag: etagOf(body) });
    }
    if (req.method === 'COPY') {
      if (!isFile) return reply(404);
      let target = null;
      try {
        target = localPath(root, new URL(req.headers.destination).pathname);
      } catch { /* not a URL */ }
      if (!target || !statOrNull(path.dirname(target))?.isDirectory()) return reply(409);
      const exists = Boolean(statOrNull(target));
      if (exists && req.headers.overwrite === 'F') return reply(412);
      fs.copyFileSync(file, target);
      return reply(exists ? 204 : 201);
    }
    return reply(405);
  }

  const server = http.createServer((req, res) => {
    const entry = { method: req.method, path: req.url, headers: req.headers, status: null };
    requests.push(entry);
    handle(req, res, entry).catch(() => res.destroy());
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}${PREFIX}`,
    user,
    password,
    root,
    requests,
    // Answer every request with this status (null: back to normal).
    setFailure: (status) => { failure = status; },
    // The next `method` request on `rel` (a path below root) gets `status`;
    // with apply it is carried out first, as when the server acted and the
    // answer was lost. Armed twice, it fails the next two.
    failOnce: ({ method, rel, status, apply = false }) => { once.push({ method, file: path.join(root, ...rel.split('/')), status, apply }); },
    // The number of requests so far, by method: { GET: 2, PUT: 1 }.
    stats: () => requests.reduce((counts, r) => ({ ...counts, [r.method]: (counts[r.method] ?? 0) + 1 }), {}),
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
