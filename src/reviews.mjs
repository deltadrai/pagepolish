// The git review loop (spec 6.5): the open threads of a site's live pages
// open a review on branch review/<id> (a worktree of the site's clone); each
// round runs the agent on a throwaway copy of the review's site folder, and
// the allowed changes are committed and pushed; the preview serves the
// worktree; publish rebases and pushes, discard throws it all away.
//
// Records live in the state repository as reviews/<id>.json, the worktree at
// <site.worktreesDir>/<id>. A thread sent in round n carries sentIn "<id>/<n>";
// round 1's threads are in scope live~<site>, later rounds' in scope <id>.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildPrompt, parseReplies } from './agent/prompt.mjs';
import * as G from './git.mjs';
import { diffWorkdir, isRisky } from './workdir.mjs';

export class ReviewError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const ID = /^[a-f0-9]{10}$/;
const RULES_FILES = ['PAGEPOLISH.md', 'PAGES.md'];
const SUMMARY_MAX = 8000;
const now = () => new Date().toISOString();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

// The bytes of a regular file, never through a symlink at the last component.
async function readRegular(abs) {
  const handle = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`not a regular file: ${abs}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// What the reviewer and the risk check read: text, or a note for binary files.
const asText = (buf) => (buf.includes(0) ? `[binary file, ${buf.length} bytes]` : buf.toString('utf8'));

// A git author name: no angle brackets or line breaks.
const authorName = (name) => String(name ?? '').replace(/[<>\r\n]/g, '').trim() || 'pagepolish';

export class Reviews {
  #reviews = null; // id -> record, loaded on first use
  #locks = new Map(); // site name -> tail of its send chain
  #active = new Set(); // rounds and publishes in flight

  constructor({ sites, state, comments, agent, reviewer, log = (m) => console.error(`[reviews] ${m}`) }) {
    this.sites = sites;
    this.state = state;
    this.comments = comments;
    this.agent = agent;
    this.reviewer = reviewer;
    this.log = log;
  }

  // ---- records ----

  #all() {
    if (!this.#reviews) {
      this.#reviews = new Map();
      for (const name of this.state.list('reviews')) {
        const id = name.replace(/\.json$/, '');
        const review = ID.test(id) && this.state.readJson(`reviews/${name}`, null);
        if (review) this.#reviews.set(id, review);
      }
    }
    return this.#reviews;
  }

  #save(review) {
    review.updatedAt = now();
    this.state.writeJson(`reviews/${review.id}.json`, review);
  }

  get(id) {
    return (typeof id === 'string' && ID.test(id) && this.#all().get(id)) || null;
  }

  canSee(user, review) {
    return review.requester.id === user.id || Boolean(user.roles?.edit);
  }

  openFor(siteName) {
    return [...this.#all().values()]
      .filter((r) => r.site === siteName && r.status === 'open')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((r) => this.view(r));
  }

  view(review) {
    const last = review.rounds.at(-1);
    let phase = review.status;
    if (review.status === 'open') {
      phase = review.publishing ? 'publishing' : review.queued ? 'queued' : review.running ? 'running' : last ? last.status : 'new';
    }
    return {
      id: review.id,
      site: review.site,
      requester: review.requester.name,
      status: review.status,
      phase,
      branch: review.branch,
      preview: `/_pagepolish/preview/${review.id}/`,
      error: review.error,
      notice: review.notice,
      createdAt: review.createdAt,
      updatedAt: review.updatedAt,
      rounds: review.rounds.map((r) => ({ ...r })),
    };
  }

  // The folder the preview of an open review serves, or null.
  previewDir(review) {
    const site = this.sites.get(review.site);
    return site?.dir ? path.join(this.#worktree(site, review), site.dir) : null;
  }

  #worktree(site, review) {
    return path.join(site.worktreesDir, review.id);
  }

  // The review as git.mjs's helpers take it.
  #gitReview(site, review) {
    return { ...review, worktree: this.#worktree(site, review) };
  }

  #scopeOf(review, n) {
    return n === 1 ? `live~${review.site}` : review.id;
  }

  // ---- checks ----

  #mustEdit(user) {
    if (!user.roles?.edit) throw new ReviewError(403, 'Editing is not allowed for this account');
  }

  #visible(user, id) {
    const review = this.get(id);
    if (!review || !this.canSee(user, review)) throw new ReviewError(404, 'Unknown review');
    return review;
  }

  #mustBeIdle(review) {
    if (review.status !== 'open') throw new ReviewError(409, `This review is ${review.status}`);
    if (review.publishing) throw new ReviewError(409, 'This review is being published');
    if (review.running) throw new ReviewError(409, 'The agent is still working on this review');
  }

  // ---- sending ----

  // Reading the open threads, marking them sent and creating the review
  // happen under one lock per site, so no thread goes into two reviews.
  #siteLock(name, fn) {
    const run = (this.#locks.get(name) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    this.#locks.set(name, tail);
    tail.then(() => {
      if (this.#locks.get(name) === tail) this.#locks.delete(name);
    });
    return run;
  }

  async sendSite(user, siteName) {
    this.#mustEdit(user);
    const site = this.sites.get(siteName);
    if (!site) throw new ReviewError(404, 'Unknown site');
    return this.#siteLock(siteName, async () => {
      const threads = this.comments.openThreads(`live~${siteName}`);
      if (!threads.length) throw new ReviewError(409, 'There are no open threads to send');
      if (!site.dir) throw new ReviewError(409, 'The site is not available right now');
      let id;
      do id = crypto.randomBytes(5).toString('hex'); while (this.#all().has(id));
      const { branch, base } = await G.createWorktree(site, id);
      const at = now();
      const review = {
        id, site: siteName, requester: { id: user.id, name: user.name }, status: 'open', branch, base,
        sessionId: null, running: false, publishing: false, queued: false, rounds: [], staged: null,
        createdAt: at, updatedAt: at, error: null, notice: null,
      };
      this.#all().set(id, review);
      this.#startRound(review, threads);
      return this.view(review);
    });
  }

  sendReview(user, id) {
    this.#mustEdit(user);
    const review = this.#visible(user, id);
    this.#mustBeIdle(review);
    const threads = this.comments.openThreads(id);
    if (!threads.length) throw new ReviewError(409, 'There are no open threads to send');
    this.#startRound(review, threads);
    return this.view(review);
  }

  // Marks the threads sent, records the round as running and queues it with
  // the agent; the round itself finishes later.
  #startRound(review, threads) {
    const n = review.rounds.length + 1;
    const round = {
      n, status: 'running', threads: threads.map((t) => t.comment.id), pages: [...new Set(threads.map((t) => t.page))].sort(),
      files: [], summary: '', warnings: [], commit: null, startedAt: now(), finishedAt: null, error: null,
    };
    this.comments.markSent(this.#scopeOf(review, n), round.threads, `${review.id}/${n}`);
    review.rounds.push(round);
    review.running = true;
    review.queued = true;
    review.error = null;
    review.notice = null;
    this.#save(review);
    this.#track(this.agent.exclusive(() => this.#round(review, round, threads)), `round ${n} of ${review.id}`);
  }

  #track(promise, what) {
    const job = promise
      .catch((error) => this.log(`${what} failed: ${error.stack ?? error}`))
      .finally(() => this.#active.delete(job));
    this.#active.add(job);
  }

  // Resolves once no round or publish is in flight.
  async idle() {
    while (this.#active.size) await Promise.all([...this.#active]);
  }

  // ---- a round (inside the agent's exclusive section) ----

  async #siteRules(site) {
    for (const name of RULES_FILES) {
      try {
        return (await readRegular(path.join(site.repoDir, name))).toString('utf8');
      } catch { /* the next one */ }
    }
    return '';
  }

  async #round(review, round, threads) {
    const ref = `${review.id}/${round.n}`;
    let work = null;
    let dir = null;
    const abandon = async (status, error) => {
      round.status = status;
      round.error = error;
      this.comments.reopen(ref);
      if (dir) await G.discardChanges(dir).catch((e) => this.log(`cannot reset ${dir}: ${e.message}`));
    };
    review.queued = false;
    this.#save(review);
    try {
      if (!this.agent.ready) return await abandon('failed', this.agent.reason ?? 'the agent is not available');
      const site = this.sites.get(review.site);
      if (!site?.dir) throw new Error(`the site ${review.site} is not available`);
      dir = this.#worktree(site, review);
      const folder = path.join(dir, site.dir);
      await G.discardChanges(dir);

      const prepared = await this.agent.prepare({ from: folder });
      work = prepared.dir;
      const prompt = buildPrompt({
        target: { kind: 'site', name: site.name },
        round: round.n,
        threads: threads.map(({ page, comment }) => ({ id: comment.id, page, comment })),
        siteRules: await this.#siteRules(site),
        // Also when the session is resumed: whether session/load works is only known later.
        earlierSummaries: review.rounds.slice(0, round.n - 1).map((r) => r.summary),
      });
      const result = await this.agent.run({ workdir: work, prompt, sessionId: review.sessionId, runName: `${review.id}-${round.n}` });
      if (result.sessionId) review.sessionId = result.sessionId;
      round.summary = clip(result.text.trim(), SUMMARY_MAX);
      if (result.error || result.stopReason !== 'end_turn') {
        return await abandon('failed', result.error ?? `the agent stopped early (${result.stopReason})`);
      }

      const diff = await diffWorkdir(work, prepared.snapshot);
      const refused = [...diff.dotfiles, ...diff.special];
      if (refused.length) {
        return await abandon('rejected', `The agent changed files it may not change (${refused.join(', ')}); the round was undone.`);
      }
      const after = new Map();
      for (const rel of [...diff.modified, ...diff.added]) after.set(rel, await readRegular(path.join(work, rel)));
      await this.agent.discard(work);
      work = null;

      const files = [...diff.modified, ...diff.added, ...diff.deleted].sort();
      if (files.length) {
        const before = new Map();
        for (const rel of [...diff.modified, ...diff.deleted]) before.set(rel, await readRegular(path.join(folder, rel)));
        round.warnings.push(...await this.#warnings(files, before, after));
        const unsafe = await this.#apply(folder, after, diff.deleted);
        if (unsafe) return await abandon('rejected', `The change cannot be applied safely (${unsafe}); the round was undone.`);
        round.commit = await G.commitAll(dir, this.#message(review, round), authorName(review.requester.name));
        try {
          await G.pushReviewBranch(site, review);
          review.staged = { branch: review.branch, commit: round.commit, at: now() };
        } catch (error) {
          this.log(`pushing ${review.branch} of ${review.site} failed: ${error.message}`);
          round.warnings.push(`the branch ${review.branch} could not be pushed; the preview is up to date all the same`);
        }
      }
      round.files = files;
      round.status = files.length ? 'ready' : 'no-changes';
      try {
        this.#answer(review, round, result.text);
      } catch (error) {
        this.log(`the answers of round ${ref} could not be stored: ${error.message}`);
      }
    } catch (error) {
      this.log(`round ${ref} failed: ${error.message}`);
      await abandon('failed', error.message);
    } finally {
      if (work) await this.agent.discard(work);
      round.finishedAt = now();
      review.running = false;
      review.queued = false;
      this.#save(review);
    }
  }

  // Advisory on git sites: the floor's hits and the reviewer's refusal.
  async #warnings(files, before, after) {
    const warnings = [];
    for (const rel of files) {
      if (after.has(rel) && isRisky(rel, before.has(rel) ? asText(before.get(rel)) : '', asText(after.get(rel)))) {
        warnings.push(`adds or changes scripts, frames or event handlers in ${rel}`);
      }
    }
    const changes = files.map((rel) => ({
      path: rel,
      before: before.has(rel) ? asText(before.get(rel)) : null,
      after: after.has(rel) ? asText(after.get(rel)) : null,
    }));
    let verdict;
    try {
      verdict = await this.reviewer.review({ changes });
    } catch (error) {
      verdict = { verdict: 'refuse', reason: '', error: error.message };
    }
    if (verdict.error) warnings.push('reviewer could not check this round');
    else if (verdict.verdict !== 'allow') warnings.push(`reviewer: ${verdict.reason}`);
    return warnings;
  }

  // Writes the agent's files into the worktree's site folder and deletes the
  // deleted ones. Nothing is written if a path would pass through something
  // that is not a plain directory (a symlink of the repository); that path is
  // returned instead.
  async #apply(folder, after, deleted) {
    for (const rel of [...after.keys(), ...deleted]) {
      const segments = rel.split('/');
      for (let i = 1; i <= segments.length; i++) {
        let stat;
        try {
          stat = await fsp.lstat(path.join(folder, ...segments.slice(0, i)));
        } catch (error) {
          if (error.code === 'ENOENT') break;
          throw error;
        }
        if (i < segments.length ? !stat.isDirectory() : !stat.isFile()) return rel;
      }
    }
    for (const [rel, data] of after) {
      const target = path.join(folder, rel);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, data);
    }
    for (const rel of deleted) await fsp.unlink(path.join(folder, rel));
    return null;
  }

  #message(review, round) {
    return [
      `review(${review.id}): round ${round.n}`,
      '',
      `Requested by ${authorName(review.requester.name)} via pagepolish.`,
      '',
      clip(round.summary, 3000),
    ].join('\n').trim();
  }

  // The agent's answer to each thread, or its whole answer where it did not
  // keep to one section per thread.
  #answer(review, round, text) {
    const replies = parseReplies(text, round.threads);
    const scope = this.#scopeOf(review, round.n);
    for (const id of round.threads) {
      const reply = replies ? replies.get(id) : text.trim();
      if (reply) this.comments.answer(scope, id, reply, { resolve: false });
    }
  }

  // ---- publish, discard, diff ----

  publish(user, id) {
    this.#mustEdit(user);
    const review = this.#visible(user, id);
    this.#mustBeIdle(review);
    if (!review.rounds.some((r) => r.commit)) throw new ReviewError(409, 'This review has no changes to publish');
    review.publishing = true;
    review.error = null;
    review.notice = null;
    this.#save(review);
    this.#track(this.#publish(user, review), `publishing ${review.id}`);
    return this.view(review);
  }

  async #publish(user, review) {
    const site = this.sites.get(review.site);
    try {
      if (!site) throw new Error(`the site ${review.site} is not configured any more`);
      const result = await G.publishReview(site, this.#gitReview(site, review));
      review.status = 'accepted';
      review.acceptedBy = { id: user.id, name: user.name };
      if (result.mirror) {
        await this.sites.syncAll();
        if (review.staged) {
          await G.deleteReviewBranch(site, review).catch((e) => this.log(`deleting ${review.branch} after publishing failed: ${e.message}`));
        }
      } else {
        review.notice = `Pushed as branch ${result.pushed}; merge it there to publish.`;
      }
      await G.removeWorktree(site, this.#gitReview(site, review));
      this.#resolveThreads(review, result.mirror ? 'Published.' : `Pushed as branch ${result.pushed}.`);
    } catch (error) {
      if (error.code === 'CONFLICT') {
        review.error = error.message;
      } else {
        this.log(`publishing ${review.id} failed: ${error.message}`);
        review.error = 'Publishing failed. Details are in the server log.';
      }
    } finally {
      review.publishing = false;
      this.#save(review);
    }
  }

  // Every thread a round of the review answered (failed and rejected rounds'
  // threads were reopened) gets `reply` and is resolved.
  #resolveThreads(review, reply) {
    for (const round of review.rounds) {
      if (round.status !== 'ready' && round.status !== 'partial' && round.status !== 'no-changes') continue;
      const scope = this.#scopeOf(review, round.n);
      for (const thread of round.threads) {
        try {
          this.comments.answer(scope, thread, reply, { resolve: true });
        } catch (error) {
          this.log(`cannot resolve ${scope}/${thread}: ${error.message}`);
        }
      }
    }
  }

  async discard(user, id) {
    this.#mustEdit(user);
    const review = this.#visible(user, id);
    this.#mustBeIdle(review);
    for (const round of review.rounds) this.comments.reopen(`${review.id}/${round.n}`);
    review.status = 'discarded';
    review.discardedBy = { id: user.id, name: user.name };
    this.#save(review);
    const site = this.sites.get(review.site);
    if (site) {
      if (review.staged) {
        await G.deleteReviewBranch(site, review).catch((e) => this.log(`deleting ${review.branch} after discarding failed: ${e.message}`));
      }
      await G.removeWorktree(site, this.#gitReview(site, review));
    }
    return this.view(review);
  }

  async diff(user, id) {
    const review = this.#visible(user, id);
    if (review.status !== 'open') throw new ReviewError(409, `This review is ${review.status}`);
    const site = this.sites.get(review.site);
    if (!site?.dir) throw new ReviewError(409, 'The site is not available right now');
    return G.diffSince(this.#worktree(site, review), review.base, site.dir);
  }

  // ---- after a restart ----

  // A round left running failed (its threads open again, the worktree
  // reset); a publish left half done is undone and can be retried.
  async recover() {
    for (const review of this.#all().values()) {
      if (review.status !== 'open' || !(review.running || review.publishing)) continue;
      const site = this.sites.get(review.site);
      const dir = site && this.#worktree(site, review);
      const exists = Boolean(dir && fs.existsSync(dir));
      if (review.running) {
        for (const round of review.rounds.filter((r) => r.status === 'running')) {
          Object.assign(round, { status: 'failed', error: 'server restarted during the round', finishedAt: now() });
          this.comments.reopen(`${review.id}/${round.n}`);
        }
        review.running = false;
        review.queued = false;
        if (exists) await G.discardChanges(dir).catch((e) => this.log(`cannot reset ${dir}: ${e.message}`));
      }
      if (review.publishing) {
        if (exists) await G.git(['rebase', '--abort'], dir).catch(() => {});
        review.publishing = false;
        review.notice = 'The server restarted while publishing. Please publish again.';
      }
      this.#save(review);
    }
  }
}
