'use strict';

/**
 * Durable HOLD/STOP control state (#1861): the rules.
 *
 * A HOLD or STOP is only useful if it is true before anyone reads about it.
 * Every command here commits to SQLite first, inside one `BEGIN IMMEDIATE`
 * transaction, and a `notify_pending` receipt is written in that same
 * transaction, so "accepted" always means "stored". Notification is attempted
 * afterwards by the caller and recorded as another receipt; a failed delivery
 * never rolls control back.
 *
 * Model:
 * - One open assignment per project. A stopped assignment stays open: it keeps
 *   governing the project until an operator creates a successor, which
 *   supersedes it in the same transaction. Nothing turns a STOP into an
 *   ungoverned project.
 * - `state_generation` is server-assigned and moves only on create, hold,
 *   release and stop. Close, rebind and every receipt leave it alone, so
 *   delivery facts can never make a state look newer than it is.
 * - HOLDs are cumulative. Each accepted HOLD is its own named hold. A RELEASE
 *   names the holds it clears and the generation it saw; it cannot clear a
 *   hold it did not name, and a RELEASE built on an older generation is
 *   refused, so a delayed go-ahead cannot undo a newer HOLD.
 * - Authority comes from the assignment's matrix and a verified principal,
 *   never from a role name, a workspace prefix or a Medusa sender.
 *
 * Principals are `'operator'` or `'project:<id>'`. `'system'` issues rebinds
 * only. Resolving a request to a principal is the HTTP layer's job
 * (`lib/control-auth.js`); this module trusts the actor it is given.
 *
 * @module lib/control-state
 */

const crypto = require('node:crypto');
const store = require('./store');

const OPERATOR = 'operator';
const SYSTEM = 'system';

/** @type {Readonly<{ACTIVE: string, HELD: string, STOPPED: string, CLOSED: string}>} */
const STATES = Object.freeze({ ACTIVE: 'active', HELD: 'held', STOPPED: 'stopped', CLOSED: 'closed' });

/**
 * The bounded reason codes each command accepts. Free prose never reaches the
 * store: a reason is a code a reader can act on, not a message.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
const REASON_CODES = Object.freeze({
  create: Object.freeze(['assigned']),
  hold: Object.freeze([
    'boundary', 'awaiting-ruling', 'review-pending', 'incident', 'scope-question', 'operator-directive', 'self-hold',
    // A peer coordinator's safe-boundary pause (#2109, Architect Ruling A26/
    // A2109) — distinct from 'operator-directive' and 'incident' so a reader
    // of control_events can tell "the operator said stop" from "another
    // lane asked this one to pause," and so `authority.hold` (not the
    // operator-only paths) is what a peer's pause checks against.
    'peer-pause-request'
  ]),
  release: Object.freeze(['ruling-issued', 'resolved', 'operator-directive']),
  stop: Object.freeze(['boundary-crossed', 'scope-cancelled', 'incident', 'operator-directive']),
  close: Object.freeze(['completed', 'operator-directive'])
});

/** Outcome codes a notify attempt may record; they mirror the wake ledger's vocabulary. */
const NOTIFY_OUTCOMES = Object.freeze(['sent', 'no-recipient', 'failed', 'skipped']);

/** How an assignment's target was observed to have seen its state: a gate
 * refused it, it read its own status, or it marked the control notice handled. */
const OBSERVE_HOW = Object.freeze(['gate-refusal', 'status-read', 'notice-handled']);

/** Default threshold for {@link pauseAcknowledgementStatus} (#2109 PRR-B Round 2): how
 * long a peer safe-boundary pause's HOLD may stand unacknowledged before it reads as
 * timed out. Chosen to be well past a session's own busy-pane retry window
 * (`lib/launch-pane-writer.js`'s idle check is seconds, not minutes) without flagging
 * a target that is simply mid-turn on something that takes a few minutes. */
const DEFAULT_PAUSE_TIMEOUT_MS = 15 * 60 * 1000;

/** A bare SQLite `datetime('now')` value ('2026-11-03 09:00:00') carries no zone —
 * `Date.parse` on that exact shape reads it as LOCAL time, not UTC, an N-hour shift
 * depending on the host's timezone. Same bug class as #2829's PRR-A finding
 * (`lib/transcript.js`'s `_parseStoreTimestamp`); duplicated here rather than shared
 * since neither module exports the other a public timestamp-parsing utility yet. */
const SQLITE_BARE_UTC = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * Parse a store `created_at`/`*_at` column as UTC milliseconds since epoch.
 * @param {*} value - A store timestamp column, or anything else
 * @returns {number} Milliseconds since epoch, or `NaN`
 */
function _parseStoreTimestamp(value) {
  if (typeof value !== 'string' || !value) return NaN;
  return Date.parse(SQLITE_BARE_UTC.test(value) ? `${value.replace(' ', 'T')}Z` : value);
}

const MAX_HOLD_IDS = 32;
const MAX_AUTHORITY_ENTRIES = 16;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const PRINCIPAL_RE = /^(operator|project:[1-9]\d{0,9})$/;
const ISSUE_REF_RE = /^[A-Za-z0-9#._/-]{1,64}$/;

/**
 * A refusal with the HTTP status and stable code the API returns. `details`
 * carries only bounded facts: ids, generations and codes.
 */
class ControlError extends Error {
  /**
   * @param {number} status - HTTP status
   * @param {string} code - Stable code
   * @param {string} message - Human-readable reason (no paths, commands or secrets)
   * @param {object} [details] - Bounded facts
   */
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'ControlError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Throw a 400 for malformed input.
 * @param {string} message - What was wrong
 * @returns {never}
 */
function _malformed(message) {
  throw new ControlError(400, 'CONTROL_MALFORMED', message);
}

/**
 * Throw a 403 for a principal that may not do this.
 * @param {string} message - Why
 * @returns {never}
 */
function _unauthorized(message) {
  throw new ControlError(403, 'CONTROL_UNAUTHORIZED', message);
}

/**
 * Whether an assignment row blocks governed work, and with which code. The one
 * definition the mutation gate, the hook check endpoint and the launch path
 * share, so they can never disagree about whether work may proceed. A stopped
 * assignment that an operator successor has since superseded reads `closed`,
 * and work admitted under it stays blocked.
 * @param {object|null} row - Assignment row
 * @returns {{blocked: boolean, code: (string|null), stopped: boolean}}
 */
function blockingOf(row) {
  if (!row) return { blocked: false, code: null, stopped: false };
  if (row.state === STATES.HELD) return { blocked: true, code: 'CONTROL_HELD', stopped: false };
  if (row.state === STATES.STOPPED || (row.state === STATES.CLOSED && row.stopped_at)) {
    return { blocked: true, code: 'CONTROL_STOPPED', stopped: true };
  }
  return { blocked: false, code: null, stopped: false };
}

/**
 * A new opaque id.
 * @param {string} prefix - `asg` or `evt`
 * @returns {string}
 */
function _newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;
}

/**
 * The principal naming a project.
 * @param {number} projectId - Project id
 * @returns {string}
 */
function projectPrincipal(projectId) {
  return `project:${projectId}`;
}

/**
 * Validate a request id.
 * @param {*} requestId - Candidate
 * @returns {string}
 */
function _requestId(requestId) {
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    _malformed('requestId must be 1-128 characters of [A-Za-z0-9._:-]');
  }
  return requestId;
}

/**
 * Validate a generation.
 * @param {*} value - Candidate
 * @param {string} name - Field name, for the message
 * @returns {number}
 */
function _generation(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) _malformed(`${name} must be a positive integer`);
  return value;
}

/**
 * Validate a reason code for a command.
 * @param {string} kind - Command
 * @param {*} code - Candidate
 * @returns {string}
 */
function _reason(kind, code) {
  if (typeof code !== 'string' || !REASON_CODES[kind].includes(code)) {
    _malformed(`reasonCode for ${kind} must be one of: ${REASON_CODES[kind].join(', ')}`);
  }
  return code;
}

/**
 * Validate a principal list.
 * @param {*} list - Candidate
 * @param {string} name - Field name
 * @returns {string[]}
 */
