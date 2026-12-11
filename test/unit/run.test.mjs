import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { canRunAs, checkAgentUser, listProcesses, makeAgentRunner, runAgent, sweepUser, TOOL_CALLS_MAX, toolCallLog } from '../../src/agent/run.mjs';
import { tmpDir } from '../helpers.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fake-acp-agent.mjs');

// The fake agent reads its script and log from the env, so those two names are
// what [agent].env lists.
function fake(steps) {
  const dir = tmpDir('fake-agent-');
  const script = path.join(dir, 'script.json');
  const logFile = path.join(dir, 'log.ndjson');
  fs.writeFileSync(script, JSON.stringify(steps));
  process.env.FAKE_ACP_SCRIPT = script;
  process.env.FAKE_ACP_LOG = logFile;
  return {
    agent: { command: [process.execPath, FAKE], env: ['FAKE_ACP_SCRIPT', 'FAKE_ACP_LOG'], timeLimit: 60 },
    events: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

function setup() {
  const base = fs.realpathSync(tmpDir('round-'));
  const workdir = path.join(base, 'work');
  fs.mkdirSync(workdir);
  fs.writeFileSync(path.join(workdir, 'index.html'), '<h1>old</h1>\n');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  return { base, workdir, home, runDir: path.join(base, 'server', 'runs', 'r1') };
}

const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('runAgent: the agent edits with its own tools, client fs and execute are refused, text is collected', async () => {
  const { base, workdir, home, runDir } = setup();
  const { agent, events } = fake([
    { local: ['index.html', '<h1>new</h1>\n'] },
    { write: ['index.html', 'through client fs'] },
    { write: [path.join(base, 'x'), 'outside'] },
    { permission: { kind: 'edit', path: 'index.html' } },
    { permission: { kind: 'execute', path: 'index.html' } },
    { say: '## c1\n' },
    { say: 'done' },
  ]);
  const result = await runAgent({ agent, workdir, prompt: 'Polish it.', sessionId: null, runDir, home, uid: null, gid: null });
  assert.deepEqual(result, { stopReason: 'end_turn', text: '## c1\ndone', sessionId: 'fake-session-1', error: null });
  assert.equal(fs.readFileSync(path.join(workdir, 'index.html'), 'utf8'), '<h1>new</h1>\n');
  assert.equal(fs.existsSync(path.join(base, 'x')), false);

  const log = events();
  assert.deepEqual(log.find((e) => e.event === 'initialize').clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  assert.deepEqual(log.find((e) => e.event === 'session/new'), { event: 'session/new', cwd: workdir, mcpServers: [] });
  assert.equal(log.find((e) => e.event === 'prompt').text, 'Polish it.');
  const writes = log.filter((e) => e.event === 'write');
  assert.equal(writes.length, 2);
  for (const w of writes) assert.equal(w.ok, false);
  const permissions = log.filter((e) => e.event === 'permission');
  assert.deepEqual(permissions.map((p) => [p.kind, p.outcome]), [
    ['edit', { outcome: 'selected', optionId: 'allow' }],
    ['execute', { outcome: 'selected', optionId: 'reject' }],
  ]);
});

test('runAgent tool-less: every permission request is rejected, even inside the workdir', async () => {
  const { workdir, home, runDir } = setup();
  const { agent, events } = fake([
    { permission: { kind: 'read', path: 'index.html' } },
    { permission: { kind: 'think' } },
    { permission: { kind: 'edit', path: 'index.html' } },
    { say: 'ok' },
  ]);
  const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null, tools: 'none' });
  assert.equal(result.error, null);
  assert.equal(result.text, 'ok');
  assert.deepEqual(events().filter((e) => e.event === 'permission').map((p) => p.outcome), [
    { outcome: 'selected', optionId: 'reject' }, { outcome: 'selected', optionId: 'reject' }, { outcome: 'selected', optionId: 'reject' },
  ]);
});

test('runAgent: a permission request naming only an announced tool call is judged by what was announced', async () => {
  const { base, workdir, home, runDir } = setup();
  const { agent, events } = fake([
    // (a) as Vibe does it: the details came in the tool_call update
    { permission: { kind: 'edit', path: path.join(workdir, 'index.html'), announceOnly: true } },
    // (b) announced outside the workdir
    { permission: { kind: 'edit', path: path.join(base, 'outside.html'), announceOnly: true } },
    // (c) never announced, no details
    { permission: { kind: 'edit', path: path.join(workdir, 'index.html'), announceOnly: true, silent: true } },
    // (d) a tool_call_update moves it outside before the request
    { permission: { kind: 'edit', path: path.join(workdir, 'index.html'), announceOnly: true, moveTo: path.join(base, 'outside.html') } },
    // (e) a tool_call_update turns a read into an execute before the request
    { permission: { kind: 'read', path: path.join(workdir, 'index.html'), announceOnly: true, kindTo: 'execute' } },
    // (f) announced in another session: unknown here
    { permission: { kind: 'edit', path: path.join(workdir, 'index.html'), announceOnly: true, announceIn: 'other-session' } },
    // the request's own details still count, and win over the announcement
    { permission: { kind: 'read', path: path.join(workdir, 'index.html'), silent: true } },
    { say: 'ok' },
  ]);
  const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null });
  assert.equal(result.error, null);
  assert.deepEqual(events().filter((e) => e.event === 'permission').map((p) => p.outcome.optionId),
    ['allow', 'reject', 'reject', 'reject', 'reject', 'reject', 'allow']);
});

