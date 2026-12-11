import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { StateRepo } from '../../src/state.mjs';
import { bareRepo, gitHttpServer, tmpDir, sh } from '../helpers.mjs';

const log = (remote, ...args) => sh('git', ['--git-dir', remote, 'log', ...args]);

// What an admin does: clone, edit, push.
function adminPush(remote, files, message = 'admin') {
  const work = path.join(tmpDir('admin-'), 'w');
  sh('git', ['clone', '-q', remote, work]);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  sh('git', ['add', '-A'], work);
  sh('git', ['commit', '-q', '-m', message], work);
  sh('git', ['push', '-q', 'origin', 'HEAD'], work);
}

function silenced(t) {
  return t.mock.method(console, 'error', () => {});
}

async function open(remote, dir = tmpDir('st-')) {
  const s = new StateRepo({ url: remote, dir, pushSeconds: 3600 });
  await s.open();
  return s;
}

test('write is visible at once and reaches the remote after flush', async () => {
  const remote = bareRepo('state', {});
  const s = await open(remote);
  s.writeJson('comments/live~bom/index.html.json', [{ id: 'c1' }]);
  assert.deepEqual(s.readJson('comments/live~bom/index.html.json', []), [{ id: 'c1' }]);
  assert.equal((await s.flush()).pushed, true);
  assert.match(log(remote, '--oneline'), /state: 1 changes/);
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'main:comments/live~bom/index.html.json']).includes('"c1"'), true);
});

test('readJson returns the fallback for a missing file; list names the entries', async () => {
  const s = await open(bareRepo('state', {}));
  assert.deepEqual(s.readJson('nope.json', { x: 1 }), { x: 1 });
  assert.deepEqual(s.list('reviews'), []);
  s.writeJson('reviews/b.json', {});
  s.writeJson('reviews/a.json', {});
  assert.deepEqual(s.list('reviews'), ['a.json', 'b.json']);
});

test('written files are private (mode 0600) and leave no temp files behind', async () => {
  const dir = tmpDir('st-');
  const s = await open(bareRepo('state', {}), dir);
  s.writeJson('reviews/a.json', { a: 1 });
  assert.equal(fs.statSync(path.join(dir, 'reviews/a.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'reviews')), ['a.json']);
});

test('paths outside the repository are refused', async () => {
  const s = await open(bareRepo('state', {}));
  assert.throws(() => s.writeJson('../evil.json', {}), /outside/);
  assert.throws(() => s.writeJson('/etc/evil.json', {}), /outside/);
  assert.throws(() => s.readJson('a/../../evil.json', null), /outside/);
  assert.throws(() => s.writeJson('.git/config', {}), /outside/);
});

test('flush does nothing when nothing changed', async () => {
  const remote = bareRepo('state', { 'pagepolish.toml': '# hi\n' });
  const s = await open(remote);
  assert.equal((await s.flush()).pushed, false);
  assert.doesNotMatch(log(remote, '--oneline'), /state:/);
  s.writeJson('a.json', 1);
  assert.equal((await s.flush()).pushed, true);
  assert.equal((await s.flush()).pushed, false);
  assert.equal(log(remote, '--oneline').trim().split('\n').length, 2);
});

test('open on a remote with content clones it; settingsText reads pagepolish.toml', async () => {
  const s = await open(bareRepo('state', { 'pagepolish.toml': '[roles]\nview = ["a"]\n' }));
  assert.equal(s.settingsText(), '[roles]\nview = ["a"]\n');
  const empty = await open(bareRepo('state2', {}));
  assert.equal(empty.settingsText(), null);
});

test('a push rejected because an admin pushed meanwhile is rebased', async () => {
  const remote = bareRepo('state', { 'pagepolish.toml': 'v1\n' });
  const s = await open(remote);
  s.writeJson('comments/s/p.json', [1]);
  adminPush(remote, { 'pagepolish.toml': 'v2\n' }, 'admin edit');
  assert.equal((await s.flush()).pushed, true);
  const messages = log(remote, '--format=%s');
  assert.match(messages, /state: 1 changes/);
  assert.match(messages, /admin edit/);
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'main:pagepolish.toml']), 'v2\n');
  assert.equal(s.settingsText(), 'v2\n');
});

