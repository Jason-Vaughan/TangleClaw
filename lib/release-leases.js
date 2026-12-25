'use strict';

/**
 * Operator-minted, scoped, server-DB Release Leases (#3831, v6.8.20 Wave 1
 * Car W1-E) — the "server-verified scoped action/lease" that
 * `lib/decision-routing.js`'s module docstring named as the missing
 * infrastructure when #2037 removed self-answering.
 *
 * Self-contained, same shape as `lib/decision-routing.js` and
 * `lib/permission-requests.js`: this module owns its own storage via
 * {@link ensureReleaseLeaseSchema}, applied additively on `store.getDb()`. It
 * never touches `lib/store.js` or `lib/store/_schema.js`, and it never reads
 * `.tangleclaw/project.json` as an authority source — #2037 PRR-B Round 2
 * showed a project's own checkout file cannot be kept out of that project's
 * own session's reach, so nothing here consults one.
 *
 * Six tables, every one Operator- or server-written:
 *
 * - `release_reviewer_roles` (#3848, Arc A6821-W2-2) — the Operator's own
 *   statement of WHICH project is PRR-A and which is PRR-B. One active grant
 *   per role and one active role per project (two partial unique indexes), and
 *   never for a project that holds an active `architect` coordinator role, so
 *   no project can supply two of the three receipt legs. The reverse grant is
 *   refused by `lib/coordinator-rotation.js#grantRole` (#3887). Deliberately its own
 *   table: `coordinator_roles`' CHECK, one-role semantics and rotation fencing
 *   must not bind reviewers, and the fleet roster is coordinator-writable,
 *   which is the hole this closes. A project's NAME never confers a role.
 *   Granting both PRR roles is the precondition for enabling the policy.
 * - `release_decision_bindings` — the immutable statement of which release
 *   action a decision was raised for; a lease is spent only on a decision
 *   whose binding matches the proof (PRR-A B1 on #3841).
 * - `release_lease_policy` — the fail-closed Rule #541 (replaces #292) gate. One row, default
 *   OFF. Until a signed-in Operator records `policyEnabled = 1` together with a
 *   non-empty `ratified_rule_digest`, NOTHING here mints or exercises
 *   (`RELEASE_LEASE_POLICY_DISABLED`), not merely "absent by default".
 * - `release_leases` — one Operator grant: which project may approve, which
 *   scope (`release-cut:patch` only), which exact forward-patch versions from
 *   the server-trusted `base_version`, how many uses, until when.
 * - `release_lease_exercises` — the audit record of every exercise, written in
 *   the SAME transaction that answers the decision (zero TOCTOU double-spend).
 * - `release_qualification_receipts` — append-only (SQL triggers refuse UPDATE
 *   and DELETE). Populated ONLY through `POST /api/release-qualification-receipts`
 *   from a server-verified project launch whose reviewer role the server
 *   derives itself ({@link resolveReviewerRole}); never from caller prose,
 *   `medusa_exchanges` bodies or a caller-supplied role string.
 *
 * The exercise primitive ({@link exerciseLease}) deliberately opens no
 * transaction: `lib/decision-routing.js#answerDecisionRequest` runs ONE
 * `BEGIN IMMEDIATE` around the whole delegated answer and calls it inside, so
 * the lease check, the `uses` increment, the exercise audit row and the
 * decision update all commit or roll back together.
 *
 * @module lib/release-leases
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

/** The one scope a lease may carry today. */
const SCOPES = Object.freeze(['release-cut:patch']);

/** The reviewer roles a qualification receipt may be recorded under, and all three a proof must cover. */
const REVIEWER_ROLES = Object.freeze(['prr-a', 'prr-b', 'architect']);

/** The verdicts a receipt may carry. Only `ACCEPT` ever counts toward a proof. */
const VERDICTS = Object.freeze(['ACCEPT', 'REVISE']);

/** The lease `uses` cap and the TTL cap: generous, but a lease is never open-ended. */
const LIMITS = Object.freeze({ maxUses: 100, maxTtlMs: 30 * 24 * 60 * 60 * 1000 });

/** A `ratified_rule_digest` is a hex digest: 8 to 128 hex characters. */
const DIGEST_RE = /^[0-9a-f]{8,128}$/i;

/** A FULL git object id: 40 hex (SHA-1) or 64 hex (SHA-256). Never an abbreviation (PRR-B W1 on #3841). */
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** The trusted base is the root `version.json`'s bare `X.Y.Z`. */
const BASE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** A candidate release version is the tag form, `vX.Y.Z`, exactly. */
const CANDIDATE_VERSION_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

/** What to do next, named once per failure code so every caller gives the same answer. */
const RECOVERY = Object.freeze({
  RELEASE_LEASE_POLICY_DISABLED: 'a signed-in Operator must enable the release-lease policy (PUT /api/release-leases/policy) with the ratified Rule #541 (replaces #292) digest first',
  RELEASE_LEASE_BASE_UNAVAILABLE: 'the server could not read a strict X.Y.Z version from its root version.json; fix that file on the server, nothing else is consulted',
  RELEASE_LEASE_EXPIRED: 'this lease expired; ask the Operator for a new one',
  RELEASE_LEASE_REVOKED: 'this lease was revoked; ask the Operator for a new one',
  RELEASE_LEASE_EXHAUSTED: 'this lease has no uses left; ask the Operator for a new one',
  RELEASE_LEASE_DUPLICATE: 'revoke it first with the "Revoke lease" button in the Release Leases panel (or POST /api/release-leases/:leaseId/revoke), or ask for a different lease',
  RELEASE_DECISION_UNBOUND: 'a lease answers only a decision its requester raised AS a release cut (POST /api/sessions/:project/decisions with "releaseAction"); this decision carries no such binding',
  RELEASE_DECISION_BINDING_MISMATCH: 'the proof names a different release action than the one this decision was raised for; nothing was spent',
  RELEASE_RECEIPT_ROLE_UNRECOGNIZED: 'a signed-in Operator must grant this project a reviewer role (POST /api/release-leases/reviewer-roles) or an architect coordinator role first; a project name never confers one',
  RELEASE_REVIEWER_ROLE_ARCHIVED: 'unarchive the project first (POST /api/projects/:name/unarchive), or grant the role to a project that is not archived',
  RELEASE_REVIEWER_ROLE_TAKEN: 'another project already holds this reviewer role; revoke it first (POST /api/release-leases/reviewer-roles/:projectId/revoke)',
  RELEASE_REVIEWER_ROLE_CONFLICT: 'this project already holds a different reviewer role; revoke it before granting another',
  RELEASE_REVIEWER_ROLE_EXCLUSIVE: 'a project with an active architect coordinator role may not also be a PRR reviewer; no project may hold two of the three roles',
  RELEASE_PROOF_RECEIPT_ROLE_LAPSED: 'the receipt\'s sender no longer holds (or never held, by Operator grant) the reviewer role it was recorded under; obtain a fresh receipt from the project the Operator granted that role',
  RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE: 'mint the lease for a project that holds no PRR reviewer or architect coordinator role, or revoke that role first (POST /api/release-leases/reviewer-roles/:projectId/revoke for a PRR grant); a lease held by a role holder could never be exercised, since every receipt it could supply is refused as self-authored (RELEASE_PROOF_SELF_AUTHORED)'
});

/**
 * Seams for tests: the clock, the id sources, the application root the
 * trusted base is read from, and the reviewer-role resolver.
 */
const _internal = {
  now: () => new Date().toISOString(),
  leaseId: () => `lease_${crypto.randomBytes(12).toString('hex')}`,
  receiptId: () => `rcpt_${crypto.randomBytes(12).toString('hex')}`,
  exerciseId: () => `rlx_${crypto.randomBytes(12).toString('hex')}`,
  /** The installed/server application root: the directory holding `version.json`. */
  appRoot: path.resolve(__dirname, '..'),
  /** @type {null|function(number): (string|null)} A test may replace the role resolver; null means the real one. */
  resolveReviewerRole: null
};

/**
 * A refusal, in the one shape every write and read answers with.
 * @param {string} code - One of this module's named failure codes
 * @param {string} message - What was refused and why, for a person
 * @param {object} [extra] - Further fields for the caller
 * @returns {{ok: false, code: string, message: string, recovery: (string|null)}}
 */
function _refuse(code, message, extra) {
  return { ok: false, code, message, recovery: RECOVERY[code] || null, ...(extra || {}) };
}

/**
 * The DDL for all six tables. Purely additive (`IF NOT EXISTS` throughout),
 * so {@link ensureReleaseLeaseSchema} never needs to know whether it ran.
 * @returns {string}
 */
