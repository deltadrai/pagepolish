// One agent round: spawn the ACP agent in its workdir (as its own uid), give
// it the prompt, collect its answer, stop it at the time limit. And the
// AgentRunner the review loop and folder edits use: one round at a time per
// installation (spec 6.7).
//
// The agent is started through `/bin/sh -c 'umask 0007 && exec …'` so what it
// creates stays group-writable for the server, in its own process group so a
// stop reaches whatever it started. The server signals it directly (in the
// image it keeps CAP_KILL next to CAP_SETUID/CAP_SETGID). Those are ambient
// capabilities, and a change from one non-root uid to another keeps them, so
// an agent started as another uid goes through setpriv first: it drops them
// and sets no_new_privs, which no setuid binary undoes. So does everything
// else the server starts as that uid (canRunAs, the discard's chmod). A
// process can leave the group (setsid), so after a round under the agent's
// own uid every process of that uid is killed, and the round fails unless
// they are gone: nothing of the agent may still run while its workdir is
// compared and used.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { Writable } from 'node:stream';
import { prepareWorkdir, readRegular } from '../workdir.mjs';
import { AcpConnection, methodNotFound, RpcError } from './acp.mjs';
import { decidePermission, rejectPermission } from './policy.mjs';

// Passed through when set, besides HOME and the names in [agent].env.
const PASSED_ENV = [
  'PATH', 'LANG', 'LC_ALL', 'SSL_CERT_FILE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
];
// Prepended to every command the server starts as another uid.
const DROP_PRIVILEGES = ['/usr/bin/setpriv', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', '--'];
const dropping = (argv) => [...DROP_PRIVILEGES, ...argv];
const STDERR_MAX = 1024 * 1024;
const TRANSCRIPT_MAX = 64 * 1024 * 1024;
const TRANSCRIPT_LINE_MAX = 1024 * 1024;
const TEXT_MAX = 1024 * 1024;
const RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const TOOL_CALLS_MAX = 2000;
const TOOL_CALL_SIZE_MAX = 64 * 1024;

// The parts of a tool call the permission policy reads (policy.mjs): kind,
// the locations' paths, and the paths of diff content. Nothing else is kept:
// an agent's updates carry diffs and tool output of any size. What the
// policy would reject anyway (locations that are no list) stays rejectable.
function essentials(call) {
  const out = {};
  if (typeof call?.toolCallId === 'string') out.toolCallId = call.toolCallId;
  if (call?.kind !== null && call?.kind !== undefined) out.kind = call.kind;
  if (call?.locations !== null && call?.locations !== undefined) {
    out.locations = Array.isArray(call.locations) ? call.locations.map((l) => ({ path: l?.path })) : false;
  }
  if (call?.content !== null && call?.content !== undefined) {
    out.content = Array.isArray(call.content) ? call.content.filter((c) => c?.type === 'diff').map((c) => ({ type: 'diff', path: c.path })) : [];
  }
  return out;
}

// A tool call too large to keep becomes one the policy rejects.
const bounded = (call) => (JSON.stringify(call).length > TOOL_CALL_SIZE_MAX ? { toolCallId: call.toolCallId, kind: 'other' } : call);

// The tool calls an agent announced (session/update tool_call and
// tool_call_update), per session and id, so a permission request that names
// only the id (as Vibe's does) is judged by what the agent said it would do.
// Later fields replace earlier ones (an ACP ToolCallUpdate leaves out or
// nulls what did not change), and the request's own fields come last. An id
// never announced in this session keeps only the request's own fields, so
// without a kind it is rejected. The oldest calls are forgotten first.
export function toolCallLog() {
  const calls = new Map();
  return {
    get size() {
      return calls.size;
    },
    note(sessionId, update) {
      if (update?.sessionUpdate !== 'tool_call' && update?.sessionUpdate !== 'tool_call_update') return;
      if (typeof update.toolCallId !== 'string') return;
      const key = `${sessionId}\n${update.toolCallId}`;
      const known = calls.get(key);
      calls.delete(key);
      calls.set(key, bounded({ ...known, ...essentials(update) }));
      if (calls.size > TOOL_CALLS_MAX) calls.delete(calls.keys().next().value);
    },
    complete(params) {
      const asked = params?.toolCall;
      if (!asked || typeof asked !== 'object') return params;
      const known = typeof asked.toolCallId === 'string' ? calls.get(`${params.sessionId}\n${asked.toolCallId}`) : undefined;
      return { ...params, toolCall: { ...known, ...essentials(asked) } };
    },
  };
}

const within = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  promise.then(() => {
    clearTimeout(timer);
    resolve();
  });
});

