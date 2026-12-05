'use strict';

/*
 * Regression tests for #445 — plain-drag terminal copy to the CLIENT
 * clipboard + long-press selection on touch.
 *
 * Design: everything funnels into the ALREADY-VERIFIED #432 force-selection
 * pipeline (local xterm selection → ttyd copy-on-select ✂ → #431 mouseup
 * re-copy). A capture-phase rewriter re-dispatches plain button-0 drags with
 * the platform's force-selection modifier (xterm's shouldForceSelection:
 * altKey on Mac — gated by macOptionClickForcesSelection — shiftKey
 * everywhere else); on touch, a long-press converts the finger drag into the
 * same synthetic modified mouse events.
 *
 * api-helper.js binds its helpers to globalThis under Node (mirroring
 * test/terminal-tap-link.test.js), so the real tcWireTerminalDragCopy runs
 * here against fake frame/term/doc objects instead of source-text regexes.
 * Timing (GHOST_MOUSE_MS, LONG_PRESS_MS) is driven with node:test's mock
 * timers rather than real sleeps, so this stays a fast small-tier test.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');

require('../public/api-helper.js');
const { tcWireTerminalDragCopy, tcCellFromPoint, tcSelectionSpan } = globalThis;

const helper = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
const sessionJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
const uiJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

const CELL_W = 8;
const CELL_H = 16;

/** A fake synthetic-event target recording whatever gets dispatched on it. */
function makeTarget() {
  return { dispatched: [], dispatchEvent(evt) { this.dispatched.push(evt); } };
}

/**
 * A fake real mouse event good enough for the capture-phase rewriter.
 * @param {string} type
 * @param {object} [overrides]
 * @returns {object}
 */
function makeMouseEvent(type, overrides = {}) {
  return Object.assign({
    type,
    button: 0,
    altKey: false,
    shiftKey: false,
    buttons: type === 'mouseup' ? 0 : 1,
    preventDefaultCalls: 0,
    stopCalls: 0,
    preventDefault() { this.preventDefaultCalls++; },
    stopImmediatePropagation() { this.stopCalls++; },
    target: makeTarget()
  }, overrides);
}

/** A fake parent window the iframe's events are attributed to when no defaultView exists. */
function makeIframeWin() {
  const win = {
    opens: [],
    clipboardWrites: [],
    console: { debug() {} },
    isSecureContext: true,
    navigator: { clipboard: { writeText: async (text) => { win.clipboardWrites.push(text); } } },
    open(url, target, features) { win.opens.push({ url, target, features }); return {}; },
    MouseEvent: function MouseEvent(type, init) { return Object.assign({ type }, init); }
  };
  return win;
}

/**
 * A buffer-like object over an array of rows (mirrors test/terminal-tap-link.test.js).
 * @param {Array<{text: string}>} rows
 */
function makeBuffer(rows) {
  return { getLine(i) { const r = rows[i]; return r ? { isWrapped: false, translateToString: () => r.text } : undefined; } };
}

/**
 * A fake xterm Terminal exposing what the drag-copy wiring touches.
 * @param {{mode?: string, rows?: string[]}} [opts]
 */
function makeTerm({ mode = 'none', rows = ['plain line of text'] } = {}) {
  const term = {
    cols: 80,
    rows: rows.length,
    options: {},
    modes: { mouseTrackingMode: mode },
    buffer: Object.assign({}, { active: Object.assign(makeBuffer(rows.map((text) => ({ text }))), { viewportY: 0 }) }),
    selectCalls: [],
    select(col, row, length) { term.selectCalls.push({ col, row, length }); },
    getSelection: () => '',
    focus() {}
  };
  return term;
}

/**
 * A fake terminal-frame document: listener capture (with capture flag),
 * the elements the wiring creates, and the geometry long-press needs.
 * @param {object} iframeWin - What `doc.defaultView` answers with.
 */
