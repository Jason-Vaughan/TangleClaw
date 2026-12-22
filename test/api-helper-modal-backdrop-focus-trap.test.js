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
 * itself) rather than a registered list, installed unconditionally
 * (`_tcInitModalBackdropFocusTrap`).
 *
 * R1 (Architect-binding): the first draft guarded against `onModalDialogKeydown`
 * (session.js's own trap) only once, at INSTALL time — but `session.html`
 * loads api-helper.js BEFORE session.js, so that guard always saw
 * `onModalDialogKeydown` as not-yet-defined and installed anyway; once
 * session.js later defined and installed its own handler, both fired on
 * the same Tab keydown and double-advanced focus. Fixed by checking
 * `global.onModalDialogKeydown` inside `_tcModalBackdropKeydown` itself,
 * at EVENT time, so correctness no longer depends on load order.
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
 * against `public/index.html`'s `#settingsModal`). `backdrop.click()` is a
 * recorder, not a no-op -- `public/ui.js` wires every real backdrop's own
 * `click` listener to close it on exactly this call (`e.target ===
 * e.currentTarget`), so counting calls to it is the correct, honest way to
 * prove Escape generically closes a dialog without this file needing to
 * know any dialog's own close-function name.
 * @param {object} doc
 * @param {object[]} controls - In DOM order.
 * @param {{open?: boolean, id?: string}} [opts]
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
    id: opts.id || '',
    matches: () => false,
    querySelector: (sel) => (sel === '[role="dialog"]' ? dialogEl : null),
    classList: { contains: (c) => classes.has(c) },
    clickCalls: 0,
    click() { this.clickCalls += 1; }
  };
  return { backdrop, dialogEl };
}

/**
 * The real `_tcModalBackdropFocusables` + `_tcModalBackdropKeydown`, with
 * a test-built `global.document` injected (the lifted body reads
 * `global.document` exactly as the shipped source does). `onModalDialogKeydown`
 * is optional — present only to simulate session.js having installed its
 * own handler by the time this one's event fires.
 * @param {object} doc
 * @param {Function} [onModalDialogKeydown]
 * @returns {(e: object) => void}
 */
function loadKeydown(doc, onModalDialogKeydown) {
  const src = liftDeclaration(SRC, 'function _tcModalBackdropFocusables(')
    + '\n\n' + liftDeclaration(SRC, 'function _tcModalBackdropKeydown(');
  const fakeGlobal = { document: doc };
  if (onModalDialogKeydown) fakeGlobal.onModalDialogKeydown = onModalDialogKeydown;
  return new Function('global', `${src}\nreturn _tcModalBackdropKeydown;`)(fakeGlobal);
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

describe('_tcInitModalBackdropFocusTrap (#3793, R1 fix): installs unconditionally — coexistence is the handler\'s own job, at event time', () => {
  it('installs the handler when document exists, whether or not onModalDialogKeydown is already a global', () => {
    const calls = [];
    const fakeGlobal = { document: { addEventListener: (type, fn) => calls.push([type, fn]) } };
    loadInit(fakeGlobal)();
    assert.deepEqual(calls.map((c) => c[0]), ['keydown']);
  });

  it('still installs even when onModalDialogKeydown is ALREADY a global at install time (api-helper.js loading after session.js, hypothetically) — the handler itself decides at event time, not here', () => {
    const calls = [];
    const fakeGlobal = {
      document: { addEventListener: (type, fn) => calls.push([type, fn]) },
      onModalDialogKeydown: () => {}
    };
    loadInit(fakeGlobal)();
    assert.deepEqual(calls.map((c) => c[0]), ['keydown'], 'install-time state of onModalDialogKeydown no longer gates installation');
  });

  it('does nothing, without throwing, when there is no document at all', () => {
    assert.doesNotThrow(() => loadInit({})());
  });
});

describe('_tcModalBackdropKeydown (#3793 R1 fix, Architect-binding): backs off at EVENT time when onModalDialogKeydown exists then', () => {
  it('a Tab press is a no-op (native default proceeds) when onModalDialogKeydown is present, even with an open dialog and a focused control inside it', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b');
    const { backdrop, dialogEl } = buildBackdropModal(doc, [a, b]);
    doc.activeElement = dialogEl;
    doc.querySelectorAll = () => [backdrop];
    const e = press(loadKeydown(doc, () => {}), 'Tab');
    assert.equal(e.prevented, false, 'this handler must not act at all — session.js\'s own handler owns the event');
    assert.equal(doc.activeElement, dialogEl, 'focus is left entirely to the other handler');
  });

  it('behaves exactly as before (traps focus) when onModalDialogKeydown is absent, same as a page with no session.js at all', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b');
    const { backdrop, dialogEl } = buildBackdropModal(doc, [a, b]);
    doc.activeElement = dialogEl;
    doc.querySelectorAll = () => [backdrop];
    press(loadKeydown(doc, undefined), 'Tab');
    assert.equal(doc.activeElement, a, 'unchanged generic behavior on pages without the session.js handler');
  });
});

