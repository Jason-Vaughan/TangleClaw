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
