'use strict';

// #3460: Fleet Decider, 2-slot succession plan, fleet-level rules and bulk
// seat configuration. Covers the fleet_governance table (v87), the store
// domain's compare-and-swap writes, lib/fleet-succession.js's validation and
// baton succession, the operator-gated routes in lib/routes/v6-fleets.js
// (driven through the router's own handle(), as that file is not mounted in
// server.js), and lib/fleet-provisioner.js's baton-holder check.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const succession = require('../lib/fleet-succession');
const { createV6FleetsRouter } = require('../lib/routes/v6-fleets');
const provisioner = require('../lib/fleet-provisioner');

let tmpDir = null;

/** A fresh store in its own temp directory. */
function freshStore() {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fleet-decider-'));
  store._setBasePath(tmpDir);
  store.init();
}

/** Close the store and remove its directory. */
function cleanup() {
  store.close();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
}

/**
 * A registered project with a real directory.
 * @param {string} name
 * @returns {number} Its id.
 */
function project(name) {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return store.projects.create({ name, path: dir, engine: 'claude' }).id;
}

/**
 * A fleet roster with `n` member projects.
 * @param {number} n
 * @param {string} [name]
 * @returns {{groupId: string, ids: number[]}}
 */
function fleet(n, name = 'demo-fleet') {
  const group = store.projectGroups.create({ name });
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = project(`${name}-m${i}`);
    store.projectGroups.addMember(group.id, id);
    ids.push(id);
  }
  return { groupId: group.id, ids };
}

/**
 * Activity rows of one event type, oldest first.
 * @param {string} eventType
 * @returns {object[]}
 */
function audit(eventType) {
  return store.activity.query({ eventType, limit: 100 }).reverse();
}

/** The detail of an activity row, parsed when stored as text. */
function detailOf(row) {
  return typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
}

describe('fleet_governance table (schema v87)', () => {
  it('a fresh store is at the current schema version with the table, and its CHECKs refuse a repeated decider and non-array rules', (t) => {
    freshStore();
    t.after(cleanup);
    assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    const { groupId, ids } = fleet(2);
    const insert = (cols, vals) => store.getDb().prepare(
      `INSERT INTO fleet_governance (group_id, updated_by, ${cols.join(', ')}) VALUES (?, 'op', ${cols.map(() => '?').join(', ')})`
    ).run(groupId, ...vals);
    assert.throws(() => insert(['primary_decider_project_id', 'backup_1_project_id'], [ids[0], ids[0]]), /CHECK constraint/);
    assert.throws(() => insert(['backup_1_project_id', 'backup_2_project_id'], [ids[1], ids[1]]), /CHECK constraint/);
    assert.throws(() => insert(['fleet_rules_json'], ['{"a":1}']), /CHECK constraint/);
    assert.throws(() => insert(['failover_policy'], ['sometimes']), /CHECK constraint/);
  });

  /**
   * Re-open the store so the next init runs as an upgrade from v86 (a real
   * v86 stamp) or as a fresh install (no stamp at all), after `prepare` shapes
   * the table.
   * @param {'upgrade'|'fresh'} path
   * @param {string} prepare - SQL run before re-opening.
   */
  function reopenAs(path, prepare) {
    store.getDb().exec(`${prepare}; DELETE FROM schema_version;`);
    if (path === 'upgrade') store.getDb().prepare('INSERT INTO schema_version (version) VALUES (86)').run();
    store.close();
    store.init();
  }

  const TAMPERED = 'DROP TABLE fleet_governance; CREATE TABLE fleet_governance (group_id TEXT PRIMARY KEY, updated_by TEXT)';

  for (const path of ['upgrade', 'fresh']) {
    it(`${path} path: the table is laid down with its constraints and the store is stamped at the current schema version`, (t) => {
      freshStore();
      t.after(cleanup);
      reopenAs(path, 'DROP TABLE fleet_governance');
      assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
      const { groupId, ids } = fleet(1);
      assert.throws(() => store.getDb().prepare(
        "INSERT INTO fleet_governance (group_id, updated_by, primary_decider_project_id, backup_1_project_id) VALUES (?, 'op', ?, ?)"
      ).run(groupId, ids[0], ids[0]), /CHECK constraint/);
      const fks = store.getDb().prepare('PRAGMA foreign_key_list(fleet_governance)').all().map((fk) => `${fk.from}:${fk.on_delete}`).sort();
      assert.deepEqual(fks, ['backup_1_project_id:SET NULL', 'backup_2_project_id:SET NULL', 'baton_holder_project_id:SET NULL',
        'group_id:CASCADE', 'primary_decider_project_id:SET NULL']);
    });

    it(`${path} path: a same-named table of another shape is refused before v87 is stamped`, (t) => {
      freshStore();
      t.after(() => { try { store.close(); } catch { /* init threw before the store finished opening */ } cleanup(); });
      assert.throws(() => reopenAs(path, TAMPERED), /fleet_governance with a different shape/);
    });
  }

  it('deleting a decider project nulls its columns; deleting the fleet removes its governance', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    store.fleetGovernance.write(groupId, {
      primaryDeciderId: ids[0], backupDeciderIds: [ids[1]], failoverPolicy: 'manual', batonHolderId: ids[0], fleetRules: []
    }, { expectedRevision: 0, updatedBy: 'op' });
    store.getDb().prepare('DELETE FROM projects WHERE id = ?').run(ids[0]);
    const after = store.fleetGovernance.get(groupId);
    assert.equal(after.primaryDeciderId, null);
    assert.equal(after.batonHolderId, null);
    assert.deepEqual(after.backupDeciderIds, [ids[1]]);
    store.projectGroups.delete(groupId);
    assert.equal(store.fleetGovernance.get(groupId), null);
  });
});

