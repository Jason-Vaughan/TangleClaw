'use strict';

// #2031 (ADR 0023): schema v52 adds the Master-mediated operator bridge's
// storage in its final shape. A fresh install and a v51 store reach the same
// shape; a store whose bridge tables are the wrong shape is refused at the
// migration and at every later startup; and the Medusa exchange table is left
// exactly as it was.

const { describe, it, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const bridgeSchema = require('../lib/bridge-schema');

let tmpDir = null;
/** Every store folder made since the last cleanup: one test may make several. */
const tmpDirs = [];
/** Marks this process's folders, so the final sweep never counts another run's. */
const TMP_PREFIX = `tc-bridge-${crypto.randomBytes(4).toString('hex')}-`;
/** Every root a folder was made under; the choice can change while the file runs. */
const tmpRoots = new Set();
/**
 * Free space `/dev/shm` must have to be used: several times what this file needs
 * at its peak. Not 64 MiB, which is a container's whole default `/dev/shm` and
 * would rule it out even when empty.
 */
const MIN_SHM_FREE_BYTES = 32 * 1024 * 1024;

/**
 * Current trigger DDL binds an outbound row to its route's surface_kind.
 * Stores before bridge schema v64 had no such column, so historical rewind
 * fixtures must restore the trigger shape those stores actually carried.
 * @returns {string}
 */
function bridgeIndexDdlBeforeSurfaceKind() {
  return bridgeSchema.bridgeIndexDdl().replace(
    /CREATE TRIGGER IF NOT EXISTS bridge_outbound_needs_parents[\s\S]*?END;/,
    `CREATE TRIGGER IF NOT EXISTS bridge_outbound_needs_parents
      BEFORE INSERT ON bridge_outbound
      WHEN (NEW.route_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bridge_routes WHERE route_id = NEW.route_id))
        OR (NEW.candidate_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bridge_candidates WHERE candidate_id = NEW.candidate_id))
      BEGIN SELECT RAISE(ABORT, 'bridge_outbound needs its route or candidate'); END;`
  ).replace(
    /\s*CREATE TRIGGER IF NOT EXISTS bridge_outbound_update_needs_parents[\s\S]*?END;/,
    ''
  );
}

/**
 * The SQL of every bridge object, by name.
 * @returns {Map<string, string>}
 */
function bridgeObjects() {
  const rows = store.getDb().prepare(
    "SELECT name, sql FROM sqlite_master WHERE name LIKE 'bridge_%' OR name LIKE 'idx_bridge_%' ORDER BY name"
  ).all();
  return new Map(rows.map((r) => [r.name, r.sql]));
}

/**
 * Where this suite creates its throwaway SQLite stores (#3794). `store.init()`
 * runs the full historical schema migration from scratch on every call this
 * file makes — dozens of version steps, most committed as their own
 * implicit-autocommit transaction (`lib/store/_schema.js#_runMigrations`),
 * each one an `fsync` under SQLite's default durability settings. On a
 * developer's local disk that is unmeasurably fast; on a container runner's
 * disk backend (the Testament pool's `monad-1`, 300s timeout on a file that
 * runs in 21.7s locally for all 76 tests) it is the whole difference.
 * `/dev/shm` is a tmpfs (RAM-backed) mount on every Linux host this suite
 * runs on, including containers — `fsync` against it never touches a real
 * disk, so the exact same migration work costs the same wherever it runs.
 * This changes WHERE the files live, never what `store.init()` does or what
 * this suite asserts: falls back to the ordinary `os.tmpdir()` wherever
 * `/dev/shm` does not exist (macOS, and any Linux host without it) or is not
 * writable, so behavior off Linux is completely unchanged. It also falls back
 * when `/dev/shm` is nearly full (#3871): a reused container keeps whatever
 * earlier runs left there.
 * @returns {string}
 */
function testTmpRoot() {
  const shm = '/dev/shm';
  try {
    if (fs.statSync(shm).isDirectory()) {
      fs.accessSync(shm, fs.constants.W_OK);
      const { bavail, bsize } = fs.statfsSync(shm);
      if (bavail * bsize >= MIN_SHM_FREE_BYTES) return shm;
    }
  } catch {
    // Not present, not writable, or its free space is unreadable — fall through.
  }
  return os.tmpdir();
}

/**
 * Open a fresh store in a new temp dir.
 * @param {string} label - Temp dir label.
 * @returns {void}
 */
function freshStore(label) {
  const root = testTmpRoot();
  tmpRoots.add(root);
  tmpDir = fs.mkdtempSync(path.join(root, `${TMP_PREFIX}${label}-`));
  tmpDirs.push(tmpDir);
  store._setBasePath(tmpDir);
  store.init();
}

/**
 * Close the store and remove every folder the test made, not only the last.
 * @returns {void}
 */
function removeStores() {
  try {
    store.close();
  } finally {
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    tmpDir = null;
  }
}

after(() => {
  // Read from disk, not from `tmpDirs`, so a folder nothing tracked is found too.
  const left = [...tmpRoots].flatMap((root) => fs.readdirSync(root).filter((name) => name.startsWith(TMP_PREFIX)));
  assert.deepEqual(left, [], 'this file left store folders behind (#3871)');
});

/**
 * Turn the open store back into a v51 one: drop every bridge object and the newer stamp.
 * @returns {void}
 */
function rewindToV51() {
  const db = store.getDb();
  for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) {
    db.exec(`DROP TRIGGER ${object.name}`);
  }
  for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'table')) {
    db.exec(`DROP TABLE ${object.name}`);
  }
  db.exec('DELETE FROM schema_version WHERE version >= 52');
  db.exec('INSERT INTO schema_version (version) VALUES (51)');
  store.close();
}

/**
 * Reopen the store in the current temp dir.
 * @returns {void}
 */
function reopen() {
  store._setBasePath(tmpDir);
  store.init();
}

const bridgeStore = require('../lib/bridge-store');
const { DatabaseSync } = require('node:sqlite');
const T0 = '2026-10-09T00:00:00.000Z';
/** The tables that hold the queue and everything that points at one of its items. */
const QUEUE_TABLES = ['bridge_outbound', 'bridge_outbound_parts', 'bridge_outbound_leases', 'bridge_outbound_claims'];

/**
 * Every row of the queue's tables, every column, in a fixed order, with the
 * highest id the queue has issued (0 for a queue that never held an item,
 * whether or not SQLite has made its sequence row yet).
 * @param {object} db - An open database.
 * @returns {object}
 */
function queueSnapshot(db) {
  const rows = Object.fromEntries(QUEUE_TABLES.map((table) => [
    table, db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all().map((row) => ({ ...row }))
  ]));
  const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'bridge_outbound'").get();
  return { rows, sequence: sequence ? sequence.seq : 0 };
}

/**
 * Fill the queue through the bridge's own writers with an item in each state
 * a live queue holds: waiting, handed to the helper, delivered in two
 * messages, set aside, withdrawn, and one that existed and was removed.
 * @returns {void}
 */
function fillQueue() {
  const db = store.getDb();
  const notice = (name, type) => {
    const text = `notice ${name}`;
    return bridgeStore.outbound.enqueue({
      idemKey: `notify:${type}:${name}`, kind: 'notification', notifyType: type, sourceLabel: 'TangleClaw', text, digest: bridgeStore.digest(text), at: T0
    }).outboundId;
  };
  const delivered = notice('delivered', 'work-blocked');
  const setAside = notice('set-aside', 'operator-needed');
  const leased = notice('leased', 'fleet-idle');
  const removed = notice('removed', 'fleet-idle');
  const claim = bridgeStore.leases.claim({ nonce: 'v61-claim-nonce-0001', tokenId: 'bht_v61', limit: 3, at: T0 });
  assert.equal(claim.outcome, 'claimed');
  assert.deepEqual(claim.leases.map((l) => l.outboundId), [delivered, setAside, leased]);
  bridgeStore.transaction(() => {
    const told = bridgeStore.outbound.markDelivered(delivered, ['chat-msg-1', 'chat-msg-2'], { leaseId: claim.leases[0].leaseId, tokenId: 'bht_v61', at: T0 });
    assert.equal(told.outcome, 'delivered');
  });
  assert.equal(bridgeStore.outbound.block(setAside, 'rejected-by-chat', { at: T0 }), true);
  db.prepare('DELETE FROM bridge_outbound WHERE outbound_id = ?').run(removed);
  notice('waiting', 'work-blocked');
  const route = db.prepare(
    "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES (?, ?, 'a', 's', 'c', ?, 'accepted', ?, ?)"
  );
  route.run('rt_kept', 'ext-kept', 'a'.repeat(64), T0, T0);
  route.run('rt_withdrawn', 'ext-withdrawn', 'b'.repeat(64), T0, T0);
  assert.equal(bridgeStore.outbound.enqueueStatus('rt_kept', 'pending', { at: T0 }).created, true);
  bridgeStore.outbound.enqueue({
    idemKey: 'failure:rt_withdrawn', kind: 'failure', routeId: 'rt_withdrawn', sourceLabel: 'TangleClaw', text: 'could not deliver', digest: bridgeStore.digest('could not deliver'), at: T0
  });
  assert.equal(bridgeStore.outbound.withdrawForRoute('rt_withdrawn', { at: T0 }), 1);
  // The newest item is removed too, so the highest id ever issued is one no row holds.
  db.prepare('DELETE FROM bridge_outbound WHERE outbound_id = ?').run(notice('removed-last', 'fleet-idle'));
}

/**
 * Try to store a notification of a type, straight at the table.
 * @param {object} db - An open database.
 * @param {string} type - `notify_type` to try.
 * @returns {void}
 */
function insertType(db, type) {
  db.prepare(
    "INSERT INTO bridge_outbound (idem_key, kind, notify_type, source_label, text, digest, state, created_at, updated_at) VALUES (?, 'notification', ?, 'TangleClaw', 'x', ?, 'ready', ?, ?)"
  ).run(`notify:${type}:direct`, type, 'a'.repeat(64), T0, T0);
}

/** The real functions `testTmpRoot()` reads with, saved before any test stubs them. */
const REAL_FS = { statSync: fs.statSync, accessSync: fs.accessSync, statfsSync: fs.statfsSync };

describe('where this file keeps its stores (#3871)', () => {
  const MIB = 1024 * 1024;

  /**
   * The root chosen when `/dev/shm` exists, is writable and has this much free.
   * @param {object} t - The test context, which undoes the stubs.
   * @param {function(): object} statfs - Stands in for `fs.statfsSync`.
   * @returns {string}
   */
  function rootWhen(t, statfs) {
    // Node undoes stubs oldest first, so stubbing a method twice in one test
    // would leave the first stub in place for the rest of the file.
    t.mock.restoreAll();
    t.mock.method(fs, 'statSync', () => ({ isDirectory: () => true }));
    t.mock.method(fs, 'accessSync', () => {});
    t.mock.method(fs, 'statfsSync', statfs);
    return testTmpRoot();
  }

  it('uses /dev/shm down to the floor, an empty default container included', (t) => {
    assert.equal(rootWhen(t, () => ({ bavail: 32, bsize: MIB })), '/dev/shm');
    assert.equal(rootWhen(t, () => ({ bavail: 63, bsize: MIB })), '/dev/shm');
  });

  it('uses the ordinary temp folder when /dev/shm is nearly full or cannot say', (t) => {
    assert.equal(rootWhen(t, () => ({ bavail: 31, bsize: MIB })), os.tmpdir());
    assert.equal(rootWhen(t, () => { throw new Error('statfs refused'); }), os.tmpdir());
  });
});

describe('the tests below run on the real fs (#3871)', () => {
  // A leaked stub fails nothing else: it only moves every later store off
  // `/dev/shm` and back onto the slow disk #3794 avoided.
  it('no stub from the tests above is left in place', () => {
    for (const [name, real] of Object.entries(REAL_FS)) {
      assert.equal(fs[name], real, `fs.${name} is still a stub`);
    }
  });
});

