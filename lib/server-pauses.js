'use strict';

/*
 * How long this server stood still in the last minute (#4035).
 *
 * One thread answers every request, every terminal and every timer. While one
 * piece of work holds it nothing else is answered, and the server had no way to
 * say so: its freezes were found by searching the proxy's log for silences.
 * Node can sample how late the thread runs. This module keeps the last minute
 * of those samples for `GET /api/system/health` and the footer, and writes each
 * pause to the log, where it can still be found the next day.
 *
 * The log also says what the thread was doing (#4238, #4150): which request or
 * job, which step of a launch, and how long it waited for the database. A name
 * is a route's pattern or a fixed text, never an address, a project or a
 * statement. `TANGLECLAW_PAUSE_NAMES=off` turns the naming off at the next start.
 */

const { monitorEventLoopDelay } = require('node:perf_hooks');
const { AsyncLocalStorage, createHook, executionAsyncResource } = require('node:async_hooks');
const { createLogger } = require('./logger');

const log = createLogger('server-pauses');

/** How often the thread is sampled, and so how exact a reading is. */
const RESOLUTION_MS = 20;

/** What a reading covers. */
const WINDOW_MS = 60_000;

/** One more monitor starts this often, so a reading may cover this much more. */
const STEP_MS = 10_000;

/** The shortest delay that counts as a pause. */
const PAUSE_MS = 1000;

/** The work done is added up over this long, and then forgotten if nothing was late. */
const TICK_MS = 100;

/** Times are kept for this many names; the rest are added up as `other`. */
const MAX_NAMES = 50;

/** A nameless piece of work this long is worth looking up what kind it was. */
const UNNAMED_MS = 20;

/** What a pause is called when the thread had no work: its process stood still, or the computer did. */
const NOTHING = 'nothing of its own (stopped or asleep)';

/** What a statement's first word says about it. `WITH` depends on how it is run. */
const CALLS = new Map([
  ['BEGIN', 'begin'], ['COMMIT', 'commit'], ['END', 'commit'], ['SELECT', 'read'], ['WITH', 'with'],
  ['INSERT', 'write'], ['UPDATE', 'write'], ['DELETE', 'write'], ['REPLACE', 'write']
]);

/** Where a timed statement keeps its entry of {@link CALLS}. */
const CALL = Symbol('call');

/**
 * Overlapping monitors, the oldest first. A monitor cannot drop its oldest
 * samples, only all of them, and then it misses a pause that is just ending.
 * So each one runs on until the next covers the whole minute by itself, and
 * the first is the one that is read.
 * @type {{histogram: object, since: number}[]}
 */
let _monitors = [];

/** The first monitor's pauses that are in the log already, longest first. */
let _logged = [];

/** The timer behind {@link _tick}, or `null` when nothing is sampled. */
let _timer = null;

/** How often {@link _tick} ran since the last {@link _step}. */
let _ticks = 0;

/** Who started the work that is running: `{name}`, and everything it starts inherits it. */
const _context = new AsyncLocalStorage();

/**
 * What the thread did since the last tick. `depth` and `began` belong to the
 * piece of work that is running, and `owner` is who started it.
 */
const _work = {
  depth: 0,
  began: 0,
  owner: undefined,
  tickedAt: 0,
  /** @type {Map<string, number>} ms for each name. */
  names: new Map(),
  /** @type {Map<string, number>} ms for each step of a launch. */
  steps: new Map(),
  step: null,
  stepBegan: 0,
  databaseMs: 0,
  longestCallMs: 0,
  longestCall: null
};

/**
 * What the late ticks of the last steps were about, until {@link _step} has
 * found the pause each one belongs to.
 * @type {{gapMs: number, steps: number, details: object}[]}
 */
let _late = [];

const _internal = {
  /** @returns {object} A monitor that is not running yet (test seam). */
  createMonitor: () => monitorEventLoopDelay({ resolution: RESOLUTION_MS }),
  /** Whether work is named at all. Read once, when the server starts. */
  naming: process.env.TANGLECLAW_PAUSE_NAMES !== 'off',
  before: _before,
  after: _after
};

/** Node calls these around every piece of work there is. */
const _hook = createHook({ before: _before, after: _after });

/**
 * Add a time to a name's sum.
 * @param {Map<string, number>} sums
 * @param {string} name
 * @param {number} ms
 * @returns {void}
 */
