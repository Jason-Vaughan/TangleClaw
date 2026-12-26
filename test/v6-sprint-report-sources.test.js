'use strict';

/**
 * #4310: the pure pieces behind the fleet's Reports tab -- reading every report
 * out of the hub page, naming the current sprint from a prose lane queue, the
 * hero numbers of a sprint with no car on record, and how the tab draws them.
 * The server's own wiring of them is driven in
 * test/v6-fleet-reports-catalog.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { listHubReports } = require('../lib/v6/sprint-report-validator-v3');
const { newestVersion, releaseFor, recordedHeroKpis } = require('../lib/v6/sprint-report-sources');
const tracker = require('../lib/native-sprint-tracker');
const { createSprintWaveRouter } = require('../lib/routes/sprint-wave-routes');
const sprintWaveUi = require('../public/sprint-wave-ui');
const { loadV6Shell } = require('./helpers/v6-shell');

/** A settled report's page: its canonical metrics block and nothing else. */
const report = (version, over = {}) => `<html><script type="application/json" id="tc-canonical-metrics">${JSON.stringify({
  version,
  completion: { state_c_verified_closed_issues: 18 },
  diff: { feature_prs: [1, 2, 3], release_prs: [4], net_repo_insertions: 1300, net_repo_deletions: 100 },
  ...over
})}</script></html>`;

describe('listHubReports: every report of the hub page and its folder (#4310)', () => {
  const titleOf = (html, dirs = []) => listHubReports(html, dirs).map((r) => [r.dir, r.title]);

  it('reads a link whatever the order of its attributes, their quotes or their case', () => {
    for (const link of [
      '<a href="./v6.8.25/">One</a>',
      '<a class="btn btn-primary" href="./v6.8.25/">One</a>',
      '<a class="card" href="v6.8.25/index.html" data-release="v6.8.25" target="_blank">One</a>',
      "<A CLASS='x' HREF = './v6.8.25/'>One</A >",
      '<a\n  style="color:red"\n  href="./v6.8.25/#top"\n>One</a>'
    ]) assert.deepEqual(titleOf(link), [['v6.8.25', 'One']], link);
  });

  it('takes the title out of nested markup, and a whole card\'s title from its heading', () => {
    assert.deepEqual(titleOf('<a href="./v6.8.26/">TangleClaw <code>v6.8.26</code>: <b>A &amp; B</b></a>'), [['v6.8.26', 'TangleClaw v6.8.26: A & B']]);
    assert.deepEqual(titleOf('<a class="report-card" href="./v6.8.6/"><div><span>v6.8.6</span><span>Settled</span></div><h3>Sprint v6.8.6 Report</h3><p>Published.</p></a>'),
      [['v6.8.6', 'Sprint v6.8.6 Report']]);
  });

  it('prefers a link that names the report over a button, and falls back to the folder name', () => {
    assert.deepEqual(titleOf('<a href="./v6.8.26/">v6.8.26 (Latest) →</a><a class="btn" href="./v6.8.26/">📄 Open v6.8.26 Sprint Report</a><a href="./v6.8.26/">The real title</a>'),
      [['v6.8.26', 'The real title']]);
    assert.deepEqual(titleOf('<a href="./v6.8.15/">📊 Open report →</a>'), [['v6.8.15', 'v6.8.15']]);
    // A title that merely begins like a button's verb is still a title.
    assert.deepEqual(titleOf('<a href="./v6.8.15/">Opening Night</a>'), [['v6.8.15', 'Opening Night']]);
  });

  it('adds the report folders the hub does not link, newest first by number, and nothing else', () => {
    assert.deepEqual(titleOf('<a href="./v6.8.9/">Nine</a><a href="./assets/">x</a><a data-href="./v1.0.0/" href="https://example.com/">y</a>',
      ['v6.8.10', 'assets', 'v6.8.9', 'v6.7.0-v6.8.2-retrospective', 'scripts', 'v6.8']),
    [['v6.8.10', 'v6.8.10'], ['v6.8.9', 'Nine'], ['v6.7.0-v6.8.2-retrospective', 'v6.7.0-v6.8.2-retrospective']]);
    assert.deepEqual(titleOf(null, ['v6.8.1']), [['v6.8.1', 'v6.8.1']], 'a folder with no hub page');
    assert.deepEqual(listHubReports(null, []), []);
  });

  it('does not read a commented-out link, and ends an unclosed one at the next', () => {
    assert.deepEqual(titleOf('<!-- <a href="./v9.9.9/">Hidden</a> --><a href="./v1.0.0/">One<a href="./v2.0.0/">Two</a>'), [['v2.0.0', 'Two'], ['v1.0.0', 'One']]);
    assert.deepEqual(titleOf('<a href="./v1.0.0/">One</a><!-- <a href="./v9.9.9/">never closed</a>'), [['v1.0.0', 'One']]);
  });

  it('keeps a long title short', () => {
    const [r] = listHubReports(`<a href="./v1.0.0/">${'word '.repeat(100)}</a>`, []);
    assert.ok(r.title.length <= 200 && r.title.endsWith('…'), r.title);
  });

  it('answers a broken page in time that grows with its length, not its square', () => {
    const broken = (n) => [
      '<a '.repeat(n), '<a href="./v1.0.0/">'.repeat(n / 4), '<!--'.repeat(n), `<a href="./v1.0.0/">${'<h1>'.repeat(n)}`
    ];
    const started = process.hrtime.bigint();
    for (const html of broken(200000)) listHubReports(html, []);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 5000, `took ${Math.round(ms)} ms`);
  });
});

