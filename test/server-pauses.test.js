'use strict';

/*
 * The reading of how long the server stood still in the last minute (#4035).
 * The monitors and the clock are stand-ins here, so that minutes pass at once.
 * test/server-pauses-live.test.js stops a real server and asks it.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { AsyncResource } = require('node:async_hooks');
const logger = require('../lib/logger');
const serverPauses = require('../lib/server-pauses');

const { RESOLUTION_MS, TICK_MS, MAX_NAMES, _internal } = serverPauses;
const realCreateMonitor = _internal.createMonitor;
const NOTHING = 'nothing of its own (stopped or asleep)';

let clock;
let monitors; // every one that was ever made
let lines; // what was logged, up to the length of the pause
let during; // and what each of those lines says after it, the time of day left out
let began; // that time of day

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
  for (let tick = 0; tick < (seconds * 1000) / TICK_MS; tick += 1) {
    clock += TICK_MS;
    for (const monitor of running()) monitor.waits.push(...Array(TICK_MS / RESOLUTION_MS).fill(RESOLUTION_MS + lateMs));
    // A timer is a piece of work of its own, as on a real thread.
    new AsyncResource('Timer').runInAsyncScope(() => mock.timers.tick(TICK_MS));
  }
}

/** Hold the thread: no timer fires, and the next sample is this late. */
function pause(ms) {
  clock += ms;
  for (const monitor of running()) monitor.waits.push(RESOLUTION_MS + ms);
}

/**
 * One piece of work that holds the thread.
 * @param {string|null} name - Who started it.
 * @param {number|Function} work - How long it takes, or what it does itself.
 */
function piece(name, work) {
  const start = () => new AsyncResource('Work');
  const resource = name === null ? start() : serverPauses.during(name, start);
  resource.runInAsyncScope(typeof work === 'number' ? () => { clock += work; } : work);
}

/** Pieces of work with nothing between them, and so one pause. */
function hold(...pieces) {
  const before = clock;
  for (const [name, work] of pieces) piece(name, work);
  for (const monitor of running()) monitor.waits.push(RESOLUTION_MS + clock - before);
}

const paused = () => serverPauses.read().pausedMs;

