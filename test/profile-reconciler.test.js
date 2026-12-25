'use strict';

/*
 * #1967 — Session Profile Reconciler (`lib/profile-reconciler.js`).
 *
 * The motivating incident was a restoration that looked fine and wasn't: a
 * fallback model was applied, the restore back to the original was attempted,
 * and nothing verified it actually landed. These tests pin the properties the
 * required contract names directly: no global default, no clear without a
 * fresh safe-to-clear checkpoint, no guessed menu navigation, fail-closed on
 * anything unverified, and every transition audited.
 *
 * PRR-A round 5 on PR #2757 retired `tmux.capturePane` text as an observation
 * source entirely — no regex/window/separator parser over raw pane text can
 * ever be trustworthy, because the pane is not an authenticated channel.
 * Observation now reads each engine's own out-of-band structured session
 * record (`_readCodexActiveModel` / `_readClaudeActiveModel`); `tmux` is used
 * in these tests only to record CONTROL sends (`/clear`, `/model <id>`), and
 * `readTrustedActiveProfile` is the fake observation seam.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tmux = require('../lib/tmux');
const { setLevel } = require('../lib/logger');

setLevel('error');

const reconciler = require('../lib/profile-reconciler');

beforeEach(() => {
  reconciler._resetForTests();
});

/** A fake tmux seam for CONTROL sends only — `sendKeysAsync` records every call. Observation no longer goes through tmux at all (round 5). */
function fakeTmux() {
  const sent = [];
  return { sent, tmux: { sendKeysAsync(session, text) { sent.push({ session, text }); } } };
}

/**
 * A fake `readTrustedActiveProfile` seam. Each call returns the next entry of
 * `sequence` (a bare non-array value is treated as a one-element sequence),
 * repeating the last entry once exhausted — mirroring the pre-control and
 * post-control observations `reconcile` makes. An entry is a `{engine,
 * model}` profile, or `null` for "unreadable / no matching session file".
 * @param {object|null|Array<object|null>} sequence
 * @returns {(session: string, opts: object) => Promise<object|null>}
 */
function fakeObserved(sequence) {
  const seq = Array.isArray(sequence) ? sequence : [sequence];
  let call = 0;
  return async () => {
    const v = seq[Math.min(call, seq.length - 1)];
    call += 1;
    return v;
  };
}

/**
 * A `startedAtMs` this many ms in the past, never exactly second-aligned.
 *
 * `lib/profile-reconciler.js`'s coarse-second guard (`startedAtMs % 1000 ===
 * 0`) exists to treat a SQLite-resolution `startedAtMs` as ambiguous — tests
 * that don't mean to exercise that guard must never trip it by accident.
 * `Date.now() - offsetMs` lands exactly on a second boundary on a 1-in-1000
 * tick (#2768); nudging it off by one ms is harmless to every assertion here,
 * none of which care about millisecond precision.
 * @param {number} offsetMs
 * @returns {number}
 */
function startedAtMsAgo(offsetMs) {
  const ts = Date.now() - offsetMs;
  return ts % 1000 === 0 ? ts + 1 : ts;
}

describe('setDesiredProfile / getDesiredProfile', () => {
  it('rejects a profile with no engine', () => {
    const result = reconciler.setDesiredProfile('r1', { model: 'claude-opus-5-5' });
    assert.equal(result.ok, false);
  });

  it('stores a desired profile per resource, independent of other resources', () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    assert.equal(reconciler.getDesiredProfile('r1').model, 'claude-opus-5-5');
    assert.equal(reconciler.getDesiredProfile('r2'), null);
  });

  it('has no global default — an unset resource is unknown, never "the default"', () => {
    assert.equal(reconciler.getDesiredProfile('never-set'), null);
  });
});

describe('reconcile: no desired profile / no adapter', () => {
  it('holds a resource with no desired profile on record', async () => {
    const { tmux } = fakeTmux();
    const result = await reconciler.reconcile('r1', 'session-r1', { tmux, readTrustedActiveProfile: fakeObserved(null) });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
  });

  it('holds a resource whose desired engine has no registered adapter', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'nonexistent-engine', model: 'x' });
    const { tmux } = fakeTmux();
    const result = await reconciler.reconcile('r1', 'session-r1', { tmux, readTrustedActiveProfile: fakeObserved(null) });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    const audit = reconciler.getAudit('r1');
    assert.equal(audit[audit.length - 1].detail.reason, 'UNSUPPORTED_ENGINE');
  });
});

describe('reconcile: already matching', () => {
  it('verifies without sending anything when the observed profile already matches', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    const { tmux, sent } = fakeTmux();
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
    assert.equal(sent.length, 0, 'nothing should be sent to a pane that already matches');
    const audit = reconciler.getAudit('r1');
    assert.equal(audit.length, 1);
    assert.equal(audit[0].transition, 'verified');
  });
});

describe('reconcile: clear requires a fresh safe-to-clear checkpoint', () => {
  it('refuses to issue /clear with no checkpoint on record — a destructive control, held back', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    // Observed profile is a mismatch — a clear would normally be tried
    // first, but nothing records it as safe here.
    const { tmux, sent } = fakeTmux();
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    const clearSent = sent.some((s) => s.text === '/clear');
    assert.equal(clearSent, false, '/clear must never be sent without a recorded safe-to-clear checkpoint');
    const audit = reconciler.getAudit('r1');
    assert.ok(audit.some((e) => e.transition === 'refused' && e.control === 'clear' && e.detail.reason === 'NO_SAFE_TO_CLEAR_CHECKPOINT'));
  });

  it('refuses /clear when the checkpoint on record is not safeToClear: true', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: false, generation: 'g1', note: 'mid-write' });
    const { tmux, sent } = fakeTmux();
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(sent.some((s) => s.text === '/clear'), false);
  });

  it('issues /clear only once a safe-to-clear checkpoint is recorded', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux, sent } = fakeTmux();
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.ok(sent.some((s) => s.text === '/clear'));
  });

  it('rejects a checkpoint receipt with no generation', () => {
    const result = reconciler.recordCheckpoint('r1', { safeToClear: true });
    assert.equal(result.ok, false);
    assert.equal(reconciler.getCheckpoint('r1'), null);
  });

  it('PRR-A finding 3: refuses a stale checkpoint — a timestamp alone does not authorize /clear forever', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' }, { now: () => 1000 });
    const { tmux, sent } = fakeTmux();
    // Default max age is 5 minutes; this reconcile runs 10 minutes later.
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', now: () => 1000 + 10 * 60 * 1000,
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(sent.some((s) => s.text === '/clear'), false, 'a stale checkpoint must not authorize /clear');
    const audit = reconciler.getAudit('r1');
    assert.ok(audit.some((e) => e.transition === 'refused' && e.control === 'clear' && e.detail.reason === 'CHECKPOINT_STALE'));
  });

  it('honors a caller-supplied checkpointMaxAgeMs instead of the 5-minute default', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' }, { now: () => 1000 });
    const { tmux, sent } = fakeTmux();
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', now: () => 1000 + 30 * 1000, checkpointMaxAgeMs: 10 * 1000,
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(sent.some((s) => s.text === '/clear'), false);
  });

  it('PRR-A finding 3: refuses a checkpoint recorded for a different generation of the resource', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'session-before-relaunch' });
    const { tmux, sent } = fakeTmux();
    // The resource relaunched under a new generation since the checkpoint was recorded.
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'session-after-relaunch',
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(sent.some((s) => s.text === '/clear'), false, 'a checkpoint for a stale generation must not authorize /clear on the current one');
    const audit = reconciler.getAudit('r1');
    assert.ok(audit.some((e) => e.transition === 'refused' && e.control === 'clear' && e.detail.reason === 'CHECKPOINT_GENERATION_MISMATCH'));
  });

  it('PRR-A finding 3, round 2: refuses /clear when the caller omits currentGeneration entirely — no opt-out', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux, sent } = fakeTmux();
    // Deliberately no currentGeneration at all — this used to skip the
    // generation check entirely and authorize /clear on the checkpoint's
    // bare presence.
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(sent.some((s) => s.text === '/clear'), false, 'a missing currentGeneration must refuse /clear, not skip the check');
    const audit = reconciler.getAudit('r1');
    assert.ok(audit.some((e) => e.transition === 'refused' && e.control === 'clear' && e.detail.reason === 'CHECKPOINT_GENERATION_MISMATCH'));
  });

  it('a checkpoint matching the current generation is still honored', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'session-r1-gen1' });
    const { tmux, sent } = fakeTmux();
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'session-r1-gen1',
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.ok(sent.some((s) => s.text === '/clear'));
  });

  it('PRR-A finding 3: a checkpoint already consumed by a successful /clear cannot authorize a second one', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux: tmux1 } = fakeTmux();
    const first = await reconciler.reconcile('r1', 'session-r1', {
      tmux: tmux1, currentGeneration: 'g1', readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(first.ok, false, 'the fake observation never actually moves, so reconciliation still ends in hold');
    assert.equal(reconciler.getCheckpoint('r1'), null, 'the checkpoint is consumed once /clear is actually sent, whether or not the rest of reconciliation later verifies');

    // A second reconcile, still mismatched, with no new checkpoint recorded.
    const { tmux: tmux2, sent: sent2 } = fakeTmux();
    await reconciler.reconcile('r1', 'session-r1', {
      tmux: tmux2, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(sent2.some((s) => s.text === '/clear'), false, 'the consumed checkpoint must not authorize a second /clear');
  });

  it('one checkpoint clears once when a second reconciliation comes while the /clear is typed, and is given back when it was not (#4139)', async () => {
    const reconcile = (sendKeysAsync) => reconciler.reconcile('r1', 'session-r1', {
      tmux: { sendKeysAsync }, currentGeneration: 'g1', readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    await reconcile(async () => { throw new Error('no such pane'); });
    assert.equal(reconciler.getCheckpoint('r1').generation, 'g1', 'nothing was cleared, so it still holds');

    const clears = [];
    const slow = async (_session, text) => {
      if (text === '/clear') clears.push(text);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    };
    await Promise.all([reconcile(slow), reconcile(slow)]);
    assert.deepEqual([clears, reconciler.getCheckpoint('r1')], [['/clear'], null]);
  });
});

describe('reconcile: deps.requireClear (PRR-A Round 4 on PR #2762, #2598)', () => {
  it('never trusts a pre-control match — issues /clear + /model even though the FIRST observation already matches desired', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux, sent } = fakeTmux();
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', requireClear: true,
      // Both the pre-control AND post-control observation return the exact
      // desired profile — without requireClear this would short-circuit
      // verified with nothing sent at all (see 'reconcile: already matching').
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.ok(sent.some((s) => s.text === '/clear'), 'must send /clear despite the coincidental pre-control match');
    assert.ok(sent.some((s) => s.text === '/model claude-opus-5-5'), 'must send /model despite the coincidental pre-control match');
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
  });

  it('refuses immediately (never reaching explicitModel) when requireClear is set but the checkpoint refuses /clear', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    // No checkpoint recorded at all — /clear will be refused.
    const { tmux, sent } = fakeTmux();
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', requireClear: true,
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.equal(result.ok, false);
    assert.equal(sent.length, 0, 'must refuse before ever reaching /model — a switch that cannot clear has not switched');
  });

  it('refuses immediately when requireClear is set and the clear adapter call itself throws', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const tmux = { sendKeysAsync: async () => { throw new Error('tmux session gone'); } };
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', requireClear: true,
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /tmux session gone/);
  });

  it('omitted requireClear behaves exactly as before — a pre-control match verifies with nothing sent', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    const { tmux, sent } = fakeTmux();
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.equal(result.ok, true);
    assert.equal(sent.length, 0);
  });
});

describe('reconcile: deps.postControlPollAttempts / deps.postControlPollMs (PRR-A Round 5, #2598)', () => {
  it('defaults to a single observation (no retry) — this function\'s own prior behavior, unchanged for every caller that does not opt in', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux } = fakeTmux();
    let observeCalls = 0;
    // Pre-control mismatch (call 0), post-control WOULD match on a second
    // call (call 2) — but with no retry budget opted into, only calls 0
    // and 1 (the single post-control observation) ever happen.
    const readTrustedActiveProfile = fakeObserved([
      { engine: 'claude', model: 'claude-opus-4-8' },
      { engine: 'claude', model: 'claude-opus-4-8' },
      { engine: 'claude', model: 'claude-opus-5-5' }
    ]);
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1',
      readTrustedActiveProfile: async (...args) => { observeCalls += 1; return readTrustedActiveProfile(...args); }
    });
    assert.equal(result.ok, false, 'the match that would have appeared on a third call never gets reached');
    assert.equal(observeCalls, 2, 'pre-control + exactly one post-control observation — no retry');
  });

  it('polls the bounded retry loop and reaches verified once a LATER attempt finally observes a match, with no real wall-clock delay via a faked sleep', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux, sent } = fakeTmux();
    const sleepCalls = [];
    // Simulates `tmux.sendKeysAsync` returning before the CLI flushed its
    // record: the FIRST post-control poll attempt still sees the old
    // model, and only the SECOND one sees the switch actually land.
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1',
      postControlPollAttempts: 5, postControlPollMs: 50,
      sleep: (ms) => { sleepCalls.push(ms); return Promise.resolve(); },
      readTrustedActiveProfile: fakeObserved([
        { engine: 'claude', model: 'claude-opus-4-8' }, // pre-control: mismatch
        { engine: 'claude', model: 'claude-opus-4-8' }, // post-control poll attempt 0: still stale
        { engine: 'claude', model: 'claude-opus-5-5' } // poll attempt 1: the switch has landed
      ])
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.state, 'verified');
    assert.ok(sent.some((s) => s.text === '/clear'));
    assert.ok(sent.some((s) => s.text === '/model claude-opus-5-5'));
    assert.deepEqual(sleepCalls, [50], 'exactly one sleep between poll attempt 0 (mismatch) and attempt 1 (match) — none after the match, none before the first attempt');
  });

  it('exhausts the retry budget and refuses when every attempt still mismatches', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux } = fakeTmux();
    const sleepCalls = [];
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1',
      postControlPollAttempts: 3, postControlPollMs: 10,
      sleep: (ms) => { sleepCalls.push(ms); return Promise.resolve(); },
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    assert.deepEqual(sleepCalls, [10, 10], 'sleeps BETWEEN attempts only — 3 attempts means 2 sleeps, never a trailing one after the last attempt');
  });
});

