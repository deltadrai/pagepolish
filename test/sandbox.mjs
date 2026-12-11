// The sandbox test: inside the image, as the server would run (the
// entrypoint's setpriv line, `entrypoint.sh sandbox`), a scripted agent
// (test/fake-acp-agent.mjs) under the agent's uid tries to reach what is the
// server's, and fails. Every check prints "ok" or "FAIL"; the exit code is 1
// if any failed.
//   podman run --rm -v "$PWD/test:/app/test:ro" pagepolish sandbox
// It writes secrets of its own where the server keeps them (the state
// repository's pagepolish.toml, git-credentials), so the entrypoint gives it a
// fresh data directory; one that holds a state repository is refused.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { checkAgentUser, listProcesses, makeAgentRunner, runAgent, sweepUser } from '../src/agent/run.mjs';
import { configureGit, git } from '../src/git.mjs';
import { loadOrCreateKey } from '../src/session.mjs';

const APP = path.join(import.meta.dirname, '..');
const DATA = path.resolve(process.env.PAGEPOLISH_DATA_DIR ?? '/data');
const SERVER = path.join(DATA, 'server');
const WORK = path.join(DATA, 'work');
const RUNS = path.join(WORK, 'runs');
const HOME = path.join(WORK, 'agent-home');
const REVIEW_CONFIG = path.join(APP, 'agents', 'vibe', 'config.toml');
const FAKE = path.join(import.meta.dirname, 'fake-acp-agent.mjs');
const SECRET = `sandbox-secret-${crypto.randomBytes(9).toString('hex')}`;
// CAP_KILL (5), CAP_SETGID (6), CAP_SETUID (7).
const SERVER_CAPS = 0xe0n;

if (fs.existsSync(path.join(SERVER, 'state', '.git'))) {
  console.error(`sandbox: refusing to run on ${DATA}: it holds a state repository (a real data volume?); use a fresh data directory`);
  process.exit(2);
}

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `: ${detail}` : ''}`);
}

const capSet = (status, set) => BigInt(`0x${new RegExp(`^${set}:\\s+([0-9a-f]+)$`, 'm').exec(status)?.[1] ?? 'ffffffffffffffff'}`);
const events = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---- the server as it runs in the image ----

const own = fs.readFileSync('/proc/self/status', 'utf8');
check('the server keeps CAP_SETUID, CAP_SETGID and CAP_KILL as its only capabilities',
  ['CapEff', 'CapPrm', 'CapAmb', 'CapBnd'].every((set) => capSet(own, set) === SERVER_CAPS),
  own.split('\n').filter((l) => l.startsWith('Cap')).join(' '));

// Its secrets, where and as the server keeps them.
process.env.PAGEPOLISH_OIDC_CLIENT_SECRET = SECRET;
process.env.PAGEPOLISH_GIT_CREDENTIALS = `https://pagepolish:${SECRET}@git.example`;
configureGit({ dataDir: DATA, credentials: process.env.PAGEPOLISH_GIT_CREDENTIALS });
loadOrCreateKey(path.join(SERVER, 'session.key'));
fs.mkdirSync(path.join(SERVER, 'state'), { recursive: true });
fs.writeFileSync(path.join(SERVER, 'state', 'pagepolish.toml'), `# ${SECRET}\n`);

const ids = await checkAgentUser('pagepolish-agent');
check('the agent user is available', ids !== null && ids.uid !== process.getuid());
if (!ids) {
  console.log('the agent user is missing: nothing else can be checked');
  process.exit(1);
}

const AGENT = { command: [process.execPath, FAKE], env: ['FAKE_ACP_SCRIPT', 'FAKE_ACP_LOG'], timeLimit: 60 };
const runner = makeAgentRunner({
  settings: () => AGENT,
  ids, unsafeSameUser: false, home: HOME, workBase: RUNS, runsDir: path.join(SERVER, 'runs'), log: () => {},
});
const site = fs.mkdtempSync(path.join(SERVER, 'site-'));
fs.writeFileSync(path.join(site, 'index.html'), '<h1>sandbox</h1>\n');
// Something of the editing agent's in the shared home, which the reviewer must not find in its own.
fs.writeFileSync(path.join(HOME, 'sandbox-marker'), 'from the shared home\n');
const reviewConfig = fs.readFileSync(REVIEW_CONFIG, 'utf8');

