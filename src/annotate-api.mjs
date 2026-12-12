// Annotate's sync API (wire protocol v1), as the vendored client
// vendor/annotate/annotate.js (@reviewjs/annotate 1.6.0) uses it. Base:
// <api>/v1/annotate/reviews/<encodeURIComponent(reviewId)>; reviewId is our scope.
// Every request: fetch with `credentials` from the config (the bar passes
// "same-origin", so the session cookie goes along), `cache: "no-store"`,
// `Authorization: Bearer <token>` once it has one, `Content-Type:
// application/json` when there is a body. A 204 or 304 is not parsed; any
// other body is parsed as JSON (a parse failure counts as no data).
//
// POST /session  body { invite } or { name }, without Authorization.
//   Only sent when no `auth.getToken` hook is configured; the bar configures
//   one, so with pagepolish the client gets its token from the bar and its
//   reviewer from `auth.getReviewer`. Reads on 200: token (string),
//   expiresAt (Date.parse; else an hour), reviewer { id, name, role } (role
//   "author" or anything else = "reviewer"), review.note (optional). On 403
//   or 404 reads `error` (invite_invalid, review_closed, …) and falls back to
//   local-only mode; other statuses throw.
// GET /comments?page=<encodeURIComponent(page)>  header If-None-Match: <the
//   last ETag> once it has one. Reads the ETag header, and `comments` (an
//   array of records) on 200. 304: nothing changed. 401: token dropped, new
//   session. Anything else is ignored until the next poll.
// PUT /comments/<id>  header Idempotency-Key (a UUID per queued op). Body:
//   the whole record (schema 2: id, page, url, type, author, authorId, text,
//   color, anchor, geom, visibility, status, resolved, resolvedBy, resolvedAt,
//   assignee, assignedAt, replies: [] (replies travel on their own
//   endpoint), createdAt, updatedAt = the server's last updatedAt for it (the
//   base of the stale check; the client's own time for a new record),
//   editedAt).
// DELETE /comments/<id>  header Idempotency-Key, no body.
// POST /comments/<id>/replies  header Idempotency-Key, body { id, text }.
// DELETE /comments/<id>/replies/<rid>  header Idempotency-Key, no body.
//   For all four writes it reads: 2xx with `comment` → that record replaces
//   its copy; 2xx without one after a DELETE → the record is forgotten; 401
//   → one re-auth, then the queue is held and auth.onUnauthorized() called;
//   409 with `comment` → takes it and resends its own change with a new key;
//   410 → the record is gone, its ops are dropped; 429/503 (Retry-After),
//   other 5xx → retried later; any other status → dropped, `error` shown in
//   a toast, the page re-read.
// GET /comments/<id>/activity  reads `events` on any response: entries
//   { at (string), kind (string), by: { id, name } | null, … } with kinds
//   created, edited, status (from, to), assigned (to), replied,
//   reply_deleted, deleted; others are shown by their kind's name.
//
// Where this differs from the plan's brief (annotate.js wins): records carry
// status (open, in_progress, resolved, wont_fix; `resolved` follows it),
// visibility, assignee and more; history entries are { at, by, kind } (not
// `what`), with our own kinds sent, reopened and answered added.
//
// A review's preview (reviewId = the review id) also lists the live threads
// sent into the review, so the comments that started it stay in view with the
// agent's answers; a write to one of them goes to its live scope.
import { CommentError, isScope } from './comments.mjs';
import { BASE_HEADERS } from './serve.mjs';
import { bearerMatches } from './session.mjs';

const MAX_BODY = 256 * 1024;
const KEYS_PER_SCOPE = 200;

// Idempotency-Key → the answer given, per Comments instance and scope.
const answered = new WeakMap();

function send(res, { status, body, headers = {} }) {
  const empty = status === 204 || status === 304;
  res.writeHead(status, {
    ...BASE_HEADERS, 'Cache-Control': 'no-store', ...(empty ? {} : { 'Content-Type': 'application/json; charset=utf-8' }), ...headers,
  });
  res.end(empty ? undefined : JSON.stringify(body));
}

const fail = (status, error) => ({ status, body: { error } });

// The request body as text; 413 over MAX_BODY.
async function readBody(req) {
  if (Number(req.headers['content-length']) > MAX_BODY) throw new CommentError(413, 'too_large');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk); // past the limit the rest is drained, not kept
  }
  if (size > MAX_BODY) throw new CommentError(413, 'too_large');
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new CommentError(400, 'invalid_json');
  }
}

