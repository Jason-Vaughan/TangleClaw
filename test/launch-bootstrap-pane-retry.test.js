'use strict';

/*
 * Bounded native `pane_not_ready` retry (#3581, Car v6.8.7 Phase 1).
 *
 * `lib/launch-bootstrap.js`'s own one-shot attempt used to be terminal the
 * moment a native launch saw `pane_not_ready`: the fire row recorded it,
 * and nothing ever tried again. This file covers the bounded, detached
 * retry that replaces that permanence -- scoped strictly to the exact
 * `pane_not_ready` reason, re-validating every gate fresh before each
 * attempt, never blocking the caller on the full retry window.
 *
 * Every seam is stubbed: no store, no pane, no adapter, no real timer.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { setLevel } = require('../lib/logger');

setLevel('error');

const launchBootstrap = require('../lib/launch-bootstrap');

const REAL = { ...launchBootstrap._internal };

const NATIVE = Object.freeze({
  sessionId: 42, projectId: 7, projectName: 'TangleClaw-Builder1', tmuxName: 'tc-b1',
  engineId: 'codex', hasSequence: true, startupDelivery: 'native'
});

const SEQUENCE_ID = 100;

/** A fire-service answer shaped like a native pane_not_ready refusal. */
function paneNotReadyAnswer(fireId) {
  return { status: 409, body: { code: 'STARTUP_FIRE_BLOCKED', fire: { id: fireId, outcome: 'blocked', reasonCode: 'pane_not_ready' }, reasonCode: 'pane_not_ready' } };
}