describe('store.fleetGovernance compare-and-swap', () => {
  it('inserts at revision 1 from expectedRevision 0, bumps on each write, and refuses a stale revision with the stored one', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(1);
    const fields = { primaryDeciderId: ids[0], backupDeciderIds: [], failoverPolicy: 'manual', batonHolderId: ids[0], fleetRules: [] };
    assert.equal(store.fleetGovernance.write(groupId, fields, { expectedRevision: 0, updatedBy: 'op' }).revision, 1);
    assert.equal(store.fleetGovernance.write(groupId, fields, { expectedRevision: 1, updatedBy: 'op' }).revision, 2);
    assert.throws(() => store.fleetGovernance.write(groupId, fields, { expectedRevision: 1, updatedBy: 'op' }),
      (err) => err.code === 'REVISION_CONFLICT' && err.currentRevision === 2);
    assert.throws(() => store.fleetGovernance.write(groupId, fields, { expectedRevision: 0, updatedBy: 'op' }),
      (err) => err.code === 'REVISION_CONFLICT' && err.currentRevision === 2);
  });

  it('setBaton refuses a fleet with no row and a stale revision', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(1);
    assert.throws(() => store.fleetGovernance.setBaton(groupId, ids[0], { expectedRevision: 0, updatedBy: 'op' }),
      (err) => err.code === 'REVISION_CONFLICT' && err.currentRevision === 0);
  });

  it('a failing audit rolls the write back with it', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(1);
    const fields = { primaryDeciderId: ids[0], backupDeciderIds: [], failoverPolicy: 'manual', batonHolderId: ids[0], fleetRules: [] };
    assert.throws(() => store.fleetGovernance.write(groupId, fields, {
      expectedRevision: 0, updatedBy: 'op', audit: () => { throw new Error('audit failed'); }
    }), /audit failed/);
    assert.equal(store.fleetGovernance.get(groupId), null);
  });
});

describe('lib/fleet-succession.js — settings', () => {
  it('writes a primary and two ordered backups, defaults the baton to the primary, and audits the change in the same write', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    const res = succession.updateSettings(groupId, {
      primaryDeciderId: ids[0], backupDeciderIds: [ids[1], ids[2]], failoverPolicy: 'auto-when-offline-or-rotating',
      fleetRules: ['  Keep PRs small.  ', 'Never force-push.']
    }, { expectedRevision: 0, actor: 'operator:jason' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.chain, ids);
    assert.equal(res.settings.batonHolderId, ids[0]);
    assert.deepEqual(res.settings.fleetRules, ['Keep PRs small.', 'Never force-push.']);
    assert.equal(res.settings.updatedBy, 'operator:jason');
    const rows = audit('fleet.governance_updated');
    assert.equal(rows.length, 1);
    assert.deepEqual(detailOf(rows[0]).chain, ids);
    assert.equal(detailOf(rows[0]).revision, 1);
  });

  it('keeps fleet rules apart from session rules', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(1);
    const before = store.getDb().prepare('SELECT COUNT(*) AS n FROM session_rules').get().n;
    succession.updateSettings(groupId, { primaryDeciderId: ids[0], fleetRules: ['Fleet-only rule.'] }, { expectedRevision: 0, actor: 'op' });
    assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM session_rules').get().n, before);
    assert.deepEqual(store.fleetGovernance.get(groupId).fleetRules, ['Fleet-only rule.']);
  });

  it('refuses every invalid shape and writes nothing', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    const outsider = project('outsider');
    const cases = [
      [{ bogus: 1 }, /unknown field "bogus"/],
      [{ primaryDeciderId: 'x' }, /primaryDeciderId must be a project id/],
      [{ primaryDeciderId: ids[0], backupDeciderIds: [ids[1], ids[2], ids[0]] }, /at most 2 project ids/],
      [{ primaryDeciderId: ids[0], backupDeciderIds: [ids[0]] }, /must be distinct/],
      [{ primaryDeciderId: ids[0], backupDeciderIds: [ids[1], ids[1]] }, /must be distinct/],
      [{ backupDeciderIds: [ids[1]] }, /backups need a primary/],
      [{ primaryDeciderId: outsider }, /current members of the fleet \(not members: \d+\)/],
      [{ failoverPolicy: 'sometimes' }, /failoverPolicy must be one of/],
      [{ primaryDeciderId: ids[0], backupDeciderIds: [ids[1]], batonHolderId: ids[2] }, /batonHolderId must be a member of the succession chain/],
      [{ primaryDeciderId: ids[0], batonHolderId: null }, /required while the chain is non-empty/],
      [{ fleetRules: 'one rule' }, /fleetRules must be an array/],
      [{ fleetRules: ['  '] }, /fleetRules\[0\] must be non-blank/],
      [{ fleetRules: ['a\u0000b'] }, /fleetRules\[0\] must be non-blank/],
      [{ fleetRules: ['x'.repeat(4001)] }, /fleetRules\[0\]/],
      [{ fleetRules: ['same', ' same '] }, /must not repeat/],
      [{ fleetRules: Array.from({ length: 101 }, (_, i) => `r${i}`) }, /at most 100 rules/]
    ];
    for (const [patch, re] of cases) {
      const res = succession.updateSettings(groupId, patch, { expectedRevision: 0, actor: 'op' });
      assert.equal(res.ok, false, JSON.stringify(patch));
      assert.equal(res.code, 'INVALID_REQUEST');
      assert.match(res.errors.join('; '), re, JSON.stringify(patch));
    }
    assert.match(succession.updateSettings(groupId, {}, { actor: 'op' }).errors[0], /expectedRevision/);
    assert.match(succession.updateSettings(groupId, {}, { expectedRevision: -1, actor: 'op' }).errors[0], /expectedRevision/);
    assert.match(succession.updateSettings(groupId, {}, { expectedRevision: 0, actor: '' }).errors[0], /actor/);
    assert.deepEqual(succession.updateSettings('no-such-fleet', {}, { expectedRevision: 0, actor: 'op' }), { ok: false, code: 'FLEET_NOT_FOUND' });
    assert.equal(store.fleetGovernance.get(groupId), null);
    assert.equal(audit('fleet.governance_updated').length, 0);
  });

  it('a stale expectedRevision is a REVISION_CONFLICT naming the stored revision, with no write and no audit', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    succession.updateSettings(groupId, { primaryDeciderId: ids[0] }, { expectedRevision: 0, actor: 'op' });
    const res = succession.updateSettings(groupId, { primaryDeciderId: ids[1] }, { expectedRevision: 0, actor: 'op' });
    assert.equal(res.code, 'REVISION_CONFLICT');
    assert.equal(res.currentRevision, 1);
    assert.equal(store.fleetGovernance.get(groupId).primaryDeciderId, ids[0]);
    assert.equal(audit('fleet.governance_updated').length, 1);
  });

  it('the baton stays with a holder still in the chain and falls to the primary when its holder leaves the chain', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    succession.updateSettings(groupId, { primaryDeciderId: ids[0], backupDeciderIds: [ids[1]], batonHolderId: ids[1] }, { expectedRevision: 0, actor: 'op' });
    let s = succession.updateSettings(groupId, { backupDeciderIds: [ids[1], ids[2]] }, { expectedRevision: 1, actor: 'op' });
    assert.equal(s.settings.batonHolderId, ids[1]);
    s = succession.updateSettings(groupId, { backupDeciderIds: [ids[2]] }, { expectedRevision: 2, actor: 'op' });
    assert.equal(s.settings.batonHolderId, ids[0]);
    s = succession.updateSettings(groupId, { primaryDeciderId: null, backupDeciderIds: [] }, { expectedRevision: 3, actor: 'op' });
    assert.equal(s.settings.batonHolderId, null);
  });

  it('reads a decider who left the roster as stale, outside the effective chain', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    succession.updateSettings(groupId, { primaryDeciderId: ids[0], backupDeciderIds: [ids[1], ids[2]] }, { expectedRevision: 0, actor: 'op' });
    store.projectGroups.removeMember(groupId, ids[1]);
    const read = succession.readSettings(groupId);
    assert.deepEqual(read.chain, ids);
    assert.deepEqual(read.effectiveChain, [ids[0], ids[2]]);
    assert.deepEqual(read.stale, [ids[1]]);
  });
});

