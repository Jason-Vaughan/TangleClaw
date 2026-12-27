'use strict';

/**
 * Reads of a pane that do not hold the server's thread take their turns here
 * (#4417).
 *
 * While reading a pane was synchronous, two reads could never overlap: the
 * second request waited until the first had its answer, and everybody else
 * waited with it. Without that wait three things need a rule of their own:
 *
 * - **One read of a pane at a time.** A read is several tmux commands, and the
 *   pages that show a session ask for several kinds of it at the same moment.
 *   Different panes never wait for each other. This is NOT what keeps two
 *   readers from both answering a survey in the pane: others read panes without
 *   this queue, so `lib/tmux.js` holds that where the key is sent.
 * - **Equal requests share a read.** Every open page polls, and on a machine
 *   where a read takes longer than the poll they would pile up without end. So
 *   for one pane and one kind of read, at most one is running and one waiting.
 * - **Never a read that began before the request.** A caller that pressed a key
 *   and then asks what the pane shows must not get the screen from before the
 *   key. A request joins only a read that has not started.
 *
 * @module lib/pane-read-queue
 */

/**
 * A queue of its own, with no pane in it.
 * @returns {{read: function(string, string, function(): Promise<any>): Promise<any>, size: function(): number}}
 */
function createPaneReadQueue() {
  /** @type {Map<string, Array<{kind: string, start: Function, answer: Promise<any>, settle: Function}>>} Reads not started yet, by pane; a pane is listed while one runs. */
  const waiting = new Map();

  /**
   * Run a pane's reads one after the other until none is left.
   * @param {string} pane
   * @returns {Promise<void>}
   */
  async function run(pane) {
    const reads = waiting.get(pane);
    while (reads.length > 0) {
      const next = reads.shift();
      // A read that fails answers its own callers and stops nobody else's.
      try {
        const got = await next.start(); // eslint-disable-line no-await-in-loop
        next.settle.resolve(got);
      } catch (err) {
        next.settle.reject(err);
      }
    }
    waiting.delete(pane);
  }

  /**
   * Read a pane when its turn comes, or share an equal read still to start.
   * @param {string} pane - Which pane; its tmux session name
   * @param {string} kind - What is read. Two requests of one kind get the same answer object, so neither may change it
   * @param {function(): Promise<any>} start - Starts the read. It must end by itself: the pane's next read waits for it
   * @returns {Promise<any>} What `start` resolved or rejected with
   */
  function read(pane, kind, start) {
    const reads = waiting.get(pane) || [];
    const same = reads.find((r) => r.kind === kind);
    if (same) return same.answer;
    const settle = {};
    const answer = new Promise((resolve, reject) => { Object.assign(settle, { resolve, reject }); });
    reads.push({ kind, start, answer, settle });
    if (!waiting.has(pane)) {
      waiting.set(pane, reads);
      run(pane);
    }
    return answer;
  }

  return { read, size: () => waiting.size };
}

module.exports = { createPaneReadQueue };
