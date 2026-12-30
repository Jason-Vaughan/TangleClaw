'use strict';

/**
 * Medusa delivery watchdog (#1839): exchange state, the rules.
 *
 * An exchange is one ordinary Medusa message to one recipient. The Hub holds
 * the body; this module holds what happened to it, so a message that was
 * stored but never reached its reader can be seen, aged and escalated instead
 * of waiting silently.
 *
 * Model:
 * - Facts are the truth and are append-only. The exchange row is a projection
 *   of them plus the fixed send-time metadata. Arrival, wake, read, ack and
 *   reply facts can race or arrive out of order, so the projection ranks facts
 *   by kind rather than stepping through a fixed sequence, and `replay`
 *   recomputes it from scratch.
 * - Terminal outcomes (closed, retracted, undeliverable, recipient_retired)
 *   are guarded: each is decided inside one `BEGIN IMMEDIATE` transaction, so
 *   exactly one wins. A fact that lands after a terminal outcome is kept for
 *   audit and changes nothing.
 * - A send is recorded as an intent before the Hub is called, and the Hub id
 *   is bound in a second transaction. The Hub and SQLite cannot commit
 *   together, so a send whose outcome is unknown stays `send_unknown`: visible
 *   to the sender and never retried by this module.
 * - Correlation is by Hub id only. An arrival no send on this host recorded
 *   becomes an explicitly untracked row; a send that later binds the same Hub
 *   id adopts it.
 * - Only ordinary peer mail gets a row. Control notices and escalation
 *   notices come from `system` and never do, which is what keeps HOLD, STOP
 *   and RELEASE out of reach of close and retract.
 * - Priority changes timing and visibility only. Nothing here grants control
 *   authority. Who the caller is comes from the HTTP layer
 *   (`lib/control-auth.js`); this module trusts the caller it is given.
 *
 * @module lib/medusa-exchanges
 */

const crypto = require('node:crypto');
const store = require('./store');
const { _withSavepoint } = require('./store/_db');
const { createLogger } = require('./logger');

const log = createLogger('medusa-exchanges');

const PRIORITIES = Object.freeze(['normal', 'blocking', 'critical']);

/** Why a sender says it is waiting. Codes, not prose: they are copied into escalation notices. */
const REASON_CODES = Object.freeze(['awaiting-ruling', 'awaiting-review', 'awaiting-dispatch', 'incident', 'question', 'other']);

/** Why a sender withdrew a message. */
const RETRACT_REASONS = Object.freeze(['superseded', 'sent-in-error', 'no-longer-needed', 'other']);

/** Terminal states, each reached through a guarded transition. */
const TERMINAL_STATES = Object.freeze(['closed', 'retracted', 'undeliverable', 'recipient_retired']);

/** Facts that end an exchange, and the state each one ends it in. */
const TERMINAL_FACTS = Object.freeze({
  closed: 'closed', retracted: 'retracted', undeliverable: 'undeliverable',
  send_refused: 'undeliverable', recipient_retired: 'recipient_retired'
});

/** Facts that record a wake attempt's outcome; the newest one sets the wake state. */
const WAKE_FACTS = Object.freeze(['wake_pending', 'wake_blocked', 'wake_attempted', 'wake_not_accepted', 'wake_accepted']);

// Only the Check Watch monitor creates this server-stamped send. Host facts
// share its retention lifetime, never its mail projection or retry budget.
const HOST_PROOF = 'check-watch-host-v1';
const HOST_FENCE = 'check-watch-first-use-v1';
function hostStep(f) {
  return f.proof === HOST_PROOF && WAKE_FACTS.includes(f.fact);
}
function hostFact(f) {
  return f.proof === HOST_FENCE || hostStep(f);
}

// This independent readiness record is outside the wake ladder. Its first
// entry is written with send intent. Advance it in the reservation transaction
// so deleting every wake step cannot restore permission for another prompt.
function advanceHostFence(exchangeId, step, nonce) {
  store.medusaExchanges.appendFact({
    exchange_id: exchangeId, fact: 'readiness_changed', code: step ? 'consumed' : 'unused',
    actor: 'system', proof: HOST_FENCE, detail_json: JSON.stringify({ step, nonce }),
    at: _internal.now().toISOString()
  });
}

function validHostFence(facts, trail) {
  const fence = facts.filter((f) => f.proof === HOST_FENCE);
  const claims = trail.filter((f) => f.code === 'claim');
  if (fence.length !== claims.length + 1) return false;
  return fence.every((f, index) => {
    const { step, nonce } = _parseDetail(f.detail_json);
    if (f.actor !== 'system' || f.fact !== 'readiness_changed') return false;
    if (!index) return f.code === 'unused' && step === 0 && nonce === null && f.fact_seq === facts[1]?.fact_seq;
    const claim = claims[index - 1];
    const detail = _parseDetail(claim.detail_json);
    return f.code === 'consumed' && step === detail.step && nonce === detail.nonce && f.fact_seq === claim.fact_seq + 1;
  });
}

// Legacy watches, arrivals and replacement recipients are mail only.
// Never mint first-use permission on their exchanges.
function originalDestination(requestId, recipient) {
  const match = /^check-watch:(?:wake|alarm):([A-Za-z0-9_-]{1,64})$/.exec(requestId);
  if (!match) return false;
  const watches = require('./check-watch-store');
  const watch = watches.getWatch(match[1]);
  return Boolean(watch && watch.projectId === recipient.projectId
    && String(watch.registeredBy.sessionId) === String(recipient.sessionId)
    && watches.bindingOf(watch)?.target?.workspaceId === recipient.workspaceId);
}

function hostSend(row, facts) {
  if (!row || row.tracking !== 'tracked' || systemOwnerOf(row) !== 'check-watch'
      || row.priority !== 'normal' || row.reply_required || !row.hub_id) return false;
  const first = facts[0];
  const intent = _parseDetail(first?.detail_json);
  if (first?.fact !== 'send_pending' || first.proof !== 'system' || intent.host !== HOST_PROOF
      || intent.to !== row.recipient_workspace_id || !facts.some((f) => f.fact === 'hub_accepted')) return false;
  if (!row.terminal_at) return !facts.some((f) => TERMINAL_FACTS[f.fact]);
  return row.state === 'closed' && row.terminal_by === 'system'
    && ['acknowledged', 'acknowledged-in-dashboard', 'system-owner-closed'].includes(row.terminal_code)
    && facts.some((f) => f.fact === 'closed' && f.actor === 'system' && f.code === row.terminal_code);
}

// A missing claim is only safe on an original, stamped send with no other
// host evidence. Validate the entire (bounded) chain before considering
// retries. A crash at either side of typing leaves an unresolved claim.
function hostProgress(facts, now) {
  const trail = facts.filter(hostStep);
  if (!validHostFence(facts, trail)) return 'unconfirmed';
  if (!trail.length) return 'pending';
  const seen = new Set();
  let last;
  for (const f of trail) {
    const { nonce, step } = _parseDetail(f.detail_json);
    if (f.actor !== 'system' || typeof nonce !== 'string' || !/^[a-f0-9]{12}$/.test(nonce) || step !== (last?.step || 0) + 1) return 'unconfirmed';
    if (f.code === 'reserve') {
      if (f.fact !== 'wake_pending' || seen.has(nonce) || (last && last.code !== 'blocked')) return 'unconfirmed';
      seen.add(nonce);
    } else if (!last || nonce !== last.nonce || !(
      (last.code === 'reserve' && f.code === 'claim' && f.fact === 'wake_pending') ||
      (last.code === 'claim' && ((f.code === 'attempt' && f.fact === 'wake_attempted') ||
        (f.code === 'blocked' && f.fact === 'wake_blocked'))) ||
      (last.code === 'attempt' && ((f.code === 'accepted' && f.fact === 'wake_accepted') ||
        (f.code === 'not-accepted' && f.fact === 'wake_not_accepted')))
    )) return 'unconfirmed';
    last = { step, nonce, code: f.code, at: f.at };
  }
  if (last.code === 'blocked') {
    const { maxRearms, backoffMs } = require('./medusa-watchdog').resolveSettings().settings;
    const delay = backoffMs[Math.min(seen.size - 1, backoffMs.length - 1)];
    return seen.size <= maxRearms && now >= Date.parse(last.at) + delay ? 'pending' : 'blocked';
  }
  return ['accepted', 'not-accepted'].includes(last.code) ? last.code : 'unconfirmed';
}

function checkHostState(exchangeId, now) {
  const row = store.medusaExchanges.get(exchangeId);
  const facts = row && store.medusaExchanges.facts(exchangeId);
  return hostSend(row, facts) ? hostProgress(facts, now) : 'unavailable';
}

function appendHost(exchangeId, fact, code, nonce, step) {
  store.medusaExchanges.appendFact({
    exchange_id: exchangeId, fact, code, actor: 'system', proof: HOST_PROOF,
    detail_json: JSON.stringify({ nonce, step }), at: _internal.now().toISOString()
  });
}

// No server API accepts this discriminator, owner or nonce. Prove ownership
// again in the same transaction which reserves this attempt.
function claimCheckHost(item, session, workspaceId, nonce, now, verifyOnly = false) {
  if (typeof nonce !== 'string' || !/^[a-f0-9]{12}$/.test(nonce)) return false;
  return store.medusaExchanges.transaction(() => {
    const watches = require('./check-watch-store');
    const watch = watches.getWatch(item.watchId);
    const current = require('./check-watch-state').settlement(watch, now);
    if (!current || current.requestId !== item.requestId || current.outcome !== item.outcome
        || watch.projectId !== session.projectId || watch.registeredBy.sessionId !== session.id) return false;
    const binding = watches.bindingOf(watch);
    if (!require('./check-watch-policy').original(watch, binding, workspaceId)) return false;
    const row = store.medusaExchanges.getByRequestId(current.requestId);
    if (!row || row.exchange_id !== item.exchangeId || row.recipient_project_id !== session.projectId
        || row.recipient_session_id !== String(session.id) || row.recipient_workspace_id !== workspaceId) return false;
    const sent = watches.listFacts(watch.watchId).find((f) => f.kind === watches.MESSAGE_FACTS[current.kind].sent);
    if (!sent || sent.requestId !== current.requestId || sent.exchangeId !== item.exchangeId
        || sent.workspaceId !== workspaceId) return false;
    const facts = store.medusaExchanges.facts(item.exchangeId);
    if (!hostSend(row, facts)) return false;
    const trail = facts.filter(hostStep);
    if (!validHostFence(facts, trail)) return false;
    if (verifyOnly) {
      const last = trail.at(-1);
      const reservation = trail.at(-2);
      return last?.code === 'claim' && reservation?.code === 'reserve'
        && _parseDetail(last.detail_json).step === trail.length
        && _parseDetail(last.detail_json).nonce === nonce && _parseDetail(reservation.detail_json).nonce === nonce;
    }
    if (hostProgress(facts, now) !== 'pending') return false;
    if (trail.some((f) => _parseDetail(f.detail_json).nonce === nonce)) return false;
    // Persist the nonce reservation and claim together. Losing either
    // half of a pending claim cannot make this look like a first attempt.
    appendHost(item.exchangeId, 'wake_pending', 'reserve', nonce, trail.length + 1);
    appendHost(item.exchangeId, 'wake_pending', 'claim', nonce, trail.length + 2);
    advanceHostFence(item.exchangeId, trail.length + 2, nonce);
    return true;
  });
}

function recordCheckHost(exchangeId, nonce, code) {
  const transition = {
    blocked: ['claim', 'wake_blocked'], attempt: ['claim', 'wake_attempted'],
    accepted: ['attempt', 'wake_accepted'], 'not-accepted': ['attempt', 'wake_not_accepted']
  };
  if (!Object.hasOwn(transition, code)) return false;
  return store.medusaExchanges.transaction(() => {
    const row = store.medusaExchanges.get(exchangeId);
    if (!row) return false;
    const facts = store.medusaExchanges.facts(exchangeId);
    const trail = facts.filter(hostStep);
    if (!validHostFence(facts, trail)) return false;
    const last = trail.at(-1);
    const detail = _parseDetail(last?.detail_json);
    if (!hostSend(row, facts) || !nonce || last?.code !== transition[code][0]
        || detail.nonce !== nonce || detail.step !== trail.length) return false;
    appendHost(exchangeId, transition[code][1], code, nonce, trail.length + 1);
    return true;
  });
}