describe('lib/fleet-succession.js — succession', () => {
  const live = (...liveIds) => (id) => (liveIds.includes(id) ? { live: true, reason: null } : { live: false, reason: 'offline' });
  const settings = (over) => ({ ...succession.defaultSettings('g'), primaryDeciderId: 1, backupDeciderIds: [2, 3], batonHolderId: 1, ...over });

  it('manual never moves the baton, even off an offline holder', () => {
    assert.deepEqual(succession.resolveSuccession(settings({ failoverPolicy: 'manual' }), [1, 2, 3], live(2, 3)),
      { holderId: 1, move: false, from: 1, reason: null });
  });

  it('auto keeps a live holder, and does not hand the baton back to a recovered primary', () => {
    const auto = { failoverPolicy: 'auto-when-offline-or-rotating' };
    assert.equal(succession.resolveSuccession(settings(auto), [1, 2, 3], live(1, 2)).move, false);
    assert.deepEqual(succession.resolveSuccession(settings({ ...auto, batonHolderId: 2 }), [1, 2, 3], live(1, 2)),
      { holderId: 2, move: false, from: 2, reason: null });
  });

  it('auto passes the baton to the first live member in chain order, naming why', () => {
    const auto = { failoverPolicy: 'auto-when-offline-or-rotating' };
    assert.deepEqual(succession.resolveSuccession(settings(auto), [1, 2, 3], live(3)),
      { holderId: 3, move: true, from: 1, reason: 'holder-offline' });
    const rotating = (id) => (id === 1 ? { live: false, reason: 'rotating' } : { live: true, reason: null });
    assert.deepEqual(succession.resolveSuccession(settings(auto), [1, 2, 3], rotating),
      { holderId: 2, move: true, from: 1, reason: 'holder-rotating' });
    assert.deepEqual(succession.resolveSuccession(settings({ ...auto, batonHolderId: 2 }), [1, 3], live(1, 3)),
      { holderId: 1, move: true, from: 2, reason: 'holder-not-in-chain' });
  });

  it('auto with no live successor leaves the baton where it is and says so', () => {
    assert.deepEqual(succession.resolveSuccession(settings({ failoverPolicy: 'auto-when-offline-or-rotating' }), [1, 2, 3], live()),
      { holderId: 1, move: false, from: 1, reason: 'holder-offline; no-live-successor' });
  });

  it('defaultLiveness reads an active session and an open coordinator rotation', () => {
    const s = (session, rotation) => ({ sessions: { getActive: () => session }, coordinatorRotations: { getOpenForProject: () => rotation } });
    assert.deepEqual(succession.defaultLiveness(1, s(null, null)), { live: false, reason: 'offline' });
    assert.deepEqual(succession.defaultLiveness(1, s({ id: 9 }, { rotationId: 'r' })), { live: false, reason: 'rotating' });
    assert.deepEqual(succession.defaultLiveness(1, s({ id: 9 }, null)), { live: true, reason: null });
  });

  it('advanceBaton moves the baton under compare-and-swap with a fleet.baton_moved audit row; manual writes nothing', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    succession.updateSettings(groupId, { primaryDeciderId: ids[0], backupDeciderIds: [ids[1], ids[2]] }, { expectedRevision: 0, actor: 'op' });
    const deps = { liveness: live(ids[2]) };
    let res = succession.advanceBaton(groupId, { actor: 'test' }, deps);
    assert.equal(res.moved, false, 'manual policy');
    assert.equal(audit('fleet.baton_moved').length, 0);
    succession.updateSettings(groupId, { failoverPolicy: 'auto-when-offline-or-rotating' }, { expectedRevision: 1, actor: 'op' });
    res = succession.advanceBaton(groupId, { actor: 'test' }, deps);
    assert.equal(res.moved, true);
    assert.equal(res.holderId, ids[2]);
    assert.equal(store.fleetGovernance.get(groupId).batonHolderId, ids[2]);
    assert.equal(store.fleetGovernance.get(groupId).revision, 3);
    const moved = audit('fleet.baton_moved');
    assert.equal(moved.length, 1);
    assert.deepEqual(
      { from: detailOf(moved[0]).from, to: detailOf(moved[0]).to, reason: detailOf(moved[0]).reason },
      { from: ids[0], to: ids[2], reason: 'holder-offline' }
    );
  });
});

/**
 * A fake `http.IncomingMessage`/`http.ServerResponse` pair for `handle(req, res)`.
 * @param {string} method
 * @param {string} url
 * @param {*} [bodyObj]
 * @returns {{req: object, res: object}}
 */