function makeDoc(iframeWin) {
  const bodyChildren = [];
  const doc = {
    defaultView: iframeWin,
    listeners: {},
    bodyChildren,
    addEventListener(type, cb, opts) {
      (doc.listeners[type] = doc.listeners[type] || []).push({ cb, capture: !!(opts && opts.capture), passive: !!(opts && opts.passive) });
    },
    fire(type, e) {
      (doc.listeners[type] || []).forEach((reg) => reg.cb(e));
    },
    createElement() {
      const el = {
        style: {},
        textContent: '',
        attrs: {},
        listeners: {},
        setAttribute(name, value) { el.attrs[name] = value; },
        addEventListener(type, cb) { (el.listeners[type] = el.listeners[type] || []).push(cb); },
        fire(type, e) { (el.listeners[type] || []).forEach((cb) => cb(e)); }
      };
      return el;
    },
    createRange() { return { selectNodeContents() {}, }; },
    head: { appendChild() {} },
    body: { appendChild(el) { bodyChildren.push(el); } },
    documentElement: { clientWidth: 320 },
    querySelector(sel) {
      return sel === '.xterm-screen'
        ? { getBoundingClientRect: () => ({ left: 0, top: 0, width: 80 * CELL_W, height: 24 * CELL_H }) }
        : null;
    }
  };
  return doc;
}

/** Wire a fresh term/doc pair and return the pill element it created. */
function wire(opts) {
  const win = {};
  const iframeWin = makeIframeWin();
  const term = makeTerm(opts);
  const doc = makeDoc(iframeWin);
  assert.equal(tcWireTerminalDragCopy(win, term, doc), true);
  const pill = doc.bodyChildren[0];
  return { win, iframeWin, term, doc, pill };
}

