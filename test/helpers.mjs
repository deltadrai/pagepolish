// Shared test helpers: temporary directories, bare git repositories and a git
// server over HTTP (git http-backend as CGI).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const made = [];
process.on('exit', () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

export function tmpDir(prefix = 'pagepolish-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

// Git for test setup: ignores the developer's own git config.
const cleanEnv = () => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
});

export function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Creates <root>/<name>.git as a bare repository whose `branch` holds one
// commit with `files`. With no files the repository stays empty. Returns its
// path; pass the same `root` to gitHttpServer() to serve it.
export function bareRepo(name, files = {}, { branch = 'main', root = tmpDir('bare-') } = {}) {
  const bare = path.join(root, `${name}.git`);
  sh('git', ['init', '-q', '--bare', '-b', branch, bare]);
  sh('git', ['config', 'http.receivepack', 'true'], bare);
  if (Object.keys(files).length) {
    const work = tmpDir('seed-');
    sh('git', ['init', '-q', '-b', branch], work);
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
      fs.writeFileSync(path.join(work, rel), content);
    }
    sh('git', ['add', '-A'], work);
    sh('git', ['commit', '-q', '-m', 'initial'], work);
    sh('git', ['push', '-q', bare, `${branch}:${branch}`], work);
  }
  return bare;
}

// Parses the head of a CGI response: header lines, a blank line, the body.
function splitCgi(buffer) {
  const crlf = buffer.indexOf('\r\n\r\n');
  const lf = buffer.indexOf('\n\n');
  const [end, gap] = crlf !== -1 && (lf === -1 || crlf < lf) ? [crlf, 4] : [lf, 2];
  if (end === -1) return null;
  return { head: buffer.subarray(0, end).toString('latin1'), rest: buffer.subarray(end + gap) };
}

// Serves the bare repositories under `root` at http://127.0.0.1:<port>/<name>.git
// with `git http-backend`. Pushing is allowed (http.receivepack is set by
// bareRepo). With `auth` ({ user, password }) every request needs Basic auth.
export async function gitHttpServer(root, { auth } = {}) {
  const expected = auth && `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    if (expected && req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      req.resume();
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    const env = {
      ...cleanEnv(),
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      REQUEST_METHOD: req.method,
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers['content-type'] || '',
      REMOTE_ADDR: '127.0.0.1',
    };
    if (req.headers['content-length']) env.CONTENT_LENGTH = req.headers['content-length'];
    if (req.headers['content-encoding']) env.HTTP_CONTENT_ENCODING = req.headers['content-encoding'];
    if (auth) env.REMOTE_USER = auth.user;

    const child = spawn('git', ['http-backend'], { env });
    let buffered = Buffer.alloc(0);
    let headersSent = false;
    child.stdout.on('data', (chunk) => {
      if (headersSent) {
        res.write(chunk);
        return;
      }
      buffered = Buffer.concat([buffered, chunk]);
      const parts = splitCgi(buffered);
      if (!parts) return;
      const headers = {};
      let status = 200;
      for (const line of parts.head.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i === -1) continue;
        const key = line.slice(0, i).trim();
        const value = line.slice(i + 1).trim();
        if (key.toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers[key] = value;
      }
      res.writeHead(status, headers);
      headersSent = true;
      if (parts.rest.length) res.write(parts.rest);
    });
    child.stdout.on('end', () => {
      if (!headersSent) res.writeHead(500);
      res.end();
    });
    child.stderr.resume();
    child.on('error', () => res.destroy());
    child.stdin.on('error', () => {});
    req.pipe(child.stdin);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