function agentEnv(names, home, overrides) {
  const env = {};
  for (const name of [...PASSED_ENV, ...names]) if (process.env[name] !== undefined) env[name] = process.env[name];
  env.HOME = home;
  // Its own: the server's TMPDIR (in the image <data>/server/tmp) is not for it.
  env.TMPDIR = home;
  return { ...env, ...overrides };
}

// A file that takes whole writes up to `max` bytes, then `note` once.
function cappedFile(file, max, note) {
  const stream = fs.createWriteStream(file);
  stream.on('error', () => {}); // a full disk must not end the round
  let size = 0;
  let full = false;
  return {
    write(data) {
      if (full) return;
      const length = Buffer.byteLength(data);
      if (size + length > max) {
        full = true;
        stream.write(note);
        return;
      }
      size += length;
      stream.write(data);
    },
    end: () => new Promise((resolve) => {
      if (stream.closed) return resolve();
      stream.once('close', resolve);
      stream.end();
    }),
  };
}

// Calls onLine for each line of a byte stream; a line is kept up to `max`.
function lineSplitter(onLine, max) {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  return (chunk) => {
    let text = decoder.write(chunk);
    for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n')) {
      onLine((partial + text.slice(0, nl)).slice(0, max));
      partial = '';
      text = text.slice(nl + 1);
    }
    partial = (partial + text).slice(0, max);
  };
}

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch { /* already gone */ }
}

// The pids whose real uid is `uid`, from /proc (zombies left out: they run
// nothing and wait for their parent).
export async function listProcesses(uid) {
  const out = [];
  for (const name of await fs.promises.readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let status;
    try {
      status = await fs.promises.readFile(`/proc/${name}/status`, 'utf8');
    } catch {
      continue; // gone meanwhile
    }
    const real = /^Uid:\s+(\d+)/m.exec(status)?.[1];
    const state = /^State:\s+(\S)/m.exec(status)?.[1];
    if (Number(real) === uid && state !== 'Z' && state !== 'X') out.push(Number(name));
  }
  return out;
}

const killPid = (pid) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch { /* gone, or not ours to kill: the re-check tells */ }
};

