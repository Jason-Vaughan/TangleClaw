'use strict';

/**
 * Gather a lane's inputs and compose its workload verdict (#1912, ADR 0020
 * §4, §6, §10). The one place that reads the store, the activity observer and
 * the wrap registries for workload; `lib/workload-compose.js` decides.
 *
 * Nothing here captures a pane or runs tmux. The engine block comes from the
 * observer's in-memory cache, so a fleet read costs SQLite reads and nothing
 * more (ADR 0020 §10).
 *
 * It is also the one reader of the workload nudge record for display (#2262):
 * a lane whose stale receipt was nudged or escalated carries a `nudge` block.
 *
 * @module lib/workload-fleet
 */

const store = require('./store');
const workload = require('./workload');
const compose = require('./workload-compose');
const bridgeNotify = require('./bridge-notify');
const fleetWorkloadView = require('./fleet-workload-view');
const coordinatorRotation = require('./coordinator-rotation');
const workloadNudge = require('./workload-nudge');
const projectConfig = require('./project-config');
const medusaRegistry = require('./medusa-registry');
const { createLogger } = require('./logger');

const log = createLogger('workload-fleet');

/**
 * The default wrap lookups, required lazily: both registries pull in session
 * machinery that must not load before the store is initialized.
 * @returns {{wrapRun: function(string): object}}
 */
function defaultWrapDeps() {
  return {
    wrapRun: (projectName) => require('./wrap-run-registry').get(projectName)
  };
}

/**
 * The control events that bear on a receipt: those of the receipt's
 * assignment and of the lane's current open assignment.
 * @param {string|null} receiptAssignmentId - The assignment stamped on the receipt
 * @param {object|null} open - The project's open assignment row
 * @returns {Array<{kind: string, createdAt: string}>}
 */
function _controlEvents(receiptAssignmentId, open) {
  const ids = new Set();
  if (receiptAssignmentId) ids.add(receiptAssignmentId);
  if (open) ids.add(open.assignment_id);
  const out = [];
  for (const id of ids) {
    for (const ev of store.control.listEvents(id)) out.push({ kind: ev.kind, createdAt: ev.created_at });
  }
  return out;
}

/**
 * Seconds from a stored time to now, never negative; null for an unreadable time.
 * @param {string|null} ts - A stored timestamp
 * @param {number} nowMs - Clock
 * @returns {number|null}
 */
function _secondsSince(ts, nowMs) {
  const at = compose.parseTime(ts);
  return Number.isFinite(at) ? Math.max(0, Math.round((nowMs - at) / 1000)) : null;
}

/**
 * What the nudge monitor has done about a lane's newest receipt and the lane
 * has not answered (#2262), or null: the nudge, the escalation, or both.
 *
 * Only a stale receipt is asked about: a current one is either a receipt that
 * was never nudged or the answer to a nudge of an older one, and in both cases
 * there is nothing unanswered to show.
 *
 * A lane escalated without a nudge carries `nudgedAt: null` and the reason in
 * `notNudgedReason`. An escalation with nobody to send to is on the operator
 * route: `escalationRoute: 'operator'`, `escalatedTo: null`. Whether the
 * operator was then told is not in that record: `operatorNotice` is the state
 * of the bridge notice raised for it (`ready`, `blocked`, `delivered` or
 * `dropped`), or null when there is none, as when the bridge is off. It is
 * null on every other lane too.
 * @param {object|null} row - The lane's newest receipt row
 * @param {string} provenance - The receipt block's provenance
 * @param {number} nowMs - Clock
 * @returns {{nudgedAt: (string|null), receiptSeq: number, ageSeconds: (number|null),
 *   notNudgedReason: (string|null), escalatedAt: (string|null), escalatedAgeSeconds: (number|null),
 *   escalationRoute: (string|null), escalatedTo: (string|null), operatorNotice: (string|null)}|null}
 */
