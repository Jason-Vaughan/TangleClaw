'use strict';
/* ── TangleClaw v3 — Landing Page: Core & Data ── */
/* State management, API helpers, data loading, project actions. */
/* Loaded before ui.js which handles rendering and interactions. */

// ── State ──

const state = {
  projects: [],
  // Whether the projects list is the WHOLE list, and why not when it isn't.
  // `GET /api/projects` always carries this; null only before the first load.
  // Without it a directory that could not be read shows up as a shorter list
  // and nothing else, which states a completeness the server never claimed.
  projectsScan: null,
  engines: [],
  config: null,
  filterText: '',
  activeTag: null,
  showUnregistered: false,
  activeEngine: null,
  allTags: [],
  connected: true,
  statsOpen: true,
  ports: [],
  portsOpen: false,
  portGroupsOpen: {},
  rulesOpen: false,
  globalRulesContent: '',
  modelStatus: {},
  awareness: {},
  groups: [],
  groupsOpen: false,
  groupItemsOpen: {},
  openclawConnections: [],
  openclawOpen: false,
  openclawItemsOpen: {},
  openclawTunnelStatus: {},
  auditOpen: false,
  auditSummaries: {},
  auditLoaded: false,
  fleetRecoveryOpen: false,
  orphanHooks: null,
  orphanHooksRepairInFlight: false,
  // #235 — cached restart-mechanism token from /api/server-info. `null`
  // means no mechanism available on this host (button hidden);
  // `'launchctl'` (macOS) or `'systemctl'` (Linux) enables it. Read by both the stale-server
  // banner and the global settings modal Diagnostics section.
  restartMechanism: null,
  restartInFlight: false,
  // The `startedAt` of the process this page has been talking to. A change means
  // the server restarted without this page driving it (a CLI update, launchctl,
  // a launchd respawn), so anything cached from the old process is now suspect.
  serverStartedAt: null
};

// ── API Helpers ──
// Bound from the shared factory in /api-helper.js (loaded before this file).
// `reportConnection` is a function declaration below and is hoisted, so the
// factory captures the live reference. See PR for #82 for rationale.

const api = window.tcCreateApi({ setConnected: reportConnection });
const apiMutate = window.tcCreateApiMutate(api);

// #3515: one tab polls /api/projects and /api/ports for every dashboard tab on
// this origin and shares the answer (`tcCreatePollCoalescer`, api-helper.js).
// Only the background POLL goes through it. A load an action or the first
// paint asks for is always this tab's own fresh fetch.
const pollCoalescer = typeof window.tcCreatePollCoalescer === 'function' ? window.tcCreatePollCoalescer() : null;
if (pollCoalescer) pollCoalescer.attach(window);
// The page's ONE coalescer, shared with any other poller on this page (the
// v6 shell's usage-windows poll) so they share one leader election: a second
// coalescer could elect a different tab, one that never polls that key.
window.tcPagePollCoalescer = pollCoalescer;

/**
 * How often the background poll also refreshes the archived list while the
 * Archived section is closed: every Nth projects poll (#3515). That list is
 * rarely looked at and costs the server a full build of every archived
 * project, so the 10s poll asks for registered projects only and folds in
 * the last archived list it has.
 */
const ARCHIVED_REFRESH_EVERY_POLLS = 6;

// #3655 — same-TAB in-flight request coalescing, the gap `pollCoalescer`
// above doesn't cover (it only shares an answer ACROSS tabs, never within
// one). `/api/awareness`, `/api/projects/orphan-hooks-scan`, and
// `/api/server-info` are each reachable from more than one call path in
// this tab (a scheduled poll, a post-mutation refresh, a restart check) —
// two of those landing within the same moment fired two redundant
// requests for the identical answer, which is what a bursty network trace
// on an ordinary tab load actually shows.
/**
 * Requests in flight right now, keyed by URL — a bound no bigger than the
 * number of distinct URLs actually outstanding, never a growing cache: an
 * entry exists only between a fetch starting and it settling. A plain
 * object, not a `Map` — `test/helpers/lift.js`'s balanced-brace matcher
 * finds a declaration's body at its first open-brace character, and
 * `new Map()` has none, so the lift would silently scan into the next
 * unrelated declaration instead (same reasoning as `public/ui.js`'s own
 * `modelEffortRenderGeneration`, #3518).
 * @type {Object<string, Promise<*>>}
 */
const _inFlightByUrl = {};

/**
 * Coalesce concurrent same-tab callers of `url`: the first caller's
 * `fetchFn` runs; any other caller arriving while it is still outstanding
 * gets that exact same settlement (success or failure) instead of firing
 * a second request. The entry is removed the instant it settles, in a
 * `finally` that runs whichever way it settles — so a failure is never
 * kept around to answer a later caller as if it were current, and the
 * very next call (even the next tick) always starts a genuinely fresh
 * request. This never holds an answer PAST the request that produced it
 * (that is `pollCoalescer`'s job, across tabs, opted into separately below
 * by whichever caller is a background poll) — it only ever merges two
 * requests that are both waiting on the network at the same instant.
 *
 * `fetchFn` runs synchronously, in the same tick as this call — never
 * deferred a microtask out, which would make a caller that fires two
 * different URLs back to back (`loadProjects`'s own project list and
 * awareness fetch) look sequential to anything checking "has it started
 * yet" immediately afterward, even though nothing here actually waited.
 * @param {string} url - Coalescing key; a different URL never shares.
 * @param {() => Promise<*>} fetchFn
 * @returns {Promise<*>}
 */
function coalesceInFlight(url, fetchFn) {
  const existing = _inFlightByUrl[url];
  if (existing) return existing;
  const pending = fetchFn().finally(() => { delete _inFlightByUrl[url]; });
  _inFlightByUrl[url] = pending;
  return pending;
}

// The one restart implementation this page has. Both the #235 stale-server
// restart and the beacon's apply-and-restart drive it, and both share
// `state.restartInFlight` so neither can fire while the other is running.
const restartFlow = window.tcCreateRestartFlow({ api, apiMutate, win: window });

// The update beacon (#931) — the single surface that announces an available
// update, identical here and on the session page.
const updateBeacon = window.tcCreateUpdateBeacon({
  doc: document,
  anchorId: 'updateBeacon',
  api,
  apiMutate,
  restart: restartFlow,
  getInFlight: () => state.restartInFlight,
  setInFlight: (v) => { state.restartInFlight = v; }
});

// ── Connection State ──

// The service worker serves the app shell from cache with the server
// completely dead, so this page can render healthy-looking while nothing
// behind it answers. The toast alone claimed "Retrying…" identically after
// one failure and after two hundred; past the policy's ceiling the claim of a
// transient blip becomes dishonest and the real unreachable state takes over.
// Retrying continues underneath it — recovery stays automatic — the ceiling
// only changes what the operator is TOLD.
//
// The ceiling and the retry cadence live in the shared policy so this page and
// the session page cannot drift apart about when a server counts as gone; the
// page supplies only how to probe and what to render.
const reconnectPolicy = tcCreateReconnectPolicy({
  probe: () => loadProjects(),
  // A request of its own, so it never writes the page's `api.lastError`. It
  // reports to the policy's callback for this one check, not to
  // `reportConnection`, which could not tell when the check ends too late.
  confirm: (report) => window.tcCreateApi({ setConnected: report })('/api/version'),
  onDown: () => setConnected(false),
  onUp: () => setConnected(true),
  onEscalate: () => renderUnreachableState(),
  onRecover: () => hideUnreachableState()
});

/**
 * Replace the ambiguous retry toast with a state that says what is actually
 * known: the server at this page's own origin has stopped answering, this
 * page may be a cached shell, and here is where to look on the host machine.
 * The overlay is created on first need — a healthy install never carries it.
 *
 * Explicitly NOT a reload or redirect: the no-UI-timers norm (#98, #268)
 * applies, so the only navigation out of this state is the operator's.
 */
function renderUnreachableState() {
  hideToast();
  let el = document.getElementById('unreachableState');
  if (!el) {
    el = document.createElement('div');
    el.id = 'unreachableState';
    el.className = 'unreachable-state';
    el.setAttribute('role', 'alert');
    el.innerHTML = `
      <div class="unreachable-card">
        <h2>TangleClaw isn't responding</h2>
        <p>The server at <strong>${esc(location.origin)}</strong> has stopped answering.
        This page may have loaded from the browser's offline cache, so what it shows can be
        stale. It will reconnect by itself the moment the server is back.</p>
        <p>On the machine that runs TangleClaw, check whether the service is up and what it
        last logged:</p>
        <pre>launchctl list | grep tangleclaw
tail -50 ~/.tangleclaw/logs/server.err.log</pre>
        <button id="unreachableRetryBtn" class="btn btn-primary" onclick="retryConnectionNow()">Retry now</button>
      </div>`;
    document.body.appendChild(el);
  }
  el.classList.add('visible');
}

/** Dismiss the unreachable state (the server answered again). */
function hideUnreachableState() {
  const el = document.getElementById('unreachableState');
  if (el) el.classList.remove('visible');
}

/**
 * The explicit retry the unreachable state offers. The background loop keeps
 * running regardless; this exists so the operator has an action that answers
 * NOW, not in up to five seconds.
 *
 * The button shows the attempt in flight (operator feedback, 2026-08-14 live
 * smoke: the pause between press and answer read as a dead button). On
 * recovery the whole card dismisses, so the reset in `finally` matters only
 * when the server is still gone and the card stays up for another press.
 * @returns {Promise<void>}
 */
