'use strict';

/**
 * Asking for, approving, collecting and ending view-only access (#3836).
 * `lib/view-session.js` explains the feature.
 *
 * A project's session asks and collects, bound to its live launch. The operator
 * approves, signed in and with the password typed again: a session may be able
 * to drive a browser the operator is signed in to, but it does not know the
 * password. None of these routes is open to a view session itself.
 *
 * @module lib/routes/view-access
 */

const { createLogger } = require('../logger');
const store = require('../store');
const authSession = require('../auth-session');
const sharedDocsAccess = require('../shared-docs-access');
const viewSession = require('../view-session');
const { GATE_STATES } = require('../auth-gate');
const { route, jsonResponse, errorResponse } = require('./_kernel');

const log = createLogger('view-access');

const DIGEST = /^[0-9a-f]{64}$/;

/**
 * Whether view access means anything on this install right now; answers the
 * refusal when it does not. Without a login in force there is nothing to view
 * "instead of signing in".
 * @param {object} req
 * @param {object} res
 * @returns {boolean}
 */
function _available(req, res) {
  if (req.tcGateState === GATE_STATES.ARMED) return true;
  errorResponse(res, 409, 'View-only access needs TangleClaw\'s login to be in force, and it is not. Nothing was changed.',
    'LOGIN_NOT_ENFORCED');
  return false;
}

/**
 * The project session that calls, or null after answering the refusal. Also
 * for a signed-in browser: the operator approves, and never asks or collects.
 * @param {object} req
 * @param {object} res
 * @param {string} action - What was asked, e.g. `ask for view-only access`
 * @returns {{projectId: number, sessionId: number}|null}
 */
function _projectCaller(req, res, action) {
  const access = sharedDocsAccess.resolveAccess(req);
  if (access.kind === sharedDocsAccess.KINDS.PROJECT) {
    const current = store.sessions.getActive(access.projectId);
    if (current && current.id === access.sessionId) return { projectId: access.projectId, sessionId: access.sessionId };
  }
  log.warn(`Refused to ${action}: not a project's current session`, { caller: access.kind });
  errorResponse(res, 403, `Only a project's current session can ${action}. Run the command in the session's own pane.`,
    'PROJECT_SESSION_REQUIRED');
  return null;
}

/**
 * The request id in a path.
 * @param {object} params
 * @returns {number|null}
 */
function _id(params) {
  return /^\d{1,15}$/.test(params.id) ? Number(params.id) : null;
}

/**
 * Register this family's routes.
 * @param {object} deps - What still lives in `server.js`
 * @param {(req: object, res: object, demand: object) => boolean} deps.requireSignedInOperator
 * @param {(res: object, action: string, derive: () => Promise<*>) => Promise<object>} deps.withHashSlot - The one
 *   cap on password checks, shared with the login
 * @returns {void}
 */
