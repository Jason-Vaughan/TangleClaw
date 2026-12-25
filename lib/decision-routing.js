'use strict';

/**
 * Durable interactive decision requests (#2037, v5.57.0 Wave 1 Car 57-D).
 *
 * Self-contained, same shape as `lib/permission-requests.js`: this module owns
 * its own storage via `ensureDecisionSchema`, applied additively
 * (`CREATE TABLE IF NOT EXISTS`) on `store.getDb()` — it never touches
 * `lib/store/_schema.js`, so there is no startup wiring to add there.
 *
 * Scope boundary (recorded in `.prawduct/artifacts/build-plan.md`, flagged in
 * the PR body): this car builds the durable record and its CRUD/answer
 * routes only. Detecting a native structured prompt in an engine's pane,
 * pushing the decision through Medusa/Discord, resuming the paused session,
 * and timed auto-escalation are other Wave 1 cars' work — the issue's own
 * "Routing and resume" section spans all of them, this file spans none.
 *
 * Authority enforcement: EVERY decision is Operator-only to answer,
 * regardless of `requiredAuthority` — including `autonomous-within-lease`.
 *
 * Two PRR-B review rounds on #2037 found this is not a shortcut, it is the
 * only safe answer given what exists today. Round 1's `autonomous-within-lease`
 * design let the requesting session self-answer when its own project-config
 * allowlist named the decision's `gate` — closed by gating that config field
 * to the operator (#2037, Round 2). Round 2 then found that gate itself
 * meaningless: the session answering its own decision runs with
 * `cwd === project.path` and can write `.tangleclaw/project.json` directly on
 * disk, bypassing the HTTP PATCH admission check entirely — the real security
 * boundary was never the API, since the project's own checkout file is not a
 * place a project's own session can be kept out of. Round 2 separately found
 * `gate`/`reversible` were never verified against anything: a session could
 * label any prompt with any gate name and claim reversible, so even a
 * server-stored allowlist would only authenticate a free-text label, not the
 * actual action. Building this safely needs a server-verified scoped
 * action/lease the `gate` name resolves to — not a config value in any form —
 * which is new infrastructure, not a fix to what is here.
 *
 * So self-answering is removed rather than patched a third time. `gate` and
 * `reversible` remain on the record as descriptive metadata, and
 * `requiredAuthority`/`decisionAuthorityPolicy` still record WHICH class a
 * decision belongs to for routing — but every class, including
 * `autonomous-within-lease`, answers through the Operator alone, with ONE
 * server-verified exception built by #3831 (v6.8.20 W1-E):
 *
 * A **delegated release-lease exercise**. `lib/release-leases.js` is the
 * "server-verified scoped action/lease" the paragraph above asked for. An
 * Operator mints a lease in the server DB naming which project may approve
 * (`approverProjectId`), which scope (`release-cut:patch` only) and which exact
 * forward-patch versions from the server-trusted root `version.json`. That
 * project's verified launch may then answer ANOTHER project's decision through
 * the same `POST /api/decisions/:id/answer`, carrying `leaseId` and a canonical
 * structured proof whose receipt ids the server verifies against its own
 * append-only `release_qualification_receipts`. The answer is recorded under
 * the surface `delegated_release_lease`, never falsely as `operator`, and the
 * whole exercise — gate, lease, proof, `uses` increment, decision update,
 * event row, audit row — runs in ONE `BEGIN IMMEDIATE` transaction. Nothing
 * about the `gate` string, the project's config or the caller's prose enters
 * that check; see {@link answerDecisionRequest}.
 *
 * **Closing without an answer.** A request the situation has settled is closed
 * by {@link supersedeDecisionRequest}, which records why and no answer. The one
 * `gate` name with an effect is `deploy`: `lib/deploy-decisions.js` closes such
 * a request once the commit it names is installed (#4034). The name grants
 * nothing there either; it only selects which requests are looked at.
 *
 * @module lib/decision-routing
 */

const crypto = require('node:crypto');
const store = require('./store');
const projectConfig = require('./project-config');
const sharedDocsAccess = require('./shared-docs-access');
const releaseLeases = require('./release-leases');
const { route, jsonResponse, errorResponse } = require('./routes/_kernel');
const { _requireOperatorWrite, coordinatorGateRefused } = require('./routes/_callers');

/** Every state a decision request may be in. */
const STATES = Object.freeze({
  WAITING_DECISION: 'waiting_decision',
  ANSWERED: 'answered',
  EXPIRED: 'expired',
  SUPERSEDED: 'superseded'
});

/** States a decision can no longer be answered from. */
const TERMINAL_STATES = Object.freeze([STATES.ANSWERED, STATES.EXPIRED, STATES.SUPERSEDED]);

/** The authority classes the issue names; who may actually answer each is in the module docstring. */
const AUTHORITY_CLASSES = Object.freeze(['human', 'architect', 'pm', 'role-based', 'autonomous-within-lease']);

/**
 * Who answered, as `answered_by_surface` restricts it: the Operator, or a
 * server-verified delegated release-lease exercise (#3831). An ordinary
 * (non-lease) answer is strictly `'operator'`; the delegated surface is set
 * only by {@link answerDecisionRequest}'s lease path, never by a route caller
 * naming it.
 */
const ANSWER_SURFACES = Object.freeze(['operator', 'delegated_release_lease']);

/** The surface a delegated lease exercise is recorded under. */
const DELEGATED_SURFACE = 'delegated_release_lease';

/** The indexes both tables carry; recreated by name after a rebuild. */
const INDEX_NAMES = Object.freeze([
  'idx_decision_requests_session', 'idx_decision_requests_project', 'idx_decision_request_events_decision'
]);

/** What to do next, named once per failure code so every caller gives the same answer. */
const RECOVERY = Object.freeze({
  DECISION_REQUEST_EXPIRED: 'this decision expired before it was answered; ask a new decision request',
  DECISION_LAUNCH_SUPERSEDED: 'the requesting session is no longer current; ask a new decision request from the live session',
  DECISION_REQUEST_CLOSED: 'nothing is left to answer; if the question still stands, the session that asked can raise a new decision request'
});

/**
 * Seams for tests: the clock, the id source, and a hook run inside the
 * delegated-exercise transaction just before COMMIT (a test throws from it
 * to prove the whole exercise rolls back as one).
 */
const _internal = {
  now: () => new Date().toISOString(),
  id: () => `dec_${crypto.randomBytes(12).toString('hex')}`,
  /** @type {null|function(): void} */
  beforeDelegatedCommit: null,
  /** @type {null|function(): void} Same hook for the legacy-CHECK rebuild migration. */
  beforeMigrationCommit: null
};

/**
 * A refusal, in the one shape every write and read answers with.
 * @param {string} code - One of this module's named failure codes
 * @param {string} message - What was refused and why, for a person
 * @param {object} [extra] - Further fields for the caller (e.g. `request`)
 * @returns {{ok: false, code: string, message: string}}
 */
function _refuse(code, message, extra) {
  return { ok: false, code, message, recovery: RECOVERY[code] || null, ...(extra || {}) };
}

/**
 * The DDL for `decision_requests`, under the table name given, so the same
 * text builds the live table and a rebuild's replacement. Both surface
 * columns admit exactly {@link ANSWER_SURFACES}.
 * @param {string} [table] - Defaults to `decision_requests`
 * @returns {string}
 */
function _decisionRequestsDdl(table = 'decision_requests') {
  return `
    CREATE TABLE IF NOT EXISTS ${table} (
      decision_id       TEXT    PRIMARY KEY CHECK (length(decision_id) BETWEEN 1 AND 64),
      idem_key          TEXT    NOT NULL CHECK (length(idem_key) BETWEEN 1 AND 128),
      project_id        INTEGER NOT NULL,
      session_id        INTEGER NOT NULL,
      launch_id         TEXT    NOT NULL CHECK (length(launch_id) BETWEEN 1 AND 128),
      head_sha          TEXT    CHECK (head_sha IS NULL OR length(head_sha) <= 64),
      prompt            TEXT    NOT NULL CHECK (length(prompt) BETWEEN 1 AND 4000),
      choices_json      TEXT    NOT NULL CHECK (length(choices_json) BETWEEN 1 AND 4000),
      recommendation    TEXT    CHECK (recommendation IS NULL OR length(recommendation) <= 2000),
      prompt_digest     TEXT    NOT NULL CHECK (length(prompt_digest) = 64),
      required_authority TEXT  NOT NULL CHECK (required_authority IN ('human','architect','pm','role-based','autonomous-within-lease')),
      gate              TEXT    NOT NULL CHECK (length(gate) BETWEEN 1 AND 100),
      reversible        INTEGER NOT NULL CHECK (reversible IN (0, 1)),
      state             TEXT    NOT NULL DEFAULT 'waiting_decision'
                                 CHECK (state IN ('waiting_decision','answered','expired','superseded')),
      deadline_at       TEXT    NOT NULL,
      answered_at       TEXT,
      answered_by_surface TEXT  CHECK (answered_by_surface IS NULL OR answered_by_surface IN ('operator', 'delegated_release_lease')),
      answered_by_actor TEXT    CHECK (answered_by_actor IS NULL OR length(answered_by_actor) <= 200),
      answer            TEXT    CHECK (answer IS NULL OR length(answer) <= 500),
      audit_rationale   TEXT    CHECK (audit_rationale IS NULL OR length(audit_rationale) <= 2000),
      created_at        TEXT    NOT NULL,
      updated_at        TEXT    NOT NULL,
      -- A request is "decided" exactly when it carries an answer; expiry and
      -- supersession are not decisions, so neither sets answered_at.
      CHECK ((state = 'answered') = (answered_at IS NOT NULL)),
      CHECK ((state = 'answered') = (answered_by_surface IS NOT NULL)),
      UNIQUE (project_id, idem_key)
    );
  `;
}

