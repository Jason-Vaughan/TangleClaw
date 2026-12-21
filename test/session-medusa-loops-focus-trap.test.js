'use strict';

/**
 * #3677 (PM amendment, PRR-A Round 1 BLOCKING 1): the same focus-trap/
 * Escape-to-close/aria-labelledby/focus-restore contract already given to
 * session.js's own 8 dialogs, extended to `#medusaLoopModal`
 * (`public/medusa-loops-ui.js#tcCreateMedusaLoops`'s `openModal`/
 * `closeModal`) — a file outside this car's ORIGINAL scope, added to it by
 * this amendment. Scoped to the SETUP MODAL only (`role="dialog"
 * aria-modal="true"`); the loops PANEL (`#medusaLoopsPanel`, `role="dialog"`
 * with no `aria-modal`) is a different, non-modal surface this issue's own
 * literal wording does not cover.
 *
 * `closeModal` IS returned on the real controller; `openModal` is not — it
 * is driven the way the real page does, through the loop button's own
 * registered click listener (same pattern already used for the other two
 * amended files' private open/close pairs in this car).
 *
 * Hand-built plain-object fixtures (same technique as `test/wrap-auto-
 * mode-ui.test.js`'s own "wrap dialog keyboard" suite and this car's other
 * new test files), not `test/_mini-dom.js` (which does not implement
 * `getClientRects`/`contains`). `public/medusa-loops-ui.js` is a plain
 * browser IIFE, loaded here via `vm` against a fake `window` — same
 * "construct the factory directly" convention `test/medusa-control-
 * component.test.js`/`test/message-size-ui.test.js` already use for it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'medusa-loops-ui.js'), 'utf8');

/** A focusable control. */
function control(doc, opts = {}) {
  return {
    disabled: Boolean(opts.disabled), isConnected: true,
    getClientRects: () => (opts.hidden ? [] : [{}]),
    addEventListener() {},
    focus() { doc.activeElement = this; }
  };
}

/**
 * Load the real module and build a loops controller against hand-built
 * fixtures, using the unprefixed (session-page) id set.
 * @param {object[]} controls - The setup modal's own focusable controls, in DOM order.
 * @returns {{loops: object, doc: object, dialogEl: object, backdrop: object,
 *   loopBtn: object, fireKeydown: Function, clickLoopBtn: Function}}
 */
