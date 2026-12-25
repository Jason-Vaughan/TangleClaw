'use strict';

/*
 * Regression tests for #443 — terminal touch-scroll was dead on iOS on BOTH
 * surfaces (session page + Master pane). Two defects in the old per-page
 * shims, verified on-device 2026-07-02:
 *
 *   1. Wrong target: listeners attached to `.xterm-viewport`, but xterm's
 *      screen layer (`.xterm-screen`, later in DOM order, positioned) paints
 *      above it — touches never reached the listeners.
 *   2. Passive listeners: `{ passive: true }` means even a firing listener
 *      cannot stop iOS's native pan from claiming the gesture, so the OUTER
 *      page scrolled instead of the terminal.
 *
 * The fix is one shared helper (`tcWireTerminalTouchScroll` in the
 * both-pages base `public/api-helper.js`, home of the #430 copy helper):
 * listen on `.xterm-screen`, non-passive touchmove + preventDefault,
 * `touch-action: none` injection, drag → synthetic WheelEvents in line
 * batches (the desktop wheel pipeline through tmux copy-mode).
 *
 * api-helper.js binds its helpers to globalThis under Node (mirroring
 * test/terminal-tap-link.test.js), so the real tcWireTerminalTouchScroll
 * runs here against fake win/term/doc objects instead of source-text regexes.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');

require('../public/api-helper.js');
const { tcWireTerminalTouchScroll, tcWireTerminalWheelPan } = globalThis;

const helper = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
const sessionJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
const uiJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

/**
 * A fake terminal-iframe document exposing the one element the shim queries
 * plus listener capture (with the passive flag, since root cause 2 was a
 * passive listener that could not stop native pan).
 * @param {object|null} [screenTarget] - What `.xterm-screen` answers with,
 *   or null to fall through to `.xterm`/body (root-cause-1 regression guard).
 */
function makeDoc(screenTarget) {
  const dispatched = [];
  const bodyListeners = {};
  const body = {
    listeners: bodyListeners,
    dispatched,
    addEventListener(type, cb, opts) { (bodyListeners[type] = bodyListeners[type] || []).push({ cb, opts }); },
    dispatchEvent(evt) { dispatched.push(evt); }
  };
  const doc = {
    body,
    head: { appendChild() {} },
    createElement: () => ({ style: {}, textContent: '' }),
    defaultView: { WheelEvent: function WheelEvent(type, init) { return Object.assign({ type }, init); } },
    querySelector(sel) {
      if (sel === '.xterm-screen') return screenTarget === undefined ? makeTarget() : screenTarget;
      if (sel === '.xterm') return null;
      return null;
    }
  };
  return doc;
}

/** A fake `.xterm-screen` element: listener capture + a dispatch recorder. */
function makeTarget() {
  const listeners = {};
  const dispatched = [];
  return {
    listeners,
    dispatched,
    addEventListener(type, cb, opts) { (listeners[type] = listeners[type] || []).push({ cb, opts }); },
    fire(type, e) { (listeners[type] || []).forEach((reg) => reg.cb(e)); },
    dispatchEvent(evt) { dispatched.push(evt); }
  };
}

const TOUCH_WIN = { ontouchstart: null };

