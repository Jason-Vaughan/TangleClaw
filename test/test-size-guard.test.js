'use strict';

/**
 * `scripts/test-size-guard.js`: the 1,500-line cap on `test/*.test.js`, and
 * the ratchet `--check` runs (#3490).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const guard = require('../scripts/test-size-guard');

/** A stdout sink. */
function sink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

/**
 * An in-memory `test/` directory for the guard.
 * @param {Object<string, number>} files - repo-relative `test/x.test.js` → line count
 * @returns {{root: string, listDir: Function, readFile: Function}}
 */
function repo(files) {
  const root = '/virtual';
  const byBasename = new Map(Object.entries(files).map(([f, n]) => [path.basename(f), 'x\n'.repeat(n)]));
  return {
    root,
    listDir: () => [...byBasename.keys()],
    readFile: (abs) => byBasename.get(path.basename(abs))
  };
}

describe('audit + lineCount', () => {
  it('lineCount counts lines whether or not the file ends with a trailing newline', () => {
    assert.equal(guard.lineCount(''), 0);
    assert.equal(guard.lineCount('a\nb\n'), 2);
    assert.equal(guard.lineCount('a\nb'), 2);
  });

  it('flags only files strictly over the cap, sorted', () => {
    const io = repo({ 'test/z.test.js': 1600, 'test/a.test.js': 1501, 'test/ok.test.js': 1500 });
    const r = guard.audit(io);
    assert.deepEqual(r.oversized, [{ file: 'test/a.test.js', lines: 1501 }, { file: 'test/z.test.js', lines: 1600 }]);
  });
});

describe('the ratchet', () => {
  it('passes with no baseline problems when the current list matches the baseline exactly', () => {
    const r = { oversized: [{ file: 'test/a.test.js', lines: 1600 }] };
    const baseline = { entries: new Map([['test/a.test.js', 1600]]), problems: [] };
    const out = guard.check(r, baseline);
    assert.equal(out.ok, true);
  });

  it('fails on a new oversized file the baseline does not list', () => {
    const r = { oversized: [{ file: 'test/new.test.js', lines: 2000 }] };
    const baseline = { entries: new Map(), problems: [] };
    const out = guard.check(r, baseline);
    assert.equal(out.ok, false);
    assert.match(out.output, /new oversized file.*test\/new\.test\.js/);
  });

  it('fails on a stale baseline entry whose file shrunk back under the cap', () => {
    const r = { oversized: [] };
    const baseline = { entries: new Map([['test/shrunk.test.js', 1600]]), problems: [] };
    const out = guard.check(r, baseline);
    assert.equal(out.ok, false);
    assert.match(out.output, /stale baseline entry.*test\/shrunk\.test\.js/);
  });

  it('PRR-A Round 3, #3490: a missing baseline file fails closed with a named diagnostic, not silently clean', () => {
    const missing = guard.readBaseline('/does/not/exist/test-size-baseline.json');
    assert.equal(missing.entries, null);
    assert.equal(missing.problems.length, 1);
    assert.match(missing.problems[0], /missing baseline file.*\/does\/not\/exist\/test-size-baseline\.json/);
  });
});

describe('main — end to end against a real temp directory', () => {
  it('write-baseline then check round-trips clean, and a shrink makes check fail until re-written', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-size-guard-'));
    fs.mkdirSync(path.join(tmp, 'test'));
    fs.writeFileSync(path.join(tmp, 'test', 'big.test.js'), `${'x\n'.repeat(1600)}`);
    try {
      const io = {
        root: tmp,
        listDir: () => fs.readdirSync(path.join(tmp, 'test')),
        baselinePath: path.join(tmp, 'test-size-baseline.json')
      };
      const out1 = sink();
      assert.equal(guard.main(['--write-baseline'], { ...io, stdout: out1 }), 0);
      const out2 = sink();
      assert.equal(guard.main(['--check'], { ...io, stdout: out2 }), 0);
      assert.match(out2.text(), /1 file\(s\) over 1500 lines in the baseline, 0 new, 0 stale/);

      // Shrink the file under the cap: the baseline entry is now stale.
      fs.writeFileSync(path.join(tmp, 'test', 'big.test.js'), `${'x\n'.repeat(10)}`);
      const out3 = sink();
      assert.equal(guard.main(['--check'], { ...io, stdout: out3 }), 1);
      assert.match(out3.text(), /stale baseline entry/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects an unknown flag and extra arguments', () => {
    const out = sink();
    assert.equal(guard.main(['--bogus'], { stdout: out, root: '/virtual' }), 1);
    assert.match(out.text(), /usage: test-size-guard\.js/);
  });

  it('PRR-A Round 3, #3490: --check fails closed against a missing baseline file, but --write-baseline and plain report are unaffected', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-size-guard-missing-'));
    fs.mkdirSync(path.join(tmp, 'test'));
    try {
      const missingBaselinePath = path.join(tmp, 'does-not-exist.json');
      const io = { root: tmp, listDir: () => fs.readdirSync(path.join(tmp, 'test')), baselinePath: missingBaselinePath };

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
