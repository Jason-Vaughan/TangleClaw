'use strict';

/*
 * #3451 (Car v683-W1-A): a background repoll's full `render()` replaces
 * `#v6ChatInput` via `root.innerHTML`, so a fresh `<textarea>` always
 * starts at `scrollTop: 0` — scrolling a long draft back to the top mid-
 * edit. `captureViewState()`/`restoreViewState()` (`public/v6-shell.js`)
 * now capture and restore `#v6ChatInput.scrollTop` unconditionally (not
 * only while it has focus), restore it both synchronously and again on
 * the next animation frame, and focus it with `{ preventScroll: true }`
 * so the browser's own native focus-scroll never fights the restore.
 *
 * Same harness pattern as `test/v6-b1-ui-shell.test.js`'s own
 * `mountChat` (full module via `vm.runInContext`, DOM via
 * `test/_mini-dom.js`) — kept self-contained here per this car's own
 * exclusive file ownership rather than importing from that file.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');

function loadV6Shell() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  return sandbox;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/** A minimal fake `window` — just hash/hashchange, mirroring the existing shell test files' own helper. */
function makeFakeWindow(initialHash, opts) {
  let hash = initialHash || '';
  const listeners = {};
  return Object.assign({
    location: {
      get hash() { return hash; },
      set hash(v) {
        hash = v.startsWith('#') ? v : `#${v}`;
        (listeners.hashchange || []).slice().forEach((fn) => fn());
      }
    },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((f) => f !== fn);
    },
    dispatch(type) {
      const fns = listeners[type] || [];
      fns.slice().forEach((fn) => fn({ type }));
      return fns.length > 0;
    }
  }, opts || {});
}

function makeStorage(seed) {
  const data = Object.assign(Object.create(null), seed || {});
  return {
    data,
    getItem(key) { return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null; },
    setItem(key, value) { data[key] = String(value); },
    removeItem(key) { delete data[key]; }
  };
}

const ROW = { id: 1, name: 'Solo', engine: { id: 'claude' }, session: { active: true } };

/**
 * A shell wired to a live controller with one standalone live session
 * (`Solo`, #1) already on screen — just enough to get a real
 * `#v6ChatInput` into the DOM, mirroring the wiring
 * `test/v6-b1-ui-shell.test.js`'s own `mountChat` uses.
 * @param {object} [opts] - `raf` (a fake `requestAnimationFrame`), `map` overrides.
 */
function mountChat(opts) {
  const o = opts || {};
  const G = loadV6Shell();
  const { doc } = makeDocument([]);
  const root = doc.createElement('div');
  withIdParsingInnerHTML(root, doc);
  doc.body.appendChild(root);
  const win = makeFakeWindow(o.initialHash || '#/resources/1/conversation',
    o.raf ? { requestAnimationFrame: o.raf } : {});
  const map = Object.assign({
    '/api/projects': { projects: [ROW] },
    '/api/sessions/Solo/status': { active: true, sessionId: 500, idle: false },
    '/api/v6/projects/1/sessions/500/conversation/events': { events: [] },
    '/api/v6/projects/1/sessions/500/conversation/events?includeDeleted=1': { events: [] },
    '/api/v6/projects/1/sessions/500/attestations': { attestations: [] },
    '/api/sessions/Solo/peek?lines=2000&composer=1': { lines: [] },
    '/api/sessions/Solo/medusa/status': { enabled: false }
  }, o.map || {});
  const api = async (url) => {
    const v = map[url];
    return typeof v === 'function' ? v(url) : (v === undefined ? null : v);
  };
  api.lastError = null;
  const apiMutate = async () => ({ ok: true });
  const storage = makeStorage();
  let shell = null;
  const pending = [];
  const live = G.tcV6CreateLiveController({
    getShell: () => shell, api, apiMutate, storage,
    setInterval: () => 0, clearInterval: () => {}
  });
  shell = G.tcCreateV6Shell(doc, {
    root, window: win, storage,
    onRender: (route) => pending.push(live.handleRoute(route))
  });
  pending.push(live.handleRoute(shell.getRoute()));
  const settle = async () => { while (pending.length) await pending.shift(); };
  return { G, shell, root, doc, win, live, settle };
}

