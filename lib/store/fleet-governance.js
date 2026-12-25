'use strict';

/**
 * The fleet-governance domain of the store (#3460): one row per fleet roster
 * (`project_groups`) naming its primary decider, up to two ordered backups,
 * the failover policy, the active succession baton holder and the fleet-level
 * rules, behind a compare-and-swap `revision`.
 *
 * A fleet's separate Chat Delegate chain (#3556) lives beside it in
 * `fleet_chat_delegates`, which this module creates itself. The two tables read
 * and write as one record: the chain has no revision of its own, and
 * {@link fleetGovernanceApi.write} changes both in one savepoint or neither.
 *
 * This module stores and reads; it does not judge. Whether a decider is a
 * current member, whether the chain is ordered, whether the baton is inside
 * it, and who may write are `lib/fleet-succession.js`'s and its routes'
 * concern. The table's own CHECKs (see `_fleetGovernanceDdl` in
 * `lib/store/_schema.js`) hold only what survives `ON DELETE SET NULL`.
 *
 * The facade binds the handle with `_bind` from `init()` and unbinds it from
 * `close()`.
 *
 * @module lib/store/fleet-governance
 */

const { StoreError, _withSavepoint } = require('./_db');

/** The failover policies the table admits, in the CHECK's own order. */
const FAILOVER_POLICIES = Object.freeze(['manual', 'auto-when-offline-or-rotating']);

/** The chat delegate settings of a fleet that has never saved any. */
const NO_CHAT_DELEGATE = Object.freeze({ separateChatDelegate: false, primaryChatDelegateId: null, backupChatDelegateIds: Object.freeze([]) });

/** The handles `fleet_chat_delegates` has been laid down on. */
const _ready = new WeakSet();

let _db = null;

/**
 * Bind the database handle the facade opened, or unbind it with `null`.
 * @param {import('node:sqlite').DatabaseSync|null} db - The open database, or null on close.
 * @returns {void}
 */
function _bind(db) {
  _db = db;
}

/**
 * Refuse while this module holds no handle.
 * @returns {void}
 * @throws {StoreError} `NOT_INITIALIZED` when the facade has not bound this module.
 */
function _ensureDb() {
  if (!_db) {
    throw new StoreError('Store not initialized. Call store.init() first.', 'NOT_INITIALIZED');
  }
}

/**
 * Lay down `fleet_chat_delegates` once per handle.
 *
 * Its chain is kept while `separate` is off, so switching it back on finds the
 * seats it had. Deleting a project empties its slot and never fails, as in
 * `fleet_governance`.
 * @returns {void}
 */
