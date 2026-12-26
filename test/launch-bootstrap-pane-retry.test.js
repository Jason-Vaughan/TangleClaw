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
    launchBootstrap._internal.getSession = (sid) => ({ id: sid, engineId: 'codex' });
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

    // The fire service stamps the SAME reasonCode='pane_not_ready' whether
    // the pane was genuinely observed not-ready or the adapter/marker gate
    // was unavailable -- these four prove `bootstrap()` tells them apart
    // using the structured `paneGate.unavailable` fact computed BEFORE the
    // fire call, never the fire service's reasonCode string alone, which
    // cannot make this distinction.
    it('does not schedule a retry when the adapter could not read the pane at all (unknown, unavailable)', async () => {
      launchBootstrap._internal.launchGate = async () => ({ answer: 'unknown', unavailable: true, observation: 'the pane could not be read' });
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'not-sent');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
      assert.equal(fires.length, 1, 'no later attempt -- the one blocked fire row is the only one');
      assert.equal(fires[0].paneGate.unavailable, true);
    });

    it('does not schedule a retry when the adapter throws while reading readiness', async () => {
      launchBootstrap._internal.launchGate = async () => { throw new Error('socket /private/secret gone'); };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'not-sent');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
      assert.equal(fires.length, 1);
      assert.equal(fires[0].paneGate.unavailable, true);
    });

    it('does not schedule a retry when the marker gate declares the engine has no at-rest marker at all (gated: false)', async () => {
      launchBootstrap._internal.awaitPaneReady = async () => ({ ready: false, gated: false, reason: 'engine codex declares no positive at-rest marker' });
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'not-sent');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
      assert.equal(fires.length, 1);
      assert.equal(fires[0].paneGate.unavailable, true);
    });

    it('does not schedule a retry when the readiness gate itself throws', async () => {
      launchBootstrap._internal.awaitPaneReady = async () => { throw new Error('tmux gone'); };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'not-sent');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
      assert.equal(fires.length, 1);
      assert.equal(fires[0].paneGate.unavailable, true);
    });

    it('still schedules a retry for a genuine, observed not-ready answer from the adapter (not merely the default marker-gate fixture)', async () => {
      launchBootstrap._internal.launchGate = async () => ({ answer: 'not-ready', unavailable: false, observation: 'the pane showed a pending dialog' });
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      assert.equal(fires[0].paneGate.unavailable, false);
      await launchBootstrap._retryState.get(SEQUENCE_ID).done;
    });

    it('still schedules a retry for the ordinary marker-gate timeout (gated is not false, just never became ready in the window)', async () => {
      launchBootstrap._internal.awaitPaneReady = async () => ({ ready: false, reason: 'the pane never rendered ready' });
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      assert.equal('unavailable' in fires[0].paneGate, false);
      await launchBootstrap._retryState.get(SEQUENCE_ID).done;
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

    it('exhausts BEFORE firing another attempt once the ceiling is already expired entering a tick (#3591 strict pre-attempt gate)', async () => {
      // Simulate a single slow in-flight round trip: by the time its retry
      // is scheduled, the clock has already jumped past RETRY_CEILING_MS.
      // The post-attempt check alone (the pre-#3591 behavior) would still
      // let this next tick fire one MORE attempt before noticing -- the
      // pre-attempt gate must stop it from firing at all.
      const realSetTimeout = launchBootstrap._internal.setTimeout;
      launchBootstrap._internal.setTimeout = (fn, ms) => {
        clockMs += launchBootstrap.RETRY_CEILING_MS;
        return realSetTimeout(fn, ms);
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'exhausted');
      // Only bootstrap()'s own first attempt ever fired -- the retry loop's
      // very first tick found the ceiling already expired and settled
      // without calling fire() a second time.
      assert.equal(fires.length, 1);
      assert.equal(launchBootstrap._retryState.get(SEQUENCE_ID).attempts, 1);
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.outcome, 'exhausted');
    });

    it('exhausts BEFORE firing another attempt when controlCheck ITSELF is the slow step that pushes the clock past the ceiling (PRR-A, #3591 R2)', async () => {
      // The pre-controlCheck ceiling check alone cannot see time controlCheck
      // spends -- only a SECOND check placed after controlCheck (and still
      // before _attempt fires) can catch a slow controlCheck specifically.
      launchBootstrap._internal.controlCheck = (pid) => {
        clockMs += launchBootstrap.RETRY_CEILING_MS;
        return pid === 7 ? null : controlRefusal; // no refusal -- just slow
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'exhausted');
      // Only bootstrap()'s own first attempt ever fired -- the retry loop's
      // first tick passed the pre-controlCheck gate (clock not yet advanced),
      // called the now-slow controlCheck, and the post-controlCheck gate
      // caught the now-expired ceiling before _attempt could fire again.
      assert.equal(fires.length, 1);
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.outcome, 'exhausted');
    });

    it('exhausts BEFORE firing another attempt when firesForSession (attempt-number derivation) is the slow step that pushes the clock past the ceiling (PRR-A, #3591 R3)', async () => {
      // _nextAttemptNumber reads durable fire rows via firesForSession --
      // real wall-clock time, same as controlCheck. Only a check placed
      // AFTER that read (and still before _attempt fires) can catch it.
      // firesForSession is also called earlier in the same tick by
      // _hasMootingFire -- advance the clock only on the SECOND call (the
      // one from _nextAttemptNumber), so this isolates that specific read
      // rather than tripping an earlier, already-covered check instead.
      let firesForSessionCalls = 0;
      launchBootstrap._internal.firesForSession = () => {
        firesForSessionCalls += 1;
        if (firesForSessionCalls === 2) clockMs += launchBootstrap.RETRY_CEILING_MS;
        return fireRows;
      };
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const final = await launchBootstrap._retryState.get(SEQUENCE_ID).done;
      assert.equal(final, 'exhausted');
      // Only bootstrap()'s own first attempt ever fired -- the retry loop's
      // first tick passed both earlier gates (clock not yet advanced),
      // derived the attempt number via the now-slow firesForSession, and
      // the final pre-_attempt gate caught the now-expired ceiling.
      assert.equal(fires.length, 1);
      const retryActivity = activity.find((a) => a.eventType === 'launch.bootstrap-retry');
      assert.equal(retryActivity.detail.outcome, 'exhausted');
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

    it('a screen TangleClaw has not measured stops the recovery before any fire, and is logged once however often the monitor asks (#4269)', async () => {
      const asked = [];
      launchBootstrap._internal.launchGate = async (launch) => {
        asked.push(launch);
        return { answer: 'not-ready', unavailable: true, unmeasured: true, observation: 'x', remedy: null, whole: null };
      };
      for (let i = 0; i < 3; i++) {
        assert.equal(launchBootstrap.retryKickoff(42), 'retry-scheduled');
        const state = launchBootstrap._retryState.get(SEQUENCE_ID);
        assert.equal(await state.done, 'unmeasured');
        assert.equal(state.state, 'unmeasured');
      }
      assert.equal(fires.length, 0);
      assert.deepEqual(asked[0], { sessionId: 42, sequenceId: SEQUENCE_ID, engineId: 'codex', windowMs: 0 }, 'one look, not a whole window');
      assert.equal(asked.length, 3, 'the gate is asked again each time, so a pane that has become ready is seen');
      assert.deepEqual(activity.map((a) => [a.eventType, a.detail.outcome]), [['launch.bootstrap-retry', 'unmeasured']]);
      assert.equal(typeof launchBootstrap.RETRY_OUTCOME_MEANINGS.unmeasured, 'string');

      launchBootstrap._internal.launchGate = async () => ({ answer: 'ready' });
      answer = () => ({ status: 200, body: { fire: { id: 9, outcome: 'accepted', reasonCode: null } } });
      launchBootstrap.retryKickoff(42);
      assert.equal(await launchBootstrap._retryState.get(SEQUENCE_ID).done, 'succeeded', 'and is then started');
    });

    it('any other gate answer, a gate that throws or a session that is gone included, leaves the recovery its attempts (#4269)', async () => {
      const gates = [
        async () => ({ answer: 'not-ready', unavailable: true, observation: 'x' }),
        async () => ({ answer: 'unknown', unavailable: true, observation: 'x' }),
        async () => null,
        async () => { throw new Error('boom'); }
      ];
      for (const gate of gates) {
        launchBootstrap.reset();
        fires = [];
        fireRows = [];
        launchBootstrap._internal.launchGate = gate;
        launchBootstrap.retryKickoff(42);
        assert.equal(await launchBootstrap._retryState.get(SEQUENCE_ID).done, 'exhausted');
        assert.equal(fires.length, launchBootstrap.RETRY_ATTEMPT_CAP);
      }
      launchBootstrap.reset();
      fires = [];
      launchBootstrap._internal.getSession = () => null;
      launchBootstrap._internal.launchGate = async () => { throw new Error('must not be asked without a session'); };
      launchBootstrap.retryKickoff(42);
      assert.equal(await launchBootstrap._retryState.get(SEQUENCE_ID).done, 'exhausted');
    });

    it('a launch whose own gate said "unmeasured" arms no retry (#4269)', async () => {
      launchBootstrap._internal.launchGate = async () => ({ answer: 'not-ready', unavailable: true, unmeasured: true, observation: 'x', remedy: null, whole: null });
      assert.equal(await launchBootstrap.bootstrap({ ...NATIVE }), 'not-sent');
      assert.equal(launchBootstrap._retryState.has(SEQUENCE_ID), false);
      assert.equal(fires.length, 1, 'the one audited attempt, which carries the reason');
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

    // #1876: a stateful per-key map's own tests covering state A and state B
    // each in isolation can both pass while the A-to-B TRANSITION on the
    // SAME key is broken -- this drives one sequence's entry from a genuine,
    // settled terminal state back to a fresh 'retrying' arming, on the
    // identical `_retryState` map key, and checks the transition itself,
    // never just the two states separately (Critic finding R-4, #3589).
    it('a sequence that settled EXHAUSTED can be re-armed later: a fresh attempt count, a genuinely new done promise, and durable eligibility rechecked from where the durable fire rows left off', async () => {
      const outcome = await launchBootstrap.bootstrap({ ...NATIVE });
      assert.equal(outcome, 'retry-scheduled');
      const settledState = launchBootstrap._retryState.get(SEQUENCE_ID);
      const settledDone = settledState.done;
      assert.equal(await settledDone, 'exhausted');
      assert.equal(settledState.state, 'exhausted');
      assert.ok(settledState.attempts > launchBootstrap.RETRY_ATTEMPT_CAP);
      const firesAfterFirstRun = fires.length;

      // Re-arm for the SAME sequence id. `_armRetry`'s own
      // `existing.state === 'retrying'` guard must not block this -- the
      // prior entry is settled, not retrying -- and `retryKickoff`
      // re-validates everything (mooting fire, control gate) freshly before
      // arming, never trusting the settled entry's own stale state.
      answer = () => ({ status: 200, body: { fire: { id: 99, outcome: 'accepted', reasonCode: null } } });
      const code = launchBootstrap.retryKickoff(42);
      assert.equal(code, 'retry-scheduled');

      const reArmedState = launchBootstrap._retryState.get(SEQUENCE_ID);
      assert.equal(reArmedState.state, 'retrying');
      assert.equal(reArmedState.attempts, 1, 'a fresh arming starts its own attempt count over, not continuing the settled run\'s count');
      assert.notEqual(reArmedState.done, settledDone, 'a genuinely new done promise, not the settled run\'s own');

      assert.equal(await reArmedState.done, 'succeeded');
      // Durable eligibility rechecked, not cached: the fire attempted by
      // THIS second arming continues the idempotency-key attempt sequence
      // from the durable fire rows the FIRST run already left behind
      // (RETRY_ATTEMPT_CAP + 1 = 11 of them), rather than restarting at
      // attempt 1's key.
      assert.equal(fires.length, firesAfterFirstRun + 1);
      assert.equal(fires[fires.length - 1].idempotencyKey, `launch-${SEQUENCE_ID}-r3-a${firesAfterFirstRun + 1}`);
    });
  });

  describe('_retryState memory bound (#3581, Critic R-1)', () => {
    it('prunes the oldest SETTLED entries once the map exceeds RETRY_STATE_MEMORY, never evicting a live retrying one-flight entry', async () => {
      // Fill the map past its cap with settled (exhausted) entries for
      // OTHER sequences, each via its own bootstrap() call on a distinct
      // sessionId/sequenceId pair.
      const over = launchBootstrap.RETRY_STATE_MEMORY + 5;
      launchBootstrap._internal.getSequence = (sid) => ({ id: sid, sessionId: sid, projectId: 7, cursor: 0 });
      for (let i = 1; i <= over; i++) {
        const outcome = await launchBootstrap.bootstrap({ ...NATIVE, sessionId: i });
        assert.equal(outcome, 'retry-scheduled');
        await launchBootstrap._retryState.get(i).done;
      }
      assert.ok(launchBootstrap._retryState.size <= launchBootstrap.RETRY_STATE_MEMORY,
        `expected pruning to hold the map at or under the cap, got ${launchBootstrap._retryState.size}`);
      // The earliest entries are the ones pruned (oldest-first, matching
      // _fired's own FIFO eviction) -- the most recent ones survive.
      assert.equal(launchBootstrap._retryState.has(1), false);
      assert.equal(launchBootstrap._retryState.has(over), true);
    });

    it('never evicts a live retrying entry even while the map is over its cap -- temporary overflow, not a dropped lock', async () => {
      launchBootstrap._internal.getSequence = (sid) => ({ id: sid, sessionId: sid, projectId: 7, cursor: 0 });
      // One sequence's retry is armed and deliberately never allowed to
      // settle (its own `setTimeout` is swapped out for a real no-op so its
      // tick never fires), then every slot in RETRY_STATE_MEMORY is filled
      // with OTHER settled entries -- if pruning ever touched the live one,
      // `_retryState.has(firstSessionId)` would read false.
      const realSetTimeout = launchBootstrap._internal.setTimeout;
      launchBootstrap._internal.setTimeout = () => ({});
      const firstOutcome = await launchBootstrap.bootstrap({ ...NATIVE, sessionId: 1 });
      assert.equal(firstOutcome, 'retry-scheduled');
      assert.equal(launchBootstrap._retryState.get(1).state, 'retrying');
      launchBootstrap._internal.setTimeout = realSetTimeout;

      for (let i = 2; i <= launchBootstrap.RETRY_STATE_MEMORY + 5; i++) {
        const outcome = await launchBootstrap.bootstrap({ ...NATIVE, sessionId: i });
        assert.equal(outcome, 'retry-scheduled');
        await launchBootstrap._retryState.get(i).done;
      }
      assert.equal(launchBootstrap._retryState.get(1).state, 'retrying', 'the live one-flight entry must never be pruned');
      // Leave this deliberately un-drained entry armed with a real no-op
      // scheduler (already restored above) so nothing fires after this
      // test ends; nothing further is awaited on it.
    });
  });
});