function fakeExchange(method, url, bodyObj) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost' };
  const res = {
    statusCode: null,
    body: null,
    headersSent: false,
    setHeader() {},
    writeHead(code) { this.statusCode = code; this.headersSent = true; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; }
  };
  process.nextTick(() => {
    if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj)));
    req.emit('end');
  });
  return { req, res };
}

/**
 * Send one request through a router.
 * @param {object} router
 * @param {string} method
 * @param {string} url
 * @param {*} [body]
 * @returns {Promise<object>} The fake response.
 */
async function call(router, method, url, body) {
  const { req, res } = fakeExchange(method, url, body);
  assert.equal(await router.handle(req, res), true, `${method} ${url} was not handled`);
  return res;
}

/**
 * A router with real membership deps, an operator check and optional overrides.
 * @param {object} [over]
 * @returns {object}
 */
function router(over = {}) {
  return createV6FleetsRouter({
    groupsApi: store.projectGroups,
    projectExists: (id) => Boolean(store.projects.get(id)),
    isLegacyProjectSessionActive: () => false,
    authorizeOperator: () => ({ clearance: 'operator-verified', actor: 'test' }),
    ...over
  });
}

describe('lib/routes/v6-fleets.js — governance routes', () => {
  it('every governance route fails closed: MISSING_DEPENDENCY without a check, the check\'s own refusal, or OPERATOR_ONLY', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId } = fleet(1);
    const routes = [['GET', 'settings', undefined], ['PATCH', 'settings', { expectedRevision: 0 }], ['POST', 'bulk-config', { config: { effort: 'high' } }]];
    for (const [method, tail, body] of routes) {
      const url = `/api/v6/fleets/${groupId}/${tail}`;
      const missing = await call(router({ authorizeOperator: undefined }), method, url, body);
      assert.equal(missing.statusCode, 500, `${method} ${tail}`);
      assert.equal(missing.body.code, 'MISSING_DEPENDENCY');
      // The check refused and wrote its own answer: the router adds nothing.
      const own = await call(router({ authorizeOperator: (req, res) => { res.writeHead(401); res.end(JSON.stringify({ code: 'SIGN_IN' })); return null; } }), method, url, body);
      assert.deepEqual([own.statusCode, own.body.code], [401, 'SIGN_IN'], `${method} ${tail}`);
      // No proof object and nothing written: refused as OPERATOR_ONLY.
      for (const answer of [null, false, true, 'yes', {}, { clearance: '' }]) {
        const refused = await call(router({ authorizeOperator: () => answer }), method, url, body);
        assert.equal(refused.statusCode, 403, `${method} ${tail} with proof ${JSON.stringify(answer)}`);
        assert.equal(refused.body.code, 'OPERATOR_ONLY');
      }
    }
    assert.equal(store.fleetGovernance.get(groupId), null);
  });

  it('records the verified operator by name, and an unverified open install as such', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(1);
    const url = `/api/v6/fleets/${groupId}/settings`;
    let res = await call(router({ authorizeOperator: () => ({ clearance: 'operator-verified', actor: 'jason' }) }), 'PATCH', url, { expectedRevision: 0, primaryDeciderId: ids[0] });
    assert.equal(res.body.settings.updatedBy, 'operator:jason');
    res = await call(router({ authorizeOperator: () => ({ clearance: 'open-install-unverified', actor: null }) }), 'PATCH', url, { expectedRevision: 1, fleetRules: ['r'] });
    assert.equal(res.body.settings.updatedBy, 'operator (open-install-unverified)');
  });

  it('the members routes keep working without an operator check', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    const res = await call(router({ authorizeOperator: undefined }), 'GET', `/api/v6/fleets/${groupId}/members`);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.members.map((m) => (typeof m === 'object' ? m.legacyProjectId : m)).sort(), [...ids].sort());
  });

  it('GET reads defaults at revision 0; PATCH writes under compare-and-swap and records the operator actor', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    const r = router();
    const url = `/api/v6/fleets/${groupId}/settings`;
    let res = await call(r, 'GET', url);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.settings.revision, 0);
    assert.deepEqual(res.body.chain, []);
    res = await call(r, 'PATCH', url, { expectedRevision: 0, primaryDeciderId: ids[0], backupDeciderIds: [ids[1], ids[2]] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.settings.revision, 1);
    assert.equal(res.body.settings.updatedBy, 'operator:test');
    res = await call(r, 'PATCH', url, { expectedRevision: 0, failoverPolicy: 'manual' });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'REVISION_CONFLICT');
    assert.equal(res.body.currentRevision, 1);
    res = await call(r, 'PATCH', url, { expectedRevision: 1, backupDeciderIds: [ids[0]] });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, 'INVALID_REQUEST');
    assert.match(res.body.error, /must be distinct/);
    res = await call(r, 'GET', url);
    assert.deepEqual(res.body.chain, ids);
    assert.deepEqual(res.body.stale, []);
    res = await call(r, 'GET', '/api/v6/fleets/no-such-fleet/settings');
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.code, 'FLEET_NOT_FOUND');
  });

  it('bulk-config validates every target with the real seat validators and applies nothing when one is refused', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    const applied = [];
    const r = router({ successionDeps: { applySeatUpdate: async (p, u) => { applied.push([p.id, u]); return { ok: true, errors: [], warnings: [] }; } } });
    const url = `/api/v6/fleets/${groupId}/bulk-config`;
    let res = await call(r, 'POST', url, { config: { defaultLaunchMode: 'bogus' } });
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.code, 'BULK_CONFIG_REJECTED');
    assert.equal(res.body.failures.length, 2);
    assert.match(res.body.failures[0].error, /not a launch mode of engine "claude"/);
    res = await call(r, 'POST', url, { config: { effort: 'zzz' } });
    assert.equal(res.statusCode, 422);
    assert.equal(applied.length, 0, 'nothing applied after a refused validation');
    assert.equal(detailOf(audit('fleet.bulk_config')[0]).outcome, 'rejected');
    res = await call(r, 'POST', url, { config: { effort: 'high', defaultLaunchMode: 'plan' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.code, 'APPLIED');
    assert.deepEqual(applied.map(([id]) => id), ids);
    assert.deepEqual(applied[0][1], { effort: 'high', defaultLaunchMode: 'plan' });
    res = await call(r, 'POST', url, { config: { effort: 'high' }, memberIds: [ids[1]] });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(applied.slice(-1).map(([id]) => id), [ids[1]]);
  });

  it('bulk-config reports a partial apply as 207 and refuses bad shapes, non-members and an empty fleet', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    const outsider = project('outsider');
    const r = router({ successionDeps: { applySeatUpdate: async (p) => (p.id === ids[1] ? { ok: false, errors: ['disk full'], warnings: [] } : { ok: true, errors: [], warnings: [] }) } });
    const url = `/api/v6/fleets/${groupId}/bulk-config`;
    let res = await call(r, 'POST', url, { config: { effort: 'high' } });
    assert.equal(res.statusCode, 207);
    assert.equal(res.body.code, 'PARTIAL_APPLY');
    assert.deepEqual(res.body.results.map((x) => x.ok), [true, false]);
    assert.equal(detailOf(audit('fleet.bulk_config').at(-1)).outcome, 'partial');
    for (const [body, re] of [
      [{ config: { rules: 'x' } }, /unknown: rules/],
      [{ config: {} }, /at least one of/],
      [{ config: 'effort' }, /config must be an object/],
      [{ config: { effort: 'high' }, extra: 1 }, /unknown field\(s\): extra/],
      [{ config: { effort: 'high' }, memberIds: [outsider] }, /not members of this fleet/],
      [{ config: { effort: 'high' }, memberIds: [ids[0], ids[0]] }, /distinct project ids/]
    ]) {
      res = await call(r, 'POST', url, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.match(res.body.error, re);
    }
    const empty = store.projectGroups.create({ name: 'empty-fleet' });
    res = await call(r, 'POST', `/api/v6/fleets/${empty.id}/bulk-config`, { config: { effort: 'high' } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'NO_MEMBERS');
  });
});

