'use strict';

// #3465 Car 3: the pure pieces behind the Sprint, Roadmap, Reports, Kaizen and
// Charter tabs -- evidence-backed fleet inference, the bounded roadmap cache,
// both sync-status paths, report links, the router's Kaizen hook, the roadmap
// count fallback, and the shell's split, deep-linkable workspace tabs. The
// routes themselves are driven end to end in
// test/v6-t2-server-routes-integration.test.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const server = require('../server');
const { createSprintWaveRouter } = require('../lib/routes/sprint-wave-routes');
const tracker = require('../lib/native-sprint-tracker');

const SHELL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-shell.js'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'sprint-wave-ui.js'), 'utf8');

/**
 * Load a browser module into a fresh sandbox.
 * @param {string} src
 * @returns {object} The sandbox, whose globals are the module's exports.
 */
function load(src) {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

/** The sandbox's objects carry the sandbox's prototypes; compare plain copies. */
const plain = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

let tmp;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3465-')); });
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/**
 * A shared directory holding whichever fleet artifacts are named.
 * @param {string} name
 * @param {{queue?: boolean, roadmap?: boolean}} [has]
 * @returns {string}
 */
function sharedDir(name, has) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'roadmap-board'), { recursive: true });
  if (has && has.queue) fs.writeFileSync(path.join(dir, 'LANE_QUEUE.md'), '# queue');
  if (has && has.roadmap) fs.writeFileSync(path.join(dir, 'roadmap-board', 'roadmap2-data.json'), '{"releases":[]}');
  return dir;
}

describe('_v6InferProjectGroup: an omitted group is evidence-backed or none (#3465 b)', () => {
  it('a lone membership with a shared directory is the fleet; one without a shared directory is not', () => {
    const only = { id: 'g1', name: 'Only', sharedDir: sharedDir('only') };
    assert.equal(server._v6InferProjectGroup({ tags: [] }, [only]), only);
    assert.equal(server._v6InferProjectGroup({ tags: [] }, [{ id: 'g0', name: 'Docs', sharedDir: null }]), null);
    assert.equal(server._v6InferProjectGroup({ tags: [] }, []), null);
  });

  it('picks the group whose directory holds the fleet artifacts, whatever order the store lists them in', () => {
    const tc = { id: 'tc', name: 'TangleClaw-shared', sharedDir: sharedDir('tc', { queue: true, roadmap: true }) };
    const ark = { id: 'ark', name: 'TangleArk-Fleet', sharedDir: sharedDir('ark') };
    const project = { tags: ['TangleClaw', 'TangleClaw-Fleet'] };
    assert.equal(server._v6InferProjectGroup(project, [ark, tc]), tc);
    assert.equal(server._v6InferProjectGroup(project, [tc, ark]), tc);
  });

  it('a tag naming the group counts as evidence; a tie, or no evidence at all, resolves nothing', () => {
    const a = { id: 'a', name: 'Alpha-Fleet', sharedDir: sharedDir('alpha') };
    const b = { id: 'b', name: 'Beta group', sharedDir: sharedDir('beta') };
    assert.equal(server._v6InferProjectGroup({ tags: ['alpha'] }, [b, a]), a, 'a tag');
    assert.equal(server._v6InferProjectGroup({ tags: ['beta-lane'] }, [a, b]), b, 'a tag as a leading dash segment');
    assert.equal(server._v6InferProjectGroup({ tags: [] }, [a, b]), null, 'no evidence');
    const q1 = { id: 'q1', name: 'Q1', sharedDir: sharedDir('q1', { queue: true }) };
    const q2 = { id: 'q2', name: 'Q2', sharedDir: sharedDir('q2', { queue: true }) };
    assert.equal(server._v6InferProjectGroup({ tags: [] }, [q1, q2]), null, 'a tie');
  });

  it('the evidence score counts the queue, the roadmap and a matching tag', () => {
    const g = { id: 'g', name: 'Omega-shared', sharedDir: sharedDir('omega', { queue: true, roadmap: true }) };
    assert.equal(server._v6GroupEvidence(g, { tags: ['omega'] }), 3);
    assert.equal(server._v6GroupEvidence(g, { tags: [] }), 2);
    assert.equal(server._v6GroupEvidence({ id: 'x', name: 'X', sharedDir: null }, { tags: ['x'] }), 0);
  });
});

