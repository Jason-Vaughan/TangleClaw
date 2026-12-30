'use strict';

/**
 * The session lifecycle route family — launch (`POST /api/sessions/:project`),
 * kill, status, the startup-prompt fire, command injection, governed
 * finalization, the terminal peek, the clipboard read and the history read —
 * with the post-launch stranded-wrap check (`_checkStrandedAfterLaunch`),
 * moved out of `server.js` unchanged (#2248).
 *
 * `register(deps)` registers the routes through the shared kernel, in the
 * order they held in `server.js`, from the position the first of them held.
 * The family sat in three places there, around other families; registering it
 * from one call moves its later routes ahead of those, which is safe because
 * no pattern overlaps and `test/route-reachability.test.js` proves it. Four
 * things the handlers use still live in `server.js` — the durable HOLD/STOP
 * gate (`controlRefused`), the coordinator epoch gate
 * (`coordinatorGateRefused`), the startup prompt's proof options
 * (`_startupPromptProofOptions`) and the activity observer instance
 * (`activityObserver`) — so they arrive as `deps` rather than through a
 * require of the entry point, which would be a cycle. When the areas that own
 * them have modules of their own, this one requires them from there and
 * `register` takes nothing.
 *
 * @module lib/routes/sessions
 */

const { createLogger } = require('../logger');
const store = require('../store');
const projects = require('../projects');
const sessions = require('../sessions');
const advisor = require('../advisor');
const engines = require('../engines');
const updateGate = require('../update-gate');
const wrapRunRegistry = require('../wrap-run-registry');
const launchBootstrap = require('../launch-bootstrap');
const launchWarmup = require('../launch-warmup');
const sessionOwnership = require('../session-ownership');
const strandedCheck = require('../stranded-check');
const sharedDocsAccess = require('../shared-docs-access');
const startupPrompt = require('../startup-prompt');
const sessionFinalize = require('../session-finalize');
const permissionRequests = require('../permission-requests');
const usageWindows = require('../usage-windows');
const projectListDelivery = require('../project-list-delivery');
const modelSwitch = require('../model-switch');
const adminUtilitySeats = require('../admin-utility-seats');
const fleetProvisioner = require('../fleet-provisioner');
const lifecycleHandoff = require('../lifecycle-handoff');
const lifecycleHandoffDaemon = require('../lifecycle-handoff-daemon');
const workloadFleet = require('../workload-fleet');
const workloadCompose = require('../workload-compose');
const controlState = require('../control-state');
const coordinatorRotation = require('../coordinator-rotation');
const tmux = require('../tmux');
const medusaWake = require('../medusa-wake');
const path = require('node:path');
const mergeGateWiring = require('../tc-docs-scorecard-merge-wiring');
const mergeInboxGate = require('../merge-inbox-gate');
const mergeRoleGuard = require('../merge-role-guard');
const chunkBoundary = require('../chunk-boundary');
const chunkBoundaryHttp = require('../chunk-boundary-http');
const master = require('../master');
const adminLearnings = require('../admin-learnings');
const masterAuthority = require('../master-authority');
const secureClipboard = require('../secure-clipboard');
const { route, jsonResponse, errorResponse, reqUrl, parseQuery, MESSAGE_BODY_LIMIT_BYTES } = require('./_kernel');
const {
  _callerProjectId, _requireOperatorWrite, _requireOperatorWriteExcludingLaunchBinding, _requireSessionLifecycleCaller,
  _hasDelegatedLifecycleAuthority, _resolveFleetCoordinatorAuthority, evaluateDelegatedLaunchAuthority, evaluateCoordinatorGate
} = require('./_callers');
const sessionHierarchy = require('../session-hierarchy');

// The logger keeps the entry point's name so every log line this family writes
// reads exactly as it did before the move.
const log = createLogger('server');

// A base64-encoded screenshot/photo inflates by ~4/3; this bounds the REQUEST
// body for the Admin-PM attachment routes below, well above
// `lib/secure-clipboard.js#MAX_FILE_BYTES`'s own decoded-size cap so that cap,
// not this one, is what a legitimately-sized upload ever hits — the same
// relationship `lib/routes/secure-clipboard.js#MAX_BODY_SIZE` has to it for
// a project's own uploads.
const MASTER_ATTACHMENT_MAX_BODY_SIZE = 8 * 1024 * 1024; // 8 MB

/**
 * Admin-PM's attachments do not resolve through a registered project (#3137
 * — Master is deliberately not a `sessions` table row or a project, per
 * `lib/master.js`'s own architecture note), so there is no project record to
 * pass into `lib/secure-clipboard.js`'s functions. Every one of them only
 * ever reads `project.name` (for its log lines) and `configRootOf(project)`
 * (`project.configPath || project.path`) — this pseudo-record satisfies both
 * without needing a project row to exist, pointing the same
 * `.tangleclaw/secrets/` machinery at the Master's own home instead of a
 * project's.
 * @returns {{name: string, path: string}}
 */
function _masterAttachmentTarget() {
  return { name: master.ADMIN_FLEET_LEAD_ROLE, path: master.masterHome() };
}

/**
 * Admit only the operator to a new `/api/master/*` route (#3137), matching
 * the EXACT security model the existing `/api/master/status|ensure|kill|
 * authority` family already uses (`server.js`'s own `operatorProjectCaller`,
 * built on `sharedDocsAccess` — not `./_callers`'s `_requireOperatorWrite`,
 * which is a DIFFERENT, open-install-token-based proof that nothing already
 * wired to the Master panel ever fetches or sends). Using the mismatched
 * check here would have been a real functional bug on an open install, not
 * just a test-fixture mismatch: every existing Master button would keep
 * working, and these new ones would refuse the operator's own click.
 * `operatorProjectCaller` itself is private to `server.js` and outside this
 * car's file envelope, so its small body is mirrored here rather than
 * exported from there.
 * @param {object} req - The request.
 * @param {object} res - The response, written only on refusal.
 * @param {string} action - Completes "Only the operator can …".
 * @returns {boolean} true when the caller is the operator.
 */
function _masterOperatorCaller(req, res, action) {
  const access = sharedDocsAccess.resolveAccess(req);
  const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OPERATOR, action);
  if (!refusal) return true;
  _refuseMasterCaller(req, res, access, refusal);
  return false;
}

/**
 * Log and send the refusal of an Admin-PM route.
 * @param {object} req - The request.
 * @param {object} res - The response.
 * @param {{kind: string, reason: (string|null), cause?: (string|null)}} access - Who asked.
 * @param {{status: number, code: string, message: string}} refusal - What to answer.
 * @returns {void}
 */
function _refuseMasterCaller(req, res, access, refusal) {
  log.warn('Admin-PM route refused', {
    method: req.method, path: reqUrl(req).pathname, code: refusal.code,
    kind: access.kind, reason: access.reason, cause: access.cause || null
  });
  errorResponse(res, refusal.status, refusal.message, refusal.code);
}

/**
 * Admit the operator or the live Admin-PM, for a read of Admin-PM's own
 * data (#3500). Everyone else gets a refusal of {@link _masterOperatorCaller}'s
 * shape, with its own code: that one says no Master binding can help.
 * @param {object} req - The request.
 * @param {object} res - The response, written only on refusal.
 * @param {string} action - Completes "Only the operator or the live Admin-PM can …".
 * @returns {boolean} true when the caller is admitted.
 */
function _masterOperatorOrMasterCaller(req, res, action) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER) return true;
  _refuseMasterCaller(req, res, access, {
    status: 403,
    code: 'OPERATOR_OR_MASTER_ONLY',
    message: `Only the operator or the live Admin-PM can ${action}. From the Admin-PM pane, send `
      + `\`${sharedDocsAccess.ROLE_HEADER}: master\` and \`${sharedDocsAccess.LAUNCH_HEADER}: $TANGLECLAW_LAUNCH_ID\`.`
  });
  return false;
}

/**
 * Merge a launch failure's structured `diagnostic` (#3202) into the `extra`
 * object a status-code branch already passes to `errorResponse` — never
 * changes the status code or `code` itself (`errorResponse`'s own `error`/
 * `code` always win over anything in `extra`), only adds `diagnostic` plus
 * its fields flattened to the top level for a client that reads either
 * shape. A result with no `diagnostic` (not one of the 5 structured
 * categories) passes `extra` through unchanged.
 * @param {object} result - `launchSession`'s return value
 * @param {object} [extra] - What the branch would otherwise pass
 * @returns {object}
 */
function _withDiagnostic(result, extra) {
  if (!result.diagnostic) return extra || {};
  const { title, message, remediation, retryable, canEditProperties, category } = result.diagnostic;
  return { ...(extra || {}), diagnostic: result.diagnostic, title, remediation, retryable, canEditProperties, category, message };
}

/**
 * HTTP status for a `preflightSessionLaunch` failure code, used only at
 * this ONE call site — the up-front route-level gate (#3202 PRR-A R1
 * BLOCKING 3) — never for enriching a real `launchSession` failure, whose
 * own status mapping above is untouched. These 5 categories have no prior
 * status precedent at this route (preflight never ran here before), so
 * this is a fresh, deliberately coarse choice: `WORKSPACE_MISSING` -> 404
 * (nothing to launch), `TCC_PERMISSION_DENIED` -> 403 (refused, not
 * failed), `ENGINE_BINARY_MISSING` -> 400 (bad request, matching the
 * existing "not available" substring branch below), `ENGINE_CONFIG_INVALID`
 * / `ENGINE_AUTH_REQUIRED` -> 409 (matching `ENGINE_PROFILE_INVALID`'s own
 * 409), `LAUNCH_TIMEOUT` -> 503 (matching `LIVENESS_UNKNOWN`'s own 503),
 * `LAUNCH_BLOCKED` -> 409 (matching `STRANDED_WRAPS`'s own 409 — a HELD/
 * STOPPED lane's own finer 423 is not distinguishable from preflight's
 * coarser `LAUNCH_BLOCKED` code alone; the response body's `diagnostic`
 * still names the exact condition).
 * @param {string} code
 * @returns {number}
 */
function _preflightStatus(code) {
  return {
    WORKSPACE_MISSING: 404,
    TCC_PERMISSION_DENIED: 403,
    ENGINE_BINARY_MISSING: 400,
    ENGINE_CONFIG_INVALID: 409,
    ENGINE_AUTH_REQUIRED: 409,
    LAUNCH_TIMEOUT: 503,
    LAUNCH_BLOCKED: 409
  }[code] || 400;
}

/**
 * Start the GitHub check for stranded wraps after a launch succeeded (#1542),
 * without waiting for it: the launch has already answered, and the check
 * records its own outcome, including a failure.
 * @param {object} project - Project row
 * @returns {void}
 */
function _checkStrandedAfterLaunch(project) {
  strandedCheck.checkAfterLaunch(project).catch((err) => {
    log.error('Stranded-wrap check after launch failed', { project: project.name, error: err.message });
  });
}

/**
 * #3507: whether this launch silently drops the project's configured
 * `defaultLaunchMode` — read-only, computed from the SAME facts
 * `lib/sessions.js#launchSession` already judges internally (`#2189`'s
 * `ownEngine` guard, `engines.settingDisposition('defaultLaunchMode', ...)`)
 * but only ever recorded server-side in a log line the API caller never
 * sees. This mirrors that existing, already-correct decision to surface it
 * in the response — it does not re-decide anything `launchSession` itself
 * decides, and it never runs when the caller sent an explicit
 * `body.launchMode` (that always wins outright, with nothing stale to warn
 * about).
 * @param {{path: string, engineId: string}} project
 * @param {string|null|undefined} engineOverride - `body.engineOverride`, if any.
 * @returns {{engine: string, configuredMode: string, appliedMode: string, reason: string, evidence: string}|null}
 */
function _launchModeWarningFor(project, engineOverride) {
  let projConfig;
  try {
    projConfig = store.projectConfig.load(project.path);
  } catch {
    return null;
  }
  const configuredMode = projConfig.defaultLaunchMode;
  if (typeof configuredMode !== 'string' || !configuredMode || configuredMode === 'default') return null;
  const targetEngineId = (typeof engineOverride === 'string' && engineOverride) ? engineOverride : project.engineId;
  const ownEngine = targetEngineId === project.engineId;
  let engineProfile = null;
  try {
    engineProfile = store.engines.get(targetEngineId);
  } catch {
    engineProfile = null;
  }
  // The project's own engine honors the configured mode: `launchSession`
  // applies it exactly as configured, so there is nothing stale to report.
  const drop = engines.settingDisposition('defaultLaunchMode', projConfig, engineProfile);
  if (ownEngine && drop.applies) return null;
  const overrideStillNamesIt = !ownEngine && engines.honorsLaunchMode(engineProfile, configuredMode);
  return {
    engine: targetEngineId,
    configuredMode,
    appliedMode: 'default',
    reason: ownEngine
      ? `${engines.engineDisplayName(engineProfile)} does not offer the configured launch mode "${configuredMode}", so this launch used the default mode instead.`
      : 'This launch overrode the project\'s own engine; a launch mode configured for the project\'s own engine is never '
        + 'carried over to an engine override (#2189), so this launch used the default mode instead.',
    evidence: ownEngine
      ? drop.evidence
      : (overrideStillNamesIt
        ? `the override engine "${targetEngineId}" also defines a mode named "${configuredMode}", but cross-engine launch-mode semantics are never assumed equivalent`
        : `the override engine "${targetEngineId}" does not define the launch mode "${configuredMode}"`)
  };
}

// The startup admission gate's read of a session (#1633) is
// `sessions.startupReadiness`/`sessions.activeStartupReadiness` — shared with
// `lib/projects.js`'s project-card enrichment (#1633 R2 Fix 4) so a session's
// status payload, its command gate, and its project card can never disagree
// about whether it is ready.

// `_resolveFleetCoordinatorAuthority` (#3507) moved to `./_callers` (#3716) so
// the new launch-authority evaluator there can share it rather than carrying
// a second copy — imported above alongside the other `_callers` helpers.

/**
 * A pane-visible prefix naming the verified caller of a `/command` injection
 * (#2402), or null for the operator (who needs none) or an unbound/invalid
 * caller (who has no verified identity to name). Drawn only from `access` —
 * the `sharedDocsAccess.resolveAccess` result the launch binding itself
 * proved — never from anything the request body claims, so the caller cannot
 * choose or omit it.
 * @param {{kind: string, projectId: (number|null), sessionId?: number}} access - From `sharedDocsAccess.resolveAccess`
 * @returns {string|null}
 */
function _verifiedSenderStamp(access) {
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    const callerProject = store.projects.get(access.projectId);
    const name = callerProject ? callerProject.name : `project ${access.projectId}`;
    return `[DIRECT INPUT from project "${name}" session ${access.sessionId}, verified by TangleClaw]`;
  }
  if (access.kind === sharedDocsAccess.KINDS.MASTER) {
    return '[DIRECT INPUT from the Admin-PM, verified by TangleClaw]';
  }
  return null;
}

/**
 * The verified-caller summary a `/command` submission receipt reports (#2402).
 * @param {{kind: string, projectId: (number|null), sessionId?: number}} access - From `sharedDocsAccess.resolveAccess`
 * @returns {{kind: string, projectId?: number, sessionId?: number}}
 */
function _verifiedCallerSummary(access) {
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    return { kind: access.kind, projectId: access.projectId, sessionId: access.sessionId };
  }
  return { kind: access.kind };
}

/**
 * Whether the caller holds the authority to send a governed `/clear` to
 * `commandProject` as a `/command` injection (#2824, Rule #285 §5, #1578's
 * standing hierarchy delegation, and #3707 item 1's Project Master lifecycle
 * authority). This answers WHO may clear, and only that: whether the target
 * lane is ready to be cleared is {@link _clearReadiness}'s question, asked
 * only once this one says yes, so an unauthorized caller never learns the
 * target's state (#3687).
 *
 * - A PROJECT session holding EITHER #2824's ephemeral per-assignment
 *   delegated lifecycle authority over the target lane (the same test
 *   `lib/routes/_callers.js#_hasDelegatedLifecycleAuthority` applies to
 *   launch/wrap) OR #1578's standing hierarchy config naming it the target's
 *   configured superior with `clear` delegated.
 * - The Project Master (#3707 item 1), its launch already bound by
 *   `resolveAccess`, when `masterAuthority.evaluateLifecycleCall` admits
 *   `clear` for its bearer token at the live authority generation, which the
 *   call must name in `x-tangleclaw-authority-generation`. A missing,
 *   malformed or stale generation, an unverified token, a read-only or
 *   suggest toggle, or any other refusal is no authority. Every Master
 *   attempt reaches that evaluator, so each writes exactly one audit receipt,
 *   admitted or refused; call this once per request.
 *
 * @param {object} req - The request, for the Master's bearer token and generation header
 * @param {{kind: string, projectId: (number|null)}} access - The caller, from `sharedDocsAccess.resolveAccess`
 * @param {object} commandProject - The target project row
 * @returns {{authorized: boolean, actor: ('coordinator'|'master'|null), generation?: number}}
 * @throws {controlState.ControlError} 503 when the target's authority matrix is unreadable
 */
function _clearAuthority(req, access, commandProject) {
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    const delegated = _hasDelegatedLifecycleAuthority(access.projectId, commandProject.id)
      || sessionHierarchy.canSuperiorExecute(commandProject, access, 'clear');
    return delegated ? { authorized: true, actor: 'coordinator' } : { authorized: false, actor: null };
  }
  if (access.kind === sharedDocsAccess.KINDS.MASTER) {
    // A missing or malformed generation is passed on as `null`, never
    // dropped: the evaluator refuses any generation that is not the live one
    // (an absent one would skip that check), and every attempt, refused here
    // or not, reaches it, so each writes exactly one authority receipt.
    const header = req.headers && req.headers['x-tangleclaw-authority-generation'];
    const expectedGeneration = typeof header === 'string' && /^\d+$/.test(header.trim()) ? Number(header.trim()) : null;
    const verdict = masterAuthority.evaluateLifecycleCall(store.config.load(), {
      headers: req.headers, action: 'clear', expectedGeneration
    });
    return verdict.allowed
      ? { authorized: true, actor: 'master', generation: verdict.generation }
      : { authorized: false, actor: null };
  }
  return { authorized: false, actor: null };
}

/**
 * Whether the target lane is ready for a governed `/clear` right now, asked
 * only for a caller {@link _clearAuthority} already admitted (#3687). The
 * lane composes as it always has; what it must compose depends on who asks.
 * A delegated coordinator needs AVAILABLE/safe-to-clear, the rule governed
 * clears have always had (AVAILABLE already means a complete receipt and an
 * engine at rest). The Project Master (#3707 item 1) may also clear a lane
 * WAITING with a safe-to-clear receipt, an idle seat waiting on someone
 * else, but its engine must be at rest, since WAITING does not say so. Never
 * a guess: a lane that is busy, settling, held, stale, or has no current
 * receipt or no active session is not ready.
 * @param {object} commandProject - The target project row
 * @param {object} activityObserver - The server's activity observer
 * @param {'coordinator'|'master'} actor - From {@link _clearAuthority}
 * @returns {{ready: boolean, details: {workloadState: string, clearance: string, engineState: string,
 *   reasons: string[], retryable: boolean}}} `details` describes the target's composed state
 */
function _clearReadiness(commandProject, activityObserver, actor) {
  const session = store.sessions.getActive(commandProject.id);
  if (!session) {
    return {
      ready: false,
      details: { workloadState: 'UNKNOWN', clearance: 'unknown', engineState: 'unknown', reasons: ['no-active-session'], retryable: false }
    };
  }
  const lane = workloadFleet.laneFor(session, { observer: activityObserver, projectName: commandProject.name });
  const composed = lane.composed;
  const engineState = lane.engine && typeof lane.engine.activity === 'string' ? lane.engine.activity : 'unknown';
  const AV = workloadCompose.AVAILABILITY;
  const safe = composed.clearance === 'safe-to-clear';
  const ready = actor === 'master'
    ? safe && engineState === 'at-rest' && (composed.availability === AV.AVAILABLE || composed.availability === AV.WAITING)
    : safe && composed.availability === AV.AVAILABLE;
  return {
    ready,
    details: {
      workloadState: composed.availability,
      clearance: composed.clearance,
      engineState,
      reasons: Array.isArray(composed.reasons) ? composed.reasons.slice() : [],
      retryable: true
    }
  };
}

/**
 * Read the bound form of a `/command` request (#4406):
 * `{"chunkBoundaryClear": {"receiptId", "attempt", "sessionId"}}`, the clear one
 * recorded clear intent announces. It stands alone and carries no `command`, so
 * that a server without this form refuses it instead of typing an unbound
 * `/clear`.
 * @param {*} body - The request body
 * @returns {null|{error: string}|{receiptId: string, attempt: number, sessionId: number}} Null when the body is not of this form
 */
function _boundClearOf(body) {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'chunkBoundaryClear')) return null;
  const error = '`chunkBoundaryClear` stands alone in the body and holds exactly `receiptId`, `attempt` and `sessionId`.';
  const bound = body.chunkBoundaryClear;
  if (Object.keys(body).length !== 1 || !bound || typeof bound !== 'object') return { error };
  const { receiptId, attempt, sessionId, ...rest } = bound;
  const counts = (n) => Number.isSafeInteger(n) && n > 0;
  if (Object.keys(rest).length || typeof receiptId !== 'string' || !receiptId.trim() || !counts(attempt) || !counts(sessionId)) return { error };
  return { receiptId, attempt, sessionId };
}

/**
 * Why a bound clear may not go in now: its receipt, its attempt and its session
 * must all still be the ones the caller read. Read afresh on every call, since
 * other requests are answered while a clear waits for its pane.
 *
 * It names an attempt and does not use it up: two requests for one attempt both
 * pass until an outcome is recorded.
 * @param {object|null} project - The project row the URL names
 * @param {{receiptId: string, attempt: number, sessionId: number}} bound - From {@link _boundClearOf}
 * @returns {string|null} The reason, or null when everything still holds
 */
function _boundClearChanged(project, bound) {
  const receipt = project ? chunkBoundary.getChunkBoundaryReceipt(bound.receiptId) : null;
  if (!receipt || receipt.projectId !== project.id) return 'This project has no such chunk-boundary receipt.';
  if (receipt.supersededAt) return 'The receipt was superseded.';
  if (receipt.state !== 'clear_intent_sent') return `The receipt is at ${receipt.state}, so no clear is announced.`;
  if (receipt.clearAttempts !== bound.attempt) return `The receipt is at clear attempt ${receipt.clearAttempts}, not ${bound.attempt}.`;
  if (receipt.clearOutcome) return `Clear attempt ${bound.attempt} already ended as "${receipt.clearOutcome}".`;
  if (receipt.clearTargetSessionId !== bound.sessionId) return `The intent names session ${receipt.clearTargetSessionId}, not ${bound.sessionId}.`;
  const live = store.sessions.getActive(project.id);
  if (!live || live.id !== bound.sessionId) return `Session ${bound.sessionId} is no longer the project's active session.`;
  return null;
}

