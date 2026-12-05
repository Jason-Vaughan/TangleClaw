'use strict';

/*
 * UI-7H4K — the wrap-drawer decision selects (pr-check, plan-picker) must have
 * their labels programmatically associated with their controls, so a screen
 * reader announces an accessible name for each <select>.
 *
 * session.js's render functions build real DOM from `document.createElement`,
 * so they are lifted (test/helpers/lift.js) and run against the mini-dom
 * (test/_mini-dom.js) — these assertions read the actual elements the real
 * function produced, not its source text. `appendPathSafetyControls` (a
 * sibling collaborator with its own, unrelated render concerns) is stubbed to
 * isolate renderPathDecisionWidget's own a11y wiring.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftDeclaration } = require('./helpers/lift');
const { makeDocument } = require('./_mini-dom');

describe('UI-7H4K wrap-drawer decision selects are labelled for a11y', () => {
  let session;

  before(() => {
    const root = path.resolve(__dirname, '..');
    session = fs.readFileSync(path.join(root, 'public/session.js'), 'utf8');
  });

  /** Lift and run `renderPlanPickerWidget` against the real mini-dom document. */
  function renderPlanPicker(widget) {
    const { doc } = makeDocument();
    return new Function('document',
      `${liftDeclaration(session, 'function renderPlanPickerWidget(')}\nreturn renderPlanPickerWidget;`)(doc)(widget);
  }

  /** Lift and run `renderPrResolutionWidget` against the real mini-dom document. */
  function renderPrResolution(widget) {
    const { doc } = makeDocument();
    return new Function('document',
      `${liftDeclaration(session, 'function renderPrResolutionWidget(')}\nreturn renderPrResolutionWidget;`)(doc)(widget);
  }

  it('plan-picker ties its single label to its select via for/id', () => {
    const wrap = renderPlanPicker({ candidates: ['plan-a.md', 'plan-b.md'] });
    const label = wrap.querySelector('label');
    const select = wrap.querySelector('select');
    assert.ok(label && select, 'both a label and a select must render');
    assert.equal(label.htmlFor, select.id, 'the label must be tied to the select it names');
    assert.ok(select.id, 'the select must actually carry an id for the label to reference');
  });

  it('pr-check marks the resolution list a labelled group', () => {
    const wrap = renderPrResolution({ prs: [{ number: 1, title: 'Fix X' }] });
    const list = wrap.querySelector('.wrap-decision-prlist');
    const label = wrap.querySelector('.wrap-decision-label');
    assert.equal(list.getAttribute('role'), 'group', 'pr-check select list must be a role="group"');
    assert.equal(list.getAttribute('aria-labelledby'), label.id,
      'pr-check group must be labelled by the caption id');
  });

  it('pr-check names each resolution select by its PR title', () => {
    const wrap = renderPrResolution({ prs: [{ number: 42, title: 'Fix X' }, { number: 43, title: 'Fix Y' }] });
    const selects = wrap.querySelectorAll('select');
    const titles = wrap.querySelectorAll('.wrap-decision-prtitle');
    assert.equal(selects.length, 2);
    for (let i = 0; i < selects.length; i++) {
      assert.ok(titles[i].id, `PR title ${i} must carry a stable id`);
      assert.equal(selects[i].getAttribute('aria-labelledby'), titles[i].id,
        'each pr-check select must be aria-labelledby its PR title');
    }
  });
});

describe('#1868 path-decision radios carry the verdict each answer is given against', () => {
  let session;

  before(() => {
    const root = path.resolve(__dirname, '..');
    session = fs.readFileSync(path.join(root, 'public/session.js'), 'utf8');
  });

  /** Lift and run `renderPathDecisionWidget`, with its safety-controls collaborator stubbed. */
  function renderPathDecision(widget) {
    const { doc } = makeDocument();
    const win = { tcWrapDrawerHelpers: { pathDecisionLabel: () => 'label', recommendationLabel: () => '' } };
    return new Function('document', 'window', 'appendPathSafetyControls',
      `${liftDeclaration(session, 'function renderPathDecisionWidget(')}\nreturn renderPathDecisionWidget;`
    )(doc, win, () => {})(widget);
  }

  it('stamps each radio with the path\'s upstream verdict, falling back to the weakest', () => {
    const withVerdict = renderPathDecision({
      optionsKey: 'k', kind: 'files', paths: [{ path: 'a.js', upstreamVerdict: 'ahead' }]
    });
    const radios = withVerdict.querySelectorAll('input');
    assert.ok(radios.length >= 2, 'Include/Leave radios must render');
    for (const r of radios) assert.equal(r.dataset.basis, 'ahead', 'the radio must echo the rendered verdict');

    const noVerdict = renderPathDecision({ optionsKey: 'k', kind: 'files', paths: [{ path: 'b.js' }] });
    for (const r of noVerdict.querySelectorAll('input')) {
      assert.equal(r.dataset.basis, 'none', 'a path with no upstream verdict falls back to "none"');
    }
  });

  it('describes the list by the provenance headline when there is one', () => {
    const withHeadline = renderPathDecision({
      optionsKey: 'k', kind: 'files', paths: [{ path: 'a.js' }], provenanceHeadline: 'This checkout is 2 commits behind.'
    });
    const list = withHeadline.querySelector('.wrap-decision-pathlist');
    const headline = withHeadline.querySelector('.wrap-decision-provenance');
    assert.ok(headline, 'the provenance headline must render');
    assert.equal(list.getAttribute('aria-describedby'), headline.id,
      'the path list must be aria-describedby the upstream headline');

    const noHeadline = renderPathDecision({ optionsKey: 'k', kind: 'files', paths: [{ path: 'a.js' }] });
    assert.equal(noHeadline.querySelector('.wrap-decision-pathlist').getAttribute('aria-describedby'), null,
      'with no headline there is nothing to describe the list by');
  });
});