test('toolCallLog keeps only what the permission policy reads, for a bounded number of calls', () => {
  const log = toolCallLog();
  const big = 'x'.repeat(100000);
  log.note('s', {
    sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'edit', title: big, rawInput: { big }, rawOutput: big, status: 'pending',
    locations: [{ path: '/w/a.html', line: 3, _meta: { big } }],
    content: [{ type: 'diff', path: '/w/a.html', oldText: big, newText: big }, { type: 'content', content: { type: 'text', text: big } }],
  });
  assert.deepEqual(log.complete({ sessionId: 's', toolCall: { toolCallId: 't1' } }).toolCall, {
    toolCallId: 't1', kind: 'edit', locations: [{ path: '/w/a.html' }], content: [{ type: 'diff', path: '/w/a.html' }],
  });
  assert.deepEqual(log.complete({ sessionId: 'other', toolCall: { toolCallId: 't1' } }).toolCall, { toolCallId: 't1' });
  // Too many paths to keep: rejected rather than stored whole.
  log.note('s', { sessionUpdate: 'tool_call', toolCallId: 'huge', kind: 'read', locations: Array.from({ length: 2000 }, (_, i) => ({ path: `/w/${'d'.repeat(40)}/${i}.html` })) });
  assert.deepEqual(log.complete({ sessionId: 's', toolCall: { toolCallId: 'huge' } }).toolCall, { toolCallId: 'huge', kind: 'other' });
  log.note('s', { sessionUpdate: 'tool_call', toolCallId: 'odd', kind: 'read', locations: 'x'.repeat(1000), content: big });
  assert.deepEqual(log.complete({ sessionId: 's', toolCall: { toolCallId: 'odd' } }).toolCall, { toolCallId: 'odd', kind: 'read', locations: false, content: [] });
  for (let i = 0; i < TOOL_CALLS_MAX + 10; i++) log.note('s', { sessionUpdate: 'tool_call', toolCallId: `n${i}`, kind: 'read' });
  assert.equal(log.size, TOOL_CALLS_MAX);
  assert.equal(log.complete({ sessionId: 's', toolCall: { toolCallId: 't1' } }).toolCall.kind, undefined, 'the oldest went first');
  assert.equal(log.complete({ sessionId: 's', toolCall: { toolCallId: `n${TOOL_CALLS_MAX + 9}` } }).toolCall.kind, 'read');
});

