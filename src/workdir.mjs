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
// What changed is read into the server's memory, and the reviewer's diff is
// built from it: a larger file, or what goes past the totals, is refused unread.
export const CHANGED_FILE_MAX = 10 * 1024 * 1024;
const CHANGED_TOTAL_MAX = 50 * 1024 * 1024;
const CHANGED_COUNT_MAX = 500;

const sha1 = (data) => crypto.createHash('sha1').update(data).digest('hex');
const hidden = (rel) => rel.split('/').some((segment) => segment.startsWith('.'));

const tooLarge = (abs) => Object.assign(new Error(`larger than allowed: ${abs}`), { code: 'EFBIG' });

// The bytes of a regular file, never through a symlink at the last component.
// More than `max` bytes (by the opened file's own size) is refused unread,
// with code EFBIG.
export async function readRegular(abs, max = Infinity) {
  const handle = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`not a regular file: ${abs}`);
    if (stat.size > max) throw tooLarge(abs);
    const data = await handle.readFile();
    if (data.length > max) throw tooLarge(abs); // grew while it was read
    return data;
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

const WORKDIR_NAME = /^w-[A-Za-z0-9_-]{16,64}$/;

// A name for a workdir that has to be the same in every round of a review
// (an agent may keep a resumed session's first directory); unguessable like
// mkdtemp's.
export const newWorkdirName = () => `w-${crypto.randomBytes(18).toString('base64url')}`;

// Copies `from` (all files except dotfiles, or only `files`) into a new
// directory under `base`, called `name` if given (anything left there is
// removed first), else a fresh random one. Returns it and the sha1 of every
// copied file.
export async function prepareWorkdir({ base, from, files, name = null }) {
  if (name !== null && !WORKDIR_NAME.test(name)) throw new Error(`invalid workdir name: ${JSON.stringify(name)}`);
  const list = files === null || files === undefined
    ? await siteFiles(from)
    : await Promise.all(files.map((rel) => checkListed(from, rel)));
  await fs.mkdir(base, { recursive: true });
  let dir;
  if (name === null) {
    dir = await fs.mkdtemp(path.join(base, 'w-'));
  } else {
    dir = path.join(base, name);
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir);
  }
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

const unreadable = (err) => ['EACCES', 'EPERM', 'ELOOP', 'EFBIG'].includes(err.code);

// What changed in `dir` against `snapshot`. Dotfiles and dot-directories go
// into `dotfiles` (not looked into), anything neither a regular file nor a
// directory (symlink, fifo, socket, device), unreadable or over
// CHANGED_FILE_MAX into `special`. Once the changed files come to more than
// CHANGED_COUNT_MAX or CHANGED_TOTAL_MAX bytes, every further changed file is
// special too and `limit` says which total was passed (else null). The bytes
// are those of added and modified files and, given `from` (the folder the
// workdir was copied from), what modified files were and the deleted files,
// by their size only: a modified file that was over CHANGED_FILE_MAX is
// special. Files are taken in name order, deleted ones last; an added file's
// size is checked before it is read.
export async function diffWorkdir(dir, snapshot, from = null) {
  const result = { modified: [], added: [], deleted: [], dotfiles: [], special: [], limit: null };
  const seen = new Set();
  let count = 0;
  let total = 0;
  // Whether one more changed file of `size` bytes stays within the totals.
  const sizeIn = async (rel) => (from ? (await fs.lstat(path.join(from, rel))).size : 0);
  const fits = (size) => {
    if (!result.limit && count + 1 > CHANGED_COUNT_MAX) result.limit = `more than ${CHANGED_COUNT_MAX} changed files`;
    if (!result.limit && total + size > CHANGED_TOTAL_MAX) result.limit = `more than ${CHANGED_TOTAL_MAX / 1024 / 1024} MiB of changed files`;
    if (result.limit) return false;
    count += 1;
    total += size;
    return true;
  };
  async function walk(rel) {
    let entries;
    try {
      entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
    } catch (err) {
      if (!unreadable(err) || !rel) throw err;
      result.special.push(rel);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.')) {
        result.dotfiles.push(child);
      } else if (entry.isDirectory()) {
        await walk(child);
      } else if (!entry.isFile()) {
        result.special.push(child);
      } else {
        const added = !snapshot.has(child);
        let data;
        try {
          const { size } = await fs.lstat(path.join(dir, child));
          if (size > CHANGED_FILE_MAX || (added && !fits(size))) {
            result.special.push(child);
            continue;
          }
          data = await readRegular(path.join(dir, child), CHANGED_FILE_MAX);
        } catch (err) {
          if (!unreadable(err)) throw err;
          result.special.push(child);
          continue;
        }
        seen.add(child);
        if (added) {
          result.added.push(child);
        } else if (snapshot.get(child) !== sha1(data)) {
          const was = await sizeIn(child);
          (was <= CHANGED_FILE_MAX && fits(data.length + was) ? result.modified : result.special).push(child);
        }
      }
    }
  }
  await walk('');
  for (const rel of [...snapshot.keys()].filter((r) => !seen.has(r)).sort()) {
    (fits(await sizeIn(rel)) ? result.deleted : result.special).push(rel);
  }
  for (const key of ['modified', 'added', 'deleted', 'dotfiles', 'special']) result[key].sort();
  return result;
}

