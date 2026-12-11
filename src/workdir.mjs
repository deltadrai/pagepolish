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

// Every named character reference (WHATWG table) whose text has an ASCII
// character, plus nbsp as a space. Names are matched case-insensitively
// (more than a browser decodes: only more false alarms).
const NAMED = {
  AMP: '&', amp: '&', LT: '<', lt: '<', GT: '>', gt: '>', QUOT: '"', quot: '"', apos: "'", nbsp: ' ',
  Tab: '\t', NewLine: '\n', excl: '!', num: '#', dollar: '$', percnt: '%', lpar: '(', rpar: ')', ast: '*', midast: '*',
  plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';', equals: '=', quest: '?', commat: '@',
  lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']', rbrack: ']', Hat: '^', lowbar: '_', UnderBar: '_', grave: '`',
  DiacriticalGrave: '`', lcub: '{', lbrace: '{', verbar: '|', vert: '|', VerticalLine: '|', rcub: '}', rbrace: '}',
  nvlt: '<\u20d2', nvgt: '>\u20d2', bne: '=\u20e5', fjlig: 'fj',
};
const NAMED_ANY_CASE = new Map(Object.entries(NAMED).map(([name, text]) => [name.toLowerCase(), text]));
// Decoded without a ";" too (the legacy names among them).
const LEGACY = /^(amp|lt|gt|quot|nbsp)/i;
function named(m, name, semicolon) {
  const text = semicolon ? NAMED_ANY_CASE.get(name.toLowerCase()) : undefined;
  if (text !== undefined) return text;
  const legacy = LEGACY.exec(name);
  return legacy ? NAMED_ANY_CASE.get(legacy[1].toLowerCase()) + m.slice(1 + legacy[1].length) : m;
}
const codePoint = (n, fallback) => (n <= 0x10ffff ? String.fromCodePoint(n) : fallback);

// A percent escape of / \ ? # decodes to a private-use stand-in first: a URL
// parser leaves "%2f" in userinfo alone, so it must not end a URL's authority
// (see hostView). Everywhere else the stand-in is the character itself.
const STAND_IN = { '2f': '\ue000', '5c': '\ue001', '3f': '\ue002', '23': '\ue003' };
const HAS_STAND_IN = /[\ue000-\ue003]/;
const unmark = (text) => text.replace(/[\ue000-\ue003]/g, (c) => '/\\?#'[c.charCodeAt(0) - 0xe000]);

// What a browser may make of the text: character references, percent
// escapes and (with `css`) CSS escapes decoded, lowercased.
function decode(text, css) {
  let t = text
    .replace(/&#x([0-9a-f]+);?|&#(\d+);?|&([a-z][a-z0-9]*)(;?)/gi, (m, hex, dec, name, semicolon) => {
      if (name !== undefined) return named(m, name, semicolon);
      return codePoint(hex !== undefined ? parseInt(hex, 16) : Number(dec), m);
    })
    .replace(/%([0-9a-f]{2})/gi, (_, h) => STAND_IN[h.toLowerCase()] ?? String.fromCharCode(parseInt(h, 16)));
  if (css) t = t.replace(/[\\\ue001]([0-9a-f]{1,6})[ \t\n\r\f]?|[\\\ue001]([^0-9a-f\r\n\f])/gi, (m, hex, ch) => (hex !== undefined ? codePoint(parseInt(hex, 16), m) : ch));
  return t.toLowerCase();
}

const SPACE = /[\s\u0000-\u001f\u007f-\u009f]+/g;
// The runs SPACE matches, except a single space (left as it is: faster).
const COLLAPSE = /[\s\u0000-\u001f\u007f-\u009f]{2,}|(?! )[\s\u0000-\u001f\u007f-\u009f]/g;

function count(text, token) {
  let n = 0;
  for (let i = text.indexOf(token); i !== -1; i = text.indexOf(token, i + token.length)) n++;
  return n;
}

// Where each match of a global regex ends, in order.
function matchEnds(text, re) {
  const ends = [];
  re.lastIndex = 0;
  while (re.exec(text)) ends.push(re.lastIndex);
  return ends;
}