test('runAgent: a command given for the run replaces agent.command', async () => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([{ say: 'ok' }]);
  const command = agent.command;
  agent.command = ['/nonexistent/pagepolish-agent'];
  const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null, command });
  assert.equal(result.error, null);
  assert.equal(result.text, 'ok');
});

test('runAgent writes prompt, transcript, stderr and result into a private run dir', async () => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([{ permission: { kind: 'execute', path: 'index.html' } }, { write: ['index.html', 'x'] }, { say: 'ok' }]);
  agent.command = ['/bin/sh', '-c', 'echo agent-noise >&2; exec "$0" "$@"', ...agent.command];
  const result = await runAgent({ agent, workdir, prompt: 'Polish it.', sessionId: null, runDir, home, uid: null, gid: null });
  assert.equal(result.error, null);
  assert.equal(fs.statSync(runDir).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(path.join(runDir, 'prompt.md'), 'utf8'), 'Polish it.');
  assert.match(fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8'), /agent-noise/);

  const transcript = readLines(path.join(runDir, 'transcript.ndjson'));
  const out = transcript.filter((l) => l.dir === 'out').map((l) => l.message);
  const incoming = transcript.filter((l) => l.dir === 'in').map((l) => l.message);
  assert.deepEqual(out.filter((m) => m.method).map((m) => m.method), ['initialize', 'session/new', 'session/prompt']);
  const ask = incoming.find((m) => m.method === 'session/request_permission');
  assert.deepEqual(out.find((m) => m.id === ask.id && !m.method).result, { outcome: { outcome: 'selected', optionId: 'reject' } });
  const fsAsk = incoming.find((m) => m.method === 'fs/write_text_file');
  assert.equal(out.find((m) => m.id === fsAsk.id && !m.method).error.code, -32601);
  assert.ok(incoming.some((m) => m.result?.stopReason === 'end_turn'));
  for (const line of transcript) assert.ok(!Number.isNaN(Date.parse(line.at)));

  const saved = JSON.parse(fs.readFileSync(path.join(runDir, 'result.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['error', 'finishedAt', 'sessionId', 'startedAt', 'stopReason']);
  assert.equal(saved.stopReason, 'end_turn');
  assert.equal(saved.sessionId, 'fake-session-1');
  assert.ok(Date.parse(saved.finishedAt) >= Date.parse(saved.startedAt));
});

test('runAgent loads the earlier session when the agent can', async () => {
  const { workdir, home, runDir } = setup();
  const { agent, events } = fake([{ say: 'again' }]);
  const result = await runAgent({ agent, workdir, prompt: 'Round 2.', sessionId: 'fake-session-7', runDir, home, uid: null, gid: null });
  assert.equal(result.sessionId, 'fake-session-7');
  assert.equal(result.text, 'again');
  const log = events();
  assert.deepEqual(log.find((e) => e.event === 'session/load'), { event: 'session/load', sessionId: 'fake-session-7', cwd: workdir });
  assert.equal(log.some((e) => e.event === 'session/new'), false);
});

test('runAgent cancels at the time limit', async () => {
  const { workdir, home, runDir } = setup();
  const { agent, events } = fake([{ say: 'working' }, { sleep: 10000 }, { say: 'never' }]);
  agent.timeLimit = 1;
  const started = Date.now();
  const result = await runAgent({ agent, workdir, prompt: 'Slow.', sessionId: null, runDir, home, uid: null, gid: null, graceSeconds: 3 });
  assert.ok(Date.now() - started < 4000, 'stopped by the cancel, not the kill');
  assert.equal(result.stopReason, 'cancelled');
  assert.match(result.error, /time limit/);
  assert.equal(result.text, 'working');
  assert.equal(events().filter((e) => e.event === 'cancel').length, 1);
});

test('runAgent kills an agent that ignores the time limit, with its children', async () => {
  const { base, workdir, home, runDir } = setup();
  const pidFile = path.join(base, 'child.pid');
  // Never answers, and leaves a grandchild behind in its process group.
  const script = `const c = require('child_process').spawn('sleep', ['60'], { stdio: 'ignore' });
    require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
    process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`;
  const agent = { command: [process.execPath, '-e', script], env: [], timeLimit: 1 };
  const started = Date.now();
  const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: process.getuid(), gid: process.getgid(), graceSeconds: 1 });
  assert.ok(Date.now() - started < 6000);
  assert.equal(result.stopReason, 'error');
  assert.match(result.error, /time limit/);
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50 && alive(grandchild); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(grandchild), false, 'the whole process group is gone');
});

