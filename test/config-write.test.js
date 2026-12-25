'use strict';

/*
 * The two parts that keep a settings save from undoing a change made while it
 * was being checked: the lock, and putting only a request's own changes onto
 * the stored config. The routes that use them are in
 * test/config-save-concurrency.test.js.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { setConsoleStream } = require('../lib/logger');
const { acquire, applyChanges } = require('../lib/config-write');

/** Let every promise that can settle do so. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('the config write lock', () => {
  afterEach(() => setConsoleStream(null));

  /** Ask for the lock and note in `order` when it is given. */
  function waitAs(name, order, opts) {
    return Promise.resolve(acquire(opts)).then((release) => { order.push(name); return release; });
  }

  it('is given to one at a time, first come first served', async () => {
    const order = [];
    const first = await waitAs('first', order);
    const second = waitAs('second', order);
    const third = waitAs('third', order);
    await settle();
    assert.deepEqual(order, ['first']);
    first();
    await settle();
    assert.deepEqual(order, ['first', 'second']);
    (await second)();
    (await third)();
    assert.deepEqual(order, ['first', 'second', 'third']);
    (await waitAs('later', order))();
  });

  it('is given at once, not as a promise, when there is nothing to wait for', async () => {
    const release = acquire();
    assert.equal(typeof release, 'function');
    assert.equal(typeof acquire({ maxWaitMs: 0 }), 'function');
    const next = acquire();
    assert.equal(typeof next.then, 'function');
    release();
    (await next)();
  });

  it('released twice, does not let two in', async () => {
    const order = [];
    const first = await waitAs('first', order);
    const second = waitAs('second', order);
    const third = waitAs('third', order);
    first();
    first();
    await settle();
    assert.deepEqual(order, ['first', 'second']);
    (await second)();
    (await third)();
  });

  it('stops waiting after maxWaitMs, says so, and leaves the queue as it was', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let logged = '';
    setConsoleStream({ write: (line) => { logged += line; return true; } });
    const order = [];
    const held = await waitAs('held', order);
    const impatient = waitAs('impatient', order, { maxWaitMs: 100 });
    const patient = waitAs('patient', order);
    t.mock.timers.tick(99);
    await settle();
    assert.deepEqual(order, ['held']);
    t.mock.timers.tick(1);
    (await impatient)();
    await settle();
    assert.deepEqual(order, ['held', 'impatient'], 'the one that gave up never had the lock, so it cannot pass it on');
    assert.match(logged, /taking too long/);
    held();
    (await patient)();
  });

  it('given in time, is not given up when the wait would have ended', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const order = [];
    const held = await waitAs('held', order);
    const inTime = waitAs('in time', order, { maxWaitMs: 100 });
    held();
    const release = await inTime;
    const next = waitAs('next', order);
    t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(order, ['held', 'in time']);
    release();
    (await next)();
  });
});

describe('putting a request\'s changes onto the stored config', () => {
  const before = {
    theme: 'dark', serverPort: 3101, defaultModel: 'm1',
    master: { accessLevel: 'write', lifecycleGeneration: 2, engine: 'claude', model: 'm1' }
  };
  /** `before`, with top-level and Master settings replaced. */
  const variant = (top, masterPart) => ({ ...before, ...top, master: { ...before.master, ...masterPart } });

  it('keeps every other setting as it is stored now, at both levels', () => {
    const stored = variant({ serverPort: 4000 }, { engine: 'codex' });
    const { config } = applyChanges(stored, before, variant({ theme: 'light' }, { model: 'm2' }),
      { theme: 'light', master: { model: 'm2' } });
    assert.deepEqual(config, variant({ theme: 'light', serverPort: 4000 }, { engine: 'codex', model: 'm2' }));
  });

  it('gives a named setting its value even when the request did not change it', () => {
    const { config } = applyChanges(variant({ theme: 'light' }, { model: 'm9' }), before, variant(), { theme: 'dark', master: { model: 'm1' } });
    assert.deepEqual(config, before);
  });

  it('saves what changed as a consequence, and removes what the request removed', () => {
    const after = variant({ defaultModel: null, serviceToken: 'new' });
    delete after.serverPort;
    const { config } = applyChanges(structuredClone(before), before, after, {});
    assert.deepEqual(config, after);
    assert.equal('serverPort' in config, false);
  });

  it('refuses when a consequence was decided on a value no longer stored', () => {
    assert.deepEqual(applyChanges(variant({ defaultModel: 'm3' }), before, variant({ defaultModel: null }), {}), { conflict: 'defaultModel' });
    assert.deepEqual(applyChanges(variant({}, { model: 'm3' }), before, variant({}, { model: null }), { master: { engine: 'claude' } }),
      { conflict: 'master.model' });
  });

  it('refuses whatever the request was, when the generation moved meanwhile', () => {
    const stored = variant({}, { accessLevel: 'read-only', lifecycleGeneration: 3 });
    assert.deepEqual(applyChanges(stored, before, variant({ theme: 'light' }), { theme: 'light' }), { conflict: 'master.lifecycleGeneration' });
    assert.deepEqual(applyChanges({ ...before, master: undefined }, before, before, {}), { conflict: 'master.lifecycleGeneration' });
  });

  it('changes none of the objects it is given', () => {
    const stored = variant({ serverPort: 4000 });
    const copy = structuredClone(stored);
    applyChanges(stored, before, variant({ theme: 'light' }, { model: 'm2' }), {});
    assert.deepEqual(stored, copy);
  });
});