/**
 * The exact tmux key names `POST /api/sessions/:project/command`'s `rawKey`
 * field accepts (#3135, TC-Lane-D's interactive UTH double-click) —
 * `tmux.sendRawKey`'s own `send-keys` shell-out takes any string, so this
 * fixed list is what actually keeps a raw key a single, known, harmless
 * keystroke rather than an arbitrary tmux key-name/macro injection. `M-m`
 * (#3539) is tmux's own Meta/Alt-key syntax, delivering the chat composer's
 * Send Immediately (Alt+M) force-flush as one atomic keystroke.
 * The single-character choice keys (`1`-`5`, `y`, `n`, `p`) answer a CLI
 * gate's selector or y/n prompt (#3626): a modal TUI selector ignores a
 * bracketed paste, so a chosen option only lands as one bare keystroke.
 * @type {string[]}
 */
const RAW_KEY_ALLOWLIST = Object.freeze([
  'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'Escape', 'C-c', 'Enter', 'BSpace', 'Space', 'M-m',
  '1', '2', '3', '4', '5', 'y', 'n', 'p'
]);

/**
 * The raw keys that change what a session does rather than move within it,
 * each with the wording its caller-check refusals use. `M-m` (#3539)
 * force-flushes a queued prompt, and a bound project may do that to its own
 * pane. A choice key (#3626) answers a CLI gate: a trust prompt's `y`, or a
 * permission selector's "Always Allow", approves outright. That is the
 * operator's decision alone; a session sending it to its own pane would be
 * approving its own request, so no project binding may send one
 * (`ownProject: false`). Every other allowlisted key keeps the reach #3135's
 * UTH double-click gave it.
 * @type {Readonly<Record<string, {what: string, ownProject: boolean, ownProjectOnly: string, logEvent: string, fallbackAction: string,
 *   unauthenticated: string, machineClient: string, openToken: string, gateUnsupported: (gateState: string) => string}>>}
 */
const CALLER_GATED_RAW_KEYS = (() => {
  const gate = Object.freeze({
    what: 'A CLI gate answer',
    ownProject: false,
    ownProjectOnly: 'A CLI gate answer is the operator\'s to send; a project session may not answer a gate, its own '
      + 'included.',
    logEvent: 'Refused a CLI gate answer',
    fallbackAction: 'answer a CLI gate with a raw key',
    unauthenticated: 'Sign in to answer a CLI gate.',
    machineClient: 'A CLI gate answer is an operator\'s decision, and a local process is not one.',
    openToken: 'This install has no login, so a CLI gate answer must carry the anti-forgery token its dashboard '
      + 'was issued. Reload the dashboard and try again.',
    gateUnsupported: (gateState) => `A CLI gate cannot be answered while the login gate is "${gateState}". Resolve the gate first.`
  });
  return Object.freeze({
    'M-m': Object.freeze({
      what: 'Send Immediately (Alt+M)',
      ownProject: true,
      ownProjectOnly: 'Send Immediately (Alt+M) can only force-flush the target project\'s own queued prompt; a bound '
        + 'project may not force-flush another project\'s session.',
      logEvent: 'Refused a Send Immediately (M-m) force-flush',
      fallbackAction: 'force-flush a queued prompt with Send Immediately (Alt+M)',
      unauthenticated: 'Sign in to use Send Immediately (Alt+M).',
      machineClient: 'Send Immediately (Alt+M) is an operator\'s decision, and a local process is not one.',
      openToken: 'This install has no login, so Send Immediately (Alt+M) must carry the anti-forgery token '
        + 'its dashboard was issued. Reload the dashboard and try again.',
      gateUnsupported: (gateState) => `Send Immediately (Alt+M) cannot run while the login gate is "${gateState}". Resolve the gate first.`
    }),
    1: gate, 2: gate, 3: gate, 4: gate, 5: gate, y: gate, n: gate, p: gate
  });
})();

/** The durable audit event type a delegated launch's receipt is recorded under (#3716, Architect Gate 0 condition 6). */
const DELEGATED_LAUNCH_RECEIPT_EVENT = 'session.delegated_launch';

/**
 * Whether a delegated launch over `targetProject` must be refused because
 * its final lifecycle state is not settled: an active session, an open
 * #2073 governed lifecycle handoff, or a running wrap. Factored out (#3716
 * Round 3, PRR-A BLOCKING 2 / PRR-B BLOCKING 1) so the SAME check runs both
 * before and immediately after the route's own `await
 * launchWarmup.warmForLaunch(project)` -- a handoff or wrap can start
 * during that await, and re-validating right before the synchronous
 * `launchSession` call is what actually closes the window, not a single
 * check made before it.
 * @param {{id: number, name: string}} targetProject
 * @returns {{status: number, message: string, code: string, details?: object}|null}
 */
function _delegatedSettlementRefusal(targetProject) {
  const active = store.sessions.getActive(targetProject.id);
  if (active) {
    return { status: 409, message: `Session already active for "${targetProject.name}"`, code: 'CONFLICT' };
  }
  const openHandoff = lifecycleHandoff.getOpenForProject(targetProject.id);
  if (openHandoff) {
    return {
      status: 409,
      message: `"${targetProject.name}" has an open governed lifecycle handoff (${openHandoff.handoffId}, ${openHandoff.state}) — `
        + 'use its own launch-replacement step, never a plain delegated launch, while one is open.',
      code: 'LIFECYCLE_HANDOFF_OPEN', details: { handoffId: openHandoff.handoffId, state: openHandoff.state }
    };
  }
  let wrapRunning = false;
  try { wrapRunning = Boolean(wrapRunRegistry.get(targetProject.name).running); } catch { wrapRunning = true; } // prawduct:allow prawduct/broad-except -- an unreadable registry withholds a delegated launch, the same fail-closed posture _refuseAtRunningWrap already uses for the identical read
  if (wrapRunning) {
    return { status: 409, message: `A wrap is running for "${targetProject.name}" — its final lifecycle state is not yet settled.`, code: 'WRAP_RUNNING' };
  }
  return null;
}

/**
 * Persist a durable, test-covered audit receipt for a delegated (#2824/
 * #1578/Fleet Coordinator) launch admission or refusal -- the verified
 * caller, the target, the authorization basis, and (on success) the
 * resulting session identity, never a secret. Never thrown from: it is the
 * record OF the decision, not a gate on it, and `store.activity.log` itself
 * already never throws.
 * @param {object} input
 * @param {'admitted'|'refused'} input.outcome
 * @param {string} [input.code] - Stable refusal code, when `outcome` is `'refused'`.
 * @param {{kind: string, projectId?: number}} input.caller - From `sharedDocsAccess.resolveAccess`.
 * @param {number} input.targetProjectId
 * @param {string} input.targetProjectName
 * @param {string} input.basis - `'delegated-lifecycle'`, `'session-hierarchy'`, or `'fleet-coordinator'`.
 * @param {{id: number, launchId?: (string|null), startedAt?: string}} [input.session] - The launched session, on `'admitted'`.
 * @returns {void}
 */
function _recordDelegatedLaunchReceipt(input) {
  let launchId = null;
  if (input.session) {
    try {
      const sequence = store.launchSequences.getBySession(input.session.id);
      launchId = sequence ? sequence.launchId : null;
    } catch { /* best-effort only -- the receipt still records the session id either way */ } // prawduct:allow prawduct/broad-except -- the receipt is audit-only; an unreadable launch sequence must not block recording the decision it is reporting
  }
  store.activity.log({
    projectId: input.targetProjectId,
    sessionId: (input.session && input.session.id) || null,
    eventType: DELEGATED_LAUNCH_RECEIPT_EVENT,
    detail: {
      outcome: input.outcome,
      code: input.code || null,
      callerProjectId: input.caller && input.caller.kind === sharedDocsAccess.KINDS.PROJECT ? input.caller.projectId : null,
      callerKind: input.caller ? input.caller.kind : null,
      targetProjectId: input.targetProjectId,
      targetProjectName: input.targetProjectName,
      basis: input.basis,
      sessionId: (input.session && input.session.id) || null,
      launchId,
      startedAt: (input.session && input.session.startedAt) || null
    }
  });
}

/**
 * Register the session lifecycle routes on the shared route table.
 * @param {object} deps - What the handlers use that still lives in `server.js`.
 * @param {(res: object, args: {surface: string, subject: object}) => boolean} deps.controlRefused -
 *   Ask the durable HOLD/STOP gate before a governed mutation; true when refused and answered.
 * @param {(req: object, res: object, projectId: number|null, action: string, extra?: object) => boolean} deps.coordinatorGateRefused -
 *   Apply the coordinator epoch gate to a coordinator-authority mutation; true when refused.
 * @param {(action: string, logContext: object) => object} deps._startupPromptProofOptions -
 *   The operator-proof options the startup prompt's writes share.
 * @param {object} deps.activityObserver - The server's activity observer, which governed finalization reports to.
 * @returns {void}
 */
