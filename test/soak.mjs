// Soak test: nothing may grow while the server serves, caches and flushes.
//
//   [SOAK_SECONDS=180] node test/soak.mjs
//
// The real server (server.mjs) as a child process with a fake identity
// provider, a git server holding a site of 400 pages, a fake WebDAV folder of
// 400 pages, and a state repository. PAGEPOLISH_POLL_SECONDS=1,
// PAGEPOLISH_FOLDER_CACHE_SECONDS=1 and PAGEPOLISH_STATE_PUSH_SECONDS=2 make
// the background work run at many times its normal rate. Meanwhile:
//   - the site is polled every second (by the server) and a page of it is
//     requested every second;
//   - the 400 folder pages are requested in a loop, so each is revalidated
//     against WebDAV about once a loop;
//   - a folder page is edited in the WebDAV root every 15 s and must show up;
//   - a comment is written every second through the Annotate API, as a
//     logged-in user, and the state repository pushes them every 2 s.
// Sampled every 5 s: the server's heap after a full GC (test/soak-probe.cjs),
// its resident memory, open file descriptors and child processes, the size and
// file count of the data directory (the state repository apart: its comment
// files grow by design, checked on their own) and the server log. After a
// warm-up none of them may trend upward. Linux only (/proc).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeOidc } from './fake-oidc.mjs';
import { startFakeWebdav } from './fake-webdav.mjs';
import { bareRepo, browser, gitHttpServer, sh, tmpDir } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const SECONDS = Number(process.env.SOAK_SECONDS || 180);
const WARMUP = Math.min(45, SECONDS / 4);
const PAGES = 400;
const SAMPLE_MS = 5000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const T = tmpDir('pagepolish-soak-');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));
const DATA = path.join(T, 'data');
const STATE_DIR = path.join(DATA, 'server', 'state');
const SITE_REPO = path.join(DATA, 'server', 'sites', 'soak', 'repo');
const page = (i, extra = '') => `<!doctype html><html><head><meta charset="utf-8"><title>Page ${i}</title></head><body><h1>Page ${i}</h1>${extra}${'<p>text</p>'.repeat(50)}</body></html>\n`;

// ---- the world around the server -----------------------------------------
const origins = path.join(T, 'origin');
fs.mkdirSync(origins);
const siteFiles = { 'pages/index.html': page('index') };
for (let i = 0; i < PAGES; i++) siteFiles[`pages/p${i}.html`] = page(i);
bareRepo('soak', siteFiles, { branch: 'main', root: origins });

const davRoot = path.join(T, 'dav');
fs.mkdirSync(davRoot);
for (let i = 0; i < PAGES; i++) fs.writeFileSync(path.join(davRoot, `f${i}.html`), page(`f${i}`));
const dav = await startFakeWebdav({ root: davRoot });
const git = await gitHttpServer(origins);
const oidc = await startFakeOidc();
oidc.setUser({ sub: 'anna', name: 'Anna', email: 'anna@example.com', groups: ['pages', 'pages-write'] });
const stateBare = bareRepo('state', {
  'pagepolish.toml': `[roles]
view = ["pages"]
comment = ["pages"]
edit = ["pages-write"]

[folder]
webdav = "${dav.url}"
user = "${dav.user}"

[[site]]
name = "soak"
git = "${git.url}/soak.git"
`,
}, { root: origins });

// ---- the server ----------------------------------------------------------
const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
const logFile = path.join(T, 'server.log');
const out = fs.openSync(logFile, 'a');
const probe = path.join(T, 'heap.json');
const server = spawn(process.execPath, ['--expose-gc', '--require', path.join(here, 'soak-probe.cjs'), path.join(repoRoot, 'server.mjs')], {
  cwd: T,
  stdio: ['ignore', out, out],
  env: {
    ...process.env,
    PAGEPOLISH_PUBLIC_URL: BASE,
    PAGEPOLISH_HOST: '127.0.0.1',
    PAGEPOLISH_PORT: String(port),
    PAGEPOLISH_DATA_DIR: DATA,
    PAGEPOLISH_STATE_REPO: `${git.url}/state.git`,
    PAGEPOLISH_OIDC_ISSUER: oidc.issuer,
    PAGEPOLISH_OIDC_CLIENT_ID: 'test-client',
    PAGEPOLISH_OIDC_CLIENT_SECRET: 'test-secret',
    PAGEPOLISH_WEBDAV_PASSWORD: dav.password,
    PAGEPOLISH_UNSAFE_SAME_USER: '1',
    PAGEPOLISH_POLL_SECONDS: '1',
    PAGEPOLISH_FOLDER_CACHE_SECONDS: '1',
    PAGEPOLISH_STATE_PUSH_SECONDS: '2',
    SOAK_PROBE_FILE: probe,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  },
});
let exited = false;
server.on('exit', () => { exited = true; });
process.on('exit', () => { if (!exited) server.kill('SIGKILL'); });

