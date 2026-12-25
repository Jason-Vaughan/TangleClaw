'use strict';

/**
 * Test guard: make a real tmux session unspawnable from the suite.
 *
 * ## Why this exists
 *
 * `launchSession` calls `tmux.createSession` UNCONDITIONALLY (`lib/sessions.js`).
 * The `tmux.hasSession` stub that several test blocks install decides only
 * whether an orphan gets killed first — it never prevents creation. So any test
 * that reaches `launchSession` without stubbing `createSession` starts a real
 * tmux session running the real engine binary, and that session outlives the
 * test run (#902).
 *
 * The reported symptom was one leaked `orphan-test` session holding a PTY. The
 * live one found while fixing this was worse: a real Claude Code process sitting
 * at a prompt in auto mode with subagents attached, its working directory
 * already deleted by the suite's own temp-root teardown.
 *
 * ## Why a guard and not three stubs
 *
 * Three separate blocks could reach the real path, and the one block that did
 * stub it was correct by accident of one author being careful. Stubbing the
 * three is a fix that holds until someone writes a fourth block — and the
 * failure is silent, slow, and lands on the maintainer's own machine rather
 * than in CI.
 *
 * So the default is inverted: the real `createSession` is unreachable, and a
 * test that wants it must say so. A new block that forgets fails loudly, on its
 * first run, with a message naming the fix.
 *
 * @module test/_tmux-guard
 */

const { beforeEach, afterEach } = require('node:test');
const tmux = require('../lib/tmux');

/**
 * @type {{createSession: Function, createSessionWithTccBootstrap: Function}|null}
 *   The real functions, held while the guard is installed.
 */
let real = null;

/**
 * Replace `tmux.createSession` with a throwing stand-in.
 *
 * Call it once, below the file's requires, so it covers every block in the file:
 *
 *     require('./_tmux-guard').installTmuxGuard();
 *
 * `test/tmux-guard.test.js` asks this of every test file that can start a
 * session. A test block that legitimately needs `createSession` stubs it in its
 * own `beforeEach` as usual — that assignment shadows the poison, and restoring
 * the captured original in `afterEach` restores the poison rather than the real
 * function, which is the behaviour we want.
 *
 * @returns {void}
 */
function installTmuxGuard() {
  if (real) return; // already installed
  real = { createSession: tmux.createSession, createSessionWithTccBootstrap: tmux.createSessionWithTccBootstrap };

  // A launch into ~/Documents, ~/Desktop or ~/Downloads starts its session without calling
  // createSession. Send every launch there, so the poison or the test's own stub decides it (#4008).
  tmux.createSessionWithTccBootstrap = (name, options) => tmux.createSession(name, options);

  tmux.createSession = (name) => {
    throw new Error(
      `#902 guard: a test reached the real tmux.createSession("${name}").\n` +
      '\n' +
      'This would start a real tmux session running the real engine binary, and\n' +
      'it would outlive the test run — the suite deletes its temp root on exit,\n' +
      'leaving an orphaned agent process at a prompt with no working directory.\n' +
      '\n' +
      'Fix: stub it in this block\'s beforeEach, as the sibling blocks do —\n' +
      '\n' +
      '    originalCreateSession = tmux.createSession;\n' +
      '    tmux.createSession = () => true;\n' +
      '\n' +
      'and restore it in afterEach. Note that `launchSession` calls createSession\n' +
      'unconditionally, so stubbing `hasSession` alone does NOT prevent this.'
    );
  };
}

/**
 * Stand in for tmux around each test of the block this is called in, so a launch
 * succeeds without starting anything. The guard comes back after each test.
 *
 * A session is live from its launch until something ends it, because the launch
 * and kill paths ask.
 *
 * @returns {void}
 */
function standInForTmux() {
  const live = new Set();
  const standIn = {
    createSession: (name) => { live.add(name); return true; },
    hasSession: (name) => live.has(name),
    probeSession: (name) => ({ live: live.has(name), answered: true, cause: null }),
    killSession: (name) => live.delete(name)
  };
  let replaced;
  beforeEach(() => {
    live.clear();
    replaced = Object.fromEntries(Object.keys(standIn).map((fn) => [fn, tmux[fn]]));
    Object.assign(tmux, standIn);
  });
  afterEach(() => { Object.assign(tmux, replaced); });
}

/**
 * Restore the real functions.
 *
 * For suite teardown only. Nothing in the test suite should need the real
 * implementation; this exists so the guard does not leak into another suite
 * sharing the module registry.
 *
 * @returns {void}
 */
function removeTmuxGuard() {
  if (!real) return;
  Object.assign(tmux, real);
  real = null;
}

/**
 * Kill any tmux session whose name matches a test fixture, as a backstop.
 *
 * The guard above prevents creation, which is the real fix. This is the second
 * line: if a future path spawns one anyway, the suite cleans up after itself
 * rather than leaving it for a human to notice weeks later.
 *
 * Only names passed explicitly are killed — never a bare prefix match, so an
 * operator's own session cannot be caught by a fixture name that happens to
 * share a prefix.
 *
 * @param {string[]} names - Exact tmux session names owned by the suite
 * @returns {string[]} The names that were actually found and killed
 */
function reapFixtureSessions(names) {
  const killed = [];
  for (const name of names) {
    try {
      if (tmux.hasSession(name)) {
        tmux.killSession(name);
        killed.push(name);
      }
    } catch {
      // tmux absent or unreadable — nothing to reap, and a teardown helper
      // must never fail the run it is cleaning up after.
    }
  }
  return killed;
}

module.exports = { installTmuxGuard, standInForTmux, removeTmuxGuard, reapFixtureSessions };