describe('reconcile: deps.stillValid aborts a superseded resource (PRR-A finding 4, round 2 on PR #2757)', () => {
  it('aborts before the first observation when the resource is already superseded', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    let observeCalls = 0;
    const { tmux } = fakeTmux();
    const readTrustedActiveProfile = async () => { observeCalls += 1; return { engine: 'claude', model: 'claude-opus-4-8' }; };
    const result = await reconciler.reconcile('r1', 'session-r1', { tmux, readTrustedActiveProfile, stillValid: () => false });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    assert.equal(observeCalls, 0, 'a superseded resource must not even be observed');
    const audit = reconciler.getAudit('r1');
    assert.equal(audit[audit.length - 1].detail.reason, 'RESOURCE_SUPERSEDED');
  });

  it('aborts before issuing a control once the resource is superseded mid-reconciliation — simulates a rapid end + relaunch', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    let stillHere = true;
    const { tmux, sent } = fakeTmux();
    // The session ends (a relaunch under a new generation) the instant the
    // first observation returns — simulating the window finding 4 names: a
    // rapid end + relaunch landing between this call starting and it
    // reaching its first control.
    const readTrustedActiveProfile = async () => { stillHere = false; return { engine: 'claude', model: 'claude-opus-4-8' }; };
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, readTrustedActiveProfile, currentGeneration: 'g1', stillValid: () => stillHere
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    assert.equal(sent.length, 0, 'no control may be sent once the resource is no longer the one asked for');
    const audit = reconciler.getAudit('r1');
    assert.equal(audit[audit.length - 1].detail.reason, 'RESOURCE_SUPERSEDED');
  });

  it('with no stillValid supplied, every check passes — opt-in, not a new default requirement', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    const { tmux } = fakeTmux();
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.equal(result.ok, true);
  });
});

describe('reconcile: explicit model argument, never a guessed menu', () => {
  it('sends /model with the exact desired id as a literal argument', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux, sent } = fakeTmux();
    await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.ok(sent.some((s) => s.text === '/model claude-opus-5-5'));
    // Never an arrow key or any other guessed-navigation keystroke.
    assert.ok(sent.every((s) => !/^(Up|Down|Left|Right|Tab)$/.test(s.text)));
  });

  it('verifies and stops once the second observation matches after applying the controls', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux } = fakeTmux();
    // First observation (pre-dispatch) shows the stale model; the second
    // (post-reconciliation) shows the desired one landed.
    const readTrustedActiveProfile = fakeObserved([
      { engine: 'claude', model: 'claude-opus-4-8' },
      { engine: 'claude', model: 'claude-opus-5-5' }
    ]);
    const result = await reconciler.reconcile('r1', 'session-r1', { tmux, currentGeneration: 'g1', readTrustedActiveProfile });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
  });
});

describe('reconcile: fail closed on an unverified or mismatched result', () => {
  it('holds when the post-reconciliation observation still does not match', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux } = fakeTmux();
    // Every observation, before and after, shows the wrong model — the
    // attempted controls did not take effect.
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    const audit = reconciler.getAudit('r1');
    assert.equal(audit[audit.length - 1].transition, 'refused');
    assert.equal(audit[audit.length - 1].detail.reason, 'STILL_MISMATCHED');
  });

  it('holds, not verifies, when the trusted source cannot be read at all (spoof/failure: no false positive on silence)', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux } = fakeTmux();
    const readTrustedActiveProfile = async () => { throw new Error('session file is unavailable'); };
    const result = await reconciler.reconcile('r1', 'session-r1', { tmux, currentGeneration: 'g1', readTrustedActiveProfile });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
  });

  it('PRR-A round 5: raw pane text alone — even with a separator and an exact "Model: <id>" line — must never verify a profile', async () => {
    // The exact point of round 5: _defaultParseActiveModel always returns
    // null now, and observeActiveProfile reads a trusted session file, not
    // the pane — so even a pane that would have passed every rule the last
    // four rounds added can never, by itself, verify or hold anything.
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'desired-model' });
    const { tmux, sent } = fakeTmux();
    // No readTrustedActiveProfile supplied at all: production falls through
    // to the real _readClaudeActiveModel, which (with no projectPath override
    // pointed at a fixture) finds nothing and returns null.
    const result = await reconciler.reconcile('r1', 'session-r1', { tmux, claudeHome: path.join(os.tmpdir(), 'tc-nonexistent-claude-home') });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    // An unknown observation still attempts the explicit /model correction —
    // that control is not itself dangerous, unlike /clear's checkpoint gate
    // — but it can never be confirmed by anything the pane says afterward,
    // which `result.state === 'hold'` above already proves.
    assert.ok(sent.some((s) => s.text === '/model desired-model'));
  });

  it('holds when an adapter throws while applying a control, rather than assuming it landed', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const tmux = {
      sendKeysAsync(session, text) {
        if (text.startsWith('/model')) throw new Error('pane is not accepting input');
      }
    };
    const result = await reconciler.reconcile('r1', 'session-r1', {
      tmux, currentGeneration: 'g1', readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    const audit = reconciler.getAudit('r1');
    assert.ok(audit.some((e) => e.control === 'explicitModel' && e.transition === 'refused' && e.detail.reason === 'ADAPTER_ERROR'));
  });
});

describe('audit log', () => {
  it('records requested/applied/verified transitions in order for a full reconciliation', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1' });
    const { tmux } = fakeTmux();
    const readTrustedActiveProfile = fakeObserved([
      { engine: 'claude', model: 'claude-opus-4-8' },
      { engine: 'claude', model: 'claude-opus-5-5' }
    ]);
    await reconciler.reconcile('r1', 'session-r1', { tmux, currentGeneration: 'g1', readTrustedActiveProfile });
    const transitions = reconciler.getAudit('r1').map((e) => `${e.transition}:${e.control || ''}`);
    assert.deepEqual(transitions, [
      'requested:clear', 'applied:clear',
      'requested:explicitModel', 'applied:explicitModel',
      'verified:'
    ]);
  });

  it('keeps each resource\'s audit log independent', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'm1' });
    reconciler.setDesiredProfile('r2', { engine: 'claude', model: 'm2' });
    await reconciler.reconcile('r1', 's1', { tmux: fakeTmux().tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'm1' }) });
    await reconciler.reconcile('r2', 's2', { tmux: fakeTmux().tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'other' }) });
    assert.equal(reconciler.getAudit('r1').length, 1);
    assert.ok(reconciler.getAudit('r2').length >= 1);
    assert.notEqual(reconciler.getAudit('r1')[0].at, undefined);
  });
});

describe('CLAUDE_ADAPTER.supports', () => {
  it('supports clear and explicitModel, not yet effortMode', () => {
    assert.equal(reconciler.CLAUDE_ADAPTER.supports('clear'), true);
    assert.equal(reconciler.CLAUDE_ADAPTER.supports('explicitModel'), true);
    assert.equal(reconciler.CLAUDE_ADAPTER.supports('effortMode'), false);
  });
});

describe('CODEX_ADAPTER (PRR-A finding 1, round 2 on PR #2757: observation only)', () => {
  it('is registered', () => {
    assert.equal(reconciler.getAdapter('codex'), reconciler.CODEX_ADAPTER);
  });

  it('claims no controls at all — observation only, no measured evidence for any Codex control yet', () => {
    assert.equal(reconciler.CODEX_ADAPTER.supports('clear'), false);
    assert.equal(reconciler.CODEX_ADAPTER.supports('explicitModel'), false);
    assert.equal(reconciler.CODEX_ADAPTER.supports('effortMode'), false);
  });

  it('throws rather than silently no-op if a direct caller asks it to issue a control anyway', async () => {
    await assert.rejects(() => reconciler.CODEX_ADAPTER.issueClear('s'), /observation only/);
    await assert.rejects(() => reconciler.CODEX_ADAPTER.issueModel('s', 'x'), /observation only/);
    await assert.rejects(() => reconciler.CODEX_ADAPTER.issueEffortMode('s', {}), /observation only/);
  });

  it('observes through the shared trusted-source path, tagged with its own engine id', async () => {
    const observed = await reconciler.CODEX_ADAPTER.observeActiveProfile('s', {
      readTrustedActiveProfile: fakeObserved({ engine: 'codex', model: 'gpt-5.6-sol' })
    });
    assert.deepEqual(observed, { engine: 'codex', model: 'gpt-5.6-sol' });
  });
});

// #3367/#3369: closes the exact admission-lock gap this file's own "every
// other engine offers none either" test (test/engine-models.test.js)
// documents — a `models` block with no registered adapter holds every
// selected-model launch at UNSUPPORTED_ENGINE forever.
describe('GROK_ADAPTER (#3367/#3369: observation only, same shape as CODEX_ADAPTER)', () => {
  it('is registered', () => {
    assert.equal(reconciler.getAdapter('grok'), reconciler.GROK_ADAPTER);
  });

  it('claims no controls at all — observation only, no measured evidence for any Grok control yet', () => {
    assert.equal(reconciler.GROK_ADAPTER.supports('clear'), false);
    assert.equal(reconciler.GROK_ADAPTER.supports('explicitModel'), false);
    assert.equal(reconciler.GROK_ADAPTER.supports('effortMode'), false);
  });

  it('throws rather than silently no-op if a direct caller asks it to issue a control anyway', async () => {
    await assert.rejects(() => reconciler.GROK_ADAPTER.issueClear('s'), /observation only/);
    await assert.rejects(() => reconciler.GROK_ADAPTER.issueModel('s', 'x'), /observation only/);
    await assert.rejects(() => reconciler.GROK_ADAPTER.issueEffortMode('s', {}), /observation only/);
  });

  it('observes through the shared trusted-source path, tagged with its own engine id', async () => {
    const observed = await reconciler.GROK_ADAPTER.observeActiveProfile('s', {
      readTrustedActiveProfile: fakeObserved({ engine: 'grok', model: 'grok-4.7' })
    });
    assert.deepEqual(observed, { engine: 'grok', model: 'grok-4.7' });
  });
});

describe('_readGrokActiveModel (#3367/#3369)', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-grok-home-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function writeActiveSessions(rows) {
    fs.writeFileSync(path.join(tmpHome, 'active_sessions.json'), JSON.stringify(rows));
  }

  function writeSummary(cwd, sessionId, summary) {
    const dir = path.join(tmpHome, 'sessions', encodeURIComponent(cwd), sessionId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary));
  }

  it('returns null when active_sessions.json does not exist at all', () => {
    assert.equal(reconciler._readGrokActiveModel({ grokHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() }), null);
  });

  it('fails closed when projectPath or startedAtMs is missing, even with a real matching session present', () => {
    writeActiveSessions([{ session_id: 's1', cwd: '/project', opened_at: new Date().toISOString() }]);
    writeSummary('/project', 's1', { current_model_id: 'grok-4.7' });
    assert.equal(reconciler._readGrokActiveModel({ grokHome: tmpHome, startedAtMs: Date.now() }), null, 'missing projectPath');
    assert.equal(reconciler._readGrokActiveModel({ grokHome: tmpHome, projectPath: '/project' }), null, 'missing startedAtMs');
  });

  it('resolves the session id via the active-sessions index, then reads its summary.json', () => {
    const startedAtMs = Date.now() - 1000;
    writeActiveSessions([{ session_id: 's1', cwd: '/project', opened_at: new Date(startedAtMs + 200).toISOString() }]);
    writeSummary('/project', 's1', { current_model_id: 'grok-4.7' });
    const result = reconciler._readGrokActiveModel({ grokHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.deepEqual(result, { engine: 'grok', model: 'grok-4.7' });
  });

  it('skips a session opened before startedAtMs — it belongs to an earlier launch', () => {
    const startedAtMs = Date.now();
    writeActiveSessions([{ session_id: 's1', cwd: '/project', opened_at: new Date(startedAtMs - 60000).toISOString() }]);
    writeSummary('/project', 's1', { current_model_id: 'grok-4.7' });
    assert.equal(reconciler._readGrokActiveModel({ grokHome: tmpHome, projectPath: '/project', startedAtMs }), null);
  });

  it('returns null when two sessions for the same cwd opened at the exact same instant — ambiguous beats wrong', () => {
    const startedAtMs = Date.now() - 1000;
    const openedAt = new Date(startedAtMs + 200).toISOString();
    writeActiveSessions([
      { session_id: 's1', cwd: '/project', opened_at: openedAt },
      { session_id: 's2', cwd: '/project', opened_at: openedAt }
    ]);
    writeSummary('/project', 's1', { current_model_id: 'grok-4.7' });
    writeSummary('/project', 's2', { current_model_id: 'grok-4.7' });
    assert.equal(reconciler._readGrokActiveModel({ grokHome: tmpHome, projectPath: '/project', startedAtMs }), null);
  });

  it('goes straight to the session when engineSessionId is already known, skipping the index entirely', () => {
    const startedAtMs = Date.now() - 1000;
    // No active_sessions.json at all — the index lookup would fail, but it is never consulted.
    writeSummary('/project', 'known-session', { current_model_id: 'grok-4.7' });
    const result = reconciler._readGrokActiveModel({
      grokHome: tmpHome, projectPath: '/project', startedAtMs, engineSessionId: 'known-session'
    });
    assert.deepEqual(result, { engine: 'grok', model: 'grok-4.7' });
  });

  it('returns null when summary.json has no current_model_id', () => {
    const startedAtMs = Date.now() - 1000;
    writeActiveSessions([{ session_id: 's1', cwd: '/project', opened_at: new Date(startedAtMs + 200).toISOString() }]);
    writeSummary('/project', 's1', { reasoning_effort: 'high' });
    assert.equal(reconciler._readGrokActiveModel({ grokHome: tmpHome, projectPath: '/project', startedAtMs }), null);
  });
});