describe('tcWireTerminalDragCopy (#445)', () => {
  it('is exported for the readiness pipeline to call', () => {
    assert.equal(typeof tcWireTerminalDragCopy, 'function');
  });

  it('refuses without a window, terminal, or document; wires exactly once per document', () => {
    const win = {};
    const term = makeTerm();
    const doc = makeDoc(makeIframeWin());
    assert.equal(tcWireTerminalDragCopy(null, term, doc), false);
    assert.equal(tcWireTerminalDragCopy(win, null, doc), false);
    assert.equal(tcWireTerminalDragCopy(win, term, null), false);
    assert.equal(tcWireTerminalDragCopy(win, term, doc), true);
    assert.equal(doc.tcDragCopyWired, true);
    const before = doc.listeners.mousedown.length;
    assert.equal(tcWireTerminalDragCopy(win, term, doc), true, 're-wiring the same doc is a no-op, not a failure');
    assert.equal(doc.listeners.mousedown.length, before, 'a second call must not double-register listeners');
  });

  it('forces altClickMovesCursor off so rewritten clicks cannot become arrow-key spam', () => {
    const { term } = wire({ mode: 'X10' });
    assert.equal(term.options.altClickMovesCursor, false);
  });

  it('intercepts mousedown/move/up at CAPTURE phase', () => {
    const { doc } = wire({ mode: 'X10' });
    for (const type of ['mousedown', 'mousemove', 'mouseup']) {
      assert.equal(doc.listeners[type].length, 1);
      assert.equal(doc.listeners[type][0].capture, true, `${type} must be registered capture:true`);
    }
  });

  it('rewrites a plain button-0 drag with BOTH force-selection modifiers while the app owns the mouse', () => {
    const { doc } = wire({ mode: 'X10' }); // any mode other than undefined/'none'
    const down = makeMouseEvent('mousedown');
    doc.fire('mousedown', down);
    assert.equal(down.preventDefaultCalls, 1);
    assert.equal(down.stopCalls, 1);
    assert.equal(down.target.dispatched.length, 1);
    const forced = down.target.dispatched[0];
    assert.equal(forced.type, 'mousedown');
    assert.equal(forced.altKey, true);
    assert.equal(forced.shiftKey, true);
    assert.equal(forced.button, 0);
    assert.equal(forced.buttons, 1);
    assert.equal(forced.tcSynthetic, true);

    const up = makeMouseEvent('mouseup', { buttons: 0 });
    doc.fire('mouseup', up);
    assert.equal(up.target.dispatched[0].buttons, 0, 'a forced mouseup carries buttons:0');
  });

  it('does not rewrite when the app is not tracking the mouse', () => {
    for (const mode of ['none', undefined]) {
      const { doc } = wire({ mode });
      const down = makeMouseEvent('mousedown');
      doc.fire('mousedown', down);
      assert.equal(down.target.dispatched.length, 0, `mode ${mode} must pass through untouched`);
      assert.equal(down.preventDefaultCalls, 0);
    }
  });

  it('does not rewrite a modifier-carrying or non-left-button mousedown', () => {
    const { doc } = wire({ mode: 'X10' });
    for (const overrides of [{ altKey: true }, { shiftKey: true }, { button: 1 }, { button: 2 }]) {
      const down = makeMouseEvent('mousedown', overrides);
      doc.fire('mousedown', down);
      assert.equal(down.target.dispatched.length, 0, JSON.stringify(overrides));
    }
  });

  it('skips an already-synthetic event — no rewrite loop', () => {
    const { doc } = wire({ mode: 'X10' });
    const synthetic = makeMouseEvent('mousedown', { tcSynthetic: true });
    doc.fire('mousedown', synthetic);
    assert.equal(synthetic.preventDefaultCalls, 0);
    assert.equal(synthetic.target.dispatched.length, 0);
  });

  it('disarms on a button-less hover move — no phantom selection after an off-iframe release', () => {
    const { doc } = wire({ mode: 'X10' });
    doc.fire('mousedown', makeMouseEvent('mousedown'));
    const strayMove = makeMouseEvent('mousemove', { buttons: 0 });
    doc.fire('mousemove', strayMove);
    assert.equal(strayMove.target.dispatched.length, 0, 'the disarming move itself is not rewritten');
    const nextMove = makeMouseEvent('mousemove');
    doc.fire('mousemove', nextMove);
    assert.equal(nextMove.target.dispatched.length, 0, 'drag stays disarmed until a fresh mousedown');
  });

  it('ghost-mouse suppression: a real mouse event shortly after touch activity is swallowed, not rewritten', (t) => {
    // Mock Date starts at epoch 0, which is falsy — seed a real-looking time
    // so `lastTouchTs && ...` exercises the truthy branch like production.
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const { doc } = wire({ mode: 'X10' });
    doc.fire('touchstart', { touches: [{ clientX: 0, clientY: 0 }] });
    const soon = makeMouseEvent('mousedown');
    doc.fire('mousedown', soon);
    assert.equal(soon.target.dispatched.length, 0, 'swallowed inside the ghost window');
    assert.equal(soon.preventDefaultCalls, 1, 'still prevented so the app does not see it either');

    t.mock.timers.tick(1001); // past GHOST_MOUSE_MS
    const later = makeMouseEvent('mousedown');
    doc.fire('mousedown', later);
    assert.equal(later.target.dispatched.length, 1, 'rewritten again once the ghost window has passed');
    t.mock.timers.reset();
  });

  it('a real mouse drag with no prior touch activity is never suppressed', () => {
    const { doc } = wire({ mode: 'X10' });
    const down = makeMouseEvent('mousedown');
    doc.fire('mousedown', down);
    assert.equal(down.target.dispatched.length, 1);
  });

  it('suppresses the iOS long-press callout by injecting a style rule via the style element it creates', () => {
    const iframeWin = makeIframeWin();
    const win = {};
    const term = makeTerm({ mode: 'X10' });
    const doc = makeDoc(iframeWin);
    doc.head.appendChild = (el) => { doc._styleEl = el; };
    tcWireTerminalDragCopy(win, term, doc);
    assert.match(doc._styleEl.textContent, /-webkit-touch-callout:\s*none/);
  });

  it('long-press enters select mode (no synthetic mouse on touch) and drives xterm.select via the pure math', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const { doc, term } = wire({ mode: 'X10', rows: ['x'.repeat(80), 'y'.repeat(80)] });
    const p = { clientX: 3 * CELL_W + 2, clientY: 0 * CELL_H + 2 };
    doc.fire('touchstart', { touches: [p], target: {} });
    assert.equal(doc.tcTouchSelectActive, undefined, 'not active until the long-press fires');
    t.mock.timers.tick(450);
    assert.equal(doc.tcTouchSelectActive, true);
    assert.equal(term.selectCalls.length, 1, 'a one-cell selection is the entry visual cue');
    const expectedCell = tcCellFromPoint(p, { left: 0, top: 0, width: 80 * CELL_W, height: 24 * CELL_H }, 80, 24, 0);
    const expectedSpan = tcSelectionSpan(expectedCell, expectedCell, 80);
    assert.deepEqual(term.selectCalls[0], expectedSpan);

    const p2 = { clientX: 10 * CELL_W + 2, clientY: 0 * CELL_H + 2 };
    doc.fire('touchmove', { touches: [p2], preventDefault() {} });
    assert.equal(term.selectCalls.length, 2);
    const cell2 = tcCellFromPoint(p2, { left: 0, top: 0, width: 80 * CELL_W, height: 24 * CELL_H }, 80, 24, 0);
    assert.deepEqual(term.selectCalls[1], tcSelectionSpan(expectedCell, cell2, 80));
    t.mock.timers.reset();
  });

  it('movement beyond the slop cancels the pending long-press (scroll intent wins)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { doc, term } = wire({ mode: 'X10' });
    const p = { clientX: 3 * CELL_W, clientY: 0 };
    doc.fire('touchstart', { touches: [p], target: {} });
    doc.fire('touchmove', { touches: [{ clientX: p.clientX, clientY: p.clientY + 40 }], preventDefault() {} });
    t.mock.timers.tick(450);
    assert.equal(doc.tcTouchSelectActive, undefined, 'the long-press was cancelled before it could fire');
    assert.equal(term.selectCalls.length, 0);
    t.mock.timers.reset();
  });

  it('touchend stages the selected text and shows the Copy pill — no direct clipboard write', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { doc, term, pill } = wire({ mode: 'X10' });
    term.getSelection = () => 'copied text';
    const p = { clientX: 3 * CELL_W, clientY: 0 };
    doc.fire('touchstart', { touches: [p], target: {} });
    t.mock.timers.tick(450);
    assert.equal(pill.style.display, 'none', 'hidden (touchstart hides any pending pill) until touchend');
    doc.fire('touchend', { changedTouches: [p] });
    assert.equal(doc.tcTouchSelectActive, false);
    assert.equal(pill.style.display, 'block');
    t.mock.timers.reset();
  });

  it('the Copy pill copies the pending text on a real click, then hides', async () => {
    const { iframeWin, term, pill } = wire({ mode: 'X10' });
    term.getSelection = () => 'fallback selection';
    pill.fire('click', {});
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(iframeWin.clipboardWrites, ['fallback selection']);
    assert.equal(pill.style.display, 'none');
  });

  it('the pill carries a 44px-minimum touch target in its style attribute', () => {
    const { pill } = wire({ mode: 'X10' });
    assert.match(pill.attrs.style, /min-height:\s*44px/);
  });

  it('the pure cell/selection math is exported for the drag-copy wiring to delegate to', () => {
    assert.equal(typeof tcCellFromPoint, 'function');
    assert.equal(typeof tcSelectionSpan, 'function');
  });
});