describe('composer scrollTop survives a background repoll re-render (#3451)', () => {
  it('restores a long draft\'s scrollTop synchronously after a repoll, while the composer still has focus', async () => {
    const m = await (async () => { const x = mountChat(); await x.settle(); return x; })();
    const before = m.doc.getElementById('v6ChatInput');
    before.scrollTop = 240;
    before.focus();
    m.shell.setTelemetry({ k: 1 }); // #3327: a forced re-render, same trigger the existing sidebar-scroll test uses
    const after = m.doc.getElementById('v6ChatInput');
    assert.notEqual(after, before, 'the re-render replaced the textarea element');
    assert.equal(after.scrollTop, 240, 'the draft\'s scroll position survived the repoll');
  });

  it('restores scrollTop even when the composer does NOT currently have focus', async () => {
    const m = await (async () => { const x = mountChat(); await x.settle(); return x; })();
    const before = m.doc.getElementById('v6ChatInput');
    before.scrollTop = 88;
    m.doc.activeElement = null; // nothing focused — the operator clicked elsewhere
    m.shell.setTelemetry({ k: 2 });
    const after = m.doc.getElementById('v6ChatInput');
    assert.notEqual(after, before);
    assert.equal(after.scrollTop, 88, 'an unfocused draft\'s scroll position still survives the repoll');
  });

  it('focuses the restored element with preventScroll, so the browser\'s own focus-scroll cannot fight the restore', async () => {
    const m = await (async () => { const x = mountChat(); await x.settle(); return x; })();
    const before = m.doc.getElementById('v6ChatInput');
    before.scrollTop = 50;
    before.focus();
    const seen = [];
    const realGet = m.doc.getElementById;
    m.doc.getElementById = (id) => {
      const el = realGet(id);
      // render() looks the fresh element up by id several times in one
      // pass (capture, scrollTop-apply, focus-restore) — wrap its
      // `focus` exactly once, keyed off a marker on the function itself,
      // so re-wrapping on a later lookup cannot nest spies and over-count.
      if (el && id === 'v6ChatInput' && el !== before && !el.focus.__tcSpied) {
        const realFocus = el.focus.bind(el);
        const spy = (opts2) => { seen.push(opts2); realFocus(opts2); };
        spy.__tcSpied = true;
        el.focus = spy;
      }
      return el;
    };
    m.shell.setTelemetry({ k: 3 });
    // `el.focus({...})` is called from inside the `vm` sandbox, so its
    // argument is a cross-realm object — same structure, not
    // reference-equal to a plain literal from this file (the pattern
    // `test/v6-b1-ui-shell.test.js`'s own `plain()` helper exists for).
    assert.deepEqual(plain(seen), [{ preventScroll: true }]);
  });

  it('reapplies scrollTop on the next animation frame too, undoing a browser layout reset that happens right after focus', async () => {
    // render() schedules more than one next-frame callback per pass
    // (e.g. the stream's own re-pin) — a real browser fires every
    // rAF callback on the next frame, so this collects and flushes all
    // of them rather than assuming the scrollTop one is the only/last one.
    const rafFns = [];
    const m = await (async () => {
      const x = mountChat({ raf: (fn) => { rafFns.push(fn); } });
      await x.settle();
      return x;
    })();
    const before = m.doc.getElementById('v6ChatInput');
    before.scrollTop = 310;
    before.focus();
    rafFns.length = 0; // only care about callbacks the NEXT render schedules
    m.shell.setTelemetry({ k: 4 });
    const after = m.doc.getElementById('v6ChatInput');
    assert.equal(after.scrollTop, 310, 'synchronous restore already applied it');
    assert.ok(rafFns.length > 0, 'a next-frame reapply was scheduled');
    after.scrollTop = 0; // simulate the browser's own layout work resetting it a tick later
    rafFns.slice().forEach((fn) => fn());
    assert.equal(after.scrollTop, 310, 'the deferred reapply undid the layout reset');
  });

  it('a draft with no captured scrollTop (a fresh chat, never scrolled) leaves the fresh textarea untouched', async () => {
    const m = await (async () => { const x = mountChat(); await x.settle(); return x; })();
    const before = m.doc.getElementById('v6ChatInput');
    before.scrollTop = 0;
    m.shell.setTelemetry({ k: 5 });
    const after = m.doc.getElementById('v6ChatInput');
    assert.equal(after.scrollTop, 0);
  });
});

