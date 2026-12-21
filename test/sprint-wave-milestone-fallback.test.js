'use strict';

/**
 * #3759: `v6-sprints` active-GitHub-milestone fallback.
 *
 * `test/native-sprint-tracker.test.js` already covers
 * `sprintDataFromWaveRuns`'s general contract end to end and is not in this
 * car's owned test-file scope (`lib/native-sprint-tracker.js` is owned;
 * its existing test file is not) -- the charter names this file as the
 * dedicated home for #3759's own regression coverage instead, so nothing
 * out-of-scope needs editing.
 *
 * Bug: when every persisted `v6_wave_runs` row for a fleet is a COMPLETED
 * run from an older release (confirmed directly against the live
 * `~/.tangleclaw/tangleclaw.db`: the real `v6.6.8` row reads run-level
 * `status: "complete"`, all 5 of its cars `status: "complete"`), a
 * `'current'` request answered with that stale, shipped sprint's own cars
 * instead of deferring to the route's live-GitHub-milestone fallback
 * (`lib/routes/sprint-wave-routes.js#_fallbackCarsFromFeed`), which only
 * fires on a genuinely EMPTY dispatch.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const tracker = require('../lib/native-sprint-tracker');

describe('native-sprint-tracker: sprintDataFromWaveRuns "current" milestone fallback (#3759)', () => {
  const run = (id, createdAt, status, cars, metadata = {}) => ({
    id, fleetId: 'f', status, createdAt, metadata, waves: [Object.keys(cars)],
    cars: Object.fromEntries(Object.entries(cars).map(([cid, c]) => [cid, { id: cid, status: 'pending', payload: {}, startedAt: null, completedAt: null, ...c }]))
  });

  it('answers the empty sprint for "current" when the newest run is fully done, so the route\'s live-milestone fallback can fire', () => {
    // The real v6.6.8 run this issue was filed against.
    const allShipped = {
      old: run('v6.6.8', 1, 'complete', {
        a: { status: 'complete' }, b: { status: 'complete' }, c: { status: 'merged' }
      })
    };
    assert.deepEqual(tracker.sprintDataFromWaveRuns(allShipped, 'current'),
      { version: null, cars: [], lanes: [], pullRequests: [], waves: [], learnings: [], releaseCommit: null },
      'every car done -- no live current run, even though it is the newest one on record');
  });

  it('treats a cancelled car as done too, same as the per-car mapping already does', () => {
    const allDoneOrCancelled = { r: run('r', 1, 'complete', { a: { status: 'complete' }, b: { status: 'cancelled' } }) };
    assert.deepEqual(tracker.sprintDataFromWaveRuns(allDoneOrCancelled, 'current').cars, []);
  });

  it('falls back correctly even when the run\'s own status word is one this module does not recognize as terminal', () => {
    // 'completed', not 'complete' -- a real spelling seen in the live DB.
    // The decision is made by CAR completion, never the run's own status
    // string, so an unrecognized spelling still resolves correctly.
    const misspelledStatus = { r: run('r', 1, 'completed', { a: { status: 'complete' } }) };
    assert.deepEqual(tracker.sprintDataFromWaveRuns(misspelledStatus, 'current').cars, []);
  });

  it('still reads still-open work on the newest run as current, preserving Ruling A859\'s original fallback', () => {
    const stillOpen = { r: run('r', 1, 'complete', { a: { status: 'complete' }, b: { status: 'running' } }) };
    assert.deepEqual(tracker.sprintDataFromWaveRuns(stillOpen, 'current').cars.map((c) => c.id), ['a', 'b']);
  });

  it('leaves an explicit-version request for the same fully-shipped run untouched by this fallback', () => {
    const allShipped = {
      old: run('v6.6.8', 1, 'complete', {
        a: { status: 'complete' }, b: { status: 'complete' }, c: { status: 'merged' }
      })
    };
    assert.deepEqual(tracker.sprintDataFromWaveRuns(allShipped, 'v6.6.8').cars.map((c) => c.id), ['a', 'b', 'c']);
  });

  it('never breaks live wave-run precedence: an active/running run still wins over a newer, fully-done one', () => {
    const activeWinsOverNewerDone = {
      inProgress: run('inProgress', 1, 'active', { a: { status: 'running' } }),
      doneLater: run('doneLater', 2, 'complete', { b: { status: 'complete' } })
    };
    assert.deepEqual(tracker.sprintDataFromWaveRuns(activeWinsOverNewerDone, 'current').cars.map((c) => c.id), ['a']);
  });
});
