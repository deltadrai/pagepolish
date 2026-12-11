// HTTP. Everything but /healthz and the sign-in routes needs a session.
//   /healthz                      liveness, no login
//   /_pagepolish/login|callback   OIDC sign-in
//   /_pagepolish/logout           POST
//   /_pagepolish/bar.js           the bar, on every page (401 without a session)
//   /_pagepolish/annotate.js      the vendored Annotate client (same)
//   /_pagepolish/api/…            JSON API (401 without a session)
//   /_pagepolish/api/me?path=…    the user and the discussion of that page
//   /_pagepolish/api/v1/annotate/reviews/<scope>/…   Annotate's comment sync
//   /                             the sites the user may view
//   /<site>/<path>                the live site, with the bar injected
//   any other path                the WebDAV folder, if one is configured
import crypto from 'node:crypto';
import path from 'node:path';
import { handleAnnotate } from './annotate-api.mjs';
import { clearLoginCookie } from './oidc.mjs';
import { BASE_HEADERS, isHtml, resolveFile, sendBuffer, sendFile } from './serve.mjs';
import { bearerMatches, clearSessionCookie, readSession, rolesFor, sessionCookie } from './session.mjs';
import { WebDavError } from './webdav.mjs';

const API = '/_pagepolish/api/';
const ANNOTATE = `${API}v1/annotate/reviews/`;
const ROOT = path.join(import.meta.dirname, '..');
const SCRIPTS = {
  '/_pagepolish/bar.js': path.join(ROOT, 'public', 'bar.js'),
  '/_pagepolish/annotate.js': path.join(ROOT, 'vendor', 'annotate', 'annotate.js'),
};
const NO_STORE = { 'Cache-Control': 'no-store' };

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(body);
}
const text = (res, status, body) => send(res, status, body, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE });
const json = (res, status, value) => send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
const redirect = (res, status, location, headers = {}) => send(res, status, '', { Location: location, ...NO_STORE, ...headers });
const page = (res, status, title, body, headers = {}) => send(res, status,
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
  { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE, ...headers });

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The signed-in user with the roles the current settings give them, or null.
// The path as sent, up to the query. new URL().pathname would resolve ".." and
// turn "\\" into "/" before any check could see them.
export const rawPathname = (req) => req.url.split(/[?#]/, 1)[0];

export function identify(req, ctx) {
  const session = readSession(req, ctx.key);
  return session && { ...session, roles: rolesFor(session.groups, ctx.settings().roles) };
}

// The one check every non-GET route passes first: a valid session, an Origin
// that is this server's own, and, for the JSON API, the session's bearer
// token. Returns the user, or answers the request itself and returns null.
export function guard(req, res, ctx) {
  const api = rawPathname(req).startsWith(API);
  const user = identify(req, ctx);
  if (!user) {
    if (api) json(res, 401, { error: 'Not signed in' });
    else text(res, 403, 'Not signed in');
    return null;
  }
  if (req.headers.origin !== ctx.env.origin) {
    if (api) json(res, 403, { error: 'Cross-origin request refused' });
    else text(res, 403, 'Cross-origin request refused');
    return null;
  }
  if (api && !bearerMatches(req, user.token)) {
    json(res, 401, { error: 'Missing or wrong bearer token' });
    return null;
  }
  return user;
}

// The path split into decoded segments, or a status to answer with. A segment
// that is a dot segment, a dotfile, or hides a separator or NUL is a 404;
// only the last segment may be empty (a directory).
function pathSegments(pathname) {
  const segments = [];
  try {
    for (const raw of pathname.split('/').slice(1)) segments.push(decodeURIComponent(raw));
  } catch {
    return { status: 400 };
  }
  const last = segments.length - 1;
  const bad = segments.some((s, i) => (s === '' ? i !== last : s.startsWith('.') || /[/\\\0]/.test(s)));
  return bad ? { status: 404 } : { segments };
}

export function createHandler(ctx) {
  const { env, key, oidc, sites } = ctx;
  const log = ctx.log ?? ((message) => console.error(`[pagepolish] ${message}`));
  const secure = env.publicUrl.protocol === 'https:';

  // Discovery happens on first use and is cached once it succeeded.
  let discovered = false;
  let discovering = null;
  async function discover() {
    if (discovered) return;
    discovering ??= oidc.discover().then(() => { discovered = true; }).finally(() => { discovering = null; });
    await discovering;
  }
  async function ensureOidc(res) {
    try {
      await discover();
      return true;
    } catch (error) {
      log(`sign-in is unavailable: ${error.message}`);
      text(res, 503, 'Sign-in is temporarily unavailable. Please try again in a moment.');
      return false;
    }
  }

  async function login(req, res, url) {
    if (!(await ensureOidc(res))) return;
    const { location, cookie } = oidc.startLogin(url.searchParams.get('next') ?? '/');
    redirect(res, 302, location, { 'Set-Cookie': cookie });
  }

  async function callback(req, res, url) {
    if (!(await ensureOidc(res))) return;
    try {
      const { user, returnTo } = await oidc.finishLogin(url.searchParams, req.headers.cookie);
      // Only groups that matter for some role go into the cookie, which has to stay small.
      const { roles } = ctx.settings();
      const relevant = new Set([...roles.view, ...roles.comment, ...roles.edit]);
      const groups = user.groups.filter((g) => relevant.has(g));
      const token = crypto.randomBytes(24).toString('base64url');
      const session = sessionCookie({ ...user, groups, token }, key, { secure, hours: env.sessionHours });
      redirect(res, 303, returnTo, { 'Set-Cookie': [session, clearLoginCookie(secure)] });
    } catch (error) {
      log(`sign-in failed: ${error.message}`);
      page(res, 400, 'Sign-in failed', '<p>The sign-in could not be completed.</p><p><a href="/_pagepolish/login?next=/">Try again</a></p>',
        { 'Set-Cookie': clearLoginCookie(secure) });
    }
  }

  function logout(req, res) {
    if (!guard(req, res, ctx)) return;
    redirect(res, 303, '/', { 'Set-Cookie': clearSessionCookie(secure) });
  }

  function home(res) {
    const items = sites.list().map((s) => `<li><a href="/${encodeURIComponent(s.name)}/">${escapeHtml(s.name)}</a></li>`).join('');
    page(res, 200, 'Sites', items ? `<ul>${items}</ul>` : '<p>No sites are set up yet.</p>');
  }

  async function site(req, res, url, pathname, [name, ...rest]) {
    const state = sites.get(name);
    if (rest.length === 0) return redirect(res, 301, `${pathname}/${url.search}`);
    if (!state.siteDir) return text(res, 503, 'This site is temporarily unavailable.');

    const isDir = rest[rest.length - 1] === '';
    const rel = (isDir ? [...rest.slice(0, -1), 'index.html'] : rest).join('/');
    const file = resolveFile(state.siteDir, rel);
    if (!file) {
      const dir = !isDir && resolveFile(state.siteDir, `${rel}/index.html`);
      return dir ? redirect(res, 301, `${pathname}/${url.search}`) : text(res, 404, 'Not found');
    }
    try {
      await sendFile(req, res, file, { html: isHtml(file) });
    } catch (error) {
      if (error.code === 'ENOENT') return text(res, 404, 'Not found');
      throw error;
    }
  }

  // A page or file of the WebDAV folder. Returns false, having sent nothing,
  // for "/" when the folder has no index page or cannot be read: the caller
  // shows the site list instead.
  async function folder(req, res, url, pathname, segments, webdav) {
    const isDir = segments[segments.length - 1] === '';
    const rel = (isDir ? [...segments.slice(0, -1), 'index.html'] : segments).join('/');
    let file;
    try {
      file = await webdav.get(rel);
      if (!file && !isDir && !path.extname(segments[segments.length - 1]) && await webdav.get(`${rel}/index.html`)) {
        return redirect(res, 301, `${pathname}/${url.search}`);
      }
    } catch (error) {
      if (!(error instanceof WebDavError)) throw error; // the client has logged it
      if (pathname === '/') return false;
      return text(res, 502, 'The folder is temporarily unavailable.');
    }
    if (!file) return pathname === '/' ? false : text(res, 404, 'Not found');
    sendBuffer(req, res, file.body, { html: isHtml(rel), type: file.type });
    return true;
  }

  // Whether an Annotate scope exists for this user: a configured site's live
  // pages, the folder if there is one, and (Task 11) reviews they can see.
  function canUseScope(user, scope) {
    const settings = ctx.settings();
    if (scope.startsWith('live~')) return settings.sites.some((s) => s.name === scope.slice('live~'.length));
    if (scope === 'folder') return Boolean(settings.folder);
    return ctx.canSeeReview?.(user, scope) ?? false;
  }

  // Where the discussion of the page at `pathname` (raw, as the browser has
  // it) lives: a git site's live pages or the folder. Pages are decoded paths
  // relative to the site or folder root; a directory means its index.html.
  // Null for a path that is neither; a status for a bad path.
  function pageContext(pathname) {
    if (typeof pathname !== 'string' || !pathname.startsWith('/')) return { status: 400 };
    const parsed = pathSegments(pathname);
    if (parsed.status) return parsed;
    const { segments } = parsed;
    const pageOf = (parts) => (!parts.length || parts[parts.length - 1] === '' ? [...parts.slice(0, -1), 'index.html'] : parts).join('/');
    const live = `/${segments.map(encodeURIComponent).join('/')}`;
    if (sites.get(segments[0])) {
      return { context: { kind: 'site', site: segments[0], scope: `live~${segments[0]}`, page: pageOf(segments.slice(1)), live } };
    }
    if (segments[0] === '_pagepolish' || !ctx.settings().folder) return { context: null };
    return { context: { kind: 'folder', site: null, scope: 'folder', page: pageOf(segments), live } };
  }

  // GET /_pagepolish/api/me?path=<pathname>: what the bar needs. The bearer
  // token is not required here; this is how the bar gets it.
  function me(res, user, url) {
    const { status, context } = pageContext(url.searchParams.get('path'));
    if (status) return json(res, status, { error: status === 400 ? 'Bad path' : 'Not found' });
    if (context) context.openThreads = user.roles.edit ? ctx.comments.openThreads(context.scope).length : 0;
    json(res, 200, { user: { id: user.id, name: user.name, roles: user.roles }, token: user.token, context });
  }

  // /_pagepolish/api/v1/annotate/reviews/<scope>/<sub…>
  function annotate(req, res, user, pathname) {
    const parsed = pathSegments(pathname);
    if (parsed.status) return json(res, parsed.status, { error: parsed.status === 400 ? 'Bad path' : 'Not found' });
    const [scope, ...sub] = parsed.segments.slice(5);
    if (!scope) return json(res, 404, { error: 'Not found' });
    return handleAnnotate(req, res, { user, comments: ctx.comments, scope, sub, canUseScope });
  }

  // Everything below "/" that is not the app: a git site (whose name shadows a
  // folder of the same name), else the folder, else the site list or a 404.
  async function content(req, res, url, pathname) {
    const parsed = pathSegments(pathname);
    if (parsed.status) return text(res, parsed.status, parsed.status === 400 ? 'Bad path' : 'Not found');
    const { segments } = parsed;
    if (sites.get(segments[0])) return site(req, res, url, pathname, segments);
    if (segments[0] === '_pagepolish') return text(res, 404, 'Not found');
    const webdav = ctx.webdav?.();
    if (webdav && await folder(req, res, url, pathname, segments, webdav) !== false) return;
    if (pathname === '/') return home(res);
    return text(res, 404, 'Not found');
  }

  return async function handle(req, res) {
    const method = req.method;
    const pathname = rawPathname(req);
    try {
      if (!pathname.startsWith('/')) return text(res, 400, 'Bad request');
      const url = new URL(req.url, 'http://local');
      if (pathname === '/healthz') return text(res, 200, 'OK');
      if (pathname === '/_pagepolish/login' && method === 'GET') return await login(req, res, url);
      if (pathname === '/_pagepolish/callback' && method === 'GET') return await callback(req, res, url);
      if (pathname === '/_pagepolish/logout' && method === 'POST') return logout(req, res);

      const read = method === 'GET' || method === 'HEAD';
      if (!read) {
        // Routes for other methods arrive with the features that need them;
        // they all begin with guard().
        const user = guard(req, res, ctx);
        if (!user) return;
        if (pathname.startsWith(ANNOTATE)) return await annotate(req, res, user, pathname);
        return text(res, 405, 'Method not allowed');
      }

      // Scripts are not pages: without a session they are refused, not redirected.
      const script = Object.hasOwn(SCRIPTS, pathname) && SCRIPTS[pathname];
      const user = identify(req, ctx);
      if (!user) {
        if (pathname.startsWith(API)) return json(res, 401, { error: 'Not signed in' });
        if (script) return text(res, 401, 'Not signed in');
        return redirect(res, 302, `/_pagepolish/login?next=${encodeURIComponent(req.url)}`);
      }
      if (!user.roles.view) {
        if (pathname.startsWith(API)) return json(res, 403, { error: 'No access' });
        if (script) return text(res, 403, 'No access');
        return page(res, 403, 'No access', '<p>Your account is not allowed to view these sites.</p>');
      }
      if (script) return await sendFile(req, res, script, { html: false });
      if (pathname === `${API}me`) return me(res, user, url);
      if (pathname.startsWith(ANNOTATE)) return await annotate(req, res, user, pathname);
      if (pathname.startsWith(API)) return json(res, 404, { error: 'Not found' });
      return await content(req, res, url, pathname);
    } catch (error) {
      log(`${method} ${pathname} failed: ${error.stack ?? error}`);
      if (!res.headersSent) text(res, 500, 'Internal error');
      else res.destroy();
    }
  };
}