function _nudgeBlock(row, provenance, nowMs) {
  if (!row || provenance !== 'stale' || !Number.isInteger(row.receipt_id)) return null;
  const facts = store.workloadNudgeFacts.listForReceipt(row.receipt_id);
  const nudged = facts.find((f) => f.kind === 'nudged');
  const escalations = facts.filter((f) => f.kind === 'escalated');
  // A coordinator who was told outranks the operator-route record of the same silence.
  const escalated = escalations.find((f) => f.route === 'coordinator') || escalations[0];
  if (!nudged && !escalated) return null;
  const notNudged = nudged ? null : facts.find((f) => f.kind === 'not-nudged');
  const coordinator = escalated && Number.isInteger(escalated.target_project_id) ? store.projects.get(escalated.target_project_id) : null;
  return {
    nudgedAt: nudged ? nudged.created_at : null,
    receiptSeq: row.seq,
    ageSeconds: nudged ? _secondsSince(nudged.created_at, nowMs) : null,
    notNudgedReason: notNudged ? notNudged.code : null,
    escalatedAt: escalated ? escalated.created_at : null,
    escalatedAgeSeconds: escalated ? _secondsSince(escalated.created_at, nowMs) : null,
    escalationRoute: escalated ? escalated.route : null,
    escalatedTo: coordinator ? coordinator.name : null,
    operatorNotice: escalated && escalated.route === 'operator' ? bridgeNotify.laneSilentNotice(escalated.fact_id) : null
  };
}

/**
 * This lane's #3604 item-4 reconciliation disposition, or null when there is
 * no receipt to reconcile, or when gathering what the disposition needs
 * throws (the same fail-safe-to-"nothing shown" choice
 * `lib/coordinator-rotation.js#isRefreshFenced` already makes for the
 * sibling `refreshFenced` field -- a display field must not take the whole
 * lane composition down with it). Gathers what
 * `lib/workload-nudge.js#classifyReconciliation` needs -- whether this
 * exact receipt was ever escalated and to whom, who else would own it
 * otherwise, and whether it still owes a Medusa exchange -- and hands the
 * actual decision to that one function, so the fleet view and the nudge
 * monitor never derive two different answers for the same lane. Read only
 * when a receipt exists: a lane with nothing reported yet has nothing for
 * these lookups to add.
 * @param {object} session - A session (`id`, `projectId`, `status`)
 * @param {object} row - The receipt's raw row
 * @param {object} receipt - `workload.toView(row)`
 * @param {object} composed - From `compose.composeLane`
 * @returns {{code: string, owner: (string|null), nextAction: string}|null}
 */
function _reconciliation(session, row, receipt, composed) {
  try {
    const facts = store.workloadNudgeFacts.listForReceipt(row.receipt_id);
    const escalated = facts.some((f) => f.kind === 'escalated');
    // The coordinator this receipt's silence was actually escalated to, when
    // there was one, outranks the project's current config: config may have
    // changed since, and the group-fallback `_coordinator` used at escalation
    // time is not necessarily what it would resolve to again right now.
    const escalatedFact = facts.find((f) => f.kind === 'escalated' && f.route === 'coordinator');
    const escalatedTo = escalatedFact && Number.isInteger(escalatedFact.target_project_id)
      ? store.projects.get(escalatedFact.target_project_id) : null;
    const held = composed.availability === compose.AVAILABILITY.HELD || composed.availability === compose.AVAILABILITY.STOPPED;
    const project = store.projects.get(session.projectId);
    const configuredOwner = project
      ? workloadNudge.resolveOwnerName(project, projectConfig.resolveWorkloadNudge(store.projectConfig.load(project.path)))
      : null;
    const owner = (escalatedTo && escalatedTo.name) || configuredOwner;
    const workspaceId = project ? medusaRegistry.getWorkspaceId(project.path, session.id) : null;
    const hasOpenExchange = store.medusaExchanges.listOpenForSenderSession(session.id).length > 0
      || (workspaceId ? store.medusaExchanges.listOpenForRecipient(workspaceId, { hubBoundOnly: true }).length > 0 : false);
    return workloadNudge.classifyReconciliation({
      receipt, sessionActive: session.status === store.SESSION_STATUS.ACTIVE, escalated, held, hasOpenExchange, owner
    });
  // prawduct:allow prawduct/broad-except -- a display field's lookups must not take the whole lane composition down with them; show nothing rather than throw
  } catch (err) {
    log.warn('Could not determine the #3604 reconciliation disposition for display; showing none', { sessionId: session.id, projectId: session.projectId, error: err.message });
    return null;
  }
}