describe('bulk-config: folder trust (#4267)', () => {
  it('is turned on only for seats the request names, changes only those, and hands each seat\'s warnings back', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    const url = `/api/v6/fleets/${groupId}/bulk-config`;
    const applied = [];
    const r = router({ successionDeps: { applySeatUpdate: async (p, u) => { applied.push([p.id, u]); return { ok: true, errors: [], warnings: [`note for ${p.id}`] }; } } });
    let res = await call(r, 'POST', url, { config: { acceptFolderTrust: true } });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /needs memberIds/);
    res = await call(r, 'POST', url, { config: { acceptFolderTrust: 'on' }, memberIds: ids });
    assert.equal(res.statusCode, 422, 'the real seat validator runs first');
    assert.deepEqual(applied, []);

    res = await call(r, 'POST', url, { config: { acceptFolderTrust: true }, memberIds: [ids[0], ids[2]] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(applied.splice(0), [[ids[0], { acceptFolderTrust: true }], [ids[2], { acceptFolderTrust: true }]]);
    assert.deepEqual(res.body.results.map((seat) => seat.warnings), [[`note for ${ids[0]}`], [`note for ${ids[2]}`]]);

    res = await call(r, 'POST', url, { config: { acceptFolderTrust: false } });
    assert.equal(res.statusCode, 200, 'off may go to every seat');
    assert.deepEqual(applied.map(([id, u]) => [id, u.acceptFolderTrust]), ids.map((id) => [id, false]));
  });
});

