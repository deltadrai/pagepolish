import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { addedLines, commitAll, configureGit, createWorktree, ensureClone, findSiteDir, git, publishReview, redact, restoreWorktree, syncLive } from '../../src/git.mjs';
import { bareRepo, gitHttpServer, sh, tmpDir } from '../helpers.mjs';

const AUTHOR = { name: 'Pagepolish Bot', email: 'bot@example.com' };

test('configureGit writes the credentials file, one URL per line, mode 0600', () => {
  const dataDir = tmpDir('data-');
  configureGit({ dataDir, credentials: 'https://u:t@git.example.com  https://v:s@other.example.org', author: AUTHOR });
  const file = path.join(dataDir, 'server', 'git-credentials');
  assert.equal(fs.readFileSync(file, 'utf8'), 'https://u:t@git.example.com\nhttps://v:s@other.example.org\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  configureGit({ dataDir, credentials: '', author: AUTHOR });
  assert.equal(fs.readFileSync(file, 'utf8'), '');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('git ignores the host git config and never prompts', async () => {
  const dir = tmpDir('home-');
  const leaky = path.join(dir, 'gitconfig');
  fs.writeFileSync(leaky, '[leak]\n\tkey = 1\n');
  const saved = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  process.env.GIT_CONFIG_GLOBAL = leaky;
  process.env.HOME = dir;
  try {
    await assert.rejects(git(['config', '--get', 'leak.key'], dir));
    assert.equal((await git(['var', 'GIT_AUTHOR_IDENT'], dir)).startsWith(`${AUTHOR.name} <${AUTHOR.email}>`), true);
    assert.equal((await git(['config', '--get-all', 'credential.helper'], dir).catch(() => '')).includes('leak'), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// The agent can write /tmp: git's HOME and temp files are the server's own,
// and the user-level ignore and attributes files are never read.
test('git reads no ignore, attributes or .netrc from a planted HOME or TMPDIR', async () => {
  const planted = tmpDir('planted-');
  fs.mkdirSync(path.join(planted, '.config', 'git'), { recursive: true });
  fs.writeFileSync(path.join(planted, '.config', 'git', 'ignore'), '*\n');
  fs.writeFileSync(path.join(planted, '.config', 'git', 'attributes'), '* planted\n');
  fs.writeFileSync(path.join(planted, '.netrc'), 'machine 127.0.0.1 login agent password planted\n');
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  process.env.HOME = planted;
  process.env.TMPDIR = planted;
  try {
    const dataDir = tmpDir('data-');
    configureGit({ dataDir, credentials: '', author: AUTHOR });
    const home = path.join(dataDir, 'server', 'git-home');
    assert.equal(fs.statSync(home).mode & 0o7777, 0o700);
    assert.equal(fs.statSync(path.join(dataDir, 'server', 'tmp')).mode & 0o7777, 0o700);
    const repo = tmpDir('repo-');
    await git(['init', '-q'], repo);
    fs.writeFileSync(path.join(repo, 'new.html'), 'x');
    assert.match(await git(['status', '--porcelain'], repo), /\?\? new\.html/);
    assert.equal((await git(['check-attr', '-a', 'new.html'], repo)).trim(), '');
    assert.equal((await git(['config', '--get', 'core.excludesFile'], repo)).trim(), '/dev/null');
    assert.equal((await git(['config', '--get', 'core.attributesFile'], repo)).trim(), '/dev/null');
    // HOME and TMPDIR as git sees them (its hooks inherit the environment).
    fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "$HOME|$TMPDIR" > seen\n', { mode: 0o755 });
    await git(['add', 'new.html'], repo);
    await git(['commit', '-qm', 'x'], repo);
    assert.equal(fs.readFileSync(path.join(repo, 'seen'), 'utf8').trim(), `${home}|${path.join(dataDir, 'server', 'tmp')}`);
    // A remote asking for a login gets none from the planted .netrc.
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization ?? null);
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await assert.rejects(git(['ls-remote', `http://127.0.0.1:${server.address().port}/x.git`], repo));
    } finally {
      server.close();
    }
    assert.ok(seen.length >= 1);
    assert.deepEqual(seen.filter(Boolean), []);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('redact hides credentials in URLs, also in git error messages', async () => {
  assert.equal(redact('fatal: unable to access https://user:tok3n@git.example.com/x.git/'), 'fatal: unable to access https://***@git.example.com/x.git/');
  assert.equal(redact('no urls here'), 'no urls here');
  await assert.rejects(
    git(['ls-remote', 'http://user:tok3n@127.0.0.1:1/x.git'], tmpDir('x-')),
    (e) => /\*\*\*@127\.0\.0\.1/.test(e.message) && !e.message.includes('tok3n'),
  );
});

test('findSiteDir returns the first listed directory that exists', () => {
  const repo = tmpDir('repo-');
  fs.mkdirSync(path.join(repo, 'site'));
  fs.mkdirSync(path.join(repo, 'www'));
  fs.writeFileSync(path.join(repo, 'pages'), 'a file, not a directory');
  assert.equal(findSiteDir(repo, ['pages', 'page', 'site', 'www']), 'site');
  assert.equal(findSiteDir(repo, ['docs']), null);
  assert.equal(findSiteDir(repo, []), null);
});

test('addedLines keeps added lines and skips file headers', () => {
  assert.deepEqual(addedLines('+++ b/x\n+one\n-two\n three\n+four'), ['+one', '+four']);
});

test('the http git server: clone and push, with and without credentials', async () => {
  const root = tmpDir('srv-');
  const remote = bareRepo('proj', { 'index.html': '<p>hi</p>\n' }, { root });
  const server = await gitHttpServer(root);
  const authed = await gitHttpServer(root, { auth: { user: 'u', password: 'secret' } });
  try {
    configureGit({ dataDir: tmpDir('data-'), credentials: '', author: AUTHOR });
    const dir = path.join(tmpDir('clone-'), 'c');
    await git(['clone', `${server.url}/proj.git`, dir]);
    assert.equal(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), '<p>hi</p>\n');
    fs.writeFileSync(path.join(dir, 'new.html'), 'new\n');
    await commitAll(dir, 'add new', 'Reviewer');
    await git(['push', 'origin', 'HEAD:main'], dir);
    assert.match(sh('git', ['--git-dir', remote, 'log', '--format=%an|%cn|%s', '-1']), /^Reviewer\|Pagepolish Bot\|add new\n$/);

    // With auth required, git fails without credentials and works with the file.
    await assert.rejects(git(['ls-remote', `${authed.url}/proj.git`], dir), /failed/);
    const origin = new URL(authed.url);
    configureGit({ dataDir: tmpDir('data-'), credentials: `http://u:secret@${origin.host}`, author: AUTHOR });
    assert.match(await git(['ls-remote', `${authed.url}/proj.git`], dir), /refs\/heads\/main/);
    await git(['push', 'origin', 'HEAD:refs/heads/other'], dir);
    configureGit({ dataDir: tmpDir('data-'), credentials: `http://u:wrong@${origin.host}`, author: AUTHOR });
    await assert.rejects(git(['ls-remote', `${authed.url}/proj.git`], dir), /failed/);
  } finally {
    configureGit({ dataDir: tmpDir('data-'), credentials: '', author: AUTHOR });
    await server.close();
    await authed.close();
  }
});

async function siteFixture(publish) {
  const remote = bareRepo('site', { 'pages/index.html': '<h1>v1</h1>\n' });
  const root = tmpDir('site-');
  const site = { root, repoDir: path.join(root, 'repo'), worktreesDir: path.join(root, 'wt'), url: remote, branch: 'main', publish };
  configureGit({ dataDir: tmpDir('data-'), credentials: '', author: AUTHOR });
  await ensureClone(site);
  const wt = await createWorktree(site, 'r1');
  const review = { branch: wt.branch, worktree: wt.dir };
  fs.writeFileSync(path.join(wt.dir, 'pages/index.html'), '<h1>v2</h1>\n');
  await commitAll(wt.dir, 'polish', 'Agent');
  return { remote, site, review };
}

test('publishReview with publish = "push" pushes the default branch and fast-forwards the clone', async () => {
  const { remote, site, review } = await siteFixture('push');
  const result = await publishReview(site, review);
  assert.equal(result.pushed, 'main');
  assert.equal(result.mirror, true);
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'main:pages/index.html']), '<h1>v2</h1>\n');
  assert.equal(fs.readFileSync(path.join(site.repoDir, 'pages/index.html'), 'utf8'), '<h1>v2</h1>\n');
});

test('publishReview with publish = "branch" only pushes review/<id>', async () => {
  const { remote, site, review } = await siteFixture('branch');
  const result = await publishReview(site, review);
  assert.deepEqual(result, { pushed: 'review/r1', mirror: false });
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'main:pages/index.html']), '<h1>v1</h1>\n');
  assert.equal(sh('git', ['--git-dir', remote, 'show', 'review/r1:pages/index.html']), '<h1>v2</h1>\n');
});

test('publishReview reports a conflict in English', async () => {
  const { remote, site, review } = await siteFixture('push');
  const other = path.join(tmpDir('other-'), 'o');
  sh('git', ['clone', '-q', remote, other]);
  fs.writeFileSync(path.join(other, 'pages/index.html'), '<h1>elsewhere</h1>\n');
  sh('git', ['commit', '-qam', 'elsewhere'], other);
  sh('git', ['push', '-q', 'origin', 'HEAD'], other);
  await assert.rejects(publishReview(site, review), (e) => e.code === 'CONFLICT' && /no longer fits on main/.test(e.message));
});

test('publishReview pushes before it moves the live clone', async () => {
  const { remote, site, review } = await siteFixture('push');
  // The hook sees what the live clone serves while the push is received.
  const seen = path.join(tmpDir('hook-'), 'seen');
  const hook = path.join(remote, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, `#!/bin/sh\ncat '${path.join(site.repoDir, 'pages/index.html')}' > '${seen}'\n`, { mode: 0o755 });
  await publishReview(site, review);
  assert.equal(fs.readFileSync(seen, 'utf8'), '<h1>v1</h1>\n');
  assert.equal(fs.readFileSync(path.join(site.repoDir, 'pages/index.html'), 'utf8'), '<h1>v2</h1>\n');

  // A refused push leaves the live clone as it was.
  const second = await siteFixture('push');
  fs.writeFileSync(path.join(second.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(publishReview(second.site, second.review), (e) => e.code !== 'CONFLICT');
  assert.equal(fs.readFileSync(path.join(second.site.repoDir, 'pages/index.html'), 'utf8'), '<h1>v1</h1>\n');
});

test('publishReview: a missing worktree is a failure, not a conflict', async () => {
  const { site, review } = await siteFixture('push');
  fs.rmSync(review.worktree, { recursive: true, force: true });
  await assert.rejects(publishReview(site, review), (e) => e.code !== 'CONFLICT');
});

test('syncLive resets a live clone that is ahead of origin and follows a force-pushed remote', async () => {
  const { remote, site } = await siteFixture('push');
  // Left ahead, e.g. by a crash: the next sync shows what origin has.
  fs.writeFileSync(path.join(site.repoDir, 'pages/index.html'), '<h1>local</h1>\n');
  await commitAll(site.repoDir, 'local only', 'Nobody');
  await syncLive(site);
  assert.equal(fs.readFileSync(path.join(site.repoDir, 'pages/index.html'), 'utf8'), '<h1>v1</h1>\n');

  const other = path.join(tmpDir('other-'), 'o');
  sh('git', ['clone', '-q', remote, other]);
  sh('git', ['checkout', '-q', '--orphan', 'fresh'], other);
  fs.writeFileSync(path.join(other, 'pages/index.html'), '<h1>rewritten</h1>\n');
  sh('git', ['commit', '-qam', 'rewritten history'], other);
  sh('git', ['push', '-qf', 'origin', 'fresh:main'], other);
  const { head } = await syncLive(site);
  assert.equal(head, sh('git', ['--git-dir', remote, 'rev-parse', 'main']).trim());
  assert.equal(fs.readFileSync(path.join(site.repoDir, 'pages/index.html'), 'utf8'), '<h1>rewritten</h1>\n');
});

test('syncing a live clone that has not changed writes nothing to disk', async () => {
  const { site } = await siteFixture('push');
  const size = () => {
    let bytes = 0;
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walk(abs);
        else if (!['FETCH_HEAD', 'index'].includes(e.name)) bytes += fs.statSync(abs).size;
      }
    };
    walk(site.repoDir);
    return bytes;
  };
  await syncLive(site);
  const before = size();
  for (let i = 0; i < 3; i++) await syncLive(site);
  assert.equal(size(), before); // a reflog line per sync would show here
});

test('restoreWorktree rebuilds a lost worktree from origin/review/<id>, else from the default branch', async () => {
  const { remote, site, review } = await siteFixture('push');
  await git(['push', 'origin', `${review.branch}:${review.branch}`], site.repoDir);
  fs.rmSync(review.worktree, { recursive: true, force: true });
  assert.deepEqual(await restoreWorktree(site, review, { fresh: false }), { base: null });
  assert.equal(fs.readFileSync(path.join(review.worktree, 'pages/index.html'), 'utf8'), '<h1>v2</h1>\n');
  assert.deepEqual(await restoreWorktree(site, review, { fresh: false }), { base: null }, 'present: nothing to do');

  // Without a remote branch: a review with commits cannot be rebuilt, one without starts again.
  sh('git', ['--git-dir', remote, 'branch', '-D', review.branch]);
  fs.rmSync(review.worktree, { recursive: true, force: true });
  await assert.rejects(restoreWorktree(site, review, { fresh: false }), /review\/r1/);
  const { base } = await restoreWorktree(site, review, { fresh: true });
  assert.equal(base, sh('git', ['--git-dir', remote, 'rev-parse', 'main']).trim());
  assert.equal(fs.readFileSync(path.join(review.worktree, 'pages/index.html'), 'utf8'), '<h1>v1</h1>\n');
});

test('a rejected credential (401) leaves the credentials file untouched; fixing the file fixes the next call', async () => {
  const root = tmpDir('srv-');
  bareRepo('proj', { 'index.html': 'x\n' }, { root });
  const server = await gitHttpServer(root, { auth: { user: 'u', password: 'secret' } });
  try {
    const dataDir = tmpDir('data-');
    const host = new URL(server.url).host;
    const file = path.join(dataDir, 'server', 'git-credentials');
    configureGit({ dataDir, credentials: `http://u:wrong@${host}`, author: AUTHOR });
    const before = fs.readFileSync(file);
    await assert.rejects(git(['ls-remote', `${server.url}/proj.git`], dataDir), /failed/);
    await assert.rejects(git(['ls-remote', `${server.url}/proj.git`], dataDir), /failed/);
    assert.deepEqual(fs.readFileSync(file), before);

    // e.g. the operator fixes the token and the server is restarted or reconfigured
    configureGit({ dataDir, credentials: `http://u:secret@${host}`, author: AUTHOR });
    assert.match(await git(['ls-remote', `${server.url}/proj.git`], dataDir), /refs\/heads\/main/);
    // a stale rejection afterwards still cannot erase the good line
    const good = fs.readFileSync(file);
    await git(['ls-remote', `${server.url}/proj.git`], dataDir);
    assert.deepEqual(fs.readFileSync(file), good);
  } finally {
    configureGit({ dataDir: tmpDir('data-'), credentials: '', author: AUTHOR });
    await server.close();
  }
});