describe('store: operator bridge schema (v52 to v54, #2031)', () => {
  afterEach(removeStores);

  it('a fresh install has every bridge object in its checked shape', () => {
    freshStore('fresh');
    // This file owns the bridge's exact number: v52 created its storage, v53
    // reshaped two tables, and v54 added the helper's fetch leases. The store
    // as a whole moves on without the bridge (v55 is the recovery state table),
    // so the store's version is held only to be no older than the bridge's.
    // v62 is the bridge's again: the outbound queue admits `lane-silent`. v63
    // is too: it admits `gateway-down` and `gateway-recovered`. v64 is too:
    // `bridge_routes` and `bridge_outbound` gain `surface_kind` (#2433). v65
    // is too: `bridge_config_circuit` gains `surface_kind` so an episode
    // opens per surface, not globally (#2433). v66 is too: `bridge_routes`
    // admits the `advisory-channel` surface, with its own CHECK and the
    // `bridge_questions`/`bridge_launches` trigger guards (#2817-A).
    // v67 is too: `bridge_outbound`'s reply CHECK admits a NULL
    // `released_generation` specifically for an advisory-channel reply
    // (#3444, Architect Ruling A683-3444-2).
    // v68 is too: advisory metering adds `bridge_advisory_ledger`,
    // `bridge_advisory_credits` and `bridge_advisory_overrides` (#3512),
    // purely additive, so no earlier table is rebuilt for it.
    assert.equal(bridgeSchema.BRIDGE_SCHEMA_VERSION, 68);
    assert.ok(store.CURRENT_SCHEMA_VERSION >= bridgeSchema.BRIDGE_SCHEMA_VERSION);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb()), []);
    const have = bridgeObjects();
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS) assert.ok(have.has(object.name), `missing ${object.name}`);
  });

  it('a v51 store migrates to the same shape a fresh install has', () => {
    freshStore('v51');
    const fresh = bridgeObjects();
    rewindToV51();

    reopen();
    assert.deepEqual([...bridgeObjects()], [...fresh]);
    const version = store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v;
    assert.equal(version, store.CURRENT_SCHEMA_VERSION);
  });

  it('leaves the Medusa exchange table exactly as it was', () => {
    freshStore('exchanges');
    const sql = () => store.getDb().prepare("SELECT sql FROM sqlite_master WHERE name = 'medusa_exchanges'").get().sql;
    const before = sql();
    rewindToV51();
    reopen();
    assert.equal(sql(), before);
    assert.ok(!/master-launch|sender_generation/.test(before));
  });

  /**
   * Turn the open store into one as schema v52 left it: the two tables v53
   * changed are put back in their v52 shape (no `status` kind, and a sent
   * message that did not record who it was sent to), and the stamp is 52.
   * @param {(db: object) => void} [populate] - Insert v52-era rows.
   * @returns {void}
   */
  function rewindToV52(populate) {
    const db = store.getDb();
    // First everything v54 added or reshaped, then what v53 did: a v52 store had neither.
    shapeAsV53(db);
    db.exec('DROP TABLE bridge_outbound');
    db.exec('DROP TABLE bridge_route_proofs');
    db.exec(`
      CREATE TABLE bridge_route_proofs (
        proof_id INTEGER PRIMARY KEY AUTOINCREMENT, route_id TEXT NOT NULL, direction TEXT NOT NULL, hub_id TEXT NOT NULL,
        exchange_id TEXT, in_reply_to_hub_id TEXT, sender_proof TEXT NOT NULL CHECK (sender_proof IN ('master-launch','gateway','launch')),
        master_generation INTEGER, sender_project_id INTEGER, sender_launch_id TEXT, recorded_at TEXT NOT NULL
      );
      CREATE TABLE bridge_outbound (
        outbound_id INTEGER PRIMARY KEY AUTOINCREMENT, idem_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('reply','notification','failure','candidate')), notify_type TEXT, route_id TEXT,
        candidate_id TEXT, hub_id TEXT CHECK (hub_id IS NULL OR length(hub_id) <= 128), source_label TEXT NOT NULL, text TEXT,
        digest TEXT NOT NULL, state TEXT NOT NULL, drop_code TEXT, attempts INTEGER NOT NULL DEFAULT 0, delivered_ref TEXT,
        released_generation INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, delivered_at TEXT
      );
    `);
    // Dropping a table takes its own indexes and triggers with it; put them back.
    restoreIndexesBeforeV54(db);
    if (populate) populate(db);
    db.exec('DELETE FROM schema_version WHERE version >= 53');
    db.exec('INSERT INTO schema_version (version) VALUES (52)');
    store.close();
  }

  it('upgrades a v52 store straight to the current schema: every reshaped table is rebuilt and keeps every row and id', () => {
    freshStore('v52');
    const fresh = bridgeObjects();
    const at = '2026-10-04T00:00:00.000Z';
    rewindToV52((db) => {
      const item = db.prepare(
        "INSERT INTO bridge_outbound (idem_key, kind, notify_type, source_label, text, digest, state, created_at, updated_at) VALUES (?, 'notification', 'fleet-idle', 'TangleClaw', ?, ?, 'ready', ?, ?)"
      );
      item.run('notify:fleet-idle:1', 'first', 'a'.repeat(64), at, at);
      item.run('notify:fleet-idle:2', 'kept', 'a'.repeat(64), at, at);
      // A row that existed and was removed: its id must never be issued again.
      item.run('notify:fleet-idle:3', 'gone', 'a'.repeat(64), at, at);
      db.exec("DELETE FROM bridge_outbound WHERE idem_key = 'notify:fleet-idle:3'");
      db.prepare(
        "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r1', 'ext-r1', 'a', 's', 'c', ?, 'accepted', ?, ?)"
      ).run('a'.repeat(64), at, at);
      db.prepare(
        "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, in_reply_to_hub_id, sender_proof, sender_project_id, sender_launch_id, recorded_at) VALUES ('r1', 'from-target', 'h9', 'h1', 'launch', 4, 'launch', ?)"
      ).run(at);
      const token = db.prepare('INSERT INTO bridge_helper_tokens (token_id, token_hash, status, created_by, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)');
      token.run('t-old', 'e'.repeat(64), 'revoked', 'operator', at, at);
      token.run('t-live', 'f'.repeat(64), 'active', 'operator', at, null);
      // What a v52 store looked like: none of what the two later versions added.
      const names = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'bridge_%' OR name LIKE 'idx_bridge_%'").all().map((r) => r.name);
      // A nickname the operator set before any record of who changed one existed.
      db.prepare("INSERT INTO bridge_aliases (alias, destination_kind, destination_project_id, created_by, created_at) VALUES ('ops', 'master', NULL, 'operator', ?)").run(at);
      const aliasSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'bridge_aliases'").get().sql;
      assert.ok(!/changed_by|confirmed_route_id|display|'master'\)\)/.test(aliasSql.replace("IN ('master','project')", '')), 'a v52 nickname row records only that the operator made it');
      assert.ok(!/question/.test(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'bridge_outbound'").get().sql), 'and a v52 item knows no question');
      for (const later of ['bridge_outbound_leases', 'bridge_outbound_claims', 'bridge_outbound_parts', 'bridge_route_reply_context', 'bridge_config_circuit', 'bridge_questions', 'bridge_launches', 'bridge_project_optouts']) {
        assert.ok(!names.includes(later), `${later} is not in a v52 store`);
      }
      const routesSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'bridge_routes'").get().sql;
      assert.ok(!routesSql.includes('outbound-correlation'));
    });
    const raw = new (require('node:sqlite').DatabaseSync)(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(raw.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 52);
    raw.close();

    reopen();
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    const after = store.getDb();
    assert.deepEqual(after.prepare('SELECT route_id, external_id, state, resolved_by FROM bridge_routes').all().map((r) => [r.route_id, r.external_id, r.state, r.resolved_by]),
      [['r1', 'ext-r1', 'accepted', null]], 'the route came through both rebuilds');
    assert.deepEqual(after.prepare('SELECT token_id, status FROM bridge_helper_tokens ORDER BY token_id').all().map((r) => [r.token_id, r.status]),
      [['t-live', 'active'], ['t-old', 'revoked']]);
    assert.deepEqual(after.prepare('SELECT state, block_code, attempts FROM bridge_outbound ORDER BY outbound_id').all().map((r) => [r.state, r.block_code, r.attempts]),
      [['ready', null, 0], ['ready', null, 0]], 'and each item has the columns v54 added, empty');
    assert.deepEqual(after.prepare('SELECT outbound_id, idem_key, text, question_id FROM bridge_outbound ORDER BY outbound_id').all().map((r) => [r.outbound_id, r.idem_key, r.text, r.question_id]),
      [[1, 'notify:fleet-idle:1', 'first', null], [2, 'notify:fleet-idle:2', 'kept', null]]);
    assert.deepEqual({ ...after.prepare('SELECT * FROM bridge_aliases').get() },
      { alias: 'ops', destination_kind: 'master', destination_project_id: null, created_by: 'operator', created_at: at, changed_by: null, changed_at: null, confirmed_route_id: null, display: null },
      'the nickname came through, saying nothing it did not record at the time');
    for (const added of ['bridge_questions', 'bridge_launches', 'bridge_project_optouts']) {
      assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${added}`).get().n, 0, `${added} exists, empty`);
    }
    assert.deepEqual(after.prepare('SELECT hub_id, in_reply_to_hub_id FROM bridge_route_proofs').all().map((r) => [r.hub_id, r.in_reply_to_hub_id]),
      [['h9', 'h1']]);
    const next = after.prepare(
      "INSERT INTO bridge_outbound (idem_key, kind, notify_type, source_label, text, digest, state, created_at, updated_at) VALUES ('notify:fleet-idle:4', 'notification', 'fleet-idle', 'TangleClaw', 'new', ?, 'ready', ?, ?)"
    ).run('a'.repeat(64), at, at);
    assert.equal(Number(next.lastInsertRowid), 4, 'the id of a removed row is not reused');
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_superseded'").get().n, 0);
    assert.equal(after.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
  });

  it('booting an upgraded store again changes nothing', () => {
    freshStore('reboot');
    rewindToV52();
    reopen();
    const once = [...bridgeObjects()];
    const stamps = () => store.getDb().prepare('SELECT version FROM schema_version ORDER BY version').all().map((r) => r.version);
    const stamped = stamps();
    store.close();
    reopen();
    store.close();
    reopen();
    assert.deepEqual([...bridgeObjects()], once);
    assert.deepEqual(stamps(), stamped);
    assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM bridge_audit_anchor').get().n, 1);
  });

  it('refuses a v52 store with a bridge table missing, and does not advance the stamp', () => {
    freshStore('half');
    rewindToV52();
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP TABLE bridge_nonces');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v52 store.*bridge_nonces/);
    store.close();
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 52);
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_superseded'").get().n, 0, 'nothing was set aside');
    check.close();
  });

  it('refuses a v52 store with a misshapen bridge table, and does not advance the stamp', () => {
    freshStore('malformed');
    rewindToV52();
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP TABLE bridge_outbound');
    raw.exec('CREATE TABLE bridge_outbound (outbound_id INTEGER PRIMARY KEY, hub_id TEXT UNIQUE, text TEXT)');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v52 store.*bridge_outbound/);
    store.close();
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 52);
    check.close();
  });

  it('is a superset of v52: everything a server from before v53 required still holds', () => {
    freshStore('superset');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, 52), []);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, 53), []);
    store.close();
    freshStore('superset-upgraded');
    rewindToV52();
    reopen();
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, 52), []);
  });

  /**
   * Put back the indexes and triggers a store had before v54: every one the
   * current schema declares, less those on tables v54 added.
   * @param {object} db - The open database.
   * @returns {void}
   */
  function restoreIndexesBeforeV54(db) {
    db.exec(bridgeIndexDdlBeforeSurfaceKind().split(/;\s*\n/)
      .filter((stmt) => !/bridge_outbound_(leases|claims|parts)|bridge_route_reply_context|bridge_config_circuit|bridge_questions|bridge_launches|bridge_project_optouts/.test(stmt)).join(';\n'));
    // And what those versions had that v54 retired, by the statement that made it.
    for (const object of bridgeSchema.RETIRED_SCHEMA_OBJECTS.filter((o) => o.retiredAt === 54)) db.exec(object.madeBy);
  }

  /**
   * Whether the open store has the conversation index v52 created.
   * @returns {boolean}
   */
  const hasConversationIndex = () => Boolean(store.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_bridge_routes_conversation'").get());

  it('v54 retires the conversation index v52 created: a fresh store, a v52 store and a v53 store all end without it, in one shape', () => {
    assert.deepEqual(bridgeSchema.RETIRED_SCHEMA_OBJECTS.map((o) => [o.type, o.name, o.madeAt, o.retiredAt]), [['index', 'idx_bridge_routes_conversation', 52, 54]]);
    assert.ok(!bridgeSchema.bridgeIndexDdl().includes('idx_bridge_routes_conversation'), 'a fresh store is never given it');
    freshStore('retired-fresh');
    assert.equal(hasConversationIndex(), false);
    const fresh = [...bridgeObjects()];
    store.close();

    for (const [label, rewind] of [['v52', rewindToV52], ['v53', rewindToV53]]) {
      freshStore(`retired-${label}`);
      let had = null;
      rewind((db) => {
        had = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_bridge_routes_conversation'").get());
        db.prepare(
          "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r1', 'ext-r1', 'a', 's', 'c', ?, 'accepted', ?, ?)"
        ).run('a'.repeat(64), '2026-10-04T00:00:00.000Z', '2026-10-04T00:00:00.000Z');
      });
      assert.equal(had, true, `precondition: a ${label} store has the index`);
      reopen();
      assert.equal(hasConversationIndex(), false, `${label}: the upgrade dropped it`);
      assert.deepEqual([...bridgeObjects()], fresh, `${label}: exactly the shape of a fresh store`);
      assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM bridge_routes').get().n, 1, `${label}: its routes are kept`);
      assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
      assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb()), []);
      // The version that made it still required nothing of it, and its own check still passes.
      assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, 52), []);
      store.close();
    }

    // At v54 its presence is a shape problem: a store that has it is refused, not quietly kept.
    freshStore('retired-present');
    store.getDb().exec(bridgeSchema.RETIRED_SCHEMA_OBJECTS[0].madeBy);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb()), ['index idx_bridge_routes_conversation was retired in v54 and is still present']);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, 53), [], 'and it was no problem before v54');
    assert.throws(() => bridgeSchema.verifyBridgeSchema(store.getDb()), /idx_bridge_routes_conversation was retired in v54 and is still present/);
    // A build from before v54 re-creates it at every boot. If one has run against
    // this store, the next boot of this build takes it away again and carries on.
    store.close();
    reopen();
    assert.equal(hasConversationIndex(), false);
    assert.deepEqual([...bridgeObjects()], fresh);
  });

  /**
   * Give the open store's bridge tables the shape schema v53 left them in:
   * none of the tables v54 added, a helper-token table without the
   * revoked-time check, no set-aside state on an item, and no resolution by a
   * posted message's record. Leaves the version stamp alone.
   * @param {object} db - The open database.
   * @returns {void}
   */
  function shapeAsV53(db) {
    db.exec('DROP TABLE bridge_outbound_leases');
    db.exec('DROP TABLE bridge_outbound_claims');
    db.exec('DROP TABLE bridge_outbound_parts');
    db.exec('DROP TABLE bridge_config_circuit');
    db.exec('DROP TABLE bridge_route_reply_context');
    db.exec('DROP TRIGGER bridge_routes_delete_reply_context');
    db.exec('DROP TABLE bridge_helper_tokens');
    db.exec('DROP TRIGGER bridge_outbound_delete_leases');
    // What v54 added for questions, consented launches and opt-outs.
    for (const table of ['bridge_launches', 'bridge_questions', 'bridge_project_optouts']) db.exec(`DROP TABLE ${table}`);
    db.exec(`
      CREATE TABLE bridge_helper_tokens (
        token_id    TEXT PRIMARY KEY CHECK (length(token_id) BETWEEN 1 AND 64),
        token_hash  TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
        status      TEXT NOT NULL CHECK (status IN ('active','revoked')),
        created_by  TEXT NOT NULL CHECK (created_by IN ('operator')),
        created_at  TEXT NOT NULL,
        revoked_at  TEXT
      );
      CREATE UNIQUE INDEX idx_bridge_helper_tokens_active ON bridge_helper_tokens(status) WHERE status = 'active';
    `);
    // The two v52 tables v54 reshapes, put back as v53 had them: no set-aside
    // state on an item, and no resolution by a posted message's record.
    const asV53 = {
      bridge_outbound: (sql) => sql.replace("'ready','blocked','delivered','dropped'", "'ready','delivered','dropped'")
        .replace(",'question'", '')
        .replace(/\n\s+OR \(kind = 'question'[^\n]*\n[^\n]*candidate_id IS NULL\)\n(\s+)\),\n[^\n]*A question names[^\n]*\n[^\n]*question_id IS NOT NULL\)\)/, '\n$1)')
        .split('\n').filter((line) => !/block_code|An item set aside|question_id/.test(line)).join('\n'),
      bridge_routes: (sql) => sql.replace("'outbound-correlation',", ''),
      // No record of who changed a nickname, or on which operator message.
      bridge_aliases: (sql) => sql.replace("('operator','master')", "('operator')")
        .replace(/,\n\s+CHECK \(\(changed_by IS NULL\) = \(changed_at IS NULL\)\),\n[^\n]*\n\s+CHECK \(changed_by IS NOT 'master' OR confirmed_route_id IS NOT NULL\)/, '')
        .split('\n').filter((line) => !/changed_by|changed_at|confirmed_route_id|display |Who last wrote|authorised it when|the operator typed it/.test(line)).join('\n')
    };
    for (const [table, reshape] of Object.entries(asV53)) {
      const now = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
      const was = reshape(now).replace('CREATE TABLE IF NOT EXISTS', 'CREATE TABLE');
      assert.notEqual(was, now, `${table} differs between v53 and v54`);
      assert.ok(!/'blocked'|block_code|outbound-correlation|question|changed_by|confirmed_route_id|display|'master'\)\),\n\s+created_at/.test(was), `${table} is back in its v53 shape`);
      db.exec(`DROP TABLE ${table}`);
      db.exec(was);
    }
    for (const trigger of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger' && (o.since || 52) > 53)) {
      db.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    }
    // Dropping a table takes its own indexes and triggers with it; put back those v53 had.
    restoreIndexesBeforeV54(db);
  }

  /**
   * Turn the open store into one as schema v53 left it. The stamp is 53.
   * @param {(db: object) => void} [populate] - Insert v53-era rows.
   * @returns {void}
   */
  function rewindToV53(populate) {
    const db = store.getDb();
    shapeAsV53(db);
    if (populate) populate(db);
    db.exec('DELETE FROM schema_version WHERE version >= 54');
    db.exec('INSERT INTO schema_version (version) VALUES (53)');
    store.close();
  }

  it('upgrades a v53 store: the lease table appears and the helper tokens keep their rows', () => {
    freshStore('v53');
    const fresh = bridgeObjects();
    const at = '2026-10-04T00:00:00.000Z';
    rewindToV53((db) => {
      const token = db.prepare('INSERT INTO bridge_helper_tokens (token_id, token_hash, status, created_by, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)');
      token.run('t-old', 'e'.repeat(64), 'revoked', 'operator', at, at);
      token.run('t-live', 'f'.repeat(64), 'active', 'operator', at, null);
    });
    reopen();
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    const db = store.getDb();
    assert.deepEqual(db.prepare('SELECT token_id, status FROM bridge_helper_tokens ORDER BY token_id').all().map((r) => [r.token_id, r.status]),
      [['t-live', 'active'], ['t-old', 'revoked']]);
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.throws(() => db.exec("UPDATE bridge_helper_tokens SET status = 'revoked' WHERE token_id = 't-live'"), /CHECK/,
      'a token can no longer be revoked without recording when');
  });

  it('refuses a v53 store whose rows the new check would not admit, and leaves the stamp at 53', () => {
    freshStore('v53-bad-row');
    rewindToV53((db) => {
      // Revoked, with no time recorded: a state the v53 table allowed.
      db.prepare("INSERT INTO bridge_helper_tokens (token_id, token_hash, status, created_by, created_at) VALUES ('t-bad', ?, 'revoked', 'operator', 'x')").run('e'.repeat(64));
    });
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /CHECK/);
    store.close();
    const { DatabaseSync } = require('node:sqlite');
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 53);
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_superseded'").get().n, 0, 'nothing was left set aside');
    assert.equal(check.prepare("SELECT status FROM bridge_helper_tokens WHERE token_id = 't-bad'").get().status, 'revoked', 'and its row is untouched');
    check.close();
  });

  it('refuses a v53 store that is not sound, before touching it', () => {
    freshStore('v53-unsound');
    rewindToV53();
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP INDEX idx_bridge_outbound_status');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v53 store.*idx_bridge_outbound_status/);
    store.close();
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 53);
    check.close();
  });

  it('v54 is a superset of v53 and of v52: what each earlier server required still holds', () => {
    freshStore('superset-54');
    for (const version of [52, 53, 54]) assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, version), [], `v${version}`);
    store.close();
    freshStore('superset-54-upgraded');
    rewindToV53();
    reopen();
    for (const version of [52, 53, 54]) assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, version), [], `v${version} after upgrade`);
  });

  it('a lease is fixed once issued, final once settled, one live per item, and goes with its item', () => {
    freshStore('leases');
    const db = store.getDb();
    const at = '2026-10-04T00:00:00.000Z';
    const later = '2026-10-04T00:02:00.000Z';
    db.prepare(
      "INSERT INTO bridge_outbound (idem_key, kind, notify_type, source_label, text, digest, state, created_at, updated_at) VALUES ('n:1', 'notification', 'fleet-idle', 'TangleClaw', 'x', ?, 'ready', ?, ?)"
    ).run('a'.repeat(64), at, at);
    const claim = 'claim-nonce-00000001';
    const lease = db.prepare(
      'INSERT INTO bridge_outbound_leases (lease_id, claim_nonce, outbound_id, item_digest, token_id, state, issued_at, expires_at) '
      + `VALUES (?, '${claim}', ?, ?, 't1', 'live', ?, ?)`
    );
    assert.throws(() => lease.run('lease-0000000000000008', 1, 'a'.repeat(64), at, later), /needs the claim/);
    db.prepare("INSERT INTO bridge_outbound_claims (claim_nonce, token_id, request_digest, claimed_at) VALUES (?, 't1', ?, ?)").run(claim, 'b'.repeat(64), at);
    assert.throws(() => db.exec("UPDATE bridge_outbound_claims SET token_id = 't2'"), /fixed once recorded/);
    assert.throws(() => lease.run('lease-0000000000000009', 99, 'a'.repeat(64), at, later), /needs its item/);
    assert.throws(() => lease.run('lease-0000000000000000', 1, 'a'.repeat(64), later, at), /CHECK/, 'it lapses after it is issued');
    lease.run('lease-0000000000000001', 1, 'a'.repeat(64), at, later);
    assert.throws(() => lease.run('lease-0000000000000002', 1, 'a'.repeat(64), at, later), /UNIQUE/, 'one live lease per item');
    assert.throws(() => db.exec("UPDATE bridge_outbound_leases SET token_id = 't2'"), /fixed once issued/);
    assert.throws(() => db.exec("UPDATE bridge_outbound_leases SET expires_at = '2027-01-01T00:00:00.000Z'"), /fixed once issued/);
    assert.throws(() => db.exec("UPDATE bridge_outbound_leases SET state = 'used'"), /CHECK/, 'settling records when');
    db.exec(`UPDATE bridge_outbound_leases SET state = 'used', settled_at = '${later}'`);
    assert.throws(() => db.exec(`UPDATE bridge_outbound_leases SET state = 'lapsed', settled_at = '${later}'`), /final once settled/);
    lease.run('lease-0000000000000003', 1, 'a'.repeat(64), at, later);
    db.exec('DELETE FROM bridge_outbound WHERE outbound_id = 1');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bridge_outbound_leases').get().n, 0);
  });

  it('admits one fixed status item per route, and only for a route', () => {
    freshStore('status');
    const db = store.getDb();
    const at = '2026-10-04T00:00:00.000Z';
    db.prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r1', 'ext-r1', 'a', 's', 'c', ?, 'accepted', ?, ?)"
    ).run('a'.repeat(64), at, at);
    const item = db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, route_id, released_generation, source_label, text, digest, state, created_at, updated_at) '
      + "VALUES (?, 'status', ?, ?, 'TangleClaw', 'x', ?, 'ready', ?, ?) ON CONFLICT(idem_key) DO NOTHING"
    );
    assert.equal(item.run('route:r1:pending', 'r1', null, 'a'.repeat(64), at, at).changes, 1);
    assert.equal(item.run('route:r1:pending', 'r1', null, 'a'.repeat(64), at, at).changes, 0, 'one per route');
    assert.throws(() => db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, route_id, source_label, text, digest, state, created_at, updated_at) '
      + "VALUES ('route:r1:another', 'status', 'r1', 'TangleClaw', 'x', ?, 'ready', ?, ?)"
    ).run('a'.repeat(64), at, at), /UNIQUE/, 'a second status item under another key is still refused');
    assert.throws(() => item.run('route:none:pending', null, null, 'a'.repeat(64), at, at), /CHECK/);
    assert.throws(() => item.run('route:r1:pending2', 'r1', 3, 'a'.repeat(64), at, at), /CHECK/, 'nobody released it: the server wrote it');
  });

  it('refuses to advance over a bridge table of the wrong shape', () => {
    freshStore('misshapen');
    rewindToV51();
    // An outbound table from the superseded design: no idempotency key of its
    // own, so nothing could tell two notifications apart.
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('CREATE TABLE bridge_outbound (outbound_id INTEGER PRIMARY KEY, hub_id TEXT UNIQUE, text TEXT)');
    raw.close();

    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /bridge_outbound/);
    store.close();
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    const version = check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v;
    check.close();
    assert.equal(version, 51);
  });

  it('refuses at startup when a bridge object goes missing after the migration', () => {
    freshStore('tampered');
    store.getDb().exec('DROP TRIGGER bridge_audit_append_only_delete');
    store.close();
    // The table DDL would quietly put a missing TABLE back; a store that lost
    // an index it rests on is the case only the startup check sees.
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP INDEX idx_bridge_route_proofs_hub');
    raw.exec('CREATE INDEX idx_bridge_route_proofs_hub ON bridge_route_proofs(hub_id)');
    raw.close();

    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /idx_bridge_route_proofs_hub/);
  });
});

describe('store: the outbound queue admits lane-silent (v62, #2262)', () => {

  afterEach(removeStores);

  /**
   * Turn the open store into one as schema v61 left it: the queue's table
   * without the fourth type in its CHECK, every row, id and index as it was.
   * The v61 table's SQL is the current table's with that type, and the two
   * v63 added after it, taken out of the list: the list is all that v62 and
   * v63 changed. The stamp is 61.
   * @param {() => void} [populate] - Fill the store first, through its own writers.
   * @returns {void}
   */
  function rewindToV61(populate) {
    const db = store.getDb();
    if (populate) populate();
    const before = queueSnapshot(db);
    const now = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_outbound'").get().sql;
    const was = now.replace(",'lane-silent','gateway-down','gateway-recovered'", '');
    assert.notEqual(was, now, 'the queue differs between v61 and v62');
    assert.ok(!/lane-silent/.test(was));
    assert.ok(!/gateway-down|gateway-recovered/.test(was), 'and a v61 queue knows nothing v63 added');
    db.exec('BEGIN');
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    db.exec('ALTER TABLE bridge_outbound RENAME TO bridge_outbound_v62');
    db.exec(was);
    db.exec('INSERT INTO bridge_outbound SELECT * FROM bridge_outbound_v62');
    if (before.sequence) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'bridge_outbound'").run(before.sequence);
    db.exec('DROP TABLE bridge_outbound_v62');
    db.exec(bridgeIndexDdlBeforeSurfaceKind());
    db.exec('DELETE FROM schema_version WHERE version >= 62');
    db.exec('INSERT INTO schema_version (version) VALUES (61)');
    db.exec('COMMIT');
    assert.deepEqual(queueSnapshot(db), before, 'reshaping the store as v61 changed no row');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db, null, 61), [], 'a sound v61 store');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db), [
      'table bridge_outbound in an unexpected shape',
      'trigger bridge_outbound_needs_parents in an unexpected shape',
      'no trigger bridge_outbound_update_needs_parents'
    ], 'and not yet a v62 one');
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 61);
    store.close();
  }

  it('a v61 queue refuses lane-silent, which is why the table has to be rebuilt', () => {
    freshStore('v61-refuses');
    rewindToV61();
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.throws(() => insertType(raw, 'lane-silent'), /CHECK/);
    raw.close();
  });

  it('upgrades a v61 store holding a live queue: every row, column, id and lease comes through, and the queue then admits lane-silent', () => {
    freshStore('v61-queue');
    const fresh = bridgeObjects();
    let before = null;
    rewindToV61(() => {
      fillQueue();
      before = queueSnapshot(store.getDb());
    });
    assert.deepEqual(before.rows.bridge_outbound.map((r) => [r.kind, r.notify_type, r.state]), [
      ['notification', 'work-blocked', 'delivered'], ['notification', 'operator-needed', 'blocked'], ['notification', 'fleet-idle', 'ready'],
      ['notification', 'work-blocked', 'ready'], ['status', null, 'ready'], ['failure', null, 'dropped']
    ], 'the queue held an item in each state before the upgrade');
    assert.equal(before.rows.bridge_outbound_parts.length, 2);
    assert.equal(before.rows.bridge_outbound_leases.length, 3);
    assert.ok(before.sequence > Math.max(...before.rows.bridge_outbound.map((r) => r.outbound_id)), 'and had issued an id no row holds any more');

    reopen();
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    assert.deepEqual(queueSnapshot(db), before, 'nothing in the queue changed');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_superseded'").get().n, 0);

    insertType(db, 'lane-silent');
    const stored = db.prepare("SELECT outbound_id, notify_type FROM bridge_outbound WHERE idem_key = 'notify:lane-silent:direct'").get();
    assert.equal(stored.notify_type, 'lane-silent');
    assert.equal(stored.outbound_id, before.sequence + 1, 'the id of the removed item is not reused');
    assert.throws(() => insertType(db, 'release-action-needed'), /CHECK/, 'a reserved type is still refused');

    // The rebuilt queue still works as a queue: the item that was waiting is
    // handed over and delivered, and removing an item takes its lease with it.
    const waiting = db.prepare("SELECT outbound_id FROM bridge_outbound WHERE idem_key = 'notify:work-blocked:waiting'").get().outbound_id;
    const later = '2026-10-09T01:00:00.000Z';
    const claim = bridgeStore.leases.claim({ nonce: 'v62-claim-nonce-0001', tokenId: 'bht_v61', limit: 20, at: later });
    const lease = claim.leases.find((l) => l.outboundId === waiting);
    assert.ok(lease, 'the waiting item is handed over');
    bridgeStore.transaction(() => {
      assert.equal(bridgeStore.outbound.markDelivered(waiting, ['chat-msg-3'], { leaseId: lease.leaseId, tokenId: 'bht_v61', at: later }).outcome, 'delivered');
    });
    db.prepare('DELETE FROM bridge_outbound WHERE outbound_id = ?').run(waiting);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bridge_outbound_leases WHERE outbound_id = ?').get(waiting).n, 0);
  });

  it('booting a v62 store again rebuilds nothing', () => {
    freshStore('v62-again');
    rewindToV61(fillQueue);
    reopen();
    const db = store.getDb();
    const once = [...bridgeObjects()];
    const queue = queueSnapshot(db);
    const rootpage = () => store.getDb().prepare("SELECT rootpage FROM sqlite_master WHERE name = 'bridge_outbound'").get().rootpage;
    const page = rootpage();
    const stamps = () => store.getDb().prepare('SELECT version FROM schema_version ORDER BY version').all().map((r) => r.version);
    const stamped = stamps();
    assert.deepEqual(bridgeSchema.upgradeBridgeTables(db, 62), [], 'a store already in the v62 shape has nothing to rebuild');
    store.close();
    reopen();
    assert.deepEqual([...bridgeObjects()], once);
    assert.deepEqual(queueSnapshot(store.getDb()), queue);
    assert.equal(rootpage(), page, 'the table is the same table, not a copy of it');
    assert.deepEqual(stamps(), stamped);
  });

  it('a fresh store admits lane-silent and refuses a reserved type', () => {
    freshStore('v62-fresh');
    const db = store.getDb();
    assert.ok(store.CURRENT_SCHEMA_VERSION >= 63);
    insertType(db, 'lane-silent');
    assert.throws(() => insertType(db, 'release-action-needed'), /CHECK/);
    assert.throws(() => insertType(db, 'certification-state-changed'), /CHECK/);
  });

  it('refuses a v61 store whose queue is not sound, before touching it, and leaves the stamp at 61', () => {
    freshStore('v61-unsound');
    rewindToV61(fillQueue);
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    const rows = raw.prepare('SELECT COUNT(*) AS n FROM bridge_outbound').get().n;
    raw.exec('DROP INDEX idx_bridge_outbound_status');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v61 store.*idx_bridge_outbound_status/);
    store.close();
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 61);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM bridge_outbound').get().n, rows);
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_superseded'").get().n, 0);
    check.close();
  });

  it('a v61 store with no bridge table at all gets its bridge storage whole, with nothing to carry over', () => {
    freshStore('v61-no-bridge');
    const fresh = bridgeObjects();
    const db = store.getDb();
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    for (const name of [...fresh.keys()].filter((n) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(n))) {
      db.exec(`DROP TABLE ${name}`);
    }
    assert.equal(bridgeSchema.hasBridgeTables(db), false);
    assert.equal(bridgeObjects().size, 0, 'nothing of the bridge is left');
    db.exec('DELETE FROM schema_version WHERE version >= 62');
    db.exec('INSERT INTO schema_version (version) VALUES (61)');
    store.close();

    reopen();
    assert.deepEqual([...bridgeObjects()], [...fresh]);
    assert.equal(store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    insertType(store.getDb(), 'lane-silent');
  });

  it('refuses a v61 store that has lost its queue table and kept the rest, and leaves the stamp at 61', () => {
    freshStore('v61-no-queue');
    rewindToV61();
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP TABLE bridge_outbound');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v61 store.*no table bridge_outbound/);
    store.close();
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 61);
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'bridge_outbound'").get().n, 0, 'and no empty queue was put in its place');
    check.close();
  });

  it('v62 is a superset of every earlier bridge shape: what a server from before it required still holds', () => {
    freshStore('superset-62');
    rewindToV61();
    reopen();
    for (const version of [52, 53, 54, 61, 62, 63]) assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, version), [], `v${version}`);
  });

  it('the schema names the six types the retention table gives a limit to', () => {
    assert.deepEqual([...bridgeSchema.NOTIFICATION_TYPES], ['operator-needed', 'work-blocked', 'fleet-idle', 'lane-silent', 'gateway-down', 'gateway-recovered']);
    assert.deepEqual(Object.keys(bridgeStore.EXPIRY_MS.notification).sort(), [...bridgeSchema.NOTIFICATION_TYPES].sort());
  });
});

describe('store: the outbound queue admits gateway-down and gateway-recovered (v63, #2272)', () => {
  const ADDED = ['gateway-down', 'gateway-recovered'];

  afterEach(removeStores);

  /**
   * Fill the queue as a v62 store could hold it: an item in each state a live
   * queue holds, a `lane-silent` notice, the type v62 itself admitted, and an
   * item of each kind the notices are not: a reply, a question and a candidate.
   * @returns {void}
   */
  function fillV62Queue() {
    fillQueue();
    const db = store.getDb();
    const text = 'notice lane-silent';
    bridgeStore.outbound.enqueue({
      idemKey: 'notify:lane-silent:nudge-fact:7', kind: 'notification', notifyType: 'lane-silent', sourceLabel: 'TangleClaw', text, digest: bridgeStore.digest(text), at: T0
    });
    const digest = 'c'.repeat(64);
    const forRoute = db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, route_id, question_id, source_label, text, digest, state, released_generation, created_at, updated_at) '
      + "VALUES (?, ?, 'rt_kept', ?, 'Project Master', 'x', ?, 'ready', 1, ?, ?)"
    );
    forRoute.run('route:rt_kept:answer', 'reply', null, digest, T0, T0);
    forRoute.run('route:rt_kept:ask:q1', 'question', 'q1', digest, T0, T0);
    const project = store.projects.create({ name: 'Candidate source', path: path.join(tmpDir, 'candidate-source') });
    db.prepare(
      'INSERT INTO bridge_candidates (candidate_id, idem_key, kind, source_project_id, source_launch_id, text, digest, state, created_at) '
      + "VALUES ('cd_v62', 'cand:v62', 'milestone', ?, 'launch-v62', 'x', ?, 'submitted', ?)"
    ).run(project.id, digest, T0);
    db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, candidate_id, source_label, text, digest, state, released_generation, created_at, updated_at) '
      + "VALUES ('candidate:cd_v62', 'candidate', 'cd_v62', 'Candidate source', 'x', ?, 'ready', 1, ?, ?)"
    ).run(digest, T0, T0);
  }

  /**
   * Turn the open store into one as schema v62 left it: the queue's table
   * with four types in its CHECK, every row, id and index as it was. The v62
   * table's SQL is the current table's with the two later types taken out of
   * the list, which is the only thing v63 changed. The stamp is 62.
   * @param {() => void} [populate] - Fill the store first, through its own writers.
   * @returns {void}
   */
  function rewindToV62(populate) {
    const db = store.getDb();
    if (populate) populate();
    const before = queueSnapshot(db);
    const now = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_outbound'").get().sql;
    const was = now.replace(",'gateway-down','gateway-recovered'", '');
    assert.notEqual(was, now, 'the queue differs between v62 and v63');
    assert.match(was, /notify_type IN \('operator-needed','work-blocked','fleet-idle','lane-silent'\)/, 'the v62 queue names exactly the four types v62 had');
    db.exec('BEGIN');
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    db.exec('ALTER TABLE bridge_outbound RENAME TO bridge_outbound_v63');
    db.exec(was);
    db.exec('INSERT INTO bridge_outbound SELECT * FROM bridge_outbound_v63');
    if (before.sequence) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'bridge_outbound'").run(before.sequence);
    db.exec('DROP TABLE bridge_outbound_v63');
    db.exec(bridgeIndexDdlBeforeSurfaceKind());
    db.exec('DELETE FROM schema_version WHERE version >= 63');
    db.exec('INSERT INTO schema_version (version) VALUES (62)');
    db.exec('COMMIT');
    assert.deepEqual(queueSnapshot(db), before, 'reshaping the store as v62 changed no row');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db, null, 62), [], 'a sound v62 store');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db), [
      'table bridge_outbound in an unexpected shape',
      'trigger bridge_outbound_needs_parents in an unexpected shape',
      'no trigger bridge_outbound_update_needs_parents'
    ], 'and not yet a v63 one');
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 62);
    store.close();
  }

  /**
   * What a refused store must still be: stamped 62, with the rows it had and nothing set aside.
   * @param {number|null} rows - How many queue rows it held, or null when it has no queue table.
   * @returns {void}
   */
  function assertUntouchedV62(rows) {
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 62);
    if (rows !== null) assert.equal(check.prepare('SELECT COUNT(*) AS n FROM bridge_outbound').get().n, rows);
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_superseded'").get().n, 0);
    check.close();
  }

  it('a v62 queue admits lane-silent and refuses both new types, which is why the table has to be rebuilt', () => {
    freshStore('v62-refuses');
    rewindToV62();
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    insertType(raw, 'lane-silent');
    for (const type of ADDED) assert.throws(() => insertType(raw, type), /CHECK/, type);
    raw.close();
  });

  it('upgrades a v62 store holding a live queue: every row, column, id and lease comes through, and the queue then admits both types', () => {
    freshStore('v62-queue');
    const fresh = bridgeObjects();
    let before = null;
    rewindToV62(() => {
      fillV62Queue();
      before = queueSnapshot(store.getDb());
    });
    assert.deepEqual(before.rows.bridge_outbound.map((r) => [r.kind, r.notify_type, r.state]), [
      ['notification', 'work-blocked', 'delivered'], ['notification', 'operator-needed', 'blocked'], ['notification', 'fleet-idle', 'ready'],
      ['notification', 'work-blocked', 'ready'], ['status', null, 'ready'], ['failure', null, 'dropped'], ['notification', 'lane-silent', 'ready'],
      ['reply', null, 'ready'], ['question', null, 'ready'], ['candidate', null, 'ready']
    ], 'the queue held an item in each state, one of the type v62 added, and one of every kind, before the upgrade');
    assert.deepEqual([...new Set(before.rows.bridge_outbound.map((r) => r.kind))].sort(), [...bridgeSchema.OUTBOUND_KINDS].sort(), 'every kind the queue knows');
    assert.equal(before.rows.bridge_outbound_parts.length, 2);
    assert.equal(before.rows.bridge_outbound_leases.length, 3);
    assert.ok(before.sequence > 0);

    reopen();
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.deepEqual(db.prepare('SELECT version FROM schema_version WHERE version >= 62 ORDER BY version').all().map((r) => r.version), [62, store.CURRENT_SCHEMA_VERSION]);
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    assert.deepEqual(queueSnapshot(db), before, 'nothing in the queue changed');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_superseded'").get().n, 0);

    insertType(db, 'gateway-down');
    insertType(db, 'gateway-recovered');
    const stored = db.prepare("SELECT outbound_id, notify_type FROM bridge_outbound WHERE idem_key LIKE 'notify:gateway-%:direct' ORDER BY outbound_id").all();
    assert.deepEqual(stored.map((r) => ({ ...r })), [
      { outbound_id: before.sequence + 1, notify_type: 'gateway-down' }, { outbound_id: before.sequence + 2, notify_type: 'gateway-recovered' }
    ], 'each is stored, under an id the queue had not issued');
    assert.throws(() => insertType(db, 'gateway-flapping'), /CHECK/, 'a type outside the list is still refused');
    assert.throws(() => insertType(db, 'release-action-needed'), /CHECK/, 'and so is a reserved one');

    // The rebuilt queue still works as a queue: what was waiting is handed over,
    // the lane-silent notice among it, and a new type goes through the writers.
    const later = '2026-10-09T01:00:00.000Z';
    const text = 'the helper has no connection';
    const made = bridgeStore.outbound.enqueue({
      idemKey: 'notify:gateway-down:outage:1', kind: 'notification', notifyType: 'gateway-down', sourceLabel: 'TangleClaw', text, digest: bridgeStore.digest(text), at: later
    }).outboundId;
    const claim = bridgeStore.leases.claim({ nonce: 'v63-claim-nonce-0001', tokenId: 'bht_v61', limit: 20, at: later });
    const silent = db.prepare("SELECT outbound_id FROM bridge_outbound WHERE idem_key = 'notify:lane-silent:nudge-fact:7'").get().outbound_id;
    assert.ok(claim.leases.some((l) => l.outboundId === silent), 'the lane-silent notice that came through is handed over');
    const lease = claim.leases.find((l) => l.outboundId === made);
    assert.ok(lease, 'and so is the new notice');
    bridgeStore.transaction(() => {
      assert.equal(bridgeStore.outbound.markDelivered(made, ['chat-msg-9'], { leaseId: lease.leaseId, tokenId: 'bht_v61', at: later }).outcome, 'delivered');
    });
  });

  it('booting a v63 store again rebuilds nothing', () => {
    freshStore('v63-again');
    rewindToV62(fillV62Queue);
    reopen();
    const db = store.getDb();
    const once = [...bridgeObjects()];
    const queue = queueSnapshot(db);
    const rootpage = () => store.getDb().prepare("SELECT rootpage FROM sqlite_master WHERE name = 'bridge_outbound'").get().rootpage;
    const page = rootpage();
    const stamps = () => store.getDb().prepare('SELECT version FROM schema_version ORDER BY version').all().map((r) => r.version);
    const stamped = stamps();
    assert.deepEqual(bridgeSchema.upgradeBridgeTables(db, 63), [], 'a store already in the v63 shape has nothing to rebuild');
    store.close();
    reopen();
    assert.deepEqual([...bridgeObjects()], once);
    assert.deepEqual(queueSnapshot(store.getDb()), queue);
    assert.equal(rootpage(), page, 'the table is the same table, not a copy of it');
    assert.deepEqual(stamps(), stamped);
  });

  it('a fresh store is at least v63 and admits both types', () => {
    freshStore('v63-fresh');
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    for (const type of ADDED) insertType(db, type);
    assert.throws(() => insertType(db, 'gateway-flapping'), /CHECK/);
  });

  it('refuses a v62 store whose queue is not sound, before touching it, and leaves the stamp at 62', () => {
    freshStore('v62-unsound');
    rewindToV62(fillV62Queue);
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    const rows = raw.prepare('SELECT COUNT(*) AS n FROM bridge_outbound').get().n;
    raw.exec('DROP INDEX idx_bridge_outbound_status');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v62 store.*idx_bridge_outbound_status/);
    store.close();
    assertUntouchedV62(rows);
  });

  it('refuses a v62 store whose queue is not the v62 shape, before touching it', () => {
    freshStore('v62-misshapen');
    rewindToV62(fillV62Queue);
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    const rows = raw.prepare('SELECT COUNT(*) AS n FROM bridge_outbound').get().n;
    // The queue as v61 had it: a store stamped 62 whose v62 step never took.
    const sql = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_outbound'").get().sql;
    raw.exec('PRAGMA foreign_keys = OFF');
    raw.exec('BEGIN');
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) raw.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    raw.exec('ALTER TABLE bridge_outbound RENAME TO bridge_outbound_was');
    raw.exec(sql.replace(",'lane-silent'", ''));
    raw.exec("INSERT INTO bridge_outbound SELECT * FROM bridge_outbound_was WHERE notify_type IS NOT 'lane-silent'");
    raw.exec('DROP TABLE bridge_outbound_was');
    raw.exec(bridgeIndexDdlBeforeSurfaceKind());
    raw.exec('COMMIT');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v62 store.*table bridge_outbound in an unexpected shape/);
    store.close();
    assertUntouchedV62(rows - 1);
  });

  it('refuses a v62 store with no bridge table at all: every start since v52 makes them, so this one lost them', () => {
    freshStore('v62-no-bridge');
    const db = store.getDb();
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    for (const name of [...bridgeObjects().keys()].filter((n) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(n))) {
      db.exec(`DROP TABLE ${name}`);
    }
    assert.equal(bridgeSchema.hasBridgeTables(db), false);
    db.exec('DELETE FROM schema_version WHERE version >= 63');
    db.exec('INSERT INTO schema_version (version) VALUES (62)');
    store.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v62 store.*no table bridge_outbound/);
    store.close();
    assertUntouchedV62(null);
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'bridge_%'").get().n, 0, 'and no empty bridge storage was put in its place');
    check.close();
  });

  it('refuses a v62 store that has lost its queue table and kept the rest, and leaves the stamp at 62', () => {
    freshStore('v62-no-queue');
    rewindToV62();
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP TABLE bridge_outbound');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v62 store.*no table bridge_outbound/);
    store.close();
    assertUntouchedV62(null);
  });

  it('v63 is a superset of every earlier bridge shape: what a server from before it required still holds', () => {
    freshStore('superset-63');
    rewindToV62();
    reopen();
    for (const version of [52, 53, 54, 61, 62, 63]) assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, version), [], `v${version}`);
  });
});

describe('store: a second pinned ingress surface, surface_kind (v64, #2433)', () => {
  afterEach(removeStores);

  /**
   * Turn the open store into one as schema v63 left it: `bridge_routes` and
   * `bridge_outbound` without `surface_kind`, every row, id and index as it
   * was. Each v63 table's SQL is the current table's with the `surface_kind`
   * column (and its CHECK) taken out, which is the only thing v64 changed.
   * The stamp is 63.
   * @param {() => void} [populate] - Fill the store first, through its own writers.
   * @returns {void}
   */
  function rewindToV63(populate) {
    const db = store.getDb();
    if (populate) populate();
    const beforeQueue = queueSnapshot(db);
    const strip = (sql) => sql.replace(/\s*surface_kind\s+TEXT\s+NOT NULL DEFAULT 'guild-channel' CHECK \(surface_kind IN \([^)]*\)\),\n/, '\n');
    // #2817-A added its own standalone CHECK naming surface_kind (barring an
    // advisory-channel route from a project destination) well after the
    // column itself -- strip it too, so a v63 rewind is free of every
    // surface_kind mention, not only the column definition v64 introduced.
    const stripAdvisoryCheck = (sql) => sql.replace(/,\n(\s*--[^\n]*\n)*\s*CHECK \(surface_kind <> 'advisory-channel'[^\n]*\)\n/, '\n');
    // #3444 widened the reply branch of bridge_outbound's own CHECK to also
    // mention surface_kind (admitting a NULL released_generation for an
    // advisory-channel reply) -- a v63 table, predating the surface_kind
    // column entirely, could not have that mention either; revert it to the
    // plain pre-#3444 shape before stripping the column itself below.
    const stripAdvisoryGenerationCheck = (sql) => sql.replace(
      "(kind = 'reply' AND route_id IS NOT NULL AND notify_type IS NULL AND candidate_id IS NULL\n          AND (released_generation IS NOT NULL OR surface_kind = 'advisory-channel'))",
      "(kind = 'reply' AND route_id IS NOT NULL AND released_generation IS NOT NULL\n          AND notify_type IS NULL AND candidate_id IS NULL)"
    );
    const routesWas = stripAdvisoryCheck(strip(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_routes'").get().sql));
    const outboundWas = strip(stripAdvisoryGenerationCheck(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_outbound'").get().sql));
    assert.ok(!/surface_kind/.test(routesWas) && !/surface_kind/.test(outboundWas), 'the v63 tables know nothing of the surface column');
    db.exec('BEGIN');
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    db.exec('ALTER TABLE bridge_routes RENAME TO bridge_routes_v64');
    db.exec(routesWas.replace('CREATE TABLE IF NOT EXISTS bridge_routes', 'CREATE TABLE bridge_routes'));
    const routeCols = db.prepare('PRAGMA table_info(bridge_routes)').all().map((c) => c.name);
    db.exec(`INSERT INTO bridge_routes (${routeCols.join(', ')}) SELECT ${routeCols.join(', ')} FROM bridge_routes_v64`);
    db.exec('DROP TABLE bridge_routes_v64');
    db.exec('ALTER TABLE bridge_outbound RENAME TO bridge_outbound_v64');
    db.exec(outboundWas.replace('CREATE TABLE IF NOT EXISTS bridge_outbound', 'CREATE TABLE bridge_outbound'));
    const outboundCols = db.prepare('PRAGMA table_info(bridge_outbound)').all().map((c) => c.name);
    db.exec(`INSERT INTO bridge_outbound (${outboundCols.join(', ')}) SELECT ${outboundCols.join(', ')} FROM bridge_outbound_v64`);
    if (beforeQueue.sequence) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'bridge_outbound'").run(beforeQueue.sequence);
    db.exec('DROP TABLE bridge_outbound_v64');
    db.exec(bridgeIndexDdlBeforeSurfaceKind());
    db.exec('DELETE FROM schema_version WHERE version >= 64');
    db.exec('INSERT INTO schema_version (version) VALUES (63)');
    db.exec('COMMIT');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db, null, 63), [], 'a sound v63 store');
    assert.ok(bridgeSchema.bridgeSchemaProblems(db).length > 0, 'and not yet a v64 one');
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 63);
    store.close();
  }

  it('upgrades a v63 store: both tables gain surface_kind, existing rows default to guild-channel, and an item inherits its route', () => {
    freshStore('v63-upgrade');
    const fresh = bridgeObjects();
    const at = '2026-10-27T00:00:00.000Z';
    rewindToV63(() => {
      store.getDb().prepare(
        "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r1', 'ext-r1', 'a', 's', 'c', ?, 'accepted', ?, ?)"
      ).run('a'.repeat(64), at, at);
      store.getDb().prepare(
        'INSERT INTO bridge_outbound (idem_key, kind, route_id, source_label, text, digest, state, created_at, updated_at) '
        + "VALUES ('route:r1:failure', 'failure', 'r1', 'TangleClaw', 'x', ?, 'ready', ?, ?)"
      ).run('a'.repeat(64), at, at);
    });
    reopen();
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    assert.equal(db.prepare("SELECT surface_kind FROM bridge_routes WHERE route_id = 'r1'").get().surface_kind, 'guild-channel', 'a pre-existing route reads guild-channel: the only surface there was');
    assert.equal(db.prepare("SELECT surface_kind FROM bridge_outbound WHERE idem_key = 'route:r1:failure'").get().surface_kind, 'guild-channel');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%_v64'").get().n, 0);

    // The rebuilt tables still work through the ordinary writers, and a DM
    // route's own outbound item inherits its surface rather than the default.
    const dm = bridgeStore.routes.accept({ routeId: 'r2', externalId: 'ext-r2', authorId: 'a', spaceId: 'dm-chan', channelId: 'dm-chan', surfaceKind: 'bot-dm', text: 'hi', digest: 'b'.repeat(64), at });
    assert.equal(dm.route.surfaceKind, 'bot-dm');
    const item = bridgeStore.outbound.enqueue({ idemKey: 'reply:r2', kind: 'reply', routeId: 'r2', releasedGeneration: 1, sourceLabel: 'TangleClaw', text: 'hi', digest: 'b'.repeat(64), at });
    assert.equal(item.surfaceKind, 'bot-dm');
  });

  it('booting a v64 store again rebuilds nothing', () => {
    freshStore('v64-again');
    rewindToV63();
    reopen();
    const once = [...bridgeObjects()];
    const rootpage = () => store.getDb().prepare("SELECT rootpage FROM sqlite_master WHERE name = 'bridge_routes'").get().rootpage;
    const page = rootpage();
    assert.deepEqual(bridgeSchema.upgradeBridgeTables(store.getDb(), 64), [], 'a store already in the v64 shape has nothing to rebuild');
    store.close();
    reopen();
    assert.deepEqual([...bridgeObjects()], once);
    assert.equal(rootpage(), page, 'the table is the same table, not a copy of it');
  });

  it('a fresh store defaults every route and outbound item to guild-channel and admits bot-dm', () => {
    freshStore('v64-fresh');
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.deepEqual([...bridgeSchema.SURFACE_KINDS], ['guild-channel', 'bot-dm', 'advisory-channel']);
    assert.throws(() => db.prepare(
      'INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, surface_kind, body_digest, state, created_at, updated_at) '
      + "VALUES ('rx', 'ext-x', 'a', 's', 'c', 'carrier-pigeon', ?, 'accepted', 'x', 'x')"
    ).run('a'.repeat(64)), /CHECK/, 'a surface outside the list is refused');
  });

  it('refuses a v63 store that is not sound, before touching it', () => {
    freshStore('v63-unsound');
    rewindToV63();
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP INDEX idx_bridge_outbound_status');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v63 store.*idx_bridge_outbound_status/);
    store.close();
    const check = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    assert.equal(check.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 63);
    check.close();
  });
});

describe('store: the configuration circuit opens per surface, not globally (v65, #2433)', () => {
  afterEach(removeStores);

  /**
   * Turn the open store into one as schema v64 left it: `bridge_config_circuit`
   * without `surface_kind` and its index unscoped by it, every row and id as
   * it was. The stamp is 64.
   * @param {() => void} [populate] - Fill the store first, through its own writers.
   * @returns {void}
   */
  function rewindToV64(populate) {
    const db = store.getDb();
    if (populate) populate();
    const was = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_config_circuit'").get().sql
      .replace(/\s*surface_kind\s+TEXT\s+NOT NULL DEFAULT 'guild-channel' CHECK \(surface_kind IN \([^)]*\)\),\n/, '\n');
    assert.ok(!/surface_kind/.test(was), 'the v64 table knows nothing of the surface column');
    db.exec('BEGIN');
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    db.exec('ALTER TABLE bridge_config_circuit RENAME TO bridge_config_circuit_v65');
    db.exec(was.replace('CREATE TABLE IF NOT EXISTS bridge_config_circuit', 'CREATE TABLE bridge_config_circuit'));
    db.exec('DROP INDEX IF EXISTS idx_bridge_config_circuit_open');
    db.exec("CREATE UNIQUE INDEX idx_bridge_config_circuit_open ON bridge_config_circuit((closed_at IS NULL)) WHERE closed_at IS NULL");
    const cols = db.prepare('PRAGMA table_info(bridge_config_circuit)').all().map((c) => c.name);
    db.exec(`INSERT INTO bridge_config_circuit (${cols.join(', ')}) SELECT ${cols.join(', ')} FROM bridge_config_circuit_v65`);
    db.exec('DROP TABLE bridge_config_circuit_v65');
    db.exec(bridgeSchema.bridgeIndexDdl());
    db.exec('DELETE FROM schema_version WHERE version >= 65');
    db.exec('INSERT INTO schema_version (version) VALUES (64)');
    db.exec('COMMIT');
    assert.ok(bridgeSchema.bridgeSchemaProblems(db).length > 0, 'not yet a v65 store');
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 64);
    store.close();
  }

  it('upgrades a v64 store: the circuit table gains surface_kind, an existing open episode reads guild-channel', () => {
    freshStore('v64-upgrade');
    const fresh = bridgeObjects();
    const at = '2026-10-27T00:00:00.000Z';
    rewindToV64(() => {
      store.getDb().prepare(
        "INSERT INTO bridge_config_circuit (reason, outbound_id, opened_at) VALUES ('chat-channel-missing', 1, ?)"
      ).run(at);
    });
    reopen();
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    assert.equal(db.prepare("SELECT surface_kind FROM bridge_config_circuit WHERE closed_at IS NULL").get().surface_kind, 'guild-channel');
    assert.equal(bridgeStore.circuit.open('guild-channel').reason, 'chat-channel-missing');
    assert.equal(bridgeStore.circuit.open('bot-dm'), null, 'no episode is open for a surface that never had one');
  });

  it('booting a v65 store again rebuilds nothing', () => {
    freshStore('v65-again');
    rewindToV64();
    reopen();
    const once = [...bridgeObjects()];
    assert.deepEqual(bridgeSchema.upgradeBridgeTables(store.getDb(), 65), [], 'a store already in the v65 shape has nothing to rebuild');
  });

  it('a fresh store allows one open episode per surface, not one globally', () => {
    freshStore('v65-fresh');
    const db = store.getDb();
    const at = '2026-10-27T00:00:00.000Z';
    db.prepare(
      'INSERT INTO bridge_config_circuit (reason, outbound_id, opened_at, surface_kind) VALUES (?, 1, ?, ?)'
    ).run('chat-channel-missing', at, 'guild-channel');
    // A second episode on the SAME surface is refused: one at a time per surface.
    assert.throws(() => db.prepare(
      'INSERT INTO bridge_config_circuit (reason, outbound_id, opened_at, surface_kind) VALUES (?, 2, ?, ?)'
    ).run('chat-permission-denied', at, 'guild-channel'), /UNIQUE/);
    // A DIFFERENT surface opens its own episode freely -- this is the whole point of #2433.
    db.prepare(
      'INSERT INTO bridge_config_circuit (reason, outbound_id, opened_at, surface_kind) VALUES (?, 3, ?, ?)'
    ).run('chat-channel-missing', at, 'bot-dm');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bridge_config_circuit WHERE closed_at IS NULL").get().n, 2, 'both stay open at once');
    assert.equal(bridgeStore.circuit.open('guild-channel').outboundId, 1);
    assert.equal(bridgeStore.circuit.open('bot-dm').outboundId, 3);
  });
});

describe('store: a third pinned ingress surface, advisory-channel (v66, #2817-A)', () => {
  afterEach(removeStores);

  /**
   * Turn the open store into one as schema v65 left it: `bridge_routes`
   * without its advisory-destination CHECK and the two advisory-channel
   * triggers absent, with `advisory-channel` itself not yet a legal
   * `surface_kind` value (the column, CHECK-restricted to `guild-channel`/
   * `bot-dm`, already existed from v64 -- only the NEW standalone CHECK and
   * the two triggers are v66's own addition). Every row, id and index as it
   * was. The stamp is 65.
   * @param {() => void} [populate] - Fill the store first, through its own writers.
   * @returns {void}
   */
  function rewindToV65(populate) {
    const db = store.getDb();
    if (populate) populate();
    const strip = (sql) => sql
      .replace(/\s*surface_kind\s+TEXT\s+NOT NULL DEFAULT 'guild-channel' CHECK \(surface_kind IN \([^)]*\)\),\n/,
        "\n      surface_kind             TEXT    NOT NULL DEFAULT 'guild-channel' CHECK (surface_kind IN ('guild-channel', 'bot-dm')),\n")
      .replace(/,\n(\s*--[^\n]*\n)*\s*CHECK \(surface_kind <> 'advisory-channel'[^\n]*\)\n/, '\n');
    const routesWas = strip(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_routes'").get().sql);
    assert.ok(!/advisory-channel/.test(routesWas), 'the v65 table knows nothing of the advisory-channel surface');
    db.exec('BEGIN');
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    db.exec('ALTER TABLE bridge_routes RENAME TO bridge_routes_v66');
    db.exec(routesWas.replace('CREATE TABLE IF NOT EXISTS bridge_routes', 'CREATE TABLE bridge_routes'));
    const routeCols = db.prepare('PRAGMA table_info(bridge_routes)').all().map((c) => c.name);
    db.exec(`INSERT INTO bridge_routes (${routeCols.join(', ')}) SELECT ${routeCols.join(', ')} FROM bridge_routes_v66`);
    db.exec('DROP TABLE bridge_routes_v66');
    // bridgeIndexDdl() carries every trigger's DDL too (not just indexes), so
    // this recreates the two new v66 triggers along with the rest -- fine:
    // both are `since: 66`, so bridgeSchemaProblems(db, null, 65) is blind to
    // their presence or absence either way (mirrors rewindToV63/rewindToV64,
    // which recreate the full trigger set the same way).
    db.exec(bridgeSchema.bridgeIndexDdl());
    // schema_version tracks the STORE's own global counter, not
    // BRIDGE_SCHEMA_VERSION -- the two diverged once non-bridge migrations
    // landed between the bridge's last bump and this one, so the stamp here
    // is "every global migration through the one before mine", not "65".
    // Pinned to the exact migration (77 -> 78 is this v66 bridge migration),
    // the same way rewindToV63/rewindToV64 pin 63/64 -- `CURRENT_SCHEMA_VERSION
    // - 1` drifted the moment a LATER car bumped the global counter further
    // (v79, #1713), silently skipping 77 -> 78 on `reopen()` (I-Gate R3).
    const priorGlobalVersion = 77;
    db.exec(`DELETE FROM schema_version WHERE version >= 78`);
    db.exec(`INSERT INTO schema_version (version) VALUES (${priorGlobalVersion})`);
    db.exec('COMMIT');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db, null, 65), [], 'a sound v65 store');
    assert.ok(bridgeSchema.bridgeSchemaProblems(db).length > 0, 'and not yet a v66 one');
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, priorGlobalVersion);
    store.close();
  }

  it('upgrades a v65 store: bridge_routes gains the advisory-destination CHECK and the two advisory triggers, every row carried over', () => {
    freshStore('v65-upgrade');
    const fresh = bridgeObjects();
    const at = '2026-11-03T00:00:00.000Z';
    rewindToV65(() => {
      store.getDb().prepare(
        "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r1', 'ext-r1', 'a', 's', 'c', ?, 'accepted', ?, ?)"
      ).run('a'.repeat(64), at, at);
    });
    reopen();
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    assert.equal(db.prepare("SELECT surface_kind FROM bridge_routes WHERE route_id = 'r1'").get().surface_kind, 'guild-channel');
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, surface_kind, state, resolved_by, destination_kind, destination_project_id, created_at, updated_at) "
      + "VALUES ('r2', 'ext-r2', 'a', 's', 'c', ?, 'advisory-channel', 'accepted', 'default', 'project', 9, ?, ?)"
    ).run('b'.repeat(64), at, at), /CHECK/, 'the upgraded store enforces the new constraint immediately');
  });

  it('booting a v66 store again rebuilds nothing', () => {
    freshStore('v66-again');
    rewindToV65();
    reopen();
    assert.deepEqual(bridgeSchema.upgradeBridgeTables(store.getDb(), 66), [], 'a store already in the v66 shape has nothing to rebuild');
  });

  it('refuses a v65 store that is not sound, before touching it', () => {
    freshStore('v65-unsound');
    rewindToV65();
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.exec('DROP INDEX idx_bridge_outbound_status');
    raw.close();
    store._setBasePath(tmpDir);
    assert.throws(() => store.init(), /not a sound v65 store.*idx_bridge_outbound_status/);
  });
});

