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
import path from 'node:path';
import { buildPrompt, parseReplies } from './agent/prompt.mjs';
import { askReviewer, locateRisks, riskyPaths, textChanges } from './agent/review.mjs';
import * as G from './git.mjs';
import { applyChanges, CHANGED_FILE_MAX, diffWorkdir, newWorkdirName, readRegular } from './workdir.mjs';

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
const DAY = 24 * 60 * 60 * 1000;
const PAGEPOLISH = { id: 'pagepolish', name: 'pagepolish' };
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const listed = (rels) => (rels.length > 5 ? `${rels.slice(0, 5).join(', ')}, …` : rels.join(', '));


// A git author name: no angle brackets or line breaks.
const authorName = (name) => String(name ?? '').replace(/[<>\r\n]/g, '').trim() || 'pagepolish';

export class Reviews {
  #reviews = null; // id -> record, loaded on first use
  #idleSince = new Map(); // id -> ISO time of an open review's last activity (housekeep())
  #locks = new Map(); // site name -> tail of its send chain
  #active = new Set(); // rounds and publishes in flight

  constructor({ sites, state, comments, agent, reviewer, settings = () => null, clock = () => Date.now(), log = (m) => console.error(`[reviews] ${m}`) }) {
    this.settings = settings;
    this.clock = clock;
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

  // Spec 6.2: whoever may view sites sees previews (and comments on them
  // with the comment role); sending, publishing and discarding need edit.
  canSee(user, review) {
    return review.requester.id === user.id || Boolean(user.roles?.view);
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
      ...this.#idle(review),
      // The findings and the reviewer's notes are for the held page only.
      rounds: review.rounds.map(({ scopes, previous, findings, more, reviewer, ...r }) => ({ ...r })),
    };
  }

