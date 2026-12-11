/* pagepolish bar, served at /_pagepolish/bar.js and added to every page.
 * It asks the server who is signed in and where this page's discussion lives
 * (api/me), then:
 * - comment: starts the vendored Annotate on that discussion, synced with the
 *   server; when the session has ended, a change Annotate cannot send takes
 *   the browser through the login and back to this page (Annotate keeps the
 *   change queued in localStorage and sends it then);
 * - edit: also shows how many threads are open.
 * One file, no build step, no dependencies. */
(function () {
  'use strict';
  if (window.__pagepolishBar) return;
  window.__pagepolishBar = true;

  var APP = '/_pagepolish';
  var STRINGS = {
    en: { openThreads: function (n) { return n + ' open threads'; } },
    de: { openThreads: function (n) { return n + ' offene Diskussionen'; } },
  };
  var t = STRINGS[/^de/i.test(navigator.language || '') ? 'de' : 'en'];

  var me = null, timer = 0, leaving = false, annotating = false;

  function fetchMe() {
    return fetch(APP + '/api/me?path=' + encodeURIComponent(location.pathname), {
      credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' },
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (data) {
      me = data;
      render();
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

  // ---- the bar ----------------------------------------------------------------
  var host = document.createElement('div');
  host.id = '__pagepolish_bar';
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' +
    ':host{all:initial}' +
    '.bar{position:fixed;right:16px;bottom:16px;z-index:2147482000;max-width:min(360px,calc(100vw - 32px));' +
    'font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2328;background:#fff;' +
    'border:1px solid #d0d7de;border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.12);padding:6px 12px}' +
    /* Annotate's launcher and toolbar take the corner: sit above and beside them. */
    '.bar.beside{right:84px;bottom:80px}' +
    '[hidden]{display:none}' +
    '@media print{.bar{display:none}}' +
    '</style><div class="bar" hidden></div>';
  var bar = root.querySelector('.bar');

  function render() {
    var context = me && me.context;
    var show = !!(context && me.user.roles.edit);
    bar.hidden = !show;
    bar.className = 'bar' + (annotating ? ' beside' : '');
    bar.textContent = show ? t.openThreads(context.openThreads) : '';
  }

  // Editors' count follows the discussion: after this browser's own changes
  // reach the server, and now and then for everyone else's.
  function refreshSoon(delay) {
    clearTimeout(timer);
    timer = setTimeout(function () {
      if (document.hidden) return refreshSoon(15000);
      fetchMe().then(null, function () {}).then(function () { refreshSoon(15000); });
    }, delay);
  }

  document.body.appendChild(host);
  fetchMe().then(function (data) {
    if (!data.context) return;
    if (data.user.roles.comment) startAnnotate(data.context);
    if (data.user.roles.edit) {
      window.addEventListener('annotate:sync', function (e) { if (e.detail && e.detail.state === 'idle') refreshSoon(300); });
      document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshSoon(0); });
      refreshSoon(15000);
    }
  }, function () { /* no session or no network: the page stays as it is */ });
})();
