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
const SSOT_VIEW_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'v6-ssot-charter-view.js'), 'utf8');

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

  it('nine tabs, in order, with Charter, Roadmap, Reports and Kaizen each their own', () => {
    const html = G.tcV6WorkspaceModeBarMarkup('roadmap');
    const keys = [...html.matchAll(/id="v6WorkspaceMode-(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(keys, ['chat', 'sprint', 'charter', 'roadmap', 'reports', 'kaizen', 'docs', 'wizard', 'help']);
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
   * @param {{ui?: boolean, ssotView?: boolean, pageDocument?: boolean, globals?: object, api?: function(string): *, onRegister?: function(object, object, function(object): void): void, setTimeout?: function, clearTimeout?: function}} [opts] -
   *   `ui` loads the real sprint UI first; `ssotView` the real SSOT view script;
   *   `pageDocument` hands the controller the page's document;
   *   `globals` are set on the page's window before anything runs;
   *   `api` answers a url first (undefined falls through);
   *   `onRegister` sees each element the parse registers by id, with the shell root and the
   *   document's own register (#3747);
   *   `setTimeout`/`clearTimeout` (#3749, Arc A6815-G0-R7.1 ACCEPT) stand in for the Sprint &
   *   Cars empty-dispatch retry's own one-shot timer, so a test can fire a bounded backoff
   *   deterministically instead of waiting real seconds -- `vm.createContext`'s own global
   *   timers are a separate set `node:test`'s `mock.timers` cannot reach from outside.
   * @returns {Promise<object>}
   */
  async function mount(hash, opts) {
    const o = opts || {};
    const G = load(SHELL_SRC);
    if (o.ui) vm.runInContext(UI_SRC, G);
    if (o.ssotView) vm.runInContext(SSOT_VIEW_SRC, G);
    if (o.globals) Object.assign(G, o.globals);
    const { doc } = makeDocument([]);
    const root = doc.createElement('div');
    if (typeof o.onRegister === 'function') {
      const register = doc._register;
      doc._register = (el) => { o.onRegister(el, root, register); register(el); };
    }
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
      const over = typeof o.api === 'function' ? o.api(url) : undefined;
      if (over !== undefined) return over;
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
    const live = G.tcV6CreateLiveController({
      getShell: () => shell, api, apiMutate: async () => null, storage, setInterval: () => 0, clearInterval() {},
      document: o.pageDocument ? doc : undefined,
      // #3749 (Arc A6815-G0-R7.1 ACCEPT): only passed when a test supplies
      // its own (fake, controllable) timers -- every existing caller here
      // that never mentions these two keeps the real global setTimeout/
      // clearTimeout, unchanged from before #3749.
      ...(o.setTimeout ? { setTimeout: o.setTimeout } : {}),
      ...(o.clearTimeout ? { clearTimeout: o.clearTimeout } : {})
    });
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

  /**
   * The `<details>` cards a panel's markup draws, as stand-in elements: the
   * mini DOM parses ids only, so each `#v6WorkspacePanel` the shell paints
   * is given the cards its own markup holds (#3747). A card object lives as
   * long as the markup it came from, as a DOM node lives until replaced.
   * Each panel also gets the browser's `replaceWith` unless `replaceable` is
   * false: the node put in its place becomes the one its id finds, as it
   * would in a browser document.
   * @param {{panels: Array<object>}} seen - Collects every panel painted, newest last.
   * @param {{replaceable?: boolean}} [opts]
   * @returns {function(object, object, function(object): void): void} An onRegister hook for {@link mount}.
   */
  function panelCards(seen, opts) {
    const replaceable = !opts || opts.replaceable !== false;
    const cardsOf = (markup) => [...markup.matchAll(/<details([^>]*)>\s*<summary>([^<]*)</g)].map(([, attrs, summary]) => ({
      id: '',
      open: /\sopen(?=[\s>]|$)/.test(attrs),
      getAttribute: (name) => {
        const m = new RegExp(`\\s${name}="([^"]*)"`).exec(attrs);
        return m ? m[1] : null;
      },
      querySelector: (sel) => (sel === 'summary' ? { textContent: summary } : null)
    }));
    return (el, root, register) => {
      if (el.id !== 'v6WorkspacePanel') return;
      if (replaceable) el.replaceWith = (other) => { register(other); };
      const html = root.innerHTML;
      const start = html.indexOf('id="v6WorkspacePanel"');
      let raw = start === -1 ? '' : html.slice(start, html.indexOf('</main>', start));
      let cards = null;
      let writes = 0;
      el.painted = [];
      Object.defineProperty(el, 'innerHTML', {
        configurable: true,
        get: () => raw,
        set: (v) => { raw = String(v); cards = null; writes += 1; el.painted.push(raw); }
      });
      el.querySelectorAll = (sel) => (sel === 'details' ? (cards || (cards = cardsOf(raw))) : []);
      el.writes = () => writes;
      seen.panels.push(el);
    };
  }

  /** A roadmap read whose shipped releases arrive oldest first. */
  const roadmapRead = (shipped) => ({
    waves: [],
    snapshot: { releases: { active: [{ version: 'v6.8.15', carCount: 2 }], planned: [{ version: 'v6.8.16', carCount: 1 }], shipped } },
    groupName: 'TangleClaw-shared'
  });

  /**
   * Open the Roadmap tab on a fresh mount whose waves read is `read()`.
   * @param {function(): object} read
   * @returns {Promise<object>}
   */
  async function mountRoadmap(read, opts) {
    const seen = { panels: [] };
    const m = await mount('#/projects/tc-lane?tab=roadmap', {
      ui: true,
      api: (url) => (url.startsWith('/api/sprint-waves') ? read() : undefined),
      onRegister: panelCards(seen, opts)
    });
    m.shell.setWorkspaceMode('roadmap');
    await m.settle();
    const card = (version) => m.doc.getElementById('v6WorkspacePanel').querySelectorAll('details')
      .find((c) => c.getAttribute('data-version') === version);
    return Object.assign(m, { seen, card });
  }

  it('Released Versions draw newest first, through the real sprint UI (#3747)', async () => {
    const m = await mountRoadmap(() => roadmapRead([{ version: 'v6.8.9', carCount: 1 }, { version: 'v6.8.14', carCount: 3 }, { version: 'v6.8.10', carCount: 2 }]));
    const html = m.doc.getElementById('v6WorkspacePanel').innerHTML;
    const shipped = html.slice(html.indexOf('Released Versions'));
    const order = [...shipped.matchAll(/data-version="([^"]+)"/g)].map((x) => x[1]);
    assert.deepEqual(order, ['v6.8.14', 'v6.8.10', 'v6.8.9']);
  });

  /**
   * Open one card, close another, scroll, then redraw the whole shell three
   * times over (bare redraws and refreshes) without the roadmap changing.
   * @param {{replaceable?: boolean}} [opts]
   * @returns {Promise<object>} The mount, plus the panel and view nodes from before.
   */
  async function redrawRoadmapUnchanged(opts) {
    const m = await mountRoadmap(() => roadmapRead([{ version: 'v6.8.13', carCount: 1 }, { version: 'v6.8.14', carCount: 3 }]), opts);
    assert.equal(m.card('v6.8.14').open, false, 'a shipped release starts closed');
    assert.equal(m.card('v6.8.15').open, true, 'the active release starts open');
    m.card('v6.8.14').open = true;
    m.card('v6.8.15').open = false;
    m.doc.getElementById('v6ShellMain').scrollTop = 640;
    const first = m.doc.getElementById('v6WorkspacePanel');
    const firstMain = m.doc.getElementById('v6ShellMain');
    const writes = first.writes();
    for (let cycle = 0; cycle < 3; cycle += 1) {
      // A bare full redraw, as a background poll tick does, with no re-read...
      m.shell.setTemplates([]);
      // ...and a full refresh, which redraws and re-reads the open tab.
      await m.live.refresh();
      await m.settle();
    }
    assert.notEqual(m.doc.getElementById('v6ShellMain'), firstMain, 'the shell really was redrawn');
    assert.equal(m.card('v6.8.14').open, true, 'the card the operator opened is still open');
    assert.equal(m.card('v6.8.15').open, false, 'the card the operator closed is still closed');
    assert.equal(m.card('v6.8.13').open, false, 'an untouched card keeps its own state');
    assert.equal(m.doc.getElementById('v6ShellMain').scrollTop, 640, 'the view keeps its scroll');
    return Object.assign(m, { first, writes });
  }

  it('unrelated background redraws keep the live Roadmap panel node itself, with its open cards and scroll (#3747)', async () => {
    const m = await redrawRoadmapUnchanged();
    const panel = m.doc.getElementById('v6WorkspacePanel');
    assert.equal(panel, m.first, 'the same #v6WorkspacePanel node, never rebuilt');
    assert.equal(panel.writes(), m.writes, 'its content was never rewritten');
    const after = m.seen.panels.slice(m.seen.panels.indexOf(m.first) + 1);
    assert.equal(after.filter((p) => p.writes() > 0).length, 0, 'no panel drawn after it was ever painted into');
  });

  it('where the node cannot be carried across, a rebuilt panel still keeps the open cards and scroll (#3747)', async () => {
    const m = await redrawRoadmapUnchanged({ replaceable: false });
    assert.notEqual(m.doc.getElementById('v6WorkspacePanel'), m.first, 'rebuilt, without replaceWith');
  });

  it('a re-read that really changes the roadmap repaints it, keeping the open card and the scroll (#3747)', async () => {
    let shipped = [{ version: 'v6.8.14', carCount: 3 }];
    const m = await mountRoadmap(() => roadmapRead(shipped));
    m.card('v6.8.14').open = true;
    m.doc.getElementById('v6ShellMain').scrollTop = 320;
    const reads = m.calls.filter((u) => u.startsWith('/api/sprint-waves?')).length;
    const totalWrites = () => m.seen.panels.reduce((n, p) => n + p.writes(), 0);
    const writesBefore = totalWrites();
    shipped = [{ version: 'v6.8.12', carCount: 1 }, { version: 'v6.8.14', carCount: 4 }];
    await m.live.refresh();
    await m.settle();
    assert.ok(m.calls.filter((u) => u.startsWith('/api/sprint-waves?')).length > reads, 'the panel re-read the waves');
    assert.ok(totalWrites() > writesBefore, 'the changed read repainted the panel in place');
    const html = m.doc.getElementById('v6WorkspacePanel').innerHTML;
    assert.match(html, /Released Versions[^]*data-version="v6\.8\.14"[^]*data-version="v6\.8\.12"/, 'the new release list is drawn, newest first');
    assert.equal(m.card('v6.8.14').open, true, 'the open card stayed open across the real change');
    assert.equal(m.card('v6.8.12').open, false, 'the newly drawn card starts as its markup says');
    assert.equal(m.doc.getElementById('v6ShellMain').scrollTop, 320, 'the view kept its scroll');
  });

  it('choosing the tab already shown keeps its open cards and scroll (#3747)', async () => {
    const m = await mountRoadmap(() => roadmapRead([{ version: 'v6.8.14', carCount: 3 }]));
    m.card('v6.8.14').open = true;
    m.doc.getElementById('v6ShellMain').scrollTop = 200;
    m.shell.setWorkspaceMode('roadmap');
    assert.equal(m.card('v6.8.14').open, true);
    assert.equal(m.doc.getElementById('v6ShellMain').scrollTop, 200);
    await m.settle();
    assert.equal(m.card('v6.8.14').open, true, 'and after the re-read that choosing a tab fires');
  });

  /**
   * Open Kaizen, with each panel node counting the TangleLens inserts it gets.
   * @param {{replaceable?: boolean}} [opts]
   * @returns {Promise<object>}
   */
  async function mountKaizen(opts) {
    const seen = { panels: [] };
    const cards = panelCards(seen, opts);
    const section = { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
    const m = await mount('#/projects/tc-lane?tab=kaizen', {
      ui: true,
      pageDocument: true,
      onRegister: (el, root, register) => {
        cards(el, root, register);
        if (el.id !== 'v6WorkspacePanel') return;
        // A stand-in for the browser's insertAdjacentHTML: the lens is part
        // of this node until its content is replaced.
        // `lensInserts` counts this paint's inserts, `lensMax` the most any paint of this node got.
        el.lensInserts = 0;
        el.lensMax = 0;
        const inner = Object.getOwnPropertyDescriptor(el, 'innerHTML');
        Object.defineProperty(el, 'innerHTML', { configurable: true, get: inner.get, set: (v) => { el.lensInserts = 0; inner.set(v); } });
        el.insertAdjacentHTML = (where, html) => {
          if (!/v6-tanglelens/.test(html)) return;
          el.lensInserts += 1;
          el.lensMax = Math.max(el.lensMax, el.lensInserts);
        };
        el.querySelector = (sel) => (sel === '.v6-tanglelens' && el.lensInserts ? section : null);
      }
    });
    m.shell.setWorkspaceMode('kaizen');
    await m.settle();
    const first = m.doc.getElementById('v6WorkspacePanel');
    const reads = m.calls.filter((u) => u.startsWith('/api/sprint-reports/current')).length;
    // Bare full redraws, as background poll ticks do: nothing is re-read.
    m.shell.setTemplates([]);
    m.shell.setTemplates([]);
    await m.settle();
    assert.equal(m.calls.filter((u) => u.startsWith('/api/sprint-reports/current')).length, reads, 'no re-read happened');
    return Object.assign(m, { seen, first });
  }

  it('Kaizen\'s TangleLens stays on the live panel node across background redraws, installed once (#3747)', async () => {
    const m = await mountKaizen();
    const panel = m.doc.getElementById('v6WorkspacePanel');
    assert.equal(panel, m.first, 'the same node');
    assert.equal(panel.lensInserts, 1, 'carrying its one TangleLens');
    assert.equal(panel.lensMax, 1, 'never installed twice');
  });

  it('Kaizen\'s TangleLens is installed once on each paint of its own read, a rebuilt panel included (#3747)', async () => {
    const m = await mountKaizen({ replaceable: false });
    const seen = m.seen;
    const panel = m.doc.getElementById('v6WorkspacePanel');
    assert.notEqual(panel, m.first, 'rebuilt, without replaceWith');
    assert.equal(panel.lensInserts, 1, 'the panel on screen carries TangleLens once');
    assert.ok(seen.panels.every((p) => (p.lensMax || 0) <= 1), 'never twice on one paint');
    assert.ok(seen.panels.filter((p) => p.lensMax === 1).length >= 2, 'reinstalled after a background redraw');
    // Content that is not the read's own never gets it.
    assert.equal(m.shell.setWorkspacePanel('kaizen', '<p class="v6-workspace-empty">Something else.</p>'), true);
    assert.equal(panel.lensInserts, 0, 'no TangleLens on other content');
    assert.equal(panel.querySelector('.v6-tanglelens'), null);
  });

  it('reloading or reselecting Docs keeps the drawn document on screen, its cards and scroll, and navigation still works (#3747)', async () => {
    const seen = { panels: [] };
    const attached = [];
    const m = await mount('#/projects/tc-lane?tab=docs', {
      pageDocument: true,
      globals: {
        // Stand-ins for the dynamically loaded SSOT view: a document is one card and its id.
        tcV6MountSsotView: (d, ctx) => `<details id="v6SsotCard-${ctx.activeDocumentId}"><summary>Section</summary></details><p>doc ${ctx.activeDocumentId}</p>`,
        tcV6AttachSsotViewListeners: (panel, listenerOpts) => { attached.push(listenerOpts); }
      },
      api: (url) => {
        if (/\/api\/v6\/projects\/\d+\/ssot-docs$/.test(url)) {
          return { manifest: { version: 1, revision: 0, documents: [{ id: 'a', title: 'A', kind: 'markdown' }, { id: 'b', title: 'B', kind: 'markdown' }] }, warnings: [], canPublish: false };
        }
        const doc = /\/ssot-docs\/(\w+)$/.exec(url);
        return doc ? { doc: { id: doc[1] }, bodyHtml: `<p>${doc[1]}</p>` } : undefined;
      },
      onRegister: panelCards(seen)
    });
    m.shell.setWorkspaceMode('docs');
    await m.settle();
    const panel = m.doc.getElementById('v6WorkspacePanel');
    assert.match(panel.innerHTML, /doc a/, 'the first document is drawn');
    panel.querySelectorAll('details')[0].open = true;
    m.doc.getElementById('v6ShellMain').scrollTop = 480;
    const painted = panel.painted.length;
    // A reload (refresh re-reads the open tab) and a reselect of the same tab.
    await m.live.refresh();
    await m.settle();
    m.shell.setWorkspaceMode('docs');
    await m.settle();
    const now = m.doc.getElementById('v6WorkspacePanel');
    assert.equal(now, panel, 'the same Docs node is on screen');
    const later = now.painted.slice(painted);
    assert.ok(later.every((h) => !/Loading/.test(h)), `never painted "Loading" over it: ${later.join(' | ')}`);
    assert.ok(later.every((h) => /doc a/.test(h)), 'only ever the same document');
    assert.equal(now.querySelectorAll('details')[0].open, true, 'the open card stayed open');
    assert.equal(m.doc.getElementById('v6ShellMain').scrollTop, 480, 'the scroll stayed');
    // The listener on screen still navigates, with the newest load's context.
    assert.ok(attached.length, 'navigation listeners were attached');
    attached[attached.length - 1].onNavigate('b');
    await m.settle();
    assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /doc b/, 'clicking another document opens it');
  });

  it('one click on the Docs index navigates once, however often Docs was reselected or redrawn first (#3747)', async () => {
    const seen = { panels: [] };
    const cards = panelCards(seen);
    const m = await mount('#/projects/tc-lane?tab=docs', {
      pageDocument: true,
      ssotView: true,
      api: (url) => {
        if (/\/api\/v6\/projects\/\d+\/ssot-docs$/.test(url)) {
          return { manifest: { version: 1, revision: 0, documents: [{ id: 'a', title: 'A', kind: 'markdown' }, { id: 'b', title: 'B', kind: 'markdown' }] }, warnings: [], canPublish: false };
        }
        const doc = /\/ssot-docs\/(\w+)$/.exec(url);
        return doc ? { doc: { id: doc[1] }, bodyHtml: `<p>body ${doc[1]}</p>` } : undefined;
      },
      onRegister: (el, root, register) => {
        cards(el, root, register);
        if (el.id !== 'v6WorkspacePanel') return;
        // Keep the real view script's click listeners, so a click can be
        // dispatched to them as the browser would: every listener on the root.
        el.clickListeners = [];
        const add = el.addEventListener;
        el.addEventListener = (type, fn) => { if (type === 'click') el.clickListeners.push(fn); add(type, fn); };
      }
    });
    m.shell.setWorkspaceMode('docs');
    await m.settle();
    // Docs reselected again and again, and the shell redrawn in between.
    for (let i = 0; i < 3; i += 1) {
      m.shell.setWorkspaceMode('docs');
      await m.settle();
      m.shell.setTemplates([]);
      await m.settle();
    }
    const panel = m.doc.getElementById('v6WorkspacePanel');
    assert.equal(panel.clickListeners.length, 1, 'one delegated listener on the root');
    const reads = () => m.calls.filter((u) => /\/ssot-docs\/b$/.test(u)).length;
    // One real click on the index link for document b, bubbling to the root.
    const link = { getAttribute: (name) => (name === 'data-ssot-doc' ? 'b' : null) };
    const event = { type: 'click', target: { closest: (sel) => (sel === '.v6-ssot-index-link' ? link : null) } };
    panel.clickListeners.forEach((fn) => fn(event));
    await m.settle();
    assert.equal(reads(), 1, 'exactly one read of the document clicked');
    assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /body b/, 'and it is drawn');
  });

  it('setWorkspacePanel skips a repaint of the markup already shown, and says whether it painted (#3747)', async () => {
    const m = await mountRoadmap(() => roadmapRead([{ version: 'v6.8.14', carCount: 3 }]));
    const panel = m.doc.getElementById('v6WorkspacePanel');
    const html = '<p class="v6-workspace-empty">Changed.</p>';
    assert.equal(m.shell.setWorkspacePanel('roadmap', html), true, 'new markup paints');
    const writes = panel.writes();
    assert.equal(m.shell.setWorkspacePanel('roadmap', html), false, 'the same markup again does not');
    assert.equal(panel.writes(), writes, 'and never touches the panel');
    assert.equal(m.shell.setWorkspacePanel('kaizen', html), false, 'a tab not shown is only cached');
  });

  /**
   * A fake, test-controlled `setTimeout`/`clearTimeout` pair (#3749, Arc
   * A6815-G0-R7.1 ACCEPT): records every scheduled call rather than
   * actually waiting, so a bounded multi-second backoff fires
   * deterministically and instantly. `fire()` snapshots and clears the
   * pending set FIRST, so a callback that itself schedules a new timer
   * while firing is not re-fired by this same call -- exactly the
   * shape `scheduleSprintEmptyRetry`'s own next attempt takes.
   * @returns {{setTimeout: function, clearTimeout: function, pendingDelays: () => number[], fire: () => Promise<void>}}
   */
  function fakeDelay() {
    let nextId = 1;
    const pending = new Map();
    return {
      setTimeout: (fn, ms) => { const id = nextId++; pending.set(id, { fn, ms }); return id; },
      clearTimeout: (id) => { pending.delete(id); },
      pendingDelays: () => [...pending.values()].map((p) => p.ms),
      async fire() {
        const entries = [...pending.values()];
        pending.clear();
        for (const { fn } of entries) await fn();
      }
    };
  }

  describe('Sprint & Cars: bounded, deduplicated automatic empty-dispatch convergence (#3749, Arc A6815-G0-R7.1 ACCEPT)', () => {
    it('retries on the exact 2s/4s/6s backoff, paints the real board exactly once real cars arrive, and stops', async () => {
      const delay = fakeDelay();
      let dispatchFilled = false;
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => {
          if (!url.startsWith('/api/sprint-waves')) return undefined;
          return dispatchFilled
            ? { waves: [], dispatch: { 'V1-W1-C': { stage: 'claimed' } }, snapshot: { releases: {}, cars: [] } }
            : { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } };
        }
      });
      assert.equal(m.shell.getWorkspaceMode(), 'sprint');
      assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /No cars are on the board yet/);
      assert.deepEqual(delay.pendingDelays(), [2000], 'first retry scheduled at the 2s backoff');
      await delay.fire();
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [4000], 'still empty -- second retry scheduled at the 4s backoff');
      dispatchFilled = true;
      await delay.fire();
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'real cars arrived -- no further retry scheduled');
      assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /V1-W1-C/, 'the real board painted');
    });

    it('stops after exactly 3 bounded attempts on a terminal all-empty outcome -- no infinite polling, no dangling timer', async () => {
      const delay = fakeDelay();
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => (url.startsWith('/api/sprint-waves')
          ? { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } } : undefined)
      });
      assert.deepEqual(delay.pendingDelays(), [2000]);
      await delay.fire(); await m.settle();
      assert.deepEqual(delay.pendingDelays(), [4000]);
      await delay.fire(); await m.settle();
      assert.deepEqual(delay.pendingDelays(), [6000]);
      await delay.fire(); await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'budget exhausted -- no 4th retry, no dangling timer');
      assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /No cars are on the board yet/,
        'a clear, non-spinning degraded empty state, never a stuck loading indicator');
    });

    it('stops retrying immediately on a failed/error read (rate-limited), with no further retry scheduled', async () => {
      const delay = fakeDelay();
      let failNow = false;
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => {
          if (!url.startsWith('/api/sprint-waves')) return undefined;
          if (failNow) return null; // `read()` reads this as a failed/not-ok answer
          return { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } };
        }
      });
      assert.deepEqual(delay.pendingDelays(), [2000]);
      failNow = true;
      await delay.fire();
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'a failed read stops the retry chain, never schedules another attempt');
      assert.match(m.doc.getElementById('v6WorkspacePanel').innerHTML, /Could not load this/,
        'a clear, non-spinning degraded state for the failure, never a stuck loading indicator');
    });

    it('a manual tab switch away cancels the pending retry timer, and switching back starts a fresh one', async () => {
      const delay = fakeDelay();
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => (url.startsWith('/api/sprint-waves') ? { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } } : undefined)
      });
      assert.deepEqual(delay.pendingDelays(), [2000]);
      m.shell.setWorkspaceMode('charter');
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'leaving the Sprint & Cars tab cancels the pending retry');
      m.shell.setWorkspaceMode('sprint');
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [2000], 'returning to the tab starts a fresh bounded retry, not a continuation');
    });

    it('switching to Chat (a hidden-panel mode loadWorkspacePanel is never called for) also cancels the pending retry, with no further reads', async () => {
      const delay = fakeDelay();
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => (url.startsWith('/api/sprint-waves') ? { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } } : undefined)
      });
      assert.deepEqual(delay.pendingDelays(), [2000]);
      const reads = m.calls.filter((u) => u.startsWith('/api/sprint-waves')).length;
      // Chat hides #v6WorkspacePanel entirely (`workspaceVisibility('chat').panel`
      // is false) -- `loadWorkspacePanel` itself is never called for it, unlike
      // the `charter` switch the sibling test above already covers.
      m.shell.setWorkspaceMode('chat');
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'leaving to Chat cancels the pending retry too');
      // Proof the cancelled timer really is inert, not just removed from the
      // fake's own bookkeeping: firing whatever WAS pending (if anything
      // slipped through) must produce no new read and no paint.
      await delay.fire();
      await m.settle();
      assert.equal(m.calls.filter((u) => u.startsWith('/api/sprint-waves')).length, reads, 'no further read happened');
    });

    it('destroy() with a pending retry timer clears it immediately, with no further reads or paints', async () => {
      const delay = fakeDelay();
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => (url.startsWith('/api/sprint-waves') ? { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } } : undefined)
      });
      assert.deepEqual(delay.pendingDelays(), [2000]);
      const reads = m.calls.filter((u) => u.startsWith('/api/sprint-waves')).length;
      const htmlBefore = m.doc.getElementById('v6WorkspacePanel').innerHTML;
      m.shell.destroy();
      assert.deepEqual(delay.pendingDelays(), [], 'destroy() clears the pending timer immediately');
      await delay.fire();
      await m.settle();
      assert.equal(m.calls.filter((u) => u.startsWith('/api/sprint-waves')).length, reads, 'no further read after destroy()');
      assert.equal(m.doc.getElementById('v6WorkspacePanel').innerHTML, htmlBefore, 'no further paint after destroy()');
    });

    it('destroy() while an empty-dispatch read is already in flight stops its late resolution from scheduling a retry or painting', async () => {
      const delay = fakeDelay();
      let resolveRead;
      const inFlight = new Promise((resolve) => { resolveRead = resolve; });
      let askedOnce = false;
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => {
          if (!url.startsWith('/api/sprint-waves')) return undefined;
          if (!askedOnce) { askedOnce = true; return { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } }; }
          return inFlight; // the NEXT (retry) read never resolves until the test lets it
        }
      });
      assert.deepEqual(delay.pendingDelays(), [2000]);
      const htmlBefore = m.doc.getElementById('v6WorkspacePanel').innerHTML;
      await delay.fire(); // fires the 2s retry, which starts the in-flight read above and awaits it
      // The read is still pending -- destroy the shell while it hangs.
      m.shell.destroy();
      resolveRead({ waves: [], dispatch: { 'V1-W1-C': { stage: 'claimed' } }, snapshot: { releases: {}, cars: [] } });
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'the late-resolving read never scheduled a new retry after destroy()');
      assert.equal(m.doc.getElementById('v6WorkspacePanel').innerHTML, htmlBefore, 'the late-resolving read never painted after destroy(), even though it carried real cars');
    });

    it('switching Sprint -> Chat while the retry\'s own fetch is already in flight (not just pending) stops its late resolution from reaching the hidden panel (PRR-B round 2)', async () => {
      const delay = fakeDelay();
      let resolveRead;
      let inFlight = new Promise((resolve) => { resolveRead = resolve; });
      let askedOnce = false;
      const m = await mount('#/projects/tc-lane?tab=sprint', {
        setTimeout: delay.setTimeout,
        clearTimeout: delay.clearTimeout,
        api: (url) => {
          if (!url.startsWith('/api/sprint-waves')) return undefined;
          if (!askedOnce) { askedOnce = true; return { waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } }; }
          return inFlight; // the retry's own fetch never resolves until the test lets it
        }
      });
      assert.deepEqual(delay.pendingDelays(), [2000]);
      const reads = m.calls.filter((u) => u.startsWith('/api/sprint-waves')).length;
      await delay.fire(); // fires the 2s retry, which starts the in-flight read above and awaits it
      // The retry's own fetch is already in flight (the timer already fired,
      // the network read not yet resolved) -- switch away before it settles.
      m.shell.setWorkspaceMode('chat');
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'switching away cancelled the (already fired) timer slot');
      // Chat hides #v6WorkspacePanel entirely -- it is cleared, empty, the
      // moment the switch happens (#3667); that emptiness is the baseline
      // a late resolution must never overwrite.
      const htmlOnChat = m.doc.getElementById('v6WorkspacePanel').innerHTML;
      // An empty late resolution must not restart a hidden retry chain...
      resolveRead({ waves: [], dispatch: {}, snapshot: { releases: {}, cars: [] } });
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'a late EMPTY resolution never schedules a new retry while Chat is active');
      assert.equal(m.doc.getElementById('v6WorkspacePanel').innerHTML, htmlOnChat, 'and never paints into the (now hidden) Sprint panel');
      assert.equal(m.calls.filter((u) => u.startsWith('/api/sprint-waves')).length, reads + 1, 'no further Sprint read happened');
      // ...and neither must a late NON-empty one, from a second such race.
      inFlight = new Promise((resolve) => { resolveRead = resolve; });
      m.shell.setWorkspaceMode('sprint');
      await m.settle();
      m.shell.setWorkspaceMode('chat');
      await m.settle();
      resolveRead({ waves: [], dispatch: { 'V1-W1-C': { stage: 'claimed' } }, snapshot: { releases: {}, cars: [] } });
      await m.settle();
      assert.deepEqual(delay.pendingDelays(), [], 'a late NON-empty resolution schedules nothing either');
      assert.equal(m.doc.getElementById('v6WorkspacePanel').innerHTML, htmlOnChat, 'and never paints the real cars into the hidden panel');
    });

  });
});