/**
 * The DDL for `decision_request_events`, under the table name given.
 * @param {string} [table] - Defaults to `decision_request_events`
 * @returns {string}
 */
function _decisionRequestEventsDdl(table = 'decision_request_events') {
  return `
    CREATE TABLE IF NOT EXISTS ${table} (
      event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
      decision_id TEXT    NOT NULL CHECK (length(decision_id) <= 64),
      kind        TEXT    NOT NULL CHECK (kind IN ('created','answered','expired','superseded')),
      surface     TEXT    CHECK (surface IS NULL OR surface IN ('operator', 'delegated_release_lease')),
      actor       TEXT    CHECK (actor IS NULL OR length(actor) <= 200),
      detail      TEXT,
      recorded_at TEXT    NOT NULL
    );
  `;
}

/**
 * The three indexes, by their fixed names, on the live table names.
 * @returns {string}
 */
function _indexesDdl() {
  return `
    CREATE INDEX IF NOT EXISTS idx_decision_requests_session
      ON decision_requests(session_id, state);

    CREATE INDEX IF NOT EXISTS idx_decision_requests_project
      ON decision_requests(project_id, state);

    CREATE INDEX IF NOT EXISTS idx_decision_request_events_decision
      ON decision_request_events(decision_id, recorded_at);
  `;
}

/**
 * The DDL for both tables and their indexes. Purely additive (`IF NOT EXISTS`
 * throughout) — safe to run on every call, so {@link ensureDecisionSchema}
 * never needs to know whether it already ran.
 * @returns {string}
 */
function _tablesDdl() {
  return `${_decisionRequestsDdl()}\n${_decisionRequestEventsDdl()}\n${_indexesDdl()}`;
}

/** The column lists copied verbatim during a rebuild, in each table's declared order. */
const _REQUEST_COLUMNS = Object.freeze([
  'decision_id', 'idem_key', 'project_id', 'session_id', 'launch_id', 'head_sha', 'prompt', 'choices_json',
  'recommendation', 'prompt_digest', 'required_authority', 'gate', 'reversible', 'state', 'deadline_at',
  'answered_at', 'answered_by_surface', 'answered_by_actor', 'answer', 'audit_rationale', 'created_at', 'updated_at'
]);
const _EVENT_COLUMNS = Object.freeze(['event_id', 'decision_id', 'kind', 'surface', 'actor', 'detail', 'recorded_at']);

/**
 * Whether a table's stored `sqlite_master.sql` still carries the legacy
 * Operator-only CHECK (`= 'operator'`) rather than the widened `IN (...)`.
 * @param {object} db
 * @param {string} table
 * @returns {boolean}
 */
function _carriesLegacySurfaceCheck(db, table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return Boolean(row && typeof row.sql === 'string' && /=\s*'operator'/.test(row.sql));
}

/**
 * Rebuild one table under the widened DDL inside the caller's transaction:
 * create the replacement, copy every row column-for-column, drop the legacy
 * table, rename the replacement into place.
 * @param {object} db
 * @param {string} table - The live table name
 * @param {function(string): string} ddlFor - The table's DDL under a given name
 * @param {readonly string[]} columns - The columns to copy, in declared order
 * @returns {void}
 */
function _rebuildTable(db, table, ddlFor, columns) {
  const replacement = `${table}__rebuild`;
  db.exec(`DROP TABLE IF EXISTS ${replacement}`);
  db.exec(ddlFor(replacement));
  const cols = columns.join(', ');
  db.exec(`INSERT INTO ${replacement} (${cols}) SELECT ${cols} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${replacement} RENAME TO ${table}`);
}

/**
 * Migrate an existing database whose `decision_requests` and/or
 * `decision_request_events` still carry the legacy `= 'operator'` surface
 * CHECK to the widened `IN ('operator', 'delegated_release_lease')` form
 * (#3831). SQLite cannot alter a CHECK in place, so this is a table rebuild:
 * ONE `BEGIN IMMEDIATE` transaction copies every row of both tables into
 * rebuilt tables, preserves `decision_request_events`' AUTOINCREMENT
 * sequence (so a reused `event_id` can never alias a deleted event), drops
 * the legacy tables, renames the rebuilt ones into place, recreates all
 * three indexes, and validates exact pre/post row counts plus the
 * `sqlite_master` postconditions before COMMIT — rolling back cleanly on any
 * failure, so a half-migrated database cannot exist. Idempotent: a database
 * already widened is left untouched.
 * @param {object} db - An open database handle
 * @returns {{migrated: boolean, requests: number, events: number}} Whether a rebuild ran, and the row counts preserved
 */
function migrateAnswerSurfaces(db) {
  const needsRequests = _carriesLegacySurfaceCheck(db, 'decision_requests');
  const needsEvents = _carriesLegacySurfaceCheck(db, 'decision_request_events');
  if (!needsRequests && !needsEvents) return { migrated: false, requests: 0, events: 0 };

  db.exec('BEGIN IMMEDIATE');
  try {
    const requestsBefore = db.prepare('SELECT COUNT(*) AS n FROM decision_requests').get().n;
    const eventsBefore = db.prepare('SELECT COUNT(*) AS n FROM decision_request_events').get().n;
    const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'decision_request_events'").get();
    const sequenceBefore = seqRow ? seqRow.seq : null;

    if (needsRequests) _rebuildTable(db, 'decision_requests', _decisionRequestsDdl, _REQUEST_COLUMNS);
    if (needsEvents) {
      _rebuildTable(db, 'decision_request_events', _decisionRequestEventsDdl, _EVENT_COLUMNS);
      // The rebuilt table's sequence reflects only the ids copied into it. A
      // legacy sequence past that (events deleted at the top) must survive, or
      // a new event could reuse a dead id.
      if (sequenceBefore !== null) {
        db.prepare("DELETE FROM sqlite_sequence WHERE name = 'decision_request_events'").run();
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('decision_request_events', ?)").run(sequenceBefore);
      }
    }
    db.exec(_indexesDdl());

    const requestsAfter = db.prepare('SELECT COUNT(*) AS n FROM decision_requests').get().n;
    const eventsAfter = db.prepare('SELECT COUNT(*) AS n FROM decision_request_events').get().n;
    if (requestsAfter !== requestsBefore || eventsAfter !== eventsBefore) {
      throw new Error(`decision schema rebuild lost rows (requests ${requestsBefore}->${requestsAfter}, events ${eventsBefore}->${eventsAfter})`);
    }
    if (_carriesLegacySurfaceCheck(db, 'decision_requests') || _carriesLegacySurfaceCheck(db, 'decision_request_events')) {
      throw new Error('decision schema rebuild did not widen the surface CHECK');
    }
    for (const table of ['decision_requests', 'decision_request_events']) {
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!sql || !/delegated_release_lease/.test(sql.sql)) throw new Error(`decision schema rebuild left ${table} without the widened CHECK`);
    }
    const leftover = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%__rebuild'").all();
    if (leftover.length > 0) throw new Error(`decision schema rebuild left ${leftover.map((r) => r.name).join(', ')} behind`);
    const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name));
    for (const name of INDEX_NAMES) {
      if (!indexes.has(name)) throw new Error(`decision schema rebuild did not recreate index ${name}`);
    }
    if (needsEvents && sequenceBefore !== null) {
      const seqAfter = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'decision_request_events'").get();
      if (!seqAfter || seqAfter.seq < sequenceBefore) throw new Error('decision schema rebuild lost the events AUTOINCREMENT sequence');
    }
    if (typeof _internal.beforeMigrationCommit === 'function') _internal.beforeMigrationCommit();
    db.exec('COMMIT');
    return { migrated: true, requests: requestsAfter, events: eventsAfter };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Whether `ensureDecisionSchema` has already run against this exact db handle. */