describe('AIDER_ADAPTER (#3368: observation only, same shape as CODEX_ADAPTER/GROK_ADAPTER)', () => {
  it('is registered', () => {
    assert.equal(reconciler.getAdapter('aider'), reconciler.AIDER_ADAPTER);
  });

  it('claims no controls at all', () => {
    assert.equal(reconciler.AIDER_ADAPTER.supports('clear'), false);
    assert.equal(reconciler.AIDER_ADAPTER.supports('explicitModel'), false);
    assert.equal(reconciler.AIDER_ADAPTER.supports('effortMode'), false);
  });

  it('throws rather than silently no-op if a direct caller asks it to issue a control anyway', async () => {
    await assert.rejects(() => reconciler.AIDER_ADAPTER.issueClear('s'), /observation only/);
    await assert.rejects(() => reconciler.AIDER_ADAPTER.issueModel('s', 'x'), /observation only/);
    await assert.rejects(() => reconciler.AIDER_ADAPTER.issueEffortMode('s', {}), /observation only/);
  });

  it('observes through the shared trusted-source path, tagged with its own engine id', async () => {
    const observed = await reconciler.AIDER_ADAPTER.observeActiveProfile('s', {
      readTrustedActiveProfile: fakeObserved({ engine: 'aider', model: 'llama-3.3-70b-instruct' })
    });
    assert.deepEqual(observed, { engine: 'aider', model: 'llama-3.3-70b-instruct' });
  });

  // #3368, PRR-A round 1 on PR #3377: a mid-session /model switch must be
  // observed as the NEW model, not the one the session launched with —
  // the exact gap the adapter's earlier "echo desired back" shortcut had.
  it('a reconcile() call holds (never falsely verifies) when Aider switched to a different model than requested', async () => {
    reconciler.setDesiredProfile('r-aider-switch', { engine: 'aider', model: 'llama-3.3-70b-instruct', effort: null });
    const result = await reconciler.reconcile('r-aider-switch', 'session-aider', {
      readTrustedActiveProfile: fakeObserved({ engine: 'aider', model: 'qwen2.5-72b-instruct' })
    });
    assert.equal(result.ok, false);
    assert.equal(reconciler.getAdmissionState('r-aider-switch'), 'held');
  });

  it('a reconcile() call verifies once the observed model matches the requested one', async () => {
    reconciler.setDesiredProfile('r-aider-match', { engine: 'aider', model: 'llama-3.3-70b-instruct', effort: null });
    const result = await reconciler.reconcile('r-aider-match', 'session-aider', {
      readTrustedActiveProfile: fakeObserved({ engine: 'aider', model: 'llama-3.3-70b-instruct' })
    });
    assert.equal(result.ok, true);
    assert.equal(reconciler.getAdmissionState('r-aider-match'), 'verified');
  });
});

describe('_readAiderActiveModel (#3368, PRR-A round 1 on PR #3377)', () => {
  let tmpProject;
  beforeEach(() => {
    tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-aider-project-'));
  });
  afterEach(() => {
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it('returns null when neither the chat history nor the config file exists', () => {
    assert.equal(reconciler._readAiderActiveModel({ projectPath: tmpProject }), null);
  });

  it('returns null with no projectPath', () => {
    assert.equal(reconciler._readAiderActiveModel({}), null);
  });

  it('reads the launch-time model from .aider.conf.yml when no chat history exists yet', () => {
    fs.writeFileSync(path.join(tmpProject, '.aider.conf.yml'), 'read:\n  - .tangleclaw/aider-conventions.md\nmodel: "llama-3.3-70b-instruct"\n');
    assert.deepEqual(reconciler._readAiderActiveModel({ projectPath: tmpProject }),
      { engine: 'aider', model: 'llama-3.3-70b-instruct' });
  });

  it('prefers the chat history\'s own "Main model:" banner over the config file once a session has started', () => {
    fs.writeFileSync(path.join(tmpProject, '.aider.conf.yml'), 'model: "llama-3.3-70b-instruct"\n');
    fs.writeFileSync(path.join(tmpProject, '.aider.chat.history.md'),
      '# aider chat started\n\nAider v0.86.2\nMain model: qwen2.5-72b-instruct with diff edit format\nWeak model: none\n');
    assert.deepEqual(reconciler._readAiderActiveModel({ projectPath: tmpProject }),
      { engine: 'aider', model: 'qwen2.5-72b-instruct' });
  });

  it('a mid-session /model switch is read as the NEW model: the LAST "Main model:" line wins', () => {
    fs.writeFileSync(path.join(tmpProject, '.aider.chat.history.md'), [
      'Aider v0.86.2',
      'Main model: llama-3.3-70b-instruct with diff edit format',
      '',
      '#### fix the bug',
      'some reply',
      '',
      '> /model qwen2.5-72b-instruct',
      'Aider v0.86.2',
      'Main model: qwen2.5-72b-instruct with diff edit format'
    ].join('\n'));
    assert.deepEqual(reconciler._readAiderActiveModel({ projectPath: tmpProject }),
      { engine: 'aider', model: 'qwen2.5-72b-instruct' });
  });

  it('a literal "> /model <id>" echo with no following confirmation banner still counts as the latest switch', () => {
    fs.writeFileSync(path.join(tmpProject, '.aider.chat.history.md'), [
      'Aider v0.86.2',
      'Main model: llama-3.3-70b-instruct with diff edit format',
      '',
      '> /model deepseek-v3'
    ].join('\n'));
    assert.deepEqual(reconciler._readAiderActiveModel({ projectPath: tmpProject }),
      { engine: 'aider', model: 'deepseek-v3' });
  });

  it('fails closed (never falls through to the config file) when the chat history exists but names no model at all', () => {
    fs.writeFileSync(path.join(tmpProject, '.aider.conf.yml'), 'model: "llama-3.3-70b-instruct"\n');
    fs.writeFileSync(path.join(tmpProject, '.aider.chat.history.md'), '# aider chat started\n\n#### hello\nsome reply\n');
    assert.equal(reconciler._readAiderActiveModel({ projectPath: tmpProject }), null);
  });

  it('fails closed when the config file exists but has no model key', () => {
    fs.writeFileSync(path.join(tmpProject, '.aider.conf.yml'), 'read:\n  - .tangleclaw/aider-conventions.md\n');
    assert.equal(reconciler._readAiderActiveModel({ projectPath: tmpProject }), null);
  });
});

describe('getAdmissionState (PRR-A finding 1, round 2 on PR #2757)', () => {
  it('is "pending" before any reconciliation has run for a resource', () => {
    assert.equal(reconciler.getAdmissionState('never-reconciled'), 'pending');
  });

  it('becomes "verified" after a reconciliation that converges', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    await reconciler.reconcile('r1', 'session-r1', {
      tmux: fakeTmux().tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.equal(reconciler.getAdmissionState('r1'), 'verified');
  });

  it('becomes "held" after a reconciliation that does not converge, and stays held — never silently reset', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-5' });
    await reconciler.reconcile('r1', 'session-r1', {
      tmux: fakeTmux().tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'wrong-model' })
    });
    assert.equal(reconciler.getAdmissionState('r1'), 'held');
  });

  it('is "held" for every kind of refusal, including an unsupported engine — the admission question has one uniform answer', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'gemini', model: 'x' });
    await reconciler.reconcile('r1', 'session-r1', {});
    assert.equal(reconciler.getAdmissionState('r1'), 'held');
  });

  it('is independent per resource', async () => {
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'm1' });
    reconciler.setDesiredProfile('r2', { engine: 'claude', model: 'm2' });
    await reconciler.reconcile('r1', 's1', { tmux: fakeTmux().tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'm1' }) });
    await reconciler.reconcile('r2', 's2', { tmux: fakeTmux().tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'not-m2' }) });
    assert.equal(reconciler.getAdmissionState('r1'), 'verified');
    assert.equal(reconciler.getAdmissionState('r2'), 'held');
  });
});

describe('recheckUnobservedModel (#3257)', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-recheck-home-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  /** Write a rollout file under `tmpHome/sessions/<subpath>` with the given records. */
  function writeRollout(subpath, records) {
    const full = path.join(tmpHome, 'sessions', subpath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return full;
  }

  it('returns {ok: false} outright for any engine other than codex — those always had a real control to retry', () => {
    const result = reconciler.recheckUnobservedModel('session:1', 'claude', 'claude-opus-5-5', { codexHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() });
    assert.equal(result.ok, false);
    assert.equal(result.observed, null);
    assert.equal(reconciler.getAdmissionState('session:1'), 'pending', 'never touches admission state on a non-codex engine');
  });

  it('returns {ok: false} when no rollout file matches yet (turn 1 genuinely still has not run)', () => {
    const result = reconciler.recheckUnobservedModel('session:2', 'codex', 'gpt-6-luna', { codexHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() });
    assert.equal(result.ok, false);
    assert.equal(result.observed, null);
    assert.equal(reconciler.getAdmissionState('session:2'), 'pending');
  });

  it('matches and sets admission state to "verified" once a rollout file now exists with the desired model', () => {
    const startedAtMs = startedAtMsAgo(1000);
    writeRollout('2026/11/26/rollout-recheck.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString() } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-6-luna' } }
    ]);
    const result = reconciler.recheckUnobservedModel('session:3', 'codex', 'gpt-6-luna', { codexHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.equal(result.ok, true);
    assert.deepEqual(result.observed, { engine: 'codex', model: 'gpt-6-luna' });
    assert.equal(reconciler.getAdmissionState('session:3'), 'verified');
  });

  it('does not set admission state when the rollout file now exists but names a DIFFERENT model — a real mismatch, not "still unobserved"', () => {
    const startedAtMs = startedAtMsAgo(1000);
    writeRollout('2026/11/26/rollout-mismatch.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString() } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } }
    ]);
    const result = reconciler.recheckUnobservedModel('session:4', 'codex', 'gpt-6-luna', { codexHome: tmpHome, projectPath: '/project', startedAtMs });
    assert.equal(result.ok, false);
    assert.deepEqual(result.observed, { engine: 'codex', model: 'gpt-5.6-sol' });
    assert.equal(reconciler.getAdmissionState('session:4'), 'pending');
  });
});

describe('getCheckpoint', () => {
  it('returns null when nothing was ever recorded for a resource', () => {
    assert.equal(reconciler.getCheckpoint('never-checkpointed'), null);
  });

  it('returns the most recently recorded checkpoint', () => {
    reconciler.recordCheckpoint('r1', { safeToClear: true, generation: 'g1', note: 'first' }, { now: () => 1 });
    reconciler.recordCheckpoint('r1', { safeToClear: false, generation: 'g1', note: 'second' }, { now: () => 2 });
    const cp = reconciler.getCheckpoint('r1');
    assert.equal(cp.safeToClear, false);
    assert.equal(cp.note, 'second');
    assert.equal(cp.at, 2);
  });

  it('rejects a receipt with no boolean safeToClear', () => {
    const result = reconciler.recordCheckpoint('r1', { note: 'missing the required field' });
    assert.equal(result.ok, false);
  });
});

describe('registerAdapter / getAdapter', () => {
  it('ships with the Claude adapter pre-registered', () => {
    assert.equal(reconciler.getAdapter('claude'), reconciler.CLAUDE_ADAPTER);
  });

  it('returns null for an engine with no registered adapter', () => {
    assert.equal(reconciler.getAdapter('nonexistent-engine'), null);
  });

  it('registers a new adapter so reconcile can use an engine beyond Claude (extensibility contract)', async () => {
    const fakeAdapter = {
      supports: (c) => c === 'explicitModel',
      issueModel: async () => {},
      observeActiveProfile: async () => ({ engine: 'fake-engine', model: 'fake-model' })
    };
    reconciler.registerAdapter('fake-engine', fakeAdapter);
    assert.equal(reconciler.getAdapter('fake-engine'), fakeAdapter);
    reconciler.setDesiredProfile('r1', { engine: 'fake-engine', model: 'fake-model' });
    const result = await reconciler.reconcile('r1', 'session-r1', {});
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
  });
});

describe('CONTROL_ORDER', () => {
  it('is the fixed, documented order: a full reset, then an explicit model, then effort/mode', () => {
    assert.deepEqual(reconciler.CONTROL_ORDER, ['clear', 'explicitModel', 'effortMode']);
  });
});

describe('_defaultParseActiveModel (PRR-A round 5 on PR #2757: retired — unconditionally null)', () => {
  it('returns null for literally anything, including a line that would have passed every one of the last four rounds\' rules', () => {
    assert.equal(reconciler._defaultParseActiveModel([]), null);
    assert.equal(reconciler._defaultParseActiveModel(['Model: claude-opus-5-5']), null);
    assert.equal(reconciler._defaultParseActiveModel(['───────────────────────', 'Model: claude-opus-5-5', '>']), null);
  });

  it('PRR-A round 5, exact reproduction 1: a separator + a single clean "Model: <id>" line is still null', () => {
    assert.equal(reconciler._defaultParseActiveModel(['────', 'Model: desired-model', '>']), null);
  });

  it('PRR-A round 5, exact reproduction 2: a separator-bounded single match with stale transcript before it is still null', () => {
    assert.equal(
      reconciler._defaultParseActiveModel([
        'Model: actual-wrong', 'transcript 1', 'transcript 2', 'transcript 3', 'transcript 4',
        '────', 'Model: desired-model', '>'
      ]),
      null
    );
  });
});

describe('reconcile with only raw pane-text observation stays held (PRR-A round 5)', () => {
  it('a pane with a separator and an exact "Model: <id>" line, read through the OLD mechanism only, never verifies', async () => {
    // Simulates a caller that still only has pane text to offer: passing
    // `parseActiveProfile`/`tmux.capturePane` alone (the retired path) with
    // no `readTrustedActiveProfile` must not verify anything, because
    // nothing in production ever falls back to parsing the pane again.
    reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'desired-model' });
    const tmux = {
      sendKeysAsync() {},
      capturePane() { return { lines: ['────', 'Model: desired-model', '>'] }; }
    };
    const result = await reconciler.reconcile('r1', 'session-r1', { tmux, claudeHome: path.join(os.tmpdir(), 'tc-nonexistent-claude-home') });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
  });
});

