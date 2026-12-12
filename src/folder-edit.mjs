// Folder pages edited in place (spec 6.6): a page's open threads go to the
// agent with a copy of the page and the files it uses, and what it changed is
// written back over WebDAV at once, each original first copied next to its
// file under a dated name (the undo). Nobody sees the edit before it is live,
// so it is written only if the agent changed nothing but those files, the
// fixed check (isRisky) finds nothing, and the reviewer agrees as
// [review] folder says. Otherwise nothing is written and the threads stay
// open. The last job per page is kept in the state repository at
// folder-edits/<encodeURIComponent(page)>.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildPrompt, parseReplies } from './agent/prompt.mjs';
import { askReviewer, riskyPaths, textChanges } from './agent/review.mjs';
import { PreconditionFailed, WebDavError } from './webdav.mjs';
import { CHANGED_FILE_MAX, diffWorkdir, readRegular } from './workdir.mjs';

export class FolderEditError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const SCOPE = 'folder';
// Besides the page itself: the page is the only HTML file an edit may change.
const ASSETS = new Set(['.css', '.js', '.svg', '.txt']);
const PAGE = /\.html?$/i;
const RULES_FILES = ['PAGEPOLISH.md', 'PAGES.md'];
const BACKUP_TRIES = 20;
const NAME_MAX = 240; // the job file's name, below the usual 255
const RISKY = 'adds or changes scripts, frames or event handlers; make that change by hand';
const RESTARTED = 'The server restarted during the edit. Check the page, then send again.';
const now = () => new Date().toISOString();

// ---- the files a page uses ----

