'use strict';

/**
 * Session workload receipts (#1912, ADR 0020 §1–§3): what a session asserts
 * about its own work, written only through `tc workload set`.
 *
 * The caller supplies the asserted fields and nothing else. Every field that
 * identifies or dates a receipt (project, session, launch, assignment,
 * sequence, time, source) is stamped here from the launch `resolveAccess`
 * verified and from the server clock. A body that tries to set one is refused
 * rather than silently overridden, so a caller can never believe it set a
 * field the server discarded.
 *
 * A receipt is an assertion, never evidence that the work is correct, and it
 * grants nothing. How it combines with observed engine activity is the
 * composition's business, not this module's.
 *
 * @module lib/workload
 */

const store = require('./store');
const sharedDocsAccess = require('./shared-docs-access');
const medusa = require('./medusa');
const medusaExchanges = require('./medusa-exchanges');
const medusaRegistry = require('./medusa-registry');
const { createLogger } = require('./logger');

const log = createLogger('workload');

/** The body schema a `tc workload set` sends. */
const SCHEMA = 'tc.workload/1';

/** Asserted workload states (ADR 0020 §3). */
const STATES = Object.freeze(['working', 'waiting-external', 'blocked', 'complete']);

/** Asserted clearance values (ADR 0020 §3). */
const CLEARANCES = Object.freeze(['safe-to-clear', 'do-not-clear', 'unknown']);

/** What a `waiting-external` lane may be waiting on (ADR 0020 §3). */
const WAIT_KINDS = Object.freeze(['ci', 'review', 'operator', 'peer', 'merge', 'other']);

/** The only keys a caller may send. */
const CLIENT_KEYS = Object.freeze([
  'schema', 'state', 'clearance', 'summary', 'wait', 'waitDetail',
  'issues', 'prs', 'tasks', 'branch', 'head'
]);

/**
 * Keys the server owns, in both spellings a caller might try. They get their
 * own refusal message because sending one is a misunderstanding of the
 * contract, not a typo.
 */
const SERVER_OWNED_KEYS = Object.freeze([
  'projectId', 'project_id', 'sessionId', 'session_id', 'launchId', 'launch_id',
  'assignmentId', 'assignment_id', 'seq', 'receivedAt', 'received_at', 'source'
]);

/** A lane may write at most one receipt per this many milliseconds (ADR 0020 §3). */
const MIN_INTERVAL_MS = 1000;

/** Field bounds (ADR 0020 §3). */
const LIMITS = Object.freeze({
  summary: 200, waitDetail: 200, refsPerKind: 10, task: 64, branch: 255
});

/**
 * Characters no workload text field may contain: the display-safety rule of
 * ADR 0020 §3 (Architect rulings A29 and A30). Every free-text field is shown
 * to coordinators as one line of plain text, so anything that can break the
 * line, hide itself or change what a reader sees is refused, by Unicode
 * property rather than by a hand-kept list:
 * - `Cc` controls: C0 (tab, newline, escape...), DEL and C1 (including NEL).
 * - `Cf` format characters: bidi controls (U+061C, U+200E/F, U+202A–U+202E,
 *   U+2066–U+2069), zero-width characters (U+200B–U+200D, U+2060), U+FEFF,
 *   the soft hyphen U+00AD and the tag characters U+E0000–U+E007F.
 * - `Zl` / `Zp`: U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR.
 * - `Default_Ignorable_Code_Point`: everything a renderer may draw as nothing,
 *   including the variation selectors (U+FE00–U+FE0F, U+E0100–U+E01EF),
 *   U+034F and the Hangul fillers.
 * A consequence: emoji written with a variation selector or a zero-width
 * joiner are refused too; single-code-point emoji and symbols are not.
 * This is display integrity only. It does not normalize text or detect
 * look-alike characters (homoglyphs), which ADR 0020 leaves out of scope.
 */
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/**
 * A character a reader can see: a letter, number, punctuation mark or symbol.
 * A text field must contain at least one, so a value made only of combining
 * marks or spaces cannot display as empty.
 */
const VISIBLE_TEXT = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** Filesystem-free, lifecycle-free dependencies for the merge-release path. */
const _mergeReleaseInternals = {
  laneContext: (session, projectName) => require('./workload-nudge')._internal.laneContext(session, projectName),
  workspaceId: (project, sessionId) => medusaRegistry.getWorkspaceId(project.path, sessionId),
  sendMessage: (message) => medusa.sendSystemMessage(message)
};

/**
 * Whether a string is safe as one line of plain workload text (ADR 0020 §3):
 * no {@link UNSAFE_TEXT} character, and at least one {@link VISIBLE_TEXT} one.
 * @param {string} text - Candidate text
 * @returns {boolean}
 */
function isSafeText(text) {
  return typeof text === 'string' && !UNSAFE_TEXT.test(text) && VISIBLE_TEXT.test(text);
}

/**
 * A refusal answer.
 * @param {number} status - HTTP status
 * @param {string} code - Machine-readable code
 * @param {string} message - What was wrong and how to fix it
 * @param {object} [extra] - Extra fields for the body
 * @returns {{status: number, body: object}}
 */
function _refuse(status, code, message, extra = {}) {
  return { status, body: { error: message, code, ...extra } };
}

/**
 * Whether a string is a git ref name `git check-ref-format` would accept for a
 * branch: no whitespace, control characters, `..`, `@{`, or any of `~^:?*[\`;
 * no leading `-` or `/`, no trailing `/`, `.` or `.lock`, no `//`.
 * @param {string} name - Candidate branch name
 * @returns {boolean}
 */
