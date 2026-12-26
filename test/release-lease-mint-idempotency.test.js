'use strict';

/*
 * #4048 (QA F4, Architect ruling A6822-G4 N4) — twin live Release Leases.
 * Function level, against the real module on a scratch store: the panel's
 * `requestId` is an idempotency key (a replay returns the same lease and
 * writes no row), a mint identical in (approver, allowed versions, max uses)
 * to a live unrevoked lease is refused as RELEASE_LEASE_DUPLICATE naming it,
 * a revoked or exhausted twin frees the way, and the column arrives as an
 * additive migration that an older table takes without a store schema bump.
 * #4093 adds: a replay has the shape of a fresh answer, the refusal points at
 * the panel's own button, and a failed release decision cannot undo the schema.
 * Medium tier: a real SQLite store in a temp directory, no spawn, no network.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const releaseLeases = require('../lib/release-leases');
const decisionRouting = require('../lib/decision-routing');

const MINUTE = 60 * 1000;
const realNow = releaseLeases._internal.now;
const realAppRoot = releaseLeases._internal.appRoot;

let tmpDir = null;
let APPROVER = null;
let OTHER = null;

/** Point the module at a root whose version.json says `version`. */
function appRootWith(version) {
  const root = fs.mkdtempSync(path.join(tmpDir, 'approot-'));
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version }));
  releaseLeases._internal.appRoot = typeof realAppRoot === 'function' ? () => root : root;
  return root;
}

function enablePolicy() {
  const set = releaseLeases.setPolicy({ enabled: true, ratifiedRuleDigest: 'c0ffee00'.repeat(8), ratificationReceipt: 'fixture' });
  assert.equal(set.ok, true, JSON.stringify(set));
}

/** A mint input; `over` wins. */
function input(over = {}) {
  return { approverProjectId: APPROVER, allowedVersions: ['v6.8.21', 'v6.8.22'], maxUses: 2, ttlMs: 60 * MINUTE, ...over };
}

const count = (sql, ...args) => store.getDb().prepare(sql).get(...args).n;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lease-idem-'));
  store._setBasePath(tmpDir);
  store.init();
  const dirA = path.join(tmpDir, 'approver');
  const dirB = path.join(tmpDir, 'other');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  APPROVER = store.projects.create({ name: 'lease-approver', path: dirA, engine: 'claude' }).id;
  OTHER = store.projects.create({ name: 'lease-other', path: dirB, engine: 'claude' }).id;
  releaseLeases._internal.now = () => '2026-12-24T12:00:00.000Z';
  appRootWith('6.8.20');
  enablePolicy();
});

