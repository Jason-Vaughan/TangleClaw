'use strict';

/*
 * One body for work that has to wait, whoever drives it (#4150).
 *
 * A session launch asks the engine for its version and waits for a server to
 * open its socket. Some callers need the answer in the same piece of work and
 * hold the server's thread meanwhile; others can let it go. So the steps are
 * written once, as a generator that hands out what it waits for, and a driver
 * does the waiting.
 */

const serverPauses = require('./server-pauses');

/**
 * Something a generator waits for.
 * @typedef {object} Wait
 * @property {() => *} blocking - Does it now, on this thread, and returns the answer.
 * @property {() => *} [awaiting] - Does it without holding the thread, and returns a promise of the answer, or the
 *   answer itself when there was nothing to wait for. Without it, `blocking` is used.
 */

/**
 * Drive steps to their end on this thread. A wait that throws throws inside the
 * steps, at the place that asked for it.
 * @param {Generator<Wait, *, *>} steps
 * @returns {*} What the steps return.
 */
function runBlocking(steps) {
  let turn = steps.next();
  while (!turn.done) {
    let answer;
    try {
      answer = turn.value.blocking();
    } catch (err) { // prawduct:allow prawduct/broad-except -- not handled here: it is thrown inside the steps, which decide
      turn = steps.throw(err);
      continue;
    }
    turn = steps.next(answer);
  }
  return turn.value;
}

/**
 * Drive steps to their end and let the thread go at each wait. Steps that wait
 * for nothing run through in one stretch, and their answer comes back as it is.
 *
 * The launch step that the pause log names ends with the wait and goes on after
 * it, or the time of whoever has the thread meanwhile would be put down to it.
 * When steps drive other steps, the inner driver has already ended it, and the
 * outer one finds none and leaves alone what the inner one put back.
 * @param {Generator<Wait, *, *>} steps
 * @param {() => void} [leave] - Told each time the thread is let go.
 * @returns {*} What the steps return, or a promise of it once they had to wait.
 */
function runAwaiting(steps, leave = () => {}) {
  const run = (first) => {
    let turn = first;
    while (!turn.done) {
      let answer;
      try {
        answer = (turn.value.awaiting || turn.value.blocking)();
      } catch (err) { // prawduct:allow prawduct/broad-except -- not handled here: it is thrown inside the steps, which decide
        turn = steps.throw(err);
        continue;
      }
      if (answer && typeof answer.then === 'function') {
        leave();
        const step = serverPauses.step(null);
        const enter = () => { if (step !== null) serverPauses.step(step); };
        return answer.then(
          (value) => { enter(); return run(steps.next(value)); },
          (err) => { enter(); return run(steps.throw(err)); }
        );
      }
      turn = steps.next(answer);
    }
    return turn.value;
  };
  return run(steps.next());
}

module.exports = { runBlocking, runAwaiting };