function _add(sums, name, ms) {
  const key = sums.has(name) || sums.size < MAX_NAMES ? name : 'other';
  sums.set(key, (sums.get(key) || 0) + ms);
}

/**
 * A piece of work begins. Node ends the whole process when this or
 * {@link _after} throws, and calls them many times for each request: they only
 * count and add, and neither logs nor asks anything.
 * @returns {void}
 */
function _before() {
  _work.depth += 1;
  if (_work.depth === 1) {
    _work.owner = _context.getStore();
    _work.began = performance.now();
  } else if (_work.owner === undefined) {
    _work.owner = _context.getStore();
  }
}

/**
 * A piece of work ended: add its time to the name of who started it.
 * @returns {void}
 */
function _after() {
  if (_work.depth === 0) return; // it began before anybody counted
  _work.depth -= 1;
  if (_work.depth > 0) return;
  const ms = performance.now() - _work.began;
  let name = 'unnamed';
  if (_work.owner !== undefined) name = _work.owner.name;
  else if (ms >= UNNAMED_MS) name = _unnamed(executionAsyncResource());
  _add(_work.names, name, ms);
}

/**
 * The name of work that nobody named: what kind of thing called it.
 * @param {object} resource
 * @returns {string} For example `unnamed (Timeout)`.
 */
function _unnamed(resource) {
  const kind = resource && resource.constructor;
  return typeof kind === 'function' && kind.name ? `unnamed (${kind.name})` : 'unnamed';
}

/**
 * Give a name to everything `fn` does and starts, timers included. A timer
 * keeps the name of what started it, so one that a request starts first is
 * called after that request's route.
 * @template T
 * @param {string} name - A fixed text or a route's pattern, never a value from a request.
 * @param {() => T} fn
 * @returns {T} What `fn` returns.
 */
function during(name, fn) {
  if (!_internal.naming) return fn();
  const owner = { name };
  return _context.run(owner, () => {
    // The first name counts for a piece of work that began without one.
    if (_work.depth > 0 && _work.owner === undefined) _work.owner = owner;
    return fn();
  });
}

/**
 * Give what is running a better name, once it is known.
 * @param {string} name - As for {@link during}, which must be running.
 * @returns {void}
 */
function rename(name) {
  const owner = _context.getStore();
  if (owner) owner.name = name;
}

/**
 * Say which step of a launch begins. Steps follow each other in one piece of
 * work; the last one is ended with `null`.
 * @param {string|null} name
 * @returns {string|null} The step that ends here, for who comes back to it after a wait.
 */
function step(name) {
  if (!_timer) return null;
  const now = performance.now();
  const ended = _work.step;
  if (_work.step !== null) _add(_work.steps, _work.step, now - _work.stepBegan);
  _work.step = name;
  _work.stepBegan = now;
  return ended;
}

/**
 * What kind of call a statement is, from its first word alone.
 * @param {*} sql - Anything a caller hands over: only the database judges it.
 * @returns {string} An entry of {@link CALLS}, or `other`.
 */
function _callOf(sql) {
  const word = typeof sql === 'string' ? /^\s*([a-z]+)/i.exec(sql) : null;
  return (word && CALLS.get(word[1].toUpperCase())) || 'other';
}

/**
 * Count one call of the database.
 * @param {string} call
 * @param {number} began - From `performance.now()`.
 * @returns {void}
 */
function _called(call, began) {
  if (!_timer) return;
  const ms = performance.now() - began;
  _work.databaseMs += ms;
  if (ms <= _work.longestCallMs) return;
  _work.longestCallMs = ms;
  _work.longestCall = call;
}

/**
 * A database class whose calls are timed. It returns and throws exactly what
 * the plain one does, and keeps nothing of a statement but its kind. Handed the
 * classes, so that this module opens no database itself.
 * @param {{DatabaseSync: Function, StatementSync: Function}} sqlite - `node:sqlite`.
 * @returns {Function} The plain class while the naming is off.
 */