describe('declaredSprintVersion: the sprint a prose lane queue names in its title (#4310)', () => {
  it('reads every title style in use, with no car table in the file', () => {
    for (const [title, version] of [
      ['# Active Sprint: `v6.8.26`, a patch: start of new versions.', 'v6.8.26'],
      ['# Active Sprint: v6.8.26, a patch', 'v6.8.26'],
      ['# Current Sprint: `v6.8.27`, a patch', 'v6.8.27'],
      ['# Active Sprint — `v6.8.23` Pre-v6.9.0 Leg 7', 'v6.8.23'],
      ['# LANE_QUEUE — Active Sprint `v6.8.4` (`Milestone #137`)', 'v6.8.4']
    ]) {
      const text = `${title}\n\n- **Prior Sprint (\`v6.0.0\`) Closure:** done.\n`;
      assert.equal(tracker.declaredSprintVersion(text), version, title);
      assert.equal(tracker.parseSprintDataFromLaneQueue(text).version, null, 'the board still needs cars');
    }
  });

  it('names none for a finished sprint, a version further down, or no text', () => {
    for (const text of ['# Completed Sprint — `v6.8.18` Leg 2', '# Prior Sprint — `v6.8.16` SHIPPED', '# Notes\n\nThe Active Sprint: `v6.8.1`',
      '# Active Sprint planning for the next v6.9.0', '', null]) {
      assert.equal(tracker.declaredSprintVersion(text), null, String(text));
    }
  });

  it('gives the title\'s version to a car table that names none', () => {
    const data = tracker.parseSprintDataFromLaneQueue('# Current Sprint: `v6.8.27`\n\n| Car | Issue | Status |\n|---|---|---|\n| A | #1 | ACTIVE |\n');
    assert.equal(data.version, 'v6.8.27');
    assert.deepEqual(data.cars.map((c) => c.id), ['A']);
  });
});

