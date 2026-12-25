'use strict';

/**
 * HTTP handlers for `/api/control/*` (#1861).
 *
 * Each handler resolves its caller through `lib/control-auth.js`, applies the
 * rules in `lib/control-state.js`, and returns `{status, body, notify?}`. The
 * route in `server.js` writes the response first and only then hands `notify`
 * to {@link notify}: "accepted" means stored, and the notice is best-effort
 * after the fact. A failed notice is recorded as a receipt and never undoes
 * the command.
 *
 * @module lib/control-api
 */

const store = require('./store');
const control = require('./control-state');
const { resolveControlCaller } = require('./control-auth');
const masterAuthority = require('./master-authority');
const sharedDocsAccess = require('./shared-docs-access');
const medusa = require('./medusa');
const medusaRegistry = require('./medusa-registry');
const medusaWake = require('./medusa-wake');
const controlHooks = require('./control-hooks');
const controlGate = require('./control-gate');
const paneWriter = require('./launch-pane-writer');
const { createLogger } = require('./logger');

const log = createLogger('control-api');

/** Seams for tests: the notice sender, the workspace lookup, and the pane nudge. */
const _internal = {
  sendSystemMessage: (args) => medusa.sendSystemMessage(args),
  workspaceIdFor: (projectPath, sessionId) => medusaRegistry.getWorkspaceId(projectPath, sessionId),
  capturePane: (session, options) => require('./tmux').capturePane(session, options),
  cursorInfo: (session) => require('./tmux').cursorInfo(session),
  assessIdle: (opts) => medusaWake.assessSessionIdle({ ...opts, ticksRequired: 1, mustBeTypeable: true }),
  inject: (projectName, line, options) => require('./sessions').injectCommandAsync(projectName, line, options),
  wakeProfiles: () => medusaWake.ENGINE_WAKE_PROFILES,
  // #2109 PRR-B Round 3: control_events/control_receipts are both append-only
  // (triggers refuse UPDATE/DELETE), so a test cannot backdate a HOLD's
  // created_at to exercise a real timeout past the default 15-minute
  // threshold. This seam is what a test overrides instead.
  now: () => Date.now()
};

/**
 * Resolve the caller or throw the refusal a non-principal gets.
 * @param {object} req - The request
 * @returns {{kind: string, actor: object, projectId?: number, launchId?: string}}
 */
function _principal(req) {
  const caller = resolveControlCaller(req);
  if (caller.kind === 'operator' || caller.kind === 'project') return caller;
  if (caller.kind === 'operator-unverifiable') {
    throw new control.ControlError(503, 'CONTROL_OPERATOR_UNVERIFIABLE',
      'operator identity cannot be verified on this install: sign in to the dashboard');
  }
  throw new control.ControlError(403, 'CONTROL_UNAUTHORIZED',
    'control commands need a verified launch (x-tangleclaw-project-id and x-tangleclaw-launch-id of an active session) or the operator');
}

/**
 * Whether this request is Admin-PM's fleet-provisioning grant asking to
 * create a SUBORDINATE assignment (#3738 Part 2, Architect Ruling
 * `A6818-G0-R9`) — the ONLY place in this module that ever resolves Master
 * as a principal, and only for this one route. Returns `null` for any
 * caller that does not present the Master role header at all, meaning
 * "not applicable, fall through to `_principal` unaffected" — a Master
 * call whose token/generation/capability check fails still returns the
 * refusal verdict here, never `null`, so it is refused with the specific
 * reason rather than silently retried as an operator/project caller.
 * `resolveControlCaller` itself is untouched: this reads
 * `sharedDocsAccess.resolveAccess` directly, the same way
 * `server.js#masterProvisioningOrOperatorCaller` does for every other
 * fleet-provisioning-gated route.
 * @param {object} req - The request
 * @returns {{allowed: boolean, status: number, code: (string|null), generation: number}|null}
 */
function _masterFleetProvisioningAssignmentAdmission(req) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind !== sharedDocsAccess.KINDS.MASTER) return null;
  const config = store.config.load();
  return masterAuthority.evaluateFleetProvisioningCall(config, {
    headers: req.headers,
    action: 'control-assignment-create',
    expectedGeneration: sharedDocsAccess.parseAuthorityGeneration(req)
  });
}