const _initialized = new WeakSet();

/**
 * Apply this module's schema, additively and idempotently, then widen a
 * legacy database's surface CHECKs through {@link migrateAnswerSurfaces}.
 * Safe to call on every public entry point.
 * @param {object} db - An open database handle (`store.getDb()`)
 * @returns {void}
 */
function ensureDecisionSchema(db) {
  if (_initialized.has(db)) return;
  db.exec(_tablesDdl());
  migrateAnswerSurfaces(db);
  _initialized.add(db);
}

/**
 * The open database, with this module's schema guaranteed present.
 * @returns {object}
 * @throws {Error} When the store is not initialized
 */
function _db() {
  const db = store.getDb();
  if (!db) throw new Error('The store is not initialized.');
  ensureDecisionSchema(db);
  return db;
}

/**
 * Map a raw row to the shape this module hands callers.
 * @param {object} row - Raw `decision_requests` row
 * @returns {object}
 */
function _rowToRequest(row) {
  return {
    decisionId: row.decision_id,
    idemKey: row.idem_key,
    projectId: row.project_id,
    sessionId: row.session_id,
    launchId: row.launch_id,
    headSha: row.head_sha,
    prompt: row.prompt,
    choices: JSON.parse(row.choices_json),
    recommendation: row.recommendation,
    promptDigest: row.prompt_digest,
    requiredAuthority: row.required_authority,
    gate: row.gate,
    reversible: Boolean(row.reversible),
    state: row.state,
    deadlineAt: row.deadline_at,
    isOverdue: row.state === STATES.WAITING_DECISION && row.deadline_at <= _internal.now(),
    answeredAt: row.answered_at,
    answeredBySurface: row.answered_by_surface,
    answeredByActor: row.answered_by_actor,
    answer: row.answer,
    auditRationale: row.audit_rationale,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // The immutable release action this decision was raised for (#3831), or
    // null for an ordinary decision — the one thing a lease may be spent on.
    releaseAction: releaseLeases.getReleaseDecisionBinding(row.decision_id)
  };
}

/**
 * Record one line of a decision's history. Never fails closed on its own
 * account — an event is a record of what already happened, not a gate.
 * @param {object} db - Open database handle
 * @param {string} decisionId
 * @param {string} kind - One of `decision_request_events.kind`'s values
 * @param {{surface?: string, actor?: string, detail?: string}} [fields]
 * @returns {void}
 */
