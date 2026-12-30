'use strict';
/* ── TangleClaw v3 — Session Wrapper ── */
/* Handles command bar, peek drawer, chime system, settings, and polling. */

// ── Extract Project Name from URL ──

/**
 * The project this page shows: the `/session/<name>` path, or (#3073) the
 * `?project=<name>` query on `/session.html` or `/session`, which older and
 * bookmarked links use — read from the path alone, those resolved to the
 * name "session.html" and the page never loaded.
 * @returns {string}
 */
function sessionProjectName() {
  const pathname = window.location.pathname;
  if (pathname === '/session.html' || pathname === '/session' || pathname === '/session/') {
    return new URLSearchParams(window.location.search || '').get('project') || '';
  }
  return decodeURIComponent(
    window.location.pathname.replace(/^\/session\//, '').replace(/\/$/, '')
  );
}

const projectName = sessionProjectName();

// ── State ──

const sessionState = {
  project: null,
  // Undefined until classification finishes, null for an ordinary project.
  utilityRaw: undefined,
  config: null,
  engines: [],
  session: null,
  connected: true,
  peekOpen: false,
  masterOpen: false,
  masterEnsuring: false,
  commandBarOpen: false,
  chimeEnabled: false,
  pollInterval: 5000,
  lastPeekOutput: null,
  idleCount: 0,
  chimePlayedForIdle: false,
  commandHistory: [],
  ended: false,
  wrapping: false,
  mouseOn: false,
  // #579 — whether mouseOn is a session-level override (vs inherited from
  // the global). Select-mode exit restores inherited state by UNSETTING.
  mouseExplicit: false,
  launchGraceRemaining: 0,
  wrapCompleting: false,
  wrapDrawerOpen: false,
  // #2011 — the session id the terminal iframe is currently pointed at (or
  // null before the first attach). Lets pollStatus tell "still the same live
  // session" apart from "a different one is live now" without re-attaching
  // on every poll tick.
  terminalAttachedSessionId: null,
  // MED-2K9P Chunk 02 — Medusa session-comms control state. `unread` mirrors the
  // server badge; `prevUnread` lets a poll detect a fresh inbound (unread rose)
  // to fire the transient inbound-head flow + aria-live announcement. `shown`
  // gates first-render so the control appears once the session is known.
  // v2 T4: `loops` carries the session's known loops with live Bridge state
  // (from the status poll); `loopsError` is the honest reason when the loop
  // fetch failed (never a silently-empty list).
  medusa: { state: 'off', unread: 0, prevUnread: 0, workspaceId: null, lastError: null, shown: false, loops: [], loopsError: null, outbound: { allowed: true, reason: null } },
  // #2352 — this project's pending permission requests, refreshed on the
  // same cadence as pollStatus (no new timer).
  permissionRequests: []
};

// ── Storage Helpers ──

/**
 * Load a per-project setting from localStorage.
 * @param {string} key
 * @param {*} fallback
 * @returns {*}
 */
function loadSetting(key, fallback) {
  try {
    const val = localStorage.getItem(`tc_${projectName}_${key}`);
    return val !== null ? JSON.parse(val) : fallback;
  } catch (e) { console.warn('loadSetting failed:', key, e.message); return fallback; }
}

/**
 * Save a per-project setting to localStorage.
 * @param {string} key
 * @param {*} value
 */
function saveSetting(key, value) {
  try {
    localStorage.setItem(`tc_${projectName}_${key}`, JSON.stringify(value));
  } catch (e) { console.warn('saveSetting failed:', key, e.message); }
}

// ── API Helpers ──
// Bound from the shared factory in /api-helper.js (loaded before this file).
// `reportConnection` is a function declaration below and is hoisted, so the
// factory captures the live reference. See PR for #82 for rationale.

const api = window.tcCreateApi({ setConnected: reportConnection });
const apiMutate = window.tcCreateApiMutate(api);

// The shared Master settings modal, constructed in `bindEvents` once its
// dependencies are live. Declared here so the Master control bar can reach it.
let masterSettings = null;

// The Master control bar (#768 chunk 2) — the same component the dashboard
// panel mounts. Declared here because `setMasterDrawerStatus` delegates to it
// from well above its mount site.
let masterBar = null;

// The Advisor control bar (#2819) — same reasoning as `masterBar` above.
let advisorBar = null;

// Serializes the update-and-restart against itself. The dashboard shares this
// latch with its #235 stale-server restart button; this page has no such
// button, so the beacon is its only holder.
let restartInFlight = false;

// The update beacon (#931) — the same module, the same behavior, and the same
// guarded apply flow the dashboard runs. Before this, a session announced an
// update with a badge whose one tap fired agent instructions unconfirmed, and
// the only surface that could actually apply an update lived on a page the
// operator was not looking at.
const updateBeacon = window.tcCreateUpdateBeacon({
  doc: document,
  anchorId: 'updateBeacon',
  api,
  apiMutate,
  restart: window.tcCreateRestartFlow({ api, apiMutate, win: window }),
  getInFlight: () => restartInFlight,
  setInFlight: (v) => { restartInFlight = v; },
  // Same restart, so the same ~3 seconds the dashboard quotes — one operation
  // described two ways is the inconsistency this beacon exists to remove. What
  // is genuinely different here is the terminal, and that is what this adds.
  confirmText: (data) =>
    `Update TangleClaw to v${data.latestVersion} or newer and restart?\n\n`
    + 'TC fetches the release, switches the checkout to it, and restarts. This tmux '
    + 'session and everything running in it survive — the terminal below blips and '
    + 'reconnects on its own when the server returns (~3 seconds).',
  // The #730 path, kept but demoted: it is offered only in the toast the
  // operator deliberately re-opened, never in the pop that appears unbidden
  // and is gone in three seconds. Firing agent instructions was a single
  // mis-tappable gesture before, which is half of why this rewrite exists.
  secondaryAction: { label: 'Ask the agent', run: (data) => injectUpdatePrompt(data) }
});

// ── HTML Escaping ──

/**
 * Escape HTML special characters, rendering the value as text.
 *
 * Accepts every value with a text form — strings, numbers, booleans, bigints —
 * because markup here is built from API rows, where ids and counts arrive as
 * JSON numbers. `null`, `undefined` and anything else with no useful text form
 * give '', which is what a caller passing an absent field means.
 *
 * `'` is escaped alongside `"` because call sites interpolate the result into
 * single-quoted JS strings inside double-quoted attributes.
 *
 * Must stay identical to `esc` in landing.js, and must agree with
 * `tcEscapeHtml` in api-helper.js on every value a caller passes: api-helper
 * takes whichever the host page defines, so a page escaping differently would
 * escape the same shared markup differently. `esc` and `tcEscapeHtml` still
 * diverge on objects and arrays, which no call site passes; #1605 converges
 * them.
 *
 * @param {*} str - Value to render as escaped HTML text
 * @returns {string}
 */
function esc(str) {
  const kind = typeof str;
  if (kind !== 'string' && kind !== 'number' && kind !== 'boolean' && kind !== 'bigint') return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Encode a value as a JS argument for an inline event handler written inside a
 * double-quoted HTML attribute: `onclick="fn(${jsArg(value)})"`.
 *
 * The HTML parser decodes entities in an attribute BEFORE the handler's JS is
 * parsed, so `'${esc(v)}'` turns an apostrophe back into a quote that closes
 * the string early. `JSON.stringify` makes a correct JS literal and `esc` makes
 * it attribute-safe. This page does not load `landing.js`, so it carries its
 * own copy, as it does of `esc`; a test holds the two byte-identical in output
 * until #1605 gives the encoders one owner.
 * @param {*} value - The argument the handler should receive
 * @returns {string} Attribute-safe JS literal
 */
function jsArg(value) {
  return esc(value === undefined ? 'null' : JSON.stringify(value));
}

/**
 * Build <option> HTML for an engine dropdown.
 * OpenClaw entries no longer appear here (#459) — connection-backed harnesses
 * are reached via the top-bar OpenClaw panel, not assigned as a project's LLM.
 * A project bound to an engine the server no longer lists (hidden or retired)
 * still renders its current selection so the settings modal never shows a
 * silently-wrong choice.
 * @param {object[]} engineList - Engines from sessionState.engines
 * @param {string} selectedId - Currently selected engine ID
 * @returns {string} HTML string
 */
function buildEngineOptions(engineList, selectedId) {
  // Delegates to the shared implementation (public/api-helper.js). This page
  // carried its own pre-#707 copy, which labelled uninstalled engines but never
  // disabled them — and it is the operator's primary surface, so two taps here
  // bound a project to an engine that isn't installed.
  return tcBuildEngineOptions(engineList, selectedId, esc);
}

// ── Connection State ──

// The retry cadence and the ceiling past which an outage stops being called a
// blip live in the shared policy, so this page and the dashboard cannot drift
// apart about when a server counts as gone \u2014 the drift that left this page
// looping "Connection lost. Retrying\u2026" forever while the dashboard had learned
// to say something true.
const reconnectPolicy = tcCreateReconnectPolicy({
  probe: () => pollStatus(),
  // A request of its own, so it never writes the page's `api.lastError`. It
  // reports to the policy's callback for this one check, not to
  // `reportConnection`, which could not tell when the check ends too late.
  confirm: (report) => window.tcCreateApi({ setConnected: report })('/api/version'),
  onDown: () => setConnected(false),
  onUp: () => setConnected(true),
  onEscalate: () => renderSessionUnreachable(),
  onRecover: () => hideSessionUnreachable()
});

/**
 * Say what is actually known once the API has been gone long enough that
 * "Retrying\u2026" is no longer an honest description.
 *
 * This is a BANNER, not the dashboard's full-screen overlay, and the
 * difference is the point. The overlay is honest on the dashboard because
 * every control under it depends on the server that just died. Here the
 * terminal is an iframe onto ttyd on a separate port, so it can be perfectly
 * alive \u2014 with the operator mid-command \u2014 while the API is unreachable.
 * Covering it would assert something this page cannot establish: that the
 * session is gone. So the banner names the two axes separately, takes space
 * from the terminal instead of covering it, and leaves it usable.
 *
 * Filled on first need \u2014 a healthy session carries an empty container.
 *
 * Explicitly NOT a reload or redirect: the no-UI-timers norm (#98, #268)
 * applies, so the only navigation out of this state is the operator's.
 */
function renderSessionUnreachable() {
  // The toast and this banner answer the same question, and the toast's answer
  // is the one that stopped being true — leaving "Retrying…" pinned above a
  // banner explaining the server is gone says both at once. The dashboard drops
  // its toast at the same moment for the same reason.
  const toast = document.getElementById('toast');
  if (toast) toast.classList.remove('visible');
  const el = document.getElementById('sessionUnreachable');
  if (!el) return;
  if (!el.innerHTML.trim()) {
    el.innerHTML = `
      <h2>TangleClaw's API isn't answering</h2>
      <p>The server at <strong>${esc(location.origin)}</strong> has stopped answering, so
      session status, commands and wrap are unavailable. This page may have loaded from the
      browser's offline cache, so what it shows can be stale.</p>
      <p class="session-unreachable-note">The terminal below is served separately and may still
      be live \u2014 TangleClaw can't tell you which from here. It will reconnect by itself the moment
      the server is back.</p>
      <p>On the machine that runs TangleClaw:</p>
      <pre>launchctl list | grep tangleclaw
tail -50 ~/.tangleclaw/logs/server.err.log</pre>
      <button id="sessionUnreachableRetryBtn" class="btn btn-danger" onclick="retrySessionConnectionNow()">Retry now</button>`;
  }
  el.classList.add('visible');
}

/** Dismiss the unreachable banner (the server answered again). */
function hideSessionUnreachable() {
  const el = document.getElementById('sessionUnreachable');
  if (el) el.classList.remove('visible');
}

/**
 * Show or clear the engine API error banner (#261) from the status poll's
 * `lastEngineError`. The engine printed a 4xx/5xx from its provider into the
 * pane and kept running — gray text the operator can miss — so this names the
 * status, the error type and the provider's message above the terminal.
 *
 * Follows the server's clear rule rather than inventing one: the payload
 * carries the error while a matching line is still in the pane's captured
 * tail and drops it once the pane has moved past — which is what the next
 * successful prompt looks like from outside. The banner says so, because an
 * operator who fixed the cause and sees the banner still up needs to know it
 * is waiting on the pane, not on them.
 *
 * @param {{type?: string, status?: number, message?: string, timestamp?: string}|null|undefined} err
 *   The status payload's `lastEngineError`, or nothing.
 * @returns {void}
 */
function renderEngineErrorBanner(err) {
  const el = document.getElementById('engineErrorBanner');
  if (!el) return;
  if (!err) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const engine = sessionState.project && sessionState.project.engine && sessionState.project.engine.name;
  const who = engine ? `${esc(engine)}'s API` : 'The engine’s API';
  const status = Number.isFinite(Number(err.status)) ? `HTTP ${Number(err.status)}` : 'an error';
  const type = err.type ? ` <code>${esc(err.type)}</code>` : '';
  const message = err.message ? ` — ${esc(err.message)}` : '';
  const seen = err.timestamp ? new Date(err.timestamp) : null;
  const when = seen && !Number.isNaN(seen.getTime()) ? ` Seen ${esc(seen.toLocaleTimeString())}.` : '';
  el.innerHTML = `<strong>${who} returned ${esc(status)}</strong>${type}${message}`
    + `<span class="engine-error-note">${when} Clears once the terminal moves past the error line.</span>`;
  el.classList.remove('hidden');
}

/**
 * Show or clear the banner for an engine startup dialog the session is
 * waiting at (#2128), from the status poll's `launchBlocker`. TangleClaw types
 * nothing into such a dialog, so the launch waits on the operator, and the
 * banner says what to do. The server checks the record against the pane on
 * every status read, so the banner goes once the dialog is answered.
 *
 * @param {{code?: string, label?: string, meaning?: string}|null|undefined} blocker
 *   The status payload's `launchBlocker`, or nothing.
 * @returns {void}
 */
function renderLaunchBlockerBanner(blocker) {
  const el = document.getElementById('launchBlockerBanner');
  if (!el) return;
  if (!blocker || !blocker.code) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const label = blocker.label || 'startup dialog';
  el.innerHTML = `<strong>This session is waiting at its engine's ${esc(label)}</strong> <code>${esc(blocker.code)}</code>`
    + `<span class="engine-error-note"> TangleClaw has typed nothing into it. ${esc(blocker.meaning || 'Answer it in the terminal below.')}</span>`;
  el.classList.remove('hidden');
}

/**
 * The startup readiness banner's element, created on first use rather than
 * declared in session.html (#1633) — this chunk's authorized scope does not
 * include that file, so the element is minted here and anchored beside the
 * launch-blocker banner it reuses the same visual family as.
 * @returns {HTMLElement}
 */
function ensureStartupReadinessBannerEl() {
  let el = document.getElementById('startupReadinessBanner');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'startupReadinessBanner';
  el.className = 'engine-error-banner hidden';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  const anchor = document.getElementById('launchBlockerBanner') || document.getElementById('engineErrorBanner');
  if (anchor && anchor.parentNode) {
    anchor.parentNode.insertBefore(el, anchor.nextSibling);
  } else {
    document.body.appendChild(el);
  }
  return el;
}

/**
 * Show or clear the banner for the startup admission gate (#1633) — the
 * status poll's `startupReadiness`, computed server-side by the same
 * `_startupReadiness` that gates `POST .../command` and the Medusa wake, so
 * this banner and the 409 it would otherwise explain can never disagree.
 * `'starting'` gets the amber `startup-pending` variant (a launch stepping
 * through is not an alarm); `'needs-attention'` keeps the banner family's
 * default danger styling, the same as a genuine engine error.
 * @param {{state: 'starting'|'needs-attention'|'ready', step: string|null,
 *   blocker: string|null}|null|undefined} readiness - The status payload's
 *   `startupReadiness`, or nothing.
 * @returns {void}
 */
function renderStartupReadinessBanner(readiness) {
  const el = ensureStartupReadinessBannerEl();
  if (!readiness || readiness.state === 'ready') {
    el.classList.add('hidden');
    el.classList.remove('startup-pending');
    el.innerHTML = '';
    return;
  }
  if (readiness.state === 'starting') {
    el.classList.add('startup-pending');
    el.innerHTML = `<strong>${esc(readiness.step || 'Starting up')}</strong>`
      + `<span class="engine-error-note"> Ordinary commands wait until this launch finishes.</span>`;
  } else {
    el.classList.remove('startup-pending');
    el.innerHTML = `<strong>Needs attention</strong>`
      + `<span class="engine-error-note"> This session's launch is not ready (${esc(readiness.blocker || 'unready')}). Ordinary commands wait until it clears.</span>`;
    // #3578: a stale `model-unverified` (the engine never showed its model
    // inside the launch's reconcile window) is the one blocker an Operator
    // can clear without killing the session -- one bounded re-read of the
    // engine's own record, through the same server operation the status
    // poll uses passively, so the button can never disagree with the poll.
    if (readiness.blocker === 'model-unverified') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'startupReadinessReverify';
      btn.className = 'banner-btn';
      btn.textContent = 'Re-verify';
      btn.title = 'Re-read the engine\'s own session record for the launch model now; nothing is typed into the pane';
      btn.addEventListener('click', () => { reverifyLaunchModel(btn); });
      el.appendChild(btn);
    }
  }
  el.classList.remove('hidden');
}

/**
 * The Re-verify action (#3578): `POST /api/sessions/:project/model-recheck`,
 * Operator-only on the server. Disabled while in flight; the banner is
 * re-rendered from the readiness the server answers with, never from an
 * optimistic guess, and every outcome -- cleared, still unverified, pending,
 * nothing to re-verify, or a refused/failed request -- is said in a toast.
 * @param {HTMLButtonElement} btn - The banner's button, disabled while in flight.
 * @returns {Promise<void>}
 */
async function reverifyLaunchModel(btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  const originalText = btn.textContent;
  btn.textContent = 'Re-verifying…';
  try {
    const response = await tcFetch(`/api/sessions/${encodeURIComponent(projectName)}/model-recheck`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
    });
    let result = null;
    try { result = await response.json(); } catch { result = null; }
    if (!response.ok || !result || !result.ok) {
      const why = (result && (result.error || result.code)) || `HTTP ${response.status}`;
      showBannerActionToast(`Re-verify refused: ${why}`, true);
      return;
    }
    // The two unverified cases need different remedies, so they get
    // different sentences: nothing observed yet (take a turn, retry) versus
    // a different model observed (a relaunch, not another retry).
    const mismatch = result.outcome === 'unverified' && result.observed && result.observed.model;
    const said = {
      'verified': 'Launch model verified — the session is admitted to ordinary work.',
      'unverified': mismatch
        ? `Model mismatch: the engine is running ${mismatch}, not the requested ${result.requested || 'model'}. Re-verifying again will not change that; relaunch with the right model.`
        : 'Still unverified: the engine has not shown its model yet. Take a turn in the session, then re-verify.',
      'pending': 'The launch-time verification is still running; nothing to re-verify yet.',
      'not-applicable': 'Nothing to re-verify: this launch is already verified or requested no model.'
    };
    showBannerActionToast(said[result.outcome] || `Re-verify: ${result.outcome}`, result.outcome === 'unverified');
    renderStartupReadinessBanner(result.startupReadiness);
  } catch (err) {
    showBannerActionToast(`Re-verify failed: ${err && err.message ? err.message : 'request failed'}`, true);
  } finally {
    if (document.body.contains(btn)) {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }
}

/**
 * The Codex model-vs-auth-mode warning banner's element (#260), minted on
 * first use for the same reason `ensureStartupReadinessBannerEl` is: this
 * chunk's allowed scope does not include `session.html` either.
 * @returns {HTMLElement}
 */
function ensureCodexModelWarningBannerEl() {
  let el = document.getElementById('codexModelWarningBanner');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'codexModelWarningBanner';
  el.className = 'engine-error-banner hidden';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  const anchor = document.getElementById('startupReadinessBanner')
    || document.getElementById('launchBlockerBanner')
    || document.getElementById('engineErrorBanner');
  if (anchor && anchor.parentNode) {
    anchor.parentNode.insertBefore(el, anchor.nextSibling);
  } else {
    document.body.appendChild(el);
  }
  return el;
}

// Per-page-load dismissal: `${model}|${authMode}` of the condition the
// operator last closed, or null. A changed condition carries a different
// signature and reshows regardless of this value — dismissal is scoped to
// the exact pairing dismissed, not to the banner element itself.
let _dismissedCodexWarningSignature = null;

/**
 * Show or clear the Codex model/auth-mode warning banner (#260) from the
 * status poll's `codexModelWarning`. Unlike its siblings in this banner
 * family, this one carries a real close control rather than auto-clear
 * only (build-review requirement): the underlying condition can persist
 * for the rest of the session — the operator may not switch models
 * immediately — and an alarm the operator cannot silence is worse than one
 * they have to re-acknowledge if the condition changes.
 *
 * @param {{model: string, authMode: string|null, reason: string}|null|undefined} warning
 *   The status payload's `codexModelWarning`, or nothing.
 * @returns {void}
 */
function renderCodexModelWarningBanner(warning) {
  const el = ensureCodexModelWarningBannerEl();
  if (!warning) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const signature = `${warning.model}|${warning.authMode}`;
  if (signature === _dismissedCodexWarningSignature) {
    el.classList.add('hidden');
    return;
  }
  el.innerHTML = `<strong>Codex model <code>${esc(warning.model)}</code> may not be supported with your current auth mode</strong>`
    + `<span class="engine-error-note"> Run <code>codex /model</code> to switch.</span>`;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'banner-btn';
  closeBtn.setAttribute('aria-label', 'Dismiss Codex model warning');
  closeBtn.textContent = '×';
  closeBtn.onclick = () => {
    _dismissedCodexWarningSignature = signature;
    el.classList.add('hidden');
  };
  el.appendChild(closeBtn);
  el.classList.remove('hidden');
}

/**
 * The explicit retry the banner offers. The background loop keeps running
 * regardless; this exists so the operator has an action that answers NOW
 * rather than at the end of the current interval.
 *
 * The button shows the attempt in flight \u2014 the pause between press and answer
 * otherwise reads as a dead button. On recovery the banner dismisses, so the
 * reset in `finally` matters only when the server is still gone.
 * @returns {Promise<void>}
 */
async function retrySessionConnectionNow() {
  const btn = document.getElementById('sessionUnreachableRetryBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Retrying\u2026';
  }
  try {
    await reconnectPolicy.retryNow();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Retry now';
    }
  }
}

/**
 * Take one request's outcome, answered or not (#4418). Every `api()` of this
 * page reports here, except the policy's own checks, and never to
 * `setConnected`: the policy decides when missing answers are an outage, and
 * `setConnected` only shows it.
 * @param {boolean} answered
 */
function reportConnection(answered) {
  reconnectPolicy.report(answered);
}

/**
 * Update connection state and show/hide toast. Called by the policy, see
 * `reportConnection`.
 * @param {boolean} connected
 */
function setConnected(connected) {
  if (sessionState.connected === connected) return;
  sessionState.connected = connected;
  const toast = document.getElementById('toast');
  const dot = document.getElementById('statusDot');

  if (!connected) {
    toast.textContent = 'Connection lost. Retrying\u2026';
    toast.className = 'toast toast-warn visible';
    dot.classList.add('disconnected');
    setPillDetail(document.getElementById('statusPill'), 'Disconnected');
    document.getElementById('commandSend').disabled = true;
    reconnectPolicy.begin();
  } else {
    // `end()` dismisses the unreachable banner through `onRecover`.
    reconnectPolicy.end();
    toast.textContent = 'Reconnected';
    toast.className = 'toast toast-ok visible';
    dot.classList.remove('disconnected');
    setPillDetail(document.getElementById('statusPill'), 'Connected');
    document.getElementById('commandSend').disabled = false;
    setTimeout(() => { toast.classList.remove('visible'); }, 3000);
  }
}

// ── Data Loading ──

// Only the server can establish the provisioned seat (including its home).
// Reserve the four names even on a redacted, old or conflicting response.
function bindUtilityTerminal(project) {
  if (!project?.name || project.name !== projectName || !Number.isSafeInteger(project.id) || project.id <= 0) {
    sessionState.utilityRaw?.stop();
    sessionState.utilityRaw = undefined;
    return;
  }
  const keys = new Map([['Admin-Claude', 'admin-claude'], ['Admin-Codex', 'admin-codex'],
    ['Admin-AGY', 'admin-agy'], ['Admin-Grok', 'admin-grok']]);
  const key = keys.get(project.name);
  const reserved = name => [...keys.keys()].some(n => n.toLowerCase() === name?.toLowerCase());
  if (!reserved(projectName) && !reserved(project.name) && !project.adminUtilitySeat &&
      !project.tags?.includes('admin-fleet-utility-seat')) {
    sessionState.utilityRaw = null;
    return;
  }
  const current = target => {
    const live = sessionState.session;
    return Boolean(key && project.adminUtilitySeat === key && project.name === projectName &&
      sessionState.project?.id === target.projectId && project.id === target.projectId &&
      Number.isSafeInteger(project.id) && Number.isSafeInteger(target.sessionId) &&
      live?.active && live.sessionMode !== 'webui' && live.project === project.name &&
      live.sessionId === target.sessionId && !sessionState.ended && !sessionState.wrapping &&
      !sessionState.masterOpen && !sessionState.advisorOpen);
  };
  if (typeof window.tcAdminRaw !== 'function') {
    sessionState.utilityRaw = undefined;
    return;
  }
  sessionState.utilityRaw = window.tcAdminRaw('terminalFrame', {
    url: '/api/sessions/' + encodeURIComponent(project.name) + '/raw-terminal',
    target: () => ({ projectId: project.id, sessionId: sessionState.session?.sessionId }),
    current, theme: () => sessionState.config?.theme || 'dark', onReady: () => applyTerminalLayout(),
    onStop: () => { ctrlArmed = false; paintCtrlKey(); }
  }) ?? undefined;
  sessionState.utilityRaw?.stop(false);
}

// Command handlers are wired before the initial parallel reads complete.
// A missing project or a failed sibling read must leave both paths closed.
function canSendSessionCommand() {
  const raw = sessionState.utilityRaw;
  if (raw === null || raw?.inspect()?.mode === 'input') return true;
  showBannerActionToast(raw
    ? 'Enable input on this terminal before sending commands.'
    : 'Waiting for project details. Reload if the project could not be loaded.', true);
  return false;
}

/**
 * Load project data and populate the banner.
 */
async function loadProject() {
  const data = await api(`/api/projects/${encodeURIComponent(projectName)}`);
  if (!data) return;
  sessionState.project = data;
  _lastCheckoutAt = Date.now();
  renderCheckoutChip(data.checkout);

  document.getElementById('bannerName').textContent = data.name;
  document.getElementById('bannerName').title = data.name;

  const engineEl = document.getElementById('bannerEngine');
  if (data.engine) {
    engineEl.textContent = data.engine.name;
    engineEl.setAttribute('data-engine', data.engine.id);
    // Fetch model status for this engine, THEN append the #2188
    // current-vs-next-launch note (chained, not awaited here, so
    // `loadProject` itself stays non-blocking) — `loadModelStatus` sets the
    // pill's whole detail from engine health; running after it, appending
    // rather than replacing, is what keeps both channels on screen instead
    // of whichever one happened to finish last.
    loadModelStatus(data.engine.id).then(() => renderModelEffortDivergence(data));
  }

  document.title = `TangleClaw \u2014 ${data.name}`;

  // #3065: open this session's own conversation in the v6 shell, not its
  // default route, now that the project's id is known.
  const v6Link = document.getElementById('sessionV6Link');
  if (v6Link && data.id != null) {
    v6Link.href = `/#/resources/${encodeURIComponent(data.id)}/conversation`;
  }

  // Render group pills in banner
  renderBannerGroups(data.groups || []);

  // #139 Chunk 11b \u2014 project action buttons (e.g. "Run Critic"). The
  // server sends only the actions this project's governance state supports,
  // so an empty list renders nothing.
  renderProjectActions(data.actions || []);
}

/**
 * Render the project's action buttons in the banner.
 * The server gates availability on the project's governance state and
 * re-checks it on POST, so we can safely POST whatever the user clicks.
 * @param {Array<{label: string, command: string, confirm: boolean}>} actions
 */
function renderProjectActions(actions) {
  const container = document.getElementById('projectActions');
  if (!container) return;
  container.innerHTML = '';
  if (!Array.isArray(actions) || actions.length === 0) return;

  for (const action of actions) {
    if (!action || typeof action.label !== 'string' || typeof action.command !== 'string') continue;
    const btn = document.createElement('button');
    btn.className = 'banner-btn project-action-btn';
    btn.textContent = action.label;
    btn.setAttribute('data-command', action.command);
    btn.setAttribute('aria-label', `${action.label} (project action)`);
    btn.addEventListener('click', () => invokeProjectAction(action));
    container.appendChild(btn);
  }
}

/**
 * Invoke a project action via the server. Shows a brief feedback
 * toast in the banner status area on success/failure.
 *
 * Per-action wording overrides (#230): an action declaration may
 * supply `confirmMessage` and `successToast` strings. When present
 * they replace the generic
 * `Run "<label>" for this project?` / `<label>: recorded` defaults.
 * The Critic-style "this button records, doesn't run" contract is
 * misread by operators when the generic wording stands alone, so an
 * action declares wording that clarifies the contract at the surface.
 *
 * @param {{label: string, command: string, confirm: boolean, confirmMessage?: string, successToast?: string}} action
 */
async function invokeProjectAction(action) {
  if (action.confirm) {
    const confirmMessage = (typeof action.confirmMessage === 'string' && action.confirmMessage.length > 0)
      ? action.confirmMessage
      : `Run "${action.label}" for this project?`;
    const yes = window.confirm(confirmMessage);
    if (!yes) return;
  }
  // `CSS.escape` defends against command strings containing
  // selector-syntax characters. Every registered action uses `[a-z-]+`
  // only, so this is belt-and-suspenders.
  const selectorCommand = (typeof CSS !== 'undefined' && CSS.escape)
    ? CSS.escape(action.command)
    : action.command.replace(/["\\]/g, '\\$&');
  const btn = document.querySelector(`.project-action-btn[data-command="${selectorCommand}"]`);
  if (btn) {
    btn.disabled = true;
    btn.textContent = `${action.label}\u2026`;
  }
  // #267 (Critic finding on PR #269): action POSTs can be
  // long-running on the server side — invoke-critic's real-invocation
  // path can run up to 5 minutes while the Critic skill executes. The
  // shared `apiMutate` helper doesn't expose `signal`, so for this
  // single call we use `tcFetch` (raw `fetch` plus the CSRF token)
  // with an AbortController bounded to ACTION_TIMEOUT_MS (matches the
  // server-side MAX_WAIT_MS). On VPN /
  // flaky-connection scenarios, this prevents an indefinitely hung
  // POST from wedging the UI; the operator sees a clear "timed out"
  // error instead of a spinner-of-doom. Other callers continue to use
  // `apiMutate` for its uniform `api.lastError` plumbing.
  const ACTION_TIMEOUT_MS = 5 * 60 * 1000 + 30 * 1000; // server cap + 30s buffer
  const abortController = new AbortController();
  const timeoutId = setTimeout(() => abortController.abort(), ACTION_TIMEOUT_MS);
  try {
    let result;
    try {
      const response = await tcFetch(
        `/api/projects/${encodeURIComponent(projectName)}/actions/${encodeURIComponent(action.command)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
          signal: abortController.signal
        }
      );
      result = await response.json();
    } catch (err) {
      // `AbortError` is the AbortController firing; surface a clear
      // timeout message rather than the generic "fetch failed."
      if (err && err.name === 'AbortError') {
        showBannerActionToast(`${action.label}: timed out after ${Math.round(ACTION_TIMEOUT_MS / 1000)}s`, true);
        return;
      }
      showBannerActionToast(`${action.label}: ${err && err.message ? err.message : 'request failed'}`, true);
      return;
    } finally {
      clearTimeout(timeoutId);
    }
    if (result && result.ok) {
      let successToast = (typeof action.successToast === 'string' && action.successToast.length > 0)
        ? action.successToast
        : `${action.label}: recorded`;
      // #230 — `{branchName}` placeholder support. The invoke-critic
      // handler returns `output.entry.branchName` (see
      // `lib/actions/invoke-critic.js`); future actions following
      // the same shape can reuse the substitution. Fallback "this
      // branch" preserves the toast when no branch resolved (detached
      // HEAD, non-git project, handler didn't supply one).
      if (successToast.includes('{branchName}')) {
        const branchName = (result.output && result.output.entry && result.output.entry.branchName) || 'this branch';
        successToast = successToast.replace(/\{branchName\}/g, branchName);
      }
      // #267 — `{findingCount}` placeholder support for actions that
      // return structured findings (e.g. invoke-critic in real-
      // invocation mode). Falls back to "0" when no count was
      // returned, which makes the toast read sensibly in ack-only
      // fallback mode too.
      if (successToast.includes('{findingCount}')) {
        const findingCount = (result.output && typeof result.output.findingCount === 'number')
          ? result.output.findingCount
          : 0;
        successToast = successToast.replace(/\{findingCount\}/g, String(findingCount));
      }
      // #267 — when the handler returned findings (real-invocation
      // mode), surface them in the session UI alongside the toast.
      // Minimal V1 renders a structured list panel; richer per-
      // finding interaction (dismiss/resolve/jump-to-file) is
      // deliberately deferred so this PR stays scoped to "button
      // actually does what it says."
      if (result.output && Array.isArray(result.output.findings) && result.output.findings.length > 0) {
        showBannerActionToast(successToast);
        renderActionFindings(action.label, result.output);
      } else if (result.output && result.output.fallbackReason) {
        // Real invocation attempted but fell back to ack-only — show
        // the reason so the operator understands why no findings
        // appeared (degraded engine, no active session, idle timeout,
        // missing findings file, etc.).
        //
        // Critic finding on PR #269: previously we showed the success
        // toast *and* the fallback panel, which read contradictorily
        // ("Critic completed for X — 0 finding(s)" on top of "ack-only
        // fallback"). On fallback, suppress the success toast — the
        // fallback panel is the authoritative status surface. The
        // toast was authored for the happy path.
        renderActionFallback(action.label, result.output.fallbackReason);
      } else {
        // Neither findings nor fallback — show the toast as the only
        // signal (ack-mode wrap-pipeline-driven dispatch lands here).
        showBannerActionToast(successToast);
      }
    } else {
      // `api.lastError` is a string set by `apiMutate` on !res.ok (see
      // public/api-helper.js). Earlier draft accessed `.message` which
      // is undefined on a string and silently hid the real server error.
      const msg = (result && result.error) || api.lastError || 'failed';
      showBannerActionToast(`${action.label}: ${msg}`, true);
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = action.label;
    }
  }
}

/**
 * Brief banner-anchored toast for action feedback. Hides
 * after 3.5s. Uses inline DOM rather than a global toast system to keep
 * the surface area of this chunk small.
 * @param {string} message
 * @param {boolean} [isError]
 */
function showBannerActionToast(message, isError) {
  let toast = document.getElementById('bannerActionToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'bannerActionToast';
    toast.className = 'banner-action-toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.toggle('banner-action-toast--error', !!isError);
  toast.classList.add('banner-action-toast--visible');
  clearTimeout(showBannerActionToast._timer);
  showBannerActionToast._timer = setTimeout(() => {
    toast.classList.remove('banner-action-toast--visible');
  }, 3500);
}

/**
 * Render structured findings from a project action (e.g.
 * invoke-critic's real-invocation result) into a panel anchored at
 * the bottom of the viewport. Stays visible until explicitly
 * dismissed — unlike toasts, finding-content must remain readable
 * (per TC #268). Uses inline DOM to keep this PR's surface area small;
 * a richer per-finding interaction layer (dismiss/resolve/jump-to-file)
 * is deferred work.
 *
 * @param {string} actionLabel - e.g. "Run Critic"
 * @param {object} actionOutput - The handler's `output` block; must
 *   include `findings: Array<object>`, may include `mode`, `entry`,
 *   and `criticSummary` (the parsed `.critic-findings.json`).
 */
function renderActionFindings(actionLabel, actionOutput) {
  const existing = document.getElementById('actionFindingsPanel');
  if (existing) existing.remove();

  const panel = document.createElement('div');
  panel.id = 'actionFindingsPanel';
  panel.className = 'action-findings-panel';

  const header = document.createElement('div');
  header.className = 'action-findings-panel__header';

  const title = document.createElement('strong');
  const findingCount = actionOutput.findings.length;
  const mode = actionOutput.mode || 'actual';
  const inferredMode = actionOutput.criticSummary && actionOutput.criticSummary.mode;
  title.textContent = `${actionLabel} — ${findingCount} finding${findingCount === 1 ? '' : 's'}` +
    (inferredMode ? ` (${inferredMode})` : '') +
    (mode === 'ack' ? ' [ack-only]' : '');
  header.appendChild(title);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'action-findings-panel__close';
  closeBtn.setAttribute('aria-label', 'Close findings panel');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => panel.remove());
  header.appendChild(closeBtn);

  panel.appendChild(header);

  const list = document.createElement('ul');
  list.className = 'action-findings-panel__list';
  for (const finding of actionOutput.findings) {
    const li = document.createElement('li');
    li.className = 'action-findings-panel__item';
    const severity = (finding && finding.severity) ? String(finding.severity) : 'note';
    li.setAttribute('data-severity', severity);

    const badge = document.createElement('span');
    badge.className = `action-findings-panel__severity action-findings-panel__severity--${severity.toLowerCase()}`;
    badge.textContent = severity.toUpperCase();
    li.appendChild(badge);

    const msg = document.createElement('span');
    msg.className = 'action-findings-panel__message';
    msg.textContent = (finding && (finding.message || finding.summary || JSON.stringify(finding))) || '(no message)';
    li.appendChild(msg);

    if (finding && finding.recommendation) {
      const rec = document.createElement('div');
      rec.className = 'action-findings-panel__recommendation';
      rec.textContent = `Recommendation: ${finding.recommendation}`;
      li.appendChild(rec);
    }

    if (finding && (finding.file || finding.location)) {
      const loc = document.createElement('div');
      loc.className = 'action-findings-panel__location';
      loc.textContent = `Location: ${finding.file || finding.location}${finding.line ? `:${finding.line}` : ''}`;
      li.appendChild(loc);
    }

    list.appendChild(li);
  }
  panel.appendChild(list);

  document.body.appendChild(panel);
}

/**
 * Render a fallback explanation when a real-invocation action couldn't
 * run end-to-end and fell back to ack-only mode (e.g. degraded engine,
 * idle timeout, missing findings file). Surfaces the reason verbatim
 * to the operator so they understand why no findings appeared without
 * mistaking it for a successful real Critic run.
 *
 * @param {string} actionLabel
 * @param {string} reason - e.g. "degradedEngine:antigravity", "idleTimeout"
 */
function renderActionFallback(actionLabel, reason) {
  const existing = document.getElementById('actionFindingsPanel');
  if (existing) existing.remove();

  const panel = document.createElement('div');
  panel.id = 'actionFindingsPanel';
  panel.className = 'action-findings-panel action-findings-panel--fallback';

  const header = document.createElement('div');
  header.className = 'action-findings-panel__header';
  const title = document.createElement('strong');
  title.textContent = `${actionLabel} — ack-only fallback`;
  header.appendChild(title);
  const closeBtn = document.createElement('button');
  closeBtn.className = 'action-findings-panel__close';
  closeBtn.setAttribute('aria-label', 'Close fallback panel');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => panel.remove());
  header.appendChild(closeBtn);
  panel.appendChild(header);

  const body = document.createElement('div');
  body.className = 'action-findings-panel__fallback-body';
  const reasonExplain = {
    'degradedEngine': 'The active engine doesn’t support real Critic invocation yet. The button recorded an ack for the wrap pipeline.',
    'noActiveSession': 'No active tmux session was found for this project. Launch a session first, then click again.',
    'tmuxSendFailed': 'Failed to send the /critic command to the tmux session. The session may have died.',
    'idleDetectFailed': 'Idle detection failed during the Critic run. The session may have died or output may have stalled.',
    'idleTimeout': 'The Critic did not finish within the 5-minute timeout. The session may be stuck.',
    'noFindingsFile': '.prawduct/.critic-findings.json did not appear after the Critic finished. The skill may have errored without writing.'
  };
  const shortKey = (reason || '').split(':')[0];
  body.textContent = reasonExplain[shortKey] || `Fallback reason: ${reason || 'unknown'}`;
  panel.appendChild(body);

  document.body.appendChild(panel);
}

/** Group id → name for the banner's groups, so a group whose details fail to load is still named. */
let bannerGroupNames = {};

/**
 * Render the project's groups in the banner row. One group is one pill named
 * for it; two or more are ONE pill counting them (#1472), because a pill per
 * group wrapped the banner onto extra rows. Either way, clicking shows who is
 * in the group — for the counted pill, every group in turn.
 * @param {object[]} groups - Array of { id, name, sharedDocCount }
 */
function renderBannerGroups(groups) {
  const container = document.getElementById('bannerGroups');
  bannerGroupNames = Object.fromEntries(groups.map(g => [g.id, g.name]));
  if (!groups.length) {
    container.innerHTML = '';
    return;
  }

  if (groups.length === 1) {
    const g = groups[0];
    container.innerHTML =
      `<span class="group-pill" data-group-id="${esc(g.id)}" data-tooltip="Project group" role="button" tabindex="0" onclick="toggleGroupPopover(this, ${jsArg(g.id)})" onkeydown="onGroupPillKey(event)">${esc(g.name)}` +
      `<span class="group-popover" id="groupPop-${esc(g.id)}"></span></span>`;
    return;
  }

  container.innerHTML =
    `<span class="group-pill" data-group-ids="${groups.map(g => esc(g.id)).join(',')}" data-tooltip="Project groups" role="button" tabindex="0" onclick="toggleGroupsPopover(this)" onkeydown="onGroupPillKey(event)">${groups.length} groups` +
    '<span class="group-popover groups-popover" id="groupsPop"></span></span>';
}

/**
 * Open a group pill from the keyboard. With several groups their names live
 * only in the popover, so a pill that answered only a pointer would hide them
 * from anyone on a keyboard.
 * Enter and Space click the pill, so the keyboard and a pointer run one path.
 * @param {KeyboardEvent} e - The keydown on the pill.
 */
function onGroupPillKey(e) {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  if (e.target !== e.currentTarget) return;
  e.preventDefault();
  e.currentTarget.click();
}

/**
 * One group's section of a group popover: its name, description, members
 * (this project marked) and shared-doc count.
 * @param {object} data - A `/api/groups/:id` answer
 * @returns {string} HTML, every value escaped
 */
function groupPopoverHtml(data) {
  const members = data.members || [];
  const docsCount = (data.docs || []).length;
  return `<div class="group-popover-title">${esc(data.name)}</div>` +
    (data.description ? `<div style="color:var(--text-muted);font-size:11px;margin-bottom:6px">${esc(data.description)}</div>` : '') +
    members.map(m =>
      `<div class="group-popover-member${m.name === projectName ? ' current' : ''}">${esc(m.name || 'unknown')}</div>`
    ).join('') +
    (docsCount > 0 ? `<div style="margin-top:6px;font-size:10px;color:var(--text-muted)">${docsCount} shared doc${docsCount !== 1 ? 's' : ''}</div>` : '');
}

/**
 * Toggle the counted groups pill's popover: every group the project is in,
 * each with its members, asked of the server when it opens. A group whose
 * details could not be loaded is still named, and says so, rather than
 * silently missing from the list.
 * @param {HTMLElement} pill - The counted groups pill, carrying `data-group-ids`
 * @returns {Promise<void>}
 */
async function toggleGroupsPopover(pill) {
  const pop = document.getElementById('groupsPop');
  if (!pop) return;

  closeBannerPopovers(pop);

  if (pop.classList.contains('open')) {
    pop.classList.remove('open');
    return;
  }

  const ids = (pill.getAttribute('data-group-ids') || '').split(',').filter(Boolean);
  const answers = await Promise.all(ids.map(id => api(`/api/groups/${encodeURIComponent(id)}`)));
  pop.innerHTML = answers.map((data, i) => (data
    ? groupPopoverHtml(data)
    : `<div class="group-popover-title">${esc(bannerGroupNames[ids[i]] || 'Group')}</div><div class="pill-detail-text">Could not load this group.</div>`)
  ).join('<div class="groups-popover-sep"></div>');

  pop.classList.add('open');
}

/**
 * Toggle the group popover showing member projects.
 * @param {HTMLElement} pill - The pill element
 * @param {string} groupId
 */
async function toggleGroupPopover(pill, groupId) {
  const pop = document.getElementById(`groupPop-${groupId}`);
  if (!pop) return;

  closeBannerPopovers(pop);

  if (pop.classList.contains('open')) {
    pop.classList.remove('open');
    return;
  }

  // Fetch group details. A failure says so, the way the counted pill does,
  // rather than leaving the click with no visible answer.
  const data = await api(`/api/groups/${groupId}`);
  pop.innerHTML = data
    ? groupPopoverHtml(data)
    : `<div class="group-popover-title">${esc(bannerGroupNames[groupId] || 'Group')}</div><div class="pill-detail-text">Could not load this group.</div>`;
  pop.classList.add('open');
}

/**
 * Close every open banner popover — group members and pill details alike.
 * @param {HTMLElement} [keep] - A popover to leave as it is.
 */
function closeBannerPopovers(keep) {
  document.querySelectorAll('.group-popover.open').forEach(el => {
    if (el !== keep) el.classList.remove('open');
  });
  syncBannerExpanded();
}

/**
 * Keep each banner button that owns a popover — the user pill and the ⋯ menu —
 * saying in `aria-expanded` whether that popover is open. Every path that
 * closes banner popovers runs through `closeBannerPopovers`, so the attribute
 * is re-read from the popover rather than tracked beside it.
 */
function syncBannerExpanded() {
  [['bannerUser', 'bannerUserPop'], ['moreBtn', 'moreMenu']].forEach(([btnId, popId]) => {
    const btn = document.getElementById(btnId);
    const pop = document.getElementById(popId);
    if (!btn || !pop) return;
    btn.setAttribute('aria-expanded', pop.classList.contains('open') ? 'true' : 'false');
  });
}

/**
 * Open or close the ⋯ menu holding the command bar and Peek buttons.
 */
function toggleMoreMenu() {
  const pop = document.getElementById('moreMenu');
  if (pop.classList.contains('open')) {
    pop.classList.remove('open');
  } else {
    closeBannerPopovers();
    pop.classList.add('open');
  }
  syncBannerExpanded();
}

/**
 * Close the ⋯ menu once one of its buttons has been used — the command bar or
 * the Peek drawer is what the operator asked for, and the menu would sit over it.
 * @param {Event} e - A click inside the menu.
 */
function onMoreMenuClick(e) {
  if (!clickHitsSelector(e, 'button')) return;
  document.getElementById('moreMenu').classList.remove('open');
  syncBannerExpanded();
}

/**
 * Open or close the phone banner's ☰ menu (#3858). On a wider page the class
 * has no effect: session.css reads it only at phone widths.
 * @param {boolean} open
 */
function setBannerMenu(open) {
  document.getElementById('banner').classList.toggle('is-open', open);
  document.getElementById('bannerMenuBtn').setAttribute('aria-expanded', String(open));
}

/**
 * Close the open ☰ menu once a click has done what it was opened for: a tap on
 * the dimmed page below it, or on a button that acts or opens something of its
 * own. The chime stays, to show its new state, and so do the pills and the
 * Medusa control, whose popovers hang inside the menu.
 * @param {MouseEvent} e - A click on the banner.
 */
function onBannerMenuClick(e) {
  const banner = e.currentTarget;
  if (!banner.classList.contains('is-open')) return;
  const onBackdrop = e.target === banner && e.clientY > banner.getBoundingClientRect().bottom;
  if (onBackdrop || clickHitsSelector(e, '.banner-btn:not(#bannerMenuBtn, #chimeBtn, #terminalTextBtn), .medusa-compose')) setBannerMenu(false);
}

/**
 * Show who is signed in as a banner pill (#1471). Asked of `/api/auth/me`, the
 * same question the settings Account group asks. Only an answer changes the
 * pill: with no session — an install with no login, or a session that ended —
 * it hides, because there is nothing to sign out of. A question that failed
 * leaves it as it was: a hidden pill cannot be opened to ask again, so hiding
 * on a network blip would take Sign out off the banner until a reload. The
 * name is set as text, never markup.
 * @returns {Promise<void>}
 */
async function loadBannerUser() {
  const wrap = document.getElementById('bannerUserWrap');
  if (!wrap) return;
  const me = await api('/api/auth/me');
  if (!me) return;
  const signedIn = !!(me && me.authenticated && me.username);
  wrap.hidden = !signedIn;
  const name = signedIn ? me.username : '';
  document.getElementById('bannerUserName').textContent = name;
  document.getElementById('bannerUserPopName').textContent = name;
  if (!signedIn) {
    document.getElementById('bannerUserPop').classList.remove('open');
    syncBannerExpanded();
  }
}

/**
 * Open or close the user pill's popover. Opening asks who is signed in again,
 * so a page left open across a sign-in elsewhere shows the truth, and clears
 * any earlier sign-out failure.
 */
function toggleBannerUser() {
  const pop = document.getElementById('bannerUserPop');
  if (pop.classList.contains('open')) {
    pop.classList.remove('open');
  } else {
    closeBannerPopovers();
    document.getElementById('bannerSignOutHint').textContent = '';
    pop.classList.add('open');
    loadBannerUser();
  }
  syncBannerExpanded();
}

/**
 * Record what a banner pill currently says — its status detail — for the
 * click popover (#104). Hover is reserved for the pill's category label
 * (`data-tooltip`), so the detail is stored in `data-pill-detail` rather than
 * `title`, which would put it back on the hover. A pill that ships with an
 * `aria-label` (the status dot, which has no text of its own) keeps that name
 * current too, since the popover is not there until it is clicked.
 * @param {HTMLElement} pill - The pill carrying `data-tooltip`.
 * @param {string} detail - The current status text.
 */
function setPillDetail(pill, detail) {
  pill.setAttribute('data-pill-detail', detail);
  if (pill.getAttribute('aria-label') !== null) {
    pill.setAttribute('aria-label', `${pill.getAttribute('data-tooltip') || 'Status'}: ${detail}`);
  }
  const pop = pill.querySelector('.pill-detail');
  if (pop && pop.classList.contains('open')) renderPillDetail(pill, pop);
}

/**
 * Fill a pill's detail popover: the category label as its title — a touch
 * user never sees the hover tooltip, so the click must carry the label too —
 * and the current status text beneath it.
 * @param {HTMLElement} pill - The pill carrying `data-tooltip` / `data-pill-detail`.
 * @param {HTMLElement} pop - The pill's `.pill-detail` popover.
 */
function renderPillDetail(pill, pop) {
  const label = pill.getAttribute('data-tooltip') || '';
  const detail = pill.getAttribute('data-pill-detail') || 'No status yet';
  pop.innerHTML = `<div class="group-popover-title">${esc(label)}</div>` +
    `<div class="pill-detail-text">${esc(detail)}</div>`;
}

/**
 * Toggle a pill's click-detail popover (#104). Mirrors the group pill: one
 * popover open at a time, click again to close, outside click closes.
 * @param {HTMLElement} pill - The pill carrying `data-tooltip`.
 */
function togglePillDetail(pill) {
  let pop = pill.querySelector('.pill-detail');
  if (pop && pop.classList.contains('open')) {
    pop.classList.remove('open');
    return;
  }
  closeBannerPopovers();
  if (!pop) {
    pop = document.createElement('span');
    pop.className = 'group-popover pill-detail';
    pill.appendChild(pop);
  }
  renderPillDetail(pill, pop);
  pop.classList.add('open');
}

/**
 * Close the banner popovers on a click outside any pill that owns one. Both
 * predicates read the dispatch-time path (#566) — a re-rendering inner handler
 * must never be able to make its own click look like an outside one. The
 * pills with a click detail count as inside: the click that opens a detail
 * must not also be the click that closes it.
 * @param {Event} e - The document click.
 */
function onBannerOutsideClick(e) {
  if (!clickHitsSelector(e, '.group-pill, .status-pill, .banner-engine, .banner-checkout, .banner-user-wrap, .banner-more-wrap')) {
    closeBannerPopovers();
  }
}

/**
 * Wire the click (and keyboard) detail on the banner pills that have one:
 * the status dot and the engine pill. The version pill has no detail yet and
 * stays a no-op; group pills bind their own popover inline.
 */
function bindPillDetails() {
  ['statusPill', 'bannerEngine', 'bannerCheckout'].forEach((id) => {
    const pill = document.getElementById(id);
    if (!pill) return;
    pill.addEventListener('click', () => togglePillDetail(pill));
    pill.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      togglePillDetail(pill);
    });
  });
}

/**
 * Display project version in banner from already-loaded project data.
 */
function loadVersion() {
  const ver = sessionState.project && sessionState.project.version;
  const el = document.getElementById('bannerVersion');
  if (ver) {
    el.textContent = `v${ver}`;
  } else {
    el.textContent = '';
  }
}

/** How often the checkout chip re-reads the project row: the server's checkout cache lifetime. */
const CHECKOUT_REFRESH_MS = 30000;

/** When the checkout was last read, so the status poll re-reads it on the cache's cadence. */
let _lastCheckoutAt = 0;

/**
 * Short words and a tone for a project's checkout (#1678). The full sentence
 * is the server's (`checkout.summary`, the same text the launch prime
 * carries), so the chip and the prime cannot word one state two ways. Pure,
 * so the rules that matter are testable: an unmeasured checkout, an
 * unobserved upstream or an unread tree is `unknown` and never the quiet
 * tone; anything off level-and-clean-on-main is `warn`.
 *
 * @param {object|null|undefined} c - `checkout` from `GET /api/projects/:name`.
 * @returns {{text: string, tone: ('ok'|'warn'|'unknown'), detail: string}|null} null when there is nothing to show.
 */
function checkoutChipModel(c) {
  if (!c || typeof c !== 'object') return null;
  const detail = Array.isArray(c.summary) && c.summary.length ? c.summary.join(' ') : 'No detail from this server.';
  const short = (sha) => (sha ? String(sha).slice(0, 7) : '?');
  const v = c.vsUpstream || {};
  if (c.state === 'no-git') return { text: (c.upstream && c.upstream.via === 'group') ? 'related repo' : 'no git', tone: 'unknown', detail };
  if (c.state === 'pending') return { text: 'checkout: checking…', tone: 'unknown', detail };
  if (c.state !== 'measured') return { text: 'checkout unknown', tone: 'unknown', detail };
  const where = c.detached ? `detached${c.tag ? ` ${c.tag}` : ''} @${short(c.headSha)}` : `${c.branch || '?'} @${short(c.headSha)}`;
  const rel = {
    equal: ['level', 'ok'],
    ahead: [`${v.ahead} ahead`, 'warn'],
    behind: [`${v.behind} behind`, 'warn'],
    diverged: [`${v.ahead}↑ ${v.behind}↓`, 'warn'],
    'behind-unknown': ['behind ?', 'warn'],
    'not-compared': ['related repo', 'unknown']
  }[v.relation] || ['upstream ?', 'unknown'];
  let tone = rel[1];
  const unread = c.dirtyTracked === null || c.dirtyTracked === undefined || c.untracked === null || c.untracked === undefined;
  const dirty = !unread && (c.dirtyTracked > 0 || c.untracked > 0);
  if (unread) tone = 'unknown';
  else if (tone === 'ok' && dirty) tone = 'warn';
  if (tone === 'ok' && (c.detached ? !c.tag : c.onDefaultBranch === false)) tone = 'warn';
  let tree = '';
  if (unread) tree = ' · ?';
  else if (dirty) tree = ` · ${c.dirtyTracked ? `${c.dirtyTracked}±` : ''}${c.dirtyTracked && c.untracked ? ' ' : ''}${c.untracked ? `${c.untracked}?` : ''}`;
  return { text: `${where} · ${rel[0]}${tree}`, tone, detail };
}

/**
 * Show the checkout chip, or hide it when the row carries no checkout.
 * @param {object|null|undefined} checkout
 */
function renderCheckoutChip(checkout) {
  const chip = document.getElementById('bannerCheckout');
  const text = document.getElementById('bannerCheckoutText');
  if (!chip || !text) return;
  const m = checkoutChipModel(checkout);
  if (!m) {
    chip.hidden = true;
    return;
  }
  text.textContent = m.text;
  chip.setAttribute('data-tone', m.tone);
  chip.setAttribute('data-pill-detail', m.detail);
  chip.setAttribute('aria-label', `Checkout: ${m.detail}`);
  chip.hidden = false;
}

/**
 * Re-read the project row for its checkout, on the cache's cadence. Called
 * from the status poll, so it adds no timer of its own.
 * @returns {Promise<void>}
 */
async function refreshCheckoutIfDue() {
  if (Date.now() - _lastCheckoutAt < CHECKOUT_REFRESH_MS) return;
  _lastCheckoutAt = Date.now();
  const data = await api(`/api/projects/${encodeURIComponent(projectName)}`);
  if (!data) return;
  if (sessionState.project) sessionState.project.checkout = data.checkout;
  renderCheckoutChip(data.checkout);
}

/**
 * Load update status and hand it to the beacon, which decides what an
 * available update looks like — here and on the dashboard, from one module.
 *
 * Every answer is passed on, including the non-answers: a failed request and a
 * server that has not run its first check yet are both "no answer", not "no
 * update", and the beacon is the one place that knows the difference (#716).
 *
 * @returns {Promise<void>}
 */
async function loadUpdateStatus() {
  // Stamped BEFORE the await, so two ticks cannot both pass the due check and
  // fire overlapping reads. Corrected below once the answer's quality is known.
  _lastUpdateCheckAt = Date.now();
  _updateIntervalMs = UPDATE_CHECK_INTERVAL_MS;

  // A re-measurement, not a cache read. This page used to read the server's
  // cached answer only, which made the server's periodic check the sole floor on
  // freshness — so an operator sitting in a session could be told about a
  // release most of an interval after it existed, while this poll ran the whole
  // time and reported a remembered answer. The dashboard already asks for a real
  // measurement on load and on refocus; a session is where operators actually
  // live, so it is the surface that most needed to ask.
  //
  // It cannot become a `git ls-remote` loop, and that is a property of the
  // server rather than a promise made here: `refreshIfStale` serves a cache
  // younger than `AUTO_REFRESH_MIN_AGE_MS` without measuring, and single-flights
  // the rest, so the ceiling is one measurement per floor per SERVER — not per
  // session, however many are open. A hidden tab stops polling entirely.
  let data = await apiMutate('/api/update/check', 'POST', { manual: false });

  // A server older than these assets does not have this route. That window is
  // not hypothetical: this repo IS the live install, so a merge or a self-update
  // puts new client files on disk while the running process keeps serving the
  // old routes until it restarts. Without this fallback the page would read the
  // 404 as a failed check and hold a stale beacon until that restart — a false
  // alarm from the very feature built to stop misreporting update state.
  if (!data && api.lastErrorCode === 'NOT_FOUND') {
    data = await api('/api/update-status');
  }

  // A NON-ANSWER MUST NOT CONSUME THE FULL INTERVAL. The state this is FOR is
  // the OUTAGE — the seconds a restart is not listening, where the request fails
  // outright and the page has no answer at all. That is what a lingering session
  // meets when an update is applied from another surface, and it is what used to
  // cost five minutes.
  //
  // Note what this is NOT for, because the obvious guess is wrong: a restarted
  // server that IS listening does not return "never measured" to this path.
  // `refreshIfStale` treats a cache with no `checkedAt` as always stale, so the
  // POST measures on the spot and answers properly. "Never measured" now reaches
  // the client only through the NOT_FOUND fallback below, against a server old
  // enough to lack this route. (Verified end-to-end by
  // `scripts/verify-update-beacon-restart.js`, which is where this correction
  // came from — the first version of this comment claimed the restart itself
  // produced the non-answer.)
  //
  // One of them does not: a `checkOk: false` from an origin that is simply
  // unreachable can persist for hours, and this retries it every 30s for as long
  // as the page is open. That is accepted rather than overlooked. The cost is a
  // localhost request, not origin traffic — `refreshIfStale` serves the cached
  // failure without re-measuring until the refresh floor expires — so what the
  // retry actually buys there is noticing the moment the network returns. The
  // server-side logging does NOT scale as gracefully; that is #956.
  //
  // Holding the full interval there is what let a session keep offering an
  // update that had ALREADY been applied from another surface: the restart
  // answered "unknown", the beacon correctly refused to act on it, and nothing
  // asked again until the interval expired. Retrying instead is what makes the
  // offer disappear on its own rather than on a manual refresh.
  if (!window.tcIsUpdateAnswer(data)) _updateIntervalMs = UPDATE_RETRY_INTERVAL_MS;

  updateBeacon.render(data);
  noteServerVersion(data && data.currentVersion);
}

// The version the server had when this page first asked, which is the version
// of the code the page runs (#4242).
let _pageVersion = null;

/**
 * Show a Reload banner while the server runs another version than the one this
 * page was loaded with (#4242), the same as the dashboard's. The page never
 * reloads by itself: something may be typed in it. The element is made on first
 * use, beside the page's other banners.
 * @param {string|null|undefined} version - What the server answers now.
 * @returns {void}
 */
function noteServerVersion(version) {
  if (typeof version !== 'string' || !version) return;
  if (!_pageVersion) _pageVersion = version;
  let el = document.getElementById('reloadPageBanner');
  if (version === _pageVersion) {
    if (el) el.classList.add('hidden');
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'reloadPageBanner';
    el.className = 'engine-error-banner startup-pending';
    el.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.id = 'reloadPageBannerText';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-small'; // 44px high; `banner-btn` is smaller in this banner
    btn.textContent = 'Reload';
    btn.addEventListener('click', () => window.location.reload());
    el.appendChild(text);
    el.appendChild(btn);
    const anchor = document.getElementById('launchBlockerBanner');
    anchor.parentNode.insertBefore(el, anchor.nextSibling);
  }
  const words = `TangleClaw is now v${version}, but this page still runs v${_pageVersion}. Reload it to update. `;
  const textEl = document.getElementById('reloadPageBannerText');
  if (textEl.textContent !== words) textEl.textContent = words;
  el.classList.remove('hidden');
}

// How long between update checks on this page, once one has actually answered.
// Matches the dashboard's cadence — one product, one answer to "how often do we
// ask".
const UPDATE_CHECK_INTERVAL_MS = 300000;

// The cadence after a NON-answer. Short, because what it waits on is a server
// finishing a restart rather than a remote publishing a release, and those
// resolve on completely different timescales. Bounded server-side the same way
// the normal cadence is, so a page retrying through a long outage still cannot
// measure more often than the refresh floor allows.
const UPDATE_RETRY_INTERVAL_MS = 30000;

// Stamped by `loadUpdateStatus`. Zero until the first read at init, which
// happens before polling starts, so the first poll tick never re-reads.
let _lastUpdateCheckAt = 0;

// Which of the two cadences is currently in force. Set by every
// `loadUpdateStatus` from the answer it got, so the page falls back to the
// normal interval on its own as soon as one arrives — never latching into retry.
let _updateIntervalMs = UPDATE_CHECK_INTERVAL_MS;

/**
 * Whether enough time has passed to re-read update status.
 *
 * Extracted so the cadence is a thing a test can drive directly, rather than
 * something inferred from a timer that fires every five seconds.
 *
 * The interval is a parameter rather than read from module state, because the
 * page runs two of them — the normal cadence and the post-non-answer retry —
 * and a predicate that reached for "the" interval itself would silently pick
 * one. Explicit here means a caller cannot forget which one is in force.
 *
 * @param {number} lastAt - When the last read happened (ms epoch).
 * @param {number} now - Now (ms epoch).
 * @param {number} intervalMs - The cadence currently in force.
 * @returns {boolean}
 */
function updateCheckDue(lastAt, now, intervalMs) {
  return now - lastAt >= intervalMs;
}

/**
 * One poll tick: session status always, update status occasionally.
 *
 * The update read rides the existing status chain rather than starting a
 * second timer, so it inherits both of that chain's properties — it is skipped
 * while the tab is hidden, and it cannot stack a burst of queued callbacks on
 * refocus (the reason this file uses setTimeout chains at all).
 *
 * **Why a session polls for updates at all (#931).** Before this the session
 * page read update status exactly once, at page load. Sessions here run for
 * days, so an operator sitting in one would never learn about a release that
 * landed while they were working — on the surface built precisely because
 * operators live here rather than on the dashboard. A beacon that only fires
 * for someone who happens to reload is not the beacon the issue asked for.
 *
 * @returns {Promise<void>}
 */
async function pollTick() {
  await pollStatus();
  if (updateCheckDue(_lastUpdateCheckAt, Date.now(), _updateIntervalMs)) await loadUpdateStatus();
}

/**
 * Build the update instruction prompt for the AI agent.
 *
 * The install path comes from the server (`repoRoot` on /api/update-status,
 * #183) — never hardcoded, so a renamed/relocated checkout stays correct.
 *
 * The update itself is delegated to `scripts/apply-update.js`, the CLI face of
 * the same guarded applier the beacon's "Update now" button calls.
 * This prompt used to hand the agent raw git (`git pull origin main`), which
 * bypassed every guard the button honors: it merged main into whatever branch
 * happened to be checked out, shipped unreleased commits to an operator who
 * asked for a released version, and left the install detached at a non-tag
 * commit — a state the applier then refuses, so one prompt-driven update
 * disabled the button for good (#730). One operation, one set of rules,
 * whichever surface starts it.
 *
 * A refused guard is a stop, not an obstacle: the agent reports it and leaves
 * the tree alone. Working around a refusal (stashing, switching branches) is
 * how the guard's whole purpose gets defeated, so the prompt says so outright.
 *
 * @param {object} data - Update status data
 * @returns {string}
 */
function buildUpdatePrompt(data) {
  const repoRoot = data.repoRoot || 'the TangleClaw install directory (ask the operator for the path)';
  return [
    `TangleClaw update available: running v${data.currentVersion}; v${data.latestVersion} or newer is published.`,
    'The updater resolves the newest release itself and names what it checked out (#994) —',
    'report THAT version, not the one above.',
    'Please update TangleClaw by running these steps:',
    `1. cd ${repoRoot}`,
    '2. Apply the update through the guarded updater: node scripts/apply-update.js',
    '   Do NOT use git directly for this — no pull, no checkout, no stash, no branch',
    '   switch. The script fetches and checks out the release tag itself.',
    '3. If it exits non-zero it refused or failed; the JSON it printed carries a',
    '   `code` (dirty-tree, reconcile-required, wrong-ref, rebase-conflict, no-update,',
    '   no-tag, no-git, git-error, recovery-failed, update-running) and an `error`.',
    '   Report that to the operator and STOP. Do not try to satisfy the guard by',
    '   changing the working tree — the guard is protecting uncommitted work or a',
    '   branch that is not meant to be updated.',
    '   A dirty-tree refusal also carries `dirty`: `realWork` paths block the update',
    '   and are the operator\'s to resolve — relay the list, touch nothing. If',
    '   `realWork` is empty, every `discardable` entry is a shared file whose whole',
    '   change from the committed copy TangleClaw proved is its own (its delimited',
    '   section of CLAUDE.md, or its retired hooks in .claude/settings.json).',
    '   Then the operator MAY approve discarding them; only then re-run with',
    '   `node scripts/apply-update.js --discard-tc-files`. Never pass that flag',
    '   without their explicit approval.',
    '   A reconcile-required refusal carries `reconcile`: for each file, a `reason`',
    '   and an `action` written for the operator. Relay each action word for word',
    '   and touch nothing; there is no flag that overrides it.',
    '   A dirty-tree refusal may also list `carried`: operator-edited files that were',
    '   detected and will be kept and merged. They are not in the way; say so.',
    '   An update-running refusal means another update is being applied: wait for it,',
    '   then look at the version before you do anything else.',
    '   A rebase-conflict refusal means the checkout was on a local branch whose commits',
    '   the updater tried to replay onto the release tag; it carries `conflicts`, the',
    '   paths that could not be merged automatically. The branch was left exactly as it',
    '   was (the rebase was aborted) — relay the conflicted paths and do not attempt to',
    '   resolve them yourself.',
    '   A recovery-failed result means a step failed and the checkout could not be',
    '   verified as put back. Manual recovery is required: relay `error` and',
    '   `recovery` (`failedStep`, `observed`, any `backup` copy) as they are, claim',
    '   nothing about what survived beyond `observed`, and do not restart.',
    '   On success, the JSON also carries `carried`: each operator-edited file',
    '   whose edits were merged into the new release, with the `backup` path of',
    '   the copy kept from before the update. Tell the operator both.',
    '   It also carries `provisioning`: if `assetsChanged` lists',
    '   files under deploy/, tell the operator those need manual deploy steps after',
    '   the restart — the updater never rewrites launchd services itself. If',
    '   `manifestChanged` is true, this release introduced npm dependencies, which',
    '   TangleClaw does not auto-install — tell the operator, and do not run npm',
    '   yourself unless they say to.',
    '4. Review CHANGELOG.md for breaking changes',
    '5. Run the test suite: node --test test/*.test.js',
    '6. If tests pass, restart TangleClaw: launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server',
    '   The restart briefly drops the dashboard and API for anyone connected; the',
    '   browser reconnects on its own, and terminal sessions are unaffected.',
    'If the updater refuses or tests fail, report it before restarting. Note that once',
    'step 2 succeeds the checkout is already on the new release, so until the restart',
    'happens the server is still running the previous version — say so plainly rather',
    'than reporting the update as either done or not started.'
  ].join('\n');
}

/**
 * Inject update instructions into the active session via command injection.
 * @param {object} data - Update status data
 */
async function injectUpdatePrompt(data) {
  if (!canSendSessionCommand()) return;
  const prompt = buildUpdatePrompt(data);
  const result = await apiMutate(
    `/api/sessions/${encodeURIComponent(projectName)}/command`,
    'POST',
    { command: prompt }
  );
  const toast = document.getElementById('toast');
  if (result && result.ok) {
    toast.textContent = 'Update instructions sent to AI agent';
    toast.className = 'toast toast-ok visible';
  } else {
    toast.textContent = window.tcApiFailureText(api, 'Could not inject the prompt.');
    toast.className = 'toast toast-warn visible';
  }
  setTimeout(() => { toast.classList.remove('visible'); }, 5000);
}

/**
 * Load global config.
 */
async function loadConfig() {
  const data = await api('/api/config');
  if (data) {
    sessionState.config = data;
    applyTheme();
  }
}

/**
 * Apply the current theme to the document and the terminal iframe.
 */
function applyTheme() {
  const theme = (sessionState.config && sessionState.config.theme) || 'dark';
  if (theme === 'dark') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }
  applyTerminalTheme(theme);
}

/**
 * Push a colour theme into the xterm.js instances inside the ttyd iframes —
 * the session terminal and, once attached, the Master drawer. The palette
 * itself lives in the shared api-helper.js (TC_XTERM_THEMES, UI-4C7R).
 * Safe to call at any time — silently no-ops for frames that are not ready.
 * @param {string} theme - Theme key ('dark', 'light', 'high-contrast')
 */
function applyTerminalTheme(theme) {
  for (const id of ['terminalFrame', 'masterDrawerFrame']) {
    const frame = document.getElementById(id);
    if (!frame) continue;
    try {
      const win = frame.contentWindow;
      const term = win && (win.term || win.terminal);
      window.tcApplyTerminalTheme(term, theme);
    } catch (_) { /* cross-origin or not loaded yet — ignore */ }
  }
}

/**
 * Load engine list for settings dropdown.
 */
async function loadEngines() {
  const data = await api('/api/engines');
  if (data) sessionState.engines = data.engines || [];
}

/**
 * Load shared documents available to this project and render in settings.
 */
async function loadSharedDocs() {
  const project = sessionState.project;
  if (!project || !project.groups || project.groups.length === 0) {
    const el = document.getElementById('sharedDocsList');
    el.innerHTML = '<div class="settings-info">No groups</div>';
    document.getElementById('sharedDocsGroup').style.display = 'none';
    return;
  }

  document.getElementById('sharedDocsGroup').style.display = '';

  // Fetch docs for each group
  const allDocs = [];
  const seenPaths = new Set();
  for (const g of project.groups) {
    const data = await api(`/api/shared-docs?groupId=${g.id}`);
    if (data && data.docs) {
      for (const doc of data.docs) {
        if (!seenPaths.has(doc.filePath)) {
          seenPaths.add(doc.filePath);
          doc._groupName = g.name;
          allDocs.push(doc);
        }
      }
    }
  }

  renderSharedDocs(allDocs);
}

/**
 * Render shared documents list in session settings.
 * @param {object[]} docs
 */
function renderSharedDocs(docs) {
  const el = document.getElementById('sharedDocsList');
  if (docs.length === 0) {
    el.innerHTML = '<div class="settings-info">No shared documents</div>';
    return;
  }

  el.innerHTML = docs.map(doc => {
    const lockHtml = doc.lock
      ? `<span class="shared-doc-lock locked" title="Locked by ${esc(doc.lock.lockedByProject)}">&#128274; ${esc(doc.lock.lockedByProject)}</span>`
      : `<span class="shared-doc-lock">&#128275; unlocked</span>`;
    const injectBadge = doc.injectIntoConfig
      ? `<span class="shared-doc-badge inject">${esc(doc.injectMode)}</span>`
      : `<span class="shared-doc-badge">disabled</span>`;
    return `<div class="shared-doc-item">
      <div class="shared-doc-header">
        <span class="shared-doc-name">${esc(doc.name)}</span>
        ${injectBadge}
      </div>
      <div class="shared-doc-meta">
        <span class="shared-doc-group">${esc(doc._groupName || '')}</span>
        ${lockHtml}
      </div>
      <div class="shared-doc-path">${esc(doc.filePath)}</div>
    </div>`;
  }).join('');
}

/**
 * Fetch model status and update the engine badge in the banner.
 * @param {string} [engineId] - Engine ID to look up status for
 */
async function loadModelStatus(engineId) {
  const id = engineId || (sessionState.project && sessionState.project.engine && sessionState.project.engine.id);
  if (!id) return;

  const data = await api('/api/models/status');
  if (!data || !data.status) return;

  const status = data.status[id];
  if (!status) return;

  const engineEl = document.getElementById('bannerEngine');

  // Remove existing status dot if present
  const existingDot = engineEl.querySelector('.engine-status-dot');
  if (existingDot) existingDot.remove();

  // Remove existing pill status classes
  engineEl.className = engineEl.className.replace(/\bengine-pill-\S+/g, '').trim();

  // Create status dot
  const dot = document.createElement('span');
  dot.className = `engine-status-dot engine-status-${status.status}`;
  engineEl.prepend(dot);

  // Apply pill-level styling for non-operational states
  if (status.status !== 'operational') {
    engineEl.classList.add(`engine-pill-${status.status}`);
  }

  // The status text is the pill's CLICK detail, not its hover (#104): hover
  // answers "what is this pill" (`data-tooltip="AI engine"`), the click
  // answers "what does it say right now". The colour state above is a third,
  // independent channel and is untouched by either.
  if (status.error) {
    setPillDetail(engineEl, `Status unknown: ${status.error}`);
  } else if (status.message) {
    setPillDetail(engineEl, status.message.replace(/_/g, ' '));
  } else {
    setPillDetail(engineEl, (status.status || 'unknown').replace(/_/g, ' '));
  }
}

/**
 * Append a current-vs-next-launch model/effort note to the engine pill's
 * detail (#2188's "current vs next" condition), when the running session's
 * launch parameters differ from what the project's settings will use on its
 * NEXT launch. Saving a model/effort selection never implies the running
 * session changed — this is the one place that says so on the banner
 * itself, rather than leaving the operator to infer it from a settings
 * value that silently stopped matching what is actually running.
 *
 * Must run AFTER `loadModelStatus` resolves (see its own call site): that
 * function sets the pill's whole detail from engine health, and this
 * APPENDS to whatever it left, so neither channel silently erases the
 * other's text depending on which network call happens to finish last.
 *
 * @param {object} project - The project payload `loadProject` just fetched.
 */
function renderModelEffortDivergence(project) {
  const engineEl = document.getElementById('bannerEngine');
  if (!engineEl || !project) return;
  const session = project.session;
  // Nothing running to diverge from — the next-launch value is simply what
  // the next launch will use, with no "current" to compare it against.
  if (!session || !session.active) return;
  const describe = (value) => value || '(engine default)';
  const parts = [];
  // (PRR-A R2) "launched with", never "running" or "verified": `launchedModel`/
  // `launchedEffort` are what this session was REQUESTED with at launch
  // (`profileReconciler.getDesiredProfile`), not a live-confirmed fact —
  // model gets an actual post-launch verification pass (`_verifyModelAfterLaunch`),
  // but effort never does (no adapter observes it at all), so neither word
  // claims more certainty than the data backs.
  const nextModel = project.model || null;
  const runningModel = session.launchedModel || null;
  if (nextModel !== runningModel) {
    parts.push(`model launched with ${describe(runningModel)}, next launch ${describe(nextModel)}`);
  }
  const nextEffort = project.effort || null;
  const runningEffort = session.launchedEffort || null;
  if (nextEffort !== runningEffort) {
    parts.push(`effort launched with ${describe(runningEffort)} (unverified), next launch ${describe(nextEffort)}`);
  }
  if (parts.length === 0) return;
  const existing = engineEl.getAttribute('data-pill-detail') || '';
  setPillDetail(engineEl, existing ? `${existing} · ${parts.join('; ')}` : parts.join('; '));
}

// ── Visibility-Aware Polling ──
// Uses setTimeout chains instead of setInterval to prevent callback stacking
// when browser tabs are backgrounded and then refocused (which causes a burst
// of queued setInterval callbacks to fire simultaneously).

let _pageVisible = !document.hidden;

document.addEventListener('visibilitychange', () => {
  const wasVisible = _pageVisible;
  _pageVisible = !document.hidden;
  if (_pageVisible && !wasVisible) {
    // Tab regained focus — restart polling fresh (no queued bursts)
    if (pollTimer) startPolling();
  }
});

// ── Session Status Polling ──

let pollTimer = null;

/**
 * Poll session status and update UI.
 */
// ── Medusa Session-Comms Control (MED-2K9P Chunk 02; shared component since #996) ──
//
// The control itself lives in `public/api-helper.js#tcCreateMedusaControl` —
// the Master control bar mounts the very same one at `/api/master/medusa`, which
// is the #768 reuse-don't-fork rule made concrete. This page owns only what the
// component deliberately does not: the loop modal/chip/panel, which since
// #1083 is ITSELF a sibling shared component — `public/medusa-loops-ui.js#
// tcCreateMedusaLoops`, mounted on the Master bar too — reached through both
// components' hooks, plus the thin names below that outside code has always
// called.

// Forward-declared: `medusaControl`'s own hooks (below) call into
// `medusaLoops`, which is created afterwards and calls back into
// `medusaControl.render()` — safe because neither reference is read until a
// later render/mutation, by which point both are assigned (same pattern
// `tcCreateMasterControlBar` uses for its own pair of these two components).
let medusaLoops = null;
const medusaControl = window.tcCreateMedusaControl({
  doc: document,
  api,
  apiMutate,
  esc,
  apiBase: `/api/sessions/${encodeURIComponent(projectName)}/medusa`,
  ids: window.tcMedusaIds(''),
  subject: 'this session',
  // The session's own state object, so every loop function keeps reading the
  // object it has always read rather than a copy that could drift from it.
  state: sessionState.medusa,
  hooks: {
    onRender: (m) => { if (medusaLoops) medusaLoops.onControlRender(m); },
    onOpenInbox: () => {
      if (medusaLoops) { medusaLoops.closeModal(); medusaLoops.closePanel(); }
      closePermissionRequestsPanel();
    }
  }
});

medusaLoops = window.tcCreateMedusaLoops({
  doc: document,
  api,
  apiMutate,
  esc,
  apiBase: `/api/sessions/${encodeURIComponent(projectName)}/medusa`,
  ids: window.tcMedusaLoopIds(''),
  state: sessionState.medusa,
  renderControl: () => medusaControl.render(),
  toast: (msg, isError) => showBannerActionToast(msg, isError),
  flowOutbound: (label, status) => medusaControl.flowOutbound(label, status),
  hooks: {
    // Mirrors the historical inline calls in `openMedusaLoopModal`/
    // `openMedusaLoopsPanel`: close every sibling popover in the Medusa
    // control cluster first, so this modal/panel and a sibling can never
    // both be open at once. The permission-requests panel is this page's
    // own (not part of either shared component), so it stays here.
    onOpenModal: () => { closeMedusaInbox(); hideMedusaPeers(); },
    onOpenPanel: () => { closeMedusaInbox(); hideMedusaPeers(); closePermissionRequestsPanel(); }
  }
});

/**
 * Sync the banner Medusa control to `sessionState.medusa` — the name the loop
 * code calls after it mutates the state.
 * @returns {void}
 */
function renderMedusaControl() { medusaControl.render(); }

/**
 * Poll the listener status on the existing session-poll cadence (no new
 * timer, per the no-UI-timers rule).
 * @returns {Promise<void>}
 */
function pollMedusa() { return medusaControl.poll(); }

// Engine failover modal (#109) — same no-new-timer convention: `pollStatus`
// calls `engineFailoverModal.poll()` on its own cadence below.
const engineFailoverModal = window.tcCreateEngineFailoverModal({
  doc: document,
  api,
  apiMutate,
  projectName,
  getEngines: () => sessionState.engines,
  buildEngineOptions,
  toast: (msg, isError) => showBannerActionToast(msg, isError),
  // Same field the existing #killModal's openKillModal() reads — kill/
  // restart/swap all reuse the same server-side password gate (#109 PRR-B
  // finding).
  isDeleteProtected: () => !!(sessionState.config && sessionState.config.deleteProtected)
});

// Secure clipboard modal (#1032) — opened explicitly by its own banner
// button, never polled; `mount()` below wires the trigger.
const secureClipboardModal = window.tcCreateSecureClipboardModal({
  doc: document,
  api,
  projectName
});

/**
 * Poll this project's pending permission requests (#2352) on the same
 * cadence as `pollStatus` — no new timer, same convention as `pollMedusa`.
 * Renders the chip + panel from whatever it fetches, including an empty list.
 * @returns {Promise<void>}
 */
async function pollPermissionRequests() {
  const data = await api(`/api/sessions/${encodeURIComponent(projectName)}/permissions?state=pending`);
  sessionState.permissionRequests = (data && data.requests) || [];
  renderPermissionRequestsChip(sessionState.permissionRequests);
  const panel = document.getElementById('permissionRequestsPanel');
  if (panel && !panel.hidden) renderPermissionRequestsPanel(sessionState.permissionRequests);
}

/**
 * The chip: hidden with nothing pending, otherwise the pending count.
 * @param {object[]} requests
 * @returns {void}
 */
function renderPermissionRequestsChip(requests) {
  const chip = document.getElementById('permissionRequestsChip');
  if (!chip) return;
  if (!requests.length) {
    chip.hidden = true;
    const panel = document.getElementById('permissionRequestsPanel');
    if (panel) panel.hidden = true;
    return;
  }
  chip.hidden = false;
  chip.textContent = String(requests.length);
  chip.setAttribute('aria-label', `${requests.length} pending permission request${requests.length === 1 ? '' : 's'}`);
}

/**
 * The panel: one row per pending request, each with Grant/Refuse, the
 * asker's own `expectedAnswer` shown when it set one (PRR-B: the stored
 * record carries it, so the deciding Operator should see it too, not just
 * the scope/summary). All server-supplied text is escaped — a permission
 * request's `actionSummary`, `scope`/`scopeTarget` and `expectedAnswer` are
 * product text, not markup.
 * @param {object[]} requests
 * @returns {void}
 */
function renderPermissionRequestsPanel(requests) {
  const panel = document.getElementById('permissionRequestsPanel');
  if (!panel) return;
  const head = '<div class="group-popover-title medusa-panel-head"><span>Pending permission requests</span>'
    + '<button type="button" class="medusa-panel-close permission-requests-close" aria-label="Close pending permission requests">✕</button></div>';
  if (!requests.length) {
    panel.innerHTML = `${head}<div class="medusa-msg-empty">No pending permission requests.</div>`;
    return;
  }
  const rows = requests.map((r) => `
    <div class="permission-request-row" data-request-id="${esc(r.requestId)}" data-scope="${esc(r.scope)}">
      <div class="permission-request-summary">${esc(r.actionSummary)}</div>
      <div class="permission-request-detail">${esc(r.scope)} on ${esc(r.scopeTarget)}</div>
      ${r.expectedAnswer ? `<div class="permission-request-expected">Asker expects: ${esc(r.expectedAnswer)}</div>` : ''}
      <div class="permission-request-actions">
        <button type="button" class="permission-request-grant" data-decision="grant">Grant</button>
        <button type="button" class="permission-request-refuse" data-decision="refuse">Refuse</button>
      </div>
    </div>
  `).join('');
  panel.innerHTML = `${head}${rows}`;
}

/**
 * Close the pending-permissions panel. Idempotent — safe for a sibling
 * popover's open path, or the outside-click handler, to call unconditionally.
 * @returns {void}
 */
function closePermissionRequestsPanel() {
  const panel = document.getElementById('permissionRequestsPanel');
  const chip = document.getElementById('permissionRequestsChip');
  if (panel) panel.hidden = true;
  if (chip) chip.setAttribute('aria-expanded', 'false');
}

/**
 * Open/close the pending-permissions panel (the chip click). On open, closes
 * every sibling popover in the Medusa control cluster first, the same way
 * `openMedusaLoopsPanel` already does for its own siblings — so this panel
 * and a sibling can never both be open at once.
 * @returns {void}
 */
function togglePermissionRequestsPanel() {
  const panel = document.getElementById('permissionRequestsPanel');
  const chip = document.getElementById('permissionRequestsChip');
  if (!panel) return;
  if (!panel.hidden) { closePermissionRequestsPanel(); return; }
  closeMedusaInbox();
  hideMedusaPeers();
  medusaLoops.closeModal();
  medusaLoops.closePanel();
  panel.hidden = false;
  if (chip) chip.setAttribute('aria-expanded', 'true');
  renderPermissionRequestsPanel(sessionState.permissionRequests);
}

/**
 * Grant or refuse a pending permission request from the panel. On success,
 * refreshes the panel so the row's new state shows. On failure (e.g. it was
 * already decided or expired elsewhere first), surfaces `api.lastError` as a
 * toast — the same feedback every other mutate call in this file gives — so
 * a refused click is never silently indistinguishable from a slow one.
 *
 * Calls `api()` directly rather than the shared `apiMutate()`: the decide
 * route is gated by `_requireOperatorWrite` (`lib/routes/_callers.js`),
 * which on an OPEN (no-login) install additionally requires
 * `X-TC-Open-Token` — a header `apiMutate()` never attaches, since no
 * earlier write this file made ever reached an `_requireOperatorWrite`-gated
 * route. Following the same `GET /api/auth/me` + `me.openInstallToken`
 * pattern `public/ui.js`/`public/landing.js` already use at their own
 * `_requireOperatorWrite` call sites, so a login-configured install (which
 * has no such token) is unaffected — `me.openInstallToken` is simply absent
 * there, and the header is left off.
 * @param {string} requestId
 * @param {string} decision - `'grant'` or `'refuse'`
 * @param {string} expectedScope
 * @returns {Promise<void>}
 */
async function decidePermissionRequestFromUi(requestId, decision, expectedScope) {
  const me = await api('/api/auth/me');
  const headers = { 'Content-Type': 'application/json' };
  if (me && me.openInstallToken) headers['X-TC-Open-Token'] = me.openInstallToken;
  const result = await api(`/api/permissions/requests/${encodeURIComponent(requestId)}/decide`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision, expectedScope })
  });
  if (!result) {
    showBannerActionToast(`Couldn't ${decision === 'grant' ? 'grant' : 'refuse'} the permission request: ${api.lastError || 'the server rejected it'}`, true);
  }
  // Refresh either way: a failure here is often "already decided elsewhere",
  // and the re-fetch is what makes that row's real state show.
  await pollPermissionRequests();
}

/**
 * Close the inbox read panel. Safe to call when already closed.
 * @returns {void}
 */
function closeMedusaInbox() { medusaControl.closeInbox(); }

/**
 * Hide the peers hover popover.
 * @returns {void}
 */
function hideMedusaPeers() { medusaControl.hidePeers(); }

/**
 * Fire the outbound-head flow + announcement on a successful send or loop
 * invite (the loop code's send-side cue).
 * @param {string} label - Human label for the target (name or id).
 * @param {string} status - 'received' | 'queued' | 'invited'.
 * @returns {void}
 */
function flowMedusaOutbound(label, status) { medusaControl.flowOutbound(label, status); }

async function pollStatus() {
  const data = await api(`/api/sessions/${encodeURIComponent(projectName)}/status`);
  if (typeof window.tcPaintWakeBlock === 'function') {
    const host = window.tcWakeNoticeAfter(document, document.getElementById('banner'), 'sessionWakeBlock');
    const active = data && data.active && data.project === projectName && data.sessionId != null;
    window.tcPaintWakeBlock(document, host, active && data.wakeBlock, () => {
      if (sessionState.ended || reconnectTimer || reconnectExhausted
        || sessionState.terminalAttachedSessionId !== data.sessionId
        || sessionState.session?.sessionId !== data.sessionId || !data.tmuxSession) return null;
      if (sessionState.utilityRaw !== null) return sessionState.utilityRaw?.inspect() || null;
      return { frame: document.getElementById('terminalFrame'), arg: projectName };
    });
  }
  if (sessionState.utilityRaw && (!data?.active || data.wrapping || data.project !== projectName ||
      data.sessionId !== sessionState.terminalAttachedSessionId)) sessionState.utilityRaw.stop(false);
  if (!data) return;

  sessionState.session = data;

  // The checkout chip rides this poll's cadence rather than a timer of its own.
  refreshCheckoutIfDue();

  // The engine's own last API error (#261) rides the same poll — null on the
  // healthy path, which is what hides the banner again.
  renderEngineErrorBanner(data.lastEngineError);

  // An engine startup dialog nobody has answered (#2128) rides it too.
  renderLaunchBlockerBanner(data.launchBlocker);

  // The startup admission gate's own state (#1633) — the same read that
  // gates ordinary commands and the Medusa wake server-side.
  renderStartupReadinessBanner(data.startupReadiness);

  // A Codex model known to be unsupported under the detected auth mode
  // (#260) — null for every non-Codex engine and every pairing the server
  // is not confident about, which is what hides the banner again.
  renderCodexModelWarningBanner(data.codexModelWarning);

  // Handle wrapping state
  if (data.wrapping && !sessionState.wrapping) {
    showWrappingState();
  }

  // Handle wrap finished — tmux died during wrapping.
  //
  // The status poll finalizes nothing, so asking for the finalize is this page's
  // job (#910) — the same explicit POST the wrap-idle modal's "Return to
  // Projects" uses. `wrapFinished` is no longer sent by the server (#1034); the
  // branch stays until it and the finalizer retire together (#1302).
  // `wrapCompleted` is honoured alongside it because a server not yet restarted
  // onto that change still sends it; both mean the same thing here, and only who
  // finalizes differs.
  if (data.wrapCompleted && !sessionState.ended) {
    handleWrapCompleted();
    return;
  }
  if (data.wrapFinished && !sessionState.ended && !sessionState.wrapCompleting) {
    finalizeFinishedWrap(data.sessionId);
    return;
  }

  // Handle wrap finished but tmux still alive (idle during wrapping).
  // Show the wrap-idle modal — does NOT auto-finalize. User must click
  // "Return to Projects" (kills tmux), "Resume working", or click the
  // backdrop (both dismiss). The modal is sticky once shown — it does NOT
  // auto-hide on subsequent idle flip-flops, because incidental ttyd redraw
  // events (mouse hover into iframe, laptop reattach) can cause data.idle
  // to briefly flip to false. See #98.
  if (data.wrapping && data.idle && !sessionState.ended) {
    sessionState.wrapIdleCount = (sessionState.wrapIdleCount || 0) + 1;
    // 8 polls (~16s at 2s interval) — survives brief git push / Critic pauses
    if (sessionState.wrapIdleCount >= 8 && !sessionState.wrapIdleModalShown) {
      showWrapIdleModal();
    }
  } else if (data.wrapping) {
    // AI active again: only reset the pre-modal counter. Once the modal is
    // shown, it stays put until the user explicitly chooses an action.
    if (!sessionState.wrapIdleModalShown) {
      sessionState.wrapIdleCount = 0;
    }
  }

  // `data.active === false`, NOT `!data.active`. The route now answers `null`
  // when tmux would not say whether a session is running, and `handleSessionEnded`
  // is terminal: it stops polling, disables Wrap/Kill/Command, shows the ended
  // bar and starts a redirect. Treating the unknown as falsy would make the page
  // declare an end the server explicitly refused to declare — and because it
  // stops polling, it could not recover when tmux came back.
  //
  // This is the one place the "null is falsy, so consumers behave as before"
  // argument INVERTS. For `idle`, behaving as before means inertia: no chime.
  // For `active`, it means taking a definite, irreversible, operator-visible
  // action on a read that established nothing.
  if (data.active === false && !data.wrapping && !sessionState.ended) {
    // Grace period after fresh launch — tmux may not be queryable yet
    if (sessionState.launchGraceRemaining > 0) {
      sessionState.launchGraceRemaining--;
      return; // Skip this poll, try again next cycle
    }
    // #109 "stopped polling" finding: `handleSessionEnded` below calls
    // `stopPolling()`, which ends this entire poll loop — and therefore
    // `engineFailoverModal`, which rides this same cadence and had not run
    // yet this tick. For a CRASH specifically (not a deliberate kill or a
    // completed wrap, both of which belong to the generic ended flow as
    // before), give the failover modal first look: if it is now showing, or
    // the operator already chose "Continue manually" (suppressed), this
    // poll loop must keep running rather than end the page out from under
    // either one.
    if (data.lastSession && data.lastSession.status === 'crashed') {
      const failoverState = await engineFailoverModal.poll();
      if (failoverState.crashed || failoverState.suppressed) return;
    }
    handleSessionEnded(data);
  } else if (data.active && sessionState.launchGraceRemaining > 0) {
    // Session came up — clear remaining grace
    sessionState.launchGraceRemaining = 0;
  }

  // #2011: keep the terminal attached to whatever session the server says
  // is actually running, tmux or webui alike — reattachTerminalForStatus
  // picks the right setup call and UI mode for whichever this is. The
  // ttyd-buffer disconnect check is tmux-only (webui has no xterm instance
  // to read); an ended page's return is the ended-watch's job
  // (handleSessionEnded already stopped this poll above when active is
  // false). While wrapping, leave the dot alone — the wrap UI owns it, and a
  // wrap in progress is not a plausible moment for ttyd's own disconnect
  // prompt to legitimately show.
  if (terminalSetupStarted && data.active) {
    if (!sessionState.terminalAttachedSessionId
        || (data.sessionId && sessionState.terminalAttachedSessionId !== data.sessionId)) {
      reattachTerminalForStatus(data);
    } else if (data.sessionMode !== 'webui' && !sessionState.wrapping) {
      checkOrdinaryDisconnect();
    }
  }

  // Idle detection for chime — ding once per idle transition.
  //
  // `data.idle` is TRI-STATE: true, false, or null when the pane could not be
  // reached and nothing was measured (`incomplete` names it). Null must not
  // ding and must not count, which it does not — but only because null is
  // falsy, and a truthiness accident is not a decision. Stated here, and pinned
  // by a guard, because the failure it prevents is silent: a chime for a
  // session nobody could see would be the surface asserting a reading the
  // server explicitly declined to make.
  if (data.active && data.idle) {
    sessionState.idleCount++;
    if (sessionState.idleCount >= 2 && sessionState.chimeEnabled && !sessionState.chimePlayedForIdle) {
      playChime();
      sessionState.chimePlayedForIdle = true;
    }
  } else {
    sessionState.idleCount = 0;
    sessionState.chimePlayedForIdle = false;
  }

  // MED-2K9P Chunk 02 — refresh the Medusa control on the same cadence (no new
  // timer). Skipped once the session has ended.
  if (!sessionState.ended) await pollMedusa();

  // #2352 — same cadence, same reason: no new timer for one more small panel.
  if (!sessionState.ended) await pollPermissionRequests();

  // #109 — same cadence: the engine-health probe loop runs server-side on
  // its own timer, this just reads the latest classification.
  if (!sessionState.ended) await engineFailoverModal.poll();

  // The Master's access level rides the same tick (#755). This is what makes a
  // flip from one session's bar reach another's — there is exactly one Master,
  // so every open bar is looking at the same thing, and a bar showing a level
  // someone else already changed is the stale half of a global control.
  //
  // Gated on the drawer being OPEN, and that is not an optimisation: an
  // unconditional read would add a `/api/master/status` call per tick per open
  // session tab, for a control nobody can see. Closed drawers repaint on open.
  if (sessionState.masterOpen && masterBar) await masterBar.loadAccess();
}

/**
 * Start polling at the configured interval using setTimeout chains.
 * Unlike setInterval, setTimeout chains don't queue callbacks when the
 * tab is backgrounded, preventing burst storms on tab refocus.
 */
function startPolling() {
  stopPolling();
  pollTimer = true; // sentinel — actual timeout ID set below
  function scheduleNext() {
    if (!pollTimer) return;
    pollTimer = setTimeout(async () => {
      if (!pollTimer) return;
      if (!_pageVisible) return; // skip while hidden, visibilitychange will restart
      // The chain re-arms BELOW this call, so anything `pollTick` throws stops
      // this session polling for the life of the page — session status,
      // ended detection, and the update beacon all stop with
      // it, silently and with the page still looking alive. That makes this a
      // supervisor boundary rather than an error to swallow: report it and keep
      // the chain running.
      //
      // Not hypothetical since the update read began consulting a global
      // published by `update-beacon.js`: a separately-fetched asset, so a
      // mismatched pair makes that call a TypeError. Guarding only the init call
      // site missed this one, which is the site that runs every five minutes.
      try {
        await pollTick();
      } catch (err) { // prawduct:allow prawduct/broad-except -- poll supervisor: a throw here would end all polling for the page's life. Reported, then the chain re-arms.
        console.error('session poll tick failed:', err);
      }
      scheduleNext();
    }, sessionState.pollInterval);
  }
  scheduleNext();
}

/**
 * Stop status polling.
 */
function stopPolling() {
  if (pollTimer && pollTimer !== true) {
    clearTimeout(pollTimer);
  }
  pollTimer = null;
}

// ── Session Ended ──

let countdownTimer = null;

/**
 * Handle session ended state.
 * @param {object} statusData
 */
function handleSessionEnded(statusData) {
  sessionState.utilityRaw?.stop();
  sessionState.ended = true;
  stopPolling();
  cancelReconnectEpisode();
  startEndedWatch();

  // Defensively hide wrap-idle modal — if tmux died while it was showing,
  // the wrap-completed code path normally handles this, but cover the case
  // where we land here directly.
  document.getElementById('sessionWrapIdle').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('sessionWrapIdle'));
  sessionState.wrapIdleModalShown = false;

  const dot = document.getElementById('statusDot');
  dot.classList.add('ended');
  dot.classList.remove('disconnected');
  setPillDetail(document.getElementById('statusPill'), 'Session ended');

  // Disable action buttons
  document.getElementById('wrapBtn').disabled = true;
  document.getElementById('killBtn').disabled = true;
  document.getElementById('cmdBtn').disabled = true;
  document.getElementById('commandSend').disabled = true;

  // Show ended bar
  const endedBar = document.getElementById('sessionEnded');
  endedBar.classList.remove('hidden');

  // Countdown redirect — suppressed while the wrap drawer is open, so a
  // blocked-wrap report the operator is still reading is never navigated
  // away by the auto-redirect (#268). The operator dismisses the drawer
  // themselves; the ended bar then carries the manual "Back to Projects".
  //
  // Also suppressed when the bar offers Restart Session: a wrap that ended the
  // session reaches this page through here (the server kills tmux and the next
  // poll reads absence), and so does a reload of a wrapped page. Offering the
  // button and then navigating away from it would leave the operator racing
  // the countdown for the action the bar just offered — the same reason
  // handleWrapCompleted starts none.
  const countdownEl = document.getElementById('countdown');
  const H = window.tcWrapDrawerHelpers;
  const offersRelaunch = applyRelaunchEligibility(statusData);
  const allowCountdown = !offersRelaunch
    && (!H || H.shouldStartEndedCountdown({ wrapDrawerOpen: sessionState.wrapDrawerOpen }));
  if (!allowCountdown) {
    countdownEl.textContent = '';
    return;
  }
  let remaining = 10;
  countdownEl.textContent = `Returning in ${remaining}s`;
  countdownTimer = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(countdownTimer);
      window.location.href = '/';
    } else {
      countdownEl.textContent = `Returning in ${remaining}s`;
    }
  }, 1000);
}

// ── Terminal Reconnect (#2011) ──
//
// Three paths, each on its own evidence — never on "the terminal iframe is
// unreadable" (a loading frame and a cross-origin ttyd deployment look
// identical from here; treating that as a disconnect signal would
// reload-loop a perfectly healthy cross-origin install forever):
//
//   1. A NEW active session took over from the one the iframe is pointed at
//      (a restart, launched from anywhere — this page's own button already
//      navigates away on success, so this path exists for every OTHER way a
//      session gets relaunched: another tab, the dashboard, a direct API
//      call). Detected by `sessionState.terminalAttachedSessionId` not
//      matching the status poll's `sessionId` while `active` is true.
//   2. The session ended on THIS tab, and later comes back. Status polling
//      stops when a session ends (nothing else to poll for), so a separate,
//      lighter watch (`startEndedWatch`) is what notices the return.
//   3. An ORDINARY transient ttyd/WebSocket drop while the tmux session
//      never stopped being active — positive, same-origin evidence only:
//      ttyd's own "[exited]" / "Press Enter to Reconnect" prompt, read from
//      the xterm buffer it already rendered.
//
// None of these ever re-POST a launch — every recovery action is
// `setupTerminal()` re-pointing the iframe at the same stable per-project
// URL, never `/api/sessions/:project`.

/** Backoff between reconnect attempts within one disconnect episode (#2011). */
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 4000];

let reconnectAttempt = 0;
let reconnectTimer = null;
// Latched once RECONNECT_BACKOFF_MS is exhausted for the CURRENT disconnect
// episode, so a persistent drop does not silently restart an unbounded
// string of fresh 4-attempt episodes forever (INT pre-PR finding). Only
// positive health evidence or a fresh attach (cancelReconnectEpisode, via
// setupTerminal — a new session or a manual reload) clears it.
let reconnectExhausted = false;
let endedWatchTimer = null;
// Guards pollStatus's reattach check against initSession's OWN first
// setupTerminal() call: initSession awaits one pollStatus() before it ever
// calls setupTerminal() itself (it needs the status read to know webui vs.
// tmux), so without this, that very first poll would race it and attach the
// iframe twice on every normal page load.
let terminalSetupStarted = false;

/**
 * Read ttyd's OWN disconnect prompt from the xterm buffer it already
 * rendered — the exact text the issue's reproduction observed.
 *
 * Three-way, not boolean (INT pre-PR finding): an unreadable or
 * not-yet-loaded terminal is 'unknown', never 'healthy' — that case can't
 * be told apart from a healthy cross-origin deployment OR from a page that
 * just reattached and has not finished loading yet, and collapsing it into
 * "healthy" let a still-broken connection get marked healed the instant a
 * reconnect attempt's own reload left the frame briefly unreadable.
 * 'unknown' is also never 'unhealthy': cross-origin must not reload-loop.
 *
 * A blank or whitespace-only tail is 'unknown' too (PRR-A B4): a freshly
 * (re)initialized xterm buffer reads exactly like that for the brief window
 * before the pty's first prompt arrives, and that is "nothing confirmed
 * yet", not "confirmed healthy" — the same reload-in-progress risk the
 * unreadable case above exists to guard against, just one step later in the
 * same reattach.
 * @returns {'healthy'|'unhealthy'|'unknown'}
 */
function terminalDisconnectStatus() {
  const term = _sessionTerm();
  if (!term || !term.buffer || !term.buffer.active) return 'unknown';
  try {
    const buf = term.buffer.active;
    const tailLines = Math.min(buf.length, 5);
    let tail = '';
    for (let i = buf.length - tailLines; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) tail += `${line.translateToString(true)}\n`;
    }
    if (/press enter to reconnect/i.test(tail) || /\[exited\]/i.test(tail)) return 'unhealthy';
    if (tail.trim() === '') return 'unknown';
    return 'healthy';
  } catch (_) {
    return 'unknown'; // unreadable — never treated as evidence either way
  }
}

/**
 * Paint the "healthy again" status, undoing runReconnectAttempt's markers.
 *
 * The `.reconnecting` dot class is removed UNCONDITIONALLY (PRR-B finding):
 * it is defined after `.ended`/`.wrapping` in session.css, so leaving it on
 * the dot through an end/wrap transition would have it win the visual —
 * the amber breathing dot showing instead of the ended/wrapping one. Only
 * the PILL TEXT is gated on ended/wrapping, since those states paint their
 * own text immediately after and "Active" would just be overwritten anyway.
 */
function clearReconnectingStatus() {
  document.getElementById('statusDot').classList.remove('reconnecting');
  if (sessionState.ended || sessionState.wrapping) return;
  setPillDetail(document.getElementById('statusPill'), 'Active');
}

/**
 * Cancel an in-flight reconnect episode and clear its status, INCLUDING the
 * exhaustion latch. Called by `setupTerminal()` itself — any fresh attach
 * (reconnect-driven, a new session taking over, or a manual reload)
 * supersedes whatever episode was running and earns a clean slate.
 */
function cancelReconnectEpisode() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (reconnectAttempt > 0 || reconnectExhausted) {
    reconnectAttempt = 0;
    reconnectExhausted = false;
    clearReconnectingStatus();
  }
}

/**
 * Run one attempt of a reconnect episode: reattach, then — unless attempts
 * are exhausted — wait the next backoff step and check whether the
 * connection is definitively healthy before declaring victory. An 'unknown'
 * read (frame mid-reload, most likely its OWN reload from this very
 * attempt) is treated the same as 'unhealthy' — another budgeted retry —
 * never as healed: that distinction is the whole fix for the finding that
 * a reload-in-progress could get marked healthy by accident.
 */
function runReconnectAttempt() {
  // Defense in depth (PRR-A B1): handleSessionEnded/handleWrapCompleted both
  // call cancelReconnectEpisode(), so a live episode should never reach here
  // after either — this guard is what keeps it that way if a future caller
  // ever forgets to, rather than reattaching a terminal whose session the
  // page has already declared over.
  if (sessionState.ended || sessionState.wrapping) {
    reconnectTimer = null;
    return;
  }
  setPillDetail(document.getElementById('statusPill'), 'Reconnecting…');
  document.getElementById('statusDot').classList.add('reconnecting');
  setupTerminalKeepingEpisode();
  reconnectAttempt++;
  if (reconnectAttempt >= RECONNECT_BACKOFF_MS.length) {
    reconnectTimer = null;
    reconnectExhausted = true; // latched — checkOrdinaryDisconnect won't restart a fresh episode
    return;
  }
  reconnectTimer = setTimeout(() => {
    if (terminalDisconnectStatus() === 'healthy') {
      reconnectTimer = null;
      reconnectAttempt = 0;
      reconnectExhausted = false;
      clearReconnectingStatus();
    } else {
      runReconnectAttempt();
    }
  }, RECONNECT_BACKOFF_MS[reconnectAttempt - 1]);
}

/**
 * `setupTerminal()` for a reconnect attempt, without letting it cancel the
 * episode it's part of — the public entry point always cancels on attach,
 * which is right for every OTHER caller but would make an episode unable to
 * reach its own second attempt.
 *
 * Zeroing `reconnectAttempt`/`reconnectExhausted` (not just saving them) is
 * the fix for a real bug this surfaced: on the FIRST attempt `reconnectAttempt`
 * is already 0 when this runs, so `cancelReconnectEpisode`'s guard happened
 * to no-op by accident — but from the SECOND attempt on, `reconnectAttempt`
 * is already >0 at this point (it increments AFTER this call returns), so
 * that guard fired for real and repainted the pill back to "Active" mid-episode,
 * even though the saved/restored counter made the final number look right.
 * Suppressing the guard's INPUTS, not just restoring its output, is what
 * actually stops the side effect from firing at all.
 */
function setupTerminalKeepingEpisode() {
  const savedAttempt = reconnectAttempt;
  const savedTimer = reconnectTimer;
  const savedExhausted = reconnectExhausted;
  reconnectTimer = null;
  reconnectAttempt = 0;
  reconnectExhausted = false;
  setupTerminal();
  reconnectAttempt = savedAttempt;
  reconnectTimer = savedTimer;
  reconnectExhausted = savedExhausted;
}

/**
 * Start a bounded reconnect episode once ttyd's own prompt is positively
 * observed. No-op while one is already running or already exhausted —
 * `checkOrdinaryDisconnect` guards both before calling this.
 */
function beginReconnectEpisode() {
  if (reconnectTimer || reconnectExhausted) return;
  reconnectAttempt = 0;
  runReconnectAttempt();
}

/**
 * The ordinary-disconnect half of #2011, run from `pollStatus` on every tick
 * where the status poll confirms `active: true` for the SAME session the
 * terminal is already attached to (the new-session case is handled before
 * this is reached).
 *
 * Only a 'healthy' read ever resets the episode/exhaustion state — an
 * 'unknown' read (unreadable/loading) proves nothing either way and is
 * left alone, and an 'unhealthy' read after exhaustion stays latched rather
 * than restarting a fresh 4-attempt episode forever (the fix for the
 * unbounded-retries finding: the old code reset the attempt counter on
 * every non-positive read, including a still-failing one).
 */
function checkOrdinaryDisconnect() {
  if (reconnectTimer) return; // episode already running
  const status = terminalDisconnectStatus();
  if (status === 'healthy') {
    if (reconnectAttempt > 0 || reconnectExhausted) {
      reconnectAttempt = 0;
      reconnectExhausted = false;
      clearReconnectingStatus();
    }
    return;
  }
  if (status === 'unknown') return; // no evidence either way yet
  if (reconnectExhausted) return; // already gave up this episode — stay latched
  beginReconnectEpisode();
}

/**
 * Lightweight liveness watch for a page sitting on the ended state (#2011).
 * `handleSessionEnded` already stopped the full poll cycle — nothing on an
 * ended page needs wrap/idle/Medusa polling — so this is the one thing that
 * keeps watching: has a session come back for this project, launched from
 * anywhere? On a positive read it undoes the ended state and resumes normal
 * polling, the same place a fresh page load would land. Never POSTs a launch.
 */
function startEndedWatch() {
  if (endedWatchTimer) return;
  endedWatchTimer = setInterval(async () => {
    if (!sessionState.ended) { stopEndedWatch(); return; }
    const data = await api(`/api/sessions/${encodeURIComponent(projectName)}/status`);
    if (!data || data.active !== true) return;
    stopEndedWatch();
    sessionState.ended = false;
    sessionState.session = data;
    document.getElementById('statusDot').classList.remove('ended');
    setPillDetail(document.getElementById('statusPill'), 'Active');
    document.getElementById('sessionEnded').classList.add('hidden');
    document.getElementById('wrapBtn').disabled = false;
    document.getElementById('killBtn').disabled = false;
    document.getElementById('cmdBtn').disabled = false;
    document.getElementById('commandSend').disabled = false;
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    reattachTerminalForStatus(data);
    startPolling();
  }, 5000);
}

/** Stop the ended-state liveness watch. */
function stopEndedWatch() {
  if (endedWatchTimer) {
    clearInterval(endedWatchTimer);
    endedWatchTimer = null;
  }
}

// ── Restart Session (#1637) ──
// After a wrap has ended the session, the ended bar offers one click to start
// the next session of the same project. The decisions (when to offer it, what
// to send, what a refusal means) live in session-relaunch.js; this is only the
// wiring to the page's DOM and HTTP helpers.

/**
 * How long the page waits for the launch POST before treating it as an answer
 * that never arrived. `apiMutate` has no timeout of its own, so without this a
 * launch that never settles leaves the button on "Restarting…" for good. The
 * timeout does not mean nothing launched — it goes down the controller's
 * uncertain path, which reads status and never POSTs again. Generous, because a
 * launch runs the handoff preflight and waits for tmux before it answers.
 */
const RELAUNCH_TIMEOUT_MS = 60 * 1000;

let relaunchController = null;

/**
 * Show or hide Restart Session for a status read. Both ended-bar painters call
 * this, so the two ways a page reaches the bar make the same decision.
 *
 * Fails closed: a missing module or an ineligible (or absent) status leaves the
 * button hidden.
 *
 * @param {object|null|undefined} status - Body of `GET /api/sessions/:project/status`.
 * @returns {boolean} Whether the button is now offered.
 */
function applyRelaunchEligibility(status) {
  const btn = document.getElementById('relaunchBtn');
  const R = window.tcSessionRelaunch;
  const eligible = Boolean(btn && R && R.relaunchEligibility(status).eligible);
  if (btn) btn.classList.toggle('hidden', !eligible);
  return eligible;
}

/**
 * Send the launch, bounded by `RELAUNCH_TIMEOUT_MS`.
 *
 * Reads `api.lastErrorCode` in the same continuation that receives the
 * `apiMutate` result, since that side channel is shared by every call on the
 * page. An answer that lands after the timeout is ignored: by then the
 * controller has already moved on to reconcile by reading status.
 *
 * @param {object} body - The launch request body.
 * @returns {Promise<{ok: boolean, data?: object, code?: (string|null), error?: (string|null)}>}
 */
function sendRelaunch(body) {
  const R = window.tcSessionRelaunch;
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, code: null, error: 'The launch did not answer in time.' });
    }, RELAUNCH_TIMEOUT_MS);
    apiMutate(`/api/sessions/${encodeURIComponent(projectName)}`, 'POST', body).then((data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(R.launchResultFromApi(data, api));
    }, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: null, error: null });
    });
  });
}

/**
 * Read session status for a relaunch decision.
 *
 * @returns {Promise<(object|null)>} The status body, or null when the read failed.
 */
function readRelaunchStatus() {
  return api(`/api/sessions/${encodeURIComponent(projectName)}/status`);
}

/**
 * Paint a relaunch view onto the ended bar.
 *
 * @param {{label: string, disabled: boolean, message: string, tone: (string|null), pointToLanding: boolean}} view
 */
function renderRelaunch(view) {
  const btn = document.getElementById('relaunchBtn');
  const statusEl = document.getElementById('relaunchStatus');
  btn.textContent = view.label;
  btn.disabled = view.disabled;
  statusEl.textContent = view.message || '';
  if (view.tone) statusEl.dataset.tone = view.tone;
  else delete statusEl.dataset.tone;
  // The button the operator just pressed is now disabled and keeps no focus, so
  // move it to where the message says to go.
  if (view.pointToLanding) {
    const back = document.getElementById('endedBackLink');
    if (back && back.focus) back.focus();
  }
}

/**
 * Handle a press of Restart Session. The controller is built on first use and
 * reused, since its latch is what keeps a double click to one launch.
 *
 * @returns {Promise<string>} The controller's resulting phase.
 */
function onRelaunchClick() {
  if (!relaunchController) {
    relaunchController = window.tcSessionRelaunch.createRelaunchController({
      project: projectName,
      launch: sendRelaunch,
      readStatus: readRelaunchStatus,
      navigate: (url) => { window.location.href = url; },
      render: renderRelaunch
    });
  }
  return relaunchController.activate();
}

// ── Project Master Drawer (chunk G slice 3, #331) ──
// The global assistant, reachable without leaving the session. What it may
// write is the operator-set access level on its control bar, not a fixed
// read-only rule (#755).
// Same ensure-then-attach contract as the landing pane (ui.js): opening the
// drawer POSTs /api/master/ensure (idempotent) and only attaches the ttyd
// iframe once ensure succeeds, because ttyd attaches to EXISTING sessions
// only.
//
// Status repaints on open and on ensure; the access controls ALSO ride the
// page's existing `pollTick` while the drawer is open, which is how a flip made
// from one session's bar reaches another's. No new timer — the same "same
// cadence" arrangement Medusa already uses. This line used to read "No polling
// (no-UI-timers rule)" as though the norm forbade one; it does not. #98/#268
// governs timer-driven LIFECYCLE (auto-dismiss, revert, redirect, blind
// reload), and `reconnect-policy.js` records a poll as explicitly inside the
// norm. Left uncorrected it would keep being read as a constraint on exactly
// the mechanism this feature needs.

/**
 * Paint the Master drawer status dot and text.
 * @param {string} status - 'live' | 'pending' | 'down' | '' (unknown/neutral)
 * @param {string} [text] - Status line shown in the drawer's status row
 * @param {boolean} [showRetry] - Reveal the drawer's Retry button
 */
function setMasterDrawerStatus(status, text, showRetry) {
  // Delegates to the shared control bar rather than reaching for ids. The bar
  // owns this row on both surfaces now, so painting it from here by hand would
  // be the second implementation #768 exists to remove.
  if (masterBar) masterBar.setStatus(status, text, showRetry);
}

/**
 * Open the Master drawer and run the ensure-then-attach flow.
 */
function openMasterDrawer() {
  if (sessionState.advisorOpen) closeAdvisorDrawer();
  sessionState.utilityRaw?.stop(false);
  sessionState.masterOpen = true;
  document.getElementById('masterDrawer').inert = false;
  document.getElementById('masterBackdrop').classList.add('open');
  document.getElementById('masterDrawer').classList.add('open');
  document.getElementById('masterBtn').setAttribute('aria-expanded', 'true');
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('masterDrawer'));
  ensureMasterDrawerAttached();
}

/**
 * Close the Master drawer. The master session persists (launch on first
 * open, then persist) — closing only hides the surface.
 */
function closeMasterDrawer() {
  sessionState.masterOpen = false;
  sessionState.masterAttempt = null;
  sessionState.masterEnsuring = false;
  sessionState.masterRaw?.stop();
  document.getElementById('masterDrawer').inert = true;
  document.getElementById('masterBackdrop').classList.remove('open');
  document.getElementById('masterDrawer').classList.remove('open');
  document.getElementById('masterBtn').setAttribute('aria-expanded', 'false');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('masterDrawer'));
}

/**
 * Ensure the master session exists, then attach the terminal iframe.
 * Re-entrant-guarded; safe to re-run on every drawer open — ensure is an
 * idempotent server-side no-op when the session is already live (it still
 * refreshes the master's CLAUDE.md identity), and the iframe attaches once.
 */
async function ensureMasterDrawerAttached() {
  if (sessionState.masterEnsuring) return;
  sessionState.masterEnsuring = true;
  const attempt = sessionState.masterAttempt = {};
  const generation = sessionState.masterRaw?.generation;
  setMasterDrawerStatus('pending', 'Starting the Admin-PM session…');
  const result = await api('/api/master/ensure', { method: 'POST' });
  if (sessionState.masterAttempt !== attempt) return;
  sessionState.masterEnsuring = false;
  if (!result) {
    // Same rule as the dashboard's panel, and it has to be the same rule: two
    // surfaces answering the same question differently is the drift #931 spent
    // a release removing. A refusal because tmux never answered is an UNKNOWN —
    // the ensure declined to run rather than start a second master over one it
    // could not see — so it must not be painted as a definite down.
    const unknown = api.lastErrorCode === 'MASTER_LIVENESS_UNKNOWN';
    setMasterDrawerStatus(unknown ? '' : 'down',
      api.lastError || 'Failed to start the Admin-PM session', true);
    return;
  }
  setMasterDrawerStatus('live', result.created ? 'Admin-PM session started' : 'Admin-PM session live');
  // Same source as the dashboard's: the Master's own engine, from its own
  // response. Not awaited — the pill is supplementary, and a slow model-status
  // call must not hold up attaching the terminal.
  if (masterBar) masterBar.loadModel(result.engine || null);
  // A full status read, not `result`: the ensure response carries the level and
  // the enforcement tier but not the guard readback, and that readback is what
  // says whether the level is actually in force.
  if (masterBar) masterBar.loadAccess();
  if (generation === sessionState.masterRaw?.generation) attachMasterDrawerFrame()?.view();
}

/**
 * Point the drawer iframe at the ttyd attach URL (once per page load). The
 * shared readiness-retry pipeline (api-helper.js tcWireTerminalFrame) pushes
 * the operator theme + the ⌥+drag local-selection override (#431) + the
 * mobile touch-scroll shim (#443) + plain-drag/long-press copy (#445) into
 * its xterm instance — the same enhancements every terminal surface gets.
 */
function attachMasterDrawerFrame() {
  const frame = document.getElementById('masterDrawerFrame');
  if (frame._adminRaw) return frame._adminRaw;
  const theme = () => (sessionState.config && sessionState.config.theme) || 'dark';
  window.tcWireTerminalFrame(window, frame, theme);
  sessionState.masterRaw = window.tcAdminRaw?.('masterDrawerFrame', {
    theme, target: () => ({ seat: 'master' }),
    current: () => sessionState.masterOpen && !sessionState.masterEnsuring
  });
  return sessionState.masterRaw;
}

// ── Advisor (Morpheus) Drawer (#2819) ──
// Mirrors the Master drawer one section up, trimmed to what the Advisor
// actually has: no access level, so no `loadAccess` call anywhere below.

/**
 * Paint the Advisor drawer's status line via the bar.
 * @param {string} status - 'live' | 'pending' | 'down' | '' (unknown/neutral)
 * @param {string} [text] - Status line
 */
function setAdvisorDrawerStatus(status, text) {
  if (advisorBar) advisorBar.setStatus(status, text);
}

/**
 * Open the Advisor drawer and run the ensure-then-attach flow.
 */
function openAdvisorDrawer() {
  if (sessionState.masterOpen) closeMasterDrawer();
  sessionState.utilityRaw?.stop(false);
  sessionState.advisorOpen = true;
  document.getElementById('advisorDrawer').inert = false;
  document.getElementById('advisorBackdrop').classList.add('open');
  document.getElementById('advisorDrawer').classList.add('open');
  document.getElementById('advisorBtn').setAttribute('aria-expanded', 'true');
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('advisorDrawer'));
  ensureAdvisorDrawerAttached();
}

/**
 * Close the Advisor drawer. The Advisor session persists — closing only
 * hides the surface.
 */
function closeAdvisorDrawer() {
  sessionState.advisorOpen = false;
  sessionState.advisorAttempt = null;
  sessionState.advisorEnsuring = false;
  sessionState.advisorRaw?.stop();
  document.getElementById('advisorDrawer').inert = true;
  document.getElementById('advisorBackdrop').classList.remove('open');
  document.getElementById('advisorDrawer').classList.remove('open');
  document.getElementById('advisorBtn').setAttribute('aria-expanded', 'false');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('advisorDrawer'));
}

// ── Modal keyboard accessibility (#3677) ──
//
// A generic Tab/Shift+Tab trap, Escape-to-close and focus-restore for this
// page's `role="dialog"`/`aria-modal="true"` dialogs, following the pattern
// #3674 built for #wrapModal. #wrapModal keeps its own bespoke
// implementation (wrapModalFocusables/onWrapModalKeydown) rather than being
// converted onto this one: its in-flight guard (wrapStartInFlight) and
// stranded-wraps confirm are specific enough to it that sharing this
// generic version would be a second implementation, not a simplification.
// #engineFailoverModal (public/engine-failover-modal.js) and
// #secureClipboardModal (public/secure-clipboard-ui.js) and #medusaLoopModal
// (public/medusa-loops-ui.js) are each owned by a different file than this
// car's file scope grants — left to a follow-up car.

/**
 * The focusable controls inside `modalEl`, in DOM order: enabled and
 * actually rendered (a hidden group has no client rects) — same shape as
 * `wrapModalFocusables`.
 * @param {HTMLElement} modalEl
 * @returns {HTMLElement[]}
 */
function tcModalFocusables(modalEl) {
  const selector = 'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])';
  return Array.from(modalEl.querySelectorAll(selector))
    .filter((el) => !el.disabled && el.getClientRects().length > 0);
}

/**
 * The real `role="dialog"` element for a modal wrapper — either the
 * wrapper itself (the `<aside>` drawers, where `role="dialog"` sits on the
 * element this page toggles `.open` on) or a `.modal-content` descendant
 * (the `.modal-backdrop` dialogs, where the backdrop itself is not the
 * dialog).
 * @param {HTMLElement} modalEl
 * @returns {HTMLElement|null}
 */
function tcModalDialogEl(modalEl) {
  if (!modalEl) return null;
  if (typeof modalEl.matches === 'function' && modalEl.matches('[role="dialog"]')) return modalEl;
  return typeof modalEl.querySelector === 'function' ? modalEl.querySelector('[role="dialog"]') : null;
}

/**
 * Move focus onto a just-opened dialog (#3677): remember what had focus so
 * `tcCloseModalDialog` can give it back, name the dialog from its own
 * visible heading (never leaving focus on an unlabelled box — the
 * `aria-label` session.html already sets stays the fallback), and focus
 * the dialog itself rather than a control inside it, so a stray Enter
 * cannot activate anything. A caller that itself focuses a specific
 * control right after this (e.g. `openPasteCatcher`'s own `ta.focus()`)
 * still ends up there — this only decides what happens with no such
 * follow-up.
 * @param {HTMLElement} modalEl
 */
function tcOpenModalDialog(modalEl) {
  const dialogEl = tcModalDialogEl(modalEl);
  if (!modalEl || !dialogEl) return;
  modalEl.tcReturnFocus = document.activeElement || null;
  const titleEl = typeof dialogEl.querySelector === 'function'
    ? dialogEl.querySelector('.modal-title, .peek-title, .master-drawer-title') : null;
  if (titleEl) {
    if (!titleEl.id) titleEl.id = `${modalEl.id || 'tcModal'}Title`;
    dialogEl.setAttribute('aria-labelledby', titleEl.id);
  }
  if (!dialogEl.hasAttribute('tabindex')) dialogEl.setAttribute('tabindex', '-1');
  if (typeof dialogEl.focus === 'function') dialogEl.focus();
}

/**
 * Give focus back to whatever opened the dialog (#3677), once it is
 * actually gone from the page's flow (inert/hidden) — mirrors
 * `closeWrapModal`'s own restore.
 * @param {HTMLElement} modalEl
 */
function tcCloseModalDialog(modalEl) {
  if (!modalEl) return;
  const back = modalEl.tcReturnFocus;
  modalEl.tcReturnFocus = null;
  if (back && back.isConnected !== false && typeof back.focus === 'function') back.focus();
}

/**
 * Every generically-trapped dialog, besides `#wrapModal` (its own bespoke
 * implementation, see the section comment above). `close: null` would mean
 * Escape must never close it — `#wrapModal`'s sibling exception,
 * `#engineFailoverModal` ("Deliberately NOT wired to backdrop click or
 * Escape... only an explicit button choice closes it"), would be one if it
 * were in this list, but it is out of this car's file scope.
 * @type {Array<{id: string, close: (Function|null)}>}
 */
const TC_MODAL_DIALOGS = [
  { id: 'sessionWrapIdle', close: resumeFromWrapIdle },
  { id: 'peekDrawer', close: closePeek },
  { id: 'masterDrawer', close: closeMasterDrawer },
  { id: 'advisorDrawer', close: closeAdvisorDrawer },
  { id: 'settingsModal', close: closeSettings },
  { id: 'pasteCatcher', close: closePasteCatcher },
  { id: 'uploadModal', close: closeUploadModal },
  { id: 'killModal', close: closeKillModal }
];

/**
 * Tab/Shift+Tab trap and Escape-to-close for whichever `TC_MODAL_DIALOGS`
 * entry currently holds focus (#3677). Scoped to `modalEl.contains(document.
 * activeElement)`, not merely `.open`, so if two of these were ever open at
 * once a keypress is handled by the one the operator is actually inside,
 * never a different, merely-earlier-in-the-list one.
 * @param {KeyboardEvent} e
 */
function onModalDialogKeydown(e) {
  if (e.key !== 'Escape' && e.key !== 'Tab') return;
  for (const { id, close } of TC_MODAL_DIALOGS) {
    const modalEl = document.getElementById(id);
    if (!modalEl || !modalEl.classList.contains('open') || !modalEl.contains(document.activeElement)) continue;
    if (e.key === 'Escape') {
      if (typeof close !== 'function') return;
      e.preventDefault();
      close();
      return;
    }
    const controls = tcModalFocusables(modalEl);
    e.preventDefault();
    if (controls.length === 0) return;
    const at = controls.indexOf(document.activeElement);
    const next = e.shiftKey
      ? (at <= 0 ? controls.length - 1 : at - 1)
      : (at === -1 || at === controls.length - 1 ? 0 : at + 1);
    controls[next].focus();
    return;
  }
}

/**
 * Open the Advisor drawer with its settings strip expanded, from the Master
 * Settings modal's cross-link (#2874) — same reasoning as the dashboard's
 * `openAdvisorSettingsFromMaster`, this surface's own Master modal instance.
 * @returns {Promise<void>}
 */
async function openAdvisorSettingsFromMaster() {
  if (masterSettings) masterSettings.close();
  if (!sessionState.advisorOpen) openAdvisorDrawer();
  if (advisorBar) await advisorBar.openSettingsStrip();
}

/**
 * Ensure the Advisor session exists, then attach the terminal iframe.
 * Re-entrant-guarded, same reasoning as `ensureMasterDrawerAttached`.
 * @returns {Promise<void>}
 */
async function ensureAdvisorDrawerAttached() {
  if (sessionState.advisorEnsuring) return;
  sessionState.advisorEnsuring = true;
  const attempt = sessionState.advisorAttempt = {};
  const generation = sessionState.advisorRaw?.generation;
  setAdvisorDrawerStatus('pending', 'Starting Advisor session…');
  const result = await api('/api/advisor/launch', { method: 'POST' });
  if (sessionState.advisorAttempt !== attempt) return;
  sessionState.advisorEnsuring = false;
  if (!result) {
    const unknown = api.lastErrorCode === 'ADVISOR_LIVENESS_UNKNOWN';
    setAdvisorDrawerStatus(unknown ? '' : 'down', api.lastError || 'Failed to start the Advisor session');
    return;
  }
  setAdvisorDrawerStatus('live', result.created ? 'Advisor session started' : 'Advisor session live');
  if (advisorBar) advisorBar.loadModel(result.engine || null);
  if (generation === sessionState.advisorRaw?.generation) attachAdvisorDrawerFrame()?.view();
}

/**
 * Point the Advisor drawer iframe at the ttyd attach URL (once per page load).
 */
function attachAdvisorDrawerFrame() {
  const frame = document.getElementById('advisorDrawerFrame');
  if (frame._adminRaw) return frame._adminRaw;
  const theme = () => (sessionState.config && sessionState.config.theme) || 'dark';
  window.tcWireTerminalFrame(window, frame, theme);
  sessionState.advisorRaw = window.tcAdminRaw?.('advisorDrawerFrame', {
    theme, target: () => ({ seat: 'advisor' }),
    current: () => sessionState.advisorOpen && !sessionState.advisorEnsuring
  });
  return sessionState.advisorRaw;
}

// ── Terminal Setup ──

/**
 * Set up the terminal iframe. For webui sessions uses iframeUrl (OpenClaw UI),
 * otherwise loads the ttyd terminal proxy.
 *
 * Also the #2011 reattach action: calling this again (same signature, no
 * extra args) re-navigates the iframe to the same stable per-project URL,
 * which is a fresh ttyd connection — the recovery action for every
 * reconnect path below. Never issues a launch request itself.
 * @param {string} [iframeUrl] - OpenClaw iframe URL for webui sessions
 */
function setupTerminal(iframeUrl) {
  const frame = document.getElementById('terminalFrame');
  if (sessionState.utilityRaw === undefined) {
    terminalSetupStarted = false;
    sessionState.terminalAttachedSessionId = null;
    frame.inert = true;
    frame.blur();
    frame.removeAttribute('src');
    showBannerActionToast('Terminal unavailable. Reload to retry the project lookup.', true);
    return;
  }
  terminalSetupStarted = true;
  sessionState.terminalAttachedSessionId = (sessionState.session && sessionState.session.sessionId) || null;
  cancelReconnectEpisode();
  // Shared readiness-retry pipeline (api-helper.js): theme + the #431 ⌥+drag
  // local-selection override + the #443 touch-scroll shim + #445 drag-copy.
  if (sessionState.utilityRaw !== null) {
    sessionState.utilityRaw.stop(false);
    sessionState.utilityRaw.view();
    return;
  }
  frame.inert = false;
  window.tcWireTerminalFrame(window, frame,
    () => (sessionState.config && sessionState.config.theme) || 'dark', () => applyTerminalLayout());
  requestAnimationFrame(() => {
    // A deferred navigation must still belong to a confirmed ordinary project.
    if (sessionState.utilityRaw !== null || document.getElementById('terminalFrame') !== frame) return;
    if (iframeUrl) {
      frame.src = iframeUrl;
    } else {
      frame.src = `/terminal/?arg=${encodeURIComponent(projectName)}`;
    }
  });
}

/**
 * Reattach the terminal for whatever session the server now reports — the
 * #2011 reconnect/reattach action, called from `pollStatus` and
 * `startEndedWatch`. Mode-aware (PRR-A B3): a webui session has no xterm
 * instance, so it needs `setupTerminal(iframeUrl)` + `applyWebuiMode()`, not
 * the tmux/ttyd path — getting this wrong would try to load a ttyd URL for
 * a session that was never tmux-backed, or leave tmux-only controls (and
 * the mobile keybar) enabled for one that now is webui.
 * @param {object} data - Body of `GET /api/sessions/:project/status`
 */
function reattachTerminalForStatus(data) {
  if (data.sessionMode === 'webui') {
    setupTerminal(data.iframeUrl);
    applyWebuiMode();
  } else {
    setupTerminal();
    // The reverse of applyWebuiMode — restores the tmux-only controls it
    // disabled, not just the keybar (PRR-B finding).
    undoWebuiMode();
    const keybar = document.getElementById('mobileKeybar');
    if (keybar && 'ontouchstart' in window) keybar.hidden = false;
  }
}

/**
 * Apply Web UI mode restrictions — disable tmux-dependent buttons.
 * Called when the session is an OpenClaw Web UI session (no tmux).
 */
function applyWebuiMode() {
  const disable = (id, title) => {
    const el = document.getElementById(id);
    if (el) {
      el.disabled = true;
      el.title = title;
    }
  };
  disable('peekBtn', 'Peek not available for Web UI sessions');
  disable('copyBtn', 'Copy not available for Web UI sessions');
  disable('cmdBtn', 'Command bar not available for Web UI sessions');
  disable('uploadBtn', 'Upload not available for Web UI sessions');
  // Everything the ⋯ menu holds is disabled above, and a phone never sees a
  // hover title — so the menu itself is disabled rather than opening onto
  // buttons that do nothing.
  disable('moreBtn', 'Command bar and Peek are not available for Web UI sessions');
  // #1638/#2011: a webui session has no xterm instance to send keys into —
  // relevant not just at initial load but when #2011's reattach paths
  // (pollStatus, startEndedWatch) switch THIS SAME page from a tmux session
  // to a webui one without a reload.
  const keybar = document.getElementById('mobileKeybar');
  if (keybar) keybar.hidden = true;

  // Close the command bar if open, and every mark that says it is.
  sessionState.commandBarOpen = false;
  document.getElementById('commandBar').classList.add('hidden');
  ['cmdBtn', 'moreBtn'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('active');
  });
  const cmd = document.getElementById('cmdBtn');
  if (cmd) cmd.setAttribute('aria-expanded', 'false');
}

/**
 * Undo `applyWebuiMode` — called by `reattachTerminalForStatus` (#2011) when
 * a page switches from webui back to a tmux session, the only time a page's
 * mode changes after load. Restores each button's ORIGINAL title (empty for
 * every one except Copy, which carries a real tooltip in session.html) —
 * blanking them all would silently erase that one (PRR-B finding: this
 * reverse transition previously only unhid the keybar and left every
 * button `disable()` left behind permanently stuck).
 */
function undoWebuiMode() {
  const enable = (id, title) => {
    const el = document.getElementById(id);
    if (el) {
      el.disabled = false;
      el.title = title;
    }
  };
  enable('peekBtn', '');
  enable('copyBtn', 'Copy the last terminal selection to this device');
  enable('cmdBtn', '');
  enable('uploadBtn', '');
  enable('moreBtn', '');
}

// ── Command Bar ──
// (The old touch-only "mouse guard" — a 3s poll forcing tmux mouse OFF —
// was removed in #574. It existed to hold mouse off for the pre-#445 native
// mobile selection, which long-press select superseded, and with mouse OFF
// the #443 touch-scroll shim cannot work: the guard and the shim were
// mutually exclusive designs.)

/**
 * Toggle the command bar visibility.
 */
function toggleCommandBar() {
  sessionState.commandBarOpen = !sessionState.commandBarOpen;
  const bar = document.getElementById('commandBar');
  const btn = document.getElementById('cmdBtn');
  bar.classList.toggle('hidden', !sessionState.commandBarOpen);
  btn.classList.toggle('active', sessionState.commandBarOpen);
  btn.setAttribute('aria-expanded', sessionState.commandBarOpen);
  // The command bar's button lives in the ⋯ menu, closed most of the time, so
  // the ⋯ button carries the "open" mark too.
  const more = document.getElementById('moreBtn');
  if (more) more.classList.toggle('active', sessionState.commandBarOpen);
  if (sessionState.commandBarOpen) {
    document.getElementById('commandInput').focus();
  }
}

/**
 * Send a command to the active session.
 * @param {string} command
 */
async function sendCommand(command) {
  if (!canSendSessionCommand()) return;
  if (!command || sessionState.ended) return;
  // The startup admission gate (#1633): the server refuses this exact send
  // with 409 STARTUP_NOT_READY anyway, but checking here first means the
  // operator reads why before a round-trip, not after — and the draft is
  // left untouched either way, same as the refusal path below.
  const readiness = sessionState.session && sessionState.session.startupReadiness;
  if (readiness && readiness.state !== 'ready') {
    showBannerActionToast(
      `This session's launch is not ready yet (${readiness.state}) — ordinary commands wait until it clears.`,
      true
    );
    return;
  }
  const result = await apiMutate(
    `/api/sessions/${encodeURIComponent(projectName)}/command`,
    'POST',
    { command, enter: true }
  );
  if (result && result.ok) {
    addToHistory(command);
    document.getElementById('commandInput').value = '';
  } else {
    // A refused command used to leave the bar exactly as it was, with no word
    // of why (#1514). The typed text stays so it can be fixed and resent.
    showBannerActionToast(`Couldn't send command: ${window.tcApiFailureText(api, 'the server rejected it')}`, true);
  }
}

/**
 * Add a command to the history pills.
 * @param {string} command
 */
function addToHistory(command) {
  // Avoid duplicates at the front
  sessionState.commandHistory = sessionState.commandHistory.filter(c => c !== command);
  sessionState.commandHistory.unshift(command);
  if (sessionState.commandHistory.length > 10) sessionState.commandHistory.pop();
  saveSetting('cmdHistory', sessionState.commandHistory);
  renderCommandPills();
}

/**
 * Create a command pill button element.
 * @param {string} label - Display label
 * @param {string} command - Command to send on click
 * @param {string} [title] - Tooltip text
 * @param {string} [extraClass] - Additional CSS class
 * @returns {HTMLButtonElement}
 */
function createPill(label, command, title, extraClass) {
  const btn = document.createElement('button');
  btn.className = 'command-pill' + (extraClass ? ' ' + extraClass : '');
  btn.textContent = label;
  if (title) btn.title = title;
  btn.addEventListener('click', () => sendCommand(command));
  return btn;
}

/**
 * Render command pills: engine commands + history.
 */
function renderCommandPills() {
  const container = document.getElementById('commandPills');
  container.innerHTML = '';

  // Engine commands
  if (sessionState.project && sessionState.project.engine) {
    const engineId = sessionState.project.engine.id;
    const engine = sessionState.engines.find(e => e.id === engineId);
    if (engine && engine.commands) {
      for (const cmd of engine.commands) {
        container.appendChild(createPill(cmd.label, cmd.input, cmd.description || ''));
      }
    }
  }

  // Quick commands from config
  if (sessionState.config && sessionState.config.quickCommands) {
    for (const cmd of sessionState.config.quickCommands) {
      container.appendChild(createPill(cmd.label, cmd.command, cmd.command));
    }
  }

  // History
  for (const cmd of sessionState.commandHistory) {
    container.appendChild(createPill(cmd, cmd, 'Recent: ' + cmd, 'history'));
  }
}

// ── Copy (#438) ──

/**
 * Show the session toast with a message and tone, then dismiss it.
 * @param {string} msg - Toast text
 * @param {string} cls - Tone class (`toast-ok` / `toast-warn`)
 * @param {number} [ms=3000] - How long it stays, in milliseconds
 */
function flashToast(msg, cls, ms) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = msg;
  toast.className = `toast ${cls} visible`;
  setTimeout(() => { toast.classList.remove('visible'); }, ms || 3000);
}

/**
 * Fetch the newest tmux buffer for this project (#438).
 *
 * Shared by both write paths of {@link copyTerminalSelection}. Resolves to the
 * text; rejects with an `outcome` property carrying what `tcCopyOutcome`
 * needs (the server's reason/code, or `text: ''` for an empty buffer) so the
 * caller can toast the honest reason whichever path consumed the promise.
 * @returns {Promise<string>} The buffer text (never empty on resolve).
 */
async function fetchTerminalSelection() {
  const data = await api(`/api/sessions/${encodeURIComponent(projectName)}/clipboard`);
  if (!data) {
    const err = new Error(api.lastError || 'clipboard read failed');
    err.outcome = { error: api.lastError, errorCode: api.lastErrorCode, connected: sessionState.connected };
    throw err;
  }
  const text = typeof data.text === 'string' ? data.text : '';
  if (text.length === 0) {
    const err = new Error('empty buffer');
    err.outcome = { text: '' };
    throw err;
  }
  return text;
}

/**
 * Toolbar Copy: read the newest tmux buffer — what the operator last copied
 * in the terminal — and put it on THIS device's clipboard (#438).
 *
 * A drag in the web terminal is consumed by the TUI, which copies on the host
 * (pbcopy plus a tmux buffer); nothing reaches the viewing device. Desktop
 * has the #431 Option-drag gesture; a phone has no Option key, so the buffer
 * is its copy path.
 *
 * The text arrives after an `await`, and iOS Safari drops the tap's user
 * activation across it — a `writeText`/`execCommand` AFTER the fetch would be
 * refused. So where the browser offers it (`tcClipboardWritePath` → `item`),
 * the write is issued synchronously inside the gesture as a promise-valued
 * `ClipboardItem`, with the fetch as the promise: Safari keeps activation for
 * that form. Otherwise (`legacy`: plain HTTP has no async Clipboard API) it
 * fetches and then calls `tcCopyToClipboard`, which on iOS over plain HTTP
 * may lose the gesture — the toast then says the write was refused.
 *
 * Verified: the fetch/toast contract (tests) and that the `item` path is
 * chosen only when every capability it needs is present. NOT yet verified on
 * a device: that Safari honours the promise-valued item from this page — a
 * documented behaviour, owed an on-device run.
 * @returns {Promise<void>}
 */
async function copyTerminalSelection() {
  const nav = window.navigator;
  const path = tcClipboardWritePath({
    hasWrite: !!(nav && nav.clipboard && typeof nav.clipboard.write === 'function'),
    hasClipboardItem: typeof window.ClipboardItem === 'function',
    secure: !!window.isSecureContext
  });

  if (path === 'item') {
    let text = null;
    let refusal = null;
    // Built synchronously — nothing is awaited ahead of `write` — so the tap's
    // activation still covers it. The fetch is the promise the item resolves
    // through.
    // The refusal is captured here rather than read off the write's rejection:
    // a browser rejects `write` with its own DOMException, not our error.
    const blobPromise = fetchTerminalSelection().then((t) => {
      text = t;
      return new Blob([t], { type: 'text/plain' });
    }, (err) => {
      refusal = (err && err.outcome) || { error: (err && err.message) || 'clipboard read failed' };
      throw err;
    });
    blobPromise.catch(() => { /* consumed via ClipboardItem; keep the rejection handled */ });
    try {
      await nav.clipboard.write([new ClipboardItem({ 'text/plain': blobPromise })]);
      const { msg, cls } = tcCopyOutcome({ text, copied: true });
      flashToast(msg, cls);
      return;
    } catch (_err) {
      if (refusal) {
        // The fetch refused; the write never had text to place.
        if (refusal.connected === false) return; // the connection toast is already up
        const { msg, cls } = tcCopyOutcome(refusal);
        flashToast(msg, cls);
        return;
      }
      if (text === null) return;
      // The browser refused the item write; try the gesture-less path with the
      // text in hand, and report a refusal honestly if that fails too.
      const copied = await tcCopyToClipboard(text);
      const { msg, cls } = tcCopyOutcome({ text, copied });
      flashToast(msg, cls);
      return;
    }
  }

  let text;
  try {
    text = await fetchTerminalSelection();
  } catch (err) {
    const outcome = err && err.outcome;
    if (!outcome || outcome.connected === false) return;
    const { msg, cls } = tcCopyOutcome(outcome);
    flashToast(msg, cls);
    return;
  }
  const copied = await tcCopyToClipboard(text);
  const { msg, cls } = tcCopyOutcome({ text, copied });
  flashToast(msg, cls);
}

/**
 * Peek Copy: put the drawer's rendered text on this device's clipboard (#438).
 *
 * The peek is real DOM text, ANSI-stripped, so no terminal selection is
 * needed first — on a phone, where xterm renders to a canvas that iOS cannot
 * select, this is how terminal output gets copied at all.
 * @returns {Promise<void>}
 */
async function copyPeekText() {
  const text = peekRawText;
  const copied = text.length > 0 ? await tcCopyToClipboard(text) : false;
  const { msg, cls } = tcCopyOutcome({ text, copied });
  flashToast(msg, cls);
}

// ── Peek Drawer ──

/**
 * Strip ANSI escape codes from a string.
 * @param {string} str - Raw string with potential ANSI codes
 * @returns {string} Clean string
 */
function stripAnsi(str) {
  // Matches: CSI sequences, OSC sequences, and other common escape codes
  return str.replace(/\x1B(?:\[[0-9;]*[A-Za-z]|\][^\x07]*\x07|\[[0-9;]*m)/g, '');
}

/** Whether the peek content is pinned to the bottom (sticky scroll). */
let peekStickyScroll = true;

/** Raw peek text (ANSI-stripped), used for search highlighting. */
let peekRawText = '';

/** Current peek search state. */
const peekSearch = {
  query: '',
  matches: [],       // Array of { start, end } indices into peekRawText
  currentIndex: -1,  // Which match is active
};

/**
 * Open the peek drawer and fetch content.
 */
async function openPeek() {
  sessionState.peekOpen = true;
  peekStickyScroll = true;
  document.getElementById('peekBackdrop').classList.add('open');
  document.getElementById('peekDrawer').classList.add('open');
  document.getElementById('peekTitle').textContent = `Peek: ${projectName}`;
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('peekDrawer'));
  await refreshPeek();
}

/**
 * Close the peek drawer.
 */
function closePeek() {
  sessionState.peekOpen = false;
  document.getElementById('peekBackdrop').classList.remove('open');
  document.getElementById('peekDrawer').classList.remove('open');
  closePeekSearch();
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('peekDrawer'));
}

/**
 * Fetch and display full terminal scrollback in the peek drawer.
 * Strips ANSI escape codes and supports sticky scroll.
 */
async function refreshPeek() {
  const content = document.getElementById('peekContent');
  content.textContent = 'Loading\u2026';

  // Remove previous alternate-screen notice if any
  const oldNotice = document.getElementById('peekAltScreenNotice');
  if (oldNotice) oldNotice.remove();

  const data = await api(`/api/sessions/${encodeURIComponent(projectName)}/peek?full=true`);
  if (data && data.lines) {
    peekRawText = stripAnsi(data.lines.join('\n'));
    if (peekSearch.query) {
      renderPeekWithHighlights();
    } else {
      content.textContent = peekRawText;
    }
    if (peekStickyScroll) {
      content.scrollTop = content.scrollHeight;
    }
    // Show notice for alternate screen (TUI engines with no scrollback)
    if (data.alternateScreen) {
      const notice = document.createElement('div');
      notice.id = 'peekAltScreenNotice';
      notice.style.cssText = 'padding:6px 12px;background:#2a2a1a;color:#b8a830;font-size:12px;border-bottom:1px solid #444;';
      notice.textContent = 'Showing visible screen only \u2014 this engine uses a fullscreen TUI (no scrollback history)';
      content.parentNode.insertBefore(notice, content);
    }
  } else {
    peekRawText = '';
    content.textContent = 'No output available';
  }
}

/**
 * Open the peek search bar and focus the input.
 */
function openPeekSearch() {
  const bar = document.getElementById('peekSearchBar');
  bar.style.display = '';
  const input = document.getElementById('peekSearchInput');
  input.focus();
  input.select();
}

/**
 * Close the peek search bar and clear highlights.
 */
function closePeekSearch() {
  document.getElementById('peekSearchBar').style.display = 'none';
  document.getElementById('peekSearchInput').value = '';
  document.getElementById('peekSearchCount').textContent = '';
  peekSearch.query = '';
  peekSearch.matches = [];
  peekSearch.currentIndex = -1;
  // Restore plain text (no highlights)
  const content = document.getElementById('peekContent');
  if (peekRawText) {
    content.textContent = peekRawText;
  }
}

/**
 * Escape special HTML characters for safe insertion.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Execute peek search: find all matches and render highlights.
 * @param {string} query - Search string (case-insensitive literal match)
 */
function executePeekSearch(query) {
  peekSearch.query = query;
  peekSearch.matches = [];
  peekSearch.currentIndex = -1;

  if (!query || !peekRawText) {
    document.getElementById('peekSearchCount').textContent = '';
    const content = document.getElementById('peekContent');
    if (peekRawText) content.textContent = peekRawText;
    return;
  }

  // Find all case-insensitive matches
  const lowerText = peekRawText.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let pos = 0;
  while (pos < lowerText.length) {
    const idx = lowerText.indexOf(lowerQuery, pos);
    if (idx === -1) break;
    peekSearch.matches.push({ start: idx, end: idx + query.length });
    pos = idx + 1;
  }

  if (peekSearch.matches.length > 0) {
    peekSearch.currentIndex = 0;
  }

  renderPeekWithHighlights();
  updatePeekSearchCount();
  scrollToCurrentMatch();
}

/** Maximum number of matches to highlight in DOM (performance guard). */
const PEEK_MAX_HIGHLIGHTS = 1000;

/**
 * Render peek content with search match highlights.
 * Uses innerHTML with escaped text and <mark> spans.
 * When there are more than PEEK_MAX_HIGHLIGHTS matches, only highlights
 * a window around the current match to keep DOM rendering fast.
 */
function renderPeekWithHighlights() {
  const content = document.getElementById('peekContent');
  const matches = peekSearch.matches;

  if (matches.length === 0) {
    content.textContent = peekRawText;
    return;
  }

  // For large match sets, only highlight a window around the active match
  let visibleMatches = matches;
  let indexOffset = 0;
  if (matches.length > PEEK_MAX_HIGHLIGHTS) {
    const half = Math.floor(PEEK_MAX_HIGHLIGHTS / 2);
    const start = Math.max(0, peekSearch.currentIndex - half);
    const end = Math.min(matches.length, start + PEEK_MAX_HIGHLIGHTS);
    visibleMatches = matches.slice(start, end);
    indexOffset = start;
  }

  let html = '';
  let lastEnd = 0;
  for (let i = 0; i < visibleMatches.length; i++) {
    const m = visibleMatches[i];
    const globalIndex = i + indexOffset;
    // Text before this match
    html += escapeHtml(peekRawText.slice(lastEnd, m.start));
    // The match itself
    const cls = globalIndex === peekSearch.currentIndex ? 'peek-search-match peek-search-match-active' : 'peek-search-match';
    html += `<mark class="${cls}" data-match-index="${globalIndex}">${escapeHtml(peekRawText.slice(m.start, m.end))}</mark>`;
    lastEnd = m.end;
  }
  // Remaining text after last match
  html += escapeHtml(peekRawText.slice(lastEnd));

  content.innerHTML = html;
}

/**
 * Update the match count display (e.g. "3 of 42").
 */
function updatePeekSearchCount() {
  const countEl = document.getElementById('peekSearchCount');
  const total = peekSearch.matches.length;
  if (total === 0) {
    countEl.textContent = peekSearch.query ? 'No matches' : '';
  } else {
    countEl.textContent = `${peekSearch.currentIndex + 1} of ${total}`;
  }
}

/**
 * Scroll the peek content to bring the current active match into view.
 */
function scrollToCurrentMatch() {
  if (peekSearch.currentIndex < 0) return;
  const content = document.getElementById('peekContent');
  const mark = content.querySelector('.peek-search-match-active');
  if (mark) {
    mark.scrollIntoView({ block: 'center', behavior: 'smooth' });
    peekStickyScroll = false;
  }
}

/**
 * Navigate to the next search match.
 */
function peekSearchNext() {
  if (peekSearch.matches.length === 0) return;
  peekSearch.currentIndex = (peekSearch.currentIndex + 1) % peekSearch.matches.length;
  renderPeekWithHighlights();
  updatePeekSearchCount();
  scrollToCurrentMatch();
}

/**
 * Navigate to the previous search match.
 */
function peekSearchPrev() {
  if (peekSearch.matches.length === 0) return;
  peekSearch.currentIndex = (peekSearch.currentIndex - 1 + peekSearch.matches.length) % peekSearch.matches.length;
  renderPeekWithHighlights();
  updatePeekSearchCount();
  scrollToCurrentMatch();
}

// ── Chime System ──

let audioCtx = null;

/**
 * Initialize Web Audio context on first user gesture (required for mobile).
 */
function initAudio() {
  if (audioCtx) return;
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
  } catch (e) { console.warn('Web Audio init failed:', e.message); }
}

/**
 * Play a synthesized chime tone. Respects global chimeMuted config.
 */
function playChime() {
  if (!audioCtx) return;
  if (sessionState.config && sessionState.config.chimeMuted) return;
  try {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);

    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, audioCtx.currentTime);
    osc.frequency.setValueAtTime(1047, audioCtx.currentTime + 0.1);
    gain.gain.setValueAtTime(0.3, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.4);

    osc.start(audioCtx.currentTime);
    osc.stop(audioCtx.currentTime + 0.4);
  } catch (e) { console.warn('Chime playback failed:', e.message); }
}

// ── Settings ──

/**
 * Open the settings modal and populate current values.
 */
function openSettings() {
  // Engine dropdown
  const engineSelect = document.getElementById('settingsEngine');
  const currentEngine = sessionState.project ? (sessionState.project.engine ? sessionState.project.engine.id : '') : '';
  engineSelect.innerHTML = buildEngineOptions(sessionState.engines, currentEngine);
  // #4264: a seat's fleet decides its engine, so it is shown here and changed in Fleet Settings.
  const fleets = tcManagingFleets(sessionState.project);
  engineSelect.disabled = fleets.length > 0;
  document.getElementById('settingsEngineHint').innerHTML = fleets.length
    ? `The Fleet Settings of ${esc(tcFleetNames(fleets))} decide this seat's engine. ${fleets.map((f) =>
      `<a href="/?fleetSettings=${encodeURIComponent(f.id)}&amp;seat=${encodeURIComponent(sessionState.project.id)}" class="btn btn-small">Change it in Fleet Settings${fleets.length === 1 ? '' : ` of ${esc(f.name || f.id)}`}</a>`).join(' ')}`
    : 'Takes effect on next session';

  // Poll interval
  document.getElementById('pollInterval').value = String(sessionState.pollInterval);

  // Mouse toggle — hide for webui sessions (no tmux)
  const isWebui = sessionState.session && sessionState.session.sessionMode === 'webui';
  const mouseGroup = document.getElementById('mouseGroup');
  if (mouseGroup) {
    mouseGroup.style.display = isWebui ? 'none' : '';
  }
  document.getElementById('mouseToggle').checked = sessionState.mouseOn;

  document.getElementById('settingsModal').classList.add('open');
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('settingsModal'));
  renderAccountGroup();
}

/**
 * Show the settings modal's Account group — who is signed in, and Sign out —
 * only while a TangleClaw session exists (#1463). Asked of `/api/auth/me` each
 * time the modal opens rather than once at load, so a page left open across a
 * sign-in elsewhere shows the truth. On an install with no login the group
 * stays hidden: there is nothing to sign out of.
 * @returns {Promise<void>}
 */
async function renderAccountGroup() {
  const group = document.getElementById('accountGroup');
  if (!group) return;
  const me = await api('/api/auth/me');
  const signedIn = !!(me && me.authenticated && me.username);
  group.hidden = !signedIn;
  if (!signedIn) return;
  document.getElementById('accountSignedInAs').textContent = `Signed in as ${me.username}`;
  document.getElementById('signOutHint').textContent = '';
}

/**
 * Sign this browser out and go to the sign-in page. A failure stays on the page
 * and says why, rather than closing the modal on a session that is still live.
 * @returns {Promise<void>}
 */
async function signOutFromSession() {
  await signOutWith(document.getElementById('signOutBtn'), document.getElementById('signOutHint'));
}

/**
 * Sign out from the banner's user popover (#1471) — the same sign-out as the
 * settings modal's, reporting into the popover.
 * @returns {Promise<void>}
 */
async function signOutFromBanner() {
  await signOutWith(document.getElementById('bannerSignOutBtn'), document.getElementById('bannerSignOutHint'));
}

/**
 * Sign out through the shared helper, holding the button while the server
 * answers. On success the helper leaves for the sign-in page; on failure the
 * button comes back and the hint says why.
 * @param {HTMLButtonElement} btn - The control that asked.
 * @param {HTMLElement} hint - Where a failure is reported.
 * @returns {Promise<void>}
 */
async function signOutWith(btn, hint) {
  btn.disabled = true;
  if (await tcSignOut(api)) return;
  btn.disabled = false;
  hint.textContent = `Could not sign out: ${api.lastError || 'unknown error'}`;
}

/**
 * Close the settings modal and apply changes.
 */
async function closeSettings() {
  document.getElementById('settingsModal').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('settingsModal'));

  // Apply poll interval
  const newInterval = parseInt(document.getElementById('pollInterval').value, 10);
  if (newInterval !== sessionState.pollInterval) {
    sessionState.pollInterval = newInterval;
    saveSetting('pollInterval', newInterval);
    if (!sessionState.ended) startPolling();
  }

  // Apply engine change. The engine is resolved at launch, so on THIS page the
  // change never reaches the session the operator is looking at — the server
  // says so in `warnings` (#758) and the banner carries it. Discarding the
  // response here is what made the save look like it had taken effect.
  const newEngine = document.getElementById('settingsEngine').value;
  if (sessionState.project && sessionState.project.engine &&
      newEngine !== sessionState.project.engine.id) {
    const res = await apiMutate(`/api/projects/${encodeURIComponent(projectName)}`, 'PATCH', {
      engine: newEngine
    });
    if (!res) {
      // A rejected save must not be the one silent outcome. The modal has
      // already closed and the picker still shows the engine the operator
      // chose, so with nothing rendered here they see exactly the false "it
      // took effect" this work exists to remove. The dashboard surfaces
      // `api.lastError` in the same case; so does this.
      window.tcRenderSettingsWarnings(document, [
        `Engine not saved: ${api.lastError || 'the server rejected the update'}`
      ]);
    } else {
      window.tcRenderSettingsWarnings(document, res.warnings);
    }
  }

  // Apply mouse toggle — an operator's deliberate Settings choice IS a
  // session-explicit override (#579), unlike select mode's transient flips.
  //
  // #1237: the old code set sessionState.mouseOn/mouseExplicit BEFORE the
  // POST and never read its result, so a rejected request (tmux unreachable,
  // session gone, server down) left the client asserting a state tmux never
  // reached — and mouseExplicit seeded a wrong "the operator explicitly
  // chose this" marker that later select-mode-style restores would have
  // honoured. Set state only from the server's confirmed response; on
  // failure leave it alone (the toggle UI already reflects what was picked,
  // but sessionState — the thing other code trusts — stays truthful) and
  // surface the failure the same way #758 does for a rejected engine save.
  const newMouse = document.getElementById('mouseToggle').checked;
  if (newMouse !== sessionState.mouseOn) {
    const data = await apiMutate('/api/tmux/mouse', 'POST', {
      session: projectName,
      on: newMouse
    });
    if (data && typeof data.mouse === 'boolean') {
      sessionState.mouseOn = data.mouse;
      sessionState.mouseExplicit = !!data.explicit;
    } else {
      document.getElementById('mouseToggle').checked = sessionState.mouseOn;
      window.tcRenderSettingsWarnings(document, [
        `Mouse mode not saved: ${api.lastError || 'the server rejected the update'}`
      ]);
    }
  }
}

// #1181: the chime lives on its own banner control. `tcCreateChimeControl`
// owns what it looks like; the session owns the state and its persistence.
const chimeControl = window.tcCreateChimeControl({
  doc: document,
  onToggle: (enabled) => {
    sessionState.chimeEnabled = enabled;
    saveSetting('chime', enabled);
  }
});

// ── The terminal on a phone or in a narrow window (#3858, #4119) ──

// The size the server gives every session's tmux window and restores it to
// (lib/tmux.js DEFAULT_TMUX_COLS and _ROWS, plus tmux's status line): chat and
// Peek read the pane at that width. tmux shows a smaller client only the part
// around the cursor, and fills a taller one with dots.
const TERMINAL_COLS = 200;
const TERMINAL_ROWS = 51;
// The narrowest page the tmux window follows (lib/tmux.js MIN_TMUX_COLS). With
// less room the server widens the window again, and the page would cut its lines.
const TERMINAL_MIN_COLS = 120;
const TERMINAL_PHONE_QUERY = '(max-width: 640px), (max-height: 500px) and (pointer: coarse)';
// Below 6.5px the text stops being readable on a phone; 8px puts about 80
// columns on a portrait screen.
const TERMINAL_MIN_FONT = 6.5;
const TERMINAL_SMALL_FONT = 8;
// The font ttyd started with, the one set here, and what the terminal's box
// needs beside its cells (padding, scrollbar, a part cell).
const terminalLayout = { baseFont: null, font: null, spareWidth: 0, spareHeight: 0 };

/**
 * The "smaller text" size: small enough for whole lines where they are still
 * readable that way (a phone held sideways), else a readable size to pan at.
 * @param {number} fitting - The font size at which all columns fit the screen.
 * @param {number} base - The terminal's own font size.
 * @returns {number}
 */
function smallTerminalFont(fitting, base) {
  return Math.min(base, fitting >= TERMINAL_MIN_FONT ? fitting : TERMINAL_SMALL_FONT);
}

/**
 * Give the terminal all of the window's columns on a phone or in a narrow
 * window, so no line is cut: its box inside the ttyd page becomes as wide as
 * they need, and a finger (`tcWireTerminalTouchScroll`), a trackpad
 * (`tcWireTerminalWheelPan`) or the scrollbar moves across it. On a wider page
 * the terminal is left, or put back, as ttyd lays it out. Runs when the terminal
 * is ready, when the page changes size, and when the text size is switched.
 * Every fit resizes the tmux client, and with it what others see, so there is
 * one at the end, and one before it only while ttyd's own layout still stands.
 */
function applyTerminalLayout() {
  const phone = window.matchMedia(TERMINAL_PHONE_QUERY).matches;
  const term = _sessionTerm();
  const button = document.getElementById('terminalTextBtn');
  button.hidden = true;
  if (!term || !term.element || typeof term.fit !== 'function') return;
  const box = term.element.parentElement;
  const page = box.ownerDocument.body;
  const screen = term.element.querySelector('.xterm-screen');
  /** One cell's size at the current font. */
  const cell = () => {
    const { width, height } = screen.getBoundingClientRect();
    return { width: width / term.cols, height: height / term.rows };
  };
  /** Set the font size, remembering that it was set here. */
  const setFont = (size) => {
    if (term.options.fontSize !== size) term.options.fontSize = size;
    terminalLayout.font = size;
  };

  if (!box.style.width) {
    term.fit(); // still as ttyd lays it out: a no-op unless that has not happened yet
    if (!phone && term.cols >= TERMINAL_MIN_COLS) return;
    terminalLayout.spareWidth = box.clientWidth - term.cols * cell().width;
    terminalLayout.spareHeight = box.clientHeight - term.rows * cell().height;
  }
  if (term.options.fontSize !== terminalLayout.font) terminalLayout.baseFont = term.options.fontSize;
  setFont(terminalLayout.baseFont);
  const { baseFont, spareWidth, spareHeight } = terminalLayout;
  if (phone || page.clientWidth - spareWidth < TERMINAL_MIN_COLS * cell().width) {
    const small = loadSetting('terminalSmallText', false);
    button.hidden = false;
    button.setAttribute('aria-pressed', String(small));
    if (small) {
      const fitting = baseFont * (page.clientWidth - spareWidth) / (TERMINAL_COLS * cell().width);
      setFont(smallTerminalFont(Math.floor(fitting * 10) / 10, baseFont));
    }
    box.style.width = `${Math.ceil(TERMINAL_COLS * cell().width + spareWidth)}px`;
    box.style.maxHeight = `${Math.ceil(TERMINAL_ROWS * cell().height + spareHeight)}px`;
    page.style.overflowX = 'auto'; // a mouse needs the scrollbar
  } else {
    box.style.width = box.style.maxHeight = page.style.overflowX = '';
  }
  term.fit();
}

/**
 * Switch the terminal of a narrow page between its normal and its smaller text.
 */
function toggleTerminalText() {
  saveSetting('terminalSmallText', !loadSetting('terminalSmallText', false));
  applyTerminalLayout();
}

// ── Paste (#402) ──

/**
 * Resolve the xterm.js Terminal instance inside the session terminal
 * iframe. Same accessor family as applyTerminalTheme — ttyd exposes the
 * instance on its window as `term` (older builds: `terminal`).
 * @returns {object|null} the terminal, or null when the frame isn't ready
 */
function _sessionTerm() {
  const frame = document.getElementById('terminalFrame');
  if (frame?.inert) return null;
  if (frame?._adminRaw && frame._adminRaw.inspect()?.mode !== 'input') return null;
  try {
    const win = frame && frame.contentWindow;
    return (win && (win.term || win.terminal)) || null;
  } catch (_) {
    return null; // cross-origin or not loaded yet
  }
}

/**
 * Feed text into the terminal as a PASTE — through xterm's paste(), which
 * applies bracketed-paste framing when the app enabled it, exactly like a
 * desktop Cmd-V. Never write clipboard text raw: bypassing bracketed
 * paste is how multi-line input corrupts (#192 — inherited here, not
 * worsened).
 * @param {string} text - The text to paste
 * @returns {boolean} true when text was delivered to the terminal
 */
function insertPasteText(text) {
  if (!text) return false;
  const term = _sessionTerm();
  if (!term || typeof term.paste !== 'function') return false;
  try {
    term.paste(text);
    if (typeof term.focus === 'function') term.focus();
  } catch (_) {
    return false; // terminal disposed mid-call — caller toasts the honest reason
  }
  return true;
}

/**
 * Open the paste-catcher modal (#402 fallback path) with a cleared box.
 */
function openPasteCatcher() {
  const ta = document.getElementById('pasteCatcherText');
  ta.value = '';
  document.getElementById('pasteCatcher').classList.add('open');
  // tcOpenModalDialog first (records return focus, sets aria-labelledby,
  // focuses the dialog itself) -- ta.focus() right after still wins, landing
  // on the textarea rather than the dialog wrapper, which is exactly this
  // modal's own point (#402: ready for an immediate long-press paste).
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('pasteCatcher'));
  ta.focus();
}

/**
 * Close the paste-catcher modal.
 */
function closePasteCatcher() {
  document.getElementById('pasteCatcher').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('pasteCatcher'));
}

/**
 * The Paste button (#402): iOS Safari offers no native paste path into
 * xterm (no Cmd-V; the long-press Paste callout can't target xterm's
 * hidden textarea). Secure contexts read the clipboard inside this tap's
 * gesture (iOS shows its native permission bubble); plain-HTTP (no
 * Clipboard API), rejected reads, and empty reads fall to the catcher — a
 * real textarea the native Paste callout CAN service — rather than
 * silently doing nothing.
 */
async function pasteToTerminal() {
  const raw = document.getElementById('terminalFrame')?._adminRaw;
  const binding = raw?.inspect();
  if (raw && binding?.mode !== 'input') {
    showBannerActionToast('Enable input on this terminal before pasting.', true);
    return;
  }
  const nav = window.navigator;
  const path = tcPastePath({
    hasClipboardRead: !!(nav.clipboard && typeof nav.clipboard.readText === 'function'),
    secure: window.isSecureContext === true
  });
  if (path === 'clipboard') {
    try {
      const text = await nav.clipboard.readText();
      if (raw && raw.inspect()?.binding !== binding.binding) return;
      if (text) {
        if (!insertPasteText(text)) {
          showBannerActionToast("Couldn't paste: the terminal isn't ready yet.", true);
        }
        return;
      }
      // Empty read — iOS also returns '' on some denials; offer the catcher.
    } catch (_) {
      // Permission denied / API rejection — the catcher still works.
    }
  }
  if (raw && raw.inspect()?.binding !== binding.binding) return;
  document.getElementById('pasteCatcher').rawBinding = binding?.binding;
  openPasteCatcher();
}

/**
 * Insert the catcher textarea's content into the terminal and close the
 * modal. Honest refusals: an empty box or an unready terminal toasts the
 * real reason and keeps the modal open.
 */
function insertFromPasteCatcher() {
  const raw = document.getElementById('terminalFrame')?._adminRaw;
  if (raw && (raw.inspect()?.mode !== 'input' ||
      raw.inspect().binding !== document.getElementById('pasteCatcher').rawBinding)) return;
  const text = document.getElementById('pasteCatcherText').value;
  if (!text) {
    showBannerActionToast('Nothing to insert — paste into the box first.', true);
    return;
  }
  if (!insertPasteText(text)) {
    showBannerActionToast("Couldn't paste: the terminal isn't ready yet.", true);
    return;
  }
  closePasteCatcher();
}

// ── Mobile Keybar (#1638) ──
//
// The native soft keyboard (Gboard et al.) has no Esc, Ctrl, Tab or arrow
// keys, so touch devices get an on-screen bar for them. Esc/Tab/arrows send
// their escape sequence directly; Ctrl arms a sticky modifier for the NEXT
// keystroke (tap Ctrl, then C on the soft keyboard, to send ^C).
//
// Deliberately NOT xterm's attachCustomKeyEventHandler: that API allows only
// ONE handler per Terminal, and calling it here would silently replace
// whatever ttyd's own built-in client already relies on. These are
// independent capture-phase DOM listeners on the terminal iframe's own
// document instead — same idiom as tcWireWindowsTerminalPaste
// (public/api-helper.js) — so ttyd's own handling is untouched while Ctrl is
// unarmed, which is the overwhelming majority of keystrokes.

/** Sticky Ctrl: true for exactly one keystroke after the keybar's Ctrl is tapped. */
let ctrlArmed = false;

/** Paint the keybar's Ctrl button to match `ctrlArmed`. */
function paintCtrlKey() {
  const btn = document.getElementById('keybarCtrl');
  if (!btn) return;
  btn.setAttribute('aria-pressed', ctrlArmed ? 'true' : 'false');
  btn.classList.toggle('active', ctrlArmed);
}

/**
 * Resolve the terminal iframe's own document. Same accessor family and the
 * same same-origin caveat as `_sessionTerm()`: a cross-origin ttyd
 * deployment degrades to no interception rather than throwing.
 * @returns {Document|null}
 */
function _terminalDoc() {
  const frame = document.getElementById('terminalFrame');
  if (frame?._adminRaw && frame._adminRaw.inspect()?.mode !== 'input') return null;
  try {
    const win = frame && frame.contentWindow;
    return (win && win.document) || null;
  } catch (_) {
    return null;
  }
}

/**
 * Feed raw bytes into the terminal as real input — through xterm's input(),
 * which fires the same path a real keystroke would, so the bytes reach the
 * pty exactly like typing them would. Distinct from `insertPasteText`
 * (xterm's paste()): that applies bracketed-paste framing meant for pasted
 * TEXT, not a single control byte or escape sequence.
 * @param {string} data - Raw bytes to send
 * @returns {boolean} true when delivered
 */
function sendTerminalInput(data) {
  const term = _sessionTerm();
  if (!term || typeof term.input !== 'function') return false;
  try {
    term.input(data, true);
    if (typeof term.focus === 'function') term.focus();
  } catch (_) {
    return false; // terminal disposed mid-call
  }
  return true;
}

/**
 * Wire the capture-phase listeners that implement sticky Ctrl (#1638).
 * Idempotent — safe to call on every Ctrl tap; wires the iframe document
 * exactly once.
 *
 * Two paths because a physical/BT keyboard's `keydown` carries a usable
 * `event.key`, while a mobile soft keyboard's IME path often delivers
 * `keydown` with `key: "Unidentified"` for composed input and only
 * `beforeinput`'s `event.data` carries the real character. Disarming
 * BEFORE `preventDefault`/`stopImmediatePropagation` is what keeps one
 * physical keystroke from being sent twice: both events fire for an
 * ordinary keystroke, but once the first one to run disarms, the other
 * sees `ctrlArmed` already false and no-ops.
 * @param {Document} doc - The terminal iframe's own document
 * @returns {boolean} true once wired
 */
function wireMobileCtrlSticky(doc) {
  if (!doc) return false;
  if (doc._tcCtrlStickyWired) return true;
  doc._tcCtrlStickyWired = true;

  doc.addEventListener('keydown', (event) => {
    if (!ctrlArmed) return;
    if (event.isComposing || event.key === 'Unidentified') return;
    if (event.key === 'Control' || event.key === 'Shift' || event.key === 'Alt' || event.key === 'Meta') return;
    if (typeof event.key !== 'string' || event.key.length !== 1) return;
    ctrlArmed = false;
    paintCtrlKey();
    event.preventDefault();
    event.stopImmediatePropagation();
    sendTerminalInput(String.fromCharCode(event.key.toUpperCase().charCodeAt(0) & 0x1f));
  }, true);

  doc.addEventListener('beforeinput', (event) => {
    if (!ctrlArmed) return;
    if (typeof event.data !== 'string' || event.data.length !== 1) return;
    ctrlArmed = false;
    paintCtrlKey();
    event.preventDefault();
    event.stopImmediatePropagation();
    sendTerminalInput(String.fromCharCode(event.data.toUpperCase().charCodeAt(0) & 0x1f));
  }, true);

  return true;
}

/**
 * The keybar's Ctrl button: arm, disarm (a second tap cancels rather than
 * sending), or report unavailable when the terminal iframe can't be wired
 * (not yet loaded, or a cross-origin ttyd deployment).
 */
function toggleCtrlArmed() {
  if (ctrlArmed) {
    ctrlArmed = false;
    paintCtrlKey();
    return;
  }
  const doc = _terminalDoc();
  if (!doc || !wireMobileCtrlSticky(doc)) {
    showBannerActionToast('Ctrl is not available for this terminal yet', true);
    return;
  }
  ctrlArmed = true;
  paintCtrlKey();
  // Tapping this button moves DOM focus to it, away from the terminal's own
  // input element — on a phone that can close the soft keyboard, so the
  // very keystroke this arms for never reaches the listener at all. Refocus
  // the terminal so the keyboard (and the armed state) stays usable (PRR-A
  // C2 finding).
  const term = _sessionTerm();
  if (term && typeof term.focus === 'function') term.focus();
}

// ── Upload Modal ──


let uploadFiles = [];

async function openUploadModal() {
  uploadFiles = [];
  document.getElementById('uploadFile').value = '';
  document.getElementById('uploadPreview').classList.add('hidden');
  document.getElementById('uploadResult').classList.add('hidden');
  document.getElementById('uploadError').classList.add('hidden');
  document.getElementById('uploadSubmitBtn').disabled = true;
  document.getElementById('uploadModal').classList.add('open');
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('uploadModal'));

  // Load recent uploads
  const data = await api(`/api/uploads?project=${encodeURIComponent(projectName)}`);
  const historyEl = document.getElementById('uploadHistory');
  // A directory that would not answer is not a directory with nothing in it.
  // Rendering the empty state for a failed read tells the operator their files
  // are gone, and that is the one thing this notice exists to stop (#889).
  const unreadableHtml = (data && data.unreadable)
    ? `<div class="form-hint" style="color:var(--danger)">&#9888; Could not read this project's uploads: ${esc(data.unreadable)}${
      data.unreadableHint ? ` — ${esc(data.unreadableHint)}` : ''}. Any files listed below are the ones that could be read.</div>`
    : '';
  if (data && data.uploads && data.uploads.length > 0) {
    historyEl.innerHTML = unreadableHtml + '<div class="upload-history-title">Recent uploads</div>' +
      data.uploads.slice(0, 5).map(u => {
        // `secretsFlagged` and `secretTypes` are the ONLY flag fields
        // `GET /api/uploads` carries — `lib/uploads-fs.js#listDir` builds each
        // entry — and `.badge-secret` lives in shared-controls.css, which this
        // page loads. Both halves are pinned by
        // test/upload-modal-frontend.test.js, which derives them from the
        // producer rather than from a literal, because a badge keyed to a field
        // the payload does not have renders for nobody and reports nothing.
        const secretBadge = u.secretsFlagged
          ? ` <span class="badge-secret" title="Secrets detected: ${esc((u.secretTypes || []).join(', ') || 'pattern types only')}">⚠️ SECRETS</span>`
          : '';
        return `<div class="upload-history-item" role="button" tabindex="0" data-path="${esc(u.path)}" title="Click to copy path: ${esc(u.path)}"><code>${esc(u.name)}</code>${secretBadge}<span class="upload-history-size">${formatSize(u.size)}</span></div>`;
      }).join('');
    // Click / Enter / Space on a history item copies its local path — the same
    // "Tell your AI assistant" affordance the post-upload result offers (#338).
    // `.on*` assignment (not addEventListener) is idempotent across re-opens.
    //
    // These handlers are what make the `role="button" tabindex="0"` above true.
    // The multi-file rewrite kept that markup and dropped the handlers, which is
    // worse than having neither: a screen reader still announces a button and a
    // keyboard user can still focus it, and nothing happens.
    const copyFromTarget = (target) => {
      const item = target && target.closest ? target.closest('.upload-history-item') : null;
      if (item && item.dataset.path) copyUploadPath(item.dataset.path);
    };
    historyEl.onclick = (e) => copyFromTarget(e.target);
    historyEl.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copyFromTarget(e.target); }
    };
  } else {
    historyEl.innerHTML = unreadableHtml;
    historyEl.onclick = null;
    historyEl.onkeydown = null;
  }
}

/**
 * Copy an upload's local path to the clipboard with toast feedback (#338).
 * Mirrors the post-upload "Tell your AI assistant" affordance so a file from
 * the Recent uploads history can be re-grabbed without re-uploading.
 * @param {string} pathStr - The upload's absolute local path.
 * @returns {Promise<void>}
 */
async function copyUploadPath(pathStr) {
  const toast = document.getElementById('toast');
  const flash = (msg, cls) => {
    if (!toast) return;
    toast.textContent = msg;
    toast.className = `toast ${cls} visible`;
    setTimeout(() => { toast.classList.remove('visible'); }, 3000);
  };
  const ok = await tcCopyToClipboard(pathStr);
  flash(
    ok ? 'Upload path copied to clipboard' : 'Could not copy — select the path manually',
    ok ? 'toast-ok' : 'toast-warn'
  );
}

function handleFileSelect(e) {
  const files = Array.from(e.target.files);
  if (files.length === 0) return;

  uploadFiles = [];
  let loaded = 0;
  let failed = false;

  // Only ever called from onload, which already returns early once `failed`
  // is set — so this only has to gate on the completion count.
  const finishIfComplete = () => {
    if (loaded < files.length) return;
    const previewEl = document.getElementById('uploadPreview');
    const imgEl = document.getElementById('uploadPreviewImg');
    if (files.length === 1 && files[0].type.startsWith('image/')) {
      imgEl.src = files[0].type ? `data:${files[0].type};base64,${uploadFiles[0].data}` : `data:image/png;base64,${uploadFiles[0].data}`;
      previewEl.classList.remove('hidden');
    } else {
      previewEl.classList.add('hidden');
      // maybe show a list of files?
      previewEl.innerHTML = '<div style="padding:10px;">' + files.length + ' files selected</div>';
      previewEl.classList.remove('hidden');
    }
    document.getElementById('uploadSubmitBtn').disabled = false;
    document.getElementById('uploadResult').classList.add('hidden');
    document.getElementById('uploadError').classList.add('hidden');
  };

  for (const file of files) {
    const reader = new FileReader();
    reader.onload = (event) => {
      if (failed) return; // a sibling file already errored — this batch is abandoned
      const dataUrl = event.target.result;
      const fileData = dataUrl.split(',')[1];
      uploadFiles.push({ name: file.name, data: fileData, type: file.type });
      loaded++;
      finishIfComplete();
    };
    reader.onerror = () => {
      if (failed) return;
      failed = true;
      uploadFiles = [];
      document.getElementById('uploadPreview').classList.add('hidden');
      document.getElementById('uploadSubmitBtn').disabled = true;
      const errEl = document.getElementById('uploadError');
      errEl.textContent = 'Could not read "' + file.name + '" — reselect the file(s) to try again.';
      errEl.classList.remove('hidden');
      e.target.value = '';
    };
    reader.readAsDataURL(file);
  }
}

function closeUploadModal() {
  document.getElementById('uploadModal').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('uploadModal'));
}

async function submitUpload() {
  if (uploadFiles.length === 0) return;

  const btn = document.getElementById('uploadSubmitBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Uploading...';

  const paths = [];
  for (const file of uploadFiles) {
    const result = await apiMutate('/api/upload', 'POST', {
      project: projectName,
      filename: file.name,
      data: file.data
    });
    if (!result) {
      document.getElementById('uploadError').textContent = 'Upload failed for ' + file.name + ': ' + (api.lastError || 'unknown error');
      document.getElementById('uploadError').classList.remove('hidden');
      btn.textContent = 'Upload';
      btn.disabled = false;
      return;
    }
    paths.push(result.path);
  }

  // Visual success feedback
  btn.textContent = 'Uploaded!';
  btn.classList.add('btn-success');
  setTimeout(() => {
    btn.textContent = 'Upload';
    btn.classList.remove('btn-success');
  }, 2000);

  // Show result path
  const resultEl = document.getElementById('uploadResult');
  document.getElementById('uploadResultPath').innerHTML = paths.join('<br>');
  resultEl.classList.remove('hidden');

  // Reset for next upload
  uploadFiles = [];
  document.getElementById('uploadFile').value = '';
  document.getElementById('uploadPreview').classList.add('hidden');
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// ── Kill Modal ──

/**
 * Open the kill confirmation modal.
 */
function openKillModal() {
  const isWebui = sessionState.session && sessionState.session.sessionMode === 'webui';
  document.getElementById('killText').innerHTML =
    `Kill the session for <strong>${esc(projectName)}</strong>? This ${isWebui ? 'tears down the SSH tunnel' : 'terminates the tmux session'} immediately.`;
  document.getElementById('killError').classList.add('hidden');
  document.getElementById('killPassword').value = '';
  const pwGroup = document.getElementById('killPasswordGroup');
  if (sessionState.config && sessionState.config.deleteProtected) {
    pwGroup.classList.remove('hidden');
  } else {
    pwGroup.classList.add('hidden');
  }
  document.getElementById('killModal').classList.add('open');
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('killModal'));
}

/**
 * Close the kill modal.
 */
function closeKillModal() {
  document.getElementById('killModal').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('killModal'));
}

/**
 * Confirm and execute kill.
 */
async function confirmKill() {
  const pw = document.getElementById('killPassword').value;
  const body = { reason: 'Manual kill from UI' };
  if (pw) body.password = pw;

  const res = await tcFetch(`/api/sessions/${encodeURIComponent(projectName)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    document.getElementById('killError').textContent = errData.error || 'Kill failed.';
    document.getElementById('killError').classList.remove('hidden');
    return;
  }

  closeKillModal();
  window.location.href = '/';
}

// ── Capability Gating ──

/**
 * Hide or disable UI elements based on engine capabilities.
 * Engines without supportsPrimePrompt (like OpenClaw) cannot wrap.
 */
function applyCapabilityGates() {
  const project = sessionState.project;
  if (!project || !project.engine || !project.engine.capabilities) return;

  const caps = project.engine.capabilities;

  // Hide wrap button if engine doesn't support prime prompt (no wrap protocol)
  if (caps.supportsPrimePrompt === false) {
    const wrapBtn = document.getElementById('wrapBtn');
    if (wrapBtn) wrapBtn.style.display = 'none';
  }
}

// ── Wrap Modal ──

/**
 * Open the wrap confirmation modal.
 */
function openWrapModal() {
  document.getElementById('wrapText').innerHTML =
    `Wrap the session for <strong>${esc(projectName)}</strong>? This runs every wrap step, then ends the session unless you keep it running.`;
  document.getElementById('wrapError').classList.add('hidden');
  document.getElementById('wrapPassword').value = '';
  showWrapModalStranded(null);
  // #540 — reset the bump choice to Auto on every open. Without this a "Major"
  // picked and then cancelled silently re-arms on a later wrap in the same
  // page session, bumping a major nobody asked for this time. The release
  // choice resets for the same reason: a cancelled Cut must not cut later.
  const bumpEl = document.getElementById('wrapBumpLevel');
  if (bumpEl) bumpEl.value = '';
  const releaseEl = document.getElementById('wrapRelease');
  if (releaseEl) releaseEl.value = '';
  // #1558 — same reason: a keep-running tick from a cancelled wrap must not
  // keep a later wrap's session open. #1708: it starts from the project's
  // setting, which is what a wrap started anywhere else inherits.
  const keepEl = document.getElementById('wrapKeepRunning');
  if (keepEl) keepEl.checked = Boolean(sessionState.project && sessionState.project.wrapKeepSessionRunning === true);
  syncWrapReleaseControls();
  // The mode read at page load may be stale: another tab can change it while
  // this one stays open. Re-read it so the controls match what the server will
  // do. confirmWrap checks again before sending.
  refreshWrapReleaseMode();
  const pwGroup = document.getElementById('wrapPasswordGroup');
  if (sessionState.config && sessionState.config.deleteProtected) {
    pwGroup.classList.remove('hidden');
  } else {
    pwGroup.classList.add('hidden');
  }
  // #2156 (A461-R3) — Review session files checkbox: insert once, reset on each open.
  if (!document.getElementById('wrapReviewFiles')) {
    const rfLabel = document.createElement('label');
    rfLabel.className = 'wrap-modal-review-files-row';
    const rfCb = document.createElement('input');
    rfCb.type = 'checkbox';
    rfCb.id = 'wrapReviewFiles';
    rfLabel.appendChild(rfCb);
    rfLabel.appendChild(document.createTextNode(' Review session files before committing'));
    const confirmBtn = document.getElementById('wrapConfirmBtn');
    if (confirmBtn) confirmBtn.insertAdjacentElement('beforebegin', rfLabel);
    // #3282 — the wrap is automated unless this is ticked. Inserted once with
    // the row above, above the actions so it reads as a mode, not a button.
    // Styled by the keep-running row's own classes (shared-controls.css), so
    // the two checkboxes in this dialog read as one family.
    const modeGroup = document.createElement('div');
    modeGroup.className = 'form-group wrap-modal-mode';
    const modeLabel = document.createElement('label');
    modeLabel.className = 'wrap-keep-running wrap-modal-advanced-row';
    const modeCb = document.createElement('input');
    modeCb.type = 'checkbox';
    modeCb.id = 'wrapAdvancedManual';
    modeCb.setAttribute('aria-describedby', 'wrapModeHint');
    modeLabel.appendChild(modeCb);
    const modeText = document.createElement('span');
    modeText.textContent = 'Advanced manual: use the step-by-step wrap, without the automated mode';
    modeLabel.appendChild(modeText);
    modeGroup.appendChild(modeLabel);
    const modeHint = document.createElement('div');
    modeHint.className = 'form-hint wrap-keep-running-hint';
    modeHint.id = 'wrapModeHint';
    // #3282 Arc C1: say what manual really changes. It drops only the
    // automated mode; the other options keep their own defaults, and Keep the
    // session running already keeps those files local (#2076).
    modeHint.textContent = 'Automated (the default) keeps files that were already uncommitted when the session started out of the commit. '
      + 'Advanced manual runs the existing step-by-step wrap instead. Your other choices keep their usual behavior: with Keep the session running ticked, those files are still kept local. '
      + 'A credential match or any other risky choice stops and asks you either way.';
    modeGroup.appendChild(modeHint);
    modeCb.addEventListener('change', () => {
      const btn = document.getElementById('wrapConfirmBtn');
      if (btn && !btn.disabled) btn.textContent = modeCb.checked ? 'Wrap (manual)' : 'Wrap (Automated)';
    });
    const actions = confirmBtn && confirmBtn.parentNode;
    if (actions) actions.insertAdjacentElement('beforebegin', modeGroup);
  }
  const rfEl = document.getElementById('wrapReviewFiles');
  if (rfEl) rfEl.checked = false;
  // #3282 — every open starts automated: a manual tick from a cancelled wrap
  // must not turn a later one manual.
  const advancedEl = document.getElementById('wrapAdvancedManual');
  if (advancedEl) {
    advancedEl.checked = false;
    const wrapBtn = document.getElementById('wrapConfirmBtn');
    if (wrapBtn) wrapBtn.textContent = 'Wrap (Automated)';
  }
  const modalEl = document.getElementById('wrapModal');
  // #3282 (Rule #495 QA) — the dialog declares aria-modal, so the keyboard
  // must find it modal too: remember what opened it (closeWrapModal hands
  // focus back), then move focus onto the dialog itself, not a control, so a
  // stray Enter cannot start a wrap. Tab and Escape: onWrapModalKeydown.
  modalEl.tcWrapReturnFocus = document.activeElement || null;
  // #3282 (BROWSER-4 M1) — live for the keyboard and assistive tech only
  // while open; closeWrapModal and page start make it inert again.
  modalEl.inert = false;
  modalEl.classList.add('open');
  const dialogEl = typeof modalEl.querySelector === 'function' ? modalEl.querySelector('.modal-content') : null;
  if (dialogEl && typeof dialogEl.focus === 'function') {
    // Named by its visible heading, so focus never lands on an unnamed box
    // (session.html's aria-label stays as the fallback).
    const titleEl = typeof dialogEl.querySelector === 'function' ? dialogEl.querySelector('.modal-title') : null;
    if (titleEl) {
      if (!titleEl.id) titleEl.id = 'wrapModalTitle';
      dialogEl.setAttribute('aria-labelledby', titleEl.id);
    }
    dialogEl.setAttribute('tabindex', '-1');
    dialogEl.focus();
  }
}

/**
 * Show the wrap modal's release controls for this project's release mode
 * (#1492). `off` hides them and says why, since version-bump reads no choice
 * there. Otherwise the hint says what Auto will do, and the bump level is
 * offered only while Release is Cut: it has no meaning with Auto or Hold.
 */
function syncWrapReleaseControls() {
  const project = sessionState.project || {};
  const mode = project.releaseMode ?? sessionState.wrapReleaseMode;
  const releaseGroup = document.getElementById('wrapReleaseGroup');
  const offNote = document.getElementById('wrapReleaseOff');
  const bumpGroup = document.getElementById('wrapBumpGroup');
  const releaseEl = document.getElementById('wrapRelease');
  const bumpEl = document.getElementById('wrapBumpLevel');
  if (!releaseGroup || !releaseEl || !bumpGroup || !bumpEl) return;
  // #1497 — also treat legacy versionBumpEnabled:false (no releaseMode field) as off.
  const off = mode === 'off' || (mode === undefined && project.versionBumpEnabled === false);
  releaseGroup.classList.toggle('hidden', off);
  if (offNote) {
    offNote.textContent = 'Releases are off for this project; this wrap won\'t cut one. To cut a release via the API, pass release: "cut" in options.';
    offNote.classList.toggle('hidden', !off);
  }
  const cutting = !off && releaseEl.value === 'cut';
  bumpGroup.classList.toggle('hidden', !cutting);
  if (!cutting) bumpEl.value = '';
  const hint = document.getElementById('wrapReleaseHint');
  if (hint) {
    hint.textContent = mode === 'operator'
      ? 'Auto: this project asks, so a wrap with a release to cut stops at the version bump for you to choose Cut or Hold.'
      : 'Auto: cuts when the release checks pass, holds when the plan is unfinished, and asks when they can’t tell.';
  }
}

/**
 * Re-read this project's release mode and re-sync the wrap modal when it changed
 * (#1492). The session page loads the project once. A mode switched from `off` in
 * another tab would otherwise leave the modal hiding Hold while the server,
 * which reads the real mode, cuts a release.
 *
 * Uses `tcFetch`, not `api()`, so a failed probe can't overwrite `api.lastError`
 * for a wrap POST in flight. A probe that doesn't answer changes nothing.
 *
 * @returns {Promise<boolean>} true when the mode changed and the controls moved
 */
async function refreshWrapReleaseMode() {
  let fresh;
  try {
    const res = await tcFetch(`/api/projects/${encodeURIComponent(projectName)}`);
    if (!res.ok) return false;
    fresh = await res.json();
  } catch { // a probe that could not run leaves the mode as the page last knew it
    return false;
  }
  if (!fresh || typeof fresh.releaseMode !== 'string') return false;
  // A Wrap probe can finish before initial project discovery. It supplies
  // release settings only and must never create an attachable project.
  const current = sessionState.project?.releaseMode ?? sessionState.wrapReleaseMode;
  if (current === fresh.releaseMode) return false;
  if (sessionState.project) sessionState.project.releaseMode = fresh.releaseMode;
  else sessionState.wrapReleaseMode = fresh.releaseMode;
  syncWrapReleaseControls();
  return true;
}

/**
 * True while a wrap is starting: the controller's `starting` phase, or (#3282,
 * PRR-B M1) a confirm that has claimed Wrap and is still re-reading the release
 * mode before it dispatches the start. Guards against dismissing the modal
 * mid-request: Escape, Cancel and the backdrop all close through
 * `closeWrapModal`, which refuses while this holds, so a dismissed dialog can
 * never be followed by its wrap's POST. The controller itself refuses a second
 * start.
 * @returns {boolean}
 */
function wrapStartInFlight() {
  if (wrapRunState().phase === 'starting') return true;
  const modalEl = document.getElementById('wrapModal');
  return Boolean(modalEl && modalEl.tcWrapConfirmPending === true);
}

/**
 * #1540 — stranded wraps the server listed when it refused the wrap this modal
 * sent, or null. While set, Wrap stays disabled until "Wrap anyway" is ticked.
 * @type {object[]|null}
 */
let wrapModalStrandedItems = null;

/**
 * Show (or, with null, hide and reset) the modal's stranded-wraps block. A new
 * list always starts unticked, so the operator confirms what is on screen.
 * @param {object[]|null} items - Items from a `STRANDED_WRAPS` refusal
 */
function showWrapModalStranded(items) {
  const block = document.getElementById('wrapStranded');
  if (!block) return;
  document.getElementById('wrapStrandedConfirm').checked = false;
  if (!Array.isArray(items) || items.length === 0) {
    wrapModalStrandedItems = null;
    block.classList.add('hidden');
    document.getElementById('wrapStrandedList').innerHTML = '';
  } else {
    wrapModalStrandedItems = items;
    document.getElementById('wrapStrandedText').textContent = tcStrandedWrapNotice(items.length);
    document.getElementById('wrapStrandedList').innerHTML = tcStrandedItemsMarkup(items);
    block.classList.remove('hidden');
  }
  syncWrapModalConfirm();
}

/**
 * True when the modal lists stranded wraps the operator has not confirmed.
 * @returns {boolean}
 */
function wrapModalNeedsStrandedConfirm() {
  const box = document.getElementById('wrapStrandedConfirm');
  return Array.isArray(wrapModalStrandedItems) && !(box && box.checked);
}

/**
 * Enable Wrap only when no wrap is starting and any listed stranded wraps are
 * confirmed.
 */
function syncWrapModalConfirm() {
  const confirmBtn = document.getElementById('wrapConfirmBtn');
  if (!confirmBtn) return;
  confirmBtn.disabled = wrapStartInFlight() || wrapModalNeedsStrandedConfirm();
}

/**
 * Close the wrap modal. User-initiated closes (Cancel button and backdrop
 * click — neither passes an explicit `true`; the Cancel handler even passes
 * the click event, hence the strict `!== true`) are blocked while a wrap is
 * in flight. `confirmWrap` passes `force:true` to close on completion.
 * @param {boolean} [force]
 */
function closeWrapModal(force) {
  if (wrapStartInFlight() && force !== true) return;
  const modalEl = document.getElementById('wrapModal');
  modalEl.classList.remove('open');
  // #3282 (BROWSER-4 M1) — a closed dialog is only transparent
  // (session.css hides .modal-backdrop with opacity and pointer-events, not
  // display), so without inert its controls stayed in the Tab order and Tab
  // from the non-modal wrap drawer landed in an invisible Release select.
  // Reached only past the in-flight refusal above, so a refused close stays live.
  modalEl.inert = true;
  // #3282 (Rule #495 QA) — focus goes back to what opened the dialog, when it
  // is still on the page to take it.
  const back = modalEl.tcWrapReturnFocus;
  modalEl.tcWrapReturnFocus = null;
  if (back && back.isConnected !== false && typeof back.focus === 'function') back.focus();
}

/**
 * The wrap dialog's controls the keyboard can reach right now, in order:
 * enabled and rendered (a hidden group, such as Version bump while Release is
 * not Cut, has no client rects). Read at each keypress, because the password
 * guard enables its field only once the dialog is open.
 *
 * @param {HTMLElement} modalEl - `#wrapModal`.
 * @returns {HTMLElement[]}
 */
function wrapModalFocusables(modalEl) {
  const selector = 'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])';
  return Array.from(modalEl.querySelectorAll(selector))
    .filter((el) => !el.disabled && el.getClientRects().length > 0);
}

/**
 * Keyboard for the open wrap dialog (#3282, Rule #495 QA): Escape closes it,
 * through `closeWrapModal`, which still refuses while a wrap is starting; Tab
 * and Shift+Tab cycle through the dialog's own controls and never reach the
 * page behind it, which `aria-modal` already tells assistive tech is inert.
 * Bound on the document, so a key pressed while focus sits on the dialog
 * itself, or has slipped outside it, is still answered.
 *
 * @param {KeyboardEvent} e
 */
function onWrapModalKeydown(e) {
  const modalEl = document.getElementById('wrapModal');
  if (!modalEl || !modalEl.classList.contains('open')) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeWrapModal();
    return;
  }
  if (e.key !== 'Tab') return;
  const controls = wrapModalFocusables(modalEl);
  e.preventDefault();
  if (controls.length === 0) return;
  const at = controls.indexOf(document.activeElement);
  const next = e.shiftKey
    ? (at <= 0 ? controls.length - 1 : at - 1)
    : (at === -1 || at === controls.length - 1 ? 0 : at + 1);
  controls[next].focus();
}

/**
 * Confirm and start a wrap.
 *
 * The POST answers 202 with the run's id as soon as the server claims it; from
 * there the wrap-run controller follows the run (stream, then status poll if
 * the stream is lost) and the drawer paints its progress and its report.
 */
async function confirmWrap() {
  // Re-entrancy guard: a double-click must not fire two wraps. The server's
  // single-flight would refuse the second, but the modal should never ask.
  if (window.tcWrapRunController.isBusy(wrapRunState())) return;
  if (wrapModalNeedsStrandedConfirm()) return;
  // #3282 (Rule #495 QA) — isBusy cannot see a confirm still waiting on the
  // release-mode re-read below: two activations in one tick both passed it
  // and sent two POSTs. Claim the button before the first await; a button
  // already disabled means a confirm is under way (or the stranded list is
  // unconfirmed, refused just above), so this one stands down.
  const confirmBtn = document.getElementById('wrapConfirmBtn');
  if (confirmBtn.disabled === true) return;
  confirmBtn.disabled = true;
  // PRR-B M1 — and mark the start pending, which wrapStartInFlight reports, so
  // Escape, Cancel or the backdrop cannot close the dialog while this confirm
  // can still go on to POST.
  const modalEl = document.getElementById('wrapModal');
  if (modalEl) modalEl.tcWrapConfirmPending = true;
  // Cancel would be refused while pending (closeWrapModal), so it must not
  // look actionable either.
  const cancelBtn = document.getElementById('wrapCancelBtn');
  if (cancelBtn) cancelBtn.disabled = true;

  // Until the start below is dispatched, this confirm holds the button and the
  // pending mark; any way out before then (mode changed, a run already
  // followed, a throw) hands both back. From the start on, the controller's
  // `starting` phase holds the dialog and the POST's own finally the button.
  let startDispatched = false;
  try {
    // Fresh wrap — drop any ai-content skips accumulated by a prior wrap's
    // retries (#328) so they don't leak into this run.
    // #1492: the release control must show the mode the server will use. If it
    // changed since the modal opened, stop here so the operator sees the right
    // choices before anything is sent.
    if (await refreshWrapReleaseMode()) {
      const errEl = document.getElementById('wrapError');
      errEl.textContent = `This project's release mode is now ${sessionState.project?.releaseMode ?? sessionState.wrapReleaseMode}. Check Release, then press Wrap again.`;
      errEl.classList.remove('hidden');
      return;
    }
    // A run this page follows may have started while the mode was re-read.
    if (window.tcWrapRunController.isBusy(wrapRunState())) return;

    wrapSkippedAiSteps = {};
    wrapPathDecisions = {};
    wrapPathDecisionBasis = {};
    wrapSkipPreflight = false;
    wrapUntrackState = '';
    // #1540: the stranded wraps confirmed in this modal, if any. Kept for every
    // Retry of this wrap, like the choices above.
    wrapProceedPastStranded = Array.isArray(wrapModalStrandedItems) ? tcStrandedKeys(wrapModalStrandedItems) : [];
    // #1558: kept for every Retry of this wrap, like the choices above.
    const keepEl = document.getElementById('wrapKeepRunning');
    wrapKeepRunning = Boolean(keepEl && keepEl.checked);
    // #3282 — automated unless Advanced manual is ticked; kept for every Retry.
    const advancedEl = document.getElementById('wrapAdvancedManual');
    wrapAutoMode = !(advancedEl && advancedEl.checked === true);
    const pw = document.getElementById('wrapPassword').value;
    // #540 ask-mode — capture the operator's bump-level choice up front, before
    // version-bump runs. Empty string keeps the CHANGELOG heuristic. Threaded as
    // `options.bumpLevel`, which version-bump honors (or skips-loudly on invalid).
    // #1492 — the Release choice rides with it. Both are read only while their
    // controls are shown, so a hidden control can't send a stale value.
    const releaseGroup = document.getElementById('wrapReleaseGroup');
    const releaseEl = document.getElementById('wrapRelease');
    wrapReleaseChoice = releaseEl && releaseGroup && !releaseGroup.classList.contains('hidden') ? releaseEl.value : '';
    const bumpEl = document.getElementById('wrapBumpLevel');
    wrapBumpLevel = bumpEl && wrapReleaseChoice === 'cut' ? bumpEl.value : '';
    const body = {};
    if (pw) body.password = pw;
    // Assembled through the SAME pure helper the retry path uses, so the initial
    // wrap and every retry can't drift on how an option is shaped (notably: Auto
    // must send no bumpLevel or release at all — version-bump treats an
    // out-of-set value as a reason to skip rather than following the mode).
    const initialOptions = window.tcWrapDrawerHelpers.collectOptionsFromAccessors({
      release: () => wrapReleaseChoice,
      bumpLevel: () => wrapBumpLevel,
      proceedPastStranded: () => wrapProceedPastStranded,
      keepSessionRunning: () => wrapKeepRunning,
      auto: () => wrapAutoMode,
      // #2156 (A461-R3) — initial POST only; retryWrap does not pass this, so the pause never loops.
      reviewSessionFiles: () => { const el = document.getElementById('wrapReviewFiles'); return Boolean(el && el.checked); }
    });
    if (Object.keys(initialOptions).length > 0) body.options = initialOptions;

    // Lock the modal into a "Wrapping…" state while the POST is out. Restored in
    // `finally` so a refused wrap never leaves the modal stuck. No timers — the
    // state tracks the request lifecycle (feedback: no timer-driven UI lifecycle).
    const priorLabel = confirmBtn.textContent;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    confirmBtn.textContent = 'Wrapping…';
    document.getElementById('wrapError').classList.add('hidden');

    // Replayed on every retry: the wrap endpoint enforces deleteProtected on each
    // call (M1). Cleared when the controller returns to idle.
    currentWrapPassword = pw;
    dispatchWrapRun({ type: 'start', retry: false });
    startDispatched = true;
    if (modalEl) modalEl.tcWrapConfirmPending = false;
    try {
      const following = await postWrap(body);
      if (following) {
        closeWrapModal(true);
        return;
      }
      // #1540: stranded wraps hold the wrap. List them and wait for the
      // operator's confirmation rather than showing a bare refusal.
      if (lastRefusedStrandedItems) {
        showWrapModalStranded(lastRefusedStrandedItems);
        return;
      }
      // Refused before any run was claimed — surface the server's reason inline
      // and let `finally` re-enable so the operator can fix and retry.
      document.getElementById('wrapError').textContent = wrapRunState().error || 'Wrap failed.';
      document.getElementById('wrapError').classList.remove('hidden');
    } finally {
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      confirmBtn.textContent = priorLabel;
      // A refused wrap re-enables Wrap, except while listed stranded wraps
      // still wait for the operator's confirmation.
      if (wrapModalNeedsStrandedConfirm()) confirmBtn.disabled = true;
    }
  } finally {
    if (!startDispatched) {
      confirmBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
      if (modalEl) modalEl.tcWrapConfirmPending = false;
    }
  }
}

/**
 * POST a wrap and hand the controller what came back. Shared by the first wrap
 * and every Retry, so both follow a run the same way.
 *
 * A refused POST does NOT mean no wrap is running (#583): a 409 names a run
 * already in progress, and a request that died in transit may still have
 * claimed one. So before reporting a refusal it asks `/wrap/status`, and follows
 * a run that is running — or one that finished after this POST went out, which
 * is this POST's own run settling faster than its response arrived. Re-POSTing
 * blind is what re-fired every content step in the 2026-07-16 incident.
 *
 * @param {object} body - `{password?, options?}`
 * @returns {Promise<boolean>} True when a run is now being followed
 */
async function postWrap(body) {
  const postedAt = Date.now();
  const data = await apiMutate(
    `/api/sessions/${encodeURIComponent(projectName)}/wrap`,
    'POST',
    body
  );
  lastRefusedStrandedItems = null;
  if (data && typeof data.runId === 'string') {
    dispatchWrapRun({ type: 'accepted', runId: data.runId });
    return true;
  }
  // Captured first: the probe below must not be able to overwrite the reason.
  const reason = api.lastError;
  if (api.lastErrorCode === 'STRANDED_WRAPS' && api.lastBody && Array.isArray(api.lastBody.items)) {
    lastRefusedStrandedItems = api.lastBody.items;
  }
  const status = await _probeWrapStatus(wrapStatusUrl());
  if (status && typeof status.runId === 'string' && (status.running === true
      || (status.result && typeof status.finishedAt === 'number' && status.finishedAt >= postedAt))) {
    // `follow`, not `accepted`: this page did not see that run start, so it is
    // not treated as a Retry of the report on screen.
    dispatchWrapRun({ type: 'follow', runId: status.runId });
    return true;
  }
  dispatchWrapRun({ type: 'refused', error: reason || 'Wrap failed.' });
  return false;
}

// ── Wrap Pipeline Drawer (#139 Chunk 10) ──

/**
 * Cached wrap password from the original `confirmWrap`. The wrap
 * endpoint enforces `deleteProtected` on every call (server.js
 * `checkDeletePassword`), so retries must include the same password
 * the initial POST authenticated with. Cleared on drawer close.
 * @type {string}
 */
let currentWrapPassword = '';

/**
 * Last pipeline result rendered into the drawer. Retained so the "Copy
 * report" button can serialize the full report on demand (#268). Cleared
 * on drawer close.
 * @type {object|null}
 */
let currentWrapPipelineResult = null;

/**
 * Accumulated ai-content "Skip & note" overrides across retries (#328),
 * keyed by step id. The drawer only shows the currently-blocked step, but
 * the pipeline re-runs from step 0 on every retry — so an earlier content
 * step's skip must persist or it would re-block on the next attempt. Each
 * retry merges its checkbox state into this map and threads the whole map.
 * Reset when a fresh wrap starts (`confirmWrap`).
 * @type {Object<string, true>}
 */
let wrapSkippedAiSteps = {};

/**
 * Accumulated Include / Leave choices for uncommitted files the session did not
 * change (#1406), keyed by repo-relative path. Same reason as the skip map above:
 * every retry re-runs the pipeline from its first step. Reset when a fresh wrap
 * starts (`confirmWrap`).
 * @type {Object<string, string>}
 */
let wrapPathDecisions = {};
// #1868 — the upstream verdict each answer in `wrapPathDecisions` was given
// against, so the server can refuse to carry an Include past a change upstream.
let wrapPathDecisionBasis = {};

/**
 * #1229 — the operator chose "Wrap anyway" past a halting preflight during this
 * wrap. Kept across retries, because every retry re-runs the pipeline from
 * preflight, and a later step's block must not send the operator round the same
 * gate again. Reset by a new wrap from the modal.
 * @type {boolean}
 */
let wrapSkipPreflight = false;

/**
 * #1512 — the operator's answer to the offer to stop tracking TangleClaw state
 * (`approve` / `decline`, or `''` when not asked). Kept across retries for the
 * same reason as `wrapSkipPreflight`. Reset by a new wrap from the modal.
 * @type {string}
 */
let wrapUntrackState = '';

/**
 * #1540 — the stranded wraps (`{remote, branch, headSha}`) the operator chose to
 * wrap past. Kept across retries for the same reason as `wrapSkipPreflight`,
 * and sent as listed: the server matches each key exactly. Reset by a new wrap
 * from the modal.
 * @type {Array<object>}
 */
let wrapProceedPastStranded = [];

/**
 * #1558 — "Keep the session running", chosen in the wrap modal. Replayed on
 * every retry so a stopped run the operator answers keeps its answer, and reset
 * by a new wrap from the modal. #1708: null when this page never chose (it
 * follows a run started elsewhere): nothing is sent, and the server keeps what
 * it resolved for the run.
 * @type {boolean|null}
 */
let wrapKeepRunning = null;

/**
 * #3282 — this wrap runs in the one-click automated mode (`options.auto`):
 * true unless the operator ticked Advanced manual in the wrap modal. Replayed
 * on every retry, because the pipeline re-runs from its first step and a
 * manual re-run would newly ask about the files the automated run already
 * kept local. Reset by a new wrap from the modal; restored from the run's own
 * recorded options after a reload, and false for a run this page never saw
 * start with it.
 * @type {boolean}
 */
let wrapAutoMode = false;

/**
 * #1540 — the stranded wraps named by the last refused wrap POST, or null. The
 * modal and the drawer read it to show the list instead of a bare refusal.
 * @type {object[]|null}
 */
let lastRefusedStrandedItems = null;

/**
 * #1540 — the stranded wraps listed in the drawer after a refused Retry, which
 * its "Wrap anyway" box confirms. Null when the drawer shows none.
 * @type {object[]|null}
 */
let wrapDrawerStrandedItems = null;

/**
 * #540 ask-mode — the operator's chosen version-bump level (`patch`/`minor`/
 * `major`, or `''` for the CHANGELOG heuristic), captured from the wrap modal
 * at `confirmWrap`. Replayed on every retry because the pipeline re-runs from
 * step 0, so version-bump must see the same choice each attempt. Reset when a
 * fresh wrap starts.
 * @type {string}
 */
let wrapBumpLevel = '';

/**
 * #1492 — the operator's release decision for this wrap: `'cut'`, `'hold'`, or
 * `''` for Auto. Set from the wrap modal at `confirmWrap`, replaced by a Cut or
 * Hold answered in the drawer after version-bump halts, and replayed on every
 * retry because the pipeline re-runs from step 0. Reset when a fresh wrap starts.
 * @type {string}
 */
let wrapReleaseChoice = '';

/**
 * The pipeline's own status banner for the currently-rendered wrap (#638).
 * Retained so a release-state recheck composes against the pipeline's verdict
 * — a warning or error the pipeline reported must survive a green release
 * rather than being repainted as "shipped". Cleared on drawer close.
 * @type {{label: string, tone: string, detail: string|null}|null}
 */
let currentWrapBaseStatus = null;

/**
 * The status banner currently PAINTED in the drawer — the pipeline's own verdict
 * until the #638 release resolution (or a manual "Refresh status") repaints it to the
 * merged/pending/blocked outcome. Held so the copied report reflects what the
 * operator is looking at: without it, `buildReportText` re-derives the header from
 * the frozen pipeline result and reports "release pending" even after the PR merged
 * on screen, forcing the operator to share both the screenshot and the text.
 * @type {{label: string, tone: string, detail: string|null}|null}
 */
let currentWrapDisplayedStatus = null;

/**
 * Open the wrap drawer with a rendered pipeline result and wire its
 * action buttons for the current state (retry / done / close). A paint
 * primitive: the wrap-run controller decides when it runs.
 *
 * @param {object} pipelineResult - The run result's `pipelineResult`.
 * @param {{sessionOutcome?: (string|null), handoffPublication?: (object|null)}} [runContext] - What
 *   the run did to the session (#1558) and to its handoff (#1675), for the banner.
 */
function openWrapDrawer(pipelineResult, runContext) {
  currentWrapPipelineResult = pipelineResult;
  // Flag the open drawer so a concurrent session-ended poll doesn't start
  // the auto-redirect countdown and navigate the blocked report away (#268).
  sessionState.wrapDrawerOpen = true;
  // #583: the drawer can open AFTER handleSessionEnded already started its
  // countdown (a restored run, a late report) — the #268 rule is drawer-open ⇒
  // no auto-redirect, so a countdown already ticking is cancelled here.
  cancelEndedCountdown();
  renderWrapDrawer(pipelineResult, runContext);
  expandWrapDrawer();
  // v5.67.0 FEED-FORWARD 01 — a governed wrap (lib/governed-wrap.js) is a
  // cross-session/coordinator-initiated request against this PROJECT, not
  // necessarily started by this session's own manual wrap run; checked
  // every time the drawer opens since nothing pushes an event for "one
  // just started" yet. Guarded by `typeof` (never a direct call) because
  // several existing tests lift `openWrapDrawer` alone, by source text,
  // into a sandbox that never defines the rest of this file — safe in the
  // real page, where every function here loads together.
  if (typeof checkGovernedWrapProgress === 'function') checkGovernedWrapProgress();
  // v5.67.0 FEED-FORWARD 01 — the chunk-boundary lookup widget; idempotent
  // (only builds its DOM once per drawer lifetime, same as the governed-wrap
  // container above). Same guard, same reason.
  if (typeof _chunkBoundaryLookupContainer === 'function') _chunkBoundaryLookupContainer();
}

/**
 * The container the governed-wrap progress bar renders into, created once
 * inside the drawer body — not in `session.html` (outside this car's
 * authorized envelope), so built the same way `history-drawer.js`'s own
 * dynamically-inserted sections are: an element this file creates and
 * owns, never a markup change to a file it cannot touch.
 * @returns {HTMLElement|null}
 */
function _governedWrapProgressContainer() {
  const body = document.getElementById('wrapDrawerBody');
  if (!body) return null;
  let el = document.getElementById('wrapDrawerGovernedProgress');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wrapDrawerGovernedProgress';
    el.className = 'wrap-drawer-governed-progress hidden';
    el.setAttribute('aria-live', 'polite');
    // Right after the status banner and its docs-parity note, ahead of the
    // step list: a governed wrap in progress is top-of-mind information,
    // the same reason the docs-parity control sits there.
    const status = document.getElementById('wrapDrawerStatus');
    if (status && status.nextSibling) body.insertBefore(el, status.nextSibling);
    else body.appendChild(el);
  }
  return el;
}

/**
 * The container the chunk-boundary status lookup renders into, created once
 * inside the drawer body — same reason and pattern as
 * {@link _governedWrapProgressContainer}.
 *
 * `fetchChunkBoundaryStatus` needs an `assignmentId`/`chunkNumber` pair this
 * page has no live source for: a session does not carry its own Chunk-
 * Boundary Protocol identity anywhere this file (or `wrap-drawer.js`) can
 * read it from, and the route that would need to start exposing one
 * (`lib/routes/sessions.js`) is outside this car's authorized envelope.
 * Rather than fabricate that pairing, this is an explicit, operator-entered
 * lookup — a real call site with real input, not invented data standing in
 * for a session-identity field that does not exist yet.
 * @returns {HTMLElement|null}
 */
function _chunkBoundaryLookupContainer() {
  const body = document.getElementById('wrapDrawerBody');
  if (!body) return null;
  let el = document.getElementById('wrapDrawerChunkBoundaryLookup');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wrapDrawerChunkBoundaryLookup';
    el.className = 'wrap-drawer-chunk-boundary-lookup';
    el.innerHTML = `
      <details>
        <summary>Check a chunk-boundary receipt</summary>
        <input type="text" id="wrapDrawerCbAssignmentId" placeholder="Assignment id">
        <input type="number" id="wrapDrawerCbChunkNumber" placeholder="Chunk #" min="1">
        <button type="button" id="wrapDrawerCbCheckBtn">Check</button>
        <span id="wrapDrawerCbResult"></span>
      </details>`;
    body.appendChild(el);
    const btn = document.getElementById('wrapDrawerCbCheckBtn');
    if (btn) btn.addEventListener('click', _checkChunkBoundaryLookup);
  }
  return el;
}

/**
 * Handle a click on the chunk-boundary lookup's Check button: read the two
 * operator-entered fields, fetch the real receipt, and render its badge
 * (#1889/#2070 Slice 3, v5.67.0 FEED-FORWARD 01).
 * @returns {Promise<void>}
 */
async function _checkChunkBoundaryLookup() {
  const resultEl = document.getElementById('wrapDrawerCbResult');
  if (!resultEl) return;
  if (typeof window.fetchChunkBoundaryStatus !== 'function' || typeof window.renderChunkBoundaryBadge !== 'function') return;
  const assignmentId = (document.getElementById('wrapDrawerCbAssignmentId') || {}).value || '';
  const chunkNumberRaw = (document.getElementById('wrapDrawerCbChunkNumber') || {}).value || '';
  const chunkNumber = parseInt(chunkNumberRaw, 10);
  if (!assignmentId.trim() || !Number.isInteger(chunkNumber) || chunkNumber < 1) {
    resultEl.textContent = 'Enter an assignment id and a chunk number.';
    return;
  }
  resultEl.textContent = 'Checking…';
  const statusSurface = await window.fetchChunkBoundaryStatus(projectName, assignmentId.trim(), chunkNumber);
  resultEl.innerHTML = statusSurface ? window.renderChunkBoundaryBadge(statusSurface) : '';
  if (!statusSurface) resultEl.textContent = 'No receipt found.';
}

/**
 * Depth of overlapping {@link _beginGovernedWrap404Silence}/
 * {@link _endGovernedWrap404Silence} pairs currently live (#3679 PRR-A
 * Round 1 BLOCKING 2). `0` means `console.error` is the true, unpatched
 * original.
 * @type {number}
 */
let _governedWrap404SilenceDepth = 0;

/**
 * The genuinely original `console.error`, captured only once — on the
 * FIRST (outermost) call while depth is `0` — never a sibling call's own
 * wrapper. `null` whenever depth is `0`.
 * @type {(Function|null)}
 */
let _governedWrap404RealConsoleError = null;

/**
 * Start silencing `console.error` for `url`'s own expected `NOT_FOUND`
 * refusal (#3679), ref-counted so overlapping callers share one install.
 * The naive capture-then-restore version this replaces broke under
 * overlap: if call B started before call A settled, B's own "the real
 * console.error" was actually A's still-installed wrapper, and whichever
 * of the two settled LAST restored to that wrapper, not the true
 * original — stranding it permanently (PRR-A Round 1 BLOCKING 2, caught
 * before any regression test proved it, on review). Depth-counting fixes
 * this for ANY overlap or settle order: only the call that takes depth
 * 0->1 installs (capturing the true original exactly once), and only the
 * call that takes depth 1->0 restores it.
 * @param {string} url
 */
function _beginGovernedWrap404Silence(url) {
  if (_governedWrap404SilenceDepth === 0) {
    _governedWrap404RealConsoleError = console.error;
    console.error = (...args) => {
      const msg = args[0];
      if (typeof msg === 'string' && msg.includes(url) && msg.includes('(NOT_FOUND)')) return;
      _governedWrap404RealConsoleError.apply(console, args);
    };
  }
  _governedWrap404SilenceDepth += 1;
}

/**
 * Pairs with {@link _beginGovernedWrap404Silence} — call once per matching
 * begin, in a `finally`, regardless of overlap or settle order.
 */
function _endGovernedWrap404Silence() {
  _governedWrap404SilenceDepth -= 1;
  if (_governedWrap404SilenceDepth === 0) {
    console.error = _governedWrap404RealConsoleError;
    _governedWrap404RealConsoleError = null;
  }
}

/**
 * Check for an open governed-wrap request against this project and, if one
 * exists and has not reached a terminal stage, render its progress bar and
 * open its live stream (#2837/#2072 Slice 2, v5.67.0 FEED-FORWARD 01).
 * Best-effort: a page that has not loaded governed-wrap-ui.js, or a read
 * that 404s (the common case — no open request), leaves the container
 * hidden with nothing streamed. The 404 itself is never logged (#3679):
 * `api()` (`public/api-helper.js`, out of this car's file scope, and
 * shared by every other caller on the page, which still want its logging
 * for a genuine failure) unconditionally `console.error`s any non-ok
 * response, but "no open governed-wrap request" is this endpoint's normal
 * empty state, not an error — every manual wrap logged one for nothing.
 * Silenced via {@link _beginGovernedWrap404Silence}/
 * {@link _endGovernedWrap404Silence}, guarded by `typeof` (not called
 * directly) because `test/governed-wrap-ui.test.js` lifts this function
 * alone, by source text, into a sandbox that never defines them — safe in
 * the real page, where every function here loads together (same
 * established pattern as `openWrapDrawer`'s own guard on
 * `checkGovernedWrapProgress`, above).
 * @returns {Promise<void>}
 */
async function checkGovernedWrapProgress() {
  if (currentGovernedWrapStream) {
    currentGovernedWrapStream.close();
    currentGovernedWrapStream = null;
  }
  const container = _governedWrapProgressContainer();
  if (!container || typeof window.renderGovernedWrapProgressBar !== 'function'
    || typeof window.startGovernedWrapProgressStream !== 'function') {
    return;
  }
  const governedWrapUrl = `/api/sessions/${encodeURIComponent(projectName)}/governed-wrap`;
  let data;
  if (typeof _beginGovernedWrap404Silence === 'function') _beginGovernedWrap404Silence(governedWrapUrl);
  try {
    data = await api(governedWrapUrl);
  } finally {
    if (typeof _endGovernedWrap404Silence === 'function') _endGovernedWrap404Silence();
  }
  const request = data && data.ok ? data.request : null;
  // `_view` (lib/governed-wrap.js) serializes the id as `requestId`, never `id`.
  const requestId = request && (request.requestId || request.id);
  const stage = request ? _governedWrapStageForState(request.state) : null;
  if (!requestId || stage === 'completed' || stage === 'failed') {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }
  container.classList.remove('hidden');
  container.innerHTML = window.renderGovernedWrapProgressBar(stage);
  const streamUrl = `/api/sessions/${encodeURIComponent(projectName)}/governed-wrap/${encodeURIComponent(requestId)}/stream`;
  currentGovernedWrapStream = window.startGovernedWrapProgressStream(streamUrl, (streamStage) => {
    container.innerHTML = window.renderGovernedWrapProgressBar(streamStage);
    if (streamStage === 'completed' || streamStage === 'failed') {
      if (currentGovernedWrapStream) { currentGovernedWrapStream.close(); currentGovernedWrapStream = null; }
    }
  });
}

/**
 * Coarsen a governed-wrap request's own lifecycle state to one of
 * `GOVERNED_WRAP_PROGRESS_STAGES` (A-Gate Round 1, PR #2913) — mirroring
 * `lib/governed-wrap.js#_stageForRequestState` exactly, a private,
 * unexported function. Duplicated here the same way
 * `public/governed-wrap-ui.js` already duplicates the server's
 * `PROGRESS_STAGES` values themselves: a browser script cannot `require()`
 * a `lib/` module, and this car's envelope has no shared-vocabulary file to
 * hold one instead.
 * @param {string} state - One of `lib/governed-wrap.js`'s `STATES` values
 *   (`awaiting_decision`, `ready`, `needs_operator`, `executing`,
 *   `completed`, `stale`, `expired`, `cancelled`).
 * @returns {string} One of `GOVERNED_WRAP_PROGRESS_STAGES`.
 */
function _governedWrapStageForState(state) {
  switch (state) {
    case 'awaiting_decision': return 'preflight';
    case 'ready':
    case 'needs_operator': return 'decision-validated';
    case 'executing': return 'pipeline-running';
    case 'completed': return 'completed';
    // stale, expired, cancelled: none of them ever claimed a run, or the run
    // they claimed is no longer this decision's to report on -- failed, not
    // completed, because this governed-wrap request itself did not finish.
    default: return 'failed';
  }
}

/**
 * The operator finished with the run (Close, Cancel, Done). A run still in
 * progress keeps being followed and re-opens the popover with its report; a
 * finished one is let go.
 */
function closeWrapDrawer() {
  const before = wrapRunState();
  // A popover open with nothing followed (the controller saw no change) is still
  // closed; otherwise the controller's own effect closes it.
  if (dispatchWrapRun({ type: 'dismiss' }) === before) hideWrapDrawer();
}


/**
 * The operator toggled the popover closed (×, Escape, the Wrap button) to see the
 * terminal. Nothing is let go: the Wrap button opens it again on the same run.
 */
function collapseWrapPopover() {
  const before = wrapRunState();
  if (dispatchWrapRun({ type: 'hide' }) === before) hideWrapDrawer();
}

/**
 * The Wrap button: with a run to show, it opens or closes the popover; with
 * none, it opens the wrap modal.
 */
function onWrapButtonClick() {
  const view = window.tcWrapDrawerHelpers.wrapButtonView(wrapRunState(), wrapButtonContext());
  if (view.mode === 'confirm') {
    openWrapModal();
    return;
  }
  if (wrapRunState().visible) collapseWrapPopover();
  else dispatchWrapRun({ type: 'show' });
}

/**
 * The facts `wrapButtonView` needs from outside the controller.
 * @returns {{nowMs: number, sessionEnded: boolean}}
 */
function wrapButtonContext() {
  // A completed wrap ends the session, so `ended` covers both.
  return { nowMs: Date.now(), sessionEnded: Boolean(sessionState.ended) };
}

/**
 * Paint the Wrap button from the run it is the surface of: label, accessible
 * name, amber when a step runs slow, and whether the popover is open.
 * A paint primitive — the controller's effects and the clock tick call it.
 */
function paintWrapButton() {
  const btn = document.getElementById('wrapBtn');
  if (!btn || !window.tcWrapDrawerHelpers) return;
  const run = wrapRunState();
  const view = window.tcWrapDrawerHelpers.wrapButtonView(run, wrapButtonContext());
  if (btn.textContent !== view.label) btn.textContent = view.label;
  btn.setAttribute('aria-label', view.ariaLabel);
  btn.disabled = view.disabled;
  btn.classList.toggle('btn-wrap--active', view.mode === 'toggle');
  btn.classList.toggle('btn-wrap--slow', view.slow);
  if (view.mode === 'toggle') btn.setAttribute('aria-expanded', String(Boolean(run.visible)));
  else btn.removeAttribute('aria-expanded');
}

/**
 * Show the popover without re-rendering it. A paint primitive.
 */
function expandWrapDrawer() {
  const drawer = document.getElementById('wrapDrawer');
  // Anchor under the Wrap button: the banner wraps to more rows on narrower
  // screens, so its height is read rather than assumed. The phone sheet ignores it.
  const btn = document.getElementById('wrapBtn');
  if (btn && btn.getBoundingClientRect && drawer.style) {
    const box = btn.getBoundingClientRect();
    if (box.bottom > 0) {
      drawer.style.setProperty('--wrap-popover-top', `${Math.round(box.bottom + 6)}px`);
      drawer.style.setProperty('--wrap-popover-right', `${Math.max(16, Math.round(window.innerWidth - box.right))}px`);
    }
  }
  drawer.classList.add('open');
}

/**
 * Close the popover but keep what it shows, so re-opening it restores the same
 * report with the operator's choices in its widgets. A paint primitive.
 */
function collapseWrapDrawer() {
  document.getElementById('wrapDrawer').classList.remove('open');
}

/**
 * Hide the drawer and clear the state its last render retained. A paint
 * primitive: the controller's effects call it.
 */
function hideWrapDrawer() {
  document.getElementById('wrapDrawer').classList.remove('open');
  const skipRoll = document.getElementById('wrapDrawerSkipRoll');
  if (skipRoll) { skipRoll.innerHTML = ''; skipRoll.classList.add('hidden'); }
  currentWrapPipelineResult = null;
  currentWrapBaseStatus = null;
  currentWrapDisplayedStatus = null;
  sessionState.wrapDrawerOpen = false;
}

/**
 * Copy the full wrap report (status + every step's output) to the
 * clipboard so the operator can paste it into an issue or share it. The
 * blocked report is the operator's primary source of truth for why a wrap
 * halted, so it must be capturable, not just readable (#268).
 */
async function copyWrapReport() {
  if (!currentWrapPipelineResult || !window.tcWrapDrawerHelpers) return;
  // Pass the currently-painted banner so the report header reflects the resolved
  // release outcome (PR merged / pending / blocked), not the frozen pipeline verdict.
  const text = window.tcWrapDrawerHelpers.buildReportText(
    currentWrapPipelineResult, currentWrapDisplayedStatus
  );
  const toast = document.getElementById('toast');
  const flash = (msg, cls) => {
    if (!toast) return;
    toast.textContent = msg;
    toast.className = `toast ${cls} visible`;
    setTimeout(() => { toast.classList.remove('visible'); }, 3000);
  };
  const ok = await tcCopyToClipboard(text);
  flash(
    ok ? 'Wrap report copied to clipboard' : 'Could not copy — select the report text manually',
    ok ? 'toast-ok' : 'toast-warn'
  );
}

/**
 * Paint the wrap-drawer status banner from a `{label, tone, detail}` view-model
 * — factored out so the #638 release-state resolution can repaint it in place.
 * When a wrap PR is passed, an optional "Refresh status" button is appended so
 * the operator can re-probe the merge outcome on demand (explicit action, no
 * timer). It is a read-only poll, never what ships the release — armed
 * auto-merge lands the PR server-side with no click (#700).
 *
 * @param {{label: string, tone: string, detail: string|null}} status - The banner to paint.
 * @param {{prUrl: string|null, armed?: boolean}|null} [prForRecheck] - Wrap PR to
 *   offer a status refresh for; `armed` gates the tooltip's "no action needed" copy.
 * @param {{label: string, tone: string, detail: string|null}|null} [baseStatus] - The
 *   PIPELINE's own verdict, carried through to the recheck handler so every
 *   re-probe composes against it rather than against the currently-painted
 *   banner. Without it, repeated rechecks would compound release banners and a
 *   pipeline warning could be lost behind a green release.
 */
function paintWrapStatus(status, prForRecheck, baseStatus) {
  // Mirror the painted banner so the copied report matches what's on screen. This
  // is the primary paint path (initial verdict, the #638 release resolution, a
  // manual "Refresh status"); the error and notice paths below paint the same
  // element directly and update this mirror themselves, so the report never lags
  // any state the banner can show.
  currentWrapDisplayedStatus = status;
  const statusEl = document.getElementById('wrapDrawerStatus');
  statusEl.className = `wrap-drawer-status wrap-drawer-status--${status.tone}`;
  statusEl.innerHTML = '';
  const label = document.createElement('span');
  label.textContent = status.label;
  statusEl.appendChild(label);
  if (prForRecheck && prForRecheck.prUrl) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wrap-drawer-recheck';
    // #700 — "Refresh status", not "Recheck release": this is a read-only re-poll
    // of the merge outcome, never the thing that ships the release. Armed
    // auto-merge lands the PR server-side with no click, so an imperative
    // "Recheck release" label wrongly trained operators that a manual step
    // remained (they closed the drawer thinking they'd skipped shipping).
    btn.textContent = 'Refresh status';
    // The tooltip's "no action needed" claim is arming-dependent, exactly like
    // the banner copy: an UNARMED wrap PR (release-not-armed, or an unarmed
    // pending) can still need a manual merge, so promising "it lands on its own"
    // there would re-create #700 inverted. Thread `pr.armed` so the reassurance
    // only appears when it is true; otherwise the neutral pre-#700 wording.
    btn.title = prForRecheck.armed
      ? 'Optional — re-query GitHub for this wrap PR’s merge outcome. The release lands on its own when checks pass; you don’t need to click this.'
      : 'Re-query GitHub for this wrap PR’s merge outcome.';
    // Pass the ORIGINAL pipeline status, not the currently-painted one, so
    // repeated rechecks compose against the pipeline's own verdict rather than
    // compounding a previous release banner.
    btn.addEventListener('click', () => resolveWrapPrStatus(prForRecheck, btn, baseStatus));
    statusEl.appendChild(btn);
  }
  if (status.detail) {
    const detail = document.createElement('span');
    detail.className = 'wrap-drawer-status-detail';
    detail.textContent = status.detail;
    statusEl.appendChild(detail);
  }
}

/**
 * #638 — resolve the wrap PR's live merge outcome and repaint the banner so a
 * blocked release (a red required check) never lingers as "success". Read-only;
 * on a network/api error the provisional banner is left untouched (honest
 * "not confirmed" beats a wrong claim). The recheck button stays available
 * unless the release is confirmed merged.
 *
 * @param {{prUrl: string|null}} pr - Wrap PR handle from `wrapPrInfo`.
 * @param {HTMLButtonElement|null} btn - The recheck button, disabled while in flight.
 * @param {{label: string, tone: string, detail: string|null}|null} [baseStatus] - The
 *   pipeline's own verdict to compose the release outcome against, so a warning
 *   or error the pipeline reported survives a green release. Falls back to
 *   `currentWrapBaseStatus` (the rendered wrap's verdict) when omitted.
 */
async function resolveWrapPrStatus(pr, btn, baseStatus) {
  if (!pr || !pr.prUrl || !window.tcWrapDrawerHelpers) return;
  if (btn) btn.disabled = true;
  const data = await api(
    `/api/sessions/${encodeURIComponent(projectName)}/wrap/pr-status?url=${encodeURIComponent(pr.prUrl)}`
  );
  if (btn) btn.disabled = false;
  if (!data || typeof data.outcome !== 'string') return; // leave provisional as-is
  // Compose rather than replace: a pipeline-level warning/error must survive a
  // green release, or the probe would repaint a problem wrap as "shipped".
  const banner = window.tcWrapDrawerHelpers.composeReleaseBanner(
    baseStatus || currentWrapBaseStatus,
    data
  );
  paintWrapStatus(banner, data.outcome === 'merged' ? null : pr, baseStatus || currentWrapBaseStatus);
  _renderDocsParityDismissControl(pr, data.docsParity, btn, baseStatus);
}

/**
 * Render the docs-parity dismissal control (#533, #2886 I-Gate R1 Round 2)
 * and bind its button, when `GET /wrap/pr-status`'s probe fired the signal.
 * Hidden (and unbound) otherwise — `tcWrapDrawerHelpers.renderDocsParityControl`
 * is the pure render half; this is the live half, the same split
 * `composeReleaseBanner`/`paintWrapStatus` already draw for the release banner.
 * @param {{prUrl: string}} pr - Wrap PR handle, for the dismiss POST's own `url`.
 * @param {{signal?: boolean, reason?: string}|null} docsParity - From `GET /wrap/pr-status`.
 * @param {HTMLButtonElement|null} recheckBtn - Passed through to the re-probe after a successful dismiss.
 * @param {object} [baseStatus] - Passed through to the re-probe after a successful dismiss.
 */
function _renderDocsParityDismissControl(pr, docsParity, recheckBtn, baseStatus) {
  const container = document.getElementById('wrapDrawerDocsParity');
  if (!container || !window.tcWrapDrawerHelpers) return;
  const shown = window.tcWrapDrawerHelpers.renderDocsParityControl(container, docsParity, esc);
  if (!shown) return;
  const dismissBtn = document.getElementById('wrapDrawerDocsParityDismissBtn');
  if (!dismissBtn) return;
  const reasonInput = document.getElementById('wrapDrawerDocsParityReason');
  const errEl = document.getElementById('wrapDrawerDocsParityError');
  dismissBtn.addEventListener('click', async () => {
    const reason = reasonInput ? reasonInput.value.trim() : '';
    if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }
    if (!reason) {
      if (errEl) { errEl.textContent = 'A reason is required.'; errEl.classList.remove('hidden'); }
      return;
    }
    dismissBtn.disabled = true;
    const result = await apiMutate(
      `/api/sessions/${encodeURIComponent(projectName)}/wrap/docs-parity/dismiss`, 'POST', { url: pr.prUrl, reason }
    );
    dismissBtn.disabled = false;
    if (!result || result.dismissed !== true) {
      if (errEl) { errEl.textContent = api.lastError || 'Could not dismiss.'; errEl.classList.remove('hidden'); }
      return;
    }
    // Re-probe rather than hide locally: the signal clears for real only once
    // the next GET /wrap/pr-status reads the PR body this dismissal just
    // edited, the same honesty resolveWrapPrStatus's own banner compose keeps.
    await resolveWrapPrStatus(pr, recheckBtn, baseStatus);
  });
}

/**
 * #571 item 4 — render the honest skip rollup under the status banner. Hidden
 * when nothing was skipped; otherwise "Skipped N of M steps" with each skip's
 * reason, so a silently-inert wrap reads as inert rather than green.
 *
 * @param {object} pipelineResult
 */
function renderSkipRoll(pipelineResult) {
  const el = document.getElementById('wrapDrawerSkipRoll');
  if (!el) return;
  const H = window.tcWrapDrawerHelpers;
  const roll = H.summarizeSkips(pipelineResult);
  el.innerHTML = '';
  if (roll.skipped === 0) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  const head = document.createElement('div');
  head.className = 'wrap-drawer-skiproll-head';
  head.textContent = `Skipped ${roll.skipped} of ${roll.total} steps:`;
  el.appendChild(head);
  const ul = document.createElement('ul');
  ul.className = 'wrap-drawer-skiproll-list';
  for (const s of roll.skips) {
    const li = document.createElement('li');
    li.textContent = `${H.KIND_LABELS[s.kind] || s.kind} (${s.id}) — ${s.reason}`;
    ul.appendChild(li);
  }
  el.appendChild(ul);
}

/**
 * Render the drawer body from a pipeline result. Pure DOM mutation;
 * all shape-to-view-model decisions live in `tcWrapDrawerHelpers`.
 *
 * @param {object} pipelineResult
 * @param {{sessionOutcome?: (string|null), handoffPublication?: (object|null)}} [runContext] - What
 *   the run did to the session (#1558) and to its handoff (#1675).
 */
function renderWrapDrawer(pipelineResult, runContext) {
  const H = window.tcWrapDrawerHelpers;
  hideLiveSessionControls();
  const status = H.summarizePipelineStatus(pipelineResult, runContext);
  currentWrapBaseStatus = status;

  // Status banner (repaintable — the #638 release resolution repaints it).
  paintWrapStatus(status, status.pr, status);

  // #571 item 4 — honest skip rollup under the banner.
  renderSkipRoll(pipelineResult);

  // #1858 — a database the wrap withholds has no choice to carry; an earlier
  // Include for one must not ride every later Retry.
  H.pruneProtectedDecisions(wrapPathDecisions, pipelineResult);
  // #1868 — a file upstream already holds has no choice to carry, and an Include
  // given before upstream changed must be asked again, not resent.
  H.pruneUpstreamDecisions(wrapPathDecisions, wrapPathDecisionBasis, pipelineResult);

  // #638 — one automatic release-state resolution when the commit opened a wrap
  // PR. The pipeline returns before GitHub merges, so `summarizePipelineStatus`
  // paints "release pending"; this resolves it to merged/pending/blocked. A
  // single event-triggered fetch (not a repeating timer), with an optional
  // "Refresh status" button for re-polling — honoring the no-timer-driven-UI
  // rule (#98/#268).
  if (status.pr && status.pr.prUrl) resolveWrapPrStatus(status.pr, null, status);

  // Build all view-model rows once; both the step list and the
  // decision-widget loop consume the same array (N6 — avoid double-
  // computing per render and keep the helper a single source of truth).
  const results = Array.isArray(pipelineResult.results) ? pipelineResult.results : [];
  const rows = results.map((r) => ({
    row: H.buildStepRow(r, { blockedAt: pipelineResult.blockedAt }),
    raw: r
  }));

  // Step list
  const listEl = document.getElementById('wrapStepList');
  listEl.innerHTML = '';
  for (const { row } of rows) {
    listEl.appendChild(renderStepRow(row, { commitSha: pipelineResult.commitSha }));
  }

  // Decision widget — for the blocked step OR for any ok:true step
  // that surfaced a non-blocking warning (`output.warning`) OR a
  // pr-check with unresolved session-scoped PRs.
  const decisionEl = document.getElementById('wrapDrawerDecision');
  // Read before this render reveals it: the decision sits below every step in the
  // one scroll region (#1491), so it is brought into view when it first appears.
  const decisionWasHidden = decisionEl.classList.contains('hidden');
  decisionEl.innerHTML = '';
  let widgetRendered = false;
  let warningOnly = false;
  for (const { row, raw } of rows) {
    if (row.isBlocker) {
      const widget = H.decisionWidgetForBlockedStep(row);
      if (widget) {
        decisionEl.appendChild(renderDecisionWidget(widget));
        widgetRendered = true;
      }
      // #1406: a blocked session-files (or commit) step is waiting on Include /
      // Leave for uncommitted files the session did not change — the only way
      // past it, so the list renders here.
      const pathWidget = H.pathDecisionWidget(row, raw.output);
      if (pathWidget) {
        decisionEl.appendChild(renderPathDecisionWidget(pathWidget));
        widgetRendered = true;
      }
      // #1492: a version-bump halt is a release decision only the operator can
      // make — Cut or Hold is the only way past it.
      const releaseWidget = H.releaseDecisionWidget(row, raw.output);
      if (releaseWidget) {
        decisionEl.appendChild(renderReleaseDecisionWidget(releaseWidget));
        widgetRendered = true;
      }
      // #1512: session-files halted on the one-time offer to stop tracking
      // TangleClaw state — Stop tracking or Keep tracking is the way past it.
      const untrackWidget = H.untrackOfferWidget(row, raw.output);
      if (untrackWidget) {
        decisionEl.appendChild(renderUntrackOfferWidget(untrackWidget));
        widgetRendered = true;
      }
      // A blocked pr-check IS the unresolved-PR gate — its recovery
      // affordance is the per-PR resolution list, not the single-input
      // widget above, so it has to render here too. Without this the
      // gate would block with no way to answer it.
      if (row.kind === 'pr-check') {
        const prWidget = H.prCheckResolutionWidget(row, raw.output);
        if (prWidget) {
          decisionEl.appendChild(renderPrResolutionWidget(prWidget));
          widgetRendered = true;
        }
      }
      // Blocker takes precedence over anything later — the user must
      // address it before anything else matters.
      break;
    }
    if (row.kind === 'pr-check') {
      // An unblocked pr-check can still carry unresolved PRs (e.g. only
      // non-session-scoped ones, or a degraded probe) — offer resolution
      // without forcing it.
      const prWidget = H.prCheckResolutionWidget(row, raw.output);
      if (prWidget) {
        decisionEl.appendChild(renderPrResolutionWidget(prWidget));
        widgetRendered = true;
        warningOnly = true;
      }
    }
    if (row.kind === 'priming-roll') {
      // #428: a blocked priming-roll carrying candidate plans (multi
      // in-progress, can't auto-pick) gets an inline plan-picker. Its
      // "Set active plan" button persists `activePlan` on its own — so,
      // unlike pr-check, this does NOT set `warningOnly`: no whole-pipeline
      // Retry (which would double-commit a non-fatal block), just the
      // picker + Done. The pick sticks for the next wrap.
      const planWidget = H.planPickerWidget(row, raw.output);
      if (planWidget) {
        decisionEl.appendChild(renderPlanPickerWidget(planWidget));
        widgetRendered = true;
      }
    }
    if (row.kind === 'rule-proposal') {
      // #569: the wrap proposed rules from recurring learnings. Like the
      // plan-picker this widget performs per-rule API writes (approve/reject),
      // not a pipeline retry — so it does NOT set `warningOnly`: the step is
      // done, the decisions are independent of the wrap, and Done just closes.
      const rpWidget = H.ruleProposalWidget(row, raw.output);
      if (rpWidget) {
        decisionEl.appendChild(renderRuleProposalWidget(rpWidget));
        widgetRendered = true;
      }
    }
  }
  decisionEl.classList.toggle('hidden', !widgetRendered);
  // Only on first reveal, and `nearest`, so a later re-render never yanks the
  // operator's scroll position away from wherever they were reading.
  if (widgetRendered && decisionWasHidden) decisionEl.scrollIntoView({ block: 'nearest' });

  // Action buttons:
  // - Retry: visible whenever there's something actionable (blocker OR
  //   an unresolved widget). A retry on a warning-only state re-runs
  //   the whole pipeline, which produces a SECOND commit on top of the
  //   one that already landed — surfaced inline in the decision widget
  //   so the user can choose Done instead (M4).
  // - Done: visible on clean ok:true AND on warning-only state — the
  //   latter lets the user accept the warnings as-is without producing
  //   a second commit.
  // - Cancel/Close: always available.
  const retryBtn = document.getElementById('wrapDrawerRetryBtn');
  const doneBtn = document.getElementById('wrapDrawerDoneBtn');
  const cancelBtn = document.getElementById('wrapDrawerCancelBtn');
  const blocked = Boolean(pipelineResult.blockedAt);
  if (blocked) {
    retryBtn.classList.remove('hidden');
    doneBtn.classList.add('hidden');
    cancelBtn.textContent = 'Cancel';
  } else if (widgetRendered && warningOnly) {
    // ok:true + warnings: Retry re-runs (double commit if commit step
    // already landed); Done accepts current state as-is.
    retryBtn.classList.remove('hidden');
    doneBtn.classList.remove('hidden');
    cancelBtn.textContent = 'Close';
  } else {
    retryBtn.classList.add('hidden');
    doneBtn.classList.remove('hidden');
    cancelBtn.textContent = 'Close';
  }

  // #696: name the action honestly. When a "skip this step" box is ticked, Retry
  // re-runs the pipeline PAST the skipped step (skip-and-continue), so the button
  // must not keep reading "Retry" — which reads as re-attempting the step. Called
  // on every render so a fresh (unticked) drawer resets to "Retry".
  syncRetryLabel();
}

/**
 * Set the wrap drawer's action button to "Skip & continue" when a blocked-step
 * "skip this step" box is ticked, else "Retry" (#696). Retry-with-skip re-runs the
 * pipeline past the skipped step (`retryWrap` threads the skip through), so the
 * label has to say so. Covers the ai-content "Skip & note" box and the test-skip
 * box — both mean skip-and-proceed. No behavior change; label only.
 */
function syncRetryLabel() {
  const retryBtn = document.getElementById('wrapDrawerRetryBtn');
  if (!retryBtn) return;
  const decisionEl = document.getElementById('wrapDrawerDecision');
  const skipChecked = decisionEl && decisionEl.querySelector(
    'input[data-options-key="skipAiContent"]:checked, input[data-options-key="skipTests"]:checked, input[data-options-key="skipPreflight"]:checked'
  );
  const run = wrapRunState();
  const hb = run.phase === 'settled' && window.tcWrapDrawerHelpers
    ? window.tcWrapDrawerHelpers.handbackView(run.handback, { nowMs: Date.now() })
    : null;
  const handbackReady = Boolean(hb && hb.retryReady);
  retryBtn.textContent = window.tcWrapDrawerHelpers
    ? window.tcWrapDrawerHelpers.retryLabel({ skipChosen: Boolean(skipChecked), handbackReady })
    : (skipChecked ? 'Skip & continue' : 'Retry');
  retryBtn.classList.toggle('wrap-retry--ready', handbackReady && !skipChecked);
}

/**
 * Build a `<li>` for one pipeline step view-model.
 *
 * @param {object} row - From `tcWrapDrawerHelpers.buildStepRow`.
 * @returns {HTMLLIElement}
 */
function renderStepRow(row, ctx) {
  const li = document.createElement('li');
  li.className = 'wrap-step-row';
  if (row.isBlocker) li.classList.add('wrap-step-row--blocker');
  else if (row.warning) li.classList.add('wrap-step-row--warning');
  // #1515 — a step a Retry reuses from the halted attempt, so the Retry does not
  // read as the whole wrap starting over.
  if (row.reused) li.classList.add('wrap-step-row--reused');
  li.dataset.stepId = row.id;
  li.dataset.kind = row.kind;

  const main = document.createElement('div');
  main.className = 'wrap-step-main';

  const labelLine = document.createElement('span');
  labelLine.className = 'wrap-step-label';
  labelLine.textContent = `${row.kindLabel} — ${row.id}`;
  main.appendChild(labelLine);
  // Per-step help: a tap/click-toggle ⓘ that reveals an inline description.
  // MUST work on touch — iPhone Safari is the primary platform, where native
  // `title=`/`:hover` never fire — so the affordance toggles inline text on
  // click; `title` is kept only as a desktop hover bonus.
  if (row.kindTooltip) {
    const help = document.createElement('button');
    help.type = 'button';
    help.className = 'wrap-step-help';
    help.textContent = 'ⓘ';
    help.title = row.kindTooltip;
    help.setAttribute('aria-label', `What “${row.kindLabel}” does`);
    help.setAttribute('aria-expanded', 'false');

    const helpText = document.createElement('p');
    helpText.className = 'wrap-step-help-text';
    helpText.textContent = row.kindTooltip;
    helpText.hidden = true;

    help.addEventListener('click', () => {
      const show = helpText.hidden;
      helpText.hidden = !show;
      help.setAttribute('aria-expanded', String(show));
    });

    labelLine.appendChild(document.createTextNode(' '));
    labelLine.appendChild(help);
    main.appendChild(helpText);
  }

  if (row.detail) {
    const detailLine = document.createElement('span');
    detailLine.className = 'wrap-step-detail';
    detailLine.textContent = row.detail;
    main.appendChild(detailLine);
  }

  // #1858 — the record of what the wrap committed, kept local and withheld.
  if (row.manifest) {
    const manifestEl = renderManifest(row.manifest, 'What this wrap did with the uncommitted files');
    if (manifestEl) main.appendChild(manifestEl);
  }

  // #2156 (A461-R3) — Keep-local affordance: only shown in the settled drawer before commit.
  // ctx is { commitSha } from renderWrapDrawer. renderLiveWrapDrawer calls without ctx,
  // so the condition is ctx && !ctx.commitSha (not !ctx || !ctx.commitSha): live callers
  // get no controls; post-commit settled callers get none either (commitSha is set).
  if (row.keepLocalControls && row.keepLocalControls.length > 0 && ctx && !ctx.commitSha) {
    main.appendChild(buildKeepLocalControls(row.keepLocalControls, { showConfirmBtn: true }));
  }

  if (row.blockers && row.blockers.length > 0) {
    const blockersLine = document.createElement('span');
    blockersLine.className = 'wrap-step-blockers';
    blockersLine.textContent = row.blockers.join('; ');
    main.appendChild(blockersLine);
  }

  // The fix handed back to the session (#1312): "Fixing in the session · 0:42",
  // then whether it is done. Outside "How to fix this" so it shows while that is
  // collapsed; `paintHandback` fills it.
  if (row.agentResolvable) {
    const handbackLine = document.createElement('span');
    handbackLine.className = 'wrap-step-handback-status';
    handbackLine.setAttribute('aria-live', 'polite');
    handbackLine.hidden = true;
    main.appendChild(handbackLine);
  }

  // "How to fix this" — handler-supplied remediation for a blocked step
  // (#223). Collapsible <details> so it doesn't crowd the row but is one
  // click from the operator. Absent remediation → nothing rendered, the
  // raw blocker line above stays the only signal (back-compat).
  if (row.remediation) {
    const fix = document.createElement('details');
    fix.className = 'wrap-step-remediation';
    const summary = document.createElement('summary');
    summary.textContent = 'How to fix this';
    fix.appendChild(summary);
    const body = document.createElement('p');
    body.className = 'wrap-step-remediation-body';
    body.textContent = row.remediation;
    fix.appendChild(body);
    // #702 — for a content-authoring block (changelog/learnings/memory), offer
    // to hand the fix to the owning session instead of making the operator
    // leave the drawer and hand-type it (painful on mobile). Scoped to
    // `agentResolvable` so it never appears on a structural block a retry-prompt
    // can't fix. v1: it injects the fix; the operator still hits Retry.
    if (row.agentResolvable) fix.appendChild(buildHandbackButton(row));
    // #1229 — a preflight block is prawduct's text to act on elsewhere, so it can
    // be copied with its remediation.
    if (row.kind === 'preflight') fix.appendChild(buildCopyBlockButton(row));
    main.appendChild(fix);
  }

  const status = document.createElement('span');
  status.className = `wrap-step-status wrap-step-status--${row.statusTone}`;
  status.textContent = row.statusLabel;
  // Plain `title` tooltip explaining what the status means (#222) — no JS,
  // no dependency, accessible. Text comes from STATUS_META in wrap-drawer.js.
  if (row.statusTooltip) status.title = row.statusTooltip;

  li.appendChild(main);
  li.appendChild(status);
  return li;
}

/**
 * #702 — build the "Ask the session to fix this" button for a block the session
 * can resolve (`row.agentResolvable`: a content step, or a halting preflight).
 * Sends the blocked step's remediation to the owning session through
 * `POST /wrap/handback`, which watches for the session's completion line; the
 * row's status line and the Retry button then follow that watch (#1312). There
 * is still no auto-retry — the operator presses Retry, which lights up when the
 * session is done. A dead or absent session surfaces as a warn toast.
 *
 * @param {{id: string, kind: string, kindLabel: string, remediation: string|null, agentResolvable: boolean}} row
 * @returns {HTMLButtonElement}
 */
function buildHandbackButton(row) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wrap-step-handback';
  const label = row.kind === 'preflight' ? 'Ask the session to satisfy this' : 'Ask the session to fix this';
  btn.dataset.label = label;
  btn.textContent = label;
  btn.title = 'Send the fix to the session that ran the wrap. TangleClaw watches for it to finish and lights up Retry.';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.dataset.sending = '1';
    btn.textContent = 'Sending…';
    const prompt = window.tcWrapDrawerHelpers.composeHandbackPrompt(row);
    const runId = wrapRunState().runId;
    const result = await apiMutate(
      `/api/sessions/${encodeURIComponent(projectName)}/wrap/handback`,
      'POST',
      { stepId: row.id, prompt }
    );
    delete btn.dataset.sending;
    const toast = document.getElementById('toast');
    if (result && result.ok && result.handback) {
      // The row's status line and Retry follow the watch from here (paintHandback).
      dispatchWrapRun({ type: 'handback', runId, handback: result.handback });
      paintHandback();
    } else {
      // Re-enable so the operator can send again once the session is live.
      btn.disabled = false;
      btn.textContent = label;
      if (toast) {
        toast.textContent = api.lastError || 'Could not send the fix to the session.';
        toast.className = 'toast toast-warn visible';
        setTimeout(() => { toast.classList.remove('visible'); }, 5000);
      }
    }
  });
  return btn;
}

/**
 * #1229 — a "Copy" button for a preflight block: prawduct's block text and the
 * remediation, for the operator to act on in the session or elsewhere.
 *
 * @param {{blockers: string[], remediation: string|null}} row
 * @returns {HTMLButtonElement}
 */
function buildCopyBlockButton(row) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wrap-step-copy-block';
  btn.textContent = 'Copy block text';
  btn.addEventListener('click', async () => {
    const text = [...(row.blockers || []), row.remediation || ''].filter(Boolean).join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied';
    } catch { // clipboard refused (plain HTTP, permissions) — say so rather than pretend
      btn.textContent = 'Copy failed — select the text above';
    }
  });
  return btn;
}

/**
 * Build the inline decision widget (checkbox OR textarea) for a single
 * blocked-step kind. PR-list widgets are handled separately by
 * `renderPrResolutionWidget` because they need iteration.
 *
 * @param {object} widget - From `decisionWidgetForBlockedStep` or
 *   `decisionWidgetForBlockedStep`.
 * @returns {HTMLDivElement}
 */
function renderDecisionWidget(widget) {
  const wrap = document.createElement('div');
  wrap.className = 'wrap-decision';
  wrap.dataset.optionsKey = widget.optionsKey;
  wrap.dataset.kind = widget.kind;

  if (widget.inputType === 'checkbox') {
    const row = document.createElement('label');
    row.className = 'wrap-decision-checkbox-row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = `wrapDecisionInput_${widget.optionsKey}`;
    input.dataset.optionsKey = widget.optionsKey;
    // #328: step-scoped overrides (ai-content Skip & note) carry the blocked
    // step id so retryWrap can thread `{[stepId]: true}` to the server.
    if (widget.stepId) input.dataset.stepId = widget.stepId;
    // #696: ticking a "skip this step" box makes Retry skip-and-continue, so keep
    // the action button's label honest as the box toggles.
    input.addEventListener('change', syncRetryLabel);
    row.appendChild(input);
    const text = document.createElement('span');
    text.textContent = widget.label;
    row.appendChild(text);
    wrap.appendChild(row);
    return wrap;
  }

  if (widget.inputType === 'textarea') {
    const label = document.createElement('label');
    label.className = 'wrap-decision-label';
    label.textContent = widget.label;
    label.setAttribute('for', `wrapDecisionInput_${widget.optionsKey}`);
    const ta = document.createElement('textarea');
    ta.className = 'wrap-decision-textarea';
    ta.id = `wrapDecisionInput_${widget.optionsKey}`;
    ta.dataset.optionsKey = widget.optionsKey;
    wrap.appendChild(label);
    wrap.appendChild(ta);
    return wrap;
  }

  // Unknown input type — surface as plain label, don't break the render.
  const fallback = document.createElement('p');
  fallback.textContent = widget.label;
  wrap.appendChild(fallback);
  return wrap;
}

/**
 * Build the Cut / Hold choice (#1492) for a version-bump halted on a release
 * decision: what would be cut, what the release checks found, what the AI
 * recommended and whether the two disagree, and two radios.
 * Neither is preselected, because preselecting one would make the decision the
 * halt exists to hand to the operator.
 *
 * @param {object} widget - From `releaseDecisionWidget`.
 * @returns {HTMLDivElement}
 */
function renderReleaseDecisionWidget(widget) {
  const wrap = document.createElement('div');
  wrap.className = 'wrap-decision wrap-decision--release';
  wrap.dataset.optionsKey = widget.optionsKey;
  wrap.dataset.kind = widget.kind;

  const labelId = 'wrapReleaseDecisionLabel';
  const label = document.createElement('div');
  label.className = 'wrap-decision-label';
  label.id = labelId;
  const level = widget.bumpLevel ? ` (${widget.bumpLevel})` : '';
  label.textContent = `Cut a release in this wrap? It would be ${widget.from} → ${widget.to}${level}.`;
  wrap.appendChild(label);

  const checks = document.createElement('p');
  checks.className = 'wrap-decision-note wrap-decision-release-checks';
  const mode = widget.releaseMode ? `Release mode ${widget.releaseMode}. ` : '';
  checks.textContent = `${mode}Release checks: ${widget.verdict}${widget.reason ? ` — ${widget.reason}` : ''}`;
  wrap.appendChild(checks);

  const advice = document.createElement('p');
  advice.className = 'wrap-decision-note wrap-decision-release-advice';
  if (widget.recommendation) {
    const rec = widget.recommendation;
    const said = rec.operatorIntent && rec.operatorIntent !== 'none stated' ? ` You said ${rec.operatorIntent}.` : '';
    const why = rec.reason ? ` ${rec.reason}` : '';
    const split = widget.disagreement ? 'The release checks and the AI disagree. ' : '';
    advice.textContent = `${split}AI recommends ${rec.value}.${said}${why}`;
  } else {
    advice.textContent = `No AI recommendation${widget.recommendationNote ? `: ${widget.recommendationNote}` : '.'}`;
  }
  wrap.appendChild(advice);

  if (widget.signals.length > 0) {
    const list = document.createElement('ul');
    list.className = 'wrap-decision-release-signals';
    for (const sig of widget.signals) {
      const li = document.createElement('li');
      li.textContent = `${sig.id}: ${sig.state}${sig.detail ? ` — ${sig.detail}` : ''}`;
      list.appendChild(li);
    }
    wrap.appendChild(list);
  }

  const group = document.createElement('fieldset');
  group.className = 'wrap-decision-pathrow wrap-decision-releaserow';
  group.setAttribute('aria-labelledby', labelId);
  for (const choice of [{ v: 'cut', label: `Cut ${widget.to}` }, { v: 'hold', label: 'Hold — no release this wrap' }]) {
    const opt = document.createElement('label');
    opt.className = 'wrap-decision-pathchoice';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'wrapReleaseDecision';
    input.value = choice.v;
    opt.appendChild(input);
    const text = document.createElement('span');
    text.textContent = choice.label;
    opt.appendChild(text);
    group.appendChild(opt);
  }
  wrap.appendChild(group);
  return wrap;
}

/**
 * Build the Stop tracking / Keep tracking offer (#1512): the exact tracked
 * TangleClaw state paths and two radios. Neither is preselected — removing files
 * from a project's history is the operator's call.
 *
 * @param {object} widget - From `untrackOfferWidget`.
 * @returns {HTMLDivElement}
 */
function renderUntrackOfferWidget(widget) {
  const wrap = document.createElement('div');
  wrap.className = 'wrap-decision wrap-decision--untrack';
  wrap.dataset.optionsKey = widget.optionsKey;
  wrap.dataset.kind = widget.kind;

  const labelId = 'wrapUntrackOfferLabel';
  const label = document.createElement('div');
  label.className = 'wrap-decision-label';
  label.id = labelId;
  const n = widget.paths.length;
  label.textContent = `${n} TangleClaw state file${n === 1 ? ' is' : 's are'} tracked by git, so ${n === 1 ? 'it shows' : 'they show'} as changed every session. Stop tracking ${n === 1 ? 'it' : 'them'} in this wrap's commit?`;
  wrap.appendChild(label);

  const list = document.createElement('ul');
  list.className = 'wrap-decision-untrack-paths';
  for (const p of widget.paths) {
    const li = document.createElement('li');
    const code = document.createElement('code');
    code.textContent = p;
    li.appendChild(code);
    list.appendChild(li);
  }
  wrap.appendChild(list);

  const note = document.createElement('p');
  note.className = 'wrap-decision-note';
  note.textContent = 'Stop tracking removes exactly these paths from git; the files stay on disk and TangleClaw keeps using them. Keep tracking is remembered, so these paths are not offered again.';
  wrap.appendChild(note);

  const group = document.createElement('fieldset');
  group.className = 'wrap-decision-pathrow wrap-decision-untrackrow';
  group.setAttribute('aria-labelledby', labelId);
  for (const choice of [{ v: 'approve', label: 'Stop tracking' }, { v: 'decline', label: 'Keep tracking' }]) {
    const opt = document.createElement('label');
    opt.className = 'wrap-decision-pathchoice';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'wrapUntrackOffer';
    input.value = choice.v;
    opt.appendChild(input);
    const text = document.createElement('span');
    text.textContent = choice.label;
    opt.appendChild(text);
    group.appendChild(opt);
  }
  wrap.appendChild(group);
  return wrap;
}

/**
 * Build the Include / Leave list (#1406) — one row per uncommitted file the
 * session did not change or that matched a credential rule (#1513), with the
 * reason and a two-choice radio group. Neither choice is preselected:
 * committing someone else's work, or leaving it out, is the operator's call,
 * and a default would make it for them.
 *
 * @param {object} widget - From `pathDecisionWidget`.
 * @returns {HTMLDivElement}
 */
function renderPathDecisionWidget(widget) {
  const wrap = document.createElement('div');
  wrap.className = 'wrap-decision wrap-decision--paths';
  wrap.dataset.optionsKey = widget.optionsKey;
  wrap.dataset.kind = widget.kind;

  const groupLabelId = 'wrapPathDecisionGroupLabel';
  const label = document.createElement('div');
  label.className = 'wrap-decision-label';
  label.id = groupLabelId;
  // #1630 C04 — Case B: paths.length===0 but splitRenames non-empty; override label
  // so the widget doesn't say "0 uncommitted files".
  const splitCount = Array.isArray(widget.splitRenames) ? widget.splitRenames.length : 0;
  label.textContent = widget.paths.length === 0 && splitCount > 0
    ? `${splitCount} rename pair${splitCount === 1 ? '' : 's'} need${splitCount === 1 ? 's' : ''} your attention`
    : window.tcWrapDrawerHelpers.pathDecisionLabel(widget.paths);
  wrap.appendChild(label);
  // #1868 — where this checkout stands against upstream, read before any row.
  let headlineId = null;
  if (widget.provenanceHeadline) {
    headlineId = 'wrapPathDecisionProvenance';
    const headline = document.createElement('div');
    headline.className = 'wrap-decision-provenance';
    headline.id = headlineId;
    headline.textContent = widget.provenanceHeadline;
    wrap.appendChild(headline);
  }

  const list = document.createElement('div');
  list.className = 'wrap-decision-pathlist';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-labelledby', groupLabelId);
  if (headlineId) list.setAttribute('aria-describedby', headlineId);
  widget.paths.forEach((f, i) => {
    const row = document.createElement('fieldset');
    row.className = 'wrap-decision-pathrow';
    const legend = document.createElement('legend');
    legend.className = 'wrap-decision-pathname';
    const code = document.createElement('code');
    code.textContent = f.path;
    legend.appendChild(code);
    if (f.why) {
      const why = document.createElement('span');
      why.className = 'wrap-decision-pathwhy';
      why.textContent = ` — ${f.why}${f.deleted ? ' (deleted)' : ''}`;
      legend.appendChild(why);
    }
    row.appendChild(legend);
    // #1868 — an earlier Include was not carried forward: say why it is asked again.
    if (f.provenanceChanged) {
      const changed = document.createElement('span');
      changed.className = 'wrap-decision-pathchanged';
      changed.textContent = 'Upstream changed after you answered, so choose again.';
      row.appendChild(changed);
    }
    // #1858 — advice beside the choice, never a checked radio.
    const recText = window.tcWrapDrawerHelpers.recommendationLabel(f.recommendation);
    if (recText) {
      const rec = document.createElement('span');
      rec.className = 'wrap-decision-pathrec';
      rec.textContent = f.recommendationWhy ? `${recText}: ${f.recommendationWhy}` : recText;
      row.appendChild(rec);
    }
    for (const choice of [{ v: 'include', label: 'Include' }, { v: 'leave', label: 'Leave' }]) {
      const opt = document.createElement('label');
      opt.className = 'wrap-decision-pathchoice';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = `wrapPathDecision-${i}`;
      input.value = choice.v;
      input.dataset.path = f.path;
      // #1868 — echoed back with the answer as the verdict it was given against.
      input.dataset.basis = f.upstreamVerdict || 'none';
      input.addEventListener('change', () => refreshPathManifest(wrap, widget));
      opt.appendChild(input);
      const text = document.createElement('span');
      text.textContent = choice.label;
      opt.appendChild(text);
      row.appendChild(opt);
    }
    list.appendChild(row);
  });
  // #1630 C04 G6 — only emit the ARIA group container when there are path rows to put in it.
  if (widget.paths.length > 0) wrap.appendChild(list);
  appendPathSafetyControls(wrap, widget);

  // #1630 C04a — render split-rename pairs as a grouped warning after the path list.
  if (splitCount > 0) {
    const splitsSection = document.createElement('div');
    splitsSection.className = 'wrap-decision-splits';
    const splitsLabel = document.createElement('p');
    splitsLabel.className = 'wrap-decision-splits-label';
    splitsLabel.textContent = 'These files are part of a rename and must be decided together:';
    splitsSection.appendChild(splitsLabel);
    const splitsList = document.createElement('ul');
    splitsList.className = 'wrap-decision-splits-list';
    for (const r of widget.splitRenames) {
      const li = document.createElement('li');
      li.className = 'wrap-decision-split-row';
      const stagedSpan = document.createElement('span');
      stagedSpan.className = 'wrap-decision-split-staged';
      stagedSpan.appendChild(document.createTextNode('Staged: '));
      for (const p of (Array.isArray(r.staged) ? r.staged : [])) {
        const code = document.createElement('code');
        code.textContent = p;
        stagedSpan.appendChild(code);
      }
      li.appendChild(stagedSpan);
      const leftSpan = document.createElement('span');
      leftSpan.className = 'wrap-decision-split-left';
      leftSpan.appendChild(document.createTextNode(' Left out: '));
      for (const p of (Array.isArray(r.left) ? r.left : [])) {
        const code = document.createElement('code');
        code.textContent = p;
        leftSpan.appendChild(code);
      }
      li.appendChild(leftSpan);
      const reasonSpan = document.createElement('span');
      reasonSpan.className = 'wrap-decision-split-reason';
      reasonSpan.textContent = r.reason === 'not-committable'
        ? ' — Undo the move or commit outside the wrap.'
        : ' — Include both or leave both local — they cannot be split.';
      li.appendChild(reasonSpan);
      splitsList.appendChild(li);
    }
    splitsSection.appendChild(splitsList);
    wrap.appendChild(splitsSection);
  }
  return wrap;
}

/**
 * The Include / Leave answers currently checked in a path-decision widget.
 *
 * @param {HTMLElement} wrap - The widget root.
 * @returns {Object<string, string>} `{[path]: 'include'|'leave'}`.
 */
function checkedPathDecisions(wrap) {
  const out = {};
  for (const input of wrap.querySelectorAll('.wrap-decision-pathlist input[type="radio"]:checked')) {
    out[input.dataset.path] = input.value;
  }
  return out;
}

/**
 * Per-file Keep-local checkboxes for session-owned files (#2156 C04). Used in
 * two places: inside the blocked path-decision widget (showConfirmBtn: false,
 * top-level Retry already visible) and on done session-files rows in the step
 * list (showConfirmBtn: true, top-level Retry is hidden there).
 *
 * @param {string[]} paths - Owned commit paths to offer as Keep-local.
 * @param {{onToggle?: Function, showConfirmBtn?: boolean}} [opts]
 * @returns {HTMLDivElement}
 */
function buildKeepLocalControls(paths, opts) {
  const onToggle = opts && opts.onToggle;
  const showConfirmBtn = Boolean(opts && opts.showConfirmBtn);

  const section = document.createElement('div');
  section.className = 'wrap-step-keeplocal';

  const lbl = document.createElement('p');
  lbl.className = 'wrap-step-keeplocal-label';
  lbl.textContent = 'Keep local on Retry:';
  section.appendChild(lbl);

  const list = document.createElement('ul');
  list.className = 'wrap-step-keeplocal-list';

  let confirmBtn = null;
  if (showConfirmBtn) {
    confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'btn wrap-step-keeplocal-confirm';
    confirmBtn.textContent = 'Keep local and retry';
    confirmBtn.hidden = true;
    confirmBtn.addEventListener('click', () => {
      confirmBtn.disabled = true;
      retryWrap().finally(() => { confirmBtn.disabled = false; });
    });
  }

  for (const p of paths) {
    const li = document.createElement('li');
    const rowLbl = document.createElement('label');
    rowLbl.className = 'wrap-step-keeplocal-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'wrap-step-keeplocal-cb';
    cb.dataset.path = p;
    cb.addEventListener('change', () => {
      if (onToggle) onToggle();
      if (confirmBtn) {
        const anyChecked = section.querySelectorAll('.wrap-step-keeplocal-cb:checked').length > 0;
        confirmBtn.hidden = !anyChecked;
      }
    });
    rowLbl.appendChild(cb);
    const code = document.createElement('code');
    code.textContent = p;
    rowLbl.appendChild(code);
    li.appendChild(rowLbl);
    list.appendChild(li);
  }
  section.appendChild(list);
  if (confirmBtn) section.appendChild(confirmBtn);
  return section;
}

/**
 * The #1858 additions under the Include / Leave list: the databases withheld
 * with no choice to make, the manifest of what applying would do (kept current
 * as answers change, so the click is made against it), the Apply
 * recommendations and retry button, and exact ignore lines.
 *
 * @param {HTMLElement} wrap - The widget root.
 * @param {object} widget - From `pathDecisionWidget`.
 */
function appendPathSafetyControls(wrap, widget) {
  const H = window.tcWrapDrawerHelpers;
  if (widget.paths.length > 0) wrap.appendChild(buildPathBulkControls(wrap, widget));
  if (widget.protectedPaths.length > 0) {
    const note = document.createElement('p');
    note.className = 'wrap-decision-note wrap-decision-protected';
    const refused = widget.refusedIncludes.length > 0
      ? ` Include was ignored for ${widget.refusedIncludes.join(', ')}.`
      : '';
    note.textContent = `Withheld, with no choice to make: ${widget.protectedPaths.join(', ')}. `
      + 'A wrap never commits a database, which can hold tokens in plaintext. If one truly belongs in the project, '
      + `commit it yourself in a separate ordinary commit outside the wrap.${refused}`;
    wrap.appendChild(note);
  }

  const manifestSlot = document.createElement('div');
  manifestSlot.className = 'wrap-decision-manifest-slot';
  wrap.appendChild(manifestSlot);

  if (widget.paths.some((f) => f.recommendation)) {
    const actions = document.createElement('div');
    actions.className = 'wrap-decision-apply';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary wrap-decision-apply-btn';
    btn.textContent = 'Apply recommendations and retry';
    btn.addEventListener('click', () => {
      const plan = H.recommendationsToApply(widget.paths, checkedPathDecisions(wrap));
      for (const input of wrap.querySelectorAll('.wrap-decision-pathlist input[type="radio"]')) {
        if (plan.fill[input.dataset.path] === input.value) input.checked = true;
      }
      refreshPathManifest(wrap, widget);
      btn.disabled = true;
      retryWrap().finally(() => { btn.disabled = false; });
    });
    actions.appendChild(btn);
    const pending = document.createElement('span');
    pending.className = 'wrap-decision-apply-pending';
    pending.setAttribute('aria-live', 'polite');
    actions.appendChild(pending);
    wrap.appendChild(actions);
  }

  if (widget.ignoreSuggestions.length > 0) {
    const details = document.createElement('details');
    details.className = 'wrap-decision-ignore';
    const summary = document.createElement('summary');
    summary.textContent = 'Ignore lines for files kept local';
    details.appendChild(summary);
    const hint = document.createElement('p');
    hint.className = 'wrap-decision-note';
    hint.textContent = 'Add these to .gitignore (shared) or .git/info/exclude (this machine only) so later wraps stop asking. Nothing is written for you.';
    details.appendChild(hint);
    const pre = document.createElement('pre');
    pre.className = 'wrap-decision-ignore-lines';
    pre.textContent = widget.ignoreSuggestions.join('\n');
    details.appendChild(pre);
    wrap.appendChild(details);
  }

  // #2156 C04 G5 — when session-files is blocked and owned files would be committed,
  // offer per-file Keep-local checkboxes. The blocked drawer's top-level Retry button
  // is already visible, so no inline confirm button is needed (showConfirmBtn: false).
  const ownedCommit = widget.manifest && Array.isArray(widget.manifest.commit)
    ? widget.manifest.commit
    : [];
  if (ownedCommit.length > 0) {
    wrap.appendChild(buildKeepLocalControls(ownedCommit, {
      onToggle: () => refreshPathManifest(wrap, widget),
      showConfirmBtn: false
    }));
  }

  refreshPathManifest(wrap, widget);
}

/**
 * Repaint the manifest and the "still needs a choice" count from the answers
 * currently checked, with recommendations filling the rest.
 *
 * @param {HTMLElement} wrap - The widget root.
 * @param {object} widget - From `pathDecisionWidget`.
 */
function refreshPathManifest(wrap, widget) {
  const H = window.tcWrapDrawerHelpers;
  const chosen = checkedPathDecisions(wrap);
  // #2156 C04 G5 — include keep-local checkbox selections in the live manifest preview.
  const keepLocal = Array.from(wrap.querySelectorAll('.wrap-step-keeplocal-cb:checked'))
    .map((i) => i.dataset.path).filter(Boolean);
  const slot = wrap.querySelector('.wrap-decision-manifest-slot');
  if (slot) {
    slot.innerHTML = '';
    const title = widget.paths.some((f) => f.recommendation) ? 'If you apply the recommendations' : 'What this wrap will do with the uncommitted files';
    const el = renderManifest(H.projectManifest(widget, chosen, keepLocal), title);
    if (el) slot.appendChild(el);
  }
  const pending = wrap.querySelector('.wrap-decision-apply-pending');
  if (pending) {
    const n = H.recommendationsToApply(widget.paths, chosen).unresolved.length;
    pending.textContent = n === 0 ? '' : `${n} file${n === 1 ? '' : 's'} with no recommendation still need${n === 1 ? 's' : ''} your choice`;
  }
  syncPathBulkControls(wrap, widget);
}

/**
 * Each listed file's row and Include / Leave radios, read row by row (#3282).
 *
 * @param {HTMLElement} wrap - The path-decision widget root.
 * @returns {Array<{path: string, radios: HTMLInputElement[], available: boolean, answer: (string|null)}>}
 */
function pathRowControls(wrap) {
  const rows = [];
  for (const row of wrap.querySelectorAll('.wrap-decision-pathrow')) {
    const radios = Array.from(row.querySelectorAll('input')).filter((i) => i.type === 'radio' && i.dataset.path);
    if (radios.length === 0) continue;
    const picked = radios.find((i) => i.checked === true);
    rows.push({
      path: radios[0].dataset.path,
      radios,
      // Disabled or not on screen: a bulk action never reaches what the operator cannot see or change.
      available: !row.hidden && !row.disabled && !row.classList.contains('hidden') && radios.every((i) => !i.disabled),
      answer: picked ? picked.value : null
    });
  }
  return rows;
}

/**
 * What Include all / Leave all would do right now, from the rows on screen (#3282).
 *
 * @param {HTMLElement} wrap - The path-decision widget root.
 * @param {object} widget - From `pathDecisionWidget`.
 * @param {('include'|'leave')} action
 * @returns {{rows: Array<object>, plan: {fill: Object<string, string>, kept: string[], refused: Array<{path: string, reason: string}>}}}
 */
function pathBulkPlan(wrap, widget, action) {
  const rows = pathRowControls(wrap);
  const chosen = {};
  for (const r of rows) if (r.answer) chosen[r.path] = r.answer;
  const onScreen = new Set(rows.map((r) => r.path));
  const unavailable = rows.filter((r) => !r.available).map((r) => r.path)
    .concat(widget.paths.map((f) => f.path).filter((p) => !onScreen.has(p)));
  return { rows, plan: window.tcWrapDrawerHelpers.bulkPathDecisions(widget.paths, chosen, action, unavailable) };
}

/**
 * Include all / Leave all for the uncommitted-file list (#3282). Each fills
 * only the eligible files still unanswered (see `bulkPathDecisions`), never
 * retries on its own, and says which files it left for the operator and why.
 *
 * @param {HTMLElement} wrap - The path-decision widget root.
 * @param {object} widget - From `pathDecisionWidget`.
 * @returns {HTMLDivElement}
 */
function buildPathBulkControls(wrap, widget) {
  const bar = document.createElement('div');
  // The Apply row's flex layout (session.css), so the two action rows match.
  bar.className = 'wrap-decision-apply wrap-decision-bulk';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Answer every eligible file at once');
  const status = document.createElement('span');
  status.className = 'wrap-decision-note wrap-decision-bulk-status';
  status.id = 'wrapPathBulkStatus';
  status.setAttribute('aria-live', 'polite');
  for (const action of [{ v: 'include', label: 'Include all' }, { v: 'leave', label: 'Leave all' }]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn wrap-decision-bulk-btn';
    btn.dataset.bulk = action.v;
    btn.textContent = action.label;
    btn.setAttribute('aria-describedby', status.id);
    btn.addEventListener('click', () => {
      const { rows, plan } = pathBulkPlan(wrap, widget, action.v);
      for (const r of rows) {
        const answer = plan.fill[r.path];
        if (!answer) continue;
        for (const input of r.radios) if (input.value === answer) input.checked = true;
      }
      refreshPathManifest(wrap, widget);
      status.textContent = window.tcWrapDrawerHelpers.bulkPathDecisionSummary(plan, action.v);
    });
    bar.appendChild(btn);
  }
  bar.appendChild(status);
  return bar;
}

/**
 * Disable a bulk button once no unanswered file is left for it (#3282): every
 * file answered, or none the operator can change. While files remain that it
 * will not answer (a credential match under Include all, say), it stays
 * enabled and focusable, and pressing it says which files and why rather than
 * hiding the refusal behind a greyed-out button.
 *
 * @param {HTMLElement} wrap - The path-decision widget root.
 * @param {object} widget - From `pathDecisionWidget`.
 */
function syncPathBulkControls(wrap, widget) {
  for (const btn of wrap.querySelectorAll('.wrap-decision-bulk-btn')) {
    const { plan } = pathBulkPlan(wrap, widget, btn.dataset.bulk);
    const explainable = plan.refused.filter((r) => r.reason !== 'unavailable').length;
    btn.disabled = Object.keys(plan.fill).length === 0 && explainable === 0;
  }
}

/**
 * A compact manifest (#1858): one line per non-empty group, naming exact paths.
 *
 * @param {{commit: string[], keepLocal: string[], protected: string[], alreadyUpstream?: string[], unresolved?: string[]}} manifest
 * @param {string} title - Caption.
 * @returns {HTMLElement|null} Null when every group is empty.
 */
function renderManifest(manifest, title) {
  const groups = [
    ['Commit', manifest.commit],
    ['Keep local', manifest.keepLocal],
    ['Withheld (database)', manifest.protected],
    ['Already upstream (not committed)', manifest.alreadyUpstream || []],
    ['Needs your choice', manifest.unresolved || []]
  ].filter(([, paths]) => paths && paths.length > 0);
  if (groups.length === 0) return null;
  const box = document.createElement('div');
  box.className = 'wrap-decision-manifest';
  const cap = document.createElement('div');
  cap.className = 'wrap-decision-manifest-title';
  cap.textContent = title;
  box.appendChild(cap);
  const dl = document.createElement('dl');
  for (const [label, paths] of groups) {
    const dt = document.createElement('dt');
    dt.textContent = `${label} (${paths.length})`;
    const dd = document.createElement('dd');
    dd.textContent = paths.join(', ');
    dl.appendChild(dt);
    dl.appendChild(dd);
  }
  box.appendChild(dl);
  return box;
}

/**
 * Build the PR-resolution widget — one row per unresolved
 * session-scoped PR with a per-PR dropdown. PR title doubles as the
 * anchor to the PR page (T3) so users can review before resolving.
 *
 * @param {object} widget - From `prCheckResolutionWidget`.
 * @returns {HTMLDivElement}
 */
function renderPrResolutionWidget(widget) {
  const wrap = document.createElement('div');
  wrap.className = 'wrap-decision wrap-decision--prlist';
  wrap.dataset.optionsKey = 'prHandling';
  wrap.dataset.kind = 'pr-check';

  // a11y (UI-7H4K): the caption spans N per-PR selects, so it's a group
  // caption (not a single-control <label>). Mark the list a labelled group
  // and give each select its own accessible name from the PR title below.
  const groupLabelId = 'wrapPrResolveGroupLabel';
  const label = document.createElement('div');
  label.className = 'wrap-decision-label';
  label.id = groupLabelId;
  label.textContent = `Resolve ${widget.prs.length} open PR${widget.prs.length === 1 ? '' : 's'} on this branch:`;
  wrap.appendChild(label);

  const list = document.createElement('div');
  list.className = 'wrap-decision-prlist';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-labelledby', groupLabelId);
  for (const pr of widget.prs) {
    const row = document.createElement('div');
    row.className = 'wrap-decision-prrow';
    row.dataset.prNumber = String(pr.number);

    // Title is an anchor when we have a URL (T3) — opens in a new tab
    // with safe rel attribute. Falls back to span when URL absent so
    // pr-check output without `url` still renders.
    let titleEl;
    if (pr.url) {
      titleEl = document.createElement('a');
      titleEl.href = pr.url;
      titleEl.target = '_blank';
      titleEl.rel = 'noopener noreferrer';
    } else {
      titleEl = document.createElement('span');
    }
    titleEl.className = 'wrap-decision-prtitle';
    titleEl.id = `wrapPrTitle-${pr.number}`;
    titleEl.textContent = `#${pr.number} ${pr.title}`;
    titleEl.title = pr.url || '';

    const sel = document.createElement('select');
    sel.className = 'wrap-decision-prselect';
    sel.dataset.prNumber = String(pr.number);
    // a11y (UI-7H4K): name this resolution select by its PR title.
    sel.setAttribute('aria-labelledby', titleEl.id);
    for (const opt of [
      { v: '', label: '— pick —' },
      { v: 'merge', label: 'Merge before wrap' },
      { v: 'defer', label: 'Defer (note in commit)' },
      { v: 'ignore', label: 'Ignore' }
    ]) {
      const o = document.createElement('option');
      o.value = opt.v;
      o.textContent = opt.label;
      sel.appendChild(o);
    }
    row.appendChild(titleEl);
    row.appendChild(sel);
    list.appendChild(row);
  }
  wrap.appendChild(list);

  // Inline note: re-running pr-check after a commit step already landed
  // produces a second commit. Surfaces the trade-off so the user can
  // choose Done instead of Retry when appropriate (M4 — paired with
  // the warning-state Done-button visibility in `renderWrapDrawer`).
  const note = document.createElement('p');
  note.className = 'wrap-decision-note';
  note.textContent = 'Retry re-runs the whole pipeline — if a commit already landed, a second commit will be created. Click Done to accept the current state as-is.';
  wrap.appendChild(note);
  return wrap;
}

/**
 * Build the inline plan-picker for a blocked priming-roll step (#428).
 * A dropdown of the candidate plan filenames + a "Set active plan" button
 * that persists the operator's pick to `activePlan` (via PATCH). Unlike the
 * pr-check widget this performs a config write — no whole-pipeline retry —
 * so the pick "sticks" for the next wrap without a double-commit.
 *
 * @param {object} widget - From `planPickerWidget` ({kind, candidates}).
 * @returns {HTMLDivElement}
 */
function renderPlanPickerWidget(widget) {
  const wrap = document.createElement('div');
  wrap.className = 'wrap-decision wrap-decision--planpick';
  wrap.dataset.kind = 'priming-roll';

  const selId = 'wrapPlanPickSelect';
  const label = document.createElement('label');
  label.className = 'wrap-decision-label';
  label.htmlFor = selId; // a11y (UI-7H4K): tie the label to its single control
  label.textContent = `Multiple in-progress plans (${widget.candidates.length}) — pick which one this session was working from:`;
  wrap.appendChild(label);

  // WHY this appeared — a plain-language explainer so the operator isn't
  // guessing at an unfamiliar affordance.
  const why = document.createElement('p');
  why.className = 'wrap-decision-help';
  why.textContent = 'Why: TangleClaw found more than one in-progress build plan in this project’s plans directory and can’t tell which to roll forward, so it didn’t auto-pick (this step is non-fatal — the wrap still finished).';
  wrap.appendChild(why);

  const sel = document.createElement('select');
  sel.className = 'wrap-decision-planselect';
  sel.id = selId;
  sel.title = 'Pick the build plan this session was working from — it will be saved as this project’s active plan.';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = '— pick a plan —';
  sel.appendChild(placeholder);
  for (const file of widget.candidates) {
    const o = document.createElement('option');
    o.value = file;
    o.textContent = file;
    sel.appendChild(o);
  }
  wrap.appendChild(sel);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wrap-decision-setplan';
  btn.textContent = 'Set active plan';
  btn.title = 'Save the selected plan as this project’s active plan (writes activePlan to .tangleclaw/project.json).';
  wrap.appendChild(btn);

  // WHAT/HOW happens next.
  const note = document.createElement('p');
  note.className = 'wrap-decision-note';
  note.textContent = 'What happens: your pick is saved to this project (activePlan), so this and future wraps roll that plan’s chunk pointer automatically. No re-run needed — click Done to close.';
  wrap.appendChild(note);

  btn.addEventListener('click', () => setActivePlan(sel, btn, note));
  return wrap;
}

/**
 * Persist the operator's plan pick to `activePlan` via PATCH (#428).
 * Reflects success/failure inline; no drawer re-open, no wrap re-trigger.
 *
 * @param {HTMLSelectElement} sel - The plan dropdown.
 * @param {HTMLButtonElement} btn - The "Set active plan" button.
 * @param {HTMLElement} noteEl - The inline note element to update.
 */
async function setActivePlan(sel, btn, noteEl) {
  const filename = sel.value;
  if (!filename) {
    noteEl.textContent = 'Pick a plan first.';
    return;
  }
  btn.disabled = true;
  sel.disabled = true;
  const data = await apiMutate(
    `/api/projects/${encodeURIComponent(projectName)}`,
    'PATCH',
    { activePlan: filename }
  );
  if (!data) {
    // Validation failure / auth / server error → apiMutate returned null,
    // api.lastError carries the reason (the 400 the PATCH route returns).
    btn.disabled = false;
    sel.disabled = false;
    noteEl.textContent = (typeof api !== 'undefined' && api.lastError)
      || 'Could not set the active plan. Try again.';
    return;
  }
  // Reads `warnings` as "the plan was NOT set". That is only sound because this
  // PATCH body carries `activePlan` alone: the same array also carries advisories
  // about a save that fully SUCCEEDED (#758's launch-time-only notice, #1148's
  // LaunchAgent list), and treating one of those as a failure here would tell the
  // operator their plan did not save when it did. Precondition, not history — if
  // this body ever gains a second key, this branch has to distinguish them.
  if (Array.isArray(data.warnings) && data.warnings.length > 0) {
    btn.disabled = false;
    sel.disabled = false;
    noteEl.textContent = data.warnings.join('; ');
    return;
  }
  noteEl.textContent = `Active plan set to ${filename} ✓ — the next wrap will roll its pointer. Click Done to close.`;
  btn.textContent = 'Saved';
}

/**
 * Build the rule-proposal review widget (#569) — one row per proposed rule
 * with editable text and Approve / Reject buttons. Each decision is an
 * independent API write (no pipeline retry, no double-commit risk): approve
 * saves any text edit first, then flips the rule to `active`; reject flips it
 * to `rejected`, which is recorded so the same learning is never re-proposed.
 *
 * Approval is a protected operation server-side (the same operator gate as
 * the wrap itself), so the widget replays the wrap modal's cached password
 * and only surfaces a password input if the server actually refuses (403) —
 * e.g. after a page reload dropped the cache.
 *
 * @param {object} widget - From `ruleProposalWidget` ({kind, proposals}).
 * @returns {HTMLDivElement}
 */
function renderRuleProposalWidget(widget) {
  const wrap = document.createElement('div');
  wrap.className = 'wrap-decision wrap-decision--proposals';
  wrap.dataset.kind = 'rule-proposal';

  const groupLabelId = 'wrapRuleProposalGroupLabel';
  const label = document.createElement('div');
  label.className = 'wrap-decision-label';
  label.id = groupLabelId;
  const n = widget.proposals.length;
  label.textContent = `The wrap proposed ${n} rule${n === 1 ? '' : 's'} from recurring learnings:`;
  wrap.appendChild(label);

  const why = document.createElement('p');
  why.className = 'wrap-decision-help';
  why.textContent = 'Why: a learning that kept recurring across sessions is a candidate rule for future sessions. Nothing governs anything until you approve it — edit the text first if it needs sharpening. Rejections are remembered, so a rejected rule won’t be proposed again.';
  wrap.appendChild(why);

  // Hidden until the server refuses an approval (403) — normally the wrap
  // modal's cached password covers it and this never appears. Created before
  // the rows because each row's buttons capture it.
  const pwGroup = document.createElement('div');
  pwGroup.className = 'wrap-proposal-password hidden';
  const pwLabel = document.createElement('label');
  pwLabel.className = 'wrap-decision-label';
  pwLabel.htmlFor = 'wrapProposalPassword';
  pwLabel.textContent = 'Approving a rule needs the delete password:';
  const pwInput = document.createElement('input');
  pwInput.type = 'password';
  pwInput.id = 'wrapProposalPassword';
  pwInput.className = 'wrap-proposal-password-input';
  pwInput.autocomplete = 'current-password';
  pwGroup.appendChild(pwLabel);
  pwGroup.appendChild(pwInput);

  const list = document.createElement('div');
  list.className = 'wrap-proposal-list';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-labelledby', groupLabelId);
  for (const p of widget.proposals) {
    const row = document.createElement('div');
    row.className = 'wrap-proposal-row';
    row.dataset.ruleId = String(p.ruleId);

    // #2029: the row is named by DB id above its editable text, so the label
    // survives any edit and two proposals can never be confused.
    const label = tcRuleLabel(p.ruleId);
    const heading = document.createElement('div');
    heading.className = 'wrap-proposal-label session-rule-label';
    heading.textContent = label;
    row.appendChild(heading);
    // The text is editable and shown whole, so a number it claims that is not
    // this rule's own is flagged beside the label rather than left to be noticed.
    const claimed = tcAuthoredIdMismatch({ id: p.ruleId, content: p.content });
    if (claimed !== null) {
      const cue = document.createElement('span');
      cue.className = 'session-rule-badge session-rule-badge--mismatch';
      cue.textContent = `text says #${claimed}`;
      cue.title = tcRuleMismatchTitle(p.ruleId, claimed);
      heading.appendChild(cue);
    }

    const ta = document.createElement('textarea');
    ta.className = 'wrap-proposal-text';
    ta.value = p.content;
    ta.rows = 3;
    ta.spellcheck = false;
    ta.setAttribute('aria-label', `Proposed ${label} — edit before approving if needed`);
    row.appendChild(ta);

    const actions = document.createElement('div');
    actions.className = 'wrap-proposal-actions';
    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'btn btn-small btn-primary wrap-proposal-approve';
    approveBtn.textContent = 'Approve';
    approveBtn.setAttribute('aria-label', `Approve ${label}`);
    approveBtn.title = `Make ${label} a governing rule for future sessions (saves your edits first).`;
    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'btn btn-small wrap-proposal-reject';
    rejectBtn.textContent = 'Reject';
    rejectBtn.setAttribute('aria-label', `Reject ${label}`);
    rejectBtn.title = `Decline ${label} — recorded so this learning is not proposed again.`;
    actions.appendChild(approveBtn);
    actions.appendChild(rejectBtn);
    row.appendChild(actions);

    const note = document.createElement('p');
    note.className = 'wrap-proposal-note';
    note.setAttribute('role', 'status');
    row.appendChild(note);

    approveBtn.addEventListener('click', () =>
      resolveRuleProposal(p, 'active', { row, ta, approveBtn, rejectBtn, note, passwordGroup: pwGroup, passwordInput: pwInput }));
    rejectBtn.addEventListener('click', () =>
      resolveRuleProposal(p, 'rejected', { row, ta, approveBtn, rejectBtn, note, passwordGroup: pwGroup, passwordInput: pwInput }));
    list.appendChild(row);
  }
  wrap.appendChild(list);
  wrap.appendChild(pwGroup);

  return wrap;
}

/**
 * Resolve one proposed rule — approve into a governing rule or reject (#569).
 * Approve saves a text edit first (PUT content), then flips status; the two
 * writes are sequential so an edit can never be approved un-saved. Reflects
 * the outcome inline and disables the row once decided; on a 403 (password
 * gate) reveals the widget's password input instead of failing opaquely.
 * Approval names the text it approves (#1053); if the rule changed after the
 * drawer rendered, the server refuses and the row shows the current text.
 *
 * @param {{ruleId: number, content: string}} proposal - The proposal as rendered.
 * @param {'active'|'rejected'} decision - The operator's answer.
 * @param {object} els - Row elements: {row, ta, approveBtn, rejectBtn, note, passwordGroup, passwordInput}.
 */
async function resolveRuleProposal(proposal, decision, els) {
  const { ta, approveBtn, rejectBtn, note, passwordGroup, passwordInput } = els;
  const label = tcRuleLabel(proposal.ruleId);
  approveBtn.disabled = true;
  rejectBtn.disabled = true;
  ta.disabled = true;

  const finishEnabled = () => {
    approveBtn.disabled = false;
    rejectBtn.disabled = false;
    ta.disabled = false;
  };

  if (decision === 'active') {
    const edited = ta.value.trim();
    if (!edited) {
      note.textContent = `${label}’s text can’t be empty — edit it or Reject instead.`;
      finishEnabled();
      return;
    }
    if (edited !== proposal.content.trim()) {
      const saved = await apiMutate(`/api/session-rules/${proposal.ruleId}`, 'PUT', { content: edited });
      if (!saved) {
        note.textContent = `Couldn’t save your edit to ${label}: ${api.lastError || 'unknown error'}. Nothing was approved.`;
        finishEnabled();
        return;
      }
      // What the store persisted, not our copy of it: the approval below must
      // echo the canonical text back exactly.
      proposal.content = typeof saved.content === 'string' ? saved.content : edited;
    }
    // The text this row showed (or the edit just saved). The server approves
    // only if the rule still holds exactly this, so a change made elsewhere
    // after the drawer rendered cannot be ratified by this click.
    const body = { status: 'active', expectedContent: proposal.content };
    const pw = (passwordInput && passwordInput.value) || currentWrapPassword;
    if (pw) body.password = pw;
    const data = await apiMutate(`/api/session-rules/${proposal.ruleId}/status`, 'PUT', body);
    if (!data) {
      if (api.lastErrorCode === 'RULE_CONTENT_CHANGED' && api.lastBody
          && typeof api.lastBody.currentContent === 'string') {
        // Show what the rule says now, so the next Approve is a decision about
        // that text rather than a repeat of the refused one.
        proposal.content = api.lastBody.currentContent;
        ta.value = api.lastBody.currentContent;
        note.textContent = `${label}’s text changed after it was shown, so nothing was approved. `
          + 'The current text is now shown above — review it, then Approve again.';
      } else if (api.lastErrorCode === 'FORBIDDEN' && passwordGroup) {
        passwordGroup.classList.remove('hidden');
        note.textContent = `The server needs the delete password to approve ${label} — enter it below and tap Approve again.`;
        if (passwordInput) passwordInput.focus();
      } else {
        note.textContent = `Approve ${label} failed: ${api.lastError || 'unknown error'}.`;
      }
      finishEnabled();
      return;
    }
    note.textContent = `Approved ${label} ✓ — it now governs future sessions.`;
  } else {
    const data = await apiMutate(`/api/session-rules/${proposal.ruleId}/status`, 'PUT', { status: 'rejected' });
    if (!data) {
      note.textContent = `Reject ${label} failed: ${api.lastError || 'unknown error'}.`;
      finishEnabled();
      return;
    }
    note.textContent = `Rejected ${label} — recorded, so it won’t be proposed again.`;
  }
  // Decided: the row stays visible as a record but takes no further input.
  els.row.classList.add('wrap-proposal-row--decided');
}

/**
 * Surface a retry-time error inline in the drawer status banner.
 * Used when `apiMutate` returns `null` on retry (auth, server error,
 * dropped session) so the user gets a real explanation instead of a
 * frozen drawer (M3).
 *
 * @param {string} message - Human-readable error message.
 */
function renderWrapDrawerError(message) {
  // A retry can fail with the pipeline result still set, so Copy report is live in
  // this state — mirror the "Retry failed" banner so the report doesn't carry the
  // pre-failure header (the same divergence the release-resolution mirror closes).
  currentWrapDisplayedStatus = { label: 'Retry failed', tone: 'error', detail: message };
  const statusEl = document.getElementById('wrapDrawerStatus');
  statusEl.className = 'wrap-drawer-status wrap-drawer-status--error';
  statusEl.innerHTML = '';
  const label = document.createElement('span');
  label.textContent = 'Retry failed';
  statusEl.appendChild(label);
  const detail = document.createElement('span');
  detail.className = 'wrap-drawer-status-detail';
  detail.textContent = message;
  statusEl.appendChild(detail);
}

/**
 * List the stranded wraps that refused a Retry (#1540) in the drawer's decision
 * area, with a "Wrap anyway" box the next Retry reads. Replaces any earlier
 * list, so the box always confirms what is on screen.
 *
 * @param {object[]} items - Items from the `STRANDED_WRAPS` refusal
 */
function renderWrapDrawerStranded(items) {
  const decisionEl = document.getElementById('wrapDrawerDecision');
  if (!decisionEl) return;
  const old = decisionEl.querySelector('.wrap-decision--stranded');
  if (old) old.remove();
  wrapDrawerStrandedItems = items;
  const block = document.createElement('div');
  block.className = 'wrap-decision wrap-decision--stranded stranded-block';
  const text = document.createElement('p');
  text.className = 'wrap-decision-text';
  text.textContent = tcStrandedWrapNotice(items.length);
  block.appendChild(text);
  const list = document.createElement('div');
  list.innerHTML = tcStrandedItemsMarkup(items);
  block.appendChild(list);
  const label = document.createElement('label');
  label.className = 'stranded-confirm';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.dataset.optionsKey = 'proceedPastStranded';
  label.appendChild(box);
  const span = document.createElement('span');
  span.textContent = 'Wrap anyway; these stay flagged';
  label.appendChild(span);
  block.appendChild(label);
  decisionEl.appendChild(block);
  decisionEl.classList.remove('hidden');
}

/**
 * Collect decision-widget DOM into an options object and POST a retry.
 *
 * The drawer resets the moment the server accepts: the red banner clears, every
 * row returns to pending under a "Retrying" banner, and the rows then move as
 * the new run streams (#1312). The old report stays on screen only while the
 * POST itself is out, which is a request, not a pipeline.
 */
async function retryWrap() {
  const H = window.tcWrapDrawerHelpers;
  const decisionEl = document.getElementById('wrapDrawerDecision');
  const accessors = {
    skipTests: () => {
      const el = decisionEl.querySelector('input[data-options-key="skipTests"]');
      return el ? el.checked === true : false;
    },
    skipPreflight: () => {
      const el = decisionEl.querySelector('input[data-options-key="skipPreflight"]');
      return el ? el.checked === true : false;
    },
    prHandling: () => {
      const selects = decisionEl.querySelectorAll('select.wrap-decision-prselect');
      if (selects.length === 0) return null;
      const out = {};
      for (const sel of selects) {
        if (sel.value) out[sel.dataset.prNumber] = sel.value;
      }
      return out;
    },
    skipAiContent: () => {
      // Returns the blocked step's id when its "Skip & note" box is ticked,
      // else null. #328 — collectOptionsFromAccessors wraps it into a map.
      const el = decisionEl.querySelector('input[data-options-key="skipAiContent"]');
      if (!el || el.checked !== true) return null;
      return el.dataset.stepId || null;
    },
    // #1406 — the Include / Leave choice per listed uncommitted file.
    pathDecisions: () => {
      const checked = decisionEl.querySelectorAll('.wrap-decision-pathlist input[type="radio"]:checked');
      if (checked.length === 0) return null;
      const out = {};
      for (const input of checked) out[input.dataset.path] = input.value;
      return out;
    },
    // #1868 — the upstream verdict each checked answer was given against.
    pathDecisionBasis: () => {
      const checked = decisionEl.querySelectorAll('.wrap-decision-pathlist input[type="radio"]:checked');
      const out = {};
      for (const input of checked) out[input.dataset.path] = input.dataset.basis || 'none';
      return out;
    },
    // #1492 — a Cut or Hold answered under a version-bump halt, else the
    // choice already held for this wrap.
    release: () => {
      const picked = decisionEl.querySelector('.wrap-decision--release input[type="radio"]:checked');
      return picked ? picked.value : wrapReleaseChoice;
    },
    // #540 ask-mode — replay the modal's bump choice on each retry.
    bumpLevel: () => wrapBumpLevel,
    // #1512 — Stop / Keep tracking answered under the offer, else the answer
    // already given in this wrap.
    untrackState: () => {
      const picked = decisionEl.querySelector('.wrap-decision--untrack input[type="radio"]:checked');
      return picked ? picked.value : wrapUntrackState;
    },
    // #1540 — the stranded wraps confirmed under a refused Retry (the server
    // lists every blocking one, so this list replaces the earlier choice), else
    // the ones already confirmed for this wrap.
    proceedPastStranded: () => {
      const box = decisionEl.querySelector('input[data-options-key="proceedPastStranded"]');
      return box && box.checked && Array.isArray(wrapDrawerStrandedItems)
        ? tcStrandedKeys(wrapDrawerStrandedItems)
        : wrapProceedPastStranded;
    },
    // #1558 — the modal's keep-running choice holds for every Retry.
    keepSessionRunning: () => wrapKeepRunning,
    // #3282 — so does the automated mode: a manual re-run would ask again
    // about the files the automated run kept local.
    auto: () => wrapAutoMode,
    // #2156 C04 — Keep-local checkboxes from both the done step-row and the
    // blocked path-decision widget. collectOptionsFromAccessors converts them
    // to pathDecisions[path]='leave'; accumulatePathDecisions carries them forward.
    // Scoped to getElementById targets (not document.querySelectorAll) so the VM
    // test sandbox, which stubs getElementById but not document-level selectors, works.
    keepLocalPaths: () => {
      const listEl = document.getElementById('wrapStepList');
      const fromList = listEl ? Array.from(listEl.querySelectorAll('.wrap-step-keeplocal-cb:checked')) : [];
      const fromDecision = decisionEl ? Array.from(decisionEl.querySelectorAll('.wrap-step-keeplocal-cb:checked')) : [];
      return fromList.concat(fromDecision).map((i) => i.dataset.path).filter(Boolean);
    }
  };

  const options = H.collectOptionsFromAccessors(accessors);

  // #1492: an answer given in the drawer holds for the rest of this wrap, so a
  // later halt on another step doesn't re-ask it.
  if (options.release) wrapReleaseChoice = options.release;
  // #1512: the pipeline re-runs from its first step, so the answer must ride
  // every later Retry or session-files would ask again.
  if (options.untrackState) wrapUntrackState = options.untrackState;
  // #1540: a confirmation given under a refused Retry holds for this wrap.
  if (options.proceedPastStranded) wrapProceedPastStranded = options.proceedPastStranded;

  // #1406: the pipeline re-runs from its first step, so a file already answered
  // must keep its answer or the wrap would ask about it again.
  H.accumulatePathDecisions(wrapPathDecisions, options);
  H.accumulatePathDecisionBasis(wrapPathDecisionBasis, options);

  // #328: accumulate ai-content skips across retries. The pipeline re-runs
  // from step 0 each retry, so an earlier content step's skip must persist or
  // it would re-block. The merge lives in a pure drawer helper so it's unit-
  // testable; `wrapSkippedAiSteps` is the session-level accumulator.
  H.accumulateAiContentSkips(wrapSkippedAiSteps, options);

  // #1229: "Wrap anyway" holds for the rest of this wrap (see `wrapSkipPreflight`).
  if (options.skipPreflight === true) wrapSkipPreflight = true;
  if (wrapSkipPreflight) options.skipPreflight = true;

  // M1: replay the password collected at the initial wrap modal so a
  // delete-protected install can retry without re-prompting.
  const body = { options };
  if (currentWrapPassword) body.password = currentWrapPassword;

  const before = wrapRunState();
  if (dispatchWrapRun({ type: 'start', retry: true }) === before) return;
  const retryBtn = document.getElementById('wrapDrawerRetryBtn');
  retryBtn.disabled = true;
  try {
    // A refusal lands in the controller as `refused`, whose effect paints the
    // server's reason onto the report still on screen (M3).
    await postWrap(body);
  } finally {
    retryBtn.disabled = false;
  }
}

// ── Terminal Touch Scroll ──
// The shim lives in the shared api-helper.js (tcWireTerminalTouchScroll) and
// is wired from setupTerminal's readiness retry — the old load-time,
// .xterm-viewport-targeted, passive-listener version here was dead on iOS
// (touches land on .xterm-screen; native pan stole the gesture — #443).

// ── Wrap run: controller, effects, stream, status poll ──

/**
 * The wrap run this page follows. Only `dispatchWrapRun` writes it; the pure
 * transitions live in `public/wrap-run-controller.js`.
 * @type {object|null}
 */
let wrapRun = null;

/**
 * The open `EventSource` on the followed run's progress stream, or null.
 * @type {EventSource|null}
 */
let currentWrapStream = null;

/**
 * The run `currentWrapStream` is attached to — how the effects tell "already
 * streaming this run" from "must re-attach".
 * @type {string|null}
 */
let currentWrapStreamRunId = null;

/**
 * The open governed-wrap progress stream (`{close}` from
 * `startGovernedWrapProgressStream`, #2837/#2072 Slice 2), or null when
 * none is open. Entirely separate from `currentWrapStream` above: a
 * governed wrap is a cross-session/coordinator-initiated request
 * (`lib/governed-wrap.js`), not this session's own manual wrap run, so the
 * two can be live at once with no shared state between them.
 * @type {{close: () => void}|null}
 */
let currentGovernedWrapStream = null;

/**
 * Pending `/wrap/status` poll while the stream is lost, or null.
 * @type {ReturnType<typeof setTimeout>|null}
 */
let wrapStatusPollTimer = null;

/**
 * The handback stream (`GET /wrap/handback/stream/:handbackId`) and the id it
 * watches, plus its status-read fallback timer.
 * @type {EventSource|null}
 */
let currentHandbackStream = null;
/** @type {string|null} */
let currentHandbackStreamId = null;
/** @type {ReturnType<typeof setTimeout>|null} */
let handbackStatusPollTimer = null;

/**
 * The once-a-second repaint of running clocks (`syncWrapClock`).
 * @type {ReturnType<typeof setInterval>|null}
 */
let wrapClockTimer = null;

/**
 * Pause between two status polls once the stream is gone. The run is minutes
 * long and the poll is only the fallback, so a few seconds of latency on the
 * report is the right trade against request volume.
 * @type {number}
 */
const WRAP_STATUS_POLL_MS = 4000;

/**
 * The controller state, created on first use.
 * @returns {object}
 */
function wrapRunState() {
  if (!wrapRun) wrapRun = window.tcWrapRunController.initialWrapRun();
  return wrapRun;
}

/**
 * The status endpoint for this page's project.
 * @returns {string}
 */
function wrapStatusUrl() {
  return `/api/sessions/${encodeURIComponent(projectName)}/wrap/status`;
}

/**
 * Feed one signal to the wrap-run controller and carry out what the transition
 * implies. The one writer of `wrapRun`: every path that learns something about
 * a wrap run — the POST, a stream frame, a status poll, the operator closing
 * the drawer, a page load — reports it here rather than painting on its own,
 * which is how the drawer stays consistent with the run.
 *
 * @param {{type: string}} signal - See `reduceWrapRun`
 * @returns {object} The state after the signal (the same object when nothing changed)
 */
function dispatchWrapRun(signal) {
  const prev = wrapRunState();
  const next = window.tcWrapRunController.reduceWrapRun(prev, signal);
  if (next === prev) return prev;
  wrapRun = next;
  syncWrapRunEffects(prev, next);
  return next;
}

/**
 * Reconcile the page with a controller transition: which transport is open,
 * whether the session reads as wrapping, what this tab remembers, and what the
 * drawer shows. Each part compares desired against current, so running it twice
 * for one state changes nothing.
 *
 * @param {object} prev - State before the signal
 * @param {object} next - State after it
 */
function syncWrapRunEffects(prev, next) {
  const following = next.phase === 'following';

  const streamRunId = following && next.transport === 'stream' ? next.runId : null;
  if (currentWrapStreamRunId !== streamRunId) {
    stopWrapStream();
    if (streamRunId) startWrapStream(streamRunId);
  }

  if (following && next.transport === 'poll') {
    // Entering the fallback asks at once; later polls keep the cadence.
    scheduleWrapStatusPoll(next.runId, prev.transport === 'poll' ? WRAP_STATUS_POLL_MS : 0);
  } else {
    cancelWrapStatusPoll();
  }

  const busy = window.tcWrapRunController.isBusy(next);
  const wasBusy = window.tcWrapRunController.isBusy(prev);
  if (busy && !wasBusy) showWrappingState();
  else if (!busy && wasBusy) clearWrappingState();

  if (next.phase === 'idle') currentWrapPassword = '';
  // A stopped run this page only names on its Wrap button is not remembered:
  // the next load would open a report nobody asked for (#4312).
  if (next.runId !== prev.runId || next.phase === 'idle' || Boolean(prev.unshown) !== Boolean(next.unshown)) {
    rememberFollowedWrapRun(next.phase === 'idle' || next.unshown ? null : next.runId);
  }

  syncHandbackEffects(prev, next);
  paintWrapRun(prev, next);
  paintWrapSetAside(next);
  paintWrapButton();
  paintHandback();
  syncWrapClock(next);
}

/**
 * Whether the server is still watching a handback. Read from `finishedAt`, not
 * from `state` alone: `quiet` is both a watched state and, at its cap, an ending.
 *
 * @param {object|null} hb - The controller's handback
 * @returns {boolean}
 */
function handbackWatched(hb) {
  return Boolean(hb && hb.finishedAt == null && (hb.state === 'working' || hb.state === 'quiet'));
}

/**
 * Keep the handback's transport in step with the controller: its stream open
 * only while the settled run's handback is `working`, and — when a blocked run
 * first settles on this page — one status read, so a fix sent before a reload
 * (or from another device) is shown rather than sent again.
 *
 * @param {object} prev - State before the signal
 * @param {object} next - State after it
 */
function syncHandbackEffects(prev, next) {
  const hb = next.phase === 'settled' ? next.handback : null;
  // A quiet handback is still being watched until it ends: the session may print
  // its line once the operator answers it.
  const watchId = handbackWatched(hb) ? hb.handbackId : null;
  if (currentHandbackStreamId !== watchId) {
    stopHandbackStream();
    if (watchId) startHandbackStream(next.runId, watchId);
  }
  const justSettledBlocked = next.phase === 'settled' && prev.phase !== 'settled'
    && next.result && next.result.ok === false;
  if (justSettledBlocked && !next.handback) {
    const runId = next.runId;
    _probeWrapStatus(wrapStatusUrl()).then((status) => {
      if (status && status.runId === runId && status.handback) {
        dispatchWrapRun({ type: 'handback', runId, handback: status.handback });
      }
    });
  }
}

/**
 * Open the handback's stream: each frame is the handback's current state. A
 * stream that closes for good falls back to reading `/wrap/status` until the
 * handback stops `working`.
 *
 * @param {string} runId - The settled run the handback belongs to
 * @param {string} handbackId - The handback to watch
 */
function startHandbackStream(runId, handbackId) {
  stopHandbackStream();
  currentHandbackStreamId = handbackId;
  const url = `/api/sessions/${encodeURIComponent(projectName)}/wrap/handback/stream/${encodeURIComponent(handbackId)}`;
  if (typeof EventSource !== 'function') {
    scheduleHandbackStatusPoll(runId, handbackId, 0);
    return;
  }
  const es = new EventSource(url);
  currentHandbackStream = es;
  const handle = (type) => (msg) => {
    if (currentHandbackStream !== es) return;
    let data;
    try {
      data = JSON.parse(msg.data);
    } catch { // a malformed frame changes nothing; the status route still has the truth
      console.warn('[wrap] handback: discarded a malformed frame', { type });
      return;
    }
    dispatchWrapRun({ type: 'handback', runId, handback: data });
  };
  for (const type of window.tcWrapStreamEvents.HANDBACK_STREAM_EVENT_TYPES) {
    es.addEventListener(type, handle(type));
  }
  es.onerror = () => {
    if (currentHandbackStream !== es) return;
    if (es.readyState !== EventSource.CLOSED) return;
    // The terminal frame closes a finished stream too; only a close while the
    // handback is still being watched needs the fallback.
    const s = wrapRunState();
    if (!s.handback || s.handback.handbackId !== handbackId || !handbackWatched(s.handback)) return;
    console.warn('[wrap] handback stream closed; following it by status instead.', { handbackId });
    currentHandbackStream = null;
    scheduleHandbackStatusPoll(runId, handbackId, 0);
  };
}

/**
 * Close the handback stream and any status fallback. Idempotent.
 */
function stopHandbackStream() {
  if (currentHandbackStream) currentHandbackStream.close();
  currentHandbackStream = null;
  currentHandbackStreamId = null;
  if (handbackStatusPollTimer) clearTimeout(handbackStatusPollTimer);
  handbackStatusPollTimer = null;
}

/**
 * Read the handback from `/wrap/status` after `delayMs`, again while it is still
 * `working` and still the one being watched.
 *
 * @param {string} runId - The settled run
 * @param {string} handbackId - The handback being watched
 * @param {number} delayMs - Wait before this read
 */
function scheduleHandbackStatusPoll(runId, handbackId, delayMs) {
  if (handbackStatusPollTimer) return;
  const timer = setTimeout(async () => {
    const status = await _probeWrapStatus(wrapStatusUrl());
    if (handbackStatusPollTimer !== timer) return;
    handbackStatusPollTimer = null;
    if (status && status.runId === runId && status.handback && status.handback.handbackId === handbackId) {
      dispatchWrapRun({ type: 'handback', runId, handback: status.handback });
    } else if (status) {
      // The server answered and no longer holds this handback: a restart ended
      // the watch, or another tab replaced it. Stop showing "Fixing" for a watch
      // nobody runs; the row offers to send the fix again.
      dispatchWrapRun({ type: 'handback', runId, handback: null });
    }
    const s = wrapRunState();
    if (currentHandbackStreamId === handbackId && s.handback && s.handback.handbackId === handbackId
      && handbackWatched(s.handback)) {
      scheduleHandbackStatusPoll(runId, handbackId, WRAP_STATUS_POLL_MS);
    }
  }, delayMs);
  handbackStatusPollTimer = timer;
}

/**
 * Run the once-a-second repaint while something on screen shows a running clock
 * — a step's elapsed time, or a handback's — and stop it when nothing does.
 *
 * The tick only repaints text and the slow marker (`wrapClockTick`); it never
 * opens, closes or dismisses anything and sends the controller no signal, so it
 * cannot drive the popover's lifecycle.
 *
 * @param {object} state - The controller state now
 */
function syncWrapClock(state) {
  const live = state.phase === 'following' && state.live && Number.isFinite(state.live.currentStepStartedAt);
  const fixing = state.phase === 'settled' && state.handback && state.handback.state === 'working';
  if (live || fixing) {
    if (!wrapClockTimer) wrapClockTimer = setInterval(wrapClockTick, 1000);
  } else if (wrapClockTimer) {
    clearInterval(wrapClockTimer);
    wrapClockTimer = null;
  }
}

/**
 * One clock tick: repaint what shows elapsed time. Paint only.
 */
function wrapClockTick() {
  paintWrapButton();
  paintLiveTiming();
  paintHandback();
}

/**
 * Mark the running step's row "Taking long — check the terminal" once it runs
 * past the slow threshold, and clear the note otherwise. A paint primitive.
 */
function paintLiveTiming() {
  const listEl = document.getElementById('wrapStepList');
  if (!listEl || !window.tcWrapDrawerHelpers) return;
  const run = wrapRunState();
  const timing = run.phase === 'following'
    ? window.tcWrapDrawerHelpers.liveStepTiming(run.live, Date.now())
    : null;
  for (const note of listEl.querySelectorAll('.wrap-step-slow')) {
    if (!timing || !timing.slow || note.dataset.stepId !== timing.stepId) note.remove();
  }
  if (!timing || !timing.slow) return;
  const row = Array.from(listEl.children).find((li) => li.dataset && li.dataset.stepId === timing.stepId);
  if (!row || row.querySelector('.wrap-step-slow')) return;
  const note = document.createElement('span');
  note.className = 'wrap-step-slow';
  note.dataset.stepId = timing.stepId;
  note.textContent = '⚠ Taking long — check the terminal';
  const main = row.querySelector('.wrap-step-main') || row;
  main.appendChild(note);
}

/**
 * Paint the handback's state onto the blocked row and the Retry button: the
 * row's status line, whether the handback button can send again, and Retry's
 * "Ready: Retry" emphasis. Targeted, never a re-render, so the decision widgets
 * keep the operator's choices. A paint primitive.
 */
function paintHandback() {
  const H = window.tcWrapDrawerHelpers;
  if (!H) return;
  const run = wrapRunState();
  const view = run.phase === 'settled'
    ? H.handbackView(run.handback, { nowMs: Date.now(), skewMs: run.live && run.live.skewMs })
    : null;
  const listEl = document.getElementById('wrapStepList');
  const line = listEl ? listEl.querySelector('.wrap-step-handback-status') : null;
  if (line) {
    line.hidden = !view;
    line.textContent = view ? view.detail : '';
    line.className = `wrap-step-handback-status${view ? ` wrap-step-handback-status--${view.tone}` : ''}`;
  }
  const btn = listEl ? listEl.querySelector('.wrap-step-handback') : null;
  if (btn && !btn.dataset.sending) {
    btn.disabled = Boolean(view && !view.canResend);
    btn.textContent = !view ? btn.dataset.label
      : (view.canResend ? 'Ask the session again' : 'Sent — the session is working on it');
  }
  syncRetryLabel();
}

/**
 * Paint the drawer for a controller transition. Repaints only on a real change
 * of what is shown: a settled report is drawn once, because redrawing it would
 * wipe the decision widget's checkboxes and selects under the operator.
 *
 * @param {object} prev - State before the signal
 * @param {object} next - State after it
 */
function paintWrapRun(prev, next) {
  // A report the operator toggled closed is kept in the popover, so opening it
  // again shows the same report with their choices still in its widgets. A live
  // run repaints on every frame anyway, so closing it just hides it.
  const heldReport = (phase) => phase === 'settled' || phase === 'stalled' || phase === 'lost' || phase === 'refused';
  if (!next.visible) {
    if (next.phase === 'idle' && prev.phase !== 'idle') hideWrapDrawer();
    else if (prev.visible) {
      if (heldReport(next.phase)) collapseWrapDrawer();
      else hideWrapDrawer();
    }
    return;
  }
  if (!prev.visible && !prev.unshown && prev.phase === next.phase && prev.runId === next.runId && heldReport(next.phase)) {
    expandWrapDrawer();
    return;
  }
  const entered = prev.phase !== next.phase || !prev.visible;
  switch (next.phase) {
    case 'following':
      if (entered || prev.live !== next.live || prev.transport !== next.transport || prev.runId !== next.runId) {
        renderLiveWrapDrawer(next.live, { retry: next.retry, streamLost: next.transport === 'poll' });
      }
      return;
    case 'settled':
      if (!entered) return;
      if (next.result && next.result.pipelineResult) {
        openWrapDrawer(next.result.pipelineResult, { sessionOutcome: next.result.sessionOutcome, handoffPublication: next.result.handoffPublication || null });
      } else {
        // A result WITHOUT a pipelineResult: the pipeline threw, or failed
        // before it ran. Show the run's real error — not the restart notice,
        // which would misdiagnose it. Nothing was committed (commit is last).
        openWrapDrawerNotice(
          'Wrap failed',
          (next.result && next.result.error)
            || 'The wrap failed before its pipeline produced a result. Nothing was committed; it is safe to start a new wrap.'
        );
      }
      return;
    case 'stalled':
      if (!entered) return;
      // The run was claimed and never settled. Everything the restart notice
      // asserts is UNKNOWN here: the registry's threshold is a generous
      // multiple of the worst observed pipeline wall-time, not a death
      // certificate, so this fires for a genuinely slow wrap as readily as for
      // a wedged one. Saying "nothing was committed; start another" would
      // invite a second pipeline alongside a live first one (#1314).
      openWrapDrawerNotice(
        'Wrap stopped reporting',
        'This wrap has not reported progress for a long time. TangleClaw cannot tell a wedged pipeline from a very slow one, '
        + 'so whether it is still running, and whether it committed anything, are both unknown here. '
        + 'Check the server log before starting another wrap — starting one now could run a second pipeline alongside a live first.'
      );
      return;
    case 'lost':
      if (!entered) return;
      // Followed, then the server stopped holding the run: a restart killed the
      // pipeline mid-flight. Its commit step never ran — say so and leave the
      // operator free to re-wrap.
      openWrapDrawerNotice(
        'Wrap did not survive a server restart',
        'The wrap pipeline was killed mid-run (most likely a server restart). Its commit step never ran, so nothing was committed. It is safe to start a new wrap.'
      );
      return;
    case 'interrupted': {
      // #1816/#2642: discovered only on page load, from the durable
      // checkpoint trail — never followed live, so unlike 'lost' there is no
      // run this tab watched end. `interruptedCommitStarted` is the one fact
      // worth naming: unlike 'lost' (commit never ran, by construction of
      // which step can throw), an interrupted run MAY have begun committing
      // before the restart, so this can't promise nothing was committed.
      if (!entered) return;
      const step = next.interruptedStepId ? ` at step "${next.interruptedStepId}"` : '';
      const commitNote = next.interruptedCommitStarted
        ? ' It may have already started committing — check the repository before starting another wrap.'
        : ' It had not started committing, so it is safe to start a new wrap.';
      openWrapDrawerNotice(
        'A wrap was interrupted',
        `A previous wrap${step} did not finish (most likely a server restart).${commitNote}`
      );
      return;
    }
    case 'refused':
      // Only a refused Retry is visible: its reason goes on the report it was
      // retrying. A refused first wrap shows its reason in the wrap modal.
      if (entered) {
        renderWrapDrawerError(next.error);
        if (lastRefusedStrandedItems) renderWrapDrawerStranded(lastRefusedStrandedItems);
      }
      return;
    default:
  }
}

/**
 * The `sessionStorage` key naming the run this tab follows, per project.
 * @returns {string}
 */
function followedWrapRunKey() {
  return `tc.wrap.followedRun.${projectName}`;
}

/**
 * Remember (or forget, with null) the run this tab follows, so a reload can
 * restore a report the operator has not closed. Per-tab and best-effort:
 * storage that is unavailable just means no restore.
 *
 * @param {string|null} runId
 */
function rememberFollowedWrapRun(runId) {
  try {
    if (runId) sessionStorage.setItem(followedWrapRunKey(), runId);
    else sessionStorage.removeItem(followedWrapRunKey());
  } catch { // storage refused (private mode, blocked site data) — restore simply won't happen
  }
}

/**
 * The run this tab was following before a reload, or null.
 * @returns {string|null}
 */
function recallFollowedWrapRun() {
  try {
    return sessionStorage.getItem(followedWrapRunKey());
  } catch { // storage refused — nothing to restore
    return null;
  }
}

/**
 * On page load, pick up a wrap run this page should be showing (#583): one
 * running now (its POST was sent from a page that is gone), or the run this
 * tab was following before a reload — including one that has since finished or
 * blocked, whose report the operator had not closed. Any other finished run
 * belongs to whichever page watched it, and re-opening it on every load would
 * resurface a report closed long ago.
 *
 * Neither of those: a restart cut a wrap off before it could `finish`, and
 * nothing is live to follow it (#1816/#2642). `/wrap/status` reports that as
 * `interrupted: true`, named by `interruptedStepId`/`interruptedCommitStarted`
 * rather than a `runId` with anything live behind it — dispatched once, here,
 * since this is the one place a project's wrap state is first read after load.
 *
 * #4312: a stopped run that still waits for an answer is shown whichever page
 * started it. Opened through its own link (`?wrap=<run id>`) the report is on
 * screen at once; otherwise only the Wrap button says so.
 *
 * @param {string|null} [linkedRunId] - The run the page's address names, from
 *   `linkedWrapRunId`. It can only choose WHICH report opens: nothing else is
 *   read from the address, and nothing is started by it.
 */
async function restoreWrapRunOnLoad(linkedRunId) {
  const status = await _probeWrapStatus(wrapStatusUrl());
  if (linkedRunId) {
    if (!status) {
      flashToast('The wrap report could not be read. Reload the page to try again.', 'toast-warn', 8000);
      return;
    }
    forgetLinkedWrapRun();
    const open = status.runId === linkedRunId && (status.running === true || Boolean(status.wrapBlocked));
    if (!open) flashToast('The wrap in this link is no longer open.', 'toast-warn', 8000);
    else if (status.running !== true) {
      adoptWrapRunChoices(status.options);
      dispatchWrapRun({ type: 'reopen', runId: status.runId, result: status.result, visible: true });
      return;
    }
  }
  if (!status || typeof status.runId !== 'string') {
    rememberFollowedWrapRun(null);
    return;
  }
  if (status.running === true) {
    adoptWrapRunChoices(status.options);
    dispatchWrapRun({ type: 'follow', runId: status.runId });
    return;
  }
  if (status.interrupted === true) {
    // #1816/#2642 — a restart cut a wrap off before `finish`; nothing is live
    // to follow, but the operator should still be told it happened. Checked
    // BEFORE the remembered-run fallback below, not after (PRR-A, PR #2846
    // Round 2): the run this tab remembers following is the SAME run the
    // registry now reports interrupted (the tab started it, then a restart
    // cut it off) at least as often as it is some other, genuinely-settled
    // run — falling through to 'follow' for it attaches no live stream,
    // repaints as 'lost' once the poll gives up, and reports a misdiagnosis
    // ("nothing was committed") that ignores `interruptedCommitStarted`. A
    // reload while still interrupted re-reaches this branch regardless of
    // what is remembered, since this check runs before that fallback either
    // way — `syncWrapRunEffects` re-remembers this run's id for its own
    // bookkeeping once dispatched, same as it does for every other phase.
    dispatchWrapRun({ type: 'interrupted', runId: status.runId, lastStepId: status.interruptedStepId, commitStarted: status.interruptedCommitStarted });
    return;
  }
  if (status.setAside !== true && status.runId === recallFollowedWrapRun()) {
    adoptWrapRunChoices(status.options);
    dispatchWrapRun({ type: 'follow', runId: status.runId });
    return;
  }
  if (status.wrapBlocked) {
    adoptWrapRunChoices(status.options);
    dispatchWrapRun({ type: 'reopen', runId: status.runId, result: status.result, visible: false });
  }
}

/**
 * The wrap run named by the page's address (`?wrap=<run id>`), or null (#4312).
 * @returns {string|null}
 */
function linkedWrapRunId() {
  return new URLSearchParams(window.location.search || '').get('wrap') || null;
}

/**
 * Take the answered `?wrap=` out of the address, so a reload or a bookmark does
 * not ask for a report that has been dealt with. The rest of the address stays.
 */
function forgetLinkedWrapRun() {
  const url = new URL(window.location.href);
  url.searchParams.delete('wrap');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Whether the followed run stopped and still waits for an answer (#4312): it
 * blocked or failed. A cancelled run was answered by the cancel.
 * @param {object} run - From `wrapRunState`
 * @returns {boolean}
 */
function wrapRunStopped(run) {
  const result = run.result;
  return (run.phase === 'settled' || run.phase === 'refused') && Boolean(result)
    && result.ok === false && result.outcome !== 'cancelled';
}

/**
 * Show or hide the drawer's "Keep working without a wrap" part (#4312). On a
 * delete-protected install a report opened from a link or after a reload has no
 * password in memory, and Retry needs one too, so the field is put in here. It
 * exists only while it is needed: a password field that is merely hidden makes
 * the browser offer saved logins elsewhere on the page.
 * @param {object} run - From `wrapRunState`
 */
function paintWrapSetAside(run) {
  const box = document.getElementById('wrapDrawerSetAside');
  if (!box) return;
  const show = wrapRunStopped(run) && !sessionState.ended;
  box.classList.toggle('hidden', !show);
  const slot = document.getElementById('wrapDrawerPasswordSlot');
  const needsPassword = show && run.visible && Boolean(sessionState.config && sessionState.config.deleteProtected);
  const field = slot.querySelector('.form-group');
  if (!needsPassword) {
    if (field) field.remove();
    return;
  }
  // A refused Retry may mean the password in memory is the wrong one.
  if (field || (currentWrapPassword && run.phase !== 'refused')) return;
  const group = document.createElement('div');
  group.className = 'form-group';
  const label = document.createElement('label');
  label.className = 'form-label';
  label.htmlFor = 'wrapDrawerPassword';
  label.textContent = 'Password, for Retry and for going on without a wrap';
  const input = document.createElement('input');
  input.type = 'password';
  input.className = 'password-input';
  input.id = 'wrapDrawerPassword';
  input.autocomplete = 'off';
  input.addEventListener('input', () => { currentWrapPassword = input.value; });
  group.appendChild(label);
  group.appendChild(input);
  slot.appendChild(group);
}

/**
 * "Keep working without a wrap" (#4312): tell the server that nobody will answer
 * this stopped run, which takes the mark off every device. Bound to the run on
 * screen, so a wrap that has started since is not touched. A refusal says the
 * server's reason and leaves the report as it is.
 */
async function requestWrapSetAside() {
  const { runId } = wrapRunState();
  if (!runId) return;
  const btn = document.getElementById('wrapDrawerSetAsideBtn');
  btn.disabled = true;
  const body = { runId };
  if (currentWrapPassword) body.password = currentWrapPassword;
  const answer = await apiMutate(`/api/sessions/${encodeURIComponent(projectName)}/wrap/set-aside`, 'POST', body);
  btn.disabled = false;
  if (!answer) {
    flashToast(api.lastError || 'The wrap could not be set aside.', 'toast-warn', 8000);
    return;
  }
  flashToast(answer.note || 'The session goes on without a wrap.', 'toast-ok', 8000);
  if (wrapRunState().runId !== runId) return;
  dispatchWrapRun({ type: 'dismiss' });
  const wrapBtn = document.getElementById('wrapBtn');
  if (wrapBtn) wrapBtn.focus();
}

/**
 * Take back the choices a Retry replays from the run this page is following
 * again after a reload (#1492). Retry keeps them in page memory, which a reload
 * wipes. A forgotten Hold would otherwise let the next Retry cut the release
 * the operator refused. The server recorded them when the run started.
 *
 * @param {*} options - `status.options` from `/wrap/status`.
 */
function adoptWrapRunChoices(options) {
  const choices = window.tcWrapDrawerHelpers.replayChoicesFromOptions(options);
  wrapReleaseChoice = choices.release;
  wrapBumpLevel = choices.bumpLevel;
  wrapSkipPreflight = choices.skipPreflight;
  wrapUntrackState = choices.untrackState;
  wrapPathDecisions = choices.pathDecisions;
  wrapPathDecisionBasis = choices.pathDecisionBasis;
  wrapSkippedAiSteps = choices.skipAiContent;
  wrapProceedPastStranded = choices.proceedPastStranded;
  wrapKeepRunning = choices.keepSessionRunning;
  // #3282 — read straight from the recorded options: only a run started with
  // the literal true was automated.
  wrapAutoMode = Boolean(options && typeof options === 'object' && options.auto === true);
}

/**
 * Read `/wrap/status` without touching `api()`'s shared error side channel.
 * Own request (`tcFetch`, which touches no shared state) and own error handling:
 * a failure here is a probe that did not answer, never a claim about the wrap
 * the operator is waiting on. `postWrap` reads `api.lastError` after its POST,
 * and a probe written through `api()` would reset it and replace the server's
 * reason with "Wrap failed." — the defect #83 exists to prevent.
 *
 * @param {string} statusUrl - The status endpoint for this project.
 * @returns {Promise<object|null>} The parsed status, or null on any failure.
 */
async function _probeWrapStatus(statusUrl) {
  try {
    const res = await tcFetch(statusUrl);
    if (!res.ok) return null;
    // A service-worker cache stand-in is not the server answering (#709).
    if (res.headers && res.headers.get && res.headers.get('X-TC-Cache-Fallback')) return null;
    return await res.json();
  } catch { // a probe that could not run is simply no answer yet
    return null;
  }
}

/**
 * Subscribe to a wrap run's progress stream. Every frame goes to the
 * controller as an `event` signal, subscribed by the names the server declares
 * (`public/wrap-stream-events.js`) — a name missing here would be an event the
 * browser silently never delivers.
 *
 * Error handling follows `EventSource` semantics: a transient drop puts it in
 * CONNECTING and it reconnects on its own, sending `Last-Event-ID` so the
 * server resumes rather than replays; only a CLOSED source is terminal (a 404
 * after a server restart, a proxy that will not carry `text/event-stream`), and
 * that tells the controller to fall back to polling the run's status. A browser
 * with no `EventSource` goes straight to the poll.
 *
 * @param {string} runId - The run to watch
 */
function startWrapStream(runId) {
  stopWrapStream();
  currentWrapStreamRunId = runId;
  if (typeof EventSource !== 'function') {
    Promise.resolve().then(() => dispatchWrapRun({ type: 'stream-lost', runId }));
    return;
  }
  const H = window.tcWrapDrawerHelpers;
  const es = new EventSource(H.wrapStreamUrl(projectName, runId));
  currentWrapStream = es;
  const handle = (type) => (msg) => {
    if (currentWrapStream !== es) return;
    let data;
    try {
      data = JSON.parse(msg.data);
    } catch { // a malformed frame is a spectator's problem, never the wrap's — the run's status still has the truth
      console.warn('[wrap] live progress: discarded a malformed frame', { type });
      return;
    }
    // `receivedAt` against the frame's `sentAt` is how the page measures its clock
    // against the server's, so a step's elapsed time is right on a phone whose
    // clock is off (`tcWrapDrawerHelpers.foldSkew`).
    dispatchWrapRun({ type: 'event', runId, event: { ...data, type, receivedAt: Date.now() } });
  };
  for (const type of window.tcWrapStreamEvents.WRAP_STREAM_EVENT_TYPES) {
    es.addEventListener(type, handle(type));
  }
  es.onerror = () => {
    if (currentWrapStream !== es) return;
    if (es.readyState !== EventSource.CLOSED) return; // reconnecting on its own
    // Terminal, and otherwise silent: the common shape is a stream that died
    // before its first frame, which leaves nothing on screen to say so.
    console.warn('[wrap] live progress unavailable — the stream closed; following the run by status instead.', { runId });
    dispatchWrapRun({ type: 'stream-lost', runId });
  };
}

/**
 * Close the progress stream, if any. Idempotent.
 */
function stopWrapStream() {
  if (currentWrapStream) currentWrapStream.close();
  currentWrapStream = null;
  currentWrapStreamRunId = null;
}

/**
 * Close every stream this page holds open (#3515). Registered on `pagehide`:
 * an EventSource keeps one of the browser's six HTTP/1.1 connections to this
 * origin until it is closed, and a closed or navigated-away tab used to keep
 * holding its streams until the browser got round to tearing the page down,
 * while every other TangleClaw tab waited for a free slot. Idempotent, like
 * the stop functions it calls.
 * @returns {void}
 */
function closeSessionStreams() {
  stopHandbackStream();
  stopWrapStream();
  if (currentGovernedWrapStream) {
    currentGovernedWrapStream.close();
    currentGovernedWrapStream = null;
  }
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', closeSessionStreams);
}

/**
 * Ask `/wrap/status` about a run after `delayMs`, and keep asking while the
 * controller still follows it by poll. One pending poll at a time. A failed
 * probe is a connection blip, not an answer — the run outlives it, so the next
 * poll simply asks again.
 *
 * @param {string} runId - The run being followed
 * @param {number} delayMs - Wait before this poll
 */
function scheduleWrapStatusPoll(runId, delayMs) {
  if (wrapStatusPollTimer) return;
  const timer = setTimeout(async () => {
    const status = await _probeWrapStatus(wrapStatusUrl());
    // Cancelled while the probe was out (the run settled another way, or the
    // page moved on): this answer belongs to nobody.
    if (wrapStatusPollTimer !== timer) return;
    wrapStatusPollTimer = null;
    dispatchWrapRun({ type: 'status', runId, status });
    const s = wrapRunState();
    if (s.phase === 'following' && s.transport === 'poll' && s.runId === runId) {
      scheduleWrapStatusPoll(runId, WRAP_STATUS_POLL_MS);
    }
  }, delayMs);
  wrapStatusPollTimer = timer;
}

/**
 * Cancel a pending status poll. Idempotent.
 */
function cancelWrapStatusPoll() {
  if (wrapStatusPollTimer) clearTimeout(wrapStatusPollTimer);
  wrapStatusPollTimer = null;
}

/**
 * Paint the drawer from the live view of a running wrap (#185): the banner
 * says which step of how many, every announced step is a row (pending,
 * running, or settled with the runner's own status, output and blockers),
 * and the decision widget and Retry/Done stay hidden — there is nothing to
 * decide about a run that has not finished. Rows go through `renderStepRow`
 * so a running step gets the `--running` tone the stylesheet reserved.
 *
 * @param {object|null} live - From `tcWrapDrawerHelpers.applyWrapStreamEvent`, or a Retry's seed
 * @param {{retry: boolean, streamLost: boolean}} opts - Banner wording
 */
function renderLiveWrapDrawer(live, opts) {
  const H = window.tcWrapDrawerHelpers;
  // The modal's job ended when the run started; the drawer is the surface now.
  closeWrapModal(true);
  const asResult = H.liveWrapAsPipelineResult(live);
  // "Copy report" serialises the run so far.
  currentWrapPipelineResult = asResult;
  currentWrapBaseStatus = null;
  sessionState.wrapDrawerOpen = true;
  cancelEndedCountdown();

  paintWrapStatus(
    opts && opts.streamLost ? H.streamUnavailableStatus() : H.summarizeLiveStatus(live, { retry: Boolean(opts && opts.retry) }),
    null,
    null
  );

  const skipRoll = document.getElementById('wrapDrawerSkipRoll');
  skipRoll.innerHTML = '';
  skipRoll.classList.add('hidden');

  const listEl = document.getElementById('wrapStepList');
  listEl.innerHTML = '';
  for (const r of asResult.results) {
    listEl.appendChild(renderStepRow(H.buildStepRow(r, { blockedAt: asResult.blockedAt })));
  }

  const decisionEl = document.getElementById('wrapDrawerDecision');
  decisionEl.innerHTML = '';
  decisionEl.classList.add('hidden');
  document.getElementById('wrapDrawerRetryBtn').classList.add('hidden');
  document.getElementById('wrapDrawerDoneBtn').classList.add('hidden');
  // #1707 — while a run is live this control only hides the drawer, so it says
  // so; the run keeps going and the Wrap button reopens it. Stopping the run is
  // the separate Cancel control below, offered only while it can be honoured.
  const hideBtn = document.getElementById('wrapDrawerCancelBtn');
  hideBtn.textContent = 'Hide';
  hideBtn.title = 'Hide this panel. The wrap keeps running; the Wrap button reopens it.';
  paintLiveSessionControls(live);

  paintLiveTiming();
  expandWrapDrawer();
}

/**
 * #1707 — what this page knows about a cancel it sent: the run it was for,
 * whether the server accepted it, and the step it said was still finishing.
 * Reset whenever the page follows a different run.
 * @type {{runId: (string|null), requested: boolean, finishingStepId: (string|null)}}
 */
let wrapCancelState = { runId: null, requested: false, finishingStepId: null };

/**
 * #1708 / #1707 — paint the live drawer's planned-session line and its Cancel
 * control from the live view. Words and states come from the pure helpers, so
 * the page cannot promise more than the server does.
 *
 * @param {object|null} live - From `tcWrapDrawerHelpers.applyWrapStreamEvent`
 */
function paintLiveSessionControls(live) {
  const H = window.tcWrapDrawerHelpers;
  const runId = wrapRunState().runId || null;
  if (wrapCancelState.runId !== runId) wrapCancelState = { runId, requested: false, finishingStepId: null };

  const plannedEl = document.getElementById('wrapDrawerPlanned');
  const line = H.plannedSessionLine(live);
  plannedEl.textContent = line || '';
  plannedEl.classList.toggle('hidden', !line);

  const control = H.liveCancelControl(live, wrapCancelState);
  const abortBtn = document.getElementById('wrapDrawerAbortBtn');
  abortBtn.textContent = control.label;
  abortBtn.disabled = control.disabled || !runId;
  abortBtn.classList.toggle('hidden', !control.show);
  const noteEl = document.getElementById('wrapDrawerCancelNote');
  noteEl.textContent = control.note || '';
  noteEl.classList.toggle('hidden', !control.note);
}

/**
 * Take the live-only controls off the drawer: a settled report, a notice and
 * an error have no run left to plan for or cancel.
 */
function hideLiveSessionControls() {
  document.getElementById('wrapDrawerPlanned').classList.add('hidden');
  document.getElementById('wrapDrawerCancelNote').classList.add('hidden');
  document.getElementById('wrapDrawerAbortBtn').classList.add('hidden');
  const hideBtn = document.getElementById('wrapDrawerCancelBtn');
  hideBtn.removeAttribute('title');
}

/**
 * #1707 — ask the server to stop the followed run at its next step boundary.
 * The server decides: a 202 disables the control and says which step is still
 * finishing; a 409 (past the commit step) or any other refusal shows the
 * server's own reason and leaves the drawer following the run, which is what
 * it is actually doing.
 */
async function requestWrapCancel() {
  const runId = wrapRunState().runId;
  if (!runId) return;
  const abortBtn = document.getElementById('wrapDrawerAbortBtn');
  abortBtn.disabled = true;
  const body = { runId };
  if (currentWrapPassword) body.password = currentWrapPassword;
  const result = await apiMutate(`/api/sessions/${encodeURIComponent(projectName)}/wrap/cancel`, 'POST', body);
  if (wrapRunState().runId !== runId) return;
  if (result && result.cancelRequested === true) {
    wrapCancelState = { runId, requested: true, finishingStepId: result.finishingStepId || null };
  } else {
    const toast = document.getElementById('toast');
    if (toast) {
      toast.textContent = api.lastError || 'The wrap could not be cancelled.';
      toast.className = 'toast toast-warn visible';
      setTimeout(() => { toast.classList.remove('visible'); }, 5000);
    }
  }
  paintLiveSessionControls(wrapRunState().live || null);
}

// ── Wrapping State ──

/**
 * Show wrapping state UI — pinwheel dot, disable action buttons, show wrapping bar.
 * Terminal stays visible so user can watch the wrap.
 */
function showWrappingState() {
  sessionState.wrapping = true;
  sessionState.wrapIdleModalShown = false;
  sessionState.wrapIdleCount = 0;
  // A wrap starting while a reconnect episode is live would otherwise leave
  // BOTH .reconnecting and .wrapping on the dot \u2014 same visual-conflict bug
  // as the ended transitions (PRR-B finding).
  cancelReconnectEpisode();

  const dot = document.getElementById('statusDot');
  dot.classList.add('wrapping');
  setPillDetail(document.getElementById('statusPill'), 'Wrapping\u2026');

  // Disable cmd buttons but keep kill enabled as escape hatch. The Wrap button
  // stays live: it is the run's surface and toggles its popover (paintWrapButton).
  document.getElementById('killBtn').disabled = false;
  document.getElementById('cmdBtn').disabled = true;
  document.getElementById('commandSend').disabled = true;

  // Show wrapping bar
  document.getElementById('sessionWrapping').classList.remove('hidden');
  document.getElementById('sessionWrapIdle').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('sessionWrapIdle'));
}

/**
 * Undo `showWrappingState` for a wrap that finished BLOCKED (#583) — the
 * session is still alive, so the operator gets their action buttons back
 * and the wrapping bar goes away. No-op once the session has ended
 * (`handleSessionEnded`/`handleWrapCompleted` own that state and must not
 * have buttons re-enabled under them).
 */
function clearWrappingState() {
  if (sessionState.ended) return;
  sessionState.wrapping = false;

  const dot = document.getElementById('statusDot');
  dot.classList.remove('wrapping');
  setPillDetail(document.getElementById('statusPill'), 'Active');

  document.getElementById('killBtn').disabled = false;
  document.getElementById('cmdBtn').disabled = false;
  document.getElementById('commandSend').disabled = false;

  document.getElementById('sessionWrapping').classList.add('hidden');
}

/**
 * Cancel a ticking session-ended auto-redirect countdown (#583). The #268
 * rule is drawer-open ⇒ no auto-redirect; when the drawer opens after the
 * countdown already started (reattach race), the countdown must die rather
 * than navigate the report away mid-read. Idempotent.
 */
function cancelEndedCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  const countdownEl = document.getElementById('countdown');
  if (countdownEl) countdownEl.textContent = '';
}

/**
 * Open the wrap drawer as a plain notice (#583) — status banner + message,
 * no step list — for outcomes that have no pipeline result to render
 * (e.g. the watched run was killed by a server restart).
 *
 * @param {string} label - Banner headline.
 * @param {string} detail - Explanation the operator acts on.
 */
function openWrapDrawerNotice(label, detail) {
  sessionState.wrapDrawerOpen = true;
  hideLiveSessionControls();
  cancelEndedCountdown();
  document.getElementById('wrapStepList').innerHTML = '';
  document.getElementById('wrapDrawerDecision').innerHTML = '';
  document.getElementById('wrapDrawerDecision').classList.add('hidden');
  document.getElementById('wrapDrawerRetryBtn').classList.add('hidden');
  document.getElementById('wrapDrawerDoneBtn').classList.remove('hidden');
  document.getElementById('wrapDrawerCancelBtn').textContent = 'Close';
  renderWrapDrawerError(detail);
  const statusEl = document.getElementById('wrapDrawerStatus');
  if (statusEl.firstChild) statusEl.firstChild.textContent = label;
  // renderWrapDrawerError mirrored a "Retry failed" label; this notice overrode it,
  // so keep the report mirror in step with the displayed label.
  currentWrapDisplayedStatus = { label, tone: 'error', detail };
  expandWrapDrawer();
}

/**
 * Show the wrap-idle modal. Tmux stays alive — user must explicitly choose
 * to finalize ("Return to Projects"), dismiss ("Resume working"), or click
 * the backdrop. Sticky once shown — see #98.
 */
function showWrapIdleModal() {
  sessionState.wrapIdleModalShown = true;
  document.getElementById('sessionWrapIdle').classList.add('open');
  document.getElementById('wrapReturnBtn').disabled = false;
  document.getElementById('wrapResumeBtn').disabled = false;
  if (typeof tcOpenModalDialog === 'function') tcOpenModalDialog(document.getElementById('sessionWrapIdle'));
}

/**
 * Dismiss the wrap-idle modal without finalizing. Resets the idle counter so
 * the modal can re-appear if the AI goes idle again for another threshold window.
 */
function resumeFromWrapIdle() {
  sessionState.wrapIdleModalShown = false;
  sessionState.wrapIdleCount = 0;
  document.getElementById('sessionWrapIdle').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('sessionWrapIdle'));
}

/**
 * "Return to Projects" handler from the wrap-idle modal. Finalizes the wrap
 * (POST /wrap/complete kills tmux on the server), then transitions to the
 * ended state and navigates back to projects. Guarded against re-entry.
 * If the POST fails (network/server error), tmux is still alive — re-enable
 * the modal buttons so the user can retry instead of getting silently bounced.
 */
async function confirmReturnFromWrapIdle() {
  if (sessionState.wrapCompleting) return;
  sessionState.wrapCompleting = true;
  document.getElementById('wrapReturnBtn').disabled = true;
  document.getElementById('wrapResumeBtn').disabled = true;

  const data = await apiMutate(
    `/api/sessions/${encodeURIComponent(projectName)}/wrap/complete`,
    'POST',
    {}
  );

  if (!data) {
    // POST failed — tmux still alive, let the user retry or resume.
    sessionState.wrapCompleting = false;
    document.getElementById('wrapReturnBtn').disabled = false;
    document.getElementById('wrapResumeBtn').disabled = false;
    const toast = document.getElementById('toast');
    if (toast) {
      toast.textContent = api.lastError || 'Could not finalize wrap. Try again or click Resume working.';
      toast.className = 'toast toast-warn visible';
      setTimeout(() => { toast.classList.remove('visible'); }, 5000);
    }
    return;
  }

  handleWrapCompleted();
  // After finalizing, the user explicitly asked to return — navigate now.
  window.location.href = '/';
}

/**
 * Finalize a wrap whose pane the server reports as gone.
 *
 * The status endpoint is a read and no longer completes wraps on its own (#910),
 * so the page turns that observation into the action. Unlike
 * `confirmReturnFromWrapIdle` there is no navigation and no operator decision
 * involved — the session is already over; this only records it.
 *
 * A failure is not retried in a loop: `wrapCompleting` stays set so the next poll
 * does not fire a second POST, and the operator is told. Nothing is lost by
 * waiting — the session stays `active`, so the Kill button still reaches it and
 * the next launch's stale-pane cleanup still claims it. (This whole path is
 * unreachable today: the server no longer sends `wrapFinished` — #1302.)
 * @returns {Promise<void>}
 */
async function finalizeFinishedWrap(sessionId) {
  sessionState.wrapCompleting = true;
  // Name the session that was observed finished. The route resolves its target
  // by project and then kills tmux and commits the repository, so a relaunch
  // between the poll and this POST could otherwise receive both.
  const data = await apiMutate(
    `/api/sessions/${encodeURIComponent(projectName)}/wrap/complete`,
    'POST',
    sessionId === undefined || sessionId === null ? {} : { sessionId }
  );
  if (!data) {
    const toast = document.getElementById('toast');
    if (toast) {
      toast.textContent = api.lastError
        || 'The session finished wrapping, but recording it failed. It will be recovered at the next launch.';
      toast.className = 'toast toast-warn visible';
      setTimeout(() => { toast.classList.remove('visible'); }, 5000);
    }
    return;
  }
  handleWrapCompleted();
}

/**
 * Handle wrap completion — tmux is gone. Show ended bar with no auto-redirect;
 * user must click "Back to Projects" or "Stay" themselves.
 *
 * Takes no argument: its callers hold different shapes (a status payload, and the
 * body of `POST /wrap/complete`) and this reads neither — it paints a fixed
 * terminal state.
 */
function handleWrapCompleted() {
  sessionState.utilityRaw?.stop();
  sessionState.ended = true;
  sessionState.wrapping = false;
  sessionState.wrapCompleting = false;
  sessionState.wrapIdleModalShown = false;
  stopPolling();
  cancelReconnectEpisode();
  startEndedWatch();

  // Hide wrap-related bars
  document.getElementById('sessionWrapping').classList.add('hidden');
  document.getElementById('sessionWrapIdle').classList.remove('open');
  if (typeof tcCloseModalDialog === 'function') tcCloseModalDialog(document.getElementById('sessionWrapIdle'));

  const dot = document.getElementById('statusDot');
  dot.classList.remove('wrapping');
  dot.classList.add('ended');
  setPillDetail(document.getElementById('statusPill'), 'Session wrapped');

  // Disable action buttons
  document.getElementById('wrapBtn').disabled = true;
  document.getElementById('killBtn').disabled = true;
  document.getElementById('cmdBtn').disabled = true;
  document.getElementById('commandSend').disabled = true;

  // Show ended bar — no countdown for the wrap-completed path. The countdown
  // span is reused by handleSessionEnded (unexpected tmux death) only.
  const endedBar = document.getElementById('sessionEnded');
  endedBar.classList.remove('hidden');
  document.getElementById('countdown').textContent = '';

  // This path carries no status payload, so read one to decide whether to offer
  // Restart Session. A failed read resolves null and leaves the button hidden.
  return readRelaunchStatus().then(applyRelaunchEligibility);
}

// ── Event Bindings ──

/**
 * Did a click originate inside an element matching `selector`?
 *
 * Reads the event's propagation path, which the DOM fixes at DISPATCH time —
 * deliberately NOT a live `e.target.closest(selector)` query, which is evaluated
 * when the handler runs and lies once an inner handler has re-rendered.
 *
 * #566: the loops panel's delegated handlers replace `panel.innerHTML`, which
 * orphans the clicked button before this document-level dismiss listener sees
 * the event. `closest()` on an orphan walks no ancestors and returns null, so
 * every in-panel click read as "outside" and the panel dismissed itself. Only
 * controls that happened to `await` an HTTP call first were safe (the await let
 * the event finish bubbling before the re-render) — the synchronous ones
 * (Send feedback, Transcript-collapse) broke. Reading the dispatch-time path
 * makes the verdict independent of what handlers do to the DOM afterwards.
 *
 * @param {Event} event - The click event.
 * @param {string} selector - CSS selector for the container to test against.
 * @returns {boolean} True when the click originated inside a matching element.
 */
function clickHitsSelector(event, selector) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path && path.length) {
    return path.some((node) => node && typeof node.matches === 'function' && node.matches(selector));
  }
  // Fallback for environments without composedPath: the live query, which is
  // correct whenever the target is still attached.
  const target = event.target;
  return !!(target && typeof target.closest === 'function' && target.closest(selector));
}

function bindEvents() {
  const $ = (id) => document.getElementById(id);

  // The Master settings modal, built from the same component the dashboard uses
  // (`tcCreateMasterSettings` in api-helper.js). Mounting it here is what makes
  // the Master's settings reachable without leaving the session; the control
  // that opens it arrives with the Master control bar. Neither page owns a copy
  // of the markup or the Hard-rules editor.
  masterSettings = window.tcCreateMasterSettings({
    api,
    apiMutate,
    esc,
    buildEngineOptions,
    state: sessionState,
    // The bar owns a status line, so a failed open is now VISIBLE rather than
    // console-only. Before this, a Master whose status fetch failed looked
    // exactly like a gear that does nothing.
    onOpenError: (message) => { if (masterBar) masterBar.setError(message); },
    // The gear and the bar are two controls for one setting, and on this
    // surface the gear sits INSIDE the bar. A save here must move the toggle,
    // or the operator watches it keep saying the old level.
    onSaved: () => { if (masterBar) masterBar.loadAccess(); },
    // #2874 — same cross-link as the dashboard's Master Settings modal.
    onOpenAdvisorSettings: openAdvisorSettingsFromMaster
  });
  masterSettings.mount();

  // The chime control mounts here, with its siblings, rather than at the end of
  // initSession: the persisted value is already in hand, and mounting late left
  // the button reading "off" on a session that will chime — through four awaits,
  // and never at all on the project-not-found path, where every neighbouring
  // banner button is live. That is the same lie #1181 exists to retire.
  chimeControl.mount(sessionState.chimeEnabled);

  // The settings-warnings banner (#758), from the same builder the dashboard's
  // markup uses, so the two cannot drift.
  const warnHost = document.getElementById('settingsWarningsHost');
  if (warnHost) warnHost.innerHTML = window.tcSettingsWarningsMarkup();

  // The Master control bar. Same component as the dashboard panel, so the two
  // surfaces cannot drift; only the ids and the label differ.
  masterBar = window.tcCreateMasterControlBar({
    doc: document,
    rootId: 'masterDrawerBar',
    prefix: 'masterDrawer',
    title: 'Admin-PM',
    api,
    apiMutate,
    esc,
    onRetry: ensureMasterDrawerAttached,
    wakeTarget() {
      return sessionState.masterRaw?.inspect() || null;
    },
    // Clear any previous failure before opening: a stale error line beside a
    // modal that just opened fine is its own lie.
    onOpenSettings: () => { masterBar.setError(''); masterSettings.open(); }
  });
  masterBar.mount();

  // The Advisor control bar (#2819). Same component as the dashboard panel.
  advisorBar = window.tcCreateAdvisorControlBar({
    doc: document,
    rootId: 'advisorDrawerBar',
    prefix: 'advisorDrawer',
    api,
    apiMutate,
    esc,
    onLaunch: ensureAdvisorDrawerAttached
  });
  advisorBar.mount();
  // Classic session pages do not mount the dashboard privacy control.
  const syncRawPrivacy = () => {
    let allow = false;
    try {
      const saved = window.localStorage.getItem('tc_privacyBlur');
      allow = saved === '0' || saved === null;
    } catch { /* storage unavailable */ }
    document.documentElement.setAttribute('data-tc-raw-allowed', allow ? 'yes' : 'no');
  };
  syncRawPrivacy();
  window.addEventListener('storage', syncRawPrivacy);
  attachMasterDrawerFrame();
  attachAdvisorDrawerFrame();
  $('advisorBtn').addEventListener('click', openAdvisorDrawer);
  $('advisorCloseBtn').addEventListener('click', closeAdvisorDrawer);
  $('advisorBackdrop').addEventListener('click', closeAdvisorDrawer);

  // Close banner popovers on outside click; see `onBannerOutsideClick`.
  bindPillDetails();
  document.addEventListener('click', onBannerOutsideClick);
  document.addEventListener('click', (e) => {
    // v2 T4 — the loops panel dismisses on outside click like the inbox/peers
    // popovers, which the shared control now handles for itself in `mount()`.
    if (!clickHitsSelector(e, '.medusa-control')) medusaLoops.closePanel();
    // #2352 — same rule, same cluster.
    if (!clickHitsSelector(e, '.medusa-control')) closePermissionRequestsPanel();
  });

  // Medusa session-comms control (MED-2K9P Chunk 02): heads = toggle listener,
  // hover = recent-peers popover (desktop), badge = open inbox, the panel's ✕ /
  // Escape / outside click = close. All bound by the shared component (#996).
  medusaControl.mount();
  // Loop setup modal + loops chip/panel (MED-2K9P v2 T3/T4), extracted to the
  // sibling shared component for #1083 — binds the ➤ button, Launch/Cancel,
  // the judge-mode/size-count inputs, the ⟳ chip and the panel's delegated
  // row controls (force-done, closeout, feedback, transcript) in one call.
  medusaLoops.mount();
  // Engine failover modal (#109) — binds its own buttons only; deliberately
  // not part of the Escape/outside-click cluster above, since it must never
  // auto-dismiss.
  engineFailoverModal.mount();
  // Secure clipboard modal (#1032) — opened explicitly by its own banner
  // button; binds its own Cancel/Save/Paste buttons and backdrop click.
  secureClipboardModal.mount();
  const secureClipboardBtn = $('secureClipboardBtn');
  if (secureClipboardBtn) secureClipboardBtn.addEventListener('click', () => secureClipboardModal.open());
  // #2352 — the badge chip opens/closes the pending-permissions panel; its
  // row controls are delegated since the panel's content re-renders every poll.
  const permissionRequestsChip = $('permissionRequestsChip');
  if (permissionRequestsChip) permissionRequestsChip.addEventListener('click', togglePermissionRequestsPanel);
  const permissionRequestsPanel = $('permissionRequestsPanel');
  if (permissionRequestsPanel) {
    permissionRequestsPanel.addEventListener('click', (e) => {
      if (e.target.closest('.permission-requests-close')) { closePermissionRequestsPanel(); return; }
      const btn = e.target.closest('.permission-request-grant, .permission-request-refuse');
      if (!btn) return;
      const row = btn.closest('.permission-request-row');
      if (row) decidePermissionRequestFromUi(row.dataset.requestId, btn.dataset.decision, row.dataset.scope);
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // The inbox panel's Escape is bound by the shared Medusa control (#996);
    // the loop modal/panel's own close methods are already safe when closed.
    medusaLoops.closeModal();
    medusaLoops.closePanel();
    const permissionRequestsPanelEsc = $('permissionRequestsPanel');
    if (permissionRequestsPanelEsc && !permissionRequestsPanelEsc.hidden) closePermissionRequestsPanel();
    const catcher = $('pasteCatcher');
    if (catcher && catcher.classList.contains('open')) closePasteCatcher();
    // Pill details open from the keyboard (Enter/Space), so they must close
    // from it too (#104).
    closeBannerPopovers();
    if ($('banner').classList.contains('is-open')) {
      setBannerMenu(false);
      $('bannerMenuBtn').focus();
    }
    // The wrap popover closes without letting its run go, and focus returns to
    // the Wrap button that opens it again.
    const wrapDrawer = $('wrapDrawer');
    if (wrapDrawer && wrapDrawer.classList.contains('open')) {
      collapseWrapPopover();
      const wrapBtn = $('wrapBtn');
      if (wrapBtn) wrapBtn.focus();
    }
  });

  // Banner buttons
  $('copyBtn').addEventListener('click', copyTerminalSelection);
  $('pasteBtn').addEventListener('click', pasteToTerminal);
  $('pasteCatcherInsert').addEventListener('click', insertFromPasteCatcher);
  $('pasteCatcherCancel').addEventListener('click', closePasteCatcher);
  $('pasteCatcher').addEventListener('click', (e) => {
    // Backdrop tap closes; e.currentTarget comparison is dispatch-time-safe
    // (no re-render races — the #566 composedPath hazard doesn't apply).
    if (e.target === e.currentTarget) closePasteCatcher();
  });
  $('keybarEsc').addEventListener('click', () => sendTerminalInput('\x1b'));
  $('keybarTab').addEventListener('click', () => sendTerminalInput('\t'));
  $('keybarUp').addEventListener('click', () => sendTerminalInput('\x1b[A'));
  $('keybarDown').addEventListener('click', () => sendTerminalInput('\x1b[B'));
  $('keybarLeft').addEventListener('click', () => sendTerminalInput('\x1b[D'));
  $('keybarRight').addEventListener('click', () => sendTerminalInput('\x1b[C'));
  $('keybarCtrl').addEventListener('click', toggleCtrlArmed);
  $('uploadBtn').addEventListener('click', openUploadModal);
  $('cmdBtn').addEventListener('click', toggleCommandBar);
  $('bannerMenuBtn').addEventListener('click', () => setBannerMenu(!$('banner').classList.contains('is-open')));
  $('banner').addEventListener('click', onBannerMenuClick);
  $('terminalTextBtn').addEventListener('click', toggleTerminalText);
  window.addEventListener('resize', applyTerminalLayout);
  $('moreBtn').addEventListener('click', toggleMoreMenu);
  $('moreMenu').addEventListener('click', onMoreMenuClick);
  $('peekBtn').addEventListener('click', openPeek);
  $('masterBtn').addEventListener('click', openMasterDrawer);
  $('masterCloseBtn').addEventListener('click', closeMasterDrawer);
  $('masterBackdrop').addEventListener('click', closeMasterDrawer);
  $('settingsBtn').addEventListener('click', openSettings);
  $('wrapBtn').addEventListener('click', onWrapButtonClick);
  $('killBtn').addEventListener('click', openKillModal);

  // Stay button — cancel the auto-redirect countdown set by handleSessionEnded
  // (unexpected tmux death). The wrap-completed path doesn't start a countdown
  // anymore, so clicking Stay there is a no-op except for disabling the button.
  $('stayBtn').addEventListener('click', () => {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    $('countdown').textContent = 'Staying';
    $('stayBtn').disabled = true;
  });

  $('relaunchBtn').addEventListener('click', onRelaunchClick);

  // Wrap-idle modal buttons + backdrop click
  $('wrapReturnBtn').addEventListener('click', confirmReturnFromWrapIdle);
  $('wrapResumeBtn').addEventListener('click', resumeFromWrapIdle);
  $('sessionWrapIdle').addEventListener('click', (e) => {
    // Don't dismiss while a Return-to-Projects POST is in flight (Critic NIT).
    // Either the POST will succeed (modal hidden via handleWrapCompleted) or
    // fail (toast surfaced via confirmReturnFromWrapIdle's error path), and
    // the modal stays put either way until that resolves.
    if (sessionState.wrapCompleting) return;
    if (e.target === e.currentTarget) resumeFromWrapIdle();
  });

  // Upload modal
  $('uploadFile').addEventListener('change', handleFileSelect);
  $('uploadCancelBtn').addEventListener('click', closeUploadModal);
  $('uploadSubmitBtn').addEventListener('click', submitUpload);
  $('uploadModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeUploadModal();
  });

  // Command bar
  $('commandSend').addEventListener('click', () => {
    sendCommand($('commandInput').value.trim());
  });
  $('commandInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendCommand($('commandInput').value.trim());
    }
  });

  // Peek drawer
  $('peekClose').addEventListener('click', closePeek);
  $('peekRefresh').addEventListener('click', refreshPeek);
  $('peekCopy').addEventListener('click', copyPeekText);
  $('peekBackdrop').addEventListener('click', closePeek);

  // Peek search
  $('peekSearchBtn').addEventListener('click', openPeekSearch);
  $('peekSearchClose').addEventListener('click', closePeekSearch);
  $('peekSearchNext').addEventListener('click', peekSearchNext);
  $('peekSearchPrev').addEventListener('click', peekSearchPrev);

  // Search input: debounced live search + keyboard navigation
  let peekSearchTimer = null;
  $('peekSearchInput').addEventListener('input', (e) => {
    clearTimeout(peekSearchTimer);
    peekSearchTimer = setTimeout(() => executePeekSearch(e.target.value), 150);
  });
  $('peekSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) { peekSearchPrev(); } else { peekSearchNext(); }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePeekSearch();
    }
  });

  // Cmd/Ctrl+F when peek is open opens search instead of browser find
  document.addEventListener('keydown', (e) => {
    if (sessionState.peekOpen && (e.metaKey || e.ctrlKey) && e.key === 'f') {
      e.preventDefault();
      openPeekSearch();
    }
  });

  // Jump buttons
  $('peekJumpTop').addEventListener('click', () => {
    const content = $('peekContent');
    content.scrollTop = 0;
    peekStickyScroll = false;
  });
  $('peekJumpBottom').addEventListener('click', () => {
    const content = $('peekContent');
    content.scrollTop = content.scrollHeight;
    peekStickyScroll = true;
  });

  // Sticky scroll: unlock when user scrolls up, re-lock when at bottom
  $('peekContent').addEventListener('scroll', () => {
    const el = $('peekContent');
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
    peekStickyScroll = atBottom;
  });

  // Settings modal
  $('settingsCloseBtn').addEventListener('click', closeSettings);
  $('signOutBtn').addEventListener('click', signOutFromSession);
  $('bannerUser').addEventListener('click', toggleBannerUser);
  $('bannerSignOutBtn').addEventListener('click', signOutFromBanner);
  $('settingsModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeSettings();
  });

  // Kill modal
  $('killCancelBtn').addEventListener('click', closeKillModal);
  $('killConfirmBtn').addEventListener('click', confirmKill);
  $('killModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeKillModal();
  });

  // Wrap modal
  $('wrapCancelBtn').addEventListener('click', closeWrapModal);
  $('wrapConfirmBtn').addEventListener('click', confirmWrap);
  $('wrapStrandedConfirm').addEventListener('change', syncWrapModalConfirm);
  $('wrapRelease').addEventListener('change', syncWrapReleaseControls);
  $('wrapModal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeWrapModal();
  });
  // #3282 (BROWSER-4 M1) — the dialog starts closed, so it starts inert:
  // its transparent controls must not sit in the page's Tab order.
  $('wrapModal').inert = true;
  // #3282 (Rule #495 QA) — Escape and the Tab trap while the dialog is open.
  document.addEventListener('keydown', onWrapModalKeydown);
  // #3677 — the same, generically, for every OTHER session.js-owned modal.
  document.addEventListener('keydown', onModalDialogKeydown);

  // Wrap pipeline drawer (#139 Chunk 10)
  // × toggles the popover closed; Close/Cancel/Done finish with the run.
  $('wrapDrawerCloseBtn').addEventListener('click', collapseWrapPopover);
  $('wrapDrawerCopyBtn').addEventListener('click', copyWrapReport);
  $('wrapDrawerCancelBtn').addEventListener('click', closeWrapDrawer);
  $('wrapDrawerAbortBtn').addEventListener('click', requestWrapCancel);
  $('wrapDrawerSetAsideBtn').addEventListener('click', requestWrapSetAside);
  $('wrapDrawerDoneBtn').addEventListener('click', closeWrapDrawer);
  $('wrapDrawerRetryBtn').addEventListener('click', retryWrap);
  paintWrapButton();

  // Audio context initialization on first interaction (mobile requirement)
  document.addEventListener('touchstart', initAudio, { once: true });
  document.addEventListener('click', initAudio, { once: true });
}

// ── Initialization ──

async function initSession() {
  if (!projectName) {
    window.location.href = '/';
    return;
  }

  // Load persisted settings
  sessionState.chimeEnabled = loadSetting('chime', false);
  sessionState.pollInterval = loadSetting('pollInterval', 5000);
  sessionState.commandHistory = loadSetting('cmdHistory', []);

  // Set grace period if just launched (avoids false "session ended" on race)
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('launched') === '1') {
    sessionState.launchGraceRemaining = 3;
  }

  // #2401: a pathHealthWarning from the launch that brought the operator
  // here — sessionStorage survives the navigation; read-once, so a later
  // reload of this same tab doesn't re-show it.
  try {
    const rawPathWarning = sessionStorage.getItem('tc_pathHealthWarning');
    if (rawPathWarning) {
      sessionStorage.removeItem('tc_pathHealthWarning');
      const pathWarning = JSON.parse(rawPathWarning);
      if (pathWarning && pathWarning.message) flashToast(pathWarning.message, 'toast-warn');
    }
  } catch (e) { /* ignore */ }

  // Keep the terminal's prompt above the soft keyboard (#1570): the shared
  // listener publishes the visible area while the keyboard is up.
  window.tcWireVisualViewport(window, document);
  document.getElementById('terminalFrame').inert = true;
  bindEvents();
  // Not awaited: who is signed in has nothing to do with loading the session.
  loadBannerUser();

  // Parallel data loading (loadVersion runs after loadProject since it reads project data)
  await Promise.all([loadProject(), loadConfig(), loadEngines(),
    // `.catch` rather than bare, the same guard `landing.js` puts on this call
    // and for a worse consequence here: a rejection inside `Promise.all` would
    // abandon everything past this await — `loadVersion`, the not-found banner,
    // and `startPolling`, so the session would never poll at all. The update
    // check is the one member of this set that talks to a remote, and it is
    // background work the operator did not ask for; it must not be able to take
    // the page down with it.
    loadUpdateStatus().catch((err) => {
      console.error('update check on load failed:', err);
      return null;
    })]);
  loadVersion();

  bindUtilityTerminal(sessionState.project);
  if (sessionState.utilityRaw === undefined) {
    document.getElementById('bannerName').textContent = 'Not Found';
    setupTerminal();
    return;
  }

  // Capability-gate UI elements based on engine
  applyCapabilityGates();

  // Check initial session status before setting up terminal (need to know session mode)
  await pollStatus();

  const isWebui = sessionState.session && sessionState.session.sessionMode === 'webui';

  // Set up terminal iframe based on session mode
  if (isWebui) {
    setupTerminal(sessionState.session.iframeUrl);
    applyWebuiMode();
  } else {
    setupTerminal();
  }

  // Load shared docs for settings
  loadSharedDocs();

  // Render command pills (skip for webui — no command injection)
  if (!isWebui) {
    renderCommandPills();
  }

  // #402: touch devices get the explicit Paste affordance (tmux sessions
  // only — webui sessions have no xterm instance to paste into). Desktop
  // keeps Cmd-V and a clean banner.
  if (!isWebui && 'ontouchstart' in window) {
    document.getElementById('pasteBtn').hidden = false;
  }

  // #1638: same gating as Paste above — the on-screen modifier key bar only
  // makes sense where there's a real xterm instance and no hardware keyboard.
  if (!isWebui && 'ontouchstart' in window) {
    document.getElementById('mobileKeybar').hidden = false;
  }


  // Start polling if session is active
  if (!sessionState.ended) {
    startPolling();
  }

  // #583: a wrap may be running server-side from a page that is gone, or this
  // tab may have been following one when it reloaded. Pick it up so the run is
  // visible and its report lands in the drawer, instead of the operator
  // re-wrapping blind. Deliberately not awaited: init must not block on it.
  const linkedRunId = linkedWrapRunId();
  if (!sessionState.ended) {
    restoreWrapRunOnLoad(linkedRunId);
  } else if (linkedRunId) {
    forgetLinkedWrapRun();
    flashToast('The wrap in this link is no longer open.', 'toast-warn', 8000);
  }

  // Poll model status every 2 minutes (setTimeout chain to avoid burst storms)
  (function modelStatusLoop() {
    setTimeout(() => {
      loadModelStatus();
      modelStatusLoop();
    }, 120000);
  })();

  // Initial mouse state — tmux only.
  if (!isWebui) {
    const mouseData = await api(`/api/tmux/mouse/${encodeURIComponent(projectName)}`);
    if (mouseData) {
      sessionState.mouseOn = mouseData.mouse;
      sessionState.mouseExplicit = !!mouseData.explicit;
    }
  }
}

initSession();
