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

const SCRIPT_FILE = /\.[cm]?js$/i;
const SCRIPT_REGION = /<script\b[\s\S]*?(?:<\/script\s*>|$)/gi;
const URL_TAIL = `[^\\s"'()<>]*`;
const SLASHES = '[/\\\\]{2}'; // browsers read "/\" as "//" too

// Matched in the normalised text; a match carries enough of its target (a
// URL, a javascript: body) that changing the target counts as adding one.
// Every pattern is linear in the text (the agent writes it).
export const RISKY_PATTERNS = [
  /<script\b/gi,
  /<iframe\b/gi,
  /<frame/gi, // frame, frameset
  /<object\b/gi,
  /<embed\b/gi,
  /<base\b/gi,
  /<form\b/gi,
  /srcdoc\s*=/gi,
  /j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:[^"'>]*/gi,
  new RegExp(`\\b[a-z][a-z0-9+.-]{0,31}:${SLASHES}${URL_TAIL}`, 'gi'), // http(s)://, ftp://, …
  new RegExp(`=\\s*["']?\\s*${SLASHES}${URL_TAIL}`, 'g'), // protocol-relative attribute value
  new RegExp(`url\\(\\s*["']?\\s*${SLASHES}${URL_TAIL}`, 'gi'),
  new RegExp(`@import\\s*["']\\s*${SLASHES}${URL_TAIL}`, 'gi'),
];

// Inside one tag (see tags()).
const HANDLER = /(?<=[\s/"'])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]*)/gi;
const META_REFRESH = /^<meta\b/i;
const REFRESH = /http-equiv\s*=\s*["']?\s*refresh/i;
const LINK = /^<link\b/i;
const REL = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]*))/gi;
const imports = (tag) => [...tag.matchAll(REL)].some((m) => /\bimport\b/i.test(m[1] ?? m[2] ?? m[3]));

// The tags of `text` in one pass: from "<" + letter to the next ">" outside
// quotes (an unterminated quote runs to the end, as in a browser).
function tags(text) {
  const out = [];
  const lower = text.toLowerCase();
  for (let i = lower.indexOf('<'); i !== -1; i = lower.indexOf('<', i)) {
    const next = lower.charCodeAt(i + 1);
    if (!(next >= 97 && next <= 122)) {
      i++;
      continue;
    }
    let j = i + 2;
    let quote = null;
    for (; j < text.length; j++) {
      const c = text[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
    }
    out.push(text.slice(i, j + 1));
    i = j + 1;
  }
  return out;
}

const NAMED = { colon: ':', tab: '\t', newline: '\n', sol: '/', bsol: '\\', lpar: '(', rpar: ')' };

// What a browser would see: character references and percent escapes
// decoded (not &lt; and &gt;, which only ever make text), whitespace and
// control characters collapsed to one space.
function normalise(text) {
  return text
    .replace(/&#x([0-9a-f]+);?|&#(\d+);?|&([a-z]+);/gi, (m, hex, dec, name) => {
      if (name !== undefined) return NAMED[name.toLowerCase()] ?? m;
      const cp = hex !== undefined ? parseInt(hex, 16) : Number(dec);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[\s\u0000-\u001f]+/g, ' ');
}

// Every risky match: the patterns, plus per tag each event handler attribute
// (with its code), a refresh <meta> and an import <link>.
function riskyMatches(text) {
  const out = [];
  for (const re of RISKY_PATTERNS) out.push(...(text.match(re) ?? []));
  for (const tag of tags(text)) {
    out.push(...(tag.match(HANDLER) ?? []));
    if (META_REFRESH.test(tag) && REFRESH.test(tag)) out.push(tag);
    if (LINK.test(tag) && imports(tag)) out.push(tag);
  }
  return out;
}

const tally = (list) => list.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());

// True when the change of `file` from `before` to `after` is risky: a script
// file changed, a <script> element changed or was added, or a risky match
// occurs more often than before.
export function isRisky(file, before, after) {
  if (before === after) return false;
  if (SCRIPT_FILE.test(file)) return true;
  const regions = (text) => text.match(SCRIPT_REGION) ?? [];
  if (JSON.stringify(regions(before)) !== JSON.stringify(regions(after))) return true;
  const old = tally(riskyMatches(normalise(before)));
  for (const [match, n] of tally(riskyMatches(normalise(after)))) if (n > (old.get(match) ?? 0)) return true;
  return false;
}