describe('store: advisory-channel replies may omit released_generation (v67, #3444, Architect Ruling A683-3444-2)', () => {
  afterEach(removeStores);

  /**
   * Turn the open store into one as schema v66 left it: `bridge_outbound`'s
   * reply CHECK requires `released_generation` unconditionally, whatever the
   * surface, every row, id and sequence as it was. The stamp is 85 (the
   * prior GLOBAL migration, pinned explicitly for the same reason the v66
   * advisory-channel describe block above pins 77 rather than computing it
   * from `CURRENT_SCHEMA_VERSION`).
   * @param {() => void} [populate] - Fill the store first, through its own writers.
   * @returns {void}
   */
  function rewindToV66(populate) {
    const db = store.getDb();
    if (populate) populate();
    const before = queueSnapshot(db);
    const now = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bridge_outbound'").get().sql;
    const was = now.replace(
      "(kind = 'reply' AND route_id IS NOT NULL AND notify_type IS NULL AND candidate_id IS NULL\n          AND (released_generation IS NOT NULL OR surface_kind = 'advisory-channel'))",
      "(kind = 'reply' AND route_id IS NOT NULL AND released_generation IS NOT NULL\n          AND notify_type IS NULL AND candidate_id IS NULL)"
    );
    assert.notEqual(was, now, 'the queue differs between v66 and v67');
    assert.ok(!/released_generation IS NOT NULL OR surface_kind/.test(was), 'a v66 queue knows nothing of the advisory exception');
    db.exec('BEGIN');
    for (const object of bridgeSchema.BRIDGE_SCHEMA_OBJECTS.filter((o) => o.type === 'trigger')) db.exec(`DROP TRIGGER IF EXISTS ${object.name}`);
    db.exec('ALTER TABLE bridge_outbound RENAME TO bridge_outbound_v67');
    db.exec(was.replace('CREATE TABLE IF NOT EXISTS bridge_outbound', 'CREATE TABLE bridge_outbound'));
    db.exec('INSERT INTO bridge_outbound SELECT * FROM bridge_outbound_v67');
    if (before.sequence) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'bridge_outbound'").run(before.sequence);
    db.exec('DROP TABLE bridge_outbound_v67');
    db.exec(bridgeSchema.bridgeIndexDdl());
    const priorGlobalVersion = 85;
    db.exec('DELETE FROM schema_version WHERE version >= 86');
    db.exec(`INSERT INTO schema_version (version) VALUES (${priorGlobalVersion})`);
    db.exec('COMMIT');
    assert.deepEqual(queueSnapshot(db), before, 'reshaping the store as v66 changed no row');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db, null, 66), [], 'a sound v66 store');
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db), ['table bridge_outbound in an unexpected shape'], 'and not yet a v67 one');
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, priorGlobalVersion);
    store.close();
  }

  /**
   * An ordinary (non-advisory) route and reply, with a real generation --
   * the shape a v66 store already fully supported.
   * @returns {void}
   */
  function fillOrdinaryReply() {
    const db = store.getDb();
    db.prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r1', 'ext-r1', 'a', 's', 'c', ?, 'accepted', ?, ?)"
    ).run('a'.repeat(64), T0, T0);
    bridgeStore.outbound.enqueue({
      idemKey: 'route:r1:answer', kind: 'reply', routeId: 'r1', sourceLabel: 'Project Master', text: 'hi',
      digest: bridgeStore.digest('hi'), releasedGeneration: 1, at: T0
    });
  }

  it('a v66 queue requires released_generation for every reply, whatever the surface -- which is why the table has to be rebuilt', () => {
    freshStore('v66-refuses');
    rewindToV66();
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    raw.prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, surface_kind, state, created_at, updated_at) "
      + "VALUES ('r-adv', 'ext-r-adv', 'a', 's', 'c', ?, 'advisory-channel', 'awaiting-master', ?, ?)"
    ).run('b'.repeat(64), T0, T0);
    assert.throws(() => raw.prepare(
      "INSERT INTO bridge_outbound (idem_key, kind, route_id, surface_kind, source_label, text, digest, state, released_generation, created_at, updated_at) "
      + "VALUES ('route:r-adv:answer', 'reply', 'r-adv', 'advisory-channel', 'Morpheus Advisor', 'hi', ?, 'ready', NULL, ?, ?)"
    ).run('c'.repeat(64), T0, T0), /CHECK/, 'even an advisory-channel reply needed a real generation before v67');
    raw.close();
  });

  it('upgrades a v66 store: bridge_outbound gains the advisory-channel exception, every row and the sequence carried over', () => {
    freshStore('v66-upgrade');
    const fresh = bridgeObjects();
    let before = null;
    rewindToV66(() => {
      fillOrdinaryReply();
      before = queueSnapshot(store.getDb());
    });
    reopen();
    const db = store.getDb();
    assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, store.CURRENT_SCHEMA_VERSION);
    assert.deepEqual([...bridgeObjects()], [...fresh], 'the upgraded store has exactly the shape of a fresh one');
    assert.deepEqual(queueSnapshot(db), before, 'the old, ordinary reply and its real generation are unchanged');
    assert.equal(
      db.prepare("SELECT released_generation FROM bridge_outbound WHERE idem_key = 'route:r1:answer'").get().released_generation, 1,
      'old normal replies retain their real generation'
    );
  });

  it('once upgraded, an advisory-channel reply may omit released_generation; an ordinary one still may not', () => {
    freshStore('v67-fresh');
    const db = store.getDb();
    db.prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, surface_kind, state, created_at, updated_at) "
      + "VALUES ('r-adv', 'ext-r-adv', 'a', 's', 'c', ?, 'advisory-channel', 'awaiting-master', ?, ?)"
    ).run('a'.repeat(64), T0, T0);
    db.prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r-ord', 'ext-r-ord', 'a', 's', 'c', ?, 'accepted', ?, ?)"
    ).run('b'.repeat(64), T0, T0);
    bridgeStore.outbound.enqueue({
      idemKey: 'route:r-adv:answer', kind: 'reply', routeId: 'r-adv', sourceLabel: 'Morpheus Advisor', text: 'hi',
      digest: bridgeStore.digest('hi'), releasedGeneration: null, at: T0
    });
    assert.equal(
      db.prepare("SELECT released_generation FROM bridge_outbound WHERE idem_key = 'route:r-adv:answer'").get().released_generation, null,
      'the advisory reply carries no generation -- it never had one to name'
    );
    assert.throws(() => bridgeStore.outbound.enqueue({
      idemKey: 'route:r-ord:answer', kind: 'reply', routeId: 'r-ord', sourceLabel: 'Project Master', text: 'hi',
      digest: bridgeStore.digest('hi'), releasedGeneration: null, at: T0
    }), /CHECK/, 'an ordinary reply still needs a real generation');
  });

  it('booting a v67 store again rebuilds nothing', () => {
    freshStore('v67-again');
    rewindToV66(fillOrdinaryReply);
    reopen();
    assert.deepEqual(bridgeSchema.upgradeBridgeTables(store.getDb(), 67), [], 'a store already in the v67 shape has nothing to rebuild');
  });

  it('rebuilds the legacy v67 parent trigger to bind outbound surface_kind', () => {
    freshStore('v67-parent-trigger');
    const db = store.getDb();
    db.exec('DROP TRIGGER bridge_outbound_needs_parents');
    const legacy = bridgeIndexDdlBeforeSurfaceKind().split(/;\s*\n/)
      .find((statement) => /CREATE TRIGGER IF NOT EXISTS bridge_outbound_needs_parents/.test(statement));
    db.exec(`${legacy};`);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db, ['trigger'], 67),
      ['trigger bridge_outbound_needs_parents in an unexpected shape']);
    store.close();

    reopen();
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), ['trigger'], 67), []);
  });

  it('refuses rather than replacing an unrecognized malformed same-named parent trigger', () => {
    freshStore('v67-malformed-parent-trigger');
    const db = store.getDb();
    db.exec('DROP TRIGGER bridge_outbound_needs_parents');
    db.exec(`CREATE TRIGGER bridge_outbound_needs_parents
      BEFORE INSERT ON bridge_outbound
      WHEN NEW.route_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'malformed replacement must survive'); END;`);
    store.close();

    assert.throws(() => reopen(), /trigger bridge_outbound_needs_parents in an unexpected shape/);
    const raw = new DatabaseSync(path.join(tmpDir, 'tangleclaw.db'));
    const sql = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'bridge_outbound_needs_parents'").get().sql;
    assert.match(sql, /malformed replacement must survive/);
    assert.doesNotMatch(sql, /matching surface_kind/);
    raw.close();
  });
});

