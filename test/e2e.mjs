// End-to-end test: the real server (server.mjs) with a fake identity provider,
// git sites from bare repositories served over HTTP, a state repository, a
// fake WebDAV folder, and two colleagues in Playwright browser contexts:
// anna (pages-write: edit) and ben (pages: comment).
//
//   npm run e2e        (once before: npx playwright install chromium)
//
// Prints "ok <name>" or "not ok <name>" per check and exits non-zero on any
// failure. Child processes and temporary directories are removed either way.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startFakeOidc } from './fake-oidc.mjs';
import { startFakeWebdav } from './fake-webdav.mjs';
import { bareRepo, FIXTURE, gitHttpServer, readTree, tmpDir } from './helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHEET = '001 beispiel-blatt-ü×.html';
const SHEET_URL = `/sample/${encodeURIComponent(SHEET)}`;
const FOLDER_URL = '/angebot.html';
const DEADLINE = Date.now() + 170_000;

let failures = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function check(ok, name) {
  console.log(`${ok ? 'ok' : 'not ok'} ${name}`);
  if (!ok) failures++;
  return ok;
}
async function until(fn, timeout = 10_000, every = 250) {
  const end = Math.min(Date.now() + timeout, DEADLINE);
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(every);
  }
  return null;
}

async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// ---- the world around the server ----------------------------------------
const T = tmpDir('pagepolish-e2e-');
const origins = path.join(T, 'origin');
fs.mkdirSync(origins);
bareRepo('sample', readTree(FIXTURE), { branch: 'master', root: origins });
bareRepo('demo', { 'www/index.html': '<!doctype html><html><body><h1>Demo</h1></body></html>\n' }, { root: origins });
const git = await gitHttpServer(origins);

const davRoot = path.join(T, 'dav');
fs.mkdirSync(path.join(davRoot, 'team x'), { recursive: true });
fs.writeFileSync(path.join(davRoot, 'angebot.html'),
  '<!doctype html><html><head><meta charset="utf-8"><title>Angebot</title></head><body><h1>Angebot für die Werkstatt</h1><p>Preis auf Anfrage.</p></body></html>\n');
fs.writeFileSync(path.join(davRoot, 'team x', 'plan ü.html'), '<!doctype html><html><body><h1>Plan</h1></body></html>\n');
const dav = await startFakeWebdav({ root: davRoot });

const oidc = await startFakeOidc();
oidc.addUser({ sub: 'anna', name: 'Anna', email: 'anna@example.com', groups: ['pages', 'pages-write'] });
oidc.addUser({ sub: 'ben', name: 'Ben', email: 'ben@example.com', groups: ['pages'] });
oidc.setUser({ sub: 'nobody', name: 'Nobody', groups: [] });

bareRepo('state', {
  'pagepolish.toml': `[roles]
view = ["pages"]
comment = ["pages"]
edit = ["pages-write"]

[folder]
webdav = "${dav.url}"
user = "${dav.user}"

[[site]]
name = "sample"
git = "${git.url}/sample.git"

[[site]]
name = "demo"
git = "${git.url}/demo.git"
`,
}, { root: origins });