function timedDatabase({ DatabaseSync, StatementSync }) {
  if (!_internal.naming) return DatabaseSync;

  /** A statement of {@link TimedDatabase}. Never constructed: Node makes statements itself. */
  class TimedStatement extends StatementSync {
    /** @param {...*} values @returns {object} As the plain statement's. */
    run(...values) {
      const began = performance.now();
      try {
        return super.run(...values);
      } finally {
        _called(this[CALL] === 'with' ? 'write' : this[CALL], began);
      }
    }

    /** @param {...*} values @returns {object|undefined} As the plain statement's. */
    get(...values) {
      const began = performance.now();
      try {
        return super.get(...values);
      } finally {
        _called(this[CALL] === 'with' ? 'read' : this[CALL], began);
      }
    }

    /** @param {...*} values @returns {object[]} As the plain statement's. */
    all(...values) {
      const began = performance.now();
      try {
        return super.all(...values);
      } finally {
        _called(this[CALL] === 'with' ? 'read' : this[CALL], began);
      }
    }
  }

  /** The database whose calls are timed. */
  class TimedDatabase extends DatabaseSync {
    /** @param {...*} args @returns {undefined} As the plain database's. */
    exec(...args) {
      const began = performance.now();
      try {
        return super.exec(...args);
      } finally {
        const call = _callOf(args[0]);
        _called(call === 'with' ? 'other' : call, began);
      }
    }

    /** @param {...*} args @returns {StatementSync} As the plain database's. */
    prepare(...args) {
      const statement = Object.setPrototypeOf(super.prepare(...args), TimedStatement.prototype);
      Object.defineProperty(statement, CALL, { value: _callOf(args[0]) });
      return statement;
    }
  }
  return TimedDatabase;
}

/**
 * The name with the largest sum.
 * @param {Map<string, number>} sums - Not empty.
 * @returns {[string, number]}
 */
function _largest(sums) {
  return [...sums].reduce((largest, entry) => (entry[1] > largest[1] ? entry : largest));
}

/**
 * All sums together.
 * @param {Map<string, number>} sums
 * @returns {number} ms.
 */
function _total(sums) {
  return [...sums.values()].reduce((total, ms) => total + ms, 0);
}

/**
 * What the thread did since the last tick, for the log.
 * @param {number} gapMs - How long ago that was.
 * @returns {object}
 */
function _details(gapMs) {
  const details = { at: new Date(Date.now() - gapMs).toISOString(), during: NOTHING };
  if (_total(_work.names) >= gapMs / 2) {
    const [name, ms] = _largest(_work.names);
    details.during = name;
    details.duringMs = Math.round(ms);
  }
  if (_total(_work.steps) >= gapMs / 2) [details.step] = _largest(_work.steps);
  details.databaseMs = Math.round(_work.databaseMs);
  if (_work.longestCall !== null) details.databaseCall = _work.longestCall;
  return details;
}

/**
 * Close the list of what the thread did, and look for pauses when it is time to.
 * @returns {void}
 */
function _tick() {
  if (_internal.naming) _closeList();
  _ticks += 1;
  if (_ticks < STEP_MS / TICK_MS) return;
  _ticks = 0;
  _step();
}

/**
 * Begin a new list of what the thread does, and keep the old one when this comes late.
 * @returns {void}
 */
function _closeList() {
  const now = performance.now();
  const gapMs = now - _work.tickedAt;
  if (gapMs >= PAUSE_MS - RESOLUTION_MS) _late.push({ gapMs, steps: 0, details: _details(gapMs) });
  _work.names.clear();
  _work.steps.clear();
  _work.step = null;
  _work.databaseMs = 0;
  _work.longestCallMs = 0;
  _work.longestCall = null;
  // This runs in a piece of work of its own, so whatever was counted before, the depth is one now.
  _work.depth = 1;
  _work.began = now;
  _work.owner = undefined;
  _work.tickedAt = now;
}

/**
 * What the thread did during a pause. The late tick of a pause saw at least all
 * of it, and at most what was done just before it as well.
 * @param {number} ms - The pause, as a monitor saw it, about 1 % exact.
 * @returns {object} For the log.
 */
function _detailsOf(ms) {
  if (!_internal.naming) return { during: 'not-recorded' };
  const most = ms * 1.01 + PAUSE_MS;
  let found = null;
  for (const late of _late) {
    if (late.gapMs >= ms * 0.99 - RESOLUTION_MS && late.gapMs <= most && (!found || late.gapMs < found.gapMs)) found = late;
  }
  if (!found) return { during: 'unknown' };
  _late.splice(_late.indexOf(found), 1);
  return found.details;
}

/**
 * Start a monitor from nothing, as the newest one.
 * @param {object} histogram - A new one, or one that is no longer needed.
 * @returns {void}
 */
function _begin(histogram) {
  histogram.reset();
  histogram.enable();
  _monitors.push({ histogram, since: performance.now() });
}

