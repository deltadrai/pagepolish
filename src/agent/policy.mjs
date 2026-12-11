// The first fence around the agent: which paths it may touch and which tool
// calls it may run. The agent's workdir is a copy of the site, so this keeps
// it inside that copy; the server still compares the copy with the original
// afterwards, and the OS user and the vendor config sit behind this.
//
// There is deliberately no fs/read_text_file or fs/write_text_file server
// here: the client does not advertise them (see acp.mjs). The server's uid
// would do the file access, and the agent owns the workdir, so it could swap a
// symlink between checkPath and the access (check-then-use) and read or write
// outside as the server. The agent edits with its own tools, under its own uid.
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_KINDS = new Set(['read', 'edit', 'search', 'think']);
const NEEDS_LOCATION = new Set(['read', 'edit']);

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

const optionsOf = (params) => (Array.isArray(params?.options) ? params.options : []);
const answer = (chosen) => (chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } });

// The answer to a session/request_permission request.
export function decidePermission(params, workdir) {
  const options = optionsOf(params);
  const allow = toolCallAllowed(params?.toolCall, workdir) && pickOption(options, 'allow_once', 'allow_always');
  return answer(allow || pickOption(options, 'reject_once', 'reject_always'));
}

// The answer when no tool may run at all, whatever is asked.
export const rejectPermission = (params) => answer(pickOption(optionsOf(params), 'reject_once', 'reject_always'));