  #limits() {
    const review = this.settings()?.review;
    return { staleDays: review?.staleDays ?? 14, expireDays: review?.expireDays ?? 0 };
  }

  // An open review's idleness: whole days since anything happened to it or
  // its discussion, whether that counts as stale, and when it expires.
  #idle(review) {
    if (review.status !== 'open') return { idleDays: 0, stale: false, expiresInDays: null };
    const since = this.#idleSince.get(review.id) ?? review.updatedAt;
    const idleDays = Math.max(0, Math.floor((this.clock() - Date.parse(since)) / DAY));
    const { staleDays, expireDays } = this.#limits();
    return { idleDays, stale: idleDays >= staleDays, expiresInDays: expireDays ? Math.max(0, expireDays - idleDays) : null };
  }

  // The folder the preview of an open review serves, or null.
  async previewDir(review) {
    const site = this.sites.get(review.site);
    if (!site?.dir) return null;
    try {
      return path.join(await this.#ensureWorktree(site, review), site.dir);
    } catch (error) {
      this.log(`the worktree of ${review.id} cannot be rebuilt: ${error.message}`);
      return null;
    }
  }

  #worktree(site, review) {
    return path.join(site.worktreesDir, review.id);
  }

  // The review's worktree, rebuilt from the remote if it is missing (a lost
  // volume). A review without commits may start again from the default
  // branch, which then is its base.
  async #ensureWorktree(site, review) {
    const dir = this.#worktree(site, review);
    if (fs.existsSync(dir)) return dir;
    const fresh = !review.rounds.some((r) => r.commit);
    const { base } = await G.restoreWorktree(site, this.#gitReview(site, review), { fresh });
    if (base) {
      review.base = base;
      this.#save(review);
    }
    return dir;
  }

  // The review as git.mjs's helpers take it.
  #gitReview(site, review) {
    return { ...review, worktree: this.#worktree(site, review) };
  }

  // Where thread `id` of round `n` lives. Rounds record it per thread (a
  // later round can take threads carried over from the live page); rounds
  // from before that: round 1 the live site, later rounds the review.
  #scopeOf(review, n, id) {
    const round = review.rounds[n - 1];
    return round?.scopes?.[id] ?? (n === 1 ? `live~${review.site}` : review.id);
  }

  // ---- warnings the visitor has not acknowledged ----
  // A preview runs the agent's files with the visitor's rights. A round with
  // warnings holds it, from the moment the warnings are known (before its
  // files reach the preview), until the visitor acknowledges them. The
  // acknowledgement is kept here per user (review.acks), never in a URL a
  // page could write.

  // The rounds with warnings after the one `user` acknowledged.
  unacknowledged(user, review) {
    const ack = Object.hasOwn(review.acks ?? {}, user.id) ? review.acks[user.id] : 0;
    return review.rounds.filter((r) => r.warnings.length && r.n > ack);
  }

  held(user, review) {
    return this.unacknowledged(user, review).length > 0;
  }

  // `round` is the newest round with warnings that the visitor was shown;
  // an older one, or one asked while a round runs, acknowledges nothing.
  acknowledge(user, id, round) {
    const review = this.#visible(user, id);
    if (review.status !== 'open') throw new ReviewError(409, `This review is ${review.status}`);
    if (review.running) throw new ReviewError(409, 'The polisher is still working on this review');
    const newest = review.rounds.filter((r) => r.warnings.length).at(-1);
    if (!newest || round !== newest.n) throw new ReviewError(409, 'These are not the newest warnings of this review; please look again');
    review.acks = { ...review.acks, [user.id]: newest.n };
    this.#save(review);
    return { ...this.view(review), held: false };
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
    if (review.running) throw new ReviewError(409, 'The polisher is still working on this review');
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
      const scope = `live~${siteName}`;
      const threads = this.comments.openThreads(scope).map((t) => ({ ...t, scope, followUp: null }));
      if (!threads.length) throw new ReviewError(409, 'There are no open threads to send');
      // A review starts from what the remote has now, not from the last poll.
      try {
        await this.sites.sync(siteName);
      } catch {
        throw new ReviewError(409, "The site's git host is not reachable; try again later");
      }
      if (!site.dir) throw new ReviewError(409, 'The site is not available right now');
      let id;
      do id = crypto.randomBytes(5).toString('hex'); while (this.#all().has(id));
      const { branch, base } = await G.createWorktree(site, id);
      const at = now();
      const review = {
        id, site: siteName, requester: { id: user.id, name: user.name }, status: 'open', branch, base,
        sessionId: null, workdir: null, running: false, publishing: false, queued: false, rounds: [], staged: null,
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
    // Its own new threads, and threads already sent (also the live page's that
    // started it) that someone has added to since.
    const threads = this.comments.reviewThreads(id);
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
      // Per thread: where it lives, and the round it was in before (a follow-up), to go back to if this round fails.
      scopes: Object.fromEntries(threads.map((t) => [t.comment.id, t.scope])),
      previous: Object.fromEntries(threads.filter((t) => t.followUp).map((t) => [t.comment.id, { ref: t.comment.pagepolish.sentIn, at: t.followUp.since }])),
      files: [], summary: '', warnings: [], commit: null, startedAt: now(), finishedAt: null, error: null,
    };
    const byScope = new Map();
    for (const t of threads) byScope.set(t.scope, [...(byScope.get(t.scope) ?? []), t.comment.id]);
    for (const [scope, ids] of byScope) this.comments.markSent(scope, ids, `${review.id}/${n}`);
    review.rounds.push(round);
    review.running = true;
    review.queued = true;
    review.error = null;
    review.notice = null;
    this.#save(review);
    this.#track(this.agent.exclusive(() => this.#round(review, round, threads)), `round ${n} of ${review.id}`);
  }

  // A round that did not finish: threads sent for the first time open again,
  // follow-ups go back to the round they were in.
  #undoSend(review, round) {
    const ref = `${review.id}/${round.n}`;
    if (!round.scopes) return this.comments.reopen(ref);
    for (const id of round.threads) this.comments.restoreSent(this.#scopeOf(review, round.n, id), id, ref, round.previous?.[id] ?? null);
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
      this.#undoSend(review, round);
      if (dir) await G.discardChanges(dir).catch((e) => this.log(`cannot reset ${dir}: ${e.message}`));
    };
    review.queued = false;
    this.#save(review);
    try {
      if (!this.agent.ready) return await abandon('failed', this.agent.reason ?? 'the polisher is not available');
      const site = this.sites.get(review.site);
      if (!site?.dir) throw new Error(`the site ${review.site} is not available`);
      dir = await this.#ensureWorktree(site, review);
      const folder = path.join(dir, site.dir);
      await G.discardChanges(dir);

      // The same workdir path every round: a resumed session (Vibe's) keeps
      // working in the directory it started in.
      review.workdir ??= newWorkdirName();
      const prepared = await this.agent.prepare({ from: folder, name: review.workdir });
      work = prepared.dir;
      const prompt = buildPrompt({
        target: { kind: 'site', name: site.name },
        round: round.n,
        threads: threads.map(({ page, comment, followUp }) => ({ id: comment.id, page, comment, followUp })),
        siteRules: await this.#siteRules(site),
        // Also when the session is resumed: whether session/load works is only known later.
        earlierSummaries: review.rounds.slice(0, round.n - 1).map((r) => r.summary),
      });
      const result = await this.agent.run({ workdir: work, prompt, sessionId: review.sessionId, runName: `${review.id}-${round.n}` });
      if (result.sessionId) review.sessionId = result.sessionId;
      round.summary = clip(result.text.trim(), SUMMARY_MAX);
      if (result.error || result.stopReason !== 'end_turn') {
        return await abandon('failed', result.error ?? `the polisher stopped early (${result.stopReason})`);
      }

      const diff = await diffWorkdir(work, prepared.snapshot, folder);
      if (diff.limit) return await abandon('rejected', `The polisher changed too much (${diff.limit}); the round was undone.`);
      const refused = [...diff.dotfiles, ...diff.special];
      if (refused.length) {
        return await abandon('rejected', `The polisher changed files it may not change (${listed(refused)}); the round was undone.`);
      }
      const after = new Map();
      for (const rel of [...diff.modified, ...diff.added]) after.set(rel, await readRegular(path.join(work, rel), CHANGED_FILE_MAX));
      await this.agent.discard(work);
      work = null;

      const files = [...diff.modified, ...diff.added, ...diff.deleted].sort();
      if (files.length) {
        // Within diffWorkdir's totals; deleted files only by their size.
        const before = new Map();
        for (const rel of diff.modified) before.set(rel, await readRegular(path.join(folder, rel), CHANGED_FILE_MAX));
        const deleted = new Map();
        for (const rel of diff.deleted) deleted.set(rel, (await fs.promises.lstat(path.join(folder, rel))).size);
        const checked = await this.#warnings(textChanges(files, before, after, deleted));
        round.warnings.push(...checked.warnings);
        if (checked.warnings.length) Object.assign(round, { findings: checked.findings, more: checked.more, reviewer: checked.reviewer });
        this.#save(review); // the warnings hold the preview before the files reach it
        const unsafe = await applyChanges(folder, [
          ...[...after].map(([rel, data]) => ({ path: rel, data })),
          ...diff.deleted.map((rel) => ({ path: rel, data: null })),
        ]);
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

  // Advisory on git sites: the floor's hits and the reviewer's refusal, and,
  // for the held preview, where the changes bring in code or new hosts and
  // what the reviewer said.
  async #warnings(changes) {
    const warnings = riskyPaths(changes).map((rel) => `adds or changes scripts, frames or event handlers in ${rel}`);
    const verdict = await askReviewer(this.reviewer, changes);
    if (verdict.error) warnings.push('reviewer could not check this round');
    else if (verdict.verdict !== 'allow') warnings.push(`reviewer: ${verdict.reason}`);
    const reviewer = {
      verdict: verdict.error ? 'unclear' : verdict.verdict, reason: verdict.reason ?? '', error: verdict.error ?? null,
      notes: typeof verdict.notes === 'string' ? verdict.notes : '',
    };
    return { warnings, ...locateRisks(changes), reviewer };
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
    for (const id of round.threads) {
      const reply = replies ? replies.get(id) : text.trim();
      if (reply) this.comments.answer(this.#scopeOf(review, round.n, id), id, reply, { resolve: false });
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
      await this.#ensureWorktree(site, review);
      const result = await G.publishReview(site, this.#gitReview(site, review));
      review.status = 'accepted';
      review.acceptedBy = { id: user.id, name: user.name };
      if (result.mirror) {
        // publishReview moved the live clone already; this also re-locates the site folder.
        await this.sites.sync(review.site).catch(() => {});
        if (review.staged) await this.#deleteBranch(site, review, 'publishing');
        else review.tidied = now();
      } else {
        review.notice = `Pushed as branch ${result.pushed}; merge it there to publish.`;
        review.keptBranch = true; // the result: a human merges it, housekeeping leaves it alone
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
    // A thread sent in several rounds is resolved once, where it lives.
    const done = new Map();
    for (const round of review.rounds) {
      if (round.status !== 'ready' && round.status !== 'partial' && round.status !== 'no-changes') continue;
      for (const thread of round.threads) done.set(thread, this.#scopeOf(review, round.n, thread));
    }
    for (const [thread, scope] of done) {
      try {
        this.comments.answer(scope, thread, reply, { resolve: true });
      } catch (error) {
        this.log(`cannot resolve ${scope}/${thread}: ${error.message}`);
      }
    }
  }

  async discard(user, id) {
    this.#mustEdit(user);
    const review = this.#visible(user, id);
    this.#mustBeIdle(review);
    await this.#discard(review, { id: user.id, name: user.name });
    return this.view(review);
  }

  async #discard(review, by, notice = null) {
    for (const round of review.rounds) this.comments.reopen(`${review.id}/${round.n}`);
    review.status = 'discarded';
    review.discardedBy = by;
    if (notice) review.notice = notice;
    this.#save(review);
    const site = this.sites.get(review.site);
    if (site) {
      if (review.staged) await this.#deleteBranch(site, review, 'discarding');
      else {
        review.tidied = now();
        this.#save(review);
      }
      await G.removeWorktree(site, this.#gitReview(site, review));
    }
  }

  // Deletes the review's branch on origin; on failure, housekeep() tries again.
  async #deleteBranch(site, review, after) {
    try {
      await G.deleteReviewBranch(site, review);
      review.tidied = now();
      this.#save(review);
    } catch (error) {
      this.log(`deleting ${review.branch} after ${after} failed (housekeeping tries again): ${error.message}`);
    }
  }

  // ---- housekeeping (at start and with every poll) ----

  // Closed reviews: the branch left on origin by a failed delete is removed,
  // and a leftover worktree with it. Only a branch still at the commit this
  // server pushed is deleted: one that moved on is someone else's now, and a
  // branch that is a publish's result (publish = "branch") is never touched.
  // Open reviews: their idleness is brought up to date, and with
  // [review] expire_days one idle that long is discarded.
  async housekeep() {
    for (const review of [...this.#all().values()]) {
      try {
        if (review.status === 'open') await this.#watchIdle(review);
        else await this.#tidy(review);
      } catch (error) {
        this.log(`housekeeping ${review.id}: ${error.message}`);
      }
    }
  }

  async #tidy(review) {
    if (review.tidied) return;
    const site = this.sites.get(review.site);
    if (!site) return; // the site is gone from the settings: nothing to reach
    // Reviews published as a branch before keptBranch existed say so in their notice.
    if (review.keptBranch || (review.status === 'accepted' && /^Pushed as branch /.test(review.notice ?? ''))) {
      review.tidied = now();
      this.#save(review);
      return;
    }
    if (fs.existsSync(this.#worktree(site, review))) await G.removeWorktree(site, this.#gitReview(site, review));
    if (review.staged) {
      const head = await G.remoteHead(site, review.branch);
      if (head && head === review.staged.commit) {
        await G.deleteReviewBranch(site, review);
        this.log(`housekeeping: deleted ${review.branch} of the ${review.status} review ${review.id}`);
      } else if (head) {
        this.log(`housekeeping: left ${review.branch} of ${review.id}: it moved on to ${head.slice(0, 12)} after this server pushed it`);
      }
    }
    review.tidied = now();
    this.#save(review);
  }

  async #watchIdle(review) {
    const activity = this.comments.lastActivity(review.id);
    const since = [review.updatedAt, activity].filter(Boolean).sort().at(-1);
    this.#idleSince.set(review.id, since);
    const { expireDays } = this.#limits();
    const { idleDays } = this.#idle(review);
    if (!expireDays || idleDays < expireDays) return;
    if (review.running || review.queued || review.publishing) return;
    this.log(`housekeeping: discarding ${review.id} of ${review.site}, idle for ${idleDays} days`);
    await this.#discard(review, PAGEPOLISH, `Discarded automatically after ${idleDays} idle days.`);
  }

  async diff(user, id) {
    const review = this.#visible(user, id);
    if (review.status !== 'open') throw new ReviewError(409, `This review is ${review.status}`);
    const site = this.sites.get(review.site);
    if (!site?.dir) throw new ReviewError(409, 'The site is not available right now');
    let dir;
    try {
      dir = await this.#ensureWorktree(site, review);
    } catch (error) {
      this.log(`the worktree of ${review.id} cannot be rebuilt: ${error.message}`);
      throw new ReviewError(409, "The review's working copy is missing and cannot be rebuilt");
    }
    return G.diffSince(dir, review.base, site.dir);
  }

  // ---- after a restart ----

  // A missing worktree is rebuilt (a lost volume); a round left running
  // failed (its threads open again, the worktree reset); a publish left half
  // done is undone and can be retried.
  async recover() {
    for (const review of this.#all().values()) {
      if (review.status !== 'open') continue;
      const site = this.sites.get(review.site);
      const dir = site && this.#worktree(site, review);
      if (dir && !fs.existsSync(dir)) {
        await this.#ensureWorktree(site, review).catch((error) => {
          this.log(`the worktree of ${review.id} cannot be rebuilt: ${error.message}`);
          review.notice = "The review's working copy was lost and could not be rebuilt; discard it and send the threads again.";
          this.#save(review);
        });
      }
      if (!(review.running || review.publishing)) continue;
      const exists = Boolean(dir && fs.existsSync(dir));
      if (review.running) {
        for (const round of review.rounds.filter((r) => r.status === 'running')) {
          Object.assign(round, { status: 'failed', error: 'server restarted during the round', finishedAt: now() });
          this.#undoSend(review, round);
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