function _recordEvent(db, decisionId, kind, fields = {}) {
  db.prepare(
    `INSERT INTO decision_request_events (decision_id, kind, surface, actor, detail, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(decisionId, kind, fields.surface || null, fields.actor || null, fields.detail || null, _internal.now());
}

/**
 * The SHA-256 hex digest of a prompt bound to its exact choice set, so an
 * answer cannot apply to a newer prompt that reuses the same decision id in
 * spirit but changed its text or choices.
 * @param {string} prompt
 * @param {string[]} choices
 * @returns {string}
 */
function _promptDigest(prompt, choices) {
  return crypto.createHash('sha256').update(`${prompt}\u0000${JSON.stringify(choices)}`).digest('hex');
}

/**
 * Whether `(projectId, sessionId, launchId)` is still the project's live
 * launch. Mirrors `lib/permission-requests.js`'s `_isLaunchCurrent`.
 * @param {{projectId: number, sessionId: number, launchId: string}} binding
 * @returns {boolean}
 */
function _isLaunchCurrent({ projectId, sessionId, launchId }) {
  const sequence = store.launchSequences.getByLaunchId(launchId);
  if (!sequence || sequence.sessionId !== sessionId) return false;
  const current = store.sessions.getActive(projectId);
  return Boolean(current) && current.id === sessionId;
}

/**
 * The one gate a durable escalation is allowed to outlive its own
 * launch-currency for (#3604 item 9, Architect Ruling A3604-6, Charter
 * R2.13). Named here, not imported from `lib/coordinator-rotation.js`,
 * to avoid a circular require -- this module owns no concept of "which
 * coordinator module uses this gate," only the one literal string its own
 * lazy evaluation must special-case.
 * @type {string}
 */
const _DURABLE_LIFECYCLE_GATE = 'lifecycle-decision-unserviced';

/**
 * Whether `row` is a GENUINE internal lifecycle-decision-unserviced alert,
 * never a caller-asserted one: the public project decision-create route
 * accepts `body.gate` as plain caller input, so the gate string alone
 * proves nothing -- only `lib/coordinator-rotation.js#checkLifecycleDecisionOverdue`'s
 * own `idemKey` shape (`lifecycle-decision-unserviced:<project_id>:...`)
 * does, since nothing a route caller supplies can be made to start with
 * that exact, project-bound prefix through ordinary idempotency-key input.
 * @param {object} row - Raw `decision_requests` row
 * @returns {boolean}
 */
function _isCanonicalDurableLifecycleAlert(row) {
  return row.gate === _DURABLE_LIFECYCLE_GATE
    && typeof row.idem_key === 'string'
    && row.idem_key.startsWith(`${_DURABLE_LIFECYCLE_GATE}:${row.project_id}:`);
}

/**
 * Apply this decision's lazy fail-closed transitions against the current
 * time and launch state, persisting whichever one fires. A no-op on a row
 * already terminal, or one still live. Mirrors
 * `lib/permission-requests.js`'s `_evaluate`.
 *
 * One exception to launch-currency supersession (Architect Ruling A3604-6,
 * Charter R2.13): a GENUINE internal `lifecycle-decision-unserviced` alert
 * (see {@link _isCanonicalDurableLifecycleAlert}) exists specifically to
 * stay open when its own project has no active session/launch at all --
 * superseding it the instant its launch goes stale would defeat the one
 * thing it was created for. Every other gate, and any caller-asserted row
 * merely CLAIMING that gate without the canonical internal idemKey shape,
 * keeps the existing stale-launch supersession unchanged. The deadline
 * (TTL) check above this stays first and unconditional either way: a
 * durable alert is still bounded by its own `deadlineAt`, just not by
 * launch currency.
 * @param {object} db - Open database handle
 * @param {object} row - Raw `decision_requests` row
 * @returns {object} The row, raw, after any transition this call applied
 */
function _evaluate(db, row) {
  if (row.state !== STATES.WAITING_DECISION) return row;
  const now = _internal.now();
  if (row.deadline_at <= now) {
    db.prepare('UPDATE decision_requests SET state = ?, updated_at = ? WHERE decision_id = ?')
      .run(STATES.EXPIRED, now, row.decision_id);
    _recordEvent(db, row.decision_id, 'expired');
    return { ...row, state: STATES.EXPIRED, updated_at: now };
  }
  if (_isCanonicalDurableLifecycleAlert(row)) return row;
  if (!_isLaunchCurrent({ projectId: row.project_id, sessionId: row.session_id, launchId: row.launch_id })) {
    db.prepare('UPDATE decision_requests SET state = ?, updated_at = ? WHERE decision_id = ?')
      .run(STATES.SUPERSEDED, now, row.decision_id);
    _recordEvent(db, row.decision_id, 'superseded');
    return { ...row, state: STATES.SUPERSEDED, updated_at: now };
  }
  return row;
}

/**
 * Create a durable decision request.
 * @param {object} input
 * @param {string} input.idemKey - Caller-supplied idempotency key, unique per project
 * @param {number} input.projectId
 * @param {number} input.sessionId
 * @param {string} input.launchId - Must belong to a VERIFIED project launch; this module trusts the caller already checked that
 * @param {string} [input.headSha] - The exact HEAD the prompt was raised against, when applicable
 * @param {string} input.prompt - The exact prompt text
 * @param {string[]} input.choices - The exact choices offered
 * @param {string} [input.recommendation] - A recommendation/rationale, if the prompt supplied one
 * @param {string} [input.requiredAuthority] - One of {@link AUTHORITY_CLASSES}; when omitted, the
 *   caller (the route) resolves the project's configured `decisionAuthorityPolicy` default and
 *   passes it in already resolved — this function never reads project config itself.
 * @param {string} input.gate - Which named decision point this is, for audit/search — descriptive only, not enforced today.
 *   `deploy` also lets the request be closed, unanswered, once `headSha` is installed (`lib/deploy-decisions.js`)
 * @param {boolean} [input.reversible] - Whether this choice is reversible — descriptive metadata only, not enforced today
 * @param {number} input.ttlMs - How long the request stays live before it expires
 * @param {{version: string, prNumber: number, headSha: string, treeSha: string}} [input.releaseAction] - When
 *   present, the decision is a release cut for exactly these typed facts, bound immutably in the same
 *   transaction (`lib/release-leases.js#bindReleaseDecision`); a delegated lease may answer only such a
 *   decision, and only with a proof naming the same facts (#3831, PRR-A B1)
 * @returns {{ok: true, request: object}|{ok: false, code: string, message: string}}
 */
function createDecisionRequest(input) {
  const db = _db();
  for (const field of ['idemKey', 'projectId', 'sessionId', 'launchId', 'prompt', 'choices', 'requiredAuthority', 'gate', 'ttlMs']) {
    if (input[field] === undefined || input[field] === null || input[field] === '') {
      return _refuse('DECISION_REQUEST_INVALID', `Missing required field "${field}".`);
    }
  }
  for (const field of ['idemKey', 'prompt', 'gate']) {
    if (typeof input[field] !== 'string') {
      return _refuse('DECISION_REQUEST_INVALID', `Field "${field}" must be a string.`);
    }
  }
  if (!Array.isArray(input.choices) || input.choices.length < 2 || !input.choices.every((c) => typeof c === 'string' && c.length > 0)) {
    return _refuse('DECISION_REQUEST_INVALID', 'Field "choices" must be an array of at least two non-empty strings.');
  }
  if (!AUTHORITY_CLASSES.includes(input.requiredAuthority)) {
    return _refuse('DECISION_REQUEST_INVALID', `"${input.requiredAuthority}" is not an authority class this module accepts.`);
  }
  if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
    return _refuse('DECISION_REQUEST_INVALID', 'Field "ttlMs" must be a positive number.');
  }

  // #3831 (PRR-A B1): a release-cut decision names its action up front, as
  // typed facts the server validates, and the binding is written in the same
  // transaction as the decision — so it exists exactly when the decision does
  // and can never be attached to, or moved between, decisions afterwards.
  const releaseAction = input.releaseAction === undefined || input.releaseAction === null
    ? null : releaseLeases.validateReleaseAction(input.releaseAction);
  if (releaseAction && !releaseAction.ok) {
    return _refuse('DECISION_REQUEST_INVALID', releaseAction.message);
  }

  const existing = db.prepare('SELECT * FROM decision_requests WHERE project_id = ? AND idem_key = ?')
    .get(input.projectId, input.idemKey);
  if (existing) return { ok: true, request: _rowToRequest(_evaluate(db, existing)), replay: true };

  const now = _internal.now();
  const decisionId = _internal.id();
  const deadlineAt = new Date(Date.parse(now) + input.ttlMs).toISOString();
  const promptDigest = _promptDigest(input.prompt, input.choices);
  // Before the transaction: a rollback would undo the schema, but not this
  // process's note that it was applied (#4093).
  if (releaseAction) releaseLeases.ensureReleaseLeaseSchema(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO decision_requests
         (decision_id, idem_key, project_id, session_id, launch_id, head_sha, prompt, choices_json,
          recommendation, prompt_digest, required_authority, gate, reversible, state, deadline_at,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      decisionId, input.idemKey, input.projectId, input.sessionId, input.launchId, input.headSha || null,
      input.prompt, JSON.stringify(input.choices), input.recommendation || null, promptDigest,
      input.requiredAuthority, input.gate, input.reversible ? 1 : 0, STATES.WAITING_DECISION, deadlineAt, now, now
    );
    if (releaseAction) {
      const bound = releaseLeases.bindReleaseDecision(db, {
        decisionId,
        releaseAction: releaseAction.action,
        requesterProjectId: input.projectId,
        requesterSessionId: input.sessionId,
        requesterLaunchId: input.launchId,
        now
      });
      if (!bound.ok) throw Object.assign(new Error(bound.message), { refusal: bound });
    }
    _recordEvent(db, decisionId, 'created', releaseAction ? { detail: `release-cut:patch ${releaseAction.action.version} PR #${releaseAction.action.prNumber}` } : {});
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    if (err && err.refusal) return _refuse('DECISION_REQUEST_INVALID', err.refusal.message);
    throw err;
  }
  return { ok: true, request: _rowToRequest(db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(decisionId)) };
}

/**
 * The project's configured default decision-authority class — what a
 * decision request falls back to when its creator names none (#2037 PRR-B:
 * this is what gives `decisionAuthorityPolicy` an effect at all; previously
 * nothing read it). `null`/unset/unrecognized all resolve to `'human'`, the
 * most conservative default, same null-means-default convention as
 * `lib/project-config.js`'s `releaseMode`. Colocated here rather than in
 * `lib/project-config.js` itself, matching `lib/wrap-steps/pr-merge.js#resolveWrapMergeMethod`'s
 * consuming-module convention.
 * @param {object} config - As `projectConfig.load` returns
 * @returns {string}
 */
function resolveDecisionAuthorityPolicy(config) {
  const raw = config && config.decisionAuthorityPolicy;
  return typeof raw === 'string' && AUTHORITY_CLASSES.includes(raw) ? raw : 'human';
}

/**
 * Refuse an answer to a superseded request, saying which of the two ways it was
 * superseded. A recorded reason means the situation settled it
 * ({@link supersedeDecisionRequest}), usually while the session that asked is
 * still live; without one, that session itself is gone.
 * @param {object} row - Raw `decision_requests` row in the `superseded` state
 * @returns {{ok: false, code: string, message: string, request: object}}
 */
function _refuseSuperseded(row) {
  const request = _rowToRequest(row);
  if (row.audit_rationale) {
    return _refuse('DECISION_REQUEST_CLOSED', `This decision request was closed without an answer: ${row.audit_rationale}`, { request });
  }
  return _refuse('DECISION_LAUNCH_SUPERSEDED', 'The requesting session is no longer current; this decision request was superseded.', { request });
}

/**
 * The state-transition primitive the answer routes call once they have
 * each proven, in their own way, who is answering. This function does not
 * itself check identity — it enforces only what every surface must agree on
 * regardless: the request is live, the prompt digest matches exactly (an
 * answer cannot apply to a newer prompt), a replay of the same answer is a
 * no-op, and a conflicting answer (or any answer once the request is no
 * longer waiting) fails closed.
 * The delegated path (#3831): when `answer.answeredBySurface` is
 * `'delegated_release_lease'`, `answer.delegation` must carry the lease
 * exercise — `{ leaseId, callerProjectId, callerProjectName, proof }` — and
 * the whole answer runs inside ONE `BEGIN IMMEDIATE` transaction: the
 * Rule #541 (replaces #292) policy gate, the lease's state and approver, the caller's non-self
 * identity, the canonical proof against `release_qualification_receipts`, the
 * forward-patch version check, the `uses` increment, the exercise audit row,
 * the decision update and its event row all commit together or not at all
 * (`lib/release-leases.js#exerciseLease` does the lease half inside it). The
 * actor is derived here, never taken from the caller:
 * `delegated:<projectName> (lease:<id>, grantedBy:operator)`.
 * @param {string} decisionId
 * @param {object} answer
 * @param {string} answer.answer - The chosen answer, must be one of the request's own `choices`
 * @param {string} answer.answeredBySurface - One of {@link ANSWER_SURFACES}
 * @param {string} [answer.answeredByActor] - Who answered, for the record (Operator path; derived on the delegated path)
 * @param {string} answer.expectedPromptDigest - Must match the request's own `promptDigest`
 * @param {string} [answer.auditRationale] - Why this answer, for the audit trail
 * @param {{leaseId: string, callerProjectId: number, callerProjectName: string, proof: object}} [answer.delegation] -
 *   Required on, and only on, the delegated surface
 * @returns {{ok: true, request: object, replay?: true, exercise?: object}|{ok: false, code: string, message: string, request?: object}}
 */
function answerDecisionRequest(decisionId, answer) {
  const db = _db();
  const row = db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(decisionId);
  if (!row) return _refuse('DECISION_REQUEST_NOT_FOUND', `No decision request "${decisionId}".`);
  if (!ANSWER_SURFACES.includes(answer.answeredBySurface)) {
    return _refuse('DECISION_ANSWER_INVALID', `"${answer.answeredBySurface}" is not a surface this module accepts.`);
  }
  if (typeof answer.answer !== 'string' || answer.answer.length === 0) {
    return _refuse('DECISION_ANSWER_INVALID', 'Field "answer" must be a non-empty string.');
  }
  if (answer.answeredBySurface === DELEGATED_SURFACE) return _answerByDelegatedLease(db, decisionId, answer);
  if (answer.delegation !== undefined) {
    return _refuse('DECISION_ANSWER_INVALID', 'An Operator answer carries no "delegation"; a lease exercise uses the delegated surface.');
  }
  const evaluated = _evaluate(db, row);
  if (evaluated.state === STATES.EXPIRED) {
    return _refuse('DECISION_REQUEST_EXPIRED', 'This decision request expired before it was answered.', { request: _rowToRequest(evaluated) });
  }
  if (evaluated.state === STATES.SUPERSEDED) return _refuseSuperseded(evaluated);
  if (answer.expectedPromptDigest !== evaluated.prompt_digest) {
    return _refuse('DECISION_PROMPT_MISMATCH', 'The supplied prompt digest does not match this decision\'s own prompt.', { request: _rowToRequest(evaluated) });
  }
  const choices = JSON.parse(evaluated.choices_json);
  if (!choices.includes(answer.answer)) {
    return _refuse('DECISION_ANSWER_NOT_OFFERED', `"${answer.answer}" is not one of this decision's offered choices.`, { request: _rowToRequest(evaluated) });
  }
  if (TERMINAL_STATES.includes(evaluated.state)) {
    // Already answered. The exact same answer, by the same actor and
    // surface, is a replay — idempotent. Anything else is a conflict.
    const isReplay = evaluated.answer === answer.answer
      && evaluated.answered_by_surface === answer.answeredBySurface
      && evaluated.answered_by_actor === answer.answeredByActor;
    if (isReplay) return { ok: true, request: _rowToRequest(evaluated), replay: true };
    return _refuse('DECISION_ANSWER_CONFLICT', 'This decision request already carries a different answer.', { request: _rowToRequest(evaluated) });
  }

  const now = _internal.now();
  db.prepare(
    `UPDATE decision_requests
       SET state = ?, answered_at = ?, answered_by_surface = ?, answered_by_actor = ?, answer = ?,
           audit_rationale = ?, updated_at = ?
     WHERE decision_id = ?`
  ).run(
    STATES.ANSWERED, now, answer.answeredBySurface, answer.answeredByActor, answer.answer,
    answer.auditRationale || null, now, decisionId
  );
  _recordEvent(db, decisionId, 'answered', { surface: answer.answeredBySurface, actor: answer.answeredByActor, detail: answer.answer });
  return { ok: true, request: _rowToRequest(db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(decisionId)) };
}

/**
 * The delegated release-lease answer (#3831), as one atomic transaction. See
 * {@link answerDecisionRequest} for the contract; this is its lease half.
 * Every refusal below leaves the database exactly as it was: the transaction
 * is rolled back on a refusal as well as on a thrown error, so a failed
 * verification never leaves a partial `uses` increment behind.
 * @param {object} db - Open database handle
 * @param {string} decisionId
 * @param {object} answer - As {@link answerDecisionRequest} receives it, surface already checked
 * @returns {{ok: true, request: object, replay?: true, exercise?: object}|{ok: false, code: string, message: string, request?: object}}
 */
function _answerByDelegatedLease(db, decisionId, answer) {
  const d = answer.delegation && typeof answer.delegation === 'object' ? answer.delegation : null;
  if (!d || typeof d.leaseId !== 'string' || !Number.isInteger(d.callerProjectId)
    || typeof d.callerProjectName !== 'string' || !d.proof || typeof d.proof !== 'object') {
    return _refuse('DECISION_ANSWER_INVALID', 'A delegated answer must carry "delegation" with leaseId, callerProjectId, callerProjectName and proof.');
  }
  releaseLeases.ensureReleaseLeaseSchema(db);
  db.exec('BEGIN IMMEDIATE');
  let outcome;
  try {
    const row = db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(decisionId);
    if (!row) {
      outcome = _refuse('DECISION_REQUEST_NOT_FOUND', `No decision request "${decisionId}".`);
    } else {
      outcome = _delegatedAnswerInTransaction(db, row, answer, d);
    }
    if (outcome.ok && !outcome.replay && typeof _internal.beforeDelegatedCommit === 'function') _internal.beforeDelegatedCommit();
    db.exec(outcome.ok ? 'COMMIT' : 'ROLLBACK');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return outcome;
}

/**
 * The body of the delegated answer, run inside the open transaction. Order:
 * the decision's own lazy transitions (expired/superseded), the digest and
 * the offered choice, replay/conflict, then the lease exercise, then the
 * decision update and event row.
 * @param {object} db
 * @param {object} row - Raw `decision_requests` row
 * @param {object} answer
 * @param {{leaseId: string, callerProjectId: number, callerProjectName: string, proof: object}} d
 * @returns {{ok: true, request: object, replay?: true, exercise?: object}|{ok: false, code: string, message: string, request?: object}}
 */
function _delegatedAnswerInTransaction(db, row, answer, d) {
  const evaluated = _evaluate(db, row);
  if (evaluated.state === STATES.EXPIRED) {
    return _refuse('DECISION_REQUEST_EXPIRED', 'This decision request expired before it was answered.', { request: _rowToRequest(evaluated) });
  }
  if (evaluated.state === STATES.SUPERSEDED) return _refuseSuperseded(evaluated);
  if (answer.expectedPromptDigest !== evaluated.prompt_digest) {
    return _refuse('DECISION_PROMPT_MISMATCH', 'The supplied prompt digest does not match this decision\'s own prompt.', { request: _rowToRequest(evaluated) });
  }
  const choices = JSON.parse(evaluated.choices_json);
  if (!choices.includes(answer.answer)) {
    return _refuse('DECISION_ANSWER_NOT_OFFERED', `"${answer.answer}" is not one of this decision's offered choices.`, { request: _rowToRequest(evaluated) });
  }
  const actor = `delegated:${d.callerProjectName} (lease:${d.leaseId}, grantedBy:operator)`.slice(0, 200);
  if (TERMINAL_STATES.includes(evaluated.state)) {
    const isReplay = evaluated.answer === answer.answer
      && evaluated.answered_by_surface === DELEGATED_SURFACE
      && evaluated.answered_by_actor === actor;
    if (isReplay) return { ok: true, request: _rowToRequest(evaluated), replay: true };
    return _refuse('DECISION_ANSWER_CONFLICT', 'This decision request already carries a different answer.', { request: _rowToRequest(evaluated) });
  }
  const now = _internal.now();
  const exercised = releaseLeases.exerciseLease(db, {
    leaseId: d.leaseId,
    decisionId: evaluated.decision_id,
    callerProjectId: d.callerProjectId,
    requesterProjectId: evaluated.project_id,
    requesterSessionId: evaluated.session_id,
    requesterLaunchId: evaluated.launch_id,
    proof: d.proof,
    now
  });
  if (!exercised.ok) return { ...exercised, request: _rowToRequest(evaluated) };
  db.prepare(
    `UPDATE decision_requests
       SET state = ?, answered_at = ?, answered_by_surface = ?, answered_by_actor = ?, answer = ?,
           audit_rationale = ?, updated_at = ?
     WHERE decision_id = ?`
  ).run(STATES.ANSWERED, now, DELEGATED_SURFACE, actor, answer.answer, answer.auditRationale || null, now, evaluated.decision_id);
  _recordEvent(db, evaluated.decision_id, 'answered', {
    surface: DELEGATED_SURFACE,
    actor,
    detail: `${answer.answer} [release-cut:patch ${exercised.exercise.version} PR #${exercised.exercise.prNumber} head ${exercised.exercise.headSha}]`
  });
  return {
    ok: true,
    request: _rowToRequest(db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(evaluated.decision_id)),
    exercise: exercised.exercise,
    lease: exercised.lease,
    binding: exercised.binding
  };
}

/**
 * Close a decision request that the SITUATION resolved before anyone
 * answered it — a different closure than `answerDecisionRequest`'s (#2351:
 * an unreachable-decider alert whose decider recovered on its own). Not an
 * answer: no `answer`/`answeredBySurface`/`answeredByActor` is set, so the
 * record is honest that nobody decided anything — `audit_rationale` alone
 * carries why it closed. Idempotent: a request already terminal (answered,
 * expired, or already superseded) is a no-op replay, never an error — the
 * same shape every other state-transition primitive in this module uses.
 * @param {string} decisionId
 * @param {{reason: string}} input - `reason` becomes `audit_rationale`
 * @returns {{ok: true, request: object, replay?: true}|{ok: false, code: string, message: string}}
 */
function supersedeDecisionRequest(decisionId, input) {
  const db = _db();
  const row = db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(decisionId);
  if (!row) return _refuse('DECISION_REQUEST_NOT_FOUND', `No decision request "${decisionId}".`);
  if (typeof input.reason !== 'string' || input.reason.length === 0) {
    return _refuse('DECISION_ANSWER_INVALID', 'Field "reason" must be a non-empty string.');
  }
  const evaluated = _evaluate(db, row);
  if (TERMINAL_STATES.includes(evaluated.state)) {
    return { ok: true, request: _rowToRequest(evaluated), replay: true };
  }
  const now = _internal.now();
  db.prepare('UPDATE decision_requests SET state = ?, audit_rationale = ?, updated_at = ? WHERE decision_id = ?')
    .run(STATES.SUPERSEDED, input.reason, now, decisionId);
  _recordEvent(db, decisionId, 'superseded', { detail: input.reason });
  return { ok: true, request: _rowToRequest(db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(decisionId)) };
}

/**
 * Read one decision request, applying its lazy expiry/supersession
 * transition first.
 * @param {string} decisionId
 * @returns {object|null}
 */
function getDecisionRequest(decisionId) {
  const db = _db();
  const row = db.prepare('SELECT * FROM decision_requests WHERE decision_id = ?').get(decisionId);
  return row ? _rowToRequest(_evaluate(db, row)) : null;
}

/**
 * List a session's decision requests, newest first, each evaluated before
 * being returned.
 * @param {number} sessionId
 * @param {{state?: string}} [options]
 * @returns {object[]}
 */
function listDecisionRequestsForSession(sessionId, options = {}) {
  const db = _db();
  const rows = db.prepare('SELECT * FROM decision_requests WHERE session_id = ? ORDER BY created_at DESC, decision_id DESC')
    .all(sessionId)
    .map((row) => _evaluate(db, row));
  const filtered = options.state ? rows.filter((row) => row.state === options.state) : rows;
  return filtered.map(_rowToRequest);
}

/**
 * List a PROJECT's decision requests, newest first, each evaluated before
 * being returned. Unlike {@link listDecisionRequestsForSession}, this spans
 * every session that ever created one for the project -- needed by a
 * composer deciding whether a renewed episode shares an idem-key base with
 * one from an earlier, since-ended session (#2351 PRR-A I-Gate Round 3: the
 * coordinator's own session can itself be the thing that got relaunched
 * between episodes).
 * @param {number} projectId
 * @param {{state?: string}} [options]
 * @returns {object[]}
 */
function listDecisionRequestsForProject(projectId, options = {}) {
  const db = _db();
  const rows = db.prepare('SELECT * FROM decision_requests WHERE project_id = ? ORDER BY created_at DESC, decision_id DESC')
    .all(projectId)
    .map((row) => _evaluate(db, row));
  const filtered = options.state ? rows.filter((row) => row.state === options.state) : rows;
  return filtered.map(_rowToRequest);
}

/**
 * Every request still open on one gate, whichever project raised it, oldest
 * first, each evaluated before being returned. For the server's own use: no
 * route serves it, since a session reads its own project's requests only.
 * @param {string} gate - Lower case. The stored name is compared without its
 *   case or surrounding space, because the asking session typed it
 * @returns {object[]}
 */
function listOpenDecisionRequestsForGate(gate) {
  const db = _db();
  return db.prepare('SELECT * FROM decision_requests WHERE state = ? AND lower(trim(gate)) = ? ORDER BY created_at, decision_id')
    .all(STATES.WAITING_DECISION, gate)
    .map((row) => _evaluate(db, row))
    .filter((row) => row.state === STATES.WAITING_DECISION)
    .map(_rowToRequest);
}

// ── HTTP routes ──
//
// Same create/list/read/decide shape as `lib/routes/sessions.js`'s
// permission-request routes, reusing `sharedDocsAccess` for who-is-asking and
// `lib/routes/_callers.js`'s `_requireOperatorWrite` for the Operator proof.

/**
 * Map an `{ok: false, code}` result to its HTTP status and write the response.
 * @param {http.ServerResponse} res
 * @param {object} result
 * @returns {void}
 */
function _respondDecisionResult(res, result) {
  if (result.ok) return jsonResponse(res, result.replay ? 200 : 201, result);
  const status = {
    DECISION_REQUEST_NOT_FOUND: 404,
    DECISION_REQUEST_EXPIRED: 409,
    DECISION_LAUNCH_SUPERSEDED: 409,
    DECISION_REQUEST_CLOSED: 409,
    DECISION_ANSWER_CONFLICT: 409,
    DECISION_PROMPT_MISMATCH: 409,
    DECISION_ANSWER_NOT_OFFERED: 400,
    DECISION_ANSWER_INVALID: 400,
    DECISION_REQUEST_INVALID: 400,
    ...RELEASE_LEASE_STATUS
  }[result.code] || 400;
  return errorResponse(res, status, result.message, result.code, {
    recovery: result.recovery, request: result.request, baseVersion: result.baseVersion
  });
}

/** HTTP status per `lib/release-leases.js` failure code (#3831). Deterministic, one place. */
const RELEASE_LEASE_STATUS = Object.freeze({
  RELEASE_LEASE_POLICY_DISABLED: 403,
  RELEASE_LEASE_POLICY_INVALID: 400,
  RELEASE_LEASE_BASE_UNAVAILABLE: 503,
  RELEASE_LEASE_INVALID: 400,
  RELEASE_LEASE_VERSION_REFUSED: 403,
  RELEASE_LEASE_NOT_FOUND: 404,
  RELEASE_LEASE_REVOKED: 409,
  RELEASE_LEASE_EXPIRED: 409,
  RELEASE_LEASE_EXHAUSTED: 409,
  RELEASE_LEASE_DUPLICATE: 409,
  RELEASE_LEASE_SCOPE_MISMATCH: 403,
  RELEASE_LEASE_APPROVER_MISMATCH: 403,
  RELEASE_LEASE_SELF_APPROVAL: 403,
  RELEASE_DECISION_UNBOUND: 403,
  RELEASE_DECISION_BINDING_MISMATCH: 403,
  RELEASE_ACTION_INVALID: 400,
  RELEASE_PROOF_MALFORMED: 400,
  RELEASE_PROOF_RECEIPT_MISSING: 403,
  RELEASE_PROOF_RECEIPT_ROLE_MISMATCH: 403,
  RELEASE_PROOF_RECEIPT_NOT_ACCEPT: 403,
  RELEASE_PROOF_SELF_AUTHORED: 403,
  RELEASE_PROOF_RECEIPT_MISMATCH: 403,
  RELEASE_PROOF_RECEIPTS_NOT_DISTINCT: 403,
  RELEASE_RECEIPT_INVALID: 400,
  RELEASE_RECEIPT_ROLE_UNRECOGNIZED: 403,
  RELEASE_PROOF_RECEIPT_ROLE_LAPSED: 403,
  RELEASE_REVIEWER_ROLE_INVALID: 400,
  RELEASE_REVIEWER_ROLE_ARCHIVED: 409,
  RELEASE_REVIEWER_ROLE_NOT_FOUND: 404,
  RELEASE_REVIEWER_ROLE_TAKEN: 409,
  RELEASE_REVIEWER_ROLE_CONFLICT: 409,
  RELEASE_REVIEWER_ROLE_EXCLUSIVE: 409,
  RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE: 409
});

/**
 * Write a `lib/release-leases.js` result: 201 on a fresh write, 200 on a
 * replay or a read, else the mapped refusal.
 * @param {http.ServerResponse} res
 * @param {object} result
 * @param {number} [okStatus] - Status for a non-replay success; defaults to 201
 * @returns {void}
 */
function _respondLeaseResult(res, result, okStatus = 201) {
  if (result.ok) return jsonResponse(res, result.replay ? 200 : okStatus, result);
  return errorResponse(res, RELEASE_LEASE_STATUS[result.code] || 400, result.message, result.code, {
    recovery: result.recovery, baseVersion: result.baseVersion, source: result.source, leaseId: result.leaseId
  });
}

/**
 * Whether this caller may READ release leases, the policy and receipts: the
 * Operator, the Master, or any verified project launch (a lease tells the
 * project it names what it may do; nothing in a lease is secret).
 * @param {{kind: string}} access
 * @returns {boolean}
 */
function _mayReadReleaseLeases(access) {
  return access.kind === sharedDocsAccess.KINDS.OPERATOR
    || access.kind === sharedDocsAccess.KINDS.MASTER
    || access.kind === sharedDocsAccess.KINDS.PROJECT;
}

/**
 * The Operator proof every lease mutation takes, with the one wording that
 * differs per action. Returns the proof, or null once a refusal was written.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} what - The action, as a verb phrase (`mint a release lease`)
 * @param {object} logContext
 * @returns {{clearance: string, actor: (string|null)}|null}
 */
function _requireLeaseOperator(req, res, what, logContext) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind !== sharedDocsAccess.KINDS.OPERATOR) {
    errorResponse(res, 403, `Only the Operator may ${what}.`, 'FORBIDDEN');
    return null;
  }
  const capital = what.charAt(0).toUpperCase() + what.slice(1);
  return _requireOperatorWrite(req, res, {
    logEvent: `Refused to ${what}`,
    logContext,
    fallbackAction: what,
    sameOriginWhat: capital,
    unauthenticated: `Sign in to ${what}.`,
    machineClient: `A local process may not ${what}.`,
    openToken: `An open-install token is required to ${what}.`,
    gateUnsupported: (gateState) => `Cannot ${what} while the login gate is "${gateState}".`
  });
}

