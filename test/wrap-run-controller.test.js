'use strict';

/*
 * `public/wrap-run-controller.js` — the pure state machine a session page
 * follows a wrap run through. Every transition that decides what the operator
 * sees is driven here directly; the effects it implies are executed against the
 * real session.js wiring in test/wrap-run-session-wiring.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const C = require('../public/wrap-run-controller');

const RUN = 'a'.repeat(32);
const NEXT = 'b'.repeat(32);
const BLOCKED = {
  ok: false,
  status: 'blocked',
  pipelineResult: {
    blockedAt: 'test',
    results: [
      { stepId: 'preflight', kind: 'preflight', status: 'done', output: { x: 1 }, blockers: [] },
      { stepId: 'test', kind: 'test', status: 'blocked', output: null, blockers: ['failed'] }
    ]
  }
};

/**
 * Fold a list of signals from the initial state.
 * @param {object[]} signals
 * @returns {object}
 */
function run(signals) {
  return signals.reduce((s, sig) => C.reduceWrapRun(s, sig), C.initialWrapRun());
}

/** @returns {object} A state holding a blocked report for RUN */
function settledBlocked() {
  return run([
    { type: 'start', retry: false },
    { type: 'accepted', runId: RUN },
    { type: 'event', runId: RUN, event: { type: 'run-done', result: BLOCKED } }
  ]);
}

describe('wrap-run controller — starting a wrap', () => {
  it('start → starting; a second start while busy changes nothing (same object)', () => {
    const starting = C.reduceWrapRun(C.initialWrapRun(), { type: 'start', retry: false });
    assert.equal(starting.phase, 'starting');
    assert.equal(C.reduceWrapRun(starting, { type: 'start', retry: false }), starting);
    const following = C.reduceWrapRun(starting, { type: 'accepted', runId: RUN });
    assert.equal(C.reduceWrapRun(following, { type: 'start', retry: true }), following,
      'a live run cannot be restarted from the page');
  });

  it('accepted follows the named run by stream, visibly, with no live view yet', () => {
    const s = run([{ type: 'start' }, { type: 'accepted', runId: RUN }]);
    assert.deepEqual(
      [s.phase, s.runId, s.transport, s.visible, s.live, s.retry],
      ['following', RUN, 'stream', true, null, false]
    );
  });

  it('accepted is ignored unless a POST is out, and without a run id', () => {
    const idle = C.initialWrapRun();
    assert.equal(C.reduceWrapRun(idle, { type: 'accepted', runId: RUN }), idle);
    const starting = C.reduceWrapRun(idle, { type: 'start' });
    assert.equal(C.reduceWrapRun(starting, { type: 'accepted' }), starting);
  });

  it('a refused first wrap is not shown in the drawer — its reason belongs to the modal', () => {
    const s = run([{ type: 'start' }, { type: 'refused', error: 'Incorrect password' }]);
    assert.equal(s.phase, 'refused');
    assert.equal(s.error, 'Incorrect password');
    assert.equal(s.visible, false);
    assert.equal(run([{ type: 'start' }, { type: 'refused' }]).error, 'Wrap failed.', 'never an empty reason');
  });
});