/**
 * The live launch binding of a project's active session, if any.
 * @param {number} projectId - Project id
 * @returns {{sessionId: number, launchId: string}|null}
 */
function _liveBinding(projectId) {
  const active = store.sessions.getActive(projectId);
  if (!active) return null;
  const seq = store.launchSequences.getBySession(active.id);
  return seq && seq.launchId ? { sessionId: active.id, launchId: seq.launchId } : null;
}

/**
 * Tell the gate what a project's governance is after a command committed.
 * Best-effort: the gate re-reads the store on every check, and this only
 * keeps its store-failure memory current.
 * @param {number} projectId - Project id
 * @returns {void}
 */
function _rememberGovernance(projectId) {
  try {
    controlGate.remember(projectId, store.control.getOpenForProject(projectId));
  } catch (err) {
    log.warn('Could not refresh the gate\'s governance memory', { projectId, error: err.message });
  }
}

/**
 * A command result as a response, with its notice queued unless it replayed.
 * @param {number} status - HTTP status for a fresh command
 * @param {object} result - From a control-state command
 * @returns {{status: number, body: object, notify: (object|null)}}
 */
function _commandResponse(status, result) {
  _rememberGovernance(result.assignment.projectId);
  return {
    status: result.replayed ? 200 : status,
    body: result,
    notify: result.replayed ? null : { assignment: result.assignment, event: result.event }
  };
}

/**
 * POST /api/control/assignments — create an assignment: operator only, OR
 * (Architect Ruling `A6818-G0-R9`, #3738 Part 2) Admin-PM opening the
 * INITIAL assignment for a subordinate fleet seat with zero prior
 * `control_assignments` history, under its fleet-provisioning grant.
 *
 * `control.create` itself remains completely unchanged and Operator-only —
 * it is never called for a Master-admitted request. Ruling A506-W2A-ARCH-R1
 * (`lib/fleet-provisioner.js`'s own module header) is why: `create()` can
 * also supersede a project's stopped assignment in the same transaction
 * (#1861), and a caller admitted here must never be able to trigger that
 * through a looser gate than the operator's own. `A6818-G0-R9` narrowly
 * authorizes a SECOND, separate primitive for this one case instead —
 * {@link control.createForMasterFleetProvisionedAssignment}, parallel in
 * rigor to `#3595`'s `createForSelfProvisionedSibling` — never a relaxation
 * of `create()`'s own Operator-only contract, and never reachable except
 * through a successfully fleet-provisioning-gated call to THIS route.
 * @param {object} req - The request
 * @param {object} body - `{projectId, requestId, issueRef?, authority?}`
 * @returns {object} Response
 */
function createAssignment(req, body) {
  const masterAdmission = _masterFleetProvisioningAssignmentAdmission(req);
  if (masterAdmission) {
    if (!masterAdmission.allowed) {
      // Same convention every other fleet-provisioning-gated route uses
      // (`server.js#_masterProvisioningRefusalMessage`): the HTTP `code` is
      // always the real `verdict.code` verbatim (`MASTER_API_TOKEN_DISABLED`,
      // `AUTHORITY_GENERATION_REQUIRED`, `AUTHORITY_GENERATION_STALE`,
      // `FLEET_PROVISIONING_DISABLED`, ...) — only the MESSAGE text
      // special-cases the one reason worth a friendlier sentence.
      const message = masterAdmission.code === 'FLEET_PROVISIONING_DISABLED'
        ? 'control commands need a verified launch or the operator; Admin-Master\'s fleet-provisioning grant is not '
          + 'enabled for this install (POST /api/master/fleet-provisioning)'
        : `control commands need a verified launch or the operator; Admin-Master's fleet-provisioning call was refused (${masterAdmission.code})`;
      throw new control.ControlError(masterAdmission.status, masterAdmission.code, message);
    }
    const b = body || {};
    const project = Number.isSafeInteger(b.projectId) ? store.projects.get(b.projectId) : null;
    if (!project) throw new control.ControlError(404, 'PROJECT_NOT_FOUND', 'no such project');
    const result = control.createForMasterFleetProvisionedAssignment({
      targetProjectId: b.projectId, authority: b.authority, issueRef: b.issueRef, binding: _liveBinding(project.id)
    });
    if (!result.replayed) _syncHooks(b.projectId);
    store.activity.log({
      eventType: 'master.fleet-provisioning-mutation',
      detail: { action: 'control-assignment-create', actor: 'master', authorityGeneration: masterAdmission.generation, projectId: b.projectId }
    });
    return _commandResponse(201, result);
  }
  const caller = _principal(req);
  const b = body || {};
  const project = Number.isSafeInteger(b.projectId) ? store.projects.get(b.projectId) : null;
  if (caller.kind === 'operator' && !project) {
    throw new control.ControlError(404, 'PROJECT_NOT_FOUND', 'no such project');
  }
  const result = control.create({
    projectId: b.projectId,
    requestId: b.requestId,
    issueRef: b.issueRef,
    authority: b.authority,
    binding: project ? _liveBinding(project.id) : null
  }, caller.actor);
  if (!result.replayed) _syncHooks(b.projectId);
  return _commandResponse(201, result);
}

