'use strict';

/*
 * Frontend regression tests for C2 / #353 — the per-project governance badge.
 * public/ui.js renders the compact project card; public/style.css carries the
 * visual treatment.
 *
 * `driftBadge`'s computation (one ternary assignment inside the much larger
 * renderCard(), which closes over a dozen other sub-badge renderers and
 * browser globals — too much to lift wholesale for one badge) is sliced out
 * by its own statement boundaries and run with `new Function`, the same
 * assignment-slicing convention test/history-drawer-uploads.test.js uses —
 * so these assertions read the actual output of the real ternary for every
 * governanceState, not source text.
 *
 * Since #538 the badge marks a legacy-governance MIGRATION CANDIDATE, not a
 * fault: with no methodology label left to contradict, a project that simply
 * isn't governed is ordinary, and badging it would flag most of the fleet.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

describe('Project card governance badge (C2, #353)', () => {
  let js, css;

  before(() => {
    js = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');
    css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  });

  /**
   * Run the real `driftBadge` assignment against a fake `project`.
   * @param {string} governanceState
   * @returns {string}
   */
  function driftBadge(governanceState) {
    const start = js.indexOf('const driftBadge = project.governanceState');
    const end = js.indexOf('const awarenessBadge =', start);
    assert.ok(start !== -1 && end > start, 'driftBadge must still be computed before awarenessBadge');
    const snippet = js.slice(start, end);
    return new Function('project', `${snippet}\nreturn driftBadge;`)({ governanceState });
  }

  it('renders the badge only for governed-vendored, and nothing for every other state', () => {
    const rendered = driftBadge('governed-vendored');
    assert.match(rendered, /class="badge badge-drift"/);
    assert.match(rendered, /legacy governance/i);
    assert.match(rendered, /title="[^"]+"/, 'the badge must carry an explanatory title');

    for (const state of ['governed-plugin', 'ungoverned', 'not-applicable', undefined, null]) {
      assert.equal(driftBadge(state), '', `state ${state} must render no badge at all`);
    }
  });

  it('never badges the ungoverned state (#538) — most of the fleet is simply not governed', () => {
    assert.equal(driftBadge('ungoverned'), '', 'the neutral state must stay silent, not noisy');
    assert.doesNotMatch(driftBadge('ungoverned'), /drift-no-governance/);
  });

  it('the driftBadge is placed in the card-row template', () => {
    assert.match(js, /\$\{driftBadge\}/);
  });

  describe('style.css', () => {
    it('defines a .badge-drift rule', () => {
      assert.match(css, /\.badge-drift\s*\{/);
    });
  });
});
