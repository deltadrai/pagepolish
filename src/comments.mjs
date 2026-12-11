// Comments in Annotate's record shape, kept in the state repository:
//   comments/<scope>/<page file>.json   an array of comments of one page
//   comments/<scope>/.deleted.json      tombstones: { <id>: { at, by } }
// A scope is where a discussion lives: live~<site>, folder, or a review id.
// Each comment carries pagepolish: { sentIn, events } next to Annotate's
// fields; authors, timestamps and replies' authors are the server's, never
// the client's. All methods are synchronous over StateRepo.
import crypto from 'node:crypto';
import { SITE_NAME } from './config.mjs';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REVIEW_ID = /^[a-f0-9]{10}$/;
const STATUSES = new Set(['open', 'in_progress', 'resolved', 'wont_fix']);
const CLOSED = new Set(['resolved', 'wont_fix']);
// What the client may set; everything else is the server's.
const CLIENT_FIELDS = ['schema', 'page', 'url', 'type', 'text', 'color', 'anchor', 'geom', 'visibility', 'assignee', 'assignedAt', 'editedAt'];
const MAX_EVENTS = 100;
const MAX_REPLIES = 500; // Annotate 1.6.0 drops a comment with more
const TOMBSTONES = '.deleted.json';
const PAGEPOLISH = { id: 'pagepolish', name: 'pagepolish' };

export class CommentError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export const isScope = (s) => typeof s === 'string'
  && (s === 'folder' || REVIEW_ID.test(s) || (s.startsWith('live~') && SITE_NAME.test(s.slice(5))));

const isPage = (p) => typeof p === 'string' && p.length > 0 && p.length <= 1024 && !/[\u0000-\u001f\u007f-\u009f]/.test(p);
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');
const serialized = (value) => JSON.stringify(value, null, 2) + '\n'; // as StateRepo.writeJson writes it
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function check(ok, status, code) {
  if (!ok) throw new CommentError(status, code);
}
const checkId = (id, code = 'invalid_id') => check(typeof id === 'string' && ID.test(id), 400, code);
const checkPage = (page) => check(isPage(page), 400, 'invalid_page');
const checkScope = (scope) => check(isScope(scope), 400, 'invalid_scope');

