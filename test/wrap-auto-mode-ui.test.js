'use strict';

/*
 * The session page's automated-wrap controls (#3282), EXECUTED.
 *
 * Two surfaces, both lifted out of the real `public/session.js` and run against
 * the shared mini-DOM with the real drawer helpers:
 * - The wrap modal's Advanced manual box: inserted once, reset to automated on
 *   every open, and the Wrap button says which mode it will run.
 * - Include all / Leave all under the uncommitted-file list: they answer only
 *   the eligible files still unanswered, leave a credential match, an upstream
 *   flag, a keep-local recommendation and a disabled row to the operator, say
 *   which files they left and why, never retry on their own, and are real
 *   buttons, so the keyboard reaches them.
 *
 * What the POST carries (`options.auto` once, replayed on Retry, adopted after
 * a reload) is executed in `test/wrap-run-session-wiring.test.js`, and the pure
 * planning helpers in `test/wrap-drawer.test.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

const PUBLIC = path.join(__dirname, '..', 'public');
const SESSION_SRC = fs.readFileSync(path.join(PUBLIC, 'session.js'), 'utf8');

/**
 * The real drawer helpers, evaluated in their own sandbox.
 * @returns {object}
 */
function drawerHelpers() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'wrap-drawer.js'), 'utf8'), sandbox);
  return sandbox.window.tcWrapDrawerHelpers;
}

/**
 * Give a mini-DOM element the one `insertAdjacentElement` position the modal
 * uses, registering any ids it brings so `getElementById` finds them.
 * @param {object} doc - Mini-DOM document.
 * @param {object} el - Element to extend.
 * @param {object[]} inserted - Records each inserted element.
 */
function allowInsertBefore(doc, el, inserted) {
  el.insertAdjacentElement = (where, node) => {
    assert.equal(where, 'beforebegin');
    inserted.push(node);
    const walk = (n) => { if (n && n.id) doc._register(n); (n.childNodes || []).forEach(walk); };
    walk(node);
    return node;
  };
}

describe('wrap modal: Advanced manual (#3282)', () => {
  /**
   * A modal the size `openWrapModal` reads, with the Wrap button inside an actions row.
   * @returns {{open: Function, ids: object, inserted: object[]}}
   */
  function modal() {
    const { doc, ids } = makeDocument([
      'wrapText', 'wrapError', 'wrapPassword', 'wrapBumpLevel', 'wrapRelease', 'wrapKeepRunning',
      'wrapReleaseGroup', 'wrapReleaseOff', 'wrapBumpGroup', 'wrapPasswordGroup', 'wrapModal'
    ]);
    const actions = doc.createElement('div');
    const confirmBtn = doc.createElement('button');
    confirmBtn.id = 'wrapConfirmBtn';
    confirmBtn.textContent = 'Wrap';
    actions.appendChild(confirmBtn);
    doc._register(confirmBtn);
    const inserted = [];
    allowInsertBefore(doc, confirmBtn, inserted);
    allowInsertBefore(doc, actions, inserted);
    const open = new Function('document', 'sessionState', 'esc', 'projectName',
      'showWrapModalStranded', 'syncWrapReleaseControls', 'refreshWrapReleaseMode',
      `${liftDeclaration(SESSION_SRC, 'function openWrapModal(')}\nreturn openWrapModal;`
    )(doc, { project: {}, config: {} }, (s) => s, 'proj-1', () => {}, () => {}, async () => false);
    return { open, ids: new Proxy({}, { get: (_t, id) => doc.getElementById(id) }), inserted, confirmBtn };
  }

  it('opens automated: the box is unticked, labelled, and the button says so', () => {
    const m = modal();
    m.open();
    const box = m.ids.wrapAdvancedManual;
    assert.ok(box, 'the Advanced manual box is on the dialog');
    assert.equal(box.type, 'checkbox');
    assert.equal(box.checked, false);
    assert.match(box.parentNode.text, /Advanced manual: use the step-by-step wrap/);
    assert.equal(box.getAttribute('aria-describedby'), 'wrapModeHint');
    const hint = m.ids.wrapModeHint.textContent;
    assert.match(hint, /credential match/, 'the hint says what still asks');
    // Arc C1: manual drops only the automated mode. Keep the session running
    // still keeps already-uncommitted files local (#2076), and the dialog must
    // say so rather than promise every choice becomes the operator's.
    assert.match(hint, /Keep the session running ticked, those files are still kept local/);
    assert.doesNotMatch(`${box.parentNode.text} ${hint}`, /every routine choice/);
    assert.equal(m.confirmBtn.textContent, 'Wrap (Automated)');
  });

  it('ticking it relabels the button, and the next open resets it to automated', () => {
    const m = modal();
    m.open();
    const box = m.ids.wrapAdvancedManual;
    box.checked = true;
    box.dispatch('change');
    assert.equal(m.confirmBtn.textContent, 'Wrap (manual)');
    box.checked = false;
    box.dispatch('change');
    assert.equal(m.confirmBtn.textContent, 'Wrap (Automated)');

    box.checked = true;
    box.dispatch('change');
    m.open();
    assert.equal(box.checked, false, 'a manual tick from a cancelled wrap does not carry into the next one');
    assert.equal(m.confirmBtn.textContent, 'Wrap (Automated)');
  });

  it('is inserted once, however often the dialog opens', () => {
    const m = modal();
    m.open();
    m.open();
    m.open();
    const modes = m.inserted.filter((n) => n.classList.contains('wrap-modal-mode'));
    assert.equal(modes.length, 1);
  });

  it('does not relabel a button that is mid-wrap', () => {
    const m = modal();
    m.open();
    m.confirmBtn.disabled = true;
    m.confirmBtn.textContent = 'Wrapping…';
    m.ids.wrapAdvancedManual.checked = true;
    m.ids.wrapAdvancedManual.dispatch('change');
    assert.equal(m.confirmBtn.textContent, 'Wrapping…');
  });
});

