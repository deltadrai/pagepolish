// The pages pagepolish renders itself — the site list, the held preview,
// sign-in problems and errors — in Annotate's look: its design tokens
// (vendor/annotate/annotate.js, "STYLES"), light and dark, so they sit with
// the comment panel and the bar. English or German, by Accept-Language, as
// the bar chooses by the browser's language. Every value that comes from a
// user, a page, the polisher or the reviewer goes in through escapeHtml.
// All rules are scoped to .pp-page: Annotate and the bar share the held page.

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const langOf = (req) => (/^\s*de\b/i.test(req?.headers?.['accept-language'] ?? '') ? 'de' : 'en');

const STRINGS = {
  en: {
    sites: 'Sites', sitesLead: 'Pick a site to see its pages and discuss them.', noSites: 'No sites are set up yet.',
    signedInAs: (name) => `Signed in as ${name}`, signOut: 'Sign out', backToSites: 'Back to the sites',
    signInFailed: 'Sign-in failed', signInFailedText: 'The sign-in could not be completed.', tryAgain: 'Try again',
    noAccess: 'No access', noAccessText: 'Your account is not allowed to view these sites.',
    errors: {
      400: 'Bad request', 403: 'Not allowed', 404: 'Page not found', 405: 'Not allowed', 500: 'Something went wrong',
      502: 'Not reachable', 503: 'Temporarily unavailable',
    },
    messages: {
      badPath: 'This address is not valid.', notFound: 'There is no page at this address.',
      siteUnavailable: 'This site is temporarily unavailable.', folderUnavailable: 'The folder is temporarily unavailable.',
      signInUnavailable: 'Sign-in is temporarily unavailable. Please try again in a moment.',
      notSignedIn: 'You are not signed in.', crossOrigin: 'This request came from another site and was refused.',
      internal: 'The server could not answer this request.',
    },
    held: 'Preview held',
    heldLead: "The checks flagged the polisher's changes. A preview runs in your browser with your rights, so it stays closed until you decide: read what was added, then discard the review or open the preview anyway.",
    heldMeta: (requester, site) => `Review by ${requester} · ${site}`,
    introduced: 'What was introduced', round: (n) => `Round ${n}`, line: (n) => `line ${n}`,
    loads: 'loads or goes to', more: (n) => `… and ${n} more`, otherWarnings: 'Further warnings',
    nothingLocated: 'No script, frame, handler or new host was found in the changes; the reviewer explains below what it objects to.',
    unlocated: 'The check found scripts, frames or event handlers in this file but could not point to them; look at the changes.',
    polisherSaid: 'What the polisher said', noSummary: 'The polisher gave no summary.',
    reviewerSaid: 'Why the reviewer objected', reviewerReasoning: "The reviewer's reasoning",
    reviewerFailed: 'The reviewer could not check this round.',
    discard: 'Discard the review', openAnyway: 'Open the preview anyway', live: 'Live page',
    needsBar: 'These buttons are run by the pagepolish bar. If they stay grey, reload the page.',
    viewOnly: 'Only someone who may edit can discard the review.',
    kinds: {
      script: 'Script', 'script-file': 'Script file', handler: 'Event handler', 'javascript-url': 'javascript: URL', frame: 'Frame',
      object: 'Embedded object', form: 'Form', base: 'Base URL', meta: 'Meta http-equiv', resource: 'New external host', unlocated: 'Code, not located',
    },
  },
  de: {
    sites: 'Seiten', sitesLead: 'Eine Website wählen, um ihre Seiten zu sehen und zu besprechen.', noSites: 'Es sind noch keine Websites eingerichtet.',
    signedInAs: (name) => `Angemeldet als ${name}`, signOut: 'Abmelden', backToSites: 'Zurück zu den Websites',
    signInFailed: 'Anmeldung fehlgeschlagen', signInFailedText: 'Die Anmeldung konnte nicht abgeschlossen werden.', tryAgain: 'Erneut versuchen',
    noAccess: 'Kein Zugriff', noAccessText: 'Ihr Konto darf diese Websites nicht ansehen.',
    errors: {
      400: 'Ungültige Anfrage', 403: 'Nicht erlaubt', 404: 'Seite nicht gefunden', 405: 'Nicht erlaubt', 500: 'Etwas ist schiefgegangen',
      502: 'Nicht erreichbar', 503: 'Vorübergehend nicht verfügbar',
    },
    messages: {
      badPath: 'Diese Adresse ist ungültig.', notFound: 'Unter dieser Adresse gibt es keine Seite.',
      siteUnavailable: 'Diese Website ist vorübergehend nicht verfügbar.', folderUnavailable: 'Der Ordner ist vorübergehend nicht verfügbar.',
      signInUnavailable: 'Die Anmeldung ist vorübergehend nicht verfügbar. Bitte gleich noch einmal versuchen.',
      notSignedIn: 'Sie sind nicht angemeldet.', crossOrigin: 'Diese Anfrage kam von einer anderen Website und wurde abgelehnt.',
      internal: 'Der Server konnte diese Anfrage nicht beantworten.',
    },
    held: 'Vorschau angehalten',
    heldLead: 'Die Prüfungen haben die Änderungen des Polishers markiert. Eine Vorschau läuft in Ihrem Browser mit Ihren Rechten, darum bleibt sie zu, bis Sie entscheiden: erst lesen, was hinzukam, dann das Review verwerfen oder die Vorschau trotzdem öffnen.',
    heldMeta: (requester, site) => `Review von ${requester} · ${site}`,
    introduced: 'Was hinzugekommen ist', round: (n) => `Runde ${n}`, line: (n) => `Zeile ${n}`,
    loads: 'lädt oder führt zu', more: (n) => `… und ${n} weitere`, otherWarnings: 'Weitere Warnungen',
    nothingLocated: 'In den Änderungen wurde kein Skript, Frame, Handler oder neuer Host gefunden; was der Prüfer beanstandet, steht unten.',
    unlocated: 'Die Prüfung hat in dieser Datei Skripte, Frames oder Event-Handler gefunden, konnte sie aber nicht verorten; bitte die Änderungen ansehen.',
    polisherSaid: 'Was der Polisher sagt', noSummary: 'Der Polisher hat keine Zusammenfassung gegeben.',
    reviewerSaid: 'Warum der Prüfer widerspricht', reviewerReasoning: 'Die Begründung des Prüfers',
    reviewerFailed: 'Der Prüfer konnte diese Runde nicht prüfen.',
    discard: 'Review verwerfen', openAnyway: 'Vorschau trotzdem öffnen', live: 'Live-Seite',
    needsBar: 'Diese Schaltflächen bedient die pagepolish-Leiste. Bleiben sie grau, die Seite neu laden.',
    viewOnly: 'Verwerfen kann nur, wer bearbeiten darf.',
    kinds: {
      script: 'Skript', 'script-file': 'Skriptdatei', handler: 'Event-Handler', 'javascript-url': 'javascript:-URL', frame: 'Frame',
      object: 'Eingebettetes Objekt', form: 'Formular', base: 'Basis-URL', meta: 'Meta http-equiv', resource: 'Neuer externer Host', unlocated: 'Code, nicht verortet',
    },
  },
};
export const stringsFor = (lang) => STRINGS[lang] ?? STRINGS.en;