describe('_v6ReadRoadmapCached: bounded, keyed by path, mtime and size, and copied (#3465 d)', () => {
  /**
   * Count real reads of `file` while `fn` runs.
   * @param {string} file
   * @param {Function} fn
   * @returns {number}
   */
  function countReads(file, fn) {
    const real = fs.readFileSync;
    let n = 0;
    fs.readFileSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(file)) n += 1;
      return real.call(this, p, ...rest);
    };
    try { fn(); } finally { fs.readFileSync = real; }
    return n;
  }

  it('reads a file once, then answers from the cache until it changes', () => {
    const file = path.join(tmp, 'roadmap-a.json');
    fs.writeFileSync(file, JSON.stringify({ releases: [{ version: '1.0.0' }] }));
    const before = { ...server._v6RoadmapCacheStats };
    assert.equal(countReads(file, () => { server._v6ReadRoadmapCached(file); server._v6ReadRoadmapCached(file); server._v6ReadRoadmapCached(file); }), 1);
    assert.equal(server._v6RoadmapCacheStats.reads - before.reads, 1);
    assert.equal(server._v6RoadmapCacheStats.hits - before.hits, 2);
    // A change of size is seen on the very next read, which replaces that path's entry.
    fs.writeFileSync(file, JSON.stringify({ releases: [{ version: '1.0.0' }, { version: '2.0.0' }] }));
    let data;
    assert.equal(countReads(file, () => { data = server._v6ReadRoadmapCached(file); }), 1);
    assert.equal(data.releases.length, 2);
    const keys = [...server._v6RoadmapCache.keys()].filter((k) => k === path.resolve(file));
    assert.equal(keys.length, 1, 'one entry per path');
  });

  it('a change of mtime alone, at the same size, is a change too', () => {
    const file = path.join(tmp, 'roadmap-m.json');
    fs.writeFileSync(file, JSON.stringify({ releases: [{ version: '1.0.0' }] }));
    server._v6ReadRoadmapCached(file);
    fs.writeFileSync(file, JSON.stringify({ releases: [{ version: '9.0.0' }] }));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    assert.equal(server._v6ReadRoadmapCached(file).releases[0].version, '9.0.0');
  });

  it('every caller gets its own copy: changing one answer never reaches the cache', () => {
    const file = path.join(tmp, 'roadmap-copy.json');
    fs.writeFileSync(file, JSON.stringify({ releases: [{ version: '1.0.0', trains: [] }] }));
    const miss = server._v6ReadRoadmapCached(file);
    miss.releases[0].version = 'mutated on the miss';
    const hit = server._v6ReadRoadmapCached(file);
    assert.equal(hit.releases[0].version, '1.0.0', 'the miss handed out a copy');
    hit.releases[0].version = 'mutated on a hit';
    hit.releases.push({ version: 'extra' });
    const again = server._v6ReadRoadmapCached(file);
    assert.equal(again.releases.length, 1, 'a hit hands out a copy too');
    assert.equal(again.releases[0].version, '1.0.0');
  });

  it('keeps at most 16 paths, evicting the least recently used', () => {
    const files = [];
    for (let i = 0; i < 18; i++) {
      const file = path.join(tmp, `bound-${i}.json`);
      fs.writeFileSync(file, JSON.stringify({ releases: [{ version: `${i}.0.0` }] }));
      files.push(file);
      server._v6ReadRoadmapCached(file);
    }
    assert.ok(server._v6RoadmapCache.size <= 16);
    assert.equal(server._v6RoadmapCache.has(path.resolve(files[0])), false, 'the oldest is gone');
    assert.equal(server._v6RoadmapCache.has(path.resolve(files[17])), true);
  });

  it('an unreadable file throws and caches nothing', () => {
    const file = path.join(tmp, 'roadmap-bad.json');
    fs.writeFileSync(file, '{not json');
    assert.throws(() => server._v6ReadRoadmapCached(file));
    assert.equal(server._v6RoadmapCache.has(path.resolve(file)), false);
  });
});