function _tablesDdl() {
  return `
    CREATE TABLE IF NOT EXISTS release_lease_policy (
      singleton             INTEGER PRIMARY KEY CHECK (singleton = 1),
      policy_enabled        INTEGER NOT NULL DEFAULT 0 CHECK (policy_enabled IN (0, 1)),
      ratified_rule_digest  TEXT    CHECK (ratified_rule_digest IS NULL OR length(ratified_rule_digest) BETWEEN 8 AND 128),
      ratification_receipt  TEXT    CHECK (ratification_receipt IS NULL OR length(ratification_receipt) <= 500),
      enabled_by            TEXT    CHECK (enabled_by IS NULL OR length(enabled_by) <= 200),
      enabled_at            TEXT,
      updated_at            TEXT    NOT NULL,
      -- Enabled means enabled AGAINST a ratified digest, never on its own.
      CHECK (policy_enabled = 0 OR (ratified_rule_digest IS NOT NULL AND length(ratified_rule_digest) >= 8))
    );

    CREATE TABLE IF NOT EXISTS release_leases (
      lease_id              TEXT    PRIMARY KEY CHECK (length(lease_id) BETWEEN 1 AND 64),
      approver_project_id   INTEGER NOT NULL,
      scope                 TEXT    NOT NULL CHECK (scope IN ('release-cut:patch')),
      base_version          TEXT    NOT NULL CHECK (length(base_version) BETWEEN 5 AND 32),
      allowed_versions_json TEXT    NOT NULL CHECK (json_valid(allowed_versions_json) AND json_type(allowed_versions_json) = 'array'),
      max_uses              INTEGER NOT NULL CHECK (max_uses BETWEEN 1 AND 100),
      uses                  INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0 AND uses <= max_uses),
      expires_at            TEXT    NOT NULL,
      revoked_at            TEXT,
      revoked_by            TEXT    CHECK (revoked_by IS NULL OR length(revoked_by) <= 200),
      revoke_reason         TEXT    CHECK (revoke_reason IS NULL OR length(revoke_reason) <= 500),
      note                  TEXT    CHECK (note IS NULL OR length(note) <= 500),
      granted_by            TEXT    NOT NULL CHECK (granted_by = 'operator'),
      granted_by_actor      TEXT    CHECK (granted_by_actor IS NULL OR length(granted_by_actor) <= 200),
      created_at            TEXT    NOT NULL,
      updated_at            TEXT    NOT NULL,
      request_id            TEXT    CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 128)
    );

    CREATE INDEX IF NOT EXISTS idx_release_leases_approver
      ON release_leases(approver_project_id, expires_at);

    CREATE TABLE IF NOT EXISTS release_lease_exercises (
      exercise_id           TEXT    PRIMARY KEY CHECK (length(exercise_id) BETWEEN 1 AND 64),
      lease_id              TEXT    NOT NULL CHECK (length(lease_id) <= 64),
      decision_id           TEXT    NOT NULL UNIQUE CHECK (length(decision_id) <= 64),
      caller_project_id     INTEGER NOT NULL,
      requester_project_id  INTEGER NOT NULL,
      pr_number             INTEGER NOT NULL CHECK (pr_number > 0),
      head_sha              TEXT    NOT NULL CHECK (length(head_sha) IN (40, 64)),
      tree_sha              TEXT    NOT NULL CHECK (length(tree_sha) IN (40, 64)),
      version               TEXT    NOT NULL CHECK (length(version) BETWEEN 6 AND 32),
      receipt_prr_a         TEXT    NOT NULL CHECK (length(receipt_prr_a) <= 64),
      receipt_prr_b         TEXT    NOT NULL CHECK (length(receipt_prr_b) <= 64),
      receipt_architect     TEXT    NOT NULL CHECK (length(receipt_architect) <= 64),
      recorded_at           TEXT    NOT NULL,
      CHECK (caller_project_id <> requester_project_id)
    );

    CREATE INDEX IF NOT EXISTS idx_release_lease_exercises_lease
      ON release_lease_exercises(lease_id, recorded_at);

    CREATE TABLE IF NOT EXISTS release_qualification_receipts (
      receipt_id            TEXT    PRIMARY KEY CHECK (length(receipt_id) BETWEEN 1 AND 64),
      reviewer_role         TEXT    NOT NULL CHECK (reviewer_role IN ('prr-a', 'prr-b', 'architect')),
      sender_project_id     INTEGER NOT NULL,
      sender_session_id     INTEGER NOT NULL,
      sender_project_name   TEXT    NOT NULL CHECK (length(sender_project_name) BETWEEN 1 AND 200),
      pr_number             INTEGER NOT NULL CHECK (pr_number > 0),
      head_sha              TEXT    NOT NULL CHECK (length(head_sha) IN (40, 64)),
      tree_sha              TEXT    NOT NULL CHECK (length(tree_sha) IN (40, 64)),
      version               TEXT    NOT NULL CHECK (length(version) BETWEEN 6 AND 32),
      verdict               TEXT    NOT NULL CHECK (verdict IN ('ACCEPT', 'REVISE')),
      created_at            TEXT    NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_release_qualification_receipts_pr
      ON release_qualification_receipts(pr_number, head_sha, created_at);

    -- The immutable, server-authored statement of WHICH release action a
    -- decision was raised for (PRR-A B1 on #3841). Written once, by the
    -- requester's own verified launch, at the moment the decision is created;
    -- a lease is spent only on a decision whose binding matches the proof
    -- exactly. Descriptive prompt/gate prose is never consulted for this.
    CREATE TABLE IF NOT EXISTS release_decision_bindings (
      decision_id           TEXT    PRIMARY KEY CHECK (length(decision_id) BETWEEN 1 AND 64),
      scope                 TEXT    NOT NULL CHECK (scope IN ('release-cut:patch')),
      version               TEXT    NOT NULL CHECK (length(version) BETWEEN 6 AND 32),
      pr_number             INTEGER NOT NULL CHECK (pr_number > 0),
      head_sha              TEXT    NOT NULL CHECK (length(head_sha) IN (40, 64)),
      tree_sha              TEXT    NOT NULL CHECK (length(tree_sha) IN (40, 64)),
      requester_project_id  INTEGER NOT NULL,
      requester_session_id  INTEGER NOT NULL,
      requester_launch_id   TEXT    NOT NULL CHECK (length(requester_launch_id) BETWEEN 1 AND 128),
      created_at            TEXT    NOT NULL
    );

    CREATE TRIGGER IF NOT EXISTS trg_release_decision_bindings_no_update
      BEFORE UPDATE ON release_decision_bindings
      BEGIN SELECT RAISE(ABORT, 'release_decision_bindings is immutable'); END;

    CREATE TRIGGER IF NOT EXISTS trg_release_decision_bindings_no_delete
      BEFORE DELETE ON release_decision_bindings
      BEGIN SELECT RAISE(ABORT, 'release_decision_bindings is immutable'); END;

    -- The Operator's reviewer-role grants (#3848, Arc A6821-W2-2). A grant is
    -- revoked, never rewritten or deleted: its history is the audit trail of
    -- who could sign a receipt leg when.
    CREATE TABLE IF NOT EXISTS release_reviewer_roles (
      grant_id              TEXT    PRIMARY KEY CHECK (length(grant_id) BETWEEN 1 AND 64),
      project_id            INTEGER NOT NULL,
      role                  TEXT    NOT NULL CHECK (role IN ('prr-a', 'prr-b')),
      status                TEXT    NOT NULL CHECK (status IN ('active', 'revoked')),
      note                  TEXT    CHECK (note IS NULL OR length(note) <= 500),
      created_by            TEXT    NOT NULL CHECK (created_by = 'operator'),
      created_by_actor      TEXT    CHECK (created_by_actor IS NULL OR length(created_by_actor) <= 200),
      created_at            TEXT    NOT NULL,
      revoked_at            TEXT,
      revoked_by            TEXT    CHECK (revoked_by IS NULL OR length(revoked_by) <= 200),
      revoke_reason         TEXT    CHECK (revoke_reason IS NULL OR length(revoke_reason) <= 500),
      CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
    );

    -- One active holder per role, and one active role per project: the two
    -- halves of "no project supplies two receipt legs", enforced by the schema
    -- itself so no caller ordering can slip past them.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_release_reviewer_roles_active_role
      ON release_reviewer_roles(role) WHERE status = 'active';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_release_reviewer_roles_active_project
      ON release_reviewer_roles(project_id) WHERE status = 'active';

    CREATE TRIGGER IF NOT EXISTS trg_release_reviewer_roles_no_delete
      BEFORE DELETE ON release_reviewer_roles
      BEGIN SELECT RAISE(ABORT, 'release_reviewer_roles rows are revoked, never deleted'); END;

    -- Append-only: a receipt is evidence of what a reviewer said at a moment.
    -- A later opinion is a NEW receipt; the old one is never rewritten.
    CREATE TRIGGER IF NOT EXISTS trg_release_qualification_receipts_no_update
      BEFORE UPDATE ON release_qualification_receipts
      BEGIN SELECT RAISE(ABORT, 'release_qualification_receipts is append-only'); END;

    CREATE TRIGGER IF NOT EXISTS trg_release_qualification_receipts_no_delete
      BEFORE DELETE ON release_qualification_receipts
      BEGIN SELECT RAISE(ABORT, 'release_qualification_receipts is append-only'); END;
  `;
}

/** Whether `ensureReleaseLeaseSchema` has already run against this exact db handle. */
const _initialized = new WeakSet();

/**
 * Apply this module's schema, additively and idempotently. Safe to call on
 * every public entry point.
 * @param {object} db - An open database handle (`store.getDb()`)
 * @returns {void}
 */
function ensureReleaseLeaseSchema(db) {
  if (_initialized.has(db)) return;
  db.exec(_tablesDdl());
  _migrateReleaseLeases(db);
  _initialized.add(db);
}

/**
 * Additive changes to tables an older install already has (#4048). The
 * module owns these tables, so they ride no store schema-version bump:
 * `request_id` (the panel's idempotency key) is added when missing, and
 * its uniqueness lives in a partial index, which lets the rows minted
 * before the column exist side by side with NULL. Idempotent.
 * @param {object} db
 * @returns {void}
 */