async function retryConnectionNow() {
  const btn = document.getElementById('unreachableRetryBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Retrying…';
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
 * Show whether the server answers: the toast, and the retry loop behind it.
 * Called by the policy, see `reportConnection`.
 * @param {boolean} connected
 */
function setConnected(connected) {
  if (state.connected === connected) return;
  state.connected = connected;
  if (!connected) {
    showToast('Connection lost. Retrying\u2026', 'warn');
    reconnectPolicy.begin();
  } else {
    // `end()` dismisses the unreachable state through `onRecover`.
    reconnectPolicy.end();
    showToast('Reconnected', 'ok', 3000);
  }
}

// ── Data Loading ──

/**
 * Write the server's version into the header as the page opens.
 * @returns {Promise<void>}
 */
async function loadVersion() {
  const data = await api('/api/version');
  if (data) {
    document.getElementById('version').textContent = `v${data.version}`;
    noteServerVersion(data.version);
  }
}

// The version the server had when this page first asked, which is the version
// of the code the page runs (#4242).
let _pageVersion = null;

/**
 * Show the Reload banner while the server runs another version than the one
 * this page was loaded with (#4242). The header follows the server, so an old
 * page would otherwise name the new version and look up to date. The page
 * never reloads by itself: something may be typed in it.
 * @param {string|null|undefined} version - What the server answers now.
 * @returns {void}
 */
function noteServerVersion(version) {
  if (typeof version !== 'string' || !version) return;
  if (!_pageVersion) _pageVersion = version;
  const banner = document.getElementById('reloadPageBanner');
  if (!banner) return;
  if (version === _pageVersion) { banner.classList.add('hidden'); return; }
  const text = `TangleClaw is now v${version}, but this page still runs v${_pageVersion}. Reload it to update.`;
  const textEl = document.getElementById('reloadPageBannerText');
  if (textEl.textContent !== text) textEl.textContent = text;
  document.getElementById('reloadPageBtn').onclick = () => window.location.reload();
  banner.classList.remove('hidden');
}

/**
 * Fetch server-info, cache the restart mechanism (#235), and render the
 * stale-server banner (#199) when the running process's startup SHA
 * differs from the current on-disk HEAD — or the cannot-determine variant
 * (#1118) when the server reports `isStale: null`. No-op on the no-git
 * fallback (`isStale: false` with null SHAs) or when the endpoint isn't
 * available (older server without the route).
 *
 * `restartMechanism` is cached on `state` even when the banner doesn't
 * fire — the global settings modal Diagnostics section reads it
 * independently. Older servers without #235 return undefined here,
 * which falls through to `null` and hides the button cleanly.
 *
 * @param {{poll?: boolean}} [opts] - `poll` (#3655) routes the fetch
 *   through the cross-tab coalescer, same convention as `loadPorts`;
 *   any other caller (a post-mutation refresh, a restart check) always
 *   fetches fresh. `coalesceInFlight` wraps only the REAL network call,
 *   never a `pollCoalescer` cache hit (PRR-A M1, Round 2): a follower
 *   tab's cross-tab answer can be up to its `maxAgeMs` old, and nothing
 *   outstanding is actually in flight when it resolves — a concurrent
 *   mutation/non-poll caller joining THAT promise would silently get the
 *   stale shared answer instead of the fresh network read it requires.
 *   Wrapping only `api(...)` means `_inFlightByUrl` only ever holds a
 *   genuine outstanding request, so a mutation caller either starts its
 *   own fresh fetch or (correctly, harmlessly) shares another caller's
 *   already-outstanding real one.
 * @returns {Promise<void>}
 */
async function loadServerInfo(opts) {
  const data = (opts && opts.poll && pollCoalescer)
    // 1.5x the 60s server-info poll, same reasoning as loadPorts's own.
    ? await pollCoalescer.run('/api/server-info', () => coalesceInFlight('/api/server-info', () => api('/api/server-info')), { maxAgeMs: 90000 })
    : await coalesceInFlight('/api/server-info', () => api('/api/server-info'));
  // The open Admin Fleet panel otherwise reads master status only on an action.
  if (typeof masterBar !== 'undefined' && masterBar && typeof masterBar.setWakeBlock === 'function') {
    masterBar.setWakeBlock(data?.masterWakeBlock || null);
  }
  if (!data) return;
  state.restartMechanism = (typeof data.restartMechanism === 'string' && data.restartMechanism.length > 0)
    ? data.restartMechanism
    : null;
  // "Logged in as <user>": the TangleClaw session's username, null when no one
  // is signed in (including every install with no login required).
  renderAuthUser(data.currentUser);
  // Warn when the login is closed in a state that needs the operator.
  renderAuthStatus(data.authStatus);
  renderBindNotice(data.bindNotice);
  renderBindNotice(data.ttydNotice, 'ttydNotice');
  renderCaddyDriftBanner(data.caddyDriftNotice);
  renderLaunchIdentityBanner(data.launchIdentityNotice);
  renderRecoveryNotice(data.recoveryNotice);

  // The version label is written on every tick, not only when something looks
  // wrong. It was previously set once at page load, so a restart this page did
  // not drive — a terminal `apply-update.js`, `launchctl kickstart`, a launchd
  // respawn — left the header naming a version the server had stopped running,
  // with no signal that would ever correct it.
  renderRunningVersion(data.runningVersion, data.startedAt);

  // #227: the clone is behind origin/main. Rendered before the stale-server
  // branches below because those `return` — and a checkout that is both
  // behind upstream and ahead of the running process must show both.
  renderBehindOriginBanner(data.behindOrigin);
  // #1839: Medusa messages the delivery watchdog escalated to the operator.
  renderMedusaEscalationBanner(data.medusaEscalations);
  // #993: what the served checkout is on. Before the stale branches too, for
  // the same reason — a feature branch checked out here is itself a deploy.
  renderLiveCheckoutBanner(data.liveCheckout, data.behindOrigin);

  // A new `startedAt` means a different process is answering. The update beacon
  // is derived from the old one and can now be advertising an update that has
  // already been applied, so re-ask instead of leaving it up.
  if (data.startedAt) {
    const restarted = state.serverStartedAt && data.startedAt !== state.serverStartedAt;
    state.serverStartedAt = data.startedAt;
    if (restarted) await loadUpdateStatus();
  }

  // Hiding is as load-bearing as showing. The banner had no hide path at all,
  // so a page open across the restart that resolved the staleness kept telling
  // the operator to restart a server that had already come back.
  //
  // `isStale` is three-state (#1118): `null` means the server cannot tell —
  // a git probe failed where it should have worked. That is NOT all-clear
  // (the bare-falsy check here is how an undetectable server read as
  // healthy), so it gets its own banner instead of the hide path.
  if (data.isStale === null) {
    renderStaleUnknownBanner(data);
    return;
  }
  if (!data.isStale) {
    hideStaleServerBanner();
    return;
  }
  renderStaleServerBanner(data);
}

/**
 * Write the running server's version into the header label.
 *
 * Takes the version the server reports for the process that is answering, not
 * the one on disk — during the window between a self-update's checkout and the
 * restart that loads it those differ, and the header claiming the new one is
 * how an operator concludes an update landed when it has not.
 *
 * A missing value leaves the existing label alone rather than blanking it: an
 * older server that predates the field should read as "unchanged", not as
 * "version unknown".
 *
 * So does an answer from before the restart this page has already seen: a poll
 * may take the one another tab got up to 90 seconds ago.
 *
 * @param {string|null|undefined} version - `runningVersion` from /api/server-info
 * @param {string|null} [startedAt] - When the process that answered started.
 * @returns {void}
 */
function renderRunningVersion(version, startedAt) {
  if (typeof version !== 'string' || !version) return;
  if (startedAt && state.serverStartedAt && startedAt < state.serverStartedAt) return;
  noteServerVersion(version);
  _lastRenderedVersion = version;
  const el = document.getElementById('version');
  if (!el || _versionLabelHeld) return; // a check result is occupying the label
  // Only write on a real change. This runs on every 60s poll and the label sits
  // next to a live region; a no-op rewrite is pointless DOM churn at best, and
  // assistive tech that re-reads on mutation would narrate the version forever.
  const next = `v${version}`;
  if (el.textContent !== next) el.textContent = next;
}

// The newest version the server has reported, so a transient check result can
// restore the label without re-fetching.
let _lastRenderedVersion = null;

// True while a manual check's outcome is occupying the version label.
let _versionLabelHeld = false;

// Handle for the pending restore, so back-to-back taps don't stack restores.
let _versionLabelRestore = null;

// How long a manual check's outcome stays in the label before it reverts to the
// version. Purely a text swap — the authoritative result also lands in the
// element's `title`, which persists, so nothing is lost when this fires. (The
// no-timer-driven-lifecycle rule from #98/#268 governs dismiss / redirect /
// close actions; restoring a label is none of those.)
const VERSION_RESULT_HOLD_MS = 4000;

/**
 * Put text in the version label and hold it there briefly, then restore the
 * version. Used for the in-flight and result states of a manual check.
 * @param {string} text - What to show
 * @param {boolean} hold - Whether to schedule a restore (false for "checking…",
 *   which ends when the request resolves rather than on a clock)
 * @returns {void}
 */
function _showVersionLabel(text, hold) {
  const el = document.getElementById('version');
  if (!el) return;
  if (_versionLabelRestore) {
    clearTimeout(_versionLabelRestore);
    _versionLabelRestore = null;
  }
  _versionLabelHeld = true;
  el.textContent = text;
  // Announce from a dedicated live region rather than the button itself: the
  // button's text is its accessible name, so a live button would re-announce on
  // every version poll and double-announce when activated.
  const live = document.getElementById('versionCheckLive');
  if (live) live.textContent = text;
  if (!hold) return;
  _versionLabelRestore = setTimeout(() => {
    _versionLabelRestore = null;
    _versionLabelHeld = false;
    if (_lastRenderedVersion) el.textContent = `v${_lastRenderedVersion}`;
    // Clear rather than restate: the restore is housekeeping, not news, and
    // narrating the version again 4s after the result is noise.
    if (live) live.textContent = '';
  }, VERSION_RESULT_HOLD_MS);
}

/**
 * Render a compact "how long ago" for an ISO timestamp.
 * @param {string} iso - ISO-8601 instant
 * @returns {string} e.g. "just now", "3m ago", "2h ago"
 */
function _agoLabel(iso) {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

/**
 * Keep the version control's tooltip describing the real state of update
 * checking. This is what makes "no pill" falsifiable: the label alone cannot
 * distinguish "checked, you are current" from "never checked" from "the check
 * failed", and those are three different facts an operator acts on differently.
 *
 * @param {object|null} data - An update-status payload, or null if the request failed
 * @returns {void}
 */
function renderVersionCheckHint(data) {
  const el = document.getElementById('version');
  if (!el) return;
  // `unknown` = never measured, `failed` = measured and could not answer. Both
  // must be VISIBLE, not tooltip-only: `title` and `:hover` do not exist on a
  // touch device, and this dashboard is read mostly from a phone, so a
  // tooltip-only signal renders both states identically to "you are current" —
  // exactly the indistinguishability this work exists to remove.
  //
  // The state comes from the one shared ladder (`tcUpdateAnswerState`), so this
  // tooltip, the click label beside it and the beacon cannot disagree about
  // what a payload means (#1061).
  const { state, cached } = window.tcUpdateAnswerState(data);
  const ago = data && data.checkedAt ? _agoLabel(data.checkedAt) : null;
  const restartRemedy = 'the running server predates re-checking; restart it to check now';
  let hint;
  let mark = null;
  if (state === 'unreachable') {
    hint = "Couldn't reach the server to check for updates — tap to retry";
    mark = 'check-failed';
  } else if (state === 'never-checked') {
    hint = cached ? `Not checked for updates yet — ${restartRemedy}` : 'Not checked for updates yet — tap to check now';
    mark = 'check-unknown';
  } else if (state === 'check-failed') {
    hint = `Update check failed ${ago} — tap to retry`;
    mark = 'check-failed';
  } else if (state === 'cached-unverified') {
    hint = `Cached answer from ${ago} — ${restartRemedy}`;
    mark = 'check-unknown';
  } else if (state === 'update') {
    // "or newer": the applier resolves its target live, so the polled number
    // is a floor, not the version a click will install (#994).
    hint = `v${data.latestVersion} or newer available — checked ${ago}${cached ? ` (cached; ${restartRemedy})` : ''}`;
  } else {
    hint = `Up to date — checked ${ago}. Tap to check now`;
  }
  el.title = hint;
  el.classList.remove('check-unknown', 'check-failed');
  if (mark) el.classList.add(mark);
}

/**
 * Make the header version an explicit "check for updates now" control.
 *
 * The update announcement only exists when an update exists, so before this there was
 * no way to tell a measured "you are current" from a check that never ran — its
 * absence was unfalsifiable from the UI, and an operator who suspected
 * a release existed had nothing to press. The version label is the natural home:
 * it is already the update-adjacent thing on screen and already re-renders when
 * the running version changes.
 *
 * @returns {void}
 */
function wireVersionCheck() {
  const el = document.getElementById('version');
  if (!el) return;
  el.addEventListener('click', async () => {
    if (_versionCheckInFlight) return;
    _versionCheckInFlight = true;
    _showVersionLabel('checking…', false);
    try {
      const data = await loadUpdateStatus({ refresh: true, manual: true });
      // One state per payload, from the shared ladder the tooltip and the
      // beacon read too — so this label cannot say "up to date" for a payload
      // the marker beside it calls unknown (#1061).
      const { state } = window.tcUpdateAnswerState(data);
      if (state === 'update') {
        // The pill is the real answer here and it has just been rendered, so the
        // label goes straight back to the version rather than duplicating it.
        _showVersionLabel(`v${_lastRenderedVersion || data.currentVersion}`, true);
      } else if (state === 'current') {
        _showVersionLabel('up to date ✓', true);
      } else if (state === 'cached-unverified') {
        // The POST fell back to an older server's cached GET: the answer is
        // real but no check ran on this click, and "up to date ✓" claimed a
        // measurement that did not happen.
        _showVersionLabel(`cached ${_agoLabel(data.checkedAt)} — not re-checked`, true);
      } else if (state === 'never-checked') {
        // The marker already says "Not checked yet"; say the same thing.
        _showVersionLabel('not checked yet', true);
      } else {
        _showVersionLabel("couldn't check", true);
      }
    } catch (err) { // prawduct:allow prawduct/broad-except -- a throw anywhere in the render path must not strand the label
      // Without this the label stays on "checking…" forever AND, because the
      // hold flag is still set, renderRunningVersion can never correct it again
      // — one unlucky exception would freeze the header for the life of the
      // page. Report the failure honestly and let the hold expire.
      console.error('update check failed:', err);
      _showVersionLabel("couldn't check", true);
      // The tooltip is the durable half of this control — the label reverts
      // after the hold, the title does not. A throw at or before
      // renderVersionCheckHint leaves the previous answer in place, so the
      // tooltip would outlive the label still claiming "Up to date" for a
      // check that never completed.
      renderVersionCheckHint(null);
    } finally {
      _versionCheckInFlight = false;
    }
  });
}

// Guards against a second check starting while one is in flight.
let _versionCheckInFlight = false;

/**
 * Hide the stale-server banner once the condition it reports has cleared.
 * @returns {void}
 */
function hideStaleServerBanner() {
  const banner = document.getElementById('staleServerBanner');
  if (banner) banner.classList.add('hidden');
}

/**
 * Show or hide the behind-origin banner (#227) from the `behindOrigin` field
 * of `/api/server-info`: "N new commit(s) upstream on origin/main. This
 * checkout is behind — pull them when convenient."
 *
 * The banner now embeds the exact copy/paste remedy (#1367) and, when
 * `canFastForwardPull` says it is provably safe, a Pull button (#1223).
 * Neither contradicts the original #730 guard the module docstring explains:
 * this module skips a detached HEAD *before it even fetches*, so a tagged
 * install — the one case a raw pull would wrongly move — never reaches a
 * state where this banner renders at all. By the time `commitsAhead > 0`
 * gets here, the install is already on a branch.
 *
 * State-driven, like the stale-server banner: it mirrors the latest poll and
 * self-clears once a pull brings the count to 0. Hidden — never shown
 * with a stale number — when the server reports the check disabled, has not
 * measured yet (`checkedAt: null`), predates the field (older server), or
 * leaks a non-numeric count; the count is clamped to an integer before it
 * reaches `innerHTML`, matching `renderStaleServerBanner`'s boundary cast.
 *
 * @param {{enabled?: boolean, commitsAhead?: number, checkedAt?: string|null,
 *   pullCommand?: string|null, canFastForwardPull?: boolean}|null|undefined} info
 * @returns {void}
 */
function renderBehindOriginBanner(info) {
  const banner = document.getElementById('behindOriginBanner');
  const textEl = document.getElementById('behindOriginBannerText');
  const pullBtn = document.getElementById('behindOriginPullBtn');
  if (!banner || !textEl) return;

  const commitsAhead = info && info.enabled !== false
    ? Math.max(0, Number(info.commitsAhead) | 0)
    : 0;
  if (commitsAhead === 0) {
    banner.classList.add('hidden');
    if (pullBtn) pullBtn.classList.add('hidden');
    return;
  }
  const command = typeof info.pullCommand === 'string' && info.pullCommand ? info.pullCommand : null;
  const remedy = command ? `Run: <code>${esc(command)}</code>` : 'pull them when convenient.';
  textEl.innerHTML =
    `ℹ <strong>${commitsAhead} new commit${commitsAhead === 1 ? '' : 's'} upstream on origin/main.</strong> ` +
    `This checkout is behind — ${remedy} ` +
    '(An install pinned to a release tag updates through <em>Update now</em> instead.)';
  banner.classList.remove('hidden');
  if (pullBtn) pullBtn.classList.toggle('hidden', info.canFastForwardPull !== true);
}

/**
 * Click handler for the safe fast-forward Pull button (#1223): POST
 * `/api/update/pull`, which re-verifies the preconditions server-side before
 * doing anything. On success, hands off to the existing restart flow
 * (`triggerServerRestart`, unchanged) when a mechanism is available, so the
 * operator does not trade the behind-origin banner for the stale-server one.
 * On refusal (the recheck failed, or the merge itself did) or on a network
 * failure, restores the button and alerts — the next poll will say whether
 * the button should still be offered.
 *
 * @returns {Promise<void>}
 */
async function _handleBehindOriginPullClick() {
  const btn = document.getElementById('behindOriginPullBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Pulling…'; }
  let result;
  try {
    result = await apiMutate('/api/update/pull', 'POST', {});
  } catch (err) { // prawduct:allow prawduct/broad-except -- a throw here must not strand the button disabled
    window.alert(`Pull failed: ${err && err.message ? err.message : 'request did not complete'}`);
    if (btn) { btn.disabled = false; btn.textContent = 'Pull'; }
    return;
  }
  if (!result || !result.ok) {
    const msg = (result && result.error) || api.lastError || 'unknown error';
    window.alert(`Pull not started: ${msg}`);
    if (btn) { btn.disabled = false; btn.textContent = 'Pull'; }
    return;
  }
  if (btn) { btn.disabled = false; btn.textContent = 'Pull'; }
  if (typeof result.restartMechanism === 'string' && result.restartMechanism) {
    await triggerServerRestart();
  } else {
    // No restart mechanism — leave it to the next poll to clear the banner
    // (commitsAhead will read 0 once the fetch behind it re-measures).
    await loadServerInfo();
  }
}

/**
 * Wire the behind-origin banner's Pull button (#1223). Idempotent — called
 * once at page init. Visibility is managed separately in
 * `renderBehindOriginBanner()` based on the server's `canFastForwardPull`.
 * @returns {void}
 */
function wireBehindOriginPullBtn() {
  const btn = document.getElementById('behindOriginPullBtn');
  if (btn) {
    btn.addEventListener('click', () => {
      _handleBehindOriginPullClick().catch((err) => {
        // eslint-disable-next-line no-console
        console.error('behind-origin pull failed', err);
      });
    });
  }
}

/**
 * Open the recipient of an escalated exchange's own session page (#2137),
 * where `V5560-W1-A`'s sibling server car makes the exchange discoverable to
 * the session itself via `?role=recipient|all` — the fix for the actual
 * underlying gap (the recipient session had no way to find mail addressed to
 * it) rather than only surfacing an inspect link the operator still has to
 * act on by hand.
 *
 * `o.recipient` is a project NAME when the exchange's recipient resolves to a
 * registered project, but falls back to a raw workspace id otherwise
 * (`lib/medusa-watchdog.js#escalationSummary` names no other identifier) —
 * `/session/<name>` will 404 on the latter. Known, accepted gap: the summary
 * carries no project id to resolve that case properly, and adding one is a
 * server-side change outside this car's file scope.
 * @param {{recipient: string}} oldest - `summary.oldest` from the banner.
 * @returns {void}
 */
function inspectMedusaEscalation(oldest) {
  if (!oldest || !oldest.recipient) return;
  navigateToSession(oldest.recipient);
}

/**
 * Show or hide the Medusa escalation banner (#1839) from the
 * `medusaEscalations` field of `/api/server-info`: how many messages the
 * delivery watchdog escalated to the operator, and the oldest one's priority,
 * age, recipient and blocker. Text content is text nodes only, since the
 * recipient is untrusted cross-session data; the one action button (#2137)
 * is a plain element with a static label, never built from that data.
 * Self-clears when nothing is escalated.
 * @param {{count: number, oldest: {priority: string, ageMinutes: number, recipient: string, blocker: string, blockerMeaning: (string|null)}}|null|undefined} summary
 * @returns {void}
 */
function renderMedusaEscalationBanner(summary) {
  const banner = document.getElementById('medusaEscalationBanner');
  const textEl = document.getElementById('medusaEscalationBannerText');
  if (!banner || !textEl) return;
  const count = summary ? Math.max(0, Number(summary.count) | 0) : 0;
  if (count === 0 || !summary.oldest) {
    banner.classList.add('hidden');
    return;
  }
  const o = summary.oldest;
  const strong = document.createElement('strong');
  strong.textContent = `Medusa: ${count} message${count === 1 ? ' needs' : 's need'} attention.`;
  const age = Math.max(0, Number(o.ageMinutes) | 0);
  const detail = document.createTextNode(
    ` Oldest: ${String(o.priority)}, ${age} min, to ${String(o.recipient)}, blocked by ${String(o.blocker)}`
    + (o.blockerMeaning ? ` (${String(o.blockerMeaning)})` : '') + '.'
  );
  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'btn btn-small medusa-escalation-action-btn';
  // `.orphan-banner`'s flex `gap` only separates DIRECT children, and this
  // button is nested inside the text span (keeping this change inside
  // `landing.js` rather than also adding a sibling element to `index.html`'s
  // static markup) — restated here so it doesn't sit flush against the text.
  actionBtn.style.marginLeft = '10px';
  actionBtn.textContent = 'Open recipient';
  actionBtn.addEventListener('click', () => inspectMedusaEscalation(o));
  textEl.replaceChildren(strong, detail, actionBtn);
  banner.classList.remove('hidden');
}

/**
 * Human-readable warning for a login state that needs the operator, or null for
 * the expected states (`open`, `armed`, or an older server that omits
 * `authStatus`). The three warnings name CLOSED states: the login is being
 * enforced, and something about it needs attention. A browser rarely sees them —
 * a closed gate refuses the poll that would carry them — but a signed-in page
 * left open across a change can. Text carries the meaning so the chip is not
 * color-only (a11y).
 * @param {string|null|undefined} authStatus
 * @returns {string|null}
 */
function _authStatusWarning(authStatus) {
  if (authStatus === 'account-required') {
    return '⚠ No account exists yet, so the login is closed — open this address in a new tab to create one.';
  }
  if (authStatus === 'locked') {
    return '⚠ Every account is disabled, so the login is closed — run "node scripts/reset-admin.js --store --user <name>" at a terminal on this machine.';
  }
  if (authStatus === 'unreadable') {
    return '⚠ TangleClaw cannot read its login state, so the login stays closed — check the server log.';
  }
  if (authStatus === 'fallback') {
    return '⚠ TangleClaw\'s login is stood down behind Caddy\'s password (fallback) — once the login works, run "node scripts/gate-fallback.js --undo" at a terminal on this machine.';
  }
  return null;
}

/**
 * Show or hide the login-state warning chip. Purely state-driven: it mirrors the
 * latest `/api/server-info` poll and self-clears when the state resolves. No
 * dismiss control and no timer — removing the cause removes the chip on the next
 * poll.
 * @param {string|null|undefined} authStatus
 */
function renderAuthStatus(authStatus) {
  const el = document.getElementById('authStatusWarning');
  if (!el) return;
  const msg = _authStatusWarning(authStatus);
  if (msg) {
    el.textContent = msg;
    el.title = msg;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
  // The chip stays silent for `open`; the standing notice says it instead. It
  // is drawn from here rather than from loadServerInfo so the poll's one call
  // carries both, and every caller that stubs this render by name still does.
  renderNoLoginBanner(authStatus);
}

/**
 * The no-login notice's opening sentence and its body (#2378). The body names
 * categories of action rather than routes, because a route list on the landing
 * page would go stale with every route added; the docs carry the list.
 * @type {{lead: string, body: string}}
 */
const NO_LOGIN_NOTICE = {
  lead: 'No login is in force on this install.',
  body: ' TangleClaw is not requiring a sign-in credential here: open-mode operator actions on this page rely on '
    + 'request shape rather than a login, while actions that grant or widen authority over sessions (approving '
    + 'session rules, changing the global rules, granting coordinator roles, releasing a HOLD, choosing a '
    + 'project\'s recovery mode, changing the startup prompt, and the others listed in the docs) are refused '
    + 'until a login is enabled and you are signed in.'
};

/**
 * Show or hide the notice that no login is in force on this install (#2378).
 *
 * It shows only when the server reads `authStatus: 'open'`, the install with no
 * login. Every other state hides it: a closed or armed login has one, the
 * fallback has Caddy's password in front of the page and the chip's own
 * warning, and an older server that omits the field, or a poll that did not
 * answer, cannot say. It mirrors the latest poll, with no dismiss and no timer,
 * because the condition only ends when a login is added. Its text is set as
 * text, never as markup, and its button leads to "Your account", where "Add a
 * login" already explains and confirms the change.
 * @param {string|null|undefined} authStatus - The login gate's state from `/api/server-info`
 * @returns {void}
 */
function renderNoLoginBanner(authStatus) {
  const banner = document.getElementById('noLoginBanner');
  const textEl = document.getElementById('noLoginBannerText');
  if (!banner || !textEl) return;
  if (authStatus !== 'open') {
    textEl.replaceChildren();
    banner.classList.add('hidden');
    banner.dataset.painted = '';
    return;
  }
  // Painted once while it stays up: a live region whose text is replaced on
  // every poll is re-announced each time, and this one shows by default.
  if (banner.dataset.painted === '1') return;
  banner.dataset.painted = '1';
  const strong = document.createElement('strong');
  strong.textContent = NO_LOGIN_NOTICE.lead;
  textEl.replaceChildren(strong, document.createTextNode(NO_LOGIN_NOTICE.body));
  const btn = document.getElementById('noLoginBannerBtn');
  if (btn) {
    // A page with no Global Settings to open offers no button that does nothing.
    const canOpen = typeof openGlobalSettings === 'function';
    btn.classList.toggle('hidden', !canOpen);
    if (canOpen && btn.dataset.wired !== '1') {
      btn.dataset.wired = '1';
      btn.addEventListener('click', openAddLoginSettings);
    }
  }
  banner.classList.remove('hidden');
}

/**
 * Open Global Settings at "Your account": where the no-login notice leads
 * (#2378). The section fills when its own read of `/api/auth/me` answers, so
 * the focus goes to the section, which is there at once: a keyboard or screen
 * reader starts at the account, and the next Tab reaches "Add a login".
 * @returns {void}
 */
function openAddLoginSettings() {
  openGlobalSettings();
  const section = document.getElementById('gsAccountSection');
  if (!section) return;
  if (typeof section.scrollIntoView === 'function') section.scrollIntoView({ block: 'center' });
  section.setAttribute('tabindex', '-1');
  section.focus();
}

/**
 * Show or hide the notice that this install is still accepting connections from
 * the whole network with no password (#710). Sent only to installs that predate
 * the setting and have not yet chosen, so an operator who has decided never sees
 * it. It is a live-exposure warning, not an after-the-fact upgrade note.
 *
 * State-driven like the auth chip: it mirrors the latest `/api/server-info` poll
 * and self-clears once the operator sets the setting either way and restarts.
 * No dismiss control and no timer — removing the cause removes the chip.
 *
 * Anyone who lost REMOTE access cannot see this, by definition; the boot log is
 * their copy. This is for the operator sitting at the machine, whose dashboard
 * still works and who would otherwise have no idea anything changed.
 *
 * @param {{message: string, setting: string}|null|undefined} notice
 * @param {string} [elementId] - Which chip to render into. The terminal
 *   listener has its own, because the two exposures are independent: one can be
 *   resolved while the other is still open, and a shared slot would hide that.
 */
function renderBindNotice(notice, elementId) {
  const el = document.getElementById(elementId || 'bindNotice');
  if (!el) return;
  const msg = notice && typeof notice.message === 'string' ? notice.message : null;
  if (msg) {
    el.textContent = `⚠ ${msg}`;
    el.title = msg;
    el.classList.remove('hidden');
  } else {
    el.textContent = '';
    el.classList.add('hidden');
  }
}

/**
 * Show or hide the Caddyfile divergence banner (#1394).
 *
 * A banner and not a dash-bar chip: the chip truncates at 42ch behind a hover
 * tooltip, and the operator reads this on a phone, where there is no hover. The
 * findings are the whole deliverable — a summary the operator cannot expand
 * tells them something is wrong and refuses to say what.
 *
 * Renders a "could not check" state as well as a "found something" one. On an
 * install where a Caddyfile is expected, "TangleClaw did not look" and
 * "TangleClaw looked and found nothing" are different facts, and showing
 * nothing for both is exactly the collapse this check exists to prevent.
 *
 * State-driven like the other banners: it mirrors the latest `/api/server-info`
 * poll. The measurement itself is taken at boot and has no timer, but unlike
 * the other no-dismiss banners this one has a "Resolve…" menu (#1415) — the
 * cause does not go away on its own, mirroring why `renderRecoveryNotice` is
 * also the one banner here with a button.
 *
 * Findings are server-authored strings describing the live Caddyfile, and they
 * are escaped: a hostname in that file is operator-controlled text arriving at
 * innerHTML. The menu's two buttons are generated fresh into this same
 * innerHTML on every render (there is no static markup for them in
 * `index.html`), so they are re-queried and re-wired here each call rather
 * than once — the `dataset.wired` guard other banners use would be
 * meaningless against nodes that do not survive the next render anyway.
 *
 * @param {{message: string, severity: string, findings: string[],
 *   unmeasured: string[]}|null|undefined} notice
 */
function renderCaddyDriftBanner(notice) {
  const banner = document.getElementById('caddyDriftBanner');
  const textEl = document.getElementById('caddyDriftBannerText');
  if (!banner || !textEl) return;

  const message = notice && typeof notice.message === 'string' ? notice.message : null;
  if (!message) {
    textEl.textContent = '';
    banner.classList.add('hidden');
    return;
  }
  const findings = Array.isArray(notice.findings) ? notice.findings : [];
  // Properties that could NOT be checked are rendered beside the ones that
  // diverged, never dropped. A check that did not run and a check that found
  // nothing are different facts, and a banner that shows only divergences turns
  // the first into the second.
  const unmeasured = Array.isArray(notice.unmeasured) ? notice.unmeasured : [];
  const items = findings.map((f) => `<li>${esc(f)}</li>`)
    .concat(unmeasured.map((u) => `<li class="caddy-drift-unmeasured">not checked: ${esc(u)}</li>`));
  const list = items.length ? `<ul class="caddy-drift-findings">${items.join('')}</ul>` : '';
  const actions =
    '<div class="caddy-drift-actions" style="margin-top:6px">'
    + '<button type="button" class="orphan-banner-btn" data-caddy-drift-resolve>Resolve…</button>'
    + '<div class="hidden" data-caddy-drift-menu style="margin-top:4px">'
    + '<button type="button" class="orphan-banner-details" data-caddy-drift-restore>'
    + 'Restore Security Baseline</button> '
    + '<button type="button" class="orphan-banner-details" data-caddy-drift-ack>'
    + 'Acknowledge Intentional Drift</button>'
    + '</div>'
    + '</div>';
  textEl.innerHTML = `⚠ <strong>${esc(message)}</strong>${list}${actions}`;
  banner.classList.remove('hidden');

  // Wire the "Resolve…" menu just built into `textEl` above. Nested rather
  // than a top-level sibling: several test files lift `renderCaddyDriftBanner`
  // in isolation via `liftDeclaration`/`liftBody` (see
  // `test/caddy-drift-surfacing.test.js`) and supply only a minimal stub
  // `document` as a free variable, so a sibling helper function would be
  // invisible to them (`ReferenceError`) — nesting puts it inside the same
  // declaration those harnesses lift whole.
  //
  // `findings` closes over the outer scope rather than being re-read from the
  // DOM, because the `<li>` text above is HTML-escaped for display and this
  // needs the exact strings the server reported, matching what a future
  // acknowledge endpoint will compare against
  // (`lib/caddy-drift.js#fingerprintFindings`).
  //
  // **Server wiring for both actions is W2-A's, not this car's** (#1415's
  // route/persistence half is out of W1-A's file envelope; see the PR). Until
  // then, both calls below 404 against a live server — `apiMutate` reports
  // that as a failure the same way it reports any other, so the buttons
  // restore and alert rather than hang, but nothing actually resolves yet.
  function wireCaddyDriftActions() {
    // The isolated-lift stub `textEl` is a bare `{ innerHTML, textContent }` —
    // no `querySelector`. A real element always has one, so this is a
    // test-stub accommodation, not a degraded production path.
    if (typeof textEl.querySelector !== 'function') return;
    const resolveBtn = textEl.querySelector('[data-caddy-drift-resolve]');
    const menu = textEl.querySelector('[data-caddy-drift-menu]');
    const restoreBtn = textEl.querySelector('[data-caddy-drift-restore]');
    const ackBtn = textEl.querySelector('[data-caddy-drift-ack]');
    if (!resolveBtn || !menu || !restoreBtn || !ackBtn) return;

    resolveBtn.addEventListener('click', () => menu.classList.toggle('hidden'));

    restoreBtn.addEventListener('click', async () => {
      if (!window.confirm(
        'Overwrite the live Caddyfile with the secure configuration TangleClaw generates? '
        + 'Any manual edits to it will be lost.'
      )) {
        return;
      }
      restoreBtn.disabled = true;
      const original = restoreBtn.textContent;
      restoreBtn.textContent = 'Restoring…';
      let result;
      try {
        result = await apiMutate('/api/caddy-drift/resolve', 'POST', { action: 'restore-baseline' });
      } catch (err) { // prawduct:allow prawduct/broad-except -- a throw here must not strand the button disabled
        window.alert(`Restore failed: ${err && err.message ? err.message : 'request did not complete'}`);
        restoreBtn.disabled = false;
        restoreBtn.textContent = original;
        return;
      }
      restoreBtn.disabled = false;
      restoreBtn.textContent = original;
      if (!result || !result.ok) {
        window.alert(`Restore not completed: ${(result && result.error) || api.lastError || 'unknown error'}`);
        return;
      }
      await loadServerInfo();
    });

    ackBtn.addEventListener('click', async () => {
      ackBtn.disabled = true;
      let result;
      try {
        result = await apiMutate('/api/caddy-drift/resolve', 'POST', { action: 'acknowledge', findings });
      } catch (err) { // prawduct:allow prawduct/broad-except -- a throw here must not strand the button disabled
        window.alert(`Acknowledge failed: ${err && err.message ? err.message : 'request did not complete'}`);
        ackBtn.disabled = false;
        return;
      }
      ackBtn.disabled = false;
      if (!result || !result.ok) {
        window.alert(`Not acknowledged: ${(result && result.error) || api.lastError || 'unknown error'}`);
        return;
      }
      // Optimistic: hide now rather than wait for the next poll. If a
      // genuinely new violation shows up, the next poll's notice reinstates
      // the banner — `shouldShowDrift` on the server decides that, this just
      // stops nagging about exactly what was just acknowledged.
      renderCaddyDriftBanner(null);
    });
  }

  wireCaddyDriftActions();
}

/**
 * Show or hide the banner for launch identity variables left in tmux's global
 * environment (#2268).
 *
 * The server reads that environment once, before it listens, and reports one
 * of three outcomes in `state`. Each gets its own treatment: `found` names the
 * variables and the command that removes each; `could-not-check` says the read
 * did not happen; `none` hides the banner.
 *
 * `none` is the only thing that hides it. A notice that is missing, has no
 * `state`, or has one this page does not know is shown as "could not check":
 * an older server, a dropped field and a clean read would otherwise all look
 * the same, and only one of them is a clean read. For that case the banner
 * does not repeat the server's assurance that no pane inherits the variables,
 * because a server too old to send the report may also be too old for it to
 * be true.
 *
 * State-driven like the Caddyfile banner: no dismiss control and no timer. The
 * read is made at server start, so the banner gives its time and clears at the
 * next restart.
 *
 * Only names, commands and the server's sentence are rendered, each escaped.
 * The value of a variable is never on the page: a launch id is what the
 * server accepts as a caller's binding.
 *
 * @param {{state: string, variables: string[], removeCommands: string[],
 *   observedAt: (string|null), message: string}|null|undefined} notice -
 *   `launchIdentityNotice` from /api/server-info
 * @returns {void}
 */
function renderLaunchIdentityBanner(notice) {
  const banner = document.getElementById('launchIdentityBanner');
  const textEl = document.getElementById('launchIdentityBannerText');
  if (!banner || !textEl) return;

  const given = notice && typeof notice === 'object' ? notice : {};
  if (given.state === 'none') {
    textEl.textContent = '';
    banner.classList.add('hidden');
    return;
  }
  const strings = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === 'string' && s) : []);
  const read = typeof given.observedAt === 'string' ? new Date(given.observedAt) : null;
  const when = read && !Number.isNaN(read.getTime()) ? esc(read.toLocaleString()) : '';
  const variables = strings(given.variables);

  if (given.state === 'found' && variables.length > 0) {
    const names = variables.map((v) => `<code>${esc(v)}</code>`).join(', ');
    const commands = strings(given.removeCommands).map((c) => `<code>${esc(c)}</code>`).join(' and ');
    const remove = commands ? ` To remove them, run ${commands}.` : '';
    textEl.innerHTML = `⚠ <strong>tmux's global environment holds launch identity variables: ${names}.</strong>`
      + ' No pane TangleClaw launches inherits them: every launch sets each of them itself.'
      + ' A session on that tmux server that TangleClaw did not launch does.'
      + remove
      + ` This was read once, when the server started${when ? ` (${when})` : ''}:`
      + ' the banner clears at the next server restart after they are removed.';
  } else if (given.state === 'could-not-check' && typeof given.message === 'string' && given.message) {
    textEl.innerHTML = `⚠ <strong>${esc(given.message)}</strong>`
      + (when ? ` Tried at ${when}.` : '')
      + ' The check runs once, when the server starts.';
  } else {
    textEl.innerHTML = '⚠ <strong>TangleClaw could not check tmux\'s global environment for launch identity variables:'
      + ' the server sent no report this page can read.</strong>'
      + ' A server that has not been restarted since an update sends none. The check runs once, when the server starts.'
      + ' Restart the TangleClaw server to run it.';
  }
  banner.classList.remove('hidden');
}

/**
 * The number of the latest read of the launch-isolation overrides this page
 * started (#2393). Reads overlap: the page load, and a switch change in a
 * Settings modal, can each have one in flight. Only the latest one paints, so
 * an older answer arriving late can neither overwrite a newer one nor put back
 * names that a later refusal took off the page.
 * @type {number}
 */
let isolationOverrideBannerRead = 0;

/**
 * Read the launch-isolation overrides and paint the dashboard's notice of them
 * (#2393).
 *
 * Each read gets an `api()` of its own from the same factory as the page's, so
 * it goes out with the same dashboard marker, sign-in and CSRF handling (the
 * route admits the dashboard by that marker, and the operator alone). The
 * page's `api()` keeps the last failure in two fields every request it makes
 * writes or clears, and the dashboard has many in flight at load: read from
 * there, another request's answer could make a refusal look like a failure, or
 * hide a failure behind someone else's refusal. An instance that makes one
 * request holds only that request's failure.
 * @returns {Promise<boolean>} true when this read painted the notice, false
 *   when a newer read had started meanwhile and this answer was dropped
 */
async function refreshIsolationOverrideBanner() {
  const read = ++isolationOverrideBannerRead;
  const once = window.tcCreateApi({ setConnected: reportConnection });
  const settings = await once('/api/launch/isolation-overrides');
  const failure = { error: once.lastError, code: once.lastErrorCode };
  if (read !== isolationOverrideBannerRead) return false;
  renderIsolationOverrideBanner(settings, failure);
  return true;
}

/**
 * Show or hide the notice that a launch-isolation override is on (#2393).
 *
 * An override lets a launch that cannot be shown isolated start anyway, and it
 * is set in a Settings modal the operator may not open again for weeks, so
 * while one is on the main view says so, naming the install-wide one and each
 * project, each with the way to its switch.
 *
 * The notice shows only what the server answered. A read the server refused
 * (the route is the operator's alone) hides it, and says nothing either way:
 * a page that may not read the overrides cannot know none is on. A read that
 * failed says it failed, so silence is never the failure's answer. Names are
 * set as text, never as markup.
 * @param {object|null} settings - The answer of `GET /api/launch/isolation-overrides`, or null
 * @param {{error: (string|null), code: (string|null)}} [failure] - Why the read failed
 * @returns {void}
 */
function renderIsolationOverrideBanner(settings, failure) {
  const banner = document.getElementById('isolationOverrideBanner');
  const textEl = document.getElementById('isolationOverrideBannerText');
  if (!banner || !textEl) return;
  const text = (s) => document.createTextNode(s);
  const show = (...nodes) => {
    textEl.replaceChildren(...nodes);
    banner.classList.remove('hidden');
  };

  const read = settings && settings.install && typeof settings.install === 'object' && Array.isArray(settings.projects);
  if (!read) {
    const why = failure || {};
    if (!settings && why.code === 'OPERATOR_ONLY') {
      textEl.replaceChildren();
      banner.classList.add('hidden');
      return;
    }
    banner.classList.add('isolation-override-banner-unread');
    const strong = document.createElement('strong');
    strong.textContent = 'The launch isolation overrides could not be read';
    const said = settings ? ': the server answered without them' : (why.error ? ` (${why.error})` : '');
    show(strong, text(`${said}, so this page does not say whether one is on. They are read again when the page is `
      + 'reloaded, or when an override is changed in Settings.'));
    return;
  }

  const items = [];
  if (settings.install.allowed === true) {
    items.push({ what: 'every project on this install, and Admin-PM', label: 'Global Settings',
      aria: 'Open Global Settings at the install-wide launch isolation override',
      open: typeof openGlobalSettings === 'function' ? openInstallOverrideSettings : null });
  }
  for (const row of settings.projects) {
    if (!row || row.allowed !== true) continue;
    const name = typeof row.projectName === 'string' && row.projectName ? row.projectName : null;
    items.push(name
      ? { what: name, label: 'Settings', aria: `Open ${name}'s Settings at its launch isolation override`,
        open: typeof openIsolationOverrideSettings === 'function' ? () => openIsolationOverrideSettings(name) : null }
      : { what: `the project with id ${String(row.projectId)}, which this install no longer names` });
  }
  if (items.length === 0) {
    textEl.replaceChildren();
    banner.classList.add('hidden');
    return;
  }

  banner.classList.remove('isolation-override-banner-unread');
  const strong = document.createElement('strong');
  strong.textContent = 'A launch isolation override is on.';
  const list = document.createElement('ul');
  list.className = 'isolation-override-banner-list';
  for (const item of items) {
    const li = document.createElement('li');
    li.appendChild(text(item.what));
    if (item.open) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'orphan-banner-details isolation-override-banner-open';
      btn.textContent = item.label;
      btn.setAttribute('aria-label', item.aria);
      btn.addEventListener('click', item.open);
      li.appendChild(btn);
    }
    list.appendChild(li);
  }
  show(strong, text(' A launch it covers that cannot be shown isolated starts anyway, and may borrow another '
    + 'project\'s TangleClaw identity. It covers:'), list);
}

/**
 * Open Global Settings at the install-wide launch-isolation override: where
 * the dashboard's notice of it leads (#2393). The switch inside renders when
 * its own read answers, so the focus goes to its section, which is there at
 * once: a keyboard or screen reader starts at the override, not at the top of
 * Global Settings, and the next Tab reaches the switch.
 * @returns {void}
 */
function openInstallOverrideSettings() {
  openGlobalSettings();
  const section = document.getElementById('gsIsolationOverrideSection');
  if (!section) return;
  if (typeof section.scrollIntoView === 'function') section.scrollIntoView({ block: 'center' });
  section.setAttribute('tabindex', '-1');
  section.focus();
}

/**
 * Show or hide the notice that this account's password was reset with a
 * recovery code (#1420).
 *
 * Mirrors the latest `/api/server-info` poll. Unlike the banners above it has
 * an acknowledge button, because its cause does not go away on its own: a code
 * was used, and only the account can say whether that was them. It clears when
 * the account acknowledges it or generates a new set of codes — never on a
 * timer. If the use was NOT theirs, the text says what to do.
 *
 * `from` is a server-recorded client address and is escaped like every other
 * server string reaching innerHTML.
 *
 * @param {{redemptions: Array<{usedAt: number, from: string|null}>, remaining: number}|null|undefined} notice
 */
function renderRecoveryNotice(notice) {
  const banner = document.getElementById('recoveryNoticeBanner');
  const textEl = document.getElementById('recoveryNoticeBannerText');
  const ackBtn = document.getElementById('recoveryNoticeAckBtn');
  if (!banner || !textEl) return;
  const uses = notice && Array.isArray(notice.redemptions) ? notice.redemptions : [];
  if (uses.length === 0) {
    textEl.textContent = '';
    banner.classList.add('hidden');
    return;
  }
  const latest = uses[0];
  const when = new Date(latest.usedAt).toLocaleString();
  const count = uses.length === 1 ? 'A recovery code was used' : `${uses.length} recovery codes were used`;
  textEl.innerHTML = `⚠ <strong>${esc(count)} to reset your password</strong>`
    + ` — most recently ${esc(when)} from ${esc(latest.from || 'an unknown address')}.`
    + ` ${esc(String(notice.remaining))} left. If this was not you, whoever used it chose the password:`
    + ' set one only you know with another recovery code, or with'
    + ' <code>node scripts/reset-admin.js --store --user &lt;name&gt;</code> on the machine, then generate'
    + ' new codes in Settings → Recovery codes.';
  banner.classList.remove('hidden');
  if (ackBtn && !ackBtn.dataset.wired) {
    ackBtn.dataset.wired = '1';
    ackBtn.addEventListener('click', async () => {
      ackBtn.disabled = true;
      const res = await apiMutate('/api/auth/recovery-codes/acknowledge', 'POST', {});
      ackBtn.disabled = false;
      if (res) renderRecoveryNotice(null);
    });
  }
}

/**
 * Show or hide the "Logged in as <user>" chip in the dashboard bar, and the
 * Sign out button beside it (#1463). Both are hidden whenever there is no
 * signed-in user: an install with no login required has nothing to sign out of.
 * The username is escaped before it reaches innerHTML.
 * @param {string|null|undefined} user
 */
function renderAuthUser(user) {
  const el = document.getElementById('authUser');
  const btn = document.getElementById('signOutBtn');
  const signedIn = typeof user === 'string' && user.length > 0;
  if (el) {
    if (signedIn) {
      el.innerHTML = `&#128100; <span data-tc-private="name">${esc(user)}</span>`;  // 👤 logged-in user
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }
  if (btn) {
    btn.classList.toggle('hidden', !signedIn);
    if (!btn.dataset.wired) {
      btn.dataset.wired = '1';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        if (await tcSignOut(api)) return;
        btn.disabled = false;
        showToast(`Could not sign out: ${api.lastError || 'unknown error'}`, 'warn');
      });
    }
  }
}

