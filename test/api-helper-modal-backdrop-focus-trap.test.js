'use strict';

/*
 * #3793 (v6.8.18 Wave 1 Car W1-A), live MagicDNS QA follow-up to #3677:
 * ~45 Tab presses inside the dashboard's "Edit Session" (`#settingsModal`)
 * modal walked focus right out onto a background button, because
 * `public/ui.js`'s ~19 `.modal-backdrop` dialogs have NO focus trap at
 * all — `public/session.js` built one (`onModalDialogKeydown`/
 * `TC_MODAL_DIALOGS`, #3677), but that registry is private to session.js
 * and `public/ui.js` is outside this car's file scope, so there was no way
 * to add this car's fix by registering with it.
 *
 * Fix, in `public/api-helper.js` (loaded on both `index.html` and
 * `session.html`, ahead of `ui.js`/`session.js`): a GENERIC Tab/Shift+Tab
 * trap (`_tcModalBackdropKeydown`) that discovers the open dialog by
 * selector (`.modal-backdrop.open` + a `[role="dialog"]` descendant or
 * itself) rather than a registered list, self-installed
 * (`_tcInitModalBackdropFocusTrap`) UNLESS `onModalDialogKeydown` is
 * already a page global — session.js is a plain, non-module script, so
 * its own top-level declarations become exactly that on session.html,
 * and this is how the new generic trap avoids double-handling the SAME
 * keydown there.
 *
 * Harness: `test/helpers/lift.js`'s `liftDeclaration`, hand-built
 * plain-object fixtures (not `test/_mini-dom.js`, which does not
 * implement `getClientRects`/`matches`/`contains`) — the identical
 * technique `test/session-modal-dialog-keyboard.test.js` already uses for
 * `onModalDialogKeydown`, the sibling this generalizes.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');

/**
 * A focusable control: records focus on the shared fake document, reports
 * client rects only while rendered — mirrors
 * `test/session-modal-dialog-keyboard.test.js#control`.
 * @param {object} doc
 * @param {string} name
 * @param {{disabled?: boolean, hidden?: boolean}} [opts]
 * @returns {object}
 */
function control(doc, name, opts = {}) {
  return {
    name, disabled: Boolean(opts.disabled),
    getClientRects: () => (opts.hidden ? [] : [{}]),
    focus() { doc.activeElement = this; }
  };
}

/**
 * A hand-built `.modal-backdrop` + nested `.modal-content[role="dialog"]`
 * pair, matching `public/ui.js`'s own real markup shape exactly (confirmed
 * against `public/index.html`'s `#settingsModal`).
 * @param {object} doc
 * @param {object[]} controls - In DOM order.
 * @param {{open?: boolean}} [opts]
 * @returns {{backdrop: object, dialogEl: object}}
 */
function buildBackdropModal(doc, controls, opts = {}) {
  const classes = new Set(opts.open === false ? [] : ['open']);
  const dialogEl = {
    matches: (sel) => sel === '[role="dialog"]',
    querySelectorAll: () => controls,
    contains: (el) => el === dialogEl || controls.includes(el)
  };
  const backdrop = {
    matches: () => false,
    querySelector: (sel) => (sel === '[role="dialog"]' ? dialogEl : null),
    classList: { contains: (c) => classes.has(c) }
  };
  return { backdrop, dialogEl };
}

/**
 * The real `_tcModalBackdropFocusables` + `_tcModalBackdropKeydown`, with
 * a test-built `global.document` injected (the lifted body reads
 * `global.document` exactly as the shipped source does).
 * @param {object} doc
 * @returns {(e: object) => void}
 */
function loadKeydown(doc) {
  const src = liftDeclaration(SRC, 'function _tcModalBackdropFocusables(')
    + '\n\n' + liftDeclaration(SRC, 'function _tcModalBackdropKeydown(');
  return new Function('global', `${src}\nreturn _tcModalBackdropKeydown;`)({ document: doc });
}

/**
 * The real `_tcInitModalBackdropFocusTrap`, with a test-built `global`
 * (carrying `document` and, when simulating session.html,
 * `onModalDialogKeydown`) and a stub `_tcModalBackdropKeydown` injected in
 * its place — this test only needs to prove the GUARD, not re-run the
 * handler it installs.
 * @param {object} fakeGlobal
 * @returns {() => void}
 */
function loadInit(fakeGlobal) {
  const src = liftDeclaration(SRC, 'function _tcInitModalBackdropFocusTrap(');
  return new Function('global', '_tcModalBackdropKeydown', `${src}\nreturn _tcInitModalBackdropFocusTrap;`)(fakeGlobal, () => {});
}

const press = (fn, key, shiftKey = false) => {
  const e = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
  fn(e);
  return e;
};