// The text without its spaces. (replaceAll keeps a list of every match: with
// a space every other character that is ten times slower and larger.)
function squash(text) {
  if (!text.includes(' ')) return text;
  const parts = [];
  const chunk = new Uint16Array(8192);
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 32) continue;
    chunk[n++] = c;
    if (n === chunk.length) {
      parts.push(String.fromCharCode.apply(null, chunk));
      n = 0;
    }
  }
  parts.push(String.fromCharCode.apply(null, chunk.subarray(0, n)));
  return parts.join('');
}

// One reading of the text: decoded and lowercased, whitespace and controls
// collapsed to one space, and squashed out, with where URL schemes end in
// the collapsed text. The marked texts keep the stand-ins (the same strings
// when there are none).
function reading(text, css) {
  const marked = decode(text, css).replace(COLLAPSE, ' ');
  const hasMarks = HAS_STAND_IN.test(marked);
  const collapsed = hasMarks ? unmark(marked) : marked;
  const squashed = squash(collapsed);
  const schemeEnds = matchEnds(collapsed, URL_SCHEME);
  return { collapsed, squashed, schemeEnds, markedCollapsed: marked, markedSquashed: hasMarks ? squash(marked) : squashed };
}

// Every count of one reading, as token -> n.
function counts({ collapsed, squashed, schemeEnds }) {
  const tally = new Map();
  for (const token of RISKY_TOKENS) tally.set(token, count(squashed, token));
  tally.set('//', (squashed.match(SLASH_PAIR) ?? []).length);
  tally.set('scheme', schemeEnds.length + (collapsed.match(CODE_SCHEME) ?? []).length);
  return tally;
}

// The lengths of the common prefix and the common suffix of two texts (not overlapping).
function common(a, b) {
  const max = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < max && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < max - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return { pre, suf };
}

