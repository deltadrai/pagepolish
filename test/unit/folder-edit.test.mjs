import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { backupName, FolderEdits, referencedFiles } from '../../src/folder-edit.mjs';
import { agentRunner, fakeAgent, startApp } from '../helpers.mjs';

const PAGE = 'team x/plan ü.html';
const PAGE_URL = '/team%20x/plan%20%C3%BC.html';
const ORIGINAL = '<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Plan</h1><p>Drittens</p></body></html>';
const EDITED = ORIGINAL.replace('Drittens', 'Zweitens');
const CSS = 'h1 { color: black; }';
const FILES = {
  [PAGE]: ORIGINAL,
  'team x/style.css': CSS,
  'team x/PAGEPOLISH.md': 'Schreibe auf Deutsch.',
  'other.html': '<p>other</p>',
};
const CLOCK = new Date('2026-12-11T10:51:00'); // local time, as backup names are
const BACKUP = 'team x/plan ü.2026-12-11-1051.html';
const RISKY = 'adds or changes scripts, frames or event handlers; make that change by hand';

const anna = { id: 'anna', name: 'Anna', roles: { view: true, comment: true, edit: true } };
const ben = { id: 'ben', name: 'Ben', roles: { view: true, comment: true, edit: false } };
const sha1 = (content) => `"${crypto.createHash('sha1').update(content).digest('hex')}"`;
const say = (text) => ({ say: text });

const toml = (mode) => ({ dav }) => `
[roles]
view = ["pages"]
comment = ["pages"]
edit = ["leads"]

[folder]
webdav = "${dav.url}"
user = "${dav.user}"

[review]
folder = "${mode}"
`;

// A reviewer that answers `verdict` and records what it was shown.
function stubReviewer(verdict = { verdict: 'allow', reason: '', error: null }) {
  const calls = [];
  return {
    calls,
    review: async ({ changes }) => {
      calls.push(changes);
      if (verdict instanceof Error) throw verdict;
      return verdict;
    },
  };
}

// The app with a WebDAV folder, FolderEdits over the fake agent, and one open
// thread on PAGE (and one on another page).
async function setup(t, { steps = [], reviewer = stubReviewer(), mode = 'refuse', files = FILES } = {}) {
  const fake = fakeAgent(steps);
  const logs = [];
  const app = await startApp(t, {
    toml: toml(mode),
    dav: files,
    extend: ({ state, comments, webdav, serverDir, settings }) => {
      const agent = agentRunner(fake.settings);
      const make = () => new FolderEdits({
        webdav: () => webdav, comments, agent, reviewer, state, settings: () => settings,
        stagingDir: path.join(serverDir, 'staging'), now: () => CLOCK, log: (m) => logs.push(m),
      });
      return { agent, make, folderEdits: make() };
    },
  });
  thread(app, 't1', 'Drittens ist falsch, es ist der zweite Punkt.');
  thread(app, 'o1', 'Ganz andere Seite.', 'other.html');
  const dav = (rel) => fs.readFileSync(path.join(app.dav.root, rel), 'utf8');
  return { app, edits: app.extra.folderEdits, fake, logs, reviewer, dav };
}

function thread(app, id, text, page = PAGE, user = ben) {
  const now = new Date().toISOString();
  const { status } = app.comments.put('folder', id, {
    schema: 2, id, page, url: 'http://x/', type: 'note', text, color: '#f59e0b', anchor: null, geom: null,
    visibility: 'shared', status: 'open', resolved: false, createdAt: now, updatedAt: now,
  }, user);
  assert.equal(status, 201);
}

const commentOf = (app, id, page = PAGE) => app.comments.list('folder', page).comments.find((c) => c.id === id);
const writes = (app) => app.dav.requests.filter((r) => r.method === 'PUT' || r.method === 'COPY');

async function finished(edits, page = PAGE) {
  await edits.idle();
  return edits.status(page);
}

// Threads that were not answered: still open, no reply.
function untouched(app, id = 't1', page = PAGE) {
  const c = commentOf(app, id, page);
  assert.equal(c.resolved, false);
  assert.deepEqual(c.replies, []);
}