describe('Real load-order regression (#3793 R1, Architect-binding): api-helper.js initializes before session.js defines onModalDialogKeydown, then session.js installs its own handler — exactly one focus move per Tab with both listeners registered', () => {
  /**
   * Models `public/session.html`'s real script order: api-helper.js's own
   * top-level code (here, just the init call) runs first, against a
   * `global` that does NOT yet have `onModalDialogKeydown` — exactly the
   * production sequence the R1 finding traced. `onModalDialogKeydown` is
   * added to the SAME `global` object only afterward, then ALSO registered
   * as a second real `keydown` listener on the same fake document, so both
   * "production" listeners are genuinely both present when Tab fires.
   */
  it('proves exactly one focus move per Tab, with the real init-then-define ordering and both listeners actually registered', () => {
    const doc = { activeElement: null, listeners: [] };
    doc.addEventListener = (type, fn) => doc.listeners.push([type, fn]);
    doc.dispatchKeydown = (e) => { for (const [type, fn] of doc.listeners) if (type === 'keydown') fn(e); };

    const a = control(doc, 'a'); const b = control(doc, 'b');
    const { backdrop } = buildBackdropModal(doc, [a, b]);
    doc.activeElement = a;
    doc.querySelectorAll = () => [backdrop];

    // Step 1: api-helper.js's real top-level code runs first — session.js's
    // global does not exist yet, same as the real session.html load order.
    const fakeGlobal = { document: doc };
    const initSrc = liftDeclaration(SRC, 'function _tcModalBackdropFocusables(')
      + '\n\n' + liftDeclaration(SRC, 'function _tcModalBackdropKeydown(')
      + '\n\n' + liftDeclaration(SRC, 'function _tcInitModalBackdropFocusTrap(');
    new Function('global', `${initSrc}\n_tcInitModalBackdropFocusTrap();`)(fakeGlobal);
    assert.equal(doc.listeners.length, 1, 'api-helper.js\'s own listener is registered immediately, unconditionally');

    // Step 2: session.js runs afterward and defines + installs its own
    // real handler onto the SAME global and the SAME document.
    let sessionFocusMoves = 0;
    const onModalDialogKeydown = (e) => {
      if (e.key !== 'Tab') return;
      sessionFocusMoves += 1;
      e.preventDefault();
      doc.activeElement = (doc.activeElement === a) ? b : a;
    };
    fakeGlobal.onModalDialogKeydown = onModalDialogKeydown;
    doc.addEventListener('keydown', onModalDialogKeydown);
    assert.equal(doc.listeners.length, 2, 'both production listeners are now genuinely registered on the same document');

    // Step 3: a single Tab press reaches BOTH listeners (real
    // addEventListener semantics) — only session.js's own should act.
    const e = { key: 'Tab', shiftKey: false, prevented: false, preventDefault() { this.prevented = true; } };
    doc.dispatchKeydown(e);
    assert.equal(sessionFocusMoves, 1, 'session.js\'s own handler fired exactly once');
    assert.equal(doc.activeElement, b, 'exactly one focus move happened in total — api-helper.js\'s generic trap backed off');
  });
});