/**
 * Whether this caller may read a decision request belonging to `projectId`:
 * the Operator, the Master, or that project's own verified launch.
 * @param {{kind: string, projectId: (number|null)}} access
 * @param {number} projectId
 * @returns {boolean}
 */
function _mayReadDecisionsFor(access, projectId) {
  return access.kind === sharedDocsAccess.KINDS.OPERATOR
    || access.kind === sharedDocsAccess.KINDS.MASTER
    || (access.kind === sharedDocsAccess.KINDS.PROJECT && access.projectId === projectId);
}

/**
 * Register this module's HTTP routes through the shared kernel. Takes no
 * arguments: everything the handlers need is required directly (same as
 * `lib/routes/launch-recovery.js`'s `register()`), so `server.js` mounts this
 * with a single call near the control routes.
 * @returns {void}
 */
function register() {
  // POST /api/sessions/:project/decisions — a verified project launch records
  // an interactive decision it is blocked on. Idempotent on (sessionId, launchId, body.requestId).
  route('POST', '/api/sessions/:project/decisions', (req, res, params, body) => {
    const project = store.projects.getByName(params.project);
    // #2032: a rotating coordinator asking for a decision on another lane's
    // behalf is new work handed to a pane that has not claimed the epoch yet
    // (same fence `lib/routes/sessions.js`'s permission-request create applies).
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return;
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (access.kind !== sharedDocsAccess.KINDS.PROJECT || access.projectId !== project.id) {
      return errorResponse(res, 403, 'Only a verified launch of this project may record a decision request.', 'FORBIDDEN');
    }
    const b = body && typeof body === 'object' ? body : {};
    if (!b.requestId || typeof b.requestId !== 'string') {
      return errorResponse(res, 400, 'requestId (an idempotency key) is required', 'BAD_REQUEST');
    }
    // #2037 PRR-B: a request that names no authority class falls back to this
    // project's configured policy (default 'human') — the one place
    // `decisionAuthorityPolicy` is actually read; a request that DOES name a
    // class is free to be more specific per-decision (the issue's own
    // "architecture to Architect, scheduling to PM" routing is inherently
    // per-decision, not a single project-wide value).
    const requiredAuthority = b.requiredAuthority || resolveDecisionAuthorityPolicy(projectConfig.load(project.path));
    const result = createDecisionRequest({
      idemKey: `${access.sessionId}:${access.launchId}:${b.requestId}`,
      projectId: project.id,
      sessionId: access.sessionId,
      launchId: access.launchId,
      headSha: b.headSha,
      prompt: b.prompt,
      choices: b.choices,
      recommendation: b.recommendation,
      requiredAuthority,
      gate: b.gate,
      reversible: Boolean(b.reversible),
      ttlMs: b.ttlMs,
      // #3831: typed release-action facts, bound immutably to this decision
      // in the same transaction; the requester identity comes from the
      // verified launch above, never from the body.
      releaseAction: b.releaseAction
    });
    _respondDecisionResult(res, result);
  });

  // GET /api/sessions/:project/decisions — session-scoped listing, for the
  // Operator, the Master, or this project's own verified launch (its own
  // current session only — mirrors the permission-request listing route).
  route('GET', '/api/sessions/:project/decisions', (req, res, params) => {
    const project = store.projects.getByName(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadDecisionsFor(access, project.id)) {
      return errorResponse(res, 403, 'Not permitted to read this project\'s decision requests.', 'FORBIDDEN');
    }
    const sessionIds = access.kind === sharedDocsAccess.KINDS.PROJECT
      ? [access.sessionId]
      : store.sessions.list(project.id, { limit: 100 }).map((s) => s.id);
    const requests = sessionIds
      .flatMap((sessionId) => listDecisionRequestsForSession(sessionId))
      .sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1));
    jsonResponse(res, 200, { requests });
  });

  // GET /api/decisions/:decisionId — a single decision, for the Operator, the
  // Master, or the requesting project's own verified launch.
  route('GET', '/api/decisions/:decisionId', (req, res, params) => {
    const existing = getDecisionRequest(params.decisionId);
    if (!existing) return errorResponse(res, 404, `No decision request "${params.decisionId}"`, 'DECISION_REQUEST_NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadDecisionsFor(access, existing.projectId)) {
      return errorResponse(res, 403, 'Not permitted to read this decision request.', 'FORBIDDEN');
    }
    jsonResponse(res, 200, { request: existing });
  });

  // POST /api/decisions/:decisionId/answer — the Operator, for every decision
  // regardless of requiredAuthority (see the module docstring for why
  // self-answering was removed rather than patched a third time); or, ONLY
  // when the body names a `leaseId`, a verified launch of ANOTHER project
  // exercising an Operator-minted release lease (#3831). A project caller
  // that names no lease is refused exactly as before — nothing about the
  // decision's gate, class or config opens this path; only the lease does.
  route('POST', '/api/decisions/:decisionId/answer', (req, res, params, body) => {
    const existing = getDecisionRequest(params.decisionId);
    if (!existing) return errorResponse(res, 404, `No decision request "${params.decisionId}"`, 'DECISION_REQUEST_NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    const b = body && typeof body === 'object' ? body : {};
    if (access.kind === sharedDocsAccess.KINDS.PROJECT && typeof b.leaseId === 'string' && b.leaseId.length > 0) {
      if (access.projectId === existing.projectId) {
        return errorResponse(res, 403, 'A project may never approve its own decision, lease or no lease.', 'RELEASE_LEASE_SELF_APPROVAL');
      }
      const caller = store.projects.get(access.projectId);
      if (!caller) return errorResponse(res, 403, 'The calling launch\'s project no longer exists.', 'FORBIDDEN');
      return _respondDecisionResult(res, answerDecisionRequest(params.decisionId, {
        answer: b.answer,
        answeredBySurface: DELEGATED_SURFACE,
        expectedPromptDigest: b.expectedPromptDigest,
        auditRationale: b.auditRationale,
        delegation: { leaseId: b.leaseId, callerProjectId: access.projectId, callerProjectName: caller.name, proof: b.proof }
      }));
    }
    if (access.kind !== sharedDocsAccess.KINDS.OPERATOR) {
      return errorResponse(res, 403, 'Only the Operator may answer a decision request.', 'FORBIDDEN');
    }
    const proof = _requireOperatorWrite(req, res, {
      logEvent: 'Refused a decision answer',
      logContext: { decisionId: params.decisionId },
      fallbackAction: 'answer a decision request',
      sameOriginWhat: 'A decision answer',
      unauthenticated: 'Sign in to answer a decision request.',
      machineClient: 'A local process may not answer a decision request.',
      openToken: 'An open-install token is required to answer a decision request.',
      gateUnsupported: (gateState) => `Cannot answer a decision request while the login gate is "${gateState}".`
    });
    if (!proof) return;
    return _respondDecisionResult(res, answerDecisionRequest(params.decisionId, {
      answer: b.answer,
      answeredBySurface: 'operator',
      answeredByActor: proof.actor || 'operator',
      expectedPromptDigest: b.expectedPromptDigest,
      auditRationale: b.auditRationale
    }));
  });

  _registerReleaseLeaseRoutes();
}

