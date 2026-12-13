'use strict';

/**
 * `options.auto` (#3282, V6-023) — the one-click intelligent-defaults wrap
 * mode. Unit-level, against `lib/wrap-steps/session-files.js`'s own
 * `_autoLeaveEnabled`/`_applyAutoLeave` (the #2076 mechanism this car widens
 * to also fire for `auto`), the same seam `test/wrap-file-ownership.test.js`
 * already uses for the pre-existing `foreignPathDefault`/`keepSessionRunning`
 * cases — this file covers only the NEW `auto` cases, not a re-run of those.
 *
 * Also covers `_applyAutoResolveRemaining` (#3692 — true unattended wrap: no
 * Include/Leave decision ever blocks the pipeline under `auto`, only a
 * secret match or a split rename does) and the untrack-offer's auto-decline
 * fallback.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { setLevel } = require('../lib/logger');

setLevel('error');

const sessionFiles = require('../lib/wrap-steps/session-files');
const untrack = require('../lib/wrap-steps/_untrack-offer');

const { _autoLeaveEnabled, _applyAutoLeave, _applyAutoResolveRemaining } = sessionFiles;

describe('#3282 _autoLeaveEnabled — options.auto', () => {
  it('returns true when auto:true with no foreignPathDefault override', () => {
    assert.equal(_autoLeaveEnabled({ auto: true }), true);
  });

  it('returns false when auto is not exactly true', () => {
    for (const value of [false, 'true', 1, null, undefined]) {
      assert.equal(_autoLeaveEnabled({ auto: value }), false, `auto: ${JSON.stringify(value)}`);
    }
  });

  it('an explicit foreignPathDefault override wins over auto, in both directions', () => {
    assert.equal(_autoLeaveEnabled({ auto: true, foreignPathDefault: 'include' }), false);
    // auto is redundant here, but explicit 'leave' still wins on its own merits.
    assert.equal(_autoLeaveEnabled({ auto: false, foreignPathDefault: 'leave' }), true);
  });

  it('reviewSessionFiles is still an unconditional veto over auto (A466-G1)', () => {
    assert.equal(_autoLeaveEnabled({ auto: true, reviewSessionFiles: true }), false);
  });

  it('auto and keepSessionRunning are independent triggers for the same outcome', () => {
    assert.equal(_autoLeaveEnabled({ auto: true, keepSessionRunning: false }), true);
    assert.equal(_autoLeaveEnabled({ auto: false, keepSessionRunning: true }), true);
  });
});

describe('#3282 _applyAutoLeave — options.auto drives the same eligible-path selection', () => {
  /** Build a minimal mock secrets object for unit-testing _applyAutoLeave. */
  function mockSecrets({ foreignUndecided = [], secretUndecided = [] } = {}) {
    return { foreignUndecided, secretUndecided };
  }

  it('auto-leaves dirty-at-launch foreign paths when auto:true', () => {
    const secrets = mockSecrets({ foreignUndecided: [{ path: 'shared.js', reason: 'dirty-at-launch' }] });
    assert.deepEqual(_applyAutoLeave({ options: { auto: true } }, secrets, {}), ['shared.js']);
  });

  it('never auto-leaves a secret-flagged path, even under auto (fail-closed on secrets)', () => {
    const secrets = mockSecrets({
      foreignUndecided: [{ path: 'creds.env', reason: 'dirty-at-launch', secretRules: ['aws-key'] }],
      secretUndecided: [{ path: 'creds.env', reason: 'dirty-at-launch', secretRules: ['aws-key'] }]
    });
    assert.deepEqual(_applyAutoLeave({ options: { auto: true } }, secrets, {}), []);
  });

  it('never overrides a path the operator already decided explicitly, even under auto', () => {
    const secrets = mockSecrets({ foreignUndecided: [{ path: 'shared.js', reason: 'dirty-at-launch' }] });
    assert.deepEqual(_applyAutoLeave({ options: { auto: true } }, secrets, { 'shared.js': 'include' }), []);
  });

  it('does not auto-leave anything when auto:true but the pipeline had no dirty-at-launch foreign paths', () => {
    const secrets = mockSecrets({ foreignUndecided: [] });
    assert.deepEqual(_applyAutoLeave({ options: { auto: true } }, secrets, {}), []);
  });
});