describe('wrap-run controller — following a run', () => {
  it('folds stream frames into the live view, and ignores frames from any other run', () => {
    let s = run([{ type: 'start' }, { type: 'accepted', runId: RUN }]);
    s = C.reduceWrapRun(s, { type: 'event', runId: RUN, event: { type: 'run-start', steps: [{ stepId: 'preflight', kind: 'preflight' }] } });
    s = C.reduceWrapRun(s, { type: 'event', runId: RUN, event: { type: 'step-start', stepId: 'preflight', kind: 'preflight' } });
    assert.equal(s.live.results[0].status, 'running');
    assert.equal(C.reduceWrapRun(s, { type: 'event', runId: NEXT, event: { type: 'step-done', stepId: 'preflight', status: 'done' } }), s);
  });

  it('run-done with a result settles, holding the result the drawer renders', () => {
    const s = settledBlocked();
    assert.equal(s.phase, 'settled');
    assert.equal(s.result, BLOCKED);
    assert.equal(s.transport, null);
    assert.equal(s.visible, true);
  });

  it('a stale run-done is stalled — the outcome is unknown, not failed', () => {
    const s = run([{ type: 'follow', runId: RUN }, { type: 'event', runId: RUN, event: { type: 'run-done', stale: true, result: null } }]);
    assert.equal(s.phase, 'stalled');
    assert.equal(s.result, null);
  });

  it('stream-lost switches to polling; a second loss changes nothing', () => {
    const s = run([{ type: 'follow', runId: RUN }, { type: 'stream-lost', runId: RUN }]);
    assert.equal(s.transport, 'poll');
    assert.equal(C.reduceWrapRun(s, { type: 'stream-lost', runId: RUN }), s);
  });

  it('follow picks up a run this page did not start, and is idempotent for the same run', () => {
    const s = run([{ type: 'follow', runId: RUN }]);
    assert.equal(s.phase, 'following');
    assert.equal(s.retry, false);
    assert.equal(C.reduceWrapRun(s, { type: 'follow', runId: RUN }), s);
    const moved = C.reduceWrapRun(settledBlocked(), { type: 'follow', runId: NEXT });
    assert.equal(moved.result, null, 'a different run does not inherit the previous report');
  });
});

describe('wrap-run controller — statusForRun (what a status payload says about one run)', () => {
  it('reads running, settled, stalled and lost for the followed run', () => {
    assert.equal(C.statusForRun({ runId: RUN, running: true, result: null }, RUN), 'running');
    assert.equal(C.statusForRun({ runId: RUN, running: false, result: BLOCKED }, RUN), 'settled');
    assert.equal(C.statusForRun({ runId: RUN, running: false, stale: true, result: null }, RUN), 'stalled');
    assert.equal(C.statusForRun({ runId: RUN, running: false, stale: false, result: null }, RUN), 'lost');
  });

  it('a run that went stale and then settled reports its real outcome', () => {
    assert.equal(C.statusForRun({ runId: RUN, running: false, stale: true, result: BLOCKED }, RUN), 'settled');
  });

  it('THE PIN: a payload naming another run is never read as this run\'s outcome', () => {
    // Keyed on runId, not on clocks: the status route reports whichever run the
    // project holds last, and a previous wrap's report must not render as this one's.
    assert.equal(C.statusForRun({ runId: NEXT, running: false, result: BLOCKED }, RUN), 'lost');
    assert.equal(C.statusForRun({ runId: null, running: false, result: null }, RUN), 'lost');
  });

  it('no payload is no answer', () => {
    assert.equal(C.statusForRun(null, RUN), 'unknown');
    assert.equal(C.statusForRun('nope', RUN), 'unknown');
  });

  it('status signals only move a run followed by poll or stream to its verdict', () => {
    const polling = run([{ type: 'follow', runId: RUN }, { type: 'stream-lost', runId: RUN }]);
    assert.equal(C.reduceWrapRun(polling, { type: 'status', runId: RUN, status: null }), polling, 'a failed poll is a blip');
    assert.equal(C.reduceWrapRun(polling, { type: 'status', runId: RUN, status: { runId: RUN, running: true } }), polling);
    assert.equal(C.reduceWrapRun(polling, { type: 'status', runId: RUN, status: { runId: RUN, running: false, result: BLOCKED } }).phase, 'settled');
    assert.equal(C.reduceWrapRun(polling, { type: 'status', runId: RUN, status: { runId: NEXT, running: true } }).phase, 'lost');
    assert.equal(C.reduceWrapRun(polling, { type: 'status', runId: RUN, status: { runId: RUN, stale: true } }).phase, 'stalled');
  });
});