/**
 * How late the thread ran, at one percentile of a monitor's samples.
 * @param {object} histogram
 * @param {number} percentile - Above 0, up to 100.
 * @returns {number} ms beyond the regular wait between two samples.
 */
function _delayAt(histogram, percentile) {
  return Math.max(0, Math.round(histogram.percentile(percentile) / 1e6) - RESOLUTION_MS);
}

/**
 * How late the thread ran at each sample, the longest delay first.
 * @param {object} histogram
 * @yields {number} ms.
 */
function* _delays(histogram) {
  const { count } = histogram;
  for (let rank = count; rank > 0; rank -= 1) yield _delayAt(histogram, (100 * rank) / count);
}

/**
 * Every pause a monitor has seen, the longest first.
 * @param {object} histogram
 * @returns {number[]} ms.
 */
function _pausesIn(histogram) {
  const pauses = [];
  for (const ms of _delays(histogram)) {
    if (ms < PAUSE_MS) break;
    pauses.push(ms);
  }
  return pauses;
}

/**
 * Write the pauses since the last step to the log, and start the monitors that
 * are no longer needed again.
 * @returns {void}
 */
function _step() {
  for (const ms of _pausesIn(_monitors[0].histogram)) {
    if (ms === _logged[0]) _logged.shift(); // both lists are longest first
    else log.warn(ms < WINDOW_MS ? 'Server paused' : 'Server paused, or the computer slept', { ms, ..._detailsOf(ms) });
  }
  // A monitor may see a pause one step after its late tick. A tick that no pause asked for by then was not one.
  _late = _late.filter((late) => { late.steps += 1; return late.steps < 2; });
  const free = [];
  while (_monitors.length > 1 && performance.now() - _monitors[1].since >= WINDOW_MS) free.push(_monitors.shift().histogram);
  _begin(free.pop() || _internal.createMonitor());
  for (const histogram of free) histogram.disable(); // a long pause can leave more than one
  _logged = _pausesIn(_monitors[0].histogram);
}

/**
 * Begin to sample. Called once, when the server starts to listen.
 * @returns {void}
 */
function start() {
  if (_timer) return;
  _begin(_internal.createMonitor());
  _work.tickedAt = performance.now();
  if (_internal.naming) _hook.enable();
  // `setImmediate`: by then every monitor has seen a pause that has just ended,
  // and every timer that was due has run, so that one pause is one late tick.
  _timer = setInterval(() => setImmediate(_tick), TICK_MS);
  _timer.unref();
}

/**
 * How late this server ran in the last minute, or since it started to look.
 *
 * A delay of a minute or more is left out. A Mac's clock goes on while it
 * sleeps, so waking one up looks like a pause of that length; it is in the log.
 * @returns {{p99Ms: number, maxMs: number, pausedMs: number}|null} `pausedMs`
 *   adds up the pauses of a second or more. `null` when nothing was sampled.
 */
function read() {
  const histogram = _monitors.length > 0 ? _monitors[0].histogram : null;
  if (!histogram || histogram.count === 0) return null;
  let maxMs = 0;
  let pausedMs = 0;
  for (const ms of _delays(histogram)) {
    if (ms >= WINDOW_MS) continue;
    maxMs = Math.max(maxMs, ms);
    if (ms < PAUSE_MS) break;
    pausedMs += ms;
  }
  return { p99Ms: Math.min(_delayAt(histogram, 99), maxMs), maxMs, pausedMs: Math.min(pausedMs, WINDOW_MS) };
}

/**
 * A reading's pauses in words, for the footer.
 * @param {{pausedMs: number}|null} reading - From {@link read}.
 * @returns {string|null} `null` when the server did not pause, or nothing was sampled.
 */
function pausedText(reading) {
  if (!reading || reading.pausedMs === 0) return null;
  return `server paused ${Number((reading.pausedMs / 1000).toFixed(1))} s in the last minute`;
}

/**
 * Stop sampling and forget every reading (tests).
 * @returns {void}
 */
function _stop() {
  clearInterval(_timer);
  _hook.disable();
  for (const { histogram } of _monitors) histogram.disable();
  _monitors = [];
  _logged = [];
  _late = [];
  _timer = null;
  _ticks = 0;
  _work.depth = 0;
  _work.owner = undefined;
  _work.names.clear();
}

module.exports = {
  start, read, pausedText, during, rename, step, timedDatabase,
  _step, _stop, _internal, WINDOW_MS, STEP_MS, PAUSE_MS, RESOLUTION_MS, TICK_MS, MAX_NAMES
};
