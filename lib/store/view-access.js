'use strict';

/**
 * Who asked to look at this install, what the operator approved, and the view
 * session that came of it (#3836). `lib/view-session.js` explains the feature.
 *
 * One row carries a request through its life: `waiting`, `approved`, `ended`.
 * While it is approved, the project that asked can collect a view session, and
 * a later one in place of the earlier. Neither the secret that collects nor the
 * session's token is ever stored, only a digest of each.
 *
 * Nothing trusts an earlier check. {@link api.resolve} asks again, for every
 * request, whether the approval, the session, the launch that collected it and
 * the account that approved it still stand.
 *
 * @module lib/store/view-access
 */

const crypto = require('node:crypto');
const authSession = require('../auth-session');
const viewSession = require('../view-session');
const { createLogger } = require('../logger');
const { StoreError, _startupControlTransaction: _transaction } = require('./_db');
const { activityApi: activity } = require('./activity');

const log = createLogger('store');

/** How long the row of an ended request is kept. The activity log keeps its own record. */
const KEEP_ENDED_MS = 30 * 24 * 60 * 60 * 1000;

let _db = null;

/**
 * Bind the database handle the facade opened, or unbind it with `null`.
 * @param {import('node:sqlite').DatabaseSync|null} db
 * @returns {void}
 */
function _bind(db) {
  _db = db;
}

/**
 * Refuse while this module holds no handle.
 * @returns {void}
 * @throws {StoreError} `NOT_INITIALIZED`
 */
function _ensureDb() {
  if (!_db) {
    throw new StoreError('Store not initialized. Call store.init() first.', 'NOT_INITIALIZED');
  }
}

/**
 * What marks an account's password as the one an approval was given with.
 * A digest of the stored hash, so a change by any route is noticed.
 * @param {string} passwordHash - `users.password_hash`
 * @returns {string}
 */
function _accountMark(passwordHash) {
  return crypto.createHash('sha256').update(`view-access:${passwordHash}`).digest('hex');
}

/**
 * Record one step, with nothing secret in it. In the caller's transaction, so a
 * step that is not recorded does not happen.
 * @param {string} step - `requested`, `approved`, `collected`, `session-ended` or `ended`
 * @param {object} row - The row it happened to
 * @param {object} [detail] - More to record
 * @returns {void}
 */
function _record(step, row, detail = {}) {
  activity.logOrThrow({
    projectId: row.project_id, sessionId: detail.sessionId || row.requester_session_id,
    eventType: `view-access.${step}`, detail: { requestId: row.id, ...detail }
  });
  log.info(`View access ${step}`, { requestId: row.id, projectId: row.project_id, ...detail });
}

/**
 * End a request for good, and the view session with it.
 * @param {object} row
 * @param {string} by - Why: `lapsed`, `expired`, `replaced`, `declined`, `revoked`, `account-changed`, `signed-out-everywhere`
 * @param {number} now - Epoch ms
 * @returns {void}
 */
function _end(row, by, now) {
  const { changes } = _db.prepare(
    "UPDATE view_access SET state = 'ended', ended_at = ?, ended_by = ?, view_hash = NULL, view_session_id = NULL, "
    + "view_expires_at = NULL WHERE id = ? AND state <> 'ended'"
  ).run(now, by, row.id);
  if (Number(changes) > 0) _record('ended', row, { by });
}

/**
 * End the view session of a request, and leave the approval as it is.
 * @param {object} row
 * @param {string} by - Why: `expired`, `launch-ended`, `closed`
 * @returns {boolean} false when it had none
 */
function _endSession(row, by) {
  const { changes } = _db.prepare(
    'UPDATE view_access SET view_hash = NULL, view_session_id = NULL, view_expires_at = NULL '
    + 'WHERE id = ? AND view_hash = ?'
  ).run(row.id, row.view_hash);
  if (Number(changes) === 0) return false;
  _record('session-ended', row, { by, sessionId: row.view_session_id });
  return true;
}

/**
 * End what has run out, and forget what ended long ago.
 * @param {number} now - Epoch ms
 * @returns {void}
 */
function _settle(now) {
  for (const row of _db.prepare("SELECT * FROM view_access WHERE state = 'waiting' AND lapses_at <= ?").all(now)) {
    _end(row, 'lapsed', now);
  }
  for (const row of _db.prepare("SELECT * FROM view_access WHERE state = 'approved' AND approved_until <= ?").all(now)) {
    _end(row, 'expired', now);
  }
  _db.prepare("DELETE FROM view_access WHERE state = 'ended' AND ended_at <= ?").run(now - KEEP_ENDED_MS);
}

/**
 * Why a row's view session no longer counts, or null while it does.
 * @param {object} row - A row joined with its approver and the session that collected it
 * @param {number} now - Epoch ms
 * @returns {{by: string, all: boolean}|null} `all` when the approval is over as well
 */
