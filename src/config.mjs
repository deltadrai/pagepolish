import fs from 'node:fs';
import { parse } from 'smol-toml';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

// An unset or empty variable counts as absent (compose files often pass '').
const read = (env, name, fallback) => (env[name] === undefined || env[name] === '' ? fallback : env[name]);

function positiveInt(env, name, fallback) {
  const raw = read(env, name, undefined);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
    throw new ConfigError(`${name} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function parsePublicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`PAGEPOLISH_PUBLIC_URL must be an http(s) URL, got "${raw}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`PAGEPOLISH_PUBLIC_URL must be an http(s) URL, got "${raw}"`);
  }
  return url;
}

// Whether a URL carries user:password@ (or just user@). Git URLs end up in
// git's argv, which any process can read in /proc/<pid>/cmdline.
// Read from the text, not new URL(), which throws on some of these (file://).
const hasUserinfo = (raw) => typeof raw === 'string' && /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(raw);

const REQUIRED = [
  'PAGEPOLISH_PUBLIC_URL',
  'PAGEPOLISH_STATE_REPO',
  'PAGEPOLISH_OIDC_ISSUER',
  'PAGEPOLISH_OIDC_CLIENT_ID',
];

// A secret is NAME or NAME_FILE (a path, e.g. a Docker secret under
// /run/secrets), not both. From a file, trailing newlines are dropped.
// Errors name the variable and the path, never a value.
function secret(env, name) {
  const direct = read(env, name, undefined);
  const path = read(env, `${name}_FILE`, undefined);
  if (path === undefined) return direct;
  if (direct !== undefined) throw new ConfigError(`${name} and ${name}_FILE are both set; use only one`);
  try {
    return fs.readFileSync(path, 'utf8').replace(/[\r\n]+$/, '');
  } catch (err) {
    throw new ConfigError(`${name}_FILE: cannot read "${path}" (${err.code ?? 'error'})`);
  }
}

// Each space-separated entry is only the lookup format of git's credential
// store (https://user:token@host); git sends it as a Basic auth header. It is
// never a request URL, so it must be https (http only for loopback, which the
// tests use) with a user, a token and no path, query or fragment. A token with
// a reserved character (/ ? # @) must be percent-encoded. Errors name the
// entry's position and, where it can be read, the host; never the token.
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

