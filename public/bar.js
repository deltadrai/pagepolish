/* pagepolish bar, served at /_pagepolish/bar.js and added to every page.
 * It asks the server who is signed in and where this page's discussion lives
 * (api/me), then:
 * - comment: starts the vendored Annotate on that discussion, synced with the
 *   server; when the session has ended, a change Annotate cannot send takes
 *   the browser through the login and back to this page (Annotate keeps the
 *   change queued in localStorage and sends it then);
 * - edit: shows how many threads are open and the editor's controls:
 *   on a live page of a git site "Send to agent" and the site's open reviews;
 *   on a preview the round's status, summary, warnings and diff, "Send to
 *   agent" (the next round), "Publish" and "Discard"; on a folder page
 *   "Send to agent" and the page's last agent edit with its backup.
 * The agent writes the preview, and a page runs in the browser with the
 * visitor's rights: while a round has warnings this user has not
 * acknowledged, the server holds the preview (api/me says `held`). The bar
 * then shows the warnings and "Open the preview anyway", which acknowledges
 * them on the server (to anyone who may view); it never loads a held
 * preview by itself.
 * Server and comment text only ever goes in as textContent.
 * One file, no build step, no dependencies. */
(function () {
  'use strict';
  if (window.__pagepolishBar) return;
  window.__pagepolishBar = true;

  var APP = '/_pagepolish';
  var NOTICE_KEY = '__pagepolish_notice';
  var STRINGS = {
    en: {
      openThreads: function (n) { return n === 1 ? '1 open thread' : n + ' open threads'; },
      send: 'Send to agent', publish: 'Publish', discard: 'Discard', preview: 'Preview', live: 'Live page',
      changes: 'Changes', loading: 'Loading …', round: function (n) { return 'Round ' + n + ': '; },
      reviewBy: function (name) { return 'Review by ' + name + ': '; },
      backup: function (names) { return 'Backup: ' + names; },
      openAnyway: 'Open the preview anyway', withWarnings: ' (with warnings)',
      published: 'Published.', discarded: 'Discarded; the threads are open again.', failedRequest: 'The request failed.',
      phase: {
        new: 'No round yet', queued: 'Queued …', running: 'The agent is revising the page …', ready: 'Preview ready',
        'no-changes': 'No change needed', failed: 'Failed – please send again',
        rejected: 'Undone: the agent changed files it may not change', publishing: 'Publishing …', accepted: 'Published', discarded: 'Discarded',
      },
      job: {
        queued: 'Queued …', running: 'The agent is editing the page …', done: 'Done', refused: 'Refused',
        conflict: 'Not written: the page changed meanwhile', failed: 'Failed',
      },
    },
    de: {
      openThreads: function (n) { return n === 1 ? '1 offene Diskussion' : n + ' offene Diskussionen'; },
      send: 'An Agent senden', publish: 'Veröffentlichen', discard: 'Verwerfen', preview: 'Vorschau', live: 'Live-Seite',
      changes: 'Änderungen', loading: 'Wird geladen …', round: function (n) { return 'Runde ' + n + ': '; },
      reviewBy: function (name) { return 'Review von ' + name + ': '; },
      backup: function (names) { return 'Sicherung: ' + names; },
      openAnyway: 'Vorschau trotzdem öffnen', withWarnings: ' (mit Warnungen)',
      published: 'Veröffentlicht.', discarded: 'Verworfen; die Diskussionen sind wieder offen.', failedRequest: 'Die Anfrage ist fehlgeschlagen.',
      phase: {
        new: 'Noch keine Runde', queued: 'In der Warteschlange …', running: 'KI überarbeitet die Seite …', ready: 'Vorschau bereit',
        'no-changes': 'Keine Änderung nötig', failed: 'Fehlgeschlagen – Feedback bitte erneut senden',
        rejected: 'Verworfen: KI hat unerlaubte Dateien geändert', publishing: 'Wird veröffentlicht …', accepted: 'Veröffentlicht', discarded: 'Verworfen',
      },
      job: {
        queued: 'In der Warteschlange …', running: 'KI überarbeitet die Seite …', done: 'Erledigt', refused: 'Abgelehnt',
        conflict: 'Nicht geschrieben: die Seite wurde inzwischen geändert', failed: 'Fehlgeschlagen',
      },
    },
  };
  var t = STRINGS[/^de/i.test(navigator.language || '') ? 'de' : 'en'];
  var BUSY = { queued: 1, running: 1, publishing: 1 };

  var me = null, timer = 0, leaving = false, annotating = false, acting = false, problem = '', notice = '';
  var seenBusy = false; // this page has seen the agent at work on it
  var diffOpen = false, diffText = null;
  try {
    notice = sessionStorage.getItem(NOTICE_KEY) || '';
    sessionStorage.removeItem(NOTICE_KEY);
  } catch (e) { /* no storage */ }

  function fetchMe() {
    return fetch(APP + '/api/me?path=' + encodeURIComponent(location.pathname), {
      credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' },
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (data) {
      me = data;
      if (!follow()) render();
      return data;
    });
  }

  // ---- Annotate ---------------------------------------------------------------
  // Annotate asks for a token when it starts and after a 401. Without a
  // session the last token goes back: the retry then fails again, and for a
  // write Annotate holds its queue and calls onUnauthorized; reads just retry.
  function getToken() {
    return fetchMe().then(function (data) { return data.token; }, function () { return me.token; });
  }
  function getReviewer() {
    return { id: me.user.id, name: me.user.name, role: me.user.roles.edit ? 'author' : 'reviewer' };
  }
  function onUnauthorized() {
    if (leaving) return;
    leaving = true;
    location.href = APP + '/login?next=' + encodeURIComponent(location.pathname + location.search);
  }

  function startAnnotate(context) {
    var config = {
      api: APP + '/api', reviewId: context.scope, page: context.page, credentials: 'same-origin', pollInterval: 5000,
      auth: { getToken: getToken, getReviewer: getReviewer, onUnauthorized: onUnauthorized },
    };
    annotating = true;
    render();
    // Annotate starts itself from window.AnnotateConfig when its script runs,
    // so no unconfigured instance ever appears; a copy the page brought some
    // other way is started again with this configuration.
    window.AnnotateConfig = config;
    var ours = function () { return window.Annotate.config && window.Annotate.config.reviewId === context.scope; };
    if (window.Annotate) {
      window.Annotate.init(config);
      return;
    }
    var script = document.createElement('script');
    script.src = APP + '/annotate.js';
    script.onload = function () { if (window.Annotate && !ours()) window.Annotate.init(config); };
    document.head.appendChild(script);
  }

  // ---- what the page is about ----------------------------------------------
  function editing() { return !!(me && me.context && me.user.roles.edit); }
  // On a preview, api/me lists the preview's own review first.
  function review() { return me && me.context && me.context.kind === 'preview' && me.reviews && me.reviews[0]; }
  function job() { return me && me.folderEdit; }
  function lastRound(r) { return r.rounds[r.rounds.length - 1]; }
  function warned(r) { return r.rounds.filter(function (x) { return x.warnings.length; }); }
  // A held preview shows the warnings to anyone who may view it, not only editors.
  function heldHere() { return !!(review() && review().held); }

  function busy() {
    if (!editing()) return false;
    var kind = me.context.kind;
    if (kind === 'preview') return !!(review() && BUSY[review().phase]);
    if (kind === 'folder') return !!(job() && BUSY[job().status]);
    return (me.reviews || []).some(function (r) { return BUSY[r.phase]; });
  }

  // This page under a review's preview: "/<site>/a/b.html" → "/_pagepolish/preview/<id>/a/b.html".
  function previewUrl(r) {
    var prefix = '/' + encodeURIComponent(me.context.site) + '/';
    var live = me.context.live;
    return r.preview + (live.indexOf(prefix) === 0 ? live.slice(prefix.length) : '');
  }

  function leave(url, text) {
    try { sessionStorage.setItem(NOTICE_KEY, text); } catch (e) { /* no storage */ }
    leaving = true;
    location.href = url;
  }

  // Follows what happened while the bar watched: a published or discarded
  // review sends the browser to the live page; once the agent is done with
  // this page, the page is loaded again to show its new content, unless any
  // review is held for this user (the bar then shows the warnings and the
  // button that acknowledges them). True when the page is being left.
  function follow() {
    if (leaving || !editing()) return leaving;
    var r = review(), j = job();
    if (r && r.status === 'accepted') {
      leave(me.context.live, t.published + (r.notice ? ' ' + r.notice : ''));
      return true;
    }
    if (r && r.status === 'discarded') {
      leave(me.context.live, t.discarded);
      return true;
    }
    var now = busy();
    if (seenBusy && !now) {
      seenBusy = false;
      var changed = r ? lastRound(r) && lastRound(r).files.length : j && j.status === 'done' && j.files.length;
      if (changed && !(r && r.held)) {
        leaving = true;
        location.reload();
        return true;
      }
    }
    if (now) seenBusy = true;
    return false;
  }

  // ---- actions ------------------------------------------------------------------
  function post(url, body) {
    acting = true;
    problem = '';
    render();
    var headers = { Accept: 'application/json', Authorization: 'Bearer ' + me.token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(APP + '/api/' + url, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(function (res) {
      return res.json().then(null, function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || t.failedRequest);
        return data;
      });
    }).then(function (data) {
      acting = false;
      return data;
    }, function (error) {
      acting = false;
      problem = error.message || t.failedRequest;
      render();
      throw error;
    });
  }
  function after() { return fetchMe().then(function () { refreshSoon(3000); }, function () {}); }
  function ignore() { /* the bar shows the problem */ }

  function sendSite() {
    post('sites/' + encodeURIComponent(me.context.site) + '/send').then(function (view) {
      leaving = true;
      location.href = previewUrl(view);
    }, ignore);
  }
  function sendReview() { post('reviews/' + review().id + '/send').then(after, ignore); }
  function publish() { post('reviews/' + review().id + '/publish').then(after, ignore); }
  function discard() {
    post('reviews/' + review().id + '/discard').then(function () { leave(me.context.live, t.discarded); }, ignore);
  }
  function acknowledge() {
    var r = review(), all = warned(r);
    post('reviews/' + r.id + '/ack', { round: all[all.length - 1].n }).then(function () {
      leaving = true;
      location.reload();
    }, ignore);
  }
  function sendFolder() { post('folder/send', { page: me.context.page }).then(after, ignore); }

  function toggleDiff(details) {
    diffOpen = details.open;
    if (!diffOpen || diffText !== null) return;
    diffText = t.loading;
    fetch(APP + '/api/reviews/' + review().id + '/diff', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (text) { diffText = text; render(); }, function () { diffText = null; problem = t.failedRequest; render(); });
  }

  // ---- the bar ----------------------------------------------------------------
  var host = document.createElement('div');
  host.id = '__pagepolish_bar';
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' +
    ':host{all:initial}' +
    '.bar{position:fixed;right:16px;bottom:16px;z-index:2147482000;max-width:min(380px,calc(100vw - 32px));max-height:70vh;overflow:auto;' +
    'font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2328;background:#fff;' +
    'border:1px solid #d0d7de;border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.12);padding:6px 12px}' +
    /* Annotate's launcher and toolbar take the corner: sit above and beside them. */
    '.bar.beside{right:84px;bottom:80px}' +
    '.bar>*{margin:4px 0}' +
    'button{font:inherit;padding:2px 8px;margin-right:6px;border:1px solid #d0d7de;border-radius:6px;background:#f6f8fa;color:inherit;cursor:pointer}' +
    'button.primary{background:#1f883d;border-color:#1f883d;color:#fff}' +
    'button:disabled{opacity:.5;cursor:default}' +
    'a{color:#0969da;margin-left:6px}' +
    '.summary{white-space:pre-wrap}' +
    '.error{color:#cf222e}.warning{color:#9a6700}.notice{color:#1a7f37}' +
    'summary{cursor:pointer}' +
    'pre{max-height:40vh;overflow:auto;font:12px/1.35 ui-monospace,monospace;background:#f6f8fa;padding:6px;margin:4px 0;white-space:pre}' +
    'ul{padding-left:18px}' +
    '[hidden]{display:none}' +
    '@media print{.bar{display:none}}' +
    '</style><div class="bar" hidden></div>';
  var bar = root.querySelector('.bar');

  // An element with a class, its text set as textContent, and children.
  function el(tag, cls, text, children) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    (children || []).forEach(function (child) { node.appendChild(child); });
    return node;
  }
  function button(action, text, onclick, enabled, primary) {
    var b = el('button', primary ? 'primary' : '', text);
    b.setAttribute('data-action', action);
    b.disabled = !enabled || acting;
    b.addEventListener('click', onclick);
    return b;
  }
  function link(href, text) {
    var a = el('a', '', text);
    a.href = href;
    return a;
  }
  function countRow(onSend) {
    var n = me.context.openThreads;
    return el('div', 'row', null, [el('span', 'count', t.openThreads(n)), el('span', '', ' · '), button('send', t.send, onSend, n > 0 && !busy())]);
  }

  function sitePart(parts) {
    parts.push(countRow(sendSite));
    var items = (me.reviews || []).map(function (r) {
      var marker = warned(r).length ? [el('span', 'warning', t.withWarnings)] : [];
      return el('li', '', t.reviewBy(r.requester) + (t.phase[r.phase] || r.phase), marker.concat([link(previewUrl(r), t.preview)]));
    });
    if (items.length) parts.push(el('ul', 'reviews', null, items));
  }

  function previewPart(parts) {
    var r = review();
    if (!r) return;
    var round = lastRound(r);
    var running = !!BUSY[r.phase];
    parts.push(el('div', 'status', (round && r.phase !== 'publishing' ? t.round(round.n) : '') + (t.phase[r.phase] || r.phase)));
    if (round && round.summary && !running) parts.push(el('div', 'summary', round.summary));
    if (r.error) parts.push(el('div', 'error', r.error));
    if (round && round.error && !running) parts.push(el('div', 'error', round.error));
    if (r.notice) parts.push(el('div', 'warning', r.notice));
    if (r.held && !running) heldPart(parts, r);
    else if (round && !running && round.warnings.length) parts.push(warningList(round.warnings));
    var committed = r.rounds.some(function (x) { return x.commit; });
    if (committed) {
      var details = el('details', 'diff', null, [el('summary', '', t.changes), el('pre', '', diffText)]);
      details.open = diffOpen;
      details.addEventListener('toggle', function () { toggleDiff(details); });
      parts.push(details);
    }
    parts.push(countRow(sendReview));
    parts.push(el('div', 'row', null, [
      button('publish', t.publish, publish, committed && !running, true),
      button('discard', t.discard, discard, !running),
      link(me.context.live, t.live),
    ]));
  }

  function warningList(warnings) {
    return el('ul', 'warnings', null, warnings.map(function (w) { return el('li', 'warning', w); }));
  }
  // The review's warnings by round, and the button that acknowledges them.
  function heldPart(parts, r) {
    parts.push(warningList(warned(r).reduce(function (all, x) {
      return all.concat(x.warnings.map(function (w) { return t.round(x.n) + w; }));
    }, [])));
    var anyway = button('ack', t.openAnyway, acknowledge, !BUSY[r.phase]);
    anyway.className = 'open-anyway';
    parts.push(el('div', 'row', null, [anyway]));
  }

  function folderPart(parts) {
    parts.push(countRow(sendFolder));
    var j = job();
    if (!j) return;
    parts.push(el('div', 'status', t.job[j.status] || j.status));
    var names = Object.keys(j.backups || {}).map(function (rel) { return j.backups[rel].split('/').pop(); });
    if (j.status === 'done' && names.length) parts.push(el('div', 'backup', t.backup(names.join(', '))));
    if (j.status === 'refused' || j.status === 'conflict' || j.status === 'failed') parts.push(el('div', 'message error', j.message));
    else if (j.status === 'done' && j.message) parts.push(el('div', 'message', j.message));
  }

  function render() {
    var show = editing() || heldHere();
    bar.hidden = !show;
    bar.className = 'bar' + (annotating ? ' beside' : '');
    if (!show) {
      bar.replaceChildren();
      return;
    }
    var parts = [];
    if (notice) parts.push(el('div', 'notice', notice));
    var kind = me.context.kind;
    if (!editing()) heldPart(parts, review());
    else if (kind === 'site') sitePart(parts);
    else if (kind === 'preview') previewPart(parts);
    else if (kind === 'folder') folderPart(parts);
    if (problem) parts.push(el('div', 'problem error', problem));
    bar.replaceChildren.apply(bar, parts);
  }

  // Editors' view follows the discussion and the agent: after this browser's
  // own changes reach the server, every 3 s while the agent works, and now
  // and then otherwise.
  function refreshSoon(delay) {
    clearTimeout(timer);
    timer = setTimeout(function () {
      if (leaving) return;
      if (document.hidden && !busy()) return refreshSoon(15000);
      fetchMe().then(null, function () {}).then(function () { refreshSoon(busy() ? 3000 : 15000); });
    }, delay);
  }

  document.body.appendChild(host);
  fetchMe().then(function (data) {
    if (!data.context) return;
    if (data.user.roles.comment) startAnnotate(data.context);
    if (data.user.roles.edit) {
      window.addEventListener('annotate:sync', function (e) { if (e.detail && e.detail.state === 'idle') refreshSoon(300); });
      document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshSoon(0); });
      refreshSoon(busy() ? 3000 : 15000);
    }
  }, function () { /* no session or no network: the page stays as it is */ });
})();