// ---- the server ----------------------------------------------------------
const port = await freePort();
const BASE = `http://127.0.0.1:${port}`;
const serverLog = path.join(T, 'server.log');
const out = fs.openSync(serverLog, 'a');
const server = spawn(process.execPath, [path.join(repoRoot, 'server.mjs')], {
  cwd: T,
  stdio: ['ignore', out, out],
  env: {
    ...process.env,
    PAGEPOLISH_PUBLIC_URL: BASE,
    PAGEPOLISH_HOST: '127.0.0.1',
    PAGEPOLISH_PORT: String(port),
    PAGEPOLISH_DATA_DIR: path.join(T, 'data'),
    PAGEPOLISH_STATE_REPO: `${git.url}/state.git`,
    PAGEPOLISH_OIDC_ISSUER: oidc.issuer,
    PAGEPOLISH_OIDC_CLIENT_ID: 'test-client',
    PAGEPOLISH_OIDC_CLIENT_SECRET: 'test-secret',
    PAGEPOLISH_WEBDAV_PASSWORD: dav.password,
    PAGEPOLISH_UNSAFE_SAME_USER: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  },
});
let serverExited = false;
server.on('exit', () => { serverExited = true; });
process.on('exit', () => { if (!serverExited) server.kill('SIGKILL'); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

let browser = null;
async function cleanUp() {
  await browser?.close().catch(() => {});
  if (!serverExited) {
    server.kill('SIGTERM');
    if (!(await until(async () => serverExited, 10_000, 100))) server.kill('SIGKILL');
  }
  await Promise.all([git.close(), dav.close(), oidc.close()]);
}

// ---- people --------------------------------------------------------------
async function person(sub, locale) {
  const context = await browser.newContext({ locale, viewport: { width: 1280, height: 900 } });
  // The fake provider signs this browser in as `sub` (pagepolish never serves /authorize).
  await context.addCookies([{ name: 'fake_oidc_user', value: sub, domain: '127.0.0.1', path: '/authorize' }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`# ${sub}: page error: ${e.message}`));
  return { sub, context, page };
}

// Opens `url` (signing in on the way if needed) and waits until Annotate has
// read the page's comments once, so it holds its token and reviewer.
async function visit(who, url) {
  const read = who.page.waitForResponse((r) => r.request().method() === 'GET' && r.url().includes('/comments?page='), { timeout: 20_000 });
  await who.page.goto(BASE + url);
  await read;
}

// The real Annotate UI: switch review mode on, drag across the element's text,
// write the comment, press Comment.
async function comment(who, selector, text) {
  const { page } = who;
  const launch = page.locator('#__an_launch');
  if (await launch.isVisible()) await launch.click();
  const box = await page.locator(selector).first().boundingBox();
  await page.mouse.move(box.x + 2, box.y + Math.min(10, box.height / 2));
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + Math.min(10, box.height / 2), { steps: 8 });
  await page.mouse.up();
  const composer = page.locator('#__an_compose.an-show');
  await composer.waitFor({ timeout: 5000 });
  await composer.locator('textarea').fill(text);
  await composer.locator('button', { hasText: 'Comment' }).click();
}

async function openPanel(who) {
  const { page } = who;
  const launch = page.locator('#__an_launch');
  if (await launch.isVisible()) await launch.click();
  if (!(await page.locator('#__an_panel.an-open').count())) await page.locator('#__an_bar button[aria-label="Comments"]').click();
}

const card = (who, text) => who.page.locator('#__an_list .an-card', { hasText: text });
const shows = (who, text) => until(async () => (await card(who, text).count()) > 0);
const showsReply = (who, text) => until(async () => (await who.page.locator('#__an_list .an-reply', { hasText: text }).count()) > 0);

async function reply(who, threadText, text) {
  const thread = card(who, threadText);
  await thread.locator('.an-cact button', { hasText: 'Reply' }).click();
  await thread.locator('.an-replybox textarea').fill(text);
  await thread.locator('.an-replybox button.an-primary').click();
}

const barText = (who) => who.page.locator('#__pagepolish_bar .bar').innerText().catch(() => '');

// One discussion: anna comments, ben sees it and replies, anna sees the reply.
async function discussion(where, url, selector, anna, ben) {
  await visit(anna, url);
  await visit(ben, url);
  await openPanel(ben);
  const text = `Bitte prüfen (${where})`;
  await comment(anna, selector, text);
  check(await shows(ben, text), `${where}: ben sees anna's comment within 10 s`);
  const answer = `Erledigt, Ben (${where})`;
  await reply(ben, text, answer);
  check(await showsReply(anna, answer), `${where}: anna sees ben's reply within 10 s`);
}

try {
  check(await until(async () => (await fetch(`${BASE}/healthz`)).ok, 30_000, 200), 'the server starts');
  browser = await chromium.launch();
  const anna = await person('anna', 'de-DE');
  const ben = await person('ben', 'en-US');

  await discussion('git site', SHEET_URL, 'main h1', anna, ben);
  check(await until(async () => (await barText(anna)) === '1 offene Diskussionen'), "anna's bar shows 1 offene Diskussionen");
  check(await ben.page.locator('#__pagepolish_bar button').count() === 0 && await barText(ben) === '', "ben's bar has no send control");

  await discussion('folder', FOLDER_URL, 'h1', anna, ben);
  check(await until(async () => (await barText(anna)) === '1 offene Diskussionen'), "anna's bar on the folder page shows 1 offene Diskussionen");

  // Review Focus 2: the session ends while anna writes. The comment waits in
  // Annotate's queue, she signs in again and lands on the same page, and the
  // comment reaches the server.
  await visit(anna, SHEET_URL);
  await visit(ben, SHEET_URL);
  await openPanel(ben);
  const navigations = [];
  anna.page.on('request', (r) => { if (r.isNavigationRequest() && r.frame() === anna.page.mainFrame()) navigations.push(r.url()); });
  await anna.context.clearCookies({ name: 'pagepolish_session' });
  const late = 'Nach der Anmeldung gesendet';
  await comment(anna, 'main p.subtitle', late);
  const login = `${BASE}/_pagepolish/login?next=${encodeURIComponent(SHEET_URL)}`;
  check(await until(async () => navigations.includes(login), 15_000), 'an expired session sends anna to the login with the page as next');
  check(await until(async () => anna.page.url() === BASE + SHEET_URL && navigations.indexOf(login) < navigations.lastIndexOf(BASE + SHEET_URL), 15_000),
    'after signing in anna is back on the same page');
  check(await until(() => shows(ben, late), 15_000), 'the comment written without a session reaches the server (ben sees it)');
} catch (error) {
  console.log(`# ${error.stack ?? error}`);
  check(false, 'the run finishes without an error');
} finally {
  await cleanUp();
}

if (failures) {
  console.log(`# ${failures} check(s) failed; server log:`);
  console.log(fs.readFileSync(serverLog, 'utf8').split('\n').slice(-40).map((l) => `#   ${l}`).join('\n'));
}
process.exit(failures ? 1 : 0);
