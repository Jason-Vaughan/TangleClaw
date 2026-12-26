'use strict';

/**
 * Test helper: the parts of `lib/tmux.js` that do not hold the thread (#4139),
 * answered by the ones that do.
 *
 * A test about what is typed, and when, replaces `tmux.capturePane`,
 * `tmux.hasSession`, `tmux.sendKeys` and the like with stand-ins. The product
 * reads and types through the functions in the background instead (and a launch
 * looks for its engine through one, #4359), which this
 * sends to whatever stand-in is in place at the time of the call, or to the real
 * blocking function where the test has none. That the background functions do
 * the same as the blocking ones is for `test/wakes-off-server-thread.test.js`
 * and `test/senders-off-server-thread.test.js` to show, not for a test that
 * uses this.
 */

const engines = require('../../lib/engines');
const tmux = require('../../lib/tmux');
const startupDialog = require('../../lib/startup-dialog');

/**
 * Answer the background functions through the blocking ones, for the rest of
 * this test file's process.
 * @returns {void}
 */
function throughStandIns() {
  engines.detectEngineAsync = async (profile, options) => engines.detectEngine(profile, options);
  // Read when it is looked at, so a stand-in still counts the reads a decision
  // rests on: one that never looks at the pane leaves it unread, as before.
  const paneOf = (name, options) => ({
    get cap() {
      try {
        return tmux.capturePane(name, options);
      } catch {
        return { lines: [], alternateScreen: false };
      }
    },
    get cursor() {
      return startupDialog._internal.cursorInfoSync(name);
    }
  });
  tmux.probeSessionAsync = async (name, timeout) => {
    // The real one has no default, and answers nothing without a limit.
    if (!(timeout > 0)) return { live: false, answered: false, cause: 'read-timed-out' };
    return tmux.probeSession(name);
  };
  tmux.readPaneAsync = async (name, options) => {
    if (!tmux.hasSession(name)) throw new Error(`tmux session "${name}" does not exist`);
    return paneOf(name, options);
  };
  tmux.sendKeysAsync = async (name, text, { queue, check, ...options } = {}) => {
    if (check) check(paneOf(name, { lines: 80 }));
    return tmux.sendKeys(name, text, options);
  };
}

module.exports = { throughStandIns };