/**
 * Format a non-negative integer of seconds as a compact "Xh Ym" /
 * "Xm Ys" / "Xs" string. Used by the stale-server banner so the
 * operator sees at a glance how long the running process has been
 * out of date.
 * @param {number} totalSec
 * @returns {string}
 */
function formatUptime(totalSec) {
  const s = Math.max(0, Number(totalSec) | 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

/**
 * Populate + reveal the stale-server banner. Defensive-by-default:
 * every value that ends up in `innerHTML` is either passed through
 * `esc()` (strings) or cast to a clamped integer (numerics). The
 * server-side source already produces sane shapes, but the boundary
 * cast here matches the broader rest-of-file convention so a future
 * server bug that leaks a non-numeric `commitsAhead` cannot inject
 * markup.
 *
 * @param {{startupSha: string|null, currentDiskSha: string|null, commitsAhead: number, uptimeSeconds: number|null}} info
 */
function renderStaleServerBanner(info) {
  const banner = document.getElementById('staleServerBanner');
  const textEl = document.getElementById('staleServerBannerText');
  if (!banner || !textEl) return;

  const commitsAhead = Math.max(0, Number(info.commitsAhead) | 0);
  const aheadStr = commitsAhead > 0
    ? `${commitsAhead} new commit${commitsAhead === 1 ? '' : 's'} on disk`
    : 'newer code on disk';
  const shortStartup = info.startupSha ? esc(info.startupSha.slice(0, 7)) : '?';
  const shortDisk = info.currentDiskSha ? esc(info.currentDiskSha.slice(0, 7)) : '?';
  const uptimeStr = (typeof info.uptimeSeconds === 'number' && info.uptimeSeconds >= 0)
    ? ` Running for ${esc(formatUptime(info.uptimeSeconds))}.`
    : '';

  // When the on-disk version differs from the running one, lead with that
  // rather than SHAs. It is the form an operator can act on — it names the
  // release they were trying to install and says plainly that the download
  // succeeded and only the restart is outstanding, instead of leaving them
  // to infer it from a version number that appears not to have changed.
  const runningVer = typeof info.runningVersion === 'string' ? info.runningVersion : null;
  const diskVer = typeof info.diskVersion === 'string' ? info.diskVersion : null;
  // A downloaded release always needs its restart, whatever the SHA range says.
  let offerRestart = true;

  if (runningVer && diskVer && runningVer !== diskVer) {
    textEl.innerHTML =
      `⚠ <strong>v${esc(diskVer)} is downloaded — restart to finish.</strong> ` +
      `This server is still running v${esc(runningVer)}.${uptimeStr} ` +
      'The update is already on disk; restarting is the last step.';
  } else {
    const impact = _restartImpactWording(info.restartImpact);
    offerRestart = impact.offerRestart;
    textEl.innerHTML =
      `${impact.icon} <strong>${impact.lead}</strong> ` +
      `Running <code>${shortStartup}</code>; <code>${shortDisk}</code> on disk ` +
      `(${aheadStr}).${uptimeStr} ${impact.tail}`;
  }
  const wasHidden = banner.classList.contains('hidden');
  banner.classList.remove('hidden');

  // The server has moved, so this page may be running assets older than it.
  // Ask the service worker to check for a new /sw.js as the banner appears
  // (#411) — once per appearance, not on every poll while it stays up. A new
  // worker takes control and sw-register.js reloads the page onto the current
  // assets; nothing here is visible. The global is absent in old pages and in
  // tests that do not provide it.
  if (wasHidden && typeof window !== 'undefined' && typeof window.tcRequestServiceWorkerUpdate === 'function') {
    window.tcRequestServiceWorkerUpdate();
  }

  // A records-only range has nothing to load, so the banner does not offer a
  // restart for it. The global restart control in settings is unaffected.
  toggleStaleRestartBtn(info, offerRestart);
}

/**
 * Wording for the stale banner from `restartImpact` (#1678): whether the
 * commits the server has not loaded change anything it runs. A doc-only range
 * that reads as "restart now" teaches the operator to ignore the banner, which
 * is how a genuinely stale server later goes unnoticed.
 *
 * Only `records-only` softens the message. `unknown` says so and keeps the
 * restart advice — a classification that could not be made is never read as
 * "nothing to load". A missing or `pending` value (an older server, or the
 * first poll) keeps today's wording. Every string is escaped or fixed here,
 * because the result goes into `innerHTML`.
 *
 * @param {{impact?: string, reason?: string|null, executablePaths?: string[], truncated?: boolean}|null|undefined} ri
 * `offerRestart` is false only for `records-only`: the banner's restart button
 * is hidden there, because nothing a restart would load has changed. Every
 * other answer keeps it.
 *
 * @returns {{icon: string, lead: string, tail: string, offerRestart: boolean}}
 */
function _restartImpactWording(ri) {
  const impact = ri && typeof ri.impact === 'string' ? ri.impact : null;
  if (impact === 'records-only') {
    return {
      icon: 'ℹ',
      lead: 'Only records changed on disk — no restart needed.',
      tail: 'Docs, tests or plans moved; nothing this server loads is different.',
      offerRestart: false
    };
  }
  if (impact === 'executable' || impact === 'mixed') {
    const paths = Array.isArray(ri.executablePaths) ? ri.executablePaths.filter((p) => typeof p === 'string') : [];
    const shown = paths.slice(0, 3).map((p) => `<code>${esc(p)}</code>`).join(', ');
    const more = (paths.length > 3 || ri.truncated) ? ' and more' : '';
    return {
      icon: '⚠',
      lead: 'TC server is out of date.',
      tail: `Restart TC to load the latest code${shown ? ` (changed: ${shown}${more})` : ''}.`,
      offerRestart: true
    };
  }
  if (impact === 'unknown') {
    const why = typeof ri.reason === 'string' && ri.reason ? ` (${esc(ri.reason)})` : '';
    return {
      icon: '⚠',
      lead: 'TC server is out of date.',
      tail: `Whether a restart loads new code is unknown${why}. Restart TC to load the latest code.`,
      offerRestart: true
    };
  }
  return { icon: '⚠', lead: 'TC server is out of date.', tail: 'Restart TC to load the latest code.', offerRestart: true };
}

/**
 * The facts about the live checkout that an operator must be told (#993):
 * each is a reason the served tree is not exactly `main` as pushed. Counts are
 * clamped to integers before they reach `innerHTML`; branch and SHA strings
 * are escaped.
 *
 * @param {object} c - `liveCheckout` from `/api/server-info`.
 * @returns {string[]} HTML fragments, one per condition; empty when none holds.
 */
function _liveCheckoutConditions(c) {
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0) ? Math.floor(v) : 0;
  const plural = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
  const out = [];
  if (c.detached === true && !c.tag) {
    const sha = typeof c.headSha === 'string' ? c.headSha.slice(0, 7) : '?';
    out.push(`HEAD is detached at <code>${esc(sha)}</code>, not a release tag`);
  } else if (c.detached === false && typeof c.branch === 'string' && c.onDefaultBranch === false) {
    out.push(`on branch <code>${esc(c.branch)}</code>, not <code>main</code>`);
  }
  const unpushed = n(c.unpushed && c.unpushed.count);
  if (unpushed > 0) {
    const against = c.unpushed && typeof c.unpushed.against === 'string' ? c.unpushed.against : 'origin';
    out.push(`${plural(unpushed, 'commit')} not pushed to <code>${esc(against)}</code>`);
  }
  const dirty = n(c.dirtyTracked);
  if (dirty > 0) out.push(`${plural(dirty, 'uncommitted change')} to tracked files`);
  const untracked = n(c.untracked);
  // `git status` lists a wholly untracked directory once, so this counts paths, not files.
  if (untracked > 0) out.push(plural(untracked, 'untracked path'));
  return out;
}

/**
 * What could not be established about the live checkout, as escaped HTML
 * fragments. Shown so a failed probe reads as "unknown", never as a clean
 * checkout (#1678): the git status itself failing, a fact that could not be
 * read, or the origin/main check failing.
 *
 * @param {object} c - `liveCheckout`.
 * @param {object|null|undefined} bo - `behindOrigin`.
 * @returns {string[]}
 */
function _liveCheckoutUnknowns(c, bo) {
  const out = [];
  if (c.state === 'unknown') {
    out.push(`git state unreadable${c.reason ? ` (${esc(c.reason)})` : ''}`);
  } else if (Array.isArray(c.incomplete)) {
    for (const item of c.incomplete.slice(0, 3)) {
      if (typeof item === 'string' && item) out.push(esc(item));
    }
  }
  if (bo && bo.state === 'unknown') {
    out.push(`origin/main not checked${bo.reason ? ` (${esc(bo.reason)})` : ''} — this checkout may be behind`);
  }
  return out;
}

/**
 * Show or hide the live-checkout banner (#993). TangleClaw's own clone is the
 * running install, so a feature branch, unpushed commits, or uncommitted and
 * untracked files there are being served — a production fact the operator,
 * rarely at this machine, cannot otherwise see.
 *
 * Informational only: no action button and no dismiss, because hiding a fact
 * about what is being served is the failure this exists to end; the banner
 * clears itself when the next poll finds the condition gone. Warning tone
 * (the base amber) when a condition holds; info tone when only unknowns are
 * left to report. Hidden when the server predates the field, the first
 * measurement is still `pending`, or the install has no git by design.
 *
 * @param {object|null|undefined} checkout - `liveCheckout` from `/api/server-info`.
 * @param {object|null|undefined} behindOriginInfo - `behindOrigin` from the same poll.
 * @returns {void}
 */
function renderLiveCheckoutBanner(checkout, behindOriginInfo) {
  const banner = document.getElementById('liveCheckoutBanner');
  const textEl = document.getElementById('liveCheckoutBannerText');
  if (!banner || !textEl) return;
  if (!checkout || typeof checkout !== 'object' || checkout.state === 'pending' || checkout.state === 'no-git') {
    banner.classList.add('hidden');
    return;
  }
  const conditions = checkout.state === 'measured' ? _liveCheckoutConditions(checkout) : [];
  const unknowns = _liveCheckoutUnknowns(checkout, behindOriginInfo);
  if (conditions.length === 0 && unknowns.length === 0) {
    banner.classList.add('hidden');
    return;
  }
  const up = checkout.upstream || {};
  let observed = '';
  if (typeof up.sha === 'string' && up.sha) {
    const when = up.observation === 'fetched' && typeof up.observedAt === 'string'
      ? `fetched ${esc(new Date(up.observedAt).toLocaleTimeString())}`
      : 'local ref, not confirmed by a fetch since it was read';
    observed = ` origin/main is <code>${esc(up.sha.slice(0, 7))}</code> (${when}).`;
  }
  const lead = conditions.length > 0
    ? `⚠ <strong>The live install is serving a checkout that is not main as pushed:</strong> ${conditions.join('; ')}.`
    : 'ℹ <strong>The live install\'s checkout state is partly unknown.</strong>';
  const tail = unknowns.length > 0 ? ` Unknown: ${unknowns.join('; ')}.` : '';
  textEl.innerHTML = `${lead}${tail}${observed}`;
  banner.classList.toggle('live-checkout-banner-unknown', conditions.length === 0);
  banner.classList.remove('hidden');
}

/**
 * #235 — toggle the stale-banner restart button visibility based on the
 * restart-mechanism token. The button is hidden when no mechanism is
 * available (e.g. bare-node, or Linux without a qualifying systemd user unit), so operators on those hosts see
 * text-only guidance rather than an action that would 501. Shared by the
 * stale and cannot-determine (#1118) banner renderers.
 *
 * @param {{restartMechanism?: string|null}} info
 * @param {boolean} [offer=true] - False when the banner has nothing a restart
 *   would load (a records-only range, #1678), so it offers no restart.
 * @returns {void}
 */
function toggleStaleRestartBtn(info, offer = true) {
  const restartBtn = document.getElementById('staleServerRestartBtn');
  if (!restartBtn) return;
  const mech = (typeof info.restartMechanism === 'string' && info.restartMechanism.length > 0)
    ? info.restartMechanism
    : null;
  if (mech && offer) {
    restartBtn.classList.remove('hidden');
  } else {
    restartBtn.classList.add('hidden');
  }
}

/**
 * Render the "cannot determine" variant of the stale-server banner (#1118).
 * Shown when the server reports `isStale: null` — a git probe failed where
 * it was expected to work, so staleness is unknown rather than absent.
 * Saying nothing here is how an undetectable server reads as healthy; the
 * update beacon applies the same rule (a failed check is never "up to
 * date"). Reuses the stale banner element so the two states cannot both
 * show at once.
 *
 * @param {{staleUnknownReason?: string|null, uptimeSeconds?: number|null, restartMechanism?: string|null}} info
 * @returns {void}
 */
function renderStaleUnknownBanner(info) {
  const banner = document.getElementById('staleServerBanner');
  const textEl = document.getElementById('staleServerBannerText');
  if (!banner || !textEl) return;

  const reason = (typeof info.staleUnknownReason === 'string' && info.staleUnknownReason)
    ? ` (${esc(info.staleUnknownReason)})`
    : '';
  const uptimeStr = (typeof info.uptimeSeconds === 'number' && info.uptimeSeconds >= 0)
    ? ` Running for ${esc(formatUptime(info.uptimeSeconds))}.`
    : '';
  textEl.innerHTML =
    '⚠ <strong>Cannot tell whether this server is up to date.</strong> ' +
    `Git state is unreadable${reason}, so newer code on disk would go unnoticed.${uptimeStr} ` +
    'Restart TC if in doubt.';
  banner.classList.remove('hidden');
  toggleStaleRestartBtn(info);
}

/**
 * Trigger a TC server restart (#235) and poll /api/server-info until
 * the new process is up. On success, full-page reload so the browser
 * picks up any fresh static assets. On failure, restore the button
 * and surface an alert.
 *
 * Idempotent — guarded by `state.restartInFlight` so double-clicks
 * (banner + modal + accidental retry) coalesce to one POST.
 *
 * @returns {Promise<void>}
 */
async function triggerServerRestart() {
  if (state.restartInFlight) return;
  state.restartInFlight = true;

  // Re-query inside setBtnState rather than capturing references at
  // function entry — if the user opens the global settings modal
  // *after* clicking the banner restart, the modal button (`gsRestartBtn`)
  // won't exist at capture time but DOES exist later. Re-querying
  // every call keeps both surfaces in sync. Critic-caught on #235 PR.
  const setBtnState = (label, disabled) => {
    for (const id of ['staleServerRestartBtn', 'gsRestartBtn']) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.textContent = label;
      btn.disabled = disabled;
    }
  };

  setBtnState('Restarting…', true);

  // Confirm dialog so an accidental click doesn't kill the operator's
  // browser session mid-task.
  const proceed = window.confirm(
    'Restart TangleClaw?\n\n' +
    'Active tmux sessions will survive the restart; the browser will reconnect when the server returns (~3 seconds).'
  );
  if (!proceed) {
    state.restartInFlight = false;
    setBtnState('Restart TangleClaw', false);
    return;
  }

  // Capture the startup SHA we expect to be replaced. After restart
  // the new process will have a fresh `startedAt`, which is what
  // signals "we're back" — comparing startedAt is more reliable than
  // comparing SHA (the SHA might happen to match if the operator
  // restarted without pulling new code).
  //
  // Bail out if the pre-fetch fails. Without a baseline `startedAt`,
  // the poll comparison `info.startedAt !== null` would be trivially
  // true on the first successful response, causing a false-positive
  // page reload that hides whatever connectivity problem prevented
  // the pre-fetch. Critic-caught on #235 PR.
  let oldStartedAt = null;
  try {
    const pre = await api('/api/server-info');
    if (pre && pre.startedAt) oldStartedAt = pre.startedAt;
  } catch { /* fall through to the null-baseline check below */ }
  if (!oldStartedAt) {
    state.restartInFlight = false;
    setBtnState('Restart TangleClaw', false);
    window.alert('Could not read server state before restart. Aborting — check that TC is reachable, then try again.');
    return;
  }

  let postResp;
  try {
    postResp = await restartFlow.postServerRestart();
  } catch (err) {
    state.restartInFlight = false;
    setBtnState('Restart TangleClaw', false);
    window.alert(`Restart failed: ${err && err.message ? err.message : 'request did not complete'}`);
    return;
  }
  if (!postResp || !postResp.ok) {
    state.restartInFlight = false;
    setBtnState('Restart TangleClaw', false);
    const msg = (postResp && postResp.error) || api.lastError || 'unknown error';
    window.alert(`Restart not started: ${msg}`);
    return;
  }

  restartFlow.pollServerBackAndReload(oldStartedAt, () => {
    state.restartInFlight = false;
    setBtnState('Restart TangleClaw', false);
  });
}

