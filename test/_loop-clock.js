'use strict';

/**
 * Test helper: a clock that moves one millisecond per turn of the event loop.
 *
 * It is for code that waits on nothing but its own timers. On the real clock
 * such a test measures the host as well: when a busy machine stops the process
 * for 300 ms, every limit shorter than that has passed, whatever the code did
 * (#4043). Here a stop adds nothing. `setTimeout` and `Date.now()` move only
 * while the loop turns, so the timers fire in the same order on every host.
 *
 * Not for a test that waits for another process or for the disk. Those take
 * real time, and this clock runs far ahead of it.
 */

/**
 * Where the clock stops. Without an end, a test whose promise nobody settles
 * would turn forever. With one, the loop runs empty and node fails that test, as
 * it does on the real clock.
 */
const CLOCK_ENDS_MS = 60000;

/**
 * Put one test on this clock. The real one is back when the test ends.
 *
 * @param {import('node:test').TestContext} t - The test's own context, which is
 *   also what a `beforeEach` hook receives.
 * @returns {void}
 */
function useLoopClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let left = CLOCK_ENDS_MS;
  const turn = () => {
    if (left <= 0) return;
    left -= 1;
    t.mock.timers.tick(1);
    setImmediate(turn);
  };
  setImmediate(turn);
  t.after(() => { left = 0; });
}

module.exports = { useLoopClock };
