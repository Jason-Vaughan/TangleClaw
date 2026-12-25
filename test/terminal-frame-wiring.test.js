'use strict';

/*
 * Behavioral tests for the shared terminal-frame helpers (UI-4C7R):
 * TC_XTERM_THEMES / tcApplyTerminalTheme / tcEnableLocalSelectionOverride /
 * tcWireTerminalFrame in public/api-helper.js.
 *
 * api-helper.js is a plain browser script, but its IIFE binds to globalThis
 * when `window` is absent — so require()ing it in Node exposes the real
 * helpers for direct exercise with fake frame/term/doc objects. This covers
 * the behavior the structural greps can't prove: theme fallback, the
 * readiness retry, and the copy-on-mouseup gesture path.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

require('../public/api-helper.js');

const {
  TC_XTERM_THEMES,
  tcApplyTerminalTheme,
  tcEnableLocalSelectionOverride,
  tcWireTerminalFrame
} = globalThis;

/**
 * Build a minimal fake xterm Terminal instance.
 * @param {string} [selection] - What getSelection() should return
 * @returns {object} fake term with an options bag
 */
function makeTerm(selection) {
  return {
    options: {},
    getSelection: () => selection || ''
  };
}

/**
 * Build a minimal fake iframe document good enough for the wire-time paths
 * of the shared helpers (style injection + listener registration).
 * @returns {object} fake Document with listener capture + execCommand recorder
 */
function makeDoc() {
  const doc = {
    listeners: {},
    execCommands: [],
    addEventListener(type, cb) {
      (doc.listeners[type] = doc.listeners[type] || []).push(cb);
    },
    createElement: () => ({
      style: {},
      textContent: '',
      setAttribute() {},
      addEventListener() {}
    }),
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    querySelector: () => null,
    execCommand(cmd) { doc.execCommands.push(cmd); return true; },
    defaultView: null
  };
  return doc;
}

/**
 * Build a minimal fake parent window (no touch support, capturable timers).
 * @returns {object} fake Window with a timeouts recorder
 */
function makeWin() {
  const win = {
    timeouts: [],
    setTimeout(cb, ms) { win.timeouts.push({ cb, ms }); return win.timeouts.length; }
  };
  return win;
}

/**
 * Build a minimal fake iframe element wrapping a term/doc pair.
 * @param {object|null} term - The fake term contentWindow should expose
 * @param {object} doc - The fake contentDocument
 * @returns {object} fake HTMLIFrameElement with listener capture
 */
function makeFrame(term, doc) {
  const frame = {
    listeners: {},
    dataset: {},
    addEventListener(type, cb) {
      (frame.listeners[type] = frame.listeners[type] || []).push(cb);
    },
    contentWindow: { term },
    contentDocument: doc
  };
  return frame;
}

/**
 * A fake terminal-frame window modelling what was measured in Chrome 159:
 * the frame's own realm (`Event`/`BeforeUnloadEvent` with their prototypes,
 * so a guard can reach what a listener calls), and a Window target running
 * its `beforeunload` listeners in REGISTRATION order, capture or not.
 * `dispatchBeforeUnload()` reports whether the browser would arm its
 * leave-site dialog: the event was canceled, or `returnValue` was set.
 * ttyd's listener is modelled on ttyd 1.7.7's bundle.
 * @returns {object} fake Window
 */
function makeLeaveAlertWindow() {
  class Event {
    constructor(type) { this.type = type; this.defaultPrevented = false; }
    preventDefault() { this.defaultPrevented = true; }
  }
  class BeforeUnloadEvent extends Event {}
  Object.defineProperty(BeforeUnloadEvent.prototype, 'returnValue', {
    configurable: true, enumerable: true,
    get() { return this._rv || ''; },
    set(v) { this._rv = String(v); }
  });
  const listeners = [];
  const w = {
    Event,
    BeforeUnloadEvent,
    term: null,
    onbeforeunload: null,
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    /** ttyd's own registration: preventDefault unconditionally, then returnValue. */
    armTtyd() {
      w.addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'Close terminal?'; return 'Close terminal?'; });
    },
    dispatchBeforeUnload() {
      const evt = new BeforeUnloadEvent('beforeunload');
      for (const l of listeners) if (l.type === 'beforeunload') l.fn(evt);
      if (typeof w.onbeforeunload === 'function') {
        const r = w.onbeforeunload(evt);
        if (typeof r === 'string') evt.returnValue = r;
      }
      return evt.defaultPrevented || Boolean(evt.returnValue);
    },
    listenerCount: (type) => listeners.filter((l) => l.type === type).length
  };
  return w;
}

