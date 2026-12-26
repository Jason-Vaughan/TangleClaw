'use strict';
/**
 * #4330: what an empty Sprint & Cars board says, and why, and the spacing of
 * the summary bar's stage counts. Its own file: test/v6-b1-shell-08.test.js
 * is at the size guard's cap.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadV6Shell } = require('./helpers/v6-shell');

describe('an empty Sprint & Cars board says why (#4330)', () => {
  const G = loadV6Shell();
  const content = (mode, result, ui) => G.tcV6WorkspacePanelContent(mode, result, ui);
  const empty = (feed, names) => content('sprint', { ok: true, data: { dispatch: {}, feed, ...(names || {}) } }, null);

  it('keeps the plain line when the feed reached the board, or when the route said nothing about it', () => {
    const plain = '<p class="v6-workspace-empty">No cars are on the board yet.</p>';
    assert.equal(empty(undefined), plain);
    assert.equal(empty({ repo: null, reason: 'install-own' }), plain);
    assert.equal(empty({ repo: 'jason-vaughan/tangleclaw', reason: 'same-repo' }), plain);
    assert.equal(empty({ repo: null, reason: 'something-new' }), plain, 'an unknown reason is not spelled out');
    assert.equal(empty({ repo: null, reason: 'constructor' }), plain, 'a prototype name is not a reason');
  });

  it('names the fleet (else the project) and says why no live issue is shown, one line per reason', () => {
    assert.equal(empty({ repo: null, reason: 'no-repo-named' }, { groupName: 'Core', projectName: 'Core-A' }),
      '<p class="v6-workspace-empty" data-feed-reason="no-repo-named">No cars are on the board for Core: its roadmap names no repository, so nothing from another repository is shown.</p>');
    assert.equal(empty({ repo: null, reason: 'no-repo-named' }, { groupName: null, projectName: 'Solo <b>' }),
      '<p class="v6-workspace-empty" data-feed-reason="no-repo-named">No cars are on the board for Solo &lt;b&gt;: its roadmap names no repository, so nothing from another repository is shown.</p>');
    assert.match(empty({ repo: 'acme/widgets', reason: 'other-repo' }, { groupName: 'Acme' }),
      /for Acme: this server reads live issues only for its own repository, not for the one its roadmap names \(acme\/widgets\)\.<\/p>$/);
    assert.match(empty({ repo: 'acme/widgets', reason: 'not-read' }, { groupName: 'Acme' }), /the live feed \(acme\/widgets\) has not been read yet\./);
    assert.match(empty({ repo: null, reason: 'repo-unreadable' }), /^<p class="v6-workspace-empty" data-feed-reason="repo-unreadable">No cars are on the board: its roadmap names something that is not a repository/);
    assert.match(empty({ repo: null, reason: 'no-feed' }), /: this server reads no live feed\.<\/p>$/);
    assert.match(empty({ repo: null, reason: 'scope-unresolved' }), /: this fleet or project was not found\.<\/p>$/);
  });

  it('never names the host install\'s repository: only the roadmap\'s own, when the route gave one', () => {
    const html = empty({ repo: null, reason: 'other-repo' }, { groupName: 'Acme' });
    assert.equal(html.includes('('), false, 'no repository in brackets when the route named none');
    assert.equal(html.includes('tangleclaw'), false);
  });

  it('spaces the stage counts in the summary bar: a gap inside the stages span, no drawn separator (a wrapped line starts clean)', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    const rule = (sel) => (css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.#>+:-]/g, '\\$&')}\\s*\\{([^}]*)\\}`)) || [])[1] || '';
    assert.match(rule('.v6-sprint-cars-summary-stages'), /display: inline-flex;/);
    assert.match(rule('.v6-sprint-cars-summary-stages'), /gap: 8px;/);
    assert.equal(rule('.v6-sprint-cars-summary-stage + .v6-sprint-cars-summary-stage::before'), '', 'no separator is drawn');
  });
});

describe('the Roadmap tab hands the feed decision on to the roadmap builder (#4330, PRR-B early reading)', () => {
  const G = loadV6Shell();
  it('roadmapPanelMarkup carries `feed` onto the snapshot it renders', () => {
    const seen = [];
    const ui = { renderReleaseRoadmap: (snapshot) => { seen.push(snapshot); return '<section class="sprint-roadmap-panel"></section>'; } };
    const feed = { repo: null, reason: 'no-repo-named' };
    G.tcV6WorkspacePanelContent('roadmap', { ok: true, data: { snapshot: { releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] }, waves: [], groupName: 'Docs', feed } }, ui);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].feed, feed);
    assert.equal(seen[0].groupName, 'Docs');
  });
  it('the Charter tab\'s copy of the snapshot carries `feed` too, so both copies are alike (A-6828-W1-4330-5)', () => {
    const calls = [];
    const ui = { renderCharterReadinessPanel: (...a) => { calls.push(a); return '<div>readiness</div>'; } };
    const charter = { ok: true, data: { charter: { id: 9, status: 'active', active_version_id: 12 }, versions: [{ id: 12, version_number: 2 }] } };
    const feed = { repo: null, reason: 'no-repo-named' };
    const waves = { ok: true, data: { waves: [], snapshot: { releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] }, groupName: 'Docs', projectName: 'Docs-A', roadmapUrl: null, feed } };
    G.tcV6CharterPanelContent(charter, waves, ui, {});
    assert.equal(calls.length, 1);
    const snap = calls[0][0].roadmapSnapshot;
    assert.deepEqual(snap.feed, feed);
    assert.equal(snap.groupName, 'Docs');
    assert.equal(snap.projectName, 'Docs-A');
  });
});