describe('roadmap-sync-status.json: both paths (#3465 d)', () => {
  it('reads the published copy first, else the board copy', () => {
    const dir = sharedDir('sync');
    assert.deepEqual(server._v6RoadmapSyncStatusPaths({ sharedDir: dir }), [
      path.join(dir, 'roadmap-board', 'public', 'roadmap', 'roadmap-sync-status.json'),
      path.join(dir, 'roadmap-board', 'roadmap-sync-status.json')
    ]);
    fs.writeFileSync(path.join(dir, 'roadmap-board', 'roadmap-sync-status.json'), JSON.stringify({ from: 'board' }));
    assert.deepEqual(server._v6LoadRoadmapSyncStatus({ sharedDir: dir }), { from: 'board' });
    fs.mkdirSync(path.join(dir, 'roadmap-board', 'public', 'roadmap'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'roadmap-board', 'public', 'roadmap', 'roadmap-sync-status.json'), JSON.stringify({ from: 'public' }));
    assert.deepEqual(server._v6LoadRoadmapSyncStatus({ sharedDir: dir }), { from: 'public' });
  });

  it('neither present is null; a project with no group never reads this install\'s own', () => {
    assert.equal(server._v6LoadRoadmapSyncStatus({ sharedDir: sharedDir('empty-sync') }), null);
    assert.equal(server._v6LoadRoadmapSyncStatus({ projectId: 5, sharedDir: null }), null);
  });
});

describe('report links (#3465 c)', () => {
  it('the hub, the version report and the roadmap come from the scope\'s own roadmap repo', () => {
    const dir = sharedDir('links');
    fs.writeFileSync(path.join(dir, 'roadmap-board', 'roadmap2-data.json'), JSON.stringify({ repo: 'Acme/widgets', releases: [] }));
    assert.deepEqual(server._v6SprintReportLinks({ sharedDir: dir }, '1.2.3'), {
      reportsHub: 'https://acme.github.io/widgets/reports/',
      versionReport: 'https://acme.github.io/widgets/reports/v1.2.3/',
      roadmap: 'https://github.com/Acme/widgets'
    });
    assert.equal(server._v6SprintReportLinks({ sharedDir: dir }, 'current').versionReport, null);
  });

  it('a scope whose roadmap names no repo has no links', () => {
    assert.deepEqual(server._v6SprintReportLinks({ projectId: 7, sharedDir: sharedDir('nolinks') }, '1.0.0'),
      { reportsHub: null, versionReport: null, roadmap: null });
  });
});

describe('GET /api/sprint-reports/:version carries getKaizenItems onto a copy (#3465 c)', () => {
  /**
   * Run one request through a router.
   * @param {object} deps
   * @returns {Promise<{status: number, body: object}>}
   */
  async function report(deps) {
    const router = createSprintWaveRouter(Object.assign({
      getSprintData: () => ({ version: 'v1.0.0', cars: [] }),
      getSprintDataForVersion: () => ({ version: 'v1.0.0', cars: [] })
    }, deps));
    const out = { status: 0, body: null };
    const res = {
      headersSent: false,
      setHeader() {},
      writeHead(status) { out.status = status; this.headersSent = true; },
      end(chunk) { out.body = chunk ? JSON.parse(String(chunk)) : null; }
    };
    const req = { method: 'GET', url: '/api/sprint-reports/current', headers: { host: 'x' }, on() {} };
    const endpoint = router.endpoints.find((e) => e.pattern === '/api/sprint-reports/:version');
    await endpoint.handler(req, res, { version: 'current' }, null);
    return out;
  }

  it('merges items, the Gate 0 feed and links as copies the dep cannot reach back into', async () => {
    const items = [{ id: 'k1', defect_category: 'a' }];
    const feed = [{ id: 'k1' }];
    const out = await report({
      getKaizenItems: (scope, version) => {
        assert.equal(version, 'v1.0.0', 'asked for the version the lookup resolved');
        return { items, gate0Feed: feed, links: { reportsHub: 'https://h/', versionReport: null, roadmap: null } };
      }
    });
    assert.equal(out.status, 200);
    assert.deepEqual(out.body.report.items, items);
    assert.deepEqual(out.body.report.gate0Feed, feed);
    assert.deepEqual(out.body.report.links, { reportsHub: 'https://h/', versionReport: null, roadmap: null });
    out.body.report.items[0].defect_category = 'changed';
    assert.equal(items[0].defect_category, 'a');
  });

  it('a router without the dep, or a dep answering null, leaves the report as it was', async () => {
    for (const deps of [{}, { getKaizenItems: () => null }]) {
      const out = await report(deps);
      assert.equal(out.status, 200);
      assert.equal('items' in out.body.report, false);
      assert.equal('links' in out.body.report, false);
    }
  });
});

