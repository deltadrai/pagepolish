// Git operations per site: the clone of the default branch (what is
// published), review worktrees, and publishing a review. Each site has one
// lock, so a sync, a worktree add and a publish never interleave.
//
// Every git process runs with a controlled environment: no prompts, no system
// or user git config (so nothing of the host's credentials leaks in), no
// user-level ignore or attributes file, a HOME and TMPDIR of the server's own
// (the agent can write /tmp, and git still reads $HOME/.config/git/* and
// libcurl $HOME/.netrc), the configured author as identity, and, once
// configureGit() ran, a credential helper that reads only the credentials
// file written from the environment.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const state = {
  author: { name: 'pagepolish', email: 'pagepolish@localhost' },
  credentialsFile: null,
  home: null,
  tmp: null,
};

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

// Before configureGit() names them (tests): a fresh private directory.
function gitHome() {
  state.home ??= fs.mkdtempSync(path.join(os.tmpdir(), 'pagepolish-git-home-'));
  return state.home;
}

// Variables that would redirect git to another repository (e.g. when the
// tests run inside a git hook).
const REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_PREFIX', 'GIT_COMMON_DIR'];

const shellQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

// Writes <dataDir>/server/git-credentials (one https://user:token@host URL per
// line, the format of git's "store" helper) and makes every later git() call
// use it, with <dataDir>/server/git-home as HOME and <dataDir>/server/tmp as
// TMPDIR (both 0700). `credentials` is the space-separated list from the
// environment.
export function configureGit({ dataDir, credentials = '', author } = {}) {
  if (author) state.author = { name: author.name, email: author.email };
  if (dataDir === undefined) return;
  const dir = path.join(path.resolve(dataDir), 'server');
  fs.mkdirSync(dir, { recursive: true });
  state.home = privateDir(path.join(dir, 'git-home'));
  state.tmp = privateDir(path.join(dir, 'tmp'));
  const file = path.join(dir, 'git-credentials');
  const urls = credentials.split(/\s+/).filter(Boolean);
  fs.writeFileSync(file, urls.map((u) => `${u}\n`).join(''), { mode: 0o600 });
  fs.chmodSync(file, 0o600); // writeFile keeps the mode of an existing file
  state.credentialsFile = file;
}

function gitEnv() {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: gitHome(),
    GIT_AUTHOR_NAME: state.author.name,
    GIT_AUTHOR_EMAIL: state.author.email,
    GIT_COMMITTER_NAME: state.author.name,
    GIT_COMMITTER_EMAIL: state.author.email,
  };
  if (state.tmp) env.TMPDIR = state.tmp;
  for (const name of REPO_VARS) delete env[name];
  delete env.XDG_CONFIG_HOME;
  const config = [['core.excludesFile', '/dev/null'], ['core.attributesFile', '/dev/null']];
  if (state.credentialsFile) {
    // The empty first value resets any helper list inherited from elsewhere.
    // Get only: on a 401 git sends "reject" and the stock store helper would
    // erase the line, leaving every later call without credentials.
    config.push(['credential.helper', ''], ['credential.helper',
      `!f() { test "$1" = get && git credential-store --file=${shellQuote(state.credentialsFile)} get; }; f`]);
  }
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

// URLs may carry credentials (https://user:token@host); they must not reach logs.
export function redact(text) {
  return String(text).replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi, '$1***@');
}

export function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, env: gitEnv(), timeout: 300_000 }, (error, stdout, stderr) => {
      if (error) {
        error.message = redact(`git ${args.join(' ')} failed: ${(stderr || error.message).trim()}`);
        reject(error);
      } else resolve(stdout);
    });
  });
}

export function withLock(site, fn) {
  const run = (site.chain || Promise.resolve()).then(fn, fn);
  site.chain = run.catch(() => {});
  return run;
}

export async function defaultBranch(url) {
  const out = await git(['ls-remote', '--symref', url, 'HEAD']);
  const m = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(out);
  if (!m) throw new Error(`Cannot tell the default branch of ${redact(url)}`);
  return m[1];
}

// The first of `dirs` that exists as a directory in the repository, or null.
export function findSiteDir(repoDir, dirs) {
  return dirs.find((d) => {
    try { return fs.statSync(path.join(repoDir, d)).isDirectory(); } catch { return false; }
  }) || null;
}

export async function ensureClone(site) {
  if (!fs.existsSync(path.join(site.repoDir, '.git'))) {
    fs.mkdirSync(site.root, { recursive: true });
    await git(['clone', '--branch', site.branch, site.url, site.repoDir], site.root);
  }
  fs.mkdirSync(site.worktreesDir, { recursive: true });
  // Nobody reads this clone's reflogs, and every sync's `reset` would add a
  // line to HEAD's, even when nothing moved: unbounded growth (found by the
  // soak). git keeps appending to a reflog that exists, so remove those too.
  await git(['config', 'core.logAllRefUpdates', 'false'], site.repoDir);
  fs.rmSync(path.join(site.repoDir, '.git', 'logs'), { recursive: true, force: true });
  await git(['worktree', 'prune'], site.repoDir);
}

// The live clone follows origin/<default branch>. It is the server's own and
// never holds work of its own, so it is reset to origin: a clone left ahead
// (a crash during a publish) or a force-pushed remote is followed as well.
export function syncLive(site) {
  return withLock(site, async () => {
    const before = (await git(['rev-parse', 'HEAD'], site.repoDir)).trim();
    await git(['fetch', '--prune', 'origin', site.branch], site.repoDir);
    await git(['reset', '-q', '--hard', `origin/${site.branch}`], site.repoDir);
    const after = (await git(['rev-parse', 'HEAD'], site.repoDir)).trim();
    return { changed: before !== after, head: after };
  });
}