/**
 * POST /api/control/assignments/:id/hold
 *
 * Refuses `reasonCode: 'peer-pause-request'` outright (#2832): that reason
 * code exists so a reader of `control_events` can tell a peer's
 * safe-boundary pause apart from every other hold, and `pauseAssignment`
 * (`POST /api/control/pause`) is the only path that places one — it also
 * nudges the target's pane and escalates an undelivered nudge
 * (`_nudgePausedTarget`/`_escalateUndeliveredPause`). Letting this generic
 * route accept the same code would let a caller already in
 * `authority.hold` place an identical HOLD while silently skipping both,
 * indistinguishable from a real pause in `control_events` alone.
 *
 * @param {object} req - The request
 * @param {object} params - `{id}`
 * @param {object} body - `{requestId, reasonCode, expectedGeneration?}`
 * @returns {object} Response
 * @throws {control.ControlError} `400 PEER_PAUSE_REQUIRES_PAUSE_ROUTE` for `reasonCode: 'peer-pause-request'`.
 */
function holdAssignment(req, params, body) {
  const caller = _principal(req);
  const b = body || {};
  if (b.reasonCode === 'peer-pause-request') {
    throw new control.ControlError(400, 'PEER_PAUSE_REQUIRES_PAUSE_ROUTE',
      'reasonCode "peer-pause-request" is placed only by POST /api/control/pause, which also nudges and escalates to the target; use that route instead.');
  }
  return _commandResponse(201, control.hold({
    assignmentId: params.id, requestId: b.requestId, reasonCode: b.reasonCode, expectedGeneration: b.expectedGeneration
  }, caller.actor));
}

/** How many pane lines the pause nudge's busy check reads. */
const PAUSE_NUDGE_TAIL_LINES = 50;

/** The one line typed into a paused target's pane, naming the recourse the existing Medusa notice already gives. */
const PAUSE_NUDGE_LINE = 'You have been paused by a peer coordinator. Run `tc control status` and acknowledge with `tc control ack`.';

/**
 * Record the outcome of one pause-escalation attempt, same durable shape as
 * the ordinary control notice (#2109 PRR-B Round 2): never throws, so a
 * recording failure cannot surface as an escalation failure.
 * @param {string} holdEventId - The peer-pause HOLD's own event id
 * @param {string} outcome - One of {@link control.NOTIFY_OUTCOMES}
 * @param {string|null} [noticeRef] - The Medusa message id, when one was sent
 * @returns {void}
 */
function _recordPauseEscalation(holdEventId, outcome, noticeRef) {
  try {
    control.recordNotify(holdEventId, outcome, noticeRef);
  } catch (err) {
    log.warn('Could not record a pause escalation outcome', { eventId: holdEventId, outcome, error: err.message });
  }
}

/**
 * Send one pause-escalation message to every principal in a project's
 * escalation route, and durably record the outcome of every attempt
 * against the given HOLD event — best-effort, and never the reason a
 * pause command (or a status read) fails.
 *
 * Shared by the undelivered-nudge path and the timeout-observation path
 * (#2109 PRR-B Rounds 2 and 3): both need the identical resolve-route /
 * send-to-each-principal / record-every-outcome shape, differing only in
 * WHY they are escalating, which is the caller's `message` string to build.
 *
 * Every attempt is recorded durably against the HOLD's own event (#2109
 * PRR-B Round 2) — the finding this closes is that neither a failed
 * `escalationRouteFor` call nor an empty route (no project principal
 * configured) left ANY record, so the operator's dashboard — the fallback
 * `escalationRouteFor`'s own docstring says it relies on, since it
 * deliberately excludes the operator from `principals` — had nothing to
 * show for a pause whose nudge AND escalation both silently went nowhere.
 * @param {string} holdEventId - The peer-pause HOLD's own event id
 * @param {object} pausedProject - The project the escalation is about
 * @param {string} message - The Medusa message text to send
 * @returns {void}
 */
