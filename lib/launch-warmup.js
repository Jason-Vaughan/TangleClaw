'use strict';

// What is measured off the event loop before a session is launched, so the
// synchronous launch reads facts for its prime and not "pending". One place,
// because two callers launch sessions: the launch route, and the operator
// bridge acting on a consent the Project Master adopted (#2031). Both warm up
// here and then call `sessions.launchSession`. The route also resolves the
// operator's host and checks for stranded wraps afterwards; the bridge has no
// request to read a host from, and does neither.

const path = require('node:path');
const store = require('./store');
const ciStatus = require('./ci-status');
const checkoutFreshness = require('./checkout-freshness');
const launchBaseline = require('./launch-baseline');
const profileReconciler = require('./profile-reconciler');
const { createLogger } = require('./logger');

const log = createLogger('launch-warmup');

/** Engines whose session files a launch with a chosen model reads (`profileReconciler.snapshotExistingSessionIds`). */
const ENGINES_WITH_SESSION_FILES = ['claude', 'codex'];

/**
 * Read the start of every engine session file, without holding the thread
 * (#4150). A launch with a chosen model asks each of them which project it
 * belongs to. The answers are remembered, so only the first launch after a
 * restart paid for them: about a second for a few thousand files. Every engine
 * is read, because a launch can name another engine than the project's own.
 *
 * Called when the server starts, for the launches nothing warms up (a rotation,
 * a model switch, a hand-off), and again before each one that is warmed up,
 * when only new files are left to read.
 * @returns {Promise<void>} Never rejects.
 */
async function readSessionFiles() {
  // The snapshot is of one project's sessions, but it reads every file to find them.
  await _settle(ENGINES_WITH_SESSION_FILES.map((engineId) => profileReconciler.snapshotExistingSessionIdsAsync(path.sep, engineId)));
}

/**
 * Wait for reads made ahead of a launch. Each is only a head start: the launch
 * asks for itself whatever is missing.
 * @param {Promise<*>[]} reads
 * @returns {Promise<void>} Never rejects.
 */
async function _settle(reads) {
  for (const outcome of await Promise.allSettled(reads)) {
    if (outcome.status === 'rejected') log.warn('Reading ahead for launches failed; a launch reads for itself', { error: outcome.reason && outcome.reason.message });
  }
}

/**
 * Warm the base-branch CI verdict (#991) and the checkout facts (#1678) for a
 * project about to be launched, and read ahead what the launch would otherwise
 * read while holding the thread (#4150). All run concurrently, so a hung
 * network costs one wait and not two. Never rejects: a failed probe is an
 * honest unknown in the prime, not a failed launch.
 * @param {object} project - The project row.
 * @returns {Promise<void>}
 */
async function warmForLaunch(project) {
  const checkoutWarm = checkoutFreshness.refreshForLaunch(project, store.config.load());
  const readAhead = _settle([launchBaseline.recordWorktreesEarly(project.path), readSessionFiles()]);
  await ciStatus.refresh(project.path);
  await checkoutWarm;
  await readAhead;
}

module.exports = { warmForLaunch, readSessionFiles };