// A repeated write with the same key and the same request answers what the
// first one did (its response may have been lost on the way back).
async function idempotent(req, { user, comments, scope }, request, run) {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || !key || key.length > 200) return run();
  let scopes = answered.get(comments);
  if (!scopes) answered.set(comments, (scopes = new Map()));
  let keys = scopes.get(scope);
  if (!keys) scopes.set(scope, (keys = new Map()));
  const slot = `${user.id}\n${key}`;
  const seen = keys.get(slot);
  if (seen && seen.request === request) return seen.result;
  const result = await run();
  keys.delete(slot);
  keys.set(slot, { request, result });
  if (keys.size > KEYS_PER_SCOPE) keys.delete(keys.keys().next().value);
  return result;
}

// What clients get: the record without its history (that is /activity).
const wire = (c) => ({ ...c, pagepolish: { sentIn: c.pagepolish?.sentIn ?? null } });

function list(req, { comments, scope }) {
  const page = new URL(req.url, 'http://local').searchParams.get('page');
  const { comments: all, etag } = comments.list(scope, page ?? '');
  const given = (req.headers['if-none-match'] ?? '').split(',').map((s) => s.trim().replace(/^W\//, ''));
  if (given.includes(etag) || given.includes('*')) return { status: 304, headers: { ETag: etag } };
  return { status: 200, body: { comments: all.map(wire) }, headers: { ETag: etag } };
}

function session({ user }) {
  return {
    status: 200,
    body: {
      token: user.token,
      expiresAt: new Date(user.exp).toISOString(),
      reviewer: { id: user.id, name: user.name, role: user.roles.edit ? 'author' : 'reviewer' },
    },
  };
}

async function write(req, ctx, method, [, id, tail, rid]) {
  const text = method === 'DELETE' ? '' : await readBody(req);
  return idempotent(req, ctx, `${method} ${req.url}\n${text}`, () => {
    const { user, comments } = ctx;
    // On a review's preview, a thread carried over from the live page is
    // written where it lives.
    const scope = comments.home(ctx.scope, id);
    if (method === 'PUT') {
      const { status, comment } = comments.put(scope, id, parseJson(text), user);
      return { status, body: status === 409 ? { error: 'stale', comment: wire(comment) } : { comment: wire(comment) } };
    }
    if (method === 'DELETE' && !tail) {
      const status = comments.remove(scope, id, user);
      return status === 204 ? { status } : fail(status, status === 403 ? 'not_owner' : 'deleted');
    }
    if (method === 'POST') return { status: 200, body: { comment: wire(comments.addReply(scope, id, parseJson(text), user)) } };
    return { status: 200, body: { comment: wire(comments.removeReply(scope, id, rid, user)) } };
  });
}

// The method each request shape takes, or null for no such request.
function routeOf(sub) {
  const [head, , tail] = sub;
  if (sub.length === 1 && head === 'session') return 'POST';
  if (head !== 'comments') return null;
  if (sub.length === 1) return 'GET';
  if (sub.length === 2) return ['PUT', 'DELETE'];
  if (sub.length === 3 && tail === 'replies') return 'POST';
  if (sub.length === 3 && tail === 'activity') return 'GET';
  if (sub.length === 4 && tail === 'replies') return 'DELETE';
  return null;
}

async function answer(req, ctx) {
  const { user, scope, sub, comments, canUseScope } = ctx;
  if (!bearerMatches(req, user.token)) return fail(401, 'Missing or wrong bearer token');
  if (!user.roles?.comment) return fail(403, 'Commenting is not allowed for this account');
  if (!isScope(scope) || !canUseScope(user, scope)) return fail(404, 'review_not_found');
  const allowed = routeOf(sub);
  if (!allowed) return fail(404, 'not_found');
  const method = req.method;
  if (![allowed].flat().includes(method)) return fail(405, 'method_not_allowed');
  if (sub[0] === 'session') return session(ctx);
  if (method === 'GET') return sub.length === 1 ? list(req, ctx) : { status: 200, body: { events: comments.activity(comments.home(scope, sub[1]), sub[1]) } };
  return write(req, ctx, method, sub);
}

// Answers a request under /_pagepolish/api/v1/annotate/reviews/<scope>/<sub…>.
// The caller has checked the session (and, for writes, the Origin).
// `canUseScope(user, scope)` says whether the scope exists for this user.
export async function handleAnnotate(req, res, ctx) {
  let result;
  try {
    result = await answer(req, ctx);
  } catch (error) {
    if (!(error instanceof CommentError)) throw error;
    result = fail(error.status, error.code);
  }
  if (!req.readableEnded) req.resume();
  send(res, result);
}
