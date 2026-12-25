'use strict';

/**
 * Caller-identity helpers shared by several route families — the project a
 * verified launch acts for (`_callerProjectId`) and the operator proofs
 * (`_operatorProofOf`, `_requireOperatorWrite`, `_requireOperatorRead`) —
 * moved out of `server.js` unchanged (#2248). `_requireOperatorPageRead` joined
 * them later (#4134).
 *
 * Owned by no one family: the launch recovery routes, the session lifecycle
 * routes and the startup prompt prove the operator through the same two
 * functions, and the recovery-mode decision records its clearance through the
 * same proof, so that two records of one request cannot disagree about it.
 *
 * The proofs still call four gate helpers that live in `server.js` with the
 * rest of the login gate: `_gateIdentity`, `_isSameOriginClear`,
 * `_isSameOriginRead` and `_refuseDuringFallback`. Requiring them from here would be a cycle, so the
 * entry point binds them once at load through `_bind(deps)`, the shape the
 * store's domain modules use for their database handle. Every proof runs at
 * request time, after the entry point has loaded, so the binding is in place
 * before the first one is asked for. When the gate has a module of its own,
 * this one requires the four from there and `_bind` goes.
 *
 * The coordinator epoch gate (`coordinatorGateRefused`) and the engine-thread
 * reader it asks (`_engineThread`) live here for the same reason as the
 * proofs: the workload write, the session commands, the wrap routes and the
 * Medusa and session-rule mutations all apply the one gate, so it is owned by
 * no one family.
 *
 * @module lib/routes/_callers
 */

const { createLogger } = require('../logger');
const authGate = require('../auth-gate');
const authSession = require('../auth-session');
const openInstallToken = require('../open-install-token');
const sharedDocsAccess = require('../shared-docs-access');
const launchBindingGuard = require('../launch-binding-guard');
const masterAuthority = require('../master-authority');
const advisor = require('../advisor');
const store = require('../store');
const controlState = require('../control-state');
const { resolveControlCaller } = require('../control-auth');
const coordinatorRotation = require('../coordinator-rotation');
const fleetProvisioner = require('../fleet-provisioner');
const sessionHierarchy = require('../session-hierarchy');
const { errorResponse, jsonResponse, reqUrl } = require('./_kernel');

// The logger keeps the entry point's name so every log line these proofs
// write reads exactly as it did before the move.
const log = createLogger('server');

// The four gate helpers still resident in `server.js`, set by `_bind`.
let _gateIdentity;
let _isSameOriginClear;
let _isSameOriginRead;
let _refuseDuringFallback;

/**
 * Bind the gate helpers the proofs call. The entry point calls this once, at
 * load, before any route can be served.
 * @param {object} deps - The gate helpers still resident in `server.js`.
 * @param {(req: object, socket: object, pathname: string) => {sessionToken: (string|null), session: (object|null), machineClient: boolean}} deps._gateIdentity -
 *   Who the login gate says is asking: the session token and row, and whether the client is a local process.
 * @param {(req: object, what?: string) => ({ok: true}|{ok: false, error: string, code: string})} deps._isSameOriginClear -
 *   Whether a browser-shaped write came from this server's own dashboard.
 * @param {(req: object, what: string) => ({ok: true}|{ok: false, error: string, code: string})} deps._isSameOriginRead -
 *   The same question of a read, which carries no `Origin`.
 * @param {(res: object, action: string) => void} deps._refuseDuringFallback -
 *   Answer 409 while the login is stood down behind Caddy's password.
 * @returns {void}
 */
function _bind(deps) {
  ({ _gateIdentity, _isSameOriginClear, _isSameOriginRead, _refuseDuringFallback } = deps);
}

/**
 * The project a caller acts for, when it is a verified project launch.
 * @param {object} req - The request.
 * @returns {number|null}
 */
function _callerProjectId(req) {
  const access = sharedDocsAccess.resolveAccess(req);
  return access.kind === sharedDocsAccess.KINDS.PROJECT ? access.projectId : null;
}