describe('the rows a phone scrolls sideways keep their place across a redraw (#4023)', () => {
  const WINDOWS = { windows: {} };
  const ROWS = { v6WorkspaceModeBar: 608, v6ShellFooter: 911 };

  it('the workspace tabs and the footer strip (#4160)', async () => {
    const m = mountChat();
    await m.settle();
    m.shell.setUsage({ windows: WINDOWS, sessions: { sessions: [] } });
    const before = Object.keys(ROWS).map((id) => m.doc.getElementById(id));
    before.forEach((row) => { row.scrollLeft = ROWS[row.id]; });
    m.shell.setTelemetry({ k: 6 });
    const after = Object.keys(ROWS).map((id) => m.doc.getElementById(id));
    after.forEach((row, i) => assert.notEqual(row, before[i], 'the redraw made a new row'));
    assert.deepEqual(Object.fromEntries(after.map((row) => [row.id, row.scrollLeft])), ROWS);
  });

  it('#4160: the footer strip, when only the usage meter is redrawn or its breakdown opens', async () => {
    const m = mountChat();
    await m.settle();
    m.shell.setUsage({ windows: WINDOWS, sessions: { sessions: [] } });
    withIdParsingInnerHTML(m.doc.getElementById('v6EngineUsageSlot'), m.doc);
    m.shell.setUsage({ windows: WINDOWS, sessions: { sessions: [] } });
    const strip = m.doc.getElementById('v6ShellFooter');
    const before = m.doc.getElementById('v6EngineUsageMeter');
    strip.scrollLeft = 399;
    before.dispatch('click');
    const after = m.doc.getElementById('v6EngineUsageMeter');
    assert.notEqual(after, before, 'opening the breakdown made a new meter');
    assert.equal(m.doc.getElementById('v6ShellFooter'), strip);
    assert.equal(strip.scrollLeft, 399);
  });

  it('#4160: opening, closing and refreshing the breakdown focus the meter without sliding the strip', async () => {
    const m = mountChat();
    await m.settle();
    m.shell.setUsage({ windows: WINDOWS, sessions: { sessions: [] } });
    withIdParsingInnerHTML(m.doc.getElementById('v6EngineUsageSlot'), m.doc);
    const calls = [];
    let keydown = null;
    const make = m.doc.getElementById.bind(m.doc);
    m.doc.getElementById = (id) => {
      const el = make(id);
      if (el && id === 'v6EngineUsageMeter' && !el.focusSeen) {
        const focus = el.focus.bind(el);
        el.focusSeen = true;
        el.focus = (options) => { calls.push(options); focus(); };
      }
      if (el && id === 'v6EngineUsagePopover') {
        const listen = el.addEventListener.bind(el);
        el.addEventListener = (type, fn) => { if (type === 'keydown') keydown = fn; listen(type, fn); };
      }
      return el;
    };
    m.shell.setUsage({ windows: WINDOWS, sessions: { sessions: [] } });
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    const opened = calls.length;
    m.shell.setUsage({ windows: WINDOWS, sessions: { sessions: [] } });
    const refreshed = calls.length;
    keydown({ key: 'Escape' });
    assert.ok(opened >= 1 && refreshed > opened && calls.length > refreshed, 'each of the three focused the meter');
    calls.forEach((options) => assert.equal(options && options.preventScroll, true));
  });
});

describe('the open usage breakdown stays where it was scrolled (#4184)', () => {
  const USAGE = { windows: { windows: {} }, sessions: { sessions: [] } };

  /** A chat with the usage breakdown open. @returns {Promise<object>} {@link mountChat}'s result, with `popover()`. */
  async function withBreakdown() {
    const m = mountChat();
    await m.settle();
    m.shell.setUsage(USAGE);
    withIdParsingInnerHTML(m.doc.getElementById('v6EngineUsageSlot'), m.doc);
    m.shell.setUsage(USAGE);
    m.doc.getElementById('v6EngineUsageMeter').dispatch('click');
    return { ...m, popover: () => m.doc.getElementById('v6EngineUsagePopover') };
  }

  for (const [why, redraw] of [
    ['new usage readings', (m) => m.shell.setUsageProbe({ usage: {}, interval: '30m' })],
    ['a redraw of the whole page', (m) => m.shell.setTelemetry({ k: 9 })]
  ]) {
    it(`through ${why}`, async () => {
      const m = await withBreakdown();
      const before = m.popover();
      before.scrollTop = 747;
      redraw(m);
      assert.notEqual(m.popover(), before, 'the breakdown was drawn again');
      assert.equal(m.popover().scrollTop, 747);
    });
  }
});
