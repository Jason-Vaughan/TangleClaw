'use strict';

/*
 * The unified, GitHub-direct live-feed section (#3665, #3631) that
 * `public/sprint-wave-ui.js#renderReleaseRoadmap`/`renderSprintWaveBoard`
 * append once a background fetch of `/api/roadmap-feed` resolves. This
 * module detects a browser at `require()` time via `typeof window !==
 * 'undefined'`, so this file sets a fake `global.window` BEFORE requiring
 * it fresh each time (clearing the require cache first), then restores
 * Node's own global state afterward so no other test file in the suite
 * ever sees a polluted `window`/`fetch`/`document`.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'sprint-wave-ui.js');

function clearModuleCache() {
  delete require.cache[require.resolve(MODULE_PATH)];
}

/**
 * Let the production code's own `Promise.resolve().then(() => global.fetch(...))`
 * chain actually reach its `fetch` call -- that call is deferred to a
 * microtask, so a synchronous assertion (or a call to `resolveFetch`) made
 * immediately after `renderReleaseRoadmap`/`renderSprintWaveBoard` returns
 * would otherwise run BEFORE `fetch` was ever invoked.
 * @returns {Promise<void>}
 */
function flush() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

// #4330: the server's answer says whose feed this board may draw; these
// older tests render the bare dashboard, whose feed is the host's own.
const INSTALL_OWN = { repo: null, reason: 'install-own' };

const FEED_DOC = {
  schema: 'tc.roadmap-feed/v1',
  repo: 'host/own',
  generatedAt: 1,
  legend: [{ key: 'open', label: 'Not started' }],
  releases: [{
    version: 'v1.0.0', title: 'v1.0.0: One', milestoneNumber: 1, state: 'open', dueOn: null, url: null,
    issues: [{ number: 5, title: 'a feature', url: 'u5', state: 'open', label: 'Not started' }],
    pillCounts: { closed: 0, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 0, open: 1 }
  }]
};

