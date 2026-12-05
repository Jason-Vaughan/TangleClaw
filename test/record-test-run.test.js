'use strict';

/**
 * `scripts/record-test-run.js`: the suite recorded as Prawduct's evidence
 * without Prawduct under-counting it (#2521).
 *
 * Every seam is injected: suite-evidence.js is replaced by a function that
 * writes a fixture report where it was told to, and prawduct-hook by one that
 * writes `.prawduct/.test-evidence.json` the way Prawduct 3.6.1 counts (only
 * beneath top-level suites, modelled by `prawductView`). Each test works in its
 * own temporary root, so the receipt and the kept reports are real files.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const recorder = require('../scripts/record-test-run');
const results = require('../lib/test-results');
const suite = require('../scripts/suite-evidence');

const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);

/**
 * A junit document with the runner's summary as trailing comments placed
 * inside the `<undefined name="root">` element, the shape that hid #2521's red.
 *
 * @param {{fail?: boolean}} [opts] - Make the case inside `<undefined>` fail
 * @returns {string}
 */
function report({ fail = false } = {}) {
  const inner = fail
    ? '\t\t<testcase name="c2"><failure message="boom">Error: boom</failure></testcase>'
    : '\t\t<testcase name="c2"/>';
  return '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n'
    + '\t<testsuite name="first">\n\t\t<testcase name="a"/>\n\t\t<testcase name="s"><skipped type="skipped" message="host"/></testcase>\n\t</testsuite>\n'
    + '\t<testcase name="stray"/>\n'
    + '\t<undefined name="root">\n'
    + `\t\t<testcase name="c1"/>\n${inner}\n`
    + `\t<!-- tests 5 -->\n\t<!-- suites 1 -->\n\t<!-- pass ${fail ? 3 : 4} -->\n\t<!-- fail ${fail ? 1 : 0} -->\n`
    + '\t<!-- cancelled 0 -->\n\t<!-- skipped 1 -->\n\t<!-- todo 0 -->\n'
    + '\t</undefined>\n</testsuites>\n';
}

/**
 * Prawduct's recorder as measured: counts the hoisted report's leaves beneath
 * top-level suites and writes its record.
 *
 * @param {string} root - The repository root
 * @param {object} [opts]
 * @param {object} [opts.override] - Fields to write instead of the counted ones
 * @param {number} [opts.status] - The exit status to return (default 0)
 * @param {boolean} [opts.skipWrite] - Simulate a real invocation that never wrote anything, despite returning `status`
 * @returns {function(string[]): {status: number}}
 */
function fakePrawduct(root, { override = {}, status = 0, skipWrite = false } = {}) {
  return (args) => {
    if (skipWrite) return { status };
    const file = args[args.indexOf('--from-junit') + 1];
    const v = results.prawductView(fs.readFileSync(file, 'utf8'));
    const failed = v.failures + v.errors;
    const record = {
      command: `--from-junit ${file}`,
      evidence_tree: TREE,
      passed: v.testcases - failed - v.skipped, failed, skipped: v.skipped, ...override
    };
    fs.mkdirSync(path.join(root, '.prawduct'), { recursive: true });
    fs.writeFileSync(path.join(root, '.prawduct', '.test-evidence.json'), JSON.stringify(record));
    return { status };
  };
}

let root;
let lines;
let calls;

/**
 * The seams for one run, every one recorded in `calls`.
 *
 * @param {object} [opts]
 * @param {string|null} [opts.xml] - What suite-evidence writes; null writes nothing
 * @param {number} [opts.status] - suite-evidence's exit code
 * @param {object} [opts.env] - The environment
 * @param {function} [opts.prawduct] - The prawduct-hook seam
 * @param {boolean} [opts.ignored] - Whether git ignores a path under --keep
 * @param {function(number): {head: string, tree: string, status: string}} [opts.checkout] - What git answers on its
 *   Nth reading of the checkout (0 before the run); a clean HEAD/TREE every time by default
 * @returns {object}
 */