function _principalList(list, name) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_AUTHORITY_ENTRIES) {
    _malformed(`authority.${name} must be an array of at most ${MAX_AUTHORITY_ENTRIES} principals`);
  }
  for (const p of list) {
    if (typeof p !== 'string' || !PRINCIPAL_RE.test(p)) _malformed(`authority.${name} holds an invalid principal`);
  }
  return [...new Set(list)];
}

/**
 * Validate and normalize an authority matrix. The target never holds stop,
 * lifecycle or release authority over its own assignment; it may always
 * self-hold, so listing it under `hold` is redundant but harmless.
 * @param {*} raw - Candidate matrix
 * @param {number} projectId - The assignment's target project
 * @returns {{hold: string[], stop: string[], lifecycle: string[], releaseDelegations: Record<string, string[]>}}
 */
function normalizeAuthority(raw, projectId) {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) _malformed('authority must be an object');
  const allowed = new Set(['hold', 'stop', 'lifecycle', 'releaseDelegations', 'escalation']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) _malformed(`authority has an unknown key: ${key}`);
  }
  const target = projectPrincipal(projectId);
  const out = {
    hold: _principalList(raw.hold, 'hold'),
    stop: _principalList(raw.stop, 'stop'),
    lifecycle: _principalList(raw.lifecycle, 'lifecycle'),
    releaseDelegations: {}
  };
  if (out.stop.includes(target) || out.lifecycle.includes(target)) {
    _malformed('the target project cannot hold stop or lifecycle authority over its own assignment');
  }
  const delegations = raw.releaseDelegations === undefined ? {} : raw.releaseDelegations;
  if (typeof delegations !== 'object' || delegations === null || Array.isArray(delegations)) {
    _malformed('authority.releaseDelegations must be an object');
  }
  const keys = Object.keys(delegations);
  if (keys.length > MAX_AUTHORITY_ENTRIES) _malformed('authority.releaseDelegations has too many entries');
  for (const releaser of keys) {
    if (!PRINCIPAL_RE.test(releaser)) _malformed('authority.releaseDelegations has an invalid releaser');
    if (releaser === target) _malformed('the target project cannot release holds on its own assignment');
    out.releaseDelegations[releaser] = _principalList(delegations[releaser], `releaseDelegations.${releaser}`);
  }
  // #3461: a principal already trusted with `lifecycle` authority over this
  // assignment -- the shape every Fleet-Coordinator-provisioned sibling's
  // binding grants its coordinator (`createForSelfProvisionedSibling` below,
  // and `lib/fleet-provisioner.js#_bindGroupAndControl` which calls it)
  // -- can also release the target's own self-hold without a separate
  // Operator grant step: releasing a self-hold is strictly narrower than the
  // lifecycle control that principal already holds. This only ever ADDS
  // `target` to whatever the caller explicitly supplied for that principal;
  // it never removes or overrides an explicit releaseDelegations entry, and
  // it never touches the target's OWN unconditional block on releasing
  // anything on its own assignment (`release()`'s own check, unrelated to
  // this table).
  for (const principal of out.lifecycle) {
    const existing = out.releaseDelegations[principal] || [];
    if (!existing.includes(target)) out.releaseDelegations[principal] = [...existing, target];
  }
  // #1839: who hears when a blocking or critical message to this assignment's
  // project goes unanswered. A visibility route, never authority: nothing
  // checks it before a mutation. Kept only when given, so an assignment made
  // without it reads exactly as before.
  if (raw.escalation !== undefined) {
    const esc = raw.escalation;
    if (typeof esc !== 'object' || esc === null || Array.isArray(esc)) _malformed('authority.escalation must be an object');
    for (const key of Object.keys(esc)) {
      if (key !== 'blocking' && key !== 'critical') _malformed(`authority.escalation has an unknown key: ${key}`);
    }
    out.escalation = {
      blocking: _principalList(esc.blocking, 'escalation.blocking'),
      critical: _principalList(esc.critical, 'escalation.critical')
    };
    if (out.escalation.blocking.includes(target) || out.escalation.critical.includes(target)) {
      _malformed('the target project cannot be its own escalation route');
    }
  }
  return out;
}

/**
 * Where an unanswered message to a project escalates, from the project's
 * open assignment (#1839). The escalation route is set by the operator when
 * the assignment is created, never inferred from a role name or workspace.
 * An ungoverned project, or an assignment with no route for this priority,
 * escalates to the operator only.
 * @param {number} projectId - Recipient project id
 * @param {'blocking'|'critical'} priority - Message priority
 * @returns {{controlState: string, stateGeneration: (number|null), principals: string[]}} `controlState`
 *   is the assignment's state, or `ungoverned`; `principals` excludes the
 *   operator, who always sees escalations on the dashboard
 */
function escalationRouteFor(projectId, priority) {
  const row = Number.isInteger(projectId) ? store.control.getOpenForProject(projectId) : null;
  if (!row) return { controlState: 'ungoverned', stateGeneration: null, principals: [] };
  const route = (_authorityOf(row).escalation || {})[priority] || [];
  return { controlState: row.state, stateGeneration: row.state_generation, principals: route.filter((p) => p !== OPERATOR) };
}

/**
 * Parse a row's authority matrix. A row the store accepted was validated on
 * the way in, so a parse failure means the store is not what we wrote.
 * @param {object} row - Assignment row
 * @returns {ReturnType<typeof normalizeAuthority>}
 */
function _authorityOf(row) {
  try {
    return JSON.parse(row.authority_json);
  } catch (err) {
    throw new ControlError(503, 'CONTROL_STATE_UNAVAILABLE', 'assignment authority is unreadable', { assignmentId: row.assignment_id });
  }
}

/**
 * Whether a principal is named in an assignment's lifecycle authority: the
 * principals who may end the governed lane, by closing the assignment or by
 * finalizing its bound session (#2027). The operator is not implied; callers
 * that admit the operator say so themselves.
 * @param {object} row - Assignment row
 * @param {string} principal - `project:<id>`
 * @returns {boolean}
 * @throws {ControlError} 503 `CONTROL_STATE_UNAVAILABLE` when the stored matrix is unreadable
 */
function hasLifecycleAuthority(row, principal) {
  return _authorityOf(row).lifecycle.includes(principal);
}

/**
 * Not-applicable result for {@link _pauseAcknowledgementStatus} — every field
 * reads as the not-timed-out default rather than throwing, since most
 * assignments simply aren't a peer safe-boundary pause.
 * @type {{applicable: boolean, acked: boolean, ageMs: null, timedOut: boolean}}
 */
const _PAUSE_STATUS_NOT_APPLICABLE = Object.freeze({ applicable: false, acked: false, ageMs: null, timedOut: false });

/**
 * Every ACTIVE hold on an assignment that is a peer safe-boundary pause
 * (#2109), each evaluated against its OWN originating event — never just
 * the assignment's latest state event.
 *
 * #2109 PRR-B Round 3: HOLDs are cumulative (this module's own header
 * comment — "Each accepted HOLD is its own named hold"), so an ordinary
 * HOLD placed on top of an already-active, unacknowledged pause moves
 * `latestStateEvent` to the NEWER hold without releasing the older one.
 * `ack()` itself only ever writes against the current latest event, so once
 * a newer hold stacks on top, the pause's own event can never receive a
 * fresh `acknowledged` receipt through the ordinary flow — it stays exactly
 * as acknowledged (or not) as it was the moment the newer hold landed. A
 * reader keyed on "the latest event" alone would silently stop seeing an
 * active pause the instant anything else holds the same assignment; this
 * walks every still-open hold instead, via `opened_generation` ↔ the hold
 * event's `state_generation` (there is no direct FK — holds and the event
 * that opened them share only the generation number, since every `hold()`
 * call appends both inside the same transaction with the same freshly
 * bumped generation).
 * @param {object} row - Assignment row
 * @param {{thresholdMs?: number, now?: number}} [opts]
 * @returns {Array<{holdId: string, eventId: string, acked: boolean, ageMs: (number|null), timedOut: boolean}>}
 */