describe('wrap-run controller — Retry (#1312)', () => {
  it('a Retry\'s accepted run starts from the previous steps, all pending, marked retry', () => {
    const s = run([
      { type: 'start' }, { type: 'accepted', runId: RUN },
      { type: 'event', runId: RUN, event: { type: 'run-done', result: BLOCKED } },
      { type: 'start', retry: true }
    ]);
    assert.equal(s.phase, 'starting');
    assert.equal(s.result, BLOCKED, 'the report stays until the server accepts the retry');
    const retrying = C.reduceWrapRun(s, { type: 'accepted', runId: NEXT });
    assert.equal(retrying.phase, 'following');
    assert.equal(retrying.runId, NEXT);
    assert.equal(retrying.retry, true);
    assert.deepEqual(retrying.live.results.map((r) => [r.stepId, r.status, r.output, r.blockers.length]),
      [['preflight', 'pending', null, 0], ['test', 'pending', null, 0]],
      'no verdict, no output and no blocker survives into the new run');
    assert.equal(retrying.live.blockedAt, null);
    assert.equal(retrying.live.started, false, 'nothing claims to be running before the server says so');
  });

  it('the new run\'s run-start replaces the seeded rows, and its result ends retry mode', () => {
    let s = C.reduceWrapRun(C.reduceWrapRun(settledBlocked(), { type: 'start', retry: true }), { type: 'accepted', runId: NEXT });
    s = C.reduceWrapRun(s, { type: 'event', runId: NEXT, event: { type: 'run-start', steps: [{ stepId: 'commit', kind: 'commit' }] } });
    assert.deepEqual(s.live.results.map((r) => r.stepId), ['commit']);
    s = C.reduceWrapRun(s, { type: 'event', runId: NEXT, event: { type: 'run-done', result: { ok: true, pipelineResult: { results: [] } } } });
    assert.equal(s.phase, 'settled');
    assert.equal(s.retry, false);
  });

  it('a refused Retry stays visible on the report it retried, and can be retried again', () => {
    const refused = run([
      { type: 'start' }, { type: 'accepted', runId: RUN },
      { type: 'event', runId: RUN, event: { type: 'run-done', result: BLOCKED } },
      { type: 'start', retry: true }, { type: 'refused', error: 'nope' }
    ]);
    assert.equal(refused.phase, 'refused');
    assert.equal(refused.visible, true);
    assert.equal(refused.result, BLOCKED);
    const again = C.reduceWrapRun(C.reduceWrapRun(refused, { type: 'start', retry: true }), { type: 'accepted', runId: NEXT });
    assert.equal(again.live.results.length, 2, 'the seed still comes from the report on screen');
  });

  it('retrySeed returns null when there is nothing to seed from', () => {
    assert.equal(C.retrySeed(null), null);
    assert.equal(C.retrySeed({ ok: false, error: 'threw' }), null);
  });
});