describe('_matches', () => {
  it('never matches a different engine, whatever else agrees', () => {
    assert.equal(reconciler._matches({ engine: 'codex', model: 'x' }, { engine: 'claude', model: 'x' }), false);
  });

  it('treats a desired field the caller left unset as "don\'t care"', () => {
    assert.equal(reconciler._matches({ engine: 'claude', model: 'anything' }, { engine: 'claude' }), true);
  });

  it('does not match a null observation', () => {
    assert.equal(reconciler._matches(null, { engine: 'claude' }), false);
  });
});

describe('parseLaunchTimestampMs (PRR-A round 7 on PR #2757)', () => {
  let originalTz;
  beforeEach(() => { originalTz = process.env.TZ; });
  afterEach(() => { process.env.TZ = originalTz; });

  it('normalizes a bare SQLite UTC string ("YYYY-MM-DD HH:MM:SS") to UTC regardless of host TZ', () => {
    process.env.TZ = 'America/Los_Angeles';
    const ms = reconciler.parseLaunchTimestampMs('2026-10-31 19:00:00');
    assert.equal(new Date(ms).toISOString(), '2026-10-31T19:00:00.000Z',
      'must read as UTC, not 7 hours ahead as PDT local time would give');
  });

  it('normalizes a bare SQLite UTC string with fractional seconds', () => {
    process.env.TZ = 'America/Los_Angeles';
    const ms = reconciler.parseLaunchTimestampMs('2026-10-31 19:00:00.250');
    assert.equal(new Date(ms).toISOString(), '2026-10-31T19:00:00.250Z');
  });

  it('leaves an ISO string carrying its own Z/offset unaffected by host TZ', () => {
    process.env.TZ = 'America/Los_Angeles';
    assert.equal(reconciler.parseLaunchTimestampMs('2026-10-31T19:00:00.000Z'), Date.parse('2026-10-31T19:00:00.000Z'));
  });

  it('returns a ms epoch number unchanged', () => {
    assert.equal(reconciler.parseLaunchTimestampMs(1793498400000), 1793498400000);
  });

  it('returns NaN for null, undefined, and unparseable input', () => {
    assert.ok(Number.isNaN(reconciler.parseLaunchTimestampMs(null)));
    assert.ok(Number.isNaN(reconciler.parseLaunchTimestampMs(undefined)));
    assert.ok(Number.isNaN(reconciler.parseLaunchTimestampMs('not a date')));
  });
});

describe('snapshotExistingSessionIds (PRR-A round 7 on PR #2757)', () => {
  let tmpCodexHome;
  let tmpClaudeHome;
  beforeEach(() => {
    tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-home-'));
    tmpClaudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-claude-home-'));
  });
  afterEach(() => {
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    fs.rmSync(tmpClaudeHome, { recursive: true, force: true });
  });

  it('returns empty for a project path that is missing or blank', () => {
    assert.equal(reconciler.snapshotExistingSessionIds(null, 'codex').size, 0);
    assert.equal(reconciler.snapshotExistingSessionIds('  ', 'codex').size, 0);
  });

  it('returns empty for an engine with no structured reader', () => {
    assert.equal(reconciler.snapshotExistingSessionIds('/project', 'gemini').size, 0);
  });

  it('collects codex session_meta ids matching the project path, skipping ones that don\'t', () => {
    const rollout1 = path.join(tmpCodexHome, 'sessions', 'rollout-1.jsonl');
    fs.mkdirSync(path.dirname(rollout1), { recursive: true });
    fs.writeFileSync(rollout1, `${JSON.stringify({ type: 'session_meta', payload: { id: 'sess-a', cwd: '/project' } })}\n`);
    const rollout2 = path.join(tmpCodexHome, 'sessions', 'rollout-2.jsonl');
    fs.writeFileSync(rollout2, `${JSON.stringify({ type: 'session_meta', payload: { id: 'sess-b', cwd: '/some/other/project' } })}\n`);
    const ids = reconciler.snapshotExistingSessionIds('/project', 'codex', { codexHome: tmpCodexHome });
    assert.deepEqual([...ids], ['sess-a']);
  });

  it('collects claude transcript basenames matching the project path', () => {
    const transcript1 = path.join(tmpClaudeHome, 'projects', '-project', 'sess-a.jsonl');
    fs.mkdirSync(path.dirname(transcript1), { recursive: true });
    fs.writeFileSync(transcript1, `${JSON.stringify({ type: 'assistant', cwd: '/project' })}\n`);
    const transcript2 = path.join(tmpClaudeHome, 'projects', '-other', 'sess-b.jsonl');
    fs.mkdirSync(path.dirname(transcript2), { recursive: true });
    fs.writeFileSync(transcript2, `${JSON.stringify({ type: 'assistant', cwd: '/some/other/project' })}\n`);
    const ids = reconciler.snapshotExistingSessionIds('/project', 'claude', { claudeHome: tmpClaudeHome });
    assert.deepEqual([...ids], ['sess-a']);
  });

  it('returns empty when the sessions/projects directory does not exist at all', () => {
    assert.equal(reconciler.snapshotExistingSessionIds('/project', 'codex', { codexHome: tmpCodexHome }).size, 0);
    assert.equal(reconciler.snapshotExistingSessionIds('/project', 'claude', { claudeHome: tmpClaudeHome }).size, 0);
  });
});

/*
 * PRR-A round 5 on PR #2757: the engine-owned structured session-file
 * readers, wired into production as the ONLY observation source. Each
 * engine writes its own session record out-of-band from the pane; these
 * tests use real temporary `codexHome`/`claudeHome` directories with real
 * files, exercising the readers exactly as `_observeViaTrustedSource` calls
 * them in production.
 */
describe('_readCodexActiveModel', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-home-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  /** Write a rollout file under `tmpHome/sessions/<subpath>` with the given records. */
  function writeRollout(subpath, records) {
    const full = path.join(tmpHome, 'sessions', subpath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return full;
  }

  it('returns null when the sessions directory does not exist at all', () => {
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() }), null);
  });

  it('PRR-A round 6: fails closed when projectPath or startedAtMs is missing, even with a real matching file present', () => {
    writeRollout('2026/10/31/rollout-test.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date().toISOString() } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } }
    ]);
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, startedAtMs: Date.now() }), null, 'missing projectPath');
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project' }), null, 'missing startedAtMs');
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '  ', startedAtMs: Date.now() }), null, 'blank projectPath');
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: NaN }), null, 'non-finite startedAtMs');
  });

  it('reads the model from a turn_context record in a real rollout file', () => {
    const startedAtMs = startedAtMsAgo(1000);
    writeRollout('2026/10/31/rollout-test.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/Users/jasonvaughan/Documents/Projects/TC-Lane-A', timestamp: new Date(startedAtMs + 200).toISOString() } },
      { type: 'turn_context', payload: { cwd: '/Users/jasonvaughan/Documents/Projects/TC-Lane-A', model: 'gpt-5.6-sol' } }
    ]);
    const result = reconciler._readCodexActiveModel({
      codexHome: tmpHome, projectPath: '/Users/jasonvaughan/Documents/Projects/TC-Lane-A', startedAtMs
    });
    assert.deepEqual(result, { engine: 'codex', model: 'gpt-5.6-sol' });
  });

  it('prefers the LATEST turn_context model when several appear in the same file', () => {
    const startedAtMs = startedAtMsAgo(1000);
    writeRollout('2026/10/31/rollout-test.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString() } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-6-luna' } }
    ]);
    assert.deepEqual(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs }),
      { engine: 'codex', model: 'gpt-6-luna' });
  });

  it('returns null when no rollout file matches deps.projectPath', () => {
    writeRollout('2026/10/31/rollout-test.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/some/other/project', timestamp: new Date().toISOString() } },
      { type: 'turn_context', payload: { cwd: '/some/other/project', model: 'gpt-5.6-sol' } }
    ]);
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() - 1000 }), null);
  });

  it('skips a file whose mtime is older than startedAtMs', () => {
    const file = writeRollout('2026/10/31/rollout-stale.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date().toISOString() } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } }
    ]);
    const old = Date.now() - 60 * 60 * 1000;
    fs.utimesSync(file, old / 1000, old / 1000);
    assert.equal(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() }), null);
  });

  it('PRR-A round 6: the 5-second startedAtMs slack is retired — a file just 2 seconds older than startedAtMs is no longer accepted', () => {
    const file = writeRollout('2026/10/31/rollout-fresh.jsonl', [
      { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(Date.now() - 2000).toISOString() } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } }
    ]);
    const now = Date.now();
    fs.utimesSync(file, now / 1000, now / 1000);
    const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: now + 2000 });
    assert.equal(result, null);
  });

  it('PRR-A round 6 regression: a rapid relaunch never admits the PREVIOUS session\'s rollout file, even one written 2s before the new launch', () => {
    const now = Date.now();
    const file = writeRollout('2026/10/31/rollout-previous.jsonl', [
      { type: 'session_meta', payload: { id: 'PREVIOUS-SESSION', cwd: '/project', timestamp: new Date(now - 2000).toISOString() } },
      { type: 'turn_context', payload: { cwd: '/project', model: 'desired-model' } }
    ]);
    fs.utimesSync(file, (now - 2000) / 1000, (now - 2000) / 1000);
    const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: now });
    assert.equal(result, null, 'the previous session\'s file must never be mistaken for the new launch\'s');
  });

  it('skips a malformed line rather than failing the whole read', () => {
    const startedAtMs = startedAtMsAgo(1000);
    const full = path.join(tmpHome, 'sessions', '2026/10/31/rollout-malformed.jsonl');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full,
      `{"type":"session_meta","payload":{"id":"s1","cwd":"/project","timestamp":"${new Date(startedAtMs + 200).toISOString()}"}}\n`
      + 'not even json\n'
      + '{"type":"turn_context","payload":{"cwd":"/project","model":"gpt-5.6-sol"}}\n');
    assert.deepEqual(reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs }), { engine: 'codex', model: 'gpt-5.6-sol' });
  });

  describe('PRR-A round 7: excludeSessionIds + same-second ambiguity', () => {
    it('excludes a file by session_meta.id even when its timestamp would otherwise match', () => {
      const now = Date.now();
      const file = writeRollout('2026/10/31/rollout-previous.jsonl', [
        { type: 'session_meta', payload: { id: 'PREVIOUS-SESSION', cwd: '/project', timestamp: new Date(now + 500).toISOString() } },
        { type: 'turn_context', payload: { cwd: '/project', model: 'desired-model' } }
      ]);
      fs.utimesSync(file, (now + 500) / 1000, (now + 500) / 1000);
      const result = reconciler._readCodexActiveModel({
        codexHome: tmpHome, projectPath: '/project', startedAtMs: now, excludeSessionIds: new Set(['PREVIOUS-SESSION'])
      });
      assert.equal(result, null);
    });

    it('fails closed on a same-second candidate when startedAtMs is second-aligned and no disambiguator is supplied', () => {
      const secondAligned = Math.floor(Date.now() / 1000) * 1000;
      const file = writeRollout('2026/10/31/rollout-sameSecond.jsonl', [
        { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(secondAligned + 700).toISOString() } },
        { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } }
      ]);
      fs.utimesSync(file, secondAligned / 1000, secondAligned / 1000);
      const result = reconciler._readCodexActiveModel({ codexHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned });
      assert.equal(result, null, 'a same-second candidate with no engineSessionId/excludeSessionIds must be ambiguous, not admitted');
    });

    it('does NOT fail closed on the same same-second candidate once excludeSessionIds is supplied (even empty)', () => {
      const secondAligned = Math.floor(Date.now() / 1000) * 1000;
      const file = writeRollout('2026/10/31/rollout-sameSecond.jsonl', [
        { type: 'session_meta', payload: { id: 's1', cwd: '/project', timestamp: new Date(secondAligned + 700).toISOString() } },
        { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } }
      ]);
      fs.utimesSync(file, secondAligned / 1000, secondAligned / 1000);
      const result = reconciler._readCodexActiveModel({
        codexHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned, excludeSessionIds: new Set()
      });
      assert.deepEqual(result, { engine: 'codex', model: 'gpt-5.6-sol' });
    });

    it('does NOT fail closed on the same same-second candidate once engineSessionId is supplied and matches', () => {
      const secondAligned = Math.floor(Date.now() / 1000) * 1000;
      const file = writeRollout('2026/10/31/rollout-sameSecond.jsonl', [
        { type: 'session_meta', payload: { id: 'fresh-session', cwd: '/project', timestamp: new Date(secondAligned + 700).toISOString() } },
        { type: 'turn_context', payload: { cwd: '/project', model: 'gpt-5.6-sol' } }
      ]);
      fs.utimesSync(file, secondAligned / 1000, secondAligned / 1000);
      const result = reconciler._readCodexActiveModel({
        codexHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned, engineSessionId: 'fresh-session'
      });
      assert.deepEqual(result, { engine: 'codex', model: 'gpt-5.6-sol' });
    });
  });
});