describe('bulk-config: archived seats, confirmations and other fleets (#4264)', () => {
  /** A fleet of `n` seats, its bulk url, and a router that records what it applies. */
  function bulkFixture(t, n) {
    freshStore();
    t.after(cleanup);
    const applied = [];
    const made = fleet(n);
    const r = router({ successionDeps: { applySeatUpdate: async (p, u) => { applied.push([p.id, u]); return { ok: true, errors: [], warnings: [] }; } } });
    return { ...made, applied, post: (body, groupId = made.groupId) => call(r, 'POST', `/api/v6/fleets/${groupId}/bulk-config`, body) };
  }

  /** Change a seat's stored config. */
  function setConfig(id, change) {
    const { path: dir } = store.projects.get(id);
    store.projectConfig.save(dir, { ...store.projectConfig.load(dir), ...change });
  }

  it('leaves an archived seat out, refuses one that is named, and says so when every seat is archived', async (t) => {
    const { ids, applied, post } = bulkFixture(t, 2);
    store.projects.archive(ids[0]);
    let res = await post({ config: { effort: 'high' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(applied.splice(0).map(([id]) => id), [ids[1]]);
    res = await post({ config: { effort: 'high' }, memberIds: ids });
    assert.equal(res.statusCode, 422);
    assert.deepEqual(res.body.failures.map((f) => [f.projectId, f.error]), [[ids[0], 'is archived; restore it before you configure it']]);
    store.projects.archive(ids[1]);
    res = await post({ config: { effort: 'high' } });
    assert.equal(res.body.code, 'NO_MEMBERS');
    assert.match(res.body.error, /every seat of the fleet is archived/);
    assert.deepEqual(applied, []);
  });

  it('asks for the seats that would launch into a warned mode unseen, and confirms only the ones named', async (t) => {
    const { ids, applied, post } = bulkFixture(t, 3);
    setConfig(ids[0], { showLaunchModePicker: false });
    setConfig(ids[2], { showLaunchModePicker: false });
    const config = { defaultLaunchMode: 'bypassPermissions' };
    let res = await post({ config });
    assert.equal(res.statusCode, 422);
    assert.deepEqual(res.body.failures.map((f) => [f.projectId, f.needsConfirm]), [[ids[0], true], [ids[2], true]]);
    res = await post({ config, confirmBypassHidden: [ids[0]] });
    assert.deepEqual(res.body.failures.map((f) => f.projectId), [ids[2]], 'a seat nobody confirmed is still refused');
    assert.deepEqual(applied, []);
    res = await post({ config, confirmBypassHidden: ids });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const sure = { ...config, confirmBypassHidden: true };
    assert.deepEqual(applied, [[ids[0], sure], [ids[1], config], [ids[2], sure]]);
    const logged = audit('fleet.bulk_config').map(detailOf).filter((d) => d.outcome === 'applied');
    assert.deepEqual(logged.map((d) => d.confirmedBypassHidden), [[ids[0], ids[2]]]);
    for (const bad of [true, 'all', ['x'], null]) {
      res = await post({ config, confirmBypassHidden: bad });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
    res = await post({ config: { ...config, confirmBypassHidden: true } });
    assert.equal(res.statusCode, 400, 'the confirmation is not a seat value');
    res = await post({ config: { defaultLaunchMode: 'bogus' }, confirmBypassHidden: ids });
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.failures[0].needsConfirm, undefined, 'a confirmation excuses nothing else');
  });

  it('a group that decides nothing may not change a seat another fleet decides; a second fleet that decides may', async (t) => {
    const { groupId, ids, applied, post } = bulkFixture(t, 1);
    const govern = (id) => succession.updateSettings(id, { primaryDeciderId: ids[0] }, { expectedRevision: 0, actor: 'op' });
    govern(groupId);
    const other = store.projectGroups.create({ name: 'other-group' });
    store.projectGroups.addMember(other.id, ids[0]);
    let res = await post({ config: { effort: 'high' } }, other.id);
    assert.equal(res.statusCode, 422);
    assert.match(res.body.failures[0].error, /seat of the fleet "demo-fleet", and Fleet Settings decides its effort/);
    res = await post({ config: { acceptFolderTrust: false } }, other.id);
    assert.equal(res.statusCode, 200, 'folder trust is not one of the four');
    assert.equal((await post({ config: { effort: 'high' } })).statusCode, 200);
    govern(other.id);
    assert.equal((await post({ config: { effort: 'low' } }, other.id)).statusCode, 200);
    assert.deepEqual(applied.map(([, u]) => u), [{ acceptFolderTrust: false }, { effort: 'high' }, { effort: 'low' }]);
  });

  it('null clears a value: it reaches the seat as null, and a field left out does not', async (t) => {
    const { applied, post } = bulkFixture(t, 1);
    const res = await post({ config: { model: null, effort: null } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(applied[0][1], { model: null, effort: null });
  });
});

describe('bulk-config: a member whose apply throws', () => {
  it('is recorded as that member\'s failure; earlier and later members still apply; 207 PARTIAL_APPLY and the audit name exactly which changed', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(3);
    const changed = [];
    const r = router({
      successionDeps: {
        applySeatUpdate: async (p, u) => {
          if (p.id === ids[1]) throw new Error('engine config write failed');
          changed.push([p.id, u.effort]);
          return { ok: true, errors: [], warnings: [] };
        }
      }
    });
    const res = await call(r, 'POST', `/api/v6/fleets/${groupId}/bulk-config`, { config: { effort: 'high' } });
    assert.equal(res.statusCode, 207, JSON.stringify(res.body));
    assert.equal(res.body.code, 'PARTIAL_APPLY');
    assert.deepEqual(res.body.results.map((x) => [x.projectId, x.ok]), [[ids[0], true], [ids[1], false], [ids[2], true]]);
    assert.deepEqual(res.body.results[1].errors, ['apply failed: engine config write failed']);
    assert.deepEqual(changed, [[ids[0], 'high'], [ids[2], 'high']], 'the members before and after the throw were applied');
    const rows = audit('fleet.bulk_config');
    assert.equal(rows.length, 1);
    const d = detailOf(rows[0]);
    assert.equal(d.outcome, 'partial');
    assert.deepEqual(d.applied, [ids[0], ids[2]]);
    assert.deepEqual(d.failed, [{ projectId: ids[1], errors: ['apply failed: engine config write failed'] }]);
  });

  it('a member whose apply resolves to nothing usable is a failure, not a success', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    const r = router({ successionDeps: { applySeatUpdate: async (p) => (p.id === ids[0] ? undefined : { ok: 'yes' }) } });
    const res = await call(r, 'POST', `/api/v6/fleets/${groupId}/bulk-config`, { config: { effort: 'high' } });
    assert.equal(res.statusCode, 207);
    assert.deepEqual(res.body.results.map((x) => x.ok), [false, false]);
    assert.deepEqual(res.body.results[0].errors, ['apply returned no result']);
    assert.deepEqual(detailOf(audit('fleet.bulk_config')[0]).applied, []);
  });
});

describe('lib/fleet-provisioner.js — baton holder check', () => {
  /**
   * Make `projectId` a verified Fleet Coordinator, as test/fleet-provisioner.test.js does.
   * @param {number} projectId
   */
  function makeCoordinator(projectId) {
    const p = store.projects.get(projectId);
    store.projectConfig.save(p.path, { ...store.projectConfig.load(p.path), fleetCoordinator: true });
    store.coordinatorRoles.grant({ roleId: `role_${projectId}`, projectId, role: 'project-manager', note: null, now: new Date().toISOString() });
  }

  it('a caller in no governed fleet is unaffected', (t) => {
    freshStore();
    t.after(cleanup);
    const { ids } = fleet(1);
    assert.deepEqual(provisioner.verifyBatonHolder(ids[0]), { recognized: [] });
    assert.equal(audit('fleet.baton_recognized').length, 0);
  });

  it('recognizes the baton holder, and refuses anyone else with NOT_BATON_HOLDER, auditing both', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    succession.updateSettings(groupId, { primaryDeciderId: ids[0], backupDeciderIds: [ids[1]] }, { expectedRevision: 0, actor: 'op' });
    assert.deepEqual(provisioner.verifyBatonHolder(ids[0]).recognized, [{ groupId, revision: 1 }]);
    assert.equal(audit('fleet.baton_recognized').length, 1);
    assert.throws(() => provisioner.verifyBatonHolder(ids[1]), (err) => err.code === 'NOT_BATON_HOLDER');
    assert.equal(audit('fleet.baton_refused').length, 1);
  });

  it('under auto failover an offline holder is passed over and the live caller recognized', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    succession.updateSettings(groupId, {
      primaryDeciderId: ids[0], backupDeciderIds: [ids[1]], failoverPolicy: 'auto-when-offline-or-rotating'
    }, { expectedRevision: 0, actor: 'op' });
    const deps = { liveness: (id) => (id === ids[1] ? { live: true, reason: null } : { live: false, reason: 'offline' }) };
    assert.deepEqual(provisioner.verifyBatonHolder(ids[1], deps).recognized, [{ groupId, revision: 2 }]);
    assert.equal(store.fleetGovernance.get(groupId).batonHolderId, ids[1]);
    assert.equal(audit('fleet.baton_moved').length, 1);
  });

  it('a baton that cannot be advanced (concurrent write) refuses with BATON_UNRESOLVED', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, ids } = fleet(2);
    succession.updateSettings(groupId, {
      primaryDeciderId: ids[0], backupDeciderIds: [ids[1]], failoverPolicy: 'auto-when-offline-or-rotating'
    }, { expectedRevision: 0, actor: 'op' });
    const racing = Object.create(store);
    racing.fleetGovernance = {
      ...store.fleetGovernance,
      get: (g) => store.fleetGovernance.get(g),
      setBaton: () => { const e = new Error('raced'); e.code = 'REVISION_CONFLICT'; e.currentRevision = 9; throw e; }
    };
    const deps = { store: racing, liveness: (id) => (id === ids[1] ? { live: true, reason: null } : { live: false, reason: 'offline' }) };
    assert.throws(() => provisioner.verifyBatonHolder(ids[1], deps), (err) => err.code === 'BATON_UNRESOLVED');
  });

  it('provisionFleet refuses a coordinator that does not hold the baton before cloning anything', async (t) => {
    freshStore();
    t.after(cleanup);
    const group = store.projectGroups.create({ name: 'acme' });
    const pm = project('Acme-PM');
    const other = project('Acme-Other');
    store.projectGroups.addMember(group.id, pm);
    store.projectGroups.addMember(group.id, other);
    makeCoordinator(pm);
    succession.updateSettings(group.id, { primaryDeciderId: other, backupDeciderIds: [pm] }, { expectedRevision: 0, actor: 'op' });
    await assert.rejects(provisioner.provisionFleet(pm, [{ name: 'Acme-Builder' }]), (err) => err.code === 'NOT_BATON_HOLDER');
    assert.equal(store.projects.getByName('Acme-Builder'), null);
  });
});

