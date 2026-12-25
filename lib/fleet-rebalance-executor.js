'use strict';

/**
 * Carries out what the quota balancer decides (#3481).
 *
 * `lib/fleet-quota-balancer.js` says which seats should move to another engine
 * and when they come back. This module keeps the fleet's policy, queues those
 * moves, and does each one only once its seat has come to rest.
 *
 * - **Who starts a move.** In `advisory` mode the operator applies the plan a
 *   preview showed. In `auto-boundary` mode the monitor queues it. In `off`
 *   nothing moves.
 * - **When it happens.** Through `lib/model-switch.js` in `boundary` mode, never
 *   `outage-takeover`: a seat whose quota is already exhausted stays with the
 *   takeover path. Until the seat is at rest, with a safe-to-clear receipt, a
 *   clean and pushed worktree and no reply owed, the move waits.
 * - **What it is based on.** Every step decides again from current readings. A
 *   reading that is too old is refreshed first; if that fails, nothing moves.
 * - **When it goes wrong.** A move that fails is not tried again until the
 *   operator applies the plan again or changes the policy, because each try may
 *   wrap a session. A seat left without a session is started again as it was.
 *
 * Seats are the fleet's member projects, and a seat id is the project id as a
 * string. Storage is two tables of its own, created when they are missing.
 *
 * @module lib/fleet-rebalance-executor
 */

const crypto = require('node:crypto');
const store = require('./store');
const balancer = require('./fleet-quota-balancer');
const { createLogger } = require('./logger');

const log = createLogger('fleet-rebalance');

const MINUTE_MS = 60000;
/** How often the monitor looks at queued moves and automatic fleets. */
const DEFAULT_INTERVAL_MS = MINUTE_MS;
/** Shortest time between two refreshes of one engine's quota reading. */
const PROBE_RETRY_MS = 5 * MINUTE_MS;
/** Who the monitor acts as in audit records. */
const SYSTEM_ACTOR = 'system:fleet-balancer';
/** Reasons to hold a seat that say nothing about whether its move is still wanted. */
const TELEMETRY_HOLDS = Object.freeze(['no-telemetry', 'stale-telemetry']);

/** Projects whose switch is running in this process. */
const _inFlight = new Set();
/** Fleets being worked through now: group id to the running pass. */
const _passes = new Map();
/** When each engine's reading was last refreshed. */
const _probedAt = new Map();
/** Database handles that have the tables. */
const _ready = new WeakSet();
/** @type {NodeJS.Timeout|null} */
let _timer = null;

/**
 * Resolve the seams against the real modules. The heavy ones load on first use.
 * @param {object} [deps]
 * @returns {object}
 */
function _deps(deps) {
  return {
    observer: null,
    now: Date.now,
    readHeadroom: () => {
      const { readQuotaHeadroom } = require('./usage-windows');
      return typeof readQuotaHeadroom === 'function' ? readQuotaHeadroom() : null;
    },
    refreshProbe: (engine) => {
      const usage = require('./usage-windows');
      return usage.PROVIDERS.includes(engine) ? usage.refreshUsageProbe(engine) : null;
    },
    switchSeat: (name, opts, switchDeps) => require('./model-switch').switchSessionModel(name, opts, switchDeps),
    launchSeat: (name) => require('./sessions').launchSession(name, { continuityMode: 'continue' }),
    checkControl: (projectId) => require('./control-gate').checkMutation({ surface: 'session-command', subject: { kind: 'target', projectId } }),
    owedReplies: _owedReplies,
    sendNotice: _sendNotice,
    background: (work) => { setImmediate(work); },
    ...deps
  };
}

/**
 * The database, with this module's tables in it.
 * @returns {import('node:sqlite').DatabaseSync}
 */