/**
 * Compose one live project session's lane.
 * @param {object} session - A session (`id`, `projectId`, `status`)
 * @param {object} opts - Dependencies
 * @param {{get: function(number, number=): object}} opts.observer - The activity observer
 * @param {string|null} opts.projectName - The session's project name (for the wrap lookups)
 * @param {number} [opts.nowMs] - Clock
 * @param {object} [opts.wrap] - Wrap lookups (see {@link defaultWrapDeps})
 * @returns {{engine: object, workload: object, composed: object, nudge: (object|null), refreshFenced: boolean,
 *   reconciliation: (object|null)}}
 */
function laneFor(session, opts) {
  return laneContext(session, opts).lane;
}

/**
 * A lane as {@link laneFor} composes it, with the two row identities a caller
 * that records against the receipt needs. They stay out of the lane itself:
 * the lane is what the fleet read returns, and a row id is no part of that.
 * @param {object} session - A session (`id`, `projectId`, `status`)
 * @param {object} opts - As {@link laneFor}
 * @returns {{lane: object, receiptId: (number|null), launchId: (string|null)}} `receiptId` is the
 *   lane's newest receipt of its live launch, `launchId` that launch; each null when there is none
 */
function laneContext(session, { observer, projectName, nowMs = Date.now(), wrap = defaultWrapDeps() }) {
  const engine = observer.get(session.id, nowMs);
  const sequence = store.launchSequences.getBySession(session.id);
  const liveLaunchId = sequence ? sequence.launchId : null;
  const row = liveLaunchId ? store.workloadReceipts.latestForLaunch(liveLaunchId) : null;
  const receipt = workload.toView(row);
  const open = store.control.getOpenForProject(session.projectId);
  // The project's open assignment governs the lane whatever its binding says:
  // a rebind that failed, or an assignment made before this launch, must not
  // let a held or stopped project read AVAILABLE (control verdicts are hard).
  const controlState = open ? open.state : null;
  const run = projectName ? wrap.wrapRun(projectName) : null;
  const ownRun = run && run.sessionId === session.id && Number.isFinite(run.startedAt) ? run : null;
  const narrowingRow = liveLaunchId ? store.workloadReceipts.activeNarrowing(liveLaunchId) : null;

  const { composed, workload: block } = compose.composeLane({
    receipt,
    sessionActive: session.status === store.SESSION_STATUS.ACTIVE,
    launchLive: Boolean(row && liveLaunchId && row.launch_id === liveLaunchId),
    controlEvents: _controlEvents(receipt ? receipt.assignmentId : null, open),
    wrap: ownRun ? { startedAtMs: ownRun.startedAt, endedAtMs: ownRun.finishedAt, outcome: ownRun.outcome } : null,
    controlState,
    engine,
    narrowing: narrowingRow
      ? { capClearance: narrowingRow.cap_clearance === 1, forceUnknown: narrowingRow.force_unknown === 1 }
      : null,
    nowMs
  });
  // #4312: a stopped wrap is named beside the receipt, stale or not, for as long
  // as it waits: a session that reports again has not answered it.
  block.wrapBlocked = ownRun ? require('./wrap-run-registry').openStop(ownRun, session.id) : null;
  if (narrowingRow) {
    block.narrowing = {
      capClearance: narrowingRow.cap_clearance === 1,
      forceUnknown: narrowingRow.force_unknown === 1,
      reason: narrowingRow.reason,
      at: narrowingRow.created_at
    };
  }
  return {
    // #3604: whether this lane's project is currently fenced for an overdue
    // governed refresh (Ruling A3604-1/A3604-2) -- the same fence `gate()`
    // enforces, surfaced here read-only so the fleet view can show it as its
    // own state rather than a caller mistaking an ordinary nudge/escalation
    // for the reason a coordinator's new dispatch is refused.
    lane: {
      engine,
      workload: block,
      composed,
      nudge: _nudgeBlock(row, block.provenance, nowMs),
      refreshFenced: coordinatorRotation.isRefreshFenced(session.projectId),
      // #3604 item 4 (AC5/AC6): finalize-safely | preserve-and-replace |
      // blocked-with-owner, or null -- see `_reconciliation`.
      reconciliation: row ? _reconciliation(session, row, receipt, composed) : null
    },
    receiptId: row ? row.receipt_id : null,
    launchId: liveLaunchId
  };
}