test('referencedFiles', () => {
  const html = '<link href="style.css"><img src="img/a.png"><script src="../x.js"></script><a href="https://e.x">e</a><a href="#t">t</a><div style="background:url(bg.svg)"></div>';
  assert.deepEqual(referencedFiles(html, 'team x/plan ü.html').sort(), ['team x/bg.svg', 'team x/plan ü.html', 'team x/style.css']);
});

test('referencedFiles: below the folder, decoded, de-duplicated, no dotfiles or other places', () => {
  const html = `
    <link href='sub/a.css?v=2'><link HREF=sub/a.css><script src="./sub/x.js#top"></script>
    <a href="p%20q.html">p</a><a href="sub/../p q.html">again</a><a href="sub\\b.txt">b</a>
    <a href="/abs.html">a</a><a href="//cdn.example/x.css">c</a><a href="mailto:x@example.com">m</a>
    <a href=".hidden/x.html">h</a><a href="sub/.x.css">h</a><a href="sub/">dir</a><a href="">empty</a>
    <a href="data:text/html,x">d</a><a href="plan.html">self</a><a href="a&amp;b.html">amp</a>
    <style>@font-face { src: url( "font.svg" ) } .x { background: url('../up.svg') }</style>
    <p>url(text.css) in text is not a reference</p>`;
  assert.deepEqual(referencedFiles(html, 'plan.html'), [
    'plan.html', 'sub/a.css', 'sub/x.js', 'sub/b.txt', 'font.svg',
  ]);
});

// An edit changes the page it was sent from: other pages it links to, framed
// or not, are not copied for the agent (send from each page instead).
test('referencedFiles: the page is the only HTML file', () => {
  const html = `<a href="other.html">o</a><a href="sub/next.HTM">n</a><iframe src="frame.html"></iframe>
    <link rel="stylesheet" href="s.css"><img src="logo.svg"><a href="notes.txt">t</a><script src="app.js"></script>`;
  assert.deepEqual(referencedFiles(html, 'team x/plan ü.html'), [
    'team x/plan ü.html', 'team x/s.css', 'team x/logo.svg', 'team x/notes.txt', 'team x/app.js',
  ]);
});

test('backupName', () => {
  assert.equal(backupName('angebot.html', new Date('2026-12-11T10:51:00')), 'angebot.2026-12-11-1051.html');
  assert.equal(backupName('team x/plan ü.html', new Date('2026-01-02T03:04:00')), 'team x/plan ü.2026-01-02-0304.html');
  assert.equal(backupName('notes/README', CLOCK), 'notes/README.2026-12-11-1051');
  assert.equal(backupName('a.b.css', CLOCK, 2), 'a.b.2026-12-11-1051-2.css');
  assert.equal(backupName('README', CLOCK, 3), 'README.2026-12-11-1051-3');
});

test('edit publishes with a backup next to the page', async (t) => {
  const { app, edits, fake, dav, reviewer } = await setup(t, {
    steps: [
      { probe: 'file:team x/style.css' },
      { probe: 'file:team x/PAGEPOLISH.md' },
      { local: [PAGE, EDITED] },
      say('\n## t1\nAus "Drittens" wurde "Zweitens".\n'),
    ],
  });
  const job = edits.send(anna, PAGE);
  assert.equal(job.status, 'queued');
  assert.equal(job.page, PAGE);
  assert.deepEqual(job.requester, { id: 'anna', name: 'Anna' });

  const done = await finished(edits);
  assert.equal(done.status, 'done', done.message);
  assert.deepEqual(done.files, [PAGE]);
  assert.deepEqual(done.backups, { [PAGE]: BACKUP });
  assert.match(done.message, /plan ü\.2026-12-11-1051\.html/);
  assert.ok(done.startedAt && done.finishedAt);
  assert.deepEqual(app.state.readJson(`folder-edits/${encodeURIComponent(PAGE)}.json`, null), done);

  // Published in place, the original kept next to it, the rest untouched.
  assert.equal(dav(PAGE), EDITED);
  assert.equal(dav(BACKUP), ORIGINAL);
  assert.equal(dav('team x/style.css'), CSS);
  const [copy, put] = writes(app);
  assert.equal(copy.method, 'COPY', 'the backup is made before the page is written');
  assert.equal(put.method, 'PUT');
  assert.equal(put.headers['if-match'], sha1(ORIGINAL));
  assert.equal(writes(app).length, 2);

  // The thread got the agent's reply and is resolved; the other page's thread is untouched.
  const t1 = commentOf(app, 't1');
  assert.equal(t1.resolved, true);
  assert.equal(t1.replies[0].text, 'Aus "Drittens" wurde "Zweitens".');
  untouched(app, 'o1', 'other.html');

  // The agent had the page and its stylesheet, the rules only in its prompt.
  const events = fake.events();
  const prompt = events.find((e) => e.event === 'prompt').text;
  assert.match(prompt, /Schreibe auf Deutsch\./);
  assert.match(prompt, /Drittens ist falsch/);
  assert.doesNotMatch(prompt, /Ganz andere Seite/);
  assert.equal(events.find((e) => e.probe === 'file:team x/style.css').result, `ok ${CSS}`);
  assert.equal(events.find((e) => e.probe === 'file:team x/PAGEPOLISH.md').result, 'error ENOENT');
  assert.equal(reviewer.calls.length, 1);
  assert.deepEqual(reviewer.calls[0], [{ path: PAGE, before: ORIGINAL, after: EDITED }]);

  // Nothing is left in the staging area.
  assert.deepEqual(fs.readdirSync(path.join(app.serverDir, 'staging')), []);

  // A later edit reads the page fresh, not from the cache.
  assert.equal((await app.webdav.get(PAGE)).body.toString(), EDITED);
});

