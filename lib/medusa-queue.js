'use strict';

/**
 * The durable Medusa action queue (#3508): what messages asked for, who owns
 * it, and what happened to it.
 *
 * Three different facts about a message are easy to confuse, so this module
 * keeps them apart and never derives one from another:
 *
 * - **delivery** — did it arrive, was it read, was it acknowledged. That is
 *   `lib/medusa-exchanges.js`'s record. It is copied here, never written back.
 * - **triage** — has anyone decided what it asks for: `untriaged`, `linked` to
 *   a work item, or `no_action`.
 * - **work** — the item itself, with an owner and a status, done only when
 *   somebody says it is done.
 *
 * Acknowledging a message therefore never closes work, and linking, merging or
 * finishing work never acknowledges, reads or removes a message.
 *
 * Intake is a sweep over the exchange ledger, not a hook in the send path. The
 * ledger is written whether or not the recipient is busy, asleep or restarting,
 * so a sweep that runs late, twice, or after a crash still ends with exactly
 * one queue row per message, and a queue failure can never lose or delay a send.
 *
 * **No message text is stored or returned.** That is the ledger's own rule and
 * this module keeps it: a caller reads the text from its own inbox. For telling
 * a repeated notice from a new request, a keyed digest of the text is kept. A
 * match only flags the later message; nothing is ever dropped because of it.
 *
 * Self-contained: the tables are created here with `IF NOT EXISTS`, outside
 * `lib/store/_schema.js`, the way `lib/permission-requests.js` owns its own.
 *
 * Every function that reads for a caller takes a `viewer` from
 * {@link resolveViewer} and answers only what that viewer may see. Proving who
 * is asking is the caller's job (`lib/medusa-queue-routes.js`).
 *
 * @module lib/medusa-queue
 */

const crypto = require('node:crypto');
const store = require('./store');
const medusa = require('./medusa');
const medusaExchanges = require('./medusa-exchanges');
const { _withSavepoint } = require('./store/_db');
const { createLogger } = require('./logger');

const log = createLogger('medusa-queue');

/** Every status a work item may have. */
const STATUSES = Object.freeze(['new', 'triaged', 'in_progress', 'blocked', 'done', 'superseded']);

/** Statuses in which an item still needs something from somebody. */
const OPEN_STATUSES = Object.freeze(['new', 'triaged', 'in_progress', 'blocked']);

/** Item priorities, least urgent first. */
const PRIORITIES = Object.freeze(['low', 'normal', 'high', 'urgent']);

/** What triage has decided about a message. */
const DISPOSITIONS = Object.freeze(['untriaged', 'linked', 'no_action']);

/** What a grant lets its holder do with the target project's queue. */
const GRANT_LEVELS = Object.freeze(['read', 'manage']);

/** Coordinator roles that manage the queues of their own fleet. */
const COORDINATOR_ROLES = Object.freeze(['architect', 'project-manager']);

/** The session key the ledger records for the Project Master (`lib/master.js` MASTER_MEDUSA_KEY). */
const MASTER_KEY = 'master';

/** Bounds on what one request may write or read. */
const LIMITS = Object.freeze({
  summary: 500, nextAction: 1000, note: 500, messageIds: 100, page: 200, defaultPage: 50, events: 200
});

/** How far back an identical notice from the same sender to the same recipient counts as a repeat. */
const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * When a message row may go. Only a message whose delivery has ended and that
 * no item links is ever pruned; an open or linked one is kept whatever its age.
 */
const RETENTION = Object.freeze({ noActionMs: 30 * 86400000, untriagedMs: 90 * 86400000 });

/** How often the background sweep runs. Every read sweeps first, so this bounds only idle staleness. */
const SWEEP_INTERVAL_MS = 30 * 1000;

/** Seams for tests: the clock, the id source, the live inboxes the digest reads, and the Master's workspace. */
const _internal = {
  now: () => new Date(),
  id: (prefix) => `${prefix}_${crypto.randomBytes(12).toString('base64url')}`,
  inboxes: () => [
    ...store.sessions.listLiveAll().map((s) => medusa.getMessages(s.id)),
    medusa.getMessages(MASTER_KEY)
  ],
  masterWorkspaceId: () => medusa.getStatus(MASTER_KEY).workspaceId || null
};

/**
 * A refusal with the HTTP status and stable code the API returns. `details`
 * carries only bounded facts, and only ones the caller may already see.
 */