beforeEach(() => {
  clock = 1000;
  monitors = [];
  lines = [];
  during = [];
  began = [];
  performance.now = () => clock;
  mock.timers.enable({ apis: ['setInterval', 'setImmediate'] });
  _internal.createMonitor = () => new Monitor();
  logger.setConsoleStream({
    write: (line) => {
      const [, text, at, rest] = /\[server-pauses\] (.* ms=\d+)(?: at=(\S+))? (during=.*)$/.exec(line.trim());
      lines.push(text);
      began.push(at);
      during.push(rest);
    }
  });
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

describe('what the server did while it stood still', () => {
  /** Hold the thread like this, and say what the log names. */
  const logged = (...pieces) => {
    serverPauses.start();
    pass(1);
    hold(...pieces);
    pass(10);
    assert.equal(lines.length, 1);
    return during[0];
  };

  it('is the job that held the thread longest, with its time and when it began', () => {
    const now = Date.now();
    assert.equal(logged(['wake monitor', 200], ['usage windows', 1300], ['wake monitor', 300]), 'during=usage windows duringMs=1300 databaseMs=0');
    const ago = now - Date.parse(began[0]);
    assert.ok(ago >= 1700 && ago < 60_000, `${ago} ms ago`);
  });

  it('adds up short pieces of one name, a timer\'s and a promise\'s alike', () => {
    const short = Array.from({ length: 240 }, (_, i) => [i % 3 ? 'activity observer' : 'model status', 5]);
    assert.equal(logged(...short), 'during=activity observer duringMs=800 databaseMs=0');
  });

  it('is a route once a request is known by it, whatever began the work', () => {
    const request = () => serverPauses.during('a request', () => {
      clock += 400;
      serverPauses.rename('GET /api/projects/:name');
      clock += 900;
    });
    assert.equal(logged([null, request]), 'during=GET /api/projects/:name duringMs=1300 databaseMs=0');
  });

  it('goes by the outer work when another\'s runs inside it, unless the outer has no name', () => {
    const inner = serverPauses.during('usage windows', () => new AsyncResource('Work'));
    const nested = () => inner.runInAsyncScope(() => { clock += 1200; });
    assert.equal(logged(['wake monitor', nested]), 'during=wake monitor duringMs=1200 databaseMs=0');
    hold([null, nested]);
    pass(10);
    assert.equal(during[1], 'during=usage windows duringMs=1200 databaseMs=0');
  });

  it('is said to have no name when nobody gave it one', () => {
    assert.equal(logged([null, 1200]), 'during=unnamed (AsyncResource) duringMs=1200 databaseMs=0');
  });

  it('is nothing when the process was stopped, even while a little was done', () => {
    serverPauses.start();
    pass(1);
    piece('wake monitor', 90);
    pause(2000);
    pass(10);
    assert.deepEqual(during, [`during=${NOTHING} databaseMs=0`]);
  });

  it('is kept apart for each pause, and forgotten with the time between them', () => {
    serverPauses.start();
    pass(1);
    hold(['usage windows', 1100]);
    pass(1);
    hold(['wake monitor', 900]);
    pass(1);
    hold(['model status', 2000]);
    pass(30);
    hold(['tunnel monitor', 1100]);
    pass(10);
    assert.deepEqual(during.map((text) => text.split(' duringMs')[0]), ['during=model status', 'during=usage windows', 'during=tunnel monitor']);
  });

  it('is not taken from a late tick that was no pause, neither at once nor later', () => {
    /** Two pieces that hold the thread for less than a pause each, with one tick after both. */
    const noPause = () => ['model status', 'tunnel monitor'].forEach((name) => hold([name, 900]));
    serverPauses.start();
    pass(1);
    noPause();
    pass(1);
    hold(['usage windows', 1100]);
    pass(10);
    noPause();
    pass(30);
    hold(['wake monitor', 1850]);
    pass(10);
    assert.deepEqual(during.map((text) => text.split(' duringMs')[0]), ['during=usage windows', 'during=wake monitor']);
  });

  it('never holds more names than it should, and adds up the rest', () => {
    const many = Array.from({ length: MAX_NAMES }, (_, i) => [`job ${i}`, 0]);
    assert.equal(logged(...many, ['one more', 600], ['and another', 600]), 'during=other duringMs=1200 databaseMs=0');
  });

  it('names the longest step of a launch, but only when the launch was most of it', () => {
    const launch = (ms) => () => {
      for (const [name, share] of [['checks', 0.1], ['snapshot', 0.6], ['tmux create', 0.3]]) {
        serverPauses.step(name);
        clock += ms * share;
      }
      serverPauses.step(null);
      clock += 10; // after the launch, and none of its steps
    };
    assert.match(logged(['POST /api/sessions/:project', launch(1200)]), /^during=POST \/api\/sessions\/:project duringMs=1210 step=snapshot databaseMs=0$/);
    hold(['POST /api/sessions/:project', launch(100)], ['usage windows', 1200]);
    pass(10);
    assert.equal(during[1], 'during=usage windows duringMs=1200 databaseMs=0');
  });

  it('is still named after a piece of work threw, and after Node lost count of one', () => {
    serverPauses.start();
    pass(1);
    assert.throws(() => piece('wake monitor', () => { clock += 5; throw new Error('it broke'); }), /it broke/);
    hold(['usage windows', 1200]);
    pass(10);
    _internal.before(); // and no `after`
    pass(1);
    hold(['model status', 1200]);
    pass(10);
    assert.deepEqual(during, ['during=usage windows duringMs=1200 databaseMs=0', 'during=model status duringMs=1200 databaseMs=0']);
  });

  it('gives back what the named work returns, and lets its error through', () => {
    assert.equal(serverPauses.during('a job', () => 7), 7);
    assert.throws(() => serverPauses.during('a job', () => { throw new Error('no'); }), /^Error: no$/);
  });

  it('is not recorded when that is turned off', () => {
    _internal.naming = false;
    try {
      const plain = class {};
      assert.equal(serverPauses.timedDatabase({ DatabaseSync: plain, StatementSync: class {} }), plain);
      assert.equal(logged(['usage windows', () => serverPauses.during('a job', () => { clock += 1200; })]), 'during=not-recorded');
    } finally {
      _internal.naming = true;
    }
  });

  it('counts the time in the database, and says of the longest call only what kind it was', () => {
    let next = 0;
    class Statement {
      run() { clock += next; return { changes: 1 }; }

      get() { clock += next; return { id: 1 }; }

      all() { clock += next; return [{ id: 1 }]; }
    }
    class Database {
      exec() { clock += next; }

      prepare() { return new Statement(); }
    }
    const Timed = serverPauses.timedDatabase({ DatabaseSync: Database, StatementSync: Statement });
    const db = new Timed();
    const calls = [
      ['begin', () => db.exec('BEGIN IMMEDIATE')], ['commit', () => db.exec('COMMIT')], ['commit', () => db.exec(' end')],
      ['read', () => db.prepare('\n  select 1').all()], ['read', () => db.prepare('SELECT secret').get()],
      ['read', () => db.prepare('WITH a AS (SELECT 1) SELECT * FROM a').all()], ['write', () => db.prepare('WITH a AS (SELECT 1) DELETE FROM b').run()],
      ['write', () => db.prepare('INSERT INTO secret VALUES (?)').run('secret')], ['write', () => db.exec('UPDATE secret SET a = 1')],
      ['other', () => db.exec('PRAGMA user_version')], ['other', () => db.exec('-- BEGIN')], ['other', () => db.exec(undefined)]
    ];
    serverPauses.start();
    for (const [kind, call] of calls) {
      pass(1);
      hold(['wake monitor', () => {
        next = 50;
        db.exec('SELECT 1');
        db.exec('BEGIN');
        next = 1000;
        call();
        next = 10;
        db.exec('SELECT 1');
        next = 0;
      }]);
      pass(20);
      assert.equal(during.pop(), `during=wake monitor duringMs=1110 databaseMs=1110 databaseCall=${kind}`, String(call));
    }
  });
});
