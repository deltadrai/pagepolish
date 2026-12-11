// The git sites: one clone of the default branch per site, kept current by
// syncAll(). A site whose clone or fetch fails keeps `error` set (and is
// answered with 503) until a later sync succeeds; nothing here throws.
import fs from 'node:fs';
import path from 'node:path';
import { defaultBranch, ensureClone, findSiteDir, git, redact, syncLive } from './git.mjs';

const DEFAULT_SITE_DIRS = ['pages', 'page', 'site', 'www'];

export class Sites {
  #sitesDir;
  #siteDirs;
  #log;
  #sites = new Map(); // name -> SiteState
  #config = new Map(); // name -> { branch, dir } as written in the settings
  #logged = new Map(); // name -> the last error message that was logged

  // `dataDir` is the server's directory; the clones live in <dataDir>/sites/<name>.
  constructor({ dataDir, siteDirs = DEFAULT_SITE_DIRS, log = (m) => console.error(`[sites] ${m}`) }) {
    this.#sitesDir = path.join(path.resolve(dataDir), 'sites');
    this.#siteDirs = siteDirs;
    this.#log = log;
  }

  get(name) {
    return this.#sites.get(name) ?? null;
  }

  list() {
    return [...this.#sites.values()];
  }

  // Clones new sites, forgets (and deletes) removed or re-pointed ones, keeps
  // the rest. `sites` is settings.sites.
  async apply(sites) {
    const wanted = new Map(sites.map((s) => [s.name, s]));
    for (const [name, site] of this.#sites) {
      const conf = wanted.get(name);
      if (conf && conf.git === site.url && conf.branch === this.#config.get(name).branch) continue;
      this.#sites.delete(name);
      this.#config.delete(name);
      this.#logged.delete(name);
      fs.rmSync(site.root, { recursive: true, force: true });
    }
    // Clones left by sites that were removed while the server was down.
    for (const entry of fs.existsSync(this.#sitesDir) ? fs.readdirSync(this.#sitesDir) : []) {
      if (!wanted.has(entry)) fs.rmSync(path.join(this.#sitesDir, entry), { recursive: true, force: true });
    }

    const added = [];
    for (const conf of sites) {
      const known = this.#sites.get(conf.name);
      if (known) {
        known.publish = conf.publish;
        const kept = this.#config.get(conf.name);
        if (kept.dir !== conf.dir) {
          kept.dir = conf.dir;
          if (known.head !== null) this.#relocate(known);
        }
        continue;
      }
      const root = path.join(this.#sitesDir, conf.name);
      const site = {
        name: conf.name, url: conf.git, branch: null, dir: null, publish: conf.publish,
        root, repoDir: path.join(root, 'repo'), worktreesDir: path.join(root, 'worktrees'),
        siteDir: null, head: null, error: null,
      };
      this.#sites.set(conf.name, site);
      this.#config.set(conf.name, { branch: conf.branch, dir: conf.dir });
      added.push(site);
    }
    await Promise.all(added.map((site) => this.#refresh(site)));
  }

  async syncAll() {
    await Promise.all(this.list().map((site) => this.#refresh(site)));
  }

  // Brings one site up to date now; throws when its remote could not be read.
  async sync(name) {
    const site = this.get(name);
    if (!(await this.#refresh(site))) throw new Error(site.error);
  }

  // False when the clone or fetch failed.
  async #refresh(site) {
    let problem = null;
    try {
      if (site.head === null) problem = await this.#prepare(site);
      else site.head = (await syncLive(site)).head;
    } catch (error) {
      // A clone that was served before stays served (siteDir is kept); only
      // `error` records that it is not current.
      this.#fail(site, error.message);
      return false;
    }
    this.#relocate(site);
    if (problem && !site.error) this.#fail(site, problem);
    return true;
  }

  #relocate(site) {
    try {
      this.#locate(site);
      site.error = null;
      this.#logged.delete(site.name);
    } catch (error) {
      this.#fail(site, error.message);
    }
  }

  // Returns a problem to report, when the site could be set up from a clone
  // of an earlier run although the remote could not be asked.
  async #prepare(site) {
    let problem = null;
    site.branch = this.#config.get(site.name).branch;
    if (site.branch === null) {
      try {
        site.branch = await defaultBranch(site.url);
      } catch (error) {
        site.branch = await this.#clonedBranch(site).catch(() => null);
        if (site.branch === null) throw error;
        problem = error.message;
      }
    }
    await this.#dropStaleClone(site);
    await ensureClone(site);
    site.head = (await git(['rev-parse', 'HEAD'], site.repoDir)).trim();
    return problem;
  }

  async #clonedBranch(site) {
    return (await git(['symbolic-ref', '--short', 'HEAD'], site.repoDir)).trim();
  }

  // A clone from an earlier run is kept only if it is of this very remote and branch.
  async #dropStaleClone(site) {
    if (!fs.existsSync(path.join(site.repoDir, '.git'))) return;
    try {
      const origin = (await git(['remote', 'get-url', 'origin'], site.repoDir)).trim();
      const branch = await this.#clonedBranch(site);
      if (origin === site.url && branch === site.branch) return;
    } catch { /* unreadable: start over */ }
    fs.rmSync(site.root, { recursive: true, force: true });
  }

  // Sets dir and siteDir, or throws why the site has no folder to serve.
  #locate(site) {
    const wanted = this.#config.get(site.name).dir;
    const dir = wanted === null ? findSiteDir(site.repoDir, this.#siteDirs) : path.normalize(wanted);
    const abs = dir === null ? null : path.join(site.repoDir, dir);
    site.dir = null;
    site.siteDir = null;
    if (dir === null) throw new Error(`no site folder (${this.#siteDirs.map((d) => `${d}/`).join(' ')})`);
    if (path.isAbsolute(dir) || dir === '..' || dir.startsWith(`..${path.sep}`) || !isDirectory(abs)) {
      throw new Error(`site folder "${wanted}" does not exist in the repository`);
    }
    // A symlinked folder must not lead out of the clone either.
    const inside = path.relative(fs.realpathSync(site.repoDir), fs.realpathSync(abs));
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
      throw new Error(`site folder "${dir}" leads out of the repository`);
    }
    site.dir = dir;
    site.siteDir = abs;
  }

  // One log line per distinct problem: a remote that stays down does not fill
  // the log on every poll. A success re-arms it.
  #fail(site, message) {
    site.error = redact(message);
    if (this.#logged.get(site.name) === site.error) return;
    this.#logged.set(site.name, site.error);
    this.#log(`${site.name}: ${site.error}`);
  }
}

function isDirectory(abs) {
  try {
    return fs.statSync(abs).isDirectory();
  } catch {
    return false;
  }
}
