'use strict';

/*
 * #3677 — the generic aria-modal focus trap, Escape-to-close and
 * focus-restore `public/session.js` gives every session-page dialog
 * besides `#wrapModal` (which keeps its own bespoke implementation; see
 * the section comment above `tcModalFocusables` in the shipped source).
 *
 * Same technique as `test/wrap-auto-mode-ui.test.js`'s own "wrap dialog
 * keyboard" suite for `#wrapModal`: hand-built plain-object fixtures, not
 * `test/_mini-dom.js` (which deliberately does not implement
 * `getClientRects`/`matches`/`contains` — "anything a page needs that is
 * missing here should be added with a test that needed it," and extending
 * a shared helper used by dozens of other files is outside this car's own
 * file scope). The real functions are lifted by source text from the
 * shipped file, never reimplemented.
 *
 * `TC_MODAL_DIALOGS` (the real array) references 8 real close functions by
 * bare identifier — too much to lift just to test the GENERIC mechanism,
 * so `onModalDialogKeydown` is lifted alone with a test-built
 * `TC_MODAL_DIALOGS` injected in its place (the lifted function reads the
 * identifier from its enclosing scope either way). A separate integration
 * check at the bottom lifts one REAL modal's own open/close pair together
 * with the real helpers, proving the actual wiring, not just the generic
 * mechanism in isolation.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');

const SESSION_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');

/**
 * A focusable control: records focus on the shared fake document, reports
 * client rects only while rendered — mirrors
 * `test/wrap-auto-mode-ui.test.js#control`.
 * @param {object} doc
 * @param {string} name
 * @param {{disabled?: boolean, hidden?: boolean}} [opts]
 * @returns {object}
 */
function control(doc, name, opts = {}) {
  return {
    name, disabled: Boolean(opts.disabled), isConnected: true,
    getClientRects: () => (opts.hidden ? [] : [{}]),
    focus() { doc.activeElement = this; }
  };
}

/**
 * A hand-built `role="dialog"` modal: either the wrapper itself (an
 * `<aside>`-shaped drawer) or a `.modal-content`-shaped nested dialog,
 * holding `controls` and, optionally, a titled heading.
 * @param {object} doc
 * @param {object[]} controls - In DOM order, as `querySelectorAll` returns them.
 * @param {{nested?: boolean, title?: object, open?: boolean}} [opts]
 * @returns {object} The outer `modalEl` (what `document.getElementById` returns).
 */
function buildModal(doc, controls, opts = {}) {
  const classes = new Set(opts.open === false ? [] : ['open']);
  const dialogEl = {
    isDialog: true,
    attrs: {},
    matches: (sel) => sel === '[role="dialog"]',
    querySelector: (sel) => {
      if (sel.includes('.modal-title') && opts.title) return opts.title;
      return null;
    },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    setAttribute(name, v) { this.attrs[name] = String(v); },
    focus() { doc.activeElement = this; }
  };
  const outer = opts.nested
    ? {
        matches: () => false,
        querySelector: (sel) => (sel === '[role="dialog"]' ? dialogEl : null),
        querySelectorAll: () => controls.map((c) => (typeof c === 'function' ? c(doc) : c)),
        classList: { contains: (c) => classes.has(c), remove: (c) => classes.delete(c), add: (c) => classes.add(c) },
        contains: (el) => el === dialogEl || controls.includes(el) || el === outer
      }
    : Object.assign(dialogEl, {
        querySelectorAll: () => controls.map((c) => (typeof c === 'function' ? c(doc) : c)),
        classList: { contains: (c) => classes.has(c), remove: (c) => classes.delete(c), add: (c) => classes.add(c) },
        contains: (el) => el === dialogEl || controls.includes(el)
      });
  return { outer, dialogEl, isOpen: () => classes.has('open') };
}

