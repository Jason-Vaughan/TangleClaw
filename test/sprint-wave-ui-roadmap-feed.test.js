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

const FEED_DOC = {
  schema: 'tc.roadmap-feed/v1',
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

  it('renders no live-feed section at all in a non-browser (require-only) environment', () => {
    delete global.window;
    clearModuleCache();
    // eslint-disable-next-line global-require
    const ui = require('../public/sprint-wave-ui.js');
    const roadmapHtml = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
    const boardHtml = ui.renderSprintWaveBoard(null, { dispatch: {} });
    assert.ok(!roadmapHtml.includes('sprint-roadmap-live-feed'));
    assert.ok(!boardHtml.includes('sprint-roadmap-live-feed'));
  });

  describe('with a fake browser window', () => {
    let fetchCalls;
    let resolveFetch;

    beforeEach(() => {
      fetchCalls = [];
      const scriptEls = [];
      const fakeDocument = {
        createElement: () => {
          const el = { setAttribute() {}, src: null };
          scriptEls.push(el);
          return el;
        },
        head: { appendChild: () => {} },
        body: { appendChild: () => {} }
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
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      await flush();
      assert.deepEqual(fetchCalls, ['/api/roadmap-feed']);
      // A second render call within the refresh window must not fetch again.
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      await flush();
      assert.deepEqual(fetchCalls, ['/api/roadmap-feed']);
    });

    it('renders the live 7-pill legend and per-issue pills once the background fetch resolves', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      assert.ok(html.includes('sprint-roadmap-live-feed'), 'expected the live-feed section to render');
      assert.ok(html.includes('data-pill-state="open"'));
      assert.ok(html.includes('#5'));
    });

    it('labels a stale/cached fallback response as Cached, never Live (#3732 PRR-B WARNING 1)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, stale: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      assert.ok(html.includes('data-roadmap-stale="true"'));
      assert.ok(html.includes('Cached status'));
      assert.ok(!html.includes('Live status'));
    });

    it('shows a truncation notice when the feed reports a hit cap (#3732 PRR-B WARNING 2)', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      const truncatedFeed = { ...FEED_DOC, truncated: { issues: true, pulls: false } };
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: truncatedFeed }) });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      assert.ok(html.includes('older items may be missing'));
    });

    it('appends the same live-feed section to the Sprint & Cars board once resolved', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderSprintWaveBoard(null, { dispatch: {} });
      await flush();
      resolveFetch({ ok: true, json: () => Promise.resolve({ ok: true, feed: FEED_DOC }) });
      await flush();
      const html = ui.renderSprintWaveBoard(null, { dispatch: {} });
      assert.ok(html.includes('sprint-roadmap-live-feed'));
      assert.ok(html.includes('v1.0.0'));
    });

    it('never throws and leaves no live-feed section when the fetch rejects', async () => {
      // eslint-disable-next-line global-require
      const ui = require('../public/sprint-wave-ui.js');
      ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      await flush();
      resolveFetch({ ok: false });
      await flush();
      const html = ui.renderReleaseRoadmap({ releases: { active: [], planned: [], shipped: [] }, summary: {}, cars: [] });
      assert.ok(!html.includes('sprint-roadmap-live-feed'));
    });
  });
});