describe('uncommitted files: Include all / Leave all (#3282)', () => {
  const H = drawerHelpers();
  const LIFTED = [
    'function renderPathDecisionWidget(', 'function appendPathSafetyControls(', 'function buildPathBulkControls(',
    'function pathRowControls(', 'function pathBulkPlan(', 'function syncPathBulkControls(',
    'function refreshPathManifest(', 'function checkedPathDecisions(', 'function renderManifest(',
    'function buildKeepLocalControls('
  ];

  /**
   * Render the real widget for `paths` and hand back its controls.
   * @param {Array<object>} paths - `widget.paths` entries.
   * @returns {{root: object, row: Function, radio: Function, bulk: Function, status: object, retries: number}}
   */
  function render(paths) {
    const { doc } = makeDocument([]);
    const state = { retries: 0 };
    const retryWrap = () => { state.retries += 1; return Promise.resolve(); };
    const build = new Function('document', 'window', 'retryWrap',
      `${LIFTED.map((d) => liftDeclaration(SESSION_SRC, d)).join('\n\n')}\nreturn renderPathDecisionWidget;`
    )(doc, { tcWrapDrawerHelpers: H }, retryWrap);
    const widget = {
      kind: 'path-decisions', optionsKey: 'pathDecisions',
      paths: paths.map((p) => ({ why: '', deleted: false, secret: false, recommendation: null, recommendationWhy: '', upstreamVerdict: 'none', provenanceChanged: false, ...p })),
      splitRenames: [], manifest: null, protectedPaths: [], refusedIncludes: [], ignoreSuggestions: [],
      provenanceHeadline: '', alreadyUpstream: []
    };
    const root = build(widget);
    const rows = root.querySelectorAll('.wrap-decision-pathrow');
    const row = (p) => rows.find((r) => r.querySelectorAll('input').some((i) => i.dataset.path === p));
    return {
      root,
      row,
      radio: (p, v) => row(p).querySelectorAll('input').find((i) => i.value === v),
      answer: (p) => { const hit = row(p).querySelectorAll('input').find((i) => i.checked); return hit ? hit.value : null; },
      bulk: (v) => root.querySelectorAll('.wrap-decision-bulk-btn').find((b) => b.dataset.bulk === v),
      status: root.querySelector('.wrap-decision-bulk-status'),
      get retries() { return state.retries; }
    };
  }

  const MIXED = [
    { path: 'plain.md' },
    { path: 'creds.env', secret: true },
    { path: 'theirs.md', upstreamVerdict: 'upstream-owns' },
    { path: 'local.md', recommendation: 'leave' },
    { path: 'mine.md' }
  ];

  it('offers two real, labelled buttons in a group, with a live status line', () => {
    const w = render(MIXED);
    const bar = w.root.querySelector('.wrap-decision-bulk');
    assert.equal(bar.getAttribute('role'), 'group');
    assert.match(bar.getAttribute('aria-label'), /every eligible file/);
    for (const [v, label] of [['include', 'Include all'], ['leave', 'Leave all']]) {
      const b = w.bulk(v);
      assert.equal(b.tagName, 'BUTTON', 'a real button, so Tab and Enter reach it');
      assert.equal(b.type, 'button');
      assert.equal(b.textContent, label);
      assert.equal(b.disabled, false);
      assert.equal(b.getAttribute('aria-describedby'), w.status.id);
    }
    assert.equal(w.status.getAttribute('aria-live'), 'polite');
  });

  it('Include all answers only the eligible unanswered files, keeps a manual answer, and says what it left', () => {
    const w = render(MIXED);
    w.radio('mine.md', 'leave').checked = true;
    const basis = w.radio('plain.md', 'include').dataset.basis;
    w.bulk('include').dispatch('click');
    assert.equal(w.answer('plain.md'), 'include');
    assert.equal(w.answer('mine.md'), 'leave', 'the operator\'s own Leave stands');
    for (const p of ['creds.env', 'theirs.md', 'local.md']) assert.equal(w.answer(p), null, `${p} is left for the operator`);
    assert.equal(w.radio('plain.md', 'include').dataset.basis, basis, 'the upstream basis the answer echoes is untouched');
    assert.match(w.status.textContent, /creds\.env \(matched a credential rule\)/);
    assert.match(w.status.textContent, /theirs\.md/);
    assert.match(w.status.textContent, /local\.md/);
    assert.equal(w.retries, 0, 'a bulk answer never retries on its own');
  });

  it('Leave all then answers the rest, the credential match included, without overturning an Include', () => {
    const w = render(MIXED);
    w.bulk('include').dispatch('click');
    w.bulk('leave').dispatch('click');
    for (const p of ['plain.md', 'mine.md']) assert.equal(w.answer(p), 'include', `${p} keeps its Include`);
    for (const p of ['creds.env', 'theirs.md', 'local.md']) assert.equal(w.answer(p), 'leave');
    assert.equal(w.bulk('include').disabled, true, 'nothing left to answer');
    assert.equal(w.bulk('leave').disabled, true);
  });

  it('never touches a row whose controls are disabled', () => {
    const w = render(MIXED);
    for (const i of w.row('plain.md').querySelectorAll('input')) i.disabled = true;
    w.bulk('leave').dispatch('click');
    assert.equal(w.answer('plain.md'), null);
    assert.match(w.status.textContent, /plain\.md \(cannot be changed right now\)/);
  });

  it('keeps Include all focusable and explains when only ineligible files remain', () => {
    const w = render([{ path: 'creds.env', secret: true }]);
    assert.equal(w.bulk('include').disabled, false, 'a greyed-out button would hide the refusal');
    w.bulk('include').dispatch('click');
    assert.equal(w.answer('creds.env'), null);
    assert.match(w.status.textContent, /^No file was set to Include\. Not set, choose yourself: creds\.env/);
  });

  it('re-syncs as the operator answers row by row', () => {
    const w = render([{ path: 'a.md' }]);
    assert.equal(w.bulk('leave').disabled, false);
    w.radio('a.md', 'include').checked = true;
    w.radio('a.md', 'include').dispatch('change');
    assert.equal(w.bulk('leave').disabled, true);
    assert.equal(w.bulk('include').disabled, true);
  });

  it('shows no bulk row when there is no file to answer', () => {
    const { doc } = makeDocument([]);
    const build = new Function('document', 'window', 'retryWrap',
      `${LIFTED.map((d) => liftDeclaration(SESSION_SRC, d)).join('\n\n')}\nreturn renderPathDecisionWidget;`
    )(doc, { tcWrapDrawerHelpers: H }, () => Promise.resolve());
    const root = build({
      kind: 'path-decisions', optionsKey: 'pathDecisions', paths: [],
      splitRenames: [{ pair: 1, staged: ['new.md'], left: ['old.md'], reason: 'decision' }],
      manifest: null, protectedPaths: [], refusedIncludes: [], ignoreSuggestions: [], provenanceHeadline: '', alreadyUpstream: []
    });
    assert.equal(root.querySelector('.wrap-decision-bulk'), null);
  });
});

