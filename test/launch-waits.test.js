'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const serverPauses = require('../lib/server-pauses');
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

    it('says when it lets the thread go', async () => {
      const seen = [];
      await runAwaiting(steps([later('one'), { blocking: () => 'two' }], seen), () => seen.push('leave'));
      assert.deepEqual(seen, ['leave', 'one', 'two', 'cleaned up']);
    });

    it('ends the launch step for as long as the thread is let go, also when steps drive other steps', async (t) => {
      let step = null;
      t.mock.method(serverPauses, 'step', (name) => { const ended = step; step = name; return ended; });
      const seen = [];
      const wait = { awaiting: async () => { seen.push(['asked in', step]); await null; seen.push(['waits in', step]); } };
      const fails = { awaiting: async () => { await null; throw new Error('no'); } };
      function* inner() {
        yield wait;
        seen.push(['inner goes on in', step]);
        try { yield fails; } catch { seen.push(['inner is told in', step]); }
      }
      function* outer() {
        serverPauses.step('first');
        yield { awaiting: () => runAwaiting(inner()) };
        seen.push(['outer goes on in', step]);
        serverPauses.step('second');
        yield wait;
        seen.push(['outer ends in', step]);
      }
      await runAwaiting(outer());
      assert.deepEqual(seen, [
        ['asked in', 'first'], ['waits in', null], ['inner goes on in', 'first'], ['inner is told in', 'first'], ['outer goes on in', 'first'],
        ['asked in', 'second'], ['waits in', null], ['outer ends in', 'second']
      ]);
    });
  });
});
