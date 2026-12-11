/* Review bar, served by the pages review server at /<site>/review/_review/client.js.
 * Live pages (/<site>/…) get it from the mirror, previews from the server.
 * - Members of the review group: Annotate gets "Send feedback"; after sending,
 *   the bar takes them to the preview of their review.
 * - On a preview: progress, diff, history, publish and discard.
 * - Everyone else: nothing happens.
 * Region comments get the marked element's text, so the AI knows what a box,
 * pin or margin note refers to. */
(function () {
  'use strict';
  if (window.__siteReview) return;
  window.__siteReview = true;

  var me = document.currentScript && document.currentScript.src;
  var base = me ? new URL(me).pathname.replace(/\/_review\/client\.js$/, '') : '';
  var siteMatch = /^\/([^/]+)\/review$/.exec(base);
  if (!siteMatch) return;
  var live = '/' + siteMatch[1] + '/';
  var path = location.pathname;
  var PREVIEW = new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/preview/([a-f0-9]{10})/(.*)$').exec(path);
  var previewId = PREVIEW ? PREVIEW[1] : null;
  var pageRel = PREVIEW ? PREVIEW[2] : (path.indexOf(live) === 0 ? path.slice(live.length) : '');
  var liveUrl = live + pageRel;
  var FLASH_KEY = 'site-review-flash';

  var LABEL = {
    new: 'Noch keine Runde',
    queued: 'In der Warteschlange …',
    running: 'KI überarbeitet die Seite …',
    ready: 'Vorschau bereit',
    partial: 'Vorschau bereit – evtl. unvollständig',
    'no-changes': 'Keine Änderung nötig',
    failed: 'Fehlgeschlagen – Feedback bitte erneut senden',
    rejected: 'Verworfen: KI hat unerlaubte Dateien geändert',
    publishing: 'Wird veröffentlicht …',
    accepted: 'Veröffentlicht',
    discarded: 'Verworfen',
  };
  var BUSY = { queued: 1, running: 1, publishing: 1 };

  var state = null, current = null, seenVersions = null, timer = null, flash = '', expired = false;
  try { flash = sessionStorage.getItem(FLASH_KEY) || ''; sessionStorage.removeItem(FLASH_KEY); } catch (e) { /* none */ }

  // ---- Annotate submissions: enrich, then follow the server's answer ----------
  var origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      var url = new URL(typeof input === 'string' ? input : input.url, location.href);
      if (url.origin === location.origin && url.pathname === base + '/api/feedback' &&
          init && String(init.method).toUpperCase() === 'POST' && typeof init.body === 'string') {
        // Accept: JSON makes an authenticating proxy answer 401 instead of a login redirect.
        var headers = Object.assign({}, init.headers || {}, { Accept: 'application/json' });
        init = Object.assign({}, init, { body: enrich(init.body), headers: headers });
        return origFetch(input, init).then(function (res) {
          if (res.status === 401) { expired = true; render(); }
          else res.clone().json().then(onSubmitted, function () {});
          return res;
        });
      }
    } catch (e) { /* fall through */ }
    return origFetch(input, init);
  };

  function enrich(body) {
    try {
      var data = JSON.parse(body);
      (data.comments || []).forEach(function (c) {
        if (!c || !c.geom || !c.geom.selector || c.context) return;
        var el = null;
        try { el = document.querySelector(c.geom.selector); } catch (e) { /* bad selector */ }
        if (el) c.context = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 800);
      });
      return JSON.stringify(data);
    } catch (e) {
      return body;
    }
  }

  function onSubmitted(answer) {
    if (!answer) return;
    if (answer.status === 'nothing-new') flash = 'Keine neuen Kommentare – alles wurde schon übermittelt.';
    if (answer.status === 'queued') {
      flash = answer.comments + ' Kommentar(e) an die KI übergeben.';
      if (!previewId && answer.review) {
        // Starting (or continuing) the loop from the live page: go to the preview.
        try { sessionStorage.setItem(FLASH_KEY, flash); } catch (e) { /* none */ }
        setTimeout(function () { location.href = answer.review.previewPath + pageRel; }, 700);
        return;
      }
    }
    if (answer.review) current = answer.review;
    refresh();
  }

  // ---- API ------------------------------------------------------------------
  function api(p, options) {
    options = options || {};
    var post = options.method === 'POST';
    return origFetch(base + p, {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers: post ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: post ? '{}' : undefined,
    }).then(function (res) {
      if (res.status === 401) { expired = true; throw new Error('Sitzung abgelaufen'); }
      var type = res.headers.get('Content-Type') || '';
      var parse = type.indexOf('json') !== -1 ? res.json() : res.text();
      return parse.then(function (body) {
        if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
        return body;
      });
    });
  }

  // The mirror parks Annotate on live pages (src/sites.mjs, parkAnnotate), so
  // only reviewers get it, and with "Send feedback". A page that loads Annotate
  // directly is switched to "Send feedback" once it has started.
  function enableFeedback() {
    if (previewId || (window.AnnotateConfig && window.AnnotateConfig.postUrl)) return;
    var parked = document.querySelector('script[type="text/x-review-annotate"]');
    if (parked) {
      window.AnnotateConfig = Object.assign({}, window.AnnotateConfig, { postUrl: base + '/api/feedback', credentials: 'same-origin' });
      var s = document.createElement('script');
      for (var i = 0; i < parked.attributes.length; i++) {
        var a = parked.attributes[i];
        if (a.name !== 'type' && a.name !== 'data-review-src' && a.name !== 'defer') s.setAttribute(a.name, a.value);
      }
      s.src = parked.getAttribute('data-review-src');
      parked.parentNode.replaceChild(s, parked);
      return;
    }
    var tries = 0;
    (function attempt() {
      if (!window.Annotate) { if (++tries < 50) setTimeout(attempt, 100); return; }
      var tag = document.querySelector('script[src*="@reviewjs/annotate"]');
      window.AnnotateConfig = Object.assign({}, window.AnnotateConfig, { postUrl: base + '/api/feedback', credentials: 'same-origin' });
      try { window.Annotate.init(window.AnnotateConfig, tag); } catch (e) { /* leave Annotate as it was */ }
    })();
  }

  function refresh() {
    clearTimeout(timer);
    api('/api/me').then(function (data) {
      if (!data.reviewer) { state = null; return; }
      if (!state) enableFeedback();
      state = data;
      if (previewId) return api('/api/reviews/' + previewId).then(function (r) { current = r; });
      current = data.reviews.filter(function (r) { return r.reviewer === data.reviewer.name; })[0] || data.reviews[0] || null;
    }).then(render, render).then(schedule, schedule);
  }

  function schedule() {
    clearTimeout(timer);
    if (!state || expired) return;
    var fast = current && BUSY[current.phase];
    timer = setTimeout(function () {
      if (document.hidden) return schedule();
      refresh();
    }, fast ? 2500 : 15000);
  }

  // ---- UI -------------------------------------------------------------------
  var host = document.createElement('div');
  host.id = '__site_review';
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' +
    ':host{all:initial}' +
    '.bar{position:fixed;left:16px;bottom:16px;z-index:2147483000;max-width:min(460px,calc(100vw - 32px));' +
    'font:14px/1.45 Inter,"Segoe UI",system-ui,sans-serif;color:#0e1413;background:#fff;border:1px solid #c3d3cf;' +
    'border-radius:14px;box-shadow:0 8px 28px rgba(14,20,19,.16);padding:12px 14px}' +
    '.top{display:flex;align-items:center;gap:8px}.title{font-weight:600}.muted{color:#4d5b58;font-size:13px}' +
    '.dot{width:9px;height:9px;border-radius:50%;background:#89bcb3;flex:none}.busy .dot{animation:p 1s infinite alternate}' +
    '@keyframes p{to{opacity:.25}}.bad .dot{background:#b42318}' +
    '.row{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}' +
    'button,a.btn{font:inherit;font-size:13px;border:1px solid #c3d3cf;background:#fff;color:#0e1413;border-radius:8px;' +
    'padding:5px 10px;cursor:pointer;text-decoration:none}button:hover,a.btn:hover{background:#eef6f4}' +
    'button.primary,a.primary{background:#2c6e63;border-color:#2c6e63;color:#fff}button.primary:hover,a.primary:hover{background:#245a51}' +
    'button.danger{color:#b42318}button:disabled{opacity:.5;cursor:default}' +
    '.flash{margin-top:8px;font-size:13px;color:#2c6e63}.warn{margin-top:8px;font-size:13px;color:#a8590a}' +
    '.err{margin-top:8px;font-size:13px;color:#b42318}.x{margin-left:auto;border:0;padding:0 4px;font-size:18px;line-height:1}' +
    '.modal{position:fixed;inset:0;z-index:2147483001;background:rgba(14,20,19,.45);display:flex;align-items:center;justify-content:center;padding:16px}' +
    '.sheet{background:#fff;border-radius:14px;max-width:1000px;width:100%;max-height:88vh;display:flex;flex-direction:column;' +
    'font:14px/1.5 Inter,"Segoe UI",system-ui,sans-serif;color:#0e1413}' +
    '.sheet header{display:flex;align-items:center;padding:12px 16px;border-bottom:1px solid #dfe8e6;font-weight:600}' +
    '.body{overflow:auto;padding:12px 16px}pre{margin:0;font:12px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word}' +
    '.add{background:#e4f5ec;color:#14532d}.del{background:#fdecea;color:#7f1d1d}.hunk{color:#4d5b58}.file{font-weight:700;margin-top:10px}' +
    '.round{border-top:1px solid #dfe8e6;padding:10px 0}.round:first-child{border-top:0}.summary{white-space:pre-wrap;margin-top:4px}' +
    '@media print{.bar,.modal{display:none}}' +
    '</style><div class="bar" hidden></div>';
  var bar = root.querySelector('.bar');
  var collapsed = false;

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (attrs[k] === null || attrs[k] === undefined) return;
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'onclick') node.addEventListener('click', attrs[k]);
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function lastRound(r) { return r.rounds[r.rounds.length - 1]; }

  function render() {
    bar.textContent = '';
    if (expired) {
      bar.hidden = false;
      bar.className = 'bar bad';
      bar.appendChild(el('div', { class: 'top' }, [el('span', { class: 'dot' }), el('span', { class: 'title', text: 'Sitzung abgelaufen' })]));
      bar.appendChild(el('div', { class: 'row' }, [el('button', { class: 'primary', text: 'Seite neu laden', onclick: function () { location.reload(); } })]));
      return;
    }
    if (!state || (!current && !flash && !previewId)) { bar.hidden = true; return; }
    bar.hidden = false;
    var r = current;
    var busy = r && BUSY[r.phase];
    bar.className = 'bar' + (busy ? ' busy' : '') + (r && (/failed|rejected/.test(r.phase) || r.error) ? ' bad' : '');

    if (!r) {
      bar.appendChild(el('div', { class: 'flash', text: flash }));
      flash = '';
      return;
    }

    var title = previewId ? 'Vorschau · Überarbeitung ' + r.id : 'Überarbeitung ' + r.id;
    if (r.reviewer !== state.reviewer.name) title += ' von ' + r.reviewer;
    bar.appendChild(el('div', { class: 'top' }, [
      el('span', { class: 'dot' }),
      el('span', { class: 'title', text: title }),
      el('button', { class: 'x', title: collapsed ? 'Aufklappen' : 'Einklappen', text: collapsed ? '▴' : '▾',
        onclick: function () { collapsed = !collapsed; render(); } }),
    ]));
    var round = lastRound(r);
    var phase = r.phase === 'publishing' ? LABEL.publishing : (round ? 'Runde ' + round.n + ': ' : '') + (LABEL[r.phase] || r.phase);
    bar.appendChild(el('div', { class: 'muted', text: phase }));
    if (collapsed) return;
    if (r.stagedBranch) bar.appendChild(el('div', { class: 'muted', text: 'Zwischenstand auf GitHub: Branch ' + r.stagedBranch }));

    if (r.error) bar.appendChild(el('div', { class: 'err', text: r.error }));
    if (round && round.error && !busy) bar.appendChild(el('div', { class: 'err', text: round.error }));
    if (round && round.warnings && round.warnings.length && !busy) bar.appendChild(el('div', { class: 'warn', text: '⚠ ' + round.warnings.join(' ') }));
    if (state.site && state.site.mirrorError && state.reviewer.canPublish) bar.appendChild(el('div', { class: 'warn', text: '⚠ ' + state.site.mirrorError }));
    if (flash) { bar.appendChild(el('div', { class: 'flash', text: flash })); flash = ''; }

    var row = el('div', { class: 'row' });
    if (!previewId) {
      if (r.rounds.length) row.appendChild(el('a', { class: 'btn primary', href: r.previewPath + pageRel, text: 'Vorschau öffnen' }));
      row.appendChild(el('button', { text: 'Verlauf', onclick: function () { showHistory(r); } }));
    } else {
      // Rounds that changed files; more than at page load means a newer version.
      var versions = r.rounds.filter(function (x) { return x.files.length; }).length;
      if (seenVersions === null) seenVersions = versions;
      if (versions > seenVersions) {
        row.appendChild(el('button', { class: 'primary', text: 'Neue Version laden', onclick: function () { location.reload(); } }));
      }
      if (r.hasChanges) row.appendChild(el('button', { text: 'Änderungen', onclick: function () { showDiff(r); } }));
      row.appendChild(el('button', { text: 'Verlauf', onclick: function () { showHistory(r); } }));
      row.appendChild(el('a', { class: 'btn', href: liveUrl, text: 'Live-Seite' }));
      row.appendChild(el('button', { class: 'danger', text: 'Verwerfen', disabled: busy ? '' : null, onclick: discard }));
      if (state.reviewer.canPublish && r.hasChanges) {
        row.appendChild(el('button', { class: 'primary', text: 'Übernehmen & veröffentlichen', disabled: busy ? '' : null,
          onclick: function () { publish(r); } }));
      }
    }
    bar.appendChild(row);
    if (previewId && !busy) {
      bar.appendChild(el('div', { class: 'muted', text: 'Weitere Wünsche? Einfach hier in der Vorschau kommentieren und „Send feedback“ wählen.' }));
    }
  }

  function modal(titleText, body) {
    var wrap = el('div', { class: 'modal' });
    var close = function () { wrap.remove(); };
    wrap.addEventListener('click', function (e) { if (e.target === wrap) close(); });
    wrap.appendChild(el('div', { class: 'sheet' }, [
      el('header', {}, [el('span', { text: titleText }), el('button', { class: 'x', text: '×', onclick: close })]),
      el('div', { class: 'body' }, [body]),
    ]));
    root.appendChild(wrap);
  }

  function showDiff(r) {
    api('/api/reviews/' + r.id + '/diff').then(function (diff) {
      var pre = el('pre');
      diff.split('\n').forEach(function (line) {
        var cls = /^diff --git/.test(line) ? 'file' : /^@@/.test(line) ? 'hunk'
          : /^\+(?!\+\+)/.test(line) ? 'add' : /^-(?!--)/.test(line) ? 'del' : '';
        pre.appendChild(el('div', cls ? { class: cls, text: line || ' ' } : { text: line || ' ' }));
      });
      modal('Änderungen gegenüber der Live-Seite', pre);
    }, function (e) { alert(e.message); });
  }

  function showHistory(r) {
    var list = el('div');
    r.rounds.slice().reverse().forEach(function (round) {
      list.appendChild(el('div', { class: 'round' }, [
        el('div', { class: 'title', text: 'Runde ' + round.n + ' · ' + (LABEL[round.status] || round.status) +
          ' · ' + round.comments + ' Kommentar(e) · ' + round.pages.join(', ') }),
        round.files.length ? el('div', { class: 'muted', text: 'Geändert: ' + round.files.join(', ') }) : null,
        round.error ? el('div', { class: 'err', text: round.error }) : null,
        round.summary ? el('div', { class: 'summary', text: round.summary }) : null,
      ]));
    });
    if (!r.rounds.length) list.appendChild(el('div', { class: 'muted', text: 'Noch keine Runde.' }));
    modal('Verlauf der Überarbeitung ' + r.id, list);
  }

  function publish(r) {
    if (!confirm('Alle Änderungen dieser Überarbeitung übernehmen und veröffentlichen?')) return;
    api('/api/reviews/' + r.id + '/publish', { method: 'POST' }).then(function (view) {
      current = view;
      render();
      (function wait() {
        api('/api/reviews/' + r.id).then(function (v) {
          current = v;
          if (v.status === 'accepted') {
            try { sessionStorage.setItem(FLASH_KEY, v.notice || 'Veröffentlicht.'); } catch (e) { /* none */ }
            location.href = liveUrl;
          } else if (v.phase === 'publishing') setTimeout(wait, 1500);
          else render();
        }, function (e) { alert(e.message); });
      })();
    }, function (e) { alert('Veröffentlichen fehlgeschlagen: ' + e.message); refresh(); });
  }

  function discard() {
    if (!confirm('Diese Überarbeitung verwerfen? Die Vorschau wird gelöscht.')) return;
    api('/api/reviews/' + current.id + '/discard', { method: 'POST' }).then(function () {
      location.href = liveUrl;
    }, function (e) { alert(e.message); refresh(); });
  }

  document.addEventListener('visibilitychange', function () { if (!document.hidden && state) refresh(); });
  document.body.appendChild(host);
  refresh();
})();