/** Facts recorded once per exchange: a redelivery, reconnect or second read adds nothing. */
const ONCE_FACTS = Object.freeze(['send_pending', 'hub_accepted', 'arrived', 'read', 'acknowledged', 'replied', 'aged', 'escalated', 'operator_alerted']);

/** Progress ranks for the non-terminal projection. Higher wins, whatever order the facts landed in. */
const PROGRESS = Object.freeze({ send_pending: 0, send_unknown: 1, stored: 2, delivered: 3, wake: 4, read: 5, acknowledged: 6, replied: 7 });

/** States from which a message may still be retracted: nobody has read it yet. */
const RETRACTABLE_STATES = Object.freeze([
  'send_pending', 'send_unknown', 'stored', 'delivered',
  'wake_pending', 'wake_blocked', 'wake_attempted', 'wake_not_accepted'
]);

/**
 * The wake codes this module writes itself, and the wake-monitor reason each
 * stands for (#2086).
 *
 * `wake_code` on a blocked or pending exchange is usually a reason the wake
 * monitor gave, in the monitor's vocabulary. These are the exceptions: codes
 * the exchange record puts there on its own. Anything that classifies a
 * `wake_code` must translate through `wakeReasonForCode`, or it reads these as
 * unknown reasons. A new code written here belongs in this map; a test holds
 * the writers to it.
 */
const EXCHANGE_WAKE_REASONS = Object.freeze({
  // A re-arm: the monitor will look again and has not yet.
  'rearmed': 'not-observed',
  // The newest mail was already nudged; the block recorded before it no longer holds.
  'awaiting-read': 'nudged'
});

/**
 * The wake-monitor reason a blocked or pending exchange's `wake_code` stands for.
 * @param {string|null} code - `wake_code` from an exchange row
 * @returns {string} A reason in the wake monitor's vocabulary
 */
function wakeReasonForCode(code) {
  if (!code) return 'not-observed';
  return Object.prototype.hasOwnProperty.call(EXCHANGE_WAKE_REASONS, code) ? EXCHANGE_WAKE_REASONS[code] : code;
}

/** The shortest escalation deadline a sender may ask for. */
const MIN_ESCALATE_AFTER_MS = 2 * 60 * 1000;

/**
 * How long each priority waits before it first escalates, unless a sender
 * shortens it. For normal mail that first step is the aged notice to its
 * sender. Critical escalates at once, so there is nothing to shorten.
 */
const DEFAULT_FIRST_ESCALATION_MS = Object.freeze({ normal: 30 * 60 * 1000, blocking: 15 * 60 * 1000, critical: 0 });

/** Open blocking messages one sender project may have at once. */
const MAX_OPEN_BLOCKING_PER_SENDER = 5;

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HUB_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CODE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * A refusal with the HTTP status and stable code the API returns. `details`
 * carries only bounded facts: ids, states and codes.
 */
