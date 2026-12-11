// The agent's throwaway workdir: a copy of what it may edit, made by the
// server and compared with the snapshot afterwards. The agent runs as another
// uid in the same group, so directories are 2770 and files 0660. Symlinks and
// other special files are never followed, neither in the source nor in the
// workdir the agent hands back.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

const DIR_MODE = 0o2770;
const FILE_MODE = 0o660;

const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');
const hidden = (rel) => rel.split('/').some((segment) => segment.startsWith('.'));

// The bytes of a regular file, never through a symlink at the last component.
async function readRegular(abs) {
  const handle = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`not a regular file: ${abs}`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function makeDir(abs) {
  await fs.mkdir(abs, { recursive: true });
  await fs.chmod(abs, DIR_MODE);
}

// Every regular file below `root` (relative, "/"-separated), skipping
// dotfiles, dot-directories, symlinks and other special files.
async function siteFiles(root, rel = '') {
  const out = [];
  for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await siteFiles(root, child));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

// `rel` checked as a file inside `from` whose every directory on the way is a
// real directory (no symlinked parent leads elsewhere).
async function checkListed(from, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) throw new Error(`not a relative path: ${JSON.stringify(rel)}`);
  const segments = rel.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..') || hidden(rel)) throw new Error(`not allowed in a workdir: ${rel}`);
  for (let i = 1; i < segments.length; i++) {
    const stat = await fs.lstat(path.join(from, ...segments.slice(0, i)));
    if (!stat.isDirectory()) throw new Error(`not a directory: ${segments.slice(0, i).join('/')}`);
  }
  return rel;
}

// Copies `from` (all files except dotfiles, or only `files`) into a new
// directory under `base`. Returns it and the sha1 of every copied file.
export async function prepareWorkdir({ base, from, files }) {
  const list = files === null || files === undefined
    ? await siteFiles(from)
    : await Promise.all(files.map((rel) => checkListed(from, rel)));
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'w-'));
  await fs.chmod(dir, DIR_MODE);
  const snapshot = new Map();
  try {
    for (const rel of list) {
      const data = await readRegular(path.join(from, rel));
      const target = path.join(dir, rel);
      const parent = path.dirname(rel);
      if (parent !== '.') await makeDir(path.join(dir, parent));
      await fs.writeFile(target, data, { flag: 'wx', mode: FILE_MODE });
      await fs.chmod(target, FILE_MODE);
      snapshot.set(rel, sha1(data));
    }
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true });
    throw err;
  }
  return { dir, snapshot };
}

const unreadable = (err) => err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'ELOOP';

// What changed in `dir` against `snapshot`. Dotfiles and dot-directories go
// into `dotfiles` (not looked into), anything neither a regular file nor a
// directory (symlink, fifo, socket, device) or unreadable into `special`.
export async function diffWorkdir(dir, snapshot) {
  const result = { modified: [], added: [], deleted: [], dotfiles: [], special: [] };
  const seen = new Set();
  async function walk(rel) {
    let entries;
    try {
      entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
    } catch (err) {
      if (!unreadable(err) || !rel) throw err;
      result.special.push(rel);
      return;
    }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.')) {
        result.dotfiles.push(child);
      } else if (entry.isDirectory()) {
        await walk(child);
      } else if (!entry.isFile()) {
        result.special.push(child);
      } else {
        let data;
        try {
          data = await readRegular(path.join(dir, child));
        } catch (err) {
          if (!unreadable(err)) throw err;
          result.special.push(child);
          continue;
        }
        seen.add(child);
        if (!snapshot.has(child)) result.added.push(child);
        else if (snapshot.get(child) !== sha1(data)) result.modified.push(child);
      }
    }
  }
  await walk('');
  for (const rel of snapshot.keys()) if (!seen.has(rel)) result.deleted.push(rel);
  for (const list of Object.values(result)) list.sort();
  return result;
}

// Carried from pages-review: lines that add scripts, frames, handlers or
// external links.
export const RISKY_LINE = /<script|<iframe|<object|<embed|\son[a-z]+\s*=|javascript:|https?:\/\/(?!cdn\.jsdelivr\.net)/i;

// True when a line of `after` that is not in `before` matches RISKY_LINE. The
// leading space lets a handler that starts a line (an attribute on its own
// line) match `\son…=` too.
export function isRisky(before, after) {
  const old = new Set(before.split(/\r?\n/));
  return after.split(/\r?\n/).some((line) => !old.has(line) && RISKY_LINE.test(` ${line}`));
}
