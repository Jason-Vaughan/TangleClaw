'use strict';

const { describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const server = require('../server');
const applier = require('../lib/update-applier');
const updateRunner = require('../lib/update-runner');
const store = require('../lib/store');
const decisionRouting = require('../lib/decision-routing');
const { bindProject, operatorHeaders, sendAs, signInOperator } = require('./_shared-docs-callers');
const serverInfo = require('../lib/server-info');
const releaseLeases = require('../lib/release-leases');
const serviceToken = require('../lib/service-token');
const hostInventory = require('../lib/host-inventory');
const tmux = require('../lib/tmux');

// The route asks the control gate before applying (#1861), and a gate that
// cannot read control state fails closed. A running server always has its
// store; so does this harness, a scratch one with no lane held.
let storeDir;
const previousHome = { HOME: process.env.HOME, TANGLECLAW_HOME: process.env.TANGLECLAW_HOME };
before(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-update-apply-'));
  process.env.HOME = storeDir;
  process.env.TANGLECLAW_HOME = storeDir;
  store._setBasePath(storeDir);
  store.init();
});
after(() => {
  store.close();
  for (const [name, value] of Object.entries(previousHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(storeDir, { recursive: true, force: true });
});

/**
 * Invoke the matched route handler with a mock res that captures the status +
 * parsed JSON body, driving the real applier through its `_internal` seam.
 * @returns {Promise<{ status: number, body: object }>}
 */
async function callRoute(body = null) {
  const matched = server.matchRoute('POST', '/api/update/apply');
  assert.ok(matched, 'POST /api/update/apply should be registered');
  const cap = {};
  const res = {
    writeHead: (status) => { cap.status = status; },
    end: (out) => { cap.body = out ? JSON.parse(out) : null; }
  };
  await matched.handler({}, res, matched.params, body);
  return cap;
}

describe('POST /api/update/apply (UB #228/#229)', () => {
  let origGit, origCheck, origRun;

  beforeEach(() => {
    origGit = applier._internal.git;
    origCheck = applier._internal.checkForUpdate;
    // The update runs in a process of its own, which these stubs do not reach
    // (`test/update-runner.test.js` has that half). Here it runs in this one.
    origRun = updateRunner._internal.run;
    updateRunner._internal.run = async (opts, over) => { over(); return applier.applyUpdate(opts); };
  });
  afterEach(() => {
    applier._internal.git = origGit;
    applier._internal.checkForUpdate = origCheck;
    updateRunner._internal.run = origRun;
  });

  it('returns 200 with the shas on a successful apply', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    let revParseCount = 0;
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') { revParseCount++; return revParseCount === 1 ? 'old\n' : 'new\n'; }
      if (key === 'status --porcelain') return '';
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (key === 'fetch --tags origin') return '';
      if (key === 'ls-remote --tags origin') return 'sha\trefs/tags/v9.9.9\n';
      if (key === 'checkout --no-overwrite-ignore v9.9.9') return '';
      if (key === 'diff --name-status -z --no-renames HEAD v9.9.9') return ''; // #1730: preflight
      if (key === 'diff --name-only old new') return ''; // #711: provisioning diff
      throw new Error(`unexpected git: ${key}`);
    };
    const { status, body } = await callRoute();
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.toRef, 'v9.9.9');
    assert.equal(body.fromSha, 'old');
    assert.equal(body.toSha, 'new');
  });

  it('closes the open request to deploy the version it installed, and only when the update succeeded (#4034)', async () => {
    const [from, to] = ['a'.repeat(40), 'b'.repeat(40)];
    const dir = path.join(storeDir, 'asking-lane');
    fs.mkdirSync(dir);
    const project = store.projects.create({ name: 'asking-lane', path: dir, engine: 'claude' });
    const binding = bindProject(project);
    const { request } = decisionRouting.createDecisionRequest({
      idemKey: 'deploy-9.9.9', projectId: project.id, sessionId: binding.sessionId,
      launchId: binding.launchId, headSha: to, prompt: 'Deploy v9.9.9?', choices: ['yes', 'no'],
      requiredAuthority: 'human', gate: 'deploy', ttlMs: 60 * 60 * 1000
    });
    /** Let the pass the route left running finish. @returns {Promise<object>} The request after it. */
    const settled = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return decisionRouting.getDecisionRequest(request.decisionId);
    };

    let head = from;
    let fetchFails = true;
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return `${head}\n`;
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (key === 'fetch --tags origin' && fetchFails) throw new Error('network down');
      if (key === 'ls-remote --tags origin') return 'sha\trefs/tags/v9.9.9\n';
      if (key === 'checkout --no-overwrite-ignore v9.9.9') head = to;
      return '';
    };
    assert.equal((await callRoute()).status, 500);
    assert.equal((await settled()).state, 'waiting_decision');

    fetchFails = false;
    assert.equal((await callRoute()).status, 200);
    const closed = await settled();
    assert.deepEqual([closed.state, closed.answer], ['superseded', null]);
    assert.match(closed.auditRationale, /^TangleClaw v9\.9\.9 \(bbbbbbbbb\) was installed\./);
  });

  it('the route discard gate is a strict boolean — a truthy string changes nothing (#711)', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    const calls = [];
    applier._internal.git = (args) => {
      const key = args.join(' ');
      calls.push(key);
      if (key === 'rev-parse HEAD') return 'old\n';
      if (key === 'status --porcelain') return ' M .claude/settings.json\n';
      // A committed settings file carrying a hook TangleClaw retires; the
      // working copy below is that file after the retirement write.
      if (key === 'show HEAD:.claude/settings.json') {
        return JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'bash data/hooks/sessionstart-prime-claude.sh' }] }] } });
      }
      throw new Error(`unexpected git: ${key}`);
    };
    const origRead = applier._internal.readFile;
    applier._internal.readFile = () => JSON.stringify({});
    let status, body;
    try {
      ({ status, body } = await callRoute({ discardDirty: 'yes' }));
    } finally {
      applier._internal.readFile = origRead;
    }
    assert.equal(status, 409, 'a truthy string must refuse like no flag at all');
    assert.equal(body.code, 'dirty-tree');
    assert.deepEqual(body.dirty, { discardable: ['.claude/settings.json'], realWork: [], carried: [] },
      'the refusal payload must reach the wire');
    assert.equal(calls.some((c) => c.startsWith('checkout --')), false, 'and nothing is discarded');
  });

  it('returns 409 with a stable code on a refused guard (dirty tree)', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return 'old\n';
      if (key === 'status --porcelain') return ' M lib/x.js\n';
      throw new Error(`unexpected git: ${key}`);
    };
    const { status, body } = await callRoute();
    assert.equal(status, 409);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'dirty-tree');
  });

  it('returns 500 on an unexpected git failure mid-flow', async () => {
    applier._internal.checkForUpdate = () => ({ updateAvailable: true, latestVersion: '9.9.9' });
    applier._internal.git = (args) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return 'old\n';
      if (key === 'status --porcelain') return '';
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
      if (key === 'fetch --tags origin') throw new Error('network down');
      throw new Error(`unexpected git: ${key}`);
    };
    const { status, body } = await callRoute();
    assert.equal(status, 500);
    assert.equal(body.code, 'git-error');
    assert.equal(body.fromSha, 'old');
  });

  describe('the #1730 codes reach the wire with their status and body', () => {
    let origApply;
    beforeEach(() => { origApply = applier.applyUpdate; });
    afterEach(() => { applier.applyUpdate = origApply; });

    it('reconcile-required is a 409, with every reconcile entry intact', async () => {
      const result = {
        ok: false, code: 'reconcile-required', error: 'the update needs these files reconciled first — nothing was changed',
        fromSha: 'old', toRef: null, toSha: null,
        reconcile: [{ path: 'data/global-rules.md', reason: 'merge-conflict', action: 'Open Global Rules…' }]
      };
      applier.applyUpdate = () => result;
      const { status, body } = await callRoute();
      assert.equal(status, 409, 'a refusal that changed nothing is a 409');
      assert.deepEqual(body, result);
    });

    it('recovery-failed is a 500, never a 409, with recovery intact', async () => {
      // THE MUTATION THIS CATCHES: dropping recovery-failed from the 500 set.
      // A 409 tells every consumer that nothing moved, which is exactly what
      // this code exists to say it cannot promise.
      const result = {
        ok: false, code: 'recovery-failed', error: 'the update failed at "write-merged" — manual recovery is required',
        fromSha: 'old', toRef: null, toSha: null,
        recovery: {
          fromSha: 'old', fromRef: 'main', backup: ['/b/global-rules.old-v9.md'], failedStep: 'write-merged',
          observed: { headSha: 'old', ref: 'main', fileMatchesOriginal: false, flagsMatchOriginal: null }
        }
      };
      applier.applyUpdate = () => result;
      const { status, body } = await callRoute();
      assert.equal(status, 500);
      assert.deepEqual(body, result);
    });
  });
});

