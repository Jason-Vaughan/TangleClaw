'use strict';

/*
 * Frontend regression tests for #80 — the shared api() helper must surface
 * server error messages via a `lastError` side-channel so form handlers can
 * render the real 4xx/5xx reason instead of a generic "Check server logs"
 * fallback.
 *
 * After #82 the api()/apiMutate() implementations live in a single shared
 * module at public/api-helper.js exposed via window.tcCreateApi /
 * window.tcCreateApiMutate factories. landing.js, session.js, and
 * openclaw-view.js call the factories at module load. These tests load the
 * shared helper into a vm sandbox once, build a per-page api() via the
 * factory, and exercise each branch.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HELPER_PATH = path.join(__dirname, '..', 'public', 'api-helper.js');
const HELPER_SRC = fs.readFileSync(HELPER_PATH, 'utf8');

/**
 * Build a sandbox with fetch + an optional setConnected stub, evaluate the
 * shared api-helper into it, and create an api() via the factory. Mirrors
 * the way each page script binds the helper at module load: landing.js and
 * session.js pass `setConnected`; openclaw-view.js does not.
 *
 * @param {Function} fetchImpl - async (url, opts) => ({ ok, status, json })
 * @param {object} [opts]
 * @param {boolean} [opts.withSetConnected=true] - Pass a setConnected hook
 *   to the factory (true mirrors landing/session, false mirrors openclaw).
 * @returns {object} sandbox with { api, apiMutate, setConnectedCalls }
 */
function buildApi(fetchImpl, opts = {}) {
  const withSetConnected = opts.withSetConnected !== false;
  const setConnectedCalls = [];
  const sandbox = {
    console: { error() {}, log() {} },
    fetch: fetchImpl,
    Error,
    TypeError,
    window: {}
  };
  vm.createContext(sandbox);
  vm.runInContext(HELPER_SRC, sandbox);

  const factoryOpts = withSetConnected
    ? { setConnected: (v) => { setConnectedCalls.push(v); } }
    : undefined;
  const api = sandbox.window.tcCreateApi(factoryOpts);
  const apiMutate = sandbox.window.tcCreateApiMutate(api);
  return { api, apiMutate, setConnectedCalls, window: sandbox.window };
}

/**
 * Minimal fake Response object matching what api() reads: ok, status, json().
 * @param {number} status
 * @param {object} body
 */
function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

describe('Frontend api() helper — lastError side-channel (#80)', () => {
  // The same factory backs all three pages. We exercise both bindings
  // (with/without setConnected) to mirror the real call sites.
  for (const [label, withSetConnected] of [
    ['landing.js / session.js binding (with setConnected)', true],
    ['openclaw-view.js binding (no setConnected)', false]
  ]) {
    describe(label, () => {
      it('surfaces server error message via api.lastError on 4xx', async () => {
        const ctx = buildApi(
          async () => fakeResponse(409, { error: 'Directory "Foo" already exists in /projects', code: 'CONFLICT' }),
          { withSetConnected }
        );
        const result = await ctx.api('/api/projects', { method: 'POST' });
        assert.equal(result, null, 'non-OK response must return null (callers check !result)');
        assert.equal(ctx.api.lastError, 'Directory "Foo" already exists in /projects');
        assert.equal(ctx.api.lastErrorCode, 'CONFLICT');
      });

      it('surfaces generic HTTP code when server body has no error field', async () => {
        const ctx = buildApi(async () => fakeResponse(500, {}), { withSetConnected });
        await ctx.api('/api/broken');
        assert.equal(ctx.api.lastError, 'HTTP 500');
        assert.equal(ctx.api.lastErrorCode, null);
      });

      it('clears lastError on a successful response', async () => {
        const ctx = buildApi(async () => fakeResponse(200, { ok: true }), { withSetConnected });
        // Pre-seed a stale error to prove the success path resets it
        ctx.api.lastError = 'stale';
        ctx.api.lastErrorCode = 'STALE';
        const result = await ctx.api('/api/health');
        assert.deepEqual(result, { ok: true });
        assert.equal(ctx.api.lastError, null);
        assert.equal(ctx.api.lastErrorCode, null);
      });

      it('populates lastError on a network error (TypeError: Failed to fetch)', async () => {
        const ctx = buildApi(async () => {
          const err = new TypeError('Failed to fetch');
          throw err;
        }, { withSetConnected });
        const result = await ctx.api('/api/unreachable');
        assert.equal(result, null);
        assert.equal(ctx.api.lastError, 'Connection lost.');
      });
    });
  }

  describe('landing.js / session.js — setConnected integration', () => {
    it('calls setConnected(false) on network error', async () => {
      const ctx = buildApi(async () => { throw new TypeError('Failed to fetch'); });
      await ctx.api('/api/health');
      assert.ok(ctx.setConnectedCalls.includes(false), 'network error must flip connected=false');
    });

    it('calls setConnected(true) on success', async () => {
      const ctx = buildApi(async () => fakeResponse(200, { ok: true }));
      await ctx.api('/api/health');
      assert.ok(ctx.setConnectedCalls.includes(true), 'success must flip connected=true');
    });

    it('a refusal reports the server as answering, never as gone (#4418)', async () => {
      const body = { error: 'nope', code: 'NOPE', files: ['a'] };
      for (const status of [400, 409, 500, 503]) {
        const ctx = buildApi(async () => ({ ...fakeResponse(status, body), headers: { get: (name) => (name === 'content-type' ? 'application/json' : null) } }));
        assert.equal(await ctx.api('/api/thing'), null);
        assert.deepEqual(ctx.setConnectedCalls, [true], `HTTP ${status}`);
        assert.deepEqual([ctx.api.lastError, ctx.api.lastErrorCode, ctx.api.lastBody], ['nope', 'NOPE', body]);
      }
    });
  });

  describe('openclaw-view.js — no setConnected branch', () => {
    it('does not throw when setConnected is omitted', async () => {
      const ctx = buildApi(async () => fakeResponse(200, { ok: true }), { withSetConnected: false });
      const result = await ctx.api('/api/health');
      assert.deepEqual(result, { ok: true });
    });

    it('still surfaces "Connection lost." on network error even without setConnected', async () => {
      const ctx = buildApi(async () => { throw new TypeError('Failed to fetch'); }, { withSetConnected: false });
      await ctx.api('/api/unreachable');
      assert.equal(ctx.api.lastError, 'Connection lost.');
    });
  });

  describe('apiMutate factory', () => {
    it('sends method + JSON body through the bound api()', async () => {
      let captured = null;
      const ctx = buildApi(async (url, opts) => {
        captured = { url, opts };
        return fakeResponse(200, { ok: true });
      });
      const result = await ctx.apiMutate('/api/projects', 'POST', { name: 'Foo' });
      assert.deepEqual(result, { ok: true });
      assert.equal(captured.url, '/api/projects');
      assert.equal(captured.opts.method, 'POST');
      assert.equal(captured.opts.headers['Content-Type'], 'application/json');
      assert.equal(captured.opts.body, JSON.stringify({ name: 'Foo' }));
    });

    it('propagates lastError from the bound api() on 4xx', async () => {
      const ctx = buildApi(async () => fakeResponse(409, { error: 'taken', code: 'CONFLICT' }));
      const result = await ctx.apiMutate('/api/projects', 'POST', {});
      assert.equal(result, null);
      assert.equal(ctx.api.lastError, 'taken');
      assert.equal(ctx.api.lastErrorCode, 'CONFLICT');
    });
  });

  describe('Factory exposes both helpers on window', () => {
    it('exposes tcCreateApi and tcCreateApiMutate', () => {
      const ctx = buildApi(async () => fakeResponse(200, {}));
      assert.equal(typeof ctx.window.tcCreateApi, 'function');
      assert.equal(typeof ctx.window.tcCreateApiMutate, 'function');
    });
  });
});