function seams({ xml = report(), status = 0, env = {}, prawduct, checkout = () => ({ head: HEAD, tree: TREE, status: '' }), ignored = true } = {}) {
  let reading = -1;
  return {
    root,
    env,
    stdout: { write: (s) => lines.push(s) },
    now: () => new Date('2026-10-23T18:00:00Z'),
    git: (args) => {
      // readCheckout asks status first, then HEAD, then HEAD^{tree}: status starts a new reading.
      if (args[0] === 'status') reading++;
      const c = checkout(reading);
      calls.git.push(args.join(' '));
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${args[1] === 'HEAD' ? c.head : c.tree}\n` };
      if (args[0] === 'check-ignore') return { status: ignored ? 0 : 1, stdout: '' };
      return { status: 0, stdout: c.status };
    },
    runSuiteEvidence: (args, childEnv) => {
      calls.suite.push({ args, env: childEnv });
      if (xml !== null) fs.writeFileSync(args[args.indexOf('--junit') + 1], xml);
      return { status };
    },
    runPrawduct: (args) => {
      calls.prawduct.push(args);
      return (prawduct || fakePrawduct(root))(args);
    }
  };
}

/** @returns {object} The receipt the run wrote */
function receipt() {
  return JSON.parse(fs.readFileSync(path.join(root, '.tangleclaw', 'test-recorder.json'), 'utf8'));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'record-test-run-'));
  lines = [];
  calls = { suite: [], prawduct: [], git: [] };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('record-test-run: a green run, recorded whole', () => {
  it('hands Prawduct the hoisted report and verifies it recorded every leaf', () => {
    assert.equal(recorder.recordTestRun([], seams()), 0);
    const r = receipt();
    assert.equal(r.verdict, 'recorded');
    assert.equal(r.refusal, null);
    assert.deepEqual({ passed: r.prawduct.passed, failed: r.prawduct.failed, skipped: r.prawduct.skipped }, { passed: 4, failed: 0, skipped: 1 });
    assert.deepEqual(calls.prawduct, [['test-evidence', 'record', '--from-junit', r.hoisted.path]]);
    assert.match(lines.join(''), /it would have read 2 of the raw report/);
  });

  it('keeps both reports, named by the head, with their digests in the receipt', () => {
    recorder.recordTestRun([], seams());
    const r = receipt();
    assert.equal(r.raw.path, path.join(root, '.tangleclaw', 'test-runs', `${HEAD}.raw.junit.xml`));
    assert.equal(r.hoisted.path, path.join(root, '.tangleclaw', 'test-runs', `${HEAD}.prawduct.junit.xml`));
    assert.equal(fs.readFileSync(r.raw.path, 'utf8'), report());
    assert.match(r.raw.sha256, /^[0-9a-f]{64}$/);
    assert.match(r.hoisted.sha256, /^[0-9a-f]{64}$/);
    assert.equal(r.hoisted.added, 2);
    assert.deepEqual([r.head, r.tree, r.dirty, r.mode, r.written_at], [HEAD, TREE, false, 'local', '2026-10-23T18:00:00.000Z']);
    assert.equal(r.prawduct.evidence_tree, TREE);
    assert.equal(r.summary.tests, 5);
    assert.equal(r.tally.testcases, 5);
  });

  it('keeps the reports where --keep says, inside the checkout when git ignores it', () => {
    assert.equal(recorder.recordTestRun(['--keep', 'elsewhere'], seams()), 0);
    assert.equal(receipt().raw.path, path.join(root, 'elsewhere', `${HEAD}.raw.junit.xml`));
    assert.ok(calls.git.includes(`check-ignore -q -- ${path.join('elsewhere', `${HEAD}.raw.junit.xml`)}`));
  });

  it('refuses a --keep inside the checkout that git does not ignore, before running anything', () => {
    assert.equal(recorder.recordTestRun(['--keep', 'reports'], seams({ ignored: false })), 1);
    assert.equal(receipt().refusal.step, 'args');
    assert.match(receipt().refusal.reason, /--keep reports is inside the checkout and not ignored by git/);
    assert.equal(calls.suite.length, 0);
  });

  it('takes a --keep outside the checkout without asking git', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'record-test-run-keep-'));
    try {
      assert.equal(recorder.recordTestRun(['--keep', outside], seams({ ignored: false })), 0);
      assert.equal(receipt().raw.path, path.join(outside, `${HEAD}.raw.junit.xml`));
      assert.ok(!calls.git.some((c) => c.startsWith('check-ignore')));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('runs suite-evidence.js with the environment and --base passed through, never a suite of its own', () => {
    const env = { TANGLECLAW_SUITE_EVIDENCE: 'ci', PATH: '/x' };
    recorder.recordTestRun(['--base', 'main'], seams({ env }));
    assert.equal(calls.suite.length, 1);
    assert.deepEqual(calls.suite[0].args.slice(2), ['--base', 'main']);
    assert.equal(calls.suite[0].env, env);
    assert.equal(receipt().mode, 'ci');
  });
});

describe('record-test-run: each step refuses, and nothing reaches Prawduct before step 4', () => {
  it('refuses at run when suite-evidence wrote no report (a ci-mode refusal)', () => {
    assert.equal(recorder.recordTestRun([], seams({ xml: null, status: 1 })), 1);
    assert.deepEqual(receipt().refusal, { step: 'run', reason: `suite-evidence.js wrote no report at ${path.join(root, '.tangleclaw', 'test-runs', `${HEAD}.raw.junit.xml`)} (exit 1)` });
    assert.equal(calls.prawduct.length, 0);
    assert.match(lines.join(''), /nothing was recorded/);
  });

  it('never reads a report an earlier attempt left for the same head', () => {
    const keep = path.join(root, '.tangleclaw', 'test-runs');
    fs.mkdirSync(keep, { recursive: true });
    fs.writeFileSync(path.join(keep, `${HEAD}.raw.junit.xml`), report());
    assert.equal(recorder.recordTestRun([], seams({ xml: null })), 1);
    assert.equal(receipt().refusal.step, 'run');
    assert.equal(calls.prawduct.length, 0);
  });

  it('refuses at run on a mode the environment does not name, running nothing', () => {
    assert.equal(recorder.recordTestRun([], seams({ env: { TANGLECLAW_SUITE_EVIDENCE: 'cl' } })), 1);
    assert.equal(receipt().refusal.step, 'run');
    assert.match(receipt().refusal.reason, /selects no mode/);
    assert.equal(calls.suite.length, 0);
  });

  it('refuses at reconcile on a red report, the red #2521 recorded as green', () => {
    assert.equal(recorder.recordTestRun([], seams({ xml: report({ fail: true }), status: 1 })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /counts 1 failed/);
    assert.equal(calls.prawduct.length, 0);
  });

  it('refuses at run when the suite exited non-zero over a green report', () => {
    assert.equal(recorder.recordTestRun([], seams({ status: 3 })), 1);
    assert.deepEqual(receipt().refusal, { step: 'run', reason: 'suite-evidence.js exited 3 although its report reads green' });
    assert.equal(calls.prawduct.length, 0);
  });

  it('refuses at hoist on a report shape it does not recognise', () => {
    const xml = report().replace('\t<testcase name="stray"/>\n', '\t<properties/>\n\t<testcase name="stray"/>\n');
    assert.equal(recorder.recordTestRun([], seams({ xml })), 1);
    assert.equal(receipt().refusal.step, 'hoist');
    assert.match(receipt().refusal.reason, /unexpected top-level element <properties>/);
    assert.equal(calls.prawduct.length, 0);
  });

  it('refuses at ingest when prawduct-hook does, without claiming a record it may not have made', () => {
    const prawduct = () => ({ status: 2, stderr: 'error: refusing to record' });
    assert.equal(recorder.recordTestRun([], seams({ prawduct })), 1);
    assert.deepEqual(receipt().refusal, { step: 'ingest', reason: 'prawduct-hook test-evidence record exited 2: error: refusing to record' });
    assert.match(lines.join(''), /the prior evidence was already cleared before this attempt, so nothing current exists/);
    assert.doesNotMatch(lines.join(''), /marks Prawduct's record wrong/);
  });

  it('writes a refused receipt for an unexpected error, then lets the error through', () => {
    // An earlier run's receipt must not survive beside this head reading "recorded".
    fs.mkdirSync(path.join(root, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(root, '.tangleclaw', 'test-recorder.json'), JSON.stringify({ verdict: 'recorded' }));
    const io = seams();
    io.runPrawduct = () => { throw new Error('disk on fire'); };
    assert.throws(() => recorder.recordTestRun([], io), /disk on fire/);
    assert.equal(receipt().verdict, 'refused');
    assert.deepEqual(receipt().refusal, { step: 'error', reason: 'disk on fire' });
  });

  it('refuses at ingest when prawduct-hook cannot be started', () => {
    const prawduct = () => ({ status: null, error: new Error('spawn prawduct-hook ENOENT') });
    assert.equal(recorder.recordTestRun([], seams({ prawduct })), 1);
    assert.match(receipt().refusal.reason, /could not be started: spawn prawduct-hook ENOENT/);
  });

  it('refuses at verify when Prawduct recorded fewer leaves than the report holds', () => {
    // What 3.6.1 records for the raw report: 2 leaves beneath top-level suites.
    const prawduct = fakePrawduct(root, { override: { passed: 1, failed: 0, skipped: 1 } });
    assert.equal(recorder.recordTestRun([], seams({ prawduct })), 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'verify');
    assert.match(r.refusal.reason, /Prawduct recorded 2 leaves \(passed 1 \+ failed 0 \+ skipped 1\); the report holds 5/);
    assert.match(lines.join(''), /the receipt marks Prawduct's record wrong/);
  });

  it('refuses at verify when the record is not the one this run asked for', () => {
    const prawduct = fakePrawduct(root, { override: { command: '--from-junit /tmp/someone-else.xml' } });
    assert.equal(recorder.recordTestRun([], seams({ prawduct })), 1);
    assert.match(receipt().refusal.reason, /is not the record of/);
  });

  it('refuses at verify when the record cannot be read back', () => {
    assert.equal(recorder.recordTestRun([], seams({ prawduct: () => ({ status: 0 }) })), 1);
    assert.match(receipt().refusal.reason, /could not be read back/);
  });
});

describe('record-test-run: the record names the one clean commit that ran', () => {
  it('refuses a dirty checkout before running anything', () => {
    const checkout = () => ({ head: HEAD, tree: TREE, status: ' M lib/x.js\n?? scratch.txt' });
    assert.equal(recorder.recordTestRun([], seams({ checkout })), 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'run');
    assert.match(r.refusal.reason, /not clean before the run: M lib\/x\.js; \?\? scratch\.txt/);
    assert.equal(r.dirty, true);
    assert.equal(calls.suite.length, 0);
    assert.equal(calls.prawduct.length, 0);
  });

  it('refuses when HEAD moved while the suite ran, recording nothing', () => {
    const moved = 'c'.repeat(40);
    const checkout = (n) => (n === 0 ? { head: HEAD, tree: TREE, status: '' } : { head: moved, tree: 'd'.repeat(40), status: '' });
    assert.equal(recorder.recordTestRun([], seams({ checkout })), 1);
    assert.match(receipt().refusal.reason, new RegExp(`HEAD moved after the suite: the run began on ${HEAD}.*now ${moved}`));
    assert.equal(calls.suite.length, 1);
    assert.equal(calls.prawduct.length, 0);
  });

  it('refuses when the checkout went dirty during the suite', () => {
    const checkout = (n) => ({ head: HEAD, tree: TREE, status: n === 0 ? '' : ' M scripts/record-test-run.js' });
    assert.equal(recorder.recordTestRun([], seams({ checkout })), 1);
    assert.match(receipt().refusal.reason, /not clean after the suite: M scripts\/record-test-run\.js/);
    assert.equal(calls.prawduct.length, 0);
  });

  it('checks the checkout again just before the ingest', () => {
    // Readings: 0 at start, 1 after the suite, 2 before the ingest.
    const checkout = (n) => ({ head: HEAD, tree: TREE, status: n === 2 ? '?? late.txt' : '' });
    assert.equal(recorder.recordTestRun([], seams({ checkout })), 1);
    assert.match(receipt().refusal.reason, /not clean before the ingest: \?\? late\.txt/);
    assert.equal(calls.prawduct.length, 0);
  });

  it('refuses at verify when Prawduct captured a different tree than the one that ran', () => {
    const prawduct = fakePrawduct(root, { override: { evidence_tree: 'e'.repeat(40) } });
    assert.equal(recorder.recordTestRun([], seams({ prawduct })), 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'verify');
    assert.equal(r.refusal.reason, `Prawduct captured tree ${'e'.repeat(40)} at ingest; the run was of ${HEAD}'s tree ${TREE}`);
  });

  it('refuses at verify when Prawduct\'s record carries no evidence_tree', () => {
    const prawduct = fakePrawduct(root, { override: { evidence_tree: undefined } });
    assert.equal(recorder.recordTestRun([], seams({ prawduct })), 1);
    assert.match(receipt().refusal.reason, /carries no evidence_tree/);
  });
});