describe('#3692 _applyAutoResolveRemaining — true unattended wrap (no decision ever blocks it)', () => {
  function mockSecrets({ foreignUndecided = [], secretUndecided = [] } = {}) {
    return { foreignUndecided, secretUndecided };
  }

  it('auto-leaves an untracked-new path when auto:true (not just dirty-at-launch)', () => {
    const secrets = mockSecrets({ foreignUndecided: [{ path: 'new-file.txt', reason: 'untracked-new' }] });
    assert.deepEqual(_applyAutoResolveRemaining({ options: { auto: true } }, secrets, {}), ['new-file.txt']);
  });

  it('auto-leaves every other foreign reason too: predates, unknown, carries-identity, upstream-owned', () => {
    const reasons = ['predates', 'unknown', 'carries-identity', 'upstream-owned'];
    for (const reason of reasons) {
      const secrets = mockSecrets({ foreignUndecided: [{ path: `${reason}.txt`, reason }] });
      assert.deepEqual(
        _applyAutoResolveRemaining({ options: { auto: true } }, secrets, {}),
        [`${reason}.txt`],
        `reason: ${reason}`
      );
    }
  });

  it('returns nothing when auto is not enabled — this is still a per-call gate, not a standing default', () => {
    const secrets = mockSecrets({ foreignUndecided: [{ path: 'new-file.txt', reason: 'untracked-new' }] });
    assert.deepEqual(_applyAutoResolveRemaining({ options: {} }, secrets, {}), []);
  });

  it('never auto-leaves a secret-flagged path, even under auto (fail-closed on secrets — #3692 hard stop)', () => {
    const secrets = mockSecrets({
      foreignUndecided: [{ path: 'creds.env', reason: 'untracked-new', secretRules: ['aws-key'] }],
      secretUndecided: [{ path: 'creds.env', reason: 'untracked-new', secretRules: ['aws-key'] }]
    });
    assert.deepEqual(_applyAutoResolveRemaining({ options: { auto: true } }, secrets, {}), []);
  });

  it('never overrides a path the operator already decided explicitly, even under auto', () => {
    const secrets = mockSecrets({ foreignUndecided: [{ path: 'new-file.txt', reason: 'untracked-new' }] });
    assert.deepEqual(_applyAutoResolveRemaining({ options: { auto: true } }, secrets, { 'new-file.txt': 'include' }), []);
  });

  it('composes with _applyAutoLeave: dirty-at-launch and everything else can both auto-resolve in the same run', () => {
    const secrets = mockSecrets({
      foreignUndecided: [
        { path: 'dirty.js', reason: 'dirty-at-launch' },
        { path: 'new.txt', reason: 'untracked-new' }
      ]
    });
    const context = { options: { auto: true } };
    const fromDirtyPass = _applyAutoLeave(context, secrets, {});
    assert.deepEqual(fromDirtyPass, ['dirty.js']);
    const decisionsAfterFirstPass = { [fromDirtyPass[0]]: 'leave' };
    assert.deepEqual(_applyAutoResolveRemaining(context, secrets, decisionsAfterFirstPass), ['new.txt']);
  });
});

describe('#3692 the TangleClaw-state untrack offer never blocks an unattended wrap either', () => {
  it('defaults to Keep tracking (DECLINE) under auto when the operator gave no explicit answer', () => {
    const offer = untrack.resolve({
      tracked: ['.tangleclaw/memories/MEMORY.md'],
      declined: [],
      answer: untrack.ANSWERS.DECLINE // the fallback session-files.js computes when `_autoLeaveEnabled` and no explicit answer
    });
    assert.equal(offer.ask, false);
    assert.deepEqual(offer.untrack, []);
    assert.equal(offer.recordDecline, true);
  });

  it('an explicit operator answer still wins over the auto fallback', () => {
    const offer = untrack.resolve({
      tracked: ['.tangleclaw/memories/MEMORY.md'],
      declined: [],
      answer: untrack.ANSWERS.APPROVE
    });
    assert.equal(offer.ask, false);
    assert.deepEqual(offer.untrack, ['.tangleclaw/memories/MEMORY.md']);
  });
});
