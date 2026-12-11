import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CommentError, Comments, isScope } from '../../src/comments.mjs';
import { StateRepo } from '../../src/state.mjs';
import { tmpDir } from '../helpers.mjs';

const anna = { id: 'anna', name: 'Anna', roles: { view: true, comment: true, edit: false } };
const ben = { id: 'ben', name: 'Ben', roles: { view: true, comment: true, edit: false } };
const lead = { id: 'lead', name: 'Lea', roles: { view: true, comment: true, edit: true } };
const SCOPE = 'live~sample';
const PAGE = '/sample/index.html';

// A state repository without a remote: reads and writes need only the
// working tree (and .git for the temporary files).
function store() {
  const dir = tmpDir('comments-');
  fs.mkdirSync(path.join(dir, '.git'));
  const state = new StateRepo({ url: 'unused', dir, pushSeconds: 3600 });
  return { state, dir, comments: new Comments(state) };
}

// What Annotate 1.6.0 sends for a new comment (serialize(normalizeComment(c))).
function draft(id, extra = {}) {
  const now = new Date().toISOString();
  return {
    schema: 2, id, page: PAGE, url: `http://example.test${PAGE}`, type: 'note', author: 'Anna', authorId: 'anna',
    text: `text of ${id}`, color: '#f59e0b', anchor: null, geom: null, visibility: 'shared', status: 'open',
    resolved: false, resolvedBy: null, resolvedAt: null, assignee: null, assignedAt: null, replies: [],
    createdAt: now, updatedAt: now, editedAt: null, ...extra,
  };
}

test('scopes', () => {
  for (const s of ['live~sample', 'live~a.b_c-d', 'folder', '0123456789', 'abcdef0123']) assert.equal(isScope(s), true, s);
  for (const s of ['live~', 'live~../x', 'live~.git', 'Folder', '012345678', '0123456789a', 'ABCDEF0123', 'x', '', 'live~a/b', null]) {
    assert.equal(isScope(s), false, String(s));
  }
});

test('author comes from the session', () => {
  const { comments, dir } = store();
  const body = draft('c1', { author: 'Mallory', authorId: 'mallory', createdAt: '2000-01-01T00:00:00.000Z',
    pagepolish: { sentIn: 'abcdef0123/1', events: [] }, replies: [{ id: 'r1', author: 'Mallory', text: 'x' }] });
  const { status, comment } = comments.put(SCOPE, 'c1', body, anna);
  assert.equal(status, 201);
  assert.equal(comment.author, 'Anna');
  assert.equal(comment.authorId, 'anna');
  assert.equal(comment.id, 'c1');
  assert.deepEqual(comment.replies, []);
  assert.notEqual(comment.createdAt, '2000-01-01T00:00:00.000Z');
  assert.equal(comment.pagepolish.sentIn, null);
  assert.deepEqual(comment.pagepolish.events.map((e) => [e.kind, e.by.id]), [['created', 'anna']]);
  assert.equal(comment.text, 'text of c1');
  assert.equal(comment.color, '#f59e0b');

  const file = path.join(dir, 'comments', SCOPE, `${encodeURIComponent(PAGE)}.json`);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].author, 'Anna');

  // An edit by the editor keeps the original author.
  const { comment: edited } = comments.put(SCOPE, 'c1', { ...body, text: 'new', updatedAt: comment.updatedAt }, lead);
  assert.equal(edited.author, 'Anna');
  assert.equal(edited.text, 'new');
  assert.ok(edited.updatedAt > comment.updatedAt);
});

test('stale PUT answers 409 with the stored comment', () => {
  const { comments } = store();
  const first = comments.put(SCOPE, 'c1', draft('c1'), anna).comment;
  const second = comments.put(SCOPE, 'c1', { ...draft('c1'), text: 'two', updatedAt: first.updatedAt }, anna);
  assert.equal(second.status, 200);
  // A client that still holds the first version's stamp.
  const stale = comments.put(SCOPE, 'c1', { ...draft('c1'), text: 'three', updatedAt: first.updatedAt }, anna);
  assert.equal(stale.status, 409);
  assert.equal(stale.comment.text, 'two');
  assert.equal(stale.comment.updatedAt, second.comment.updatedAt);
  // Nothing changed: no new stamp, no write.
  const same = comments.put(SCOPE, 'c1', { ...draft('c1'), text: 'two', updatedAt: second.comment.updatedAt }, anna);
  assert.equal(same.status, 200);
  assert.equal(same.comment.updatedAt, second.comment.updatedAt);
});

test('only the author or an editor changes a comment; it never moves to another page', () => {
  const { comments } = store();
  const { comment } = comments.put(SCOPE, 'c1', draft('c1'), anna);
  assert.throws(() => comments.put(SCOPE, 'c1', { ...draft('c1'), text: 'ben was here', updatedAt: comment.updatedAt }, ben),
    (e) => e instanceof CommentError && e.status === 403);
  assert.throws(() => comments.put(SCOPE, 'c1', { ...draft('c1'), page: '/other.html', updatedAt: comment.updatedAt }, anna),
    (e) => e instanceof CommentError && e.status === 400);
});

