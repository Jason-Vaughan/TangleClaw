'use strict';

/**
 * #3325 (Fleet/Workspace Document & Wave Isolation): `createSprintWaveRouter`'s
 * own `resolveScope` dep -- resolved once per request for `GET
 * /api/sprint-waves`, `GET /api/sprint-reports/:version` and `GET
 * /api/sprint-waves/github-activity`, then threaded into every other scoped
 * dep call those three handlers make. `test/native-sprint-tracker.test.js`
 * already covers this router's non-scoping behavior end to end (dispatch
 * state, the roadmap snapshot, #3134/#3162/#3164/#3166/#3175's own threading);
 * this file is scoped to #3325's own addition: that `resolveScope`'s result
 * actually reaches every dep that needs it, and that omitting the dep keeps
 * every existing caller's behavior exactly as it was before #3325 (every dep
 * sees `{}` rather than `undefined`, so a dep reading `scope.sharedDir` never
 * throws on a caller that supplies none of this).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createSprintWaveRouter } = require('../lib/routes/sprint-wave-routes');
const roadmapFeed = require('../lib/roadmap-feed');

/** @returns {{res: object, status: () => (number|null), json: () => (*|null)}} */
function fakeRes() {
  const state = { status: null, body: null };
  const res = {
    writeHead(status) { state.status = status; },
    end(body) { state.body = body; }
  };
  return {
    res,
    status: () => state.status,
    json: () => (state.body ? JSON.parse(state.body) : null)
  };
}

/**
 * A minimal fake `http.IncomingMessage`, same shape
 * `test/native-sprint-tracker.test.js`'s own `fakeReq` uses: a real
 * `EventEmitter` (so `parseBody`'s listeners attach cleanly) plus `method`,
 * `url` and `headers`. `headers` is overridable so a test can assert
 * `resolveScope` actually receives the real request object, not a copy.
 * @param {string} method
 * @param {string} url
 * @param {object} [headers]
 * @returns {EventEmitter}
 */
function fakeReq(method, url, headers) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers || { host: 'localhost' };
  return req;
}