function isValidBranchName(name) {
  if (typeof name !== 'string' || name === '' || name.length > LIMITS.branch) return false;
  if (!isSafeText(name) || /\s/.test(name)) return false;
  if (/[~^:?*[\\]/.test(name)) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  if (name.startsWith('-') || name.startsWith('/')) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name === '@') return false;
  return true;
}

/**
 * Validate a list of positive integer references (issue or PR numbers).
 * @param {*} value - The field as sent
 * @param {string} field - Field name, for the message
 * @returns {{ok: true, value: number[]}|{ok: false, message: string}}
 */
function _intRefs(value, field) {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > LIMITS.refsPerKind) {
    return { ok: false, message: `${field} must be a list of at most ${LIMITS.refsPerKind} numbers.` };
  }
  for (const n of value) {
    if (!Number.isInteger(n) || n < 1) {
      return { ok: false, message: `${field} must hold positive whole numbers; got ${JSON.stringify(n)}.` };
    }
  }
  return { ok: true, value: value.slice() };
}

/**
 * Validate a `tc.workload/1` body: its keys, enums, consistency rules and
 * bounds (ADR 0020 §2–§3). Pure; touches no store.
 * @param {*} body - The parsed request body
 * @returns {{ok: true, value: object}|{ok: false, status: number, code: string, message: string}}
 */
function validate(body) {
  const bad = (code, message) => ({ ok: false, status: 400, code, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return bad('WORKLOAD_BAD_BODY', `The body must be a JSON object with schema "${SCHEMA}".`);
  }
  for (const key of Object.keys(body)) {
    if (SERVER_OWNED_KEYS.includes(key)) {
      return bad('WORKLOAD_FIELD_NOT_WRITABLE',
        `"${key}" is stamped by the server from your verified launch and cannot be sent.`);
    }
    if (!CLIENT_KEYS.includes(key)) {
      return bad('WORKLOAD_FIELD_NOT_WRITABLE',
        `"${key}" is not a workload field. Allowed: ${CLIENT_KEYS.join(', ')}.`);
    }
  }
  if (body.schema !== SCHEMA) {
    return bad('WORKLOAD_BAD_BODY', `schema must be "${SCHEMA}".`);
  }
  if (!STATES.includes(body.state)) {
    return bad('WORKLOAD_BAD_FIELD', `state must be one of ${STATES.join(', ')}.`);
  }
  if (!CLEARANCES.includes(body.clearance)) {
    return bad('WORKLOAD_BAD_FIELD', `clearance must be one of ${CLEARANCES.join(', ')}.`);
  }
  if (typeof body.summary !== 'string' || body.summary.length < 1 || body.summary.length > LIMITS.summary
      || !isSafeText(body.summary) || body.summary.trim() === '') {
    return bad('WORKLOAD_BAD_FIELD',
      `summary must be one line of 1–${LIMITS.summary} characters with no control, format, invisible or line-separator characters, and at least one visible character.`);
  }

  let wait = null;
  if (body.wait !== undefined) {
    if (!WAIT_KINDS.includes(body.wait)) {
      return bad('WORKLOAD_BAD_FIELD', `wait must be one of ${WAIT_KINDS.join(', ')}.`);
    }
    wait = body.wait;
  }
  let waitDetail = null;
  if (body.waitDetail !== undefined) {
    if (typeof body.waitDetail !== 'string' || body.waitDetail.length > LIMITS.waitDetail
        || !isSafeText(body.waitDetail)) {
      return bad('WORKLOAD_BAD_FIELD',
        `waitDetail must be at most ${LIMITS.waitDetail} characters with no control, format, invisible or line-separator characters, and at least one visible character.`);
    }
    if (wait === null) return bad('WORKLOAD_INCONSISTENT', 'waitDetail needs wait.');
    waitDetail = body.waitDetail;
  }

  const issues = _intRefs(body.issues, 'issues');
  if (!issues.ok) return bad('WORKLOAD_BAD_FIELD', issues.message);
  const prs = _intRefs(body.prs, 'prs');
  if (!prs.ok) return bad('WORKLOAD_BAD_FIELD', prs.message);
  let tasks = [];
  if (body.tasks !== undefined) {
    if (!Array.isArray(body.tasks) || body.tasks.length > LIMITS.refsPerKind) {
      return bad('WORKLOAD_BAD_FIELD', `tasks must be a list of at most ${LIMITS.refsPerKind} ids.`);
    }
    for (const t of body.tasks) {
      if (typeof t !== 'string' || t === '' || t.length > LIMITS.task || !isSafeText(t)) {
        return bad('WORKLOAD_BAD_FIELD', `each task id must be 1–${LIMITS.task} characters with no control, format, invisible or line-separator characters, and at least one visible character.`);
      }
    }
    tasks = body.tasks.slice();
  }

  let branch = null;
  if (body.branch !== undefined) {
    if (!isValidBranchName(body.branch)) {
      return bad('WORKLOAD_BAD_FIELD', 'branch must be a valid git branch name of at most 255 characters.');
    }
    branch = body.branch;
  }
  let head = null;
  if (body.head !== undefined) {
    if (typeof body.head !== 'string' || !/^[0-9a-f]{40}$/.test(body.head)) {
      return bad('WORKLOAD_BAD_FIELD', 'head must be a full 40-character lowercase commit SHA.');
    }
    head = body.head;
  }

  // Consistency rules (ADR 0020 §3).
  if (body.state === 'working' && body.clearance !== 'do-not-clear') {
    return bad('WORKLOAD_INCONSISTENT', 'working requires clearance do-not-clear: work in flight is never safe to clear.');
  }
  if (body.state === 'waiting-external' && wait === null) {
    return bad('WORKLOAD_INCONSISTENT', `waiting-external requires wait (${WAIT_KINDS.join(', ')}).`);
  }
  if (body.state !== 'waiting-external' && wait !== null) {
    return bad('WORKLOAD_INCONSISTENT', 'wait is only for state waiting-external.');
  }

  return {
    ok: true,
    value: {
      state: body.state,
      clearance: body.clearance,
      summary: body.summary,
      wait,
      waitDetail,
      refs: { issues: issues.value, prs: prs.value, tasks },
      branch,
      head
    }
  };
}

/**
 * The binding refusal for a caller that may not write or read a lane's
 * workload, or null for a verified project launch.
 * @param {{kind: string, reason: (string|null)}} access - From `resolveAccess`
 * @returns {{status: number, body: object}|null}
 */
function bindingRefusal(access) {
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) return null;
  const why = access.kind === sharedDocsAccess.KINDS.INVALID ? access.reason : access.kind;
  return _refuse(403, 'WORKLOAD_BINDING_REQUIRED',
    'Only a session with a verified launch writes its own workload, through `tc workload set` '
    + 'in its own pane (it sends x-tangleclaw-project-id and x-tangleclaw-launch-id). '
    + `This caller is ${why}.`,
    { reason: why });
}