test('resolving is recorded with the session user', () => {
  const { comments } = store();
  const { comment } = comments.put(SCOPE, 'c1', draft('c1'), anna);
  const { comment: resolved } = comments.put(SCOPE, 'c1', { ...draft('c1'), status: 'resolved', resolved: true, resolvedBy: 'mallory', updatedAt: comment.updatedAt }, lead);
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolvedBy, 'lead');
  assert.ok(resolved.resolvedAt);
  assert.deepEqual(resolved.pagepolish.events.at(-1), { at: resolved.updatedAt, by: { id: 'lead', name: 'Lea' }, kind: 'status', from: 'open', to: 'resolved' });
  assert.deepEqual(comments.activity(SCOPE, 'c1').map((e) => e.kind), ['created', 'status']);
});

test('only author or edit may delete', () => {
  const { comments } = store();
  comments.put(SCOPE, 'c1', draft('c1'), anna);
  assert.equal(comments.remove(SCOPE, 'c1', ben), 403);
  assert.equal(comments.list(SCOPE, PAGE).comments.length, 1);
  assert.equal(comments.remove(SCOPE, 'c1', lead), 204);
  assert.equal(comments.list(SCOPE, PAGE).comments.length, 0);
  assert.equal(comments.remove(SCOPE, 'c1', lead), 410);
  assert.equal(comments.remove(SCOPE, 'never', lead), 204);
  // A deleted id stays deleted, also for writes and replies, also after a restart.
  const again = new Comments(comments.state);
  assert.throws(() => again.put(SCOPE, 'c1', draft('c1'), anna), (e) => e.status === 410);
  assert.throws(() => again.addReply(SCOPE, 'c1', { id: 'r1', text: 'hi' }, anna), (e) => e.status === 410);
});

test('ETag/304', () => {
  const { comments } = store();
  const empty = comments.list(SCOPE, PAGE);
  assert.deepEqual(empty.comments, []);
  assert.match(empty.etag, /^"[0-9a-f]{40}"$/);
  assert.equal(comments.list(SCOPE, '/other.html').etag, empty.etag);
  comments.put(SCOPE, 'c1', draft('c1'), anna);
  const one = comments.list(SCOPE, PAGE);
  assert.notEqual(one.etag, empty.etag);
  assert.equal(comments.list(SCOPE, PAGE).etag, one.etag);
  comments.addReply(SCOPE, 'c1', { id: 'r1', text: 'hi' }, ben);
  assert.notEqual(comments.list(SCOPE, PAGE).etag, one.etag);
});

test('replies carry the session author; only their author or an editor removes them', () => {
  const { comments } = store();
  comments.put(SCOPE, 'c1', draft('c1'), anna);
  const replied = comments.addReply(SCOPE, 'c1', { id: 'r1', text: 'me too', author: 'Mallory' }, ben);
  assert.deepEqual(replied.replies.map((r) => [r.id, r.author, r.authorId, r.text]), [['r1', 'Ben', 'ben', 'me too']]);
  // The same reply again (a retry) changes nothing.
  assert.equal(comments.addReply(SCOPE, 'c1', { id: 'r1', text: 'me too' }, ben).replies.length, 1);
  assert.throws(() => comments.removeReply(SCOPE, 'c1', 'r1', anna), (e) => e.status === 403);
  assert.equal(comments.removeReply(SCOPE, 'c1', 'r1', ben).replies.length, 0);
  assert.throws(() => comments.addReply(SCOPE, 'nope', { id: 'r2', text: 'x' }, ben), (e) => e.status === 404);
  assert.deepEqual(comments.activity(SCOPE, 'c1').map((e) => e.kind), ['created', 'replied', 'reply_deleted']);
});