describe('sprint-report-sources: the version and the numbers of a sprint with no car on record (#4310)', () => {
  it('newestVersion compares by number and passes over everything that is not one version', () => {
    assert.equal(newestVersion(['v6.8.9', '6.8.10', 'v6.7.99', 'v6.5.8-v6.9.0-retrospective', '7.0', null, 'x']), 'v6.8.10');
    assert.equal(newestVersion([]), null);
    assert.equal(newestVersion(['7.0']), null);
  });

  it('releaseFor finds a release written with or without its v', () => {
    const releases = [{ version: '6.8.1' }, null, { version: 'v6.8.2' }];
    assert.equal(releaseFor(releases, 'v6.8.1'), releases[0]);
    assert.equal(releaseFor(releases, '6.8.2'), releases[2]);
    assert.equal(releaseFor(releases, 'v6.8.3'), null);
    assert.equal(releaseFor(undefined, 'v6.8.3'), null);
  });

  const roadmapData = { releases: [{ version: '6.8.26', trains: [{ cars: [1] }, { cars: [2] }] }] };
  const feedDoc = { releases: [{ version: 'v6.8.26', issues: [{ state: 'closed' }, { state: 'closed' }, { state: 'dropped' }, { state: 'open' }] }] };

  it('takes what the sprint\'s own report states first', () => {
    assert.deepEqual(recordedHeroKpis({ version: 'v6.8.26', reportHtml: report('v6.8.26'), roadmapData, feedDoc, releaseCommit: 'abc' }), {
      issuesClosed: 18, builderPRs: 3, waves: 2, fileCollisions: null, reviewRounds: null, cycleTimeHours: null, netLOC: 1200, releaseCommit: 'abc'
    });
  });

  it('counts a running sprint\'s closed issues in the live feed, dropped ones not among them', () => {
    const kpis = recordedHeroKpis({ version: 'v6.8.26', reportHtml: '<html>LIVE TRACKING</html>', roadmapData, feedDoc });
    assert.equal(kpis.issuesClosed, 2);
    assert.equal(kpis.waves, 2);
    assert.equal(kpis.builderPRs, null, 'no source states it, so it is unknown, not 0');
    assert.equal(kpis.netLOC, null);
  });

  it('knows nothing from another version\'s sources, broken metrics, or no source', () => {
    const nothing = { issuesClosed: null, builderPRs: null, waves: null, fileCollisions: null, reviewRounds: null, cycleTimeHours: null, netLOC: null, releaseCommit: null };
    assert.deepEqual(recordedHeroKpis({ version: 'v6.8.27', reportHtml: report('v6.8.26'), roadmapData, feedDoc }), nothing);
    assert.deepEqual(recordedHeroKpis({ version: 'v6.8.26', reportHtml: report('v6.8.26').replace('{', '{,') }), nothing);
    assert.deepEqual(recordedHeroKpis({ version: 'v6.8.26', reportHtml: report('v6.8.26', { completion: null, diff: { net_repo_insertions: '5' } }) }), nothing);
    assert.deepEqual(recordedHeroKpis({ version: 'v6.8.26' }), nothing);
  });
});

describe('_reportFreshness: a sprint newer than the running platform is in progress, not historical (#4310)', () => {
  it('compares by number', () => {
    assert.deepEqual(tracker._reportFreshness('v6.8.10', '6.8.9'), { stale: false, staleReason: null });
    assert.equal(tracker._reportFreshness('v6.8.9', '6.8.10').stale, true);
  });
});

describe('GET /api/sprint-reports/:version with no car on record (#4310)', () => {
  /**
   * One request through a router with the given deps.
   * @param {object} deps
   * @param {string} [version]
   * @returns {Promise<object>} The response's `report`.
   */
  async function ask(deps, version = 'current') {
    const req = new EventEmitter();
    Object.assign(req, { method: 'GET', url: `/api/sprint-reports/${version}`, headers: { host: 'localhost' } });
    const state = {};
    const router = createSprintWaveRouter(deps);
    await new Promise((resolve) => { setImmediate(resolve); }); // the router's first feed read
    await router.handle(req, { writeHead: (s) => { state.status = s; }, end: (b) => { state.body = b; } });
    assert.equal(state.status, 200, state.body);
    return JSON.parse(state.body).report;
  }

  const feed = (repo) => async () => ({ ok: true, doc: { repo, releases: [{ version: 'v6.8.27', issues: [{ state: 'closed' }] }] } });
  const base = {
    getSprintDataForVersion: async () => ({ version: 'v6.8.27', cars: [], pullRequests: [], waves: [], releaseCommit: null }),
    getRoadmapData: async () => ({ repo: 'Acme/App', data: { releases: [{ version: '6.8.27', trains: [{ cars: [1] }] }] } }),
    getReleaseCommit: async () => 'abc123'
  };

  it('answers the recorded numbers, and leaves the unknown ones null', async () => {
    const r = await ask({ ...base, getRoadmapFeed: feed('acme/app'), getPlatformVersion: async () => '6.8.26' });
    assert.equal(r.version, 'v6.8.27');
    assert.deepEqual(r.heroKpis, {
      issuesClosed: 1, builderPRs: null, waves: 1, fileCollisions: null, reviewRounds: null, cycleTimeHours: null, netLOC: null, releaseCommit: 'abc123'
    });
    assert.equal(r.stale, false);
  });

  it('reads the sprint\'s own report page', async () => {
    const r = await ask({ ...base, getSprintReportHtml: async (version) => report(version) });
    assert.equal(r.heroKpis.issuesClosed, 18);
    assert.equal(r.heroKpis.netLOC, 1200);
  });

  it('never counts the feed of another repository, nor for a roadmap that names none', async () => {
    assert.equal((await ask({ ...base, getRoadmapFeed: feed('acme/other') })).heroKpis.issuesClosed, null);
    for (const repo of [null, 'not a repo']) {
      const r = await ask({ ...base, getRoadmapData: async () => ({ repo, data: { releases: [] } }), getRoadmapFeed: feed('acme/app') });
      assert.equal(r.heroKpis.issuesClosed, null, String(repo));
    }
  });

  it('a report reader with no status source adds no sync verdict to the board', async () => {
    const req = new EventEmitter();
    Object.assign(req, { method: 'GET', url: '/api/sprint-waves', headers: { host: 'localhost' } });
    const state = {};
    const router = createSprintWaveRouter({
      getSprintData: async () => ({ version: 'v6.8.27', cars: [], lanes: [], pullRequests: [], waves: [] }),
      getSprintReportHtml: async () => '<html>LIVE TRACKING</html>'
    });
    await router.handle(req, { writeHead: (s) => { state.status = s; }, end: (b) => { state.body = b; } });
    assert.equal(state.status, 200);
    assert.ok(!('roadmapSyncStatus' in JSON.parse(state.body).snapshot), state.body);
  });

  it('still counts the cars where there are any, and asks no other source', async () => {
    const r = await ask({
      ...base,
      getSprintDataForVersion: async () => ({ version: 'v6.8.27', cars: [{ id: 'a', issues: [{ id: 1, state: 'closed' }, { id: 2, state: 'open' }] }], pullRequests: [{}], waves: [] }),
      getRoadmapData: async () => { throw new Error('not needed'); }
    });
    assert.equal(r.heroKpis.issuesClosed, 1);
    assert.equal(r.heroKpis.builderPRs, 1);
    assert.equal(r.heroKpis.reviewRounds, 0);
  });
});