/**
 * The proof behind a request that was already admitted as the operator's: the
 * word its decision is recorded with, and who was named.
 *
 * It admits and refuses nothing. Each caller's own guard has done that, and
 * this says only what that admission rested on, so that every record of an
 * operator's decision (a recovery clear, a recovery-mode decision) uses one
 * rule and two of them cannot disagree about the same request.
 *
 * `operator-verified` needs all three: a gate that is `armed`, a session, and
 * that session's CSRF token on the request. Everything else is
 * `open-install-unverified`, which is the honest word wherever TangleClaw's
 * own login identified nobody: an `open` install, and `fallback`, where
 * Caddy's login stands in front and TangleClaw cannot say who came through it.
 * The default is the unverified word so that a state this function does not
 * know can never be recorded as a verified person.
 * @param {http.IncomingMessage} req - The request, as annotated by `handleRequest`
 * @returns {{clearance: ('operator-verified'|'open-install-unverified'), actor: (string|null)}}
 */
function _operatorProofOf(req) {
  if (req.tcGateState === authGate.GATE_STATES.ARMED && req.tcSession
    && authSession.csrfTokenMatches(authSession.csrfTokenFromRequest(req), req.tcSession.csrfToken)) {
    return { clearance: 'operator-verified', actor: req.tcSession.username };
  }
  return { clearance: 'open-install-unverified', actor: null };
}

/**
 * Prove that a state-changing request is the OPERATOR's, or refuse it.
 *
 * One implementation for every write that records a decision as an operator's
 * (the launch recovery clear, the startup prompt), so the proof cannot drift
 * between them. The launch reconciliation read uses it too, although it
 * changes nothing: what it serves is for the operator alone, and it is sent as
 * a POST so that this proof applies to it whole. That route serves only an
 * `operator-verified` result and refuses the open-install one.
 *
 * The branches key on the GATE STATE first, never on "is there a
 * session". An `armed` install with a failed authentication has no
 * `req.tcSession`, and the order below is what keeps that request from falling
 * through to the open-install branch and being honoured as an anonymous
 * browser: each state is answered by its own branch, and anything
 * unrecognised is refused rather than defaulted.
 *
 * Every refusal is logged. On an install with no login these checks are the
 * ONLY barrier on a state-changing write, so a rejected attempt that left no
 * trace would make "did anything try this" answerable only for the attempts
 * that worked.
 *
 * @param {http.IncomingMessage} req - The request.
 * @param {http.ServerResponse} res - The response, written on refusal.
 * @param {object} o - What is being attempted, for logs and messages.
 * @param {string} o.logEvent - Log line for a refusal, e.g. 'Refused a recovery clear'.
 * @param {object} o.logContext - Extra log fields (e.g. `{project}`).
 * @param {string} o.fallbackAction - Phrase for `_refuseDuringFallback`.
 * @param {string} o.sameOriginWhat - Subject of a cross-site refusal, e.g. 'A recovery clear'.
 * @param {string} o.unauthenticated - 401 message on an armed gate with no session.
 * @param {string} o.machineClient - 403 message for a local process on an open gate.
 * @param {string} o.openToken - 403 message for a missing open-install token.
 * @param {(gateState: string) => string} o.gateUnsupported - 409 message for any other gate state.
 * @returns {{clearance: string, actor: (string|null)}|null} The proof, or null
 *   when a refusal was already sent.
 */