/**
 * Fetch update status and render it onto the beacon (#931), which decides
 * everything about how an available update looks — here and on the session
 * page, from the same module.
 *
 * Two modes. Plain (`opts` omitted) reads the server's cached answer — cheap,
 * no network. `{refresh: true}` asks the server to measure again, which is what
 * makes an update visible within minutes of it existing rather than whenever
 * the periodic timer next happens to fire. `{manual: true}` additionally marks
 * the request as operator-initiated, which earns a much shorter staleness floor
 * server-side; throttling and coalescing live there, so callers here cannot
 * cause a poll loop against origin no matter how often they fire.
 *
 * @param {{refresh?: boolean, manual?: boolean}} [opts]
 * @returns {Promise<object|null>} The status payload, or null if the request failed
 */
async function loadUpdateStatus(opts) {
  const refresh = !!(opts && opts.refresh);
  const manual = !!(opts && opts.manual);
  let data = null;
  if (refresh) {
    data = await apiMutate('/api/update/check', 'POST', { manual });
    // A server older than these assets does not have this route. That window is
    // not hypothetical: this repo IS the live install, so a merge or a
    // self-update puts new client files on disk while the running process keeps
    // serving the old routes until it restarts. Without this fallback the page
    // would read the 404 as "the check failed" and raise the failure marker on
    // every load until the restart — a false alarm from the very feature built
    // to stop misreporting update state. Fall back to the cached answer, which
    // every server has, and let the marker mean what it says.
    if (!data && api.lastErrorCode === 'NOT_FOUND') {
      data = await api('/api/update-status');
    }
  } else {
    data = await api('/api/update-status');
  }
  renderVersionCheckHint(data);
  updateBeacon.render(data);
  return data;
}

// ── System health panel (#345) ──
// Machine-wide conditions with a one-line fix each: ttyd PTY leak (#94),
// stale server (#199), missing Full Disk Access (#324). Drawn by
// public/health-panel.js; this block only fetches and hands over.

/**
 * Fetch `/api/system/health` and render the panel. The stale-server condition
 * is omitted here because this page already renders it through the dedicated
 * banner (#199/#235) with its Restart button — the panel is the machine-wide
 * surface, the banner is the richer one, and one screen should state a fact once.
 * A missing renderer (an older cached shell) leaves the panel hidden rather
 * than throwing; a failed fetch leaves whatever was last drawn.
 * @returns {Promise<void>}
 */
async function loadSystemHealth() {
  const data = await api('/api/system/health');
  if (!data) return;
  // #3973: the Fleet View hides this panel, so its footer names what has fired.
  window.dispatchEvent(new CustomEvent('tc-system-health', { detail: data }));
  const panel = document.getElementById('systemHealthPanel');
  if (!panel || typeof window.tcRenderHealthPanel !== 'function') return;
  window.tcRenderHealthPanel(panel, data, { omit: ['stale-server'] });
}

// ── Fleet workload panel (#3844) ──
// Which live sessions have a current workload report. Drawn by
// public/fleet-workload-panel.js; this block only fetches and hands over.

/**
 * Fetch `/api/tc/sessions` and render the panel. Unlike the health panel, a
 * failed fetch is handed over too: the panel then says that its rows are old.
 * A missing renderer (an older cached shell) leaves the panel hidden rather
 * than throwing.
 * @returns {Promise<void>}
 */
async function loadFleetWorkload() {
  const data = await api('/api/tc/sessions');
  const panel = document.getElementById('fleetWorkloadPanel');
  if (!panel || typeof window.tcRenderFleetWorkloadPanel !== 'function') return;
  window.tcRenderFleetWorkloadPanel(panel, data);
}

async function loadStats() {
  const data = await api('/api/system');
  if (!data) return;

  const cpuPct = typeof data.cpu.usage === 'number' ? data.cpu.usage : 0;
  const memPct = typeof data.memory.percent === 'number' ? data.memory.percent : 0;
  const diskPct = typeof data.disk.percent === 'number' ? data.disk.percent : 0;

  setStatValue('statCpu', `${Math.round(cpuPct)}%`, cpuPct, 'statCpuBar');
  setStatValue('statMem', `${Math.round(memPct)}%`, memPct, 'statMemBar');
  setStatValue('statDisk', `${Math.round(diskPct)}%`, diskPct, 'statDiskBar');
  document.getElementById('statUptime').textContent = data.uptimeFormatted || formatUptime(data.uptime);
}

function setStatValue(valueId, text, pct, barId) {
  const el = document.getElementById(valueId);
  const bar = document.getElementById(barId);
  const colorClass = pct > 85 ? 'stat-red' : pct > 65 ? 'stat-amber' : 'stat-green';
  const fillClass = pct > 85 ? 'fill-red' : pct > 65 ? 'fill-amber' : 'fill-green';
  el.textContent = text;
  el.className = `stat-value ${colorClass}`;
  if (bar) {
    bar.style.width = `${Math.min(pct, 100)}%`;
    bar.className = `stat-bar-fill ${fillClass}`;
  }
}

