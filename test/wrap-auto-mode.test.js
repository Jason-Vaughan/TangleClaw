'use strict';

/**
 * `options.auto` (#3282, V6-023) — the one-click intelligent-defaults wrap
 * mode. Unit-level, against `lib/wrap-steps/session-files.js`'s own
 * `_autoLeaveEnabled`/`_applyAutoLeave` (the #2076 mechanism this car widens
 * to also fire for `auto`), the same seam `test/wrap-file-ownership.test.js`
 * already uses for the pre-existing `foreignPathDefault`/`keepSessionRunning`
 * cases — this file covers only the NEW `auto` cases, not a re-run of those.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { setLevel } = require('../lib/logger');

setLevel('error');

const sessionFiles = require('../lib/wrap-steps/session-files');

const { _autoLeaveEnabled, _applyAutoLeave } = sessionFiles;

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