// ── #3515: in-flight request tracking -- slow-request warning + pagehide teardown ──

/** Load the helper into a bare sandbox and return its window globals. */
function helperGlobals() {
  const sandbox = { console: { error() {}, log() {} }, fetch: async () => fakeResponse(200, {}), Error, TypeError, window: {} };
  vm.createContext(sandbox);
  vm.runInContext(HELPER_SRC, sandbox);
  return sandbox.window;
}

/** A controllable clock plus a fake interval that only runs when ticked. */
function fakeTimers() {
  let now = 1000;
  const intervals = new Map();
  let nextId = 0;
  return {
    now: () => now,
    advance(ms) { now += ms; for (const fn of [...intervals.values()]) fn(); },
    setInterval(fn) { nextId += 1; intervals.set(nextId, fn); return nextId; },
    clearInterval(id) { intervals.delete(id); },
    active: () => intervals.size
  };
}

/** A fake AbortController whose signal records aborts. */
function fakeController() {
  const signal = { aborted: false };
  return { signal, abort() { signal.aborted = true; } };
}

describe('tcCreateRequestTracker (#3515)', () => {
  it('warns ONCE when a request passes 3s, and clears ONCE when none is slow', () => {
    const w = helperGlobals();
    const t = fakeTimers();
    const events = [];
    const tracker = w.tcCreateRequestTracker({
      now: t.now, setInterval: t.setInterval, clearInterval: t.clearInterval, makeController: null,
      onPressure: (info) => events.push(['pressure', info.slow, info.inFlight]), onRelief: () => events.push(['relief'])
    });
    const a = tracker.begin('/api/projects');
    tracker.begin('/api/ports');
    t.advance(2999);
    assert.deepEqual(events, [], 'not yet');
    t.advance(1);
    t.advance(500);
    assert.deepEqual(events, [['pressure', 2, 2]], 'fires once, not on every tick');
    assert.equal(tracker.isUnderPressure(), true);
    tracker.end(a);
    assert.deepEqual(events, [['pressure', 2, 2]], 'one request is still slow');
    tracker.end({ id: 2 });
    assert.deepEqual(events, [['pressure', 2, 2], ['relief']]);
    assert.equal(t.active(), 0, 'the timer stops once nothing is in flight');
  });

  it('runs the timer only while something is in flight', () => {
    const w = helperGlobals();
    const t = fakeTimers();
    const tracker = w.tcCreateRequestTracker({ now: t.now, setInterval: t.setInterval, clearInterval: t.clearInterval, makeController: null });
    assert.equal(t.active(), 0);
    const h = tracker.begin('/x');
    assert.equal(t.active(), 1);
    tracker.end(h);
    assert.equal(t.active(), 0);
  });

  it('a presentation hook that throws never breaks tracking, and relief still fires', () => {
    const w = helperGlobals();
    const t = fakeTimers();
    let relieved = false;
    const tracker = w.tcCreateRequestTracker({
      now: t.now, setInterval: t.setInterval, clearInterval: t.clearInterval, makeController: null,
      onPressure: () => { throw new Error('presenter broke'); }, onRelief: () => { relieved = true; }
    });
    const h = tracker.begin('/x');
    assert.doesNotThrow(() => t.advance(3000));
    assert.equal(tracker.isUnderPressure(), true);
    tracker.end(h);
    assert.equal(relieved, true);
  });

  it('teardown aborts every request it can, and attach wires it to pagehide', () => {
    const w = helperGlobals();
    const listeners = {};
    const win = { addEventListener: (type, fn) => { listeners[type] = fn; } };
    const tracker = w.tcCreateRequestTracker({ setInterval: null, makeController: fakeController });
    tracker.attach(win);
    const a = tracker.begin('/a');
    const b = tracker.begin('/b');
    assert.equal(typeof listeners.pagehide, 'function');
    listeners.pagehide();
    assert.equal(a.signal.aborted, true);
    assert.equal(b.signal.aborted, true);
    assert.equal(a.abortedByTeardown(), true);
  });

  it('a caller\'s own signal is kept: the tracker makes no controller for it', () => {
    const w = helperGlobals();
    let made = 0;
    const tracker = w.tcCreateRequestTracker({ setInterval: null, makeController: () => { made++; return fakeController(); } });
    const own = { aborted: false };
    const h = tracker.begin('/x', own);
    assert.equal(h.signal, undefined);
    assert.equal(made, 0);
    tracker.teardown();
    assert.equal(h.abortedByTeardown(), false, 'teardown cannot abort what it does not own');
  });

  it('with no AbortController available, requests are still tracked and warned about', () => {
    const w = helperGlobals();
    const t = fakeTimers();
    let pressured = false;
    const tracker = w.tcCreateRequestTracker({ now: t.now, setInterval: t.setInterval, clearInterval: t.clearInterval, makeController: null, onPressure: () => { pressured = true; } });
    const h = tracker.begin('/x');
    assert.equal(h.signal, undefined);
    assert.equal(tracker.inFlightCount(), 1);
    t.advance(3000);
    assert.equal(pressured, true);
    tracker.teardown();
    assert.equal(h.abortedByTeardown(), false);
  });
});