/**
 * Whether a request came from the `tc` client naming a verb: the precondition
 * for recording `source: 'tc-cli'`.
 * @param {object} headers - Request headers (lower-cased)
 * @returns {boolean}
 */
function _fromTcClient(headers) {
  return headers['x-tangleclaw-cli'] === 'tc'
    && typeof headers['x-tangleclaw-verb'] === 'string' && headers['x-tangleclaw-verb'] !== '';
}

/**
 * The public view of a stored receipt.
 * @param {object|null} row - A `workload_receipts` row
 * @returns {object|null}
 */
function toView(row) {
  if (!row) return null;
  let refs;
  try { refs = JSON.parse(row.refs_json); } catch { refs = { issues: [], prs: [], tasks: [] }; }
  // assignmentGeneration is receipt provenance consumed by the merge-release
  // CAS, not part of the public workload reference contract.
  if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
    delete refs.assignmentGeneration;
  }
  return {
    projectId: row.project_id,
    sessionId: row.session_id,
    assignmentId: row.assignment_id,
    seq: row.seq,
    state: row.state,
    clearance: row.clearance,
    summary: row.summary,
    wait: row.wait_kind,
    waitDetail: row.wait_detail,
    refs,
    branch: row.branch,
    head: row.head_sha,
    source: row.source,
    receivedAt: row.received_at
  };
}

/**
 * Ended-launch retention quotas for `workload_receipts`/`workload_narrowings`
 * (Architect Ruling `A485-1918`). An active-session row, or a row with no
 * matching ended `sessions` row at all, is never pruned regardless of these
 * quotas.
 */
const WORKLOAD_RETENTION = Object.freeze({
  endedLaunchesPerProject: 50,
  receiptsPerEndedLaunch: 5,
  narrowingsPerEndedLaunch: 5
});

/** The active retention quotas; overridable for tests via {@link _setRetention}. */
let _retention = { ...WORKLOAD_RETENTION };

/** The `db` handle {@link ensureWorkloadRetentionTriggers} last ran against. */
let _retentionTriggersDb = null;

/**
 * Replace `workload_receipts`/`workload_narrowings`' `BEFORE DELETE` triggers
 * so a row stays append-only while its session is active (or has no matching
 * ended `sessions` row), or while a `workload_receipts` row is referenced by
 * `workload_nudge_facts` or `bridge_candidate_receipts` — otherwise an ended,
 * unreferenced row becomes prunable. Self-contained: no edit to `lib/store.js`
 * or `lib/store/_schema.js` (Architect Ruling `A485-1918`, following
 * `lib/permission-requests.js`'s module-owns-its-storage shape). A no-op once
 * already applied to this exact `db` handle.
 * @param {object} db - An open database handle (`store.getDb()`)
 * @returns {void}
 */
function ensureWorkloadRetentionTriggers(db) {
  if (db === _retentionTriggersDb) return;
  db.exec(`
    DROP TRIGGER IF EXISTS workload_receipts_append_only_delete;
    CREATE TRIGGER workload_receipts_append_only_delete
    BEFORE DELETE ON workload_receipts
    WHEN NOT EXISTS (
      SELECT 1 FROM sessions s
       WHERE s.id = OLD.session_id
         AND s.status != 'active'
    )
    OR EXISTS (
      SELECT 1 FROM workload_nudge_facts nf WHERE nf.receipt_id = OLD.receipt_id
    )
    OR EXISTS (
      SELECT 1 FROM bridge_candidate_receipts bcr WHERE bcr.receipt_id = CAST(OLD.receipt_id AS TEXT)
    )
    BEGIN
      SELECT RAISE(ABORT, 'workload_receipts is append-only');
    END;

    DROP TRIGGER IF EXISTS workload_narrowings_append_only_delete;
    CREATE TRIGGER workload_narrowings_append_only_delete
    BEFORE DELETE ON workload_narrowings
    WHEN NOT EXISTS (
      SELECT 1 FROM sessions s
       WHERE s.id = OLD.session_id
         AND s.status != 'active'
    )
    BEGIN
      SELECT RAISE(ABORT, 'workload_narrowings is append-only');
    END;
  `);
  _retentionTriggersDb = db;
}