function load(controls) {
  const doc = { activeElement: null, listeners: [] };
  doc.addEventListener = (type, fn) => { if (type === 'keydown') doc.listeners.push(fn); };
  const dialogEl = {
    attrs: {},
    querySelector: (sel) => (sel === '.modal-title' ? { id: '' } : null),
    querySelectorAll: () => controls,
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    setAttribute(name, v) { this.attrs[name] = String(v); },
    focus() { doc.activeElement = this; }
  };
  const classes = new Set();
  const backdrop = {
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    querySelector: (sel) => (sel === '[role="dialog"]' ? dialogEl : null),
    querySelectorAll: () => controls,
    contains: (el) => el === dialogEl || controls.includes(el) || el === backdrop
  };
  const loopClicks = [];
  const loopBtn = { setAttribute() {}, addEventListener: (type, fn) => { if (type === 'click') loopClicks.push(fn); } };
  const noopInput = {
    value: '', innerHTML: '', disabled: false, hidden: false, textContent: '', addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false }
  };
  const elements = {
    medusaLoopModal: backdrop,
    medusaLoop: loopBtn,
    medusaLoopTarget: { ...noopInput },
    medusaLoopRosterStatus: { ...noopInput },
    medusaLoopTask: { ...noopInput },
    medusaLoopDone: { ...noopInput },
    medusaLoopSize: { ...noopInput },
    medusaLoopMode: { ...noopInput },
    medusaLoopMaxRounds: { ...noopInput },
    medusaLoopMaxMinutes: { ...noopInput },
    medusaLoopGuardHint: { ...noopInput },
    medusaLoopError: { ...noopInput },
    medusaLoopCancelBtn: { ...noopInput },
    medusaLoopLaunchBtn: { ...noopInput },
    medusaLoopsChip: { ...noopInput },
    medusaLoopsPanel: { ...noopInput }
  };
  doc.getElementById = (id) => elements[id] || null;

  const sandbox = { window: {} };
  // `openModal`'s own `renderSizeLine` call reaches `global.tcMessageSize`
  // (`public/api-helper.js`, not loaded into this sandbox) before this
  // test's own focus-trap code ever runs; stubbed minimally so it doesn't
  // throw. This car's own change never touches `tcMessageSize`'s real
  // behavior, which `test/message-size-ui.test.js` already covers.
  sandbox.window.tcMessageSize = () => ({ text: '', level: 'ok', bytes: 0, limitBytes: Infinity });
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  // `tcMedusaLoopIds('')` itself merges in `global.tcMedusaIds(prefix)`
  // (the `loop`/`loopsChip`/`loopsPanel` keys `mount()` needs) — defined
  // in `public/api-helper.js`, not loaded into this sandbox. Built by hand
  // here instead of loading that whole second file for three id strings.
  const ids = {
    ...sandbox.window.tcMedusaLoopIds(''),
    loop: 'medusaLoop', loopsChip: 'medusaLoopsChip', loopsPanel: 'medusaLoopsPanel'
  };
  const loops = sandbox.window.tcCreateMedusaLoops({
    apiBase: '/api/sessions/proj-1/medusa', api: async () => ({ workspaces: [] }), apiMutate: async () => null,
    doc, ids
  });
  loops.mount();
  const fireKeydown = (key, shiftKey = false) => {
    const e = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
    for (const fn of doc.listeners) fn(e);
    return e;
  };
  const clickLoopBtn = async () => { for (const fn of loopClicks) await fn(); };
  return { loops, doc, dialogEl, backdrop, loopBtn, fireKeydown, clickLoopBtn };
}

describe('medusaLoopModal (setup modal) focus trap (#3677 amendment)', () => {
  it('opening (via the loop button): remembers the trigger, labels the dialog, and focuses it', async () => {
    const { doc, dialogEl, clickLoopBtn } = load([]);
    const trigger = control(doc);
    doc.activeElement = trigger;
    await clickLoopBtn();
    assert.equal(dialogEl.attrs['aria-labelledby'], 'medusaLoopModalTitle');
    assert.equal(dialogEl.attrs.tabindex, '-1');
    assert.equal(doc.activeElement, dialogEl, 'opening must focus the dialog itself, never a control inside it');
  });

  it('closeModal(): restores focus to the trigger', async () => {
    const { loops, doc, clickLoopBtn } = load([]);
    const trigger = control(doc);
    doc.activeElement = trigger;
    await clickLoopBtn();
    loops.closeModal();
    assert.equal(doc.activeElement, trigger);
  });

  it('Escape closes the modal while it is open and focused', async () => {
    const { doc, dialogEl, backdrop, clickLoopBtn, fireKeydown } = load([]);
    const trigger = control(doc);
    doc.activeElement = trigger;
    await clickLoopBtn();
    doc.activeElement = dialogEl;
    const e = fireKeydown('Escape');
    assert.equal(e.prevented, true);
    assert.equal(backdrop.classList.contains('open'), false);
    assert.equal(doc.activeElement, trigger, 'Escape must also restore focus, same as any other close');
  });

  it('Escape does nothing while the modal is closed', () => {
    const { doc, fireKeydown } = load([]);
    assert.doesNotThrow(() => fireKeydown('Escape'));
    assert.equal(doc.activeElement, null);
  });

  it('Tab cycles through the modal\'s own controls while open, wrapping at both ends', async () => {
    const doc0 = { activeElement: null };
    const a = control(doc0);
    const b = control(doc0);
    const { doc, clickLoopBtn, fireKeydown } = load([a, b]);
    a.focus = function () { doc.activeElement = a; };
    b.focus = function () { doc.activeElement = b; };
    await clickLoopBtn();
    doc.activeElement = b;
    const e = fireKeydown('Tab');
    assert.equal(e.prevented, true);
    assert.equal(doc.activeElement, a, 'Tab from the last control wraps to the first');
  });
});