test('runAgent reports an agent that dies mid-round', async () => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([{ say: 'starting' }, { exit: 3 }]);
  const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null });
  assert.equal(result.stopReason, 'error');
  assert.match(result.error, /exited with code 3/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'result.json'), 'utf8')).stopReason, 'error');
});

test('runAgent with a missing command sets an error and does not throw', async () => {
  const { workdir, home, runDir } = setup();
  const agent = { command: ['/nonexistent/pagepolish-agent'], env: [], timeLimit: 5 };
  const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null });
  assert.equal(result.stopReason, 'error');
  assert.match(result.error, /exited with code 127/);
  assert.match(result.error, /not found|No such file/);
  assert.equal(result.sessionId, null);
});

test('runAgent passes only the listed env', async () => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([{ probe: 'env' }]);
  process.env.PAGEPOLISH_OIDC_CLIENT_SECRET = 'top-secret';
  process.env.PAGEPOLISH_TEST_LISTED = 'listed-value';
  process.env.LANG = 'C.UTF-8';
  agent.env.push('PAGEPOLISH_TEST_LISTED');
  try {
    const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null });
    const env = JSON.parse(result.text.slice('probe env: '.length));
    assert.equal(env.PAGEPOLISH_OIDC_CLIENT_SECRET, undefined);
    assert.doesNotMatch(result.text, /top-secret/);
    assert.equal(env.PAGEPOLISH_TEST_LISTED, 'listed-value');
    assert.equal(env.HOME, home);
    assert.equal(env.LANG, 'C.UTF-8');
    assert.equal(env.PATH, process.env.PATH);
    const allowed = new Set(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'SSL_CERT_FILE', 'PAGEPOLISH_TEST_LISTED', 'FAKE_ACP_SCRIPT', 'FAKE_ACP_LOG',
      'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
      'PWD', 'SHLVL', '_']); // the last three are set by /bin/sh itself
    for (const name of Object.keys(env)) assert.ok(allowed.has(name), `unexpected ${name}`);
  } finally {
    delete process.env.PAGEPOLISH_OIDC_CLIENT_SECRET;
    delete process.env.PAGEPOLISH_TEST_LISTED;
  }
});

test('files the agent creates stay group-writable', async () => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([{ local: ['sub/new.html', 'x'] }]);
  const old = process.umask(0o077);
  try {
    await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null });
  } finally {
    process.umask(old);
  }
  assert.equal(fs.statSync(path.join(workdir, 'sub', 'new.html')).mode & 0o777, 0o660);
  assert.equal(fs.statSync(path.join(workdir, 'sub')).mode & 0o777, 0o770);
});

test('checkAgentUser refuses a missing user and the server\'s own', async () => {
  assert.equal(await checkAgentUser('pagepolish-no-such-user-x'), null);
  assert.equal(await checkAgentUser(''), null);
  assert.equal(await checkAgentUser(os.userInfo().username), null, 'the agent never runs as the server\'s uid');
  assert.equal(await canRunAs({ uid: process.getuid(), gid: process.getgid() }), true);
  assert.equal(await canRunAs({ uid: 0, gid: 0 }), process.getuid() === 0);
});