function _db() {
  const db = store.getDb();
  if (!db) throw new Error('Store not initialized. Call store.init() first.');
  if (!_ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fleet_rebalance_policies (
        group_id    TEXT    PRIMARY KEY REFERENCES project_groups(id) ON DELETE CASCADE,
        policy_json TEXT    NOT NULL CHECK (json_valid(policy_json)),
        revision    INTEGER NOT NULL CHECK (revision >= 1),
        updated_at  TEXT    NOT NULL,
        updated_by  TEXT    NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 200)
      );
      CREATE TABLE IF NOT EXISTS fleet_rebalance_seats (
        group_id          TEXT    NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
        project_id        INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        queued_json       TEXT    CHECK (queued_json IS NULL OR json_valid(queued_json)),
        last_move_json    TEXT    CHECK (last_move_json IS NULL OR json_valid(last_move_json)),
        engine_prefs_json TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(engine_prefs_json)),
        PRIMARY KEY (group_id, project_id)
      );
    `);
    _ready.add(db);
  }
  return db;
}

/**
 * Run `fn` as one unit, inside the caller's transaction if there is one.
 * @param {() => *} fn - Synchronous work.
 * @returns {*} Whatever `fn` returns.
 */
function _atomic(fn) {
  const db = _db();
  db.exec('SAVEPOINT fleet_rebalance');
  try {
    const out = fn();
    db.exec('RELEASE fleet_rebalance');
    return out;
  } catch (err) {
    db.exec('ROLLBACK TO fleet_rebalance');
    db.exec('RELEASE fleet_rebalance');
    throw err;
  }
}

/**
 * Write one audit row, or throw so that the change it records is undone too.
 * @param {string} eventType - Without the `fleet.rebalance_` prefix.
 * @param {number|null} projectId
 * @param {object} detail
 * @returns {void}
 */
function _audit(eventType, projectId, detail) {
  store.activity.logOrThrow({ eventType: `fleet.rebalance_${eventType}`, ...(projectId ? { projectId } : {}), detail });
}

// ── Policy ──

/**
 * A fleet's stored policy.
 * @param {string} groupId
 * @returns {{policy: object, revision: number, updatedAt: (string|null), updatedBy: (string|null)}} Revision 0 before the first write.
 */
function _loadPolicy(groupId) {
  const row = _db().prepare('SELECT * FROM fleet_rebalance_policies WHERE group_id = ?').get(groupId);
  if (!row) return { policy: {}, revision: 0, updatedAt: null, updatedBy: null };
  return { policy: JSON.parse(row.policy_json), revision: row.revision, updatedAt: row.updated_at, updatedBy: row.updated_by };
}

/**
 * Store a policy.
 * @param {string} groupId
 * @param {object} policy - Already validated.
 * @param {number} revision
 * @param {string} actor
 * @param {number} nowMs
 * @returns {void}
 */
function _savePolicy(groupId, policy, revision, actor, nowMs) {
  _db().prepare(
    `INSERT INTO fleet_rebalance_policies (group_id, policy_json, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(group_id) DO UPDATE SET policy_json = excluded.policy_json, revision = excluded.revision,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`
  ).run(groupId, JSON.stringify(policy), revision, new Date(nowMs).toISOString(), actor);
}

/**
 * What is wrong with a policy for this fleet, beyond its shape: a seat that is
 * not a member, or an engine that is not installed.
 * @param {object} policy
 * @param {number[]} members
 * @returns {string[]}
 */
function _policyFaults(policy, members) {
  const errors = balancer.validateBalancerPolicy(policy);
  if (errors.length > 0) return errors;
  const known = new Set(members.map(String));
  const groups = policy.roleGroups || [];
  const seats = new Set([...groups.flatMap((g) => g.seats), ...Object.keys(policy.seats || {})]);
  for (const seatId of seats) if (!known.has(seatId)) errors.push(`seat "${seatId}" is not a member of this fleet`);
  const layers = [policy.global, policy.fleet, ...groups.map((g) => g.policy), ...Object.values(policy.seats || {})].filter(Boolean);
  const engines = new Set(layers.flatMap((l) => [l.primary, ...(l.fallbackChain || [])]).filter(Boolean).map((t) => t.engine));
  for (const engine of engines) if (!store.engines.get(engine)) errors.push(`"${engine}" is not an installed engine`);
  return errors;
}

/**
 * A fleet's policy with the state of each seat, or the refusal.
 * @param {string} groupId - The `project_groups` id.
 * @returns {object}
 */
function readPolicy(groupId) {
  if (!store.projectGroups.get(groupId)) return { ok: false, code: 'FLEET_NOT_FOUND' };
  const seats = _seats(groupId).map((s) => ({ seatId: s.seatId, name: s.project.name, current: s.current, queued: s.queued, lastMove: s.lastMove }));
  return { ok: true, ..._loadPolicy(groupId), seats };
}

/**
 * Replace a fleet's policy, if it is still at the revision the caller read.
 * @param {string} groupId
 * @param {object} body
 * @param {number} body.expectedRevision - The revision the caller read (0 before the first write).
 * @param {object} body.policy - See `lib/fleet-quota-balancer.js`; seat ids are project ids.
 * @param {string} actor
 * @param {object} [deps]
 * @returns {object}
 */
function writePolicy(groupId, body, actor, deps) {
  const { now } = _deps(deps);
  if (!store.projectGroups.get(groupId)) return { ok: false, code: 'FLEET_NOT_FOUND' };
  const { expectedRevision, policy, ...rest } = _object(body);
  const errors = Object.keys(rest).map((key) => `unknown field "${key}"; allowed: expectedRevision, policy`);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) errors.push('expectedRevision must be the revision you read (0 before the first write)');
  errors.push(..._policyFaults(policy, store.projectGroups.listMembers(groupId)));
  if (errors.length > 0) return { ok: false, code: 'INVALID_REQUEST', errors };
  return _atomic(() => {
    const { revision } = _loadPolicy(groupId);
    if (revision !== expectedRevision) {
      return { ok: false, code: 'REVISION_CONFLICT', message: `the policy is at revision ${revision}, not ${expectedRevision}; read it again and retry`, currentRevision: revision };
    }
    _savePolicy(groupId, policy, revision + 1, actor, now());
    _audit('policy_updated', null, { groupId, actor, revision: revision + 1, policy });
    return { ok: true, ..._loadPolicy(groupId) };
  });
}

/**
 * A request body as an object, so that reading its fields is safe.
 * @param {*} body
 * @returns {object}
 */
function _object(body) {
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

// ── Seats ──

/**
 * The fleet's members with what this module stores about each, and the engine
 * and model each one runs now.
 * @param {string} groupId
 * @returns {Array<{seatId: string, project: object, session: (object|null), current: (object|null), queued: (object|null), lastMove: (object|null), prefs: object}>}
 */
function _seats(groupId) {
  const rows = new Map(_db().prepare('SELECT * FROM fleet_rebalance_seats WHERE group_id = ?').all(groupId).map((r) => [r.project_id, r]));
  return store.projectGroups.listMembers(groupId).map((id) => store.projects.get(id)).filter(Boolean).map((project) => {
    const row = rows.get(project.id);
    const session = store.sessions.getActive(project.id);
    return {
      seatId: String(project.id),
      project,
      session,
      current: session ? _currentTarget(project, session) : null,
      queued: row && row.queued_json ? JSON.parse(row.queued_json) : null,
      lastMove: row && row.last_move_json ? JSON.parse(row.last_move_json) : null,
      prefs: row ? JSON.parse(row.engine_prefs_json) : {}
    };
  });
}

/**
 * The engine and model a session runs: the model it was started with, or the
 * project's own choice when that was made for the same engine. Which account it
 * uses is not known, so it is not named; the evaluator then never plans a move
 * that would only change the account, which no switch could carry out.
 * @param {object} project
 * @param {object} session
 * @returns {{engine: string, model?: string}}
 */
function _currentTarget(project, session) {
  const engine = session.engineId || project.engineId;
  const launched = require('./profile-reconciler').getDesiredProfile(`session:${session.id}`);
  const model = (launched && launched.model) || (project.engineId === engine && _projectConfig(project).model);
  return model ? { engine, model } : { engine };
}

/**
 * A project's config, or an empty one when it cannot be read.
 * @param {object} project
 * @returns {object}
 */
function _projectConfig(project) {
  try {
    return store.projectConfig.load(project.path) || {};
  } catch (err) {
    log.warn('Could not read a seat\'s project config', { project: project.name, error: err.message });
    return {};
  }
}

/**
 * Store what changed about one seat.
 * @param {string} groupId
 * @param {object} seat - From {@link _seats}; updated in place.
 * @param {{queued?: (object|null), lastMove?: (object|null), prefs?: object}} change
 * @returns {void}
 */
function _saveSeat(groupId, seat, change) {
  Object.assign(seat, change);
  const json = (v) => (v ? JSON.stringify(v) : null);
  _db().prepare(
    `INSERT INTO fleet_rebalance_seats (group_id, project_id, queued_json, last_move_json, engine_prefs_json) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(group_id, project_id) DO UPDATE SET queued_json = excluded.queued_json, last_move_json = excluded.last_move_json,
       engine_prefs_json = excluded.engine_prefs_json`
  ).run(groupId, seat.project.id, json(seat.queued), json(seat.lastMove), JSON.stringify(seat.prefs));
}

/**
 * How many messages a session still has to answer.
 * @param {object} project
 * @param {object} session
 * @returns {number}
 */
function _owedReplies(project, session) {
  const workspaceId = require('./medusa-registry').getWorkspaceId(project.path, session.id);
  if (!workspaceId) return 0;
  return store.medusaExchanges.listOpenForRecipient(workspaceId, { hubBoundOnly: true }).filter(require('./medusa-exchanges').isOwedReply).length;
}

/**
 * Tell the fleet's coordinator, if one is running. Never throws: a move does
 * not depend on its notice.
 * @param {string} groupId
 * @param {string} message
 * @returns {Promise<boolean>} Whether it was sent.
 */
async function _sendNotice(groupId, message) {
  try {
    const read = require('./fleet-succession').readSettings(groupId);
    const project = read.ok && read.settings.batonHolderId ? store.projects.get(read.settings.batonHolderId) : null;
    const session = project && store.sessions.getActive(project.id);
    const to = session && require('./medusa-registry').getWorkspaceId(project.path, session.id);
    if (!to) {
      log.info('No running coordinator to tell about a rebalance', { groupId });
      return false;
    }
    await require('./medusa').sendSystemMessage({ to, message });
    return true;
  } catch (err) { // prawduct:allow prawduct/broad-except -- the move is done or queued either way; a notice that cannot be sent must not undo or hide it
    log.warn('Could not tell the coordinator about a rebalance', { groupId, error: err.message });
    return false;
  }
}

// ── Deciding ──

/**
 * Refresh the readings of these engines, each at most once per
 * {@link PROBE_RETRY_MS}.
 * @param {string[]} engines
 * @param {object} d - From {@link _deps}.
 * @returns {Promise<boolean>} Whether any refresh was started.
 */
async function _refreshReadings(engines, d) {
  const due = [...new Set(engines)].filter((engine) => !(d.now() - _probedAt.get(engine) < PROBE_RETRY_MS));
  await Promise.all(due.map(async (engine) => {
    _probedAt.set(engine, d.now());
    try {
      await d.refreshProbe(engine);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a refresh that fails leaves the old reading, which the evaluator then refuses to act on
      log.warn('Could not refresh a quota reading', { engine, error: err.message });
    }
  }));
  return due.length > 0;
}

/**
 * Read how much quota is left. Without a reader, or when it fails, there are no
 * readings, and then no seat moves.
 * @param {object} d
 * @returns {Promise<{nowMs: number, records: object[], problems: string[]}>}
 */
async function _headroom(d) {
  try {
    const answer = await d.readHeadroom();
    if (!answer) return { nowMs: d.now(), records: [], problems: ['this version has no reader for quota headroom yet'] };
    return { nowMs: answer.nowMs, records: answer.records, problems: answer.problems.map((p) => `${p.provider}: ${p.message}`) };
  } catch (err) { // prawduct:allow prawduct/broad-except -- fails closed: no readings means no moves, and the message is shown in the preview
    return { nowMs: d.now(), records: [], problems: [`the quota readings could not be read: ${err.message}`] };
  }
}

/**
 * What should happen in a fleet now. Policy and seats are read after the last
 * wait, so a caller that goes on without waiting acts on what is true.
 * @param {string} groupId
 * @param {object} d
 * @returns {Promise<object>} The evaluator's answer, with `revision`, `seats` and `problems`.
 */
async function _assess(groupId, d) {
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { nowMs, records, problems } = await _headroom(d);
    const { policy, revision } = _loadPolicy(groupId);
    const seats = _seats(groupId);
    const running = seats.filter((s) => s.session).map(({ seatId, current, lastMove }) => ({ seatId, current, lastMove }));
    const result = balancer.evaluateFleetBalance({ policy, seats: running, headroom: records, nowMs });
    // eslint-disable-next-line no-await-in-loop
    if (result.needsProbe.length > 0 && await _refreshReadings(result.needsProbe.map((p) => p.engine), d)) continue;
    return { ...result, revision, seats, problems };
  }
}

/**
 * A name for exactly these moves under this policy, so that the operator
 * applies what they saw.
 * @param {number} revision
 * @param {object[]} moves
 * @returns {string}
 */
function _planId(revision, moves) {
  return crypto.createHash('sha256').update(JSON.stringify([revision, moves.map((m) => [m.seatId, m.action, m.to])])).digest('hex').slice(0, 16);
}

/**
 * What a rebalance would do now. Changes nothing in the fleet; a quota reading
 * that is too old is refreshed.
 * @param {string} groupId
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function preview(groupId, deps) {
  if (!store.projectGroups.get(groupId)) return { ok: false, code: 'FLEET_NOT_FOUND' };
  const a = await _assess(groupId, _deps(deps));
  const byId = new Map(a.seats.map((s) => [s.seatId, s]));
  const named = (entry) => ({ ...entry, name: byId.get(entry.seatId).project.name });
  return {
    ok: true,
    mode: a.mode,
    revision: a.revision,
    planId: _planId(a.revision, a.moves),
    moves: a.moves.map(({ lastMove: _lastMove, ...move }) => named(move)),
    holds: a.holds.map(named),
    queued: a.seats.filter((s) => s.queued).map((s) => named({ seatId: s.seatId, ...s.queued })),
    nextRestoreAt: a.nextRestoreAt,
    staleReadings: a.needsProbe,
    warnings: [...a.warnings, ...a.problems]
  };
}

// ── Queue ──

/**
 * Queue a planned move for a seat, with its audit row.
 * @param {string} groupId
 * @param {object} seat
 * @param {object} move - From the evaluator.
 * @param {number} revision
 * @param {string} actor
 * @param {object} d
 * @returns {void}
 */
function _enqueue(groupId, seat, move, revision, actor, d) {
  const { seatId: _seatId, ...planned } = move;
  const queued = { ...planned, state: 'waiting', waitingFor: [], revision, requestedBy: actor, queuedAt: new Date(d.now()).toISOString() };
  _saveSeat(groupId, seat, { queued });
  _audit('queued', seat.project.id, { groupId, actor, action: move.action, from: move.from, to: move.to, reason: move.reason, trigger: move.trigger });
}

/**
 * Take a move out of the queue.
 * @param {string} groupId
 * @param {object} seat
 * @param {string} reason
 * @param {string} actor
 * @returns {void}
 */
function _cancel(groupId, seat, reason, actor) {
  const { action, from, to, requestedBy } = seat.queued;
  _atomic(() => {
    _saveSeat(groupId, seat, { queued: null });
    _audit('cancelled', seat.project.id, { groupId, actor, action, from, to, requestedBy, reason });
  });
}

/**
 * Put a queued move back to waiting, saying for what.
 * @param {string} groupId
 * @param {object} seat
 * @param {string[]} waitingFor
 * @returns {void}
 */
function _keepWaiting(groupId, seat, waitingFor) {
  if (seat.queued.state === 'waiting' && JSON.stringify(seat.queued.waitingFor) === JSON.stringify(waitingFor)) return;
  _saveSeat(groupId, seat, { queued: { ...seat.queued, state: 'waiting', waitingFor } });
}

/**
 * How a target reads in a message.
 * @param {{engine: string, model?: string}} target
 * @returns {string}
 */
function _label(target) {
  return target.model ? `${target.engine}/${target.model}` : target.engine;
}

/**
 * @param {object} queued
 * @param {object} move
 * @returns {boolean} Whether a queued move and a planned one lead to the same place.
 */
function _isSameMove(queued, move) {
  return queued.action === move.action && _label(queued.to) === _label(move.to);
}

/**
 * Tell the coordinator which seats to bring to rest.
 * @param {string} groupId
 * @param {Array<{seat: object, move: object}>} added
 * @param {object} d
 * @returns {Promise<boolean>}
 */
function _announceQueued(groupId, added, d) {
  const list = added.map(({ seat, move }) => `${seat.project.name}: ${_label(move.from)} to ${_label(move.to)}`).join('; ');
  return d.sendNotice(groupId, `[TangleClaw] Quota rebalance queued for ${added.length} seat(s): ${list}. Each one is wrapped and started again on its new engine `
    + 'once it is at rest, safe to clear and owes no reply. Nothing is interrupted.');
}

/**
 * Queue the plan the operator saw.
 * @param {string} groupId
 * @param {{planId: string}} body - `planId` from {@link preview}.
 * @param {string} actor
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function applyPlan(groupId, body, actor, deps) {
  const d = _deps(deps);
  if (!store.projectGroups.get(groupId)) return { ok: false, code: 'FLEET_NOT_FOUND' };
  const { planId } = _object(body);
  if (typeof planId !== 'string' || !planId) return { ok: false, code: 'INVALID_REQUEST', errors: ['planId must be the one the preview gave you'] };
  const a = await _assess(groupId, d);
  if (a.mode === 'off') return { ok: false, code: 'BALANCER_OFF', message: 'quota balancing is off for this fleet' };
  const current = _planId(a.revision, a.moves);
  if (current !== planId) {
    return { ok: false, code: 'PLAN_CHANGED', message: 'the plan has changed since you saw it; nothing was queued. Look at the new preview and apply that one.', planId: current };
  }
  if (a.moves.length === 0) return { ok: false, code: 'NOTHING_PLANNED', message: 'no seat needs to move now', staleReadings: a.needsProbe };
  const added = [];
  _atomic(() => {
    for (const move of a.moves) {
      const seat = a.seats.find((s) => s.seatId === move.seatId);
      if (seat.queued && (seat.queued.state === 'moving' || (seat.queued.state === 'waiting' && _isSameMove(seat.queued, move)))) continue;
      _enqueue(groupId, seat, move, a.revision, actor, d);
      added.push({ seat, move });
    }
    _audit('applied', null, { groupId, actor, planId, seats: added.map(({ seat }) => seat.project.id) });
  });
  const notified = added.length > 0 && await _announceQueued(groupId, added, d);
  d.background(() => {
    runFleet(groupId, deps).catch((err) => log.error('A rebalance pass failed', { groupId, error: err.message }));
  });
  return { ok: true, planId, notified, queued: a.moves.map((m) => ({ seatId: m.seatId, action: m.action, from: m.from, to: m.to, reason: m.reason })) };
}

// ── Pins ──

/**
 * When the quota that decides about this seat starts again: of its primary's
 * windows, the one with the least left.
 * @param {object[]} records
 * @param {{engine: string, poolId?: string}} target
 * @param {number} nowMs
 * @returns {string|null}
 */
function _nextReset(records, target, nowMs) {
  const running = records.filter((r) => r.engine === target.engine && (!target.poolId || r.poolId === target.poolId)
    && r.windowKind !== 'minute' && Date.parse(r.resetsAt) > nowMs);
  running.sort((a, b) => a.remainingPct - b.remainingPct);
  return running.length > 0 ? running[0].resetsAt : null;
}

/**
 * Keep a seat where it is, or let the balancer have it again. A pin also takes
 * the seat's queued move away. A move that is already running is not stopped;
 * `moveRunning` says so.
 * @param {string} groupId
 * @param {number} projectId
 * @param {{pinned: boolean, untilReset?: boolean}} body - With `untilReset` the pin ends when the seat's quota window starts again.
 * @param {string} actor
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function setPin(groupId, projectId, body, actor, deps) {
  const d = _deps(deps);
  if (!store.projectGroups.get(groupId)) return { ok: false, code: 'FLEET_NOT_FOUND' };
  const { pinned, untilReset = false, ...rest } = _object(body);
  if (typeof pinned !== 'boolean' || typeof untilReset !== 'boolean' || (untilReset && !pinned) || Object.keys(rest).length > 0) {
    return { ok: false, code: 'INVALID_REQUEST', errors: ['send { pinned: true }, { pinned: true, untilReset: true } or { pinned: false }'] };
  }
  const seatId = String(projectId);
  const find = () => _seats(groupId).find((s) => s.seatId === seatId);
  const before = find();
  if (!before) return { ok: false, code: 'SEAT_NOT_FOUND' };

  let pinUntilReset = null;
  if (untilReset) {
    const target = balancer.resolveSeatPolicy(_loadPolicy(groupId).policy, seatId).primary || before.current;
    if (target) {
      let read = await _headroom(d);
      pinUntilReset = _nextReset(read.records, target, read.nowMs);
      if (!pinUntilReset && await _refreshReadings([target.engine], d)) {
        read = await _headroom(d);
        pinUntilReset = _nextReset(read.records, target, read.nowMs);
      }
    }
    if (!pinUntilReset) {
      return { ok: false, code: 'RESET_UNKNOWN', message: 'it is not known when this seat\'s quota starts again. Nothing was changed; pin it without an end instead.' };
    }
  }

  // Everything above may have waited: read again, then change without waiting.
  return _atomic(() => {
    const seat = find();
    if (!seat) return { ok: false, code: 'SEAT_NOT_FOUND' };
    const { policy, revision } = _loadPolicy(groupId);
    const { pinned: _pinned, pinUntilReset: _until, ...layer } = (policy.seats && policy.seats[seatId]) || {};
    if (pinUntilReset) layer.pinUntilReset = pinUntilReset;
    else if (pinned) layer.pinned = true;
    const seats = { ...policy.seats, [seatId]: layer };
    if (Object.keys(layer).length === 0) delete seats[seatId];
    _savePolicy(groupId, { ...policy, seats }, revision + 1, actor, d.now());
    const moveRunning = _inFlight.has(projectId);
    if (pinned && seat.queued && !moveRunning) _cancel(groupId, seat, 'pinned', actor);
    _audit('pin', projectId, { groupId, actor, pinned, pinUntilReset, revision: revision + 1 });
    return { ok: true, seatId, pinned, pinUntilReset, revision: revision + 1, moveRunning };
  });
}

/**
 * Remove timed pins that have done their work: over, and the seat back on its
 * primary or moved by the balancer since. Left in place, one would pull back a
 * seat the operator later moves by hand.
 * @param {string} groupId
 * @param {object} d
 * @returns {void}
 */
function _dropSpentPins(groupId, d) {
  const { policy, revision, updatedBy } = _loadPolicy(groupId);
  const spent = _seats(groupId).filter((seat) => {
    const layer = policy.seats && policy.seats[seat.seatId];
    const endMs = layer && layer.pinUntilReset ? Date.parse(layer.pinUntilReset) : Infinity;
    if (endMs > d.now()) return false;
    const { primary } = balancer.resolveSeatPolicy(policy, seat.seatId);
    return (seat.lastMove && seat.lastMove.atMs >= endMs) || (primary && _runs(seat, primary));
  });
  if (spent.length === 0) return;
  _atomic(() => {
    for (const seat of spent) {
      delete policy.seats[seat.seatId].pinUntilReset;
      if (Object.keys(policy.seats[seat.seatId]).length === 0) delete policy.seats[seat.seatId];
      _audit('pin', seat.project.id, { groupId, actor: SYSTEM_ACTOR, pinned: false, reason: 'its time is over' });
    }
    // The operator's settings did not change, so neither does the revision they hold.
    _savePolicy(groupId, policy, revision, updatedBy, d.now());
  });
}

// ── Carrying out ──

/**
 * Whether a seat runs a target now.
 * @param {object} seat
 * @param {{engine: string, model: string}} target
 * @returns {boolean}
 */
function _runs(seat, target) {
  return Boolean(seat.current) && seat.current.engine === target.engine && (!seat.current.model || seat.current.model === target.model);
}

/**
 * What still has to happen before a seat may move. `lib/model-switch.js` adds
 * its own conditions: the workload receipt, the inbox and the worktree.
 * @param {object} seat
 * @param {object} d
 * @returns {string[]} Empty when there is nothing to wait for.
 */
function _blockers(seat, d) {
  if (_inFlight.has(seat.project.id)) return ['another fleet is moving this seat'];
  const refusal = d.checkControl(seat.project.id);
  if (refusal) return [refusal.message];
  if (store.coordinatorRotations.getOpenForProject(seat.project.id)) return ['a coordinator rotation is running'];
  const activity = d.observer ? d.observer.get(seat.session.id).activity : 'unknown';
  if (activity !== 'at-rest') return [`the seat is not at rest (${activity})`];
  const owed = d.owedReplies(seat.project, seat.session);
  return owed > 0 ? [`${owed} message(s) still need a reply`] : [];
}

/**
 * The launch mode and effort a seat gets on its new engine. A mode is never
 * carried from one engine to another (#3507): the seat gets back the one it had
 * the last time it ran on this engine, or the engine's default. Effort comes
 * from the policy, then from that last time. One the engine does not offer is
 * left out, because the launch would be refused.
 * @param {object} seat
 * @param {{engine: string, model: string, effort?: string}} to
 * @returns {{defaultLaunchMode: string, effort: (string|null), notes: string[]}}
 */
function _launchPrefs(seat, to) {
  const profile = store.engines.get(to.engine);
  const config = _projectConfig(seat.project);
  const known = seat.project.engineId === to.engine ? config : seat.prefs[to.engine] || {};
  const notes = [];
  let defaultLaunchMode = known.defaultLaunchMode || 'default';
  if (defaultLaunchMode !== 'default' && !require('./engines').honorsLaunchMode(profile, defaultLaunchMode)) defaultLaunchMode = 'default';
  if (defaultLaunchMode === 'default' && config.defaultLaunchMode && config.defaultLaunchMode !== 'default') {
    notes.push(`it runs in the default launch mode of ${to.engine}, not in "${config.defaultLaunchMode}"`);
  }
  let effort = to.effort || known.effort || null;
  if (effort) {
    const check = require('./engine-models').checkEffortSelection(profile, to.model, effort);
    if (!check.ok) {
      notes.push(`effort "${effort}" was not applied: ${check.reason}`);
      effort = null;
    }
  }
  return { defaultLaunchMode, effort, notes };
}

/**
 * Record a finished move and tell the coordinator.
 * @param {string} groupId
 * @param {object} seat
 * @param {string[]} notes
 * @param {object} d
 * @returns {Promise<void>}
 */
async function _finish(groupId, seat, notes, d) {
  const { queued } = seat;
  _atomic(() => {
    _saveSeat(groupId, seat, { queued: null, lastMove: { ...queued.lastMove, atMs: d.now() }, prefs: queued.prefs });
    _audit('moved', seat.project.id, { groupId, actor: queued.requestedBy, action: queued.action, from: queued.from, to: queued.to, reason: queued.reason, notes });
  });
  await d.sendNotice(groupId, `[TangleClaw] ${seat.project.name} moved from ${_label(queued.from)} to ${_label(queued.to)} (${queued.reason})${notes.length > 0 ? `; ${notes.join('; ')}` : ''}.`);
}

/**
 * Record a failed move, start the seat again if the switch left it without a
 * session, and tell the coordinator.
 * @param {string} groupId
 * @param {object} seat
 * @param {{code: string, error: string}} failure
 * @param {object} d
 * @returns {Promise<void>}
 */
async function _fail(groupId, seat, failure, d) {
  const { queued, project } = seat;
  const isRunning = () => Boolean(store.sessions.getActive(project.id));
  let after = isRunning() ? 'Its session is still running.' : 'It has no running session.';
  // Here the switch itself ended the session. Any other end was someone else's.
  if (failure.code === 'LAUNCH_FAILED' && !isRunning()) {
    let launchError = null;
    try {
      launchError = (d.launchSeat(project.name) || {}).error || null;
    } catch (err) { // prawduct:allow prawduct/broad-except -- the failed move still has to be recorded and reported
      launchError = err.message;
    }
    after = launchError ? `It has no running session, and starting it again failed: ${launchError}` : 'It was started again on its old engine.';
  }
  const error = { code: failure.code, message: failure.error, after };
  _atomic(() => {
    _saveSeat(groupId, seat, { queued: { ...queued, state: 'failed', waitingFor: [], error, failedAt: new Date(d.now()).toISOString() } });
    _audit('failed', project.id, { groupId, actor: queued.requestedBy, action: queued.action, from: queued.from, to: queued.to, error });
  });
  log.warn('A rebalance move failed', { groupId, project: project.name, ...error });
  await d.sendNotice(groupId, `[TangleClaw] ${project.name} could not move from ${_label(queued.from)} to ${_label(queued.to)}: ${failure.error} ${after} `
    + 'It is not tried again until the operator applies the rebalance again or changes the policy.');
}

/**
 * Do one queued move, or leave it waiting when the seat turns out not to be at
 * a boundary.
 * @param {string} groupId
 * @param {object} seat
 * @param {object} d
 * @returns {Promise<void>}
 */
async function _carryOut(groupId, seat, d) {
  const { project } = seat;
  const { to, reason } = seat.queued;
  const { defaultLaunchMode, effort, notes } = _launchPrefs(seat, to);
  const config = _projectConfig(project);
  const prefs = { ...seat.prefs, [project.engineId]: { defaultLaunchMode: config.defaultLaunchMode || 'default', effort: config.effort || null } };
  // Written first: if the server stops during the switch, the next pass can tell what became of it.
  _saveSeat(groupId, seat, { queued: { ...seat.queued, state: 'moving', waitingFor: [], prefs, notes } });
  _inFlight.add(project.id);
  let result;
  try {
    result = await d.switchSeat(project.name, {
      engine: to.engine, model: to.model, mode: 'boundary', forceRelaunch: true, reason: `quota rebalance: ${reason}`
    }, {
      observer: d.observer,
      // Part of the switch's own write, so its own rollback undoes it too.
      saveProjectConfig: (projectPath, next) => store.projectConfig.save(projectPath,
        next.engine === to.engine && next.model === to.model ? { ...next, defaultLaunchMode, effort } : next)
    });
  } catch (err) { // prawduct:allow prawduct/broad-except -- a switch that throws is a failed move: recorded, reported and not repeated
    result = { ok: false, code: 'SWITCH_THREW', error: err.message };
  } finally {
    _inFlight.delete(project.id);
  }
  if (result.ok) return _finish(groupId, seat, notes, d);
  if (result.code === 'SESSION_NOT_AT_BOUNDARY') return _keepWaiting(groupId, seat, result.blockers);
  if (result.code === 'NO_ACTIVE_SESSION') return _cancel(groupId, seat, 'the session has ended', SYSTEM_ACTOR);
  return _fail(groupId, seat, result, d);
}

/**
 * Settle moves a stopped server left half done: finished if the seat runs its
 * target, otherwise waiting again.
 * @param {string} groupId
 * @param {object} d
 * @returns {Promise<void>}
 */
async function _settleInterrupted(groupId, d) {
  for (const seat of _seats(groupId)) {
    if (!seat.queued || seat.queued.state !== 'moving') continue;
    // eslint-disable-next-line no-await-in-loop
    if (_runs(seat, seat.queued.to)) await _finish(groupId, seat, seat.queued.notes, d);
    else _keepWaiting(groupId, seat, []);
  }
}

/**
 * Bring the queue in line with what the evaluator says now: drop moves that are
 * no longer wanted and, in automatic mode, add new ones.
 * @param {string} groupId
 * @param {object} a - From {@link _assess}.
 * @param {object} d
 * @returns {Array<{seat: object, move: object}>} The moves that were added.
 */
function _syncQueue(groupId, a, d) {
  const added = [];
  for (const seat of a.seats) {
    const move = a.moves.find((m) => m.seatId === seat.seatId);
    if (seat.queued && seat.queued.state === 'waiting') {
      const hold = a.holds.find((h) => h.seatId === seat.seatId);
      if (hold && TELEMETRY_HOLDS.includes(hold.reason)) _keepWaiting(groupId, seat, ['a current quota reading']);
      else if (!move || !_isSameMove(seat.queued, move)) {
        _cancel(groupId, seat, move ? 'another move is better now' : (hold ? hold.reason : 'the session has ended'), SYSTEM_ACTOR);
      }
    }
    const failedUnderThisPolicy = seat.queued && seat.queued.state === 'failed' && seat.queued.revision === a.revision;
    if (a.autoApply && move && !failedUnderThisPolicy && !(seat.queued && seat.queued.state !== 'failed')) {
      _atomic(() => _enqueue(groupId, seat, move, a.revision, SYSTEM_ACTOR, d));
      added.push({ seat, move });
    }
  }
  return added;
}

/**
 * One pass over a fleet: decide, then move the first seat that is ready, and
 * decide again, until none is.
 * @param {string} groupId
 * @param {object} d
 * @returns {Promise<void>}
 */
async function _pass(groupId, d) {
  await _settleInterrupted(groupId, d);
  _dropSpentPins(groupId, d);
  const tried = new Set();
  for (;;) {
    const { policy } = _loadPolicy(groupId);
    const waiting = _seats(groupId).filter((s) => s.queued && s.queued.state === 'waiting');
    const mode = (policy.fleet && policy.fleet.mode) || 'off';
    if (mode === 'off') {
      for (const seat of waiting) _cancel(groupId, seat, 'quota balancing was turned off', SYSTEM_ACTOR);
      return;
    }
    if (mode !== 'auto-boundary' && waiting.length === 0) return;

    // eslint-disable-next-line no-await-in-loop
    const a = await _assess(groupId, d);
    // Nothing waits between here and the switch, so a pin or a policy change cannot slip in between.
    const added = a.mode === 'off' ? [] : _syncQueue(groupId, a, d);
    const order = a.moves.map((m) => a.seats.find((s) => s.seatId === m.seatId));
    let next = null;
    for (const seat of order) {
      if (!seat.queued || seat.queued.state !== 'waiting' || tried.has(seat.seatId)) continue;
      const blockers = _blockers(seat, d);
      if (blockers.length === 0) {
        next = seat;
        break;
      }
      _keepWaiting(groupId, seat, blockers);
    }
    const announced = added.length > 0 ? _announceQueued(groupId, added, d) : null;
    if (next) {
      tried.add(next.seatId);
      // eslint-disable-next-line no-await-in-loop
      await _carryOut(groupId, next, d);
    }
    // eslint-disable-next-line no-await-in-loop
    await announced;
    if (!next) return;
  }
}

/**
 * Work through one fleet's queue. A second call while a pass is running gets
 * that same pass.
 * @param {string} groupId
 * @param {object} [deps]
 * @returns {Promise<void>}
 */
function runFleet(groupId, deps) {
  if (!_passes.has(groupId)) _passes.set(groupId, _pass(groupId, _deps(deps)).finally(() => _passes.delete(groupId)));
  return _passes.get(groupId);
}

/**
 * Work through every fleet that has a policy. One fleet's failure does not stop
 * the others.
 * @param {object} [deps]
 * @returns {Promise<void>}
 */
async function runAllFleets(deps) {
  const ids = _db().prepare('SELECT group_id FROM fleet_rebalance_policies ORDER BY group_id').all().map((r) => r.group_id);
  const outcomes = await Promise.allSettled(ids.map((id) => runFleet(id, deps)));
  outcomes.forEach((o, i) => {
    if (o.status === 'rejected') log.error('A rebalance pass failed', { groupId: ids[i], error: o.reason.message });
  });
}

/**
 * Start looking at queued moves and automatic fleets from time to time. A
 * second call does nothing. Without any policy each look is one query.
 * @param {object} opts
 * @param {{get: Function}} opts.observer - The activity observer that watches the live panes.
 * @param {number} [opts.intervalMs]
 * @returns {void}
 */
function startFleetRebalanceMonitor({ intervalMs = DEFAULT_INTERVAL_MS, ...deps }) {
  if (_timer) return;
  _timer = setInterval(() => {
    runAllFleets(deps).catch((err) => log.error('The rebalance monitor failed', { error: err.message }));
  }, intervalMs);
  _timer.unref();
}

/**
 * Stop looking. Safe when it is not running.
 * @returns {void}
 */
function stopFleetRebalanceMonitor() {
  clearInterval(_timer);
  _timer = null;
}

/**
 * Forget when each engine was last refreshed, so that one test does not decide
 * for the next.
 * @returns {void}
 */
function _resetForTests() {
  _probedAt.clear();
}

module.exports = {
  readPolicy,
  writePolicy,
  preview,
  applyPlan,
  setPin,
  runFleet,
  runAllFleets,
  startFleetRebalanceMonitor,
  stopFleetRebalanceMonitor,
  _resetForTests
};
