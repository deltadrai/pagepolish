// End-to-end test: the real server (server.mjs) with a fake identity provider,
// git sites from bare repositories served over HTTP, a state repository, a
// fake WebDAV folder, the real Mistral Vibe agent (vibe-acp) against a
// scripted model (fake-llm.mjs), and two colleagues in Playwright browser
// contexts: anna (pages-write: edit) and ben (pages: comment).
//
//   VIBE_ACP_BIN=$(command -v vibe-acp) npm run e2e
//                      (once before: npx playwright install chromium)
//
// Without VIBE_ACP_BIN the agent checks are skipped (a "skip" line says so).
//
// Prints "ok <name>" or "not ok <name>" per check and exits non-zero on any
// failure. Child processes and temporary directories are removed either way.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { heldPage } from '../src/pages.mjs';
import { startFakeOidc } from './fake-oidc.mjs';
import { startFakeWebdav } from './fake-webdav.mjs';
import { bareRepo, FIXTURE, gitHttpServer, readTree, tmpDir } from './helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHEET = '001 beispiel-blatt-ü×.html';
const SHEET_URL = `/sample/${encodeURIComponent(SHEET)}`;
const FOLDER_URL = '/angebot.html';
const PLAN_URL = '/team%20x/plan%20%C3%BC.html';
const NOTE_URL = '/team%20x/notiz.html';
const VIBE = process.env.VIBE_ACP_BIN || '';
const DEADLINE = Date.now() + (VIBE ? 480_000 : 170_000);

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
// Vibe unpacks its plugins read-only into the agent's home: make all of it
// removable before tmpDir's own exit handler removes it.
process.prependListener('exit', () => {
  try {
    execFileSync('chmod', ['-R', 'u+rwX', T], { stdio: 'ignore' });
  } catch { /* the removal reports what is left */ }
});
const origins = path.join(T, 'origin');
fs.mkdirSync(origins);
bareRepo('sample', readTree(FIXTURE), { branch: 'master', root: origins });
bareRepo('demo', { 'www/index.html': '<!doctype html><html><body><h1>Demo</h1></body></html>\n' }, { root: origins });
const git = await gitHttpServer(origins);

const davRoot = path.join(T, 'dav');
fs.mkdirSync(path.join(davRoot, 'team x'), { recursive: true });
fs.writeFileSync(path.join(davRoot, 'angebot.html'),
  '<!doctype html><html><head><meta charset="utf-8"><title>Angebot</title></head><body><h1>Angebot für die Werkstatt</h1><p>Preis auf Anfrage.</p></body></html>\n');
const PLAN = '<!doctype html><html><body><h1>Plan</h1></body></html>\n';
fs.writeFileSync(path.join(davRoot, 'team x', 'plan ü.html'), PLAN);
const NOTE = '<!doctype html><html><body><h1>Notiz</h1></body></html>\n';
fs.writeFileSync(path.join(davRoot, 'team x', 'notiz.html'), NOTE);
const ANGEBOT = fs.readFileSync(path.join(davRoot, 'angebot.html'), 'utf8');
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
${VIBE ? `
[agent]
command = ["${VIBE}"]
env = []
time_limit = 120
` : ''}`,
}, { root: origins });

// ---- the agent: real vibe-acp, scripted model ------------------------------
// The reference config with the scripted model as its only model. Vibe reads
// $HOME/.vibe/config.toml: the editing agent's HOME is the server's agent
// home; the reviewer's fresh home is seeded from a server-owned template
// (PAGEPOLISH_REVIEW_HOME_TEMPLATE), never from the agent home.
const llmLog = path.join(T, 'llm.log');
const reviewTemplate = path.join(T, 'review-template');
let llm = null;
if (VIBE) {
  const llmPort = await freePort();
  const config = fs.readFileSync(path.join(repoRoot, 'agents', 'vibe', 'config.toml'), 'utf8')
    .replace(/^active_model = .*$/m, 'active_model = "fake"\nenable_model_catalog = false\nenable_builtin_models = false') +
    `\n[[providers]]\nname = "fake"\napi_base = "http://127.0.0.1:${llmPort}/v1"\napi_key_env_var = ""\n\n` +
    '[[models]]\nname = "fake-model"\nprovider = "fake"\nalias = "fake"\ninput_price = 0\noutput_price = 0\n';
  const vibeDir = path.join(T, 'data', 'work', 'agent-home', '.vibe');
  fs.mkdirSync(vibeDir, { recursive: true });
  fs.writeFileSync(path.join(vibeDir, 'config.toml'), config);
  fs.mkdirSync(reviewTemplate);
  fs.writeFileSync(path.join(reviewTemplate, 'config.toml'), config);
  fs.writeFileSync(llmLog, '');
  llm = spawn(process.execPath, [path.join(repoRoot, 'test', 'fake-llm.mjs'), String(llmPort), llmLog, 'acp'], { stdio: 'ignore' });
  process.on('exit', () => llm.kill('SIGKILL'));
}
const llmLines = () => (VIBE ? fs.readFileSync(llmLog, 'utf8').split('\n').filter(Boolean) : []);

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
    ...(VIBE && { PAGEPOLISH_REVIEW_HOME_TEMPLATE: reviewTemplate }),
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
  llm?.kill('SIGTERM');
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

// The agent's controls: docked in Annotate's Comments panel for anyone who
// comments, in the floating card otherwise. Only one of the two is ever in the
// document.
const inBar = (who, selector) => who.page.locator(`#__pagepolish_agent ${selector}, #__pagepolish_bar ${selector}`);
const barText = (who, selector = '.bar') => inBar(who, selector).first().innerText({ timeout: 1000 }).catch(() => '');
const barShows = (who, selector, re, timeout = 10_000) => until(async () => re.test(await barText(who, selector)), timeout);
// The docked section may sit in a closed panel, so the click is dispatched, once the button is enabled.
async function press(who, action) {
  const button = inBar(who, `button[data-action="${action}"]`);
  await until(() => button.isEnabled({ timeout: 500 }), 20_000);
  await button.dispatchEvent('click');
}

