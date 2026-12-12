// Serving files of a site folder: content types, safe path resolution, and
// the page rewriting (drop the page's own Annotate tag, add the pagepolish bar).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream';

export const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export const BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' };

const BAR_TAG = '<script src="/_pagepolish/bar.js" defer></script>';
export const isHtml = (file) => ['.html', '.htm'].includes(path.extname(file).toLowerCase());

// The file `rel` (slash-separated, relative) inside `root`, or null. Any dot
// segment, empty segment or NUL, and any symlink leading out of the folder or
// to a dotfile or into a dot-directory in it (.env, .git), is refused.
// Directories are not files: the caller maps them to index.html.
export function resolveFile(root, rel) {
  const parts = rel.split('/');
  if (!rel || rel.includes('\0') || parts.some((p) => !p || p === '..' || p.startsWith('.'))) return null;
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(path.join(root, rel));
    if (!real.startsWith(realRoot + path.sep) || !fs.statSync(real).isFile()) return null;
    if (path.relative(realRoot, real).split(path.sep).some((p) => p.startsWith('.'))) return null;
    return real;
  } catch {
    return null;
  }
}

// Adds the bar before the last </body>, or at the end. A page that has it
// already is left alone. (Not toLowerCase().lastIndexOf: lowercasing can change
// the length of the string.)
export function injectBar(html) {
  if (html.includes(BAR_TAG)) return html;
  let at = -1;
  for (const m of html.matchAll(/<\/body>/gi)) at = m.index;
  return at === -1 ? html + BAR_TAG : html.slice(0, at) + BAR_TAG + html.slice(at);
}

// A tag's attributes: quoted values may contain ">".
const SCRIPT_TAG = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>[\s\S]*?<\/script\s*>/gi;
const ANNOTATE_SRC = /(?:^|\s)src\s*=\s*(?:"[^"]*@reviewjs\/annotate[^"]*"|'[^']*@reviewjs\/annotate[^']*'|[^\s"'>]*@reviewjs\/annotate[^\s>]*)/i;

// The review layer is the server's job; a copy of Annotate that a page carries
// on its own would show a second, local-only comment panel.
export function stripAnnotate(html) {
  return html.replace(SCRIPT_TAG, (tag, attrs) => (ANNOTATE_SRC.test(attrs) ? '' : tag));
}

// A response from memory: HTML is always text/html and gets the page
// rewriting unless `bar` is false (the plain route serves pages as they are);
// anything else goes out as `type`.
export function sendBuffer(req, res, body, { html, bar = true, type, cache = 'no-cache' }) {
  if (html) {
    if (bar) body = Buffer.from(injectBar(stripAnnotate(body.toString('utf8'))));
    type = TYPES['.html'];
  }
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': cache });
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ENOENT (the file vanished since resolveFile, e.g. during a sync) is thrown
// for the caller to turn into a 404.
// `headers` go out with a file that is not HTML.
export async function sendFile(req, res, abs, { html, bar = true, cache = 'no-cache', headers = {} }) {
  if (html) return sendBuffer(req, res, await fsp.readFile(abs), { html, bar, cache });
  const { size } = await fsp.stat(abs);
  const type = TYPES[path.extname(abs).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': type, 'Content-Length': size, 'Cache-Control': cache, ...headers });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  pipeline(fs.createReadStream(abs), res, () => {});
}