describe('a governed fleet whose baton holder was deleted (SET NULL) stays governed', () => {
  /**
   * Make `projectId` a verified Fleet Coordinator, as test/fleet-provisioner.test.js does.
   * @param {number} projectId
   */
  function makeCoordinator(projectId) {
    const p = store.projects.get(projectId);
    store.projectConfig.save(p.path, { ...store.projectConfig.load(p.path), fleetCoordinator: true });
    store.coordinatorRoles.grant({ roleId: `role_${projectId}`, projectId, role: 'project-manager', note: null, now: new Date().toISOString() });
  }

  /**
   * A fleet whose primary (and so baton) project was deleted after governance
   * was written, leaving both columns NULL while the two backups remain.
   * @param {string} policy
   * @returns {{groupId: string, b1: number, b2: number}}
   */
  function deletedHolderFleet(policy) {
    const group = store.projectGroups.create({ name: 'acme' });
    const primary = project('Acme-Lead');
    const b1 = project('Acme-PM');
    const b2 = project('Beta-PM');
    for (const id of [primary, b1, b2]) store.projectGroups.addMember(group.id, id);
    succession.updateSettings(group.id, { primaryDeciderId: primary, backupDeciderIds: [b1, b2], failoverPolicy: policy },
      { expectedRevision: 0, actor: 'op' });
    store.getDb().prepare('DELETE FROM projects WHERE id = ?').run(primary);
    const g = store.fleetGovernance.get(group.id);
    assert.deepEqual([g.primaryDeciderId, g.batonHolderId, g.backupDeciderIds, g.revision], [null, null, [b1, b2], 1]);
    return { groupId: group.id, b1, b2 };
  }

  const liveOnly = (...ids) => ({ liveness: (id) => (ids.includes(id) ? { live: true, reason: null } : { live: false, reason: 'offline' }) });

  it('the pure resolver: manual leaves a missing holder missing; auto hands it to the first live member', () => {
    const base = { ...succession.defaultSettings('g'), primaryDeciderId: null, backupDeciderIds: [2, 3], batonHolderId: null };
    assert.deepEqual(succession.resolveSuccession({ ...base, failoverPolicy: 'manual' }, [2, 3], () => ({ live: true, reason: null })),
      { holderId: null, move: false, from: null, reason: null });
    assert.deepEqual(succession.resolveSuccession({ ...base, failoverPolicy: 'auto-when-offline-or-rotating' }, [2, 3],
      (id) => ({ live: id === 3, reason: id === 3 ? null : 'offline' })),
    { holderId: 3, move: true, from: null, reason: 'no-holder' });
  });

  it('manual: every coordinator is refused with BATON_UNRESOLVED and nothing changes', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, b1, b2 } = deletedHolderFleet('manual');
    for (const caller of [b1, b2]) {
      assert.throws(() => provisioner.verifyBatonHolder(caller, liveOnly(b1, b2)), (err) => err.code === 'BATON_UNRESOLVED');
    }
    const g = store.fleetGovernance.get(groupId);
    assert.deepEqual([g.batonHolderId, g.revision], [null, 1]);
    assert.deepEqual(audit('fleet.baton_refused').map((r) => detailOf(r).code), ['BATON_UNRESOLVED', 'BATON_UNRESOLVED']);
    assert.equal(audit('fleet.baton_moved').length, 0);
    assert.equal(audit('fleet.baton_recognized').length, 0);
  });

  it('auto: the baton passes to the live backup in one audited compare-and-swap, which is then the only one admitted', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, b1, b2 } = deletedHolderFleet('auto-when-offline-or-rotating');
    assert.throws(() => provisioner.verifyBatonHolder(b2, liveOnly(b1, b2)), (err) => err.code === 'NOT_BATON_HOLDER');
    const g = store.fleetGovernance.get(groupId);
    assert.deepEqual([g.batonHolderId, g.revision], [b1, 2]);
    const moved = audit('fleet.baton_moved');
    assert.equal(moved.length, 1);
    assert.deepEqual([detailOf(moved[0]).from, detailOf(moved[0]).to, detailOf(moved[0]).reason, detailOf(moved[0]).revision], [null, b1, 'no-holder', 2]);
    assert.deepEqual(provisioner.verifyBatonHolder(b1, liveOnly(b1, b2)).recognized, [{ groupId, revision: 2 }]);
    assert.equal(audit('fleet.baton_moved').length, 1, 'a live holder is not moved again');
  });

  it('auto with no live member: BATON_UNRESOLVED, no move, no audit of a move', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, b1 } = deletedHolderFleet('auto-when-offline-or-rotating');
    assert.throws(() => provisioner.verifyBatonHolder(b1, liveOnly()), (err) => err.code === 'BATON_UNRESOLVED');
    assert.deepEqual([store.fleetGovernance.get(groupId).batonHolderId, store.fleetGovernance.get(groupId).revision], [null, 1]);
    assert.equal(audit('fleet.baton_moved').length, 0);
  });

  it('auto: a failing move audit rolls the move back, leaving the baton unheld', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, b1 } = deletedHolderFleet('auto-when-offline-or-rotating');
    const broken = Object.create(store);
    broken.activity = { ...store.activity, logOrThrow: () => { throw new Error('audit unavailable'); }, log: store.activity.log.bind(store.activity) };
    assert.throws(() => provisioner.verifyBatonHolder(b1, { store: broken, ...liveOnly(b1) }), /audit unavailable/);
    assert.deepEqual([store.fleetGovernance.get(groupId).batonHolderId, store.fleetGovernance.get(groupId).revision], [null, 1]);
    assert.equal(audit('fleet.baton_moved').length, 0);
  });

  it('provisionFleet resolves the baton before cloning: refused under manual, and a non-holder refused once auto picks the live backup', async (t) => {
    freshStore();
    t.after(cleanup);
    const { b1, b2 } = deletedHolderFleet('manual');
    makeCoordinator(b1);
    await assert.rejects(provisioner.provisionFleet(b1, [{ name: 'Acme-Builder' }]), (err) => err.code === 'BATON_UNRESOLVED');
    assert.equal(store.projects.getByName('Acme-Builder'), null);
    cleanup();

    freshStore();
    const auto = deletedHolderFleet('auto-when-offline-or-rotating');
    makeCoordinator(auto.b2);
    store.sessions.start({ projectId: auto.b1, engineId: 'claude', tmuxSession: 'fleet-decider-live-b1' });
    await assert.rejects(provisioner.provisionFleet(auto.b2, [{ name: 'Beta-Builder' }]), (err) => err.code === 'NOT_BATON_HOLDER');
    assert.equal(store.fleetGovernance.get(auto.groupId).batonHolderId, auto.b1, 'the live backup took the baton');
    assert.equal(store.projects.getByName('Beta-Builder'), null);
    assert.ok(b2);
  });
});