function _migrateReleaseLeases(db) {
  const columns = db.prepare('PRAGMA table_info(release_leases)').all().map((c) => c.name);
  if (!columns.includes('request_id')) {
    db.exec('ALTER TABLE release_leases ADD COLUMN request_id TEXT CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 128)');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_release_leases_request_id ON release_leases(request_id) WHERE request_id IS NOT NULL');
}

/**
 * The open database, with this module's schema guaranteed present.
 * @returns {object}
 * @throws {Error} When the store is not initialized
 */
function _db() {
  const db = store.getDb();
  if (!db) throw new Error('The store is not initialized.');
  ensureReleaseLeaseSchema(db);
  return db;
}

// ── Semver ──

/**
 * Parse the trusted base form, bare `X.Y.Z`. Anything else is null.
 * @param {*} value
 * @returns {{major: number, minor: number, patch: number}|null}
 */
function parseBaseVersion(value) {
  if (typeof value !== 'string') return null;
  const m = BASE_VERSION_RE.exec(value);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
}

/**
 * Parse a candidate release version, tag form `vX.Y.Z` exactly. Anything
 * else — a bare `6.8.21`, a `v6.8`, a `v6.8.21-rc1` — is null.
 * @param {*} value
 * @returns {{major: number, minor: number, patch: number}|null}
 */
function parseCandidateVersion(value) {
  if (typeof value !== 'string') return null;
  const m = CANDIDATE_VERSION_RE.exec(value);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
}

/**
 * Whether `candidate` is a strictly forward PATCH of `base`: identical major
 * AND identical minor AND a greater patch. `v7.0.1` and `v6.9.1` from `6.8.20`
 * are NOT (their patch is non-zero but their major/minor moved); neither are
 * `v6.9.0`, `v6.8.20` or `v6.8.19`.
 * @param {{major: number, minor: number, patch: number}} base
 * @param {{major: number, minor: number, patch: number}} candidate
 * @returns {boolean}
 */
function isForwardPatch(base, candidate) {
  return Boolean(base) && Boolean(candidate)
    && candidate.major === base.major
    && candidate.minor === base.minor
    && candidate.patch > base.patch;
}

/**
 * Check one candidate version string against a base: the exact tag-form
 * parse, then the forward-patch rule. Answers why it failed, for a refusal.
 * @param {string} baseVersion - Bare `X.Y.Z`, as {@link resolveTrustedBaseVersion} returns it
 * @param {*} candidate - The version under test, expected `vX.Y.Z`
 * @returns {{ok: true}|{ok: false, reason: string}}
 */
function checkPatchTransition(baseVersion, candidate) {
  const base = parseBaseVersion(baseVersion);
  if (!base) return { ok: false, reason: `the trusted base "${baseVersion}" is not strict X.Y.Z semver` };
  const cand = parseCandidateVersion(candidate);
  if (!cand) return { ok: false, reason: `"${String(candidate)}" is not an exact vX.Y.Z version` };
  if (cand.major !== base.major || cand.minor !== base.minor) {
    return { ok: false, reason: `"${candidate}" changes major/minor from base ${baseVersion}; a release lease covers forward patches only` };
  }
  if (cand.patch <= base.patch) {
    return { ok: false, reason: `"${candidate}" is not a forward patch of base ${baseVersion}` };
  }
  return { ok: true };
}

// ── Trusted base ──

/**
 * The server-trusted base version: root `version.json#version` relative to
 * the installed/server application root, and NOTHING else. Fails closed when
 * the file is absent, unreadable, malformed JSON, or not strict `X.Y.Z`. It
 * never falls through to `website/package.json`, a project's config, caller
 * input or git prose — `_internal.appRoot` is the one seam, for tests.
 * @returns {{ok: true, version: string, source: string}|{ok: false, code: string, message: string}}
 */
function resolveTrustedBaseVersion() {
  const file = path.join(_internal.appRoot, 'version.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const why = err && err.code === 'ENOENT' ? 'is absent' : `could not be read (${err && err.code ? err.code : 'unknown'})`;
    return _refuse('RELEASE_LEASE_BASE_UNAVAILABLE', `The server's root version.json ${why}.`, { source: file });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return _refuse('RELEASE_LEASE_BASE_UNAVAILABLE', 'The server\'s root version.json is not valid JSON.', { source: file });
  }
  const version = parsed && typeof parsed === 'object' ? parsed.version : undefined;
  if (!parseBaseVersion(version)) {
    return _refuse('RELEASE_LEASE_BASE_UNAVAILABLE',
      `The server's root version.json#version is not strict X.Y.Z semver (${JSON.stringify(version === undefined ? null : version)}).`,
      { source: file });
  }
  return { ok: true, version, source: file };
}

// ── Policy gate ──

/**
 * Map the policy row to the shape callers see. A missing row is the default:
 * disabled, nothing ratified.
 * @param {object|undefined} row
 * @returns {{policyEnabled: boolean, ratifiedRuleDigest: (string|null), ratificationReceipt: (string|null), enabledBy: (string|null), enabledAt: (string|null), updatedAt: (string|null)}}
 */
function _rowToPolicy(row) {
  if (!row) {
    return { policyEnabled: false, ratifiedRuleDigest: null, ratificationReceipt: null, enabledBy: null, enabledAt: null, updatedAt: null };
  }
  return {
    policyEnabled: row.policy_enabled === 1,
    ratifiedRuleDigest: row.ratified_rule_digest,
    ratificationReceipt: row.ratification_receipt,
    enabledBy: row.enabled_by,
    enabledAt: row.enabled_at,
    updatedAt: row.updated_at
  };
}

/**
 * Read the policy gate.
 * @param {object} [db] - An open handle already inside a transaction; defaults to the store's
 * @returns {{policyEnabled: boolean, ratifiedRuleDigest: (string|null), ratificationReceipt: (string|null), enabledBy: (string|null), enabledAt: (string|null), updatedAt: (string|null)}}
 */
function getPolicy(db) {
  const handle = db || _db();
  return _rowToPolicy(handle.prepare('SELECT * FROM release_lease_policy WHERE singleton = 1').get());
}

/**
 * Whether the gate is ACTIVE: enabled AND bound to a non-empty ratified digest.
 * Both are required, so a row that somehow carried `enabled` without a digest
 * still reads as off.
 * @param {object} [db]
 * @returns {boolean}
 */
function isPolicyActive(db) {
  const policy = getPolicy(db);
  return policy.policyEnabled === true
    && typeof policy.ratifiedRuleDigest === 'string'
    && DIGEST_RE.test(policy.ratifiedRuleDigest);
}

/**
 * Set the policy gate. The route proves the caller is a signed-in Operator
 * before calling this; this function enforces only what the gate itself
 * requires: enabling needs a hex `ratifiedRuleDigest` of the Rule #541 (replaces #292)
 * amendment. Disabling clears nothing but the flag, so the record of what
 * was ratified survives.
 * @param {{enabled: boolean, ratifiedRuleDigest?: string, ratificationReceipt?: string, actor?: string}} input
 * @returns {{ok: true, policy: object}|{ok: false, code: string, message: string}}
 */
function setPolicy(input) {
  const db = _db();
  const b = input && typeof input === 'object' ? input : {};
  if (typeof b.enabled !== 'boolean') {
    return _refuse('RELEASE_LEASE_POLICY_INVALID', 'Field "enabled" must be a boolean.');
  }
  const now = _internal.now();
  const current = db.prepare('SELECT * FROM release_lease_policy WHERE singleton = 1').get();
  if (b.enabled) {
    if (typeof b.ratifiedRuleDigest !== 'string' || !DIGEST_RE.test(b.ratifiedRuleDigest)) {
      return _refuse('RELEASE_LEASE_POLICY_INVALID',
        'Enabling the release-lease policy requires "ratifiedRuleDigest": the hex digest of the ratified Rule #541 (replaces #292) amendment.');
    }
    if (b.ratificationReceipt !== undefined && b.ratificationReceipt !== null
      && (typeof b.ratificationReceipt !== 'string' || b.ratificationReceipt.length > 500)) {
      return _refuse('RELEASE_LEASE_POLICY_INVALID', 'Field "ratificationReceipt" must be a string of at most 500 characters.');
    }
    const actor = typeof b.actor === 'string' && b.actor ? b.actor.slice(0, 200) : 'operator';
    db.prepare(
      `INSERT INTO release_lease_policy (singleton, policy_enabled, ratified_rule_digest, ratification_receipt, enabled_by, enabled_at, updated_at)
       VALUES (1, 1, ?, ?, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET
         policy_enabled = 1, ratified_rule_digest = excluded.ratified_rule_digest,
         ratification_receipt = excluded.ratification_receipt, enabled_by = excluded.enabled_by,
         enabled_at = excluded.enabled_at, updated_at = excluded.updated_at`
    ).run(b.ratifiedRuleDigest.toLowerCase(), b.ratificationReceipt || null, actor, now, now);
  } else if (current) {
    db.prepare('UPDATE release_lease_policy SET policy_enabled = 0, updated_at = ? WHERE singleton = 1').run(now);
  } else {
    db.prepare('INSERT INTO release_lease_policy (singleton, policy_enabled, updated_at) VALUES (1, 0, ?)').run(now);
  }
  return { ok: true, policy: getPolicy(db) };
}

// ── Leases ──

/**
 * Derive the state a lease reads as right now. `revoked` wins over `expired`
 * wins over `exhausted`; only `active` may be exercised.
 * @param {object} row - Raw `release_leases` row
 * @param {string} now - ISO instant
 * @returns {'active'|'revoked'|'expired'|'exhausted'}
 */
function _leaseState(row, now) {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at <= now) return 'expired';
  if (row.uses >= row.max_uses) return 'exhausted';
  return 'active';
}