describe('wrap dialog keyboard (#3282, Rule #495 QA: aria-modal must hold for the keyboard)', () => {
  /**
   * A focusable control: records focus on the shared document, and reports
   * client rects only while rendered.
   * @param {object} doc - Shared fake document (`activeElement`).
   * @param {string} name - Label for assertion messages.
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
   * The real keyboard functions, lifted, against a dialog holding `controls`.
   * @param {object[]} controls - In DOM order, as `querySelectorAll` returns them.
   * @param {{starting?: boolean}} [opts]
   * @returns {{doc: object, modal: object, dialog: object, press: Function, trigger: object}}
   */
  function dialog(controls, opts = {}) {
    const doc = { activeElement: null };
    const classes = new Set(['open']);
    const dialogEl = { focus() { doc.activeElement = this; }, setAttribute() {} };
    const modal = {
      inert: false,
      classList: { contains: (c) => classes.has(c), remove: (c) => classes.delete(c), add: (c) => classes.add(c) },
      querySelector: () => dialogEl,
      querySelectorAll: () => controls.map((c) => (typeof c === 'function' ? c(doc) : c))
    };
    doc.getElementById = (id) => (id === 'wrapModal' ? modal : null);
    const trigger = control(doc, 'trigger');
    const fns = new Function('document', 'wrapStartInFlight',
      ['function closeWrapModal(', 'function wrapModalFocusables(', 'function onWrapModalKeydown(']
        .map((d) => liftDeclaration(SESSION_SRC, d)).join('\n\n')
      + '\nreturn { closeWrapModal, onWrapModalKeydown };'
    )(doc, () => opts.starting === true);
    modal.tcWrapReturnFocus = trigger;
    doc.activeElement = dialogEl;
    const press = (key, shiftKey = false) => {
      const e = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
      fns.onWrapModalKeydown(e);
      return e;
    };
    return { doc, modal, dialog: dialogEl, press, trigger, isOpen: () => classes.has('open') };
  }

  it('Tab moves from the dialog to its first control and wraps from the last back to the first', () => {
    const d = dialog([]);
    const a = control(d.doc, 'release'); const b = control(d.doc, 'keep'); const c = control(d.doc, 'wrap');
    d.modal.querySelectorAll = () => [a, b, c];
    assert.equal(d.press('Tab').prevented, true, 'the browser never moves focus behind the dialog');
    assert.equal(d.doc.activeElement, a);
    d.press('Tab'); d.press('Tab');
    assert.equal(d.doc.activeElement, c);
    d.press('Tab');
    assert.equal(d.doc.activeElement, a, 'past the last control, back to the first');
  });

  it('Shift+Tab wraps from the first control, or from the dialog itself, to the last', () => {
    const d = dialog([]);
    const a = control(d.doc, 'release'); const c = control(d.doc, 'wrap');
    d.modal.querySelectorAll = () => [a, c];
    d.press('Tab', true);
    assert.equal(d.doc.activeElement, c, 'from the dialog container');
    d.press('Tab', true);
    assert.equal(d.doc.activeElement, a);
    d.press('Tab', true);
    assert.equal(d.doc.activeElement, c, 'before the first control, round to the last');
  });

  it('skips disabled and hidden controls, and pulls focus back in from outside', () => {
    const d = dialog([]);
    const off = control(d.doc, 'disabled', { disabled: true });
    const hidden = control(d.doc, 'bump (hidden)', { hidden: true });
    const keep = control(d.doc, 'keep'); const wrap = control(d.doc, 'wrap');
    d.modal.querySelectorAll = () => [off, hidden, keep, wrap];
    d.doc.activeElement = control(d.doc, 'Kill button behind the dialog');
    d.press('Tab');
    assert.equal(d.doc.activeElement, keep);
    d.press('Tab');
    assert.equal(d.doc.activeElement, wrap);
    d.press('Tab');
    assert.equal(d.doc.activeElement, keep, 'never the disabled or hidden ones');
  });

  it('Escape closes the dialog and hands focus back to what opened it', () => {
    const d = dialog([]);
    const e = d.press('Escape');
    assert.equal(e.prevented, true);
    assert.equal(d.isOpen(), false);
    assert.equal(d.modal.inert, true, 'closed means inert: its controls leave the Tab order (BROWSER-4 M1)');
    assert.equal(d.doc.activeElement, d.trigger);
    assert.equal(d.modal.tcWrapReturnFocus, null, 'the remembered trigger is let go');
  });

  it('Escape cannot dismiss a wrap that is starting', () => {
    const d = dialog([], { starting: true });
    d.press('Escape');
    assert.equal(d.isOpen(), true, 'closeWrapModal still refuses while the POST is out');
    assert.equal(d.modal.inert, false, 'a refused close leaves the dialog live');
  });

  it('a closed dialog answers no key', () => {
    const d = dialog([]);
    d.modal.classList.remove('open');
    assert.equal(d.press('Tab').prevented, false);
    assert.equal(d.press('Escape').prevented, false);
  });

  it('opening moves focus onto the dialog itself and remembers the trigger', () => {
    const { doc, ids } = makeDocument([
      'wrapText', 'wrapError', 'wrapPassword', 'wrapBumpLevel', 'wrapRelease', 'wrapKeepRunning',
      'wrapReleaseGroup', 'wrapReleaseOff', 'wrapBumpGroup', 'wrapPasswordGroup', 'wrapConfirmBtn', 'wrapModal',
      'wrapReviewFiles'
    ]);
    const attrs = {};
    const title = { id: '' };
    const dialogEl = {
      setAttribute: (k, v) => { attrs[k] = v; }, focus() { doc.activeElement = this; },
      querySelector: (sel) => (sel === '.modal-title' ? title : null)
    };
    ids.wrapModal.querySelector = (sel) => (sel === '.modal-content' ? dialogEl : null);
    const trigger = { name: 'Wrap button' };
    doc.activeElement = trigger;
    new Function('document', 'sessionState', 'esc', 'projectName',
      'showWrapModalStranded', 'syncWrapReleaseControls', 'refreshWrapReleaseMode',
      `${liftDeclaration(SESSION_SRC, 'function openWrapModal(')}\nopenWrapModal();`
    )(doc, { project: {}, config: {} }, (s) => s, 'proj-1', () => {}, () => {}, async () => false);
    assert.equal(doc.activeElement, dialogEl, 'focus is inside the dialog, not on the page behind it');
    assert.equal(attrs.tabindex, '-1', 'the dialog takes focus without joining the Tab order');
    assert.equal(title.id, 'wrapModalTitle');
    assert.equal(attrs['aria-labelledby'], 'wrapModalTitle', 'focus lands on a dialog named by its visible heading');
    assert.equal(ids.wrapModal.tcWrapReturnFocus, trigger);
    assert.ok(ids.wrapModal.classList.contains('open'));
    assert.equal(ids.wrapModal.inert, false, 'opening makes the dialog live before focus moves into it');
  });

  it('is bound once at page start, on the document', () => {
    assert.match(SESSION_SRC, /document\.addEventListener\('keydown', onWrapModalKeydown\)/);
    assert.equal(SESSION_SRC.split("addEventListener('keydown', onWrapModalKeydown)").length - 1, 1);
  });
});

