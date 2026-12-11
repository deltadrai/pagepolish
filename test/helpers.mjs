// Shared test helpers: temporary directories, bare git repositories, a git
// server over HTTP (git http-backend as CGI), and the whole app wired up
// behind a fake identity provider (startApp) with a cookie-keeping browser.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAgentRunner } from '../src/agent/run.mjs';
import { Comments } from '../src/comments.mjs';
import { loadEnv, parseSettings } from '../src/config.mjs';
import { configureGit } from '../src/git.mjs';
import { createHandler } from '../src/http.mjs';
import { Oidc } from '../src/oidc.mjs';
import { Sites } from '../src/sites.mjs';
import { StateRepo } from '../src/state.mjs';
import { WebDav } from '../src/webdav.mjs';
import { startFakeOidc } from './fake-oidc.mjs';
import { startFakeWebdav } from './fake-webdav.mjs';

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

export const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sample');
const FAKE_ACP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-acp-agent.mjs');

// The fake ACP agent (test/fake-acp-agent.mjs) with `steps`: its [agent]
// settings, a way to replace the script between rounds, and its event log.
export function fakeAgent(steps, { timeLimit = 60 } = {}) {
  const dir = tmpDir('fake-agent-');
  const script = path.join(dir, 'script.json');
  const logFile = path.join(dir, 'log.ndjson');
  const setScript = (s) => fs.writeFileSync(script, JSON.stringify(s));
  setScript(steps);
  process.env.FAKE_ACP_SCRIPT = script;
  process.env.FAKE_ACP_LOG = logFile;
  return {
    settings: { command: [process.execPath, FAKE_ACP], env: ['FAKE_ACP_SCRIPT', 'FAKE_ACP_LOG'], timeLimit },
    setScript,
    events: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

// An AgentRunner for `settings` ([agent]) as the server's own user, in a fresh data directory.
export function agentRunner(settings, { unsafeSameUser = true } = {}) {
  const data = tmpDir('agent-data-');
  return makeAgentRunner({
    settings: () => settings,
    ids: null,
    unsafeSameUser,
    home: path.join(data, 'work', 'agent-home'),
    workBase: path.join(data, 'work', 'runs'),
    runsDir: path.join(data, 'server', 'runs'),
    log: () => {},
  });
}

export function readTree(dir, base = dir) {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, readTree(abs, base));
    else files[path.relative(base, abs)] = fs.readFileSync(abs);
  }
  return files;
}

// A browser: cookies by hand, redirects followed on request.
export function browser(base) {
  const jar = new Map();
  const origin = new URL(base).origin;
  async function request(url, { method = 'GET', headers = {}, signal } = {}) {
    const target = new URL(url, base);
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(target, {
      method, redirect: 'manual', signal, headers: { ...(cookie && target.origin === origin ? { cookie } : {}), ...headers },
    });
    if (target.origin === origin) {
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split('; ');
        const i = pair.indexOf('=');
        if (pair.slice(i + 1) === '' || attrs.includes('Max-Age=0')) jar.delete(pair.slice(0, i));
        else jar.set(pair.slice(0, i), pair.slice(i + 1));
      }
    }
    return res;
  }
  async function follow(url, { signal } = {}) {
    let res = await request(url, { signal });
    for (let hops = 0; res.status >= 300 && res.status < 400 && hops < 8; hops++) {
      res = await request(new URL(res.headers.get('location'), new URL(url, base)).toString(), { signal });
      url = res.url || url;
    }
    return res;
  }
  return { request, follow, jar, cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
}

// A raw request: fetch() would normalise "/sample/../x".
export function rawGet(base, rawPath, headers = {}) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    http.get({ host: url.hostname, port: url.port, path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject);
  });
}