function _requireOperatorWrite(req, res, o) {
  const gateState = req.tcGateState;
  const logFields = (code, extra = {}) => ({ code, ...o.logContext, gateState, ...extra });
  // 1. Fallback — TangleClaw's own login is stood down behind Caddy's, so it
  //    cannot say who this is and must not record that anyone verified it.
  if (gateState === authGate.GATE_STATES.FALLBACK) {
    _refuseDuringFallback(res, o.fallbackAction);
    return null;
  }

  if (gateState === authGate.GATE_STATES.ARMED) {
    // 2. Armed — a login is in force, so an operator's session is the only
    //    thing that proves it. Machine clients and failed authentication end
    //    here with a 401 and never reach step 3.
    if (!req.tcSession) {
      log.warn(o.logEvent, logFields('UNAUTHENTICATED'));
      errorResponse(res, 401, o.unauthenticated, 'UNAUTHENTICATED');
      return null;
    }
    // The perimeter already refused this write without a valid CSRF token. It
    // is asserted again here rather than inherited: this write records a
    // decision as an operator's, and a guard it does not own is a guard that
    // can move out from under it without this file changing. Through the SAME
    // `csrfTokenMatches` the perimeter uses, though — a hand-rolled `!==` would
    // be a copy that inherits none of its type-, length- and timing-safety, so
    // a later hardening of that function would silently skip the one write that
    // records who an operator is.
    if (!authSession.csrfTokenMatches(authSession.csrfTokenFromRequest(req), req.tcSession.csrfToken)) {
      log.warn(o.logEvent, logFields('CSRF_TOKEN_INVALID', { username: req.tcSession.username }));
      errorResponse(res, 403, 'This request is missing a valid CSRF token.', 'CSRF_TOKEN_INVALID');
      return null;
    }
    return _operatorProofOf(req);
  }

  if (authGate.isOpen(gateState)) {
    // 3. Open — the login is explicitly disabled, so nothing here can prove a
    //    person. The checks stop a CROSS-SITE browser and nothing more, and the
    //    clearance word records exactly that.
    //
    //    The gate stands down in `open`, so `handleRequest` resolved no
    //    identity: this branch asks for one itself rather than reading a field
    //    that is null for two different reasons.
    const identity = _gateIdentity(req, req.socket, reqUrl(req).pathname);
    if (identity.machineClient) {
      log.warn(o.logEvent, logFields('OPERATOR_REQUIRED'));
      errorResponse(res, 403, o.machineClient, 'OPERATOR_REQUIRED');
      return null;
    }
    const sameOrigin = _isSameOriginClear(req, o.sameOriginWhat);
    if (!sameOrigin.ok) {
      log.warn(o.logEvent, logFields(sameOrigin.code));
      errorResponse(res, 403, sameOrigin.error, sameOrigin.code);
      return null;
    }
    if (!openInstallToken.verify(req.headers['x-tc-open-token'])) {
      log.warn(o.logEvent, logFields('OPEN_INSTALL_TOKEN_INVALID'));
      errorResponse(res, 403, o.openToken, 'OPEN_INSTALL_TOKEN_INVALID');
      return null;
    }
    // Never `operator-verified`. Same-origin plus a page token proves the click
    // came from this server's own dashboard; it does not prove a human, and it
    // cannot exclude a local process that fetched a token of its own.
    return _operatorProofOf(req);
  }

  // 4. Anything else — `account-required`, `locked`, `unreadable`. There is no
  //    fall-through to the open branch, by construction.
  log.warn(o.logEvent, logFields('GATE_STATE_UNSUPPORTED'));
  errorResponse(res, 409, o.gateUnsupported(gateState), 'GATE_STATE_UNSUPPORTED');
  return null;
}

/**
 * `_requireOperatorWrite`, with one more condition checked FIRST: a caller
 * that carries ANY launch-binding header at all (`x-tangleclaw-project-id`,
 * `x-tangleclaw-role`, or `x-tangleclaw-launch-id`) is refused outright,
 * before its shape is asked anything.
 *
 * For the specific class of write `_requireOperatorWrite` alone is not
 * enough to protect: on an OPEN install, `sharedDocsAccess._isOperator`
 * reads ANY dashboard- or browser-shaped request as the operator —
 * including one a project session sent itself, by adding
 * `x-tangleclaw-client: dashboard` or an `Origin` header alongside its own
 * launch-binding headers, plus a page token fetched from its own
 * `GET /api/auth/me` call. `_requireOperatorWrite` on its own would accept
 * that forged shape (PRR-A/PRR-B BLOCKING, independently found twice on two
 * sibling routes granting the same Project Master lifecycle authority:
 * Ruling A491-W2A-R8 for `PATCH /api/config`, then the identical gap in
 * `POST /api/master/authority`, which called `_requireOperatorWrite` alone).
 * A genuine operator's own browser never carries these headers, so refusing
 * any caller that does, before anything else, closes the forgery without
 * touching the legitimate path.
 *
 * @param {object} req - The request.
 * @param {object} res - The response, written on refusal.
 * @param {object} o - Same shape as `_requireOperatorWrite`'s own `o`.
 * @returns {{clearance: string, actor: (string|null)}|null} The proof, or
 *   null when a refusal was already sent.
 */
function _requireOperatorWriteExcludingLaunchBinding(req, res, o) {
  const headers = req.headers || {};
  // Presence, not truthiness: an empty-string header value (`X-Tangleclaw-
  // Project-Id: `) is falsy but still PRESENT, and a caller that sent it
  // alongside a forged dashboard shape must not slip past this exclusion
  // just because the value itself is unusable (PRR-B, Ruling A491-W2A-HF1-R3).
  const carriesLaunchBinding = (
    headers[sharedDocsAccess.PROJECT_HEADER] !== undefined
    || headers[sharedDocsAccess.ROLE_HEADER] !== undefined
    || headers[sharedDocsAccess.LAUNCH_HEADER] !== undefined
  );
  if (carriesLaunchBinding) {
    const refusal = sharedDocsAccess.projectRefusalFor(
      { kind: sharedDocsAccess.KINDS.PROJECT }, sharedDocsAccess.NEEDS.OPERATOR, o.fallbackAction
    );
    log.warn(o.logEvent, { code: refusal.code, reason: 'carries-launch-binding', ...o.logContext });
    errorResponse(res, refusal.status, refusal.message, refusal.code);
    return null;
  }
  return _requireOperatorWrite(req, res, o);
}