export function createWorktree(site, id) {
  return withLock(site, async () => {
    const dir = path.join(site.worktreesDir, id);
    const branch = `review/${id}`;
    await git(['worktree', 'add', '-b', branch, dir, 'HEAD'], site.repoDir);
    const base = (await git(['rev-parse', 'HEAD'], dir)).trim();
    return { dir, branch, base };
  });
}

// Rebuilds the worktree of `review` ({ branch, worktree }) when it is missing
// (a lost volume): from origin/review/<id>, or, when that branch is gone and
// `fresh` says the review has no commits, from origin/<default branch>; then
// `base` is that new start. Returns { base } (null when nothing changed or the
// review branch was used).
export function restoreWorktree(site, review, { fresh }) {
  return withLock(site, async () => {
    if (fs.existsSync(review.worktree)) return { base: null };
    await git(['worktree', 'prune'], site.repoDir);
    const listed = await git(['ls-remote', '--heads', 'origin', review.branch], site.repoDir);
    if (listed.trim()) {
      await git(['fetch', 'origin', `+refs/heads/${review.branch}:refs/remotes/origin/${review.branch}`], site.repoDir);
      await git(['worktree', 'add', '-B', review.branch, review.worktree, `origin/${review.branch}`], site.repoDir);
      return { base: null };
    }
    if (!fresh) throw new Error(`the branch ${review.branch} is gone from the remote; the review's changes cannot be rebuilt`);
    await git(['fetch', 'origin', site.branch], site.repoDir);
    await git(['worktree', 'add', '-B', review.branch, review.worktree, `origin/${site.branch}`], site.repoDir);
    return { base: (await git(['rev-parse', 'HEAD'], review.worktree)).trim() };
  });
}

export function removeWorktree(site, review) {
  return withLock(site, async () => {
    await git(['worktree', 'remove', '--force', review.worktree], site.repoDir).catch(() => {});
    await git(['branch', '-D', review.branch], site.repoDir).catch(() => {});
    await git(['worktree', 'prune'], site.repoDir).catch(() => {});
  });
}

// Paths changed in the worktree (tracked and untracked), relative to its root.
export async function changedPaths(dir) {
  const out = await git(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], dir);
  const entries = out.split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    paths.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') paths.push(entries[++i]); // rename source
  }
  return [...new Set(paths)];
}

export async function discardChanges(dir) {
  await git(['reset', '--hard', 'HEAD'], dir);
  await git(['clean', '-fd'], dir);
}

export async function commitAll(dir, message, authorName) {
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '--author', `${authorName} <${state.author.email}>`, '-m', message], dir);
  return (await git(['rev-parse', 'HEAD'], dir)).trim();
}

// The review's branch on origin is its staging state: pushed after every round,
// so it is visible on the remote and survives the server. It belongs to the review
// alone; the lease only refuses to overwrite a push made elsewhere.
export function pushReviewBranch(site, review) {
  return withLock(site, () => git(['push', '--force-with-lease', 'origin', `${review.branch}:${review.branch}`], site.repoDir));
}

// The commit `branch` points at on origin, or null when origin has no such branch.
export function remoteHead(site, branch) {
  return withLock(site, async () => {
    const out = await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], site.repoDir);
    return out.trim().split(/\s+/)[0] || null;
  });
}

// Removes the review's branch from origin once it is published or discarded.
export function deleteReviewBranch(site, review) {
  return withLock(site, () => git(['push', 'origin', '--delete', review.branch], site.repoDir));
}

export function addedLines(diff) {
  return diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
}

export function diffSince(dir, base, siteDir) {
  return git(['-c', 'core.quotepath=false', 'diff', '--no-color', '--stat=120', '--patch', `${base}..HEAD`, '--', siteDir], dir);
}

export function workingDiff(dir) {
  return git(['diff', '--no-color', 'HEAD'], dir);
}

// Whether a rebase stopped half-way in `dir` (a conflict), as opposed to
// one that never started.
async function rebaseStopped(dir) {
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const at = await git(['rev-parse', '--git-path', name], dir).catch(() => null);
    if (at && fs.existsSync(path.resolve(dir, at.trim()))) return true;
  }
  return false;
}

// Rebase the review onto the latest default branch and push. With
// site.publish = 'push' the default branch is pushed first, and only then is
// the live clone moved to it, so the live clone never shows what the remote
// does not have; with 'branch' only review/<id> is pushed.
export function publishReview(site, review) {
  return withLock(site, async () => {
    await git(['fetch', '--prune', 'origin', site.branch], site.repoDir);
    try {
      await git(['rebase', `origin/${site.branch}`], review.worktree);
    } catch (error) {
      if (!(await rebaseStopped(review.worktree))) throw error;
      await git(['rebase', '--abort'], review.worktree).catch(() => {});
      const conflict = new Error(`The revision no longer fits on ${site.branch}: the same places were changed differently in the meantime. Please discard it and send the feedback again.`);
      conflict.code = 'CONFLICT';
      throw conflict;
    }
    if (site.publish === 'branch') {
      await git(['push', '--force-with-lease', 'origin', `${review.branch}:${review.branch}`], site.repoDir);
      return { pushed: review.branch, mirror: false };
    }
    const head = (await git(['rev-parse', 'HEAD'], review.worktree)).trim();
    await git(['push', 'origin', `${head}:refs/heads/${site.branch}`], site.repoDir);
    await git(['update-ref', `refs/remotes/origin/${site.branch}`, head], site.repoDir);
    await git(['reset', '-q', '--hard', head], site.repoDir);
    return { pushed: site.branch, mirror: true, head };
  });
}