// A request from inside the person's page, with the session's bearer token.
function api(who, method, url, body) {
  return who.page.evaluate(async ({ method, url, body }) => {
    const me = await (await fetch('/_pagepolish/api/me?path=/')).json();
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${me.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  }, { method, url, body });
}
const threadsOf = async (who, scope, page) => JSON.parse((await api(who, 'GET', `/_pagepolish/api/v1/annotate/reviews/${encodeURIComponent(scope)}/comments?page=${encodeURIComponent(page)}`)).text).comments;
// Waits until a comment with `text` (and `resolved`, if given) is on the server.
const stored = (who, scope, page, text, resolved) => until(async () => (await threadsOf(who, scope, page))
  .some((c) => c.text === text && (resolved === undefined || c.resolved === resolved)), 15_000);
const gitOut = (...args) => execFileSync('git', ['--git-dir', path.join(origins, 'sample.git'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const runTranscript = (name) => fs.readFileSync(path.join(T, 'data', 'server', 'runs', name, 'transcript.ndjson'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).message ?? {});
const reviewIdOf = (url) => /\/_pagepolish\/preview\/([a-f0-9]{10})\//.exec(url)?.[1];

// One discussion: anna comments, ben sees it and replies, anna sees the reply.
async function discussion(where, url, selector, anna, ben, text = `Bitte prüfen (${where})`) {
  await visit(anna, url);
  await visit(ben, url);
  await openPanel(ben);
  await comment(anna, selector, text);
  check(await shows(ben, text), `${where}: ben sees anna's comment within 10 s`);
  const answer = `Erledigt, Ben (${where})`;
  await reply(ben, text, answer);
  check(await showsReply(anna, answer), `${where}: anna sees ben's reply within 10 s`);
}

// ---- the editor's controls with the real agent ----------------------------
const WISH_A = 'Bitte ändern: «Stückliste (Beispiel)» → «Stückliste (geprüft)»';
const ONE = /^1 offene Diskussion$/;
const previewOf = (id, liveUrl) => `/_pagepolish/preview/${id}${liveUrl.slice('/sample'.length)}`;

// Two threads and a reply on the sheet; anna resolves ben's question; one
// thread reaches the agent; round 1, ben comments on the preview, round 2
// (the same Vibe session), publish.
async function gitReview(anna, ben) {
  await visit(anna, SHEET_URL);
  await visit(ben, SHEET_URL);
  await openPanel(anna);
  const question = 'Nur eine Frage, bitte nicht senden';
  await comment(ben, 'main p.subtitle', question);
  check(await shows(anna, question), "git site: anna sees ben's question");
  await card(anna, question).locator('.an-cact button', { hasText: 'Resolve' }).dispatchEvent('click');
  check(await stored(anna, 'live~sample', SHEET, question, true), 'git site: the question is resolved on the server');
  check(await barShows(anna, '.count', ONE, 20_000), 'git site: with the question resolved, one thread is open');
  const wished = (await threadsOf(anna, 'live~sample', SHEET)).find((c) => c.text === WISH_A);

  await press(anna, 'send');
  const id = await until(async () => reviewIdOf(anna.page.url()), 20_000);
  check(Boolean(id) && anna.page.url() === BASE + previewOf(id, SHEET_URL), 'Send to agent takes anna to the preview of the page');
  await openPanel(anna);
  check(await shows(anna, WISH_A), 'the preview shows the live comment that started the review');
  check(await barShows(anna, '.status', /^Runde 1: Vorschau bereit$/, 150_000), 'round 1 ends: the bar says "Runde 1: Vorschau bereit"');
  check(await until(async () => (await anna.page.locator('main h1').innerText()) === 'Stückliste (geprüft)', 20_000), 'the preview shows the edit');

  const rounds = llmLines().filter((l) => l.startsWith('ROUND '));
  check(rounds.length === 1 && rounds[0] === `ROUND 1 threads=${wished?.id} earlierPrompts=0`, `exactly one thread reached the agent, the open one (${rounds.join('; ')})`);
  const transcript = runTranscript(`${id}-1`);
  const asked = transcript.filter((m) => m.method === 'session/request_permission');
  const allowed = transcript.filter((m) => m.result?.outcome?.optionId === 'allow_once');
  check(asked.length > 0 && asked.every((m) => m.params.toolCall.kind === undefined) && allowed.length > 0,
    'Vibe asked pagepolish before the edit (naming only the toolCallId) and pagepolish allowed it');
  check(llmLines().includes('REVIEW allow'), 'the reviewer agent looked at the round and allowed it');
  check(await until(async () => (await threadsOf(anna, 'live~sample', SHEET)).find((c) => c.id === wished?.id)?.replies
    .some((r) => r.text.includes('Geändert') && r.text.includes('Stückliste (geprüft)'))), "the agent's answer is a reply on that thread");
  check(gitOut('branch', '--list', `review/${id}`).trim() === `review/${id}`, 'the round is pushed as review/<id>');

  await inBar(anna, 'details.diff').evaluate((d) => { d.open = true; });
  check(await barShows(anna, 'details.diff pre', /\+.*Stückliste \(geprüft\)/), 'the bar shows the diff');

  // Round 2: ben comments on the preview, anna sends again.
  const wishB = 'Bitte ändern: «Drittens» → «Zweitens»';
  await visit(ben, previewOf(id, SHEET_URL));
  await comment(ben, 'main p:nth-of-type(2)', wishB);
  check(await stored(ben, id, SHEET, wishB), "ben's comment on the preview reaches the server");
  await visit(anna, previewOf(id, SHEET_URL));
  check(await barShows(anna, '.count', ONE, 15_000), "anna's bar on the preview counts ben's comment");
  await press(anna, 'send');
  check(await barShows(anna, '.status', /^Runde 2: Vorschau bereit$/, 150_000), 'round 2 ends: the bar says "Runde 2: Vorschau bereit"');
  check(await until(async () => (await anna.page.locator('main').innerText()).includes('Zweitens ist'), 20_000), 'the preview shows the second edit');
  const second = llmLines().find((l) => l.startsWith('ROUND 2 '));
  const loaded = runTranscript(`${id}-2`);
  check(/earlierPrompts=1$/.test(second ?? '') && loaded.some((m) => m.method === 'session/load') && !loaded.some((m) => m.method === 'session/new'),
    `round 2 resumed the Vibe session of round 1 (${second})`);

  await press(anna, 'publish');
  check(await until(async () => anna.page.url() === BASE + SHEET_URL, 60_000), 'after publishing anna is back on the live page');
  check(await barShows(anna, '.notice', /^Veröffentlicht\.$/), 'with a notice that it is published');
  const main = await anna.page.locator('main').innerText();
  check(main.includes('Stückliste (geprüft)') && main.includes('Zweitens ist'), 'the live page shows both edits');
  const remote = gitOut('show', `master:site/${SHEET}`);
  check(remote.includes('Stückliste (geprüft)') && remote.includes('Zweitens ist'), "the remote's default branch has them");
  check(gitOut('branch', '--list', `review/${id}`).trim() === '', 'review/<id> is gone from the remote');
}

// A second review, discarded: its thread is open again.
async function discardedReview(anna) {
  const wish = 'Bitte ändern: «Welche Bauteile» → «Welche Teile»';
  await visit(anna, SHEET_URL);
  await comment(anna, 'main p.subtitle', wish);
  await stored(anna, 'live~sample', SHEET, wish);
  check(await barShows(anna, '.count', ONE, 15_000), 'a new thread on the live page');
  await press(anna, 'send');
  const id = await until(async () => reviewIdOf(anna.page.url()), 20_000);
  check(await barShows(anna, '.status', /^Runde 1: Vorschau bereit$/, 150_000), 'the second review has its round');
  await press(anna, 'discard');
  check(await until(async () => anna.page.url() === BASE + SHEET_URL, 20_000), 'after discarding anna is back on the live page');
  check(await barShows(anna, '.notice', /^Verworfen/), 'with a notice that it is discarded');
  const thread = (await threadsOf(anna, 'live~sample', SHEET)).find((c) => c.text === wish);
  check(thread && !thread.resolved && thread.pagepolish.sentIn === null && await barShows(anna, '.count', ONE), 'its thread is open again');
  check(!(await anna.page.locator('main').innerText()).includes('Welche Teile'), 'the live page is unchanged');
  return id;
}

// Folder pages: an edit with a backup, a risky edit the fixed check refuses,
// and one the reviewer agent refuses.
async function folderEdits(anna) {
  await visit(anna, PLAN_URL);
  const planWish = 'Bitte ändern: «Plan» → «Plan für das Jahr»';
  await comment(anna, 'h1', planWish);
  await stored(anna, 'folder', 'team x/plan ü.html', planWish);
  check(await barShows(anna, '.count', ONE, 15_000), 'folder: a thread on the plan');
  await press(anna, 'send');
  const backup = /^Sicherung: (plan ü\.\d{4}-\d\d-\d\d-\d{4}\.html)$/;
  check(await barShows(anna, '.backup', backup, 150_000), 'folder: the bar names the backup');
  const name = backup.exec(await barText(anna, '.backup'))?.[1];
  check(await until(async () => (await anna.page.locator('h1').innerText()) === 'Plan für das Jahr', 20_000), 'folder: the page changes');
  check(fs.readFileSync(path.join(davRoot, 'team x', 'plan ü.html'), 'utf8').includes('Plan für das Jahr'), 'folder: the edit is in the folder');
  check(Boolean(name) && fs.readFileSync(path.join(davRoot, 'team x', name), 'utf8') === PLAN, 'folder: the backup is next to it, with the old content');

  await visit(anna, FOLDER_URL);
  const reviews = llmLines().filter((l) => l.startsWith('REVIEW')).length;
  const iframeWish = 'Bitte ändern: «Preis auf Anfrage.» → «<iframe src="https://evil.example/"></iframe>»';
  await comment(anna, 'p', iframeWish);
  await stored(anna, 'folder', 'angebot.html', iframeWish);
  check(await barShows(anna, '.count', /^2 offene Diskussionen$/, 15_000), 'folder: an iframe asked for on the offer');
  await press(anna, 'send');
  check(await barShows(anna, '.status', /^Abgelehnt$/, 150_000) && /scripts, frames/.test(await barText(anna, '.message')), 'folder, risky: the bar says refused and why');
  check(fs.readFileSync(path.join(davRoot, 'angebot.html'), 'utf8') === ANGEBOT, 'folder, risky: the file is unchanged');
  check(llmLines().some((l) => l.startsWith('EDIT angebot.html')) && llmLines().filter((l) => l.startsWith('REVIEW')).length === reviews,
    'folder, risky: the agent made the edit and the fixed check refused it before the reviewer was asked');

  await visit(anna, NOTE_URL);
  const noteWish = 'Bitte ändern: «Notiz» → «Notiz TEST-REFUSE»';
  await comment(anna, 'h1', noteWish);
  await stored(anna, 'folder', 'team x/notiz.html', noteWish);
  check(await barShows(anna, '.count', ONE, 15_000), 'folder: a thread on the note');
  await press(anna, 'send');
  check(await barShows(anna, '.status', /^Abgelehnt$/, 150_000) && /reviewer refused: test refusal/.test(await barText(anna, '.message')),
    "folder: the reviewer agent refuses, and the bar gives its reason");
  check(llmLines().includes('REVIEW refuse') && fs.readFileSync(path.join(davRoot, 'team x', 'notiz.html'), 'utf8') === NOTE, 'folder: the refused edit is not written');
}

// The bar on its own, against scripted api/me answers (no server): a preview
// that is held for this user (a round with warnings not acknowledged) is not
// loaded again by itself, also when a later round is clean; the bar shows
// the warnings and "Open the preview anyway", which acknowledges them on the
// server and only then loads the page. A preview that is not held is loaded
// again after a round. Someone with view only gets the same button. The live
// page marks reviews with warnings. A finished folder edit shows its message
// (the reviewer's warning in "warn").
async function barGates() {
  const context = await browser.newContext({ locale: 'en-US' });
  const bar = fs.readFileSync(path.join(repoRoot, 'public', 'bar.js'), 'utf8');
  const loads = [];
  const acks = [];
  let me = null;
  await context.route('http://bar.test/**', (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/_pagepolish/bar.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bar });
    if (pathname === '/_pagepolish/api/me') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(me) });
    if (pathname.endsWith('/ack') && request.method() === 'POST') {
      acks.push({ pathname, body: request.postDataJSON(), bearer: request.headers().authorization });
      me.reviews[0].held = false;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(me.reviews[0]) });
    }
    if (!pathname.endsWith('.html')) return route.fulfill({ status: 404, body: '' });
    loads.push(pathname);
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body><h1>Seite</h1><script src="/_pagepolish/bar.js" defer></script></body></html>' });
  });
  const who = { page: await context.newPage() };
  const user = { id: 'anna', name: 'Anna', roles: { view: true, comment: false, edit: true } };
  const ID = '0123456789';
  const PREVIEW = `/_pagepolish/preview/${ID}/a.html`;
  const onPreview = (phase, held, ...rounds) => ({
    user, token: 't', context: { kind: 'preview', site: 'sample', scope: ID, page: 'a.html', live: '/sample/a.html', openThreads: 0 },
    reviews: [{ id: ID, site: 'sample', requester: 'Anna', status: 'open', phase, held, preview: `/_pagepolish/preview/${ID}/`, error: null, notice: null, rounds }],
  });
  const round = (more) => ({ n: 1, status: 'running', files: [], summary: '', warnings: [], commit: null, error: null, ...more });
  const done = (warnings, n = 1) => round({ n, status: 'ready', files: ['a.html'], summary: 'Geändert.', commit: `c0ffee${n}`, warnings });
  const WARNED = done(['reviewer: adds a tracking pixel']);
  // What the bar does after its own Send: ask api/me again now (an idle bar polls only every 15 s).
  const poke = () => who.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const anyway = inBar(who, 'button.open-anyway');

  // A round with warnings: no reload, the warnings and the button.
  me = onPreview('running', false, round());
  await who.page.goto(`http://bar.test${PREVIEW}`);
  check(await barShows(who, '.status', /^Round 1: The polisher is revising the page …$/), 'bar alone: the preview of a running round');
  me = onPreview('ready', true, WARNED);
  check(await barShows(who, '.warnings', /^Round 1: reviewer: adds a tracking pixel$/, 10_000), 'bar alone: a round with warnings shows them');
  await sleep(4000);
  check(loads.length === 1, `bar alone: a round with warnings does not reload the preview (${loads.length} loads)`);
  check(await anyway.count() === 1 && await anyway.innerText() === 'Open the preview anyway' && await anyway.isEnabled(),
    'bar alone: the bar offers "Open the preview anyway" instead');

  // R48: from that held page the editor sends round 2, whose own diff is
  // clean. Round 1's warnings still hold the preview for her: no reload.
  me = onPreview('running', true, WARNED, round({ n: 2 }));
  await poke();
  check(await barShows(who, '.status', /^Round 2: The polisher is revising the page …$/), 'bar alone: round 2 runs from the held page');
  me = onPreview('ready', true, WARNED, done([], 2));
  check(await barShows(who, '.status', /^Round 2: Preview ready$/), 'bar alone: round 2 ends without warnings of its own');
  await sleep(4000);
  check(loads.length === 1, `bar alone: a clean round after one with warnings does not reload the held preview (${loads.length} loads)`);
  check(await anyway.count() === 1 && /tracking pixel/.test(await barText(who, '.warnings')), "bar alone: the held page still shows round 1's warnings and the button");

  // The button acknowledges round 1 on the server, then the page is loaded.
  await anyway.dispatchEvent('click');
  check(await until(async () => loads.length === 2, 10_000), 'bar alone: "Open the preview anyway" loads the page');
  check(acks.length === 1 && acks[0].pathname === `/_pagepolish/api/reviews/${ID}/ack` && acks[0].body.round === 1 && acks[0].bearer === 'Bearer t',
    `bar alone: ... after acknowledging round 1 on the server (${JSON.stringify(acks)})`);
  await barShows(who, '.status', /Preview ready$/);
  check(await anyway.count() === 0, 'bar alone: ... and offers no button there');

  // Not held: a clean round reloads the page; a round with warnings does not.
  me = onPreview('running', false, WARNED, done([], 2), round({ n: 3 }));
  await poke();
  await barShows(who, '.status', /^Round 3: /);
  me = onPreview('ready', false, WARNED, done([], 2), done([], 3));
  check(await until(async () => loads.length === 3, 10_000), 'bar alone: a preview that is not held is reloaded after a clean round');
  await barShows(who, '.status', /^Round 3: Preview ready$/);
  me = onPreview('running', false, WARNED, done([], 2), done([], 3), round({ n: 4 }));
  await poke();
  await barShows(who, '.status', /^Round 4: /);
  me = onPreview('ready', true, WARNED, done([], 2), done([], 3), done(['reviewer: adds a form'], 4));
  check(await barShows(who, '.warnings', /Round 4: reviewer: adds a form/, 10_000), 'bar alone: round 4 has warnings again');
  await sleep(4000);
  check(loads.length === 3 && await anyway.count() === 1, `bar alone: the opened preview is held by round 4's warnings (${loads.length} loads)`);
  await anyway.dispatchEvent('click');
  check(await until(async () => acks.length === 2 && acks[1].body.round === 4 && loads.length === 4, 10_000), 'bar alone: the button acknowledges round 4');

  // Someone with view only gets the warnings and the button on a held preview, nothing else.
  me = { ...onPreview('ready', true, WARNED), user: { ...user, id: 'carl', roles: { view: true, comment: false, edit: false } } };
  await who.page.goto(`http://bar.test${PREVIEW}`);
  check(await barShows(who, '.warnings', /tracking pixel/) && await anyway.count() === 1 && await inBar(who, 'button').count() === 1,
    'bar alone: a viewer on a held preview gets the warnings and only the button');
  me = { ...onPreview('ready', false, WARNED), user: me.user };
  await who.page.goto(`http://bar.test${PREVIEW}`);
  await sleep(1500);
  check(await barText(who) === '', 'bar alone: ... and no bar once it is not held');

  // The live page marks a review with warnings.
  me = {
    user, token: 't', context: { kind: 'site', site: 'sample', scope: 'live~sample', page: 'a.html', live: '/sample/a.html', openThreads: 0 },
    reviews: [onPreview('ready', true, WARNED, done([], 2)).reviews[0], { ...onPreview('ready', false, done([])).reviews[0], id: '9876543210', preview: '/_pagepolish/preview/9876543210/' }],
  };
  await who.page.goto('http://bar.test/sample/a.html');
  check(await barShows(who, '.reviews li', /with warnings/), 'bar alone: the live page marks the review with warnings');
  const items = inBar(who, '.reviews li');
  const href = (locator) => locator.getAttribute('href', { timeout: 1000 }).catch(() => null);
  check(await items.count() === 2 && !/warnings/.test(await items.nth(1).innerText()) && await href(items.first().locator('a')) === PREVIEW,
    'bar alone: ... only that one, and links to its preview');

  // A finished folder edit with a reviewer warning ([review] folder = "warn").
  const message = 'Published. Backup: p.2026-12-11-1051.html. reviewer: adds a form';
  me = {
    user, token: 't', context: { kind: 'folder', site: null, scope: 'folder', page: 'p.html', live: '/p.html', openThreads: 0 }, reviews: [],
    folderEdit: { id: 'j1', page: 'p.html', status: 'done', files: ['p.html'], backups: { 'p.html': 'p.2026-12-11-1051.html' }, message },
  };
  await who.page.goto('http://bar.test/p.html');
  check(await barShows(who, '.message', new RegExp(`^${message.replace(/\./g, '\\.')}$`)), 'bar alone: a finished folder edit shows its message');
  await context.close();
}