/**
 * `_requireOperatorWrite` for a route whose `GET` the dashboard itself sends
 * (#4134).
 *
 * It answers one case itself: a `GET` on an install with no login. The write
 * proof asks for an `Origin` there, which no browser sends on its own page's
 * `GET`, so it refused the dashboard's read every time. This asks
 * `_isSameOriginRead` in its place and keeps the rest, in the same order: no
 * local process, and the page token. Every write and every other gate state
 * goes to `_requireOperatorWrite` itself, so nothing about them can drift here.
 *
 * Not `_requireOperatorRead`, which serves a signed-in operator only.
 * @param {http.IncomingMessage} req - The request.
 * @param {http.ServerResponse} res - The response, written on refusal.
 * @param {object} o - Same shape as `_requireOperatorWrite`'s own `o`.
 * @returns {{clearance: string, actor: (string|null)}|null} The proof, or null
 *   when a refusal was already sent.
 */
function _requireOperatorPageRead(req, res, o) {
  const gateState = req.tcGateState;
  if (req.method !== 'GET' || !authGate.isOpen(gateState)) return _requireOperatorWrite(req, res, o);
  const refuse = (code, message) => {
    log.warn(o.logEvent, { code, ...o.logContext, gateState });
    errorResponse(res, 403, message, code);
    return null;
  };
  if (_gateIdentity(req, req.socket, reqUrl(req).pathname).machineClient) return refuse('OPERATOR_REQUIRED', o.machineClient);
  const sameOrigin = _isSameOriginRead(req, o.sameOriginWhat);
  if (!sameOrigin.ok) return refuse(sameOrigin.code, sameOrigin.error);
  if (!openInstallToken.verify(req.headers['x-tc-open-token'])) return refuse('OPEN_INSTALL_TOKEN_INVALID', o.openToken);
  return _operatorProofOf(req);
}

/**
 * Establish that a read is a signed-in operator's, or send the refusal.
 *
 * For the reads that span every project on the install. They are served only
 * while the login gate is `armed` and the request carries an operator's
 * session: on an install with no login nothing could show that the reader of
 * a fleet-wide answer is the operator. Every other gate state refuses by its
 * own branch, and the gate state is decided before the session is looked at,
 * as in `_requireOperatorWrite`.
 *
 * No CSRF proof is asked for: a GET changes nothing, and a cross-site page
 * cannot read the answer.
 * @param {object} req - Request
 * @param {object} res - Response
 * @param {object} o
 * @param {string} o.logEvent - Log line for a refusal.
 * @param {string} o.fallbackAction - What cannot be done during fallback, for the 409.
 * @param {string} o.noLogin - 403 message for an install with no login.
 * @param {string} o.unauthenticated - 401 message for a caller who is not signed in.
 * @param {(gateState: string) => string} o.gateUnsupported - 409 message for any other gate state.
 * @returns {{actor: string, gateState: string}|null} The reader, or null when a refusal was already sent.
 */
function _requireOperatorRead(req, res, o) {
  const gateState = req.tcGateState;
  const refuse = (status, code, message) => {
    log.warn(o.logEvent, { code, gateState });
    errorResponse(res, status, message, code);
    return null;
  };
  if (gateState === authGate.GATE_STATES.FALLBACK) {
    log.warn(o.logEvent, { code: 'GATE_FALLBACK', gateState });
    _refuseDuringFallback(res, o.fallbackAction);
    return null;
  }
  if (gateState !== authGate.GATE_STATES.ARMED) {
    // The status and code the reconciliation read gives the same condition,
    // so a client handles "this needs a login" once for every operator read.
    if (authGate.isOpen(gateState)) return refuse(403, 'LOGIN_GATE_REQUIRED', o.noLogin);
    return refuse(409, 'GATE_STATE_UNSUPPORTED', o.gateUnsupported(gateState));
  }
  if (!req.tcSession) return refuse(401, 'UNAUTHENTICATED', o.unauthenticated);
  return { actor: req.tcSession.username, gateState };
}