// Kills every process of `uid` and checks again until none is left or
// `waitMs` has passed. null when they are gone, else what is wrong.
export async function sweepUser(uid, { list = listProcesses, kill = killPid, waitMs = 2000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let pids;
    try {
      pids = await list(uid);
    } catch (err) {
      return `cannot list the agent's processes: ${err.message}`;
    }
    if (!pids.length) return null;
    if (Date.now() >= deadline) return `agent processes still running after the round: ${pids.slice(0, 20).join(', ')}`;
    for (const pid of pids) kill(pid);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Runs one prompt turn of `command` (default `agent.command`) in `workdir`.
// Never throws for the agent's failures: they come back as `error` with
// stopReason "error". `tools`: 'policy' lets the permission policy decide,
// 'none' rejects every tool call. `processes` is for tests: { separate, sweep }
// override whether the round counts as run under another uid and the sweep
// that follows it; afterSpawn(child) is called once the agent started.
export async function runAgent({ agent, workdir, prompt, sessionId = null, runDir, home, uid = null, gid = null, graceSeconds = 30, tools = 'policy', command = agent.command, processes = {}, envOverrides = {} }) {
  if (tools !== 'policy' && tools !== 'none') throw new Error(`unknown tools mode: ${JSON.stringify(tools)}`);
  const { separate = uid !== null && uid !== process.getuid(), sweep = sweepUser, afterSpawn = () => {} } = processes;
  const startedAt = new Date().toISOString();
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);
  fs.writeFileSync(path.join(runDir, 'prompt.md'), prompt);
  const transcript = cappedFile(path.join(runDir, 'transcript.ndjson'), TRANSCRIPT_MAX, '{"truncated":true}\n');
  const stderrLog = cappedFile(path.join(runDir, 'stderr.log'), STDERR_MAX, '\n[stderr truncated]\n');
  const result = { stopReason: 'error', text: '', sessionId, error: null };
  let started = false;
  try {
    await converse();
  } finally {
    // Also when the round broke on this side: nothing of the agent may survive it.
    if (started && separate) {
      let problem;
      try {
        problem = await sweep(uid);
      } catch (err) {
        problem = `cannot sweep the agent's processes: ${err.message}`;
      }
      if (problem) {
        result.stopReason = 'error';
        result.error = result.error ? `${result.error}; ${problem}` : problem;
      }
    }
    await Promise.all([transcript.end(), stderrLog.end()]);
    const { stopReason, error } = result;
    fs.writeFileSync(path.join(runDir, 'result.json'), `${JSON.stringify({ stopReason, sessionId: result.sessionId, error, startedAt, finishedAt: new Date().toISOString() }, null, 2)}\n`);
  }
  return result;

  async function converse() {
    const at = () => new Date().toISOString();
    const record = (dir, raw) => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        message = { unparsed: line.slice(0, 1000) };
      }
      transcript.write(`${JSON.stringify({ at: at(), dir, message })}\n`);
    };
    const note = (text) => transcript.write(`${JSON.stringify({ at: at(), note: text })}\n`);

    let child;
    try {
      const argv = ['/bin/sh', '-c', 'umask 0007 && exec "$0" "$@"', ...command];
      const [file, ...args] = uid !== null ? dropping(argv) : argv;
      child = spawn(file, args, {
        cwd: workdir,
        env: agentEnv(agent.env, home, envOverrides),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        ...(uid !== null && { uid }),
        ...(gid !== null && { gid }),
      });
    } catch (err) {
      result.error = `cannot start the polisher: ${err.message}`;
      return;
    }
    started = true;
    afterSpawn(child);

    let exit = null;
    let fail;
    const failed = new Promise((_, reject) => { fail = reject; });
    failed.catch(() => {});
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        exit = { code, signal };
        resolve();
        // Its stdout normally ends with it; a child it left behind may hold
        // the pipe open, which must not keep the round waiting.
        setTimeout(() => fail(new Error('the agent exited')), 1000).unref();
      });
      child.once('error', (err) => {
        fail(err);
        if (child.pid === undefined) resolve();
      });
    });

    let stderrTail = '';
    child.stderr.on('data', (chunk) => {
      stderrLog.write(chunk);
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
    });
    child.stdout.on('data', lineSplitter((line) => record('in', line), TRANSCRIPT_LINE_MAX));
    const toAgent = new Writable({
      write(chunk, _encoding, done) {
        record('out', String(chunk).replace(/\n$/, ''));
        child.stdin.write(chunk);
        done();
      },
      final(done) {
        child.stdin.end();
        done();
      },
    });
    child.stdin.on('error', (err) => toAgent.destroy(err));

    let current = null;
    let collecting = false;
    const toolCalls = toolCallLog();
    const conn = new AcpConnection(child.stdout, toAgent, {
      log: note,
      onRequest: async (method, params) => {
        if (method === 'session/request_permission') {
          return tools === 'none' ? rejectPermission(params) : decidePermission(toolCalls.complete(params), workdir);
        }
        throw methodNotFound(method);
      },
      onNotification: (method, params) => {
        if (method !== 'session/update') return;
        if (typeof params?.sessionId === 'string') toolCalls.note(params.sessionId, params.update);
        if (!collecting || params?.sessionId !== current) return;
        const { update } = params;
        if (update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' || typeof update.content.text !== 'string') return;
        if (result.text.length < TEXT_MAX) result.text = (result.text + update.content.text).slice(0, TEXT_MAX);
      },
    });
    conn.closed.then((err) => { if (err) fail(err); });

    const grace = graceSeconds * 1000;
    let timedOut = false;
    let killedForTime = false;
    let hardKill = null;
    const limit = setTimeout(() => {
      timedOut = true;
      note(`time limit of ${agent.timeLimit} s reached: cancelling`);
      if (current) conn.notify('session/cancel', { sessionId: current });
      hardKill = setTimeout(() => {
        killedForTime = true;
        fail(new Error(`time limit of ${agent.timeLimit} s reached; the agent did not stop within ${graceSeconds} s of the cancel`));
      }, grace);
    }, agent.timeLimit * 1000);

    async function talk() {
      const init = await conn.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      if (sessionId && init?.agentCapabilities?.loadSession === true) {
        try {
          await conn.request('session/load', { sessionId, cwd: workdir, mcpServers: [] });
          current = sessionId;
        } catch (err) {
          if (!(err instanceof RpcError)) throw err;
          note(`session/load failed (${err.message}): starting a new session`);
        }
      }
      if (!current) {
        const created = await conn.request('session/new', { cwd: workdir, mcpServers: [] });
        if (typeof created?.sessionId !== 'string' || !created.sessionId) throw new Error('session/new returned no sessionId');
        current = created.sessionId;
      }
      result.sessionId = current;
      // Replayed history (session/load) is not part of this round's answer.
      collecting = true;
      const done = await conn.request('session/prompt', { sessionId: current, prompt: [{ type: 'text', text: prompt }] });
      if (typeof done?.stopReason !== 'string') throw new Error('session/prompt returned no stopReason');
      return done.stopReason;
    }

    const stop = async ({ settle, term }) => {
      conn.close();
      if (settle) await within(exited, settle);
      if (child.pid !== undefined) {
        if (!exit && term) {
          signalGroup(child.pid, 'SIGTERM');
          await within(exited, grace);
        }
        // Whatever is left in the group, the leader included if it held on.
        signalGroup(child.pid, 'SIGKILL');
        await within(exited, 2000);
      }
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
    };

    try {
      result.stopReason = await Promise.race([talk(), failed]);
      if (timedOut) result.error = `time limit of ${agent.timeLimit} s reached`;
      clearTimeout(limit);
      clearTimeout(hardKill);
      await stop({ settle: Math.min(grace, 5000), term: true });
    } catch (err) {
      clearTimeout(limit);
      clearTimeout(hardKill);
      // A broken connection usually means the agent died: say how.
      if (!killedForTime && !(err instanceof RpcError)) await within(exited, 1000);
      result.stopReason = 'error';
      result.error = exit && !killedForTime ? exitMessage(exit, stderrTail) : err.message;
      await stop({ settle: 0, term: !killedForTime });
    }
  }
}

