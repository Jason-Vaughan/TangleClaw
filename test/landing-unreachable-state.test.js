'use strict';

/*
 * #709 — a dead server must not render as an endless "Connection lost.
 * Retrying…" toast behind a cached service-worker shell.
 *
 * The SW serves the app shell from cache with the backend completely gone, so
 * the page looks healthy while nothing behind it answers — and the toast said
 * exactly the same thing after one failure and after two hundred. Past a
 * bounded ceiling the client must stop claiming a transient blip and render
 * the real unreachable state: what host it is trying, that the shell may be
 * cached, and the concrete checks to run on the machine. Recovery stays
 * automatic; nothing reloads or redirects (no-UI-timers norm, #98/#268).
 *
 * #941 moved the ceiling from a count of failed attempts to ELAPSED TIME, and
 * moved the whole retry policy into public/reconnect-policy.js so this page
 * and the session page cannot disagree about when a server counts as gone.
 * These tests drive the page's real policy construction, lifted verbatim from
 * landing.js, against a controlled clock — so they measure the wiring the
 * operator actually gets, not a re-declaration of it.
 *
 * These tests LIFT the real functions out of public/landing.js and RUN them —
 * asserting on rendered state, since the whole defect is what the operator
 * sees. Same lift-and-run approach as test/degraded-reads-frontend.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration } = require('./helpers/lift');

const LANDING_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'landing.js'), 'utf8');
const API_HELPER_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
const SW_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
const RECONNECT_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'reconnect-policy.js'), 'utf8');
const UI_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

/**
 * Slice a top-level call statement out of source text by paren-matching.
 *
 * Used to lift the page's OWN policy construction rather than re-declaring it
 * here: a test that builds its own policy would keep passing if the page
 * stopped wiring one of the callbacks, which is precisely the failure #941 is
 * about (an escalation that existed but was never connected on one page).
 *
 * @param {string} src - File source text.
 * @param {string} head - Statement head, e.g. `const p = f(`.
 * @returns {string} The statement through its balanced closing paren + `;`.
 */
function liftCall(src, head) {
  const start = src.indexOf(head);
  assert.notEqual(start, -1, `${head} must exist`);
  const open = src.indexOf('(', start + head.length - 1);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return `${src.slice(start, i + 1)};`;
  }
  assert.fail(`${head} call must close`);
}

/** The real ceiling in ms, read from the policy source so the test follows it. */
function realCeilingMs() {
  const m = RECONNECT_SRC.match(/const DEFAULT_CEILING_MS = (\d+);/);
  assert.ok(m, 'DEFAULT_CEILING_MS must be declared');
  return Number(m[1]);
}

/** A DOM element stub covering what the connection-state code touches. */
function makeElement(tag) {
  const classSet = new Set();
  return {
    tagName: tag,
    id: '',
    innerHTML: '',
    textContent: '',
    get className() { return [...classSet].join(' '); },
    set className(v) { classSet.clear(); v.split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c)); },
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      contains: (c) => classSet.has(c)
    },
    setAttribute() {},
    appendChild() {}
  };
}

/**
 * The page's real connection-state wiring, in a sandbox whose clock and timers
 * the test drives.
 *
 * @param {object} sandbox - Partially built vm sandbox (mutated).
 * @param {string[]} extra - Additional source lines to run after the policy.
 * @returns {object} Controls: `advance(ms)`, `scheduled`.
 */