// The server's held page carries the warnings and the choices itself: the
// bar enables its "Discard the review" and "Open the preview anyway" and runs
// them, and then only points to the page. Discard is for editors; while a
// round runs neither button works. The page is the server's own (pages.mjs),
// api/me is scripted.
async function heldPageChoices() {
  const context = await browser.newContext({ locale: 'en-US' });
  const bar = fs.readFileSync(path.join(repoRoot, 'public', 'bar.js'), 'utf8');
  const ID = '0123456789';
  const PREVIEW = `/_pagepolish/preview/${ID}/a.html`;
  const posts = [];
  const loads = [];
  let me = null;
  let canDiscard = true;
  const WARNED = { n: 1, status: 'ready', files: ['a.html'], summary: 'Added the widget.', commit: 'c0ffee1', error: null,
    warnings: ['adds or changes scripts, frames or event handlers in a.html', 'reviewer: loads a script from evil.example'],
    findings: [{ kind: 'script', file: 'a.html', line: 12, target: 'https://evil.example/w.js', excerpt: '<script src="https://evil.example/w.js"></script>' }],
    reviewer: { verdict: 'refuse', reason: 'loads a script from evil.example', error: null, notes: 'The diff adds a script from a new host.' } };
  const review = { id: ID, site: 'sample', requester: { name: 'Anna' } };
  await context.route('http://held.test/**', (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/_pagepolish/bar.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bar });
    if (pathname === '/_pagepolish/api/me') {
      // The live page is a site page with no reviews.
      const live = new URL(request.url()).searchParams.get('path') !== PREVIEW;
      const answer = live ? { user: me.user, token: 't', context: { kind: 'site', site: 'sample', scope: 'live~sample', page: 'a.html', live: '/sample/a.html', openThreads: 0 }, reviews: [] } : me;
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(answer) });
    }
    if (request.method() === 'POST') {
      posts.push({ pathname, body: request.postData() ? request.postDataJSON() : null, bearer: request.headers().authorization });
      if (pathname.endsWith('/ack')) me.reviews[0].held = false;
      if (pathname.endsWith('/discard')) me.reviews[0].status = 'discarded';
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(me.reviews[0]) });
    }
    loads.push(pathname);
    if (pathname === PREVIEW && me.reviews[0].held) {
      const html = heldPage({ review, pending: [WARNED], live: '/sample/a.html', canDiscard, lang: 'en' });
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html.replace('</body>', '<script src="/_pagepolish/bar.js" defer></script></body>') });
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body><h1>Seite</h1><script src="/_pagepolish/bar.js" defer></script></body></html>' });
  });
  const who = { page: await context.newPage() };
  const editor = { id: 'anna', name: 'Anna', roles: { view: true, comment: false, edit: true } };
  const onPreview = (user, phase, held) => ({
    user, token: 't', context: { kind: 'preview', site: 'sample', scope: ID, page: 'a.html', live: '/sample/a.html', openThreads: 0 },
    reviews: [{ id: ID, site: 'sample', requester: 'Anna', status: 'open', phase, held, preview: `/_pagepolish/preview/${ID}/`, error: null, notice: null,
      rounds: [{ ...WARNED, findings: undefined, reviewer: undefined }] }],
  });
  const inPage = (action) => who.page.locator(`#__pagepolish_held [data-pp-action="${action}"]`);
  const enabled = (action) => until(async () => inPage(action).isEnabled({ timeout: 500 }).catch(() => false), 10_000);

  me = onPreview(editor, 'ready', true);
  await who.page.goto(`http://held.test${PREVIEW}`);
  check(await enabled('ack') && await enabled('discard'), 'held page: the bar enables Discard and Open anyway');
  check(await who.page.locator('[data-pp-hint]').isHidden(), 'held page: ... and hides the hint that it needs the bar');
  check(/evil\.example\/w\.js/.test(await who.page.locator('.pp-finding').innerText()), 'held page: the script and where it loads from');
  check(await barShows(who, '.held-here', /on this page/) && await inBar(who, 'button.open-anyway').count() === 0,
    'held page: the bar points to the page instead of repeating the warnings');

  // A round running: neither works.
  me = onPreview(editor, 'running', true);
  await who.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check(await until(async () => await inPage('ack').isDisabled() && await inPage('discard').isDisabled()), 'held page: no choice while a round runs');

  // Open anyway acknowledges round 1, then loads the page.
  me = onPreview(editor, 'ready', true);
  await who.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await enabled('ack');
  const before = loads.length;
  await inPage('ack').click();
  check(await until(async () => loads.length > before && posts.length === 1, 10_000)
    && posts[0].pathname === `/_pagepolish/api/reviews/${ID}/ack` && posts[0].body.round === 1 && posts[0].bearer === 'Bearer t',
  `held page: Open anyway acknowledges round 1 and loads the preview (${JSON.stringify(posts)})`);

  // Discard discards and goes to the live page.
  me = onPreview(editor, 'ready', true);
  await who.page.goto(`http://held.test${PREVIEW}`);
  await enabled('discard');
  await inPage('discard').click();
  check(await until(async () => posts.length === 2 && posts[1].pathname === `/_pagepolish/api/reviews/${ID}/discard`
    && new URL(who.page.url()).pathname === '/sample/a.html', 10_000), 'held page: Discard discards the review and goes to the live page');

  // Someone who only views: Open anyway, no Discard, no bar of its own.
  canDiscard = false;
  me = onPreview({ ...editor, id: 'carl', roles: { view: true, comment: false, edit: false } }, 'ready', true);
  await who.page.goto(`http://held.test${PREVIEW}`);
  check(await enabled('ack') && await inPage('discard').count() === 0, 'held page: a viewer can open anyway but not discard');
  await sleep(1000);
  check(await barText(who) === '', 'held page: ... and gets no bar beside the page');
  await context.close();
}

