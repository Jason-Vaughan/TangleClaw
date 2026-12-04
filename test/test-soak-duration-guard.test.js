'use strict';

/**
 * `scripts/test-soak-duration-guard.js`: no small/medium tier file blocks
 * on a real `setTimeout`/`setInterval` wait, ratcheted against a baseline
 * (#3490).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../scripts/test-soak-duration-guard');
const graphLib = require('../scripts/_require-graph');

/** A stdout sink. */
function sink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

describe('violatingLines (per-test-block scoping)', () => {
  it('flags a real setTimeout/setInterval call site outside any it()/test() body — never exempt (no mock-timer scope can cover a shared helper)', () => {
    const text = "await new Promise((r) => setTimeout(r, 5));\nsetInterval(() => {}, 10);";
    const masked = graphLib.mask(text);
    assert.deepEqual(guard.violatingLines(text, masked), [1, 2]);
  });

  it('a masked (string/comment) occurrence is never flagged', () => {
    const text = "const s = \"setTimeout(fn, 10)\";\n// setInterval(fn, 10) in a comment\nvoid s;";
    const masked = graphLib.mask(text);
    assert.deepEqual(guard.violatingLines(text, masked), []);
  });

  it('a real setTimeout inside the SAME it()/test() body as mock.timers.enable() is exempt', () => {
    const text = [
      "it('x', (t) => {",
      "  t.mock.timers.enable({ apis: ['setTimeout'] });",
      '  setTimeout(() => {}, 100);',
      '});'
    ].join('\n');
    const masked = graphLib.mask(text);
    assert.deepEqual(guard.violatingLines(text, masked), []);
  });

  it('PRR-A R1 P2 regression: a mock-timer test does NOT exempt a real wait in a SIBLING test', () => {
    const text = [
      "it('a', (t) => {",
      "  t.mock.timers.enable({ apis: ['setTimeout'] });",
      '  setTimeout(() => {}, 100);',
      '});',
      "it('b', () => {",
      '  setTimeout(() => {}, 5);',
      '});'
    ].join('\n');
    const masked = graphLib.mask(text);
    // Line 2 (inside the mocked test) must stay exempt; line 6 (the sibling,
    // no mock timers of its own) must still be flagged.
    assert.deepEqual(guard.violatingLines(text, masked), [6]);
  });

  it('test(...) bodies are scoped the same way it(...) bodies are', () => {
    const text = [
      "test('a', (t) => {",
      "  t.mock.timers.enable({ apis: ['setTimeout'] });",
      '  setTimeout(() => {}, 100);',
      '});',
      "test('b', () => {",
      '  setTimeout(() => {}, 5);',
      '});'
    ].join('\n');
    const masked = graphLib.mask(text);
    assert.deepEqual(guard.violatingLines(text, masked), [6]);
  });
});

describe('audit', () => {
  it('scans only small/medium tiers, never large', () => {
    const io = {
      root: '/virtual',
      ledger: {
        small: ['test/a.test.js'],
        medium: ['test/b.test.js'],
        large: ['test/c.test.js']
      },
      readFile: (abs) => (abs.endsWith('c.test.js') ? 'setTimeout(fn, 1000);' : 'setTimeout(fn, 5);')
    };
    const r = guard.audit(io);
    assert.deepEqual(r.violations.map((v) => v.file), ['test/a.test.js', 'test/b.test.js']);
  });
});

describe('the ratchet', () => {
  it('passes when the current violator set matches the baseline exactly', () => {
    const out = guard.check({ violations: [{ file: 'test/a.test.js', lines: [1] }] }, { entries: new Set(['test/a.test.js']), problems: [] });
    assert.equal(out.ok, true);
  });

  it('fails on a new small/medium real-timer wait the baseline does not list', () => {
    const out = guard.check({ violations: [{ file: 'test/new.test.js', lines: [3] }] }, { entries: new Set(), problems: [] });
    assert.equal(out.ok, false);
    assert.match(out.output, /new real-timer wait.*test\/new\.test\.js/);
  });

  it('fails on a stale baseline entry that converted to mock timers or moved tier', () => {
    const out = guard.check({ violations: [] }, { entries: new Set(['test/fixed.test.js']), problems: [] });
    assert.equal(out.ok, false);
    assert.match(out.output, /stale baseline entry.*test\/fixed\.test\.js/);
  });
});

describe('main', () => {
  it('reports and checks green against the real tracked baseline', () => {
    const out1 = sink();
    assert.equal(guard.main([], { stdout: out1 }), 0);
    assert.match(out1.text(), /soak-duration: \d+ small\/medium file\(s\)/);

    const out2 = sink();
    assert.equal(guard.main(['--check'], { stdout: out2 }), 0);
    assert.match(out2.text(), /0 new, 0 stale/);
  });

  it('rejects an unknown flag', () => {
    const out = sink();
    assert.equal(guard.main(['--bogus'], { stdout: out }), 1);
    assert.match(out.text(), /usage: test-soak-duration-guard\.js/);
  });
});