function _activePauseHolds(row, opts = {}) {
  if (!row) return [];
  const active = store.control.listHolds(row.assignment_id, { activeOnly: true });
  if (active.length === 0) return [];
  const thresholdMs = Number.isFinite(opts.thresholdMs) && opts.thresholdMs >= 0 ? opts.thresholdMs : DEFAULT_PAUSE_TIMEOUT_MS;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const holdEvents = new Map(
    store.control.listEvents(row.assignment_id)
      .filter((e) => e.kind === 'hold')
      .map((e) => [e.state_generation, e])
  );
  const out = [];
  for (const h of active) {
    const event = holdEvents.get(h.opened_generation);
    if (!event || event.reason_code !== 'peer-pause-request') continue;
    const acked = store.control.hasReceipt(event.event_id, 'acknowledged');
    const createdMs = _parseStoreTimestamp(event.created_at);
    const ageMs = Number.isFinite(createdMs) ? Math.max(0, now - createdMs) : null;
    out.push({ holdId: h.hold_id, eventId: event.event_id, acked, ageMs, timedOut: !acked && ageMs !== null && ageMs > thresholdMs });
  }
  return out;
}

/**
 * The single most urgent peer-pause status on an assignment, for a reader
 * that wants one answer rather than a list (`_summary`'s `pauseTimeout`
 * field). Priority: a timed-out hold first (there is something to act on),
 * else a fresh unacked one, else an acked one — so a reader checking just
 * `timedOut` never misses a real timeout because a quieter pause happened
 * to be newer or older in the list.
 * @param {object} row - Assignment row
 * @param {{thresholdMs?: number, now?: number}} [opts]
 * @returns {{applicable: boolean, acked: boolean, ageMs: (number|null), timedOut: boolean}}
 */
function _pauseAcknowledgementStatus(row, opts = {}) {
  const holds = _activePauseHolds(row, opts);
  if (holds.length === 0) return _PAUSE_STATUS_NOT_APPLICABLE;
  const pick = holds.find((h) => h.timedOut) || holds.find((h) => !h.acked) || holds[0];
  return { applicable: true, acked: pick.acked, ageMs: pick.ageMs, timedOut: pick.timedOut };
}

/**
 * Public wrapper of {@link _pauseAcknowledgementStatus} for a caller that
 * only has the assignment id (a test, a future sweep, a CLI probe).
 * @param {string} assignmentId - Assignment id
 * @param {{thresholdMs?: number, now?: number}} [opts]
 * @returns {{applicable: boolean, acked: boolean, ageMs: (number|null), timedOut: boolean}}
 */
function pauseAcknowledgementStatus(assignmentId, opts = {}) {
  return _pauseAcknowledgementStatus(store.control.getAssignment(assignmentId), opts);
}

/** The {@link OBSERVE_HOW}-style outcome code a pause-timeout observation records (#2109 PRR-B
 * Round 3). Not added to `OBSERVE_HOW` itself: that list is specifically "how the TARGET was
 * observed to have seen its state," and this is the system noticing the opposite — that it
 * hasn't — so sharing the list would blur two different facts under one vocabulary. */
const PAUSE_TIMEOUT_OBSERVED = 'pause-timeout';

/**
 * Whether an event already carries a durable pause-timeout observation,
 * specifically — not just any `observed` receipt. `hasReceipt(eventId,
 * 'observed')` is the wrong check here: a bound target's own status read
 * already writes an UNRELATED `observed` receipt (outcome_code
 * `'status-read'`) against this same event — exactly the read a pause nudge
 * tells its target to make — which would read as "already observed" and
 * silently swallow the real timeout observation {@link observePauseTimeouts}
 * exists to make. Fact alone is not enough; the specific outcome it owns is.
 * @param {string} eventId - The HOLD event to check
 * @returns {boolean}
 */
function _alreadyObservedTimeout(eventId) {
  return store.control.listReceipts([eventId]).some((r) => r.fact === 'observed' && r.outcome_code === PAUSE_TIMEOUT_OBSERVED);
}

/**
 * Durably record, at most once per HOLD, that an active peer-pause has gone
 * unacknowledged past its threshold — and return exactly the holds newly
 * observed this call, for the caller (`lib/control-api.js`) to escalate.
 *
 * #2109 PRR-B Round 3: "no durable timeout event... for an unacknowledged
 * pause." The observation and the escalation are split on purpose, the same
 * way `_appendEvent` (commit) and `notify` (best-effort send) are: a
 * SYSTEM-authored `observed` receipt is itself durable and free of any
 * network call, while the Medusa send that follows it is not — recording
 * the fact first means a failed send never looks like a timeout nobody
 * noticed, and the idempotency this function provides is what "once per
 * generation" rests on, not anything in the sender.
 *
 * Check-then-insert races under concurrent callers (two overlapping status
 * reads) the same way the core CAS lesson warns about, so the check and the
 * write run inside one `BEGIN IMMEDIATE` transaction — but only once a
 * cheap, lock-free read-only pass has already found a real candidate, so an
 * ordinary status read that finds nothing new to observe (the overwhelming
 * majority) never pays for a transaction at all.
 * @param {string} assignmentId - Assignment id
 * @param {{thresholdMs?: number, now?: number}} [opts]
 * @returns {Array<{holdId: string, eventId: string, ageMs: (number|null)}>} Holds newly observed
 *   as timed out by THIS call — already durably recorded by the time this returns.
 */
function observePauseTimeouts(assignmentId, opts = {}) {
  const candidates = _activePauseHolds(store.control.getAssignment(assignmentId), opts)
    .filter((h) => h.timedOut && !_alreadyObservedTimeout(h.eventId));
  if (candidates.length === 0) return [];
  return store.control.transaction(() => {
    const newly = [];
    for (const h of candidates) {
      // Re-checked inside the lock: another caller racing this one may have
      // already recorded it between the lock-free pass above and this line.
      if (_alreadyObservedTimeout(h.eventId)) continue;
      store.control.insertReceipt({ event_id: h.eventId, fact: 'observed', outcome_code: PAUSE_TIMEOUT_OBSERVED, actor_principal: SYSTEM });
      newly.push({ holdId: h.holdId, eventId: h.eventId, ageMs: h.ageMs });
    }
    return newly;
  });
}

/**
 * The public view of an assignment row. Never carries the bound launch id:
 * a launch id is a bearer credential.
 * @param {object} row - Assignment row
 * @returns {object}
 */
function _summary(row) {
  const active = store.control.listHolds(row.assignment_id, { activeOnly: true });
  const pause = _pauseAcknowledgementStatus(row);
  return {
    assignmentId: row.assignment_id,
    projectId: row.project_id,
    issueRef: row.issue_ref,
    state: row.state,
    stateGeneration: row.state_generation,
    activeHoldIds: active.map((h) => h.hold_id),
    boundSessionId: row.bound_session_id,
    createdAt: row.created_at,
    stoppedAt: row.stopped_at,
    closedAt: row.closed_at,
    supersededBy: row.superseded_by,
    // #2109 PRR-B Round 2: null unless the current HOLD is a peer pause —
    // every other assignment reads exactly as before this field existed.
    pauseTimeout: pause.applicable ? { acked: pause.acked, ageMs: pause.ageMs, timedOut: pause.timedOut } : null
  };
}

/**
 * The public view of an event row.
 * @param {object} row - Event row
 * @returns {object}
 */
function _eventView(row) {
  return {
    eventId: row.event_id,
    seq: row.seq,
    kind: row.kind,
    stateGeneration: row.state_generation,
    issuer: row.issuer_principal,
    operatorAuthority: row.operator_proof,
    reasonCode: row.reason_code,
    expectedGeneration: row.expected_generation,
    targetHoldIds: row.target_hold_ids_json ? JSON.parse(row.target_hold_ids_json) : null,
    createdAt: row.created_at
  };
}

/**
 * Load an assignment or throw 404.
 * @param {string} assignmentId - Assignment id
 * @returns {object} Row
 */
