'use strict';

/**
 * The `/api/medusa/queue*` routes (#3508): who is asking, and what they typed.
 * What they may see and change is decided in `lib/medusa-queue.js`, from the
 * viewer built here, so no route carries an access rule of its own.
 *
 * Three callers are answered: the operator, the Project Master, and a verified
 * launch of a project. Anything else is refused before a row is read. The
 * Master reads everything; it changes things only at the access levels that let
 * it send mail (`lib/master.js#masterMedusaOutbound`), since handing out work
 * reaches a session the same way a message does.
 *
 * Changes made by a coordinator whose session is being rotated are fenced like
 * its other fleet commands (`gatedAction: 'control-mutate'`).
 *
 * `register()` takes no dependencies.
 *
 * @module lib/medusa-queue-routes
 */

const store = require('./store');
const master = require('./master');
const queue = require('./medusa-queue');
const sharedDocsAccess = require('./shared-docs-access');
const { route, jsonResponse, errorResponse, parseQuery, reqUrl } = require('./routes/_kernel');
const { coordinatorGateRefused } = require('./routes/_callers');

const BASE = '/api/medusa/queue';

/** Longest body a change needs: a full page of message ids and the longest texts. */
const BODY_LIMIT = 32 * 1024;

/**
 * The viewer a request speaks for.
 * @param {object} req - The request
 * @returns {object} From `queue.resolveViewer`
 * @throws {queue.QueueError} 403 when the caller is not one of the three answered
 */
function _viewerOf(req) {
  const access = sharedDocsAccess.resolveAccess(req);
  const { KINDS } = sharedDocsAccess;
  if (![KINDS.OPERATOR, KINDS.MASTER, KINDS.PROJECT].includes(access.kind)) {
    throw new queue.QueueError(403, 'LAUNCH_BINDING_REQUIRED',
      'The action queue is answered only to the operator, the Project Master, or a TangleClaw session that sends its launch headers.');
  }
  return queue.resolveViewer({
    kind: access.kind,
    projectId: access.projectId,
    sessionId: access.sessionId,
    readOnly: access.kind === KINDS.MASTER
      && !master.masterMedusaOutbound(master.masterSettings(store.config.load()).accessLevel).allowed
  });
}

/**
 * Wrap a handler: sweep, build the viewer, answer what it returns, and turn a
 * refusal into its own status and code.
 * @param {(viewer: object, params: object, input: object) => (object|[number, object])} fn - The handler;
 *   `input` is the body of a change, or the query of a read
 * @param {boolean} [mutates] - Whether it changes something
 * @returns {Function} A route handler
 */
function _handle(fn, mutates = false) {
  return (req, res, params, body) => {
    try {
      const viewer = _viewerOf(req);
      if (mutates && coordinatorGateRefused(req, res, viewer.actor.projectId, 'control-mutate')) return;
      queue.sweep();
      const input = mutates ? (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) : parseQuery(reqUrl(req).search);
      const out = fn(viewer, params, input);
      const [status, data] = Array.isArray(out) ? out : [200, out];
      jsonResponse(res, status, data);
    } catch (err) {
      if (!(err instanceof queue.QueueError)) throw err;
      errorResponse(res, err.status, err.message, err.code, err.details);
    }
  };
}

/**
 * A whole number from a query or path value.
 * @param {string|undefined} value - What was sent
 * @param {string} name - The parameter, for the refusal
 * @param {number} [min] - Smallest accepted
 * @returns {number|undefined} Undefined when it was not sent
 */
function _int(value, name, min = 1) {
  if (value === undefined || value === '') return undefined;
  const n = /^\d{1,12}$/.test(value) ? Number(value) : NaN;
  if (!(n >= min)) throw new queue.QueueError(400, 'BAD_REQUEST', `${name} must be a whole number, ${min} or more.`);
  return n;
}

/**
 * One of a set of words from a query value.
 * @param {string|undefined} value - What was sent
 * @param {string} name - The parameter, for the refusal
 * @param {readonly string[]} allowed - The set
 * @returns {string|undefined} Undefined when it was not sent
 */
function _word(value, name, allowed) {
  if (value === undefined || value === '') return undefined;
  if (!allowed.includes(value)) throw new queue.QueueError(400, 'BAD_REQUEST', `${name} must be one of: ${allowed.join(', ')}.`);
  return value;
}

/**
 * Refuse a filter this route does not have. A misspelled filter that was
 * quietly ignored would answer a wider list than was asked for.
 * @param {object} query - Parsed query
 * @param {string[]} known - Filter names
 * @returns {void}
 */
function _onlyKnown(query, known) {
  const extra = Object.keys(query).find((k) => !known.includes(k));
  if (extra !== undefined) {
    throw new queue.QueueError(400, 'BAD_REQUEST', `Unknown filter "${extra.slice(0, 40)}". This list takes: ${known.join(', ')}.`);
  }
}