test('send needs edit and an open thread on the page; one job per page at a time', async (t) => {
  const { edits } = await setup(t, { steps: [{ sleep: 200 }, say('ok')] });
  assert.throws(() => edits.send(ben, PAGE), { status: 403 });
  assert.throws(() => edits.send(anna, 'team x/index.html'), { status: 409 });
  assert.throws(() => edits.send(anna, 'team x/style.css'), { status: 400 });
  assert.equal(edits.status(PAGE), null);
  edits.send(anna, PAGE);
  assert.throws(() => edits.send(anna, PAGE), { status: 409, message: /already/ });
  // Another page is queued behind it.
  assert.equal(edits.send(anna, 'other.html').status, 'queued');
  await edits.idle();
  assert.equal(edits.status(PAGE).status, 'done');
  assert.equal(edits.status('other.html').status, 'done');
});

test('a risky edit is refused and nothing is written', async (t) => {
  const risky = ORIGINAL.replace('<p>Drittens</p>', '<p>Zweitens</p><iframe src="https://evil.example/"></iframe>');
  const { app, edits, dav, reviewer } = await setup(t, { steps: [{ local: [PAGE, risky] }, say('## t1\nok')] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'refused');
  assert.equal(job.message, RISKY);
  assert.deepEqual(job.backups, {});
  assert.deepEqual(writes(app), []);
  assert.equal(dav(PAGE), ORIGINAL);
  assert.equal(reviewer.calls.length, 0, 'the floor refuses before the reviewer is asked');
  untouched(app);
  // The thread can be sent again.
  assert.equal(edits.send(anna, PAGE).status, 'queued');
  await edits.idle();
});

test('creating a new file is refused', async (t) => {
  const { app, edits, dav } = await setup(t, { steps: [{ local: [PAGE, EDITED] }, { local: ['team x/new.html', '<p>new</p>'] }, say('## t1\nok')] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'refused');
  assert.match(job.message, /team x\/new\.html/);
  assert.deepEqual(writes(app), []);
  assert.equal(dav(PAGE), ORIGINAL);
  untouched(app);
});

test('an edit past the change limits is refused and says why', async (t) => {
  const many = Array.from({ length: 501 }, (_, i) => ({ local: [`n${String(i).padStart(3, '0')}.html`, 'x'] }));
  const { app, edits, dav } = await setup(t, { steps: [{ local: [PAGE, EDITED] }, ...many, say('## t1\nok')] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'refused');
  assert.match(job.message, /more than 500 changed files/);
  assert.deepEqual(writes(app), []);
  assert.equal(dav(PAGE), ORIGINAL);
});

test('a dotfile is refused', async (t) => {
  const { app, edits } = await setup(t, { steps: [{ local: [PAGE, EDITED] }, { local: ['.htaccess', 'x'] }, say('## t1\nok')] });
  edits.send(anna, PAGE);
  assert.equal((await finished(edits)).status, 'refused');
  assert.deepEqual(writes(app), []);
});

test('a file changed in the folder meanwhile → conflict, the other file restored', async (t) => {
  const { app, edits, fake, dav } = await setup(t);
  // The agent changes the page and its stylesheet; meanwhile someone edits the stylesheet in the folder.
  fake.setScript([
    { local: [PAGE, EDITED] },
    { local: ['team x/style.css', 'h1 { color: red; }'] },
    { local: [path.join(app.dav.root, 'team x/style.css'), 'h1 { color: green; }'] },
    say('## t1\nok'),
  ]);
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'conflict');
  assert.match(job.message, /style\.css/);
  assert.equal(dav(PAGE), ORIGINAL, 'the page written first is put back');
  assert.equal(dav('team x/style.css'), 'h1 { color: green; }', 'the other change is kept');
  // Both backups stay: they are made before any write.
  assert.deepEqual(job.backups, { [PAGE]: BACKUP, 'team x/style.css': 'team x/style.2026-12-11-1051.css' });
  assert.equal(dav(BACKUP), ORIGINAL);
  assert.equal(dav('team x/style.2026-12-11-1051.css'), 'h1 { color: green; }');
  const puts = app.dav.requests.filter((r) => r.method === 'PUT');
  assert.deepEqual(puts.map((r) => [r.headers['if-match'], r.status]), [[sha1(ORIGINAL), 204], [sha1(CSS), 412], [undefined, 204]]);
  untouched(app);
});

// A write that fails other than with 412 may have been carried out (the
// answer lost after the server wrote): that file gets its original back too.
test('a failed write: the files written and the failing one are put back', async (t) => {
  const { app, edits, fake, dav } = await setup(t);
  fake.setScript([{ local: [PAGE, EDITED] }, { local: ['team x/style.css', 'h1 { color: red; }'] }, say('## t1\nok')]);
  app.dav.failOnce({ method: 'PUT', rel: 'team x/style.css', status: 500, apply: true });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'failed');
  assert.equal(job.message, 'Writing team x/style.css to the folder failed, so the edit was not written.');
  assert.equal(dav(PAGE), ORIGINAL);
  assert.equal(dav('team x/style.css'), CSS);
  const puts = app.dav.requests.filter((r) => r.method === 'PUT');
  assert.deepEqual(puts.map((r) => [r.path.endsWith('style.css') ? 'css' : 'page', r.headers['if-match'] ?? null, r.status]), [
    ['page', sha1(ORIGINAL), 204], ['css', sha1(CSS), 500], ['page', null, 204], ['css', null, 204],
  ]);
  untouched(app);
});

test('a failed write whose restore fails says the edit may be partly written', async (t) => {
  const { app, edits, fake, dav, logs } = await setup(t);
  fake.setScript([{ local: [PAGE, EDITED] }, { local: ['team x/style.css', 'h1 { color: red; }'] }, say('## t1\nok')]);
  app.dav.failOnce({ method: 'PUT', rel: 'team x/style.css', status: 500, apply: true });
  app.dav.failOnce({ method: 'PUT', rel: 'team x/style.css', status: 503 });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'failed');
  assert.equal(job.message, 'Writing team x/style.css to the folder failed, and team x/style.css could not be put back: '
    + 'the edit may be partly written; the backup is next to it.');
  assert.equal(dav(PAGE), ORIGINAL);
  assert.equal(dav('team x/style.css'), 'h1 { color: red; }');
  assert.equal(dav('team x/style.2026-12-11-1051.css'), CSS);
  assert.ok(logs.some((m) => /putting back team x\/style\.css failed/.test(m)));
});