/**
 * The release-lease routes (#3831). Mint, revoke and the policy toggle are
 * Operator-only Class A routes (`signedInOperator` at the dispatcher PLUS
 * `_requireOperatorWrite` in the handler, the same two layers every other
 * authority grant has); reads are open to the Operator, the Master and any
 * verified project launch; the qualification-receipt write is open ONLY to a
 * verified project launch whose reviewer role the SERVER resolves.
 * @returns {void}
 */
function _registerReleaseLeaseRoutes() {
  // GET /api/release-leases/policy — the Rule #541 (replaces #292) gate, as it stands.
  route('GET', '/api/release-leases/policy', (req, res) => {
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadReleaseLeases(access)) return errorResponse(res, 403, 'Not permitted to read the release-lease policy.', 'FORBIDDEN');
    const policy = releaseLeases.getPolicy();
    const base = releaseLeases.resolveTrustedBaseVersion();
    jsonResponse(res, 200, {
      policy,
      active: releaseLeases.isPolicyActive(),
      trustedBase: base.ok ? { version: base.version } : { error: base.code },
      // #3848: both PRR roles granted is the Operator's precondition for
      // enabling the policy; the panel says so before the Enable button.
      reviewerRoles: releaseLeases.reviewerRolesReadiness()
    });
  });

  // PUT /api/release-leases/policy — a signed-in Operator enables (with the
  // ratified Rule #541 (replaces #292) digest) or disables the gate. Class A.
  route('PUT', '/api/release-leases/policy', (req, res, params, body) => {
    const proof = _requireLeaseOperator(req, res, 'change the release-lease policy', {});
    if (!proof) return;
    const b = body && typeof body === 'object' ? body : {};
    _respondLeaseResult(res, releaseLeases.setPolicy({
      enabled: b.enabled, ratifiedRuleDigest: b.ratifiedRuleDigest, ratificationReceipt: b.ratificationReceipt, actor: proof.actor || 'operator'
    }), 200);
  }, { signedInOperator: { action: 'change the release-lease policy' } });

  // GET /api/release-leases — every lease, newest first, with its exercises.
  route('GET', '/api/release-leases', (req, res) => {
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadReleaseLeases(access)) return errorResponse(res, 403, 'Not permitted to read release leases.', 'FORBIDDEN');
    const query = new URL(req.url, 'http://localhost').searchParams;
    jsonResponse(res, 200, { leases: releaseLeases.listLeases({ state: query.get('state') || undefined }) });
  });

  // POST /api/release-leases — a signed-in Operator mints a lease. Class A.
  route('POST', '/api/release-leases', (req, res, params, body) => {
    const proof = _requireLeaseOperator(req, res, 'mint a release lease', {});
    if (!proof) return;
    const b = body && typeof body === 'object' ? body : {};
    let approverProjectId = b.approverProjectId;
    if (approverProjectId === undefined && typeof b.approverProjectName === 'string') {
      const approver = store.projects.getByName(b.approverProjectName);
      approverProjectId = approver ? approver.id : undefined;
    }
    _respondLeaseResult(res, releaseLeases.mintLease({
      approverProjectId, allowedVersions: b.allowedVersions, maxUses: b.maxUses, ttlMs: b.ttlMs, note: b.note, actor: proof.actor || 'operator',
      requestId: b.requestId
    }));
  }, { signedInOperator: { action: 'mint a release lease' } });

  // ── Reviewer-role grants (#3848, Arc A6821-W2-2) — registered BEFORE the
  // `:leaseId` routes so the literal `reviewer-roles` segment wins the match.

  // GET /api/release-leases/reviewer-roles — the active grants (and, with
  // ?includeRevoked=1, the history), plus the policy-enable readiness.
  route('GET', '/api/release-leases/reviewer-roles', (req, res) => {
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadReleaseLeases(access)) return errorResponse(res, 403, 'Not permitted to read reviewer roles.', 'FORBIDDEN');
    const query = new URL(req.url, 'http://localhost').searchParams;
    jsonResponse(res, 200, {
      grants: releaseLeases.listReviewerRoles({ includeRevoked: query.get('includeRevoked') === '1' }),
      readiness: releaseLeases.reviewerRolesReadiness()
    });
  });

  // POST /api/release-leases/reviewer-roles — a signed-in Operator grants a
  // project PRR-A or PRR-B. Class A: it decides who may sign a receipt leg.
  route('POST', '/api/release-leases/reviewer-roles', (req, res, params, body) => {
    const proof = _requireLeaseOperator(req, res, 'grant a release reviewer role', {});
    if (!proof) return;
    const b = body && typeof body === 'object' ? body : {};
    let projectId = b.projectId;
    if (projectId === undefined && typeof b.projectName === 'string') {
      const project = store.projects.getByName(b.projectName);
      projectId = project ? project.id : undefined;
    }
    _respondLeaseResult(res, releaseLeases.grantReviewerRole({ projectId, role: b.role, note: b.note, actor: proof.actor || 'operator' }));
  }, { signedInOperator: { action: 'grant a release reviewer role' } });

  /**
   * Revoke, shared by the POST and DELETE spellings.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {{projectId: string}} params
   * @param {object} body
   * @returns {void}
   */
  const revokeReviewer = (req, res, params, body) => {
    const proof = _requireLeaseOperator(req, res, 'revoke a release reviewer role', { projectId: params.projectId });
    if (!proof) return;
    const projectId = Number(params.projectId);
    if (!Number.isInteger(projectId) || projectId <= 0) return errorResponse(res, 400, 'projectId must be a positive integer.', 'RELEASE_REVIEWER_ROLE_INVALID');
    const b = body && typeof body === 'object' ? body : {};
    _respondLeaseResult(res, releaseLeases.revokeReviewerRole(projectId, { actor: proof.actor || 'operator', reason: b.reason }), 200);
  };
  route('POST', '/api/release-leases/reviewer-roles/:projectId/revoke', revokeReviewer, { signedInOperator: { action: 'revoke a release reviewer role' } });
  route('DELETE', '/api/release-leases/reviewer-roles/:projectId', revokeReviewer, { signedInOperator: { action: 'revoke a release reviewer role' } });

  // GET /api/release-leases/:leaseId — one lease with its exercises.
  route('GET', '/api/release-leases/:leaseId', (req, res, params) => {
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadReleaseLeases(access)) return errorResponse(res, 403, 'Not permitted to read release leases.', 'FORBIDDEN');
    const lease = releaseLeases.getLease(params.leaseId);
    if (!lease) return errorResponse(res, 404, `No release lease "${params.leaseId}"`, 'RELEASE_LEASE_NOT_FOUND');
    jsonResponse(res, 200, { lease });
  });

  /**
   * Revoke, shared by the POST and DELETE spellings.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {{leaseId: string}} params
   * @param {object} body
   * @returns {void}
   */
  const revoke = (req, res, params, body) => {
    const proof = _requireLeaseOperator(req, res, 'revoke a release lease', { leaseId: params.leaseId });
    if (!proof) return;
    const b = body && typeof body === 'object' ? body : {};
    _respondLeaseResult(res, releaseLeases.revokeLease(params.leaseId, { actor: proof.actor || 'operator', reason: b.reason }), 200);
  };
  route('POST', '/api/release-leases/:leaseId/revoke', revoke, { signedInOperator: { action: 'revoke a release lease' } });
  route('DELETE', '/api/release-leases/:leaseId', revoke, { signedInOperator: { action: 'revoke a release lease' } });

  // POST /api/release-qualification-receipts — a verified project launch
  // records a reviewer verdict. The role comes from the server's own records
  // (`releaseLeases.resolveReviewerRole`), never from the body; a project
  // the server does not recognize as a reviewer or architect is refused.
  route('POST', '/api/release-qualification-receipts', (req, res, params, body) => {
    const access = sharedDocsAccess.resolveAccess(req);
    if (access.kind !== sharedDocsAccess.KINDS.PROJECT) {
      return errorResponse(res, 403, 'Only a verified project launch may record a release-qualification receipt.', 'FORBIDDEN');
    }
    const reviewerRole = releaseLeases.resolveReviewerRole(access.projectId);
    if (!reviewerRole) return _respondLeaseResult(res, releaseLeases.roleUnrecognizedRefusal());
    const sender = store.projects.get(access.projectId);
    const b = body && typeof body === 'object' ? body : {};
    _respondLeaseResult(res, releaseLeases.recordQualificationReceipt({
      senderProjectId: access.projectId,
      senderSessionId: access.sessionId,
      senderProjectName: sender ? sender.name : String(access.projectId),
      reviewerRole,
      prNumber: b.prNumber,
      headSha: b.headSha,
      treeSha: b.treeSha,
      version: b.version,
      verdict: b.verdict
    }));
  });

  // GET /api/release-qualification-receipts[?prNumber=N] — the receipts, newest first.
  route('GET', '/api/release-qualification-receipts', (req, res) => {
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadReleaseLeases(access)) return errorResponse(res, 403, 'Not permitted to read release-qualification receipts.', 'FORBIDDEN');
    const query = new URL(req.url, 'http://localhost').searchParams;
    const prNumber = query.get('prNumber') === null ? undefined : Number(query.get('prNumber'));
    jsonResponse(res, 200, { receipts: releaseLeases.listQualificationReceipts({ prNumber }) });
  });
}

module.exports = {
  STATES,
  AUTHORITY_CLASSES,
  ANSWER_SURFACES,
  DELEGATED_SURFACE,
  ensureDecisionSchema,
  migrateAnswerSurfaces,
  createDecisionRequest,
  answerDecisionRequest,
  supersedeDecisionRequest,
  getDecisionRequest,
  listDecisionRequestsForSession,
  listDecisionRequestsForProject,
  listOpenDecisionRequestsForGate,
  resolveDecisionAuthorityPolicy,
  register,
  _internal
};