function _overBecause(row, now) {
  if (row.approved_until <= now) return { by: 'expired', all: true };
  if (row.disabled_at || !viewSession.digestsMatch(row.approver_mark, _accountMark(row.password_hash))) {
    return { by: 'account-changed', all: true };
  }
  if (row.view_expires_at <= now) return { by: 'expired', all: false };
  if (row.session_status !== 'active') return { by: 'launch-ended', all: false };
  return null;
}

const api = {
  /**
   * Ask for view access. One request waits per project: a new one takes the
   * place of the one before it. A secret is good for one request: a repeated
   * one changes nothing, whoever sends it (#4196).
   * @param {object} asked
   * @param {number} asked.projectId
   * @param {number} asked.sessionId - The live session that asks
   * @param {string} asked.reason - From `viewSession.cleanReason`
   * @param {string} asked.secretHash - SHA-256 of the secret that will collect, 64 hex characters
   * @param {number} [now] - Epoch ms
   * @returns {{id: number, lapsesAt: number}|null} null when a request was made with this secret before
   */
  request({ projectId, sessionId, reason, secretHash }, now = Date.now()) {
    _ensureDb();
    return _transaction(() => {
      _settle(now);
      if (_db.prepare('SELECT 1 FROM view_access WHERE secret_hash = ?').get(secretHash)) return null;
      const before = _db.prepare("SELECT * FROM view_access WHERE project_id = ? AND state = 'waiting'").get(projectId);
      if (before) _end(before, 'replaced', now);
      const lapsesAt = now + viewSession.REQUEST_WAIT_MS;
      const id = Number(_db.prepare(
        'INSERT INTO view_access (project_id, requester_session_id, reason, secret_hash, requested_at, lapses_at) '
        + 'VALUES (?, ?, ?, ?, ?, ?)'
      ).run(projectId, sessionId, reason, secretHash, now, lapsesAt).lastInsertRowid);
      _record('requested', { id, project_id: projectId, requester_session_id: sessionId }, { reason });
      return { id, lapsesAt };
    });
  },

  /**
   * What waits for an answer and what is approved, newest first, for the
   * operator's settings.
   * @param {number} [now] - Epoch ms
   * @returns {Array<{id: number, project: string, reason: string, state: string, requestedAt: number,
   *   lapsesAt: number, approvedUntil: (number|null), viewingUntil: (number|null)}>}
   */
  listOpen(now = Date.now()) {
    _ensureDb();
    return _transaction(() => {
      _settle(now);
      return _db.prepare(
        'SELECT v.*, p.name AS project FROM view_access v LEFT JOIN projects p ON p.id = v.project_id '
        + "WHERE v.state <> 'ended' ORDER BY v.requested_at DESC, v.id DESC"
      ).all().map((row) => ({
        id: row.id,
        project: row.project || `project ${row.project_id}`,
        reason: row.reason,
        state: row.state,
        requestedAt: row.requested_at,
        lapsesAt: row.lapses_at,
        approvedUntil: row.approved_until,
        viewingUntil: row.view_expires_at !== null && row.view_expires_at > now ? row.view_expires_at : null
      }));
    });
  },

  /**
   * Approve a waiting request. The caller has checked the password; this checks,
   * under the write lock, that the sign-in it was typed in still stands, so a
   * password change or a sign-out that lands in between wins.
   * @param {number} id
   * @param {{id: number, userId: number}} signIn - The operator's live login session
   * @param {number} minutes - Within `viewSession.APPROVAL_MINUTES`
   * @param {number} [now] - Epoch ms
   * @returns {{status: 'approved', approvedUntil: number}|{status: 'gone'}|{status: 'stale'}}
   *   `gone` when the request is not waiting any more; `stale` when the sign-in is not live any more
   */
  approve(id, signIn, minutes, now = Date.now()) {
    _ensureDb();
    return _transaction(() => {
      _settle(now);
      const account = _db.prepare(
        'SELECT u.id, u.username, u.password_hash FROM users u JOIN auth_sessions s ON s.user_id = u.id '
        + 'WHERE u.id = ? AND s.id = ? AND u.disabled_at IS NULL'
      ).get(signIn.userId, signIn.id);
      if (!account) return { status: 'stale' };
      const row = _db.prepare("SELECT * FROM view_access WHERE id = ? AND state = 'waiting'").get(id);
      if (!row) return { status: 'gone' };
      const before = _db.prepare("SELECT * FROM view_access WHERE project_id = ? AND state = 'approved'").get(row.project_id);
      if (before) _end(before, 'replaced', now);
      const approvedUntil = now + minutes * 60 * 1000;
      _db.prepare(
        "UPDATE view_access SET state = 'approved', approved_at = ?, approved_until = ?, approved_by = ?, approver_mark = ? "
        + 'WHERE id = ?'
      ).run(now, approvedUntil, account.id, _accountMark(account.password_hash), id);
      _record('approved', row, { by: account.username, minutes });
      return { status: 'approved', approvedUntil };
    });
  },

  /**
   * End a request on the operator's word: decline one that waits, revoke one that is approved.
   * @param {number} id
   * @param {number} [now] - Epoch ms
   * @returns {boolean} false when it had already ended
   */
  revoke(id, now = Date.now()) {
    _ensureDb();
    return _transaction(() => {
      const row = _db.prepare("SELECT * FROM view_access WHERE id = ? AND state <> 'ended'").get(id);
      if (!row) return false;
      _end(row, row.state === 'waiting' ? 'declined' : 'revoked', now);
      return true;
    });
  },

  /**
   * Hand out a view session to the project whose request was approved. The
   * secret works until the approval ends, and a new session ends the one before.
   * @param {string} secret - As the helper made it
   * @param {{projectId: number, sessionId: number}} caller - From the caller's verified launch
   * @param {number} [now] - Epoch ms
   * @returns {{status: 'collected', token: string, expiresAt: number}|{status: 'waiting'}|{status: 'none'}}
   */
  collect(secret, caller, now = Date.now()) {
    _ensureDb();
    const digest = authSession.hashToken(secret);
    return _transaction(() => {
      _settle(now);
      const row = _db.prepare(
        'SELECT v.*, u.disabled_at, u.password_hash FROM view_access v LEFT JOIN users u ON u.id = v.approved_by '
        + "WHERE v.project_id = ? AND v.state <> 'ended'"
      ).all(caller.projectId).find((candidate) => viewSession.digestsMatch(candidate.secret_hash, digest));
      if (!row) return { status: 'none' };
      if (row.state === 'waiting') return { status: 'waiting' };
      const over = _overBecause({ ...row, view_expires_at: Infinity, session_status: 'active' }, now);
      if (over) {
        _end(row, over.by, now);
        return { status: 'none' };
      }
      const token = authSession.mintToken();
      const expiresAt = Math.min(now + viewSession.SESSION_MS, row.approved_until);
      _db.prepare('UPDATE view_access SET view_hash = ?, view_session_id = ?, view_expires_at = ? WHERE id = ?')
        .run(authSession.hashToken(token), caller.sessionId, expiresAt, row.id);
      _record('collected', row, { sessionId: caller.sessionId, replaced: row.view_hash !== null });
      return { status: 'collected', token, expiresAt };
    });
  },

  /**
   * End the view session a project holds. The approval stays.
   * @param {number} projectId
   * @returns {boolean} false when it held none
   */
  closeSession(projectId) {
    _ensureDb();
    return _transaction(() => {
      const row = _db.prepare(
        "SELECT * FROM view_access WHERE project_id = ? AND state = 'approved' AND view_hash IS NOT NULL"
      ).get(projectId);
      return row ? _endSession(row, 'closed') : false;
    });
  },

  /**
   * End every approval an account gave. For signing out everywhere; a password
   * change and a disabled account are noticed by {@link api.resolve} itself.
   * @param {number} userId
   * @param {number} [now] - Epoch ms
   * @returns {number} How many
   */
  endForApprover(userId, now = Date.now()) {
    _ensureDb();
    return _transaction(() => {
      const rows = _db.prepare("SELECT * FROM view_access WHERE approved_by = ? AND state = 'approved'").all(userId);
      for (const row of rows) _end(row, 'signed-out-everywhere', now);
      return rows.length;
    });
  },

  /**
   * The live view session a token names, or null. A live one costs reads only.
   * One that is over is ended and recorded as it is found.
   * @param {string} token - The raw token from the cookie
   * @param {number} [now] - Epoch ms
   * @returns {{requestId: number, projectId: number, sessionId: number, expiresAt: number}|null}
   */
  resolve(token, now = Date.now()) {
    _ensureDb();
    const row = _db.prepare(
      'SELECT v.*, u.disabled_at, u.password_hash, s.status AS session_status FROM view_access v '
      + 'JOIN users u ON u.id = v.approved_by LEFT JOIN sessions s ON s.id = v.view_session_id '
      + "WHERE v.view_hash = ? AND v.state = 'approved'"
    ).get(authSession.hashToken(token));
    if (!row) return null;
    const over = _overBecause(row, now);
    if (over) {
      _transaction(() => (over.all ? _end(row, over.by, now) : _endSession(row, over.by)));
      return null;
    }
    return {
      requestId: row.id, projectId: row.project_id, sessionId: row.view_session_id,
      expiresAt: Math.min(row.view_expires_at, row.approved_until)
    };
  }
};

module.exports = { _bind, api };