test('a backup name that is taken gets -2', async (t) => {
  const { app, edits, dav } = await setup(t, { steps: [{ local: [PAGE, EDITED] }, say('## t1\nok')] });
  fs.writeFileSync(path.join(app.dav.root, BACKUP), 'an older backup');
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'done', job.message);
  assert.deepEqual(job.backups, { [PAGE]: 'team x/plan ü.2026-12-11-1051-2.html' });
  assert.equal(dav(BACKUP), 'an older backup');
  assert.equal(dav('team x/plan ü.2026-12-11-1051-2.html'), ORIGINAL);
});

test('no change: done without backups, the thread answered', async (t) => {
  const { app, edits } = await setup(t, { steps: [say('## t1\nDas stimmt schon so.')] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'done');
  assert.deepEqual(job.files, []);
  assert.deepEqual(job.backups, {});
  assert.deepEqual(writes(app), []);
  assert.equal(commentOf(app, 't1').resolved, true);
  assert.equal(commentOf(app, 't1').replies[0].text, 'Das stimmt schon so.');
});

test('an agent that fails changes nothing', async (t) => {
  const { app, edits } = await setup(t, { steps: [{ local: [PAGE, EDITED] }, { exit: 3 }] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'failed');
  assert.deepEqual(writes(app), []);
  untouched(app);
});

test('reviewer refuses under folder = "refuse": nothing is written', async (t) => {
  const reviewer = stubReviewer({ verdict: 'refuse', reason: 'links to a new host.', error: null });
  const { app, edits, dav } = await setup(t, { reviewer, steps: [{ local: [PAGE, EDITED] }, say('## t1\nok')] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'refused');
  assert.equal(job.message, 'the reviewer refused: links to a new host. Make that change by hand.');
  assert.deepEqual(writes(app), []);
  assert.equal(dav(PAGE), ORIGINAL);
  untouched(app);
});

test('a reviewer that cannot check under folder = "refuse": nothing is written', async (t) => {
  const reviewer = stubReviewer(new Error('spawn failed'));
  const { app, edits } = await setup(t, { reviewer, steps: [{ local: [PAGE, EDITED] }, say('## t1\nok')] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'refused');
  assert.match(job.message, /^the reviewer could not check this change/);
  assert.doesNotMatch(job.message, /spawn/);
  assert.deepEqual(writes(app), []);
});

test('reviewer refuses under folder = "warn": written, the message carries the reason', async (t) => {
  const reviewer = stubReviewer({ verdict: 'refuse', reason: 'links to a new host', error: null });
  const { edits, dav } = await setup(t, { mode: 'warn', reviewer, steps: [{ local: [PAGE, EDITED] }, say('## t1\nok')] });
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'done');
  assert.match(job.message, /reviewer: links to a new host/);
  assert.equal(dav(PAGE), EDITED);
});

test('folder = "off" skips the reviewer, not the fixed check', async (t) => {
  const reviewer = stubReviewer({ verdict: 'refuse', reason: 'no', error: null });
  const { app, edits, dav, fake } = await setup(t, { mode: 'off', reviewer, steps: [{ local: [PAGE, EDITED] }, say('## t1\nok')] });
  edits.send(anna, PAGE);
  assert.equal((await finished(edits)).status, 'done');
  assert.equal(dav(PAGE), EDITED);
  assert.equal(reviewer.calls.length, 0);

  thread(app, 't2', 'Noch ein Skript bitte.');
  fake.setScript([{ local: [PAGE, EDITED.replace('</body>', '<script>x()</script></body>')] }, say('## t2\nok')]);
  edits.send(anna, PAGE);
  const job = await finished(edits);
  assert.equal(job.status, 'refused');
  assert.equal(job.message, RISKY);
});

test('a job left running by a restart reads as failed and can be sent again', async (t) => {
  const { app } = await setup(t, { steps: [say('## t1\nok')] });
  app.state.writeJson(`folder-edits/${encodeURIComponent(PAGE)}.json`, {
    page: PAGE, status: 'running', requester: { id: 'anna', name: 'Anna' }, files: [], backups: {}, message: '', startedAt: 'x', finishedAt: null,
  });
  const restarted = app.extra.make();
  const job = restarted.status(PAGE);
  assert.equal(job.status, 'failed');
  assert.match(job.message, /restarted/);
  assert.equal(restarted.send(anna, PAGE).status, 'queued');
  await restarted.idle();
  assert.equal(restarted.status(PAGE).status, 'done');
});

// ---- over HTTP ----

async function signIn(app, sub, groups) {
  app.provider.setUser({ sub, name: sub[0].toUpperCase() + sub.slice(1), email: `${sub}@example.com`, groups });
  const b = app.browser();
  assert.equal((await b.follow(PAGE_URL)).status, 200);
  const { token } = JSON.parse(Buffer.from(b.jar.get('pagepolish_session').split('.')[0], 'base64url').toString('utf8'));
  return { b, token };
}

function call(app, who, method, url, { origin = app.env.origin, token = who.token, body } = {}) {
  const headers = { cookie: who.b.cookie() };
  if (method !== 'GET') headers.Origin = origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(new URL(url, app.base), { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
}

test('HTTP: send and status', async (t) => {
  const { app, edits, dav } = await setup(t, { steps: [{ local: [PAGE, EDITED] }, say('## t1\nok')] });
  const lead = await signIn(app, 'anna', ['pages', 'leads']);
  const viewer = await signIn(app, 'ben', ['pages']);
  const SEND = '/_pagepolish/api/folder/send';
  const status = (who, page) => call(app, who, 'GET', `/_pagepolish/api/folder/status?page=${encodeURIComponent(page)}`);

  assert.equal((await call(app, viewer, 'POST', SEND, { body: { page: PAGE } })).status, 403);
  assert.equal((await call(app, lead, 'POST', SEND, { body: { page: PAGE }, origin: 'http://evil.example' })).status, 403);
  assert.equal((await call(app, lead, 'POST', SEND, { body: { page: PAGE }, token: null })).status, 401);
  for (const page of ['../x.html', 'team x/../plan.html', '.secret.html', 'a//b.html', 'team x/', '', 42, 'a\\b.html']) {
    assert.equal((await call(app, lead, 'POST', SEND, { body: { page } })).status, 400, JSON.stringify(page));
  }
  assert.equal((await call(app, lead, 'POST', SEND, { body: 'not json' })).status, 400);
  assert.equal(await (await status(viewer, PAGE)).json(), null);

  const res = await call(app, lead, 'POST', SEND, { body: { page: PAGE } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'queued');
  assert.equal((await call(app, lead, 'POST', SEND, { body: { page: PAGE } })).status, 409);
  await edits.idle();

  const got = await status(viewer, PAGE);
  assert.equal(got.status, 200);
  const job = await got.json();
  assert.equal(job.status, 'done');
  assert.deepEqual(job.backups, { [PAGE]: BACKUP });
  assert.equal(dav(PAGE), EDITED);
  assert.equal((await status(viewer, '../x.html')).status, 400);
  // The folder serves the edit at once.
  assert.match(await (await lead.b.request(PAGE_URL)).text(), /Zweitens/);
  // api/me carries the page's last job for the bar.
  const me = await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(PAGE_URL)}`)).json();
  assert.equal(me.context.kind, 'folder');
  assert.equal(me.folderEdit.status, 'done');
  assert.deepEqual(me.folderEdit.backups, { [PAGE]: BACKUP });
  assert.equal(me.reviews, undefined);
  const other = await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent('/angebot.html')}`)).json();
  assert.equal(other.folderEdit, null);
  // A folder page counts its own open threads, which are what Send to agent sends.
  thread(app, 'c-other', 'Hier auch?', 'angebot.html');
  assert.equal((await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent('/angebot.html')}`)).json()).context.openThreads, 1);
  assert.equal(me.context.openThreads, 0);
  assert.equal((await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(PAGE_URL)}`)).json()).context.openThreads, 0);
  const css = await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent('/team%20x/style.css')}`);
  assert.equal(css.status, 200);
  assert.equal((await css.json()).folderEdit, null, 'not a page');
});

test('HTTP: without a folder the routes are 404', async (t) => {
  const app = await startApp(t);
  app.provider.setUser({ sub: 'anna', name: 'Anna', email: 'anna@example.com', groups: ['pages'] });
  const b = app.browser();
  assert.equal((await b.follow('/sample/')).status, 200);
  const { token } = JSON.parse(Buffer.from(b.jar.get('pagepolish_session').split('.')[0], 'base64url').toString('utf8'));
  const who = { b, token };
  assert.equal((await call(app, who, 'POST', '/_pagepolish/api/folder/send', { body: { page: PAGE } })).status, 404);
  assert.equal((await call(app, who, 'GET', `/_pagepolish/api/folder/status?page=${encodeURIComponent(PAGE)}`)).status, 404);
});