/**
 * Override {@link WORKLOAD_RETENTION}'s quotas for a test. Call with no
 * overrides (or `{}`) to reset to the defaults.
 * @param {{endedLaunchesPerProject?: number, receiptsPerEndedLaunch?: number,
 *   narrowingsPerEndedLaunch?: number}} [overrides] - Fields to replace
 * @returns {void}
 */
function _setRetention(overrides = {}) {
  _retention = { ...WORKLOAD_RETENTION, ...overrides };
  const db = store.getDb();
  if (db) ensureWorkloadRetentionTriggers(db);
}

/**
 * Whether a `workload_receipts.receipt_id` is still referenced by
 * `workload_nudge_facts` or `bridge_candidate_receipts`, and so must stay
 * append-only regardless of how old its launch ranks.
 * @param {object} db - An open database handle
 * @param {number} receiptId - The receipt's `receipt_id`
 * @returns {boolean}
 */
function _receiptReferenced(db, receiptId) {
  if (db.prepare('SELECT 1 FROM workload_nudge_facts WHERE receipt_id = ?').get(receiptId)) return true;
  return !!db.prepare('SELECT 1 FROM bridge_candidate_receipts WHERE receipt_id = ?').get(String(receiptId));
}

/**
 * Delete every `workload_receipts` row of one ended `(session_id, launch_id)`
 * pair beyond the newest `keep`, skipping a row {@link _receiptReferenced}
 * still protects. Ranks rows `seq DESC, receipt_id DESC` (`seq` is the
 * per-launch sequence; `receipt_id` the tiebreak).
 * @param {object} db - An open database handle
 * @param {number} sessionId - The pair's `session_id`
 * @param {string} launchId - The pair's `launch_id`
 * @param {number} keep - How many of the newest rows to keep (`0` keeps none)
 * @returns {void}
 */
function _pruneReceipts(db, sessionId, launchId, keep) {
  const ids = db.prepare(
    'SELECT receipt_id FROM workload_receipts WHERE session_id = ? AND launch_id = ? ORDER BY seq DESC, receipt_id DESC'
  ).all(sessionId, launchId).map((r) => r.receipt_id);
  const drop = ids.slice(keep).filter((id) => !_receiptReferenced(db, id));
  if (drop.length === 0) return;
  db.prepare(`DELETE FROM workload_receipts WHERE receipt_id IN (${drop.map(() => '?').join(',')})`).run(...drop);
}

/**
 * Delete every `workload_narrowings` row of one ended `(session_id,
 * launch_id)` pair beyond the newest `keep`. Ranks rows `narrowing_id DESC`
 * (the table has no `seq` column).
 * @param {object} db - An open database handle
 * @param {number} sessionId - The pair's `session_id`
 * @param {string} launchId - The pair's `launch_id`
 * @param {number} keep - How many of the newest rows to keep (`0` keeps none)
 * @returns {void}
 */
function _pruneNarrowings(db, sessionId, launchId, keep) {
  const ids = db.prepare(
    'SELECT narrowing_id FROM workload_narrowings WHERE session_id = ? AND launch_id = ? ORDER BY narrowing_id DESC'
  ).all(sessionId, launchId).map((r) => r.narrowing_id);
  const drop = ids.slice(keep);
  if (drop.length === 0) return;
  db.prepare(`DELETE FROM workload_narrowings WHERE narrowing_id IN (${drop.map(() => '?').join(',')})`).run(...drop);
}

/**
 * Prune ended-launch `workload_receipts`/`workload_narrowings` history for
 * one project down to {@link WORKLOAD_RETENTION}'s (or an overridden)
 * quotas. For that project's ended `(session_id, launch_id)` pairs — ranked
 * newest-first by the latest `received_at`/`created_at` timestamp each pair
 * produced (never by raw `receipt_id`/`narrowing_id` alone: those are
 * independent sequences on different tables and are not comparable to each
 * other), with deterministic tie-breakers when timestamps collide —
 * `session_id DESC, last_receipt_id DESC, last_narrowing_id DESC,
 * launch_id DESC` (Architect Ruling `A485-1918`, amended) — so a tie at the
 * `endedLaunchesPerProject` boundary has one defined outcome, never
 * SQLite's unspecified ordering among equal `ORDER BY` keys — the newest
 * `endedLaunchesPerProject` keep their newest
 * `receiptsPerEndedLaunch` receipts and `narrowingsPerEndedLaunch`
 * narrowings; pairs ranked beyond that keep none. A referenced receipt is
 * never deleted regardless of rank. Runs inside its own `SAVEPOINT` so a
 * failure partway through rolls back cleanly without touching the caller's
 * own transaction.
 * @param {{projectId?: number}} [input] - The project to prune; a no-op when omitted
 * @returns {void}
 */
