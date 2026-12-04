'use strict';

/*
 * #696 — the blocked-step "Skip & note" affordance's action button.
 *
 * When a wrap step blocks and offers a "skip this step" checkbox, ticking it and
 * clicking the action button skips-and-continues (retryWrap threads the skip
 * through and re-runs the pipeline past the step). The button, however, is a
 * static "Retry", so the operator has no signal the action will proceed rather
 * than re-attempt. This pins the honest relabel.
 *
 * `syncRetryLabel` is lifted (test/helpers/lift.js) and run against the real
 * mini-dom (test/_mini-dom.js) for `wrapDrawerRetryBtn`/`wrapDrawerDecision`,
 * so these assertions read the button's actual resulting textContent/class —
 * including the `window.tcWrapDrawerHelpers.retryLabel` delegation path the
 * source always takes in production, which a source-text match on the
 * fallback ternary's two string literals never exercised. `decisionEl`'s
 * `querySelector` is a capturing stub rather than the mini-dom's (which has
 * no CSS attribute-selector support) — isolating exactly what the real
 * selector string is asked for, not re-implementing a selector engine.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration, liftBody } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('wrap drawer — Skip & continue relabel (#696)', () => {
  let src;
  before(() => {
    src = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');
  });

  /**
   * Run the real `syncRetryLabel` and return what it left on the button, the
   * selector string(s) it queried for, and whether it delegated to the
   * tcWrapDrawerHelpers retryLabel/handbackView helpers.
   * @param {{skipChecked?: boolean, helpers?: object|null, runPhase?: string}} opts
   */
  function sync({ skipChecked = false, helpers, runPhase = 'running' } = {}) {
    const { doc, ids } = makeDocument(['wrapDrawerRetryBtn', 'wrapDrawerDecision']);
    ids.wrapDrawerRetryBtn.textContent = 'Retry';
    const calls = [];
    ids.wrapDrawerDecision.querySelector = (sel) => { calls.push(sel); return skipChecked ? {} : null; };
    const win = helpers === null ? {} : {
      tcWrapDrawerHelpers: Object.assign({
        retryLabel: ({ skipChosen, handbackReady }) => (handbackReady ? 'Continue' : (skipChosen ? 'Skip & continue' : 'Retry')),
        handbackView: () => ({ retryReady: false })
      }, helpers)
    };
    new Function('document', 'window', 'wrapRunState',
      `${liftDeclaration(src, 'function syncRetryLabel(')}\nsyncRetryLabel();`
    )(doc, win, () => ({ phase: runPhase }));
    return { btn: ids.wrapDrawerRetryBtn, calls };
  }

  it('bails without throwing when the action button is not present', () => {
    const { doc } = makeDocument(['wrapDrawerDecision']); // no wrapDrawerRetryBtn
    assert.doesNotThrow(() => new Function('document', 'window', 'wrapRunState',
      `${liftDeclaration(src, 'function syncRetryLabel(')}\nsyncRetryLabel();`
    )(doc, {}, () => ({ phase: 'running' })));
  });

  it('queries all three skip-step checkboxes, each gated on :checked', () => {
    const { calls } = sync({ skipChecked: false });
    assert.equal(calls.length, 1);
    for (const key of ['skipAiContent', 'skipTests', 'skipPreflight']) {
      assert.match(calls[0], new RegExp(`input\\[data-options-key="${key}"\\]:checked`));
    }
  });

  it('delegates to tcWrapDrawerHelpers.retryLabel when it is present (the production path)', () => {
    const { btn } = sync({ skipChecked: true });
    assert.equal(btn.text, 'Skip & continue');
  });

  it('falls back to the plain ternary when tcWrapDrawerHelpers is unavailable', () => {
    assert.equal(sync({ skipChecked: true, helpers: null }).btn.text, 'Skip & continue');
    assert.equal(sync({ skipChecked: false, helpers: null }).btn.text, 'Retry');
  });

  it('a settled run with a ready handback overrides the label even with no skip box ticked', () => {
    const { btn } = sync({
      skipChecked: false,
      runPhase: 'settled',
      helpers: { handbackView: () => ({ retryReady: true }) }
    });
    assert.equal(btn.text, 'Continue');
    assert.equal(btn.classList.contains('wrap-retry--ready'), true);
  });

  it('never marks the button ready while a skip box is ticked, even with a ready handback', () => {
    const { btn } = sync({
      skipChecked: true,
      runPhase: 'settled',
      helpers: { handbackView: () => ({ retryReady: true }) }
    });
    assert.equal(btn.classList.contains('wrap-retry--ready'), false);
  });

  it('wires the skip checkbox to relabel on change', () => {
    const body = liftBody(src, 'function renderDecisionWidget(');
    assert.match(body, /addEventListener\('change', syncRetryLabel\)/,
      'toggling the skip box must relabel the action button live');
  });

  it('re-syncs the label on every drawer render (so a fresh drawer resets to Retry)', () => {
    const body = liftBody(src, 'function renderWrapDrawer(');
    assert.match(body, /syncRetryLabel\(\)/,
      'renderWrapDrawer must call syncRetryLabel so a re-render with unticked boxes reads "Retry"');
  });

  it('leaves the static HTML default as "Retry" (the unticked state)', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.html'), 'utf8');
    assert.match(html, /id="wrapDrawerRetryBtn"[^>]*>Retry</,
      'the button ships reading "Retry"; syncRetryLabel promotes it when a skip box is ticked or the handback is ready');
  });
});