/**
 * Whether a PROJECT caller holds delegated lifecycle authority (#2824) over
 * a DIFFERENT project's lane: the target's own open control assignment names
 * the caller's project in its `authority.lifecycle`, the same test
 * `lib/session-finalize.js`'s DELEGATED mode applies for finalize. This is
 * how a Fleet Coordinator / ProjectManager session launches, relaunches or
 * wraps a member lane without being the operator or the Master. A project
 * never gets this over itself through this path — that is
 * `opts.allowOwnProject`'s question, checked separately.
 * @param {number} callerProjectId - The requesting project's id.
 * @param {number} targetProjectId - The project the route targets.
 * @returns {boolean}
 * @throws {controlState.ControlError} 503 `CONTROL_STATE_UNAVAILABLE` when
 *   the target's stored authority matrix is unreadable — surfaced to the
 *   caller rather than silently treated as "no authority".
 */
function _hasDelegatedLifecycleAuthority(callerProjectId, targetProjectId) {
  if (callerProjectId === targetProjectId) return false;
  const row = store.control.getOpenForProject(targetProjectId);
  if (!row) return false;
  return controlState.hasLifecycleAuthority(row, controlState.projectPrincipal(callerProjectId));
}

/**
 * #3507: a bounded, actionable sentence for each `FleetProvisionerError`
 * code {@link _resolveFleetCoordinatorAuthority} can throw — never the raw
 * thrown `message`, which can (today, harmlessly) name the caller's own
 * project name; this table exists so that stays true by construction
 * rather than by auditing every message `fleet-provisioner.js` might ever
 * compose. Names only facts the caller already knows about itself (that it
 * is not enabled as a Fleet Coordinator, has no active role, or is
 * misnamed) — never a filesystem path, config content, or anything about
 * the TARGET. Shared (moved from `lib/routes/sessions.js`, #3716) so every
 * caller of {@link _resolveFleetCoordinatorAuthority} gets the identical
 * refusal text.
 */
const _COORDINATOR_FAILURE_REASONS = {
  NOT_FOUND: 'the caller\'s own project could not be resolved',
  NOT_FLEET_COORDINATOR: 'the caller\'s own project is not enabled as a Fleet Coordinator (an Operator must enable it first)',
  NO_COORDINATOR_ROLE: 'the caller\'s own project has no active project-manager coordinator role',
  BAD_PM_NAME: 'the caller\'s own project name does not end "-PM", so no fleet namespace can be derived'
};

/**
 * Whether `callerProjectId` holds verified Fleet Coordinator authority over
 * `targetProjectName` — a currently verified Fleet Coordinator (fail closed
 * on unreadable/stale state) AND exact target membership in that
 * coordinator's own fleet namespace, never a name-based guess (#3507,
 * Architect Gate 0 condition 2). The exact predicate that failed is
 * returned, never swallowed to a bare `false`: a failed coordinator
 * predicate must never block an OTHER, independent admission path (#2824
 * delegated lifecycle, #1578 session hierarchy) that both call this and OR
 * the results — every call site preserves that independence.
 * @param {number} callerProjectId
 * @param {string} targetProjectName
 * @returns {{fleetCoordinator: boolean, failedPredicate: ({code: string, reason: string}|null)}}
 */
function _resolveFleetCoordinatorAuthority(callerProjectId, targetProjectName) {
  let authority;
  try {
    authority = fleetProvisioner.verifyCoordinatorAuthority(callerProjectId);
  } catch (err) {
    const code = (err instanceof fleetProvisioner.FleetProvisionerError) ? err.code : 'COORDINATOR_CHECK_FAILED';
    return {
      fleetCoordinator: false,
      failedPredicate: { code, reason: _COORDINATOR_FAILURE_REASONS[code] || 'this caller does not hold verified Fleet Coordinator authority' }
    };
  }
  if (fleetProvisioner.isInFleetNamespace(targetProjectName, authority.prefix)) {
    return { fleetCoordinator: true, failedPredicate: null };
  }
  return {
    fleetCoordinator: false,
    failedPredicate: {
      code: 'OUTSIDE_FLEET_NAMESPACE',
      reason: `the target project is not inside this Fleet Coordinator's own "${authority.prefix}-*" namespace`
    }
  };
}