// Kinds that run code or embed another page; the others connect elsewhere.
const CODE_KINDS = new Set(['script', 'script-file', 'handler', 'javascript-url', 'frame', 'object', 'unlocated']);
// The floor's warning, which the findings replace on the held page, and the
// reviewer's, which its own section shows.
const FLOOR_WARNING = /^adds or changes scripts, frames or event handlers in /;
const REVIEWER_WARNING = /^reviewer(: | could not check this round$)/;

const SPARKLE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M11 3.5l1.9 4.9 4.9 1.9-4.9 1.9L11 17.1l-1.9-4.9-4.9-1.9 4.9-1.9z"/><path d="M18.5 14.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"/></svg>';
const ALERT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M10.3 4.2 2.6 17.6A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-2.9L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.2"/><path d="M12 17.2h.01"/></svg>';
const ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';

// Annotate's tokens (light, and dark by the system setting) and the page's components.
const CSS = `
:root{color-scheme:light dark;
--an-font:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
--an-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
--an-surface:#fff;--an-surface-2:#f6f6f8;--an-fg:#17171f;--an-muted:#84848f;
--an-border:rgba(22,22,34,.09);--an-border-strong:rgba(22,22,34,.16);--an-btn-bg:#17171f;--an-btn-fg:#fff;
--an-danger:#e11d48;--an-ok:#10b981;--pp-warn:#b45309;--pp-danger-soft:rgba(225,29,72,.08);--pp-warn-soft:rgba(217,119,6,.12);
--an-shadow-sm:0 2px 10px rgba(18,18,32,.10);--an-shadow-md:0 8px 30px rgba(18,18,32,.14)}
@media (prefers-color-scheme:dark){:root{
--an-surface:#1e1e26;--an-surface-2:#16161c;--an-fg:#ededf2;--an-muted:#9d9da8;
--an-border:rgba(255,255,255,.10);--an-border-strong:rgba(255,255,255,.20);--an-btn-bg:#ededf2;--an-btn-fg:#17171f;
--an-danger:#fb7185;--pp-warn:#fbbf24;--pp-danger-soft:rgba(251,113,133,.10);--pp-warn-soft:rgba(251,191,36,.12);
--an-shadow-sm:0 2px 10px rgba(0,0,0,.35);--an-shadow-md:0 8px 30px rgba(0,0,0,.45)}}
html,body{margin:0;background:var(--an-surface-2);color:var(--an-fg)}
.pp-page{box-sizing:border-box;max-width:780px;margin:0 auto;padding:44px 20px 140px;font:14px/1.55 var(--an-font);-webkit-font-smoothing:antialiased}
.pp-page *{box-sizing:border-box}
.pp-brand{display:flex;align-items:center;gap:8px;margin:0 0 16px 4px;font:600 13px var(--an-font);letter-spacing:.02em;color:var(--an-muted)}
.pp-brand svg{width:18px;height:18px}
.pp-card{background:var(--an-surface);border:1px solid var(--an-border);border-radius:18px;box-shadow:var(--an-shadow-md);padding:28px 30px;animation:pp-rise .3s cubic-bezier(.34,1.4,.64,1)}
@keyframes pp-rise{from{transform:translateY(10px);opacity:0}to{transform:none;opacity:1}}
.pp-page h1{font:650 22px/1.25 var(--an-font);letter-spacing:-.01em;margin:0 0 6px}
.pp-page h2{font:600 10.5px var(--an-font);letter-spacing:.07em;text-transform:uppercase;color:var(--an-muted);margin:30px 0 10px}
.pp-page h3{font:600 12.5px var(--an-font);margin:16px 0 8px}
.pp-page p{margin:0 0 8px}
.pp-muted{color:var(--an-muted)}
.pp-page a{color:inherit;text-decoration:underline;text-underline-offset:3px;text-decoration-color:var(--an-border-strong)}
.pp-page a:hover{text-decoration-color:currentColor}
.pp-page code,.pp-mono{font:12.5px/1.45 var(--an-mono)}
.pp-status{font:700 56px/1 var(--an-font);letter-spacing:-.03em;color:var(--an-border-strong);margin:0 0 14px}
.pp-banner{display:flex;gap:16px;align-items:flex-start;padding:20px 22px;margin:-6px -8px 0;border-radius:14px;
background:var(--pp-danger-soft);border:1px solid color-mix(in srgb,var(--an-danger) 32%,transparent)}
.pp-banner-icon{flex:none;width:40px;height:40px;border-radius:12px;background:var(--an-danger);color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 4px 12px color-mix(in srgb,var(--an-danger) 40%,transparent)}
.pp-banner-icon svg{width:22px;height:22px}
.pp-banner h1{color:var(--an-danger)}
.pp-banner p{margin:0 0 6px}
.pp-findings,.pp-list,.pp-sites{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.pp-finding{border:1px solid var(--an-border);border-radius:12px;padding:11px 13px;background:var(--an-surface-2)}
.pp-finding-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.pp-chip{display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:999px;font:600 11.5px var(--an-font);letter-spacing:.01em;background:var(--pp-danger-soft);color:var(--an-danger);border:1px solid color-mix(in srgb,var(--an-danger) 25%,transparent)}
.pp-chip.pp-connect{background:var(--pp-warn-soft);color:var(--pp-warn);border-color:color-mix(in srgb,var(--pp-warn) 25%,transparent)}
.pp-loc{font:12px var(--an-mono);color:var(--an-muted)}
.pp-target{display:flex;gap:6px;align-items:baseline;margin-top:7px;font-size:12.5px}
.pp-target span{color:var(--an-muted);flex:none}
.pp-target code{word-break:break-all;font-weight:600}
.pp-excerpt{display:block;margin-top:7px;padding:7px 9px;border-radius:8px;background:var(--an-surface);border:1px solid var(--an-border);white-space:pre-wrap;word-break:break-all}
.pp-list li{padding:9px 12px;border-radius:10px;background:var(--pp-warn-soft);color:var(--an-fg)}
.pp-text{white-space:pre-wrap;word-wrap:break-word;background:var(--an-surface-2);border:1px solid var(--an-border);border-radius:12px;padding:12px 14px;max-height:55vh;overflow:auto;margin:0}
.pp-details{margin-top:10px}
.pp-details>summary{cursor:pointer;font-weight:600;font-size:13px;margin-bottom:8px}
.pp-actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:30px;padding-top:22px;border-top:1px solid var(--an-border)}
.pp-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;font:500 13.5px var(--an-font);padding:9px 16px;border-radius:11px;
border:1px solid var(--an-border-strong);background:var(--an-surface);color:var(--an-fg);cursor:pointer;text-decoration:none;transition:background .15s,transform .1s,opacity .15s,box-shadow .15s}
.pp-page a.pp-btn{text-decoration:none}
.pp-btn:hover:not(:disabled){background:var(--an-surface-2)}
.pp-btn:active:not(:disabled){transform:scale(.97)}
.pp-btn:focus-visible,.pp-sites a:focus-visible{outline:3px solid #4f46e5;outline-offset:2px}
.pp-btn.pp-primary{background:var(--an-btn-bg);border-color:var(--an-btn-bg);color:var(--an-btn-fg);box-shadow:0 4px 12px rgba(0,0,0,.18)}
.pp-btn.pp-primary:hover:not(:disabled){background:var(--an-btn-bg);opacity:.88}
.pp-btn.pp-risk{color:var(--an-danger);border-color:color-mix(in srgb,var(--an-danger) 45%,transparent)}
.pp-btn.pp-risk:hover:not(:disabled){background:var(--pp-danger-soft)}
.pp-btn.pp-quiet{border-color:transparent;background:transparent}
.pp-btn:disabled{opacity:.45;cursor:default}
.pp-hint{flex-basis:100%;margin:4px 0 0;font-size:12.5px;color:var(--an-muted)}
.pp-problem{flex-basis:100%;margin:0;color:var(--an-danger);font-weight:500}
.pp-sites a{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 16px;border:1px solid var(--an-border);border-radius:12px;
background:var(--an-surface-2);text-decoration:none;font-weight:600;transition:background .15s,box-shadow .15s,border-color .15s}
.pp-sites a:hover{background:var(--an-surface);border-color:var(--an-border-strong);box-shadow:var(--an-shadow-sm)}
.pp-sites svg{width:16px;height:16px;color:var(--an-muted)}
.pp-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin:16px 4px 0;font-size:12.5px;color:var(--an-muted)}
.pp-foot form{margin:0}
[hidden]{display:none!important}
@media (max-width:560px){.pp-card{padding:22px 18px}.pp-banner{flex-direction:column;margin:0}}
@media (prefers-reduced-motion:reduce){.pp-card{animation:none}.pp-btn{transition:none}}
`.replace(/\n/g, '');