function pruneWorkloadHistory({ projectId } = {}) {
  if (!projectId) return;
  const db = store.getDb();
  if (!db) return;
  ensureWorkloadRetentionTriggers(db);

  // Ranked by timestamp, never by raw row id: `receipt_id` and `narrowing_id`
  // are independent autoincrement sequences on different tables, so comparing
  // them directly would let an old, receipt-heavy launch outrank a genuinely
  // newer launch that only wrote a narrowing (PRR-A, #1918 round 1).
  const pairs = db.prepare(`
    SELECT session_id, launch_id, MAX(last_at) AS last_at,
           MAX(last_receipt_id) AS last_receipt_id, MAX(last_narrowing_id) AS last_narrowing_id
      FROM (
        SELECT session_id, launch_id, MAX(received_at) AS last_at,
               MAX(receipt_id) AS last_receipt_id, 0 AS last_narrowing_id
          FROM workload_receipts r
         WHERE r.project_id = ?
           AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = r.session_id AND s.status != 'active')
         GROUP BY session_id, launch_id
        UNION ALL
        SELECT session_id, launch_id, MAX(created_at) AS last_at,
               0 AS last_receipt_id, MAX(narrowing_id) AS last_narrowing_id
          FROM workload_narrowings n
         WHERE n.project_id = ?
           AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = n.session_id AND s.status != 'active')
         GROUP BY session_id, launch_id
      )
    GROUP BY session_id, launch_id
    ORDER BY last_at DESC, session_id DESC, last_receipt_id DESC, last_narrowing_id DESC, launch_id DESC
  `).all(projectId, projectId);

  db.exec('SAVEPOINT workload_retention');
  try {
    pairs.forEach(({ session_id, launch_id }, rank) => {
      const within = rank < _retention.endedLaunchesPerProject;
      _pruneReceipts(db, session_id, launch_id, within ? _retention.receiptsPerEndedLaunch : 0);
      _pruneNarrowings(db, session_id, launch_id, within ? _retention.narrowingsPerEndedLaunch : 0);
    });
    db.exec('RELEASE workload_retention');
  } catch (err) {
    try {
      db.exec('ROLLBACK TO workload_retention');
      db.exec('RELEASE workload_retention');
    } catch { /* the caller's own transaction, if any, decides what happens next */ }
    throw err;
  }
}

if (store.workloadReceipts) {
  store.workloadReceipts._setRetention = _setRetention;
  store.workloadReceipts.prune = pruneWorkloadHistory;
}

/**
 * Record a receipt from `POST /api/tc/workload`.
 * @param {{req: object, body: *, access?: object, nowMs?: number}} input - The request, its parsed
 *   body, and (for tests) a pre-resolved access and a clock
 * @returns {{status: number, body: object}}
 */
function record({ req, body, access = sharedDocsAccess.resolveAccess(req), nowMs = Date.now() }) {
  const triggersDb = store.getDb();
  if (triggersDb) ensureWorkloadRetentionTriggers(triggersDb);
  const refusal = bindingRefusal(access);
  if (refusal) return refusal;
  if (!_fromTcClient(req.headers || {})) {
    return _refuse(403, 'WORKLOAD_BINDING_REQUIRED',
      'Workload is written only by the tc client (`tc workload set`), which names itself and its verb.',
      { reason: 'tc-client-required' });
  }
  const checked = validate(body);
  if (!checked.ok) return _refuse(checked.status, checked.code, checked.message);
  const v = checked.value;

  // #1976 — the Workload Completion Gate: asserting the lane is done or safe
  // to clear while a reply-required Medusa message still sits unanswered
  // would hand an operator a false "nothing outstanding" read, with the
  // sender left blocked. workload-set itself is never coordinator-gated
  // (#2032's gate explicitly exempts it), so this is the one place that
  // catches it.
  if (v.state === 'complete' || v.clearance === 'safe-to-clear') {
    // A stopped listener's getStatus() goes OFF_STATUS (workspaceId: null) —
    // that is listener liveness, not identity. The registry entry outlives
    // the listener, so a lane that read a reply-required message, then
    // turned its listener off, must not pass this gate on an empty
    // workspaceId; fall back to the durable registry mapping (R-Gate Round
    // 2, matching lib/session-finalize.js's own resolution).
    const project = store.projects.get(access.projectId);
    const workspaceId = medusa.getStatus(access.sessionId).workspaceId
      || (project ? medusaRegistry.getWorkspaceId(project.path, access.sessionId) : null);
    // hubBoundOnly: true — a send whose Hub outcome was never bound never
    // reached this lane's inbox, so it cannot read or reply to it and does
    // not owe anything on it (same exclusion, same reason, as
    // lib/session-finalize.js's own owed-reply check).
    const owed = workspaceId
      ? store.medusaExchanges.listOpenForRecipient(workspaceId, { hubBoundOnly: true }).filter(medusaExchanges.isOwedReply)
      : [];
    if (owed.length > 0) {
      return _refuse(409, 'WORKLOAD_OWED_REPLY_OUTSTANDING',
        `Cannot assert ${v.state === 'complete' ? 'state complete' : 'clearance safe-to-clear'} while reply-required Medusa `
          + `message(s) remain unanswered (${owed.map((x) => x.hub_id).join(', ')}). Reply first with `
          + 'tc message send --in-reply-to <id> <sender> "<reply>" (see tc message owed).',
        { hubIds: owed.map((x) => x.hub_id) });
    }
  }

  const open = store.control.getOpenForProject(access.projectId);
  const boundAssignment = open && open.bound_launch_id === access.launchId ? open : null;
  const assignmentId = boundAssignment ? boundAssignment.assignment_id : null;
  const assignmentGeneration = boundAssignment && Number.isInteger(boundAssignment.state_generation)
    ? boundAssignment.state_generation : null;

  const result = store.workloadReceipts.append({
    project_id: access.projectId,
    session_id: access.sessionId,
    launch_id: access.launchId,
    assignment_id: assignmentId,
    state: v.state,
    clearance: v.clearance,
    summary: v.summary,
    wait_kind: v.wait,
    wait_detail: v.waitDetail,
    // Keep the generation observed when the writer resolved its bound
    // assignment. A delayed writer must not inherit a newer generation merely
    // because its receipt is appended after that generation's event.
    refs_json: JSON.stringify({ ...v.refs, assignmentGeneration }),
    branch: v.branch,
    head_sha: v.head,
    source: 'tc-cli',
    received_at: new Date(nowMs).toISOString()
  }, { minIntervalMs: MIN_INTERVAL_MS, nowMs });

  if (result.busy) {
    log.warn('workload receipt refused: the store stayed locked through the retry', {
      projectId: access.projectId, sessionId: access.sessionId, launchId: access.launchId
    });
    return _refuse(503, 'WORKLOAD_BUSY',
      'Another write held the store twice in a row; nothing was recorded. Retry the same command.');
  }
  if (result.rateLimited) {
    return _refuse(429, 'WORKLOAD_RATE',
      `One workload receipt per second per lane; retry in ${result.retryAfterMs} ms.`,
      { retryAfterMs: result.retryAfterMs });
  }
  try {
    module.exports.pruneWorkloadHistory({ projectId: access.projectId });
  } catch (err) {
    log.warn('workload retention prune failed after a successful receipt write', {
      projectId: access.projectId, error: err.message
    });
  }
  return { status: 201, body: { receipt: toView(result.row) } };
}

