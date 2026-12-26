'use strict';

/**
 * #4310, end to end: a fleet whose clicked seat last pulled an old release,
 * whose lane queue is prose with no car table and whose reports live in its
 * shared `sprint-reports/` folder, read through the real server. Before #4310
 * the Reports tab stopped at the seat's own release and said "Version unknown"
 * with zeros.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ENV_KEYS = ['TANGLECLAW_ROADMAP2_DATA_PATH', 'TANGLECLAW_LANE_QUEUE_PATH', 'TANGLECLAW_DOCS_RELEASES_DIR',
  'TANGLECLAW_ROADMAP_SYNC_STATUS_PATH', 'TANGLECLAW_SPRINT_REPORTS_HUB_PATH'];
const HUB = `<a class="btn btn-primary" href="./v2.0.10/">Open v2.0.10 Report →</a>
<a class="report-card" href="./v2.0.10/" data-release="v2.0.10"><h3>Sprint <code>v2.0.10</code>: Ten</h3></a>
<a href="./v1.0.0-v2.0.0-retrospective/">One to Two</a>`;
const METRICS = JSON.stringify({ version: 'v2.0.10', completion: { state_c_verified_closed_issues: 7 },
  diff: { feature_prs: [11, 12], net_repo_insertions: 90, net_repo_deletions: 40 } });

let tmp;
let store;
let srv;
let server;
let operatorHeaders;
let prevEnv;
let seat;
let loner;
let fleet;
let bareGroup;
let fleetDir;

/**
 * Write one file, with its folders.
 * @param {string} file
 * @param {string} text
 */
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/**
 * GET a route of the test server as the operator.
 * @param {string} url
 * @returns {Promise<{status: number, data: object}>}
 */
function get(url) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port: server.address().port, path: url, headers: operatorHeaders(server) }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    }).on('error', reject);
  });
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-4310-'));
  prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  // This install's own sources: a sprint no answer below may show.
  const own = path.join(tmp, 'install');
  write(path.join(own, 'LANE_QUEUE.md'), '# Active Sprint: `v99.0.0`\n');
  write(path.join(own, 'reports', 'index.html'), '<a href="./v99.0.0/">Install only</a>');
  process.env.TANGLECLAW_LANE_QUEUE_PATH = path.join(own, 'LANE_QUEUE.md');
  process.env.TANGLECLAW_SPRINT_REPORTS_HUB_PATH = path.join(own, 'reports', 'index.html');
  process.env.TANGLECLAW_ROADMAP2_DATA_PATH = path.join(own, 'none.json');
  process.env.TANGLECLAW_ROADMAP_SYNC_STATUS_PATH = path.join(own, 'none-status.json');
  process.env.TANGLECLAW_DOCS_RELEASES_DIR = path.join(own, 'none');

  store = require('../lib/store');
  store._setBasePath(path.join(tmp, 'home'));
  store.init();
  ({ operatorHeaders } = require('./_shared-docs-callers'));
  srv = require('../server');
  server = srv.createServer();
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });

  fleetDir = path.join(tmp, 'fleet-shared');
  seat = store.projects.create({ name: 'fleet-4310-seat', path: path.join(tmp, 'seat') });
  loner = store.projects.create({ name: 'fleet-4310-loner', path: path.join(tmp, 'loner') });
  fleet = store.projectGroups.create({ name: 'fleet-4310', sharedDir: fleetDir });
  bareGroup = store.projectGroups.create({ name: 'fleet-4310-bare' });
  store.projectGroups.addMember(fleet.id, seat.id);
});

after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
});

beforeEach(() => {
  for (const dir of [fleetDir, seat.path, loner.path]) fs.rmSync(dir, { recursive: true, force: true });
  write(path.join(seat.path, 'docs', 'releases', 'v2.0.0.md'), '# v2.0.0 — Two\n');
  write(path.join(seat.path, 'version.json'), '{"version":"2.0.0"}');
  write(path.join(fleetDir, 'LANE_QUEUE.md'), '# Current Sprint: `v2.0.11`, a patch.\n\n- **All 2 changes are on `main`.**\n');
  write(path.join(fleetDir, 'roadmap-board', 'roadmap2-data.json'), JSON.stringify({ repo: 'Acme/App', releases: [
    { version: '2.0.10', status: 'shipped', trains: [{ cars: [1] }, { cars: [2] }, { cars: [3] }] },
    { version: '2.0.11', trains: [{ cars: [4] }] }, { version: '2.1.0', trains: [] }
  ] }));
  write(path.join(fleetDir, 'sprint-reports', 'index.html'), HUB);
  write(path.join(fleetDir, 'sprint-reports', 'v2.0.10', 'index.html'), `<script type="application/json" id="tc-canonical-metrics">${METRICS}</script>`);
  write(path.join(fleetDir, 'sprint-reports', 'v2.0.9', 'index.html'), '<title>Nine</title>');
  write(path.join(fleetDir, 'sprint-reports', 'v2.0.8', 'notes.txt'), 'no page here');
});

const current = async (query) => {
  const { status, data } = await get(`/api/sprint-reports/current?${query}`);
  assert.equal(status, 200, JSON.stringify(data));
  return data.report;
};