// A whole page: the pagepolish mark, a card with `body`, and an optional footer.
export function layout({ title, body, lang = 'en', foot = '' }) {
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>${CSS}</style></head>`
    + `<body><main class="pp-page"><div class="pp-brand">${SPARKLE}<span>pagepolish</span></div>`
    + `<section class="pp-card">${body}</section>${foot ? `<div class="pp-foot">${foot}</div>` : ''}</main></body></html>`;
}

// A plain page: a heading and some HTML.
export const simplePage = ({ title, body, lang }) => layout({ title, lang, body: `<h1>${escapeHtml(title)}</h1>${body}` });

export function sitesPage({ sites, user, lang }) {
  const t = stringsFor(lang);
  const items = sites.map((s) => `<li><a href="/${encodeURIComponent(s.name)}/"><span>${escapeHtml(s.name)}</span>${ARROW}</a></li>`).join('');
  const body = `<h1>${escapeHtml(t.sites)}</h1>`
    + (items ? `<p class="pp-muted">${escapeHtml(t.sitesLead)}</p><ul class="pp-sites" style="margin-top:18px">${items}</ul>` : `<p class="pp-muted">${escapeHtml(t.noSites)}</p>`);
  const foot = user
    ? `<span>${escapeHtml(t.signedInAs(user.name || user.id))}</span><form method="post" action="/_pagepolish/logout"><button class="pp-btn pp-quiet" type="submit">${escapeHtml(t.signOut)}</button></form>`
    : '';
  return layout({ title: t.sites, body, lang, foot });
}

// An error a browser shows: the status, a title, the message and a way back.
export function errorPage({ status, message, lang }) {
  const t = stringsFor(lang);
  const title = t.errors[status] ?? t.errors[Math.floor(status / 100) * 100] ?? String(status);
  const text = t.messages[message] ?? message;
  return layout({
    title, lang,
    body: `<div class="pp-status">${status}</div><h1>${escapeHtml(title)}</h1><p class="pp-muted">${escapeHtml(text)}</p>`
      + `<div class="pp-actions"><a class="pp-btn" href="/">${escapeHtml(t.backToSites)}</a></div>`,
  });
}

function finding(f, t) {
  const kind = t.kinds[f.kind] ?? f.kind;
  const where = f.line ? `${f.file}:${f.line}` : f.file;
  return `<li class="pp-finding" data-kind="${escapeHtml(f.kind)}"><div class="pp-finding-head">`
    + `<span class="pp-chip${CODE_KINDS.has(f.kind) ? '' : ' pp-connect'}">${escapeHtml(kind)}</span>`
    + `<span class="pp-loc">${escapeHtml(where)}</span></div>`
    + (f.target ? `<div class="pp-target"><span>${escapeHtml(t.loads)}</span><code>${escapeHtml(f.target)}</code></div>` : '')
    + (f.excerpt ? `<code class="pp-excerpt">${escapeHtml(f.excerpt)}</code>` : '')
    + (f.kind === 'unlocated' ? `<p class="pp-muted" style="margin:7px 0 0">${escapeHtml(t.unlocated)}</p>` : '')
    + '</li>';
}

// What one round brought in: its findings and the warnings they do not cover
// (all of them for a round from before findings were kept).
function introduced(round, t) {
  const findings = Array.isArray(round.findings) ? round.findings : null;
  const shown = (w) => (findings && FLOOR_WARNING.test(w)) || (round.reviewer && REVIEWER_WARNING.test(w));
  const rest = round.warnings.filter((w) => !shown(w));
  let html = '';
  if (findings?.length) {
    html += `<ul class="pp-findings">${findings.map((f) => finding(f, t)).join('')}</ul>`;
    if (round.more) html += `<p class="pp-muted" style="margin-top:8px">${escapeHtml(t.more(round.more))}</p>`;
  }
  if (rest.length) {
    if (findings?.length) html += `<h3>${escapeHtml(t.otherWarnings)}</h3>`;
    html += `<ul class="pp-list warnings">${rest.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`;
  }
  return html || `<p class="pp-muted">${escapeHtml(t.nothingLocated)}</p>`;
}

function reviewerPart(round, t) {
  const r = round.reviewer;
  if (!r || r.verdict === 'allow') return '';
  let html = r.error ? `<p>${escapeHtml(t.reviewerFailed)}</p><p class="pp-muted">${escapeHtml(r.error)}</p>` : `<p><strong>${escapeHtml(r.reason)}</strong></p>`;
  if (r.notes) html += `<details class="pp-details" open><summary>${escapeHtml(t.reviewerReasoning)}</summary><div class="pp-text">${escapeHtml(r.notes)}</div></details>`;
  return html;
}

// A preview held for its warnings, top to bottom: what holds it, what the
// rounds brought in and where, what the polisher and the reviewer said, and
// the choices. The buttons start disabled; the bar enables and runs them.
export function heldPage({ review, pending, live, canDiscard, lang }) {
  const t = stringsFor(lang);
  const many = pending.length > 1;
  const byRound = (render) => pending.map((r) => {
    const part = render(r);
    return part && (many ? `<h3>${escapeHtml(t.round(r.n))}</h3>${part}` : part);
  }).filter(Boolean).join('');
  const said = byRound((r) => `<div class="pp-text summary">${escapeHtml(r.summary || t.noSummary)}</div>`);
  const reviewer = byRound((r) => reviewerPart(r, t));
  const newest = pending.at(-1).n;
  const body = `<div id="__pagepolish_held" data-review="${escapeHtml(review.id)}" data-round="${newest}">`
    + `<div class="pp-banner" role="alert"><div class="pp-banner-icon">${ALERT}</div><div>`
    + `<h1>${escapeHtml(t.held)}</h1><p>${escapeHtml(t.heldLead)}</p>`
    + `<p class="pp-muted">${escapeHtml(t.heldMeta(review.requester?.name ?? '', review.site))}</p></div></div>`
    + `<h2>${escapeHtml(t.introduced)}</h2>${byRound((r) => introduced(r, t))}`
    + `<h2>${escapeHtml(t.polisherSaid)}</h2>${said}`
    + (reviewer ? `<h2>${escapeHtml(t.reviewerSaid)}</h2>${reviewer}` : '')
    + '<div class="pp-actions">'
    + (canDiscard ? `<button type="button" class="pp-btn pp-primary" data-pp-action="discard" disabled>${escapeHtml(t.discard)}</button>` : '')
    + `<button type="button" class="pp-btn pp-risk" data-pp-action="ack" disabled>${escapeHtml(t.openAnyway)}</button>`
    + `<a class="pp-btn pp-quiet" href="${escapeHtml(live)}">${escapeHtml(t.live)}</a>`
    + `<p class="pp-problem" data-pp-problem hidden></p>`
    + `<p class="pp-hint" data-pp-hint>${escapeHtml(canDiscard ? t.needsBar : `${t.needsBar} ${t.viewOnly}`)}</p>`
    + '</div></div>';
  return layout({ title: t.held, body, lang });
}
