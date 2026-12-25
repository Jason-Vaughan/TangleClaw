'use strict';

/*
 * Sprint v6.7.4 (Car V674-W1-C, Milestone #133): connection-saturation
 * banner + background-tab poll yielding (#3407), the Under the Hood
 * upper-pane swap/full-screen/persistent-filter/single-resizer and
 * ghost-text/context-pill UX (#3413 D1-D3), the Fleet Sidebar fast-boot
 * snapshot (#3414 Part 2), and wrapped URL/Markdown-link stitching (#3415)
 * — all in `public/v6-shell.js`.
 *
 * Same harness convention as `test/v6-b1-ui-shell.test.js`: pure logic and
 * markup-string functions run directly against the real shipped source via
 * `vm.runInContext` (no jsdom in this repo); interactive mounts go through
 * `test/_mini-dom.js`'s minimal DOM stand-in.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

/** @returns {object} A fresh sandbox carrying every `tcV6*`/`tcCreateV6Shell` global. */
function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

/**
 * Strip a sandboxed value down to a plain object/array from THIS realm, via
 * a JSON round-trip -- `vm.createContext` gives the module its own `Object`/
 * `Array` prototypes, so `assert.deepEqual` refuses a cross-realm object
 * even when every field matches. Same convention test/v6-b1-ui-shell.test.js
 * already uses for the identical reason.
 * @param {*} value
 * @returns {*}
 */
function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * A fake `localStorage`, seedable, same convention test/v6-b1-ui-shell.test.js
 * already uses for `makeStorage`.
 * @param {object} [seed]
 * @returns {{data: object, getItem: Function, setItem: Function, removeItem: Function}}
 */