describe('tcWireTerminalTouchScroll (#443)', () => {
  it('is exported for the readiness pipeline to call', () => {
    assert.equal(typeof tcWireTerminalTouchScroll, 'function');
  });

  it('is feature-gated to touch devices and refuses without a window/term/doc', () => {
    const term = {};
    const doc = makeDoc();
    assert.equal(tcWireTerminalTouchScroll({}, term, doc), false, 'no ontouchstart on win = desktop, skip');
    assert.equal(tcWireTerminalTouchScroll(null, term, doc), false);
    assert.equal(tcWireTerminalTouchScroll(TOUCH_WIN, null, doc), false);
    assert.equal(tcWireTerminalTouchScroll(TOUCH_WIN, term, null), false);
  });

  it('targets .xterm-screen, NOT .xterm-viewport (#443 root cause 1) — touches never land on the viewport', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    assert.equal(tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc), true);
    assert.ok(target.listeners.touchstart, 'touchstart must be wired on .xterm-screen');
    assert.ok(target.listeners.touchmove, 'touchmove must be wired on .xterm-screen');
  });

  it('falls through to .xterm, then doc.body, when .xterm-screen is absent', () => {
    const doc = makeDoc(null); // .xterm-screen -> null; .xterm -> null (stub); falls to body
    assert.equal(tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc), true);
    assert.ok(doc.body.listeners.touchstart, 'must fall through to doc.body as the last resort');
  });

  it('refuses (no wiring, no throw) when there is truly no target at all', () => {
    const doc = makeDoc(null);
    doc.body = null;
    assert.equal(tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc), false);
  });

  it('is idempotent per iframe document', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    assert.equal(tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc), true);
    const before = target.listeners.touchmove.length;
    assert.equal(tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc), true, 're-wiring the same doc is a no-op');
    assert.equal(target.listeners.touchmove.length, before);
  });

  it('injects touch-action: none so iOS never contests the gesture', () => {
    const doc = makeDoc(makeTarget());
    let styleEl;
    doc.head.appendChild = (el) => { styleEl = el; };
    tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
    assert.match(styleEl.textContent, /touch-action:\s*none/);
  });

  it('touchstart (passive) samples the start Y and resets the scroll accumulator', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
    assert.equal(target.listeners.touchstart[0].opts.passive, true, 'touchstart stays passive');
    assert.doesNotThrow(() => target.fire('touchstart', { touches: [{ clientY: 100 }] }));
    assert.doesNotThrow(() => target.fire('touchstart', { touches: [] }), 'a non-single touch is ignored, not a throw');
  });

  it('touchmove is NON-passive, calls preventDefault, and yields while select mode (#445) owns the finger', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
    assert.equal(target.listeners.touchmove[0].opts.passive, false, 'must be non-passive to stop native pan');

    target.fire('touchstart', { touches: [{ clientY: 100 }] });
    let prevented = 0;
    doc.tcTouchSelectActive = true;
    target.fire('touchmove', { touches: [{ clientY: 50 }], preventDefault() { prevented++; } });
    assert.equal(prevented, 0, 'select mode owns the finger — the scroll shim must not act');
    assert.equal(target.dispatched.length, 0);

    doc.tcTouchSelectActive = false;
    target.fire('touchmove', { touches: [{ clientY: 10 }], preventDefault() { prevented++; } });
    assert.equal(prevented, 1, 'once not in select mode, preventDefault runs to stop the native pan');
  });

  it('a multi-touch move is ignored before preventDefault runs (pinch-zoom unaffected)', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
    target.fire('touchstart', { touches: [{ clientY: 100 }] });
    let prevented = 0;
    target.fire('touchmove', { touches: [{ clientY: 50 }, { clientY: 60 }], preventDefault() { prevented++; } });
    assert.equal(prevented, 0, 'pinch/zoom (2+ touches) must pass through untouched');
    assert.equal(target.dispatched.length, 0);
  });

  describe('a terminal wider than its frame pans sideways (#3858)', () => {
    /** A wired terminal page `scrollWidth` wide in a 375px frame, and a finger on it. */
    function wide(scrollWidth) {
      const target = makeTarget();
      const doc = makeDoc(target);
      Object.assign(doc.body, { scrollWidth, clientWidth: 375, scrollLeft: 100 });
      tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
      let prevented = 0;
      const drag = (points) => points.forEach(([clientX, clientY], i) => target.fire(i ? 'touchmove' : 'touchstart',
        { touches: [{ clientX, clientY }], preventDefault() { prevented++; } }));
      return { drag, body: doc.body, wheels: target.dispatched, prevented: () => prevented };
    }

    it('a sideways drag moves the text with the finger and sends no wheel, however much it strays', () => {
      const t = wide(1425);
      t.drag([[300, 200], [280, 203], [200, 240], [150, 280]]);
      assert.equal(t.body.scrollLeft, 250, '150px of finger, 150px of text');
      assert.deepEqual(t.wheels, [], 'a wheel event would put tmux into its history');
      assert.equal(t.prevented(), 3, 'the page behind does not move either');
    });

    it('an up-and-down drag scrolls and does not pan, and the first pixels are not lost', () => {
      const t = wide(1425);
      t.drag([[200, 300], [203, 295], [215, 264]]);
      assert.equal(t.body.scrollLeft, 100);
      assert.deepEqual(t.wheels.map((w) => w.deltaY), [36], '36px of finger, two lines');
    });

    it('the next drag decides anew', () => {
      const t = wide(1425);
      t.drag([[300, 200], [200, 200]]);
      t.drag([[200, 300], [200, 264]]);
      assert.equal(t.body.scrollLeft, 200);
      assert.equal(t.wheels.length, 1);
    });

    it('a terminal that fits its frame never pans', () => {
      const t = wide(375);
      t.drag([[300, 200], [200, 182]]);
      assert.equal(t.body.scrollLeft, 100);
      assert.equal(t.wheels.length, 1, 'the drag is an ordinary scroll');
    });
  });

  it('scrolls by dispatching synthetic WheelEvents in whole-line batches (the desktop wheel pipeline)', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
    target.fire('touchstart', { touches: [{ clientY: 200 }] });
    // LINE_HEIGHT is 18px — an 18px upward drag (finger moves up = content
    // scrolls down) must emit exactly one whole-line wheel event.
    target.fire('touchmove', { touches: [{ clientX: 5, clientY: 182 }], preventDefault() {} });
    assert.equal(target.dispatched.length, 1);
    const wheel = target.dispatched[0];
    assert.equal(wheel.type, 'wheel');
    assert.equal(wheel.deltaY, 18);
    assert.equal(wheel.deltaMode, 0);
    assert.equal(wheel.bubbles, true);
    assert.equal(wheel.cancelable, true);
    assert.equal(wheel.clientX, 5);
  });

  it('a sub-line drag carries its remainder forward instead of emitting a phantom wheel event', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
    target.fire('touchstart', { touches: [{ clientY: 200 }] });
    target.fire('touchmove', { touches: [{ clientY: 195 }], preventDefault() {} }); // 5px < 18px line
    assert.equal(target.dispatched.length, 0, 'sub-line movement alone must not scroll');
    target.fire('touchmove', { touches: [{ clientY: 177 }], preventDefault() {} }); // +18px more = one full line total
    assert.equal(target.dispatched.length, 1, 'the carried remainder completes the line on the next move');
  });

  it('dispatches the wheel on the real event target when available, falling back to the wired target', () => {
    const target = makeTarget();
    const doc = makeDoc(target);
    tcWireTerminalTouchScroll(TOUCH_WIN, {}, doc);
    const evtTarget = { dispatched: [], dispatchEvent(evt) { this.dispatched.push(evt); } };
    target.fire('touchstart', { touches: [{ clientY: 200 }] });
    target.fire('touchmove', { touches: [{ clientY: 182 }], target: evtTarget, preventDefault() {} });
    assert.equal(evtTarget.dispatched.length, 1, 'wheel dispatched at e.target, not the wired element');
    assert.equal(target.dispatched.length, 0);
  });
});