class ExchangeError extends Error {
  /**
   * @param {number} status - HTTP status
   * @param {string} code - Stable code
   * @param {string} message - Human-readable reason (no bodies, paths or secrets)
   * @param {object} [details] - Bounded facts
   */
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'ExchangeError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Seams for tests. */
const _internal = {
  /** @returns {Date} Server time. Every timestamp and deadline comes from here, never from the client. */
  now: () => new Date()
};

/**
 * A new opaque exchange id.
 * @returns {string}
 */
function _newId() {
  return `mx_${crypto.randomBytes(12).toString('base64url')}`;
}

/**
 * The principal naming a project.
 * @param {number} projectId - Project id
 * @returns {string}
 */
function _projectPrincipal(projectId) {
  return `project:${projectId}`;
}

/**
 * The principal naming a send's actor: a project, the Master's own verified
 * send, or unattributable. The Master has no project id, so it is told apart
 * from any other null-project sender by session id instead — the same
 * sentinel (`master.MASTER_MEDUSA_KEY`) `exchangeCaller`'s `master` kind is
 * only ever resolved for, not imported here to avoid the require cycle
 * `lib/master.js` already has through this module.
 * @param {{projectId: (number|null), sessionId: *}} sender - Sender shape, or a stored row's equivalent columns
 * @returns {string|null}
 */
function _senderActor(sender) {
  if (sender.projectId != null) return _projectPrincipal(sender.projectId);
  return String(sender.sessionId) === 'master' ? 'master' : null;
}

/**
 * Whether a caller is a verified operator.
 * @param {object|null} caller - Resolved caller
 * @returns {boolean}
 */
function _isOperator(caller) {
  return !!caller && caller.kind === 'operator'
    && (caller.proof === 'verified-session' || caller.proof === 'ambient-open');
}

/**
 * Whether a caller is a verified launch of the given project.
 * @param {object|null} caller - Resolved caller
 * @param {number|null} projectId - Project id the caller must be
 * @returns {boolean}
 */
function _isBoundLaunchOf(caller, projectId) {
  return !!caller && caller.kind === 'project' && Number.isInteger(caller.projectId)
    && projectId != null && caller.projectId === projectId;
}

/**
 * Whether a caller is the Project Master's own verified launch (#1988).
 *
 * The Master has no project id, so `_isBoundLaunchOf` — which matches a
 * caller to a specific project — can never recognize it; this is its sibling
 * for the one principal that is never a project. Kept narrow: it does not
 * fold into `boundSender` itself, so it unlocks exactly `inReplyTo` (what
 * #1988 is about) without also granting the Master `blocking`/`critical`
 * priority, which `boundSender` still gates separately. Also requires
 * `senderProjectId == null`: `exchangeCaller` already refuses to resolve
 * `master` off its own mount, but this is the layer that is called directly
 * from tests and would otherwise trust `caller.kind` alone.
 * @param {object|null} caller - Resolved caller
 * @param {number|null} senderProjectId - The project the send is made as
 * @returns {boolean}
 */
function _isVerifiedMaster(caller, senderProjectId) {
  return !!caller && caller.kind === 'master' && senderProjectId == null;
}

/**
 * The principal and proof tier a caller is recorded under.
 * @param {object} caller - Resolved caller
 * @returns {{actor: string, proof: (string|null)}}
 */
function _recordedAs(caller) {
  if (!caller) return { actor: null, proof: null };
  if (caller.kind === 'operator') return { actor: 'operator', proof: caller.proof || null };
  if (caller.kind === 'project') return { actor: _projectPrincipal(caller.projectId), proof: 'launch' };
  if (caller.kind === 'master') return { actor: 'master', proof: 'launch' };
  if (caller.kind === 'system') return { actor: 'system', proof: 'system' };
  return { actor: caller.kind === 'operator-ui' ? 'operator-ui' : null, proof: null };
}

/**
 * Validate the delivery metadata of a new send, and decide what it may claim.
 *
 * A normal send keeps legacy compatibility: an unbound caller may send one,
 * and it is recorded as unverified. Blocking needs a verified launch of the
 * sending project (or the operator). Critical needs operator proof or an
 * in-process system call. A protected priority that cannot be proven is
 * refused, never silently downgraded. Replying (`inReplyTo`) changes an
 * existing exchange, so it needs a verified caller whatever the priority —
 * the Master's own verified launch counts here too (#1988), though not as a
 * `boundSender`: it has no project, so it does not also gain the `blocking`
 * priority that tier unlocks.
 *
 * @param {object} body - Request body: `priority`, `replyRequired`, `escalateAfterMinutes`, `reason`, `inReplyTo`, `requestId`
 * @param {object} caller - Resolved caller: `{kind: 'unbound'|'project'|'operator'|'system'|'master', projectId?, proof?}`
 * @param {number|null} senderProjectId - The project the send is made as
 * @param {object} [thresholds] - First-escalation delays per priority, in ms
 * @returns {{priority: string, replyRequired: boolean, escalateAfterMs: (number|null), reasonCode: (string|null), inReplyTo: (string|null), requestId: string, verified: boolean, proof: (string|null)}}
 * @throws {ExchangeError} On any invalid or unprovable field
 */
function validateSendMeta(body, caller, senderProjectId, thresholds = DEFAULT_FIRST_ESCALATION_MS) {
  const b = body && typeof body === 'object' ? body : {};
  const priority = b.priority === undefined || b.priority === null ? 'normal' : b.priority;
  if (!PRIORITIES.includes(priority)) {
    throw new ExchangeError(400, 'PRIORITY_INVALID', 'priority must be normal, blocking or critical');
  }
  const operator = _isOperator(caller);
  const system = !!caller && caller.kind === 'system';
  const boundSender = _isBoundLaunchOf(caller, senderProjectId);
  const verifiedMaster = _isVerifiedMaster(caller, senderProjectId);
  if (priority === 'critical' && !operator && !system) {
    throw new ExchangeError(403, 'PRIORITY_RESERVED', 'critical is reserved to the operator and TangleClaw. Use blocking if you cannot continue.');
  }
  if (priority === 'blocking' && !operator && !system && !boundSender) {
    throw new ExchangeError(403, 'PRIORITY_BINDING_REQUIRED',
      'A blocking message must come from a verified session launch. Send it with your launch headers (tc message send does this).');
  }

  let replyRequired = priority !== 'normal';
  if (b.replyRequired !== undefined && b.replyRequired !== null) {
    if (typeof b.replyRequired !== 'boolean') throw new ExchangeError(400, 'EXCHANGE_MALFORMED', 'replyRequired must be true or false');
    replyRequired = b.replyRequired;
  }

  let escalateAfterMs = null;
  if (b.escalateAfterMinutes !== undefined && b.escalateAfterMinutes !== null) {
    const max = thresholds[priority];
    const minutes = b.escalateAfterMinutes;
    const ms = typeof minutes === 'number' && Number.isFinite(minutes) ? Math.round(minutes * 60 * 1000) : NaN;
    if (!(max > 0) || !(ms >= MIN_ESCALATE_AFTER_MS && ms <= max)) {
      throw new ExchangeError(400, 'DEADLINE_OUT_OF_RANGE', max > 0
        ? `escalateAfterMinutes must be between 2 and ${Math.floor(max / 60000)} for ${priority} messages`
        : `${priority} messages escalate at once; escalateAfterMinutes cannot shorten that`);
    }
    escalateAfterMs = ms;
  }

  let reasonCode = null;
  if (b.reason !== undefined && b.reason !== null) {
    if (!REASON_CODES.includes(b.reason)) {
      throw new ExchangeError(400, 'REASON_INVALID', `reason must be one of: ${REASON_CODES.join(', ')}`);
    }
    reasonCode = b.reason;
  }

  let inReplyTo = null;
  if (b.inReplyTo !== undefined && b.inReplyTo !== null) {
    if (typeof b.inReplyTo !== 'string' || !HUB_ID_RE.test(b.inReplyTo)) {
      throw new ExchangeError(400, 'EXCHANGE_MALFORMED', 'inReplyTo must be a Medusa message id');
    }
    if (!operator && !boundSender && !verifiedMaster) {
      throw new ExchangeError(403, 'EXCHANGE_BINDING_REQUIRED',
        'Replying to a message must come from a verified session launch. Send it with your launch headers (tc message send does this).');
    }
    inReplyTo = b.inReplyTo;
  }

  let requestId;
  if (b.requestId !== undefined && b.requestId !== null) {
    if (typeof b.requestId !== 'string' || !REQUEST_ID_RE.test(b.requestId)) {
      throw new ExchangeError(400, 'EXCHANGE_MALFORMED', 'requestId must be 1-128 letters, digits or . _ : -');
    }
    requestId = b.requestId;
  } else {
    requestId = `send:${crypto.randomBytes(12).toString('base64url')}`;
  }

  const rec = _recordedAs(caller);
  const verified = operator || system || boundSender || verifiedMaster;
  return { priority, replyRequired, escalateAfterMs, reasonCode, inReplyTo, requestId, verified, proof: verified ? rec.proof : null };
}

/**
 * Recompute an exchange's projection from its facts. Pure: the same row and
 * facts always give the same projection, whatever order the facts landed in.
 * @param {object} row - The exchange row (only its fixed columns are read)
 * @param {object[]} facts - Its facts, oldest first
 * @returns {object} Projection columns
 */
function project(row, facts) {
  let terminal = null;
  let rank = PROGRESS.send_pending;
  let progressState = 'send_pending';
  let wake = null;
  let hubId = row.origin === 'arrival' ? row.hub_id : null;
  let recipient = row.recipient_workspace_id;
  let tracking = row.tracking;
  let recipientProjectId = row.recipient_project_id ?? null;
  let recipientSessionId = row.recipient_session_id ?? null;
  let escLevel = 'none';
  let rearmCount = 0;
  let nextEligibleAt = null;
  let updatedAt = row.created_at;
  const bump = (r, s) => { if (r > rank) { rank = r; progressState = s; } };
  const escRank = { none: 0, aged: 1, escalated: 2, operator: 3 };
  const raiseEsc = (lvl) => { if (escRank[lvl] > escRank[escLevel]) escLevel = lvl; };

  for (const f of facts) {
    if (hostFact(f)) continue;
    if (f.at > updatedAt) updatedAt = f.at;
    if (terminal) continue;
    const detail = _parseDetail(f.detail_json);
    if (TERMINAL_FACTS[f.fact]) {
      terminal = { state: TERMINAL_FACTS[f.fact], at: f.at, by: f.actor, code: f.code, replacement: detail.replacementHubId || null };
      continue;
    }
    switch (f.fact) {
      case 'send_pending':
        if (detail.to) recipient = detail.to;
        break;
      case 'send_unknown': bump(PROGRESS.send_unknown, 'send_unknown'); break;
      case 'hub_accepted':
        bump(PROGRESS.stored, 'stored');
        if (detail.hubId) hubId = detail.hubId;
        // The Hub refreshed a stale handle and delivered to the peer's current id.
        if (detail.deliveredTo) recipient = detail.deliveredTo;
        if (detail.tracking === 'tracked' || detail.tracking === 'untracked') tracking = detail.tracking;
        if (detail.recipientProjectId !== undefined) recipientProjectId = detail.recipientProjectId;
        if (detail.recipientSessionId !== undefined) recipientSessionId = detail.recipientSessionId;
        break;
      case 'arrived': bump(PROGRESS.delivered, 'delivered'); break;
      case 'read': bump(PROGRESS.read, 'read'); break;
      case 'acknowledged': bump(PROGRESS.acknowledged, 'acknowledged'); break;
      case 'replied': bump(PROGRESS.replied, 'replied'); break;
      case 'rearmed':
        // A re-arm asks the wake monitor to try again through every gate, so
        // until the next attempt the message is waiting on a wake.
        rearmCount += 1;
        if (detail.nextEligibleAt) nextEligibleAt = detail.nextEligibleAt;
        wake = { state: 'wake_pending', code: 'rearmed' };
        break;
      // The ladder moves only on its own rung facts. A notice's delivery facts
      // (queued, accepted, failed, undeliverable) say what became of one
      // notice and never which rung the exchange is on.
      case 'aged': raiseEsc('aged'); break;
      case 'escalated': raiseEsc('escalated'); break;
      case 'operator_alerted': raiseEsc('operator'); break;
      default:
        if (WAKE_FACTS.includes(f.fact)) {
          wake = { state: f.fact, code: f.code || null };
          if (detail.nextEligibleAt) nextEligibleAt = detail.nextEligibleAt;
        }
    }
  }
  if (wake && rank <= PROGRESS.wake) { rank = PROGRESS.wake; progressState = wake.state; }

  // An untracked exchange is never supervised, but what is known about it still
  // shows: an outcome, or a send whose Hub answer was lost.
  let state = terminal ? terminal.state : progressState;
  if (tracking === 'untracked' && !terminal && progressState !== 'send_unknown') state = 'untracked';
  return {
    hub_id: hubId,
    tracking,
    recipient_workspace_id: recipient,
    recipient_project_id: recipientProjectId,
    recipient_session_id: recipientSessionId,
    state,
    wake_code: wake ? wake.code : null,
    esc_level: escLevel,
    rearm_count: rearmCount,
    next_eligible_at: nextEligibleAt,
    terminal_at: terminal ? terminal.at : null,
    terminal_by: terminal ? terminal.by : null,
    terminal_code: terminal ? terminal.code : null,
    replacement_hub_id: terminal ? terminal.replacement : null,
    updated_at: updatedAt
  };
}

/**
 * Parse a fact's detail, tolerating its absence.
 * @param {string|null} json - Stored detail
 * @returns {object}
 */
function _parseDetail(json) {
  if (!json) return {};
  try {
    const v = JSON.parse(json);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * Recompute a row's projection from its facts and write it. Call inside a transaction.
 * @param {string} exchangeId - Exchange id
 * @returns {object} The updated row
 */
function _reproject(exchangeId) {
  const row = store.medusaExchanges.get(exchangeId);
  store.medusaExchanges.writeProjection(exchangeId, project(row, store.medusaExchanges.facts(exchangeId)));
  return store.medusaExchanges.get(exchangeId);
}

/**
 * Append a fact and reproject, inside the caller's transaction. A once-only
 * fact that is already recorded is skipped, so a redelivery, a reconnect or a
 * second read of the same message advances nothing. Reads and acks are once
 * per actor: the dashboard having marked a message handled must not hide the
 * agent doing so afterwards.
 * @param {string} exchangeId - Exchange id
 * @param {string} fact - Fact kind
 * @param {{code?: string|null, actor?: string|null, proof?: string|null, detail?: object|null, at?: string}} [opts]
 * @returns {{row: object, recorded: boolean}}
 */
function _append(exchangeId, fact, opts = {}) {
  if (ONCE_FACTS.includes(fact)) {
    const perActor = fact === 'read' || fact === 'acknowledged';
    const actor = opts.actor ?? null;
    const seen = store.medusaExchanges.facts(exchangeId)
      .some((f) => f.fact === fact && (!perActor || f.actor === actor));
    if (seen) return { row: store.medusaExchanges.get(exchangeId), recorded: false };
  }
  store.medusaExchanges.appendFact({
    exchange_id: exchangeId,
    fact,
    code: opts.code ?? null,
    actor: opts.actor ?? null,
    proof: opts.proof ?? null,
    detail_json: opts.detail ? JSON.stringify(opts.detail) : null,
    at: opts.at || _internal.now().toISOString()
  });
  return { row: _reproject(exchangeId), recorded: true };
}

/**
 * Record a send's intent before the Hub is called. A `requestId` that already
 * made an exchange is refused rather than recorded twice, so a client retry of
 * a send whose outcome it never learned cannot put a second copy on the Hub.
 * @param {object} input
 * @param {ReturnType<typeof validateSendMeta>} input.meta - Validated metadata
 * @param {{projectId: (number|null), sessionId: (string|number|null), workspaceId: (string|null)}} input.sender
 * @param {{workspaceId: string, projectId?: (number|null), sessionId?: (string|number|null)}} input.recipient
 * @param {'tracked'|'untracked'} [input.tracking] - `untracked` for a recipient this host cannot supervise
 * @returns {object} The exchange row
 * @throws {ExchangeError} 400 on a malformed recipient, 404 on an unknown reply target, 409 on a reused requestId,
 *   422 for a protected priority this host cannot supervise, 429 over the blocking limit
 */
function createSendIntent({ meta, sender, recipient, tracking = 'tracked' }) {
  if (!recipient || typeof recipient.workspaceId !== 'string' || !WORKSPACE_ID_RE.test(recipient.workspaceId)) {
    throw new ExchangeError(400, 'EXCHANGE_MALFORMED', 'to must be a workspace id');
  }
  if (tracking === 'untracked' && meta.priority !== 'normal') {
    throw new ExchangeError(422, 'WATCHDOG_UNAVAILABLE_REMOTE',
      `This host cannot supervise delivery to ${recipient.workspaceId}, so it cannot accept a ${meta.priority} message there. Send it as normal, or reach that session through its own host.`);
  }
  // A request id under a prefix a TangleClaw component keeps for its own sends
  // is that component's alone. It looks its sends up by that id, so an exchange
  // anyone else made under one would be taken for a send it never made.
  const reservedFor = reservedOwnerOf(meta.requestId);
  if (reservedFor) {
    const itsOwn = Boolean(meta.verified) && meta.proof === 'system' && sender.projectId == null
      && typeof sender.sessionId === 'string' && sender.sessionId === reservedFor;
    if (!itsOwn) {
      throw new ExchangeError(400, 'REQUEST_ID_RESERVED',
        'That requestId begins with a prefix TangleClaw keeps for its own messages. Nothing was sent; choose another.');
    }
  }
  const row = store.medusaExchanges.transaction(() => {
    // A request id that already made an exchange must not reach the Hub again:
    // that send may already exist there, and a resend would duplicate it.
    const existing = store.medusaExchanges.getByRequestId(meta.requestId);
    if (existing) {
      throw new ExchangeError(409, 'SEND_ALREADY_ATTEMPTED',
        'That requestId was already sent. It was not sent again; check its exchange instead.',
        { exchangeId: existing.exchange_id, state: existing.state });
    }
    if (meta.priority === 'blocking' && Number.isInteger(sender.projectId)
      && store.medusaExchanges.countOpenBlockingForSender(sender.projectId) >= MAX_OPEN_BLOCKING_PER_SENDER) {
      throw new ExchangeError(429, 'BLOCKING_LIMIT',
        `You already have ${MAX_OPEN_BLOCKING_PER_SENDER} open blocking messages. Close or wait on those first.`);
    }
    let replyTarget = null;
    if (meta.inReplyTo) {
      replyTarget = store.medusaExchanges.getByHubId(meta.inReplyTo, 'send');
      // A null `recipient_project_id` means the original was addressed to the
      // Master, which has no project of its own (#1988) — but `localParticipant`
      // degrades to the SAME null `projectId` for any OTHER participant whose
      // own project id could not be resolved, so matching on the null alone
      // would let the Master claim mail that was never actually addressed to
      // it. Beyond `meta.verified` (set only by the gate above, for the
      // Master itself or the operator on its mount), the original's
      // own recorded recipient session or workspace id must also equal this
      // sender's — the actual identity check, not a coincidence of both
      // sides reading null.
      const senderSessionId = sender.sessionId == null ? null : String(sender.sessionId);
      const addressedToSender = replyTarget && (
        (replyTarget.recipient_project_id != null && replyTarget.recipient_project_id === sender.projectId)
        || (replyTarget.recipient_project_id == null && sender.projectId == null && meta.verified
          && (replyTarget.recipient_session_id === senderSessionId || replyTarget.recipient_workspace_id === sender.workspaceId))
        // Defensive backward-compatibility (#2726): an exchange retargeted before
        // `recipient_project_id` projection existed has a null project id even
        // though its recipient is a real project, not the Master — its projected
        // workspace id, matching this sender's own, is what still identifies it.
        || (replyTarget.recipient_project_id == null && sender.projectId != null && meta.verified
          && sender.workspaceId && replyTarget.recipient_workspace_id === sender.workspaceId)
      );
      if (!addressedToSender) {
        throw new ExchangeError(404, 'REPLY_TARGET_UNKNOWN', 'inReplyTo does not name a message addressed to you');
      }
    }
    const exchangeId = _newId();
    const at = _internal.now().toISOString();
    store.medusaExchanges.insert({
      exchange_id: exchangeId,
      request_id: meta.requestId,
      origin: 'send',
      tracking,
      sender_project_id: sender.projectId ?? null,
      sender_session_id: sender.sessionId == null ? null : String(sender.sessionId),
      sender_workspace_id: sender.workspaceId ?? null,
      sender_verified: meta.verified,
      sender_proof: meta.proof,
      recipient_workspace_id: recipient.workspaceId,
      recipient_project_id: recipient.projectId ?? null,
      recipient_session_id: recipient.sessionId == null ? null : String(recipient.sessionId),
      priority: meta.priority,
      reply_required: meta.replyRequired,
      escalate_after_ms: meta.escalateAfterMs,
      reason_code: meta.reasonCode,
      in_reply_to: replyTarget ? replyTarget.exchange_id : null,
      created_at: at,
      state: 'send_pending'
    });
    const host = reservedFor === 'check-watch' && tracking === 'tracked' && originalDestination(meta.requestId, recipient);
    const intent = _append(exchangeId, 'send_pending', {
      actor: _senderActor(sender),
      proof: meta.proof,
      detail: { to: recipient.workspaceId, ...(host && { host: HOST_PROOF }) },
      at
    }).row;
    if (host) advanceHostFence(exchangeId, 0, null);
    return intent;
  });
  if (tracking === 'untracked') _pruneExchangesBestEffort(recipient.projectId ?? null, 'an untracked send');
  return row;
}

/**
 * Bind the Hub's message id to a send, in the transaction after the Hub
 * answered. Adopts an arrival this host recorded for the same Hub id before
 * the answer came back, and records the reply on the exchange this send
 * answers. Idempotent. A Hub id that cannot be stored marks the send
 * `send_unknown` instead.
 * @param {string} exchangeId - Exchange id
 * @param {string} hubId - The Hub's message id
 * @param {{hubStatus?: string, deliveredTo?: string, deliveredRecipient?: ({projectId: (number|null), sessionId: (string|number|null)}|null)}} [opts] -
 *   The Hub's `received`/`queued` answer, the workspace it delivered to when it refreshed a
 *   stale handle, and that workspace's local participant identity when it is one this host
 *   supervises (#2726)
 * @returns {object} The exchange row
 */
function bindHubId(exchangeId, hubId, opts = {}) {
  // An id nothing can bind leaves the message's existence unknowable from here.
  if (typeof hubId !== 'string' || !HUB_ID_RE.test(hubId)) return markSendUnknown(exchangeId, 'hub-id-invalid');
  return store.medusaExchanges.transaction(() => {
    const row = _mustGet(exchangeId);
    const at = _internal.now().toISOString();
    const hubStatus = typeof opts.hubStatus === 'string' && CODE_RE.test(opts.hubStatus) ? opts.hubStatus : null;
    const deliveredTo = typeof opts.deliveredTo === 'string' && WORKSPACE_ID_RE.test(opts.deliveredTo)
      && opts.deliveredTo !== row.recipient_workspace_id ? opts.deliveredTo : null;
    const deliveredRecipient = deliveredTo && opts.deliveredRecipient && typeof opts.deliveredRecipient === 'object'
      ? {
        tracking: 'tracked',
        recipientProjectId: opts.deliveredRecipient.projectId ?? null,
        recipientSessionId: opts.deliveredRecipient.sessionId == null ? null : String(opts.deliveredRecipient.sessionId)
      }
      : null;
    let out = _append(exchangeId, 'hub_accepted', {
      code: hubStatus, actor: 'system',
      detail: deliveredTo ? { hubId, deliveredTo, ...deliveredRecipient } : { hubId }, at
    }).row;

    const arrival = store.medusaExchanges.getByHubId(hubId, 'arrival');
    if (arrival && !arrival.terminal_at) {
      for (const f of store.medusaExchanges.facts(arrival.exchange_id)) {
        if (f.fact === 'arrived' || f.fact === 'read' || f.fact === 'acknowledged') {
          out = _append(exchangeId, f.fact, {
            code: f.code, actor: f.actor, proof: f.proof,
            detail: { ..._parseDetail(f.detail_json), adoptedFrom: arrival.exchange_id }, at: f.at
          }).row;
        }
      }
      _append(arrival.exchange_id, 'closed', { code: 'adopted-by-send', actor: 'system', detail: { exchangeId }, at });
      out = _closeIfSatisfied(exchangeId) || out;
    }

    if (row.in_reply_to) {
      const target = store.medusaExchanges.get(row.in_reply_to);
      if (target) {
        _append(target.exchange_id, 'replied', {
          actor: _senderActor({ projectId: row.sender_project_id, sessionId: row.sender_session_id }),
          proof: row.sender_proof,
          detail: { replyExchangeId: exchangeId, replyHubId: hubId },
          at
        });
      }
    }
    return out;
  });
}

/**
 * Record that a send's Hub outcome is unknown (timeout, network error, an
 * unparsable answer). The message may or may not exist on the Hub, so it is
 * shown to the sender as unknown and never retried here.
 * @param {string} exchangeId - Exchange id
 * @param {string} code - Why the outcome is unknown
 * @returns {object} The exchange row
 */
function markSendUnknown(exchangeId, code) {
  return store.medusaExchanges.transaction(() => {
    _mustGet(exchangeId);
    return _append(exchangeId, 'send_unknown', { code: _code(code), actor: 'system' }).row;
  });
}

/**
 * Record an explicit Hub refusal: the message does not exist, so the exchange
 * ends as undeliverable.
 * @param {string} exchangeId - Exchange id
 * @param {string} code - The refusal's code
 * @returns {object} The exchange row
 */
function markSendRefused(exchangeId, code) {
  return _terminal(exchangeId, 'send_refused', { code: _code(code), actor: 'system' });
}

/** The proofs that say one session, or the signed-in operator, made a send. */
const SENDER_PROOFS = Object.freeze(['launch', 'verified-session']);

/**
 * Whether a send on record is the one that brought a message to this inbox:
 * its sender was verified, it was made from the workspace the message names in
 * `from`, and it was addressed to this session. Mail carried over from an
 * earlier session was addressed to that session's workspace, which the body
 * names, so the record must also say it was sent to this same project.
 * @param {object} row - The send's exchange row
 * @param {object} message - The received message
 * @param {{workspaceId: string, projectId: number}} reader - The session whose inbox it is
 * @returns {boolean}
 */
function _isSendOf(row, message, reader) {
  if (row.sender_verified !== 1 || !SENDER_PROOFS.includes(row.sender_proof)) return false;
  if (!row.sender_workspace_id || row.sender_workspace_id !== message.from) return false;
  if (!message.carriedFrom) return row.recipient_workspace_id === reader.workspaceId;
  return row.recipient_workspace_id === message.carriedFrom.workspaceId
    && row.recipient_project_id != null && row.recipient_project_id === reader.projectId;
}

/**
 * Who sent the messages in an inbox, as this host's own record of sends says,
 * never as the messages themselves do. A message is left out when no send on
 * record confirms it. That can change: a send learns its Hub id only after the
 * Hub answered, so ask again on each read. Left out means "not confirmed here",
 * not "false": a broadcast, a loop round, a send from another host and a send
 * whose Hub answer was lost have no such record.
 *
 * One query for the whole inbox. Never throws: a store that cannot be read
 * confirms nobody.
 * @param {object[]} messages - Received messages
 * @param {{workspaceId: string, projectId: number}} reader - The session whose inbox it is
 * @returns {Map<object, {projectId: (number|null), sessionId: (string|null), workspaceId: string}>} Each confirmed message, the very object passed in, to its sender
 */
function recordedSenders(messages, reader) {
  try {
    const candidates = messages.filter((m) => m && typeof m.id === 'string');
    const rows = new Map(store.medusaExchanges.sendsByHubIds(candidates.map((m) => m.id)).map((row) => [row.hub_id, row]));
    const senders = new Map();
    for (const message of candidates) {
      const row = rows.get(message.id);
      if (row && _isSendOf(row, message, reader)) {
        senders.set(message, { projectId: row.sender_project_id, sessionId: row.sender_session_id, workspaceId: row.sender_workspace_id });
      }
    }
    return senders;
  } catch (err) { // prawduct:allow prawduct/broad-except -- a store that is closed, missing or failing confirms nobody; an inbox read must not fail over it
    log.debug('No record of sends could be read; no sender is confirmed', { error: err && err.message });
    return new Map();
  }
}

/**
 * Record that a message reached a listener on this host. The send that made
 * it gets an `arrived` fact. An arrival no send on this host recorded becomes
 * an untracked row, so a later send binding the same Hub id can adopt it.
 * Messages from `system` (control and escalation notices) never get a row.
 * Idempotent across redelivery and reconnect.
 * @param {object} input
 * @param {string} input.hubId - Hub message id
 * @param {string} input.recipientWorkspaceId - The listener's workspace id
 * @param {number|null} [input.recipientProjectId]
 * @param {string|number|null} [input.recipientSessionId]
 * @param {string|null} [input.senderWorkspaceId] - The envelope's `from`
 * @returns {object|null} The exchange row, or null for a message that is not ordinary correspondence
 */
function recordArrival({ hubId, recipientWorkspaceId, recipientProjectId = null, recipientSessionId = null, senderWorkspaceId = null }) {
  if (typeof hubId !== 'string' || !HUB_ID_RE.test(hubId)) return null;
  if (senderWorkspaceId === 'system' || store.control.getReceiptByNotice(hubId)) return null;
  if (typeof recipientWorkspaceId !== 'string' || !WORKSPACE_ID_RE.test(recipientWorkspaceId)) return null;
  let createdUntracked = false;
  const row = store.medusaExchanges.transaction(() => {
    const sent = store.medusaExchanges.getByHubId(hubId, 'send');
    if (sent) return _append(sent.exchange_id, 'arrived', { actor: 'recipient' }).row;
    const known = store.medusaExchanges.getByHubId(hubId, 'arrival');
    if (known) return _append(known.exchange_id, 'arrived', { actor: 'recipient' }).row;
    const exchangeId = _newId();
    const at = _internal.now().toISOString();
    store.medusaExchanges.insert({
      exchange_id: exchangeId,
      request_id: `arrival:${hubId}`,
      hub_id: hubId,
      origin: 'arrival',
      tracking: 'untracked',
      sender_workspace_id: typeof senderWorkspaceId === 'string' && WORKSPACE_ID_RE.test(senderWorkspaceId) ? senderWorkspaceId : null,
      recipient_workspace_id: recipientWorkspaceId,
      recipient_project_id: recipientProjectId,
      recipient_session_id: recipientSessionId == null ? null : String(recipientSessionId),
      priority: 'normal',
      reply_required: false,
      created_at: at,
      state: 'untracked'
    });
    createdUntracked = true;
    return _append(exchangeId, 'arrived', { actor: 'recipient', at }).row;
  });
  if (createdUntracked) _pruneExchangesBestEffort(recipientProjectId, 'an untracked arrival');
  return row;
}

/**
 * The exchange a recipient-side fact about a Hub id belongs to: the send that
 * made it, else the untracked arrival, and only when it was addressed to the
 * workspace reporting the fact. A participant can know Hub ids of mail it sent
 * or overheard; reporting one must not record a read or ack on someone else's mail.
 * @param {string} hubId - Hub message id
 * @param {string|null} recipientWorkspaceId - The reporting participant's workspace
 * @returns {object|null}
 */
function _forRecipientFact(hubId, recipientWorkspaceId) {
  if (typeof hubId !== 'string' || !HUB_ID_RE.test(hubId)) return null;
  if (typeof recipientWorkspaceId !== 'string' || !recipientWorkspaceId) return null;
  const x = store.medusaExchanges.getByHubId(hubId, 'send') || store.medusaExchanges.getByHubId(hubId, 'arrival');
  return x && x.recipient_workspace_id === recipientWorkspaceId ? x : null;
}

/**
 * Who a recipient-side fact is recorded as. A verified launch is the
 * recipient; the dashboard is `operator-ui`; the operator elsewhere is the
 * operator; anyone unproven is recorded as exactly that.
 * @param {object|null} caller - Resolved caller, or `{kind: 'operator-ui'}`
 * @returns {{actor: string, proof: (string|null)}}
 */
function _readerAs(caller) {
  if (caller && caller.kind === 'project') return { actor: 'recipient', proof: 'launch' };
  if (caller && caller.kind === 'operator-ui') return { actor: 'operator-ui', proof: caller.proof || null };
  if (caller && caller.kind === 'operator') return { actor: 'operator', proof: caller.proof || null };
  return { actor: 'unverified-reader', proof: null };
}

/**
 * Record that these messages were fetched from the recipient's inbox, and by whom.
 *
 * The dashboard (`operator-ui`) is not a reader and records nothing (#1987). A
 * `read` fact takes an exchange out of awaiting-read, ends its wake re-arms,
 * moves its projected state to `read` and makes it unretractable, so a human
 * merely opening the inbox panel would otherwise act on the agent's behalf.
 * @param {string[]} hubIds - Hub ids actually returned to the reader
 * @param {string|null} recipientWorkspaceId - The inbox's workspace; only mail addressed to it is recorded
 * @param {object|null} [caller] - Who fetched them
 * @returns {number} How many exchanges gained a `read` fact
 */
function recordRead(hubIds, recipientWorkspaceId, caller = null) {
  if (caller && caller.kind === 'operator-ui') return 0;
  const rec = _readerAs(caller);
  let n = 0;
  for (const hubId of Array.isArray(hubIds) ? hubIds : []) {
    const x = _forRecipientFact(hubId, recipientWorkspaceId);
    if (!x) continue;
    store.medusaExchanges.transaction(() => {
      if (_append(x.exchange_id, 'read', rec).recorded) n += 1;
    });
  }
  return n;
}

/**
 * Record that these messages were marked handled, and by whom. An acknowledgement
 * from the operator's browser is recorded as `operator-ui`, never as the
 * recipient, so nobody mistakes it for the agent having read the message. (The
 * dashboard inbox panel itself never acknowledges: opening it only reads, #1987.) A message that needs no reply ends here; one that
 * needs a reply stays open until a bound reply arrives.
 * @param {string[]} hubIds - Hub ids marked handled
 * @param {string|null} recipientWorkspaceId - The inbox's workspace; only mail addressed to it is recorded
 * @param {object} caller - Who marked them: a resolved caller, or `{kind: 'operator-ui'}`
 * @returns {number} How many exchanges gained an `acknowledged` fact
 */
function recordAcknowledged(hubIds, recipientWorkspaceId, caller) {
  const rec = _readerAs(caller);
  let n = 0;
  for (const hubId of Array.isArray(hubIds) ? hubIds : []) {
    const x = _forRecipientFact(hubId, recipientWorkspaceId);
    if (!x) continue;
    store.medusaExchanges.transaction(() => {
      if (_append(x.exchange_id, 'acknowledged', rec).recorded) n += 1;
      _closeIfSatisfied(x.exchange_id);
    });
  }
  return n;
}

/**
 * Whether an exchange row still owes a reply: open, reply-required, and not
 * yet replied. The one definition of "owed" shared by
 * {@link unansweredReplyRequiredForAck} (the Ack Gate, #1976) and the
 * Workload Completion Gate (`lib/workload.js`, #1976) — both judge the same
 * debt from different call shapes, and a predicate defined once cannot drift
 * between them.
 * @param {object|null} row - Raw exchange row, or null for "not found"
 * @returns {boolean}
 */
function isOwedReply(row) {
  return !!row && !row.terminal_at && row.reply_required === 1 && row.state !== 'replied';
}

/**
 * The Ack Gate (#1976): which of these Hub ids may NOT be marked handled yet
 * because they still owe a reply. A reply-required exchange stays open until a
 * bound reply lands — acking it only hides the debt from the inbox, it does
 * not discharge it, and that gap is how a fleet deadlocks on a reply nobody
 * sent. Only a verified project or Master caller is judged: the operator and
 * the dashboard (`operator-ui`) act on nothing this gate protects, same as
 * {@link recordRead}/{@link recordAcknowledged}.
 * @param {string[]} hubIds - Candidate Hub ids (already filtered to strings)
 * @param {string|null} recipientWorkspaceId - The acking participant's workspace
 * @param {object|null} caller - Resolved caller
 * @returns {object[]} Raw exchange rows still owing a reply, oldest first
 */
function unansweredReplyRequiredForAck(hubIds, recipientWorkspaceId, caller) {
  if (!caller || (caller.kind !== 'project' && caller.kind !== 'master')) return [];
  const out = [];
  for (const hubId of Array.isArray(hubIds) ? hubIds : []) {
    const x = _forRecipientFact(hubId, recipientWorkspaceId);
    if (!isOwedReply(x)) continue;
    out.push(x);
  }
  return out;
}

/**
 * End a tracked exchange that needs no reply once it has been acknowledged,
 * however the ack arrived: directly, or adopted from an arrival that beat the
 * Hub's answer. The close names who acknowledged first, so a dashboard close is
 * never read as the agent's. Call inside a transaction.
 * @param {string} exchangeId - Exchange id
 * @returns {object|null} The closed row, or null when nothing changed
 */
function _closeIfSatisfied(exchangeId) {
  const row = store.medusaExchanges.get(exchangeId);
  if (!row || row.tracking !== 'tracked' || row.reply_required || row.terminal_at) return null;
  const ack = store.medusaExchanges.facts(exchangeId).find((f) => f.fact === 'acknowledged');
  if (!ack) return null;
  return _append(exchangeId, 'closed', {
    code: ack.actor === 'operator-ui' ? 'acknowledged-in-dashboard' : 'acknowledged',
    actor: 'system'
  }).row;
}

/** States in which a message is still waiting to be read, so a wake is about it. */
const AWAITING_READ = Object.freeze(['stored', 'delivered', 'wake_pending', 'wake_blocked', 'wake_attempted', 'wake_not_accepted']);

/**
 * Open tracked exchanges addressed to a workspace that nobody has read yet:
 * what a wake of that workspace is about.
 * @param {string} workspaceId - Recipient workspace id
 * @returns {object[]} Raw rows
 */
function _awaitingRead(workspaceId) {
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) return [];
  return store.medusaExchanges.listOpenForRecipient(workspaceId)
    .filter((x) => AWAITING_READ.includes(x.state)
      && !store.medusaExchanges.facts(x.exchange_id).some((f) => f.fact === 'read' || f.fact === 'acknowledged'));
}

/**
 * How many messages to a workspace are still waiting to be read.
 * @param {string} workspaceId - Recipient workspace id
 * @returns {number}
 */
function pendingWakeCount(workspaceId) {
  return _awaitingRead(workspaceId).length;
}

/**
 * The newest fact of a kind, or null.
 * @param {object[]} facts - Facts, oldest first
 * @param {string} kind - Fact kind
 * @returns {object|null}
 */
function _newest(facts, kind) {
  for (let i = facts.length - 1; i >= 0; i--) if (!hostFact(facts[i]) && facts[i].fact === kind) return facts[i];
  return null;
}

/**
 * Whether an exchange has any fact of the given kinds.
 * @param {string} exchangeId - Exchange id
 * @param {string[]} kinds - Fact kinds
 * @returns {boolean}
 */
function hasFact(exchangeId, kinds) {
  return store.medusaExchanges.facts(exchangeId).some((f) => !hostFact(f) && kinds.includes(f.fact));
}

/**
 * Where an exchange's wake stands, read from its facts rather than from the
 * latest verdict: a listener reconnect or a blocked pane after an attempt
 * does not make the attempt not have happened.
 * @param {object[]} facts - The exchange's facts, oldest first
 * @returns {{attempt: (object|null), outcome: (string|null), rearmPending: boolean, readyAfterAttempt: boolean, blockedAfterAttempt: (object|null)}}
 *   `outcome` is `wake_not_accepted` or `wake_accepted` when a receipt for the
 *   newest attempt has been recorded. `readyAfterAttempt` is a persisted
 *   readiness change newer than the attempt. `blockedAfterAttempt` is the
 *   newest ineligible verdict since the attempt, if any.
 */
function wakeStanding(facts) {
  const attempt = _newest(facts, 'wake_attempted');
  const rearmed = _newest(facts, 'rearmed');
  let outcome = null;
  let readyAfterAttempt = false;
  let blockedAfterAttempt = null;
  if (attempt) {
    for (const f of facts) {
      if (hostFact(f) || f.fact_seq <= attempt.fact_seq) continue;
      if (f.fact === 'wake_not_accepted' || f.fact === 'wake_accepted') outcome = f.fact;
      if (f.fact === 'readiness_changed') readyAfterAttempt = true;
      if (f.fact === 'wake_blocked') blockedAfterAttempt = f;
    }
  }
  return {
    attempt,
    outcome,
    rearmPending: !!rearmed && (!attempt || rearmed.fact_seq > attempt.fact_seq),
    readyAfterAttempt,
    blockedAfterAttempt
  };
}

/**
 * Exchanges to a workspace whose wake was attempted and has not been settled
 * either way: no read, no receipt, no pending re-arm, no readiness change
 * since. The wake monitor keeps watching the pane for these (without injecting
 * anything) so a readiness change after the attempt can be recorded.
 * @param {string} workspaceId - Recipient workspace id
 * @returns {object[]} Raw rows
 */
function _unsettledAttempts(workspaceId) {
  return _awaitingRead(workspaceId).filter((x) => {
    const st = wakeStanding(store.medusaExchanges.facts(x.exchange_id));
    return st.attempt && !st.rearmPending && !st.outcome && !st.readyAfterAttempt;
  });
}

/**
 * Whether the wake monitor should keep watching a workspace's pane after its
 * nudge, to catch a readiness change.
 * @param {string} workspaceId - Recipient workspace id
 * @returns {boolean}
 */
function awaitingReadiness(workspaceId) {
  return _unsettledAttempts(workspaceId).length > 0;
}

/**
 * Persist a readiness change after an attempt: the gates had found the
 * session ineligible since the nudge (a busy or blocked pane, a listener
 * reconnecting, all recorded as `wake_blocked`), and now find it eligible
 * again. Recorded only where that ineligible verdict is itself on record
 * after the attempt, so the transition is durable on both sides and a restart
 * between them loses nothing. Tied to the attempt's nonce. This, or a
 * negative receipt, is what lets the watchdog re-arm; elapsed time alone never does.
 * @param {string} workspaceId - Recipient workspace id
 * @param {{at?: string}} [opts]
 * @returns {number} How many exchanges gained the fact
 */
function noteReadiness(workspaceId, opts = {}) {
  let n = 0;
  for (const x of _unsettledAttempts(workspaceId)) {
    store.medusaExchanges.transaction(() => {
      const st = wakeStanding(store.medusaExchanges.facts(x.exchange_id));
      if (!st.attempt || st.readyAfterAttempt || !st.blockedAfterAttempt) return;
      _append(x.exchange_id, 'readiness_changed', {
        code: 'ineligible-to-eligible',
        actor: 'system',
        detail: { nonce: _parseDetail(st.attempt.detail_json).nonce || null, from: st.blockedAfterAttempt.code },
        at: opts.at
      });
      n += 1;
    });
  }
  return n;
}

/**
 * Record what the wake monitor did about a workspace's unread mail, on every
 * exchange it concerned. The nudge names no message (it says "N unread"), so
 * one attempt concerns them all. A receipt concerns only the exchanges that
 * attempt reached: pass `attemptNonce` and only exchanges whose newest attempt
 * carried it are touched, so mail that arrived after the nudge is not marked
 * as having missed it. A blocked or pending verdict that has not changed since
 * the last one is not recorded again, because the monitor re-judges every few
 * seconds; every attempt is recorded, each with its own nonce.
 * @param {string} workspaceId - The workspace being woken
 * @param {'wake_pending'|'wake_blocked'|'wake_attempted'|'wake_not_accepted'|'wake_accepted'} fact - What happened
 * @param {{code?: string|null, detail?: object|null, at?: string, attemptNonce?: string}} [opts]
 * @returns {number} How many exchanges gained the fact
 */
function recordWakeForRecipient(workspaceId, fact, opts = {}) {
  if (!WAKE_FACTS.includes(fact)) throw new Error(`not a wake fact: ${fact}`);
  const code = opts.code == null ? null : _code(opts.code);
  let n = 0;
  for (const x of _awaitingRead(workspaceId)) {
    store.medusaExchanges.transaction(() => {
      const row = store.medusaExchanges.get(x.exchange_id);
      if (!row || row.terminal_at) return;
      if (opts.attemptNonce !== undefined) {
        const attempt = _newest(store.medusaExchanges.facts(x.exchange_id), 'wake_attempted');
        if (!attempt || _parseDetail(attempt.detail_json).nonce !== opts.attemptNonce) return;
      }
      const repeat = (fact === 'wake_blocked' || fact === 'wake_pending') && row.state === fact && row.wake_code === code;
      if (repeat) return;
      _append(x.exchange_id, fact, { code, actor: 'system', detail: opts.detail || null, at: opts.at });
      n += 1;
    });
  }
  return n;
}

/**
 * Note that the wake monitor considers a workspace's newest mail already
 * nudged and waiting on the agent. An exchange whose last verdict was a block
 * from before that (a listener reconnecting, a busy pane) would otherwise keep
 * showing a reason that no longer holds.
 * @param {string} workspaceId - Recipient workspace id
 * @returns {number} How many exchanges were updated
 */
function noteAwaitingRead(workspaceId) {
  let n = 0;
  for (const x of _awaitingRead(workspaceId)) {
    if (x.state !== 'wake_blocked') continue;
    const standing = wakeStanding(store.medusaExchanges.facts(x.exchange_id));
    if (!standing.attempt || standing.rearmPending) continue;
    n += recordWakeForExchange(x.exchange_id, 'wake_pending', 'awaiting-read');
  }
  return n;
}

/**
 * Append one wake verdict to one exchange, skipping an unchanged repeat.
 * @param {string} exchangeId - Exchange id
 * @param {string} fact - Wake fact
 * @param {string|null} code - Reason code
 * @returns {number} 1 when recorded, else 0
 */
function recordWakeForExchange(exchangeId, fact, code) {
  return store.medusaExchanges.transaction(() => {
    const row = store.medusaExchanges.get(exchangeId);
    if (!row || row.terminal_at || (row.state === fact && row.wake_code === code)) return 0;
    _append(exchangeId, fact, { code, actor: 'system' });
    return 1;
  });
}

/**
 * Whether the watchdog has re-armed a wake for a workspace that has not been
 * attempted since. The wake monitor asks this before treating an
 * already-nudged inbox as done. Read from the facts, so a verdict recorded
 * after the re-arm (a blocked pane) does not cancel it.
 * @param {string} workspaceId - Recipient workspace id
 * @returns {boolean}
 */
function rearmDue(workspaceId) {
  return _awaitingRead(workspaceId).some((x) => wakeStanding(store.medusaExchanges.facts(x.exchange_id)).rearmPending);
}

/**
 * What would justify re-arming an exchange's newest wake attempt, or null.
 * The one definition of a valid trigger (Architect ruling on R20 A3): a
 * negative receipt, or a persisted readiness change newer than the attempt.
 * Elapsed time is never one. Nothing qualifies once the attempt was accepted,
 * a re-arm is already pending, or the mail has been read.
 * @param {object[]} facts - The exchange's facts, oldest first
 * @returns {'not-accepted'|'readiness-changed'|null}
 */
function rearmTrigger(facts) {
  if (facts.some((f) => f.fact === 'read' || f.fact === 'acknowledged')) return null;
  const st = wakeStanding(facts);
  if (!st.attempt || st.rearmPending || st.outcome === 'wake_accepted') return null;
  if (st.outcome === 'wake_not_accepted') return 'not-accepted';
  return st.readyAfterAttempt ? 'readiness-changed' : null;
}

/**
 * Whether every message in a workspace's inbox is already the recipient's to
 * deal with, read from the durable record by the messages' own Hub ids. The
 * wake monitor asks this when its in-memory watermark has been lost (a server
 * restart), so a restart never sends a wake outside the re-arm budget.
 *
 * By identity, not by count. The Hub redelivers mail that was never marked
 * handled, so after a restart the inbox holds messages the recipient has
 * already fetched. Each message is looked up as itself. An exchange addressed
 * to this workspace owns its message when the recipient has read or
 * acknowledged it, whether or not it was ever nudged, or when it has a wake
 * attempt on record and no re-arm pending. Anything else does not: a message
 * with no id, no exchange, one neither read nor attempted (which every
 * untracked exchange the recipient has not fetched is, since wake facts are
 * recorded on tracked ones only) or one re-armed. One such message makes the
 * answer no, so new mail is never hidden behind old.
 * @param {string} workspaceId - Recipient workspace id
 * @param {Array<string|null>} hubIds - The Hub id of every message in the listener's inbox
 * @returns {boolean}
 */
function alreadyAttempted(workspaceId, hubIds) {
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) return false;
  if (!Array.isArray(hubIds) || hubIds.length === 0) return false;
  return hubIds.every((hubId) => {
    const x = _forRecipientFact(hubId, workspaceId);
    if (!x) return false;
    const facts = store.medusaExchanges.facts(x.exchange_id);
    if (facts.some((f) => f.fact === 'read' || f.fact === 'acknowledged')) return true;
    const st = wakeStanding(facts);
    return !!st.attempt && !st.rearmPending;
  });
}

/**
 * Re-arm one exchange's wake, once, if it has a valid trigger (`rearmTrigger`)
 * and is still at the expected count. Decided inside a transaction, so a duplicate tick or a
 * restart mid-backoff cannot re-arm twice. The re-arm only asks the wake
 * monitor to try again; the monitor still applies every gate before it
 * injects anything.
 * @param {string} exchangeId - Exchange id
 * @param {{expectRearmCount: number, nextEligibleAt: string, at?: string}} opts
 * @returns {object|null} The row, or null when the exchange moved on and nothing was re-armed
 */
function rearm(exchangeId, opts) {
  return store.medusaExchanges.transaction(() => {
    const row = store.medusaExchanges.get(exchangeId);
    if (!row || row.terminal_at || row.tracking !== 'tracked') return null;
    if (!AWAITING_READ.includes(row.state) || row.rearm_count !== opts.expectRearmCount) return null;
    const trigger = rearmTrigger(store.medusaExchanges.facts(exchangeId));
    if (!trigger) return null;
    return _append(exchangeId, 'rearmed', {
      code: trigger, actor: 'system', detail: { nextEligibleAt: opts.nextEligibleAt }, at: opts.at
    }).row;
  });
}

/**
 * Record a watchdog escalation fact (aged, escalation_*, operator_alerted), and
 * say whether this call is the one that recorded it.
 *
 * A rung fact is once-only, so a second pass, a concurrent pass and a restart
 * all find it taken and get `recorded: false`. Anything that must happen
 * exactly once with the fact, such as the operator's activity row, goes in
 * `onRecorded`: it runs inside the same transaction, only for the call that
 * recorded the fact, and if it throws the fact is not recorded either, so the
 * next pass tries the pair again. A fact is never left without its side
 * effect, and the side effect never runs twice.
 *
 * @param {string} exchangeId - Exchange id
 * @param {string} fact - Fact kind
 * @param {{code?: string|null, detail?: object|null, onRecorded?: (row: object) => void}} [opts]
 * @returns {{row: object, recorded: boolean}}
 */
function recordEscalationFactOnce(exchangeId, fact, opts = {}) {
  const allowed = ['aged', 'escalated', 'escalation_queued', 'escalation_accepted', 'escalation_failed', 'escalation_undeliverable', 'operator_alerted'];
  if (!allowed.includes(fact)) throw new Error(`not an escalation fact: ${fact}`);
  return store.medusaExchanges.transaction(() => {
    _mustGet(exchangeId);
    const result = _append(exchangeId, fact, { code: opts.code == null ? null : _code(opts.code), actor: 'system', detail: opts.detail || null });
    if (result.recorded && typeof opts.onRecorded === 'function') opts.onRecorded(result.row);
    return result;
  });
}

/**
 * Record a watchdog escalation fact (aged, escalation_*, operator_alerted).
 * @param {string} exchangeId - Exchange id
 * @param {string} fact - Fact kind
 * @param {{code?: string|null, detail?: object|null}} [opts]
 * @returns {object} The exchange row
 */
function recordEscalationFact(exchangeId, fact, opts = {}) {
  return recordEscalationFactOnce(exchangeId, fact, { code: opts.code, detail: opts.detail }).row;
}

/**
 * Whether an exchange was sent by the Project Master: a session send with no
 * sending project, from the Master's listener key, and not TangleClaw's own.
 * @param {object} row - Exchange row
 * @returns {boolean}
 */
function _isMasterSend(row) {
  return row.origin === 'send' && row.sender_project_id == null
    && row.sender_session_id === require('./master').MASTER_MEDUSA_KEY && !isSystemOrigin(row);
}

/**
 * Close an exchange. Only the original sender may close it: a verified launch
 * of the sending project, or a verified Master launch for what the Master sent.
 * The operator may close any.
 * @param {string} exchangeId - Exchange id
 * @param {object} caller - Resolved caller (`kind: 'master'` only from a verified Master launch)
 * @returns {object} The exchange row
 * @throws {ExchangeError} 403 for anyone else, 409 when another outcome already ended it
 */
function close(exchangeId, caller) {
  const row = _mustGet(exchangeId);
  if (caller && caller.kind === 'master') {
    if (!_isMasterSend(row)) {
      throw new ExchangeError(403, 'NOT_INITIATOR', 'Only the sender of a message can close its exchange; Admin-PM did not send this one.');
    }
  } else if (!_isOperator(caller)) {
    if (!caller || caller.kind !== 'project') {
      throw new ExchangeError(403, 'EXCHANGE_BINDING_REQUIRED', 'Closing an exchange must come from a verified session launch or the operator.');
    }
    if (!_isBoundLaunchOf(caller, row.sender_project_id)) {
      throw new ExchangeError(403, 'NOT_INITIATOR', 'Only the sender of a message can close its exchange.');
    }
  }
  const rec = _recordedAs(caller);
  return _terminal(exchangeId, 'closed', { code: 'initiator-closed', actor: rec.actor, proof: rec.proof });
}

/**
 * Whether an exchange was sent by TangleClaw itself, not by a session: a send
 * recorded with verified system provenance and no sending project.
 *
 * This alone gives a send no special treatment: see {@link systemOwnerOf}.
 * @param {object|null} row - Exchange row
 * @returns {boolean}
 */
function isSystemOrigin(row) {
  return !!row && row.origin === 'send' && row.sender_proof === 'system' && Boolean(row.sender_verified) && row.sender_project_id == null;
}

/** The TangleClaw components that own the sends they make: listener key to what proves a send is theirs. */
const _systemOwners = new Map();

/**
 * Declare a TangleClaw component that owns the exchanges it sends: for its
 * normal-priority mail it, and not the watchdog, decides what happens when one
 * goes unread or unanswered, and it closes them itself. A component says so for itself, once, when it
 * loads. Nothing is owned by a component that has not declared it, so a
 * system send from anywhere else is watched like any other message.
 * @param {string} sessionKey - The component's listener key; a name, never a session number
 * @param {{requestIdPrefix: string}} proof - What every request id the component sends begins with
 * @returns {void}
 * @throws {Error} When the key is a session's or the prefix is empty
 */
function declareSystemOwner(sessionKey, proof) {
  const prefix = proof && typeof proof.requestIdPrefix === 'string' ? proof.requestIdPrefix : '';
  if (typeof sessionKey !== 'string' || !sessionKey || /^\d+$/.test(sessionKey) || !prefix) {
    throw new Error('a system owner is a named component with a request id prefix');
  }
  _systemOwners.set(sessionKey, Object.freeze({ requestIdPrefix: prefix }));
}

/**
 * The declared component a request id is kept for, if it begins with one's
 * prefix. A component finds its own sends again by request id, so nobody else
 * may make an exchange under an id that component would make.
 * @param {string} requestId - A send's request id
 * @returns {string|null} The owner's listener key
 */
function reservedOwnerOf(requestId) {
  if (typeof requestId !== 'string') return null;
  for (const [key, owner] of _systemOwners) {
    if (requestId.startsWith(owner.requestIdPrefix)) return key;
  }
  return null;
}

/**
 * The declared component that owns an exchange, if one does. Three things
 * together: the send has verified system provenance and no project, its
 * sender is that component's listener, and its request id is one that
 * component makes.
 * @param {object|null} row - Exchange row
 * @returns {string|null} The owner's listener key
 */
function systemOwnerOf(row) {
  if (!isSystemOrigin(row) || typeof row.sender_session_id !== 'string') return null;
  const owner = _systemOwners.get(row.sender_session_id);
  if (!owner || typeof row.request_id !== 'string' || !row.request_id.startsWith(owner.requestIdPrefix)) return null;
  return row.sender_session_id;
}

/**
 * Close an exchange TangleClaw itself sent, by the component that sent it.
 *
 * In-process only: no route reaches this, and {@link close} is unchanged, so
 * who may close an exchange over HTTP is exactly who could before. It closes
 * only a send a declared component owns ({@link systemOwnerOf}), and only for
 * that component. A project's exchange is never closed here, whatever calls
 * it, and one system component cannot close another's.
 *
 * The row and every fact stay. A closed send is still found by its Hub id, so
 * a reply to it still binds to it.
 * @param {string} exchangeId - Exchange id
 * @param {{kind: string, sessionKey: string}} owner - The sending component: `kind` is `system`, `sessionKey` its listener's key
 * @returns {object} The exchange row
 * @throws {ExchangeError} 403 when the caller is not that send's system owner, 409 when another outcome already ended it
 */
function closeAsSystemOwner(exchangeId, owner) {
  const row = _mustGet(exchangeId);
  const key = owner && typeof owner.sessionKey === 'string' ? owner.sessionKey : '';
  // A numeric key is a project session's. A system listener's key is a name.
  if (!owner || owner.kind !== 'system' || !key || /^\d+$/.test(key)) {
    throw new ExchangeError(403, 'SYSTEM_OWNER_REQUIRED', 'Only the TangleClaw component that sent a message can close it this way.');
  }
  if (systemOwnerOf(row) !== key) {
    throw new ExchangeError(403, 'NOT_SYSTEM_OWNER', 'That exchange was not sent by this component.');
  }
  return _terminal(exchangeId, 'closed', { code: 'system-owner-closed', actor: 'system', proof: 'system', detail: { owner: key } });
}

/**
 * The open exchanges a system component sent, oldest first.
 * @param {string} sessionKey - The component's listener key
 * @returns {object[]} Raw rows
 */
function openSystemOwned(sessionKey) {
  if (typeof sessionKey !== 'string' || !sessionKey || /^\d+$/.test(sessionKey)) return [];
  return store.getDb().prepare(
    "SELECT * FROM medusa_exchanges WHERE origin = 'send' AND sender_session_id = ? AND sender_proof = 'system' "
    + 'AND sender_project_id IS NULL AND terminal_at IS NULL ORDER BY created_at, exchange_id'
  ).all(sessionKey).filter((row) => systemOwnerOf(row) === sessionKey);
}

/**
 * Retract a message nobody has read yet. The row and every fact stay: a
 * retraction is a tombstone, never a deletion. Only ordinary correspondence
 * can be retracted; a control notice has no exchange and is refused. The
 * route and UI for this belong to #1873; the rules live here so the watchdog
 * already treats a retraction as final.
 * @param {string} hubId - Hub message id of the send to retract
 * @param {object} caller - Resolved caller: the verified sender (`kind: 'master'` only for
 *   what the Master sent), or the operator
 * @param {{reason: string, replacementHubId?: (string|null)}} opts
 * @returns {object} The exchange row
 * @throws {ExchangeError} 403, 404, `409 NOT_RETRACTABLE` or `409 CONTROL_NOT_RETRACTABLE`
 */
function retract(hubId, caller, opts = {}) {
  if (typeof hubId === 'string' && store.control.getReceiptByNotice(hubId)) {
    throw new ExchangeError(409, 'CONTROL_NOT_RETRACTABLE',
      'That is a HOLD, STOP or RELEASE notice. Control can only be changed by a newer control command.');
  }
  const row = typeof hubId === 'string' && HUB_ID_RE.test(hubId) ? store.medusaExchanges.getByHubId(hubId, 'send') : null;
  if (!row) throw new ExchangeError(404, 'EXCHANGE_NOT_FOUND', 'No message you sent has that id');
  if (!RETRACT_REASONS.includes(opts.reason)) {
    throw new ExchangeError(400, 'REASON_INVALID', `reason must be one of: ${RETRACT_REASONS.join(', ')}`);
  }
  const replacement = opts.replacementHubId == null ? null : opts.replacementHubId;
  if (replacement !== null && (typeof replacement !== 'string' || !HUB_ID_RE.test(replacement))) {
    throw new ExchangeError(400, 'EXCHANGE_MALFORMED', 'replacementHubId must be a Medusa message id');
  }
  if (caller && caller.kind === 'master') {
    if (!_isMasterSend(row)) {
      throw new ExchangeError(403, 'NOT_INITIATOR', 'Only the sender of a message can retract it; Admin-PM did not send this one.');
    }
  } else if (!_isOperator(caller) && !_isBoundLaunchOf(caller, row.sender_project_id)) {
    throw new ExchangeError(403, 'NOT_INITIATOR', 'Only the sender of a message can retract it.');
  }
  const rec = _recordedAs(caller);
  return _terminal(row.exchange_id, 'retracted', {
    code: opts.reason, actor: rec.actor, proof: rec.proof, detail: replacement ? { replacementHubId: replacement } : null,
    guard: (current) => RETRACTABLE_STATES.includes(current.state)
      && !store.medusaExchanges.facts(current.exchange_id).some((f) => f.fact === 'read' || f.fact === 'acknowledged' || f.fact === 'replied'),
    refusal: (current) => new ExchangeError(409, 'NOT_RETRACTABLE',
      'That message has already been read or answered. Send a correction instead.', { state: current.state })
  });
}

/**
 * End every open exchange addressed to a workspace that has been retired for
 * good (its session ended and its id was forgotten). The Hub will never
 * deliver to that id again, so waiting would be silence. Exchanges already
 * answered are left for their initiator to close.
 * @param {string} workspaceId - Retired recipient workspace id
 * @returns {object[]} The exchanges this ended
 */
function markRecipientRetired(workspaceId) {
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) return [];
  const ended = [];
  for (const x of store.medusaExchanges.listOpenForRecipient(workspaceId)) {
    // An answered exchange is waiting on its initiator, not its recipient:
    // the recipient leaving changes nothing about it.
    if (x.state === 'replied') continue;
    try {
      ended.push(_terminal(x.exchange_id, 'recipient_retired', { code: 'workspace-retired', actor: 'system' }));
    } catch (err) {
      if (!(err instanceof ExchangeError && err.code === 'EXCHANGE_TERMINAL')) throw err;
    }
  }
  return ended;
}

