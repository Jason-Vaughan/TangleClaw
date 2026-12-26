'use strict';

/**
 * `scripts/test-stage.js`: the stage runner (#2498 W4-02).
 *
 * Pinned here: `all` hands node the declared `test_command`, argument for
 * argument; stages 3, 4 and 5 together are exactly `test/*.test.js`; a
 * guarded tier carries its guard and the measured timeout; Stage 2 runs the
 * selection each tier under its guard, and on escalation runs Stage 3 whole
 * and says so; Stage 1 runs its seven steps on this repository; and a real
 * run on a fixture repository ends in the reconciliation, which turns a
 * describe body that threw (node exits 0) into a red stage.
 *
 * Also covers `scripts/pre-push-gate.js` (#2595, standalone half — A473-A1
 * serializes wiring it into `lib/control-hooks.js` to W2-B): it chains
 * Stage 1 then Stage 2 through this file's own `main`, blocking on either.
 */

const { describe, it, after, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const stage = require('../scripts/test-stage');
const tiers = require('../scripts/test-tiers');
const graphLib = require('../scripts/_require-graph');
const results = require('../lib/test-results');
const prePushGate = require('../scripts/pre-push-gate');
const { initRepo } = require('./_temp-repo');

const REPO = path.join(__dirname, '..');

/** A stdout sink that keeps what was written. */
function sink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

/**
 * The suite command `all` runs, argument for argument. Pinned here as text
 * so a change to it is a visible diff, not a silent drift. This is the RAW
 * command: whether `.prawduct/project-state.yaml` declares it directly or
 * through the `scripts/suite-evidence.js` wrapper (#2371 Step 3) is
 * `test/record-test-run.test.js`'s contract, not this file's — that file
 * pins what a governed checkout's `test_command` must read, which moved
 * there once it stopped being this same string.
 */
const DECLARED_TEST_COMMAND = 'node --test --test-reporter=junit --test-reporter-destination={junit_xml} test/*.test.js'.split(' ');

describe('parseArgs', () => {
  it('accepts each stage and the three options, --base for stage 2 only', () => {
    assert.deepEqual(stage.parseArgs(['1']), { stage: '1', junitPath: null, specPath: null, base: null, excludeSoak: false, shard: null });
    assert.deepEqual(stage.parseArgs(['all', '--junit', 'out/j.xml', '--spec', 'stdout']),
      { stage: 'all', junitPath: path.resolve('out/j.xml'), specPath: 'stdout', base: null, excludeSoak: false, shard: null });
    assert.equal(stage.parseArgs(['3', '--spec', 'out/s.log']).specPath, path.resolve('out/s.log'));
    assert.equal(stage.parseArgs(['2', '--base', 'main']).base, 'main');
    assert.throws(() => stage.parseArgs(['3', '--base', 'main']), /unknown or incomplete argument: --base/);
  });

  it('#3488: --exclude-soak and --shard apply only to the tier stages (3/4/5)', () => {
    assert.equal(stage.parseArgs(['3', '--exclude-soak']).excludeSoak, true);
    assert.equal(stage.parseArgs(['4', '--exclude-soak']).excludeSoak, true);
    assert.equal(stage.parseArgs(['5', '--exclude-soak']).excludeSoak, true);
    assert.deepEqual(stage.parseArgs(['5', '--shard', '2/3']).shard, { index: 2, total: 3 });
    assert.throws(() => stage.parseArgs(['1', '--exclude-soak']), /unknown or incomplete argument: --exclude-soak/);
    assert.throws(() => stage.parseArgs(['soak', '--exclude-soak']), /unknown or incomplete argument: --exclude-soak/);
    assert.throws(() => stage.parseArgs(['1', '--shard', '1/2']), /unknown or incomplete argument: --shard/);
    assert.throws(() => stage.parseArgs(['5', '--shard', '0/2']), /--shard requires <i>\/<n>/);
    assert.throws(() => stage.parseArgs(['5', '--shard', '3/2']), /--shard requires <i>\/<n>/);
    assert.throws(() => stage.parseArgs(['5', '--shard', 'bogus']), /--shard requires <i>\/<n>/);
  });

  it('refuses an unknown stage, an unknown flag and a flag without a value', () => {
    assert.throws(() => stage.parseArgs(['6']), /usage: test-stage\.js <1\|2\|3\|4\|5\|soak\|all>/);
    assert.throws(() => stage.parseArgs([]), /usage/);
    assert.throws(() => stage.parseArgs(['1', '--fast']), /unknown or incomplete argument: --fast/);
    assert.throws(() => stage.parseArgs(['1', '--junit']), /unknown or incomplete argument: --junit/);
  });

  it('exits 2 from main on a usage error', () => {
    const out = sink();
    assert.equal(stage.main(['nope'], { stdout: out }), 2);
    assert.match(out.text(), /^usage/);
  });
});

describe('all: the declared test_command, argument for argument', () => {
  it('is byte-identical to test_command with {junit_xml} filled in', () => {
    assert.deepEqual(['node', ...stage.allArgv('{junit_xml}')], DECLARED_TEST_COMMAND);
    assert.deepEqual(stage.allArgv('/tmp/j.xml'), ['--test', '--test-reporter=junit', '--test-reporter-destination=/tmp/j.xml', 'test/*.test.js']);
  });

  it('appends the spec reporter before the glob only when asked', () => {
    assert.deepEqual(stage.allArgv('/tmp/j.xml', 'stdout'), [
      '--test', '--test-reporter=junit', '--test-reporter-destination=/tmp/j.xml', '--test-reporter=spec', '--test-reporter-destination=stdout', 'test/*.test.js'
    ]);
  });
});

describe('stages 3, 4 and 5: the ledger\'s tiers, guarded where the tier promises something', () => {
  it('together are exactly test/*.test.js', () => {
    const ledger = tiers.loadLedger(path.join(REPO, 'test', 'tiers.json'));
    const union = [...ledger.small, ...ledger.medium, ...ledger.large].sort();
    const glob = fs.readdirSync(path.join(REPO, 'test')).filter((f) => f.endsWith('.test.js')).map((f) => `test/${f}`).sort();
    assert.deepEqual(union, glob);
    assert.deepEqual(stage.TIER_OF_STAGE, { 3: 'small', 4: 'medium', 5: 'large' });
  });

  it('runs a guarded tier with its spawn/exec guard, and every tier (including Large, spawn/exec-unguarded) with the measured timeout (#2691)', () => {
    assert.deepEqual(stage.tierArgv('small', ['test/a.test.js'], '/tmp/j.xml', 'stdout'), [
      '--test', '--require', './test/helpers/preload-small.js', `--test-timeout=${stage.GUARDED_TIMEOUT_MS}`,
      '--test-reporter=junit', '--test-reporter-destination=/tmp/j.xml', '--test-reporter=spec', '--test-reporter-destination=stdout', 'test/a.test.js'
    ]);
    assert.deepEqual(stage.tierArgv('medium', ['test/a.test.js'], '/tmp/j.xml'), [
      '--test', '--require', './test/helpers/preload-medium.js', `--test-timeout=${stage.GUARDED_TIMEOUT_MS}`,
      '--test-reporter=junit', '--test-reporter-destination=/tmp/j.xml', 'test/a.test.js'
    ]);
    // #3819: large now also carries a --require, but it is SQLite
    // fsync-per-commit disabling (preload-large.js, from PRELOAD_OF_TIER),
    // never a spawn/exec refusal — large has no GUARD_OF_TIER entry, so it
    // still reads as unguarded everywhere that matters (the stage label
    // below, scripts/audit-test-redundancy.js's own coverage-run timeout).
    assert.deepEqual(stage.tierArgv('large', ['test/a.test.js', 'test/b.test.js'], '/tmp/j.xml'), [
      '--test', '--require', './test/helpers/preload-large.js', `--test-timeout=${stage.LARGE_TIMEOUT_MS}`,
      '--test-reporter=junit', '--test-reporter-destination=/tmp/j.xml', 'test/a.test.js', 'test/b.test.js'
    ]);
    assert.ok(!('large' in stage.GUARD_OF_TIER), 'large keeps its guard-free shape (#2691) — GUARD_OF_TIER never grows a large entry');
    assert.equal(stage.PRELOAD_OF_TIER.large, './test/helpers/preload-large.js');
    assert.equal(stage.GUARDED_TIMEOUT_MS, 300000, 'the value measured when the ledger was written; re-measure before lowering');
    // test/soak-guest.test.js measured ~804s alone before a fix to two real
    // slowness causes, ~270s alone after — all 208 tests green both times.
    // LARGE_TIMEOUT_MS must clear even the pre-fix figure with real margin,
    // not just match GUARDED_TIMEOUT_MS (which would cancel it as a false
    // failure), since the margin is a placeholder against unmeasured
    // shared-host slowdown, not a tight fit to the current fixed timing.
    assert.ok(stage.LARGE_TIMEOUT_MS > stage.GUARDED_TIMEOUT_MS, 'the Large tier needs a more generous budget than Medium');
    assert.ok(stage.LARGE_TIMEOUT_MS > 804000, 'must clear the slowest known Large file pre-fix (test/soak-guest.test.js, ~804s alone) with margin');
    // #3819: every registered preload file must actually exist — the
    // superset (small+medium+large), not just the refusal-guard subset.
    for (const preload of Object.values(stage.PRELOAD_OF_TIER)) assert.ok(fs.existsSync(path.join(REPO, preload)), preload);
  });
});

describe('#3488: soak filtering, sharding, and the soak stage', () => {
  it('isSoakFile matches by basename, case-insensitively, and nothing else', () => {
    assert.equal(stage.isSoakFile('test/soak-guest.test.js'), true);
    assert.equal(stage.isSoakFile('test/v6-full-stack-soak-and-chaos.test.js'), true);
    assert.equal(stage.isSoakFile('test/SOAK-weird-case.test.js'), true);
    assert.equal(stage.isSoakFile('test/store.test.js'), false);
    assert.equal(stage.isSoakFile('test/soakbox/unrelated.test.js'), false, 'matches the file name, not a parent directory');
  });

  it('excludeSoakFiles drops only soak files, preserving order', () => {
    const files = ['test/a.test.js', 'test/soak-x.test.js', 'test/b.test.js'];
    assert.deepEqual(stage.excludeSoakFiles(files), ['test/a.test.js', 'test/b.test.js']);
  });

  it('#3490: excludeSoakFiles preserves an ordinary test whose name happens to contain "soak" only as a substring of an unrelated word (regression: test/timer-duration-guard.test.js, renamed off test-soak-duration-guard.test.js, was wrongly swept into the soak/chaos exclusion by name alone)', () => {
    assert.equal(stage.isSoakFile('test/timer-duration-guard.test.js'), false);
    assert.deepEqual(stage.excludeSoakFiles(['test/timer-duration-guard.test.js', 'test/soak-x.test.js']), ['test/timer-duration-guard.test.js']);
  });

  it('matches exactly the 17 real *soak*.test.js files, across whichever tiers the ledger puts them in', () => {
    // The ledger classifies by what a file DOES, not its name (small/medium/
    // large, per test/tiers.json's own header comment) — this proves the
    // filter still finds every one of them wherever that lands them.
    // The filesystem side requires BOTH a real .test.js suffix AND the
    // production predicate (#3490): isSoakFile alone would also match a
    // same-named non-test artifact (a guard's own JSON baseline file).
    const soak = stage.soakFiles(path.join(REPO, 'test', 'tiers.json'));
    const real = fs.readdirSync(path.join(REPO, 'test'))
      .map((f) => `test/${f}`)
      .filter((f) => f.endsWith('.test.js') && stage.isSoakFile(f));
    assert.deepEqual(soak.sort(), real.sort());
    assert.equal(soak.length, 17);
  });

  it('shardFiles partitions by index deterministically, covering every file exactly once across shards', () => {
    const files = Array.from({ length: 7 }, (_, i) => `test/f${i}.test.js`);
    const shard1 = stage.shardFiles(files, { index: 1, total: 3 });
    const shard2 = stage.shardFiles(files, { index: 2, total: 3 });
    const shard3 = stage.shardFiles(files, { index: 3, total: 3 });
    assert.deepEqual([...shard1, ...shard2, ...shard3].sort(), files.sort());
    assert.deepEqual(shard1, ['test/f0.test.js', 'test/f3.test.js', 'test/f6.test.js']);
  });

  describe('main(): --exclude-soak, --shard, and the soak stage', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-stage-soak-'));
    after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'test', 'helpers'), { recursive: true });
    fs.writeFileSync(path.join(root, 'test', 'helpers', 'preload-small.js'),
      `require(${JSON.stringify(path.join(REPO, 'test', 'helpers', 'preload-small.js'))});\n`);
    // #3819: the soak stage below runs the large tier for real (tiers.json's
    // own `large` entry), which now carries a --require too.
    fs.writeFileSync(path.join(root, 'test', 'helpers', 'preload-large.js'),
      `require(${JSON.stringify(path.join(REPO, 'test', 'helpers', 'preload-large.js'))});\n`);
    for (const name of ['a', 'soak-b', 'c', 'soak-d']) {
      fs.writeFileSync(path.join(root, 'test', `${name}.test.js`),
        `'use strict';\nconst { test } = require('node:test');\ntest('ran-${name}', () => {});\n`);
    }
    fs.writeFileSync(path.join(root, 'test', 'tiers.json'), `${JSON.stringify({
      small: ['test/a.test.js', 'test/soak-b.test.js'], medium: ['test/c.test.js'], large: ['test/soak-d.test.js']
    }, null, 2)}\n`);
    const env = { TANGLECLAW_NO_TESTAMENT: '1' };

    it('--exclude-soak drops the tier\'s own soak files, running everything else', () => {
      const out = sink();
      const junitPath = path.join(root, 'exclude-soak.xml');
      const prev = process.env.TANGLECLAW_NO_TESTAMENT;
      process.env.TANGLECLAW_NO_TESTAMENT = env.TANGLECLAW_NO_TESTAMENT;
      try {
        const code = stage.main(['3', '--exclude-soak', '--junit', junitPath], { stdout: out, root });
        assert.equal(code, 0, out.text());
      } finally {
        if (prev === undefined) delete process.env.TANGLECLAW_NO_TESTAMENT; else process.env.TANGLECLAW_NO_TESTAMENT = prev;
      }
      assert.match(out.text(), /stage 3 \(small, 1 files.*soak excluded\)/);
      const junit = fs.readFileSync(junitPath, 'utf8');
      assert.match(junit, /name="ran-a"/);
      assert.doesNotMatch(junit, /name="ran-soak-b"/);
    });

    it('--shard runs only this shard\'s slice of the tier', () => {
      const out = sink();
      const junitPath = path.join(root, 'shard.xml');
      const prev = process.env.TANGLECLAW_NO_TESTAMENT;
      process.env.TANGLECLAW_NO_TESTAMENT = env.TANGLECLAW_NO_TESTAMENT;
      try {
        const code = stage.main(['3', '--shard', '1/2', '--junit', junitPath], { stdout: out, root });
        assert.equal(code, 0, out.text());
      } finally {
        if (prev === undefined) delete process.env.TANGLECLAW_NO_TESTAMENT; else process.env.TANGLECLAW_NO_TESTAMENT = prev;
      }
      assert.match(out.text(), /stage 3 \(small, 1 files.*shard 1\/2/);
      const junit = fs.readFileSync(junitPath, 'utf8');
      assert.match(junit, /name="ran-a"/);
      assert.doesNotMatch(junit, /name="ran-soak-b"/, 'shard 1/2 of 2 small files takes exactly one of them');
    });

    it('the soak stage runs every soak file across every tier, large-shaped (no guard)', () => {
      const out = sink();
      const junitPath = path.join(root, 'soak.xml');
      const prev = process.env.TANGLECLAW_NO_TESTAMENT;
      process.env.TANGLECLAW_NO_TESTAMENT = env.TANGLECLAW_NO_TESTAMENT;
      try {
        const code = stage.main(['soak', '--junit', junitPath], { stdout: out, root });
        assert.equal(code, 0, out.text());
      } finally {
        if (prev === undefined) delete process.env.TANGLECLAW_NO_TESTAMENT; else process.env.TANGLECLAW_NO_TESTAMENT = prev;
      }
      assert.match(out.text(), /stage soak \(2 files, no spawn\/exec guard/);
      const junit = fs.readFileSync(junitPath, 'utf8');
      assert.match(junit, /name="ran-soak-b"/);
      assert.match(junit, /name="ran-soak-d"/);
      assert.doesNotMatch(junit, /name="ran-a"/);
      assert.doesNotMatch(junit, /name="ran-c"/);
    });

    it('#3488 PRR-B: the soak stage REFUSES (never reports green) rather than discovering the whole suite, when the ledger has no soak files', () => {
      const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-stage-nosoak-'));
      try {
        fs.mkdirSync(path.join(emptyRoot, 'test'), { recursive: true });
        fs.writeFileSync(path.join(emptyRoot, 'test', 'tiers.json'), `${JSON.stringify({ small: [], medium: [], large: [] }, null, 2)}\n`);
        const out = sink();
        const code = stage.main(['soak'], { stdout: out, root: emptyRoot });
        assert.equal(code, 1, 'a stage that certified nothing must never exit 0');
        assert.match(out.text(), /REFUSED: the ledger lists no \*soak\*\.test\.js files/);
      } finally {
        fs.rmSync(emptyRoot, { recursive: true, force: true });
      }
    });

    it('#3488 PRR-B: an empty UNSHARDED tier REFUSES rather than reporting green with nothing certified', () => {
      const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-stage-emptytier-'));
      try {
        fs.mkdirSync(path.join(emptyRoot, 'test'), { recursive: true });
        fs.writeFileSync(path.join(emptyRoot, 'test', 'tiers.json'), `${JSON.stringify({ small: [], medium: [], large: [] }, null, 2)}\n`);
        const out = sink();
        const code = stage.main(['4'], { stdout: out, root: emptyRoot });
        assert.equal(code, 1, 'an empty tier must never exit 0 — a downstream aggregate auditing only the reports it received cannot tell "certified nothing" apart from "all passed"');
        assert.match(out.text(), /stage 4 \(medium\): REFUSED: the configured selection has no files to run/);
      } finally {
        fs.rmSync(emptyRoot, { recursive: true, force: true });
      }
    });

    it('#3488 PRR-B: a --shard total that leaves one slice empty REFUSES that slice rather than reporting green', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-stage-emptyshard-'));
      try {
        fs.mkdirSync(path.join(root, 'test'), { recursive: true });
        // One file: shardFiles' `i % total === index - 1` sends it to shard
        // 1 of 2 (index 0 % 2 === 0), leaving shard 2 of 2 with nothing.
        fs.writeFileSync(path.join(root, 'test', 'tiers.json'), `${JSON.stringify({ small: [], medium: [], large: ['test/only.test.js'] }, null, 2)}\n`);
        const out = sink();
        const code = stage.main(['5', '--shard', '2/2'], { stdout: out, root });
        assert.equal(code, 1, 'a shard left empty by the split must never exit 0');
        assert.match(out.text(), /stage 5 \(large, shard 2\/2\): REFUSED: the configured selection has no files to run/);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe('stage 2: the selection, each tier under its guard, through the seam', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-stage-2-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test', 'helpers'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  for (const tier of ['small', 'medium']) {
    fs.writeFileSync(path.join(root, 'test', 'helpers', `preload-${tier}.js`), `require(${JSON.stringify(path.join(REPO, 'test', 'helpers', `preload-${tier}.js`))});\n`);
  }
  fs.writeFileSync(path.join(root, 'lib', 'x.js'), 'module.exports = { x: 1 };\n');
  fs.writeFileSync(path.join(root, 'lib', 'y.js'), 'module.exports = { y: 2 };\n');
  fs.writeFileSync(path.join(root, 'test', 'x.test.js'), `'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { x } = require('../lib/x');
test('x', () => assert.equal(x, 1));
`);
  fs.writeFileSync(path.join(root, 'test', 'y.test.js'), `'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { y } = require('../lib/y');
test('y', () => assert.equal(y, 2));
`);
  fs.writeFileSync(path.join(root, 'test', 'tiers.json'), `${JSON.stringify({ small: ['test/x.test.js'], medium: ['test/y.test.js'], large: [] }, null, 2)}\n`);
  const tests = ['test/x.test.js', 'test/y.test.js'].map((t) => path.join(root, t));
  const touchedIo = (files) => ({ changed: () => ({ mergeBase: 'fixture0', files }), tests: () => tests, graphIo: { ...graphLib.FS_IO, root }, ring: [] });

  it('runs only the tier the selection needs, under its guard, and reconciles it', () => {
    const out = sink();
    const junitPath = path.join(root, 'stage2');
    const code = stage.main(['2', '--junit', junitPath], { stdout: out, root, touchedIo: touchedIo(['lib/y.js']) });
    assert.equal(code, 0, out.text());
    assert.match(out.text(), /^ {2}lib\/y\.js -> 1 test file\(s\)$/m);
    assert.match(out.text(), /^selected: 1 test file\(s\) \+ 0 static ring = 1 \(small 0, medium 1, large 0\)$/m);
    assert.match(out.text(), /^stage 2 \(touched\): selection \d+ ms, trusted$/m);
    assert.match(out.text(), /^stage 2 \(medium, 1 files\): node --test --require \.\/test\/helpers\/preload-medium\.js --test-timeout=300000 --test-reporter=junit --test-reporter-destination=\S+\.medium\.xml --test-reporter=spec --test-reporter-destination=stdout test\/y\.test\.js$/m);
    assert.match(out.text(), /^canonical count 1 \(the runner's tests\); 1 testcase leaves in the report; green$/m);
    assert.equal(fs.existsSync(`${junitPath}.medium.xml`), true);
    assert.equal(fs.existsSync(`${junitPath}.small.xml`), false, 'the small tier was not selected, so it did not run');
  });

  it('on escalation runs stage 3 whole instead, says so, and exits with that run', () => {
    const out = sink();
    const junitPath = path.join(root, 'stage2-esc');
    const code = stage.main(['2', '--junit', junitPath], { stdout: out, root, touchedIo: touchedIo(['test/tiers.json']) });
    assert.equal(code, 0, out.text());
    assert.match(out.text(), /^ {2}test\/tiers\.json -> not-javascript: /m);
    assert.match(out.text(), /^ESCALATE: run stage 3$/m);
    assert.match(out.text(), /^stage 2 \(touched\): running stage 3 whole instead$/m);
    assert.match(out.text(), /^stage 3 \(small, 1 files, guard \.\/test\/helpers\/preload-small\.js, --test-timeout=300000\): /m);
    assert.equal(fs.existsSync(`${junitPath}.small.xml`), true);
  });

  it('a red selected test is a red stage', () => {
    fs.writeFileSync(path.join(root, 'test', 'x.test.js'), `'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { x } = require('../lib/x');
test('x', () => assert.equal(x, 2));
`);
    const out = sink();
    const code = stage.main(['2', '--junit', path.join(root, 'stage2-red')], { stdout: out, root, touchedIo: touchedIo(['lib/x.js']) });
    assert.equal(code, 1);
    assert.match(out.text(), /^stage 2 \(small, 1 files\): \d+ ms, node exit 1$/m);
  });
});

describe('stage 1: the static ring, in-process where it can be', () => {
  it('syntaxCheck parses classic scripts and names the file that does not', () => {
    const files = { 'a.js': 'const x = 1;\n', 'b.js': 'const = ;\n', 'c.js': 'function f() { return 1 }\n' };
    const io = { readFile: (f) => files[f] };
    assert.deepEqual(stage.syntaxCheck(['a.js', 'c.js'], io), { ok: true, output: '2 tracked .js files parse' });
    const bad = stage.syntaxCheck(['a.js', 'b.js'], io);
    assert.equal(bad.ok, false);
    assert.match(bad.output, /^b\.js: Unexpected token/);
  });

  it('refuses a root other than this repository rather than silently checking this one', () => {
    const out = sink();
    assert.equal(stage.main(['1'], { stdout: out, root: path.join(os.tmpdir(), 'elsewhere') }), 2);
    assert.equal(out.text(), 'stage 1 runs only against this repository and cannot be pointed at another checkout\n');
  });

  it('names the three static-ring tests the lane rules name', () => {
    assert.deepEqual(stage.STATIC_RING, ['test/auto-merge-callers.test.js', 'test/tmux-session-names.test.js', 'test/wrap-indicator-card.test.js']);
    // Injected absent, not the real default — the real default (present or
    // absent) is covered separately, below, by the production-default
    // parity test; this one is only about the fixed seven-step fixture.
    assert.deepEqual(stage.staticSteps({ hygieneGuardsExists: () => false }).map((s) => s.name), ['syntax', 'conflict markers', 'strict assertions', 'CLAUDE.md block', 'tiers ledger', 'dead exports', 'static ring']);
  });

  // Its wall time is a measurement for the pull request, not a contract this
  // file pins: under `all` this Large file shares the host with the whole suite.
  it('is green on this repository, every step named', () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'test-stage.js'), '1'], { cwd: REPO, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    for (const name of ['syntax', 'conflict markers', 'strict assertions', 'CLAUDE.md block', 'tiers ledger', 'dead exports', 'static ring']) {
      assert.match(r.stdout, new RegExp(`^  ok   ${name} \\(\\d+ ms\\)$`, 'm'));
    }
    assert.match(r.stdout, /^stage 1 \(static\): \d+ ms, green$/m);
  });

  it('#3488 PRR-A: the optional hygiene-guards step, injected — absent -> 7 steps; present -> 8th step, actually executed', () => {
    // Both branches, proven now, purely through injection — the real
    // scripts/hygiene-guards.js is never read, created, written or
    // unlinked by this test either way.
    const SEVEN_STEPS = ['syntax', 'conflict markers', 'strict assertions', 'CLAUDE.md block', 'tiers ledger', 'dead exports', 'static ring'];

    const namesAbsent = stage.staticSteps({ hygieneGuardsExists: () => false }).map((s) => s.name);
    assert.deepEqual(namesAbsent, SEVEN_STEPS, 'absent: this car and W1-C land with zero conflict either order');

    const fakeMain = (argv, io) => { io.stdout.write('stand-in guard ran\n'); return 0; };
    const stepsPresent = stage.staticSteps({ hygieneGuardsExists: () => true, requireHygieneGuards: () => ({ main: fakeMain }) });
    assert.deepEqual(stepsPresent.map((s) => s.name), [...SEVEN_STEPS, 'hygiene guards']);
    const result = stepsPresent.find((s) => s.name === 'hygiene guards').run();
    assert.equal(result.ok, true);
    assert.match(result.output, /stand-in guard ran/);
  });

  it('#3488 PRR-A: the hygiene-guards step\'s production defaults match the real checkout\'s actual state, whichever it is', () => {
    // No hard precondition either way: reads whatever is actually true of
    // this checkout right now and asserts the matching behavior, so this
    // keeps passing before AND after W1-C lands the real file — unlike a
    // test that hard-asserts one state, which breaks the moment the other
    // becomes true.
    const reallyExists = fs.existsSync(path.join(REPO, 'scripts', 'hygiene-guards.js'));
    const names = stage.staticSteps().map((s) => s.name); // real defaults — no injection
    if (!reallyExists) {
      assert.deepEqual(names, ['syntax', 'conflict markers', 'strict assertions', 'CLAUDE.md block', 'tiers ledger', 'dead exports', 'static ring']);
      return;
    }
    assert.ok(names.includes('hygiene guards'), 'the real file exists, so the real step must appear');
    const result = stage.staticSteps().find((s) => s.name === 'hygiene guards').run();
    assert.equal(typeof result.ok, 'boolean', 'must execute the REAL exported contract, not skip it');
  });

  it('#3490 PRR-A Round 3: the hygiene-guards step passes [\'--check\'] through to the real barrel, not report-only argv', () => {
    // A fake double can't catch this: `fakeMain` above returns 0 no matter
    // what argv it receives. This spies on the REAL barrel, delegating to
    // its real main, and records what argv actually reached it.
    const real = require('../scripts/hygiene-guards');
    let seenArgv = null;
    const spy = { main: (argv, io) => { seenArgv = argv; return real.main(argv, io); } };
    const result = stage.staticSteps({ hygieneGuardsExists: () => true, requireHygieneGuards: () => spy }).find((s) => s.name === 'hygiene guards').run();
    assert.deepEqual(seenArgv, ['--check']);
    assert.equal(typeof result.ok, 'boolean');
  });

  it('#3490 PRR-A Round 3: a real violation from a real underlying guard makes the real composed step fail — the other 3 ratchets pass against a matching empty baseline, isolating the one that should fail', () => {
    // A temp baseline satisfying all 3 ratchet schemas at once (test-size's
    // "oversized", timer-duration's "files", public-behavior's "readers")
    // so none of them read their own real (non-empty) baseline against this
    // fixture's empty scan and wrongly report every real entry as stale.
    const tmpBaseline = path.join(os.tmpdir(), `test-stage-combined-baseline-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(tmpBaseline, JSON.stringify({ oversized: [], files: [], readers: [] }));
    try {
      const guardIo = {
        root: '/virtual',
        listDir: () => ['bad.test.js'],
        readFile: () => "it.only('a', () => {});",
        ledger: { small: [], medium: [], large: [] },
        tests: [],
        baselinePath: tmpBaseline
      };
      const result = stage.staticSteps({ hygieneGuardsExists: () => true, requireHygieneGuards: () => require('../scripts/hygiene-guards'), ...guardIo }).find((s) => s.name === 'hygiene guards').run();
      assert.equal(result.ok, false);
      assert.match(result.output, /test-skip-static-guard\].*it\.only/s);
      assert.match(result.output, /\[ok  test-size-guard\]/);
      assert.match(result.output, /\[ok  test-soak-duration-guard\]/);
      assert.match(result.output, /\[ok  public-behavior-guard\]/);
    } finally {
      fs.unlinkSync(tmpBaseline);
    }
  });
});

describe('a real run on a fixture repository ends in the reconciliation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-stage-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test', 'helpers'), { recursive: true });
  // The guard shims load the repository's real guards, so the fixture's
  // `--require ./test/helpers/preload-<tier>.js` resolves from its own root.
  // #3819: large now has one too (disables SQLite fsync-per-commit, not a refusal guard).
  for (const tier of ['small', 'medium', 'large']) {
    fs.writeFileSync(path.join(root, 'test', 'helpers', `preload-${tier}.js`), `require(${JSON.stringify(path.join(REPO, 'test', 'helpers', `preload-${tier}.js`))});\n`);
  }
  // Small: a test with subtests (a test to the runner, a suite to the report)
  // and a describe skipped by option (a suite to the runner, a skipped
  // testcase to the report), both from the real reporter.
  fs.writeFileSync(path.join(root, 'test', 'a.test.js'), `'use strict';
const { test, describe, it } = require('node:test');
const assert = require('node:assert/strict');
test('parent', async (t) => { await t.test('one', () => assert.equal(1, 1)); await t.test('two', () => {}); });
test('plain', () => {});
describe('skipped describe', { skip: 'not on this host' }, () => { it('never', () => {}); });
`);
  // Large: a describe whose body throws, which node reports with fail 0 and exit 0.
  fs.writeFileSync(path.join(root, 'test', 'b.test.js'), `'use strict';
const { describe, it } = require('node:test');
describe('throws at describe time', () => { throw new Error('boom'); });
describe('fine', () => { it('passes', () => {}); });
`);
  fs.writeFileSync(path.join(root, 'test', 'tiers.json'), `${JSON.stringify({ small: ['test/a.test.js'], medium: [], large: ['test/b.test.js'] }, null, 2)}\n`);

  it('stage 3 is green, prints the canonical count beside the leaf count, and names the junit', () => {
    const out = sink();
    const junitPath = path.join(root, 'stage3.xml');
    const specPath = path.join(root, 'stage3.spec');
    const code = stage.main(['3', '--junit', junitPath, '--spec', specPath], { stdout: out, root });
    assert.equal(code, 0, out.text());
    assert.match(out.text(), /^stage 3 \(small, 1 files, guard \.\/test\/helpers\/preload-small\.js, --test-timeout=300000\): node --test --require \.\/test\/helpers\/preload-small\.js --test-timeout=300000 --test-reporter=junit --test-reporter-destination=\S+ --test-reporter=spec --test-reporter-destination=\S+ <1 files: test\/tiers\.json small>$/m);
    assert.match(out.text(), /^stage 3 \(small, 1 files, .*\): \d+ ms, node exit 0$/m);
    // The parent test is a test to the runner (4 with its two subtests and the
    // plain one) and a testsuite to the report; the skipped describe is a
    // suite to the runner, not in its `skipped`, and a skipped testcase to the
    // report. Report: 4 leaves + 1 suite; runner: 4 tests + 1 suite.
    assert.match(out.text(), /^runner summary: tests 4, pass 4, fail 0, cancelled 0, skipped 0, todo 0, suites 1$/m);
    assert.match(out.text(), /^junit report: {3}testcases 4, testsuites 1, failure elements 0, skipped elements 1$/m);
    assert.match(out.text(), /^nodes: 4 \+ 1 = 5 in the report, 4 \+ 1 = 5 in the summary \(the same run\)$/m);
    assert.match(out.text(), /^canonical count 4 \(the runner's tests\); 4 testcase leaves in the report; green$/m);
    assert.match(out.text(), new RegExp(`^junit: ${junitPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    // The spec log and the report's trailer are the same summary.
    assert.deepEqual(results.summaryOf(fs.readFileSync(specPath, 'utf8')), results.summaryOf(fs.readFileSync(junitPath, 'utf8')));
  });

  it('stage 5 is red on a describe body that threw, although node exited 0', () => {
    const out = sink();
    const junitPath = path.join(root, 'stage5.xml');
    const code = stage.main(['5', '--junit', junitPath, '--spec', path.join(root, 'stage5.spec')], { stdout: out, root });
    assert.equal(code, 1);
    assert.match(out.text(), new RegExp(`^stage 5 \\(large, 1 files, no spawn/exec guard, --test-timeout=${stage.LARGE_TIMEOUT_MS}\\): \\d+ ms, node exit 0$`, 'm'));
    assert.match(out.text(), /^RED: the report carries 1 failure element\(s\) the summary does not count/m);
  });

  it('all runs the glob as the declared command and reconciles the whole run', () => {
    const out = sink();
    const junitPath = path.join(root, 'all.xml');
    const code = stage.main(['all', '--junit', junitPath], { stdout: out, root });
    assert.equal(code, 1, 'b.test.js makes the fixture suite red');
    assert.match(out.text(), new RegExp(`^all \\(the declared suite\\): node --test --test-reporter=junit --test-reporter-destination=${junitPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} test/\\*\\.test\\.js$`, 'm'));
    // a.test.js: 4 tests, 1 suite (4 leaves + 1 suite); b.test.js: 1 test,
    // 2 suites (2 leaves, one of them the describe that threw, + 1 suite).
    assert.match(out.text(), /^runner summary: tests 5, pass 5, fail 0, cancelled 0, skipped 0, todo 0, suites 3$/m);
    assert.match(out.text(), /^junit report: {3}testcases 6, testsuites 2, failure elements 1, skipped elements 1$/m);
    assert.match(out.text(), /^nodes: 6 \+ 2 = 8 in the report, 5 \+ 3 = 8 in the summary \(the same run\)$/m);
    assert.match(out.text(), /^RED: the report carries 1 failure element/m);
  });

  it('#3488 PRR-B: REFUSES an empty tier rather than letting node discover its own files or reporting green with nothing certified', () => {
    const out = sink();
    const code = stage.main(['4', '--junit', path.join(root, 'stage4.xml')], { stdout: out, root });
    assert.equal(code, 1);
    assert.equal(out.text(), 'stage 4 (medium): REFUSED: the configured selection has no files to run — never report a stage that certified nothing as green\n');
    assert.equal(fs.existsSync(path.join(root, 'stage4.xml')), false);
  });

  it('refuses when the run left no report, whatever node\'s exit code was', () => {
    const out = sink();
    const junitPath = path.join(root, 'never.xml');
    const code = stage.runSuite('a run that writes nothing', ['-e', '0'], { root, junitPath, specPath: null, out });
    assert.equal(code, 1);
    assert.match(out.text(), /^a run that writes nothing: \d+ ms, node exit 0$/m);
    assert.match(out.text(), /^REFUSED: no junit report at .*never\.xml: the run certified nothing$/m);
  });
});

/**
 * Save an env var and return a closure that restores it exactly, present or
 * absent, so a test that sets it cannot leak into the ones after it.
 *
 * @param {string} name
 * @returns {function(): void}
 */
function saveEnv(name) {
  const had = Object.hasOwn(process.env, name);
  const value = process.env[name];
  return () => { if (had) process.env[name] = value; else delete process.env[name]; };
}

describe('testamentBypassReason: when a tier must run locally, never through the pool (#2733)', () => {
  it('bypasses on TANGLECLAW_NO_TESTAMENT=1', () => {
    const restore = saveEnv('TANGLECLAW_NO_TESTAMENT');
    try {
      process.env.TANGLECLAW_NO_TESTAMENT = '1';
      assert.equal(stage.testamentBypassReason(REPO, {}), 'TANGLECLAW_NO_TESTAMENT=1');
    } finally { restore(); }
  });

  it('bypasses on CI=true and on GITHUB_ACTIONS=true', () => {
    const restoreCi = saveEnv('CI');
    const restoreGa = saveEnv('GITHUB_ACTIONS');
    const restoreNo = saveEnv('TANGLECLAW_NO_TESTAMENT');
    // The opt-out outranks CI, and a tier run here on purpose has it set (#3979).
    delete process.env.TANGLECLAW_NO_TESTAMENT;
    try {
      delete process.env.GITHUB_ACTIONS;
      process.env.CI = 'true';
      assert.equal(stage.testamentBypassReason(REPO, {}), 'CI');
      delete process.env.CI;
      process.env.GITHUB_ACTIONS = 'true';
      assert.equal(stage.testamentBypassReason(REPO, {}), 'CI');
    } finally { restoreCi(); restoreGa(); restoreNo(); }
  });

  it('bypasses a root other than this repository unless an io.testament seam is given', () => {
    const restoreCi = saveEnv('CI');
    const restoreGa = saveEnv('GITHUB_ACTIONS');
    const restoreNo = saveEnv('TANGLECLAW_NO_TESTAMENT');
    delete process.env.CI;
    delete process.env.GITHUB_ACTIONS;
    delete process.env.TANGLECLAW_NO_TESTAMENT;
    try {
      const fixtureRoot = path.join(os.tmpdir(), 'not-this-repo');
      assert.match(stage.testamentBypassReason(fixtureRoot, {}), /is not this repository/);
      assert.equal(stage.testamentBypassReason(fixtureRoot, { testament: {} }), null);
      assert.equal(stage.testamentBypassReason(REPO, {}), null, 'this repository, no opt-out: offload is allowed');
    } finally { restoreCi(); restoreGa(); restoreNo(); }
  });
});

describe('runTestament: parses --json output, never throws on a bad one (#2733)', () => {
  it('reports ok:false when no binary resolves', () => {
    assert.deepEqual(stage.runTestament(['run', '--probe', '--json'], 1000, { bin: null }), { ok: false, exitCode: null, parsed: null });
  });

  it('parses JSON stdout alongside the exit code', () => {
    const spawnSync = () => ({ status: 0, stdout: JSON.stringify({ status: 'ok' }) });
    assert.deepEqual(
      stage.runTestament(['run', '--probe', '--json'], 1000, { bin: '/bin/true', spawnSync }),
      { ok: true, exitCode: 0, parsed: { status: 'ok' } }
    );
  });

  it('treats unparseable stdout as ok with parsed:null, never a throw', () => {
    const spawnSync = () => ({ status: 2, stdout: 'not json' });
    assert.deepEqual(
      stage.runTestament(['run'], 1000, { bin: '/bin/true', spawnSync }),
      { ok: true, exitCode: 2, parsed: null }
    );
  });

  it('treats a spawn error as ok:false rather than throwing', () => {
    const spawnSync = () => ({ error: new Error('ENOENT'), status: null });
    assert.deepEqual(
      stage.runTestament(['run'], 1000, { bin: '/bin/true', spawnSync }),
      { ok: false, exitCode: null, parsed: null }
    );
  });
});

describe('offloadTier: probe then run, falling through on anything but a clean pass or fail (#2733)', () => {
  // CI itself sets CI=true (and GITHUB_ACTIONS=true), which would bypass every
  // one of these tests before they ever reach the mock seam — clear the real
  // environment's opt-outs so each test controls its own bypass conditions.
  let restoreCiEnv;
  beforeEach(() => {
    const restores = [saveEnv('CI'), saveEnv('GITHUB_ACTIONS'), saveEnv('TANGLECLAW_NO_TESTAMENT')];
    delete process.env.CI;
    delete process.env.GITHUB_ACTIONS;
    delete process.env.TANGLECLAW_NO_TESTAMENT;
    restoreCiEnv = () => restores.forEach((r) => r());
  });
  afterEach(() => restoreCiEnv());

  it('is bypassed under CI without ever calling spawnSync', () => {
    const restore = saveEnv('CI');
    process.env.CI = 'true';
    try {
      let called = false;
      const out = sink();
      const err = sink();
      const code = stage.offloadTier('small', { root: REPO, out, err, testament: { spawnSync: () => { called = true; } } });
      assert.equal(code, null);
      assert.equal(called, false);
      assert.equal(out.text(), '');
      assert.equal(err.text(), '');
    } finally { restore(); }
  });

  it('falls through, naming the probe\'s error code, when the probe is not ok', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 2, stdout: JSON.stringify({ status: 'machine_not_set_up', error: { code: 'machine_not_set_up' } }) }
      : assert.fail('must not run after a failed probe'));
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.equal(out.text(), '', 'a fallback diagnostic is not a result');
    assert.match(err.text(), /^testament: pool unavailable for small \(machine_not_set_up\); running locally$/m);
  });

  it('returns 0 and prints the pool\'s counts on a clean pass, with a visible stderr notice before each blocking call', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 0, stdout: JSON.stringify({ exit_code: 0, report: { counts: { tests: 10, pass: 10 } } }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, 0);
    assert.match(err.text(), /^testament: probing the pool for small\.\.\.$/m);
    assert.match(err.text(), /^testament: running small on the pool \(this blocks until the batch finishes\)\.\.\.$/m);
    assert.match(out.text(), /^testament: small passed on the pool \({"tests":10,"pass":10}\)$/m);
  });

  it('returns 1 and names failing items on a pool failure', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 1, stdout: JSON.stringify({ exit_code: 1, report: { items: [{ id: 'test/a.test.js::one' }] } }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, 1);
    assert.match(out.text(), /^testament: small failed on the pool:\n {2}test\/a\.test\.js::one$/m);
  });

  it('falls through on a pass exit code whose envelope carries no usable report', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 0, stdout: JSON.stringify({ exit_code: 0, note: 'pass but no report key' }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.match(err.text(), /^testament: pool run for small reported pass but the envelope carries no usable report; running locally$/m);
  });

  it('falls through on a pass exit code whose report has no counts key at all', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 0, stdout: JSON.stringify({ exit_code: 0, report: {} }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.match(err.text(), /^testament: pool run for small reported pass but the envelope carries no usable report; running locally$/m);
  });

  it('falls through on a pass exit code whose report.counts is an empty object, never trusted as a vacuous pass', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 0, stdout: JSON.stringify({ exit_code: 0, report: { counts: {} } }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.equal(out.text(), '', 'an empty counts object must never be printed as a trusted pass');
    assert.match(err.text(), /^testament: pool run for small reported pass but the envelope carries no usable report; running locally$/m);
  });

  it('falls through on a fail exit code whose envelope\'s report.items is not an array', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 1, stdout: JSON.stringify({ exit_code: 1, report: { items: 'not-an-array' } }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.match(err.text(), /^testament: pool run for small reported failure but the envelope carries no usable report; running locally$/m);
  });

  it('falls through on a fail exit code whose report.items is empty, never trusted as a vacuous failure', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 1, stdout: JSON.stringify({ exit_code: 1, report: { items: [] } }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.match(err.text(), /^testament: pool run for small reported failure but the envelope carries no usable report; running locally$/m);
  });

  it('falls through when the envelope\'s own exit_code disagrees with the process exit code', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 0, stdout: JSON.stringify({ exit_code: 1, report: { counts: { tests: 1 } } }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.match(err.text(), /^testament: pool run for small exited 0 \(unknown\); running locally$/m);
  });

  it('falls through on any other exit code after a clean probe, naming it', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 2, stdout: JSON.stringify({ error: { code: 'unknown_project' } }) });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.match(err.text(), /^testament: pool run for small exited 2 \(unknown_project\); running locally$/m);
  });

  it('falls through when the run produces no parseable report', () => {
    const out = sink();
    const err = sink();
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 0, stdout: 'not json' });
    const code = stage.offloadTier('small', { root: REPO, out, err, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, null);
    assert.match(err.text(), /^testament: pool run for small produced no usable report; running locally$/m);
  });
});