/**
 * Whether a PROJECT caller holds #1578 session-hierarchy delegated `launch`
 * authority over `targetProject` — the target's own stored hierarchy config
 * names the caller as its EXACT configured `reportsTo` superior AND
 * delegates the `launch` scope (#3716, Architect Gate 0 condition 1: a
 * distinct capability a `wrap`/`clear` grant never implies). Admission is
 * never transitive, reciprocal, or name-based — `session-hierarchy.js`'s
 * `canSuperiorExecute` already resolves exactly one configured id/name, the
 * same guarantee every other delegable scope relies on.
 * @param {number} callerProjectId
 * @param {{id: number, path: string}} targetProject
 * @returns {boolean}
 */
function _hasHierarchyLaunchAuthority(callerProjectId, targetProject) {
  return sessionHierarchy.canSuperiorExecute(
    targetProject,
    { kind: sharedDocsAccess.KINDS.PROJECT, projectId: callerProjectId },
    'launch'
  );
}

/**
 * The ONE central authorization evaluator for delegated launch/relaunch
 * admission over a DIFFERENT project (#3716, Architect Gate 0 condition 3)
 * — the SAME function the read-only launch-check route and the mutating
 * launch route both call, so a check can never answer anything the real
 * launch would not also grant, and the mutating route re-evaluates this
 * exact predicate at execution time rather than trusting a prior check as
 * a capability token. Pure: reads live state only, writes nothing, caches
 * nothing. Composes three independent admission paths — #2824 delegated
 * lifecycle authority, #1578 session-hierarchy `launch` delegation, and a
 * verified Fleet Coordinator for a project inside its own fleet namespace —
 * any ONE of which admits; a failed Fleet Coordinator predicate never
 * blocks the other two (same independence `lib/routes/sessions.js`'s
 * existing model-switch/recover-retired-model routes already preserve).
 * Covers only the cross-project case: a project never gets this over
 * itself here (that is `opts.allowOwnProject`'s separate question).
 * @param {number} callerProjectId - The verified caller's own project id.
 * @param {{id: number, name: string, path: string}} targetProject - The
 *   project row the launch targets.
 * @returns {{allowed: boolean, basis: (string|null), failedPredicate: ({code: string, reason: string}|null)}}
 *   `basis` is `'delegated-lifecycle'`, `'session-hierarchy'`, or
 *   `'fleet-coordinator'` when `allowed`, else `null`. `failedPredicate`
 *   names why the FLEET COORDINATOR path specifically did not admit the
 *   caller (diagnostic only; never blocks the other two paths).
 * @throws {controlState.ControlError} 503 `CONTROL_STATE_UNAVAILABLE` when
 *   #2824's stored authority matrix is unreadable — surfaced to the
 *   caller, never silently read as "no authority".
 */
function evaluateDelegatedLaunchAuthority(callerProjectId, targetProject) {
  if (callerProjectId === targetProject.id) return { allowed: false, basis: null, failedPredicate: null };
  if (_hasDelegatedLifecycleAuthority(callerProjectId, targetProject.id)) {
    return { allowed: true, basis: 'delegated-lifecycle', failedPredicate: null };
  }
  if (_hasHierarchyLaunchAuthority(callerProjectId, targetProject)) {
    return { allowed: true, basis: 'session-hierarchy', failedPredicate: null };
  }
  const coordinatorCheck = _resolveFleetCoordinatorAuthority(callerProjectId, targetProject.name);
  if (coordinatorCheck.fleetCoordinator) {
    return { allowed: true, basis: 'fleet-coordinator', failedPredicate: null };
  }
  return { allowed: false, basis: null, failedPredicate: coordinatorCheck.failedPredicate };
}

/**
 * Prove that a session-lifecycle mutation (#2129) is the operator's, the
 * Project Master's under its own lifecycle authority, a Fleet
 * Coordinator/ProjectManager's delegated lifecycle authority over the
 * target lane (#2824, {@link _hasDelegatedLifecycleAuthority}), or the
 * project's own verified session acting on itself where that is permitted —
 * or refuse it. Runs AFTER the generic launch-binding floor (`judge()`,
 * `server.js`'s dispatch), which already requires a verified operator,
 * Master or current project launch before any mutating handler is reached;
 * this is the narrower question of which of those may do THIS specific
 * action.
 * Launch/kill (#2129's own gap): a project's own session may never launch
 * or kill itself through these routes — `opts.allowOwnProject` is false
 * there. Launch admits a delegated coordinator (#2824); kill never does,
 * whatever `allowOwnProject` or delegation says — only the operator or the
 * Master may kill a session, full stop (A1889/A2073's own "never Kill").
 * A wrap action is the project's own session wrapping itself, so
 * `allowOwnProject` is true there, but only for its OWN project — a
 * delegated coordinator wrapping a member lane is the separate,
 * always-available path above.
 * @param {object} req - The request.
 * @param {object} res - The response, written on refusal.
 * @param {object} opts
 * @param {string} opts.action - The lifecycle action being attempted (for
 *   the Master's `LIFECYCLE_ACTIONS` allowlist and the refusal message).
 * @param {object|null} [opts.targetProject] - The project row the route
 *   targets (`id`, `name`), when known.
 * @param {boolean} [opts.allowOwnProject=false] - Whether the project's own
 *   verified session may perform this action on itself.
 * @param {object|null} [opts.body] - The parsed request body, for the
 *   Master's `expectedGeneration`.
 * @returns {{allowed: true, caller: object}|null} The caller, or null when a
 *   refusal was already sent.
 */