/**
 * A guarded terminal transition: decided inside one transaction, so of two
 * racing outcomes exactly one is recorded and the other learns the winner.
 * Repeating the same outcome returns the exchange unchanged.
 * @param {string} exchangeId - Exchange id
 * @param {string} fact - A terminal fact
 * @param {{code?: string|null, actor?: string|null, proof?: string|null, detail?: object|null, guard?: Function, refusal?: Function}} opts
 * @returns {object} The exchange row
 * @throws {ExchangeError} `409 EXCHANGE_TERMINAL` when a different outcome already won
 */
function _terminal(exchangeId, fact, opts) {
  const row = store.medusaExchanges.transaction(() => {
    const current = _mustGet(exchangeId);
    const wanted = TERMINAL_FACTS[fact];
    if (current.terminal_at) {
      if (current.state === wanted) return current;
      if (opts.refusal) throw opts.refusal(current);
      throw new ExchangeError(409, 'EXCHANGE_TERMINAL', `That exchange already ended as ${current.state}.`,
        { state: current.state, code: current.terminal_code });
    }
    if (opts.guard && !opts.guard(current)) throw opts.refusal(current);
    return _append(exchangeId, fact, opts).row;
  });
  _pruneExchangesBestEffort(row.recipient_project_id, 'a terminal transition', row.exchange_id);
  return row;
}

