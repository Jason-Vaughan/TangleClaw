'use strict';

/*
 * The reading of how long the server stood still in the last minute (#4035).
 * The monitors and the clock are stand-ins here, so that minutes pass at once.
 * test/server-pauses-live.test.js stops a real server and asks it.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const logger = require('../lib/logger');
const serverPauses = require('../lib/server-pauses');

const { RESOLUTION_MS, _internal } = serverPauses;
const realCreateMonitor = _internal.createMonitor;

let clock;
let monitors; // every one that was ever made
let lines; // what was logged

/** A stand-in for Node's monitor: how long it waited between two samples, each time. */
class Monitor {
  constructor() {
    this.waits = [];
    this.running = false;
    monitors.push(this);
  }

  enable() { this.running = true; }

  disable() { this.running = false; }

  reset() { this.waits = []; }

  get count() { return this.waits.length; }

  percentile(p) {
    this.waits.sort((a, b) => a - b);
    return this.waits[Math.round((p / 100) * this.count + 0.49) - 1] * 1e6;
  }
}

const running = () => monitors.filter((monitor) => monitor.running);

/** Let seconds go by in which the thread is `lateMs` late at every sample. */
function pass(seconds, lateMs = 0) {
  for (let s = 0; s < seconds; s += 1) {
    clock += 1000;
    for (const monitor of running()) monitor.waits.push(...Array(1000 / RESOLUTION_MS).fill(RESOLUTION_MS + lateMs));
    mock.timers.tick(1000);
  }
}

/** Hold the thread: no timer fires, and the next sample is this late. */
function pause(ms) {
  clock += ms;
  for (const monitor of running()) monitor.waits.push(RESOLUTION_MS + ms);
}

const paused = () => serverPauses.read().pausedMs;

beforeEach(() => {
  clock = 1000;
  monitors = [];
  lines = [];
  performance.now = () => clock;
  mock.timers.enable({ apis: ['setInterval', 'setImmediate'] });
  _internal.createMonitor = () => new Monitor();
  logger.setConsoleStream({ write: (line) => lines.push(line.trim().replace(/^.*\[server-pauses\] /, '')) });
});

afterEach(() => {
  serverPauses._stop();
  _internal.createMonitor = realCreateMonitor;
  logger.setConsoleStream(null);
  mock.timers.reset();
  delete performance.now;
});

describe('how long the server stood still', () => {
  it('is not known until something was measured', () => {
    assert.equal(serverPauses.read(), null);
    serverPauses.start();
    assert.equal(serverPauses.read(), null);
    assert.equal(serverPauses.pausedText(null), null);
    pass(1);
    assert.deepEqual(serverPauses.read(), { p99Ms: 0, maxMs: 0, pausedMs: 0 });
    assert.equal(serverPauses.pausedText(serverPauses.read()), null, 'no pause, nothing to say');
  });

  it('adds up the pauses of a second or more, beside the longest and the usual delay', () => {
    serverPauses.start();
    pass(40);
    pass(1, 35); // 50 samples of 2,050 are more than one in a hundred
    pause(2600);
    pass(5);
    pause(1500);
    pause(900);
    assert.deepEqual(serverPauses.read(), { p99Ms: 35, maxMs: 2600, pausedMs: 4100 });
    assert.equal(serverPauses.pausedText(serverPauses.read()), 'server paused 4.1 s in the last minute');
    assert.equal(serverPauses.pausedText({ pausedMs: 28_000 }), 'server paused 28 s in the last minute');
  });

  it('keeps a pause for a whole minute, wherever it fell, and then forgets it', () => {
    serverPauses.start();
    for (const seconds of [3, 71, 78, 65]) {
      pass(seconds);
      pause(1200);
      for (let s = 0; s < 60; s += 1) {
        assert.equal(paused(), 1200, `${s} s later`);
        pass(1);
      }
      pass(12);
      assert.equal(paused(), 0);
    }
  });

  it('never says that more than the whole minute was lost', () => {
    serverPauses.start();
    pass(1);
    pause(40_000);
    pause(35_000);
    assert.equal(serverPauses.pausedText(serverPauses.read()), 'server paused 60 s in the last minute');
  });

  it('writes each pause to the log, once', () => {
    serverPauses.start();
    pass(5);
    pause(2600);
    pass(3);
    pause(2600);
    pause(900);
    pass(20);
    pause(1200);
    pass(200);
    assert.deepEqual(lines, ['Server paused ms=2600', 'Server paused ms=2600', 'Server paused ms=1200']);
  });

  it('logs a pause that some monitors notice before the timer runs and the oldest one after it', async () => {
    mock.timers.reset();
    mock.timers.enable({ apis: ['setInterval'] }); // `setImmediate` is the real one: it waits for the turn to end
    const turnToEnd = () => new Promise((resolve) => setImmediate(resolve));
    serverPauses.start();
    for (let step = 0; step < 8; step += 1) {
      pass(10);
      await turnToEnd();
    }
    const [oldest, ...others] = running().sort((a, b) => b.count - a.count);
    clock += 2600;
    for (const monitor of others) monitor.waits.push(RESOLUTION_MS + 2600);
    mock.timers.tick(10_000);
    oldest.waits.push(RESOLUTION_MS + 2600);
    await turnToEnd();
    assert.deepEqual(lines, ['Server paused ms=2600']);
  });

  it('does not take a computer that slept for a server that paused, but logs it', () => {
    serverPauses.start();
    pass(5);
    pause(1100);
    pause(8 * 3_600_000);
    assert.deepEqual(serverPauses.read(), { p99Ms: 0, maxMs: 1100, pausedMs: 1100 });
    pass(10);
    assert.deepEqual(lines, ['Server paused, or the computer slept ms=28800000', 'Server paused ms=1100']);
  });

  it('goes on with the same few monitors, whatever happens', () => {
    serverPauses.start();
    pass(600);
    assert.equal(monitors.length, 7);
    pause(45_000);
    pass(100);
    pause(200_000);
    pass(100);
    assert.equal(running().length, 7, 'the ones a long pause left over were stopped');
    pause(1300);
    assert.equal(paused(), 1300);
  });
});
