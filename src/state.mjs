// The state repository: one git repository holding pagepolish.toml (edited by
// admins), comments/ and reviews/ (written by the server). Writes land on disk
// at once; commits and pushes are batched in the background, so nobody waits
// on the network. All git work is serialised, so flush() and pull() never
// overlap.
import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.mjs';

const SETTINGS_FILE = 'pagepolish.toml';
const PUSH_ATTEMPTS = 3;

export class StateRepo {
  constructor({ url, dir, pushSeconds }) {
    this.url = url;
    this.dir = path.resolve(dir);
    this.pushSeconds = pushSeconds;
    this.dirty = false;
    this.chain = Promise.resolve();
    this.timer = null;
    this.lastReport = null;
    this.tmpCounter = 0;
    // True while a git operation owns the working tree. Writes made meanwhile
    // wait in `pending` (abs path -> JSON text) and reach the disk when it ends.
    this.busy = false;
    this.pending = new Map();
  }

  // ---- files ----

  #abs(rel) {
    const abs = path.resolve(this.dir, String(rel));
    const inside = path.relative(this.dir, abs);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || inside.split(path.sep)[0] === '.git') {
      throw new Error(`path "${rel}" is outside the state repository`);
    }
    return abs;
  }

  readJson(rel, fallback) {
    const abs = this.#abs(rel);
    if (this.pending.has(abs)) return JSON.parse(this.pending.get(abs));
    try {
      return JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw error;
    }
  }

  // Atomic and private. The temporary file lives inside .git, so a commit that
  // runs in parallel can never pick up a half-written file. While git is
  // working on the tree (a rebase would refuse, or an abort would discard, a
  // file that changes under it) the write is held back and readJson/list
  // already serve it; it reaches the disk the moment the git step ends.
  writeJson(rel, value) {
    const abs = this.#abs(rel);
    const text = JSON.stringify(value, null, 2) + '\n';
    this.dirty = true;
    if (this.busy) this.pending.set(abs, text);
    else this.#writeFile(abs, text);
  }

  #writeFile(abs, text) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = path.join(this.dir, '.git', `write-${process.pid}-${this.tmpCounter++}.tmp`);
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, abs);
  }

  #applyPending() {
    for (const [abs, text] of this.pending) {
      try {
        this.#writeFile(abs, text);
        this.pending.delete(abs);
      } catch (error) {
        this.#report(`could not write ${path.relative(this.dir, abs)}, will retry: ${error.message}`);
      }
    }
  }

  // Names in a directory of the repository (files and directories), sorted.
  list(relDir) {
    const abs = this.#abs(relDir);
    const names = new Set();
    try {
      for (const name of fs.readdirSync(abs)) names.add(name);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    for (const file of this.pending.keys()) {
      const inside = path.relative(abs, file);
      if (!inside.startsWith('..') && !path.isAbsolute(inside)) names.add(inside.split(path.sep)[0]);
    }
    return [...names].sort();
  }

  settingsText() {
    try {
      return fs.readFileSync(path.join(this.dir, SETTINGS_FILE), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  // ---- git ----

  #run(fn) {
    const run = this.chain.then(async () => {
      this.busy = true;
      try {
        return await fn();
      } finally {
        this.busy = false;
        this.#applyPending();
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  // One log line per distinct problem: a remote that stays down does not fill
  // the log on every poll. Success re-arms it.
  #report(message) {
    if (message === this.lastReport) return;
    this.lastReport = message;
    console.error(`[state] ${message}`);
  }

  #git(args) {
    return git(args, this.dir);
  }

  async #ok(args) {
    try {
      await this.#git(args);
      return true;
    } catch {
      return false;
    }
  }

  #hasHead() {
    return this.#ok(['rev-parse', '--verify', '-q', 'HEAD']);
  }

  async #branch() {
    return (await this.#git(['symbolic-ref', '--short', 'HEAD'])).trim();
  }

  // True when local commits exist that the remote branch does not have.
  async #hasUnpushed() {
    if (!(await this.#hasHead())) return false;
    const remote = `origin/${await this.#branch()}`;
    if (!(await this.#ok(['rev-parse', '--verify', '-q', `refs/remotes/${remote}`]))) return true;
    return Number((await this.#git(['rev-list', '--count', `${remote}..HEAD`])).trim()) > 0;
  }

  // Commits everything that changed on disk. Returns whether a commit was made.
  async #commitPending() {
    await this.#git(['add', '-A']);
    const staged = (await this.#git(['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean);
    if (!staged.length) return false;
    await this.#git(['commit', '-q', '-m', `state: ${staged.length} changes`]);
    return true;
  }

  // Brings origin's branch in, with local commits replayed on top. Local
  // writes are committed first rather than stashed, so a pull can never lose
  // them (a stash pop could conflict, a commit cannot disappear).
  async #pullNow() {
    if (await this.#commitPending()) this.dirty = true;
    await this.#git(['fetch', 'origin']);
    const branch = await this.#branch();
    if (!(await this.#ok(['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`]))) return; // empty remote
    if (!(await this.#hasHead())) {
      await this.#git(['merge', '--ff-only', `origin/${branch}`]);
      return;
    }
    try {
      await this.#git(['rebase', `origin/${branch}`]);
    } catch (error) {
      await this.#git(['rebase', '--abort']).catch(() => {});
      throw error;
    }
  }

  async open() {
    if (fs.existsSync(path.join(this.dir, '.git'))) {
      await this.#git(['remote', 'set-url', 'origin', this.url]);
      await this.pull();
    } else {
      fs.mkdirSync(path.dirname(this.dir), { recursive: true });
      // init.defaultBranch only matters for an empty remote that does not say what its HEAD is.
      await git(['-c', 'init.defaultBranch=main', 'clone', '-q', this.url, this.dir], path.dirname(this.dir));
    }
    const untracked = (await this.#git(['status', '--porcelain'])).trim() !== '';
    this.dirty = untracked || (await this.#hasUnpushed());
  }

  // Never throws: with the remote down the local state stays in force.
  pull() {
    return this.#run(async () => {
      const before = this.settingsText();
      try {
        await this.#pullNow();
        this.lastReport = null;
      } catch (error) {
        this.#report(`pull failed, keeping local state: ${error.message}`);
        return { settingsChanged: false };
      }
      return { settingsChanged: before !== this.settingsText() };
    });
  }

  // Pushes HEAD; a rejection (an admin pushed meanwhile) is rebased and retried.
  async #push() {
    const branch = await this.#branch();
    let last;
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
      try {
        await this.#git(['push', 'origin', `HEAD:refs/heads/${branch}`]);
        this.lastReport = null;
        return true;
      } catch (error) {
        last = error;
      }
      try {
        await this.#pullNow();
      } catch (error) {
        this.#report(`push failed, will retry at the next flush: ${error.message}`);
        return false;
      }
    }
    this.#report(`push rejected ${PUSH_ATTEMPTS} times, giving up until the next flush: ${last.message}`);
    return false;
  }

  flush() {
    return this.#run(async () => {
      if (!this.dirty) return { pushed: false };
      this.dirty = false; // a write during the flush sets it again
      try {
        await this.#commitPending();
        if (!(await this.#hasUnpushed())) return { pushed: false };
        const pushed = await this.#push();
        if (!pushed) this.dirty = true;
        return { pushed };
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.flush().catch((error) => this.#report(`flush failed: ${error.message}`));
    }, this.pushSeconds * 1000);
    this.timer.unref();
  }

  async close() {
    clearInterval(this.timer);
    this.timer = null;
    try {
      await this.flush();
      await this.flush(); // picks up a write that was held back during the first
    } catch (error) {
      this.#report(`final flush failed: ${error.message}`);
    }
  }
}