/**
 * Whether a query flag is on.
 * @param {object} query - Parsed query
 * @param {string} name - The parameter
 * @returns {boolean}
 */
function _flag(query, name) {
  return _word(query[name], name, ['true', 'false']) === 'true';
}

/**
 * The item filters in a query.
 * @param {object} q - Parsed query
 * @returns {object} For `queue.listItems`
 */
function _itemFilters(q) {
  _onlyKnown(q, ['owner', 'status', 'priority', 'minAgeSeconds', 'source', 'overdue', 'limit', 'offset']);
  return {
    owner: q.owner === 'none' ? 'none' : _int(q.owner, 'owner'),
    status: _word(q.status, 'status', ['open', ...queue.STATUSES]),
    priority: _word(q.priority, 'priority', queue.PRIORITIES),
    minAgeSeconds: _int(q.minAgeSeconds, 'minAgeSeconds'),
    source: q.source === undefined || q.source === '' ? undefined : (/^\d{1,12}$/.test(q.source) ? Number(q.source) : q.source),
    overdue: _flag(q, 'overdue'),
    limit: _int(q.limit, 'limit'),
    offset: _int(q.offset, 'offset', 0)
  };
}

/**
 * The message filters in a query.
 * @param {object} q - Parsed query
 * @returns {object} For `queue.listMessages`
 */
function _messageFilters(q) {
  _onlyKnown(q, ['disposition', 'recipient', 'sender', 'unread', 'open', 'duplicates', 'minAgeSeconds', 'limit', 'offset']);
  return {
    disposition: _word(q.disposition, 'disposition', queue.DISPOSITIONS),
    recipient: _int(q.recipient, 'recipient'),
    sender: _int(q.sender, 'sender'),
    unread: _flag(q, 'unread'),
    open: _flag(q, 'open'),
    duplicates: _flag(q, 'duplicates'),
    minAgeSeconds: _int(q.minAgeSeconds, 'minAgeSeconds'),
    limit: _int(q.limit, 'limit'),
    offset: _int(q.offset, 'offset', 0)
  };
}

/**
 * Register the action-queue routes.
 * @returns {void}
 */
function register() {
  const change = { gatedAction: 'control-mutate', maxBodySize: BODY_LIMIT };

  // The master queue: every item the caller may see, with the counts.
  route('GET', BASE, _handle((viewer, _p, q) => ({
    scope: viewer.all ? 'all' : 'reach', summary: queue.summarize(viewer), ...queue.listItems(viewer, _itemFilters(q))
  })));
  route('GET', `${BASE}/messages`, _handle((viewer, _p, q) => queue.listMessages(viewer, _messageFilters(q))));
  route('GET', `${BASE}/access`, _handle((viewer) => queue.accessMatrix(viewer)));
  // One project's own queue.
  route('GET', `${BASE}/projects/:projectId`, _handle((viewer, p) => queue.projectQueue(viewer, _int(p.projectId, 'projectId'))));
  route('GET', `${BASE}/items/:itemId`, _handle((viewer, p) => queue.getItem(viewer, p.itemId)));

  route('POST', `${BASE}/items`, _handle((viewer, _p, b) => [201, queue.createItem(viewer, b)], true), change);
  route('POST', `${BASE}/items/:itemId`, _handle((viewer, p, b) => queue.updateItem(viewer, p.itemId, b), true), change);
  route('POST', `${BASE}/items/:itemId/sources`, _handle((viewer, p, b) => queue.changeSources(viewer, p.itemId, b), true), change);
  route('POST', `${BASE}/items/:itemId/merge`, _handle((viewer, p, b) => queue.mergeItems(viewer, p.itemId, b), true), change);
  route('POST', `${BASE}/messages/disposition`, _handle((viewer, _p, b) => queue.setDisposition(viewer, b), true), change);

  // Who may see a queue is the operator's to change, signed in.
  route('GET', `${BASE}/grants`, _handle((viewer) => {
    if (!viewer.all) throw new queue.QueueError(403, 'OPERATOR_ONLY', 'Only the operator and the Project Master list grants. Your own are in the access view.');
    return { grants: queue.listGrants() };
  }));
  route('POST', `${BASE}/grants`, _handle((viewer, _p, b) => [201, { grant: queue.grantAccess(viewer, b) }], true),
    { signedInOperator: { action: 'grant a project access to another project\'s action queue' } });
  route('DELETE', `${BASE}/grants/:grantId`, _handle((viewer, p) => ({ grant: queue.revokeAccess(viewer, p.grantId) }), true),
    { signedInOperator: { action: 'revoke access to an action queue' } });
}

module.exports = { register };
