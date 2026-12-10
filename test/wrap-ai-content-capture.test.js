'use strict';

// Regression tests for #3628 — `capturePane({ full: true })` used to blow the
// 1 MiB `execSync` default on a long-lived session and silently come back as
// `{ lines: [], alternateScreen: false }`: an ordinary-looking empty capture
// with nothing to distinguish it from the AI genuinely saying nothing.
// `lib/tmux.js` now degrades deterministically instead (a bounded tail, or a
// named `captureError` when even that overflows) and marks the result
// `truncated: true`. These tests cover the OTHER half of the fix: that
// `_captureAndValidate` (reached only through `run()`) surfaces that
// diagnostic in its blockers, rather than reporting a truncated capture as an
// indistinguishable "missing field" / "response too short".

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const logger = require('../lib/logger');
const { setLevel } = logger;

setLevel('error');

const aic = require('../lib/wrap-steps/ai-content');

describe('wrap-step ai-content — capture truncation diagnostics (#3628)', () => {
  let saved;

  beforeEach(() => {
    saved = { ...aic._internal };
    aic._internal.sendKeys = () => {};
    aic._internal.sleep = async () => {};
    aic._internal.newNonce = () => 'n0nce';
    aic._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
  });

  afterEach(() => { Object.assign(aic._internal, saved); });

  const baseCtx = (stepOverrides = {}) => ({
    project: { name: 'proj', path: '/tmp/proj' },
    session: { tmuxSession: 'sess' },
    step: {
      id: 'memory-update',
      kind: 'ai-content',
      prompt: 'write the block',
      ...stepOverrides
    },
    previousResults: [],
    staged: {}
  });

  it('names the real cause when a required captureField is missing from a truncated capture', async () => {
    aic._internal.capturePane = () => ({ lines: ['## Summary', 'x'], truncated: true });
    const ctx = baseCtx({
      captureFields: ['summary', 'nextSteps', 'learnings'],
      captureFile: undefined
    });
    const res = await aic.run(ctx);

    assert.equal(res.ok, false);
    assert.equal(res.status, 'blocked');
    assert.match(res.blockers[0], /Required captureField "nextSteps" missing or empty in AI response/);
    // The old behavior: this message alone, with no indication the capture
    // itself was incomplete — indistinguishable from the AI never answering.
    assert.match(res.blockers[0], /pane capture exceeded tmux's buffer limit/,
      'a missing-field blocker on a truncated capture must say the capture was incomplete, not just "missing"');
  });

  it('does not add a truncation note when the capture was complete (no regression on the ordinary missing-field case)', async () => {
    aic._internal.capturePane = () => ({ lines: ['## Summary', 'x'] }); // no `truncated` key at all
    const ctx = baseCtx({ captureFields: ['summary', 'nextSteps', 'learnings'] });
    const res = await aic.run(ctx);

    assert.equal(res.ok, false);
    assert.equal(res.status, 'blocked');
    assert.match(res.blockers[0], /Required captureField "nextSteps" missing or empty in AI response/);
    assert.doesNotMatch(res.blockers[0], /buffer limit/,
      'an ordinary, non-truncated missing field must not claim a buffer overflow happened');
  });

  it('names the real cause when a truncated, fieldless response reads as "too short"', async () => {
    aic._internal.capturePane = () => ({ lines: [''], truncated: true });
    const res = await aic.run(baseCtx());

    assert.equal(res.ok, false);
    assert.equal(res.status, 'blocked');
    assert.match(res.blockers[0], /AI response too short/);
    assert.match(res.blockers[0], /pane capture exceeded tmux's buffer limit/);
  });

  it('names the bounded-tail retry\'s own failure when even that overflowed (captureError set, zero lines)', async () => {
    aic._internal.capturePane = () => ({
      lines: [],
      truncated: true,
      captureError: 'tmux command output exceeded maxBuffer (500 bytes)'
    });
    const res = await aic.run(baseCtx());

    assert.equal(res.ok, false);
    assert.equal(res.status, 'blocked');
    assert.match(res.blockers[0], /AI response too short/);
    assert.match(res.blockers[0], /bounded-tail retry also failed/);
    assert.match(res.blockers[0], /exceeded maxBuffer \(500 bytes\)/,
      'the underlying tmux error message must survive into the blocker, not just a generic truncation note');
  });

  it('still succeeds when a truncated capture nonetheless has every required field — and records that it was truncated', async () => {
    aic._internal.capturePane = () => ({
      lines: ['## Summary', 'x', '', '## NextSteps', '- y', '', '## Learnings', '- none'],
      truncated: true
    });
    const ctx = baseCtx({ captureFields: ['summary', 'nextSteps', 'learnings'] });
    const res = await aic.run(ctx);

    assert.equal(res.ok, true);
    assert.equal(res.status, 'done');
    assert.equal(res.output.parsedFields.summary, 'x');
    // Observability, not a gate: a successful capture that happened to be
    // truncated is not blocked on that alone (the fields it needed were all
    // still present), but the fact is kept on the output for anyone auditing
    // why a capture degraded even though the step still passed.
    assert.equal(res.output.truncated, true);
  });

  it('records truncated: false on an ordinary, complete capture (no captureFields path)', async () => {
    aic._internal.capturePane = () => ({ lines: ['plenty of words here to clear the min-chars gate'] });
    const res = await aic.run(baseCtx());

    assert.equal(res.ok, true);
    assert.equal(res.status, 'done');
    assert.equal(res.output.truncated, false);
  });
});
