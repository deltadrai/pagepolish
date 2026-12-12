import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Reviews } from '../../src/reviews.mjs';
import { agentRunner, fakeAgent, FIXTURE, sh, startApp, tmpDir } from '../helpers.mjs';

const SHEET = '001 beispiel-blatt-ü×.html';
const SHEET_URL = `/${encodeURIComponent(SHEET)}`;
const ORIGINAL = fs.readFileSync(path.join(FIXTURE, 'site', SHEET), 'utf8');
const EDITED = ORIGINAL.replace('Drittens', 'Zweitens');

const anna = { id: 'anna', name: 'Anna', roles: { view: true, comment: true, edit: true } };
const eve = { id: 'eve', name: 'Eve', roles: { view: true, comment: true, edit: true } };
const ben = { id: 'ben', name: 'Ben', roles: { view: true, comment: true, edit: false } };

const toml = ({ gitServer }) => `
[roles]
view = ["pages"]
comment = ["pages"]
edit = ["leads"]

[[site]]
name = "sample"
git = "${gitServer.url}/sample.git"
`;

const allow = { review: async () => ({ verdict: 'allow', reason: '', error: null }) };

// The app with a Reviews over a fake agent (or `agent`), and two open threads
// on the sheet of live~sample.
async function setup(t, { steps = [], reviewer = allow, unsafeSameUser = true, agent, timeLimit, settings, clock } = {}) {
  const fake = fakeAgent(steps, { timeLimit });
  const logs = [];
  const app = await startApp(t, {
    toml,
    extend: ({ sites, state, comments }) => {
      const runnerUsed = agent ?? agentRunner(fake.settings, { unsafeSameUser });
      return { agent: runnerUsed, reviews: new Reviews({ sites, state, comments, agent: runnerUsed, reviewer, settings, clock, log: (m) => logs.push(m) }) };
    },
  });
  const { reviews } = app.extra;
  thread(app, 'live~sample', 't1', 'Drittens ist falsch, es ist der zweite Punkt.');
  thread(app, 'live~sample', 't2', 'Gefällt mir.');
  return { app, reviews, fake, logs, site: app.sites.get('sample') };
}

function thread(app, scope, id, text, page = SHEET, user = ben) {
  const now = new Date().toISOString();
  const { status } = app.comments.put(scope, id, {
    schema: 2, id, page, url: 'http://x/', type: 'note', text, color: '#f59e0b', anchor: null, geom: null,
    visibility: 'shared', status: 'open', resolved: false, createdAt: now, updatedAt: now,
  }, user);
  assert.equal(status, 201);
}

const commentsOf = (app, scope, page = SHEET) => Object.fromEntries(app.comments.list(scope, page).comments.map((c) => [c.id, c]));
const refs = (bare) => sh('git', ['for-each-ref', '--format=%(refname)'], bare).split('\n').filter(Boolean);
const remoteFile = (bare, ref, rel = SHEET) => sh('git', ['show', `${ref}:site/${rel}`], bare);
const worktree = (site, id) => path.join(site.worktreesDir, id);
const say = (text) => ({ say: text });

// A commit on the remote's master made elsewhere; returns its hash.
function pushToRemote(bare, files, symlinks = {}) {
  const dir = path.join(tmpDir('push-'), 'c');
  sh('git', ['clone', '-q', bare, dir]);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
  for (const [rel, target] of Object.entries(symlinks)) fs.symlinkSync(target, path.join(dir, rel));
  sh('git', ['add', '-A'], dir);
  sh('git', ['commit', '-qm', 'elsewhere'], dir);
  sh('git', ['push', '-q', 'origin', 'HEAD:master'], dir);
  return sh('git', ['rev-parse', 'HEAD'], dir).trim();
}

function loseWorktree(site, id) {
  fs.rmSync(worktree(site, id), { recursive: true, force: true });
  sh('git', ['worktree', 'prune'], site.repoDir);
}

async function roundDone(reviews, id) {
  await reviews.idle();
  return reviews.view(reviews.get(id));
}

test('send → round → preview → publish', async (t) => {
  const { app, reviews, site } = await setup(t, {
    steps: [{ local: [SHEET, EDITED] }, say('## t1\nAus "Drittens" wurde "Zweitens".\n## t2\nDanke, nichts geändert.\n')],
  });
  const sent = await reviews.sendSite(anna, 'sample');
  assert.match(sent.id, /^[a-f0-9]{10}$/);
  assert.equal(sent.rounds[0].status, 'running');
  assert.equal(sent.branch, `review/${sent.id}`);

  const view = await roundDone(reviews, sent.id);
  assert.equal(view.status, 'open');
  const [round] = view.rounds;
  assert.equal(round.status, 'ready', round.error);
  assert.deepEqual(round.threads.toSorted(), ['t1', 't2']);
  assert.deepEqual(round.pages, [SHEET]);
  assert.deepEqual(round.files, [SHEET]);
  assert.deepEqual(round.warnings, []);
  assert.match(round.commit, /^[0-9a-f]{40}$/);

  // The edit is on the review branch, locally and on the remote; the live clone is untouched.
  assert.ok(refs(app.bare).includes(`refs/heads/review/${sent.id}`));
  assert.equal(remoteFile(app.bare, `review/${sent.id}`), EDITED);
  assert.equal(fs.readFileSync(path.join(worktree(site, sent.id), 'site', SHEET), 'utf8'), EDITED);
  assert.equal(fs.readFileSync(path.join(site.siteDir, SHEET), 'utf8'), ORIGINAL);
  assert.match(sh('git', ['log', '-1', '--format=%s', `review/${sent.id}`], app.bare), new RegExp(`^review\\(${sent.id}\\): round 1`));

  const threads = commentsOf(app, 'live~sample');
  for (const id of ['t1', 't2']) {
    assert.equal(threads[id].pagepolish.sentIn, `${sent.id}/1`);
    assert.equal(threads[id].resolved, false);
    assert.equal(threads[id].replies.at(-1).author, 'pagepolish');
  }
  assert.equal(threads.t1.replies.at(-1).text, 'Aus "Drittens" wurde "Zweitens".');
  assert.equal(threads.t2.replies.at(-1).text, 'Danke, nichts geändert.');
  assert.match(await reviews.diff(anna, sent.id), /\+.*Zweitens/);

  const publishing = reviews.publish(anna, sent.id);
  assert.equal(publishing.phase, 'publishing');
  const done = await roundDone(reviews, sent.id);
  assert.equal(done.status, 'accepted', done.error);
  assert.equal(remoteFile(app.bare, 'master'), EDITED);
  assert.ok(!refs(app.bare).includes(`refs/heads/review/${sent.id}`));
  assert.equal(fs.readFileSync(path.join(site.siteDir, SHEET), 'utf8'), EDITED, 'the live page shows the edit at once');
  assert.equal(fs.existsSync(worktree(site, sent.id)), false);
  for (const c of Object.values(commentsOf(app, 'live~sample'))) assert.equal(c.resolved, true);
  assert.deepEqual(reviews.openFor('sample'), []);
});