function _requireSessionLifecycleCaller(req, res, opts = {}) {
  const { action, targetProject = null, allowOwnProject = false, body = null } = opts;

  // #2819, Charter A496 section 3: the Advisor is mechanically refused on
  // every session launch/kill/wrap mutation -- checked before `resolveAccess`
  // even runs, because `sharedDocsAccess` has no concept of an advisor caller
  // to resolve TO (Car 59-A/59-B are file-disjoint this wave; see
  // lib/advisor.js#isAdvisorRequest's own docstring for why this check lives
  // here rather than as a new sharedDocsAccess.KINDS value).
  if (advisor.isAdvisorRequest(req)) {
    log.warn('Session-lifecycle caller refused: the Advisor role may never launch, kill or wrap a session', { action });
    errorResponse(res, 403, 'The Advisor role may never launch, kill or wrap a session.', 'ADVISOR_SCOPE_VIOLATION');
    return null;
  }

  const access = sharedDocsAccess.resolveAccess(req);

  if (access.kind === sharedDocsAccess.KINDS.OPERATOR) {
    return { allowed: true, caller: access };
  }

  if (access.kind === sharedDocsAccess.KINDS.MASTER) {
    let expectedGeneration;
    if (body && Number.isInteger(body.expectedGeneration)) {
      expectedGeneration = body.expectedGeneration;
    } else {
      const header = req.headers && req.headers['x-tangleclaw-authority-generation'];
      const parsed = typeof header === 'string' ? Number.parseInt(header, 10) : NaN;
      if (Number.isInteger(parsed)) expectedGeneration = parsed;
    }
    const verdict = masterAuthority.evaluateLifecycleCall(store.config.load(), {
      headers: req.headers, action, expectedGeneration
    });
    if (!verdict.allowed) {
      errorResponse(res, verdict.status,
        `Project Master lifecycle authority refused "${action}" (${verdict.reason}).`, verdict.code,
        { reason: verdict.reason, toggleState: verdict.toggleState, generation: verdict.generation });
      return null;
    }
    return { allowed: true, caller: access };
  }

  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    const current = store.sessions.getActive(access.projectId);
    if (!current || current.id !== access.sessionId) {
      log.warn('Session-lifecycle caller refused: not the project\'s current active session', { action, projectId: access.projectId });
      errorResponse(res, 403, 'This request\'s launch is not the project\'s current active session.', 'LAUNCH_BINDING_INVALID');
      return null;
    }
    if (allowOwnProject === true && targetProject && access.projectId === targetProject.id) {
      return { allowed: true, caller: access };
    }
    // #2824's delegated authority covers launch/relaunch/wrap (and governed
    // /clear, gated separately by `_isDelegatedSafeClear`) -- never `kill`.
    // A1889/A2073 are explicit that the handoff's delegate may supervise or
    // initiate wrap/finalize, never Kill; this gate is the one place that
    // distinction has to hold for every action, not just the ones built so far.
    if (action !== 'kill' && targetProject && access.projectId !== targetProject.id) {
      // `launch` additionally admits #1578 session-hierarchy delegation and a
      // verified Fleet Coordinator (#3716, Architect Gate 0 condition 3) --
      // the ONE evaluator the read-only launch-check route also calls, never
      // a second copy of this decision. Every OTHER action (`wrap`, `clear`)
      // is unchanged: only #2824 admits them here, exactly as before.
      if (action === 'launch') {
        let evaluated;
        try {
          evaluated = evaluateDelegatedLaunchAuthority(access.projectId, targetProject);
        } catch (err) {
          if (!(err instanceof controlState.ControlError)) throw err;
          errorResponse(res, err.status, err.message, err.code, err.details || {});
          return null;
        }
        if (evaluated.allowed) {
          log.info('Delegated launch authority admitted', {
            action, callerProjectId: access.projectId, targetProjectId: targetProject.id, basis: evaluated.basis
          });
          return { allowed: true, caller: access, launchAuthorityBasis: evaluated.basis };
        }
      } else {
        let delegated;
        try {
          delegated = _hasDelegatedLifecycleAuthority(access.projectId, targetProject.id);
        } catch (err) {
          if (!(err instanceof controlState.ControlError)) throw err;
          errorResponse(res, err.status, err.message, err.code, err.details || {});
          return null;
        }
        if (delegated) return { allowed: true, caller: access };
      }
    }
    log.warn('Session-lifecycle caller refused: a project session may not do this', { action, projectId: access.projectId });
    errorResponse(res, 403,
      `A project's own session may not "${action}" through this route.`, 'SESSION_LIFECYCLE_FORBIDDEN');
    return null;
  }

  // unbound/invalid: fail closed through the same description the generic
  // launch-binding floor already gives a caller, rather than a second,
  // divergent refusal shape for the same underlying state.
  const refusal = launchBindingGuard.refusalFor(launchBindingGuard.describeBinding(req));
  errorResponse(res, refusal.status, refusal.message, refusal.code, { reason: refusal.reason });
  return null;
}

