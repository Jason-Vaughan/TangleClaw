'use strict';

/**
 * Close a deploy decision once this install runs the commit it asks about (#4034).
 *
 * A session asks for a deploy with a `gate: deploy` decision that names the
 * commit. The Operator does not have to answer it: the dashboard's own update
 * button does the same thing. The request then stays under "Waiting on: YOU"
 * until its deadline, and a late Approve on it reads as consent to something
 * that already happened. So the requests an install settles are closed, with
 * the reason recorded and no answer.
 *
 * An install settles a request when all of these hold:
 *
 * - Its gate is `deploy`, and it names a commit of the repository this server
 *   runs from. Another project's commit is not in that repository, so its
 *   request is left alone, and so is one that names no commit: the words of a
 *   prompt are never read as evidence.
 * - The installed commit is that commit, or contains it when the commit
 *   installed before did not. "Before" matters for a question about going BACK
 *   to an older version: the running commit already contained that one when the
 *   question was asked, so no later install answers it except that version.
 *
 * It runs after the dashboard's update moves the checkout, and at every server
 * start. The start covers what the update route cannot: a pull, an update by
 * hand, a restart that cut the route's pass short, and the very update that
 * brings this module in. Each start on a different commit is recorded
 * (`server.installed`), because nothing else says what was installed when an
 * open request was raised.
 *
 * When git gives no answer the request stays open, and the next start asks again.
 *
 * @module lib/deploy-decisions
 */

const store = require('./store');
const decisionRouting = require('./decision-routing');
const gitProbe = require('./git-probe');
const serverInfo = require('./server-info');
const { createLogger } = require('./logger');

const log = createLogger('deploy-decisions');

/** The gate a request must carry for an install to close it. */
const DEPLOY_GATE = 'deploy';

/** The activity event that records which commit a server start found installed. */
const INSTALLED_EVENT = 'server.installed';

/** A commit id or the start of one. A branch or tag name is refused: it means whatever it points at today. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/;

/** Seams for tests: the git runner and the clock. */
const _internal = {
  execFile: gitProbe.defaultExecFile,
  now: () => new Date().toISOString()
};

/**
 * Ask git a question whose "no" is exit status 1.
 * @param {string} what - The fact asked for, named in the reason when there is no answer
 * @param {string[]} args
 * @returns {Promise<string|null>} What git printed, or null for "no"
 * @throws {Error} When git gave no answer: it timed out, is missing, or refused the question
 */
async function _ask(what, args) {
  const result = await gitProbe.runGit(_internal.execFile, serverInfo.getRepoRoot(), args);
  if (result.ok) return result.stdout.trim();
  if (Number(result.err.code) === 1) return null;
  throw new Error(gitProbe.failureReason(what, result.err));
}

/**
 * Whether one commit is contained in another's history.
 * @param {string} commit
 * @param {string} tip
 * @returns {Promise<boolean>}
 */
async function _isIn(commit, tip) {
  return await _ask('commit history', ['merge-base', '--is-ancestor', commit, tip]) !== null;
}

/**
 * The commit a request asks about, when installing `installed` settled it.
 * @param {object} request - An open deploy request
 * @param {string} installed - Full id of the installed commit
 * @param {string|null} before - The commit installed before, or null when that is not known
 * @returns {Promise<string|null>} Its full id, or null when the request is not settled
 */
async function _settledCommit(request, installed, before) {
  const named = String(request.headSha || '').toLowerCase();
  if (!COMMIT_ID.test(named)) return null;
  if (named === installed) return installed;
  const commit = await _ask('requested commit', ['rev-parse', '--verify', '--quiet', `${named}^{commit}`]);
  if (commit === null || commit === installed) return commit;
  if (before === null || !await _isIn(commit, installed)) return null;
  return await _isIn(commit, before) ? null : commit;
}

/**
 * Why a request was closed, as its record and a late answer's refusal say it.
 * It names what was installed and not who installed it, which this module does
 * not know.
 * @param {{commit: string, version: string|null}} installed
 * @param {string} commit - The commit the request asks about
 * @returns {string}
 */
function _reason(installed, commit) {
  const name = installed.version ? `TangleClaw ${installed.version}` : 'TangleClaw';
  const what = `${name} (${installed.commit.slice(0, 9)}) was installed.`;
  return commit === installed.commit
    ? `${what} That is the commit this request asks about.`
    : `${what} It includes the commit this request asks about (${commit.slice(0, 9)}).`;
}

/**
 * Close every open deploy request that an install settled. One request that
 * cannot be checked does not stop the others.
 * @param {{commit: string, version: string|null}} installed
 * @param {function(object): (string|null)} installedBefore - The commit installed before, for one request
 * @returns {Promise<string[]>} The decisions closed
 */
async function _closeSettled(installed, installedBefore) {
  const closed = [];
  for (const request of decisionRouting.listOpenDecisionRequestsForGate(DEPLOY_GATE)) {
    try {
      const commit = await _settledCommit(request, installed.commit, installedBefore(request));
      if (commit === null) continue;
      const result = decisionRouting.supersedeDecisionRequest(request.decisionId, { reason: _reason(installed, commit) });
      // A replay means it was answered or closed while git was being asked.
      if (!result.ok || result.replay) continue;
      closed.push(request.decisionId);
      log.info('Closed a deploy decision that an install settled', {
        decisionId: request.decisionId, projectId: request.projectId, installed: installed.commit
      });
    } catch (err) {
      log.warn('Could not check a deploy decision against the installed commit; it stays open', {
        decisionId: request.decisionId, error: err.message
      });
    }
  }
  return closed;
}

/**
 * Record the commit this start found installed, unless the last record already
 * says so, and return what was recorded before.
 * @param {{commit: string, version: string|null}} installed
 * @returns {Array<{commit: string, version: string|null, at: string}>} Earlier records, newest first
 */
function _recordInstalled(installed) {
  const earlier = store.activity.query({ eventType: INSTALLED_EVENT, limit: store.ACTIVITY_LOG_RETENTION })
    .sort((a, b) => b.id - a.id)
    .map((row) => row.detail);
  if (earlier.length === 0 || earlier[0].commit !== installed.commit) {
    store.activity.log({ eventType: INSTALLED_EVENT, detail: { ...installed, at: _internal.now() } });
  }
  return earlier;
}

/**
 * Close what the dashboard's update settled. Never rejects, so the route can
 * answer first and leave this running.
 * @param {{fromSha: string, toSha: string, toRef: string}} update - The update applier's success result
 * @returns {Promise<string[]>} The decisions closed
 */
async function afterUpdate(update) {
  try {
    return await _closeSettled({ commit: update.toSha, version: update.toRef }, () => update.fromSha);
  } catch (err) {
    log.warn('Could not look for deploy decisions the update settled', { error: err.message });
    return [];
  }
}

/**
 * Close what was settled by the commit this server started on, and record that
 * commit. Never rejects. Does nothing when the running commit is not known,
 * which is what a server outside a git checkout reports.
 * @returns {Promise<string[]>} The decisions closed
 */
async function atServerStart() {
  try {
    const commit = serverInfo.getStartupSha();
    if (!commit) return [];
    const version = serverInfo.getRunningVersion();
    const installed = { commit, version: version && `v${version}` };
    const earlier = _recordInstalled(installed);
    return await _closeSettled(installed, (request) => {
      const then = earlier.find((record) => record.at <= request.createdAt);
      return then ? then.commit : null;
    });
  } catch (err) {
    log.warn('Could not look for deploy decisions this start settled', { error: err.message });
    return [];
  }
}

module.exports = { afterUpdate, atServerStart, INSTALLED_EVENT, _internal };