async function stopAll() {
  if (!exited) {
    server.kill('SIGTERM'); // a final flush of the state repository, then exit
    for (let i = 0; i < 100 && !exited; i++) await sleep(100);
    if (!exited) server.kill('SIGKILL');
  }
  await Promise.all([git.close(), dav.close(), oidc.close()]);
}

// ---- the user and the traffic ----------------------------------------------
const anna = browser(BASE);
let token = null;
const errors = []; // the first few, for the report
let failures = 0;
// A server that stalls must fail the run, not hang it: every request has a deadline.
const deadline = () => AbortSignal.timeout(30_000);
const noteError = (what) => {
  failures++;
  if (errors.length < 20) errors.push(what);
};
const counts = { comments: 0, folderGets: 0, siteGets: 0, edits: 0, editsSeen: 0 };

async function signIn() {
  const res = await anna.follow('/soak/', { signal: deadline() });
  if (res.status !== 200) throw new Error(`sign-in left at ${res.status}`);
  const me = await (await anna.request('/_pagepolish/api/me?path=%2Fsoak%2F', { signal: deadline() })).json();
  token = me.token;
}

async function get(urlPath, count, expect) {
  try {
    const res = await anna.request(urlPath, { signal: deadline() });
    const body = await res.text();
    counts[count]++;
    if (res.status !== 200) noteError(`GET ${urlPath} -> ${res.status}`);
    else if (expect && !body.includes(expect)) noteError(`GET ${urlPath} lacks "${expect}"`);
    return body;
  } catch (error) {
    noteError(`GET ${urlPath} failed: ${error.message}`);
    return '';
  }
}

async function writeComment(n) {
  const now = new Date().toISOString();
  const body = {
    schema: 2, id: `c${n}`, page: `p${n % PAGES}.html`, url: `${BASE}/soak/pages/p${n % PAGES}.html`, type: 'note', text: `Soak comment ${n}`,
    color: '#f59e0b', anchor: null, geom: null, visibility: 'shared', status: 'open', resolved: false, resolvedBy: null,
    resolvedAt: null, assignee: null, assignedAt: null, replies: [], createdAt: now, updatedAt: now, editedAt: null,
  };
  try {
    // (the browser helper sends no bodies: fetch with its cookie)
    const res = await fetch(`${BASE}/_pagepolish/api/v1/annotate/reviews/live~soak/comments/c${n}`, {
      method: 'PUT',
      signal: deadline(),
      headers: { cookie: anna.cookie(), Authorization: `Bearer ${token}`, Origin: BASE, 'Content-Type': 'application/json', 'Idempotency-Key': `k${n}` },
      body: JSON.stringify(body),
    });
    const answer = await res.text();
    if (res.status === 201) counts.comments++;
    else noteError(`PUT comment c${n} -> ${res.status} ${answer.slice(0, 80)}`);
  } catch (error) {
    noteError(`PUT comment c${n} failed: ${error.message}`);
  }
}

let running = true;
// Every second: a comment, and a page of the site.
async function everySecond() {
  for (let n = 0; running; n++) {
    const next = Date.now() + 1000;
    await Promise.all([writeComment(n), get(`/soak/p${n % PAGES}.html`, 'siteGets', `Page ${n % PAGES}`)]);
    await sleep(Math.max(0, next - Date.now()));
  }
}
// The folder pages in a loop: 400 requests in about ten seconds.
async function folderLoop() {
  for (let i = 0; running; i = (i + 1) % PAGES) {
    await get(`/f${i}.html`, 'folderGets', `Page f${i}`);
    await sleep(25);
  }
}
// Every 15 s a page of the folder changes at its source; the next request must show it.
async function editLoop() {
  for (let n = 1; running; n++) {
    await sleep(15_000);
    if (!running) return;
    const i = (n * 7) % PAGES;
    const marker = `edit-${n}`;
    fs.writeFileSync(path.join(davRoot, `f${i}.html`), page(`f${i}`, `<p>${marker}</p>`));
    counts.edits++;
    await sleep(3000); // the cache holds for one second
    const body = await get(`/f${i}.html`, 'folderGets');
    if (body.includes(marker)) counts.editsSeen++;
    else noteError(`edit ${marker} of f${i}.html not served after 3 s`);
  }
}