function _load(assignmentId) {
  if (typeof assignmentId !== 'string' || assignmentId.length > 64) _malformed('assignmentId is invalid');
  const row = store.control.getAssignment(assignmentId);
  if (!row) throw new ControlError(404, 'ASSIGNMENT_NOT_FOUND', 'no such assignment');
  return row;
}

/**
 * Refuse commands on a closed or (unless allowed) stopped assignment.
 * @param {object} row - Assignment row
 * @returns {void}
 */
function _assertOpenAndNotStopped(row) {
  if (row.state === STATES.CLOSED) {
    throw new ControlError(409, 'ASSIGNMENT_CLOSED', 'the assignment is closed', { assignmentId: row.assignment_id });
  }
  if (row.state === STATES.STOPPED) {
    throw new ControlError(409, 'ASSIGNMENT_STOPPED', 'the assignment is stopped; only a new operator assignment continues the work', {
      assignmentId: row.assignment_id, stateGeneration: row.state_generation
    });
  }
}

/**
 * The result of a request id already used on this assignment: the original
 * outcome for the same command, or a refusal for a different one.
 * @param {object|null} prior - Earlier event with this request id
 * @param {string} kind - The command now asked for
 * @returns {object|null} A replay result, or null when the id is fresh
 */
function _replay(prior, kind) {
  if (!prior) return null;
  if (prior.kind !== kind) _malformed(`requestId was already used for a ${prior.kind}`);
  const row = store.control.getAssignment(prior.assignment_id);
  return { replayed: true, assignment: _summary(row), event: _eventView(prior), holdId: kind === 'hold' ? prior.event_id : undefined };
}

/**
 * Append a state event plus its `notify_pending` receipt.
 * @param {object} fields - Event row values
 * @returns {object} The stored event row
 */
function _appendEvent(fields) {
  const eventId = _newId('evt');
  store.control.insertEvent({ ...fields, event_id: eventId });
  store.control.insertReceipt({ event_id: eventId, fact: 'notify_pending', actor_principal: SYSTEM });
  return store.control.getEvent(eventId);
}

/**
 * Validate an actor object.
 * @param {*} actor - `{principal, operatorProof?, launchId?}`
 * @returns {{principal: string, operatorProof: (string|null), launchId: (string|null)}}
 */
function _actor(actor) {
  if (!actor || typeof actor.principal !== 'string' || !PRINCIPAL_RE.test(actor.principal)) {
    _unauthorized('the caller is not a control principal');
  }
  const proof = actor.principal === OPERATOR ? actor.operatorProof : null;
  if (actor.principal === OPERATOR && proof !== 'verified-session' && proof !== 'ambient-open') {
    throw new ControlError(503, 'CONTROL_OPERATOR_UNVERIFIABLE', 'operator identity could not be verified');
  }
  return { principal: actor.principal, operatorProof: proof || null, launchId: actor.launchId || null };
}

/**
 * Create an assignment. Operator only. When the project's open assignment is
 * stopped, the new one supersedes it in the same transaction, which is the
 * only way work resumes after a STOP.
 * @param {object} input
 * @param {number} input.projectId - Target project
 * @param {string} input.requestId - Idempotency key
 * @param {string} [input.issueRef] - Bounded issue reference, e.g. `#1861`
 * @param {object} [input.authority] - Authority matrix
 * @param {{sessionId: number, launchId: string}|null} [input.binding] - The target's current launch, if one is live
 * @param {object} actor - The resolved caller
 * @returns {{replayed: boolean, assignment: object, event: object, supersededAssignmentId: (string|null)}}
 */
function create(input, actor) {
  const who = _actor(actor);
  if (who.principal !== OPERATOR) _unauthorized('only the operator creates assignments');
  const projectId = input.projectId;
  if (!Number.isSafeInteger(projectId) || projectId < 1) _malformed('projectId must be a positive integer');
  const requestId = _requestId(input.requestId);
  const issueRef = input.issueRef === undefined || input.issueRef === null ? null : input.issueRef;
  if (issueRef !== null && (typeof issueRef !== 'string' || !ISSUE_REF_RE.test(issueRef))) _malformed('issueRef is invalid');
  const authority = normalizeAuthority(input.authority, projectId);
  const binding = input.binding || null;

  return store.control.transaction(() => {
    const prior = store.control.getCreateByRequest(requestId);
    if (prior) {
      return { ...(_replay(prior, 'create')), supersededAssignmentId: null };
    }
    const open = store.control.getOpenForProject(projectId);
    if (open && open.state !== STATES.STOPPED) {
      throw new ControlError(409, 'ASSIGNMENT_OPEN', 'the project already has an open assignment', {
        assignmentId: open.assignment_id, stateGeneration: open.state_generation
      });
    }
    const assignmentId = _newId('asg');
    let supersededAssignmentId = null;
    if (open) {
      supersededAssignmentId = open.assignment_id;
      const closeEvent = _appendEvent({
        assignment_id: open.assignment_id, kind: 'close', state_generation: open.state_generation,
        issuer_principal: OPERATOR, operator_proof: who.operatorProof, reason_code: 'superseded',
        request_id: `supersede:${assignmentId}`
      });
      // No separate notice goes out for the superseded assignment: the
      // successor's create notice is the one the target receives. Said here,
      // so the old assignment's status never shows a notice forever pending.
      store.control.insertReceipt({ event_id: closeEvent.event_id, fact: 'notify_attempted', outcome_code: 'skipped', actor_principal: SYSTEM });
      store.control.setAssignmentState(open.assignment_id, {
        state: STATES.CLOSED, state_generation: open.state_generation, superseded_by: assignmentId
      });
    }
    store.control.insertAssignment({
      assignment_id: assignmentId, project_id: projectId, issue_ref: issueRef,
      authority_json: JSON.stringify(authority),
      bound_session_id: binding ? binding.sessionId : null, bound_launch_id: binding ? binding.launchId : null,
      state: STATES.ACTIVE, state_generation: 1, created_by_kind: OPERATOR
    });
    const event = _appendEvent({
      assignment_id: assignmentId, kind: 'create', state_generation: 1, issuer_principal: OPERATOR,
      operator_proof: who.operatorProof, reason_code: _reason('create', input.reasonCode || 'assigned'), request_id: requestId
    });
    return {
      replayed: false,
      assignment: _summary(store.control.getAssignment(assignmentId)),
      event: _eventView(event),
      supersededAssignmentId
    };
  });
}

/**
 * The authority a fleet's new seat starts under: its coordinator may hold,
 * stop and release it, and nobody else is named.
 * @param {number} coordinatorProjectId
 * @param {number} targetProjectId - The seat.
 * @returns {ReturnType<typeof normalizeAuthority>}
 */
function seatAuthority(coordinatorProjectId, targetProjectId) {
  const principal = projectPrincipal(coordinatorProjectId);
  return normalizeAuthority({ hold: [principal], stop: [principal], lifecycle: [principal] }, targetProjectId);
}

/**
 * Whether an assignment is the first one a seat of this coordinator gets,
 * whichever of the two callers that can make such a seat opened it. One of
 * them can so finish a seat the other was interrupted at (#4364).
 * @param {object|null} row - A `control_assignments` row.
 * @param {number} coordinatorProjectId
 * @returns {boolean}
 */
function isFirstSeatAssignment(row, coordinatorProjectId) {
  return !!row && ['coordinator-self-provisioned', 'master-fleet-provisioned'].includes(row.created_by_kind)
    && row.authority_json === JSON.stringify(seatAuthority(coordinatorProjectId, row.project_id));
}