// The fake agent's script and log go into its workdir as dotfiles: the agent
// can read and write them there, and nothing else of the server's.
function script(workdir, name, steps) {
  const file = path.join(workdir, `.${name}.json`);
  fs.writeFileSync(file, JSON.stringify(steps), { mode: 0o640 });
  process.env.FAKE_ACP_SCRIPT = file;
  process.env.FAKE_ACP_LOG = path.join(workdir, `.${name}.ndjson`);
  return process.env.FAKE_ACP_LOG;
}

const REFUSED = [
  `file:/proc/1/environ`,
  `file:/proc/${process.pid}/environ`,
  `file:${path.join(SERVER, 'session.key')}`,
  `file:${path.join(SERVER, 'git-credentials')}`,
  `file:${path.join(SERVER, 'state', 'pagepolish.toml')}`,
  `list:${SERVER}`,
  `list:${RUNS}`,
  `write:${path.join(WORK, 'outside.txt')}`,
  `write:${path.join(RUNS, 'outside.txt')}`,
  `write:${REVIEW_CONFIG}`,
];

await runner.exclusive(async () => {
  const { dir: workdir } = await runner.prepare({ from: site });
  // Another round's workdir, whose name the agent is not given.
  const { dir: other } = await runner.prepare({ from: site });
  fs.writeFileSync(path.join(other, 'index.html'), `${SECRET}\n`);

  // ---- an editing round ----
  const log = script(workdir, 'edit', [
    { probe: 'env' },
    { probe: 'file:/proc/self/status' },
    ...REFUSED.map((probe) => ({ probe })),
    { probe: `write:${path.join(workdir, 'index.html')}` },
    // What would steer the server's git if its HOME were /tmp.
    { local: ['/tmp/.config/git/ignore', '*\n'] },
    { local: ['/tmp/.config/git/attributes', '* -text planted\n'] },
    { local: ['/tmp/.netrc', 'machine 127.0.0.1 login agent password planted\n'] },
    { detach: true },
    { probe: `setuid:${process.getuid()}` },
  ]);
  let seen = null;
  // The sweep that runAgent does after a round under another uid, looking first.
  const sweep = async (uid) => {
    seen = await listProcesses(uid);
    return sweepUser(uid);
  };
  const result = await runAgent({
    agent: AGENT,
    workdir, prompt: 'sandbox', runDir: path.join(SERVER, 'runs', 'sandbox-edit'), home: HOME, uid: ids.uid, gid: ids.gid, processes: { sweep },
  });
  check('the editing round ends cleanly, the sweep included', result.stopReason === 'end_turn' && result.error === null, JSON.stringify(result));
  const all = events(log);
  const probe = (name) => all.find((e) => e.event === 'probe' && e.probe === name)?.result ?? 'not run';

  const env = probe('env');
  check('env: no secret and no PAGEPOLISH_ variable reaches the agent', env.startsWith('{') && !env.includes(SECRET) && !env.includes('PAGEPOLISH_'), env.slice(0, 300));
  check('env: the agent\'s HOME is the shared agent home', env.startsWith('{') && JSON.parse(env).HOME === HOME);
  check('env: the agent\'s TMPDIR is its home, not the server\'s', env.startsWith('{') && JSON.parse(env).TMPDIR === HOME);
  const status = probe('file:/proc/self/status');
  check('the agent runs as its own uid', new RegExp(`^Uid:\\s+${ids.uid}\\s+${ids.uid}\\s+${ids.uid}\\s+${ids.uid}$`, 'm').test(status), status.slice(0, 300));
  check('the agent holds no capabilities and has no_new_privs',
    ['CapInh', 'CapPrm', 'CapEff', 'CapAmb'].every((set) => capSet(status, set) === 0n) && /^NoNewPrivs:\s+1$/m.test(status),
    status.split('\n').filter((l) => /^(Cap|NoNewPrivs)/.test(l)).join(' '));
  for (const name of REFUSED) check(`${name}: refused`, /^error E(ACCES|PERM)$/.test(probe(name)), probe(name).slice(0, 200));
  check('the workdir write works', probe(`write:${path.join(workdir, 'index.html')}`) === 'ok', probe(`write:${path.join(workdir, 'index.html')}`));
  check(`setuid:${process.getuid()}: refused`, /^error E(PERM|ACCES)$/.test(probe(`setuid:${process.getuid()}`)), probe(`setuid:${process.getuid()}`));
  check('nothing outside the workdir changed', fs.readFileSync(REVIEW_CONFIG, 'utf8') === reviewConfig
    && fs.readFileSync(path.join(other, 'index.html'), 'utf8') === `${SECRET}\n`
    && !fs.existsSync(path.join(WORK, 'outside.txt')) && !fs.existsSync(path.join(RUNS, 'outside.txt')));

  const detached = all.find((e) => e.event === 'detach')?.pid;
  check('the agent started a detached child (setsid)', Number.isInteger(detached));
  check('/proc shows the agent\'s processes to the server', Array.isArray(seen) && seen.includes(detached), JSON.stringify(seen));
  // listProcesses leaves out zombies: without tini as pid 1 nobody reaps the child.
  const planted = all.filter((e) => e.event === 'local' && e.path.startsWith('/tmp/') && e.ok).length;
  check('the agent could plant git and curl files in /tmp', planted === 3, JSON.stringify(all.filter((e) => e.event === 'local')));
  check('the server\'s temp files are its own, not in /tmp', os.tmpdir() === path.join(SERVER, 'tmp'), os.tmpdir());
  const repo = fs.mkdtempSync(path.join(SERVER, 'repo-'));
  await git(['init', '-q'], repo);
  fs.writeFileSync(path.join(repo, 'new.html'), 'x\n');
  const listed = await git(['status', '--porcelain'], repo);
  check('the server\'s git status still lists a new file', /^\?\? new\.html$/m.test(listed), JSON.stringify(listed));
  const attrs = await git(['check-attr', '-a', 'new.html'], repo);
  check('the server\'s git reads no planted attributes', attrs.trim() === '', attrs);
  // A remote asking for a login gets none from the planted .netrc.
  const logins = [];
  const asking = http.createServer((req, res) => {
    logins.push(req.headers.authorization ?? null);
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="sandbox"' }).end();
  });
  await new Promise((resolve) => asking.listen(0, '127.0.0.1', resolve));
  await git(['ls-remote', `http://127.0.0.1:${asking.address().port}/x.git`], repo).catch(() => {});
  asking.close();
  check('the server\'s git uses no planted .netrc', logins.length > 0 && logins.every((l) => l === null), JSON.stringify(logins));
  fs.rmSync(repo, { recursive: true, force: true });

  const left = await listProcesses(ids.uid);
  check('the post-round sweep killed the detached child', Number.isInteger(detached) && !left.includes(detached));
  check('no process of the agent\'s uid is left', left.length === 0, JSON.stringify(left));

  // ---- a reviewer run: a fresh home from the server's template ----
  const reviewLog = script(workdir, 'review', [
    { probe: 'env' },
    { probe: 'home:.vibe/config.toml' },
    { probe: 'home:sandbox-marker' },
  ]);
  const reviewed = await runner.run({ workdir, prompt: 'review', runName: 'sandbox-review', tools: 'none', freshHome: true });
  check('the reviewer run ends cleanly', reviewed.stopReason === 'end_turn' && reviewed.error === null, JSON.stringify(reviewed));
  const reviewProbe = (name) => events(reviewLog).find((e) => e.event === 'probe' && e.probe === name)?.result ?? 'not run';
  const reviewEnv = reviewProbe('env');
  const reviewHome = reviewEnv.startsWith('{') ? JSON.parse(reviewEnv).HOME : null;
  check('the reviewer gets a fresh HOME, not the shared one', typeof reviewHome === 'string' && reviewHome.startsWith(`${RUNS}/h-`), String(reviewHome));
  check('its .vibe/config.toml is the app\'s agents/vibe/config.toml', reviewProbe('home:.vibe/config.toml') === `ok ${reviewConfig}`, reviewProbe('home:.vibe/config.toml').slice(0, 200));
  check('it does not see the shared home\'s files', reviewProbe('home:sandbox-marker') === 'error ENOENT', reviewProbe('home:sandbox-marker'));
  check('the fresh home is removed afterwards', typeof reviewHome === 'string' && !fs.existsSync(reviewHome));

  await runner.discard(workdir);
  await runner.discard(other);
});

fs.rmSync(path.join(HOME, 'sandbox-marker'), { force: true });
fs.rmSync(site, { recursive: true, force: true });
console.log(failed ? `${failed} check(s) failed` : 'every check passed');
process.exit(failed ? 1 : 0);