/**
 * The exchange row, or a 404.
 * @param {string} exchangeId - Exchange id
 * @returns {object}
 */
function _mustGet(exchangeId) {
  const row = typeof exchangeId === 'string' ? store.medusaExchanges.get(exchangeId) : null;
  if (!row) throw new ExchangeError(404, 'EXCHANGE_NOT_FOUND', 'No such exchange');
  return row;
}

/**
 * Bound a code to the stored form, or null.
 * @param {*} code - Candidate code
 * @returns {string|null}
 */
function _code(code) {
  return typeof code === 'string' && CODE_RE.test(code) ? code : null;
}

/**
 * Recompute an exchange's projection from its facts without writing it.
 * @param {string} exchangeId - Exchange id
 * @returns {object} Projection columns
 */
function replay(exchangeId) {
  const row = _mustGet(exchangeId);
  return project(row, store.medusaExchanges.facts(exchangeId));
}

/**
 * Multi-bucket retention for terminal/untracked `medusa_exchanges` rows, plus
 * fact compaction for the ones retained (#1879, Architect Ruling A485-1879).
 * Self-contained: 0 edits to `lib/store.js`; only the `medusa_exchange_facts`
 * delete trigger's shape is `lib/store/_schema.js`'s (v73→v74).
 *
 * Three disjoint buckets, over exactly the rows that trigger allows deleting
 * (a row whose exchange is open — `terminal_at IS NULL` and not
 * `'untracked'` — is never a candidate here, matching the trigger's own
 * gate, so an in-flight conversation is never touched regardless of age):
 *
 * - **untracked** (`state = 'untracked'`): a Hub arrival from a sender this
 *   host never tracked, or a fire-and-forget untracked send. No project to
 *   partition by — many arrive with no resolved sender — so the rank is
 *   global. Kept only while both younger than `untrackedMaxAgeMs` AND
 *   ranked within the `untrackedMaxRows` newest.
 * - **closed** (`state IN ('closed','recipient_retired')` AND
 *   `esc_level = 'none'`): an ordinary terminal outcome that never
 *   escalated. Kept only while both younger than `closedMaxAgeMs` AND
 *   ranked within the `closedMaxPerProject` newest per `recipient_project_id`.
 * - **tombstone** (`state IN ('retracted','undeliverable')`, or ANY
 *   terminal row that did escalate, `esc_level != 'none'`, even one whose
 *   base state is `closed`/`recipient_retired`): the record worth keeping
 *   longest. Kept only while both younger than `tombstoneMaxAgeMs` AND
 *   ranked within the `tombstoneMaxPerProject` newest per
 *   `recipient_project_id`.
 *
 * A row failing either its bucket's age cap or its rank cap is deleted —
 * facts first, then the exchange row, inside one `SAVEPOINT`.
 */