test('remote down: writes stay readable, survive a restart, and push later', async (t) => {
  silenced(t);
  const remote = bareRepo('state', { 'pagepolish.toml': 'v1\n' });
  const dir = tmpDir('st-');
  const s = await open(remote, dir);
  const away = `${remote}.away`;
  fs.renameSync(remote, away);
  s.writeJson('comments/s/p.json', [{ id: 'c1' }]);
  assert.equal((await s.flush()).pushed, false);
  assert.deepEqual(await s.pull(), { settingsChanged: false });

  const restarted = new StateRepo({ url: remote, dir, pushSeconds: 3600 });
  assert.deepEqual(restarted.readJson('comments/s/p.json', []), [{ id: 'c1' }]);
  await restarted.open(); // remote still down: the local clone is enough
  assert.deepEqual(restarted.readJson('comments/s/p.json', []), [{ id: 'c1' }]);

  fs.renameSync(away, remote);
  assert.equal((await restarted.flush()).pushed, true);
  assert.match(log(remote, '--format=%s'), /state: 1 changes/);
});

test('a failed pull logs once, never throws, keeps local state', async (t) => {
  const errors = silenced(t);
  const remote = bareRepo('state', { 'pagepolish.toml': 'v1\n' });
  const s = await open(remote);
  s.writeJson('a.json', 1);
  fs.renameSync(remote, `${remote}.away`);
  assert.deepEqual(await s.pull(), { settingsChanged: false });
  assert.deepEqual(await s.pull(), { settingsChanged: false });
  const state = errors.mock.calls.filter((c) => String(c.arguments[0]).startsWith('[state]'));
  assert.equal(state.length, 1);
  assert.equal(s.readJson('a.json', null), 1);
});

test('pull reports settingsChanged only when pagepolish.toml changed', async () => {
  const remote = bareRepo('state', { 'pagepolish.toml': 'v1\n' });
  const s = await open(remote);
  assert.deepEqual(await s.pull(), { settingsChanged: false });
  adminPush(remote, { 'README.md': 'unrelated\n' });
  assert.deepEqual(await s.pull(), { settingsChanged: false });
  adminPush(remote, { 'pagepolish.toml': 'v2\n' });
  assert.deepEqual(await s.pull(), { settingsChanged: true });
  assert.equal(s.settingsText(), 'v2\n');
  assert.deepEqual(await s.pull(), { settingsChanged: false });
});

test('pull keeps local writes that are not flushed yet', async () => {
  const remote = bareRepo('state', { 'pagepolish.toml': 'v1\n' });
  const s = await open(remote);
  s.writeJson('comments/s/p.json', [{ id: 'mine' }]);
  adminPush(remote, { 'pagepolish.toml': 'v2\n' });
  assert.deepEqual(await s.pull(), { settingsChanged: true });
  assert.deepEqual(s.readJson('comments/s/p.json', []), [{ id: 'mine' }]);
  assert.equal((await s.flush()).pushed, true);
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'main:pagepolish.toml']), 'v2\n');
  assert.match(sh('git', ['--git-dir', remote, 'show', 'main:comments/s/p.json']), /mine/);
});

// The first commit in an empty remote, made by an admin.
function adminFirstCommit(remote, files) {
  const work = path.join(tmpDir('admin-'), 'w');
  sh('git', ['init', '-q', '-b', 'main', work]);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(work, rel), content);
  sh('git', ['add', '-A'], work);
  sh('git', ['commit', '-q', '-m', 'admin first'], work);
  sh('git', ['push', '-q', remote, 'main'], work);
}

test('an empty remote that gets its first commit from an admin is picked up', async () => {
  const remote = bareRepo('state', {});
  const s = await open(remote);
  adminFirstCommit(remote, { 'pagepolish.toml': 'v1\n' });
  assert.deepEqual(await s.pull(), { settingsChanged: true });
  assert.equal(s.settingsText(), 'v1\n');
});

test('the same, with local writes waiting: both histories end up on the remote', async () => {
  const remote = bareRepo('state', {});
  const s = await open(remote);
  s.writeJson('comments/s/p.json', [1]);
  adminFirstCommit(remote, { 'pagepolish.toml': 'v1\n' });
  assert.deepEqual(await s.pull(), { settingsChanged: true });
  assert.equal((await s.flush()).pushed, true);
  assert.match(log(remote, '--format=%s'), /admin first/);
  assert.match(log(remote, '--format=%s'), /state: 1 changes/);
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'main:pagepolish.toml']), 'v1\n');
});

test('unflushed work from before a restart is pushed by the next flush', async () => {
  const remote = bareRepo('state', {});
  const dir = tmpDir('st-');
  const first = await open(remote, dir);
  first.writeJson('a.json', 1);
  // no flush: the process dies here
  const second = await open(remote, dir);
  assert.equal((await second.flush()).pushed, true);
  assert.match(sh('git', ['--git-dir', remote, 'show', 'main:a.json']), /1/);
});

