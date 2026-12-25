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
 */

const { monitorEventLoopDelay } = require('node:perf_hooks');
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

/** The timer behind {@link _step}, or `null` when nothing is sampled. */
let _timer = null;

const _internal = {
  /** @returns {object} A monitor that is not running yet (test seam). */
  createMonitor: () => monitorEventLoopDelay({ resolution: RESOLUTION_MS })
};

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
    else log.warn(ms < WINDOW_MS ? 'Server paused' : 'Server paused, or the computer slept', { ms });
  }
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
  // `setImmediate`: by then every monitor has seen a pause that has just ended.
  _timer = setInterval(() => setImmediate(_step), STEP_MS);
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
  for (const { histogram } of _monitors) histogram.disable();
  _monitors = [];
  _logged = [];
  _timer = null;
}

module.exports = { start, read, pausedText, _step, _stop, _internal, WINDOW_MS, STEP_MS, PAUSE_MS, RESOLUTION_MS };
