// The first fence around the agent: which paths it may touch and which tool
// calls it may run. The agent's workdir is a copy of the site, so this keeps
// it inside that copy; the server still compares the copy with the original
// afterwards, and the OS user and the vendor config sit behind this.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_KINDS = new Set(['read', 'edit', 'search', 'think']);
const NEEDS_LOCATION = new Set(['read', 'edit']);
const MAX_READ_BYTES = 10 * 1024 * 1024;

const isInside = (root, p) => p === root || p.startsWith(root + path.sep);
const escapes = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
const hidden = (rel) => rel.split(path.sep).some((segment) => segment.startsWith('.'));

// The real location of `abs`, resolving symlinks in its nearest existing
// ancestor (and in the path itself if it exists). null when that cannot be
// told, which includes a dangling or looping symlink.
function realLocation(abs) {
  const rest = [];
  for (let at = abs; ; at = path.dirname(at)) {
    try {
      return path.join(fs.realpathSync(at), ...rest);
    } catch (err) {
      if (err.code !== 'ENOENT') return null;
      try {
        fs.lstatSync(at);
        return null;
      } catch (lerr) {
        if (lerr.code !== 'ENOENT') return null;
      }
    }
    if (path.dirname(at) === at) return null;
    rest.unshift(path.basename(at));
  }
}

// `p` (absolute, or relative to `workdir`) as an absolute path, if it is the
// workdir or inside it, no part of it below the workdir starts with ".", and
// symlinks lead nowhere else. Otherwise null.
export function checkPath(workdir, p) {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) return null;
  let realRoot;
  try {
    realRoot = fs.realpathSync(workdir);
  } catch {
    return null;
  }
  const root = path.resolve(workdir);
  const abs = path.resolve(root, p);
  // The agent may name the workdir by its real path or by the one it was given.
  let rel = path.relative(root, abs);
  if (escapes(rel)) {
    rel = path.relative(realRoot, abs);
    if (escapes(rel)) return null;
  }
  if (hidden(rel)) return null;
  const real = realLocation(path.join(root, rel));
  if (real === null || !isInside(realRoot, real)) return null;
  if (hidden(path.relative(realRoot, real))) return null;
  return path.join(root, rel);
}

const pickOption = (options, ...kinds) => {
  for (const kind of kinds) {
    const found = options.find((o) => o?.kind === kind && typeof o.optionId === 'string');
    if (found) return found;
  }
  return null;
};

function toolCallAllowed(toolCall, workdir) {
  if (!toolCall || typeof toolCall !== 'object' || !ALLOWED_KINDS.has(toolCall.kind)) return false;
  const { locations, content } = toolCall;
  if (locations != null && !Array.isArray(locations)) return false;
  if (NEEDS_LOCATION.has(toolCall.kind) && !locations?.length) return false;
  if (!(locations ?? []).every((l) => checkPath(workdir, l?.path))) return false;
  // A diff shown for an edit names a file too: it must be one we would allow.
  return (Array.isArray(content) ? content : []).every((c) => c?.type !== 'diff' || checkPath(workdir, c.path));
}

// The answer to a session/request_permission request.
export function decidePermission(params, workdir) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const allow = toolCallAllowed(params?.toolCall, workdir) && pickOption(options, 'allow_once', 'allow_always');
  const chosen = allow || pickOption(options, 'reject_once', 'reject_always');
  if (!chosen) return { outcome: { outcome: 'cancelled' } };
  return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
}

const invalid = (message) => Object.assign(new Error(message), { code: -32602 });

function allowedPath(workdir, p) {
  const target = checkPath(workdir, p);
  if (!target) throw invalid('path not allowed');
  return target;
}

const countOrNull = (value, name) => {
  if (value == null) return null;
  if (!Number.isInteger(value) || value < 0) throw invalid(`invalid ${name}`);
  return value;
};

// fs/read_text_file
export function fsRead(params, workdir) {
  const target = allowedPath(workdir, params?.path);
  const line = countOrNull(params.line, 'line');
  const limit = countOrNull(params.limit, 'limit');
  const stat = fs.statSync(target);
  if (!stat.isFile()) throw new Error('not a file');
  if (stat.size > MAX_READ_BYTES) throw new Error('file too large (over 10 MiB)');
  let content = fs.readFileSync(target, 'utf8');
  if (line !== null || limit !== null) {
    const lines = content.split(/(?<=\n)/);
    const from = Math.max((line ?? 1) - 1, 0);
    content = lines.slice(from, limit === null ? undefined : from + limit).join('');
  }
  return { content };
}

// fs/write_text_file. Writes a temporary file next to the target and renames
// it over, so a symlink at the target is replaced and never written through.
export function fsWrite(params, workdir) {
  const target = allowedPath(workdir, params?.path);
  if (typeof params.content !== 'string') throw invalid('content must be a string');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let mode = 0o644;
  try {
    const existing = fs.lstatSync(target);
    if (existing.isDirectory()) throw new Error('is a directory');
    if (existing.isFile()) mode = existing.mode & 0o777;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const temp = path.join(path.dirname(target), `.pagepolish-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temp, params.content, { flag: 'wx', mode });
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return null;
}