describe('tcSuppressFrameLeaveAlert (#3729)', () => {
  const { tcSuppressFrameLeaveAlert } = globalThis;

  it('the fake reproduces the bug: ttyd\'s addEventListener warning survives nulling onbeforeunload', () => {
    const w = makeLeaveAlertWindow();
    w.armTtyd();
    w.onbeforeunload = null; // the #3712 fix, alone
    assert.equal(w.dispatchBeforeUnload(), true, 'the leave dialog still arms');
  });

  it('disarms a warning ttyd registered BEFORE the guard — the order no listener of ours can outrun', () => {
    const w = makeLeaveAlertWindow();
    w.armTtyd();
    assert.equal(tcSuppressFrameLeaveAlert(w), true);
    assert.equal(w.dispatchBeforeUnload(), false, 'no leave dialog');
  });

  it('refuses a warning ttyd re-registers AFTER the guard (every websocket reconnect), and passes other events through', () => {
    const w = makeLeaveAlertWindow();
    tcSuppressFrameLeaveAlert(w);
    w.armTtyd();
    w.armTtyd();
    assert.equal(w.listenerCount('beforeunload'), 0, 'never registered at all');
    assert.equal(w.dispatchBeforeUnload(), false);
    w.addEventListener('resize', () => {});
    assert.equal(w.listenerCount('resize'), 1, 'every other event registers normally');
  });

  it('every other event still cancels: only beforeunload loses preventDefault', () => {
    const w = makeLeaveAlertWindow();
    tcSuppressFrameLeaveAlert(w);
    const key = new w.Event('keydown');
    key.preventDefault();
    assert.equal(key.defaultPrevented, true, 'ttyd\'s keyboard handling depends on this');
  });

  it('pins onbeforeunload to null, and installs once per window', () => {
    const w = makeLeaveAlertWindow();
    assert.equal(tcSuppressFrameLeaveAlert(w), true);
    w.onbeforeunload = () => 'Unsaved changes';
    assert.equal(w.onbeforeunload, null);
    assert.equal(tcSuppressFrameLeaveAlert(w), false, 'already guarded');
    assert.equal(w.dispatchBeforeUnload(), false);
  });

  it('is a no-op, never a throw, for a missing or cross-origin window', () => {
    assert.equal(tcSuppressFrameLeaveAlert(null), false);
    const crossOrigin = {};
    Object.defineProperty(crossOrigin, 'onbeforeunload', { set() { throw new Error('SecurityError: cross-origin'); } });
    assert.doesNotThrow(() => tcSuppressFrameLeaveAlert(crossOrigin));
    assert.equal(tcSuppressFrameLeaveAlert(crossOrigin), false);
  });

  it('tcWireTerminalFrame guards the frame on its first load, before xterm is even ready', () => {
    const w = makeLeaveAlertWindow();
    w.armTtyd();
    const frame = makeFrame(null, makeDoc());
    frame.contentWindow = w;
    tcWireTerminalFrame(makeWin(), frame, () => 'dark');
    frame.listeners.load[0]();
    assert.equal(w.dispatchBeforeUnload(), false);
  });
});

describe('TC_XTERM_THEMES (shared palette)', () => {
  it('exposes all three operator themes with full color specs', () => {
    for (const key of ['dark', 'light', 'high-contrast']) {
      assert.ok(TC_XTERM_THEMES[key], `palette has ${key}`);
      assert.ok(TC_XTERM_THEMES[key].background, `${key} has background`);
      assert.ok(TC_XTERM_THEMES[key].foreground, `${key} has foreground`);
      assert.ok(TC_XTERM_THEMES[key].selectionBackground, `${key} has selectionBackground`);
    }
  });
});

describe('tcApplyTerminalTheme', () => {
  it('applies the named palette to term.options.theme', () => {
    const term = makeTerm();
    assert.equal(tcApplyTerminalTheme(term, 'light'), true);
    assert.equal(term.options.theme, TC_XTERM_THEMES.light);
  });

  it('falls back to dark for unknown theme names', () => {
    const term = makeTerm();
    tcApplyTerminalTheme(term, 'solarized-nope');
    assert.equal(term.options.theme, TC_XTERM_THEMES.dark);
  });

  it('is null-safe: missing or not-ready term is a no-op', () => {
    assert.equal(tcApplyTerminalTheme(null, 'dark'), false);
    assert.equal(tcApplyTerminalTheme({}, 'dark'), false);
  });
});