function makeStorage(seed) {
  const data = Object.assign(Object.create(null), seed || {});
  return {
    data,
    getItem(key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem(key, value) { data[key] = String(value); },
    removeItem(key) { delete data[key]; }
  };
}

/**
 * A fake, in-memory `BroadcastChannel` implementation shared across every
 * `tcV6CreateTabTracker` instance given the SAME `registry` — delivers a
 * `postMessage` to every OTHER channel on the same name, synchronously (no
 * real cross-tab messaging exists in this test process).
 * @param {Map<string, Set<object>>} registry - name -> live channel set.
 * @returns {(name: string) => object}
 */
function fakeChannelFactory(registry) {
  return (name) => {
    const peers = registry.get(name) || new Set();
    registry.set(name, peers);
    const chan = {
      onmessage: null,
      postMessage(data) {
        for (const peer of peers) {
          if (peer !== chan && typeof peer.onmessage === 'function') peer.onmessage({ data });
        }
      },
      close() { peers.delete(chan); }
    };
    peers.add(chan);
    return chan;
  };
}

describe('#3407: tab saturation + poll yielding', () => {
  describe('tcV6ConnectionSaturated / tcV6ConnectionSaturationReason (pure)', () => {
    const G = loadV6Shell();

    it('is not saturated below both thresholds', () => {
      assert.equal(G.tcV6ConnectionSaturated({ openTabCount: 1, consecutivePollTimeouts: 0 }), false);
      assert.equal(G.tcV6ConnectionSaturated({ openTabCount: 2, consecutivePollTimeouts: 0 }), false);
      assert.equal(G.tcV6ConnectionSaturated({ openTabCount: 5, consecutivePollTimeouts: 0 }), false);
      assert.equal(G.tcV6ConnectionSaturationReason({ openTabCount: 5, consecutivePollTimeouts: 0 }), null);
      assert.equal(G.tcV6ConnectionSaturationReason({ openTabCount: 1, consecutivePollTimeouts: 2 }), null);
    });

    it('is saturated at >= 6 open tabs, reason "tabs"', () => {
      assert.equal(G.tcV6ConnectionSaturated({ openTabCount: 6, consecutivePollTimeouts: 0 }), true);
      assert.equal(G.tcV6ConnectionSaturationReason({ openTabCount: 6, consecutivePollTimeouts: 0 }), 'tabs');
      assert.equal(G.tcV6ConnectionSaturationReason({ openTabCount: 8, consecutivePollTimeouts: 0 }), 'tabs');
    });

    it('is saturated at >= 3 consecutive poll timeouts, reason "timeouts"', () => {
      assert.equal(G.tcV6ConnectionSaturationReason({ openTabCount: 1, consecutivePollTimeouts: 2 }), null);
      assert.equal(G.tcV6ConnectionSaturationReason({ openTabCount: 1, consecutivePollTimeouts: 3 }), 'timeouts');
    });

    it('prefers "tabs" when both conditions hold at once -- the more actionable reason', () => {
      assert.equal(G.tcV6ConnectionSaturationReason({ openTabCount: 6, consecutivePollTimeouts: 3 }), 'tabs');
    });

    it('tolerates a missing/malformed state object', () => {
      assert.equal(G.tcV6ConnectionSaturated(null), false);
      assert.equal(G.tcV6ConnectionSaturated({}), false);
      assert.equal(G.tcV6ConnectionSaturated(undefined), false);
    });
  });

  describe('connectionSaturationBannerMarkup via tcV6CreateLiveController + tcCreateV6Shell (mounted)', () => {
    function mount() {
      const G = loadV6Shell();
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const win = { location: { hash: '' }, addEventListener: () => {}, dispatch: () => {} };
      const api = async () => null;
      const apiMutate = async () => null;
      let shell = null;
      const pending = [];
      const live = G.tcV6CreateLiveController({
        getShell: () => shell, api, apiMutate,
        // No real BroadcastChannel in this sandbox -- inject a deterministic no-op tracker
        // for tests that don't care about the tracker itself, driven instead through the
        // shell's own setConnectionSaturation setter directly.
        createTabTracker: () => null
      });
      shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
      return { G, shell, root, doc };
    }

    it('shows nothing when not saturated', () => {
      const { root } = mount();
      assert.doesNotMatch(root.innerHTML, /v6ConnectionSaturationBanner/);
    });

    it('shows the tab-count banner at >= 6 open tabs, naming the count', () => {
      const { shell, root } = mount();
      shell.setConnectionSaturation({ openTabCount: 6, consecutivePollTimeouts: 0 });
      assert.match(root.innerHTML, /id="v6ConnectionSaturationBanner"/);
      assert.match(root.innerHTML, /6 open tabs sharing 6 HTTP\/1\.1 connections/);
    });

    it('shows the timeout banner at >= 3 consecutive poll timeouts', () => {
      const { shell, root } = mount();
      shell.setConnectionSaturation({ openTabCount: 1, consecutivePollTimeouts: 3 });
      assert.match(root.innerHTML, /id="v6ConnectionSaturationBanner"/);
      assert.match(root.innerHTML, /repeated slow responses/);
    });

    it('dismissing the banner hides it, but only for the SAME reason', () => {
      const { shell, root, doc } = mount();
      shell.setConnectionSaturation({ openTabCount: 6, consecutivePollTimeouts: 0 });
      assert.match(root.innerHTML, /id="v6ConnectionSaturationBanner"/);
      doc.getElementById('v6ConnectionSaturationDismiss').dispatch('click');
      assert.doesNotMatch(root.innerHTML, /v6ConnectionSaturationBanner/, 'dismissed for the "tabs" reason');
      // A later, DIFFERENT reason (timeouts, tab count back below threshold)
      // must still show -- a stale dismissal must not silently swallow it.
      shell.setConnectionSaturation({ openTabCount: 1, consecutivePollTimeouts: 3 });
      assert.match(root.innerHTML, /id="v6ConnectionSaturationBanner"/, 'a different reason reopens the banner');
    });
  });

  describe('tcV6CreateTabTracker (fake BroadcastChannel)', () => {
    it('counts itself alone as 1 with no peers', () => {
      const G = loadV6Shell();
      const registry = new Map();
      const tracker = G.tcV6CreateTabTracker({ makeChannel: fakeChannelFactory(registry), doc: { visibilityState: 'visible' }, setInterval: null });
      assert.equal(tracker.openTabCount(), 1);
      tracker.destroy();
    });

    it('a second tab announcing itself is counted by the first, and vice versa', () => {
      const G = loadV6Shell();
      const registry = new Map();
      const makeChannel = fakeChannelFactory(registry);
      const a = G.tcV6CreateTabTracker({ makeChannel, doc: { visibilityState: 'visible' }, setInterval: null });
      const b = G.tcV6CreateTabTracker({ makeChannel, doc: { visibilityState: 'visible' }, setInterval: null });
      assert.equal(a.openTabCount(), 2);
      assert.equal(b.openTabCount(), 2);
      a.destroy();
      b.destroy();
    });

    it('destroy() announces "bye", so a peer drops the count immediately', () => {
      const G = loadV6Shell();
      const registry = new Map();
      const makeChannel = fakeChannelFactory(registry);
      const a = G.tcV6CreateTabTracker({ makeChannel, doc: { visibilityState: 'visible' }, setInterval: null });
      const b = G.tcV6CreateTabTracker({ makeChannel, doc: { visibilityState: 'visible' }, setInterval: null });
      assert.equal(a.openTabCount(), 2);
      b.destroy();
      assert.equal(a.openTabCount(), 1);
      a.destroy();
    });

    it('a peer not re-announced within peerTtlMs ages out', () => {
      const G = loadV6Shell();
      const registry = new Map();
      const makeChannel = fakeChannelFactory(registry);
      let now = 1000;
      const a = G.tcV6CreateTabTracker({ makeChannel, doc: { visibilityState: 'visible' }, setInterval: null, now: () => now, peerTtlMs: 5000 });
      const b = G.tcV6CreateTabTracker({ makeChannel, doc: { visibilityState: 'visible' }, setInterval: null, now: () => now, peerTtlMs: 5000 });
      assert.equal(a.openTabCount(), 2);
      now += 6000; // past b's TTL, and b never re-announced (no timer in this test)
      assert.equal(a.openTabCount(), 1, 'a stale peer with no re-announcement ages out');
      a.destroy();
      b.destroy();
    });

    it('isHidden() reflects the injected document.visibilityState', () => {
      const G = loadV6Shell();
      const registry = new Map();
      const doc = { visibilityState: 'visible' };
      const tracker = G.tcV6CreateTabTracker({ makeChannel: fakeChannelFactory(registry), doc, setInterval: null });
      assert.equal(tracker.isHidden(), false);
      doc.visibilityState = 'hidden';
      assert.equal(tracker.isHidden(), true);
      tracker.destroy();
    });

    it('returns null when BroadcastChannel is unavailable and none is injected', () => {
      const G = loadV6Shell();
      assert.equal(G.tcV6CreateTabTracker({}), null);
    });
  });

  describe('background-tab poll yielding, through the real chat/sidebar poll loops', () => {
    /**
     * Mounts a real chat (project 12, TC-Lane-PM) with an injectable tab
     * tracker standing in for `tcV6CreateTabTracker` -- `hiddenRef.value`
     * flips what `isTabHidden()` reports without any real BroadcastChannel
     * or document involved.
     */
    function mountChatWithTracker(hiddenRef) {
      const G = loadV6Shell();
      const LANE_ROWS = [
        { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: { active: true } },
        { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }
      ];
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const win = { location: { hash: '#/projects/tc-lane' }, addEventListener: () => {}, dispatch: () => {} };
      const calls = [];
      const map = {
        '/api/projects': { projects: LANE_ROWS },
        '/api/sessions/TC-Lane-PM/status': { active: true, sessionId: 1592, idle: false },
        '/api/v6/projects/12/sessions/1592/conversation/events': { events: [{ seq: 1, role: 'user', content: 'earlier' }] },
        '/api/v6/projects/12/sessions/1592/conversation/events?includeDeleted=1': { events: [{ seq: 1 }] },
        '/api/v6/projects/12/sessions/1592/attestations': { attestations: [] },
        '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': { lines: ['pm line 1'] }
      };
      const api = async (url) => { calls.push(url); const v = map[url]; return typeof v === 'function' ? v(url) : (v === undefined ? null : v); };
      const apiMutate = async () => ({ ok: true });
      const timers = [];
      let shell = null;
      const pending = [];
      const live = G.tcV6CreateLiveController({
        getShell: () => shell, api, apiMutate,
        setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
        clearInterval: () => {},
        createTabTracker: () => ({ openTabCount: () => 1, isHidden: () => hiddenRef.value, destroy: () => {} })
      });
      shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
      pending.push(live.handleRoute(shell.getRoute()));
      const settle = async () => { while (pending.length) await pending.shift(); };
      return { calls, timers, settle };
    }

    it('the active chat poll makes no request at all on a tick while the tab is hidden', async () => {
      const hiddenRef = { value: false };
      const { calls, timers, settle } = mountChatWithTracker(hiddenRef);
      await settle();
      const callsAfterLoad = calls.length;
      hiddenRef.value = true;
      await timers[0].fn();
      assert.equal(calls.length, callsAfterLoad, 'hidden tick made zero additional requests');
    });

    it('the active chat poll resumes making requests once the tab is visible again', async () => {
      const hiddenRef = { value: true };
      const { calls, timers, settle } = mountChatWithTracker(hiddenRef);
      await settle();
      const callsWhileHidden = calls.length;
      await timers[0].fn();
      assert.equal(calls.length, callsWhileHidden, 'still hidden -- no request');
      hiddenRef.value = false;
      await timers[0].fn();
      assert.ok(calls.length > callsWhileHidden, 'visible again -- the very next tick resumes');
    });

    it('the OFFLINE chat\'s own status-watcher poll also makes no request while hidden, and resumes when visible', async () => {
      const G = loadV6Shell();
      const LANE_ROWS = [
        { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: { active: true } },
        { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }
      ];
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const win = { location: { hash: '#/projects/tc-lane' }, addEventListener: () => {}, dispatch: () => {} };
      const calls = [];
      const map = { '/api/projects': { projects: LANE_ROWS }, '/api/sessions/TC-Lane-PM/status': { active: false } };
      const api = async (url) => { calls.push(url); const v = map[url]; return typeof v === 'function' ? v(url) : (v === undefined ? null : v); };
      const apiMutate = async () => ({ ok: true });
      const timers = [];
      let shell = null;
      const hiddenRef = { value: false };
      const pending = [];
      const live = G.tcV6CreateLiveController({
        getShell: () => shell, api, apiMutate,
        setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
        clearInterval: () => {},
        createTabTracker: () => ({ openTabCount: () => 1, isHidden: () => hiddenRef.value, destroy: () => {} })
      });
      shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
      pending.push(live.handleRoute(shell.getRoute()));
      const settle = async () => { while (pending.length) await pending.shift(); };
      await settle();
      // #3053: a project with no live session starts the OFFLINE
      // status-watcher poll (CHAT_POLL_MS), a different timer/branch than
      // the active-chat poll above.
      assert.equal(timers.length, 1);
      assert.equal(timers[0].ms, 4000);
      hiddenRef.value = true;
      const callsWhileHidden = calls.length;
      await timers[0].fn();
      assert.equal(calls.length, callsWhileHidden, 'hidden -- zero additional requests');
      hiddenRef.value = false;
      await timers[0].fn();
      assert.ok(calls.length > callsWhileHidden, 'visible again -- the status check resumes');
    });
  });

  describe('background-tab throttle, through the standalone sidebar-only poll (startSidebarPolling)', () => {
    it('a route with no chat of its own (Overview) throttles its standalone sidebar poll to >= V6_BACKGROUND_POLL_MIN_MS while hidden', async () => {
      const G = loadV6Shell();
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const win = { location: { hash: '#/overview' }, addEventListener: () => {}, dispatch: () => {} };
      const calls = [];
      const map = { '/api/projects': { projects: [{ id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: { active: true } }] } };
      const api = async (url) => { calls.push(url); const v = map[url]; return typeof v === 'function' ? v(url) : (v === undefined ? null : v); };
      const apiMutate = async () => ({ ok: true });
      const timers = [];
      let shell = null;
      const hiddenRef = { value: true };
      const pending = [];
      const live = G.tcV6CreateLiveController({
        getShell: () => shell, api, apiMutate,
        setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
        clearInterval: () => {},
        createTabTracker: () => ({ openTabCount: () => 1, isHidden: () => hiddenRef.value, destroy: () => {} })
      });
      shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
      pending.push(live.handleRoute(shell.getRoute()));
      const settle = async () => { while (pending.length) await pending.shift(); };
      await settle();
      // Overview starts no chat poll, so the standalone ~12s sidebar-only
      // timer covers it instead (#3201) -- a different mechanism than
      // either chat poll above, hence its own describe block.
      assert.equal(timers.length, 1);
      assert.equal(timers[0].ms, 12000);
      // The FIRST tick always runs (lastSidebarPollAt starts at 0, so "has
      // it been >= V6_BACKGROUND_POLL_MIN_MS" is trivially true) -- this
      // is what actually arms the throttle for every tick after it.
      const callsAfterLoad = calls.length;
      await timers[0].fn();
      assert.ok(calls.length > callsAfterLoad, 'the first tick always runs, arming the throttle');
      // A SECOND tick, immediately after, while still hidden: throttled.
      const callsAfterFirstTick = calls.length;
      await timers[0].fn();
      assert.equal(calls.length, callsAfterFirstTick, 'throttled -- not enough time has passed while hidden');
      // Visible again: the throttle (which only ever gates the HIDDEN
      // case) no longer applies, regardless of elapsed time.
      hiddenRef.value = false;
      await timers[0].fn();
      assert.ok(calls.length > callsAfterFirstTick, 'visible -- the throttle does not apply, polls immediately');
    });
  });

  describe('consecutivePollTimeouts, through the real active chat poll', () => {
    function mountChatWithFailingApi(failTicks) {
      const G = loadV6Shell();
      const LANE_ROWS = [
        { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: { active: true } },
        { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' } }
      ];
      const { doc } = makeDocument([]);
      const root = doc.createElement('div');
      withIdParsingInnerHTML(root, doc);
      doc.body.appendChild(root);
      const win = { location: { hash: '#/projects/tc-lane' }, addEventListener: () => {}, dispatch: () => {} };
      // `afterLoad` keeps the INITIAL conversation load (which reads these
      // same two URLs, before any poll timer exists to fail) always
      // succeeding -- only the timer-driven ticks `tickOnce()` counts may
      // fail, for exactly `failTicks` of them.
      let afterLoad = false;
      let tick = 0;
      const map = {
        '/api/projects': { projects: LANE_ROWS },
        '/api/sessions/TC-Lane-PM/status': () => ((!afterLoad || tick >= failTicks) ? { active: true, sessionId: 1592, idle: false } : null),
        '/api/v6/projects/12/sessions/1592/conversation/events': { events: [{ seq: 1, role: 'user', content: 'earlier' }] },
        '/api/v6/projects/12/sessions/1592/conversation/events?includeDeleted=1': { events: [{ seq: 1 }] },
        '/api/v6/projects/12/sessions/1592/attestations': { attestations: [] },
        '/api/sessions/TC-Lane-PM/peek?lines=2000&composer=1': () => ((!afterLoad || tick >= failTicks) ? { lines: ['pm line 1'] } : null)
      };
      const api = async (url) => { const v = map[url]; return typeof v === 'function' ? v(url) : (v === undefined ? null : v); };
      const apiMutate = async () => ({ ok: true });
      const timers = [];
      let shell = null;
      const satHistory = [];
      const pending = [];
      const live = G.tcV6CreateLiveController({
        getShell: () => shell, api, apiMutate,
        setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
        clearInterval: () => {},
        createTabTracker: () => null
      });
      shell = G.tcCreateV6Shell(doc, { root, window: win, onRender: (route) => pending.push(live.handleRoute(route)) });
      const realSetConnectionSaturation = shell.setConnectionSaturation.bind(shell);
      shell.setConnectionSaturation = (state) => { satHistory.push(state); realSetConnectionSaturation(state); };
      pending.push(live.handleRoute(shell.getRoute()));
      const settle = async () => { while (pending.length) await pending.shift(); afterLoad = true; };
      const tickOnce = async () => { await timers[0].fn(); tick++; };
      return { settle, tickOnce, satHistory, root };
    }

    it('3 consecutive failed ticks trip the timeout banner', async () => {
      const { settle, tickOnce, satHistory, root } = mountChatWithFailingApi(10);
      await settle();
      await tickOnce();
      await tickOnce();
      assert.doesNotMatch(root.innerHTML, /v6ConnectionSaturationBanner/, 'only 2 failures yet (load + 2 ticks is 3, but load itself does not count)');
      await tickOnce();
      assert.match(root.innerHTML, /id="v6ConnectionSaturationBanner"/);
      assert.ok(satHistory.some((s) => s.consecutivePollTimeouts >= 3));
    });

    it('a single success resets the counter to 0', async () => {
      const { settle, tickOnce, satHistory } = mountChatWithFailingApi(2);
      await settle();
      await tickOnce(); // fail (tick 0 < 2)
      await tickOnce(); // fail (tick 1 < 2)
      await tickOnce(); // succeed (tick 2 >= 2)
      const last = satHistory[satHistory.length - 1];
      assert.equal(last.consecutivePollTimeouts, 0);
    });
  });
});

describe('#3413 D1: Under the Hood upper-pane swap, central full screen, single resizer', () => {
  const G = loadV6Shell();
  const view = (chat, extra) => Object.assign({
    project: { id: 1, name: 'P' }, sessionId: 2, events: [],
    chat: Object.assign({ status: 'active', members: [] }, chat || {})
  }, extra || {});

  it('hoodOpen: false renders #v6ChatStream and its own bottom resizer, hood closed (baseline, unchanged)', () => {
    const html = G.tcV6ConversationViewMarkup(view());
    assert.match(html, /id="v6ChatStream"/);
    assert.match(html, /id="v6ChatStreamResizeBottom"/);
    assert.match(html, /id="v6ChatUnderHood"[^>]* hidden/);
  });

  it('hoodOpen: true hides #v6ChatStream (and its resizer) entirely -- Under the Hood swaps into the upper pane', () => {
    const html = G.tcV6ConversationViewMarkup(view({ hoodOpen: true }));
    assert.doesNotMatch(html, /id="v6ChatStream"/);
    assert.doesNotMatch(html, /id="v6ChatStreamResizeBottom"/);
    assert.match(html, /id="v6ChatUnderHood"[^>]* open/);
  });

  it('hoodOpen: true hides the composer-top resizer -- hood-bottom is the one true handle', () => {
    const html = G.tcV6ConversationViewMarkup(view({ hoodOpen: true }));
    assert.doesNotMatch(html, /id="v6ChatComposerResizeTop"/);
    assert.match(html, /id="v6ChatHoodResizeBottom"/, 'the drawer keeps its own bottom resizer');
  });

  it('hoodOpen: false still renders composer-top right before #v6ChatForm, regardless of Waiting-on -- out-of-scope contract preserved', () => {
    const html = G.tcV6ConversationViewMarkup(view());
    assert.match(html, /<div id="v6ChatComposerResizeTop"[^>]*>[\s\S]*?<\/div>\s*<form id="v6ChatForm"/);
  });

  it('hoodOpen + hoodFullScreen: no position:fixed -- the drawer stays in flow, and Waiting-on/activity/composer-top/#v6ChatForm are all hidden', () => {
    const html = G.tcV6ConversationViewMarkup(view({ hoodOpen: true, hoodFullScreen: true }));
    assert.doesNotMatch(html, /style="position:fixed/);
    assert.doesNotMatch(html, /id="v6ChatWaitingOn"/);
    assert.doesNotMatch(html, /id="v6ChatActivity"/);
    assert.doesNotMatch(html, /id="v6ChatComposerResizeTop"/);
    assert.doesNotMatch(html, /id="v6ChatForm"/);
    assert.match(html, /id="v6ChatUnderHood"/, 'the drawer itself is still there, just filling the pane');
  });

  it('hoodFullScreen WITHOUT hoodOpen preserves the legacy position:fixed overlay exactly -- out-of-scope contract (test/v6-b1-ui-shell.test.js)', () => {
    const html = G.tcV6ConversationViewMarkup(view({ hoodOpen: false, hoodFullScreen: true }));
    assert.match(html, /id="v6ChatUnderHood" class="v6-chat-under-hood is-traffic-hidden" hidden style="position:fixed/);
  });

  it('style.css: the upper-pane override rule comes after the pre-existing drawer rule, both using the identical selector', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    const firstRule = css.indexOf('.v6-chat-under-hood[open] {');
    const secondRule = css.indexOf('.v6-chat-under-hood[open] {', firstRule + 1);
    assert.ok(firstRule >= 0 && secondRule > firstRule, 'two separate rules exist, in this order');
    const firstBlock = css.slice(firstRule, css.indexOf('}', firstRule));
    const secondBlock = css.slice(secondRule, css.indexOf('}', secondRule));
    assert.match(firstBlock, /max-height: 45vh;/, 'the original rule keeps its own cap, byte-for-byte');
    assert.match(secondBlock, /max-height: none;/, 'the later rule overrides it via source order');
    assert.match(secondBlock, /flex: 1 1 0%;/);
  });
});

describe('#3413 D3: per-session Context % pill', () => {
  describe('tcV6ContextPillState (pure)', () => {
    const G = loadV6Shell();
    const SESSIONS = [
      { sessionId: 1, projectId: 10, projectName: 'TC-Lane-A', contextRemainingPct: 62 },
      { sessionId: 2, projectId: 11, projectName: 'TC-Lane-B', contextRemainingPct: 18 },
      { sessionId: 3, projectId: 12, projectName: 'TC-Lane-C', contextRemainingPct: 5 },
      { sessionId: 4, projectId: 13, projectName: 'TC-Lane-D', contextRemainingPct: null }
    ];

    it('matches by sessionId first, and reads healthy/warning/critical correctly', () => {
      assert.deepEqual(plain(G.tcV6ContextPillState(SESSIONS, { sessionId: 1 })), { pct: 62, state: 'is-healthy' });
      assert.deepEqual(plain(G.tcV6ContextPillState(SESSIONS, { sessionId: 2 })), { pct: 18, state: 'is-warning' });
      assert.deepEqual(plain(G.tcV6ContextPillState(SESSIONS, { sessionId: 3 })), { pct: 5, state: 'is-critical' });
    });

    it('falls back to projectId, then projectName, when sessionId does not match', () => {
      assert.deepEqual(plain(G.tcV6ContextPillState(SESSIONS, { sessionId: 999, projectId: 10 })), { pct: 62, state: 'is-healthy' });
      assert.deepEqual(plain(G.tcV6ContextPillState(SESSIONS, { sessionId: 999, projectId: 999, projectName: 'TC-Lane-B' })), { pct: 18, state: 'is-warning' });
    });

    it('boundaries match the spec exactly: >25 healthy, 15 < pct <= 25 warning, <= 15 critical', () => {
      assert.equal(G.tcV6ContextPillState([{ sessionId: 1, contextRemainingPct: 26 }], { sessionId: 1 }).state, 'is-healthy');
      assert.equal(G.tcV6ContextPillState([{ sessionId: 1, contextRemainingPct: 25 }], { sessionId: 1 }).state, 'is-warning', '25 itself is warning, not healthy');
      assert.equal(G.tcV6ContextPillState([{ sessionId: 1, contextRemainingPct: 16 }], { sessionId: 1 }).state, 'is-warning');
      assert.equal(G.tcV6ContextPillState([{ sessionId: 1, contextRemainingPct: 15 }], { sessionId: 1 }).state, 'is-critical', '15 itself is critical, not warning');
    });

    it('returns null when nothing matches, or the matched session has no context reading', () => {
      assert.equal(G.tcV6ContextPillState(SESSIONS, { sessionId: 'nope' }), null);
      assert.equal(G.tcV6ContextPillState(SESSIONS, { sessionId: 4 }), null, 'matched, but contextRemainingPct is null');
      assert.equal(G.tcV6ContextPillState(null, { sessionId: 1 }), null);
      assert.equal(G.tcV6ContextPillState(SESSIONS, null), null);
    });
  });

  describe('tcV6ContextPillMarkup / via tcV6ConversationViewMarkup', () => {
    const G = loadV6Shell();
    const view = (chat, extra) => Object.assign({
      project: { id: 10, name: 'TC-Lane-A' }, sessionId: 2, events: [],
      chat: Object.assign({ status: 'active', members: [] }, chat || {})
    }, extra || {});

    it('renders nothing when no session matches', () => {
      assert.equal(G.tcV6ContextPillMarkup([], { sessionId: 1 }), '');
    });

    it('renders "Context NN%" for healthy/warning, and "⚠ Context NN% left" for critical', () => {
      assert.match(G.tcV6ContextPillMarkup([{ sessionId: 1, contextRemainingPct: 62 }], { sessionId: 1 }), /class="v6-chat-context-pill is-healthy"[^>]*>Context 62%</);
      assert.match(G.tcV6ContextPillMarkup([{ sessionId: 1, contextRemainingPct: 18 }], { sessionId: 1 }), /class="v6-chat-context-pill is-warning"[^>]*>Context 18%</);
      assert.match(G.tcV6ContextPillMarkup([{ sessionId: 1, contextRemainingPct: 5 }], { sessionId: 1 }), /class="v6-chat-context-pill is-critical"[^>]*>⚠ Context 5% left</);
    });

    it('conversationViewMarkup renders the pill in .v6-chat-identity, matched by this chat\'s own project/session', () => {
      const html = G.tcV6ConversationViewMarkup(view({
        usageSessions: [{ sessionId: 2, projectId: 10, projectName: 'TC-Lane-A', contextRemainingPct: 40 }]
      }));
      assert.match(html, /<div class="v6-chat-identity">[\s\S]*?id="v6ChatContextPill"[\s\S]*?Context 40%/);
    });

    it('conversationViewMarkup omits the pill cleanly when usageSessions has no match', () => {
      const html = G.tcV6ConversationViewMarkup(view({ usageSessions: [] }));
      assert.doesNotMatch(html, /v6ChatContextPill/);
    });

    it('conversationViewMarkup omits the pill cleanly when usageSessions is absent entirely (older caller/fixture)', () => {
      const html = G.tcV6ConversationViewMarkup(view());
      assert.doesNotMatch(html, /v6ChatContextPill/);
    });
  });
});

describe('#3413 D2: ghost-text suggested-prompt autocomplete (V6-004, PM Ruling V674-R2)', () => {
  const G = loadV6Shell();
  const extract = (lines, engine, known) => G.tcV6ExtractLiveTurns(lines, engine || 'claude', known || []);

  describe('rule (a): explicit suggestion markers', () => {
    it('a "Suggested prompt:" prefix extracts the suggestion and pushes no turn at all', () => {
      const out = extract(['Suggested prompt: "fix the failing test"']);
      assert.equal(out.suggestedPrompt, 'fix the failing test');
      assert.deepEqual(plain(out.turns), []);
    });

    it('a "Next prompt:" prefix, unquoted, also works', () => {
      const out = extract(['Next prompt: write tests for @filename']);
      assert.equal(out.suggestedPrompt, 'write tests for @filename');
      assert.deepEqual(plain(out.turns), []);
    });

    it('a prompt line with a trailing "(Tab to accept)" hint extracts the suggestion, strips the hint', () => {
      const out = extract(['❯ commit and push these changes  (Tab to accept)']);
      assert.equal(out.suggestedPrompt, 'commit and push these changes');
      assert.deepEqual(plain(out.turns), []);
    });

    it('a prompt line with a trailing "↵ send" hint also works, and the Codex "›" glyph too', () => {
      const out = extract(['› Explain this codebase  ↵ send'], 'codex');
      assert.equal(out.suggestedPrompt, 'Explain this codebase');
      assert.deepEqual(plain(out.turns), []);
    });

    it('never leaks the suggestion into questions, even when it ends in "?"', () => {
      const out = extract(['Suggested prompt: "what should I do next?"']);
      assert.equal(out.suggestedPrompt, 'what should I do next?');
      assert.equal(out.question, null);
      assert.deepEqual(plain(out.questions), []);
    });
  });

  describe('rule (b): a dangling, unrecorded, truly-last-line prompt', () => {
    it('an unrecorded prompt as the VERY LAST LINE, nothing after it at all, is read as a suggestion', () => {
      const out = extract(['❯ commit and push these changes']);
      assert.equal(out.suggestedPrompt, 'commit and push these changes');
      assert.deepEqual(plain(out.turns), []);
    });

    it('strips surrounding Try "..." quoting', () => {
      const out = extract(['❯ Try "fix the failing test"']);
      assert.equal(out.suggestedPrompt, 'fix the failing test');
    });

    it('does NOT reclassify a RECORDED prompt, even as the last line with nothing after it', () => {
      const out = extract(['❯ go'], 'claude', ['go']);
      assert.equal(out.suggestedPrompt, null);
      assert.equal(out.turns.length, 1);
      assert.equal(out.turns[0].text, 'go');
    });

    it('does NOT reclassify when something followed it in the raw lines, even if that something left no visible reply ' +
      '(the exact #3181 regression shape: a busy cycle that completes silently)', () => {
      const out = extract(['❯ go', '✻ Baking for 10s… (esc to interrupt)', '✻ Baked for 2m 23s · done 12:57 AM']);
      assert.equal(out.suggestedPrompt, null);
      assert.equal(out.turns.length, 1, 'the real "go" turn survives -- not misclassified as a suggestion');
      assert.equal(out.turns[0].text, 'go');
    });

    it('does NOT reclassify when a genuine assistant reply followed', () => {
      const out = extract(['❯ go', 'On it, starting now.']);
      assert.equal(out.suggestedPrompt, null);
      assert.equal(out.turns.length, 2);
    });

    it('an EARLIER prompt is correctly superseded by a LATER one\'s own last-line status', () => {
      const out = extract(['❯ go', 'working...', '❯ actually stop']);
      assert.equal(out.suggestedPrompt, 'actually stop');
      assert.equal(out.turns.length, 2, '"go" and the genuine "working..." reply both survive as real turns');
      assert.equal(out.turns[0].text, 'go');
      assert.equal(out.turns[1].text, 'working...');
    });
  });

  it('suggestedPrompt is null when nothing in the capture suggests anything', () => {
    const out = extract(['❯ ', 'On it.']);
    assert.equal(out.suggestedPrompt, null);
  });

  describe('UI wiring: placeholder + data-suggested-prompt, via tcV6ConversationViewMarkup', () => {
    const view = (chat, extra) => Object.assign({
      project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: Object.assign({ status: 'active', members: [] }, chat || {})
    }, extra || {});

    it('sets the placeholder to the suggestion + "(Tab to accept)" and data-suggested-prompt when the draft is empty', () => {
      const html = G.tcV6ConversationViewMarkup(view({ draft: '', live: { turns: [], suggestedPrompt: 'fix the bug' } }));
      assert.match(html, /<textarea id="v6ChatInput"[^>]*placeholder="fix the bug  \(Tab to accept\)"[^>]*data-suggested-prompt="fix the bug"/);
    });

    it('never shows the ghost placeholder while the draft already has real text', () => {
      const html = G.tcV6ConversationViewMarkup(view({ draft: 'something I typed', live: { turns: [], suggestedPrompt: 'fix the bug' } }));
      assert.doesNotMatch(html, /data-suggested-prompt/);
      assert.match(html, /placeholder="Message P… \(Enter to send, Shift\+Enter for newline\)"/);
    });

    it('uses the ordinary placeholder, no data attribute, when there is no suggestion at all', () => {
      const html = G.tcV6ConversationViewMarkup(view({ draft: '', live: { turns: [] } }));
      assert.doesNotMatch(html, /data-suggested-prompt/);
      assert.match(html, /placeholder="Message P… \(Enter to send, Shift\+Enter for newline\)"/);
    });

    it('PM Ruling V674-R3: never shows the ghost placeholder while Interactive Mode is active, even with a real suggestion', () => {
      const html = G.tcV6ConversationViewMarkup(view({ draft: '', hoodInteractive: true, live: { turns: [], suggestedPrompt: 'fix the bug' } }));
      assert.doesNotMatch(html, /data-suggested-prompt/);
      assert.match(html, /placeholder="Message P… \(Enter to send, Shift\+Enter for newline\)"/);
    });
  });
});

describe('#3661: the boxed composer line is classified by the server\'s composer reading, never shown as user input', () => {
  const G = loadV6Shell();
  const RULE = '─'.repeat(60);
  // A Claude Code pane at rest: a submitted prompt and its reply in the
  // scrollback, then the drawn composer box holding `box`, then the footer.
  const pane = (box) => ['❯ fix the button', '⏺ Fixed it. Should I push?', '', RULE, `❯ ${box}`, RULE,
    '  P (main) | Sonnet 5 | 55% left', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
  const extract = (box, composer) => G.tcV6ExtractLiveTurns(pane(box), 'claude', [], composer);
  const userTexts = (out) => Array.from(out.turns.filter((t) => t.role === 'user'), (t) => t.text);

  it('without a composer reading, the line reads as it always has (the shape #3661 reported)', () => {
    const out = extract('run the tests');
    assert.deepEqual(userTexts(out), ['fix the button', 'run the tests']);
    assert.equal(out.question, null, 'and it cleared the open question');
  });

  it('empty: the dim suggestion is the CLI\'s suggestion, never a user turn, and the question stays open', () => {
    const out = extract('run the tests', { state: 'empty', text: '' });
    assert.deepEqual(userTexts(out), ['fix the button'], 'the submitted prompt in the scrollback is kept');
    assert.equal(out.suggestedPrompt, 'run the tests');
    assert.equal(out.composerDraft, null);
    assert.equal(out.question, 'Fixed it. Should I push?');
  });

  it('empty: Claude Code\'s own `Try "…"` placeholder is unquoted the same way', () => {
    const out = extract('Try "refactor the parser"', { state: 'empty', text: '' });
    assert.equal(out.suggestedPrompt, 'refactor the parser');
    assert.deepEqual(userTexts(out), ['fix the button']);
  });

  it('draft: typed, unsent text is kept as the composer\'s draft, not as a submitted turn, and answers nothing', () => {
    const out = extract('run the tests', { state: 'draft', text: 'run the tests' });
    assert.deepEqual(userTexts(out), ['fix the button']);
    assert.equal(out.composerDraft, 'run the tests');
    assert.equal(out.suggestedPrompt, null);
    assert.equal(out.question, 'Fixed it. Should I push?');
  });

  it('draft: a dim completion shown after the typed text keeps only what was typed', () => {
    const out = extract('run the tests', { state: 'draft', text: 'run' });
    assert.equal(out.composerDraft, 'run');
    assert.deepEqual(userTexts(out), ['fix the button']);
  });

  it('fails closed: not-located, a draft that does not match, or an unknown state is no turn and answers nothing', () => {
    for (const composer of [{ state: 'not-located', text: '' }, { state: 'draft', text: 'something else' },
      { state: 'draft', text: '' }, { state: 'mystery', text: 'run the tests' }]) {
      const out = extract('run the tests', composer);
      assert.deepEqual(userTexts(out), ['fix the button'], JSON.stringify(composer));
      assert.equal(out.composerDraft, null, JSON.stringify(composer));
      assert.equal(out.suggestedPrompt, null, JSON.stringify(composer));
      assert.equal(out.question, 'Fixed it. Should I push?', JSON.stringify(composer));
    }
  });

  it('an empty composer box is untouched, and composerDraft stays non-enumerable', () => {
    const out = extract(' ', { state: 'empty', text: '' });
    assert.deepEqual(userTexts(out), ['fix the button']);
    assert.equal(out.suggestedPrompt, null);
    assert.equal(Object.prototype.propertyIsEnumerable.call(out, 'composerDraft'), false);
  });

  // PRR-B M1 (Round 2): a suggestion or draft too long for one row wraps onto
  // further rows inside the box; every row is the composer's.
  const wrapped = (rows) => ['❯ fix the button', '⏺ Fixed it. Should I push?', '', RULE, ...rows, RULE,
    '  P (main) | Sonnet 5 | 55% left', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'];
  const extractWrapped = (rows, composer) => G.tcV6ExtractLiveTurns(wrapped(rows), 'claude', [], composer);
  const TWO_ROWS = ['❯ run the full integration', '  test suite now'];
  const allText = (out) => JSON.stringify(Array.from(out.turns, (t) => t.text));

  it('a wrapped empty-composer suggestion is one suggestion: no turn, no footer in a reply, the question still open', () => {
    const out = extractWrapped(TWO_ROWS, { state: 'empty', text: '' });
    assert.deepEqual(userTexts(out), ['fix the button']);
    assert.equal(out.suggestedPrompt, 'run the full integration test suite now');
    assert.doesNotMatch(allText(out), /test suite now|Sonnet 5|bypass permissions/, 'neither the wrapped row nor the footer becomes a reply');
    assert.equal(out.question, 'Fixed it. Should I push?');
  });

  it('a wrapped draft is kept whole as the unsent draft, and answers nothing', () => {
    const out = extractWrapped(TWO_ROWS, { state: 'draft', text: 'run the full integration test suite now' });
    assert.deepEqual(userTexts(out), ['fix the button']);
    assert.equal(out.composerDraft, 'run the full integration test suite now');
    assert.equal(out.suggestedPrompt, null);
    assert.equal(out.question, 'Fixed it. Should I push?');
  });

  it('a draft wrapped mid-word still matches what was typed', () => {
    const out = extractWrapped(['❯ run the full integra', '  tion test suite now'], { state: 'draft', text: 'run the full integration test suite now' });
    assert.equal(out.composerDraft, 'run the full integration test suite now');
  });

  it('a wrapped box fails closed on not-located, a mismatched draft, or an unknown state: no row becomes a turn', () => {
    for (const composer of [{ state: 'not-located', text: '' }, { state: 'draft', text: 'deploy to prod' }, { state: 'mystery', text: '' }]) {
      const out = extractWrapped(['❯ run the full integration', '  test suite now', '  and then report back'], composer);
      assert.deepEqual(userTexts(out), ['fix the button'], JSON.stringify(composer));
      assert.doesNotMatch(allText(out), /test suite now|report back|Sonnet 5/, JSON.stringify(composer));
      assert.equal(out.suggestedPrompt, null, JSON.stringify(composer));
      assert.equal(out.composerDraft, null, JSON.stringify(composer));
      assert.equal(out.question, 'Fixed it. Should I push?', JSON.stringify(composer));
    }
  });

  // PRR-B Round 2: the box is the composer's before it is anything else, so
  // unsent text that merely reads like a CLI suggestion marker or a
  // switchboard notice is never taken for one when the reading fails closed.
  for (const [label, rows] of [
    ['an explicit "Suggested prompt:" marker', ['❯ Suggested prompt: deploy to production']],
    ['a switchboard notice', ['❯ [TangleClaw Switchboard] You have 2 unread Medusa', '  message(s): tc message read']]
  ]) {
    for (const composer of [{ state: 'not-located', text: '' }, { state: 'draft', text: 'something else entirely' }]) {
      it(`fails closed on ${label} in the box when the reading is ${composer.state}${composer.text ? ' (mismatched)' : ''}`, () => {
        const out = extractWrapped(rows, composer);
        assert.deepEqual(userTexts(out), ['fix the button']);
        assert.equal(out.suggestedPrompt, null, 'no suggestion from unsent text');
        assert.equal(out.composerDraft, null);
        assert.deepEqual(Array.from(out.switchboard, (e) => e.text), [], 'no switchboard traffic from unsent text');
        assert.doesNotMatch(allText(out), /deploy to production|Medusa|tc message read|Sonnet 5/);
        assert.equal(out.question, 'Fixed it. Should I push?');
      });
    }
  }

  it('an empty reading strips an explicit suggestion marker and its accept hint from the box\'s suggestion', () => {
    assert.equal(extractWrapped(['❯ Suggested prompt: deploy to production'], { state: 'empty', text: '' }).suggestedPrompt, 'deploy to production');
    assert.equal(extractWrapped(['❯ commit and push  (Tab to accept)'], { state: 'empty', text: '' }).suggestedPrompt, 'commit and push');
  });

  it('a quoted explicit suggestion followed by the accept hint loses both, quotes included (PRR-B R3 m1)', () => {
    for (const box of ['❯ Suggested prompt: "deploy now" (Tab to accept)', '❯ Suggested prompt: “deploy now” (Tab to accept)', '❯ Next prompt: \'deploy now\'  ↵ send']) {
      assert.equal(extractWrapped([box], { state: 'empty', text: '' }).suggestedPrompt, 'deploy now', box);
    }
  });

  it('a submitted wake in the scrollback never extends into the composer box under it', () => {
    const lines = ['❯ [TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read', '⏺ Read it. Should I reply?', '', RULE,
      '❯ [TangleClaw Switchboard] reply sent', '  and acked', RULE, '  P (main) | Sonnet 5 | 55% left'];
    const out = G.tcV6ExtractLiveTurns(lines, 'claude', [], { state: 'not-located', text: '' });
    assert.deepEqual(Array.from(out.switchboard, (e) => e.text), ['[TangleClaw Switchboard] You have 1 unread Medusa message(s): tc message read']);
    assert.equal(out.question, 'Read it. Should I reply?');
  });

  it('a box with real content under it is not the composer: the reading never swallows a reply', () => {
    const lines = ['⏺ Fixed it.', RULE, '❯ go on', RULE, '⏺ On it, continuing now.'];
    const out = G.tcV6ExtractLiveTurns(lines, 'claude', [], { state: 'empty', text: '' });
    assert.deepEqual(userTexts(out), ['go on']);
    assert.match(allText(out), /On it, continuing now/);
  });

  it('the chat neither draws the ghost as a user bubble nor reads it as Working', () => {
    const live = extract('run the tests', { state: 'empty', text: '' });
    const html = G.tcV6ConversationViewMarkup({ project: { id: 1, name: 'P' }, sessionId: 2, events: [],
      chat: { status: 'active', members: [], draft: '', live } });
    const stream = html.slice(html.indexOf('id="v6ChatLive"'), html.indexOf('</ol>', html.indexOf('id="v6ChatLive"')));
    assert.doesNotMatch(stream, /run the tests/, 'no bubble for the ghost');
    assert.doesNotMatch(html, /class="v6-chat-activity is-busy"/);
    assert.match(html, /data-suggested-prompt="run the tests"/, 'it is offered as the distinct ghost suggestion instead');
  });
});

describe('#3414 Part 2: Fleet Sidebar fast-boot snapshot', () => {
  /** Mounts the shell with injectable storage, no network calls involved at all. */
  function mountWithStorage(storage, extraOpts) {
    const G = loadV6Shell();
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const win = { location: { hash: '' }, addEventListener: () => {}, dispatch: () => {} };
    const shell = G.tcCreateV6Shell(doc, Object.assign({ root, window: win, storage }, extraOpts || {}));
    return { shell, root, doc };
  }

  const SNAPSHOT_ROWS = [
    { id: 10, name: 'TC-Lane-FastBoot', engine: { id: 'claude' }, session: { active: true } }
  ];

  it('with no snapshot, boots with an empty sidebar tree (baseline, unaffected)', () => {
    const { root } = mountWithStorage(makeStorage());
    assert.doesNotMatch(root.innerHTML, /TC-Lane-FastBoot/);
  });

  it('with a cached snapshot, the sidebar tree is hydrated SYNCHRONOUSLY at construction -- before any network call could possibly have resolved', () => {
    const storage = makeStorage({ tc_v6_projects_snapshot: JSON.stringify(SNAPSHOT_ROWS) });
    const { root } = mountWithStorage(storage);
    assert.match(root.innerHTML, /TC-Lane-FastBoot/);
  });

  it('an explicit options.tree (a test fixture\'s own seed) takes precedence over the cached snapshot', () => {
    const storage = makeStorage({ tc_v6_projects_snapshot: JSON.stringify(SNAPSHOT_ROWS) });
    const { root } = mountWithStorage(storage, { tree: [] });
    assert.doesNotMatch(root.innerHTML, /TC-Lane-FastBoot/, 'the explicit empty tree wins, not the cache');
  });

  it('setProjects(rows) with real data writes the snapshot for the NEXT boot', () => {
    const storage = makeStorage();
    const { shell } = mountWithStorage(storage);
    shell.setProjects(SNAPSHOT_ROWS);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_projects_snapshot), SNAPSHOT_ROWS);
  });

  it('setProjects([]) does NOT overwrite an existing good snapshot -- a transient empty fetch must not erase yesterday\'s cache', () => {
    const storage = makeStorage({ tc_v6_projects_snapshot: JSON.stringify(SNAPSHOT_ROWS) });
    const { shell } = mountWithStorage(storage);
    shell.setProjects([]);
    assert.deepEqual(JSON.parse(storage.data.tc_v6_projects_snapshot), SNAPSHOT_ROWS);
  });

  it('a fast-booted project also resolves in the sidebar\'s own member-indicator lookup (projectRows), not just the tree shape', () => {
    const storage = makeStorage({ tc_v6_projects_snapshot: JSON.stringify(SNAPSHOT_ROWS) });
    const { root } = mountWithStorage(storage);
    // memberInfo(seatId) resolving (not null) is what adds this state
    // class at all -- an unresolved projectRows lookup renders the link
    // with no is-* class and no glyph, even though the tree shape itself
    // already has the right name.
    assert.match(root.innerHTML, /class="v6-shell-member-link is-live"/);
  });
});

describe('#3415: wrapped URL/Markdown-link stitching across blockquote bars, indented panes, and code labels', () => {
  const G = loadV6Shell();
  const extract = (lines, engine, known) => G.tcV6ExtractLiveTurns(lines, engine || 'claude', known || ['go']);

  it('stitches a blockquote-wrapped URL (the exact Grok sign-in shape from #3415) with zero injected │ or spaces mid-URL', () => {
    const out = extract([
      '❯ sign in',
      '│ https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Djgepukt3K5jdbqWUiWh3LnQ_48NpI-vHZzkaeWN-0cc%26uuid%3D7bbeed64-c7ba-4b29-9a04-',
      '│ 11d3da494922%26mode%3Dlogin%26redirectTarget%3Dcli%26surface%3Dgrok-build%26unified_login%3D1%26signInStarted%3D1&force_login=true'
    ], 'claude', ['sign in']);
    assert.equal(out.turns.length, 2);
    assert.equal(
      out.turns[1].text,
      '│ https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Djgepukt3K5jdbqWUiWh3LnQ_48NpI-vHZzkaeWN-0cc%26uuid%3D7bbeed64-c7ba-4b29-9a04-11d3da494922%26mode%3Dlogin%26redirectTarget%3Dcli%26surface%3Dgrok-build%26unified_login%3D1%26signInStarted%3D1&force_login=true'
    );
  });

  it('stitches a 4-line URL wrapped in Grok\'s 63-space indented pane', () => {
    const pad = ' '.repeat(63);
    const out = extract([
      '❯ sign in',
      `${pad}https://accounts.x.ai/sign-in?redirect=%2Fgrok-build%2Fsetup`,
      `${pad}%26token%3Dabc123def456ghi789`,
      `${pad}%26state%3Dxyz987`
    ], 'grok', ['sign in']);
    assert.equal(out.turns[1].text, 'https://accounts.x.ai/sign-in?redirect=%2Fgrok-build%2Fsetup%26token%3Dabc123def456ghi789%26state%3Dxyz987');
  });

  it('stitches a wrapped Markdown link split mid-target across lines, with the closing paren and trailing prose intact', () => {
    const out = extract(['❯ go', 'See [this link](https://example.com/a/very/long/', 'path/that/wraps) for details']);
    assert.equal(out.turns[1].text, 'See [this link](https://example.com/a/very/long/path/that/wraps) for details');
  });

  it('strips an indented ">" blockquote marker on a continuation line, same as "│"', () => {
    const out = extract(['❯ go', '  > https://example.com/a-very-long-path-segment-', '  > continuation-of-the-path']);
    assert.equal(out.turns[1].text, '> https://example.com/a-very-long-path-segment-continuation-of-the-path');
  });

  it('merges regardless of WRAP_WIDTH_THRESHOLD when prev ends mid-URL -- a short continuation line still glues', () => {
    const out = extract(['❯ go', 'https://example.com/path-ending-in-a-hyphen-', 'x']);
    assert.equal(out.turns[1].text, 'https://example.com/path-ending-in-a-hyphen-x', 'a 1-char continuation still stitched, below the 55-char floor');
  });

  it('regression guard: an ORDINARY short continuation (prev does not end mid-URL) still joins with a newline, not glued', () => {
    const out = extract(['❯ go', 'short line one.', 'short line two.']);
    assert.equal(out.turns.length, 2);
    assert.equal(out.turns[1].text, 'short line one.\nshort line two.', 'joined as two lines of the SAME reply, never glued into one run-on sentence');
  });

  // #3775: a COMPLETE bare-origin URL (no path at all) is never a
  // wrap-in-progress either, same treatment as the known-extension case
  // above -- it never even forces the merge in the first place.
  it('a complete bare-origin URL is never glued to unrelated prose on the next line', () => {
    const out = extract(['❯ go', 'Staging preview: https://stage.casajirafapv.com', 'Audit unavailable.']);
    assert.equal(out.turns[1].text, 'Staging preview: https://stage.casajirafapv.com\nAudit unavailable.');
  });

  // #3791 (live MagicDNS QA, follow-up to #3775/#3609): the SAME bare
  // origin with a trailing `/` and nothing else is the same URL by
  // convention (its own root path) -- before this fix, URL_BARE_ORIGIN's
  // `[^/\s]+\.[a-z]{2,}$` had no allowance for that trailing slash, so
  // this shape alone read as still-open and glued the next line's
  // ordinary prose onto it with no space: the exact live repro,
  // `https://stage.casajirafapv.comAudit` (`DNS_LOOKUP_FAILED` once sent
  // to the unfurl endpoint as if it were one hostname).
  it('a complete bare-origin URL with a trailing slash and nothing else is ALSO never glued to the next line\'s prose (#3791)', () => {
    const out = extract(['❯ go', 'Staging preview: https://stage.casajirafapv.com/', 'Audit unavailable.']);
    assert.equal(out.turns[1].text, 'Staging preview: https://stage.casajirafapv.com/\nAudit unavailable.',
      'joined as two lines of the same reply -- never "...com/Audit unavailable." as one run-on token');
  });

  it('the same trailing-slash bare origin, now carrying a port, is also never glued (#3791)', () => {
    const out = extract(['❯ go', 'Reachable at https://cursatory.tail123678.ts.net:8443/', 'Confirm access.']);
    assert.equal(out.turns[1].text, 'Reachable at https://cursatory.tail123678.ts.net:8443/\nConfirm access.');
  });

  // Contrast: a bare origin's trailing slash is still never confused with
  // a REAL path that happens to end in `/` right before more path-shaped
  // text -- that genuinely ambiguous case is unchanged by this fix, since
  // URL_BARE_ORIGIN never matches a URL with an actual path in it at all.
  it('a trailing slash after a REAL path still glues when the next line looks like a further path segment (unchanged by #3791)', () => {
    const out = extract(['❯ go', 'See https://example.com/releases/', 'v6.8.18/notes']);
    assert.equal(out.turns[1].text, 'See https://example.com/releases/v6.8.18/notes');
  });

  describe('lineMarkup / messageMarkup: backticked labels and duplicate bare URLs', () => {
    it('strips surrounding backticks from a Markdown link label, rendering clean text', () => {
      const html = G.tcV6MessageMarkup('[`read the docs`](https://example.com/docs)', {}, {});
      assert.doesNotMatch(html, /`/);
      assert.match(html, />read the docs</);
    });

    it('deduplicates two identical consecutive bare URLs separated only by whitespace', () => {
      const html = G.tcV6MessageMarkup('https://example.com/x https://example.com/x', {}, {});
      const count = (html.match(/href="https:\/\/example\.com\/x"/g) || []).length;
      assert.equal(count, 1);
    });

    it('does NOT deduplicate two DIFFERENT consecutive bare URLs', () => {
      const html = G.tcV6MessageMarkup('https://example.com/x https://example.com/y', {}, {});
      assert.match(html, /href="https:\/\/example\.com\/x"/);
      assert.match(html, /href="https:\/\/example\.com\/y"/);
    });

    it('does NOT deduplicate the same URL when real text separates the two occurrences', () => {
      const html = G.tcV6MessageMarkup('https://example.com/x and also https://example.com/x', {}, {});
      const count = (html.match(/href="https:\/\/example\.com\/x"/g) || []).length;
      assert.equal(count, 2, 'a real gap between them means they are two genuine mentions, not terminal-formatting duplication');
    });
  });
});

// The committed Codex panes, for the three groups below. As the chat gets a
// pane: the server trims every capture (`_exec` in lib/tmux.js), so blank rows
// at the top never reach the reader.
const FIXTURES = path.join(__dirname, 'fixtures', 'codex-paste-echo');
const served = (text) => text.trim().split('\n');
const rows = (file) => served(fs.readFileSync(path.join(FIXTURES, file), 'utf8'));
// An earlier turn's last row above a prompt, and the idle composer, status bar
// and footer at the bottom, both as the real pane draws them.
const ABOVE = ['▸ Worked for 4s • 15:02', '', ''];
const IDLE_COMPOSER = ['', '', ...rows('ta-pm-codex-pane-200x49.txt').slice(-5)];

/**
 * Every frame captured from a real Codex pane in `fixtures/codex-panes`
 * (read only, four Codex versions). Some were captured with their escape
 * codes; those come off here, since the app captures without them.
 * @returns {Array<{id: string, lines: string[]}>} `id` is `<file>/<part>/<name or index>`.
 */
function codexFrames() {
  const dir = path.join(__dirname, 'fixtures', 'codex-panes');
  const found = [];
  // eslint-disable-next-line no-control-regex
  const text = (row) => row.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const walk = (node, id) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if ((key === 'lines' || key === 'rows') && Array.isArray(value)) found.push({ id, lines: served(value.map(text).join('\n')) });
      else walk(value, `${id}/${key}`);
    }
  };
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const part of ['panes', 'channelPanes', 'turnFrames', 'watchTimeline']) walk(doc[part], `${file}/${part}`);
  }
  return found;
}
const FRAMES = codexFrames();

describe('#3883: a multi-paragraph paste into Codex stays one USER turn (Architect A6822-LA-WAVE5 A1-A5, A1-R2)', () => {
  const G = loadV6Shell();
  const known = (file) => JSON.parse(fs.readFileSync(path.join(FIXTURES, file), 'utf8'));
  const extract = (lines, engine, knownTexts) => plain(G.tcV6ExtractLiveTurns(lines, engine, knownTexts || []));
  const PASTE = known('multiparagraph-paste.known.json');
  const PARAGRAPHS = PASTE[0].split('\n\n');
  const REPLY = 'The draft is clear and reads well.';

  // Codex re-draws the paste under its › row: every later row indented by two,
  // a blank row between paragraphs, `**bold**` without its asterisks. Before
  // #3883 the first row that no longer matched the recorded text cleared the
  // echo, and every indented row after it was read as the assistant's.
  it('(i) recorded, mid-turn: the USER turn holds the recorded paste; nothing is an ASSISTANT turn while Codex is still Working', () => {
    const out = extract(rows('multiparagraph-paste-midturn.txt'), 'codex', PASTE);
    assert.deepEqual(out.turns, [{ role: 'user', text: PASTE[0], recorded: true }]);
  });

  it('(i) a row cut at the pane\'s edge does not match the recorded text, and is still the operator\'s', () => {
    const lines = rows('multiparagraph-paste-midturn.txt');
    const cut = lines.find((r) => r.startsWith('  #'));
    assert.equal(cut.length, 200, 'the row fills the 200-column pane');
    assert.ok(PARAGRAPHS[7].length > 198, 'the hashtag line is wider than the pane');
    assert.ok(!PASTE[0].includes(cut.trim()), 'cut short, the row is not part of the recorded text');
    // This recorded text has no asterisks to lose, so the cut row is the only one that differs from it.
    const unmarked = PASTE[0].replace(/\*\*/g, '');
    assert.deepEqual(extract(lines, 'codex', [unmarked]).turns, [{ role: 'user', text: unmarked, recorded: true }]);
  });

  it('(ii) recorded, after the reply: the `• ` reply and its own indented continuation and bullets are the ASSISTANT turn; nothing leaked, nothing swallowed', () => {
    const out = extract(rows('multiparagraph-paste-replied.txt'), 'codex', PASTE);
    assert.equal(out.turns.length, 2);
    assert.deepEqual(out.turns[0], { role: 'user', text: PASTE[0], recorded: true });
    const reply = out.turns[1];
    assert.equal(reply.role, 'assistant');
    assert.ok(reply.text.startsWith(REPLY), reply.text.slice(0, 80));
    assert.ok(reply.text.includes('thanks so people see them before the credits.'), 'the reply\'s indented continuation stays with the reply');
    assert.ok(reply.text.includes('Suggested first sentence:') && reply.text.includes('Keep the hashtags to six'), 'the reply\'s own indented • bullets stay with the reply');
    assert.ok(!reply.text.includes(PARAGRAPHS[2]) && !reply.text.includes('#OpenSource') && !reply.text.includes('first public release'), 'no paragraph of the paste leaks into the reply');
  });

  it('(iii) unrecorded: the USER turn keeps every paragraph break, as Codex drew them', () => {
    const lines = rows('multiparagraph-paste-replied.txt');
    const out = extract(lines, 'codex', []);
    assert.equal(out.turns.length, 2);
    const drawn = lines.slice(3, 18).filter(Boolean).map((r) => r.slice(2));
    assert.equal(drawn.length, 8);
    assert.deepEqual(out.turns[0], { role: 'user', text: drawn.join('\n\n') }, 'eight paragraphs, separated by blank lines');
    assert.ok(!out.turns[0].text.includes('**'), 'as drawn: Codex rendered the bold without its asterisks');
    assert.equal(out.turns[1].role, 'assistant');
    assert.ok(out.turns[1].text.startsWith(REPLY));
  });

  it('(iv) Claude regression guard: a ❯ paste reads exactly as on main — #3199\'s blank row still ends the continuation', () => {
    const lines = rows('claude-multiparagraph-paste.txt');
    const claudeKnown = known('claude-multiparagraph-paste.known.json');
    // The Claude shape of the same paste: ❯ row, three indented paragraphs
    // behind blank rows, a ⏺ reply. Expected values are main's own output,
    // derived from the fixture rows so the guard reads as a contract.
    const body = (r) => r.replace(/^(?:❯|⏺) ?/, '').replace(/^ {2}/, '');
    const paragraphs = lines.filter((r) => /^ {2}\S/.test(r)).map(body);
    const reply = body(lines.find((r) => r.startsWith('⏺ ')));
    const recorded = extract(lines, 'claude', claudeKnown);
    assert.deepEqual(recorded.turns, [{ role: 'user', text: claudeKnown[0], recorded: true }, { role: 'assistant', text: reply }]);
    const unrecorded = extract(lines, 'claude', []);
    assert.deepEqual(unrecorded.turns, [
      { role: 'user', text: body(lines[0]) },
      { role: 'assistant', text: [...paragraphs, reply].join('\n') }
    ], 'unchanged on main: after the first blank row the rest is read as the reply (Claude keeps #3199)');
  });

  it('(v) a short first row ("Hi team,") followed by indented paragraphs is one USER turn: the 55-character gate does not apply to a sent Codex prompt', () => {
    const out = extract(rows('short-first-row.txt'), 'codex', []);
    assert.deepEqual(out.turns, [{ role: 'user', text: ['Hi team,', 'The announcement draft is below; please review the wording before I post it.', PARAGRAPHS[2]].join('\n\n') }]);
    assert.match(String(out.activity), /^Working/);
  });

  it('a real Codex pane (tmux capture-pane, 200x49): the `Attached:` row under a blank row is the USER turn, and the • reply starts the ASSISTANT turn', () => {
    const lines = rows('ta-pm-codex-pane-200x49.txt');
    const at = lines.findIndex((r) => r.startsWith('  Attached: '));
    const [first, second, , attached, , , reply] = lines.slice(at - 3);
    assert.ok(first.startsWith('› ') && reply.startsWith('• '), 'the pane\'s own shape');
    const prompt = `${first.slice(2).trim()}\n${second.trim()}\n\n${attached.trim()}`;
    // Typed into the terminal, then the same rows sent from the chat and recorded.
    for (const [knownTexts, turn] of [[[], { role: 'user', text: prompt }], [[prompt], { role: 'user', text: prompt, recorded: true }]]) {
      const { turns } = extract(lines, 'codex', knownTexts);
      const user = turns.findIndex((t) => t.text === prompt);
      assert.deepEqual(turns[user], turn, 'the whole prompt, its attachment row included, is one USER turn');
      assert.equal(turns[user + 1].role, 'assistant');
      assert.ok(turns[user + 1].text.startsWith(reply.slice(2).trim()));
      assert.ok(!turns.some((t) => t.role === 'assistant' && t.text.includes('Attached: ')), 'the attachment row is never the assistant\'s');
      // The later reply keeps its OWN indented bullets: the boundary ended at the first column-0 row.
      const bullets = lines.filter((r) => /^ {2}• /.test(r)).map((r) => r.trim().slice(2));
      assert.equal(bullets.length, 4);
      assert.ok(turns.some((t) => t.role === 'assistant' && bullets.every((b) => t.text.includes(b))));
    }
  });

  it('A3: keyed on Codex AND its › glyph — without either, the paste reads as it did before #3883', () => {
    const lines = rows('multiparagraph-paste-replied.txt');
    // Only the paste's own row changes glyph; the composer below keeps its ›.
    const otherGlyph = lines.map((r) => r.replace(`› ${PARAGRAPHS[0]}`, `❯ ${PARAGRAPHS[0]}`));
    const before = extract(otherGlyph, 'claude', PASTE);
    assert.ok(before.turns.some((t) => t.role === 'assistant' && t.text.includes(PARAGRAPHS[2])), 'the pre-#3883 reading: the later paragraphs leak');
    assert.deepEqual(extract(otherGlyph, 'codex', PASTE).turns, before.turns, 'Codex without the › glyph gets no structural boundary');
    for (const engine of ['claude', 'antigravity', 'grok', 'aider']) {
      for (const knownTexts of [PASTE, []]) {
        assert.deepEqual(extract(lines, engine, knownTexts), extract(otherGlyph, engine, knownTexts), `${engine} showing a › row gets none either`);
      }
    }
  });

  // A1-R2: Codex draws the same › glyph on an earlier prompt it pins to the
  // top row, on its composer and on a dialog's selected option. The indented
  // rows under those are not the operator's.
  it('A1-R2: only a sent prompt takes the rows under it — a blank row directly above, and another › row below at the left edge', () => {
    const paste = ['› First paragraph.', '', '  Second paragraph.'];
    const second = (lines) => extract(served(lines.join('\n')), 'codex').turns.find((t) => t.text.includes('Second paragraph.')).role;
    assert.equal(second([...ABOVE, ...paste, ...IDLE_COMPOSER]), 'user');
    assert.equal(second([...paste, ...IDLE_COMPOSER]), 'assistant', 'nothing above it: the copy pinned to the top row');
    assert.equal(second(['', '', ...paste, ...IDLE_COMPOSER]), 'assistant', 'only blank rows above it: they are trimmed off, so it arrives as the pinned copy does');
    assert.equal(second(['• A row of a reply', ...paste, ...IDLE_COMPOSER]), 'assistant', 'text directly above it');
    assert.equal(second([...ABOVE, ...paste]), 'assistant', 'the last › row: an unsent draft or a menu option');
    assert.equal(second([...ABOVE, ...paste, '', '  › 1. An option of a question Codex asks']), 'assistant', 'an indented › belongs to the text around it');
    assert.deepEqual(extract([...ABOVE, '› One.', '', '› Two.', '', '  More of two.', ...IDLE_COMPOSER], 'codex').turns,
      [{ role: 'user', text: 'One.' }, { role: 'user', text: 'Two.\n\nMore of two.' }], 'two prompts in a row share one blank row');
  });

  it('A4-R2 (a): under a prompt Codex pinned to the top row, the rows stay the ASSISTANT\'s and a question in them is still asked', () => {
    const { lines } = FRAMES.find(({ id }) => id === 'codex-0.161.0.json/watchTimeline/frames/47');
    assert.ok(lines[0].startsWith('› ') && !lines[1] && lines[2].startsWith('  Worked for '), 'a pinned prompt, a blank row, an indented row');
    const pinned = { role: 'user', text: lines[0].slice(2).trim() };
    assert.deepEqual(extract(lines, 'codex').turns.slice(0, 2), [pinned, { role: 'assistant', text: lines[2].trim() }]);
    // The same pinned prompt, with the reply's last paragraph under it asking something.
    const asking = extract([...lines.slice(0, 2), '  Shall I go on with the rest?', ...IDLE_COMPOSER], 'codex');
    assert.deepEqual(asking.turns, [pinned, { role: 'assistant', text: 'Shall I go on with the rest?' }]);
    assert.equal(asking.question, 'Shall I go on with the rest?');
  });

  it('A4-R2 (b): the folder-trust and update dialogs read as on main — the other options and the key hints are never the operator\'s', () => {
    const dialogs = FRAMES.filter(({ id }) => /\/(?:trustDialog|updateDialog)\b/.test(id));
    assert.equal(new Set(dialogs.map(({ id }) => id.replace(/\.json\/\w+/, '').replace(/\/visible$/, ''))).size, 8, 'both dialogs in all four versions');
    for (const { id, lines } of dialogs) {
      const option = lines.findIndex((r) => r.startsWith('› 1. '));
      assert.deepEqual(extract(lines, 'codex').turns.slice(-2), [
        { role: 'user', text: lines[option].slice(2).trim() },
        { role: 'assistant', text: lines.slice(option + 1).map((r) => r.trim()).filter(Boolean).join('\n') }
      ], id);
    }
  });

  it('A4-R2: in every captured Codex frame, the USER turns are exactly the prompts as drawn — a › row and the indented rows directly under it', () => {
    // Two limits. A dialog's option row counts as a USER turn because the chat
    // reads it as one, not because that is right (#4002). And indented rows
    // directly under a WHOLE copy of a prompt would count as the prompt's here,
    // while the chat gives them to the reply, as it should: no captured frame
    // shows that, so the tests for #4001 below draw their own.
    assert.ok(FRAMES.length > 500, `${FRAMES.length} frames`);
    for (const { id, lines } of FRAMES) {
      const dialog = lines.some((r) => /^› 1\. /.test(r));
      const composer = dialog ? -1 : lines.findLastIndex((r) => r.startsWith('›'));
      const drawn = [];
      lines.forEach((r, i) => {
        // Not the operator's: the composer, its placeholder above a dialog, a wake.
        if (!r.startsWith('› ') || i === composer || /^› (?:Ask Codex to do anything|\[TangleClaw Switchboard\])/.test(r)) return;
        const under = lines.slice(i + 1);
        // Nothing under a dialog's option, or under a copy Codex cut short (#4001), belongs to it.
        const rest = dialog || r.endsWith('…') ? [] : under.slice(0, under.findIndex((row) => !/^\s/.test(row)));
        drawn.push([r.slice(2), ...rest].map((row) => row.trim()).join('\n'));
      });
      assert.deepEqual(extract(lines, 'codex').turns.filter((t) => t.role === 'user').map((t) => t.text), drawn, id);
    }
  });

  it('A4-R2 (d): pasted rows that look like a tool call, its output, a busy row or a switchboard command stay in the USER turn', () => {
    const pasted = ['$ git push', '└ Everything up-to-date', '• Ran npm test', 'esc to interrupt', 'tc message read', 'Worked for 2m 9s'];
    const out = extract([...ABOVE, '› What does this log mean?', '', ...pasted.map((r) => `  ${r}`), '', '', '• The push had nothing to send.', ...IDLE_COMPOSER], 'codex');
    assert.deepEqual(out.turns, [{ role: 'user', text: `What does this log mean?\n\n${pasted.join('\n')}` }, { role: 'assistant', text: 'The push had nothing to send.' }]);
    assert.deepEqual([out.activity, out.switchboard], [null, []], 'and none of them is acted on');
  });

  it('A4-R2 (d): a second recorded message drawn under the same › row keeps its own turn (#3355)', () => {
    const queued = ['Please check the build first.', 'Then post the release notes.'];
    const out = extract([...ABOVE, `› ${queued[0]}`, `  ${queued[1]}`, '', '', '• On it.', ...IDLE_COMPOSER], 'codex', queued);
    assert.deepEqual(out.turns, [...queued.map((text) => ({ role: 'user', text, recorded: true })), { role: 'assistant', text: 'On it.' }]);
  });

  it('A4-R2 (d): the first row at the left edge ends the operator\'s turn — a reply that opens with their own words keeps the rows under it', () => {
    const asked = 'Please check these two:\n• Login page\n• Search page';
    const out = extract([...ABOVE, '› Please check these two:', '  • Login page', '  • Search page', '', '',
      '• Login page', '  Loads, and signs in with the test account.', ...IDLE_COMPOSER], 'codex', [asked]);
    assert.deepEqual(out.turns, [{ role: 'user', text: asked, recorded: true }, { role: 'assistant', text: 'Loads, and signs in with the test account.' }],
      'its first row matches the recorded message and is taken for its echo, as on main; the rest of the reply is not');
  });
});

describe('#4001: under the copy of the last prompt that Codex pins to the top row, every row is the ASSISTANT\'s', () => {
  const G = loadV6Shell();
  const turnsOf = (lines, known) => plain(G.tcV6ExtractLiveTurns(served(lines.join('\n')), 'codex', known || [])).turns;
  const ASKED = 'Please check whether the release notes mention the two new settings, then list every page that still names the old ones.\nKeep it to 10 rows.';
  /**
   * The copy as Codex draws it: the prompt in one line, cut with `…` when it
   * would reach the pane's last column.
   * @param {string} prompt
   * @param {number} columns - The pane's width.
   * @returns {string}
   */
  const copyOf = (prompt, columns) => {
    const line = `› ${prompt.replace(/\s+/g, ' ')}`;
    return line.length < columns ? line : `${line.slice(0, columns - 2)}…`;
  };

  it('in every captured frame whose copy is cut short, the rows under it open the ASSISTANT\'s first turn', () => {
    const cut = FRAMES.filter(({ lines }) => /^› .*…$/.test(lines[0]) && !lines[0].startsWith('› [TangleClaw Switchboard]'));
    assert.ok(cut.length > 250, `${cut.length} frames`);
    const flat = (t) => t.replace(/\s+/g, ' ').trim();
    for (const { id, lines } of cut) {
      const under = lines.slice(1);
      const [copy, reply] = turnsOf(lines);
      assert.deepEqual(copy, { role: 'user', text: lines[0].slice(2) }, id);
      // Codex's own `└ Tip:` row is not shown anywhere.
      const own = flat(under.slice(0, under.findIndex((r) => /^\S/.test(r))).filter((r) => !/^ *└/.test(r)).join(' '));
      if (own) assert.ok(reply.role === 'assistant' && flat(reply.text).startsWith(own), `${id}: ${own.slice(0, 80)}`);
    }
  });

  it('cut short or whole, recorded or not: the copy is the USER turn, and the reply keeps its short rows and the rows the prompt holds too', () => {
    const rest = ['  1', '  OK', '  Keep it to 10 rows.', '', '  The other pages are fine.'];
    for (const [columns, isCut] of [[80, true], [200, false]]) {
      const copy = copyOf(ASKED, columns);
      assert.equal(copy.endsWith('…'), isCut);
      const reply = { role: 'assistant', text: rest.filter(Boolean).map((r) => r.trim()).join('\n') };
      assert.deepEqual(turnsOf([copy, ...rest, ...IDLE_COMPOSER], [ASKED]), [{ role: 'user', text: ASKED, recorded: true }, reply], `${columns} columns, recorded`);
      assert.deepEqual(turnsOf([copy, ...rest, ...IDLE_COMPOSER]), [{ role: 'user', text: copy.slice(2) }, reply], `${columns} columns, typed in the terminal`);
      // The next prompt, or the reply's next paragraph, right after the reply's last row on screen.
      assert.deepEqual(turnsOf([copy, '', ...rest, '', '', '› Thanks.', '', '', '• Welcome.', ...IDLE_COMPOSER]).slice(0, 2), [{ role: 'user', text: copy.slice(2) }, reply]);
      assert.deepEqual(turnsOf([copy, '  1', '', '• Done.', ...IDLE_COMPOSER]).slice(1), [{ role: 'assistant', text: '1\nDone.' }]);
    }
    // The end of a proposed plan leaves the two blank rows a sent prompt leaves; the … still tells.
    assert.deepEqual(turnsOf([copyOf(ASKED, 80), '  3. Publish the notes.', '', '', '• Shall I start?', ...IDLE_COMPOSER]).slice(1), [{ role: 'assistant', text: '3. Publish the notes.\nShall I start?' }]);
  });

  it('a prompt sent at the very top is not that copy: the server trims the blank rows above it, and it keeps the rows directly under it', () => {
    const sent = ['› Please check the two release pages for me, and the links on them as well.', '  Do not change anything.'];
    const turn = { role: 'user', text: sent.map((r) => r.slice(2)).join('\n') };
    assert.deepEqual(turnsOf([...sent, '', '', '• Both are fine.', ...IDLE_COMPOSER]), [turn, { role: 'assistant', text: 'Both are fine.' }]);
    assert.deepEqual(turnsOf([...sent, '', '', '', '› Thanks.', '', '', '• Welcome.', ...IDLE_COMPOSER])[0], turn, 'one more blank row above the next prompt');
    assert.deepEqual(turnsOf([...sent, '', ...IDLE_COMPOSER]), [turn], 'and one more above the composer');
  });

  it('a sent message that really ends in … is matched whole with its record', () => {
    const later = 'I will come back to the second part of this later…';
    assert.deepEqual(turnsOf([`› ${later}`, '', '', '• Fine.', ...IDLE_COMPOSER], [later, `${later.slice(0, -1)} today.`]),
      [{ role: 'user', text: later, recorded: true }, { role: 'assistant', text: 'Fine.' }]);
  });
});

describe('#4003: Codex\'s start screen, composer and footer are never messages', () => {
  const G = loadV6Shell();
  /** Every field of a read, the ones a plain copy drops included. */
  const read = (lines, composer, engine) => {
    const out = G.tcV6ExtractLiveTurns(served(lines.join('\n')), engine || 'codex', [], composer);
    return { ...plain(out), composerDraft: out.composerDraft, suggestedPrompt: out.suggestedPrompt };
  };
  const TITLE = /^\s*(?:│\s*)?>_ OpenAI Codex \(v/;
  const STATUS = '  gpt-5.4 high · ~/code/demo';
  const TALK = ['• Hello.', '', '', '› Is the build green?', '', '', '• Yes. Shall I merge it?', '', ''];
  const TURNS = [{ role: 'assistant', text: 'Hello.' }, { role: 'user', text: 'Is the build green?' }, { role: 'assistant', text: 'Yes. Shall I merge it?' }];

  it('no captured frame shows a row of its start screen, composer or footer in a turn', () => {
    for (const { id, lines } of FRAMES) {
      const dialog = lines.some((r) => /^› 1\. /.test(r));
      const title = lines.findIndex((r) => TITLE.test(r) || r.startsWith('>_ OpenAI Codex'));
      const first = (from, re) => { const at = lines.slice(from).findIndex((r) => re.test(r)); return at < 0 ? lines.length : from + at; };
      // The start screen is every row above the first one at the left edge.
      // Above a dialog, only the title's own rows are: the rest can be its question.
      const head = title < 0 ? [] : lines.slice(0, dialog ? first(title, /^$/) : first(title + 1, /^[^\s│╰]/));
      const foot = dialog ? [] : lines.slice(lines.findLastIndex((r) => r.startsWith('›')));
      const chrome = new Set([...head, ...foot].map((r) => r.replace(/^›/, '').trim()).filter(Boolean));
      const shown = read(lines).turns.flatMap((t) => t.text.split('\n'));
      assert.deepEqual(shown.filter((r) => chrome.has(r) || TITLE.test(r)), [], id);
      // What is left of the start screen once its title has scrolled off.
      assert.deepEqual(shown.filter((r, i) => /^\/(?:init|status|permissions|model|review) - /.test(r) || (i === 0 && /^[~/]\S*$/.test(r))), [], id);
    }
  });

  it('a new session has no turn and asks nothing, whatever greeting or picture Codex draws', () => {
    const fresh = FRAMES.filter(({ id }) => /\/startScreen\b/.test(id));
    assert.equal(new Set(fresh.map(({ id }) => id.split('/')[0])).size, 4, 'all four versions');
    // Codex 0.178 sprinkles dots over the blank cells around the composer.
    for (const footer of [[STATUS, '  ? for shortcuts'], ['  ? for shortcuts']]) {
      fresh.push({ id: 'dots', lines: ['  >_ OpenAI Codex (v0.178.0)', '  ~/code/demo', '  permissions: YOLO mode', '', '  What should we build?', '⠁      ⠂', '› Ask Codex to do anything   ⠈', '   ⠄       ⡀', ...footer] });
    }
    for (const { id, lines } of fresh) assert.deepEqual([read(lines).turns, read(lines).question], [[], null], id);
  });

  it('a new chat says nothing is recorded yet only until its first message shows, on the pane or on its way there', () => {
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    const shell = G.tcCreateV6Shell(doc, { root, window: { location: { hash: '#/projects/x' }, addEventListener: () => {} }, storage: null });
    const start = ['  >_ OpenAI Codex (v0.178.0)', '     ~/code/demo', '', ''];
    const [fresh, talk] = [read([...start, ...IDLE_COMPOSER]), read([...start, '› Is it done?', '', '', '• Yes.', ...IDLE_COMPOSER])];
    const view = (chat) => ({ project: { id: 12, name: 'P' }, sessionId: 1, events: [], chat: { status: 'active', members: [], live: fresh, ...chat } });
    shell.setDetail({ kind: 'conversation', view: view() });
    assert.match(root.innerHTML, /<p id="v6ChatEmpty"[^>]*>No conversation events recorded/);
    const line = doc.getElementById('v6ChatEmpty');
    const hiddenOnceRead = (live) => { shell.setLive({ peek: null, live }); return line.hidden; };
    assert.deepEqual([fresh, talk, fresh].map(hiddenOnceRead), [false, true, false]);
    shell.beginSend(12, 'Is it done?', 's1');
    assert.equal(line.hidden, true, 'the first message is on its way');
    shell.endSend(12, 'Is it done?', 's1');
    assert.equal(line.hidden, false, 'it was not sent after all');
    assert.doesNotMatch(G.tcV6ConversationViewMarkup(view({ pending: { id: 's1', text: 'Is it done?' } })), /No conversation events recorded/);
    // Recorded, no longer on its way, and not on the pane yet. The page redraws the chat for it; a view that
    // gains it in place hides the line too, whether it is drawn after the live turns or before them.
    for (const [lastSent, tail] of [[{ id: 's1', text: 'Is it done?' }, true], [null, false]]) {
      const sent = view({ lastSent });
      shell.setDetail({ kind: 'conversation', view: sent });
      const drawn = doc.getElementById('v6ChatEmpty');
      assert.ok(drawn && !drawn.hidden, 'nothing is recorded yet');
      sent.events.push({ role: 'user', content: 'Is it done?' });
      shell.setLive({ peek: null, live: fresh });
      assert.deepEqual([drawn.hidden, /Is it done\?/.test(doc.getElementById('v6ChatRecordedTail').innerHTML)], [true, tail]);
      shell.setDetail({ kind: 'conversation', view: sent });
      assert.doesNotMatch(root.innerHTML, /No conversation events recorded/);
    }
  });

  it('A4-R2 (c): an unsent draft and the status line under it are in no turn, so the chat never says Working for one', () => {
    const drafts = FRAMES.filter(({ id }) => /\/typing\b/.test(id));
    assert.equal(new Set(drafts.map(({ id }) => id.split('/')[0])).size, 4, 'all four versions');
    for (const { id, lines } of drafts) {
      const draft = lines.find((r) => /^› (?:half typed|typed but not sent)/.test(r)).slice(2).trim();
      const live = read(lines);
      assert.deepEqual([live.turns, G.tcV6ChatBusyLabel({ live })], [[], null], id);
      assert.equal(read(lines, { state: 'draft', text: draft }).composerDraft, draft, `${id}: known as unsent when the server says so`);
    }
    // An open question stays open while the answer is typed, and typed words are not acted on.
    const typing = read([...TALK, '› Yes, then run', '  tc message read', '', STATUS]);
    assert.deepEqual([typing.turns, typing.question, typing.switchboard], [TURNS, 'Yes. Shall I merge it?', []]);
    assert.equal(read([...TALK, '›', '', STATUS], { state: 'draft', text: 'Yes' }).composerDraft, null, 'an empty composer holds no draft');
  });

  it('the status line is known by its place, not its words: the default one, a longer one, and a thread named after a command', () => {
    const rule = '─'.repeat(60);
    for (const footer of [[STATUS], [STATUS, '  ? for shortcuts'], [`${STATUS} · tc message read`, '  ← for agents · ? for shortcuts'], ['  100% context left'], ['  any text at all, ', '  over two rows']]) {
      for (const composer of [['› Ask Codex to do anything', ''], [rule, '› Ask Codex to do anything', rule], [rule, '› Yes, but first', '  run the tests', rule]]) {
        const { turns, switchboard } = read([...TALK, ...composer, ...footer]);
        assert.deepEqual([turns, switchboard], [TURNS, []], [...composer, ...footer].join(' / '));
      }
    }
    // An idle footer still ends what the pane last looked busy with.
    const picture = [...TALK.slice(0, 6), '• Here is the logo:', '', '  ⣀⣤⣶⣿⣶⣤⣀', '', '', '› Ask Codex to do anything', '', STATUS];
    assert.deepEqual([read(picture).activity, read([...picture, '  ? for shortcuts']).activity], ['Working…', null]);
  });

  it('a shell command being typed: Codex draws ! in place of its ›', () => {
    for (const shell of [['! git status', '', STATUS, '                    Shell mode'], ['─'.repeat(60), '! git status', '─'.repeat(60), STATUS]]) {
      assert.deepEqual(read([...TALK, ...shell]).turns, TURNS);
    }
  });

  it('what only reads like chrome stays: a reply may quote the title, the status line or a path, and a dialog keeps its question', () => {
    const quoted = ['• Codex opens like this:', '', '  >_ OpenAI Codex (v0.178.0)', '  ~/code/demo', '', STATUS, '', ''];
    assert.deepEqual(read([...TALK, '› How does it look?', '', '', ...quoted, ...IDLE_COMPOSER]).turns.at(-1),
      { role: 'assistant', text: `Codex opens like this:\n>_ OpenAI Codex (v0.178.0)\n~/code/demo\n${STATUS.trim()}` });
    // The end of an old reply at the top of the pane, where the rest of a start screen would be.
    for (const tail of [['/clear resets the session.'], ['/init - create an AGENTS.md file', '  is what I would run first.']]) {
      assert.equal(read([...tail, '', '', '› Thanks.', '', '', '• Welcome.', ...IDLE_COMPOSER]).turns[0].text, tail.map((r) => r.trim()).join('\n'));
    }
    const { lines } = FRAMES.find(({ id }) => id === 'codex-0.156.1.json/panes/trustDialog');
    assert.ok(lines.some((r) => TITLE.test(r)));
    assert.deepEqual(read(lines).turns.map((t) => t.text.split('\n')[0]), ['Folder access', '1. Trust and continue', '2. Quit']);
    // A picker opened on a new session, and a form that is taller than any footer.
    const head = ['  >_ OpenAI Codex (v0.178.0)', '  ~/code/demo', ''];
    assert.deepEqual(read([...head, '  Select Model', '', '› 1. gpt-5.4 (current)', '  2. gpt-5.4-mini', '', '  Press enter to confirm or esc to go back']).turns.map((t) => t.text),
      ['Select Model', '1. gpt-5.4 (current)', '2. gpt-5.4-mini\nPress enter to confirm or esc to go back']);
    const form = ['  Folder access', '  Codex can edit files here.', '  It can run commands here.', '  Do you trust this folder?', '  Press enter to continue.'];
    assert.deepEqual(read(['› Ask Codex to do anything', '', ...form]).turns, [{ role: 'assistant', text: form.map((r) => r.trim()).join('\n') }]);
  });

  it('keyed on Codex: another engine showing the same rows reads as before', () => {
    const { lines } = FRAMES.find(({ id }) => id === 'codex-0.161.0.json/panes/idleDefaultLayout');
    for (const engine of ['claude', 'antigravity', 'grok', 'aider']) {
      assert.match(JSON.stringify(read(lines, undefined, engine).turns), /OpenAI Codex.*GPT-6\.1-Sol default/, engine);
    }
  });
});