describe('store: advisory metering storage (bridge v68, #3512)', () => {
  afterEach(removeStores);

  const V68 = ['bridge_advisory_ledger', 'bridge_advisory_credits', 'bridge_advisory_overrides',
    'idx_bridge_advisory_ledger_author_day', 'bridge_advisory_ledger_append_only'];

  /**
   * Turn the open store into one as bridge v67 left it: everything v68 added
   * taken away, every other object and row as it was. v68 rebuilds nothing,
   * so there is no global stamp to rewind -- the next boot simply creates
   * what is missing, the way every boot does.
   * @returns {void}
   */
  function rewindToV67() {
    const db = store.getDb();
    db.exec('DROP TRIGGER IF EXISTS bridge_advisory_ledger_append_only');
    db.exec('DROP INDEX IF EXISTS idx_bridge_advisory_ledger_author_day');
    for (const table of ['bridge_advisory_ledger', 'bridge_advisory_credits', 'bridge_advisory_overrides']) db.exec(`DROP TABLE ${table}`);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(db, null, 67), [], 'a sound v67 store');
    assert.ok(bridgeSchema.bridgeSchemaProblems(db).length > 0, 'and not yet a v68 one');
  }

  it('a v67 store gains the advisory tables on its next boot, every existing row untouched', () => {
    freshStore('v67-advisory');
    const at = '2026-12-02T00:00:00.000Z';
    store.getDb().prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES ('r1', 'ext-r1', 'a', 's', 'c', ?, 'accepted', ?, ?)"
    ).run('a'.repeat(64), at, at);
    const fresh = bridgeObjects();
    rewindToV67();
    const before = store.getDb().prepare('SELECT * FROM bridge_routes ORDER BY route_id').all();
    store.close();

    reopen();
    assert.deepEqual([...bridgeObjects()], [...fresh], 'exactly the shape a fresh install has');
    assert.deepEqual(store.getDb().prepare('SELECT * FROM bridge_routes ORDER BY route_id').all(), before);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb()), []);
    const version = store.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get().v;
    assert.equal(version, store.CURRENT_SCHEMA_VERSION, 'no global migration was needed or run');

    // Boot again, and again: nothing moves, metering rows included.
    bridgeStore.advisoryMetering.grant('p', 5, { at: '2026-12-02T00:00:00.000Z' });
    bridgeStore.advisoryMetering.record({
      authorId: 'p', routeId: 'r1', day: '2026-12-02', inputTokens: 3, outputTokens: 4, estimated: true, credits: 1,
      bonusDebited: 1, funding: 'bonus', mode: 'prompt', model: null, costUsd: null, at: '2026-12-02T00:00:01.000Z'
    });
    const settled = (db) => JSON.stringify([
      [...bridgeObjects()],
      ['bridge_routes', 'bridge_advisory_ledger', 'bridge_advisory_credits', 'bridge_advisory_overrides']
        .map((t) => db.prepare(`SELECT * FROM ${t}`).all()),
      db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v
    ]);
    const once = settled(store.getDb());
    for (let i = 0; i < 2; i++) {
      store.close();
      reopen();
      assert.equal(settled(store.getDb()), once, `boot ${i + 2} changed nothing`);
    }
  });

  it('a build from before v68 still accepts a v68 store: the new tables are invisible to its shape check', () => {
    freshStore('v68-older-build');
    for (const name of V68) assert.ok(bridgeObjects().has(name), name);
    assert.deepEqual(bridgeSchema.bridgeSchemaProblems(store.getDb(), null, 67), []);
  });

  it('keeps the ledger append-only, a prepaid debit only on a prepaid turn and never over its cost, and a balance never below zero', () => {
    freshStore('v68-checks');
    const db = store.getDb();
    const at = '2026-12-02T00:00:00.000Z';
    const insert = db.prepare(
      'INSERT INTO bridge_advisory_ledger (author_id, usage_day, prompts_used, input_tokens, output_tokens, tokens_estimated, credits_burned, '
      + 'bonus_debited, funding, metering_mode, created_at) VALUES (?, ?, 1, 1, 1, 1, ?, ?, ?, ?, ?)'
    );
    insert.run('p', '2026-12-02', 2, 2, 'bonus', 'prompt', at);
    assert.throws(() => db.exec("UPDATE bridge_advisory_ledger SET credits_burned = 0"), /append-only/);
    assert.throws(() => insert.run('p', '2026-12-02', 2, 1, 'free', 'prompt', at), /CHECK/, 'a debit on a free turn');
    assert.throws(() => insert.run('p', '2026-12-02', 1, 2, 'bonus', 'prompt', at), /CHECK/, 'a debit over the turn\'s cost');
    assert.throws(() => insert.run('p', '2026-12-02', 1, 0, 'gift', 'prompt', at), /CHECK/, 'an unknown funding');
    assert.throws(() => insert.run('p', '2026-12-02', 1, 0, 'free', 'per-word', at), /CHECK/, 'an unknown mode');
    assert.throws(() => db.prepare("INSERT INTO bridge_advisory_credits (author_id, bonus_credits, granted_total, updated_at) VALUES ('p', -1, 0, ?)").run(at), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO bridge_advisory_overrides (author_id, duration, set_at, expires_at) VALUES ('p', '1h', ?, ?)").run(at, at), /CHECK/,
      'an override that ends when it starts');
    assert.throws(() => db.prepare("INSERT INTO bridge_advisory_overrides (author_id, duration, set_at, expires_at) VALUES ('p', '3h', ?, ?)").run(at, '2026-12-03T00:00:00.000Z'), /CHECK/);
  });

  it('records a prepaid turn and its debit together, and refuses a debit the balance cannot cover without writing the row', () => {
    freshStore('v68-record');
    const entry = {
      authorId: 'p', routeId: null, day: '2026-12-02', inputTokens: 1, outputTokens: 1, estimated: true,
      credits: 2, bonusDebited: 2, funding: 'bonus', mode: 'prompt', model: null, costUsd: null, at: '2026-12-02T00:00:00.000Z'
    };
    bridgeStore.advisoryMetering.grant('p', 1, { at: entry.at });
    assert.throws(() => bridgeStore.advisoryMetering.record(entry), /cannot cover/);
    assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM bridge_advisory_ledger').get().n, 0, 'no row without its debit');
    assert.equal(bridgeStore.advisoryMetering.balance('p'), 1, 'and no debit without its row');
    bridgeStore.advisoryMetering.record({ ...entry, bonusDebited: 1 });
    assert.equal(bridgeStore.advisoryMetering.balance('p'), 0);
  });
});