function _sendPauseEscalation(holdEventId, pausedProject, message) {
  let route;
  try {
    route = control.escalationRouteFor(pausedProject.id, 'blocking');
  } catch (err) {
    log.warn('Could not resolve a pause\'s escalation route', { project: pausedProject.id, error: err.message });
    _recordPauseEscalation(holdEventId, 'failed', null);
    return;
  }
  const principals = route.principals.filter((p) => /^project:(\d+)$/.test(p));
  if (principals.length === 0) {
    _recordPauseEscalation(holdEventId, 'no-recipient', null);
    return;
  }
  for (const principal of principals) {
    const escalateProjectId = Number(/^project:(\d+)$/.exec(principal)[1]);
    let to = null;
    try {
      const escalateProject = store.projects.get(escalateProjectId);
      const escalateSession = escalateProject ? store.sessions.getActive(escalateProject.id) : null;
      to = escalateSession ? _internal.workspaceIdFor(escalateProject.path, escalateSession.id) : null;
    } catch (err) {
      log.warn('Could not escalate a pause', { project: pausedProject.id, escalateTo: principal, error: err.message });
      _recordPauseEscalation(holdEventId, 'failed', null);
      continue;
    }
    if (!to) {
      _recordPauseEscalation(holdEventId, 'no-recipient', null);
      continue;
    }
    _internal.sendSystemMessage({ to, message }).then((sent) => {
      _recordPauseEscalation(holdEventId, 'sent', sent && typeof sent.id === 'string' ? sent.id : null);
    }).catch((err) => {
      log.warn('Pause escalation notice was not delivered', { project: pausedProject.id, to: principal, error: err.message });
      _recordPauseEscalation(holdEventId, 'failed', null);
    });
  }
}

/**
 * Tell this pause's escalation route (#1839) that the direct pane nudge did
 * not land. The project is named, not numbered, matching
 * `lib/medusa-watchdog.js`'s own id→name resolution for its escalation
 * notices.
 * @param {string} holdEventId - The peer-pause HOLD's own event id
 * @param {object} pausedProject - The project that was just paused
 * @param {string} byPrincipal - Who issued the pause
 * @param {string} nudgeStatus - Why the direct nudge did not land
 * @returns {void}
 */
function _escalateUndeliveredPause(holdEventId, pausedProject, byPrincipal, nudgeStatus) {
  _sendPauseEscalation(holdEventId, pausedProject,
    `[Pause escalation] ${byPrincipal}'s safe-boundary pause on project "${pausedProject.name}" could not be `
      + `typed into its pane (${nudgeStatus}). The HOLD is active regardless — the target is blocked at its next `
      + 'governed mutation — but nobody has been told directly yet.');
}

/**
 * Tell this pause's escalation route (#1839) that the HOLD has gone
 * unacknowledged past its threshold (#2109 PRR-B Round 3) — whether or not
 * the direct nudge landed; a delivered nudge is not an acknowledgement, and
 * the target may simply never have run `tc control ack`.
 * @param {string} holdEventId - The peer-pause HOLD's own event id
 * @param {object} pausedProject - The project whose pause timed out
 * @param {number} ageMs - How long the HOLD has stood unacknowledged
 * @returns {void}
 */
function _escalatePauseTimeout(holdEventId, pausedProject, ageMs) {
  const minutes = Number.isFinite(ageMs) ? Math.round(ageMs / 60000) : null;
  _sendPauseEscalation(holdEventId, pausedProject,
    `[Pause timeout] project "${pausedProject.name}" has been paused` + (minutes === null ? '' : ` for ${minutes} min`)
      + ' with no acknowledgement. The HOLD is still active and still blocks its next governed mutation.');
}

