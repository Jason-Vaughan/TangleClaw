'use strict';

/**
 * #3677 (PM amendment, PRR-A Round 1 BLOCKING 1): the same focus-trap/
 * Escape-to-close/aria-labelledby/focus-restore contract already given to
 * session.js's own 8 dialogs, extended to `#secureClipboardModal`
 * (`public/secure-clipboard-ui.js`) — a file outside this car's ORIGINAL
 * scope, added to it by this amendment.
 *
 * `open()`/`close()` ARE returned on this module's own controller (unlike
 * `engine-failover-modal.js`'s private `show`/`hide`), so this file drives
 * them directly rather than through a `poll()`-shaped indirection.
 *
 * Hand-built plain-object fixtures (same technique as `test/wrap-auto-
 * mode-ui.test.js`'s own "wrap dialog keyboard" suite and this car's
 * `test/session-modal-dialog-keyboard.test.js`), not `test/_mini-dom.js`
 * (which does not implement `getClientRects`/`contains`). The real module
 * is required directly — `public/secure-clipboard-ui.js` is a plain
 * browser IIFE, loaded here via `vm` against a fake `window`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'secure-clipboard-ui.js'), 'utf8');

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
 * Load the real module and build its controller against hand-built
 * fixtures. `api` is used only for `refreshFiles()`'s own background `GET`
 * on open — never awaited by this test, so a no-op stub is enough.
 * @param {object[]} controls - The dialog's own focusable controls, in DOM order.
 * @returns {{modal: object, doc: object, dialogEl: object, backdrop: object, fireKeydown: Function, clickCancel: Function}}
 */
function load(controls) {
  const doc = { activeElement: null, listeners: [] };
  doc.addEventListener = (type, fn) => { if (type === 'keydown') doc.listeners.push(fn); };
  doc.createElement = () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} });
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
    contains: (el) => el === dialogEl || controls.includes(el) || el === backdrop,
    addEventListener() {}
  };
  const elements = {
    secureClipboardModal: backdrop,
    secureClipboardText: { value: '', addEventListener() {} },
    secureClipboardFilename: { value: '' },
    secureClipboardFile: { value: '', addEventListener() {} },
    secureClipboardStatus: { textContent: '' },
    secureClipboardFiles: { textContent: '' },
    secureClipboardPasteBtn: null,
    secureClipboardSaveBtn: null,
    secureClipboardCancelBtn: null
  };
  const cancelClicks = [];
  elements.secureClipboardCancelBtn = { addEventListener: (type, fn) => { if (type === 'click') cancelClicks.push(fn); } };
  doc.getElementById = (id) => elements[id] || null;

  const sandbox = { window: {} };
  sandbox.window.tcOperatorProofHeaders = async () => ({});
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const modal = sandbox.window.tcCreateSecureClipboardModal({ doc, api: async () => ({ files: [] }), projectName: 'proj-1' });
  modal.mount();
  const fireKeydown = (key, shiftKey = false) => {
    const e = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
    for (const fn of doc.listeners) fn(e);
    return e;
  };
  const clickCancel = () => { for (const fn of cancelClicks) fn(); };
  return { modal, doc, dialogEl, backdrop, fireKeydown, clickCancel };
}

describe('secureClipboardModal focus trap (#3677 amendment)', () => {
  it('open(): remembers the trigger, labels the dialog, and focuses it', () => {
    const { modal, doc, dialogEl } = load([]);
    const trigger = control(doc);
    doc.activeElement = trigger;
    modal.open();
    assert.equal(dialogEl.attrs['aria-labelledby'], 'secureClipboardModalTitle');
    assert.equal(dialogEl.attrs.tabindex, '-1');
    assert.equal(doc.activeElement, dialogEl, 'opening must focus the dialog itself, never a control inside it');
  });

  it('closing (via Cancel — close() is private, not returned on the controller) restores focus to the trigger', () => {
    const { modal, doc, clickCancel } = load([]);
    const trigger = control(doc);
    doc.activeElement = trigger;
    modal.open();
    clickCancel();
    assert.equal(doc.activeElement, trigger);
  });

  it('Escape closes the modal while it is open and focused', () => {
    const { modal, doc, dialogEl, backdrop, fireKeydown } = load([]);
    const trigger = control(doc);
    doc.activeElement = trigger;
    modal.open();
    doc.activeElement = dialogEl;
    const e = fireKeydown('Escape');
    assert.equal(e.prevented, true);
    assert.equal(backdrop.classList.contains('open'), false);
    assert.equal(modal.isOpen(), false);
    assert.equal(doc.activeElement, trigger, 'Escape must also restore focus, same as any other close');
  });

  it('Escape does nothing while the modal is closed', () => {
    const { doc, fireKeydown } = load([]);
    assert.doesNotThrow(() => fireKeydown('Escape'));
    assert.equal(doc.activeElement, null);
  });

  it('Tab cycles through the modal\'s own controls while open, wrapping at both ends', () => {
    const doc0 = { activeElement: null };
    const a = control(doc0);
    const b = control(doc0);
    const { modal, doc, fireKeydown } = load([a, b]);
    a.focus = function () { doc.activeElement = a; };
    b.focus = function () { doc.activeElement = b; };
    modal.open();
    doc.activeElement = b;
    const e = fireKeydown('Tab');
    assert.equal(e.prevented, true);
    assert.equal(doc.activeElement, a, 'Tab from the last control wraps to the first');
  });

  it('Shift+Tab cycles backward, wrapping from the first to the last', () => {
    const doc0 = { activeElement: null };
    const a = control(doc0);
    const b = control(doc0);
    const { modal, doc, fireKeydown } = load([a, b]);
    a.focus = function () { doc.activeElement = a; };
    b.focus = function () { doc.activeElement = b; };
    modal.open();
    doc.activeElement = a;
    fireKeydown('Tab', true);
    assert.equal(doc.activeElement, b, 'Shift+Tab from the first control wraps to the last');
  });
});