function runner(t, { ids = null, unsafeSameUser = true, agent, ...more } = {}) {
  const data = tmpDir('data-');
  const logs = [];
  const r = makeAgentRunner({
    ...more,
    settings: () => agent,
    ids,
    unsafeSameUser,
    home: path.join(data, 'work', 'agent-home'),
    workBase: path.join(data, 'work', 'runs'),
    runsDir: path.join(data, 'server', 'runs'),
    log: (m) => logs.push(m),
  });
  return { r, logs, data };
}

test('AgentRunner is not ready without an agent user or the unsafe flag', async (t) => {
  const { r } = runner(t, { unsafeSameUser: false, agent: fake([]).agent });
  assert.equal(r.ready, false);
  assert.equal(r.reason, 'agent user not available');
  await r.exclusive(() => assert.rejects(r.run({ workdir: '/tmp', prompt: 'x', sessionId: null, runName: 'a' }), /agent user not available/));
});

test('AgentRunner: prepare and run only inside an exclusive section', async (t) => {
  const { agent } = fake([{ say: 'ok' }]);
  const { r } = runner(t, { agent });
  const from = tmpDir('site-');
  fs.writeFileSync(path.join(from, 'index.html'), 'old');
  await assert.rejects(r.prepare({ from, files: null }), /inside exclusive/);
  const { dir } = await r.exclusive(() => r.prepare({ from, files: null }));
  await assert.rejects(r.run({ workdir: dir, prompt: 'x', sessionId: null, runName: 'r' }), /inside exclusive/);
  // A task started inside a section cannot run after it has ended.
  let late;
  await r.exclusive(async () => { late = () => r.run({ workdir: dir, prompt: 'x', sessionId: null, runName: 'r' }); });
  await assert.rejects(late(), /inside exclusive/);
  // A section inside a section runs at once instead of waiting for itself.
  assert.equal(await r.exclusive(() => r.exclusive(async () => 'nested')), 'nested');
  await assert.rejects(r.exclusive(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await r.exclusive(async () => 'after a failure'), 'after a failure');
});

test('AgentRunner: one exclusive section at a time; prepare, run, discard; warns when unsafe', async (t) => {
  const { agent, events } = fake([{ say: 'a' }, { sleep: 300 }, { local: ['index.html', 'changed'] }]);
  const { r, logs, data } = runner(t, { agent });
  assert.equal(r.ready, true);
  assert.equal(r.reason, null);
  // The agent's group may pass through to its own workdir but not list the others.
  assert.equal(fs.statSync(path.join(data, 'work', 'runs')).mode & 0o7777, 0o2710);
  assert.equal(fs.statSync(path.join(data, 'work', 'agent-home')).mode & 0o7777, 0o2770);
  assert.equal(fs.statSync(path.join(data, 'server', 'runs')).mode & 0o7777, 0o700);

  const from = tmpDir('site-');
  fs.writeFileSync(path.join(from, 'index.html'), 'old');
  const runs = path.join(data, 'work', 'runs');
  const seen = [];
  // What a review round does: everything from prepare to discard in one section.
  const round = (name) => r.exclusive(async () => {
    const { dir } = await r.prepare({ from, files: name === 'rev1-1' ? null : ['index.html'] });
    assert.equal(fs.statSync(dir).mode & 0o7777, 0o2770);
    assert.equal(path.dirname(dir), runs);
    seen.push(fs.readdirSync(runs).length);
    const result = await r.run({ workdir: dir, prompt: name, sessionId: null, runName: name });
    const edited = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    await r.discard(dir);
    assert.equal(fs.existsSync(dir), false);
    await r.discard(dir);
    return { result, edited };
  });
  const [a, b] = await Promise.all([round('rev1-1'), round('rev2-1')]);
  assert.equal(a.result.error, null);
  assert.equal(b.result.error, null);
  assert.equal(a.edited, 'changed');
  assert.deepEqual(seen, [1, 1], 'no other workdir exists while an agent runs');
  const resultOf = (name) => JSON.parse(fs.readFileSync(path.join(data, 'server', 'runs', name, 'result.json'), 'utf8'));
  assert.ok(Date.parse(resultOf('rev2-1').startedAt) >= Date.parse(resultOf('rev1-1').finishedAt), 'the second waited for the first');
  assert.equal(events().filter((e) => e.event === 'prompt').length, 2);
  assert.equal(logs.filter((m) => /UNSAFE/.test(m)).length, 2, 'a warning on every round');

  await r.exclusive(() => assert.rejects(r.run({ workdir: from, prompt: 'x', sessionId: null, runName: '../escape' }), /run name/));
  await r.discard(from);
  assert.equal(fs.existsSync(from), true, 'only workdirs are removed');
});

test('AgentRunner: a run with a fresh home sees only the server\'s template, never the shared home', async (t) => {
  const { agent } = fake([{ probe: 'env' }, { say: '\n' }, { probe: 'home:.vibe/config.toml' }, { say: '\n' }, { probe: 'home:.vibe/sessions/old.json' }]);
  const template = tmpDir('template-');
  fs.writeFileSync(path.join(template, 'config.toml'), 'active_model = "from-the-template"\n');
  const { r, data } = runner(t, { agent, reviewHomeTemplate: template });
  const shared = path.join(data, 'work', 'agent-home');
  fs.mkdirSync(path.join(shared, '.vibe', 'sessions'), { recursive: true });
  // What an editing agent could leave in the shared home.
  fs.writeFileSync(path.join(shared, '.vibe', 'config.toml'), 'default_approval_policy = "auto-approve"\n');
  fs.writeFileSync(path.join(shared, '.vibe', 'sessions', 'old.json'), 'written by the editor');
  agent.env.push('VIBE_HOME');
  process.env.VIBE_HOME = path.join(shared, '.vibe');
  const runs = path.join(data, 'work', 'runs');
  let during;
  try {
    const result = await r.exclusive(async () => {
      const { dir } = await r.prepare({ from: null, files: [] });
      const out = await r.run({ workdir: dir, prompt: 'x', sessionId: null, runName: 'review-1', freshHome: true });
      await r.discard(dir);
      during = fs.readdirSync(runs);
      return out;
    });
    assert.equal(result.error, null);
    const env = JSON.parse(/^probe env: (.*)$/m.exec(result.text)[1]);
    assert.notEqual(env.HOME, shared);
    assert.equal(path.dirname(env.HOME), runs, 'next to the workdirs');
    assert.equal(env.VIBE_HOME, path.join(env.HOME, '.vibe'), 'VIBE_HOME does not point at the shared home');
    assert.match(result.text, /probe home:\.vibe\/config\.toml: ok active_model = "from-the-template"/);
    assert.doesNotMatch(result.text, /auto-approve/);
    assert.match(result.text, /probe home:\.vibe\/sessions\/old\.json: error ENOENT/);
    assert.deepEqual(during, [], 'the fresh home is gone after the run');
    assert.equal(fs.existsSync(path.join(shared, '.vibe', 'sessions', 'old.json')), true);
  } finally {
    delete process.env.VIBE_HOME;
  }

  // Without freshHome the shared home is used, as editor rounds need it.
  const { agent: plain } = fake([{ probe: 'env' }]);
  const { r: r2, data: data2 } = runner(t, { agent: plain });
  const result = await r2.exclusive(async () => {
    const { dir } = await r2.prepare({ from: null, files: [] });
    return r2.run({ workdir: dir, prompt: 'x', sessionId: null, runName: 'round-1' });
  });
  assert.equal(JSON.parse(result.text.slice('probe env: '.length)).HOME, path.join(data2, 'work', 'agent-home'));
});

test('AgentRunner: a fresh home whose template file is missing fails the run; no agent is started', async (t) => {
  const { agent, events } = fake([{ say: 'ok' }]);
  const { r, data } = runner(t, { agent, reviewHomeTemplate: tmpDir('empty-template-') });
  await r.exclusive(async () => {
    const { dir } = await r.prepare({ from: null, files: [] });
    await assert.rejects(r.run({ workdir: dir, prompt: 'x', sessionId: null, runName: 'review-1', freshHome: true }), /config\.toml/);
    await r.discard(dir);
  });
  assert.deepEqual(events(), []);
  assert.deepEqual(fs.readdirSync(path.join(data, 'work', 'runs')), [], 'the fresh home is removed');
});

test('AgentRunner: by default a fresh home is seeded from the app\'s agents/vibe/config.toml', async (t) => {
  const { agent } = fake([{ probe: 'home:.vibe/config.toml' }]);
  const { r } = runner(t, { agent });
  const result = await r.exclusive(async () => {
    const { dir } = await r.prepare({ from: null, files: [] });
    return r.run({ workdir: dir, prompt: 'x', sessionId: null, runName: 'review-1', freshHome: true });
  });
  assert.equal(result.text, `probe home:.vibe/config.toml: ok ${fs.readFileSync(path.join(path.dirname(FAKE), '..', 'agents', 'vibe', 'config.toml'), 'utf8')}`);
});

test('AgentRunner: discard removes what the agent made read-only (Vibe unpacks plugins so)', async (t) => {
  const { agent } = fake([{ say: 'ok' }]);
  const { r, logs, data } = runner(t, { agent });
  const dir = await r.exclusive(async () => (await r.prepare({ from: null, files: [] })).dir);
  const locked = path.join(dir, '.vibe', 'plugins', 'pkg');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'a.py'), 'x');
  fs.chmodSync(locked, 0o555);
  fs.chmodSync(path.dirname(locked), 0o555);
  await r.discard(dir);
  assert.equal(fs.existsSync(dir), false, logs.join('\n'));
  assert.deepEqual(fs.readdirSync(path.join(data, 'work', 'runs')), []);
});