describe('public/sprint-wave-ui.js — unified roadmap feed section (#3665, #3631)', () => {
  const originalWindow = global.window;
  const originalFetch = global.fetch;
  const originalDocument = global.document;

  afterEach(() => {
    if (originalWindow === undefined) delete global.window; else global.window = originalWindow;
    if (originalFetch === undefined) delete global.fetch; else global.fetch = originalFetch;
    if (originalDocument === undefined) delete global.document; else global.document = originalDocument;
    clearModuleCache();
  });

  it('renders only the loading placeholder (no pills) in a non-browser (require-only) environment', () => {
    delete global.window;
    clearModuleCache();
    // eslint-disable-next-line global-require
    const ui = require('../public/sprint-wave-ui.js');
    const roadmapHtml = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
    const boardHtml = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
    // #3732 PRR-B Round 2 BLOCKING 1: a stable mount section always renders,
    // cold or not -- never awaited/fetched here (no `global.fetch`), so it
    // stays the empty loading placeholder, never pill content.
    assert.ok(roadmapHtml.includes('data-state="loading"'));
    assert.ok(boardHtml.includes('data-state="loading"'));
    assert.ok(!roadmapHtml.includes('data-pill-state'));
    assert.ok(!boardHtml.includes('data-pill-state'));
  });

  describe('with a fake browser window', () => {
    let fetchCalls;
    let resolveFetch;
    let liveFeedNodes;

    beforeEach(() => {
      fetchCalls = [];
      liveFeedNodes = [];
      const fakeDocument = {
        createElement: () => ({ setAttribute() {}, src: null }),
        head: { appendChild: () => {} },
        body: { appendChild: () => {} },
        // #3732 PRR-A Round 1 BLOCKING 1: a test seeds `liveFeedNodes` with a
        // fake node (an object with a settable `outerHTML`) to simulate "a
        // live-feed section is already attached to the real page" before the
        // background fetch resolves.
        querySelectorAll: (selector) => (selector === '.sprint-roadmap-live-feed' ? liveFeedNodes : [])
      };
      const fakeFetch = (url) => {
        fetchCalls.push(url);
        return new Promise((resolve) => { resolveFetch = resolve; });
      };
      global.window = { document: fakeDocument, fetch: fakeFetch };
      global.document = fakeDocument;
      global.fetch = fakeFetch;
      clearModuleCache();
    });

    it('kicks off exactly one background fetch of /api/roadmap-feed on the first render', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      assert.deepEqual(fetchCalls, ['/api/roadmap-feed']);
      // A second render call within the refresh window must not fetch again.
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      assert.deepEqual(fetchCalls, ['/api/roadmap-feed']);
    });

    it('renders the live 7-pill legend and per-issue pills once the background fetch resolves', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      assert.ok(html.includes('sprint-roadmap-live-feed'), 'expected the live-feed section to render');
      assert.ok(html.includes('data-pill-state="open"'));
      assert.ok(html.includes('#5'));
    });

    it('groups releases into Up Next / Upcoming / Completed, newest-shipped-first (#3748)', async () => {
      const multiReleaseFeed = {
        ...FEED_DOC,
        releases: [
          {
            // #3748: `state` is deliberately left OPEN here even though the
            // version shipped -- the exact PRR-caught case of an operator
            // forgetting to close the milestone after tagging a release.
            // `shipped` (not `state`) is what the grouping reads now.
            version: 'v6.8.13', title: 'v6.8.13: Shipped', milestoneNumber: 1, state: 'open', shipped: true, dueOn: null, url: null,
            issues: [{ number: 1, title: 'done', url: 'u1', state: 'closed', label: 'Completed' }],
            pillCounts: { closed: 1, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 0, open: 0 }
          },
          {
            version: 'v6.8.14', title: 'v6.8.14: Also Shipped', milestoneNumber: 2, state: 'closed', shipped: true, dueOn: null, url: null,
            issues: [{ number: 2, title: 'also done', url: 'u2', state: 'closed', label: 'Completed' }],
            pillCounts: { closed: 1, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 0, open: 0 }
          },
          {
            version: 'v6.9.0', title: 'v6.9.0: Up Next', milestoneNumber: 3, state: 'open', shipped: false, dueOn: null, url: null,
            issues: [{ number: 3, title: 'soonest', url: 'u3', state: 'open', label: 'Not started' }],
            pillCounts: { closed: 0, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 0, open: 1 }
          },
          {
            version: 'v6.10.0', title: 'v6.10.0: Later', milestoneNumber: 4, state: 'open', shipped: false, dueOn: null, url: null,
            issues: [{ number: 4, title: 'later', url: 'u4', state: 'open', label: 'Not started' }],
            pillCounts: { closed: 0, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 0, open: 1 }
          }
        ]
      };
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: multiReleaseFeed }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      const upNextIdx = html.indexOf('Up Next');
      const futureIdx = html.indexOf('Upcoming / Future');
      const completedIdx = html.indexOf('Completed / Shipped');
      assert.ok(upNextIdx > -1 && futureIdx > -1 && completedIdx > -1, 'expected all three group headings');
      assert.ok(upNextIdx < futureIdx && futureIdx < completedIdx, 'expected Up Next, then Future, then Completed, in that order');
      // v6.9.0 (soonest open) is Up Next, before the Upcoming/Future heading;
      // v6.10.0 (the later open release) sits after it.
      assert.ok(html.indexOf('v6.9.0') < futureIdx);
      assert.ok(html.indexOf('v6.10.0') > futureIdx);
      // Shipped releases read newest-to-oldest: v6.8.14 before v6.8.13.
      assert.ok(html.indexOf('v6.8.14') > completedIdx);
      assert.ok(html.indexOf('v6.8.14') < html.indexOf('v6.8.13'));
    });

    it('shows the feed document\'s own generatedAt, not the client receipt time (#3732 PRR-B Round 2 WARNING 1)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      // FEED_DOC.generatedAt is epoch 1ms -- unmistakably different from
      // "now" (Date.now(), the client's own receipt time), so a heading
      // reading the wrong field is caught immediately rather than by
      // coincidence.
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, stale: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      assert.ok(html.includes(new Date(FEED_DOC.generatedAt).toISOString()));
    });

    it('labels a stale/cached fallback response as Cached, never Live (#3732 PRR-B WARNING 1)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, stale: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      assert.ok(html.includes('data-roadmap-stale="true"'));
      assert.ok(html.includes('Cached status'));
      assert.ok(!html.includes('Live status'));
    });

    it('shows a truncation notice when the feed reports a hit cap (#3732 PRR-B WARNING 2)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      const truncatedFeed = { ...FEED_DOC, truncated: { issues: true, pulls: false } };
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: truncatedFeed }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      assert.ok(html.includes('older items may be missing'));
    });

    it('shows the truncation notice even when every release was filtered out (#3732 PRR-A Round 2)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      const emptyTruncatedFeed = { schema: 'tc.roadmap-feed/v1', generatedAt: 1, legend: FEED_DOC.legend, truncated: { issues: true, pulls: false }, releases: [] };
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: emptyTruncatedFeed }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      assert.ok(html.includes('older items may be missing'));
      assert.ok(html.includes('No roadmap for this fleet yet'));
    });

    it('repaints an already-attached live-feed section in place once the fetch resolves (#3732 PRR-A BLOCKING 1)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      const attachedNode = { outerHTML: '<section class="sprint-roadmap-live-feed">stale placeholder</section>' };
      liveFeedNodes.push(attachedNode);
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      // The open tab's own already-attached node was repainted directly --
      // never needed a second call to renderReleaseRoadmap to pick it up.
      assert.ok(attachedNode.outerHTML.includes('data-pill-state="open"'));
      assert.ok(!attachedNode.outerHTML.includes('stale placeholder'));
    });

    it('shows the pills on a genuinely COLD first load, with no second render call (#3732 PRR-B Round 2 BLOCKING 1)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      const firstRenderHtml = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      // The real browser would have parsed `firstRenderHtml` and attached its
      // loading-placeholder mount section to the live page; this fake DOM
      // does not parse HTML, so the test attaches the SAME placeholder this
      // call actually produced, proving the two agree on what gets mounted.
      assert.ok(firstRenderHtml.includes('data-state="loading"'), 'the cold first render must mount a stable placeholder');
      const mountNode = { outerHTML: '<section class="sprint-roadmap-live-feed" data-state="loading"></section>' };
      liveFeedNodes.push(mountNode);
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      // Visible after the FIRST fetch ever resolves, on the node the cold
      // render itself mounted -- no second renderReleaseRoadmap call needed.
      assert.ok(mountNode.outerHTML.includes('data-pill-state="open"'));
      assert.ok(!mountNode.outerHTML.includes('data-state="loading"'));
    });

    it('appends the same live-feed section to the Sprint & Cars board once resolved', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
      assert.ok(html.includes('sprint-roadmap-live-feed'));
      assert.ok(html.includes('v1.0.0'));
    });

    it('populates the Kanban board from the live feed once it resolves, when dispatch is empty (#3749 follow-up)', async () => {
      const multiIssueFeed = {
        ...FEED_DOC,
        releases: [{
          version: 'v6.9.0', title: 'v6.9.0: Active', milestoneNumber: 1, state: 'open', shipped: false, dueOn: null, url: null,
          issues: [
            { number: 10, title: 'not started yet', url: 'u10', state: 'open', label: 'Not started', openPrNumber: null, prUrl: null },
            { number: 11, title: 'under review', url: 'u11', state: 'in-review', label: 'In review', openPrNumber: 42, prUrl: 'https://x/pr/42' },
            { number: 12, title: 'blocked', url: 'u12', state: 'blocked', label: 'Blocked', openPrNumber: null, prUrl: null, blockedReason: 'Changes requested on PR #43' }
          ],
          pillCounts: { closed: 0, dropped: 0, blocked: 1, 'in-review': 1, deployed: 0, 'in-progress': 0, open: 1 }
        }]
      };
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      // Cold first render: no regression -- stays the exact empty board it
      // was before this fallback existed, since nothing is cached yet.
      const coldHtml = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
      assert.ok(!coldHtml.includes('data-car-id="gh-10"'), 'a cold render with nothing cached must not fabricate cars');
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: multiIssueFeed }) });
      await flush();
      // A later render (a tab revisit, a periodic poll) now finds the
      // cached feed and falls back to its soonest open release's issues.
      const html = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
      assert.ok(html.includes('data-car-id="gh-10"') && html.includes('data-car-id="gh-11"') && html.includes('data-car-id="gh-12"'));
      // Each lands in the Kanban column its live state maps to.
      assert.ok(html.indexOf('data-stage="unassigned"') < html.indexOf('data-car-id="gh-10"'));
      assert.ok(html.indexOf('data-stage="in-review"') < html.indexOf('data-car-id="gh-11"'));
      assert.ok(html.indexOf('data-stage="blocked"') < html.indexOf('data-car-id="gh-12"'));
      // The gate matrix below the Kanban board reads the same fallback.
      assert.ok(html.includes('sprint-gate-matrix'));
      assert.ok(html.includes('<th scope="row" class="sprint-gate-car">gh-10</th>'));
      // #3749 (PRR-A & PRR-B Blocking 3): the real linked PR's number/URL is projected, not left null.
      assert.ok(html.includes('href="https://x/pr/42"') && html.includes('>#42<'));
    });

    it('names the lane a live lane signal put on an issue, escaped, on its fallback card (#3803)', async () => {
      const laneFeed = {
        ...FEED_DOC,
        releases: [{
          version: 'v6.9.0', title: 'v6.9.0: Active', milestoneNumber: 1, state: 'open', shipped: false, dueOn: null, url: null,
          issues: [
            { number: 20, title: 'lane working', url: 'u20', state: 'in-progress', label: 'In progress', openPrNumber: null, prUrl: null, lane: 'TC-Lane-<E>' },
            { number: 21, title: 'no lane', url: 'u21', state: 'open', label: 'Not started', openPrNumber: null, prUrl: null }
          ],
          pillCounts: { closed: 0, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 1, open: 1 }
        }]
      };
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: laneFeed }) });
      await flush();
      const html = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
      assert.ok(html.includes('<span class="sprint-wave-lane">TC-Lane-&lt;E&gt;</span>'), 'the lane name renders, escaped');
      assert.ok(html.includes('<td class="sprint-gate-lane">TC-Lane-&lt;E&gt;</td>'));
      assert.ok(html.includes('<td class="sprint-gate-lane">—</td>'), 'an issue no lane works on still reads no lane');
    });

    it('derives the 4 KPI cards from the live feed when the car-based summary is empty (#3748 follow-up)', async () => {
      const multiReleaseFeed = {
        ...FEED_DOC,
        releases: [
          {
            version: 'v6.8.13', title: 'v6.8.13: Shipped', milestoneNumber: 1, state: 'open', shipped: true, dueOn: null, url: null,
            issues: [{ number: 1, title: 'done', url: 'u1', state: 'closed', label: 'Completed' }],
            pillCounts: { closed: 1, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 0, open: 0 }
          },
          {
            version: 'v6.9.0', title: 'v6.9.0: Active', milestoneNumber: 2, state: 'open', shipped: false, dueOn: null, url: null,
            issues: [
              { number: 10, title: 'done', url: 'u10', state: 'closed', label: 'Completed' },
              { number: 11, title: 'not started', url: 'u11', state: 'open', label: 'Not started' }
            ],
            pillCounts: { closed: 1, dropped: 0, blocked: 0, 'in-review': 0, deployed: 0, 'in-progress': 0, open: 1 }
          }
        ]
      };
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: multiReleaseFeed }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      // 1 shipped version, 1 planned (not-yet-shipped) version.
      assert.ok(/Planned versions[\s\S]*?sprint-roadmap-metric-value">1</.test(html));
      assert.ok(/Released versions[\s\S]*?sprint-roadmap-metric-value">1</.test(html));
      // The active (not-yet-shipped) release's own pillCounts: 1 closed of 2 total = 50%.
      assert.ok(html.includes('1/2 (50%)'));
      assert.ok(/Scheduled items[\s\S]*?sprint-roadmap-metric-value">2</.test(html));
    });

    it('leaves the real car-based summary untouched when it already has real data', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      const realSummary = { plannedVersions: 7, releasedVersions: 3, activeSprintProgress: { closed: 2, total: 9, pct: 22 }, scheduledItems: 12 };
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: realSummary, cars: [], feed: INSTALL_OWN });
      assert.ok(/Planned versions[\s\S]*?sprint-roadmap-metric-value">7</.test(html));
      assert.ok(html.includes('2/9 (22%)'));
    });

    it('a real (non-empty) dispatch is never overridden by the feed fallback', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderSprintWaveBoard(null, { dispatch: { 'V1-W1-C': { stage: 'claimed' } }, feed: INSTALL_OWN });
      assert.ok(html.includes('data-car-id="V1-W1-C"'));
      assert.ok(!html.includes('data-car-id="gh-5"'), 'a real dispatch must never be replaced by the live-feed fallback');
    });

    it('never throws and leaves the loading placeholder untouched when the fetch rejects', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      await flush();
      resolveFetch({ ok: false });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], feed: INSTALL_OWN });
      assert.ok(html.includes('data-state="loading"'));
      assert.ok(!html.includes('data-pill-state'));
    });
    describe('whose feed a board may draw (#4330, PRR-B early reading BLOCKING 1)', () => {
      const warm = async (ui) => {
        ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
        await flush();
        resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
        await flush();
      };
      const ONE_CAR = { 'V1-W1-C': { stage: 'claimed' } };

      it('a scoped board WITH a car of its own gets no live section, no host issue and no fetch when the feed is not its own', async () => {
        // eslint-disable-next-line global-require
        const ui = require('../public/sprint-wave-ui.js');
        await warm(ui);
        for (const feed of [{ repo: null, reason: 'no-repo-named' }, { repo: 'acme/widgets', reason: 'other-repo' }, { repo: null, reason: 'repo-unreadable' }, { repo: null, reason: 'scope-unresolved' }, { repo: null, reason: 'no-feed' }, undefined]) {
          const html = ui.renderSprintWaveBoard(null, { dispatch: ONE_CAR, feed, groupName: 'Docs' });
          assert.ok(html.includes('V1-W1-C'), 'the fleet\'s own car stays');
          assert.ok(!html.includes('sprint-roadmap-live-feed'), `no live section for ${JSON.stringify(feed)}`);
          assert.ok(!html.includes('a feature') && !html.includes('Live status'), 'none of the host\'s issues');
        }
        assert.deepEqual(fetchCalls, ['/api/roadmap-feed'], 'the warm-up fetch only');
        const own = ui.renderSprintWaveBoard(null, { dispatch: ONE_CAR, feed: { repo: 'host/own', reason: 'same-repo' } });
        assert.ok(own.includes('Live status (GitHub)') && own.includes('#5'), 'the same repository\'s board keeps the section');
      });

      it('an empty scoped board takes no fallback cars from the host\'s feed', async () => {
        // eslint-disable-next-line global-require
        const ui = require('../public/sprint-wave-ui.js');
        await warm(ui);
        for (const feed of [{ repo: null, reason: 'no-repo-named' }, { repo: 'acme/widgets', reason: 'other-repo' }]) {
          const html = ui.renderSprintWaveBoard(null, { dispatch: {}, feed });
          assert.ok(!html.includes('gh-5') && !html.includes('a feature'), `no host car under ${feed.reason}`);
        }
        const bare = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN });
        assert.ok(bare.includes('a feature'), 'the bare dashboard still does');
      });

      it('the bare dashboard on a cold server (not-read, no repository) is unchanged: a mount, filled in place, then the section', async () => {
        // eslint-disable-next-line global-require
        const ui = require('../public/sprint-wave-ui.js');
        const BARE_COLD = { repo: null, reason: 'not-read' };
        const cold = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: BARE_COLD });
        assert.ok(cold.includes('data-state="loading"') && !cold.includes('data-feed-repo'), 'a mount with no repository to wait for');
        await flush();
        assert.deepEqual(fetchCalls, ['/api/roadmap-feed']);
        const node = { outerHTML: cold };
        liveFeedNodes.push(node);
        resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
        await flush();
        assert.ok(node.outerHTML.includes('Live status (GitHub)') && node.outerHTML.includes('#5'), 'filled in place by the repaint');
        const warm = ui.renderSprintWaveBoard(null, { dispatch: {}, feed: BARE_COLD });
        assert.ok(warm.includes('Live status (GitHub)') && warm.includes('a feature'), 'warm: the section and the fallback cars');
      });

      it('a change of fleet during the request leaves nothing for the repaint to fill', async () => {
        // eslint-disable-next-line global-require
        const ui = require('../public/sprint-wave-ui.js');
        ui.renderSprintWaveBoard(null, { dispatch: {}, feed: INSTALL_OWN }); // the bare dashboard starts the request
        await flush();
        assert.deepEqual(fetchCalls, ['/api/roadmap-feed']);
        // The operator opens another fleet's board before it resolves: that
        // board draws no mount, so the page holds no live-feed section now.
        const scoped = ui.renderSprintWaveBoard(null, { dispatch: ONE_CAR, feed: { repo: null, reason: 'no-repo-named' }, groupName: 'Docs' });
        assert.ok(!scoped.includes('sprint-roadmap-live-feed'));
        liveFeedNodes.length = 0;
        resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
        await flush();
        const again = ui.renderSprintWaveBoard(null, { dispatch: ONE_CAR, feed: { repo: null, reason: 'no-repo-named' }, groupName: 'Docs' });
        assert.ok(!again.includes('sprint-roadmap-live-feed') && !again.includes('a feature'), 'the warm document still reaches no other fleet');
      });

      it('the Roadmap tab shows neither the host\'s counts nor its section under another fleet\'s heading', async () => {
        // eslint-disable-next-line global-require
        const ui = require('../public/sprint-wave-ui.js');
        await warm(ui);
        const snap = (feed) => ({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [], groupName: 'Docs', feed });
        const other = ui.renderReleaseRoadmap(snap({ repo: null, reason: 'no-repo-named' }));
        assert.ok(other.includes('Release-First Roadmap — Docs'));
        assert.ok(!other.includes('sprint-roadmap-live-feed') && !other.includes('a feature'));
        const own = ui.renderReleaseRoadmap(snap(INSTALL_OWN));
        assert.ok(own.includes('sprint-roadmap-live-feed') && own.includes('a feature'), 'the bare dashboard keeps both');
        // The host's one planned version is a count only the bare dashboard shows.
        const planned = (html) => (html.match(/Planned versions[\s\S]*?sprint-roadmap-metric-value">([^<]*)</) || [])[1];
        assert.equal(planned(own), '1');
        assert.notEqual(planned(other), '1', 'not the host\'s planned count under Docs');
      });

      it('not-read: the section is drawn only once the document proves to be the roadmap\'s own repository', async () => {
        // eslint-disable-next-line global-require
        const ui = require('../public/sprint-wave-ui.js');
        const cold = ui.renderSprintWaveBoard(null, { dispatch: ONE_CAR, feed: { repo: 'acme/widgets', reason: 'not-read' } });
        assert.ok(cold.includes('data-state="loading"') && cold.includes('data-feed-repo="acme/widgets"'), 'a mount that says whose document it waits for');
        await flush();
        const node = { outerHTML: cold, getAttribute: (k) => (k === 'data-feed-repo' ? 'acme/widgets' : null) };
        liveFeedNodes.push(node);
        resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
        await flush();
        assert.equal(node.outerHTML, '', 'the host\'s document removes the mount of another repository');
        const warmOther = ui.renderSprintWaveBoard(null, { dispatch: ONE_CAR, feed: { repo: 'acme/widgets', reason: 'not-read' } });
        assert.ok(!warmOther.includes('sprint-roadmap-live-feed'));
        const warmOwn = ui.renderSprintWaveBoard(null, { dispatch: ONE_CAR, feed: { repo: 'Host/Own', reason: 'not-read' } });
        assert.ok(warmOwn.includes('Live status (GitHub)'), 'the roadmap\'s own repository, case aside, gets it');
      });
    });
  });
});

