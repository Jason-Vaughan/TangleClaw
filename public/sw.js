/* ── TangleClaw v3 — Service Worker ── */
/* Cache-first for static assets, network-first for API + HTML +       */
/* cache-bust-critical scripts (#246).                                  */

// Bump this on every TC release to force every active SW to install a
// fresh cache + the `activate` handler to evict the old one. #246
// surfaced what happens when a cache-bust-critical script
// (openclaw-cache.js) gets stuck behind the cache-first fetch handler:
// new releases of the file can't reach operators with an active SW,
// even after they hit Cmd+Shift+R. The network-first carve-out below
// is the structural fix; this bump is the one-time unblock for
// existing installs.
const CACHE_NAME = 'tangleclaw-v3-91';
const STATIC_ASSETS = [
  '/',
  '/style.css',
  // shared-controls.css carries the base look for every control the session
  // banner and the Master control bar SHARE (#768). A page that renders the bar
  // without it shows unstyled controls, not a cosmetic skew — so it is precached
  // here and network-first below, never surfaced by a CACHE_NAME bump (#710).
  '/shared-controls.css',
  '/landing.js',
  '/ui.js',
  // history-drawer.js is the dashboard-shell sibling of ui.js (CC-5): ui.js card
  // buttons call into it (openHistory), so the two must not skew. Precached here
  // for offline coherence of '/', and network-first below because ui.js is —
  // dual-listed for the same reason landing.js and sw-register.js are.
  '/history-drawer.js',
  // sw-register.js owns SW registration + update propagation (#380). Like
  // landing.js it is dual-listed (precached here for offline coherence of
  // '/', network-first below because it is cache-bust-critical).
  '/sw-register.js',
  // health-panel.js (#345) is dual-listed like update-beacon.js: precached for
  // offline coherence of '/', network-first below so it stays lockstep with the
  // landing.js that calls it. landing.js guards the call, so a worker that has
  // not yet learned this file degrades to "no panel", never a ReferenceError.
  '/health-panel.js',
  // fleet-workload-panel.js (#3844) is dual-listed the same way: landing.js
  // guards the call, so a worker that has not learned this file yet degrades to
  // a dashboard without the panel, never a ReferenceError.
  '/fleet-workload-panel.js',
  // operator-bridge-panel.js (#2031) is dual-listed the same way: ui.js guards
  // the mount, so a worker that has not learned this file yet degrades to a
  // settings page with no bridge section, never a ReferenceError.
  '/operator-bridge-panel.js',
  // fleet-recovery-panel.js (#2049) is dual-listed the same way: ui.js guards
  // the mount, so a worker that has not learned this file yet degrades to an
  // empty Recovery panel, never a ReferenceError.
  '/fleet-recovery-panel.js',
  // release-leases.js (#3831) is a plain <script src> on index.html beside
  // fleet-recovery-panel.js and dual-listed the same way: precached here for
  // offline coherence of '/', network-first below so an Operator never acts
  // on a stale copy of the lease panel.
  '/release-leases.js',
  // reconnect-policy.js is dual-listed for the same reason, with a sharper
  // failure mode: a network-first MISS while the network is down returns the
  // synthetic JSON 503, and a `<script src>` served a 503 leaves both pages
  // throwing `tcCreateReconnectPolicy is not defined` at parse time — rendering
  // nothing at all, which is strictly worse than the "Retrying… forever" this
  // module exists to fix. Precaching closes that window for fresh installs.
  // (It takes effect on the next worker install; existing workers are already
  // covered because the network-first branch caches what it fetches.)
  '/reconnect-policy.js',
  // next-markdown.js is dual-listed for the reconnect-policy.js reason above,
  // and the failure is the same shape: it is a plain `<script src>` on
  // index.html, so a network-first MISS while the network is down serves the
  // synthetic JSON 503, the script never defines renderNextMarkdown, and
  // ui.js throws while drawing the first project card — a blank dashboard
  // rather than a card without its next action.
  '/next-markdown.js',
  // help-ui.js (#3486) is dual-listed the same way: precached for offline
  // coherence of '/', network-first below because its anchors live in ui.js.
  '/help-ui.js',
  // session-relaunch.js (#1637) is a plain `<script src>` on session.html that
  // session.js calls into from the ended bar. Precached for the reason above —
  // an offline network-first miss would serve a 503 in its place — and
  // network-first below, in lockstep with session.js.
  '/session-relaunch.js',
  // session-history-ui.js, governed-wrap-ui.js and chunk-boundary-ui.js
  // (#2881/#2888) are mounted as plain `<script src>` tags
  // on index.html and session.html for the first time here. session-history-
  // ui.js is actually called (guarded) from history-drawer.js's
  // openHistorySession; the other two are not yet called by anything (their
  // own functions are "ready before anything calls it", same as this file's
  // other pre-emptive entries), but all three are dual-listed the same way
  // history-drawer.js/next-markdown.js are: precached here for offline
  // coherence of '/' and session.html, network-first below so neither page
  // serves a stale copy behind an active worker.
  '/session-history-ui.js',
  '/governed-wrap-ui.js',
  '/chunk-boundary-ui.js',
  // subagent-parallelization-ui.js (#1257) is a plain `<script src>` on
  // index.html, loaded before ui.js so its renderSubagentParallelizationToggle
  // is defined when openProjectSettings calls it. Dual-listed the same way as
  // the three above: precached here for offline coherence of '/',
  // network-first below so the Settings modal never draws against a stale
  // copy behind an active worker.
  '/subagent-parallelization-ui.js',
  // bridge-step-up.js and bridge-settings-ui.js (#2842, #2843) are now
  // mounted into the Global Settings modal (#2884) -- precached here for
  // offline coherence of '/' and session.html, network-first below (where
  // both already were, pre-emptively) so neither page ever serves a stale
  // copy of an authorization-approval or settings module.
  '/bridge-step-up.js',
  '/bridge-settings-ui.js',
  // view-access-panel.js (#3836) approves access from the Settings modal:
  // precached for offline coherence of '/', network-first below.
  '/view-access-panel.js',
  // remote-ca-assist.js (#400) is now mounted into the Setup Wizard
  // (#2886) -- precached here for offline coherence of '/', network-first
  // below (where it already was, pre-emptively).
  '/remote-ca-assist.js',
  // v6-shell.js (#2981) is a plain <script src> on index.html, loaded
  // before ui.js so its window.tcCreateV6Shell is defined when ui.js's
  // own bottom-of-file hook (guarded) calls it. Dual-listed the same way
  // as ui.js/next-markdown.js above: precached here for offline
  // coherence of '/', network-first below so the shell never mounts
  // against a stale copy behind an active worker.
  '/v6-shell.js',
  // v6-phone-shell.css / .js (#4032) are dual-listed the same way: the phone
  // shell is plain <link>/<script> tags on index.html after the shell, so a
  // worker that has not learned them yet degrades to the desktop layout on a
  // phone, never a broken page; network-first below so the car's real-phone
  // iterations arrive without a CACHE_NAME bump each.
  '/v6-phone-shell.css',
  '/v6-phone-shell.js',
  // password-field-guard.js (#3645) is a plain <script src> on index.html
  // and session.html that lifts a modal's password fields out of their
  // declared `disabled` while the modal is open. Dual-listed: precached here
  // for offline coherence of both pages, network-first below so neither
  // page runs a stale copy behind an active worker.
  '/password-field-guard.js',
  '/manifest.json'
];

