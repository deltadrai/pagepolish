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
const SLASH_PAIR = /[/\\]{2}/g; // "/\" is "//" to a browser

// Schemes are found in the collapsed text (whitespace runs as one space): a
// scheme starts where no scheme character comes before it ("views:" is not
// "ws:", but " https:" in a ping or srcset list is), and may have a space
// between any two letters (a browser deletes tabs and newlines in URLs).
const spaced = (word) => [...word].map((c) => c.replace(/[/.]/g, '\\$&')).join(' ?');
const schemes = (words) => new RegExp(`(?<![a-z0-9+.\\-])(?:${words.map(spaced).join('|')})`, 'g');
const URL_SCHEME = schemes(['https:', 'http:', 'wss:', 'ws:', 'ftp:']);
const CODE_SCHEME = schemes(['javascript:', 'vbscript:', 'data:text/html']);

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

// One reading of the text: decoded and lowercased, whitespace and controls
// collapsed to one space, and squashed out, with where each collapsed
// position lands in the squashed text.
function reading(text, css) {
  const collapsed = decode(text, css).replace(SPACE, ' ');
  const squashed = collapsed.replaceAll(' ', '');
  const toSquashed = new Int32Array(collapsed.length + 1);
  for (let i = 0, k = 0; i <= collapsed.length; i++) {
    toSquashed[i] = k;
    if (collapsed[i] !== ' ') k++;
  }
  return { collapsed, squashed, toSquashed };
}

// Every count of one reading, as token -> n.
function counts({ collapsed, squashed }) {
  const tally = new Map();
  for (const token of RISKY_TOKENS) tally.set(token, count(squashed, token));
  tally.set('//', (squashed.match(SLASH_PAIR) ?? []).length);
  tally.set('scheme', (collapsed.match(URL_SCHEME) ?? []).length + (collapsed.match(CODE_SCHEME) ?? []).length);
  return tally;
}

// Where a host starts in the squashed text: after a run of slashes ("/\" is "//").
const SLASH_RUN = /[/\\]{2,}/g;
const ENDS_AUTHORITY = new Set(['/', '\\', '?', '#']);
const ENDS_VALUE = new Set(['"', "'", '(', ')', '<', '>', ',', ';']);
const HOST_MAX = 256;

// The hosts of every URL in the squashed text, as host -> n. Two readings
// per URL: the authority cut at the end of an attribute value, and (as a URL
// parser does, quotes being userinfo) cut only at / \ ? #; then the part
// after the last "@". Linear: next-stop and last-"@" tables, no rescans.
function hosts({ collapsed, squashed: text, toSquashed }) {
  const n = text.length;
  const nextEnd = new Int32Array(n + 1);
  const nextStop = new Int32Array(n + 1);
  nextEnd[n] = n;
  nextStop[n] = n;
  for (let i = n - 1; i >= 0; i--) {
    nextEnd[i] = ENDS_AUTHORITY.has(text[i]) ? i : nextEnd[i + 1];
    nextStop[i] = ENDS_VALUE.has(text[i]) ? i : nextStop[i + 1];
  }
  const lastAt = new Int32Array(n);
  for (let i = 0, at = -1; i < n; i++) {
    if (text[i] === '@') at = i;
    lastAt[i] = at;
  }
  const tally = new Map();
  const add = (start, end) => {
    const host = end - start > HOST_MAX ? `${text.slice(start, start + HOST_MAX)}…` : text.slice(start, end);
    tally.set(host, (tally.get(host) ?? 0) + 1);
  };
  const afterAt = (start, end) => (end > start && lastAt[end - 1] >= start ? lastAt[end - 1] + 1 : start);
  const starts = [];
  for (const m of collapsed.matchAll(URL_SCHEME)) {
    let p = toSquashed[m.index + m[0].length];
    while (text[p] === '/' || text[p] === '\\') p++;
    starts.push(p);
  }
  for (const m of text.matchAll(SLASH_RUN)) starts.push(m.index + m[0].length);
  for (const p of starts) {
    const valueEnd = Math.min(nextEnd[p], nextStop[p]);
    add(afterAt(p, valueEnd), valueEnd);
    const urlEnd = nextEnd[p];
    const start = afterAt(p, urlEnd);
    add(start, Math.min(nextStop[start], urlEnd));
  }
  return tally;
}

// Code: event handlers (refinement ii's boundary) and javascript:,
// vbscript:, data:text/html (whitespace inside allowed, refinement i's
// boundary), each with the next CODE_SPAN characters of the collapsed text,
// squashed. A fragment of `after` that `before` does not have is new code.
const CODE_SPAN = 2000;
const CODE_MAX = 1000;
const CODE_AT = [/(?<=[\s/"'`])on[a-z]+\s*=/g, CODE_SCHEME];

function codeAt(text) {
  const out = [];
  for (const re of CODE_AT) {
    for (const m of text.matchAll(re)) out.push({ p: m.index, reach: Math.max(m.index + m[0].length, m.index + CODE_SPAN) });
  }
  return out;
}

const fragment = (text, p) => text.slice(p, p + CODE_SPAN).replace(SPACE, '');

// Compares the code fragments of the collapsed texts as multisets. A fragment
// wholly inside the common prefix or the common suffix of the two texts is in
// both (same characters, same boundary character before it), so only the
// fragments that reach into the edited part are built and compared: linear,
// and an edit far from any code costs nothing. Over CODE_MAX of them → new.
function newCode(before, after) {
  const max = Math.min(before.length, after.length);
  let pre = 0;
  while (pre < max && before[pre] === after[pre]) pre++;
  let suf = 0;
  while (suf < max - pre && before[before.length - 1 - suf] === after[after.length - 1 - suf]) suf++;
  const near = (text) => codeAt(text).filter(({ p, reach }) => !(reach <= pre || p - 1 >= text.length - suf));
  const changed = near(after);
  if (!changed.length) return false;
  const old = near(before);
  if (changed.length > CODE_MAX || old.length > CODE_MAX) return true;
  const have = new Map();
  for (const { p } of old) {
    const f = fragment(before, p);
    have.set(f, (have.get(f) ?? 0) + 1);
  }
  for (const { p } of changed) {
    const f = fragment(after, p);
    const n = have.get(f) ?? 0;
    if (!n) return true;
    have.set(f, n - 1);
  }
  return false;
}

const grew = (before, after) => [...after].some(([key, n]) => n > (before.get(key) ?? 0));

// True when the change of `file` from `before` to `after` is risky: a script
// file changed, a <script> element changed or was added, a risky token occurs
// more often, a URL host occurs more often, or there is new handler or
// javascript: code. Read twice, with and without CSS escapes decoded ("\2f"
// is "/" in CSS, "/\e" is "//" in a URL).
export function isRisky(file, before, after) {
  if (before === after) return false;
  if (SCRIPT_FILE.test(file)) return true;
  const regions = (text) => text.match(SCRIPT_REGION) ?? [];
  if (JSON.stringify(regions(before)) !== JSON.stringify(regions(after))) return true;
  for (const css of [false, true]) {
    const [b, a] = [before, after].map((text) => reading(text, css));
    if (grew(counts(b), counts(a)) || grew(hosts(b), hosts(a))) return true;
    if (newCode(b.collapsed, a.collapsed)) return true;
  }
  return false;
}