function register(deps) {
  const { controlRefused, coordinatorGateRefused, _startupPromptProofOptions, activityObserver } = deps;

  // POST /api/sessions/:project — Launch session
  route('POST', '/api/sessions/:project', async (_req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    if (!project) {
      return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    }
    // An unsettled TARGET rotation blocks every launch path, including the
    // operator and Master. Active epochs pass here; cross-project callers are
    // never compared with the target's bound thread (#3725).
    const initialTargetEpochRefusal = coordinatorRotation.targetLaunchGate(project.id);
    if (initialTargetEpochRefusal) return jsonResponse(res, initialTargetEpochRefusal.status, initialTargetEpochRefusal.body);
    // Preserve the ordinary self-target ordering: a rotating coordinator's
    // own launch is fenced before lifecycle authorization. Only a DIFFERENT
    // project's delegated call gets the narrower target fence below (#3725).
    if (_callerProjectId(_req) === project.id && coordinatorGateRefused(_req, res, project.id, 'launch')) return;
    // #2129: only the operator or the Project Master may launch a session —
    // never a project's own already-launched session, through this route.
    const lifecycleCaller = _requireSessionLifecycleCaller(_req, res, { action: 'launch', targetProject: project, allowOwnProject: false, body });
    if (!lifecycleCaller) {
      return;
    }
    // #3716, Architect Gate 0 conditions 2/5/6: a DELEGATED caller (#2824 /
    // #1578 / Fleet Coordinator -- `launchAuthorityBasis` is set only for
    // that cross-project admission path, never for the operator, the
    // Master, or a project launching itself) gets the narrow, governed
    // continuity shape: saved settings only, and conclusive proof the
    // target is actually free to receive a new session. Never applied to
    // the operator/dashboard's own existing authority path, which keeps
    // every override it already had.
    // #3716 Round 7 (PRR-B BLOCKING 1): `let`, not `const` -- the post-warmup
    // re-evaluation below can find a DIFFERENT basis now live than the one
    // that admitted this request originally (one basis revoked mid-warmup
    // while another independently-held one remains), and every receipt from
    // that point on must say the basis that is actually current, not the
    // stale one captured here.
    let launchAuthorityBasis = lifecycleCaller.launchAuthorityBasis || null;
    if (launchAuthorityBasis) {
      // #3725: the TARGET is not judged as though the cross-project caller
      // were that target's bound replacement thread. A companion cannot ever
      // carry another project's thread identity. It is blocked only while the
      // target rotation itself is unsettled; the CALLER below still passes the
      // full epoch/thread gate for its own project.
      const targetEpochRefusal = coordinatorRotation.targetLaunchGate(project.id);
      if (targetEpochRefusal) {
        _recordDelegatedLaunchReceipt({
          outcome: 'refused', code: targetEpochRefusal.body.code, caller: lifecycleCaller.caller,
          targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
        });
        return jsonResponse(res, targetEpochRefusal.status, targetEpochRefusal.body);
      }
      // #3716 Round 2 (PRR-B BLOCKING 1): the target-keyed gate just above
      // protects the TARGET's own rotation; it can never meaningfully bind a
      // CROSS-project delegate (`access.projectId` can never equal
      // `target.id` for a genuinely delegated call, so that gate alone always
      // reads as "target never rotated" from a delegate's point of view).
      // A delegate whose OWN project has rotated must ALSO be bound to its
      // own replacement thread before its delegated authority over ANOTHER
      // project is honored -- otherwise a different, unbound conversation
      // that merely knows the coordinator's project/launch id pair inherits
      // the delegated launch capability the real coordinator no longer has.
      if (lifecycleCaller.caller.kind === sharedDocsAccess.KINDS.PROJECT
        && coordinatorGateRefused(_req, res, lifecycleCaller.caller.projectId, 'launch')) {
        return;
      }
      // #3716 Round 3 (PRR-A/PRR-B): a strict ALLOWLIST, not a denylist of
      // specific override keys -- Round 2's denylist omitted `force`, which
      // the WebUI branch below (`body.force === true`) can use to force-clean
      // an existing SSH tunnel, a launch side effect beyond "saved settings
      // only." An allowlist closes this key and every other one not yet
      // named, present or future, by construction: only `continuityMode` is
      // ever accepted in the body, and no query string at all (not just
      // `?async=true`) -- a delegated caller's request is exactly
      // `{continuityMode: "continue"}`, nothing else, ever.
      const b = body || {};
      const ALLOWED_KEYS = new Set(['continuityMode']);
      const extraKey = Object.keys(b).find((k) => !ALLOWED_KEYS.has(k));
      const search = reqUrl(_req).search;
      const hasQueryString = typeof search === 'string' && search !== '' && search !== '?';
      if (extraKey || hasQueryString || b.continuityMode !== 'continue') {
        _recordDelegatedLaunchReceipt({
          outcome: 'refused', code: 'DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY', caller: sharedDocsAccess.resolveAccess(_req),
          targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
        });
        return errorResponse(res, 403,
          extraKey
            ? `A delegated launch (${launchAuthorityBasis}) may not send "${extraKey}" — only {continuityMode: "continue"} is accepted; the project's own saved settings are always used.`
            : (hasQueryString
              ? `A delegated launch (${launchAuthorityBasis}) may not carry a query string — only a plain POST with {continuityMode: "continue"} is accepted.`
              : 'A delegated launch requires {continuityMode: "continue"} exactly — no other continuity mode is accepted from a delegated caller.'),
          'DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY');
      }
      const settlementRefusal = _delegatedSettlementRefusal(project);
      if (settlementRefusal) {
        _recordDelegatedLaunchReceipt({
          outcome: 'refused', code: settlementRefusal.code, caller: sharedDocsAccess.resolveAccess(_req),
          targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
        });
        return errorResponse(res, settlementRefusal.status, settlementRefusal.message, settlementRefusal.code, settlementRefusal.details);
      }
    }

    // #3716 Round 3 (PRR-A BLOCKING 4, PRR-B BLOCKING 3): every refusal from
    // here on, for a delegated caller, also gets a durable receipt -- Round 2
    // only recorded the three refusals ABOVE (its own saved-settings/handoff/
    // wrap checks) and the one admission on the synchronous success path,
    // leaving the preflight gate and the whole `result.error` cascade below
    // (and the WebUI continuation further down) without one. A single
    // wrapper used at every remaining exit point in this handler, rather
    // than instrumenting each individually, is what makes "every terminal
    // path" actually true instead of "every path I remembered."
    function _refuseDelegated(status, message, code, details) {
      if (launchAuthorityBasis) {
        _recordDelegatedLaunchReceipt({
          outcome: 'refused', code, caller: sharedDocsAccess.resolveAccess(_req),
          targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
        });
      }
      return errorResponse(res, status, message, code, details);
    }

    // PRR-A R1 BLOCKING 3 (#3202): run the non-mutating preflight check
    // before any launch work starts, so a path/config problem
    // `launchSession` itself would otherwise only WARN about (a missing
    // path — #2401's `pathHealthWarning`, deliberately lenient for
    // `launchSession`'s own direct callers, confirmed by
    // `test/projects.test.js`'s "still launches... when the project path
    // no longer exists") or never check at all (a malformed
    // `.tangleclaw/project.json` — `launchSession` loads it with no
    // `onError`, so a parse failure silently falls back to defaults)
    // instead refuses HERE. Deliberately only at this boundary:
    // `launchSession`'s own behavior for every other caller (tests, the
    // CLI) is untouched.
    //
    // Gated on an ALLOWLIST of check ids, not "any preflight failure" —
    // `preflightSessionLaunch` ALSO re-derives several things
    // `launchSession` already checks and already has its own specific,
    // test-pinned status for (engine profile identity -> 409
    // `ENGINE_PROFILE_INVALID`; an existing session's tmux probe not
    // answering -> 503 `LIVENESS_UNKNOWN`; a STOPPED/HELD lane; a running
    // wrap) — short-circuiting on THOSE here, before `launchSession` runs,
    // changes their status/code out from under existing callers (confirmed
    // by actually running the suite: `test/api-sessions.test.js`'s own
    // `ENGINE_PROFILE_INVALID`/`LIVENESS_UNKNOWN` tests regressed to 400/
    // `LAUNCH_TIMEOUT` the first time this gate had no allowlist at all).
    // Those checks still run — inside `launchSession` itself, as they
    // always have, now enriched with the same `diagnostic` shape.
    //
    // `workspace_readable_by_tmux_server` is deliberately NOT in this list
    // (PRR-A R2 BLOCKING, #3202 R4): `lib/tmux.js#createSessionWithTccBootstrap`
    // (lines ~1395-1438) has its own recovery sequence — repair a dead
    // anchor, fall back to the default server, evict a stale TCC-authorized
    // server holding only the anchor, and bootstrap a fresh one via
    // Terminal.app — that runs EVEN when this check's own `readable ===
    // false` branch (server up, anchored, explicitly denied) fires, not
    // only the `null` (absent/dead-anchor) case R3 already excluded. Gating
    // on this check at all would preempt that whole sequence at the route
    // boundary every time. `workspace_readable` (this NODE PROCESS's own
    // readability, via a bounded external `ls`) has no such recovery path
    // and stays gated — an EACCES/EPERM there is genuinely not something
    // `launchSession` can repair, unlike a TCC-SERVER-specific mismatch.
    const PREFLIGHT_GATE_CHECK_IDS = new Set([
      'workspace_path_set', 'workspace_readable', 'workspace_is_directory',
      'project_config_readable',
      // `engine_authenticated` (#3202 PRR-A R2, BLOCKING 2) has no
      // existing `launchSession` counterpart to conflict with — `launchSession`
      // never checks engine auth state today — so it is safe to gate on,
      // unlike `engine_profile_resolved`/`engine_binary_available` above it.
      'engine_authenticated'
    ]);
    const preflightOptions = {};
    if (body && Object.prototype.hasOwnProperty.call(body, 'engineOverride')) preflightOptions.engineOverride = body.engineOverride;
    if (body && Object.prototype.hasOwnProperty.call(body, 'model')) preflightOptions.model = body.model;
    if (body && Object.prototype.hasOwnProperty.call(body, 'effort')) preflightOptions.effort = body.effort;
    const preflight = await sessions.preflightSessionLaunch(params.project, preflightOptions, true);
    const failedCheck = !preflight.ok && preflight.checks[preflight.checks.length - 1];
    if (!preflight.ok && failedCheck && PREFLIGHT_GATE_CHECK_IDS.has(failedCheck.id)) {
      // The check waited, so a delegated caller's authority may be gone, or rest on something else by now.
      const changedInCheck = launchAuthorityBasis ? askAgain() : null;
      if (changedInCheck) return changedInCheck.answer();
      return _refuseDelegated(_preflightStatus(preflight.code), preflight.message, preflight.code, {
        diagnostic: preflight,
        title: preflight.title,
        remediation: preflight.remediation,
        retryable: preflight.retryable,
        canEditProperties: preflight.canEditProperties,
        category: preflight.category
      });
    }

    // Stamp the session with the signed-in user, or null when no login is
    // required. The TangleClaw session is the only identity source (ADR 0016 OQ2).
    const owner = (_req.tcSession && _req.tcSession.username) || null;

    // #991, #1678: warm the CI verdict and the checkout facts OFF the event loop
    // before the synchronous launch reads them for the prime. Shared with the
    // operator bridge's consented launch, which must start a session the same way.
    await launchWarmup.warmForLaunch(project);

    // #3716 Round 3 (PRR-A BLOCKING 2, PRR-B BLOCKING 1) + Round 6
    // (Architect R-Gate BLOCKING 1): re-validate EVERYTHING the pre-warmup
    // checks above proved, immediately after the await, for a delegated
    // caller -- not just target settlement. A hierarchy grant, control
    // assignment, or Fleet Coordinator role can be revoked, and a
    // coordinator can rotate to a new thread, WHILE that await is pending;
    // the pre-warmup checks alone prove authority was current when the
    // request ARRIVED, never that it is still current when the launch
    // actually EXECUTES. Order: caller identity first (a caller whose own
    // session has already ended cannot hold any authority at all), then the
    // central evaluator (the grant/assignment/role itself), then both
    // coordinator epochs, then target settlement (unchanged from Round 3).
    /** A refusal of {@link askAgain}, not sent yet. */
    function refusal(status, error, code, details) {
      return { code, error, answer: () => errorResponse(res, status, error, code, details) };
    }
    /** The same for a refusal of the epoch gate. */
    function epochRefused({ status, body: answer }) {
      return { code: answer.code, error: answer.error, answer: () => jsonResponse(res, status, answer) };
    }
    /**
     * Everything the checks above proved, asked again. Used after each wait of
     * this launch: the check before it (#4359) when that refuses, the warm-up
     * here, and the start of the engine in `launchSession` (#4150).
     * @returns {{code: string, error: string, answer: () => void}|null} The refusal, its receipt written, or null.
     */
    function askAgain() {
      if (launchAuthorityBasis) {
        if (lifecycleCaller.caller.kind === sharedDocsAccess.KINDS.PROJECT) {
          const stillCurrent = store.sessions.getActive(lifecycleCaller.caller.projectId);
          if (!stillCurrent || stillCurrent.id !== lifecycleCaller.caller.sessionId) {
            _recordDelegatedLaunchReceipt({
              outcome: 'refused', code: 'LAUNCH_BINDING_INVALID', caller: lifecycleCaller.caller,
              targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
            });
            return refusal(403,
              'This request\'s delegated launch authority is no longer this project\'s current active session -- it ended or was '
                + 'replaced while the launch was warming up.', 'LAUNCH_BINDING_INVALID');
          }
        }
        let reEvaluated;
        try {
          reEvaluated = evaluateDelegatedLaunchAuthority(lifecycleCaller.caller.projectId, project);
        } catch (err) {
          if (!(err instanceof controlState.ControlError)) throw err;
          _recordDelegatedLaunchReceipt({
            outcome: 'refused', code: err.code, caller: lifecycleCaller.caller,
            targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
          });
          return refusal(err.status, err.message, err.code, err.details || {});
        }
        if (!reEvaluated.allowed) {
          _recordDelegatedLaunchReceipt({
            outcome: 'refused', code: 'DELEGATED_LAUNCH_AUTHORITY_REVOKED', caller: lifecycleCaller.caller,
            targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
          });
          return refusal(403,
            'Delegated launch authority for this project is no longer current -- the assignment, hierarchy grant, or Fleet '
              + 'Coordinator role it rested on was revoked, superseded, or expired while the launch was warming up.',
            'DELEGATED_LAUNCH_AUTHORITY_REVOKED');
        }
        // #3716 Round 7 (PRR-B BLOCKING 1): re-evaluation just proved authority
        // is current, but possibly under a DIFFERENT basis than the one that
        // admitted this request originally (one basis revoked mid-warmup while
        // another, independently-held one remains live) -- carry the LIVE
        // basis forward so every receipt and the success response from here on
        // name what is actually current, not what was true before the await.
        launchAuthorityBasis = reEvaluated.basis;
      }

      // #3725 R4/R5 (PRR-A/PRR-B): the target can enter a new unsettled
      // rotation while warmForLaunch awaits. This fence belongs to the TARGET,
      // so it runs for every caller. A delegated caller's synchronous authority
      // re-evaluation above deliberately precedes the receipt: if its preferred
      // basis changed during warmup, the refusal records the live basis, never
      // stale pre-warmup provenance. Operator/Master skip that work and arrive
      // here directly.
      const postWarmupTargetEpochRefusal = coordinatorRotation.targetLaunchGate(project.id);
      if (postWarmupTargetEpochRefusal) {
        if (launchAuthorityBasis) {
          _recordDelegatedLaunchReceipt({
            outcome: 'refused', code: postWarmupTargetEpochRefusal.body.code, caller: lifecycleCaller.caller,
            targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
          });
        }
        return epochRefused(postWarmupTargetEpochRefusal);
      }

      if (launchAuthorityBasis) {
        // The universal target fence immediately above already rechecked the
        // target after warmup. This second epoch is the delegated CALLER's own
        // full thread-bound gate.
        const epochRefusal = evaluateCoordinatorGate(_req, lifecycleCaller.caller.projectId, 'launch');
        if (epochRefusal) {
          _recordDelegatedLaunchReceipt({
            outcome: 'refused', code: epochRefusal.body.code, caller: lifecycleCaller.caller,
            targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
          });
          return epochRefused(epochRefusal);
        }
        const postWarmupRefusal = _delegatedSettlementRefusal(project);
        if (postWarmupRefusal) {
          _recordDelegatedLaunchReceipt({
            outcome: 'refused', code: postWarmupRefusal.code, caller: lifecycleCaller.caller,
            targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
          });
          return refusal(postWarmupRefusal.status, postWarmupRefusal.message, postWarmupRefusal.code, postWarmupRefusal.details);
        }
      }
      return null;
    }
    const changedInWarmup = askAgain();
    if (changedInWarmup) return changedInWarmup.answer();

    // The operator's own request carries the host they actually reached this
    // server on — better evidence than probing this machine, which names the box
    // rather than whatever proxy hostname they typed. Same trust gate as `owner`.
    const operatorTopology = sessionOwnership.resolveOperatorHost(_req.headers, store.config.load());
    const operatorHost = operatorTopology.host;
    // `source` is the only thing separating "no header sent" from "a header was
    // refused as duplicated, malformed or loopback". Without it a prime that says
    // the host is unknown is indistinguishable from one that never looked.
    log.debug('Resolved operator host for launch', {
      project: params.project, host: operatorHost, source: operatorTopology.source
    });

    const launchOptions = {
      primePrompt: body ? body.primePrompt : true,
      operatorHost,
      engineOverride: body ? body.engineOverride : null,
      mode: body ? body.mode : undefined,
      launchMode: body ? body.launchMode : undefined,
      continuityMode: body ? body.continuityMode : undefined,
      // Server-derived provenance only: Fleet Health may disregard the
      // companion's own `turn-in-flight` while that exact turn is launching
      // this coordinator (#3731). No request body field can nominate it.
      _launchingProjectId: launchAuthorityBasis && lifecycleCaller.caller.kind === sharedDocsAccess.KINDS.PROJECT
        ? lifecycleCaller.caller.projectId : null,
      // #1539: stranded wraps the operator acknowledges as part of this launch.
      acknowledgeStranded: body ? body.acknowledgeStranded : undefined,
      // #2401: proceed past a missing/placeholder-path warning the operator
      // has already seen and confirmed.
      confirmFreshStart: Boolean(body && body.confirmFreshStart === true),
      owner
    };
    // (#2188) The Launch modal's one-launch model/effort override.
    // `launchSession` tells "the Launch modal explicitly chose no model this
    // launch" (`{model: null}`) apart from "nothing was sent, use the
    // project's stored selection" via `hasOwnProperty` on its own `options`
    // — so these keys are added to `launchOptions` ONLY when the request
    // body actually carries them, exactly like `hasOwnProperty` would read
    // the body itself, never as `undefined` placeholders the way the other
    // fields above are. Setting `model: undefined` unconditionally (as
    // every field above does) would still count as "present" to
    // `hasOwnProperty` and silently drop the project's own stored
    // selection on every ordinary launch that sends no override at all.
    if (body && Object.prototype.hasOwnProperty.call(body, 'model')) launchOptions.model = body.model;
    if (body && Object.prototype.hasOwnProperty.call(body, 'effort')) launchOptions.effort = body.effort;

    // #3216 Pillar 2: `?async=true` or `body.async === true` opts into the
    // non-blocking launch path — every synchronous admission/preflight
    // check above (the lifecycle-caller gate, the preflight gate) still
    // runs exactly as it does today; only the slow, tmux-spawning half
    // moves off this request. Omitted or false, this route is 100%
    // unchanged — the `launchSession` call below is the same call it
    // always was.
    const wantsAsync = Boolean(body && body.async === true) || parseQuery(reqUrl(_req).search).async === 'true';
    if (wantsAsync) {
      // #3216 R2: the deferred launchSession call's own outcome arrives
      // long after this request's 202 already went out — nothing here can
      // respond to it. A webui === true outcome specifically still needs
      // its OWN continuation (launchWebuiSession) to ever actually start
      // the ClawBridge session, same as the synchronous path below; for
      // everything else this is log-only, matching every other
      // fire-and-forget continuation in this codebase.
      // #3216 R4: RETURNS the webui continuation's own promise (never
      // just fires it) — `launchSessionAsync` awaits whatever this
      // returns before releasing its single-flight claim (PRR-A R3's own
      // BLOCKING 2 finding), so a second call for this project arriving
      // while the WebUI session is still being set up is still refused.
      const onDeferredResult = (deferredResult) => {
        if (!deferredResult) return undefined;
        if (deferredResult.webui) {
          const webuiOpts = {
            force: body ? body.force === true : false,
            launchMode: body ? body.launchMode : null,
            owner
          };
          return sessions.launchWebuiSession(
            params.project, deferredResult._conn, deferredResult._engineId, deferredResult._engineProfile, deferredResult._project, webuiOpts
          ).then((webuiResult) => {
            if (webuiResult.error) {
              log.error('Deferred async WebUI launch continuation failed', { project: params.project, error: webuiResult.error });
              return;
            }
            _checkStrandedAfterLaunch(project);
            log.info('Deferred async WebUI launch completed', { project: params.project, sessionId: webuiResult.session.id });
          }).catch((err) => {
            log.error('Deferred async WebUI launch continuation threw', { project: params.project, error: err.message });
          });
        }
        if (deferredResult.error) {
          log.warn('Deferred async session launch refused or failed', { project: params.project, error: deferredResult.error, code: deferredResult.code || null });
          return undefined;
        }
        _checkStrandedAfterLaunch(project);
        return undefined;
      };
      // The launch comes after the answer, so the answer's end is not its end
      // (#4207): an update must not start in between.
      let workDone = null;
      const asyncResult = sessions.launchSessionAsync(params.project, launchOptions, async (deferredResult) => {
        try {
          await onDeferredResult(deferredResult);
        } finally {
          if (workDone) workDone();
        }
      });
      if (!asyncResult.accepted) {
        if (asyncResult.controlRefusal) {
          const r = asyncResult.controlRefusal;
          return errorResponse(res, r.status, r.message, r.code, _withDiagnostic(asyncResult, r.details));
        }
        if (asyncResult.code === 'ALREADY_STARTING' || (asyncResult.error && asyncResult.error.includes('already active'))) {
          return errorResponse(res, 409, asyncResult.error, asyncResult.code || 'CONFLICT', _withDiagnostic(asyncResult));
        }
        if (asyncResult.diagnostic) {
          return errorResponse(res, 404, asyncResult.error, 'NOT_FOUND', _withDiagnostic(asyncResult));
        }
        return errorResponse(res, 500, asyncResult.error, 'INTERNAL_ERROR', _withDiagnostic(asyncResult));
      }
      if (updateGate.isInstallCheckout(project.path)) workDone = updateGate.beginWork();
      return jsonResponse(res, 202, { status: asyncResult.status, async: true, project: asyncResult.project });
    }
    const result = await sessions.launchSession(params.project, launchOptions, { recheck: askAgain });

    // Web UI mode — delegate to async launch path
    if (result.webui) {
      // #3716 Round 6 (Architect R-Gate BLOCKING 2): `launchWebuiSession`
      // creates its session row only AFTER its own awaits (host/tunnel/
      // health/bridge work) settle -- until then `store.sessions.getActive`
      // sees nothing, so a second concurrent request for this SAME project
      // would pass every earlier check and enter this exact branch too,
      // starting a second tunnel/bridge session. `claimLaunchInFlight`
      // shares the SAME per-project claim `launchSessionAsync` already uses
      // to close this identical gap on its own path -- claimed here, before
      // the first await, for this synchronous continuation too; released in
      // a `finally` on the whole promise chain below, win or lose, so a
      // failed launch still frees the name for a genuine retry.
      if (!sessions.claimLaunchInFlight(params.project)) {
        return _refuseDelegated(409,
          `A WebUI launch is already in flight for "${params.project}" — wait for it to finish before retrying.`,
          'LAUNCH_IN_FLIGHT');
      }
      // Re-check target settlement now that the claim is held: the earlier
      // post-warmup check (if any) ran before this claim existed, so a
      // handoff/wrap race in that gap is still possible -- this is the LAST
      // settlement check before the side-effecting WebUI work actually starts.
      if (launchAuthorityBasis) {
        const underClaimRefusal = _delegatedSettlementRefusal(project);
        if (underClaimRefusal) {
          sessions.releaseLaunchInFlight(params.project);
          _recordDelegatedLaunchReceipt({
            outcome: 'refused', code: underClaimRefusal.code, caller: sharedDocsAccess.resolveAccess(_req),
            targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
          });
          return errorResponse(res, underClaimRefusal.status, underClaimRefusal.message, underClaimRefusal.code, underClaimRefusal.details);
        }
      }
      const launchOpts = {
        force: body ? body.force === true : false,
        // #210 Phase 2 — forward the launch-mode picker choice through to
        // launchWebuiSession so it can pre-create a ClawBridge session
        // with the matching permissionMode (resolved against the engine
        // profile's bridgePermissionMode mapping).
        launchMode: body ? body.launchMode : null,
        owner  // the webui session is stamped with the signed-in user too
      };
      sessions.launchWebuiSession(params.project, result._conn, result._engineId, result._engineProfile, result._project, launchOpts)
        .then((webuiResult) => {
          if (webuiResult.error) {
            const status = webuiResult.staleTunnel ? 409 : 500;
            const code = webuiResult.staleTunnel ? 'TUNNEL_CONFLICT' : 'INTERNAL_ERROR';
            // #3716 Round 3 (PRR-B BLOCKING 3): this branch answers through
            // raw res.writeHead/end, never errorResponse -- _refuseDelegated
            // doesn't apply here, so the receipt is recorded inline instead.
            if (launchAuthorityBasis) {
              _recordDelegatedLaunchReceipt({
                outcome: 'refused', code, caller: sharedDocsAccess.resolveAccess(_req),
                targetProjectId: project.id, targetProjectName: project.name, basis: launchAuthorityBasis
              });
            }
            const payload = { error: webuiResult.error, code };
            if (webuiResult.staleTunnel) payload.staleTunnel = webuiResult.staleTunnel;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
            return;
          }
          _checkStrandedAfterLaunch(project);
          if (launchAuthorityBasis) {
            _recordDelegatedLaunchReceipt({
              outcome: 'admitted', caller: sharedDocsAccess.resolveAccess(_req), targetProjectId: project.id,
              targetProjectName: project.name, basis: launchAuthorityBasis, session: webuiResult.session
            });
          }
          jsonResponse(res, 201, {
            sessionId: webuiResult.session.id,
            project: params.project,
            engine: webuiResult.session.engineId,
            sessionMode: 'webui',
            // The session row records the mode that actually took effect: the
            // requested one only when the ClawBridge pre-create succeeded.
            launchMode: webuiResult.session.launchMode || null,
            strandedUnchecked: result.strandedUnchecked || null,
            tmuxSession: null,
            primePrompt: null,
            startedAt: webuiResult.session.startedAt,
            iframeUrl: webuiResult.iframeUrl,
            ttydUrl: null,
            // A web UI launch starts no engine process on this host, so it never
            // has a private socket root. Null, as on a tmux launch whose engine
            // declares none: present, so a caller need not tell absent from none.
            privateTempRoot: null,
            // No engine starts on this host, so no launch-isolation check runs
            // and no override can apply. Present for the same reason as above.
            isolationOverride: null,
            // #2401: the webui branch returns before launchSession reaches the
            // path-health check at all, so there is no real answer to carry —
            // present and null for the same reason as the two fields above.
            pathHealthWarning: null,
            // #3507: a web UI launch is explicit-mode-only and picker-hidden
            // (#459) — `defaultLaunchMode` never applies here, so there is
            // never a real warning to carry. Present and null for the same
            // reason as the three fields above (key-set parity with the
            // tmux 201, test/private-temp-root.test.js).
            launchModeWarning: null
          });
        })
        .catch((err) => {
          _refuseDelegated(500, `Web UI launch failed: ${err.message}`, 'INTERNAL_ERROR');
        })
        .finally(() => sessions.releaseLaunchInFlight(params.project));
      return;
    }

    if (result.error) {
      // A refusal that carries a CODE is classified by it. The prose matching below
      // predates codes here and stays for the callers that still return only a
      // sentence, but nothing new should join them: a status code that depends on
      // the wording of a message changes when the message is improved.
      // #1861: a STOPPED lane (or an unreadable control store for a governed
      // one) refuses the launch with the gate's own status and bounded details.
      if (result.recheckRefusal) return result.recheckRefusal.answer();
      if (result.controlRefusal) {
        const r = result.controlRefusal;
        return _refuseDelegated(r.status, r.message, r.code, _withDiagnostic(result, r.details));
      }
      if (result.code === 'LIVENESS_UNKNOWN') {
        // 503, not 500: nothing internal failed. tmux — a dependency — did not
        // answer, this call changed nothing, and trying again once the server is
        // responsive is the remedy.
        return _refuseDelegated(503, result.error, result.code, _withDiagnostic(result));
      }
      // #1539: stranded wraps hold the launch. 409 with the items, so the client
      // can show them and resend the launch acknowledging each one. The other
      // codes are an acknowledgement in that resend that failed.
      if (result.code === 'STRANDED_WRAPS') {
        return _refuseDelegated(409, result.error, result.code, _withDiagnostic(result, { items: result.items }));
      }
      // #2233: the engine command could not be shown isolated from a background
      // process the engine shares between sessions, so no pane was created. 409
      // with the adapter's reason code and recovery, never a 500: nothing failed.
      if (result.code === 'LAUNCH_ISOLATION_UNVERIFIED') {
        return _refuseDelegated(409, result.error, result.code, _withDiagnostic(result, result.isolation));
      }
      // Train 21: the pane started and its session row did not. The code travels
      // so the dashboard can say whether a pane was left running.
      if (result.code === 'ORPHANED_LAUNCH' || result.code === 'LAUNCH_BIND_FAILED') {
        return _refuseDelegated(500, result.error, result.code, _withDiagnostic(result));
      }
      // #2128: the installed engine profile is not the profile that was asked
      // for (not a profile object, or no matching `id`). 409, not 500: nothing
      // internal failed and nothing was started; the profile file is what needs
      // repairing, and the message says how.
      if (result.code === 'ENGINE_PROFILE_INVALID') {
        return _refuseDelegated(409, result.error, result.code, _withDiagnostic(result));
      }
      // #3716 Round 7 (PRR-A BLOCKING 1): `launchSession` itself now honors
      // the shared per-project in-flight claim a WebUI continuation holds
      // through its own delayed session-row creation.
      if (result.code === 'LAUNCH_IN_FLIGHT' || result.code === 'LAUNCH_STOPPED') {
        return _refuseDelegated(409, result.error, result.code, _withDiagnostic(result));
      }
      // #4150: what the launch was decided on changed while its engine started.
      if (result.code === 'LAUNCH_INPUTS_CHANGED') {
        return _refuseDelegated(409, result.error, result.code, _withDiagnostic(result, { changed: result.changed || [] }));
      }
      const ackStatus = { BAD_REQUEST: 400, NOT_FOUND: 404, WRITE_FAILED: 500, UPDATE_RUNNING: 409 }[result.code];
      if (ackStatus) {
        return _refuseDelegated(ackStatus, result.error, result.code, _withDiagnostic(result));
      }
      if (result.error.includes('already active')) {
        return _refuseDelegated(409, result.error, 'CONFLICT', _withDiagnostic(result));
      }
      if (result.error.includes('not available')) {
        return _refuseDelegated(400, result.error, 'BAD_REQUEST', _withDiagnostic(result));
      }
      return _refuseDelegated(500, result.error, 'INTERNAL_ERROR', _withDiagnostic(result));
    }

    _checkStrandedAfterLaunch(project);
    if (launchAuthorityBasis) {
      _recordDelegatedLaunchReceipt({
        outcome: 'admitted', caller: sharedDocsAccess.resolveAccess(_req), targetProjectId: project.id,
        targetProjectName: project.name, basis: launchAuthorityBasis, session: result.session
      });
    }
    jsonResponse(res, 201, {
      sessionId: result.session.id,
      project: params.project,
      engine: result.session.engineId,
      sessionMode: result.session.sessionMode || 'tmux',
      launchMode: result.session.launchMode || null,
      tmuxSession: result.session.tmuxSession,
      primePrompt: result.primePrompt,
      startedAt: result.session.startedAt,
      iframeUrl: null,
      ttydUrl: result.ttydUrl,
      // #2401: present only when the project's folder looked missing or
      // placeholder-only — the launch still proceeded, this just gives the
      // operator the same warning unarchive would have refused on.
      pathHealthWarning: result.pathHealthWarning || null,
      // #1539: why the stranded-wrap check was skipped, or null when it ran.
      strandedUnchecked: result.strandedUnchecked || null,
      // #1904: whether the engine got its private socket root, and if not, which
      // path failed and the hand-run fix. Null for an engine that declares none.
      privateTempRoot: result.privateTempRoot || null,
      // #2229: the launch-isolation override this launch ran under, as the
      // launch reports it. Null for a launch that needed none.
      isolationOverride: result.isolationOverride || null,
      // #3507: null whenever the caller sent an explicit `body.launchMode`
      // (that choice always wins outright) or the configured default was
      // actually honored for this launch — never invented for the async
      // (202) path above, since this launch's outcome is already known here.
      launchModeWarning: (body && body.launchMode) ? null : _launchModeWarningFor(project, body ? body.engineOverride : null)
    });
  }, { gatedAction: 'launch' });

  // DELETE /api/sessions/:project — Kill session
  route('DELETE', '/api/sessions/:project', (_req, res, params, body) => {
    // #2129: only the operator or the Project Master may kill a session —
    // never a project's own already-launched session, through this route.
    const killProject = projects.getProjectRow(params.project);
    // #1578: kill is never delegable (session-hierarchy.js's own
    // RESERVED_SCOPES), so `_requireSessionLifecycleCaller` below already
    // refuses a configured superior the same as any other project caller —
    // this is purely a clearer, explicitly-named refusal for that one case,
    // checked first so it is never shadowed by the generic one.
    if (killProject && sessionHierarchy.isConfiguredSuperior(killProject, sharedDocsAccess.resolveAccess(_req))) {
      log.warn('Kill refused: a configured #1578 superior may never kill a session', { project: params.project });
      errorResponse(res, 403,
        'This project\'s configured session-hierarchy superior may direct wrap/clear within its delegated '
          + 'scopes, but may never kill a session — that stays operator/Admin-PM-only.', 'SUPERIOR_ACTION_FORBIDDEN');
      return;
    }
    if (!_requireSessionLifecycleCaller(_req, res, { action: 'kill', targetProject: killProject, allowOwnProject: false, body })) {
      return;
    }
    const passwordCheck = projects.checkDeletePassword(body ? body.password : undefined);
    if (!passwordCheck.allowed) {
      return errorResponse(res, 403, passwordCheck.error, 'FORBIDDEN');
    }

    const result = sessions.killSession(params.project, body ? body.reason : undefined);
    if (result.error) {
      if (result.error.includes('not found') || result.error.includes('No active')) {
        return errorResponse(res, 404, result.error, 'NOT_FOUND');
      }
      return errorResponse(res, 500, result.error, 'INTERNAL_ERROR');
    }

    // No session row to report: an orphaned pane was cleaned up (#105), or a
    // launch that was still waiting for its engine was stopped (#4150).
    if (result.reconciled || result.stoppedLaunch) {
      return jsonResponse(res, 200, {
        ok: true,
        project: params.project,
        ...(result.reconciled ? { reconciled: true } : {}),
        ...(result.stoppedLaunch ? { stoppedLaunch: true } : {})
      });
    }

    jsonResponse(res, 200, {
      ok: true,
      sessionId: result.session.id,
      project: params.project,
      durationSeconds: result.session.durationSeconds,
      status: result.session.status
    });
  });

  // GET /api/sessions/:project/status — Session status + idle detection
  // Asks tmux without holding the server's thread (#4417).
  route('GET', '/api/sessions/:project/status', async (_req, res, params) => {
    const status = await sessions.getSessionStatusAsync(params.project);
    if (!status) {
      return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    }
    // The startup admission gate's read of this session (#1633), so the
    // session page can show "Starting — step X of 4" / "Needs attention" /
    // "Ready" from the same poll that already carries `launchBlocker`.
    status.startupReadiness = sessions.activeStartupReadiness(store.projects.getByName(params.project));
    jsonResponse(res, 200, status);
  });

  // GET /api/sessions/:project/preflight — structured, non-mutating launch
  // readiness diagnostic (#3202). Same access check as /status above: a
  // project read is all either route needs, so neither does more.
  route('GET', '/api/sessions/:project/preflight', async (_req, res, params) => {
    if (!store.projects.getByName(params.project)) {
      return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    }
    jsonResponse(res, 200, await sessions.preflightSessionLaunch(params.project, {}, true));
  });

  // GET /api/sessions/:project/launch-check — read-only (#3716, Architect
  // Gate 0 condition 3): whether THIS verified caller currently holds
  // launch authority over the target, reported SEPARATELY from whether the
  // target is actually ready to be launched right now (an authorized
  // source can still be not-ready — e.g. a session is already active and
  // needs wrap/kill first). Calls `evaluateDelegatedLaunchAuthority`, the
  // EXACT SAME evaluator the mutating launch route (below) uses through
  // `_requireSessionLifecycleCaller` -- a `check` can never answer anything
  // the real launch would not also grant, and this reads live state only:
  // nothing here is cached or usable as a capability token, and the
  // mutating route re-evaluates the identical predicate at execution time,
  // never trusting a prior check. Discloses only `authorized`/`basis`/
  // `ready`/`readyReason` -- never the raw assignment, hierarchy config, or
  // fleet-coordinator role/path details those checks read along the way.
  route('GET', '/api/sessions/:project/launch-check', (req, res, params) => {
    const target = store.projects.getByName(params.project);
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');

    const targetEpochRefusal = coordinatorRotation.targetLaunchGate(target.id);
    if (targetEpochRefusal) return jsonResponse(res, targetEpochRefusal.status, targetEpochRefusal.body);

    // As on POST, keep the full gate for a coordinator checking itself. A
    // cross-project companion is judged against its own epoch later instead.
    if (_callerProjectId(req) === target.id && coordinatorGateRefused(req, res, target.id, 'launch')) return;

    // Same mechanical refusal as the mutating route -- checked first, before
    // `resolveAccess` even runs (lib/advisor.js#isAdvisorRequest's own
    // docstring explains why this lives inline rather than as a
    // `sharedDocsAccess.KINDS` value).
    if (advisor.isAdvisorRequest(req)) {
      return errorResponse(res, 403, 'The Advisor role may never launch, kill or wrap a session.', 'ADVISOR_SCOPE_VIOLATION');
    }

    const access = sharedDocsAccess.resolveAccess(req);
    let authorized = false;
    let basis = null;
    let failedPredicate = null;

    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
      authorized = true;
      basis = 'operator';
    } else if (access.kind === sharedDocsAccess.KINDS.MASTER) {
      const verdict = masterAuthority.evaluateLifecycleCall(store.config.load(), { headers: req.headers, action: 'launch' });
      authorized = verdict.allowed;
      basis = verdict.allowed ? 'master' : null;
    } else if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
      const current = store.sessions.getActive(access.projectId);
      if (!current || current.id !== access.sessionId) {
        return errorResponse(res, 403, 'This request\'s launch is not the project\'s current active session.', 'LAUNCH_BINDING_INVALID');
      }
      if (access.projectId === target.id) {
        // `allowOwnProject: false` on the mutating route means a project
        // never gets launch authority over itself through this path -- the
        // check must answer the identical way, never "authorized" here.
        authorized = false;
      } else {
        // #3716 Round 2 (PRR-B BLOCKING 1): the SAME caller-keyed epoch gate
        // the mutating route now applies -- see its own comment for why the
        // target-keyed gate above can never bind a cross-project delegate.
        if (coordinatorGateRefused(req, res, access.projectId, 'launch')) return;
        let evaluated;
        try {
          evaluated = evaluateDelegatedLaunchAuthority(access.projectId, target);
        } catch (err) {
          if (!(err instanceof controlState.ControlError)) throw err;
          return errorResponse(res, err.status, err.message, err.code, err.details || {});
        }
        authorized = evaluated.allowed;
        basis = evaluated.basis;
        failedPredicate = evaluated.failedPredicate;
      }
    } else {
      // Unbound/invalid caller identity: fail closed, same refusal the
      // generic launch-binding floor gives every other route in this family.
      return errorResponse(res, 403, 'A verified launch is required to check launch authority.', 'LAUNCH_BINDING_REQUIRED');
    }

    // Readiness is independent of authorization, and deliberately NOT the
    // same question `/preflight` answers above: `preflightSessionLaunch`
    // passes `existing_session_answers` for a genuinely live, already-active
    // session (it only detects an UNKNOWN liveness, not "something is
    // running") — exactly the authorized-but-not-ready gap condition 3 names.
    // A truly live session must relaunch through wrap, never this check.
    let ready = true;
    let readyReason = null;
    // #3716, Architect Gate 0 condition 4 (PRR-B BLOCKING 4): the resulting
    // identity of whatever session IS currently active, so a caller that
    // just saw an ambiguous POST response can reconcile "did my attempt
    // land" against this read -- never just a bare true/false.
    const activeTarget = store.sessions.getActive(target.id);
    if (activeTarget) {
      ready = false;
      readyReason = `"${params.project}" already has an active session — wrap or end it before relaunching.`;
    } else {
      const stopRefusal = sessions._stoppedLaunchRefusal(target);
      if (stopRefusal) {
        ready = false;
        readyReason = stopRefusal.error;
      } else {
        // #3716, Architect Gate 0 conditions 3/5 (PRR-B BLOCKING 3): the
        // same settlement facts the mutating route refuses a DELEGATED
        // launch on -- reported here too, for every caller, since a
        // governed handoff or a running wrap means "not ready" regardless
        // of who is asking.
        const openHandoff = lifecycleHandoff.getOpenForProject(target.id);
        if (openHandoff) {
          ready = false;
          readyReason = `"${params.project}" has an open governed lifecycle handoff (${openHandoff.handoffId}, ${openHandoff.state}) — its own launch-replacement step owns this, not a plain launch.`;
        } else {
          let wrapRunning = false;
          try { wrapRunning = Boolean(wrapRunRegistry.get(target.name).running); } catch { wrapRunning = true; } // prawduct:allow prawduct/broad-except -- an unreadable registry reads as not-ready, the same fail-closed posture the mutating route uses for the identical read
          if (wrapRunning) {
            ready = false;
            readyReason = `A wrap is running for "${params.project}" — its final lifecycle state is not yet settled.`;
          }
        }
      }
    }

    jsonResponse(res, 200, {
      project: params.project, authorized, basis, failedPredicate, ready, readyReason,
      // #3716 PRR-B BLOCKING 4: non-secret identity evidence for CLI/caller
      // reconciliation after a timeout or other ambiguous launch response --
      // never present when `ready` is true, since there is then no active
      // session to identify.
      activeSession: activeTarget ? { sessionId: activeTarget.id, startedAt: activeTarget.startedAt || null } : null
    });
  }, { gatedAction: 'launch' });

  // POST /api/sessions/:project/startup-prompt/fire — fire the current prompt at
  // one exact launch. Body: {sessionId, sequenceId, expectedRevision,
  // idempotencyKey}; the path project, session and sequence must agree. The
  // operator (strict write), or an agent session whose project the current
  // revision lists as a firer and which shares a project group with the target.
  // An out-of-scope target answers the same 404 as a missing one, and the denial
  // is recorded internally. Every fire is recorded in startup_prompt_fires; an
  // engine with no supported startupControl channel gets a typed 409, with no
  // fallback.
  route('POST', '/api/sessions/:project/startup-prompt/fire', async (req, res, params, body) => {
    // #2032: firing a startup prompt starts a turn in the coordinator's thread,
    // so it is judged by the epoch gate like a typed command.
    const gatedProject = store.projects.getByName(params.project);
    if (gatedProject && coordinatorGateRefused(req, res, gatedProject.id, 'session-command')) return;
    const access = sharedDocsAccess.resolveAccess(req);
    let clearance = 'project-binding';
    if (access.kind === 'operator') {
      const proof = _requireOperatorWrite(req, res,
        _startupPromptProofOptions('fire the startup prompt', { project: params.project }));
      if (!proof) return;
      clearance = proof.clearance;
    } else {
      const refusal = sharedDocsAccess.projectRefusalFor(access, sharedDocsAccess.NEEDS.OWN_PROJECT);
      if (refusal) return errorResponse(res, refusal.status, refusal.message, refusal.code);
    }
    const b = body && typeof body === 'object' ? body : {};
    // #1861 — the startup prompt is opaque injected work: a held lane takes none.
    const fireProject = store.projects.getByName(params.project);
    if (fireProject && controlRefused(res, { surface: 'startup-prompt-fire', subject: { kind: 'target', projectId: fireProject.id } })) return;
    const result = await startupPrompt.fire({
      projectName: params.project,
      sessionId: b.sessionId,
      sequenceId: b.sequenceId,
      expectedRevision: b.expectedRevision,
      idempotencyKey: b.idempotencyKey,
      caller: access,
      clearance
    });
    if (result.status >= 400) {
      log.warn('Startup prompt fire refused', { project: params.project, code: result.body.code, caller: access.kind });
      return errorResponse(res, result.status, result.body.error, result.body.code, result.body);
    }
    jsonResponse(res, result.status, result.body);
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/command — Inject command
  route('POST', '/api/sessions/:project/command', async (_req, res, params, sent) => {
    // #4406: a clear bound to a recorded intent is the fixed text `/clear` from
    // here on, held to every check an ordinary one meets and to its binding.
    // Its form is judged first, which says nothing about the target.
    const bound = _boundClearOf(sent);
    if (bound && bound.error) return errorResponse(res, 400, bound.error, 'BAD_REQUEST');
    const body = bound ? { command: '/clear' } : sent;
    // #2032: typing into a coordinator's pane can hand it new work, so a
    // coordinator bound to a rotation epoch is typed into only from its bound
    // replacement (or by the operator), and not at all while it reconciles. The
    // rotation's own /clear does not come through here.
    const commandProject = store.projects.getByName(params.project);
    // #3687 (Round 1 M1): a slash command from anyone but the operator is
    // decided on the caller's authority before ANY target-scoped gate below
    // can answer it. Every caller without that authority, and every slash
    // command but an exact `/clear`, gets the same 403 whatever the target's
    // state (fenced, held, stopped, busy, ready), so a refusal is never an
    // oracle for it. An admitted `/clear` still meets every gate below, then
    // `_clearReadiness`. Raw keys, ordinary commands and the operator keep
    // the order they always had. `_clearAuthority` runs once per request:
    // its Master path writes the one authority receipt that call gets.
    const access = sharedDocsAccess.resolveAccess(_req);
    let clearAuthority = null;
    if (!(body && typeof body.rawKey === 'string') && body && typeof body.command === 'string'
      && /^\s*\//.test(body.command) && access.kind !== sharedDocsAccess.KINDS.OPERATOR) {
      clearAuthority = { authorized: false, actor: null };
      try {
        if (/^\s*\/clear\s*$/.test(body.command) && commandProject) clearAuthority = _clearAuthority(_req, access, commandProject);
      } catch (err) {
        if (!(err instanceof controlState.ControlError)) throw err;
        return errorResponse(res, err.status, err.message, err.code, err.details || {});
      }
      if (!clearAuthority.authorized) {
        return errorResponse(res, 403,
          'A command beginning with "/" runs a slash command in the recipient session and is refused from '
            + 'anyone but the operator.', 'SLASH_COMMAND_OPERATOR_ONLY');
      }
    }
    if (commandProject && coordinatorGateRefused(_req, res, commandProject.id, 'session-command')) return;
    // Checked before the startup admission gate below (#1633 R2 Fix 4): a held
    // or stopped lane answers 423 CONTROL_HELD/CONTROL_STOPPED either way, and
    // must keep doing so once a session with no bound launch sequence starts
    // failing the readiness gate closed instead of open — a held lane should
    // never read as merely "not ready yet".
    if (commandProject && controlRefused(res, { surface: 'session-command', subject: { kind: 'target', projectId: commandProject.id } })) return;

    // #4406: only a caller admitted above learns anything of the receipt.
    const bindingRefusal = () => {
      const changed = bound && _boundClearChanged(commandProject, bound);
      return changed ? { message: `The clear no longer matches its recorded intent. ${changed}`, code: 'CLEAR_BINDING_CHANGED', details: {} } : null;
    };
    const changedAlready = bindingRefusal();
    if (changedAlready) return errorResponse(res, 409, changedAlready.message, changedAlready.code, changedAlready.details);

    // #3135 (TC-Lane-D, cross-lane contract via TC-Lane-PM, 2026-11-17):
    // a double-click interactive UTH raw key (`public/v6-shell.js`) — a
    // single tmux keystroke, never a typed command, so it skips every
    // check below this point that is about `body.command` specifically
    // (the length cap, the slash-command gate, the sender stamp): none of
    // those describe what a raw key is. Still gated by the two checks
    // already run above (the coordinator epoch fence and the durable
    // HOLD/STOP gate), the same as every other mutation this route makes.
    if (body && typeof body.rawKey === 'string') {
      if (!RAW_KEY_ALLOWLIST.includes(body.rawKey)) {
        return errorResponse(res, 400, `rawKey must be one of ${RAW_KEY_ALLOWLIST.join(', ')}.`, 'INVALID_RAW_KEY');
      }
      // #3539 (PRR-B BLOCKING, Ruling A3539-R5): `M-m` force-flushes a
      // queued CLI prompt into the live pane -- a real state-changing
      // effect none of the other allowlisted navigation keys has -- so it
      // alone needs its own caller check here, before any session lookup or
      // tmux call. Same shape as the `priority` force-send above (#3083):
      // own-project exact (never `canChangeProject`'s looser
      // fleet/sibling/delegated question -- a bound project may force-flush
      // only its OWN queued prompt) or a genuine operator write with the
      // launch-binding exclusion, because `resolveAccess` alone reads a
      // dashboard-shaped request from a project session as the operator.
      // `resolveBinding` (not `resolveAccess`) is read here so a request
      // that carries a launch binding is judged by it even when the SAME
      // request is also dashboard/operator-shaped. #3626's CLI gate choice
      // keys take the same check (CALLER_GATED_RAW_KEYS says why). The other
      // allowlisted keys (#3135's UTH double-click) keep their prior,
      // unauthenticated-by-this-gate reach -- unchanged on purpose.
      const gated = Object.prototype.hasOwnProperty.call(CALLER_GATED_RAW_KEYS, body.rawKey)
        ? CALLER_GATED_RAW_KEYS[body.rawKey] : null;
      if (gated && commandProject) {
        const binding = sharedDocsAccess.resolveBinding(_req);
        if (binding.kind === sharedDocsAccess.KINDS.PROJECT) {
          if (!gated.ownProject) return errorResponse(res, 403, gated.ownProjectOnly, 'RAW_KEY_OPERATOR_ONLY');
          if (binding.projectId !== commandProject.id) {
            return errorResponse(res, 403, gated.ownProjectOnly, 'RAW_KEY_OWN_PROJECT_ONLY');
          }
        } else {
          const proof = _requireOperatorWriteExcludingLaunchBinding(_req, res, {
            logEvent: gated.logEvent,
            logContext: { project: params.project, rawKey: body.rawKey },
            fallbackAction: gated.fallbackAction,
            sameOriginWhat: gated.what,
            unauthenticated: gated.unauthenticated,
            machineClient: gated.machineClient,
            openToken: gated.openToken,
            gateUnsupported: gated.gateUnsupported
          });
          if (!proof) return;
        }
      }
      const session = commandProject && store.sessions.getActive(commandProject.id);
      if (!session) return errorResponse(res, 404, `No active session for project "${params.project}".`, 'NOT_FOUND');
      // After the text asked for before it. The lane can be held, and the
      // session end, in that time.
      await tmux.paneFree(session.tmuxSession);
      if (controlRefused(res, { surface: 'session-command', subject: { kind: 'target', projectId: commandProject.id } })) return;
      if (store.sessions.get(session.id).status !== store.SESSION_STATUS.ACTIVE) {
        return errorResponse(res, 404, `The session of project "${params.project}" has ended.`, 'NOT_FOUND');
      }
      tmux.sendRawKey(session.tmuxSession, body.rawKey);
      return jsonResponse(res, 200, { ok: true, project: params.project, rawKey: body.rawKey });
    }

    if (!body || !body.command) {
      return errorResponse(res, 400, 'command is required', 'BAD_REQUEST');
    }
    if (body.command.length > 4096) {
      return errorResponse(res, 400, 'Command exceeds maximum length of 4096 characters', 'BAD_REQUEST');
    }

    // #2402 (1): a leading `/` runs as a slash command in the RECIPIENT before
    // it is read as a message — a peer session or the Master injecting
    // "[DIRECT INPUT ...] /clear" (or any other slash command) would act on
    // the recipient's pane, not merely be read by it. Refused for anyone the
    // verified-caller resolver does not say is the operator — EXCEPT a
    // governed `/clear` from a delegated Fleet Coordinator/ProjectManager
    // (#2824, Rule #285 §5) or the Project Master (#3707), and only while the
    // target lane itself is ready for it. The refusal is decided at the top of
    // this route, before any target-scoped gate (#3687); what remains here is
    // the admitted `/clear`'s readiness. Whitespace ahead of the slash does
    // not excuse it, since the recipient's own TUI strips leading whitespace
    // the same way a human's paste would.
    // #3126: declared here, not inside the gate below, so it is still in
    // scope at the sender-stamp line further down: a governed `/clear` is the
    // one delegated-sender case that must NOT carry a sender stamp, since
    // `/clear` is a slash command the pane runs as typed, and a prepended
    // stamp line would run as part of it.
    let governedClear = false;
    // #3687: an authorized caller whose target is not ready yet (still
    // settling, busy, do-not-clear, no current receipt) is told so, as a
    // retryable conflict naming the lane's composed state, never as a
    // permission refusal it would misread as permanent.
    const clearRefusal = () => {
      if (!clearAuthority) return null;
      const readiness = _clearReadiness(commandProject, activityObserver, clearAuthority.actor);
      if (readiness.ready) return null;
      return {
        message: `"${commandProject.name}" is not safe to clear right now (${readiness.details.workloadState}, `
          + `${readiness.details.clearance}, engine ${readiness.details.engineState}). `
          + (readiness.details.retryable ? 'Retry once the lane settles.' : 'It has no active session to clear.'),
        code: 'TARGET_NOT_SAFE_TO_CLEAR',
        details: readiness.details
      };
    };
    // `clearAuthority` is set (and authorized; anything else was refused at
    // the top of this route) only for a non-operator's exact `/clear`.
    if (clearAuthority) {
      const refusal = clearRefusal();
      if (refusal) return errorResponse(res, 409, refusal.message, refusal.code, refusal.details);
      governedClear = true;
      if (clearAuthority.actor === 'master') {
        log.info('Admin-PM /clear admitted', {
          project: commandProject.name, actor: 'master', authorityGeneration: clearAuthority.generation
        });
      }
    }

    // #3083: `priority: true` is the operator's force-send. It skips the two
    // admission waits ordinary work queues behind (the startup readiness gate
    // below and `injectCommand`'s model-admission hold), and nothing else: a
    // HOLD/STOP, an engine startup dialog and a running wrap still refuse it,
    // since typing over any of those is unsafe whoever sends it. Only a
    // proven operator may ask, with the launch-binding exclusion, because
    // `resolveAccess` alone reads a dashboard-shaped request from a project
    // session as the operator. Anyone else asking is refused, never silently
    // sent at ordinary priority.
    let priority = false;
    if (body.priority !== undefined && body.priority !== false) {
      if (body.priority !== true) return errorResponse(res, 400, '`priority` must be a boolean.', 'BAD_REQUEST');
      const proof = _requireOperatorWriteExcludingLaunchBinding(_req, res, {
        logEvent: 'Refused a priority command',
        logContext: { project: params.project },
        fallbackAction: 'force-send a priority message',
        sameOriginWhat: 'A priority command',
        unauthenticated: 'Sign in to force-send a priority message.',
        machineClient: 'A priority force-send is an operator\'s decision, and a local process is not one.',
        openToken: 'This install has no login, so a priority force-send must carry the anti-forgery token its '
          + 'dashboard was issued. Reload the dashboard and try again.',
        gateUnsupported: (gateState) => `A priority message cannot be force-sent while the login gate is "${gateState}". Resolve the gate first.`
      });
      if (!proof) return;
      priority = true;
    }

    // #3673: a Codex launch whose model was never observed (its reconcile
    // window closed before any turn ran) writes nothing a recheck can read
    // until a first turn runs -- and both gates below refused that turn, so
    // the hold could never clear. An operator's own send may be that turn,
    // only while the hold rests on nothing having been observed (a model the
    // engine was seen running, matching or not, still refuses), and only on
    // the same full operator proof a priority send needs. Asked only of a
    // request already shaped like the operator's, so a peer's send to a held
    // lane keeps its retryable 409 rather than meeting an operator refusal.
    let operatorFirstTurn = false;
    if (!priority && access.kind === sharedDocsAccess.KINDS.OPERATOR && sessions.activeModelHoldIsUnobservedOnly(commandProject)) {
      const proof = _requireOperatorWriteExcludingLaunchBinding(_req, res, {
        logEvent: 'Refused an operator first turn past an unobserved model hold',
        logContext: { project: params.project },
        fallbackAction: 'send the first turn to a session whose launch model is not yet observed',
        sameOriginWhat: 'A first turn to a session held for an unobserved launch model',
        unauthenticated: 'Sign in to send the first turn to this session.',
        machineClient: 'Sending the turn that clears a model-verification hold is an operator\'s decision, and a local process is not one.',
        openToken: 'This install has no login, so this send must carry the anti-forgery token its dashboard was issued. '
          + 'Reload the dashboard and try again.',
        gateUnsupported: (gateState) => `This session's first turn cannot be sent while the login gate is "${gateState}". Resolve the gate first.`
      });
      if (!proof) return;
      operatorFirstTurn = true;
    }

    // The startup admission gate (#1633): ordinary task work waits for the
    // session's current launch sequence to be READY, so it is never typed
    // into a pane still mid-prime or sitting on an uncleared recovery.
    // `startupIntervention: true` is the dialog/recovery/auth sender's own
    // escape hatch — those sends ARE the thing clearing the launch, so they
    // cannot wait behind it. An operator's priority send (#3083) skips it too,
    // and an operator first turn (#3673) skips exactly its model-unverified
    // blocker and nothing else.
    const startupRefusal = () => {
      if (body.startupIntervention === true || priority) return null;
      const readiness = sessions.activeStartupReadiness(commandProject);
      if (readiness.state === 'ready' || (operatorFirstTurn && readiness.blocker === 'model-unverified')) return null;
      return {
        message: `This session's launch is not yet ready (${readiness.state}).`,
        code: 'STARTUP_NOT_READY',
        details: { startupReadiness: readiness }
      };
    };
    const notReady = startupRefusal();
    if (notReady) return errorResponse(res, 409, notReady.message, notReady.code, notReady.details);

    // #2402 (2): without a stamp, text typed by a verified peer project or the
    // Master is indistinguishable in the pane from the operator's own typing.
    // The stamp is a line the SERVER prepends from the verified caller
    // `resolveAccess` already proved — never from anything in `body` — so the
    // sender cannot choose or omit it. The operator gets no stamp: it is
    // already distinguished by needing none. Passed as `serverPrefix` rather
    // than concatenated here: `injectCommand`'s own 4096-char cap checks
    // `body.command` alone that way, so a documented-size submission from a
    // verified peer cannot fail only because the stamp pushed it over a limit
    // that was never about the stamp.
    // #3126: a governed `/clear` is the one exception — it runs as a slash
    // command in the recipient's own pane, so a prepended stamp line would
    // be typed as part of the command rather than merely labeling it.
    const senderStamp = governedClear ? null : _verifiedSenderStamp(access);

    // Typing does not hold the server's thread (#4139), so other requests are
    // answered meanwhile: the session is settled here, and what was decided
    // above about its lane is asked again right before the text goes in.
    const target = commandProject ? store.sessions.getActive(commandProject.id) : null;
    const result = await sessions.injectCommandAsync(params.project, body.command, {
      sessionId: target ? target.id : null,
      enter: body.enter !== false,
      serverPrefix: senderStamp,
      priority,
      operatorFirstTurn,
      queue: true,
      recheck: () => {
        const laneRefusal = bindingRefusal() || clearRefusal() || startupRefusal();
        return laneRefusal && { ok: false, error: laneRefusal.message, laneRefusal };
      }
    });

    if (!result.ok && result.laneRefusal) {
      const r = result.laneRefusal;
      return errorResponse(res, 409, r.message, r.code, r.details);
    }
    if (!result.ok && result.controlRefusal) {
      const r = result.controlRefusal;
      return errorResponse(res, r.status, r.message, r.code, r.details);
    }
    if (!result.ok && result.startupDialog) {
      // The send was withheld for an engine startup dialog (#2128): one on the
      // pane, a recorded blocker not yet positively cleared, or a half-drawn
      // frame. Nothing failed, and the caller needs to know which dialog.
      return errorResponse(res, 409, result.error, 'STARTUP_DIALOG', { startupDialog: result.startupDialog });
    }
    if (!result.ok && result.wrapRunning) {
      // The send was withheld because the project's wrap is running (#2269):
      // nothing failed, the same way a startup dialog withholding it is not a
      // failure — the caller needs to know a wrap, not an error, is why.
      return errorResponse(res, 409, result.error, 'WRAP_RUNNING', { wrapRunning: result.wrapRunning });
    }
    if (!result.ok && result.code === 'MODEL_ADMISSION_HELD') {
      // #3673: a session held until its launch model is verified is a state
      // the caller can act on (re-verify, take a turn, relaunch), never a
      // server fault: answered 409, as the startup gate above answers it.
      return errorResponse(res, 409, result.error, 'MODEL_ADMISSION_HELD', { modelAdmission: result.modelAdmission });
    }
    if (!result.ok) {
      if (/not found|No active|is not active/.test(result.error)) {
        return errorResponse(res, 404, result.error, 'NOT_FOUND');
      }
      return errorResponse(res, 500, result.error, 'INTERNAL_ERROR');
    }

    // #3830: a submitted `/clear` replaces the context in the pane while the
    // session, launch and pane stay the same, so the wake monitor is told:
    // what it observed belongs to the context that is gone.
    if (target && body.enter !== false && /^\s*\/clear\s*$/.test(body.command)) {
      const cleared = store.sessions.getActive(commandProject.id);
      if (cleared && cleared.id === target.id) medusaWake.noteContextCleared(cleared.id);
    }

    // #2402 (3): a 200 used to mean only "this was typed" — nothing told the
    // sender it actually went in, as whom, or when. The receipt names the
    // verified caller the stamp (if any) was drawn from, so a peer session
    // can confirm its own identity reached the pane correctly.
    jsonResponse(res, 200, {
      ok: true,
      project: params.project,
      command: body.command,
      receipt: {
        submittedAt: new Date().toISOString(),
        stamped: senderStamp !== null,
        priority,
        operatorFirstTurn,
        verifiedCaller: _verifiedCallerSummary(access)
      }
    });
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'session-command' });

  // POST /api/sessions/:project/finalize — Governed headless finalization (#2027).
  // A reconciled, clean, drained session is retired by itself or by the principal
  // its assignment names in `authority.lifecycle`, with no drawer, no wrap
  // pipeline and no git. Every precondition and the order they are checked in live
  // in `lib/session-finalize.js`; `tc finalize` is the client. Unlike
  // `/wrap/complete`, the caller must be a verified launch and must name the
  // session, and a repeat after success answers the same outcome again.
  route('POST', '/api/sessions/:project/finalize', async (req, res, params, body) => {
    // The coordinator epoch fence (#2032): ending a lane is a wrap of that lane,
    // and a coordinator exercising lifecycle authority over another lane is
    // exercising control authority, so a rotating coordinator is fenced as both.
    const finalizeProject = store.projects.getByName(params.project);
    if (finalizeProject && coordinatorGateRefused(req, res, finalizeProject.id, 'wrap')) return;
    const finalizeCaller = _callerProjectId(req);
    if (finalizeCaller !== null && (!finalizeProject || finalizeCaller !== finalizeProject.id)
        && coordinatorGateRefused(req, res, finalizeCaller, 'control-mutate')) return;
    const result = await sessionFinalize.finalize({ req, projectName: params.project, body, observer: activityObserver });
    if (!result.ok) return errorResponse(res, result.status, result.message, result.code, result.details);
    return jsonResponse(res, result.status, result.body);
  }, { gatedAction: 'wrap' });

  // GET /api/sessions/:project/peek — Peek at terminal output. Polled by
  // every open session page, and `full=true` carries the whole scrollback,
  // so it travels as `GET /api/projects` does (#4072): gzip when the client
  // accepts it, a weak ETag, a bodiless 304 to a poll that already holds
  // these lines (#4350). A client that accepts no compression gets the
  // same bytes as before.
  route('GET', '/api/sessions/:project/peek', async (req, res, params) => {
    const urlObj = reqUrl(req);
    const query = parseQuery(urlObj.search);
    const full = query.full === 'true';
    const lines = query.lines ? parseInt(query.lines, 10) : 5;
    // #3661: `composer=1` opts in to the composer's own reading ({state, text}),
    // which sees the dim suggested prompt the captured lines cannot.
    const composer = query.composer === '1';

    const result = await sessions.peek(params.project, composer ? { lines, full, composer } : { lines, full });
    // "tmux did not answer" is not "there is no such pane" (#4417).
    if (result.unanswered) return errorResponse(res, 503, result.error, 'LIVENESS_UNKNOWN');
    if (result.error) {
      return errorResponse(res, 404, result.error, 'NOT_FOUND');
    }

    const body = {
      lines: result.lines,
      project: params.project,
      tmuxSession: result.tmuxSession,
      alternateScreen: result.alternateScreen || false
    };
    if (composer && result.composer) body.composer = { state: result.composer.state, text: result.composer.text };
    await projectListDelivery.sendJson(req, res, 200, body);
  });

  // GET /api/sessions/:project/clipboard — the newest tmux buffer, i.e. what the
  // operator last copied in the terminal (#438). Touch devices have no Option
  // key for the #431 local-selection gesture, so this is their copy path: the
  // TUI's own copy sets a tmux buffer server-side, and the session page hands
  // it to the browser clipboard. Every refusal is a 404 with the reason and a
  // code the client can name — "nothing to copy yet" is not "session gone".
  route('GET', '/api/sessions/:project/clipboard', (_req, res, params) => {
    const result = sessions.clipboard(params.project);
    if (result.error) {
      return errorResponse(res, 404, result.error, result.code || 'NOT_FOUND');
    }

    jsonResponse(res, 200, {
      text: result.text,
      chars: result.text.length,
      project: params.project,
      tmuxSession: result.tmuxSession
    });
  });

  // GET /api/sessions/:project/history — Session history
  route('GET', '/api/sessions/:project/history', (req, res, params) => {
    const urlObj = reqUrl(req);
    const query = parseQuery(urlObj.search);

    const result = sessions.getSessionHistory(params.project, {
      limit: query.limit ? parseInt(query.limit, 10) : 20,
      status: query.status || undefined
    });

    if (result.error) {
      return errorResponse(res, 404, result.error, 'NOT_FOUND');
    }

    jsonResponse(res, 200, {
      sessions: result.sessions,
      total: result.total
    });
  });

  // #2352: durable scoped permission requests (Architect Ruling A475-W2C-TRUST,
  // confirmed A475-W2C-R1). The record and its state machine live in
  // `lib/permission-requests.js`; these four routes are its HTTP surface.

  /**
   * Translate a `{ok, code, message, request}` result from
   * `lib/permission-requests.js` into an HTTP response. `request` (present on
   * both success and most failures) is always serialized camelCase, exactly
   * as that module returns it.
   * @param {http.ServerResponse} res
   * @param {object} result
   * @returns {void}
   */
  function _respondPermissionResult(res, result) {
    if (result.ok) return jsonResponse(res, result.replay ? 200 : 201, result);
    const status = {
      PERMISSION_REQUEST_NOT_FOUND: 404,
      PERMISSION_REQUEST_EXPIRED: 409,
      PERMISSION_LAUNCH_SUPERSEDED: 409,
      PERMISSION_DECISION_CONFLICT: 409,
      PERMISSION_SCOPE_MISMATCH: 409,
      PERMISSION_BRIDGE_DUPLICATE_DECISION: 409,
      PERMISSION_BRIDGE_BODY_MISMATCH: 409,
      PERMISSION_BRIDGE_DECISION_AMBIGUOUS: 409,
      PERMISSION_BRIDGE_DECISION_MISMATCH: 409,
      AMBIGUOUS_PERMISSION_REPLY: 400,
      PERMISSION_DECISION_INVALID: 400,
      PERMISSION_SCOPE_BUNDLED: 400,
      PERMISSION_REQUEST_INVALID: 400,
      PERMISSION_BRIDGE_UNAUTHORIZED: 403,
      PERMISSION_BRIDGE_BODY_UNAVAILABLE: 409
    }[result.code] || 400;
    return errorResponse(res, status, result.message, result.code, { recovery: result.recovery, request: result.request });
  }

  /**
   * Whether this caller may read a permission request belonging to `projectId`:
   * the Operator, the Master, or that project's own verified launch.
   * @param {{kind: string, projectId: (number|null)}} access
   * @param {number} projectId
   * @returns {boolean}
   */
  function _mayReadPermissionsFor(access, projectId) {
    return access.kind === sharedDocsAccess.KINDS.OPERATOR
      || access.kind === sharedDocsAccess.KINDS.MASTER
      || (access.kind === sharedDocsAccess.KINDS.PROJECT && access.projectId === projectId);
  }

  // POST /api/sessions/:project/permissions — a verified project launch asks
  // for a scoped permission. Idempotent on (sessionId, launchId, body.requestId).
  route('POST', '/api/sessions/:project/permissions', (req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    // Same fence every other session-scoped mutation in this family applies
    // (#2032): a rotating coordinator asking for a permission on another
    // lane's behalf is new work handed to a pane that has not claimed the
    // epoch yet.
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return;
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (access.kind !== sharedDocsAccess.KINDS.PROJECT || access.projectId !== project.id) {
      return errorResponse(res, 403, 'Only a verified launch of this project may ask for a permission.', 'FORBIDDEN');
    }
    const b = body && typeof body === 'object' ? body : {};
    if (!b.requestId || typeof b.requestId !== 'string') {
      return errorResponse(res, 400, 'requestId (an idempotency key) is required', 'BAD_REQUEST');
    }
    const result = permissionRequests.createPermissionRequest({
      idemKey: `${access.sessionId}:${access.launchId}:${b.requestId}`,
      projectId: project.id,
      sessionId: access.sessionId,
      launchId: access.launchId,
      scope: b.scope,
      scopeTarget: b.scopeTarget,
      gate: b.gate,
      actionSummary: b.actionSummary,
      expectedAnswer: b.expectedAnswer,
      ttlMs: b.ttlMs
    });
    _respondPermissionResult(res, result);
  }, { gatedAction: 'session-command' });

  // GET /api/sessions/:project/permissions — session-scoped listing, for the
  // Operator, the Master, or this project's own verified launch. A read by the
  // requesting launch itself marks every returned request's receipt delivered.
  route('GET', '/api/sessions/:project/permissions', (req, res, params) => {
    const project = projects.getProjectRow(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadPermissionsFor(access, project.id)) {
      return errorResponse(res, 403, 'Not permitted to read this project\'s permission requests.', 'FORBIDDEN');
    }
    const urlObj = reqUrl(req);
    const query = parseQuery(urlObj.search);
    // Deliberately asymmetric, not a parity bug: the requesting launch sees
    // only its OWN current session's requests (`access.sessionId`) — a
    // session has no business reading an earlier relaunch's asks. The
    // Operator and the Master instead span every session this project has
    // ever had (up to 100), since either may need the full history to
    // decide something the requesting launch itself never saw pending.
    const sessionIds = access.kind === sharedDocsAccess.KINDS.PROJECT
      ? [access.sessionId]
      : store.sessions.list(project.id, { limit: 100 }).map((s) => s.id);
    const requests = sessionIds
      .flatMap((sessionId) => permissionRequests.listPermissionRequestsForSession(sessionId, { state: query.state || undefined }))
      .sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1));
    if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
      for (const r of requests) permissionRequests.markReceiptDelivered(r.requestId);
    }
    jsonResponse(res, 200, { requests });
  });

  // GET /api/permissions/requests/:requestId — the durable request + decision
  // receipt, for the Operator, the Master, or the requesting project's own
  // verified launch. A read by the requesting launch marks receipt_delivered_at.
  route('GET', '/api/permissions/requests/:requestId', (req, res, params) => {
    const existing = permissionRequests.getPermissionRequest(params.requestId);
    if (!existing) return errorResponse(res, 404, `No permission request "${params.requestId}"`, 'PERMISSION_REQUEST_NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadPermissionsFor(access, existing.projectId)) {
      return errorResponse(res, 403, 'Not permitted to read this permission request.', 'FORBIDDEN');
    }
    const isRequestingLaunch = access.kind === sharedDocsAccess.KINDS.PROJECT && access.sessionId === existing.sessionId;
    const result = isRequestingLaunch ? permissionRequests.markReceiptDelivered(params.requestId) : { ok: true, request: existing };
    jsonResponse(res, 200, { request: result.request });
  });

  // POST /api/permissions/requests/:requestId/decide — grant or refuse. Two
  // trust boundaries share this one route: the Operator (dashboard, proven by
  // `_requireOperatorWrite`'s CSRF check) and a verified Master relay reporting
  // a Discord reply it already resolved (`permissionRequests.decideFromBridge`,
  // which separately verifies the reply's own provenance — see that module).
  route('POST', '/api/permissions/requests/:requestId/decide', (req, res, params, body) => {
    const access = sharedDocsAccess.resolveAccess(req);
    const b = body && typeof body === 'object' ? body : {};
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
      const proof = _requireOperatorWrite(req, res, {
        logEvent: 'Refused a permission decision',
        logContext: { requestId: params.requestId },
        fallbackAction: 'decide a permission request',
        sameOriginWhat: 'A permission decision',
        unauthenticated: 'Sign in to decide a permission request.',
        machineClient: 'A local process may not decide a permission request.',
        openToken: 'An open-install token is required to decide a permission request.',
        gateUnsupported: (gateState) => `Cannot decide a permission request while the login gate is "${gateState}".`
      });
      if (!proof) return;
      return _respondPermissionResult(res, permissionRequests.decidePermissionRequest(params.requestId, {
        decision: b.decision,
        decidedBySurface: 'dashboard',
        decidedByActor: proof.actor || 'operator',
        decisionProof: JSON.stringify({ clearance: proof.clearance }),
        expectedScope: b.expectedScope
      }));
    }
    if (access.kind === sharedDocsAccess.KINDS.MASTER && typeof b.bridgeRouteId === 'string') {
      return _respondPermissionResult(res, permissionRequests.decideFromBridge(params.requestId, {
        decision: b.decision,
        expectedScope: b.expectedScope,
        bridgeRouteId: b.bridgeRouteId,
        replyText: b.replyText
      }));
    }
    return errorResponse(res, 403, 'Only the Operator or a verified Admin-PM relay may decide a permission request.', 'FORBIDDEN');
  });

  // GET /api/usage/windows — multi-provider usage & quota window telemetry
  // (#2599): rolling 5-hour/weekly/monthly usage per provider/model parsed
  // from each CLI's own local transcript log, the weekly reset schedule, any
  // operator calibration on file, and the recommended Builder model-tier
  // policy. Read-only and fleet-wide (not scoped to one project), so it needs
  // no caller binding, the same as `GET /api/ports` — but, UNLIKE `GET
  // /api/ports`, none of `claudeProjectsDir`/`codexSessionsDir`/
  // `antigravityBrainDir` are ever taken from the query string here:
  // an unauthenticated caller must never steer a server-side file read at
  // an arbitrary path. Each override exists in the library for tests only.
  //
  // The answer is hundreds of kilobytes of JSON and it is polled, so it
  // travels as `GET /api/projects` does (#4072): gzip when accepted, a weak
  // ETag, a bodiless 304 to a poll replaying an identical answer (#4350).
  // Since #4395 the serialised answer, its ETag and its compression are kept
  // for as long as nothing in it can differ (`readUsageWindowsPrepared`), so
  // a poll is neither serialised nor compressed again, and a poll that
  // already holds it gets the 304.
  route('GET', '/api/usage/windows', async (req, res) => {
    const urlObj = reqUrl(req);
    const query = parseQuery(urlObj.search);
    // A timestamp, unlike a directory path, cannot point a read at anything
    // else, but one far back makes it read more. So how far is limited: this
    // route must not let just anyone ask for all of history (#4044).
    const sprintStartMs = query.sprintStartMs === undefined ? undefined : Number(query.sprintStartMs);
    const ageMs = Date.now() - sprintStartMs;
    if (sprintStartMs !== undefined && !(ageMs >= 0 && ageMs <= usageWindows.MAX_SPRINT_AGE_MS)) {
      return errorResponse(res, 400, `sprintStartMs must be a time in epoch milliseconds within the last ${usageWindows.MAX_SPRINT_AGE_MS / 86400000} days.`, 'INVALID_SPRINT_START');
    }
    const policyProvider = query.provider || undefined;
    const answer = await usageWindows.readUsageWindows({ policyProvider, sprintStartMs });
    await projectListDelivery.sendPrepared(req, res, 200, usageWindows.prepareUsageWindows(answer, { policyProvider, sprintStartMs }));
  });

  // POST /api/usage/calibrate — an operator's percentage correction (#2599):
  // parsed-transcript token totals are not the provider's own, possibly
  // weighted, quota accounting. #2599 names this an OPERATOR calibration —
  // restricted to the Operator (write-proofed the same way a dashboard
  // decision is) or the Project Master relay, never an ordinary project's
  // own verified launch: this is fleet-wide policy, not something one
  // Builder/Reviewer lane should be able to overwrite for every other lane.
  //
  // Deliberately NOT special-casing "the PM/decider project" by a hardcoded
  // project id: TangleClaw itself has no generic notion of one project
  // being another's appointed decider — that is this fleet's own
  // LANE_QUEUE/Charter convention, not a platform concept, and baking a
  // specific id into shared server code would be fleet-specific brittleness
  // in a generic file. If a decider project genuinely needs to calibrate,
  // route it through the Operator or Master, the same as any other lane.
  route('POST', '/api/usage/calibrate', (req, res, _params, body) => {
    const access = sharedDocsAccess.resolveAccess(req);
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
      const proof = _requireOperatorWrite(req, res, {
        logEvent: 'Refused a usage calibration',
        logContext: {},
        fallbackAction: 'calibrate usage windows',
        sameOriginWhat: 'A usage calibration',
        unauthenticated: 'Sign in to calibrate usage windows.',
        machineClient: 'A local process may not calibrate usage windows.',
        openToken: 'An open-install token is required to calibrate usage windows.',
        gateUnsupported: (gateState) => `Cannot calibrate usage windows while the login gate is "${gateState}".`
      });
      if (!proof) return;
    } else if (access.kind !== sharedDocsAccess.KINDS.MASTER) {
      return errorResponse(res, 403, 'Only the Operator or the Admin-PM may calibrate usage windows.', 'CALLER_NOT_AUTHORIZED');
    }
    const b = body && typeof body === 'object' ? body : {};
    const result = usageWindows.calibrateUsage({
      provider: b.provider, weeklyPct: b.weeklyPct, fiveHourPct: b.fiveHourPct, calibratedAt: b.calibratedAt
    });
    if (!result.ok) return errorResponse(res, 400, result.errors.join('; '), 'CALIBRATION_INVALID');
    jsonResponse(res, 200, { calibration: result.calibration });
  });

  // GET /api/usage/sessions — per-session live usage & context readings
  // (#2787): one row per live session answering "is this session close
  // enough to its own usage limit that a mechanical hand-off should happen
  // now" — a number, not a pane an operator has to eyeball by hand (#2787's
  // own repro: four Codex sessions frozen 7 hours on a rate-limit prompt
  // nobody was watching for). Read-only and fleet-wide, so it needs no caller
  // binding, the same as GET /api/usage/windows directly above and GET
  // /api/ports. Optional `?projectId=`, `?engine=`, `?lowOnly=true` filters.
  route('GET', '/api/usage/sessions', async (req, res) => {
    const query = parseQuery(reqUrl(req).search);
    if (query.projectId !== undefined && !Number.isFinite(Number(query.projectId))) {
      // A non-numeric projectId must be reported, not silently matched
      // against nothing — Number(NaN) in `_filterUsageSessionReadings`
      // would otherwise filter out every row and read as "no live sessions"
      // rather than "you asked for an invalid filter".
      return errorResponse(res, 400, 'projectId must be a number.', 'INVALID_PROJECT_ID');
    }
    const readings = await _buildUsageSessionReadings(query);
    const filtered = _filterUsageSessionReadings(readings, query);
    jsonResponse(res, 200, { sessions: filtered });
  });

  // GET /api/usage/sessions/:sessionId — one session's own reading (#2787).
  route('GET', '/api/usage/sessions/:sessionId', async (req, res, params) => {
    const sessionId = Number(params.sessionId);
    if (!Number.isFinite(sessionId)) {
      return errorResponse(res, 400, 'sessionId must be a number.', 'INVALID_SESSION_ID');
    }
    // Forwards the query the same way the list route above does, so
    // ?lowUsageHandoffThresholdPct= overrides the 12% default here too —
    // the list route isn't the only caller that might want it.
    const query = parseQuery(reqUrl(req).search);
    const readings = await _buildUsageSessionReadings(query);
    const reading = readings.find((r) => r.sessionId === sessionId);
    if (!reading) return errorResponse(res, 404, `No live session "${sessionId}" has a usage reading.`, 'SESSION_NOT_FOUND');
    jsonResponse(res, 200, reading);
  });

  // GET /api/usage/probe — #3132's own automated CLI `/usage`/`/status`
  // probe: the last-persisted observation per provider (or one, via
  // ?provider=), without forcing a new probe — the footer meter's own
  // ordinary read on every page load. Read-only and fleet-wide, so it needs
  // no caller binding, the same reasoning as GET /api/usage/windows above.
  // Always keyed by provider, even for a single `?provider=` request — the
  // same shape `POST /api/usage/refresh` below returns either way, so a
  // caller (or `tc usage probe`'s own renderer) never has to branch on
  // which one it asked for.
  route('GET', '/api/usage/probe', (req, res) => {
    const query = parseQuery(reqUrl(req).search);
    if (query.provider !== undefined && !usageWindows.PROVIDERS.includes(query.provider)) {
      return errorResponse(res, 400, `provider must be one of ${usageWindows.PROVIDERS.join(', ')}.`, 'INVALID_PROVIDER');
    }
    // PRR-B R1 BLOCKING 1b: a plain read also arms the scheduler — the
    // modal's own first load is as legitimate a "first real use" as the
    // refresh button is, and must not depend on the operator having
    // clicked refresh at least once first for the 30-minute cadence to
    // ever start.
    usageWindows.startUsageProbeScheduler();
    const usage = query.provider
      ? { [query.provider]: usageWindows.getUsageProbeSnapshot(query.provider) }
      : usageWindows.getUsageProbeSnapshot();
    jsonResponse(res, 200, { usage, interval: usageWindows.getUsageProbeInterval() });
  });

  // POST /api/usage/refresh — run the probe now (the modal's on-demand "↻
  // Refresh" button and `tc usage refresh`), for one provider (`{provider}`
  // in the body) or every provider when omitted. Also arms the background
  // scheduler if it is not already running.
  // Open the same way the read routes above are: the probe itself spawns
  // only the three fixed CLI binaries this module names, nothing caller-
  // supplied, and the configured cadence below is clamped server-side to a
  // fixed enum no caller input can push below 15 minutes.
  route('POST', '/api/usage/refresh', async (req, res, _params, body) => {
    const b = body && typeof body === 'object' ? body : {};
    if (b.provider !== undefined && !usageWindows.PROVIDERS.includes(b.provider)) {
      return errorResponse(res, 400, `provider must be one of ${usageWindows.PROVIDERS.join(', ')}.`, 'INVALID_PROVIDER');
    }
    usageWindows.startUsageProbeScheduler();
    const usage = b.provider
      ? { [b.provider]: await usageWindows.refreshUsageProbe(b.provider) }
      : await usageWindows.refreshAllUsageProbes();
    jsonResponse(res, 200, { usage, interval: usageWindows.getUsageProbeInterval() });
  });

  // POST /api/usage/probe/interval — the modal's refresh-cadence setting
  // (#3132: "15m/30m/1h/Manual"). `setUsageProbeInterval` itself refuses
  // anything outside that enum, so this route cannot be used to push the
  // background probe faster than the fixed floor regardless of caller input.
  route('POST', '/api/usage/probe/interval', (req, res, _params, body) => {
    const b = body && typeof body === 'object' ? body : {};
    const result = usageWindows.setUsageProbeInterval(b.interval);
    if (!result.ok) return errorResponse(res, 400, result.errors.join('; '), 'INTERVAL_INVALID');
    jsonResponse(res, 200, { interval: result.interval });
  });

  // POST /api/sessions/:project/switch-model — governed model/engine switch
  // (#2598): `boundary` mode (default) only ever touches a session provably
  // at a clean chunk boundary; `outage-takeover` snapshots whatever the
  // worktree holds before terminating an unresponsive one. Checked in the
  // same order every other mutation in this family uses (#2032, #1861): the
  // coordinator epoch fence first (a rotating coordinator has not claimed the
  // epoch yet, so this is new work handed to it), then the durable HOLD/STOP
  // gate, then who may ask. This is a consequential write — it can clear,
  // relaunch or kill the TARGET session — so only the Operator (write-proofed
  // the same way a dashboard decision is), the Project Master relay, the
  // target project's own verified launch (acting on itself), or a
  // server-verified Fleet Coordinator switching a sibling in its own
  // namespace at a safe `boundary` (#2598) may call it; an unprivileged
  // project trying to switch or kill a DIFFERENT lane is refused.
  route('POST', '/api/sessions/:project/switch-model', async (req, res, params, body) => {
    const switchProject = store.projects.getByName(params.project);
    if (switchProject && coordinatorGateRefused(req, res, switchProject.id, 'session-command')) return;
    if (switchProject && controlRefused(res, { surface: 'session-command', subject: { kind: 'target', projectId: switchProject.id } })) return;
    const access = sharedDocsAccess.resolveAccess(req);
    const b = body && typeof body === 'object' ? body : {};
    let fleetCoordinator = false;
    let delegatedLifecycle = false;
    let coordinatorFailure = null;
    const switchMode = b.mode || 'boundary';
    // Server-computed only: never read from the request body, so a caller cannot
    // write its own "evidence" into the takeover's audit record.
    let takeoverEligibility = null;
    if (access.kind === sharedDocsAccess.KINDS.PROJECT && switchProject
        && access.projectId !== switchProject.id && (switchMode === 'boundary' || switchMode === 'outage-takeover')) {
      // #3507 (Part 2): the exact predicate is captured, never swallowed to
      // a bare `false` — `delegatedLifecycle` below is independent and is
      // never affected by what this returns.
      const coordinatorCheck = _resolveFleetCoordinatorAuthority(access.projectId, switchProject.name);
      fleetCoordinator = coordinatorCheck.fleetCoordinator;
      coordinatorFailure = coordinatorCheck.failedPredicate;
      // #3083: a session holding #2824 delegated lifecycle authority over the
      // target lane may switch its model at a safe boundary too. An
      // unreadable authority matrix is answered, not read as "no authority".
      try {
        delegatedLifecycle = _hasDelegatedLifecycleAuthority(access.projectId, switchProject.id);
      } catch (err) {
        if (!(err instanceof controlState.ControlError)) throw err;
        return errorResponse(res, err.status, err.message, err.code, err.details || {});
      }
    }
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
      const proof = _requireOperatorWrite(req, res, {
        logEvent: 'Refused a model/engine switch',
        logContext: { project: params.project },
        fallbackAction: 'switch a session\'s model',
        sameOriginWhat: 'A model/engine switch',
        unauthenticated: 'Sign in to switch a session\'s model.',
        machineClient: 'A local process may not switch a session\'s model.',
        openToken: 'An open-install token is required to switch a session\'s model.',
        gateUnsupported: (gateState) => `Cannot switch a session's model while the login gate is "${gateState}".`
      });
      if (!proof) return;
    } else if (access.kind === sharedDocsAccess.KINDS.MASTER) {
      // The Project Master relay — a verified fleet-wide decider.
    } else if (access.kind === sharedDocsAccess.KINDS.PROJECT && switchProject && access.projectId === switchProject.id) {
      // A session switching its own model — allowed self-service.
    } else if (fleetCoordinator || delegatedLifecycle) {
      // A server-verified Fleet Coordinator, or a session with delegated
      // lifecycle authority over this lane (#2824): at a safe boundary, or —
      // #3514 — as a governed outage-takeover of a lane that is verifiably
      // wedged, startup-not-ready or stale. A healthy or still-working lane is
      // refused with the evidence, so the coordinator can see why.
      if (switchMode === 'outage-takeover') {
        const target = store.sessions.getActive(switchProject.id);
        if (target) {
          const evidence = modelSwitch.gatherTakeoverEvidence(switchProject, target, { observer: activityObserver });
          const verdict = modelSwitch.assessTakeoverEligibility(evidence);
          takeoverEligibility = { ...verdict, evidence, requesterProjectId: access.projectId, authority: fleetCoordinator ? 'fleet-coordinator' : 'delegated-lifecycle' };
          if (!verdict.eligible) {
            log.info('Refused a coordinator outage-takeover (#3514)', { project: params.project, requesterProjectId: access.projectId, healthy: verdict.healthy, reasons: verdict.reasons });
            return errorResponse(res, 409,
              verdict.healthy
                ? `"${params.project}" is healthy (READY with a current workload receipt), so a coordinator may not take it over.`
                : `"${params.project}" is not verifiably wedged, startup-not-ready or stale: ${verdict.reasons.join('; ')}`,
              verdict.healthy ? 'TAKEOVER_TARGET_HEALTHY' : 'TAKEOVER_NOT_ELIGIBLE',
              { takeoverEligibility });
          }
          log.info('Admitted a coordinator outage-takeover (#3514)', { project: params.project, requesterProjectId: access.projectId, path: verdict.path, reasons: verdict.reasons });
        }
      }
    } else {
      // #3507 (Part 2): `failedPredicate` is present only when a coordinator
      // predicate was actually attempted above (access.kind === PROJECT,
      // not self, a recognized mode) and failed; omitted, never a
      // misleading null, when this caller never attempted that path at all
      // (e.g. an unauthenticated/unbound access kind).
      return errorResponse(res, 403, 'Only the Operator, the Admin-PM, this project\'s own verified launch, its verified Fleet Coordinator, '
        + 'or a session with delegated lifecycle authority over it may switch its model.', 'FORBIDDEN',
      coordinatorFailure ? { failedPredicate: coordinatorFailure } : undefined);
    }
    const result = await modelSwitch.switchSessionModel(params.project, {
      engine: b.engine, model: b.model, effort: b.effort, mode: b.mode, reason: b.reason,
      takeoverEligibility
    }, {
      observer: activityObserver,
      requester: { kind: access.kind, projectId: access.projectId, sessionId: access.sessionId },
      // #3514 (PR #3529 R-Gate): a coordinator takeover is re-judged on fresh
      // evidence at the moment of acting, not only at admission.
      ...(takeoverEligibility ? {
        reassessTakeover: () => {
          const live = store.sessions.getActive(switchProject.id);
          if (!live) return null;
          const evidence = modelSwitch.gatherTakeoverEvidence(switchProject, live, { observer: activityObserver });
          return { ...modelSwitch.assessTakeoverEligibility(evidence), evidence };
        }
      } : {})
    });
    if (!result.ok) {
      const extra = result.blockers ? { blockers: result.blockers } : (result.takeoverEligibility ? { takeoverEligibility: result.takeoverEligibility } : undefined);
      return errorResponse(res, result.status, result.error, result.code, extra);
    }
    jsonResponse(res, 200, result);
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/recover-retired-model — #3440 PRR-A/PRR-B
  // R-Gate BLOCKING 3: the generic, live-session consumer of
  // `lib/activity-observer.js`'s `modelRetirementSuspected` signal (which
  // that module only RECORDS, never acts on). Resolves and confirms a
  // replacement model against the engine's LIVE roster, then drives the
  // exact same `modelSwitch.switchSessionModel` remap-and-relaunch
  // machinery `/switch-model` above already uses — never a cosmetic status
  // flip. There is no project-level "this is an Admin utility seat"
  // distinction anywhere in this codebase (`lib/master.js`'s own
  // `ADMIN_FLEET_UTILITY_SEATS` — Antigravity's `admin-agy` entry included —
  // is explicitly `wired: false`, inert until a follow-up car gives it a
  // real session: see that file's own section comment), so this is scoped
  // to ANY real, live project session — the same "existing live Admin-PM/
  // project mechanisms" every other mutation in this family already uses —
  // and a future wired Admin-AGY session inherits this identical path with
  // no further change once it exists. Same consequential-write access
  // control as `/switch-model` just above, reused verbatim rather than a
  // narrower one invented for this route: a session this can relaunch or
  // kill is exactly as consequential as an explicit switch.
  route('POST', '/api/sessions/:project/recover-retired-model', async (req, res, params) => {
    const recoverProject = store.projects.getByName(params.project);
    if (recoverProject && coordinatorGateRefused(req, res, recoverProject.id, 'session-command')) return;
    if (recoverProject && controlRefused(res, { surface: 'session-command', subject: { kind: 'target', projectId: recoverProject.id } })) return;
    const access = sharedDocsAccess.resolveAccess(req);
    let fleetCoordinator = false;
    let delegatedLifecycle = false;
    let coordinatorFailure = null;
    if (access.kind === sharedDocsAccess.KINDS.PROJECT && recoverProject && access.projectId !== recoverProject.id) {
      // #3507 (Part 2): same capture as `/switch-model` above, applied
      // identically here.
      const coordinatorCheck = _resolveFleetCoordinatorAuthority(access.projectId, recoverProject.name);
      fleetCoordinator = coordinatorCheck.fleetCoordinator;
      coordinatorFailure = coordinatorCheck.failedPredicate;
      try {
        delegatedLifecycle = _hasDelegatedLifecycleAuthority(access.projectId, recoverProject.id);
      } catch (err) {
        if (!(err instanceof controlState.ControlError)) throw err;
        return errorResponse(res, err.status, err.message, err.code, err.details || {});
      }
    }
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
      const proof = _requireOperatorWrite(req, res, {
        logEvent: 'Refused a model-retirement recovery',
        logContext: { project: params.project },
        fallbackAction: 'recover a session from a retired model',
        sameOriginWhat: 'A model-retirement recovery',
        unauthenticated: 'Sign in to recover a session from a retired model.',
        machineClient: 'A local process may not recover a session from a retired model.',
        openToken: 'An open-install token is required to recover a session from a retired model.',
        gateUnsupported: (gateState) => `Cannot recover a session while the login gate is "${gateState}".`
      });
      if (!proof) return;
    } else if (access.kind === sharedDocsAccess.KINDS.MASTER) {
      // The Project Master relay — a verified fleet-wide decider.
    } else if (access.kind === sharedDocsAccess.KINDS.PROJECT && recoverProject && access.projectId === recoverProject.id) {
      // A session recovering itself — allowed self-service.
    } else if (fleetCoordinator || delegatedLifecycle) {
      // A server-verified Fleet Coordinator, or a session with delegated
      // lifecycle authority over this lane (#2824), recovering it.
    } else {
      // #3507 (Part 2): same `failedPredicate` capture as `/switch-model` above.
      return errorResponse(res, 403, 'Only the Operator, the Admin-PM, this project\'s own verified launch, its verified Fleet Coordinator, '
        + 'or a session with delegated lifecycle authority over it may recover it.', 'FORBIDDEN',
      coordinatorFailure ? { failedPredicate: coordinatorFailure } : undefined);
    }
    const result = await modelSwitch.attemptModelRetirementRecovery(params.project, {
      observer: activityObserver,
      requester: { kind: access.kind, projectId: access.projectId, sessionId: access.sessionId }
    });
    if (!result.ok) return errorResponse(res, result.status, result.error, result.code, result.blockers ? { blockers: result.blockers } : undefined);
    jsonResponse(res, 200, result);
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/model-recheck (#3578) — the Operator's bounded
  // re-verify for a launch stuck at `model-unverified`: one read of the
  // engine's own out-of-band record through the SAME sessions-layer operation
  // the status poll uses passively (`sessions.recheckModelAdmission`), so the
  // banner's button and the poll can never disagree. Operator-only, through
  // `_requireOperatorWrite`, like every other write that records an
  // operator's decision. Deliberately NOT behind `controlRefused`: it types
  // nothing into the pane and mutates no governed state — it persists only
  // observation-derived admission metadata — and a lane held while
  // `model-unverified` is exactly the case it exists for (#3578's deadlock).
  // Idempotent: an already-verified or never-requested launch answers
  // `not-applicable` with no write; a still-running launch-time
  // reconciliation answers `pending`; a failed re-read answers `unverified`
  // and the blocker stands (fail closed, never cleared by asking).
  route('POST', '/api/sessions/:project/model-recheck', (req, res, params) => {
    const proof = _requireOperatorWrite(req, res, {
      logEvent: 'Refused a model-admission recheck',
      logContext: { project: params.project },
      fallbackAction: 're-verify a session\'s launch model',
      sameOriginWhat: 'A model-admission recheck',
      unauthenticated: 'Sign in to re-verify a session\'s launch model.',
      machineClient: 'Only the Operator may re-verify a session\'s launch model.',
      openToken: 'An open-install token is required to re-verify a session\'s launch model.',
      gateUnsupported: (gateState) => `Cannot re-verify a launch model while the login gate is "${gateState}".`
    });
    if (!proof) return;
    const recheckProject = store.projects.getByName(params.project);
    if (!recheckProject) return errorResponse(res, 404, `Project "${params.project}" not found.`, 'NOT_FOUND');
    const result = sessions.recheckModelAdmission(recheckProject);
    if (result.outcome === 'no-session') {
      return errorResponse(res, 404, `No active session for project "${params.project}".`, 'NOT_FOUND');
    }
    jsonResponse(res, 200, {
      ok: true,
      project: params.project,
      outcome: result.outcome,
      blocker: result.blocker,
      observed: result.observed,
      requested: result.requested,
      startupReadiness: result.startupReadiness,
      clearance: proof.clearance
    });
  });

  // POST /api/sessions/:project/retry-kickoff (#3581 Phase 2) — a bounded
  // retry-kickoff for a native launch stuck on `pane_not_ready` (or never
  // kicked off at all), recovering it without a kill/relaunch. Calls
  // `launchBootstrap.retryKickoff`, whose bounded loop makes every attempt
  // through the same gated service as the launch's own -- never a raw pane
  // write, never a second mechanism. The unready monitor does not call it: it
  // looks first (`recoverUnready`), within limits a person's retry does not have.
  //
  // Authority is deliberately NARROWER than `/switch-model`/
  // `/recover-retired-model` above: a signed-in, write-proven Operator, OR
  // a server-verified Fleet Coordinator acting on a target strictly inside
  // its OWN fleet namespace. Master, an ordinary self-service project
  // session acting on itself, and any session with merely delegated
  // lifecycle authority are ALL denied here (no privilege for an ordinary
  // delegated project session) -- a real, deliberate divergence from this
  // file's own `/switch-model` template, not an oversight.
  //
  // Enumeration-safe: caller scope is resolved and proven FIRST, before the
  // target's own existence is confirmed -- a target that doesn't exist and
  // one that exists but is out of this caller's scope share the exact same
  // flat 404, so probing this route cannot distinguish the two. Only once
  // the caller is proven authorized AND in scope does the handler proceed
  // to anything target-state-revealing (`coordinatorGateRefused`/
  // `controlRefused`, each checked immediately before the actual recovery
  // call, exactly as `/switch-model` and `/recover-retired-model` already
  // do above).
  route('POST', '/api/sessions/:project/retry-kickoff', (req, res, params) => {
    const target = store.projects.getByName(params.project);
    const access = sharedDocsAccess.resolveAccess(req);
    const refuse = () => errorResponse(res, 404, `Project "${params.project}" not found.`, 'NOT_FOUND');

    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
      const proof = _requireOperatorWrite(req, res, {
        logEvent: 'Refused a native startup-control retry-kickoff',
        logContext: { project: params.project },
        fallbackAction: 'retry a stuck native launch kickoff',
        sameOriginWhat: 'A native launch retry-kickoff',
        unauthenticated: 'Sign in to retry a stuck native launch kickoff.',
        machineClient: 'Only the Operator may retry a stuck native launch kickoff this way.',
        openToken: 'An open-install token is required to retry a stuck native launch kickoff.',
        gateUnsupported: (gateState) => `Cannot retry a native launch kickoff while the login gate is "${gateState}".`
      });
      if (!proof) return;
      if (!target) return refuse();
    } else if (target && access.kind === sharedDocsAccess.KINDS.PROJECT && access.projectId !== target.id) {
      let fleetCoordinator = false;
      try {
        const authority = fleetProvisioner.verifyCoordinatorAuthority(access.projectId);
        fleetCoordinator = fleetProvisioner.isInFleetNamespace(target.name, authority.prefix);
      } catch {
        fleetCoordinator = false;
      }
      if (!fleetCoordinator) return refuse();
    } else {
      // Master, an ordinary self-service session acting on itself, a
      // delegated-lifecycle-only session, or no target at all for a
      // non-Operator caller -- every one of these is denied, with the
      // SAME flat refusal a genuinely missing project gets.
      return refuse();
    }

    // Authorized and in scope from here on -- only now may a target-
    // specific, state-revealing response occur.
    if (coordinatorGateRefused(req, res, target.id, 'session-command')) return;
    if (controlRefused(res, { surface: 'session-command', subject: { kind: 'target', projectId: target.id } })) return;

    const liveSession = store.sessions.getActive(target.id);
    if (!liveSession) return errorResponse(res, 404, `No active session for project "${params.project}".`, 'NOT_FOUND');

    const sequence = store.launchSequences.getBySession(liveSession.id);
    if (!sequence || sequence.startupDelivery !== 'native') {
      return errorResponse(res, 409,
        `"${params.project}"'s active launch did not select native startup delivery; retry-kickoff does not apply to it.`,
        'NOT_NATIVE_DELIVERY');
    }

    const result = launchBootstrap.retryKickoff(liveSession.id);
    jsonResponse(res, 200, { ok: true, project: params.project, result });
  }, {
    gatedAction: 'session-command',
    // (#3581 Phase 2, Arc's ruling) This route's own authorization refuses
    // an unauthorized self-target (and a missing/out-of-scope one) with the
    // SAME flat 404 -- before ever reaching `coordinatorGateRefused` -- so
    // a self-targeting rotating coordinator never gets the generic
    // 409/COORDINATOR_FENCED every OTHER `gatedAction` route in this family
    // produces for that exact probe.
    // `test/api-coordinator-rotation.test.js` reads this metadata to assert
    // the correct (404) shape for THIS route instead of the generic one.
    gatedSelfTarget: 'denied-before-gate'
  });

  // Admin Fleet utility seats (#3443, #3467, Architect Ruling
  // A683-3443-3467-1): `Admin-Claude`/`Admin-Codex`/`Admin-AGY`/`Admin-Grok`
  // as real, directory-backed sessions, wired through `lib/admin-utility-
  // seats.js` — never a parallel session abstraction, just this file's own
  // routes onto it (same "new HTTP surfaces land here" note just above).

  // GET /api/master/utility-seats — read-only; never provisions or launches
  // anything by itself (`allSeatStatuses` makes no store write), so polling
  // it has no side effect. No operator gate, matching `/api/master/status`'s
  // own open-read precedent just above in `server.js`.
  route('GET', '/api/master/utility-seats', (_req, res) => {
    jsonResponse(res, 200, { seats: adminUtilitySeats.allSeatStatuses() });
  });

  // POST /api/master/utility-seats/ensure — idempotently provision (if
  // needed) and launch (if not already active) every seat, each at its
  // engine's minimum-tier model and, where the engine offers one, low
  // effort. One seat's failure is reported per-seat; it never blocks another.
  route('POST', '/api/master/utility-seats/ensure', (req, res) => {
    if (!_masterOperatorCaller(req, res, 'ensure the Admin Fleet utility seats')) return;
    const results = adminUtilitySeats.ensureAllUtilitySeats();
    jsonResponse(res, 200, { seats: results });
  });

  // POST /api/master/utility-seats/:key/ensure — the single-seat click
  // target (#3443 follow-up, Architect Ruling A683-3477-R1 B2): idempotently
  // provision+launch EXACTLY the named seat, never the other three and
  // never `ensureAllUtilitySeats`'s bulk path. `admin-advisor` is not a
  // valid `:key` here -- it is not in `ADMIN_UTILITY_SEAT_DEFS` at all,
  // which already keeps this route from ever touching Advisor's own
  // `/api/advisor/launch` path.
  route('POST', '/api/master/utility-seats/:key/ensure', (req, res, params) => {
    if (!_masterOperatorCaller(req, res, 'open an Admin Fleet utility seat')) return;
    const seatDef = adminUtilitySeats.ADMIN_UTILITY_SEAT_DEFS.find((s) => s.key === params.key);
    if (!seatDef) {
      return errorResponse(res, 404, `No utility seat named "${params.key}"`, 'SEAT_NOT_FOUND');
    }
    const result = adminUtilitySeats.ensureUtilitySeat(seatDef, {});
    if (result.skipped) {
      return jsonResponse(res, 200, { ok: true, project: seatDef.name, skipped: true, reason: result.reason });
    }
    // `provisionUtilitySeat`/engine-resolution failure shape: {ok: false, code, error}.
    if (result.ok === false) {
      return errorResponse(res, 500, result.error, result.code || 'SEAT_ENSURE_FAILED');
    }
    // `launchSession`'s own shape: {session, error, code, ...}.
    if (result.error) {
      return errorResponse(res, 500, result.error, result.code || 'SEAT_LAUNCH_FAILED');
    }
    jsonResponse(res, 200, { ok: true, project: seatDef.name });
  });

  // POST /api/master/utility-seats/monitor/start — arm the periodic
  // automatic model-retirement recovery check (#3467's "automatically": no
  // operator is watching a utility seat to click the ordinary per-session
  // `/recover-retired-model` route, so this is the unattended equivalent).
  // Idempotent; reuses the SAME `activityObserver` already threaded through
  // this file's other routes, never a second observer instance.
  route('POST', '/api/master/utility-seats/monitor/start', (req, res) => {
    if (!_masterOperatorCaller(req, res, 'start the Admin Fleet utility-seat recovery monitor')) return;
    adminUtilitySeats.startUtilitySeatMonitor({ observer: activityObserver });
    jsonResponse(res, 200, { ok: true });
  });

  // POST /api/master/utility-seats/monitor/stop
  route('POST', '/api/master/utility-seats/monitor/stop', (req, res) => {
    if (!_masterOperatorCaller(req, res, 'stop the Admin Fleet utility-seat recovery monitor')) return;
    adminUtilitySeats.stopUtilitySeatMonitor();
    jsonResponse(res, 200, { ok: true });
  });

  // #2073 Slice 1 (Architect Ruling A2073): closed-loop session lifecycle
  // handoff. Every route below shares the SAME `_requireSessionLifecycleCaller`
  // `action: 'wrap'` gate the manual `/wrap` route and the governed-wrap
  // routes (`lib/routes/wrap.js`) already apply -- never a second, divergent
  // authority check. `lib/lifecycle-handoff.js` validates and records each
  // step; it does not perform the wrap or the launch itself except where its
  // own doc says so (`launchReplacement` calls `sessions.launchSession` for real).

  /**
   * The lifecycle-handoff delegate identity for the verified caller this
   * route's own `_requireSessionLifecycleCaller` call already admitted --
   * the same derivation `lib/routes/wrap.js#_governedInitiator` uses for
   * governed-wrap (#2072), mirrored here rather than shared across route
   * families to avoid a cross-family require.
   * @param {{kind: string, projectId?: number}} access - From `sharedDocsAccess.resolveAccess`
   * @returns {string} `'operator'`, `'master'`, or `'project:<id>'`
   */
  function _handoffDelegatePrincipal(access) {
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) return 'operator';
    return access.kind === sharedDocsAccess.KINDS.MASTER ? 'master' : `project:${access.projectId}`;
  }

  // POST /api/sessions/:project/lifecycle-handoff — checkpoint + open the handoff.
  route('POST', '/api/sessions/:project/lifecycle-handoff', (req, res, params, body) => {
    const target = store.projects.getByName(params.project);
    if (target && coordinatorGateRefused(req, res, target.id, 'wrap')) return;
    if (!_requireSessionLifecycleCaller(req, res, { action: 'wrap', targetProject: target, allowOwnProject: true, body })) return;
    const access = sharedDocsAccess.resolveAccess(req);
    const b = body || {};
    const r = lifecycleHandoff.createHandoff({
      projectName: params.project, sourceSessionId: b.sourceSessionId, transitionType: b.transitionType,
      delegatePrincipal: _handoffDelegatePrincipal(access), checkpoint: b.checkpoint
    });
    if (!r.ok) {
      const status = r.code === 'NOT_FOUND' ? 404 : (r.code === 'LIFECYCLE_HANDOFF_IN_PROGRESS' ? 409 : 400);
      return errorResponse(res, status, r.message, r.code, r);
    }
    jsonResponse(res, 201, { ok: true, handoff: r.handoff });
  }, { gatedAction: 'wrap' });

  // GET /api/sessions/:project/lifecycle-handoff — the project's one open handoff, if any.
  route('GET', '/api/sessions/:project/lifecycle-handoff', (req, res, params) => {
    const target = store.projects.getByName(params.project);
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const open = lifecycleHandoff.getOpenForProject(target.id);
    if (!open) return errorResponse(res, 404, `"${params.project}" has no open lifecycle handoff`, 'NOT_FOUND');
    jsonResponse(res, 200, { ok: true, handoff: open });
  });

  /**
   * Shared shape for every `.../lifecycle-handoff/:handoffId/<step>` route:
   * gate, then call one `lib/lifecycle-handoff.js` step function with
   * `(handoffId, ...extra)`, answering its own result.
   * @param {(handoffId: string, ...extra: *) => object} stepFn
   * @param {(body: object, access: object) => *} [extraOf] - Reads `extra` from the request body
   *   and the verified caller `_requireSessionLifecycleCaller` already admitted (for
   *   `reconcileStartup`/`recordTakeover`'s own caller-identity proof -- never from anything the body
   *   claims). An array return spreads as multiple `stepFn` arguments (`reconcileStartup` needs both
   *   the caller AND the reconciliation receipt).
   * @param {{requireDelegate?: boolean}} [opts] - `requireDelegate: false` (default `true`) skips
   *   the recorded-delegate binding below for a step whose OWN authority proof binds to a DIFFERENT
   *   principal on purpose (`reconcileStartup`/`recordTakeover` bind to the REPLACEMENT, via
   *   `lifecycleHandoff`'s own `_isReplacementCaller` -- never the delegate who drove the earlier steps).
   * @returns {(req: object, res: object, params: object, body: object) => void}
   */
  function _handoffStepRoute(stepFn, extraOf, opts) {
    const requireDelegate = !opts || opts.requireDelegate !== false;
    return (req, res, params, body) => {
      const target = store.projects.getByName(params.project);
      if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
      if (coordinatorGateRefused(req, res, target.id, 'wrap')) return;
      if (!_requireSessionLifecycleCaller(req, res, { action: 'wrap', targetProject: target, allowOwnProject: true, body })) return;
      // PRR-B I-Gate Round 1 Finding 2 / A-Gate Round 1 Blocking 1: the URL's
      // :project authorizes the caller, not the record -- a handoff
      // belonging to a DIFFERENT project must 404 here, never be driven or
      // cancelled through a project the caller legitimately owns.
      const existing = lifecycleHandoff.getHandoff(params.handoffId);
      if (!existing || existing.projectId !== target.id) {
        return errorResponse(res, 404, `No lifecycle handoff "${params.handoffId}" for "${params.project}".`, 'NOT_FOUND');
      }
      const access = sharedDocsAccess.resolveAccess(req);
      // PRR-B I-Gate Round 2 Finding 4: `_requireSessionLifecycleCaller`
      // above proves general `wrap` authority over the TARGET project --
      // not that THIS caller is the specific principal `createHandoff`
      // recorded as this handoff's delegate. Without this, the target's own
      // session (admitted by `allowOwnProject: true`) could drive, fail or
      // cancel a handoff a DIFFERENT delegate was assigned. The operator
      // always has the explicit recovery path the review asked for.
      if (requireDelegate && access.kind !== sharedDocsAccess.KINDS.OPERATOR) {
        const principal = _handoffDelegatePrincipal(access);
        if (principal !== existing.delegatePrincipal) {
          return errorResponse(res, 403,
            `Only "${existing.delegatePrincipal}" (this handoff's own delegate) or the Operator may drive this step.`,
            'LIFECYCLE_HANDOFF_NOT_DELEGATE');
        }
      }
      const extra = extraOf ? extraOf(body || {}, access) : undefined;
      const r = Array.isArray(extra) ? stepFn(params.handoffId, ...extra) : stepFn(params.handoffId, extra);
      if (!r.ok) {
        const status = r.code === 'NOT_FOUND' ? 404
          : (r.code === 'LIFECYCLE_HANDOFF_INVALID' ? 400
            : (r.code === 'LIFECYCLE_HANDOFF_NOT_REPLACEMENT' ? 403 : 409));
        return errorResponse(res, status, r.message, r.code, r);
      }
      jsonResponse(res, 200, {
        ok: true,
        handoff: r.handoff,
        ...(r.launched ? { launched: r.launched } : {}),
        ...(r.diagnosis ? { diagnosis: r.diagnosis } : {})
      });
    };
  }

  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/wrap-initiated',
    _handoffStepRoute(lifecycleHandoff.recordWrapInitiated), { gatedAction: 'wrap' });
  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/terminal-confirmed',
    _handoffStepRoute(lifecycleHandoff.recordTerminalConfirmed), { gatedAction: 'wrap' });
  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/launch-replacement',
    _handoffStepRoute(lifecycleHandoff.launchReplacement, (b) => b.launchOptions), { gatedAction: 'wrap' });
  // #2885 (#2838 Slice 3): routed through lib/lifecycle-handoff-daemon.js's
  // own thin adapters rather than calling lifecycleHandoff.reconcileStartup/
  // recordTakeover inline -- the adapters parse the untrusted body into the
  // exact shape those functions require (checkpointDigest must be a string
  // or null, generation a number or null, never passed through unchecked)
  // and are the module's own documented Slice 3 mounting target.
  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/reconcile-startup',
    _handoffStepRoute(lifecycleHandoffDaemon.handleReconcileStartupRequest,
      (b, access) => [access, b],
      { requireDelegate: false }),
    { gatedAction: 'wrap' });
  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/takeover',
    _handoffStepRoute(lifecycleHandoffDaemon.handleTakeoverRequest, (_b, access) => access, { requireDelegate: false }), { gatedAction: 'wrap' });
  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/blocker',
    _handoffStepRoute(lifecycleHandoff.recordBlocker, (b) => ({ code: b.code, detail: b.detail })), { gatedAction: 'wrap' });
  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/cancel',
    _handoffStepRoute((handoffId, reason) => lifecycleHandoff.cancelHandoff(handoffId, reason), (b) => b.reason), { gatedAction: 'wrap' });
  route('GET', '/api/sessions/:project/lifecycle-handoff/:handoffId/stale-diagnosis', (req, res, params) => {
    const target = store.projects.getByName(params.project);
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    if (coordinatorGateRefused(req, res, target.id, 'wrap')) return;
    if (!_requireSessionLifecycleCaller(req, res, { action: 'wrap', targetProject: target, allowOwnProject: true, body: {} })) return;
    const existing = lifecycleHandoff.getHandoff(params.handoffId);
    if (!existing || existing.projectId !== target.id) {
      return errorResponse(res, 404, `No lifecycle handoff "${params.handoffId}" for "${params.project}".`, 'NOT_FOUND');
    }
    const r = lifecycleHandoff.diagnoseStaleReplacement(params.handoffId);
    jsonResponse(res, 200, r);
  }, { gatedAction: 'wrap' });
  route('POST', '/api/sessions/:project/lifecycle-handoff/:handoffId/stale-cleanup',
    _handoffStepRoute(lifecycleHandoff.cleanupStaleReplacement, (b) => ({
      expectedState: b.expectedState,
      replacementSessionId: b.replacementSessionId,
      updatedAt: b.updatedAt
    }), { requireDelegate: false }),
    { gatedAction: 'wrap' });

  // ---------------------------------------------------------------------
  // #2878 — lib/merge-inbox-gate.js's durable hold ledger, live over HTTP.
  // The ledger's own file is deliberately decided HERE (Slice 2's job, per
  // that module's own docstring): one file per TangleClaw project, under
  // its `.tangleclaw/` directory, so every lane that can reach this
  // project's session routes shares the same hold state regardless of
  // which lane's pane happens to be asking — the whole reason #1717 moved
  // merge authority out of an inbox message in the first place.
  // ---------------------------------------------------------------------

  /**
   * The durable hold store every project's merge-inbox-gate reads and
   * writes — ONE file, server-wide, not per-project (Architect Ruling
   * A504-W1A-R3 BLOCKING 2). `identity.repo` inside each hold is what scopes
   * a hold to a GitHub repository; keying the FILE by `:project` as well
   * split one repo's holds across however many different projects happened
   * to call this route under their own name, and left `lib/merge-queue.js`
   * — which has no `:project` URL context at all — with no file it could
   * reliably read the same ledger from. `store._getBasePath()` is the one
   * location every caller (every HTTP route, and `lib/merge-queue.js`
   * directly) can resolve the same way.
   * @returns {string}
   */
  function _mergeGateFile() {
    return path.join(store._getBasePath(), 'merge-inbox-gate-holds.json');
  }

  /**
   * Whether `access` may ISSUE a hold: the Operator, the Master, or any
   * verified project launch — the same breadth `lib/control-api.js`'s
   * HOLD/STOP accepts (`caller.kind === 'operator' || caller.kind ===
   * 'project'`), because a hold's whole point is authority that travels
   * across lanes, not one scoped to whichever project's file happens to
   * store it. Resolving (not clearing or overriding) is narrower -- see
   * {@link _mayAcknowledgeMergeGateHold}/{@link _mayOverrideMergeGateHold}
   * below (I-Gate R1 BLOCKING 3, PR #2908).
   * @param {{kind: string}} access
   * @returns {boolean}
   */
  function _mayWriteMergeGate(access) {
    return access.kind === sharedDocsAccess.KINDS.OPERATOR
      || access.kind === sharedDocsAccess.KINDS.MASTER
      || access.kind === sharedDocsAccess.KINDS.PROJECT;
  }

  /**
   * The caller's own VERIFIED identity label for a merge-gate action --
   * never a free-text field the request body supplies. The Operator/Master
   * are fixed labels; a project caller is its own verified project name
   * (the same string this fleet's lane ids already are, e.g. `TC-Lane-D`),
   * resolved from `access.projectId` -- the caller's OWN launch binding,
   * never `params.project` (a project may act on another project's merge
   * gate, #1717's whole point, so the URL's project name is not who is
   * acting). `null` for a kind this route does not expect to see (already
   * refused upstream by `_mayWriteMergeGate`/`_mayReadPermissionsFor`).
   * @param {{kind: string, projectId: (number|null)}} access
   * @returns {string|null}
   */
  function _mergeGateCallerIdentity(access) {
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) return 'operator';
    if (access.kind === sharedDocsAccess.KINDS.MASTER) return 'master';
    if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
      const caller = store.projects.get(access.projectId);
      return caller ? caller.name : null;
    }
    return null;
  }

  /**
   * Whether `access` may acknowledge `hold`: the Operator, the Master, or
   * exactly the identity that issued it (I-Gate R1 BLOCKING 3) -- the
   * active lane rule's own "only the issuing reviewer resolves an
   * unresolved HOLD" applies identically to a merge-gate hold. A different
   * project's launch, however broadly it may issue its OWN holds, may not
   * clear one it did not issue.
   * @param {{kind: string, projectId: (number|null)}} access
   * @param {{issuedBy: string}} hold
   * @returns {boolean}
   */
  function _mayAcknowledgeMergeGateHold(access, hold) {
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER) return true;
    const identity = _mergeGateCallerIdentity(access);
    return identity !== null && identity === hold.issuedBy;
  }

  /**
   * Whether `access` may override `hold` for one named action (I-Gate R1
   * BLOCKING 3): the Operator, the Master, the identity that issued it
   * (overriding its own hold), or a caller whose verified project name
   * resolves to an `architect`, `pm` or `integrator` role under the SAME
   * lane-id mapping `lib/merge-role-guard.js#_resolveRoleCategory` already
   * uses for "who may merge a PR" -- a Builder or Reviewer lane may never
   * override a hold it did not issue, no matter how it is addressed.
   * @param {{kind: string, projectId: (number|null)}} access
   * @param {{issuedBy: string}} hold
   * @returns {boolean}
   */
  function _mayOverrideMergeGateHold(access, hold) {
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER) return true;
    const identity = _mergeGateCallerIdentity(access);
    if (identity === null) return false;
    if (identity === hold.issuedBy) return true;
    const category = mergeRoleGuard._resolveRoleCategory({ lane: identity });
    return category === 'architect' || category === 'pm' || category === 'integrator';
  }

  /** Map a `{ok:false, code}` merge-inbox-gate refusal to its HTTP status. */
  function _mergeGateStatus(code) {
    return { INVALID_IDENTITY: 400, INVALID_INPUT: 400, HOLD_NOT_FOUND: 404, HOLD_NOT_ACTIVE: 409, CORRUPT_STORE: 409 }[code] || 400;
  }

  function _respondMergeGateResult(res, result) {
    if (result.ok === false) return errorResponse(res, _mergeGateStatus(result.code), result.message, result.code);
    jsonResponse(res, 200, result);
  }

  /**
   * `lib/merge-inbox-gate.js#_identity` requires `pr`/`issue` to be actual
   * numbers (`Number.isInteger`) -- a numeric STRING fails closed as
   * `INVALID_IDENTITY`, which is exactly what both HTTP transports hand this
   * route by construction: a URL query value is always a string, and a JSON
   * body value is a string whenever the caller is itself a CLI (`tc
   * merge-gate`'s own flags are `process.argv` strings). Coerced once, here,
   * at the boundary, rather than asking every caller to know this library's
   * internal type strictness.
   * @param {*} v
   * @returns {number|undefined} The coerced integer, or the original value
   *   unchanged when it is not a numeric string -- `_identity` still refuses
   *   that case, correctly, with its own message.
   */
  function _coercePosInt(v) {
    if (typeof v === 'string' && /^[1-9][0-9]*$/.test(v)) return Number(v);
    return v;
  }

  /**
   * Build `{repo, pr?, branch?, issue?}` from a query string or a parsed
   * JSON body, coercing `pr`/`issue` to real numbers (see
   * {@link _coercePosInt}).
   * @param {object} source - `query` or `body`.
   * @returns {object}
   */
  function _mergeGateIdentity(source) {
    const s = source || {};
    return { repo: s.repo, pr: _coercePosInt(s.pr), branch: s.branch, issue: _coercePosInt(s.issue) };
  }

  // POST /api/sessions/:project/merge-gate/holds — issue a hold. `issuedBy`
  // is the caller's own VERIFIED identity (I-Gate R1 BLOCKING 3) -- an
  // Operator/Master may still name any actor; a project caller's hold is
  // recorded under its own verified project name, never a free-text body
  // field it could otherwise set to impersonate a different lane.
  route('POST', '/api/sessions/:project/merge-gate/holds', (req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return;
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayWriteMergeGate(access)) return errorResponse(res, 403, 'Not permitted to issue a merge-gate hold.', 'FORBIDDEN');
    const b = body && typeof body === 'object' ? body : {};
    const isPrivileged = access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER;
    const issuedBy = isPrivileged ? (b.issuedBy || _mergeGateCallerIdentity(access)) : _mergeGateCallerIdentity(access);
    const result = mergeGateWiring.mergeGateIssueHold(_mergeGateFile(), {
      ..._mergeGateIdentity(b), reason: b.reason, issuedBy, supersedes: b.supersedes
    });
    _respondMergeGateResult(res, result);
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/merge-gate/holds/:holdId/ack — I-Gate R1
  // BLOCKING 3: only the identity that issued a hold (or the Operator/
  // Master) may acknowledge it. The hold is read FIRST so the authority
  // check runs against its real `issuedBy`, not a caller's own claim.
  route('POST', '/api/sessions/:project/merge-gate/holds/:holdId/ack', (req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return;
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayWriteMergeGate(access)) return errorResponse(res, 403, 'Not permitted to acknowledge a merge-gate hold.', 'FORBIDDEN');
    const file = _mergeGateFile();
    const existing = mergeInboxGate.getHold(file, params.holdId);
    if (!existing) return errorResponse(res, 404, `No such hold "${params.holdId}"`, 'HOLD_NOT_FOUND');
    if (!_mayAcknowledgeMergeGateHold(access, existing)) {
      return errorResponse(res, 403, 'Only the identity that issued this hold (or the Operator/Admin-PM) may acknowledge it.', 'FORBIDDEN');
    }
    const isPrivileged = access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER;
    const b = body && typeof body === 'object' ? body : {};
    const by = isPrivileged ? (b.by || _mergeGateCallerIdentity(access)) : _mergeGateCallerIdentity(access);
    const result = mergeGateWiring.mergeGateAcknowledgeHold(file, params.holdId, { by, note: b.note });
    _respondMergeGateResult(res, result);
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/merge-gate/holds/:holdId/override — I-Gate
  // R1 BLOCKING 3: the issuer, an Operator/Master, or an authorized
  // architect/pm/integrator lane may override. The hold is read FIRST, same
  // reason as ack above.
  route('POST', '/api/sessions/:project/merge-gate/holds/:holdId/override', (req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return;
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayWriteMergeGate(access)) return errorResponse(res, 403, 'Not permitted to override a merge-gate hold.', 'FORBIDDEN');
    const file = _mergeGateFile();
    const existing = mergeInboxGate.getHold(file, params.holdId);
    if (!existing) return errorResponse(res, 404, `No such hold "${params.holdId}"`, 'HOLD_NOT_FOUND');
    if (!_mayOverrideMergeGateHold(access, existing)) {
      return errorResponse(res, 403, 'Only the issuer, the Operator/Admin-PM, or an authorized architect/pm/integrator lane may override this hold.', 'FORBIDDEN');
    }
    const isPrivileged = access.kind === sharedDocsAccess.KINDS.OPERATOR || access.kind === sharedDocsAccess.KINDS.MASTER;
    const b = body && typeof body === 'object' ? body : {};
    const by = isPrivileged ? (b.by || _mergeGateCallerIdentity(access)) : _mergeGateCallerIdentity(access);
    const result = mergeGateWiring.mergeGateOverrideHold(file, params.holdId, { by, reason: b.reason, action: b.action });
    _respondMergeGateResult(res, result);
  }, { gatedAction: 'session-command' });

  // GET /api/sessions/:project/merge-gate/holds — list, optionally ?repo=&activeOnly=true.
  route('GET', '/api/sessions/:project/merge-gate/holds', (req, res, params) => {
    const project = projects.getProjectRow(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadPermissionsFor(access, project.id)) return errorResponse(res, 403, 'Not permitted to read this project\'s merge-gate holds.', 'FORBIDDEN');
    const query = parseQuery(reqUrl(req).search);
    const holds = mergeGateWiring.mergeGateListHolds(_mergeGateFile(), {
      repo: query.repo, activeOnly: query.activeOnly === 'true'
    });
    jsonResponse(res, 200, { holds });
  });

  // GET /api/sessions/:project/merge-gate/holds/:holdId
  route('GET', '/api/sessions/:project/merge-gate/holds/:holdId', (req, res, params) => {
    const project = projects.getProjectRow(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadPermissionsFor(access, project.id)) return errorResponse(res, 403, 'Not permitted to read this project\'s merge-gate holds.', 'FORBIDDEN');
    const hold = mergeInboxGate.getHold(_mergeGateFile(), params.holdId);
    if (!hold) return errorResponse(res, 404, `No such hold "${params.holdId}"`, 'HOLD_NOT_FOUND');
    jsonResponse(res, 200, { hold });
  });

  // GET /api/sessions/:project/merge-gate/evaluate — ?repo=&pr=&branch=&issue=&autoMerge=true
  route('GET', '/api/sessions/:project/merge-gate/evaluate', (req, res, params) => {
    const project = projects.getProjectRow(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayReadPermissionsFor(access, project.id)) return errorResponse(res, 403, 'Not permitted to evaluate this project\'s merge-gate.', 'FORBIDDEN');
    const query = parseQuery(reqUrl(req).search);
    const result = mergeGateWiring.mergeGateEvaluate({
      file: _mergeGateFile(), identity: _mergeGateIdentity(query), autoMerge: query.autoMerge === 'true'
    });
    _respondMergeGateResult(res, result);
  });

  // POST /api/sessions/:project/merge-gate/publish-status — inert unless body.enabled === true.
  route('POST', '/api/sessions/:project/merge-gate/publish-status', async (req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return;
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayWriteMergeGate(access)) return errorResponse(res, 403, 'Not permitted to publish this project\'s merge-gate status check.', 'FORBIDDEN');
    const b = body && typeof body === 'object' ? body : {};
    const result = await mergeGateWiring.publishMergeGateStatusCheck({
      file: _mergeGateFile(), identity: _mergeGateIdentity(b), sha: b.sha, enabled: b.enabled === true
    });
    _respondMergeGateResult(res, result);
  }, { gatedAction: 'session-command' });

  // ---------------------------------------------------------------------
  // #2888 (Architect Scope Ruling A501-W1C-R1, I-Gate R2): mounting
  // lib/chunk-boundary-http.js's already-self-contained handlers onto
  // real routes, Slice 3 of #2836/#1889. Every handler already returns its
  // own `statusSurface` (lib/chunk-boundary-ui.js's view model) alongside
  // the raw receipt, so these routes serve that verbatim -- no extra
  // transformation needed here.
  // ---------------------------------------------------------------------

  /**
   * Whether `access` may write a chunk-boundary receipt for `project` (the
   * URL's own resolved target) -- the Operator or the Master always may;
   * a verified PROJECT launch only when it IS that project (I-Gate R1:
   * unlike merge-gate holds, whose whole point is authority that travels
   * across lanes per #1717, a chunk-boundary receipt is one project's own
   * build-chunk evidence -- a different lane's launch naming this
   * project's URL has no legitimate reason to create or transition it).
   * `_receiptBelongsToProject`'s check on an EXISTING receipt is a second,
   * narrower boundary (the named receipt id itself), not a substitute for
   * this one: that check alone let a project-B caller pass by simply
   * naming project A's own URL and an existing project-A receipt id.
   * @param {{kind: string, projectId: (number|null)}} access
   * @param {{id: number}} project
   * @returns {boolean}
   */
  function _mayWriteChunkBoundary(access, project) {
    return access.kind === sharedDocsAccess.KINDS.OPERATOR
      || access.kind === sharedDocsAccess.KINDS.MASTER
      || (access.kind === sharedDocsAccess.KINDS.PROJECT && access.projectId === project.id);
  }

  /**
   * Whether a verified project caller may record the coordinator-owned half
   * of a subordinate project's clear boundary. Receipt creation and Builder
   * transitions remain owner-only through {@link _mayWriteChunkBoundary};
   * only clear-intent and clear-outcome admit the same delegated `clear`
   * authority the lifecycle route itself already enforces.
   * @param {{kind: string, projectId: (number|null)}} access
   * @param {{id: number}} project
   * @returns {boolean}
   */
  function _mayRecordChunkBoundaryClear(access, project) {
    if (_mayWriteChunkBoundary(access, project)) return true;
    if (access.kind !== sharedDocsAccess.KINDS.PROJECT) return false;
    return _hasDelegatedLifecycleAuthority(access.projectId, project.id)
      || sessionHierarchy.canSuperiorExecute(project, access, 'clear');
  }

  /** Map a chunk-boundary handler's `{ok:false, code}` refusal to its HTTP status. */
  function _chunkBoundaryStatus(code) {
    return {
      CHUNK_BOUNDARY_RECEIPT_NOT_FOUND: 404,
      CHUNK_BOUNDARY_SUPERSEDED: 409,
      CHUNK_BOUNDARY_TRANSITION_INVALID: 409,
      CHUNK_BOUNDARY_OUTCOME_ALREADY_RECORDED: 409,
      CHUNK_BOUNDARY_OUTCOME_NOT_SUCCESSFUL: 409
    }[code] || 400;
  }

  /**
   * Answer a chunk-boundary handler's `{ok, ...}` result (every one of
   * `handleCreateReceipt`/`handleGetReceipt`/`handleMarkReadyToClear`/etc.
   * except `handleValidateNextChunkDispatch`, which answers through {@link
   * _respondChunkBoundaryAdmission} instead).
   * @param {object} res
   * @param {object} result
   * @param {number} [okStatus] - HTTP status on `ok:true` (200 unless given)
   * @returns {void}
   */
  function _respondChunkBoundaryResult(res, result, okStatus = 200) {
    if (result.ok) return jsonResponse(res, okStatus, result);
    return errorResponse(res, _chunkBoundaryStatus(result.code), result.message, result.code, { statusSurface: result.statusSurface });
  }

  /**
   * Whether `receipt` (or a `null` "no such receipt" answer) belongs to
   * `project` -- the same "the URL's :project authorizes, a caller-named id
   * must not reach across projects" check the merge-gate and governed-wrap
   * routes above already apply, adapted to a receipt that already carries
   * its own `projectId`.
   * @param {object} res
   * @param {object|null} receipt
   * @param {object} project
   * @param {string} receiptId - For the 404 message when `receipt` is null or mismatched
   * @returns {boolean}
   */
  function _receiptBelongsToProject(res, receipt, project, receiptId) {
    if (!receipt || receipt.projectId !== project.id) {
      errorResponse(res, 404, `No chunk-boundary receipt "${receiptId}" for "${project.name}".`, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');
      return false;
    }
    return true;
  }

  // POST /api/sessions/:project/chunk-boundary — create a receipt.
  // `projectId` is always the URL's resolved project, never trusted from
  // the body (same reasoning as every other identity field derived from
  // verified context elsewhere in this file).
  route('POST', '/api/sessions/:project/chunk-boundary', (req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return;
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const access = sharedDocsAccess.resolveAccess(req);
    if (!_mayWriteChunkBoundary(access, project)) return errorResponse(res, 403, 'Not permitted to create a chunk-boundary receipt.', 'FORBIDDEN');
    const b = body && typeof body === 'object' ? body : {};
    const result = chunkBoundaryHttp.handleCreateReceipt({ ...b, projectId: project.id });
    _respondChunkBoundaryResult(res, result, result.ok && !result.replay ? 201 : 200);
  }, { gatedAction: 'session-command' });

  // GET /api/sessions/:project/chunk-boundary/:receiptId — read one receipt.
  route('GET', '/api/sessions/:project/chunk-boundary/:receiptId', (req, res, params) => {
    const project = projects.getProjectRow(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const existing = chunkBoundary.getChunkBoundaryReceipt(params.receiptId);
    if (!_receiptBelongsToProject(res, existing, project, params.receiptId)) return;
    const result = chunkBoundaryHttp.handleGetReceipt(params.receiptId);
    // `boundClear` tells a client that this server takes the bound clear above.
    _respondChunkBoundaryResult(res, result.ok ? { ...result, boundClear: true } : result);
  });

  // GET /api/sessions/:project/chunk-boundary?assignmentId=&chunkNumber= —
  // the receipt on record for one (project, assignment, chunk) triple.
  route('GET', '/api/sessions/:project/chunk-boundary', (req, res, params) => {
    const project = projects.getProjectRow(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const query = parseQuery(reqUrl(req).search);
    const chunkNumber = _coercePosInt(query.chunkNumber);
    if (!query.assignmentId || typeof chunkNumber !== 'number') {
      return errorResponse(res, 400, 'assignmentId and chunkNumber (a positive integer) are both required.', 'BAD_REQUEST');
    }
    _respondChunkBoundaryResult(res, chunkBoundaryHttp.handleGetReceiptForChunk(project.id, query.assignmentId, chunkNumber));
  });

  /**
   * The shared preamble every chunk-boundary MUTATION route on an existing
   * receipt needs: project lookup, the coordinator gate, write
   * permission, and that the named receipt actually belongs to this
   * project. Returns the project row to proceed with, or `null` once a
   * refusal has already been written.
   * @param {object} req
   * @param {object} res
   * @param {object} params
   * @param {{allowDelegatedClear?: boolean}} [options]
   * @returns {object|null}
   */
  function _chunkBoundaryMutationPreamble(req, res, params, options = {}) {
    const project = projects.getProjectRow(params.project);
    if (project && coordinatorGateRefused(req, res, project.id, 'session-command')) return null;
    if (!project) {
      errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
      return null;
    }
    const access = sharedDocsAccess.resolveAccess(req);
    let mayWrite;
    try {
      mayWrite = options.allowDelegatedClear
        ? _mayRecordChunkBoundaryClear(access, project)
        : _mayWriteChunkBoundary(access, project);
    } catch (err) {
      if (!(err instanceof controlState.ControlError)) throw err;
      errorResponse(res, err.status, err.message, err.code, err.details || {});
      return null;
    }
    if (!mayWrite) {
      errorResponse(res, 403, 'Not permitted to act on this chunk-boundary receipt.', 'FORBIDDEN');
      return null;
    }
    const existing = chunkBoundary.getChunkBoundaryReceipt(params.receiptId);
    if (!_receiptBelongsToProject(res, existing, project, params.receiptId)) return null;
    return project;
  }

  // POST /api/sessions/:project/chunk-boundary/:receiptId/ready-to-clear
  route('POST', '/api/sessions/:project/chunk-boundary/:receiptId/ready-to-clear', (req, res, params) => {
    if (!_chunkBoundaryMutationPreamble(req, res, params)) return;
    _respondChunkBoundaryResult(res, chunkBoundaryHttp.handleMarkReadyToClear(params.receiptId));
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/chunk-boundary/:receiptId/clear-intent
  route('POST', '/api/sessions/:project/chunk-boundary/:receiptId/clear-intent', (req, res, params, body) => {
    if (!_chunkBoundaryMutationPreamble(req, res, params, { allowDelegatedClear: true })) return;
    const b = body && typeof body === 'object' ? body : {};
    _respondChunkBoundaryResult(res, chunkBoundaryHttp.handleRecordClearIntent(params.receiptId, b));
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/chunk-boundary/:receiptId/clear-outcome
  route('POST', '/api/sessions/:project/chunk-boundary/:receiptId/clear-outcome', (req, res, params, body) => {
    if (!_chunkBoundaryMutationPreamble(req, res, params, { allowDelegatedClear: true })) return;
    const b = body && typeof body === 'object' ? body : {};
    _respondChunkBoundaryResult(res, chunkBoundaryHttp.handleRecordClearOutcome(params.receiptId, b));
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/chunk-boundary/:receiptId/ready-after-clear
  route('POST', '/api/sessions/:project/chunk-boundary/:receiptId/ready-after-clear', (req, res, params, body) => {
    if (!_chunkBoundaryMutationPreamble(req, res, params)) return;
    const b = body && typeof body === 'object' ? body : {};
    _respondChunkBoundaryResult(res, chunkBoundaryHttp.handleAcknowledgeReadyAfterClear(params.receiptId, b));
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/chunk-boundary/:receiptId/supersede
  route('POST', '/api/sessions/:project/chunk-boundary/:receiptId/supersede', (req, res, params, body) => {
    if (!_chunkBoundaryMutationPreamble(req, res, params)) return;
    const b = body && typeof body === 'object' ? body : {};
    _respondChunkBoundaryResult(res, chunkBoundaryHttp.handleSupersede(params.receiptId, b));
  }, { gatedAction: 'session-command' });

  // POST /api/sessions/:project/chunk-boundary/validate-next-dispatch — the
  // admission gate itself, a pure read. Answers 200 with the verdict inline
  // (`ok:true`/`ok:false, hold:true`), the same "a gate's own refusal is a
  // normal answer, not an HTTP error" convention `/merge-gate/evaluate`
  // above already uses -- a HOLD is an expected, common outcome here, not
  // a caller mistake. `projectId` is forced from the URL, same as the
  // create-receipt route.
  route('POST', '/api/sessions/:project/chunk-boundary/validate-next-dispatch', (req, res, params, body) => {
    const project = projects.getProjectRow(params.project);
    if (!project) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const b = body && typeof body === 'object' ? body : {};
    const result = chunkBoundaryHttp.handleValidateNextChunkDispatch({ ...(b.candidate || {}), projectId: project.id }, b.opts);
    jsonResponse(res, 200, result);
  });

  // ── Admin Fleet / Admin-PM: governed Wrap & Relaunch, attachments (#3137) ──
  // New HTTP surfaces land here, not in server.js (this car's note on routes):
  // the existing `/api/master/*` family (status/ensure/kill/authority) still
  // lives there, outside this car's file envelope.

  // POST /api/master/wrap — capture a continuity handoff capsule, then
  // kill-and-relaunch Admin-PM in one step. See `lib/master.js#wrapMasterSession`
  // for why this is the operator's own authorized action, not a
  // reimplementation of the multi-session continuity protocol.
  route('POST', '/api/master/wrap', (req, res) => {
    if (!_masterOperatorCaller(req, res, 'wrap and relaunch Admin-PM')) return;

    const result = master.wrapMasterSession();
    if (!result.wrapped) {
      return errorResponse(res, 500, result.error, result.code || 'MASTER_WRAP_FAILED');
    }
    if (result.relaunch.error) {
      // The capsule is already safely on disk — only the relaunch half failed.
      // Reported as a 500 naming the relaunch's own code/error, with the
      // capsule info still attached, so a retry (or a manual Restart) is not
      // starting from nothing.
      return jsonResponse(res, 500, {
        ok: false,
        error: result.relaunch.error,
        code: result.relaunch.code || 'MASTER_ENSURE_FAILED',
        capsule: result.capsule,
        learning: result.learning
      });
    }
    jsonResponse(res, 200, { ok: true, capsule: result.capsule, learning: result.learning, relaunch: result.relaunch });
  });

  // GET /api/master/learnings — what earlier wraps kept (#3500), for the
  // operator and the live Admin-PM. Returns the stored files verbatim: they are
  // untrusted data, and nothing here reads meaning into them. There is no
  // write route.
  route('GET', '/api/master/learnings', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!_masterOperatorOrMasterCaller(req, res, "read Admin-PM's learnings")) return;
    jsonResponse(res, 200, { ok: true, ...adminLearnings.readStored(master.masterHome()) });
  });

  // POST /api/master/attachments — save a photo/screenshot for Admin-PM and
  // notify its pane with a content-free pointer (never the bytes themselves —
  // same "pointer, not payload" rule `lib/routes/secure-clipboard.js`'s own
  // `mode: 'paste'` follows, and for the same reason: whatever sits at a tmux
  // pane's prompt is the engine's own chat composer, so only a saved-path
  // sentence may ever land there).
  // Body: { filename: string, content: string (base64), notify?: boolean (default true) }
  route('POST', '/api/master/attachments', async (req, res, _params, body) => {
    if (!_masterOperatorCaller(req, res, 'attach a photo or screenshot for Admin-PM')) return;

    if (!body || typeof body !== 'object' || typeof body.filename !== 'string' || body.filename.length === 0) {
      return errorResponse(res, 400, 'The request body must carry a non-empty `filename`.', 'BAD_REQUEST');
    }
    if (typeof body.content !== 'string' || body.content.length === 0) {
      return errorResponse(res, 400, 'The request body must carry non-empty base64 `content`.', 'BAD_REQUEST');
    }

    let written;
    try {
      written = secureClipboard.writeSecretFile(_masterAttachmentTarget(), {
        filename: body.filename, content: body.content, encoding: 'base64'
      });
    } catch (err) {
      return errorResponse(res, 400, err.message, 'ATTACHMENT_WRITE_FAILED');
    }

    if (body.notify === false) {
      return jsonResponse(res, 200, { ok: true, notified: false, ...written });
    }
    const notice = `Attachment: a photo/screenshot was saved to ${written.relPath} (${written.bytes} bytes).`;
    const notifyResult = await master.injectMasterCommandAsync(notice, { enter: false, queue: true });
    log.info('Admin-PM attachment saved', {
      filename: body.filename, bytes: written.bytes, notified: notifyResult.ok
    });
    jsonResponse(res, 200, { ok: true, notified: notifyResult.ok, notifyError: notifyResult.ok ? null : notifyResult.error, ...written });
  }, { maxBodySize: MASTER_ATTACHMENT_MAX_BODY_SIZE });

  // GET /api/master/attachments — pending attachment files (metadata only).
  route('GET', '/api/master/attachments', (req, res) => {
    if (!_masterOperatorCaller(req, res, "list Admin-PM's pending attachments")) return;
    jsonResponse(res, 200, { files: secureClipboard.listSecretFiles(_masterAttachmentTarget()) });
  });

  // GET /api/master/attachments/:filename — one pending image, for the
  // composer's thumbnail preview. Only raster images are served
  // (`lib/secure-clipboard.js#readImageFile`); see that function's own
  // docblock for why that is safe against a non-image file of the same name.
  route('GET', '/api/master/attachments/:filename', (req, res, params) => {
    if (!_masterOperatorCaller(req, res, 'preview a pending Admin-PM attachment')) return;

    let image;
    try {
      image = secureClipboard.readImageFile(_masterAttachmentTarget(), params.filename);
    } catch (err) {
      if (err.status && err.code) return errorResponse(res, err.status, err.message, err.code);
      throw err;
    }
    res.writeHead(200, {
      'Content-Type': image.contentType,
      'Content-Length': image.bytes,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'",
      'Cache-Control': 'private, no-store'
    });
    res.end(image.buffer);
  });

  // DELETE /api/master/attachments/:filename
  route('DELETE', '/api/master/attachments/:filename', (req, res, params) => {
    if (!_masterOperatorCaller(req, res, 'delete a pending Admin-PM attachment')) return;

    let result;
    try {
      result = secureClipboard.deleteSecretFile(_masterAttachmentTarget(), params.filename);
    } catch (err) {
      return errorResponse(res, 400, err.message, 'BAD_REQUEST');
    }
    if (!result.deleted) return errorResponse(res, 404, `No pending attachment named "${params.filename}"`, 'NOT_FOUND');
    jsonResponse(res, 200, { ok: true, filename: params.filename, deleted: true });
  });
}

/**
 * Every live session's own usage reading, built from the real store (#2787)
 * — the single place both `GET /api/usage/sessions` route handlers above
 * assemble `buildSessionUsageReadings`'s real inputs, so the list and
 * single-session routes can never disagree on how a reading is built.
 * @param {{lowUsageHandoffThresholdPct?: string}} query
 * @returns {Promise<object[]>}
 */
async function _buildUsageSessionReadings(query) {
  const projects = new Map(store.projects.list().map((p) => [p.id, p]));
  const thresholdPct = query.lowUsageHandoffThresholdPct !== undefined
    ? Number(query.lowUsageHandoffThresholdPct) : undefined;
  return usageWindows.buildSessionUsageReadings({
    sessions: store.sessions.listLiveAll(),
    projects,
    // No explicit getActiveModel here: buildSessionUsageReadings' own
    // default (_defaultGetActiveModel) already calls
    // profileReconciler._observeViaTrustedSource — passing it again would
    // just duplicate the default with no divergence (Critic note).
    lowUsageHandoffThresholdPct: Number.isFinite(thresholdPct) ? thresholdPct : undefined
  });
}

/**
 * Apply `GET /api/usage/sessions`'s own optional filters to an already-built
 * reading list (#2787).
 * @param {object[]} readings
 * @param {{projectId?: string, engine?: string, lowOnly?: string}} query
 * @returns {object[]}
 */
function _filterUsageSessionReadings(readings, query) {
  let out = readings;
  if (query.projectId !== undefined) {
    const projectId = Number(query.projectId);
    out = out.filter((r) => r.projectId === projectId);
  }
  if (query.engine) {
    out = out.filter((r) => r.engine === query.engine);
  }
  if (query.lowOnly === 'true') {
    out = out.filter((r) => r.lowUsageHandOffRecommended);
  }
  return out;
}

module.exports = { register };
