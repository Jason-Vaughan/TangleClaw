'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { runBlocking, runAwaiting } = require('../lib/launch-waits');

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

  describe('runAwaiting', () => {
    const later = (value) => ({ awaiting: async () => value, blocking: () => { throw new Error('held the thread'); } });
    const never = { awaiting: async () => { throw new Error('no'); } };

    it('waits for each answer and returns what the steps return', async () => {
      const seen = [];
      assert.equal(await runAwaiting(steps([later('one'), later('two')], seen)), 'one, two');
      assert.deepEqual(seen, ['one', 'two', 'cleaned up']);
    });

    it('answers in one stretch, with no promise, when nothing had to be waited for', () => {
      assert.equal(runAwaiting(steps([{ blocking: () => 'one' }, { awaiting: () => 'two' }], [])), 'one, two');
      assert.throws(() => runAwaiting(steps([{ blocking: () => 'one' }, { blocking: () => { throw new Error('no'); } }], [])), /^Error: no$/);
      assert.equal(runAwaiting(steps([{ awaiting: () => { throw new Error('no'); } }, { blocking: () => 'two' }], [])), 'caught no, two');
    });

    it('throws a failed wait inside the steps, which may go on or clean up', async () => {
      assert.equal(await runAwaiting(steps([never, later('two')], [])), 'caught no, two');
      const seen = [];
      await assert.rejects(runAwaiting(steps([later('one'), never], seen)), /^Error: no$/);
      assert.deepEqual(seen, ['one', 'cleaned up']);
    });

    it('says when it lets the thread go and when the steps have it again', async () => {
      const seen = [];
      const around = { leave: () => seen.push('leave'), enter: () => seen.push('enter') };
      await runAwaiting(steps([later('one'), { blocking: () => 'two' }], seen), around);
      assert.deepEqual(seen, ['leave', 'enter', 'one', 'two', 'cleaned up']);
    });
  });
});