// Files in this set get network-first treatment, same as API/navigation.
// Two categories accepted today:
//   1. Scripts whose ENTIRE PURPOSE is cache invalidation (#246). Serving
//      a stale copy from the SW cache is by definition wrong, since the
//      operator just shipped a new version precisely because the old one
//      had a cache-related bug.
//   2. Core UI assets where stale-serve has historically hidden feature
//      changes from operators (#271). The #267 verification pass surfaced
//      that the new findings panel didn't render until `Cmd+Shift+R`
//      because the SW served a stale `session.js`. This pattern recurs
//      every time a feature PR ships UI changes; the ~50ms latency tax
//      per asset is preferred over operators concluding "the feature is
//      broken" when in fact the new code never reached their browser.
// Keep this set small and audited — every entry pays the latency cost of
// a network fetch on every page load.
const NETWORK_FIRST_PATHS = new Set([
  '/openclaw-cache.js',
  // v6-interactive-choices.js (#3259): a brand-new file in this diff, not
  // yet wired into the live page (nothing loads or calls it yet — see its
  // own header) — scripts/cache-bump-guard.js's own doc notes a new file
  // is a deliberate over-report (nothing has a stale cache entry for it
  // yet), but the guard still gates on it mechanically. Carved out here,
  // at its own insertion point, rather than a CACHE_NAME bump, so several
  // sibling cars adding their own new public/v6-*.js files in the same
  // wave don't all collide on the same bumped line.
  '/v6-interactive-choices.js',
  // api-helper.js is the shared frontend base (api()/apiMutate()/copy helper)
  // loaded before every page script on both the dashboard and session pages.
  // A stale copy hides shared-helper changes from operators the same way #271
  // describes for session.js (#427: the clipboard fix lived here) — keep it
  // network-first so a plain reload always gets the current helper.
  '/shared-controls.css',
  '/api-helper.js',
  // medusa-loops-ui.js is api-helper.js's own sibling (#1083): both are
  // called at module top level by session.js/ui.js
  // (`window.tcCreateMedusaLoops`/`window.tcCreateMasterControlBar`), so a
  // stale cached copy against a fresh caller is the same version-skew class
  // wrap-drawer.js is kept network-first to avoid below — keep it in the
  // same lockstep.
  '/medusa-loops-ui.js',
  // secure-clipboard-ui.js (#1032) is the same shape: called at module top
  // level by session.js (`window.tcCreateSecureClipboardModal`), across
  // several review rounds so far — network-first avoids a CACHE_NAME bump
  // on every one of those, the same reasoning this file gives above for
  // medusa-loops-ui.js and below for remote-ca-assist.js.
  '/secure-clipboard-ui.js',
  '/session.js',
  // wrap-drawer.js is the pure-helper sibling of session.js: session.js
  // (network-first) calls its helpers directly, so a stale wrap-drawer.js
  // served from cache against a fresh session.js is a version skew that
  // throws on a missing helper (e.g. shouldStartEndedCountdown, #268). Keep
  // the two in lockstep by making both network-first.
  '/wrap-drawer.js',
  // The rest of that lockstep family. session.js subscribes to the wrap stream by
  // the names wrap-stream-events.js declares, and drives the drawer through
  // wrap-run-controller.js's reducer: a cached old copy of either against a fresh
  // session.js misses an event name or a phase, and the drawer silently stops
  // following the wrap.
  '/wrap-stream-events.js',
  '/wrap-run-controller.js',
  // Same lockstep family: session.js paints the ended bar's Restart Session
  // (#1637) from this module's eligibility decision and controller phases.
  '/session-relaunch.js',
  // openclaw-tunnel-state.js is the pure-helper sibling of openclaw-view.js,
  // the same lockstep pair as session.js/wrap-drawer.js above. The view calls
  // its helpers at module top level, so a cached old helper against a fresh
  // view throws at script eval and the page renders nothing at all. The
  // indicator's honesty also depends on the two agreeing about which states
  // exist: a stale view against fresh CSS paints green on an unverified
  // connection, which is the exact lie the pair was changed to remove.
  '/openclaw-view.js',
  '/openclaw-tunnel-state.js',
  // sprint-wave-ui.js (#3087, Ruling A775) is loaded by v6-shell.js
  // (network-first) on demand and called through window.TangleClawSprintWaveUi,
  // so a cached old copy against a fresh shell is the same version skew as the
  // lockstep pairs above: a builder the shell expects would be missing.
  '/sprint-wave-ui.js',
  // v6-lifecycle-stage-progress.js (#3277) is a not-yet-mounted, standalone
  // startup/wrap stage renderer still under active review — cache-first
  // would let the operator's browser hold a stale copy indefinitely.
  '/v6-lifecycle-stage-progress.js',
  '/session.css',
  // The dashboard shell's core UI assets (category 2). ui.js builds every
  // dashboard view + the settings modal, and style.css skins them — exactly the
  // "stale-serve hides feature changes" pattern #271 cites for session.js. They
  // were cache-first, so every UI tweak stayed invisible behind an active worker
  // until a CACHE_NAME bump (a Settings-modal layout change burned a whole
  // debugging round on this). Network-first keeps them lockstep-fresh with the
  // network-first index.html; both stay precached above for offline coherence.
  '/ui.js',
  '/style.css',
  // history-drawer.js is the third instance of the lockstep pair this file keeps
  // describing — session.js/wrap-drawer.js, ui.js/next-markdown.js, and now
  // ui.js/history-drawer.js. A network-first ui.js renders a card whose button
  // calls openHistory() in here, so a cached old drawer against a fresh ui.js is
  // the same version skew, and the drawer is where a feature change lands (CC-5
  // search, the #889 unreadable-uploads notice) that a stale copy hides.
  // Network-first rather than a CACHE_NAME bump: the bump evicts every operator's
  // whole cache to deliver one file, and behind a basic_auth gate that has cost
  // an operator their browser session before (#710).
  '/history-drawer.js',
  // next-markdown.js is the pure-helper sibling of ui.js, the same lockstep
  // case wrap-drawer.js has with session.js above: ui.js (network-first) calls
  // renderNextMarkdown directly at render time, so a stale copy served against
  // a fresh ui.js throws on a missing global and the project cards stop
  // rendering. Network-first rather than a CACHE_NAME bump — a bump tears down
  // and reinstalls the worker in every browser (#710).
  '/next-markdown.js',
  // help-ui.js -- see the matching comment in STATIC_ASSETS above.
  '/help-ui.js',
  // setup.js runs the first-run wizard, including the terminal screens that tell an
  // operator whether a login is in force. It was cache-first with no carve-out, so a
  // browser with an active worker kept serving whatever copy it fetched first and any
  // change to those screens stayed invisible — the same #271 stale-serve pattern
  // called out for session.js and ui.js above, on the one screen whose whole job is to
  // not be wrong about protection (#861). Network-first rather than a CACHE_NAME bump:
  // a bump tears down and reinstalls the worker for every browser, which behind the
  // basic_auth gate is what produced the repeating credential prompt in #710.
  '/setup.js',
  // v6-kaizen-reports-view.js (#3266) reuses parseSprintReportSettlement's
  // real result shape directly -- network-first avoids a CACHE_NAME bump
  // every time either side's logic moves.
  '/v6-kaizen-reports-view.js',
  '/landing.js',
  // sw-register.js is cache-bust-critical (category 1): its entire purpose is
  // service-worker lifecycle. Serving a stale copy would re-strand operators
  // on an old worker — exactly the #380 failure it exists to prevent — so it
  // must always come from the network when reachable.
  '/sw-register.js',
  // The update beacon (#931), on both pages. Category 2, and the sharpest case
  // of it: this is the surface that TELLS an operator a release exists and is
  // the only one that can apply it. A stale copy served behind an active worker
  // would hide update announcements — including announcements of the release
  // that fixes it — from the field installs that learn about releases no other
  // way. Network-first rather than a CACHE_NAME bump, which tears down and
  // reinstalls the worker for every browser and behind the basic_auth gate is
  // what produced the repeating credential prompt in #710.
  '/update-beacon.js',
  '/beacon.css',
  // health-panel.js draws the dashboard's system health panel (#345). Same
  // category as the beacon: the surface that tells an operator the machine
  // needs a hand must not be served stale behind an active worker. Network-first
  // rather than a CACHE_NAME bump (#710).
  '/health-panel.js',
  // fleet-workload-panel.js says which sessions are overdue (#3844). A stale
  // copy behind an active worker could misread an answer the server has since
  // changed. Network-first rather than a CACHE_NAME bump (#710).
  '/fleet-workload-panel.js',
  // operator-bridge-panel.js holds the controls that switch the Discord bridge
  // off (#2031). A stale copy behind an active worker is the wrong thing to be
  // holding when the operator needs the kill switch.
  '/operator-bridge-panel.js',
  // bridge-step-up.js and bridge-settings-ui.js (#2842, #2843) are now
  // mounted into the Global Settings modal (#2884) -- same reasoning as
  // every other bridge control surface here: a stale copy of an
  // authorization-approval or settings module behind an active worker is
  // the wrong thing to be holding. Also dual-listed in STATIC_ASSETS above,
  // now that a page actually calls them.
  '/bridge-step-up.js',
  '/bridge-settings-ui.js',
  '/view-access-panel.js',
  // fleet-recovery-panel.js sends an operator's clear of several launches
  // (#2049). A stale copy behind an active worker could word an outcome the
  // server has since changed, so it is fetched network-first.
  '/fleet-recovery-panel.js',
  '/release-leases.js',
  // reconnect-policy.js is a shared frontend base like api-helper.js: both page
  // scripts call `tcCreateReconnectPolicy` at load, so a stale copy served
  // against a fresh landing.js or session.js is not a cosmetic skew but a
  // ReferenceError that takes the whole page down. It also owns how long an
  // outage must last before the page stops calling it a blip — a rule that
  // must not be able to differ between two open tabs of the same install.
  // Network-first rather than a CACHE_NAME bump, which tears down and
  // reinstalls the worker for every browser and behind the basic_auth gate is
  // what produced the repeating credential prompt in #710.
  '/reconnect-policy.js',
  // remote-ca-assist.js (#400) is now mounted into the Setup Wizard (#2886).
  // Network-first rather than a CACHE_NAME bump: it never touches the shared
  // counter every other in-flight PR could also be bumping. Also dual-listed
  // in STATIC_ASSETS above, now that a page actually calls it.
  '/remote-ca-assist.js',
  // terminal-identity-ui.js and upload-pills-ui.js (#2862, Ruling A503-R1-A)
  // are not loaded by any page yet -- their <script> mounting is deferred to
  // Milestone #54 (#1573/#1577) -- so this is the same pre-emptive carve-out
  // as remote-ca-assist.js above, for the same reason: never touch the
  // shared CACHE_NAME counter every other in-flight PR could also be bumping.
  '/terminal-identity-ui.js',
  '/upload-pills-ui.js',
  // session-history-ui.js, governed-wrap-ui.js and chunk-boundary-ui.js --
  // see the matching comment in STATIC_ASSETS above. session-history-ui.js
  // is the sharper case of the three: history-drawer.js (already network-
  // first) calls its transcriptSourceBadge, guarded against the function
  // being undefined, but a worker that fetched this precache entry once and
  // never reaches the network again would otherwise keep serving a pre-
  // #2881 copy forever.
  '/session-history-ui.js',
  '/governed-wrap-ui.js',
  '/chunk-boundary-ui.js',
  // subagent-parallelization-ui.js -- see the matching comment in
  // STATIC_ASSETS above.
  '/subagent-parallelization-ui.js',
  // v6-shell.js -- see the matching comment in STATIC_ASSETS above.
  '/v6-shell.js',
  // v6.css is the Reports copilot sheet. v6-shell.js injects it with a
  // link tag, so a cache-first copy would keep the drawer on the previous
  // generation. Network-first, beside the shell, leaves CACHE_NAME alone.
  '/v6.css',
  // v6-phone-shell.css / .js (#4032) -- see the matching comment in
  // STATIC_ASSETS above: the phone shell iterates with Operator real-phone
  // testing, and a cache-first copy would cost a CACHE_NAME bump per round.
  '/v6-phone-shell.css',
  '/v6-phone-shell.js',
  // v6-ssot-charter-view.js (#3275) is a not-yet-mounted, standalone SSOT
  // index/reader module still under active review -- cache-first would
  // let the operator's browser hold a stale copy indefinitely.
  '/v6-ssot-charter-view.js',
  // TangleLens stage assets (#3430). New files; network-first satisfies
  // cache-bump-guard without a shared generation bump.
  '/tanglelens-stage.js',
  '/tanglelens-stage.css',
  // Presenter Q&A console (#3432). v6-shell.js injects it, so a cache-first
  // copy would keep the first generation. Network-first, no CACHE_NAME bump.
  '/tanglelens-presenter-qa.js',
  // password-field-guard.js (#3645) -- see the matching comment in
  // STATIC_ASSETS above.
  '/password-field-guard.js'
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// A real Response for a failed network-first fetch. `respondWith` THROWS
// "Returned response is null" if its promise resolves to `undefined` — which is
// exactly what `caches.match()` yields for an uncacheable POST (e.g. a session
// launch). Returning this 503 instead surfaces the real failure to the UI (#380:
// "Launch failed: FetchEvent.respondWith received an error: Returned response is
// null" was a slow tailnet launch timing out, masked as a null).
function _swErrorResponse(err) {
  return new Response(
    JSON.stringify({ error: 'network-unreachable', detail: String((err && err.message) || err || 'fetch failed') }),
    { status: 503, statusText: 'Service Unavailable', headers: { 'Content-Type': 'application/json' } }
  );
}

// A cache-served stand-in for a network-first request whose network leg FAILED.
// The marker header is the whole point (#709): without it, a dead server hands
// the page a healthy-looking 200 and the client counts it as CONNECTED —
// rendering stale data as live and never escalating to the unreachable state.
// `api-helper.js` treats the marker as "the server did not answer". Navigations
// keep the cached shell usable either way; this only makes the failure legible.
function _withCacheFallbackMarker(cached) {
  const headers = new Headers(cached.headers);
  headers.set('X-TC-Cache-Fallback', '1');
  return cached.body !== undefined
    ? new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers })
    : cached;
}