describe('api() with a request tracker (#3515)', () => {
  /** Build an api() over an injected tracker and fetch. */
  function apiWith(fetchImpl, tracker) {
    const calls = [];
    const sandbox = { console: { error: (...a) => calls.push(a) }, fetch: fetchImpl, Error, TypeError, window: {} };
    vm.createContext(sandbox);
    vm.runInContext(HELPER_SRC, sandbox);
    const connected = [];
    const api = sandbox.window.tcCreateApi({ setConnected: (v) => connected.push(v), requestTracker: tracker });
    return { api, connected, consoleErrors: calls, window: sandbox.window };
  }

  it('passes the tracker\'s signal to fetch and ends tracking when the request settles', async () => {
    const w = helperGlobals();
    const tracker = w.tcCreateRequestTracker({ setInterval: null, makeController: fakeController });
    let seenSignal = null;
    const { api } = apiWith(async (_url, opts) => { seenSignal = opts && opts.signal; return fakeResponse(200, { ok: 1 }); }, tracker);
    assert.deepEqual(JSON.parse(JSON.stringify(await api('/api/projects'))), { ok: 1 });
    assert.ok(seenSignal && seenSignal.aborted === false);
    assert.equal(tracker.inFlightCount(), 0);
  });

  it('a request aborted by pagehide resolves null QUIETLY: no disconnect, no error, no console noise', async () => {
    const w = helperGlobals();
    const tracker = w.tcCreateRequestTracker({ setInterval: null, makeController: fakeController });
    let rejectFetch;
    const { api, connected, consoleErrors } = apiWith(() => new Promise((_resolve, reject) => { rejectFetch = reject; }), tracker);
    const pending = api('/api/projects');
    tracker.teardown();
    rejectFetch(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
    assert.equal(await pending, null);
    assert.deepEqual(connected, [], 'a page closing is not an outage');
    assert.equal(api.lastError, null);
    assert.deepEqual(consoleErrors, []);
    assert.equal(tracker.inFlightCount(), 0);
  });

  it('a real failure (not a teardown) is still reported exactly as before', async () => {
    const w = helperGlobals();
    const tracker = w.tcCreateRequestTracker({ setInterval: null, makeController: fakeController });
    const { api, connected } = apiWith(async () => { throw new TypeError('Failed to fetch'); }, tracker);
    assert.equal(await api('/api/projects'), null);
    assert.deepEqual(connected, [false]);
    assert.equal(api.lastError, 'Connection lost.');
    assert.equal(tracker.inFlightCount(), 0);
  });

  it('requestTracker: null turns tracking off and fetch receives the caller\'s options object untouched', async () => {
    const sent = { method: 'GET' };
    let seen = null;
    const { api } = apiWith(async (_url, opts) => { seen = opts; return fakeResponse(200, {}); }, null);
    await api('/api/x', sent);
    assert.equal(seen.signal, undefined, 'no signal is added');
    assert.equal(seen.method, 'GET');
  });
});

describe('tcRequestPressureBanner (#3515)', () => {
  /** A document with just enough DOM for the banner. */
  function miniDoc() {
    const byId = {};
    const body = {
      children: [],
      appendChild(el) { this.children.push(el); el.parentNode = this; byId[el.id] = el; },
      removeChild(el) { this.children = this.children.filter((c) => c !== el); delete byId[el.id]; el.parentNode = null; }
    };
    return {
      body,
      getElementById: (id) => byId[id] || null,
      createElement: () => ({ id: '', attrs: {}, style: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v; } })
    };
  }

  it('shows one polite status banner on pressure, updates it, and removes it on relief', () => {
    const w = helperGlobals();
    const doc = miniDoc();
    const banner = w.tcRequestPressureBanner(doc);
    banner.onPressure({ slow: 1, inFlight: 1, oldestMs: 3100 });
    banner.onPressure({ slow: 2, inFlight: 3, oldestMs: 4000 });
    assert.equal(doc.body.children.length, 1, 'one banner, never stacked');
    const el = doc.getElementById('tcRequestPressureBanner');
    assert.equal(el.attrs.role, 'status');
    assert.equal(el.attrs['aria-live'], 'polite');
    assert.match(el.textContent, /2 requests waiting over 3s/);
    banner.onRelief();
    assert.equal(doc.getElementById('tcRequestPressureBanner'), null);
    assert.doesNotThrow(() => banner.onRelief(), 'relief with nothing shown is a no-op');
  });

  /**
   * `miniDoc` with a top bar whose bottom edge the test moves, a body the
   * phone keyboard may have shifted, a ResizeObserver it can fire, and the
   * document's own listeners. `tabs` makes it the v6 page: the bottom edges of
   * the workspace tabs and of the pane that holds them, both movable too.
   * `high` is the banner's height once it has its words.
   * @param {{bottom: number, bodyTop?: number, tabs?: {bottom: number, pane: number}, high?: number, windowHeight?: number}} opts
   * @returns {{doc: object, box: object, bar: object, page: object, showTabs: Function, asked: string[], observers: object[], listeners: object[]}}
   */
  function barDoc(opts) {
    const doc = miniDoc();
    const box = { bottom: opts.bottom };
    const bar = { getBoundingClientRect: () => ({ bottom: box.bottom }) };
    const page = {};
    const parts = { '.dash-bar, #banner': bar, '#v6ShellRoot': opts.tabs ? page : null };
    /** Draw the workspace tabs, as a new element each time, the way the v6 page does. */
    const showTabs = (at) => {
      const pane = { getBoundingClientRect: () => ({ bottom: tabs.at.pane }) };
      const tabs = { at, getBoundingClientRect: () => ({ bottom: tabs.at.bottom }), closest: (sel) => (sel === '.v6-shell-view' ? pane : null) };
      parts['.v6-workspace-bar'] = tabs;
      return tabs;
    };
    if (opts.tabs) showTabs(opts.tabs);
    const asked = [];
    const observers = [];
    const listeners = [];
    const same = (l, type, fn, o) => l.type === type && l.fn === fn && Boolean(l.o && l.o.capture) === Boolean(o && o.capture);
    doc.querySelector = (sel) => { asked.push(sel); return parts[sel] || null; };
    doc.addEventListener = (type, fn, o) => { listeners.push({ type, fn, o }); };
    doc.removeEventListener = (type, fn, o) => {
      const i = listeners.findIndex((l) => same(l, type, fn, o));
      if (i >= 0) listeners.splice(i, 1);
    };
    const make = doc.createElement;
    doc.createElement = (tag) => Object.defineProperty(make(tag), 'offsetHeight', { get() { return this.textContent ? opts.high || 32 : 16; } });
    doc.body.getBoundingClientRect = () => ({ top: opts.bodyTop || 0 });
    doc.defaultView = { innerHeight: opts.windowHeight || 800, ResizeObserver: class {
      constructor(fn) { this.fire = fn; this.targets = []; this.observed = []; observers.push(this); }
      get watching() { return this.targets[this.targets.length - 1] || null; }
      observe(el, o) { this.targets.push(el); this.observed.push(el); this.box = o && o.box; }
      unobserve(el) { this.targets = this.targets.filter((x) => x !== el); }
      disconnect() { this.targets = []; }
    } };
    return { doc, box, bar, page, showTabs, asked, observers, listeners };
  }
  const shown = (doc) => doc.getElementById('tcRequestPressureBanner').style;

  it('sits just under the top bar, never at the bottom over the footer readings and composer, and lets clicks through (#3846)', () => {
    for (const bottom of [42, 94, 210]) {
      const p = barDoc({ bottom });
      helperGlobals().tcRequestPressureBanner(p.doc).onPressure({ slow: 1 });
      assert.equal(shown(p.doc).top, `${bottom + 8}px`);
      assert.doesNotMatch(shown(p.doc).cssText, /bottom\s*:/, 'nothing ties it to the bottom edge');
      assert.match(shown(p.doc).cssText, /position:fixed;/, 'it takes no room, so nothing on the page moves');
      assert.match(shown(p.doc).cssText, /pointer-events:none;/);
      assert.match(shown(p.doc).cssText, /width:max-content;max-width:calc\(100vw - 32px\);/, 'a phone gets the full width, not the half right of `left:50%`');
      assert.deepEqual(p.asked, ['.dash-bar, #banner', '.v6-workspace-bar', '#v6ShellRoot'], 'the dashboard\'s bar, or the session page\'s, which has no v6 page');
    }
  });

  it('follows the top bar while it is up, and stops when the server answers (#3846)', () => {
    const p = barDoc({ bottom: 42 });
    const banner = helperGlobals().tcRequestPressureBanner(p.doc);
    banner.onPressure({ slow: 1 });
    assert.equal(p.observers.length, 1);
    assert.strictEqual(p.observers[0].watching, p.bar);
    assert.equal(p.observers[0].box, 'border-box', 'padding, such as a phone\'s safe area, counts too');
    p.box.bottom = 94;
    p.observers[0].fire();
    assert.equal(shown(p.doc).top, '102px', 'a chat header docking in the bar pushes the banner down with it');
    banner.onRelief();
    assert.equal(p.observers[0].watching, null);
    banner.onPressure({ slow: 1 });
    assert.equal(p.observers.length, 2, 'the next slow spell watches afresh');
  });

  it('counts from a body the phone keyboard has shifted, and from the window when there is no bar showing (#3846)', () => {
    const shifted = barDoc({ bottom: 94, bodyTop: 60 });
    helperGlobals().tcRequestPressureBanner(shifted.doc).onPressure({ slow: 1 });
    assert.equal(shown(shifted.doc).top, '42px');
    const gone = barDoc({ bottom: 0 });
    helperGlobals().tcRequestPressureBanner(gone.doc).onPressure({ slow: 1 });
    assert.equal(shown(gone.doc).top, 'calc(env(safe-area-inset-top, 0px) + 8px)');
    const none = miniDoc();
    helperGlobals().tcRequestPressureBanner(none).onPressure({ slow: 1 });
    assert.equal(shown(none).top, 'calc(env(safe-area-inset-top, 0px) + 8px)');
  });

  /** Where the banner goes on a v6 page laid out like this. */
  const topOn = (opts) => {
    const p = barDoc(opts);
    helperGlobals().tcRequestPressureBanner(p.doc).onPressure({ slow: 1 });
    return shown(p.doc).top;
  };

  it('sits under the v6 workspace tabs, and under the top bar when they are not showing (#3891)', () => {
    assert.equal(topOn({ bottom: 115, tabs: { bottom: 160, pane: 740 } }), '168px', 'a chat, where the tabs touch the top bar');
    assert.equal(topOn({ bottom: 332, tabs: { bottom: 377, pane: 636 }, high: 64, windowHeight: 640 }), '385px', 'the same on a 320px phone');
    assert.equal(topOn({ bottom: 37, tabs: { bottom: 57, pane: 711 } }), '65px', 'scrolled part of the way under the top bar');
    assert.equal(topOn({ bottom: 115, tabs: { bottom: 85, pane: 740 } }), '123px', 'scrolled out of sight under it');
    assert.equal(topOn({ bottom: 115, tabs: { bottom: -35, pane: 740 } }), '123px', 'scrolled off the top of the window');
    assert.equal(topOn({ bottom: 67, tabs: { bottom: 0, pane: 0 } }), '75px', 'Classic view: the v6 page is there but hidden');
  });

  it('comes down again when the pane that holds the tabs scrolls back to the top (#3891)', () => {
    const p = barDoc({ bottom: 115, tabs: { bottom: 85, pane: 740 } });
    const banner = helperGlobals().tcRequestPressureBanner(p.doc);
    banner.onPressure({ slow: 1 });
    banner.onPressure({ slow: 2 });
    assert.deepEqual(p.listeners.map((l) => [l.type, l.o.capture, l.o.passive]), [['scroll', true, true]],
      'one listener, however often it is told: capture, because a nested pane\'s scroll does not bubble');
    p.doc.querySelector('.v6-workspace-bar').at = { bottom: 160, pane: 740 };
    p.listeners[0].fn();
    assert.equal(shown(p.doc).top, '168px');
    banner.onRelief();
    assert.deepEqual(p.listeners, [], 'nothing left listening once the server answers');
    assert.deepEqual(p.observers[0].targets, []);
  });

  it('keeps clear of the tabs when the v6 page redraws them, and when a panel above moves them (#3891)', () => {
    const p = barDoc({ bottom: 37, tabs: { bottom: 152, pane: 711 } });
    helperGlobals().tcRequestPressureBanner(p.doc).onPressure({ slow: 1 });
    const first = p.doc.querySelector('.v6-workspace-bar');
    const [watch] = p.observers;
    const times = (list, parts) => parts.map((part) => list.filter((el) => el === part).length);
    assert.deepEqual(times(watch.targets, [p.bar, p.page, first]), [1, 1, 1]);
    // A redraw takes the old tabs off the page, which the observer reports.
    const redrawn = p.showTabs({ bottom: 202, pane: 711 });
    watch.fire();
    assert.equal(shown(p.doc).top, '210px', 'measured from the tabs on the page now');
    assert.deepEqual(times(watch.targets, [p.bar, p.page, first, redrawn]), [1, 1, 0, 1], 'the new tabs are watched in place of the old');
    assert.deepEqual(times(watch.observed, [p.bar, p.page]), [1, 1], 'watching the top bar again here would be a page error');
    // A panel opening moves the tabs without resizing them; the page shrinks.
    redrawn.at = { bottom: 233, pane: 711 };
    watch.fire();
    assert.equal(shown(p.doc).top, '241px');
    assert.equal(p.observers.length, 1);
  });

  it('stays under the top bar when there is no room under the tabs, not on the footer or off the screen (#3891)', () => {
    assert.equal(topOn({ bottom: 115, tabs: { bottom: 716, pane: 740 } }), '123px', 'Global Rules open over a chat at 1280px: under the tabs is the footer');
    assert.equal(topOn({ bottom: 182, tabs: { bottom: 805, pane: 760 }, high: 64, windowHeight: 640 }), '190px', 'Admin Fleet open on a 320px phone: under the tabs is off the screen');
    assert.equal(topOn({ bottom: 37, tabs: { bottom: 708, pane: 748 } }), '716px', 'it just fits under them');
    assert.equal(topOn({ bottom: 37, tabs: { bottom: 708, pane: 900 }, windowHeight: 747 }), '45px', 'the pane runs on past the bottom of the window');
    assert.equal(topOn({ bottom: 165, tabs: { bottom: 210, pane: 240 } }), '173px', 'a window too short to fit it anywhere');
  });

  it('with no document body it does nothing and does not throw', () => {
    const w = helperGlobals();
    const banner = w.tcRequestPressureBanner(null);
    assert.doesNotThrow(() => banner.onPressure({ slow: 1 }));
    assert.doesNotThrow(() => banner.onRelief());
  });
});