test('second round from preview comments resumes the session', async (t) => {
  const { app, reviews, fake } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nErledigt.\n## t2\nOk.')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  assert.equal((await roundDone(reviews, id)).rounds[0].status, 'ready');

  thread(app, id, 'p1', 'Bitte auch die Überschrift kürzen.');
  const second = EDITED.replace('Stückliste (Beispiel)', 'Stückliste');
  fake.setScript([{ local: [SHEET, second] }, say('## p1\nÜberschrift gekürzt.')]);
  const sent = reviews.sendReview(anna, id);
  assert.equal(sent.rounds[1].status, 'running');
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[1].status, 'ready', view.rounds[1].error);
  assert.deepEqual(view.rounds[1].threads, ['p1']);
  assert.equal(remoteFile(app.bare, `review/${id}`), second);

  const events = fake.events();
  const loads = events.filter((e) => e.event === 'session/load');
  assert.equal(loads.length, 1);
  assert.equal(loads[0].sessionId, 'fake-session-1');
  // Vibe keeps a resumed session's first cwd: every round of a review works in the same place.
  const first = events.find((e) => e.event === 'session/new').cwd;
  assert.equal(loads[0].cwd, first);
  assert.equal(fs.existsSync(first), false, 'removed after each round all the same');
  const prompts = events.filter((e) => e.event === 'prompt');
  assert.match(prompts[1].text, /## Earlier rounds[\s\S]*Round 1:\n## t1\nErledigt\./);
  const p1 = commentsOf(app, id).p1;
  assert.equal(p1.pagepolish.sentIn, `${id}/2`);
  assert.equal(p1.replies.at(-1).text, 'Überschrift gekürzt.');
  assert.throws(() => reviews.sendReview(anna, id), (e) => e.status === 409, 'nothing open is left to send');
});

test('dotfile change rejects the round and reopens its threads', async (t) => {
  const { app, reviews, site } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, { local: ['.htaccess', 'Deny from all'] }, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[0].status, 'rejected');
  assert.match(view.rounds[0].error, /\.htaccess/);
  assert.equal(view.rounds[0].commit, null);
  assert.equal(fs.readFileSync(path.join(worktree(site, id), 'site', SHEET), 'utf8'), ORIGINAL);
  assert.equal(fs.existsSync(path.join(worktree(site, id), 'site', '.htaccess')), false);
  assert.ok(!refs(app.bare).includes(`refs/heads/review/${id}`));
  for (const c of Object.values(commentsOf(app, 'live~sample'))) {
    assert.equal(c.pagepolish.sentIn, null);
    assert.deepEqual(c.replies, []);
  }
  assert.equal(app.comments.openThreads('live~sample').length, 2);
  assert.throws(() => reviews.publish(anna, id), (e) => e.status === 409, 'no ready round');
});

test('risky addition carries a warning', async (t) => {
  const risky = ORIGINAL.replace('</main>', '<script>alert(1)</script></main>');
  const seen = [];
  let answer = { verdict: 'refuse', reason: 'adds a script', error: null };
  const reviewer = { review: async ({ changes }) => { seen.push(changes); return answer; } };
  const { app, reviews } = await setup(t, { reviewer, steps: [{ local: [SHEET, risky] }, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[0].status, 'ready', 'risk on git sites is advisory');
  assert.deepEqual(view.rounds[0].warnings, [
    `adds or changes scripts, frames or event handlers in ${SHEET}`,
    'reviewer: adds a script',
  ]);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], [{ path: SHEET, before: ORIGINAL, after: risky }]);

  // A reviewer that could not run is a warning of its own.
  answer = { verdict: 'refuse', reason: 'the reviewer could not finish', error: 'boom' };
  thread(app, 'live~sample', 't3', 'Noch etwas.', 'index.html');
  const second = await reviews.sendSite(eve, 'sample');
  const v2 = await roundDone(reviews, second.id);
  assert.deepEqual(v2.rounds[0].warnings, [`adds or changes scripts, frames or event handlers in ${SHEET}`, 'reviewer could not check this round']);
});

