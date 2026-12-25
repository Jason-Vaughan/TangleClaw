'use strict';

/**
 * The HTTP adapter for `lib/fleet-membership.js` (#3262, V6-009, Car
 * V663-W1-A): a clean route factory, `createV6FleetsRouter(deps)`,
 * exposing add/remove/list for a fleet's own member seats (a
 * `project_groups` roster — see `lib/fleet-membership.js`'s own header for
 * why `v6_fleets`/`v6_resources` cannot represent this).
 *
 * Deliberately NOT registered through `lib/routes/_kernel.js`'s shared
 * `route()` table, and NOT yet mounted in `server.js` at all — same
 * reasoning and the same precedent as `lib/routes/sprint-wave-routes.js`
 * (#2644/#3087): `createV6FleetsRouter` returns its own local route list
 * and a self-contained `handle(req, res)`, built on the kernel's
 * stateless response/body helpers (not its route table), so this module
 * is lift-and-run testable in isolation. Mounting it is out of this
 * car's file envelope this wave: `server.js` is Car V664-W1-D's
 * exclusive file. A future car mounts it (registering each of
 * `endpoints` through the kernel's own route table, the same way
 * `sprint-wave-routes.js` was eventually wired in) once that car's own
 * work has landed.
 *
 * #3460 adds the fleet's decider governance and bulk seat configuration
 * (`lib/fleet-succession.js`): `GET`/`PATCH /api/v6/fleets/:groupId/settings`
 * and `POST /api/v6/fleets/:groupId/bulk-config`. All three are operator-only,
 * through a MANDATORY injected `authorizeOperator(req, res, action)` shaped
 * like `lib/routes/_callers.js#_requireOperatorWrite`: it returns the
 * operator proof (`{clearance, actor}`) or `null` after writing its own
 * refusal. A router built without one answers `MISSING_DEPENDENCY` on those
 * routes, and anything but a proof object is refused, never an unguarded
 * write.
 *
 * #3742 adds `POST /api/v6/fleets/convert`, one backend for turning a project
 * into a fleet or adding seats to one
 * (`lib/fleet-provisioner.js#convertFleet`), for two callers:
 * - the operator, and only signed in. The request activates startup rules and
 *   joins shared groups, which #2378 reserves for a session the login issued;
 *   the page token an install with no login hands out is not enough.
 * - a project whose verified launch belongs to a Fleet Coordinator holding its
 *   fleet's baton. The provisioner checks that grant; this adapter only says
 *   which project is asking, never taking it from the body.
 * Everyone else, the Project Master included, is refused.
 *
 * #3481 adds quota rebalancing (`lib/fleet-rebalance-executor.js`): the policy,
 * a preview of the moves it leads to, applying that preview, and pinning a
 * seat. The policy and the preview ask for the same operator proof as the
 * settings; applying and pinning ask for a signed-in operator.
 *
 * @module lib/routes/v6-fleets
 */

const { jsonResponse, errorResponse, parseBody, reqUrl } = require('./_kernel');
const fleetMembership = require('../fleet-membership');
const fleetSuccession = require('../fleet-succession');
const fleetProvisioner = require('../fleet-provisioner');
const fleetRebalance = require('../fleet-rebalance-executor');

/**
 * Compile one `:param`-bearing pattern to a matcher, independent of the
 * kernel's own route table (see the module doc for why).
 * @param {string} pattern - e.g. `/api/v6/fleets/:groupId/members`.
 * @returns {{regex: RegExp, paramNames: string[]}}
 */