describe('tcModalDialogEl / tcOpenModalDialog / tcCloseModalDialog (#3677)', () => {
  function loadHelpers(doc) {
    // Four direct, concatenated liftDeclaration calls, not an array
    // .map()/.join() -- scripts/public-behavior-guard.js's static
    // execution-proof tracing does not follow a value through that chain
    // (verified directly: the equivalent array form left this file's
    // session.js read classified unproven even though it genuinely
    // executes), so this spells out each lift explicitly instead.
    const src = liftDeclaration(SESSION_SRC, 'function tcModalFocusables(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function tcModalDialogEl(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function tcOpenModalDialog(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function tcCloseModalDialog(');
    return new Function('document', `${src}\nreturn { tcModalFocusables, tcModalDialogEl, tcOpenModalDialog, tcCloseModalDialog };`)(doc);
  }

  it('finds the dialog element itself when the modal wrapper IS the dialog (the <aside> drawers)', () => {
    const doc = { activeElement: null };
    const { outer, dialogEl } = buildModal(doc, [], { nested: false });
    const fns = loadHelpers(doc);
    assert.equal(fns.tcModalDialogEl(outer), dialogEl);
  });

  it('finds a nested .modal-content dialog when the wrapper itself is not the dialog (the .modal-backdrop modals)', () => {
    const doc = { activeElement: null };
    const { outer, dialogEl } = buildModal(doc, [], { nested: true });
    const fns = loadHelpers(doc);
    assert.equal(fns.tcModalDialogEl(outer), dialogEl);
  });

  it('on open: remembers the previously-focused element, labels the dialog from its heading, and focuses the dialog', () => {
    const doc = { activeElement: null };
    const trigger = control(doc, 'trigger');
    doc.activeElement = trigger;
    const title = { id: '', querySelector: () => null };
    const { outer, dialogEl } = buildModal(doc, [], { title });
    outer.id = 'myModal';
    const fns = loadHelpers(doc);
    fns.tcOpenModalDialog(outer);
    assert.equal(outer.tcReturnFocus, trigger, 'must remember what had focus before opening');
    assert.equal(title.id, 'myModalTitle', 'must assign the heading an id when it has none');
    assert.equal(dialogEl.attrs['aria-labelledby'], 'myModalTitle');
    assert.equal(dialogEl.attrs.tabindex, '-1');
    assert.equal(doc.activeElement, dialogEl, 'focus must move onto the dialog itself, never a control inside it');
  });

  it('on open: reuses an existing heading id rather than overwriting it, and leaves an existing tabindex alone', () => {
    const doc = { activeElement: null };
    const title = { id: 'alreadyNamed', querySelector: () => null };
    const { outer, dialogEl } = buildModal(doc, [], { title });
    dialogEl.attrs.tabindex = '0';
    const fns = loadHelpers(doc);
    fns.tcOpenModalDialog(outer);
    assert.equal(title.id, 'alreadyNamed');
    assert.equal(dialogEl.attrs['aria-labelledby'], 'alreadyNamed');
    assert.equal(dialogEl.attrs.tabindex, '0', 'an existing tabindex must not be clobbered');
  });

  it('on open: does nothing destructive when the modal has no heading at all (the aria-label fallback stays in the markup)', () => {
    const doc = { activeElement: null };
    const { outer, dialogEl } = buildModal(doc, [], {});
    const fns = loadHelpers(doc);
    assert.doesNotThrow(() => fns.tcOpenModalDialog(outer));
    assert.equal(dialogEl.attrs['aria-labelledby'], undefined);
  });

  it('on close: gives focus back to whatever opened it, and clears the remembered trigger', () => {
    const doc = { activeElement: null };
    const trigger = control(doc, 'trigger');
    const { outer } = buildModal(doc, []);
    outer.tcReturnFocus = trigger;
    const fns = loadHelpers(doc);
    fns.tcCloseModalDialog(outer);
    assert.equal(doc.activeElement, trigger);
    assert.equal(outer.tcReturnFocus, null);
  });

  it('on close: does nothing when the trigger is no longer on the page', () => {
    const doc = { activeElement: null };
    const trigger = { ...control(doc, 'trigger'), isConnected: false };
    const { outer } = buildModal(doc, []);
    outer.tcReturnFocus = trigger;
    const fns = loadHelpers(doc);
    doc.activeElement = 'unchanged';
    fns.tcCloseModalDialog(outer);
    assert.equal(doc.activeElement, 'unchanged');
  });

  it('tcModalFocusables excludes disabled and hidden (no client rects) controls', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a');
    const b = control(doc, 'b', { disabled: true });
    const c = control(doc, 'c', { hidden: true });
    const { outer } = buildModal(doc, [a, b, c]);
    const fns = loadHelpers(doc);
    assert.deepEqual(fns.tcModalFocusables(outer), [a]);
  });
});