test('openThreads skips resolved and sent threads', () => {
  const { comments } = store();
  comments.put(SCOPE, 'open', draft('open'), anna);
  comments.put(SCOPE, 'other-page', draft('other-page', { page: '/sample/b.html' }), anna);
  comments.put(SCOPE, 'resolved', draft('resolved', { status: 'resolved', resolved: true }), anna);
  comments.put(SCOPE, 'wontfix', draft('wontfix', { status: 'wont_fix' }), anna);
  comments.put(SCOPE, 'sent', draft('sent'), anna);
  comments.put(SCOPE, 'empty', draft('empty', { text: '' }), anna);
  comments.put(SCOPE, 'empty-replied', draft('empty-replied', { text: '' }), anna);
  comments.addReply(SCOPE, 'empty-replied', { id: 'r1', text: 'this one' }, ben);
  comments.put('folder', 'elsewhere', draft('elsewhere'), anna);
  comments.markSent(SCOPE, ['sent'], 'abcdef0123/1');

  const ids = (scope) => comments.openThreads(scope).map((t) => t.comment.id).sort();
  assert.deepEqual(ids(SCOPE), ['empty-replied', 'open', 'other-page']);
  assert.equal(comments.openThreads(SCOPE).find((t) => t.comment.id === 'other-page').page, '/sample/b.html');

  comments.markSent(SCOPE, ['open', 'other-page'], 'abcdef0123/2');
  assert.deepEqual(ids(SCOPE), ['empty-replied']);
  assert.equal(comments.list(SCOPE, PAGE).comments.find((c) => c.id === 'open').pagepolish.sentIn, 'abcdef0123/2');
  assert.equal(comments.activity(SCOPE, 'open').at(-1).kind, 'sent');

  comments.reopen('abcdef0123/2');
  assert.deepEqual(ids(SCOPE), ['empty-replied', 'open', 'other-page']);
  assert.equal(comments.activity(SCOPE, 'open').at(-1).kind, 'reopened');
  assert.deepEqual(ids('folder'), ['elsewhere']);
});

test('answer adds a reply by pagepolish and may resolve', () => {
  const { comments } = store();
  const { comment } = comments.put(SCOPE, 'c1', draft('c1'), anna);
  const answered = comments.answer(SCOPE, 'c1', 'Done: the price is fixed.', { resolve: true });
  assert.equal(answered.replies.at(-1).author, 'pagepolish');
  assert.equal(answered.replies.at(-1).authorId, 'pagepolish');
  assert.equal(answered.replies.at(-1).text, 'Done: the price is fixed.');
  assert.match(answered.replies.at(-1).id, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(answered.resolved, true);
  assert.equal(answered.status, 'resolved');
  assert.ok(answered.updatedAt > comment.updatedAt);
  const kept = comments.answer(SCOPE, 'c1', 'More.', { resolve: false });
  assert.equal(kept.resolved, true);
  assert.equal(kept.replies.length, 2);
  assert.deepEqual(comments.activity(SCOPE, 'c1').map((e) => e.kind), ['created', 'answered', 'status', 'answered']);
  assert.equal(comments.answer(SCOPE, 'gone', 'x', { resolve: false }), null);
});

test('at most 100 events are kept per comment', () => {
  const { comments } = store();
  comments.put(SCOPE, 'c1', draft('c1'), anna);
  for (let i = 0; i < 120; i++) comments.addReply(SCOPE, 'c1', { id: `r${i}`, text: 'x' }, ben);
  const events = comments.activity(SCOPE, 'c1');
  assert.equal(events.length, 100);
  assert.equal(events.at(-1).kind, 'replied');
});

test('page keys with non-ASCII survive storage', () => {
  const { comments, state } = store();
  const page = '001 beispiel-blatt-ü×.html';
  comments.put(SCOPE, 'c1', draft('c1', { page }), anna);
  // A page that would otherwise make a dotfile, and one too long for a file name.
  comments.put(SCOPE, 'c2', draft('c2', { page: '.deleted' }), anna);
  const long = `/${'ü'.repeat(1000)}`;
  comments.put(SCOPE, 'c3', draft('c3', { page: long }), anna);
  comments.remove(SCOPE, 'c2', anna);
  comments.put(SCOPE, 'c4', draft('c4', { page: '.deleted' }), anna);

  const fresh = new Comments(state);
  assert.deepEqual(fresh.list(SCOPE, page).comments.map((c) => [c.id, c.page]), [['c1', page]]);
  assert.deepEqual(fresh.list(SCOPE, long).comments.map((c) => c.id), ['c3']);
  assert.deepEqual(fresh.list(SCOPE, '.deleted').comments.map((c) => c.id), ['c4']);
  assert.deepEqual(fresh.openThreads(SCOPE).map((t) => t.page).sort(), ['.deleted', '/' + 'ü'.repeat(1000), page].sort());
  // The index finds a comment by id after a restart.
  assert.equal(fresh.addReply(SCOPE, 'c1', { id: 'r1', text: 'ok' }, ben).page, page);
});

test('bad ids and pages are refused', () => {
  const { comments } = store();
  for (const id of ['', 'a/b', 'x'.repeat(65), 'ü', 'a.b']) {
    assert.throws(() => comments.put(SCOPE, id, draft('x'), anna), (e) => e.status === 400, id);
  }
  for (const page of ['', 'a\0b', 'a\nb', 'x'.repeat(1025), 7, undefined]) {
    assert.throws(() => comments.put(SCOPE, 'c1', draft('c1', { page }), anna), (e) => e.status === 400, String(page));
  }
  assert.throws(() => comments.put(SCOPE, 'c1', [], anna), (e) => e.status === 400);
  assert.throws(() => comments.addReply(SCOPE, 'c1', { id: 'a b', text: 'x' }, anna), (e) => e.status === 400);
  assert.throws(() => comments.list(SCOPE, ''), (e) => e.status === 400);
});