describe('tcCreatePollCoalescer (#3515)', () => {
  /** An in-memory BroadcastChannel bus: every channel on it hears every other one. */
  function bus() {
    const members = [];
    return {
      makeChannel() {
        const ch = {
          onmessage: null,
          closed: false,
          postMessage(msg) {
            if (ch.closed) throw new Error('closed');
            for (const m of members) if (m !== ch && !m.closed && m.onmessage) m.onmessage({ data: JSON.parse(JSON.stringify(msg)) });
          },
          close() { ch.closed = true; }
        };
        members.push(ch);
        return ch;
      }
    };
  }

  /** A tab on the bus with its own visibility and a clock shared by the test. */
  function tab(w, b, id, clock, hidden = false) {
    const doc = { hidden };
    const c = w.tcCreatePollCoalescer({ makeChannel: b.makeChannel, doc, now: clock.now, makeId: () => id, setInterval: null });
    return { c, doc };
  }

  const clock = () => { let t = 0; return { now: () => t, advance: (ms) => { t += ms; } }; };

  it('one leader per origin: the lowest-id visible tab fetches, followers reuse its answer', async () => {
    const w = helperGlobals();
    const b = bus();
    const k = clock();
    const a = tab(w, b, 'a', k);
    const z = tab(w, b, 'z', k);
    // Each announced itself on creation; the later one heard the earlier, and
    // the earlier hears the later on its first post. Re-announce both.
    a.c.isLeader(); z.c.isLeader();
    let fetches = 0;
    const fetchFn = async () => { fetches++; return { projects: [fetches] }; };
    assert.equal(a.c.isLeader(), true);
    assert.equal(z.c.isLeader(), false);
    const fromLeader = await a.c.run('/api/projects', fetchFn);
    const fromFollower = await z.c.run('/api/projects', fetchFn);
    assert.equal(fetches, 1, 'the follower issued no request');
    assert.deepEqual(JSON.parse(JSON.stringify(fromFollower)), JSON.parse(JSON.stringify(fromLeader)));
  });

  it('a hidden tab does not lead while a visible one exists', () => {
    const w = helperGlobals();
    const b = bus();
    const k = clock();
    const a = tab(w, b, 'a', k, true);
    const z = tab(w, b, 'z', k, false);
    // a re-announces so z hears it is hidden.
    a.c.run('/x', async () => null);
    assert.equal(z.c.isLeader(), true, 'the visible tab leads');
  });

  it('a follower with no fresh shared answer fetches for itself (a silent leader is not "no data")', async () => {
    const w = helperGlobals();
    const b = bus();
    const k = clock();
    const a = tab(w, b, 'a', k);
    const z = tab(w, b, 'z', k);
    a.c.isLeader();
    await a.c.run('/api/projects', async () => ({ v: 1 }));
    k.advance(15001);
    let fetched = false;
    const got = await z.c.run('/api/projects', async () => { fetched = true; return { v: 2 }; });
    assert.equal(fetched, true);
    assert.deepEqual(JSON.parse(JSON.stringify(got)), { v: 2 });
  });

  it('a peer not heard from within the TTL stops counting, so a crashed leader is replaced', async () => {
    const w = helperGlobals();
    const b = bus();
    const k = clock();
    tab(w, b, 'a', k);
    const z = tab(w, b, 'z', k);
    assert.equal(z.c.isLeader(), false);
    k.advance(15001);
    assert.equal(z.c.isLeader(), true);
  });

  it('a tab leaving (pagehide) says bye, and the next tab takes over at once', () => {
    const w = helperGlobals();
    const b = bus();
    const k = clock();
    const a = tab(w, b, 'a', k);
    const z = tab(w, b, 'z', k);
    a.c.isLeader();
    assert.equal(z.c.isLeader(), false);
    a.c.destroy();
    assert.equal(z.c.isLeader(), true);
    assert.doesNotThrow(() => a.c.destroy(), 'idempotent');
  });

  it('different keys never share, and a failed (null) fetch is never shared', async () => {
    const w = helperGlobals();
    const b = bus();
    const k = clock();
    const a = tab(w, b, 'a', k);
    const z = tab(w, b, 'z', k);
    a.c.isLeader();
    await a.c.run('/api/projects', async () => null);
    await a.c.run('/api/ports', async () => ({ leases: [1] }));
    let fetched = 0;
    await z.c.run('/api/projects', async () => { fetched++; return { p: 1 }; });
    assert.equal(fetched, 1, 'the leader\'s null answer was not shared');
    await z.c.run('/api/projects?archived=true', async () => { fetched++; return {}; });
    assert.equal(fetched, 2, 'a different key is a different answer');
    const ports = await z.c.run('/api/ports', async () => { fetched++; return {}; });
    assert.equal(fetched, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(ports)), { leases: [1] });
  });

  it('with no BroadcastChannel every tab is its own leader: exactly the behavior before #3515', async () => {
    const w = helperGlobals();
    const c = w.tcCreatePollCoalescer({ makeChannel: null, doc: null, setInterval: null });
    assert.equal(c.isLeader(), true);
    let fetched = 0;
    await c.run('/api/projects', async () => { fetched++; return {}; });
    await c.run('/api/projects', async () => { fetched++; return {}; });
    assert.equal(fetched, 2);
  });

  it('a channel that cannot be opened degrades to per-tab polling instead of throwing', async () => {
    const w = helperGlobals();
    const c = w.tcCreatePollCoalescer({ makeChannel: () => { throw new Error('SecurityError'); }, doc: null, setInterval: null });
    assert.equal(c.isLeader(), true);
    assert.deepEqual(JSON.parse(JSON.stringify(await c.run('/k', async () => ({ ok: 1 })))), { ok: 1 });
  });
});

