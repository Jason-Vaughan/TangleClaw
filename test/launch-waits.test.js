'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { runBlocking } = require('../lib/launch-waits');

/**
 * Steps that wait twice, survive a wait that throws, and always clean up.
 * @param {object[]} waits - The two waits.
 * @param {string[]} seen - What happened, in order.
 * @returns {Generator<object, string, *>}
 */
function* steps(waits, seen) {
  try {
    let first;
    try {
      first = yield waits[0];
    } catch (err) {
      first = `caught ${err.message}`;
    }
    seen.push(first);
    const second = yield waits[1];
    seen.push(second);
    return `${first}, ${second}`;
  } finally {
    seen.push('cleaned up');
  }
}

describe('launch waits (#4150)', () => {
  describe('runBlocking', () => {
    it('answers each wait in order and returns what the steps return', () => {
      const seen = [];
      const answer = runBlocking(steps([{ blocking: () => 'one' }, { blocking: () => 'two' }], seen));
      assert.equal(answer, 'one, two');
      assert.deepEqual(seen, ['one', 'two', 'cleaned up']);
    });

    it('throws a wait\'s error inside the steps, which may go on', () => {
      const seen = [];
      const answer = runBlocking(steps([{ blocking: () => { throw new Error('no'); } }, { blocking: () => 'two' }], seen));
      assert.equal(answer, 'caught no, two');
    });

    it('lets an error the steps do not catch out, after their clean-up', () => {
      const seen = [];
      assert.throws(() => runBlocking(steps([{ blocking: () => 'one' }, { blocking: () => { throw new Error('no'); } }], seen)), /^Error: no$/);
      assert.deepEqual(seen, ['one', 'cleaned up']);
    });
  });
});