/**
 * A workload receipt's `refs` (`{issues: number[], prs: number[], tasks:
 * string[]}`, see `lib/workload.js#toView`) flattened to the single array
 * of display strings {@link module:lib/fleet-workload-view.buildFleetWorkloadView}
 * expects -- the two modules' `refs` shapes never matched, since the
 * receipt's own structured triple predates #1923's flatter view-model field.
 * @param {{issues: number[], prs: number[], tasks: string[]}|null|undefined} refs
 * @returns {string[]}
 */
function _flattenRefs(refs) {
  if (!refs || typeof refs !== 'object') return [];
  const out = [];
  for (const n of refs.issues || []) out.push(`#${n}`);
  for (const n of refs.prs || []) out.push(`PR#${n}`);
  for (const t of refs.tasks || []) out.push(String(t));
  return out;
}

/**
 * Build the fleet-wide/project-level workload view (#1923) over a batch of
 * sessions, wiring each one's already-composed lane
 * ({@link laneFor}/{@link laneContext}) into
 * {@link module:lib/fleet-workload-view.buildFleetWorkloadView}'s own input
 * contract -- the #349 passive-liveness classification this repository's
 * fleet read did not have before, composed here rather than re-derived at
 * every call site.
 *
 * `paneAlive` is read from the session's own `store.SESSION_STATUS`: an
 * ended session's pane/process is categorically gone, independent of
 * whatever its engine last asserted about being busy or at rest (a
 * different, narrower question `lib/activity-observer.js`'s `activity`
 * answers).
 *
 * Deliberately NEVER passes `lane.engine.observedAt` as `lastActivityAt`
 * (I-Gate Round 1, #2904): `observedAt` is reset on every polling tick of
 * `lib/activity-observer.js` regardless of whether the pane's content or
 * the engine's activity actually changed, so it is always "fresh" and
 * silently outranks the receipt's own `updatedAt` in
 * {@link module:lib/fleet-workload-view.classifySessionState}'s staleness
 * check -- masking a session that has declared "working" and genuinely
 * gone quiet for hours, which never reads `wedged`. Leaving
 * `lastActivityAt` unset lets `updatedAt` (the receipt's own timestamp,
 * which changes only when the session itself calls `tc workload set`)
 * govern staleness instead -- a real self-reported signal, not a poll
 * artifact.
 *
 * `owedMessageCount`/`unreadMessageCount` are read from the caller's own
 * session object (I-Gate Round 1, #2904: the prior version dropped them
 * entirely, so a `complete` session carrying real switchboard debt
 * silently read `idle`). This module has no switchboard/Medusa access of
 * its own -- a caller with that access (a future route, at the real
 * mount) supplies them per session; omitted on a session, they default to
 * `0` the same way {@link module:lib/fleet-workload-view.classifySessionState}
 * already treats an absent count.
 * @param {object[]} sessions - Each a session row (`id`, `projectId`,
 *   `projectName`, `status`), plus optional `owedMessageCount`/
 *   `unreadMessageCount` from the caller's own switchboard read.
 * @param {object} opts - As {@link laneContext}'s own `opts`, plus:
 * @param {number} [opts.nowMs] - Clock; defaults to `Date.now()`.
 * @param {string} [opts.now] - ISO timestamp; defaults to `new Date(nowMs).toISOString()`.
 * @param {{workingMs?: number, owedMs?: number}} [opts.staleThresholds]
 * @returns {{ok: true, view: object}|{ok: false, code: string, message: string}}
 */