describe('_readClaudeActiveModel', () => {
  let tmpHome;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-claude-home-'));
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function writeTranscript(subpath, records) {
    const full = path.join(tmpHome, 'projects', subpath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return full;
  }

  it('returns null when the projects directory does not exist at all', () => {
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() }), null);
  });

  it('PRR-A round 6: fails closed when projectPath or startedAtMs is missing, even with a real matching file present', () => {
    writeTranscript('-project/session.jsonl', [
      { type: 'assistant', cwd: '/project', timestamp: new Date().toISOString(), message: { model: 'claude-sonnet-5' } }
    ]);
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, startedAtMs: Date.now() }), null, 'missing projectPath');
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project' }), null, 'missing startedAtMs');
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '  ', startedAtMs: Date.now() }), null, 'blank projectPath');
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs: NaN }), null, 'non-finite startedAtMs');
  });

  it('reads the model from an assistant row in a real transcript file', () => {
    const startedAtMs = startedAtMsAgo(1000);
    writeTranscript('-project/session.jsonl', [
      { type: 'user', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString() },
      { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 300).toISOString(), message: { model: 'claude-sonnet-5' } }
    ]);
    assert.deepEqual(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs }),
      { engine: 'claude', model: 'claude-sonnet-5' });
  });

  it('prefers the LATEST assistant row when several appear in the same file', () => {
    const startedAtMs = startedAtMsAgo(1000);
    writeTranscript('-project/session.jsonl', [
      { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-opus-4-8' } },
      { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 300).toISOString(), message: { model: 'claude-sonnet-5' } }
    ]);
    assert.deepEqual(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs }),
      { engine: 'claude', model: 'claude-sonnet-5' });
  });

  it('returns null when no transcript row matches deps.projectPath', () => {
    writeTranscript('-other/session.jsonl', [
      { type: 'assistant', cwd: '/some/other/project', timestamp: new Date().toISOString(), message: { model: 'claude-sonnet-5' } }
    ]);
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() - 1000 }), null);
  });

  it('skips a file whose mtime is older than startedAtMs', () => {
    const file = writeTranscript('-project/session.jsonl', [
      { type: 'assistant', cwd: '/project', timestamp: new Date().toISOString(), message: { model: 'claude-sonnet-5' } }
    ]);
    const old = Date.now() - 60 * 60 * 1000;
    fs.utimesSync(file, old / 1000, old / 1000);
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs: Date.now() }), null);
  });

  it('PRR-A round 6: a line carrying a DIFFERENT cwd than deps.projectPath voids the whole file, even when another line matches', () => {
    const startedAtMs = startedAtMsAgo(1000);
    writeTranscript('-mixed/session.jsonl', [
      { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-sonnet-5' } },
      { type: 'assistant', cwd: '/some/other/project', timestamp: new Date(startedAtMs + 300).toISOString(), message: { model: 'claude-sonnet-5' } }
    ]);
    assert.equal(reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs }), null);
  });

  it('PRR-A round 6 regression: a rapid relaunch never admits the PREVIOUS session\'s transcript file, even one written 2s before the new launch', () => {
    const now = Date.now();
    const file = writeTranscript('-project/session.jsonl', [
      { type: 'assistant', cwd: '/project', sessionId: 'PREVIOUS-SESSION', timestamp: new Date(now - 2000).toISOString(), message: { model: 'desired-model' } }
    ]);
    fs.utimesSync(file, (now - 2000) / 1000, (now - 2000) / 1000);
    const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs: now });
    assert.equal(result, null, 'the previous session\'s transcript must never be mistaken for the new launch\'s');
  });

  describe('PRR-A round 7: excludeSessionIds + same-second ambiguity', () => {
    it('excludes a file by its own basename even when its timestamp would otherwise match', () => {
      const now = Date.now();
      const file = writeTranscript('-project/sess-previous.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(now + 500).toISOString(), message: { model: 'desired-model' } }
      ]);
      fs.utimesSync(file, (now + 500) / 1000, (now + 500) / 1000);
      const result = reconciler._readClaudeActiveModel({
        claudeHome: tmpHome, projectPath: '/project', startedAtMs: now, excludeSessionIds: new Set(['sess-previous'])
      });
      assert.equal(result, null);
    });

    it('fails closed on a same-second candidate when startedAtMs is second-aligned and no disambiguator is supplied', () => {
      const secondAligned = Math.floor(Date.now() / 1000) * 1000;
      const file = writeTranscript('-project/session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(secondAligned + 700).toISOString(), message: { model: 'claude-sonnet-5' } }
      ]);
      fs.utimesSync(file, secondAligned / 1000, secondAligned / 1000);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned });
      assert.equal(result, null, 'a same-second candidate with no engineSessionId/excludeSessionIds must be ambiguous, not admitted');
    });

    it('does NOT fail closed on the same same-second candidate once excludeSessionIds is supplied (even empty)', () => {
      const secondAligned = Math.floor(Date.now() / 1000) * 1000;
      const file = writeTranscript('-project/session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(secondAligned + 700).toISOString(), message: { model: 'claude-sonnet-5' } }
      ]);
      fs.utimesSync(file, secondAligned / 1000, secondAligned / 1000);
      const result = reconciler._readClaudeActiveModel({
        claudeHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned, excludeSessionIds: new Set()
      });
      assert.deepEqual(result, { engine: 'claude', model: 'claude-sonnet-5' });
    });

    it('does NOT fail closed on the same same-second candidate once engineSessionId is supplied and matches the basename', () => {
      const secondAligned = Math.floor(Date.now() / 1000) * 1000;
      const file = writeTranscript('-project/fresh-session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(secondAligned + 700).toISOString(), message: { model: 'claude-sonnet-5' } }
      ]);
      fs.utimesSync(file, secondAligned / 1000, secondAligned / 1000);
      const result = reconciler._readClaudeActiveModel({
        claudeHome: tmpHome, projectPath: '/project', startedAtMs: secondAligned, engineSessionId: 'fresh-session'
      });
      assert.deepEqual(result, { engine: 'claude', model: 'claude-sonnet-5' });
    });
  });

  describe('PRR-A Round 4: minRecordTimestampMs (#2598)', () => {
    it('a record BEFORE minRecordTimestampMs cannot supply the model, even though the file otherwise clears every identity check', () => {
      const startedAtMs = startedAtMsAgo(10000);
      const cutoff = Date.now() - 3000;
      writeTranscript('-project/session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-opus-4-8' } }
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs, minRecordTimestampMs: cutoff });
      assert.equal(result, null, 'the only record on file predates the cutoff, so there is nothing to confirm against');
    });

    it('a record AT/AFTER minRecordTimestampMs supplies the model, even when the file\'s FIRST line (its identity) predates the cutoff', () => {
      const startedAtMs = startedAtMsAgo(10000);
      const cutoff = Date.now() - 3000;
      writeTranscript('-project/session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-opus-4-8' } },
        { type: 'assistant', cwd: '/project', timestamp: new Date(cutoff + 500).toISOString(), message: { model: 'claude-sonnet-5' } }
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs, minRecordTimestampMs: cutoff });
      assert.deepEqual(result, { engine: 'claude', model: 'claude-sonnet-5' }, 'the file\'s identity (firstTs) is unaffected by minRecordTimestampMs — only which record may supply the model');
    });

    it('omitted minRecordTimestampMs behaves exactly as before — the last-mentioned model wins regardless of its own timestamp', () => {
      const startedAtMs = startedAtMsAgo(10000);
      writeTranscript('-project/session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-opus-4-8' } }
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
      assert.deepEqual(result, { engine: 'claude', model: 'claude-opus-4-8' });
    });
  });

  describe('PRR-A Round 7: the real /model two-row exchange (#2598) — verified against a live Claude Code v2.1.283 probe on this host', () => {
    // The exact shapes a live `claude v2.1.283` probe wrote on this host
    // (SessionStart/last-prompt/cost-state housekeeping rows omitted —
    // irrelevant to this reader): a SUCCEEDED `/model claude-sonnet-4-6`
    // writes two `type: "user"` rows with NO `commandRun` field at all; a
    // REJECTED `/model bogus-nonexistent-model-xyz` writes two
    // `type: "system", subtype: "local_command"` rows, and `commandRun`
    // appears ONLY on the rejection's own stdout row — naming the id that
    // was REJECTED, not applied.
    function succeededInvocation(ts, modelId, uuid) {
      return {
        type: 'user', uuid, timestamp: ts, cwd: '/project',
        message: { role: 'user', content: `<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>${modelId}</command-args>` }
      };
    }
    function succeededConfirmation(ts, parentUuid, uuid) {
      return {
        type: 'user', uuid, parentUuid, timestamp: ts, cwd: '/project',
        message: { role: 'user', content: '<local-command-stdout>Set model to `Sonnet 4.6` and saved as your default for new sessions</local-command-stdout>' }
      };
    }
    function rejectedInvocation(ts, modelId, uuid) {
      return {
        type: 'system', subtype: 'local_command', uuid, timestamp: ts, cwd: '/project', level: 'info', isMeta: false,
        content: `<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>${modelId}</command-args>`
      };
    }
    function rejectedConfirmation(ts, parentUuid, uuid, modelId) {
      return {
        type: 'system', subtype: 'local_command', uuid, parentUuid, timestamp: ts, cwd: '/project', level: 'info', isMeta: false,
        content: `<local-command-stdout>Model '${modelId}' not found</local-command-stdout>`,
        commandRun: { command: 'model', args: modelId }
      };
    }

    it('reads the model once a SUCCEEDED /model exchange confirms it, with no assistant row in the file at all', () => {
      const startedAtMs = startedAtMsAgo(10000);
      writeTranscript('-project/session.jsonl', [
        succeededInvocation(new Date(startedAtMs + 200).toISOString(), 'claude-sonnet-5', 'inv-1'),
        succeededConfirmation(new Date(startedAtMs + 201).toISOString(), 'inv-1', 'conf-1')
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
      assert.deepEqual(result, { engine: 'claude', model: 'claude-sonnet-5' });
    });

    it('a REJECTED /model exchange never supplies the rejected model — the exact real bug a prior version of this reader had (trusting commandRun.args, present only on the rejection)', () => {
      const startedAtMs = startedAtMsAgo(10000);
      writeTranscript('-project/session.jsonl', [
        rejectedInvocation(new Date(startedAtMs + 200).toISOString(), 'bogus-nonexistent-model-xyz', 'inv-1'),
        rejectedConfirmation(new Date(startedAtMs + 201).toISOString(), 'inv-1', 'conf-1', 'bogus-nonexistent-model-xyz')
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
      assert.equal(result, null, 'a rejected switch must never be read as the applied model, however confidently commandRun names it');
    });

    it('a REJECTED exchange followed by a SUCCEEDED one (the real sequence this host\'s own probe produced) reads only the succeeded model', () => {
      const startedAtMs = startedAtMsAgo(10000);
      writeTranscript('-project/session.jsonl', [
        succeededInvocation(new Date(startedAtMs + 200).toISOString(), 'claude-opus-4-8', 'inv-1'),
        succeededConfirmation(new Date(startedAtMs + 201).toISOString(), 'inv-1', 'conf-1'),
        rejectedInvocation(new Date(startedAtMs + 300).toISOString(), 'bogus-nonexistent-model-xyz', 'inv-2'),
        rejectedConfirmation(new Date(startedAtMs + 301).toISOString(), 'inv-2', 'conf-2', 'bogus-nonexistent-model-xyz')
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
      assert.deepEqual(result, { engine: 'claude', model: 'claude-opus-4-8' }, 'the rejection must not overwrite the earlier succeeded model, nor supply its own');
    });

    it('a LATER succeeded /model exchange wins over an earlier assistant row, same as two assistant rows would', () => {
      const startedAtMs = startedAtMsAgo(10000);
      writeTranscript('-project/session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-opus-4-8' } },
        succeededInvocation(new Date(startedAtMs + 300).toISOString(), 'claude-sonnet-5', 'inv-1'),
        succeededConfirmation(new Date(startedAtMs + 301).toISOString(), 'inv-1', 'conf-1')
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
      assert.deepEqual(result, { engine: 'claude', model: 'claude-sonnet-5' });
    });

    it('a succeeded /model exchange is subject to the exact same minRecordTimestampMs recency scoping as an assistant row — scoped to the CONFIRMATION row\'s own timestamp', () => {
      const startedAtMs = startedAtMsAgo(10000);
      const cutoff = Date.now() - 3000;
      writeTranscript('-project/session.jsonl', [
        { type: 'assistant', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-opus-4-8' } },
        // Both rows before the cutoff — must not count as post-clear confirmation.
        succeededInvocation(new Date(startedAtMs + 300).toISOString(), 'claude-sonnet-5', 'inv-1'),
        succeededConfirmation(new Date(startedAtMs + 301).toISOString(), 'inv-1', 'conf-1')
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs, minRecordTimestampMs: cutoff });
      assert.equal(result, null, 'the exchange predates the cutoff, same as a stale assistant row would');
    });

    it('an invocation row with no matching confirmation row at all never supplies a model', () => {
      const startedAtMs = startedAtMsAgo(10000);
      writeTranscript('-project/session.jsonl', [
        succeededInvocation(new Date(startedAtMs + 200).toISOString(), 'claude-sonnet-5', 'inv-1')
        // No confirmation row ever arrives — the command may still be in flight.
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
      assert.equal(result, null);
    });

    it('a confirmation-shaped row whose parentUuid matches nothing pending is ignored, not mistaken for an unrelated command\'s result', () => {
      const startedAtMs = startedAtMsAgo(10000);
      writeTranscript('-project/session.jsonl', [
        {
          type: 'user', uuid: 'orphan', parentUuid: 'nothing-pending', cwd: '/project', timestamp: new Date(startedAtMs + 200).toISOString(),
          message: { role: 'user', content: '<local-command-stdout>Set model to `Sonnet 4.6` and saved as your default for new sessions</local-command-stdout>' }
        }
      ]);
      const result = reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
      assert.equal(result, null);
    });
  });

  describe('a message Claude Code wrote itself (#4056)', () => {
    const startedAtMs = startedAtMsAgo(10000);
    const at = (ms, row) => ({ cwd: '/project', timestamp: new Date(startedAtMs + ms).toISOString(), ...row });
    const answer = (ms, model) => at(ms, { type: 'assistant', message: { model, stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } });
    /** What Claude Code v2.1.283 records in place of an answer when a request fails. */
    const failed = (ms) => at(ms, {
      type: 'assistant', isApiErrorMessage: true, error: 'server_error',
      message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error' }] }
    });
    const activeModel = (rows) => {
      writeTranscript('-project/session.jsonl', rows);
      return reconciler._readClaudeActiveModel({ claudeHome: tmpHome, projectPath: '/project', startedAtMs });
    };

    it('leaves the model before it in effect, however many there are', () => {
      assert.deepEqual(activeModel([answer(200, 'claude-opus-5-6'), failed(300), failed(400)]), { engine: 'claude', model: 'claude-opus-5-6' });
    });

    it('leaves an accepted /model switch in effect too', () => {
      assert.deepEqual(activeModel([
        answer(200, 'claude-opus-5-6'),
        at(300, { type: 'user', uuid: 'ask', message: { content: '<command-name>/model</command-name>\n<command-args>claude-sonnet-5-6</command-args>' } }),
        at(301, { type: 'user', uuid: 'told', parentUuid: 'ask', message: { content: '<local-command-stdout>Set model to `Sonnet 5.6`</local-command-stdout>' } }),
        failed(400)
      ]), { engine: 'claude', model: 'claude-sonnet-5-6' });
    });

    it('makes the check after a launch wait, not type /model, while no answer has named a model', async () => {
      const { sent, tmux: fake } = fakeTmux();
      reconciler.setDesiredProfile('r1', { engine: 'claude', model: 'claude-opus-5-6' });
      const check = () => reconciler.reconcile('r1', 's', { tmux: fake, claudeHome: tmpHome, projectPath: '/project', startedAtMs, onlyMutateOnMismatch: true });

      assert.equal(activeModel([failed(200)]), null, 'not known yet');
      assert.equal((await check()).unobserved, true);
      activeModel([failed(200), answer(300, 'claude-opus-5-6'), failed(400)]);
      assert.equal((await check()).state, 'verified');
      assert.deepEqual(sent, [], 'nothing was typed into the session');
    });
  });
});

describe('_observeViaTrustedSource', () => {
  it('uses deps.readTrustedActiveProfile when a test supplies it, never the structured reader', async () => {
    // A projectPath that would never match any real file still returns
    // exactly what the seam says — proof the seam, not a real file lookup,
    // is what answered.
    const result = await reconciler._observeViaTrustedSource('claude', 's', {
      projectPath: '/this/path/matches/nothing/real',
      readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'from-the-seam' })
    });
    assert.deepEqual(result, { engine: 'claude', model: 'from-the-seam' });
  });

  it('returns null for an engine with neither a seam nor a structured reader', async () => {
    const result = await reconciler._observeViaTrustedSource('gemini', 's', {});
    assert.equal(result, null);
  });

  it('routes codex to the real _readCodexActiveModel when no seam is supplied', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-home-'));
    try {
      const result = await reconciler._observeViaTrustedSource('codex', 's', { codexHome: tmpHome });
      assert.equal(result, null, 'an empty codexHome genuinely has nothing to read');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

/*
 * PRR-A finding 2 on PR #2757 (#1967): "wire profile-reconciler into
 * production ... and add an integration test proving production wiring
 * converges a session." `lib/sessions.js`'s `_verifyModelAfterLaunch` is that
 * one production call site — the exact function `launchSession` schedules
 * after every launch that selected a model — and these call it directly,
 * through the real (not re-implemented) `setDesiredProfile` +
 * `reconcile` + `CLAUDE_ADAPTER` path, faking only the trusted-source read
 * (round 5) a unit test cannot have a real session file for.
 */
describe('sessions._verifyModelAfterLaunch — production wiring converges a session (#1967/#2188 PRR-A finding 2)', () => {
  const sessions = require('../lib/sessions');
  const store = require('../lib/store');

  beforeEach(() => {
    reconciler._resetForTests();
  });

  it('converges immediately when the trusted source already shows the requested model — nothing is sent', async () => {
    const { tmux, sent } = fakeTmux();
    const result = await sessions._verifyModelAfterLaunch('tmux-verify-1', 9001, 1, 'claude', 'claude-opus-5-5', {
      tmux, stillValid: () => true, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
    });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
    assert.equal(sent.length, 0);
  });

  it('converges a mismatch by sending the real explicit /model control and re-observing', async () => {
    const sent = [];
    const tmux = { sendKeysAsync(session, text) { sent.push(text); } };
    const readTrustedActiveProfile = fakeObserved([
      { engine: 'claude', model: 'claude-opus-4-8' },
      { engine: 'claude', model: 'claude-opus-5-5' }
    ]);
    const result = await sessions._verifyModelAfterLaunch('tmux-verify-2', 9002, 1, 'claude', 'claude-opus-5-5', {
      tmux, stillValid: () => true, readTrustedActiveProfile
    });
    assert.ok(sent.includes('/model claude-opus-5-5'));
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
    // The real audit trail this production call site leaves behind, keyed by
    // the exact resourceId `_verifyModelAfterLaunch` uses.
    const audit = reconciler.getAudit('session:9002');
    assert.ok(audit.some((e) => e.transition === 'requested' && e.control === 'explicitModel'));
    assert.ok(audit.some((e) => e.transition === 'verified'));
  });

  it('holds, honestly, rather than falsely verifying, when the trusted source never converges', async () => {
    const { tmux } = fakeTmux();
    const result = await sessions._verifyModelAfterLaunch('tmux-verify-3', 9003, 1, 'claude', 'claude-opus-5-5', {
      tmux, stillValid: () => true, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'some-other-model' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
  });

  it('holds for an engine with no registered adapter at all (e.g. gemini, not yet shipped) rather than silently skipping', async () => {
    const { tmux } = fakeTmux();
    const result = await sessions._verifyModelAfterLaunch('tmux-verify-4', 9004, 1, 'gemini', 'some-model', {
      tmux, stillValid: () => true, readTrustedActiveProfile: fakeObserved({ engine: 'gemini', model: 'anything' })
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
    assert.equal(result.reason, 'no control adapter is registered for engine "gemini"');
  });

  it('PRR-A finding 1, round 2: codex is a registered OBSERVATION-only adapter — verifies a match, holds (never corrects) a mismatch', async () => {
    const matching = await sessions._verifyModelAfterLaunch('tmux-verify-codex-1', 9010, 1, 'codex', 'gpt-5.6-sol', {
      tmux: fakeTmux().tmux, stillValid: () => true, readTrustedActiveProfile: fakeObserved({ engine: 'codex', model: 'gpt-5.6-sol' })
    });
    assert.equal(matching.ok, true);
    assert.equal(matching.state, 'verified');

    const { tmux, sent } = fakeTmux();
    const mismatched = await sessions._verifyModelAfterLaunch('tmux-verify-codex-2', 9011, 1, 'codex', 'gpt-5.6-sol', {
      tmux, stillValid: () => true, readTrustedActiveProfile: fakeObserved({ engine: 'codex', model: 'gpt-6-luna' })
    });
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.state, 'hold');
    assert.equal(sent.length, 0, 'the codex adapter claims no controls — it never sends anything, even on a mismatch');
  });

  it('never throws out of the launch path, even if the trusted-source read itself throws', async () => {
    const { tmux } = fakeTmux();
    const readTrustedActiveProfile = async () => { throw new Error('session file is unavailable'); };
    const result = await sessions._verifyModelAfterLaunch('tmux-verify-5', 9005, 1, 'claude', 'claude-opus-5-5', {
      tmux, stillValid: () => true, readTrustedActiveProfile
    });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'hold');
  });

  describe('the real default stillValid check (PRR-A finding 4, round 2 on PR #2757)', () => {
    let realGetActive;
    beforeEach(() => { realGetActive = store.sessions.getActive; });
    afterEach(() => { store.sessions.getActive = realGetActive; });

    it('holds without sending anything when the active session for the project is no longer the one this call was scheduled for', async () => {
      // A relaunch landed under session id 9007 while this call (scheduled
      // for 9006) was still pending.
      store.sessions.getActive = () => ({ id: 9007 });
      const { tmux, sent } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-verify-6', 9006, 1, 'claude', 'claude-opus-5-5', {
        tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
      assert.equal(sent.length, 0, 'the superseded session must not be acted on at all');
    });

    it('proceeds normally when the active session really is the one this call was scheduled for', async () => {
      store.sessions.getActive = () => ({ id: 9008 });
      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-verify-7', 9008, 1, 'claude', 'claude-opus-5-5', {
        tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
      });
      assert.equal(result.ok, true);
      assert.equal(result.state, 'verified');
    });

    it('holds when there is no active session at all for the project (it ended, with no replacement)', async () => {
      store.sessions.getActive = () => null;
      const { tmux, sent } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-verify-8', 9009, 1, 'claude', 'claude-opus-5-5', {
        tmux, readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-4-8' })
      });
      assert.equal(result.ok, false);
      assert.equal(sent.length, 0);
    });
  });

  describe('PRR-A round 5: production path reaches the real structured-file readers (no seam) with real temporary homes', () => {
    let tmpCodexHome;
    let tmpClaudeHome;
    beforeEach(() => {
      tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-home-'));
      tmpClaudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-claude-home-'));
    });
    afterEach(() => {
      fs.rmSync(tmpCodexHome, { recursive: true, force: true });
      fs.rmSync(tmpClaudeHome, { recursive: true, force: true });
    });

    it('converges to "verified" ONLY from a matching real codex rollout file, with no readTrustedActiveProfile seam at all', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const rollout = path.join(tmpCodexHome, 'sessions', '2026', '10', '31', 'rollout-test.jsonl');
      fs.mkdirSync(path.dirname(rollout), { recursive: true });
      fs.writeFileSync(rollout, [
        JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/fixture/project', timestamp: new Date(startedAtMs + 200).toISOString() } }),
        JSON.stringify({ type: 'turn_context', payload: { cwd: '/fixture/project', model: 'gpt-5.6-sol' } })
      ].join('\n') + '\n');

      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-codex-prod', 9020, 1, 'codex', 'gpt-5.6-sol', {
        tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project', startedAtMs
      });
      assert.equal(result.ok, true);
      assert.equal(result.state, 'verified');
    });

    it('stays "held" on a model mismatch in the real codex rollout file', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const rollout = path.join(tmpCodexHome, 'sessions', '2026', '10', '31', 'rollout-test.jsonl');
      fs.mkdirSync(path.dirname(rollout), { recursive: true });
      fs.writeFileSync(rollout, [
        JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/fixture/project', timestamp: new Date(startedAtMs + 200).toISOString() } }),
        JSON.stringify({ type: 'turn_context', payload: { cwd: '/fixture/project', model: 'gpt-6-luna' } })
      ].join('\n') + '\n');

      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-codex-prod-2', 9021, 1, 'codex', 'gpt-5.6-sol', {
        tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project', startedAtMs
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
    });

    it('stays "held" when the rollout file\'s cwd does not match the project path', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const rollout = path.join(tmpCodexHome, 'sessions', '2026', '10', '31', 'rollout-test.jsonl');
      fs.mkdirSync(path.dirname(rollout), { recursive: true });
      fs.writeFileSync(rollout, [
        JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/some/other/project', timestamp: new Date(startedAtMs + 200).toISOString() } }),
        JSON.stringify({ type: 'turn_context', payload: { cwd: '/some/other/project', model: 'gpt-5.6-sol' } })
      ].join('\n') + '\n');

      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-codex-prod-3', 9022, 1, 'codex', 'gpt-5.6-sol', {
        tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project', startedAtMs
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
    });

    it('stays "held" when the rollout file is stale relative to startedAtMs', async () => {
      const rollout = path.join(tmpCodexHome, 'sessions', '2026', '10', '31', 'rollout-test.jsonl');
      fs.mkdirSync(path.dirname(rollout), { recursive: true });
      fs.writeFileSync(rollout, [
        JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/fixture/project', timestamp: new Date().toISOString() } }),
        JSON.stringify({ type: 'turn_context', payload: { cwd: '/fixture/project', model: 'gpt-5.6-sol' } })
      ].join('\n') + '\n');
      const old = Date.now() - 60 * 60 * 1000;
      fs.utimesSync(rollout, old / 1000, old / 1000);

      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-codex-prod-4', 9023, 1, 'codex', 'gpt-5.6-sol', {
        tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project', startedAtMs: Date.now()
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
    });

    it('stays "held" when no rollout file exists at all', async () => {
      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-codex-prod-5', 9024, 1, 'codex', 'gpt-5.6-sol', {
        tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project', startedAtMs: Date.now() - 1000
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
    });

    it('PRR-A round 6 regression: a rapid relaunch never converges from the PREVIOUS codex session\'s rollout file', async () => {
      const now = Date.now();
      const rollout = path.join(tmpCodexHome, 'sessions', '2026', '10', '31', 'rollout-previous.jsonl');
      fs.mkdirSync(path.dirname(rollout), { recursive: true });
      fs.writeFileSync(rollout, [
        JSON.stringify({ type: 'session_meta', payload: { id: 'PREVIOUS-SESSION', cwd: '/fixture/project', timestamp: new Date(now - 2000).toISOString() } }),
        JSON.stringify({ type: 'turn_context', payload: { cwd: '/fixture/project', model: 'desired-model' } })
      ].join('\n') + '\n');
      fs.utimesSync(rollout, (now - 2000) / 1000, (now - 2000) / 1000);

      const { tmux, sent } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-codex-rapid', 9028, 1, 'codex', 'desired-model', {
        tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project', startedAtMs: now
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
      assert.equal(sent.length, 0, 'the codex adapter never mutates, matching or not');
      assert.equal(reconciler.getAdmissionState('session:9028'), 'held');
    });

    it('converges to "verified" ONLY from a matching real claude transcript file, with no readTrustedActiveProfile seam at all', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const transcript = path.join(tmpClaudeHome, 'projects', '-fixture-project', 'session.jsonl');
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, [
        JSON.stringify({ type: 'assistant', cwd: '/fixture/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-sonnet-5' } })
      ].join('\n') + '\n');

      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-claude-prod', 9025, 1, 'claude', 'claude-sonnet-5', {
        tmux, stillValid: () => true, claudeHome: tmpClaudeHome, projectPath: '/fixture/project', startedAtMs
      });
      assert.equal(result.ok, true);
      assert.equal(result.state, 'verified');
    });

    it('stays "held" on a model mismatch in the real claude transcript file', async () => {
      const startedAtMs = startedAtMsAgo(1000);
      const transcript = path.join(tmpClaudeHome, 'projects', '-fixture-project', 'session.jsonl');
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, [
        JSON.stringify({ type: 'assistant', cwd: '/fixture/project', timestamp: new Date(startedAtMs + 200).toISOString(), message: { model: 'claude-opus-4-8' } })
      ].join('\n') + '\n');

      const { tmux, sent } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-claude-prod-2', 9026, 1, 'claude', 'claude-sonnet-5', {
        tmux, stillValid: () => true, claudeHome: tmpClaudeHome, projectPath: '/fixture/project', startedAtMs
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
      assert.ok(sent.some((e) => e.text === '/model claude-sonnet-5'), 'a genuine (observed, non-null) mismatch still attempts the real control');
    });

    it('stays "held" when no claude transcript file exists at all', async () => {
      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-claude-prod-3', 9027, 1, 'claude', 'claude-sonnet-5', {
        tmux, stillValid: () => true, claudeHome: tmpClaudeHome, projectPath: '/fixture/project', startedAtMs: Date.now() - 1000
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
    });

    it('PRR-A round 6 regression: a rapid relaunch never converges from the PREVIOUS claude session\'s transcript file', async () => {
      const now = Date.now();
      const transcript = path.join(tmpClaudeHome, 'projects', '-fixture-project', 'session-previous.jsonl');
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, [
        JSON.stringify({ type: 'assistant', cwd: '/fixture/project', sessionId: 'PREVIOUS-SESSION', timestamp: new Date(now - 2000).toISOString(), message: { model: 'desired-model' } })
      ].join('\n') + '\n');
      fs.utimesSync(transcript, (now - 2000) / 1000, (now - 2000) / 1000);

      const { tmux } = fakeTmux();
      const result = await sessions._verifyModelAfterLaunch('tmux-claude-rapid', 9029, 1, 'claude', 'desired-model', {
        tmux, stillValid: () => true, claudeHome: tmpClaudeHome, projectPath: '/fixture/project', startedAtMs: now
      });
      assert.equal(result.ok, false);
      assert.equal(result.state, 'hold');
      assert.equal(reconciler.getAdmissionState('session:9029'), 'held');
    });
  });
});