/**
 * Map a raw row to the shape this module hands callers.
 * @param {object} row - Raw `release_leases` row
 * @param {string} [now] - ISO instant; defaults to the module clock
 * @returns {object}
 */
function _rowToLease(row, now) {
  const at = now || _internal.now();
  const approver = store.projects.get(row.approver_project_id);
  return {
    leaseId: row.lease_id,
    approverProjectId: row.approver_project_id,
    approverProjectName: approver ? approver.name : null,
    scope: row.scope,
    baseVersion: row.base_version,
    allowedVersions: JSON.parse(row.allowed_versions_json),
    maxUses: row.max_uses,
    uses: row.uses,
    remainingUses: Math.max(0, row.max_uses - row.uses),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
    revokeReason: row.revoke_reason,
    note: row.note,
    grantedBy: row.granted_by,
    grantedByActor: row.granted_by_actor,
    requestId: row.request_id || null,
    state: _leaseState(row, at),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Map a raw exercise row to the shape callers see.
 * @param {object} row - Raw `release_lease_exercises` row
 * @returns {object}
 */
function _rowToExercise(row) {
  return {
    exerciseId: row.exercise_id,
    leaseId: row.lease_id,
    decisionId: row.decision_id,
    callerProjectId: row.caller_project_id,
    requesterProjectId: row.requester_project_id,
    prNumber: row.pr_number,
    headSha: row.head_sha,
    treeSha: row.tree_sha,
    version: row.version,
    receiptIds: { prrA: row.receipt_prr_a, prrB: row.receipt_prr_b, architect: row.receipt_architect },
    recordedAt: row.recorded_at
  };
}

/**
 * The release-decision roles a project holds that make it unfit to hold a
 * lease (#3964): an active `architect` coordinator role, an active PRR
 * reviewer grant, or both. A lease is exercised by its approver, and
 * {@link verifyCanonicalReleaseProof} refuses any receipt authored by a party
 * to the decision, so a holder of one of the three receipt legs could never
 * exercise a lease: every receipt it could supply would read
 * `RELEASE_PROOF_SELF_AUTHORED`. Read from the same two records
 * {@link resolveReviewerRole} reads, but every role found is named rather
 * than collapsed to one answer, since the point is to tell the Operator what
 * to revoke. A `project-manager` coordinator role is not a receipt leg and
 * does not count.
 * @param {number} projectId - An existing project
 * @returns {string|null} The roles held, e.g. `prr-a` or `architect and prr-b`, or null when none
 */
function _approverRoleConflict(projectId) {
  const roles = [];
  const coordinator = store.coordinatorRoles.getActiveForProject(projectId);
  if (coordinator && coordinator.role === 'architect') roles.push('architect');
  const reviewer = getActiveReviewerRole(projectId);
  if (reviewer) roles.push(reviewer.role);
  return roles.length ? roles.join(' and ') : null;
}

/**
 * Mint a lease. The route proves the caller is a signed-in Operator first;
 * this function enforces the gate and the scope: the policy must be active,
 * the approver must hold none of the three receipt-leg roles (#3964, see
 * {@link _approverRoleConflict}), the base comes from the trusted root
 * `version.json` alone, and every allowed version must be an exact `vX.Y.Z`
 * forward patch of it.
 * @param {object} input
 * @param {number} input.approverProjectId - The project (e.g. the PM) this lease lets approve
 * @param {string[]} input.allowedVersions - Exact `vX.Y.Z` versions the lease may release
 * @param {number} [input.maxUses] - Defaults to 1
 * @param {number} input.ttlMs - How long the lease lives
 * @param {string} [input.note]
 * @param {string} [input.actor] - The signed-in Operator's username, when known
 * @param {string} [input.requestId] - Idempotency key of 1 to 128 characters, one per click. A request
 *   whose key already minted a lease gets that lease back and writes nothing, whatever its other
 *   (valid) fields say
 * @returns {{ok: true, lease: object, replay?: true}|{ok: false, code: string, message: string, leaseId?: string}}
 *   `lease` as {@link getLease} returns it; `replay` when `requestId` had already minted it; `leaseId`
 *   on `RELEASE_LEASE_DUPLICATE`, naming the live lease that is in the way
 */
function mintLease(input) {
  const db = _db();
  const b = input && typeof input === 'object' ? input : {};
  if (!isPolicyActive(db)) {
    return _refuse('RELEASE_LEASE_POLICY_DISABLED', 'The release-lease policy is not enabled; no lease may be minted.');
  }
  if (!Number.isInteger(b.approverProjectId) || !store.projects.get(b.approverProjectId)) {
    return _refuse('RELEASE_LEASE_INVALID', 'Field "approverProjectId" must name an existing project.');
  }
  const approverRole = _approverRoleConflict(b.approverProjectId);
  if (approverRole) {
    return _refuse('RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE',
      `Project ${b.approverProjectId} holds an active ${approverRole} role, so a lease it held could never be exercised: `
      + 'every receipt it could supply would be refused as self-authored (RELEASE_PROOF_SELF_AUTHORED).',
      { approverProjectId: b.approverProjectId, approverRole });
  }
  const base = resolveTrustedBaseVersion();
  if (!base.ok) return base;
  if (!Array.isArray(b.allowedVersions) || b.allowedVersions.length === 0 || b.allowedVersions.length > 20) {
    return _refuse('RELEASE_LEASE_INVALID', 'Field "allowedVersions" must be a non-empty array of at most 20 vX.Y.Z versions.');
  }
  for (const candidate of b.allowedVersions) {
    const check = checkPatchTransition(base.version, candidate);
    if (!check.ok) return _refuse('RELEASE_LEASE_VERSION_REFUSED', `Refused allowed version: ${check.reason}.`, { baseVersion: base.version });
  }
  const maxUses = b.maxUses === undefined ? 1 : b.maxUses;
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > LIMITS.maxUses) {
    return _refuse('RELEASE_LEASE_INVALID', `Field "maxUses" must be an integer from 1 to ${LIMITS.maxUses}.`);
  }
  if (!Number.isFinite(b.ttlMs) || b.ttlMs <= 0 || b.ttlMs > LIMITS.maxTtlMs) {
    return _refuse('RELEASE_LEASE_INVALID', `Field "ttlMs" must be a positive number of milliseconds, at most ${LIMITS.maxTtlMs}.`);
  }
  if (b.note !== undefined && b.note !== null && (typeof b.note !== 'string' || b.note.length > 500)) {
    return _refuse('RELEASE_LEASE_INVALID', 'Field "note" must be a string of at most 500 characters.');
  }
  // #4048: the panel's idempotency key. A replay of a request already minted
  // returns that lease and writes nothing; a request that would create a live
  // twin (same approver, allowed versions and max uses as an unrevoked,
  // unexpired lease with uses left) is refused naming the live lease.
  const requestId = b.requestId === undefined || b.requestId === null ? null : b.requestId;
  if (requestId !== null && (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 128)) {
    return _refuse('RELEASE_LEASE_INVALID', 'Field "requestId" must be a string of 1 to 128 characters when given.');
  }
  if (requestId !== null) {
    const same = db.prepare('SELECT * FROM release_leases WHERE request_id = ?').get(requestId);
    if (same) return { ok: true, lease: getLease(same.lease_id), replay: true };
  }
  const now = _internal.now();
  const allowed = [...new Set(b.allowedVersions)];
  const twin = _liveTwin(db, b.approverProjectId, allowed, maxUses, now);
  if (twin) {
    return _refuse('RELEASE_LEASE_DUPLICATE',
      `Release lease "${twin.lease_id}" is already live with the same approver, allowed versions and max uses.`,
      { leaseId: twin.lease_id });
  }
  const leaseId = _internal.leaseId();
  try {
    db.prepare(
      `INSERT INTO release_leases
         (lease_id, approver_project_id, scope, base_version, allowed_versions_json, max_uses, uses, expires_at,
          note, granted_by, granted_by_actor, created_at, updated_at, request_id)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'operator', ?, ?, ?, ?)`
    ).run(
      leaseId, b.approverProjectId, SCOPES[0], base.version, JSON.stringify(allowed), maxUses,
      new Date(Date.parse(now) + b.ttlMs).toISOString(), b.note || null,
      typeof b.actor === 'string' && b.actor ? b.actor.slice(0, 200) : null, now, now, requestId
    );
  } catch (err) {
    // Two requests with one key racing past the SELECT: the unique index
    // keeps the second out, and it gets the first's lease as a replay.
    const raced = requestId !== null && /UNIQUE|constraint/i.test(String(err && err.message))
      ? db.prepare('SELECT * FROM release_leases WHERE request_id = ?').get(requestId) : null;
    if (raced) return { ok: true, lease: getLease(raced.lease_id), replay: true };
    throw err;
  }
  return { ok: true, lease: getLease(leaseId) };
}

/**
 * The live lease identical to a would-be mint, or null (#4048). Live means
 * unrevoked, unexpired at `now`, with uses left; identical means the same
 * approver, the same set of allowed versions and the same max uses.
 * @param {object} db
 * @param {number} approverProjectId
 * @param {string[]} allowed - De-duplicated allowed versions
 * @param {number} maxUses
 * @param {string} now - ISO timestamp
 * @returns {object|null} The twin's row
 */
function _liveTwin(db, approverProjectId, allowed, maxUses, now) {
  const want = [...allowed].sort().join('\n');
  const rows = db.prepare(
    'SELECT * FROM release_leases WHERE approver_project_id = ? AND max_uses = ? AND revoked_at IS NULL AND expires_at > ? AND uses < max_uses ORDER BY created_at'
  ).all(approverProjectId, maxUses, now);
  return rows.find((row) => {
    let versions;
    try { versions = JSON.parse(row.allowed_versions_json); } catch { return false; }
    return Array.isArray(versions) && [...new Set(versions)].sort().join('\n') === want;
  }) || null;
}

/**
 * Revoke a lease. Idempotent: revoking an already-revoked lease replays.
 * @param {string} leaseId
 * @param {{actor?: string, reason?: string}} [input]
 * @returns {{ok: true, lease: object, replay?: true}|{ok: false, code: string, message: string}}
 */
function revokeLease(leaseId, input = {}) {
  const db = _db();
  const row = db.prepare('SELECT * FROM release_leases WHERE lease_id = ?').get(leaseId);
  if (!row) return _refuse('RELEASE_LEASE_NOT_FOUND', `No release lease "${leaseId}".`);
  if (row.revoked_at) return { ok: true, lease: getLease(leaseId), replay: true };
  if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.length > 500)) {
    return _refuse('RELEASE_LEASE_INVALID', 'Field "reason" must be a string of at most 500 characters.');
  }
  const now = _internal.now();
  db.prepare('UPDATE release_leases SET revoked_at = ?, revoked_by = ?, revoke_reason = ?, updated_at = ? WHERE lease_id = ?')
    .run(now, typeof input.actor === 'string' && input.actor ? input.actor.slice(0, 200) : 'operator', input.reason || null, now, leaseId);
  return { ok: true, lease: getLease(leaseId) };
}