describe('dismissing the dialog while Wrap is pending (#3282, PRR-B M1)', () => {
  /**
   * The real confirm, in-flight test, close and keyboard paths, with the
   * release-mode re-read held open until the test resolves it.
   * @param {{throwOnPassword?: boolean}} [opts]
   * @returns {object} Handles: `confirm()`, `resolveRefresh(changed)`, `escape()`, `cancel()`, `backdrop()`, state readers
   */
  function harness(opts = {}) {
    const els = {};
    const el = (id) => (els[id] || (els[id] = {
      disabled: false, value: '', checked: false, textContent: 'Wrap (Automated)',
      classList: (() => { const c = new Set(); return { add: (x) => c.add(x), remove: (x) => c.delete(x), contains: (x) => c.has(x) }; })(),
      querySelector: () => null, querySelectorAll: () => []
    }));
    if (opts.throwOnPassword) els.wrapPassword = { get value() { throw new Error('field gone'); } };
    el('wrapModal').classList.add('open');
    els.wrapModal.inert = false;
    el('wrapReleaseGroup').classList.add('hidden');
    const doc = { getElementById: el, activeElement: null };
    const state = { phase: 'idle', posts: [] };
    let releaseRefresh;
    const fns = new Function('document', 'window', 'wrapRunState', 'dispatchWrapRun', 'wrapModalNeedsStrandedConfirm',
      'refreshWrapReleaseMode', 'sessionState', 'tcStrandedKeys', 'wrapModalStrandedItems', 'postWrap',
      'showWrapModalStranded', 'lastRefusedStrandedItems',
      ['function wrapStartInFlight(', 'function closeWrapModal(', 'function wrapModalFocusables(',
        'function onWrapModalKeydown(', 'async function confirmWrap(']
        .map((d) => liftDeclaration(SESSION_SRC, d)).join('\n\n')
      + '\nreturn { wrapStartInFlight, closeWrapModal, onWrapModalKeydown, confirmWrap };'
    )(doc, { tcWrapRunController: { isBusy: (s) => s.phase !== 'idle' }, tcWrapDrawerHelpers: drawerHelpers() },
      () => ({ phase: state.phase }),
      (signal) => { if (signal.type === 'start') state.phase = 'starting'; },
      () => false,
      () => new Promise((resolve) => { releaseRefresh = resolve; }),
      { project: { releaseMode: 'operator' } }, () => [], null,
      async (body) => { state.posts.push(body); return true; },
      () => {}, null);
    const key = (k) => fns.onWrapModalKeydown({ key: k, shiftKey: false, preventDefault() {} });
    return {
      confirm: () => fns.confirmWrap(),
      resolveRefresh: async (changed) => { releaseRefresh(changed); await new Promise((r) => setImmediate(r)); },
      escape: () => key('Escape'),
      cancel: () => fns.closeWrapModal({ type: 'click' }),
      backdrop: () => fns.closeWrapModal(),
      inFlight: () => fns.wrapStartInFlight(),
      open: () => els.wrapModal.classList.contains('open'),
      pending: () => els.wrapModal.tcWrapConfirmPending,
      inert: () => els.wrapModal.inert,
      button: () => els.wrapConfirmBtn,
      cancelButton: () => els.wrapCancelBtn,
      state
    };
  }

  for (const [how, dismiss] of [['Escape', 'escape'], ['Cancel', 'cancel'], ['the backdrop', 'backdrop']]) {
    it(`${how} during the release-mode re-read leaves the dialog open, and the one POST follows the operator's Wrap`, async () => {
      const h = harness();
      const run = h.confirm();
      assert.equal(h.inFlight(), true, 'the pending confirm counts as in flight before any await returns');
      assert.equal(h.button().disabled, true, 'Wrap is taken');
      assert.equal(h.cancelButton().disabled, true, 'Cancel does not look actionable while it would be refused');
      h[dismiss]();
      assert.equal(h.open(), true, `${how} cannot close a dialog whose Wrap may still POST`);
      assert.equal(h.inert(), false, 'and the refused close leaves it live');
      assert.equal(h.state.posts.length, 0);
      await h.resolveRefresh(false);
      await run;
      assert.equal(h.state.posts.length, 1, 'exactly one POST, which the operator saw coming');
      assert.equal(h.pending(), false, 'pending handed to the controller at the start');
      assert.equal(h.open(), false, 'the POST closes the dialog (closeWrapModal(true))');
      assert.equal(h.inert(), true, 'and the forced close leaves it inert, out of the Tab order (BROWSER-4 M1)');
    });
  }

  it('the start hands the dialog to the controller: still in flight, no longer pending', async () => {
    const h = harness();
    const run = h.confirm();
    await h.resolveRefresh(false);
    await run;
    assert.equal(h.state.phase, 'starting');
    assert.equal(h.inFlight(), true);
    assert.equal(h.pending(), false);
  });

  it('a changed release mode ends the confirm: nothing pending, button back, and Escape closes again', async () => {
    const h = harness();
    const run = h.confirm();
    await h.resolveRefresh(true);
    await run;
    assert.equal(h.state.posts.length, 0);
    assert.equal(h.pending(), false);
    assert.equal(h.button().disabled, false);
    assert.equal(h.cancelButton().disabled, false, 'Cancel is back too');
    assert.equal(h.open(), true, 'the dialog stays up to show the new mode');
    assert.equal(h.inFlight(), false);
    h.escape();
    assert.equal(h.open(), false, 'with nothing in flight, Escape closes the dialog');
  });

  it('a throw before the start clears the pending mark and releases the button', async () => {
    const h = harness({ throwOnPassword: true });
    const rejected = assert.rejects(h.confirm(), /field gone/);
    await h.resolveRefresh(false);
    await rejected;
    assert.equal(h.state.posts.length, 0);
    assert.equal(h.pending(), false);
    assert.equal(h.button().disabled, false);
    assert.equal(h.cancelButton().disabled, false);
    assert.equal(h.open(), true, 'nothing closed the dialog behind the operator');
    h.cancel();
    assert.equal(h.open(), false, 'Cancel works again');
  });
});