/**
 * Bind the initial `control_assignments` governance for a sibling a Fleet
 * Coordinator just self-provisioned (#3595) — the ONE narrow case Ruling
 * A506-W2A-ARCH-R1 is superseded for, and ONLY for this case: {@link create}
 * above remains Operator-only and completely unchanged by this function's
 * existence; this is a second, separate primitive, never a relaxation of
 * the first. `lib/fleet-provisioner.js` is the only intended caller, and
 * only once it has independently verified the coordinator's authority, its
 * baton, and the target's exact namespace/provisioning-marker provenance —
 * none of which this function re-derives, because it has no project-row or
 * namespace knowledge of its own. What this function DOES independently
 * enforce, mechanically, every time, because it is the one thing only it
 * can see:
 *
 * - The resolved `actor.principal` really is the coordinator the input
 *   claims to provision for — a caller cannot name one `coordinatorProjectId`
 *   while authenticated as a different principal.
 * - The target has **no `control_assignments` history at all** — open,
 *   held, stopped, closed or superseded — checked directly against the
 *   table, not merely "no currently-open one" the way {@link create}'s own
 *   supersede-a-stopped-assignment path allows. This path binds exactly
 *   once, for a target with zero governance history, and can never
 *   supersede or resume an existing assignment of any kind.
 * - Authority is computed HERE, never accepted from any caller: the
 *   coordinator is given exactly `hold`/`stop`/`lifecycle` over its own new
 *   sibling, nothing wider — `normalizeAuthority`'s own `#3461` rule then
 *   auto-adds the target to that same coordinator's `releaseDelegations`
 *   (releasing a self-hold is strictly narrower than the lifecycle control
 *   it already holds), exactly as it would for any other caller granted
 *   this shape; nothing here asks for or widens that beyond what
 *   `normalizeAuthority` already does uniformly.
 * - The idempotency key is derived from `coordinatorProjectId` +
 *   `targetProjectId` alone, never caller-supplied — an exact replay of the
 *   same pair returns the original outcome; there is no way to ask this
 *   function to create two different assignments for the same pair.
 *
 * `created_by_kind: 'coordinator-self-provisioned'` and
 * `issuer_principal: project:<coordinatorProjectId>` (never `'operator'`)
 * mark every row this function writes, so a reader of `control_assignments`/
 * `control_events` can always tell this path's rows apart from an Operator's
 * ordinary {@link create} at a glance, never by inference.
 * @param {{coordinatorProjectId: number, targetProjectId: number}} input
 * @param {object} actor - The resolved caller, exactly {@link create}'s own
 *   shape (`{principal, operatorProof, launchId}`). `principal` MUST equal
 *   `project:<coordinatorProjectId>`.
 * @returns {{replayed: boolean, assignment: object, event: object}}
 * @throws {ControlError}
 */
function createForSelfProvisionedSibling(input, actor) {
  const who = _actor(actor);
  const coordinatorProjectId = input.coordinatorProjectId;
  if (!Number.isSafeInteger(coordinatorProjectId) || coordinatorProjectId < 1) {
    _malformed('coordinatorProjectId must be a positive integer');
  }
  const coordinatorPrincipal = projectPrincipal(coordinatorProjectId);
  if (who.principal !== coordinatorPrincipal) {
    _unauthorized('the caller is not the coordinator it claims to provision for');
  }
  const targetProjectId = input.targetProjectId;
  if (!Number.isSafeInteger(targetProjectId) || targetProjectId < 1) {
    _malformed('targetProjectId must be a positive integer');
  }
  if (targetProjectId === coordinatorProjectId) {
    _malformed('a project cannot bind its own initial control assignment to itself');
  }
  const requestId = `fleet-provision-bind:${coordinatorProjectId}:${targetProjectId}`;
  const authority = seatAuthority(coordinatorProjectId, targetProjectId);

  return store.control.transaction(() => {
    const prior = store.control.getCreateByRequest(requestId);
    // The request id is derived solely from the coordinator/target pair,
    // never caller-chosen — but `create()`'s own `requestId` is a free,
    // operator-choosable string (`_requestId` only bounds its charset), and
    // `kind = 'create'` request ids are unique GLOBALLY, not scoped to a
    // project. An operator's own (accidental or adversarial) choice of this
    // exact string would otherwise `_replay` into returning THAT assignment
    // as if it were this bind — checked for an unrelated project (wrong
    // `project_id`) below, but a same-TARGET ordinary operator create with
    // this same string is just as real a collision (PRR-A/PRR-B/Arc Round 2
    // M1): it would carry a different authority/provenance than what this
    // call would have created, so every fact this function actually cares
    // about — the target, who issued it, AND the exact authority granted —
    // must match before this is trusted as a genuine replay of ITSELF.
    if (prior) {
      const priorRow = store.control.getAssignment(prior.assignment_id);
      const genuineReplay = priorRow
        && priorRow.project_id === targetProjectId
        && priorRow.created_by_kind === 'coordinator-self-provisioned'
        && prior.issuer_principal === coordinatorPrincipal
        && priorRow.authority_json === JSON.stringify(authority);
      if (!genuineReplay) {
        throw new ControlError(409, 'CONTROL_REQUEST_ID_CONFLICT',
          'this request id was already used for a different assignment (wrong project, issuer, provenance, or authority)');
      }
      return _replay(prior, 'create');
    }
    // #3595 binding invariant 2: ANY history at all refuses, not merely an
    // open one. `getOpenForProject` (what `create()` itself checks) would
    // let this bind land on a target whose prior assignment was closed or
    // superseded — exactly the "resume/supersede governance" this narrow
    // path must never do. A raw read against the table itself is used
    // because no existing store accessor answers "has this project EVER
    // had one" rather than "does it have an open one now".
    const anyHistory = store.getDb().prepare(
      'SELECT 1 FROM control_assignments WHERE project_id = ? LIMIT 1'
    ).get(targetProjectId);
    if (anyHistory) {
      throw new ControlError(409, 'ASSIGNMENT_HISTORY_EXISTS',
        'this project already has control_assignments history; the self-provisioning bind only applies to a project with none',
        { projectId: targetProjectId });
    }
    const assignmentId = _newId('asg');
    store.control.insertAssignment({
      assignment_id: assignmentId, project_id: targetProjectId, issue_ref: null,
      authority_json: JSON.stringify(authority),
      bound_session_id: null, bound_launch_id: null,
      state: STATES.ACTIVE, state_generation: 1, created_by_kind: 'coordinator-self-provisioned'
    });
    const event = _appendEvent({
      assignment_id: assignmentId, kind: 'create', state_generation: 1,
      issuer_principal: who.principal, operator_proof: null,
      reason_code: _reason('create', 'assigned'), request_id: requestId
    });
    return { replayed: false, assignment: _summary(store.control.getAssignment(assignmentId)), event: _eventView(event) };
  });
}

/** The one issuer principal this primitive ever writes — never accepted as an argument. */
const MASTER_ISSUER_PRINCIPAL = 'master';

