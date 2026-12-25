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
      'Prawduct recorded failed 1 on a report this command read as green',
      'Prawduct recorded skipped 1; the report holds 2 skipped elements'
    ]);
    assert.match(recorder.disagreements({ passed: '3', failed: 0, skipped: 2 }, tally)[0], /not integers/);
  });

  it('a recorded failure is a disagreement even when the report itself holds that failure: no count is ever tolerated', () => {
    const tally = { testcases: 5, testsuites: 1, failures: 1, skipped: 0, todo: 0 };
    assert.deepEqual(recorder.disagreements({ passed: 4, failed: 1, skipped: 0 }, tally), [
      'Prawduct recorded failed 1 on a report this command read as green'
    ]);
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

/** The environment that selects ci mode. */
const CI = Object.freeze({ TANGLECLAW_SUITE_EVIDENCE: 'ci' });

/**
 * The one exemption contract a ci-mode report may carry, as text and not as the
 * module's own constant, so that changing a value fails here.
 */
const NO_EXEMPTION = Object.freeze({ exempt_red_policy: 'none-v1', exempt_red_source: 'none', exempt_red_fail: '0', exempt_red_cancelled: '0' });

/** What was written while a red medium tier was let through, here with one failure in it. */
const MEDIUM_TIER_V1 = Object.freeze({ exempt_red_policy: 'medium-tier-v1', exempt_red_source: 'test-results-medium', exempt_red_fail: '1', exempt_red_cancelled: '0' });

/**
 * One part of a merged report, as `suite.mergeReports()` takes it.
 *
 * @param {string} name - The artifact's name
 * @param {string} xml - Its junit document
 * @returns {{name: string, xml: string, summary: object}}
 */
function part(name, xml) {
  return { name, xml, summary: results.reconcileText(xml).summary };
}

/**
 * A byte-for-byte realistic #3573 ci-mode merged document, built with the
 * REAL `suite.mergeReports()` — never a hand-rolled approximation — so
 * these end-to-end tests exercise exactly what `suite-evidence.js` itself
 * would hand to `record-test-run.js`. `suite-evidence.js` never writes one
 * with a red shard in it; `red` builds what the recorder must refuse on its
 * own reading if one ever reached it.
 *
 * @param {{red?: string|null, mode?: 'code'|'docs', claims?: Object<string, string>}} [opts] - `red` names the shard in
 *   which one test fails; `claims` replaces properties of the exemption contract
 * @returns {string}
 */
function realMergedXml({ red = null, mode = 'code', claims = {} } = {}) {
  const shard = (name, suiteName, prefix) => part(name, name === red
    ? shardXml(suiteName, 2, 1, [CASE(`${prefix}1`), FAILED_CASE(`${prefix}2`)].join('\n'))
    : shardXml(suiteName, 1, 0, CASE(`${prefix}1`)));
  const shards = [shard('test-results-small', 'alpha', 'a')];
  if (mode === 'code') shards.push(shard('test-results-medium', 'beta', 'b'));
  return suite.mergeReports(shards, shard('complement', 'watcher', 'w'), { workflow_run_id: '1', head: HEAD, mode, ...NO_EXEMPTION, ...claims });
}

describe('record-test-run: ci mode records a report only when it is green and says nothing was exempted (#3573, #3873)', () => {
  for (const red of ['test-results-small', 'test-results-medium']) {
    it(`a failing test in \`${red}\` refuses at reconcile, and nothing reaches Prawduct`, () => {
      assert.equal(recorder.recordTestRun([], seams({ xml: realMergedXml({ red }), env: CI })), 1);
      const r = receipt();
      assert.deepEqual(r.refusal, { step: 'reconcile', reason: 'the summary counts 1 failed and 0 cancelled' });
      assert.equal(r.exemption, null);
      assert.deepEqual(calls.prawduct, []);
    });
  }

  it('a red medium tier refuses under the contract that once let it through, and nothing reaches Prawduct', () => {
    const xml = realMergedXml({ red: 'test-results-medium', claims: MEDIUM_TIER_V1 });
    assert.equal(recorder.recordTestRun([], seams({ xml, env: CI })), 1);
    assert.deepEqual(receipt().refusal, { step: 'reconcile', reason: 'the binding suite\'s exemption contract is invalid: exempt_red_policy is "medium-tier-v1", not "none-v1"' });
    assert.deepEqual(calls.prawduct, []);
  });

  it('a cancelled test in the medium shard refuses at reconcile, though no failure element marks it', () => {
    const cancelled = shardXml('beta', 2, 0, [CASE('b1'), CASE('b2')].join('\n')).replace('<!-- pass 2 -->', '<!-- pass 1 -->').replace('<!-- cancelled 0 -->', '<!-- cancelled 1 -->');
    const xml = suite.mergeReports([part('test-results-small', shardXml('alpha', 1, 0, CASE('a1'))), part('test-results-medium', cancelled)],
      part('complement', shardXml('watcher', 1, 0, CASE('w1'))), { workflow_run_id: '1', head: HEAD, mode: 'code', ...NO_EXEMPTION });
    assert.equal(recorder.recordTestRun([], seams({ xml, env: CI })), 1);
    assert.deepEqual(receipt().refusal, { step: 'reconcile', reason: 'the summary counts 0 failed and 1 cancelled' });
    assert.deepEqual(calls.prawduct, []);
  });

  for (const mode of ['code', 'docs']) {
    it(`a green ${mode}-mode report is recorded, with a zero exemption in the receipt`, () => {
      assert.equal(recorder.recordTestRun([], seams({ xml: realMergedXml({ mode }), env: CI })), 0, lines.join(''));
      const r = receipt();
      assert.equal(r.verdict, 'recorded');
      assert.equal(r.mode, 'ci');
      assert.deepEqual(r.exemption, { fail: 0, cancelled: 0 });
      assert.equal(r.prawduct.failed, 0);
    });
  }

  // #3573 post-merge Critic finding (WARNING): the "uncounted failure
  // element" anomaly (a suite body that threw before its tests ran, which
  // the runner itself reports as fail 0 and exits 0 for) must still refuse
  // even with a present, valid exemption elsewhere in the document.
  it('an uncounted failure element (outside medium, structurally hidden) refuses even with a present, valid (zero) exemption', () => {
    const xml = realMergedXml();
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

  it('a structural problem (no runner summary) refuses, and is named before anything the contract says', () => {
    for (const claims of [{}, MEDIUM_TIER_V1]) {
      const broken = realMergedXml({ claims }).replace(/<!-- fail \d+ -->\n/, '');
      assert.equal(recorder.recordTestRun([], seams({ xml: broken, env: CI })), 1);
      assert.equal(receipt().refusal.step, 'reconcile');
      assert.match(receipt().refusal.reason, /^no runner summary found/);
    }
  });

  it('only the binding suite is read: a property in an ordinary shard can neither break the contract nor stand in for it', () => {
    const forged = realMergedXml().replace(`${CASE('a1')}\n`, `${CASE('a1')}\n<property name="exempt_red_fail" value="999"/>\n`);
    assert.ok(forged.includes('value="999"'), 'sanity: the forged property is in the document');
    assert.equal(recorder.recordTestRun([], seams({ xml: forged, env: CI })), 0, lines.join(''));

    // The same document with its binding suite under an ordinary name: every property is still there, and none of them counts.
    const unbound = realMergedXml().replace(`name="${suite.BINDING_SUITE}"`, 'name="an ordinary suite"');
    assert.ok(unbound.includes('<property name="exempt_red_policy" value="none-v1"/>'), 'sanity: the properties are still in the document');
    assert.equal(recorder.recordTestRun([], seams({ xml: unbound, env: CI })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /contract is invalid: no "suite-evidence: binding" testsuite found/);
  });

  it('a green ci-mode report that carries no contract at all refuses; the same report in local mode is recorded', () => {
    assert.equal(recorder.recordTestRun([], seams({ env: CI })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /no "suite-evidence: binding" testsuite found, and every ci-mode report carries one/);
    assert.deepEqual(calls.prawduct, []);
    assert.equal(recorder.recordTestRun([], seams()), 0, lines.join(''));
  });

  it('a local-mode report carries no contract, and a red one refuses for being red', () => {
    // report()'s own fixture carries no binding suite at all.
    assert.equal(recorder.recordTestRun([], seams({ xml: report({ fail: true }) })), 1);
    assert.equal(receipt().refusal.step, 'reconcile');
    assert.match(receipt().refusal.reason, /summary counts 1 failed/);
  });

  it('a nonzero child exit always refuses even on an otherwise fully green report', () => {
    const xml = realMergedXml();
    const code = recorder.recordTestRun([], seams({ xml, status: 1, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'run');
  });

  it('a nonzero child exit on a report that is ALSO red refuses at reconcile, naming the red', () => {
    const code = recorder.recordTestRun([], seams({ xml: realMergedXml({ red: 'test-results-medium' }), status: 1, env: CI }));
    assert.equal(code, 1);
    assert.equal(receipt().refusal.step, 'reconcile');
  });

  it('readExemption: the valid and absent cases', () => {
    assert.deepEqual(recorder.readExemption(realMergedXml()), { ok: true });
    assert.deepEqual(recorder.readExemption(realMergedXml({ mode: 'docs' })), { ok: true });
    assert.deepEqual(recorder.readExemption(report()), { ok: false, reason: 'no "suite-evidence: binding" testsuite found, and every ci-mode report carries one' });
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
    const props = { mode: 'code', ...NO_EXEMPTION, ...overrides };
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

  // Each value alone, in both modes: every other property holds its required
  // value, so the refusal can only be about the one under test.
  for (const [name, required, refusedValues] of [
    ['exempt_red_policy', 'none-v1', ['medium-tier-v1', 'none-v2', 'none', 'NONE-V1', '']],
    ['exempt_red_source', 'none', ['test-results-medium', 'test-results-small', 'None', '']],
    ['exempt_red_fail', '0', ['1', '999999999', '-1', '-0', '00', '0.0', ' 0', 'abc', '']],
    ['exempt_red_cancelled', '0', ['1', '999999999', '-1', '-0', '00', '0.0', ' 0', 'abc', '']]
  ]) {
    it(`readExemption: ${name} must be exactly "${required}", in code and docs mode alike`, () => {
      for (const mode of ['code', 'docs']) {
        assert.deepEqual(recorder.readExemption(bindingXml({ mode })), { ok: true }, `sanity: the ${mode} baseline is valid`);
        for (const value of refusedValues) {
          assert.deepEqual(recorder.readExemption(bindingXml({ mode, [name]: value })), { ok: false, reason: `${name} is ${JSON.stringify(value)}, not "${required}"` });
        }
      }
    });
  }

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

  const VALID_PROPS = { mode: 'code', ...NO_EXEMPTION };
  /** The 5 required properties, each as a self-closing element in `order` ('nv' name-before-value, 'vn' reversed). */
  function requiredPropsMarkup(order = 'nv') {
    return Object.entries(VALID_PROPS).map(([k, v]) => (order === 'nv' ? `<property name="${k}" value="${v}"/>` : `<property value="${v}" name="${k}"/>`)).join('');
  }

  it('readExemption: a single valid property is accepted in either attribute order, same decoded value', () => {
    const nv = recorder.readExemption(rawSuite(requiredPropsMarkup('nv')));
    const vn = recorder.readExemption(rawSuite(requiredPropsMarkup('vn')));
    assert.deepEqual(nv, { ok: true });
    assert.deepEqual(vn, nv);
    // Read, not skipped over: a wrong value written in the reversed order is still seen.
    const wrong = recorder.readExemption(rawSuite(requiredPropsMarkup('vn').replace('value="none"', 'value="test-results-medium"')));
    assert.deepEqual(wrong, { ok: false, reason: 'exempt_red_source is "test-results-medium", not "none"' });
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
    assert.deepEqual(r, { ok: true });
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
    assert.deepEqual(r, { ok: true });
  });

  it('readExemption: a dangling, unterminated <property (no closing ">" at all) refuses via the raw-vs-recognized backstop', () => {
    const r = recorder.readExemption(rawSuite(requiredPropsMarkup('nv') + '<property name="trailing"'));
    assert.equal(r.ok, false);
    assert.match(r.reason, /was not recognized as a well-formed, self-closing element/);
  });

  it('readExemption: the full real mergeReports()-produced binding suite -- every real binding fact, the <properties> wrapper, and all -- parses successfully', () => {
    const shards = [part('test-results-small', shardXml('alpha', 1, 0, CASE('a1'))), part('test-results-medium', shardXml('beta', 1, 0, CASE('b1')))];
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
      ...NO_EXEMPTION,
      complement_entries_ran: '1', complement_entries_total: '1', read_at: '2026-12-05T00:00:01Z'
    };
    const merged = suite.mergeReports(shards, part('complement', shardXml('watcher', 1, 0, CASE('w1'))), fullBinding);
    const r = recorder.readExemption(merged);
    assert.deepEqual(r, { ok: true });
  });
});

describe('record-test-run: #3573 corrective round 2 -- validating a present contract on green reports too', () => {
  it('an invalid contract riding an already-green report refuses, and nothing reaches Prawduct', () => {
    for (const [claims, reason] of [
      [{ exempt_red_policy: 'some-other-policy' }, 'exempt_red_policy is "some-other-policy", not "none-v1"'],
      [{ exempt_red_source: 'test-results-medium' }, 'exempt_red_source is "test-results-medium", not "none"'],
      [{ exempt_red_fail: '3' }, 'exempt_red_fail is "3", not "0"'],
      [{ exempt_red_cancelled: '3' }, 'exempt_red_cancelled is "3", not "0"'],
      [{ ...MEDIUM_TIER_V1, exempt_red_fail: '0' }, 'exempt_red_policy is "medium-tier-v1", not "none-v1"']
    ]) {
      assert.equal(recorder.recordTestRun([], seams({ xml: realMergedXml({ claims }), env: CI })), 1, reason);
      assert.deepEqual(receipt().refusal, { step: 'reconcile', reason: `the binding suite's exemption contract is invalid: ${reason}` });
    }
    assert.deepEqual(calls.prawduct, []);
  });

  it('a valid, exactly-zero exemption claim on a green report remains accepted and silent, unaffected by this fix', () => {
    const xml = realMergedXml({ mode: 'docs' });
    assert.equal(recorder.recordTestRun([], seams({ xml, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } })), 0, lines.join(''));
    assert.deepEqual(receipt().exemption, { fail: 0, cancelled: 0 });
  });
});

describe('record-test-run: the real prawduct-hook ingest-status contract (exit 1 means a complete record with real failures, never a crash), and only exit 0 is accepted', () => {
  it('a stale pre-existing record plus a status-1 ingest that writes nothing new refuses -- the stale content is never read', () => {
    fs.mkdirSync(path.join(root, '.prawduct'), { recursive: true });
    fs.writeFileSync(path.join(root, '.prawduct', '.test-evidence.json'), JSON.stringify({ command: '--from-junit /some/other/run.xml', evidence_tree: TREE, passed: 999, failed: 1, skipped: 0 }));
    const xml = realMergedXml();
    const prawduct = fakePrawduct(root, { status: 1, skipWrite: true });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'ingest');
    assert.match(r.refusal.reason, /exited 1/);
    assert.equal(r.prawduct, null, 'the stale record was never read into the receipt');
    // The exact scenario this narration must not lie about: a real
    // pre-existing record WAS here and is now genuinely gone (cleared
    // before this attempt), never "whatever it was before."
    assert.match(lines.join(''), /the prior evidence was already cleared before this attempt, so nothing current exists/);
  });

  it('a status-0 record that counts a failure refuses at verify: the report was read as green', () => {
    const prawduct = fakePrawduct(root, { override: { passed: 2, failed: 1 } });
    assert.equal(recorder.recordTestRun([], seams({ xml: realMergedXml(), prawduct, env: CI })), 1);
    assert.deepEqual(receipt().refusal, { step: 'verify', reason: 'Prawduct recorded failed 1 on a report this command read as green' });
  });

  it('a green report with a status-1 ingest refuses even though a file was written', () => {
    const xml = realMergedXml();
    const prawduct = fakePrawduct(root, { status: 1 });
    const code = recorder.recordTestRun([], seams({ xml, prawduct, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' } }));
    assert.equal(code, 1);
    const r = receipt();
    assert.equal(r.refusal.step, 'ingest');
    assert.match(r.refusal.reason, /exited 1/);
  });

  it('every nonzero status refuses at ingest', () => {
    for (const status of [1, 2, 3, 127]) {
      const xml = realMergedXml();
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