/**
 * Observe every assignment's timed-out, unacknowledged peer-pause HOLDs and
 * escalate each one newly observed, exactly once (#2109 PRR-B Round 3).
 * Called from a status read, never from a command path: `observePauseTimeouts`
 * is the durable, idempotent gate (a `BEGIN IMMEDIATE` transaction only when
 * a real candidate exists), so calling this from every `GET
 * /api/control/assignments/:id` / `/mine` is how the system notices without
 * a new background scheduler — frequent status reads are the tick.
 *
 * The project is resolved FIRST, before `observePauseTimeouts` is ever
 * called (#2109 PRR-B Round 3, 2nd finding on this fix): that call spends
 * the one-time-per-HOLD observation budget the instant it durably records
 * `pause-timeout`, so a project lookup that throws AFTER the observation was
 * already recorded would permanently lose that HOLD's escalation — no later
 * status read would ever see it as "newly observed" again. Resolving the
 * project first means a lookup failure returns before the budget is ever
 * spent, so the very next status read retries cleanly.
 * @param {string} assignmentId - Assignment id
 * @param {number} projectId - The assignment's project, for the escalation message
 * @returns {void}
 */
function _observeAndEscalatePauseTimeouts(assignmentId, projectId) {
  let project;
  try {
    project = store.projects.get(projectId);
  } catch (err) {
    log.warn('Could not resolve the paused project for timeout escalation', { assignmentId, projectId, error: err.message });
    return;
  }
  if (!project) return;
  let newly;
  try {
    newly = control.observePauseTimeouts(assignmentId, { now: _internal.now() });
  } catch (err) {
    log.warn('Could not observe pause timeouts', { assignmentId, error: err.message });
    return;
  }
  for (const hold of newly) {
    _escalatePauseTimeout(hold.eventId, project, hold.ageMs);
  }
}

/**
 * Attempt, once, to type a one-line notice directly into a just-paused
 * target's pane — distinct from the generic Medusa control notice every
 * hold already gets, because that notice reaches the target's Medusa
 * inbox, which a session mid-tool-call has no reason to check until it
 * returns on its own. `controlExempt: 'medusa-wake'` is required: without
 * it, `injectCommand`'s own `controlGate.checkMutation` would refuse to
 * type into the very session this pause just HELD.
 *
 * Never throws, never calls `killSession`, never touches the worktree. A
 * busy, unreachable, or failed pane reports `deferred-busy` (or a more
 * specific status) and escalates (best-effort) — the durable HOLD already
 * stands and blocks the target's next governed mutation regardless of
 * whether this lands.
 * @param {string} holdEventId - The peer-pause HOLD's own event id
 * @param {object} project - The paused project
 * @param {string} byPrincipal - Who issued the pause
 * @returns {Promise<{status: string, reason?: string}>}
 */
async function _nudgePausedTarget(holdEventId, project, byPrincipal) {
  const deferred = (status, reason) => {
    _escalateUndeliveredPause(holdEventId, project, byPrincipal, status);
    return reason === undefined ? { status } : { status, reason };
  };
  try {
    const session = store.sessions.getActive(project.id);
    if (!session || session.status !== store.SESSION_STATUS.ACTIVE) return { status: 'session-ended' };
    if (session.sessionMode === 'webui' || !session.tmuxSession) return deferred('no-pane');

    const profile = _internal.wakeProfiles()[session.engineId];
    if (!profile) return deferred('unprofiled-engine');

    let verdict;
    try {
      verdict = paneWriter.assessPaneIdle(session.tmuxSession, {
        capturePane: _internal.capturePane,
        cursorInfo: _internal.cursorInfo,
        assessIdle: _internal.assessIdle,
        profile,
        lineCount: PAUSE_NUDGE_TAIL_LINES,
        idleTicks: 0
      });
    } catch (err) {
      log.warn('A paused target\'s pane could not be read', { project: project.id, error: err.message });
      return deferred('pane-capture-failed');
    }
    if (!verdict.idle) return deferred('deferred-busy', verdict.reason);

    let injected;
    try {
      injected = await paneWriter.injectLine(_internal.inject, project.name, PAUSE_NUDGE_LINE,
        { sessionId: session.id, controlExempt: 'medusa-wake' });
    } catch (err) {
      log.error('Typing the pause nudge into the pane threw', { project: project.id, error: err.message });
      return deferred('deferred-busy', err.message);
    }
    if (injected.code !== 'sent') {
      return deferred('deferred-busy', injected.sent.error || (injected.sent.controlRefusal && injected.sent.controlRefusal.code) || injected.code);
    }
    return { status: 'sent' };
  } catch (err) { // prawduct:allow prawduct/broad-except -- a pause command must never fail because its best-effort nudge threw; the HOLD already committed
    log.warn('Could not nudge a paused target\'s pane', { project: project.id, error: err.message });
    return deferred('pane-capture-failed', err.message);
  }
}