describe('record-test-run: arguments and the comparison', () => {
  it('refuses an unknown argument and a flag with no value, and still writes the receipt', () => {
    assert.equal(recorder.recordTestRun(['--junit', 'x'], seams()), 1);
    assert.match(receipt().refusal.reason, /unknown argument "--junit"/);
    assert.throws(() => recorder.parseArgs(['--keep']), /--keep needs a value/);
    assert.deepEqual(recorder.parseArgs(['--keep', 'k', '--base', 'b']), { keep: 'k', base: 'b' });
  });

  it('names every disagreement between a record and the report', () => {
    const tally = { testcases: 5, testsuites: 1, failures: 0, skipped: 1, todo: 1 };
    assert.deepEqual(recorder.disagreements({ passed: 3, failed: 0, skipped: 2 }, tally), []);
    assert.deepEqual(recorder.disagreements({ passed: 1, failed: 1, skipped: 1 }, tally), [
      'Prawduct recorded 3 leaves (passed 1 + failed 1 + skipped 1); the report holds 5',
      'Prawduct recorded failed 1, not the 0 this report\'s validated exemption tolerates',
      'Prawduct recorded skipped 1; the report holds 2 skipped elements'
    ]);
    assert.match(recorder.disagreements({ passed: '3', failed: 0, skipped: 2 }, tally)[0], /not integers/);
  });

  // #3573 post-merge: a validated exemption raises the tolerated failed
  // count exactly, never masking a genuine mismatch on either side.
  it('a validated exemption tolerates exactly its own fail+cancelled count, never more or less', () => {
    const tally = { testcases: 5, testsuites: 1, failures: 1, skipped: 0, todo: 0 };
    assert.deepEqual(recorder.disagreements({ passed: 4, failed: 1, skipped: 0 }, tally, { fail: 1, cancelled: 0 }), []);
    assert.deepEqual(recorder.disagreements({ passed: 5, failed: 0, skipped: 0 }, tally, { fail: 1, cancelled: 0 }), [
      'Prawduct recorded failed 0, not the 1 this report\'s validated exemption tolerates'
    ], 'under-counting (masking the real disclosed failure) still refuses');
    assert.deepEqual(recorder.disagreements({ passed: 3, failed: 2, skipped: 0 }, tally, { fail: 1, cancelled: 0 }), [
      'Prawduct recorded failed 2, not the 1 this report\'s validated exemption tolerates'
    ], 'over-counting beyond the validated exemption (a real, non-exempt failure) still refuses');
  });

  it('runs the suite through suite-evidence.js, the script beside it', () => {
    assert.equal(recorder.SUITE_EVIDENCE, path.join(__dirname, '..', 'scripts', 'suite-evidence.js'));
    assert.ok(fs.existsSync(recorder.SUITE_EVIDENCE));
  });
});

/**
 * The `test_command` every governed checkout declares in
 * `.prawduct/project-state.yaml` once #2371 Step 3 lands: the
 * `suite-evidence.js` wrapper, split on spaces. Pinned here as text because
 * that file is per-checkout and gitignored: a checkout that declares one
 * must declare exactly this. In local mode (no `TANGLECLAW_SUITE_EVIDENCE`
 * set) the wrapper runs today's raw command unchanged — `test/test-stage.js`
 * pins that one, not this — so declaring this wrapper changes nothing a
 * gate sees until the environment says otherwise.
 */
const DECLARED_TEST_COMMAND = 'node scripts/suite-evidence.js --junit {junit_xml}'.split(' ');

/**
 * The `test_command` this checkout's project state declares, or null where
 * the checkout has no project state (CI's clone) or declares none.
 *
 * @returns {string[]|null} The command split on spaces, `node` first
 */
function declaredTestCommand() {
  const file = path.join(__dirname, '..', '.prawduct', 'project-state.yaml');
  if (!fs.existsSync(file)) return null;
  const m = /^test_command:\s*"([^"]+)"\s*$/m.exec(fs.readFileSync(file, 'utf8'));
  return m ? m[1].split(' ') : null;
}

describe('record-test-run: the declared test_command contract (#2371 Step 3)', () => {
  it('this checkout, if it declares one, declares the suite-evidence wrapper', () => {
    // A checkout with no `.prawduct/project-state.yaml` at all (CI's clone) declares
    // nothing and is skipped — but a checkout that HAS the file must parse to a
    // non-null command; a present file whose `test_command` is missing or not in the
    // `"..."`-quoted form `declaredTestCommand` reads must fail here, not pass by
    // silently reading the same null as "no file".
    const file = path.join(__dirname, '..', '.prawduct', 'project-state.yaml');
    if (!fs.existsSync(file)) return;
    const declared = declaredTestCommand();
    assert.ok(declared, 'this checkout\'s project state declares a test_command in the recognized form');
    assert.deepEqual(declared, DECLARED_TEST_COMMAND, 'this checkout\'s project state declares the pinned command');
  });
});