describe('closed wrap dialog leaves the Tab order (#3282, BROWSER-4 M1)', () => {
  const SESSION_HTML = fs.readFileSync(path.join(PUBLIC, 'session.html'), 'utf8');

  /**
   * Sequential focus order the way HTML defines it for what this test needs:
   * document order, enabled focusable elements only, skipping any element
   * with an inert ancestor (or that is inert itself).
   * @param {object} root - A mini-DOM subtree.
   * @returns {object[]}
   */
  function tabOrder(root) {
    const out = [];
    const walk = (node, inInert) => {
      const inert = inInert || node.inert === true;
      if (!inert && ['BUTTON', 'SELECT', 'INPUT'].includes(node.tagName) && !node.disabled) out.push(node);
      (node.childNodes || []).forEach((c) => walk(c, inert));
    };
    walk(root, false);
    return out;
  }

  it('the dialog\'s controls, the Release select included, live inside #wrapModal', () => {
    const start = SESSION_HTML.indexOf('id="wrapModal"');
    const end = SESSION_HTML.indexOf('Wrap Pipeline Drawer', start);
    assert.ok(start !== -1 && end > start);
    const markup = SESSION_HTML.slice(start, end);
    for (const id of ['wrapRelease', 'wrapBumpLevel', 'wrapKeepRunning', 'wrapPassword', 'wrapCancelBtn', 'wrapConfirmBtn']) {
      assert.ok(markup.includes(`id="${id}"`), `${id} is a #wrapModal descendant`);
    }
  });

  it('Tab from the drawer skips a closed dialog and reaches it again once it opens', () => {
    const { doc } = makeDocument([]);
    const mk = (tag, name) => { const e = doc.createElement(tag); e.name = name; return e; };
    const drawer = mk('aside', 'wrapDrawer');
    const retry = drawer.appendChild(mk('button', 'drawer Retry'));
    const modal = mk('div', 'wrapModal');
    modal.inert = false;
    modal.classList.add('open');
    const release = modal.appendChild(mk('select', 'wrapRelease'));
    modal.appendChild(mk('button', 'wrapConfirmBtn'));
    const terminal = mk('button', 'terminal toolbar');
    doc.body.appendChild(drawer); doc.body.appendChild(modal); doc.body.appendChild(terminal);
    doc.getElementById = (id) => (id === 'wrapModal' ? modal : null);

    const close = new Function('document', 'wrapStartInFlight',
      `${liftDeclaration(SESSION_SRC, 'function closeWrapModal(')}\nreturn closeWrapModal;`
    )(doc, () => false);
    close(true);                                  // the POST's own close, as in the tested transition
    const order = tabOrder(doc.body);
    const next = order[order.indexOf(retry) + 1];
    assert.equal(next, terminal, 'from the drawer, Tab goes on to the page, never into the transparent dialog');
    assert.ok(!order.includes(release), 'the closed dialog\'s Release select is not focusable');

    modal.inert = false;                          // what openWrapModal does before adding .open
    assert.ok(tabOrder(doc.body).includes(release), 'an open dialog is reachable again');
  });

  it('page start makes the closed dialog inert, once', () => {
    assert.equal(SESSION_SRC.split("$('wrapModal').inert = true;").length - 1, 1);
  });
});