/**
 * POST /api/control/pause — a peer coordinator's safe-boundary pause
 * (#2109, Architect Ruling A26/A2109): place a HOLD with reasonCode
 * `peer-pause-request` on a named project's open assignment, then attempt
 * the direct pane nudge above. Authorization is `control.hold`'s own,
 * unchanged: a peer may pause a target only where that target's assignment
 * lists `project:<callerId>` in `authority.hold`, where the caller is the
 * operator, or where the caller is the target itself (a project may always
 * self-pause, same as it may always self-hold), so an unauthorized or
 * ungoverned target fails closed with the same `403 CONTROL_UNAUTHORIZED`
 * any other hold attempt gets.
 * @param {object} req - The request
 * @param {object} body - `{project, requestId, expectedGeneration?}`
 * @returns {Promise<object>} Response, once the nudge was typed or given up. The HOLD stands before that.
 */
async function pauseAssignment(req, body) {
  const caller = _principal(req);
  const b = body || {};
  const project = typeof b.project === 'string' ? store.projects.getByName(b.project) : null;
  if (!project) throw new control.ControlError(404, 'PROJECT_NOT_FOUND', 'no such project');
  const row = store.control.getOpenForProject(project.id);
  if (!row) {
    throw new control.ControlError(404, 'ASSIGNMENT_NOT_FOUND', `"${b.project}" has no open control assignment to pause`);
  }
  const result = control.hold({
    assignmentId: row.assignment_id, requestId: b.requestId, reasonCode: 'peer-pause-request', expectedGeneration: b.expectedGeneration
  }, caller.actor);
  const response = _commandResponse(201, result);
  response.body = {
    ...response.body,
    nudge: result.replayed ? { status: 'replayed' } : await _nudgePausedTarget(result.event.eventId, project, caller.actor.principal)
  };
  return response;
}

/**
 * POST /api/control/assignments/:id/release
 * @param {object} req - The request
 * @param {object} params - `{id}`
 * @param {object} body - `{holdIds, expectedGeneration, requestId, reasonCode}`
 * @returns {object} Response
 */
function releaseAssignment(req, params, body) {
  const caller = _principal(req);
  const b = body || {};
  const result = control.release({
    assignmentId: params.id, holdIds: b.holdIds, expectedGeneration: b.expectedGeneration,
    requestId: b.requestId, reasonCode: b.reasonCode
  }, caller.actor);
  // Audit trail (#3461): a delegated release -- neither the operator's own
  // action nor the target releasing a hold it issued itself (that path is
  // unconditionally refused by `control.release` before this point) -- is
  // always some OTHER principal (typically a verified Fleet Coordinator)
  // acting on the target's behalf, most commonly to clear a self-hold. Named
  // here, not in control-state.js, matching this module's existing split:
  // control-state.js stays pure logic/validation, control-api.js carries the
  // HTTP-facing side effects (logging included).
  if (!result.replayed && caller.actor.principal !== control.OPERATOR
    && caller.actor.principal !== control.projectPrincipal(result.assignment.projectId)) {
    log.info('Delegated hold release on an assignment the releaser does not own', {
      releasingPrincipal: caller.actor.principal,
      assignmentId: result.assignment.assignmentId,
      targetProjectId: result.assignment.projectId,
      releasedHoldIds: result.event.targetHoldIds
    });
  }
  return _commandResponse(200, result);
}

/**
 * POST /api/control/assignments/:id/stop
 * @param {object} req - The request
 * @param {object} params - `{id}`
 * @param {object} body - `{requestId, reasonCode}`
 * @returns {object} Response
 */
function stopAssignment(req, params, body) {
  const caller = _principal(req);
  const b = body || {};
  return _commandResponse(200, control.stop({ assignmentId: params.id, requestId: b.requestId, reasonCode: b.reasonCode }, caller.actor));
}

/**
 * POST /api/control/assignments/:id/close
 * @param {object} req - The request
 * @param {object} params - `{id}`
 * @param {object} body - `{requestId, reasonCode}`
 * @returns {object} Response
 */