// The host as written: the raw text after the last @ up to the first / ? #.
// Never the parsed host or userinfo: for a malformed entry the parser puts
// token text there. No @, no label.
// It also stops at a colon: "user@host:token" is not a port. An IPv6 literal
// ([::1]) is kept up to its closing bracket; an unclosed one gets no label.
function hostLabel(entry) {
  const at = entry.lastIndexOf('@');
  if (at < 0) return '';
  const rest = entry.slice(at + 1).split(/[/?#]/)[0];
  if (rest.startsWith('[')) return rest.includes(']') ? rest.slice(0, rest.indexOf(']') + 1) : '';
  return rest.split(':')[0];
}

function checkCredentials(value) {
  value.split(/\s+/).filter(Boolean).forEach((entry, i) => {
    const host = hostLabel(entry);
    const at = `PAGEPOLISH_GIT_CREDENTIALS entry ${i + 1}${host ? ` (${host})` : ''}`;
    let url;
    try {
      url = new URL(entry);
    } catch {
      throw new ConfigError(`${at} is not a URL of the form https://user:token@host`);
    }
    // git's store may split at the first @, so the file must not hold a second one.
    const authority = entry.slice(entry.indexOf('//') + 2).split(/[/?#]/)[0];
    if (authority.split('@').length > 2) {
      throw new ConfigError(`${at}: a second @ in the user or token; percent-encode it as %40`);
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
      throw new ConfigError(`${at}: only https is allowed (http only for localhost)`);
    }
    if (!url.host || !url.username || !url.password) {
      throw new ConfigError(`${at} needs a user and a token: https://user:token@host`);
    }
    if (url.pathname !== '/' || /[?#]/.test(entry)) {
      throw new ConfigError(`${at} must be only https://user:token@host, without a path, query or fragment (percent-encode / ? # @ in the token)`);
    }
  });
  return value;
}

// RFC 6749 scope-token: printable ASCII without space, '"' and '\\'.
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

function parseScopes(raw) {
  const scopes = [...new Set(raw.split(/\s+/).filter(Boolean))];
  const bad = scopes.find((s) => !SCOPE_TOKEN.test(s));
  if (bad !== undefined) throw new ConfigError(`PAGEPOLISH_OIDC_SCOPES: "${bad}" is not a valid scope (printable ASCII, no space, " or \\)`);
  if (!scopes.includes('openid')) throw new ConfigError('PAGEPOLISH_OIDC_SCOPES must contain "openid"');
  return scopes.join(' ');
}

export function loadEnv(env = process.env) {
  const oidcSecret = secret(env, 'PAGEPOLISH_OIDC_CLIENT_SECRET');
  const gitCredentials = checkCredentials((secret(env, 'PAGEPOLISH_GIT_CREDENTIALS') ?? '').split(/\s+/).filter(Boolean).join(' '));
  const webdavPassword = secret(env, 'PAGEPOLISH_WEBDAV_PASSWORD') ?? '';
  const missing = REQUIRED.filter((k) => read(env, k, undefined) === undefined);
  if (!oidcSecret) missing.push('PAGEPOLISH_OIDC_CLIENT_SECRET (or PAGEPOLISH_OIDC_CLIENT_SECRET_FILE)');
  if (missing.length) throw new ConfigError(`missing required environment variables: ${missing.join(', ')}`);

  const publicUrl = parsePublicUrl(env.PAGEPOLISH_PUBLIC_URL);
  if (hasUserinfo(env.PAGEPOLISH_STATE_REPO)) {
    throw new ConfigError('PAGEPOLISH_STATE_REPO must not hold credentials (user:password@); put them in PAGEPOLISH_GIT_CREDENTIALS');
  }
  return {
    publicUrl,
    origin: publicUrl.origin,
    stateRepo: env.PAGEPOLISH_STATE_REPO,
    dataDir: read(env, 'PAGEPOLISH_DATA_DIR', './data'),
    host: read(env, 'PAGEPOLISH_HOST', '0.0.0.0'),
    port: positiveInt(env, 'PAGEPOLISH_PORT', 8080),
    oidc: {
      issuer: env.PAGEPOLISH_OIDC_ISSUER,
      clientId: env.PAGEPOLISH_OIDC_CLIENT_ID,
      clientSecret: oidcSecret,
      groupsClaim: read(env, 'PAGEPOLISH_OIDC_GROUPS_CLAIM', 'groups'),
      scopes: parseScopes(read(env, 'PAGEPOLISH_OIDC_SCOPES', 'openid profile email')),
    },
    gitCredentials,
    webdavPassword,
    pollSeconds: positiveInt(env, 'PAGEPOLISH_POLL_SECONDS', 120),
    statePushSeconds: positiveInt(env, 'PAGEPOLISH_STATE_PUSH_SECONDS', 60),
    folderCacheSeconds: positiveInt(env, 'PAGEPOLISH_FOLDER_CACHE_SECONDS', 10),
    sessionHours: positiveInt(env, 'PAGEPOLISH_SESSION_HOURS', 12),
    agentUser: read(env, 'PAGEPOLISH_AGENT_USER', 'pagepolish-agent'),
    // The server-owned directory the reviewer's fresh home is seeded from
    // (null: the app's agents/vibe/).
    reviewHomeTemplate: read(env, 'PAGEPOLISH_REVIEW_HOME_TEMPLATE', null),
    unsafeSameUser: ['1', 'true'].includes(read(env, 'PAGEPOLISH_UNSAFE_SAME_USER', '0')),
    gitAuthor: {
      name: read(env, 'PAGEPOLISH_GIT_AUTHOR_NAME', 'pagepolish'),
      email: read(env, 'PAGEPOLISH_GIT_AUTHOR_EMAIL', 'pagepolish@localhost'),
    },
  };
}

// ---- pagepolish.toml ----

export const SITE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isTable = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isHttpUrl = (v) => {
  if (typeof v !== 'string') return false;
  try {
    return ['http:', 'https:'].includes(new URL(v).protocol);
  } catch {
    return false;
  }
};
// file:// and absolute paths exist so tests can use local repositories.
const isGitUrl = (v) => isHttpUrl(v) || (typeof v === 'string' && (v.startsWith('file://') || v.startsWith('/')));

function table(doc, key) {
  const v = doc[key];
  if (v === undefined) return {};
  if (!isTable(v)) throw new ConfigError(`pagepolish.toml: [${key}] must be a table`);
  return v;
}

function parseRoles(doc) {
  const raw = table(doc, 'roles');
  const roles = {};
  for (const key of ['view', 'comment', 'edit']) {
    const v = raw[key] ?? [];
    if (!isStringList(v)) throw new ConfigError(`pagepolish.toml: roles.${key} must be a list of strings`);
    roles[key] = v;
  }
  if (!roles.view.length && !roles.comment.length && !roles.edit.length) {
    throw new ConfigError('pagepolish.toml: [roles] needs at least one group in roles.view, roles.comment or roles.edit');
  }
  return roles;
}

function parseSite(raw, index, seen) {
  if (!isTable(raw)) throw new ConfigError(`pagepolish.toml: site #${index + 1} must be a table`);
  const { name } = raw;
  const where = typeof name === 'string' && name ? `site "${name}"` : `site #${index + 1}`;
  if (typeof name !== 'string' || !SITE_NAME.test(name)) {
    throw new ConfigError(`pagepolish.toml: ${where}: name must match ${SITE_NAME} (got ${JSON.stringify(name)})`);
  }
  if (name === '_pagepolish') throw new ConfigError(`pagepolish.toml: ${where}: name "_pagepolish" is reserved`);
  if (seen.has(name)) throw new ConfigError(`pagepolish.toml: duplicate site name "${name}"`);
  seen.add(name);
  if (!isGitUrl(raw.git)) {
    throw new ConfigError(`pagepolish.toml: ${where}: git must be an https:// or http:// URL (got ${JSON.stringify(raw.git)})`);
  }
  if (hasUserinfo(raw.git)) {
    throw new ConfigError(`pagepolish.toml: ${where}: git must not hold credentials (user:password@); put them in PAGEPOLISH_GIT_CREDENTIALS`);
  }
  for (const key of ['branch', 'dir']) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || !raw[key])) {
      throw new ConfigError(`pagepolish.toml: ${where}: ${key} must be a non-empty string`);
    }
  }
  const publish = raw.publish ?? 'push';
  if (publish !== 'push' && publish !== 'branch') {
    throw new ConfigError(`pagepolish.toml: ${where}: publish must be "push" or "branch" (got ${JSON.stringify(publish)})`);
  }
  return { name, git: raw.git, branch: raw.branch ?? null, dir: raw.dir ?? null, publish };
}

function parseSites(doc) {
  const raw = doc.site ?? [];
  if (!Array.isArray(raw)) throw new ConfigError('pagepolish.toml: [[site]] must be an array of tables');
  const seen = new Set();
  return raw.map((s, i) => parseSite(s, i, seen));
}

function parseFolder(doc) {
  if (doc.folder === undefined) return null;
  const raw = table(doc, 'folder');
  if (!isHttpUrl(raw.webdav)) {
    throw new ConfigError(`pagepolish.toml: folder.webdav must be an https:// or http:// URL (got ${JSON.stringify(raw.webdav)})`);
  }
  if (hasUserinfo(raw.webdav)) {
    throw new ConfigError('pagepolish.toml: folder.webdav must not hold credentials (user:password@); the user goes in folder.user, the password in PAGEPOLISH_WEBDAV_PASSWORD');
  }
  if (typeof raw.user !== 'string' || !raw.user) throw new ConfigError('pagepolish.toml: folder.user is required');
  return { webdav: raw.webdav, user: raw.user };
}

function parseAgent(doc) {
  const raw = table(doc, 'agent');
  const command = raw.command ?? ['vibe-acp'];
  if (!isStringList(command) || !command.length || command.some((x) => !x)) {
    throw new ConfigError('pagepolish.toml: agent.command must be a non-empty list of non-empty strings');
  }
  const env = raw.env ?? [];
  if (!isStringList(env)) throw new ConfigError('pagepolish.toml: agent.env must be a list of strings');
  for (const name of env) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new ConfigError(`pagepolish.toml: agent.env entry ${JSON.stringify(name)} is not an environment variable name`);
    }
    // pagepolish's own settings and secrets never reach the agent.
    if (name.startsWith('PAGEPOLISH_')) {
      throw new ConfigError(`pagepolish.toml: agent.env entry ${JSON.stringify(name)}: PAGEPOLISH_ variables are never passed to the agent`);
    }
  }
  const timeLimit = raw.time_limit ?? 900;
  if (!Number.isSafeInteger(timeLimit) || timeLimit < 1) {
    throw new ConfigError('pagepolish.toml: agent.time_limit must be a positive integer (seconds)');
  }
  return { command, env, timeLimit };
}