describe('the roadmap counts a release planned as deliverables (#3465 f)', () => {
  it('no trains, or trains with no cars, counts deliverables and says so; trains with cars count cars, as before', () => {
    const snap = tracker.buildSprintWaveSnapshot({
      roadmapData: {
        releases: [
          { version: '1.0.0', trains: [], deliverables: ['a', 'b', 'c'] },
          { version: '1.1.0', trains: [{ cars: [] }], deliverables: ['d'] },
          { version: '2.0.0', trains: [{ cars: [1, 2] }], deliverables: ['e'] },
          { version: '3.0.0', trains: [], deliverables: [] }
        ]
      },
      currentVersion: null,
      shippedVersions: []
    });
    const all = [...snap.releases.active, ...snap.releases.planned, ...snap.releases.shipped];
    const byV = Object.fromEntries(all.map((r) => [r.version, r]));
    assert.deepEqual(plain(byV['v1.0.0']), { version: 'v1.0.0', status: 'planned', carCount: 3, countKind: 'deliverables' });
    assert.deepEqual(plain(byV['v1.1.0']), { version: 'v1.1.0', status: 'planned', carCount: 1, countKind: 'deliverables' });
    assert.deepEqual(plain(byV['v2.0.0']), { version: 'v2.0.0', status: 'planned', carCount: 2 });
    assert.deepEqual(plain(byV['v3.0.0']), { version: 'v3.0.0', status: 'planned', carCount: 0 });
  });

  it('the roadmap card names deliverables when that is what it counts', () => {
    const ui = load(UI_SRC).TangleClawSprintWaveUi;
    const html = ui.renderReleaseRoadmap({ releases: { planned: [{ version: 'v1.0.0', carCount: 3, countKind: 'deliverables' }, { version: 'v2.0.0', carCount: 1 }] } });
    assert.match(html, /<summary>v1\.0\.0 \(3 deliverables\)<\/summary>/);
    assert.match(html, /<summary>v2\.0\.0 \(1 car\)<\/summary>/);
  });
});

describe('the Charter tab draws card rows and only the write controls a viewer may use (#3465 e, f)', () => {
  const ui = load(UI_SRC).TangleClawSprintWaveUi;

  it('one card row per field that has a value, Constraints as a list, Approved roles listed', () => {
    const html = ui.renderCharterReadinessPanel({
      charter: { status: 'active' },
      startupSummary: { title: 'Ship <it>', versionNumber: 2, mission: '', activeConstraints: ['no <b>breaking</b> change', 'tests'] },
      approvals: [{ approver_role: 'pm', approver_actor: 'op' }]
    });
    assert.match(html, /<div class="sprint-panel-title">Ship &lt;it&gt;<\/div>/);
    assert.match(html, /<dt class="sprint-charter-label">Status<\/dt><dd class="sprint-charter-value">active<\/dd>/);
    assert.match(html, /<dt class="sprint-charter-label">Version<\/dt><dd class="sprint-charter-value">2<\/dd>/);
    assert.doesNotMatch(html, /Mission/, 'an empty field draws no row');
    assert.match(html, /<ul class="sprint-charter-list"><li>no &lt;b&gt;breaking&lt;\/b&gt; change<\/li><li>tests<\/li><\/ul>/);
    assert.match(html, /<dt class="sprint-charter-label">Approved roles<\/dt><dd class="sprint-charter-value"><ul class="sprint-panel-approvals">/);
    assert.doesNotMatch(ui.renderCharterReadinessPanel({ charter: { status: 'draft' } }), /Approved roles/);
  });

  it('a read-only viewer sees each version but no Activate button; the operator sees both', () => {
    const G = load(SHELL_SRC);
    const data = { charter: { active_version_id: 1 }, versions: [{ id: 1, version_number: 1 }, { id: 2, version_number: 2 }] };
    const fn = new Function('escapeHtml', `${SHELL_SRC.slice(SHELL_SRC.indexOf('  function charterVersionsMarkup('), SHELL_SRC.indexOf('\n  }\n', SHELL_SRC.indexOf('  function charterVersionsMarkup(')) + 4)}; return charterVersionsMarkup;`)(G.tcV6EscapeHtml || ((v) => String(v)));
    assert.match(fn(data), /id="v6CharterActivate-2"/);
    assert.match(fn(data, true), /id="v6CharterActivate-2"/);
    const readOnly = fn(data, false);
    assert.doesNotMatch(readOnly, /v6CharterActivate/);
    assert.match(readOnly, /Version 2/);
  });

  it('the shell reads the server\'s viewer.canWrite, defaulting to writable only when the reply is silent', () => {
    const body = SHELL_SRC.slice(SHELL_SRC.indexOf('  function charterPanelContent('), SHELL_SRC.indexOf('  function parseTrainCars('));
    assert.match(body, /const viewerCanWrite = !\(d\.viewer && d\.viewer\.canWrite === false\);/);
    assert.match(body, /charterVersionsMarkup\(d, viewerCanWrite\)/);
  });
});