describe('main wires stages 3-5 through offloadTier before the local run (#2733)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-stage-offload-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Same reason as the offloadTier describe above: neutralize CI's own CI=true
  // so these tests control offload bypass themselves.
  let restoreCiEnv;
  beforeEach(() => {
    const restores = [saveEnv('CI'), saveEnv('GITHUB_ACTIONS'), saveEnv('TANGLECLAW_NO_TESTAMENT')];
    delete process.env.CI;
    delete process.env.GITHUB_ACTIONS;
    delete process.env.TANGLECLAW_NO_TESTAMENT;
    restoreCiEnv = () => restores.forEach((r) => r());
  });
  afterEach(() => restoreCiEnv());
  fs.mkdirSync(path.join(root, 'test', 'helpers'), { recursive: true });
  fs.writeFileSync(path.join(root, 'test', 'helpers', 'preload-small.js'), `require(${JSON.stringify(path.join(REPO, 'test', 'helpers', 'preload-small.js'))});\n`);
  fs.writeFileSync(path.join(root, 'test', 'a.test.js'), "'use strict';\nconst { test } = require('node:test');\ntest('one', () => {});\n");
  fs.writeFileSync(path.join(root, 'test', 'tiers.json'), `${JSON.stringify({ small: ['test/a.test.js'], medium: [], large: [] }, null, 2)}\n`);

  it('returns the pool\'s verdict and never runs node locally on a clean pass', () => {
    const out = sink();
    const err = sink();
    const junitPath = path.join(root, 'offload-pass.xml');
    const spawnSync = (bin, argv) => (argv.includes('--probe')
      ? { status: 0, stdout: JSON.stringify({ status: 'ok' }) }
      : { status: 0, stdout: JSON.stringify({ exit_code: 0, report: { counts: { tests: 1 } } }) });
    const code = stage.main(['3', '--junit', junitPath], { stdout: out, stderr: err, root, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, 0);
    assert.equal(fs.existsSync(junitPath), false, 'a pool run writes no junit report');
    assert.match(out.text(), /^testament: small passed on the pool/m);
  });

  it('falls through to the ordinary local run when the seam reports the pool unavailable', () => {
    const out = sink();
    const err = sink();
    const junitPath = path.join(root, 'offload-fallback.xml');
    const spawnSync = () => ({ status: 2, stdout: JSON.stringify({ status: 'machine_not_set_up', error: { code: 'machine_not_set_up' } }) });
    const code = stage.main(['3', '--junit', junitPath], { stdout: out, stderr: err, root, testament: { bin: '/bin/true', spawnSync } });
    assert.equal(code, 0, out.text());
    assert.ok(fs.existsSync(junitPath), 'the local fallback run wrote its own junit report');
    assert.match(err.text(), /^testament: pool unavailable for small \(machine_not_set_up\); running locally$/m);
    assert.match(out.text(), /^stage 3 \(small, 1 files, guard/m);
  });
});

/** Stands in for the check of this checkout's own lessons files, which differ from one machine to the next. */
const IN_ORDER = () => 0;

describe('pre-push-gate: the lessons files come first (#4365)', () => {
  const originalMain = stage.main;
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gate-lessons-')); });
  afterEach(() => { stage.main = originalMain; fs.rmSync(tmp, { recursive: true, force: true }); });

  /**
   * Run the gate, with both stages green, on a real repository whose lessons name one glob.
   * @param {string} glob
   * @returns {{code: number, stages: string[], text: string}}
   */
  function push(glob) {
    const stages = [];
    stage.main = (argv) => { stages.push(argv[0]); return 0; };
    const dir = path.join(tmp, '.claude', 'rules', 'learnings');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'garden.js'), '');
    fs.writeFileSync(path.join(dir, 'garden.md'), `---\npaths: "${glob}"\n---\n- **L-901** Water the roses.\n`);
    initRepo(tmp);
    execFileSync('git', ['-C', tmp, 'add', 'garden.js']);
    const out = sink();
    const code = prePushGate.runGate('origin/main', { stdout: out, root: tmp });
    return { code, stages, text: out.text() };
  }

  it('asks git which files there are, blocks once the lessons were in order, and then runs no stage', () => {
    assert.deepEqual(push('*.py').stages, ['1', '2'], 'a warning must not block');
    const good = push('*.js');
    assert.deepEqual([good.code, good.stages], [0, ['1', '2']]);
    assert.match(good.text, /^lessons: 1 rule\(s\) in 1 file\(s\), in order$/m);
    const bad = push('*.py');
    assert.deepEqual([bad.code, bad.stages], [1, []]);
    assert.match(bad.text, /fault: garden\.md: no tracked file matches paths: \*\.py\n.*\npre-push gate: the lessons files are not in order; push blocked\n$/);
  });
});