/**
 * Bind the INITIAL `control_assignments` governance for a subordinate fleet
 * seat Admin-PM just fleet-provisioned (#3738 Part 2) — Architect Ruling
 * `A6818-G0-R9`'s binding design, parallel in rigor to
 * {@link createForSelfProvisionedSibling} and bound by the SAME discipline:
 * {@link create} above remains Operator-only and completely unchanged;
 * `'master'` is never added to `PRINCIPAL_RE` and can never be stored in any
 * authority matrix (`normalizeAuthority` already rejects it, unwidened); and
 * no OTHER control route ever resolves Master as a generic principal.
 *
 * This function takes no `actor` argument at all — unlike every other
 * command in this module, the issuer is the fixed constant
 * {@link MASTER_ISSUER_PRINCIPAL}, never a value a caller supplies or a
 * request body could select. `lib/control-api.js`'s `createAssignment` is
 * the only intended caller, and only once it has independently verified
 * Admin-PM's fleet-provisioning grant via
 * `masterAuthority.evaluateFleetProvisioningCall` for the
 * `control-assignment-create` action (bearer token, exact generation,
 * `fleetProvisioningEnabled`) — none of which this function re-derives,
 * because it has no request/header knowledge of its own.
 *
 * What this function DOES independently enforce, mechanically, every time:
 *
 * - **Subordinate-only, structurally.** Master is never a `store.projects`
 *   row (`sharedDocsAccess.resolveAccess` always answers it
 *   `projectId: null`), so there is no `targetProjectId` a caller could name
 *   that resolves to Master itself — this needs no separate check here.
 * - **Zero history, same as the sibling primitive.** The target must have
 *   **no `control_assignments` history at all** — open, held, stopped,
 *   closed or superseded — checked directly against the table. This path
 *   binds exactly once, for a target with zero governance history, and can
 *   never supersede or resume an existing assignment of any kind.
 * - **Authority is caller-supplied but never self-granted.** `authority` is
 *   normalized exactly as {@link create}'s own (the same `normalizeAuthority`,
 *   unwidened `PRINCIPAL_RE`), so an attempt to name `'master'` in any
 *   `hold`/`stop`/`lifecycle`/`releaseDelegations` entry already fails
 *   closed there, independent of anything this function adds — condition 1
 *   of `A6818-G0-R9` is structural, not a check this function repeats.
 * - **Fixed, honest provenance.** Every row this writes carries
 *   `created_by_kind: 'master-fleet-provisioned'`,
 *   `issuer_principal: 'master'`, `operator_proof: null` — never claims
 *   operator attribution the way the self-referential shape #2820 removed
 *   would have.
 * - **Idempotency key derived from `targetProjectId` alone**, never
 *   caller-supplied: there is exactly one Master per install, so the pair
 *   this module's other idempotency keys need collapses to the target
 *   alone. An exact replay of the same target returns the original
 *   outcome; a REQUEST-ID COLLISION that does not genuinely match this
 *   target + this issuer + this exact authority + this exact binding is
 *   refused outright, never silently treated as a replay of something it
 *   is not (PRR-A/PRR-B/Arc precedent from the sibling primitive, R9
 *   condition 3's own "collision-checks replay against target + issuer +
 *   provenance + exact authority/binding").
 * @param {object} input
 * @param {number} input.targetProjectId - The subordinate project id
 * @param {object} [input.authority] - Forwarded to `normalizeAuthority` verbatim
 * @param {string} [input.issueRef] - Bounded issue reference, e.g. `#3738`
 * @param {{sessionId: number, launchId: string}|null} [input.binding] - The target's current launch, if any
 * @returns {{replayed: boolean, assignment: object, event: object}}
 * @throws {ControlError}
 */
function createForMasterFleetProvisionedAssignment(input) {
  const targetProjectId = input.targetProjectId;
  if (!Number.isSafeInteger(targetProjectId) || targetProjectId < 1) {
    _malformed('targetProjectId must be a positive integer');
  }
  const authority = normalizeAuthority(input.authority, targetProjectId);
  const issueRef = input.issueRef === undefined || input.issueRef === null ? null : input.issueRef;
  if (issueRef !== null && (typeof issueRef !== 'string' || !ISSUE_REF_RE.test(issueRef))) _malformed('issueRef is invalid');
  const binding = input.binding || null;
  const requestId = `master-fleet-provision-bind:${targetProjectId}`;

  return store.control.transaction(() => {
    const prior = store.control.getCreateByRequest(requestId);
    if (prior) {
      const priorRow = store.control.getAssignment(prior.assignment_id);
      const priorBindingMatches = (binding === null && priorRow.bound_session_id === null && priorRow.bound_launch_id === null)
        || (binding !== null && priorRow.bound_session_id === binding.sessionId && priorRow.bound_launch_id === binding.launchId);
      const genuineReplay = priorRow
        && priorRow.project_id === targetProjectId
        && priorRow.created_by_kind === 'master-fleet-provisioned'
        && prior.issuer_principal === MASTER_ISSUER_PRINCIPAL
        && priorRow.authority_json === JSON.stringify(authority)
        && priorBindingMatches;
      if (!genuineReplay) {
        throw new ControlError(409, 'CONTROL_REQUEST_ID_CONFLICT',
          'this request id was already used for a different assignment (wrong project, issuer, provenance, authority, or binding)');
      }
      return _replay(prior, 'create');
    }
    // R9 condition 3: ANY history at all refuses, not merely an open one —
    // same raw read against the table `createForSelfProvisionedSibling`
    // uses, for the same reason: no existing store accessor answers "has
    // this project EVER had one" rather than "does it have an open one now".
    const anyHistory = store.getDb().prepare(
      'SELECT 1 FROM control_assignments WHERE project_id = ? LIMIT 1'
    ).get(targetProjectId);
    if (anyHistory) {
      throw new ControlError(409, 'ASSIGNMENT_HISTORY_EXISTS',
        'this project already has control_assignments history; Admin-PM\'s fleet-provisioning bind only applies to a project with none',
        { projectId: targetProjectId });
    }
    const assignmentId = _newId('asg');
    store.control.insertAssignment({
      assignment_id: assignmentId, project_id: targetProjectId, issue_ref: issueRef,
      authority_json: JSON.stringify(authority),
      bound_session_id: binding ? binding.sessionId : null, bound_launch_id: binding ? binding.launchId : null,
      state: STATES.ACTIVE, state_generation: 1, created_by_kind: 'master-fleet-provisioned'
    });
    const event = _appendEvent({
      assignment_id: assignmentId, kind: 'create', state_generation: 1,
      issuer_principal: MASTER_ISSUER_PRINCIPAL, operator_proof: null,
      reason_code: _reason('create', 'assigned'), request_id: requestId
    });
    return { replayed: false, assignment: _summary(store.control.getAssignment(assignmentId)), event: _eventView(event) };
  });
}

/**
 * Place a HOLD. Each accepted HOLD is its own named hold and bumps the
 * generation; HOLDs are never stale, so `expectedGeneration` is informational.
 * The target may hold itself; anyone else needs the operator or a place in
 * `authority.hold`.
 * @param {{assignmentId: string, requestId: string, reasonCode: string, expectedGeneration?: number}} input
 * @param {object} actor - The resolved caller
 * @returns {{replayed: boolean, assignment: object, event: object, holdId: string}}
 */
function hold(input, actor) {
  const who = _actor(actor);
  const requestId = _requestId(input.requestId);
  const reasonCode = _reason('hold', input.reasonCode);
  const expected = input.expectedGeneration === undefined ? null : _generation(input.expectedGeneration, 'expectedGeneration');

  return store.control.transaction(() => {
    const row = _load(input.assignmentId);
    const replayed = _replay(store.control.getEventByRequest(row.assignment_id, requestId), 'hold');
    if (replayed) return replayed;
    _assertOpenAndNotStopped(row);
    const authority = _authorityOf(row);
    const isTarget = who.principal === projectPrincipal(row.project_id);
    if (who.principal !== OPERATOR && !isTarget && !authority.hold.includes(who.principal)) {
      _unauthorized('this principal may not place a HOLD on this assignment');
    }
    const generation = row.state_generation + 1;
    const event = _appendEvent({
      assignment_id: row.assignment_id, kind: 'hold', state_generation: generation, issuer_principal: who.principal,
      operator_proof: who.operatorProof, reason_code: reasonCode, request_id: requestId, expected_generation: expected
    });
    store.control.insertHold({
      hold_id: event.event_id, assignment_id: row.assignment_id, issuer_principal: who.principal, opened_generation: generation
    });
    store.control.setAssignmentState(row.assignment_id, { state: STATES.HELD, state_generation: generation });
    return {
      replayed: false,
      assignment: _summary(store.control.getAssignment(row.assignment_id)),
      event: _eventView(event),
      holdId: event.event_id
    };
  });
}

/**
 * Whether `principal` may release a hold issued by `issuer`.
 * @param {string} principal - Releaser
 * @param {string} issuer - The hold's issuer
 * @param {object} authority - Assignment authority matrix
 * @returns {boolean}
 */
function _mayRelease(principal, issuer, authority) {
  if (principal === OPERATOR) return true;
  if (principal === issuer) return true;
  const delegated = authority.releaseDelegations[principal] || [];
  return delegated.includes(issuer);
}

/**
 * Release named holds. Needs the generation the releaser saw: a RELEASE built
 * on an older state is refused, so a delayed go-ahead cannot clear a newer
 * HOLD. The assignment stays held while any hold remains. The target never
 * releases anything on its own assignment.
 * @param {{assignmentId: string, holdIds: string[], expectedGeneration: number, requestId: string, reasonCode: string}} input
 * @param {object} actor - The resolved caller
 * @returns {{replayed: boolean, assignment: object, event: object}}
 */