// Writes changes ({ path, data }: data a Buffer, or null to delete) into
// `dir`, the write-side twin of diffWorkdir. Nothing is written if a path
// would pass through anything but a plain directory, or replace anything but
// a regular file (a symlink committed to the repository the copy skipped);
// that path is returned instead. Null when all was written.
export async function applyChanges(dir, changes) {
  for (const { path: rel } of changes) {
    const segments = rel.split('/');
    for (let i = 1; i <= segments.length; i++) {
      let stat;
      try {
        stat = await fs.lstat(path.join(dir, ...segments.slice(0, i)));
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
      if (i < segments.length ? !stat.isDirectory() : !stat.isFile()) return rel;
    }
  }
  for (const { path: rel, data } of changes) {
    const target = path.join(dir, rel);
    if (data === null) {
      await fs.unlink(target);
    } else {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data);
    }
  }
  return null;
}

// ---- Risky edits: the floor ----
// A small deterministic check under the reviewer agent (src/agent/review.mjs):
// it catches the obvious ways to add code or embed another page, without a
// model. Best effort, NOT a security boundary: it parses no HTML, CSS or URLs,
// so a determined writer gets past it; the reviewer judges the rest (hosts,
// forms, trackers, …). Git rounds carry a warning, folder edits are refused
// (spec 6.6). Linear in the text (the agent writes it).

const SCRIPT_FILE = /\.[cm]?js$/i;
// An element's code: from "<script" to its end tag, or to the end of the text.
const SCRIPT_REGION = /<script\b[\s\S]*?(?:<\/script\s*>|$)/gi;
// Counted in the squashed text: any count going up is risky.
const TOKENS = ['<script', '<iframe', '<frame', '<object', '<embed', 'javascript:'];
// Counted in the collapsed text: a handler attribute starts after whitespace,
// "/" or a quote, so "<section id=" is none.
const HANDLER = /(?<=[\s/"'`])on[a-z]+ ?=/g;
const SPACES = /[\s\u0000-\u001f\u007f-\u009f]+/g;

// Lowercased with numeric character references decoded.
const decode = (text) => text
  .replace(/&#x([0-9a-f]+);?|&#(\d+);?/gi, (m, hex, dec) => {
    const n = hex !== undefined ? parseInt(hex, 16) : Number(dec);
    return n <= 0x10ffff ? String.fromCodePoint(n) : m;
  })
  .toLowerCase();

function count(text, token) {
  let n = 0;
  for (let i = text.indexOf(token); i !== -1; i = text.indexOf(token, i + token.length)) n++;
  return n;
}

function tally(text) {
  const collapsed = decode(text).replace(SPACES, ' ');
  const squashed = collapsed.replaceAll(' ', '');
  return [...TOKENS.map((token) => count(squashed, token)), (collapsed.match(HANDLER) ?? []).length];
}

// Whether the script regions of the two texts differ, in order, in number or content.
function scriptsChanged(before, after) {
  const [b, a] = [before, after].map((text) => text.match(SCRIPT_REGION) ?? []);
  return b.length !== a.length || b.some((region, i) => region !== a[i]);
}

// True when the change of `file` from `before` to `after` changes a script
// file or a script element, or adds a script, frame, object, embed, event
// handler or javascript:.
export function isRisky(file, before, after) {
  if (before === after) return false;
  if (SCRIPT_FILE.test(file)) return true;
  if (scriptsChanged(before, after)) return true;
  const [old, now] = [before, after].map(tally);
  return now.some((n, i) => n > old[i]);
}