function buildFleetView(sessions, opts) {
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const now = typeof opts.now === 'string' && opts.now ? opts.now : new Date(nowMs).toISOString();

  const entries = sessions.map((session) => {
    const lane = laneFor(session, { ...opts, nowMs, projectName: session.projectName });
    const receipt = lane.workload.receipt;
    return {
      sessionId: String(session.id),
      project: session.projectName || String(session.projectId),
      workloadState: receipt ? receipt.state : undefined,
      workloadClearance: receipt ? receipt.clearance : undefined,
      summary: receipt ? receipt.summary : undefined,
      refs: receipt ? _flattenRefs(receipt.refs) : undefined,
      branch: receipt ? receipt.branch : undefined,
      headSha: receipt ? receipt.head : undefined,
      updatedAt: receipt ? receipt.receivedAt : undefined,
      owedMessageCount: session.owedMessageCount,
      unreadMessageCount: session.unreadMessageCount,
      paneAlive: session.status === store.SESSION_STATUS.ACTIVE
    };
  });

  return fleetWorkloadView.buildFleetWorkloadView(entries, { now, staleThresholds: opts.staleThresholds });
}

/**
 * #3604 item 7 / AC7's "make sprint completion unable to close while
 * required fleet lifecycle actions remain unresolved" -- a pure check over
 * ALREADY-COMPOSED lanes, never recomposing anything itself. Mirrors
 * `lib/sprint-report-gate.js#evaluateReportGate`'s own posture exactly: a
 * tested, exported primitive with no route/CLI/wrap-step wiring of its own
 * yet, because no such "close a sprint/wave" mutation exists anywhere in
 * this repo today (confirmed by reading `lib/routes/sprint-wave-routes.js`,
 * which is read-only, and every other `*wave*`/`*sprint*` module) -- the
 * `W<N>-REC` convention Rule #270 cl.4 names is a Medusa report between
 * agents, not server-enforced code. This is the primitive a future
 * route/CLI car wires that enforcement through, the same way Gate 4
 * (`evaluateReportGate`) waited for `sprint-report-gate.js` to exist before
 * `sprint-report-gate.js` itself got wired anywhere.
 *
 * Blocks only on what #3604 chunks 1-2 actually durably track:
 * - a lane whose reconciliation disposition is `blocked-with-owner`
 *   (AC6: held, escalated-with-no-answer, or complete-but-owing-an-exchange);
 * - a project whose overdue governed-refresh fence is open with no covering
 *   deferral (AC4, `lane.refreshFenced`).
 *
 * A `preserve-and-replace` lane is deliberately NOT a blocker here: AC6
 * only requires it preserved with a recovery disposition, never that
 * sprint completion wait for the replacement to actually land --
 * `lib/coordinator-rotation.js#resume`'s own continuity gate is what holds
 * the replacement itself to AC7, not this one.
 * @param {Array<{project: string, lane: {reconciliation: (object|null), refreshFenced: boolean}}>} lanes
 *   Each entry's project name plus its already-composed lane, exactly
 *   {@link laneFor}'s own return shape (e.g. `buildFleetView`'s own
 *   per-session loop, or a caller iterating `laneFor` results directly).
 * @returns {{passed: boolean, blocking: Array<{project: string, reason: string}>}}
 */
function evaluateFleetLifecycleGate(lanes) {
  const blocking = [];
  for (const entry of Array.isArray(lanes) ? lanes : []) {
    const lane = entry && entry.lane;
    const project = entry && entry.project;
    if (!lane || typeof project !== 'string') continue;
    if (lane.reconciliation && lane.reconciliation.code === workloadNudge.RECONCILIATION.BLOCKED_WITH_OWNER) {
      blocking.push({ project, reason: `blocked-with-owner: ${lane.reconciliation.nextAction}` });
    } else if (lane.refreshFenced) {
      blocking.push({ project, reason: 'overdue governed-refresh fence open with no covering deferral' });
    }
  }
  return { passed: blocking.length === 0, blocking };
}

module.exports = { laneFor, laneContext, buildFleetView, evaluateFleetLifecycleGate };