function release(input, actor) {
  const who = _actor(actor);
  const requestId = _requestId(input.requestId);
  const reasonCode = _reason('release', input.reasonCode);
  const expected = _generation(input.expectedGeneration, 'expectedGeneration');
  const holdIds = input.holdIds;
  if (!Array.isArray(holdIds) || holdIds.length === 0 || holdIds.length > MAX_HOLD_IDS
      || holdIds.some((id) => typeof id !== 'string' || id.length > 64) || new Set(holdIds).size !== holdIds.length) {
    _malformed(`holdIds must name 1-${MAX_HOLD_IDS} distinct holds`);
  }

  return store.control.transaction(() => {
    const row = _load(input.assignmentId);
    const replayed = _replay(store.control.getEventByRequest(row.assignment_id, requestId), 'release');
    if (replayed) return replayed;
    _assertOpenAndNotStopped(row);
    if (who.principal === projectPrincipal(row.project_id)) {
      _unauthorized('the target never releases holds on its own assignment');
    }
    const authority = _authorityOf(row);
    const allHolds = store.control.listHolds(row.assignment_id);
    const mayReleaseSomething = who.principal === OPERATOR
      || Object.prototype.hasOwnProperty.call(authority.releaseDelegations, who.principal)
      || allHolds.some((h) => h.issuer_principal === who.principal);
    if (!mayReleaseSomething) _unauthorized('this principal may not release holds on this assignment');

    const active = store.control.listHolds(row.assignment_id, { activeOnly: true });
    if (expected !== row.state_generation) {
      throw new ControlError(409, 'STALE_GENERATION', 'the release was built on an older state', {
        assignmentId: row.assignment_id, stateGeneration: row.state_generation, activeHoldIds: active.map((h) => h.hold_id)
      });
    }
    const byId = new Map(active.map((h) => [h.hold_id, h]));
    const missing = holdIds.filter((id) => !byId.has(id));
    if (missing.length) {
      throw new ControlError(409, 'HOLD_NOT_ACTIVE', 'a named hold is not active on this assignment', {
        assignmentId: row.assignment_id, stateGeneration: row.state_generation, activeHoldIds: active.map((h) => h.hold_id)
      });
    }
    for (const id of holdIds) {
      if (!_mayRelease(who.principal, byId.get(id).issuer_principal, authority)) {
        _unauthorized('this principal may not release a named hold');
      }
    }
    const generation = row.state_generation + 1;
    const event = _appendEvent({
      assignment_id: row.assignment_id, kind: 'release', state_generation: generation, issuer_principal: who.principal,
      operator_proof: who.operatorProof, reason_code: reasonCode, request_id: requestId, expected_generation: expected,
      target_hold_ids_json: JSON.stringify(holdIds)
    });
    store.control.releaseHolds(holdIds, generation, event.event_id);
    const remaining = store.control.listHolds(row.assignment_id, { activeOnly: true });
    store.control.setAssignmentState(row.assignment_id, {
      state: remaining.length ? STATES.HELD : STATES.ACTIVE, state_generation: generation
    });
    return { replayed: false, assignment: _summary(store.control.getAssignment(row.assignment_id)), event: _eventView(event) };
  });
}

/**
 * STOP an assignment. Terminal: nothing releases it, and it keeps governing
 * the project until an operator successor supersedes it.
 * @param {{assignmentId: string, requestId: string, reasonCode: string}} input
 * @param {object} actor - The resolved caller
 * @returns {{replayed: boolean, assignment: object, event: object}}
 */
function stop(input, actor) {
  const who = _actor(actor);
  const requestId = _requestId(input.requestId);
  const reasonCode = _reason('stop', input.reasonCode);

  return store.control.transaction(() => {
    const row = _load(input.assignmentId);
    const replayed = _replay(store.control.getEventByRequest(row.assignment_id, requestId), 'stop');
    if (replayed) return replayed;
    _assertOpenAndNotStopped(row);
    const authority = _authorityOf(row);
    if (who.principal !== OPERATOR && !authority.stop.includes(who.principal)) {
      _unauthorized('this principal may not STOP this assignment');
    }
    const generation = row.state_generation + 1;
    const event = _appendEvent({
      assignment_id: row.assignment_id, kind: 'stop', state_generation: generation, issuer_principal: who.principal,
      operator_proof: who.operatorProof, reason_code: reasonCode, request_id: requestId
    });
    store.control.setAssignmentState(row.assignment_id, { state: STATES.STOPPED, state_generation: generation });
    return { replayed: false, assignment: _summary(store.control.getAssignment(row.assignment_id)), event: _eventView(event) };
  });
}

/**
 * Close an assignment that finished normally. Only an ACTIVE assignment with
 * no active holds closes: a held one would lose its holds, and a stopped one
 * would become an ungoverned project.
 * @param {{assignmentId: string, requestId: string, reasonCode: string}} input
 * @param {object} actor - The resolved caller
 * @returns {{replayed: boolean, assignment: object, event: object}}
 */
function close(input, actor) {
  const who = _actor(actor);
  const requestId = _requestId(input.requestId);
  const reasonCode = _reason('close', input.reasonCode);

  return store.control.transaction(() => {
    const row = _load(input.assignmentId);
    const replayed = _replay(store.control.getEventByRequest(row.assignment_id, requestId), 'close');
    if (replayed) return replayed;
    if (who.principal !== OPERATOR && !hasLifecycleAuthority(row, who.principal)) {
      _unauthorized('this principal may not close this assignment');
    }
    if (row.state === STATES.CLOSED) {
      throw new ControlError(409, 'ASSIGNMENT_CLOSED', 'the assignment is already closed', { assignmentId: row.assignment_id });
    }
    if (row.state === STATES.STOPPED) {
      throw new ControlError(409, 'STOP_TERMINAL', 'a stopped assignment is never closed; an operator successor supersedes it', {
        assignmentId: row.assignment_id, stateGeneration: row.state_generation
      });
    }
    const active = store.control.listHolds(row.assignment_id, { activeOnly: true });
    if (row.state === STATES.HELD || active.length) {
      throw new ControlError(409, 'ACTIVE_HOLDS', 'the assignment has active holds', {
        assignmentId: row.assignment_id, stateGeneration: row.state_generation, activeHoldIds: active.map((h) => h.hold_id)
      });
    }
    const event = _appendEvent({
      assignment_id: row.assignment_id, kind: 'close', state_generation: row.state_generation, issuer_principal: who.principal,
      operator_proof: who.operatorProof, reason_code: reasonCode, request_id: requestId
    });
    store.control.setAssignmentState(row.assignment_id, { state: STATES.CLOSED, state_generation: row.state_generation });
    return { replayed: false, assignment: _summary(store.control.getAssignment(row.assignment_id)), event: _eventView(event) };
  });
}

/**
 * Record that the target acknowledged the state at `stateGeneration`. Only the
 * target's currently bound launch may acknowledge, and only the current state.
 * @param {{assignmentId: string, stateGeneration: number}} input
 * @param {object} actor - The resolved caller (must carry its launch id)
 * @returns {object} The assignment summary
 */
function ack(input, actor) {
  const who = _actor(actor);
  const generation = _generation(input.stateGeneration, 'stateGeneration');
  return store.control.transaction(() => {
    const row = _load(input.assignmentId);
    if (who.principal !== projectPrincipal(row.project_id) || !who.launchId || who.launchId !== row.bound_launch_id) {
      _unauthorized('only the target\'s bound launch acknowledges its assignment');
    }
    if (generation !== row.state_generation) {
      throw new ControlError(409, 'STALE_GENERATION', 'the acknowledgement names an older state', {
        assignmentId: row.assignment_id, stateGeneration: row.state_generation
      });
    }
    const event = store.control.latestStateEvent(row.assignment_id);
    if (!store.control.hasReceipt(event.event_id, 'observed')) {
      store.control.insertReceipt({ event_id: event.event_id, fact: 'observed', outcome_code: 'status-read', actor_principal: who.principal });
    }
    if (!store.control.hasReceipt(event.event_id, 'acknowledged')) {
      store.control.insertReceipt({ event_id: event.event_id, fact: 'acknowledged', actor_principal: who.principal });
    }
    return _summary(row);
  });
}