// ---- measuring -------------------------------------------------------------
function walk(dir, skip = () => false) {
  let bytes = 0;
  let files = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (skip(abs)) continue;
    if (entry.isDirectory()) {
      const inner = walk(abs, skip);
      bytes += inner.bytes;
      files += inner.files;
    } else {
      try { bytes += fs.statSync(abs).size; files++; } catch { /* replaced meanwhile */ }
    }
  }
  return { bytes, files };
}

const childrenOfServer = () => {
  let n = 0;
  for (const p of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try { if (fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' ')[1] === String(server.pid)) n++; } catch { /* gone */ }
  }
  return n;
};

function sample() {
  const status = fs.readFileSync(`/proc/${server.pid}/status`, 'utf8');
  const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)[1]);
  // Children before and after the fds: a git that starts or exits in between
  // would put or take its pipes, so only a sample with none on both sides is "quiet".
  const before = childrenOfServer();
  const fds = fs.readdirSync(`/proc/${server.pid}/fd`).length;
  const children = Math.max(before, childrenOfServer());
  const quiet = before === 0 && children === 0;
  // The state clone holds the comment files (growing by design) and its .git.
  const data = walk(DATA, (abs) => abs === STATE_DIR);
  const stateGit = walk(path.join(STATE_DIR, '.git'));
  const stateTree = walk(STATE_DIR, (abs) => abs === path.join(STATE_DIR, '.git') || abs === path.join(STATE_DIR, 'comments'));
  const logLines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length;
  let fetchAge = Infinity;
  try { fetchAge = (Date.now() - fs.statSync(path.join(SITE_REPO, '.git', 'FETCH_HEAD')).mtimeMs) / 1000; } catch { /* not yet */ }
  let heapKb = 0;
  let externalKb = 0;
  try {
    const m = JSON.parse(fs.readFileSync(probe, 'utf8'));
    heapKb = Math.round(m.heapUsed / 1024);
    externalKb = Math.round(m.external / 1024);
  } catch { /* not yet */ }
  return {
    rssKb, heapKb, externalKb, fds, children, quiet, bytes: data.bytes, files: data.files, logLines, fetchAge,
    stateGitBytes: stateGit.bytes, stateTreeFiles: stateTree.files, comments: counts.comments,
  };
}

const remoteCommits = () => Number(sh('git', ['rev-list', '--count', 'HEAD'], stateBare).trim());

