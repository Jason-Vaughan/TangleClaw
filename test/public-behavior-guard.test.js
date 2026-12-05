'use strict';

/**
 * `scripts/public-behavior-guard.js`: the ratchet over
 * `audit-source-readers.js`'s own `regex` class, filtered to `public/*.js`
 * readers (#3490).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
  it('PRR-A Round 3, #3490: a missing baseline file fails closed with a named diagnostic, not silently clean', () => {
    const r = guard.readBaseline('/does/not/exist/public-behavior-baseline.json');
    assert.equal(r.entries, null);
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /missing baseline file.*\/does\/not\/exist\/public-behavior-baseline\.json/);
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

  it('PRR-A Round 3, #3490: --check fails closed against a missing baseline file, but --write-baseline and plain report are unaffected', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-public-behavior-guard-missing-'));
    try {
      const missingBaselinePath = path.join(tmp, 'does-not-exist.json');
      const io = { root: tmp, tests: [], baselinePath: missingBaselinePath };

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