describe('store: operator bridge constraints (#2031)', () => {
  afterEach(removeStores);

  const at = '2026-10-04T00:00:00.000Z';
  const digest = 'a'.repeat(64);

  it('keeps the audit append-only', () => {
    freshStore('audit');
    const db = store.getDb();
    db.prepare(
      "INSERT INTO bridge_audit (op, request_id, actor, proof, outcome, at) VALUES ('close', 'req-00000001', 'operator', 'operator', 'applied', ?)"
    ).run(at);
    assert.throws(() => db.exec("UPDATE bridge_audit SET outcome = 'changed'"), /append-only/);
    assert.throws(() => db.exec('DELETE FROM bridge_audit'), /append-only/);
  });

  it('refuses an audit row for Master that names no generation', () => {
    freshStore('audit-gen');
    assert.throws(() => store.getDb().prepare(
      "INSERT INTO bridge_audit (op, actor, proof, outcome, at) VALUES ('close', 'master', 'master-launch', 'applied', ?)"
    ).run(at), /CHECK/);
  });

  it('allows one live Master generation and one active helper token', () => {
    freshStore('single');
    const db = store.getDb();
    const mint = db.prepare('INSERT INTO bridge_master_credentials (generation, credential_hash, status, minted_at) VALUES (?, ?, ?, ?)');
    const revoked = db.prepare("INSERT INTO bridge_master_credentials (generation, credential_hash, status, minted_at, revoked_at) VALUES (?, ?, 'revoked', ?, ?)");
    mint.run(1, 'b'.repeat(64), 'active', at);
    assert.throws(() => mint.run(2, 'c'.repeat(64), 'active', at), /UNIQUE/);
    assert.throws(() => mint.run(2, 'c'.repeat(64), 'pending', at), /UNIQUE/, 'pending and active are one slot');
    revoked.run(2, 'c'.repeat(64), at, at);
    assert.throws(() => mint.run(3, 'f'.repeat(64), 'revoked', at), /CHECK/, 'a revoked generation records when');

    const token = db.prepare("INSERT INTO bridge_helper_tokens (token_id, token_hash, status, created_by, created_at) VALUES (?, ?, 'active', 'operator', ?)");
    token.run('t1', 'd'.repeat(64), at);
    assert.throws(() => token.run('t2', 'e'.repeat(64), at), /UNIQUE/);
  });

  it('gives every outbound item its own idempotency key and no synthetic Hub id', () => {
    freshStore('outbound');
    const db = store.getDb();
    const insert = db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, notify_type, source_label, text, digest, state, created_at, updated_at) '
      + "VALUES (?, 'notification', ?, 'TangleClaw', 'x', ?, 'ready', ?, ?) ON CONFLICT(idem_key) DO NOTHING"
    );
    assert.equal(insert.run('notify:fleet-idle:1', 'fleet-idle', digest, at, at).changes, 1);
    assert.equal(insert.run('notify:fleet-idle:1', 'fleet-idle', digest, at, at).changes, 0);
    assert.equal(insert.run('notify:fleet-idle:2', 'fleet-idle', digest, at, at).changes, 1);
    const rows = db.prepare('SELECT hub_id FROM bridge_outbound').all();
    assert.deepEqual(rows.map((r) => r.hub_id), [null, null]);
    // A reserved notification type has no producer yet and is not storable.
    assert.throws(() => insert.run('notify:x:1', 'release-action-needed', digest, at, at), /CHECK/);
  });

  /**
   * Insert a bare route row.
   * @param {string} id - Route id.
   * @returns {void}
   */
  function route(id) {
    store.getDb().prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, state, created_at, updated_at) VALUES (?, ?, 'a', 's', 'c', ?, 'accepted', ?, ?)"
    ).run(id, `ext-${id}`, digest, at, at);
  }

  it('refuses a reply that was not released by a Master generation', () => {
    freshStore('reply');
    route('r1');
    assert.throws(() => store.getDb().prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, route_id, source_label, text, digest, state, created_at, updated_at) '
      + "VALUES ('route:r1:answer', 'reply', 'r1', 'Master', 'x', ?, 'ready', ?, ?)"
    ).run(digest, at, at), /CHECK/);
  });

  it('refuses a reply proof that does not name its launch, project and the message it answers', () => {
    freshStore('proof');
    const db = store.getDb();
    route('r1');
    route('r2');
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, recorded_at) VALUES ('r1', 'from-target', 'h2', 'launch', ?)"
    ).run(at), /CHECK/);
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, recorded_at) VALUES ('r1', 'to-target', 'h1', 'master-launch', ?)"
    ).run(at), /CHECK/);
    db.prepare(
      "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, master_generation, target_project_id, target_workspace_id, target_session_id, target_launch_id, recorded_at) VALUES ('r1', 'to-target', 'h1', 'master-launch', 3, 9, 'ws', 5, 'launch', ?)"
    ).run(at);
    // A message the bridge sent must say exactly who it went to.
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, recorded_at) VALUES ('r1', 'to-target', 'h3', 'gateway', ?)"
    ).run(at), /CHECK/);
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, target_workspace_id, target_session_id, target_launch_id, recorded_at) VALUES ('r1', 'to-target', 'h4', 'gateway', 'ws', 5, 'launch', ?)"
    ).run(at), /CHECK/, 'the project is part of who it went to');
    // A proof is never changed afterwards.
    assert.throws(() => db.exec("UPDATE bridge_route_proofs SET target_session_id = 6"), /immutable/);
    // One Hub message belongs to one route.
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, master_generation, target_project_id, target_workspace_id, target_session_id, target_launch_id, recorded_at) VALUES ('r2', 'to-target', 'h1', 'master-launch', 3, 9, 'ws', 5, 'launch', ?)"
    ).run(at), /UNIQUE/);
  });

  it('refuses a child row whose parent does not exist', () => {
    freshStore('orphans');
    const db = store.getDb();
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_route_bodies (route_id, role, text, digest, created_at) VALUES ('none', 'inbound', 'x', ?, ?)"
    ).run(digest, at), /needs its route/);
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, master_generation, recorded_at) VALUES ('none', 'to-target', 'h9', 'master-launch', 1, ?)"
    ).run(at), /needs its route/);
    assert.throws(() => db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, route_id, source_label, text, digest, state, created_at, updated_at) '
      + "VALUES ('route:none:failure', 'failure', 'none', 'TangleClaw', 'x', ?, 'ready', ?, ?)"
    ).run(digest, at, at), /needs its route or candidate/);
    assert.throws(() => db.prepare(
      'INSERT INTO bridge_candidates (candidate_id, idem_key, kind, source_project_id, source_launch_id, text, digest, state, created_at) '
      + "VALUES ('c1', 'cand:1', 'milestone', 424242, 'launch', 'x', ?, 'submitted', ?)"
    ).run(digest, at), /needs its source project/);
    assert.throws(() => db.prepare(
      "INSERT INTO bridge_candidate_receipts (candidate_id, receipt_kind, receipt_id, receipt_digest) VALUES ('none', 'workload', 'w1', ?)"
    ).run(digest), /needs its candidate/);
  });

  it('binds an outbound row surface_kind to the route it names', () => {
    freshStore('outbound-route-surface');
    const db = store.getDb();
    db.prepare(
      "INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, surface_kind, state, version, created_at, updated_at) "
      + "VALUES ('r-surface','e-surface','a','s','c', ?, 'guild-channel', 'awaiting-master', 1, ?, ?)"
    ).run(digest, at, at);

    const insert = db.prepare(
      "INSERT INTO bridge_outbound (idem_key, kind, route_id, surface_kind, source_label, text, digest, state, released_generation, created_at, updated_at) "
      + "VALUES (?, 'reply', 'r-surface', ?, 'Project Master', 'reply', ?, 'ready', ?, ?, ?)"
    );
    assert.throws(
      () => insert.run('route:r-surface:spoofed', 'advisory-channel', digest, null, at, at),
      /matching surface_kind/,
      'an ordinary route cannot be made advisory by its outbound row'
    );
    insert.run('route:r-surface:matching', 'guild-channel', digest, 1, at, at);
    assert.equal(db.prepare("SELECT surface_kind FROM bridge_outbound WHERE idem_key = 'route:r-surface:matching'").get().surface_kind,
      'guild-channel');
    assert.throws(
      () => db.prepare(
        "UPDATE bridge_outbound SET surface_kind = 'advisory-channel', released_generation = NULL WHERE idem_key = 'route:r-surface:matching'"
      ).run(),
      /matching surface_kind/,
      'an insert-valid row cannot be made advisory later to evade generation binding'
    );
    const unchanged = db.prepare(
      "SELECT surface_kind, released_generation FROM bridge_outbound WHERE idem_key = 'route:r-surface:matching'"
    ).get();
    assert.equal(unchanged.surface_kind, 'guild-channel');
    assert.equal(unchanged.released_generation, 1);
  });

  it('binds a candidate to its receipts by id and digest, immutably', () => {
    freshStore('receipts');
    const db = store.getDb();
    const project = store.projects.create({ name: 'p', path: path.join(tmpDir, 'p') });
    db.prepare(
      'INSERT INTO bridge_candidates (candidate_id, idem_key, kind, source_project_id, source_launch_id, text, digest, state, created_at) '
      + "VALUES ('c1', 'cand:1', 'milestone', ?, 'launch', 'x', ?, 'submitted', ?)"
    ).run(project.id, digest, at);
    const bind = db.prepare('INSERT INTO bridge_candidate_receipts (candidate_id, receipt_kind, receipt_id, receipt_digest) VALUES (?, ?, ?, ?)');
    bind.run('c1', 'workload', 'w1', digest);
    assert.throws(() => bind.run('c1', 'workload', 'w1', 'b'.repeat(64)), /UNIQUE|PRIMARY/);
    assert.throws(() => db.exec("UPDATE bridge_candidate_receipts SET receipt_digest = 'x'"), /immutable/);
    db.exec("DELETE FROM bridge_candidates WHERE candidate_id = 'c1'");
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bridge_candidate_receipts').get().n, 0);
  });

  it('removing a route removes its bodies, proofs and outbound items', () => {
    freshStore('cascade');
    const db = store.getDb();
    route('r1');
    db.prepare("INSERT INTO bridge_route_bodies (route_id, role, text, digest, created_at) VALUES ('r1', 'inbound', 'x', ?, ?)").run(digest, at);
    db.prepare("INSERT INTO bridge_route_proofs (route_id, direction, hub_id, sender_proof, master_generation, target_project_id, target_workspace_id, target_session_id, target_launch_id, recorded_at) VALUES ('r1', 'to-target', 'h1', 'master-launch', 1, 9, 'ws', 5, 'launch', ?)").run(at);
    db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, route_id, source_label, text, digest, state, created_at, updated_at) '
      + "VALUES ('route:r1:failure', 'failure', 'r1', 'TangleClaw', 'x', ?, 'ready', ?, ?)"
    ).run(digest, at, at);
    db.exec("DELETE FROM bridge_routes WHERE route_id = 'r1'");
    for (const table of ['bridge_route_bodies', 'bridge_route_proofs', 'bridge_outbound']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
    }
  });

  describe('questions, consented launches, nicknames and opt-outs (v54)', () => {
    const later = '2026-10-04T01:00:00.000Z';
    const refuses = (fn, why, what) => assert.throws(fn, why, what);
    /** A question on a route, as the store would write it. */
    const ask = (id, routeId, over = {}) => {
      const q = { purpose: 'clarify', target: null, state: 'open', adopted: null, adoptedFor: null, settled: null, ...over };
      store.getDb().prepare(
        'INSERT INTO bridge_questions (question_id, route_id, purpose, target_project_id, state, asked_generation, asked_at, expires_at, adopted_route_id, adopted_for, settled_at) '
        + 'VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)'
      ).run(id, routeId, q.purpose, q.target, q.state, at, later, q.adopted, q.adoptedFor, q.settled);
    };
    const settle = (id, state, adopted, adoptedFor) => store.getDb().prepare(
      'UPDATE bridge_questions SET state = ?, adopted_route_id = ?, adopted_for = ?, settled_at = ? WHERE question_id = ?'
    ).run(state, adopted, adoptedFor, later, id);
    /** A consented launch row. */
    const launch = (routeId, questionId, consentRoute, over = {}) => {
      const l = { project: 7, state: 'queued', session: null, launchId: null, started: null, failure: null, startedAt: null, settled: null, ...over };
      return store.getDb().prepare(
        'INSERT INTO bridge_launches (route_id, question_id, consent_route_id, project_id, master_generation, state, session_id, launch_id, started_session, failure_code, requested_at, started_at, settled_at) '
        + 'VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(routeId, questionId, consentRoute, l.project, l.state, l.session, l.launchId, l.started, l.failure, at, l.startedAt, l.settled);
    };
    /** A held route with an adopted consent to launch project 7, answered by `consentRoute`. */
    const consented = (n) => {
      route(`held${n}`);
      route(`yes${n}`);
      ask(`q${n}`, `held${n}`, { purpose: 'launch', target: 7 });
      settle(`q${n}`, 'adopted', `yes${n}`, 'launch');
      return [`held${n}`, `q${n}`, `yes${n}`];
    };

    it('a question belongs to a route, is one at a time, and says what it is for', () => {
      freshStore('questions');
      refuses(() => ask('q0', 'no-such-route'), /needs its route/);
      route('r1');
      ask('q1', 'r1');
      refuses(() => ask('q2', 'r1'), /UNIQUE/, 'one open question per held inbound');
      refuses(() => ask('q3', 'r1', { purpose: 'launch', state: 'cancelled', settled: later }), /CHECK/, 'consent to launch names its project');
      refuses(() => ask('q4', 'r1', { target: 7, state: 'cancelled', settled: later }), /CHECK/, 'and a clarifying question names none');
      refuses(() => ask('q5', 'r1', { purpose: 'guess', state: 'cancelled', settled: later }), /CHECK/);
      refuses(() => ask('q6', 'r1', { state: 'cancelled' }), /CHECK/, 'a settled question says when');
      refuses(() => ask('q7', 'r1', { state: 'adopted', settled: later }), /CHECK/, 'an adopted question names the reply it was adopted on');
      refuses(() => ask('q8', 'r1', { state: 'expired', settled: later, adopted: 'r1', adoptedFor: 'route' }), /CHECK/, 'and no other ending names one');
      refuses(() => ask('q9', 'r1', { state: 'declined', settled: later, adopted: 'r1', adoptedFor: 'route' }), /CHECK/, 'a declined question was adopted for nothing but the decline');
      refuses(() => store.getDb().prepare("INSERT INTO bridge_questions (question_id, route_id, purpose, state, asked_generation, asked_at, expires_at, settled_at) VALUES ('q10', 'r1', 'clarify', 'cancelled', 1, ?, ?, ?)").run(later, at, later), /CHECK/, 'it expires after it is asked');
    });

    it('a question is settled once, one operator reply settles one question, and nothing else about it changes', () => {
      freshStore('questions-fixed');
      for (const id of ['r1', 'r2', 'yes']) route(id);
      ask('q1', 'r1');
      ask('q2', 'r2');
      const db = store.getDb();
      refuses(() => db.prepare("UPDATE bridge_questions SET expires_at = '2027-01-01T00:00:00.000Z' WHERE question_id = 'q1'").run(), /settled once and is otherwise fixed/, 'a question cannot be kept open longer');
      refuses(() => db.prepare("UPDATE bridge_questions SET purpose = 'launch', target_project_id = 7 WHERE question_id = 'q1'").run(), /otherwise fixed/, 'nor become a question about something else');
      refuses(() => db.prepare("UPDATE bridge_questions SET route_id = 'r2' WHERE question_id = 'q1'").run(), /otherwise fixed|UNIQUE/);
      refuses(() => settle('q1', 'adopted', 'yes', null), /CHECK/, 'a reply is adopted for something, and the row says what');
      refuses(() => settle('q1', 'cancelled', null, 'route'), /CHECK/, 'and nothing is adopted without a reply');
      settle('q1', 'adopted', 'yes', 'route');
      refuses(() => settle('q2', 'adopted', 'yes', 'route'), /UNIQUE/, 'the same reply cannot be adopted for a second question');
      refuses(() => settle('q1', 'declined', 'yes', 'decline'), /settled once/, 'an adopted question is not then declined');
      refuses(() => db.prepare("UPDATE bridge_questions SET state = 'open', adopted_route_id = NULL, adopted_for = NULL, settled_at = NULL WHERE question_id = 'q1'").run(), /settled once/, 'nor opened again');
      settle('q2', 'expired', null, null);
      ask('q3', 'r2');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bridge_questions WHERE route_id = 'r2'").get().n, 2, 'a route may be asked again once its question has ended');
    });

    it('only a question item names a question, and its posted parts and its replies carry the name', () => {
      freshStore('question-items');
      route('r1');
      const db = store.getDb();
      const item = (key, kind, questionId, generation) => db.prepare(
        "INSERT INTO bridge_outbound (idem_key, kind, route_id, question_id, source_label, text, digest, state, released_generation, created_at, updated_at) VALUES (?, ?, 'r1', ?, 'Project Master', 'x', ?, 'ready', ?, ?, ?)"
      ).run(key, kind, questionId, digest, generation, at, at);
      const made = item('route:r1:ask:q1', 'question', 'q1', 1);
      refuses(() => item('route:r1:ask:none', 'question', null, 1), /CHECK/, 'a question item names its question');
      refuses(() => item('route:r1:ask:nobody', 'question', 'q1', null), /CHECK/, 'and the Master generation that asked');
      refuses(() => item('route:r1:answer', 'reply', 'q1', 1), /CHECK/, 'an answer is not a question');
      refuses(() => item('route:r1:failure', 'failure', 'q1', null), /CHECK/);
      db.prepare("INSERT INTO bridge_outbound_parts (part_external_id, outbound_id, part_index, part_count, kind, route_id, question_id, delivered_at) VALUES ('d1', ?, 0, 1, 'question', 'r1', 'q1', ?)").run(Number(made.lastInsertRowid), at);
      route('reply');
      db.prepare("INSERT INTO bridge_route_reply_context (route_id, replied_external_id, canonical_external_id, outbound_id, part_index, part_count, kind, replied_route_id, question_id, created_at) VALUES ('reply', 'd1', 'd1', ?, 0, 1, 'question', 'r1', 'q1', ?)").run(Number(made.lastInsertRowid), at);
      assert.equal(db.prepare("SELECT question_id FROM bridge_route_reply_context WHERE route_id = 'reply'").get().question_id, 'q1');
    });

    it('a launch needs an adopted consent for exactly that route, project and reply', () => {
      freshStore('launch-consent');
      const [held, q, yes] = consented(1);
      refuses(() => launch(held, q, yes, { project: 8 }), /needs an adopted launch consent/, 'consent for one project launches no other');
      refuses(() => launch('yes1', q, yes), /needs an adopted launch consent/, 'nor for another route');
      refuses(() => launch(held, q, held), /needs an adopted launch consent/, 'nor on a reply that was not the one adopted');
      refuses(() => launch(held, 'no-such-question', yes), /needs an adopted launch consent/);
      // A question still open, a clarifying one, and one adopted for something else: none is consent to launch.
      route('h2'); route('y2');
      ask('open', 'h2', { purpose: 'launch', target: 7 });
      refuses(() => launch('h2', 'open', 'y2'), /needs an adopted launch consent/, 'an unanswered question launches nothing');
      settle('open', 'declined', 'y2', 'decline');
      refuses(() => launch('h2', 'open', 'y2'), /needs an adopted launch consent/, 'a declined one launches nothing');
      route('h3'); route('y3');
      ask('clar', 'h3');
      settle('clar', 'adopted', 'y3', 'route');
      refuses(() => launch('h3', 'clar', 'y3'), /needs an adopted launch consent/, 'an answered clarification is not consent to launch');
      assert.equal(Number(launch(held, q, yes).changes), 1, 'the consent itself is accepted');
      refuses(() => launch(held, q, yes), /UNIQUE/, 'once');
    });

    it('one launch is in flight on the install, each state says what it must, and a settled launch is final', () => {
      freshStore('launch-states');
      const a = consented(1);
      const b = consented(2);
      const db = store.getDb();
      launch(...a);
      launch(...b);
      const start = (routeId, session) => db.prepare(
        "UPDATE bridge_launches SET state = 'waiting-ready', session_id = ?, launch_id = ?, started_session = 1, started_at = ? WHERE route_id = ?"
      ).run(session, `launch-${session}`, later, routeId);
      refuses(() => db.prepare("UPDATE bridge_launches SET state = 'waiting-ready', started_at = ? WHERE route_id = ?").run(later, a[0]), /CHECK/, 'a launch in flight names the session it waits for');
      start(a[0], 41);
      refuses(() => start(b[0], 42), /UNIQUE/, 'a second launch waits its turn');
      assert.deepEqual(db.prepare('SELECT route_id, state FROM bridge_launches ORDER BY launch_seq').all().map((r) => [r.route_id, r.state]), [[a[0], 'waiting-ready'], [b[0], 'queued']], 'in the order consent was adopted');
      refuses(() => db.prepare("UPDATE bridge_launches SET project_id = 8 WHERE route_id = ?").run(a[0]), /a consent is fixed/, 'what was consented to does not change');
      refuses(() => db.prepare("UPDATE bridge_launches SET state = 'failed', settled_at = ? WHERE route_id = ?").run(later, a[0]), /CHECK/, 'a failure says why');
      refuses(() => db.prepare("UPDATE bridge_launches SET state = 'dispatched' WHERE route_id = ?").run(a[0]), /CHECK/, 'an ending says when');
      db.prepare("UPDATE bridge_launches SET state = 'failed', failure_code = 'ready-timeout', settled_at = ? WHERE route_id = ?").run(later, a[0]);
      refuses(() => db.prepare("UPDATE bridge_launches SET state = 'dispatched' WHERE route_id = ?").run(a[0]), /a settled launch is final/, 'a failed launch is not later called dispatched');
      start(b[0], 42);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bridge_launches WHERE state = 'waiting-ready'").get().n, 1, 'the next one takes its turn once the first has ended');
      db.prepare("UPDATE bridge_launches SET state = 'abandoned', settled_at = ? WHERE route_id = ?").run(later, b[0]);
      refuses(() => launch(...a), /UNIQUE/, 'and a consent is never used for a second launch, even after the first ended');
    });

    it('removing a route removes its questions and its launches', () => {
      freshStore('question-cascade');
      const [held] = consented(1);
      launch(held, 'q1', 'yes1');
      const db = store.getDb();
      db.exec(`DELETE FROM bridge_routes WHERE route_id = '${held}'`);
      for (const table of ['bridge_questions', 'bridge_launches']) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
    });

    it('a nickname the Master stores names the operator message behind it, and an opt-out is the operator\'s alone', () => {
      freshStore('nickname-record');
      const db = store.getDb();
      const nick = (alias, by, changedAt, routeId) => db.prepare(
        "INSERT INTO bridge_aliases (alias, destination_kind, destination_project_id, created_by, created_at, changed_by, changed_at, confirmed_route_id, display) VALUES (?, 'master', NULL, ?, ?, ?, ?, ?, ?)"
      ).run(alias, by || 'operator', at, by, changedAt, routeId, alias.toUpperCase());
      refuses(() => nick('a', 'master', at, null), /CHECK/, 'the Master stores a nickname only with an operator message behind it');
      refuses(() => nick('b', 'operator', null, null), /CHECK/, 'who changed it and when go together');
      refuses(() => nick('c', 'session', at, 'r1'), /CHECK/);
      nick('d', 'master', at, 'r1');
      nick('e', 'operator', at, null);
      assert.deepEqual(db.prepare('SELECT alias, changed_by, confirmed_route_id, display FROM bridge_aliases ORDER BY alias').all().map((r) => [r.alias, r.changed_by, r.confirmed_route_id, r.display]), [['d', 'master', 'r1', 'D'], ['e', 'operator', null, 'E']]);
      db.prepare("INSERT INTO bridge_project_optouts (project_id, set_by, set_at) VALUES (7, 'operator', ?)").run(at);
      refuses(() => db.prepare("INSERT INTO bridge_project_optouts (project_id, set_by, set_at) VALUES (8, 'master', ?)").run(at), /CHECK/, 'the Master cannot opt a project out');
      refuses(() => db.prepare("INSERT INTO bridge_project_optouts (project_id, set_by, set_at) VALUES (7, 'operator', ?)").run(at), /UNIQUE|PRIMARY/);
    });

    it('an advisory-channel route carries no routing, question or launch authority at the database layer (#2817-A)', () => {
      freshStore('advisory-authority');
      const db = store.getDb();
      /** An advisory-channel route, with the given destination fields. */
      const advisoryRoute = (id, destination = {}) => db.prepare(
        'INSERT INTO bridge_routes (route_id, external_id, author_id, space_id, channel_id, body_digest, surface_kind, state, '
        + 'resolved_by, destination_kind, destination_project_id, resolved_generation, created_at, updated_at) '
        + "VALUES (?, ?, 'peer', 's', 'advisory-chan', ?, 'advisory-channel', 'accepted', ?, ?, ?, ?, ?, ?)"
      ).run(id, `ext-${id}`, digest, destination.resolvedBy || null, destination.kind || null,
        destination.projectId || null, destination.generation || null, at, at);

      // The database itself refuses an advisory route destined to a project --
      // never reachable through application code's own validation alone.
      refuses(() => advisoryRoute('adv-bad', { resolvedBy: 'default', kind: 'project', projectId: 7 }), /CHECK/,
        'an advisory route can never be destined to a project');
      // Unresolved (no destination yet) and resolved-to-master both succeed:
      // the only destination an advisory route may ever carry.
      advisoryRoute('adv-unresolved');
      advisoryRoute('adv-master', { resolvedBy: 'default', kind: 'master' });

      // Neither a clarifying/launch question nor a launch consent can ever be
      // opened on an advisory route, by a dedicated trigger distinct from
      // "the route is simply missing". bridge_questions_no_advisory_route
      // already makes an advisory route impossible to name as the HELD
      // route a launch question is asked on, which structurally makes
      // bridge_launches_no_advisory_route's own route_id half unreachable
      // in practice -- its consent_route_id half is what a real caller can
      // still reach, since a consent reply names whatever route answered,
      // never one the launch question itself was asked on.
      refuses(() => ask('q-adv', 'adv-unresolved'), /advisory route cannot open question/);
      route('held-ok');
      ask('q-ok', 'held-ok', { purpose: 'launch', target: 7 });
      settle('q-ok', 'adopted', 'adv-unresolved', 'launch');
      refuses(() => launch('held-ok', 'q-ok', 'adv-unresolved'), /advisory route carries no launch authority/,
        'an advisory route as the consent reply voids the launch');
    });
  });

  it('gives every terminal row the timestamp retention works from', () => {
    freshStore('terminal');
    const db = store.getDb();
    route('r1');
    assert.throws(() => db.exec("UPDATE bridge_routes SET state = 'closed' WHERE route_id = 'r1'"), /CHECK/);
    assert.throws(() => db.exec(`UPDATE bridge_routes SET closed_at = '${at}' WHERE route_id = 'r1'`), /CHECK/);
    db.exec(`UPDATE bridge_routes SET state = 'closed', closed_at = '${at}' WHERE route_id = 'r1'`);
    const item = db.prepare(
      'INSERT INTO bridge_outbound (idem_key, kind, notify_type, source_label, text, digest, state, delivered_at, created_at, updated_at) '
      + "VALUES (?, 'notification', 'fleet-idle', 'TangleClaw', 'x', ?, ?, ?, ?, ?)"
    );
    assert.throws(() => item.run('n:1', digest, 'delivered', null, at, at), /CHECK/);
    assert.throws(() => item.run('n:1', digest, 'ready', at, at, at), /CHECK/);
    item.run('n:1', digest, 'delivered', at, at, at);
  });

  it('keeps an unresolved route free of destination fields and ties a generation to a Master decision', () => {
    freshStore('route-checks');
    const db = store.getDb();
    route('r1');
    const set = (sql) => () => db.exec(`UPDATE bridge_routes SET ${sql} WHERE route_id = 'r1'`);
    assert.throws(set("destination_workspace_id = 'ws'"), /CHECK/);
    assert.throws(set('resolved_generation = 2'), /CHECK/);
    assert.throws(set("resolved_by = 'master', destination_kind = 'master'"), /CHECK/, 'a Master decision needs its generation');
    assert.throws(set("resolved_by = 'alias', destination_kind = 'master', resolved_generation = 2"), /CHECK/, 'a mechanical resolution has none');
    set("resolved_by = 'master', destination_kind = 'project', destination_project_id = 5, resolved_generation = 2")();
    set("resolved_by = 'default', destination_kind = 'master', destination_project_id = NULL, resolved_generation = NULL")();
  });

  it('lets audit rows leave only behind the anchor, which is one row and only moves forward', () => {
    freshStore('anchor');
    const db = store.getDb();
    const add = db.prepare("INSERT INTO bridge_audit (op, actor, proof, outcome, at) VALUES ('close', 'operator', 'operator', 'applied', ?)");
    add.run(at);
    add.run(at);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bridge_audit_anchor').get().n, 1, 'seeded at creation');
    const move = (sql) => () => db.exec(`UPDATE bridge_audit_anchor SET ${sql}`);
    move(`through_seq = 1, removed_count = 1, compactions = 1, chain_digest = '${digest}'`)();
    assert.equal(db.prepare('DELETE FROM bridge_audit WHERE audit_seq = 1').run().changes, 1);
    assert.throws(() => db.exec('DELETE FROM bridge_audit WHERE audit_seq = 2'), /append-only/);
    assert.throws(move('through_seq = 0, removed_count = 2, compactions = 2'), /only moves forward/);
    assert.throws(move('through_seq = 2, removed_count = 1, compactions = 2'), /only moves forward/);
    assert.throws(move('through_seq = 2, removed_count = 2, compactions = 5'), /only moves forward/);
    assert.throws(() => db.exec('DELETE FROM bridge_audit_anchor'), /permanent/);
    assert.throws(() => db.exec(
      "INSERT INTO bridge_audit_anchor (anchor_id, through_seq, removed_count, compactions, updated_at) VALUES (2, 0, 0, 0, 'x')"
    ), /CHECK/);
  });

  it('keeps global pins for the operator, one active pin per conversation in each scope', () => {
    freshStore('pins');
    const db = store.getDb();
    const pin = db.prepare(
      'INSERT INTO bridge_pins (pin_id, scope, conversation_key, destination_kind, created_by, master_generation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    assert.throws(() => pin.run('p0', 'global', null, 'master', 'master', 1, at), /CHECK/, 'Master cannot hold a global pin');
    assert.throws(() => pin.run('p0', 'conversation', null, 'master', 'master', 1, at), /CHECK/, 'a conversation pin names its conversation');
    pin.run('p1', 'conversation', 'chan:1', 'master', 'master', 1, at);
    assert.throws(() => pin.run('p2', 'conversation', 'chan:1', 'master', 'master', 1, at), /UNIQUE/);
    // The operator may pin every conversation, and any number of single ones.
    pin.run('p3', 'global', null, 'master', 'operator', null, at);
    pin.run('p4', 'global', 'chan:1', 'master', 'operator', null, at);
    pin.run('p5', 'global', 'chan:2', 'master', 'operator', null, at);
    assert.throws(() => pin.run('p6', 'global', null, 'master', 'operator', null, at), /UNIQUE/);
    assert.throws(() => pin.run('p7', 'global', 'chan:1', 'master', 'operator', null, at), /UNIQUE/);
    db.exec("UPDATE bridge_pins SET revoked_at = '2026-10-05T00:00:00.000Z' WHERE pin_id = 'p4'");
    pin.run('p8', 'global', 'chan:1', 'master', 'operator', null, at);
  });
});
