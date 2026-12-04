'use strict';

/**
 * `scripts/public-behavior-guard.js`: the ratchet over
 * `audit-source-readers.js`'s own `regex` class, filtered to `public/*.js`
 * readers (#3490).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../scripts/public-behavior-guard');

/** A stdout sink. */
function sink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

describe('audit', () => {
  it('finds every real public/*.js regex reader in the live suite and matches the tracked baseline', () => {
    const r = guard.audit();
    const baseline = guard.readBaseline(guard.BASELINE);
    assert.deepEqual(r.readers, [...baseline.entries].sort());
  });
});

describe('the ratchet', () => {
  it('passes when the current set matches the baseline exactly', () => {
    const out = guard.check({ readers: ['test/a.test.js'] }, { entries: new Set(['test/a.test.js']), problems: [] });
    assert.equal(out.ok, true);
  });

  it('fails on a new public/*.js regex reader the baseline does not list', () => {
    const out = guard.check({ readers: ['test/new.test.js'] }, { entries: new Set(), problems: [] });
    assert.equal(out.ok, false);
    assert.match(out.output, /new public\/\*\.js regex reader.*test\/new\.test\.js/);
  });

  it('fails on a stale baseline entry that converted or disappeared', () => {
    const out = guard.check({ readers: [] }, { entries: new Set(['test/converted.test.js']), problems: [] });
    assert.equal(out.ok, false);
    assert.match(out.output, /stale baseline entry.*test\/converted\.test\.js/);
  });

});

describe('readBaseline', () => {
  it('a missing file reads as a fresh baseline (no growth flagged yet)', () => {
    const r = guard.readBaseline('/does/not/exist/public-behavior-baseline.json');
    assert.equal(r.entries, null);
    assert.deepEqual(r.problems, []);
  });
});

describe('main', () => {
  it('reports and checks green against the real tracked baseline', () => {
    const out1 = sink();
    assert.equal(guard.main([], { stdout: out1 }), 0);
    assert.match(out1.text(), /public-behavior: \d+ public\/\*\.js regex reader\(s\)/);

    const out2 = sink();
    assert.equal(guard.main(['--check'], { stdout: out2 }), 0);
    assert.match(out2.text(), /0 new, 0 stale/);
  });

  it('rejects an unknown flag', () => {
    const out = sink();
    assert.equal(guard.main(['--bogus'], { stdout: out }), 1);
    assert.match(out.text(), /usage: public-behavior-guard\.js/);
  });
});