function _compile(pattern) {
  const paramNames = [];
  const regexStr = pattern.replace(/:([^/]+)/g, (_, name) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  return { regex: new RegExp(`^${regexStr}$`), paramNames };
}

/** `{ok, code}` → HTTP status, read from every code `lib/fleet-membership.js` actually returns. */
const STATUS_BY_CODE = {
  FLEET_NOT_FOUND: 404,
  PROJECT_NOT_FOUND: 404,
  NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  MISSING_DEPENDENCY: 500,
  ALREADY_MEMBER: 409,
  ACTIVE_SESSION: 409,
  OPERATOR_ONLY: 403,
  REVISION_CONFLICT: 409,
  NO_MEMBERS: 409,
  BULK_CONFIG_REJECTED: 422,
  PARTIAL_APPLY: 207,
  SEAT_NOT_FOUND: 404,
  BALANCER_OFF: 409,
  PLAN_CHANGED: 409,
  NOTHING_PLANNED: 409,
  RESET_UNKNOWN: 409
};

/** `FleetProvisionerError` code → HTTP status for the convert route. A code not listed answers 500. */
const CONVERT_STATUS = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  NOT_FLEET_COORDINATOR: 403,
  NO_COORDINATOR_ROLE: 403,
  NOT_BATON_HOLDER: 403,
  OUT_OF_NAMESPACE: 403,
  SOURCE_NOT_OWN: 403,
  CALLER_UNRESOLVED: 403,
  BAD_PM_NAME: 409,
  BATON_UNRESOLVED: 409,
  NAME_COLLISION: 409,
  DEST_DIR_EXISTS: 409,
  BRANCH_EXISTS: 409,
  SHARED_GROUP_UNRESOLVED: 409,
  CONTROL_BIND_FAILED: 409,
  NO_ORIGIN: 422,
  SOURCE_NOT_REPO: 422,
  SOURCE_HAS_NO_COMMIT: 422,
  CONTROL_HELD: 423,
  CONTROL_STOPPED: 423,
  CHECKOUT_FAILED: 502,
  CONTROL_STATE_UNAVAILABLE: 503
};

/**
 * Create the v6 fleet-membership router.
 * @param {object} deps
 * @param {{get: Function, listMembers: Function, addMember: Function, removeMember: Function}} deps.groupsApi - `lib/store.js`'s `projectGroups` API.
 * @param {(projectId: number) => boolean} deps.projectExists - MANDATORY (PRR-A R2, PR #3310) — see `lib/fleet-membership.js#addMember`'s own doc. Omitting it here means every `POST` this router handles gets `MISSING_DEPENDENCY` from that function, not a silently-admitted nonexistent project.
 * @param {(legacyProjectId: number) => boolean} deps.isLegacyProjectSessionActive - MANDATORY (PRR-A R2, PR #3310) — see `lib/fleet-membership.js#removeMember`'s own doc. Omitting it here means every `DELETE` this router handles gets `MISSING_DEPENDENCY`, not a silently-bypassed active-session safeguard.
 * @param {(req: object, res: object, action: string) => ({clearance: string, actor: (string|null)}|null)} deps.authorizeOperator - MANDATORY for the settings and bulk-config routes (#3460): returns the operator proof, or null once it has written its own refusal. Omitting it answers `MISSING_DEPENDENCY` on those routes.
 * @param {(req: object) => {kind: string, projectId: (number|null)}} deps.resolveCaller - MANDATORY for the convert route: `lib/shared-docs-access.js#resolveAccess`.
 * @param {(req: object, res: object, projectId: number) => boolean} deps.coordinatorRefused - MANDATORY for the convert route: whether the coordinator's rotation epoch refuses this request, having written the refusal.
 * @param {(request: object, caller: object) => Promise<object>} [deps.convertFleet] - Test seam; default `lib/fleet-provisioner.js#convertFleet`.
 * @param {object} [deps.successionDeps] - Passed through to `lib/fleet-succession.js` (store, liveness, seat validate/apply seams).
 * @param {object} [deps.rebalanceDeps] - Passed through to `lib/fleet-rebalance-executor.js`; without its `observer` (the live activity observer) every move waits.
 * @returns {{routes: object[], endpoints: object[], handle: Function}}
 */