describe('tcEnableLocalSelectionOverride (#431)', () => {
  it('flips macOptionClickForcesSelection and registers the mouseup re-copy once', () => {
    const term = makeTerm('selected text');
    const doc = makeDoc();
    tcEnableLocalSelectionOverride(term, doc);
    tcEnableLocalSelectionOverride(term, doc);
    assert.equal(term.options.macOptionClickForcesSelection, true);
    assert.equal(doc.listeners.mouseup.length, 1, 'listener registered exactly once');
  });

  it('mouseup copies when xterm holds a selection, no-ops when it does not', () => {
    const doc = makeDoc();
    tcEnableLocalSelectionOverride(makeTerm('grabbed'), doc);
    doc.listeners.mouseup[0]();
    assert.deepEqual(doc.execCommands, ['copy']);

    const doc2 = makeDoc();
    tcEnableLocalSelectionOverride(makeTerm(''), doc2);
    doc2.listeners.mouseup[0]();
    assert.deepEqual(doc2.execCommands, [], 'plain TUI-consumed drags must not copy');
  });
});

describe('tcWireTerminalFrame (shared readiness pipeline)', () => {
  let win;

  beforeEach(() => {
    win = makeWin();
  });

  it('returns false without a window or frame', () => {
    assert.equal(tcWireTerminalFrame(null, makeFrame(makeTerm(), makeDoc()), () => 'dark'), false);
    assert.equal(tcWireTerminalFrame(win, null, () => 'dark'), false);
  });

  it('wires theme + selection override + drag-copy once the term is ready at load', () => {
    const term = makeTerm();
    const doc = makeDoc();
    const frame = makeFrame(term, doc);
    assert.equal(tcWireTerminalFrame(win, frame, () => 'light'), true);
    frame.listeners.load[0]();

    assert.equal(term.options.theme, TC_XTERM_THEMES.light, 'getTheme() result applied');
    assert.equal(term.options.macOptionClickForcesSelection, true, '#431 override applied');
    assert.equal(doc.tcCopyOnMouseUp, true, 'mouseup re-copy registered');
    assert.equal(doc.tcDragCopyWired, true, '#445 drag-copy wired');
    assert.equal(term.options.altClickMovesCursor, false, 'rewritten clicks cannot become arrow spam');
    assert.equal(win.timeouts.length, 0, 'no retry needed when term is ready');
  });

  it('tells the page after every load, once the terminal is there (#3858)', () => {
    const frame = makeFrame(null, makeDoc());
    let ready = 0;
    tcWireTerminalFrame(win, frame, () => 'dark', () => { ready++; });
    frame.listeners.load[0]();
    assert.equal(ready, 0, 'no terminal yet');
    frame.contentWindow.term = makeTerm();
    win.timeouts.shift().cb();
    assert.equal(ready, 1);
    frame.listeners.load[0]();
    assert.equal(ready, 2, 'a reattach loads a fresh terminal');
  });

  it('wires the #2458 Windows Ctrl+V/dictation fix on a Windows client, once the term is ready', () => {
    win.navigator = { platform: 'Win32', userAgent: 'Windows NT 10.0' };
    const term = makeTerm();
    const doc = makeDoc();
    const frame = makeFrame(term, doc);
    tcWireTerminalFrame(win, frame, () => 'dark');
    frame.listeners.load[0]();
    assert.equal(doc._tcWindowsPasteWired, true,
      'every terminal surface (session terminal, Master panel, Master drawer) goes through this one pipeline');
  });

  it('does not wire the Windows paste fix for a non-Windows client', () => {
    win.navigator = { platform: 'MacIntel', userAgent: 'Macintosh' };
    const term = makeTerm();
    const doc = makeDoc();
    const frame = makeFrame(term, doc);
    tcWireTerminalFrame(win, frame, () => 'dark');
    frame.listeners.load[0]();
    assert.equal(doc._tcWindowsPasteWired, undefined, 'Mac/Linux already have working Ctrl+V/Cmd+V');
  });

  it('clears ttyd\'s own onbeforeunload once the term is ready at load (#3712)', () => {
    const term = makeTerm();
    const doc = makeDoc();
    const frame = makeFrame(term, doc);
    frame.contentWindow.onbeforeunload = () => 'Unsaved changes'; // ttyd's own handler
    tcWireTerminalFrame(win, frame, () => 'dark');
    frame.listeners.load[0]();
    assert.equal(frame.contentWindow.onbeforeunload, null);
  });

  it('clears onbeforeunload on every retry tick, not only once the term is ready (#3712)', () => {
    const doc = makeDoc();
    const frame = makeFrame(null, doc); // xterm not initialized yet
    frame.contentWindow.onbeforeunload = () => 'Unsaved changes'; // set before ttyd's xterm init finishes
    tcWireTerminalFrame(win, frame, () => 'dark');
    frame.listeners.load[0]();
    assert.equal(frame.contentWindow.onbeforeunload, null, 'cleared on the very first tick, before term exists');

    // ttyd re-asserts it on the SAME tick its own init finishes.
    frame.contentWindow.onbeforeunload = () => 'Unsaved changes';
    frame.contentWindow.term = makeTerm();
    win.timeouts[0].cb();
    assert.equal(frame.contentWindow.onbeforeunload, null, 'cleared again once term is confirmed ready');
  });

  it('re-applies the WHOLE stack on every later load of the same frame, with one listener however often it is re-wired (#3729)', () => {
    const frame = makeFrame(makeTerm(), makeDoc());
    tcWireTerminalFrame(win, frame, () => 'dark');
    tcWireTerminalFrame(win, frame, () => 'light'); // a surface re-wiring before a reattach
    assert.equal(frame.listeners.load.length, 1, 'one listener per frame');
    frame.listeners.load[0]();
    // A reattach re-navigates the frame: a fresh window, document and xterm.
    const fresh = makeLeaveAlertWindow();
    fresh.armTtyd();
    const freshTerm = makeTerm();
    const freshDoc = makeDoc();
    fresh.term = freshTerm;
    frame.contentWindow = fresh;
    frame.contentDocument = freshDoc;
    frame.listeners.load[0]();
    assert.equal(freshTerm.options.theme, TC_XTERM_THEMES.light, 'theme re-applied, from the most recent wiring');
    assert.equal(freshTerm.options.macOptionClickForcesSelection, true, 'selection override re-applied');
    assert.equal(freshDoc.tcDragCopyWired, true, 'drag-copy re-wired on the new document');
    assert.equal(fresh.dispatchBeforeUnload(), false, 'leave-alert guard re-applied to the new window');
  });

  it('retries on the parent window timer until ttyd initializes the term', () => {
    const doc = makeDoc();
    const frame = makeFrame(null, doc); // xterm not initialized yet
    tcWireTerminalFrame(win, frame, () => 'dark');
    frame.listeners.load[0]();
    assert.equal(win.timeouts.length, 1, 'a retry is scheduled');
    assert.equal(win.timeouts[0].ms, 250, 'retry cadence matches ttyd init latency');

    // ttyd finishes initializing between retries.
    const term = makeTerm();
    frame.contentWindow.term = term;
    win.timeouts[0].cb();
    assert.equal(term.options.theme, TC_XTERM_THEMES.dark, 'wired on a later attempt');
    assert.equal(win.timeouts.length, 1, 'no further retries after success');
  });

  it('survives cross-origin frames (webui sessions): access throws, never escapes', () => {
    const frame = {
      listeners: {},
      addEventListener(type, cb) {
        (frame.listeners[type] = frame.listeners[type] || []).push(cb);
      },
      get contentWindow() { throw new Error('SecurityError: cross-origin'); },
      get contentDocument() { throw new Error('SecurityError: cross-origin'); }
    };
    tcWireTerminalFrame(win, frame, () => 'dark');
    assert.doesNotThrow(() => frame.listeners.load[0]());
    assert.equal(win.timeouts.length, 1, 'falls into the retry path instead of throwing');
  });

  it('gives up after the retry budget instead of spinning forever', () => {
    const frame = makeFrame(null, makeDoc());
    tcWireTerminalFrame(win, frame, () => 'dark');
    frame.listeners.load[0]();
    // Drain every scheduled retry; the term never appears.
    let guard = 0;
    while (win.timeouts.length > 0 && guard < 100) {
      win.timeouts.shift().cb();
      guard += 1;
    }
    assert.ok(guard < 25, `retry budget is bounded (drained ${guard} retries)`);
  });
});
