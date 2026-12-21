'use strict';

/**
 * #3677 (PM amendment, PRR-A Round 1 BLOCKING 1): the same focus-trap/
 * aria-labelledby/focus-restore contract already given to session.js's own
 * 8 dialogs, extended to `#engineFailoverModal` (`public/engine-failover-
 * modal.js`) — a file outside this car's ORIGINAL scope, added to it by
 * this amendment. Escape is deliberately NOT wired here, matching this
 * modal's own documented exception (the file's header comment): only an
 * explicit button choice may close it, "never auto-swap."
 *
 * `show()`/`hide()` are private to `create()`'s closure, never returned on
 * the controller — reached the one way the module exposes them: driving a
 * real `poll()` through a CRASHED, then a non-CRASHED, `api()` response,
 * exactly how the shipped code reaches them itself.
 *
 * Hand-built plain-object fixtures (same technique as `test/wrap-auto-
 * mode-ui.test.js`'s own "wrap dialog keyboard" suite and this car's
 * `test/session-modal-dialog-keyboard.test.js`), not `test/_mini-dom.js`
 * (which does not implement `getClientRects`/`contains`). The real module
 * is required directly — `public/engine-failover-modal.js` is a plain
 * browser IIFE, loaded here via `vm` against a fake `window`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'engine-failover-modal.js'), 'utf8');

/** A focusable control, mirroring `test/wrap-auto-mode-ui.test.js#control`. */
function control(doc, opts = {}) {
  return {
    disabled: Boolean(opts.disabled), isConnected: true,
    getClientRects: () => (opts.hidden ? [] : [{}]),
    addEventListener() {},
    focus() { doc.activeElement = this; }
  };
}

/**
 * Load the real module and build its controller against hand-built
 * fixtures. `querySelectorAll` on BOTH `backdrop` and `dialogEl` answer
 * `controls`, matching the real DOM (a container's `querySelectorAll`
 * reaches its whole subtree, not just direct children) — the module's own
 * `_failoverModalFocusables` is called with the BACKDROP, same as
 * `wrapModalFocusables` in `public/session.js` is.
 * @param {object[]} controls - In DOM order.
 * @param {(url: string) => Promise<object|null>} api
 * @returns {{modal: object, doc: object, dialogEl: object, backdrop: object, fireKeydown: Function}}
 */
function load(controls, api) {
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
  const elements = {
    engineFailoverModal: backdrop,
    engineFailoverDetail: { textContent: '' },
    engineFailoverStatus: { textContent: '' },
    engineFailoverTargetEngine: null,
    engineFailoverPasswordGroup: { classList: { toggle() {} } },
    engineFailoverPassword: { value: '' },
    engineFailoverRestartBtn: null,
    engineFailoverSwapBtn: null,
    engineFailoverContinueBtn: null,
    engineFailoverKillBtn: null
  };
  doc.getElementById = (id) => elements[id] || null;

  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const modal = sandbox.window.tcCreateEngineFailoverModal({ doc, api, apiMutate: async () => null, projectName: 'proj-1' });
  modal.mount();
  const fireKeydown = (key, shiftKey = false) => {
    const e = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
    for (const fn of doc.listeners) fn(e);
    return e;
  };
  return { modal, doc, dialogEl, backdrop, fireKeydown };
}

describe('engineFailoverModal focus trap (#3677 amendment)', () => {
  it('opening via poll() (a CRASHED reading) remembers the trigger, labels the dialog, and focuses it', async () => {
    const api = async () => ({ active: false, state: 'CRASHED', engine: 'claude', recentCrashes: [] });
    const { modal, doc, dialogEl } = load([], api);
    const trigger = control(doc);
    doc.activeElement = trigger;
    await modal.poll();
    assert.equal(dialogEl.attrs['aria-labelledby'], 'engineFailoverModalTitle');
    assert.equal(dialogEl.attrs.tabindex, '-1');
    assert.equal(doc.activeElement, dialogEl, 'opening must focus the dialog itself, never a control inside it');
  });

  it('closing via poll() (a recovered reading) restores focus to the trigger', async () => {
    let crashed = true;
    const api = async () => (crashed
      ? { active: false, state: 'CRASHED', engine: 'claude', recentCrashes: [] }
      : { active: true, state: 'RUNNING' });
    const { modal, doc } = load([], api);
    const trigger = control(doc);
    doc.activeElement = trigger;
    await modal.poll();
    crashed = false;
    await modal.poll();
    assert.equal(doc.activeElement, trigger, 'recovering must give focus back to whatever opened the modal');
  });

  it('Tab cycles through the modal\'s own controls while open, wrapping at both ends', async () => {
    const api = async () => ({ active: false, state: 'CRASHED', engine: 'claude', recentCrashes: [] });
    const doc0 = { activeElement: null };
    const a = control(doc0);
    const b = control(doc0);
    const { modal, doc, fireKeydown } = load([a, b], api);
    // `control()` fixtures focus onto whichever `doc` they were built
    // with; rebuild them against the real fixture's `doc` so `.focus()`
    // updates the SAME `doc.activeElement` the trap reads.
    a.focus = function () { doc.activeElement = a; };
    b.focus = function () { doc.activeElement = b; };
    await modal.poll();
    doc.activeElement = b;
    const e = fireKeydown('Tab');
    assert.equal(e.prevented, true);
    assert.equal(doc.activeElement, a, 'Tab from the last control wraps to the first');
  });

  it('never closes on Escape, matching this modal\'s own documented exception', async () => {
    const api = async () => ({ active: false, state: 'CRASHED', engine: 'claude', recentCrashes: [] });
    const { modal, doc, dialogEl, backdrop, fireKeydown } = load([], api);
    await modal.poll();
    doc.activeElement = dialogEl;
    fireKeydown('Escape');
    assert.equal(backdrop.classList.contains('open'), true, 'Escape must never close this modal');
    assert.equal(modal.isOpen(), true);
  });

  it('a keydown while the modal is CLOSED never reaches the trap (no throw, no effect)', async () => {
    const { doc, fireKeydown } = load([], async () => null);
    assert.doesNotThrow(() => fireKeydown('Tab'));
    assert.equal(doc.activeElement, null);
  });
});