describe('Kaizen and Reports show the report links (#3465 c, f)', () => {
  it('the Kaizen ledger lists the hub, version report and roadmap links, http(s) only', () => {
    const ui = load(UI_SRC).TangleClawSprintWaveUi;
    const html = ui.renderKaizenLedgerPanel({
      items: [], links: { reportsHub: 'https://h/', versionReport: 'javascript:alert(1)', roadmap: 'https://r/' }
    });
    assert.match(html, /<ul class="sprint-kaizen-links"><li><a href="https:\/\/h\/"[^>]*>Sprint Reports Hub ↗<\/a><\/li><li><a href="https:\/\/r\/"[^>]*>Roadmap ↗<\/a><\/li><\/ul>/);
    assert.doesNotMatch(html, /javascript:/);
  });
});

describe('the workspace tabs are split, deep-linkable, and keep their old keys (#3465 f)', () => {
  const G = load(SHELL_SRC);

  it('eight tabs, in order, with Charter, Roadmap, Reports and Kaizen each their own', () => {
    const html = G.tcV6WorkspaceModeBarMarkup('roadmap');
    const keys = [...html.matchAll(/id="v6WorkspaceMode-(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(keys, ['chat', 'sprint', 'charter', 'roadmap', 'reports', 'kaizen', 'docs', 'wizard']);
    assert.match(html, /id="v6WorkspaceMode-roadmap" class="v6-workspace-mode is-active"/);
    for (const label of ['Charter', 'Roadmap', 'Reports', 'Kaizen']) assert.match(html, new RegExp(`</span> ${label}</button>`));
  });

  it('a route may name its tab; every route without one parses exactly as before', () => {
    assert.deepEqual(plain(G.tcV6ParseRoute('#/projects/tc-lane?tab=roadmap')), { view: 'project', projectId: 'tc-lane', tab: 'roadmap' });
    assert.deepEqual(plain(G.tcV6ParseRoute('#/projects/tc-lane/fleets/tc-lane?tab=kaizen')), { view: 'fleet', projectId: 'tc-lane', fleetId: 'tc-lane', tab: 'kaizen' });
    assert.deepEqual(plain(G.tcV6ParseRoute('#/resources/12/conversation?tab=charter')), { view: 'conversation', resourceId: '12', tab: 'charter' });
    assert.deepEqual(plain(G.tcV6ParseRoute('#/projects/tc-lane')), { view: 'project', projectId: 'tc-lane' });
    assert.deepEqual(plain(G.tcV6ParseRoute('#/projects/tc-lane?tab=nonsense')), { view: 'project', projectId: 'tc-lane' }, 'an unknown tab is dropped');
    assert.deepEqual(plain(G.tcV6ParseRoute('#/projects/tc-lane?tab=chat')), { view: 'project', projectId: 'tc-lane' });
    assert.deepEqual(plain(G.tcV6ParseRoute('#/projects/tc-lane?tab=%E0%A4%A')), { view: 'project', projectId: 'tc-lane' }, 'a malformed escape is dropped, not thrown');
  });

  it('a route hash carries its tab and round-trips', () => {
    assert.equal(G.tcV6RouteHash({ view: 'project', projectId: 'tc-lane', tab: 'reports' }), '#/projects/tc-lane?tab=reports');
    assert.equal(G.tcV6RouteHash({ view: 'project', projectId: 'tc-lane', tab: 'chat' }), '#/projects/tc-lane');
    assert.equal(G.tcV6RouteHash({ view: 'project', projectId: 'tc-lane' }), '#/projects/tc-lane');
    for (const tab of ['charter', 'roadmap', 'reports', 'kaizen']) {
      const hash = G.tcV6RouteHash({ view: 'fleet', projectId: 'p', fleetId: 'f', tab });
      assert.deepEqual(plain(G.tcV6ParseRoute(hash)), { view: 'fleet', projectId: 'p', fleetId: 'f', tab });
    }
  });
});

describe('deep links and the scoped read, through a real shell and controller (#3465 b, f)', () => {
  const { makeDocument, withIdParsingInnerHTML } = require('./_mini-dom');
  const GROUP = 'bb51da0f-8041-4ce7-80db-82981b08df80';

  /**
   * A shell wired to a live controller as public/ui.js wires them, on `hash`.
   * @param {string} hash
   * @returns {Promise<object>}
   */
  async function mount(hash) {
    const G = load(SHELL_SRC);
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    withIdParsingInnerHTML(root, doc);
    doc.body.appendChild(root);
    let current = hash;
    const listeners = {};
    const replaced = [];
    const win = {
      location: {
        get hash() { return current; },
        set hash(v) { current = v.startsWith('#') ? v : `#${v}`; (listeners.hashchange || []).slice().forEach((fn) => fn()); }
      },
      history: { state: null, replaceState(state, title, url) { replaced.push(url); current = url; } },
      addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      removeEventListener() {}
    };
    // A project in two groups: the sidebar fleet's members share exactly one.
    const rows = [
      { id: 10, name: 'TC-Lane-A', engine: { id: 'claude' }, session: null, groups: [{ id: GROUP, name: 'TangleClaw-shared' }, { id: 'ark', name: 'TangleArk-Fleet' }] },
      { id: 12, name: 'TC-Lane-PM', engine: { id: 'claude' }, session: null, groups: [{ id: GROUP, name: 'TangleClaw-shared' }] }
    ];
    const calls = [];
    const api = async (url) => {
      calls.push(url);
      if (url === '/api/projects') return { projects: rows };
      if (url.startsWith('/api/sprint-waves')) return { waves: [], snapshot: { releases: { planned: [{ version: 'v1.0.0', carCount: 2 }] } }, groupName: 'TangleClaw-shared' };
      if (url.startsWith('/api/sprint-reports/current')) return { report: { version: 'v1.0.0', heroKpis: {}, links: { reportsHub: 'https://h/' } } };
      return null;
    };
    api.lastError = null;
    api.lastErrorCode = null;
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    let shell = null;
    const pending = [];
    const live = G.tcV6CreateLiveController({ getShell: () => shell, api, apiMutate: async () => null, storage, setInterval: () => 0, clearInterval() {} });
    shell = G.tcCreateV6Shell(doc, { root, window: win, storage, onRender: (route) => pending.push(live.handleRoute(route)) });
    pending.push(live.handleRoute(shell.getRoute()));
    const settle = async () => {
      while (pending.length) await pending.shift();
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    };
    await settle();
    return { G, doc, root, shell, live, calls, replaced, settle };
  }

  it('a link naming ?tab=roadmap opens on Roadmap and reads the waves scoped to the fleet\'s real group', async () => {
    const m = await mount('#/projects/tc-lane?tab=roadmap');
    assert.equal(m.shell.getWorkspaceMode(), 'roadmap');
    await m.live.handleRoute(m.shell.getRoute());
    m.shell.setWorkspaceMode('roadmap');
    await m.settle();
    const read = m.calls.filter((u) => u.startsWith('/api/sprint-waves?'));
    assert.ok(read.length, 'the roadmap read ran');
    assert.ok(read.every((u) => u.includes(`groupId=${GROUP}`)), `scoped to the real group: ${read.join(' ')}`);
  });

  it('choosing a tab writes it into the location without a hashchange, and back to bare for Chat', async () => {
    const m = await mount('#/projects/tc-lane');
    m.shell.setWorkspaceMode('reports');
    assert.equal(m.replaced[m.replaced.length - 1], '#/projects/tc-lane?tab=reports');
    m.shell.setWorkspaceMode('kaizen');
    assert.equal(m.replaced[m.replaced.length - 1], '#/projects/tc-lane?tab=kaizen');
    m.shell.setWorkspaceMode('chat');
    assert.equal(m.replaced[m.replaced.length - 1], '#/projects/tc-lane');
  });

  it('the old charter and kaizen keys still name tabs', async () => {
    for (const tab of ['charter', 'kaizen']) {
      const m = await mount(`#/projects/tc-lane?tab=${tab}`);
      assert.equal(m.shell.getWorkspaceMode(), tab);
    }
  });
});

describe('the Roadmap, Reports, Kaizen and Charter panels (#3465 f)', () => {
  const G = load(SHELL_SRC);
  const ok = (data) => ({ ok: true, data });

  it('Roadmap draws Active, Look-Ahead and Shipped with their counts (deliverables named), then the planned waves', () => {
    const html = G.tcV6WorkspacePanelContent('roadmap', ok({
      snapshot: { releases: { active: [{ version: 'v2.0.0', carCount: 4 }], planned: [{ version: 'v3.0.0', carCount: 1, countKind: 'deliverables' }], shipped: [{ version: 'v1.0.0', carCount: 2 }] } },
      waves: [{ id: 1, cars: ['a', 'b'] }]
    }), null);
    assert.match(html, /Active<\/h3>[^]*v2\.0\.0<\/span> <span class="v6-workspace-item-stage">4 cars/);
    assert.match(html, /Look-Ahead<\/h3>[^]*v3\.0\.0<\/span> <span class="v6-workspace-item-stage">1 deliverable</);
    assert.match(html, /Shipped<\/h3>[^]*v1\.0\.0<\/span> <span class="v6-workspace-item-stage">2 cars/);
    assert.match(html, /aria-label="Planned waves"[^]*Wave 1<\/span> <span class="v6-workspace-item-stage">2 cars/);
    assert.match(G.tcV6WorkspacePanelContent('roadmap', ok({ waves: [] }), null), /No roadmap for this fleet yet\./);
  });

  it('Reports draws the KPIs, the http(s) links (escaped) and the catalog through the sprint UI', () => {
    const ui = { renderSprintReportsCatalog: (d) => `<div class="catalog">${d.reports.length}</div>` };
    const html = G.tcV6WorkspacePanelContent('reports', ok({ report: {
      version: 'v1.2.3', heroKpis: {}, reports: [{ id: 'r' }],
      links: { reportsHub: 'https://h/?a=1&b="2"', versionReport: 'ftp://nope', roadmap: 'https://r/' }
    } }), ui);
    assert.match(html, /Version v1\.2\.3/);
    assert.match(html, /id="v6ReportLink-reportsHub" href="https:\/\/h\/\?a=1&amp;b=&quot;2&quot;"/);
    assert.doesNotMatch(html, /v6ReportLink-versionReport/, 'only http(s)');
    assert.match(html, /id="v6ReportLink-roadmap"/);
    assert.match(html, /<div class="catalog">1<\/div>/);
    assert.match(G.tcV6WorkspacePanelContent('reports', ok({}), null), /No report for the current sprint yet\./);
  });

  it('Kaizen still draws through the ledger builder, with the KPI fallback when it is not loaded', () => {
    const ui = { renderKaizenLedgerPanel: (r) => `<section>ledger ${r.items.length}</section>` };
    assert.equal(G.tcV6WorkspacePanelContent('kaizen', ok({ report: { items: [1, 2] } }), ui), '<section>ledger 2</section>');
    assert.match(G.tcV6WorkspacePanelContent('kaizen', ok({ report: { version: 'v9.0.0', heroKpis: {} } }), null), /Version v9\.0\.0/);
  });

  it('Charter no longer carries the roadmap or planned waves unless a caller passes them', () => {
    const charter = ok({ charter: { status: 'active' }, versions: [] });
    const html = G.tcV6CharterPanelContent(charter, null, null, {});
    assert.doesNotMatch(html, /Planned waves/);
    assert.match(G.tcV6CharterPanelContent(charter, ok({ waves: [] }), null, {}), /Planned waves/);
  });
});