function formatUptime(seconds) {
  if (typeof seconds !== 'number') return '--';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  if (d > 0) return `${d}d ${h}h`;
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * Load the port leases and render them.
 * @param {{poll?: boolean}} [opts] - `poll` routes the fetch through the
 *   cross-tab coalescer (#3515); any other caller fetches for itself.
 * @returns {Promise<void>}
 */
async function loadPorts(opts) {
  const data = (opts && opts.poll && pollCoalescer)
    // 1.5x the 30s ports poll: a follower's own tick must still find the
    // leader's last answer fresh, or it fetches anyway.
    ? await pollCoalescer.run('/api/ports', () => api('/api/ports'), { maxAgeMs: 45000 })
    : await api('/api/ports');
  if (!data) return;
  state.ports = data.leases || [];
  document.getElementById('portsCount').textContent = state.ports.length;
  renderKeepingFoldFocus(document.getElementById('portsGrid'), renderPorts);
}

/**
 * Load global rules content from the API.
 */
async function loadGlobalRules() {
  const data = await api('/api/rules/global');
  if (data) {
    state.globalRulesContent = data.content || '';
    const editor = document.getElementById('rulesEditor');
    if (editor) editor.value = state.globalRulesContent;
    announceFilled(editor);
  }
}

/**
 * Save global rules to the API.
 */
async function saveGlobalRules() {
  const editor = document.getElementById('rulesEditor');
  const content = editor.value;
  const data = await apiMutate('/api/rules/global', 'PUT', { content });
  const status = document.getElementById('rulesStatus');
  if (data) {
    state.globalRulesContent = content;
    status.textContent = 'Saved';
    status.className = 'rules-status rules-status-ok';
  } else {
    status.textContent = api.lastError || 'Save failed';
    status.className = 'rules-status rules-status-err';
  }
  status.classList.remove('hidden');
  setTimeout(() => { status.classList.add('hidden'); }, 3000);
}

/**
 * Load the startup prompt (#1825) and the projects its firer list can name,
 * and render both into the rules panel. Loaded once with the page and again
 * after every save attempt, never on the poll, so a poll cannot overwrite an
 * edit in progress.
 */
async function loadStartupPrompt() {
  // #3414: init() awaits loadProjects() before the boot call, so state.projects
  // is already the list this editor would fetch. Reusing it drops the duplicate
  // GET /api/projects on boot. An empty list still fetches — `[]` is also the
  // value before the first load, and that read is how a fresh page learns the
  // projects exist.
  const projectsAlreadyLoaded = Array.isArray(state.projects) && state.projects.length > 0;
  const [prompt, projectsData] = await Promise.all([
    api('/api/startup-prompt'),
    // #4075: fold the hoisted `engines` map back into the rows (api-helper.js).
    projectsAlreadyLoaded ? { projects: state.projects } : api('/api/projects').then((body) => (typeof tcHydrateProjectEngines === 'function' ? tcHydrateProjectEngines(body) : body))
  ]);
  if (!prompt) return;
  state.startupPrompt = prompt;
  const editor = document.getElementById('startupPromptEditor');
  const revision = document.getElementById('startupPromptRevision');
  const firers = document.getElementById('startupPromptFirers');
  if (editor) editor.value = prompt.text;
  announceFilled(editor);
  if (revision) revision.textContent = `(revision ${prompt.revision})`;
  if (!firers) return;
  const projects = ((projectsData && projectsData.projects) || [])
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const listed = new Set(prompt.firerProjectIds);
  firers.innerHTML = projects.length === 0
    ? '<p class="startup-prompt-help">No projects yet.</p>'
    : projects.map((p) => `<label class="startup-prompt-firer">`
      + `<input type="checkbox" value="${Number(p.id)}"${listed.has(p.id) ? ' checked' : ''}> ${esc(p.name)}</label>`).join('');
}

/**
 * Save the startup prompt and its firer list as a new revision. Sends the
 * revision the editor was loaded at, so a change made elsewhere in between is
 * refused rather than overwritten; either way the editor re-reads what is
 * current afterwards.
 */
async function saveStartupPrompt() {
  const editor = document.getElementById('startupPromptEditor');
  const status = document.getElementById('startupPromptStatus');
  const btn = document.getElementById('startupPromptSaveBtn');
  if (!editor || !state.startupPrompt) return;
  const firerProjectIds = Array.from(document.querySelectorAll('#startupPromptFirers input[type="checkbox"]:checked'))
    .map((box) => Number(box.value));
  btn.disabled = true;
  // The route is a strict operator write, so it needs the operator-proof
  // headers (`#2148`): the open-install page token when there is no login,
  // or nothing further when `api()`'s own CSRF header is what the route reads.
  const headers = await tcOperatorProofHeaders(api);
  const saved = await api('/api/startup-prompt', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      text: editor.value,
      firerProjectIds,
      expectedRevision: state.startupPrompt.revision
    })
  });
  btn.disabled = false;
  if (saved) {
    status.textContent = `Saved as revision ${saved.revision}`;
    status.className = 'rules-status rules-status-ok';
    status.classList.remove('hidden');
    await loadStartupPrompt();
    return;
  }
  // Refused (invalid text, a stale revision, no proof, the network): keep what
  // the operator typed and ticked. Only the revision the editor is based on is
  // refreshed, and the message says when someone else changed the prompt, so
  // a second click replaces their revision knowingly rather than blindly.
  // The server's reason is captured FIRST: the re-read below succeeds, and a
  // successful api() call clears api.lastError.
  const reason = api.lastError || 'Save failed.';
  const before = state.startupPrompt.revision;
  const current = await api('/api/startup-prompt');
  let note = ' Your edits are kept.';
  if (current && current.revision !== before) {
    state.startupPrompt = current;
    const revision = document.getElementById('startupPromptRevision');
    if (revision) revision.textContent = `(revision ${current.revision})`;
    note += ` The prompt is now at revision ${current.revision}, saved by someone else; saving again replaces it.`;
  }
  status.textContent = `${reason}${/[.!?]$/.test(reason) ? '' : '.'}${note}`;
  status.className = 'rules-status rules-status-err';
  status.classList.remove('hidden');
}

/**
 * Load project groups from the API.
 */
async function loadGroups() {
  const data = await api('/api/groups');
  if (!data) return;
  state.groups = data.groups || [];
  document.getElementById('groupsCount').textContent = state.groups.length;
  renderKeepingFoldFocus(document.getElementById('groupsPanel'), renderGroups);
}

/**
 * Load OpenClaw connections from the API.
 *
 * The connection list and its count always refresh. Per-connection `/tunnel`,
 * `/version` (fired by `renderOpenclawConnections` while the panel is open)
 * and `/update-available` run only when `state.openclawOpen === true` (#3414).
 * Those three are SSH-backed: with the panel closed they ran on boot and
 * every 30s, and an offline host held a browser connection for about 8.5s.
 */
async function loadOpenclawConnections() {
  const data = await api('/api/openclaw/connections');
  if (!data) return;
  state.openclawConnections = data.connections || [];
  const countEl = document.getElementById('openclawCount');
  if (countEl) countEl.textContent = state.openclawConnections.length;

  // The row markup stays current either way, so opening the panel does not
  // wait on this poll. Probes wait until the operator has the panel open.
  if (state.openclawOpen === true) {
    const statusPromises = state.openclawConnections.map(async (conn) => {
      const status = await api(`/api/openclaw/connections/${conn.id}/tunnel`);
      if (status) state.openclawTunnelStatus[conn.id] = status;
    });
    await Promise.all(statusPromises);
  }

  renderKeepingFoldFocus(document.getElementById('openclawPanel'), renderOpenclawConnections);
  if (state.openclawOpen === true) _checkOpenclawUpdatesAvailable();
}

/**
 * Fetch update-available for every OpenClaw connection with an `instanceDir`
 * set (the same precondition the version read itself needs), and show a
 * small badge beside its toggle row when a newer image tag exists (#297).
 *
 * Runs AFTER `renderOpenclawConnections` (`public/ui.js`) has drawn this
 * cycle's panel, and appends to the DOM it produced rather than changing
 * that function's own template string — `public/ui.js` is outside this
 * car's file envelope (Ruling A505-R4.2/R4.5 authorize `public/landing.js`
 * only). Never awaited by the caller: a slow or offline update check must
 * not hold up the connections panel itself.
 * @returns {Promise<void>}
 */
async function _checkOpenclawUpdatesAvailable() {
  const withInstanceDir = (state.openclawConnections || []).filter((c) => c && c.instanceDir);
  await Promise.all(withInstanceDir.map(async (conn) => {
    const data = await api(`/api/openclaw/connections/${conn.id}/update-available`);
    if (!data || !data.updateAvailable) return;
    const toggle = document.querySelector(`.oc-item-toggle[data-fold-key="${conn.id}"]`);
    if (!toggle || toggle.querySelector('.oc-update-badge')) return;
    const badge = document.createElement('span');
    badge.className = 'oc-update-badge';
    // "or newer" (#994): the polled tag is a fact about GHCR at the moment
    // this fetched, not a promise about what an operator gets if they act on
    // it later — same qualifier every other site that renders latestVersion
    // already carries (public/update-beacon.js, public/session.js, and this
    // same file's own update-available hint a few hundred lines up).
    badge.title = `Update available: v${data.latestVersion} or newer`;
    badge.textContent = `Update: v${data.latestVersion} or newer`;
    // Inline styles, not a stylesheet rule: public/style.css is outside this
    // car's file envelope too.
    badge.style.cssText = 'display:inline-block;margin-left:6px;padding:1px 6px;'
      + 'border-radius:10px;font-size:10px;font-weight:600;background:#2d5a2d;color:#8BC34A;';
    toggle.appendChild(badge);
  }));
}

/**
 * Load upstream model status for all engines.
 */
async function loadModelStatus() {
  const data = await api('/api/models/status');
  if (data && data.status) {
    state.modelStatus = data.status;
    renderProjects();
  }
}

async function loadEngines() {
  const data = await api('/api/engines');
  if (!data) return;
  state.engines = data.engines || [];
  // Whether the server could actually look, or only saw the PATH launchd gave
  // it (#346). The setup wizard refuses to wall an operator in on an answer
  // this flag says is a guess, so it has to arrive with the FIRST load and not
  // only after a re-check.
  state.engineDetectionCertain = data.detectionCertain !== false;
}

async function loadConfig() {
  const data = await api('/api/config');
  if (data) state.config = data;
}

// ── Boot beacon (#817) ──
// A dashboard whose shell never initializes is server-invisible: the document
// and the non-precached scripts load over the network, the precached shell
// scripts (landing.js, ui.js — cache-first, see sw.js STATIC_ASSETS) never
// execute, and no API call follows. Every server signal stays green. The only
// server-side proxy was the absence of `GET /api/projects`, and that is
// ambiguous — an operator who opened a session page directly leaves the same
// gap. This beacon is the positive signal: it is sent ONCE per page load, only
// after the first successful projects fetch has rendered, so its presence in
// the access log means "the shell booted" and its absence after a `GET /`
// means it did not.
let bootBeaconSent = false;

/**
 * Name the TangleClaw cache generations present in this origin's Cache
 * Storage, so the beacon records which service-worker precache the page booted
 * against. Read from Cache Storage rather than asked of the worker: it is the
 * same store the runbook has an operator inspect by hand, and it answers even
 * when the worker is between versions (both generations are then listed).
 *
 * @returns {Promise<string|null>} Comma-joined `tangleclaw-*` cache names, or
 *   null when Cache Storage is unavailable, unreadable, or holds none.
 */
async function readSwCacheName() {
  if (typeof caches === 'undefined' || !caches || typeof caches.keys !== 'function') return null;
  try {
    const keys = await caches.keys();
    const mine = keys.filter((k) => typeof k === 'string' && k.startsWith('tangleclaw-'));
    return mine.length ? mine.join(',') : null;
  } catch (err) {
    console.error('boot beacon: Cache Storage could not be read:', err);
    return null;
  }
}

/**
 * Tell the server the dashboard shell booted. Fires at most once per page
 * load; its only caller invokes it after the projects list has rendered, so it
 * can never claim a boot that did not happen. `tcFetch`, not `api()`: the
 * reply is an empty 204 (no JSON to parse) and a failed beacon must not touch
 * the connection state or the toast — it is a log line, not a dependency. Not a
 * bare `fetch` either: that sends no CSRF token, which a signed-in install
 * refuses.
 *
 * @returns {Promise<void>} Resolves whether or not the beacon reached the server.
 */
async function sendBootBeacon() {
  if (bootBeaconSent) return;
  bootBeaconSent = true;
  const cacheName = await readSwCacheName();
  const controlled = typeof navigator !== 'undefined'
    && !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  try {
    const res = await tcFetch('/api/dashboard/boot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cacheName, controlled })
    });
    // A refusal (an unserved Host, a pre-restart 404) returns before the
    // server's access-log line, so from the log it is indistinguishable from
    // a shell that never ran. Say so where the browser side can see it.
    if (!res.ok) console.error(`boot beacon refused: HTTP ${res.status}`);
  } catch (err) {
    console.error('boot beacon failed:', err);
  }
}

/**
 * Returns an amber badge HTML string when the session's Medusa wakeups are
 * held because the pane is not at rest (pane-composer-has-input: unsent prompt
 * input; pane-not-at-rest: engine busy or showing a dialog/menu), or '' when
 * they are not. Defined here rather than in ui.js so public/ui.js stays
 * unmodified (#2578).
 *
 * @param {object} project - Project object from GET /api/projects.
 * @returns {string} Badge HTML or empty string.
 */
function renderHeldWakeBadge(project) {
  if (!(project.session && project.session.active && project.session.heldWakeReason)) return '';
  const reason = project.session.heldWakeReason;
  const titleText = reason === 'pane-composer-has-input'
    ? 'pane has unsent prompt input'
    : 'pane is not at rest';
  const label = reason === 'pane-composer-has-input' ? 'input pending' : 'pane not at rest';
  return `<span class="badge badge-wake-hold" title="Medusa wakeups held: ${titleText} (${esc(reason)})">&#9888; ${label}</span>`;
}

/**
 * Load the project list and render it.
 *
 * Takes one optional argument. The background poll passes `{poll: true}`
 * (#3515). With no argument (every other caller: first paint, actions,
 * the reconnect probe) it is this tab's own fetch of the full list, archived
 * included, exactly as before. The poll instead goes through the cross-tab
 * coalescer and asks for registered projects only, folding in the last
 * archived list it has. The archived list is refreshed every
 * ARCHIVED_REFRESH_EVERY_POLLS polls, every poll while the Archived section is
 * open, and whenever there is none yet. The one repeated request after a
 * missing answer passes `{again: true}` (#4418): nobody waits for it, so any
 * list that came later wins over it. The argument is read from
 * `arguments`, so the declaration stays `loadProjects()`, the exact text
 * several tests lift it by.
 *
 * A list that does not come has a message of its own, but not for a request
 * that nobody answered while the server is in doubt or gone: that is the
 * connection's message (`reportConnection`, #4418). Only a list that stays
 * unanswered as long as an outage would, while the server answers others, is
 * told here, and for that it is asked for again as soon as the server answers.
 * A refusal is told at once.
 * @returns {Promise<void>}
 */
async function loadProjects() {
  const opts = arguments[0] || {};
  const poll = Boolean(opts.poll);
  let includeArchived = true;
  if (poll) {
    state._projectsPollCount = (state._projectsPollCount || 0) + 1;
    includeArchived = Boolean(state.archivedViewOpen)
      || !Array.isArray(state.archivedProjects)
      || state._projectsPollCount % ARCHIVED_REFRESH_EVERY_POLLS === 0;
  }
  const projectsUrl = includeArchived ? '/api/projects?archived=true' : '/api/projects';
  // #2771 — fired together rather than one after the other: these answer
  // independently, so awaiting them in sequence added a full extra round
  // trip to every ten-second poll for nothing either call needed.
  //
  // NOT awaited together via `Promise.all` (PRR-A, PR #2782 round 1): that
  // made the render wait for the SLOWER of the two, so a stalled
  // `/api/awareness` kept the project list from appearing even after
  // `/api/projects` had already answered — exactly the "never loads"
  // complaint #2771 is about, just moved from "sequential" to "one slow
  // dependency" rather than removed. The project list renders the moment
  // ITS OWN fetch resolves; awareness updates whenever IT resolves, with a
  // second render only if the first one already happened without it.
  // PRR-A, round 2: awareness answers from overlapping polls are not
  // ordered — a stalled OLDER poll's answer could still land after a NEWER
  // poll's own (faster) one, overwriting fresher badges with stale ones.
  // `state._awarenessGeneration` is this call's ticket: bumped before either
  // fetch is awaited, and checked again when the awareness answer actually
  // arrives, so only the MOST RECENT call's answer is ever applied — an
  // existence check alone (did the fetch resolve) is not what this needs;
  // every poll's fetch resolves eventually, it is whether this is still the
  // one anyone wants that can go stale out from under it.
  const myAwarenessGeneration = (state._awarenessGeneration || 0) + 1;
  state._awarenessGeneration = myAwarenessGeneration;
  // The list is asked for by an `api()` of its own, so its outcome is known for
  // this very request, whatever others end at the same moment (#4418). Null:
  // it was not asked for here, or ended without saying.
  let answered = null;
  const askList = window.tcCreateApi({
    setConnected: (up) => { answered = up; reportConnection(up); }
  });
  const ticket = (state._projectsTicket || 0) + 1;
  state._projectsTicket = ticket;
  const projectsPromise = (poll && pollCoalescer)
    ? pollCoalescer.run(projectsUrl, () => askList(projectsUrl))
    : askList(projectsUrl);
  // #3655: same cross-tab sharing as the project list just above while
  // polling. NOT also wrapped in `coalesceInFlight` — unlike server-info
  // and orphan-hooks-scan below, this fetch already has its own two
  // deliberate, tested timing contracts (`_awarenessGeneration` ordering
  // two genuinely-overlapping polls' answers; the `renderedOnce` early-vs-
  // late render split just below) that a same-tab in-flight share would
  // either defeat (sharing one poll's in-flight fetch with the next poll's
  // request is exactly the stale-overlap case `_awarenessGeneration` exists
  // to handle, and handles by ordering answers, not by merging requests) or
  // skew (adding a promise hop shifts whether an answer reads as "early" or
  // "late" relative to the render it was never meant to race against).
  const awarenessPromise = (poll && pollCoalescer)
    // 1.5x the 10s projects poll, same reasoning as loadPorts's own.
    ? pollCoalescer.run('/api/awareness', () => api('/api/awareness'), { maxAgeMs: 15000 })
    : api('/api/awareness');
  let renderedOnce = false;
  awarenessPromise.then((aw) => {
    if (myAwarenessGeneration !== state._awarenessGeneration) return;
    if (aw && aw.projects) {
      state.awareness = Object.fromEntries(aw.projects.map((p) => [p.projectId, p]));
      // Only a LATE awareness answer needs its own render: an early one is
      // already in `state` by the time the render below runs.
      if (renderedOnce) renderProjects();
    }
  });

  // #4075: the server sends each engine's client payload once, in `engines`;
  // fold it back into the rows before anything reads them. A bare `typeof`
  // so a harness that lifts this function without api-helper.js gets the
  // body back as it was instead of a ReferenceError.
  const fetched0 = await projectsPromise;
  const data = typeof tcHydrateProjectEngines === 'function' ? tcHydrateProjectEngines(fetched0) : fetched0;
  const failedText = 'Could not load the project list — retrying…';
  // A list that was asked for later may be on the page already. Then this one
  // is old news, and nothing of it is shown. A list taken over from another tab
  // can be older than its place in the order says, so it outdates a failure and
  // the repeated request below, but not a list this tab asked for itself.
  const newest = data && !opts.again ? state._projectsOwnTicket : state._projectsLoadedTicket;
  if (ticket < (newest || 0)) {
    // The later list may have come without the archived projects: get them with
    // the next poll.
    if (data && includeArchived) state._projectsPollCount = -1;
    return;
  }
  if (!data) {
    if (answered === false) {
      // An outage speaks for the list too, and what fails after it counts anew.
      if (reconnectPolicy.isOutage()) {
        state._projectsUnansweredSince = null;
        state._projectsLoadFailing = false;
        return;
      }
      if (typeof state._projectsUnansweredSince !== 'number') state._projectsUnansweredSince = Date.now();
      const since = state._projectsUnansweredSince;
      // Only a new request tells a list that alone stays away from one that a
      // stall cut, and the next poll may fall into the next stall. So ask again
      // with the server's next answer, once for each streak, unless someone
      // has asked since.
      reconnectPolicy.onceAnswered(() => {
        if (state._projectsTicket !== ticket || state._projectsAskedAgainFor === since) return;
        state._projectsAskedAgainFor = since;
        loadProjects({ again: true });
      });
      if (Date.now() - since < window.TC_RECONNECT_DEFAULTS.graceMs) return;
    }
    // A failed fetch used to return here with zero visible sign of it — the
    // project list simply stayed whatever it last was, indistinguishable from
    // "nothing changed." One toast per failing STREAK, not one per poll: a
    // sustained outage would otherwise retoast every ten seconds.
    if (!state._projectsLoadFailing) {
      state._projectsLoadFailing = true;
      showToast(failedText, 'warn');
    }
    return;
  }
  state._projectsLoadedTicket = Math.max(state._projectsLoadedTicket || 0, ticket);
  if (answered !== null) state._projectsOwnTicket = ticket;
  state._projectsUnansweredSince = null;
  if (state._projectsLoadFailing) {
    state._projectsLoadFailing = false;
    // Another message may have taken the place since, such as "Reconnected".
    hideToast(failedText);
  }
  // #3515: a registered-only answer is folded together with the last archived
  // list this tab has, so the Archived section keeps its count between the
  // polls that refresh it. A full answer replaces that list.
  let fetched = data.projects || [];
  if (includeArchived) {
    state.archivedProjects = fetched.filter((p) => p.archived);
  } else {
    const live = new Set(fetched.map((p) => p.name));
    fetched = fetched.concat((state.archivedProjects || []).filter((p) => !live.has(p.name)));
  }
  state.projects = fetched.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  // Kept as sent, including on the healthy path — a field that only appears on
  // failure makes every reader probe for its existence instead of reading its
  // value. `renderRootPanel` decides what to draw; this only stops the answer
  // being discarded, which is what made a short list indistinguishable from a
  // complete one.
  state.projectsScan = data.scan || null;
  collectTags();
  collectEngines();
  // Awareness (ambient-awareness Chunk 05) may already be in `state` above
  // (it answered first) or may still be pending (it answered after, or
  // fails) — either way this render is correct: `state.awareness` holds
  // whatever is known right now, and the `.then()` above re-renders once
  // more if a genuinely late answer arrives after this point.
  renderProjects();
  renderedOnce = true;
  renderSessionCount();
  updateUnregisteredToggle();
  // The shell is on screen: this is the moment "the dashboard booted" becomes
  // true, and the only place it is said (#817). Not awaited — the beacon is a
  // side channel and must not hold up the poll or the banners below.
  sendBootBeacon();

  // Update audit incident count badge
  const totalIncidents = state.projects.reduce((sum, p) =>
    sum + ((p.evalAudit && p.evalAudit.openIncidents) || 0), 0);
  const countEl = document.getElementById('auditIncidentCount');
  if (countEl) countEl.textContent = totalIncidents;

  // Refresh the orphan-hooks banner (#145, chunk 2). Skip while a repair is
  // in flight so the polling tick can't briefly flash pre-repair state back
  // (Critic N3). Console-log on failure rather than silently swallow so a
  // permanent failure is visible without breaking the dashboard.
  if (!state.orphanHooksRepairInFlight) {
    loadOrphanHooksInventory({ poll }).catch((err) => {
      // eslint-disable-next-line no-console
      console.error('orphan-hooks scan failed', err);
    });
  }
}