describe('tcCreatePollCoalescer per-poll max age (#3515)', () => {
  it('a slower poll can accept an older shared answer than the default allows', async () => {
    const w = helperGlobals();
    const members = [];
    const makeChannel = () => {
      const ch = { onmessage: null, postMessage(msg) { for (const m of members) if (m !== ch && m.onmessage) m.onmessage({ data: JSON.parse(JSON.stringify(msg)) }); }, close() {} };
      members.push(ch);
      return ch;
    };
    let t = 0;
    const now = () => t;
    const a = w.tcCreatePollCoalescer({ makeChannel, doc: { hidden: false }, now, makeId: () => 'a', setInterval: null });
    const z = w.tcCreatePollCoalescer({ makeChannel, doc: { hidden: false }, now, makeId: () => 'z', setInterval: null });
    await a.run('/api/ports', async () => ({ leases: [1] }));
    t += 30000; // one 30s ports tick later: past the 15s default
    // The leader is still alive (its periodic traffic): refresh its liveness on
    // another key without refreshing /api/ports itself.
    await a.run('/api/projects', async () => ({ projects: [] }));
    let fetched = 0;
    const got = await z.run('/api/ports', async () => { fetched++; return {}; }, { maxAgeMs: 45000 });
    assert.equal(fetched, 0, 'the follower reused the leader\'s answer');
    assert.deepEqual(JSON.parse(JSON.stringify(got)), { leases: [1] });
    await z.run('/api/ports', async () => { fetched++; return {}; });
    assert.equal(fetched, 1, 'without the per-poll age, the 15s default applies');
  });
});

