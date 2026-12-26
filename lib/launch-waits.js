'use strict';

/*
 * One body for work that has to wait, whoever drives it (#4150).
 *
 * A session launch asks the engine for its version and waits for a server to
 * open its socket. Some callers need the answer in the same piece of work and
 * hold the server's thread meanwhile. So the steps are written once, as a
 * generator that hands out what it waits for, and a driver does the waiting.
 */

/**
 * Something a generator waits for.
 * @typedef {object} Wait
 * @property {() => *} blocking - Does it now, on this thread, and returns the answer.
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

module.exports = { runBlocking };