describe('tcWireTerminalWheelPan: a terminal wider than its frame moves sideways (#4119)', () => {
  /**
   * @param {{room?: number}} [opts] - How far the page can move sideways.
   * @returns {{turn: Function, body: object, regs: object[], doc: object}} `turn(e)`
   *   sends one wheel event and says whether xterm still gets it.
   */
  function wide({ room = 1000 } = {}) {
    const regs = [];
    const body = { scrollLeft: 0, clientWidth: 700, scrollWidth: 700 + room };
    const doc = { body, addEventListener(type, cb, opts) { regs.push({ type, cb, opts }); } };
    tcWireTerminalWheelPan(doc);
    const turn = (e) => {
      const seen = { prevented: false, stopped: false };
      regs[0].cb({ deltaX: 0, deltaY: 0, shiftKey: false, ...e, preventDefault() { seen.prevented = true; }, stopPropagation() { seen.stopped = true; } });
      assert.equal(seen.prevented, seen.stopped);
      return !seen.stopped;
    };
    return { turn, body, regs, doc };
  }

  it('a sideways swipe moves the page and never reaches xterm, which would cancel it', () => {
    const { turn, body } = wide();
    assert.equal(turn({ deltaX: 30, deltaY: 4 }), false);
    assert.equal(turn({ deltaX: -10, deltaY: 4 }), false);
    assert.equal(body.scrollLeft, 20);
  });

  it('Shift and the wheel do the same, whether or not the system turned the event sideways', () => {
    const { turn, body } = wide();
    assert.equal(turn({ deltaY: 30, shiftKey: true }), false);
    assert.equal(turn({ deltaX: 12, shiftKey: true }), false);
    assert.equal(body.scrollLeft, 42);
  });

  it('an ordinary wheel still scrolls the history, and so does every wheel where all columns fit', () => {
    const { turn, body } = wide();
    assert.equal(turn({ deltaX: 4, deltaY: 30 }), true);
    assert.equal(wide({ room: 0 }).turn({ deltaX: 30 }), true);
    assert.equal(body.scrollLeft, 0);
  });

  it('listens ahead of xterm, may cancel the event, and is wired once per document', () => {
    const { regs, doc } = wide();
    tcWireTerminalWheelPan(doc);
    assert.deepEqual(regs.map((r) => [r.type, r.opts]), [['wheel', { capture: true, passive: false }]]);
  });
});

describe('tcWireTerminalTouchScroll call sites (all surfaces delegate — no per-page duplicates)', () => {
  it('the shared frame pipeline wires the shim from the terminal readiness retry', () => {
    const pipeline = helper.slice(helper.indexOf('function tcWireTerminalFrame'));
    assert.match(pipeline, /tcWireTerminalTouchScroll\(win, term, doc\);\s+tcWireTerminalWheelPan\(doc\);/);
  });

  it('both pages delegate their terminal frames to the shared pipeline, with no direct per-page shim call', () => {
    assert.match(sessionJs, /window\.tcWireTerminalFrame\(window, frame,/);
    assert.ok(!/tcWireTerminalTouchScroll\(/.test(sessionJs),
      'no direct per-page shim call — the shared pipeline owns wiring');
    assert.match(uiJs, /window\.tcWireTerminalFrame\(window, frame,/);
    assert.ok(!/tcWireTerminalTouchScroll\(/.test(uiJs),
      'no direct per-page shim call — the shared pipeline owns wiring');
  });
});

describe('attachMasterDrawerFrame / attachMasterFrame — real execution proof, alongside the structural absence check above', () => {
  it('session.js: attachMasterDrawerFrame really invokes the shared tcWireTerminalFrame pipeline, never the touch-scroll shim directly', () => {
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

  it('ui.js: attachMasterFrame really invokes the shared tcWireTerminalFrame pipeline, never the touch-scroll shim directly', () => {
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