describe('tcCreatePollCoalescer orders answers by request start (PRR-B on PR #3530)', () => {
  /** An in-memory bus that records every post. */
  function bus() {
    const members = [];
    const posted = [];
    return {
      posted,
      makeChannel() {
        const ch = { onmessage: null, postMessage(msg) { posted.push(JSON.parse(JSON.stringify(msg))); for (const m of members) if (m !== ch && m.onmessage) m.onmessage({ data: JSON.parse(JSON.stringify(msg)) }); }, close() {} };
        members.push(ch);
        return ch;
      }
    };
  }
  /** A deferred promise. */
  function deferred() { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; }

  it('in one tab: request A starts first, B starts later and answers first, A answers late -- A neither replaces B nor is shared', async () => {
    const w = helperGlobals();
    const b = bus();
    let t = 100;
    const now = () => t;
    const leader = w.tcCreatePollCoalescer({ makeChannel: b.makeChannel, doc: { hidden: false }, now, makeId: () => 'a', setInterval: null });
    const follower = w.tcCreatePollCoalescer({ makeChannel: b.makeChannel, doc: { hidden: false }, now, makeId: () => 'z', setInterval: null });
    const dA = deferred();
    const dB = deferred();
    const runA = leader.run('/api/projects', () => dA.p);   // starts at t=100
    t = 200;
    const runB = leader.run('/api/projects', () => dB.p);   // starts at t=200
    t = 1200;                                              // ...and answers a second later
    dB.resolve({ v: 'B' });
    assert.deepEqual(JSON.parse(JSON.stringify(await runB)), { v: 'B' });
    dA.resolve({ v: 'A-stale' });
    assert.deepEqual(JSON.parse(JSON.stringify(await runA)), { v: 'B' }, 'the late, older answer returns the newer data to its caller');
    const dataPosts = b.posted.filter((m) => m.type === 'data');
    assert.deepEqual(dataPosts.map((m) => m.data.v), ['B'], 'the stale answer was never broadcast');
    // The follower holds B, dated by B's start, so A could not reset its age.
    t = 200 + 14000;
    let fetched = 0;
    const got = await follower.run('/api/projects', async () => { fetched++; return { v: 'fresh' }; });
    assert.equal(fetched, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(got)), { v: 'B' });
    t = 200 + 15001;
    await follower.run('/api/projects', async () => { fetched++; return { v: 'fresh' }; });
    assert.equal(fetched, 1, 'B aged from ITS start: past the 15s default it is no longer reused');
  });

  it('across tabs: a broadcast of an older request arriving after a newer one is ignored and does not reset the age', async () => {
    const w = helperGlobals();
    let t = 0;
    const now = () => t;
    let deliver = null;
    const makeChannel = () => {
      const ch = { onmessage: null, postMessage() {}, close() {} };
      deliver = (msg) => ch.onmessage({ data: msg });
      return ch;
    };
    const follower = w.tcCreatePollCoalescer({ makeChannel, doc: { hidden: false }, now, makeId: () => 'z', setInterval: null });
    deliver({ type: 'hello', from: 'a', hidden: false });
    t = 300;
    deliver({ type: 'data', from: 'a', key: '/api/ports', data: { v: 'newer' }, startedAt: 200 });
    deliver({ type: 'data', from: 'a', key: '/api/ports', data: { v: 'older' }, startedAt: 100 });
    let fetched = 0;
    const got = await follower.run('/api/ports', async () => { fetched++; return {}; });
    assert.equal(fetched, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(got)), { v: 'newer' });
    t = 200 + 15001; // 15s after the NEWER answer's start: the late older one did not refresh the age
    deliver({ type: 'hello', from: 'a', hidden: false });
    await follower.run('/api/ports', async () => { fetched++; return {}; });
    assert.equal(fetched, 1);
  });

  it('a follower\'s own fallback fetch obeys the same order: started before the leader\'s newer answer, it is not kept or shared', async () => {
    const w = helperGlobals();
    const b = bus();
    let t = 0;
    const now = () => t;
    const leader = w.tcCreatePollCoalescer({ makeChannel: b.makeChannel, doc: { hidden: false }, now, makeId: () => 'a', setInterval: null });
    const follower = w.tcCreatePollCoalescer({ makeChannel: b.makeChannel, doc: { hidden: false }, now, makeId: () => 'z', setInterval: null });
    // No shared answer yet, so the follower falls back to its own fetch, starting at t=100.
    t = 100;
    const slow = deferred();
    const fallback = follower.run('/api/projects', () => slow.p);
    // Meanwhile the leader starts later and answers first.
    t = 200;
    await leader.run('/api/projects', async () => ({ v: 'leader-newer' }));
    slow.resolve({ v: 'fallback-older' });
    assert.deepEqual(JSON.parse(JSON.stringify(await fallback)), { v: 'leader-newer' });
    assert.equal(b.posted.filter((m) => m.type === 'data' && m.data.v === 'fallback-older').length, 0, 'the older fallback answer was never broadcast');
  });
});