test('a round past the change limits is rejected and says why', async (t) => {
  const many = Array.from({ length: 501 }, (_, i) => ({ local: [`many/n${String(i).padStart(3, '0')}.txt`, 'x'] }));
  const { app, reviews, site } = await setup(t, { steps: [...many, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  const [round] = (await roundDone(reviews, id)).rounds;
  assert.equal(round.status, 'rejected');
  assert.match(round.error, /more than 500 changed files/);
  assert.ok(round.error.length < 400, 'the paths beyond the limit are not all listed');
  assert.equal(round.commit, null);
  assert.equal(fs.existsSync(path.join(worktree(site, id), 'site', 'many')), false);
  assert.equal(app.comments.openThreads('live~sample').length, 2);
});

test('a round that deletes more than 50 MiB is rejected before anything is read for the reviewer', async (t) => {
  const reviewed = [];
  const reviewer = { review: async ({ changes }) => { reviewed.push(changes); return { verdict: 'allow', reason: '', error: null }; } };
  const media = Object.fromEntries(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((m) => [`site/${m}.bin`, Buffer.alloc(9 * 1024 * 1024, 1)]));
  const { app, reviews, site } = await setup(t, { reviewer, steps: [...Object.keys(media).map((rel) => ({ remove: rel.slice('site/'.length) })), say('## t1\nx\n## t2\ny')] });
  pushToRemote(app.bare, media);
  const { id } = await reviews.sendSite(anna, 'sample');
  const [round] = (await roundDone(reviews, id)).rounds;
  assert.equal(round.status, 'rejected');
  assert.match(round.error, /more than 50 MiB/);
  assert.deepEqual(reviewed, []);
  assert.ok(fs.existsSync(path.join(worktree(site, id), 'site', 'm6.bin')));
});

test('discard reopens threads and deletes the branch', async (t) => {
  const { app, reviews, site } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  assert.equal((await roundDone(reviews, id)).rounds[0].status, 'ready');
  assert.ok(refs(app.bare).includes(`refs/heads/review/${id}`));
  await assert.rejects(reviews.discard(ben, id), (e) => e.status === 403);

  const view = await reviews.discard(anna, id);
  assert.equal(view.status, 'discarded');
  assert.ok(!refs(app.bare).includes(`refs/heads/review/${id}`));
  assert.equal(fs.existsSync(worktree(site, id)), false);
  for (const c of Object.values(commentsOf(app, 'live~sample'))) {
    assert.equal(c.pagepolish.sentIn, null);
    assert.equal(c.resolved, false);
  }
  assert.equal(app.comments.openThreads('live~sample').length, 2);
  assert.equal(remoteFile(app.bare, 'master'), ORIGINAL);
  await assert.rejects(reviews.discard(anna, id), (e) => e.status === 409);
});

test('two parallel sendSite calls: one review, one 409, no thread twice', async (t) => {
  const { app, reviews } = await setup(t, { steps: [say('## t1\nx\n## t2\ny')] });
  const [a, b] = await Promise.allSettled([reviews.sendSite(anna, 'sample'), reviews.sendSite(eve, 'sample')]);
  assert.equal([a, b].filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal([a, b].find((r) => r.status === 'rejected').reason.status, 409);
  const { id } = [a, b].find((r) => r.status === 'fulfilled').value;
  await reviews.idle();
  assert.equal(reviews.openFor('sample').length, 1);
  assert.deepEqual(app.state.list('reviews'), [`${id}.json`]);
  for (const c of Object.values(commentsOf(app, 'live~sample'))) assert.equal(c.pagepolish.sentIn, `${id}/1`);
  assert.equal(reviews.get(id).rounds[0].status, 'no-changes');
});

test('send needs edit, an open thread and a known site', async (t) => {
  const { reviews } = await setup(t, { steps: [say('ok')] });
  await assert.rejects(reviews.sendSite(ben, 'sample'), (e) => e.status === 403);
  await assert.rejects(reviews.sendSite(anna, 'nope'), (e) => e.status === 404);
  const { id } = await reviews.sendSite(anna, 'sample');
  await assert.rejects(reviews.sendSite(anna, 'sample'), (e) => e.status === 409);
  assert.throws(() => reviews.publish(anna, id), (e) => e.status === 409, 'a round is running');
  await reviews.idle();
  // Spec 6.2: view sees sites and previews.
  assert.equal(reviews.canSee(ben, reviews.get(id)), true);
  assert.equal(reviews.canSee({ id: 'zoe', roles: { view: false, comment: false, edit: false } }, reviews.get(id)), false);
  assert.equal(reviews.canSee({ id: 'anna', roles: { view: false, comment: false, edit: false } }, reviews.get(id)), true);
});

test('without an agent user and without the unsafe flag the round fails', async (t) => {
  const { app, reviews } = await setup(t, { unsafeSameUser: false, steps: [{ local: [SHEET, EDITED] }] });
  const { id } = await reviews.sendSite(anna, 'sample');
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[0].status, 'failed');
  assert.equal(view.rounds[0].error, 'agent user not available');
  for (const c of Object.values(commentsOf(app, 'live~sample'))) assert.equal(c.pagepolish.sentIn, null);
  assert.ok(!refs(app.bare).includes(`refs/heads/review/${id}`));
});

test('an agent that does not end its turn fails the round; nothing is applied', async (t) => {
  const { app, reviews, site } = await setup(t, { timeLimit: 1, steps: [{ local: [SHEET, EDITED] }, { sleep: 10000 }] });
  const { id } = await reviews.sendSite(anna, 'sample');
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[0].status, 'failed');
  assert.match(view.rounds[0].error, /time limit/);
  assert.equal(fs.readFileSync(path.join(worktree(site, id), 'site', SHEET), 'utf8'), ORIGINAL);
  for (const c of Object.values(commentsOf(app, 'live~sample'))) assert.equal(c.pagepolish.sentIn, null);
});

test('recover after a crash mid-round marks it failed and reopens its threads', async (t) => {
  // An agent queue that never gets to the round: the server "dies" during it.
  const stuck = { ready: true, reason: null, exclusive: () => new Promise(() => {}) };
  const { app, reviews, site, fake, logs } = await setup(t, { agent: stuck });
  const { id } = await reviews.sendSite(anna, 'sample');
  fs.writeFileSync(path.join(worktree(site, id), 'site', SHEET), 'half written');
  const other = await reviews.sendSite(eve, 'sample').catch((e) => e);
  assert.equal(other.status, 409);

  // A second review that was publishing when the server stopped.
  thread(app, 'live~sample', 't3', 'Noch etwas.', 'index.html');
  const { id: id2 } = await reviews.sendSite(eve, 'sample');
  const record = app.state.readJson(`reviews/${id2}.json`);
  app.state.writeJson(`reviews/${id2}.json`, { ...record, running: false, queued: false, publishing: true, rounds: [] });

  const restarted = new Reviews({ sites: app.sites, state: app.state, comments: app.comments, agent: agentRunner(fake.settings), reviewer: allow, log: (m) => logs.push(m) });
  await restarted.recover();
  const view = restarted.view(restarted.get(id));
  assert.equal(view.phase, 'failed');
  assert.equal(view.rounds[0].status, 'failed');
  assert.equal(view.rounds[0].error, 'server restarted during the round');
  assert.ok(view.rounds[0].finishedAt);
  assert.equal(fs.readFileSync(path.join(worktree(site, id), 'site', SHEET), 'utf8'), ORIGINAL);
  for (const c of Object.values(commentsOf(app, 'live~sample'))) assert.equal(c.pagepolish.sentIn, null);
  const v2 = restarted.view(restarted.get(id2));
  assert.equal(v2.status, 'open');
  assert.equal(v2.phase, 'new');
  assert.match(v2.notice, /restarted while publishing/);
});

test('sendSite starts from what the remote has now, not from the last poll', async (t) => {
  const { app, reviews } = await setup(t, { steps: [say('ok')] });
  const head = pushToRemote(app.bare, { 'site/index.html': '<h1>newer</h1>\n' });
  const { id } = await reviews.sendSite(anna, 'sample');
  assert.equal(reviews.get(id).base, head);
  await reviews.idle();
});

test('sendSite with the git host unreachable is a 409 and sends nothing', async (t) => {
  const { app, reviews } = await setup(t, { steps: [say('ok')] });
  await app.gitServer.close();
  await assert.rejects(reviews.sendSite(anna, 'sample'), (e) => e.status === 409 && /not reachable/.test(e.message));
  assert.equal(app.comments.openThreads('live~sample').length, 2);
  assert.deepEqual(app.state.list('reviews'), []);
});

test('a change through a symlink committed to the site is rejected, nothing written', async (t) => {
  const { app, reviews, site } = await setup(t, { steps: [{ local: ['link/x.html', 'through the link'] }, { local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')] });
  pushToRemote(app.bare, {}, { 'site/link': '../model' });
  const { id } = await reviews.sendSite(anna, 'sample');
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[0].status, 'rejected');
  assert.match(view.rounds[0].error, /link\/x\.html/);
  assert.equal(fs.existsSync(path.join(worktree(site, id), 'model', 'x.html')), false);
  assert.equal(fs.readFileSync(path.join(worktree(site, id), 'site', SHEET), 'utf8'), ORIGINAL);
  for (const c of Object.values(commentsOf(app, 'live~sample'))) assert.equal(c.pagepolish.sentIn, null);
});

test('a lost worktree is rebuilt from the review branch, lazily and by recover', async (t) => {
  const { app, reviews, site, fake, logs } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  assert.equal((await roundDone(reviews, id)).rounds[0].status, 'ready');

  loseWorktree(site, id);
  assert.match(await reviews.diff(anna, id), /\+.*Zweitens/, 'diff rebuilds it');
  loseWorktree(site, id);
  const preview = await reviews.previewDir(reviews.get(id));
  assert.equal(fs.readFileSync(path.join(preview, SHEET), 'utf8'), EDITED, 'the preview rebuilds it');

  // After a lost volume: a new process, its worktrees gone.
  loseWorktree(site, id);
  const restarted = new Reviews({ sites: app.sites, state: app.state, comments: app.comments, agent: agentRunner(fake.settings), reviewer: allow, log: (m) => logs.push(m) });
  await restarted.recover();
  assert.equal(fs.readFileSync(path.join(worktree(site, id), 'site', SHEET), 'utf8'), EDITED);
  loseWorktree(site, id);
  restarted.publish(anna, id);
  const done = await roundDone(restarted, id);
  assert.equal(done.status, 'accepted', done.error);
  assert.equal(remoteFile(app.bare, 'master'), EDITED);
});

test('a lost worktree of a review without commits starts again from the default branch', async (t) => {
  const { app, reviews, site, fake } = await setup(t, { steps: [{ local: ['.htaccess', 'x'] }] });
  const { id } = await reviews.sendSite(anna, 'sample');
  assert.equal((await roundDone(reviews, id)).rounds[0].status, 'rejected');
  const head = pushToRemote(app.bare, { 'site/index.html': '<h1>newer</h1>\n' });
  loseWorktree(site, id);
  await reviews.recover();
  assert.equal(reviews.get(id).base, head);
  assert.equal(fs.readFileSync(path.join(worktree(site, id), 'site', 'index.html'), 'utf8'), '<h1>newer</h1>\n');

  // A new round works on the rebuilt worktree.
  thread(app, id, 'p1', 'Bitte ändern.');
  fake.setScript([{ local: [SHEET, EDITED] }, say('## p1\nok')]);
  loseWorktree(site, id);
  reviews.sendReview(anna, id);
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[1].status, 'ready', view.rounds[1].error);
  assert.equal(remoteFile(app.bare, `review/${id}`), EDITED);
});

// ---- over HTTP ----

async function signIn(app, sub, groups) {
  app.provider.setUser({ sub, name: sub[0].toUpperCase() + sub.slice(1), email: `${sub}@example.com`, groups });
  const b = app.browser();
  assert.equal((await b.follow('/sample/')).status, 200);
  const { token } = JSON.parse(Buffer.from(b.jar.get('pagepolish_session').split('.')[0], 'base64url').toString('utf8'));
  return { b, token };
}

function call(app, who, method, url, { origin = app.env.origin, token = who.token, body, headers: extra = {} } = {}) {
  const headers = { ...extra, cookie: who.b.cookie() };
  if (method !== 'GET') headers.Origin = origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(new URL(url, app.base), { method, headers, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body) });
}

test('HTTP: send, review, diff, preview, api/me, Annotate scope, publish', async (t) => {
  const { app, reviews } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')] });
  const lead = await signIn(app, 'anna', ['pages', 'leads']);
  const viewer = await signIn(app, 'ben', ['pages']);

  assert.equal((await call(app, viewer, 'POST', '/_pagepolish/api/sites/sample/send')).status, 403);
  assert.equal((await call(app, lead, 'POST', '/_pagepolish/api/sites/sample/send', { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call(app, lead, 'POST', '/_pagepolish/api/sites/sample/send', { token: null })).status, 401);
  const res = await call(app, lead, 'POST', '/_pagepolish/api/sites/sample/send');
  assert.equal(res.status, 200);
  const { id, rounds } = await res.json();
  assert.equal(rounds[0].status, 'running');
  await reviews.idle();

  const got = await call(app, lead, 'GET', `/_pagepolish/api/reviews/${id}`);
  assert.equal(got.status, 200);
  assert.equal((await got.json()).rounds[0].status, 'ready');
  assert.equal((await call(app, viewer, 'GET', `/_pagepolish/api/reviews/${id}`)).status, 200, 'view sees previews (spec 6.2)');
  assert.equal((await call(app, lead, 'GET', '/_pagepolish/api/reviews/0123456789')).status, 404);
  const diff = await call(app, lead, 'GET', `/_pagepolish/api/reviews/${id}/diff`);
  assert.equal(diff.status, 200);
  assert.match(await diff.text(), /\+.*Zweitens/);

  const preview = await call(app, lead, 'GET', `/_pagepolish/preview/${id}${SHEET_URL}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('cache-control'), 'no-store');
  const html = await preview.text();
  assert.match(html, /Zweitens/);
  assert.match(html, /<script src="\/_pagepolish\/bar\.js" defer><\/script>/);
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net/);
  assert.equal((await call(app, lead, 'GET', `/_pagepolish/preview/${id}/`)).status, 200);
  assert.equal((await call(app, lead, 'GET', `/_pagepolish/preview/${id}`)).headers.get('location'), `/_pagepolish/preview/${id}/`);
  assert.equal((await call(app, lead, 'GET', `/_pagepolish/preview/${id}/.git/config`)).status, 404);
  assert.equal((await call(app, lead, 'GET', `/_pagepolish/preview/${id}/nope.html`)).status, 404);
  assert.equal((await call(app, viewer, 'GET', `/_pagepolish/preview/${id}${SHEET_URL}`)).status, 200);

  const me = await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(`/_pagepolish/preview/${id}${SHEET_URL}`)}`)).json();
  assert.deepEqual(me.context, { kind: 'preview', site: 'sample', scope: id, page: SHEET, live: `/sample${SHEET_URL}`, openThreads: 0 });
  assert.equal(me.reviews[0].id, id, "a preview's own review comes first");
  assert.equal(me.reviews[0].requester, 'Anna');
  assert.equal(me.reviews[0].rounds[0].status, 'ready');
  assert.equal(me.folderEdit, undefined);
  const meLive = await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(`/sample${SHEET_URL}`)}`)).json();
  assert.deepEqual(meLive.reviews.map((r) => [r.id, r.phase]), [[id, 'ready']], 'the open reviews of the site');
  const meViewer = await (await call(app, viewer, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(`/_pagepolish/preview/${id}${SHEET_URL}`)}`)).json();
  assert.equal(meViewer.context.scope, id);

  const scopeUrl = `/_pagepolish/api/v1/annotate/reviews/${id}/comments?page=${encodeURIComponent(SHEET)}`;
  assert.equal((await call(app, lead, 'GET', scopeUrl)).status, 200);
  assert.equal((await call(app, viewer, 'GET', scopeUrl)).status, 200, 'and comments on them');

  assert.equal((await call(app, viewer, 'POST', `/_pagepolish/api/reviews/${id}/publish`)).status, 403);
  assert.equal((await call(app, lead, 'POST', `/_pagepolish/api/reviews/${id}/send`)).status, 409, 'no open preview thread');
  const published = await call(app, lead, 'POST', `/_pagepolish/api/reviews/${id}/publish`);
  assert.equal(published.status, 200);
  assert.equal((await published.json()).phase, 'publishing');
  await reviews.idle();
  const closed = await call(app, lead, 'GET', `/_pagepolish/preview/${id}${SHEET_URL}`);
  assert.equal(closed.status, 302);
  assert.equal(closed.headers.get('location'), `/sample${SHEET_URL}`);
  // The bar on the preview learns that it was published.
  const after = await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(`/_pagepolish/preview/${id}${SHEET_URL}`)}`)).json();
  assert.equal(after.reviews[0].status, 'accepted');
  assert.deepEqual((await (await call(app, lead, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(`/sample${SHEET_URL}`)}`)).json()).reviews, []);
  assert.equal((await call(app, lead, 'POST', `/_pagepolish/api/reviews/${id}/discard`)).status, 409);
});