/**
 * The caller's own lane: its newest receipt, from `GET /api/tc/workload`.
 * @param {{req: object, access?: object}} input - The request (and, for tests, a pre-resolved access)
 * @returns {{status: number, body: object}}
 */
function readOwn({ req, access = sharedDocsAccess.resolveAccess(req) }) {
  const refusal = bindingRefusal(access);
  if (refusal) return refusal;
  return { status: 200, body: { receipt: toView(store.workloadReceipts.latestForLaunch(access.launchId)) } };
}

/**
 * Release a Builder lane's exact merge-wait receipt after its PR lands.
 *
 * Receipts are append-only, so a successful transition appends a new
 * `complete`/`safe-to-clear` receipt derived from the exact current receipt.
 * The compare and append share the store transaction: a concurrent workload
 * write, assignment change, or launch rebind wins and leaves this receipt
 * untouched. No lifecycle surface is imported or called here.
 *
 * @param {{projectId: number, launchId: string, prNumber: number, headSha: string, landedSha: string}} input
 * @param {{nowMs?: number}} [opts]
 * @returns {Promise<{released: boolean, code: string, receipt?: object, notified: boolean, diagnostic?: string}>}
 */
async function releaseMergedPrReceipt(input, { nowMs = Date.now() } = {}) {
  const p = input || {};
  const valid = Number.isInteger(p.projectId) && p.projectId > 0
    && typeof p.launchId === 'string' && p.launchId.length > 0
    && Number.isInteger(p.prNumber) && p.prNumber > 0
    && typeof p.headSha === 'string' && /^[0-9a-f]{40}$/.test(p.headSha)
    && typeof p.landedSha === 'string' && /^[0-9a-f]{40}$/.test(p.landedSha);
  if (!valid) return _mergeReleaseRefusal('invalid-merge-identity', 'merge identity is incomplete or malformed');

  let session = null;
  let project = null;
  let workspaceId = null;
  try {
    const sequence = store.launchSequences.getByLaunchId(p.launchId);
    if (!sequence || sequence.projectId !== p.projectId || !sequence.sessionId
        || !Number.isInteger(sequence.revision) || sequence.revision < 1) {
      return _mergeReleaseRefusal('launch-context-missing', 'the originating ready launch context could not be verified');
    }
    session = store.sessions.get(sequence.sessionId);
    project = store.projects.get(p.projectId);
    if (!session || session.status !== store.SESSION_STATUS.ACTIVE || session.projectId !== p.projectId
        || !project || !project.path) {
      return _mergeReleaseRefusal('checkout-context-missing', 'the originating live session or project checkout is missing');
    }
    workspaceId = _mergeReleaseInternals.workspaceId(project, session.id);
    if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
      return _mergeReleaseRefusal('workspace-missing', 'the originating lane has no verified notification workspace');
    }

    const laneContext = _mergeReleaseInternals.laneContext(session, project.name);
    const engine = laneContext && laneContext.lane && laneContext.lane.engine;
    const rawReceipt = store.workloadReceipts.latestForLaunch(p.launchId);
    if (!rawReceipt || !laneContext || laneContext.launchId !== p.launchId
        || laneContext.receiptId !== rawReceipt.receipt_id) {
      return _mergeReleaseRefusal('receipt-not-latest', 'the lane context does not identify the latest workload receipt');
    }
    if (session.status !== store.SESSION_STATUS.ACTIVE || engine?.activity !== 'at-rest'
        || engine?.provenance !== 'engine-observed' || !Number.isFinite(engine?.ageSeconds)
        || engine.ageSeconds < 0 || engine.ageSeconds > 30
        || !Number.isFinite(Date.parse(engine?.observedAt || ''))) {
      return _mergeReleaseRefusal('lane-not-at-rest', 'fresh engine observation does not prove that the originating lane is at rest');
    }
    if (!rawReceipt.branch || !isValidBranchName(rawReceipt.branch)
        || rawReceipt.head_sha !== p.headSha || !/^[0-9a-f]{40}$/.test(rawReceipt.head_sha || '')) {
      return _mergeReleaseRefusal('checkout-metadata-mismatch', 'the latest receipt lacks matching branch/head checkout metadata');
    }
    let refs;
    try { refs = JSON.parse(rawReceipt.refs_json); } catch { refs = null; }
    if (rawReceipt.project_id !== p.projectId || rawReceipt.session_id !== session.id
        || rawReceipt.launch_id !== p.launchId || rawReceipt.state !== 'waiting-external'
        || rawReceipt.wait_kind !== 'merge' || !refs || !Array.isArray(refs.prs)
        || !refs.prs.includes(p.prNumber)) {
      return _mergeReleaseRefusal('receipt-does-not-match-merge', 'the latest receipt is not waiting on this exact PR');
    }
    if (!rawReceipt.assignment_id || !Number.isInteger(refs.assignmentGeneration)
        || refs.assignmentGeneration < 1) {
      return _mergeReleaseRefusal('assignment-missing', 'the latest receipt has no assignment generation to compare');
    }
    const workspaceMessages = store.medusaExchanges.listOpenForRecipient(workspaceId, { hubBoundOnly: true });
    if (workspaceMessages.some(medusaExchanges.isOwedReply)) {
      return _mergeReleaseRefusal('reply-required-message-open', 'the originating lane still owes a reply-required message');
    }

    const receiptTime = Date.parse(rawReceipt.received_at);
    const result = store.launchSequences.transaction(() => {
      const db = store.getDb();
      const current = db.prepare('SELECT * FROM workload_receipts WHERE launch_id = ? ORDER BY seq DESC LIMIT 1').get(p.launchId);
      const currentSequence = store.launchSequences.getByLaunchId(p.launchId);
      const currentSession = store.sessions.get(session.id);
      const assignment = store.control.getAssignment(rawReceipt.assignment_id);
      const latestEvent = store.control.latestStateEvent(rawReceipt.assignment_id);
      const sameReceipt = current && current.receipt_id === rawReceipt.receipt_id && current.seq === rawReceipt.seq
        && current.project_id === rawReceipt.project_id && current.session_id === rawReceipt.session_id
        && current.launch_id === rawReceipt.launch_id && current.clearance === rawReceipt.clearance
        && current.assignment_id === rawReceipt.assignment_id && current.state === rawReceipt.state
        && current.wait_kind === rawReceipt.wait_kind && current.refs_json === rawReceipt.refs_json
        && current.branch === rawReceipt.branch && current.head_sha === rawReceipt.head_sha
        && current.received_at === rawReceipt.received_at;
      const generationMatches = assignment && assignment.project_id === p.projectId
        && assignment.state === 'active' && assignment.state_generation > 0
        && refs.assignmentGeneration === assignment.state_generation
        && assignment.bound_session_id === session.id && assignment.bound_launch_id === p.launchId
        && latestEvent && latestEvent.state_generation === assignment.state_generation
        && Number.isFinite(receiptTime);
      if (!sameReceipt || !currentSequence || currentSequence.projectId !== p.projectId
          || currentSequence.sessionId !== session.id || currentSequence.revision !== sequence.revision
          || !currentSession || currentSession.status !== store.SESSION_STATUS.ACTIVE
          || !generationMatches) {
        return { released: false, code: 'compare-and-set-mismatch', diagnostic: 'receipt, launch, session or assignment generation changed before release' };
      }
      const seq = current.seq + 1;
      const summary = `PR #${p.prNumber} merged as ${p.landedSha}; exact merge wait released`;
      // The table intentionally remains append-only and its existing source
      // enum is `tc-cli`; this derived receipt preserves that ledger contract
      // while its summary identifies the merge-queue transition explicitly.
      const inserted = db.prepare(
        'INSERT INTO workload_receipts (project_id, session_id, launch_id, assignment_id, seq, state, clearance, '
        + 'summary, wait_kind, wait_detail, refs_json, branch, head_sha, source, received_at) '
        + "VALUES (?, ?, ?, ?, ?, 'complete', 'safe-to-clear', ?, NULL, NULL, ?, ?, ?, 'tc-cli', ?)"
      ).run(p.projectId, session.id, p.launchId, rawReceipt.assignment_id, seq, summary,
        current.refs_json, current.branch, current.head_sha, new Date(nowMs).toISOString());
      return { released: true, code: 'released', receiptId: Number(inserted.lastInsertRowid), seq, summary };
    });
    if (!result.released) return _mergeReleaseRefusal(result.code, result.diagnostic, workspaceId);

    const hint = `Lane observed at rest ${engine.ageSeconds}s ago; that observation is advisory beyond the release check. No clear, stop, finalize or relaunch was performed.`;
    const notification = `[TangleClaw] PR #${p.prNumber} merged as ${p.landedSha}. Its exact merge-wait receipt was released for dispatch. ${hint}`;
    let notified = false;
    try {
      await _mergeReleaseInternals.sendMessage({ to: workspaceId, message: notification });
      notified = true;
    } catch (err) {
      log.warn('A merged PR receipt was released, but its lane notification failed', {
        projectId: p.projectId, sessionId: session.id, prNumber: p.prNumber, error: err.message
      });
    }
    return { released: true, code: 'released', receipt: { receiptId: result.receiptId, seq: result.seq, summary: result.summary }, notified };
  } catch (err) { // prawduct:allow prawduct/broad-except -- the landing already happened; release failures are diagnostic-only and must never undo or obscure it
    log.warn('Could not evaluate a Builder workload receipt after PR merge; leaving its receipt unchanged', {
      projectId: p.projectId, launchId: p.launchId, prNumber: p.prNumber, error: err.message
    });
    return { released: false, code: 'release-check-failed', notified: false, diagnostic: err.message };
  }
}