/**
 * Read one lease with its exercise audit trail, or null.
 * @param {string} leaseId
 * @returns {object|null}
 */
function getLease(leaseId) {
  const db = _db();
  const row = db.prepare('SELECT * FROM release_leases WHERE lease_id = ?').get(leaseId);
  if (!row) return null;
  const exercises = db.prepare('SELECT * FROM release_lease_exercises WHERE lease_id = ? ORDER BY recorded_at ASC, exercise_id ASC')
    .all(leaseId).map(_rowToExercise);
  return { ..._rowToLease(row), exercises };
}

/**
 * List leases, newest first, each with its exercises.
 * @param {{state?: string}} [options] - `state` filters on the derived state
 * @returns {object[]}
 */
function listLeases(options = {}) {
  const db = _db();
  const now = _internal.now();
  const rows = db.prepare('SELECT * FROM release_leases ORDER BY created_at DESC, lease_id DESC').all();
  return rows
    .map((row) => _rowToLease(row, now))
    .filter((lease) => !options.state || lease.state === options.state)
    .map((lease) => ({
      ...lease,
      exercises: db.prepare('SELECT * FROM release_lease_exercises WHERE lease_id = ? ORDER BY recorded_at ASC, exercise_id ASC')
        .all(lease.leaseId).map(_rowToExercise)
    }));
}

// ── Qualification receipts ──

/**
 * The reviewer role a project holds, from server-authoritative RECORDS only
 * (#3848, Arc A6821-W2-2): an active Operator-granted `architect` coordinator
 * role (`store.coordinatorRoles`) is `architect`; an active Operator grant in
 * `release_reviewer_roles` is `prr-a` or `prr-b`. A project's NAME never
 * confers a role — the fleet roster is coordinator-writable, which is the
 * hole the grant table closes, so nothing is ever backfilled from a
 * `-PRR-A`/`-PRR-B` suffix. A project that answers from BOTH sources would
 * hold two of the three receipt legs and resolves to null (refused), as does a
 * project matching neither; a receipt from either is refused. An ARCHIVED
 * project resolves to null until it is unarchived (#3904, Arc A-3904-1): it
 * cannot start a session, so it cannot review, and this one check is what
 * readiness, receipt recording and the lease exercise all share. Its grant is
 * kept, so unarchiving restores the role with nothing to re-enter.
 * @param {number} projectId
 * @returns {('prr-a'|'prr-b'|'architect'|null)}
 */
function resolveReviewerRole(projectId) {
  if (typeof _internal.resolveReviewerRole === 'function') return _internal.resolveReviewerRole(projectId);
  if (!Number.isInteger(projectId)) return null;
  const project = store.projects.get(projectId);
  if (!project || project.archived) return null;
  const coordinator = store.coordinatorRoles.getActiveForProject(projectId);
  const architect = Boolean(coordinator && coordinator.role === 'architect');
  const reviewer = getActiveReviewerRole(projectId);
  // Exclusivity (A6821-W2-2 §2): a project that answers from BOTH sources
  // holds two of the three roles, and is refused rather than picked from.
  if (architect && reviewer) return null;
  if (architect) return 'architect';
  return reviewer ? reviewer.role : null;
}

/**
 * The refusal a receipt write gets from a project the server recognizes as
 * neither a granted reviewer nor an Architect, in this module's own shape so
 * the recovery hint names the grant route.
 * @returns {{ok: false, code: string, message: string, recovery: string}}
 */
function roleUnrecognizedRefusal() {
  return _refuse('RELEASE_RECEIPT_ROLE_UNRECOGNIZED',
    'This project holds no Operator-granted reviewer role (PRR-A, PRR-B) and no Architect coordinator role; a project name confers none.');
}

// ── Reviewer-role grants (#3848) ──

/**
 * Map a raw grant row to the shape callers see.
 * @param {object} row
 * @returns {object}
 */
function _rowToReviewerGrant(row) {
  const project = store.projects.get(row.project_id);
  return {
    grantId: row.grant_id,
    projectId: row.project_id,
    projectName: project ? project.name : null,
    role: row.role,
    status: row.status,
    note: row.note,
    createdBy: row.created_by,
    createdByActor: row.created_by_actor,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
    revokeReason: row.revoke_reason
  };
}

/**
 * The active reviewer-role grant a project holds, or null.
 * @param {number} projectId
 * @param {object} [db] - A handle already inside a transaction; defaults to the store's
 * @returns {object|null}
 */
function getActiveReviewerRole(projectId, db) {
  const handle = db || _db();
  ensureReleaseLeaseSchema(handle);
  const row = handle.prepare("SELECT * FROM release_reviewer_roles WHERE project_id = ? AND status = 'active'").get(projectId);
  return row ? _rowToReviewerGrant(row) : null;
}

/**
 * The project currently holding a reviewer role, or null when the role is
 * ungranted.
 * @param {('prr-a'|'prr-b')} role
 * @returns {object|null}
 */
function getReviewerForRole(role) {
  const db = _db();
  const row = db.prepare("SELECT * FROM release_reviewer_roles WHERE role = ? AND status = 'active'").get(role);
  return row ? _rowToReviewerGrant(row) : null;
}

/**
 * Every grant, newest first; active ones only unless asked otherwise.
 * @param {{includeRevoked?: boolean}} [options]
 * @returns {object[]}
 */
function listReviewerRoles(options = {}) {
  const db = _db();
  const rows = options.includeRevoked
    ? db.prepare('SELECT * FROM release_reviewer_roles ORDER BY created_at DESC, grant_id DESC').all()
    : db.prepare("SELECT * FROM release_reviewer_roles WHERE status = 'active' ORDER BY role").all();
  return rows.map(_rowToReviewerGrant);
}

/**
 * Why a project's active grant does not resolve to its role, checked in the
 * order {@link resolveReviewerRole} decides.
 * @param {number} projectId
 * @returns {('project-missing'|'project-archived'|'architect-role'|'role-mismatch')}
 */
function _reviewerGrantProblem(projectId) {
  const project = store.projects.get(projectId);
  if (!project) return 'project-missing';
  if (project.archived) return 'project-archived';
  const coordinator = store.coordinatorRoles.getActiveForProject(projectId);
  return coordinator && coordinator.role === 'architect' ? 'architect-role' : 'role-mismatch';
}

/**
 * One role's active grant, plus whether it still counts. A grant can stop
 * counting without being revoked, when its project becomes an Architect, is
 * archived (#3904) or is deleted. The grant is kept in that case, never
 * replaced by null, so the Operator can see which project to fix.
 * @param {('prr-a'|'prr-b')} role
 * @returns {object|null} The grant with `verified` and `problem` (null when
 *   verified), or null when the role is ungranted
 */
function _reviewerSlot(role) {
  const grant = getReviewerForRole(role);
  if (!grant) return null;
  const verified = resolveReviewerRole(grant.projectId) === grant.role;
  return { ...grant, verified, problem: verified ? null : _reviewerGrantProblem(grant.projectId) };
}