function _ensureChatDelegates() {
  _ensureDb();
  if (_ready.has(_db)) return;
  _db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_chat_delegates (
      group_id            TEXT    PRIMARY KEY REFERENCES project_groups(id) ON DELETE CASCADE,
      separate            INTEGER NOT NULL DEFAULT 0 CHECK (separate IN (0, 1)),
      primary_project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      backup_1_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      backup_2_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
      CHECK (primary_project_id IS NULL OR backup_1_project_id IS NULL OR primary_project_id <> backup_1_project_id),
      CHECK (primary_project_id IS NULL OR backup_2_project_id IS NULL OR primary_project_id <> backup_2_project_id),
      CHECK (backup_1_project_id IS NULL OR backup_2_project_id IS NULL OR backup_1_project_id <> backup_2_project_id)
    );
  `);
  _ready.add(_db);
}

/**
 * A fleet's chat delegate settings, or {@link NO_CHAT_DELEGATE}'s when none were saved.
 * @param {string} groupId
 * @returns {{separateChatDelegate: boolean, primaryChatDelegateId: (number|null), backupChatDelegateIds: number[]}}
 */
function _readChatDelegate(groupId) {
  _ensureChatDelegates();
  const row = _db.prepare('SELECT * FROM fleet_chat_delegates WHERE group_id = ?').get(groupId);
  if (!row) return { ...NO_CHAT_DELEGATE, backupChatDelegateIds: [] };
  return {
    separateChatDelegate: row.separate === 1,
    primaryChatDelegateId: row.primary_project_id,
    backupChatDelegateIds: [row.backup_1_project_id, row.backup_2_project_id].filter((id) => id !== null)
  };
}

/**
 * Write a fleet's chat delegate settings, inside the caller's savepoint.
 * @param {string} groupId
 * @param {{separateChatDelegate: boolean, primaryChatDelegateId: (number|null), backupChatDelegateIds: number[]}} fields
 * @returns {void}
 */
function _writeChatDelegate(groupId, fields) {
  const [backup1 = null, backup2 = null] = fields.backupChatDelegateIds || [];
  _db.prepare(
    `INSERT INTO fleet_chat_delegates (group_id, separate, primary_project_id, backup_1_project_id, backup_2_project_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (group_id) DO UPDATE SET separate = excluded.separate, primary_project_id = excluded.primary_project_id,
       backup_1_project_id = excluded.backup_1_project_id, backup_2_project_id = excluded.backup_2_project_id`
  ).run(groupId, fields.separateChatDelegate ? 1 : 0, fields.primaryChatDelegateId, backup1, backup2);
}

/**
 * Map a `fleet_governance` row, with the fleet's chat delegate settings, to the shape callers read.
 * @param {object} row - The raw row.
 * @returns {{groupId: string, primaryDeciderId: number|null, backupDeciderIds: number[], failoverPolicy: string,
 *   batonHolderId: number|null, separateChatDelegate: boolean, primaryChatDelegateId: number|null,
 *   backupChatDelegateIds: number[], fleetRules: string[], revision: number, updatedAt: string, updatedBy: string}}
 */
function _rowToGovernance(row) {
  let fleetRules = [];
  try {
    const parsed = JSON.parse(row.fleet_rules_json);
    if (Array.isArray(parsed)) fleetRules = parsed;
  } catch {
    // The column CHECK admits only a JSON array, so this is unreachable on a
    // store that came through the DDL; an empty list is the safe reading.
    fleetRules = [];
  }
  return {
    groupId: row.group_id,
    primaryDeciderId: row.primary_decider_project_id,
    backupDeciderIds: [row.backup_1_project_id, row.backup_2_project_id].filter((id) => id !== null),
    failoverPolicy: row.failover_policy,
    batonHolderId: row.baton_holder_project_id,
    ..._readChatDelegate(row.group_id),
    fleetRules,
    revision: row.revision,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by
  };
}

/**
 * A `REVISION_CONFLICT` error carrying the revision actually stored.
 * @param {string} groupId - The fleet.
 * @param {number} expected - The revision the caller named.
 * @param {number} actual - The revision stored now (0 when no row exists).
 * @returns {StoreError}
 */
function _conflict(groupId, expected, actual) {
  const err = new StoreError(
    `fleet ${groupId} governance is at revision ${actual}, not ${expected}; re-read and retry`,
    'REVISION_CONFLICT'
  );
  err.currentRevision = actual;
  return err;
}

const fleetGovernanceApi = {
  /**
   * The fleet's governance row, or null when none has been written.
   * @param {string} groupId - The `project_groups` id.
   * @returns {object|null}
   */
  get(groupId) {
    _ensureDb();
    const row = _db.prepare('SELECT * FROM fleet_governance WHERE group_id = ?').get(groupId);
    return row ? _rowToGovernance(row) : null;
  },

  /**
   * Write the whole governance row under compare-and-swap. `expectedRevision`
   * 0 means "no row yet" and inserts revision 1; any other value must equal
   * the stored revision, and the write bumps it by one. `audit`, when given,
   * runs inside the same savepoint after the write, so a failed audit insert
   * rolls the write back with it.
   * @param {string} groupId - The `project_groups` id.
   * @param {object} fields
   * @param {number|null} fields.primaryDeciderId
   * @param {number[]} fields.backupDeciderIds - At most two, in order.
   * @param {string} fields.failoverPolicy - One of {@link FAILOVER_POLICIES}.
   * @param {number|null} fields.batonHolderId
   * @param {boolean} [fields.separateChatDelegate] - Left as stored, with its chain, when omitted.
   * @param {number|null} [fields.primaryChatDelegateId]
   * @param {number[]} [fields.backupChatDelegateIds] - At most two, in order.
   * @param {string[]} fields.fleetRules
   * @param {object} opts
   * @param {number} opts.expectedRevision - The revision the caller read (0 for none).
   * @param {string} opts.updatedBy - Who is writing, 1..200 characters.
   * @param {(row: object) => void} [opts.audit] - Runs inside the transaction with the written row.
   * @returns {object} The written row.
   * @throws {StoreError} `REVISION_CONFLICT` when the stored revision differs.
   */
  write(groupId, fields, { expectedRevision, updatedBy, audit } = {}) {
    _ensureChatDelegates();
    const [backup1 = null, backup2 = null] = fields.backupDeciderIds || [];
    const params = {
      groupId,
      primary: fields.primaryDeciderId,
      backup1,
      backup2,
      policy: fields.failoverPolicy,
      baton: fields.batonHolderId,
      rules: JSON.stringify(fields.fleetRules || []),
      updatedBy
    };
    return _withSavepoint(() => {
      const current = _db.prepare('SELECT revision FROM fleet_governance WHERE group_id = ?').get(groupId);
      const actual = current ? current.revision : 0;
      if (actual !== expectedRevision) throw _conflict(groupId, expectedRevision, actual);
      if (!current) {
        _db.prepare(
          `INSERT INTO fleet_governance (group_id, primary_decider_project_id, backup_1_project_id, backup_2_project_id,
             failover_policy, baton_holder_project_id, fleet_rules_json, revision, updated_by)
           VALUES (@groupId, @primary, @backup1, @backup2, @policy, @baton, @rules, 1, @updatedBy)`
        ).run(params);
      } else {
        _db.prepare(
          `UPDATE fleet_governance SET primary_decider_project_id = @primary, backup_1_project_id = @backup1,
             backup_2_project_id = @backup2, failover_policy = @policy, baton_holder_project_id = @baton,
             fleet_rules_json = @rules, revision = revision + 1, updated_at = datetime('now'), updated_by = @updatedBy
           WHERE group_id = @groupId AND revision = @expected`
        ).run({ ...params, expected: expectedRevision });
      }
      if (fields.separateChatDelegate !== undefined) _writeChatDelegate(groupId, fields);
      const row = fleetGovernanceApi.get(groupId);
      if (audit) audit(row);
      return row;
    });
  },

  /**
   * Move only the baton, under compare-and-swap, leaving the chain, policy
   * and rules untouched. `audit` runs inside the same savepoint, as in
   * {@link fleetGovernanceApi.write}.
   * @param {string} groupId - The `project_groups` id.
   * @param {number|null} batonHolderId - The new holder.
   * @param {object} opts
   * @param {number} opts.expectedRevision - The revision the caller read.
   * @param {string} opts.updatedBy - Who is moving it.
   * @param {(row: object) => void} [opts.audit]
   * @returns {object} The written row.
   * @throws {StoreError} `REVISION_CONFLICT` when no row exists or the revision differs.
   */
  setBaton(groupId, batonHolderId, { expectedRevision, updatedBy, audit } = {}) {
    _ensureDb();
    return _withSavepoint(() => {
      const info = _db.prepare(
        `UPDATE fleet_governance SET baton_holder_project_id = ?, revision = revision + 1,
           updated_at = datetime('now'), updated_by = ?
         WHERE group_id = ? AND revision = ?`
      ).run(batonHolderId, updatedBy, groupId, expectedRevision);
      if (info.changes !== 1) {
        const current = _db.prepare('SELECT revision FROM fleet_governance WHERE group_id = ?').get(groupId);
        throw _conflict(groupId, expectedRevision, current ? current.revision : 0);
      }
      const row = fleetGovernanceApi.get(groupId);
      if (audit) audit(row);
      return row;
    });
  }
};

module.exports = { _bind, fleetGovernanceApi, FAILOVER_POLICIES };