// While the polisher works, its toolbar button and the collapsed Review pill
// pulse; the badge is not the signal (it only counts threads or says "!").
// Annotate's interface is stood in for by the few elements the bar attaches
// to, and api/me is scripted, so the check needs no agent run.
async function polisherWorking() {
  const context = await browser.newContext({ locale: 'en-US' });
  const bar = fs.readFileSync(path.join(repoRoot, 'public', 'bar.js'), 'utf8');
  let me = null;
  await context.route('http://marks.test/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/_pagepolish/bar.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bar });
    if (pathname === '/_pagepolish/api/me') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(me) });
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body><h1>Seite</h1>'
      + '<div id="__an_host"><div id="__an_root"><div id="__an_bar"><button aria-label="Comments"></button></div>'
      + '<div id="__an_panel"><div id="__an_list"></div><div id="__an_foot"></div></div></div><button id="__an_launch">Review</button></div>'
      + '<script>window.Annotate = { config: null, init(c) { this.config = c; return this; }, open() {} };</script>'
      + '<script src="/_pagepolish/bar.js" defer></script></body></html>' });
  });
  const page = await context.newPage();
  const ID = '0123456789';
  const user = { id: 'anna', name: 'Anna', roles: { view: true, comment: true, edit: true } };
  const onPreview = (phase, rounds) => ({
    user, token: 't', context: { kind: 'preview', site: 'sample', scope: ID, page: 'a.html', live: '/sample/a.html', openThreads: 0 },
    reviews: [{ id: ID, site: 'sample', requester: 'Anna', status: 'open', phase, held: false, preview: `/_pagepolish/preview/${ID}/`, error: null, notice: null, rounds }],
  });
  me = onPreview('running', [{ n: 1, status: 'running', files: [], summary: '', warnings: [], commit: null, error: null }]);
  await page.goto(`http://marks.test/_pagepolish/preview/${ID}/a.html`);
  const button = page.locator('#__an_bar button[data-pp="agent"]');
  const marks = () => page.evaluate(() => {
    const b = document.querySelector('#__an_bar button[data-pp="agent"]');
    const launch = document.getElementById('__an_launch');
    const badge = b?.querySelector('.an-count');
    return {
      state: b?.getAttribute('data-pp-state'), busy: b?.getAttribute('aria-busy'), label: b?.getAttribute('aria-label'),
      pulse: b ? getComputedStyle(b).animationName : '', badge: badge && badge.style.display !== 'none' ? badge.textContent : '',
      badgeState: badge?.getAttribute('data-pp-state') ?? null, launch: launch.hasAttribute('data-pp-busy'), launchPulse: getComputedStyle(launch).animationName,
    };
  });
  const working = await until(async () => { const m = await marks(); return m.state === 'busy' ? m : null; });
  check(Boolean(working) && working.pulse === '__pp_pulse' && working.busy === 'true' && /The polisher is working/.test(working.label),
    `polisher working: the toolbar button pulses (${JSON.stringify(working)})`);
  check(Boolean(working) && working.badge === '' && working.badgeState === null, 'polisher working: the badge is not the signal');
  check(Boolean(working) && working.launch && working.launchPulse === '__pp_pulse', 'polisher working: the collapsed Review pill pulses');
  check(await barShows({ page }, '.status', /^Round 1: The polisher is revising the page …$/), 'polisher working: the section says the polisher is revising');
  check(/^Polisher/.test(await button.getAttribute('aria-label')) && await inBar({ page }, '.head').innerText() === 'POLISHER',
    'polisher working: the bot is called the polisher');
  me = onPreview('ready', [{ n: 1, status: 'ready', files: [], summary: 'Nichts.', warnings: [], commit: null, error: null }]);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const idle = await until(async () => { const m = await marks(); return m.state == null && !m.launch ? m : null; });
  check(Boolean(idle) && idle.pulse === 'none' && idle.busy === 'false', 'polisher working: done, nothing pulses');
  // An idle review says so, with when it is discarded by itself.
  me = onPreview('ready', [{ n: 1, status: 'ready', files: [], summary: 'Nichts.', warnings: [], commit: null, error: null }]);
  Object.assign(me.reviews[0], { stale: true, idleDays: 15, expiresInDays: 5 });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check(await barShows({ page }, '.idle', /^Idle for 15 days: publish, send another round or discard\. It is discarded automatically in 5 days\.$/),
    'idle review: the section says how long and when it goes');
  await context.close();
}