describe('_tcModalBackdropKeydown (#3793): the generic dashboard dialog Tab trap', () => {
  it('ignores a key that is not Tab', () => {
    const doc = { activeElement: null, querySelectorAll: () => [] };
    assert.doesNotThrow(() => press(loadKeydown(doc), 'Escape'));
  });

  it('does nothing when no modal-backdrop is open at all', () => {
    const doc = { activeElement: { name: 'page-button' }, querySelectorAll: () => [] };
    const e = press(loadKeydown(doc), 'Tab');
    assert.equal(e.prevented, false, 'native Tab must proceed unimpeded elsewhere on the page');
  });

  it('does nothing when activeElement is OUTSIDE every open dialog (the exact #3793 escape, once already escaped)', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a');
    const { backdrop } = buildBackdropModal(doc, [a]);
    doc.activeElement = { name: 'background-admin-pm-button' };
    doc.querySelectorAll = () => [backdrop];
    const e = press(loadKeydown(doc), 'Tab');
    assert.equal(e.prevented, false);
  });

  it('Tab cycles forward through the open dialog\'s own controls, wrapping from the last back to the first (the #settingsModal shape)', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b'); const c = control(doc, 'c');
    const { backdrop, dialogEl } = buildBackdropModal(doc, [a, b, c]);
    doc.activeElement = dialogEl;
    doc.querySelectorAll = () => [backdrop];
    const keydown = loadKeydown(doc);
    press(keydown, 'Tab'); assert.equal(doc.activeElement, a);
    press(keydown, 'Tab'); assert.equal(doc.activeElement, b);
    press(keydown, 'Tab'); assert.equal(doc.activeElement, c);
    press(keydown, 'Tab'); assert.equal(doc.activeElement, a, 'Tab from the last control wraps to the first — never escapes, however many presses');
  });

  it('Shift+Tab cycles backward, wrapping from the first to the last', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b');
    const { backdrop } = buildBackdropModal(doc, [a, b]);
    doc.activeElement = a;
    doc.querySelectorAll = () => [backdrop];
    const e = press(loadKeydown(doc), 'Tab', true);
    assert.equal(doc.activeElement, b, 'Shift+Tab from the first control wraps to the last');
    assert.equal(e.prevented, true);
  });

  it('the dialog element can be the backdrop itself (role="dialog" directly on it), not only a nested .modal-content', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b');
    const selfDialog = {
      matches: (sel) => sel === '[role="dialog"]',
      querySelectorAll: () => [a, b],
      contains: (el) => el === selfDialog || [a, b].includes(el),
      classList: { contains: (c) => c === 'open' }
    };
    doc.activeElement = a;
    doc.querySelectorAll = () => [selfDialog];
    const keydown = loadKeydown(doc);
    press(keydown, 'Tab');
    assert.equal(doc.activeElement, b);
  });

  it('a disabled or hidden control is skipped, same as session.js\'s own tcModalFocusables', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a');
    const hidden = control(doc, 'hidden', { hidden: true });
    const disabled = control(doc, 'disabled', { disabled: true });
    const b = control(doc, 'b');
    const { backdrop, dialogEl } = buildBackdropModal(doc, [a, hidden, disabled, b]);
    doc.activeElement = dialogEl;
    doc.querySelectorAll = () => [backdrop];
    press(loadKeydown(doc), 'Tab');
    assert.equal(doc.activeElement, a, 'the first REAL control, not the hidden/disabled ones ahead of it in DOM order');
  });

  it('with only the dialog itself focused (no control focused yet) and an unindexed activeElement, Tab lands on the first control', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b');
    const { backdrop } = buildBackdropModal(doc, [a, b]);
    doc.activeElement = { name: 'not-in-the-list-but-contained' };
    const { dialogEl } = buildBackdropModal(doc, [a, b]);
    dialogEl.contains = () => true; // simulate: contained, but not itself one of the listed controls
    doc.querySelectorAll = () => [{ matches: () => false, querySelector: () => dialogEl, classList: { contains: (c) => c === 'open' } }];
    press(loadKeydown(doc), 'Tab');
    assert.equal(doc.activeElement, a);
  });

  it('a second, closed .modal-backdrop in the DOM is ignored even if it would otherwise match', () => {
    // The real `.modal-backdrop.open` selector string does this filtering
    // in the browser; this fake querySelectorAll does it explicitly, the
    // same thing a real one would, since a hand-built fixture has no
    // selector engine of its own to rely on.
    const doc = { activeElement: null };
    const a = control(doc, 'a');
    const { backdrop: closedBackdrop, dialogEl: closedDialog } = buildBackdropModal(doc, [a], { open: false });
    closedDialog.contains = () => true; // would match if the open-check were skipped
    const b = control(doc, 'b'); const c = control(doc, 'c');
    const { backdrop: openBackdrop, dialogEl: openDialog } = buildBackdropModal(doc, [b, c]);
    doc.activeElement = openDialog;
    doc.querySelectorAll = () => [closedBackdrop, openBackdrop].filter((bd) => bd.classList.contains('open'));
    press(loadKeydown(doc), 'Tab');
    assert.equal(doc.activeElement, b, 'resolved against the OPEN dialog, never the closed one');
  });
});

describe('_tcInitModalBackdropFocusTrap (#3793): installs once, never doubling up with session.js', () => {
  it('installs the handler when document exists and onModalDialogKeydown is not already a global (index.html\'s own shape)', () => {
    const calls = [];
    const fakeGlobal = { document: { addEventListener: (type, fn) => calls.push([type, fn]) } };
    loadInit(fakeGlobal)();
    assert.deepEqual(calls.map((c) => c[0]), ['keydown']);
  });

  it('does NOT install when onModalDialogKeydown is already a global (session.html, where session.js already traps the same dialogs)', () => {
    const calls = [];
    const fakeGlobal = {
      document: { addEventListener: (type, fn) => calls.push([type, fn]) },
      onModalDialogKeydown: () => {}
    };
    loadInit(fakeGlobal)();
    assert.deepEqual(calls, [], 'no listener installed — session.js\'s own already covers this page');
  });

  it('does nothing, without throwing, when there is no document at all', () => {
    assert.doesNotThrow(() => loadInit({})());
  });
});