function exitMessage({ code, signal }, stderrTail) {
  const how = code !== null ? `code ${code}` : `signal ${signal}`;
  const last = stderrTail.split('\n').map((l) => l.trim()).filter(Boolean).pop();
  return `the polisher exited with ${how} before the round finished${last ? `: ${last.slice(0, 300)}` : ''}`;
}

const output = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 5000 }, (err, stdout) => resolve(err ? null : stdout.trim()));
});

// Whether a process can be started as `uid`/`gid`, the way the agent is (the
// server needs CAP_SETUID and CAP_SETGID for it, and /usr/bin/setpriv).
export function canRunAs({ uid, gid }) {
  return new Promise((resolve) => {
    let child;
    try {
      const [file, ...args] = dropping(['true']);
      child = spawn(file, args, { uid, gid, cwd: '/', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: 'ignore' });
    } catch {
      return resolve(false);
    }
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

// The agent user's ids, if it exists, is neither root nor the server's own
// user, and a process can be started as it. Otherwise null.
export async function checkAgentUser(name) {
  if (typeof name !== 'string' || !name || name.startsWith('-')) return null;
  const [u, g] = await Promise.all([output('id', ['-u', name]), output('id', ['-g', name])]);
  if (!/^\d+$/.test(u ?? '') || !/^\d+$/.test(g ?? '')) return null;
  const ids = { uid: Number(u), gid: Number(g) };
  if (ids.uid === 0 || ids.uid === process.getuid()) return null;
  return (await canRunAs(ids)) ? ids : null;
}

function ensureDir(dir, mode) {
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, mode);
}

// A fresh home (the reviewer's) is seeded from a template the server owns,
// never from the shared agent home, which the editing agent can write: by
// default the app's own agents/vibe/, its config.toml as .vibe/config.toml.
const REVIEW_HOME_TEMPLATE = path.join(import.meta.dirname, '..', '..', 'agents', 'vibe');
const REVIEW_HOME_SEED = [['config.toml', '.vibe/config.toml']];

// Copies the regular file `from` to `rel` below `to`, the directories on the
// way group-shared like a workdir's. Throws when there is no such file: a
// reviewer on the agent's defaults could approve its own tool calls.
async function seedFile(from, to, rel) {
  const data = await readRegular(from);
  const segments = rel.split('/');
  for (let i = 1; i < segments.length; i++) {
    const dir = path.join(to, ...segments.slice(0, i));
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.chmod(dir, 0o2770);
  }
  const target = path.join(to, ...segments);
  await fs.promises.writeFile(target, data, { flag: 'wx', mode: 0o660 });
  await fs.promises.chmod(target, 0o660);
}

export function makeAgentRunner({
  settings, ids, unsafeSameUser, home, workBase, runsDir,
  reviewHomeTemplate = REVIEW_HOME_TEMPLATE, reviewHomeSeed = REVIEW_HOME_SEED, log = (m) => console.error(`[pagepolish] ${m}`),
}) {
  const ready = Boolean(ids) || Boolean(unsafeSameUser);
  // The agent's group may pass through to the workdir it is given (2770, an
  // unguessable name) but not list the others.
  ensureDir(workBase, 0o2710);
  try {
    fs.chmodSync(workBase, 0o2710);
  } catch (err) {
    log(`cannot set the mode of ${workBase}: ${err.message}`);
  }
  ensureDir(home, 0o2770);
  ensureDir(runsDir, 0o700);
  // One exclusive section at a time per installation: a caller prepares,
  // runs, compares, applies and discards inside one, so no other workdir
  // exists while an agent runs (the agent's home records each round's cwd).
  const section = new AsyncLocalStorage();
  let queue = Promise.resolve();
  const outside = (what) => (section.getStore()?.open ? null : Promise.reject(new Error(`${what} must be called inside exclusive()`)));
  // chmod -R u+rwX on `dir`, run as the agent's user when it has one. Its
  // complaints about entries it does not own (the server's) do not matter:
  // the removal that follows tells.
  const unlock = (dir) => new Promise((resolve) => {
    const argv = ['chmod', '-R', 'u+rwX', '--', dir];
    const [file, ...args] = ids ? dropping(argv) : argv;
    execFile(file, args, {
      timeout: 30000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, cwd: '/', ...(ids && { uid: ids.uid, gid: ids.gid }),
    }, () => resolve());
  });
  const runner = {
    ready,
    reason: ready ? null : 'agent user not available',
    exclusive(fn) {
      if (section.getStore()?.open) return Promise.resolve().then(fn); // already inside
      const job = queue.then(async () => {
        const token = { open: true };
        try {
          return await section.run(token, fn);
        } finally {
          token.open = false;
        }
      });
      queue = job.catch(() => {});
      return job;
    },
    prepare({ from, files, name = null }) {
      return outside('prepare') ?? prepareWorkdir({ base: workBase, from, files, name });
    },
    // `command` and `timeLimit` replace [agent]'s for this run (the
    // reviewer's). `freshHome` runs it with a new home seeded only from the
    // server's template and removed afterwards, so nothing an earlier round
    // left in the shared home can steer it (the reviewer); a template file
    // that is missing fails the run before the agent starts. Editor rounds
    // keep the shared home, where their sessions live.
    async run({ workdir, prompt, sessionId = null, runName, tools = 'policy', command = null, timeLimit = null, freshHome = false }) {
      const refused = outside('run');
      if (refused) return refused;
      if (!ready) throw new Error('agent user not available');
      if (typeof runName !== 'string' || !RUN_NAME.test(runName)) throw new Error(`invalid run name: ${JSON.stringify(runName)}`);
      if (!ids) log('UNSAFE: the agent runs as the server\'s own user (PAGEPOLISH_UNSAFE_SAME_USER); it can read the server\'s files and secrets');
      const agent = { ...settings(), ...(command && { command }), ...(timeLimit && { timeLimit }) };
      const options = { agent, workdir, prompt, sessionId, runDir: path.join(runsDir, runName), home, uid: ids?.uid ?? null, gid: ids?.gid ?? null, tools };
      if (!freshHome) return runAgent(options);
      const own = await fs.promises.mkdtemp(path.join(workBase, 'h-'));
      try {
        await fs.promises.chmod(own, 0o2770);
        for (const [source, target] of reviewHomeSeed) await seedFile(path.join(reviewHomeTemplate, source), own, target);
        // A VIBE_HOME passed through [agent].env would lead back to the shared home.
        const envOverrides = agent.env.includes('VIBE_HOME') ? { VIBE_HOME: path.join(own, '.vibe') } : {};
        return await runAgent({ ...options, home: own, envOverrides });
      } finally {
        await runner.discard(own);
      }
    },
    // Best-effort removal of a workdir (or fresh home) made here; never
    // throws. What the agent made read-only (Vibe unpacks its plugins so) is
    // made writable first, as the agent's user, who owns it.
    async discard(dir) {
      const rel = path.relative(path.resolve(workBase), path.resolve(String(dir)));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
      const remove = () => fs.promises.rm(dir, { recursive: true, force: true });
      try {
        await remove();
      } catch (err) {
        if (err.code !== 'EACCES' && err.code !== 'EPERM') return log(`cannot remove the workdir ${dir}: ${err.message}`);
        await unlock(dir);
        try {
          await remove();
        } catch (again) {
          log(`cannot remove the workdir ${dir}: ${again.message}`);
        }
      }
    },
  };
  return runner;
}