/*
 * #3737, PRR-B Warning 1 on PR #3751: a durable, mechanical check that
 * every one of the 7 `.v6-roadmap-pill-*` states and 6 of the 7
 * `.sprint-stage-pill` states (every one but the pre-existing `.is-closed`)
 * actually carry non-empty background/border/color rules in the real
 * stylesheet -- scoped the same way `test/theme-contrast.test.js` already
 * scopes its own checks (reading the real CSS text, not a browser cascade),
 * so a future edit that drops or empties one of these rules fails here
 * immediately rather than silently shipping an invisible pill again.
 */
describe('public/style.css — the live roadmap/stage pill colors exist and are non-empty (#3737)', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');

  /**
   * The declaration block body for the first `selector { ... }` rule found,
   * or null if the selector never appears as its own rule.
   * @param {string} selector
   * @returns {string|null}
   */
  function ruleBody(selector) {
    const escaped = selector.replace(/[.[\]>="-]/g, '\\$&');
    const m = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
    return m ? m[1] : null;
  }

  const ROADMAP_PILL_STATES = ['closed', 'dropped', 'blocked', 'in-review', 'deployed', 'in-progress', 'open'];
  for (const state of ROADMAP_PILL_STATES) {
    it(`.v6-roadmap-pill-${state} declares a non-empty background, border and color`, () => {
      const body = ruleBody(`.v6-roadmap-pill-${state}`);
      assert.ok(body, `.v6-roadmap-pill-${state} is not declared at all`);
      assert.match(body, /background\s*:\s*#[0-9a-fA-F]{3,6}\s*;/, `${state}: no non-empty background`);
      assert.match(body, /border-color\s*:\s*#[0-9a-fA-F]{3,6}\s*;/, `${state}: no non-empty border-color`);
    });
  }
  it('.v6-roadmap-pill (the base class) declares a non-empty color', () => {
    const body = ruleBody('.v6-roadmap-pill ');
    assert.ok(body);
    assert.match(body, /color\s*:\s*#[0-9a-fA-F]{3,6}\s*;/);
  });

  // `.is-closed` predates #3737 (already covered by its own pre-existing
  // rule); the 6 added here are the ones that had none at all before #3749.
  const STAGE_PILL_STATES = ['open', 'in-progress', 'in-review', 'deployed', 'blocked', 'dropped'];
  for (const state of STAGE_PILL_STATES) {
    it(`.sprint-stage-pill.is-${state} declares a non-empty background, border and color`, () => {
      const body = ruleBody(`.sprint-stage-pill.is-${state}`);
      assert.ok(body, `.sprint-stage-pill.is-${state} is not declared at all`);
      assert.match(body, /background\s*:\s*#[0-9a-fA-F]{3,6}\s*;/, `${state}: no non-empty background`);
      assert.match(body, /border-color\s*:\s*#[0-9a-fA-F]{3,6}\s*;/, `${state}: no non-empty border-color`);
      assert.match(body, /color\s*:\s*#[0-9a-fA-F]{3,6}\s*;/, `${state}: no non-empty color`);
    });
  }
});