function register({ requireSignedInOperator, withHashSlot }) {
  // The three routes of the operator ask for the sign-in themselves, not with the
  // dispatcher's `signedInOperator`: that one is asked only of a caller already
  // taken for the operator, and a project must be refused here as well.

  // GET /api/view-access — what waits and what is approved, for the settings panel.
  route('GET', '/api/view-access', (req, res) => {
    if (!requireSignedInOperator(req, res, { action: 'see view-only access' })) return;
    jsonResponse(res, 200, { minutes: viewSession.APPROVAL_MINUTES, requests: store.viewAccess.listOpen() });
  });

  // POST /api/view-access — ask. Body: { reason, secretHash }. The secret itself is sent only to collect.
  route('POST', '/api/view-access', (req, res, _params, body) => {
    const caller = _projectCaller(req, res, 'ask for view-only access');
    if (!caller || !_available(req, res)) return;
    const reason = viewSession.cleanReason(body && body.reason);
    if (!reason) {
      return errorResponse(res, 400, `Give a reason of at most ${viewSession.REASON_MAX} characters.`, 'BAD_REQUEST');
    }
    if (!DIGEST.test(String(body.secretHash))) {
      return errorResponse(res, 400, 'secretHash must be the SHA-256 of the secret, 64 hex characters.', 'BAD_REQUEST');
    }
    const asked = store.viewAccess.request({ ...caller, reason, secretHash: body.secretHash });
    if (!asked) {
      return errorResponse(res, 409, 'A request was already made with this secret. Nothing was changed. '
        + 'Make a new secret to ask again.', 'VIEW_ACCESS_REPEATED');
    }
    jsonResponse(res, 201, { ok: true, requestId: asked.id, lapsesAt: asked.lapsesAt });
  });

  // POST /api/view-access/collect — exchange the secret for a view session. Body: { secret }.
  // Answers with the cookie, which the login of whoever calls must not share a browser with.
  route('POST', '/api/view-access/collect', (req, res, _params, body) => {
    const caller = _projectCaller(req, res, 'collect a view-only session');
    if (!caller || !_available(req, res)) return;
    const secret = body && typeof body.secret === 'string' ? body.secret : '';
    if (!DIGEST.test(secret)) return errorResponse(res, 400, 'secret is required.', 'BAD_REQUEST');
    const got = store.viewAccess.collect(secret, caller);
    if (got.status === 'waiting') {
      return errorResponse(res, 409, 'The operator has not approved this request yet: Settings, "View-only access".',
        'VIEW_ACCESS_WAITING');
    }
    if (got.status !== 'collected') {
      return errorResponse(res, 404, 'There is no such approval. It may have ended, been declined, or be another project\'s. '
        + 'Ask again.', 'VIEW_ACCESS_NONE');
    }
    res.setHeader('Set-Cookie', viewSession.serializeCookie(got.token, _reachedOverHttps()));
    res.setHeader('Cache-Control', 'no-store');
    jsonResponse(res, 200, { ok: true, expiresAt: got.expiresAt });
  });

  // POST /api/view-access/close — end the caller's own view session. The approval stays.
  route('POST', '/api/view-access/close', (req, res) => {
    const caller = _projectCaller(req, res, 'end its view-only session');
    if (!caller) return;
    jsonResponse(res, 200, { ok: true, closed: store.viewAccess.closeSession(caller.projectId) });
  });

  // POST /api/view-access/:id/approve — Body: { password, minutes }.
  route('POST', '/api/view-access/:id/approve', async (req, res, params, body) => {
    if (!requireSignedInOperator(req, res, { action: 'approve view-only access' })) return;
    const payload = body || {};
    const { DEFAULT, MIN, MAX } = viewSession.APPROVAL_MINUTES;
    const minutes = payload.minutes === undefined ? DEFAULT : payload.minutes;
    if (!Number.isInteger(minutes) || minutes < MIN || minutes > MAX) {
      return errorResponse(res, 400, `Choose between ${MIN} minutes and ${MAX / 60} hours.`, 'BAD_REQUEST');
    }
    if (typeof payload.password !== 'string' || !payload.password) {
      return errorResponse(res, 400, 'Enter your current password to approve.', 'BAD_REQUEST');
    }
    const signIn = req.tcSession;
    const checked = await withHashSlot(res, 'an approval of view-only access',
      () => store.users.verifyAsync(signIn.username, payload.password));
    if (checked.refused) return;
    if (!checked.value) {
      // The id comes from the address, so only its checked form is logged.
      log.warn('Refused to approve view-only access: the password did not match', {
        username: signIn.username, requestId: _id(params)
      });
      return errorResponse(res, 403, 'That password did not match. Nothing was approved.', 'REAUTH_FAILED');
    }
    const outcome = store.viewAccess.approve(_id(params), signIn, minutes);
    if (outcome.status === 'stale') {
      return errorResponse(res, 409, 'Your password or your sign-in changed while this was being checked, so nothing was '
        + 'approved. Reload and try again.', 'SIGN_IN_STALE');
    }
    if (outcome.status === 'gone') {
      return errorResponse(res, 409, 'This request is not waiting any more. It may have lapsed, or a newer one took its place.',
        'VIEW_ACCESS_NONE');
    }
    jsonResponse(res, 200, { ok: true, approvedUntil: outcome.approvedUntil });
  });

  // POST /api/view-access/:id/revoke — decline a waiting request, or end an approval at once. No password:
  // it only takes access away.
  route('POST', '/api/view-access/:id/revoke', (req, res, params) => {
    if (!requireSignedInOperator(req, res, { action: 'end view-only access' })) return;
    if (!store.viewAccess.revoke(_id(params))) {
      return errorResponse(res, 404, 'This request has already ended.', 'VIEW_ACCESS_NONE');
    }
    jsonResponse(res, 200, { ok: true });
  });
}

/**
 * Whether browsers reach this install over https, so the cookie may be marked
 * `Secure`. Asked of the configuration: the caller is a local command, which
 * says nothing about how the browser it starts will come in.
 * @returns {boolean}
 */
function _reachedOverHttps() {
  const config = store.config.load();
  return config.ingressMode === 'caddy' || require('../https-setup').effectiveServerProtocol(config) === 'https';
}

module.exports = { register };
