'use strict';

/**
 * The fleet-governance domain of the store (#3460): one row per fleet roster
 * (`project_groups`) naming its primary decider, up to two ordered backups,
 * the failover policy, the active succession baton holder and the fleet-level
 * rules, behind a compare-and-swap `revision`.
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
 * Map a `fleet_governance` row to the shape callers read.
 * @param {object} row - The raw row.
 * @returns {{groupId: string, primaryDeciderId: number|null, backupDeciderIds: number[], failoverPolicy: string,
 *   batonHolderId: number|null, fleetRules: string[], revision: number, updatedAt: string, updatedBy: string}}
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
   * @param {string[]} fields.fleetRules
   * @param {object} opts
   * @param {number} opts.expectedRevision - The revision the caller read (0 for none).
   * @param {string} opts.updatedBy - Who is writing, 1..200 characters.
   * @param {(row: object) => void} [opts.audit] - Runs inside the transaction with the written row.
   * @returns {object} The written row.
   * @throws {StoreError} `REVISION_CONFLICT` when the stored revision differs.
   */
  write(groupId, fields, { expectedRevision, updatedBy, audit } = {}) {
    _ensureDb();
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