test('AgentRunner with an agent user does not warn', async (t) => {
  const { agent } = fake([{ say: 'ok' }]);
  const { r, logs } = runner(t, { agent, ids: { uid: process.getuid(), gid: process.getgid() }, unsafeSameUser: false });
  assert.equal(r.ready, true);
  const from = tmpDir('site-');
  fs.writeFileSync(path.join(from, 'index.html'), 'old');
  const result = await r.exclusive(async () => {
    const { dir } = await r.prepare({ from, files: null });
    return r.run({ workdir: dir, prompt: 'x', sessionId: null, runName: 'r' });
  });
  assert.equal(result.text, 'ok');
  assert.deepEqual(logs, []);
});

test('listProcesses finds processes by their real uid in /proc', async () => {
  const mine = await listProcesses(process.getuid());
  assert.ok(mine.includes(process.pid));
  assert.deepEqual(await listProcesses(2 ** 31 - 2), []);
});

test('sweepUser kills every process of the agent uid and checks they are gone', async () => {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('spawn', resolve));
  const gone = new Promise((resolve) => child.once('exit', resolve));
  const lists = [];
  // Only the sleep counts as the agent's, so the test runner survives.
  const list = async (uid) => {
    lists.push(uid);
    return alive(child.pid) && child.exitCode === null && child.signalCode === null ? [child.pid] : [];
  };
  assert.equal(await sweepUser(4242, { list }), null);
  await gone;
  assert.equal(child.signalCode, 'SIGKILL');
  assert.ok(lists.length >= 2 && lists.every((u) => u === 4242), 'listed again after the kill');
});