/**
 * Whether a response is a live stream rather than a document to keep.
 *
 * The service worker is registered at scope `/`, so it sits between the
 * session page's `EventSource` and the wrap progress route — an unexamined
 * consumer of the first streaming endpoint this app has ever had. Content
 * type rather than a path pattern: the property that makes a response
 * uncacheable is that its body never ends, and a second streaming route
 * would otherwise have to remember to add itself to a list.
 *
 * @param {Response} response - The network response about to be cached.
 * @returns {boolean} True when it must not be stored.
 */
function _isStreaming(response) {
  const type = response.headers.get('Content-Type') || '';
  return type.includes('text/event-stream');
}

/**
 * Whether the REQUEST is asking for a stream. Keyed on `Accept` rather than on
 * a path, so a second streaming route is covered without anyone remembering to
 * add it to a list.
 *
 * Needed alongside `_isStreaming` because the two answer different questions at
 * different times: this one is answerable BEFORE the fetch (so the failure path
 * can decline to synthesize a response), the other only after it.
 *
 * @param {Request} request - The intercepted request.
 * @returns {boolean} True when the caller wants an event stream.
 */
function _wantsStream(request) {
  return (request.headers.get('Accept') || '').includes('text/event-stream');
}

/**
 * Store a response in the cache, or decline to. THE single cache-put site: the
 * network-first and cache-first branches both route through here, because
 * joining only one of them to a new rule is how the streaming carve-out and the
 * rejection handler each landed on exactly half the family.
 *
 * Declines a streaming response (one entry per run under a URL nothing
 * re-requests, and a put of a still-open body rejects when the stream ends),
 * and swallows a rejected put — quota, an aborted body — because a failed cache
 * write must never reject the fetch handler and turn a served response into a
 * network error.
 *
 * @param {Request} request - Cache key.
 * @param {Response} response - The response to clone and store.
 * @returns {void}
 */