describe('_tcModalBackdropKeydown (#3809, follow-up to #3793): Escape closes the open dialog, generically', () => {
  it('Escape calls .click() on the open backdrop -- the same call public/ui.js wires every backdrop\'s own close-on-backdrop-click listener to', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a');
    const { backdrop, dialogEl } = buildBackdropModal(doc, [a], { id: 'settingsModal' });
    doc.activeElement = dialogEl;
    doc.querySelectorAll = () => [backdrop];
    const e = { key: 'Escape', prevented: false, preventDefault() { this.prevented = true; } };
    loadKeydown(doc)(e);
    assert.equal(backdrop.clickCalls, 1, 'closed via the real backdrop click listener, not a bespoke close call');
    assert.equal(e.prevented, true);
  });

  it('does nothing when no dialog is open, or the active element is outside every open one -- same discovery as Tab', () => {
    const doc = { activeElement: { name: 'page-button' }, querySelectorAll: () => [] };
    const e = { key: 'Escape', prevented: false, preventDefault() { this.prevented = true; } };
    assert.doesNotThrow(() => loadKeydown(doc)(e));
    assert.equal(e.prevented, false);
  });

  it('skips globalSettingsModal and fleetSettingsModal -- each already carries its own bespoke Escape handler in ui.js', () => {
    for (const id of ['globalSettingsModal', 'fleetSettingsModal']) {
      const doc = { activeElement: null };
      const a = control(doc, 'a');
      const { backdrop, dialogEl } = buildBackdropModal(doc, [a], { id });
      doc.activeElement = dialogEl;
      doc.querySelectorAll = () => [backdrop];
      const e = { key: 'Escape', prevented: false, preventDefault() { this.prevented = true; } };
      loadKeydown(doc)(e);
      assert.equal(backdrop.clickCalls, 0, `${id} must be left to its own bespoke handler`);
      assert.equal(e.prevented, false, `${id}: this handler must not act at all`);
    }
  });

  it('backs off at event time when onModalDialogKeydown is present, same coexistence rule Tab already follows', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a');
    const { backdrop, dialogEl } = buildBackdropModal(doc, [a], { id: 'settingsModal' });
    doc.activeElement = dialogEl;
    doc.querySelectorAll = () => [backdrop];
    const e = { key: 'Escape', prevented: false, preventDefault() { this.prevented = true; } };
    loadKeydown(doc, () => {})(e);
    assert.equal(backdrop.clickCalls, 0, 'session.js\'s own handler owns Escape here, not this generic one');
    assert.equal(e.prevented, false);
  });

  it('end to end: Escape closing a real backdrop actually removes "open" through the SAME click listener public/ui.js wires', () => {
    // Models ui.js's own universal pattern exactly:
    // $('settingsModal').addEventListener('click', (e) => { if (e.target
    // === e.currentTarget) closeSettings(); }); -- proving the generic
    // .click() call genuinely closes a realistic dialog, not just that
    // some method got invoked.
    const doc = { activeElement: null };
    const a = control(doc, 'a');
    const { backdrop, dialogEl } = buildBackdropModal(doc, [a], { id: 'settingsModal' });
    let open = true;
    const listeners = [];
    backdrop.addEventListener = (type, fn) => listeners.push([type, fn]);
    backdrop.click = () => {
      const evt = { target: backdrop, currentTarget: backdrop };
      listeners.filter(([t]) => t === 'click').forEach(([, fn]) => fn(evt));
    };
    backdrop.addEventListener('click', (e) => { if (e.target === e.currentTarget) open = false; });
    backdrop.classList.contains = (c) => c === 'open' && open;
    doc.activeElement = dialogEl;
    doc.querySelectorAll = () => (open ? [backdrop] : []);
    const e = { key: 'Escape', prevented: false, preventDefault() { this.prevented = true; } };
    loadKeydown(doc)(e);
    assert.equal(open, false, 'the dialog is genuinely closed, through the real close-on-backdrop-click wiring');
  });
});