function closeAssignment(req, params, body) {
  const caller = _principal(req);
  const b = body || {};
  const result = control.close({ assignmentId: params.id, requestId: b.requestId, reasonCode: b.reasonCode }, caller.actor);
  if (!result.replayed) _syncHooks(result.assignment.projectId);
  return _commandResponse(200, result);
}

/**
 * POST /api/control/assignments/:id/ack — the target's bound launch
 * acknowledges the current state.
 * @param {object} req - The request
 * @param {object} params - `{id}`
 * @param {object} body - `{stateGeneration}`
 * @returns {object} Response
 */
function ackAssignment(req, params, body) {
  const caller = _principal(req);
  const b = body || {};
  return { status: 200, body: { assignment: control.ack({ assignmentId: params.id, stateGeneration: b.stateGeneration }, caller.actor) }, notify: null };
}

/**
 * POST /api/control/assignments/:id/exchange-closed — the issuer closes the
 * exchange an event opened.
 * @param {object} req - The request
 * @param {object} params - `{id}`
 * @param {object} body - `{eventId}`
 * @returns {object} Response
 */
function closeExchange(req, params, body) {
  const caller = _principal(req);
  const b = body || {};
  return { status: 200, body: { assignment: control.closeExchange({ assignmentId: params.id, eventId: b.eventId }, caller.actor) }, notify: null };
}

/**
 * Whether the caller is the assignment's target, reading through its bound launch.
 * @param {object} caller - Resolved caller
 * @param {object} row - Assignment row
 * @returns {boolean}
 */
function _isBoundTarget(caller, row) {
  return caller.kind === 'project' && caller.projectId === row.project_id && !!caller.launchId && caller.launchId === row.bound_launch_id;
}

/**
 * GET /api/control/assignments/:id — full status. Readable by the operator and
 * by any verified launch; a read by the target's bound launch is recorded as
 * the target having observed the current state.
 * @param {object} req - The request
 * @param {object} params - `{id}`
 * @returns {object} Response
 */
function getStatus(req, params) {
  const caller = _principal(req);
  const row = store.control.getAssignment(params.id);
  if (row && _isBoundTarget(caller, row) && row.state !== control.STATES.ACTIVE) {
    control.observe(row.assignment_id, 'status-read', caller.actor.principal);
  }
  // #2109 PRR-B Round 3: any status read is the "tick" that notices and
  // escalates a newly-timed-out pause, not just the bound target's own.
  if (row && row.state === control.STATES.HELD) _observeAndEscalatePauseTimeouts(row.assignment_id, row.project_id);
  return { status: 200, body: control.status(params.id), notify: null };
}

/**
 * GET /api/control/mine — the calling launch's own open assignment.
 * @param {object} req - The request
 * @returns {object} Response
 */
function mine(req) {
  const caller = _principal(req);
  if (caller.kind !== 'project') {
    return { status: 200, body: { assignment: null, reason: 'the operator has no assignment of its own' }, notify: null };
  }
  const row = store.control.getOpenForProject(caller.projectId);
  if (!row) return { status: 200, body: { assignment: null }, notify: null };
  if (_isBoundTarget(caller, row) && row.state !== control.STATES.ACTIVE) {
    control.observe(row.assignment_id, 'status-read', caller.actor.principal);
  }
  if (row.state === control.STATES.HELD) _observeAndEscalatePauseTimeouts(row.assignment_id, row.project_id);
  const st = control.status(row.assignment_id);
  return { status: 200, body: { ...st, boundToThisLaunch: _isBoundTarget(caller, row), controlHook: _hookStatus(row.project_id) }, notify: null };
}

/**
 * The managed-hook status of a project's checkout, for display. Never throws:
 * an unreadable checkout says so.
 * @param {number} projectId - Project id
 * @returns {object}
 */
function _hookStatus(projectId) {
  try {
    const project = store.projects.get(projectId);
    return project ? controlHooks.status(project.path) : { protected: false, reason: 'project not found' };
  } catch (err) {
    return { protected: false, reason: 'UNPROTECTED (hook status unreadable)' };
  }
}

/**
 * Re-sync a project's managed hooks after its governance changed. Best-effort:
 * the command already committed, and the hooks are defense in depth.
 * @param {number} projectId - Project id
 * @returns {void}
 */