function _cachePut(request, response) {
  if (!response.ok || request.method !== 'GET' || _isStreaming(response)) return;
  const clone = response.clone();
  caches.open(CACHE_NAME)
    .then((cache) => cache.put(request, clone))
    .catch(() => {});
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const isGet = event.request.method === 'GET';

  // A Raw attachment belongs to one browser view. Never consult CacheStorage,
  // even offline. A response's no-store header alone cannot prevent cache.put.
  if (url.pathname.startsWith('/raw-terminal/') ||
      /^\/api\/admin-fleet\/raw-terminal\/?$/.test(url.pathname) ||
      /^\/api\/sessions\/[^/]+\/raw-terminal\/?$/.test(url.pathname)) {
    event.respondWith(fetch(event.request, { cache: 'no-store' }));
    return;
  }

  // Network-first for API calls, HTML pages, and cache-bust-critical
  // scripts (#246). The script-level carve-out is what prevents the
  // cache-first branch below from stranding a fix to any file in
  // NETWORK_FIRST_PATHS on operators with an active SW.
  if (
    url.pathname.startsWith('/api/') ||
    event.request.mode === 'navigate' ||
    NETWORK_FIRST_PATHS.has(url.pathname)
  ) {
    event.respondWith(
      fetch(event.request).then((response) => {
        _cachePut(event.request, response);
        return response;
      }).catch((err) => {
        // A stream gets the network error itself, never a synthesized response.
        // `EventSource` treats any non-200 or non-`text/event-stream` reply as a
        // FAILED CONNECTION — readyState CLOSED, no retry — so answering a
        // dropped wifi or a mid-wrap restart with a 503 JSON body converts the
        // one failure the client is built to survive into the one it cannot.
        // The whole `Last-Event-ID` resume path this feature ships would never
        // run, on the page that registers this worker (#185). Keyed on the
        // REQUEST because the failure path has no response to inspect.
        if (_wantsStream(event.request)) throw err;
        // Never resolve to `undefined`. A GET can fall back to cache; anything
        // else (and a GET cache miss) returns a real 503 so the failure is
        // legible instead of the opaque "Returned response is null" (#380).
        if (isGet) {
          return caches.match(event.request).then(
            (cached) => (cached ? _withCacheFallbackMarker(cached) : _swErrorResponse(err))
          );
        }
        return _swErrorResponse(err);
      })
    );
    return;
  }

  // Cache-first for static assets
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        _cachePut(event.request, response);
        return response;
      });
    })
  );
});