// ---- run -------------------------------------------------------------------
const samples = [];
let failed = 1;
try {
  const until = async (fn, what, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (exited) throw new Error(`the server exited early; see ${logFile}`);
      if (await Promise.resolve().then(fn).catch(() => false)) return;
      await sleep(200);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  await until(async () => (await fetch(`${BASE}/healthz`, { signal: deadline() })).ok, 'the server');
  await until(async () => { await signIn(); return true; }, 'sign-in');
  await until(() => fs.existsSync(path.join(SITE_REPO, '.git', 'FETCH_HEAD')), 'the site polls');
  // The first pass over the folder fills its cache; it is not part of the soak.
  for (let i = 0; i < PAGES; i++) await get(`/f${i}.html`, 'folderGets', `Page f${i}`);
  if (errors.length) throw new Error(`warm-up failed: ${errors.join('; ')}`);
  const commits0 = remoteCommits();

  const tasks = [everySecond(), folderLoop(), editLoop()];
  const start = Date.now();
  while (Date.now() - start < SECONDS * 1000) {
    const t = Math.round((Date.now() - start) / 1000);
    const s = { ...sample(), t };
    samples.push(s);
    console.log(`t=${String(t).padStart(4)}s heap=${(s.heapKb / 1024).toFixed(2)}MiB ext=${(s.externalKb / 1024).toFixed(2)}MiB rss=${(s.rssKb / 1024).toFixed(1)}MiB fds=${s.fds} children=${s.children} data=${(s.bytes / 1024).toFixed(0)}KiB/${s.files} files state.git=${(s.stateGitBytes / 1024).toFixed(0)}KiB comments=${s.comments} log=${s.logLines} lines`);
    await sleep(SAMPLE_MS);
  }
  running = false;
  await Promise.all(tasks);
  const commits = remoteCommits() - commits0;
  // With the load stopped only the site poll runs now and then: some look finds no child.
  let idle = Infinity;
  for (let i = 0; i < 30 && idle > 0; i++) {
    idle = Math.min(idle, sample().children);
    await sleep(200);
  }

  // After warm-up: compare the first and last thirds (medians), so one GC cycle
  // does not decide the result.
  const steady = samples.filter((s) => s.t >= WARMUP);
  const third = Math.max(1, Math.floor(steady.length / 3));
  const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const early = steady.slice(0, third);
  const late = steady.slice(-third);
  const growth = (k, keep = () => true) => {
    const e = early.filter(keep);
    const l = late.filter(keep);
    return e.length && l.length ? median(l.map((s) => s[k])) - median(e.map((s) => s[k])) : 0;
  };
  // The fd count is compared over quiet samples (no git running) in the first
  // and last half of the steady phase; with fewer than 3 in either, it was not measured.
  const quietOf = (xs) => xs.filter((s) => s.quiet);
  const fdEarly = quietOf(steady.slice(0, Math.ceil(steady.length / 2)));
  const fdLate = quietOf(steady.slice(Math.ceil(steady.length / 2)));
  const fdMeasured = fdEarly.length >= 3 && fdLate.length >= 3;
  const fdGrowth = fdMeasured ? median(fdLate.map((s) => s.fds)) - median(fdEarly.map((s) => s.fds)) : NaN;
  // Resident memory climbs while the allocator warms up, then saw-tooths with the
  // collector: judge it on the second half of the run only, by its lows.
  const half = samples.filter((s) => s.t >= SECONDS / 2);
  const h3 = Math.max(1, Math.floor(half.length / 3));
  const minGrowth = (k) => Math.min(...half.slice(-h3).map((s) => s[k])) - Math.min(...half.slice(0, h3).map((s) => s[k]));
  const last = samples.at(-1);
  const first = steady[0];
  const written = last.comments - first.comments;
  const results = [
    [growth('heapKb') < 1024, `heap after full GC: ${(growth('heapKb') / 1024).toFixed(2)} MiB growth (limit 1)`],
    [growth('externalKb') < 1024, `native (external) memory: ${(growth('externalKb') / 1024).toFixed(2)} MiB growth (limit 1)`],
    [minGrowth('rssKb') < 8 * 1024, `resident memory, second half, lows: ${(minGrowth('rssKb') / 1024).toFixed(1)} MiB growth (limit 8)`],
    // A running git holds a few pipes: only samples with no child are compared.
    [fdMeasured && fdGrowth <= 2, fdMeasured
      ? `open file descriptors (quiet samples only): ${fdGrowth} growth`
      : `open file descriptors NOT MEASURED: ${fdEarly.length} and ${fdLate.length} quiet samples in the two halves (3 needed each)`],
    // A git run may be going at the instant of a sample; a leaked one would be in every one.
    [Math.max(...late.map((s) => s.children)) <= 4 && idle === 0,
      `child processes: at most ${Math.max(...late.map((s) => s.children))} while busy, ${idle} once the load stopped`],
    // Each hand edit lengthens one cached page by a few bytes; nothing else may grow.
    [last.files === first.files && Math.abs(last.bytes - first.bytes) < 2048 + 64 * counts.edits,
      `data dir beyond the state repository: ${first.files} → ${last.files} files, ${first.bytes} → ${last.bytes} bytes (limit +${2048 + 64 * counts.edits})`],
    [last.stateTreeFiles === first.stateTreeFiles, `state repository files other than comments: ${first.stateTreeFiles} → ${last.stateTreeFiles}`],
    [written > 0 && (last.stateGitBytes - first.stateGitBytes) / written < 64 * 1024,
      `state repository .git: +${((last.stateGitBytes - first.stateGitBytes) / 1024).toFixed(0)} KiB for ${written} comments (limit 64 KiB each)`],
    [last.logLines - first.logLines <= (last.t - first.t) / 60 + 1, `server log: +${last.logLines - first.logLines} lines in ${last.t - first.t} s (limit one a minute)`],
    [steady.every((s) => s.fetchAge < 5), `site polled every second: FETCH_HEAD at most ${Math.max(...steady.map((s) => s.fetchAge)).toFixed(1)} s old (limit 5)`],
    [commits >= SECONDS / 5, `state flushes pushed ${commits} commits to the remote (at least ${Math.ceil(SECONDS / 5)})`],
    [counts.comments >= SECONDS * 0.9, `comments written: ${counts.comments}`],
    [counts.edits > 0 && counts.editsSeen === counts.edits, `folder edits served after 3 s: ${counts.editsSeen} of ${counts.edits}`],
    [failures === 0, `requests that failed (30 s deadline each): ${failures}${errors.length ? ` (${errors.slice(0, 3).join('; ')})` : ''} of ${counts.folderGets + counts.siteGets + counts.comments}`],
  ];
  for (const [ok, label] of results) console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
  failed = results.filter(([ok]) => !ok).length;
  if (failed) console.log(`\n${failed} check(s) failed; server log tail:\n${fs.readFileSync(logFile, 'utf8').split('\n').slice(-12).join('\n')}`);
  else console.log('\nno growth');
} catch (error) {
  console.log(`soak aborted: ${error.message}`);
} finally {
  running = false;
  await stopAll();
}
process.exit(failed ? 1 : 0);