describe('newest-to-oldest ordering in the Reports, Kaizen, Docs and Released Versions tabs (#3747)', () => {
  const G = load(SHELL_SRC);
  const ok = (data) => ({ ok: true, data });
  const ids = (list) => plain(list).map((x) => x.id);

  it('versions compare numerically, so v6.10 is newer than v6.8, and ties keep the read\'s order', () => {
    const list = [{ id: 'a', v: 'v6.8.2' }, { id: 'b', v: 'v6.10.0' }, { id: 'c', v: '6.8.10' }, { id: 'd', v: 'v6.8.10' }, { id: 'e', v: 'notes' }];
    assert.deepEqual(ids(G.tcV6SortNewestFirst(list, { versionOf: (x) => x.v })), ['b', 'c', 'd', 'a', 'e']);
    assert.deepEqual(plain(list.map((x) => x.id)), ['a', 'b', 'c', 'd', 'e'], 'the read is never reordered in place');
    assert.deepEqual(ids(G.tcV6SortNewestFirst(list, {})), ['a', 'b', 'c', 'd', 'e'], 'no key keeps the order');
    assert.deepEqual(plain(G.tcV6SortNewestFirst(null, {})), []);
  });

  it('a time orders first, then the version, and an unreadable time sorts after a readable one', () => {
    const list = [
      { id: 'old', t: '2026-11-27T06:31:58Z', v: 'v6.6.0' },
      { id: 'bad', t: 'not a date', v: 'v6.9.0' },
      { id: 'new', t: '2026-12-14T19:47:56Z', v: 'v6.8.14' },
      { id: 'same-newer-sprint', t: '2026-11-27T06:31:58Z', v: 'v6.6.2' }
    ];
    assert.deepEqual(ids(G.tcV6SortNewestFirst(list, { timeOf: (x) => x.t, versionOf: (x) => x.v })), ['new', 'same-newer-sprint', 'old', 'bad']);
  });

  it('Reports hands the catalog to the sprint UI newest version first', () => {
    let given = null;
    const ui = { renderSprintReportsCatalog: (d) => { given = d.reports; return '<div class="catalog"></div>'; } };
    G.tcV6WorkspacePanelContent('reports', ok({ report: {
      version: 'v6.8.14', heroKpis: {},
      reports: [{ id: 'v5.30' }, { id: 'v6.8.9', version: 'v6.8.9' }, { id: 'v6.10.1' }, { id: 'v6.8.14', version: 'v6.8.14' }]
    } }), ui);
    assert.deepEqual(ids(given), ['v6.10.1', 'v6.8.14', 'v6.8.9', 'v5.30']);
  });

  it('Kaizen hands the ledger its items and Gate 0 feed newest first, and its catalog by version', () => {
    let given = null;
    const ui = { renderKaizenLedgerPanel: (r) => { given = r; return '<section></section>'; } };
    const report = {
      items: [{ id: 'i1', created_at: '2026-11-27T06:31:58Z', origin_sprint: 'v6.6.0' }, { id: 'i2', created_at: '2026-12-14T19:47:56Z', origin_sprint: 'v6.8.14' }],
      gate0Feed: [{ id: 'g1', created_at: '2026-11-27T06:31:58Z', origin_sprint: 'v6.6.0' }, { id: 'g2', created_at: '2026-11-27T06:31:58Z', origin_sprint: 'v6.6.2' }],
      reports: [{ id: 'v6.8.9' }, { id: 'v6.8.14' }]
    };
    G.tcV6WorkspacePanelContent('kaizen', ok({ report }), ui);
    assert.deepEqual(ids(given.items), ['i2', 'i1']);
    assert.deepEqual(ids(given.gate0Feed), ['g2', 'g1'], 'a tie on time falls to the newer origin sprint');
    assert.deepEqual(ids(given.reports), ['v6.8.14', 'v6.8.9']);
    assert.deepEqual(plain(report.items).map((x) => x.id), ['i1', 'i2'], 'the read itself is not reordered');
    const ordered = { items: [{ id: 'a', created_at: '2026-12-14T00:00:00Z' }], gate0Feed: [], reports: [{ id: 'v2' }] };
    assert.equal(G.tcV6NewestFirstReport(ordered), ordered, 'an already-ordered report is handed on as it is');
  });

  it('the built-in Released Versions list is newest first, while active and planned keep the read\'s order', () => {
    const html = G.tcV6WorkspacePanelContent('roadmap', ok({ snapshot: { releases: {
      planned: [{ version: 'v6.8.16' }, { version: 'v6.9.0' }],
      shipped: [{ version: 'v6.8.9' }, { version: 'v6.8.14' }, { version: 'v6.8.10' }]
    } } }), null);
    const shipped = html.slice(html.indexOf('Shipped'));
    assert.deepEqual([...shipped.matchAll(/v6-workspace-item-id">(v[\d.]+)</g)].map((x) => x[1]), ['v6.8.14', 'v6.8.10', 'v6.8.9']);
    const planned = html.slice(html.indexOf('Look-Ahead'), html.indexOf('Shipped'));
    assert.deepEqual([...planned.matchAll(/v6-workspace-item-id">(v[\d.]+)</g)].map((x) => x[1]), ['v6.8.16', 'v6.9.0']);
  });
});

describe('workspace panel state across a repaint: the pure helpers (#3747)', () => {
  const G = load(SHELL_SRC);

  /**
   * A stand-in `<details>`.
   * @param {object} attrs - `id`, `data-version`, `data-details-key`, `summary`, `open`.
   * @returns {object}
   */
  const card = (attrs) => ({
    id: attrs.id || '',
    open: Boolean(attrs.open),
    getAttribute: (name) => (attrs[name] == null ? null : attrs[name]),
    querySelector: (sel) => (sel === 'summary' && attrs.summary != null ? { textContent: attrs.summary } : null)
  });
  const panelOf = (cards, scrollTop) => ({ scrollTop: scrollTop || 0, querySelectorAll: (sel) => (sel === 'details' ? cards : []) });

  it('captures open state by id, data-version, data-details-key or summary, and restores it onto fresh cards', () => {
    const before = [card({ id: 'x', open: true }), card({ 'data-version': 'v1', open: true }), card({ 'data-details-key': 'k' }), card({ summary: ' Notes ', open: true })];
    const state = G.tcV6CaptureWorkspacePanelState(panelOf(before, 12), { scrollTop: 640 });
    assert.equal(state.panelScrollTop, 12);
    assert.equal(state.scrollerScrollTop, 640);
    const after = [card({ id: 'x' }), card({ 'data-version': 'v1' }), card({ 'data-details-key': 'k', open: true }), card({ summary: 'Notes' }), card({ 'data-version': 'new', open: true })];
    G.tcV6RestoreWorkspacePanelDetails(panelOf(after), state);
    assert.deepEqual(after.map((c) => c.open), [true, true, false, true, true], 'a card the capture never saw keeps its own state');
  });

  it('cards sharing a key keep their own states by position, and a card with no key is left alone', () => {
    const before = [card({ summary: 'Details', open: true }), card({ summary: 'Details' }), card({ open: true })];
    const state = G.tcV6CaptureWorkspacePanelState(panelOf(before), null);
    const after = [card({ summary: 'Details' }), card({ summary: 'Details', open: true }), card({})];
    G.tcV6RestoreWorkspacePanelDetails(panelOf(after), state);
    assert.deepEqual(after.map((c) => c.open), [true, false, false]);
  });

  it('scroll is restored only where there was some, and nothing at all without a capture', () => {
    const panel = panelOf([], 0);
    const scroller = { scrollTop: 0 };
    G.tcV6RestoreWorkspacePanelScroll(panel, scroller, { panelScrollTop: 0, scrollerScrollTop: 300 });
    assert.equal(panel.scrollTop, 0);
    assert.equal(scroller.scrollTop, 300);
    G.tcV6RestoreWorkspacePanelScroll(panel, scroller, null);
    G.tcV6RestoreWorkspacePanelDetails(panel, null);
    assert.equal(scroller.scrollTop, 300);
    assert.doesNotThrow(() => G.tcV6CaptureWorkspacePanelState(null, null));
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