// A preview runs the agent's page with the visitor's rights: while a round
// carries warnings the visitor has not acknowledged (POST reviews/<id>/ack,
// kept on the server per user), its pages are a held view and its other
// files are not served at all. Nothing in a URL acknowledges.
test('HTTP: a preview with unacknowledged warnings is held', async (t) => {
  const risky = ORIGINAL.replace('</main>', '<script>alert(1)</script></main>');
  let answer = { verdict: 'refuse', reason: 'adds <b>a script</b>', error: null, notes: 'The page gains <script>alert(1)</script>.' };
  const reviewer = { review: async () => answer };
  const { app, reviews, fake } = await setup(t, { reviewer, steps: [{ local: [SHEET, risky] }, { local: ['evil.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(2)</script></svg>'] }, say('## t1\nx\n## t2\ny')] });
  const lead = await signIn(app, 'anna', ['pages', 'leads']);
  const viewer = await signIn(app, 'ben', ['pages']);
  const { id } = await reviews.sendSite(anna, 'sample');
  assert.equal((await roundDone(reviews, id)).rounds[0].warnings.length, 3, 'the floor for both files, the reviewer');
  const page = (who, rel = SHEET_URL) => call(app, who, 'GET', `/_pagepolish/preview/${id}${rel}`);
  const ack = (who, body, opts) => call(app, who, 'POST', `/_pagepolish/api/reviews/${id}/ack`, { body, ...opts });
  const meOf = async (who, rel = SHEET_URL) => (await (await call(app, who, 'GET', `/_pagepolish/api/me?path=${encodeURIComponent(`/_pagepolish/preview/${id}${rel}`)}`)).json()).reviews[0];

  async function held(res) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const html = await res.text();
    assert.doesNotMatch(html, /<script>alert|<svg xmlns/i, "none of the agent's code, only text about it");
    assert.match(html, /<div class="pp-banner" role="alert">.*<h1>Preview held<\/h1>/);
    assert.match(html, /<button type="button" class="pp-btn pp-risk" data-pp-action="ack" disabled>Open the preview anyway<\/button>/);
    assert.match(html, /<script src="\/_pagepolish\/bar\.js" defer><\/script>/, 'with the bar, which acknowledges');
    return html;
  }
  async function blocked(res) {
    assert.equal(res.status, 409);
    assert.doesNotMatch(await res.text(), /alert|svg/);
  }
  const content = async (res) => {
    assert.equal(res.status, 200);
    return res.text();
  };

  const first = await held(await page(lead));
  // Top to bottom: the banner, what came in where, what the polisher and the reviewer said, the choices.
  const order = ['pp-banner', 'What was introduced', 'What the polisher said', 'Why the reviewer objected', 'data-pp-action="discard"', 'data-pp-action="ack"'];
  assert.deepEqual(order.map((s) => first.indexOf(s)), order.map((s) => first.indexOf(s)).toSorted((a, b) => a - b), 'in this order');
  assert.ok(order.every((s) => first.includes(s)), 'all of it');
  const line = ORIGINAL.slice(0, ORIGINAL.indexOf('</main>')).split('\n').length;
  assert.match(first, new RegExp(`<span class="pp-chip">Script</span><span class="pp-loc">${SHEET}:${line}</span></div><code class="pp-excerpt">&#60;script&#62;alert\\(1\\)&#60;/script&#62;</code>`), 'the script, where it is, escaped');
  assert.match(first, /<span class="pp-chip">Script<\/span><span class="pp-loc">evil\.svg:1<\/span>/, 'also in the new file');
  assert.doesNotMatch(first, /adds or changes scripts, frames or event handlers/, "the findings stand for the floor's warnings");
  assert.match(first, /<strong>adds &#60;b&#62;a script&#60;\/b&#62;<\/strong>/, "the reviewer's reason, escaped");
  assert.match(first, /<div class="pp-text">The page gains &#60;script&#62;alert\(1\)&#60;\/script&#62;\.<\/div>/, "and its reasoning");
  assert.match(first, /<div class="pp-text summary">## t1\nx\n## t2\ny<\/div>/, "the polisher's answer");
  assert.match(first, /data-review="[0-9a-f]{10}" data-round="1"/);
  const stored = reviews.get(id).rounds[0];
  assert.deepEqual(stored.findings.map((f) => [f.kind, f.file]), [['script', SHEET], ['script', 'evil.svg']]);
  assert.equal(stored.reviewer.notes, answer.notes);
  assert.equal((await meOf(lead)).rounds[0].findings, undefined, 'not in api/me');
  const german = await (await call(app, lead, 'GET', `/_pagepolish/preview/${id}${SHEET_URL}`, { headers: { 'Accept-Language': 'de-DE,de;q=0.9' } })).text();
  assert.match(german, /<h1>Vorschau angehalten<\/h1>.*>Skript</);
  await held(await page(lead, '/'));
  // A page the agent wrote cannot stage its own acknowledgement in a URL.
  for (const query of ['?ack=1', '?ack=999999', '?acknowledged=1&ack=1', '?held=0']) await held(await page(lead, `${SHEET_URL}${query}`));
  await blocked(await page(lead, '/evil.svg'));
  await blocked(await page(lead, '/img/logo.svg'));
  assert.equal((await meOf(lead)).held, true);

  // The acknowledgement: the session's bearer and Origin, the round the visitor saw, and no round running.
  assert.equal((await ack(lead, { round: 1 }, { token: null })).status, 401);
  assert.equal((await ack(lead, { round: 1 }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await ack(lead, { round: 2 })).status, 409, 'not a round that has no warnings');
  assert.equal((await ack(lead, {})).status, 409);
  const acked = await ack(lead, { round: 1 });
  assert.equal(acked.status, 200);
  assert.equal((await acked.json()).held, false);
  assert.equal((await meOf(lead)).held, false);
  assert.match(await content(await page(lead)), /alert\(1\)/, 'acknowledged: the page');
  const svg = await page(lead, '/evil.svg');
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get('content-security-policy'), 'sandbox', 'a file opened directly runs no script on this origin');
  await svg.arrayBuffer();
  assert.equal((await page(lead)).headers.get('content-security-policy'), null, 'pages keep their scripts and the bar');

  // Another user's acknowledgement is not mine; view is enough to acknowledge.
  assert.doesNotMatch(await held(await page(viewer)), /data-pp-action="discard"/, 'discarding is for editors');
  await blocked(await page(viewer, '/img/logo.svg'));
  assert.equal((await meOf(viewer)).held, true);
  assert.equal((await ack(viewer, { round: 1 })).status, 200);
  assert.match(await content(await page(viewer)), /alert\(1\)/);

  // Round 2 has no warnings of its own: what was acknowledged stays so.
  answer = { verdict: 'allow', reason: '', error: null, notes: 'Fine.' };
  thread(app, id, 'p1', 'Bitte auch Drittens korrigieren.');
  const second = risky.replace('Drittens', 'Zweitens');
  fake.setScript([{ local: [SHEET, second] }, say('## p1\nok')]);
  reviews.sendReview(anna, id);
  assert.deepEqual((await roundDone(reviews, id)).rounds[1].warnings, []);
  assert.match(await content(await page(lead)), /Zweitens/);

  // Round 3 has warnings again: held for everyone, listing only round 3.
  answer = { verdict: 'refuse', reason: 'adds a form', error: null };
  thread(app, id, 'p2', 'Noch ein Formular.');
  fake.setScript([{ local: [SHEET, second.replace('</main>', '<form action="https://x.example/"></form></main>')] }, say('## p2\nok')]);
  reviews.sendReview(anna, id);
  assert.deepEqual((await roundDone(reviews, id)).rounds[2].warnings, ['reviewer: adds a form']);
  const third = await held(await page(lead));
  assert.doesNotMatch(third, /alert\(1\)|class="pp-chip">Script/, 'only the warnings not acknowledged');
  assert.match(third, /<span class="pp-chip pp-connect">Form<\/span>.*<code>https:\/\/x\.example\/<\/code>/, 'the form and where it sends');
  assert.match(third, /<strong>adds a form<\/strong>/);
  assert.match(third, /data-round="3"/);
  await held(await page(viewer));
  assert.equal((await ack(lead, { round: 1 })).status, 409, 'an old round does not acknowledge a newer one');
  assert.equal((await ack(lead, { round: 3 })).status, 200);
  assert.match(await content(await page(lead)), /x\.example/);
  await held(await page(viewer));
});

// The round's files are in the preview before its commit exists: the
// warnings hold the preview from the moment they are known.
test('HTTP: a warned round is held while it is being committed', async (t) => {
  const risky = ORIGINAL.replace('</main>', '<script>alert(1)</script></main>');
  const reviewer = { review: async () => ({ verdict: 'refuse', reason: 'adds a script', error: null }) };
  const { app, reviews, site } = await setup(t, { reviewer, steps: [{ local: [SHEET, risky] }, say('## t1\nx\n## t2\ny')] });
  const lead = await signIn(app, 'anna', ['pages', 'leads']);
  // git runs the shared hooks of the clone for its worktrees too: this one waits for the test.
  const gate = tmpDir('gate-');
  const hook = path.join(site.repoDir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, `#!/bin/sh\ntouch '${gate}/reached'\nwhile [ ! -f '${gate}/go' ]; do sleep 0.05; done\n`, { mode: 0o755 });
  const { id } = await reviews.sendSite(anna, 'sample');
  for (let i = 0; i < 400 && !fs.existsSync(path.join(gate, 'reached')); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(fs.existsSync(path.join(gate, 'reached')), 'the round reached its commit');
  try {
    assert.equal(fs.readFileSync(path.join(worktree(site, id), 'site', SHEET), 'utf8'), risky, 'the files are in the preview');
    assert.equal(reviews.get(id).rounds[0].commit, null, 'the commit is not');
    const res = await call(app, lead, 'GET', `/_pagepolish/preview/${id}${SHEET_URL}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /Preview held/);
  } finally {
    fs.writeFileSync(path.join(gate, 'go'), '');
  }
  assert.match((await roundDone(reviews, id)).rounds[0].commit, /^[0-9a-f]{40}$/);
});

// ---- the live threads that started a review, on its preview (v0.2.2) ----

const reply = (app, scope, threadId, id, text, user = anna) => app.comments.addReply(app.comments.home(scope, threadId), threadId, { id, text }, user);

test('the preview carries the live threads that started it; only a new reply sends one again, and only the reply as new', async (t) => {
  const { app, reviews, fake } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nAus "Drittens" wurde "Zweitens".\n## t2\nDanke.')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  assert.equal((await roundDone(reviews, id)).rounds[0].status, 'ready');

  // The preview lists them, with the answers, though they live on the live page.
  const onPreview = commentsOf(app, id);
  assert.deepEqual(Object.keys(onPreview).toSorted(), ['t1', 't2']);
  assert.equal(onPreview.t1.replies.at(-1).text, 'Aus "Drittens" wurde "Zweitens".');
  assert.equal(app.comments.home(id, 't1'), 'live~sample');
  assert.equal(app.comments.home(id, 'new-on-preview'), id);
  assert.deepEqual(app.comments.list(id, SHEET).comments.length, 2);

  // Nothing new: nothing to send, and the live page cannot take them either.
  assert.deepEqual(app.comments.reviewThreads(id), []);
  assert.throws(() => reviews.sendReview(anna, id), (e) => e.status === 409);
  await assert.rejects(reviews.sendSite(anna, 'sample'), (e) => e.status === 409);

  // A reply on the preview goes to the live thread and makes it a follow-up.
  reply(app, id, 't1', 'r9', 'Und bitte fett.');
  assert.equal(commentsOf(app, 'live~sample').t1.replies.at(-1).text, 'Und bitte fett.');
  const [next] = app.comments.reviewThreads(id);
  assert.equal(app.comments.reviewThreads(id).length, 1);
  assert.equal(next.comment.id, 't1');
  assert.equal(next.scope, 'live~sample');
  assert.deepEqual({ round: next.followUp.round, replies: next.followUp.replies, edited: next.followUp.edited }, { round: 1, replies: ['r9'], edited: false });

  fake.setScript([{ local: [SHEET, EDITED.replace('Zweitens', '<b>Zweitens</b>')] }, say('## t1\nJetzt fett.')]);
  reviews.sendReview(anna, id);
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[1].status, 'ready', view.rounds[1].error);
  assert.deepEqual(view.rounds[1].threads, ['t1']);

  // The prompt: the original request only as context, the reply as the thing to do; t2 not at all.
  const prompt = fake.events().filter((e) => e.event === 'prompt')[1].text;
  const handled = prompt.indexOf('Already handled (context only, do not apply again):');
  const fresh = prompt.indexOf('New since then (apply this):');
  assert.ok(handled > 0 && fresh > handled, 'both parts, in order');
  assert.match(prompt, /Follow-up: you handled this thread in round 1/);
  const original = prompt.indexOf('Drittens ist falsch');
  assert.ok(original > handled && original < fresh, 'the original comment is context');
  assert.equal(prompt.lastIndexOf('Drittens ist falsch'), original, 'and appears once');
  assert.ok(prompt.indexOf('Your earlier answer:') > handled && prompt.indexOf('Your earlier answer:') < fresh);
  assert.ok(prompt.indexOf('Und bitte fett.') > fresh, 'the reply is the new part');
  assert.doesNotMatch(prompt, /### Thread t2/);

  const live = commentsOf(app, 'live~sample');
  assert.equal(live.t1.pagepolish.sentIn, `${id}/2`);
  assert.equal(live.t1.replies.at(-1).text, 'Jetzt fett.');
  assert.equal(live.t2.pagepolish.sentIn, `${id}/1`);
  assert.throws(() => reviews.sendReview(anna, id), (e) => e.status === 409, 'answered: nothing new again');

  // Publish resolves each thread once, where it lives.
  reviews.publish(anna, id);
  assert.equal((await roundDone(reviews, id)).status, 'accepted');
  for (const c of Object.values(commentsOf(app, 'live~sample'))) {
    assert.equal(c.resolved, true);
    assert.equal(c.replies.filter((r) => r.text === 'Published.').length, 1, c.id);
  }
});

test('a failed follow-up round puts the thread back into the round it was in', async (t) => {
  const { app, reviews, fake } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  await roundDone(reviews, id);
  reply(app, id, 't1', 'r9', 'Noch eine Kleinigkeit.');
  fake.setScript([{ local: [SHEET, EDITED] }, { local: ['.htaccess', 'Deny from all'] }, say('## t1\nz')]);
  reviews.sendReview(anna, id);
  const view = await roundDone(reviews, id);
  assert.equal(view.rounds[1].status, 'rejected');
  const live = commentsOf(app, 'live~sample');
  assert.equal(live.t1.pagepolish.sentIn, `${id}/1`, 'back in round 1, not open on the live page');
  assert.deepEqual(app.comments.openThreads('live~sample'), []);
  assert.deepEqual(app.comments.reviewThreads(id).map((x) => x.comment.id), ['t1'], 'still waiting for the next round');

  // Discard opens both on the live page again.
  await reviews.discard(anna, id);
  assert.deepEqual(app.comments.openThreads('live~sample').map((x) => x.comment.id).toSorted(), ['t1', 't2']);
});

test('over the wire: the preview lists the carried threads and a reply there lands on the live thread', async (t) => {
  const { app, reviews } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  await roundDone(reviews, id);
  app.provider.setUser({ sub: 'lea', name: 'Lea', email: 'lea@example.com', groups: ['pages', 'leads'] });
  const b = app.browser();
  assert.equal((await b.follow('/sample/')).status, 200);
  const { token } = JSON.parse(Buffer.from(b.jar.get('pagepolish_session').split('.')[0], 'base64url').toString('utf8'));
  const base = `/_pagepolish/api/v1/annotate/reviews/${id}`;
  const headers = { Authorization: `Bearer ${token}`, cookie: b.cookie() };
  const listed = await fetch(new URL(`${base}/comments?page=${encodeURIComponent(SHEET)}`, app.base), { headers });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).comments.map((c) => c.id).toSorted(), ['t1', 't2']);
  const posted = await fetch(new URL(`${base}/comments/t1/replies`, app.base), {
    method: 'POST', headers: { ...headers, Origin: app.env.origin, 'Content-Type': 'application/json', 'Idempotency-Key': 'k1' },
    body: JSON.stringify({ id: 'r1', text: 'Vom Preview aus.' }),
  });
  assert.equal(posted.status, 200);
  assert.equal((await posted.json()).comment.replies.at(-1).text, 'Vom Preview aus.');
  assert.equal(commentsOf(app, 'live~sample').t1.replies.at(-1).text, 'Vom Preview aus.');
  assert.equal(app.comments.list(id, SHEET).comments.filter((c) => c.id === 't1').length, 1, 'never stored twice');
});


// ---- housekeeping (v0.2.3) ----

const DAY = 24 * 60 * 60 * 1000;
// Off whole days: the store's stamps may run a few ms ahead of the clock.
const HOUR = 60 * 60 * 1000;
const remoteHead = (bare, id) => sh('git', ['for-each-ref', '--format=%(objectname)', `refs/heads/review/${id}`], bare).trim() || null;

test('housekeeping removes a closed review\'s branch left on origin, but not one that moved on or is a publish\'s result', async (t) => {
  const { app, reviews, site, logs } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')] });
  const { id } = await reviews.sendSite(anna, 'sample');
  await roundDone(reviews, id);
  await reviews.discard(anna, id);
  const record = reviews.get(id);
  assert.ok(record.tidied, 'a delete that worked needs no housekeeping');
  assert.equal(remoteHead(app.bare, id), null);

  // A delete that failed: the branch is still there at the commit this server pushed.
  const staged = record.staged.commit;
  sh('git', ['push', '-q', app.bare, `${staged}:refs/heads/review/${id}`], site.repoDir); // to the bare repo itself: origin is served by this process
  delete record.tidied;
  await reviews.housekeep();
  assert.equal(remoteHead(app.bare, id), null, 'deleted by housekeeping');
  assert.ok(reviews.get(id).tidied);
  assert.ok(logs.some((m) => m.includes(`deleted review/${id}`)));

  // Someone pushed on to it: it is theirs now.
  const elsewhere = sh('git', ['rev-parse', 'origin/master'], site.repoDir).trim();
  sh('git', ['push', '-q', app.bare, `${elsewhere}:refs/heads/review/${id}`], site.repoDir);
  delete record.tidied;
  await reviews.housekeep();
  assert.equal(remoteHead(app.bare, id), elsewhere, 'left alone');
  assert.ok(logs.some((m) => m.includes('moved on')));

  // A publish = "branch" result is never touched.
  sh('git', ['push', '-q', '--force', app.bare, `${staged}:refs/heads/review/${id}`], site.repoDir);
  delete record.tidied;
  record.keptBranch = true;
  await reviews.housekeep();
  assert.equal(remoteHead(app.bare, id), staged);
});

test('idle open reviews are marked stale and, with expire_days, discarded by housekeeping', async (t) => {
  let offset = 0;
  const { app, reviews } = await setup(t, {
    steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')],
    settings: () => ({ review: { staleDays: 3, expireDays: 5 } }),
    clock: () => Date.now() + offset,
  });
  const { id } = await reviews.sendSite(anna, 'sample');
  await roundDone(reviews, id);
  const live = commentsOf(app, 'live~sample');
  assert.equal(app.comments.lastActivity(id), [live.t1.updatedAt, live.t2.updatedAt].sort().at(-1), 'its discussion counts as activity');

  await reviews.housekeep();
  assert.deepEqual(pick(reviews.view(reviews.get(id))), { idleDays: 0, stale: false, expiresInDays: 5, status: 'open' });

  offset = 4 * DAY + HOUR;
  await reviews.housekeep();
  assert.deepEqual(pick(reviews.view(reviews.get(id))), { idleDays: 4, stale: true, expiresInDays: 1, status: 'open' });
  assert.equal(reviews.openFor('sample')[0].stale, true, 'the live page lists it as idle');

  offset = 6 * DAY + HOUR;
  await reviews.housekeep();
  const view = reviews.view(reviews.get(id));
  assert.equal(view.status, 'discarded');
  assert.equal(view.notice, 'Discarded automatically after 6 idle days.');
  assert.deepEqual(reviews.get(id).discardedBy, { id: 'pagepolish', name: 'pagepolish' });
  assert.equal(remoteHead(app.bare, id), null, 'its branch is gone');
  assert.deepEqual(app.comments.openThreads('live~sample').map((x) => x.comment.id).toSorted(), ['t1', 't2'], 'its threads are open again');
});

test('without expire_days an idle review stays, only marked stale', async (t) => {
  let offset = 0;
  const { reviews } = await setup(t, { steps: [{ local: [SHEET, EDITED] }, say('## t1\nx\n## t2\ny')], clock: () => Date.now() + offset });
  const { id } = await reviews.sendSite(anna, 'sample');
  await roundDone(reviews, id);
  offset = 400 * DAY + HOUR;
  await reviews.housekeep();
  assert.deepEqual(pick(reviews.view(reviews.get(id))), { idleDays: 400, stale: true, expiresInDays: null, status: 'open' });
});

function pick(view) {
  return { idleDays: view.idleDays, stale: view.stale, expiresInDays: view.expiresInDays, status: view.status };
}