const EXCHANGE_RETENTION = Object.freeze({
  untrackedMaxAgeMs: 7 * 86400000,
  untrackedMaxRows: 500,
  closedMaxAgeMs: 14 * 86400000,
  closedMaxPerProject: 200,
  tombstoneMaxAgeMs: 90 * 86400000,
  tombstoneMaxPerProject: 200,
  compactFactsOverCount: 10
});

/** The active retention quotas; overridable for tests via {@link _setRetention}. */
let _retention = { ...EXCHANGE_RETENTION };

/**
 * Override {@link EXCHANGE_RETENTION}'s quotas for a test. Call with no
 * overrides (or `{}`) to reset to the defaults.
 * @param {{untrackedMaxAgeMs?: number, untrackedMaxRows?: number, closedMaxAgeMs?: number,
 *   closedMaxPerProject?: number, tombstoneMaxAgeMs?: number, tombstoneMaxPerProject?: number,
 *   compactFactsOverCount?: number}} [overrides] - Fields to replace
 * @returns {void}
 */
function _setRetention(overrides = {}) {
  _retention = { ...EXCHANGE_RETENTION, ...overrides };
}

/**
 * A `recipient_project_id` scope, as a SQL fragment plus its bound params.
 * Undefined means every project (used by a full sweep); `null` scopes to
 * rows with no resolved project (mail to the Master).
 * @param {number|null|undefined} recipientProjectId
 * @returns {{sql: string, params: Array}}
 */