describe('onModalDialogKeydown (#3677) — the shared Tab/Escape dispatcher', () => {
  /**
   * The real `onModalDialogKeydown`, with a test-built `TC_MODAL_DIALOGS`
   * injected in place of the real one (which references 8 real close
   * functions this file has no reason to lift).
   * @param {object} doc
   * @param {Array<{id: string, close: (Function|null)}>} registry
   * @returns {(e: object) => void}
   */
  function loadKeydown(doc, registry) {
    const src = liftDeclaration(SESSION_SRC, 'function onModalDialogKeydown(');
    return new Function('document', 'TC_MODAL_DIALOGS', 'tcModalFocusables',
      `${src}\nreturn onModalDialogKeydown;`
    )(doc, registry, (modalEl) => modalEl.querySelectorAll().filter((el) => !el.disabled && el.getClientRects().length > 0));
  }

  const press = (fn, key, shiftKey = false) => {
    const e = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
    fn(e);
    return e;
  };

  it('ignores a key that is neither Tab nor Escape', () => {
    const doc = { activeElement: null };
    const keydown = loadKeydown(doc, []);
    assert.doesNotThrow(() => press(keydown, 'a'));
  });

  it('Tab cycles forward through the open modal\'s own controls, wrapping from the last back to the first', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b'); const c = control(doc, 'c');
    const { outer, dialogEl } = buildModal(doc, [a, b, c]);
    doc.getElementById = (id) => (id === 'm' ? outer : null);
    doc.activeElement = dialogEl;
    const keydown = loadKeydown(doc, [{ id: 'm', close: () => {} }]);
    press(keydown, 'Tab');
    assert.equal(doc.activeElement, a);
    press(keydown, 'Tab');
    assert.equal(doc.activeElement, b);
    press(keydown, 'Tab');
    assert.equal(doc.activeElement, c);
    press(keydown, 'Tab');
    assert.equal(doc.activeElement, a, 'Tab from the last control wraps to the first');
  });

  it('Shift+Tab cycles backward, wrapping from the first to the last', () => {
    const doc = { activeElement: null };
    const a = control(doc, 'a'); const b = control(doc, 'b');
    const { outer } = buildModal(doc, [a, b]);
    doc.getElementById = (id) => (id === 'm' ? outer : null);
    doc.activeElement = a;
    const keydown = loadKeydown(doc, [{ id: 'm', close: () => {} }]);
    press(keydown, 'Tab', true);
    assert.equal(doc.activeElement, b, 'Shift+Tab from the first control wraps to the last');
  });

  it('Escape calls the registered close function and prevents the default', () => {
    const doc = { activeElement: null };
    const { outer, dialogEl } = buildModal(doc, []);
    doc.getElementById = (id) => (id === 'm' ? outer : null);
    doc.activeElement = dialogEl;
    let closed = false;
    const keydown = loadKeydown(doc, [{ id: 'm', close: () => { closed = true; } }]);
    const e = press(keydown, 'Escape');
    assert.equal(closed, true);
    assert.equal(e.prevented, true);
  });

  it('Escape does nothing for a dialog registered with no close function (the engineFailoverModal-shaped exception)', () => {
    const doc = { activeElement: null };
    const { outer, dialogEl } = buildModal(doc, []);
    doc.getElementById = (id) => (id === 'm' ? outer : null);
    doc.activeElement = dialogEl;
    const keydown = loadKeydown(doc, [{ id: 'm', close: null }]);
    const e = press(keydown, 'Escape');
    assert.equal(e.prevented, false, 'must not even preventDefault when it is not closable by Escape');
  });

  it('only the modal that actually contains focus responds — a different, merely-open modal earlier in the registry is left alone', () => {
    const doc = { activeElement: null };
    const aControls = [control(doc, 'a1')];
    const bControls = [control(doc, 'b1')];
    const modalA = buildModal(doc, aControls);
    const modalB = buildModal(doc, bControls);
    doc.getElementById = (id) => ({ modalA: modalA.outer, modalB: modalB.outer }[id]);
    // Focus is inside modalB, even though modalA is ALSO open and sits first
    // in the registry.
    doc.activeElement = bControls[0];
    let closedA = false; let closedB = false;
    const keydown = loadKeydown(doc, [
      { id: 'modalA', close: () => { closedA = true; } },
      { id: 'modalB', close: () => { closedB = true; } }
    ]);
    press(keydown, 'Escape');
    assert.equal(closedA, false, 'modalA does not contain focus and must not be closed');
    assert.equal(closedB, true, 'modalB contains focus and is the one Escape must close');
  });

  it('a registry entry for a modal that is not actually open (or does not exist) is skipped without throwing', () => {
    const doc = { activeElement: null };
    const keydown = loadKeydown(doc, [{ id: 'nonexistent', close: () => {} }]);
    doc.getElementById = () => null;
    assert.doesNotThrow(() => press(keydown, 'Escape'));
  });
});