describe('the Reports tab draws what is known (#4310)', () => {
  const G = loadV6Shell();
  const draw = (r, ui = null) => G.tcV6WorkspacePanelContent('reports', { ok: true, data: { report: r } }, ui);

  it('says that no sprint is on record instead of an unknown version with zeros', () => {
    const html = draw({ version: null, platformVersion: '6.8.26', heroKpis: { issuesClosed: 0, builderPRs: 0 } });
    assert.match(html, /<p class="v6-workspace-empty">No sprint is on record here yet\.<\/p>/);
    assert.match(html, /Live platform v6\.8\.26/);
    assert.doesNotMatch(html, /unknown|<dl/);
  });

  it('draws an unknown number as a dash and a real zero as 0', () => {
    const html = draw({ version: 'v6.8.27', heroKpis: { issuesClosed: 0, builderPRs: null } });
    assert.match(html, /Version v6\.8\.27/);
    assert.match(html, /<dt>Issues closed<\/dt><dd>0<\/dd>/);
    assert.match(html, /<dt>Builder PRs<\/dt><dd>—<\/dd>/);
  });

  it('keeps a report\'s title and version apart in the text itself', () => {
    const text = (reports) => sprintWaveUi.renderSprintReportsCatalog({ reports }).replace(/<[^>]+>/g, '');
    assert.equal(text([{ id: 'v6.7.5', title: 'Wave isolation', version: 'v6.7.5', url: 'https://x.example/' }]), 'Wave isolation v6.7.5');
    assert.equal(text([{ id: 'v6.7.5', title: 'v6.7.5', version: 'v6.7.5' }]), 'v6.7.5', 'the same version is not said twice');
    assert.match(draw({ version: 'v1.0.0', reports: [{ id: 'v6.7.5', title: 'Wave isolation', version: 'v6.7.5' }] }, sprintWaveUi),
      /<span>Wave isolation<\/span> <span class="sprint-report-version">v6\.7\.5<\/span>/);
  });
});

describe('GET /api/sprint-waves and the sprint\'s report page (#4310)', () => {
  it('reads the page only beside a sync status, the one thing the board checks it against', async () => {
    const asked = [];
    const deps = {
      getSprintData: async () => ({ version: 'v6.8.27', cars: [], pullRequests: [], waves: [] }),
      getSprintReportHtml: async (version) => { asked.push(version); return report(version); }
    };
    const board = async (over) => {
      const req = Object.assign(new EventEmitter(), { method: 'GET', url: '/api/sprint-waves', headers: { host: 'localhost' } });
      const state = {};
      await createSprintWaveRouter({ ...deps, ...over }).handle(req, { writeHead: (s) => { state.status = s; }, end: (b) => { state.body = b; } });
      assert.equal(state.status, 200, state.body);
      return JSON.parse(state.body);
    };
    await board({});
    assert.deepEqual(asked, []);
    await board({ getSyncStatus: async () => ({ ok: true }) });
    assert.deepEqual(asked, ['v6.8.27']);
  });
});