describe('wrap-run controller — closing the drawer', () => {
  it('hiding a live run keeps following it', () => {
    const s = C.reduceWrapRun(run([{ type: 'follow', runId: RUN }]), { type: 'hide' });
    assert.equal(s.phase, 'following');
    assert.equal(s.visible, false);
    assert.equal(s.transport, 'stream');
  });

  it('closing the drawer while a Retry POST is out still follows the run it starts', () => {
    const starting = C.reduceWrapRun(settledBlocked(), { type: 'start', retry: true });
    const hidden = C.reduceWrapRun(starting, { type: 'hide' });
    assert.equal(hidden.phase, 'starting', 'the POST is still out; nothing is let go');
    assert.equal(hidden.visible, false);
    const followed = C.reduceWrapRun(hidden, { type: 'accepted', runId: NEXT });
    assert.equal(followed.phase, 'following');
    assert.equal(followed.runId, NEXT);
    const refused = C.reduceWrapRun(hidden, { type: 'refused', error: 'nope' });
    assert.equal(refused.visible, false, 'a refusal does not re-open a drawer the operator closed');
  });

  it('the report of a hidden live run re-opens the drawer', () => {
    let s = C.reduceWrapRun(run([{ type: 'follow', runId: RUN }]), { type: 'hide' });
    s = C.reduceWrapRun(s, { type: 'event', runId: RUN, event: { type: 'run-done', result: BLOCKED } });
    assert.equal(s.visible, true);
  });

  // The drawer's Close/Cancel/Done became `dismiss` when the drawer became a
  // popover the operator toggles (#1312): the finished-run contract moved with it.
  it('dismissing a finished run returns to idle; dismissing or hiding nothing changes nothing', () => {
    assert.deepEqual(C.reduceWrapRun(settledBlocked(), { type: 'dismiss' }), C.initialWrapRun());
    const idle = C.initialWrapRun();
    assert.equal(C.reduceWrapRun(idle, { type: 'hide' }), idle);
    assert.equal(C.reduceWrapRun(idle, { type: 'dismiss' }), idle);
  });

  it('dismissing a live run or an outstanding Retry keeps following it, hidden', () => {
    const live = C.reduceWrapRun(run([{ type: 'follow', runId: RUN }]), { type: 'dismiss' });
    assert.equal(live.phase, 'following');
    assert.equal(live.visible, false);
    const starting = C.reduceWrapRun(C.reduceWrapRun(settledBlocked(), { type: 'start', retry: true }), { type: 'dismiss' });
    assert.equal(starting.phase, 'starting');
    assert.equal(C.reduceWrapRun(starting, { type: 'accepted', runId: NEXT }).runId, NEXT);
  });

  it('toggling a finished run\'s popover closed keeps its report, and show re-opens it (#1312)', () => {
    const settled = settledBlocked();
    const hidden = C.reduceWrapRun(settled, { type: 'hide' });
    assert.equal(hidden.phase, 'settled');
    assert.equal(hidden.visible, false);
    assert.deepEqual(hidden.result, settled.result, 'the blocked report survives the operator reading the terminal');
    const shown = C.reduceWrapRun(hidden, { type: 'show' });
    assert.equal(shown.visible, true);
    assert.equal(C.reduceWrapRun(shown, { type: 'show' }), shown, 'showing a visible popover changes nothing');
  });

  it('show does nothing with no run, or for a refused first wrap with no report', () => {
    const idle = C.initialWrapRun();
    assert.equal(C.reduceWrapRun(idle, { type: 'show' }), idle);
    let refused = C.reduceWrapRun(idle, { type: 'start', retry: false });
    refused = C.reduceWrapRun(refused, { type: 'refused', error: 'no session' });
    assert.equal(refused.visible, false);
    assert.equal(C.reduceWrapRun(refused, { type: 'show' }), refused);
  });
});

describe('wrap-run controller — handback (#1312)', () => {
  const HB = { handbackId: 'h1', stepId: 'changelog-update', state: 'working', completedVia: null, completionNote: null, error: null, startedAt: 1, finishedAt: null };

  it('records the handback of the settled run it was sent for', () => {
    const s = C.reduceWrapRun(settledBlocked(), { type: 'handback', runId: RUN, handback: HB });
    assert.deepEqual(s.handback, HB);
    const ready = C.reduceWrapRun(s, { type: 'handback', runId: RUN, handback: { ...HB, state: 'ready', completedVia: 'marker' } });
    assert.equal(ready.handback.state, 'ready');
    assert.equal(C.reduceWrapRun(ready, { type: 'handback', runId: RUN, handback: null }).handback, null);
  });

  it('ignores a handback for another run, a run not settled, or a malformed one', () => {
    const settled = settledBlocked();
    assert.equal(C.reduceWrapRun(settled, { type: 'handback', runId: NEXT, handback: HB }), settled);
    assert.equal(C.reduceWrapRun(settled, { type: 'handback', runId: RUN, handback: { state: 5 } }), settled);
    const following = run([{ type: 'follow', runId: RUN }]);
    assert.equal(C.reduceWrapRun(following, { type: 'handback', runId: RUN, handback: HB }), following);
  });

  it('a Retry\'s new run starts with no handback', () => {
    let s = C.reduceWrapRun(settledBlocked(), { type: 'handback', runId: RUN, handback: HB });
    s = C.reduceWrapRun(s, { type: 'start', retry: true });
    s = C.reduceWrapRun(s, { type: 'accepted', runId: NEXT });
    assert.equal(s.handback, null);
  });
});