function createV6FleetsRouter(deps) {
  const d = deps || {};
  const memberDeps = () => ({
    groupsApi: d.groupsApi, projectExists: d.projectExists, isLegacyProjectSessionActive: d.isLegacyProjectSessionActive
  });

  function respond(res, result) {
    if (result.ok) {
      jsonResponse(res, result.code === 'CREATED' ? 201 : 200, { ok: true, ...result });
      return;
    }
    const status = STATUS_BY_CODE[result.code] || 400;
    errorResponse(res, status, result.code, result.code);
  }

  async function handleListMembers(_req, res, params) {
    respond(res, fleetMembership.listMembers({ groupId: params.groupId }, memberDeps()));
  }

  async function handleAddMember(_req, res, params, body) {
    const b = body && typeof body === 'object' ? body : {};
    if (!Number.isInteger(b.legacyProjectId)) {
      return errorResponse(res, 400, 'legacyProjectId must be an integer', 'BAD_REQUEST');
    }
    respond(res, fleetMembership.addMember({ groupId: params.groupId, legacyProjectId: b.legacyProjectId }, memberDeps()));
  }

  async function handleRemoveMember(_req, res, params, body) {
    const legacyProjectId = Number(params.legacyProjectId);
    if (!Number.isInteger(legacyProjectId)) {
      return errorResponse(res, 400, 'legacyProjectId must be an integer', 'BAD_REQUEST');
    }
    const b = body && typeof body === 'object' ? body : {};
    respond(res, fleetMembership.removeMember({ groupId: params.groupId, legacyProjectId, confirmed: b.confirmed === true }, memberDeps()));
  }

  /**
   * Admit only the operator, returning the actor to record for the write, or
   * null once a refusal has been sent: `MISSING_DEPENDENCY` when no operator
   * check was injected; the check's own refusal when it returns null; and a
   * plain `OPERATOR_ONLY` when it returned no proof object without writing
   * anything itself.
   * @param {object} req
   * @param {object} res
   * @param {string} action - What is being attempted, for the check's messages.
   * @param {{signedIn?: boolean}} [opts] - `signedIn`: also refuse a proof that names no signed-in session.
   * @returns {string|null} The actor (`operator:<name>`, or `operator (<clearance>)`), or null when refused.
   */
  function operatorGate(req, res, action, opts = {}) {
    if (typeof d.authorizeOperator !== 'function') {
      errorResponse(res, 500, 'this router was built without an operator check', 'MISSING_DEPENDENCY');
      return null;
    }
    const proof = d.authorizeOperator(req, res, action);
    if (!proof || typeof proof !== 'object' || typeof proof.clearance !== 'string' || !proof.clearance) {
      if (!res.headersSent && !res.writableEnded) errorResponse(res, 403, 'fleet governance is operator-only', 'OPERATOR_ONLY');
      return null;
    }
    if (opts.signedIn && (proof.clearance !== 'operator-verified' || typeof proof.actor !== 'string' || !proof.actor)) {
      errorResponse(res, 403, `Only a signed-in operator can ${action}, and this request carries no sign-in. Turn `
        + 'TangleClaw\'s login on, sign in, and send the request again. Nothing was changed.', 'LOGIN_GATE_REQUIRED');
      return null;
    }
    return typeof proof.actor === 'string' && proof.actor ? `operator:${proof.actor}` : `operator (${proof.clearance})`;
  }

  /**
   * Answer a fleet-succession result: 200 (or 207 for a partial bulk apply)
   * with the result, otherwise the mapped status with its extra fields.
   * @param {object} res
   * @param {object} result
   * @returns {void}
   */
  function respondGovernance(res, result) {
    if (result.ok) {
      jsonResponse(res, 200, result);
      return;
    }
    const status = STATUS_BY_CODE[result.code] || 400;
    if (status === 207) {
      jsonResponse(res, 207, result);
      return;
    }
    const { ok: _ok, code, ...extra } = result;
    const message = (result.errors && result.errors.join('; ')) || result.message || code;
    errorResponse(res, status, message, code, extra);
  }

  /**
   * `GET /api/v6/fleets/:groupId/settings`: the fleet's governance with its chain resolved against the roster.
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string}} params
   * @returns {Promise<void>}
   */
  async function handleGetSettings(req, res, params) {
    if (!operatorGate(req, res, 'read fleet decider settings')) return;
    const read = fleetSuccession.readSettings(params.groupId, d.successionDeps);
    if (!read.ok) return respondGovernance(res, read);
    const { ok, settings, chain, effectiveChain, stale } = read;
    respondGovernance(res, { ok, settings, chain, effectiveChain, stale });
  }

  /**
   * `PATCH /api/v6/fleets/:groupId/settings`: change governance under compare-and-swap (`expectedRevision`).
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string}} params
   * @param {object} body
   * @returns {Promise<void>}
   */
  async function handlePatchSettings(req, res, params, body) {
    const actor = operatorGate(req, res, 'change fleet decider settings');
    if (!actor) return;
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    if (!b) return errorResponse(res, 400, 'body must be an object', 'INVALID_REQUEST');
    const { expectedRevision, ...patch } = b;
    respondGovernance(res, fleetSuccession.updateSettings(params.groupId, patch,
      { expectedRevision, actor }, d.successionDeps));
  }

  /**
   * `POST /api/v6/fleets/:groupId/bulk-config`: apply one seat configuration to many members, all-or-nothing on validation.
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string}} params
   * @param {object} body
   * @returns {Promise<void>}
   */
  async function handleBulkConfig(req, res, params, body) {
    const actor = operatorGate(req, res, 'bulk-configure fleet seats');
    if (!actor) return;
    respondGovernance(res, await fleetSuccession.bulkConfig(params.groupId, body, { actor }, d.successionDeps));
  }

  /**
   * `GET /api/v6/fleets/:groupId/rebalance/policy`: the balancing policy, its revision and what each seat is doing.
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string}} params
   * @returns {Promise<void>}
   */
  async function handleGetRebalancePolicy(req, res, params) {
    if (!operatorGate(req, res, 'read a fleet\'s quota balancing policy')) return;
    respondGovernance(res, fleetRebalance.readPolicy(params.groupId));
  }

  /**
   * `PUT /api/v6/fleets/:groupId/rebalance/policy`: replace the policy under compare-and-swap (`expectedRevision`).
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string}} params
   * @param {object} body
   * @returns {Promise<void>}
   */
  async function handlePutRebalancePolicy(req, res, params, body) {
    const actor = operatorGate(req, res, 'change a fleet\'s quota balancing policy');
    if (!actor) return;
    respondGovernance(res, fleetRebalance.writePolicy(params.groupId, body, actor, d.rebalanceDeps));
  }

  /**
   * `GET /api/v6/fleets/:groupId/rebalance/preview`: the moves a rebalance would make now, and when seats come back.
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string}} params
   * @returns {Promise<void>}
   */
  async function handleRebalancePreview(req, res, params) {
    if (!operatorGate(req, res, 'preview a fleet\'s quota rebalance')) return;
    respondGovernance(res, await fleetRebalance.preview(params.groupId, d.rebalanceDeps));
  }

  /**
   * `POST /api/v6/fleets/:groupId/rebalance/apply`: queue the previewed moves (`planId`). Each one waits for its seat to come to rest.
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string}} params
   * @param {object} body
   * @returns {Promise<void>}
   */
  async function handleRebalanceApply(req, res, params, body) {
    const actor = operatorGate(req, res, 'apply a fleet\'s quota rebalance', { signedIn: true });
    if (!actor) return;
    respondGovernance(res, await fleetRebalance.applyPlan(params.groupId, body, actor, d.rebalanceDeps));
  }

  /**
   * `POST /api/v6/fleets/:groupId/seats/:projectId/pin`: keep a seat where it is, until its quota resets if asked, or release it.
   * @param {object} req
   * @param {object} res
   * @param {{groupId: string, projectId: string}} params
   * @param {object} body
   * @returns {Promise<void>}
   */
  async function handlePinSeat(req, res, params, body) {
    const actor = operatorGate(req, res, 'pin a fleet seat to its engine', { signedIn: true });
    if (!actor) return;
    respondGovernance(res, await fleetRebalance.setPin(params.groupId, Number(params.projectId), body, actor, d.rebalanceDeps));
  }

  /**
   * Say who is asking to convert a fleet, or refuse them.
   * @param {object} req
   * @param {object} res
   * @returns {{kind: 'operator', actor: string}|{kind: 'project', projectId: number}|null} Null once refused.
   */
  function convertCaller(req, res) {
    if (typeof d.resolveCaller !== 'function' || typeof d.coordinatorRefused !== 'function') {
      errorResponse(res, 500, 'this router was built without a caller check', 'MISSING_DEPENDENCY');
      return null;
    }
    const access = d.resolveCaller(req);
    if (access && access.kind === 'operator') {
      const actor = operatorGate(req, res, 'convert or expand a fleet', { signedIn: true });
      return actor ? { kind: 'operator', actor } : null;
    }
    if (access && access.kind === 'project' && Number.isInteger(access.projectId)) {
      return d.coordinatorRefused(req, res, access.projectId) ? null : { kind: 'project', projectId: access.projectId };
    }
    errorResponse(res, 403, 'only a signed-in operator or a Fleet Coordinator\'s own session can convert or expand a fleet', 'FORBIDDEN');
    return null;
  }

  /**
   * `POST /api/v6/fleets/convert`: turn a project into a fleet, or add seats
   * to one. 201 when every seat was made, 207 when some were, and the first
   * failure's own status when none was; `seats` and `failed` say which.
   * @param {object} req
   * @param {object} res
   * @param {object} _params
   * @param {object} body - See `lib/fleet-provisioner.js#convertFleet`.
   * @returns {Promise<void>}
   */
  async function handleConvert(req, res, _params, body) {
    const caller = convertCaller(req, res);
    if (!caller) return;
    let result;
    try {
      result = await (d.convertFleet || fleetProvisioner.convertFleet)(body, caller);
    } catch (err) {
      if (!(err instanceof fleetProvisioner.FleetProvisionerError)) throw err;
      errorResponse(res, CONVERT_STATUS[err.code] || 500, err.message, err.code);
      return;
    }
    if (result.seats.length === 0) {
      const first = result.failed[0];
      errorResponse(res, CONVERT_STATUS[first.code] || 500, `no seat was created; ${first.name}: ${first.message}`, first.code, { failed: result.failed });
      return;
    }
    jsonResponse(res, result.failed.length ? 207 : 201, { ok: result.failed.length === 0, ...result });
  }

  const table = [
    { method: 'POST', pattern: '/api/v6/fleets/convert', handler: handleConvert },
    { method: 'GET', pattern: '/api/v6/fleets/:groupId/settings', handler: handleGetSettings },
    { method: 'PATCH', pattern: '/api/v6/fleets/:groupId/settings', handler: handlePatchSettings },
    { method: 'POST', pattern: '/api/v6/fleets/:groupId/bulk-config', handler: handleBulkConfig },
    { method: 'GET', pattern: '/api/v6/fleets/:groupId/rebalance/policy', handler: handleGetRebalancePolicy },
    { method: 'PUT', pattern: '/api/v6/fleets/:groupId/rebalance/policy', handler: handlePutRebalancePolicy },
    { method: 'GET', pattern: '/api/v6/fleets/:groupId/rebalance/preview', handler: handleRebalancePreview },
    { method: 'POST', pattern: '/api/v6/fleets/:groupId/rebalance/apply', handler: handleRebalanceApply },
    { method: 'POST', pattern: '/api/v6/fleets/:groupId/seats/:projectId/pin', handler: handlePinSeat },
    { method: 'GET', pattern: '/api/v6/fleets/:groupId/members', handler: handleListMembers },
    { method: 'POST', pattern: '/api/v6/fleets/:groupId/members', handler: handleAddMember },
    { method: 'DELETE', pattern: '/api/v6/fleets/:groupId/members/:legacyProjectId', handler: handleRemoveMember }
  ].map((entry) => ({ ...entry, ..._compile(entry.pattern) }));

  /**
   * Match and dispatch one request against this router's own table.
   * @param {object} req - A Node `http.IncomingMessage`.
   * @param {object} res - Its `http.ServerResponse`.
   * @returns {Promise<boolean>} Whether this router handled the request.
   */
  async function handle(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = reqUrl(req).pathname;
    for (const entry of table) {
      if (entry.method !== method) continue;
      const match = pathname.match(entry.regex);
      if (!match) continue;
      const params = {};
      entry.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1]); });
      let body = null;
      if (method !== 'GET' && method !== 'HEAD') {
        try {
          body = await parseBody(req);
        } catch (err) {
          errorResponse(res, err.status || 500, err.message, err.code || 'INTERNAL_ERROR', err.extra);
          return true;
        }
      }
      await entry.handler(req, res, params, body);
      return true;
    }
    return false;
  }

  return {
    routes: table.map((entry) => ({ method: entry.method, pattern: entry.pattern })),
    endpoints: table.map((entry) => ({ method: entry.method, pattern: entry.pattern, handler: entry.handler })),
    handle
  };
}

module.exports = { createV6FleetsRouter };