describe('sprint-wave-routes: #3325 scope threading', () => {
  it('GET /api/sprint-waves resolves scope once and threads it into every scoped dep', async () => {
    const seen = {};
    const scope = { projectId: 7, fleetId: 'TiLT-Fleet', groupId: 'g1', projectPath: '/p', sharedDir: '/shared' };
    const router = createSprintWaveRouter({
      resolveScope: (req) => { seen.resolveScopeReq = req; return scope; },
      getSprintData: async (s) => { seen.getSprintData = s; return { waves: [], cars: [], lanes: [], pullRequests: [] }; },
      getRoadmapData: async (s) => { seen.getRoadmapData = s; return { data: { releases: [] }, repo: null, source: 'fallback' }; },
      getShippedVersions: async (s) => { seen.getShippedVersions = s; return []; },
      getReports: async (s) => { seen.getReports = s; return []; },
      getSyncStatus: async (s) => { seen.getSyncStatus = s; return null; },
      getReportsHubHtml: async (s) => { seen.getReportsHubHtml = s; return null; }
    });
    const req = fakeReq('GET', '/api/sprint-waves');
    const { res, status } = fakeRes();
    await router.handle(req, res);
    assert.equal(status(), 200);
    assert.equal(seen.resolveScopeReq, req);
    for (const dep of ['getSprintData', 'getRoadmapData', 'getShippedVersions', 'getReports', 'getSyncStatus', 'getReportsHubHtml']) {
      assert.deepEqual(seen[dep], scope, `${dep} did not receive the resolved scope`);
    }
  });

  it('GET /api/sprint-waves threads the resolved scope into getSprintReportHtml, keyed off the resolved version', async () => {
    const scope = { projectId: 3, fleetId: null, groupId: null, projectPath: null, sharedDir: '/shared' };
    let seenScope = null;
    let seenVersion = null;
    const router = createSprintWaveRouter({
      resolveScope: () => scope,
      getSprintData: async () => ({ version: 'v1.2.3', waves: [], cars: [], lanes: [], pullRequests: [] }),
      getSyncStatus: async () => null, // the board reads the report only beside it (#4310)
      getSprintReportHtml: async (version, s) => { seenVersion = version; seenScope = s; return null; }
    });
    const { res } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    assert.equal(seenVersion, 'v1.2.3');
    assert.deepEqual(seenScope, scope);
  });

  it('GET /api/sprint-waves passes {} to every scoped dep when resolveScope is omitted, unchanged from before #3325', async () => {
    const seen = {};
    const router = createSprintWaveRouter({
      getSprintData: async (s) => { seen.getSprintData = s; return { waves: [], cars: [], lanes: [], pullRequests: [] }; },
      getRoadmapData: async (s) => { seen.getRoadmapData = s; return null; },
      getShippedVersions: async (s) => { seen.getShippedVersions = s; return []; },
      getReports: async (s) => { seen.getReports = s; return []; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    assert.equal(status(), 200);
    for (const dep of ['getSprintData', 'getRoadmapData', 'getShippedVersions', 'getReports']) {
      assert.deepEqual(seen[dep], {}, `${dep} should have received {} with no resolveScope dep`);
    }
  });

  it('GET /api/sprint-reports/:version resolves scope once and threads it into getSprintDataForVersion, getReports, getReleaseCommit, getSprintReportHtml', async () => {
    const seen = {};
    const scope = { projectId: 11, fleetId: 'TiLT-Fleet', groupId: 'g2', projectPath: '/other-project', sharedDir: '/other-shared' };
    const router = createSprintWaveRouter({
      resolveScope: () => scope,
      getSprintDataForVersion: async (version, s) => { seen.getSprintDataForVersion = s; return { version, cars: [], pullRequests: [] }; },
      getReports: async (s) => { seen.getReports = s; return []; },
      getReleaseCommit: async (version, s) => { seen.getReleaseCommit = s; return null; },
      getSprintReportHtml: async (version, s) => { seen.getSprintReportHtml = s; return null; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-reports/v6.6.6'), res);
    assert.equal(status(), 200);
    for (const dep of ['getSprintDataForVersion', 'getReports', 'getReleaseCommit', 'getSprintReportHtml']) {
      assert.deepEqual(seen[dep], scope, `${dep} did not receive the resolved scope`);
    }
  });

  it('GET /api/sprint-reports/:version passes {} to every scoped dep when resolveScope is omitted, unchanged from before #3325', async () => {
    const seen = {};
    const router = createSprintWaveRouter({
      getSprintDataForVersion: async (version, s) => { seen.getSprintDataForVersion = s; return { version, cars: [], pullRequests: [] }; },
      getReports: async (s) => { seen.getReports = s; return []; },
      getReleaseCommit: async (version, s) => { seen.getReleaseCommit = s; return null; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-reports/v6.6.6'), res);
    assert.equal(status(), 200);
    for (const dep of ['getSprintDataForVersion', 'getReports', 'getReleaseCommit']) {
      assert.deepEqual(seen[dep], {}, `${dep} should have received {} with no resolveScope dep`);
    }
  });

  it('GET /api/sprint-reports/:version refuses a malformed version 400 without ever resolving scope (#3087 ordering preserved)', async () => {
    let resolved = false;
    const router = createSprintWaveRouter({
      resolveScope: () => { resolved = true; return {}; },
      getSprintDataForVersion: async () => null
    });
    const { res, status, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-reports/not-a-version'), res);
    assert.equal(status(), 400);
    assert.equal(json().code, 'BAD_REQUEST');
    assert.equal(resolved, false);
  });

  it('GET /api/sprint-reports/:version calls getPlatformVersion (no scope argument -- the live version is installation-wide) once a report is found (#3654)', async () => {
    let calls = 0;
    const router = createSprintWaveRouter({
      getSprintDataForVersion: async (version) => ({ version, cars: [], pullRequests: [] }),
      getPlatformVersion: async (...args) => { calls += 1; assert.equal(args.length, 0, 'no scope or version argument'); return 'v6.6.6'; }
    });
    const { res, status, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-reports/v6.6.6'), res);
    assert.equal(status(), 200);
    assert.equal(calls, 1);
    assert.equal(json().report.platformVersion, 'v6.6.6');
    assert.equal(json().report.stale, false);
  });

  it('GET /api/sprint-waves/github-activity resolves scope once and threads it into getGithubActivity', async () => {
    const scope = { projectId: 9, fleetId: 'TiLT-Fleet', groupId: null, projectPath: null, sharedDir: null };
    let seenScope = null;
    const router = createSprintWaveRouter({
      resolveScope: () => scope,
      getGithubActivity: async (s) => { seenScope = s; return { ok: true, repo: 'a/b', pullRequests: [] }; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves/github-activity'), res);
    assert.equal(status(), 200);
    assert.deepEqual(seenScope, scope);
  });

  it('GET /api/sprint-waves/github-activity passes {} to getGithubActivity when resolveScope is omitted, unchanged from before #3325', async () => {
    let seenScope = 'unset';
    const router = createSprintWaveRouter({
      getGithubActivity: async (s) => { seenScope = s; return { ok: true, repo: 'a/b', pullRequests: [] }; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves/github-activity'), res);
    assert.equal(status(), 200);
    assert.deepEqual(seenScope, {});
  });

  it('GET /api/sprint-waves/github-activity answers 503 with no getGithubActivity dep, never calling resolveScope', async () => {
    let resolved = false;
    const router = createSprintWaveRouter({ resolveScope: () => { resolved = true; return {}; } });
    const { res, status, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves/github-activity'), res);
    assert.equal(status(), 503);
    assert.equal(json().code, 'NOT_CONFIGURED');
    assert.equal(resolved, false);
  });
});

describe('sprint-wave-routes: a named scope that resolves to nothing fails closed (#3465)', () => {
  /** A resolver answer naming nothing, as server.js gives for a group the caller cannot see. */
  const NULL_SCOPE = { projectId: null, fleetId: null, groupId: null, projectPath: null, sharedDir: null, memberProjectIds: null, projectName: null, groupName: null };

  /** Every data dep throws: the fail-closed path must not ask any of them. */
  function throwingDeps(extra) {
    const boom = (name) => () => { throw new Error(`${name} must not be called for an unresolved named scope`); };
    return Object.assign({
      getSprintData: boom('getSprintData'),
      getSprintDataForVersion: boom('getSprintDataForVersion'),
      getRoadmapData: boom('getRoadmapData'),
      getShippedVersions: boom('getShippedVersions'),
      getReports: boom('getReports'),
      getSyncStatus: boom('getSyncStatus'),
      getReportsHubHtml: boom('getReportsHubHtml'),
      getSprintReportHtml: boom('getSprintReportHtml'),
      // #3654: the new platform-version dep must fail closed the same way
      // every other scoped/report dep already does.
      getPlatformVersion: boom('getPlatformVersion')
    }, extra);
  }

  for (const query of ['?projectId=74', '?projectId=74&groupId=1', '?groupId=1', '?fleetId=TangleClaw-shared']) {
    it(`GET /api/sprint-waves${query} with an all-null resolved scope answers an empty, unresolved sprint and reads nothing`, async () => {
      const router = createSprintWaveRouter(throwingDeps({ resolveScope: () => NULL_SCOPE }));
      const { res, status, json } = fakeRes();
      await router.handle(fakeReq('GET', `/api/sprint-waves${query}`), res);
      assert.equal(status(), 200);
      const body = json();
      assert.equal(body.scopeResolved, false);
      assert.deepEqual(body.waves, []);
      assert.ok(body.snapshot && typeof body.snapshot === 'object', 'the response keeps its shape');
      assert.equal(body.projectName, null);
      assert.equal(body.groupName, null);
    });
  }

  it('GET /api/sprint-reports/current?projectId=74 with an all-null resolved scope is 404 and reads nothing', async () => {
    const router = createSprintWaveRouter(throwingDeps({ resolveScope: () => NULL_SCOPE }));
    const { res, status, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-reports/current?projectId=74'), res);
    assert.equal(status(), 404);
    assert.equal(json().code, 'NOT_FOUND');
  });

  it('an UNSCOPED read (no query) still gets the global data: the home view is unchanged (#3345)', async () => {
    let asked = null;
    const router = createSprintWaveRouter({
      resolveScope: () => NULL_SCOPE,
      getSprintData: async (s) => { asked = s; return { waves: [['a']], cars: [], lanes: [], pullRequests: [] }; }
    });
    const { res, status, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    assert.equal(status(), 200);
    assert.deepEqual(asked, NULL_SCOPE);
    assert.deepEqual(json().waves, [['a']]);
    assert.equal('scopeResolved' in json(), false, 'the normal response shape is unchanged');
  });

  it('an empty query value names nothing (`?projectId=` is the unscoped read)', async () => {
    let asked = false;
    const router = createSprintWaveRouter({
      resolveScope: () => NULL_SCOPE,
      getSprintData: async () => { asked = true; return { waves: [], cars: [], lanes: [], pullRequests: [] }; }
    });
    const { res } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves?projectId='), res);
    assert.equal(asked, true);
  });

  // PRR-A/PRR-B on PR #3530: a named part counts only when it resolved to a
  // REAL, MATCHING entity (the resolver fills the name only for one that exists).
  for (const [label, url, scope] of [
    ['a project that exists, the same id the request named', '/api/sprint-waves?projectId=74',
      { ...NULL_SCOPE, projectId: 74, projectName: 'TangleClaw' }],
    ['a group that exists, the same id the request named (an empty member list is still a narrowing)', '/api/sprint-waves?groupId=1',
      { ...NULL_SCOPE, groupId: '1', groupName: 'TangleClaw-shared', memberProjectIds: [] }],
    ['both, each resolved', '/api/sprint-waves?projectId=74&groupId=1',
      { ...NULL_SCOPE, projectId: 74, projectName: 'TangleClaw', groupId: '1', groupName: 'TangleClaw-shared', memberProjectIds: [74] }]
  ]) {
    it(`a named scope that resolves to ${label} proceeds normally`, async () => {
      let asked = null;
      const router = createSprintWaveRouter({
        resolveScope: () => scope,
        getSprintData: async (sc) => { asked = sc; return { waves: [], cars: [], lanes: [], pullRequests: [] }; }
      });
      const { res, status, json } = fakeRes();
      await router.handle(fakeReq('GET', url), res);
      assert.equal(status(), 200);
      assert.deepEqual(asked, scope);
      assert.equal('scopeResolved' in json(), false);
    });
  }

  it('a bound caller naming ANOTHER project fails closed: the resolver\'s substitute (its own project) is not the project asked for (PRR on PR #3530)', async () => {
    const substituted = { ...NULL_SCOPE, projectId: 12, projectName: 'OwnProject' };
    const router = createSprintWaveRouter(throwingDeps({ resolveScope: () => substituted }));
    const { res, status, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves?projectId=74'), res);
    assert.equal(status(), 200);
    assert.equal(json().scopeResolved, false);
    assert.deepEqual(json().waves, []);
  });

  for (const [label, url, scope] of [
    ['an UNKNOWN project (id kept, no name: the resolver found no such project)', '/api/sprint-waves?projectId=99999',
      { ...NULL_SCOPE, projectId: 99999 }],
    ['an UNKNOWN group (id kept, empty member list, no name) -- used to fall through to the GLOBAL queue', '/api/sprint-waves?groupId=no-such-group',
      { ...NULL_SCOPE, groupId: 'no-such-group', memberProjectIds: [] }],
    ['a group the caller may not see (dropped to null)', '/api/sprint-waves?groupId=1',
      { ...NULL_SCOPE }],
    ['a group SUBSTITUTED by the resolver (a bound caller naming an unknown or inaccessible group gets its own project group back)', '/api/sprint-waves?groupId=no-such-group',
      { ...NULL_SCOPE, projectId: 12, projectName: 'OwnProject', groupId: '7', groupName: 'own-fleet', memberProjectIds: [12] }],
    ['a resolved project but an UNKNOWN group named alongside it', '/api/sprint-waves?projectId=74&groupId=no-such-group',
      { ...NULL_SCOPE, projectId: 74, projectName: 'TangleClaw', groupId: 'no-such-group', memberProjectIds: [] }],
    ['any named fleetId (the resolver cannot validate a fleet; fail closed)', '/api/sprint-waves?fleetId=TangleClaw-shared',
      { ...NULL_SCOPE, fleetId: 'TangleClaw-shared' }]
  ]) {
    it(`fails closed for ${label}, reading no data source`, async () => {
      const router = createSprintWaveRouter(throwingDeps({ resolveScope: () => scope }));
      const { res, status, json } = fakeRes();
      await router.handle(fakeReq('GET', url), res);
      assert.equal(status(), 200);
      assert.equal(json().scopeResolved, false);
      assert.deepEqual(json().waves, []);
    });
  }

  // PRR-B on PR #3530: with NO resolveScope configured, a NAMED scope cannot
  // be resolved at all, and every data source would read the default {}
  // ("everything") -- so it fails closed on every scoped route, before any
  // data source runs. An unscoped request is unchanged.
  for (const [route, url, expectStatus] of [
    ['sprint-waves', '/api/sprint-waves?projectId=74', 200],
    ['sprint-waves (groupId)', '/api/sprint-waves?groupId=1', 200],
    ['sprint-reports', '/api/sprint-reports/current?projectId=74', 404],
    ['github-activity', '/api/sprint-waves/github-activity?projectId=74', 404]
  ]) {
    it(`with NO resolveScope dep, a named scope fails closed on ${route} and reads no data source`, async () => {
      const router = createSprintWaveRouter(throwingDeps({
        getGithubActivity: () => { throw new Error('getGithubActivity must not be called for an unresolvable named scope'); }
      }));
      const { res, status, json } = fakeRes();
      await router.handle(fakeReq('GET', url), res);
      assert.equal(status(), expectStatus);
      if (expectStatus === 200) {
        assert.equal(json().scopeResolved, false);
        assert.deepEqual(json().waves, []);
      } else {
        assert.equal(json().code, 'NOT_FOUND');
      }
    });
  }

  it('with NO resolveScope dep, an UNSCOPED request is unchanged: the router passes {} as before #3325', async () => {
    let asked = null;
    const router = createSprintWaveRouter({
      getSprintData: async (sc) => { asked = sc; return { waves: [], cars: [], lanes: [], pullRequests: [] }; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    assert.equal(status(), 200);
    assert.deepEqual(asked, {});
  });
});

describe('sprint-wave-routes: GitHub activity fails closed on a named scope that resolves to nothing (#3465, PRR on PR #3530)', () => {
  const NULL_SCOPE = { projectId: null, fleetId: null, groupId: null, projectPath: null, sharedDir: null, memberProjectIds: null, projectName: null, groupName: null };

  for (const query of ['?projectId=74', '?groupId=1', '?fleetId=TangleClaw-shared', '?projectId=74&groupId=1']) {
    it(`GET /api/sprint-waves/github-activity${query} with an all-null resolved scope is 404 and NEVER calls the activity source`, async () => {
      let called = false;
      const router = createSprintWaveRouter({
        resolveScope: () => NULL_SCOPE,
        getGithubActivity: async () => { called = true; return { ok: true, repo: 'server/own-repo', pulls: [{ number: 1 }] }; }
      });
      const { res, status, json } = fakeRes();
      await router.handle(fakeReq('GET', `/api/sprint-waves/github-activity${query}`), res);
      assert.equal(status(), 404);
      assert.equal(json().code, 'NOT_FOUND');
      assert.equal(called, false, 'the server-credentialed activity source was never asked');
      assert.equal(JSON.stringify(json()).includes('own-repo'), false, 'nothing about the fallback repo leaks');
    });
  }

  it('an UNKNOWN project named to github-activity is 404 and never reaches the activity source', async () => {
    let called = false;
    const router = createSprintWaveRouter({
      resolveScope: () => ({ ...NULL_SCOPE, projectId: 99999 }),
      getGithubActivity: async () => { called = true; return { ok: true }; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves/github-activity?projectId=99999'), res);
    assert.equal(status(), 404);
    assert.equal(called, false);
  });

  it('an unscoped activity read still reaches the activity source (unchanged)', async () => {
    let asked = null;
    const router = createSprintWaveRouter({
      resolveScope: () => NULL_SCOPE,
      getGithubActivity: async (s) => { asked = s; return { ok: true }; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves/github-activity'), res);
    assert.equal(status(), 200);
    assert.deepEqual(asked, NULL_SCOPE);
  });

  it('a named scope that resolves proceeds to the activity source with that scope', async () => {
    const scope = { ...NULL_SCOPE, projectId: 74, projectName: 'TangleClaw' };
    let asked = null;
    const router = createSprintWaveRouter({
      resolveScope: () => scope,
      getGithubActivity: async (s) => { asked = s; return { ok: true }; }
    });
    const { res, status } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves/github-activity?projectId=74'), res);
    assert.equal(status(), 200);
    assert.deepEqual(asked, scope);
  });

  it('with no activity source configured, the 503 NOT_CONFIGURED answer is unchanged', async () => {
    const router = createSprintWaveRouter({ resolveScope: () => NULL_SCOPE });
    const { res, status, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves/github-activity?projectId=74'), res);
    assert.equal(status(), 503);
    assert.equal(json().code, 'NOT_CONFIGURED');
  });
});

describe('sprint-wave-routes: Sprint & Cars fallback board from the live roadmap feed (#3749)', () => {
  const emptySprintData = { cars: [], lanes: [], pullRequests: [], waves: [] };
  const feedDoc = {
    schema: 'tc.roadmap-feed/v1',
    releases: [
      {
        version: 'v6.8.13', title: 'v6.8.13: Shipped', state: 'closed', shipped: true,
        issues: [{ number: 1, title: 'already done', url: 'u1', state: 'closed', label: 'Completed' }]
      },
      {
        version: 'v6.9.0', title: 'v6.9.0: Active', state: 'open', shipped: false,
        issues: [
          { number: 10, title: 'not started yet', url: 'u10', state: 'open', label: 'Not started' },
          { number: 11, title: 'under review', url: 'u11', state: 'in-review', label: 'In review' },
          { number: 12, title: 'blocked on changes', url: 'u12', state: 'blocked', label: 'Blocked' }
        ]
      }
    ]
  };

  /** Lets a fire-and-forget `Promise.resolve().then(...)` chain settle before the next assertion. */
  function flush() {
    return new Promise((resolve) => { setImmediate(resolve); });
  }

  it('leaves an empty dispatch/snapshot.cars exactly as before #3749 when getRoadmapFeed is not configured', async () => {
    const router = createSprintWaveRouter({ getSprintData: async () => emptySprintData });
    const { res, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    const body = json();
    assert.deepEqual(body.dispatch, {});
    assert.deepEqual(body.snapshot.cars, []);
  });

  it('a COLD request answers empty promptly (bounded by coldFeedTimeoutMs), never hanging the route, when the feed stalls (#3749, PRR-B Round 3)', async () => {
    let resolveFeed;
    const router = createSprintWaveRouter({
      getSprintData: async () => emptySprintData,
      getRoadmapFeed: () => new Promise((resolve) => { resolveFeed = resolve; }),
      coldFeedTimeoutMs: 20
    });
    const { res, json } = fakeRes();
    const started = Date.now();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    const elapsedMs = Date.now() - started;
    assert.deepEqual(json().dispatch, {}, 'a stalled feed must answer empty, not hang the route');
    assert.ok(elapsedMs < 500, `expected the bound (20ms) to be respected, took ${elapsedMs}ms`);
    resolveFeed({ ok: true, doc: feedDoc }); // let the still-in-flight promise settle before this test ends
    await flush();
  });

  it('the VERY FIRST request already populates the board once the eager warm-up (kicked off at router construction) has resolved (#3749, PRR-B Round 2)', async () => {
    const router = createSprintWaveRouter({
      getSprintData: async () => emptySprintData,
      getRoadmapFeed: async () => ({ ok: true, doc: feedDoc })
    });
    // Real wall-clock time elapses between server boot (router construction,
    // which kicks off the eager warm-up) and an operator's first real visit
    // -- simulated here by letting the already-in-flight promise settle
    // before the FIRST request this router ever answers.
    await flush();
    const { res, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    const body = json();
    // Only the active (not-yet-shipped) release's issues become cars -- the already-shipped one does not.
    assert.deepEqual(Object.keys(body.dispatch).sort(), ['gh-10', 'gh-11', 'gh-12']);
    assert.equal(body.dispatch['gh-10'].stage, 'unassigned');
    assert.equal(body.dispatch['gh-11'].stage, 'in-review');
    assert.equal(body.dispatch['gh-12'].stage, 'blocked');
    const carIds = body.snapshot.cars.map((c) => c.id);
    assert.ok(carIds.includes('gh-10') && carIds.includes('gh-11') && carIds.includes('gh-12'));
  });

  it('the LITERAL very first request (zero elapsed time, zero flush) still populates via the bounded awaitWarm fallback (#3749, PRR-B Round 3)', async () => {
    const router = createSprintWaveRouter({
      getSprintData: async () => emptySprintData,
      getRoadmapFeed: async () => ({ ok: true, doc: feedDoc })
    });
    // No await/flush at all between construction and this request -- proves
    // the bounded awaitWarm path (not just a long-elapsed eager warm-up)
    // is what makes the literal first request work when the real fetch
    // happens to resolve quickly.
    const { res, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    assert.deepEqual(Object.keys(json().dispatch).sort(), ['gh-10', 'gh-11', 'gh-12']);
  });

  it('real wave-run cars are never overridden by the feed, even once the eager warm-up has cached it', async () => {
    // #3749 (PRR-B Round 2): the cache is warmed eagerly at router
    // construction (so a real operator's first visit is often already
    // warm) regardless of whether this router ends up having real cars --
    // the fallback itself still only ever fires when `dispatch` is empty.
    const router = createSprintWaveRouter({
      getSprintData: async () => ({
        cars: [{ id: 'V1-W1-C', version: '6.9.0', issues: [{ id: 1, state: 'open' }] }],
        lanes: [], pullRequests: [], waves: []
      }),
      getRoadmapFeed: async () => ({ ok: true, doc: feedDoc })
    });
    await flush(); // let the eager warm-up resolve
    const { res, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    assert.deepEqual(Object.keys(json().dispatch), ['V1-W1-C']);
  });

  it('leaves dispatch empty when the feed has no still-open release to fall back to', async () => {
    const router = createSprintWaveRouter({
      getSprintData: async () => emptySprintData,
      getRoadmapFeed: async () => ({ ok: true, doc: { releases: [feedDoc.releases[0]] } }),
      coldFeedTimeoutMs: 20
    });
    const { res: res1 } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res1);
    await flush();
    const { res: res2, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res2);
    assert.deepEqual(json().dispatch, {});
  });

  it('leaves dispatch empty when the feed fetch itself failed', async () => {
    const router = createSprintWaveRouter({
      getSprintData: async () => emptySprintData,
      getRoadmapFeed: async () => ({ ok: false, error: 'rate limited' }),
      coldFeedTimeoutMs: 20
    });
    const { res: res1 } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res1);
    await flush();
    const { res: res2, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res2);
    assert.deepEqual(json().dispatch, {});
  });
});

describe('sprint-wave-routes: #3803 — Sprint & Cars rows synced with the live feed, no train-*/gh-* duplicates', () => {
  const feedDoc = {
    schema: 'tc.roadmap-feed/v1',
    releases: [
      { version: 'v6.8.13', shipped: true, issues: [{ number: 1, title: 'done', url: 'u1', state: 'closed', label: 'Completed' }] },
      {
        version: 'v6.9.0', shipped: false,
        issues: [
          { number: 10, title: 'not started', url: 'u10', state: 'open', label: 'Not started' },
          { number: 11, title: 'in review', url: 'u11', state: 'in-review', label: 'In review' },
          { number: 12, title: 'lane blocked', url: 'u12', state: 'blocked', label: 'Blocked', blockedReason: 'TC-Lane-B is held' }
        ]
      }
    ]
  };
  // A roadmap2-data.json planning two trains for v6.9.0 with no dispatched
  // car: the tracker synthesizes `v6.9.0-train-1`/`-train-2`, every pill
  // hardcoded "Not started" -- the exact board the Operator saw.
  const roadmap = { data: { releases: [{ version: '6.9.0', trains: [{ cars: [10, 11] }, { cars: [1] }] }] }, repo: null, source: 'roadmap2-data.json' };
  const emptySprintData = { cars: [], lanes: [], pullRequests: [], waves: [] };

  /** @returns {Promise<void>} */
  function flush() {
    return new Promise((resolve) => { setImmediate(resolve); });
  }

  /**
   * @param {object} sprintData
   * @returns {Promise<object>} The response body.
   */
  async function board(sprintData) {
    const router = createSprintWaveRouter({
      getSprintData: async () => sprintData,
      getRoadmapData: async () => roadmap,
      getRoadmapFeed: async () => ({ ok: true, doc: feedDoc })
    });
    await flush();
    const { res, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    return json();
  }

  it('adds no gh-<N> row for an issue a train row already holds — one row per issue', async () => {
    const body = await board(emptySprintData);
    const ids = body.snapshot.cars.map((c) => c.id);
    assert.deepEqual(ids, ['v6.9.0-train-1', 'v6.9.0-train-2', 'gh-12'],
      'issues 10 and 11 stay on their train row; only issue 12, which no row holds, gets a gh row');
    const issueNumbers = body.snapshot.cars.flatMap((c) => c.issues.map((i) => Number(i.number != null ? i.number : i.id)));
    assert.equal(new Set(issueNumbers).size, issueNumbers.length, 'no issue appears on two rows');
  });

  it('keeps the gh-<N> dispatch entries the stage board reads, even for issues a train row holds', async () => {
    const body = await board(emptySprintData);
    assert.deepEqual(Object.keys(body.dispatch).sort(), ['gh-10', 'gh-11', 'gh-12']);
  });

  it('syncs a train row\'s issue pills with the live feed, and derives its car pill from them', async () => {
    const body = await board(emptySprintData);
    const train1 = body.snapshot.cars.find((c) => c.id === 'v6.9.0-train-1');
    assert.deepEqual(train1.issues.map((i) => i.pill.code), ['open', 'in-review']);
    assert.deepEqual(train1.pill, { code: 'in-review', label: 'In review' });
    assert.equal(train1.status, 'in-review');
  });

  it('never shows an already-closed issue as Not started — even one milestoned to another release', async () => {
    const body = await board(emptySprintData);
    const train2 = body.snapshot.cars.find((c) => c.id === 'v6.9.0-train-2');
    assert.deepEqual(train2.issues[0].pill, { code: 'closed', label: 'Completed' });
    assert.deepEqual(train2.pill, { code: 'closed', label: 'Completed' });
  });

  it('a real dispatched car keeps its own stage pill, while its Not-started and closed issues sync with the feed', async () => {
    const body = await board({
      cars: [{ id: 'V1-W1-C', version: '6.9.0', issues: [{ id: 10, state: 'open' }, { id: 11, state: 'open' }, { id: 1, state: 'open' }] }],
      lanes: [], pullRequests: [], waves: []
    });
    assert.deepEqual(Object.keys(body.dispatch), ['V1-W1-C'], 'the feed never overrides real dispatch');
    const car = body.snapshot.cars.find((c) => c.id === 'V1-W1-C');
    assert.equal(car.pill.code, 'open', 'a dispatched car\'s own pill is its dispatch stage, not a feed guess');
    assert.deepEqual(car.issues.map((i) => i.pill.code), ['open', 'in-review', 'closed']);
    assert.ok(!body.snapshot.cars.some((c) => String(c.id).startsWith('gh-')), 'no gh rows beside real dispatch');
  });

  it('a gh-<N> fallback car carries the lane a live lane signal names on its issue', async () => {
    const laneDoc = { schema: 'tc.roadmap-feed/v1', releases: [{ version: 'v7.0.0', shipped: false, issues: [{ number: 30, title: 't', url: 'u', state: 'in-progress', label: 'In progress', lane: 'TC-Lane-E' }] }] };
    const router = createSprintWaveRouter({ getSprintData: async () => emptySprintData, getRoadmapFeed: async () => ({ ok: true, doc: laneDoc }) });
    await flush();
    const { res, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    const body = json();
    assert.equal(body.dispatch['gh-30'].laneName, 'TC-Lane-E');
    assert.equal(body.snapshot.cars.find((c) => c.id === 'gh-30').lane, 'TC-Lane-E');
  });

  it('a board with real cars never waits on a cold feed', async () => {
    const router = createSprintWaveRouter({
      getSprintData: async () => ({ cars: [{ id: 'V1-W1-C', version: '6.9.0', issues: [{ id: 10, state: 'open' }] }], lanes: [], pullRequests: [], waves: [] }),
      getRoadmapFeed: () => new Promise(() => { /* never settles */ }),
      coldFeedTimeoutMs: 5000
    });
    const { res, json } = fakeRes();
    const started = Date.now();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    assert.ok(Date.now() - started < 1000, 'answered without awaiting the cold feed');
    assert.deepEqual(Object.keys(json().dispatch), ['V1-W1-C']);
  });
});

describe('sprint-wave-routes: #3835 — shipped releases and live issues come only from the roadmap\'s own repo', () => {
  const emptySprintData = { version: null, cars: [], lanes: [], pullRequests: [], waves: [] };
  const SHIPPED = Array.from({ length: 20 }, (_, i) => `6.8.${i}`);
  // The PM checkout's own list, which stops before any v6.8 release.
  const STALE_CHECKOUT = ['6.7.4', '6.7.5'];
  const roadmapData = {
    releases: [
      { version: '6.7.5', trains: [] },
      ...SHIPPED.map((version) => ({ version, trains: version === '6.8.10' ? [{ cars: [1] }, { cars: [2] }, { cars: [3282] }] : [] })),
      { version: '6.9.0', trains: [{ cars: [10] }] }
    ]
  };
  const feedDoc = {
    schema: 'tc.roadmap-feed/v1',
    repo: 'jason-vaughan/tangleclaw',
    shippedVersions: ['6.7.5', ...SHIPPED],
    // #3282 is deliberately absent: it is older than the feed's issue window.
    releases: [
      { version: 'v6.8.10', shipped: true, issues: [{ number: 2, title: 'left open', url: 'u2', state: 'open', label: 'Not started' }] },
      { version: 'v6.9.0', shipped: false, issues: [
        { number: 10, title: 'in review', url: 'u10', state: 'in-review', label: 'In review' },
        { number: 11, title: 'new', url: 'u11', state: 'open', label: 'Not started' }
      ] }
    ]
  };

  /**
   * One board, answered through the real router with a warm feed.
   * @param {*} repo - The `repo` the resolved roadmap names.
   * @param {{doc?: object, sprintData?: object, shipped?: (string[]|undefined)}} [over]
   * @returns {Promise<object>} The response body.
   */
  async function board(repo, over = {}) {
    const deps = {
      getSprintData: async () => over.sprintData || emptySprintData,
      getRoadmapData: async () => ({ data: roadmapData, repo, source: 'roadmap2-data.json' }),
      getRoadmapFeed: async () => ({ ok: true, doc: over.doc || feedDoc })
    };
    if (!('shipped' in over) || over.shipped) deps.getShippedVersions = async () => over.shipped || STALE_CHECKOUT;
    const router = createSprintWaveRouter(deps);
    await new Promise((resolve) => { setImmediate(resolve); });
    const { res, json } = fakeRes();
    await router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    return json();
  }
  const versions = (list) => list.map((r) => r.version);
  const row = (body, id) => body.snapshot.cars.find((c) => c.id === id);

  it('a stale checkout with a warm feed groups v6.8.0-v6.8.19 as shipped and leaves only unshipped releases planned', async () => {
    const { snapshot } = await board('Jason-Vaughan/TangleClaw');
    assert.deepEqual(versions(snapshot.releases.planned), ['v6.9.0']);
    assert.deepEqual(versions(snapshot.releases.shipped).sort(), ['v6.7.5', ...SHIPPED.map((v) => `v${v}`)].sort());
  });

  it('a closed issue outside the feed\'s window reads Completed once its release is known to have shipped (#3282)', async () => {
    const train = row(await board('Jason-Vaughan/TangleClaw'), 'v6.8.10-train-3');
    assert.deepEqual(train.pill, { code: 'closed', label: 'Completed' });
    assert.equal(train.status, 'closed');
    assert.deepEqual(train.issues.map((i) => [i.id, i.pill.code]), [[3282, 'closed']]);
  });

  it('an issue still open in a shipped release keeps its live state instead of reading Completed', async () => {
    const body = await board('Jason-Vaughan/TangleClaw');
    assert.deepEqual(row(body, 'v6.8.10-train-2').issues[0].pill, { code: 'open', label: 'Not started' });
    assert.equal(row(body, 'v6.8.10-train-2').status, 'unassigned');
    assert.equal(row(body, 'v6.8.10-train-1').pill.code, 'closed', 'an issue the feed does not hold keeps its release\'s answer');
  });

  it('works for a board with real cars too, and when no checkout list is configured', async () => {
    const sprintData = { ...emptySprintData, version: '6.9.0', cars: [{ id: 'V1-W1-C', version: '6.9.0', issues: [{ id: 10, state: 'open' }] }] };
    const withCars = await board('Jason-Vaughan/TangleClaw', { sprintData });
    assert.deepEqual(versions(withCars.snapshot.releases.planned), []);
    assert.deepEqual(versions(withCars.snapshot.releases.active), ['v6.9.0']);
    const noList = await board('Jason-Vaughan/TangleClaw', { shipped: undefined });
    assert.deepEqual(versions(noList.snapshot.releases.planned), ['v6.9.0']);
  });

  it('compares repos without regard to case or surrounding space', async () => {
    for (const [scopeRepo, feedRepo] of [['  JASON-VAUGHAN/tangleclaw \n', 'jason-vaughan/tangleclaw'], ['jason-vaughan/tangleclaw', ' Jason-Vaughan/TangleClaw']]) {
      const body = await board(scopeRepo, { doc: { ...feedDoc, repo: feedRepo } });
      assert.deepEqual(versions(body.snapshot.releases.planned), ['v6.9.0'], JSON.stringify([scopeRepo, feedRepo]));
      assert.deepEqual(Object.keys(body.dispatch).sort(), ['gh-10', 'gh-11']);
    }
  });

  // `42` cannot come from this server's own reader, but a dep may answer it.
  for (const repo of ['example/other', 'jason-vaughan/tangleclaw-fork', 'not a slug', 'tangleclaw', 'a/b/c', 'https://github.com/jason-vaughan/tangleclaw', 'jason-vaughan/..', '', 42]) {
    it(`a roadmap naming ${JSON.stringify(repo)} takes neither release tags nor issues from the feed`, async () => {
      const { dispatch, snapshot } = await board(repo);
      assert.deepEqual(versions(snapshot.releases.shipped), ['v6.7.5'], 'only its own checkout says what shipped');
      assert.equal(snapshot.releases.planned.length, 21);
      assert.deepEqual(dispatch, {}, 'no gh-<N> dispatch entry');
      assert.ok(!snapshot.cars.some((c) => String(c.id).startsWith('gh-')), 'no gh-<N> row');
      assert.equal(row({ snapshot }, 'v6.9.0-train-1').pill.code, 'open', 'issue 10 is this repo\'s own, not the feed\'s');
    });
  }

  it('a feed that names no repo reaches no roadmap that does', async () => {
    const { repo: _repo, ...unnamed } = feedDoc;
    const { dispatch, snapshot } = await board('Jason-Vaughan/TangleClaw', { doc: unnamed });
    assert.deepEqual(versions(snapshot.releases.shipped), ['v6.7.5']);
    assert.deepEqual(dispatch, {});
  });

  it('a roadmap that names no repo keeps the live issues as before, and takes no release tags', async () => {
    const { dispatch, snapshot } = await board(null, { shipped: [...STALE_CHECKOUT, '6.8.10'] });
    assert.deepEqual(versions(snapshot.releases.shipped), ['v6.8.10', 'v6.7.5']);
    assert.deepEqual(Object.keys(dispatch).sort(), ['gh-10', 'gh-11']);
    assert.equal(row({ snapshot }, 'v6.9.0-train-1').pill.code, 'in-review');
    assert.equal(row({ snapshot }, 'v6.8.10-train-2').pill.code, 'closed', 'a completed row is not reopened by a feed that may be another repo\'s');
  });

  it('a malformed repo never waits on a cold feed it could not use', async (t) => {
    // #3882 (PRR-A W1 on PR #3851, Arc A6): `coldFeedTimeoutMs` stays at
    // 60000 on purpose. The feed never settles, so a request that reaches
    // `awaitWarm` can come back only once that whole budget has run out;
    // answering well inside it is therefore proof that the guard skipped the
    // feed for a repo no feed could match, not that a short budget happened
    // to expire. The timer is mocked and never advanced (a real wait is what
    // the soak-duration ratchet keeps out of this tier): a request that does
    // reach `awaitWarm` parks on the mocked timer, and the status assertion
    // below fails at once, naming the cause, instead of the test passing (as
    // before #3882) or failing a minute later.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const router = createSprintWaveRouter({
      getSprintData: async () => emptySprintData,
      getRoadmapData: async () => ({ data: roadmapData, repo: 'not a slug', source: 'x' }),
      getRoadmapFeed: () => new Promise(() => { /* never settles */ }),
      coldFeedTimeoutMs: 60000
    });
    const { res, status, json } = fakeRes();
    const started = Date.now();
    const answered = router.handle(fakeReq('GET', '/api/sprint-waves'), res);
    // One macrotask turn drains every microtask the handler's awaits need;
    // only a timer could keep it waiting past this point.
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(status(), 200, 'GET /api/sprint-waves is still waiting: a malformed repo reached awaitWarm and parked on the 60000ms cold-feed timer');
    await answered;
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 2000, `expected an answer well inside the 60000ms cold-feed budget, took ${elapsedMs}ms`);
    const { dispatch, snapshot } = json();
    assert.deepEqual(dispatch, {}, 'nothing was waited for, so nothing from the feed is on the board');
    assert.deepEqual(snapshot.releases.shipped, [], 'no checkout list and no feed: nothing has shipped');
  });

  it('a malformed repo paired with an UNNAMED feed (repo: null) takes 0 feed rows and 0 shipped versions, even from a warm feed (#3882)', async () => {
    // Only the first guard protects this pairing. `_roadmapRepoIdentity`
    // gives a malformed repo a null slug, and `normalizeRepoSlug(null)` is
    // null too, so the second check ("the feed's repo is not this
    // roadmap's") would read null === null and let the feed through. The
    // cache is warm here (the eager warm-up resolved before the request), so
    // a loosened first guard would land the unnamed feed's rows and release
    // tags on this board; and with no checkout list configured, every
    // shipped version could only have come from the feed.
    const unnamed = { ...feedDoc, repo: null };
    for (const repo of ['not a slug', 'tangleclaw', 'a/b/c', 'https://github.com/jason-vaughan/tangleclaw', 'jason-vaughan/..', '', 42]) {
      const label = JSON.stringify(repo);
      assert.equal(roadmapFeed.normalizeRepoSlug(repo), null, `${label} is malformed: the fixture tests the first guard, not the repo comparison`);
      const { dispatch, snapshot } = await board(repo, { doc: unnamed, shipped: undefined });
      assert.deepEqual(snapshot.releases.shipped, [], `${label}: 0 shipped versions`);
      assert.equal(snapshot.releases.planned.length, 22, `${label}: every roadmap release is still planned`);
      assert.deepEqual(dispatch, {}, `${label}: 0 feed rows in dispatch`);
      assert.equal(snapshot.cars.filter((c) => String(c.id).startsWith('gh-')).length, 0, `${label}: 0 gh-<N> rows`);
      assert.equal(row({ snapshot }, 'v6.9.0-train-1').pill.code, 'open', `${label}: issue 10 keeps its own state, not the feed's in-review`);
    }
    // The zeros are the guard's doing, not the fixture's: the same unnamed
    // feed does reach a roadmap that names no repo at all (as before #3835).
    const control = await board(null, { doc: unnamed, shipped: undefined });
    assert.deepEqual(Object.keys(control.dispatch).sort(), ['gh-10', 'gh-11']);
    assert.deepEqual(control.snapshot.releases.shipped, [], 'and still takes no release tags from a feed that names no repo');
  });
});

describe('sprint-wave-routes: #4330 — a named project or fleet takes live issues only from its own repository', () => {
  const { FEED_REASONS } = require('../lib/routes/sprint-wave-routes');
  const emptySprintData = { version: null, cars: [], lanes: [], pullRequests: [], waves: [] };
  /** The feed this server holds: the HOST install's own repository. */
  const hostFeed = {
    schema: 'tc.roadmap-feed/v1',
    repo: 'jason-vaughan/tangleclaw',
    shippedVersions: ['6.8.26'],
    releases: [
      { version: 'v6.8.27', shipped: false, issues: [
        { number: 3983, title: 'host issue', url: 'https://github.com/jason-vaughan/tangleclaw/issues/3983', state: 'open', label: 'Not started' },
        { number: 4207, title: 'host pr', url: 'https://github.com/jason-vaughan/tangleclaw/issues/4207', state: 'in-review', label: 'In review' }
      ] }
    ]
  };
  /** A fleet seat and its group, both resolved, as server.js answers for a real fleet. */
  const FLEET = { projectId: 74, fleetId: null, groupId: 'g-core', projectPath: '/seats/core-a', sharedDir: '/shared/core', memberProjectIds: [74], projectName: 'Core-A', groupName: 'Core' };
  const UNSCOPED = { projectId: null, fleetId: null, groupId: null, projectPath: null, sharedDir: null, memberProjectIds: null, projectName: null, groupName: null };

  /**
   * One board through the real router.
   * @param {{query?: string, scope?: object, repo?: *, source?: string, feed?: (object|false|'cold'), coldMs?: number, sprintData?: object}} o
   * @returns {Promise<{body: object, ms: number}>}
   */
  async function board(o = {}) {
    const deps = {
      resolveScope: () => o.scope || UNSCOPED,
      getSprintData: async () => o.sprintData || emptySprintData,
      getRoadmapData: async () => ({ data: { releases: [] }, repo: 'repo' in o ? o.repo : null, source: o.source || ('repo' in o && o.repo ? 'roadmap2-data.json' : 'fallback') })
    };
    if (o.feed === 'cold') deps.getRoadmapFeed = () => new Promise(() => {}); // never answers: a feed this server has not read
    else if (o.feed !== false) deps.getRoadmapFeed = async () => ({ ok: true, doc: o.feed || hostFeed });
    if (o.coldMs) deps.coldFeedTimeoutMs = o.coldMs;
    const router = createSprintWaveRouter(deps);
    if (o.feed !== 'cold') await new Promise((resolve) => { setImmediate(resolve); });
    const { res, json } = fakeRes();
    const t0 = Date.now();
    await router.handle(fakeReq('GET', `/api/sprint-waves${o.query || ''}`), res);
    return { body: json(), ms: Date.now() - t0 };
  }
  const ghCars = (body) => Object.keys(body.dispatch).filter((id) => /^gh-\d+$/.test(id));

  it('the bare dashboard with a roadmap naming no repository still takes this install\'s own feed (unchanged)', async () => {
    const { body } = await board({ query: '' });
    assert.deepEqual(ghCars(body).sort(), ['gh-3983', 'gh-4207']);
    assert.deepEqual(body.feed, { repo: null, reason: FEED_REASONS.INSTALL_OWN });
  });

  for (const [label, query, scope] of [
    ['a project in a fleet', '?projectId=74&groupId=g-core', FLEET],
    ['a fleet alone', '?groupId=g-core', { ...FLEET, projectId: null, projectPath: null, projectName: null, memberProjectIds: [74, 75] }]
  ]) {
    it(`${label} whose roadmap names no repository gets NO feed: no host car, and the answer says no-repo-named`, async () => {
      const { body } = await board({ query, scope });
      assert.deepEqual(ghCars(body), [], 'the host install\'s own issues must not stand on this board');
      assert.deepEqual(body.snapshot.cars, []);
      assert.deepEqual(body.feed, { repo: null, reason: FEED_REASONS.NO_REPO_NAMED });
      assert.equal(JSON.stringify(body).includes('tangleclaw'), false, 'the host repository\'s slug reaches no other project\'s answer');
    });
  }

  it('a fleet named by fleetId alone is unresolvable today (#3465), so it says scope-unresolved and shows no host car either', async () => {
    const { body } = await board({ query: '?fleetId=Core', scope: { ...UNSCOPED, fleetId: 'Core' } });
    assert.equal(body.scopeResolved, false);
    assert.deepEqual(ghCars(body), []);
    assert.deepEqual(body.feed, { repo: null, reason: FEED_REASONS.SCOPE_UNRESOLVED });
  });

  it('a named scope whose roadmap names no repository does not wait for a cold feed (A-6828-W1-4330-1 d)', async () => {
    const { body, ms } = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, feed: 'cold', coldMs: 2000 });
    assert.deepEqual(body.feed, { repo: null, reason: FEED_REASONS.NO_REPO_NAMED });
    assert.ok(ms < 1000, `answered in ${ms} ms without waiting on the feed`);
  });

  it('a fleet whose roadmap names the SAME repository takes the feed, as #3835 already did (same-repo)', async () => {
    const { body } = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, repo: 'Jason-Vaughan/TangleClaw' });
    assert.deepEqual(ghCars(body).sort(), ['gh-3983', 'gh-4207']);
    assert.deepEqual(body.feed, { repo: 'jason-vaughan/tangleclaw', reason: FEED_REASONS.SAME_REPO });
  });

  it('our own fleet\'s board is the same whether asked for by scope or from the bare dashboard (cars, pills, shipped versions)', async () => {
    const sprintData = { ...emptySprintData, version: '6.8.27', cars: [{ id: 'V1-W1-E', version: '6.8.27', issues: [{ id: 3983, state: 'open' }] }] };
    const scoped = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, repo: 'Jason-Vaughan/TangleClaw', sprintData });
    const bare = await board({ query: '', repo: 'Jason-Vaughan/TangleClaw', sprintData });
    assert.deepEqual(scoped.body.dispatch, bare.body.dispatch);
    assert.deepEqual(scoped.body.snapshot.cars, bare.body.snapshot.cars);
    assert.deepEqual(scoped.body.snapshot.releases, bare.body.snapshot.releases);
    assert.deepEqual(scoped.body.feed, bare.body.feed);
    assert.equal(scoped.body.snapshot.cars.find((c) => c.id === 'V1-W1-E').issues[0].pill.code, 'open', 'the live pill is there on both');
  });

  it('a fleet whose roadmap names ANOTHER repository gets no feed and says other-repo, naming only its own repository', async () => {
    const { body } = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, repo: 'Acme/Widgets' });
    assert.deepEqual(ghCars(body), []);
    assert.deepEqual(body.feed, { repo: 'acme/widgets', reason: FEED_REASONS.OTHER_REPO });
    assert.equal(JSON.stringify(body).includes('tangleclaw'), false);
  });

  it('a roadmap naming something that is not a repository says repo-unreadable, with no repository to name', async () => {
    const { body } = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, repo: 'not a repo at all' });
    assert.deepEqual(ghCars(body), []);
    assert.deepEqual(body.feed, { repo: null, reason: FEED_REASONS.REPO_UNREADABLE });
  });

  it('a fleet naming the same repository on a server whose feed is not read yet says not-read, after the bounded wait', async () => {
    const { body, ms } = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, repo: 'Jason-Vaughan/TangleClaw', feed: 'cold', coldMs: 30 });
    assert.deepEqual(ghCars(body), []);
    assert.deepEqual(body.feed, { repo: 'jason-vaughan/tangleclaw', reason: FEED_REASONS.NOT_READ });
    assert.ok(ms >= 25 && ms < 1000, `waited the bound, ${ms} ms`);
  });

  it('a server without a feed says no-feed, for the bare dashboard and for a fleet naming a repository alike', async () => {
    const bare = await board({ query: '', feed: false });
    assert.deepEqual(bare.body.feed, { repo: null, reason: FEED_REASONS.NO_FEED });
    const fleet = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, repo: 'Acme/Widgets', feed: false });
    assert.deepEqual(fleet.body.feed, { repo: 'acme/widgets', reason: FEED_REASONS.NO_FEED });
    const unnamed = await board({ query: '?projectId=74&groupId=g-core', scope: FLEET, feed: false });
    assert.deepEqual(unnamed.body.feed, { repo: null, reason: FEED_REASONS.NO_REPO_NAMED }, 'no repository named is the first reason, feed or not');
  });

  it('a named scope that was not found says scope-unresolved and reads nothing', async () => {
    const { body } = await board({ query: '?projectId=74', scope: UNSCOPED });
    assert.equal(body.scopeResolved, false);
    assert.deepEqual(body.feed, { repo: null, reason: FEED_REASONS.SCOPE_UNRESOLVED });
    assert.deepEqual(body.dispatch, {});
  });

  it('the reason list is closed: every reason the route can answer is one of FEED_REASONS', () => {
    assert.deepEqual(Object.values(FEED_REASONS).sort(), ['install-own', 'no-feed', 'no-repo-named', 'not-read', 'other-repo', 'repo-unreadable', 'same-repo', 'scope-unresolved']);
  });
});