describe('GET /api/update/verification (#4463)', () => {
  const route = '/api/update/verification';
  const boot = {
    runningVersion: '9.8.7', startupSha: 'a'.repeat(40), shaBaselineSource: 'startup',
    startedAt: '2026-01-02T03:04:05.678Z', diskVersion: 'private-disk-version'
  };
  const tables = [
    'projects', 'sessions', 'kaizen_items', 'release_leases',
    'session_rules', 'shared_documents', 'decision_requests'
  ];
  let listener, signedIn, projectHeaders, db;
  const probes = [];
  const read = (headers, suffix = '') => sendAs(listener, 'GET', route + suffix, undefined, headers);

  before(async () => {
    probes.push(mock.method(hostInventory._internal, 'execSync', () => '{}'));
    probes.push(mock.method(tmux, 'readSessionEnv', () => ({ value: null, answered: true, cause: null })));
    db = store.getDb();
    // These two tables are normally created lazily. Only the fixture may create them.
    decisionRouting.ensureDecisionSchema(db);
    releaseLeases.ensureReleaseLeaseSchema(db);
    const dir = path.join(storeDir, 'private-project');
    fs.mkdirSync(dir);
    projectHeaders = bindProject(store.projects.create({ name: 'private-project', path: dir, engine: 'claude' })).headers;
    listener = server.createServer();
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
    store.config.save({
      ...store.config.load(), authEnabled: true, basicAuthUser: null, basicAuthHash: null,
      serviceTokenEnabled: true, serviceToken: serviceToken.generateToken()
    });
    signedIn = await signInOperator(listener);
  });

  after(async () => {
    for (const probe of probes) probe.mock.restore();
    if (listener) await new Promise((resolve) => listener.close(resolve));
  });

  it('refuses anonymous, ambient, service and live project callers before measuring the release', async (t) => {
    const info = t.mock.method(serverInfo, 'getServerInfo', () => boot);
    for (const headers of [
      {}, operatorHeaders(listener), { Authorization: 'Bearer ' + store.config.load().serviceToken }, projectHeaders,
      { ...signedIn, ...projectHeaders }
    ]) {
      const { status, data } = await read(headers);
      assert.ok([401, 403].includes(status), String(status));
      assert.doesNotMatch(JSON.stringify(data), /quickCheck|schemaVersion|counts|private-project/);
    }
    for (const header of [
      'x-tangleclaw-launch-id', 'x-tangleclaw-project-id', 'x-tangleclaw-role',
      'x-tangleclaw-authority-generation', 'x-tangleclaw-engine-thread', 'x-tangleclaw-workspace-id'
    ]) {
      for (const value of ['', '1']) {
        const { status, data } = await read({ ...signedIn, [header]: value });
        assert.equal(status, 403, header);
        assert.equal(data.code, 'MIXED_CALLER', header);
        assert.doesNotMatch(JSON.stringify(data), /quickCheck|schemaVersion|counts|private-project/);
      }
    }
    assert.equal(info.mock.callCount(), 0);
  });

  it('does not grant access to an unsigned browser when the login gate stands down', async () => {
    const config = store.config.load();
    try {
      store.config.save({ ...config, authEnabled: false });
      const { status, data } = await read(operatorHeaders(listener));
      assert.equal(status, 403);
      assert.equal(data.code, 'LOGIN_GATE_REQUIRED');
    } finally {
      store.config.save(config);
    }
  });

  it('returns only the fixed aggregates and exact boot facts, with a fresh check time and no cache', async (t) => {
    t.mock.method(serverInfo, 'getServerInfo', () => boot);
    const counts = Object.fromEntries(tables.map((name) => [name, db.prepare('SELECT count(*) AS n FROM ' + name).get().n]));
    assert.ok(counts.projects > 0 && counts.sessions > 0);
    const beforeRead = Date.now();
    const { status, headers, data } = await read(signedIn);
    assert.equal(status, 200, JSON.stringify(data));
    assert.match(headers['cache-control'], /no-store/);
    assert.equal(new Date(data.checkedAt).toISOString(), data.checkedAt);
    assert.ok(Date.parse(data.checkedAt) >= beforeRead && Date.parse(data.checkedAt) <= Date.now());
    assert.deepEqual(data, {
      runningVersion: boot.runningVersion, startupSha: boot.startupSha, startedAt: boot.startedAt,
      checkedAt: data.checkedAt, quickCheck: 'ok', schemaVersion: store.CURRENT_SCHEMA_VERSION, counts
    });
  });

  it('refuses selector inputs and never substitutes a late disk baseline for a missing startup fact', async (t) => {
    const info = t.mock.method(serverInfo, 'getServerInfo', () => boot);
    assert.equal((await read(signedIn, '?table=users&path=other&sql=SELECT')).status, 400);
    for (const missing of [
      { startupSha: null }, { startupSha: 'abc1234' }, { shaBaselineSource: 'late' },
      { runningVersion: null }, { startedAt: null }, { startedAt: '2099-01-02T03:04:05.678Z' }
    ]) {
      info.mock.mockImplementation(() => ({ ...boot, ...missing }));
      const { status, data } = await read(signedIn);
      assert.equal(status, 503);
      assert.equal(data.counts, undefined);
    }
  });

  for (const [problem, setup] of [
    ['schema mismatch', 'INSERT INTO schema_version (version) SELECT MAX(version) + 1 FROM schema_version'],
    ['missing table', 'DROP TABLE release_leases'],
    ['failed integrity check', `CREATE TABLE private_diagnostic (value INTEGER CHECK (value > 0));
      PRAGMA ignore_check_constraints = ON;
      INSERT INTO private_diagnostic VALUES (-1);
      PRAGMA ignore_check_constraints = OFF;`]
  ]) {
    it('fails closed without repairs or diagnostic text on ' + problem, async (t) => {
      t.mock.method(serverInfo, 'getServerInfo', () => boot);
      db.exec('SAVEPOINT report_fixture');
      try {
        db.exec(setup);
        const { status, data } = await read(signedIn);
        assert.equal(status, 503);
        assert.deepEqual(Object.keys(data).sort(), ['code', 'error']);
        assert.doesNotMatch(JSON.stringify(data), /private|release_leases|constraint|no such table|sqlite_error/i);
        if (problem === 'missing table') {
          assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'release_leases'").get(), undefined);
        }
      } finally {
        db.exec('PRAGMA ignore_check_constraints = OFF; ROLLBACK TO report_fixture; RELEASE report_fixture');
      }
    });
  }
});
