'use strict';
/**
 * #4330 (Architect A-6828-W1-4330-1 c): the second door. A request naming
 * only a group or a fleet whose group has no shared folder used to pass
 * `_v6ScopedToProjectWithNoGroup` (it asked for a projectId) and then read
 * THIS install's own `roadmap2-data.json`, `LANE_QUEUE.md`, sync status,
 * reports hub, `CHANGELOG.md`, `version.json` and git tags as if they were
 * that fleet's. The predicate now holds for every named scope without a
 * shared folder, and the two checkout reads go through `_v6ScopeCheckoutRoot`.
 * The bare dashboard (nothing named) keeps this install's own files.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const server = require('../server');

const ENV_KEYS = ['TANGLECLAW_ROADMAP2_DATA_PATH', 'TANGLECLAW_LANE_QUEUE_PATH', 'TANGLECLAW_DOCS_RELEASES_DIR'];
const saved = {};
let tmp;
/** The "install's own" roadmap this test plants, which names a repository, so a leak is visible as that name. */
const INSTALL_REPO = 'Host-Install/Own-Repo';

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4330-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  fs.writeFileSync(path.join(tmp, 'roadmap2-data.json'), JSON.stringify({ repo: INSTALL_REPO, releases: [{ version: '1.0.0', trains: [] }] }));
  fs.writeFileSync(path.join(tmp, 'LANE_QUEUE.md'), '# Active Sprint: v1.0.0\n');
  fs.mkdirSync(path.join(tmp, 'releases'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'releases', 'v9.9.9.md'), '# v9.9.9\n'); // this install's own shipped release
  fs.mkdirSync(path.join(tmp, 'seat', 'docs', 'releases'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'seat', 'docs', 'releases', 'v1.2.3.md'), '# v1.2.3\n'); // the named project's own
  process.env.TANGLECLAW_ROADMAP2_DATA_PATH = path.join(tmp, 'roadmap2-data.json');
  process.env.TANGLECLAW_LANE_QUEUE_PATH = path.join(tmp, 'LANE_QUEUE.md');
  process.env.TANGLECLAW_DOCS_RELEASES_DIR = path.join(tmp, 'releases');
});
after(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Every way a request can name a group or fleet and still resolve no shared folder. */
const NAMED_NO_FOLDER = [
  ['a group alone', { projectId: null, groupId: 'g-docs', fleetId: null, projectPath: null, sharedDir: null }],
  ['a group whose settings hold no shared directory, with a project in it', { projectId: 5, groupId: 'g-docs', fleetId: null, projectPath: '/seat', sharedDir: null }],
  ['a fleet id alone', { projectId: null, groupId: null, fleetId: 'Docs', projectPath: null, sharedDir: null }],
  ['a project with no group (#3345, unchanged)', { projectId: 5, groupId: null, fleetId: null, projectPath: '/seat', sharedDir: null }]
];
const BARE = { projectId: null, groupId: null, fleetId: null, projectPath: null, sharedDir: null };

describe('_v6ScopedToProjectWithNoGroup holds for every named scope without a shared folder (#4330)', () => {
  for (const [label, scope] of NAMED_NO_FOLDER) {
    it(`${label}: no install-wide file is read`, () => {
      assert.equal(server._v6ScopedToProjectWithNoGroup(scope), true);
      assert.equal(server._v6LaneQueuePath(scope), null);
      assert.equal(server._v6LoadRoadmapSyncStatus(scope), null);
      const roadmap = server._v6LoadRoadmapData(scope);
      assert.equal(roadmap.source, 'fallback');
      assert.equal(roadmap.repo, null, 'the install\'s own repository must not be named for this scope');
      assert.equal(JSON.stringify(roadmap).includes(INSTALL_REPO), false);
    });
  }

  it('a scope with a shared folder reads that folder, and the bare dashboard reads this install\'s own (unchanged)', () => {
    const shared = path.join(tmp, 'shared');
    fs.mkdirSync(path.join(shared, 'roadmap-board'), { recursive: true });
    fs.writeFileSync(path.join(shared, 'roadmap-board', 'roadmap2-data.json'), JSON.stringify({ repo: 'Acme/Widgets', releases: [] }));
    const fleet = { projectId: null, groupId: 'g-acme', fleetId: null, projectPath: null, sharedDir: shared };
    assert.equal(server._v6ScopedToProjectWithNoGroup(fleet), false);
    assert.equal(server._v6LaneQueuePath(fleet), path.join(shared, 'LANE_QUEUE.md'));
    assert.equal(server._v6LoadRoadmapData(fleet).repo, 'Acme/Widgets');
    assert.equal(server._v6ScopedToProjectWithNoGroup(BARE), false);
    assert.equal(server._v6ScopedToProjectWithNoGroup(null), false);
    assert.equal(server._v6LaneQueuePath(BARE), path.join(tmp, 'LANE_QUEUE.md'));
    const own = server._v6LoadRoadmapData(BARE);
    assert.equal(own.source, 'roadmap2-data.json');
    assert.equal(own.repo, INSTALL_REPO);
  });
});

describe('_v6ScopeCheckoutRoot: whose CHANGELOG.md, version.json and git tags answer (#4330)', () => {
  it('the named project\'s own path when it has one', () => {
    assert.equal(server._v6ScopeCheckoutRoot({ projectId: 5, groupId: 'g', projectPath: '/seat' }), '/seat');
    assert.equal(server._v6ScopeCheckoutRoot({ projectId: 5, projectPath: '/seat', sharedDir: null }), '/seat');
  });
  it('null for a group or fleet that resolved no project path: this checkout is not that fleet\'s', () => {
    assert.equal(server._v6ScopeCheckoutRoot({ projectId: null, groupId: 'g-docs', fleetId: null, projectPath: null }), null);
    assert.equal(server._v6ScopeCheckoutRoot({ projectId: null, groupId: null, fleetId: 'Docs', projectPath: null }), null);
    assert.equal(server._v6ScopeCheckoutRoot({ projectId: null, groupId: 'g-acme', projectPath: null, sharedDir: '/shared' }), null, 'a shared folder is not a checkout either');
  });
  it('this install\'s own checkout only for a request naming nothing', () => {
    const root = server._v6ScopeCheckoutRoot(BARE);
    assert.equal(typeof root, 'string');
    assert.ok(fs.existsSync(path.join(root, 'server.js')), 'the server\'s own checkout');
    assert.equal(server._v6ScopeCheckoutRoot({}), root);
    assert.equal(server._v6ScopeCheckoutRoot(undefined), root);
  });
});

describe('_v6DocsReleaseVersions: whose docs/releases are a fleet\'s shipped versions (#4342, A-6828-W1-4330-2)', () => {
  it('a named scope that resolved no checkout has none: this install\'s own are not that fleet\'s', () => {
    assert.deepEqual(server._v6DocsReleaseVersions({ projectId: null, groupId: 'g-docs', fleetId: null, projectPath: null, sharedDir: null }), []);
    assert.deepEqual(server._v6DocsReleaseVersions({ projectId: null, groupId: 'g-acme', fleetId: null, projectPath: null, sharedDir: '/shared' }), [], 'a shared folder is not a checkout');
    assert.deepEqual(server._v6DocsReleaseVersions({ projectId: null, groupId: null, fleetId: 'Docs', projectPath: null }), []);
  });
  it('the named project\'s own docs/releases when it has a path; this install\'s own (the env override included) for a request naming nothing', () => {
    assert.deepEqual(server._v6DocsReleaseVersions({ projectId: 5, groupId: 'g-docs', projectPath: path.join(tmp, 'seat'), sharedDir: null }), ['1.2.3']);
    assert.deepEqual(server._v6DocsReleaseVersions(BARE), ['9.9.9']);
    assert.deepEqual(server._v6DocsReleaseVersions({}), ['9.9.9']);
  });
});
