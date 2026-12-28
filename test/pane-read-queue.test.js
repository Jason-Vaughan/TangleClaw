'use strict';

/*
 * Reads of a pane that do not hold the server's thread take turns (#4417):
 * one at a time for each pane, one answer for equal requests that wait, and
 * never a reading that began before the request.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createPaneReadQueue } = require('../lib/pane-read-queue');

/**
 * A read the test ends by hand.
 * @returns {{start: function(): Promise<any>, end: function(any): void, fail: function(Error): void, begun: function(): number}}
 */
function handRead() {
  let begun = 0;
  let settle;
  const answer = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  return { start: () => { begun += 1; return answer; }, end: (v) => settle.resolve(v), fail: (e) => settle.reject(e), begun: () => begun };
}

/**
 * Let everything that is ready to run do so.
 * @returns {Promise<void>}
 */
const settled = () => new Promise((resolve) => { setImmediate(resolve); });

describe('pane read queue (#4417)', () => {
  it('starts the first read at once, and the next of that pane only when it has ended', async () => {
    const queue = createPaneReadQueue();
    const [one, two] = [handRead(), handRead()];
    const first = queue.read('a', 'peek 5', one.start);
    const second = queue.read('a', 'status', two.start);
    await settled();
    assert.deepEqual([one.begun(), two.begun()], [1, 0]);
    one.end('first');
    assert.equal(await first, 'first');
    await settled();
    assert.equal(two.begun(), 1);
    two.end('second');
    assert.equal(await second, 'second');
  });

  it('does not let one pane wait for another', async () => {
    const queue = createPaneReadQueue();
    const slow = handRead();
    const held = queue.read('a', 'status', slow.start);
    assert.equal(await queue.read('b', 'status', async () => 'b answers'), 'b answers');
    slow.end('a answers');
    assert.equal(await held, 'a answers');
  });

  it('gives a request made during a read a reading of its own, shared by all who wait for that kind', async () => {
    const queue = createPaneReadQueue();
    const [running, next, other] = [handRead(), handRead(), handRead()];
    const first = queue.read('a', 'status', running.start);
    const waiting = [queue.read('a', 'status', next.start), queue.read('a', 'status', () => assert.fail('a third read')), queue.read('a', 'peek 5', other.start)];
    running.end('the screen before');
    assert.equal(await first, 'the screen before');
    next.end('the screen after');
    other.end('another kind');
    assert.deepEqual(await Promise.all(waiting), ['the screen after', 'the screen after', 'another kind']);
    assert.deepEqual([running.begun(), next.begun(), other.begun()], [1, 1, 1]);
  });

  it('a failed read fails for those who asked for it, and the next one still runs', async () => {
    const queue = createPaneReadQueue();
    const broken = handRead();
    const first = queue.read('a', 'status', broken.start);
    const thrown = queue.read('a', 'peek 5', () => { throw new Error('before it began'); });
    const last = queue.read('a', 'peek 40', async () => 'fine');
    broken.fail(new Error('no answer'));
    await assert.rejects(first, /no answer/);
    await assert.rejects(thrown, /before it began/);
    assert.equal(await last, 'fine');
  });

  it('forgets a pane when nothing is read there any more', async () => {
    const queue = createPaneReadQueue();
    await queue.read('a', 'status', async () => 1);
    await settled();
    assert.equal(queue.size(), 0);
    assert.equal(await queue.read('a', 'status', async () => 2), 2, 'and the pane can be read again');
  });
});