describe('the Fleet Reports tab of a seat that has not pulled main (#4310)', () => {
  it('lists every report of the fleet\'s folder beside the seat\'s own release notes, newest first', async () => {
    const { reports } = await current(`projectId=${seat.id}`);
    const base = 'https://acme.github.io/App/reports/';
    assert.deepEqual(reports, [
      { id: 'v2.0.10', version: 'v2.0.10', title: 'Sprint v2.0.10: Ten', url: `${base}v2.0.10/`, kind: 'report' },
      { id: 'v2.0.9', version: 'v2.0.9', title: 'v2.0.9', url: `${base}v2.0.9/`, kind: 'report' },
      { id: 'v2.0.0', version: 'v2.0.0', title: 'v2.0.0 — Two', url: 'docs/releases/v2.0.0.md', kind: 'report' },
      { id: 'v1.0.0-v2.0.0-retrospective', version: null, title: 'One to Two', url: `${base}v1.0.0-v2.0.0-retrospective/`, kind: 'retrospective' }
    ]);
  });

  it('links no report of a fleet whose roadmap names no repository', async () => {
    write(path.join(fleetDir, 'roadmap-board', 'roadmap2-data.json'), '{"releases":[]}');
    const { reports } = await current(`projectId=${seat.id}`);
    assert.equal(reports.find((r) => r.id === 'v2.0.10').url, null);
  });

  it('names the running sprint from a lane queue with no car table', async () => {
    const report = await current(`projectId=${seat.id}`);
    assert.equal(report.version, 'v2.0.11');
    assert.equal(report.heroKpis.waves, 1);
    assert.equal(report.heroKpis.issuesClosed, null, 'no report and no feed states it yet');
    assert.equal(report.links.versionReport, 'https://acme.github.io/App/reports/v2.0.11/');
  });

  it('names the newest shipped sprint, with its report\'s numbers, when the queue names none', async () => {
    for (const queue of ['# Completed Sprint — `v2.0.10`\n', null]) {
      if (queue === null) fs.rmSync(path.join(fleetDir, 'LANE_QUEUE.md'));
      else write(path.join(fleetDir, 'LANE_QUEUE.md'), queue);
      const report = await current(`projectId=${seat.id}`);
      assert.equal(report.version, 'v2.0.10', 'not the seat\'s older 2.0.0, nor the planned 2.1.0');
      assert.deepEqual(report.heroKpis, {
        issuesClosed: 7, builderPRs: 2, waves: 3, fileCollisions: null, reviewRounds: null, cycleTimeHours: null, netLOC: 50, releaseCommit: null
      });
    }
  });

  it('falls back to the seat\'s own releases when the fleet has no folder of its own', async () => {
    fs.rmSync(fleetDir, { recursive: true });
    const report = await current(`projectId=${seat.id}`);
    assert.equal(report.version, 'v2.0.0');
    assert.deepEqual(report.reports.map((r) => r.id), ['v2.0.0']);
  });

  it('a project in no fleet shows its own releases or none, never this install\'s', async () => {
    const empty = await current(`projectId=${loner.id}`);
    assert.equal(empty.version, null);
    assert.deepEqual(empty.reports, []);
    write(path.join(loner.path, 'version.json'), '{"version":"0.3.0"}');
    assert.equal((await current(`projectId=${loner.id}`)).version, 'v0.3.0');
  });

  it('a request that names only a fleet lists the fleet\'s reports, and never this install\'s release notes', async () => {
    const own = path.join(tmp, 'install', 'releases');
    write(path.join(own, 'v98.0.0.md'), '# Install only\n');
    write(path.join(own, 'v97.0-status.md'), '# Install only\n');
    const prev = process.env.TANGLECLAW_DOCS_RELEASES_DIR;
    process.env.TANGLECLAW_DOCS_RELEASES_DIR = own;
    try {
      const ids = async (query) => (await current(query)).reports.map((r) => r.id);
      assert.deepEqual(await ids(`groupId=${encodeURIComponent(fleet.id)}`), ['v2.0.10', 'v2.0.9', 'v1.0.0-v2.0.0-retrospective']);
      const bare = await current(`groupId=${encodeURIComponent(bareGroup.id)}`);
      assert.deepEqual([bare.version, bare.reports], [null, []], 'a group with no shared folder has none at all');
      assert.deepEqual(await ids(''), ['v99.0.0', 'v98.0.0', 'v97.0'], 'only a request naming nothing reads them');
    } finally {
      process.env.TANGLECLAW_DOCS_RELEASES_DIR = prev;
    }
  });

  it('a request for no project at all names this install\'s sprint, and never its checkout\'s release', async () => {
    assert.equal((await current('')).version, 'v99.0.0');
    assert.equal(srv._v6CurrentSprintVersion({}), 'v99.0.0');
    const queue = process.env.TANGLECLAW_LANE_QUEUE_PATH;
    const hub = process.env.TANGLECLAW_SPRINT_REPORTS_HUB_PATH;
    process.env.TANGLECLAW_LANE_QUEUE_PATH = path.join(tmp, 'no-queue.md');
    process.env.TANGLECLAW_SPRINT_REPORTS_HUB_PATH = path.join(tmp, 'no-folder', 'index.html');
    try {
      assert.equal(srv._v6CurrentSprintVersion({}), null);
    } finally {
      process.env.TANGLECLAW_LANE_QUEUE_PATH = queue;
      process.env.TANGLECLAW_SPRINT_REPORTS_HUB_PATH = hub;
    }
  });

  it('leaves the Sprint & Cars answer as it was: no version, no car', async () => {
    const { status, data } = await get(`/api/sprint-waves?projectId=${seat.id}`);
    assert.equal(status, 200);
    assert.deepEqual(data.dispatch, {});
    assert.deepEqual(data.snapshot.releases.active, []);
  });
});
