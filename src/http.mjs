// HTTP. Everything but /healthz and the sign-in routes needs a session.
//   /healthz                      liveness, no login
//   /_pagepolish/login|callback   OIDC sign-in
//   /_pagepolish/logout           POST
//   /_pagepolish/bar.js           the bar, on every page (401 without a session)
//   /_pagepolish/annotate.js      the vendored Annotate client (same)
//   /_pagepolish/api/…            JSON API (401 without a session)
//   /_pagepolish/api/me?path=…    the user, the discussion of that page and its
//                                 reviews or last folder edit
//   /_pagepolish/api/v1/annotate/reviews/<scope>/…   Annotate's comment sync
//   /_pagepolish/api/sites/<site>/send          POST: send the open threads
//   /_pagepolish/api/reviews/<id>[/diff]        a review, its diff
//   /_pagepolish/api/reviews/<id>/send|publish|discard   POST
//   /_pagepolish/api/reviews/<id>/ack           POST { round }: open its preview past
//                                 the warnings up to that round (view is enough)
//   /_pagepolish/api/folder/send               POST { page }: edit a folder page
//   /_pagepolish/api/folder/status?page=…      that page's last edit
//   /_pagepolish/preview/<id>/<path>            an open review's site folder; held
//                                 while it has warnings the user has not acknowledged
//   /                             the sites the user may view
//   /_pagepolish/plain/<path>     a live site page or folder page as it is: no
//                                 bar, no comments (the same login and view role)
//   /<site>/<path>                the live site, with the bar injected
//   any other path                the WebDAV folder, if one is configured
import crypto from 'node:crypto';
import path from 'node:path';
import { handleAnnotate } from './annotate-api.mjs';
import { FolderEditError } from './folder-edit.mjs';
import { clearLoginCookie } from './oidc.mjs';
import { ReviewError } from './reviews.mjs';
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
const BODY_MAX = 16 * 1024;

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(body);
}
const text = (res, status, body) => send(res, status, body, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE });
const json = (res, status, value) => send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
const redirect = (res, status, location, headers = {}) => send(res, status, '', { Location: location, ...NO_STORE, ...headers });
const html = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
const page = (res, status, title, body, headers = {}) => send(res, status, html(title, body), { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE, ...headers });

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

// A dot segment, a dotfile, or a segment that hides a separator or NUL.
const badSegment = (s) => s.startsWith('.') || /[/\\\0]/.test(s);

// The path split into decoded segments, or a status to answer with. A bad
// segment is a 404; only the last segment may be empty (a directory).
function pathSegments(pathname) {
  const segments = [];
  try {
    for (const raw of pathname.split('/').slice(1)) segments.push(decodeURIComponent(raw));
  } catch {
    return { status: 400 };
  }
  const last = segments.length - 1;
  const bad = segments.some((s, i) => (s === '' ? i !== last : badSegment(s)));
  return bad ? { status: 404 } : { segments };
}

// A folder page named in a request (a decoded path) that passes the rules of
// a request path and names a file, or null.
function folderPage(page) {
  if (typeof page !== 'string' || !page || page.length > 1024) return null;
  return page.split('/').some((s) => s === '' || badSegment(s)) ? null : page;
}