describe('wrap-run controller — interrupted (#1816)', () => {
  it('a page load reporting an interrupted run shows it, with no live view to follow', () => {
    const s = C.reduceWrapRun(C.initialWrapRun(), {
      type: 'interrupted', runId: RUN, lastStepId: 'commit', commitStarted: true
    });
    assert.equal(s.phase, 'interrupted');
    assert.equal(s.runId, RUN);
    assert.equal(s.interruptedStepId, 'commit');
    assert.equal(s.interruptedCommitStarted, true);
    assert.equal(s.visible, true);
    assert.equal(s.live, null);
    assert.equal(s.result, null);
  });

  it('defaults a missing step id to null and a non-true commitStarted to false', () => {
    const s = C.reduceWrapRun(C.initialWrapRun(), { type: 'interrupted', runId: RUN });
    assert.equal(s.interruptedStepId, null);
    assert.equal(s.interruptedCommitStarted, false);
  });

  it('is ignored without a runId, and once anything else is already being followed', () => {
    const idle = C.initialWrapRun();
    assert.equal(C.reduceWrapRun(idle, { type: 'interrupted' }), idle);
    const following = run([{ type: 'follow', runId: RUN }]);
    assert.equal(C.reduceWrapRun(following, { type: 'interrupted', runId: NEXT, lastStepId: 'tests' }), following);
    const settled = settledBlocked();
    assert.equal(C.reduceWrapRun(settled, { type: 'interrupted', runId: NEXT, lastStepId: 'tests' }), settled);
  });

  it('dismiss on an interrupted report returns to idle — there is nothing left to follow', () => {
    const s = C.reduceWrapRun(C.initialWrapRun(), { type: 'interrupted', runId: RUN, lastStepId: 'tests', commitStarted: false });
    assert.deepEqual(C.reduceWrapRun(s, { type: 'dismiss' }), C.initialWrapRun());
  });

  it('a fresh wrap can still start from an interrupted report', () => {
    const s = C.reduceWrapRun(C.initialWrapRun(), { type: 'interrupted', runId: RUN, lastStepId: 'tests', commitStarted: false });
    const starting = C.reduceWrapRun(s, { type: 'start', retry: false });
    assert.equal(starting.phase, 'starting');
  });
});

describe('wrap-run controller — input hygiene', () => {
  it('is pure and tolerates garbage', () => {
    const s = settledBlocked();
    const frozen = JSON.stringify(s);
    C.reduceWrapRun(s, { type: 'start', retry: true });
    C.reduceWrapRun(s, { type: 'hide' });
    assert.equal(JSON.stringify(s), frozen, 'the prior state is never mutated');
    assert.equal(C.reduceWrapRun(s, null), s);
    assert.equal(C.reduceWrapRun(s, { type: 'no-such-signal' }), s);
    assert.equal(C.reduceWrapRun(null, { type: 'hide' }).phase, 'idle');
  });
});

describe('reopen: a stopped run found on page load (#4312)', () => {
  const C = require('../public/wrap-run-controller');
  const result = { ok: false, pipelineResult: { blockedAt: 'test', results: [] } };

  it('holds the report at once, on screen or only named, and nothing else but idle takes it', () => {
    const shown = C.reduceWrapRun(C.initialWrapRun(), { type: 'reopen', runId: 'r1', result, visible: true });
    assert.deepEqual([shown.phase, shown.runId, shown.visible, shown.result, shown.unshown], ['settled', 'r1', true, result, undefined]);
    const named = C.reduceWrapRun(C.initialWrapRun(), { type: 'reopen', runId: 'r1', result, visible: false });
    assert.deepEqual([named.phase, named.visible, named.unshown], ['settled', false, true]);
    const opened = C.reduceWrapRun(named, { type: 'show' });
    assert.deepEqual([opened.visible, opened.unshown], [true, false]);
    assert.equal(C.reduceWrapRun(shown, { type: 'reopen', runId: 'r2', result, visible: true }), shown);
    const idle = C.initialWrapRun();
    assert.equal(C.reduceWrapRun(idle, { type: 'reopen', runId: 'r1', result: null, visible: true }), idle);
  });
});