// ── Orphan Hooks Banner (#145, chunk 2) ──
// The Stop-hook infinite-loop incident that prompted chunk 2 lives in
// projects whose .claude hook settings point at a hook runtime that was
// never installed. The banner gives users a one-click escape hatch
// without waiting for each project's next session-launch sync to self-heal.

/**
 * @param {{poll?: boolean}} [opts] - `poll` (#3655), threaded from
 *   `loadProjects`'s own flag, routes the fetch through the cross-tab
 *   coalescer; a post-repair refresh (no `poll`) always fetches fresh.
 *   `coalesceInFlight` wraps only the REAL network call, never a
 *   `pollCoalescer` cache hit — see `loadServerInfo`'s own doc comment
 *   (PRR-A M1, Round 2) for why.
 * @returns {Promise<void>}
 */
async function loadOrphanHooksInventory(opts) {
  const data = (opts && opts.poll && pollCoalescer)
    // 1.5x the 10s projects poll, same reasoning as loadPorts's own.
    ? await pollCoalescer.run('/api/projects/orphan-hooks-scan', () => coalesceInFlight('/api/projects/orphan-hooks-scan', () => api('/api/projects/orphan-hooks-scan')), { maxAgeMs: 15000 })
    : await coalesceInFlight('/api/projects/orphan-hooks-scan', () => api('/api/projects/orphan-hooks-scan'));
  state.orphanHooks = data || { projectsWithOrphans: [] };
  renderOrphanHooksBanner();
}

function renderOrphanHooksBanner() {
  const banner = document.getElementById('orphanHooksBanner');
  const textEl = document.getElementById('orphanHooksBannerText');
  if (!banner || !textEl) return;
  const list = (state.orphanHooks && state.orphanHooks.projectsWithOrphans) || [];
  if (list.length === 0) {
    banner.classList.add('hidden');
    return;
  }
  const noun = list.length === 1 ? 'project has' : 'projects have';
  textEl.textContent = `${list.length} ${noun} orphan Stop/SessionStart hooks (likely cause of infinite-loop session errors).`;
  banner.classList.remove('hidden');
}

async function repairAllOrphanHooks() {
  const list = (state.orphanHooks && state.orphanHooks.projectsWithOrphans) || [];
  if (list.length === 0) return;
  const names = list.map((p) => p.name).join(', ');
  if (!window.confirm(`Strip orphan hook entries from ${list.length} project(s)?\n\n${names}\n\nNon-orphan hooks and all other settings keys are preserved.`)) return;
  // Gate the polling-driven scan refresh so it can't race the in-flight repair
  // POST and briefly flash the pre-repair banner state back (Critic N3).
  state.orphanHooksRepairInFlight = true;
  try {
    const data = await apiMutate('/api/projects/repair-orphan-hooks', 'POST', {});
    if (!data) {
      showToast(`Repair failed: ${api.lastError || 'unknown error'}`, 'warn', 4000);
      return;
    }
    const repairedN = Array.isArray(data.repaired) ? data.repaired.length : 0;
    const errorN = Array.isArray(data.errors) ? data.errors.length : 0;
    if (errorN > 0) {
      showToast(`Repaired ${repairedN}, ${errorN} error${errorN > 1 ? 's' : ''}`, 'warn', 3000);
    } else {
      showToast(`Repaired ${repairedN} project(s)`, 'ok', 3000);
    }
    await loadProjects();
  } finally {
    state.orphanHooksRepairInFlight = false;
  }
}

function showOrphanHooksDetails() {
  const list = (state.orphanHooks && state.orphanHooks.projectsWithOrphans) || [];
  if (list.length === 0) return;
  const lines = list.map((p) => {
    // The file is named because there are two of them: TangleClaw's own hooks
    // live in `settings.local.json` and the operator's may be in either (#1022),
    // so "SessionStart → missing: …" alone does not say which file to open.
    const orphans = p.orphans.map((o) => `  • ${o.file ? `${o.file}: ` : ''}${o.event}${o.matcher ? ` (matcher: "${o.matcher}")` : ''} → missing: ${o.missing.join(', ')}`).join('\n');
    return `${p.name}\n${orphans}`;
  });
  window.alert(`Orphan hooks detected:\n\n${lines.join('\n\n')}`);
}

function wireOrphanHooksBanner() {
  const repairBtn = document.getElementById('orphanHooksRepairBtn');
  const detailsBtn = document.getElementById('orphanHooksDetailsBtn');
  if (repairBtn) {
    repairBtn.addEventListener('click', () => {
      repairAllOrphanHooks().catch((err) => {
        // eslint-disable-next-line no-console
        console.error('orphan-hooks repair failed', err);
        showToast(`Repair failed: ${err && err.message ? err.message : 'unknown error'}`, 'warn', 4000);
      });
    });
  }
  if (detailsBtn) detailsBtn.addEventListener('click', showOrphanHooksDetails);
}

/**
 * Wire the stale-server banner's restart button (#235). Idempotent —
 * called once at page init. The button visibility is managed
 * separately in `renderStaleServerBanner()` based on the server's
 * `restartMechanism` capability.
 */
function wireStaleServerBanner() {
  const btn = document.getElementById('staleServerRestartBtn');
  if (btn) {
    btn.addEventListener('click', () => {
      triggerServerRestart().catch((err) => {
        // eslint-disable-next-line no-console
        console.error('server restart failed', err);
      });
    });
  }
}


  state.activeEngine = null;

  function collectEngines() {
    const engines = new Set();
    // #3545: `typeof`-guarded because tests run these functions on their own.
    const listed = typeof tcListableProjects === 'function' ? tcListableProjects(state.projects) : state.projects;
    for (const p of listed) {
      if (p.engine && p.engine.name) {
        engines.add(p.engine.name);
      }
    }
    const select = document.getElementById('engineFilter');
    if (!select) return;
    
    // Only show if there are engines
    if (engines.size === 0) {
      select.style.display = 'none';
      return;
    }
    
    select.style.display = 'inline-block';

    // `select.value` reflects what the dropdown already shows (e.g. across a
    // poll); `state.activeEngine` carries a value restored from localStorage
    // (#2122) before the dropdown has ever been populated. Prefer whichever
    // one is non-empty so a reload doesn't lose the restored selection.
    const current = select.value || state.activeEngine || '';
    select.innerHTML = '<option value="">All Engines</option>';

    Array.from(engines).sort().forEach(e => {
      const opt = document.createElement('option');
      opt.value = e;
      opt.textContent = e;
      select.appendChild(opt);
    });

    if (engines.has(current)) {
      select.value = current;
      state.activeEngine = current;
    } else if (state.activeEngine && !engines.has(state.activeEngine)) {
      // A restored engine that no longer exists on any project must not
      // silently hide every project.
      state.activeEngine = null;
    }
  }

/**
 * Collect the tags the filter row offers, from the projects the grid lists
 * (#3545: an Admin Fleet utility seat's own tag is never offered).
 * @returns {void}
 */
function collectTags() {
  const tags = new Set();
  const listed = typeof tcListableProjects === 'function' ? tcListableProjects(state.projects) : state.projects;
  for (const p of listed) {
    if (Array.isArray(p.tags)) p.tags.forEach(t => tags.add(t));
  }
  state.allTags = Array.from(tags).sort();
  // A tag restored from localStorage (#2122) that no longer exists on any
  // project must not silently hide every project — drop it instead.
  if (state.activeTag && !state.allTags.includes(state.activeTag)) {
    state.activeTag = null;
  }
  renderTagRow();
}

// ── Filtering ──

/**
 * Filter projects based on text, tag, and registered state. Admin Fleet
 * utility seats never list here (#3545); they open from the Admin Fleet pills.
 * @returns {object[]}
 */
function filterProjects() {
  const listed = typeof tcListableProjects === 'function' ? tcListableProjects(state.projects) : state.projects;
  let list = listed.filter(p => !p.archived);
  if (!state.showUnregistered) {
    list = list.filter(p => p.registered !== false);
  }
  const text = state.filterText.toLowerCase();
  if (text) {
    list = list.filter(p => {
      const haystack = [
        p.name,
        p.engine ? p.engine.name : '',
        ...(p.tags || [])
      ].join(' ').toLowerCase();
      return haystack.includes(text);
    });
  }
  if (state.activeTag) {
    list = list.filter(p => (p.tags || []).includes(state.activeTag));
  }
  if (state.activeEngine) {
    list = list.filter(p => p.engine && p.engine.name === state.activeEngine);
  }
  return list;
}

function toggleTag(tag) {
  state.activeTag = tag;
  try { localStorage.setItem('tc_filterActiveTag', JSON.stringify(tag)); } catch (e) { /* ignore */ }
  renderTagRow();
  renderProjects();
}

/**
 * Toggle visibility of unregistered projects and persist preference.
 */
function toggleUnregistered() {
  state.showUnregistered = !state.showUnregistered;
  try { localStorage.setItem('tc_showUnregistered', JSON.stringify(state.showUnregistered)); } catch (e) { /* ignore */ }
  updateUnregisteredToggle();
  renderProjects();
}

/**
 * Update the unregistered toggle button state by re-rendering the tag row.
 */
function updateUnregisteredToggle() {
  renderTagRow();
}

// ── Project Actions ──

function navigateToSession(name, opts) {
  const suffix = opts && opts.launched ? '?launched=1' : '';
  window.location.href = `/session/${encodeURIComponent(name)}${suffix}`;
}

let continuityLaunchTarget = null;
let pendingContinuityMode = null;

function closeContinuityLaunchModal() {
  document.getElementById('continuityLaunchModal').classList.remove('open');
}

function confirmContinuityLaunch() {
  const mode = document.querySelector('input[name="continuityMode"]:checked').value;
  pendingContinuityMode = mode;
  closeContinuityLaunchModal();
  const name = continuityLaunchTarget;
  const project = state.projects.find(p => p.name === name);
  proceedWithLaunchModeCheck(name, project, mode);
}

/**
 * Offer the launch modes of the project's own engine, or launch at once where
 * there is nothing to choose. The server's rows name the engine as `engine`,
 * never as `engineId` (#4302). A row that names none gets no dialog: the
 * default engine's modes would be a guess, and the server resolves the launch.
 * @param {string} name - Project name
 * @param {object|null|undefined} project - The project's row, as the server sent it
 * @param {string|null} continuityMode - Continuity choice to carry into launch
 */
function proceedWithLaunchModeCheck(name, project, continuityMode) {
  if (project && project.settingsUnread) return launchUnreadProject(name, continuityMode);
  if (project && project.showLaunchModePicker === false) {
    return doLaunchProject(name, null, continuityMode);
  }

  const own = (project && project.engine) || null;
  const engine = own && tcResolveEngineProfile(state.engines, own.id, own);
  if (tcHonoredLaunchModes(engine).length > 1) {
    openLaunchModeModal(name, engine, continuityMode, project);
    return;
  }

  doLaunchProject(name, null, continuityMode);
}

/**
 * Launch a project whose settings the dashboard's list does not hold (#4300):
 * read the project first, so that the picker starts from what is stored. If it
 * cannot be read, the launch names no mode and the server uses the stored one.
 * @param {string} name - Project name
 * @param {string|null} continuityMode - Continuity choice to carry into launch
 * @returns {Promise<void>}
 */
async function launchUnreadProject(name, continuityMode) {
  const row = await api(`/api/projects/${encodeURIComponent(name)}`);
  if (row && !row.settingsUnread) proceedWithLaunchModeCheck(name, row, continuityMode);
  else doLaunchProject(name, null, continuityMode);
}

/**
 * Consume a `?launch=<name>#intent=<token>` URL (#2124): a card's
 * not-yet-active "Launch" control is a real `<a href="/?launch=<name>
 * #intent=<token>">` so right-click "Open in new tab" has something
 * GET-safe to land on, and this is what turns that landing into an actual
 * launch — strip the query param and the fragment (so reloading or sharing
 * the URL doesn't re-trigger it) and run the exact launch flow a direct
 * click runs (continuity/launch-mode modals, refusal handling included),
 * but ONLY when `intent` matches the token minted for THIS project, is not
 * expired, and its single-use removal actually succeeds (fail closed —
 * PRR-A C5). A bare, missing, mismatched, expired, or replayed
 * `launch`/`intent` makes zero launch calls. No-op entirely if `launch` is
 * absent. Called once from init(), after `loadProjects()` populates
 * `state.projects` and renders the card that `doLaunchProject`'s
 * pending-state UI targets.
 *
 * The intent check is what makes this CSRF-safe: session and CSRF cookies
 * are `SameSite=Lax`, so a cross-site top-level link to a bare
 * `/?launch=<name>` still carries them, and this page's own JS would
 * otherwise construct the CSRF header and auto-fire the launch with no
 * operator action in between. `tc_launchIntent:<name>` lives in
 * `localStorage`, same-origin only and unreadable from a cross-site page —
 * the only way the right token reaches the URL is a link this page itself
 * built (via `getLaunchIntentToken()`, nested in `ui.js`'s `renderCard`),
 * from a session that already held it. Project-bound (keyed by name) so
 * one project's intent can't be confused with, or invalidate, another's;
 * expiring (5 minutes, matching `getLaunchIntentToken()`'s TTL) so a
 * forgotten tab's stale Launch link can't still fire a launch days later.
 * The token itself rides in the URL FRAGMENT, not the query string (Critic
 * note): a fragment is never sent in the HTTP request, so it never reaches
 * access/server logs — only `launch` (the project name) does.
 */
function consumeLaunchQueryParam() {
  const params = new URLSearchParams(location.search);
  const name = params.get('launch');
  if (!name) return;
  const intent = new URLSearchParams(location.hash.replace(/^#/, '')).get('intent');
  params.delete('launch');
  const qs = params.toString();
  history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : ''));
  if (!intent) return;
  const key = `tc_launchIntent:${name}`;
  const ttlMs = 5 * 60 * 1000;
  let record = null;
  try {
    const raw = localStorage.getItem(key);
    if (raw) record = JSON.parse(raw);
  } catch (e) { /* ignore */ }
  if (!record || typeof record.token !== 'string' || typeof record.mintedAt !== 'number') return;
  if ((Date.now() - record.mintedAt) >= ttlMs) return;
  if (intent !== record.token) return;
  try {
    localStorage.removeItem(key);
  } catch (e) {
    return; // fail closed: single-use is not guaranteed, so refuse to launch
  }
  launchProject(name);
}

async function launchProject(name) {
  const project = state.projects.find(p => p.name === name);
  if (project && project.session && project.session.active) {
    return navigateToSession(name);
  }

  if (project && project.continuityIndex && project.continuityIndex.nextAction) {
    continuityLaunchTarget = name;
    document.getElementById('continuityLaunchText').innerHTML =
      `Launch <strong>${esc(name)}</strong>?`;
    document.getElementById('continuityLaunchModal').classList.add('open');
    return;
  }

  proceedWithLaunchModeCheck(name, project, null);
}

/**
 * Execute the actual session launch with optional launch mode.
 * @param {string} name - Project name
 * @param {string|null} launchMode - Launch mode key or null for default
 * @param {string|null} continuityMode - Continuity choice, or null
 * @param {Array<object>} [acknowledgeStranded] - Stranded wraps the operator
 *   acknowledged in the stranded-wraps dialog, sent with this launch (#1539)
 */