describe('pre-push-gate: chaining stage 1 then stage 2', () => {
  const originalMain = stage.main;
  afterEach(() => { stage.main = originalMain; });

  it('runs stage 2 only when stage 1 is green, and reports green overall', () => {
    const calls = [];
    stage.main = (argv) => { calls.push(argv); return 0; };
    const out = sink();
    const code = prePushGate.runGate('origin/main', { stdout: out, lessons: IN_ORDER });
    assert.equal(code, 0);
    assert.deepEqual(calls, [['1'], ['2', '--base', 'origin/main']]);
    assert.match(out.text(), /stage 1 and stage 2 are green; push allowed/);
  });

  it('blocks on stage 1 red without ever calling stage 2', () => {
    const calls = [];
    stage.main = (argv) => { calls.push(argv); return 1; };
    const out = sink();
    const code = prePushGate.runGate('origin/main', { stdout: out, lessons: IN_ORDER });
    assert.equal(code, 1);
    assert.deepEqual(calls, [['1']], 'stage 2 must not run after a red stage 1');
    assert.match(out.text(), /stage 1 failed; push blocked/);
  });

  it('blocks on stage 2 red after a green stage 1', () => {
    stage.main = (argv) => (argv[0] === '1' ? 0 : 1);
    const out = sink();
    const code = prePushGate.runGate('origin/main', { stdout: out, lessons: IN_ORDER });
    assert.equal(code, 1);
    assert.match(out.text(), /stage 2 failed; push blocked/);
  });

  it('passes --base through to stage 2', () => {
    const calls = [];
    stage.main = (argv) => { calls.push(argv); return 0; };
    prePushGate.runGate('some-other-branch', { stdout: sink(), lessons: IN_ORDER });
    assert.deepEqual(calls[1], ['2', '--base', 'some-other-branch']);
  });
});

describe('pre-push-gate: parseArgs', () => {
  it('defaults base to origin/main', () => {
    assert.deepEqual(prePushGate.parseArgs([]), { base: 'origin/main' });
  });

  it('accepts --base', () => {
    assert.deepEqual(prePushGate.parseArgs(['--base', 'main']), { base: 'main' });
  });

  it('refuses an unknown or incomplete argument', () => {
    assert.throws(() => prePushGate.parseArgs(['--nope']), /unknown or incomplete argument: --nope/);
    assert.throws(() => prePushGate.parseArgs(['--base']), /unknown or incomplete argument: --base/);
  });
});

describe('pre-push-gate: main', () => {
  it('runs the gate', () => {
    const originalMain = stage.main;
    try {
      stage.main = () => 0;
      const out = sink();
      assert.equal(prePushGate.main([], { stdout: out, lessons: IN_ORDER }), 0);
      assert.match(out.text(), /stage 1 and stage 2 are green/);
    } finally {
      stage.main = originalMain;
    }
  });

  it('a parse error returns 1 and prints the usage', () => {
    const out = sink();
    assert.equal(prePushGate.main(['--nope'], { stdout: out }), 1);
    assert.match(out.text(), /unknown or incomplete argument: --nope/);
  });
});