test('sweepUser reports survivors and a failed scan', async () => {
  const killed = [];
  const stubborn = await sweepUser(4242, { list: async () => [999999], kill: (pid) => killed.push(pid), waitMs: 200 });
  assert.match(stubborn, /still running.*999999/);
  assert.ok(killed.length >= 1 && killed.every((pid) => pid === 999999));
  const broken = await sweepUser(4242, { list: async () => { throw new Error('no /proc'); }, kill: () => {}, waitMs: 200 });
  assert.match(broken, /cannot list.*no \/proc/);
});

test('runAgent sweeps after a round under another uid and fails the round if anything survives', async () => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([{ say: 'ok' }]);
  const swept = [];
  // processes.sweep stands in for sweepUser; separate forces the separate-uid case.
  const run = (sweep) => runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: process.getuid(), gid: process.getgid(), processes: { separate: true, sweep } });
  const clean = await run(async (uid) => { swept.push(uid); return null; });
  assert.deepEqual(swept, [process.getuid()]);
  assert.equal(clean.error, null);
  assert.equal(clean.stopReason, 'end_turn');
  const dirty = await run(async () => 'agent processes still running: 123');
  assert.equal(dirty.stopReason, 'error');
  assert.match(dirty.error, /still running: 123/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'result.json'), 'utf8')).stopReason, 'error');
});