function _syncHooks(projectId) {
  try {
    const project = store.projects.get(projectId);
    if (project) require('./sessions').syncControlHooks(project);
  } catch (err) {
    log.warn('Could not re-sync managed control hooks', { projectId, error: err.message });
  }
}

/**
 * GET /api/control/check?assignmentId= — the minimal answer the managed git
 * hooks ask for. It names only state and generation, so it needs no caller
 * binding: an assignment id is opaque, and knowing a lane is held grants
 * nothing.
 * @param {object} query - Parsed query
 * @returns {object} Response
 */
function check(query) {
  const id = query && query.assignmentId;
  const row = typeof id === 'string' && id.length <= 64 ? store.control.getAssignment(id) : null;
  if (!row) throw new control.ControlError(404, 'ASSIGNMENT_NOT_FOUND', 'no such assignment');
  // `blocked` is the gate's own rule (`control-state#blockingOf`), so a hook
  // never re-derives it.
  const { blocked, code } = control.blockingOf(row);
  return {
    status: 200,
    body: { assignmentId: row.assignment_id, state: row.state, stateGeneration: row.state_generation, blocked, code },
    notify: null
  };
}

/**
 * GET /api/control/assignments — every open assignment (operator only).
 * @param {object} req - The request
 * @returns {object} Response
 */
function listOpen(req) {
  const caller = _principal(req);
  if (caller.kind !== 'operator') {
    throw new control.ControlError(403, 'CONTROL_UNAUTHORIZED', 'only the operator lists every assignment; use /api/control/mine');
  }
  const rows = store.control.listOpen();
  for (const r of rows) {
    if (r.state === control.STATES.HELD) _observeAndEscalatePauseTimeouts(r.assignment_id, r.project_id);
  }
  return { status: 200, body: { assignments: rows.map((r) => control.status(r.assignment_id).assignment) }, notify: null };
}

/**
 * Send the Medusa system notice for a committed control event, then record
 * what happened to it. Never throws: the command is already stored.
 * @param {{assignment: object, event: object}} change - From a command response
 * @returns {Promise<string>} The recorded outcome
 */
async function notify(change) {
  let outcome = 'failed';
  let noticeRef = null;
  try {
    const project = store.projects.get(change.assignment.projectId);
    const active = project ? store.sessions.getActive(project.id) : null;
    const to = active ? _internal.workspaceIdFor(project.path, active.id) : null;
    if (!to) {
      outcome = 'no-recipient';
    } else {
      const sent = await _internal.sendSystemMessage({
        to,
        message: JSON.stringify({
          event: 'control_changed',
          assignmentId: change.assignment.assignmentId,
          kind: change.event.kind,
          state: change.assignment.state,
          stateGeneration: change.assignment.stateGeneration,
          next: 'run `tc control status` and acknowledge with `tc control ack`'
        })
      });
      outcome = 'sent';
      noticeRef = sent && typeof sent.id === 'string' ? sent.id : null;
    }
  } catch (err) {
    log.warn('Control notice was not delivered; the command stands', { assignmentId: change.assignment.assignmentId, code: err.code || null });
    outcome = 'failed';
  }
  try {
    control.recordNotify(change.event.eventId, outcome, noticeRef);
  } catch (err) {
    log.warn('Could not record the control notice outcome', { eventId: change.event.eventId, error: err.message });
  }
  return outcome;
}

/**
 * The target marked some of its Medusa mail handled: any of those ids that was
 * a control notice for its own assignment is recorded as the target having
 * observed that state. Never throws; marking mail handled must not fail on it.
 * @param {string[]} ids - Message ids marked handled
 * @param {number} projectId - The project whose inbox marked them
 * @returns {number} How many observations were recorded
 */
function noticesHandled(ids, projectId) {
  let recorded = 0;
  for (const id of ids) {
    try {
      if (control.observeNotice(id, projectId)) recorded += 1;
    } catch (err) {
      log.warn('Could not record a handled control notice', { projectId, error: err.message });
    }
  }
  return recorded;
}

module.exports = {
  createAssignment,
  noticesHandled,
  holdAssignment,
  pauseAssignment,
  releaseAssignment,
  stopAssignment,
  closeAssignment,
  ackAssignment,
  closeExchange,
  getStatus,
  mine,
  check,
  listOpen,
  notify,
  _internal
};