/**
 * A single-suite junit fragment in the exact node:test shape, for building
 * realistic #3573-post-merge shard/complement fixtures.
 *
 * @param {string} name
 * @param {number} tests
 * @param {number} failures
 * @param {string} inner
 * @returns {string}
 */
function fragment(name, tests, failures, inner) {
  return `\t<testsuite name="${name}" time="0.001" disabled="0" errors="0" tests="${tests}" failures="${failures}" skipped="0" hostname="h">\n${inner}\n\t</testsuite>`;
}
const CASE = (name) => `\t\t<testcase name="${name}" time="0.0001" classname="test"/>`;
const FAILED_CASE = (name) => `\t\t<testcase name="${name}" time="0.0001" classname="test" failure="boom">\n\t\t\t<failure type="testCodeFailure" message="boom">\nError: boom\n\t\t\t</failure>\n\t\t</testcase>`;

/**
 * A single shard's own junit document, with the runner's trailing summary.
 *
 * @param {string} suiteName
 * @param {number} tests
 * @param {number} fail
 * @param {string} inner
 * @returns {string}
 */
function shardXml(suiteName, tests, fail, inner) {
  const summary = { tests, suites: 1, pass: tests - fail, fail, cancelled: 0, skipped: 0, todo: 0 };
  const trailer = Object.entries(summary).map(([k, v]) => `\t<!-- ${k} ${v} -->`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${fragment(suiteName, tests, fail, inner)}\n${trailer}\n</testsuites>\n`;
}

/**
 * A byte-for-byte realistic #3573 ci-mode merged document, built with the
 * REAL `suite.mergeReports()` — never a hand-rolled approximation — so
 * these end-to-end tests exercise exactly what `suite-evidence.js` itself
 * would hand to `record-test-run.js`.
 *
 * @param {{mediumFail?: number, mode?: 'code'|'docs', corruptBinding?: boolean}} [opts]
 * @returns {string}
 */
function realMergedXml({ mediumFail = 0, mode = 'code', corruptBinding = false } = {}) {
  const smallXml = shardXml('alpha', 1, 0, CASE('a1'));
  const smallV = suite.requireReport(smallXml, 'small', {});
  const complementXml = shardXml('watcher', 1, 0, CASE('w1'));
  const complementV = suite.requireReport(complementXml, 'complement', {});
  const shards = [{ name: 'test-results-small', xml: smallXml, summary: smallV.summary }];
  let exemptSource = suite.EXEMPTION_SOURCE_NONE;
  let exemptFail = '0';
  if (mode === 'code') {
    const mediumInner = mediumFail > 0
      ? [CASE('b1'), FAILED_CASE('b2')].join('\n')
      : CASE('b1');
    const mediumXml = shardXml('beta', mediumFail > 0 ? 2 : 1, mediumFail, mediumInner);
    const mediumV = suite.requireReport(mediumXml, 'medium', { allowRed: true });
    shards.push({ name: 'test-results-medium', xml: mediumXml, summary: mediumV.summary });
    exemptSource = 'test-results-medium';
    exemptFail = String(mediumFail);
  }
  const binding = {
    workflow_run_id: '1', head: HEAD, mode,
    exempt_red_policy: corruptBinding ? 'some-other-policy' : suite.EXEMPTION_POLICY,
    exempt_red_source: exemptSource,
    exempt_red_fail: exemptFail,
    exempt_red_cancelled: '0'
  };
  return suite.mergeReports(shards, { xml: complementXml, summary: complementV.summary }, binding);
}

describe('record-test-run: #3573 post-merge — a validated medium exemption, end to end', () => {
  it('a real medium-red merge drives reconcile -> hoist -> ingest -> verify to exit 0, receipt showing the real failed count', () => {
    const xml = realMergedXml({ mediumFail: 1 });
    const env = { TANGLECLAW_SUITE_EVIDENCE: 'ci' };
    const code = recorder.recordTestRun([], seams({ xml, env }));
    assert.equal(code, 0, lines.join(''));
    const r = receipt();
    assert.equal(r.verdict, 'recorded');
    assert.equal(r.mode, 'ci');
    assert.deepEqual(r.exemption, { fail: 1, cancelled: 0 });
    // The real, disclosed count is never masked anywhere this receipt reports it.
    assert.equal(r.summary.fail, 1);
    assert.equal(r.tally.failures, 1);
    assert.equal(r.prawduct.failed, 1);
  });

  it('medium green (exemption present but zero) behaves exactly like today\'s plain green path', () => {
    const xml = realMergedXml({ mediumFail: 0 });
    const code = recorder.recordTestRun([], seams({ xml, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 0, lines.join(''));
    const r = receipt();
    assert.deepEqual(r.exemption, { fail: 0, cancelled: 0 });
    assert.equal(r.prawduct.failed, 0);
  });

  it('docs mode (no medium shard, explicit no-exemption form) behaves exactly like today\'s plain green path', () => {
    const xml = realMergedXml({ mode: 'docs' });
    const code = recorder.recordTestRun([], seams({ xml, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 0, lines.join(''));
    assert.deepEqual(receipt().exemption, { fail: 0, cancelled: 0 });
  });

  it('a non-medium (small) shard going red still refuses -- the exemption never covers it', () => {
    const smallRedXml = shardXml('alpha', 2, 1, [CASE('a1'), FAILED_CASE('a2')].join('\n'));
    const smallV = suite.requireReport(smallRedXml, 'small', { allowRed: true });
    const mediumXml = shardXml('beta', 1, 0, CASE('b1'));
    const mediumV = suite.requireReport(mediumXml, 'medium', { allowRed: true });
    const complementXml = shardXml('watcher', 1, 0, CASE('w1'));
    const complementV = suite.requireReport(complementXml, 'complement', {});
    const xml = suite.mergeReports(
      [{ name: 'test-results-small', xml: smallRedXml, summary: smallV.summary }, { name: 'test-results-medium', xml: mediumXml, summary: mediumV.summary }],
      { xml: complementXml, summary: complementV.summary },
      { workflow_run_id: '1', head: HEAD, mode: 'code', exempt_red_policy: suite.EXEMPTION_POLICY, exempt_red_source: 'test-results-medium', exempt_red_fail: '0', exempt_red_cancelled: '0' }
    );
    const code = recorder.recordTestRun([], seams({ xml, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'reconcile');
  });

  // #3573 post-merge Critic finding (WARNING): the "uncounted failure
  // element" anomaly (a suite body that threw before its tests ran, which
  // the runner itself reports as fail 0 and exits 0 for) must still refuse
  // even with a present, valid exemption elsewhere in the document --
  // exercised explicitly, not left to the arithmetic's own mutual
  // exclusivity (a nonzero exemption implies nonzero summary.fail, which
  // itself rules the anomaly's own trigger out) to go untested.
  it('an uncounted failure element (outside medium, structurally hidden) refuses even with a present, valid (zero) exemption', () => {
    const xml = realMergedXml({ mediumFail: 0 }); // medium green: exemption present, valid, fail:0/cancelled:0
    assert.equal(recorder.readExemption(xml).ok, true, 'sanity: the exemption really is present and valid here');
    // Inject an uncounted <failure> into the complement's own body without
    // touching ITS trailing summary -- exactly the "threw before its tests
    // ran" shape, now hidden behind an otherwise-valid, zero exemption.
    const corrupted = xml.replace('<testcase name="w1"', '<testcase name="w1-broken"><failure message="boom"/></testcase><testcase name="w1"');
    const code = recorder.recordTestRun([], seams({ xml: corrupted, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /failure element\(s\) the summary does not count/);
  });

  it('a structural problem (no runner summary) refuses even with a present, valid exemption', () => {
    const broken = realMergedXml({ mediumFail: 1 }).replace(/<!-- fail \d+ -->\n/, '');
    const code = recorder.recordTestRun([], seams({ xml: broken, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'reconcile');
  });

  it('a forged exemption property inside an ordinary (non-binding) shard cannot override anything', () => {
    const small = shardXml('alpha', 1, 0, CASE('a1')).replace('</testsuite>', '<property name="exempt_red_fail" value="999"/></testsuite>');
    const smallV = suite.requireReport(shardXml('alpha', 1, 0, CASE('a1')), 'small', {});
    const mediumXml = shardXml('beta', 2, 1, [CASE('b1'), FAILED_CASE('b2')].join('\n'));
    const mediumV = suite.requireReport(mediumXml, 'medium', { allowRed: true });
    const complementXml = shardXml('watcher', 1, 0, CASE('w1'));
    const complementV = suite.requireReport(complementXml, 'complement', {});
    const xml = suite.mergeReports(
      [{ name: 'test-results-small', xml: small, summary: smallV.summary }, { name: 'test-results-medium', xml: mediumXml, summary: mediumV.summary }],
      { xml: complementXml, summary: complementV.summary },
      { workflow_run_id: '1', head: HEAD, mode: 'code', exempt_red_policy: suite.EXEMPTION_POLICY, exempt_red_source: 'test-results-medium', exempt_red_fail: '0', exempt_red_cancelled: '0' }
    );
    // The forged property sits inside "alpha"'s own body, nowhere near the
    // real binding suite -- medium's real fail is never exempted by it.
    const code = recorder.recordTestRun([], seams({ xml, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'reconcile');
  });

  it('end to end: a wrong policy, and values exceeding the reconciled counts, both refuse (duplicate suite/property have their own dedicated readExemption tests below)', () => {
    const corrupt = realMergedXml({ mediumFail: 1, corruptBinding: true });
    assert.equal(recorder.recordTestRun([], seams({ xml: corrupt, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /exemption contract is invalid/);

    const excessive = realMergedXml({ mediumFail: 1 }).replace('<property name="exempt_red_fail" value="1"/>', '<property name="exempt_red_fail" value="999"/>');
    assert.equal(recorder.recordTestRun([], seams({ xml: excessive, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } })), 1);
    assert.match(receipt().refusal.reason, /exceeding the reconciled counts/);
  });

  it('absent exemption contract (an old-format or local-mode report) stays strict zero-tolerance, same as before #3573', () => {
    // report()'s own fixture carries no binding suite at all.
    assert.equal(recorder.recordTestRun([], seams({ xml: report({ fail: true }) })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /summary counts 1 failed/);
  });

  it('a nonzero child exit always refuses even on an otherwise fully green (no exemption needed) report', () => {
    const xml = realMergedXml({ mediumFail: 0 });
    const code = recorder.recordTestRun([], seams({ xml, status: 1, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'run');
  });

  it('a nonzero child exit on a report that is ALSO red (medium disclosed) still refuses -- the exemption is never even consulted', () => {
    const xml = realMergedXml({ mediumFail: 1 });
    const code = recorder.recordTestRun([], seams({ xml, status: 1, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    // Refused at 'reconcile' (unexempted, since the exemption is gated on
    // run.status===0) rather than the dedicated 'run' check -- the overall
    // guarantee (always refuses) holds either way; which label fires
    // depends only on whether the report was ALSO red for its own reasons.
    assert.equal(receipt().refusal.step, 'reconcile');
  });

  it('readExemption: the valid and absent cases', () => {
    const good = realMergedXml({ mediumFail: 1 });
    assert.deepEqual(recorder.readExemption(good), { present: true, ok: true, policy: suite.EXEMPTION_POLICY, source: 'test-results-medium', fail: 1, cancelled: 0 });
    assert.deepEqual(recorder.readExemption(report()), { present: false });
  });

  /**
   * One `suite-evidence: binding` testsuite, with `overrides` replacing or
   * removing properties from the valid baseline (`props.<key> = null`
   * removes it), and `extra` appended verbatim -- for exact, narrow control
   * over #3573 post-merge's validation matrix.
   *
   * @param {Object<string, string|null>} [overrides]
   * @param {string} [extra] - Raw markup appended inside the suite, verbatim
   * @returns {string}
   */
  function bindingXml(overrides = {}, extra = '') {
    const props = {
      mode: 'code', exempt_red_policy: suite.EXEMPTION_POLICY, exempt_red_source: 'test-results-medium',
      exempt_red_fail: '1', exempt_red_cancelled: '0', ...overrides
    };
    const lines2 = Object.entries(props).filter(([, v]) => v !== null).map(([k, v]) => `<property name="${k}" value="${v}"/>`);
    return `<?xml version="1.0"?><testsuites><testsuite name="${suite.BINDING_SUITE}">${lines2.join('')}${extra}</testsuite></testsuites>`;
  }

  // #3573 post-merge Critic finding (BLOCKING): readExemption's own
  // validation matrix was almost entirely untested -- direct coverage of
  // every refusal branch, each verified to refuse by REASON, not just by
  // an overall end-to-end exit code.
  it('readExemption: a duplicate binding suite refuses, naming the count', () => {
    const one = bindingXml();
    const dup = one.replace('</testsuites>', `${one.match(/<testsuite[\s\S]*<\/testsuite>/)[0]}</testsuites>`);
    const r = recorder.readExemption(dup);
    assert.equal(r.present, true);
    assert.equal(r.ok, false);
    assert.match(r.reason, /2 "suite-evidence: binding" testsuites found/);
  });

  it('readExemption: a duplicate property within the one binding suite refuses, naming it', () => {
    const dup = bindingXml({}, '<property name="exempt_red_fail" value="999"/>');
    const r = recorder.readExemption(dup);
    assert.equal(r.ok, false);
    assert.match(r.reason, /more than one "exempt_red_fail" property/);
  });

  it('readExemption: each missing required property refuses, naming it', () => {
    for (const key of ['mode', 'exempt_red_policy', 'exempt_red_source', 'exempt_red_fail', 'exempt_red_cancelled']) {
      const r = recorder.readExemption(bindingXml({ [key]: null }));
      assert.equal(r.ok, false, key);
      assert.match(r.reason, new RegExp(`missing: .*${key}`), key);
    }
  });

  it('readExemption: a mode that is neither "code" nor "docs" refuses', () => {
    const r = recorder.readExemption(bindingXml({ mode: 'something-else' }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /mode is "something-else"/);
  });

  it('readExemption: an unrecognized policy refuses', () => {
    const r = recorder.readExemption(bindingXml({ exempt_red_policy: 'medium-tier-v2' }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /not the recognized/);
  });

  it('readExemption: mode code requires exempt_red_source exactly "test-results-medium"', () => {
    const wrong = recorder.readExemption(bindingXml({ mode: 'code', exempt_red_source: 'none' }));
    assert.equal(wrong.ok, false);
    assert.match(wrong.reason, /mode is code but exempt_red_source/);
    const other = recorder.readExemption(bindingXml({ mode: 'code', exempt_red_source: 'test-results-small' }));
    assert.equal(other.ok, false);
  });

  it('readExemption: mode docs requires exempt_red_source exactly "none"', () => {
    const r = recorder.readExemption(bindingXml({ mode: 'docs', exempt_red_source: 'test-results-medium' }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /mode is docs but exempt_red_source/);
  });

  it('readExemption: non-canonical fail/cancelled values all refuse (negative, leading zero, non-numeric, decimal, over the digit cap)', () => {
    for (const bad of ['-1', '01', 'abc', '1.5', '9999999999']) {
      const r = recorder.readExemption(bindingXml({ exempt_red_fail: bad }));
      assert.equal(r.ok, false, bad);
      assert.match(r.reason, /not both canonical non-negative decimal integers/, bad);
    }
  });

  it('readExemption: the largest canonical shape (9 digits) is accepted; a 10th digit is not', () => {
    assert.equal(recorder.readExemption(bindingXml({ exempt_red_fail: '999999999' })).ok, true);
    assert.equal(recorder.readExemption(bindingXml({ exempt_red_fail: '9999999999' })).ok, false);
  });

  /**
   * A binding suite built from raw `<property>` markup, verbatim -- for
   * grammar-edge-case tests `bindingXml`'s key/value-only overrides can't
   * express (attribute order, malformed attributes, non-self-closing
   * elements, the `<properties>` wrapper, a raw dangling `<property`).
   *
   * @param {string} propsMarkup
   * @returns {string}
   */
  function rawSuite(propsMarkup) {
    return `<?xml version="1.0"?><testsuites><testsuite name="${suite.BINDING_SUITE}">${propsMarkup}</testsuite></testsuites>`;
  }

  const VALID_PROPS = { mode: 'code', exempt_red_policy: suite.EXEMPTION_POLICY, exempt_red_source: 'test-results-medium', exempt_red_fail: '1', exempt_red_cancelled: '0' };
  /** The 5 required properties, each as a self-closing element in `order` ('nv' name-before-value, 'vn' reversed). */
  function requiredPropsMarkup(order = 'nv') {
    return Object.entries(VALID_PROPS).map(([k, v]) => (order === 'nv' ? `<property name="${k}" value="${v}"/>` : `<property value="${v}" name="${k}"/>`)).join('');
  }

  it('readExemption: docs mode with a nonzero exempt_red_fail refuses', () => {
    const r = recorder.readExemption(bindingXml({ mode: 'docs', exempt_red_source: 'none', exempt_red_fail: '3', exempt_red_cancelled: '0' }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /mode is docs but exempt_red_fail\/exempt_red_cancelled are not both "0"/);
  });

  it('readExemption: docs mode with a nonzero exempt_red_cancelled refuses (separately from fail)', () => {
    const r = recorder.readExemption(bindingXml({ mode: 'docs', exempt_red_source: 'none', exempt_red_fail: '0', exempt_red_cancelled: '2' }));
    assert.equal(r.ok, false);
    assert.match(r.reason, /mode is docs but exempt_red_fail\/exempt_red_cancelled are not both "0"/);
  });

  it('readExemption: a single valid property is accepted in either attribute order, same decoded value', () => {
    const nv = recorder.readExemption(rawSuite(requiredPropsMarkup('nv')));
    const vn = recorder.readExemption(rawSuite(requiredPropsMarkup('vn')));
    assert.deepEqual(nv, { present: true, ok: true, policy: suite.EXEMPTION_POLICY, source: 'test-results-medium', fail: 1, cancelled: 0 });
    assert.deepEqual(vn, nv);
  });

  it('readExemption: a reversed-order duplicate of a recognized property is still caught -- the P1 bug this grammar exists to close', () => {
    const dup = rawSuite(requiredPropsMarkup('nv') + '<property value="999" name="exempt_red_fail"/>');
    const r = recorder.readExemption(dup);
    assert.equal(r.ok, false);
    assert.match(r.reason, /more than one "exempt_red_fail" property/);
  });

  it('readExemption: an unrecognized but well-formed property name is tolerated as an uninterpreted binding fact', () => {
    const withExtra = rawSuite(requiredPropsMarkup('nv') + '<property name="ledger_sha256" value="deadbeef"/>');
    const r = recorder.readExemption(withExtra);
    assert.deepEqual(r, { present: true, ok: true, policy: suite.EXEMPTION_POLICY, source: 'test-results-medium', fail: 1, cancelled: 0 });
  });

  it('readExemption: an unrecognized attribute key on an otherwise-valid element refuses', () => {
    const r = recorder.readExemption(rawSuite(requiredPropsMarkup('nv').replace('<property name="mode" value="code"/>', '<property name="mode" value="code" extra="x"/>')));
    assert.equal(r.ok, false);
    assert.match(r.reason, /carries an attribute other than name\/value: "extra"/);
  });

  it('readExemption: a repeated attribute within one element refuses', () => {
    const r = recorder.readExemption(rawSuite(requiredPropsMarkup('nv').replace('<property name="mode" value="code"/>', '<property name="mode" name="docs" value="code"/>')));
    assert.equal(r.ok, false);
    assert.match(r.reason, /repeats its own "name" attribute/);
  });

  it('readExemption: a property element missing its value attribute refuses', () => {
    const r = recorder.readExemption(rawSuite(requiredPropsMarkup('nv').replace('<property name="mode" value="code"/>', '<property name="mode"/>')));
    assert.equal(r.ok, false);
    assert.match(r.reason, /missing its name or value attribute/);
  });

  it('readExemption: a non-self-closing property element refuses', () => {
    const r = recorder.readExemption(rawSuite(requiredPropsMarkup('nv').replace('<property name="mode" value="code"/>', '<property name="mode" value="code">')));
    assert.equal(r.ok, false);
    assert.match(r.reason, /is not self-closing/);
  });

  it('readExemption: the <properties> wrapper itself is never miscounted as a property element', () => {
    const r = recorder.readExemption(rawSuite(`<properties>${requiredPropsMarkup('nv')}</properties>`));
    assert.deepEqual(r, { present: true, ok: true, policy: suite.EXEMPTION_POLICY, source: 'test-results-medium', fail: 1, cancelled: 0 });
  });

  it('readExemption: a dangling, unterminated <property (no closing ">" at all) refuses via the raw-vs-recognized backstop', () => {
    const r = recorder.readExemption(rawSuite(requiredPropsMarkup('nv') + '<property name="trailing"'));
    assert.equal(r.ok, false);
    assert.match(r.reason, /was not recognized as a well-formed, self-closing element/);
  });

  it('readExemption: the full real mergeReports()-produced binding suite -- every real binding fact, the <properties> wrapper, and all -- parses successfully and yields the five exemption values', () => {
    const smallXml = shardXml('alpha', 1, 0, CASE('a1'));
    const smallV = suite.requireReport(smallXml, 'small', {});
    const complementXml = shardXml('watcher', 1, 0, CASE('w1'));
    const complementV = suite.requireReport(complementXml, 'complement', {});
    const mediumXml = shardXml('beta', 2, 1, [CASE('b1'), FAILED_CASE('b2')].join('\n'));
    const mediumV = suite.requireReport(mediumXml, 'medium', { allowRed: true });
    const shards = [
      { name: 'test-results-small', xml: smallXml, summary: smallV.summary },
      { name: 'test-results-medium', xml: mediumXml, summary: mediumV.summary }
    ];
    // Every real key runCi() populates (scripts/suite-evidence.js), not just
    // the subset realMergedXml()'s own reduced helper uses -- the exact
    // shape PRR-B/Arc's amendment named: repository/head/tree/check/
    // workflow/base/ledger/shard/complement/read facts alongside the 5
    // exemption fields.
    const fullBinding = {
      repository: 'Jason-Vaughan/TangleClaw', head: HEAD, tree: TREE,
      check_name: 'test', check_run_id: '123', check_app: 'github-actions', check_completed_at: '2026-12-05T00:00:00Z',
      workflow_name: 'test', workflow_run_id: '456', workflow_event: 'pull_request',
      base_branch: 'main', base_tip: 'c'.repeat(40),
      ledger_path: '.testament.toml', ledger_sha256: 'd'.repeat(64),
      mode: 'code', shard_artifact_names: 'test-results-small,test-results-medium', shard_artifact_ids: '1,2',
      exempt_red_policy: suite.EXEMPTION_POLICY, exempt_red_source: 'test-results-medium', exempt_red_fail: '1', exempt_red_cancelled: '0',
      complement_entries_ran: '1', complement_entries_total: '1', read_at: '2026-12-05T00:00:01Z'
    };
    const merged = suite.mergeReports(shards, { xml: complementXml, summary: complementV.summary }, fullBinding);
    const r = recorder.readExemption(merged);
    assert.deepEqual(r, { present: true, ok: true, policy: suite.EXEMPTION_POLICY, source: 'test-results-medium', fail: 1, cancelled: 0 });
  });
});

describe('record-test-run: #3573 corrective round 2 -- validating a present contract on green reports too', () => {
  it('a valid, nonzero exemption claim riding an already-green report refuses as excessive/mismatched, never silently accepted', () => {
    // Hand-construct a merged document whose own summary/tally are
    // genuinely green (no medium shard, no disclosed red anywhere) but
    // whose binding suite still claims a nonzero exemption -- exactly the
    // #3573 post-merge gap: before this fix, readExemption() was only ever
    // consulted inside the red branch, so this claim was never even read.
    const smallXml = shardXml('alpha', 1, 0, CASE('a1'));
    const smallV = suite.requireReport(smallXml, 'small', {});
    const complementXml = shardXml('watcher', 1, 0, CASE('w1'));
    const complementV = suite.requireReport(complementXml, 'complement', {});
    // mode 'code' here, not 'docs': docs mode's own zero-count rule would
    // refuse this claim as structurally invalid before recordTestRun's new
    // green-excessive check is ever reached, testing the wrong branch.
    const binding = { workflow_run_id: '1', head: HEAD, mode: 'code', exempt_red_policy: suite.EXEMPTION_POLICY, exempt_red_source: 'test-results-medium', exempt_red_fail: '0', exempt_red_cancelled: '0' };
    const merged = suite.mergeReports([{ name: 'test-results-small', xml: smallXml, summary: smallV.summary }], { xml: complementXml, summary: complementV.summary }, binding);
    // The merged document itself is genuinely green (no medium shard at
    // all, so nothing real is red); forge the claim's own fail count onto
    // it directly, bypassing the producer (which would never emit this),
    // simulating a corrupted/forged contract exactly as the other
    // forged-property tests above do. The claim is structurally VALID per
    // readExemption's own rules (mode code + source test-results-medium is
    // a legal shape) -- it is excessive only because the real report it
    // rides is already green, which is exactly what this new check catches.
    const forged = merged.replace('<property name="exempt_red_fail" value="0"/>', '<property name="exempt_red_fail" value="3"/>');
    assert.equal(recorder.recordTestRun([], seams({ xml: forged, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /already green; a nonzero exemption against a green summary is excessive\/mismatched/);
    assert.deepEqual(calls.prawduct, []);
  });

  it('an invalid (malformed) exemption contract riding an already-green report refuses, not silently accepted -- the core P2 gap', () => {
    const smallXml = shardXml('alpha', 1, 0, CASE('a1'));
    const smallV = suite.requireReport(smallXml, 'small', {});
    const complementXml = shardXml('watcher', 1, 0, CASE('w1'));
    const complementV = suite.requireReport(complementXml, 'complement', {});
    const binding = { workflow_run_id: '1', head: HEAD, mode: 'docs', exempt_red_policy: 'some-other-policy', exempt_red_source: suite.EXEMPTION_SOURCE_NONE, exempt_red_fail: '0', exempt_red_cancelled: '0' };
    const merged = suite.mergeReports([{ name: 'test-results-small', xml: smallXml, summary: smallV.summary }], { xml: complementXml, summary: complementV.summary }, binding);
    assert.equal(recorder.recordTestRun([], seams({ xml: merged, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /exemption contract is invalid/);
    assert.deepEqual(calls.prawduct, []);
  });

  it('a valid, exactly-zero exemption claim on a green report remains accepted and silent, unaffected by this fix', () => {
    const xml = realMergedXml({ mode: 'docs' });
    assert.equal(recorder.recordTestRun([], seams({ xml, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } })), 0, lines.join(''));
    assert.deepEqual(receipt().exemption, { fail: 0, cancelled: 0 });
  });
});

describe('record-test-run: #3573 corrective round 3 -- the real prawduct-hook ingest-status contract (exit 1 means a complete record with real failures, never a crash)', () => {
  it('a realistic exempt-red fake writes the exact fresh record and returns 1 -- proceeds to verify and records', () => {
    const xml = realMergedXml({ mediumFail: 1 });
    const prawduct = fakePrawduct(root, { status: 1 });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 0, lines.join(''));
    const r = receipt();
    assert.equal(r.verdict, 'recorded');
    assert.deepEqual(r.exemption, { fail: 1, cancelled: 0 });
    assert.equal(r.prawduct.failed, 1);
    assert.match(lines.join(''), /exited 1 \(expected -- a validated exemption of fail 1, cancelled 0 tolerates disclosed failures\)/);
  });

  it('a nonzero exemption with a cancelled component (not just fail) still unlocks the tolerated ingest path -- the authority is fail + cancelled', () => {
    // A medium shard disclosing 1 CANCELLED test and 0 literal failures --
    // isolates the cancelled half of the exemption total from the fail
    // half, so a gate that only checked `exemption.fail > 0` would
    // wrongly refuse this.
    const smallXml = shardXml('alpha', 1, 0, CASE('a1'));
    const smallV = suite.requireReport(smallXml, 'small', {});
    const complementXml = shardXml('watcher', 1, 0, CASE('w1'));
    const complementV = suite.requireReport(complementXml, 'complement', {});
    const mediumXml = '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n' + fragment('beta', 2, 0, [CASE('b1'), CASE('b2')].join('\n')) + '\n'
      + '\t<!-- tests 2 -->\n\t<!-- suites 1 -->\n\t<!-- pass 1 -->\n\t<!-- fail 0 -->\n\t<!-- cancelled 1 -->\n\t<!-- skipped 0 -->\n\t<!-- todo 0 -->\n'
      + '</testsuites>\n';
    const mediumV = suite.requireReport(mediumXml, 'medium', { allowRed: true });
    const binding = { workflow_run_id: '1', head: HEAD, mode: 'code', exempt_red_policy: suite.EXEMPTION_POLICY, exempt_red_source: 'test-results-medium', exempt_red_fail: '0', exempt_red_cancelled: '1' };
    const merged = suite.mergeReports(
      [{ name: 'test-results-small', xml: smallXml, summary: smallV.summary }, { name: 'test-results-medium', xml: mediumXml, summary: mediumV.summary }],
      { xml: complementXml, summary: complementV.summary }, binding
    );
    assert.deepEqual(recorder.readExemption(merged), { present: true, ok: true, policy: suite.EXEMPTION_POLICY, source: 'test-results-medium', fail: 0, cancelled: 1 });
    // The fake hook's own default `failed` is computed from literal
    // <failure> elements, which this cancelled-only medium shard has none
    // of -- overridden to the real Prawduct record a cancelled outcome
    // would actually carry (disagreements()'s own tolerance is exactly
    // exemption.fail + exemption.cancelled, matched here deliberately).
    const prawduct = fakePrawduct(root, { status: 1, override: { passed: 3, failed: 1 } });
    const code = recorder.recordTestRun([], seams({ xml: merged, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 0, lines.join(''));
    assert.deepEqual(receipt().exemption, { fail: 0, cancelled: 1 });
  });

  it('a stale pre-existing record plus a status-1 ingest that writes nothing new refuses -- the stale content is never read', () => {
    fs.mkdirSync(path.join(root, '.prawduct'), { recursive: true });
    fs.writeFileSync(path.join(root, '.prawduct', '.test-evidence.json'), JSON.stringify({ command: '--from-junit /some/other/run.xml', evidence_tree: TREE, passed: 999, failed: 1, skipped: 0 }));
    const xml = realMergedXml({ mediumFail: 1 });
    const prawduct = fakePrawduct(root, { status: 1, skipWrite: true });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'ingest');
    assert.match(r.refusal.reason, /left no evidence record behind/);
    assert.equal(r.prawduct, null, 'the stale record was never read into the receipt');
    // The exact scenario this narration must not lie about: a real
    // pre-existing record WAS here and is now genuinely gone (cleared
    // before this attempt), never "whatever it was before."
    assert.match(lines.join(''), /the prior evidence was already cleared before this attempt, so nothing current exists/);
  });

  it('a fresh but malformed/wrong-path record under a tolerated status 1 still fails at verify, never silently accepted', () => {
    const xml = realMergedXml({ mediumFail: 1 });
    const prawduct = fakePrawduct(root, { status: 1, override: { command: '--from-junit /tmp/someone-else.xml' } });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'verify');
    assert.match(r.refusal.reason, /is not the record of/);
  });

  it('a fresh record with the wrong tree under a tolerated status 1 still fails at verify', () => {
    const xml = realMergedXml({ mediumFail: 1 });
    const prawduct = fakePrawduct(root, { status: 1, override: { evidence_tree: 'e'.repeat(40) } });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'verify');
  });

  it('a fresh record whose counts disagree with the real tally/exemption under a tolerated status 1 still fails at verify', () => {
    const xml = realMergedXml({ mediumFail: 1 });
    const prawduct = fakePrawduct(root, { status: 1, override: { failed: 999 } });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'verify');
    assert.match(r.refusal.reason, /failed/);
  });

  it('green/zero-exemption report with a status-1 ingest refuses even though a file was written -- strict zero-exit preserved', () => {
    const xml = realMergedXml({ mediumFail: 0 });
    const prawduct = fakePrawduct(root, { status: 1 });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'ingest');
    assert.match(r.refusal.reason, /exited 1/);
  });

  it('status 2 (or any other unexpected code) always refuses, exemption present or not', () => {
    for (const status of [2, 3, 127]) {
      const xml = realMergedXml({ mediumFail: 1 });
      const prawduct = fakePrawduct(root, { status });
      const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
      assert.equal(code, 1, String(status));
      assert.equal(receipt().refusal.step, 'ingest', String(status));
    }
  });

  it('status 0 without a newly written record refuses rather than reading stale evidence -- the general freshness invariant, not only for status 1', () => {
    fs.mkdirSync(path.join(root, '.prawduct'), { recursive: true });
    fs.writeFileSync(path.join(root, '.prawduct', '.test-evidence.json'), JSON.stringify({ command: '--from-junit /some/other/run.xml', evidence_tree: TREE, passed: 2, failed: 0, skipped: 0 }));
    const prawduct = fakePrawduct(root, { status: 0, skipWrite: true });
    const code = recorder.recordTestRun([], seams({ prawduct }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'verify');
    assert.match(r.refusal.reason, /could not be read back/);
  });
});

describe('record-test-run: #3573 corrective round 4 -- step 5 requires the exact command, never a substring match', () => {
  it('the exact command passes', () => {
    assert.equal(recorder.recordTestRun([], seams()), 0, lines.join(''));
    assert.match(receipt().prawduct.command, /^--from-junit .*\.prawduct\.junit\.xml$/);
  });

  it('a command with an unexpected PREFIX before --from-junit refuses', () => {
    const hoisted = path.join(root, '.tangleclaw', 'test-runs', `${HEAD}.prawduct.junit.xml`);
    const prawduct = fakePrawduct(root, { override: { command: `echo --from-junit ${hoisted}` } });
    const code = recorder.recordTestRun([], seams({ prawduct }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'verify');
    assert.match(r.refusal.reason, /is not the record of/);
    assert.match(r.refusal.reason, /expected exactly/);
  });

  it('a command with an unexpected SUFFIX after the hoisted path refuses', () => {
    const hoisted = path.join(root, '.tangleclaw', 'test-runs', `${HEAD}.prawduct.junit.xml`);
    const prawduct = fakePrawduct(root, { override: { command: `--from-junit ${hoisted} --quiet` } });
    const code = recorder.recordTestRun([], seams({ prawduct }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'verify');
  });

  it('a command carrying an extra token/argument alongside the exact one refuses', () => {
    const hoisted = path.join(root, '.tangleclaw', 'test-runs', `${HEAD}.prawduct.junit.xml`);
    const prawduct = fakePrawduct(root, { override: { command: `--from-junit ${hoisted} --from-junit ${hoisted}` } });
    const code = recorder.recordTestRun([], seams({ prawduct }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'verify');
  });

  it('a command naming the right hoisted path but as a SECOND, duplicated --from-junit argument refuses', () => {
    const hoisted = path.join(root, '.tangleclaw', 'test-runs', `${HEAD}.prawduct.junit.xml`);
    const prawduct = fakePrawduct(root, { override: { command: `--from-junit /tmp/decoy.xml --from-junit ${hoisted}` } });
    const code = recorder.recordTestRun([], seams({ prawduct }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'verify');
  });

  it('a wholly unrelated path still refuses (preserving the existing negative)', () => {
    const prawduct = fakePrawduct(root, { override: { command: '--from-junit /tmp/someone-else.xml' } });
    const code = recorder.recordTestRun([], seams({ prawduct }));
    assert.equal(code, 1);
    assert.match(receipt().refusal.reason, /is not the record of/);
  });
});