describe('tcCreatePollCoalescer: equal start times are still totally ordered (PRR-B on PR #3530)', () => {
  function bus() {
    const members = [];
    const posted = [];
    return {
      posted,
      makeChannel() {
        const ch = { onmessage: null, postMessage(msg) { posted.push(JSON.parse(JSON.stringify(msg))); for (const m of members) if (m !== ch && m.onmessage) m.onmessage({ data: JSON.parse(JSON.stringify(msg)) }); }, close() {} };
        members.push(ch);
        return ch;
      }
    };
  }
  function deferred() { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; }

  it('one tab, SAME millisecond: A starts first, B starts second and answers first, A answers late -- A is neither kept nor broadcast', async () => {
    const w = helperGlobals();
    const b = bus();
    const t = 100;
    const now = () => t; // the clock never moves: both requests start at t=100
    const leader = w.tcCreatePollCoalescer({ makeChannel: b.makeChannel, doc: { hidden: false }, now, makeId: () => 'a', setInterval: null });
    const follower = w.tcCreatePollCoalescer({ makeChannel: b.makeChannel, doc: { hidden: false }, now, makeId: () => 'z', setInterval: null });
    const dA = deferred();
    const dB = deferred();
    const runA = leader.run('/api/projects', () => dA.p);
    const runB = leader.run('/api/projects', () => dB.p);
    dB.resolve({ v: 'B' });
    assert.deepEqual(JSON.parse(JSON.stringify(await runB)), { v: 'B' });
    dA.resolve({ v: 'A-stale' });
    assert.deepEqual(JSON.parse(JSON.stringify(await runA)), { v: 'B' }, 'the earlier-started request returns the newer answer');
    assert.deepEqual(b.posted.filter((m) => m.type === 'data').map((m) => m.data.v), ['B'], 'the stale answer was never broadcast');
    let fetched = 0;
    const got = await follower.run('/api/projects', async () => { fetched++; return {}; });
    assert.equal(fetched, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(got)), { v: 'B' }, 'the follower holds B, not A');
    const dataPost = b.posted.find((m) => m.type === 'data');
    assert.ok(Number.isFinite(dataPost.seq) && Number.isFinite(dataPost.startedAt), 'a broadcast carries its full order (start time AND sequence)');
  });

  it('a receiver orders ONE tab\'s same-millisecond broadcasts by their sequence, even arriving out of order', async () => {
    const w = helperGlobals();
    let deliver = null;
    const makeChannel = () => { const ch = { onmessage: null, postMessage() {}, close() {} }; deliver = (m) => ch.onmessage({ data: m }); return ch; };
    const c = w.tcCreatePollCoalescer({ makeChannel, doc: { hidden: false }, now: () => 500, makeId: () => 'zz', setInterval: null });
    deliver({ type: 'hello', from: 'x', hidden: false });
    deliver({ type: 'data', from: 'x', key: '/api/ports', data: { v: 'newer' }, startedAt: 400, seq: 2 });
    deliver({ type: 'data', from: 'x', key: '/api/ports', data: { v: 'older' }, startedAt: 400, seq: 1 });
    assert.deepEqual(JSON.parse(JSON.stringify(await c.run('/api/ports', async () => ({ v: 'self' })))), { v: 'newer' });
  });

  it('across tabs, a same-millisecond tie is broken the same way in every tab, whatever order the broadcasts arrive in', async () => {
    const w = helperGlobals();
    const kept = [];
    for (const order of [['x', 'y'], ['y', 'x']]) {
      let deliver = null;
      const makeChannel = () => { const ch = { onmessage: null, postMessage() {}, close() {} }; deliver = (m) => ch.onmessage({ data: m }); return ch; };
      const c = w.tcCreatePollCoalescer({ makeChannel, doc: { hidden: false }, now: () => 500, makeId: () => 'zz', setInterval: null });
      deliver({ type: 'hello', from: 'x', hidden: false });
      for (const from of order) deliver({ type: 'data', from, key: '/api/ports', data: { from }, startedAt: 400, seq: 1 });
      kept.push(JSON.parse(JSON.stringify(await c.run('/api/ports', async () => ({ from: 'self' })))));
    }
    assert.deepEqual(kept[0], kept[1], 'both arrival orders converge on the same answer');
    assert.notEqual(kept[0].from, 'self', 'and it is a shared answer, not a refetch');
  });
});