// Hosts (R26-R28). A host starts after a URL scheme and its slashes, or after a
// run of 2+ slashes ("/\" is "//"). Candidates: the text from every host
// start, and from after every "@" up to HOST_MAX characters past the last
// host start or still in its authority (no / \ ? # since), each cut at
// HOST_END (not at ' " ( ) , ;: a host may hold them). Whichever "@" a browser takes as the last one and wherever it
// ends the attribute value, its host is among them. Also cut at ":" (the
// port; not inside "[…]"): a browser's host ends there too, and it keeps
// the candidates from overlapping, so all keys together are at most twice
// the text. Read in the collapsed text and in the squashed text (hosts split
// by tabs and newlines).
const SLASH_RUN = /[/\\]{2,}/g;
const HOST_MAX = 256;
const codes = (chars) => {
  const table = new Uint8Array(128);
  for (const c of chars) table[c.charCodeAt(0)] = 1;
  return table;
};
const HOST_END = codes('/\\?#@<> ');
const AUTHORITY_END = /[/\\?#]/g;
const [SLASH, BACKSLASH, COLON, OPEN, CLOSE] = ['/', '\\', ':', '[', ']'].map((c) => c.charCodeAt(0));

// Where host candidates start in one text of a reading, in order.
function hostView(text, marked, schemeEnds) {
  // Host starts: after each scheme and the slashes after it, after each run
  // of slashes. Both lists are in order; merged, they stay in order.
  const runs = matchEnds(text, SLASH_RUN);
  const starts = new Int32Array(schemeEnds.length + runs.length);
  let n = 0;
  for (let i = 0, k = 0; i < schemeEnds.length || k < runs.length; ) {
    let p;
    if (i < schemeEnds.length && (k === runs.length || schemeEnds[i] <= runs[k])) {
      for (p = schemeEnds[i++]; text.charCodeAt(p) === SLASH || text.charCodeAt(p) === BACKSLASH; ) p++;
    } else p = runs[k++];
    if (n === 0 || p !== starts[n - 1]) starts[n++] = p;
  }
  // The first literal / \ ? # at or after `from`. `from` never decreases, so
  // a found end is reused until `from` passes it: the text is searched once.
  let found = -1;
  const authorityEnd = (from) => {
    if (found < from) {
      AUTHORITY_END.lastIndex = from;
      found = AUTHORITY_END.exec(marked)?.index ?? Infinity;
    }
    return found;
  };
  let ats = 0;
  for (let at = marked.indexOf('@'); at !== -1; at = marked.indexOf('@', at + 1)) ats++;
  const spots = new Int32Array(n + ats);
  let m = 0;
  let k = 0;
  let last = -1;
  for (let at = marked.indexOf('@'); at !== -1; at = marked.indexOf('@', at + 1)) {
    while (k < n && starts[k] <= at) spots[m++] = last = starts[k++];
    if (last >= 0 && (at - last < HOST_MAX || authorityEnd(last) > at)) spots[m++] = at + 1;
  }
  while (k < n) spots[m++] = starts[k++];
  return { text, spots: spots.subarray(0, m) };
}

// The squashed positions of positions in the collapsed text, in order.
function squashedAt(collapsed, positions) {
  let spaces = 0;
  let space = collapsed.indexOf(' ');
  return positions.map((p) => {
    for (; space !== -1 && space < p; space = collapsed.indexOf(' ', space + 1)) spaces++;
    return p - spaces;
  });
}

const collapsedView = (r) => hostView(r.collapsed, r.markedCollapsed, r.schemeEnds);
const squashedView = (r) => hostView(r.squashed, r.markedSquashed, squashedAt(r.collapsed, r.schemeEnds));

// The host candidate at `q` (HOST_MAX + 1 characters: longer than any host).
function hostAt(text, q) {
  const end = Math.min(q + HOST_MAX + 1, text.length);
  const v6 = text.charCodeAt(q) === OPEN;
  let e = q;
  while (e < end) {
    const c = text.charCodeAt(e);
    if ((c < 128 && HOST_END[c]) || (v6 ? (c === OPEN && e > q) || c === CLOSE : c === COLON)) break;
    e++;
  }
  return text.slice(q, e);
}

// Whether `after` has a host candidate more often than `before` (one reading
// each). A candidate at the same place in both texts whose characters lie in
// their common prefix or suffix is the same in both and cancels out, so only
// candidates near the edit are read: an edit far from any URL costs nothing.
function newHost(b, a) {
  const { pre, suf } = common(b.text, a.text);
  const shift = a.text.length - b.text.length;
  const seen = new Uint8Array(b.text.length + 1);
  for (const q of b.spots) seen[q] = 1;
  const rest = [];
  for (const q of a.spots) {
    const p = q + HOST_MAX + 1 <= pre ? q : q >= a.text.length - suf ? q - shift : -1;
    if (p >= 0 && seen[p] === 1) seen[p] = 2;
    else rest.push(q);
  }
  if (!rest.length) return false;
  const have = new Map();
  for (const q of b.spots) {
    if (seen[q] !== 1) continue;
    const host = hostAt(b.text, q);
    have.set(host, (have.get(host) ?? 0) + 1);
  }
  for (const q of rest) {
    const host = hostAt(a.text, q);
    const n = have.get(host) ?? 0;
    if (!n) return true;
    have.set(host, n - 1);
  }
  return false;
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
  const { pre, suf } = common(before, after);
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

// Whether one reading of `before` and `after` finds anything new.
function grows(b, a) {
  if (grew(counts(b), counts(a))) return true;
  for (const view of [collapsedView, squashedView]) if (newHost(view(b), view(a))) return true;
  return newCode(b.collapsed, a.collapsed);
}

// True when the change of `file` from `before` to `after` is risky: a script
// file changed, a <script> element changed or was added, a risky token occurs
// more often, a URL host occurs more often, or there is new handler or
// javascript: code. Read twice, with and without CSS escapes decoded ("\2f"
// is "/" in CSS, "/\e" is "//" in a URL); without a backslash left after
// decoding, both readings are the same and one is enough.
export function isRisky(file, before, after) {
  if (before === after) return false;
  if (SCRIPT_FILE.test(file)) return true;
  const regions = (text) => text.match(SCRIPT_REGION) ?? [];
  if (JSON.stringify(regions(before)) !== JSON.stringify(regions(after))) return true;
  const plain = [before, after].map((text) => reading(text, false));
  if (grows(...plain)) return true;
  if (!plain.some((r) => /[\\\ue001]/.test(r.markedCollapsed))) return false;
  return grows(...[before, after].map((text) => reading(text, true)));
}