describe('tcWireTerminalDragCopy call sites (all surfaces)', () => {
  it('the shared frame pipeline wires drag-copy from the terminal readiness retry', () => {
    const pipeline = helper.slice(helper.indexOf('function tcWireTerminalFrame'));
    assert.match(pipeline, /tcWireTerminalDragCopy\(win, term, doc\);/);
  });

  it('both pages delegate their terminal frames to the shared pipeline', () => {
    assert.match(sessionJs, /window\.tcWireTerminalFrame\(window, frame,/);
    assert.match(uiJs, /window\.tcWireTerminalFrame\(window, frame,/);
  });

  it('the pipeline still arms the Mac force-selection option the synthetic altKey relies on', () => {
    const pipeline = helper.slice(helper.indexOf('function tcWireTerminalFrame'));
    assert.match(pipeline, /tcEnableLocalSelectionOverride\(term, doc\);/);
    assert.match(helper, /macOptionClickForcesSelection = true/);
  });
});

describe('attachMasterDrawerFrame / attachMasterFrame — real execution proof, alongside the structural absence check above', () => {
  it('session.js: attachMasterDrawerFrame really invokes the shared tcWireTerminalFrame pipeline', () => {
    const calls = [];
    const stubWindow = { tcWireTerminalFrame: (...args) => calls.push(args) };
    const stubDocument = { getElementById: () => ({ dataset: {} }) };
    const stubSessionState = { config: { theme: 'dark' } };
    const loader = new Function('document', 'window', 'sessionState',
      liftDeclaration(sessionJs, 'function attachMasterDrawerFrame(') + '\nreturn attachMasterDrawerFrame;');
    const attachMasterDrawerFrame = loader(stubDocument, stubWindow, stubSessionState);
    assert.doesNotThrow(() => attachMasterDrawerFrame());
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], stubWindow);
    assert.equal(typeof calls[0][2], 'function');
  });

  it('ui.js: attachMasterFrame really invokes the shared tcWireTerminalFrame pipeline', () => {
    const calls = [];
    const stubWindow = { tcWireTerminalFrame: (...args) => calls.push(args) };
    const stubDocument = { getElementById: () => ({ dataset: {} }) };
    const stubState = { config: { theme: 'dark' } };
    const loader = new Function('document', 'window', 'state',
      liftDeclaration(uiJs, 'function attachMasterFrame(') + '\nreturn attachMasterFrame;');
    const attachMasterFrame = loader(stubDocument, stubWindow, stubState);
    assert.doesNotThrow(() => attachMasterFrame());
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], stubWindow);
    assert.equal(typeof calls[0][2], 'function');
  });
});