// The agent lives in Annotate's interface: a section of the Comments panel
// right above Annotate's footer, a toolbar button whose badge counts the open
// threads and opens the panel, no floating card. ben (comment) gets neither.
// On a phone the section is part of the bottom sheet.
async function agentInAnnotate(anna, ben) {
  const { page } = anna;
  check(await page.locator('#__pagepolish_bar').count() === 0, 'agent in Annotate: no floating card next to Annotate');
  check(await page.evaluate(() => {
    const section = document.getElementById('__pagepolish_agent');
    return Boolean(section) && section.parentElement?.id === '__an_panel' && section.nextElementSibling?.id === '__an_foot';
  }), "agent in Annotate: the section sits in the Comments panel, above Annotate's footer");
  if (await page.locator('#__an_panel.an-open').count()) await page.locator('#__an_panel .an-x').click();
  const launch = page.locator('#__an_launch');
  if (await launch.isVisible()) await launch.click();
  const button = page.locator('#__an_bar button[data-pp="agent"]');
  check(await button.isVisible() && (await button.locator('.an-count').innerText()) === '1', 'agent in Annotate: the toolbar button counts the open thread');
  const comments = await page.evaluate(() => {
    const b = document.querySelector('#__an_bar button[data-pp="agent"]');
    return b?.nextElementSibling?.getAttribute('aria-label');
  });
  check(comments === 'Comments', `agent in Annotate: the button sits before Comments (${comments})`);
  await button.click();
  check(await until(async () => (await page.locator('#__an_panel.an-open').count()) === 1 && await inBar(anna, 'button[data-action="send"]').isVisible()),
    'agent in Annotate: the button opens the panel with Send to agent in view');
  check(await ben.page.locator('#__an_bar button[data-pp="agent"]').isVisible() === false, 'agent in Annotate: ben has no agent button');
  // The section takes Annotate's theme: its text colour is Annotate's --an-fg.
  const colours = await page.evaluate(() => {
    const fg = getComputedStyle(document.getElementById('__an_host')).getPropertyValue('--an-fg').trim();
    const bar = document.getElementById('__pagepolish_agent').shadowRoot.querySelector('.bar');
    const probe = document.createElement('span');
    probe.style.color = fg;
    document.body.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { want, got: getComputedStyle(bar).color };
  });
  check(colours.want === colours.got, `agent in Annotate: the section uses Annotate's colours (${colours.got})`);
  // A phone: the panel is a bottom sheet, and the section is on screen in it.
  await page.setViewportSize({ width: 390, height: 800 });
  const box = await until(async () => {
    const b = await inBar(anna, 'button[data-action="send"]').boundingBox();
    return b && b.y >= 0 && b.y + b.height <= 800 && b.x >= 0 && b.x + b.width <= 390 ? b : null;
  });
  check(Boolean(box), 'agent in Annotate: on a phone the section is inside the bottom sheet');
  await page.screenshot({ path: path.join(T, 'agent-panel-phone.png') });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: path.join(T, 'agent-panel.png') });
  if (process.env.E2E_SCREENSHOTS) {
    for (const name of ['agent-panel.png', 'agent-panel-phone.png']) fs.copyFileSync(path.join(T, name), path.join(process.env.E2E_SCREENSHOTS, name));
  }
  await page.locator('#__an_panel .an-x').click();
}