describe('bounded native pane_not_ready retry (#3581)', () => {
  let fires;
  let activity;
  let sequenceRow;
  let answer;
  let fireRows;
  let controlRefusal;
  let scheduled;
  let clockMs;
  let projectRow;

  beforeEach(() => {
    Object.assign(launchBootstrap._internal, REAL);
    launchBootstrap.reset();
    fires = [];
    activity = [];
    fireRows = [];
    controlRefusal = null;
    scheduled = [];
    clockMs = 1_700_000_000_000;
    sequenceRow = { id: SEQUENCE_ID, sessionId: 42, projectId: 7, cursor: 0 };
    projectRow = { id: 7, name: 'TangleClaw-Builder1' };
    answer = () => paneNotReadyAnswer(1);

    launchBootstrap._internal.getSequence = (sid) => (sid === 42 ? { ...sequenceRow } : null);
    launchBootstrap._internal.currentPrompt = () => ({ revision: 3 });
    launchBootstrap._internal.launchGate = async () => ({ answer: 'unsupported' });
    launchBootstrap._internal.awaitPaneReady = async () => ({ ready: false, reason: 'the at-rest marker never appeared' });
    launchBootstrap._internal.fire = async (input) => {
      fires.push(input);
      const result = answer(input);
      // A real fire() call durably writes a row `firesForSession` would
      // then see on its NEXT read -- the stub mirrors that side effect so
      // `_nextAttemptNumber`'s read-after-write derivation is correctly
      // exercised, not silently always reading zero prior attempts.
      const fireRow = result && result.body && result.body.fire;
      if (fireRow) {
        fireRows = [...fireRows, {
          sequenceId: input.sequenceId, callerKind: input.caller.kind,
          promptRevision: input.expectedRevision, outcome: fireRow.outcome
        }];
      }
      return result;
    };
    launchBootstrap._internal.logActivity = (entry) => activity.push(entry);
    launchBootstrap._internal.firesForSession = () => fireRows;
    launchBootstrap._internal.activeFire = () => null;
    launchBootstrap._internal.getProject = (pid) => (pid === 7 ? projectRow : null);
    launchBootstrap._internal.controlCheck = () => controlRefusal;
    launchBootstrap._internal.now = () => clockMs;
    // No real timer: each scheduled tick runs on the next microtask queue
    // turn, so the whole bounded loop settles with zero real wall-clock wait.
    launchBootstrap._internal.setTimeout = (fn) => { scheduled.push(fn); setImmediate(fn); return {}; };
  });

  afterEach(() => {
    Object.assign(launchBootstrap._internal, REAL);
    launchBootstrap.reset();
  });

  describe('attemptKey (#3581)', () => {
    it('preserves the legacy attempt-1 key exactly, with no suffix', () => {
      assert.equal(launchBootstrap.attemptKey(100, 3), 'launch-100-r3');
      assert.equal(launchBootstrap.attemptKey(100, 3, 1), 'launch-100-r3');
      assert.equal(launchBootstrap.attemptKey(100, 3, undefined), 'launch-100-r3');
    });

    it('adds a -a<N> suffix only for attempt 2 and beyond', () => {
      assert.equal(launchBootstrap.attemptKey(100, 3, 2), 'launch-100-r3-a2');
      assert.equal(launchBootstrap.attemptKey(100, 3, 5), 'launch-100-r3-a5');
    });
  });

  describe('bootstrap() scheduling the retry', () => {
    it('returns retry-scheduled, not not-sent, for a native pane_not_ready outcome', async () => {
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      // The original attempt's own activity entry is unchanged -- still "not-sent".
      assert.equal(activity[0].eventType, 'launch.bootstrap');
      assert.equal(activity[0].detail.outcome, 'not-sent');
      assert.equal(activity[0].detail.reasonCode, 'pane_not_ready');
      // Drain the armed loop before the test ends -- an undrained loop's
      // own scheduled ticks would otherwise fire during a LATER test, using
      // whatever stubs are active by then (a real cross-test contamination
      // this file's own isolated-seam convention must not allow).
      await launchBootstrap._retryState.get(SEQUENCE_ID).done;
    });

    it('does not schedule a retry for a non-native launch (legacy keeps its exact existing behavior)', async () => {
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE, startupDelivery: 'legacy' });
      assert.equal(outcome, 'legacy-recorded');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
    });

    it('does not schedule a retry for a reason other than pane_not_ready', async () => {
      answer = () => ({ status: 409, body: { code: 'STARTUP_FIRE_BLOCKED', fire: { id: 2, outcome: 'blocked', reasonCode: 'engine_not_ready' }, reasonCode: 'engine_not_ready' } });
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'not-sent');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
    });

    it('a second concurrent call for the same sequence collapses to retry-in-progress, never a second loop', async () => {
      const first = launchBootstrap.bootstrap({ ...NATIVE });
      // Re-entering bootstrap() a second time hits `_fired` and returns
      // 'already-fired' well before retry scheduling -- the real race this
      // guards is retryKickoff racing an in-flight bootstrap-armed retry.
      const outcome1 = await first;
      assert.equal(outcome1, 'retry-scheduled');
      const outcome2 = launchBootstrap.retryKickoff(42);
      assert.equal(outcome2, 'retry-in-progress');
      await launchBootstrap._retryState.get(SEQUENCE_ID).done;
    });
  });

  describe('the retry loop itself', () => {
    it('succeeds once a later attempt finds the pane ready', async () => {
      let calls = 0;
      answer = () => {
        calls += 1;
        return calls < 3 ? paneNotReadyAnswer(1) : { status: 200, body: { fire: { id: 9, outcome: 'accepted', reasonCode: null } } };
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'succeeded');
      assert.equal(launchBootstrap._retryState.get(SEQUENCE_ID).state, 'succeeded');
      // attempt 1 (bootstrap's own) + 2 retries = 3 fire() calls total.
      assert.equal(fires.length, 3);
      assert.equal(fires[1].idempotencyKey, 'launch-100-r3-a2');
      assert.equal(fires[2].idempotencyKey, 'launch-100-r3-a3');
    });

    it('exhausts after the attempt cap when every attempt keeps seeing pane_not_ready', async () => {
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'exhausted');
      assert.equal(launchBootstrap._retryState.get(SEQUENCE_ID).state, 'exhausted');
      assert.ok(launchBootstrap._retryState.get(SEQUENCE_ID).attempts > launchBootstrap.RETRY_ATTEMPT_CAP);
      const retryActivity = activity.filter((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.length, 1);
      assert.equal(retryActivity[0].detail.outcome, 'exhausted');
    });

    it('exhausts on the wall-clock ceiling even under the attempt cap', async () => {
      let ticks = 0;
      const realSetTimeout = launchBootstrap._internal.setTimeout;
      launchBootstrap._internal.setTimeout = (fn, ms) => {
        ticks += 1;
        clockMs += ms; // advance the injected clock by the real interval, with no real wait
        return realSetTimeout(fn, ms);
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'exhausted');
      // The ceiling (45s / 4s interval ~= 11 ticks) is reached before the
      // attempt cap (10) would otherwise stop it on its own in this timing.
      assert.ok(ticks <= launchBootstrap.RETRY_ATTEMPT_CAP + 1);
    });

    it('aborts with lifecycle-abort when the sequence disappears mid-backoff', async () => {
      let reads = 0;
      launchBootstrap._internal.getSequence = (sid) => {
        reads += 1;
        if (reads <= 1) return { ...sequenceRow }; // the first bootstrap() read succeeds
        return null; // every retry read finds it gone
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'lifecycle-abort');
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.reason, 'disappeared');
    });

    it('aborts with lifecycle-abort when the sequence is replaced (a different sequence id for the same session)', async () => {
      let reads = 0;
      launchBootstrap._internal.getSequence = (sid) => {
        reads += 1;
        return reads <= 1 ? { ...sequenceRow } : { ...sequenceRow, id: SEQUENCE_ID + 1 };
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'lifecycle-abort');
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.reason, 'replaced');
    });

    it('aborts with lifecycle-abort when the cursor advances before a scheduled retry fires', async () => {
      let reads = 0;
      launchBootstrap._internal.getSequence = (sid) => {
        reads += 1;
        return reads <= 1 ? { ...sequenceRow } : { ...sequenceRow, cursor: 1 };
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'lifecycle-abort');
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.reason, 'cursor-advanced');
    });

    it('aborts with lifecycle-abort when an active fire already exists for this sequence before a retry fires', async () => {
      let asked = 0;
      launchBootstrap._internal.activeFire = (sequenceId) => {
        asked += 1;
        return (sequenceId === SEQUENCE_ID && asked > 1) ? { id: 9, outcome: 'pending' } : null;
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'lifecycle-abort');
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.reason, 'fire-already-active-or-applied');
    });

    it('aborts with lifecycle-abort when a fire has already applied a DIFFERENT revision (appliedFire at the current revision alone would miss this)', async () => {
      // No activeFire, but firesForSession shows an 'applied' row at
      // revision 1 while the attempt's own revision is 3 -- the eligibility
      // check must still catch this (Arc's binding correction, #3581).
      fireRows = [{ sequenceId: SEQUENCE_ID, promptRevision: 1, callerKind: 'operator', outcome: 'applied' }];
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'lifecycle-abort');
    });

    it('stops with control-refusal the moment the control gate refuses, without sending', async () => {
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      controlRefusal = { code: 'CONTROL_HELD', status: 423 };
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'control-refusal');
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.controlCode, 'CONTROL_HELD');
      // The attempt count never grew past the one bootstrap() itself made --
      // no retry fire() call happened once control refused.
      assert.equal(fires.length, 1);
    });

    it('CONTROL_STOPPED and CONTROL_STATE_UNAVAILABLE equally terminate without a send', async () => {
      for (const code of ['CONTROL_STOPPED', 'CONTROL_STATE_UNAVAILABLE']) {
        launchBootstrap.reset();
        fires = [];
        activity = [];
        controlRefusal = { code, status: code === 'CONTROL_STATE_UNAVAILABLE' ? 503 : 423 };
        const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
        assert.equal(outcome, 'retry-scheduled');
        const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
        assert.equal(final, 'control-refusal');
        assert.equal(fires.length, 1, code);
      }
    });

    it('stops with non-retryable the moment a later attempt returns anything other than pane_not_ready or a fire', async () => {
      let calls = 0;
      answer = () => {
        calls += 1;
        return calls < 2 ? paneNotReadyAnswer(1) : { status: 404, body: { code: 'SESSION_NOT_FOUND' } };
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'non-retryable');
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.outcomeCode, 'session-gone');
    });
  });

  describe('retryKickoff (#3581) -- the entry point for launch-unready\'s native recovery', () => {
    it('session-gone when the sequence cannot be read', () => {
      launchBootstrap._internal.getSequence = () => null;
      assert.equal(launchBootstrap.retryKickoff(42), 'session-gone');
    });

    it('retry-in-progress when a loop is already retrying for this sequence', async () => {
      await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(launchBootstrap.retryKickoff(42), 'retry-in-progress');
    });

    it('already-fired when an active or applied fire already exists -- never attempts a redundant kickoff', () => {
      launchBootstrap._internal.activeFire = () => ({ id: 1, outcome: 'pending' });
      assert.equal(launchBootstrap.retryKickoff(42), 'already-fired');
      assert.equal(fires.length, 0);
    });

    it('control-refused when the gate refuses before anything is armed', () => {
      controlRefusal = { code: 'CONTROL_HELD', status: 423 };
      assert.equal(launchBootstrap.retryKickoff(42), 'control-refused');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
    });

    it('retry-scheduled on a genuinely never-kicked (or exhausted) sequence, deriving the next attempt number from durable rows', async () => {
      fireRows = [
        { sequenceId: SEQUENCE_ID, callerKind: 'launch', outcome: 'blocked' },
        { sequenceId: SEQUENCE_ID, callerKind: 'launch', outcome: 'blocked' },
        { sequenceId: SEQUENCE_ID + 999, callerKind: 'launch', outcome: 'blocked' } // a different sequence -- must not count
      ];
      const code = launchBootstrap.retryKickoff(42);
      assert.equal(code, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'exhausted');
      // First retry attempt here is #3 (2 prior durable rows + 1), not #2.
      assert.equal(fires[0].idempotencyKey, 'launch-100-r3-a3');
    });

    it('a retry armed via retryKickoff can still succeed', async () => {
      let calls = 0;
      answer = () => {
        calls += 1;
        return calls < 2 ? paneNotReadyAnswer(1) : { status: 200, body: { fire: { id: 9, outcome: 'accepted', reasonCode: null } } };
      };
      const code = launchBootstrap.retryKickoff(42);
      assert.equal(code, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'succeeded');
    });
  });
});