/*
 * PRR-A round 7 on PR #2757: the two production-wiring regressions named
 * explicitly in the dispatch — a real SQLite `started_at` string parsed
 * under a non-UTC host TZ, and a same-second rapid relaunch disambiguated
 * by the pre-spawn `excludeSessionIds` snapshot `launchSession` now takes
 * (standing in here for the DB's own second-resolution `started_at`
 * fallback, which is exactly the case `excludeSessionIds` has to cover).
 */
describe('sessions._verifyModelAfterLaunch — PRR-A round 7 regressions on PR #2757', () => {
  const sessions = require('../lib/sessions');
  let tmpCodexHome;
  let originalTz;

  beforeEach(() => {
    reconciler._resetForTests();
    tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-home-'));
    originalTz = process.env.TZ;
  });
  afterEach(() => {
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    process.env.TZ = originalTz;
  });

  it('a real SQLite started_at string parses as UTC under a non-UTC host TZ, so a genuine record 1s later still verifies', async () => {
    process.env.TZ = 'America/Los_Angeles';
    const rollout = path.join(tmpCodexHome, 'sessions', 'rollout-test.jsonl');
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    fs.writeFileSync(rollout, [
      JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/fixture/project', timestamp: '2026-10-31T19:00:01.000Z' } }),
      JSON.stringify({ type: 'turn_context', payload: { cwd: '/fixture/project', model: 'gpt-5.6-sol' } })
    ].join('\n') + '\n');
    const mtimeSec = Date.parse('2026-10-31T19:00:01.000Z') / 1000;
    fs.utimesSync(rollout, mtimeSec, mtimeSec);

    // The exact fallback path: a bare SQLite UTC string, run through
    // parseLaunchTimestampMs rather than bare Date.parse.
    const startedAtMs = reconciler.parseLaunchTimestampMs('2026-10-31 19:00:00');
    const { tmux } = fakeTmux();
    const result = await sessions._verifyModelAfterLaunch('tmux-tz-regress', 9040, 1, 'codex', 'gpt-5.6-sol', {
      tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project', startedAtMs
    });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified', 'must not be rejected as if the record predated the launch by 7 hours');
  });

  it('a same-second rapid relaunch excludes the PRIOR session\'s own rollout file via excludeSessionIds, staying held until the NEW session\'s own record appears', async () => {
    // Only the second-resolution SQLite fallback timestamp is available
    // here — exactly the case excludeSessionIds exists to cover, since the
    // floored second cannot by itself tell two same-second files apart.
    const secondAligned = Math.floor(Date.now() / 1000) * 1000;
    const priorFile = path.join(tmpCodexHome, 'sessions', 'rollout-prior.jsonl');
    fs.mkdirSync(path.dirname(priorFile), { recursive: true });
    fs.writeFileSync(priorFile, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'PRIOR-SESSION', cwd: '/fixture/project', timestamp: new Date(secondAligned + 100).toISOString() } }),
      JSON.stringify({ type: 'turn_context', payload: { cwd: '/fixture/project', model: 'stale-model' } })
    ].join('\n') + '\n');
    fs.utimesSync(priorFile, (secondAligned + 100) / 1000, (secondAligned + 100) / 1000);

    const { tmux, sent } = fakeTmux();
    const held = await sessions._verifyModelAfterLaunch('tmux-rapid-regress', 9041, 1, 'codex', 'desired-model', {
      tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project',
      startedAtMs: secondAligned, excludeSessionIds: new Set(['PRIOR-SESSION'])
    });
    assert.equal(held.ok, false);
    assert.equal(held.state, 'hold');
    assert.equal(sent.length, 0, 'the codex adapter never mutates, and the prior session\'s file must never be read as the new one\'s');
    assert.equal(reconciler.getAdmissionState('session:9041'), 'held');

    // The NEW session's own record appears, written at +700ms in the SAME
    // clock second as the excluded prior one.
    const newFile = path.join(tmpCodexHome, 'sessions', 'rollout-new.jsonl');
    fs.writeFileSync(newFile, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'NEW-SESSION', cwd: '/fixture/project', timestamp: new Date(secondAligned + 700).toISOString() } }),
      JSON.stringify({ type: 'turn_context', payload: { cwd: '/fixture/project', model: 'desired-model' } })
    ].join('\n') + '\n');
    fs.utimesSync(newFile, (secondAligned + 700) / 1000, (secondAligned + 700) / 1000);
    const converged = await sessions._verifyModelAfterLaunch('tmux-rapid-regress', 9041, 1, 'codex', 'desired-model', {
      tmux, stillValid: () => true, codexHome: tmpCodexHome, projectPath: '/fixture/project',
      startedAtMs: secondAligned, excludeSessionIds: new Set(['PRIOR-SESSION'])
    });
    assert.equal(converged.ok, true);
    assert.equal(converged.state, 'verified');
  });
});