/**
 * Whether both PRR roles are granted to projects whose grant still counts: the
 * precondition the Operator meets before enabling the release-lease policy
 * (A6821-W2-2 §5). Each grant is checked with {@link resolveReviewerRole}, the
 * check a receipt gets when a lease is exercised, so this never says ready for
 * a holder whose receipts would be refused (#3886). It speaks only for the two
 * PRR grants: it does not look at any lease's approver, and it stays `ready`
 * while a lease names an approver that holds one of these roles. That lease is
 * refused at mint time instead ({@link mintLease}, #3964), the one place that
 * knows which project the Operator is about to trust. Reported, not enforced
 * in `setPolicy`: the ruling makes it a release-notes and panel statement, and
 * the exercise-time recheck is what fails closed.
 * @returns {{ready: boolean, prrA: (object|null), prrB: (object|null)}} Each
 *   slot as {@link _reviewerSlot} returns it
 */
function reviewerRolesReadiness() {
  const prrA = _reviewerSlot('prr-a');
  const prrB = _reviewerSlot('prr-b');
  return { ready: Boolean(prrA && prrA.verified && prrB && prrB.verified), prrA, prrB };
}

/**
 * Grant a project a reviewer role. The route proves the caller is a signed-in
 * Operator first; this function enforces the record's own invariants: the
 * role is `prr-a` or `prr-b`, the project exists and is not archived (#3904:
 * an archived project cannot review, so it is not granted a role to begin
 * with), it holds no active
 * `architect` coordinator role (exclusivity), it holds no OTHER active reviewer
 * role, and nobody else holds THIS role. Re-granting the role a project already
 * holds is a replay. The two partial unique indexes back every check.
 * @param {{projectId: number, role: string, note?: string, actor?: string}} input
 * @returns {{ok: true, grant: object, replay?: true}|{ok: false, code: string, message: string}}
 */
function grantReviewerRole(input) {
  const db = _db();
  const b = input && typeof input === 'object' ? input : {};
  if (!['prr-a', 'prr-b'].includes(b.role)) {
    return _refuse('RELEASE_REVIEWER_ROLE_INVALID', 'Field "role" must be "prr-a" or "prr-b".');
  }
  const project = Number.isInteger(b.projectId) ? store.projects.get(b.projectId) : null;
  if (!project) {
    return _refuse('RELEASE_REVIEWER_ROLE_INVALID', 'Field "projectId" must name an existing project.');
  }
  if (project.archived) {
    return _refuse('RELEASE_REVIEWER_ROLE_ARCHIVED',
      `Project "${project.name}" is archived; an archived project cannot start a session, so it cannot review. Unarchive it before granting it a reviewer role.`,
      { projectId: project.id });
  }
  if (b.note !== undefined && b.note !== null && (typeof b.note !== 'string' || b.note.length > 500)) {
    return _refuse('RELEASE_REVIEWER_ROLE_INVALID', 'Field "note" must be a string of at most 500 characters.');
  }
  const coordinator = store.coordinatorRoles.getActiveForProject(b.projectId);
  if (coordinator && coordinator.role === 'architect') {
    return _refuse('RELEASE_REVIEWER_ROLE_EXCLUSIVE', 'This project holds an active architect coordinator role and may not also be a PRR reviewer.');
  }
  const mine = getActiveReviewerRole(b.projectId, db);
  if (mine && mine.role === b.role) return { ok: true, grant: mine, replay: true };
  if (mine) return _refuse('RELEASE_REVIEWER_ROLE_CONFLICT', `This project already holds ${mine.role}.`);
  const holder = db.prepare("SELECT * FROM release_reviewer_roles WHERE role = ? AND status = 'active'").get(b.role);
  if (holder) {
    const who = store.projects.get(holder.project_id);
    return _refuse('RELEASE_REVIEWER_ROLE_TAKEN', `${b.role} is already held by ${who ? `"${who.name}"` : `project ${holder.project_id}`}.`);
  }
  const grantId = `rrg_${crypto.randomBytes(12).toString('hex')}`;
  const now = _internal.now();
  try {
    db.prepare(
      `INSERT INTO release_reviewer_roles (grant_id, project_id, role, status, note, created_by, created_by_actor, created_at)
       VALUES (?, ?, ?, 'active', ?, 'operator', ?, ?)`
    ).run(grantId, b.projectId, b.role, b.note || null, typeof b.actor === 'string' && b.actor ? b.actor.slice(0, 200) : null, now);
  } catch (err) {
    // The partial unique indexes are the backstop for a race the checks above
    // did not see; report it as the conflict it is, never as a crash.
    if (/UNIQUE/i.test(String(err && err.message))) {
      return _refuse('RELEASE_REVIEWER_ROLE_TAKEN', `${b.role} is already held, or this project already holds a role.`);
    }
    throw err;
  }
  return { ok: true, grant: getActiveReviewerRole(b.projectId, db) };
}

/**
 * Revoke a project's active reviewer role. Idempotent: a project with no
 * active role replays its most recent revoked grant when it has one, and is
 * `RELEASE_REVIEWER_ROLE_NOT_FOUND` when it never held one.
 * @param {number} projectId
 * @param {{actor?: string, reason?: string}} [input]
 * @returns {{ok: true, grant: object, replay?: true}|{ok: false, code: string, message: string}}
 */
function revokeReviewerRole(projectId, input = {}) {
  const db = _db();
  if (input.reason !== undefined && input.reason !== null && (typeof input.reason !== 'string' || input.reason.length > 500)) {
    return _refuse('RELEASE_REVIEWER_ROLE_INVALID', 'Field "reason" must be a string of at most 500 characters.');
  }
  const active = db.prepare("SELECT * FROM release_reviewer_roles WHERE project_id = ? AND status = 'active'").get(projectId);
  if (!active) {
    const last = db.prepare('SELECT * FROM release_reviewer_roles WHERE project_id = ? ORDER BY created_at DESC, grant_id DESC LIMIT 1').get(projectId);
    if (!last) return _refuse('RELEASE_REVIEWER_ROLE_NOT_FOUND', `Project ${projectId} holds no reviewer role.`);
    return { ok: true, grant: _rowToReviewerGrant(last), replay: true };
  }
  const now = _internal.now();
  db.prepare("UPDATE release_reviewer_roles SET status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE grant_id = ?")
    .run(now, typeof input.actor === 'string' && input.actor ? input.actor.slice(0, 200) : 'operator', input.reason || null, active.grant_id);
  return { ok: true, grant: _rowToReviewerGrant(db.prepare('SELECT * FROM release_reviewer_roles WHERE grant_id = ?').get(active.grant_id)) };
}

/**
 * Map a raw receipt row to the shape callers see.
 * @param {object} row
 * @returns {object}
 */
function _rowToReceipt(row) {
  return {
    receiptId: row.receipt_id,
    reviewerRole: row.reviewer_role,
    senderProjectId: row.sender_project_id,
    senderSessionId: row.sender_session_id,
    senderProjectName: row.sender_project_name,
    prNumber: row.pr_number,
    headSha: row.head_sha,
    treeSha: row.tree_sha,
    version: row.version,
    verdict: row.verdict,
    createdAt: row.created_at
  };
}

/**
 * Record one qualification receipt. The route resolved the sender from its
 * verified launch and the role from {@link resolveReviewerRole}; this function
 * trusts those two and validates only the typed PR facts.
 * @param {object} input
 * @param {number} input.senderProjectId
 * @param {number} input.senderSessionId
 * @param {string} input.senderProjectName
 * @param {string} input.reviewerRole - One of {@link REVIEWER_ROLES}, server-derived
 * @param {number} input.prNumber
 * @param {string} input.headSha
 * @param {string} input.treeSha
 * @param {string} input.version - Exact `vX.Y.Z`
 * @param {string} input.verdict - One of {@link VERDICTS}
 * @returns {{ok: true, receipt: object}|{ok: false, code: string, message: string}}
 */