/*
 * The recovery of a launch that is still unread past its window (#4317). The
 * unready monitor asks for it at every tick, for as long as the session is open;
 * one launch whose status row was not known got 59 rounds of retries that way.
 */
describe('recoverUnready: looks that write nothing, and one fire when the session is ready (#4317)', () => {
  const TICK_MS = 15_000;
  /** What asking the gate takes: two reads of the pane, a second apart. */
  const READ_MS = 1200;
  /** How late every other tick of the monitor comes. */
  const LATE_MS = 40;
  const NOT_READY = Object.freeze({ answer: 'not-ready', unavailable: false, observation: 'the pane was not seen at an empty composer: the composer holds typed text', remedy: 'Press Fire startup prompt.', whole: null });
  const UNREADABLE = Object.freeze({ answer: 'unknown', unavailable: true, observation: 'the pane could not be read', remedy: null, whole: null });
  const SIGNED_OUT = Object.freeze({ reasonCode: 'auth_required', reason: 'Codex is signed out' });
  const SENT = Object.freeze({ status: 200, body: { fire: { id: 900, outcome: 'accepted', reasonCode: null } } });
  let rows;
  let sent;
  let activity;
  let gate;
  let blocker;
  let sequenceRow;
  let refusal;
  let clockMs;
  let late;
  let onSend;

  beforeEach(() => {
    Object.assign(launchBootstrap._internal, REAL);
    launchBootstrap.reset();
    rows = [];
    sent = 0;
    activity = [];
    gate = NOT_READY;
    blocker = null;
    sequenceRow = { id: SEQUENCE_ID, sessionId: 42, projectId: 7, cursor: 0, readyAt: null };
    refusal = null;
    clockMs = 1_700_000_000_000;
    late = false;
    onSend = () => SENT;
    Object.assign(launchBootstrap._internal, {
      getSequence: () => (sequenceRow ? { ...sequenceRow } : null),
      getSession: (sid) => ({ id: sid, engineId: 'codex' }),
      getProject: () => ({ id: 7, name: 'TangleClaw-Builder1' }),
      currentPrompt: () => ({ revision: 3 }),
      launchGate: async () => { clockMs += READ_MS; return gate; },
      sendBlocker: async () => blocker,
      controlCheck: () => refusal,
      logActivity: (entry) => activity.push(entry),
      activeFire: () => rows.find((r) => r.outcome === 'accepted') || null,
      firesForSession: () => rows,
      now: () => clockMs,
      setTimeout: (fn) => { setImmediate(fn); return {}; },
      // The fire service, as far as the recovery sees it: a gate that says no is
      // recorded and nothing is sent; anything else is a send, answered by the test.
      fire: async (input) => {
        const blocked = input.paneGate && input.paneGate.ready === false;
        if (!blocked) sent += 1;
        const result = blocked
          ? { status: 409, body: { code: 'STARTUP_FIRE_BLOCKED', fire: { id: rows.length + 1, outcome: 'blocked', reasonCode: input.paneGate.reasonCode || 'pane_not_ready' } } }
          : onSend(input);
        const fire = result.body.fire;
        rows = [{ sequenceId: input.sequenceId, callerKind: 'launch', idempotencyKey: input.idempotencyKey, outcome: fire.outcome, reasonCode: fire.reasonCode, reason: blocked ? input.paneGate.whole : fire.reason }, ...rows];
        return result;
      }
    });
  });

  afterEach(() => {
    Object.assign(launchBootstrap._internal, REAL);
    launchBootstrap.reset();
  });

  /**
   * One tick of the monitor, waited for to its end, a retry loop it armed included.
   * The clock runs on while the gate is asked, and the next tick comes on the
   * monitor's own beat, however long that took. Every other tick is a little late,
   * as a timer's are, so the one after it follows sooner than 15 seconds.
   * @returns {Promise<string>} What the call answered the monitor.
   */
  async function tick() {
    const began = clockMs;
    const code = launchBootstrap.recoverUnready(42);
    const look = launchBootstrap._looks.get(SEQUENCE_ID);
    if (look && look.done) await look.done;
    const retry = launchBootstrap._retryState.get(SEQUENCE_ID);
    if (retry) await retry.done;
    clockMs = began + TICK_MS + (late ? LATE_MS : -LATE_MS);
    late = !late;
    return code;
  }

  /**
   * Ticks for a stretch of time.
   * @param {number} minutes - How long.
   * @returns {Promise<string[]>} What each call answered.
   */
  async function wait(minutes) {
    const codes = [];
    for (let i = 0; i < (minutes * 60_000) / TICK_MS; i++) codes.push(await tick());
    return codes;
  }

  it('an hour of not ready is one fire row, one activity entry and no send, and says what goes on', async () => {
    const codes = await wait(60);
    assert.equal(rows.length, 1);
    assert.equal(sent, 0);
    assert.deepEqual(activity.map((a) => [a.eventType, a.detail.outcome, a.detail.reasonCode]), [['launch.bootstrap-retry', 'waiting', 'pane_not_ready']]);
    assert.equal(rows[0].reason, 'TangleClaw has not sent the start text: the pane was not seen at an empty composer: the composer holds typed text. '
      + 'It goes on looking, about once a minute, and sends the text when the session is ready. Press Fire startup prompt.');
    const looks = codes.map((c, i) => (c === 'look-scheduled' ? i * 15 : null)).filter((s) => s !== null);
    assert.deepEqual(looks.slice(0, 4), [0, 15, 75, 135], 'seconds after the first: soon once, then once a minute');
    assert.ok(codes.every((c) => ['look-scheduled', 'look-waiting'].includes(c)));
    for (const code of new Set(codes)) assert.equal(typeof launchBootstrap.OUTCOME_MEANINGS[code], 'string', code);
  });

  it('a session that becomes ready after 20 minutes is sent to exactly once', async () => {
    await wait(20);
    gate = { answer: 'ready' };
    const codes = await wait(20);
    assert.equal(sent, 1);
    assert.ok(codes.includes('already-fired'));
    assert.deepEqual(rows.map((r) => r.outcome), ['accepted', 'blocked']);
    assert.match(rows[0].idempotencyKey, /^launch-100-r3-look-a2$/);
    assert.deepEqual(activity.map((a) => a.detail.outcome), ['waiting', 'succeeded']);
  });

  it('a restart of the server in between neither says it again nor sends twice', async () => {
    await wait(10);
    launchBootstrap.reset();
    await wait(10);
    assert.equal(rows.length, 1);
    gate = { answer: 'ready' };
    await wait(2);
    launchBootstrap.reset();
    await wait(5);
    assert.equal(sent, 1);
  });

  it('a HOLD or STOP sends nothing, before a look and while one is under way, and the send follows the release', async () => {
    gate = { answer: 'ready' };
    for (const code of ['CONTROL_HELD', 'CONTROL_STOPPED', 'CONTROL_STATE_UNAVAILABLE']) {
      refusal = { code, status: 423 };
      assert.equal(await tick(), 'control-refused', code);
    }
    refusal = null;
    launchBootstrap._internal.sendBlocker = async () => { refusal = { code: 'CONTROL_HELD', status: 423 }; return null; };
    assert.equal(await tick(), 'look-scheduled');
    assert.deepEqual([sent, rows.length], [0, 0], 'the hold came after the look began');
    refusal = null;
    launchBootstrap._internal.sendBlocker = async () => null;
    await wait(2);
    assert.equal(sent, 1);
  });

  it('a launch that was read, fired at or replaced while it was looked at is left alone', async () => {
    const changes = [
      () => { sequenceRow.cursor = 1; }, () => { sequenceRow.readyAt = 'now'; }, () => { sequenceRow.id += 1; }, () => { sequenceRow = null; },
      () => { rows = [{ sequenceId: SEQUENCE_ID, callerKind: 'operator', idempotencyKey: 'by-hand-1', outcome: 'accepted' }]; }
    ];
    for (const change of changes) {
      for (const answer of [{ answer: 'ready' }, NOT_READY, UNREADABLE]) {
        launchBootstrap.reset();
        rows = [];
        sequenceRow = { id: SEQUENCE_ID, sessionId: 42, projectId: 7, cursor: 0, readyAt: null };
        launchBootstrap._internal.launchGate = async () => { change(); return answer; };
        await tick();
        assert.equal(sent, 0);
        assert.equal(rows.filter((r) => r.callerKind === 'launch').length, 0, `${change} ${answer.answer}`);
      }
    }
  });

  it('what would refuse the fire is said once by its own name, again when it changes, and the send comes when it clears', async () => {
    gate = { answer: 'ready' };
    blocker = { reasonCode: 'quota_exhausted', reason: 'the usage window is exhausted, it resets in 55 minutes' };
    await wait(5);
    blocker = { reasonCode: 'quota_exhausted', reason: 'the usage window is exhausted, it resets in 9 minutes' };
    await wait(5);
    assert.equal(rows.length, 1, 'a time that runs down is not another reason');
    blocker = SIGNED_OUT;
    await wait(5);
    assert.deepEqual(rows.map((r) => r.reasonCode), ['auth_required', 'quota_exhausted']);
    assert.match(rows[0].reason, /^TangleClaw has not sent the start text: Codex is signed out\. It goes on looking.*Once this is cleared, Fire startup prompt sends it at once\.$/);
    assert.equal(sent, 0);
    blocker = null;
    await wait(2);
    assert.equal(sent, 1);
  });

  it('the newest row names the reason there is now, and reasons that take turns end after a bounded number of rows', async () => {
    gate = { answer: 'ready' };
    for (const next of [SIGNED_OUT, { reasonCode: 'trust_required', reason: 'the folder is not trusted' }, SIGNED_OUT]) {
      blocker = next;
      await wait(2);
      assert.equal(rows[0].reasonCode, next.reasonCode);
    }
    assert.equal(rows.length, 3);
    for (let i = 0; i < 30; i++) {
      blocker = i % 2 ? SIGNED_OUT : { reasonCode: 'trust_required', reason: 'the folder is not trusted' };
      await wait(1);
    }
    assert.equal(rows.length, launchBootstrap.WAITING_ROW_LIMIT);
    blocker = null;
    await wait(2);
    assert.equal(sent, 1, 'the looking went on');
  });

  it('a session that cannot be read at all gets three retry loops, a restart included, then one row and the looks', async () => {
    gate = UNREADABLE;
    onSend = () => paneNotReadyAnswer(1);
    await wait(3);
    launchBootstrap.reset();
    await wait(60);
    const loops = new Set(rows.map((r) => /-(m\d+)-a\d+$/.exec(r.idempotencyKey)).filter(Boolean).map((m) => m[1]));
    assert.deepEqual([...loops].sort(), ['m1', 'm2', 'm3']);
    assert.equal(loops.size, launchBootstrap.BLIND_LOOP_LIMIT);
    assert.ok(sent <= launchBootstrap.BLIND_LOOP_LIMIT * launchBootstrap.RETRY_ATTEMPT_CAP);
    assert.match(rows[0].reason, /^TangleClaw has not sent the start text: the pane could not be read\. It goes on looking/);
    assert.equal(rows.filter((r) => /-waiting-/.test(r.idempotencyKey)).length, 1);
    const before = sent;
    gate = { answer: 'ready' };
    onSend = () => SENT;
    await wait(2);
    assert.equal(sent, before + 1);
  });

  it('fires refused after a ready look end after three in a row, and the row no longer promises another', async () => {
    gate = { answer: 'ready' };
    onSend = () => ({ status: 409, body: { code: 'STARTUP_FIRE_BLOCKED', fire: { id: 5, outcome: 'blocked', reasonCode: 'pane_not_ready', reason: 'the pane changed' } } });
    await wait(60);
    assert.equal(sent, launchBootstrap.READY_ATTEMPT_LIMIT);
    assert.equal(rows.length, launchBootstrap.READY_ATTEMPT_LIMIT + 1);
    assert.match(rows[0].reason, /the pane changed\. It has tried several times in a row and tries again only after the session has changed\. Once this is cleared, Fire startup prompt sends it at once\.$/);
  });

  /**
   * A fire of this launch whose turn a person stopped in the pane.
   * @param {string} idempotencyKey - Which fire: the launch's first, one after a look, or one by hand.
   * @returns {object}
   */
  const stoppedFire = (idempotencyKey) => ({ sequenceId: SEQUENCE_ID, idempotencyKey, outcome: 'interrupted', reasonCode: 'turn_interrupted', reason: 'stopped' });
  const FIRES = ['launch-100-r3', 'launch-100-r3-look-a2', 'by-hand-1'];
  const STOPPED_ROW = 'The start text was stopped in the pane, so TangleClaw does not send it again. Fire startup prompt sends it.';

  it('a turn that a person stopped ends the sending at once, whoever fired it: an hour of ready is no send and one row', async () => {
    gate = { answer: 'ready' };
    for (const key of FIRES) {
      launchBootstrap.reset();
      sent = 0;
      activity = [];
      rows = [stoppedFire(key)];
      await wait(60);
      assert.equal(sent, 0, key);
      assert.equal(rows.length, 2, key);
      assert.deepEqual([rows[0].outcome, rows[0].reasonCode, rows[0].reason], ['blocked', 'turn_interrupted', STOPPED_ROW]);
      assert.deepEqual(activity.map((a) => a.detail.outcome), ['stopped']);
    }
    rows = [{ ...stoppedFire('launch-99-r3'), sequenceId: SEQUENCE_ID - 1 }];
    await wait(2);
    assert.equal(sent, 1, 'a turn stopped in an earlier launch of the session says nothing about this one');
  });

  it('neither a session that was busy in between nor a restart of the server lifts that', async () => {
    for (const key of FIRES) {
      launchBootstrap.reset();
      sent = 0;
      rows = [stoppedFire(key)];
      for (let i = 0; i < 6; i++) {
        gate = i % 2 ? { answer: 'ready' } : NOT_READY;
        await wait(5);
        if (i === 3) launchBootstrap.reset();
      }
      assert.equal(sent, 0, key);
      assert.deepEqual(rows.map((r) => r.reason), [STOPPED_ROW, 'stopped'], key);
    }
    // Stopped after the recovery had said that it was waiting: a not-ready look is the newest row then.
    launchBootstrap.reset();
    rows = [];
    gate = NOT_READY;
    await wait(5);
    rows = [rows[0], stoppedFire('launch-100-r3-look-a1')];
    gate = { answer: 'ready' };
    await wait(10);
    assert.equal(sent, 0);
    assert.equal(rows[0].reason, STOPPED_ROW);
  });

  it('a turn stopped while a look or a retry round is under way sends nothing either', async () => {
    launchBootstrap._internal.sendBlocker = async () => { if (rows.length === 0) rows = [stoppedFire('by-hand-1')]; return null; };
    gate = { answer: 'ready' };
    assert.equal(await tick(), 'look-scheduled');
    assert.deepEqual([sent, rows.length], [0, 1]);
    await wait(2);
    assert.deepEqual([sent, rows.length, rows[0].reason], [0, 2, STOPPED_ROW]);

    launchBootstrap.reset();
    activity = [];
    rows = [];
    gate = UNREADABLE;
    launchBootstrap._internal.setTimeout = (fn) => { if (rows.length === 0) rows = [stoppedFire('by-hand-1')]; setImmediate(fn); return {}; };
    await tick();
    assert.equal(sent, 0);
    assert.deepEqual(activity.map((a) => a.detail.outcome), ['stopped'], 'the round ended without an attempt');
  });

  it('only a person sends it again: a retry they ask for goes out, and the recovery stays out of it', async () => {
    gate = { answer: 'ready' };
    rows = [stoppedFire('launch-100-r3')];
    await wait(5);
    assert.equal(sent, 0);
    onSend = () => ({ status: 202, body: { fire: { id: 9, outcome: 'interrupted', reasonCode: 'turn_interrupted', reason: 'stopped' } } });
    assert.equal(launchBootstrap.retryKickoff(42), 'retry-scheduled');
    await launchBootstrap._retryState.get(SEQUENCE_ID).done;
    assert.equal(sent, 1);
    await wait(30);
    assert.equal(sent, 1);
  });

  it('every other way a send can end without starting the session counts towards the three', async () => {
    gate = { answer: 'ready' };
    // Each outcome that leaves a launch free for another fire, and one nobody has declared yet: no list decides what counts.
    for (const outcome of ['blocked', 'failed', 'unsupported', 'denied', 'a-later-outcome']) {
      launchBootstrap.reset();
      rows = [];
      sent = 0;
      onSend = () => ({ status: 202, body: { fire: { id: 5, outcome, reasonCode: 'turn_failed', reason: `it ended ${outcome}` } } });
      await wait(60);
      assert.equal(sent, launchBootstrap.READY_ATTEMPT_LIMIT, outcome);
      assert.equal(rows.length, launchBootstrap.READY_ATTEMPT_LIMIT + 1, outcome);
      assert.ok(rows[0].reason.includes(`it ended ${outcome}. It has tried several times in a row`), rows[0].reason);
    }
  });

  it('a look that found the session not ready in between starts that count again, after a restart too, and the whole stays bounded', async () => {
    const refusedOnce = () => ({ status: 409, body: { code: 'STARTUP_FIRE_BLOCKED', fire: { id: 5, outcome: 'blocked', reasonCode: 'pane_not_ready', reason: 'the pane changed' } } });
    gate = { answer: 'ready' };
    onSend = refusedOnce;
    await wait(10);
    assert.equal(sent, 3);
    gate = NOT_READY;
    await wait(2);
    launchBootstrap.reset();
    gate = { answer: 'ready' };
    await wait(10);
    assert.equal(sent, 6);
    onSend = () => SENT;
    gate = NOT_READY;
    await wait(2);
    gate = { answer: 'ready' };
    await wait(2);
    assert.deepEqual([sent, rows[0].outcome], [7, 'accepted']);

    rows = [];
    sent = 0;
    onSend = refusedOnce;
    for (let i = 0; i < 60; i++) {
      gate = i % 2 ? { answer: 'ready' } : NOT_READY;
      await wait(4);
    }
    assert.equal(rows.filter((r) => /-waiting-/.test(r.idempotencyKey)).length, launchBootstrap.WAITING_ROW_LIMIT);
    assert.ok(sent <= launchBootstrap.READY_ATTEMPT_LIMIT * (launchBootstrap.WAITING_ROW_LIMIT + 1), String(sent));
  });

  it('a person who asks for a retry gets one whatever the recovery has used up', async () => {
    gate = UNREADABLE;
    onSend = () => paneNotReadyAnswer(1);
    await wait(10);
    const before = sent;
    onSend = () => SENT;
    assert.equal(launchBootstrap.retryKickoff(42), 'retry-scheduled');
    assert.equal(await launchBootstrap._retryState.get(SEQUENCE_ID).done, 'succeeded');
    assert.equal(sent, before + 1);
    clockMs += 60_000;
    assert.equal(launchBootstrap.recoverUnready(42), 'already-fired');
  });

  it('a second call while a look is under way starts no other', async () => {
    let release;
    let asked = 0;
    launchBootstrap._internal.launchGate = () => { asked += 1; return new Promise((resolve) => { release = () => resolve({ answer: 'ready' }); }); };
    assert.equal(launchBootstrap.recoverUnready(42), 'look-scheduled');
    assert.equal(launchBootstrap.recoverUnready(42), 'look-in-progress');
    const { done } = launchBootstrap._looks.get(SEQUENCE_ID);
    await new Promise((resolve) => { setImmediate(resolve); });
    release();
    assert.equal(await done, 'fired');
    assert.deepEqual([asked, sent], [1, 1]);
  });

  it('whole sentences at the end of a finding are kept for as long as its first words still fit', () => {
    const { _waitingText } = launchBootstrap;
    const max = launchBootstrap._internal.reasonMax();
    for (const gaveUp of [false, true]) {
      const around = _waitingText('', null, gaveUp).length;
      // What is left for the finding, less its first 40 characters and the full stop and space before the way out.
      const longest = max - around - 40 - 2;
      assert.ok(longest >= 250, `${longest}`);
      for (let length = 2; length <= longest; length++) {
        const wayOut = `D${'o'.repeat(length - 1)}`;
        const text = _waitingText(`The start ${'x'.repeat(600)}. ${wayOut}.`, null, gaveUp);
        assert.equal(text.length, max, `${length}`);
        assert.ok(text.includes(`… ${wayOut}. It `), `${length}: ${text}`);
        assert.ok(text.includes(': The start xxxxx'), `${length}: ${text}`);
      }
      const tooLong = _waitingText(`The start ${'x'.repeat(600)}. ${'o'.repeat(longest + 1)}`, null, gaveUp);
      assert.equal(tooLong.length, max);
      assert.ok(tooLong.includes(`: The start ${'x'.repeat(30)}`), 'a last sentence with no room leaves the start of the finding');
      const both = _waitingText(`${'x'.repeat(600)}. Do this first. Then do that`, null, gaveUp);
      assert.ok(both.includes('… Do this first. Then do that. It '), both);
    }
  });

  it('the longest finding is cut, never what the operator does about it', async () => {
    gate = { ...NOT_READY, observation: 'x'.repeat(900) };
    await tick();
    assert.equal(rows[0].reason.length, launchBootstrap._internal.reasonMax());
    assert.match(rows[0].reason, /…\. It goes on looking.*Press Fire startup prompt\.$/);

    // The refusal of a folder marked untrusted, as the live test drew it: its last sentence is the way out.
    // Every refusal, in the adapter's own words: test/startup-control-codex.test.js, "stays whole in the launch panel".
    gate = { answer: 'ready' };
    const folder = `/private/${'a-long-folder/'.repeat(8)}project`;
    blocker = {
      reasonCode: 'trust_required',
      reason: `Codex's config (read over the channel) has an entry for ${folder} that does not trust it. TangleClaw did not look for a dialog and does not claim one, `
        + 'and does not send into a folder Codex was told not to trust. To change that, set trust_level = "trusted" on that entry in Codex\'s config.toml; then Fire again.'
    };
    await wait(2);
    assert.equal(rows[0].reasonCode, 'trust_required');
    assert.equal(rows[0].reason.length, launchBootstrap._internal.reasonMax());
    assert.match(rows[0].reason, /has an entry for \/private\/a-long-folder\/.*… .* To change that, set trust_level = "trusted" on that entry in Codex's config\.toml; then Fire again\. It goes on looking/);
  });

  it('a session or project that is gone, and a store that cannot be read, are answered, not thrown', () => {
    launchBootstrap._internal.getProject = () => null;
    assert.equal(launchBootstrap.recoverUnready(42), 'session-gone');
    launchBootstrap._internal.getSequence = () => { throw new Error('locked'); };
    assert.equal(launchBootstrap.recoverUnready(42), 'session-gone');
  });
});
