'use strict';

/**
 * `scripts/test-soak-duration-guard.js`: no small/medium tier file blocks
 * on a real `setTimeout`/`setInterval` wait, ratcheted against a baseline
 * (#3490).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

describe('apisCoverage', () => {
  it('no argument, or an options object with no apis key, is the documented default (covers both tracked APIs)', () => {
    assert.deepEqual(guard.apisCoverage(''), 'default');
    assert.deepEqual(guard.apisCoverage('{}'), 'default');
  });

  it('a static array of string literals covers exactly the named entries', () => {
    assert.deepEqual(guard.apisCoverage("{ apis: ['setTimeout'] }"), { setTimeout: true, setInterval: false });
    assert.deepEqual(guard.apisCoverage("{ apis: ['setInterval', 'Date'] }"), { setTimeout: false, setInterval: true });
    assert.deepEqual(guard.apisCoverage("{ apis: ['Date'] }"), { setTimeout: false, setInterval: false });
  });

  it('an apis array holding anything but quoted strings is ambiguous, never guessed', () => {
    assert.equal(guard.apisCoverage('{ apis: TIMER_LIST }'), 'ambiguous');
    assert.equal(guard.apisCoverage("{ apis: [...EXTRA, 'setTimeout'] }"), 'ambiguous');
  });

  describe('exact depth-1 property grammar, not a raw-text regex search (PRR-A R2 Round 6 correction + Arc amendment, #3490, 2026-12-05)', () => {
    it('the exact reported finding: a commented-out fake apis: before the real Date-only property must read the REAL property, not the comment', () => {
      const argText = "{\n    // apis: ['setTimeout', 'setInterval']\n    apis: ['Date']\n  }";
      assert.deepEqual(guard.apisCoverage(argText), { setTimeout: false, setInterval: false });
    });

    it('a fake apis: inside a string-literal property VALUE, with the real apis key absent, reads default, not the fake array', () => {
      assert.deepEqual(guard.apisCoverage('{ label: "apis: [\'setTimeout\', \'setInterval\']" }'), 'default');
    });

    it('a fake apis: inside a NESTED object (not top-level), with the real top-level having no apis key, reads default', () => {
      assert.deepEqual(guard.apisCoverage("{ nested: { apis: ['setTimeout', 'setInterval'] } }"), 'default');
    });

    it('duplicate bare apis keys at depth 1 are ambiguous, never guesses which one real JS would keep', () => {
      assert.equal(guard.apisCoverage("{ apis: ['setTimeout'], apis: ['setInterval'] }"), 'ambiguous');
    });

    it('a spread at depth 1 is ambiguous (unknown what it contributes) even alongside a real-looking apis key', () => {
      assert.equal(guard.apisCoverage("{ ...extra, apis: ['setTimeout'] }"), 'ambiguous');
    });

    it('a quoted apis key is ambiguous, not silently ignored as absent', () => {
      assert.equal(guard.apisCoverage("{ 'apis': ['setTimeout'] }"), 'ambiguous');
    });

    it('a computed key is ambiguous, since it could dynamically evaluate to "apis"', () => {
      assert.equal(guard.apisCoverage("{ [someExpr]: ['setTimeout'] }"), 'ambiguous');
    });

    it('a sibling property after the real apis array (test/terminal-drag-copy.test.js\'s own shape) does not disturb the real reading', () => {
      assert.deepEqual(guard.apisCoverage("{ apis: ['Date'], now: 1_700_000_000_000 }"), { setTimeout: false, setInterval: false });
    });

    it('Arc Round 6 amendment #2: a shorthand property named apis (no colon at all) is ambiguous, not default', () => {
      assert.equal(guard.apisCoverage('{ apis }'), 'ambiguous');
    });

    it('Arc Round 6 amendment #2: a method shorthand named apis is ambiguous, not default', () => {
      assert.equal(guard.apisCoverage('{ apis() { return []; } }'), 'ambiguous');
    });

    it('Arc Round 6 amendment #2: a getter named apis is ambiguous, not default', () => {
      assert.equal(guard.apisCoverage('{ get apis() { return []; } }'), 'ambiguous');
    });

    it('Arc Round 6 amendment #2: a setter named apis is ambiguous, not default', () => {
      assert.equal(guard.apisCoverage('{ set apis(v) { this._apis = v; } }'), 'ambiguous');
    });

    it('a shorthand property or method with an UNRELATED name is safely ignored, still default', () => {
      assert.deepEqual(guard.apisCoverage('{ now }'), 'default');
      assert.deepEqual(guard.apisCoverage('{ foo() { return 1; } }'), 'default');
    });
  });
});

describe('the ordered timer-state machine (PRR-A R1 P2 remediation Round 2, #3490, 2026-12-04)', () => {
  /** Build a single it()-body test fixture from body lines. */
  const body = (...lines) => `it('x', (t) => {\n${lines.map((l) => `  ${l};`).join('\n')}\n});`;
  const run = (text) => guard.violatingLines(text, graphLib.mask(text));

  it('a covering enable, then a NON-covering enable (apis change), leaves the state UNKNOWN — a second enable while active is unprovable', () => {
    const text = body(
      "t.mock.timers.enable({ apis: ['setTimeout'] })", // -> setTimeout: covering
      "t.mock.timers.enable({ apis: ['Date'] })", // already active -> unknown (not "off", not newly covering either)
      'setTimeout(() => {}, 5)' // state is unknown, not covering -> violation
    );
    assert.deepEqual(run(text), [4]);
  });

  it('BINDING CLARIFICATION regression: a NON-covering enable, then a covering one, must NOT read as a fresh off->covering transition — MockTimers is one GLOBAL flag, not independent per API', () => {
    // enable({apis:['Date']}) never names setTimeout, but it DOES globally
    // activate MockTimers — so the very next enable() throws for real
    // ("Invalid state: MockTimers is already enabled!"), regardless of
    // which api it names. An earlier, WRONG per-API design read setTimeout's
    // own state as still "off" after the first call (since it wasn't
    // named) and treated the second as a valid off->covering transition —
    // this is the exact case that caught it.
    const text = body(
      "t.mock.timers.enable({ apis: ['Date'] })", // globally activates MockTimers; does not cover setTimeout
      "t.mock.timers.enable({ apis: ['setTimeout'] })", // already active globally -> unknown, not a fresh transition
      'setTimeout(() => {}, 5)' // state is unknown, not covering -> violation
    );
    assert.deepEqual(run(text), [4]);
  });

  it('an ambiguous enable after an already-covering enable also lands on UNKNOWN (the second enable being unprovable dominates, regardless of its own content)', () => {
    const text = body(
      "t.mock.timers.enable({ apis: ['setTimeout'] })",
      't.mock.timers.enable({ apis: TIMER_LIST })',
      'setTimeout(() => {}, 5)'
    );
    assert.deepEqual(run(text), [4]);
  });

  it('a repeated, identical enable() while already active is unprovable too — real Node throws "already enabled", no coverage claim about it holds', () => {
    const text = body(
      "t.mock.timers.enable({ apis: ['setTimeout'] })",
      "t.mock.timers.enable({ apis: ['setTimeout'] })",
      'setTimeout(() => {}, 5)'
    );
    assert.deepEqual(run(text), [4]);
  });

  it('enable-AFTER-the-call: the call runs while state is still off', () => {
    const text = body(
      'setTimeout(() => {}, 5)',
      "t.mock.timers.enable({ apis: ['setTimeout'] })"
    );
    assert.deepEqual(run(text), [2]);
  });

  it('reset() BEFORE the call turns coverage back off, even after a genuine covering enable', () => {
    const text = body(
      "t.mock.timers.enable({ apis: ['setTimeout'] })",
      't.mock.timers.reset()',
      'setTimeout(() => {}, 5)'
    );
    assert.deepEqual(run(text), [4]);
  });

  it('reset() then a fresh enable() cleanly re-covers (matches real Node: enable after reset never throws)', () => {
    const text = body(
      "t.mock.timers.enable({ apis: ['setTimeout'] })",
      't.mock.timers.reset()',
      "t.mock.timers.enable({ apis: ['setTimeout'] })",
      'setTimeout(() => {}, 5)'
    );
    assert.deepEqual(run(text), []);
  });

  it('coverage is tracked per API: covering setTimeout does not cover a setInterval call in the same body', () => {
    const text = body(
      "t.mock.timers.enable({ apis: ['setTimeout'] })",
      'setInterval(() => {}, 5)'
    );
    assert.deepEqual(run(text), [3]);
  });

  it('a bare enable() (documented default) covers both tracked APIs', () => {
    const text = body(
      't.mock.timers.enable()',
      'setTimeout(() => {}, 5)',
      'setInterval(() => {}, 5)'
    );
    assert.deepEqual(run(text), []);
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

  it('PRR-A Round 3, #3490: a missing baseline file fails closed with a named diagnostic, not silently clean', () => {
    const missing = guard.readBaseline('/does/not/exist/soak-duration-baseline.json');
    assert.equal(missing.entries, null);
    assert.equal(missing.problems.length, 1);
    assert.match(missing.problems[0], /missing baseline file.*\/does\/not\/exist\/soak-duration-baseline\.json/);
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

  it('PRR-A Round 3, #3490: --check fails closed against a missing baseline file, but --write-baseline and plain report are unaffected', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-soak-guard-missing-'));
    try {
      const missingBaselinePath = path.join(tmp, 'does-not-exist.json');
      const io = { root: tmp, ledger: { small: [], medium: [], large: [] }, baselinePath: missingBaselinePath };

      const checkOut = sink();
      assert.equal(guard.main(['--check'], { ...io, stdout: checkOut }), 1, '--check must fail closed on a missing tracked baseline');
      assert.match(checkOut.text(), /missing baseline file/);

      const reportOut = sink();
      assert.equal(guard.main([], { ...io, stdout: reportOut }), 0, 'plain report mode never reads the baseline, so it is unaffected');

      const writeOut = sink();
      assert.equal(guard.main(['--write-baseline'], { ...io, stdout: writeOut }), 0, '--write-baseline bootstraps a fresh baseline regardless');
      assert.ok(fs.existsSync(missingBaselinePath));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