test('committed but never pushed work (offline restart) is pushed later', async (t) => {
  silenced(t);
  const remote = bareRepo('state', {});
  const dir = tmpDir('st-');
  const first = await open(remote, dir);
  fs.renameSync(remote, `${remote}.away`);
  first.writeJson('a.json', 1);
  assert.equal((await first.flush()).pushed, false); // committed locally
  fs.renameSync(`${remote}.away`, remote);
  const second = await open(remote, dir);
  assert.equal((await second.flush()).pushed, true);
  assert.match(log(remote, '--format=%s'), /state: 1 changes/);
});

test('a remote that keeps rejecting is given up on after three tries and retried at the next flush', async (t) => {
  const errors = silenced(t);
  const remote = bareRepo('state', {});
  const s = await open(remote);
  const hook = path.join(remote, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho no >&2\nexit 1\n', { mode: 0o755 });
  s.writeJson('a.json', 1);
  assert.equal((await s.flush()).pushed, false);
  assert.ok(errors.mock.calls.some((c) => /giving up/.test(String(c.arguments[0]))));
  fs.rmSync(hook);
  assert.equal((await s.flush()).pushed, true);
});

test('flush and pull never run at the same time', async () => {
  const remote = bareRepo('state', { 'pagepolish.toml': 'v1\n' });
  const s = await open(remote);
  for (let i = 0; i < 5; i++) {
    s.writeJson(`c/${i}.json`, i);
    const [pushed, pulled] = await Promise.all([s.flush(), s.pull(), s.flush(), s.pull()]);
    assert.equal(typeof pushed.pushed, 'boolean');
    assert.deepEqual(pulled, { settingsChanged: false });
  }
  assert.equal(sh('git', ['--git-dir', remote, 'ls-tree', '--name-only', '-r', 'main']).split('\n').filter((l) => l.startsWith('c/')).length, 5);
});

test('start() flushes on a timer and close() flushes once more', async () => {
  const remote = bareRepo('state', {});
  const s = new StateRepo({ url: remote, dir: tmpDir('st-'), pushSeconds: 1 });
  await s.open();
  s.start();
  s.writeJson('a.json', 1);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.match(log(remote, '--format=%s'), /state: 1 changes/);
  s.writeJson('b.json', 2);
  await s.close();
  assert.match(sh('git', ['--git-dir', remote, 'show', 'main:b.json']), /2/);
});

test('log lines never contain credentials from the repository URL', async (t) => {
  const errors = silenced(t);
  const root = tmpDir('srv-');
  bareRepo('state', { 'pagepolish.toml': 'v1\n' }, { root });
  const server = await gitHttpServer(root);
  const url = `${server.url.replace('http://', 'http://admin:s3cret@')}/state.git`;
  const s = new StateRepo({ url, dir: tmpDir('st-'), pushSeconds: 3600 });
  await s.open();
  await server.close();
  s.writeJson('a.json', 1);
  await s.flush();
  await s.pull();
  assert.ok(errors.mock.calls.length >= 1);
  assert.doesNotMatch(JSON.stringify(errors.mock.calls.map((c) => c.arguments)), /s3cret/);
});

test('a write made while a rebase is running is neither lost nor lets the rebase fail', async () => {
  const remote = bareRepo('state', { 'pagepolish.toml': 'v1\n' });
  const dir = tmpDir('st-');
  const s = await open(remote, dir);
  s.writeJson('c/x.json', { v: 1 });
  adminPush(remote, { 'pagepolish.toml': 'v2\n' }, 'admin edit'); // the pull has to rebase onto this
  // Hold git inside the rebase, after the pull has committed and checked the tree.
  const marker = path.join(tmpDir('hook-'), 'started');
  const hook = path.join(dir, '.git', 'hooks', 'pre-rebase');
  fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nsleep 0.7\n`, { mode: 0o755 });

  const pulling = s.pull();
  for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(fs.existsSync(marker), 'the rebase never started');
  s.writeJson('c/x.json', { v: 2 }); // same file the rebase replays
  s.writeJson('c/y.json', { v: 'new' });
  assert.deepEqual(s.readJson('c/x.json', null), { v: 2 }); // readable at once
  assert.deepEqual(s.list('c'), ['x.json', 'y.json']);

  assert.deepEqual(await pulling, { settingsChanged: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'c/x.json'), 'utf8')), { v: 2 }); // on disk
  assert.deepEqual(s.readJson('c/y.json', null), { v: 'new' });
  assert.equal((await s.flush()).pushed, true);
  assert.deepEqual(JSON.parse(sh('git', ['--git-dir', remote, 'show', 'main:c/x.json'])), { v: 2 });
  assert.deepEqual(JSON.parse(sh('git', ['--git-dir', remote, 'show', 'main:c/y.json'])), { v: 'new' });
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'main:pagepolish.toml']), 'v2\n');
});