/*
 * PRR-A round 6 on PR #2757: `_scheduleModelReconciliation`'s bounded
 * observation retry. A `null`/unobserved first check must hold quietly (no
 * mutating `tmux.sendKeysAsync` call, exactly the gap BLOCKING 2 closes) and, if
 * the structured record appears before the retry budget runs out, converge
 * to `verified` and release `_modelAdmissionBlock` — proven here with real
 * `delayMs`/`maxAttempts` so the test runs deterministically without the
 * real 6-second production delay.
 */
describe('_scheduleModelReconciliation: bounded retry on an unobserved record (PRR-A round 6 on PR #2757)', () => {
  const sessions = require('../lib/sessions');
  const store = require('../lib/store');
  let realGetActive;

  beforeEach(() => {
    reconciler._resetForTests();
    realGetActive = store.sessions.getActive;
  });
  afterEach(() => {
    store.sessions.getActive = realGetActive;
  });

  it('check 1 unobserved (0 sendKeys, admission held) converges to verified once the record appears before check 2', async () => {
    store.sessions.getActive = () => ({ id: 9030 });
    const { tmux, sent } = fakeTmux();
    let calls = 0;
    const readTrustedActiveProfile = async () => {
      calls += 1;
      if (calls === 1) return null;
      // Reaching the SECOND call is itself the deterministic proof that
      // check 1's whole attempt (including `reconcile`'s own admission-state
      // write) already finished — no sleep/race needed to prove the ordering.
      assert.equal(reconciler.getAdmissionState('session:9030'), 'held');
      assert.equal(sent.length, 0, 'an unobserved check 1 must never mutate');
      return { engine: 'claude', model: 'claude-sonnet-5' };
    };
    const result = await sessions._scheduleModelReconciliation('tmux-retry-1', 9030, 1, 'claude', 'claude-sonnet-5', {
      tmux, stillValid: () => true, readTrustedActiveProfile, delayMs: 5, maxAttempts: 3
    });
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
    assert.equal(calls, 2, 'converged on the second attempt, once the record appeared');
    assert.equal(sent.length, 0, 'convergence came from observation alone — nothing was ever sent');
    assert.equal(reconciler.getAdmissionState('session:9030'), 'verified');
  });

  it('gives up after maxAttempts and stays held when the record never appears', async () => {
    store.sessions.getActive = () => ({ id: 9031 });
    const { tmux, sent } = fakeTmux();
    let calls = 0;
    const readTrustedActiveProfile = async () => { calls += 1; return null; };
    const result = await sessions._scheduleModelReconciliation('tmux-retry-2', 9031, 1, 'claude', 'claude-sonnet-5', {
      tmux, stillValid: () => true, readTrustedActiveProfile, delayMs: 5, maxAttempts: 3
    });
    assert.equal(result.ok, false);
    assert.equal(result.unobserved, true);
    assert.equal(calls, 3, 'stopped at exactly maxAttempts');
    assert.equal(sent.length, 0);
    assert.equal(reconciler.getAdmissionState('session:9031'), 'held');
  });

  it('stops retrying once the session has been superseded, even with attempts remaining', async () => {
    let active = { id: 9032 };
    store.sessions.getActive = () => active;
    const { tmux } = fakeTmux();
    let calls = 0;
    const readTrustedActiveProfile = async () => {
      calls += 1;
      active = { id: 9999 }; // a relaunch landed under a new session id after check 1.
      return null;
    };
    const result = await sessions._scheduleModelReconciliation('tmux-retry-3', 9032, 1, 'claude', 'claude-sonnet-5', {
      tmux, stillValid: () => true, readTrustedActiveProfile, delayMs: 5, maxAttempts: 5
    });
    assert.equal(result.ok, false);
    assert.equal(calls, 1, 'never retried past the supersession');
  });
});

/*
 * PRR-A finding 1, round 2 on PR #2757 (#2188): the model-admission block
 * actually wired into the startup admission gate (#1633,
 * `startupReadiness`/`activeStartupReadiness`) and into `injectCommand` —
 * per PM's scope ruling, both already live in lib/sessions.js, no new files
 * needed. `_modelAdmissionBlock` is the single predicate both read.
 */