/**
 * Record, once per state, that the target was shown it.
 * @param {string} assignmentId - Assignment id
 * @param {string} how - One of {@link OBSERVE_HOW}
 * @param {string} principal - Who observed
 * @returns {boolean} True when a receipt was written
 */
function observe(assignmentId, how, principal) {
  if (!OBSERVE_HOW.includes(how)) _malformed('unknown observation');
  const event = store.control.latestStateEvent(assignmentId);
  if (!event || store.control.hasReceipt(event.event_id, 'observed')) return false;
  store.control.insertReceipt({ event_id: event.event_id, fact: 'observed', outcome_code: how, actor_principal: principal });
  return true;
}

/**
 * Record the outcome of a notification attempt for an event.
 * @param {string} eventId - Event id
 * @param {string} outcome - One of {@link NOTIFY_OUTCOMES}
 * @param {string|null} [noticeRef] - The Medusa message id of the notice sent, when one was
 * @returns {void}
 */
function recordNotify(eventId, outcome, noticeRef = null) {
  const ref = typeof noticeRef === 'string' && noticeRef.length > 0 && noticeRef.length <= 128 ? noticeRef : null;
  store.control.insertReceipt({
    event_id: eventId, fact: 'notify_attempted', outcome_code: NOTIFY_OUTCOMES.includes(outcome) ? outcome : 'failed',
    actor_principal: SYSTEM, notice_ref: ref
  });
}

/**
 * Record that the target marked a control notice handled, as the target having
 * observed the state that notice announced. Only the target project's own
 * reading counts; an id that names no control notice is ignored.
 * @param {string} noticeRef - Medusa message id the target marked handled
 * @param {number} projectId - The project whose inbox marked it
 * @returns {boolean} True when an observation was recorded
 */
function observeNotice(noticeRef, projectId) {
  if (typeof noticeRef !== 'string' || noticeRef.length === 0 || noticeRef.length > 128) return false;
  const sent = store.control.getReceiptByNotice(noticeRef);
  if (!sent) return false;
  const event = store.control.getEvent(sent.event_id);
  const row = event ? store.control.getAssignment(event.assignment_id) : null;
  if (!row || row.project_id !== projectId) return false;
  if (store.control.hasReceipt(event.event_id, 'observed')) return false;
  store.control.insertReceipt({ event_id: event.event_id, fact: 'observed', outcome_code: 'notice-handled', actor_principal: projectPrincipal(projectId) });
  return true;
}

/**
 * The issuer (or the operator) closes the exchange an event opened.
 * @param {{assignmentId: string, eventId: string}} input
 * @param {object} actor - The resolved caller
 * @returns {object} The assignment summary
 */
function closeExchange(input, actor) {
  const who = _actor(actor);
  return store.control.transaction(() => {
    const row = _load(input.assignmentId);
    const event = typeof input.eventId === 'string' ? store.control.getEvent(input.eventId) : null;
    if (!event || event.assignment_id !== row.assignment_id) {
      throw new ControlError(404, 'EVENT_NOT_FOUND', 'no such event on this assignment');
    }
    if (who.principal !== OPERATOR && who.principal !== event.issuer_principal) {
      _unauthorized('only the issuer or the operator closes an exchange');
    }
    if (!store.control.hasReceipt(event.event_id, 'exchange_closed')) {
      store.control.insertReceipt({ event_id: event.event_id, fact: 'exchange_closed', actor_principal: who.principal });
    }
    return _summary(row);
  });
}

/**
 * Bind the project's open assignment to a new launch, through the supported
 * launch path. The old launch fails authorization from then on because every
 * target check compares against `bound_launch_id`. The launch path refuses a
 * STOPPED project before calling this; a stopped assignment is never rebound.
 * @param {{projectId: number, sessionId: number, launchId: string}} input
 * @returns {object|null} The assignment summary, or null when the project is ungoverned
 */
function rebind(input) {
  return store.control.transaction(() => {
    const row = store.control.getOpenForProject(input.projectId);
    if (!row) return null;
    if (row.state === STATES.STOPPED) {
      throw new ControlError(423, 'CONTROL_STOPPED', 'the project\'s assignment is stopped', {
        assignmentId: row.assignment_id, stateGeneration: row.state_generation
      });
    }
    if (row.bound_launch_id === input.launchId && row.bound_session_id === input.sessionId) return _summary(row);
    store.control.setBinding(row.assignment_id, input.sessionId, input.launchId);
    store.control.insertEvent({
      event_id: _newId('evt'), assignment_id: row.assignment_id, kind: 'rebind', state_generation: row.state_generation,
      issuer_principal: SYSTEM, reason_code: 'successor-launch', request_id: `rebind:${_newId('req')}`
    });
    return _summary(store.control.getAssignment(row.assignment_id));
  });
}

/**
 * The full status of an assignment: summary, holds, and events with their
 * receipts in order. Bounded codes and timestamps only.
 * @param {string} assignmentId - Assignment id
 * @returns {object}
 */
function status(assignmentId) {
  const row = _load(assignmentId);
  const events = store.control.listEvents(row.assignment_id);
  const receipts = store.control.listReceipts(events.map((e) => e.event_id));
  const byEvent = new Map();
  for (const r of receipts) {
    if (!byEvent.has(r.event_id)) byEvent.set(r.event_id, []);
    byEvent.get(r.event_id).push({ receiptSeq: r.receipt_seq, fact: r.fact, outcomeCode: r.outcome_code, actor: r.actor_principal, at: r.at });
  }
  return {
    assignment: _summary(row),
    holds: store.control.listHolds(row.assignment_id).map((h) => ({
      holdId: h.hold_id, issuer: h.issuer_principal, openedGeneration: h.opened_generation,
      releasedGeneration: h.released_generation, releasedByEventId: h.released_by_event_id
    })),
    events: events.map((e) => ({ ..._eventView(e), receipts: byEvent.get(e.event_id) || [] }))
  };
}

/**
 * Rebuild both caches from the event log alone, for audit and tests: the
 * events are the truth, and the caches must agree with them.
 * @param {string} assignmentId - Assignment id
 * @returns {{state: string, stateGeneration: number, activeHoldIds: string[]}}
 */
function replayState(assignmentId) {
  const events = store.control.listEvents(assignmentId);
  let state = null;
  let generation = 0;
  const active = new Set();
  for (const e of events) {
    switch (e.kind) {
      case 'create': state = STATES.ACTIVE; generation = e.state_generation; break;
      case 'hold': active.add(e.event_id); state = STATES.HELD; generation = e.state_generation; break;
      case 'release':
        for (const id of JSON.parse(e.target_hold_ids_json)) active.delete(id);
        state = active.size ? STATES.HELD : STATES.ACTIVE; generation = e.state_generation; break;
      case 'stop': state = STATES.STOPPED; generation = e.state_generation; break;
      case 'close': state = STATES.CLOSED; break;
      default: break;
    }
  }
  return { state, stateGeneration: generation, activeHoldIds: [...active] };
}

module.exports = {
  STATES,
  REASON_CODES,
  NOTIFY_OUTCOMES,
  OBSERVE_HOW,
  OPERATOR,
  ControlError,
  projectPrincipal,
  normalizeAuthority,
  hasLifecycleAuthority,
  escalationRouteFor,
  pauseAcknowledgementStatus,
  observePauseTimeouts,
  blockingOf,
  observeNotice,
  create,
  createForSelfProvisionedSibling,
  createForMasterFleetProvisionedAssignment,
  seatAuthority,
  isFirstSeatAssignment,
  hold,
  release,
  stop,
  close,
  ack,
  observe,
  recordNotify,
  closeExchange,
  rebind,
  status,
  replayState
};
