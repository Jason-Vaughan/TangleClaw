'use strict';

/*
 * #3781 — `public/ui.js`'s `tcCreateV6Shell(document, {...})` call site gains
 * an `onAnswerDecision(id, answer, digest)` passthrough to `v6Live.answerDecision`,
 * mirroring the existing `onReleaseHold`/`onSendChat` options this same call
 * already wires. Guarded, unlike those siblings: `v6Live.answerDecision` is a
 * sibling car's (W1-A, `public/v6-shell.js`) own addition landing in a
 * separate PR after this one merges, so production must tolerate the window
 * where the callback exists but the method it calls does not yet.
 *
 * Lifted from the real source text and executed via `new Function(...)`
 * rather than pattern-matched, so a typo in the forwarding or the guard is a
 * failing assertion here, not a silent drift between this test and the
 * shipped callback.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liftBody } = require('./helpers/lift');

const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');

/**
 * Call the real, shipped `onAnswerDecision` callback with `args`, built from
 * its own source text and invoked in this same statement — never returned
 * uninvoked for a caller to run later, which is exactly the shape
 * `scripts/audit-source-readers.js`'s execution-proof tracer cannot follow
 * (it proves a `new Function(...)(args)` call site, not a value some OTHER
 * function later calls on the tracer's behalf).
 * @param {...*} args - `(v6Live, id, answer, digest)`.
 * @returns {*}
 */
function callOnAnswerDecision(...args) {
  const body = liftBody(UI_SRC, 'onAnswerDecision(id, answer, digest) {');
  // eslint-disable-next-line no-new-func
  return new Function('v6Live', 'id', 'answer', 'digest', body)(...args);
}

describe('#3781 public/ui.js — onAnswerDecision passthrough to v6Live.answerDecision', () => {
  it('forwards the exact id, answer and digest arguments', () => {
    const calls = [];
    const v6Live = {
      answerDecision(id, answer, digest) {
        calls.push([id, answer, digest]);
        return 'ignored-here';
      }
    };
    callOnAnswerDecision(v6Live, 'dec-42', 'approve', 'digest-abc');
    assert.deepEqual(calls, [['dec-42', 'approve', 'digest-abc']]);
  });

  it('propagates whatever v6Live.answerDecision returns, unchanged', () => {
    const sentinel = { ok: true, tag: Symbol('sentinel') };
    const v6Live = { answerDecision: () => sentinel };
    const result = callOnAnswerDecision(v6Live, 'dec-1', 'refuse', 'd1');
    assert.equal(result, sentinel);
  });

  it('is a safe no-op, returning undefined, when answerDecision is not yet wired', () => {
    // The exact production gap this guard exists for: a v6Live built before
    // the sibling car's own `answerDecision` method lands.
    assert.equal(callOnAnswerDecision({}, 'dec-1', 'approve', 'd1'), undefined);
    // And the coarser case — no v6Live object at all — must not throw either.
    assert.equal(callOnAnswerDecision(null, 'dec-1', 'approve', 'd1'), undefined);
  });
});
