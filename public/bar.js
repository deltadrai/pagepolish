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
 * preview by itself. The server's held page (#__pagepolish_held) lists the
 * warnings itself and carries "Discard the review" and "Open the preview
 * anyway": the bar runs those buttons and then only points to the page.
 * Where it shows: for anyone who comments, inside Annotate's own interface —
 * a "Polisher" section in the Comments panel (above its footer), a polisher
 * button in Annotate's toolbar whose badge counts the open threads (or says
 * "!" while warnings wait) and which pulses while the polisher works, and
 * the collapsed Review pill pulsing too. (The bot is called the polisher
 * wherever people read about it; "agent" stays in the code and the API.) Annotate 1.6.0 has no extension API, so
 * this relies on its element ids (#__an_panel, #__an_foot, #__an_bar,
 * #__an_launch) and theme variables (--an-*); it re-attaches when Annotate
 * rebuilds its interface. Without Annotate (view only: a held preview's
 * warnings and "Open the preview anyway") or when its interface cannot be
 * found, the same content shows in a floating card of its own.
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
      agent: 'Polisher', agentTip: 'Polisher  ·  open threads, rounds, publish', working: 'The polisher is working',
      send: 'Send to polisher', publish: 'Publish', discard: 'Discard', preview: 'Preview', live: 'Live page',
      changes: 'Changes', loading: 'Loading …', round: function (n) { return 'Round ' + n + ': '; },
      reviewBy: function (name) { return 'Review by ' + name + ': '; },
      backup: function (names) { return 'Backup: ' + names; },
      idle: function (n, left) {
        return 'Idle for ' + n + (n === 1 ? ' day' : ' days') + ': publish, send another round or discard.' +
          (left === null || left === undefined ? '' : ' It is discarded automatically ' + (left ? 'in ' + left + (left === 1 ? ' day.' : ' days.') : 'soon.'));
      },
      idleShort: function (n) { return ' · idle ' + n + (n === 1 ? ' day' : ' days'); },
      openAnyway: 'Open the preview anyway', withWarnings: ' (with warnings)',
      heldOnPage: 'Preview held: the warnings and your choices are on this page.',
      published: 'Published.', discarded: 'Discarded; the threads are open again.', failedRequest: 'The request failed.',
      phase: {
        new: 'No round yet', queued: 'Queued …', running: 'The polisher is revising the page …', ready: 'Preview ready',
        'no-changes': 'No change needed', failed: 'Failed – please send again',
        rejected: 'Undone: the polisher changed files it may not change', publishing: 'Publishing …', accepted: 'Published', discarded: 'Discarded',
      },
      job: {
        queued: 'Queued …', running: 'The polisher is editing the page …', done: 'Done', refused: 'Refused',
        conflict: 'Not written: the page changed meanwhile', failed: 'Failed',
      },
    },
    de: {
      openThreads: function (n) { return n === 1 ? '1 offene Diskussion' : n + ' offene Diskussionen'; },
      agent: 'Polisher', agentTip: 'Polisher  ·  offene Diskussionen, Runden, Veröffentlichen', working: 'Der Polisher arbeitet',
      send: 'An den Polisher senden', publish: 'Veröffentlichen', discard: 'Verwerfen', preview: 'Vorschau', live: 'Live-Seite',
      changes: 'Änderungen', loading: 'Wird geladen …', round: function (n) { return 'Runde ' + n + ': '; },
      reviewBy: function (name) { return 'Review von ' + name + ': '; },
      backup: function (names) { return 'Sicherung: ' + names; },
      idle: function (n, left) {
        return 'Seit ' + n + (n === 1 ? ' Tag' : ' Tagen') + ' ruhig: veröffentlichen, eine weitere Runde senden oder verwerfen.' +
          (left === null || left === undefined ? '' : ' Wird ' + (left ? 'in ' + left + (left === 1 ? ' Tag' : ' Tagen') : 'demnächst') + ' automatisch verworfen.');
      },
      idleShort: function (n) { return ' · seit ' + n + (n === 1 ? ' Tag' : ' Tagen') + ' ruhig'; },
      openAnyway: 'Vorschau trotzdem öffnen', withWarnings: ' (mit Warnungen)',
      heldOnPage: 'Vorschau angehalten: die Warnungen und Ihre Wahl stehen auf dieser Seite.',
      published: 'Veröffentlicht.', discarded: 'Verworfen; die Diskussionen sind wieder offen.', failedRequest: 'Die Anfrage ist fehlgeschlagen.',
      phase: {
        new: 'Noch keine Runde', queued: 'In der Warteschlange …', running: 'Der Polisher überarbeitet die Seite …', ready: 'Vorschau bereit',
        'no-changes': 'Keine Änderung nötig', failed: 'Fehlgeschlagen – Feedback bitte erneut senden',
        rejected: 'Verworfen: der Polisher hat unerlaubte Dateien geändert', publishing: 'Wird veröffentlicht …', accepted: 'Veröffentlicht', discarded: 'Verworfen',
      },
      job: {
        queued: 'In der Warteschlange …', running: 'Der Polisher überarbeitet die Seite …', done: 'Erledigt', refused: 'Abgelehnt',
        conflict: 'Nicht geschrieben: die Seite wurde inzwischen geändert', failed: 'Fehlgeschlagen',
      },
    },
  };
  var t = STRINGS[/^de/i.test(navigator.language || '') ? 'de' : 'en'];
  var BUSY = { queued: 1, running: 1, publishing: 1 };

  var me = null, timer = 0, leaving = false, annotating = false, acting = false, problem = '', notice = '';
  // Annotate's interface: 'none' (not started), 'waiting' (started, interface
  // not found yet), 'ready' (the agent section sits in its panel) or 'failed'
  // (not found in time: the floating card takes over).
  var annotateUi = 'none';
  var seenBusy = false; // this page has seen the agent at work on it
  var diffOpen = false, diffText = null;
  // The server's held page, whose buttons the bar runs.
  var heldPage = document.getElementById('__pagepolish_held');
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
    annotateUi = 'waiting';
    render();
    // Annotate builds its interface synchronously in init(); give it a moment
    // before the floating card takes over (a page that loads it slowly).
    setTimeout(function () {
      if (annotateUi === 'waiting') { annotateUi = 'failed'; render(); }
    }, 4000);
    // Annotate starts itself from window.AnnotateConfig when its script runs,
    // so no unconfigured instance ever appears; a copy the page brought some
    // other way is started again with this configuration.
    window.AnnotateConfig = config;
    var ours = function () { return window.Annotate.config && window.Annotate.config.reviewId === context.scope; };
    if (window.Annotate) {
      window.Annotate.init(config);
      render();
      return;
    }
    var script = document.createElement('script');
    script.src = APP + '/annotate.js';
    script.onload = function () {
      if (window.Annotate && !ours()) window.Annotate.init(config);
      render();
    };
    script.onerror = function () { annotateUi = 'failed'; render(); };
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
  // The same content goes into one of two shadow roots: the floating card, or
  // the section docked in Annotate's Comments panel. The docked one inherits
  // Annotate's theme variables (light, dark, accent) through the shadow
  // boundary; the floating one falls back to its own colours.
  var CARD_CSS = ':host{all:initial}' +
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
    '.head{display:none}' +
    '[hidden]{display:none}' +
    '@media print{.bar{display:none}}';
  // Docked: a band of the panel between the threads and Annotate's footer.
  var DOCK_CSS = ':host{display:block;flex:none}' +
    '.bar{position:static;max-width:none;max-height:min(42vh,380px);overflow:auto;z-index:auto;' +
    'font:13px/1.45 var(--an-font,system-ui,sans-serif);color:var(--an-fg,#17171f);background:var(--an-surface-2,#f6f6f8);' +
    'border:0;border-top:1px solid var(--an-border,rgba(22,22,34,.09));border-radius:0;box-shadow:none;padding:10px 16px 12px}' +
    '.bar.beside{right:auto;bottom:auto}' +
    '.bar>*{margin:6px 0}' +
    '.head{display:flex;align-items:center;gap:6px;margin:0 0 4px;font:600 10.5px var(--an-font,system-ui,sans-serif);' +
    'letter-spacing:.06em;text-transform:uppercase;color:var(--an-muted,#84848f)}' +
    '.head svg{width:14px;height:14px;flex:none}' +
    'button{padding:5px 11px;border:1px solid var(--an-border-strong,rgba(22,22,34,.16));border-radius:9px;' +
    'background:var(--an-surface,#fff);color:var(--an-fg,#17171f);font:500 12.5px var(--an-font,system-ui,sans-serif)}' +
    'button:hover:not(:disabled){background:var(--an-surface-2,#f6f6f8)}' +
    'button.primary{background:var(--an-btn-bg,#17171f);border-color:var(--an-btn-bg,#17171f);color:var(--an-btn-fg,#fff)}' +
    'button.primary:hover:not(:disabled){background:var(--an-btn-bg,#17171f);opacity:.88}' +
    'a{color:inherit;text-decoration:underline;text-underline-offset:2px}' +
    '.count{font-weight:600}' +
    '.error{color:var(--an-danger,#e11d48)}.notice{color:var(--an-ok,#10b981)}.warning{color:#b45309}' +
    'pre{background:var(--an-surface,#fff);border:1px solid var(--an-border,rgba(22,22,34,.09));border-radius:8px;padding:8px;max-height:30vh}' +
    'ul{margin:4px 0;padding-left:18px}';
  // A small sparkle: the agent, in Annotate's line-icon style.
  var AGENT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M11 3.5l1.9 4.9 4.9 1.9-4.9 1.9L11 17.1l-1.9-4.9-4.9-1.9 4.9-1.9z"/><path d="M18.5 14.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"/></svg>';
  // Light-DOM styles for what goes into Annotate's toolbar and Review pill.
  // Light-DOM styles for what goes into Annotate's toolbar and Review pill.
  // Working is shown by the polisher button (or, collapsed, the Review pill)
  // pulsing; the badge only counts open threads or says "!" for warnings.
  var LIGHT_CSS = '#__an_bar [data-pp="agent"][data-pp-state="busy"],#__an_launch[data-pp-busy]{animation:__pp_pulse 1.6s ease-in-out infinite}' +
    '#__an_bar [data-pp="agent"][data-pp-state="busy"]{color:var(--an-ok,#10b981)}' +
    '#__an_bar [data-pp="agent"] .an-count[data-pp-state="warn"]{background:#d97706}' +
    '#__an_launch [data-pp="dot"]{position:absolute;top:-3px;right:-3px;width:12px;height:12px;border-radius:50%;' +
    'border:2px solid var(--an-surface,#fff);background:#d97706;pointer-events:none}' +
    '@keyframes __pp_pulse{0%,100%{box-shadow:0 0 0 0 rgba(16,185,129,.55)}50%{box-shadow:0 0 0 7px rgba(16,185,129,0)}}' +
    '@media (prefers-reduced-motion:reduce){#__an_bar [data-pp="agent"][data-pp-state="busy"],#__an_launch[data-pp-busy]{animation:none;' +
    'outline:2px solid var(--an-ok,#10b981);outline-offset:2px}}';

  function shadowHost(id, css) {
    var node = document.createElement('div');
    node.id = id;
    var shadow = node.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + css + '</style><div class="bar" hidden></div>';
    return { host: node, bar: shadow.querySelector('.bar') };
  }
  var floating = shadowHost('__pagepolish_bar', CARD_CSS);
  var docked = shadowHost('__pagepolish_agent', CARD_CSS + DOCK_CSS);
  var agentButton = null, launchDot = null;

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
    return el('div', 'row', null, [el('span', 'count', t.openThreads(n)), el('span', '', ' · '), button('send', t.send, onSend, n > 0 && !busy(), true)]);
  }

  function sitePart(parts) {
    parts.push(countRow(sendSite));
    var items = (me.reviews || []).map(function (r) {
      var marker = warned(r).length ? [el('span', 'warning', t.withWarnings)] : [];
      if (r.stale) marker.push(el('span', 'warning idle', t.idleShort(r.idleDays)));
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
    if (r.stale && !running) parts.push(el('div', 'warning idle', t.idle(r.idleDays, r.expiresInDays)));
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
  // The review's warnings by round, and the button that acknowledges them;
  // on the server's held page, which shows both, a pointer to it.
  function heldPart(parts, r) {
    if (heldPage) {
      parts.push(el('div', 'warning held-here', t.heldOnPage));
      return;
    }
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

  // Puts the agent section into Annotate's panel (above its footer), the agent
  // button into its toolbar (before Comments) and the dot onto its Review
  // pill, wherever they are missing: Annotate rebuilds its interface when it
  // is initialised again. False while its panel is not there.
  function attach() {
    var panel = document.getElementById('__an_panel');
    var foot = document.getElementById('__an_foot');
    if (!panel || !foot || foot.parentNode !== panel) return false;
    if (docked.host.parentNode !== panel || docked.host.nextSibling !== foot) panel.insertBefore(docked.host, foot);
    if (!document.getElementById('__pagepolish_agent_style')) {
      var style = document.createElement('style');
      style.id = '__pagepolish_agent_style';
      style.textContent = LIGHT_CSS;
      document.head.appendChild(style);
    }
    var toolbar = document.getElementById('__an_bar');
    if (toolbar && (!agentButton || agentButton.parentNode !== toolbar)) {
      agentButton = document.createElement('button');
      agentButton.type = 'button';
      agentButton.className = 'an-btn';
      agentButton.setAttribute('data-pp', 'agent');
      agentButton.setAttribute('data-tip', t.agentTip);
      agentButton.title = t.agentTip;
      agentButton.setAttribute('aria-label', t.agent);
      agentButton.innerHTML = AGENT_ICON; // a constant, no server text
      var badge = document.createElement('span');
      badge.className = 'an-count';
      badge.style.display = 'none';
      agentButton.appendChild(badge);
      agentButton.addEventListener('click', function () {
        if (window.Annotate && window.Annotate.open) window.Annotate.open();
        docked.bar.scrollTop = 0;
      });
      var comments = toolbar.querySelector('button[aria-label="Comments"]');
      toolbar.insertBefore(agentButton, comments || null);
    }
    var launch = document.getElementById('__an_launch');
    if (launch && (!launchDot || launchDot.parentNode !== launch)) {
      launchDot = document.createElement('span');
      launchDot.setAttribute('data-pp', 'dot');
      launchDot.hidden = true;
      launch.appendChild(launchDot);
    }
    annotateUi = 'ready';
    return true;
  }

  // Which host shows the content: the panel when Annotate runs for this user
  // and its interface is there, nothing while it is still being set up, the
  // floating card otherwise.
  function mount() {
    // Someone who comments gets Annotate right after this first answer: wait
    // for it rather than flash the floating card.
    if (!annotating && !(me && me.context && me.user.roles.comment)) return 'float';
    if (attach()) return 'dock';
    return annotateUi === 'failed' ? 'float' : 'wait';
  }

  // The toolbar button (pulsing while the polisher works, its badge counting
  // the open threads or saying "!" for unread warnings) and the Review pill
  // (pulsing while the polisher works, a dot for unread warnings).
  function renderMarks(show) {
    var working = show && busy();
    var warn = show && heldHere();
    if (agentButton) {
      agentButton.style.display = show ? '' : 'none';
      var badge = agentButton.querySelector('.an-count');
      var text = warn ? '!' : show && editing() && me.context.openThreads > 0 ? String(me.context.openThreads) : '';
      badge.textContent = text;
      badge.style.display = text ? '' : 'none';
      if (warn) badge.setAttribute('data-pp-state', 'warn');
      else badge.removeAttribute('data-pp-state');
      if (working) agentButton.setAttribute('data-pp-state', 'busy');
      else agentButton.removeAttribute('data-pp-state');
      agentButton.setAttribute('aria-label', t.agent + (working ? ' · ' + t.working : editing() ? ' · ' + t.openThreads(me.context.openThreads) : ''));
      agentButton.setAttribute('aria-busy', working ? 'true' : 'false');
    }
    if (launchDot) {
      launchDot.hidden = !warn;
      var launch = launchDot.parentNode;
      if (working) { launch.setAttribute('data-pp-busy', ''); launch.title = t.working; }
      else if (launch.hasAttribute('data-pp-busy')) { launch.removeAttribute('data-pp-busy'); launch.removeAttribute('title'); }
    }
  }

  // The held page's own buttons: enabled while the preview is held for this
  // user and no round runs (Discard only for editors), with the bar's problem.
  function renderHeldPage() {
    if (!heldPage) return;
    var r = review();
    var ready = !!(r && r.held && r.status === 'open' && !BUSY[r.phase]);
    Array.prototype.forEach.call(heldPage.querySelectorAll('[data-pp-action]'), function (b) {
      var action = b.getAttribute('data-pp-action');
      b.disabled = acting || !ready || (action === 'discard' && !editing());
      if (!b.hasAttribute('data-pp-wired')) {
        b.setAttribute('data-pp-wired', '');
        b.addEventListener('click', action === 'discard' ? discard : acknowledge);
      }
    });
    var hint = heldPage.querySelector('[data-pp-hint]');
    if (hint) hint.hidden = !!me; // the bar is here
    var shown = heldPage.querySelector('[data-pp-problem]');
    if (shown) {
      shown.textContent = problem;
      shown.hidden = !problem;
    }
  }

  function render() {
    renderHeldPage();
    // On the held page, someone who only views needs nothing beyond the page.
    var show = editing() || (heldHere() && !heldPage);
    var where = mount();
    var bar = where === 'dock' ? docked.bar : floating.bar;
    // Only one host is in the document: tests and assistive technology find
    // the agent's controls once.
    if (where === 'dock') floating.host.remove();
    else if (!floating.host.isConnected && document.body) document.body.appendChild(floating.host);
    var idle = where === 'dock' ? floating.bar : docked.bar;
    idle.hidden = true;
    idle.replaceChildren();
    renderMarks(show && where === 'dock');
    bar.hidden = !show || where === 'wait';
    bar.className = 'bar' + (annotating && where === 'float' ? ' beside' : '');
    if (bar.hidden) {
      bar.replaceChildren();
      return;
    }
    var head = el('div', 'head', null, [el('span', 'icon'), el('span', '', t.agent)]);
    head.firstChild.innerHTML = AGENT_ICON; // a constant, no server text
    var parts = [head];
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

  document.body.appendChild(floating.host);
  // A host page or Annotate that rebuilds the body or Annotate's interface
  // takes the section with it: put it back.
  var reattach = 0;
  new MutationObserver(function () {
    if (!annotating || reattach) return;
    reattach = setTimeout(function () {
      reattach = 0;
      if (me && !leaving && (!docked.host.isConnected || (agentButton && !agentButton.isConnected))) render();
    }, 50);
  }).observe(document.body, { childList: true });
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