describe('real modal wiring (#3677 integration) — killModal (.modal-backdrop) and masterDrawer (<aside>)', () => {
  it('openKillModal/closeKillModal call the real tcOpenModalDialog/tcCloseModalDialog', () => {
    const doc = { activeElement: null };
    const trigger = control(doc, 'killBtn');
    doc.activeElement = trigger;
    const title = { id: '', querySelector: () => null };
    const { outer: killModalEl, dialogEl } = buildModal(doc, [], { nested: true, title });
    killModalEl.id = 'killModal';
    const killText = { innerHTML: '' };
    const killError = { classList: { add() {}, remove() {} } };
    const killPassword = { value: '' };
    const pwGroup = { classList: { add() {}, remove() {} } };
    const elements = { killModal: killModalEl, killText, killError, killPassword, killPasswordGroup: pwGroup };
    doc.getElementById = (id) => elements[id] || null;
    const esc = (v) => String(v);
    const sessionState = { session: { sessionMode: 'tmux' }, config: {} };
    const src = liftDeclaration(SESSION_SRC, 'function tcModalDialogEl(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function tcOpenModalDialog(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function tcCloseModalDialog(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function openKillModal(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function closeKillModal(');
    const fns = new Function('document', 'esc', 'sessionState', 'projectName',
      `${src}\nreturn { openKillModal, closeKillModal };`
    )(doc, esc, sessionState, 'proj-1');
    fns.openKillModal();
    assert.equal(killModalEl.tcReturnFocus, trigger, 'opening must remember the trigger');
    assert.equal(doc.activeElement, dialogEl, 'opening must focus the dialog');
    fns.closeKillModal();
    assert.equal(doc.activeElement, trigger, 'closing must restore focus to the trigger');
  });

  it('openMasterDrawer/closeMasterDrawer call the real tcOpenModalDialog/tcCloseModalDialog', () => {
    const doc = { activeElement: null };
    const trigger = control(doc, 'masterBtn');
    doc.activeElement = trigger;
    const { outer: masterDrawerEl } = buildModal(doc, [], { nested: false });
    masterDrawerEl.id = 'masterDrawer';
    const masterBackdrop = { classList: { add() {}, remove() {} } };
    const masterBtn = { setAttribute() {} };
    const elements = { masterDrawer: masterDrawerEl, masterBackdrop, masterBtn };
    doc.getElementById = (id) => elements[id] || null;
    const sessionState = {};
    const src = liftDeclaration(SESSION_SRC, 'function tcModalDialogEl(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function tcOpenModalDialog(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function tcCloseModalDialog(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function openMasterDrawer(')
      + '\n\n' + liftDeclaration(SESSION_SRC, 'function closeMasterDrawer(');
    const fns = new Function('document', 'sessionState', 'ensureMasterDrawerAttached',
      `${src}\nreturn { openMasterDrawer, closeMasterDrawer };`
    )(doc, sessionState, () => {});
    fns.openMasterDrawer();
    assert.equal(masterDrawerEl.tcReturnFocus, trigger);
    assert.equal(doc.activeElement, masterDrawerEl, 'the <aside> itself is the dialog, so it is what gets focused');
    fns.closeMasterDrawer();
    assert.equal(doc.activeElement, trigger);
  });
});