describe('a governed fleet with no decider left on its roster fails closed', () => {
  /**
   * Make `projectId` a verified Fleet Coordinator, as test/fleet-provisioner.test.js does.
   * @param {number} projectId
   */
  function makeCoordinator(projectId) {
    const p = store.projects.get(projectId);
    store.projectConfig.save(p.path, { ...store.projectConfig.load(p.path), fleetCoordinator: true });
    store.coordinatorRoles.grant({ roleId: `role_${projectId}`, projectId, role: 'project-manager', note: null, now: new Date().toISOString() });
  }

  /**
   * A governed fleet: primary + two backups, plus a remaining coordinator
   * member (`Acme-PM`) who is not in the chain.
   * @param {string} policy
   * @returns {{groupId: string, deciders: number[], member: number}}
   */
  function governedFleet(policy) {
    const group = store.projectGroups.create({ name: 'acme' });
    const deciders = [project('Acme-Lead'), project('Acme-Second'), project('Acme-Third')];
    const member = project('Acme-PM');
    for (const id of [...deciders, member]) store.projectGroups.addMember(group.id, id);
    succession.updateSettings(group.id, { primaryDeciderId: deciders[0], backupDeciderIds: deciders.slice(1), failoverPolicy: policy },
      { expectedRevision: 0, actor: 'op' });
    return { groupId: group.id, deciders, member };
  }

  for (const policy of ['manual', 'auto-when-offline-or-rotating']) {
    it(`${policy}: every decider removed from the roster leaves the remaining member refused BATON_UNRESOLVED`, (t) => {
      freshStore();
      t.after(cleanup);
      const { groupId, deciders, member } = governedFleet(policy);
      for (const id of deciders) store.projectGroups.removeMember(groupId, id);
      const read = succession.readSettings(groupId);
      assert.deepEqual([read.effectiveChain, read.stale], [[], deciders]);
      assert.throws(() => provisioner.verifyBatonHolder(member, { liveness: () => ({ live: true, reason: null }) }),
        (err) => err.code === 'BATON_UNRESOLVED' && /no decider still on its roster/.test(err.message));
      const refused = audit('fleet.baton_refused');
      assert.equal(refused.length, 1);
      assert.deepEqual([detailOf(refused[0]).code, detailOf(refused[0]).reason, detailOf(refused[0]).stale],
        ['BATON_UNRESOLVED', 'no-decider-on-roster', deciders]);
      assert.equal(audit('fleet.baton_moved').length, 0);
      assert.equal(audit('fleet.baton_recognized').length, 0);
      assert.equal(store.fleetGovernance.get(groupId).revision, 1, 'nothing written');
    });
  }

  it('every decider project deleted (SET NULL empties the configured chain) is still governed and refused', (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, deciders, member } = governedFleet('auto-when-offline-or-rotating');
    for (const id of deciders) store.getDb().prepare('DELETE FROM projects WHERE id = ?').run(id);
    const g = store.fleetGovernance.get(groupId);
    assert.deepEqual([g.primaryDeciderId, g.backupDeciderIds, g.batonHolderId], [null, [], null]);
    assert.throws(() => provisioner.verifyBatonHolder(member, { liveness: () => ({ live: true, reason: null }) }),
      (err) => err.code === 'BATON_UNRESOLVED');
  });

  it('provisionFleet: the remaining coordinator member is refused before cloning anything', async (t) => {
    freshStore();
    t.after(cleanup);
    const { groupId, deciders, member } = governedFleet('manual');
    for (const id of deciders) store.projectGroups.removeMember(groupId, id);
    makeCoordinator(member);
    store.sessions.start({ projectId: member, engineId: 'claude', tmuxSession: 'fleet-decider-live-member' });
    await assert.rejects(provisioner.provisionFleet(member, [{ name: 'Acme-Builder' }]), (err) => err.code === 'BATON_UNRESOLVED');
    assert.equal(store.projects.getByName('Acme-Builder'), null);
  });
});