/**
 * A fail-closed merge-release refusal: notify when the originating workspace
 * is known, and otherwise leave only a structured diagnostic in this server's
 * log. This path has no lifecycle authority.
 * @param {string} code
 * @param {string} diagnostic
 * @param {string|null} [workspaceId]
 * @returns {Promise<object>}
 */
async function _mergeReleaseRefusal(code, diagnostic, workspaceId = null) {
  log.warn('Builder workload receipt was not released after PR merge', { code, diagnostic });
  let notified = false;
  if (workspaceId) {
    try {
      await _mergeReleaseInternals.sendMessage({
        to: workspaceId,
        message: `[TangleClaw] A merge completed, but its Builder wait receipt was left unchanged (${code}): ${diagnostic}. No lifecycle action was performed.`
      });
      notified = true;
    } catch (err) {
      log.warn('Could not notify the originating Builder about a refused merge-receipt release', { code, error: err.message });
    }
  }
  return { released: false, code, notified, diagnostic };
}

/**
 * Record an operator narrowing of a lane's composed verdict, or clear one
 * (ADR 0020 §7), from `POST /api/tc/workload/narrowing`. Operator only, with
 * the same proof tiers as control: a verified account session, or an install
 * whose auth gate is deliberately open. A narrowing only ever lowers a verdict;
 * this route has no way to raise one.
 * @param {{caller: object, body: *, nowMs?: number}} input - `caller` from
 *   `control-auth#resolveControlCaller`; the parsed body; a clock for tests
 * @returns {{status: number, body: object}}
 */
