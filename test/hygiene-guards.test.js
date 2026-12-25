'use strict';

/**
 * `scripts/hygiene-guards.js`: the Stage 1 barrel over the five test-suite
 * hygiene guards — one combined verdict, every guard's own output kept
 * (#3490).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const barrel = require('../scripts/hygiene-guards');

/** A stdout sink. */
function sink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

describe('runAll', () => {
  it('runs all five guards in a fixed order, each reporting its own name', () => {
    const results = barrel.runAll([], {});
    assert.deepEqual(results.map((r) => r.name),
      ['test-skip-static-guard', 'test-size-guard', 'test-fragment-name-guard', 'test-soak-duration-guard', 'public-behavior-guard']);
    for (const r of results) assert.equal(typeof r.code, 'number');
  });
});

describe('main', () => {
  it('is green end to end against the real, currently-clean suite', () => {
    const out = sink();
    assert.equal(barrel.main(['--check'], { stdout: out }), 0);
    assert.match(out.text(), /hygiene-guards: 5\/5 guard\(s\) clean/);
    assert.match(out.text(), /\[ok  test-skip-static-guard\]/);
  });

  it('runOne surfaces a failing guard\'s own exit code and captured output', () => {
    const failing = { module: { main: (argv, io) => { io.stdout.write('boom\n'); return 1; } }, name: 'fake-guard' };
    const r = barrel.runOne(failing, ['--check'], {});
    assert.equal(r.code, 1);
    assert.equal(r.output, 'boom\n');
  });

  it('rejects an unknown flag', () => {
    const out = sink();
    assert.equal(barrel.main(['--bogus'], { stdout: out }), 1);
    assert.match(out.text(), /usage: hygiene-guards\.js/);
  });
});