const POLICY_MAX = 4000;
const REVIEW_FOLDER = ['refuse', 'warn', 'off'];

// The reviewer agent (src/agent/review.mjs): its command (default: the
// editing agent's), the administrator's policy and what folder edits do with
// its refusal.
function parseReview(doc) {
  const raw = table(doc, 'review');
  const command = raw.command ?? null;
  if (command !== null && (!isStringList(command) || !command.length || command.some((x) => !x))) {
    throw new ConfigError('pagepolish.toml: review.command must be a non-empty list of non-empty strings');
  }
  const policy = raw.policy ?? '';
  if (typeof policy !== 'string' || policy.length > POLICY_MAX) {
    throw new ConfigError(`pagepolish.toml: review.policy must be a string of at most ${POLICY_MAX} characters`);
  }
  const folder = raw.folder ?? 'refuse';
  if (!REVIEW_FOLDER.includes(folder)) {
    throw new ConfigError(`pagepolish.toml: review.folder must be "refuse", "warn" or "off" (got ${JSON.stringify(folder)})`);
  }
  const timeLimit = raw.time_limit ?? 300;
  if (!Number.isSafeInteger(timeLimit) || timeLimit < 1) {
    throw new ConfigError('pagepolish.toml: review.time_limit must be a positive integer (seconds)');
  }
  // An open review nobody has touched for stale_days is marked idle; one idle
  // for expire_days (0: never) is discarded by itself.
  const staleDays = raw.stale_days ?? 14;
  if (!Number.isSafeInteger(staleDays) || staleDays < 1) {
    throw new ConfigError('pagepolish.toml: review.stale_days must be a positive integer (days)');
  }
  const expireDays = raw.expire_days ?? 0;
  if (!Number.isSafeInteger(expireDays) || expireDays < 0 || (expireDays > 0 && expireDays <= staleDays)) {
    throw new ConfigError('pagepolish.toml: review.expire_days must be 0 (never) or a whole number of days greater than review.stale_days');
  }
  return { command, policy, folder, timeLimit, staleDays, expireDays };
}

export function parseSettings(text) {
  let doc;
  try {
    doc = parse(text);
  } catch (err) {
    throw new ConfigError(`pagepolish.toml: syntax error: ${err.message}`);
  }
  return { roles: parseRoles(doc), sites: parseSites(doc), folder: parseFolder(doc), agent: parseAgent(doc), review: parseReview(doc) };
}