// The file of a page. A leading "." or "~" is escaped, so a page never names
// a dotfile (the tombstones) or a hashed name; names too long for a file
// system are replaced by a hash (the page itself is in every record).
function pageFile(page) {
  const encoded = encodeURIComponent(page).replace(/^[.~]/, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return Buffer.byteLength(encoded) <= 200 ? `${encoded}.json` : `~${sha1(page)}.json`;
}

const mayChange = (user, comment) => Boolean(user.roles?.edit) || comment.authorId === user.id;
const by = (user) => ({ id: user.id, name: user.name });

function addEvent(comment, event) {
  comment.pagepolish ??= { sentIn: null, events: [] };
  comment.pagepolish.events = [...(comment.pagepolish.events ?? []), event].slice(-MAX_EVENTS);
}

export class Comments {
  #index = new Map(); // scope -> Map(id -> page), built on first use
  #lastStamp = 0;

  constructor(state) {
    this.state = state;
  }

  // ---- storage ----

  #file(scope, page) {
    return `comments/${scope}/${pageFile(page)}`;
  }

  #read(scope, page) {
    const list = this.state.readJson(this.#file(scope, page), []);
    return Array.isArray(list) ? list : [];
  }

  #write(scope, page, list) {
    this.state.writeJson(this.#file(scope, page), list);
    const ids = this.#index.get(scope);
    if (ids) for (const c of list) ids.set(c.id, page);
  }

  #pageFiles(scope) {
    return this.state.list(`comments/${scope}`).filter((name) => !name.startsWith('.') && name.endsWith('.json'));
  }

  // Every page's comments in a scope, as [page, list] pairs.
  #allPages(scope) {
    const out = [];
    for (const name of this.#pageFiles(scope)) {
      const list = this.state.readJson(`comments/${scope}/${name}`, []);
      if (Array.isArray(list) && list.length) out.push([list[0].page, list]);
    }
    return out;
  }

  #ids(scope) {
    let ids = this.#index.get(scope);
    if (!ids) {
      ids = new Map();
      for (const [, list] of this.#allPages(scope)) for (const c of list) ids.set(c.id, c.page);
      this.#index.set(scope, ids);
    }
    return ids;
  }

  // The comment with `id`, the list it is in and its position, or null.
  #locate(scope, id) {
    const ids = this.#ids(scope);
    const page = ids.get(id);
    if (page === undefined) return null;
    const list = this.#read(scope, page);
    const i = list.findIndex((c) => c.id === id);
    if (i === -1) {
      ids.delete(id);
      return null;
    }
    return { page, list, i, comment: list[i] };
  }

  #tombstones(scope) {
    const t = this.state.readJson(`comments/${scope}/${TOMBSTONES}`, {});
    return isObject(t) ? t : {};
  }

  // The located comment, or a 410 for a deleted id and a 404 for an unknown one.
  #existing(scope, id) {
    checkScope(scope);
    checkId(id);
    check(!Object.hasOwn(this.#tombstones(scope), id), 410, 'deleted');
    const found = this.#locate(scope, id);
    check(found, 404, 'not_found');
    return found;
  }

  // Strictly increasing, and later than `after`: the stale check orders by it.
  #stamp(after) {
    const t = Math.max(Date.now(), this.#lastStamp + 1, (Date.parse(after) || 0) + 1);
    this.#lastStamp = t;
    return new Date(t).toISOString();
  }

  // ---- Annotate's requests ----

  list(scope, page) {
    checkScope(scope);
    checkPage(page);
    const comments = this.#read(scope, page);
    return { comments, etag: `"${sha1(serialized(comments))}"` };
  }

  put(scope, id, body, user) {
    checkScope(scope);
    checkId(id);
    check(isObject(body), 400, 'invalid_body');
    checkPage(body.page);
    check(!Object.hasOwn(this.#tombstones(scope), id), 410, 'deleted');
    const incoming = {};
    for (const key of CLIENT_FIELDS) if (Object.hasOwn(body, key)) incoming[key] = body[key];
    const status = STATUSES.has(body.status) ? body.status : body.resolved === true ? 'resolved' : 'open';
    const resolved = CLOSED.has(status);

    const found = this.#locate(scope, id);
    if (!found) {
      const at = this.#stamp();
      const comment = {
        ...incoming, id, author: user.name, authorId: user.id, status, resolved,
        resolvedBy: resolved ? user.id : null, resolvedAt: resolved ? at : null,
        replies: [], createdAt: at, updatedAt: at,
        pagepolish: { sentIn: null, events: [{ at, by: by(user), kind: 'created' }] },
      };
      this.#write(scope, body.page, [...this.#read(scope, body.page), comment]);
      return { status: 201, comment };
    }

    const { page, list, i, comment: stored } = found;
    check(mayChange(user, stored), 403, 'not_owner');
    check(body.page === page, 400, 'page_mismatch');
    if (!(Date.parse(body.updatedAt) >= Date.parse(stored.updatedAt))) return { status: 409, comment: stored };

    const next = { ...stored, ...incoming, status, resolved };
    const statusChanged = status !== (stored.status ?? (stored.resolved ? 'resolved' : 'open'));
    if (!statusChanged && same(next, stored)) return { status: 200, comment: stored };
    const at = this.#stamp(stored.updatedAt);
    next.updatedAt = at;
    next.pagepolish = structuredClone(stored.pagepolish ?? { sentIn: null, events: [] });
    if (['type', 'text', 'color', 'anchor', 'geom'].some((k) => !same(stored[k], next[k]))) addEvent(next, { at, by: by(user), kind: 'edited' });
    if (statusChanged) {
      next.resolvedBy = resolved ? user.id : null;
      next.resolvedAt = resolved ? at : null;
      addEvent(next, { at, by: by(user), kind: 'status', from: stored.status ?? 'open', to: status });
    }
    if (!same(stored.assignee ?? null, next.assignee ?? null)) addEvent(next, { at, by: by(user), kind: 'assigned', to: next.assignee ?? null });
    list[i] = next;
    this.#write(scope, page, list);
    return { status: 200, comment: next };
  }

  // 204 also for an id that never existed: the client only wants it gone.
  remove(scope, id, user) {
    checkScope(scope);
    checkId(id);
    const tombstones = this.#tombstones(scope);
    if (Object.hasOwn(tombstones, id)) return 410;
    const found = this.#locate(scope, id);
    if (!found) return 204;
    if (!mayChange(user, found.comment)) return 403;
    found.list.splice(found.i, 1);
    this.#write(scope, found.page, found.list);
    this.#index.get(scope)?.delete(id);
    tombstones[id] = { at: new Date().toISOString(), by: user.id };
    this.state.writeJson(`comments/${scope}/${TOMBSTONES}`, tombstones);
    return 204;
  }

  addReply(scope, id, body, user) {
    check(isObject(body), 400, 'invalid_reply');
    checkId(body.id, 'invalid_reply');
    check(typeof body.text === 'string', 400, 'invalid_reply');
    const { page, list, i, comment } = this.#existing(scope, id);
    if (comment.replies.some((r) => r.id === body.id)) return comment; // a retry
    check(comment.replies.length < MAX_REPLIES, 422, 'too_many_replies');
    const at = this.#stamp(comment.updatedAt);
    comment.replies.push({ id: body.id, author: user.name, authorId: user.id, text: body.text, createdAt: at, editedAt: null });
    comment.updatedAt = at;
    addEvent(comment, { at, by: by(user), kind: 'replied', replyId: body.id });
    list[i] = comment;
    this.#write(scope, page, list);
    return comment;
  }

  removeReply(scope, id, rid, user) {
    checkId(rid);
    const { page, list, i, comment } = this.#existing(scope, id);
    const reply = comment.replies.find((r) => r.id === rid);
    if (!reply) return comment;
    check(reply.authorId === user.id || user.roles?.edit, 403, 'not_owner');
    const at = this.#stamp(comment.updatedAt);
    comment.replies = comment.replies.filter((r) => r.id !== rid);
    comment.updatedAt = at;
    addEvent(comment, { at, by: by(user), kind: 'reply_deleted', replyId: rid });
    list[i] = comment;
    this.#write(scope, page, list);
    return comment;
  }

  activity(scope, id) {
    return this.#existing(scope, id).comment.pagepolish?.events ?? [];
  }

  // ---- the review loop ----

  // Threads to send to the agent: not resolved, not yet sent, not empty.
  openThreads(scope) {
    checkScope(scope);
    const out = [];
    for (const [page, list] of this.#allPages(scope)) {
      for (const comment of list) {
        const said = (typeof comment.text === 'string' && comment.text.trim()) || comment.replies?.length;
        if (!comment.resolved && !comment.pagepolish?.sentIn && said) out.push({ page, comment });
      }
    }
    return out;
  }

  // Marks threads as sent in `ref` ("<reviewId>/<round>"). Not an edit of the
  // comment, so `updatedAt` stays (clients' stale checks are unaffected).
  markSent(scope, ids, ref) {
    checkScope(scope);
    const byPage = new Map();
    for (const id of ids) {
      const found = this.#locate(scope, id);
      if (!found) continue;
      const list = byPage.get(found.page) ?? found.list;
      byPage.set(found.page, list);
      const comment = list[found.i];
      comment.pagepolish ??= { sentIn: null, events: [] };
      comment.pagepolish.sentIn = ref;
      addEvent(comment, { at: new Date().toISOString(), by: null, kind: 'sent', ref });
    }
    for (const [page, list] of byPage) this.#write(scope, page, list);
  }

  // Makes the threads sent in `ref` open again, whatever their scope.
  reopen(ref) {
    for (const scope of this.state.list('comments').filter(isScope)) {
      for (const [page, list] of this.#allPages(scope)) {
        let changed = false;
        for (const comment of list) {
          if (comment.pagepolish?.sentIn !== ref) continue;
          comment.pagepolish.sentIn = null;
          addEvent(comment, { at: new Date().toISOString(), by: null, kind: 'reopened', ref });
          changed = true;
        }
        if (changed) this.#write(scope, page, list);
      }
    }
  }

  // The agent's answer, as a reply by "pagepolish". Null if the comment is gone.
  answer(scope, id, text, { resolve }) {
    checkScope(scope);
    const found = this.#locate(scope, id);
    if (!found) return null;
    const { page, list, i, comment } = found;
    const at = this.#stamp(comment.updatedAt);
    const replyId = `pp${crypto.randomBytes(9).toString('base64url')}`;
    comment.replies.push({ id: replyId, author: PAGEPOLISH.name, authorId: PAGEPOLISH.id, text, createdAt: at, editedAt: null });
    addEvent(comment, { at, by: PAGEPOLISH, kind: 'answered', replyId });
    if (resolve && !comment.resolved) {
      addEvent(comment, { at, by: PAGEPOLISH, kind: 'status', from: comment.status ?? 'open', to: 'resolved' });
      Object.assign(comment, { status: 'resolved', resolved: true, resolvedBy: PAGEPOLISH.id, resolvedAt: at });
    }
    comment.updatedAt = at;
    list[i] = comment;
    this.#write(scope, page, list);
    return comment;
  }
}