const ATTRIBUTE = /(?<=[\s"'/])(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`=]+))/gi;
const STYLE_ELEMENT = /<style\b[^>]*>([\s\S]*?)(?:<\/style\s*>|$)/gi;
const STYLE_ATTRIBUTE = /(?<=[\s"'/])style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"')]*))\s*\)/gi;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const NAMED = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

const values = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
const unescape = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|quot|apos|lt|gt));/gi, (m, hex, dec, name) => {
  if (name) return NAMED[name.toLowerCase()];
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

// `ref` resolved against the folder `base` (its segments), or null for a
// reference elsewhere: another origin or the root, above `base`, through a
// dotfile, or with an empty segment.
function resolveRef(base, ref) {
  const target = ref.trim();
  if (!target || target.startsWith('#') || target.startsWith('/') || target.startsWith('\\') || SCHEME.test(target)) return null;
  const out = [...base];
  for (const raw of target.split(/[?#]/, 1)[0].split(/[/\\]/)) {
    let segment;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment === '.') continue;
    if (segment === '..') {
      if (out.length <= base.length) return null;
      out.pop();
    } else if (!segment || segment.startsWith('.') || /[/\\\0]/.test(segment)) {
      return null;
    } else {
      out.push(segment);
    }
  }
  return out.length > base.length ? out.join('/') : null;
}

// The page itself and the assets it references (relative src=, href= and
// CSS url() in <style> and style=) in its folder or below. Other pages it
// links to or frames are not among them: an edit changes only the page it
// was sent from.
export function referencedFiles(html, pageRel) {
  const base = pageRel.split('/').slice(0, -1);
  // Attribute values carry character references; <style> text does not.
  const refs = [
    ...values(html, ATTRIBUTE).map(unescape),
    ...values(html, STYLE_ELEMENT).flatMap((css) => values(css, CSS_URL)),
    ...values(html, STYLE_ATTRIBUTE).flatMap((css) => values(unescape(css), CSS_URL)),
  ];
  const files = new Set([pageRel]);
  for (const ref of refs) {
    const rel = resolveRef(base, ref);
    if (rel && ASSETS.has(path.posix.extname(rel).toLowerCase())) files.add(rel);
  }
  return [...files];
}

// ---- backups ----

const pad = (n) => String(n).padStart(2, '0');

// The name of the `n`th backup of `rel` taken at `date` (local time), next to
// it: "angebot.html" → "angebot.2026-12-11-1051.html", the second "…-1051-2.html".
export function backupName(rel, date, n = 1) {
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${n > 1 ? `-${n}` : ''}`;
  const slash = rel.lastIndexOf('/');
  const dir = rel.slice(0, slash + 1);
  const name = rel.slice(slash + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${dir}${name.slice(0, dot)}.${stamp}${name.slice(dot)}` : `${dir}${name}.${stamp}`;
}

const listed = (rels) => (rels.length > 5 ? `${rels.slice(0, 5).join(', ')}, …` : rels.join(', '));
const reasonOf = (verdict) => String(verdict.reason ?? '').trim().replace(/[.\s]+$/, '') || 'no reason given';

export class FolderEdits {
  #running = new Map(); // page -> its job, while queued or running
  #active = new Set();

  // `webdav` is a function: the folder may change with the settings.
  constructor({ webdav, comments, agent, reviewer, state, settings, stagingDir, now: clock = () => new Date(), log = (m) => console.error(`[folder] ${m}`) }) {
    this.webdav = webdav;
    this.comments = comments;
    this.agent = agent;
    this.reviewer = reviewer;
    this.state = state;
    this.settings = settings;
    this.stagingDir = stagingDir;
    this.clock = clock;
    this.log = log;
    // A job's staging copy lives only while the job runs: anything here is left from a crash.
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }

  #file(page) {
    const name = encodeURIComponent(page);
    if (!PAGE.test(page) || name.length > NAME_MAX) throw new FolderEditError(400, 'Not a page of the folder');
    return `folder-edits/${name}.json`;
  }

  #save(job) {
    this.state.writeJson(this.#file(job.page), job);
  }

  // The page's last job, or null. One that a restart interrupted reads as failed.
  status(page) {
    const file = this.#file(page);
    const job = this.#running.get(page) ?? this.state.readJson(file, null);
    if (job && !this.#running.has(page) && (job.status === 'queued' || job.status === 'running')) {
      return { ...job, status: 'failed', message: RESTARTED };
    }
    return job && { ...job };
  }

  // Queues a job for the page's open threads and returns it at once.
  send(user, page) {
    if (!user.roles?.edit) throw new FolderEditError(403, 'Editing is not allowed for this account');
    this.#file(page);
    if (this.#running.has(page)) throw new FolderEditError(409, 'The polisher is already working on this page');
    const threads = this.comments.openThreads(SCOPE).filter((t) => t.page === page);
    if (!threads.length) throw new FolderEditError(409, 'There are no open threads to send');
    const job = {
      id: crypto.randomBytes(5).toString('hex'), page, status: 'queued', requester: { id: user.id, name: user.name },
      files: [], backups: {}, message: '', startedAt: now(), finishedAt: null,
    };
    this.#running.set(page, job);
    this.#save(job);
    const done = this.agent.exclusive(() => this.#run(job, threads))
      .catch((error) => this.log(`the edit of ${page} failed: ${error.stack ?? error}`))
      .finally(() => {
        this.#active.delete(done);
        if (this.#running.get(page) === job) this.#running.delete(page);
      });
    this.#active.add(done);
    return { ...job };
  }

  // Resolves once no job is queued or running.
  async idle() {
    while (this.#active.size) await Promise.all([...this.#active]);
  }

  // ---- a job (inside the agent's exclusive section) ----

  async #run(job, threads) {
    job.status = 'running';
    this.#save(job);
    const staging = path.join(this.stagingDir, job.id);
    let work = null;
    const finish = (status, message) => Object.assign(job, { status, message });
    try {
      if (!this.agent.ready) return finish('failed', `The polisher is not available (${this.agent.reason ?? 'unknown reason'}).`);
      const webdav = this.webdav();
      if (!webdav) return finish('failed', 'No folder is configured.');

      const originals = await this.#fetch(webdav, job.page);
      if (!originals.has(job.page)) return finish('failed', 'The page is not in the folder any more.');
      if ([...originals.values()].some((f) => !f.etag)) {
        return finish('failed', 'The folder sends no ETags, so an edit cannot be written safely.');
      }
      await this.#stage(staging, originals);
      const prepared = await this.agent.prepare({ from: staging, files: [...originals.keys()] });
      work = prepared.dir;
      const prompt = buildPrompt({
        target: { kind: 'page', name: job.page },
        round: 1,
        threads: threads.map(({ page, comment }) => ({ id: comment.id, page, comment })),
        siteRules: await this.#rules(webdav, job.page),
      });
      const result = await this.agent.run({ workdir: work, prompt, sessionId: null, runName: `folder-${job.id}` });
      if (result.error || result.stopReason !== 'end_turn') {
        this.log(`the agent did not finish the edit of ${job.page}: ${result.error ?? result.stopReason}`);
        return finish('failed', 'The polisher did not finish; nothing was changed.');
      }

      const diff = await diffWorkdir(work, prepared.snapshot, staging);
      if (diff.limit) return finish('refused', `The polisher changed too much (${diff.limit}); nothing was changed.`);
      const others = [...diff.added, ...diff.deleted, ...diff.dotfiles, ...diff.special];
      if (others.length) {
        return finish('refused', `The polisher created, deleted or touched files it may not (${listed(others)}); nothing was changed.`);
      }
      const after = new Map();
      for (const rel of diff.modified) after.set(rel, await readRegular(path.join(work, rel), CHANGED_FILE_MAX));
      await this.agent.discard(work);
      work = null;

      job.files = diff.modified;
      if (!diff.modified.length) {
        this.#answer(threads, result.text);
        return finish('done', 'The polisher changed nothing.');
      }
      const before = new Map(diff.modified.map((rel) => [rel, originals.get(rel).body]));
      const changes = textChanges(diff.modified, before, after);
      if (riskyPaths(changes).length) return finish('refused', RISKY);
      const { refusal, warning } = await this.#review(changes);
      if (refusal) return finish('refused', refusal);

      // Every backup before the first write: a write can always be undone.
      const date = this.clock();
      try {
        for (const rel of diff.modified) job.backups[rel] = await this.#backup(webdav, rel, date);
      } catch (error) {
        this.log(`a backup for the edit of ${job.page} failed: ${error.message}`);
        return finish('failed', 'A backup could not be made; nothing was changed.');
      }
      this.#save(job);
      const problem = await this.#write(webdav, diff.modified, originals, after);
      if (problem) return finish(problem.status, problem.message);
      for (const rel of new Set([job.page, ...diff.modified])) webdav.invalidate(rel);
      this.#answer(threads, result.text);
      const names = Object.values(job.backups).map((b) => path.posix.basename(b)).join(', ');
      return finish('done', [`Published. Backup: ${names}.`, warning].filter(Boolean).join(' '));
    } catch (error) {
      this.log(`the edit of ${job.page} failed: ${error.message}`);
      finish('failed', error instanceof WebDavError
        ? 'The folder could not be reached; nothing was changed.'
        : 'The edit failed; nothing was changed. Details are in the server log.');
    } finally {
      if (work) await this.agent.discard(work);
      await fs.promises.rm(staging, { recursive: true, force: true }).catch((e) => this.log(`cannot remove ${staging}: ${e.message}`));
      job.finishedAt = now();
      this.#save(job);
    }
  }

  // The page and the files it uses, read fresh from the folder (the cache
  // could hold an older ETag). Files that do not exist are left out.
  async #fetch(webdav, page) {
    const files = new Map();
    const get = async (rel) => {
      webdav.invalidate(rel);
      return webdav.get(rel);
    };
    const main = await get(page);
    if (!main) return files;
    files.set(page, main);
    for (const rel of referencedFiles(main.body.toString('utf8'), page).slice(1)) {
      const file = await get(rel);
      if (file) files.set(rel, file);
    }
    return files;
  }

  // A private copy of the files, for agent.prepare to copy from.
  async #stage(dir, files) {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const [rel, { body }] of files) {
      const target = path.join(dir, ...rel.split('/'));
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(target, body, { flag: 'wx', mode: 0o600 });
    }
  }

  // The rules file of the page's folder, given to the agent in its prompt only.
  async #rules(webdav, page) {
    const dir = page.slice(0, page.lastIndexOf('/') + 1);
    for (const name of RULES_FILES) {
      const file = await webdav.get(`${dir}${name}`);
      if (file) return file.body.toString('utf8');
    }
    return '';
  }

  // What [review] folder makes of the reviewer's verdict: a refusal message
  // ("refuse"), a warning for the job's message ("warn"), or neither.
  async #review(changes) {
    const mode = this.settings().review.folder;
    if (mode === 'off') return {};
    const verdict = await askReviewer(this.reviewer, changes);
    if (verdict.error) this.log(`the reviewer could not check a folder edit: ${verdict.error}`);
    else if (verdict.verdict === 'allow') return {};
    if (mode === 'refuse') {
      return {
        refusal: verdict.error
          ? 'the reviewer could not check this change. Make that change by hand.'
          : `the reviewer refused: ${reasonOf(verdict)}. Make that change by hand.`,
      };
    }
    return { warning: verdict.error ? 'reviewer: could not check this change' : `reviewer: ${reasonOf(verdict)}` };
  }

  // Copies `rel` to its first free backup name; the server refuses to overwrite.
  async #backup(webdav, rel, date) {
    for (let n = 1; n <= BACKUP_TRIES; n++) {
      const name = backupName(rel, date, n);
      try {
        await webdav.copy(rel, name);
        return name;
      } catch (error) {
        if (!(error instanceof PreconditionFailed)) throw error;
      }
    }
    throw new Error(`no free backup name for ${rel}`);
  }

  // Writes each file over the version that was read. On the first refusal or
  // error, the files written so far get their original back, and on an error
  // other than 412 the failing file too (the server may have written it
  // before the answer was lost). Null when all was written, else
  // { status, message }.
  async #write(webdav, files, originals, after) {
    const written = [];
    for (const rel of files) {
      try {
        await webdav.put(rel, after.get(rel), originals.get(rel).etag);
        written.push(rel);
      } catch (error) {
        const conflict = error instanceof PreconditionFailed;
        if (!conflict) this.log(`writing ${rel} failed: ${error.message}`);
        const lost = [];
        for (const done of conflict ? written : [...written, rel]) {
          try {
            await webdav.put(done, originals.get(done).body, null, { force: true });
          } catch (e) {
            this.log(`putting back ${done} failed: ${e.message}`);
            lost.push(done);
          }
        }
        const what = conflict ? `${rel} was changed in the folder meanwhile` : `Writing ${rel} to the folder failed`;
        if (lost.length) {
          return {
            status: conflict ? 'conflict' : 'failed',
            message: `${what}, and ${listed(lost)} could not be put back: the edit may be partly written; the backup is next to it.`,
          };
        }
        return conflict
          ? { status: 'conflict', message: `${what}, so the edit was not written. Send again to retry.` }
          : { status: 'failed', message: `${what}, so the edit was not written.` };
      }
    }
    return null;
  }

  // The agent's answer to each thread (or its whole answer where it did not
  // keep to one section per thread), and the thread resolved.
  #answer(threads, text) {
    const ids = threads.map((t) => t.comment.id);
    const replies = parseReplies(text, ids);
    for (const id of ids) {
      try {
        this.comments.answer(SCOPE, id, (replies ? replies.get(id) : text.trim()) || 'Done.', { resolve: true });
      } catch (error) {
        this.log(`cannot answer ${SCOPE}/${id}: ${error.message}`);
      }
    }
  }
}