// ben (comment, not edit) may not send, publish or discard; nobody may from another origin.
async function guards(anna, ben, reviewId) {
  await visit(ben, SHEET_URL);
  for (const [url, body] of [
    ['/_pagepolish/api/sites/sample/send'],
    [`/_pagepolish/api/reviews/${reviewId}/send`],
    [`/_pagepolish/api/reviews/${reviewId}/publish`],
    [`/_pagepolish/api/reviews/${reviewId}/discard`],
    ['/_pagepolish/api/folder/send', { page: 'angebot.html' }],
  ]) {
    const { status } = await api(ben, 'POST', url, body);
    check(status === 403, `ben gets 403 from POST ${url} (${status})`);
  }
  await visit(anna, SHEET_URL);
  const token = JSON.parse((await api(anna, 'GET', '/_pagepolish/api/me?path=/')).text).token;
  const cookie = (await anna.context.cookies(BASE)).map((c) => `${c.name}=${c.value}`).join('; ');
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${BASE}/_pagepolish/api/sites/sample/send`, {
      method: 'POST', headers: { cookie, origin: 'http://evil.example', authorization: `Bearer ${token}` },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  check(status === 403, `a request with a wrong Origin gets 403 (${status})`);
}

try {
  check(await until(async () => (await fetch(`${BASE}/healthz`)).ok, 30_000, 200), 'the server starts');
  browser = await chromium.launch();
  await barGates();
  await heldPageChoices();
  await polisherWorking();
  const anna = await person('anna', 'de-DE');
  const ben = await person('ben', 'en-US');

  await discussion('git site', SHEET_URL, 'main h1', anna, ben, WISH_A);
  check(await barShows(anna, '.count', ONE), "anna's bar shows 1 offene Diskussion");
  check(await inBar(anna, 'button[data-action="send"]').count() === 1, "anna's bar has the send control");
  check(await ben.page.locator('#__pagepolish_bar button, #__pagepolish_agent button').count() === 0 && await barText(ben) === '', "ben's bar on the same page has none");
  await agentInAnnotate(anna, ben);

  await discussion('folder', FOLDER_URL, 'h1', anna, ben);
  check(await barShows(anna, '.count', ONE), "anna's bar on the folder page shows 1 offene Diskussion");

  let reviewId = '0123456789';
  if (VIBE) {
    await gitReview(anna, ben);
    reviewId = await discardedReview(anna) ?? reviewId;
    await folderEdits(anna);
  } else {
    console.log('skip the agent checks (send, rounds, publish, discard, folder edits): VIBE_ACP_BIN is not set');
  }
  await guards(anna, ben, reviewId);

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
  if (VIBE) {
    console.log('# model log:');
    console.log(llmLines().slice(-30).map((l) => `#   ${l.slice(0, 300)}`).join('\n'));
  }
}
process.exit(failures ? 1 : 0);