function _projectScope(recipientProjectId) {
  if (recipientProjectId === undefined) return { sql: '', params: [] };
  return recipientProjectId === null
    ? { sql: ' AND recipient_project_id IS NULL', params: [] }
    : { sql: ' AND recipient_project_id = ?', params: [recipientProjectId] };
}

/**
 * Candidate `exchange_id`s of one retention bucket: a row that fails its
 * bucket's age cap (older than `ageCutoffIso`) OR its rank cap (ranked
 * beyond `maxRank` newest-first within `partition`, or globally when
 * `partition` is `null`).
 * @param {object} db - An open database handle
 * @param {{where: string, params: Array, orderColumn: string, partition: (string|null),
 *   ageCutoffIso: string, maxRank: number}} spec
 * @returns {string[]}
 */
function _rankedCandidates(db, { where, params, orderColumn, partition, ageCutoffIso, maxRank }) {
  const partitionSql = partition ? `PARTITION BY ${partition} ` : '';
  const rows = db.prepare(`
    SELECT exchange_id, ${orderColumn} AS rank_at,
           ROW_NUMBER() OVER (${partitionSql}ORDER BY ${orderColumn} DESC, exchange_id DESC) AS rnk
      FROM medusa_exchanges
     WHERE ${where}
  `).all(...params);
  return rows.filter((r) => r.rank_at < ageCutoffIso || r.rnk > maxRank).map((r) => r.exchange_id);
}