// The app on an ephemeral port: a fake identity provider with one user, a git
// server holding the `sample` site (from test/fixtures/sample), and optionally
// a fake WebDAV server (`dav`: { 'dir/file.html': content } for its root).
//   groups          the user's groups (the default settings let "pages" view)
//   toml            settings text, or a function ({ gitServer, dav }) => text
//   siteGit         the git URL of the `sample` site, instead of the server's
//   dav             files of the WebDAV folder; adds [folder] to the settings
//   webdavPassword  what the server is told is the WebDAV password
//   cacheSeconds    PAGEPOLISH_FOLDER_CACHE_SECONDS
//   extend          ({ sites, state, comments, webdav, serverDir, settings }) => more of
//                   the handler's context (e.g. reviews); returned as `extra`
export async function startApp(t, { groups = ['pages'], toml, siteGit, dav: davFiles, webdavPassword, cacheSeconds, extend } = {}) {
  const root = tmpDir('bare-');
  const bare = bareRepo('sample', readTree(FIXTURE), { branch: 'master', root });
  const gitServer = await gitHttpServer(root);
  const provider = await startFakeOidc();
  provider.setUser({ sub: 'anna', name: 'Anna', email: 'anna@example.com', groups });
  configureGit({ dataDir: tmpDir('data-'), credentials: '', author: { name: 'Pagepolish', email: 'bot@example.com' } });
  let dav = null;
  if (davFiles) {
    const davRoot = tmpDir('dav-');
    for (const [rel, content] of Object.entries(davFiles)) {
      fs.mkdirSync(path.dirname(path.join(davRoot, rel)), { recursive: true });
      fs.writeFileSync(path.join(davRoot, rel), content);
    }
    dav = await startFakeWebdav({ root: davRoot });
  }

  let handler;
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await provider.close();
    await gitServer.close();
    await dav?.close();
  });

  const env = loadEnv({
    PAGEPOLISH_PUBLIC_URL: base, PAGEPOLISH_STATE_REPO: 'unused', PAGEPOLISH_OIDC_ISSUER: provider.issuer,
    PAGEPOLISH_OIDC_CLIENT_ID: 'test-client', PAGEPOLISH_OIDC_CLIENT_SECRET: 'test-secret',
    ...(dav ? { PAGEPOLISH_WEBDAV_PASSWORD: webdavPassword ?? dav.password } : {}),
    ...(cacheSeconds === undefined ? {} : { PAGEPOLISH_FOLDER_CACHE_SECONDS: String(cacheSeconds) }),
  });
  const folderToml = dav ? `\n[folder]\nwebdav = "${dav.url}"\nuser = "${dav.user}"\n` : '';
  const settings = parseSettings(typeof toml === 'function' ? toml({ gitServer, dav }) : toml ?? `
[roles]
view = ["pages"]
${folderToml}
[[site]]
name = "sample"
git = "${siteGit ?? `${gitServer.url}/sample.git`}"
`);
  const key = crypto.randomBytes(32);
  const oidc = new Oidc({
    issuer: provider.issuer, clientId: 'test-client', clientSecret: 'test-secret',
    redirectUri: `${env.origin}/_pagepolish/callback`, groupsClaim: 'groups', key,
  });
  const logs = [];
  const serverDir = tmpDir('server-');
  const sites = new Sites({ dataDir: serverDir, log: (m) => logs.push(m) });
  await sites.apply(settings.sites);
  const webdav = settings.folder && new WebDav({
    url: settings.folder.webdav, user: settings.folder.user, password: env.webdavPassword,
    cacheDir: path.join(serverDir, 'cache'), cacheSeconds: env.folderCacheSeconds, log: (m) => logs.push(m),
  });
  // The state repository without a remote: comments need only its working tree.
  const stateDir = path.join(serverDir, 'state');
  fs.mkdirSync(path.join(stateDir, '.git'), { recursive: true });
  const state = new StateRepo({ url: 'unused', dir: stateDir, pushSeconds: 3600 });
  const comments = new Comments(state);
  const extra = (await extend?.({ sites, state, comments, webdav, serverDir, settings })) ?? {};
  handler = createHandler({ env, settings: () => settings, key, oidc, sites, state, comments, webdav: () => webdav, log: (m) => logs.push(m), ...extra });
  return { base, bare, sites, serverDir, settings, provider, logs, env, gitServer, dav, webdav, state, comments, extra, browser: () => browser(base) };
}