// A small JSON request body, or undefined when it is too large or not JSON.
async function smallJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= BODY_MAX) chunks.push(chunk); // past the limit the rest is drained, not kept
  }
  if (size > BODY_MAX) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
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

  // `bar: false` serves the pages as they are (the plain route).
  async function site(req, res, url, pathname, [name, ...rest], { bar = true } = {}) {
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
      await sendFile(req, res, file, { html: isHtml(file), bar });
    } catch (error) {
      if (error.code === 'ENOENT') return text(res, 404, 'Not found');
      throw error;
    }
  }

  // A page or file of the WebDAV folder. Returns false, having sent nothing,
  // for "/" when the folder has no index page or cannot be read: the caller
  // shows the site list instead.
  async function folder(req, res, url, pathname, segments, webdav, { bar = true } = {}) {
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
    sendBuffer(req, res, file.body, { html: isHtml(rel), bar, type: file.type });
    return true;
  }

  // A review the user may see, or null.
  function visibleReview(user, id) {
    const review = ctx.reviews?.get(id);
    return review && ctx.reviews.canSee(user, review) ? review : null;
  }
  const canSeeReview = ctx.canSeeReview ?? ((user, id) => Boolean(visibleReview(user, id)));

  // Whether an Annotate scope exists for this user: a configured site's live
  // pages, the folder if there is one, and reviews they can see.
  function canUseScope(user, scope) {
    const settings = ctx.settings();
    if (scope.startsWith('live~')) return settings.sites.some((s) => s.name === scope.slice('live~'.length));
    if (scope === 'folder') return Boolean(settings.folder);
    return canSeeReview(user, scope);
  }

  // Where the discussion of the page at `pathname` (raw, as the browser has
  // it) lives: a git site's live pages, a review's preview or the folder.
  // Pages are decoded paths relative to the site or folder root; a directory
  // means its index.html. `live` is the page's live URL. Null for a path that
  // is none of these; a status for a bad path.
  function pageContext(pathname, user) {
    if (typeof pathname !== 'string' || !pathname.startsWith('/')) return { status: 400 };
    const parsed = pathSegments(pathname);
    if (parsed.status) return parsed;
    const { segments } = parsed;
    const pageOf = (parts) => (!parts.length || parts[parts.length - 1] === '' ? [...parts.slice(0, -1), 'index.html'] : parts).join('/');
    const live = `/${segments.map(encodeURIComponent).join('/')}`;
    if (segments[0] === '_pagepolish' && segments[1] === 'preview') {
      const review = segments.length > 3 && visibleReview(user, segments[2]);
      if (!review) return { context: null };
      const rest = segments.slice(3);
      return {
        context: {
          kind: 'preview', site: review.site, scope: review.id, page: pageOf(rest), live: `/${[review.site, ...rest].map(encodeURIComponent).join('/')}`,
        },
      };
    }
    if (sites.get(segments[0])) {
      return { context: { kind: 'site', site: segments[0], scope: `live~${segments[0]}`, page: pageOf(segments.slice(1)), live } };
    }
    if (segments[0] === '_pagepolish' || !ctx.settings().folder) return { context: null };
    return { context: { kind: 'folder', site: null, scope: 'folder', page: pageOf(segments), live } };
  }

  // The reviews the bar shows on a site or preview page: the preview's own
  // review first (whatever its status, so the bar sees it published or
  // discarded), then the site's other open ones; `held` for this user.
  function reviewsFor(user, context) {
    const { reviews } = ctx;
    if (!reviews) return [];
    const own = context.kind === 'preview' ? [reviews.view(reviews.get(context.scope))] : [];
    const open = reviews.openFor(context.site).filter((v) => v.id !== context.scope && canSeeReview(user, v.id));
    return [...own, ...open].map((v) => ({ ...v, held: reviews.held(user, reviews.get(v.id)) }));
  }

  // The last agent edit of a folder page; null for none, or for a file that
  // cannot have one (not a page).
  function folderEditOf(page) {
    try {
      return ctx.folderEdits?.status(page) ?? null;
    } catch (error) {
      if (error instanceof FolderEditError) return null;
      throw error;
    }
  }

  // GET /_pagepolish/api/me?path=<pathname>: what the bar needs. The bearer
  // token is not required here; this is how the bar gets it. Site and
  // preview pages get `reviews`, folder pages `folderEdit` (the page's last
  // agent edit, or null).
  function me(res, user, url) {
    const { status, context } = pageContext(url.searchParams.get('path'), user);
    if (status) return json(res, status, { error: status === 400 ? 'Bad path' : 'Not found' });
    const body = { user: { id: user.id, name: user.name, roles: user.roles }, token: user.token, context };
    if (context) {
      // What Send to agent would send: a site's threads on all its pages, a
      // folder page's own, and on a preview the review's next round (its new
      // threads and the follow-ups on threads already sent into it).
      const pending = context.kind === 'preview' ? (scope) => ctx.comments.reviewThreads(scope) : (scope) => ctx.comments.openThreads(scope);
      const open = user.roles.edit ? pending(context.scope) : [];
      context.openThreads = (context.kind === 'folder' ? open.filter((t) => t.page === context.page) : open).length;
      if (context.kind === 'folder') body.folderEdit = folderEditOf(context.page);
      else body.reviews = reviewsFor(user, context);
    }
    json(res, 200, body);
  }

  // /_pagepolish/api/v1/annotate/reviews/<scope>/<sub…>
  function annotate(req, res, user, pathname) {
    const parsed = pathSegments(pathname);
    if (parsed.status) return json(res, parsed.status, { error: parsed.status === 400 ? 'Bad path' : 'Not found' });
    const [scope, ...sub] = parsed.segments.slice(5);
    if (!scope) return json(res, 404, { error: 'Not found' });
    return handleAnnotate(req, res, { user, comments: ctx.comments, scope, sub, canUseScope });
  }

  // The review API under /_pagepolish/api/: sites/<site>/send and
  // reviews/<id>[/<action>]. False, having sent nothing, for other paths.
  async function reviewApi(req, res, user, method, pathname) {
    const parsed = pathSegments(pathname);
    const { reviews } = ctx;
    if (parsed.status || !reviews) return false;
    const [, , kind, name, action, ...extra] = parsed.segments;
    if (extra.length || !name) return false;
    let run = null;
    if (kind === 'sites' && action === 'send' && method === 'POST') {
      run = () => reviews.sendSite(user, name);
    } else if (kind === 'reviews' && method === 'GET' && (action === undefined || action === 'diff')) {
      run = async () => {
        if (action === 'diff') return reviews.diff(user, name);
        const review = visibleReview(user, name);
        if (!review) throw new ReviewError(404, 'Unknown review');
        return reviews.view(review);
      };
    } else if (kind === 'reviews' && method === 'POST' && action === 'ack') {
      const round = (await smallJson(req))?.round;
      run = async () => reviews.acknowledge(user, name, round);
    } else if (kind === 'reviews' && method === 'POST' && ['send', 'publish', 'discard'].includes(action)) {
      run = async () => {
        if (action === 'send') return reviews.sendReview(user, name);
        if (action === 'publish') return reviews.publish(user, name);
        return reviews.discard(user, name);
      };
    }
    if (!run) return false;
    if (!req.readableEnded) req.resume();
    try {
      const result = await run();
      if (typeof result === 'string') send(res, 200, result, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE });
      else json(res, 200, result);
    } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      json(res, error.status, { error: error.message });
    }
    return true;
  }

  // folder/send (POST { page }, edit) and folder/status?page= (GET, view)
  // under /_pagepolish/api/. False, having sent nothing, for other paths.
  async function folderApi(req, res, user, method, pathname, url) {
    const sending = pathname === `${API}folder/send` && method === 'POST';
    if (!sending && !(pathname === `${API}folder/status` && method === 'GET')) return false;
    const edits = ctx.folderEdits;
    if (!edits || !ctx.settings().folder) {
      if (!req.readableEnded) req.resume();
      json(res, 404, { error: 'No folder is configured' });
      return true;
    }
    const page = folderPage(sending ? (await smallJson(req))?.page : url.searchParams.get('page'));
    if (!page) {
      json(res, 400, { error: 'Bad page' });
      return true;
    }
    try {
      json(res, 200, sending ? edits.send(user, page) : edits.status(page));
    } catch (error) {
      if (!(error instanceof FolderEditError)) throw error;
      json(res, error.status, { error: error.message });
    }
    return true;
  }

  // In place of a preview page whose review has warnings the user has not
  // acknowledged: the warnings, with the bar, whose "Open the preview anyway"
  // acknowledges them (spec 9: the page would run with the user's rights).
  // Every way into a preview — the bar's reload, a link, the return from the
  // login — ends here or, for any other file, at a 409.
  function held(req, res, review, pending, rest) {
    const items = pending.flatMap((r) => r.warnings.map((w) => `<li>Round ${r.n}: ${escapeHtml(w)}</li>`)).join('');
    const live = `/${[review.site, ...rest].map(encodeURIComponent).join('/')}`;
    const body = '<p>The polisher\'s changes in this review carry warnings. A preview runs in your browser with your rights, '
      + 'so it is only opened when you choose to: read the warnings, then use <strong>Open the preview anyway</strong> in the pagepolish bar.</p>'
      + `<ul class="warnings">${items}</ul>`
      + `<p><a href="${escapeHtml(live)}">Live page</a></p>`;
    sendBuffer(req, res, Buffer.from(html('Preview held', body)), { html: true, cache: 'no-store' });
  }

  // /_pagepolish/preview/<id>/<path>: an open review's site folder as the
  // live site would serve it, never cached; held while the review has
  // warnings the user has not acknowledged. Files other than pages are
  // sandboxed (an SVG opened directly runs no script on this origin). A
  // closed review sends the browser to the live page.
  async function preview(req, res, url, pathname, user, [, , id, ...rest]) {
    const review = visibleReview(user, id);
    if (!review) return text(res, 404, 'Not found');
    if (rest.length === 0) return redirect(res, 301, `${pathname}/${url.search}`);
    if (review.status !== 'open') return redirect(res, 302, `/${[review.site, ...rest].map(encodeURIComponent).join('/')}`);
    const root = await ctx.reviews.previewDir(review);
    if (!root) return text(res, 503, 'This site is temporarily unavailable.');
    const isDir = rest[rest.length - 1] === '';
    const rel = (isDir ? [...rest.slice(0, -1), 'index.html'] : rest).join('/');
    const file = resolveFile(root, rel);
    if (!file) {
      const dir = !isDir && resolveFile(root, `${rel}/index.html`);
      return dir ? redirect(res, 301, `${pathname}/${url.search}`) : text(res, 404, 'Not found');
    }
    const page = isHtml(file);
    const pending = ctx.reviews.unacknowledged(user, review);
    if (pending.length) return page ? held(req, res, review, pending, rest) : text(res, 409, 'Held: this review has warnings to read first.');
    try {
      await sendFile(req, res, file, { html: page, cache: 'no-store', headers: page ? {} : { 'Content-Security-Policy': 'sandbox' } });
    } catch (error) {
      if (error.code === 'ENOENT') return text(res, 404, 'Not found');
      throw error;
    }
  }

  // /_pagepolish/plain/<path>: what <path> serves, a git site's page or the
  // folder's, without the bar: to look at a page as it is published, or would
  // be where nothing publishes it. Never the app's own paths or previews.
  async function plain(req, res, url, pathname, segments) {
    if (sites.get(segments[0])) return site(req, res, url, pathname, segments, { bar: false });
    const webdav = segments[0] !== '_pagepolish' && ctx.webdav?.();
    if (webdav && await folder(req, res, url, pathname, segments, webdav, { bar: false }) !== false) return;
    return text(res, 404, 'Not found');
  }

  // Everything below "/" that is not the app: a git site (whose name shadows a
  // folder of the same name), else the folder, else the site list or a 404.
  async function content(req, res, url, pathname, user) {
    const parsed = pathSegments(pathname);
    if (parsed.status) return text(res, parsed.status, parsed.status === 400 ? 'Bad path' : 'Not found');
    const { segments } = parsed;
    if (sites.get(segments[0])) return site(req, res, url, pathname, segments);
    if (segments[0] === '_pagepolish' && segments[1] === 'preview' && segments.length > 2) return preview(req, res, url, pathname, user, segments);
    if (segments[0] === '_pagepolish' && segments[1] === 'plain' && segments.length > 2) return plain(req, res, url, pathname, segments.slice(2));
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
        if (pathname.startsWith(API) && await folderApi(req, res, user, method, pathname, url)) return;
        if (pathname.startsWith(API) && await reviewApi(req, res, user, method, pathname)) return;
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
      if (pathname.startsWith(API)) {
        if (await folderApi(req, res, user, method, pathname, url)) return;
        if (await reviewApi(req, res, user, method, pathname)) return;
        return json(res, 404, { error: 'Not found' });
      }
      return await content(req, res, url, pathname, user);
    } catch (error) {
      log(`${method} ${pathname} failed: ${error.stack ?? error}`);
      if (!res.headersSent) text(res, 500, 'Internal error');
      else res.destroy();
    }
  };
}