// Whatever breaks on the server's side of a round, nothing of the agent's
// uid survives it: the sweep runs on the way out, and a failed sweep is
// still the round's error.
test('runAgent sweeps under another uid also when the round breaks on the server side', async (t) => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([]);
  let pid = null;
  // The agent's process group, as the real sweep would kill the agent's uid.
  const killAgent = () => {
    if (!pid) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch { /* gone */ }
  };
  t.after(killAgent);
  const crash = (child) => {
    pid = child.pid;
    throw new Error('the client side broke');
  };
  const run = (sweep) => runAgent({
    agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: process.getuid(), gid: process.getgid(),
    processes: { separate: true, sweep, afterSpawn: crash },
  });
  const swept = [];
  await assert.rejects(run(async (uid) => {
    swept.push(uid);
    killAgent();
    return null;
  }), /the client side broke/);
  assert.deepEqual(swept, [process.getuid()]);

  await assert.rejects(run(async () => {
    killAgent();
    return 'agent processes still running after the round: 123';
  }), /the client side broke/);
  const written = JSON.parse(fs.readFileSync(path.join(runDir, 'result.json'), 'utf8'));
  assert.equal(written.stopReason, 'error');
  assert.match(written.error, /still running after the round: 123/);
});

test('runAgent never sweeps as the server\'s own uid', async () => {
  const { workdir, home, runDir } = setup();
  const { agent } = fake([{ say: 'ok' }]);
  let swept = false;
  const sweep = async () => { swept = true; return null; };
  await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null, processes: { sweep } });
  await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: process.getuid(), gid: process.getgid(), processes: { sweep } });
  assert.equal(swept, false);
});

// Changing from one non-root uid to another keeps a process's capabilities,
// and the server's are ambient (image/entrypoint.sh), so they would pass on to
// the agent. Started as another uid, the agent goes through setpriv, which
// drops them and sets no_new_privs. In the image test/sandbox.mjs checks the
// real case; here the uid is the test's own.
test('runAgent started with a uid gives the agent no capabilities and no_new_privs', async () => {
  const { workdir, home, runDir } = setup();
  const { agent, events } = fake([{ probe: 'file:/proc/self/status' }]);
  const result = await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: process.getuid(), gid: process.getgid(), processes: { sweep: async () => null } });
  assert.equal(result.error, null);
  const status = events().find((e) => e.event === 'probe').result;
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  for (const set of ['CapInh', 'CapPrm', 'CapEff', 'CapAmb']) assert.match(status, new RegExp(`^${set}:\\s+0+$`, 'm'));
});

// The server's TMPDIR is its own (in the image <data>/server/tmp); the agent
// gets its home instead.
test('runAgent gives the agent its home as TMPDIR, never the server\'s', async () => {
  const { workdir, home, runDir } = setup();
  const { agent, events } = fake([{ probe: 'env' }]);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = '/nonexistent/server-tmp';
  try {
    await runAgent({ agent, workdir, prompt: 'x', sessionId: null, runDir, home, uid: null, gid: null });
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
  }
  const env = JSON.parse(events().find((e) => e.event === 'probe').result);
  assert.equal(env.TMPDIR, home);
});