afterEach(() => {
  releaseLeases._internal.now = realNow;
  releaseLeases._internal.appRoot = realAppRoot;
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('release lease mint idempotency (#4048)', () => {
  it('a replay of the same requestId returns the existing lease and writes no second row', () => {
    const first = releaseLeases.mintLease(input({ requestId: 'click-1' }));
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.replay, undefined);
    assert.equal(first.lease.requestId, 'click-1');
    const again = releaseLeases.mintLease(input({ requestId: 'click-1' }));
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.replay, true);
    assert.equal(again.lease.leaseId, first.lease.leaseId);
    assert.equal(count('SELECT COUNT(*) AS n FROM release_leases'), 1);
    // A replay wins even when the body drifted: the key is the identity of the click.
    const drifted = releaseLeases.mintLease(input({ requestId: 'click-1', maxUses: 5, allowedVersions: ['v6.8.23'] }));
    assert.equal(drifted.replay, true);
    assert.equal(drifted.lease.leaseId, first.lease.leaseId);
    assert.equal(count('SELECT COUNT(*) AS n FROM release_leases'), 1);
  });

  it('a mint identical to a live lease (same approver, same version set in any order, same max uses) is refused naming that lease', () => {
    const first = releaseLeases.mintLease(input({ requestId: 'click-1' }));
    assert.equal(first.ok, true);
    const twin = releaseLeases.mintLease(input({ requestId: 'click-2', allowedVersions: ['v6.8.22', 'v6.8.21', 'v6.8.22'] }));
    assert.equal(twin.ok, false);
    assert.equal(twin.code, 'RELEASE_LEASE_DUPLICATE');
    assert.equal(twin.leaseId, first.lease.leaseId, 'the refusal names the live twin');
    assert.match(twin.message, new RegExp(first.lease.leaseId));
    assert.match(twin.recovery, /revoke it first/);
    // #4093: the panel prints both, one after the other, so they must not say the same thing twice.
    assert.match(twin.message, /same approver, allowed versions and max uses/);
    assert.doesNotMatch(twin.message, /revoke/i);
    assert.doesNotMatch(twin.recovery, /identical|already live|same approver/);
    // The button's own label is pinned where the panel is rendered, in release-leases-panel.test.js.
    assert.match(twin.recovery, /"Revoke lease" button in the Release Leases panel/);
    assert.equal(count('SELECT COUNT(*) AS n FROM release_leases'), 1);
    // Without any requestId at all (an older or foreign client) the twin guard still holds.
    const bare = releaseLeases.mintLease(input());
    assert.equal(bare.code, 'RELEASE_LEASE_DUPLICATE');
  });

  it('a lease that differs in approver, allowed versions or max uses is not a twin', () => {
    assert.equal(releaseLeases.mintLease(input({ requestId: 'a' })).ok, true);
    assert.equal(releaseLeases.mintLease(input({ requestId: 'b', approverProjectId: OTHER })).ok, true, 'another approver');
    assert.equal(releaseLeases.mintLease(input({ requestId: 'c', allowedVersions: ['v6.8.21'] })).ok, true, 'a different version set');
    assert.equal(releaseLeases.mintLease(input({ requestId: 'd', maxUses: 3 })).ok, true, 'different max uses');
    assert.equal(count('SELECT COUNT(*) AS n FROM release_leases'), 4);
  });

  it('a revoked twin, an expired twin and an exhausted twin are not live: the same mint goes through again', () => {
    const first = releaseLeases.mintLease(input({ requestId: 'r1' }));
    assert.equal(releaseLeases.revokeLease(first.lease.leaseId, { reason: 'twin test' }).ok, true);
    const afterRevoke = releaseLeases.mintLease(input({ requestId: 'r2' }));
    assert.equal(afterRevoke.ok, true, JSON.stringify(afterRevoke));
    // Expired: move the clock past the TTL.
    releaseLeases._internal.now = () => '2026-12-24T14:00:00.000Z';
    const afterExpiry = releaseLeases.mintLease(input({ requestId: 'r3' }));
    assert.equal(afterExpiry.ok, true, JSON.stringify(afterExpiry));
    // Exhausted: no uses left.
    store.getDb().prepare('UPDATE release_leases SET uses = max_uses WHERE lease_id = ?').run(afterExpiry.lease.leaseId);
    const afterExhaustion = releaseLeases.mintLease(input({ requestId: 'r4' }));
    assert.equal(afterExhaustion.ok, true, JSON.stringify(afterExhaustion));
    // And the live one now refuses its twin.
    assert.equal(releaseLeases.mintLease(input({ requestId: 'r5' })).code, 'RELEASE_LEASE_DUPLICATE');
  });

  it('requestId is optional, but when given it is a string of 1 to 128 characters', () => {
    for (const bad of ['', 'x'.repeat(129), 42, {}, true]) {
      const res = releaseLeases.mintLease(input({ requestId: bad }));
      assert.equal(res.ok, false, String(bad).slice(0, 20));
      assert.equal(res.code, 'RELEASE_LEASE_INVALID');
      assert.match(res.message, /requestId/);
    }
    assert.equal(releaseLeases.mintLease(input({ requestId: 'x'.repeat(128) })).ok, true);
    assert.equal(count('SELECT COUNT(*) AS n FROM release_leases'), 1);
    const noKey = releaseLeases.mintLease(input({ approverProjectId: OTHER }));
    assert.equal(noKey.ok, true);
    assert.equal(noKey.lease.requestId, null);
  });

  it('the key column is an additive migration: an older table gains it, old rows keep NULL side by side, and the unique index holds', () => {
    // A table shaped as v6.8.22 created it: no request_id column.
    const file = path.join(tmpDir, 'older.db');
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE release_leases (
        lease_id TEXT PRIMARY KEY, approver_project_id INTEGER NOT NULL, scope TEXT NOT NULL,
        base_version TEXT NOT NULL, allowed_versions_json TEXT NOT NULL, max_uses INTEGER NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, revoked_at TEXT, revoked_by TEXT,
        revoke_reason TEXT, note TEXT, granted_by TEXT NOT NULL, granted_by_actor TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      db.prepare("INSERT INTO release_leases (lease_id, approver_project_id, scope, base_version, allowed_versions_json, max_uses, expires_at, granted_by, created_at, updated_at) VALUES ('old_1', 1, 'release-cut:patch', '6.8.20', '[\"v6.8.21\"]', 1, '2099-01-01T00:00:00Z', 'operator', 't', 't')").run();
      assert.ok(!db.prepare('PRAGMA table_info(release_leases)').all().some((c) => c.name === 'request_id'), 'precondition: no column yet');
      releaseLeases.ensureReleaseLeaseSchema(db);
      releaseLeases.ensureReleaseLeaseSchema(db);
      const cols = db.prepare('PRAGMA table_info(release_leases)').all().map((c) => c.name);
      assert.ok(cols.includes('request_id'), 'the column was added');
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_release_leases_request_id'").get(), 'the partial unique index exists');
      assert.equal(db.prepare("SELECT request_id FROM release_leases WHERE lease_id = 'old_1'").get().request_id, null, 'the old row is untouched');
      // Two keyless rows coexist (the index is partial); two rows with one key do not.
      db.prepare("INSERT INTO release_leases (lease_id, approver_project_id, scope, base_version, allowed_versions_json, max_uses, expires_at, granted_by, created_at, updated_at, request_id) VALUES ('old_2', 1, 'release-cut:patch', '6.8.20', '[\"v6.8.21\"]', 1, '2099-01-01T00:00:00Z', 'operator', 't', 't', NULL)").run();
      db.prepare("INSERT INTO release_leases (lease_id, approver_project_id, scope, base_version, allowed_versions_json, max_uses, expires_at, granted_by, created_at, updated_at, request_id) VALUES ('new_1', 1, 'release-cut:patch', '6.8.20', '[\"v6.8.21\"]', 1, '2099-01-01T00:00:00Z', 'operator', 't', 't', 'k1')").run();
      assert.throws(() => db.prepare("INSERT INTO release_leases (lease_id, approver_project_id, scope, base_version, allowed_versions_json, max_uses, expires_at, granted_by, created_at, updated_at, request_id) VALUES ('new_2', 1, 'release-cut:patch', '6.8.20', '[\"v6.8.21\"]', 1, '2099-01-01T00:00:00Z', 'operator', 't', 't', 'k1')").run(), /UNIQUE/i);
    } finally { db.close(); }
  });

  it('a replayed mint and a repeated revoke answer with the whole lease, exercises included (#4093)', () => {
    const first = releaseLeases.mintLease(input({ requestId: 'click-1' }));
    const { leaseId } = first.lease;
    store.getDb().prepare(
      `INSERT INTO release_lease_exercises
         (exercise_id, lease_id, decision_id, caller_project_id, requester_project_id, pr_number, head_sha, tree_sha, version,
          receipt_prr_a, receipt_prr_b, receipt_architect, recorded_at)
       VALUES ('rlx_1', ?, 'dec_1', ?, ?, 7, ?, ?, 'v6.8.21', 'a', 'b', 'c', '2026-12-24T12:00:00.000Z')`
    ).run(leaseId, APPROVER, OTHER, 'a'.repeat(40), 'b'.repeat(40));

    const replay = releaseLeases.mintLease(input({ requestId: 'click-1' }));
    assert.equal(replay.replay, true);
    assert.deepEqual(replay.lease, releaseLeases.getLease(leaseId));
    assert.deepEqual(replay.lease.exercises.map((e) => e.exerciseId), ['rlx_1']);
    assert.deepEqual(Object.keys(replay.lease), Object.keys(first.lease), 'the same fields as a fresh mint');

    releaseLeases.revokeLease(leaseId);
    const again = releaseLeases.revokeLease(leaseId);
    assert.equal(again.replay, true);
    assert.deepEqual(again.lease, releaseLeases.getLease(leaseId));
  });

  it('a mint that loses the race for its requestId answers with the winner\'s whole lease (#4093)', () => {
    // The winner's row appears between this mint's lookup and its insert: the lease id is drawn in between.
    const realLeaseId = releaseLeases._internal.leaseId;
    let winner;
    releaseLeases._internal.leaseId = () => {
      releaseLeases._internal.leaseId = realLeaseId;
      winner = releaseLeases.mintLease(input({ requestId: 'click-1' }));
      return realLeaseId();
    };
    try {
      const loser = releaseLeases.mintLease(input({ requestId: 'click-1' }));
      assert.equal(loser.replay, true, JSON.stringify(loser));
      assert.deepEqual(loser.lease, winner.lease);
    } finally { releaseLeases._internal.leaseId = realLeaseId; }
    assert.equal(count('SELECT COUNT(*) AS n FROM release_leases'), 1);
  });

  it('a release decision that fails after a restart does not undo the lease schema for later mints (#4093)', () => {
    // An install from before the key column, right after a restart: a new handle, and no lease table read yet.
    store.getDb().exec('DROP INDEX idx_release_leases_request_id; ALTER TABLE release_leases DROP COLUMN request_id');
    store.close();
    store.init();
    const db = store.getDb();
    decisionRouting.ensureDecisionSchema(db);
    db.exec("CREATE TRIGGER fail_once BEFORE INSERT ON decision_request_events BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
    const session = store.sessions.start({
      projectId: OTHER,
      engineId: 'claude',
      launchSequence: {
        launchId: 'launch-4093', pageBudget: 0, applicability: 'not-applicable', notApplicableReason: 'test fixture', preflight: {}, sourceManifest: {}
      }
    });
    const ask = () => decisionRouting.createDecisionRequest({
      idemKey: 'cut-1', projectId: OTHER, sessionId: session.id, launchId: 'launch-4093', prompt: 'Cut the release?', choices: ['approve', 'hold'],
      requiredAuthority: 'human', gate: 'release-cut', ttlMs: MINUTE,
      releaseAction: { version: 'v6.8.21', prNumber: 7, headSha: 'a'.repeat(40), treeSha: 'b'.repeat(40) }
    });
    const columns = () => db.prepare('PRAGMA table_info(release_leases)').all().map((c) => c.name);
    assert.equal(columns().includes('request_id'), false, 'precondition: the schema has not been applied to this handle');

    assert.throws(ask, /disk trouble/);
    assert.equal(count('SELECT COUNT(*) AS n FROM decision_requests'), 0, 'the decision itself was rolled back');
    db.exec('DROP TRIGGER fail_once');

    assert.equal(columns().includes('request_id'), true, 'the column outlives the rollback');
    assert.equal(releaseLeases.mintLease(input({ requestId: 'click-1' })).ok, true);
    assert.equal(ask().ok, true, 'and the decision goes through on the next try');
  });

  it('the store\'s own schema version is not involved: the lease tables are module-owned', () => {
    const schema = require('../lib/store/_schema');
    assert.equal(typeof schema.CURRENT_SCHEMA_VERSION, 'number');
    assert.equal(fs.readFileSync(path.join(__dirname, '..', 'lib', 'store', '_schema.js'), 'utf8').includes('release_leases'), false, 'no release_leases DDL in the versioned schema');
  });
});
