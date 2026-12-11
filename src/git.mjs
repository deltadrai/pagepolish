// Git operations per site: the clone of the default branch (what is
// published), review worktrees, and publishing a review. Each site has one
// lock, so a sync, a worktree add and a publish never interleave.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  if (config.githubToken) {
    // The token reaches git only through this helper, never a URL or a file.
    env.GITHUB_TOKEN = config.githubToken;
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'credential.helper';
    env.GIT_CONFIG_VALUE_0 = '!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f';
  }
  return env;
}

export function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, env: gitEnv(), timeout: 300_000 }, (error, stdout, stderr) => {
      if (error) {
        error.message = `git ${args.join(' ')} failed: ${(stderr || error.message).trim()}`;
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

const identity = () => ['-c', `user.name=${config.gitAuthorName}`, '-c', `user.email=${config.gitAuthorEmail}`];

export async function defaultBranch(url) {
  const out = await git(['ls-remote', '--symref', url, 'HEAD'], config.dataDir);
  const m = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(out);
  if (!m) throw new Error(`Cannot tell the default branch of ${url}`);
  return m[1];
}

export function findSiteDir(repoDir) {
  return config.siteDirs.find((d) => {
    try { return fs.statSync(path.join(repoDir, d)).isDirectory(); } catch { return false; }
  }) || null;
}

export async function ensureClone(site) {
  if (!fs.existsSync(path.join(site.repoDir, '.git'))) {
    fs.mkdirSync(site.root, { recursive: true });
    await git(['clone', '--branch', site.branch, site.url, site.repoDir], site.root);
  }
  fs.mkdirSync(site.worktreesDir, { recursive: true });
  await git(['worktree', 'prune'], site.repoDir);
}

// The live clone follows origin/<default branch>.
export function syncLive(site) {
  return withLock(site, async () => {
    const before = (await git(['rev-parse', 'HEAD'], site.repoDir)).trim();
    await git(['fetch', '--prune', 'origin', site.branch], site.repoDir);
    await git(['merge', '--ff-only', `origin/${site.branch}`], site.repoDir);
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
  await git([...identity(), 'commit', '-q', '--author', `${authorName} <${config.gitAuthorEmail}>`, '-m', message], dir);
  return (await git(['rev-parse', 'HEAD'], dir)).trim();
}

// The review's branch on origin is its staging state: pushed after every round,
// so it is visible on GitHub and survives the server. It belongs to the review
// alone; the lease only refuses to overwrite a push made elsewhere.
export function pushReviewBranch(site, review) {
  return withLock(site, () => git(['push', '--force-with-lease', 'origin', `${review.branch}:${review.branch}`], site.repoDir));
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

// Rebase the review onto the latest default branch and push. With
// ACCEPT_TARGET=push the live clone is fast-forwarded too, so the mirror that
// follows publishes exactly what was pushed.
export function publishReview(site, review) {
  return withLock(site, async () => {
    await git(['fetch', '--prune', 'origin', site.branch], site.repoDir);
    try {
      await git([...identity(), 'rebase', `origin/${site.branch}`], review.worktree);
    } catch {
      await git(['rebase', '--abort'], review.worktree).catch(() => {});
      const conflict = new Error(`Die Überarbeitung passt nicht mehr auf ${site.branch}: dieselben Stellen wurden inzwischen anders geändert. Bitte verwerfen und das Feedback erneut senden.`);
      conflict.code = 'CONFLICT';
      throw conflict;
    }
    if (config.acceptTarget === 'branch') {
      await git(['push', '--force-with-lease', 'origin', `${review.branch}:${review.branch}`], site.repoDir);
      return { pushed: review.branch, mirror: false };
    }
    const before = (await git(['rev-parse', 'HEAD'], site.repoDir)).trim();
    await git(['merge', '--ff-only', `origin/${site.branch}`], site.repoDir);
    await git(['merge', '--ff-only', review.branch], site.repoDir);
    try {
      await git(['push', 'origin', `HEAD:${site.branch}`], site.repoDir);
    } catch (error) {
      await git(['reset', '--hard', before], site.repoDir);
      throw error;
    }
    return { pushed: site.branch, mirror: true, head: (await git(['rev-parse', 'HEAD'], site.repoDir)).trim() };
  });
}
