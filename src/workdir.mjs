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

// ---- Risky edits ----
// An edit is risky when it may add or change code that runs in the viewer's
// browser or pulls in something from elsewhere. Git rounds carry a warning,
// folder edits are refused (spec 6.6, 6.8). The check errs on the side of
// "risky": a false alarm costs a manual edit, a miss publishes a script.
// There is no HTML parsing to fool: the text is decoded, lowercased and
// squashed, then risky tokens are counted. Everything here is linear in the
// text (the agent writes it).

const SCRIPT_FILE = /\.[cm]?js$/i;
const SCRIPT_REGION = /<script\b[\s\S]*?(?:<\/script\s*>|$)/gi;

// Counted in the squashed text: any count going up is risky.
export const RISKY_TOKENS = ['<script', '<iframe', '<frame', '<object', '<embed', '<base', '<form', '<meta', '<link', 'srcdoc'];
// A scheme only starts where no scheme character comes before it ("views:" is
// not "ws:"); browsers strip the whitespace and controls squashing deletes.
const SCHEME = String.raw`(?<![a-z0-9+.\-])(?:javascript|vbscript|https?|wss?|ftp):|(?<![a-z0-9+.\-])data:text/html`;
const RISKY_COUNTED = [new RegExp(SCHEME, 'g'), /[/\\]{2}/g]; // "/\" is "//" to a browser

// Compared as a multiset in the collapsed text, so changing a handler's code
// or a link's target counts as adding one.
const TAIL = `[^\\s"'()<>]*`;
const RISKY_TARGETS = [
  /(?<=[\s/"'])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]*)/g,
  new RegExp(`(?:${SCHEME})${TAIL}`, 'g'),
  new RegExp(`[/\\\\]{2}${TAIL}`, 'g'),
];

const NAMED = { colon: ':', tab: '\t', newline: '\n', sol: '/', bsol: '\\', lpar: '(', rpar: ')', quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };
const codePoint = (n, fallback) => (n <= 0x10ffff ? String.fromCodePoint(n) : fallback);

// What a browser may make of the text: character references, percent
// escapes and (with `css`) CSS escapes decoded, lowercased.
function decode(text, css) {
  let t = text
    .replace(/&#x([0-9a-f]+);?|&#(\d+);?|&([a-z]+);/gi, (m, hex, dec, name) => {
      if (name !== undefined) return NAMED[name.toLowerCase()] ?? m;
      return codePoint(hex !== undefined ? parseInt(hex, 16) : Number(dec), m);
    })
    .replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  if (css) t = t.replace(/\\([0-9a-f]{1,6})[ \t\n\r\f]?|\\([^0-9a-f\r\n\f])/gi, (m, hex, ch) => (hex !== undefined ? codePoint(parseInt(hex, 16), m) : ch));
  return t.toLowerCase();
}

const SPACE = /[\s\u0000-\u001f\u007f-\u009f]+/g;

function count(text, token) {
  let n = 0;
  for (let i = text.indexOf(token); i !== -1; i = text.indexOf(token, i + token.length)) n++;
  return n;
}

// Every count and target of one reading of the text, as "kind:value" -> n.
function riskyTally(text, css) {
  const decoded = decode(text, css);
  const squashed = decoded.replace(SPACE, '');
  const collapsed = decoded.replace(SPACE, ' ');
  const tally = new Map();
  const add = (key, n = 1) => tally.set(key, (tally.get(key) ?? 0) + n);
  for (const token of RISKY_TOKENS) add(`count:${token}`, count(squashed, token));
  RISKY_COUNTED.forEach((re, i) => add(`count:${i}`, (squashed.match(re) ?? []).length));
  for (const re of RISKY_TARGETS) for (const m of collapsed.match(re) ?? []) add(`target:${m}`);
  return tally;
}

// True when the change of `file` from `before` to `after` is risky: a script
// file changed, a <script> element changed or was added, a risky token occurs
// more often, or a handler or URL target is new. Read twice, with and
// without CSS escapes decoded ("\2f" is "/" in CSS, "/\e" is "//" in a URL).
export function isRisky(file, before, after) {
  if (before === after) return false;
  if (SCRIPT_FILE.test(file)) return true;
  const regions = (text) => text.match(SCRIPT_REGION) ?? [];
  if (JSON.stringify(regions(before)) !== JSON.stringify(regions(after))) return true;
  for (const css of [false, true]) {
    const old = riskyTally(before, css);
    for (const [key, n] of riskyTally(after, css)) if (n > (old.get(key) ?? 0)) return true;
  }
  return false;
}