/**
 * The engine thread a request says it came from — the header `tc` forwards
 * from `CODEX_THREAD_ID` — or null.
 * @param {object} req - The request.
 * @returns {string|null}
 */
function _engineThread(req) {
  const v = req.headers && req.headers['x-tangleclaw-engine-thread'];
  return typeof v === 'string' && v ? v : null;
}

/**
 * Decide the coordinator epoch gate (#2032, rulings A2/A11/A12) for a
 * coordinator-authority mutation WITHOUT writing anything to a response --
 * the computation `coordinatorGateRefused` wraps, extracted so a caller that
 * needs the refusal's own status/body (to fold into its own receipt, or to
 * combine with other re-checks before responding once) can get it directly
 * (#3716 Round 6, Architect R-Gate BLOCKING 1: the post-warmup
 * authority/epoch revalidation needs the SAME decision this gate already
 * makes, with a receipt recorded from the real refusal body, not a second,
 * hand-rolled judgment that could drift from this one).
 * @param {object} req - The request.
 * @param {number|null} projectId - The coordinator project the mutation acts for.
 * @param {string} action - The gated action.
 * @param {object} [extra] - `inReplyTo`, `messageIds` or `exchangeId`.
 * @returns {{status: number, body: object}|null} A refusal, or null to proceed.
 */
function evaluateCoordinatorGate(req, projectId, action, extra = {}) {
  // Only a VERIFIED operator is exempt, by control's proof tiers: an
  // operator-shaped request that control would not accept is judged as an
  // unbound caller, never waved through.
  const access = sharedDocsAccess.resolveAccess(req);
  const operator = resolveControlCaller(req).kind === 'operator';
  const judged = operator ? { kind: 'operator' } : (access.kind === 'operator' ? { kind: 'unbound' } : access);
  return coordinatorRotation.gate({ projectId, access: judged, threadId: _engineThread(req), action, ...extra });
}

/**
 * Apply the coordinator epoch gate (#2032, rulings A2/A11/A12) to a
 * coordinator-authority mutation, writing the refusal to `res`.
 * @param {object} req - The request.
 * @param {object} res - The response.
 * @param {number|null} projectId - The coordinator project the mutation acts for.
 * @param {string} action - The gated action.
 * @param {object} [extra] - `inReplyTo`, `messageIds` or `exchangeId`.
 * @returns {boolean} True when refused.
 */
function coordinatorGateRefused(req, res, projectId, action, extra = {}) {
  const refusal = evaluateCoordinatorGate(req, projectId, action, extra);
  if (!refusal) return false;
  log.info('Coordinator epoch gate refused a mutation', { projectId, action, code: refusal.body.code, rotationId: refusal.body.rotationId });
  jsonResponse(res, refusal.status, refusal.body);
  return true;
}

module.exports = {
  _bind, _callerProjectId, _operatorProofOf, _requireOperatorWrite, _requireOperatorWriteExcludingLaunchBinding,
  _requireOperatorPageRead, _requireOperatorRead, _requireSessionLifecycleCaller, _hasDelegatedLifecycleAuthority, coordinatorGateRefused, _engineThread,
  _resolveFleetCoordinatorAuthority, evaluateDelegatedLaunchAuthority, evaluateCoordinatorGate
};