/**
 * The most `exchange_id`s one `_deleteExchanges` chunk binds into a single
 * `IN (...)` statement. These tables had no retention before #1879, so the
 * very first sweep on a long-running, never-pruned install can find a
 * backlog far larger than any one bucket's steady-state cap — chunking
 * keeps every statement well under SQLite's bound-parameter limit
 * regardless of how large that one-time backlog is.
 */
const DELETE_BATCH_SIZE = 500;

/**
 * Delete a batch of exchanges and their facts, facts first — the retention
 * trigger only allows a terminal/untracked exchange's facts to go, and only
 * while its parent row still exists. In chunks of {@link DELETE_BATCH_SIZE}
 * (an unbounded backlog would otherwise bind one parameter per id into a
 * single statement), all inside one {@link _withSavepoint} (`lib/store/_db.js`,
 * the same primitive `lib/store.js`'s own callers use, rather than a second
 * hand-rolled SAVEPOINT/ROLLBACK pair) so a failure partway through rolls
 * back every chunk already applied, not just the one that failed.
 * @param {object} db - An open database handle
 * @param {string[]} ids - `exchange_id`s to delete
 * @returns {void}
 */
function _deleteExchanges(db, ids) {
  if (!ids.length) return;
  _withSavepoint(() => {
    for (let i = 0; i < ids.length; i += DELETE_BATCH_SIZE) {
      const chunk = ids.slice(i, i + DELETE_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      db.prepare(`DELETE FROM medusa_exchange_facts WHERE exchange_id IN (${placeholders})`).run(...chunk);
      db.prepare(`DELETE FROM medusa_exchanges WHERE exchange_id IN (${placeholders})`).run(...chunk);
    }
  });
}

/**
 * Host facts do not count toward this limit and survive until full pruning.
 * Compact a retained terminal exchange's intermediate wake-ladder facts
 * (#1879): for an exchange with more than `compactFactsOverCount` facts,
 * drop every {@link WAKE_FACTS} fact except its first fact, its last fact,
 * and the most recent wake fact — an exchange rearmed several times
 * otherwise carries one `wake_pending`/`wake_attempted`/`wake_accepted`
 * trio per rearm forever. Escalation and retraction facts are never
 * touched; this only thins the wake ladder's own repeated intermediate
 * rungs. Idempotent: after the first pass at most one wake fact remains, so
 * a later pass deletes nothing.
 * @param {object} db - An open database handle
 * @param {string} exchangeId - A TERMINAL exchange's id (the trigger refuses
 *   this delete for an open exchange)
 * @returns {void}
 */
function _compactWakeFacts(db, exchangeId) {
  const facts = db.prepare(
    'SELECT fact_seq, fact, proof FROM medusa_exchange_facts WHERE exchange_id = ? ORDER BY fact_seq'
  ).all(exchangeId).filter((f) => !hostFact(f));
  if (facts.length <= _retention.compactFactsOverCount) return;
  const first = facts[0].fact_seq;
  const last = facts[facts.length - 1].fact_seq;
  const wakeSeqs = facts.filter((f) => WAKE_FACTS.includes(f.fact)).map((f) => f.fact_seq);
  if (wakeSeqs.length === 0) return;
  // Not Math.max(...wakeSeqs): spreading an unbounded array into a call's
  // argument list has its own engine limit, separate from (and reachable
  // before) the DELETE below's bound-parameter one -- a pre-#1879 exchange
  // rearmed an extreme number of times before this feature shipped could
  // still hit it. A plain loop has no such ceiling.
  let mostRecentWake = wakeSeqs[0];
  for (const seq of wakeSeqs) if (seq > mostRecentWake) mostRecentWake = seq;
  const drop = wakeSeqs.filter((seq) => seq !== first && seq !== last && seq !== mostRecentWake);
  if (drop.length === 0) return;
  for (let i = 0; i < drop.length; i += DELETE_BATCH_SIZE) {
    const chunk = drop.slice(i, i + DELETE_BATCH_SIZE);
    db.prepare(`DELETE FROM medusa_exchange_facts WHERE fact_seq IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
  }
}

/**
 * Run the full retention sweep: prune every bucket past its cap, then (when
 * named) compact one retained terminal exchange's facts. Best-effort by
 * design: called opportunistically after a transition that can grow one of
 * the pruned buckets (a terminal transition, or a new untracked row), never
 * inside that transition's own transaction. Callers swallow its errors
 * (logged, non-fatal) rather than let a prune failure undo a write that
 * already succeeded.
 * @param {number|null} [recipientProjectId] - Scope the `closed`/`tombstone`
 *   buckets to one recipient project; omit to sweep every project. The
 *   `untracked` bucket has no project to scope by and is always swept in full.
 * @param {string} [compactExchangeId] - The one exchange whose facts to
 *   compact (the exchange that just transitioned) — never every retained
 *   terminal row in scope; a row's fact count never changes between its own
 *   transitions, so there is nothing new to compact on any other row.
 * @returns {void}
 */
function pruneExchangeHistory(recipientProjectId, compactExchangeId) {
  const db = store.getDb();
  if (!db) return;
  const nowMs = _internal.now().getTime();
  const untrackedCutoff = new Date(nowMs - _retention.untrackedMaxAgeMs).toISOString();
  const closedCutoff = new Date(nowMs - _retention.closedMaxAgeMs).toISOString();
  const tombstoneCutoff = new Date(nowMs - _retention.tombstoneMaxAgeMs).toISOString();
  const scope = _projectScope(recipientProjectId);

  const untracked = _rankedCandidates(db, {
    where: "state = 'untracked'", params: [], orderColumn: 'created_at', partition: null,
    ageCutoffIso: untrackedCutoff, maxRank: _retention.untrackedMaxRows
  });
  const closed = _rankedCandidates(db, {
    where: `state IN ('closed','recipient_retired') AND esc_level = 'none'${scope.sql}`, params: scope.params,
    orderColumn: 'terminal_at', partition: 'recipient_project_id',
    ageCutoffIso: closedCutoff, maxRank: _retention.closedMaxPerProject
  });
  const tombstone = _rankedCandidates(db, {
    where: `terminal_at IS NOT NULL AND (state IN ('retracted','undeliverable') OR esc_level != 'none')${scope.sql}`,
    params: scope.params, orderColumn: 'terminal_at', partition: 'recipient_project_id',
    ageCutoffIso: tombstoneCutoff, maxRank: _retention.tombstoneMaxPerProject
  });

  _deleteExchanges(db, [...untracked, ...closed, ...tombstone]);

  // Compaction only ever has new work on the ONE exchange that just went
  // terminal — a retained exchange's fact count never changes on its own
  // between transitions, so re-walking every other retained terminal row in
  // scope on every call (as an earlier version of this function did) is
  // pure repeated work: `markRecipientRetired` alone turns N open exchanges
  // into N full rescans of the same already-settled rows.
  if (compactExchangeId) _compactWakeFacts(db, compactExchangeId);
}

/**
 * {@link pruneExchangeHistory}, swallowing and logging any failure — never
 * let a best-effort prune undo or mask the write that just succeeded.
 * @param {number|null} recipientProjectId - Forwarded to {@link pruneExchangeHistory}
 * @param {string} context - A short label for the log line (which call site)
 * @param {string} [compactExchangeId] - Forwarded to {@link pruneExchangeHistory}
 * @returns {void}
 */
function _pruneExchangesBestEffort(recipientProjectId, context, compactExchangeId) {
  try {
    pruneExchangeHistory(recipientProjectId, compactExchangeId);
  } catch (err) {
    log.warn(`medusa exchange retention prune failed after ${context}`, { error: err.message });
  }
}

/**
 * The public view of an exchange: ids, metadata, state and outcome. Never the
 * message body, which only the Hub holds.
 * @param {object} row - Exchange row
 * @returns {object}
 */
function view(row) {
  const satisfied = row.state === 'replied' && row.reply_required === 1;
  return {
    exchangeId: row.exchange_id,
    hubId: row.hub_id,
    tracking: row.tracking,
    priority: row.priority,
    replyRequired: row.reply_required === 1,
    reason: row.reason_code,
    state: row.state,
    label: satisfied ? 'satisfied, awaiting initiator close' : row.state.replace(/_/g, ' '),
    wakeCode: row.wake_code,
    escalation: row.esc_level,
    sender: { projectId: row.sender_project_id, workspaceId: row.sender_workspace_id, verified: row.sender_verified === 1 },
    recipient: { projectId: row.recipient_project_id, workspaceId: row.recipient_workspace_id },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ended: row.terminal_at ? { at: row.terminal_at, by: row.terminal_by, code: row.terminal_code, replacementHubId: row.replacement_hub_id } : null
  };
}

module.exports = {
  PRIORITIES,
  REASON_CODES,
  RETRACT_REASONS,
  TERMINAL_STATES,
  MIN_ESCALATE_AFTER_MS,
  DEFAULT_FIRST_ESCALATION_MS,
  EXCHANGE_WAKE_REASONS,
  wakeReasonForCode,
  MAX_OPEN_BLOCKING_PER_SENDER,
  ExchangeError,
  validateSendMeta,
  project,
  createSendIntent,
  bindHubId,
  markSendUnknown,
  markSendRefused,
  recordedSenders,
  recordArrival,
  recordRead,
  recordAcknowledged,
  isOwedReply,
  unansweredReplyRequiredForAck,
  recordWakeForRecipient,
  checkHostState,
  claimCheckHost,
  recordCheckHost,
  noteAwaitingRead,
  awaitingReadiness,
  noteReadiness,
  pendingWakeCount,
  rearmDue,
  rearm,
  wakeStanding,
  rearmTrigger,
  alreadyAttempted,
  hasFact,
  recordEscalationFact,
  recordEscalationFactOnce,
  close,
  isSystemOrigin,
  declareSystemOwner,
  systemOwnerOf,
  reservedOwnerOf,
  closeAsSystemOwner,
  openSystemOwned,
  retract,
  markRecipientRetired,
  replay,
  view,
  _setRetention,
  pruneExchangeHistory,
  _internal
};