function recordQualificationReceipt(input) {
  const db = _db();
  const b = input && typeof input === 'object' ? input : {};
  if (!REVIEWER_ROLES.includes(b.reviewerRole)) {
    return _refuse('RELEASE_RECEIPT_INVALID', `"${b.reviewerRole}" is not a reviewer role this module records.`);
  }
  if (!Number.isInteger(b.senderProjectId) || !Number.isInteger(b.senderSessionId)
    || typeof b.senderProjectName !== 'string' || b.senderProjectName.length === 0) {
    return _refuse('RELEASE_RECEIPT_INVALID', 'The sender must be a verified project launch.');
  }
  if (!Number.isInteger(b.prNumber) || b.prNumber <= 0) {
    return _refuse('RELEASE_RECEIPT_INVALID', 'Field "prNumber" must be a positive integer.');
  }
  for (const field of ['headSha', 'treeSha']) {
    if (typeof b[field] !== 'string' || !SHA_RE.test(b[field])) {
      return _refuse('RELEASE_RECEIPT_INVALID', `Field "${field}" must be a hex git object id.`);
    }
  }
  if (!parseCandidateVersion(b.version)) {
    return _refuse('RELEASE_RECEIPT_INVALID', 'Field "version" must be an exact vX.Y.Z version.');
  }
  if (!VERDICTS.includes(b.verdict)) {
    return _refuse('RELEASE_RECEIPT_INVALID', `Field "verdict" must be one of ${VERDICTS.join(', ')}.`);
  }
  const receiptId = _internal.receiptId();
  db.prepare(
    `INSERT INTO release_qualification_receipts
       (receipt_id, reviewer_role, sender_project_id, sender_session_id, sender_project_name,
        pr_number, head_sha, tree_sha, version, verdict, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    receiptId, b.reviewerRole, b.senderProjectId, b.senderSessionId, b.senderProjectName.slice(0, 200),
    b.prNumber, b.headSha.toLowerCase(), b.treeSha.toLowerCase(), b.version, b.verdict, _internal.now()
  );
  return { ok: true, receipt: _rowToReceipt(db.prepare('SELECT * FROM release_qualification_receipts WHERE receipt_id = ?').get(receiptId)) };
}

/**
 * List receipts, newest first, optionally for one PR.
 * @param {{prNumber?: number}} [options]
 * @returns {object[]}
 */
function listQualificationReceipts(options = {}) {
  const db = _db();
  const rows = Number.isInteger(options.prNumber)
    ? db.prepare('SELECT * FROM release_qualification_receipts WHERE pr_number = ? ORDER BY created_at DESC, receipt_id DESC').all(options.prNumber)
    : db.prepare('SELECT * FROM release_qualification_receipts ORDER BY created_at DESC, receipt_id DESC').all();
  return rows.map(_rowToReceipt);
}

// ── Release decision bindings ──

/**
 * Map a raw binding row to the shape callers see.
 * @param {object} row
 * @returns {object}
 */
function _rowToBinding(row) {
  return {
    decisionId: row.decision_id,
    scope: row.scope,
    version: row.version,
    prNumber: row.pr_number,
    headSha: row.head_sha,
    treeSha: row.tree_sha,
    requesterProjectId: row.requester_project_id,
    requesterSessionId: row.requester_session_id,
    requesterLaunchId: row.requester_launch_id,
    createdAt: row.created_at
  };
}

/**
 * Validate a caller-supplied release action (the typed facts a release-cut
 * decision is raised for), without touching the database.
 * @param {*} action - `{ version, prNumber, headSha, treeSha }`
 * @returns {{ok: true, action: {scope: string, version: string, prNumber: number, headSha: string, treeSha: string}}|{ok: false, code: string, message: string}}
 */
function validateReleaseAction(action) {
  const a = action && typeof action === 'object' ? action : null;
  if (!a) return _refuse('RELEASE_ACTION_INVALID', '"releaseAction" must be an object { version, prNumber, headSha, treeSha }.');
  if (a.scope !== undefined && a.scope !== SCOPES[0]) {
    return _refuse('RELEASE_ACTION_INVALID', `"releaseAction.scope" must be "${SCOPES[0]}" when given.`);
  }
  if (!parseCandidateVersion(a.version)) return _refuse('RELEASE_ACTION_INVALID', '"releaseAction.version" must be an exact vX.Y.Z version.');
  if (!Number.isInteger(a.prNumber) || a.prNumber <= 0) return _refuse('RELEASE_ACTION_INVALID', '"releaseAction.prNumber" must be a positive integer.');
  for (const field of ['headSha', 'treeSha']) {
    if (typeof a[field] !== 'string' || !SHA_RE.test(a[field])) {
      return _refuse('RELEASE_ACTION_INVALID', `"releaseAction.${field}" must be a full hex git object id (40 or 64 characters).`);
    }
  }
  return { ok: true, action: { scope: SCOPES[0], version: a.version, prNumber: a.prNumber, headSha: a.headSha.toLowerCase(), treeSha: a.treeSha.toLowerCase() } };
}

/**
 * Write the immutable binding of a decision to the release action it was
 * raised for. Called by `lib/decision-routing.js#createDecisionRequest`
 * inside the transaction that inserts the decision, with the requester's
 * identity taken from the decision's own verified launch — never from the
 * body. Opens no transaction of its own.
 * @param {object} db - The handle the caller's transaction holds
 * @param {object} input
 * @param {string} input.decisionId
 * @param {object} input.releaseAction - As {@link validateReleaseAction} accepts it
 * @param {number} input.requesterProjectId
 * @param {number} input.requesterSessionId
 * @param {string} input.requesterLaunchId
 * @param {string} input.now - ISO instant
 * @returns {{ok: true, binding: object}|{ok: false, code: string, message: string}}
 */
function bindReleaseDecision(db, input) {
  ensureReleaseLeaseSchema(db);
  const checked = validateReleaseAction(input.releaseAction);
  if (!checked.ok) return checked;
  if (!Number.isInteger(input.requesterProjectId) || !Number.isInteger(input.requesterSessionId)
    || typeof input.requesterLaunchId !== 'string' || input.requesterLaunchId.length === 0) {
    return _refuse('RELEASE_ACTION_INVALID', 'A release decision binding needs the requester\'s verified project, session and launch.');
  }
  const a = checked.action;
  db.prepare(
    `INSERT INTO release_decision_bindings
       (decision_id, scope, version, pr_number, head_sha, tree_sha, requester_project_id, requester_session_id, requester_launch_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(input.decisionId, a.scope, a.version, a.prNumber, a.headSha, a.treeSha,
    input.requesterProjectId, input.requesterSessionId, input.requesterLaunchId, input.now);
  return { ok: true, binding: getReleaseDecisionBinding(input.decisionId, db) };
}

/**
 * The binding a decision was raised with, or null when it is not a release
 * decision at all.
 * @param {string} decisionId
 * @param {object} [db] - A handle already inside a transaction; defaults to the store's
 * @returns {object|null}
 */
function getReleaseDecisionBinding(decisionId, db) {
  const handle = db || _db();
  ensureReleaseLeaseSchema(handle);
  const row = handle.prepare('SELECT * FROM release_decision_bindings WHERE decision_id = ?').get(decisionId);
  return row ? _rowToBinding(row) : null;
}

/**
 * Whether the decision's binding and the verified proof name the SAME release
 * action, and the binding's requester is the decision's own. Every field must
 * agree exactly; a decision with no binding is not a release decision and no
 * lease may answer it, whatever its prompt says.
 * @param {object} db
 * @param {{decisionId: string, requesterProjectId: number, requesterSessionId: number, requesterLaunchId: string}} decision
 * @param {object} proof - Already validated by {@link verifyCanonicalReleaseProof}'s shape checks
 * @returns {{ok: true, binding: object}|{ok: false, code: string, message: string}}
 */
function _checkDecisionBinding(db, decision, proof) {
  const binding = getReleaseDecisionBinding(decision.decisionId, db);
  if (!binding) {
    return _refuse('RELEASE_DECISION_UNBOUND', `Decision "${decision.decisionId}" was not raised as a release cut; a lease cannot answer it.`);
  }
  const same = binding.scope === SCOPES[0]
    && binding.version === proof.version
    && binding.prNumber === proof.prNumber
    && binding.headSha === String(proof.headSha).toLowerCase()
    && binding.treeSha === String(proof.treeSha).toLowerCase()
    && binding.requesterProjectId === decision.requesterProjectId
    && binding.requesterSessionId === decision.requesterSessionId
    && binding.requesterLaunchId === decision.requesterLaunchId;
  if (!same) {
    return _refuse('RELEASE_DECISION_BINDING_MISMATCH',
      `Decision "${decision.decisionId}" was raised for ${binding.version} PR #${binding.prNumber} (head ${binding.headSha.slice(0, 12)}, tree ${binding.treeSha.slice(0, 12)}); the proof names a different release action.`);
  }
  return { ok: true, binding };
}

// ── Proof verification and exercise (inside the caller's transaction) ──

/**
 * Verify a canonical structured release proof directly against
 * `release_qualification_receipts`. The proof's prose is never consulted; only
 * the receipt ids are, and what the server recorded under them. Passes only
 * when all three receipts exist, cover the three roles, come from three
 * DISTINCT server-verified sender projects none of which is the requester or
 * the caller, all read `ACCEPT`, and all agree with the proof and each other on
 * `prNumber`, `headSha`, `treeSha` and `version`.
 * @param {object} db - The handle the caller's transaction holds
 * @param {object} proof - `{ action, version, prNumber, headSha, treeSha, receiptIds: { prrA, prrB, architect } }`
 * @param {{requesterProjectId: number, callerProjectId: number}} parties
 * @returns {{ok: true, receipts: {prrA: object, prrB: object, architect: object}}|{ok: false, code: string, message: string}}
 */
function verifyCanonicalReleaseProof(db, proof, parties) {
  const p = proof && typeof proof === 'object' ? proof : {};
  if (p.action !== SCOPES[0]) {
    return _refuse('RELEASE_PROOF_MALFORMED', `Proof "action" must be "${SCOPES[0]}".`);
  }
  if (!parseCandidateVersion(p.version)) {
    return _refuse('RELEASE_PROOF_MALFORMED', 'Proof "version" must be an exact vX.Y.Z version.');
  }
  if (!Number.isInteger(p.prNumber) || p.prNumber <= 0) {
    return _refuse('RELEASE_PROOF_MALFORMED', 'Proof "prNumber" must be a positive integer.');
  }
  for (const field of ['headSha', 'treeSha']) {
    if (typeof p[field] !== 'string' || !SHA_RE.test(p[field])) {
      return _refuse('RELEASE_PROOF_MALFORMED', `Proof "${field}" must be a hex git object id.`);
    }
  }
  const ids = p.receiptIds && typeof p.receiptIds === 'object' ? p.receiptIds : {};
  const slots = [['prrA', 'prr-a'], ['prrB', 'prr-b'], ['architect', 'architect']];
  for (const [slot] of slots) {
    if (typeof ids[slot] !== 'string' || ids[slot].length === 0 || ids[slot].length > 64) {
      return _refuse('RELEASE_PROOF_MALFORMED', `Proof "receiptIds.${slot}" must name a receipt.`);
    }
  }
  const read = db.prepare('SELECT * FROM release_qualification_receipts WHERE receipt_id = ?');
  const receipts = {};
  for (const [slot, role] of slots) {
    const row = read.get(ids[slot]);
    if (!row) return _refuse('RELEASE_PROOF_RECEIPT_MISSING', `Receipt "${ids[slot]}" (${role}) does not exist on this server.`);
    if (row.reviewer_role !== role) {
      return _refuse('RELEASE_PROOF_RECEIPT_ROLE_MISMATCH', `Receipt "${ids[slot]}" was recorded by a ${row.reviewer_role}, not a ${role}.`);
    }
    if (row.verdict !== 'ACCEPT') {
      return _refuse('RELEASE_PROOF_RECEIPT_NOT_ACCEPT', `Receipt "${ids[slot]}" (${role}) reads ${row.verdict}, not ACCEPT.`);
    }
    if (row.sender_project_id === parties.requesterProjectId || row.sender_project_id === parties.callerProjectId) {
      return _refuse('RELEASE_PROOF_SELF_AUTHORED', `Receipt "${ids[slot]}" (${role}) was authored by a party to this decision.`);
    }
    if (row.pr_number !== p.prNumber || row.head_sha !== p.headSha.toLowerCase()
      || row.tree_sha !== p.treeSha.toLowerCase() || row.version !== p.version) {
      return _refuse('RELEASE_PROOF_RECEIPT_MISMATCH',
        `Receipt "${ids[slot]}" (${role}) was recorded against a different PR, HEAD, tree or version than this proof names.`);
    }
    // Exercise-time recheck (#3848, A6821-W2-2 §3): the sender must STILL hold
    // this role by Operator grant NOW. A receipt an earlier build recorded from
    // a name-suffixed project with no grant is neutralized here, without
    // touching the append-only table it sits in.
    if (resolveReviewerRole(row.sender_project_id) !== role) {
      return _refuse('RELEASE_PROOF_RECEIPT_ROLE_LAPSED',
        `Receipt "${ids[slot]}" (${role}): its sender does not currently hold the ${role} role by Operator grant.`);
    }
    receipts[slot] = row;
  }
  const senders = new Set(Object.values(receipts).map((r) => r.sender_project_id));
  if (senders.size !== 3) {
    return _refuse('RELEASE_PROOF_RECEIPTS_NOT_DISTINCT', 'The three receipts must come from three distinct reviewer projects.');
  }
  return {
    ok: true,
    receipts: { prrA: _rowToReceipt(receipts.prrA), prrB: _rowToReceipt(receipts.prrB), architect: _rowToReceipt(receipts.architect) }
  };
}

/**
 * Exercise a lease for one decision. MUST be called inside the caller's own
 * `BEGIN IMMEDIATE` transaction — this function opens none, so that its
 * `uses` increment and audit row commit together with the decision update
 * `lib/decision-routing.js` makes right after. Checks, in order: the policy
 * gate; the lease exists, is unrevoked, unexpired, has uses left, and carries
 * the `release-cut:patch` scope; the caller IS the lease's approver and is NOT
 * the decision's requester; the proof verifies against the receipts; the
 * TARGET decision carries an immutable binding naming exactly the proof's
 * release action and its own requester (PRR-A B1 on #3841: a lease is spent
 * on the release decision it was raised for, never on an unrelated decision
 * whose id and digest the approver happens to know); and the proof's version
 * is an exact forward patch of the lease's trusted base that the lease lists.
 * Then increments `uses` and writes the exercise row.
 * @param {object} db - The handle the caller's transaction holds
 * @param {object} input
 * @param {string} input.leaseId
 * @param {string} input.decisionId
 * @param {number} input.callerProjectId - The server-verified caller launch's project
 * @param {number} input.requesterProjectId - The decision's own project
 * @param {number} input.requesterSessionId - The decision's own session
 * @param {string} input.requesterLaunchId - The decision's own launch
 * @param {object} input.proof - See {@link verifyCanonicalReleaseProof}
 * @param {string} input.now - The ISO instant the caller's transaction uses
 * @returns {{ok: true, lease: object, exercise: object, receipts: object, binding: object}|{ok: false, code: string, message: string}}
 */
function exerciseLease(db, input) {
  ensureReleaseLeaseSchema(db);
  if (!isPolicyActive(db)) {
    return _refuse('RELEASE_LEASE_POLICY_DISABLED', 'The release-lease policy is not enabled; no lease may be exercised.');
  }
  if (typeof input.leaseId !== 'string' || input.leaseId.length === 0) {
    return _refuse('RELEASE_LEASE_INVALID', 'Field "leaseId" must name a lease.');
  }
  const row = db.prepare('SELECT * FROM release_leases WHERE lease_id = ?').get(input.leaseId);
  if (!row) return _refuse('RELEASE_LEASE_NOT_FOUND', `No release lease "${input.leaseId}".`);
  const state = _leaseState(row, input.now);
  if (state === 'revoked') return _refuse('RELEASE_LEASE_REVOKED', 'This release lease was revoked.');
  if (state === 'expired') return _refuse('RELEASE_LEASE_EXPIRED', 'This release lease has expired.');
  if (state === 'exhausted') return _refuse('RELEASE_LEASE_EXHAUSTED', 'This release lease has no uses left.');
  if (row.scope !== SCOPES[0]) return _refuse('RELEASE_LEASE_SCOPE_MISMATCH', `This lease's scope "${row.scope}" does not cover a release cut.`);
  if (input.callerProjectId === input.requesterProjectId) {
    return _refuse('RELEASE_LEASE_SELF_APPROVAL', 'A project may never approve its own decision, lease or no lease.');
  }
  if (row.approver_project_id !== input.callerProjectId) {
    return _refuse('RELEASE_LEASE_APPROVER_MISMATCH', 'This lease was not granted to the calling project.');
  }
  const proofCheck = verifyCanonicalReleaseProof(db, input.proof, {
    requesterProjectId: input.requesterProjectId, callerProjectId: input.callerProjectId
  });
  if (!proofCheck.ok) return proofCheck;
  const bound = _checkDecisionBinding(db, {
    decisionId: input.decisionId,
    requesterProjectId: input.requesterProjectId,
    requesterSessionId: input.requesterSessionId,
    requesterLaunchId: input.requesterLaunchId
  }, input.proof);
  if (!bound.ok) return bound;
  const transition = checkPatchTransition(row.base_version, input.proof.version);
  if (!transition.ok) return _refuse('RELEASE_LEASE_VERSION_REFUSED', `Refused version: ${transition.reason}.`, { baseVersion: row.base_version });
  const allowed = JSON.parse(row.allowed_versions_json);
  if (!allowed.includes(input.proof.version)) {
    return _refuse('RELEASE_LEASE_VERSION_REFUSED', `Version "${input.proof.version}" is not one this lease allows (${allowed.join(', ')}).`, { baseVersion: row.base_version });
  }
  const changed = db.prepare(
    'UPDATE release_leases SET uses = uses + 1, updated_at = ? WHERE lease_id = ? AND uses < max_uses AND revoked_at IS NULL'
  ).run(input.now, row.lease_id).changes;
  if (changed !== 1) return _refuse('RELEASE_LEASE_EXHAUSTED', 'This release lease has no uses left.');
  const exerciseId = _internal.exerciseId();
  db.prepare(
    `INSERT INTO release_lease_exercises
       (exercise_id, lease_id, decision_id, caller_project_id, requester_project_id, pr_number, head_sha, tree_sha,
        version, receipt_prr_a, receipt_prr_b, receipt_architect, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    exerciseId, row.lease_id, input.decisionId, input.callerProjectId, input.requesterProjectId,
    input.proof.prNumber, input.proof.headSha.toLowerCase(), input.proof.treeSha.toLowerCase(), input.proof.version,
    proofCheck.receipts.prrA.receiptId, proofCheck.receipts.prrB.receiptId, proofCheck.receipts.architect.receiptId, input.now
  );
  const after = db.prepare('SELECT * FROM release_leases WHERE lease_id = ?').get(row.lease_id);
  return {
    ok: true,
    lease: _rowToLease(after, input.now),
    exercise: _rowToExercise(db.prepare('SELECT * FROM release_lease_exercises WHERE exercise_id = ?').get(exerciseId)),
    receipts: proofCheck.receipts,
    binding: bound.binding
  };
}

module.exports = {
  SCOPES,
  REVIEWER_ROLES,
  VERDICTS,
  LIMITS,
  ensureReleaseLeaseSchema,
  parseBaseVersion,
  parseCandidateVersion,
  isForwardPatch,
  checkPatchTransition,
  resolveTrustedBaseVersion,
  getPolicy,
  isPolicyActive,
  setPolicy,
  mintLease,
  revokeLease,
  getLease,
  listLeases,
  resolveReviewerRole,
  roleUnrecognizedRefusal,
  getActiveReviewerRole,
  getReviewerForRole,
  listReviewerRoles,
  reviewerRolesReadiness,
  grantReviewerRole,
  revokeReviewerRole,
  recordQualificationReceipt,
  listQualificationReceipts,
  validateReleaseAction,
  bindReleaseDecision,
  getReleaseDecisionBinding,
  verifyCanonicalReleaseProof,
  exerciseLease,
  _internal
};