function installConnectionState(sandbox, extra) {
  const controls = { clock: 0, scheduled: [] };
  sandbox.Date = { now: () => controls.clock };
  sandbox.Math = Math;
  sandbox.setTimeout = (fn, ms) => { controls.scheduled.push({ fn, ms }); return controls.scheduled.length; };
  sandbox.clearTimeout = () => {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(RECONNECT_SRC, sandbox);
  vm.runInContext([
    liftDeclaration(LANDING_SRC, 'function esc(str)'),
    // The page's one writer of the toast, which setConnected and the
    // unreachable state show and hide it through.
    liftDeclaration(UI_SRC, 'function showToast('),
    liftDeclaration(UI_SRC, 'function hideToast('),
    liftDeclaration(LANDING_SRC, 'function renderUnreachableState()'),
    liftDeclaration(LANDING_SRC, 'function hideUnreachableState()'),
    ...extra,
    // The page's OWN construction — callbacks and all.
    liftCall(LANDING_SRC, 'const reconnectPolicy = tcCreateReconnectPolicy('),
    liftDeclaration(LANDING_SRC, 'async function retryConnectionNow()'),
    liftDeclaration(LANDING_SRC, 'function reportConnection(answered)'),
    liftDeclaration(LANDING_SRC, 'function setConnected(connected)'),
    'globalThis.reconnectPolicy = reconnectPolicy;',
    'globalThis.setConnected = setConnected;',
    'globalThis.retryConnectionNow = retryConnectionNow;'
  ].join('\n'), sandbox);
  controls.advance = (ms) => { controls.clock += ms; };
  // Every request since `ms` ago went unanswered: age the suspicion past the
  // policy's grace, so the next missing answer is the outage.
  controls.pastGrace = () => controls.advance(sandbox.TC_RECONNECT_DEFAULTS.graceMs);
  return controls;
}

/**
 * Build a sandbox running the real connection-state functions with a
 * test-controlled `loadProjects`.
 *
 * @returns {object} The vm context, with `elements` and clock controls attached.
 */
function loadConnectionState() {
  const elements = [makeElement('div')];
  elements[0].id = 'toast';

  const sandbox = {
    console,
    state: { connected: true },
    location: { origin: 'https://tc.example:3102' },
    // Mirrors the real contract: api() flips connectivity through
    // setConnected, and loadProjects rides on it. The test decides whether
    // the "server" answers.
    serverUp: false,
    document: {
      getElementById: (id) => elements.find((e) => e.id === id) || null,
      createElement: (tag) => makeElement(tag),
      body: { appendChild: (el) => { elements.push(el); } }
    }
  };
  sandbox.loadProjects = async () => { sandbox.setConnected(sandbox.serverUp); };

  const controls = installConnectionState(sandbox, []);
  sandbox.elements = elements;
  sandbox.controls = controls;
  return sandbox;
}

const overlay = (ctx) => ctx.elements.find((e) => e.id === 'unreachableState');
const toast = (ctx) => ctx.elements.find((e) => e.id === 'toast');

/** Probe once without the outage having outlived the ceiling. */
async function probeBelowCeiling(ctx) {
  ctx.controls.advance(Math.floor(realCeilingMs() / 4));
  await ctx.reconnectPolicy.retryNow();
}

/** Let the outage outlive the ceiling, then probe. */
async function probePastCeiling(ctx) {
  ctx.controls.advance(realCeilingMs());
  await ctx.reconnectPolicy.retryNow();
}

describe('dead server escalates to an honest unreachable state (#709)', () => {
  it('holds the toast below the ceiling, then renders the unreachable state', async () => {
    const ctx = loadConnectionState();
    ctx.setConnected(false);

    await probeBelowCeiling(ctx);
    await probeBelowCeiling(ctx);
    assert.equal(overlay(ctx), undefined,
      'below the ceiling this is still plausibly a blip — no overlay yet');
    assert.equal(toast(ctx).classList.contains('visible'), true,
      'the retry toast carries the state until the ceiling');

    await probePastCeiling(ctx);
    assert.ok(overlay(ctx), 'the ceiling must produce the unreachable state');
    assert.equal(overlay(ctx).classList.contains('visible'), true);
    assert.equal(toast(ctx).classList.contains('visible'), false,
      'the ambiguous toast stops claiming a blip once the state is honest');
  });

  it('names the origin, the cached-shell possibility, and the concrete checks', async () => {
    const ctx = loadConnectionState();
    ctx.setConnected(false);
    await probePastCeiling(ctx);

    const html = overlay(ctx).innerHTML;
    assert.match(html, /https:\/\/tc\.example:3102/, 'must name what it is trying to reach');
    assert.match(html, /cache/i, 'must say the shell may be cached — the honest part');
    assert.match(html, /launchctl list \| grep tangleclaw/);
    assert.match(html, /server\.err\.log/);
    assert.match(html, /retryConnectionNow/, 'must offer an explicit retry action');
  });

  it('the Retry button shows the attempt in flight (operator feedback, #709 smoke)', async () => {
    const ctx = loadConnectionState();
    ctx.setConnected(false);
    await probePastCeiling(ctx);

    // The button the overlay's markup renders, registered as the DOM would —
    // and pinned to the markup: if either side of the id seam renames, the
    // `if (btn)` guard silently no-ops the whole indicator, so the fixture id
    // must be provably the one the real overlay renders.
    assert.match(overlay(ctx).innerHTML, /id="unreachableRetryBtn"/,
      'the fixture id must match the id the rendered overlay actually carries');
    const btn = makeElement('button');
    btn.id = 'unreachableRetryBtn';
    btn.textContent = 'Retry now';
    btn.disabled = false;
    ctx.elements.push(btn);

    // A slow server answer: the press must read as working, not dead.
    let release;
    ctx.loadProjects = () => new Promise((resolve) => {
      release = () => { ctx.setConnected(false); resolve(); };
    });
    const pressed = ctx.retryConnectionNow();
    await new Promise((r) => setImmediate(r));
    assert.equal(btn.disabled, true, 'the press must disable the button while in flight');
    assert.equal(btn.textContent, 'Retrying…', 'the pause must say it is working');

    release();
    await pressed;
    assert.equal(btn.disabled, false, 'a failed attempt re-arms the button');
    assert.equal(btn.textContent, 'Retry now');
  });

  it('recovers automatically and re-arms the ceiling', async () => {
    const ctx = loadConnectionState();
    ctx.setConnected(false);
    await probePastCeiling(ctx);
    assert.equal(overlay(ctx).classList.contains('visible'), true);

    // The server comes back: the next background attempt succeeds.
    ctx.serverUp = true;
    await ctx.reconnectPolicy.retryNow();
    assert.equal(overlay(ctx).classList.contains('visible'), false,
      'recovery must dismiss the state without any operator action');

    // The outage clock reset: a fresh outage gets a fresh ceiling, not an
    // instant overlay just because the page has been open a long time.
    ctx.serverUp = false;
    ctx.setConnected(false);
    await probeBelowCeiling(ctx);
    assert.equal(overlay(ctx).classList.contains('visible'), false,
      'one failure after recovery is a blip again');
  });

  it('never reloads or redirects out of the unreachable state', () => {
    runNavigationPin();
  });
});

/** Shared by both suites: the three owning functions must not navigate. */
function runNavigationPin() {
  for (const decl of ['function renderUnreachableState()',
    'function hideUnreachableState()', 'async function retryConnectionNow()']) {
    const body = liftDeclaration(LANDING_SRC, decl);
    assert.doesNotMatch(body, /location\.reload|location\.href\s*=|location\.assign/,
      `${decl} must not navigate for the operator`);
  }
}

/*
 * The service-worker reality (Critic R-1 on the first round of this change):
 * on a SW-controlled page a dead server never REJECTS an /api fetch — sw.js
 * resolves it as either a cache-served 200 or a synthetic 503. The first
 * version of the escalation counted only fetch rejections, so the overlay was
 * unreachable in the exact scenario #709 names, and the tests above masked it
 * by synthesizing the connectivity signal. This suite drives the WHOLE chain —
 * the real sw.js response builders, the real api() from api-helper.js, the
 * real setConnected and the real reconnect policy — with fetch resolving the
 * shapes sw.js actually produces.
 */

/**
 * Build the full client chain with a controllable fetch.
 *
 * @param {Function} fetchImpl - What the "service worker" hands the page.
 * @returns {object} vm context with `elements` and clock controls attached.
 */
function loadFullChain(fetchImpl) {
  const elements = [makeElement('div')];
  elements[0].id = 'toast';
  const sandbox = {
    console,
    Response, Headers,
    state: { connected: true },
    location: { origin: 'https://tc.example:3102' },
    fetch: fetchImpl,
    document: {
      getElementById: (id) => elements.find((e) => e.id === id) || null,
      createElement: (tag) => makeElement(tag),
      body: { appendChild: (el) => { elements.push(el); } }
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(API_HELPER_SRC, sandbox);

  const controls = installConnectionState(sandbox, [
    // The page's own creation of api(); loadProjects rides on it.
    liftCall(LANDING_SRC, 'const api = window.tcCreateApi('),
    'async function loadProjects() { await api("/api/projects"); }',
    'globalThis.api = api;'
  ]);
  sandbox.elements = elements;
  sandbox.controls = controls;
  return sandbox;
}

/** Two unanswered project polls, a grace apart: an outage by the page's own rule. */
async function outage(ctx) {
  await ctx.loadProjects();
  assert.equal(ctx.state.connected, true, 'one missing answer shows nothing yet (#4418)');
  ctx.controls.pastGrace();
  await ctx.loadProjects();
}

describe('escalation works through the real service-worker response shapes (#709 R-1)', () => {
  it('the synthetic 503 counts as disconnected and reaches the overlay', async () => {
    const sw = swBuilders();
    const ctx = loadFullChain(async () => sw.err(new Error('Failed to fetch')));

    await outage(ctx);
    await probePastCeiling(ctx);

    assert.equal(ctx.state.connected, false,
      'a resolved 503 from the SW is a dead server, not a served answer');
    assert.ok(overlay(ctx), 'the ceiling must be reachable through the SW 503 shape');
    assert.equal(overlay(ctx).classList.contains('visible'), true);
  });

  it('a cache-served 200 is stale, not live: disconnected, no data, overlay reachable', async () => {
    const sw = swBuilders();
    const cached = new Response(JSON.stringify({ projects: [{ name: 'old' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
    const served = sw.mark(cached);
    const ctx = loadFullChain(async () => served.clone());

    const first = await ctx.api('/api/projects');
    assert.equal(first, null,
      'cache-fallback data must not be handed to the renderer as a live answer');
    ctx.controls.pastGrace();
    await ctx.api('/api/projects');
    assert.equal(ctx.state.connected, false,
      'a marked cache fallback means the server did not answer');

    await probePastCeiling(ctx);
    assert.ok(overlay(ctx), 'the ceiling must be reachable through the cache-fallback shape');
    assert.equal(overlay(ctx).classList.contains('visible'), true);
  });

  it('a genuine 200 still connects and recovers from the overlay', async () => {
    const sw = swBuilders();
    let serverUp = false;
    const ctx = loadFullChain(async () => serverUp
      ? new Response(JSON.stringify({ projects: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } })
      : sw.err(new Error('Failed to fetch')));

    await outage(ctx);
    await probePastCeiling(ctx);
    assert.equal(overlay(ctx).classList.contains('visible'), true);

    serverUp = true;
    await ctx.reconnectPolicy.retryNow();
    assert.equal(ctx.state.connected, true, 'a real answer reconnects');
    assert.equal(overlay(ctx).classList.contains('visible'), false,
      'recovery through the real api() dismisses the state');
  });

  it('the marker survives the real sw.js copy and the real api() reads it', async () => {
    const sw = swBuilders();
    const cached = new Response('{}', { status: 200 });
    const served = sw.mark(cached);
    assert.equal(served.headers.get('X-TC-Cache-Fallback'), '1',
      'sw.js must mark what it serves in place of a dead network');
    assert.equal(served.status, 200, 'the stand-in keeps the cached status');
  });
});

/** The REAL sw.js builders, lifted and run so the shapes cannot drift. */
function swBuilders() {
  const ctx = { Response, Headers, JSON, String };
  vm.createContext(ctx);
  vm.runInContext([
    liftDeclaration(SW_SRC, 'function _swErrorResponse(err)'),
    liftDeclaration(SW_SRC, 'function _withCacheFallbackMarker(cached)'),
    'globalThis.err = _swErrorResponse; globalThis.mark = _withCacheFallbackMarker;'
  ].join('\n'), ctx);
  return ctx;
}

/*
 * The proxied reality (#924, operator-observed): behind the Caddy ingress a
 * dead backend is not a failed fetch either — the gate ANSWERS for it with a
 * 502/503/504 whose body is empty or HTML. During the 2026-08-14 live smoke a
 * 40-second backend outage on the gate origin produced no toast and no
 * unreachable card; the dashboard looked connected throughout. The JSON test
 * is the discriminator: the server's own meaningful 5xxs (health 503,
 * tmux-dependency 503, Medusa-hub 502) are always `{error, code}` JSON and
 * must keep surfacing as route errors, never as outages.
 */
describe('escalation works through the gateway shapes (#924)', () => {
  // Verbatim what Caddy's reverse_proxy answers for a dead upstream: 502,
  // empty body, no content-type. `null` body, not '' — a string body makes
  // Response auto-attach text/plain, and the point is the header's absence.
  const caddy502 = () => new Response(null, { status: 502, statusText: 'Bad Gateway' });

  it('a gateway 502 counts as disconnected and reaches the overlay', async () => {
    const ctx = loadFullChain(async () => caddy502());

    const first = await ctx.api('/api/projects');
    assert.equal(first, null, 'a gateway page is not data');
    ctx.controls.pastGrace();
    await ctx.api('/api/projects');
    assert.equal(ctx.state.connected, false,
      'the gate answering FOR the backend is the backend not answering');

    await probePastCeiling(ctx);
    assert.ok(overlay(ctx), 'the ceiling must be reachable through the proxied shape');
    assert.equal(overlay(ctx).classList.contains('visible'), true);
  });

  it('an HTML 503/504 from the gate counts as disconnected too', async () => {
    for (const status of [503, 504]) {
      const ctx = loadFullChain(async () => new Response('<html><body>error</body></html>',
        { status, headers: { 'Content-Type': 'text/html' } }));
      await outage(ctx);
      assert.equal(ctx.state.connected, false, `HTML ${status} must classify as an outage`);
    }
  });

  it("the server's own JSON 5xxs stay route errors, never outages", async () => {
    // The real shapes lib/errorResponse produces: tmux-dependency 503 and
    // Medusa-hub 502, both JSON with {error, code}.
    const shapes = [
      [503, { error: 'tmux did not answer', code: 'TMUX_UNAVAILABLE' }],
      [502, { error: 'Medusa hub unreachable', code: 'MEDUSA_SEND_FAILED' }]
    ];
    for (const [status, body] of shapes) {
      const ctx = loadFullChain(async () => new Response(JSON.stringify(body),
        { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
      const out = await ctx.api('/api/medusa-ish');
      assert.equal(out, null);
      assert.equal(ctx.state.connected, true,
        `a JSON ${status} is the server SPEAKING — it must not flip connectivity`);
      assert.equal(ctx.api.lastError, body.error, 'the route error must surface');
      assert.equal(ctx.api.lastErrorCode, body.code);
    }
  });

  it('recovery still works after a gateway outage', async () => {
    let gatewayDown = true;
    const ctx = loadFullChain(async () => gatewayDown
      ? caddy502()
      : new Response(JSON.stringify({ projects: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await outage(ctx);
    await probePastCeiling(ctx);
    assert.equal(overlay(ctx).classList.contains('visible'), true);

    gatewayDown = false;
    await ctx.reconnectPolicy.retryNow();
    assert.equal(ctx.state.connected, true);
    assert.equal(overlay(ctx).classList.contains('visible'), false,
      'the backend returning through the gate dismisses the state');
  });
});

describe('a short stall shows nothing on the dashboard (#4418)', () => {
  /** The dashboard's chain on a server that is up or down as the case says. */
  function chain() {
    const asked = [];
    const server = { up: false };
    const ctx = loadFullChain(async (url) => {
      asked.push(url);
      if (!server.up) throw new TypeError('Failed to fetch');
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    return { ctx, asked, server };
  }

  it('several polls failing in one stall, and the next one answered: no toast at all', async () => {
    const { ctx, server } = chain();
    await Promise.all([ctx.loadProjects(), ctx.api('/api/ports'), ctx.api('/api/awareness')]);
    assert.equal(ctx.state.connected, true);
    assert.equal(toast(ctx).classList.contains('visible'), false);
    ctx.controls.advance(3500);
    server.up = true;
    await ctx.loadProjects();
    ctx.controls.advance(60000);
    server.up = false;
    await ctx.loadProjects();
    assert.equal(toast(ctx).classList.contains('visible'), false, 'neither "Connection lost" nor "Reconnected"');
    assert.equal(ctx.reconnectPolicy.isOutage(), false);
  });

  it('a failure makes the page check by itself, with a light request that leaves api.lastError alone', async () => {
    const { ctx, asked } = chain();
    await ctx.loadProjects();
    ctx.api.lastError = 'the reason of another request';
    const check = ctx.controls.scheduled.find((t) => t.ms < ctx.TC_RECONNECT_DEFAULTS.graceMs);
    ctx.controls.pastGrace();
    await check.fn();
    assert.deepEqual(asked, ['/api/projects', '/api/version'], 'not the whole project list, on a host that is already slow');
    assert.equal(ctx.api.lastError, 'the reason of another request');
    assert.equal(ctx.state.connected, false, 'the check found the outage; no poll was needed');
    assert.match(toast(ctx).textContent, /Connection lost/);
  });

  it('every request path of the page reports to the policy, never straight to the toast', () => {
    assert.equal(LANDING_SRC.match(/window\.tcCreateApi\(\{ setConnected: reportConnection \}\)/g).length, 2);
    assert.match(LANDING_SRC, /window\.tcCreateApi\(\{\s*setConnected: \(up\) => \{ answered = up; reportConnection\(up\); \}\s*\}\)/,
      'the project list\'s request keeps its own outcome and reports it all the same');
    assert.equal(LANDING_SRC.match(/window\.tcCreateApi\(/g).length, 4, 'the fourth is the policy\'s own check, which reports to the policy\'s callback');
    assert.doesNotMatch(LANDING_SRC, /tcCreateApi\(\{ setConnected \}/);
    const calls = LANDING_SRC.match(/^.*\bsetConnected\((true|false)\).*$/gm).map((l) => l.trim());
    assert.deepEqual(calls, ['onDown: () => setConnected(false),', 'onUp: () => setConnected(true),']);
  });
});

describe('unreachable-state functions never navigate (source pin)', () => {
  it('never reloads or redirects out of the unreachable state', () => {
    // The no-UI-timers norm (#98, #268): honest state plus explicit user
    // action, not a blind refresh. Pinned against the source of the three
    // functions that own this state.
    runNavigationPin();
  });
});
