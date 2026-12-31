'use strict';
/* ── TangleClaw v3 — Shared frontend helpers and components ── */
/* Loaded as a plain script before any page script, exposing everything it */
/* publishes on `window`. Two kinds of thing live here: */
/*                                                                        */
/*   1. The `api()` / `apiMutate()` factories used by landing.js,          */
/*      session.js and openclaw-view.js.                                   */
/*   2. Browser COMPONENTS a page mounts — the Medusa control, the Master  */
/*      settings and control bar, the settings-warnings banner, the chime  */
/*      control. They live here for two reasons that keep proving          */
/*      themselves: a component rendered on more than one page must have   */
/*      one implementation or the surfaces drift, and a page script cannot */
/*      be require()d, so anything only reachable from `session.js` can be */
/*      tested by grepping its source and no other way.                    */
/*                                                                        */
/* Tests lift this file into a sandbox (`test/_api-helper-globals.js`) and */
/* RUN what it publishes against the mini DOM. That is the point: a source */
/* probe once proved a branch existed while the real `api()` made it       */
/* unreachable (#928 R-1). */

(function (global) {
  /**
   * Create an `api()` function for a page. The returned function fetches a
   * JSON endpoint and returns parsed data, or `null` on any error. Errors
   * are surfaced via two function properties (`api.lastError` and
   * `api.lastErrorCode`) so call sites can render the real server message
   * instead of falling back to "Check server logs". See PR #84 / issue #80
   * for the side-channel rationale.
   *
   * @param {object} [opts]
   * @param {(connected: boolean) => void} [opts.setConnected] - Optional
   *   hook called with `true` on a successful response and `false` whenever
   *   the server did not answer, in any of its shapes: a network-level
   *   failure (TypeError / "Failed to fetch"), a service-worker cache
   *   fallback or synthetic 503 (#709), or a gateway 502/503/504 with a
   *   non-JSON body (#924). Pages without a connection banner (e.g.
   *   openclaw-view) omit this and the helper no-ops the connection-state
   *   plumbing while still surfacing the "Connection lost." message via
   *   `api.lastError`.
   * @returns {Function & { lastError: string|null, lastErrorCode: string|null }}
   */
  // Methods that change server state — the set TangleClaw's own gate applies
  // its CSRF check to (`lib/auth-gate.js` UNSAFE_METHODS).
  const TC_UNSAFE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

  /**
   * Read the CSRF token the server set alongside the session cookie (#1418).
   *
   * Deliberately a readable cookie rather than a value fetched from
   * `/api/auth/me`: no page needs a bootstrap request before it can write, and
   * a page that never calls that route still works. It is not a credential —
   * the server compares the submitted header against the token stored on the
   * SESSION ROW, so planting this cookie gains an attacker nothing.
   *
   * @returns {string|null} The token, or null when there is no session.
   */
  function tcCsrfToken() {
    // This file is loaded outside a browser — the suite lifts it into a sandbox
    // (`test/_api-helper-globals.js`) and the IIFE below falls back to
    // `globalThis` when there is no `window`. `document` is therefore not a
    // given, and reading it unguarded turned every `api()` call in those
    // contexts into a ReferenceError reported as the server's error message.
    // No document means no cookie jar, which means no token — the same answer
    // as a browser with no session, and the right one.
    if (typeof document === 'undefined' || !document) return null;
    var pairs = String(document.cookie || '').split(';');
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf('=');
      if (eq < 1) continue;
      if (pairs[i].slice(0, eq).trim() !== 'tc_csrf') continue;
      try {
        return decodeURIComponent(pairs[i].slice(eq + 1).trim()) || null;
      } catch (e) {
        return pairs[i].slice(eq + 1).trim() || null;
      }
    }
    return null;
  }

  /**
   * Add `X-CSRF-Token` to a state-changing request's options.
   *
   * Applied inside `api()` rather than at each call site, because `api()` is
   * the one choke-point every dashboard fetch already goes through — including
   * the genuinely bodyless writes (`medusa/toggle`) that do not go via
   * `apiMutate`. A per-call-site header
   * would be a rule to remember on every future write, and the one that got
   * forgotten would fail only on a gated install.
   *
   * A GET is left untouched, and so is any request made before a session
   * exists: the header is simply absent, which is what an ungated install and
   * the login POST both need.
   *
   * @param {object} [fetchOpts] - The caller's fetch options
   * @returns {object|undefined} Options with the header added where it applies
   */
  function tcWithCsrf(fetchOpts) {
    var method = ((fetchOpts && fetchOpts.method) || 'GET').toUpperCase();
    if (TC_UNSAFE_METHODS.indexOf(method) === -1) return fetchOpts;
    var token = tcCsrfToken();
    if (!token) return fetchOpts;
    return tcWithHeader(fetchOpts, 'X-CSRF-Token', token);
  }

  /**
   * A copy of `fetchOpts` with one more header. The caller's options and their
   * `headers` object are left unchanged.
   *
   * @param {object} [fetchOpts] - The caller's fetch options
   * @param {string} name - Header name
   * @param {string} value - Header value
   * @returns {object}
   */
  function tcWithHeader(fetchOpts, name, value) {
    var out = {};
    for (var k in fetchOpts) {
      if (Object.prototype.hasOwnProperty.call(fetchOpts, k)) out[k] = fetchOpts[k];
    }
    out.headers = {};
    var given = (fetchOpts && fetchOpts.headers) || {};
    for (var h in given) {
      if (Object.prototype.hasOwnProperty.call(given, h)) out.headers[h] = given[h];
    }
    out.headers[name] = value;
    return out;
  }

  /**
   * `fetchOpts` with the header that says this request is the dashboard's.
   *
   * Browsers send `Sec-Fetch-Site` only to HTTPS and localhost origins, and no
   * `Origin` on a same-origin GET, so over plain http on a tailnet or LAN
   * address the server cannot otherwise tell the dashboard's reads from a
   * local script's. It is read only while TangleClaw's gate stands down, where
   * the whole dashboard is open anyway, so it is a label and not a credential
   * (`lib/shared-docs-access.js#CLIENT_HEADER`). Every request carries it:
   * every one of them is the dashboard's, and a same-origin custom header
   * costs no CORS preflight.
   *
   * @param {object} [fetchOpts] - The caller's fetch options
   * @returns {object} A copy with the header added; the caller's object is unchanged
   */
  function tcWithClient(fetchOpts) {
    return tcWithHeader(fetchOpts, 'X-TangleClaw-Client', 'dashboard');
  }

  // The refusal codes that mean THIS BROWSER'S SESSION is gone, as opposed to a
  // credential that was typed wrong. The gate answers `UNAUTHENTICATED` to a
  // request with no live session (signed out elsewhere, ended by a recovery
  // code, expired) and `ACCOUNT_REQUIRED` once no account exists at all; both
  // are fixed by the page `/login` serves. `INVALID_CREDENTIALS` and
  // `INVALID_RECOVERY_CODE` are 401s too, and are NOT here: they are answers to
  // the sign-in pages' own forms, which must show them in place.
  const TC_SIGNED_OUT_CODES = ['UNAUTHENTICATED', 'ACCOUNT_REQUIRED'];

  // Set once a page has started leaving for `/login`, so the several requests
  // a dashboard has in flight at that moment navigate once rather than racing.
  let tcLeavingForLogin = false;

  /**
   * Send the page to `/login` when a 401 says its session has ended.
   *
   * Without this a page whose session ended kept failing in place — an upload
   * reported an error and the dashboard polled on — and behind a live Caddy
   * `basic_auth` the polling was worse than useless: every TangleClaw 401 on a
   * request Chrome had sent Caddy's cached credential with made Chrome evict
   * that credential, so the next request met Caddy's password prompt again, in
   * a loop that never reached the sign-in page (#1461). Leaving on the FIRST
   * such 401 stops the polling that fed the loop.
   *
   * Only a JSON refusal carrying one of `TC_SIGNED_OUT_CODES` counts. A 401
   * without a JSON body is Caddy's own challenge, which the browser answers
   * with its password prompt and must be left to. The body is read from a
   * clone, so the caller can still read the response it was handed.
   *
   * @param {Response} res - A response with status 401
   * @returns {Promise<boolean>} true when the page is leaving for `/login`
   */
  async function tcLeaveIfSignedOut(res) {
    if (tcLeavingForLogin) return true;
    var type = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
    if (type.indexOf('json') === -1 || typeof res.clone !== 'function') return false;
    var data = null;
    try {
      data = await res.clone().json();
    } catch (e) {
      // A body that claims JSON and is not cannot name a session code.
      return false;
    }
    if (!data || TC_SIGNED_OUT_CODES.indexOf(data.code) === -1) return false;
    var loc = global.location;
    if (!loc || typeof loc.replace !== 'function') return false;
    // The sign-in pages post before a session exists; a 401 there is theirs to
    // show, and navigating to the page already open would only reload it.
    if (loc.pathname === '/login') return false;
    // Asked again after the await above: requests refused together all passed
    // the first check before any of them had read its body.
    if (tcLeavingForLogin) return true;
    tcLeavingForLogin = true;
    loc.replace('/login');
    return true;
  }

  /**
   * `fetch`, for a page of TangleClaw's own: adds the CSRF token to a
   * state-changing request and leaves for `/login` when the session has ended.
   *
   * The ONE way the dashboard and session pages reach the server (the
   * sign-in pages and the first-run wizard's reads keep a plain `fetch`: they
   * run before a session exists, so there is no token and no session to lose,
   * and a 401 there is the page's own answer). `api()` is built on it,
   * and a call site that needs the raw `Response` (its own `res.ok` handling,
   * a status it branches on) calls this instead of `fetch`. A bare `fetch` with
   * an unsafe method carries no token, and the gate refuses it on every
   * signed-in install. `test/frontend-csrf.test.js` holds `public/` to it.
   *
   * @param {string} url
   * @param {object} [fetchOpts] - The caller's fetch options
   * @returns {Promise<Response>} The response, unread; rejects as `fetch` does
   */
  async function tcFetch(url, fetchOpts) {
    fetchOpts = tcWithClient(fetchOpts);
    var res = await fetch(url, tcWithCsrf(fetchOpts));
    if (res && res.status === 401) await tcLeaveIfSignedOut(res);
    return res;
  }

  /**
   * End this browser's session (`everywhere: false`) or every session the
   * account holds (`everywhere: true`), then go to `/login`.
   *
   * One implementation for the dashboard header, the session page and Settings,
   * so the three controls cannot drift into signing out differently. Sent through
   * the page's `api()`, which carries the CSRF token: the logout route checks it
   * whenever a session resolves, and signing out everywhere always needs one.
   *
   * Leaves only once the server has answered. A sign-out that did not reach the
   * server must not look like one that did — the session would still be live
   * behind a page that says it ended — so a failure resolves false and the page
   * stays, with the reason in `api.lastError` for the caller to show.
   *
   * @param {Function} api - The page's `api()` from `tcCreateApi`
   * @param {object} [opts]
   * @param {boolean} [opts.everywhere] - End every session the account holds
   * @returns {Promise<boolean>} true when the page is leaving for `/login`
   */
  async function tcSignOut(api, opts) {
    var everywhere = !!(opts && opts.everywhere);
    var res = await api(everywhere ? '/api/auth/logout-everywhere' : '/api/auth/logout', { method: 'POST' });
    if (!res) return false;
    var loc = global.location;
    if (loc && typeof loc.replace === 'function') loc.replace('/login');
    return true;
  }

  /**
   * The fetch headers for a write that is an operator's decision and must
   * still work on an install with no login (#2148).
   *
   * `Content-Type` is always set — a body sent without it is labelled
   * `text/plain` by the browser, and the perimeter refuses an undeclared
   * browser body on `/api/` with 415 before any route runs (#860). The page
   * token is added only when `/api/auth/me` reports one: on an open install
   * that is the anti-forgery proof the route takes in place of a session: on
   * an armed install `openInstallToken` is null and `api()`'s own CSRF header
   * (`tcWithCsrf`) is what the route reads, so nothing further is added here.
   * Fetched fresh on every call rather than cached on the page: a token held
   * across a gate that has since been armed would be sent to a route that is
   * right to ignore it.
   *
   * @param {Function} api - The page's `api()` from `tcCreateApi`
   * @returns {Promise<object>} Headers for api()'s `headers` option
   */
  async function tcOperatorProofHeaders(api) {
    var me = await api('/api/auth/me');
    var headers = { 'Content-Type': 'application/json' };
    if (me && me.openInstallToken) headers['X-TC-Open-Token'] = me.openInstallToken;
    return headers;
  }

  // ── In-flight request tracking: slow-request warning + close teardown (#3515) ──
  //
  // Every page talks to the server over HTTP/1.1 (the ingress pins h1 for
  // WebSockets), so a browser has six connections per origin to share across
  // all its tabs. A request that stalls holds one of them, and before this
  // the page said nothing: it just waited. The tracker below does two jobs.
  //   1. Warns, once, when any request has been in flight for
  //      TC_REQUEST_PRESSURE_MS, and clears the warning, once, when none is.
  //      The presentation hooks are injectable and run fail-safe: a hook
  //      that throws is logged and never breaks the request it reports on.
  //   2. Aborts every in-flight request on `pagehide`, so a closed or
  //      navigated-away tab hands its sockets back at once instead of when
  //      each answer finally arrives. An aborted request resolves `null`
  //      quietly: no "disconnected" flip, no console error.
  // Where AbortController is unavailable, requests are still tracked and
  // warned about; only the abort is skipped. A request whose caller passed
  // its own `signal` keeps it: its lifecycle is the caller's.

  /** A request in flight this long raises the slow-request warning. */
  const TC_REQUEST_PRESSURE_MS = 3000;
  /** How often the tracker re-checks while anything is in flight. */
  const TC_REQUEST_PRESSURE_CHECK_MS = 500;

  /**
   * Call a presentation hook without letting it break anything.
   * @param {Function} fn
   * @param {*} [arg]
   * @returns {void}
   */
  function _tcSafeHook(fn, arg) {
    try {
      fn(arg);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a page-supplied presentation hook may throw anything; it must never fail the request it reports on
      console.error('request-pressure hook failed:', err && err.message ? err.message : err);
    }
  }

  /**
   * Create an in-flight request tracker (see the section comment above).
   * Every dependency is injectable so a test needs no real timer, DOM or
   * AbortController.
   * @param {object} [deps]
   * @param {() => number} [deps.now]
   * @param {(fn: Function, ms: number) => *} [deps.setInterval]
   * @param {(id: *) => void} [deps.clearInterval]
   * @param {(() => {signal: object, abort: Function})|null} [deps.makeController] - `null` disables aborts.
   * @param {number} [deps.thresholdMs] - Default TC_REQUEST_PRESSURE_MS.
   * @param {number} [deps.checkMs] - Default TC_REQUEST_PRESSURE_CHECK_MS.
   * @param {(info: {slow: number, inFlight: number, oldestMs: number}) => void} [deps.onPressure]
   * @param {() => void} [deps.onRelief]
   * @returns {{begin: Function, end: Function, teardown: Function, attach: Function, inFlightCount: () => number, isUnderPressure: () => boolean, check: Function}}
   */
  function tcCreateRequestTracker(deps) {
    const d = deps || {};
    const now = typeof d.now === 'function' ? d.now : () => Date.now();
    const startTimer = d.setInterval !== undefined ? d.setInterval : (typeof setInterval === 'function' ? setInterval : null);
    const stopTimer = d.clearInterval !== undefined ? d.clearInterval : (typeof clearInterval === 'function' ? clearInterval : null);
    const thresholdMs = Number.isFinite(d.thresholdMs) && d.thresholdMs > 0 ? d.thresholdMs : TC_REQUEST_PRESSURE_MS;
    const checkMs = Number.isFinite(d.checkMs) && d.checkMs > 0 ? d.checkMs : TC_REQUEST_PRESSURE_CHECK_MS;
    const makeController = d.makeController !== undefined ? d.makeController
      : (typeof AbortController === 'function' ? () => new AbortController() : null);
    const onPressure = typeof d.onPressure === 'function' ? d.onPressure : () => {};
    const onRelief = typeof d.onRelief === 'function' ? d.onRelief : () => {};
    const inflight = new Map();
    let nextId = 0;
    let pressured = false;
    let timer = null;

    /**
     * Re-evaluate the warning, and stop the timer once nothing is in flight.
     * @returns {void}
     */
    function check() {
      const t = now();
      let slow = 0;
      let oldestMs = 0;
      for (const r of inflight.values()) {
        const age = t - r.startedAt;
        if (age >= thresholdMs) slow += 1;
        if (age > oldestMs) oldestMs = age;
      }
      if (slow > 0 && !pressured) {
        pressured = true;
        _tcSafeHook(onPressure, { slow, inFlight: inflight.size, oldestMs });
      } else if (slow === 0 && pressured) {
        pressured = false;
        _tcSafeHook(onRelief);
      }
      if (inflight.size === 0 && timer !== null) {
        if (stopTimer) stopTimer(timer);
        timer = null;
      }
    }

    /**
     * Track one request from its start.
     * @param {string} url
     * @param {*} [callerSignal] - The caller's own signal, if it passed one.
     * @returns {{id: number, signal: (object|undefined), abortedByTeardown: () => boolean}}
     */
    function begin(url, callerSignal) {
      nextId += 1;
      const controller = (!callerSignal && makeController) ? makeController() : null;
      const record = { url, startedAt: now(), controller, abortedByTeardown: false };
      inflight.set(nextId, record);
      if (timer === null && startTimer) {
        timer = startTimer(check, checkMs);
        // Never keep a non-browser host (a test) alive just to watch a request.
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
      return { id: nextId, signal: controller ? controller.signal : undefined, abortedByTeardown: () => record.abortedByTeardown };
    }

    /**
     * Stop tracking one request, however it ended.
     * @param {{id: number}} handle
     * @returns {void}
     */
    function end(handle) {
      inflight.delete(handle.id);
      check();
    }

    /**
     * Abort every in-flight request this tracker can abort (`pagehide`).
     * @returns {void}
     */
    function teardown() {
      for (const r of inflight.values()) {
        if (!r.controller) continue;
        r.abortedByTeardown = true;
        try {
          r.controller.abort();
        } catch (err) { // prawduct:allow prawduct/broad-except -- abort() on a controller already settled may throw in older engines; teardown must reach every other request regardless
          console.error('request abort on pagehide failed:', err && err.message ? err.message : err);
        }
      }
    }

    /**
     * Abort in-flight requests when this window is hidden for good.
     * @param {{addEventListener?: Function}} win
     * @returns {void}
     */
    function attach(win) {
      if (win && typeof win.addEventListener === 'function') win.addEventListener('pagehide', teardown);
    }

    return { begin, end, teardown, attach, check, inFlightCount: () => inflight.size, isUnderPressure: () => pressured };
  }

  /**
   * The default slow-request presentation: one status banner, created on
   * first need, styled inline (it must look right on both the dashboard and
   * the session page, which load different stylesheets) and removed on relief.
   * It sits just under the page's top bar, clear of the footer readings and
   * the composer (#3846), or under the v6 workspace tabs where the page shows
   * them (#3891), and follows them while it is up. Clicks pass through to
   * whatever is beneath it.
   * @param {Document} doc
   * @returns {{onPressure: Function, onRelief: Function}}
   */
  function tcRequestPressureBanner(doc) {
    const ID = 'tcRequestPressureBanner';
    const GAP_PX = 8;
    // The dashboard's top bar, or the one the session and OpenClaw pages share.
    const TOP_BAR = '.dash-bar, #banner';
    const V6_TABS = '.v6-workspace-bar';
    // The pane that holds the tabs and scrolls them.
    const V6_PANE = '.v6-shell-view';
    // Changes size when a panel or notice above it moves the tabs, and when
    // the operator switches to or from Classic.
    const V6_PAGE = '#v6ShellRoot';
    const ON_SCROLL = { capture: true, passive: true };
    let barWatch = null;
    let watched = [];
    let follow = null;

    /**
     * Put the banner just under the top bar, or under the v6 workspace tabs
     * when those are lower and there is room for it there. The tabs scroll
     * away with their pane, and once they are above the top bar it is the top
     * bar that counts. A page with neither showing gets the banner at the top
     * of the window.
     * @param {HTMLElement} el
     * @returns {void}
     */
    function place(el) {
      // Looked up every time: a v6 redraw replaces the tabs with a new element.
      const [topBar, tabs, page] = [TOP_BAR, V6_TABS, V6_PAGE]
        .map((sel) => (typeof doc.querySelector === 'function' ? doc.querySelector(sel) : null));
      const bottom = (part) => (part ? part.getBoundingClientRect().bottom : 0);
      const underTopBar = Math.max(0, bottom(topBar));
      // A tall panel above the tabs can push them so low that the banner would
      // land on the footer or off the screen. It stays under the top bar then.
      const room = tabs ? Math.min(bottom(tabs.closest(V6_PANE)), doc.defaultView.innerHeight) - bottom(tabs) : 0;
      const below = room >= GAP_PX + el.offsetHeight ? Math.max(underTopBar, bottom(tabs)) : underTopBar;
      // Measured from the body because the phone keyboard shifts the body
      // (#1570), and a shifted body is what `position: fixed` counts from.
      const origin = below > 0 && typeof doc.body.getBoundingClientRect === 'function' ? doc.body.getBoundingClientRect().top : 0;
      el.style.top = below > 0
        ? `${Math.round(below - origin) + GAP_PX}px`
        : `calc(env(safe-area-inset-top, 0px) + ${GAP_PX}px)`;
      watch([topBar, tabs, page].filter(Boolean));
    }

    /**
     * Watch these for a size change, and stop watching any that a redraw
     * replaced: leaving the page counts as a size change, which is how the
     * redraw is noticed. Only the difference is touched, because watching the
     * top bar again from inside the observer's own callback is a page error.
     * @param {Element[]} parts
     * @returns {void}
     */
    function watch(parts) {
      if (!barWatch) return;
      for (const part of watched) if (!parts.includes(part)) barWatch.unobserve(part);
      for (const part of parts) if (!watched.includes(part)) barWatch.observe(part, { box: 'border-box' });
      watched = parts;
    }

    return {
      onPressure(info) {
        if (!doc || !doc.body) return;
        let el = doc.getElementById(ID);
        if (!el) {
          el = doc.createElement('div');
          el.id = ID;
          el.setAttribute('role', 'status');
          el.setAttribute('aria-live', 'polite');
          el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);z-index:9999;pointer-events:none;'
            + 'box-sizing:border-box;width:max-content;max-width:calc(100vw - 32px);padding:8px 14px;border-radius:8px;font-size:13px;'
            + 'background:var(--amber, #e0a100);color:#1a1a1a;box-shadow:0 2px 8px rgba(0,0,0,.35);';
          doc.body.appendChild(el);
          const Observer = doc.defaultView && doc.defaultView.ResizeObserver;
          follow = () => place(el);
          if (typeof Observer === 'function') barWatch = new Observer(follow);
          // A ResizeObserver never reports a scroll, and the pane that scrolls
          // is inside the page, so this listens on the way down (capture).
          if (typeof doc.addEventListener === 'function') doc.addEventListener('scroll', follow, ON_SCROLL);
        }
        const n = info && info.slow ? info.slow : 1;
        el.textContent = `The server is slow to answer: ${n} request${n === 1 ? '' : 's'} waiting over `
          + `${Math.round(TC_REQUEST_PRESSURE_MS / 1000)}s. This page will update when it answers.`;
        // Once it has its words, so its height is known.
        place(el);
      },
      onRelief() {
        if (barWatch) barWatch.disconnect();
        if (follow && typeof doc.removeEventListener === 'function') doc.removeEventListener('scroll', follow, ON_SCROLL);
        barWatch = null;
        follow = null;
        watched = [];
        const el = doc && doc.getElementById(ID);
        if (el && el.parentNode) el.parentNode.removeChild(el);
      }
    };
  }

  /**
   * Share one tab's poll results with every other tab on this origin
   * (#3515), so N open dashboards cost about one set of poll requests, not N.
   * HTTP/1.1 gives a browser six connections per origin across ALL its tabs,
   * and every tab polling for itself is what used them up.
   *
   * Tabs announce themselves over a `BroadcastChannel` and expire peers not
   * heard from within `peerTtlMs`: the same aging rule as v6-shell's tab
   * tracker (#3407), so a crashed tab cannot hold leadership forever. The
   * leader is the lowest tab id among VISIBLE tabs (a hidden tab's timers are
   * throttled by the browser), falling back to every tab when none is
   * visible. `run(key, fetchFn)` fetches and broadcasts on the leader. A
   * follower returns the leader's last result for that key while it is
   * younger than `maxShareAgeMs`, and otherwise fetches for itself: a silent
   * leader degrades to today's per-tab polling, never to no data. A failed
   * fetch (null) is never shared. With no BroadcastChannel every tab is its
   * own leader, which is exactly the behavior before this.
   * @param {object} [deps]
   * @param {((name: string) => {postMessage: Function, close: Function, onmessage: *})|null} [deps.makeChannel]
   * @param {Document|null} [deps.doc] - Read for `hidden`.
   * @param {() => number} [deps.now]
   * @param {() => string} [deps.makeId]
   * @param {(fn: Function, ms: number) => *} [deps.setInterval]
   * @param {(id: *) => void} [deps.clearInterval]
   * @param {number} [deps.announceMs] - Default 5000.
   * @param {number} [deps.peerTtlMs] - Default 15000.
   * @param {number} [deps.maxShareAgeMs] - Default 15000.
   * @returns {{tabId: string, run: Function, isLeader: () => boolean, peerCount: () => number, destroy: Function, attach: Function}}
   */
  function tcCreatePollCoalescer(deps) {
    const d = deps || {};
    const now = typeof d.now === 'function' ? d.now : () => Date.now();
    const doc = d.doc !== undefined ? d.doc : (typeof document !== 'undefined' ? document : null);
    const makeChannel = d.makeChannel !== undefined ? d.makeChannel
      : (typeof BroadcastChannel === 'function' ? (name) => new BroadcastChannel(name) : null);
    const startTimer = d.setInterval !== undefined ? d.setInterval : (typeof setInterval === 'function' ? setInterval : null);
    const stopTimer = d.clearInterval !== undefined ? d.clearInterval : (typeof clearInterval === 'function' ? clearInterval : null);
    const announceMs = Number.isFinite(d.announceMs) ? d.announceMs : 5000;
    const peerTtlMs = Number.isFinite(d.peerTtlMs) ? d.peerTtlMs : 15000;
    const maxShareAgeMs = Number.isFinite(d.maxShareAgeMs) ? d.maxShareAgeMs : 15000;
    const tabId = typeof d.makeId === 'function' ? d.makeId()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const peers = new Map();
    const shared = new Map();
    let channel = null;
    let timer = null;
    let destroyed = false;
    let requestSeq = 0;
    const hidden = () => Boolean(doc && doc.hidden);

    /**
     * Post to the other tabs, tolerating a closed or failing channel.
     * @param {object} msg
     * @returns {void}
     */
    function post(msg) {
      if (!channel || destroyed) return;
      try {
        channel.postMessage(msg);
      } catch (err) { // prawduct:allow prawduct/broad-except -- a closed or uncloneable BroadcastChannel post must degrade to per-tab polling, never break a poll
        console.error('poll coalescer post failed:', err && err.message ? err.message : err);
      }
    }

    if (makeChannel) {
      try {
        channel = makeChannel('tc-poll-coalescer');
      } catch (err) { // prawduct:allow prawduct/broad-except -- a BroadcastChannel that cannot be opened (sandboxed/partitioned storage) means per-tab polling, as before
        console.error('poll coalescer channel unavailable:', err && err.message ? err.message : err);
        channel = null;
      }
    }
    if (channel) {
      channel.onmessage = (ev) => {
        const msg = ev && ev.data;
        if (!msg || typeof msg !== 'object' || msg.from === tabId) return;
        if (msg.type === 'hello') {
          const known = peers.has(msg.from);
          peers.set(msg.from, { lastSeen: now(), hidden: Boolean(msg.hidden) });
          // A newcomer would otherwise not hear of this tab until its next
          // periodic announcement, and lead alongside it until then. Answering
          // only an UNKNOWN peer keeps this from echoing back and forth.
          if (!known) post({ type: 'hello', from: tabId, hidden: hidden() });
        }
        else if (msg.type === 'bye') peers.delete(msg.from);
        else if (msg.type === 'data' && typeof msg.key === 'string') {
          peers.set(msg.from, Object.assign({ hidden: false }, peers.get(msg.from), { lastSeen: now() }));
          // Ordered by when the request STARTED (PRR-B on PR #3530): an older
          // request that answered late never replaces a newer answer, and
          // never makes old data look fresh. A sender without a start time
          // is treated as starting now.
          remember(msg.key, msg.data, {
            startedAt: Number.isFinite(msg.startedAt) ? msg.startedAt : now(),
            from: String(msg.from),
            seq: Number.isFinite(msg.seq) ? msg.seq : 0
          });
        }
      };
      post({ type: 'hello', from: tabId, hidden: hidden() });
      if (startTimer) {
        timer = startTimer(() => post({ type: 'hello', from: tabId, hidden: hidden() }), announceMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
    }

    /**
     * Keep one key's answer if it is at least as new as the one already kept.
     * Every answer is ordered by its request's START time, which also dates
     * it: a late answer to an older request cannot replace a newer answer or
     * reset the cache age.
     * @param {string} key
     * @param {*} data
     * @param {number} startedAt
     * @returns {boolean} Whether it was kept.
     */
    function remember(key, data, order) {
      const current = shared.get(key);
      if (current && compareOrder(order, current.order) < 0) return false;
      shared.set(key, { at: order.startedAt, order, data });
      return true;
    }

    /**
     * A total, deterministic order over answers (PRR-B on PR #3530): start
     * time first, then the tab that asked, then that tab's own request
     * sequence. Two requests from one tab in the same millisecond are still
     * ordered (the later-started wins), and every tab breaks a cross-tab tie
     * the same way, so all of them keep the same answer.
     * @param {{startedAt: number, from: string, seq: number}} a
     * @param {{startedAt: number, from: string, seq: number}} b
     * @returns {number} Negative when a is older than b.
     */
    function compareOrder(a, b) {
      if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
      if (a.from !== b.from) return a.from < b.from ? -1 : 1;
      return a.seq - b.seq;
    }

    /**
     * Whether this tab should poll for everyone right now.
     * @returns {boolean}
     */
    function isLeader() {
      if (!channel || destroyed) return true;
      const t = now();
      for (const [id, p] of peers) if (t - p.lastSeen > peerTtlMs) peers.delete(id);
      const all = [[tabId, { hidden: hidden() }], ...peers];
      const visible = all.filter(([, p]) => !p.hidden);
      const pool = visible.length ? visible : all;
      return pool.map(([id]) => id).sort()[0] === tabId;
    }

    /**
     * Run one poll: fetch and share it as leader, or reuse the leader's.
     * @param {string} key - Identifies the request; different variants never share.
     * @param {() => Promise<*>} fetchFn
     * @param {{maxAgeMs?: number}} [opts] - How old a shared answer may be
     *   for THIS poll: it must exceed the poll's own interval, or a follower
     *   always finds the leader's answer too old and fetches anyway. Defaults
     *   to `maxShareAgeMs`, sized for the 10s projects poll.
     * @returns {Promise<*>}
     */
    async function run(key, fetchFn, opts) {
      if (!isLeader()) {
        const maxAgeMs = opts && Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : maxShareAgeMs;
        const cached = shared.get(key);
        if (cached && now() - cached.at < maxAgeMs) return cached.data;
      }
      requestSeq += 1;
      const order = { startedAt: now(), from: tabId, seq: requestSeq };
      const data = await fetchFn();
      if (data === null || data === undefined) return data;
      // A newer request for this key (here, or in another tab) already
      // answered while this one was in flight: its answer stands, this one
      // is neither kept nor shared, and the caller gets the newer data.
      if (!remember(key, data, order)) return shared.get(key).data;
      post({ type: 'data', from: tabId, key, data, startedAt: order.startedAt, seq: order.seq });
      return data;
    }

    /**
     * Leave: tell the other tabs (so they re-elect at once) and stop.
     * @returns {void}
     */
    function destroy() {
      if (destroyed) return;
      post({ type: 'bye', from: tabId });
      destroyed = true;
      if (timer !== null && stopTimer) stopTimer(timer);
      timer = null;
      if (channel) {
        try {
          channel.close();
        } catch (err) { // prawduct:allow prawduct/broad-except -- closing an already-closed channel during pagehide must not throw out of the handler
          console.error('poll coalescer close failed:', err && err.message ? err.message : err);
        }
      }
    }

    /**
     * Leave when this window is hidden for good.
     * @param {{addEventListener?: Function}} win
     * @returns {void}
     */
    function attach(win) {
      if (win && typeof win.addEventListener === 'function') win.addEventListener('pagehide', destroy);
    }

    return { tabId, run, isLeader, destroy, attach, peerCount: () => peers.size };
  }

  let _tcPageRequestTracker;
  /**
   * The page's one shared tracker, so every `api()` on a page counts toward one
   * warning and one teardown. Created on first use; in a host with no
   * document (a test sandbox) it still tracks but presents nothing.
   * @returns {object}
   */
  function _tcDefaultRequestTracker() {
    if (_tcPageRequestTracker) return _tcPageRequestTracker;
    const doc = typeof document !== 'undefined' ? document : null;
    const banner = doc ? tcRequestPressureBanner(doc) : {};
    _tcPageRequestTracker = tcCreateRequestTracker({ onPressure: banner.onPressure, onRelief: banner.onRelief });
    if (typeof window !== 'undefined') _tcPageRequestTracker.attach(window);
    return _tcPageRequestTracker;
  }

  function tcCreateApi(opts) {
    const realSetConnected = (opts && opts.setConnected) || function () {};
    // #3515: `opts.requestTracker` injects a tracker (a test), `null` turns
    // tracking off, and omitting it uses the page's shared one.
    const tracker = opts && opts.requestTracker !== undefined ? opts.requestTracker : _tcDefaultRequestTracker();
    // #3332: a single missed poll (a transient blip, a slow gateway hiccup)
    // can flip a page to "disconnected" and back on the very next
    // successful poll — visible flapping with no real outage. Both knobs
    // below default OFF, so an existing caller (every page today, and
    // test/frontend-api-errors.test.js / test/landing-unreachable-state.test.js,
    // neither of which names either option) sees the exact pre-#3332
    // behavior: `setConnected(false)` on the very first failure. A caller
    // that wants debouncing opts in explicitly.
    //
    // The dashboard and the session page do not use them: they hand every
    // outcome to the shared policy (`reconnect-policy.js#report`, #4418),
    // which counts time without any answer. A count kept here is per `api()`
    // instance and per request, and one stall fails several requests at once.
    //
    // `disconnectThreshold` (default 1 — fire on the first failure): require
    // this many CONSECUTIVE failures before reporting disconnected.
    const disconnectThreshold = (opts && Number.isInteger(opts.disconnectThreshold) && opts.disconnectThreshold > 1)
      ? opts.disconnectThreshold : 1;
    // `flapWindowMs` (default 0 — off): a failure arriving within this many
    // ms of this SAME instance's last success is treated as a lone blip,
    // not yet a real outage — it alone never reports disconnected, even
    // when `disconnectThreshold` is 1; a second consecutive failure still
    // does. Never suppresses recovery, and never applies before this
    // instance has ever seen a success at all (a cold start with no known-
    // good baseline is not a "flap").
    const flapWindowMs = (opts && Number.isFinite(opts.flapWindowMs) && opts.flapWindowMs > 0) ? opts.flapWindowMs : 0;
    let consecutiveFailures = 0;
    let hasSucceededOnce = false;
    let lastSuccessAt = 0;
    const setConnected = (connected) => {
      if (connected) {
        consecutiveFailures = 0;
        hasSucceededOnce = true;
        lastSuccessAt = Date.now();
        realSetConnected(true);
        return;
      }
      consecutiveFailures += 1;
      const withinFlapWindow = flapWindowMs > 0 && hasSucceededOnce && (Date.now() - lastSuccessAt) < flapWindowMs;
      const effectiveThreshold = withinFlapWindow ? Math.max(disconnectThreshold, 2) : disconnectThreshold;
      if (consecutiveFailures >= effectiveThreshold) realSetConnected(false);
    };

    async function api(url, fetchOpts, onRefusal) {
      const handle = tracker ? tracker.begin(url, fetchOpts && fetchOpts.signal) : null;
      const sentOpts = handle && handle.signal ? Object.assign({}, fetchOpts, { signal: handle.signal }) : fetchOpts;
      try {
        const res = await tcFetch(url, sentOpts);
        // On a service-worker-controlled page a dead server never rejects this
        // fetch (#709): sw.js resolves it as either a cache-served stand-in
        // (marked with this header) or a synthetic 503. Both mean THE SERVER
        // DID NOT ANSWER — a cached 200 here is stale data, and counting it as
        // connected rendered a dead backend as a healthy dashboard.
        if (res.headers && res.headers.get && res.headers.get('X-TC-Cache-Fallback')) {
          setConnected(false);
          api.lastError = 'Connection lost.';
          api.lastErrorCode = null;
          return null;
        }
        // Behind an ingress the backend's death is not a failed fetch either
        // (#924): Caddy answers FOR the dead upstream with a 502/503/504 whose
        // body is empty or HTML. The JSON test is the discriminator that keeps
        // the server's own meaningful 5xxs — health 503, tmux-dependency 503,
        // Medusa-hub 502, all `{error, code}` JSON — surfacing as route errors
        // rather than outages. A gateway page is not the server speaking.
        if ((res.status === 502 || res.status === 503 || res.status === 504)
            && !(((res.headers && res.headers.get && res.headers.get('content-type')) || '')
              .includes('json'))) {
          setConnected(false);
          api.lastError = 'Connection lost.';
          api.lastErrorCode = null;
          return null;
        }
        const data = await res.json();
        if (!res.ok) {
          if (res.status === 503 && data.error === 'network-unreachable') {
            setConnected(false);
            api.lastError = 'Connection lost.';
            api.lastErrorCode = null;
            return null;
          }
          api.lastError = data.error || `HTTP ${res.status}`;
          api.lastErrorCode = data.code || null;
          // The whole refusal body, for callers whose refusal carries more
          // than a sentence (#711: dirty-tree's structured file lists). The
          // null return stays the contract; this is the side channel beside
          // lastError/lastErrorCode, cleared on every success below.
          api.lastBody = data;
          // Scope proof of a refusal to this request. Other in-flight reads
          // can overwrite lastBody before the caller resumes after await.
          if (typeof onRefusal === 'function') onRefusal(res.status, data);
          // The server refused, so the server answered (#4418).
          setConnected(true);
          console.error(`API ${url}: ${api.lastError}${api.lastErrorCode ? ` (${api.lastErrorCode})` : ''}`);
          return null;
        }
        api.lastError = null;
        api.lastErrorCode = null;
        api.lastBody = null;
        setConnected(true);
        return data;
      } catch (err) {
        // #3515: the page is going away and aborted this itself. Not an
        // outage, not an error: nobody is left to tell.
        if (handle && handle.abortedByTeardown()) return null;
        if (err.name === 'TypeError' || err.message === 'Failed to fetch') {
          setConnected(false);
          api.lastError = 'Connection lost.';
        } else {
          api.lastError = err.message || 'Unknown error';
        }
        api.lastErrorCode = null;
        console.error(`API ${url}:`, err.message);
        return null;
      } finally {
        if (handle) tracker.end(handle);
      }
    }
    api.lastError = null;
    api.lastErrorCode = null;
    api.lastBody = null;
    return api;
  }

  /**
   * Create an `apiMutate()` wrapper around a previously created `api()`.
   * Sends `method` with a JSON body via the supplied `api()` so the
   * lastError side-channel and connection plumbing apply uniformly.
   *
   * @param {Function} api - The page's `api()` instance from `tcCreateApi`.
   * @returns {(url: string, method: string, body: object) => Promise<object|null>}
   */
  function tcCreateApiMutate(api) {
    return async function apiMutate(url, method, body) {
      // #2132/#966, Ruling A491-W2A-R9b — a Project Master accessLevel
      // transition through PATCH /api/config now needs the same operator
      // proof POST /api/master/authority requires (lib/routes/config.js's
      // _requireOperatorForMasterAuthority), which on an open install means
      // the dashboard's own open-install token — this wrapper otherwise
      // sends only Content-Type, with nothing proving the caller fetched
      // its shape from this server.
      const headers = (url === '/api/config' && body && body.master && body.master.accessLevel !== undefined)
        ? await tcOperatorProofHeaders(api)
        : { 'Content-Type': 'application/json' };
      return api(url, {
        method,
        headers,
        body: JSON.stringify(body)
      });
    };
  }

  /**
   * Copy `text` to the clipboard, working in BOTH secure (HTTPS / localhost)
   * and insecure (plain-HTTP) contexts. The async Clipboard API
   * (`navigator.clipboard`) is only defined in a secure context, so over plain
   * HTTP on a non-localhost origin (e.g. `http://host:8080` over Tailscale) it
   * is `undefined` and every copy button silently failed (#427). Falls back to
   * a hidden-`<textarea>` + `document.execCommand('copy')`, which works on HTTP.
   * The fallback selects via a `Range` + `setSelectionRange` on a non-readonly
   * element rather than `readonly` + `.select()`, because the latter copies
   * nothing on iOS Safari (#435).
   *
   * @param {string} text - The text to copy.
   * @param {Document} [targetDoc] - Document to perform the copy IN. Safari
   *   scopes user-gesture permission to the FRAME that received the gesture
   *   (#445 iteration 4: a touchend inside the terminal iframe cannot
   *   authorize a copy in the parent document), so gestures originating in
   *   an iframe must pass that iframe's document. Defaults to the parent
   *   document — existing button callers are unchanged.
   * @returns {Promise<boolean>} `true` on success, `false` if both paths fail.
   */
  async function tcCopyToClipboard(text, targetDoc) {
    const doc = targetDoc || global.document;
    const view = doc.defaultView || global;
    if (view.navigator && view.navigator.clipboard && view.isSecureContext) {
      try {
        await view.navigator.clipboard.writeText(text);
        return true;
      } catch (_) {
        // Secure-context API present but rejected (permissions, focus, …) —
        // fall through to the legacy path rather than failing outright.
      }
    }
    try {
      const ta = doc.createElement('textarea');
      ta.value = text;
      // iOS Safari: a `readonly` textarea + `.select()` yields no copyable
      // selection, so execCommand('copy') no-ops (#435). Make the element
      // editable and select it via a Range + setSelectionRange, which copies
      // on iOS AND desktop.
      ta.contentEditable = 'true';
      ta.readOnly = false;
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.opacity = '0';
      doc.body.appendChild(ta);
      const range = doc.createRange();
      range.selectNodeContents(ta);
      const sel = typeof view.getSelection === 'function' ? view.getSelection() : null;
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (typeof ta.setSelectionRange === 'function') {
        ta.setSelectionRange(0, text.length);
      }
      const ok = doc.execCommand('copy');
      // Deselect before removal — a dangling range over a removed node left
      // iOS's native selection machinery in a confused state on the next
      // gesture (#445 iteration 4's "unbounded" re-selections).
      if (sel) sel.removeAllRanges();
      doc.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  /**
   * What a Copy button should tell the operator, as one decision (#438).
   *
   * Pure so the toast wording is tested rather than eyeballed: the three
   * honest outcomes — copied N characters, nothing to copy yet, and a named
   * failure — must never collapse into one "Copied" that lies. Both Copy
   * buttons on the session page (toolbar → tmux buffer, Peek → its own DOM
   * text) route through here, so they read the same.
   *
   * @param {object} outcome - What happened
   * @param {string|null} [outcome.text] - The text that was (or would be)
   *   copied; `''`/null means there was nothing to copy.
   * @param {boolean} [outcome.copied] - Whether `tcCopyToClipboard` reported
   *   success. Ignored when there was no text.
   * @param {string} [outcome.error] - The server's reason when the fetch
   *   refused (`api.lastError`); named in the toast.
   * @param {string} [outcome.errorCode] - The server's code (`api.lastErrorCode`).
   *   `NO_BUFFER` is the "nothing to copy yet" state, not a failure.
   * @returns {{ msg: string, cls: 'toast-ok'|'toast-warn' }} Toast text and tone.
   */
  function tcCopyOutcome(outcome) {
    const o = outcome || {};
    if (o.errorCode === 'NO_BUFFER') {
      // No "select text first": on the phone this button exists for, the
      // terminal cannot be selected at all — Peek → Copy is that device's path.
      return { msg: 'Nothing to copy yet — on a phone use Peek → Copy', cls: 'toast-warn' };
    }
    if (o.error) {
      return { msg: `Could not read the terminal selection: ${o.error}`, cls: 'toast-warn' };
    }
    const text = typeof o.text === 'string' ? o.text : '';
    if (text.length === 0) {
      return { msg: 'Nothing to copy yet', cls: 'toast-warn' };
    }
    if (!o.copied) {
      return { msg: 'Could not copy — the browser refused the clipboard write', cls: 'toast-warn' };
    }
    const n = text.length;
    return { msg: `Copied ${n.toLocaleString()} character${n === 1 ? '' : 's'}`, cls: 'toast-ok' };
  }

  /**
   * Which clipboard write a fetch-then-copy button should use (#438).
   *
   * The text arrives from the server AFTER an `await`, and iOS Safari drops
   * the tap's user activation across that await — `writeText` and
   * `execCommand('copy')` then refuse. The one write Safari keeps activation
   * for is `navigator.clipboard.write([new ClipboardItem({'text/plain':
   * <Promise<Blob>>})])` issued synchronously inside the gesture, with the
   * fetch as the promise. That needs the async Clipboard API's `write`, the
   * `ClipboardItem` constructor, and a secure context (the API is undefined
   * outside one). Anything less falls back to the `tcCopyToClipboard` path,
   * which on plain-HTTP iOS may lose the gesture — stated, not hidden.
   *
   * Pure (TST-6L2P lift pattern) so the decision is tested; the browser
   * behaviour it encodes is documented Safari behaviour, not yet verified on a
   * device from this page.
   *
   * @param {object} caps - Capabilities of the current window
   * @param {boolean} caps.hasWrite - `navigator.clipboard.write` is a function
   * @param {boolean} caps.hasClipboardItem - `window.ClipboardItem` is a constructor
   * @param {boolean} caps.secure - `window.isSecureContext`
   * @returns {'item'|'legacy'} `item` = promise-valued ClipboardItem write inside
   *   the gesture; `legacy` = fetch, then `tcCopyToClipboard`.
   */
  function tcClipboardWritePath(caps) {
    const c = caps || {};
    return (c.hasWrite && c.hasClipboardItem && c.secure) ? 'item' : 'legacy';
  }

  /**
   * xterm.js theme palettes keyed by TangleClaw theme name — the single
   * source of truth for terminal colors (UI-4C7R). Every terminal iframe
   * (session terminal, landing Master pane, in-session Master drawer) pulls
   * from this map; per-page palette copies drifted before and are banned.
   * @type {Object<string, Object>}
   */
  const TC_XTERM_THEMES = {
    dark: {
      background: '#000000',
      foreground: '#E8E8E8',
      cursor: '#E8E8E8',
      cursorAccent: '#000000',
      selectionBackground: 'rgba(139,195,74,0.3)'
    },
    light: {
      background: '#F5F5F5',
      foreground: '#1A1A1A',
      cursor: '#1A1A1A',
      cursorAccent: '#F5F5F5',
      selectionBackground: 'rgba(139,195,74,0.3)'
    },
    'high-contrast': {
      background: '#000000',
      foreground: '#FFFFFF',
      cursor: '#FFFFFF',
      cursorAccent: '#000000',
      selectionBackground: 'rgba(164,214,94,0.4)'
    }
  };

  /**
   * Push a TangleClaw color theme into an xterm.js instance. Unknown theme
   * names fall back to dark. Null-safe: a missing/not-ready term is a no-op.
   * @param {object} term - The xterm.js Terminal instance inside the iframe
   * @param {string} theme - Theme key ('dark', 'light', 'high-contrast')
   * @returns {boolean} true when the theme was applied
   */
  function tcApplyTerminalTheme(term, theme) {
    if (!term || !term.options) return false;
    term.options.theme = TC_XTERM_THEMES[theme] || TC_XTERM_THEMES.dark;
    return true;
  }

  /**
   * Restore a "copy to MY device" selection gesture in a ttyd terminal
   * iframe (#431).
   *
   * Modern TUIs (Claude Code) enable xterm mouse tracking, so a plain drag
   * never reaches xterm's own selection engine — the app consumes it,
   * renders its own highlight, and copies the text on the HOST machine
   * (pbcopy on the TC server + a tmux buffer). Nothing ever lands on the
   * clipboard of the device the browser runs on, and ttyd's bundled xterm
   * has no OSC 52 handler that could carry it across. Remote operators
   * therefore had NO working copy path.
   *
   * xterm's escape hatch is a modifier that forces a local selection despite
   * app mouse capture. On non-mac platforms that is Shift+drag and always
   * works; on macOS it is Option(⌥)+drag gated behind
   * `macOptionClickForcesSelection`, which defaults to FALSE — so on a Mac
   * no gesture works at all out of the box. Flipping the option makes
   * ⌥+drag produce a native xterm selection, which ttyd's copy-on-select
   * then writes to the BROWSER's clipboard via `document.execCommand('copy')`
   * — spaces intact, and it works over plain HTTP (no secure-context
   * requirement).
   *
   * ttyd's own copy-on-select calls `execCommand('copy')` from xterm's async
   * selection-change emit — real Chrome can refuse that (the transient user
   * activation is already spent), leaving selection working but auto-copy
   * silently dead (Cmd+C still works: xterm's copy handler feeds the real
   * buffer text). So this also re-runs the copy inside an actual `mouseup`
   * gesture, where activation is guaranteed. No-op when there is no xterm
   * selection (a plain drag consumed by the TUI), so Claude Code's own
   * drag-to-select behavior is untouched.
   *
   * @param {object} term - the xterm.js Terminal instance inside the iframe
   * @param {Document} doc - the terminal iframe's document (same-origin)
   */
  function tcEnableLocalSelectionOverride(term, doc) {
    if (term && term.options) term.options.macOptionClickForcesSelection = true;
    if (doc && !doc.tcCopyOnMouseUp) {
      doc.tcCopyOnMouseUp = true;
      doc.addEventListener('mouseup', () => {
        try {
          if (term.getSelection()) doc.execCommand('copy');
        } catch (_) { /* clipboard refused — Cmd+C still available */ }
      });
    }
  }

  /**
   * Quantize an accumulated touch-drag distance into whole scroll lines
   * (#443 math, pure — UI-9J3F). Carries the sub-line remainder between
   * calls so slow drags still scroll: callers feed `remainder` back in as
   * the next call's `accum`. `Math.trunc` keeps the sign symmetric (drag up
   * = negative lines = scroll up) and never rounds a partial line into a
   * phantom scroll.
   * @param {number} accum - Carried sub-line remainder from the last call (px)
   * @param {number} deltaY - This move's drag distance (px; positive = scroll down)
   * @param {number} lineHeight - Pixels per terminal line
   * @returns {{lines: number, remainder: number}} whole lines to scroll now
   *   (0 while the running total is still sub-line) + the leftover px to carry
   */
  function tcQuantizeScrollDelta(accum, deltaY, lineHeight) {
    const total = accum + deltaY;
    // `|| 0` normalizes Math.trunc's -0 (sub-line upward totals) so callers
    // comparing with Object.is semantics never see a negative zero.
    const lines = Math.trunc(total / lineHeight) || 0;
    return { lines, remainder: total - lines * lineHeight };
  }

  /**
   * Map a client point to xterm BUFFER coordinates (#445 math, pure —
   * UI-9J3F). Clamps to the grid so touches at the edges select the nearest
   * cell instead of walking off the buffer, and adds the viewport's scroll
   * offset so the row is a BUFFER row (what `term.select()` wants), not a
   * screen row.
   * @param {{clientX: number, clientY: number}} point - The touch point
   * @param {{left: number, top: number, width: number, height: number}} rect -
   *   The `.xterm-screen` bounding rect
   * @param {number} cols - Terminal column count
   * @param {number} rows - Terminal (viewport) row count
   * @param {number} viewportY - Buffer row of the first visible line
   * @returns {{col: number, row: number}} buffer coordinates
   */
  function tcCellFromPoint(point, rect, cols, rows, viewportY) {
    const col = Math.max(0, Math.min(cols - 1,
      Math.floor((point.clientX - rect.left) / (rect.width / cols))));
    const row = Math.max(0, Math.min(rows - 1,
      Math.floor((point.clientY - rect.top) / (rect.height / rows))));
    return { col, row: viewportY + row };
  }

  /**
   * Normalize two buffer cells into the (start, length) span xterm's
   * `select(col, row, length)` API wants (#445 math, pure — UI-9J3F). Swaps
   * the anchor when the drag runs backward (either direction selects); the
   * length counts cells left-to-right across intervening full rows,
   * inclusive of both endpoints.
   * @param {{col: number, row: number}} from - The selection anchor
   * @param {{col: number, row: number}} to - The cell under the finger
   * @param {number} cols - Terminal column count
   * @returns {{col: number, row: number, length: number}} `select()` args
   */
  function tcSelectionSpan(from, to, cols) {
    let a = from;
    let b = to;
    if (b.row < a.row || (b.row === a.row && b.col < a.col)) {
      a = to;
      b = from;
    }
    return { col: a.col, row: a.row, length: (b.row - a.row) * cols + (b.col - a.col) + 1 };
  }

  /**
   * Parse the connection form's Bridge Port field into the API's
   * `bridgePort` request value (#489, OUI-2F8K). Three valid shapes: blank
   * means no bridge port (null — the #160 contract: never fabricate a
   * phantom bind), the literal `auto` opts into server-side free-port
   * allocation (#352 on create; idempotent on update, #483), and a whole
   * port number is sent verbatim. Anything else is rejected rather than
   * coerced — the field is a text input so `auto` can be typed, and
   * silently mapping a typo to null would CLEAR an existing bridge port on
   * edit (releasing its lease, #483).
   * @param {string} raw - The field value, untrimmed
   * @returns {{ok: true, value: (null|string|number)}|{ok: false, error: string}}
   *   On success `value` is null, the lowercase literal 'auto', or the port
   *   number; on failure `error` is the message to show on the form.
   */
  function tcParseBridgePort(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (s === '') return { ok: true, value: null };
    if (s.toLowerCase() === 'auto') return { ok: true, value: 'auto' };
    if (/^\d+$/.test(s)) {
      const port = parseInt(s, 10);
      if (port >= 1 && port <= 65535) return { ok: true, value: port };
      return { ok: false, error: `Bridge Port must be between 1 and 65535 (got ${port})` };
    }
    return { ok: false, error: 'Bridge Port must be a port number, "auto", or blank' };
  }

  /**
   * Decide which paste path the Paste affordance should take (#402, pure).
   *
   * iOS Safari offers no native route into xterm (no Cmd-V; the long-press
   * Paste callout cannot target xterm's hidden textarea), so TC ships its
   * own affordance with two paths: read the clipboard directly when the
   * Clipboard API is usable, else surface a real textarea the native Paste
   * callout CAN service. `navigator.clipboard` only exists in a secure
   * context (#427 precedent: the copy path), so the plain-HTTP-over-
   * Tailscale setup takes the catcher by design, not as an error.
   * @param {{hasClipboardRead: boolean, secure: boolean}} env -
   *   `hasClipboardRead` = navigator.clipboard.readText is callable;
   *   `secure` = window.isSecureContext
   * @returns {'clipboard'|'catcher'}
   */
  function tcPastePath(env) {
    return (env.hasClipboardRead && env.secure) ? 'clipboard' : 'catcher';
  }

  /**
   * Classify whether a completed touch gesture was a clean TAP that should
   * focus the terminal (#574 RC4, pure).
   *
   * On a touch-only device every mouse event is one Safari synthesizes
   * right after a touch, so the #445 ghost-mouse suppression (which
   * swallows all mouse events within 1s of touch activity to protect the
   * copy path) also swallows the synthesized mousedown that used to give
   * xterm's hidden textarea focus — the soft keyboard could never appear.
   * Invisible on hybrid devices, where a real mouse works 1s after the
   * last touch. The fix is a deliberate `term.focus()` on a clean tap's
   * touchend (inside the gesture, so iOS honors it); this predicate is the
   * "clean tap" decision, lifted out so it executes under test (TST-6L2P).
   *
   * @param {{multiTouch: boolean, wasPill: boolean, selectActivated: boolean,
   *   movedPastSlop: boolean}} g - Gesture history: a second finger ever
   *   landed; the touch started on the Copy pill (its tap must stay a
   *   click); long-press select mode activated; the finger moved past the
   *   long-press slop (a scroll, not a tap)
   * @returns {boolean} true when the gesture is a clean tap
   */
  function tcIsFocusTap(g) {
    return !g.multiTouch && !g.wasPill && !g.selectActivated && !g.movedPastSlop;
  }

  /**
   * The URL shape ttyd's bundled xterm WebLinksAddon recognises, verbatim,
   * so a tap opens exactly what a desktop click underlines (#1572). `https?`
   * only: `file:`, `javascript:` and `mailto:` never match.
   */
  const TC_URL_REGEX = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/g;

  /**
   * The URL span that contains a column of a line of terminal text (#1572,
   * pure).
   *
   * @param {string} text - One logical line of the buffer.
   * @param {number} col - A 0-based column into `text`.
   * @returns {{url: string, start: number, end: number}|null} The span
   *   (`end` exclusive), or null when the column is not inside a URL.
   */
  function tcUrlAtColumn(text, col) {
    if (typeof text !== 'string' || !text || !Number.isInteger(col) || col < 0) return null;
    TC_URL_REGEX.lastIndex = 0;
    let m;
    while ((m = TC_URL_REGEX.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (col < start) return null; // matches are in order; past the column now
      if (col < end) return { url: m[0], start, end };
    }
    return null;
  }

  /**
   * The logical line a buffer row belongs to (#1572, pure over a buffer-like
   * object). xterm marks a row that continues the previous one with
   * `isWrapped`; a URL that wrapped is one URL, so the rows before and after
   * the tapped one are joined, and the tapped row's columns are offset into
   * the joined text. Rows before the tapped one are taken untrimmed (they are
   * full width, and the offset must count every cell); the last row is
   * trimmed.
   *
   * @param {{getLine: Function}|null} buffer - An xterm buffer (`term.buffer.active`).
   * @param {number} row - The tapped buffer row.
   * @returns {{text: string, colOffset: number}} The joined line and the
   *   offset of the tapped row's column 0 inside it. Empty when the row is
   *   missing.
   */
  function tcLineTextAround(buffer, row) {
    const empty = { text: '', colOffset: 0 };
    if (!buffer || typeof buffer.getLine !== 'function' || !buffer.getLine(row)) return empty;
    let first = row;
    while (first > 0) {
      const line = buffer.getLine(first);
      if (!line || !line.isWrapped) break;
      first -= 1;
    }
    let last = row;
    for (;;) {
      const next = buffer.getLine(last + 1);
      if (!next || !next.isWrapped) break;
      last += 1;
    }
    let text = '';
    let colOffset = 0;
    for (let r = first; r <= last; r++) {
      const line = buffer.getLine(r);
      const part = line.translateToString(r === last);
      if (r < row) colOffset += part.length;
      text += part;
    }
    return { text, colOffset };
  }

  /**
   * The URL under a buffer cell, or null (#1572).
   *
   * @param {object} term - The xterm.js Terminal (only `buffer.active` is read).
   * @param {{col: number, row: number}|null} cell - A buffer cell.
   * @returns {string|null}
   */
  function tcUrlAtCell(term, cell) {
    if (!term || !cell || !term.buffer || !term.buffer.active) return null;
    const line = tcLineTextAround(term.buffer.active, cell.row);
    const hit = tcUrlAtColumn(line.text, line.colOffset + cell.col);
    return hit ? hit.url : null;
  }

  /**
   * Wire one-finger touch scrolling for a ttyd terminal iframe (#443).
   *
   * The previous per-page shims listened on `.xterm-viewport` — but xterm's
   * screen layer (`.xterm-screen`, later in DOM order, positioned) paints
   * ABOVE the viewport, so touches never reached those listeners. And the
   * listeners were passive, so even when they fired iOS's native pan kept
   * gesture ownership and scrolled the OUTER page instead (the landing
   * page's `.main-scroll` under the Master pane; rubber-band on the session
   * page). Net effect: terminal touch-scroll was dead on iOS on both
   * surfaces.
   *
   * Fix: listen on the element touches actually hit (`.xterm-screen`,
   * falling back to the `.xterm` container, then `body`), make touchmove
   * NON-passive and `preventDefault()` it so the page pan never claims the
   * gesture, and inject `touch-action: none` on the terminal layers as
   * belt-and-braces. Scrolling translates the drag into synthetic WHEEL
   * events dispatched at the terminal — the exact pipeline desktop scrolling
   * uses, so it inherits xterm's own mode handling: with tmux `mouse on`
   * (always, per deploy/tmux.conf) xterm reports the wheel to tmux, which
   * scrolls its server-side history via copy-mode; with mouse tracking off
   * xterm scrolls its local scrollback. The first on-device iteration used
   * `term.scrollLines()` (xterm's local buffer only) and moved nothing —
   * the wheel path is the one proven daily on desktop. Two-finger gestures
   * are left to the browser (the single-touch guard runs before
   * preventDefault, so pinch-zoom is unaffected).
   *
   * A terminal wider than its frame (the Classic page on a phone, #3858) is
   * also panned sideways. Each drag then does one or the other, decided by its
   * first few pixels: a sideways drag that also sent wheel events would put
   * tmux into its history.
   *
   * Idempotent per iframe document (each reload is a fresh document).
   *
   * @param {Window} win - The PARENT window (feature-detects touch support).
   * @param {object} term - The xterm.js Terminal instance inside the iframe.
   * @param {Document} doc - The terminal iframe's document (same-origin).
   * @returns {boolean} true when wired (or already wired), false when
   *   skipped (no touch support, missing args, or no terminal DOM yet).
   */
  function tcWireTerminalTouchScroll(win, term, doc) {
    if (!win || !('ontouchstart' in win)) return false; // desktop doesn't need this
    if (!term || !doc) return false;
    if (doc.tcTouchScrollWired) return true;

    const target = doc.querySelector('.xterm-screen')
      || doc.querySelector('.xterm')
      || doc.body;
    if (!target) return false;
    doc.tcTouchScrollWired = true;

    // Stop iOS granting the gesture to native pan/zoom on any terminal layer.
    const style = doc.createElement('style');
    style.textContent = '.xterm, .xterm-screen, .xterm-viewport { touch-action: none; }';
    doc.head.appendChild(style);

    let lastTouchX = 0;
    let lastTouchY = 0;
    let scrollAccum = 0;
    let axis = null; // which way this drag goes, once a wide terminal has to know
    const AXIS_SLOP = 8; // px a finger moves before that is decided
    const LINE_HEIGHT = 18; // approximate xterm line height in px

    target.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      lastTouchX = e.touches[0].clientX;
      lastTouchY = e.touches[0].clientY;
      scrollAccum = 0;
      axis = null;
    }, { passive: true });

    // NON-passive: preventDefault() keeps the browser's native pan from
    // scrolling the outer page while the finger is on the terminal (#443).
    target.addEventListener('touchmove', (e) => {
      if (doc.tcTouchSelectActive) return; // select mode owns the finger (#445)
      if (e.touches.length !== 1) return;
      e.preventDefault();
      const touch = e.touches[0];
      const deltaX = lastTouchX - touch.clientX; // positive = pan right
      const deltaY = lastTouchY - touch.clientY; // positive = scroll down
      const page = doc.body; // ttyd's page scrolls its body, not the document
      if (page && page.scrollWidth > page.clientWidth) {
        if (!axis) {
          if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < AXIS_SLOP) return;
          axis = Math.abs(deltaX) > Math.abs(deltaY) ? 'x' : 'y';
        }
        if (axis === 'x') {
          page.scrollLeft += deltaX;
          lastTouchX = touch.clientX;
          return;
        }
      }
      lastTouchY = touch.clientY;

      // Emit synthetic wheel events in line-sized batches. Constructed in
      // the IFRAME's realm and dispatched at the touch target so they bubble
      // into xterm's own 'wheel' listener exactly like a desktop wheel.
      // Quantization math is the pure tcQuantizeScrollDelta (UI-9J3F).
      const quantized = tcQuantizeScrollDelta(scrollAccum, deltaY, LINE_HEIGHT);
      scrollAccum = quantized.remainder;
      const linesToScroll = quantized.lines;
      if (linesToScroll !== 0) {
        const iframeWin = doc.defaultView || win;
        const wheel = new iframeWin.WheelEvent('wheel', {
          deltaY: linesToScroll * LINE_HEIGHT,
          deltaMode: 0, // pixels, like a trackpad
          bubbles: true,
          cancelable: true,
          clientX: touch.clientX,
          clientY: touch.clientY
        });
        (e.target || target).dispatchEvent(wheel);
      }
    }, { passive: false });
    return true;
  }

  /**
   * Let a sideways trackpad swipe, or the wheel with Shift held, move a terminal
   * that is wider than its frame (#4119). tmux's mouse mode makes xterm cancel
   * every wheel event, so the browser never moves the page by itself. This
   * listens ahead of xterm, and leaves it every other wheel event.
   *
   * Idempotent per iframe document (each reload is a fresh document).
   *
   * @param {Document} doc - The terminal iframe's document (same-origin).
   * @returns {void}
   */
  function tcWireTerminalWheelPan(doc) {
    if (doc.tcWheelPanWired) return;
    doc.tcWheelPanWired = true;
    doc.addEventListener('wheel', (e) => {
      const page = doc.body; // ttyd's page scrolls its body, not the document
      const turned = e.shiftKey && !e.deltaX; // macOS turns Shift + wheel sideways itself
      const across = turned ? e.deltaY : e.deltaX;
      const along = turned ? 0 : e.deltaY;
      if (Math.abs(across) <= Math.abs(along) || page.scrollWidth <= page.clientWidth) return;
      e.preventDefault();
      e.stopPropagation();
      page.scrollLeft += across;
    }, { capture: true, passive: false });
  }

  /**
   * Let `Ctrl+V` and OS-level voice dictation reach xterm's native paste on
   * Windows (#2458).
   *
   * A keydown with `ctrlKey: true` and `key: 'v'` is the ASCII control
   * character SYN (`0x16`, `^V`) to xterm/ttyd, so its own keydown handler
   * consumes the event and calls `preventDefault()`/`stopPropagation()` —
   * which stops the browser from ever firing the native `paste` event.
   * Voice dictation tools (Windows Voice Typing, Wispr Flow, Dragon) hit the
   * exact same wall: they transcribe speech onto the OS clipboard and send a
   * synthetic `Ctrl+V` to the focused window.
   *
   * Fix: a capture-phase listener on the iframe document sees the keydown
   * BEFORE xterm's own handler. For a plain `Ctrl+V` on a Windows client it
   * calls `event.stopImmediatePropagation()` so xterm's handler never runs
   * and never sends `^V` — but deliberately does NOT call
   * `preventDefault()`, so the browser's default paste behavior proceeds and
   * xterm's own `paste` listener (bound to the textarea) catches the text and
   * forwards it over the WebSocket in bracketed-paste mode.
   *
   * Windows detection checks `navigator.platform`, `navigator.userAgent` AND
   * `navigator.userAgentData.platform`: Chromium on Windows 11 increasingly
   * deprecates or freezes `navigator.platform`, returning an empty or generic
   * value.
   *
   * Idempotent per iframe document (each reload is a fresh document).
   *
   * @param {Window} win - The PARENT window (fallback `navigator` source).
   * @param {object} term - The xterm.js Terminal instance inside the iframe.
   * @param {Document} doc - The terminal iframe's document (same-origin).
   * @returns {boolean} true when wired (or already wired), false when
   *   skipped (missing args, or not a Windows client).
   */
  function tcWireWindowsTerminalPaste(win, term, doc) {
    const nav = (doc && doc.defaultView && doc.defaultView.navigator) || (win && win.navigator);
    const isWin = Boolean(nav) && (
      /Win/i.test(nav.platform || '')
      || /Windows/i.test(nav.userAgent || '')
      || Boolean(nav.userAgentData && /Windows/i.test(nav.userAgentData.platform || ''))
    );
    if (!doc || !term || !isWin) return false;
    if (doc._tcWindowsPasteWired) return true;
    doc._tcWindowsPasteWired = true;
    doc.addEventListener('keydown', (event) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
          || event.isComposing || String(event.key).toLowerCase() !== 'v') return;
      const target = event.target;
      if (!target || !(target === term.textarea
          || (term.element && term.element.contains(target))
          || target === doc.body || target === doc.documentElement)) return;
      if (term.textarea && typeof term.textarea.focus === 'function' && doc.activeElement !== term.textarea) {
        try { term.textarea.focus(); } catch (_) { /* focus is best-effort; the paste still proceeds */ }
      }
      // Do NOT preventDefault: that would cancel the browser's native paste too.
      event.stopImmediatePropagation();
    }, true);
    return true;
  }

  /**
   * Make a PLAIN drag copy terminal text to the CLIENT clipboard (#445) —
   * and give touch devices a selection gesture (long-press) for the first
   * time.
   *
   * TC operators are mostly remote: a drag-selection must land on the
   * clipboard of the device the browser runs on, not the host. #432 built
   * that transport (modifier+drag forces a LOCAL xterm selection → ttyd
   * copy-on-select ✂ → client clipboard, plus the mouseup re-copy), but the
   * modifier is undiscoverable and touch devices have no modifier at all.
   *
   * This helper funnels the natural gestures into that same verified path:
   *
   * - DESKTOP: a capture-phase rewriter intercepts plain button-0 drags
   *   while the terminal app owns the mouse (`term.modes.mouseTrackingMode`
   *   !== 'none'), and re-dispatches them with BOTH force-selection
   *   modifiers set — xterm's own platform check picks the one it honors
   *   (`shouldForceSelection` is `altKey && macOptionClickForcesSelection`
   *   on Mac and `shiftKey` everywhere else; it classifies iOS as
   *   NOT-Mac). xterm then runs its own local-selection machinery, so
   *   highlight, ✂ copy-on-select, and the #431 mouseup re-copy all come
   *   free. Real modifier gestures pass through untouched; so does
   *   right-click (context-menu copy) and everything when the app is NOT
   *   tracking the mouse (plain drag already selects locally there).
   *   Trade-off (documented in #445): while tracking, plain clicks/drags no
   *   longer reach the TUI — selection wins. `altClickMovesCursor` is
   *   forced off so rewritten clicks can't become arrow-key spam, and a
   *   post-touch ghost-mouse window swallows iOS's synthesized mice.
   *
   * - TOUCH: long-press (450ms, <12px slop) enters select mode — the
   *   finger position maps to buffer cells and drives xterm's public
   *   `select(col, row, length)` API directly (NO synthetic mouse events:
   *   iOS's touch→mouse translation proved unreliable on-device).
   *   Releasing surfaces a native-iOS-style Copy pill; the pill's TAP —
   *   a real click in THIS document — performs the clipboard write, since
   *   Safari refused every touchend-time write and scopes gesture
   *   permission to the touched frame. The touch-scroll shim (#443)
   *   yields while select mode is active (`doc.tcTouchSelectActive`).
   *
   * Synthetic mouse events (desktop rewriter only) are tagged
   * (`tcSynthetic`) and skipped by the rewriter, so they can't loop.
   * Idempotent per iframe document.
   *
   * @param {Window} win - The PARENT window (platform + touch detection).
   * @param {object} term - The xterm.js Terminal instance inside the iframe.
   * @param {Document} doc - The terminal iframe's document (same-origin).
   * @returns {boolean} true when wired (or already wired), false when skipped.
   */
  function tcWireTerminalDragCopy(win, term, doc) {
    if (!win || !term || !doc) return false;
    if (doc.tcDragCopyWired) return true;
    doc.tcDragCopyWired = true;

    // Rewritten clicks carry the modifier — without this, xterm's default
    // altClickMovesCursor=true would turn every plain click into a burst of
    // synthetic arrow keys aimed at the TUI.
    if (term.options) term.options.altClickMovesCursor = false;

    const iframeWin = doc.defaultView || win;

    // Stop iOS's long-press callout/magnifier from fighting select mode.
    const style = doc.createElement('style');
    style.textContent = '.xterm, .xterm-screen { -webkit-touch-callout: none; }';
    doc.head.appendChild(style);

    /**
     * Clone a mouse event with both force-selection modifiers applied
     * (desktop rewriter only — the touch path never synthesizes mice).
     * @param {string} type - Mouse event type to create.
     * @param {MouseEvent} src - Source event.
     * @param {number} [detail] - Click count (clones carry theirs).
     * @returns {MouseEvent}
     */
    function forcedMouseEvent(type, src, detail) {
      const evt = new iframeWin.MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: iframeWin,
        detail: detail !== undefined ? detail : (src.detail || 0),
        screenX: src.screenX,
        screenY: src.screenY,
        clientX: src.clientX,
        clientY: src.clientY,
        ctrlKey: !!src.ctrlKey,
        metaKey: !!src.metaKey,
        // BOTH force-selection modifiers, and xterm's own platform check
        // picks the one it honors: its shouldForceSelection wants altKey on
        // a Mac (with macOptionClickForcesSelection armed) and shiftKey
        // everywhere else — and it classifies iOS as NOT-Mac, which is why
        // an alt-only synthetic did nothing on iPhone (found on-device).
        altKey: true,
        shiftKey: true,
        button: 0,
        buttons: type === 'mouseup' ? 0 : 1
      });
      evt.tcSynthetic = true;
      return evt;
    }

    // ── Desktop: capture-phase plain-drag rewriter ──

    let rewriting = false;
    // Ghost-mouse suppression (#445 iteration 5): after a touch sequence,
    // iOS synthesizes mouse events at the lift point. Left alone they fell
    // into the rewriter, force-selected ONE cell where the finger lifted,
    // and copy-on-select overwrote the just-copied drag selection with that
    // single character. Any touch activity opens a window during which real
    // mouse events are swallowed outright. Real mice (no touch) never set
    // the timestamp; a hybrid device's mouse works again 1s after touching.
    const GHOST_MOUSE_MS = 1000;
    let lastTouchTs = 0;

    /**
     * Rewrite eligibility for a REAL mousedown: plain left button while the
     * terminal app owns the mouse. Modifier-carrying gestures and non-left
     * buttons pass through; when the app is not tracking, plain drags
     * already produce a local selection natively.
     * @param {MouseEvent} e
     * @returns {boolean}
     */
    function shouldRewrite(e) {
      if (e.button !== 0 || e.altKey || e.shiftKey) return false;
      try {
        const mode = term.modes && term.modes.mouseTrackingMode;
        return mode !== undefined && mode !== 'none';
      } catch (_) {
        return false;
      }
    }

    /**
     * Capture-phase handler: swallow the real event and re-dispatch it with
     * the force-selection modifier for the duration of one button-0 drag.
     * @param {MouseEvent} e
     */
    function rewrite(e) {
      if (e.tcSynthetic) return;
      if (lastTouchTs && Date.now() - lastTouchTs < GHOST_MOUSE_MS) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (e.type === 'mousedown') {
        if (!shouldRewrite(e)) return;
        rewriting = true;
      } else {
        if (!rewriting) return;
        if (e.type === 'mouseup') rewriting = false;
        // Stuck-drag guard: if the button was released OUTSIDE this iframe
        // document, no mouseup ever arrives here — the next real hover move
        // reports buttons===0. Disarm and pass it through instead of
        // extending a phantom selection.
        if (e.type === 'mousemove' && e.buttons === 0) {
          rewriting = false;
          return;
        }
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      e.target.dispatchEvent(forcedMouseEvent(e.type, e));
    }

    doc.addEventListener('mousedown', rewrite, { capture: true });
    doc.addEventListener('mousemove', rewrite, { capture: true });
    doc.addEventListener('mouseup', rewrite, { capture: true });

    // ── Touch: long-press enters select mode (direct xterm selection) ──
    //
    // Touch does NOT go through synthetic mouse events: iOS Safari's
    // touch→mouse translation proved unreliable on-device (2 iterations —
    // events dropped or re-routed to the app). Instead the finger position
    // maps straight to buffer cells and drives xterm's public
    // `select(col, row, length)` API — deterministic, no modifier
    // semantics, and the highlight itself is the feedback.

    const LONG_PRESS_MS = 450;
    const SLOP_PX = 12;
    let pressTimer = null;
    // Where the current single-finger gesture started. `pressTimer` alone
    // says whether a long-press is still armed; the point outlives it so the
    // touchend link check (#1572) can ask what was under the finger.
    let pressPoint = null;
    let selectAnchor = null;
    let lastPoint = null;
    let pendingCopyText = '';

    // Tap-to-focus gesture history (#574 RC4) — reset on each fresh
    // single-finger touchstart, classified by tcIsFocusTap at touchend.
    let gestureMultiTouch = false;
    let gestureWasPill = false;
    let gestureSelectActivated = false;
    let gestureMovedPastSlop = false;

    // The copy itself happens from a TAP on a visible Copy pill — the same
    // click-in-same-document flow as the #435-proven upload copy buttons.
    // Copying directly in touchend never satisfied Safari's gesture rules
    // on-device (iterations 4-6), and a pill matches native iOS selection
    // UX anyway. State-driven show/hide only — no timers (#98/#268).
    const pill = doc.createElement('button');
    pill.textContent = 'Copy';
    pill.setAttribute('style',
      'display:none;position:fixed;z-index:2147483647;min-width:64px;' +
      'min-height:44px;padding:10px 18px;border:none;border-radius:22px;' +
      'background:#2e7d32;color:#fff;font:600 16px -apple-system,sans-serif;' +
      'box-shadow:0 2px 10px rgba(0,0,0,0.5);');
    doc.body.appendChild(pill);

    /** Hide the Copy pill and forget the pending text. */
    function hidePill() {
      pill.style.display = 'none';
      pendingCopyText = '';
    }

    /**
     * Show the Copy pill near a viewport point (clamped on-screen, offset
     * above the finger so it isn't covered).
     * @param {{clientX: number, clientY: number}} pt
     */
    function showPill(pt) {
      const vw = doc.documentElement.clientWidth || 320;
      const left = Math.max(8, Math.min(vw - 88, pt.clientX - 40));
      const top = Math.max(8, pt.clientY - 64);
      pill.style.left = left + 'px';
      pill.style.top = top + 'px';
      pill.style.display = 'block';
    }

    pill.addEventListener('click', () => {
      const text = pendingCopyText || term.getSelection();
      if (text) tcCopyToClipboard(text, doc);
      hidePill();
    });

    /**
     * Map a touch point to xterm BUFFER coordinates (viewport-adjusted).
     * @param {Touch} t - A Touch point (clientX/clientY).
     * @returns {{col: number, row: number}|null} null when the terminal DOM
     *   or geometry is unavailable.
     */
    function cellFromTouch(t) {
      const screen = doc.querySelector('.xterm-screen');
      if (!screen || !term.cols || !term.rows) return null;
      const rect = screen.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const viewportY = (term.buffer && term.buffer.active) ? term.buffer.active.viewportY : 0;
      // Clamp + viewport mapping is the pure tcCellFromPoint (UI-9J3F).
      return tcCellFromPoint(t, rect, term.cols, term.rows, viewportY);
    }

    /**
     * Select from anchor to the current cell (either direction).
     * @param {{col: number, row: number}} from
     * @param {{col: number, row: number}} to
     */
    function applySelection(from, to) {
      // Anchor swap + length math is the pure tcSelectionSpan (UI-9J3F).
      const span = tcSelectionSpan(from, to, term.cols);
      try {
        term.select(span.col, span.row, span.length);
      } catch (_) { /* geometry raced a resize — next move re-selects */ }
    }

    /** Cancel a pending long-press timer (the press point is kept for touchend). */
    function cancelPress() {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
    }

    doc.addEventListener('touchstart', (e) => {
      lastTouchTs = Date.now();
      if (e.touches.length === 1) {
        // Fresh gesture — reset the tap classification (#574 RC4)
        gestureMultiTouch = false;
        gestureWasPill = e.target === pill;
        gestureSelectActivated = false;
        gestureMovedPastSlop = false;
      } else {
        gestureMultiTouch = true;
      }
      if (e.target === pill) return; // the pill's own tap must stay a click
      hidePill(); // any new terminal touch dismisses a pending pill
      if (e.touches.length !== 1) {
        cancelPress();
        return;
      }
      const t = e.touches[0];
      pressPoint = { clientX: t.clientX, clientY: t.clientY };
      // Fresh gesture — drop the previous gesture's pill anchor so a
      // no-drag long-press can't surface a stale-positioned pill.
      lastPoint = null;
      pressTimer = setTimeout(() => {
        pressTimer = null;
        if (!pressPoint) return;
        const cell = cellFromTouch(pressPoint);
        if (!cell) return;
        // Enter select mode: anchor + a one-cell selection as the visual cue.
        // gestureSelectActivated deliberately shadows tcTouchSelectActive for
        // the tap classifier: endSelect clears the live flag BEFORE touchend
        // classifies the gesture, so only this sticky copy can veto the focus.
        doc.tcTouchSelectActive = true;
        gestureSelectActivated = true;
        selectAnchor = cell;
        lastPoint = pressPoint; // pill anchor even if the finger never moves
        applySelection(cell, cell);
      }, LONG_PRESS_MS);
    }, { passive: true });

    // NON-passive: in select mode the finger drives the selection, so the
    // terminal/page must not also scroll.
    doc.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (doc.tcTouchSelectActive && selectAnchor) {
        e.preventDefault();
        lastPoint = { clientX: t.clientX, clientY: t.clientY };
        const cell = cellFromTouch(t);
        if (cell) applySelection(selectAnchor, cell);
        return;
      }
      // Still waiting on the long-press: real movement means a scroll intent.
      if (pressTimer && pressPoint &&
          (Math.abs(t.clientX - pressPoint.clientX) > SLOP_PX ||
           Math.abs(t.clientY - pressPoint.clientY) > SLOP_PX)) {
        gestureMovedPastSlop = true; // a scroll, not a tap (#574 RC4)
        cancelPress();
      }
    }, { passive: false });

    const endSelect = () => {
      lastTouchTs = Date.now();
      cancelPress();
      if (!doc.tcTouchSelectActive) return;
      doc.tcTouchSelectActive = false;
      selectAnchor = null;
      // No direct clipboard write here — Safari's gesture rules refused
      // every touchend-time attempt on-device (iterations 4-6). Instead,
      // stage the text and surface the Copy pill; its tap is a real click
      // in this same document, the one flow Safari always honors (#435).
      try {
        pendingCopyText = term.getSelection() || '';
      } catch (_) {
        pendingCopyText = '';
      }
      if (pendingCopyText && lastPoint) {
        showPill(lastPoint);
      }
    };
    doc.addEventListener('touchend', () => {
      endSelect();
      // Tap-to-focus (#574 RC4): the ghost-mouse suppression above swallows
      // the synthesized mousedown that used to focus xterm's textarea, so a
      // clean tap must focus it deliberately — here, inside the touchend
      // gesture window, where iOS raises the soft keyboard. touchcancel
      // never focuses (the system took the gesture back).
      if (tcIsFocusTap({
        multiTouch: gestureMultiTouch,
        wasPill: gestureWasPill,
        selectActivated: gestureSelectActivated,
        movedPastSlop: gestureMovedPastSlop
      })) {
        // A clean tap on a URL opens it instead of focusing (#1572). xterm's
        // own link handling needs the mouse events the ghost-mouse guard
        // above swallows on touch, so the answer comes from the buffer text
        // under the finger. Opened here, inside the gesture, so the browser's
        // popup rules allow it; not focused, so the keyboard stays down.
        let url = null;
        try {
          const cell = pressPoint ? cellFromTouch(pressPoint) : null;
          url = cell ? tcUrlAtCell(term, cell) : null;
        } catch (err) {
          // A disposed terminal or a raced resize: fall through to focus.
          // Logged, like the focus catch below, so a remote Web Inspector can
          // tell "no URL under the finger" from "the check threw".
          url = null;
          if (iframeWin.console) iframeWin.console.debug('tc tap-to-open check skipped:', err);
        }
        if (url) {
          try {
            // `open` returns null with 'noopener' whether or not a tab opened,
            // so the attempt is logged: a declined popup otherwise leaves no
            // tab, no keyboard and no trace.
            if (iframeWin.console) iframeWin.console.debug('tc tap-to-open:', url);
            iframeWin.open(url, '_blank', 'noopener');
          } catch (err) {
            if (iframeWin.console) iframeWin.console.debug('tc tap-to-open failed:', err);
          }
          return;
        }
        try {
          term.focus();
        } catch (err) {
          // Terminal disposed mid-gesture — nothing to focus. Logged so a
          // remote Web Inspector can tell a throw from a predicate rejection.
          if (iframeWin.console) iframeWin.console.debug('tc tap-to-focus skipped:', err);
        }
      }
    }, { passive: true });
    doc.addEventListener('touchcancel', endSelect, { passive: true });

    return true;
  }

  /**
   * Is the soft keyboard up, and how much of the page is still visible
   * (#1570, pure)?
   *
   * iOS Safari shrinks only the VISUAL viewport when the keyboard opens: the
   * layout viewport, and with it `100dvh`, stays under the keyboard. Chrome
   * on Android does the same unless the viewport meta asks otherwise. A
   * keyboard takes 250px or more on every current phone; the collapsing
   * browser toolbar moves `innerHeight` and the visual height together, so
   * their difference stays small. 100px tells the two apart. Pinch-zoom also
   * shrinks the visual viewport's height (in CSS px it is the layout height
   * divided by the scale), so the comparison is made at layout scale:
   * `height * scale` against the window. A zoomed page with no keyboard is
   * not a keyboard.
   *
   * @param {{height: number, offsetTop: number, scale?: number}|null} vv - `window.visualViewport`.
   * @param {number} innerHeight - `window.innerHeight`.
   * @returns {{height: number, top: number}|null} The visible height and the
   *   visual viewport's offset from the layout viewport's top, in whole CSS
   *   px, while the keyboard is up; null otherwise.
   */
  function tcVisualViewportVars(vv, innerHeight) {
    if (!vv || !Number.isFinite(vv.height) || vv.height <= 0 || !Number.isFinite(innerHeight)) return null;
    const scale = Number.isFinite(vv.scale) && vv.scale > 0 ? vv.scale : 1;
    if (innerHeight - vv.height * scale < 100) return null;
    return { height: Math.round(vv.height), top: Math.round(vv.offsetTop || 0) };
  }

  /**
   * Publish the visible area on the root while the soft keyboard is up
   * (#1570): `--tc-visual-height`, `--tc-visual-top` and
   * `data-tc-keyboard="open"`, all removed when it closes. The stylesheets
   * read them only under that attribute, so a page with no keyboard is
   * untouched. Follows `visualViewport`'s own resize and scroll events;
   * no timers.
   *
   * @param {Window} win - The page window.
   * @param {Document} doc - Its document.
   * @returns {boolean} true when wired (or already wired), false when the
   *   browser has no `visualViewport`.
   */
  function tcWireVisualViewport(win, doc) {
    if (!win || !doc || !win.visualViewport || !doc.documentElement) return false;
    if (win.tcVisualViewportWired) return true;
    win.tcVisualViewportWired = true;
    const root = doc.documentElement;
    const apply = () => {
      const vars = tcVisualViewportVars(win.visualViewport, win.innerHeight);
      if (vars) {
        root.style.setProperty('--tc-visual-height', vars.height + 'px');
        root.style.setProperty('--tc-visual-top', vars.top + 'px');
        root.setAttribute('data-tc-keyboard', 'open');
      } else {
        root.style.removeProperty('--tc-visual-height');
        root.style.removeProperty('--tc-visual-top');
        root.removeAttribute('data-tc-keyboard');
      }
    };
    win.visualViewport.addEventListener('resize', apply);
    win.visualViewport.addEventListener('scroll', apply);
    apply();
    return true;
  }

  /**
   * Wire a ttyd terminal iframe with the full TangleClaw terminal stack:
   * theme, the #431 ⌥+drag local-selection override, the #443 touch-scroll
   * shim, the #445 plain-drag/long-press copy path, the #2458 Windows
   * `Ctrl+V`/dictation paste fix, and the #3712 `beforeunload` suppression.
   * One readiness retry loop shared by every terminal surface (session
   * terminal, landing Master pane, in-session Master drawer) — the per-page
   * copies of this loop are what let #443's dead shim ship twice.
   *
   * Registers a `load` listener that, on EVERY load, polls for the xterm
   * instance (ttyd initializes it asynchronously after iframe load — the old
   * load-time wiring raced xterm init, #443) and wires everything once
   * `term.options` exists ({@link tcRunTerminalReadiness}). Call BEFORE
   * setting `frame.src`. Cross-origin
   * frames (OpenClaw webui sessions) throw on `contentWindow` access — the
   * loop swallows that and gives up after its retry budget.
   *
   * #3712/#3729: ttyd's terminal page arms a leave-site warning, reasonable
   * for ttyd used standalone and wrong here, where the iframe stays mounted
   * (under "Under the Hood", or behind Settings/the Wizard) for as long as
   * the dashboard tab is open. A same-origin iframe's own `beforeunload`
   * fires on ANY top-level navigation or tab close of the embedding page,
   * so the backgrounded terminal blocked closing the tab. Every load of the
   * frame is guarded by {@link tcSuppressFrameLeaveAlert} (see there for
   * why clearing `onbeforeunload` alone never stopped it).
   *
   * @param {Window} win - The PARENT window (touch/platform detection + timers).
   * @param {HTMLIFrameElement} frame - The terminal iframe (same-origin ttyd).
   * @param {() => string} getTheme - Returns the operator theme key at wire
   *   time ('dark', 'light', 'high-contrast'); read lazily so config loaded
   *   after the call still wins.
   * @param {() => void} [onReady] - Called after each load, once the terminal
   *   exists and is wired (#3858).
   * @returns {boolean} true when the frame is wired (its listener registered now or earlier).
   */
  function tcWireTerminalFrame(win, frame, getTheme, onReady) {
    if (!win || !frame) return false;
    // #3729: every load of the frame — the first, and each later one a
    // reattach re-navigates it to — is a fresh window, so the whole stack
    // (theme, copy/paste, touch scroll, leave-alert guard) is applied anew
    // on each. One listener per frame however many times a surface re-wires
    // it; the most recent call's window and theme getter are the ones used.
    frame._tcTerminalWiring = { win, getTheme, onReady };
    if (frame._tcTerminalWired) return true;
    frame._tcTerminalWired = true;
    frame.addEventListener('load', () => {
      const wiring = frame._tcTerminalWiring;
      tcRunTerminalReadiness(wiring.win, frame, wiring.getTheme, wiring.onReady);
    });
    return true;
  }

  /**
   * One load's readiness pass for {@link tcWireTerminalFrame}: polls for the
   * xterm instance ttyd creates asynchronously after load, and wires the
   * full terminal stack once `term.options` exists. The leave-alert guard
   * goes on at the very first tick, before xterm is ready, and again at the
   * confirmed-ready point. Gives up after its retry budget (a cross-origin
   * webui frame throws on every access).
   * @param {Window} win - The PARENT window (touch/platform detection + timers).
   * @param {HTMLIFrameElement} frame - The terminal iframe.
   * @param {() => string} getTheme - Returns the operator theme key, read now.
   * @param {() => void} [onReady] - Called once the terminal is wired.
   */
  function tcRunTerminalReadiness(win, frame, getTheme, onReady) {
    let attempts = 0;
    const tryApply = () => {
      if (frame._adminRaw && !frame.isConnected) return;
      let iframeWin;
      try {
        iframeWin = frame.contentWindow;
        tcSuppressFrameLeaveAlert(iframeWin); // every tick: idempotent, and the earliest tick wins
        const term = iframeWin && (iframeWin.term || iframeWin.terminal);
        if (term && term.options) {
          tcApplyTerminalTheme(term, getTheme ? getTheme() : 'dark');
          const doc = frame.contentDocument;
          tcEnableLocalSelectionOverride(term, doc);
          if (doc) {
            tcWireTerminalTouchScroll(win, term, doc);
            tcWireTerminalWheelPan(doc);
            tcWireTerminalDragCopy(win, term, doc);
            tcWireWindowsTerminalPaste(win, term, doc);
          }
          tcSuppressFrameLeaveAlert(iframeWin); // once more at the confirmed-ready point
          if (onReady) onReady();
          return;
        }
      } catch (_) { /* not ready or cross-origin (webui) — retry below */ }
      if (++attempts < 20) win.setTimeout(tryApply, 250);
    };
    tryApply();
  }

  /**
   * Stop a same-origin terminal frame (ttyd) from ever arming the browser's
   * native "Leave site?" confirmation for the page that embeds it (#3729).
   *
   * ttyd 1.7 registers its warning with `addEventListener('beforeunload')`
   * — not the `onbeforeunload` property — and the listener calls
   * `preventDefault()` unconditionally (which alone arms Chrome's dialog)
   * and sets `returnValue`. It registers it on every websocket (re)connect,
   * often BEFORE this guard first runs. Nulling `onbeforeunload` never
   * touched it, nothing here holds a reference to remove it by, and an
   * earlier-registered listener cannot be outrun: on a Window target the
   * browser runs listeners in registration order, capture or not. So the
   * guard disarms what the listener DOES, in the frame's own realm, which
   * holds whenever and however often ttyd registers it:
   *
   * 1. `Event.prototype.preventDefault` ignores a `beforeunload` event (every
   *    other event cancels exactly as before — ttyd's keyboard handling
   *    depends on that), and so does the legacy `returnValue = false` form.
   * 2. `BeforeUnloadEvent.prototype.returnValue` ignores writes.
   * 3. `onbeforeunload` is pinned to null on the frame's window.
   * 4. Later `beforeunload` registrations are dropped, so they never pile up.
   *
   * Idempotent per window (a fresh load is a fresh window and realm, guarded
   * anew). Never thrown: a cross-origin or torn-down frame is left alone.
   *
   * @param {Window|null|undefined} frameWin - The terminal frame's contentWindow.
   * @returns {boolean} true when the guard was installed by this call.
   */
  function tcSuppressFrameLeaveAlert(frameWin) {
    if (!frameWin) return false;
    try {
      frameWin.onbeforeunload = null; // every call, in case the slot below could not be pinned
      if (frameWin._tcLeaveAlertSuppressed) return false;
      frameWin._tcLeaveAlertSuppressed = true;
      const isLeave = (evt) => Boolean(evt) && evt.type === 'beforeunload';
      const eventProto = frameWin.Event && frameWin.Event.prototype;
      if (eventProto && typeof eventProto.preventDefault === 'function') {
        const nativePreventDefault = eventProto.preventDefault;
        eventProto.preventDefault = function tcPreventDefault() {
          if (isLeave(this)) return undefined;
          return nativePreventDefault.call(this);
        };
        tcWrapSetter(eventProto, 'returnValue', isLeave);
      }
      const leaveProto = frameWin.BeforeUnloadEvent && frameWin.BeforeUnloadEvent.prototype;
      if (leaveProto) tcWrapSetter(leaveProto, 'returnValue', () => true);
      try {
        Object.defineProperty(frameWin, 'onbeforeunload', {
          configurable: true, get: () => null, set: () => {}
        });
      } catch (_) { /* a non-configurable handler slot: the per-tick null above still applies */ }
      if (typeof frameWin.addEventListener === 'function') {
        const nativeAdd = frameWin.addEventListener;
        frameWin.addEventListener = function tcFilteredAddEventListener(type, ...rest) {
          if (type === 'beforeunload') return undefined;
          return nativeAdd.call(this, type, ...rest);
        };
      }
      return true;
    } catch (_) {
      // prawduct:allow prawduct/broad-except -- a cross-origin or torn-down frame throws on any property access; it is not ttyd and has no warning to suppress
      return false;
    }
  }

  /**
   * Make an accessor property's setter ignore writes for which `skip`
   * returns true (the getter is untouched). A no-op when the property is
   * missing, not an accessor, or not configurable.
   * @param {object} proto - The prototype that owns the accessor.
   * @param {string} name - The property name.
   * @param {(target: object) => boolean} skip - Called with the receiver.
   * @returns {boolean} true when the setter was wrapped.
   */
  function tcWrapSetter(proto, name, skip) {
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || !desc.configurable || typeof desc.set !== 'function') return false;
    const nativeSet = desc.set;
    Object.defineProperty(proto, name, Object.assign({}, desc, {
      set(value) { if (!skip(this)) nativeSet.call(this, value); }
    }));
    return true;
  }

  /**
   * The give-up message `pollServerBackAndReload` shows when 15 seconds of
   * polling never saw the new process (#1555). Distinguishes a FAILED
   * restart from a merely SLOW one by the ACTUAL SEQUENCE, not merely
   * whether any one poll ever saw the old start time: an early poll
   * reporting the pre-restart `startedAt` is the expected, normal shape of
   * a restart in progress (the old process is still exiting), so a single
   * early old-start-time response followed by every later poll failing to
   * connect is the ordinary dead-window pattern, not proof the process was
   * never replaced — conflating the two was PRR-B's R-Gate WARNING W1.
   * Only the LAST poll's own outcome can say "still answering as the old
   * process, right up to the 15s mark" vs. "never answered after that."
   * Names the platform's own diagnostic log command so there's somewhere
   * to look next.
   *
   * @param {object} signals
   * @param {string|null} signals.mechanism - `'launchctl'` or `'systemctl'`,
   *   from the restart response, or null when unknown.
   * @param {boolean} signals.everConnected - Any poll got a response at all.
   * @param {'old'|'no-response'|null} signals.lastOutcome - What the MOST
   *   RECENT poll saw: `'old'` (connected, still the pre-restart
   *   `startedAt`) or `'no-response'` (failed to connect or gave no
   *   `startedAt`). Never `'new'` — that outcome reloads immediately and
   *   never reaches a give-up message.
   * @returns {string}
   */
  function tcRestartGiveUpMessage(signals) {
    const diagnostic = signals.mechanism === 'systemctl'
      ? ' Check `journalctl --user -u tangleclaw.service` for why.'
      : signals.mechanism === 'launchctl'
        ? ' Check ~/Library/Logs/TangleClaw/ (or `launchctl print gui/$(id -u)/com.tangleclaw.server`) for why.'
        : '';
    // 15 seconds and 30 polls have already elapsed by the time this runs —
    // "may still be slow" is not an available reading at this point, only
    // WHICH failure: the process that answered right up to the end never
    // exited, or it did exit (or never started answering at all) and never
    // came back.
    if (signals.lastOutcome === 'old') {
      return `Restart failed: the server was still reporting its pre-restart start time at the 15-second mark — the running process was never replaced.${diagnostic}`;
    }
    if (signals.everConnected) {
      return `Restart failed: the server exited and never came back online within 15 seconds.${diagnostic}`;
    }
    return `Restart failed: the server never came back online within 15 seconds.${diagnostic}`;
  }

  /**
   * Create the restart plumbing a page needs to put the server through a
   * restart and come back onto it.
   *
   * Lives here, not beside either caller, because it has two of them that are
   * not on the same page: the dashboard's stale-server restart (#235) and the
   * update beacon's apply-and-restart (#229), which the session page also runs
   * since #931 put one beacon on both surfaces. A copy per caller is how the
   * update pill and the session badge drifted apart before #931 replaced
   * them with one beacon.
   *
   * @param {object} deps
   * @param {Function} deps.api - The page's `api()` from `tcCreateApi`.
   * @param {Function} deps.apiMutate - The page's `apiMutate()`.
   * @param {Window} deps.win - The window, for its dialogs, timers and
   *   `location`. Injected so the flow runs under test without a browser.
   * @returns {{postServerRestart: Function, pollServerBackAndReload: Function}}
   */
  function tcCreateRestartFlow(deps) {
    const api = deps.api;
    const apiMutate = deps.apiMutate;
    const win = deps.win;
    // The mechanism the last successful restart response named ('launchctl'
    // or 'systemctl'), so pollServerBackAndReload's give-up message can name
    // the right platform's diagnostic log command (#1555) without either
    // caller having to thread it through.
    let lastRestartMechanism = null;

    /**
     * POST the restart, honoring the wrap-in-progress guard (#602). A wrap
     * holds state in the server process, so restarting mid-wrap kills it and
     * orphans its AI content steps (the 2026-07-16 incident). On that
     * refusal, ask the operator explicitly and retry with `{force:true}` only
     * on a yes.
     *
     * @returns {Promise<object|null>} The restart response, or null when the
     *   POST failed / the operator declined to force.
     */
    async function postServerRestart() {
      let resp = await apiMutate('/api/server/restart', 'POST', {});
      const risk = {
        WRAP_RESTART_BLOCKED: 'Force the restart anyway? The running wrap will be killed mid-pipeline.',
        // The server has already waited for the update by now (#4207).
        UPDATE_RUNNING: 'Restart anyway? Only do this if the update is stuck: the server could start from a half-updated checkout.'
      }[api.lastErrorCode];
      if (!resp && risk) {
        if (!win.confirm(`${api.lastError}\n\n${risk}`)) return null;
        resp = await apiMutate('/api/server/restart', 'POST', { force: true });
      }
      if (resp && typeof resp.mechanism === 'string') lastRestartMechanism = resp.mechanism;
      return resp;
    }

    /**
     * Poll `/api/server-info` until the process reports a `startedAt`
     * different from `oldStartedAt` (the new process is up), then full-reload
     * so the browser picks up any fresh static assets.
     *
     * **No timer-driven blind reload** (the no-UI-timers rule, #98/#268):
     * without a baseline `startedAt` we cannot detect when the new process is
     * actually up, so we abort honestly — let the operator refresh — rather
     * than reload onto a possibly-dead server. The reload that does happen
     * fires on an OBSERVED state change, never on elapsed time alone.
     *
     * 30 polls at 500ms = 15s of patience; the restart itself typically takes
     * ~3s. Each poll tolerates a failed fetch (the in-between window when the
     * old process is dead but the new one hasn't bound the port yet), but
     * also records its own outcome, overwriting the last one — only the
     * MOST RECENT poll's outcome is trustworthy evidence of the end state
     * (#1555): an early success reporting the OLD start time is the
     * expected shape of a restart in progress, not proof the process never
     * exited, so the give-up message is built from the last poll alone,
     * never "any poll ever."
     *
     * @param {string|null} oldStartedAt - Pre-restart `startedAt` baseline.
     * @param {() => void} restore - Clears the caller's in-flight latch and
     *   restores its button on any give-up path.
     * @returns {void}
     */
    function pollServerBackAndReload(oldStartedAt, restore) {
      if (!oldStartedAt) {
        restore();
        win.alert('Could not read server state to confirm the restart. The server may still be coming back — refresh the page in a moment to check.');
        return;
      }
      const POLL_INTERVAL_MS = 500;
      const POLL_MAX_ATTEMPTS = 30;
      let attempt = 0;
      let everConnected = false;
      // What the MOST RECENT poll saw — overwritten every attempt, so the
      // give-up message reflects the sequence's end state, not whether any
      // earlier poll (expectedly) saw the old process mid-exit (#1555 W1).
      let lastOutcome = null;
      const poll = win.setInterval(async () => {
        attempt++;
        try {
          const info = await api('/api/server-info');
          if (info) {
            everConnected = true;
            if (info.startedAt && info.startedAt !== oldStartedAt) {
              win.clearInterval(poll);
              win.location.reload();
              return;
            }
            lastOutcome = 'old';
          } else {
            lastOutcome = 'no-response';
          }
        } catch {
          lastOutcome = 'no-response'; // expected during the dead window
        }
        if (attempt >= POLL_MAX_ATTEMPTS) {
          win.clearInterval(poll);
          restore();
          win.alert(tcRestartGiveUpMessage({
            mechanism: lastRestartMechanism,
            everConnected,
            lastOutcome
          }));
        }
      }, POLL_INTERVAL_MS);
    }

    return { postServerRestart, pollServerBackAndReload };
  }

  // ── Message size (#1514) ──
  //
  // The switchboard and command routes cap a request body at a limit the server
  // serves (`messageLimitBytes` on the switchboard status) and repeats in every
  // 413 (`limitBytes`). Nothing here holds its own copy of that number.

  /** Share of the limit at which a compose box starts warning. */
  const MESSAGE_SIZE_WARN_RATIO = 0.8;

  /**
   * UTF-8 byte length of a string — what the server's body cap counts, which
   * `String.length` (UTF-16 units) does not. A lone surrogate counts as the
   * three bytes of the U+FFFD it is encoded as.
   * @param {string} str - Any string.
   * @returns {number} Bytes when UTF-8 encoded.
   */
  function tcUtf8Bytes(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length
        && str.charCodeAt(i + 1) >= 0xDC00 && str.charCodeAt(i + 1) <= 0xDFFF) {
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  }

  /**
   * Bytes as kilobytes for a person to read: whole numbers stay whole, anything
   * else rounds UP to one decimal, so one byte over a 64 KB limit reads
   * "64.1 KB" and never "64 KB, limit is 64 KB". `lib/tc-verbs.js#formatKB` is
   * the CLI's twin — a browser script cannot require it.
   * @param {number} bytes - A byte count.
   * @returns {string} e.g. "64 KB", "0.1 KB".
   */
  function tcFormatKB(bytes) {
    const tenths = Math.ceil((bytes / 1024) * 10);
    return `${tenths % 10 === 0 ? tenths / 10 : (tenths / 10).toFixed(1)} KB`;
  }

  /**
   * Measure a request payload against the message limit, for a compose box's
   * live count. The payload is measured as the JSON body `apiMutate` will send,
   * because that — not the text alone — is what the server's cap counts.
   * @param {object} payload - The body the send will POST.
   * @param {number|null|undefined} limitBytes - The served limit; unknown until
   *   the first switchboard status arrives.
   * @returns {{bytes: number, limitBytes: (number|null), level: ('unknown'|'ok'|'warn'|'over'), text: string}}
   *   `text` is the count line; empty when the limit is not known yet.
   */
  function tcMessageSize(payload, limitBytes) {
    const bytes = tcUtf8Bytes(JSON.stringify(payload));
    if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
      return { bytes, limitBytes: null, level: 'unknown', text: '' };
    }
    const count = `${tcFormatKB(bytes)} of ${tcFormatKB(limitBytes)}`;
    if (bytes > limitBytes) {
      return { bytes, limitBytes, level: 'over', text: `${count} — too long to send` };
    }
    if (bytes >= limitBytes * MESSAGE_SIZE_WARN_RATIO) {
      return { bytes, limitBytes, level: 'warn', text: `${count} — close to the limit` };
    }
    return { bytes, limitBytes, level: 'ok', text: count };
  }

  /**
   * "message is X KB, limit is 64 KB" — for a size check before sending, or
   * from a 413 BODY_TOO_LARGE refusal's own numbers. A size the server could
   * only bound from below says "more than".
   * @param {number} bytes - The message size.
   * @param {number} limitBytes - The limit it exceeded.
   * @param {boolean} [lowerBound] - True when `bytes` is a floor, not a total.
   * @returns {string}
   */
  function tcTooLongText(bytes, limitBytes, lowerBound) {
    return `message is ${lowerBound ? 'more than ' : ''}${tcFormatKB(bytes)}, limit is ${tcFormatKB(limitBytes)}`;
  }

  /**
   * The sentence for a failed write: the too-long wording when the refusal was
   * a 413 carrying its sizes, else the server's own error, else `fallback`.
   * Reads the side channel `api()` leaves on its function object.
   * @param {{lastError: (string|null), lastErrorCode: (string|null), lastBody: (object|null|undefined)}} apiFn - The page's `api`.
   * @param {string} fallback - Words for a failure that named nothing.
   * @returns {string}
   */
  function tcApiFailureText(apiFn, fallback) {
    const body = apiFn && apiFn.lastBody;
    // `lastBody` is not cleared on a connection loss, `lastErrorCode` is — so
    // the code is what proves the body belongs to THIS failure.
    if (apiFn && apiFn.lastErrorCode === 'BODY_TOO_LARGE' && body && body.code === 'BODY_TOO_LARGE'
        && Number.isFinite(body.limitBytes) && Number.isFinite(body.receivedBytes)) {
      return tcTooLongText(body.receivedBytes, body.limitBytes, body.receivedBytesIsLowerBound === true);
    }
    return (apiFn && apiFn.lastError) || fallback;
  }

  /** A leading authored "RULE #<n> — " (any case, any dash); mirrors lib/rule-label.js. */
  const TC_AUTHORED_RULE_PREFIX = /^\s*RULE\s*#(\d+)\s*[\u2014\u2013-]\s*/i;

  /**
   * The label a rule is known by everywhere: "Rule #<id>", from its database
   * id and never from its authored text (#2029). Mirrors `lib/rule-label.js`;
   * `test/rule-label-drift.test.js` runs both on the same inputs. Throws on an
   * id it cannot use, so no surface can render an unlabelled rule.
   * @param {number|string} id - The rule's database id
   * @returns {string}
   */
  function tcRuleLabel(id) {
    const n = typeof id === 'string' && /^\d+$/.test(id.trim()) ? Number(id) : id;
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
      throw new TypeError(`a rule label needs a positive integer id, got ${String(id)}`);
    }
    return `Rule #${n}`;
  }

  /**
   * The text shown after a rule's label: its content, minus an authored
   * "RULE #<id> — " opening that names this same rule (so the line is not
   * "Rule #120 — RULE #120 — …"). A prefix naming another id stays visible.
   * @param {number|string} id - The rule's database id
   * @param {string} content - The rule's stored text
   * @returns {string}
   */
  function tcStripSameIdPrefix(id, content) {
    const text = typeof content === 'string' ? content : '';
    const m = TC_AUTHORED_RULE_PREFIX.exec(text);
    if (m && `Rule #${Number(m[1])}` === tcRuleLabel(id)) return text.slice(m[0].length);
    return text;
  }

  /**
   * A rule as one displayable string: "Rule #<id> — <text>". Display only;
   * the stored content is untouched.
   * @param {{id: number|string, content?: string}} rule - A session rule
   * @returns {string}
   */
  function tcDisplayRuleText(rule) {
    if (!rule || typeof rule !== 'object') throw new TypeError('tcDisplayRuleText needs a rule object');
    const label = tcRuleLabel(rule.id);
    const body = tcStripSameIdPrefix(rule.id, rule.content).trim();
    return body ? `${label} \u2014 ${body}` : label;
  }

  /**
   * The number a rule's text claims for itself when it is not the rule's own
   * (a leading "RULE #<n> — " only), else null. Mirrors
   * `lib/rule-label.js#authoredIdMismatch`.
   * @param {{id: number|string, content?: string}} rule - A session rule
   * @returns {number|null}
   */
  function tcAuthoredIdMismatch(rule) {
    if (!rule || typeof rule !== 'object') throw new TypeError('tcAuthoredIdMismatch needs a rule object');
    const own = tcRuleLabel(rule.id);
    const m = TC_AUTHORED_RULE_PREFIX.exec(typeof rule.content === 'string' ? rule.content : '');
    return m && `Rule #${Number(m[1])}` !== own ? Number(m[1]) : null;
  }

  /**
   * The badge that flags a rule whose text claims another rule's number, or ''
   * when it does not. Shared by every rules list so the cue reads the same.
   * @param {{id: number|string, content?: string}} rule - A session rule
   * @returns {string} HTML
   */
  function tcRuleMismatchBadge(rule) {
    const claimed = tcAuthoredIdMismatch(rule);
    if (claimed === null) return '';
    return `<span class="session-rule-badge session-rule-badge--mismatch" title="${tcRuleMismatchTitle(rule.id, claimed)}">text says #${claimed}</span> `;
  }

  /**
   * The tooltip for a mismatch cue — one wording for every surface that shows it.
   * @param {number|string} id - The rule's database id
   * @param {number} claimed - The number its text claims
   * @returns {string}
   */
  function tcRuleMismatchTitle(id, claimed) {
    return `This rule’s text calls itself RULE #${claimed}, but it is ${tcRuleLabel(id)}. The label comes from the database.`;
  }

  /**
   * Label a list of stored rule ids for display. An id that is not a positive
   * integer can only come from a hand-edited record; it is shown as unreadable
   * rather than thrown, so one bad row cannot blank the panel that lists it.
   * @param {Array<unknown>} ids - Rule ids as a record stored them
   * @returns {string} e.g. "Rule #1, Rule #2" or "none"
   */
  function tcRuleLabelList(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 'none';
    return ids.map((id) => {
      try {
        return tcRuleLabel(id);
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
        return `unreadable rule id ${JSON.stringify(id)}`;
      }
    }).join(', ');
  }

  global.tcRuleLabel = tcRuleLabel;
  global.tcAuthoredIdMismatch = tcAuthoredIdMismatch;
  global.tcRuleMismatchBadge = tcRuleMismatchBadge;
  global.tcRuleMismatchTitle = tcRuleMismatchTitle;
  global.tcRuleLabelList = tcRuleLabelList;
  global.tcStripSameIdPrefix = tcStripSameIdPrefix;
  global.tcDisplayRuleText = tcDisplayRuleText;
  global.tcUtf8Bytes = tcUtf8Bytes;
  global.tcFormatKB = tcFormatKB;
  global.tcMessageSize = tcMessageSize;
  global.tcTooLongText = tcTooLongText;
  global.tcApiFailureText = tcApiFailureText;

  global.tcCreateApi = tcCreateApi;
  global.tcCreateRequestTracker = tcCreateRequestTracker;
  global.tcCreatePollCoalescer = tcCreatePollCoalescer;
  global.tcRequestPressureBanner = tcRequestPressureBanner;
  global.tcCreateApiMutate = tcCreateApiMutate;
  // Published so the suite can exercise the CSRF plumbing directly, and so a
  // page making a write outside `api()` has one implementation to reach for
  // rather than re-deriving the cookie read.
  global.tcCsrfToken = tcCsrfToken;
  global.tcWithCsrf = tcWithCsrf;
  global.tcFetch = tcFetch;
  global.tcSignOut = tcSignOut;
  global.tcOperatorProofHeaders = tcOperatorProofHeaders;
  global.tcCreateRestartFlow = tcCreateRestartFlow;
  global.tcCopyToClipboard = tcCopyToClipboard;
  global.tcCopyOutcome = tcCopyOutcome;
  global.tcClipboardWritePath = tcClipboardWritePath;
  global.TC_XTERM_THEMES = TC_XTERM_THEMES;
  global.tcApplyTerminalTheme = tcApplyTerminalTheme;
  global.tcQuantizeScrollDelta = tcQuantizeScrollDelta;
  global.tcCellFromPoint = tcCellFromPoint;
  global.tcSelectionSpan = tcSelectionSpan;
  global.tcParseBridgePort = tcParseBridgePort;
  global.tcPastePath = tcPastePath;
  global.tcIsFocusTap = tcIsFocusTap;
  global.tcUrlAtColumn = tcUrlAtColumn;
  global.tcLineTextAround = tcLineTextAround;
  global.tcUrlAtCell = tcUrlAtCell;
  global.tcVisualViewportVars = tcVisualViewportVars;
  /**
   * Build <option> HTML for an engine dropdown — the ONE implementation.
   *
   * Lived as separate near-copies in `ui.js` and `session.js`, plus hand-rolled
   * variants in the Master settings body and the setup wizard. #707 gated some
   * of them; the `session.js` copy was missed precisely because it was a copy,
   * and it is on the operator's primary surface — two taps there bound a project
   * to an engine the machine does not have. api-helper is loaded by both
   * `index.html` and `session.html`, so this is the only place both can share.
   *
   * `esc` is a parameter because each page defines its own; passing it keeps
   * this file free of a DOM/page dependency.
   *
   * @param {object[]} engineList - Engines carrying `available`
   * @param {string} selectedId - Currently selected engine id
   * @param {function} esc - The page's HTML escaper
   * @returns {string} <option> markup
   */
  function tcBuildEngineOptions(engineList, selectedId, esc) {
    const list = Array.isArray(engineList) ? engineList : [];
    let html = list.map((e) => {
      // Uninstalled engines stay listed — someone who installs one later should
      // not have to hunt for it — but are not selectable. The engine currently
      // in use is exempt: disabling it would make the control display a value
      // it refuses to keep.
      //
      // Strict/falsy (`!e.available`), not `=== false` (#738): a profile
      // missing the `available` flag entirely must read as unavailable, same
      // as the setup wizard's own picker and `tcResolvePickerEngine`'s truthy
      // filter. Real data never hits the difference — `listWithAvailability()`
      // always sets the flag — but the strict reading is the safe one, and it
      // applies to the label too so a profile is never disabled-but-unlabelled.
      const unavailable = !e.available && e.id !== selectedId;
      // `e.name` is read straight: `engines.engineClientPayload` guarantees a
      // non-empty string, so the guard that used to sit here is gone (#736).
      // The two sources that feed this — the `/api/engines` roster and the
      // per-project engine from `enrichProject` — both go through it. The
      // single-engine endpoint does NOT, which is why a test pins that no file
      // under `public/` fetches it.
      return `<option value="${esc(e.id)}" ${e.id === selectedId ? 'selected' : ''}`
        + `${unavailable ? ' disabled' : ''}>`
        + `${esc(e.name)}${!e.available ? ' (not installed)' : ''}</option>`;
    }).join('');

    if (selectedId && !list.some((e) => e.id === selectedId)) {
      html += `<option value="${esc(selectedId)}" selected>${esc(selectedId)} (unavailable)</option>`;
    }
    return html;
  }

  /**
   * What the server says about one model, whether a picker offers it or not (#4265).
   * @param {object|null} answer - From `GET /api/engines/:id/models`.
   * @param {string} id
   * @returns {object|undefined}
   */
  function _modelRow(answer, id) {
    return [...((answer && answer.models) || []), ...((answer && answer.leftOut) || [])].find((m) => m.id === id);
  }

  /**
   * `<option>` HTML for a model picker (#4265): what can be chosen, then what
   * cannot, with the current choice always among them. A stored model that the
   * CLI no longer offers stays selected and is marked, because a control that
   * showed "(engine default)" instead would clear it on the next save.
   *
   * @param {object} answer - From `GET /api/engines/:id/models`.
   * @param {string|null} selectedId - The stored model, if any.
   * @param {function} esc - The page's HTML escaper.
   * @param {string|null} [none] - What to call "no model"; null leaves that choice out.
   * @returns {string} `<option>` markup, "no model" first.
   */
  function tcBuildModelOptions(answer, selectedId, esc, none = '(engine default)') {
    const rows = answer && Array.isArray(answer.models) ? answer.models : [];
    const option = (m) => {
      const selected = m.id === selectedId;
      const attributes = `${selected ? ' selected' : ''}${!m.available && !selected ? ' disabled' : ''}${m.reason ? ` title="${esc(m.reason)}"` : ''}`;
      let note = '';
      if (!m.available) note = selected ? ' (not offered now)' : ' (unavailable)';
      return `<option value="${esc(m.id)}"${attributes}>${esc(m.label)}${note}</option>`;
    };
    const missing = selectedId && !rows.some((m) => m.id === selectedId) ? [_modelRow(answer, selectedId) || { id: selectedId, label: selectedId, available: false }] : [];
    return `${none === null ? '' : `<option value="">${esc(none)}</option>`}${[...rows, ...missing].map(option).join('')}`;
  }

  /**
   * Where a list of models comes from, in one or two sentences (#4265).
   *
   * @param {object} answer - From `GET /api/engines/:id/models`.
   * @returns {string} Plain text, empty when the engine has no list.
   */
  function tcModelSourceText(answer) {
    const source = answer && answer.source;
    if (!source) return '';
    if (source.updated === 'release') return 'This list comes with TangleClaw.';
    if (source.kind !== 'cli') return `${source.reason[0].toUpperCase()}${source.reason.slice(1)}. These models come with TangleClaw and are not confirmed.`;
    const version = source.cliVersion ? ` ${source.cliVersion}` : '';
    const text = `Read from ${source.engine}${version}, list of ${new Date(source.readAt).toLocaleString()}.`;
    if (source.reason) return `${text} Not renewed since: ${source.reason}.`;
    return source.updated === 'cli-start' ? `${text} ${source.engine} renews it when it starts.` : text;
  }

  /**
   * Why the model a picker shows is not offered now, and whether what is stored
   * goes on working (#4265).
   *
   * @param {object} answer - From `GET /api/engines/:id/models`.
   * @param {string} chosenId - The picker's value.
   * @returns {string} Plain text, empty when it is offered or when none is chosen.
   *   When the whole list is unconfirmed, the source line says so already.
   */
  function tcModelNotOfferedText(answer, chosenId) {
    const row = _modelRow(answer, chosenId);
    if (!chosenId || (row && row.available)) return '';
    const stays = row && row.stays ? ' What already uses it goes on with it.' : '';
    if (answer.source.kind === 'bundled' && answer.source.updated !== 'release') return stays && `${row.label} cannot be confirmed now.${stays}`;
    return `${row ? row.label : chosenId} is not offered now. ${row && row.reason ? row.reason : 'It is not in this list.'}${stays}`;
  }

  /**
   * Fill the place under a model picker (#4265): why the chosen model is not
   * offered now, where the list comes from, and a button that reads it again.
   * A newer list keeps what is chosen, and nothing is saved.
   *
   * @param {HTMLSelectElement|null} select - The picker.
   * @param {HTMLElement|null} slot - The empty place under it.
   * @param {object} answer - From `GET /api/engines/:id/models`.
   * @param {object} opts
   * @param {function(object): string} opts.options - The picker's `<option>` markup for a newer answer.
   * @param {function(): Promise<object|null>} opts.read - Has the list read again; null when that failed.
   * @param {function(): string} [opts.chosen] - The chosen model id, where the picker also has choices that are no model.
   * @param {function} [opts.onNew] - Called once a newer list is shown.
   * @returns {void}
   */
  function tcShowModelSource(select, slot, answer, opts) {
    if (!select || !slot || !answer || !answer.source) return;
    let shown = answer;
    const line = (tag, className) => slot.appendChild(Object.assign(slot.ownerDocument.createElement(tag), { className }));
    slot.textContent = '';
    const why = line('div', 'form-hint form-hint--caveat');
    const from = line('div', 'form-hint');
    from.setAttribute('role', 'status');
    const paint = (failure) => {
      why.textContent = tcModelNotOfferedText(shown, opts.chosen ? opts.chosen() : select.value);
      why.hidden = !why.textContent;
      from.textContent = `${tcModelSourceText(shown)}${failure}`;
    };
    paint('');
    select.addEventListener('change', () => paint(''));
    if (answer.source.updated === 'release') return;
    const button = line('button', 'btn btn-small');
    button.type = 'button';
    button.textContent = 'Refresh';
    button.setAttribute('aria-label', `Refresh the model list of ${answer.source.engine}`);
    let reading = false;
    button.addEventListener('click', async () => {
      // Not `disabled`: that would take the keyboard focus away from the button.
      if (reading) return;
      reading = true;
      from.textContent = 'Reading the list…';
      const newer = await opts.read();
      reading = false;
      if (select.isConnected === false) return; // closed, or another engine was picked meanwhile
      if (newer && newer.source) {
        shown = newer;
        select.innerHTML = opts.options(newer);
      }
      paint(newer ? '' : ' It could not be read again just now.');
      if (newer && opts.onNew) opts.onNew();
    });
  }

  /**
   * `<option>` HTML for the Global Settings "Engine Settings" selector
   * (#2747) — deliberately NOT `tcBuildEngineOptions`. That picker excludes
   * `pickerHidden` profiles (OpenClaw, #459) because a project cannot be
   * bound to one, but this selector drives a read-only inventory
   * (`GET /api/engines/inventory`) covering every registered profile
   * including hidden ones, the same scope `lib/engine-tabs.js#inventory`
   * already serves (#764) — excluding them here would silently narrow what
   * the endpoint behind it actually returns.
   *
   * @param {object[]} rows - Inventory rows from `GET /api/engines/inventory`.
   * @param {string} selectedId - Currently selected engine id.
   * @param {function} esc - The page's HTML escaper.
   * @returns {string} `<option>` markup.
   */
  function tcEngineInventoryOptions(rows, selectedId, esc) {
    const list = Array.isArray(rows) ? rows : [];
    return list.map((r) => {
      const label = r.pickerHidden ? `${r.name} (hidden from create picker)` : r.name;
      return `<option value="${esc(r.id)}" ${r.id === selectedId ? 'selected' : ''}>${esc(label)}</option>`;
    }).join('');
  }

  /**
   * The engine a picker should open on: the configured one when installed,
   * else the first installed by sorted id, else ''.
   *
   * Sorted for the same reason `engines.resolveDefaultEngine` sorts — the list
   * arrives in engine-profile directory order and this value gets POSTed and
   * persisted onto a project, so an unsorted pick binds projects to a
   * filesystem-dependent engine.
   *
   * @param {object[]} engineList - Engines carrying `available`
   * @param {string} configured - `config.defaultEngine`
   * @returns {string}
   */
  function tcResolvePickerEngine(engineList, configured) {
    const list = Array.isArray(engineList) ? engineList : [];
    const available = list.filter((e) => e && e.available);
    if (configured && available.some((e) => e.id === configured)) return configured;
    return available.map((e) => e.id).sort()[0] || '';
  }

  // ── Degraded reads: one internal shape for every "we could not establish it" ──
  //
  // The projects payload carries SIX representations of a read that did not
  // answer, each shaped for its own question: `session.active: null` with
  // `incomplete`/`cause`, `git.dirty: null` with `incomplete`/`cause`, a
  // project's `unreadable`/`unreadableHint`/`unreadableCode` trio, and the
  // list-level `scan` block. They differ in the payload because they answer
  // different questions, and flattening them there would lose that.
  //
  // Here the job is the opposite. Everything below reduces to ONE record —
  // `{known, why, remedy}` — so the dashboard speaks about a wedged tmux server
  // and an unreadable folder in the same voice, and a seventh source added later
  // joins in one place instead of growing a seventh render path.
  //
  // TWO RETURN CONVENTIONS, deliberately. `tcSessionRead` and `tcGitRead` always
  // return a record, because their caller is already rendering that thing and
  // only needs to know whether to qualify it. `tcScanNotice` and
  // `tcUnreadableNotice` return NULL when nothing is wrong, because their caller
  // renders nothing at all in that case — a notice row and a badge that do not
  // exist. Hence `if (!read.known)` at two render sites and `if (notice)` at the
  // other two. Sources that extend the record spread it rather than re-listing
  // its fields, so a field added here reaches all four.

  /**
   * Build the one internal degraded-read record.
   *
   * A constructor rather than an object literal at each site, so the shape
   * cannot drift between the four sources that produce it.
   *
   * @param {boolean} known - Whether the read established its answer.
   * @param {string|null} [why] - One sentence for a human, or null when known.
   * @param {string|null} [remedy] - What the operator can do, where anything
   *   honest can be said. Null is a legitimate answer: a truncated walk has no
   *   remedy because nothing is wrong.
   * @returns {{known: boolean, why: string|null, remedy: string|null}}
   */
  function tcDegradedRead(known, why, remedy) {
    return { known: !!known, why: why || null, remedy: remedy || null };
  }

  // Prose for the causes the SERVER does not already write a sentence for.
  // `scan` and the per-project trio arrive with their own `reason`/`hint`
  // authored at the failure site, which is more specific than anything a
  // renderer could infer — those are used verbatim. Only session liveness and
  // git carry a bare `cause` token, so only those are translated here.
  // Null-prototype, here and in the three tables below: every one of them is
  // keyed by a value that arrives in a JSON payload, and a plain object would
  // answer `constructor` or `toString` with an inherited member — which then
  // gets interpolated into a sentence an operator reads.
  const TC_CAUSE_TEXT = Object.assign(Object.create(null), {
    'read-timed-out': 'the read was stopped by TangleClaw after it stopped responding',
    'git-refused-to-read-repository': 'git refused to read this repository',
    'git-status-unparsed': 'git answered in a form TangleClaw could not read'
  });

  /**
   * Turn a bare `cause` token into a sentence.
   *
   * Unknown tokens degrade to a generic sentence rather than being echoed raw:
   * a token is an internal vocabulary item and reads as a defect when it
   * reaches an operator. Returning null instead would be worse — it would drop
   * the only signal that anything went short.
   *
   * @param {string|null} cause - `session.cause` or `git.cause`.
   * @returns {string} A sentence, never empty.
   */
  function tcCauseText(cause) {
    return TC_CAUSE_TEXT[cause] || 'the read did not complete';
  }

  // What each unestablished git field is, in words. `incomplete` carries the
  // payload's own field names — `dirty`, `latestTag` — and printing those at an
  // operator is the same defect as printing a cause token: it reads as a leak,
  // and "dirty" in particular means nothing to someone who did not write it.
  // Every name `lib/git.js` can push is covered here.
  const TC_GIT_FIELD_TEXT = Object.assign(Object.create(null), {
    dirty: 'whether there are uncommitted changes',
    branch: 'the current branch',
    headSha: 'which commit the tree is on',
    lastCommit: 'the last commit',
    lastCommitAge: 'how long ago the last commit was',
    latestTag: 'the latest tag'
  });

  /**
   * Name the unestablished git fields in words, as a readable list.
   *
   * An unrecognised field falls back to its raw name rather than being dropped:
   * a field TangleClaw could not read must still be reported, and a new name
   * appearing here is a prompt to add it above, not a reason to say nothing.
   *
   * @param {string[]} fields - `git.incomplete`.
   * @returns {string} e.g. "whether there are uncommitted changes and the latest tag".
   */
  function tcGitFieldText(fields) {
    const words = fields.map((f) => TC_GIT_FIELD_TEXT[f] || f);
    if (words.length <= 1) return words[0] || 'part of this repository';
    return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
  }

  /**
   * Capitalise a sentence for display.
   *
   * The server authors its hints to follow a label in a log line, so they begin
   * lower-case. Rendered as a standalone remedy — the one sentence a stranded
   * operator reads — that looks like a truncated message. Only the first letter
   * is touched; the wording is the server's and stays exactly as written.
   *
   * @param {string|null} text - Sentence to present.
   * @returns {string|null} The same text, first letter capitalised.
   */
  function tcSentence(text) {
    if (!text) return null;
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  /**
   * Classify a project's session liveness.
   *
   * Three outcomes where the card used to draw two. `active === null` is the
   * unknown — it mirrors `git.dirty: null`, and it is falsy so every consumer
   * that has not learned about this state behaves exactly as before.
   *
   * An ABSENT session row is `'none'`, not `'unknown'`: nothing was read and
   * nothing failed, the project simply has no session. Collapsing that into
   * unknown would mark every idle project on the dashboard as degraded.
   *
   * @param {object|null} project - An enriched project from `GET /api/projects`.
   * @returns {'live'|'none'|'unknown'}
   */
  function tcSessionLiveness(project) {
    const session = project && project.session;
    if (!session) return 'none';
    if (session.active === true) return 'live';
    if (session.active === null) return 'unknown';
    return 'none';
  }

  /**
   * Is a wrap pipeline running over this project right now?
   *
   * DELIBERATELY NOT a fourth value of `tcSessionLiveness`. A wrapping session
   * is still a live one, and the liveness classifier feeds `renderSessionCount`
   * — so a fourth value there would silently drop the header's active count by
   * one the moment a wrap started. Wrapping is a property OF a live session,
   * not an alternative to being live, and the shapes follow that.
   *
   * `wrapping === null` is the read that failed, and it answers `false` here:
   * the display fails OPEN, because painting "working" onto a card on the
   * strength of a broken read is worse than showing nothing.
   *
   * The payload still carries that null and names it in `incomplete`. Be exact
   * about what that buys today: NOTHING in `public/` reads `session.incomplete`
   * — not this file, not `ui.js` — so it reaches the wire and no reader, exactly
   * like the `['active']` entry it follows. It is carried because
   * `architecture.md` requires an unestablished read to name itself and
   * `api-contract.md` documents the field for any consumer of the API, not
   * because the dashboard consults it. Saying otherwise would be the
   * field-with-no-consumer claim this chunk exists to stop making.
   *
   * @param {object|null} project - An enriched project from `GET /api/projects`.
   * @returns {boolean}
   */
  function tcSessionWrapping(project) {
    const session = project && project.session;
    if (!session) return false;
    // A wedged run is NOT wrapping. It was claimed and never settled, so it is
    // making no progress and the spinner would be claiming work that stopped
    // (#1314). `tcSessionWrapStale` is where that case is answered.
    return Boolean(session.wrapping) && !session.wrapping.stale;
  }

  /**
   * Is this project's wrap wedged — claimed, never settled, past the registry's
   * staleness threshold?
   *
   * Split from `tcSessionWrapping` rather than folded into it because the card
   * has to tell them apart: a running wrap is work in progress and a wedged one
   * is a fault. Collapsing the wedged case into "not wrapping" would hide it
   * behind the most plausible reading there is.
   *
   * `wrapping === null` (the read failed) answers false here for the same
   * reason it answers false there — the display fails OPEN.
   *
   * @param {object|null} project - An enriched project from `GET /api/projects`.
   * @returns {boolean}
   */
  function tcSessionWrapStale(project) {
    const session = project && project.session;
    if (!session || !session.wrapping) return false;
    return Boolean(session.wrapping.stale);
  }

  /**
   * This project's wrap record whether it is running or wedged, else null.
   *
   * The step and elapsed helpers below both want it: an operator needs the step
   * a wrap wedged ON and how long ago at least as much as they need the same
   * facts about a healthy run.
   *
   * @param {object|null} project - An enriched project.
   * @returns {object|null}
   */
  function tcSessionWrapRecord(project) {
    const session = project && project.session;
    if (!session || !session.wrapping) return null;
    return session.wrapping;
  }

  /**
   * The wrap-step label for a project's tooltip, or null when there is none.
   *
   * The registry knows which step a run is on; the card has room for a title
   * attribute and nothing more, so that is as far as the richer answer travels.
   *
   * @param {object|null} project - An enriched project.
   * @returns {string|null}
   */
  function tcSessionWrapStep(project) {
    const record = tcSessionWrapRecord(project);
    return (record && record.step) || null;
  }

  /**
   * How long the running wrap has been going, as short human text.
   *
   * `since` is the registry's `startedAt`, an epoch millisecond count from the
   * SERVER's clock. Rendered as an elapsed duration rather than a wall-clock
   * time precisely because of that: the operator is usually on a different
   * device in a possibly different timezone, and "4m" needs no agreement about
   * whose clock is whose, while "23:41" does.
   *
   * @param {object|null} project - An enriched project.
   * @param {number} [now=Date.now()] - Injectable clock, so a test is not timing-dependent.
   * @returns {string|null} e.g. `"4m"`, or null when there is no running wrap or no start.
   */
  function tcSessionWrapElapsed(project, now) {
    const record = tcSessionWrapRecord(project);
    if (!record) return null;
    const since = record.since;
    if (typeof since !== 'number' || !isFinite(since)) return null;
    const seconds = Math.floor(((typeof now === 'number' ? now : Date.now()) - since) / 1000);
    if (seconds < 0) return null;
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }

  /**
   * The degraded-read record for a project's session liveness.
   *
   * The remedy is specific to tmux and is NOT taken from any shared table: a
   * `read-timed-out` here means the tmux server stopped answering (the PTY
   * exhaustion this dashboard has hit repeatedly), which has nothing to do with
   * the filesystem permission that the same token means for a directory scan.
   * One vocabulary of causes, deliberately not one vocabulary of remedies.
   *
   * @param {object|null} project - An enriched project.
   * @returns {{known: boolean, why: string|null, remedy: string|null}}
   */
  function tcSessionRead(project) {
    if (tcSessionLiveness(project) !== 'unknown') return tcDegradedRead(true);
    const session = project.session;
    return tcDegradedRead(
      false,
      `Whether this session is still running could not be established — ${tcCauseText(session.cause)}.`,
      'The tmux server is not answering. Once it responds this clears on its own; '
        + '`tmux kill-server` clears a wedged one, ending every session on this machine.'
    );
  }

  /**
   * The degraded-read record for the Project Master's liveness.
   *
   * A fifth source rather than a fifth render path, which is the whole point of
   * this module: the master row and a project card meet the SAME wedge, and
   * before this the card named a cause and a remedy while the master row two
   * elements away named neither.
   *
   * The remedy is tmux's, so it is the same sentence `tcSessionRead` supplies
   * and for the same reason — one vocabulary of causes, deliberately not one
   * vocabulary of remedies. It is repeated rather than hoisted because the two
   * are only equal today by coincidence of both being tmux; a master that moved
   * behind a different transport would need its own, and a shared constant
   * would make that a refactor instead of an edit.
   *
   * @param {object|null} status - `GET /api/master/status`, or null if it failed.
   * @returns {{known: boolean, why: string|null, remedy: string|null}}
   */
  function tcMasterRead(status) {
    if (!status || status.exists !== null) return tcDegradedRead(true);
    return tcDegradedRead(
      false,
      `Whether Admin-PM is running could not be established — ${tcCauseText(status.cause)}.`,
      'The tmux server is not answering. Once it responds this clears on its own; '
        + '`tmux kill-server` clears a wedged one, ending every session on this machine.'
    );
  }

  /**
   * The degraded-read record for the Advisor's liveness (#2819) — same
   * shape as {@link tcMasterRead}, a separate function rather than a
   * generalized one because the two are only equal today by the same
   * tmux-transport coincidence that function's own docstring already notes.
   * @param {object|null} status - `GET /api/advisor/status`, or null if it failed.
   * @returns {{known: boolean, why: string|null, remedy: string|null}}
   */
  function tcAdvisorRead(status) {
    if (!status || status.exists !== null) return tcDegradedRead(true);
    return tcDegradedRead(
      false,
      `Whether the Advisor is running could not be established — ${tcCauseText(status.cause)}.`,
      'The tmux server is not answering. Once it responds this clears on its own; '
        + '`tmux kill-server` clears a wedged one, ending every session on this machine.'
    );
  }

  /**
   * Classify a repository's dirty state.
   *
   * Returns null when there is no repository at all, so a plain directory never
   * renders as an unknown. (The build plan named three values; the null is a
   * deliberate addition — without it every non-repo card would grow a `?`.)
   *
   * @param {object|null} git - `project.git`, or null when not a repository.
   * @returns {'clean'|'dirty'|'unknown'|null}
   */
  function tcGitDirtyState(git) {
    if (!git) return null;
    if (git.dirty === null || git.dirty === undefined) return 'unknown';
    return git.dirty ? 'dirty' : 'clean';
  }

  /**
   * The degraded-read record for a repository reading.
   *
   * Reports unknown when the read went short in ANY field, not only `dirty` —
   * `incomplete` is the authoritative list and a branch or tag that could not be
   * read is just as unestablished as a working-tree state.
   *
   * @param {object|null} git - `project.git`.
   * @returns {{known: boolean, why: string|null, remedy: string|null}}
   */
  function tcGitRead(git) {
    const incomplete = (git && Array.isArray(git.incomplete)) ? git.incomplete : [];
    if (!git || incomplete.length === 0) return tcDegradedRead(true);
    return tcDegradedRead(
      false,
      `Could not establish ${tcGitFieldText(incomplete)} — ${tcCauseText(git.cause)}.`,
      git.cause === 'read-timed-out'
        ? 'A large or slow repository can exceed the time TangleClaw allows one reading. '
          + 'It retries on the next poll.'
        : null
    );
  }

  // What a renderer can honestly advise when the server supplied no hint.
  // Deliberately sparse. The server attaches the Full Disk Access remedy only to
  // the failure shape it fits, and inventing one for the rest would reintroduce
  // exactly the misdiagnosis this whole area exists to remove — telling someone
  // to change a permission for a directory that answered perfectly well.
  const TC_CODE_REMEDY = Object.assign(Object.create(null), {
    DIR_MISSING: 'Create the directory, or point TangleClaw at a different one in Settings.',
    // The directory is there and this server may not read it. It is the one
    // failure whose cause IS known and whose remedy is concrete, so leaving it
    // without advice — while the vaguer catch-all below gets some — was exactly
    // backwards. `lib/dir-scanner-child.js` reports it for a project's own
    // directory and attaches no hint of its own.
    EACCES: 'TangleClaw is not allowed to read this folder. Check its permissions, or grant '
      + 'node Full Disk Access if it sits under ~/Documents, ~/Desktop or ~/Downloads.',
    // The catch-all: ENOTDIR, EIO and anything else. Names no specific cause,
    // because asserting one here would be a guess.
    SCAN_FAILED: 'Check that the directory still exists and that TangleClaw can read it.'
  });

  // Codes whose meaning includes "and nothing is retrying it right now". Kept
  // separate from the remedy above ON PURPOSE: a remembered refusal still earns
  // the Full Disk Access advice the server attached, because the condition it
  // describes is unchanged — the backoff is an additional fact, not a
  // replacement for the remedy, and deriving either from the other is the defect
  // three reviewers found independently.
  const TC_CODE_NOT_RETRYING = Object.assign(Object.create(null), {
    SCAN_CACHED: 'This is a remembered result — the directory is not being retried right now.'
  });

  /**
   * The notice the ROOT panel shows when the projects list is short.
   *
   * Returns null when the list is complete, so the caller renders nothing
   * without testing fields itself.
   *
   * `kind` separates the two opposite reasons a list can be short. A truncated
   * walk is `'info'`: the directory answered fine and is merely bigger than one
   * scan's budget, so drawing it as a fault — and especially attaching a
   * permissions remedy to it — is the misdiagnosis this work exists to remove.
   * Everything else is `'warn'`.
   *
   * @param {object|null} scan - The `scan` block from `GET /api/projects`.
   * @returns {{known: false, why: string, remedy: string|null, kind: 'warn'|'info',
   *   pending: boolean, listed: number|null}|null} Null when the list is complete. `pending`:
   *   the first walk since the server started has not ended yet (#4319).
   */
  function tcScanNotice(scan) {
    if (!scan || scan.complete !== false) return null;
    const code = scan.code || null;
    const notRetrying = TC_CODE_NOT_RETRYING[code] || null;
    const why = [
      scan.reason || 'The projects directory could not be fully read, so this list may be short.',
      notRetrying
    ].filter(Boolean).join(' ');
    // Spread rather than re-listing the fields: a field added to the shared
    // record must reach this source too, and copying `known`/`why`/`remedy` by
    // hand is exactly how it would silently not.
    // A walk that has not ended yet (#4319) is no more a fault than one that
    // was cut off: the folders are on their way, and nothing needs fixing.
    return {
      ...tcDegradedRead(false, why, tcSentence(scan.hint) || TC_CODE_REMEDY[code] || null),
      kind: code === 'SCAN_TRUNCATED' || code === 'SCAN_PENDING' ? 'info' : 'warn',
      pending: code === 'SCAN_PENDING',
      listed: Number.isFinite(scan.listed) ? scan.listed : null
    };
  }

  /**
   * The degraded-read record for a project whose own directory did not answer.
   *
   * Returns null for a readable project so the caller renders no badge.
   *
   * @param {object|null} project - An enriched project carrying the
   *   `unreadable` / `unreadableHint` / `unreadableCode` trio.
   * @returns {{known: false, why: string, remedy: string|null}|null}
   */
  function tcUnreadableNotice(project) {
    if (!project || !project.unreadable) return null;
    const code = project.unreadableCode || null;
    const notRetrying = TC_CODE_NOT_RETRYING[code] || null;
    const why = [
      `This project's folder could not be read — ${project.unreadable}.`,
      'Its git, engine and version detail are missing rather than absent.',
      notRetrying
    ].filter(Boolean).join(' ');
    return tcDegradedRead(false, why,
      tcSentence(project.unreadableHint) || TC_CODE_REMEDY[code] || null);
  }

  /**
   * The settings-warnings banner's markup — the ids and the classes together,
   * so a page hosting it cannot declare two of the three and lose the styling.
   *
   * The session page originally hand-copied this and reached for its nearest
   * neighbour, `.engine-error-banner`, which is danger-red with a red left
   * border — so a sentence whose entire point is that the save SUCCEEDED
   * rendered as an engine failure, and a second warning ran onto one line for
   * want of `pre-line`. Single-sourced for the same reason
   * `tcMedusaControlMarkup` is.
   *
   * @returns {string} The banner, hidden.
   */
  function tcSettingsWarningsMarkup() {
    return '<div id="settingsWarningsBanner" class="settings-warnings-banner hidden" role="alert">'
      + '<span class="settings-warnings-text" id="settingsWarningsText"></span>'
      + '<button type="button" class="settings-warnings-dismiss" id="settingsWarningsDismissBtn">Dismiss</button>'
      + '</div>';
  }

  /**
   * Show the warnings a SUCCESSFUL settings save came back with, or hide the
   * banner when there are none.
   *
   * Shared by the dashboard and the session page (#758). The session page needs
   * it because its own engine picker changes a launch-time-only setting from
   * inside a running session — the exact case the warning exists for — and it
   * used to discard the PATCH response entirely.
   *
   * No timer. Every warning here names something the operator must go and do
   * (edit a LaunchAgent, relaunch a session), so it stays until dismissed.
   *
   * @param {Document} doc - Owning document.
   * @param {string[]|undefined} warnings - `warnings` from PATCH /api/projects/:name.
   */
  function tcRenderSettingsWarnings(doc, warnings) {
    const banner = doc.getElementById('settingsWarningsBanner');
    const text = doc.getElementById('settingsWarningsText');
    if (!banner || !text) return;
    const list = Array.isArray(warnings)
      ? warnings.filter(w => typeof w === 'string' && w.length > 0)
      : [];
    if (list.length === 0) {
      text.textContent = '';
      banner.classList.add('hidden');
      return;
    }
    text.textContent = list.join('\n');
    banner.classList.remove('hidden');
    const dismiss = doc.getElementById('settingsWarningsDismissBtn');
    if (dismiss && !dismiss.dataset.wired) {
      dismiss.dataset.wired = '1';
      dismiss.addEventListener('click', () => tcRenderSettingsWarnings(doc, []));
    }
  }

  /**
   * The live session banner's chime control (#1181).
   *
   * The per-session chime used to be reachable only from inside the Session
   * Settings modal, so arming it before stepping away cost three interactions.
   * It lives here rather than in `session.js` for the reason the Medusa control
   * does: browser code in that file cannot be require()d, so its only available
   * test is a source pin, and a pin proves a branch exists rather than that it
   * runs.
   *
   * The indicator this replaces painted onto the Cmd button and only ever ADDED
   * its `active` class — so switching the chime off left the button lit until
   * reload, on a pixel that also meant "the command bar is open". Painting both
   * directions onto a control of its own is the fix, and `render` is the single
   * place that does it.
   *
   * Whether a chime is actually AUDIBLE is a separate question this control
   * does not answer: the install-wide mute is honoured inside `playChime`, so a
   * muted install shows an armed control that stays silent. That split is
   * deliberate — this toggle is the session's intent, not the speaker's state.
   *
   * @param {object} opts
   * @param {Document} opts.doc - Owning document.
   * @param {string} [opts.buttonId] - The control's element id.
   * @param {Function} opts.onToggle - Called with the NEXT enabled state when
   *   the operator clicks. The caller owns persistence; this component owns
   *   only what the control looks like.
   * @returns {{mount: Function, render: Function}}
   */
  function tcCreateChimeControl({ doc, buttonId = 'chimeBtn', onToggle }) {
    /**
     * Paint the control for a given state — both directions, always.
     * @param {boolean} enabled - Whether the session's chime is armed.
     */
    function render(enabled) {
      const btn = doc.getElementById(buttonId);
      if (!btn) return;
      const on = Boolean(enabled);
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      // The label carries the state as well as the action, because `aria-pressed`
      // alone is announced inconsistently across the mobile screen readers this
      // banner is used from.
      btn.setAttribute('aria-label', on
        ? 'Chime when this session goes idle: on. Activate to turn it off.'
        : 'Chime when this session goes idle: off. Activate to turn it on.');
      btn.title = on ? 'Chime on idle: on' : 'Chime on idle: off';
    }

    /**
     * Bind the click once. Idempotent: a second call is a no-op, so a re-render
     * of the banner cannot stack handlers and double-toggle.
     * @param {boolean} enabled - The state to paint on first mount.
     */
    function mount(enabled) {
      const btn = doc.getElementById(buttonId);
      if (!btn) return;
      if (!btn.dataset.chimeBound) {
        btn.dataset.chimeBound = '1';
        btn.addEventListener('click', () => {
          const next = btn.getAttribute('aria-pressed') !== 'true';
          render(next);
          if (onToggle) onToggle(next);
        });
      }
      render(enabled);
    }

    return { mount, render };
  }

  /**
   * Transient status message in a rules section — used by the Project Rules
   * surface and by the Master settings component below, which is why it lives
   * here rather than in either page's script.
   * @param {Document} doc - Owning document.
   * @param {string} elementId - The status element's id.
   * @param {string} text
   * @param {boolean} ok
   */
  function tcSetRulesStatus(doc, elementId, text, ok) {
    const status = doc.getElementById(elementId);
    if (!status) return;
    status.textContent = text;
    status.className = `rules-status ${ok ? 'rules-status-ok' : 'rules-status-err'}`;
    status.classList.remove('hidden');
    setTimeout(() => { status.classList.add('hidden'); }, 3000);
  }

  /**
   * Markup for a rules surface whose read FAILED (#948). A `null` from `api()`
   * is not an empty list; rendering it as one told the operator "the shipped
   * baseline applies" on evidence that did not exist. Every rules surface —
   * the Master's Hard rules, its version history, the Project Rules lists —
   * renders its unknown through THIS one function, so the alert role, the
   * class pair and the sentence shape cannot drift between copies. Takes the
   * shared degraded-read record so the cause and remedy speak in the same
   * vocabulary as the dashboard's other unknowns.
   * @param {string} label - What could not be read, e.g. 'Rules', 'History'.
   * @param {{known: boolean, why: string|null, remedy: string|null}} read -
   *   A `tcDegradedRead(false, why, remedy)` record.
   * @returns {string} HTML for the list/panel body.
   */
  function tcRulesUnknownHtml(label, read) {
    const why = read.why ? ` — ${tcEscapeHtml(read.why)}` : '';
    const remedy = read.remedy ? ` ${tcEscapeHtml(read.remedy)}` : '';
    return `<p class="session-rules-empty session-rules-unknown" role="alert"><strong>${tcEscapeHtml(label)} unknown:</strong> the read failed${why}.${remedy}</p>`;
  }

  // #4457. A server reason selects the copy. Never render a pane, message,
  // error or draft preview. Inspection only reveals a connected terminal.
  const wakeReasons = new Map([
    ['input', 'The CLI has unsent input.'],
    ['unconfirmed', 'The CLI could not be confirmed ready for input.'],
    ['busy', 'The CLI is busy. It may still be working.'],
    ['unreadable', 'The CLI could not be read.']
  ]);

  // One attachment per visible surface. A replacement gets a new browsing
  // context so a late ttyd page cannot claim the next grant's ticket.
  function tcAdminRaw(id, options) {
    const doc = global.document;
    let frame = doc.getElementById(id);
    if (frame._adminRaw) return frame._adminRaw;
    const bar = doc.getElementById(id + 'Controls');
    const action = bar.querySelector('button');
    const status = bar.querySelector('[role="status"]');
    const panel = frame.closest('.master-panel, .master-drawer');
    const toggle = doc.getElementById(id.replace('Frame', 'UnderHoodToggle'));
    const root = doc.documentElement;
    let generation = 0;
    let active = null;
    let wanted = false;

    function permitted() {
      try {
        const saved = global.localStorage.getItem('tc_privacyBlur');
        return (saved === null || saved === '0') && doc.visibilityState === 'visible' &&
          root.getAttribute('data-tc-raw-allowed') === 'yes' && !root.classList.contains('tc-privacy-blur') &&
          frame.isConnected && !frame.closest('[inert]:not(iframe), [hidden]:not(iframe)') &&
          (!panel || panel.classList.contains('open')) &&
          (!doc.fullscreenElement || doc.fullscreenElement.contains(frame));
      } catch { return false; }
    }

    function current(item) {
      return item && item === active && wanted && permitted() && options.current(item.target);
    }

    function post(item, body, signal) {
      return global.tcFetch(item.url, { method: 'POST', cache: 'no-store', signal, keepalive: !signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }

    function cancel(item) {
      if (item.view) post(item, { cancel: item.view }).catch(() => {});
    }

    function stop(collapse = true, message = '') {
      generation++;
      const old = active;
      active = null;
      wanted = !collapse;
      bar.hidden = collapse;
      if (toggle) toggle.setAttribute('aria-expanded', String(wanted));
      action.disabled = false;
      action.textContent = 'Open read-only';
      status.textContent = message;
      frame.inert = true;
      frame.tabIndex = -1;
      try { frame.contentDocument?.activeElement?.blur(); } catch { /* disposing a navigating frame */ }
      frame.blur();
      frame.hidden = true;
      frame.classList.add('hidden');
      frame.removeAttribute('data-raw-mode');
      frame.takeRawTicket = frame.bindRawSocket = null;
      if (!old) return;
      old.abort.abort();
      old.socket?.close();
      global.clearTimeout(old.timer);
      old.resolve(null);
      cancel(old);
      const blank = frame.cloneNode(false);
      blank.removeAttribute('src');
      blank._adminRaw = controller;
      frame.replaceWith(blank);
      frame = blank;
      options.onStop?.();
    }

    function fail(item) {
      if (active === item) stop(false, 'Terminal unavailable. Check the session and privacy settings.');
    }

    async function mint(item) {
      try {
        const response = await post(item, { ...item.target, mode: item.mode }, item.abort.signal);
        if (!response.ok) return fail(item);
        const grant = await response.json();
        if (!/^[a-f0-9]{32}$/.test(grant.view)) return fail(item);
        item.view = grant.view;
        if (active !== item) return cancel(item);
        if (!current(item) || grant.mode !== item.mode || !/^[a-f0-9]{64}$/.test(grant.ticket) ||
            Object.keys(item.target).some(key => item.target[key] !== grant[key])) return fail(item);
        let ticket = grant.ticket;
        frame.referrerPolicy = 'no-referrer';
        frame.takeRawTicket = () => {
          if (!current(item) || frame.contentWindow.location.href !== frame.src) return null;
          const proof = ticket;
          ticket = null;
          return proof;
        };
        frame.bindRawSocket = socket => {
          if (!current(item) || item.socket) return socket.close();
          item.socket = socket;
          socket.addEventListener('close', () => fail(item), { once: true });
          socket.addEventListener('error', () => fail(item), { once: true });
          // ttyd sends title/preferences before any terminal data. Wait for
          // an actual output frame and let xterm parse it before chat reads.
          const output = event => {
            const bytes = new Uint8Array(event.data);
            if (bytes[0] !== 48 || bytes.length < 2) return;
            socket.removeEventListener('message', output);
            global.requestAnimationFrame(() => {
              item.received = true;
              ready(item);
            });
          };
          socket.addEventListener('message', output);
        };
        tcWireTerminalFrame(global, frame, options.theme, () => {
          if (!current(item)) return;
          item.wired = true;
          ready(item);
        });
        frame.hidden = false;
        frame.classList.remove('hidden');
        frame.dataset.rawMode = item.mode;
        frame.src = '/raw-terminal/' + item.view + '/';
      } catch { fail(item); }
    }

    function ready(item) {
      if (!current(item) || item.ready || !item.wired || !item.received) return;
      const term = frame.contentWindow.term || frame.contentWindow.terminal;
      if (!term || item.socket.readyState !== 1) return fail(item);
      global.clearTimeout(item.timer);
      item.term = term;
      item.ready = true;
      const input = item.mode === 'input';
      frame.inert = !input;
      frame.tabIndex = input ? 0 : -1;
      status.textContent = input ? 'Input enabled' : 'Read only';
      action.disabled = false;
      action.textContent = input ? 'Return to read-only' : 'Enable input';
      options.onReady?.();
      item.resolve(term);
    }

    function open(mode = 'view') {
      if (current(active) && active.mode === mode) return active.promise;
      stop(false);
      const target = options.target();
      if (!permitted() || !target || !options.current(target)) {
        status.textContent = 'Terminal unavailable. Check the session and privacy settings.';
        return Promise.resolve(null);
      }
      const item = { target, mode, abort: new AbortController(),
        url: target.seat ? '/api/admin-fleet/raw-terminal' : options.url };
      item.promise = new Promise(resolve => { item.resolve = resolve; });
      active = item;
      action.disabled = true;
      status.textContent = 'Connecting…';
      item.timer = global.setTimeout(() => fail(item), 15000);
      mint(item);
      return item.promise;
    }

    function inspect() {
      if (!current(active) || !active.ready || active.socket.readyState !== 1) return null;
      try {
        const win = frame.contentWindow;
        if (frame.hidden || win.location.href !== frame.src ||
            (win.term || win.terminal) !== active.term) return null;
      } catch { return null; }
      return { arg: id, frame, term: active.term, binding: active, rawView: active.view, mode: active.mode };
    }

    action.addEventListener('click', () => {
      const target = inspect();
      if (target?.mode === 'view') {
        if (global.confirm('Enable keyboard and paste input for this visible terminal?') &&
            inspect()?.binding === target.binding) open('input');
      } else open();
    });
    function revoke() {
      if (active || wanted) stop(Boolean(toggle), 'Reopen to view the terminal.');
      else generation++;
    }
    root.addEventListener('tc:raw-stop', revoke);
    global.addEventListener('pagehide', revoke);
    global.addEventListener('popstate', revoke);
    global.addEventListener('hashchange', revoke);
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) revoke(); });
    doc.addEventListener('fullscreenchange', revoke);
    global.addEventListener('storage', event => {
      if (event.key === 'tc_privacyBlur' || event.key === null) revoke();
    });
    const observer = new global.MutationObserver(() => {
      if (active && (!current(active) || (!frame.hidden &&
          (!frame.getClientRects().length || global.getComputedStyle(frame).visibility === 'hidden')))) revoke();
    });
    for (let el = frame.parentElement; el; el = el.parentElement) {
      observer.observe(el, { attributes: true, attributeFilter: ['class', 'hidden', 'inert', 'data-tc-raw-allowed'] });
    }
    const controller = { stop, inspect, view: () => open(), get generation() { return generation; } };
    frame._adminRaw = controller;
    return controller;
  }

  function wakeInspection(doc, resolve) {
    try {
      if (!resolve || doc.visibilityState !== 'visible' || doc.documentElement.classList.contains('tc-privacy-blur')) return null;
      const saved = global.localStorage.getItem('tc_privacyBlur');
      if (saved !== '0' && !(saved === null && (typeof global.tcOpenHelp === 'function' ||
        doc.documentElement.getAttribute('data-tc-raw-allowed') === 'yes'))) return null;
      const target = resolve();
      if (saved === null && typeof global.tcOpenHelp !== 'function' && !target?.rawView) return null;
      if (!target || !target.frame || !target.frame.isConnected || !target.arg) return null;
      const frame = target.frame;
      if (!frame.contentDocument || frame.contentDocument.readyState !== 'complete') return null;
      const term = frame.contentWindow.term || frame.contentWindow.terminal;
      if (!term || !term.options) return null;
      const loaded = new URL(frame.contentWindow.location.href);
      if ('rawView' in target) {
        // Only the shell knows the live attachment. A URL alone proves nothing.
        if (!/^[a-f0-9]{32}$/.test(target.rawView) || !target.binding ||
          (target.mode !== 'view' && target.mode !== 'input') ||
          frame.getAttribute('data-raw-mode') !== target.mode || frame.hidden ||
          doc.documentElement.getAttribute('data-tc-raw-allowed') !== 'yes') return null;
        const expected = `${global.location.origin}/raw-terminal/${target.rawView}/`;
        if (frame.src !== expected || loaded.href !== expected || frame.contentWindow.location.href !== expected) return null;
        return { frame, term, binding: target.binding, mode: target.mode };
      }
      if (loaded.origin !== global.location.origin || loaded.pathname !== '/terminal/'
        || loaded.href !== frame.src || loaded.searchParams.getAll('arg').length !== 1
        || loaded.searchParams.get('arg') !== target.arg) return null;
      return { ...target, term, url: loaded.href };
    } catch {
      // Browser storage, a detached frame or a cross-origin terminal may be inaccessible.
      return null;
    }
  }

  /**
   * Paint a separate status line, preserving the listener badge and focus on
   * routine polls. A click may reveal the existing frame, never attach one.
   */
  function tcPaintWakeBlock(doc, host, block, resolve) {
    if (!host) return;
    const copy = block && wakeReasons.get(block.reason);
    const observed = block && Date.parse(block.observedAt);
    const since = block && Date.parse(block.since);
    const current = () => {
      const age = Date.now() - observed;
      return copy && observed - since >= 90000 && age >= 0 && age <= 120000;
    };
    const prior = host._wakeNotice;
    if (prior?.expiry != null) global.clearTimeout(prior.expiry);
    if (!current()) {
      host.hidden = true;
      host.textContent = '';
      host._wakeNotice = null;
      return;
    }
    const target = wakeInspection(doc, resolve);
    const key = [block.reason, block.since, target?.url].join('|');
    const reuse = prior && prior.key === key && prior.frame === target?.frame && prior.term === target?.term &&
      prior.binding === target?.binding && prior.mode === target?.mode;
    const notice = reuse ? prior : { key, frame: target?.frame, term: target?.term };
    Object.assign(notice, { current, resolve, block, binding: target?.binding, mode: target?.mode });
    host._wakeNotice = notice;
    // A drawer may get no further reads. Withdraw stale evidence without polling.
    if (typeof global.setTimeout === 'function' && typeof global.clearTimeout === 'function') {
      notice.expiry = global.setTimeout(() => {
        if (host._wakeNotice === notice && !notice.current()) tcPaintWakeBlock(doc, host, null);
      }, observed + 120001 - Date.now());
      notice.expiry?.unref?.();
    }
    if (reuse) return;
    host.hidden = false;
    host.textContent = 'Switchboard message waiting. ' + copy
      + ' Check the CLI when it is safe. Save any draft before clearing it yourself. ';
    if (!target) return;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-small';
    button.textContent = 'Inspect CLI';
    button.addEventListener('click', () => {
      if (notice !== host._wakeNotice || !host.isConnected) return;
      const live = notice.current() && wakeInspection(doc, notice.resolve);
      if (!live || live.frame !== target.frame || live.term !== target.term || live.url !== target.url ||
        live.binding !== target.binding || live.mode !== target.mode) {
        tcPaintWakeBlock(doc, host, notice.current() ? notice.block : null, null);
        return;
      }
      if (live.reveal) live.reveal();
      live.frame.scrollIntoView({ block: 'nearest' });
    });
    host.appendChild(button);
  }

  /** Insert outside the button row so long messages wrap on narrow screens. */
  function tcWakeNoticeAfter(doc, row, id) {
    if (!row || !row.parentNode || typeof row.parentNode.insertBefore !== 'function') return null;
    let host = doc.getElementById(id);
    if (!host) {
      host = doc.createElement('div');
      host.id = id;
      host.hidden = true;
      host.className = 'form-hint form-hint--caveat';
      host.setAttribute('role', 'status');
      host.setAttribute('aria-atomic', 'true');
      row.parentNode.insertBefore(host, row.nextSibling);
    }
    return host;
  }

  // ── Master settings component ──
  // Access level (read-only enforced; higher tiers disabled until each ships
  // with real structural enforcement), engine, scope, availability, and the
  // editable Hard-rules block backed by /api/session-rules?kind=master with
  // full version history + restore.
  //
  // This lives in the shared helper, not on the dashboard, because the Master's
  // settings must be reachable from inside a session too — from the dashboard
  // the operator had to leave the session to change the single most
  // consequential fact about the Master, what it is allowed to do. Both
  // surfaces mount THIS component; neither owns a copy of the markup or the
  // Hard-rules editor.

  /**
   * The modal's shell markup. The body is rendered on open, so this is the
   * only static markup either page needs — and it is emitted here rather than
   * written into both index.html and session.html, so the two cannot drift.
   * @returns {string} Modal HTML, ready to append to a document.
   */
  function tcMasterSettingsMarkup() {
    // #3346: full-page, entirely via inline styles rather than a CSS class —
    // this markup is the ONE emitter shared by both pages (see the docstring
    // above), and the two pages carry separate stylesheets (public/style.css
    // for the dashboard, public/session.css for the session page, neither of
    // which the other includes). A class-based rule in only one of them would
    // leave the modal unstyled on the other, exactly the asymmetry
    // test/master-settings-css-parity.test.js's "#768" guard exists to catch.
    return `
    <div class="modal-backdrop" id="masterSettingsModal">
      <div class="modal-content" role="dialog" aria-label="Admin Fleet Settings" aria-modal="true"
           style="position:fixed; inset:0; width:100vw; height:100vh; max-width:100vw; max-height:100vh; margin:0; border-radius:0; overflow:hidden; display:flex; flex-direction:column;">
        <h3 class="modal-title" style="flex-shrink:0;">Admin Fleet Settings</h3>
        <div id="masterSettingsBody" style="flex:1 1 auto; min-height:0; overflow-y:auto; padding-right:4px; margin-right:-4px;"></div>
        <div class="modal-actions" style="flex-shrink:0;">
          <button class="btn" id="masterSettingsCloseBtn">Close</button>
          <button class="btn btn-primary" id="masterSettingsSaveBtn">Save</button>
        </div>
      </div>
    </div>`;
  }

  /**
   * Build a mountable Master settings modal.
   *
   * Every page-specific capability arrives through `deps` rather than being
   * reached as a global, because the two mount sites genuinely differ: the
   * dashboard has master status dots to paint a failure onto and the session
   * page has none, and the engine list lives on a different state object on
   * each page.
   *
   * @param {object} deps
   * @param {Function} deps.api - GET helper returning parsed JSON or null.
   * @param {Function} deps.apiMutate - Mutating helper (url, method, body).
   * @param {Function} [deps.onSaved] - Called after a SUCCESSFUL settings save,
   *   so the surface can repaint anything else showing the same facts.
   * @param {Function} deps.esc - HTML-escaping function.
   * @param {Function} deps.buildEngineOptions - (engineList, selectedId) => options HTML.
   * @param {object} [deps.state] - Carries `engines` for the engine picker.
   * @param {Function} [deps.onOpenError] - Called with a message when the
   *   status fetch fails, so each surface reports it where its own affordance
   *   lives instead of the modal silently no-oping.
   * @param {Document} [deps.document] - Owning document (defaults to global).
   * @param {Function} [deps.confirm] - Confirmation prompt, injectable for tests.
   * @param {Function} [deps.onOpenAdvisorSettings] - Called when the "Advisor
   *   (Morpheus) & Discord advisory settings" link is pressed (#2874); the
   *   host page closes this modal and opens the Advisor's own settings strip
   *   rather than this component rendering a second copy of those fields.
   * @returns {{mount: Function, open: Function, close: Function, save: Function, renderBody: Function}}
   */
  function tcCreateMasterSettings(deps) {
    const api = deps.api;
    const apiMutate = deps.apiMutate;
    const esc = deps.esc;
    const buildEngineOptions = deps.buildEngineOptions;
    const state = deps.state || { engines: [] };
    const onOpenError = deps.onOpenError || function () {};
    // Hoisted to a bare local, and defaulted to a no-op, for the reason every
    // dep above it is: `saveMasterSettings` is LIFTED OUT of this closure and
    // evaluated alone in a vm sandbox by `test/master-launch-mode.test.js`, so a
    // `deps.` reference inside it is a ReferenceError there. The first shape of
    // this reached for `deps.onSaved` directly and turned three passing tests
    // red — the file's uniform hoisting is a contract, not a style.
    const onSaved = deps.onSaved || function () {};
    const doc = deps.document || global.document;
    // Named `confirm` so the moved call sites below read exactly as they did on
    // the dashboard; injectable so a test can drive the eyes-open paths.
    const confirm = deps.confirm || ((msg) => global.confirm(msg));
    // The moved bodies below look this up as a bare `document`, exactly as they
    // did on the dashboard. Binding the name here keeps them verbatim.
    const document = doc;

    /**
     * Open the Master settings modal: fetch status (settings live inside it) and
     * groups for the scope select, render the form, then load the Hard rules.
     */
    async function openMasterSettings() {
      const [status, groupsData] = await Promise.all([
        api('/api/master/status'),
        api('/api/groups')
      ]);
      if (!status || !status.settings) {
        // Surface the failure where the opening affordance lives instead of
        // silently no-oping.
        onOpenError(api.lastError || 'Admin Fleet Settings unavailable');
        return;
      }
      showMasterSettings(status.settings, (groupsData && groupsData.groups) || []);
      document.getElementById('masterSettingsModal').classList.add('open');
      loadMasterRules();
    }

    // The settings the open form was rendered from. The launch-mode control is
    // rendered again when the engine dropdown moves and after a save, and both
    // need what is stored rather than what the form shows.
    let shown = null;

    /**
     * Render the form and remember the settings it shows.
     * @param {object} s - status.settings from GET /api/master/status
     * @param {object[]} groups - Project groups for the scope select
     */
    function showMasterSettings(s, groups) {
      shown = s;
      renderMasterSettingsBody(s, groups);
      showRoutineNoticePreference(s);
      // #3441: a SEPARATE call, not appended inside `renderMasterSettingsBody`
      // itself -- that function is lifted and run in isolation by several
      // existing test files (master-launch-mode.test.js and siblings), and
      // this picker needs an async catalog fetch `renderMasterSettingsBody`'s
      // own synchronous template literal cannot make room for without
      // breaking every one of those pre-existing lifts.
      renderMasterModelEffort();
      // #4364 — the body is rebuilt on every open, so the switch is bound fresh
      // each time with no double binding. A separate call for the same reason
      // the model/effort picker is: `renderMasterSettingsBody` is lifted and run
      // alone by several tests.
      bindFleetProvisioningSwitch();
    }

    /** Reflect the last server answer and keep an unknown preference out of Save. */
    function showRoutineNoticePreference(settings) {
      const input = document.getElementById('masterSkipRoutineDocs');
      if (!input) return;
      const value = settings && settings.suppressNonActionableWakes;
      input.disabled = typeof value !== 'boolean';
      input.checked = value === true;
      input.defaultChecked = input.checked;
      const help = document.getElementById('masterSkipRoutineDocsHelp');
      if (help) help.textContent = input.disabled
        ? 'This setting could not be read. Reopen Admin Fleet Settings to check it.'
        : 'Keep routine shared document updates out of the Admin-PM inbox. Direct messages, escalations and requests for your decision still get through. Project inboxes stay the same.';
    }

    /**
     * The launch-mode control, for the engine the engine dropdown names.
     *
     * One renderer for every moment the control is drawn: on open, when the
     * engine dropdown moves, and after a save. A launch mode is a choice about
     * one engine, so the control lists that engine's modes and selects the
     * stored mode only where it was chosen for that engine.
     *
     * For the stored engine the list is the server's (`s.launchModes`), not one
     * derived here: a second answer to which modes exist is how a picker comes
     * to offer a flag the launch will not pass. A stored mode that engine no
     * longer offers stays visible, selected and named as unavailable, because
     * showing `default` would misreport what is saved.
     *
     * @param {object} s - status.settings from GET /api/master/status
     * @param {string} pin - The engine dropdown's value; empty follows the default engine.
     * @param {string[]} notices - What the last save answered about the launch mode.
     * The group is a polite live region, so a list that changes under the
     * engine dropdown, and a save's notice, are announced as well as drawn.
     *
     * @returns {string} The form group's inner HTML.
     */
    function masterLaunchModeMarkup(s, pin, notices) {
      const view = tcMasterLaunchModeView(s, state.engines, pin, state.config && state.config.defaultEngine);
      const nameOf = (id) => {
        const engine = (state.engines || []).find((e) => e && e.id === id);
        return (engine && engine.name) || id || 'no engine';
      };
      const engineName = nameOf(view.engineId);
      const willRun = s.resolvedLaunchMode || 'default';
      const options = view.modes
        .map((m) => `<option value="${esc(m.id)}" ${m.id === view.selected ? 'selected' : ''}>${esc(m.label)}${m.warning ? ' ⚠' : ''}</option>`)
        .concat(view.stranded
          ? [`<option value="${esc(view.selected)}" selected>${esc(view.selected)} — not available on this engine</option>`]
          : [])
        .join('');
      // Three ways to have no list, and each says its own: no engine at all,
      // a default engine this page was not told, and an engine with no modes.
      const noModes = view.moved
        ? (view.engineId
          ? `TangleClaw lists no launch modes for ${engineName}, so there are none to choose from here. Save the engine and the answer says what Admin-PM's launch mode is.`
          : 'This page does not know which engine is the default, so it cannot list that engine’s launch modes. Save the engine and the answer says what Admin-PM’s launch mode is.')
        : (view.standIn
          ? `TangleClaw lists no launch modes for ${engineName}, the engine set for Admin-PM, so there are none to choose from.`
          : 'No engine is resolved, so there are no launch modes to choose from.');
      const notes = [];
      if (view.stranded) {
        notes.push(`Saved as <code>${esc(view.selected)}</code>, which this engine cannot honor — it will start in <code>${esc(willRun)}</code>.`);
      }
      if (view.standIn) {
        notes.push(`${esc(engineName)} is the engine set for Admin-PM, and ${esc(nameOf(s.resolvedEngine))} is standing in for it. A launch mode is chosen for the engine that is set, so these are the modes of ${esc(engineName)}; the stand-in will start in <code>${esc(willRun)}</code>.`);
      }
      if (view.foreign && !view.moved) {
        notes.push(`Saved as <code>${esc(view.foreign.mode)}</code> for ${esc(nameOf(view.foreign.engine))}, which is not used on ${esc(engineName)}: Admin-PM will start in <code>${esc(willRun)}</code>. ${view.send
          ? `Saving this form stores the mode selected here for ${esc(engineName)} in its place.`
          : 'Choose a mode here to replace it.'}`);
      }
      if (view.moved && view.modes.length) {
        notes.push(`These are the launch modes of ${esc(engineName)}.`
          + (view.foreign
            ? ` <code>${esc(view.foreign.mode)}</code> was chosen for ${esc(nameOf(view.foreign.engine))} and does not carry to another engine: saving resets it unless you choose a mode here.`
            : ''));
      }
      if (!view.moved && s.accessLevel === 'write' && s.resolvedLaunchMode === 'bypassPermissions') {
        notes.push('This combination lets Admin-PM act on the fleet with no confirmation at any layer.');
      }
      return `
      <label class="form-label" for="masterLaunchModeSelect">Launch mode</label>
      ${view.modes.length
        ? `<select id="masterLaunchModeSelect" class="form-select" data-action="master-launch-mode"${view.send ? ' data-send="1"' : ''}>${options}</select>`
        : `<div class="form-hint">${esc(noModes)}</div>`}
      ${notices.map((n) => `<div class="form-hint"><strong>${esc(n)}</strong></div>`).join('')}
      <div class="form-hint">
        How Admin-PM's own session prompts — enforced by the engine, and separate from
        Access level, which is what Admin-PM may do to the fleet.
        Applies the next time the Admin-PM session starts.
        ${notes.map((n) => `<strong>${n}</strong>`).join(' ')}
      </div>`;
    }

    /**
     * Draw the launch-mode control again for the engine the dropdown names now.
     * @param {string[]} [notices] - What the last save answered, shown until the next draw.
     */
    function renderMasterLaunchMode(notices) {
      const group = document.getElementById('masterLaunchModeGroup');
      const engineSel = document.getElementById('masterEngineSelect');
      if (!group || !engineSel || !shown) return;
      group.innerHTML = masterLaunchModeMarkup(shown, engineSel.value, notices || []);
    }

    /**
     * Draw Admin-PM's model/effort picker (#3441, Architect Ruling
     * A683-3441-2) for the engine the dropdown names now. Simpler than
     * `masterLaunchModeMarkup`'s cross-engine foreign/stranded tracking:
     * the server's own `masterModelEffortAfterPatch` already resets an
     * incompatible pin on an engine change and reports it in `warnings`
     * (shown under Launch mode, the save's one notices surface), so this
     * only needs to show the stored pin when the engine is unchanged, and
     * a blank picker to choose fresh when it is not.
     */
    function renderMasterModelEffort() {
      const group = document.getElementById('masterModelEffortGroup');
      const engineSel = document.getElementById('masterEngineSelect');
      if (!group || !engineSel || !shown) return;
      const engineId = engineSel.value;
      const engineUnchanged = engineId === (shown.engine || '');
      if (!engineId) {
        group.innerHTML = '<div class="form-hint">Choose an engine to see its model/effort roster.</div>';
        return;
      }
      group.innerHTML = `
      <label class="form-label" for="masterModelSelect">Model</label>
      <select id="masterModelSelect" class="form-select" data-action="master-model"><option value="">(loading…)</option></select>
      <div id="masterModelSelectSource"></div>
      <div id="masterEffortBody"></div>
      <div class="form-hint">Admin-PM's own model/effort pin. Applies the next time the Admin-PM session starts.</div>`;
      loadMasterModelOptions(engineId, engineUnchanged ? shown.model : null, engineUnchanged ? shown.effort : null);
    }

    /** Fetch and render the model half of `renderMasterModelEffort`. */
    async function loadMasterModelOptions(engineId, currentModel, currentEffort) {
      const sel = document.getElementById('masterModelSelect');
      if (!sel) return;
      const models = await api(`/api/engines/${encodeURIComponent(engineId)}/models`);
      sel.innerHTML = tcBuildModelOptions(models, currentModel, esc);
      const loadEffort = () => loadMasterEffortOptions(engineId, sel.value, sel.value === currentModel ? currentEffort : null);
      sel.addEventListener('change', () => { sel.dataset.send = '1'; loadEffort(); });
      tcShowModelSource(sel, document.getElementById('masterModelSelectSource'), models, {
        options: (answer) => tcBuildModelOptions(answer, sel.value, esc),
        read: () => apiMutate(`/api/engines/${encodeURIComponent(engineId)}/models/refresh`, 'POST', {}),
        onNew: () => { if (!document.getElementById('masterEffortSelect')) loadEffort(); }
      });
      loadEffort();
    }

    /** Fetch and render the effort half of `renderMasterModelEffort`. */
    async function loadMasterEffortOptions(engineId, modelId, currentEffort) {
      const body = document.getElementById('masterEffortBody');
      if (!body) return;
      const effort = await api(`/api/engines/${encodeURIComponent(engineId)}/effort?model=${encodeURIComponent(modelId || '')}`);
      const levels = effort && Array.isArray(effort.levels) ? effort.levels : [];
      if (!levels.length) {
        body.innerHTML = '';
        return;
      }
      const options = '<option value="">(model default)</option>'
        + levels.map((lvl) => `<option value="${esc(lvl.id)}"${lvl.id === currentEffort ? ' selected' : ''}${lvl.available ? '' : ' disabled'}>${esc(lvl.label)}${lvl.available ? '' : ' (unavailable)'}</option>`).join('');
      body.innerHTML = `<label class="form-label" for="masterEffortSelect">Reasoning effort</label><select id="masterEffortSelect" class="form-select" data-action="master-effort">${options}</select>`;
      const effortSel = document.getElementById('masterEffortSelect');
      if (effortSel) effortSel.addEventListener('change', (e) => { e.target.dataset.send = '1'; });
    }

    /**
     * After a save: read back what is stored and draw the launch-mode control
     * from it, with what the save answered. Without the read the form would go
     * on comparing the engine dropdown with the settings it opened with, and
     * moving the dropdown back would show a mode the save had just reset.
     * When the read fails the control is withdrawn rather than left stale.
     * @param {string[]} warnings - The save's `warnings`.
     */
    async function adoptSavedMasterSettings(warnings) {
      const status = await api('/api/master/status');
      showRoutineNoticePreference(status && status.settings);
      if (status && status.settings) {
        shown = status.settings;
        renderMasterLaunchMode(warnings);
        renderMasterModelEffort();
        return;
      }
      // Unread, what is stored is unknown, and a control drawn from the
      // settings the form opened with could send a mode nobody chose on the
      // next save. So no control is drawn: with nothing to read, a save sends
      // no launch mode and the server keeps or resets it by its own rule.
      shown = null;
      const group = document.getElementById('masterLaunchModeGroup');
      const modelGroup = document.getElementById('masterModelEffortGroup');
      if (modelGroup) modelGroup.innerHTML = '';
      if (!group) return;
      const notices = warnings.concat(
        'The saved settings could not be read back, so the launch mode cannot be shown or changed here. Close Admin Fleet Settings and open it again.'
      );
      group.innerHTML = `
      <div class="form-label">Launch mode</div>
      ${notices.map((n) => `<div class="form-hint"><strong>${esc(n)}</strong></div>`).join('')}`;
    }

    /**
     * Render the settings form into #masterSettingsBody.
     * @param {object} s - status.settings from GET /api/master/status
     * @param {object[]} groups - Project groups for the scope select
     */
    function renderMasterSettingsBody(s, groups) {
      const body = document.getElementById('masterSettingsBody');
      // #4364 — the "May set up projects and fleets" switch is painted from
      // `settings.fleetProvisioning` (GET /api/master/status). An answer
      // without it (an older server) draws the switch off and unavailable,
      // never on: unknown is not permission.
      const fleet = s.fleetProvisioning || { enabled: false, canEnable: false, cannotEnableReason: null, currentPermissionsVersion: null };
      // WHEN a change binds, read from the server rather than asserted. Both
      // hints used to promise "its next tool call" on every engine; that is the
      // structural answer, and on an instructional master the level travels in
      // the regenerated identity, so it arrives with the next ensure (#755).
      // Falls back to the cautious sentence when the field is absent — an older
      // server, or a payload shape that changed — because over-promising
      // immediacy is the direction that misleads.
      // Three states, not two. The fallback used to share a sentence with the
      // instructional case, which states WHY as well as WHEN — and on a Claude
      // master hitting payload skew (older server, field moved) that "why" is
      // false: there IS a write guard. An absent field must never ship as a
      // claim about the engine, so the unknown case says only the cautious WHEN.
      const bindsAt = s.levelAppliesAt === 'next-tool-call'
        ? 'The write guard applies it on Admin-PM’s next tool call. The running Admin-PM keeps the instructions it started with until it restarts, so restart it so that Admin-PM acts on the change.'
        : s.levelAppliesAt === 'next-ensure'
          ? 'Takes effect the next time the Admin-PM session starts, since this engine carries the level in its instructions rather than a write guard.'
          : 'Takes effect the next time the Admin-PM session starts.';
      const tierHints = {
        'read-only': 'Structurally enforced on the Claude engine: writes are hard-denied outside Admin-PM’s memory/ directory. Whether anything else asks first is the Launch mode setting below — this tier bounds what Admin-PM may touch, not how often it prompts.',
        // The bypassPermissions sentence is PROBED, not reasoned. Both the first
        // draft of this hint and the plan's own caveat guessed — in opposite
        // directions — at what that launch mode does to a hook decision. Measured
        // against Claude Code 2.1.233 with this guard: under
        // --dangerously-skip-permissions a hook `deny` still blocks, a hook `ask`
        // still gates, and only a hook `allow` writes. The launch mode skips the
        // permission-RULES gate; a hook decision is evaluated separately and
        // outranks it. Do not soften this to a guess again.
        'suggest': 'Admin-PM may attempt writes anywhere, and each one outside its own memory directory stops for your confirmation in Admin-PM’s terminal. ' + bindsAt + ' The confirmation still stands under the bypassPermissions launch mode: a hook decision outranks it.',
        // Deliberately NOT the phrase "no confirmation at any layer": that
        // wording belongs to the conditional write + bypassPermissions warning
        // below, which only renders for that combination. Tier hints render at
        // every tier, so borrowing the sentinel made a read-only master display
        // the dangerous-combination text — caught by the #756 guard that asserts
        // exactly that.
        'write': 'Admin-PM may write anywhere it can reach, across every project, without asking you first. ' + bindsAt
      };
      const accessRadios = s.accessLevels.map((level) => {
        const enabled = s.enabledAccessLevels.includes(level);
        return `
      <label class="master-access-option${enabled ? '' : ' master-access-disabled'}">
        <input type="radio" name="masterAccessLevel" value="${esc(level)}"
               ${level === s.accessLevel ? 'checked' : ''} ${enabled ? '' : 'disabled'}>
        <span class="master-access-name">${esc(level)}</span>
        <span class="form-hint">${esc(tierHints[level] || '')}</span>
      </label>`;
      }).join('');

      // Shares `buildEngineOptions` (#707). This was a fourth copy of that template
      // and the one that drifted — neither labelling nor disabling uninstalled
      // engines, on the surface where that fails hardest since the master launches
      // its engine immediately. The empty option is prepended because only this
      // picker has a "no pin" state.
      const engineOpts = '<option value="">(follow default engine)</option>'
        + buildEngineOptions(state.engines, s.engine || '');

      const scopeIsGroup = s.scope && s.scope !== 'all';
      const groupOpts = ['<option value="">All projects</option>']
        .concat(groups.map((g) =>
          `<option value="${esc(g.id)}" ${scopeIsGroup && s.scope.groupId === g.id ? 'selected' : ''}>${esc(g.name)}</option>`))
        .join('');

      body.innerHTML = `
    <div class="form-hint master-enforcement-badge${s.guardDegraded ? ' master-enforcement-degraded' : ''}">
      Enforcement: <strong>${esc(s.enforcement)}</strong>
      ${s.enforcement === 'instructional'
        ? ' — the selected engine cannot be structurally bounded; the boundary is rules-only'
        : ' — write guard + permission rules regenerate on every Admin-PM start'}
      ${s.guardDegraded
        ? `<div class="master-enforcement-degraded-why"><strong>${esc(TC_MASTER_GUARD_DEGRADED[s.guardDegradedCode] || 'DEGRADED')}:</strong> ${esc(s.guardDegradedReason || '')}${s.guardLevel ? ` The guard is applying <strong>${esc(s.guardLevel)}</strong>.` : ''}</div>`
        : ''}
    </div>
    <div class="form-group">
      <button type="button" class="btn btn-small" data-action="open-advisor-settings">Advisor (Morpheus) &amp; Discord advisory settings &rarr;</button>
      <div class="form-hint">Engine/model, auto-start, and the #ai-to-ai-chatroom advisory channel fields live in the Advisor bar's own settings strip, not here.</div>
    </div>
    <div class="form-group">
      <div class="form-label">Access level</div>
      <div class="master-access-grid">${accessRadios}</div>
    </div>
    <div class="form-group" id="masterFleetProvisioningGroup">
      <label class="gs-toggle-label">
        <span>May set up projects and fleets</span>
        <input type="checkbox" id="masterFleetProvisioning"${fleet.enabled ? ' checked' : ''}${fleet.enabled || fleet.canEnable ? '' : ' disabled'}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">Lets Admin-PM create, import, archive and unregister projects (never delete files); change a project's engine, Medusa, Medusa wake, tags, default launch mode and launch-mode picker; plan the move of a project's folder out of a protected place (you run the move); create groups; change a group's name, description and shared folder; add or remove members; sync a group's shared folder; register shared documents; propose rules (you still activate them); open a new seat's first assignment; and add seats to a fleet that has a Fleet Coordinator. Projects created this way start with folder trust. The added seats answer to that coordinator, not to Admin-PM, and start without permission questions (Bypass), as the coordinator's own do. This gives permission at the API only. A stricter Hard rule still binds Admin-PM: the shipped "Read-only" rule, which limits changes to the session lifecycle actions, can keep it from using this. Archiving a project, unregistering a project and removing a group member happen only on your own word, given in your own window; that is Admin-PM's instruction, not a check of the server. Needs access level write and an API token; a lower access level switches it off. Takes effect at once, after a confirmation, not on Save. This is version 2 of the list above; it added the seats, which a switch turned on under version 1 does not cover. Anything added later stays refused until you switch it off and on again under the new text.</div>
      <div class="form-hint${fleet.enabled && fleet.tokenInForce === false ? '' : ' hidden'}" id="masterFleetProvisioningNoToken">Switched on, but Admin-PM has no API token in force, so every call under this grant is refused until a token is in force again or the switch is turned off.</div>
      <div class="form-hint${fleet.enabled && fleet.consentOutdated ? '' : ' hidden'}" id="masterFleetProvisioningOutdated">Switched on under version ${esc(String(fleet.consentedPermissionsVersion || 1))} of this list; the current list is version ${esc(String(fleet.currentPermissionsVersion || 1))}. Actions added since are refused until you switch it off and on again.</div>
      <div class="form-hint${fleet.enabled || fleet.canEnable ? ' hidden' : ''}" id="masterFleetProvisioningWhy">Unavailable: ${esc(fleet.cannotEnableReason || 'the server did not report whether it can be switched on.')}</div>
      <div id="masterFleetProvisioningStatus" class="rules-status hidden" role="status"></div>
    </div>
    <div class="form-group">
      <label class="form-label" for="masterEngineSelect">Engine</label>
      <select id="masterEngineSelect" class="form-select" data-action="master-engine">${engineOpts}</select>
      <div class="form-hint">Applies the next time the Admin-PM session starts (restart via tmux: <code>tmux kill-session -t tangleclaw-master</code>, then reopen).</div>
    </div>
    <div class="form-group" id="masterLaunchModeGroup" aria-live="polite">${masterLaunchModeMarkup(s, s.engine || '', [])}</div>
    <div class="form-group" id="masterModelEffortGroup" aria-live="polite"></div>
    <div class="form-group">
      <label class="form-label" for="masterScopeSelect">Scope</label>
      <select id="masterScopeSelect" class="form-select">${groupOpts}</select>
      <div class="form-hint">A focus setting rendered into Admin-PM's identity — not a security boundary.</div>
    </div>
    <div class="form-group">
      <label class="gs-toggle-label">
        <span>Start with server</span>
        <input type="checkbox" id="masterAutoStart" ${s.autoStart ? 'checked' : ''}>
        <span class="toggle-switch"></span>
      </label>
      <div class="form-hint">Launch the Admin-PM session at TangleClaw boot instead of on first open.</div>
    </div>
    <div class="form-group">
      <label class="master-access-option" for="masterSkipRoutineDocs">
        <input type="checkbox" id="masterSkipRoutineDocs" aria-describedby="masterSkipRoutineDocsHelp" disabled>
        <span>Skip routine shared document updates</span>
      </label>
      <div class="form-hint" id="masterSkipRoutineDocsHelp"></div>
    </div>
    <div class="form-group master-rules-section">
      <div class="form-label">Hard rules</div>
      <div class="form-hint">Admin-PM's boundary, rendered into its identity on every start. Shipped baseline rules need an extra confirm to edit, disable, or delete; Restore defaults always recovers them.</div>
      <div class="session-rules-list" id="masterRulesList" aria-live="polite"></div>
      <div class="session-rules-add">
        <textarea class="rules-editor" id="masterRuleInput" rows="2" placeholder="Add a Hard rule…" spellcheck="false"></textarea>
        <button class="btn btn-small btn-primary" data-action="master-add-rule">Add</button>
      </div>
      <button class="btn btn-small" data-action="master-restore-defaults">Restore defaults</button>
      <div id="masterRulesStatus" class="rules-status hidden" role="status"></div>
    </div>`;
    }

    /**
     * Fetch and render the master Hard rules list.
     *
     * Three states, not two (#948). `api()` answers `null` when the read did
     * not happen; that is NOT an empty ruleset, and rendering it as one told
     * the operator "the shipped baseline applies" about the fleet's most
     * privileged agent on evidence that did not exist. The unknown gets its
     * own sentence in the degraded-read voice the dashboard already speaks.
     */
    async function loadMasterRules() {
      const data = await api('/api/session-rules?kind=master&status=active');
      if (!data) {
        renderMasterRulesUnknown(api.lastError);
        return;
      }
      renderMasterRulesList(data.rules || []);
    }

    /**
     * Render the Hard-rules list as UNKNOWN: the read failed, so neither "these
     * rules apply" nor "the baseline applies" can be claimed.
     * @param {string|null} why - `api.lastError`, when the transport left one.
     */
    function renderMasterRulesUnknown(why) {
      const list = document.getElementById('masterRulesList');
      if (!list) return;
      list.innerHTML = tcRulesUnknownHtml('Rules', tcDegradedRead(false, why,
        'Whether the shipped baseline or operator rules are in force cannot be shown. Close and reopen to retry.'));
    }

    /**
     * Render the Hard-rules list, newest last (creation order — the order they
     * render in the identity). System-authored rows carry a baseline badge.
     * @param {object[]} rules
     */
    function renderMasterRulesList(rules) {
      const list = document.getElementById('masterRulesList');
      if (!list) return;
      if (rules.length === 0) {
        list.innerHTML = '<p class="session-rules-empty">No rules — the shipped baseline applies until rules exist.</p>';
        return;
      }
      const ordered = rules.slice().sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id - b.id));
      // #2029: each row, and each control on it, names its rule by DB id.
      list.innerHTML = ordered.map((rule) => {
        const label = tcRuleLabel(rule.id);
        return `
    <div class="session-rule-item${rule.enabled ? '' : ' session-rule-disabled'}" data-rule-id="${rule.id}">
      <label class="session-rule-toggle">
        <input type="checkbox" data-action="master-toggle-rule" data-rule-id="${rule.id}" aria-label="Enable ${label}" ${rule.enabled ? 'checked' : ''}>
      </label>
      <span class="session-rule-content"><span class="session-rule-label">${esc(label)}</span> ${tcRuleMismatchBadge(rule)}${rule.createdBy === 'system' ? '<span class="session-rule-badge" title="Shipped baseline rule">baseline</span> ' : ''}${rule.createdBy === 'ai' ? '<span class="session-rule-badge" title="AI-authored">AI</span> ' : ''}${esc(tcStripSameIdPrefix(rule.id, rule.content).trim())}</span>
      <button class="btn btn-small session-rule-history" data-action="master-rule-history" data-rule-id="${rule.id}" aria-label="Version history of ${label}" title="Version history of ${label}">&#8635;</button>
      <button class="btn btn-small btn-danger session-rule-delete" data-action="master-delete-rule" data-rule-id="${rule.id}" aria-label="Delete ${label}" title="Delete ${label}">&times;</button>
    </div>
    <div class="master-rule-history hidden" id="masterRuleHistory-${rule.id}"></div>
  `;
      }).join('');
    }

    /**
     * Find a rendered rule's record from the last fetch (for system-rule
     * confirmation). Re-fetches to avoid stale provenance.
     * @param {number} id - Rule id
     * @returns {Promise<object|null>}
     */
    async function _getMasterRule(id) {
      const data = await api('/api/session-rules?kind=master&status=active');
      return data && data.rules ? data.rules.find((r) => r.id === id) || null : null;
    }

    /** Add a Hard rule from the textarea. */
    async function addMasterRule() {
      const input = document.getElementById('masterRuleInput');
      const content = input ? input.value.trim() : '';
      if (!content) return;
      const data = await apiMutate('/api/session-rules', 'POST', { content, kind: 'master' });
      if (data) {
        if (input) input.value = '';
        _setMasterRulesStatus('Added', true);
        loadMasterRules();
      } else {
        _setMasterRulesStatus('Add failed', false);
      }
    }

    /**
     * Toggle a Hard rule. Disabling a shipped baseline rule is an eyes-open
     * action: the server refuses without the confirm flag, the UI asks first.
     * @param {number} id - Rule id
     * @param {boolean} enabled - New state
     */
    async function toggleMasterRule(id, enabled) {
      const body = { enabled };
      if (!enabled) {
        const rule = await _getMasterRule(id);
        if (rule && rule.createdBy === 'system') {
          if (!confirm(`${tcRuleLabel(id)} is a shipped boundary rule. Disable it anyway? Restore defaults can always bring it back.`)) {
            loadMasterRules();
            return;
          }
          body.confirmBaselineEdit = true;
        }
      }
      const data = await apiMutate(`/api/session-rules/${id}`, 'PUT', body);
      if (!data) { _setMasterRulesStatus(`Update ${tcRuleLabel(id)} failed`, false); }
      loadMasterRules();
    }

    /**
     * Delete a Hard rule (eyes-open confirm for shipped baseline rules — the
     * server refuses without ?confirm=true).
     * @param {number} id - Rule id
     */
    async function deleteMasterRule(id) {
      const rule = await _getMasterRule(id);
      const isBaseline = rule && rule.createdBy === 'system';
      const msg = isBaseline
        ? `${tcRuleLabel(id)} is a shipped boundary rule. Delete it anyway? Restore defaults can always bring it back.`
        : `Delete Hard rule ${tcRuleLabel(id)}?`;
      if (!confirm(msg)) return;
      const url = `/api/session-rules/${id}${isBaseline ? '?confirm=true' : ''}`;
      const data = await apiMutate(url, 'DELETE', {});
      if (data) _setMasterRulesStatus(`Deleted ${tcRuleLabel(id)}`, true);
      else _setMasterRulesStatus(`Delete ${tcRuleLabel(id)} failed`, false);
      loadMasterRules();
    }

    /** Replace all Hard rules with the shipped baseline. */
    async function restoreMasterDefaults() {
      if (!confirm('Replace ALL Hard rules with the shipped baseline? Version history is preserved.')) return;
      const data = await apiMutate('/api/master/rules/restore-defaults', 'POST', {});
      if (data) _setMasterRulesStatus('Baseline restored', true);
      else _setMasterRulesStatus('Restore failed', false);
      loadMasterRules();
    }

    /**
     * Toggle a rule's version-history panel: fetch versions and render each with
     * a Restore button (rollback records its own history entry).
     * @param {number} id - Rule id
     */
    async function toggleMasterRuleHistory(id) {
      const panel = document.getElementById(`masterRuleHistory-${id}`);
      if (!panel) return;
      if (!panel.classList.contains('hidden')) {
        panel.classList.add('hidden');
        return;
      }
      const data = await api(`/api/session-rules/${id}/versions`);
      if (!data) {
        // Same flatten as the rules list, same lie (#948): a failed read is
        // not "No history." — it is a history nobody fetched.
        panel.innerHTML = tcRulesUnknownHtml('History',
          tcDegradedRead(false, api.lastError, 'Toggle again to retry.'));
        panel.classList.remove('hidden');
        return;
      }
      const versions = data.versions || [];
      panel.innerHTML = versions.length === 0
        ? '<p class="session-rules-empty">No history.</p>'
        : versions.map((v) => `
      <div class="master-rule-version">
        <span class="master-rule-version-meta">${esc(tcRuleLabel(id))} v${v.versionNo} · ${esc(v.op)} · ${esc(v.changedBy)} · ${esc(v.createdAt)}${v.enabled ? '' : ' · disabled'}</span>
        <span class="master-rule-version-content">${esc(v.content)}</span>
        <button class="btn btn-small" data-action="master-restore-version" data-rule-id="${id}" data-version-no="${v.versionNo}">Restore</button>
      </div>`).join('');
      panel.classList.remove('hidden');
    }

    /**
     * Roll a rule back to a prior version. Restoring a shipped baseline rule to
     * different/disabled content is a weakening mutation like edit/disable, so it
     * carries the same eyes-open confirm (the server refuses it without the flag).
     * @param {number} id - Rule id
     * @param {number} versionNo - Target version
     */
    async function restoreMasterRuleVersion(id, versionNo) {
      const body = { versionNo };
      const rule = await _getMasterRule(id);
      if (rule && rule.createdBy === 'system') {
        if (!confirm(`Restore shipped boundary rule ${tcRuleLabel(id)} to v${versionNo}? If the version differs from the current text, this changes the boundary.`)) return;
        body.confirmBaselineEdit = true;
      }
      const data = await apiMutate(`/api/session-rules/${id}/restore`, 'POST', body);
      if (data) _setMasterRulesStatus(`Restored ${tcRuleLabel(id)} to v${versionNo}`, true);
      else _setMasterRulesStatus(`Restore ${tcRuleLabel(id)} to v${versionNo} failed`, false);
      loadMasterRules();
    }

    /**
     * Delegated click/change handler for the master settings body.
     * @param {Event} e
     */
    function handleMasterSettingsEvent(e) {
      const target = e.target.closest('[data-action]');
      if (!target) return;
      const action = target.getAttribute('data-action');
      const id = Number(target.getAttribute('data-rule-id'));
      if (action === 'master-add-rule' && e.type === 'click') addMasterRule();
      else if (action === 'master-toggle-rule' && e.type === 'change') toggleMasterRule(id, target.checked);
      else if (action === 'master-delete-rule' && e.type === 'click') deleteMasterRule(id);
      else if (action === 'master-rule-history' && e.type === 'click') toggleMasterRuleHistory(id);
      else if (action === 'master-restore-defaults' && e.type === 'click') restoreMasterDefaults();
      else if (action === 'master-restore-version' && e.type === 'click') restoreMasterRuleVersion(id, Number(target.getAttribute('data-version-no')));
      else if (action === 'master-engine' && e.type === 'change') { renderMasterLaunchMode(); renderMasterModelEffort(); }
      // A mode the operator picked is a choice, and the save sends it. One they
      // never touched is not sent: the server would read a mode that belongs to
      // another engine, sent back, as a choice that will not run, and say so on
      // a save about something else.
      else if (action === 'master-launch-mode' && e.type === 'change') target.dataset.send = '1';
      // #2874 — opens the Advisor's own settings strip; a no-op where the
      // host page wires nothing (an older page, or a test's bare deps).
      else if (action === 'open-advisor-settings' && e.type === 'click' && deps.onOpenAdvisorSettings) deps.onOpenAdvisorSettings();
    }

    // #4364 — the "May set up projects and fleets" switch (Architect plan
    // A-690-AF part A). Never part of Save: it posts to its own route at once,
    // after a confirmation, and paints only what the server answers. Same shape
    // as the control bar's access flip (`flip()` further down): re-read,
    // confirm, post, re-read, paint the truth.
    let fleetProvisioningBusy = false;
    // A-690-W3-3: the version of the permissions list THIS PAGE'S TEXT is. The
    // hint and the confirmation below are fixed words, so the version the page
    // shows is the version of those words, never a number the server sends;
    // switching on is allowed only while the server's current list is this
    // same version, and the consent posted is this version. Raise it with
    // the words, together with lib/master-authority.js's version.
    const TC_FLEET_PERMISSIONS_LIST_VERSION = 2;

    const TC_FLEET_PROVISIONING_CONFIRM = 'Switch on "May set up projects and fleets"?\n\n'
      + 'Admin-PM may then create, import, archive and unregister projects (never delete files); '
      + 'change a project\'s engine, Medusa, Medusa wake, tags, default launch mode and launch-mode picker; '
      + 'plan the move of a project\'s folder (you run the move); create groups; change a group\'s name, '
      + 'description and shared folder; add or remove members; sync a group\'s shared folder; register shared '
      + 'documents; propose rules (you still activate them); open a new seat\'s first assignment; and add '
      + 'seats to a fleet that has a Fleet Coordinator, across this whole install, without asking you each time. '
      + 'Projects it creates start with folder trust. The added seats answer to that coordinator, not to '
      + 'Admin-PM, and start without permission questions (Bypass), as the coordinator\'s own do.\n\n'
      + 'Archiving a project, unregistering a project and removing a group member still happen only on your '
      + 'own word, given in your own window: never on a request that reaches Admin-PM from Discord or from another session. '
      + 'That is Admin-PM\'s instruction; the server checks the access level, the token and this switch, not whose word was given.\n\n'
      + 'This gives permission at the API only. A stricter Hard rule still binds Admin-PM: the shipped "Read-only" '
      + 'rule, which limits changes to the session lifecycle actions, can keep it from using this.\n\n'
      + 'You agree to version 2 of this list, which added the seats. Anything added later needs your agreement again.\n\n'
      + 'You can switch it off here at any time; lowering the access level also switches it off.';

    /**
     * Paint the switch from the server's answer: checked when the grant is on,
     * pressable when it is on (switching off always works) or may be switched
     * on, and the reason shown when it may not.
     * @param {{enabled: boolean, canEnable: boolean, cannotEnableReason: string|null}} state
     * @returns {void}
     */
    function paintFleetProvisioningSwitch(state) {
      const input = document.getElementById('masterFleetProvisioning');
      const why = document.getElementById('masterFleetProvisioningWhy');
      if (!input) return;
      input.checked = state.enabled === true;
      input.disabled = !(state.enabled === true || state.canEnable === true);
      if (why) {
        why.textContent = `Unavailable: ${state.cannotEnableReason || 'the server did not report whether it can be switched on.'}`;
        why.classList.toggle('hidden', !input.disabled);
      }
      const noToken = document.getElementById('masterFleetProvisioningNoToken');
      if (noToken) noToken.classList.toggle('hidden', !(state.enabled === true && state.tokenInForce === false));
      const outdated = document.getElementById('masterFleetProvisioningOutdated');
      if (outdated) {
        const stale = state.enabled === true && state.consentOutdated === true;
        if (stale) {
          outdated.textContent = `Switched on under version ${state.consentedPermissionsVersion || 1} of this list; `
            + `the current list is version ${state.currentPermissionsVersion || 1}. Actions added since are refused until you switch it off and on again.`;
        }
        outdated.classList.toggle('hidden', !stale);
      }
    }

    /**
     * Bind the switch once the body is rendered. Bound on the input itself
     * rather than through the body's delegated handler: a change on this one
     * control must reach its handler whatever the page's event plumbing does.
     * @returns {void}
     */
    function bindFleetProvisioningSwitch() {
      const input = document.getElementById('masterFleetProvisioning');
      if (!input) return;
      input.addEventListener('change', () => { flipFleetProvisioning(input.checked); });
    }

    /**
     * Switch the grant on or off through `POST /api/master/fleet-provisioning`.
     *
     * The control never shows a state the server has not confirmed: it is
     * re-read before and after, a refused change leaves it on the re-read
     * truth, and switching ON with no confirmation function is a refusal, not
     * a pass (the same fail-closed bound as the access flip). Switching off
     * asks nothing: off is always allowed and always safe.
     * @param {boolean} wanted - What the operator just asked for.
     * @returns {Promise<void>}
     */
    async function flipFleetProvisioning(wanted) {
      if (fleetProvisioningBusy) return;
      fleetProvisioningBusy = true;
      const input = document.getElementById('masterFleetProvisioning');
      if (input) input.disabled = true;
      const status = (text, ok) => tcSetRulesStatus(document, 'masterFleetProvisioningStatus', text, ok);
      let painted = null;
      try {
        const fresh = await api('/api/master/status');
        const current = fresh && fresh.settings && fresh.settings.fleetProvisioning;
        if (!current) {
          // Nothing was changed, so the switch shows the state from before the
          // press: the box was already moved by the operator's click, and a
          // box left where the click put it would claim a change the server
          // never saw (PRR-A, #4383 W1 a).
          if (input) input.checked = !wanted;
          status(api.lastError || 'Could not read whether Admin-PM may set up projects and fleets, so nothing was changed.', false);
          return;
        }
        painted = current;
        paintFleetProvisioningSwitch(current);
        if (current.enabled === wanted) return;
        if (wanted) {
          if (!current.canEnable) {
            status(`Not switched on: ${current.cannotEnableReason || 'the server refuses it right now.'}`, false);
            return;
          }
          // No confirmation available means no switch-on; see `flip()` for why
          // the obvious one-line spelling of this check fails open.
          const ask = deps.confirm || (typeof global.confirm === 'function' ? global.confirm : null);
          if (typeof ask !== 'function') {
            status('Not switched on: this page cannot show the confirmation that switching it on requires.', false);
            return;
          }
          if (!ask(TC_FLEET_PROVISIONING_CONFIRM)) return;
          // The consent is to the list THIS page's words are: version
          // TC_FLEET_PERMISSIONS_LIST_VERSION. A server whose current list is
          // another version has actions these words do not name (or names
          // actions it does not have), so switching on is refused until the
          // page and the server agree; switching off is never refused.
          // A server that reports no version is refused too: nothing is guessed.
          const serverVersion = Number.isInteger(current.currentPermissionsVersion) ? current.currentPermissionsVersion : null;
          if (serverVersion !== TC_FLEET_PERMISSIONS_LIST_VERSION) {
            if (input) input.checked = false;
            status(serverVersion === null
              ? `Not switched on: this page describes version ${TC_FLEET_PERMISSIONS_LIST_VERSION} of the permissions list, but the server did not report the version of its list. Update TangleClaw so the page and the server agree, then switch it on.`
              : `Not switched on: this page describes version ${TC_FLEET_PERMISSIONS_LIST_VERSION} of the permissions list, but the server's list is version ${serverVersion}. Reload this page and read the list again; if that does not help, update TangleClaw.`, false);
            return;
          }
        }
        // The operator's own proof travels with the request, as it does for the
        // access flip and the token replacement: this route is the operator's
        // alone, and the server refuses it without the proof.
        const answer = await api('/api/master/fleet-provisioning', {
          method: 'POST',
          headers: await tcOperatorProofHeaders(api),
          body: JSON.stringify(wanted ? { enabled: true, permissionsVersion: TC_FLEET_PERMISSIONS_LIST_VERSION } : { enabled: false })
        });
        if (!answer) {
          // A lost answer is not a refused change: the server may have saved
          // it. Read the state again before saying anything (PRR-A, #4383 W1 b);
          // when that read fails too, the state is unknown and the page says
          // so instead of painting either guess as the truth.
          const lost = api.lastError || 'The switch was not changed.';
          const again = await api('/api/master/status');
          const seen = again && again.settings && again.settings.fleetProvisioning;
          if (seen) {
            painted = seen;
            paintFleetProvisioningSwitch(seen);
            // A refusal reads back unchanged and its message stands alone; a
            // change the server saved while its answer was lost is named.
            status(seen.enabled === current.enabled ? lost : `${lost} The server now says the switch is ${seen.enabled ? 'on' : 'off'}.`, false);
          } else {
            if (input) input.checked = !wanted;
            status(`${lost} The state could not be read back either: whether the switch is on is unknown until you reopen the settings.`, false);
          }
          return;
        }
        const after = await api('/api/master/status');
        const next = after && after.settings && after.settings.fleetProvisioning;
        if (next) {
          painted = next;
          paintFleetProvisioningSwitch(next);
          const identityNote = answer.identityRefreshed === true
            ? ' Admin-PM\u2019s identity was regenerated; a running Admin-PM reads it at its next start.'
            : '';
          status((next.enabled ? 'Switched on.' : 'Switched off.') + identityNote, true);
        } else {
          status('The change was saved, but the state could not be read back \u2014 reopen to confirm it.', false);
        }
      } finally {
        fleetProvisioningBusy = false;
        if (painted) paintFleetProvisioningSwitch(painted);
        else if (input) input.disabled = false;
      }
    }

    /** Persist the settings form via PATCH /api/config { master }. */
    async function saveMasterSettings() {
      const checked = document.querySelector('input[name="masterAccessLevel"]:checked');
      const engineSel = document.getElementById('masterEngineSelect');
      const scopeSel = document.getElementById('masterScopeSelect');
      const autoStartEl = document.getElementById('masterAutoStart');
      const modeSel = document.getElementById('masterLaunchModeSelect');
      const modelSel = document.getElementById('masterModelSelect');
      const effortSel = document.getElementById('masterEffortSelect');
      const masterPatch = {
        accessLevel: checked ? checked.value : 'read-only',
        engine: engineSel && engineSel.value ? engineSel.value : null,
        // Sent only when it is a choice. The control marks itself once the
        // operator changes it. Left alone it is omitted, which after an engine
        // change is what tells the server no mode was chosen for the new
        // engine: the server then resets it and says so in `warnings`. Absent
        // select → there were no modes to list, so nothing is sent rather than
        // a guess.
        ...(modeSel && modeSel.value && modeSel.dataset.send === '1' ? { launchMode: modeSel.value } : {}),
        // #3441: same "sent only when it is a choice" reasoning as launch
        // mode above -- `model`/`effort` are each sent only once the
        // operator touches that specific select (`dataset.send`), so an
        // untouched picker after an engine change leaves the server's own
        // `masterModelEffortAfterPatch` reset-or-keep logic to decide.
        ...(modelSel && modelSel.dataset.send === '1' ? { model: modelSel.value || null } : {}),
        ...(effortSel && effortSel.dataset.send === '1' ? { effort: effortSel.value || null } : {}),
        scope: scopeSel && scopeSel.value ? { type: 'group', groupId: scopeSel.value } : 'all',
        autoStart: !!(autoStartEl && autoStartEl.checked)
      };
      // An untouched form must not overwrite a preference changed elsewhere.
      const skipDocs = document.getElementById('masterSkipRoutineDocs');
      if (skipDocs && !skipDocs.disabled && skipDocs.checked !== skipDocs.defaultChecked) {
        masterPatch.suppressNonActionableWakes = skipDocs.checked;
      }
      const data = await apiMutate('/api/config', 'PATCH', { master: masterPatch });
      if (data) {
        // `warnings` says what the save did to a setting the operator did not
        // touch (a launch mode reset by the engine change). The status line
        // hides itself after three seconds, so it only points at the notice;
        // the words stay under Launch mode until the control is drawn again.
        const warnings = Array.isArray(data.warnings) ? data.warnings : [];
        _setMasterRulesStatus(`Settings saved${warnings.length ? ', with a notice under Launch mode' : ''} — engine, launch mode and scope apply on the next Admin-PM start`, true);
        // Tell the surface the level may have moved (#755 chunk 3). The bar and
        // this modal are two controls for ONE setting, often visible at the same
        // moment on the same screen — the gear sits IN the bar. Without this the
        // operator saves `write` here and watches the toggle two inches away go
        // on saying READ, which reads as the save having failed.
        //
        // A callback rather than this component reaching for the bar: the modal
        // is mounted by both pages and must not know what else they render. It
        // is also why the bar re-fetches instead of being handed the level —
        // one source of truth for what is in force stays the server.
        //
        // Inside the success branch on purpose: a save that failed changed
        // nothing, and repainting there would make a failed save look like it
        // had done something.
        onSaved();
        await adoptSavedMasterSettings(warnings);
      } else {
        _setMasterRulesStatus(api.lastError || 'Save failed', false);
      }
    }

    /** Close the master settings modal. */
    function closeMasterSettings() {
      document.getElementById('masterSettingsModal').classList.remove('open');
    }

    /**
     * Transient status line in the master settings modal.
     * @param {string} text
     * @param {boolean} ok
     */
    function _setMasterRulesStatus(text, ok) {
      tcSetRulesStatus(document, 'masterRulesStatus', text, ok);
    }

    /**
     * Ensure the modal exists in the page and its listeners are bound.
     *
     * Idempotent: it injects the modal only when the page has none, and adopts
     * one that is already present rather than appending a second. Neither page
     * ships the markup any more — this function emits it — so the adoption path
     * exists for the repeat call, not for static HTML: the control bar mounts
     * on demand while page load has already mounted once, and a blind append
     * would leave two `#masterSettingsModal` elements with `getElementById`
     * rendering into the one the operator cannot see.
     *
     * @param {HTMLElement} [container] - Where to inject when absent; defaults
     *   to the document body.
     * @returns {HTMLElement|null} The modal element.
     */
    function mount(container) {
      let modal = document.getElementById('masterSettingsModal');
      if (!modal) {
        const host = container || document.body;
        const holder = document.createElement('div');
        holder.innerHTML = tcMasterSettingsMarkup();
        modal = holder.firstElementChild;
        host.appendChild(modal);
      }
      if (modal.dataset.tcMasterSettingsBound === '1') return modal;
      modal.dataset.tcMasterSettingsBound = '1';
      const closeBtn = document.getElementById('masterSettingsCloseBtn');
      const saveBtn = document.getElementById('masterSettingsSaveBtn');
      const body = document.getElementById('masterSettingsBody');
      if (closeBtn) closeBtn.addEventListener('click', closeMasterSettings);
      if (saveBtn) saveBtn.addEventListener('click', saveMasterSettings);
      modal.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeMasterSettings(); });
      if (body) {
        body.addEventListener('click', handleMasterSettingsEvent);
        body.addEventListener('change', handleMasterSettingsEvent);
      }
      return modal;
    }

    return {
      mount,
      open: openMasterSettings,
      close: closeMasterSettings,
      save: saveMasterSettings,
      renderBody: showMasterSettings,
      // The two reads that render a three-state answer (#948). Exposed so the
      // states can be driven through the component rather than by matching
      // source strings; the delegated click handler calls the same functions.
      loadRules: loadMasterRules,
      toggleRuleHistory: toggleMasterRuleHistory
    };
  }

  // Only the classifiers the render sites actually call are exported.
  // Two non-classifiers join them because a page script calls each: the record
  // builder `tcDegradedRead` (ui.js builds the Project Rules unknown from it)
  // and `tcRulesUnknownHtml`. `tcCauseText`, `tcGitFieldText` and `tcSentence`
  // are internal to the classifiers and reached by closure — exporting them
  // would enlarge the global surface that every page carries for no consumer.
  global.tcSessionLiveness = tcSessionLiveness;
  global.tcSessionWrapping = tcSessionWrapping;
  global.tcSessionWrapStale = tcSessionWrapStale;
  global.tcSessionWrapStep = tcSessionWrapStep;
  global.tcSessionWrapElapsed = tcSessionWrapElapsed;
  global.tcSessionRead = tcSessionRead;
  global.tcMasterRead = tcMasterRead;
  global.tcAdvisorRead = tcAdvisorRead;
  global.tcRulesUnknownHtml = tcRulesUnknownHtml;
  global.tcDegradedRead = tcDegradedRead;
  global.tcGitDirtyState = tcGitDirtyState;
  global.tcGitRead = tcGitRead;
  global.tcScanNotice = tcScanNotice;
  global.tcUnreadableNotice = tcUnreadableNotice;
  global.tcBuildEngineOptions = tcBuildEngineOptions;
  global.tcBuildModelOptions = tcBuildModelOptions;
  global.tcModelSourceText = tcModelSourceText;
  global.tcShowModelSource = tcShowModelSource;
  global.tcResolvePickerEngine = tcResolvePickerEngine;
  global.tcEnableLocalSelectionOverride = tcEnableLocalSelectionOverride;
  global.tcWireTerminalTouchScroll = tcWireTerminalTouchScroll;
  global.tcWireTerminalWheelPan = tcWireTerminalWheelPan;
  global.tcWireTerminalDragCopy = tcWireTerminalDragCopy;
  global.tcWireWindowsTerminalPaste = tcWireWindowsTerminalPaste;
  global.tcWireTerminalFrame = tcWireTerminalFrame;
  global.tcSuppressFrameLeaveAlert = tcSuppressFrameLeaveAlert;
  global.tcWireVisualViewport = tcWireVisualViewport;
  /*
   * ── The Master control bar (#768 chunk 2) ────────────────────────────────
   *
   * The session banner's control set, reused for the Master. Not a status row:
   * from inside a session there was no route to the Master's settings at all,
   * and the dashboard's own row carried a gear the drawer's did not.
   *
   * CONTINUITY IS THE POINT, and it is delivered in two layers that land at
   * different times:
   *
   *   Look — shared NOW. Every control here reuses the SESSION'S OWN classes
   *   (`banner-btn`, `medusa-control`, the engine pill), never new ones. A
   *   restyle of the session banner moves this bar with it, dim placeholders
   *   included. That is the whole "change it once" property, and it costs
   *   nothing beyond choosing not to invent class names.
   *
   *   Behaviour — shared WHEN each backend lands. Making one implementation
   *   serve both surfaces means parameterising each control by target and
   *   having the session banner adopt the shared version too. That is real
   *   work and it is wasted while the Master has no route to drive.
   *
   * THE TRAP THIS ENCODES. The dim placeholder is exactly where a fork sneaks
   * in, because a placeholder feels too small to be an architecture decision.
   * A hand-rolled Medusa that merely LOOKS like the session's is identical on
   * day one and drifted by the third restyle. The split above is safe ONLY
   * because the placeholder is inert — the moment a control goes live on the
   * Master it must be the extracted component, not a copy that happens to
   * share a stylesheet.
   */

  /**
   * Why each control cannot work yet, in the operator's words.
   *
   * ONE table, consulted by both surfaces, because the failure mode for
   * absent-with-a-reason is two surfaces giving different reasons for the same
   * absence — which reads as one of them being wrong. Rendered into `title` and
   * `aria-describedby` so the reason is reachable by pointer and by screen
   * reader, not just by hover.
   *
   * The rule these serve (#755, #741): a control with no backend is visibly
   * absent WITH ITS REASON, never present-and-inert. A disabled control that
   * carries its own reason is the honest form of that — the operator can see
   * the bar's final shape without being able to press something that would
   * silently do nothing.
   *
   * Empty (#3137): `upload` and `wrap` are GONE, for the same reason `access`,
   * `kill` and `medusa` left before them — `POST /api/master/attachments` and
   * `POST /api/master/wrap` now exist (`lib/routes/sessions.js`), so the
   * entries' own REMOVAL is what proves the pending treatment came off WITH
   * the backend rather than being left beside it.
   */
  const TC_MASTER_PENDING = {};

  /**
   * Short labels for the guard-degradation codes `/api/master/status` reports.
   *
   * ONE table, for the same reason the pending-control reasons are one table:
   * the bar and the gear both render this, and two surfaces naming the same
   * condition differently reads as one of them being wrong.
   *
   * It is also what gives `guardDegradedCode` a consumer. The field exists so
   * neither surface has to regex the reason sentence to tell "the guard is gone"
   * from "the level disagrees" — a machine-readable discriminator that nothing
   * reads is just a longer payload.
   *
   * @type {Object<string, string>}
   */
  const TC_MASTER_GUARD_DEGRADED = {
    'guard-missing': 'NOT ENFORCED',
    'guard-unwired': 'NOT ENFORCED',
    'guard-tampered': 'UNKNOWN',
    'level-unreadable': 'READ-ONLY',
    'level-mismatch': 'MISMATCH'
  };

  /**
   * A short, local date for a timestamp the operator has to act on.
   *
   * Full ISO in a one-line warning is noise; the day is the part that makes
   * "started before these instructions" concrete. Falls back to the raw value
   * rather than throwing, because a warning that cannot render is worse than one
   * that renders awkwardly.
   *
   * @param {string} iso - ISO timestamp.
   * @returns {string} e.g. `17 Jul`.
   */
  function _tcShortDate(iso) {
    try {
      return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    } catch (err) {
      return String(iso);
    }
  }

  /**
   * The access toggle's segments — the ONE place a segment and the level it
   * stands for are related.
   *
   * The markup, the click binding and the pressed-state paint all read this,
   * rather than the markup emitting a `data-access` attribute the other two
   * read back. An attribute round-trip looks like single-sourcing and is not:
   * it puts the relationship in the DOM, where a renderer that stops emitting
   * the attribute leaves a control that renders fine and does nothing.
   *
   * `suggest` is deliberately absent — #768 ratified a two-segment bar with the
   * gear as the complete control. `setAccess` renders it as a readout instead.
   *
   * @type {{suffix: string, level: string, label: string}[]}
   */
  const TC_MASTER_ACCESS_SEGMENTS = [
    { suffix: 'AccessRead', level: 'read-only', label: 'READ' },
    { suffix: 'AccessWrite', level: 'write', label: 'WRITE' }
  ];

  // ── Medusa switchboard control (MED-2K9P, shared since #996) ──
  //
  // One control, two hosts. The session banner mounted the original (singleton
  // ids, module-global project name); the Master control bar needs the SAME
  // control pointed at `/api/master/medusa`. The #768 rule for the bar is
  // reuse-don't-fork — a hand-rolled Medusa that merely looked like the
  // session's would be identical on day one and drifted by the third restyle —
  // so the control is parameterised by target: an API base, an id set, and
  // the word it uses for its host ("this session" / "the Master").
  //
  // What it deliberately does NOT own: the loop modal, the loops chip and the
  // loops panel. Those stay in `session.js` behind the `hooks` seam (the
  // session passes its chip renderer and modal closer), because fleet-command
  // loops from the Master are a design question (#961), not a mount.

  /**
   * Element ids for one Medusa control.
   *
   * The session banner keeps its historical unprefixed ids (`medusaControl`…)
   * so its static markup, stylesheet hooks and the loop controls that share
   * the root keep working untouched. Any prefixed host — the Master bar on the
   * dashboard AND in the session drawer, which share a page with the banner —
   * gets `${prefix}Medusa*`, so two controls can never claim one id. Loop ids
   * are real for a prefixed host too (#1083): `public/medusa-loops-ui.js`'s
   * `tcCreateMedusaLoops` mounts the same loop affordances on the Master bar,
   * driven by the same `${prefix}Medusa*` scheme so it can never collide with
   * the banner's.
   * @param {string} [prefix] - Host prefix; empty/omitted = the session banner.
   * @returns {{control: string, heads: string, badge: string, loop: string,
   *   loopsChip: string, peers: string, panel: string,
   *   loopsPanel: string, live: string}}
   */
  function tcMedusaIds(prefix) {
    if (!prefix) {
      return {
        control: 'medusaControl', heads: 'medusaHeads', badge: 'medusaBadge',
        loop: 'medusaLoop', loopsChip: 'medusaLoopsChip', peers: 'medusaPeers',
        panel: 'medusaPanel', loopsPanel: 'medusaLoopsPanel', live: 'medusaLive'
      };
    }
    return {
      control: `${prefix}Medusa`, heads: `${prefix}MedusaHeads`, badge: `${prefix}MedusaBadge`,
      loop: `${prefix}MedusaLoop`, loopsChip: `${prefix}MedusaLoopsChip`, peers: `${prefix}MedusaPeers`,
      panel: `${prefix}MedusaPanel`, loopsPanel: `${prefix}MedusaLoopsPanel`, live: `${prefix}MedusaLive`
    };
  }

  /**
   * Markup for a Medusa control without loop affordances — the two facing
   * heads flanking the emblem, the "!" error glyph, the unread badge, the
   * peers popover, the inbox panel and the aria-live region. Same classes the
   * session banner's static markup uses, so `shared-controls.css` styles both.
   * Hidden until a status answers, exactly as the banner's is.
   * @param {ReturnType<typeof tcMedusaIds>} ids - The host's id set.
   * @param {string} [loops] - `tcMedusaLoopsControlMarkup`'s output. It goes
   *   inside, as on the banner: the loops panel hangs from this control.
   * @returns {string} HTML.
   */
  function tcMedusaControlMarkup(ids, loops = '') {
    return `<span class="medusa-control is-off" id="${ids.control}" hidden>`
      + `<button class="medusa-heads" id="${ids.heads}" type="button" aria-pressed="false"`
      + ` aria-label="Medusa session comms: off. Click to enable.">`
      + '<span class="medusa-mark" aria-hidden="true">'
      + '<img class="medusa-head medusa-head--in" src="/medusa-head-left.webp" alt="" width="24" height="29">'
      + '<img class="medusa-emblem" src="/medusa-wordmark.webp" alt="" width="50" height="23">'
      + '<img class="medusa-head medusa-head--out" src="/medusa-head-right.webp" alt="" width="24" height="29">'
      + '</span><span class="medusa-warn" aria-hidden="true">!</span></button>'
      + `<button class="medusa-badge" id="${ids.badge}" type="button" hidden aria-label="Open Medusa inbox">0</button>`
      + loops
      + `<span class="medusa-peers group-popover" id="${ids.peers}" role="tooltip" hidden></span>`
      + `<div class="medusa-panel group-popover" id="${ids.panel}" role="dialog" aria-label="Medusa inbox" hidden></div>`
      + `<span class="sr-only" id="${ids.live}" aria-live="polite"></span>`
      + '</span>';
  }

  /**
   * Escape HTML special characters — the fallback when a host passes no `esc`.
   * Inbound switchboard text is untrusted cross-session data and every byte of
   * it goes through this before it reaches `innerHTML`.
   * @param {*} str - Value to escape.
   * @returns {string}
   */
  function tcEscapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * Fetch a session's or the Master's Medusa exchanges, optionally scoped by
   * `role` (#2137's `V5560-W1-A` server car: `GET <apiBase>/exchanges` gains
   * `?role=sender|recipient|all`, so a session can finally discover exchanges
   * addressed TO it, not only ones it sent). This is the thin client-side call
   * that query param needs — kept generic and separate from any one banner's
   * click handler so every surface that needs a recipient-scoped exchange list
   * calls through the same place.
   *
   * No caller in THIS change depends on the server honoring `role` yet — the
   * server half ships from a different, file-disjoint car under the same
   * issue — so this is provided for that car's consumers (and tested against
   * the request it sends) rather than exercised end-to-end here.
   *
   * @param {(url: string, opts?: object) => Promise<object|null>} api - The
   *   page's `api()` (resolves to `null` on failure, never rejects).
   * @param {string} apiBase - `/api/sessions/<project>/medusa` or `/api/master/medusa`.
   * @param {{role?: ('sender'|'recipient'|'all')}} [opts]
   * @returns {Promise<object|null>} The exchanges payload, or `null` on failure.
   */
  function tcFetchMedusaExchanges(api, apiBase, opts) {
    const role = opts && opts.role;
    const qs = role ? `?role=${encodeURIComponent(role)}` : '';
    return api(`${apiBase}/exchanges${qs}`);
  }

  /** @type {RegExp} An `@token` tag, skipping an email-like `foo@bar` (the `@`
   * preceded by a local-part character). The captured group before the `@`
   * (start-of-string or the real preceding character) is consumed but never
   * read — only `match[2]` (the token) matters to the caller. */
  const MEDUSA_NICKNAME_TAG_RE = /(^|[^A-Za-z0-9._+-])@([A-Za-z0-9_-]+)/g;

  /** @type {RegExp} This fleet's own workspace-id convention
   * (`tc-lane-<role>-<8 hex>`, `lib/medusa-registry.js#_mintId`): strips the
   * prefix and the random suffix, leaving the short role alias a roster
   * entry's `id` carries implicitly (`arc`, `pm`, `b`, `d`, `int`, `obsr`,
   * `prr-a`, `prr-b`, …) — not a hardcoded table, so it tracks whatever the
   * live roster actually names without this file knowing the fleet's roster. */
  const MEDUSA_WORKSPACE_ALIAS_RE = /^tc-lane-(.+)-[0-9a-f]{8}$/i;

  /** @type {Set<string>} Role-directed names, including the Admin-PM display
   * name and the older aliases (#2127, #4016). All require a verified role. */
  const ORCHESTRATOR_NICKNAME_TOKENS = new Set(['orchestrator', 'admin-pm', 'master', 'project-master']);

  /**
   * Whether a roster entry IS the Master/Orchestrator session (#2127,
   * Ruling A505-R3.10). Authoritative only: `lib/medusa.js#getRoster` stamps
   * `isMaster: true, role: 'orchestrator'` on the one entry whose `id` is the
   * server-verified `'master'`-keyed listener's workspace id. Never guesses
   * from `w.name` (`'Project Master'`/`'orchestrator'`) or an `id` prefix
   * (`'project-master-'`/`'orchestrator-'`) — either heuristic let a lone
   * ORDINARY project that merely happens to share that name or id shape
   * spoof the role when the real Master/Orchestrator was absent from the
   * roster (I-Gate Round 3, #5799693931 C1).
   * @param {object} w - One roster entry.
   * @returns {boolean}
   */
  function _isMasterOrOrchestratorEntry(w) {
    if (!w || !w.id) return false;
    return w.isMaster === true || w.role === 'orchestrator';
  }

  /**
   * Plain name/alias matches for an already-lowercased token, skipping any
   * `id` already in `seen` (and adding every hit to it).
   * @param {object[]} roster - `/roster`'s `workspaces` array.
   * @param {string} lower - The lowercased token text.
   * @param {Set<string>} seen - Ids already matched; mutated with new hits.
   * @returns {{workspaceId: string, name: string}[]}
   */
  function _matchByNameOrAlias(roster, lower, seen) {
    const out = [];
    for (const w of roster) {
      if (!w || !w.id || seen.has(w.id)) continue;
      let hit = w.name && String(w.name).toLowerCase() === lower;
      if (!hit) {
        const alias = MEDUSA_WORKSPACE_ALIAS_RE.exec(String(w.id));
        hit = !!(alias && alias[1].toLowerCase() === lower);
      }
      if (hit) { seen.add(w.id); out.push({ workspaceId: w.id, name: w.name || w.id }); }
    }
    return out;
  }

  /**
   * Resolve one `@token` against the roster: by `workspaceId`, `name`, or
   * short alias (case-insensitive). An exact, full `workspaceId` match is
   * authoritative and always unique (ids are unique by construction) even
   * when some OTHER roster entry also happens to share this token as a name
   * or alias — only name/alias matches can collide (#1576 I-Gate Round 2
   * C2: an offline stale workspace and its live replacement can easily
   * share both).
   *
   * `@admin-pm`, `@orchestrator` (canonical) and `@master`/`@project-master` (deprecated
   * compatibility aliases, #2127 Ruling A505-R3.6/R3.7) resolve ONLY through
   * the authoritative role check (`_isMasterOrOrchestratorEntry`) once the
   * real Master/Orchestrator is confirmed present — plain name/alias matches
   * are unioned in alongside it so a same-named ordinary project still forces
   * ambiguity rather than being silently preferred or silently ignored. When
   * NO roster entry carries the authoritative role, these tokens
   * resolve to nothing at all — including a lone ordinary project whose
   * display name or id happens to look like the real thing (`'Project
   * Master'`/`'project-master-…'`, or literally `'orchestrator'`/`'master'`)
   * — rather than falling back to that name match (Ruling A505-R3.10,
   * I-Gate Round 3 #5799693931 C1: the real Orchestrator being offline must
   * never make an impostor the sole, unambiguous recipient of a
   * role-directed message). An exact workspace-id match is still the one
   * thing that short-circuits all of this, same as before.
   * @param {string} token - The tag text, without its `@`.
   * @param {object[]} roster - `/roster`'s `workspaces` array.
   * @returns {{workspaceId: string, name: string}[]} Every matching entry —
   *   empty (unresolved), one (resolved), or more than one (ambiguous).
   */
  function _resolveMedusaNicknameTag(token, roster) {
    const lower = token.toLowerCase();
    for (const w of roster) {
      if (w && w.id && String(w.id).toLowerCase() === lower) {
        return [{ workspaceId: w.id, name: w.name || w.id }];
      }
    }
    const seen = new Set();
    if (ORCHESTRATOR_NICKNAME_TOKENS.has(lower)) {
      const masterHits = roster.filter((w) => w && w.id && _isMasterOrOrchestratorEntry(w));
      if (masterHits.length === 0) return [];
      const matches = [];
      for (const w of masterHits) { seen.add(w.id); matches.push({ workspaceId: w.id, name: w.name || w.id }); }
      matches.push(..._matchByNameOrAlias(roster, lower, seen));
      return matches;
    }
    return _matchByNameOrAlias(roster, lower, seen);
  }

  /**
   * Parse `@<nickname>` tags out of a message and resolve each against the
   * live roster — the pure half of #1576's Team Chat `@nickname` routing.
   * Never calls the network; `sendTaggedMessage` (on `tcCreateMedusaControl`)
   * is the impure half that fetches the roster and dispatches the sends this
   * result implies.
   *
   * A duplicate tag, or two distinct tags resolving to the same workspace, is
   * folded into one recipient — never sent to twice. A tag matching more than
   * one roster entry by name/alias (#1576 I-Gate Round 2 C2) is never
   * guessed at — it is reported in `ambiguous` instead of `recipients`.
   *
   * @param {string} input - The operator's typed text.
   * @param {object[]} roster - `/roster`'s `workspaces` array.
   * @returns {{recipients: {tag: string, workspaceId: string, name: string}[],
   *   unresolved: string[], ambiguous: {tag: string, candidates: string[]}[],
   *   body: string}}
   */
  function tcParseMedusaNicknameTags(input, roster) {
    const text = typeof input === 'string' ? input : '';
    const list = Array.isArray(roster) ? roster : [];
    const seenTags = new Set();
    const seenWorkspaces = new Set();
    const recipients = [];
    const unresolved = [];
    const ambiguous = [];
    let match;
    MEDUSA_NICKNAME_TAG_RE.lastIndex = 0;
    while ((match = MEDUSA_NICKNAME_TAG_RE.exec(text)) !== null) {
      const token = match[2];
      const key = token.toLowerCase();
      if (seenTags.has(key)) continue;
      seenTags.add(key);
      const matches = _resolveMedusaNicknameTag(token, list);
      if (matches.length === 0) { unresolved.push(token); continue; }
      if (matches.length > 1) { ambiguous.push({ tag: token, candidates: matches.map((m) => m.workspaceId) }); continue; }
      const found = matches[0];
      if (seenWorkspaces.has(found.workspaceId)) continue;
      seenWorkspaces.add(found.workspaceId);
      recipients.push({ tag: token, workspaceId: found.workspaceId, name: found.name });
    }
    return { recipients, unresolved, ambiguous, body: text.trim() };
  }

  /**
   * Create a Medusa switchboard control bound to one participant.
   *
   * Rides its host's existing poll — `poll()` is called by the session's status
   * tick and by the Master bar's status load — and starts no timer of its own
   * (this project's no-UI-timers rule, #98/#268).
   *
   * @param {object} deps
   * @param {string} deps.apiBase - The participant's switchboard API base, e.g.
   *   `/api/sessions/<project>/medusa` or `/api/master/medusa`.
   * @param {(url: string, opts?: object) => Promise<object|null>} deps.api - The
   *   page's `api()` (null on failure).
   * @param {(url: string, method: string, body?: object) => Promise<object|null>}
   *   [deps.apiMutate] - The page's `apiMutate()` (#1576's `sendTaggedMessage`
   *   only; every other mutation here still goes through `deps.api` directly).
   * @param {object} [deps.doc] - Document (tests).
   * @param {ReturnType<typeof tcMedusaIds>} [deps.ids] - Id set; defaults to the
   *   session banner's.
   * @param {(s: *) => string} [deps.esc] - HTML escaper; defaults to `tcEscapeHtml`.
   * @param {string} [deps.subject] - How the help text names the host:
   *   `'this session'` (default) or `'the Master'`.
   * @param {(msg: string) => boolean} [deps.confirm] - The toggle-off guard's
   *   confirm (INTV-V5540-01), injectable for tests; defaults to `global.confirm`.
   * @param {object} [deps.state] - The state object to drive. The session passes
   *   `sessionState.medusa` so its loop code keeps reading the object it always
   *   read; omitted → a private one.
   * @param {object} [deps.hooks]
   * @param {(m: object) => void} [deps.hooks.onRender] - After each render, with
   *   the state (the session paints its loop button + loops chip here).
   * @param {() => void} [deps.hooks.onOpenInbox] - Before the inbox opens (the
   *   session closes its loop modal).
   * @returns {{state: object, mount: () => boolean, render: () => void,
   *   poll: () => Promise<void>, applyStatus: (data: object|null) => void,
   *   toggle: () => Promise<void>, openInbox: () => Promise<void>,
   *   closeInbox: () => void, showPeers: () => Promise<void>, hidePeers: () => void,
   *   flowInbound: (n: number) => void, flowOutbound: (label: string, status: string) => void,
   *   stateLabel: (m: object) => string, helpText: (m: object) => string,
   *   renderMessages: (messages: object[]) => string}}
   */
  function tcCreateMedusaControl(deps) {
    const doc = deps.doc || global.document;
    const ids = deps.ids || tcMedusaIds('');
    const subject = deps.subject || 'this session';
    const esc = deps.esc || tcEscapeHtml;
    const hooks = deps.hooks || {};
    const m = deps.state || {};
    // Fill rather than replace: the session's state object already carries
    // these keys and its loop code holds a reference to it.
    if (m.state === undefined) m.state = 'off';
    if (m.unread === undefined) m.unread = 0;
    if (m.prevUnread === undefined) m.prevUnread = 0;
    if (m.workspaceId === undefined) m.workspaceId = null;
    if (m.lastError === undefined) m.lastError = null;
    if (m.lastErrorCode === undefined) m.lastErrorCode = null;
    if (m.bridge === undefined) m.bridge = null;
    // The install's Bridge version + update-status reading (#1009), carried
    // on every status payload (`lib/medusa.js#getStatus`'s own cached read —
    // never this control's own fetch).
    if (m.bridgeVersion === undefined) m.bridgeVersion = null;
    if (m.bridgeUpdaterStatus === undefined) m.bridgeUpdaterStatus = null;
    if (m.shown === undefined) m.shown = false;
    if (m.loops === undefined) m.loops = [];
    if (m.loopsError === undefined) m.loopsError = null;
    if (m.outbound === undefined) m.outbound = { allowed: true, reason: null };
    let bound = false;
    // #1576 I-Gate Round 2 C2b: which recipients the CURRENT compose attempt
    // has already delivered to, keyed by the exact text that attempt sent —
    // so retrying after a partial multi-recipient failure (keeping the text,
    // clicking Send again) re-sends only to the ones that failed, never
    // duplicating a delivery that already succeeded. Reset whenever the text
    // changes (a new attempt) or once every recipient has succeeded.
    let _taggedAttemptText = null;
    let _taggedAttemptDelivered = new Set();
    // #1576 I-Gate Round 3 C2: `_taggedAttemptDelivered` is populated only
    // AFTER `apiMutate` resolves, so a second `sendTaggedMessage` call (a
    // quick double-click, or Enter followed by a click) arriving while the
    // first is still awaiting the roster or a POST sees an empty/stale
    // `_taggedAttemptDelivered` and starts its OWN POST to the same
    // recipient — a real double delivery, reproduced in the finding by
    // holding one `apiMutate` response open and calling twice. Single-flight
    // this per control instance: a call arriving while one is already in
    // progress is refused outright rather than queued or coalesced, since
    // nothing here can show the operator two different pending outcomes at
    // once.
    let _taggedSendInFlight = false;

    const el = (key) => (ids[key] ? doc.getElementById(ids[key]) : null);

    /**
     * Whether the participant's level lets it SEND (#996). A project session
     * always may; a `read-only` Master may not, and the status payload says so.
     * @param {object} st - State.
     * @returns {boolean}
     */
    function sendBlocked(st) {
      return !!(st.outbound && st.outbound.allowed === false);
    }

    /**
     * Why #1576's `@nickname` compose row must not be offered right now, or
     * `null` when it may be. Narrower reasoning than `canLaunch` would need
     * (no loop-protocol concerns here), but still real: `lib/medusa.js#
     * sendMessage` throws `NOT_LISTENING` (409) for an off listener — the
     * same truthful-sender requirement the loop launch button already
     * enforces — so an off participant gets the SAME honest refusal `/send`
     * itself would give, before ever reaching the network.
     * @param {object} st - State.
     * @returns {string|null}
     */
    function _nicknameSendRefusalReason(st) {
      if (st.state === 'off') return 'Enable Medusa for this participant before sending.';
      if (sendBlocked(st)) return (st.outbound && st.outbound.reason) || 'Sending is disabled at this access level.';
      return null;
    }

    /**
     * @type {Record<string, string>} What each listener failure means for the
     * operator, keyed by the server's `lastErrorCode`.
     *
     * The raw `lastError` sentence says what this end observed; these say what it
     * implies and what to do. #1130 was filed because the two were the same thing
     * — an absent Bridge and a broken listener produced indistinguishable prose,
     * and a published mapping from that prose to a bridge condition turned out not
     * to hold across installs. Keyed on the code precisely so it cannot drift with
     * the wording again.
     */
    const LISTENER_CODE_HELP = Object.assign(Object.create(null), {
      CONNECT_FAILED: 'Nothing accepted the connection. The Bridge is probably not running, or is on a different port.',
      SOCKET_OPEN_FAILED: 'The configured Bridge URL was rejected before a connection was attempted — check MEDUSA_BRIDGE_WS_URL.',
      CLOSED_UNEXPECTEDLY: 'The connection was accepted and then dropped. Something is on the port; whether it is the Bridge is worth checking.',
      HANDSHAKE_TIMEOUT: 'The Bridge accepted the connection but never completed registration — it may be starting up, or something other than the Bridge owns that port.',
      BRIDGE_ERROR: 'The Bridge answered with an error. Its own logs will say why.',
      BAD_FRAME: 'The Bridge sent something this version could not read — a version mismatch is likely.',
      HEARTBEAT_TIMEOUT: 'The connection stayed open but the Bridge stopped answering heartbeats — something between here and the Bridge may be silently dropping frames.',
      WS_URL_REFUSED: 'An explicit MEDUSA_BRIDGE_WS_URL was refused, so no listener was started — check the server log for the rejected value and why.'
    });

    /**
     * The extra sentence a failure earns, if any: the preflight's verdict when one
     * was taken, else the meaning of the listener's own classified failure.
     *
     * Preferring the preflight is deliberate — it probed BOTH transports and can
     * say "there is no Bridge here", which a listener that only ever tried the
     * WebSocket cannot establish about the Bridge as a whole.
     *
     * @param {{lastErrorCode: (string|null), bridge: (object|null)}} st - State.
     * @returns {string} A leading-space sentence, or ''.
     */
    function diagnosis(st) {
      if (st.bridge && st.bridge.healthy === false) {
        return ` ${st.bridge.detail}.${st.bridge.hint ? ` ${st.bridge.hint}` : ''}`;
      }
      const help = st.lastErrorCode && LISTENER_CODE_HELP[st.lastErrorCode];
      return help ? ` ${help}` : '';
    }

    /**
     * How the unread count splits for display (#3578). The server's additive
     * buckets (`unreadCurrent`, `unreadCarried`, `unreadSystemNotices`) are
     * used ONLY when all three are finite non-negative integers summing to
     * the raw `unread`; anything else — an older server, a partial payload,
     * a sum that does not add up — falls back to the legacy single count, so
     * the badge never shows a split the server did not actually assert.
     * @param {{unread: number, unreadCurrent?: number, unreadCarried?: number, unreadSystemNotices?: number}} st - State.
     * @returns {{current: number, carried: number, notices: number, extra: number, split: boolean}}
     */
    function unreadView(st) {
      const unread = Number.isInteger(st.unread) && st.unread >= 0 ? st.unread : 0;
      const parts = [st.unreadCurrent, st.unreadCarried, st.unreadSystemNotices];
      const coherent = parts.every((n) => Number.isInteger(n) && n >= 0) && parts[0] + parts[1] + parts[2] === unread;
      if (!coherent) return { current: unread, carried: 0, notices: 0, extra: 0, split: false };
      return { current: parts[0], carried: parts[1], notices: parts[2], extra: parts[1] + parts[2], split: true };
    }
    /**
     * The unread clause for labels: `3 unread`, or `1 unread, +2 carried/notices (1 carried over, 1 notice)`.
     * @param {{current: number, carried: number, notices: number, extra: number}} view - From `unreadView`.
     * @returns {string}
     */
    function unreadClause(view) {
      if (view.extra === 0) return `${view.current} unread`;
      const detail = [
        view.carried > 0 ? `${view.carried} carried over from a previous session` : null,
        view.notices > 0 ? `${view.notices} control notice${view.notices === 1 ? '' : 's'}` : null
      ].filter(Boolean).join(', ');
      return `${view.current} unread, +${view.extra} carried/notices (${detail})`;
    }
    /**
     * Human-readable status text for the control's accessible label + tooltip.
     * This is the never-color-only source of truth for the listener state.
     * @param {{state: string, unread: number, lastError: (string|null)}} st - State.
     * @returns {string}
     */
    function stateLabel(st) {
      const unread = st.unread > 0 ? `, ${unreadClause(unreadView(st))}` : '';
      const blocked = sendBlocked(st) ? ', receive-only at this access level' : '';
      switch (st.state) {
        case 'listening': return `Medusa session comms: on, listening${unread}${blocked}. Click to disable.`;
        case 'connecting': return `Medusa session comms: connecting${unread}${blocked}.${diagnosis(st)} Click to disable.`;
        // The listener auto-reconnects with backoff while enabled, so "retry" is
        // automatic; a click here DISABLES it (toggle → off). Label the real action.
        case 'error': return `Medusa session comms: error — ${st.lastError || 'cannot reach the bridge'}${unread}.${diagnosis(st)} Click to disable.`;
        default: return `Medusa session comms: off${unread}. Click to enable.`;
      }
    }

    /**
     * Richer hover-tooltip help (the `title`), distinct from the concise
     * aria-label: explains what Medusa *is* and what this host is *doing* in the
     * current state — and, when its level blocks sending, says so with the
     * server's reason rather than letting the operator find out on a 403.
     * @param {{state: string, unread: number, lastError: (string|null)}} st - State.
     * @returns {string}
     */
    function helpText(st) {
      const doing = {
        listening: 'On — listening for messages from your other TangleClaw sessions'
          + (st.unread > 0 ? ` (${unreadClause(unreadView(st))} — click the badge to read)` : ''),
        connecting: `Connecting to the message bridge…${diagnosis(st)}`,
        error: `Enabled but can't reach the bridge — ${st.lastError || 'auto-retrying'}${diagnosis(st)}`
      }[st.state] || `Off — ${subject} can't send or receive session messages`;
      const action = st.state === 'off' ? `connect ${subject}` : 'disconnect';
      const blocked = sendBlocked(st) && st.state !== 'off'
        ? ` Sending is disabled: ${st.outbound.reason || 'the access level does not allow it'}`
        : '';
      return 'Medusa: session-to-session comms (the switchboard) — message your other '
        + `TangleClaw sessions from the banner. ${doing}. Click the heads to ${action}.${blocked}${bridgeVersionClause(st)}`;
    }

    /**
     * The Bridge's own version + update-status clause appended to the hover
     * tooltip (#1009), from `lib/medusa.js#getStatus`'s cached reading.
     * `updaterStatus` is rendered verbatim — its vocabulary is the Bridge's
     * own (an external process this repo does not own the source of), not
     * reinterpreted into a local "up to date"/"update available" ladder this
     * install cannot verify holds.
     * @param {{bridgeVersion: (string|null), bridgeUpdaterStatus: (string|null)}} st - State.
     * @returns {string}
     */
    function bridgeVersionClause(st) {
      if (!st.bridgeVersion) return '';
      const updater = st.bridgeUpdaterStatus ? ` (${st.bridgeUpdaterStatus})` : '';
      return ` Medusa Bridge v${st.bridgeVersion}${updater}.`;
    }

    /**
     * Sync the control to the state: status class, unread badge, error glyph
     * and accessible label; reveal on first render. When unread rose since the
     * last render (a fresh inbound), fire the inbound-head flow + an aria-live
     * announcement — the non-color/-motion cue.
     * @returns {void}
     */
    function render() {
      const control = el('control');
      if (!control) return;
      // The durable opt-in gates the SURFACE, not just the autostart (#820).
      // Without this the control appeared on every session page regardless of
      // the project's setting, rendering `is-off` — and one click on it started
      // the listener. A feature the operator has not turned on must not be one
      // idle click away from running.
      //
      // Strictly `=== false`, never falsy: an absent `enabled` means the gate
      // was not computed (an older payload, a toggle response), and hiding a
      // control because a field is missing is its own dishonesty.
      if (m.enabled === false) {
        control.hidden = true;
        return;
      }
      if (control.hidden) control.hidden = false;

      // First render seeds prevUnread from the current count so a listener that
      // was already running (or auto-started) with a pre-existing backlog does
      // NOT flash the inbound head + announce "new message" for messages that
      // predate this page view. Only unread that rises *after* the first paint
      // is a fresh arrival.
      if (!m.shown) {
        m.shown = true;
        m.prevUnread = m.unread;
      }

      const STATE_CLASSES = ['is-off', 'is-connecting', 'is-listening', 'is-error'];
      STATE_CLASSES.forEach((c) => control.classList.remove(c));
      control.classList.add(STATE_CLASSES.includes(`is-${m.state}`) ? `is-${m.state}` : 'is-off');

      const heads = el('heads');
      if (heads) {
        const label = stateLabel(m);
        heads.setAttribute('aria-pressed', m.state !== 'off' ? 'true' : 'false');
        heads.setAttribute('aria-label', label);
        heads.title = helpText(m);
        // Machine-readable mirror of `bridgeVersionClause()` (#1009) — set to
        // '' rather than removed, since `setAttribute` is all the shared
        // mini-DOM test stub implements.
        heads.setAttribute('data-medusa-bridge-version', m.bridgeVersion || '');
        heads.setAttribute('data-medusa-bridge-updater-status', m.bridgeUpdaterStatus || '');
      }

      const badge = el('badge');
      if (badge) {
        if (m.unread > 0) {
          // #3578: count the mail addressed to THIS session, and say what
          // else is waiting (carried-over predecessor mail, control notices)
          // visibly and in the accessible label — from the server's
          // additive buckets when they are coherent, else the legacy count.
          const view = unreadView(m);
          badge.textContent = view.extra > 0 ? `${view.current} +${view.extra}` : String(view.current);
          badge.hidden = false;
          badge.setAttribute('aria-label', `Open Medusa inbox (${unreadClause(view)})`);
          badge.title = view.extra > 0 ? `${unreadClause(view)} — carried-over and notice mail stays listed until handled` : '';
        } else if (!_nicknameSendRefusalReason(m)) {
          // #1576 I-Gate Round 2 C1: the badge is the ONLY control bound to
          // `openInbox`, and the @nickname composer lives inside that panel
          // — hiding the badge at zero unread made the composer unreachable
          // for a participant with no mail waiting. Stays visible, relabeled,
          // whenever this participant could truthfully use it; still hidden
          // when it could not (off listener, blocked access level — the same
          // gate the compose row itself is hidden under).
          badge.textContent = '@';
          badge.hidden = false;
          badge.setAttribute('aria-label', 'Open Medusa inbox to send a tagged message');
        } else {
          badge.hidden = true;
        }
      }

      if (typeof hooks.onRender === 'function') hooks.onRender(m);

      if (m.unread > m.prevUnread) flowInbound(m.unread - m.prevUnread);
      m.prevUnread = m.unread;
    }

    /**
     * Fire the transient inbound-head flow animation and announce arrival on
     * the aria-live region (the animation self-suppresses under reduced-motion).
     * @param {number} n - Count of new messages this poll.
     * @returns {void}
     */
    function flowInbound(n) {
      const control = el('control');
      if (control) {
        control.classList.remove('flow-in');
        void control.offsetWidth; // reflow so re-adding restarts the animation
        control.classList.add('flow-in');
      }
      const live = el('live');
      if (live) live.textContent = n === 1 ? 'New Medusa message received' : `${n} new Medusa messages received`;
    }

    /**
     * Fire the transient outbound-head flow on a successful send and announce
     * it, mirroring `flowInbound`.
     * @param {string} label - Human label for the target (name or id).
     * @param {string} status - The honest send status ('received' | 'queued'),
     *   or 'invited' for a loop open (the Bridge delivers the invite itself and
     *   does not report live-vs-queued, so the announcement claims neither).
     * @returns {void}
     */
    function flowOutbound(label, status) {
      const control = el('control');
      if (control) {
        control.classList.remove('flow-out');
        void control.offsetWidth; // reflow so re-adding restarts the animation
        control.classList.add('flow-out');
      }
      const live = el('live');
      if (live) {
        live.textContent = status === 'queued'
          ? `Message queued for ${label} (offline)`
          : status === 'invited'
            ? `Loop invite sent to ${label}`
            : `Message delivered to ${label}`;
      }
    }

    /**
     * Fold a status payload (`GET <apiBase>/status`, a toggle response, or the
     * `medusa` field of `/api/master/status`) into the state and re-render.
     * Loop fields are taken only when present — a toggle response carries none
     * and must not blank the loops the last poll painted.
     * @param {object|null} data - Status payload, or null on a failed fetch.
     * @returns {void}
     */
    function applyStatus(data) {
      if (!data) return;
      m.state = data.state;
      m.unread = data.unread || 0;
      // #3578: the additive unread buckets, re-read from every payload so a
      // split can never outlive the count it explains (`unreadView` then
      // checks they still sum to `unread` before the badge shows a split).
      for (const key of ['unreadCurrent', 'unreadCarried', 'unreadSystemNotices']) {
        if (Number.isInteger(data[key])) m[key] = data[key]; else delete m[key];
      }
      m.workspaceId = data.workspaceId || null;
      m.lastError = data.lastError || null;
      // NOT `api.lastErrorCode`, which lives on the api() function object in this
      // same file and carries the last HTTP call's server error code. This one is
      // the LISTENER's classification of why it is not listening. Two different
      // failures, one name, one file — read the receiver, not the property.
      m.lastErrorCode = data.lastErrorCode || null;
      // Always present (#1009): `lib/medusa.js#getStatus` carries a cached
      // read on every status payload, toggle or plain poll alike — unlike
      // `bridge` below, which only rides a toggle-ON response.
      m.bridgeVersion = data.bridgeVersion || null;
      m.bridgeUpdaterStatus = data.bridgeUpdaterStatus || null;
      // Present only on a toggle-ON response, where a preflight actually ran.
      // Taken when present for the same reason `loops` and `enabled` are: a status
      // poll carries none, and blanking it would erase the diagnosis the operator
      // was just given.
      if ('bridge' in data) m.bridge = data.bridge || null;
      // ...but a verdict is evidence with a shelf life. Once the listener is
      // LISTENING the Bridge is demonstrably there, so a "no Bridge, install it"
      // verdict from minutes ago is now disproven — and `diagnosis()` prefers the
      // verdict over the live code, so keeping it would resurface a stale
      // instruction indefinitely. Cleared on proof of the opposite.
      if (m.state === 'listening') m.bridge = null;
      if ('loops' in data) m.loops = data.loops || [];
      if ('loopsError' in data) m.loopsError = data.loopsError || null;
      if ('outbound' in data) m.outbound = data.outbound || { allowed: true, reason: null };
      // Taken only when present, like the loop fields: a toggle response carries
      // no `enabled`, and blanking it there would hide the control the operator
      // just switched on.
      if ('enabled' in data) m.enabled = data.enabled === true;
      // The body cap a compose box counts against (#1514). Taken only when
      // present: a toggle response carries none, and the limit did not change.
      if ('messageLimitBytes' in data) m.messageLimitBytes = data.messageLimitBytes;
      render();
    }

    /**
     * Poll the listener status on the host's cadence (no timer here).
     * @returns {Promise<void>}
     */
    async function poll() {
      applyStatus(await deps.api(`${deps.apiBase}/status`));
    }

    /**
     * Toggle the listener (the heads click). Reflects the returned status at
     * once; the next poll reconciles.
     *
     * Guards the OFF direction (INTV-V5540-01): a single click on `heads` is
     * also the hover target for `showPeers`, so a slightly-mistimed click is
     * an easy accident, and turning the listener off while mail is unread
     * silently deafens the session. Confirmed only on that direction — an
     * accidental click turning it ON costs nothing a second click can't undo.
     *
     * NO CONFIRMATION AVAILABLE MEANS NO SILENT TOGGLE-OFF, the same rule
     * `tcCreateMasterControlBar`'s write-access guard states explicitly: the
     * obvious-looking `typeof ask === 'function' && !ask(...)` fails OPEN
     * or `confirm` is missing (the condition is simply false), proceeding with
     * exactly the silent toggle-off this guard exists to stop.
     * @returns {Promise<void>}
     */
    async function toggle() {
      if (m.state !== 'off' && (Number(m.unread) || 0) > 0) {
        const ask = deps.confirm || global.confirm;
        const n = Number(m.unread) || 0;
        if (typeof ask !== 'function'
          || !ask(`Turn off Medusa while ${n} message${n === 1 ? '' : 's'} are unread? `
            + `${subject} will stop receiving until re-enabled.`)) {
          return;
        }
      }
      applyStatus(await deps.api(`${deps.apiBase}/toggle`, { method: 'POST' }));
    }

    /**
     * Build the read-panel markup from the inbox (newest first). All message
     * content is escaped — inbound text is untrusted cross-session data.
     * @param {Array<{from?: string, message?: string}>} messages - Inbox, oldest first.
     * @returns {string} HTML.
     */
    function renderMessages(messages) {
      // Header carries an explicit ✕ close, so the panel never depends on the
      // badge to dismiss it: the badge hides whenever the agent's unread count
      // reaches zero, which can happen while the panel is open (mobile trap).
      const head = '<div class="group-popover-title medusa-panel-head"><span>Medusa inbox</span>'
        + '<button type="button" class="medusa-panel-close" aria-label="Close inbox">✕</button></div>';
      // #1576 — a compact @nickname compose row, hidden the same way the loop
      // launch button is: an off listener or a read-only access level cannot
      // truthfully send either.
      const compose = _nicknameSendRefusalReason(m) ? '' : (
        '<div class="medusa-nickname-compose">'
        + '<input type="text" class="medusa-nickname-input" placeholder="@nickname your message…" aria-label="Send a tagged message">'
        + '<button type="button" class="medusa-nickname-send">Send</button>'
        + '<div class="medusa-nickname-error form-error hidden" role="alert"></div>'
        + '</div>'
      );
      if (!messages.length) {
        return `${head}${compose}<div class="medusa-msg-empty">No messages yet.</div>`;
      }
      const rows = messages.slice().reverse().map((msg) => {
        const from = esc(msg.from || 'unknown');
        const body = esc(msg.message || '');
        // #3578: the same split the badge counts, one click later — a carried-
        // over body or a control notice is labelled in its row, never hidden.
        const tag = msg.systemNotice === 'control_changed'
          ? '<span class="medusa-msg-tag medusa-msg-tag--notice"> · control notice</span>'
          : (msg.carriedOver ? '<span class="medusa-msg-tag medusa-msg-tag--carried"> · carried over from a previous session</span>' : '');
        return `<div class="medusa-msg"><div class="medusa-msg-from">${from}${tag}</div><div class="medusa-msg-body">${body}</div></div>`;
      }).join('');
      return `${head}${compose}${rows}`;
    }

    /**
     * Open the inbox read panel (the badge click): fetch received messages and
     * render them. Toggles closed if already open.
     *
     * A pure observation: no `/read` call of either form (#1987, Architect
     * ruling). Reporting the displayed ids handled removed the agent's mail and
     * closed normal exchanges before the agent saw them, and even the bodyless
     * badge clear zeroes `unread`, which the wake monitor reads as "inbox read"
     * and so cancels the agent's nudge. The badge therefore means "the agent has
     * not handled this", and viewing it here leaves it so.
     * @returns {Promise<void>}
     */
    async function openInbox() {
      const panel = el('panel');
      if (!panel) return;
      if (!panel.hidden) { panel.hidden = true; return; }
      hidePeers();
      if (typeof hooks.onOpenInbox === 'function') hooks.onOpenInbox();

      const data = await deps.api(`${deps.apiBase}/messages`);
      const messages = (data && data.messages) || [];
      panel.innerHTML = renderMessages(messages);
      panel.hidden = false;
    }

    /**
     * Close the inbox read panel (the ✕, Escape, outside click). Safe when
     * already closed — the badge hides whenever the agent's unread count
     * reaches zero, so it is never the only path to dismiss the panel it opened.
     * @returns {void}
     */
    function closeInbox() {
      const panel = el('panel');
      if (panel) panel.hidden = true;
    }

    /**
     * Show the recent-inbound-peers popover on hover (desktop affordance)
     * listing the distinct senders in the inbox. No-op when empty or the read
     * panel is open.
     * @returns {Promise<void>}
     */
    async function showPeers() {
      const peers = el('peers');
      const panel = el('panel');
      if (!peers || (panel && !panel.hidden)) return;
      const data = await deps.api(`${deps.apiBase}/messages`);
      const froms = [...new Set(((data && data.messages) || []).map((msg) => msg.from || 'unknown'))];
      if (!froms.length) return;
      peers.innerHTML = '<div class="group-popover-title">Recent inbound</div>'
        + froms.map((f) => `<div class="group-popover-member">${esc(f)}</div>`).join('');
      peers.hidden = false;
    }

    /**
     * Hide the peers hover popover.
     * @returns {void}
     */
    function hidePeers() {
      const peers = el('peers');
      if (peers) peers.hidden = true;
    }

    /**
     * Whether an event happened inside this control's root. Composed path
     * first (correct through re-rendered inner nodes, #566), then an ancestor
     * walk for environments without it.
     * @param {object} e - DOM event.
     * @returns {boolean}
     */
    function insideControl(e) {
      const control = el('control');
      if (!control) return false;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
      if (path && path.length) return path.includes(control);
      let node = e.target;
      while (node) {
        if (node === control) return true;
        node = node.parentNode;
      }
      return false;
    }

    /**
     * Send a message by `@nickname` tag (#1576) — the impure half of the
     * Team Chat routing `tcParseMedusaNicknameTags` parses: fetches the live
     * roster, resolves every tag, and dispatches one `POST <apiBase>/send`
     * per resolved recipient (deduplicated — never twice to the same
     * workspace in one call). Refuses honestly rather than guessing: an
     * unresolved or ambiguous tag, no tag at all, or this participant's own
     * access level all stop before any send is attempted.
     *
     * Retrying the SAME text after a partial multi-recipient failure
     * (#1576 I-Gate Round 2 C2) sends only to the recipients that have not
     * already succeeded for this exact attempt — `_taggedAttemptDelivered`
     * tracks them, keyed by `_taggedAttemptText`, and resets the moment the
     * text changes (a new attempt) or every recipient has succeeded.
     *
     * Single-flight (#1576 I-Gate Round 3 C2): a call arriving while one is
     * already in progress on this control instance is refused with
     * `MEDUSA_SEND_IN_FLIGHT` before touching the roster or posting
     * anything — never queued, coalesced, or allowed to race the first.
     *
     * @param {string} text - The operator's typed text, `@tag`s and all.
     * @returns {Promise<{ok: boolean, code?: string, unresolved?: string[],
     *   ambiguous?: {tag: string, candidates: string[]}[],
     *   reason?: (string|null), results?: {recipient: object, ok: boolean,
     *   status?: string, error?: (string|null)}[]}>}
     */
    async function sendTaggedMessage(text) {
      if (_taggedSendInFlight) {
        return { ok: false, code: 'MEDUSA_SEND_IN_FLIGHT' };
      }
      _taggedSendInFlight = true;
      try {
        const blockedReason = _nicknameSendRefusalReason(m);
        if (blockedReason) {
          return { ok: false, code: 'MEDUSA_SEND_BLOCKED', reason: blockedReason };
        }
        const data = await deps.api(`${deps.apiBase}/roster`);
        if (data === null) {
          return { ok: false, code: 'MEDUSA_ROSTER_FAILED' };
        }
        const parsed = tcParseMedusaNicknameTags(text, (data && data.workspaces) || []);
        if (parsed.ambiguous.length > 0) {
          return { ok: false, code: 'MEDUSA_NICKNAME_AMBIGUOUS', ambiguous: parsed.ambiguous };
        }
        if (parsed.unresolved.length > 0) {
          return { ok: false, code: 'MEDUSA_NICKNAME_UNRESOLVED', unresolved: parsed.unresolved };
        }
        if (parsed.recipients.length === 0) {
          return { ok: false, code: 'MEDUSA_NICKNAME_REQUIRED' };
        }

        if (parsed.body !== _taggedAttemptText) {
          _taggedAttemptText = parsed.body;
          _taggedAttemptDelivered = new Set();
        }
        const apiMutate = deps.apiMutate;
        const results = [];
        for (const recipient of parsed.recipients) {
          if (_taggedAttemptDelivered.has(recipient.workspaceId)) {
            results.push({ recipient, ok: true, status: 'already-delivered' });
            continue;
          }
          // eslint-disable-next-line no-await-in-loop -- each send's outcome
          // drives the NEXT one's outbound-head flow label; nothing here is
          // parallelizable without losing that per-recipient feedback.
          const result = await apiMutate(`${deps.apiBase}/send`, 'POST', { to: recipient.workspaceId, message: parsed.body });
          if (result && result.status) {
            flowOutbound(recipient.name || recipient.workspaceId, result.status);
            _taggedAttemptDelivered.add(recipient.workspaceId);
            results.push({ recipient, ok: true, status: result.status });
          } else {
            results.push({ recipient, ok: false, error: (deps.api && deps.api.lastError) || null });
          }
        }
        const allOk = results.every((r) => r.ok);
        // The attempt is over once nothing is left to retry — clear the
        // tracking so the NEXT distinct message starts with a clean slate
        // rather than accumulating forever.
        if (allOk) { _taggedAttemptText = null; _taggedAttemptDelivered = new Set(); }
        return { ok: allOk, results };
      } finally {
        _taggedSendInFlight = false;
      }
    }

    /**
     * One honest sentence for a `sendTaggedMessage` refusal (#1576) — the
     * nickname-compose row's own inline error, distinct from the server
     * prose `api.lastError` already carries for every OTHER send path here.
     * @param {Awaited<ReturnType<typeof sendTaggedMessage>>} result - A refused result.
     * @returns {string}
     */
    function _nicknameRefusalText(result) {
      if (result.code === 'MEDUSA_SEND_IN_FLIGHT') return 'Already sending — wait for that to finish first.';
      if (result.code === 'MEDUSA_NICKNAME_REQUIRED') return 'Tag at least one @nickname to send to.';
      if (result.code === 'MEDUSA_NICKNAME_AMBIGUOUS') {
        return `More than one match for: ${result.ambiguous.map((a) => `@${a.tag}`).join(', ')} — use the full workspace id.`;
      }
      if (result.code === 'MEDUSA_NICKNAME_UNRESOLVED') {
        return `Couldn't match: ${result.unresolved.map((t) => `@${t}`).join(', ')}`;
      }
      if (result.code === 'MEDUSA_SEND_BLOCKED') return result.reason || 'Sending is disabled at this access level.';
      if (result.code === 'MEDUSA_ROSTER_FAILED') return `Couldn't load the roster: ${deps.api.lastError || 'the message bridge is unreachable'}`;
      const failed = (result.results || []).filter((r) => !r.ok);
      if (failed.length) return `Couldn't reach ${failed.map((r) => r.recipient.name || r.recipient.workspaceId).join(', ')}.`;
      return 'Could not send.';
    }

    /**
     * Drive the nickname-compose row's Send (click or Enter): read the input,
     * call `sendTaggedMessage`, and surface the honest outcome inline —
     * clearing the field only on full success, exactly as the loop modal's
     * own error handling never silently discards a failed attempt's text.
     * @param {object} panelEl - The currently-open inbox panel.
     * @returns {Promise<void>}
     */
    async function _submitTaggedMessage(panelEl) {
      const input = panelEl.querySelector('.medusa-nickname-input');
      const errorEl = panelEl.querySelector('.medusa-nickname-error');
      if (!input) return;
      // #1576 I-Gate Round 4 C2: captured BEFORE the await, not read again
      // after — the composer stays editable while this call is pending, so
      // the operator can type a genuinely NEW draft (and even get refused
      // with MEDUSA_SEND_IN_FLIGHT from a second submit) before this one
      // finishes. `input.value` by then may no longer be what THIS call sent.
      const submittedText = input.value;
      if (errorEl) { errorEl.hidden = true; errorEl.textContent = ''; }
      const result = await sendTaggedMessage(submittedText);
      if (result.ok) {
        // This attempt succeeded — any error on screen is stale, whether it
        // was this call's own (there was none) or a concurrent second
        // submit's MEDUSA_SEND_IN_FLIGHT (there is nothing in flight once
        // this resolves). Clear it either way.
        if (errorEl) { errorEl.hidden = true; errorEl.textContent = ''; }
        // Only clear the field if the operator has not since typed a new
        // draft over the text THIS call actually sent — never erase work
        // in progress that this result says nothing about.
        if (input.value === submittedText) input.value = '';
      } else if (errorEl) {
        errorEl.textContent = _nicknameRefusalText(result);
        errorEl.hidden = false;
      }
    }

    /**
     * Bind the control's handlers once: heads = toggle, hover = peers, badge =
     * inbox, the panel's delegated ✕ (its innerHTML re-renders on each open),
     * Escape, and outside-click dismissal. Idempotent on BINDING, like the
     * Master bar's mount: a page may mount at load and again when a surface
     * opens, and a second bind would double every handler.
     * @returns {boolean} True when the control is present in the document.
     */
    function mount() {
      const control = el('control');
      if (!control) return false;
      if (bound) return true;
      bound = true;
      const heads = el('heads');
      if (heads) {
        heads.addEventListener('click', toggle);
        heads.addEventListener('mouseenter', showPeers);
        heads.addEventListener('mouseleave', hidePeers);
      }
      const badge = el('badge');
      if (badge) badge.addEventListener('click', openInbox);
      const panel = el('panel');
      if (panel) {
        panel.addEventListener('click', (e) => {
          const t = e.target;
          if (t && typeof t.closest === 'function' && t.closest('.medusa-panel-close')) { closeInbox(); return; }
          if (t && typeof t.closest === 'function' && t.closest('.medusa-nickname-send')) _submitTaggedMessage(panel);
        });
        // Enter sends, the same affordance a chat compose box always offers —
        // without it the row would be mouse-only despite looking like a
        // normal text input.
        panel.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter') return;
          const t = e.target;
          if (t && typeof t.closest === 'function' && t.closest('.medusa-nickname-input')) {
            e.preventDefault();
            _submitTaggedMessage(panel);
          }
        });
      }
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          const p = el('panel');
          if (p && !p.hidden) closeInbox();
        });
        doc.addEventListener('click', (e) => {
          if (insideControl(e)) return;
          closeInbox();
          hidePeers();
        });
      }
      return true;
    }

    return {
      state: m, mount, render, poll, applyStatus, toggle, openInbox, closeInbox,
      showPeers, hidePeers, flowInbound, flowOutbound, stateLabel, helpText, renderMessages, sendTaggedMessage,
      // Exposed for the same reason `sendTaggedMessage` is (#1576 I-Gate
      // Round 4): a test drives the UI-glue function directly — the
      // held-request/edit/second-submit sequence this fixes needs to
      // exercise the DOM-reading/writing half, not just the send itself.
      _submitTaggedMessage
    };
  }


  /**
   * Markup for one Master control bar.
   *
   * Pure, so a test can assert the shape without a DOM, and so both surfaces
   * provably render the same string for the same inputs.
   *
   * Every id is prefixed. Both surfaces can be present in one document — the
   * dashboard panel and, on the session page, the drawer — and an unprefixed id
   * would mean `getElementById` returning the one the operator cannot see,
   * which presents as "the control does nothing".
   *
   * Takes no label: `mount()` writes the resting status line, so a `title` here
   * would be a second place the same string could come from — and it was already
   * dead, computed and never interpolated.
   *
   * @param {string} p - Id prefix, unique per surface.
   * @returns {string} The bar's inner HTML.
   */

  /**
   * The Master bar's Medusa control with its loop affordances (#1083) —
   * `public/medusa-loops-ui.js`'s markup, guarded: that file loads right after
   * this one on every real page, but a test that lifts `api-helper.js` alone
   * (`test/_api-helper-globals.js`) never loads it, and this function must not
   * throw there.
   * @param {ReturnType<typeof tcMedusaIds>} ids - The host's id set.
   * @returns {string} HTML, without loops when that component is not loaded.
   */
  function _masterMedusaMarkup(ids) {
    if (typeof global.tcMedusaLoopsControlMarkup !== 'function' || typeof global.tcMedusaLoopModalMarkup !== 'function') {
      return tcMedusaControlMarkup(ids);
    }
    return tcMedusaControlMarkup(ids, global.tcMedusaLoopsControlMarkup(ids, 'Admin-PM'))
      + global.tcMedusaLoopModalMarkup(ids, 'an Admin-PM loop');
  }

  function tcMasterControlBarMarkup(p) {
    // The access toggle is REAL BUTTONS, not spans with a click handler.
    // Buttons are keyboard-operable, focusable and announced as pressable for
    // free; a span pretending to be a control has to re-implement all three and
    // usually re-implements two. `aria-pressed` rather than a radio group
    // because these are two states of one setting the operator toggles between,
    // and the pressed state is what a screen reader reads out.
    //
    // The segments are ≥44px per the mobile Direction in
    // `nonfunctional-requirements.md`, which binds and carries no exception for
    // this surface. That makes the row carrying them taller, and #768's chunk 3
    // owns the collapse rule that answers it for the bar's other eight controls
    // — this control does not get to ship under the minimum while waiting for
    // that decision.
    //
    // The segments are joined with `''` and the surrounding tags close tight
    // against them. They are inline-flex children of a bordered group, so any
    // whitespace between them renders as a visible gap inside the control's own
    // border.
    //
    return `
      <span class="master-dot" id="${p}Dot" aria-hidden="true"></span>
      <span class="master-status-text" id="${p}StatusText"></span>
      <span class="master-bar-model" id="${p}Model" hidden></span>
      ${_masterMedusaMarkup(tcMedusaIds(p))}
      <button class="btn btn-small hidden" id="${p}RetryBtn">Retry</button>
      <span class="master-bar-spacer"></span>
      <span class="master-bar-enforcement" id="${p}Enforce" hidden></span>
      <span class="master-access-toggle" id="${p}Access" role="group"
            aria-label="Admin-PM access level">${TC_MASTER_ACCESS_SEGMENTS.map((seg) =>
    `<button type="button" class="master-access-seg" id="${p}${seg.suffix}" aria-pressed="false">${seg.label}</button>`).join('')}<span class="master-access-other" id="${p}AccessOther" hidden></span>
      </span>
      <button type="button" class="banner-btn master-token-btn hidden" id="${p}TokenBtn"
              title="Give Admin-PM a new API token. The old one stops working at once.">Replace token</button>
      <button type="button" class="banner-btn" id="${p}PasteBtn"
              aria-label="Paste into Admin-PM terminal" title="Paste clipboard text into the Admin-PM terminal">Paste</button>
      <button type="button" class="banner-btn" id="${p}FullscreenBtn" aria-pressed="false"
              aria-label="Full screen" title="Expand the Admin-PM terminal to fill the screen">&#x26F6;</button>
      <button type="button" class="banner-btn" id="${p}PopoutBtn"
              aria-label="Open in separate window" title="Open the Admin-PM terminal in its own window">&#x2197;</button>
      <button type="button" class="banner-btn" id="${p}UploadBtn"
              aria-label="Attach a file, photo, or screenshot" title="Attach a file, photo, or screenshot for Admin-PM">Upload</button>
      <input type="file" class="hidden" id="${p}UploadInput" aria-hidden="true">
      <button class="banner-btn" id="${p}SettingsBtn"
              aria-label="Admin Fleet Settings" title="Admin Fleet Settings">&#9881;</button>
      <button type="button" class="banner-btn btn-wrap" id="${p}WrapBtn"
              title="Capture a continuity handoff capsule, then stop and restart Admin-PM.">Wrap</button>
      <button type="button" class="banner-btn btn-launch hidden" id="${p}LaunchBtn"
              title="Start a fresh Admin-PM session. Its memory/ files survive; the conversation does not.">Launch</button>
      <button type="button" class="banner-btn btn-kill" id="${p}KillBtn"
              title="Stop the Admin-PM session. Its memory/ files survive; the conversation does not.">Kill</button>
      <span class="master-bar-error" id="${p}Error" role="status" hidden></span>
      <span class="master-bar-warn" id="${p}Warn" role="status" hidden></span>
      <span class="master-bar-warn" id="${p}TokenNote" role="status" hidden></span>`;
  }

  /** The safe-filename grammar `lib/secure-clipboard.js#SAFE_FILENAME_RE` admits — mirrored here so a name this helper produces is guaranteed to clear it. */
  const TC_MASTER_SAFE_FILENAME_CHARS_RE = /[^A-Za-z0-9._-]+/g;
  const TC_MASTER_FILENAME_CAP = 128;
  const TC_MASTER_EXTENSION_CAP = 16;

  /**
   * One name, run through the sanitizer below with no `taken` set — the
   * shared core {@link tcSanitizeMasterAttachmentFilename} and
   * {@link tcBindMasterDropzone} both build on.
   * @param {string} raw
   * @returns {string}
   */
  function _tcCleanFilenamePart(raw) {
    return String(raw || '')
      .replace(/[\s/\\]+/g, '-')
      .replace(TC_MASTER_SAFE_FILENAME_CHARS_RE, '')
      .replace(/-+/g, '-')
      .replace(/^[.-]+/, '')
      .replace(/-+$/, '');
  }

  /**
   * A filename safe for `lib/secure-clipboard.js`'s own `SAFE_FILENAME_RE`
   * (`/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/`), which otherwise rejects a
   * macOS screenshot ("Screenshot 2026-11-22 at 9.15.00 PM.png") or any
   * name carrying spaces or parentheses outright (#3218 — broadening the
   * Admin Fleet file picker beyond `image/*` surfaces names a browser's
   * native picker never sanitized before).
   *
   * Whitespace and slashes become `-`; every other character outside
   * `[A-Za-z0-9._-]` is dropped; repeated `-` collapse to one; a leading
   * `.`/`-` or trailing `-` is trimmed (a name of only dots, which the
   * real regex singles out, reduces to the empty-stem case below). An
   * extension longer than 16 chars (including its dot) is treated as not
   * being one — the whole name is sanitized as a bare stem instead, so a
   * name with no real extension never has an arbitrary suffix carved off
   * it. An empty stem (after all of the above) becomes `"attachment"`.
   * The whole result is capped at 128 chars, shortening the STEM first so
   * the extension always survives.
   * @param {string} rawName
   * @param {Set<string>} [taken] - Names already used in this batch/
   *   conversation; a collision gets a `-2`, `-3`, ... suffix inserted
   *   before the extension until the name is unique.
   * @returns {string}
   */
  function tcSanitizeMasterAttachmentFilename(rawName, taken) {
    const name = String(rawName || '');
    const lastDot = name.lastIndexOf('.');
    const hasExt = lastDot > 0 && (name.length - lastDot) <= TC_MASTER_EXTENSION_CAP;
    let stem = _tcCleanFilenamePart(hasExt ? name.slice(0, lastDot) : name);
    let ext = hasExt ? _tcCleanFilenamePart(name.slice(lastDot + 1)) : '';
    ext = ext ? `.${ext}` : '';
    if (!stem) stem = 'attachment';

    const fit = (s, extLen, suffixLen) => s.slice(0, Math.max(1, TC_MASTER_FILENAME_CAP - extLen - suffixLen));
    stem = fit(stem, ext.length, 0);

    let candidate = `${stem}${ext}`;
    if (taken && taken.size) {
      for (let n = 2; taken.has(candidate); n += 1) {
        const suffix = `-${n}`;
        candidate = `${fit(stem, ext.length, suffix.length)}${suffix}${ext}`;
      }
    }
    return candidate;
  }

  /**
   * Normalizes `file.name` to its sanitized form (#3218 R2 BLOCKING 2) —
   * a real `File`'s `name` is a read-only accessor, so a plain
   * assignment would silently no-op. This exists so an EXISTING
   * 1-argument `onUpload(file)` caller that reads `file.name` directly
   * (e.g. `public/ui.js`'s `uploadMasterAttachment`) gets the
   * `SAFE_FILENAME_RE`-compliant name automatically, with no call-site
   * change of its own.
   *
   * A real `File`/`Blob` is reconstructed fresh via the Blob-copy
   * constructor (#3218 R4 BLOCKING) rather than mutated in place or
   * wrapped in a `Proxy`: WebIDL's native binding checks an internal
   * `[[BlobData]]` slot, not JS-visible properties, so
   * `FileReader.readAsDataURL` (or anything else that touches the
   * file's bytes) rejects a `Proxy` around a `File` with `TypeError:
   * parameter 1 is not of type 'Blob'` even though every property read
   * through it looks correct. A freshly constructed `File` has a
   * genuine slot, copies the exact bytes/type/`lastModified`, and works
   * identically whether `file` was frozen or not — nothing about
   * constructing a NEW object touches `file`'s own mutability.
   *
   * A non-`Blob` object (a plain `{ name: "..." }` test mock) never
   * faces that native-binding check, so it keeps the simpler in-place
   * `Object.defineProperty` override instead.
   * @param {File} file
   * @param {string} sanitizedName
   * @returns {File} A freshly constructed `File` carrying the sanitized
   *   name when `file` is a real `File`/`Blob`; otherwise `file` itself,
   *   normalized in place where the override could be applied.
   */
  function _tcNormalizeAttachmentFilename(file, sanitizedName) {
    if (!file) return file;
    const rawName = file.name;
    if (typeof Blob === 'function' && typeof File === 'function' && file instanceof Blob) {
      try {
        const normalized = new File([file], sanitizedName, {
          type: file.type || '',
          lastModified: typeof file.lastModified === 'number' ? file.lastModified : Date.now()
        });
        try { normalized.rawName = rawName; normalized.sanitizedName = sanitizedName; } catch (_) { /* a freshly constructed File is never frozen; this never actually throws */ }
        return normalized;
      } catch (_) { /* no working File constructor in this environment — fall through to the mock path below */ }
    }
    try { file.rawName = rawName; file.sanitizedName = sanitizedName; } catch (_) { /* a frozen mock keeps its raw name */ }
    if (rawName !== sanitizedName) {
      try {
        Object.defineProperty(file, 'name', { value: sanitizedName, configurable: true, enumerable: true });
      } catch (_) { /* a frozen/non-extensible mock keeps its raw name; sanitizedName above still carries the safe value */ }
    }
    return file;
  }

  /**
   * One dropped/pasted file, sanitized and handed to `onUpload` the same
   * way the file-picker `change` handler below does — the one place both
   * paths share so a filename never reaches `onUpload` two different ways.
   * @param {FileList|DataTransferItemList|File[]} files
   * @param {(file: File, sanitizedName: string) => void} onUpload
   */
  function _tcDeliverMasterAttachmentFiles(files, onUpload) {
    const taken = new Set();
    Array.from(files || []).forEach((file) => {
      if (!file) return;
      const sanitized = tcSanitizeMasterAttachmentFilename(file.name, taken);
      taken.add(sanitized);
      onUpload(_tcNormalizeAttachmentFilename(file, sanitized), sanitized);
    });
  }

  /**
   * `el`'s effective CSS `position` — via `getComputedStyle` where the
   * environment has one (a real page), falling back to its inline
   * `.style.position` (treating unset as `"static"`, the CSS default)
   * where it doesn't (this file's own mini-DOM test harness). Never
   * throws, never returns an empty/undefined value.
   * @param {HTMLElement} el
   * @returns {string}
   */
  function _tcEffectivePosition(el) {
    if (!el) return 'static';
    try {
      if (typeof getComputedStyle === 'function') return getComputedStyle(el).position || 'static';
    } catch (_) { /* no real computed style available in this environment */ }
    return (el.style && el.style.position) || 'static';
  }

  /**
   * Gives `el` a positioned containing block (#3218 R2 BLOCKING, R-Gate
   * R2) ONLY if it is currently `static` — an element already positioned
   * via its own stylesheet rule (`.master-drawer`'s `position: fixed`)
   * is left alone rather than downgraded to `relative` and losing its
   * own positioning.
   * @param {HTMLElement} el
   */
  function _tcEnsurePositioned(el) {
    if (el && el.style && _tcEffectivePosition(el) === 'static') el.style.position = 'relative';
  }

  /**
   * An iframe-safe drag-over dropzone and clipboard-paste file intake for
   * the Master panel (#3218): the `ttyd` `<iframe>` (`frameEl`) swallows
   * `dragover`/`drop` on itself, so a transparent overlay — raised above
   * it only while a file drag is in flight — is what actually catches the
   * drop; without it, dragging a file over the terminal view just drops
   * into the iframe's own page and nothing happens.
   * @param {object} deps
   * @param {Document} deps.doc - The page document.
   * @param {HTMLElement} deps.panelEl - The panel the overlay mounts inside and listens on.
   * @param {HTMLElement} [deps.frameEl] - The terminal iframe the overlay sits above; while a
   *   drag is in flight its `pointer-events` are disabled too, belt-and-suspenders against the
   *   overlay's own z-index stacking, since an iframe can swallow drag/drop events meant for its
   *   own embedded page. Falls back to `#masterFrame` (dashboard) / `#${prefix}Frame` (drawer)
   *   when omitted.
   * @param {string} [deps.prefix] - Id prefix for the overlay element; defaults to `"masterPanel"`.
   * @param {(file: File, sanitizedName: string) => void} deps.onUpload - Called once per file, with its sanitized name.
   * @param {() => boolean} [deps.isOpen] - Whether the panel is open; defaults to its `.open` class.
   * @param {Window} [deps.win] - The window the drag-ending listeners (`blur`, `drop`) go on;
   *   defaults to `doc.defaultView`. None found means only the document-level ones are installed.
   * @returns {{destroy: () => void}} Removes every listener this installed.
   *
   * #3538: the overlay shows only for a drag that is over the panel while
   * the panel is connected, open (`.open`) and rendered with a nonempty
   * rect. The document-level `dragenter` stays, because the ttyd iframe can
   * swallow the panel's own drag events, but a drag anywhere else in the
   * tab, or with no usable coordinates, never shows it (fail closed). Once
   * shown, every way a drag can end hides it and restores the frame: a drop
   * anywhere, `dragend`, the window losing focus, Escape, the drag leaving
   * the window, and a click on the overlay.
   */
  function tcBindMasterDropzone(deps) {
    const { doc, panelEl } = deps;
    const prefix = deps.prefix || 'masterPanel';
    const onUpload = deps.onUpload;
    if (!doc || !panelEl || typeof onUpload !== 'function') {
      return { destroy() {} };
    }

    // #3218 R2 BLOCKING (R-Gate R2): the overlay below is `position:
    // absolute; inset: 0`, which resolves against the nearest POSITIONED
    // ancestor. In production neither `.master-panel` nor `.master-
    // drawer-frame-wrap` sets one (`.master-drawer` itself DOES, via
    // `position: fixed` — left alone, never downgraded to `relative`,
    // since `_tcEnsurePositioned` only overrides a truly `static` one),
    // so without this the overlay would size itself against whichever
    // ancestor up the tree happens to be positioned instead of the panel
    // it's meant to cover.
    _tcEnsurePositioned(panelEl);
    const resolvedFrame = deps.frameEl || doc.getElementById(prefix === 'masterPanel' ? 'masterFrame' : `${prefix}Frame`);
    if (resolvedFrame && resolvedFrame.parentNode && resolvedFrame.parentNode !== panelEl) {
      _tcEnsurePositioned(resolvedFrame.parentNode);
    }

    let overlay = doc.getElementById(`${prefix}DropzoneOverlay`);
    if (!overlay) {
      overlay = doc.createElement('div');
      overlay.id = `${prefix}DropzoneOverlay`;
      overlay.className = 'master-dropzone-overlay hidden';
      overlay.setAttribute('aria-hidden', 'true');
      // #3218 R2 BLOCKING 1: inline, not left to public/style.css (a
      // different car's envelope — Car V659-W1-C) — the overlay must
      // cover #masterFrame immediately, not depend on an external
      // stylesheet that may not have landed yet.
      if (overlay.style) overlay.style.cssText = 'position:absolute;inset:0;z-index:20;pointer-events:auto;';
      // #3538: visible while active (a dashed accent border, a tint and a
      // label), so a drop target can never be an invisible blocker. The
      // overlay stays aria-hidden: the label is a visual cue for a mouse
      // drag, which has no keyboard or screen-reader equivalent.
      if (overlay.style) {
        overlay.style.border = '2px dashed rgba(139,195,74,0.9)';
        overlay.style.background = 'rgba(139,195,74,0.12)';
        overlay.style.borderRadius = '8px';
        overlay.style.boxSizing = 'border-box';
        overlay.style.display = 'flex';
        overlay.style.alignItems = 'center';
        overlay.style.justifyContent = 'center';
      }
      const overlayLabel = doc.createElement('span');
      overlayLabel.className = 'master-dropzone-label';
      overlayLabel.textContent = 'Drop files to attach to Admin-PM';
      if (overlayLabel.style) overlayLabel.style.cssText = 'padding:6px 12px;border-radius:6px;background:rgba(0,0,0,0.7);color:#fff;font-weight:600;font-size:13px;pointer-events:none;';
      overlay.appendChild(overlayLabel);
      panelEl.appendChild(overlay);
    }

    /** @param {DragEvent} evt @returns {boolean} Whether this drag carries at least one file. */
    const carriesFiles = (evt) => {
      const types = evt && evt.dataTransfer && evt.dataTransfer.types;
      return Boolean(types) && Array.prototype.includes.call(types, 'Files');
    };
    // #3218 R4 WARNING: the frame's PRE-EXISTING inline `pointerEvents`
    // (almost always `''`, but not assumed) is captured before `show()`
    // overwrites it, so `hide()` restores exactly what was there rather
    // than blindly clobbering it back to `''`.
    //
    // #3218 R5 BLOCKING: captured/applied ONLY on the hidden-to-visible
    // transition, guarded by `active` — a real drag fires `dragenter`
    // once, then `dragover` repeatedly for as long as it continues, and
    // `dragover` also calls `show()`. Capturing on every call meant the
    // SECOND `show()` (from the first `dragover`) re-captured
    // `prevFramePointerEvents` from the frame's CURRENT state, which
    // `show()` had already set to `'none'` moments earlier — so
    // `hide()` would restore `'none'`, leaving the iframe permanently
    // non-interactive after the drag ended.
    let active = false;
    let prevFramePointerEvents = '';
    const show = () => {
      overlay.classList.remove('hidden');
      if (active) return;
      active = true;
      // #3218 R2 BLOCKING (R-Gate R2): the iframe itself ignores pointer
      // input for as long as a file drag is in flight, so it cannot
      // swallow the drag/drop even if the overlay's own stacking ever
      // fails to cover it.
      if (resolvedFrame && resolvedFrame.style) {
        prevFramePointerEvents = resolvedFrame.style.pointerEvents || '';
        resolvedFrame.style.pointerEvents = 'none';
      }
    };
    const hide = () => {
      overlay.classList.add('hidden');
      if (!active) return;
      active = false;
      if (resolvedFrame && resolvedFrame.style) resolvedFrame.style.pointerEvents = prevFramePointerEvents;
    };

    const isOpen = typeof deps.isOpen === 'function'
      ? deps.isOpen
      : () => Boolean(panelEl.classList && panelEl.classList.contains('open'));
    /**
     * #3538: whether a file drag at this event may show the overlay: the
     * panel is connected, open and rendered with a nonempty rect, and the
     * event's point is inside that rect. Every condition must be positively
     * true; anything unknown (no coordinates, no rect) means no.
     * @param {DragEvent} evt
     * @returns {boolean}
     */
    const dragIsOverOpenPanel = (evt) => {
      if (panelEl.isConnected !== true) return false;
      if (!isOpen()) return false;
      if (typeof panelEl.getBoundingClientRect !== 'function') return false;
      const rect = panelEl.getBoundingClientRect();
      if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
      const x = evt && evt.clientX;
      const y = evt && evt.clientY;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };

    const onDragEnter = (evt) => {
      if (!carriesFiles(evt)) return;
      if (dragIsOverOpenPanel(evt)) show();
      // Over some other part of the tab: a drag that has moved off the
      // panel no longer targets it.
      else hide();
    };
    const onDragOver = (evt) => {
      if (!carriesFiles(evt)) return;
      if (!dragIsOverOpenPanel(evt)) return;
      if (evt.preventDefault) evt.preventDefault();
      show();
    };
    const onDragLeave = (evt) => {
      // Only a leave of the panel/overlay itself re-hides it — a leave of
      // some child element the drag is merely crossing over must not flash
      // the overlay off mid-drag.
      if (evt && evt.target !== panelEl && evt.target !== overlay) return;
      hide();
    };
    const onDrop = (evt) => {
      // #3218 R2 BLOCKING 1: `onDrop` is registered on BOTH `overlay` and
      // `panelEl`, and `overlay` is a CHILD of `panelEl` — a real `drop`
      // fired at the overlay bubbles straight up to the panel's own
      // listener too, delivering (and so uploading) every file TWICE.
      // `stopPropagation` is the real fix; the `_tcMasterDropHandled` flag
      // on the event object itself is the belt-and-suspenders fallback for
      // a DOM (this file's own mini-DOM test harness included) where
      // `stopPropagation` either doesn't exist or is a no-op that never
      // actually stops the bubble.
      if (evt && evt._tcMasterDropHandled) return;
      if (evt) evt._tcMasterDropHandled = true;
      if (evt && typeof evt.stopPropagation === 'function') evt.stopPropagation();
      if (evt && evt.preventDefault) evt.preventDefault();
      hide();
      const files = evt && evt.dataTransfer && evt.dataTransfer.files;
      if (files && files.length) _tcDeliverMasterAttachmentFiles(files, onUpload);
    };
    // #3538: every way a drag can end hides the overlay and restores the
    // frame. `hide()` is idempotent (guarded by `active`), so these can
    // overlap freely with the panel's own drop and dragleave handling.
    // Capture phase on the document, so a handler elsewhere that stops a
    // drop or key event from propagating cannot leave the overlay stuck. A
    // drop on the panel or overlay still reaches `onDrop` afterwards, which
    // uploads once; hiding first changes nothing there.
    const onDocDrop = () => { hide(); };
    const onDragEnd = () => { hide(); };
    const onBlur = () => { hide(); };
    const onKeyDown = (evt) => {
      if (!active || !evt || evt.key !== 'Escape') return;
      hide();
    };
    const onDocDragLeave = (evt) => {
      // The drag left the window entirely: there is no element it moved to.
      if (evt && !evt.relatedTarget) hide();
    };
    const onOverlayClick = () => { hide(); };

    const onPaste = (evt) => {
      const cd = evt && evt.clipboardData;
      if (!cd) return;
      const files = cd.files && cd.files.length
        ? cd.files
        : Array.from(cd.items || []).filter((item) => item && item.kind === 'file').map((item) => item.getAsFile());
      if (files && files.length) _tcDeliverMasterAttachmentFiles(files, onUpload);
    };

    // `doc.addEventListener` is guarded, not assumed — same discipline the
    // Medusa inbox's own document-level Escape/click listeners above use:
    // a test's minimal DOM stand-in need not carry one for code paths it
    // never drives through `doc` itself.
    const docListens = doc && typeof doc.addEventListener === 'function';
    const win = deps.win || doc.defaultView || null;
    const winListens = Boolean(win) && typeof win.addEventListener === 'function';
    if (docListens) {
      doc.addEventListener('dragenter', onDragEnter);
      doc.addEventListener('drop', onDocDrop, true);
      doc.addEventListener('dragend', onDragEnd);
      doc.addEventListener('dragleave', onDocDragLeave);
      doc.addEventListener('keydown', onKeyDown, true);
    }
    if (winListens) {
      win.addEventListener('blur', onBlur);
      win.addEventListener('drop', onDocDrop);
    }
    overlay.addEventListener('click', onOverlayClick);
    panelEl.addEventListener('dragover', onDragOver);
    panelEl.addEventListener('dragleave', onDragLeave);
    overlay.addEventListener('dragleave', onDragLeave);
    panelEl.addEventListener('drop', onDrop);
    overlay.addEventListener('drop', onDrop);
    panelEl.addEventListener('paste', onPaste);

    return {
      destroy() {
        // #3218 R4 WARNING: destroying mid-drag (e.g. the surface
        // unmounting while a file is still hovering) must not leave the
        // terminal iframe stuck at `pointer-events: none` forever.
        hide();
        if (docListens && typeof doc.removeEventListener === 'function') {
          doc.removeEventListener('dragenter', onDragEnter);
          doc.removeEventListener('drop', onDocDrop, true);
          doc.removeEventListener('dragend', onDragEnd);
          doc.removeEventListener('dragleave', onDocDragLeave);
          doc.removeEventListener('keydown', onKeyDown, true);
        }
        if (winListens && typeof win.removeEventListener === 'function') {
          win.removeEventListener('blur', onBlur);
          win.removeEventListener('drop', onDocDrop);
        }
        if (typeof panelEl.removeEventListener === 'function') {
          panelEl.removeEventListener('dragover', onDragOver);
          panelEl.removeEventListener('dragleave', onDragLeave);
          panelEl.removeEventListener('drop', onDrop);
          panelEl.removeEventListener('paste', onPaste);
        }
        if (typeof overlay.removeEventListener === 'function') {
          overlay.removeEventListener('dragleave', onDragLeave);
          overlay.removeEventListener('drop', onDrop);
          overlay.removeEventListener('click', onOverlayClick);
        }
      }
    };
  }

  /**
   * Create a Master control bar bound to one surface.
   *
   * @param {object} deps
   * @param {Document} deps.doc - The page document.
   * @param {string} deps.rootId - Id of the element to render into.
   * @param {string} deps.prefix - Id prefix for this surface's controls.
   * @param {string} [deps.title] - Label beside the status dot.
   * @param {Function} [deps.onRetry] - Called when Retry is pressed.
   * @param {Function} [deps.onOpenSettings] - Called when the gear is pressed.
   * @param {Function} [deps.apiMutate] - `(path, method, body)` — required for
   *   the access toggle; without it the segments are inert rather than pretending.
   * @param {Function} [deps.confirm] - Confirmation prompt; defaults to the
   *   window's. Injected so the READ→WRITE warning is assertable without a
   *   browser dialog, which would block the whole page.
   * @param {string} [deps.frameId] - The terminal iframe's id, for `Paste`
   *   (#2458). Defaults to `masterFrame` for the `masterPanel` prefix and
   *   `masterDrawerFrame` for every other prefix — the two surfaces this
   *   bar ever mounts on.
   * @param {Function} [deps.prompt] - Fallback text prompt for `Paste` when
   *   clipboard read is unavailable; defaults to the window's.
   * @param {string} [deps.surfaceId] - Id of the element Full screen expands
   *   (#2035). Defaults to `deps.prefix` — true for both surfaces this bar
   *   mounts on today (`masterPanel`, `masterDrawer`), each the id of its own
   *   outer container.
   * @param {boolean} [deps.isPopout] - True when this page IS a popped-out
   *   Master window (#2035): hides Popout so a popout cannot open another one.
   * @param {Function} [deps.openPopout] - Called when Popout is pressed, in
   *   place of the default `window.open('?master=popout', ...)` — for a test,
   *   or a surface whose popout URL differs from the page's own.
   * @param {Function} [deps.onKilled] - #3541: called with no arguments once
   *   `killMaster` confirms an affirmative kill (`result.killed === true`) —
   *   never on decline/cancel (the confirmation prompt returns false), a
   *   refused/null/error mutate response, a kill that found nothing running
   *   (`result.killed === false`), or a thrown/rejected `apiMutate` call
   *   (which this never catches, so it propagates past this callback
   *   entirely rather than silently swallowing it as a "kill").
   * @returns {{mount: Function, setStatus: Function, setModel: Function, setError: Function,
   *            setWarning: Function, setAccess: Function, loadAccess: Function, loadModel: Function}}
   */
  function tcCreateMasterControlBar(deps) {
    const doc = deps.doc || global.document;
    const p = deps.prefix;
    let bound = false;
    // The last SERVER state the access controls were painted from. Held so
    // `setBusy` can re-derive whether the segments should be pressable instead
    // of blanket-enabling them when a request finishes — a bar whose status
    // could not be read must stay inert.
    let access = null;
    let busy = false;
    // True after a "Replace token" that worked on THIS bar, until the next press
    // (#3978). It speaks only where the server's status has nothing to say: the
    // token was replaced and there is no running Master to restart.
    let tokenReplaced = false;

    const el = (suffix) => doc.getElementById(p + suffix);

    // The Master's Medusa control (#996) — the SAME component the session
    // banner mounts, pointed at the Master's API base and prefixed ids. It
    // paints from the `medusa` field of `/api/master/status` (see `setMedusa`)
    // so the bar's one status fetch feeds it; its own poll is never started
    // here — this bar has no tick of its own, and the drawer's host poll calls
    // `loadAccess()` while the drawer is open.
    // Forward-declared: `medusa`'s own hooks (below) call into `medusaLoops`,
    // and `medusaLoops` (below `medusa`) calls back into `medusa.render()` —
    // safe because neither reference is read until a later render/mutation,
    // by which point both are assigned.
    let medusaLoops = null;
    const medusa = tcCreateMedusaControl({
      doc,
      api: deps.api,
      apiMutate: deps.apiMutate,
      esc: deps.esc,
      apiBase: '/api/master/medusa',
      ids: tcMedusaIds(p),
      subject: 'Admin-PM',
      hooks: {
        onRender: (st) => { if (medusaLoops) medusaLoops.onControlRender(st); },
        onOpenInbox: () => { if (medusaLoops) { medusaLoops.closeModal(); medusaLoops.closePanel(); } }
      }
    });

    // The Master's loop UI (#1083) — the sibling `tcCreateMedusaLoops`
    // component (public/medusa-loops-ui.js), sharing `medusa.state` so both
    // read the SAME `loops`/`loopsError`/`outbound`/`messageLimitBytes` fields
    // `setMedusa`'s `applyStatus()` call already keeps current on every status
    // payload — no new fetch, no new field. Guarded the same way
    // `_masterMedusaMarkup` is: a test that lifts this file alone never
    // loads the sibling.
    //
    // Toast: the Master bar has no toast surface of its own, only the standing
    // error/warning lines `setError`/`setWarning` already paint — a success
    // outcome (e.g. "Loop opened with X") has nowhere equivalent to go and is
    // not invented here; only a failure routes to `setError`.
    if (typeof global.tcCreateMedusaLoops === 'function') {
      medusaLoops = global.tcCreateMedusaLoops({
        doc,
        api: deps.api,
        apiMutate: deps.apiMutate,
        esc: deps.esc,
        confirm: deps.confirm,
        apiBase: '/api/master/medusa',
        ids: tcMedusaIds(p),
        state: medusa.state,
        renderControl: () => medusa.render(),
        toast: (msg, isError) => { if (isError) setError(msg); },
        // Ruling A505-R2.6 (#1083): the Master's autonomous mode gets a
        // tighter round cap than a session's (fleet-wide loops stay tightly
        // bounded in turn count) with a longer wall clock (room for a
        // multi-hop coordinator exchange). `tcCreateMedusaLoops` merges this
        // onto the session defaults per-field, so supervised and the
        // autonomous hint are untouched.
        guardPresets: { autonomous: { maxRounds: 6, maxMinutes: 15 } },
        hooks: {
          onOpenModal: () => { medusa.closeInbox(); medusa.hidePeers(); },
          onOpenPanel: () => { medusa.closeInbox(); medusa.hidePeers(); }
        }
      });
    }

    /**
     * Render into the root, and bind once.
     *
     * Idempotent by the same rule as the settings modal: a page may mount at
     * load and again when something opens the surface, and a second render
     * would orphan the first's listeners. Re-mounting refreshes nothing because
     * nothing here is stateful between mounts — the guard is on BINDING, which
     * is what would double.
     *
     * @returns {boolean} True when the bar is present after this call.
     */
    function mount() {
      const root = doc.getElementById(deps.rootId);
      if (!root) return false;
      if (!el('SettingsBtn')) root.innerHTML = tcMasterControlBarMarkup(p);
      if (bound) return true;
      bound = true;
      const gear = el('SettingsBtn');
      if (gear && deps.onOpenSettings) gear.addEventListener('click', deps.onOpenSettings);
      const retry = el('RetryBtn');
      if (retry && deps.onRetry) retry.addEventListener('click', deps.onRetry);
      // The segment table is the single declaration: the id comes from
      // `spec.suffix` and the level it stands for from `spec.level`, so the two
      // cannot come apart. Deliberately NOT a `data-access` attribute read back
      // off the DOM — that round-trip looks like single-sourcing and instead
      // leaves a control that renders fine and does nothing the moment the
      // renderer stops emitting the attribute. (An earlier draft of this comment
      // described the attribute design that was rejected, which read as an
      // instruction to go looking for a contract that does not exist.)
      for (const spec of TC_MASTER_ACCESS_SEGMENTS) {
        const seg = el(spec.suffix);
        if (seg) seg.addEventListener('click', () => flip(spec.level));
      }
      const tokenBtn = el('TokenBtn');
      if (tokenBtn) tokenBtn.addEventListener('click', replaceToken);
      const launch = el('LaunchBtn');
      if (launch && deps.onRetry) launch.addEventListener('click', deps.onRetry);
      const kill = el('KillBtn');
      if (kill) kill.addEventListener('click', killMaster);
      const paste = el('PasteBtn');
      if (paste) paste.addEventListener('click', pasteToMaster);
      const fullscreenBtn = el('FullscreenBtn');
      if (fullscreenBtn) {
        if (!surfaceEl() || !surfaceEl().requestFullscreen) fullscreenBtn.hidden = true;
        else fullscreenBtn.addEventListener('click', toggleFullscreen);
      }
      // One listener per bar instance, guarded by `bound` same as the rest of
      // this block — `mount` is idempotent, and a second one would double-fire.
      // Guarded like the other document-level listeners above: the lift-and-run
      // test harness's minimal `doc` stub has no `addEventListener` at all.
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('fullscreenchange', syncFullscreenButton);
      }
      const popoutBtn = el('PopoutBtn');
      if (popoutBtn) {
        if (deps.isPopout) popoutBtn.hidden = true;
        else popoutBtn.addEventListener('click', openPopout);
      }
      // Wrap (#3137): the look lives here (same `banner-btn btn-wrap` class the
      // session banner's own Wrap button carries — "shared NOW" per this
      // component's own docblock); the behaviour is delegated to `deps.onWrap`,
      // same pattern Launch already delegates to `deps.onRetry` — a capsule
      // capture + relaunch is real client logic (confirm dialog, status
      // repaint), not something this shared component should own a second copy
      // of beside the page that already has it, tested.
      const wrapBtn = el('WrapBtn');
      if (wrapBtn && deps.onWrap) wrapBtn.addEventListener('click', deps.onWrap);
      // Upload (#3137): this component owns the file PICKER (the control's
      // look and the one thing every caller needs identically); the actual
      // upload — the API call, the thumbnail strip, paste/drop — is delegated
      // to `deps.onUpload(file, sanitizedName)`, for the same "shared look,
      // delegated behaviour" reason as Wrap above. #3218: the picker no
      // longer restricts to `image/*` (broadened in the markup above), and
      // every file this control hands off is named through the same
      // {@link tcSanitizeMasterAttachmentFilename} drag/paste use, so a
      // caller never has to sanitize twice depending on how the file
      // arrived.
      const uploadBtn = el('UploadBtn');
      const uploadInput = el('UploadInput');
      if (uploadBtn && uploadInput) {
        uploadBtn.addEventListener('click', () => uploadInput.click());
        uploadInput.addEventListener('change', () => {
          const file = uploadInput.files && uploadInput.files[0];
          if (file && deps.onUpload) {
            const sanitized = tcSanitizeMasterAttachmentFilename(file.name);
            deps.onUpload(_tcNormalizeAttachmentFilename(file, sanitized), sanitized);
          }
          uploadInput.value = '';
        });
      }
      medusa.mount();
      if (medusaLoops) medusaLoops.mount();
      // Establish the resting state in CODE rather than leaning on the markup's
      // attributes. The component then owns its own initial appearance, which
      // means one source for "what does this say before anything answers"
      // instead of a string in the template and a second in the first paint.
      setStatus('', (deps.title || 'Admin-PM') + ' · checking…', false);
      setError('');
      setWarning('');
      setModel(null, null);
      // Inert until a status answers. The alternative is a control that looks
      // like it is telling you the level before anything has said what it is.
      setAccess(null);
      return true;
    }

    /**
     * Paint the status dot, its text, and the Retry affordance.
     *
     * @param {string} status - 'live' | 'pending' | 'down' | '' (unknown).
     * @param {string} [text] - Status line.
     * @param {boolean} [showRetry] - Reveal Retry.
     * @returns {void}
     */
    function setStatus(status, text, showRetry) {
      const dot = el('Dot');
      if (dot) {
        dot.classList.remove('live', 'pending', 'down');
        if (status) dot.classList.add(status);
      }
      const t = el('StatusText');
      if (t && text !== undefined) t.textContent = text;
      const retry = el('RetryBtn');
      if (retry) retry.classList.toggle('hidden', !showRetry);

      const kill = el('KillBtn');
      const launch = el('LaunchBtn');
      if (kill && launch) {
        if (status === 'down') {
          kill.classList.add('hidden');
          launch.classList.remove('hidden');
        } else if (status === 'live' || status === '') {
          kill.classList.remove('hidden');
          launch.classList.add('hidden');
        }
      }
    }

    /**
     * Paint the model pill from a `/api/models/status` entry.
     *
     * Mirrors the session banner: a status dot AND a pill-level class for
     * non-operational states, because a 6px dot alone is not a signal an
     * operator catches in passing, and colour alone is not one every operator
     * can catch at all. Hidden entirely when the model is unknown — an empty
     * pill would assert a model we cannot name.
     *
     * @param {{status?: string, message?: string, error?: string}|null} st - Status entry.
     * @param {string} [label] - Model name to show.
     * @returns {void}
     */
    function setModel(st, label) {
      const pill = el('Model');
      if (!pill) return;
      if (!label) { pill.hidden = true; return; }
      pill.hidden = false;
      pill.className = pill.className.replace(/\bengine-pill-\S+/g, '').trim();
      const state = (st && st.status) || 'unknown';
      if (state !== 'operational') pill.classList.add('engine-pill-' + state);
      pill.textContent = label;
      const d = doc.createElement('span');
      d.className = 'engine-status-dot engine-status-' + state;
      pill.prepend(d);
      pill.title = (st && st.error) ? `Status unknown: ${st.error}`
        : ((st && st.message) || state).replace(/_/g, ' ');
    }

    /**
     * Show or clear a failure the operator would otherwise not see.
     *
     * This is what chunk 1's review asked for. The session page mounted the
     * settings modal with an `onOpenError` that only reached the console —
     * honest, but invisible, so a Master whose status fetch failed looked
     * exactly like a gear that does nothing.
     *
     * @param {string} [message] - The failure; omit or pass empty to clear.
     * @returns {void}
     */
    function setError(message) {
      const box = el('Error');
      if (!box) return;
      box.textContent = message || '';
      box.hidden = !message;
    }

    /**
     * Show or clear a STANDING condition — as opposed to `setError`, which
     * reports something that just failed.
     *
     * Two elements rather than one because they have different lifetimes. The
     * error line is cleared whenever the operator does something that could
     * have fixed it (opening the gear clears it), and a degraded write guard is
     * not fixed by opening the gear — folding it into `setError` would make the
     * boundary warning disappear on the next unrelated click. It takes its own
     * wrapped line for the same reason the error does: squeezed onto the end of
     * a nine-control row it would be effectively invisible.
     *
     * @param {string} [message] - The condition; omit or pass empty to clear.
     * @returns {void}
     */
    function setWarning(message) {
      const box = el('Warn');
      if (!box) return;
      box.textContent = message || '';
      box.hidden = !message;
    }

    /**
     * Paint the access toggle, the enforcement badge and the degraded warning
     * from a `/api/master/status` settings payload.
     *
     * SERVER STATE ONLY. There is exactly one Master — `MASTER_TMUX_SESSION` is
     * a single reserved tmux session and every drawer attaches the same iframe —
     * so a bar that painted from its own click would show one operator a level
     * another surface had already changed. Nothing here reads the click; `flip`
     * calls this with what the server said, both before and after.
     *
     * The `suggest` tier has no segment, and that is deliberate: #768 ratified a
     * two-segment bar as the fast path with the gear as the complete control.
     * So at `suggest` NEITHER segment is pressed and a non-interactive readout
     * names the level. An unpressed pair on its own would leave a touch operator
     * with no visible reason — `title` never appears on touch, and this install
     * is driven from a phone.
     *
     * @param {object|null} settings - `settings` from `/api/master/status`, or
     *   null when the status could not be read.
     * @returns {void}
     */
    function setAccess(settings) {
      const group = el('Access');
      const other = el('AccessOther');
      const badge = el('Enforce');
      if (!group) return;

      const level = settings ? settings.accessLevel : null;
      access = settings || null;
      paintToken(settings);

      for (const spec of TC_MASTER_ACCESS_SEGMENTS) {
        const btn = el(spec.suffix);
        if (!btn) continue;
        const on = spec.level === level;
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        btn.classList.toggle('is-on', on);
        // Unknown level → nothing to flip TO that we can describe honestly, so
        // the control is inert rather than guessing. A status we could not read
        // is not the same as a level of read-only.
        btn.disabled = !level || busy;
      }
      // PENDING, not in force. On an instructional master the level travels in
      // the regenerated identity, so a flip does not bind until the next ensure —
      // and the toggle would otherwise paint the new level as though it already
      // had. Returning to read-only is where that bites: the operator sees READ
      // pressed while the master's identity still grants write, and nothing on
      // the surface says so. State-based rather than fired after a flip, because
      // on those engines the toggle NEVER binds immediately; a permanent honest
      // note beats a control that quietly overstates.
      const pending = Boolean(settings) && settings.levelAppliesAt !== 'next-tool-call';
      group.classList.toggle('is-write', level === 'write');
      group.classList.toggle('is-pending', pending);
      group.classList.toggle('is-degraded', Boolean(settings && settings.guardDegraded));
      // The accessible name carries the LEVEL, not just the control's purpose.
      // Without it a screen-reader user at `suggest` hears two unpressed buttons
      // and no way to learn which tier is in force — and on an instructional
      // master, no way to learn that the level shown is not yet the one running.
      group.setAttribute('aria-label', level
        ? `Admin-PM access level: ${level}${pending ? ', applies when Admin-PM next starts' : ''}`
        : 'Admin-PM access level: unknown');

      if (other) {
        // "A level no segment stands for" — read off the table rather than
        // re-listing the two, so adding a segment later cannot leave the readout
        // announcing a tier the bar now has a button for.
        const named = Boolean(level) && !TC_MASTER_ACCESS_SEGMENTS.some((seg) => seg.level === level);
        other.hidden = !named;
        other.textContent = named ? String(level).toUpperCase() : '';
      }

      if (badge) {
        const tier = settings && settings.enforcement;
        badge.hidden = !tier;
        badge.textContent = tier || '';
        // The gap this closes predates #755: the badge vocabulary existed in the
        // modal only, so a Gemini Master and a Claude Master looked identical on
        // the bar — and read-only is already unenforced on the instructional
        // one. The class carries the distinction too, because colour alone is
        // not a signal every operator can catch.
        badge.classList.toggle('is-instructional', tier === 'instructional');
        badge.title = tier === 'instructional'
          ? 'This engine cannot be structurally bounded — the boundary is rules-only, carried in Admin-PM’s identity.'
          : 'A write guard reads the level on every tool call, plus permission rules regenerated on every Admin-PM start.';
      }

      // Worst-first, one line. A degraded guard outranks a pending one — "nothing
      // is enforcing" is not softened by "and it would arrive at the next start"
      // — and an unreadable status outranks nothing because there is no posture
      // to describe at all. The bare dimmed pair with no sentence was its own
      // small version of the defect this chunk is about: a control saying
      // nothing, where an operator reads "broken" or "read-only" at random.
      if (!settings) {
        setWarning('Admin-PM’s status could not be read, so its access level is unknown — the toggle is inactive until it answers.');
      } else if (settings.identityStale === true) {
        // Ranked ABOVE the guard posture on purpose. A degraded guard is a
        // boundary that is not holding; a stale identity is the Master not
        // acting on the level at all — which is the state an operator hits
        // first, and the one that reads as "the toggle did nothing" (#968).
        // The date is what makes it actionable rather than a shrug: a session
        // started weeks ago has missed every rule and scope change since.
        setWarning('NOT IN EFFECT — the running Admin-PM started before these instructions were written'
          + (settings.identityWrittenAt ? ` (${_tcShortDate(settings.identityWrittenAt)})` : '')
          + ', and reads them only at launch. Restart it to apply.');
      } else if (settings.guardDegraded) {
        const tag = TC_MASTER_GUARD_DEGRADED[settings.guardDegradedCode];
        setWarning((tag ? tag + ' — ' : '') + settings.guardDegradedReason);
      } else if (settings.identityStale === null) {
        // BELOW `guardDegraded`, deliberately. An UNKNOWN must never suppress a
        // CONFIRMED "nothing is enforcing" — the first ordering here put this
        // branch above it, so a tmux that would not answer hid a boundary that
        // was measurably absent. Unknown outranks only the healthy states.
        setWarning('Could not confirm the running Admin-PM has picked up its current instructions — tmux did not answer.');
      } else if (pending) {
        // THREE states, not two — the same split `bindsAt` and `writeWarningText`
        // make, and for the same reason. `pending` is true both when the server
        // SAID `next-ensure` and when the field is absent (payload skew), and
        // only the first of those licenses naming the mechanism. Printing the
        // instructional sentence on an absent field tells a Claude master it has
        // no write guard, which is the false claim R-6 removed from the other two
        // call sites — and this branch reintroduced it two functions away, which
        // is what "one call site is not the family" looks like in practice.
        setWarning(settings.levelAppliesAt === 'next-ensure'
          ? 'This engine carries the access level in Admin-PM’s instructions rather than a write guard, so a change here applies the next time the Admin-PM session starts.'
          : 'A change here applies the next time the Admin-PM session starts.');
      } else {
        setWarning('');
      }
    }

    /**
     * Paint "Replace token" and the notice that goes with it (#3978), from the
     * same status payload as the toggle beside it.
     *
     * The button is there only while the server says there is a token to
     * replace. A status that could not be read changes neither what is shown nor
     * what is said, since it says nothing about the token; it only makes the
     * button inert.
     *
     * @param {object|null} settings - As `setAccess`.
     * @returns {void}
     */
    function paintToken(settings) {
      const btn = el('TokenBtn');
      if (btn) {
        if (settings) btn.classList.toggle('hidden', settings.apiTokenReplaceable !== true);
        btn.disabled = !settings || busy;
      }
      if (settings) paintTokenNote(settings.apiTokenStale, settings.apiTokenReplacedAt);
    }

    /**
     * Say what a replaced token still asks of the operator.
     *
     * The condition is the server's, not the press's: a Master that was running
     * does not get the new token until it is restarted, and that is still true
     * after a reload and on the other surface. It ends with the restart. A line
     * of its own, because it is true beside any of the conditions `setWarning`
     * ranks and must not be hidden behind one of them.
     *
     * @param {boolean|null|undefined} restart - Whether the running Master has to
     *   be restarted to get the current token; `null` when nobody could tell.
     * @param {string|null} [replacedAt] - When the token was replaced.
     * @returns {void}
     */
    function paintTokenNote(restart, replacedAt) {
      const note = el('TokenNote');
      if (!note) return;
      const when = replacedAt ? ` (${_tcShortDate(replacedAt)})` : '';
      let text = '';
      if (restart === true) {
        text = `Restart needed: the API token was replaced${when} after the running Admin-PM started, so it does not `
          + 'have the new one. Until you restart it, it cannot start, stop or wrap sessions.';
      } else if (restart === null) {
        text = `The API token was replaced${when}, and tmux did not answer, so it is not known whether the running `
          + 'Admin-PM has the new one. If it was already running then, restart it.';
      } else if (tokenReplaced) {
        text = 'Token replaced. The old one no longer works.';
      }
      note.textContent = text;
      note.hidden = !text;
    }

    /**
     * Put a new API token in place of the Master's stored one (#3978).
     *
     * For a token that may have been seen. The new one is never shown, here or
     * anywhere: the Master is handed it when it starts, so a page that displayed
     * it would only make another copy to lose.
     *
     * Confirmed first, because it takes something away from the running Master:
     * its own calls are refused from this moment until it is restarted.
     *
     * The status is read back after a refusal too. An answer that was lost on the
     * way looks like one, and only the status can say that the token is replaced.
     *
     * @returns {Promise<void>}
     */
    async function replaceToken() {
      if (busy || !deps.api) return;
      busy = true;
      setBusy(true);
      try {
        setError('');
        const ask = deps.confirm || global.confirm;
        // NO CONFIRMATION MEANS NO REPLACEMENT, the fail-closed shape the write
        // grant and Kill use, for the reason stated there.
        if (typeof ask !== 'function') {
          setError('The token was not replaced: this page cannot show the confirmation that requires.');
          return;
        }
        if (!ask('Replace Admin-PM’s API token?\n\n'
          + 'The old token stops working at once. If Admin-PM is running, it does not get the new one until '
          + 'you restart it, and until then it cannot start, stop or wrap sessions.\n\n'
          + 'Its access level does not change. The new token is never shown: Admin-PM is given it '
          + 'when it starts with write access.')) return;

        const answer = await deps.api('/api/master/api-token/rotate', {
          method: 'POST',
          headers: await tcOperatorProofHeaders(deps.api),
          body: '{}'
        });
        if (answer) {
          tokenReplaced = true;
          // From the answer first, so the notice is up even if the status that
          // is read back next does not come.
          paintTokenNote(answer.restartNeeded, answer.replacedAt);
        } else {
          setError(deps.api.lastError || 'The token could not be replaced.');
        }
        await loadAccess();
      } finally {
        busy = false;
        setBusy(false);
      }
    }

    /**
     * The confirmation shown on the way IN to `write`.
     *
     * Built from the SERVER's `levelAppliesAt` rather than asserting "its next
     * tool call": that promise is the structural answer, and on an instructional
     * master the level travels in the regenerated identity, so it arrives with
     * the next ensure. The settings modal already learned this the hard way
     * (#755 chunk 2 / R-4) and reads the same field.
     *
     * Says GLOBAL, which the blast-radius wording it grew out of did not: that
     * sentence was right about reach ("every project it can reach") and silent
     * about scope, and scope is the half an operator flipping from one session's
     * drawer would guess wrong.
     *
     * @param {object} settings - `settings` from `/api/master/status`.
     * @returns {string} The confirmation text.
     */
    function writeWarningText(settings) {
      // Same three states as the modal's hint, and for the same reason: the
      // unknown case must not assert a mechanism. See `bindsAt` above.
      const binds = settings && settings.levelAppliesAt === 'next-tool-call'
        ? 'The write guard binds on Admin-PM’s next tool call. The RUNNING Admin-PM keeps the instructions it started with, so restart it or it will go on refusing writes it is now allowed to make.'
        : settings && settings.levelAppliesAt === 'next-ensure'
          ? 'It arrives the next time the Admin-PM session starts, since this engine carries the level in its instructions rather than a write guard.'
          : 'It arrives the next time the Admin-PM session starts.';
      return 'Give Admin-PM WRITE access?\n\n'
        + 'There is exactly one Admin-PM, so this changes it EVERYWHERE — every session drawer '
        + 'and the dashboard, not just this one.\n\n'
        + 'It will be able to modify files across every project it can reach, without asking you first. '
        + binds;
    }

    /**
     * Move the Master to a level, from a press on one of the segments.
     *
     * The order is the contract, and every step of it answers a way this went
     * wrong before:
     *
     * 1. **Re-fetch first.** A flip must never act on a value another surface
     *    changed. This is the dangerous half of staleness and it is closed here
     *    rather than with a poll — the dashboard has no timer and is not getting
     *    one (#98/#268 governs timer-driven lifecycle, and a repaint-on-open
     *    page needs no clock).
     * 2. **Repaint from that fetch before deciding anything.** If the bar was
     *    stale, the operator now sees the truth, and a press that has become a
     *    no-op stops there instead of re-asserting a level nobody asked for.
     * 3. **Warn only on the way IN.** Returning to read-only is always the safe
     *    direction; warning there trains the operator to click through.
     * 4. **PATCH, then read the status back.** Painting from the click is what
     *    this whole control is forbidden to do. Reading back is stronger than
     *    painting from the PATCH response: it is the only thing that can tell
     *    the operator the guard actually took the change, which is exactly the
     *    invisibility R-15 exists to remove.
     *
     * @param {string} level - The level the pressed segment stands for.
     * @returns {Promise<void>}
     */
    async function flip(level) {
      // A second press while the first is in flight would send a second PATCH
      // and paint whichever status answered last — a race whose visible symptom
      // is the toggle settling on a level nobody chose.
      if (busy || !deps.api || !deps.apiMutate) return;
      busy = true;
      setBusy(true);
      try {
        setError('');
        const fresh = await deps.api('/api/master/status');
        if (!fresh || !fresh.settings) {
          setError('Could not read Admin-PM’s current access level, so nothing was changed.');
          return;
        }
        setAccess(fresh.settings);
        if (fresh.settings.accessLevel === level) return;

        if (level === 'write') {
          const ask = deps.confirm || global.confirm;
          // NO CONFIRMATION AVAILABLE MEANS NO WRITE. The obvious spelling of
          // this — `if (typeof ask === 'function' && !ask(...)) return;` — reads
          // as "warn before granting write" and does the opposite when there is
          // nothing to warn with: the check evaluates false and the flip carries
          // straight on to fleet-wide write access, unconfirmed.
          //
          // That is this issue's recurring defect in a new costume: a bound that
          // fails OPEN while reading as though it fails closed. Chunk 2 found
          // five of them. The test for any guard here is what happens when the
          // GUARD fails, and "it proceeds with the value it was computing" is an
          // allow.
          if (typeof ask !== 'function') {
            setError('Admin-PM’s access level was not changed: this page cannot show the confirmation that granting write access requires.');
            return;
          }
          if (!ask(writeWarningText(fresh.settings))) return;
        }

        const saved = await deps.apiMutate('/api/config', 'PATCH', { master: { accessLevel: level } });
        if (!saved) {
          // The toggle is already sitting on the re-fetched truth, which is where
          // a failed change must leave it — the level did not move, so neither
          // does the control.
          setError((deps.api && deps.api.lastError) || 'The access level could not be changed.');
          return;
        }

        const after = await deps.api('/api/master/status');
        if (after && after.settings) {
          setAccess(after.settings);
        } else {
          // Saved, but unreadable. Painting the new level would be the optimistic
          // paint this control exists to avoid, and painting the old one would be
          // false — so say what is actually known and leave the control alone.
          setError('The change was saved, but Admin-PM’s state could not be read back — reopen to confirm it.');
        }
      } finally {
        busy = false;
        setBusy(false);
      }
    }

    /**
     * Disable or re-enable the segments while a flip is in flight.
     *
     * Re-derives from the last painted server state rather than blanket-enabling,
     * so a bar whose status could not be read stays inert after a failed flip
     * instead of becoming pressable because a request finished.
     *
     * @param {boolean} on - True while a flip is running.
     * @returns {void}
     */
    function setBusy(on) {
      if (on) tokenReplaced = false;
      const group = el('Access');
      if (group) group.classList.toggle('is-busy', on);
      for (const spec of TC_MASTER_ACCESS_SEGMENTS) {
        const btn = el(spec.suffix);
        if (btn) btn.disabled = on || !access || !access.accessLevel;
      }
      // Kill too. It shares the same in-flight latch, so leaving it pressable
      // meant the latch silently did the work a disabled control should be
      // doing — and the operator got no feedback that the first press was
      // still running. Unlike the segments it does not depend on a known level:
      // stopping a Master whose status could not be read is still meaningful.
      const kill = el('KillBtn');
      if (kill) kill.disabled = on;
      const launch = el('LaunchBtn');
      if (launch) launch.disabled = on;
      const token = el('TokenBtn');
      if (token) token.disabled = on || !access;
    }

    /**
     * Stop the Master session.
     *
     * The remedy the access toggle needs: a level change binds on the guard at
     * once, but the running Master reads its instructions only at launch, so it
     * has to restart before it will ACT on the new level (#968). The bar says
     * when that is true; this is the control that fixes it.
     *
     * Confirmed, because it is destructive and GLOBAL — there is exactly one
     * Master, so this stops it for every session drawer and the dashboard, not
     * just this surface. The confirmation names what is lost and what is not:
     * the Master's durable notes under `memory/` are a data directory and
     * survive; the conversation does not, which is the point of restarting.
     *
     * Repaints the ACCESS controls from server state afterwards, never from the
     * click — the same rule the toggle follows. The status line and dot are
     * painted here directly, because `loadAccess` only reaches `setAccess`; an
     * earlier version of this sentence claimed the whole bar repainted, which
     * was not true of either.
     *
     * @returns {Promise<void>}
     */
    async function killMaster() {
      if (busy || !deps.apiMutate) return;
      busy = true;
      setBusy(true);
      try {
        setError('');
        const ask = deps.confirm || global.confirm;
        // NO CONFIRMATION MEANS NO KILL. The same fail-closed shape the write
        // grant uses: a check written as `typeof ask === 'function' && !ask(...)`
        // reads as "confirm before stopping it" and stops it silently when there
        // is nothing to confirm with.
        if (typeof ask !== 'function') {
          setError('Admin-PM was not stopped: this page cannot show the confirmation that requires.');
          return;
        }
        if (!ask('Stop Admin-PM?\n\n'
          + 'There is exactly one Admin-PM, so this stops it EVERYWHERE — every session drawer and '
          + 'the dashboard.\n\n'
          + 'Its durable notes under memory/ survive. The conversation it is holding does not — '
          + 'which is what restarting it is for. Reopening the drawer starts it again.')) return;

        setWakeBlock(null);
        surfaceEl()?.querySelector?.('iframe')?._adminRaw?.stop();
        const result = await deps.apiMutate('/api/master/kill', 'POST', {});
        if (!result) {
          setError((deps.api && deps.api.lastError) || 'Admin-PM could not be stopped.');
          return;
        }
        // Worded from `killed`, not `wasRunning`, and this is DEFENSIVE rather than
        // load-bearing — said plainly because a comment claiming otherwise would
        // be the kind of false confidence this issue is about. Under the route's
        // current contract the two cannot differ in a 200: a confirmed kill is
        // `{killed: true, wasRunning: true}`, an absent master is both false, and
        // the case where they diverge — running, but tmux would not confirm — is
        // a 500 that lands in the error branch above and never reaches here.
        // Mutating this line therefore changes nothing observable, which was
        // measured, not assumed. It reads from `killed` anyway because that is
        // the field that MEANS "this call stopped it", so a future 200 carrying
        // an unconfirmed kill would word itself correctly instead of quietly.
        // The property that IS testable — a refusal never reading as a stop — is
        // pinned by 'an UNCONFIRMED kill is not reported as "Admin-PM stopped"'.
        setStatus('', result.killed ? 'Admin-PM stopped' : 'Admin-PM was not running', true);
        // From the server, not from the fact that a kill returned 200 — the same
        // discipline as the toggle. A repaint is also how the stale-identity
        // warning clears, since a fresh session reads the current instructions.
        await loadAccess();
        // #3541: strictly `result.killed === true` — not merely "the mutate
        // call succeeded" (a 200 with `killed: false` means nothing was
        // running, so nothing to report as killed), and never reached at all
        // on a decline, a refusal/null/error, or a thrown/rejected call,
        // each of which already returned or propagated above this line.
        if (result.killed === true && typeof deps.onKilled === 'function') deps.onKilled();
      } finally {
        busy = false;
        setBusy(false);
      }
    }

    /**
     * Fetch the Master's status and paint the access controls from it.
     *
     * The surfaces call this at the moments they have: the dashboard on open and
     * on ensure, the session page on its existing poll tick. Neither gets a new
     * timer.
     *
     * @returns {Promise<void>}
     */
    async function loadAccess() {
      if (!deps.api) return;
      const status = await deps.api('/api/master/status');
      setAccess(status && status.settings ? status.settings : null);
      setMedusa(status && status.medusa ? status.medusa : null);
    }

    /**
     * Paint the Medusa control from the `medusa` field of `/api/master/status`
     * (#996). Null — the status could not be read — leaves the control as it
     * was rather than painting an `off` nobody measured, the same rule
     * `setAccess(null)` follows for the segments.
     * @param {object|null} status - `medusa` from `/api/master/status`, or null.
     * @returns {void}
     */
    function setMedusa(status) {
      setWakeBlock(status?.state === 'listening' && status.wakeBlock);
      if (!status) return;
      medusa.applyStatus(status);
    }

    function setWakeBlock(block) {
      const row = doc.getElementById(deps.rootId);
      const host = tcWakeNoticeAfter(doc, row, p + 'WakeBlock');
      tcPaintWakeBlock(doc, host, block, deps.wakeTarget);
    }

    /**
     * Fetch the model's health and paint the pill.
     *
     * The bar owns this rather than each page fetching and calling `setModel`,
     * because two callers is how the dashboard and the session came to disagree
     * about everything else this chunk had to reunify. `engineId` comes from the
     * Master's own status — the Master runs one engine, and which one is a fact
     * about the Master, not about the page looking at it.
     *
     * @param {string|null} engineId - The Master's engine, or null if unknown.
     * @returns {Promise<void>}
     */
    async function loadModel(engineId) {
      if (!engineId || !deps.api) { setModel(null, null); return; }
      const data = await deps.api('/api/models/status');
      // A failed fetch is not "operational" — paint the label with an unknown
      // state rather than implying health nobody measured.
      const st = (data && data.status && data.status[engineId]) || null;
      setModel(st, engineId);
    }

    /**
     * The xterm instance behind this surface's Master terminal iframe, or
     * null when the frame isn't there or isn't attached yet (#2458).
     * @returns {object|null}
     */
    function getMasterTerm() {
      const frameId = deps.frameId || (p === 'masterPanel' ? 'masterFrame' : 'masterDrawerFrame');
      const frame = doc.getElementById(frameId);
      if (frame?._adminRaw && frame._adminRaw.inspect()?.mode !== 'input') return null;
      try {
        const win = frame && frame.contentWindow;
        return (win && (win.term || win.terminal)) || null;
      } catch (_) {
        return null; // cross-origin (webui) — nothing to paste into here
      }
    }

    /**
     * Paste clipboard text into this surface's Master terminal (#2458) — the
     * affordance the bar lacked entirely, leaving an operator whose keyboard
     * paste failed or was intercepted with no way in.
     *
     * Reads `navigator.clipboard.readText()` where the page is a secure
     * context and the API exists; everywhere else (plain HTTP over
     * Tailscale, or a browser that refused the read) falls back to a text
     * `prompt()` — the same confirmation-dialog pattern `killMaster` already
     * uses on this bar, so this surface gains no new UI primitive.
     * @returns {Promise<void>}
     */
    async function pasteToMaster() {
      const term = getMasterTerm();
      if (!term || typeof term.paste !== 'function') {
        setError('Could not paste: the Admin-PM terminal is not ready yet.');
        return;
      }
      const nav = (doc.defaultView && doc.defaultView.navigator) || global.navigator;
      if (nav && nav.clipboard && typeof nav.clipboard.readText === 'function') {
        try {
          const text = await nav.clipboard.readText();
          if (getMasterTerm() !== term) return;
          if (text) {
            term.paste(text);
            if (typeof term.focus === 'function') term.focus();
            return;
          }
        } catch (_) { /* clipboard refused — fall back to the prompt below */ }
      }
      const ask = deps.prompt || global.prompt;
      if (typeof ask !== 'function') {
        setError('Could not paste: this page cannot show the prompt it needs.');
        return;
      }
      if (getMasterTerm() !== term) return;
      const entered = ask('Paste text into the Admin-PM terminal:');
      if (entered) {
        term.paste(entered);
        if (typeof term.focus === 'function') term.focus();
      }
    }

    /**
     * The element Full screen expands: this bar's surface container, the same
     * element on both the dashboard panel and the session drawer (#2035).
     * @returns {Element|null}
     */
    function surfaceEl() {
      return doc.getElementById(deps.surfaceId || p);
    }

    /**
     * Toggle full screen on the surface. The Fullscreen API is the browser's
     * own exit affordance too (Escape, or its own chrome) — `fullscreenchange`
     * below is what keeps the button in sync with an exit this function did
     * not cause.
     * @returns {void}
     */
    function toggleFullscreen() {
      const surface = surfaceEl();
      if (!surface) return;
      if (doc.fullscreenElement === surface) {
        if (doc.exitFullscreen) doc.exitFullscreen();
      } else if (surface.requestFullscreen) {
        surface.requestFullscreen();
      }
    }

    /**
     * Repaint the Full screen button from the document's actual fullscreen
     * state — never from which way the button itself last toggled it, so an
     * Escape-key exit (never routed through {@link toggleFullscreen}) is still
     * reflected.
     * @returns {void}
     */
    function syncFullscreenButton() {
      const btn = el('FullscreenBtn');
      if (!btn) return;
      const isFull = doc.fullscreenElement === surfaceEl();
      btn.setAttribute('aria-pressed', String(isFull));
      btn.title = isFull ? 'Exit full screen' : 'Expand the Admin-PM terminal to fill the screen';
    }

    /**
     * Open the Master terminal in its own window, attached to the same tmux
     * session: the popout page is ALWAYS the root dashboard (`/?master=popout`)
     * on this origin, whose own `public/ui.js` reads that param to open
     * straight onto the Master surface (#2035) — never the current page's own
     * path, which this bar also mounts on `/session/...`; that page has no
     * `?master=popout` handling of its own, and would just load normally with
     * an unused param. Detaching this way — a window the operator closes like
     * any other tab — does not stop the Master session; only Kill does.
     * @returns {void}
     */
    function openPopout() {
      if (deps.openPopout) { deps.openPopout(); return; }
      const win = doc.defaultView || global;
      if (!win.open) return;
      const url = new win.URL('/?master=popout', win.location.href);
      win.open(url.toString(), 'tc-master-popout', 'width=820,height=600');
    }

    return {
      mount, setStatus, setModel, setError, setWarning, setAccess, setMedusa, loadAccess, loadModel,
      setWakeBlock, killMaster, paste: pasteToMaster, medusa, toggleFullscreen, openPopout
    };
  }

  /**
   * Markup for the Advisor control bar (#2819, expanded #2874) — deliberately
   * small next to `tcMasterControlBarMarkup`: no access-level toggle (the
   * Advisor has exactly one tier, always zero-privilege), no Medusa control,
   * no upload/wrap pending states. Settings render inline in a collapsible
   * strip rather than a separate modal (`tcMasterSettingsMarkup`/
   * `tcCreateMasterSettings` is ~600 lines of access-tier/project-scoping
   * concepts the Advisor has none of) — the strip grew to cover the Discord
   * advisory-channel fields (#2817-A) too rather than spinning up a second
   * settings surface for them; `tcCreateMasterSettings`' own modal links here
   * instead of duplicating the fields.
   * @param {string} p - Id prefix.
   * @returns {string}
   */
  function tcAdvisorControlBarMarkup(p) {
    return `
      <span class="master-dot" id="${p}Dot" aria-hidden="true"></span>
      <span class="master-status-text" id="${p}StatusText"></span>
      <span class="master-bar-model" id="${p}Model" hidden></span>
      <span class="master-bar-spacer"></span>
      <button type="button" class="banner-btn" id="${p}FullscreenBtn" aria-pressed="false"
              aria-label="Full screen" title="Expand the Advisor terminal to fill the screen">&#x26F6;</button>
      <button class="banner-btn" id="${p}SettingsBtn" aria-expanded="false" aria-controls="${p}SettingsStrip"
              aria-label="Advisor settings" title="Advisor settings">&#9881;</button>
      <button type="button" class="banner-btn btn-launch hidden" id="${p}LaunchBtn"
              title="Start a fresh Advisor session. Its sandbox survives; the conversation does not.">Launch</button>
      <button type="button" class="banner-btn btn-kill" id="${p}KillBtn"
              title="Stop the Advisor session. Its sandbox survives; the conversation does not.">Kill</button>
      <span class="master-bar-error" id="${p}Error" role="status" hidden></span>
      <div class="advisor-settings-strip hidden" id="${p}SettingsStrip">
        <label class="advisor-settings-field">Engine
          <select id="${p}EngineSelect"></select>
        </label>
        <label class="advisor-settings-field">Model
          <input type="text" id="${p}ModelInput" placeholder="(engine default)" autocomplete="off" list="${p}ModelPresetList">
          <datalist id="${p}ModelPresetList">
            <option value="claude-haiku-4-5">
            <option value="haiku">
            <option value="claude-sonnet-4-6">
            <option value="sonnet">
            <option value="grok-4.7">
            <option value="gpt-5.4-mini">
          </datalist>
        </label>
        <label class="advisor-settings-check">
          <input type="checkbox" id="${p}AutoStart"> Auto-start with the server
        </label>
        <div class="advisor-settings-divider" role="separator" aria-label="Discord advisory channel settings"></div>
        <label class="advisor-settings-check">
          <input type="checkbox" id="${p}AdvisoryEnabled"> Advisory enabled (#ai-to-ai-chatroom)
        </label>
        <label class="advisor-settings-field">Advisory channel ID
          <input type="text" id="${p}AdvisoryChannelId" placeholder="Discord channel snowflake" autocomplete="off">
        </label>
        <label class="advisor-settings-field">Allowlisted peer/bot author IDs
          <input type="text" id="${p}AdvisoryAuthorIds" placeholder="comma-separated snowflakes" autocomplete="off">
        </label>
        <label class="advisor-settings-check">
          <input type="checkbox" id="${p}AdvisoryRequireMention"> Require @mention / reply
        </label>
        <label class="advisor-settings-field">Max consecutive AI turns
          <input type="number" id="${p}AdvisoryMaxTurns" min="0" step="1" placeholder="6">
        </label>
        <button type="button" class="btn btn-small hidden" id="${p}ResetLoopPauseBtn"
                title="Clear the advisory anti-loop pause without posting in the advisory channel">Reset loop pause</button>
        <button type="button" class="btn btn-small" id="${p}SaveSettingsBtn">Save</button>
        <span class="advisor-settings-saved hidden" id="${p}SettingsSaved" role="status">Saved</span>
      </div>`;
  }

  /**
   * Create an Advisor control bar bound to one surface (#2819). Mirrors
   * {@link tcCreateMasterControlBar}'s mount/idempotency/fullscreen pattern,
   * trimmed to what the Advisor actually has: no access tiers to toggle, no
   * Paste/Popout (not in #2819's own acceptance), no `onRetry` split from
   * Launch — Launch itself IS the retry action when down.
   *
   * @param {object} deps
   * @param {Document} deps.doc - The page document.
   * @param {string} deps.rootId - Id of the element to render into.
   * @param {string} deps.prefix - Id prefix for this surface's controls.
   * @param {Function} [deps.onLaunch] - Called when Launch is pressed.
   * @param {Function} [deps.apiMutate] - `(path, method, body)` — required
   *   for Kill and Save; without it those controls are inert.
   * @param {Function} [deps.api] - `(path)` GET — required for the model
   *   pill and the settings strip's engine list; without it both stay empty.
   * @param {Function} [deps.esc] - HTML-escapes text for the engine options.
   * @param {Function} [deps.confirm] - Confirmation prompt; defaults to the
   *   window's, same reasoning as the Master bar's Kill.
   * @param {string} [deps.frameId] - Unused directly here (no Paste), kept
   *   for signature symmetry with the Master bar's deps shape.
   * @param {string} [deps.surfaceId] - Id of the element Full screen expands.
   *   Defaults to `deps.prefix` — true for both surfaces this bar mounts on
   *   (`advisorPanel`, `advisorDrawer`), each the id of its own container.
   * @param {Function} [deps.onKilled] - #3541: called with no arguments once
   *   `killAdvisor` confirms an affirmative kill (`result.killed === true`) —
   *   same contract as `tcCreateMasterControlBar`'s own `deps.onKilled`.
   * @returns {{mount: Function, setStatus: Function, setModel: Function,
   *            setError: Function, loadModel: Function, loadSettings: Function,
   *            openSettingsStrip: Function, killAdvisor: Function, toggleFullscreen: Function}}
   */
  function tcCreateAdvisorControlBar(deps) {
    const doc = deps.doc || global.document;
    const p = deps.prefix;
    let bound = false;
    let busy = false;
    // Whether the LAST `GET /api/bridge/operator/status` actually succeeded
    // (#2874 PRR-A I-Gate Round 1): a failed read must not let Save re-send
    // the strip's now-defaulted advisory fields as if they were a real
    // configuration change -- that would disable a live advisory channel on
    // a transient read failure, with no operator edit behind it at all.
    let advisoryLoaded = false;

    const el = (suffix) => doc.getElementById(p + suffix);

    /**
     * Render into the root, and bind once. Same idempotency rule as the
     * Master bar's `mount`: a page may mount at load and again when
     * something opens the surface, and a second render would orphan the
     * first's listeners.
     * @returns {boolean} True when the bar is present after this call.
     */
    function mount() {
      const root = doc.getElementById(deps.rootId);
      if (!root) return false;
      if (!el('SettingsBtn')) root.innerHTML = tcAdvisorControlBarMarkup(p);
      if (bound) return true;
      bound = true;
      const kill = el('KillBtn');
      if (kill) kill.addEventListener('click', killAdvisor);
      const launch = el('LaunchBtn');
      if (launch && deps.onLaunch) launch.addEventListener('click', deps.onLaunch);
      const settingsBtn = el('SettingsBtn');
      if (settingsBtn) settingsBtn.addEventListener('click', toggleSettingsStrip);
      const save = el('SaveSettingsBtn');
      if (save) save.addEventListener('click', saveSettings);
      const resetLoop = el('ResetLoopPauseBtn');
      if (resetLoop) resetLoop.addEventListener('click', resetLoopPause);
      const fullscreenBtn = el('FullscreenBtn');
      if (fullscreenBtn) {
        if (!surfaceEl() || !surfaceEl().requestFullscreen) fullscreenBtn.hidden = true;
        else fullscreenBtn.addEventListener('click', toggleFullscreen);
      }
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('fullscreenchange', syncFullscreenButton);
      }
      setStatus('', 'Advisor · checking…', false);
      setError('');
      setModel(null, null);
      // Established in code rather than left to the markup's own `hidden`
      // class, same rule the rest of `mount()` follows: one source for the
      // resting state instead of a string in the template and a second in
      // the first paint.
      const strip = el('SettingsStrip');
      if (strip) strip.classList.add('hidden');
      if (settingsBtn) settingsBtn.setAttribute('aria-expanded', 'false');
      return true;
    }

    /**
     * Paint the status dot, its text, and the Launch/Kill visibility.
     * @param {string} status - 'live' | 'pending' | 'down' | '' (unknown).
     * @param {string} [text] - Status line.
     * @returns {void}
     */
    function setStatus(status, text) {
      const dot = el('Dot');
      if (dot) {
        dot.classList.remove('live', 'pending', 'down');
        if (status) dot.classList.add(status);
      }
      const t = el('StatusText');
      if (t && text !== undefined) t.textContent = text;
      const kill = el('KillBtn');
      const launch = el('LaunchBtn');
      if (kill && launch) {
        if (status === 'down') {
          kill.classList.add('hidden');
          launch.classList.remove('hidden');
        } else if (status === 'live' || status === '') {
          kill.classList.remove('hidden');
          launch.classList.add('hidden');
        }
      }
    }

    /**
     * Paint the model pill from a `/api/models/status` entry — same
     * component, same contract as {@link tcCreateMasterControlBar}'s
     * `setModel`.
     * @param {{status?: string, message?: string, error?: string}|null} st
     * @param {string} [label] - Model name to show.
     * @returns {void}
     */
    function setModel(st, label) {
      const pill = el('Model');
      if (!pill) return;
      if (!label) { pill.hidden = true; return; }
      pill.hidden = false;
      pill.className = pill.className.replace(/\bengine-pill-\S+/g, '').trim();
      const state = (st && st.status) || 'unknown';
      if (state !== 'operational') pill.classList.add('engine-pill-' + state);
      pill.textContent = label;
      const d = doc.createElement('span');
      d.className = 'engine-status-dot engine-status-' + state;
      pill.prepend(d);
      pill.title = (st && st.error) ? `Status unknown: ${st.error}`
        : ((st && st.message) || state).replace(/_/g, ' ');
    }

    /**
     * Show or clear a failure the operator would otherwise not see.
     * @param {string} [message] - The failure; omit or pass empty to clear.
     * @returns {void}
     */
    function setError(message) {
      const box = el('Error');
      if (!box) return;
      box.textContent = message || '';
      box.hidden = !message;
    }

    /**
     * Fetch the model's health and paint the pill — mirrors the Master bar's
     * `loadModel`, same `/api/models/status` endpoint (not Master-specific).
     * @param {string|null} engineId - The Advisor's configured engine, or null.
     * @returns {Promise<void>}
     */
    async function loadModel(engineId) {
      if (!engineId || !deps.api) { setModel(null, null); return; }
      const data = await deps.api('/api/models/status');
      const st = (data && data.status && data.status[engineId]) || null;
      setModel(st, engineId);
    }

    /**
     * Stop the Advisor session. Confirmed, because it is destructive and
     * GLOBAL — there is exactly one Advisor, so this stops it for every
     * session drawer and the dashboard, not just this surface. Mirrors
     * `killMaster`'s confirm-then-mutate-then-repaint shape.
     * @returns {Promise<void>}
     */
    async function killAdvisor() {
      if (busy || !deps.apiMutate) return;
      busy = true;
      const kill = el('KillBtn');
      if (kill) kill.disabled = true;
      try {
        setError('');
        const ask = deps.confirm || global.confirm;
        if (typeof ask !== 'function') {
          setError('The Advisor was not stopped: this page cannot show the confirmation that requires.');
          return;
        }
        if (!ask('Stop the Advisor?\n\n'
          + 'There is exactly one Advisor, so this stops it EVERYWHERE — every session drawer and '
          + 'the dashboard.\n\n'
          + 'Its sandbox under advisor-sandbox/ survives. The conversation it is holding does not — '
          + 'which is what restarting it is for. Launch starts it again.')) return;
        surfaceEl()?.querySelector?.('iframe')?._adminRaw?.stop();
        const result = await deps.apiMutate('/api/advisor/kill', 'POST', {});
        if (!result) {
          setError((deps.api && deps.api.lastError) || 'The Advisor could not be stopped.');
          return;
        }
        setStatus('', result.killed ? 'Advisor stopped' : 'Advisor was not running');
        // #3541: same contract as the Master bar's own onKilled above —
        // strictly `result.killed === true`, never reached on a decline, a
        // refusal/null/error, or a thrown/rejected call.
        if (result.killed === true && typeof deps.onKilled === 'function') deps.onKilled();
      } finally {
        busy = false;
        if (kill) kill.disabled = false;
      }
    }

    /**
     * Toggle the inline settings strip. Loads the engine list + the stored
     * settings on each open, same "no stale state behind a reopened control"
     * rule the Master settings modal follows, minus the modal.
     * @returns {Promise<void>}
     */
    async function toggleSettingsStrip() {
      const strip = el('SettingsStrip');
      const btn = el('SettingsBtn');
      if (!strip || !btn) return;
      const opening = strip.classList.contains('hidden');
      strip.classList.toggle('hidden', !opening);
      btn.setAttribute('aria-expanded', String(opening));
      if (opening) await loadSettings();
    }

    /**
     * Expand the strip if it is not already open, loading it the same way
     * the gear does (#2874) — for the Master Settings modal's cross-link,
     * which must not re-collapse a strip the operator already had open.
     * @returns {Promise<void>}
     */
    async function openSettingsStrip() {
      const strip = el('SettingsStrip');
      if (strip && strip.classList.contains('hidden')) await toggleSettingsStrip();
    }

    /**
     * Populate the engine select from `GET /api/engines` (installed
     * engines, not Advisor-specific) and the current values from
     * `GET /api/advisor/settings`. An engine not actually verified
     * read-only for the Advisor is still offered here — refused honestly at
     * Launch, per `lib/advisor.js#_resolveAdvisorEngineId`'s own "honest
     * failure, not a silent gap" design, rather than this picker trying to
     * duplicate that server-side verification list.
     * @returns {Promise<void>}
     */
    async function loadSettings() {
      const sel = el('EngineSelect');
      const modelInput = el('ModelInput');
      const autoStart = el('AutoStart');
      if (!deps.api) return;
      const [engineData, settings, bridgeStatus] = await Promise.all([
        deps.api('/api/engines'),
        deps.api('/api/advisor/settings'),
        deps.api('/api/bridge/operator/status')
      ]);
      if (sel) {
        const list = ((engineData && engineData.engines) || []).filter((e) => e && e.available);
        const escFn = deps.esc || ((s) => s);
        sel.innerHTML = '<option value="">(default)</option>'
          + list.map((e) => `<option value="${escFn(e.id)}">${escFn(e.name || e.id)}</option>`).join('');
      }
      if (sel) sel.value = (settings && settings.engine) || '';
      if (modelInput) modelInput.value = (settings && settings.model) || '';
      if (autoStart) autoStart.checked = Boolean(settings && settings.autoStart);
      paintAdvisorySettings(bridgeStatus);
    }

    /**
     * Paint the Discord advisory-channel fields (#2874) from
     * `GET /api/bridge/operator/status`'s `allowlist` plus its
     * `advisoryLoopPaused` reading. Called on every strip open, same "no
     * stale state behind a reopened control" rule {@link loadSettings}
     * already follows for the engine/model fields.
     * @param {{allowlist: (object|null), advisoryLoopPaused: boolean}|null} bridgeStatus
     *   - `GET /api/bridge/operator/status`'s response body, or null on failure.
     * @returns {void}
     */
    function paintAdvisorySettings(bridgeStatus) {
      // #3524 (Arc Gate 0 Co-Sign A-V6812-G0-LA-R1): `Boolean(bridgeStatus)`
      // alone is not enough -- `gateway.allowlist()` answers `null` until the
      // bridge's own author/space/channel allowlist is pinned, even when
      // advisory values (channel, authors, caps, topics) are already stored.
      // A read that SUCCEEDED but carries no allowlist object must be
      // treated the same as a failed read for painting and saving purposes:
      // `advisoryLoaded` only goes true when the allowlist is a real,
      // non-array object -- `typeof [] === 'object'` is true in JS, so
      // `Array.isArray` must be excluded explicitly (PRR-A Round 1 HOLD) or
      // a malformed `allowlist: []` response would pass as loaded.
      const allow = bridgeStatus && bridgeStatus.allowlist;
      const hasAllowlist = allow !== null && allow !== undefined && typeof allow === 'object' && !Array.isArray(allow);
      advisoryLoaded = Boolean(bridgeStatus) && hasAllowlist;
      // A failed read paints NOTHING -- leaving the fields exactly as they
      // were (stale from an earlier successful load, or empty at first
      // mount) is safer than painting disabled/empty defaults that
      // `saveAdvisorySettings` could then send as a real configuration
      // change. `advisoryLoaded` is what actually gates that send; this
      // early return just keeps the strip from lying about what is stored.
      if (!bridgeStatus) return;
      // Unlike a genuinely failed status read (silent here; surfaced only if
      // Save is attempted, per the comment above), an `allowlist: null`
      // read is reachable on every ordinary cold load before the bridge is
      // fully paired -- not a transient failure -- so it is shown
      // immediately rather than left for Save to discover. Preserves
      // whatever the fields last showed; paints nothing new from this read.
      if (!hasAllowlist) {
        setError('The advisory settings cannot be read back until the bridge\'s own allowlist (operator, server '
          + 'and channel) is set, so nothing shown here was changed and Save stays off.');
        return;
      }
      setError('');
      const enabled = el('AdvisoryEnabled');
      const channelId = el('AdvisoryChannelId');
      const authorIds = el('AdvisoryAuthorIds');
      const requireMention = el('AdvisoryRequireMention');
      const maxTurns = el('AdvisoryMaxTurns');
      const resetBtn = el('ResetLoopPauseBtn');
      if (enabled) enabled.checked = Boolean(allow && allow.advisoryEnabled);
      if (channelId) channelId.value = (allow && allow.advisoryChannelId) || '';
      if (authorIds) authorIds.value = ((allow && allow.advisoryAuthorIds) || []).join(',');
      if (requireMention) requireMention.checked = allow ? Boolean(allow.advisoryRequireMention) : true;
      if (maxTurns) maxTurns.value = String((allow && Number.isInteger(allow.advisoryMaxConsecutiveTurns)) ? allow.advisoryMaxConsecutiveTurns : 6);
      if (resetBtn) resetBtn.classList.toggle('hidden', !(bridgeStatus && bridgeStatus.advisoryLoopPaused));
    }

    /**
     * Save the settings strip's current values: `POST /api/advisor/settings`
     * for engine/model/autoStart, and `POST /api/bridge/operator/advisory-allowlist`
     * (#2874) for the Discord advisory-channel fields, as one Save action.
     * The advisory write is sent even when the fields are unchanged from
     * what they loaded with — the same "re-send everything shown" rule the
     * engine/model save already follows, and that route treats an
     * unchanged write as a harmless no-op.
     * @returns {Promise<void>}
     */
    async function saveSettings() {
      if (!deps.apiMutate) return;
      const sel = el('EngineSelect');
      const modelInput = el('ModelInput');
      const autoStart = el('AutoStart');
      const saved = el('SettingsSaved');
      const body = {
        engine: (sel && sel.value) || null,
        model: (modelInput && modelInput.value.trim()) || null,
        autoStart: Boolean(autoStart && autoStart.checked)
      };
      const result = await deps.apiMutate('/api/advisor/settings', 'POST', body);
      if (!result) {
        setError((deps.api && deps.api.lastError) || 'Could not save the Advisor settings.');
        return;
      }
      const advisoryResult = await saveAdvisorySettings();
      if (!advisoryResult) return;
      setError('');
      if (saved) {
        saved.classList.remove('hidden');
        global.setTimeout(() => saved.classList.add('hidden'), 2000);
      }
    }

    /**
     * Save the Discord advisory-channel fields via
     * `POST /api/bridge/operator/advisory-allowlist` (#2874). Split out of
     * {@link saveSettings} so {@link resetLoopPause} can repaint the
     * strip's Reset button from the same response shape without
     * re-sending the engine/model fields.
     *
     * Refuses to send when the last `GET /api/bridge/operator/status` read
     * failed (PRR-A I-Gate Round 1, #2892): the strip's fields are then
     * whatever they were before that failed read (per
     * {@link paintAdvisorySettings}'s own refusal to paint on failure),
     * never a trustworthy snapshot of what is actually stored, and sending
     * them anyway is how a transient status-read failure would silently
     * disable a live advisory channel with no operator edit behind it.
     * @returns {Promise<boolean>} True on success, or when there is
     *   nothing to send; false leaves `setError` already called with the
     *   failure.
     */
    async function saveAdvisorySettings() {
      const enabled = el('AdvisoryEnabled');
      const channelId = el('AdvisoryChannelId');
      const authorIds = el('AdvisoryAuthorIds');
      const requireMention = el('AdvisoryRequireMention');
      const maxTurns = el('AdvisoryMaxTurns');
      if (!enabled && !channelId && !authorIds && !requireMention && !maxTurns) return true;
      if (!advisoryLoaded) {
        setError('Could not save the Discord advisory settings: the last status read failed, so nothing shown here is safe to re-send.');
        return false;
      }
      const body = {
        advisoryEnabled: Boolean(enabled && enabled.checked),
        advisoryChannelId: (channelId && channelId.value.trim()) || null,
        advisoryAuthorIds: ((authorIds && authorIds.value) || '').split(',').map((s) => s.trim()).filter(Boolean),
        advisoryRequireMention: Boolean(requireMention && requireMention.checked),
        advisoryMaxConsecutiveTurns: (maxTurns && maxTurns.value !== '') ? Number(maxTurns.value) : 6
      };
      const result = await deps.apiMutate('/api/bridge/operator/advisory-allowlist', 'POST', body);
      if (!result) {
        setError((deps.api && deps.api.lastError) || 'Could not save the Discord advisory settings.');
        return false;
      }
      return true;
    }

    /**
     * Clear the advisory anti-loop pause via
     * `POST /api/bridge/operator/advisory-loop-reset` (#2874) and repaint
     * the strip so the Reset button hides once the pause is actually gone.
     * @returns {Promise<void>}
     */
    async function resetLoopPause() {
      if (!deps.apiMutate) return;
      const result = await deps.apiMutate('/api/bridge/operator/advisory-loop-reset', 'POST', {});
      if (!result) {
        setError((deps.api && deps.api.lastError) || 'Could not reset the advisory loop pause.');
        return;
      }
      setError('');
      if (deps.api) paintAdvisorySettings(await deps.api('/api/bridge/operator/status'));
    }

    /**
     * The element Full screen expands — this bar's surface container, the
     * same element on both the dashboard panel and the session drawer.
     * @returns {Element|null}
     */
    function surfaceEl() {
      return doc.getElementById(deps.surfaceId || p);
    }

    /** @returns {void} */
    function toggleFullscreen() {
      const surface = surfaceEl();
      if (!surface) return;
      if (doc.fullscreenElement === surface) {
        if (doc.exitFullscreen) doc.exitFullscreen();
      } else if (surface.requestFullscreen) {
        surface.requestFullscreen();
      }
    }

    /** @returns {void} */
    function syncFullscreenButton() {
      const btn = el('FullscreenBtn');
      if (!btn) return;
      const isFull = doc.fullscreenElement === surfaceEl();
      btn.setAttribute('aria-pressed', String(isFull));
      btn.title = isFull ? 'Exit full screen' : 'Expand the Advisor terminal to fill the screen';
    }

    return { mount, setStatus, setModel, setError, loadModel, loadSettings, openSettingsStrip, killAdvisor, toggleFullscreen };
  }

  /**
   * CSS class for one startup-rule delivery outcome in the deliveries panel.
   *
   * A named function rather than a ternary inline in the panel's template so a
   * test can drive it over the ledger's whole vocabulary: this map went a full
   * release with `unverified` handled and every other value falling through to
   * an unstyled string, and a value it has not been taught renders as text that
   * reads like a pass.
   *
   * The default is therefore `warn`, not blank. The ledger's only worth is that
   * its rows can be trusted as evidence; a row nobody classified is not
   * evidence of success, and `written` (#1063) — shards on disk, engine hook
   * never confirmed — is precisely the row that used to render green.
   *
   * @param {string} outcome - A `session_rule_deliveries.outcome` value.
   * @returns {string} A `rules-status-*` class, or '' for the one outcome that
   *   is genuinely neutral (`no-rules`: nothing was owed).
   */
  function tcDeliveryOutcomeClass(outcome) {
    if (outcome === 'delivered') return 'rules-status-ok';
    if (outcome === 'skipped') return 'rules-status-err';
    if (outcome === 'no-rules') return '';
    return 'rules-status-warn';
  }

  /**
   * CSS class for one launch sequence's readiness, in the readiness panel.
   *
   * A named function beside `tcDeliveryOutcomeClass`, and for the same reason:
   * the default must be the cautious one. A sequence that has not attested is
   * not a pass, and a sequence whose window has passed is the one the operator
   * opened this panel to find.
   *
   * @param {{readyAt: (string|null), unreadyAt: (string|null), applicability: string}} sequence -
   *   A row from `GET /api/launch-sequences`.
   * @returns {string} A `rules-status-*` class, or '' while the launch is still
   *   inside its window, where nothing is owed yet.
   */
  function tcLaunchReadinessClass(sequence) {
    if (!sequence) return 'rules-status-warn';
    if (sequence.applicability === 'not-applicable') return '';
    if (sequence.readyAt) return 'rules-status-ok';
    if (sequence.unreadyAt) return 'rules-status-err';
    return '';
  }

  /**
   * The launch modes an engine will actually run, in declaration order.
   *
   * Every browser surface that offers a launch mode reads this: the landing
   * page's per-launch picker and the gate that decides to open it, the settings
   * modal's default-mode dropdown, and the create flow's Launch Posture. They
   * are one question, and a surface that answers it differently offers the
   * operator a mode another surface will not accept.
   *
   * `disabled !== true` rather than `!disabled`, matching the server's
   * `honorsLaunchMode` (`lib/engines.js`): the two are the same predicate on
   * either side of a process boundary that cannot be bridged — `public/` runs
   * in a browser, `lib/` is CommonJS, and this project has no build step.
   * `test/launch-mode-picker.test.js` asserts the two agree over every bundled
   * profile, so the copy stays a boundary instead of drifting into a variant.
   *
   * @param {object|null} engine - Engine object or profile with `launchModes`
   * @returns {Array<[string, object]>} Honored `[key, mode]` pairs
   */
  function tcHonoredLaunchModes(engine) {
    const modes = engine && engine.launchModes;
    if (!modes) return [];
    return Object.entries(modes).filter(([, mode]) => mode && mode.disabled !== true);
  }

  /**
   * The engine profile a settings surface hands the disposition, for the id the
   * dropdown currently names.
   *
   * `state.engines` is the picker roster and drops connection-backed ids
   * (`openclaw:<connId>`), so an OpenClaw project finds nothing there — while
   * the server resolves the base profile and answers from its capabilities. The
   * project's own enriched engine carries those capabilities, so it is the
   * fallback, but only while the dropdown still names it: once the operator
   * picks a different engine it describes a different one.
   *
   * One owner because this is the input that decides whether a control prints
   * "TangleClaw has no profile for this engine" — the false sentence the whole
   * disposition exists to prevent. Written out at each surface, the next engine
   * family whose ids the roster omits has to be remembered separately at each.
   *
   * **It owns the surfaces that feed a disposition, which is not every profile
   * lookup in the settings modal.** `renderLaunchModeSettings` and
   * `doSaveSettings`'s bypass-hidden guard still read `state.engines` directly
   * and are not handed the project's own engine at all — so a connection-backed
   * OpenClaw project resolves to nothing there and loses its launch-mode
   * section entirely. That is a real defect and a separate one (#1264): routing
   * it through here changes what those surfaces render, which is a behavior
   * change owing its own verification rather than a side effect of this
   * extraction.
   *
   * @param {Array<object>|null} roster - `state.engines`.
   * @param {string} engineId - The engine dropdown's current value.
   * @param {object|null} projectEngine - The project's own enriched engine.
   * @returns {object|null} The profile, or null when nothing was read for it.
   */
  function tcResolveEngineProfile(roster, engineId, projectEngine) {
    const found = (roster || []).find((e) => e.id === engineId);
    if (found) return found;
    return projectEngine && projectEngine.id === engineId ? projectEngine : null;
  }

  /**
   * Fold `GET /api/projects`'s hoisted `engines` map back into each row's
   * `engine` (#4075), so every reader of a row -- `tcSettingDisposition`, the
   * generated-config row, `tcResolveEngineProfile`'s per-project fallback for
   * a connection-backed OpenClaw engine the roster omits -- sees the same
   * enriched engine it always did. The server sends each engine's client
   * payload once (86% of every whole row before) and the row keeps only its
   * identity, `available` and `pluginGoverned`; the row's own fields win over
   * the map's, so `pluginGoverned`, a fact about the directory and not the
   * engine, is never overwritten by a shared value.
   *
   * Idempotent and total: a body with no `engines` (an older server, a public
   * caller's projection, a row whose engine is absent from the map) comes
   * back as it was, and the body itself is returned so a call site can wrap
   * its fetch in place.
   *
   * @param {object|null|undefined} body - The parsed `GET /api/projects` body.
   * @returns {object|null|undefined} The same body, its rows hydrated.
   */
  function tcHydrateProjectEngines(body) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.projects)) return body;
    const map = body.engines && typeof body.engines === 'object' ? body.engines : null;
    if (!map) return body;
    for (const row of body.projects) {
      const engine = row && row.engine;
      if (!engine || typeof engine !== 'object' || typeof engine.id !== 'string') continue;
      const shared = Object.prototype.hasOwnProperty.call(map, engine.id) ? map[engine.id] : null;
      if (!shared || typeof shared !== 'object') continue;
      row.engine = { ...shared, ...engine };
    }
    return body;
  }

  /**
   * The shipped defaults the disposition compares a stored value against.
   *
   * Restated from `lib/project-config.js` (`DEFAULT_PROJECT_CONFIG`) for the
   * same reason the predicate below is restated: `public/` runs in a browser
   * and this project has no build step. `test/setting-disposition.test.js`
   * asserts each entry equals the shipped default it names, so a changed
   * default fails rather than silently making the browser call a real choice a
   * default (or the reverse).
   */
  const TC_SETTING_DEFAULTS = {
    silentPrime: true,
    defaultLaunchMode: 'default',
    evalAuditMode: false,
    featureIndexEnabled: false,
    projectMapEnabled: false,
    generatedConfig: false,
    medusaWake: false,
    subagentParallelizationEnabled: false,
    // Placeholder — mirrors the server's `startupRules.shippedDefault`
    // (#1269). No stored value answers this row; see `tcSettingDisposition`.
    startupRules: true
  };

  /**
   * The `rules.extensions` values the product ships, restated from
   * `lib/project-config.js` for the same reason `TC_SETTING_DEFAULTS` is. The
   * generated-config row derives its provenance by comparing the project's
   * rules against these, so a default that changes on one side only would
   * reclassify a real choice as a default in the browser and not the server.
   * `test/setting-disposition.test.js` asserts this equals what ships.
   */
  const TC_SETTING_RULE_DEFAULTS = {
    identitySentry: false,
    docsParity: false,
    decisionFramework: false,
    loggingLevel: 'info',
    zeroDebtProtocol: false,
    independentCritic: false,
    adversarialTesting: false
  };

  /**
   * The index file each half-engine-gated toggle maintains. Membership is also
   * the flag for "this setting is never gated outright, only caveated" — the
   * browser half of a server row that declares `caveat` and no `applies`.
   */
  const TC_SETTING_CAVEAT_FILES = {
    featureIndexEnabled: 'FEATURES.md',
    projectMapEnabled: 'PROJECT-MAP.md'
  };

  /**
   * How a setting's value is read out of a project config, where it is not
   * simply `config[setting]`. `evalAuditMode` holds its flag inside an object
   * of tunables, and provenance is a scalar comparison — an object is never
   * `!==`-equal to its own default. Mirrors the server table's `read`.
   */
  const TC_SETTING_READERS = {
    evalAuditMode: (cfg) => (cfg && cfg.evalAuditMode ? cfg.evalAuditMode.enabled : undefined),
    // A rules block has no single stored scalar, so the generated-config row
    // compares per key against what ships. Mirrors the server's
    // `_rulesCustomized`; `rules.core` is not consulted there either, because a
    // core rule cannot be disabled and so can never be a choice.
    generatedConfig: (cfg) => {
      const stored = cfg && cfg.rules && cfg.rules.extensions;
      if (!stored || typeof stored !== 'object') return false;
      return Object.keys(stored).some((rule) => stored[rule] !== TC_SETTING_RULE_DEFAULTS[rule]);
    }
  };

  /**
   * What a Project Settings save sends for the provenance line (#1885), or
   * null when the operator changed neither half of it.
   *
   * Only the half that changed is sent, and the server merges it over what is
   * stored. So an unrelated save never writes the setting, and flipping the
   * toggle never resends a stored template: one hand-edited into something
   * the API refuses would otherwise fail the whole save for a change the
   * operator did not make. A blank field is sent as null, the reset to the
   * default template.
   *
   * @param {{enabled?: boolean, template?: (string|null)}|null} stored - `project.provenanceWatermark` as the modal received it.
   * @param {boolean} enabled - The toggle now.
   * @param {string} templateText - The line field now.
   * @returns {{enabled?: boolean, template?: (string|null)}|null}
   */
  function tcProvenancePatch(stored, enabled, templateText) {
    const storedEnabled = Boolean(stored && stored.enabled === true);
    const storedTemplate = (stored && typeof stored.template === 'string' && stored.template.trim()) || null;
    const template = (typeof templateText === 'string' && templateText.trim()) || null;
    const patch = {};
    if (enabled !== storedEnabled) patch.enabled = enabled;
    if (template !== storedTemplate) patch.template = template;
    return Object.keys(patch).length > 0 ? patch : null;
  }

  /**
   * The default launch mode the settings modal shows once its engine dropdown
   * names `engineId`.
   *
   * A launch mode is a choice about one engine: `bypassPermissions` is a key
   * three engines define and each means something different by it. So moving
   * the dropdown to another engine shows that engine's warning-free `default`,
   * never the previous engine's selection, and moving it back shows what the
   * project has stored. The server applies the same rule on save
   * (`launchModeAfterUpdate` in `lib/projects.js`); this keeps the modal from
   * showing a mode the save is about to discard.
   *
   * @param {object|null} project - The project as the modal received it.
   * @param {string} engineId - The engine dropdown's value now.
   * @returns {string} A launch-mode key.
   */
  function tcLaunchModeForEngine(project, engineId) {
    const storedEngine = project && project.engine ? project.engine.id : '';
    if (engineId !== storedEngine) return 'default';
    return (project && project.defaultLaunchMode) || 'default';
  }

  /**
   * The `defaultLaunchMode` a settings save must send, or undefined to send
   * none.
   *
   * With the engine unchanged the mode is sent only when the operator changed
   * it, so a confirmed Bypass behind a hidden picker never re-trips the
   * server's guard on an unrelated save. With the engine changed it is ALWAYS
   * sent: a save that omits it tells the server no mode was chosen for the new
   * engine, and the server resets to `default`. Omitting a mode the operator
   * picked for the new engine, because its key happened to equal the old
   * engine's stored one, would discard their choice in silence.
   *
   * @param {object|null} project - The project as stored.
   * @param {string} engineId - The engine this save sends.
   * @param {string|null|undefined} selectedMode - The mode dropdown's value, absent when it is not rendered.
   * @returns {string|undefined}
   */
  function tcLaunchModePatch(project, engineId, selectedMode) {
    if (typeof selectedMode !== 'string' || !selectedMode) return undefined;
    const storedEngine = project && project.engine ? project.engine.id : '';
    if (engineId !== storedEngine) return selectedMode;
    const storedMode = (project && project.defaultLaunchMode) || 'default';
    return selectedMode !== storedMode ? selectedMode : undefined;
  }

  /**
   * The fleets that decide a project's engine, model, effort and launch mode
   * (#4264): the ones it is a seat of that have saved fleet settings. Empty for
   * every other project, which sets those itself.
   * @param {object|null} project - A project as `GET /api/projects` answers it.
   * @returns {Array<{id: string, name: string}>}
   */
  function tcManagingFleets(project) {
    return project && Array.isArray(project.groups) ? project.groups.filter((g) => g && g.governed === true) : [];
  }

  /**
   * Names for a sentence: `"A"`, `"A" and "B"`, `"A", "B" and "C"`.
   * @param {Array<{id: string, name: string}>} fleets
   * @returns {string} Plain text.
   */
  function tcFleetNames(fleets) {
    const names = fleets.map((f) => `"${f.name || f.id}"`);
    return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  }

  /**
   * The launch modes one engine of the picker roster offers, in the shape the
   * Master status payload lists them.
   * @param {object[]} engines - The picker roster (`state.engines`).
   * @param {string|null} engineId - Engine id.
   * @returns {Array<{id: string, label: string, warning: (string|null)}>}
   *   Empty when the roster does not hold the engine.
   */
  function tcMasterEngineModes(engines, engineId) {
    const engine = (Array.isArray(engines) ? engines : []).find((e) => e && e.id === engineId) || null;
    return tcHonoredLaunchModes(engine)
      .map(([id, mode]) => ({ id, label: mode.label || id, warning: mode.warning || null }));
  }

  /**
   * What the Master settings modal's launch-mode control shows, and whether a
   * save must send it, once the engine dropdown holds `pin`.
   *
   * A launch mode is a choice about one engine (`lib/master.js`,
   * `masterLaunchModeAfterPatch`): the server resets it when the Master's
   * engine changes unless the same save chooses one. So the control shows the
   * stored mode only for the engine it was chosen for, and `default` for any
   * other; and the engine it compares is the one SET for the Master, its pin or
   * else the default engine, never an installed engine standing in for a
   * missing one.
   *
   * Which engine is set is the server's to say: `settings.configuredEngine`.
   * Null there means none is set, and the engine compared is then the one the
   * server resolved. A payload without that key comes from a server that does
   * not state it, and the page then reads the engine from the pin, else its
   * own copy of the config, else the resolved engine.
   *
   * @param {object|null} settings - `status.settings` from `GET /api/master/status`.
   * @param {object[]} engines - The picker roster (`state.engines`).
   * @param {string} pin - The engine dropdown's value; empty follows the default engine.
   * @param {string|null|undefined} defaultEngine - `config.defaultEngine`, when the page holds it.
   * @returns {{engineId: (string|null), moved: boolean, standIn: boolean,
   *            modes: Array<{id: string, label: string, warning: (string|null)}>,
   *            selected: string, stranded: boolean,
   *            foreign: ({mode: string, engine: (string|null)}|null), send: boolean}}
   *   `engineId` is the engine the dropdown stands for, null when the page
   *   cannot tell. `moved` is true when that is another engine than the stored
   *   one. `standIn` is true when the stored engine is not the one that will
   *   start. `stranded` is true when the stored engine no longer offers the
   *   selected mode. `foreign` is the stored mode when it was chosen for
   *   another engine than `engineId`. `send` is true when a save must send the
   *   selection even though the operator did not touch the control; a control
   *   they changed is always sent. Where the server did not state the engine
   *   and there is no pin, `engineId`, `standIn` and `foreign` are the page's
   *   reading and can be wrong, which is why nothing is sent on the strength
   *   of them.
   */
  function tcMasterLaunchModeView(settings, engines, pin, defaultEngine) {
    const s = settings || {};
    const storedPin = s.engine || '';
    const followed = defaultEngine || null;
    // The server's statement of which engine is set, when the payload makes
    // one. Null there means no engine is set at all: the server then runs a
    // stored mode on whichever engine it resolves, when the mode was recorded
    // for that engine, so the resolved engine is the one to compare. Without
    // the key: the pin, else the page's default engine, else the resolved
    // engine, the only reading left.
    const hasKey = Object.prototype.hasOwnProperty.call(s, 'configuredEngine');
    const stated = hasKey && Boolean(s.configuredEngine);
    const storedEngine = hasKey
      ? (s.configuredEngine || s.resolvedEngine || null)
      : (storedPin || followed || s.resolvedEngine || null);
    const engineId = pin === storedPin ? storedEngine : (pin || followed);
    const moved = pin !== storedPin && (!engineId || engineId !== storedEngine);
    const standIn = !moved && Boolean(storedEngine && s.resolvedEngine && s.resolvedEngine !== storedEngine);
    const held = s.launchMode && s.launchMode !== 'default' ? s.launchMode : null;
    // A payload without `launchModeEngine` predates the field: the mode is
    // read as chosen for the stored engine, as the server reads it.
    const heldFor = held ? (s.launchModeEngine || storedEngine) : null;
    const foreign = held && heldFor !== engineId ? { mode: held, engine: heldFor } : null;
    // The stored engine's list is the server's answer; any other engine's can
    // only come from the roster.
    const fromServer = !moved && !standIn;
    const modes = fromServer
      ? (Array.isArray(s.launchModes) ? s.launchModes : [])
      : tcMasterEngineModes(engines, engineId);
    const offers = (mode) => modes.some((m) => m.id === mode);
    // Stranded needs a list the mode is missing from. With no modes at all
    // there is no engine to strand it against, and saying so would put "cannot
    // honor" directly under "no launch modes to choose from".
    const stranded = Boolean(fromServer && held && !foreign && modes.length && !offers(held));
    const selected = held && !foreign && (stranded || offers(held)) ? held : 'default';
    return {
      engineId, moved, standIn, modes, selected, stranded, foreign,
      // Untouched, the control is sent in one case only: beside a stored mode
      // that belongs to another engine than the one SET for the Master. The
      // server's notice for that case asks for `default` to be saved first,
      // and a control that already shows `default` would never send it.
      //
      // Only on the server's own word for which engine is set: the engine it
      // states, or a pin. A stated null names no engine, so it is no such
      // word. Without either the engine above is this page's
      // reading, from a copy of the config that can be stale or absent or from
      // an engine that may be standing in, and a wrong reading would call a
      // mode foreign that is validly stored and send `default` over it.
      //
      // And only while the dropdown still shows the stored pin. Once it holds
      // anything else the control is not sent untouched: an omitted mode is
      // how the server knows none was chosen for the new engine, and only then
      // does it report a reset, or keep a mode already recorded for the engine
      // being switched to. That holds for a dropdown emptied onto a default
      // engine the page believes is the same one, too: the belief can be wrong.
      send: (stated || Boolean(storedPin)) && pin === storedPin && Boolean(foreign)
    };
  }

  /**
   * The preview hint under the provenance line field: the template with this
   * project's name and engine filled in. A hint only — the server neutralizes
   * unsafe values when it renders, and refuses a bad template on save.
   *
   * @param {string} templateText - The line field now; blank means the default.
   * @param {string} defaultTemplate - The shipped template.
   * @param {{project: string, engine: string}} values
   * @param {boolean} enabled - The toggle now.
   * @returns {string}
   */
  function tcProvenancePreview(templateText, defaultTemplate, values, enabled) {
    const template = (typeof templateText === 'string' && templateText.trim()) || defaultTemplate;
    const text = template.replace(/\{(project|engine)\}/g, (_, key) => String((values && values[key]) || ''));
    return enabled ? 'Preview: ' + text : 'Off — no file carries a line. When on: ' + text;
  }

  /**
   * Whether an engine-conditional setting applies to a project, and what to
   * say when it does not (ADR 0013).
   *
   * The browser half of `engines.settingDisposition` (`lib/engines.js`). Every
   * surface that offers one of these settings needs the same two answers — is
   * this control live here, and what does the operator read when it is not —
   * and a surface that answers differently tells the operator something the
   * server does not believe. The reason text is as much of that boundary as
   * the boolean: `test/setting-disposition.test.js` asserts the two agree,
   * field for field, over every bundled profile.
   *
   * A setting that takes effect only in part answers `applies: true` with a
   * `caveat` — mirrors the server's third state.
   *
   * @param {string} setting - A key of `TC_SETTING_DEFAULTS`.
   * @param {object|null} projConfig - Project config or record carrying the value.
   * @param {object|null} engine - Engine object or profile.
   * @param {{pluginGoverned?: boolean}} [facts] - Per-project facts no profile
   *   carries. Only `generatedConfig` reads this today (#1268) — whether the
   *   Prawduct V2 plugin governs this project, which is a fact about the
   *   project's directory, not the engine. Absent (`undefined`) answers the
   *   same as `{ pluginGoverned: false }`, so every existing caller is
   *   unaffected.
   * @returns {{setting: string, value: *, applies: boolean, chosen: boolean,
   *   reason: string|null, evidence: string|null, caveat: string|null,
   *   level: string|null}}
   */
  function tcSettingDisposition(setting, projConfig, engine, facts) {
    const name = tcEngineDisplayName(engine);
    const reader = TC_SETTING_READERS[setting];
    const has = projConfig && Object.prototype.hasOwnProperty.call(projConfig, setting);
    const stored = reader ? reader(projConfig) : (has ? projConfig[setting] : undefined);
    const shipped = TC_SETTING_DEFAULTS[setting];
    const chosen = stored !== undefined && stored !== shipped;
    const value = stored === undefined ? shipped : stored;
    const level = chosen ? 'warn' : 'info';
    let applies;
    let reason = null;
    let evidence = null;

    // Never gated outright, so it takes the answer BEFORE the no-profile
    // branch: mirrors the server, where a row declaring no `applies` skips
    // that branch because its engine-agnostic half runs regardless.
    if (TC_SETTING_CAVEAT_FILES[setting]) {
      const caveat = tcIndexPointerCaveat(engine, projConfig, TC_SETTING_CAVEAT_FILES[setting]);
      return {
        setting, value, applies: true, chosen, reason: null, evidence: null,
        caveat, level: caveat ? level : null
      };
    }

    // No profile is not evidence that a capability is absent. Mirrors the
    // server: an engine TangleClaw holds no profile for gets "cannot say",
    // never a stated fact about a flag nobody read.
    if (!engine) {
      return {
        setting,
        value,
        applies: false,
        chosen,
        reason: 'TangleClaw has no profile for this engine, so it cannot say whether this setting applies here.',
        evidence: 'no engine profile',
        caveat: null,
        level
      };
    }

    if (setting === 'silentPrime') {
      applies = Boolean(engine && engine.capabilities
        && engine.capabilities.supportsSilentPrime === true);
      if (!applies) {
        reason = name + ' does not deliver a hidden prime, so this setting has no effect on this project.';
        evidence = 'capabilities.supportsSilentPrime is not true';
      }
    } else if (setting === 'evalAuditMode') {
      // Scored exchanges arrive over an OpenClaw connection bound to this
      // project — the only write path there is. Mirrors the server.
      applies = Boolean(engine && typeof engine.id === 'string' && engine.id.indexOf('openclaw:') === 0);
      if (!applies) {
        reason = name + ' does not feed Eval Audit — scored exchanges arrive over an OpenClaw connection bound to this project, so nothing would be scored here.';
        evidence = 'audit ingestion authenticates an OpenClaw connection and resolves the project by openclaw:<connectionId>';
      }
    } else if (setting === 'defaultLaunchMode') {
      // `'default'` is the absence of a mode, not one an engine must declare —
      // mirrors the server, where asking the honored-modes predicate about it
      // produced a reason that contradicted itself.
      applies = value === 'default'
        || tcHonoredLaunchModes(engine).some(([key]) => key === value);
      if (!applies) {
        // Declared AND switched off. A key holding nothing usable was never
        // offered, so calling it "disabled" would send the operator looking
        // for a switch that does not exist. Mirrors `_modeDisabledHere`.
        const modes = engine && engine.launchModes;
        const declared = Boolean(modes && typeof value === 'string'
          && Object.prototype.hasOwnProperty.call(modes, value)
          && modes[value] && modes[value].disabled === true);
        const label = typeof value === 'string' && value ? '"' + value + '"' : 'that launch mode';
        reason = declared
          ? name + ' has disabled the launch mode ' + label + ', so this project launches in its engine default instead.'
          : name + ' does not offer the launch mode ' + label + ', so this project launches in its engine default instead.';
        evidence = declared ? 'mode is disabled' : 'engine does not define this mode';
      }
    } else if (setting === 'generatedConfig') {
      // The engine-specific half of the sentence is read off the profile the
      // engines API already ships, not restated here — so a sixth engine with
      // no config file needs no edit in this file at all. Mirrors the server.
      const hasCarrier = Boolean(engine && engine.configFormat && engine.configFormat.filename);
      // Governance is a per-PROJECT fact (#1268), not a per-engine one, so it
      // cannot come off the profile the way `hasCarrier` does — `facts` is the
      // side channel for it. A governed project deferring to the plugin on a
      // non-`claude-md` carrier is a different reason than having no carrier
      // at all, even though both answer `applies: false`. Mirrors the server.
      const deferredToPlugin = Boolean(facts && facts.pluginGoverned && hasCarrier
        && (!engine.configFormat.generator || engine.configFormat.generator !== 'claude-md'));
      applies = hasCarrier && !deferredToPlugin;
      if (!applies) {
        if (!hasCarrier) {
          const declared = engine && engine.configFormat && engine.configFormat.absentReason;
          reason = name + ' has no config file, so the project rule settings and TangleClaw '
            + 'guides it would carry never reach a session here.'
            + (declared ? ' ' + declared : '');
          evidence = 'configFormat.filename is null';
        } else {
          reason = 'This project is governed by the Prawduct V2 plugin, so TangleClaw defers '
            + name + '\'s config to the plugin — there is no operational block for a '
            + 'non-claude-md carrier here.';
          evidence = 'pluginGoverned is true and configFormat.generator is not claude-md';
        }
      }
    } else if (setting === 'medusaWake') {
      // The engine's own live-probed pane signature, read off the profile the
      // engines API already ships — a second engine list in `public/` is the
      // drift ADR 0013 spends a consequence section on, and the reason this
      // migration happened at all. Mirrors the server.
      //
      // Presence is the right test HERE only because the server projects the
      // key at all only when the block is valid (`_clientCapabilities`): a
      // malformed one is refused by the monitor, and a browser that read the
      // raw declaration would offer a control for a session never nudged.
      applies = Boolean(engine && engine.capabilities && engine.capabilities.wake);
      if (!applies) {
        reason = name + ' has no measured idle signature, so TangleClaw cannot tell a busy pane '
          + 'from a resting one here and will never nudge this project\'s sessions. Typing into a '
          + 'pane on a guessed signature is the one thing the wake monitor refuses to do.';
        evidence = 'capabilities.wake is not declared, or is declared malformed';
      }
    } else if (setting === 'subagentParallelizationEnabled') {
      // The engine's own declared capability, read off the profile the
      // engines API already ships. Mirrors the server
      // (`lib/subagent-parallelization.js#supportsSubagentDispatch`).
      applies = Boolean(engine && engine.capabilities
        && engine.capabilities.supportsSubagentDispatch === true);
      if (!applies) {
        reason = name + ' does not support sub-agent dispatch, so this setting has no effect on this project.';
        evidence = 'capabilities.supportsSubagentDispatch is not true';
      }
    } else if (setting === 'startupRules') {
      // Mirrors the server: whichever channel can carry startup rules here —
      // the hidden rules-hook or the pasted prime — independent of this
      // project's own silentPrime choice.
      applies = Boolean(engine && engine.capabilities
        && (engine.capabilities.supportsPrimePrompt === true
          || engine.capabilities.supportsSilentPrime === true));
      if (!applies) {
        reason = name + ' has no channel that can deliver a project\'s startup rules to a session '
          + 'here — not a pasted prime, not a hidden one — so rules written for this project will '
          + 'not reach a session on this engine.';
        evidence = 'capabilities.supportsPrimePrompt and capabilities.supportsSilentPrime are both not true';
      }
    } else {
      // Unknown key: the server throws rather than answering "it applies",
      // because a silent yes is the no-op this mechanism exists to end. The
      // browser cannot afford to break a render, so it fails closed the other
      // way — the control is inert and says it could not be judged.
      return {
        setting, value: stored, applies: false, chosen: false,
        reason: 'TangleClaw could not determine whether this setting applies to ' + name + '.',
        evidence: 'no engine gate declared for "' + setting + '"',
        caveat: null,
        level: 'info'
      };
    }

    return {
      setting,
      value,
      applies,
      chosen,
      reason,
      evidence,
      caveat: null,
      level: applies ? null : level
    };
  }

  /**
   * What is lost when an index toggle's SessionStart pointer cannot be
   * delivered, or null when the whole setting takes effect.
   *
   * The browser half of `_indexPointerCaveat` (`lib/engines.js`). Asks the
   * silent-prime disposition rather than the capability flag, because the
   * pointer this sentence is about is emitted under exactly that predicate at
   * launch — and the two ways it fails read differently to the operator: an
   * engine that cannot deliver a hidden prime is nothing they can change,
   * their own silent-prime switch is.
   *
   * @param {object|null} engine - Engine object or profile.
   * @param {object|null} projConfig - Project config carrying `silentPrime`.
   * @param {string} file - The index file this toggle maintains.
   * @returns {string|null}
   */
  function tcIndexPointerCaveat(engine, projConfig, file) {
    if (!engine) {
      return 'TangleClaw has no profile for this engine, so it cannot say whether a session here is '
        + 'told ' + file + ' exists; the wrap maintains the file either way.';
    }
    const name = tcEngineDisplayName(engine);
    if (!tcSettingDisposition('silentPrime', projConfig, engine).applies) {
      return 'Only half of this setting takes effect on ' + name + ': the wrap maintains ' + file
        + ', but ' + name + ' delivers no hidden prime, so no session is told the file exists.';
    }
    // `=== true` and not a merged default: mirrors `silentPrimeDisposition`,
    // which reads the stored flag directly.
    if (projConfig && projConfig.silentPrime === true) return null;
    return 'Only half of this setting takes effect while silent prime is off: the wrap maintains '
      + file + ', but the pointer that tells a session ' + file + ' exists rides the hidden prime.';
  }

  /**
   * The POST body for creating a project, from what the wizard collected.
   *
   * A function rather than an object literal inside `submitCreate` because it
   * makes three conditionals testable: which settings are sent at all, whether
   * the eyes-open confirmation is attached, and how tags are split. The one
   * that bites is `silentPrime` — the wizard hides its control on an engine
   * that cannot honor it, but `createData` keeps whatever was toggled on a
   * PREVIOUS engine, and the server refuses that value. Posting it would show
   * the operator a rejection for a setting no longer on screen. Omitted rather
   * than forced to false: the shipped default is what such a project keeps.
   *
   * @param {object} createData - The wizard's collected state.
   * @param {Array<object>} engineRoster - `state.engines`.
   * @returns {object} The body for `POST /api/projects`.
   */
  function tcCreateProjectBody(createData, engineRoster) {
    const data = createData || {};
    const engine = (engineRoster || []).find((e) => e.id === data.engine) || null;
    const body = {
      name: data.name,
      engine: data.engine,
      defaultLaunchMode: data.defaultLaunchMode,
      showLaunchModePicker: data.showLaunchModePicker,
      tags: String(data.tags || '').split(',').map((t) => t.trim()).filter(Boolean)
    };
    if (tcSettingDisposition('silentPrime', data, engine).applies) {
      body.silentPrime = data.silentPrime;
    }
    // The confirm callback records which engine+mode the operator actually saw
    // warned; a bare boolean would carry across a Back-and-change.
    if (data.confirmBypassHiddenFor) body.confirmBypassHidden = true;
    return body;
  }

  /**
   * The create wizard's First-Session Settings seed for one engine (#2747) —
   * computed fresh whenever the wizard's engine choice changes, applied once
   * at creation, and never re-read afterward (the created project owns its
   * own config file from that point on, same as `createProject` in
   * `lib/projects.js`).
   *
   * Deliberately distinct from `TC_SETTING_DEFAULTS`, which is the one
   * SHIPPED default used everywhere a stored value is compared against "was
   * this ever a real choice" — this is only the wizard's starting point.
   * `defaultLaunchMode` is derived from the profile's own `launchModes`
   * rather than hardcoded to the literal `'default'`: every bundled profile
   * happens to declare that key today, but a profile that does not would
   * otherwise seed a mode nothing in it offers. The fallback prefers a mode
   * with no `warning` — a wizard should never land an operator on a warned
   * mode by default.
   *
   * @param {object|null} profile - An engine profile (may be null/undefined
   *   while nothing is selected yet).
   * @returns {{defaultLaunchMode: string, showLaunchModePicker: boolean, silentPrime: boolean}}
   */
  function tcEngineCreationDefaults(profile) {
    const modes = (profile && profile.launchModes) || {};
    const keys = Object.keys(modes);
    const defaultLaunchMode = keys.includes('default')
      ? 'default'
      : (keys.find((k) => !(modes[k] && modes[k].warning)) || keys[0] || 'default');
    return {
      defaultLaunchMode,
      showLaunchModePicker: true,
      silentPrime: true
    };
  }

  /**
   * How an engine is named to the operator — the profile's own `name` where it
   * has one, so a reason reads "Codex" rather than "codex". Restated from the
   * server's own display-name helper in `lib/engines.js`, which is internal to
   * that module.
   * @param {object|null} engine - Engine object or profile.
   * @returns {string}
   */
  function tcEngineDisplayName(engine) {
    if (!engine) return 'This engine';
    // `typeof`, not `||`, mirroring `engines._displayName`. Everything reaching
    // this function IS projected today, so the test is redundant here — but the
    // server's twin takes RAW profiles, where it is not, and a `||` on this side
    // would make the two realms narrate the same profile differently. The
    // cross-realm parity test compares the words, so they share the predicate.
    if (typeof engine.name === 'string' && engine.name) return engine.name;
    if (typeof engine.id === 'string' && engine.id) return engine.id;
    return 'This engine';
  }

  /**
   * The keys a client sends back to act on listed stranded wraps: the launch's
   * `acknowledgeStranded` and a wrap's `options.proceedPastStranded` (#1539,
   * #1540). The server matches remote, branch and head SHA exactly, so they
   * are copied as listed, never rebuilt.
   *
   * @param {Array<object>} items - Items from a `STRANDED_WRAPS` refusal
   * @returns {Array<{remote: string|null, branch: string, headSha: string|null}>}
   */
  function tcStrandedKeys(items) {
    return (Array.isArray(items) ? items : [])
      .filter((i) => i && typeof i.branch === 'string')
      .map((i) => ({ remote: i.remote == null ? null : i.remote, branch: i.branch, headSha: i.headSha == null ? null : i.headSha }));
  }

  /**
   * What a wrap held by stranded wraps means, in words: the text both pages'
   * wrap dialogs and the drawer show above the list, so they never disagree.
   * @param {number} n - How many items are listed
   * @returns {string}
   */
  function tcStrandedWrapNotice(n) {
    return `${n} earlier wrap branch${n === 1 ? ' was' : 'es were'} pushed with no pull request and nobody has acknowledged `
      + `${n === 1 ? 'it' : 'them'}. Wrapping now does not acknowledge ${n === 1 ? 'it' : 'them'}: `
      + `${n === 1 ? 'it' : 'they'} will still hold the next launch.`;
  }

  /**
   * The list of stranded wraps shown by a launch or wrap refusal, and by a
   * project card's detail panel. Pure: it returns HTML and touches no DOM, so
   * every surface shows an item the same way. The full SHA is shown because
   * acting on an item needs it.
   *
   * @param {Array<object>} items - Stranded-wrap items from the API
   * @param {(item: object) => string} [actionsFor] - HTML appended to each
   *   item, for the one surface that acts on items (the card's detail panel)
   * @returns {string} A `<ul>`, or '' for no items
   */
  function tcStrandedItemsMarkup(items, actionsFor) {
    const list = Array.isArray(items) ? items.filter((i) => i && typeof i.branch === 'string') : [];
    if (list.length === 0) return '';
    const rows = list.map((i) => {
      const date = typeof i.recordedAt === 'string' && i.recordedAt ? i.recordedAt.slice(0, 10) : 'unknown date';
      const sha = typeof i.headSha === 'string' && i.headSha
        ? ` at <code class="stranded-sha">${tcEscapeHtml(i.headSha)}</code>`
        : ' (older record, no head SHA)';
      const remote = typeof i.remote === 'string' && i.remote
        ? `<span class="stranded-remote">${tcEscapeHtml(i.remote)}</span>`
        : '';
      const acked = i.acknowledged === true
        ? ` <span class="stranded-acked">acknowledged${typeof i.acknowledgedBy === 'string' && i.acknowledgedBy ? ` by ${tcEscapeHtml(i.acknowledgedBy)}` : ''}</span>`
        : '';
      // A PR opened from the cleanup path (#1545). Linked only when it is a
      // github.com URL: the value came back from `gh` and is shown as a link.
      const pr = i.prOpened && typeof i.prOpened.url === 'string' && i.prOpened.url
        ? ` <span class="stranded-acked">PR opened${/^https:\/\/github\.com\//.test(i.prOpened.url)
          ? ` (<a href="${tcEscapeHtml(i.prOpened.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">${tcEscapeHtml(i.prOpened.url.replace(/^.*\/pull\//, '#'))}</a>)`
          : ''}${typeof i.prOpened.by === 'string' && i.prOpened.by ? ` by ${tcEscapeHtml(i.prOpened.by)}` : ''}</span>`
        : '';
      const actions = typeof actionsFor === 'function' ? actionsFor(i) : '';
      return `<li class="stranded-item"><code class="stranded-branch">${tcEscapeHtml(i.branch)}</code>${sha}, `
        + `recorded ${tcEscapeHtml(date)}${acked}${pr}${remote ? ` ${remote}` : ''}${actions}</li>`;
    });
    return `<ul class="stranded-list">${rows.join('')}</ul>`;
  }

  global.tcStrandedKeys = tcStrandedKeys;
  global.tcStrandedWrapNotice = tcStrandedWrapNotice;
  global.tcStrandedItemsMarkup = tcStrandedItemsMarkup;
  global.tcHonoredLaunchModes = tcHonoredLaunchModes;
  global.tcResolveEngineProfile = tcResolveEngineProfile;
  global.tcHydrateProjectEngines = tcHydrateProjectEngines;
  global.tcSettingDisposition = tcSettingDisposition;
  global.tcProvenancePatch = tcProvenancePatch;
  global.tcLaunchModeForEngine = tcLaunchModeForEngine;
  global.tcLaunchModePatch = tcLaunchModePatch;
  global.tcManagingFleets = tcManagingFleets;
  global.tcFleetNames = tcFleetNames;
  global.tcMasterEngineModes = tcMasterEngineModes;
  global.tcMasterLaunchModeView = tcMasterLaunchModeView;
  global.tcProvenancePreview = tcProvenancePreview;
  global.tcCreateProjectBody = tcCreateProjectBody;
  global.tcEngineCreationDefaults = tcEngineCreationDefaults;
  global.tcEngineInventoryOptions = tcEngineInventoryOptions;
  global.tcSettingDefaults = TC_SETTING_DEFAULTS;
  global.tcSettingRuleDefaults = TC_SETTING_RULE_DEFAULTS;
  global.tcMedusaIds = tcMedusaIds;
  global.tcFetchMedusaExchanges = tcFetchMedusaExchanges;
  global.tcMedusaControlMarkup = tcMedusaControlMarkup;
  global.tcEscapeHtml = tcEscapeHtml;
  global.tcParseMedusaNicknameTags = tcParseMedusaNicknameTags;
  global.tcCreateMedusaControl = tcCreateMedusaControl;
  global.tcCreateChimeControl = tcCreateChimeControl;
  global.tcSettingsWarningsMarkup = tcSettingsWarningsMarkup;
  global.tcRenderSettingsWarnings = tcRenderSettingsWarnings;
  global.tcSetRulesStatus = tcSetRulesStatus;
  global.tcDeliveryOutcomeClass = tcDeliveryOutcomeClass;
  global.tcLaunchReadinessClass = tcLaunchReadinessClass;
  global.tcCreateMasterSettings = tcCreateMasterSettings;
  global.tcMasterPendingReasons = TC_MASTER_PENDING;
  global.tcMasterAccessSegments = TC_MASTER_ACCESS_SEGMENTS;
  global.tcMasterGuardDegradedLabels = TC_MASTER_GUARD_DEGRADED;
  global.tcMasterControlBarMarkup = tcMasterControlBarMarkup;
  global.tcWakeNoticeAfter = tcWakeNoticeAfter;
  global.tcAdminRaw = tcAdminRaw;
  global.tcPaintWakeBlock = tcPaintWakeBlock;
  global.tcCreateMasterControlBar = tcCreateMasterControlBar;
  global.tcSanitizeMasterAttachmentFilename = tcSanitizeMasterAttachmentFilename;
  global.tcBindMasterDropzone = tcBindMasterDropzone;
  global.tcAdvisorControlBarMarkup = tcAdvisorControlBarMarkup;
  global.tcCreateAdvisorControlBar = tcCreateAdvisorControlBar;

  // ── Subtle Animated Ellipsis Loading Indicator (#3207, UI-004) ──
  // One shared "Loading…"/"Connecting…" chrome for any page/component that
  // currently rolls its own static or differently-worded wait state. The
  // ellipsis cycles ./..  /... so a long wait still visibly ticks, without
  // the motion `prefers-reduced-motion: reduce` asks every page to avoid.

  /**
   * The stem of a loading label with any trailing dots/ellipsis stripped —
   * `"Loading chat..."`, `"Loading chat…"` and `"Loading chat"` all
   * normalize to `"Loading chat"`, so a caller can pass either spelling (or
   * none) without producing a doubled `"Loading chat....."`.
   * @param {string} label
   * @returns {string}
   */
  function _tcV6LoadingStem(label) {
    return String(label == null ? '' : label).replace(/(?:\.{2,}|…|\.)\s*$/, '').trim();
  }

  /**
   * The static markup for one animated ellipsis loading indicator (#3207).
   * Context-specific labels ("Loading chat...", "Connecting...", "Starting
   * session...", "Retrieving history...", "Refreshing usage...") or any
   * custom string all work the same way — only the stem is ever rendered;
   * the three dots are {@link tcV6CreateAnimatedEllipsisController}'s own
   * `.v6-loading-ellipsis` to animate, not part of the label text itself.
   * @param {string} label
   * @param {{id?: string}} [opts] - `id` on the outer `<span>`, for a
   *   caller that wants to look it up directly.
   * @returns {string} HTML.
   */
  function tcV6AnimatedEllipsisMarkup(label, opts) {
    const stem = _tcV6LoadingStem(label);
    const escStem = tcEscapeHtml(stem);
    const idAttr = opts && opts.id ? ` id="${tcEscapeHtml(opts.id)}"` : '';
    return `<span${idAttr} class="v6-loading-indicator" role="status" aria-live="polite" data-v6-loading-stem="${escStem}" data-v6-loading-state="loading"><span class="v6-loading-label">${escStem}</span><span class="v6-loading-ellipsis" aria-hidden="true">...</span></span>`;
  }

  /**
   * Mounts an animated ellipsis loading indicator into `containerEl` and
   * returns a handle to drive it (#3207). `prefers-reduced-motion: reduce`
   * (explicit `opts.prefersReducedMotion`, or `opts.win`'s own
   * `matchMedia`) skips the timer entirely and renders a static `...` —
   * the motion is decorative, so turning it off never removes the
   * indicator itself, only its ticking.
   * @param {{doc: Document, containerEl: Element, label: string,
   *   intervalMs?: number, prefersReducedMotion?: boolean, win?: Window,
   *   setInterval?: Function, clearInterval?: Function}} opts
   * @returns {{setLabel: (label: string) => void, stop: () => void,
   *   fail: (errorMessage: string, retryOpts?: {onRetry?: Function}) => void}}
   */
  function tcV6CreateAnimatedEllipsisController(opts) {
    const o = opts || {};
    const doc = o.doc;
    const containerEl = o.containerEl;
    const win = o.win || (doc && doc.defaultView) || global;
    const setIntervalFn = typeof o.setInterval === 'function' ? o.setInterval : (win.setInterval ? win.setInterval.bind(win) : global.setInterval);
    const clearIntervalFn = typeof o.clearInterval === 'function' ? o.clearInterval : (win.clearInterval ? win.clearInterval.bind(win) : global.clearInterval);
    const reduced = o.prefersReducedMotion === true
      || Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const intervalMs = Number.isFinite(o.intervalMs) && o.intervalMs > 0 ? o.intervalMs : 350;
    let stem = _tcV6LoadingStem(o.label);
    let dots = 3;
    let timer = null;
    let stopped = false;
    let outerEl = null;
    let labelEl = null;
    let ellipsisEl = null;
    const canBuild = Boolean(containerEl && doc && typeof doc.createElement === 'function');

    // Built imperatively (createElement/appendChild), never via
    // `containerEl.innerHTML = tcV6AnimatedEllipsisMarkup(...)` — ticking
    // needs to mutate `.v6-loading-ellipsis`'s own `textContent` directly
    // afterward, and a round-trip through `innerHTML` only guarantees a
    // fresh, queryable tree in a REAL browser. This codebase's own test
    // harness (`withIdParsingInnerHTML`) deliberately fakes `innerHTML` as
    // a plain stored string plus id-only placeholder nodes for
    // `getElementById` — it never builds a real, class-queryable tree —
    // so a markup-string round-trip would leave `containerEl.querySelector`
    // finding nothing, in tests only, while still working in production.
    // Rendered markup is otherwise identical to {@link tcV6AnimatedEllipsisMarkup}'s own.
    function mount() {
      if (!canBuild) return;
      containerEl.innerHTML = '';
      outerEl = doc.createElement('span');
      outerEl.className = 'v6-loading-indicator';
      outerEl.setAttribute('role', 'status');
      outerEl.setAttribute('aria-live', 'polite');
      outerEl.setAttribute('data-v6-loading-stem', stem);
      outerEl.setAttribute('data-v6-loading-state', 'loading');
      labelEl = doc.createElement('span');
      labelEl.className = 'v6-loading-label';
      labelEl.textContent = stem;
      ellipsisEl = doc.createElement('span');
      ellipsisEl.className = 'v6-loading-ellipsis';
      ellipsisEl.setAttribute('aria-hidden', 'true');
      ellipsisEl.textContent = reduced ? '...' : '.'.repeat(dots);
      outerEl.appendChild(labelEl);
      outerEl.appendChild(ellipsisEl);
      containerEl.appendChild(outerEl);
    }

    function tick() {
      dots = dots >= 3 ? 1 : dots + 1;
      if (ellipsisEl) ellipsisEl.textContent = '.'.repeat(dots);
    }

    mount();
    if (!reduced && canBuild) {
      timer = setIntervalFn(tick, intervalMs);
    }

    function stop() {
      if (stopped) return;
      stopped = true;
      if (timer != null) { clearIntervalFn(timer); timer = null; }
    }

    return {
      setLabel(newLabel) {
        stem = _tcV6LoadingStem(newLabel);
        if (labelEl) labelEl.textContent = stem;
        if (outerEl && outerEl.setAttribute) outerEl.setAttribute('data-v6-loading-stem', stem);
      },
      stop,
      fail(errorMessage, retryOpts) {
        stop();
        if (!canBuild) return;
        containerEl.innerHTML = '';
        outerEl = null; labelEl = null; ellipsisEl = null;
        const errEl = doc.createElement('span');
        errEl.className = 'v6-loading-error';
        errEl.setAttribute('role', 'alert');
        errEl.textContent = String(errorMessage || 'Failed.');
        containerEl.appendChild(errEl);
        const canRetry = Boolean(retryOpts && typeof retryOpts.onRetry === 'function');
        if (canRetry) {
          const btn = doc.createElement('button');
          btn.setAttribute('type', 'button');
          btn.className = 'v6-loading-retry-btn';
          btn.textContent = 'Retry';
          btn.addEventListener('click', retryOpts.onRetry);
          errEl.appendChild(btn);
        }
      }
    };
  }

  global.tcV6AnimatedEllipsisMarkup = tcV6AnimatedEllipsisMarkup;
  global.tcV6CreateAnimatedEllipsisController = tcV6CreateAnimatedEllipsisController;

  // ── Structured Per-Engine Usage Popover Cards (#3209, UI-006) ──
  // One shared card renderer for claude/codex/antigravity, replacing however
  // many bespoke popover layouts currently exist per-engine — each card
  // separates what the provider itself reported (probed quota %, reset
  // countdowns, Fable/Claude-&-GPT sub-tiers) from this host's own derived
  // numbers (local transcript token/session aggregates), and surfaces a
  // degraded-refresh note without hiding the last-known-good bars.

  /** @type {Object<string, string>} */
  const TC_V6_USAGE_PROVIDER_TITLES = Object.freeze({ claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok Build' });

  /**
   * A human-readable countdown to a quota window's reset (#3209).
   * @param {string|number|null|undefined} resetIsoOrMs - An ISO timestamp
   *   string, or epoch milliseconds.
   * @param {number} [nowMs] - Defaults to `Date.now()`.
   * @returns {string} `"resets in 4h 48m"` / `"resets in 3d 12h"` /
   *   `"resets in 42m"` / `"resetting soon"` (at or past reset) / `''`
   *   (nothing to parse).
   */
  function tcV6FormatResetCountdown(resetIsoOrMs, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    let resetMs = null;
    if (typeof resetIsoOrMs === 'number' && Number.isFinite(resetIsoOrMs)) {
      resetMs = resetIsoOrMs;
    } else if (typeof resetIsoOrMs === 'string' && resetIsoOrMs) {
      const parsed = Date.parse(resetIsoOrMs);
      if (Number.isFinite(parsed)) resetMs = parsed;
    }
    if (resetMs === null) return '';
    const diff = resetMs - now;
    if (diff <= 0) return 'resetting soon';
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff % 86400000) / 3600000);
    // #3209 R2: the minutes-only branch below floors to at least 1 (so
    // "<1m remaining" never reads "resets in 0m") -- that clamp must not
    // leak into the hours branch, or an exact 1h/2h reads "1h 1m"/"2h 1m"
    // instead of "1h 0m"/"2h 0m".
    const minutes = Math.floor((diff % 3600000) / 60000);
    if (days >= 1) return `resets in ${days}d ${hours}h`;
    if (hours >= 1) return `resets in ${hours}h ${minutes}m`;
    return `resets in ${Math.max(1, minutes)}m`;
  }

  /**
   * One quota window's row (#3209 item b) — a progress bar, a "% left"
   * badge (or `"—"` when the percentage is unknown), and a reset countdown.
   * @param {string} windowKey - `'five-hour'` or `'weekly'`.
   * @param {string} label
   * @param {number|null|undefined} pct
   * @param {string|number|null|undefined} resetAt
   * @param {number} [nowMs]
   * @returns {string} HTML.
   */
  function _tcV6UsageWindowRowMarkup(windowKey, label, pct, resetAt, nowMs) {
    const known = typeof pct === 'number' && Number.isFinite(pct);
    const clamped = known ? Math.max(0, Math.min(100, pct)) : 0;
    const badge = known ? `${Math.round(clamped)}% left` : '—';
    const countdown = tcV6FormatResetCountdown(resetAt, nowMs);
    return `<div class="v6-usage-window-row" data-usage-window="${tcEscapeHtml(windowKey)}">
      <span class="v6-usage-window-label">${tcEscapeHtml(label)}</span>
      <div class="v6-usage-progress-bar" style="width: ${clamped}%"></div>
      <span class="v6-usage-pct-left">${tcEscapeHtml(badge)}</span>
      ${countdown ? `<span class="v6-usage-reset">${tcEscapeHtml(countdown)}</span>` : ''}
    </div>`;
  }

  /**
   * This engine's quota-probe health, in the same 4-state vocabulary and
   * color meaning `public/v6-shell.js`'s sidebar engine badge already uses
   * (`ENGINE_HEALTH`: `'operational'`/`'degraded'`/`'outage'`, falling
   * back `'unknown'`; `public/style.css`'s `.v6-member-ai-status
   * .is-operational`/`-degraded`/`-outage`: green `#56d364`/amber
   * `#d4a72c`/red `#f85149`). Computed from THIS probe reading
   * (quota/refresh health) — a different signal than the sidebar's own
   * `engineHealth` (session/launch connectivity, a `v6-shell.js`-private
   * closure this file has no access to), but the same four-color meaning
   * applies to it just as well, and it is the only signal available
   * where this renders (#3269, V6-025).
   * @param {object|null} probeReading - Same shape {@link tcV6RenderEngineUsageCardMarkup} reads.
   * @returns {'operational'|'degraded'|'outage'|'unknown'}
   */
  function _tcV6EngineHealthState(probeReading) {
    const r = probeReading || {};
    if (r.status !== 'configured') return 'unknown';
    const zeroLeft = [r.fiveHourRemainingPct, r.weeklyRemainingPct]
      .some((v) => typeof v === 'number' && Number.isFinite(v) && v <= 0);
    if (zeroLeft) return 'outage';
    // #3269 R-Gate R2 (PRR-A): AC2 groups a real Error under Red/outage,
    // not Orange/degraded — `error`/`lastRefreshError` are an actual
    // failure, while `refreshDegraded` alone (no error) is the softer
    // "Degraded / Needs attention" state the issue keeps separate.
    if (r.error || r.lastRefreshError) return 'outage';
    return r.refreshDegraded ? 'degraded' : 'operational';
  }

  /** {@link _tcV6EngineHealthState}'s glyph/color/label, one per state. */
  const TC_V6_ENGINE_HEALTH_STYLES = Object.freeze({
    operational: { glyph: '●', color: '#56d364', label: 'Healthy' },
    degraded: { glyph: '◐', color: '#d4a72c', label: 'Degraded' },
    outage: { glyph: '✖', color: '#f85149', label: 'Unavailable' },
    unknown: { glyph: '○', color: '#8b949e', label: 'Unknown — not probed' }
  });

  /**
   * A small health dot + tooltip for one engine's quota probe, inline-
   * styled from {@link TC_V6_ENGINE_HEALTH_STYLES} so no new
   * `public/style.css` rule is needed (#3269 R-Gate: this car's envelope
   * is `public/api-helper.js` alone). Exported so `public/v6-shell.js`'s
   * own footer `pill()` can call it directly once it touches this file —
   * `tcV6RenderEngineHealthDotMarkup(probeFor(e.key))`, using the SAME
   * probe reading its own usage popover already fetches, is the whole
   * wire-up.
   * @param {object|null} probeReading - Same shape {@link tcV6RenderEngineUsageCardMarkup} reads.
   * @returns {string} HTML.
   */
  function tcV6RenderEngineHealthDotMarkup(probeReading) {
    const state = _tcV6EngineHealthState(probeReading);
    const style = TC_V6_ENGINE_HEALTH_STYLES[state];
    return `<span class="v6-engine-health-dot" style="color: ${style.color};" `
      + `title="${tcEscapeHtml(style.label)}" aria-hidden="true">${style.glyph}</span>`;
  }

  /**
   * One engine's structured usage card (#3209).
   * @param {'claude'|'codex'|'antigravity'} providerKey
   * @param {{weeklyRemainingPct?: number|null, fiveHourRemainingPct?: number|null,
   *   weeklyResetAt?: string|number|null, fiveHourResetAt?: string|number|null,
   *   subTiers?: Object<string, {weeklyRemainingPct?: number|null, fiveHourRemainingPct?: number|null,
   *   weeklyResetAt?: string|number|null, fiveHourResetAt?: string|number|null}>,
   *   source?: 'probed'|'estimated', lastSuccessObservedAt?: string|number|null,
   *   refreshDegraded?: boolean, lastRefreshError?: string|null}|null} probeReading -
   *   `weekly/fiveHourRemainingPct`, `weekly/fiveHourResetAt` and `subTiers` match the
   *   shape `public/v6-shell.js`'s own `loadUsageProbe` already reads from the real
   *   probe response; `source`/`lastSuccessObservedAt`/`refreshDegraded`/
   *   `lastRefreshError` are this card's own (#3209 is ahead of whatever wires them).
   * @param {{fiveHour?: number, weekly?: number, activeSessions?: number}|null} tokenEstimate -
   *   This host's own locally-derived aggregates, kept visually separate from the
   *   provider-probed percentages above (#3209 item d).
   * @param {{nowMs?: number}} [opts]
   * @returns {string} HTML.
   */
  function tcV6RenderEngineUsageCardMarkup(providerKey, probeReading, tokenEstimate, opts) {
    const key = String(providerKey || '');
    const title = TC_V6_USAGE_PROVIDER_TITLES[key] || key || 'Unknown';
    const r = probeReading || {};
    const t = tokenEstimate || {};
    const nowMs = opts && Number.isFinite(opts.nowMs) ? opts.nowMs : undefined;
    // #3209 R2: real probe snapshots (lib/usage-windows.js#_probeResult)
    // carry source: 'cli-print'/'cli-status-pane' (configured) or 'none'
    // (not-present/not-configured) -- 'probed' alone (this car's own
    // forward-looking spelling, not yet produced anywhere) only ever
    // matches a reading no real prober writes.
    const probed = Boolean(r && (r.source === 'probed' || r.source === 'cli-print' || r.source === 'cli-status-pane'
      || (r.status === 'configured' && (Number.isFinite(r.fiveHourRemainingPct) || Number.isFinite(r.weeklyRemainingPct)))));
    const badgeClass = probed ? 'v6-usage-source-badge--probed' : 'v6-usage-source-badge--estimated';
    const badgeLabel = probed ? 'Provider Probed' : 'Local Estimate';
    // `lastSuccessObservedAt` is this car's own forward-looking field
    // (not yet produced); every real probe reading's own timestamp is
    // `observedAt` (lib/usage-windows.js#_probeResult) regardless of status.
    const lastProbedIso = r && (r.lastSuccessObservedAt || r.observedAt);
    const lastProbed = lastProbedIso
      ? `<span class="v6-usage-last-probed">Last probed: ${tcEscapeHtml(String(lastProbedIso))}</span>` : '';
    const subTierKeys = r.subTiers && typeof r.subTiers === 'object' ? Object.keys(r.subTiers) : [];
    const subTiersMarkup = subTierKeys.length
      ? `<ul class="v6-usage-subtiers">${subTierKeys.map((tierKey) => {
        const sub = r.subTiers[tierKey] || {};
        // #3209 R2 Ruling A956: `_tcV6UsageWindowRowMarkup` already
        // escapes its own `label` -- pre-escaping `tierKey` here (as the
        // first draft did) double-escapes it, so "Claude & GPT models"
        // rendered "Claude &amp;amp; GPT models" instead of "&amp;" once.
        return `<li data-usage-subtier="${tcEscapeHtml(tierKey)}">
          ${_tcV6UsageWindowRowMarkup('five-hour', `${tierKey} · 5h`, sub.fiveHourRemainingPct, sub.fiveHourResetAt, nowMs)}
          ${_tcV6UsageWindowRowMarkup('weekly', `${tierKey} · Weekly`, sub.weeklyRemainingPct, sub.weeklyResetAt, nowMs)}
        </li>`;
      }).join('')}</ul>`
      : '';
    // #3209 R2: a real probe reading has no `refreshDegraded`/
    // `lastRefreshError` yet (both forward-looking, same as
    // `lastSuccessObservedAt` above) -- its OWN degradation signal is
    // `status !== 'configured'` (`'not-present'`/`'not-configured'`,
    // lib/usage-windows.js's real enum) or its single `error` field
    // (holding either a non-fatal note or the caught error's message).
    const degraded = Boolean(r && (r.refreshDegraded || r.lastRefreshError || r.error || (r.status && r.status !== 'configured')));
    const degradedMessage = (r && (r.lastRefreshError || r.error || r.note || r.status))
      || 'Usage refresh degraded — showing the last known reading.';
    const degradedNote = degraded
      ? `<p class="v6-usage-degraded-note" role="alert">${tcEscapeHtml(String(degradedMessage))}</p>`
      : '';
    return `<section class="v6-usage-engine-card" data-usage-provider="${tcEscapeHtml(key)}">
      <header class="v6-usage-card-header">
        ${tcV6RenderEngineHealthDotMarkup(r)}
        <h4 class="v6-usage-card-title">${tcEscapeHtml(title)}</h4>
        <span class="${badgeClass}">${badgeLabel}</span>
        ${lastProbed}
      </header>
      ${_tcV6UsageWindowRowMarkup('five-hour', '5-Hour Quota Window', r.fiveHourRemainingPct, r.fiveHourResetAt, nowMs)}
      ${_tcV6UsageWindowRowMarkup('weekly', 'Weekly Quota Window', r.weeklyRemainingPct, r.weeklyResetAt, nowMs)}
      ${subTiersMarkup}
      <div class="v6-usage-local-estimates">
        <h5>Local Transcript Token &amp; Session Aggregates</h5>
        <p>5h tokens: ${tcEscapeHtml(String(t.fiveHour != null ? t.fiveHour : 0))}</p>
        <p>Weekly tokens: ${tcEscapeHtml(String(t.weekly != null ? t.weekly : 0))}</p>
        <p>Active sessions: ${tcEscapeHtml(String(t.activeSessions != null ? t.activeSessions : 0))}</p>
      </div>
      ${degradedNote}
    </section>`;
  }

  global.tcV6FormatResetCountdown = tcV6FormatResetCountdown;
  global.tcV6RenderEngineUsageCardMarkup = tcV6RenderEngineUsageCardMarkup;
  global.tcV6RenderEngineHealthDotMarkup = tcV6RenderEngineHealthDotMarkup;

  // ── System-Wide Watermark Opacity Easter Egg (#2930) ──
  // Ctrl+Shift+Up / Ctrl+Alt+Up (or Ctrl+Shift+] ) -> increase opacity (+2%, max 60%)
  // Ctrl+Shift+Down / Ctrl+Alt+Down (or Ctrl+Shift+[ ) -> decrease opacity (-2%, min 0% off)
  // Ctrl+Shift+0 / Ctrl+Alt+0 -> reset to default (16%)
  // Syncs live across all open TangleClaw tabs via localStorage ('tc_watermark_opacity')
  // and works even when focus is inside the ttyd terminal iframe!
  //
  // Operator directive, Car 5720-W3-E (#2930 follow-up): ship at 16% out of
  // the box, up from the original 10%/8% (dark/light) pair PR #2940 shipped.
  // DEFAULT_LIGHT moves to the SAME 0.16 rather than a scaled-up light-theme
  // value — the simpler, explicitly-requested reading of "ship at 16%" over
  // inventing an unrequested ratio. The two constants (and the per-theme
  // branch in `_tcWatermarkThemeDefault` below) stay separate so a future
  // change can still give light its own value without restructuring this.
  const TC_WATERMARK_STORAGE_KEY = 'tc_watermark_opacity';
  const TC_WATERMARK_DEFAULT = 0.16;
  const TC_WATERMARK_DEFAULT_LIGHT = 0.16;
  let _tcWatermarkHudTimer = null;

  /**
   * The CSS default this theme actually renders (0.16 for both themes as
   * of Car 5720-W3-E, #2930 — previously 0.10 dark / 0.08 light), so the
   * first keyboard adjustment from an unset state steps off the
   * watermark's own visible opacity instead of always the dark value.
   * @returns {number}
   */
  function _tcWatermarkThemeDefault() {
    try {
      if (global.document && global.document.documentElement &&
        global.document.documentElement.getAttribute('data-theme') === 'light') {
        return TC_WATERMARK_DEFAULT_LIGHT;
      }
    } catch (_) {}
    return TC_WATERMARK_DEFAULT;
  }

  function _tcReadWatermarkOpacity() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(TC_WATERMARK_STORAGE_KEY);
      if (raw !== null && raw !== '') {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0 && n <= 0.85) return Math.round(n * 100) / 100;
      }
    } catch (_) {}
    return null;
  }

  function _tcApplyWatermarkOpacity(val, showHud) {
    if (!global.document || !global.document.documentElement) return;
    const rootEl = global.document.documentElement;
    if (val === null || val === undefined) {
      rootEl.style.removeProperty('--tc-watermark-opacity');
    } else {
      const clamped = Math.max(0, Math.min(0.65, Math.round(val * 100) / 100));
      rootEl.style.setProperty('--tc-watermark-opacity', String(clamped));
    }
    if (showHud && global.document.body) {
      let hud = global.document.getElementById('tcWatermarkHud');
      if (!hud) {
        hud = global.document.createElement('div');
        hud.id = 'tcWatermarkHud';
        hud.setAttribute('aria-live', 'polite');
        hud.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:9999;padding:7px 13px;border-radius:999px;background:rgba(15,20,16,0.88);border:1px solid rgba(139,195,74,0.45);color:#8BC34A;font:600 12px/1.2 -apple-system,BlinkMacSystemFont,"SF Mono",monospace;box-shadow:0 4px 20px rgba(0,0,0,0.45);pointer-events:none;transition:opacity 0.2s ease;opacity:0;';
        global.document.body.appendChild(hud);
      }
      const effective = val === null ? _tcWatermarkThemeDefault() : Math.max(0, Math.min(0.65, Math.round(val * 100) / 100));
      const pct = Math.round(effective * 100);
      hud.textContent = pct === 0 ? 'Claw Watermark: OFF (0%)' : `Claw Watermark: ${pct}%${val === null ? ' (default)' : ''}`;
      hud.style.opacity = '1';
      if (_tcWatermarkHudTimer) clearTimeout(_tcWatermarkHudTimer);
      _tcWatermarkHudTimer = setTimeout(() => {
        if (hud) hud.style.opacity = '0';
      }, 1400);
    }
  }

  function _tcHandleWatermarkKeydown(event) {
    if (!event) return;
    // Trigger on Ctrl+Shift+<Key> or Ctrl+Alt/Option+<Key>
    const mod = event.ctrlKey && (event.shiftKey || event.altKey) && !event.metaKey;
    if (!mod) return;
    const k = event.key;
    const code = event.code;
    let delta = null;
    let reset = false;
    if (k === 'ArrowUp' || code === 'ArrowUp' || code === 'BracketRight' || k === '}' || k === ']') {
      delta = 0.02;
    } else if (k === 'ArrowDown' || code === 'ArrowDown' || code === 'BracketLeft' || k === '{' || k === '[') {
      delta = -0.02;
    } else if (k === '0' || code === 'Digit0' || k === ')') {
      reset = true;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (reset) {
      try { global.localStorage.removeItem(TC_WATERMARK_STORAGE_KEY); } catch (_) {}
      _tcApplyWatermarkOpacity(null, true);
      return;
    }
    const current = _tcReadWatermarkOpacity();
    const base = current === null ? _tcWatermarkThemeDefault() : current;
    const next = Math.max(0, Math.min(0.65, Math.round((base + delta) * 100) / 100));
    try { global.localStorage.setItem(TC_WATERMARK_STORAGE_KEY, String(next)); } catch (_) {}
    _tcApplyWatermarkOpacity(next, true);
  }

  function _tcInitWatermarkEasterEgg() {
    if (!global.document || !global.addEventListener) return;
    if (global._tcWatermarkEasterEggWired) return;
    global._tcWatermarkEasterEggWired = true;

    const initial = _tcReadWatermarkOpacity();
    if (initial !== null) _tcApplyWatermarkOpacity(initial, false);

    global.addEventListener('keydown', _tcHandleWatermarkKeydown, true);
    global.addEventListener('storage', (e) => {
      if (e && e.key === TC_WATERMARK_STORAGE_KEY) {
        _tcApplyWatermarkOpacity(_tcReadWatermarkOpacity(), false);
      }
    });

    // Also attach capture-phase listener inside #terminalFrame whenever ttyd loads/reloads
    const wireIframe = () => {
      try {
        const frame = global.document.getElementById('terminalFrame');
        const doc = frame && frame.contentDocument;
        if (doc && !doc._tcWatermarkKeyWired) {
          doc._tcWatermarkKeyWired = true;
          doc.addEventListener('keydown', _tcHandleWatermarkKeydown, true);
        }
      } catch (_) {}
    };
    global.addEventListener('DOMContentLoaded', () => {
      const initVal = _tcReadWatermarkOpacity();
      if (initVal !== null) _tcApplyWatermarkOpacity(initVal, false);
      const frame = global.document.getElementById('terminalFrame');
      if (frame) {
        frame.addEventListener('load', wireIframe);
        wireIframe();
      }
    });
    setInterval(wireIframe, 2000).unref?.();
  }

  _tcInitWatermarkEasterEgg();

  /**
   * Every focusable, enabled, actually-rendered control inside `dialogEl`,
   * in DOM order — same shape as `public/session.js#tcModalFocusables`.
   * @param {HTMLElement} dialogEl
   * @returns {HTMLElement[]}
   */
  function _tcModalBackdropFocusables(dialogEl) {
    const selector = 'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])';
    return Array.from(dialogEl.querySelectorAll(selector))
      .filter((el) => !el.disabled && el.getClientRects().length > 0);
  }

  /**
   * Generic Tab/Shift+Tab focus containment, and Escape-to-close, for
   * whichever open `.modal-backdrop` dialog `global.document.activeElement`
   * is currently inside (#3793/#3809, follow-up to #3677): `public/session.js`
   * already traps
   * its own dialogs this way (`onModalDialogKeydown`/`TC_MODAL_DIALOGS`),
   * but that list is private to session.js and knows nothing of
   * `public/ui.js`'s own ~19 `.modal-backdrop` dialogs (Settings/Edit
   * Session among them, the exact one #3793 reproduced 45 Tab presses
   * escaping) — `public/ui.js` is outside this car's file scope, so this
   * discovers an open dialog generically by selector instead of needing
   * ui.js to register anything.
   *
   * Checks for a competing `global.onModalDialogKeydown` (session.js's own
   * trap) AT EVENT TIME, not only once at install time: `public/session.html`
   * loads this file BEFORE `session.js`, so `onModalDialogKeydown` does not
   * exist yet when this file's own top-level code runs — an install-time-only
   * guard would install unconditionally, and once session.js later defines
   * and installs its own handler, both would process the same Tab keydown
   * and double-advance focus. Re-checking here instead makes correctness
   * independent of load order, while still behaving exactly as before on a
   * page that never defines `onModalDialogKeydown` at all.
   *
   * Escape-to-close (#3809, follow-up to #3793): `public/ui.js` wires every
   * one of its ~19 `.modal-backdrop` dialogs to close on a click directly
   * on the backdrop itself (`e.target === e.currentTarget`) — this reuses
   * that SAME existing listener generically, by calling `.click()` on the
   * backdrop element (a real click on it, matching that check exactly),
   * rather than ui.js needing to register anything or this file needing to
   * know any dialog's own close-function name. `globalSettingsModal` and
   * `fleetSettingsModal` already carry their own bespoke `document`-level
   * Escape handlers in ui.js (the latter closing first, over
   * `globalSettingsModal`, when both are open) — skipped here by id so a
   * second, generic handler never double-fires or races either one.
   * @param {{key: string, shiftKey?: boolean, preventDefault: Function}} e
   * @returns {void}
   */
  function _tcModalBackdropKeydown(e) {
    if (e.key !== 'Tab' && e.key !== 'Escape') return;
    if (typeof global.onModalDialogKeydown === 'function') return;
    const doc = global.document;
    const active = doc.activeElement;
    if (!active) return;
    const open = Array.from(doc.querySelectorAll('.modal-backdrop.open'));
    for (const backdrop of open) {
      const dialogEl = (typeof backdrop.matches === 'function' && backdrop.matches('[role="dialog"]'))
        ? backdrop : backdrop.querySelector('[role="dialog"]');
      if (!dialogEl || !dialogEl.contains(active)) continue;
      if (e.key === 'Escape') {
        if (backdrop.id === 'globalSettingsModal' || backdrop.id === 'fleetSettingsModal') return;
        e.preventDefault();
        if (typeof backdrop.click === 'function') backdrop.click();
        return;
      }
      const controls = _tcModalBackdropFocusables(dialogEl);
      e.preventDefault();
      if (!controls.length) return;
      const at = controls.indexOf(active);
      const next = e.shiftKey
        ? (at <= 0 ? controls.length - 1 : at - 1)
        : (at === -1 || at === controls.length - 1 ? 0 : at + 1);
      controls[next].focus();
      return;
    }
  }

  /**
   * Installs {@link _tcModalBackdropKeydown} unconditionally — coexistence
   * with session.js's own `onModalDialogKeydown` trap (session.html, which
   * loads this file BEFORE session.js as a plain, non-module script, making
   * its own top-level function/const declarations implicit globals) is
   * handled inside the handler itself, at event time, since a check here at
   * install time cannot yet see a global session.js has not defined yet.
   * @returns {void}
   */
  function _tcInitModalBackdropFocusTrap() {
    const doc = global.document;
    if (!doc || typeof doc.addEventListener !== 'function') return;
    doc.addEventListener('keydown', _tcModalBackdropKeydown);
  }
  _tcInitModalBackdropFocusTrap();

})(typeof window !== 'undefined' ? window : globalThis);