class QueueError extends Error {
  /**
   * @param {number} status - HTTP status
   * @param {string} code - Stable code
   * @param {string} message - What was refused and why
   * @param {object} [details] - Bounded facts
   */
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'QueueError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ── Storage ──

/** The database {@link _db} last created the tables on, so the DDL runs once per open database. */
let _ensuredOn = null;

/**
 * Create the queue's tables on a database. Additive and idempotent.
 * @param {object} db - An open database handle
 * @returns {void}
 */
function ensureQueueSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS medusa_queue_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS medusa_queue_messages (
      message_id             TEXT PRIMARY KEY,
      exchange_id            TEXT NOT NULL UNIQUE,
      hub_id                 TEXT,
      origin                 TEXT NOT NULL,
      sender_project_id      INTEGER,
      sender_workspace_id    TEXT,
      sender_kind            TEXT NOT NULL CHECK (sender_kind IN ('project','master','system','external')),
      recipient_project_id   INTEGER,
      recipient_workspace_id TEXT NOT NULL,
      recipient_kind         TEXT NOT NULL CHECK (recipient_kind IN ('project','master','external')),
      priority               TEXT NOT NULL,
      reply_required         INTEGER NOT NULL,
      reason_code            TEXT,
      sent_at                TEXT NOT NULL,
      taken_in_at            TEXT NOT NULL,
      delivery_state         TEXT NOT NULL,
      escalation             TEXT NOT NULL,
      read_at                TEXT,
      acknowledged_at        TEXT,
      ended_at               TEXT,
      ended_code             TEXT,
      exchange_updated_at    TEXT NOT NULL,
      digest                 TEXT,
      duplicate_of           TEXT,
      folded_into            TEXT,
      disposition            TEXT NOT NULL DEFAULT 'untriaged' CHECK (disposition IN ('untriaged','linked','no_action')),
      disposition_at         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_messages_recipient
      ON medusa_queue_messages(recipient_project_id, disposition, sent_at);
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_messages_sender ON medusa_queue_messages(sender_project_id, sent_at);
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_messages_hub ON medusa_queue_messages(hub_id) WHERE hub_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_messages_undigested ON medusa_queue_messages(hub_id)
      WHERE digest IS NULL AND hub_id IS NOT NULL AND folded_into IS NULL AND ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_messages_digest ON medusa_queue_messages(digest, sent_at) WHERE digest IS NOT NULL;

    CREATE TABLE IF NOT EXISTS medusa_queue_items (
      item_id            TEXT PRIMARY KEY,
      summary            TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND ${LIMITS.summary}),
      home_project_id    INTEGER,
      owner_project_id   INTEGER,
      priority           TEXT NOT NULL CHECK (priority IN ('low','normal','high','urgent')),
      next_action        TEXT CHECK (next_action IS NULL OR length(next_action) <= ${LIMITS.nextAction}),
      due_at             TEXT,
      status             TEXT NOT NULL CHECK (status IN ('new','triaged','in_progress','blocked','done','superseded')),
      blocked_reason     TEXT CHECK (blocked_reason IS NULL OR length(blocked_reason) <= ${LIMITS.note}),
      merged_into        TEXT,
      created_by_kind    TEXT NOT NULL CHECK (created_by_kind IN ('operator','master','project')),
      created_by_project INTEGER,
      created_at         TEXT NOT NULL,
      updated_at         TEXT NOT NULL,
      closed_at          TEXT,
      revision           INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_items_owner ON medusa_queue_items(owner_project_id, status);
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_items_status ON medusa_queue_items(status, created_at);

    CREATE TABLE IF NOT EXISTS medusa_queue_sources (
      item_id    TEXT NOT NULL,
      message_id TEXT NOT NULL,
      linked_at  TEXT NOT NULL,
      PRIMARY KEY (item_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_sources_message ON medusa_queue_sources(message_id);

    CREATE TABLE IF NOT EXISTS medusa_queue_events (
      seq           INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id       TEXT,
      message_id    TEXT,
      kind          TEXT NOT NULL,
      from_value    TEXT,
      to_value      TEXT,
      note          TEXT CHECK (note IS NULL OR length(note) <= ${LIMITS.note}),
      actor_kind    TEXT NOT NULL,
      actor_project INTEGER,
      actor_session INTEGER,
      at            TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_medusa_queue_events_item ON medusa_queue_events(item_id, seq);
    CREATE TRIGGER IF NOT EXISTS medusa_queue_events_no_update BEFORE UPDATE ON medusa_queue_events
      BEGIN SELECT RAISE(ABORT, 'medusa_queue_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS medusa_queue_events_no_delete BEFORE DELETE ON medusa_queue_events
      BEGIN SELECT RAISE(ABORT, 'medusa_queue_events is append-only'); END;

    CREATE TABLE IF NOT EXISTS medusa_queue_grants (
      grant_id           TEXT PRIMARY KEY,
      grantee_project_id INTEGER NOT NULL,
      target_project_id  INTEGER NOT NULL,
      level              TEXT NOT NULL CHECK (level IN ('read','manage')),
      granted_at         TEXT NOT NULL,
      revoked_at         TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_medusa_queue_grants_live
      ON medusa_queue_grants(grantee_project_id, target_project_id) WHERE revoked_at IS NULL;
  `);
}

/**
 * The open database with the queue's tables on it.
 * @returns {object}
 * @throws {QueueError} When the store is not open
 */
function _db() {
  const db = store.getDb();
  if (!db) throw new QueueError(503, 'QUEUE_UNAVAILABLE', 'The TangleClaw store is not open.');
  if (_ensuredOn !== db) {
    ensureQueueSchema(db);
    _ensuredOn = db;
  }
  return db;
}

/**
 * A stored setting, created from `make` the first time it is asked for.
 * @param {object} db - An open database handle
 * @param {string} key - Setting name
 * @param {() => string} make - The value to store when there is none
 * @returns {string}
 */
function _meta(db, key, make) {
  const row = db.prepare('SELECT value FROM medusa_queue_meta WHERE key = ?').get(key);
  if (row) return row.value;
  const value = make();
  db.prepare('INSERT INTO medusa_queue_meta (key, value) VALUES (?, ?)').run(key, value);
  return value;
}

/**
 * Append one audit event.
 * @param {object} db - An open database handle
 * @param {object} e - `{itemId, messageId, kind, from, to, note, actor}`
 * @returns {void}
 */
function _event(db, { itemId = null, messageId = null, kind, from = null, to = null, note = null, actor }) {
  db.prepare(`INSERT INTO medusa_queue_events
      (item_id, message_id, kind, from_value, to_value, note, actor_kind, actor_project, actor_session, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    itemId, messageId, kind, from == null ? null : String(from), to == null ? null : String(to), note,
    actor.kind, actor.projectId ?? null, actor.sessionId ?? null, _internal.now().toISOString()
  );
}

/** The actor recorded for what the sweep does on its own. */
const SYSTEM_ACTOR = Object.freeze({ kind: 'system', projectId: null, sessionId: null });

// ── Intake ──

/**
 * Which kind of participant an exchange row names on one side. The Master has
 * no project, and the ledger records its session key when it sends but not when
 * it receives, so its workspace id settles the second case.
 * @param {object} e - Exchange row
 * @param {('sender'|'recipient')} side - Which side
 * @param {string|null} masterWorkspaceId - The live Master's workspace, if it is running
 * @returns {('project'|'master'|'system'|'external')}
 */
function _partyKind(e, side, masterWorkspaceId) {
  if (side === 'sender' && medusaExchanges.isSystemOrigin(e)) return 'system';
  if (e[`${side}_project_id`] != null) return 'project';
  const isMaster = e[`${side}_session_id`] === MASTER_KEY
    || (masterWorkspaceId !== null && e[`${side}_workspace_id`] === masterWorkspaceId);
  return isMaster ? 'master' : 'external';
}

/** The ledger as the last full sweep left it: which database, its newest fact, and when. */
let _swept = { db: null, factSeq: null, atMs: 0 };

/** A full sweep runs at least this often, even while the ledger records nothing new. */
const FULL_SWEEP_MS = 60 * 1000;

/**
 * Take one sweep over the exchange ledger: add every message the queue does
 * not hold yet, and copy the delivery facts of those it does.
 *
 * Safe to run at any time and any number of times. On the very first run the
 * ledger may already hold weeks of finished conversations; those stay out, and
 * everything still open, or sent from then on, comes in.
 *
 * Every change to the ledger appends a fact, so while its newest fact is the
 * one the last sweep saw there is nothing to take in and the comparison of both
 * tables is skipped. That keeps a read cheap: every read sweeps first.
 * @returns {{added: number, refreshed: number, pruned: number}}
 */
function sweep() {
  const db = _db();
  const now = _internal.now();
  const factSeq = db.prepare('SELECT MAX(fact_seq) AS seq FROM medusa_exchange_facts').get().seq;
  const current = _swept.db === db && _swept.factSeq === factSeq && Math.abs(now.getTime() - _swept.atMs) < FULL_SWEEP_MS;
  const taken = current ? { added: 0, refreshed: 0, pruned: 0 } : _withSavepoint(() => {
    const activatedAt = _meta(db, 'activated_at', () => now.toISOString());
    const added = _takeIn(db, activatedAt, now.toISOString());
    const refreshed = _refresh(db);
    return { added, refreshed, pruned: _prune(db, now.getTime()) };
  });
  if (!current) _swept = { db, factSeq, atMs: now.getTime() };
  // Apart from the intake, which must stand whatever happens here: a message
  // with no digest is still a message, and its view says it was not checked.
  try {
    _withSavepoint(() => _markDuplicates(db));
  } catch (err) {
    log.warn('Could not check new messages for repeats; they were taken in unchecked', { error: err.message });
  }
  return taken;
}

/**
 * Add the ledger's messages the queue does not hold yet.
 *
 * One message can have two ledger rows: the recipient's arrival can land before
 * the sender learns the Hub's id. The send row is the message once it knows
 * that id, and {@link _refresh} then folds the arrival into it.
 * @param {object} db - An open database handle
 * @param {string} activatedAt - When this queue first ran
 * @param {string} at - Now
 * @returns {number} Messages added
 */
function _takeIn(db, activatedAt, at) {
  const rows = db.prepare(`
    SELECT e.* FROM medusa_exchanges e
     WHERE NOT EXISTS (SELECT 1 FROM medusa_queue_messages m WHERE m.exchange_id = e.exchange_id)
       AND (e.terminal_at IS NULL OR e.created_at >= ?)
     ORDER BY e.created_at, e.exchange_id`).all(activatedAt);
  const insert = db.prepare(`INSERT INTO medusa_queue_messages
      (message_id, exchange_id, hub_id, origin, sender_project_id, sender_workspace_id, sender_kind,
       recipient_project_id, recipient_workspace_id, recipient_kind, priority, reply_required, reason_code,
       sent_at, taken_in_at, delivery_state, escalation, exchange_updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')`);
  const masterWorkspaceId = rows.length ? _internal.masterWorkspaceId() : null;
  for (const e of rows) {
    insert.run(
      _internal.id('qm'), e.exchange_id, e.hub_id, e.origin,
      e.sender_project_id, e.sender_workspace_id, _partyKind(e, 'sender', masterWorkspaceId),
      e.recipient_project_id, e.recipient_workspace_id, _partyKind(e, 'recipient', masterWorkspaceId),
      e.priority, e.reply_required, e.reason_code, e.created_at, at, e.state, e.esc_level
    );
  }
  return rows.length;
}

/**
 * Copy the ledger's current delivery facts onto the queue rows that are behind
 * it. The ledger prunes finished exchanges; a row whose exchange is gone keeps
 * the last facts copied.
 * @param {object} db - An open database handle
 * @returns {number} Rows updated
 */
function _refresh(db) {
  const behind = db.prepare(`
    SELECT m.message_id, e.* FROM medusa_queue_messages m
      JOIN medusa_exchanges e ON e.exchange_id = m.exchange_id
     WHERE e.updated_at != m.exchange_updated_at OR e.state != m.delivery_state`).all();
  const factAt = db.prepare(
    'SELECT MIN(at) AS at FROM medusa_exchange_facts WHERE exchange_id = ? AND fact = ?');
  const update = db.prepare(`UPDATE medusa_queue_messages
      SET hub_id = ?, delivery_state = ?, escalation = ?, read_at = COALESCE(?, read_at),
          acknowledged_at = COALESCE(?, acknowledged_at), ended_at = ?, ended_code = ?, exchange_updated_at = ?
    WHERE message_id = ?`);
  for (const e of behind) {
    update.run(e.hub_id, e.state, e.esc_level, factAt.get(e.exchange_id, 'read').at,
      factAt.get(e.exchange_id, 'acknowledged').at, e.terminal_at, e.terminal_code, e.updated_at, e.message_id);
    if (e.origin === 'send' && e.hub_id) _foldArrival(db, e.message_id, e.hub_id);
  }
  return behind.length;
}

/**
 * Fold an arrival row taken in earlier into the send row for the same message,
 * moving any triage already done on it. The folded row stays, pointing at the
 * one that replaced it, so an audit event that names it still resolves.
 * @param {object} db - An open database handle
 * @param {string} keepId - The send row's message id
 * @param {string} hubId - The Hub id both rows carry
 * @returns {void}
 */
function _foldArrival(db, keepId, hubId) {
  const twins = db.prepare(`SELECT * FROM medusa_queue_messages
    WHERE hub_id = ? AND message_id != ? AND folded_into IS NULL`).all(hubId, keepId);
  for (const twin of twins) {
    db.prepare(`INSERT OR IGNORE INTO medusa_queue_sources (item_id, message_id, linked_at)
      SELECT item_id, ?, linked_at FROM medusa_queue_sources WHERE message_id = ?`).run(keepId, twin.message_id);
    db.prepare('DELETE FROM medusa_queue_sources WHERE message_id = ?').run(twin.message_id);
    db.prepare(`UPDATE medusa_queue_messages SET digest = COALESCE(digest, ?), duplicate_of = COALESCE(duplicate_of, ?),
        disposition = CASE WHEN disposition = 'untriaged' THEN ? ELSE disposition END,
        disposition_at = COALESCE(disposition_at, ?) WHERE message_id = ?`)
      .run(twin.digest, twin.duplicate_of, twin.disposition, twin.disposition_at, keepId);
    db.prepare('UPDATE medusa_queue_messages SET duplicate_of = ? WHERE duplicate_of = ?').run(keepId, twin.message_id);
    db.prepare('UPDATE medusa_queue_messages SET folded_into = ? WHERE message_id = ?').run(keepId, twin.message_id);
    _event(db, { messageId: keepId, kind: 'message_folded', from: twin.message_id, to: keepId, actor: SYSTEM_ACTOR });
  }
}

/**
 * Digest the text of messages still sitting in a live inbox, and flag the ones
 * that repeat an earlier message between the same two workspaces.
 *
 * The text is read, digested and dropped. A message whose text was never seen
 * here (its recipient's listener was not running between two sweeps) has no
 * digest, and its view says the check did not happen rather than "not a repeat".
 * @param {object} db - An open database handle
 * @returns {void}
 */
function _markDuplicates(db) {
  const pending = db.prepare(`SELECT 1 FROM medusa_queue_messages
    WHERE digest IS NULL AND hub_id IS NOT NULL AND folded_into IS NULL AND ended_at IS NULL LIMIT 1`).get();
  if (!pending) return;
  const key = _meta(db, 'digest_key', () => crypto.randomBytes(32).toString('hex'));
  const find = db.prepare(`SELECT * FROM medusa_queue_messages
    WHERE hub_id = ? AND digest IS NULL AND folded_into IS NULL`);
  const earlier = db.prepare(`SELECT message_id, duplicate_of FROM medusa_queue_messages
    WHERE digest = ? AND message_id != ? AND folded_into IS NULL
      AND recipient_workspace_id = ? AND sender_workspace_id IS ? AND sent_at <= ? AND sent_at >= ?
    ORDER BY sent_at, message_id LIMIT 1`);
  const mark = db.prepare('UPDATE medusa_queue_messages SET digest = ?, duplicate_of = ? WHERE message_id = ?');
  for (const inbox of _internal.inboxes()) {
    for (const msg of inbox) {
      const text = msg ? msg.message ?? msg.text : null;
      if (!msg || typeof msg.id !== 'string' || typeof text !== 'string') continue;
      const row = find.get(msg.id);
      if (!row) continue;
      const digest = crypto.createHmac('sha256', key).update(text.trim().replace(/\s+/g, ' ')).digest('hex');
      const since = new Date(Date.parse(row.sent_at) - DUPLICATE_WINDOW_MS).toISOString();
      const first = earlier.get(digest, row.message_id, row.recipient_workspace_id, row.sender_workspace_id, row.sent_at, since);
      mark.run(digest, first ? (first.duplicate_of || first.message_id) : null, row.message_id);
    }
  }
}

/**
 * Remove old message rows that are finished with: delivery ended, no item
 * links them, and past {@link RETENTION}.
 * @param {object} db - An open database handle
 * @param {number} nowMs - Now
 * @returns {number} Rows removed
 */
function _prune(db, nowMs) {
  const cutoff = (ms) => new Date(nowMs - ms).toISOString();
  return Number(db.prepare(`DELETE FROM medusa_queue_messages
    WHERE NOT EXISTS (SELECT 1 FROM medusa_queue_sources s WHERE s.message_id = medusa_queue_messages.message_id)
      AND NOT EXISTS (SELECT 1 FROM medusa_exchanges e WHERE e.exchange_id = medusa_queue_messages.exchange_id)
      AND ((disposition = 'no_action' AND ended_at < ?) OR ended_at < ?)`)
    .run(cutoff(RETENTION.noActionMs), cutoff(RETENTION.untriagedMs)).changes);
}

/** The background sweep's timer, while it runs. */
let _timer = null;

/**
 * Sweep now and then on a timer, so messages are taken in while nobody is
 * looking. A failed sweep is logged and the next one tries again.
 * @param {number} [intervalMs] - Time between sweeps
 * @returns {void}
 */
function start(intervalMs = SWEEP_INTERVAL_MS) {
  if (_timer) return;
  const run = () => {
    try {
      sweep();
    } catch (err) {
      log.warn('Medusa action queue sweep failed; the next one will try again', { error: err.message });
    }
  };
  run();
  _timer = setInterval(run, intervalMs);
  if (typeof _timer.unref === 'function') _timer.unref();
}

/**
 * Stop the background sweep.
 * @returns {void}
 */
function stop() {
  if (_timer) clearInterval(_timer);
  _timer = null;
}

// ── Who may see what ──

/**
 * Work out what a caller may see: for each project whose queue is open to it,
 * the level and the reason. This one map drives every list, every detail read,
 * every write check and the access matrix, so they cannot disagree.
 *
 * - The operator and the Project Master see and manage everything (`all`). The
 *   Master may be held to reading by its own access level (`readOnly`).
 * - A project manages its own queue and reads those of its fleet
 *   (`medusa.sameFleet`). One that holds an active Architect or Project Manager
 *   role manages its fleet's.
 * - A grant from the operator adds one named project, in or out of the fleet.
 * @param {{kind: string, projectId?: (number|null), sessionId?: (number|null), readOnly?: boolean}} caller
 *   - A caller the route has already verified
 * @param {Map<number, Set<string>>} [sets] - Fleet sets already read, shared by {@link accessMatrix}
 * @returns {object} The viewer
 */
function resolveViewer(caller, sets = new Map()) {
  const actor = { kind: caller.kind, projectId: caller.projectId ?? null, sessionId: caller.sessionId ?? null };
  if (caller.kind === 'operator' || caller.kind === 'master') {
    return { actor, all: true, readOnly: caller.readOnly === true, reach: new Map() };
  }
  if (caller.kind !== 'project' || !Number.isInteger(caller.projectId)) {
    throw new QueueError(403, 'QUEUE_CALLER_UNKNOWN', 'The action queue answers only a verified caller.');
  }
  const mine = caller.projectId;
  const role = store.coordinatorRoles.getActiveForProject(mine);
  const coordinates = Boolean(role && COORDINATOR_ROLES.includes(role.role));
  const setOf = (id) => {
    if (!sets.has(id)) sets.set(id, medusa.fleetSet(id));
    return sets.get(id);
  };
  const reach = new Map([[mine, { level: 'manage', reason: 'own-project' }]]);
  for (const p of store.projects.list({ archived: true })) {
    if (p.id === mine || !medusa.sameFleet(mine, p.id, setOf)) continue;
    reach.set(p.id, coordinates
      ? { level: 'manage', reason: `fleet-role:${role.role}` }
      : { level: 'read', reason: 'same-fleet' });
  }
  for (const g of _liveGrants(mine)) {
    const held = reach.get(g.target_project_id);
    if (!held || (held.level === 'read' && g.level === 'manage')) {
      reach.set(g.target_project_id, { level: g.level, reason: 'grant', grantId: g.grant_id });
    }
  }
  return { actor, all: false, readOnly: false, reach };
}

/**
 * The live grants a project holds.
 * @param {number} granteeProjectId - Project id
 * @returns {object[]} Grant rows
 */
function _liveGrants(granteeProjectId) {
  return _db().prepare(`SELECT * FROM medusa_queue_grants
    WHERE grantee_project_id = ? AND revoked_at IS NULL ORDER BY granted_at, grant_id`).all(granteeProjectId);
}

/**
 * What a viewer may do with a project's queue.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {number|null} projectId - The project, or null for mail and work no project holds
 * @returns {{level: ('manage'|'read'), reason: string}|null}
 */
function _reachOf(viewer, projectId) {
  if (viewer.all) return { level: viewer.readOnly ? 'read' : 'manage', reason: viewer.actor.kind };
  return projectId == null ? null : viewer.reach.get(projectId) || null;
}

/**
 * What a viewer may do with one message. Its recipient's queue decides; its
 * sender may always read the record of its own mail.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} m - Message row
 * @returns {{level: ('manage'|'read'), reason: string}|null} Null: do not admit it exists
 */
function _messageAccess(viewer, m) {
  const reach = _reachOf(viewer, m.recipient_project_id);
  if (reach) return reach;
  if (viewer.actor.projectId != null && m.sender_project_id === viewer.actor.projectId) return { level: 'read', reason: 'sender' };
  return null;
}

/**
 * The project whose queue an item belongs in: its owner's, or while nobody owns
 * it, the one it was raised in.
 * @param {object} item - Item row
 * @returns {number|null}
 */
function _anchor(item) {
  return item.owner_project_id ?? item.home_project_id;
}

/**
 * What a viewer may do with one item.
 *
 * `redacted` is the cross-fleet answer: the viewer sent or received a message
 * behind the item, or raised it, so it may know the work exists and how it
 * stands, but not what the other fleet wrote about it or who there has it.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} item - Item row
 * @returns {{level: ('manage'|'read'|'redacted'), reason: string}|null} Null: do not admit it exists
 */
function _itemAccess(viewer, item) {
  const reach = _reachOf(viewer, _anchor(item));
  const mine = viewer.actor.projectId;
  const raised = mine != null && item.created_by_project === mine;
  if (reach) return raised && reach.level === 'read' ? { level: 'manage', reason: 'raised-it' } : reach;
  if (raised) return { level: 'redacted', reason: 'raised-it' };
  if (mine == null) return null;
  const party = _db().prepare(`SELECT 1 FROM medusa_queue_sources s JOIN medusa_queue_messages m ON m.message_id = s.message_id
    WHERE s.item_id = ? AND (m.recipient_project_id = ? OR m.sender_project_id = ?) LIMIT 1`).get(item.item_id, mine, mine);
  return party ? { level: 'redacted', reason: 'party-to-a-source' } : null;
}

// ── Views ──

/**
 * A project's name for a reader, or null when it no longer exists.
 * @param {number|null} projectId - Project id
 * @returns {{projectId: number, name: (string|null)}|null}
 */
function _project(projectId) {
  if (projectId == null) return null;
  const p = store.projects.get(projectId);
  return { projectId, name: p ? p.name : null };
}

/**
 * One side of a message as a viewer may see it. A direct party knows both
 * sides already, from the mail itself; anyone else sees only sides in reach.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} m - Message row
 * @param {('sender'|'recipient')} side - Which side
 * @returns {object}
 */
function _party(viewer, m, side) {
  const projectId = m[`${side}_project_id`];
  const mine = viewer.actor.projectId;
  const direct = mine != null && (m.sender_project_id === mine || m.recipient_project_id === mine);
  if (!direct && !_reachOf(viewer, projectId)) return { kind: m[`${side}_kind`], redacted: true };
  return { kind: m[`${side}_kind`], ...(_project(projectId) || {}), workspaceId: m[`${side}_workspace_id`] };
}

/**
 * Whole seconds between a stored time and now, never negative.
 * @param {string|null} iso - Stored time
 * @returns {number|null}
 */
function _age(iso) {
  return iso ? Math.max(0, Math.round((_internal.now().getTime() - Date.parse(iso)) / 1000)) : null;
}

/**
 * A message as a viewer may see it. Never its text.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} m - Message row
 * @param {{level: string, reason: string}} access - From {@link _messageAccess}
 * @returns {object}
 */
function _messageView(viewer, m, access) {
  return {
    messageId: m.message_id,
    hubId: m.hub_id,
    exchangeId: m.exchange_id,
    sender: _party(viewer, m, 'sender'),
    recipient: _party(viewer, m, 'recipient'),
    priority: m.priority,
    replyRequired: m.reply_required === 1,
    reason: m.reason_code,
    sentAt: m.sent_at,
    ageSeconds: _age(m.sent_at),
    delivery: {
      state: m.delivery_state, escalation: m.escalation, readAt: m.read_at, acknowledgedAt: m.acknowledged_at,
      endedAt: m.ended_at, endedCode: m.ended_code
    },
    duplicate: m.digest ? { checked: true, of: m.duplicate_of } : { checked: false, of: null },
    disposition: m.disposition,
    dispositionAt: m.disposition_at,
    access: { level: access.level, reason: access.reason }
  };
}

/**
 * An item as a viewer may see it.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} item - Item row
 * @param {{level: string, reason: string}} access - From {@link _itemAccess}
 * @returns {object}
 */
function _itemView(viewer, item, access) {
  const shared = {
    itemId: item.item_id,
    status: item.status,
    open: OPEN_STATUSES.includes(item.status),
    priority: item.priority,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    closedAt: item.closed_at,
    ageSeconds: _age(item.created_at),
    access: { level: access.level, reason: access.reason }
  };
  if (access.level === 'redacted') {
    return { ...shared, redacted: true, summary: `Work in another fleet: ${item.status.replace('_', ' ')}` };
  }
  return {
    ...shared,
    redacted: false,
    summary: item.summary,
    owner: _project(item.owner_project_id),
    raisedIn: _project(item.home_project_id),
    createdBy: { kind: item.created_by_kind, ...(_project(item.created_by_project) || {}) },
    nextAction: item.next_action,
    dueAt: item.due_at,
    overdue: Boolean(item.due_at && shared.open && Date.parse(item.due_at) < _internal.now().getTime()),
    blockedReason: item.blocked_reason,
    mergedInto: _visibleItemId(viewer, item.merged_into),
    revision: item.revision,
    sourceCount: _db().prepare('SELECT COUNT(*) AS n FROM medusa_queue_sources WHERE item_id = ?').get(item.item_id).n
  };
}

/**
 * An item's id when the viewer may know of that item, else null.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {string|null} itemId - Item id
 * @returns {string|null}
 */
function _visibleItemId(viewer, itemId) {
  if (itemId == null) return null;
  const row = _db().prepare('SELECT * FROM medusa_queue_items WHERE item_id = ?').get(itemId);
  return row && _itemAccess(viewer, row) ? itemId : null;
}

/**
 * The SQL that limits a query to what a viewer may see. It only narrows: every
 * row it returns is still judged by {@link _itemAccess} or
 * {@link _messageAccess} before it is shown.
 * @param {object} viewer - From {@link resolveViewer}
 * @returns {{items: {sql: string, params: Array}, messages: {sql: string, params: Array}}}
 */
function _scope(viewer) {
  if (viewer.all) return { items: { sql: '1', params: [] }, messages: { sql: 'm.folded_into IS NULL', params: [] } };
  const ids = JSON.stringify([...viewer.reach.keys()]);
  const mine = viewer.actor.projectId;
  return {
    items: {
      sql: `(COALESCE(i.owner_project_id, i.home_project_id) IN (SELECT value FROM json_each(?))
        OR i.created_by_project = ?
        OR EXISTS (SELECT 1 FROM medusa_queue_sources s JOIN medusa_queue_messages x ON x.message_id = s.message_id
                    WHERE s.item_id = i.item_id AND (x.recipient_project_id = ? OR x.sender_project_id = ?)))`,
      params: [ids, mine, mine, mine]
    },
    messages: {
      sql: '(m.folded_into IS NULL AND (m.recipient_project_id IN (SELECT value FROM json_each(?)) OR m.sender_project_id = ?))',
      params: [ids, mine]
    }
  };
}

/**
 * The condition that leaves out items a viewer sees only redacted.
 * @param {object} viewer - From {@link resolveViewer}
 * @returns {Array<[string, ...*]>} For {@link _and}
 */
function _readableItems(viewer) {
  if (viewer.all) return [];
  return [['COALESCE(i.owner_project_id, i.home_project_id) IN (SELECT value FROM json_each(?))',
    JSON.stringify([...viewer.reach.keys()])]];
}

/**
 * Join conditions onto a scope.
 * @param {{sql: string, params: Array}} scope - From {@link _scope}
 * @param {Array<[string, ...*]>} conditions - `[sql, ...params]` each
 * @returns {{sql: string, params: Array}}
 */
function _and(scope, conditions) {
  return {
    sql: [scope.sql, ...conditions.map((c) => c[0])].join(' AND '),
    params: [...scope.params, ...conditions.flatMap((c) => c.slice(1))]
  };
}

/**
 * The page a caller asked for, bounded.
 * @param {{limit?: number, offset?: number}} filters - Request filters
 * @returns {{limit: number, offset: number}}
 */
function _page(filters) {
  return { limit: Math.min(filters.limit || LIMITS.defaultPage, LIMITS.page), offset: filters.offset || 0 };
}

/**
 * List the work items a viewer may see, oldest and most urgent first.
 *
 * A filter on something a redacted view hides (owner, source) matches only
 * items the viewer can read, so a filter cannot be used to find out what the
 * redaction left out.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {{owner?: (number|'none'), status?: (string|'open'), priority?: string, minAgeSeconds?: number,
 *   source?: (string|number), overdue?: boolean, limit?: number, offset?: number}} [filters]
 *   `source` is a message id, or a sending project's id
 * @returns {{items: object[], total: number, limit: number, offset: number}}
 */
function listItems(viewer, filters = {}) {
  const db = _db();
  const conditions = [];
  const now = _internal.now();
  if (filters.owner === 'none') conditions.push(['i.owner_project_id IS NULL']);
  else if (filters.owner != null) conditions.push(['i.owner_project_id = ?', filters.owner]);
  if (filters.status === 'open') conditions.push(["i.status NOT IN ('done','superseded')"]);
  else if (filters.status) conditions.push(['i.status = ?', filters.status]);
  if (filters.priority) conditions.push(['i.priority = ?', filters.priority]);
  if (filters.minAgeSeconds) conditions.push(['i.created_at <= ?', new Date(now.getTime() - filters.minAgeSeconds * 1000).toISOString()]);
  if (filters.overdue) conditions.push(["i.due_at < ? AND i.status NOT IN ('done','superseded')", now.toISOString()]);
  if (filters.source != null) {
    conditions.push([`EXISTS (SELECT 1 FROM medusa_queue_sources s JOIN medusa_queue_messages x ON x.message_id = s.message_id
      WHERE s.item_id = i.item_id AND (x.message_id = ? OR x.hub_id = ? OR x.sender_project_id = ?))`,
    String(filters.source), String(filters.source), Number.isInteger(filters.source) ? filters.source : null]);
  }
  if (filters.owner != null || filters.source != null || filters.overdue === true) conditions.push(..._readableItems(viewer));
  const where = _and(_scope(viewer).items, conditions);
  const page = _page(filters);
  const rows = db.prepare(`SELECT i.* FROM medusa_queue_items i WHERE ${where.sql}
    ORDER BY i.status IN ('done','superseded'),
      CASE i.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, i.created_at, i.item_id
    LIMIT ? OFFSET ?`).all(...where.params, page.limit, page.offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM medusa_queue_items i WHERE ${where.sql}`).get(...where.params).n;
  const items = [];
  for (const row of rows) {
    const access = _itemAccess(viewer, row);
    if (access) items.push(_itemView(viewer, row, access));
  }
  return { items, total, ...page };
}

/**
 * List the messages a viewer may see, oldest first.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {{disposition?: string, recipient?: number, sender?: number, unread?: boolean, open?: boolean,
 *   duplicates?: boolean, minAgeSeconds?: number, limit?: number, offset?: number}} [filters]
 * @returns {{messages: object[], total: number, limit: number, offset: number}}
 */
function listMessages(viewer, filters = {}) {
  const db = _db();
  const conditions = [];
  if (filters.disposition) conditions.push(['m.disposition = ?', filters.disposition]);
  if (filters.recipient != null) conditions.push(['m.recipient_project_id = ?', filters.recipient]);
  if (filters.sender != null) {
    conditions.push(['m.sender_project_id = ?', filters.sender]);
    // Asking for a sender out of reach must not confirm what the view redacts.
    if (!_reachOf(viewer, filters.sender)) conditions.push(['m.recipient_project_id = ?', viewer.actor.projectId]);
  }
  if (filters.unread) conditions.push(['m.read_at IS NULL AND m.ended_at IS NULL']);
  if (filters.open) conditions.push(['m.ended_at IS NULL']);
  if (filters.duplicates) conditions.push(['m.duplicate_of IS NOT NULL']);
  if (filters.minAgeSeconds) {
    conditions.push(['m.sent_at <= ?', new Date(_internal.now().getTime() - filters.minAgeSeconds * 1000).toISOString()]);
  }
  const where = _and(_scope(viewer).messages, conditions);
  const page = _page(filters);
  const rows = db.prepare(`SELECT m.* FROM medusa_queue_messages m WHERE ${where.sql}
    ORDER BY m.sent_at, m.message_id LIMIT ? OFFSET ?`).all(...where.params, page.limit, page.offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM medusa_queue_messages m WHERE ${where.sql}`).get(...where.params).n;
  const messages = [];
  for (const row of rows) {
    const access = _messageAccess(viewer, row);
    if (access) messages.push(_messageView(viewer, row, access));
  }
  return { messages, total, ...page };
}

/**
 * The numbers a queue is read for: what has not been triaged, what is stuck,
 * and how old the oldest of it is.
 *
 * `untriaged` counts every message nobody has decided about; `untriagedOpen`
 * counts those whose conversation has not ended either. A notice that needed no
 * reply ends when it is acknowledged, so the first is usually much larger.
 *
 * Only queues in reach are counted. Work a viewer sees redacted, and mail it
 * sent out of its fleet, are listed but not counted: a total would say more
 * about the other fleet than the redacted row does.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {number|null} [projectId] - Count one project's queue only
 * @returns {object}
 */
function summarize(viewer, projectId = null) {
  const db = _db();
  const scope = _scope(viewer);
  const items = _and(scope.items, [..._readableItems(viewer), ...(projectId == null ? [] : [['i.owner_project_id = ?', projectId]])]);
  const messages = _and(scope.messages, [
    ...(viewer.all ? [] : [['m.recipient_project_id IN (SELECT value FROM json_each(?))', JSON.stringify([...viewer.reach.keys()])]]),
    ...(projectId == null ? [] : [['m.recipient_project_id = ?', projectId]])
  ]);
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of db.prepare(`SELECT i.status, COUNT(*) AS n FROM medusa_queue_items i WHERE ${items.sql} GROUP BY i.status`).all(...items.params)) {
    byStatus[r.status] = r.n;
  }
  const open = db.prepare(`SELECT MIN(i.created_at) AS oldest,
      SUM(i.owner_project_id IS NULL) AS unassigned, SUM(i.due_at IS NOT NULL AND i.due_at < ?) AS overdue
    FROM medusa_queue_items i WHERE ${items.sql} AND i.status NOT IN ('done','superseded')`)
    .get(_internal.now().toISOString(), ...items.params);
  const blocked = db.prepare(`SELECT i.owner_project_id AS owner, COUNT(*) AS n
    FROM medusa_queue_items i WHERE ${items.sql} AND i.status = 'blocked' AND i.owner_project_id IS NOT NULL
    GROUP BY i.owner_project_id ORDER BY n DESC, i.owner_project_id`).all(...items.params);
  const mail = db.prepare(`SELECT
      SUM(m.disposition = 'untriaged') AS untriaged,
      SUM(m.disposition = 'untriaged' AND m.ended_at IS NULL) AS untriagedOpen,
      SUM(m.read_at IS NULL AND m.ended_at IS NULL) AS unread,
      SUM(m.duplicate_of IS NOT NULL AND m.disposition = 'untriaged') AS possibleDuplicates,
      MIN(CASE WHEN m.disposition = 'untriaged' THEN m.sent_at END) AS oldest
    FROM medusa_queue_messages m WHERE ${messages.sql}`).get(...messages.params);
  return {
    items: {
      byStatus,
      open: OPEN_STATUSES.reduce((n, s) => n + byStatus[s], 0),
      unassigned: open.unassigned || 0,
      overdue: open.overdue || 0,
      oldestOpenAt: open.oldest,
      oldestOpenAgeSeconds: _age(open.oldest),
      blockedOwners: blocked.map((b) => ({ ..._project(b.owner), count: b.n }))
    },
    messages: {
      untriaged: mail.untriaged || 0,
      untriagedOpen: mail.untriagedOpen || 0,
      unread: mail.unread || 0,
      possibleDuplicates: mail.possibleDuplicates || 0,
      oldestUntriagedAt: mail.oldest,
      oldestUntriagedAgeSeconds: _age(mail.oldest)
    }
  };
}

/**
 * One project's own queue: the open work it owns, and the mail addressed to it
 * that nobody has triaged.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {number} projectId - The project
 * @returns {object}
 * @throws {QueueError} 404 when the project is missing or out of reach, which read the same
 */
function projectQueue(viewer, projectId) {
  const access = _reachOf(viewer, projectId);
  const project = _project(projectId);
  if (!access || !project || project.name === null) throw new QueueError(404, 'NOT_FOUND', 'No such project queue.');
  return {
    project,
    access: { level: access.level, reason: access.reason },
    summary: summarize(viewer, projectId),
    items: listItems(viewer, { owner: projectId, status: 'open', limit: LIMITS.page }).items,
    untriaged: listMessages(viewer, { recipient: projectId, disposition: 'untriaged', limit: LIMITS.page }).messages
  };
}

/**
 * One item, with the messages behind it and its history.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {string} itemId - Item id
 * @returns {{item: object, sources: object[], hiddenSources: number, events: object[]}}
 * @throws {QueueError} 404 when the item is missing or the viewer may not know of it
 */
function getItem(viewer, itemId) {
  const { row, access } = _itemFor(viewer, itemId);
  const item = _itemView(viewer, row, access);
  const sources = [];
  let hidden = 0;
  for (const m of _sourcesOf(itemId)) {
    const seen = _messageAccess(viewer, m);
    if (seen) sources.push(_messageView(viewer, m, seen));
    else hidden += 1;
  }
  // A redacted reader is told of its own messages only, and not how many others there are.
  if (access.level === 'redacted') return { item, sources, hiddenSources: null, events: [] };
  const events = _db().prepare('SELECT * FROM medusa_queue_events WHERE item_id = ? ORDER BY seq DESC LIMIT ?')
    .all(itemId, LIMITS.events).reverse().map((e) => _eventView(viewer, e));
  return { item, sources, hiddenSources: hidden, events };
}

/** Event kinds whose values are project ids. */
const PROJECT_EVENTS = Object.freeze(['assigned']);

/**
 * An audit event as a viewer may see it: a project out of reach is withheld.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} e - Event row
 * @returns {object}
 */
function _eventView(viewer, e) {
  const value = (v) => {
    if (v == null || !PROJECT_EVENTS.includes(e.kind)) return v;
    return _reachOf(viewer, Number(v)) ? _project(Number(v)) : { redacted: true };
  };
  const actorSeen = e.actor_project == null || _reachOf(viewer, e.actor_project);
  return {
    seq: e.seq,
    kind: e.kind,
    messageId: e.message_id,
    from: value(e.from_value),
    to: value(e.to_value),
    note: e.note,
    by: actorSeen
      ? { kind: e.actor_kind, ...(_project(e.actor_project) || {}), sessionId: e.actor_session }
      : { kind: e.actor_kind, redacted: true },
    at: e.at
  };
}

/**
 * The messages linked to an item, oldest first.
 * @param {string} itemId - Item id
 * @returns {object[]} Message rows
 */
function _sourcesOf(itemId) {
  return _db().prepare(`SELECT m.* FROM medusa_queue_sources s JOIN medusa_queue_messages m ON m.message_id = s.message_id
    WHERE s.item_id = ? ORDER BY m.sent_at, m.message_id`).all(itemId);
}

/**
 * Who may see and manage which project's queue, and why.
 *
 * A project gets its own row. The operator and the Master get one per project,
 * each computed the way that project's own requests are.
 * @param {object} viewer - From {@link resolveViewer}
 * @returns {{rows: object[], always: object[]}}
 */
function accessMatrix(viewer) {
  const sets = new Map();
  const rowFor = (projectId) => ({
    project: _project(projectId),
    can: [...resolveViewer({ kind: 'project', projectId }, sets).reach].map(([id, r]) => ({ queue: _project(id), ...r }))
  });
  const ids = viewer.all ? store.projects.list().map((p) => p.id) : [viewer.actor.projectId];
  return {
    rows: ids.map(rowFor),
    always: [
      { who: 'operator', level: 'manage', reason: 'operator' },
      { who: 'master', level: 'manage', reason: 'master', note: 'read only while the Master access level is read-only' }
    ]
  };
}

// ── Changes ──

/**
 * An item and what the viewer may do with it.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {string} itemId - Item id
 * @returns {{row: object, access: {level: string, reason: string}}}
 * @throws {QueueError} 404 when it is missing or the viewer may not know of it
 */
function _itemFor(viewer, itemId) {
  const row = _db().prepare('SELECT * FROM medusa_queue_items WHERE item_id = ?').get(String(itemId));
  const access = row ? _itemAccess(viewer, row) : null;
  if (!access) throw new QueueError(404, 'NOT_FOUND', 'No such work item.');
  return { row, access };
}

/**
 * An item the viewer may change, at the revision it was read at.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {string} itemId - Item id
 * @param {number} revision - The revision the caller read
 * @returns {object} Item row
 * @throws {QueueError} 403 without the right, 409 when someone changed it since
 */
function _writableItem(viewer, itemId, revision) {
  const { row, access } = _itemFor(viewer, itemId);
  if (access.level !== 'manage') {
    throw new QueueError(403, 'QUEUE_READ_ONLY', 'You may see this work item but not change it.', { reason: access.reason });
  }
  if (!Number.isInteger(revision)) {
    throw new QueueError(400, 'BAD_REQUEST', 'revision is required: the number you read with the item.');
  }
  if (row.revision !== revision) {
    throw new QueueError(409, 'QUEUE_REVISION_CONFLICT', 'This work item changed since you read it. Read it again, then retry.',
      { revision: row.revision });
  }
  return row;
}

/**
 * Messages the viewer may triage, by id.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {*} messageIds - Queue message ids, or Hub ids as `tc message read` prints them
 * @returns {object[]} Message rows, in the order given
 */
function _writableMessages(viewer, messageIds) {
  if (!Array.isArray(messageIds) || messageIds.length === 0 || messageIds.length > LIMITS.messageIds
    || !messageIds.every((id) => typeof id === 'string' && id)) {
    throw new QueueError(400, 'BAD_REQUEST', `messageIds must list 1 to ${LIMITS.messageIds} message ids.`);
  }
  const find = _db().prepare('SELECT * FROM medusa_queue_messages WHERE folded_into IS NULL AND (message_id = ? OR hub_id = ?)');
  const rows = [...new Set(messageIds)].map((id) => {
    const row = find.get(id, id);
    const access = row ? _messageAccess(viewer, row) : null;
    if (!access) throw new QueueError(404, 'NOT_FOUND', `No such message: ${id.slice(0, 128)}`);
    if (access.level !== 'manage') {
      throw new QueueError(403, 'QUEUE_READ_ONLY', 'You may see this message but not triage it.', { messageId: row.message_id, reason: access.reason });
    }
    return row;
  });
  return rows.filter((r, i) => rows.findIndex((x) => x.message_id === r.message_id) === i);
}

/**
 * A bounded text field.
 * @param {*} value - What the caller sent
 * @param {string} name - The field, for the refusal
 * @param {number} max - Longest accepted
 * @returns {string|null} Trimmed text, or null for none
 */
function _text(value, name, max) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new QueueError(400, 'BAD_REQUEST', `${name} must be text.`);
  const text = value.trim();
  if (text.length > max) throw new QueueError(400, 'BAD_REQUEST', `${name} is ${text.length} characters; the limit is ${max}.`);
  return text || null;
}

/**
 * One of a fixed set of values.
 * @param {*} value - What the caller sent
 * @param {string} name - The field, for the refusal
 * @param {readonly string[]} allowed - The set
 * @returns {string}
 */
function _oneOf(value, name, allowed) {
  if (!allowed.includes(value)) throw new QueueError(400, 'BAD_REQUEST', `${name} must be one of: ${allowed.join(', ')}.`);
  return value;
}

/**
 * A due time as stored, or null for none.
 * @param {*} value - An ISO 8601 date or date-time
 * @returns {string|null}
 */
function _dueAt(value) {
  if (value == null) return null;
  const match = typeof value === 'string'
    && /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  // Date.parse rolls an impossible day over into the next month; the round trip refuses it.
  const day = match && new Date(`${match[1]}T00:00:00.000Z`);
  if (!match || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== match[1] || Number.isNaN(Date.parse(value))) {
    throw new QueueError(400, 'BAD_REQUEST', 'dueAt must be a date (2026-12-31) or a date-time with a zone (2026-12-31T17:00:00Z).');
  }
  return new Date(value).toISOString();
}

/**
 * An owner the viewer may assign, or null for nobody.
 *
 * A project may hand work only to a project whose queue it can see. Work that
 * must cross fleets is assigned by the operator or the Master.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {*} value - Project id
 * @returns {number|null}
 */
function _owner(viewer, value) {
  if (value == null) return null;
  const project = Number.isInteger(value) ? store.projects.get(value) : null;
  if (!project || project.archived || !_reachOf(viewer, value)) {
    throw new QueueError(400, 'QUEUE_OWNER_UNKNOWN',
      'ownerProjectId names no project you can assign to. Work for another fleet is assigned by the operator or the Project Master.');
  }
  return value;
}

/**
 * Link messages to an item and mark them triaged.
 * @param {object} db - An open database handle
 * @param {string} itemId - Item id
 * @param {object[]} messages - Message rows
 * @param {object} actor - Who is linking
 * @param {string} at - Now
 * @returns {number} Links added; a message already on the item adds none
 */
function _link(db, itemId, messages, actor, at) {
  let added = 0;
  for (const m of messages) {
    const changes = db.prepare('INSERT OR IGNORE INTO medusa_queue_sources (item_id, message_id, linked_at) VALUES (?, ?, ?)')
      .run(itemId, m.message_id, at).changes;
    if (!Number(changes)) continue;
    db.prepare("UPDATE medusa_queue_messages SET disposition = 'linked', disposition_at = ? WHERE message_id = ?").run(at, m.message_id);
    _event(db, { itemId, messageId: m.message_id, kind: 'source_added', actor });
    added += 1;
  }
  return added;
}

/**
 * Refuse messages that already back another work item, unless the caller says
 * one message really asks for more than one thing.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object[]} messages - Message rows
 * @param {string|null} itemId - The item being linked to
 * @param {boolean} split - The caller's say-so
 * @returns {void}
 */
function _refuseLinked(viewer, messages, itemId, split) {
  if (split) return;
  for (const m of messages) {
    const other = _db().prepare(`SELECT i.* FROM medusa_queue_sources s JOIN medusa_queue_items i ON i.item_id = s.item_id
      WHERE s.message_id = ? AND s.item_id != ? ORDER BY i.created_at LIMIT 1`).get(m.message_id, itemId || '');
    if (!other) continue;
    const seen = _itemAccess(viewer, other) ? other.item_id : null;
    throw new QueueError(409, 'QUEUE_ALREADY_LINKED',
      `Message ${m.message_id} already has a work item${seen ? `, ${seen}` : ''}. Update that one, merge into it, or split if the message asks for a second thing`,
      { messageId: m.message_id, itemId: seen });
  }
}

/**
 * Turn one or more messages into a work item.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} input - `{messageIds, summary, ownerProjectId, priority, nextAction, dueAt, split}`
 * @returns {object} As {@link getItem}
 */
function createItem(viewer, input) {
  const db = _db();
  const messages = _writableMessages(viewer, input.messageIds);
  _refuseLinked(viewer, messages, null, input.split === true);
  const summary = _text(input.summary, 'summary', LIMITS.summary);
  if (!summary) throw new QueueError(400, 'BAD_REQUEST', 'summary is required: one line saying what needs doing.');
  const owner = _owner(viewer, input.ownerProjectId);
  const priority = _oneOf(input.priority ?? 'normal', 'priority', PRIORITIES);
  const nextAction = _text(input.nextAction, 'nextAction', LIMITS.nextAction);
  const dueAt = _dueAt(input.dueAt);
  const itemId = _internal.id('qi');
  const at = _internal.now().toISOString();
  _withSavepoint(() => {
    db.prepare(`INSERT INTO medusa_queue_items
        (item_id, summary, home_project_id, owner_project_id, priority, next_action, due_at, status,
         created_by_kind, created_by_project, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`).run(
      itemId, summary, messages[0].recipient_project_id, owner, priority, nextAction, dueAt,
      viewer.actor.kind, viewer.actor.projectId, at, at);
    _event(db, { itemId, kind: 'created', to: 'new', actor: viewer.actor });
    if (owner != null) _event(db, { itemId, kind: 'assigned', to: owner, actor: viewer.actor });
    _link(db, itemId, messages, viewer.actor, at);
  });
  return getItem(viewer, itemId);
}

/** The item fields an update may set: request name, column, event kind, and how the value is read. */
const EDITABLE = Object.freeze([
  { name: 'summary', column: 'summary', kind: 'summary', read: (v, x) => {
    const text = _text(x, 'summary', LIMITS.summary);
    if (!text) throw new QueueError(400, 'BAD_REQUEST', 'summary cannot be empty.');
    return text;
  } },
  { name: 'ownerProjectId', column: 'owner_project_id', kind: 'assigned', read: (v, x) => _owner(v, x) },
  { name: 'priority', column: 'priority', kind: 'priority', read: (v, x) => _oneOf(x, 'priority', PRIORITIES) },
  { name: 'nextAction', column: 'next_action', kind: 'next_action', read: (v, x) => _text(x, 'nextAction', LIMITS.nextAction) },
  { name: 'dueAt', column: 'due_at', kind: 'due', read: (v, x) => _dueAt(x) },
  { name: 'status', column: 'status', kind: 'status', read: (v, x) => _oneOf(x, 'status', STATUSES) },
  { name: 'blockedReason', column: 'blocked_reason', kind: 'blocked_reason', read: (v, x) => _text(x, 'blockedReason', LIMITS.note) }
]);

/**
 * Change an item: reassign it, move its status, or edit it. Each changed field
 * is one audit event with the value before and after.
 *
 * Nothing here touches a message: finishing work does not acknowledge the mail
 * that asked for it.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {string} itemId - Item id
 * @param {object} input - `{revision, note, ...fields}`, the fields of {@link EDITABLE}
 * @returns {object} As {@link getItem}
 */
function updateItem(viewer, itemId, input) {
  const db = _db();
  const row = _writableItem(viewer, itemId, input.revision);
  if (row.merged_into) throw new QueueError(409, 'QUEUE_ITEM_MERGED', 'This work item was merged into another; change that one.');
  const note = _text(input.note, 'note', LIMITS.note);
  const next = { ...row };
  const changed = [];
  for (const field of EDITABLE) {
    if (input[field.name] === undefined) continue;
    next[field.column] = field.read(viewer, input[field.name]);
    if (next[field.column] !== row[field.column]) changed.push(field);
  }
  if (next.status === 'blocked' && !next.blocked_reason) {
    throw new QueueError(400, 'BAD_REQUEST', 'blockedReason is required when status is blocked: say what it waits for.');
  }
  if (next.status !== 'blocked' && next.blocked_reason) {
    if (input.blockedReason) throw new QueueError(400, 'BAD_REQUEST', 'blockedReason applies only while status is blocked.');
    next.blocked_reason = null;
  }
  if (changed.length === 0) return getItem(viewer, itemId);
  if (!_reachOf(viewer, _anchor(next))) {
    throw new QueueError(403, 'QUEUE_OUT_OF_REACH',
      'This would return the work to a fleet you cannot see. Ask the operator or the Project Master to reassign it.');
  }
  const at = _internal.now().toISOString();
  const wasOpen = OPEN_STATUSES.includes(row.status);
  const isOpen = OPEN_STATUSES.includes(next.status);
  next.closed_at = isOpen ? null : (wasOpen ? at : row.closed_at);
  _withSavepoint(() => {
    db.prepare(`UPDATE medusa_queue_items SET summary = ?, owner_project_id = ?, priority = ?, next_action = ?, due_at = ?,
        status = ?, blocked_reason = ?, closed_at = ?, updated_at = ?, revision = revision + 1 WHERE item_id = ?`)
      .run(next.summary, next.owner_project_id, next.priority, next.next_action, next.due_at, next.status,
        next.blocked_reason, next.closed_at, at, itemId);
    for (const field of changed) {
      _event(db, { itemId, kind: field.kind, from: row[field.column], to: next[field.column], note, actor: viewer.actor });
    }
  });
  return getItem(viewer, itemId);
}

/**
 * Change which messages an item answers: add a second alert about the same
 * work, or take off one linked by mistake. A message taken off, and on no other
 * item, is untriaged again. An item always keeps at least one source.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {string} itemId - Item id
 * @param {object} input - `{revision, messageIds, removeMessageIds, split, note}`
 * @returns {object} As {@link getItem}
 */
function changeSources(viewer, itemId, input) {
  const db = _db();
  const row = _writableItem(viewer, itemId, input.revision);
  if (row.merged_into) throw new QueueError(409, 'QUEUE_ITEM_MERGED', 'This work item was merged into another; change that one.');
  if (input.messageIds === undefined && input.removeMessageIds === undefined) {
    throw new QueueError(400, 'BAD_REQUEST', 'Send messageIds to add, removeMessageIds to take off, or both.');
  }
  const add = input.messageIds === undefined ? [] : _writableMessages(viewer, input.messageIds);
  const remove = input.removeMessageIds === undefined ? [] : _writableMessages(viewer, input.removeMessageIds);
  const note = _text(input.note, 'note', LIMITS.note);
  _refuseLinked(viewer, add, itemId, input.split === true);
  const at = _internal.now().toISOString();
  _withSavepoint(() => {
    const changed = _link(db, itemId, add, viewer.actor, at) + _unlink(db, itemId, remove, viewer.actor, note);
    if (_sourcesOf(itemId).length === 0) {
      throw new QueueError(409, 'QUEUE_LAST_SOURCE', 'A work item keeps at least one message. Add the right one in the same request, or close the item.');
    }
    if (changed) db.prepare('UPDATE medusa_queue_items SET updated_at = ?, revision = revision + 1 WHERE item_id = ?').run(at, itemId);
  });
  return getItem(viewer, itemId);
}

/**
 * Take messages off an item.
 * @param {object} db - An open database handle
 * @param {string} itemId - Item id
 * @param {object[]} messages - Message rows
 * @param {object} actor - Who is unlinking
 * @param {string|null} note - Why
 * @returns {number} Links removed
 */
function _unlink(db, itemId, messages, actor, note) {
  let removed = 0;
  for (const m of messages) {
    const changes = db.prepare('DELETE FROM medusa_queue_sources WHERE item_id = ? AND message_id = ?').run(itemId, m.message_id).changes;
    if (!Number(changes)) continue;
    db.prepare(`UPDATE medusa_queue_messages SET disposition = 'untriaged', disposition_at = NULL
      WHERE message_id = ? AND NOT EXISTS (SELECT 1 FROM medusa_queue_sources WHERE message_id = ?)`).run(m.message_id, m.message_id);
    _event(db, { itemId, messageId: m.message_id, kind: 'source_removed', note, actor });
    removed += 1;
  }
  return removed;
}

/**
 * Merge one item into another: the messages behind both end up on the one that
 * stays, and the other is closed as superseded, pointing at it.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {string} itemId - The item that stays
 * @param {object} input - `{revision, fromItemId, fromRevision, note}`
 * @returns {object} As {@link getItem}, for the item that stays
 */
function mergeItems(viewer, itemId, input) {
  const db = _db();
  if (typeof input.fromItemId !== 'string' || input.fromItemId === itemId) {
    throw new QueueError(400, 'BAD_REQUEST', 'fromItemId must name the other work item.');
  }
  const keep = _writableItem(viewer, itemId, input.revision);
  const from = _writableItem(viewer, input.fromItemId, input.fromRevision);
  if (keep.merged_into || from.merged_into) throw new QueueError(409, 'QUEUE_ITEM_MERGED', 'One of these was already merged into another.');
  if (!OPEN_STATUSES.includes(keep.status)) {
    throw new QueueError(409, 'QUEUE_ITEM_CLOSED', 'The work item that stays is closed. Reopen it first, or merge the other way round.');
  }
  const note = _text(input.note, 'note', LIMITS.note);
  const at = _internal.now().toISOString();
  _withSavepoint(() => {
    for (const m of _sourcesOf(from.item_id)) {
      db.prepare('INSERT OR IGNORE INTO medusa_queue_sources (item_id, message_id, linked_at) VALUES (?, ?, ?)').run(itemId, m.message_id, at);
    }
    db.prepare('DELETE FROM medusa_queue_sources WHERE item_id = ?').run(from.item_id);
    db.prepare(`UPDATE medusa_queue_items SET status = 'superseded', blocked_reason = NULL, merged_into = ?,
      closed_at = COALESCE(closed_at, ?), updated_at = ?, revision = revision + 1 WHERE item_id = ?`).run(itemId, at, at, from.item_id);
    db.prepare('UPDATE medusa_queue_items SET updated_at = ?, revision = revision + 1 WHERE item_id = ?').run(at, itemId);
    _event(db, { itemId: from.item_id, kind: 'status', from: from.status, to: 'superseded', note, actor: viewer.actor });
    _event(db, { itemId: from.item_id, kind: 'merged_into', to: itemId, note, actor: viewer.actor });
    _event(db, { itemId, kind: 'merged_from', from: from.item_id, note, actor: viewer.actor });
  });
  return getItem(viewer, itemId);
}

/**
 * Record that messages need no work, or take that back. The messages stay in
 * their inboxes, unread and unacknowledged if they were.
 * @param {object} viewer - From {@link resolveViewer}
 * @param {object} input - `{messageIds, disposition: 'no_action'|'untriaged', note}`
 * @returns {{messages: object[]}}
 */
function setDisposition(viewer, input) {
  const db = _db();
  const to = _oneOf(input.disposition, 'disposition', ['no_action', 'untriaged']);
  const note = _text(input.note, 'note', LIMITS.note);
  const messages = _writableMessages(viewer, input.messageIds);
  const linked = messages.find((m) => m.disposition === 'linked');
  if (linked) {
    throw new QueueError(409, 'QUEUE_ALREADY_LINKED', 'This message already has a work item; change the work item instead.', { messageId: linked.message_id });
  }
  const at = _internal.now().toISOString();
  _withSavepoint(() => {
    for (const m of messages) {
      if (m.disposition === to) continue;
      db.prepare('UPDATE medusa_queue_messages SET disposition = ?, disposition_at = ? WHERE message_id = ?')
        .run(to, to === 'untriaged' ? null : at, m.message_id);
      _event(db, { messageId: m.message_id, kind: 'disposition', from: m.disposition, to, note, actor: viewer.actor });
    }
  });
  const find = db.prepare('SELECT * FROM medusa_queue_messages WHERE message_id = ?');
  return { messages: messages.map((m) => _messageView(viewer, find.get(m.message_id), _messageAccess(viewer, m))) };
}

// ── Grants ──

/**
 * Every live grant.
 * @returns {object[]}
 */
function listGrants() {
  return _db().prepare('SELECT * FROM medusa_queue_grants WHERE revoked_at IS NULL ORDER BY granted_at, grant_id')
    .all().map(_grantView);
}

/**
 * A grant for a reader.
 * @param {object} g - Grant row
 * @returns {object}
 */
function _grantView(g) {
  return {
    grantId: g.grant_id, grantee: _project(g.grantee_project_id), target: _project(g.target_project_id),
    level: g.level, grantedAt: g.granted_at, revokedAt: g.revoked_at
  };
}

/**
 * Let one project see or manage another's queue. The operator's decision
 * alone; it replaces an earlier grant for the same pair.
 * @param {{actor: object}} viewer - The operator's viewer
 * @param {object} input - `{granteeProjectId, targetProjectId, level}`
 * @returns {object}
 */
function grantAccess(viewer, input) {
  _requireOperator(viewer);
  const db = _db();
  const level = _oneOf(input.level, 'level', GRANT_LEVELS);
  const [grantee, target] = [input.granteeProjectId, input.targetProjectId];
  if (!Number.isInteger(grantee) || !Number.isInteger(target) || grantee === target
    || !store.projects.get(grantee) || !store.projects.get(target)) {
    throw new QueueError(400, 'BAD_REQUEST', 'granteeProjectId and targetProjectId must name two different projects.');
  }
  const grantId = _internal.id('qg');
  const at = _internal.now().toISOString();
  _withSavepoint(() => {
    db.prepare(`UPDATE medusa_queue_grants SET revoked_at = ?
      WHERE grantee_project_id = ? AND target_project_id = ? AND revoked_at IS NULL`).run(at, grantee, target);
    db.prepare(`INSERT INTO medusa_queue_grants (grant_id, grantee_project_id, target_project_id, level, granted_at)
      VALUES (?, ?, ?, ?, ?)`).run(grantId, grantee, target, level, at);
    _event(db, { kind: 'grant', from: grantId, to: `${grantee}:${target}:${level}`, actor: viewer.actor });
  });
  return _grantView(db.prepare('SELECT * FROM medusa_queue_grants WHERE grant_id = ?').get(grantId));
}

/**
 * Take a grant back.
 * @param {{actor: object}} viewer - The operator's viewer
 * @param {string} grantId - Grant id
 * @returns {object}
 */
function revokeAccess(viewer, grantId) {
  _requireOperator(viewer);
  const db = _db();
  const changes = db.prepare('UPDATE medusa_queue_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
    .run(_internal.now().toISOString(), String(grantId)).changes;
  if (!Number(changes)) throw new QueueError(404, 'NOT_FOUND', 'No such live grant.');
  _event(db, { kind: 'grant_revoked', from: String(grantId), actor: viewer.actor });
  return _grantView(db.prepare('SELECT * FROM medusa_queue_grants WHERE grant_id = ?').get(String(grantId)));
}

/**
 * Refuse anyone but the operator.
 * @param {{actor: object}} viewer - From {@link resolveViewer}
 * @returns {void}
 */
function _requireOperator(viewer) {
  if (viewer.actor.kind !== 'operator') {
    throw new QueueError(403, 'OPERATOR_ONLY', 'Only the operator changes who may see a queue.');
  }
}

module.exports = {
  STATUSES, OPEN_STATUSES, PRIORITIES, DISPOSITIONS, GRANT_LEVELS, LIMITS, RETENTION,
  QueueError,
  ensureQueueSchema,
  sweep, start, stop,
  resolveViewer, accessMatrix,
  summarize, listItems, listMessages, projectQueue, getItem,
  createItem, updateItem, changeSources, mergeItems, setDisposition,
  listGrants, grantAccess, revokeAccess,
  _internal
};