async function doLaunchProject(name, launchMode, continuityMode, acknowledgeStranded, modelOverride, effortOverride) {
  // The CSSOM `CSS.escape` algorithm, nested here rather than a top-level
  // helper or the global: an "unregistered" project (discovered off the
  // filesystem, never through `validateName`) can have a name with a quote
  // or other character that would otherwise break the selector below, built
  // by string interpolation — and several other files lift this function's
  // declaration text in isolation to test it (test/stranded-wraps-ui.test.js,
  // test/launch-isolation-override-ui.test.js, test/launch-refusal-toast.test.js),
  // so any dependency outside this declaration — a global or a sibling
  // function — is invisible to them. Nesting keeps the lift self-sufficient.
  function cssEscape(value) {
    const string = String(value);
    const length = string.length;
    let result = '';
    let index = -1;
    const firstCodeUnit = string.charCodeAt(0);
    while (++index < length) {
      const codeUnit = string.charCodeAt(index);
      if (codeUnit === 0x0000) {
        result += '�';
        continue;
      }
      if (
        (codeUnit >= 0x0001 && codeUnit <= 0x001F) || codeUnit === 0x007F ||
        (index === 0 && codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
        (index === 1 && codeUnit >= 0x0030 && codeUnit <= 0x0039 && firstCodeUnit === 0x002D)
      ) {
        result += `\\${codeUnit.toString(16)} `;
        continue;
      }
      if (index === 0 && length === 1 && codeUnit === 0x002D) {
        result += `\\${string.charAt(index)}`;
        continue;
      }
      if (
        codeUnit >= 0x0080 || codeUnit === 0x002D || codeUnit === 0x005F ||
        (codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
        (codeUnit >= 0x0041 && codeUnit <= 0x005A) ||
        (codeUnit >= 0x0061 && codeUnit <= 0x007A)
      ) {
        result += string.charAt(index);
        continue;
      }
      result += `\\${string.charAt(index)}`;
    }
    return result;
  }

  // Immediate visual feedback — swap button text to "Launching…" and disable.
  // This runs for the not-yet-active ("Launch") control — a real <a href>
  // (#2124), not a <button>, so the browser's native "Open in new tab" works
  // on it too (consumeLaunchQueryParam() is what turns that landing into an
  // actual launch). `.disabled` is a no-op on an anchor, so the pending state
  // is a CSS class instead. Found by a `data-project-name` attribute, not by
  // parsing the `onclick` text.
  const btn = document.querySelector(`[data-project-name="${cssEscape(name)}"]`);
  const originalText = btn ? btn.textContent : '';
  if (btn) {
    btn.textContent = 'Launching\u2026';
    btn.classList.add('is-launching');
  }

  const body = {};
  if (launchMode) body.launchMode = launchMode;
  if (continuityMode) body.continuityMode = continuityMode;
  if (Array.isArray(acknowledgeStranded) && acknowledgeStranded.length > 0) {
    body.acknowledgeStranded = acknowledgeStranded;
  }
  // (#2188) A one-launch model/effort override from the Launch Mode modal's
  // own picker. `undefined` (every OTHER call site below, which passes
  // neither argument) omits the key entirely, so an ordinary launch keeps
  // using whatever the project's settings already hold — only
  // `confirmLaunchMode`, which always reads its picker's current value
  // (including an explicit "None" as `null`), sends either key at all.
  if (modelOverride !== undefined) body.model = modelOverride;
  if (effortOverride !== undefined) body.effort = effortOverride;

  try {
    const res = await tcFetch(`/api/sessions/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();

    if (!res.ok) {
      if (btn) { btn.textContent = originalText; btn.classList.remove('is-launching'); }
      // A refusal is an answer too. The service worker's own 503 is not one.
      reportConnection(!(res.status === 503 && data.error === 'network-unreachable'));
      // #1539: stranded wraps hold the launch. Show them and let the operator
      // acknowledge and launch in one step, with the same launch choices.
      if (data.code === 'STRANDED_WRAPS' && Array.isArray(data.items) && data.items.length > 0) {
        openStrandedLaunchModal({ name, launchMode, continuityMode, items: data.items, error: data.error });
        return;
      }
      if (acknowledgeStranded && strandedLaunch && strandedLaunch.name === name) {
        showStrandedLaunchError(data.error || `HTTP ${res.status}`);
        return;
      }
      // A refusal is long and is the only place the page says why nothing
      // started, so it stays until the operator dismisses it or a newer
      // message replaces it; either removes the pointer with it.
      const overridable = launchRefusalIsOverridable(data);
      const me = overridable ? await api('/api/auth/me') : null;
      showToast(`Launch failed: ${data.error || `HTTP ${res.status}`}`, 'warn', 0, {
        sticky: true,
        action: overridable ? (toast) => appendLaunchIsolationPointer(toast, name, me) : null
      });
      return;
    }

    reportConnection(true);
    closeStrandedLaunchModal();
    // #2401: carry the warning across navigation instead of showing it here
    // — navigateToSession's hard `window.location` assignment tears this
    // document down right away, and gating it behind a confirm() (an
    // earlier version of this fix) strands an already-launched live session
    // on the dashboard if the operator declines, contradicting the warning's
    // non-blocking design. sessionStorage survives the navigation; the
    // session page (public/session.js) reads and clears it on load.
    if (data.pathHealthWarning) {
      try { sessionStorage.setItem('tc_pathHealthWarning', JSON.stringify(data.pathHealthWarning)); } catch (e) { /* ignore */ }
    }
    navigateToSession(name, { launched: true });
  } catch (err) {
    if (btn) { btn.textContent = originalText; btn.classList.remove('is-launching'); }
    if (err.name === 'TypeError' || err.message === 'Failed to fetch') {
      reportConnection(false);
    }
    if (acknowledgeStranded && strandedLaunch && strandedLaunch.name === name) {
      showStrandedLaunchError(`Launch failed: ${err.message}`);
      return;
    }
    showToast(`Launch failed: ${err.message}`, 'warn', 0, { sticky: true });
  }
}

/**
 * Whether a refused launch is one the operator's launch-isolation override
 * would let start (#2229): the two refusals that mean the engine's version
 * could not be shown isolated, and no other. The server spreads the refusal's
 * `reasonCode` beside `code`.
 * @param {object|null} data - The refusal body of `POST /api/sessions/:project`
 * @returns {boolean}
 */
function launchRefusalIsOverridable(data) {
  return Boolean(data) && data.code === 'LAUNCH_ISOLATION_UNVERIFIED'
    && (data.reasonCode === 'version_unknown' || data.reasonCode === 'version_unverified');
}

/**
 * Add to a launch-failed message the way to the project's launch-isolation
 * override (#2229).
 *
 * A page that would be offered the switch gets one button that opens the
 * project's Settings at it. A page that would not (signed out while a login
 * is in force) is told who can, in place of a button that leads to a control
 * it cannot use. The message keeps its own lifetime: the button goes when the
 * message is dismissed or replaced, or when the button is used.
 * @param {HTMLElement} toast - The launch-failed message, its text already set
 * @param {string} name - The project's name
 * @param {object|null} me - The answer of `GET /api/auth/me`, or null when the read failed
 * @returns {HTMLElement} What was added, for the message's owner (`showToast`)
 *   to remove when the message is dismissed or replaced
 */
function appendLaunchIsolationPointer(toast, name, me) {
  const offer = typeof recoveryModeControlOffer === 'function' ? recoveryModeControlOffer(me) : { offered: true };
  if (offer.offered !== true || typeof openIsolationOverrideSettings !== 'function') {
    const note = document.createElement('span');
    note.className = 'toast-note';
    note.textContent = ' Only a signed-in operator can turn on the launch isolation override, in this project\'s Settings: sign in first.';
    toast.appendChild(note);
    return note;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn-small toast-action';
  btn.textContent = 'Open launch isolation settings';
  btn.addEventListener('click', () => {
    hideToast();
    openIsolationOverrideSettings(name);
  });
  toast.appendChild(btn);
  return btn;
}

// ── Stranded Wraps Launch Modal (#1539) ──

/**
 * The launch the stranded-wraps dialog is holding: the project, the launch
 * choices already made, and the items the server listed. Null when closed.
 * @type {{name: string, launchMode: string|null, continuityMode: string|null, items: object[]}|null}
 */
let strandedLaunch = null;

/**
 * Show the stranded wraps that hold a launch, with one action: acknowledge
 * them all and launch. Opening it again for a new refusal replaces the list,
 * so the operator always acknowledges what the server listed last.
 * @param {{name: string, launchMode: string|null, continuityMode: string|null, items: object[], error?: string}} held
 */
function openStrandedLaunchModal(held) {
  strandedLaunch = held;
  const n = held.items.length;
  document.getElementById('strandedLaunchText').innerHTML =
    `<strong>${esc(held.name)}</strong> has ${n} wrap branch${n === 1 ? '' : 'es'} pushed with no pull request. `
    + `${n === 1 ? 'Its' : 'Their'} version bump, CHANGELOG promotion and index files have not reached the base branch. `
    + `Acknowledging records that you have seen ${n === 1 ? 'it; it stays' : 'them; they stay'} listed until dealt with.`;
  document.getElementById('strandedLaunchList').innerHTML = tcStrandedItemsMarkup(held.items);
  document.getElementById('strandedLaunchError').classList.add('hidden');
  const confirmBtn = document.getElementById('strandedLaunchConfirmBtn');
  confirmBtn.disabled = false;
  confirmBtn.textContent = 'Acknowledge and launch';
  document.getElementById('strandedLaunchModal').classList.add('open');
}

/**
 * Close the stranded-wraps launch dialog without launching.
 */
function closeStrandedLaunchModal() {
  document.getElementById('strandedLaunchModal').classList.remove('open');
  strandedLaunch = null;
}

/**
 * Say inline why an acknowledge-and-launch did not go through, and leave the
 * dialog open so the operator can try again or cancel.
 * @param {string} message - The server's reason
 */
function showStrandedLaunchError(message) {
  const el = document.getElementById('strandedLaunchError');
  el.textContent = message;
  el.classList.remove('hidden');
  const confirmBtn = document.getElementById('strandedLaunchConfirmBtn');
  confirmBtn.disabled = false;
  confirmBtn.textContent = 'Acknowledge and launch';
}

/**
 * Acknowledge the listed stranded wraps and launch, in one request.
 */
async function confirmStrandedLaunch() {
  if (!strandedLaunch) return;
  const held = strandedLaunch;
  const confirmBtn = document.getElementById('strandedLaunchConfirmBtn');
  if (confirmBtn.disabled) return;
  confirmBtn.disabled = true;
  confirmBtn.textContent = 'Launching\u2026';
  document.getElementById('strandedLaunchError').classList.add('hidden');
  await doLaunchProject(held.name, held.launchMode, held.continuityMode, tcStrandedKeys(held.items));
}

// ── Launch Mode Modal ──

let launchModeTarget = null;
let selectedLaunchMode = null;

/**
 * The mode the picker opens on: the project's configured default when this
 * engine will honor it, otherwise the engine's own.
 *
 * The picker sends its selection EXPLICITLY on every launch, and an explicit
 * choice beats the project's stored default server-side by design
 * (`lib/sessions.js` applies `defaultLaunchMode` only when the caller sent no
 * mode). The seed is therefore the only thing that makes the stored setting
 * apply on a launch that shows the picker — which is the shipped default.
 *
 * A stored mode this engine cannot honor falls back, because checking a radio
 * the picker does not render leaves the modal with nothing selected. The picker
 * does not announce the fallback: `updateProject` resets a stranded mode when
 * the engine changes, so the state it would announce is already reconciled
 * where the setting lives.
 *
 * @param {object|null} project - Project record, may carry `defaultLaunchMode`
 * @param {object|null} engine - Engine object with `launchModes`
 * @returns {string|undefined} Mode key to preselect, or undefined if none
 */
function preselectedLaunchMode(project, engine) {
  const honored = tcHonoredLaunchModes(engine).map(([key]) => key);
  const stored = project && project.defaultLaunchMode;
  if (stored && honored.includes(stored)) return stored;
  const engineDefault = engine && engine.defaultLaunchMode;
  if (engineDefault && honored.includes(engineDefault)) return engineDefault;
  return honored[0];
}

/**
 * Open the launch mode picker modal.
 * @param {string} name - Project name
 * @param {object} engine - Engine object with launchModes
 * @param {string|null} continuityMode - Continuity choice to carry into launch
 * @param {object|null} project - Project whose configured default seeds the pick
 */
function openLaunchModeModal(name, engine, continuityMode = null, project = null) {
  pendingContinuityMode = continuityMode;
  launchModeTarget = name;
  selectedLaunchMode = preselectedLaunchMode(project, engine);

  document.getElementById('launchModeText').innerHTML =
    `Choose a launch mode for <strong>${esc(name)}</strong>:`;

  const list = document.getElementById('launchModeList');
  let html = '';
  for (const [key, mode] of tcHonoredLaunchModes(engine)) {
    const checked = key === selectedLaunchMode ? 'checked' : '';
    const warning = mode.warning ? `<span class="launch-mode-warning">${esc(mode.warning)}</span>` : '';
    // Not `warning`: that one also asks for a confirmation wherever the picker is hidden (#4344).
    const notice = mode.sandboxBlocksLoopback === true && mode.sandboxNotice
      ? `<span class="launch-mode-notice">Note: ${esc(mode.sandboxNotice)}</span>` : '';
    html += `
      <label class="launch-mode-option">
        <input type="radio" name="launchMode" value="${esc(key)}" ${checked}
               onchange="selectedLaunchMode=${jsArg(key)}; updateLaunchModeWarning()">
        <div class="launch-mode-info">
          <span class="launch-mode-label">${esc(mode.label)}</span>
          <span class="launch-mode-desc">${esc(mode.description || '')}</span>
          ${warning}
          ${notice}
        </div>
      </label>`;
  }
  list.innerHTML = html;
  updateLaunchModeWarning();
  // (#2188) A one-launch model/effort override, the same shape as the
  // launch-mode picker itself: seeded from the project's STORED selection
  // (so leaving it untouched launches exactly as settings already says),
  // explicitly overridable for just this one launch, and never written
  // back to project config — `confirmLaunchMode` below sends whatever this
  // renders as this request's own `model`/`effort`, independent of
  // whatever Settings holds. `typeof`-guarded, the same pattern
  // `renderProjects`' own `openPeekProject` check uses and for the
  // identical reason: an isolated-lift test harness evaluates this
  // function's declaration text alone, with no `public/ui.js` (where
  // `renderModelEffortPicker` lives) loaded into its sandbox.
  if (typeof renderModelEffortPicker === 'function') {
    // The last project's lists stay in the page until this engine's have
    // loaded, and Launch would send a model of theirs (#4302).
    document.getElementById('launchModelEffortContainer').innerHTML = '';
    renderModelEffortPicker(engine ? engine.id : '', project ? (project.model || null) : null,
      project ? (project.effort || null) : null,
      { containerId: 'launchModelEffortContainer', effortContainerId: 'launchEffortContainer', modelSelectId: 'launchModel', effortSelectId: 'launchEffort' });
  }
  document.getElementById('launchModeModal').classList.add('open');
}

/**
 * Update the warning display based on selected launch mode.
 */
function updateLaunchModeWarning() {
  // Warning is shown inline per-option, no separate warning needed
  document.getElementById('launchModeWarning').classList.add('hidden');
}

/**
 * Close the launch mode modal.
 */
function closeLaunchModeModal() {
  document.getElementById('launchModeModal').classList.remove('open');
  launchModeTarget = null;
  selectedLaunchMode = null;
}

/**
 * Confirm launch mode selection and launch.
 */
async function confirmLaunchMode() {
  if (!launchModeTarget) return;
  const name = launchModeTarget;
  const mode = selectedLaunchMode;
  // (#2188) Read the picker's current value BEFORE closing the modal —
  // `closeLaunchModeModal` only hides it (removes the `open` class) and
  // resets `launchModeTarget`/`selectedLaunchMode`, never the markup, but
  // reading first keeps this correct even if a future change starts
  // clearing it. Absent (no `#launchModel`/`#launchEffort` at all) means
  // this engine offers neither axis — `undefined`, so `doLaunchProject`
  // omits the key rather than sending a meaningless override.
  const modelEl = document.getElementById('launchModel');
  const effortEl = document.getElementById('launchEffort');
  const modelOverride = modelEl ? (modelEl.value || null) : undefined;
  const effortOverride = effortEl ? (effortEl.value || null) : undefined;
  closeLaunchModeModal();
  await doLaunchProject(name, mode, pendingContinuityMode, undefined, modelOverride, effortOverride);
}

function wrapProject(name) {
  openWrapModal(name);
}

// ── Wrap Modal ──

let wrapTarget = null;

/**
 * True while a wrap `POST` is in flight, so a second confirm can't fire a
 * concurrent wrap and no close path can dismiss the modal mid-wrap. Reset in
 * `confirmWrap`'s `finally`. Mirrors the session-page fix (#519 / UI-3B8N).
 */
let wrapInFlight = false;

/**
 * What a wrap asked for from the v6 view brings with it (#3847, #4182), or
 * null for one from a Classic card. With it the dialog closes as soon as the
 * run has started, so one lane's wrap does not cover the whole fleet until it
 * is done.
 * @typedef {object} WrapHooks
 * @property {(runId: string) => void} onStarted
 * @property {(failure: string|null) => void} [onSettled] - Without it nobody waits for the run here.
 * @property {() => void} [onUnanswered] - No answer to the start came in time.
 * @property {(signal: AbortSignal) => Promise<{ok: boolean, message?: string}>} [check]
 *   Asked right before the wrap is sent; nothing is sent unless it says ok.
 * @property {boolean} [auto] - Sent as `options.auto`, the one-click mode (#3282).
 * @property {boolean} [relaunch] - The lane is started again afterwards, so this wrap always ends its session.
 */

/** @type {WrapHooks|null} */
let wrapHooks = null;

/**
 * Open the Wrap confirmation.
 * @param {string} name - Project name.
 * @param {WrapHooks} [hooks] - From the v6 view (#3847).
 */
function openWrapModal(name, hooks) {
  // A wrap still being started holds the dialog; it must not change lanes under it.
  if (wrapInFlight) return;
  wrapTarget = name;
  wrapHooks = hooks || null;
  const relaunch = Boolean(hooks && hooks.relaunch);
  document.getElementById('wrapText').innerHTML =
    `Wrap the session for <strong>${esc(name)}</strong>? This runs every wrap step, then ${relaunch
      ? 'ends the session and starts a new one. Keep this page open until then.'
      : 'ends the session unless you keep it running.'}`;
  resetConfirmButtons('wrap', relaunch ? 'Wrap & Relaunch' : 'Wrap');
  document.getElementById('wrapKeepRunningGroup').classList.toggle('hidden', relaunch);
  document.getElementById('wrapError').classList.add('hidden');
  document.getElementById('wrapPassword').value = '';
  showWrapStranded(null);
  // #1558 — reset on every open, so an earlier tick can't keep a later wrap's
  // session open. #1708: reset to the project's setting, which is what a wrap
  // started anywhere else inherits.
  const wrapProject = (state.projects || []).find((p) => p.name === name);
  const keepEl = document.getElementById('wrapKeepRunning');
  keepEl.checked = Boolean(wrapProject && wrapProject.wrapKeepSessionRunning === true);
  // The box cannot show a setting that was not read (#4300).
  keepEl._tcUnread = Boolean(wrapProject && wrapProject.settingsUnread);
  const pwGroup = document.getElementById('wrapPasswordGroup');
  if (state.config && state.config.deleteProtected) {
    pwGroup.classList.remove('hidden');
  } else {
    pwGroup.classList.add('hidden');
  }
  document.getElementById('wrapModal').classList.add('open');
  if (wrapHooks) focusConfirmDialog(document.getElementById('wrapModal'));
}

/**
 * Stranded wraps the server listed when it refused this wrap (#1540), or null.
 * While set, Wrap stays disabled until the operator ticks "Wrap anyway", and
 * the wrap is sent with these items as `options.proceedPastStranded`.
 * @type {object[]|null}
 */
let wrapStrandedItems = null;

/**
 * Show (or, with null, hide and reset) the stranded-wraps block in the wrap
 * modal. A new list always starts unticked: the operator confirms what is on
 * screen, not what was there before.
 * @param {object[]|null} items - Items from a `STRANDED_WRAPS` refusal
 */
function showWrapStranded(items) {
  const block = document.getElementById('wrapStranded');
  const confirm = document.getElementById('wrapStrandedConfirm');
  confirm.checked = false;
  if (!Array.isArray(items) || items.length === 0) {
    wrapStrandedItems = null;
    block.classList.add('hidden');
    document.getElementById('wrapStrandedList').innerHTML = '';
  } else {
    wrapStrandedItems = items;
    document.getElementById('wrapStrandedText').textContent = tcStrandedWrapNotice(items.length);
    document.getElementById('wrapStrandedList').innerHTML = tcStrandedItemsMarkup(items);
    block.classList.remove('hidden');
  }
  syncWrapConfirmButton();
}

/**
 * Focus what a wrap refused over stranded wraps needs next (#4241): the tick
 * that confirms them, or, for one the v6 view asked for, the password first,
 * because that is emptied on every refusal (#4182).
 * @param {boolean} emptyPassword
 * @returns {void}
 */
function focusStrandedChoice(emptyPassword) {
  const password = document.getElementById('wrapPassword');
  if (emptyPassword) password.value = '';
  const asked = !document.getElementById('wrapPasswordGroup').classList.contains('hidden');
  (emptyPassword && asked ? password : document.getElementById('wrapStrandedConfirm')).focus();
}

/**
 * Enable Wrap only when nothing is waiting on the operator: no wrap in flight,
 * and any listed stranded wraps confirmed.
 */
function syncWrapConfirmButton() {
  const confirmBtn = document.getElementById('wrapConfirmBtn');
  const needsConfirm = Array.isArray(wrapStrandedItems) && !document.getElementById('wrapStrandedConfirm').checked;
  confirmBtn.disabled = wrapInFlight || needsConfirm;
}

/**
 * Close the wrap modal. Blocked while a wrap is in flight unless forced:
 * the Cancel handler passes the click Event (not `true`) and the backdrop
 * handler passes nothing, so a strict `force !== true` check stops both from
 * dismissing the modal mid-wrap; `confirmWrap` passes `force:true` on success.
 * @param {boolean} [force] `true` to close past the in-flight guard.
 */
function closeWrapModal(force) {
  if (wrapInFlight && force !== true) return;
  document.getElementById('wrapModal').classList.remove('open');
  document.getElementById('wrapPassword').value = '';
  if (wrapHooks) returnConfirmFocus(document.getElementById('wrapModal'));
  wrapTarget = null;
  wrapHooks = null;
}

/**
 * Start a wrap the v6 view asked for (#4182): once its lane has been checked,
 * and with the operator's proof the view's own requests carry.
 * @param {string} name - Project name.
 * @param {object} body
 * @param {WrapHooks} hooks
 * @param {AbortSignal} signal
 * @returns {Promise<{data: object|null, refusal: string|null}>} `data` is the server's answer.
 */
async function startCheckedWrap(name, body, hooks, signal) {
  const headers = await tcOperatorProofHeaders(api);
  const checked = hooks.check ? await hooks.check(signal) : { ok: true };
  if (!checked.ok) return { data: null, refusal: checked.message || 'The lane could not be checked. Nothing was sent.' };
  const data = await api(`/api/sessions/${encodeURIComponent(name)}/wrap`, { method: 'POST', headers, body: JSON.stringify(body), signal });
  return { data, refusal: null };
}

/**
 * Confirm and execute a wrap for the targeted project (dashboard trigger).
 * Single-flight: the first click sets an in-flight flag, disables both
 * buttons, and flips the confirm label to "Wrapping…", so a second click
 * (or Cancel / backdrop) is a no-op until the request resolves — preventing
 * a double-click from firing two concurrent wraps. All state is restored in
 * `finally` so a failed or hung wrap re-enables cleanly. No timers — the
 * state tracks the request lifecycle (no timer-driven UI lifecycle), except
 * that a wrap the v6 view asked for stops waiting for a start that is never
 * answered (#4182), and says that nothing is known.
 */
async function confirmWrap() {
  if (!wrapTarget) return;
  // Re-entrancy guard: ignore a second confirm while the first wrap POST is
  // still in flight, so a double-click can't fire two concurrent wraps.
  if (wrapInFlight) return;

  if (Array.isArray(wrapStrandedItems) && !document.getElementById('wrapStrandedConfirm').checked) return;

  const pw = document.getElementById('wrapPassword').value;
  const body = {};
  if (pw) body.password = pw;
  // Built by hand: the dashboard doesn't load the drawer's shared collector.
  // Each choice is sent only when made, as the collector sends it.
  const options = {};
  if (Array.isArray(wrapStrandedItems)) {
    options.proceedPastStranded = tcStrandedKeys(wrapStrandedItems);
  }
  // #1558 / #1708 — the dialog's answer, sent either way: the operator saw the
  // box, pre-ticked from the project setting, so an untick is a choice too.
  // A wrap that is followed by a relaunch (#4182) always ends its session. A box
  // that could not show the setting and is still unticked is no choice (#4300):
  // the server then uses the project's own setting.
  const keepEl = document.getElementById('wrapKeepRunning');
  if (wrapHooks && wrapHooks.relaunch) options.keepSessionRunning = false;
  else if (keepEl.checked || !keepEl._tcUnread) options.keepSessionRunning = keepEl.checked;
  if (wrapHooks && wrapHooks.auto) options.auto = true;
  if (Object.keys(options).length > 0) body.options = options;

  const confirmBtn = document.getElementById('wrapConfirmBtn');
  const cancelBtn = document.getElementById('wrapCancelBtn');
  const priorLabel = confirmBtn.textContent;
  wrapInFlight = true;
  confirmBtn.disabled = true;
  cancelBtn.disabled = true;
  confirmBtn.textContent = 'Wrapping…';
  document.getElementById('wrapError').classList.add('hidden');
  holdConfirmFocus(document.getElementById('wrapModal'));
  // Said last, in `finally`: until then the buttons are off and cannot take the focus.
  let refusal = null;
  let unanswered = false;
  let strandedAgain = false;

  try {
    const target = wrapTarget;
    const hooks = wrapHooks;
    const answer = hooks
      ? await answerInTime((signal) => startCheckedWrap(target, body, hooks, signal))
      : { data: await apiMutate(`/api/sessions/${encodeURIComponent(target)}/wrap`, 'POST', body), refusal: null };
    if (answer === NO_ANSWER) {
      unanswered = true;
      return;
    }
    if (answer.refusal) {
      refusal = answer.refusal;
      return;
    }
    const data = answer.data;
    if (!data) {
      // #1540: stranded wraps hold the wrap until the operator confirms. The
      // list replaces any earlier one, and Wrap waits for the new tick.
      if (api.lastErrorCode === 'STRANDED_WRAPS' && api.lastBody && Array.isArray(api.lastBody.items)) {
        showWrapStranded(api.lastBody.items);
        strandedAgain = true;
        return;
      }
      // Failure — surface the server's reason inline and let `finally`
      // re-enable so the operator can fix and retry without reopening.
      refusal = api.lastError || 'Wrap failed.';
      return;
    }
    if (hooks) {
      if (hooks.onSettled) {
        let stop = null;
        awaitDashboardWrapFailure(target, data.runId, (s) => { stop = s; }).then((failure) => hooks.onSettled(failure, stop));
      }
      closeWrapModal(true);
      hooks.onStarted(data.runId);
      return;
    }
    // The POST answers 202 as soon as the run starts. The modal stays on
    // "Wrapping…" until the run settles, as it did while the POST waited, so a
    // wrap that failed outright still shows its reason here.
    const failure = typeof data.runId === 'string' ? await awaitDashboardWrapFailure(target, data.runId) : null;
    if (failure) {
      refusal = failure;
      await loadProjects();
      return;
    }
    closeWrapModal(true); // force-close past the in-flight guard on success
    await loadProjects();
  } finally {
    wrapInFlight = false;
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    confirmBtn.textContent = priorLabel;
    // A refused wrap re-enables Wrap, except while listed stranded wraps
    // still wait for the operator's confirmation.
    syncWrapConfirmButton();
    if (refusal) showStopRefusal('wrap', refusal);
    if (strandedAgain) focusStrandedChoice(Boolean(wrapHooks));
    if (unanswered) {
      const hooks = wrapHooks;
      showNoAnswer('wrap', `No answer came. The wrap may or may not have started.${hooks.relaunch ? ' The lane will not be started again.' : ''} Check the lane before you try again.`);
      if (hooks.onUnanswered) hooks.onUnanswered();
    }
  }
}

/**
 * How often the dashboard asks a started wrap for its outcome.
 * @type {number}
 */
const DASHBOARD_WRAP_POLL_MS = 4000;

/**
 * Wait for a wrap started from the dashboard to settle, and say what the
 * modal should show. The dashboard has no wrap drawer, so a blocked run is not
 * an error here: the session page holds its report. What the modal names is a
 * run that failed without a report (the pipeline threw), or one that stopped
 * reporting or vanished, because those used to arrive as the POST's error.
 *
 * A failed poll is a connection blip, not an answer — the run outlives it.
 *
 * @param {string} name - Project name
 * @param {string} runId - The run the POST started
 * @param {(stop: {runId: string, step: string|null, failed: boolean}) => void} [noteStop] - Told
 *   when the run stopped and waits for an answer (#4312), which null alone does not say.
 * @returns {Promise<string|null>} A reason to show, or null to close the modal
 */
async function awaitDashboardWrapFailure(name, runId, noteStop) {
  const url = `/api/sessions/${encodeURIComponent(name)}/wrap/status`;
  for (;;) {
    let status = null;
    try {
      const res = await tcFetch(url);
      status = res.ok ? await res.json() : null;
    } catch { // a poll that could not run is no answer yet
      status = null;
    }
    if (status && status.runId === runId && status.running !== true) {
      const result = status.result;
      if (noteStop && status.wrapBlocked) noteStop(status.wrapBlocked);
      if (result && result.pipelineResult) return null;
      if (result) return result.error || 'Wrap failed.';
      if (status.stale === true) {
        return 'This wrap stopped reporting progress. Whether it is still running, or committed anything, is unknown — check the server log before wrapping again.';
      }
      return 'The wrap did not survive a server restart. Nothing was committed; it is safe to wrap again.';
    }
    // The run was registered before the 202 was sent, so a status naming another
    // run — or none — means the server no longer holds it.
    if (status && status.runId !== runId) {
      return 'The wrap did not survive a server restart. Nothing was committed; it is safe to wrap again.';
    }
    await new Promise((resolve) => setTimeout(resolve, DASHBOARD_WRAP_POLL_MS));
  }
}

// ── Theme ──

/**
 * Apply the current theme to the document.
 * Sets data-theme attribute on <html> for CSS variable overrides.
 */
function applyTheme() {
  const theme = (state.config && state.config.theme) || 'dark';
  if (theme === 'dark') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }
}

// ── Utilities ──

/**
 * Tell the screen-share mask (`public/help-ui.js`) that a script has filled
 * fields: setting `.value` changes no attribute and sends no event (#3486).
 * @param {HTMLElement|null} el - The field, or what holds the fields
 * @returns {void}
 */
function announceFilled(el) {
  if (el) el.dispatchEvent(new CustomEvent('tc:filled'));
}

/**
 * Escape HTML special characters to prevent XSS, rendering the value as text.
 *
 * Accepts every value with a text form — strings, numbers, booleans, bigints —
 * because the panels build markup straight from API rows, where ids, counts
 * and revisions arrive as JSON numbers.
 *
 * `null` and `undefined` give '': callers pass fields that are legitimately
 * absent and want the empty cell. So does anything else with no useful text
 * form, rather than putting '[object Object]' in front of the operator.
 *
 * `'` is escaped alongside `"` because call sites interpolate the result into
 * single-quoted JS strings inside double-quoted attributes.
 *
 * `api-helper.js` renders shared markup with whichever escaper its host page
 * supplies, so this has to agree with `tcEscapeHtml` there on every value a
 * caller passes. The two still diverge on objects and arrays, which no call
 * site passes; converging them is #1605.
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
 * the string early (a project named O'Brien kills the handler). `JSON.stringify`
 * produces a correct JS literal for any string, number, array or plain object,
 * and `esc` then makes that literal attribute-safe; the parser undoes `esc`,
 * leaving exactly the literal. `undefined` becomes `null` so the call still
 * parses.
 * @param {*} value - The argument the handler should receive
 * @returns {string} Attribute-safe JS literal
 */
function jsArg(value) {
  return esc(value === undefined ? 'null' : JSON.stringify(value));
}

// ── Initialization ──

/**
 * Canonical form for project-name identity comparisons (#221). TC
 * preserves the operator's chosen capitalization for display
 * everywhere; the canonical form is only ever used for set membership
 * and equality checks. Lowercase is chosen because case-insensitive
 * filesystems (macOS HFS+, Windows) collapse to it, and programmatic
 * PortHub registrations conventionally slug-style lowercase.
 *
 * Defensive against non-string input — coerces to '' so map/filter
 * pipelines don't throw on a malformed lease record.
 *
 * @param {string} name
 * @returns {string}
 */
function _canonicalProjectName(name) {
  return String(name == null ? '' : name).toLowerCase();
}

/**
 * Check if any port leases reference projects not registered in TangleClaw.
 * If found, render an import notification banner with details.
 */
function checkPortImports() {
  if (!state.ports.length || !state.projects.length) return;

  // Identity is case-insensitive (#221) — TC's storage layer preserves
  // the operator's chosen capitalization for display, but two names
  // that differ only in case refer to the SAME project. Normalize both
  // sides before comparison so a lease registered as "web-api" against
  // a TC project named "Web-API" doesn't falsely advertise an import.
  const registeredNames = new Set(state.projects.map(p => _canonicalProjectName(p.name)));
  const ignored = new Set([...getIgnoredLeaseProjects()].map(_canonicalProjectName));

  // OpenClaw direct-connect tunnels register under oc-direct-<connId> — not orphan projects
  const ocConnIds = new Set((state.openclawConnections || []).map(c => `oc-direct-${c.id}`));

  // Group ports by unregistered project name. Bucket by the lease's
  // ORIGINAL casing so the banner shows what's actually on the wire,
  // not a normalized form.
  const unregistered = {};
  for (const lease of state.ports) {
    // A lease recorded as not belonging to a TangleClaw project is not an
    // import candidate, however unregistered its owner name is (#1381).
    if (lease.ownerKind === 'external') continue;
    const key = _canonicalProjectName(lease.project);
    if (!registeredNames.has(key) && !ignored.has(key) && !ocConnIds.has(lease.project)) {
      if (!unregistered[lease.project]) unregistered[lease.project] = [];
      unregistered[lease.project].push(lease);
    }
  }

  const importable = Object.entries(unregistered).map(([name, leases]) => ({
    name,
    ports: leases.map(l => ({ port: l.port, service: l.service })),
    // Conflict detection also runs case-insensitively — a registered
    // project Foo holding port 3200 conflicts with a lease foo:3200.
    conflicts: leases.filter(l =>
      state.ports.some(p => p.port === l.port && registeredNames.has(_canonicalProjectName(p.project)))
    ).map(l => l.port)
  }));

  if (importable.length > 0) {
    renderImportBanner(importable);
  }
}

/**
 * Get the set of lease project names permanently ignored by the operator.
 * Server-side (#1382): localStorage was per-browser, so the ignore banner
 * kept reappearing on every other device reaching this server. Reads
 * `state.config`, already loaded by `init()` before anything that calls
 * this runs, so no fetch of its own is needed here.
 * @returns {Set<string>}
 */
function getIgnoredLeaseProjects() {
  const list = (state.config && state.config.ignoredLeaseProjects) || [];
  return new Set(list);
}

/**
 * Add a lease project name to the permanent ignore list, persisted
 * server-side (#1382) so it syncs across every device reaching this
 * server instead of being stuck in one browser's localStorage.
 * @param {string} name - Project name to ignore
 */
async function ignoreLeaseProject(name) {
  const ignored = getIgnoredLeaseProjects();
  ignored.add(name);
  const list = [...ignored];
  // Update local state immediately so the re-check below sees the
  // operator's choice right away, without waiting on the round trip.
  if (state.config) state.config.ignoredLeaseProjects = list;
  // Remove banner and re-check
  const el = document.getElementById('importBanner');
  if (el) el.remove();
  checkPortImports();
  const result = await apiMutate('/api/config', 'PATCH', { ignoredLeaseProjects: list });
  if (!result) {
    showToast(`Could not save the ignore list to the server (${api.lastError || 'unknown error'}) — it will revert on reload`, 'warn', 6000);
  }
}

/**
 * Resolve once every classic `<script>` on the page has executed: at once if
 * the document is already parsed, else on `DOMContentLoaded`, which fires
 * only after all non-async, non-defer scripts have run (#3029).
 * @param {Document} doc
 * @returns {Promise<void>}
 */
function whenPageScriptsLoaded(doc) {
  if (!doc || doc.readyState !== 'loading') return Promise.resolve();
  return new Promise((resolve) => doc.addEventListener('DOMContentLoaded', () => resolve(), { once: true }));
}

/**
 * Wrap ui.js's `renderCard` so every card render injects the held-wake badge
 * before `card-row-actions` (#2578). Idempotent; a missing `renderCard` is
 * warned about and skipped rather than thrown, so a load-order fault can
 * never again abort the rest of `init()` (#3029).
 * @returns {boolean} Whether `renderCard` is now wrapped.
 */
function wrapRenderCardWithHeldWakeBadge() {
  const original = window.renderCard;
  if (typeof original !== 'function') {
    console.warn('renderCard is not defined yet; held-wake badges will not render on cards');
    return false;
  }
  if (original.__heldWakeWrapped) return true;
  const wrapped = function(project) {
    const html = original(project);
    const badge = renderHeldWakeBadge(project);
    if (!badge) return html;
    return html.replace('<span class="card-row-actions">', badge + '<span class="card-row-actions">');
  };
  wrapped.__heldWakeWrapped = true;
  window.renderCard = wrapped;
  return true;
}

async function init() {
  // Keep the Master pane's prompt above the soft keyboard (#1570): the shared
  // listener publishes the visible area while the keyboard is up.
  window.tcWireVisualViewport(window, document);

  // Restore persisted preferences
  try {
    const saved = localStorage.getItem('tc_showUnregistered');
    if (saved !== null) state.showUnregistered = JSON.parse(saved);
  } catch (e) { /* ignore */ }
  // #2122: tag and engine filter selections survive a reload. Restored here,
  // before the first loadProjects() -> collectTags()/collectEngines() pass,
  // which drop whichever one no longer matches a live project.
  try {
    const savedTag = localStorage.getItem('tc_filterActiveTag');
    if (savedTag !== null) state.activeTag = JSON.parse(savedTag);
  } catch (e) { /* ignore */ }
  try {
    const savedEngine = localStorage.getItem('tc_filterActiveEngine');
    if (savedEngine) state.activeEngine = savedEngine;
  } catch (e) { /* ignore */ }

  await Promise.all([loadVersion(), loadConfig(), loadEngines()]);
  applyTheme();

  // #3029: ui.js (which defines renderCard) loads AFTER this file. The await
  // above does not guarantee the parser has reached it — on a fast loopback
  // or a service-worker cache hit the fetches can resolve first, and reading
  // renderCard then threw, aborting the rest of init(). Wait until every
  // classic script has run, then wrap renderCard to inject the held-wake
  // badge (#2578), without touching public/ui.js.
  await whenPageScriptsLoaded(document);
  wrapRenderCardWithHeldWakeBadge();

  // Check for first-run setup wizard
  if (typeof checkSetupWizard === 'function' && checkSetupWizard()) {
    // Wizard is showing — don't load projects or start polling yet.
    // Wizard dismissal will trigger loadProjects().
    return;
  }

  wireOrphanHooksBanner();
  wireStaleServerBanner();
  wireBehindOriginPullBtn();
  wireVersionCheck();
  await loadProjects();
  consumeLaunchQueryParam();
  consumeFleetSettingsQueryParam();
  // Opening the dashboard is a real measurement, not a cache read. A release
  // published since the server's last periodic check was previously invisible
  // until that timer next fired — a whole interval of a page that had been
  // asked, and answered from memory. Throttled server-side, so a reload loop
  // costs one check per window rather than one per load.
  await Promise.all([loadStats(), loadPorts(), loadGlobalRules(), loadStartupPrompt(), loadModelStatus(), loadGroups(), loadOpenclawConnections(),
    // #2393: whether a launch-isolation override is on. Read once here and
    // again after each override change in this tab; it never rejects.
    refreshIsolationOverrideBanner(),
    // `.catch` rather than bare: a rejection inside Promise.all would abandon
    // the rest of init — checkPortImports, maybeShowFilter,
    // updateUnregisteredToggle and startPolling all sit after this await, so a
    // failed update check must not be able to leave the dashboard unpolled.
    loadUpdateStatus({ refresh: true }).catch((err) => {
      console.error('update check on load failed:', err);
      return null;
    }),
    loadSystemHealth(),
    loadFleetWorkload(),
    loadServerInfo()]);
  checkPortImports();
  maybeShowFilter();
  updateUnregisteredToggle();
  startPolling();
}

/**
 * Start all landing page polling loops using setTimeout chains.
 * Prevents callback burst storms when browser tabs are backgrounded
 * and then refocused (setInterval queues callbacks during throttling).
 */
function startPolling() {
  function loop(fn, ms) {
    function tick() {
      setTimeout(async () => {
        await fn();
        tick();
      }, ms);
    }
    tick();
  }
  loop(loadStats, 30000);
  loop(() => loadPorts({ poll: true }), 30000);
  loop(() => loadProjects({ poll: true }), 10000);
  loop(loadModelStatus, 120000);
  loop(loadGroups, 30000);
  loop(loadOpenclawConnections, 30000);
  // Stale-server detection (#199) — polls so the banner surfaces mid-session
  // when the operator merges/pulls while a tab is open. Slower cadence than
  // the others because it shells out to git on the server every tick.
  loop(() => loadServerInfo({ poll: true }), 60000);
  // System health (#345) — same cadence as server-info: the ttyd reading
  // shells out on the server and the Full Disk Access probe reads a directory
  // in the scanner child, so a faster poll buys nothing.
  loop(loadSystemHealth, 60000);
  // Fleet workload (#3844): a report expires after 30 minutes at the earliest,
  // and the monitor that nudges an expired one checks every 30 s.
  loop(() => loadFleetWorkload(), 30000);
  // The pill was previously decided once, at page load, and could never
  // change its mind. It now re-asks, because two of its answers are provisional
  // by construction: a restart resets the server's in-memory check to "not
  // checked yet", and a failed request is not an answer at all. Both are
  // deliberately left showing rather than hidden, so without a retry a pill for
  // an update already installed would stay up for the life of the page.
  //
  // Deliberately still a plain cache read here, where the session page's
  // equivalent poll re-measures (#954). The two pages differ because the way an
  // operator ARRIVES at them differs, not because one of them is wrong: this
  // page re-measures on load and on the visibility handler below, and nobody
  // reads a dashboard without having just opened or refocused it — so the
  // event-driven path has already asked. An operator sits INSIDE a session for
  // hours with the tab already focused, firing neither event, which is why that
  // page had to move its freshness onto the poll itself.
  //
  // The cost of re-measuring is bounded server-side either way — `refreshIfStale`
  // throttles and single-flights, so it is one `git ls-remote` per floor per
  // SERVER, not per tab. What it is not is free: at a poll cadence equal to that
  // floor the steady state sits at roughly one measurement per five minutes for
  // as long as a page is open. Worth paying where it buys freshness nothing else
  // provides; not worth paying here, where it duplicates the focus path.
  loop(loadUpdateStatus, 300000);

  // Returning to the tab is the moment an operator is about to trust what the
  // page says, and it is exactly when a page left open for hours is most likely
  // to be stale. Mirrors the service worker's own visibility-driven update poll
  // (see sw-register.js). The server's staleness floor makes rapid tab
  // switching harmless.
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    // Both halves, deliberately. A browser suspends timers in a backgrounded
    // tab, so the 60s poll stops and the header keeps naming whatever version
    // was running when the tab was last awake — observed 2026-07-29, a tab
    // showing 4.36.0 against a server running 4.37.0. Refreshing the update
    // answer without the running version would leave the header contradicting
    // the pill beside it, since "is there an update?" is answered relative to
    // the version actually loaded.
    try {
      // Sequenced, not concurrent. When loadServerInfo sees a restart it
      // re-asks for update status itself — a plain cached GET — so firing both
      // at once lets that stale read land after the fresh measurement and
      // repaint the older answer. Awaiting means the refresh is the last word.
      await loadServerInfo();
      await loadUpdateStatus({ refresh: true });
    } catch (err) { // prawduct:allow prawduct/broad-except -- an async event listener's rejection is unhandled and invisible; logged instead
      // The manual path already reports its own failures in the UI. This one is
      // background work the operator did not ask for, so it stays quiet on
      // screen and loud in the console.
      console.error('refresh on tab focus failed:', err);
    }
  });
}

// Service worker registration + update propagation lives in /sw-register.js
// (loaded before this script in index.html). It was extracted from an inline
// block here so the iOS update-propagation logic (#380) is unit-testable;
// it self-registers on load.

init();