describe('model admission (lib/sessions.js, PRR-A finding 1 round 2)', () => {
  const sessions = require('../lib/sessions');
  const store = require('../lib/store');

  beforeEach(() => {
    reconciler._resetForTests();
  });

  /** A minimal launch-sequence fixture `startupReadiness` can read without touching the DB. */
  function fakeSequence(sessionId, overrides = {}) {
    return {
      id: 1, sessionId, revision: 1, applicability: 'not-applicable',
      cursor: 0, unreadyAt: null, readyAt: '2026-01-01T00:00:00Z',
      recovery: 'none', preflight: null, recoveryClearedAt: null,
      ...overrides
    };
  }

  describe('_modelAdmissionBlock', () => {
    it('is null when no model was ever requested for this session', () => {
      // A REAL (empty) store, not an uninitialized one: round 3 makes a
      // genuine query FAILURE fail closed, which this must not be — an
      // uninitialized store throws for a different reason than "no rows",
      // and conflating the two would make this test pass for the wrong one.
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      try {
        assert.equal(sessions._modelAdmissionBlock(90001), null);
      } finally {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('is null once the in-memory reconciler state is "verified"', async () => {
      reconciler.setDesiredProfile('session:90002', { engine: 'claude', model: 'claude-opus-5-5' });
      await reconciler.reconcile('session:90002', 's', { readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' }) });
      assert.equal(sessions._modelAdmissionBlock(90002), null);
    });

    it('is "model-unverified" once the in-memory reconciler state is "held"', async () => {
      reconciler.setDesiredProfile('session:90003', { engine: 'claude', model: 'claude-opus-5-5' });
      await reconciler.reconcile('session:90003', 's', { readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'wrong-model' }) });
      assert.equal(sessions._modelAdmissionBlock(90003), 'model-unverified');
    });

    it('falls back to the durable activity_log after an in-memory reset — "verified" survives it', async () => {
      // Real store, so activity.log actually persists rather than no-opping.
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      try {
        const project = store.projects.create({ name: 'admission-durable', path: tmpDir, engine: 'claude' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'admission-durable' });
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-requested',
          detail: { engine: 'claude', model: 'claude-opus-5-5', confirmedSelectableAtLaunch: true }
        });
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
          detail: { engine: 'claude', model: 'claude-opus-5-5', ok: true, state: 'verified' }
        });
        // Simulates a process restart: the in-memory reconciler map is gone,
        // but the durable rows just written above are not (PM's ruling calls
        // this `profileReconciler.reset(...)`; no such per-resource reset
        // exists on this module, so `_resetForTests()` — clearing ALL
        // in-memory state — is the faithful stand-in for "the process
        // restarted," which is the actual scenario being proven).
        reconciler._resetForTests();
        assert.equal(sessions._modelAdmissionBlock(session.id), null);
      } finally {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('falls back to the durable activity_log after an in-memory reset — "pending" survives it when no verification row exists yet', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      try {
        const project = store.projects.create({ name: 'admission-durable-pending', path: tmpDir, engine: 'claude' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'admission-durable-pending' });
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-requested',
          detail: { engine: 'claude', model: 'claude-opus-5-5', confirmedSelectableAtLaunch: true }
        });
        reconciler._resetForTests();
        assert.equal(sessions._modelAdmissionBlock(session.id), 'model-verification-pending');
      } finally {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('falls back to the durable activity_log — "held" survives it when the latest verification row says ok: false', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      try {
        const project = store.projects.create({ name: 'admission-durable-held', path: tmpDir, engine: 'claude' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'admission-durable-held' });
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
          detail: { engine: 'claude', model: 'claude-opus-5-5', ok: false, state: 'hold' }
        });
        reconciler._resetForTests();
        assert.equal(sessions._modelAdmissionBlock(session.id), 'model-unverified');
      } finally {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('#3257: re-checks and clears a Codex launch that stayed unobserved, once a rollout file now exists with the matching model', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-codex-recheck-'));
      const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-codex-home-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      const realCodexHomeEnv = process.env.CODEX_HOME;
      process.env.CODEX_HOME = codexHome;
      try {
        const project = store.projects.create({ name: 'admission-codex-recheck', path: tmpDir, engine: 'codex' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'codex', tmuxSession: 'admission-codex-recheck' });
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
          detail: { engine: 'codex', model: 'gpt-6-luna', effort: 'medium', ok: false, state: 'hold', observed: null }
        });
        reconciler._resetForTests();
        // Before the rollout file exists at all: still held, exactly as
        // before this car — turn 1 genuinely has not run yet.
        assert.equal(sessions._modelAdmissionBlock(session.id), 'model-unverified');

        // Turn 1 finally runs (the #3257 pane-id fix is what let the native
        // startupControl fire reach it) and Codex writes its rollout file —
        // nothing re-ran `_verifyModelAfterLaunch` for this; the file simply
        // now exists where it didn't a moment ago.
        const activeNow = store.sessions.getActive(project.id);
        const startedAtMs = reconciler.parseLaunchTimestampMs(activeNow.startedAt);
        const rolloutPath = path.join(codexHome, 'sessions', '2026/11/26/rollout-admission.jsonl');
        fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
        // +2000, not +200: `startedAtMs` here is SQLite's own second-resolution
        // `datetime('now')`, so it IS second-aligned, and `_readCodexActiveModel`'s
        // own same-second ambiguity guard treats anything inside
        // `[startedAtMs, startedAtMs + 1000)` as unresolvable with no
        // `engineSessionId`/`excludeSessionIds` to disambiguate it (neither is
        // available to this recheck, which only knows the durable row).
        fs.writeFileSync(rolloutPath, [
          JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: tmpDir, timestamp: new Date(startedAtMs + 2000).toISOString() } }),
          JSON.stringify({ type: 'turn_context', payload: { cwd: tmpDir, model: 'gpt-6-luna' } })
        ].join('\n') + '\n');
        const mtime = (startedAtMs + 2000) / 1000;
        fs.utimesSync(rolloutPath, mtime, mtime);

        assert.equal(sessions._modelAdmissionBlock(session.id), null, 'admits the session once the rollout file confirms the model');

        // Not `rows[0]`: `store.activity.query`'s `ORDER BY created_at DESC`
        // has no tiebreaker, and this row and the original one can land in
        // the same second's resolution in a fast test run — a pre-existing
        // store property, nothing this recheck caused. What this asserts is
        // its own: a fresh, durable `ok: true` row actually exists, not just
        // an in-memory flip nothing else could ever see after a restart.
        const rows = store.activity.query({ sessionId: session.id, eventType: 'session.model-launch-verified' });
        assert.ok(
          rows.some((r) => r.detail && r.detail.ok === true && r.detail.model === 'gpt-6-luna'),
          'a fresh ok:true row for the matched model is logged, not just an in-memory flip'
        );

        // And it stays admitted afterward without re-scanning the filesystem
        // — the in-memory admission state is now "verified".
        fs.rmSync(rolloutPath);
        assert.equal(sessions._modelAdmissionBlock(session.id), null);
      } finally {
        if (realCodexHomeEnv === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = realCodexHomeEnv;
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(codexHome, { recursive: true, force: true });
      }
    });

    it('#3257: a confirmed mismatch (observed is not null) is never second-guessed by the recheck — stays "model-unverified" even if a later file would now match', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-codex-mismatch-'));
      const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-codex-mismatch-home-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      const realCodexHomeEnv = process.env.CODEX_HOME;
      process.env.CODEX_HOME = codexHome;
      try {
        const project = store.projects.create({ name: 'admission-codex-mismatch', path: tmpDir, engine: 'codex' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'codex', tmuxSession: 'admission-codex-mismatch' });
        // observed is NOT null here — a real, confirmed mismatch from a prior
        // reconciliation attempt, not "never got to check."
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-verified',
          detail: { engine: 'codex', model: 'gpt-6-luna', ok: false, state: 'hold', observed: { engine: 'codex', model: 'some-other-model' } }
        });
        reconciler._resetForTests();

        const activeNow = store.sessions.getActive(project.id);
        const startedAtMs = reconciler.parseLaunchTimestampMs(activeNow.startedAt);
        const rolloutPath = path.join(codexHome, 'sessions', '2026/11/26/rollout-mismatch.jsonl');
        fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
        fs.writeFileSync(rolloutPath, [
          JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: tmpDir, timestamp: new Date(startedAtMs + 2000).toISOString() } }),
          JSON.stringify({ type: 'turn_context', payload: { cwd: tmpDir, model: 'gpt-6-luna' } })
        ].join('\n') + '\n');
        const mtime = (startedAtMs + 2000) / 1000;
        fs.utimesSync(rolloutPath, mtime, mtime);

        assert.equal(sessions._modelAdmissionBlock(session.id), 'model-unverified', 'a confirmed prior mismatch is not re-opened by this recheck');
      } finally {
        if (realCodexHomeEnv === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = realCodexHomeEnv;
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        fs.rmSync(codexHome, { recursive: true, force: true });
      }
    });

    it('PRR-A finding 1, round 3: a model requested in memory is "model-verification-pending" even if the durable query throws — the in-memory check runs first and never reaches it', () => {
      const realQuery = store.activity.query;
      store.activity.query = () => { throw new Error('store is unavailable'); };
      try {
        reconciler.setDesiredProfile('session:999999', { engine: 'codex', model: 'gpt-5.6-sol' });
        assert.equal(sessions._modelAdmissionBlock(999999), 'model-verification-pending');
      } finally {
        store.activity.query = realQuery;
      }
    });

    it('PRR-A finding 1, round 3: startupReadiness and injectCommand both hold on that same in-memory-pending-despite-a-throwing-store case', async () => {
      const realQuery = store.activity.query;
      const realHasSession = tmux.hasSession;
      const realSendKeys = tmux.sendKeysAsync;
      store.activity.query = () => { throw new Error('store is unavailable'); };
      tmux.hasSession = () => true;
      tmux.sendKeysAsync = () => {};
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      try {
        store._setBasePath(path.join(tmpDir, 'tangleclaw'));
        store.init();
        const project = store.projects.create({ name: 'admission-throwing-query', path: tmpDir, engine: 'claude' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'admission-throwing-query' });
        reconciler.setDesiredProfile(`session:${session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });

        const readiness = sessions.startupReadiness({
          id: 1, sessionId: session.id, revision: 1, applicability: 'not-applicable',
          cursor: 0, unreadyAt: null, readyAt: '2026-01-01T00:00:00Z', recovery: 'none', preflight: null, recoveryClearedAt: null
        });
        assert.equal(readiness.state, 'starting');
        assert.equal(readiness.blocker, 'model-verification-pending');

        const injected = sessions.injectCommand('admission-throwing-query', 'hello');
        assert.equal(injected.ok, false);
        assert.equal(injected.code, 'MODEL_ADMISSION_HELD');
      } finally {
        store.activity.query = realQuery;
        tmux.hasSession = realHasSession;
        tmux.sendKeysAsync = realSendKeys;
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('PRR-A finding 1, round 3: after an in-memory reset, a throwing durable query fails CLOSED ("model-unverified"), never null', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      const realQuery = store.activity.query;
      try {
        const project = store.projects.create({ name: 'admission-reset-throwing', path: tmpDir, engine: 'claude' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'admission-reset-throwing' });
        reconciler.setDesiredProfile(`session:${session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });
        // The process "restarted": in-memory state is gone, so the early
        // check this finding just added can no longer short-circuit, and
        // the durable fallback is reached and made to fail.
        reconciler._resetForTests();
        store.activity.query = () => { throw new Error('store is unavailable'); };
        assert.equal(sessions._modelAdmissionBlock(session.id), 'model-unverified');
      } finally {
        store.activity.query = realQuery;
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('startupReadiness / activeStartupReadiness', () => {
    it('reports needs-attention with blocker "model-unverified" when the model reconciliation held', async () => {
      reconciler.setDesiredProfile('session:90010', { engine: 'claude', model: 'claude-opus-5-5' });
      await reconciler.reconcile('session:90010', 's', { readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'wrong-model' }) });
      const readiness = sessions.startupReadiness(fakeSequence(90010));
      assert.equal(readiness.state, 'needs-attention');
      assert.equal(readiness.blocker, 'model-unverified');
    });

    it('reports starting with blocker "model-verification-pending" before verification completes', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      try {
        const project = store.projects.create({ name: 'readiness-pending', path: tmpDir, engine: 'claude' });
        const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'readiness-pending' });
        store.activity.log({
          projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-requested',
          detail: { engine: 'claude', model: 'claude-opus-5-5', confirmedSelectableAtLaunch: true }
        });
        // No reconcile() has run yet — the 6-second deferred check has not fired.
        const readiness = sessions.startupReadiness(fakeSequence(session.id));
        assert.equal(readiness.state, 'starting');
        assert.equal(readiness.blocker, 'model-verification-pending');
      } finally {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('with nothing requested at all, there is no model block — confirms "pending" never spuriously holds an untouched session', () => {
      // A real (empty) store — round 3 makes a genuine query failure fail
      // closed, which an uninitialized store would now trigger for the
      // wrong reason (see the `_modelAdmissionBlock` describe's first test).
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
      try {
        const readiness = sessions.startupReadiness(fakeSequence(90011));
        assert.notEqual(readiness.blocker, 'model-verification-pending');
        assert.notEqual(readiness.blocker, 'model-unverified');
      } finally {
        store.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('a model block overrides what the sequence itself would otherwise report', async () => {
      reconciler.setDesiredProfile('session:90012', { engine: 'claude', model: 'claude-opus-5-5' });
      await reconciler.reconcile('session:90012', 's', { readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'wrong-model' }) });
      // This sequence's OWN fields say ready (readyAt set, not-applicable) —
      // the model block must still win.
      const readiness = sessions.startupReadiness(fakeSequence(90012, { readyAt: '2026-01-01T00:00:00Z' }));
      assert.equal(readiness.state, 'needs-attention');
      assert.equal(readiness.blocker, 'model-unverified');
    });

    it('allows the sequence through once the model reconciliation verifies', async () => {
      reconciler.setDesiredProfile('session:90013', { engine: 'claude', model: 'claude-opus-5-5' });
      await reconciler.reconcile('session:90013', 's', { readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' }) });
      const readiness = sessions.startupReadiness(fakeSequence(90013));
      assert.equal(readiness.state, 'ready');
      assert.equal(readiness.blocker, null);
    });
  });

  describe('injectCommand', () => {
    let tmpDir;
    before(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-admission-inject-'));
      store._setBasePath(path.join(tmpDir, 'tangleclaw'));
      store.init();
    });
    after(() => {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    let realHasSession;
    let realSendKeys;
    beforeEach(() => {
      realHasSession = tmux.hasSession;
      realSendKeys = tmux.sendKeys;
      tmux.hasSession = () => true;
      tmux.sendKeys = () => {};
    });
    afterEach(() => {
      tmux.hasSession = realHasSession;
      tmux.sendKeys = realSendKeys;
    });

    it('refuses with MODEL_ADMISSION_HELD while the launch-requested model is unverified, and allows it once verified', async () => {
      const project = store.projects.create({ name: 'inject-admission', path: path.join(tmpDir, 'inject-admission'), engine: 'claude' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'inject-admission' });
      reconciler.setDesiredProfile(`session:${session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });
      // Mirrors what launchSession itself writes right after creating the
      // session row — the durable half of "a model was requested", without
      // which a 'pending' in-memory state is indistinguishable from
      // "nothing was ever requested" (both are the Map's default miss).
      store.activity.log({
        projectId: project.id, sessionId: session.id, eventType: 'session.model-launch-requested',
        detail: { engine: 'claude', model: 'claude-opus-5-5', confirmedSelectableAtLaunch: true }
      });

      const held = sessions.injectCommand('inject-admission', 'hello');
      assert.equal(held.ok, false);
      assert.equal(held.code, 'MODEL_ADMISSION_HELD');
      assert.equal(held.modelAdmission, 'model-verification-pending');

      await reconciler.reconcile(`session:${session.id}`, 'inject-admission', {
        readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-opus-5-5' })
      });
      const allowed = sessions.injectCommand('inject-admission', 'hello');
      assert.equal(allowed.ok, true);
    });

    it('admits Claude\'s launch-owned first turn while verification is pending (#3802)', async () => {
      const project = store.projects.create({ name: 'inject-admission-launchsend', path: path.join(tmpDir, 'inject-admission-launchsend'), engine: 'claude' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'inject-admission-launchsend' });
      reconciler.setDesiredProfile(`session:${session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });
      const result = sessions.injectCommand('inject-admission-launchsend', 'hello', { launchSend: true });
      assert.equal(result.ok, true);
    });

    it('keeps an observed Claude model mismatch fail-closed even for launchSend (#3802)', async () => {
      const project = store.projects.create({ name: 'inject-admission-launchsend-mismatch', path: path.join(tmpDir, 'inject-admission-launchsend-mismatch'), engine: 'claude' });
      const session = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'inject-admission-launchsend-mismatch' });
      reconciler.setDesiredProfile(`session:${session.id}`, { engine: 'claude', model: 'claude-opus-5-5' });
      await reconciler.reconcile(`session:${session.id}`, 'inject-admission-launchsend-mismatch', {
        readTrustedActiveProfile: fakeObserved({ engine: 'claude', model: 'claude-sonnet-5' })
      });
      const result = sessions.injectCommand('inject-admission-launchsend-mismatch', 'hello', { launchSend: true });
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_ADMISSION_HELD');
      assert.equal(result.modelAdmission, 'model-unverified');
    });
  });
});