function recordNarrowing({ caller, body, nowMs = Date.now() }) {
  const triggersDb = store.getDb();
  if (triggersDb) ensureWorkloadRetentionTriggers(triggersDb);
  if (caller.kind === 'operator-unverifiable') {
    return _refuse(503, 'OPERATOR_UNVERIFIABLE', `The operator cannot be verified: ${caller.reason}.`);
  }
  if (caller.kind !== 'operator') {
    return _refuse(403, 'OPERATOR_ONLY',
      'Only the operator can narrow a lane\'s workload verdict. No session, ProjectManager or Architect can.');
  }
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  const allowed = ['sessionId', 'capClearance', 'forceUnknown', 'clear', 'reason'];
  if (!b) return _refuse(400, 'WORKLOAD_BAD_BODY', 'The body must be a JSON object.');
  for (const key of Object.keys(b)) {
    if (!allowed.includes(key)) return _refuse(400, 'WORKLOAD_BAD_BODY', `"${key}" is not a narrowing field. Allowed: ${allowed.join(', ')}.`);
  }
  if (!Number.isInteger(b.sessionId) || b.sessionId < 1) {
    return _refuse(400, 'WORKLOAD_BAD_BODY', 'sessionId must be the target session\'s id.');
  }
  for (const flag of ['capClearance', 'forceUnknown', 'clear']) {
    if (b[flag] !== undefined && typeof b[flag] !== 'boolean') {
      return _refuse(400, 'WORKLOAD_BAD_BODY', `${flag} must be true or false.`);
    }
  }
  if (typeof b.reason !== 'string' || b.reason.trim() === '' || b.reason.length > 200 || !isSafeText(b.reason)) {
    return _refuse(400, 'WORKLOAD_BAD_BODY',
      'reason must be one line of 1–200 characters, with no control, format, invisible or line-separator characters, and at least one visible character.');
  }
  const narrows = b.capClearance === true || b.forceUnknown === true;
  if (b.clear === true && narrows) {
    return _refuse(400, 'WORKLOAD_BAD_BODY', 'Send clear, or capClearance/forceUnknown, not both.');
  }
  if (b.clear !== true && !narrows) {
    return _refuse(400, 'WORKLOAD_BAD_BODY', 'Say what to narrow (capClearance and/or forceUnknown), or clear: true.');
  }
  const session = store.sessions.get(b.sessionId);
  if (!session) return _refuse(404, 'SESSION_NOT_FOUND', `No session ${b.sessionId}.`);
  if (session.status !== store.SESSION_STATUS.ACTIVE) {
    return _refuse(409, 'SESSION_NOT_ACTIVE', 'A narrowing applies to a live launch; this session has ended.');
  }
  const sequence = store.launchSequences.getBySession(session.id);
  if (!sequence) return _refuse(409, 'SESSION_NOT_BOUND', 'This session has no launch to narrow.');
  const row = store.workloadReceipts.appendNarrowing({
    project_id: session.projectId,
    session_id: session.id,
    launch_id: sequence.launchId,
    action: b.clear === true ? 'clear' : 'narrow',
    cap_clearance: b.capClearance === true,
    force_unknown: b.forceUnknown === true,
    reason: b.reason,
    operator_proof: caller.actor.operatorProof,
    created_at: new Date(nowMs).toISOString()
  });
  try {
    module.exports.pruneWorkloadHistory({ projectId: session.projectId });
  } catch (err) {
    log.warn('workload retention prune failed after a successful narrowing write', {
      projectId: session.projectId, error: err.message
    });
  }
  return {
    status: 201,
    body: {
      narrowing: {
        sessionId: row.session_id,
        action: row.action,
        capClearance: row.cap_clearance === 1,
        forceUnknown: row.force_unknown === 1,
        reason: row.reason,
        operatorProof: row.operator_proof,
        at: row.created_at
      }
    }
  };
}

module.exports = {
  recordNarrowing,
  SCHEMA,
  STATES,
  CLEARANCES,
  WAIT_KINDS,
  CLIENT_KEYS,
  SERVER_OWNED_KEYS,
  MIN_INTERVAL_MS,
  LIMITS,
  validate,
  isValidBranchName,
  isSafeText,
  UNSAFE_TEXT,
  VISIBLE_TEXT,
  bindingRefusal,
  toView,
  record,
  readOwn,
  releaseMergedPrReceipt,
  _mergeReleaseInternals,
  WORKLOAD_RETENTION,
  ensureWorkloadRetentionTriggers,
  _setRetention,
  pruneWorkloadHistory
};
