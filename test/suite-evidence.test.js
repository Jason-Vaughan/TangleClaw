'use strict';

/**
 * `scripts/suite-evidence.js`: the suite command the lanes declare (#2371;
 * #2498 W4-03). Which command a checkout declares is pinned in
 * `test/record-test-run.test.js`, not here.
 *
 * Pinned here: the mode comes from the environment and nothing else; local
 * mode hands node the raw suite command, `node --test …`, argument for
 * argument; ci mode refuses, by name and writing nothing, on each of the ten
 * facts of `ci-evidence.js`, on a red shard of any tier, and on every way a
 * shard's report can be missing; on fixtures of real node junit the merge holds
 * every shard's report whole, binds them with the facts, and obeys the identity
 * `lib/test-results.js` reads; and `docs/lane-ci-evidence.md` lists the
 * artifacts and properties this command really uses.
 *
 * Every seam is faked: nothing here reaches git, GitHub or a test runner.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const suite = require('../scripts/suite-evidence');
const recorder = require('../scripts/record-test-run');
const evidence = require('../scripts/ci-evidence');
const results = require('../lib/test-results');

const REPO_ROOT = path.join(__dirname, '..');

const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const BASE_TIP = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const REPO = 'Jason-Vaughan/TangleClaw';
const REF = 'refs/heads/feat/x';
const UPSTREAM_REF = 'refs/remotes/origin/feat/x';
const NOW = '2026-10-22T20:00:00.000Z';

/**
 * The raw suite command local mode runs, split on spaces, pinned as text and
 * not read from the stage runner that owns it.
 */
const DECLARED_TEST_COMMAND = Object.freeze(['node', '--test', '--test-reporter=junit', '--test-reporter-destination={junit_xml}', 'test/*.test.js']);

const LEDGER = JSON.stringify({
  entries: [
    { id: 'pty', match: '^watcher > reads the real ps output$', why: 'linux runner', runsWhere: 'macOS', requires: ['platform:darwin'] }
  ]
});

/** CI's reading of a green `test` check that is a workflow's own job. */
const GREEN = Object.freeze({
  status: 'concluded', conclusion: 'success', runId: '114790000001', completedAt: '2026-10-22T19:57:00.000Z',
  app: 'github-actions', workflowRunId: '39842690823'
});
const JOB = Object.freeze({ id: 114790000001, run_id: 39842690823, head_sha: HEAD, workflow_name: 'Tests' });
const RUN = Object.freeze({ id: 39842690823, event: 'pull_request', head_sha: HEAD, pull_requests: [{ head_sha: HEAD, base_ref: 'main' }] });

/** The real #3488 shard artifact names, code mode. */
const SMALL = 'test-results-small';
const MEDIUM = 'test-results-medium';
const LARGE1 = 'test-results-large-1';
const LARGE2 = 'test-results-large-2';
const RECORDS = 'test-results-records';

const SHARD_IDS = { [SMALL]: 6001, [MEDIUM]: 6002, [LARGE1]: 6003, [LARGE2]: 6004, [RECORDS]: 6005 };

/**
 * @param {string[]} names
 * @returns {{total_count: number, artifacts: object[]}}
 */
function artifactList(names) {
  const artifacts = names.map((name) => ({ id: SHARD_IDS[name], name, expired: false, size_in_bytes: 4096, workflow_run: { id: 39842690823, head_sha: HEAD } }));
  return { total_count: artifacts.length, artifacts };
}

/** The code-mode run's four shard artifacts, as GitHub answers them. */
const CODE_ARTIFACTS = Object.freeze(artifactList([SMALL, MEDIUM, LARGE1, LARGE2]));
/** A docs-only run's one shard artifact. */
const DOCS_ARTIFACTS = Object.freeze(artifactList([RECORDS]));

/**
 * Render the trailing comments node's junit reporter writes from a summary.
 *
 * @param {object} summary - Counter values by name
 * @returns {string}
 */
function trailer(summary) {
  return Object.entries(summary).map(([k, v]) => `\t<!-- ${k} ${v} -->`).join('\n');
}

/**
 * A junit document in the shape node:test's reporter emits, with the runner's
 * summary as its trailing comments inside the `<undefined name="root">`
 * element the reporter writes them in (measured on Node 22).
 *
 * @param {string} body - Inner markup
 * @param {object} [summary] - The summary to write as comments; omitted for a report with none
 * @returns {string}
 */
function junit(body, summary) {
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${body}\n\t<undefined name="root">\n${summary ? `${trailer(summary)}\n` : ''}\t</undefined>\n</testsuites>\n`;
}

const SUITE = (name, tests, failures, inner) => `\t<testsuite name="${name}" time="0.001" disabled="0" errors="0" tests="${tests}" failures="${failures}" skipped="0" hostname="h">\n${inner}\n\t</testsuite>`;
const CASE = (name) => `\t\t<testcase name="${name}" time="0.0001" classname="test"/>`;
const FAILED_CASE = (name) => `\t\t<testcase name="${name}" time="0.0001" classname="test" failure="boom">\n\t\t\t<failure type="testCodeFailure" message="boom">\nError: boom\n\t\t\t</failure>\n\t\t</testcase>`;

/** Each shard's own distinct, green fixture report, so no two are byte-identical by accident. */
const SMALL_SUMMARY = { tests: 2, suites: 1, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, duration_ms: 100 };
const SMALL_XML = junit(SUITE('alpha', 2, 0, [CASE('a1'), CASE('a2')].join('\n')), SMALL_SUMMARY);

const MEDIUM_SUMMARY = { tests: 1, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, duration_ms: 200 };
const MEDIUM_XML = junit(SUITE('beta', 1, 0, CASE('b1 &lt;quoted>')), MEDIUM_SUMMARY);

const LARGE1_SUMMARY = { tests: 1, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, duration_ms: 300 };
const LARGE1_XML = junit(SUITE('gamma', 1, 0, CASE('c1')), LARGE1_SUMMARY);

const LARGE2_SUMMARY = { tests: 1, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, duration_ms: 400 };
const LARGE2_XML = junit(SUITE('delta', 1, 0, CASE('d1')), LARGE2_SUMMARY);

const RECORDS_SUMMARY = { tests: 1, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, duration_ms: 50 };
const RECORDS_XML = junit(SUITE('records', 1, 0, CASE('r1')), RECORDS_SUMMARY);

/** The default, all-green fixture map for every real shard name. */
const DEFAULT_SHARD_XML = Object.freeze({ [SMALL]: SMALL_XML, [MEDIUM]: MEDIUM_XML, [LARGE1]: LARGE1_XML, [LARGE2]: LARGE2_XML, [RECORDS]: RECORDS_XML });

/**
 * What a merged report says about exemptions, as text and not as the module's
 * own constant: whoever reads recorded evidence later relies on these exact
 * values, so changing one must fail here.
 */
const NO_EXEMPTION = Object.freeze([['exempt_red_policy', 'none-v1'], ['exempt_red_source', 'none'], ['exempt_red_fail', '0'], ['exempt_red_cancelled', '0']]);

/** The complement's report: one suite, one test, green. */
const COMPLEMENT_SUMMARY = { tests: 1, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, duration_ms: 50 };
const COMPLEMENT_XML = junit(SUITE('watcher', 1, 0, CASE('reads the real ps output')), COMPLEMENT_SUMMARY);

/**
 * A green complement verdict over the one entry of `LEDGER`, as `runComplement` returns one.
 *
 * @returns {object}
 */
function greenRun() {
  return {
    ok: true, problems: [], stopped: null, junitPath: null, strayFailures: [],
    entries: [{ id: 'pty', requires: ['platform:darwin'] }],
    host: new Map([['platform:darwin', true]]),
    results: [{ id: 'pty', verdict: 'passed', ok: true, ran: true, detail: '1 test' }]
  };
}

/**
 * A git seam answering as a clean, pushed clone does, then the overrides.
 *
 * @param {Object<string, {status: (number|null), stdout: string}|function(): object>} [overrides] - By the arguments joined with a space
 * @returns {{git: function(string[]): object, calls: string[]}}
 */
function fakeGit(overrides = {}) {
  const answers = {
    'status --porcelain --untracked-files=all': { status: 0, stdout: '' },
    'rev-parse --verify HEAD^{commit}': { status: 0, stdout: `${HEAD}\n` },
    'rev-parse --verify HEAD^{tree}': { status: 0, stdout: `${TREE}\n` },
    'symbolic-ref -q HEAD': { status: 0, stdout: `${REF}\n` },
    [`for-each-ref --format=%(upstream:remotename) ${REF}`]: { status: 0, stdout: 'origin\n' },
    'fetch --quiet origin': { status: 0, stdout: '' },
    [`for-each-ref --format=%(upstream) ${REF}`]: { status: 0, stdout: `${UPSTREAM_REF}\n` },
    [`rev-parse --verify ${UPSTREAM_REF}^{commit}`]: { status: 0, stdout: `${HEAD}\n` },
    'remote get-url origin': { status: 0, stdout: `https://github.com/${REPO}.git\n` },
    'symbolic-ref --short -q refs/remotes/origin/HEAD': { status: 0, stdout: 'origin/main\n' },
    [`merge-base --is-ancestor ${BASE_TIP} ${HEAD}`]: { status: 0, stdout: '' },
    ...overrides
  };
  const calls = [];
  const git = (args) => {
    const key = args.join(' ');
    calls.push(key);
    const answer = Object.hasOwn(answers, key) ? answers[key] : { status: 128, stdout: '' };
    return typeof answer === 'function' ? answer() : answer;
  };
  return { git, calls };
}

/**
 * Run the command with every seam faked, a temporary ledger and a temporary junit path.
 *
 * @param {import('node:test').TestContext} t - The test, for cleanup
 * @param {object} [opts]
 * @param {string[]} [opts.argv] - Arguments; `--junit <temp path>` is added unless `opts.noJunitArg`
 * @param {boolean} [opts.noJunitArg] - Leave `--junit` off
 * @param {Object<string, string>} [opts.env] - The environment; `{}` for local mode
 * @param {Object<string, object|function>} [opts.git] - Overrides for the git seam
 * @param {object} [opts.check] - What `readCheck` answers
 * @param {object} [opts.job] - What `readJob` answers
 * @param {object} [opts.workflowRun] - What `readRun` answers
 * @param {object} [opts.baseTip] - What `readBaseTip` answers
 * @param {object} [opts.artifacts] - The artifact list `readArtifacts` answers with; defaults to the four code-mode shards
 * @param {object} [opts.artifactsRead] - The whole answer of `readArtifacts`, for a read that fails
 * @param {Object<string, string|null|function>} [opts.shardXml] - Per-artifact-name overrides of what the download leaves as `<name>.xml`; merged over the green defaults
 * @param {string} [opts.complementXml] - What the complement writes at its junit path
 * @param {function(object): object} [opts.complement] - The complement seam
 * @param {string|null} [opts.ledger] - The ledger's text, or null for no file
 * @returns {Promise<{code: number, out: string, junitPath: string, dir: string, seen: object}>}
 */
async function run(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-suite-evidence-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, 'skip-ledger.json');
  const ledger = opts.ledger === undefined ? LEDGER : opts.ledger;
  if (ledger !== null) fs.writeFileSync(ledgerPath, ledger);
  const junitPath = path.join(dir, 'out', 'suite.xml');
  const seen = { suiteArgs: null, complement: null, downloads: [] };
  const complementXml = opts.complementXml === undefined ? COMPLEMENT_XML : opts.complementXml;
  const shardXml = { ...DEFAULT_SHARD_XML, ...(opts.shardXml || {}) };
  const argv = opts.noJunitArg ? (opts.argv || []) : [...(opts.argv || []), '--junit', junitPath];
  let text = '';
  const code = await suite.main(argv, {
    stdout: { write: (s) => { text += s; } },
    env: opts.env === undefined ? { TANGLECLAW_SUITE_EVIDENCE: 'ci' } : opts.env,
    runSuite: (args) => { seen.suiteArgs = args; return { status: 0 }; },
    git: fakeGit(opts.git).git,
    readCheck: async () => (opts.check === undefined ? GREEN : opts.check),
    readJob: async () => ({ ok: true, value: opts.job === undefined ? JOB : opts.job }),
    readRun: async () => ({ ok: true, value: opts.workflowRun === undefined ? RUN : opts.workflowRun }),
    readBaseTip: async () => ({ ok: true, value: opts.baseTip === undefined ? { name: 'main', sha: BASE_TIP } : opts.baseTip }),
    readArtifacts: async () => opts.artifactsRead || ({ ok: true, value: opts.artifacts === undefined ? CODE_ARTIFACTS : opts.artifacts }),
    downloadArtifact: async (repo, runId, name, into) => {
      seen.downloads.push({ repo, runId, name });
      const content = shardXml[name];
      if (typeof content === 'function') return content();
      // The real `gh run download -D <dir>` creates `<dir>` itself; this fake must too.
      fs.mkdirSync(into, { recursive: true });
      if (content !== null) fs.writeFileSync(path.join(into, `${name}.xml`), content === undefined ? DEFAULT_SHARD_XML[name] : content);
      return { ok: true };
    },
    runComplement: (io) => {
      seen.complement = io;
      if (opts.complement) return opts.complement(io);
      fs.writeFileSync(io.junitPath, complementXml);
      return greenRun();
    },
    now: () => new Date(NOW),
    ledgerPath
  });
  return { code, out: text, junitPath, dir, seen };
}

/**
 * Assert a run refused by name, ran nothing, and wrote no report.
 *
 * @param {{code: number, out: string, junitPath: string, seen: object}} r - A run's result
 * @param {RegExp} fact - What the refusal must name
 */
function refused(r, fact) {
  assert.equal(r.code, 1);
  assert.match(r.out, /^REFUSED: /m);
  assert.match(r.out, fact);
  assert.match(r.out, /no report was written: there is no synthetic report/);
  assert.equal(fs.existsSync(r.junitPath), false, 'nothing at the junit path');
  assert.equal(fs.existsSync(`${r.junitPath}.tmp`), false, 'no half-written report either');
  assert.equal(r.seen.suiteArgs, null, 'the local suite did not run');
}

describe('suite-evidence — the mode comes from the environment', () => {
  it('local when the variable is unset or empty, ci when it is "ci", a refusal for anything else', () => {
    assert.equal(suite.modeOf({}), 'local');
    assert.equal(suite.modeOf({ TANGLECLAW_SUITE_EVIDENCE: '' }), 'local');
    assert.equal(suite.modeOf({ TANGLECLAW_SUITE_EVIDENCE: 'ci' }), 'ci');
    for (const bad of ['CI', 'yes', '1', 'local', 'ci ']) {
      assert.throws(() => suite.modeOf({ TANGLECLAW_SUITE_EVIDENCE: bad }), (err) => err instanceof evidence.Refusal && err.message.includes(`"${bad}"`));
    }
  });

  it('an unknown value runs nothing and exits 1, naming the value', async (t) => {
    const r = await run(t, { env: { TANGLECLAW_SUITE_EVIDENCE: 'yes' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /^REFUSED: TANGLECLAW_SUITE_EVIDENCE is "yes", which selects no mode/m);
    assert.match(r.out, /nothing was run and no report was written/);
    assert.equal(r.seen.suiteArgs, null);
    assert.equal(r.seen.complement, null);
    assert.equal(fs.existsSync(r.junitPath), false);
  });

  it('nothing typed selects the mode: there is no flag for it, and an unknown argument refuses', async (t) => {
    for (const argv of [['--ci'], ['--mode', 'ci'], ['--local'], ['ci'], ['--junit']]) {
      const r = await run(t, { argv, env: {} });
      assert.equal(r.code, 1, argv.join(' '));
      assert.match(r.out, /^REFUSED: (unknown argument|--junit needs a value)/m);
      assert.match(r.out, /the mode comes from the environment/);
      assert.equal(r.seen.suiteArgs, null);
    }
  });
});

describe('suite-evidence — local mode is today\'s command, argument for argument', () => {
  it('hands node the declared test_command with {junit_xml} filled in, and exits with the suite\'s code', async (t) => {
    const r = await run(t, { env: {} });
    assert.equal(r.code, 0);
    assert.deepEqual(['node', ...r.seen.suiteArgs], DECLARED_TEST_COMMAND.map((a) => a.replace('{junit_xml}', r.junitPath)));
    assert.match(r.out, /^mode: local \(TANGLECLAW_SUITE_EVIDENCE is not set\): the declared suite, node --test /m);
    assert.match(r.out, new RegExp(`^junit: ${r.junitPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.equal(r.seen.complement, null, 'ci mode\'s machinery is not touched');
    assert.equal(r.seen.downloads.length, 0);
  });

  it('exits 1 when the suite does, and reaches none of ci mode', async (t) => {
    let text = '';
    const code = await suite.main(['--junit', path.join(os.tmpdir(), 'never-written.xml')], {
      stdout: { write: (s) => { text += s; } }, env: {},
      runSuite: () => ({ status: 1 }),
      git: () => { throw new Error('git must not be asked in local mode'); },
      readCheck: async () => { throw new Error('GitHub must not be asked in local mode'); }
    });
    assert.equal(code, 1);
    assert.match(text, /^mode: local/m);
  });

  it('without --junit the report goes to a file under the OS temp dir, and the path is printed', async (t) => {
    const r = await run(t, { env: {}, noJunitArg: true });
    assert.equal(r.code, 0);
    const destination = r.seen.suiteArgs.find((a) => a.startsWith('--test-reporter-destination=')).slice('--test-reporter-destination='.length);
    assert.ok(destination.startsWith(os.tmpdir()), destination);
    assert.ok(r.out.includes(`junit: ${destination}\n`));
  });

  it('--explain prints the mode and the command, and runs nothing', async (t) => {
    const r = await run(t, { env: {}, argv: ['--explain'] });
    assert.equal(r.code, 0);
    assert.match(r.out, /^mode: local/m);
    assert.equal(r.seen.suiteArgs, null);
    assert.equal(fs.existsSync(r.junitPath), false);
  });
});

describe('suite-evidence — the raw command identity, independent of what wraps it', () => {
  it('the pinned test_command names node --test, not this command', () => {
    assert.equal(DECLARED_TEST_COMMAND[0], 'node');
    assert.equal(DECLARED_TEST_COMMAND[1], '--test');
    assert.ok(!DECLARED_TEST_COMMAND.some((a) => a.includes('suite-evidence')), 'the declaration does not name scripts/suite-evidence.js');
  });

  // Whether THIS checkout's `.prawduct/project-state.yaml` declares this raw
  // command directly or the `scripts/suite-evidence.js` wrapper that runs it
  // in local mode is `test/record-test-run.test.js`'s contract (#2371 Step
  // 3), not this file's — that is where the canary against a silent cutover
  // now lives.

  it('the workflow runs the real runner itself (never this command) and uploads sharded test results after W2-CUT (#3488: sharded through test-stage.js)', () => {
    const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
    // #3488 sharded the single `run: node --test ... 'test/*.test.js'` line
    // into four tier jobs, each running `node scripts/test-stage.js <N>` —
    // which itself runs `node --test` (test-stage.test.js's own "all: the
    // declared test_command" describe pins that), never this wrapper. The
    // docs-only path (`test-records`) still runs `node --test` directly,
    // against its own narrower file list.
    assert.match(workflow, /run: node scripts\/test-stage\.js [345] --exclude-soak\b/, 'every tier shard must run through test-stage.js');
    assert.match(workflow, /run: \|\n\s+node scripts\/test-stage\.js 1\n[\s\S]*?node --test --test-reporter=tap/,
      'the docs-only Records Gate still runs node --test directly, against its own narrower file list');
    assert.ok(workflow.includes('upload-artifact'), 'upload-artifact step must be present after W2-CUT');
    assert.ok(!workflow.includes('suite-evidence'), 'CI does not run this command');
  });
});

describe('suite-evidence — namespace and mode inference (#3573)', () => {
  it('isInArtifactNamespace: the retired legacy name and every real shard name are in; an unrelated name is not', () => {
    assert.equal(suite.isInArtifactNamespace(suite.LEGACY_ARTIFACT_NAME), true);
    for (const name of [SMALL, MEDIUM, LARGE1, LARGE2, RECORDS]) assert.equal(suite.isInArtifactNamespace(name), true, name);
    // Genuinely outside the namespace -- neither the exact legacy name nor
    // any 'test-results-'-prefixed name.
    for (const name of ['coverage-report', 'lint-results', '']) {
      assert.equal(suite.isInArtifactNamespace(name), false, name);
    }
    // #3573 post-merge finding 4 (previously a misleading, no-op case): this
    // name genuinely DOES start with 'test-results-', so it IS in-namespace
    // per the real prefix rule -- asserted explicitly as true, never
    // silently skipped behind a predicate that happened to exclude it.
    assert.equal(suite.isInArtifactNamespace('test-results-report-coverage-but-not-shaped-right'), true);
  });

  it('isInArtifactNamespace: the bare legacy name does not itself satisfy the prefixed-shard check (the boundary the trailing hyphen exists for)', () => {
    assert.equal('test-results'.startsWith(suite.ARTIFACT_NAMESPACE_PREFIX), false, 'the literal bare name has no trailing hyphen to match');
    assert.equal(suite.isInArtifactNamespace('test-results'), true, 'but it is still in-namespace via the explicit legacy-name branch');
  });

  it('inferMode: the exact four code names, in any order, selects code mode', () => {
    assert.deepEqual(suite.inferMode([LARGE2, SMALL, MEDIUM, LARGE1]), { mode: 'code', expected: [SMALL, MEDIUM, LARGE1, LARGE2] });
  });

  it('inferMode: the exact one records name selects docs mode', () => {
    assert.deepEqual(suite.inferMode([RECORDS]), { mode: 'docs', expected: [RECORDS] });
  });

  it('inferMode: the retired bare legacy name is a named refusal, never silently ignored or treated as a generic mismatch', () => {
    assert.throws(() => suite.inferMode(['test-results']), /`test-results` is the retired single-artifact name/);
  });

  it('inferMode: a partial, mixed, empty, or superset namespace set refuses, naming found vs. both candidates', () => {
    assert.throws(() => suite.inferMode([SMALL]), /match neither candidate shard set/);
    assert.throws(() => suite.inferMode([SMALL, MEDIUM, LARGE1, LARGE2, RECORDS]), /match neither candidate shard set/);
    assert.throws(() => suite.inferMode([]), /match neither candidate shard set/);
    assert.throws(() => suite.inferMode(['test-results-not-a-real-shard']), /match neither candidate shard set/);
  });

  it('a future unrelated artifact never reaches a refusal message at all: it is outside the namespace entirely', async (t) => {
    const r = await run(t, {
      artifacts: { total_count: 5, artifacts: [...CODE_ARTIFACTS.artifacts, { id: 9999, name: 'coverage-report', expired: false, size_in_bytes: 1, workflow_run: { id: 39842690823, head_sha: HEAD } }] }
    });
    assert.equal(r.code, 0, r.out);
    assert.ok(!r.out.includes('coverage-report'), 'an unrelated artifact is never even named');
  });
});

describe('suite-evidence — ci mode writes the merged report when every fact holds, code mode', () => {
  it('writes every shard\'s report and the complement\'s whole, bound by the facts, obeying the identity the reader pins', async (t) => {
    const r = await run(t);
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.existsSync(r.junitPath));
    assert.equal(fs.existsSync(`${r.junitPath}.tmp`), false);
    const merged = fs.readFileSync(r.junitPath, 'utf8');

    // Every testcase of every shard and the complement, verbatim, including the escaped name.
    for (const name of ['a1', 'a2', 'b1 &lt;quoted>', 'c1', 'd1', 'reads the real ps output']) {
      assert.ok(merged.includes(`<testcase name="${name}"`), `merged report carries ${name}`);
    }
    // The binding facts, as properties of their own suite.
    assert.ok(merged.includes(`<testsuite name="${suite.BINDING_SUITE}"`));
    for (const [name, value] of [
      ['repository', REPO], ['head', HEAD], ['tree', TREE], ['check_name', 'test'], ['check_run_id', GREEN.runId], ['check_app', 'github-actions'],
      ['check_completed_at', GREEN.completedAt], ['workflow_name', 'Tests'], ['workflow_run_id', GREEN.workflowRunId], ['workflow_event', 'pull_request'],
      ['base_branch', 'main'], ['base_tip', BASE_TIP], ['ledger_sha256', evidence.readLedger(path.join(r.dir, 'skip-ledger.json'))],
      ['mode', 'code'], ['shard_artifact_names', `${SMALL},${MEDIUM},${LARGE1},${LARGE2}`],
      ['shard_artifact_ids', `${SHARD_IDS[SMALL]},${SHARD_IDS[MEDIUM]},${SHARD_IDS[LARGE1]},${SHARD_IDS[LARGE2]}`],
      ...NO_EXEMPTION,
      ['complement_entries_ran', '1'], ['complement_entries_total', '1'], ['read_at', NOW]
    ]) {
      assert.ok(merged.includes(`<property name="${name}" value="${value}"/>`), `property ${name}=${value}`);
    }
    // One summary for the whole, and the identity holds on it.
    assert.equal((merged.match(/<!-- tests \d+ -->/g) || []).length, 1, 'the sources\' own trailers are not repeated');
    const verdict = results.reconcileText(merged);
    assert.equal(verdict.ok, true, results.formatReconciliation(verdict));
    const shardTotal = SMALL_SUMMARY.tests + MEDIUM_SUMMARY.tests + LARGE1_SUMMARY.tests + LARGE2_SUMMARY.tests;
    const expectedTotal = shardTotal + COMPLEMENT_SUMMARY.tests;
    assert.equal(verdict.canonical, expectedTotal);
    // Restored (#3573 post-merge finding 3): the skip-audit walker's own
    // reader must count the identical total the reconciler does -- a
    // regression here would mean the two real consumers of this file
    // disagree about how many leaves it carries.
    assert.equal(results.parseJunit(merged).total, expectedTotal);
    assert.deepEqual(recorder.readExemption(merged), { ok: true }, 'record-test-run.js accepts what this command writes');
  });

  it('docs mode states that nothing was exempted too, in the form record-test-run.js accepts', async (t) => {
    const r = await run(t, { artifacts: DOCS_ARTIFACTS });
    const merged = fs.readFileSync(r.junitPath, 'utf8');
    for (const [name, value] of NO_EXEMPTION) assert.ok(merged.includes(`<property name="${name}" value="${value}"/>`), `property ${name}=${value}`);
    assert.deepEqual(recorder.readExemption(merged), { ok: true });
  });

  it('says what it did: each fact as it held, the downloads, the complement, and where the report is', async (t) => {
    const r = await run(t);
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) assert.match(r.out, new RegExp(`^fact ${n} holds: `, 'm'), `fact ${n}`);
    assert.match(r.out, new RegExp(`^fact artifact holds: mode code: ${SMALL} \\(${SHARD_IDS[SMALL]}, 4096 bytes\\); ${MEDIUM}`, 'm'));
    assert.match(r.out, new RegExp(`^downloaded: \`${SMALL}\`, 2 tests \\(the runner's count\\), 2 testcase leaves, green$`, 'm'));
    assert.match(r.out, /^running the complement: /m);
    assert.match(r.out, new RegExp(`^suite evidence written: ${r.junitPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.match(r.out, /^  mode code: test-results-small, test-results-medium, test-results-large-1, test-results-large-2$/m);
    assert.equal(r.seen.suiteArgs, null, 'the local suite did not run');
  });

  it('downloads exactly the run\'s four expected shards, each into its own named folder, and runs the complement once on the ledger', async (t) => {
    const r = await run(t);
    assert.deepEqual(r.seen.downloads, [SMALL, MEDIUM, LARGE1, LARGE2].map((name) => ({ repo: REPO, runId: GREEN.workflowRunId, name })));
    assert.equal(r.seen.complement.ledgerPath, path.join(r.dir, 'skip-ledger.json'));
    assert.ok(r.seen.complement.junitPath.endsWith('complement.xml'));
  });

  it('a push run of HEAD is accepted and recorded as the event', async (t) => {
    const r = await run(t, { workflowRun: { id: 39842690823, event: 'push', head_sha: HEAD, pull_requests: [] } });
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.readFileSync(r.junitPath, 'utf8').includes('<property name="workflow_event" value="push"/>'));
  });

  it('reads the base named with --base', async (t) => {
    const r = await run(t, {
      argv: ['--base', 'release/next'],
      workflowRun: { id: 39842690823, event: 'pull_request', head_sha: HEAD, pull_requests: [{ head_sha: HEAD, base_ref: 'release/next' }] },
      baseTip: { name: 'release/next', sha: BASE_TIP }
    });
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.readFileSync(r.junitPath, 'utf8').includes('<property name="base_branch" value="release/next"/>'));
  });

  it('leaves no unpacked artifact behind', async (t) => {
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('tc-suite-evidence-') && !n.startsWith('tc-suite-evidence-test-'));
    await run(t);
    const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('tc-suite-evidence-') && !n.startsWith('tc-suite-evidence-test-'));
    assert.deepEqual(after, before);
  });
});

describe('suite-evidence — ci mode, docs-only mode', () => {
  it('a records-only run selects docs mode and succeeds', async (t) => {
    const r = await run(t, { artifacts: DOCS_ARTIFACTS });
    assert.equal(r.code, 0, r.out);
    const merged = fs.readFileSync(r.junitPath, 'utf8');
    assert.ok(merged.includes('<property name="mode" value="docs"/>'));
    assert.ok(merged.includes(`<property name="shard_artifact_names" value="${RECORDS}"/>`));
    assert.ok(merged.includes('<testcase name="r1"'));
  });
});

describe('suite-evidence — docs/lane-ci-evidence.md lists what the command really uses (#3968)', () => {
  const page = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'lane-ci-evidence.md'), 'utf8');

  /**
   * The body rows of the one table under a heading of the page.
   *
   * @param {string} heading - The heading's whole line
   * @returns {string[][]} Each row's cells
   */
  function tableUnder(heading) {
    const at = page.indexOf(`\n${heading}\n`);
    assert.notEqual(at, -1, `the page has the heading "${heading}"`);
    const section = page.slice(at + heading.length + 2).split(/\n#{2,} /)[0];
    const lines = section.split('\n').filter((line) => line.startsWith('|'));
    assert.ok(lines.length > 2 && /^\|[-|]+\|$/.test(lines[1]), `one table with rows under "${heading}"`);
    return lines.slice(2).map((line) => line.slice(1, -1).split('|').map((cell) => cell.trim()));
  }

  /**
   * Every name a cell writes between backticks, in order.
   *
   * @param {string} cell - The cell's markdown
   * @returns {string[]}
   */
  const ticked = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

  it('the artifact table names each mode and exactly the artifacts that mode expects', () => {
    const listed = Object.fromEntries(tableUnder('### The artifacts it expects').map(([mode, , artifacts]) => [ticked(mode)[0], ticked(artifacts)]));
    assert.deepEqual(listed, { code: suite.shardArtifactNames('code'), docs: suite.shardArtifactNames('docs') });
  });

  for (const [mode, artifacts] of [['code', CODE_ARTIFACTS], ['docs', DOCS_ARTIFACTS]]) {
    it(`the property table lists exactly the properties a ${mode}-mode report carries`, async (t) => {
      const r = await run(t, { artifacts });
      assert.equal(r.code, 0, r.out);
      const written = [...fs.readFileSync(r.junitPath, 'utf8').matchAll(/<property name="([^"]+)"/g)].map((m) => m[1]);
      const listed = tableUnder('### The merged report').flatMap(([names]) => ticked(names));
      assert.deepEqual([...listed].sort(), [...written].sort());
    });
  }

  it('the exemption row states the values the report carries', () => {
    const row = tableUnder('### The merged report').find(([names]) => names.includes('exempt_red_policy'));
    assert.deepEqual(ticked(row[0]).map((name, i) => [name, ticked(row[1])[i]]), Object.entries(suite.NO_EXEMPTION));
  });
});

describe('suite-evidence — every shard must be green, the medium tier like the others (#3873)', () => {
  const COUNTS = { tests: 2, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  /** A shard's report in which one of its two tests failed. */
  const FAILED_XML = junit(SUITE('omega', 2, 1, [CASE('o1'), FAILED_CASE('o2')].join('\n')), { ...COUNTS, fail: 1 });

  for (const [name, artifacts] of [[SMALL, CODE_ARTIFACTS], [MEDIUM, CODE_ARTIFACTS], [LARGE1, CODE_ARTIFACTS], [LARGE2, CODE_ARTIFACTS], [RECORDS, DOCS_ARTIFACTS]]) {
    it(`a failing test in \`${name}\` refuses, naming the shard, and the complement is never started`, async (t) => {
      const r = await run(t, { artifacts, shardXml: { [name]: FAILED_XML } });
      refused(r, new RegExp(`the \\\`${name}\\\` shard's report is not the whole green report of one run[\\s\\S]*counts 1 failed and 0 cancelled`));
      assert.equal(r.seen.complement, null);
    });
  }

  it('a cancelled test in the medium shard refuses, though no failure element marks it', async (t) => {
    const cancelled = junit(SUITE('beta', 2, 0, [CASE('b1'), CASE('b2')].join('\n')), { ...COUNTS, cancelled: 1 });
    refused(await run(t, { shardXml: { [MEDIUM]: cancelled } }), /the `test-results-medium` shard's report is not the whole green report of one run[\s\S]*counts 0 failed and 1 cancelled/);
  });

  it('a failure element the medium shard\'s own summary does not count refuses', async (t) => {
    const uncounted = junit(SUITE('beta', 2, 0, [CASE('b1'), FAILED_CASE('b2')].join('\n')), { ...COUNTS, pass: 2 });
    refused(await run(t, { shardXml: { [MEDIUM]: uncounted } }), /the `test-results-medium` shard's report is not the whole green report of one run[\s\S]*1 failure element\(s\) the summary does not count/);
  });

  it('a structurally incoherent medium report (no runner summary at all) refuses', async (t) => {
    refused(await run(t, { shardXml: { [MEDIUM]: junit(SUITE('beta', 1, 0, CASE('b1'))) } }), /the `test-results-medium` shard's report is not the coherent report of one run[\s\S]*no runner summary found/);
  });

  it('a result the merge would lose refuses: the merged report is held to the same rule as its parts', async (t) => {
    // Coherent on its own, but one suite sits outside `<testsuites>`, where the merge does not look.
    const stray = junit(SUITE('beta', 1, 0, CASE('b1')), { ...COUNTS, suites: 2, pass: 2 }).replace('<testsuites>', `${SUITE('stray', 1, 0, CASE('s1'))}\n<testsuites>`);
    assert.equal(results.reconcileText(stray).ok, true, 'sanity: the shard passes by itself');
    refused(await run(t, { shardXml: { [MEDIUM]: stray } }), /the merged report is not the coherent report of one run/);
  });
});

describe('suite-evidence — genuine-duplication protection, never a name-content match (#3573 round 3)', () => {
  it('two DIFFERENT shards sharing an IDENTICAL top-level suite name, with different content, SUCCEED and both are merged verbatim', async (t) => {
    // The exact shape round 2's (reverted) name-collision check would have
    // broken: two unrelated shards whose describe-block title happens to
    // collide (a real, measured phenomenon: 'store', 'constants', etc.
    // recur across unrelated files placed in different tiers).
    const smallWithCommonName = junit(SUITE('store', 1, 0, CASE('small-side')), { tests: 1, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
    const mediumWithSameCommonName = junit(SUITE('store', 1, 0, CASE('medium-side')), { tests: 1, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
    const r = await run(t, { shardXml: { [SMALL]: smallWithCommonName, [MEDIUM]: mediumWithSameCommonName } });
    assert.equal(r.code, 0, r.out);
    const merged = fs.readFileSync(r.junitPath, 'utf8');
    assert.equal((merged.match(/<testsuite name="store"/g) || []).length, 2, 'both same-named suites are present, not deduplicated by name');
    assert.ok(merged.includes('<testcase name="small-side"'));
    assert.ok(merged.includes('<testcase name="medium-side"'));
  });

  it('byte-identical content under two DIFFERENT shard names refuses, naming both shards and the shared digest', async (t) => {
    const r = await run(t, { shardXml: { [MEDIUM]: SMALL_XML } });
    const digest = crypto.createHash('sha256').update(Buffer.from(SMALL_XML, 'utf8')).digest('hex');
    refused(r, new RegExp(`the \\\`${MEDIUM}\\\` and \\\`${SMALL}\\\` artifacts have byte-identical content \\(sha256 ${digest}\\)`));
  });

  it('duplicate artifact ids across the (flattened) list refuse, naming the id -- a pagination-level check, independent of names', () => {
    const pages = [{ total_count: 2, artifacts: [{ id: 1, name: SMALL }] }, { total_count: 2, artifacts: [{ id: 1, name: MEDIUM }] }];
    const flat = suite.flattenArtifactPages(pages);
    assert.equal(flat.ok, false);
    assert.match(flat.reason, /artifact id 1 appears more than once/);
  });
});

describe('suite-evidence — pagination (#3573): --paginate --slurp, validated before namespace filtering', () => {
  it('readArtifacts calls gh with --paginate --slurp, not a bare --paginate and not --jq', async (t) => {
    const calls = [];
    const original = suite._internal.exec;
    suite._internal.exec = async (args) => { calls.push(args); return { exitCode: 0, stdout: JSON.stringify([{ total_count: 0, artifacts: [] }]) }; };
    t.after(() => { suite._internal.exec = original; });
    const read = await suite.readArtifacts(REPO, '39842690823');
    assert.deepEqual(read, { ok: true, value: { total_count: 0, artifacts: [] } });
    assert.deepEqual(calls[0], ['api', `repos/${REPO}/actions/runs/39842690823/artifacts`, '--paginate', '--slurp']);
  });

  it('flattenArtifactPages: a single page (today\'s common shape) flattens to itself', () => {
    const r = suite.flattenArtifactPages([{ total_count: 2, artifacts: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }] }]);
    assert.equal(r.ok, true);
    assert.equal(r.value.total_count, 2);
    assert.deepEqual(r.value.artifacts.map((a) => a.name), ['a', 'b']);
  });

  it('flattenArtifactPages: a genuine multi-page split flattens into one list, in page order', () => {
    const r = suite.flattenArtifactPages([
      { total_count: 3, artifacts: [{ id: 1, name: 'a' }] },
      { total_count: 3, artifacts: [{ id: 2, name: 'b' }, { id: 3, name: 'c' }] }
    ]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.value.artifacts.map((a) => a.name), ['a', 'b', 'c']);
  });

  it('flattenArtifactPages: not an array, an empty array, or a page missing total_count/artifacts all refuse', () => {
    assert.equal(suite.flattenArtifactPages({}).ok, false);
    assert.equal(suite.flattenArtifactPages([]).ok, false);
    assert.equal(suite.flattenArtifactPages([{ artifacts: [] }]).ok, false, 'missing total_count');
    assert.equal(suite.flattenArtifactPages([{ total_count: 0 }]).ok, false, 'missing artifacts');
    assert.equal(suite.flattenArtifactPages([{ total_count: '0', artifacts: [] }]).ok, false, 'total_count not an integer');
    assert.equal(suite.flattenArtifactPages(['not an object']).ok, false);
  });

  it('flattenArtifactPages: pages disagreeing on total_count refuse, naming the disagreeing values', () => {
    const r = suite.flattenArtifactPages([{ total_count: 2, artifacts: [{ id: 1, name: 'a' }] }, { total_count: 3, artifacts: [{ id: 2, name: 'b' }] }]);
    assert.equal(r.ok, false);
    assert.match(r.reason, /disagree on their own total_count: 2, 3/);
  });

  it('flattenArtifactPages: a flattened count short of (or past) the agreed total_count refuses', () => {
    const short = suite.flattenArtifactPages([{ total_count: 3, artifacts: [{ id: 1, name: 'a' }] }]);
    assert.equal(short.ok, false);
    assert.match(short.reason, /holds 1 entries, not the agreed total_count 3/);
  });

  it('flattenArtifactPages: duplicate artifact ids across pages refuse, naming the id', () => {
    const r = suite.flattenArtifactPages([{ total_count: 2, artifacts: [{ id: 7, name: 'a' }, { id: 7, name: 'b' }] }]);
    assert.equal(r.ok, false);
    assert.match(r.reason, /artifact id 7 appears more than once/);
  });

  // #3573 candidate-intake HOLD: flattenArtifactPages validated PAGE shape but
  // projected every artifact RECORD unconditionally -- a null record threw an
  // uncaught TypeError at `a.id`; a scalar record silently "succeeded" into a
  // garbage all-undefined projected artifact (no throw at all); a record with
  // no name flattened fine but threw downstream at isInArtifactNamespace's
  // `.startsWith()`. Every record is now validated, by position, before any
  // projection happens.
  it('flattenArtifactPages: null, scalar, and array artifact records refuse by position without throwing', () => {
    for (const bad of [null, 'a string', 42, []]) {
      const r = suite.flattenArtifactPages([{ total_count: 1, artifacts: [bad] }]);
      assert.equal(r.ok, false, `${JSON.stringify(bad)} must refuse, not throw`);
      assert.match(r.reason, /artifact record 1 of 1 is not an object/);
    }
  });

  it('flattenArtifactPages: missing, non-integer, non-positive, and unsafe artifact ids refuse before projection', () => {
    for (const badId of [undefined, 'not-a-number', 1.5, 0, -5, Number.MAX_SAFE_INTEGER + 2]) {
      const r = suite.flattenArtifactPages([{ total_count: 1, artifacts: [{ id: badId, name: 'a' }] }]);
      assert.equal(r.ok, false, `id ${JSON.stringify(badId)} must refuse`);
      assert.match(r.reason, /has no valid positive integer id/);
    }
  });

  it('flattenArtifactPages: missing, non-string, and empty artifact names refuse before namespace filtering', () => {
    for (const badName of [undefined, 42, '']) {
      const r = suite.flattenArtifactPages([{ total_count: 1, artifacts: [{ id: 1, name: badName }] }]);
      assert.equal(r.ok, false, `name ${JSON.stringify(badName)} must refuse`);
      assert.match(r.reason, /has no valid non-empty string name/);
    }
  });

  it('flattenArtifactPages: valid records across pages still flatten and valid unrelated artifacts remain ignorable', () => {
    const r = suite.flattenArtifactPages([
      { total_count: 2, artifacts: [{ id: 1, name: 'coverage-report' }] },
      { total_count: 2, artifacts: [{ id: 2, name: SMALL }] }
    ]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.value.artifacts.map((a) => a.name), ['coverage-report', SMALL]);
    // Record SHAPE validity is independent of namespace membership: a
    // real, well-shaped 'coverage-report' artifact still flattens cleanly
    // here, exactly like any other valid record -- it is only ignored
    // LATER, by isInArtifactNamespace, never refused for failing shape.
    assert.equal(suite.isInArtifactNamespace('coverage-report'), false);
  });

});

describe('suite-evidence — each of the ten facts refuses alone, writing nothing', () => {
  it('1: the working tree is not clean', async (t) => {
    refused(await run(t, { git: { 'status --porcelain --untracked-files=all': { status: 0, stdout: ' M x.js\n' } } }), /the working tree is not clean/);
  });

  it('2: HEAD is not on the remote', async (t) => {
    refused(await run(t, { git: { [`rev-parse --verify ${UPSTREAM_REF}^{commit}`]: { status: 0, stdout: `${OTHER}\n` } } }), /HEAD is not on the remote/);
  });

  it('3: the remote is not a GitHub repository', async (t) => {
    refused(await run(t, { git: { 'remote get-url origin': { status: 0, stdout: 'https://gitlab.example/x/y.git\n' } } }), /does not name a GitHub repository/);
  });

  it('4: the check does not exist, is running, or did not succeed', async (t) => {
    refused(await run(t, { check: { status: 'not-found' } }), /does not exist: CI has not run on this commit/);
    refused(await run(t, { check: { status: 'running' } }), /has not finished/);
    refused(await run(t, { check: { ...GREEN, conclusion: 'failure' } }), /concluded failure, not success/);
  });

  it('5: the check run is not a job of HEAD', async (t) => {
    refused(await run(t, { job: { ...JOB, head_sha: OTHER } }), /is a job of another commit/);
  });

  it('6: the run is not a push or a pull request of HEAD into the base', async (t) => {
    refused(await run(t, { workflowRun: { ...RUN, event: 'workflow_dispatch' } }), /only a push or a pull request's run/);
    refused(await run(t, { workflowRun: { ...RUN, pull_requests: [{ head_sha: HEAD, base_ref: 'other' }] } }), /names no pull request of HEAD into main/);
  });

  it('7: the base tip is not inside HEAD', async (t) => {
    refused(await run(t, { git: { [`merge-base --is-ancestor ${BASE_TIP} ${HEAD}`]: { status: 1, stdout: '' } } }), /is not inside HEAD/);
  });

  it('8: the ledger is missing or does not compile', async (t) => {
    refused(await run(t, { ledger: null }), /the skip ledger cannot be read/);
    refused(await run(t, { ledger: '{"entries": [{"id": "x"}]}' }), /the skip ledger cannot be read/);
  });

  it('9: the complement is red, or did not run to a verdict', async (t) => {
    const red = await run(t, { complement: () => ({ ...greenRun(), ok: false, results: [{ id: 'pty', verdict: 'failed', ok: false, ran: true, detail: 'x' }] }) });
    refused(red, /the complement is red/);
    const stopped = await run(t, { complement: () => ({ ...greenRun(), ok: false, problems: ['report not found: /x'] }) });
    refused(stopped, /the complement did not run to a verdict/);
    assert.match(stopped.out, /^report not found: \/x$/m, 'the complement\'s own line is printed');
  });

  it('10: HEAD moved, or the ledger changed, while the complement ran', async (t) => {
    let reads = 0;
    const moved = await run(t, {
      git: { 'rev-parse --verify HEAD^{commit}': () => ({ status: 0, stdout: `${reads++ === 0 ? HEAD : OTHER}\n` }) }
    });
    refused(moved, /HEAD moved while the complement ran/);
    const changed = await run(t, {
      complement: (io) => {
        fs.writeFileSync(io.junitPath, COMPLEMENT_XML);
        fs.writeFileSync(io.ledgerPath, `${LEDGER}\n`);
        return greenRun();
      }
    });
    refused(changed, /the skip ledger changed while the complement ran/);
  });

  it('the facts are read in order, so a later fact is never asked about when an earlier one refused', async (t) => {
    let asked = false;
    let text = '';
    const code = await suite.main(['--junit', path.join(os.tmpdir(), 'never.xml')], {
      stdout: { write: (s) => { text += s; } }, env: { TANGLECLAW_SUITE_EVIDENCE: 'ci' },
      git: fakeGit({ 'status --porcelain --untracked-files=all': { status: 0, stdout: '?? y\n' } }).git,
      readCheck: async () => { asked = true; return GREEN; },
      readArtifacts: async () => { asked = true; return { ok: true, value: CODE_ARTIFACTS }; },
      runComplement: () => { asked = true; return greenRun(); }
    });
    assert.equal(code, 1);
    assert.equal(asked, false, 'GitHub and the complement were not reached');
    assert.match(text, /the working tree is not clean/);
  });
});

describe('suite-evidence — every way a shard\'s report can be missing refuses (generalized per shard name)', () => {
  it('no artifact of an expected name on the run', async (t) => {
    const r = await run(t, { artifacts: { total_count: 0, artifacts: [] } });
    refused(r, /match neither candidate shard set/);
    assert.equal(r.seen.complement, null, 'the complement, a wide run, is not started for a report that cannot exist');
    assert.equal(r.seen.downloads.length, 0);
  });

  it('one expected shard missing from an otherwise-code-shaped set', async (t) => {
    const missingMedium = { total_count: 3, artifacts: CODE_ARTIFACTS.artifacts.filter((a) => a.name !== MEDIUM) };
    refused(await run(t, { artifacts: missingMedium }), /match neither candidate shard set/);
  });

  it('two artifacts of the same expected name', async (t) => {
    const dup = { total_count: 5, artifacts: [...CODE_ARTIFACTS.artifacts, { ...CODE_ARTIFACTS.artifacts[0], id: 7777 }] };
    refused(await run(t, { artifacts: dup }), new RegExp(`2 artifacts named \\\`${SMALL}\\\``));
  });

  it('an expired shard artifact', async (t) => {
    const expired = { total_count: 4, artifacts: CODE_ARTIFACTS.artifacts.map((a) => (a.name === SMALL ? { ...a, expired: true } : a)) };
    refused(await run(t, { artifacts: expired }), /has expired/);
  });

  it('a shard artifact of another run or another commit', async (t) => {
    const wrongRun = { total_count: 4, artifacts: CODE_ARTIFACTS.artifacts.map((a) => (a.name === SMALL ? { ...a, workflow_run: { id: 1, head_sha: HEAD } } : a)) };
    refused(await run(t, { artifacts: wrongRun }), /belongs to another workflow run/);
    const wrongCommit = { total_count: 4, artifacts: CODE_ARTIFACTS.artifacts.map((a) => (a.name === SMALL ? { ...a, workflow_run: { id: 39842690823, head_sha: OTHER } } : a)) };
    refused(await run(t, { artifacts: wrongCommit }), /is of another commit/);
  });

  it('an empty shard artifact, or one without an id', async (t) => {
    const empty = { total_count: 4, artifacts: CODE_ARTIFACTS.artifacts.map((a) => (a.name === SMALL ? { ...a, size_in_bytes: 0 } : a)) };
    refused(await run(t, { artifacts: empty }), /is empty/);
    const noId = { total_count: 4, artifacts: CODE_ARTIFACTS.artifacts.map((a) => (a.name === SMALL ? { ...a, id: 'x' } : a)) };
    refused(await run(t, { artifacts: noId }), /was read without an id/);
  });

  it('the artifacts cannot be read, or the answer lists none', async (t) => {
    refused(await run(t, { artifactsRead: { ok: false, reason: 'gh api timed out' } }), /the artifacts of workflow run 39842690823 could not be read: gh api timed out/);
    refused(await run(t, { artifactsRead: { ok: true, value: { total_count: 1 } } }), /lists none/);
  });

  it('the download fails, or unpacks no <name>.xml', async (t) => {
    refused(await run(t, { shardXml: { [SMALL]: () => ({ ok: false, reason: 'gh run download exited 1' }) } }), /could not be downloaded: gh run download exited 1/);
    refused(await run(t, { shardXml: { [SMALL]: null } }), new RegExp(`unpacked no \\\`${SMALL}\\.xml\\\``));
  });

  it('a shard\'s report is not coherent: no summary, a broken identity', async (t) => {
    refused(await run(t, { shardXml: { [SMALL]: junit(SUITE('alpha', 1, 0, CASE('a1'))) } }), new RegExp(`the \\\`${SMALL}\\\` shard's report is not the coherent report of one run[\\s\\S]*no runner summary found`));
    refused(await run(t, { shardXml: { [SMALL]: junit(SUITE('alpha', 1, 0, CASE('a1')), SMALL_SUMMARY) } }), new RegExp(`the \\\`${SMALL}\\\` shard's report is not the coherent report[\\s\\S]*not the run the summary describes`));
  });

  it('the complement\'s report is not the whole green report of its run', async (t) => {
    refused(await run(t, { complementXml: junit(SUITE('watcher', 1, 0, CASE('reads the real ps output'))) }), /the complement's report is not the coherent report of one run/);
  });
});

describe('suite-evidence — --explain in ci mode reads what it can and runs nothing', () => {
  it('names each fact as it holds, the artifact refusal, 9 and 10 as needing the run, and the verdict', async (t) => {
    const r = await run(t, { argv: ['--explain'], artifacts: { total_count: 0, artifacts: [] } });
    assert.equal(r.code, 0);
    assert.match(r.out, /^mode: ci \(TANGLECLAW_SUITE_EVIDENCE=ci\)/m);
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) assert.match(r.out, new RegExp(`^fact ${n}, .*: holds: `, 'm'), `fact ${n}`);
    assert.match(r.out, /^fact artifact, .*: REFUSED: .*match neither candidate shard set/m);
    assert.match(r.out, /^fact 9, .*: not read: --explain runs nothing/m);
    assert.match(r.out, /^fact 10, .*: not read: --explain runs nothing/m);
    assert.match(r.out, /^verdict: the run would refuse, so nothing would be written and the gate would read red$/m);
    assert.equal(r.seen.complement, null);
    assert.equal(r.seen.downloads.length, 0);
    assert.equal(r.seen.suiteArgs, null);
    assert.equal(fs.existsSync(r.junitPath), false);
  });

  it('when every readable fact holds, says so and still runs nothing', async (t) => {
    const r = await run(t, { argv: ['--explain'] });
    assert.equal(r.code, 0);
    assert.match(r.out, new RegExp(`^fact artifact, .*: holds: mode code: ${SMALL} \\(${SHARD_IDS[SMALL]}, 4096 bytes\\)`, 'm'));
    assert.match(r.out, /^verdict: every fact that can be read without a run holds/m);
    assert.equal(r.seen.complement, null);
    assert.equal(r.seen.downloads.length, 0, 'the download is part of the run, not of --explain');
    assert.equal(fs.existsSync(r.junitPath), false);
  });

  it('an early refusal marks the facts after it as not read', async (t) => {
    const r = await run(t, { argv: ['--explain'], check: { status: 'not-found' } });
    assert.match(r.out, /^fact 4, .*: REFUSED: .*does not exist/m);
    for (const n of [5, 6, 7, 8, 'artifact']) assert.match(r.out, new RegExp(`^fact ${n}, .*: not read: it depends on the fact that refused`, 'm'), `fact ${n}`);
    assert.match(r.out, /^verdict: the run would refuse/m);
  });
});

describe('suite-evidence — the merge on fixtures', () => {
  it('keeps each report\'s children verbatim and drops only their trailing summary comments', () => {
    const children = suite.childrenOf(SMALL_XML, 'x');
    assert.ok(children.includes('<testsuite name="alpha"'));
    assert.ok(children.includes('<undefined name="root">'), 'the reporter\'s wrapper element is kept as it was');
    assert.ok(!/<!-- tests \d+ -->/.test(children));
    assert.throws(() => suite.childrenOf('<not-junit/>', 'x'), /is not a junit document/);
  });

  it('sums every shard\'s and the complement\'s summary, counts the binding suite, and escapes the facts', () => {
    const merged = suite.mergeReports(
      [{ name: SMALL, xml: SMALL_XML, summary: SMALL_SUMMARY }, { name: MEDIUM, xml: MEDIUM_XML, summary: MEDIUM_SUMMARY }],
      { xml: COMPLEMENT_XML, summary: COMPLEMENT_SUMMARY },
      { head: HEAD, mode: 'code', workflow_run_id: '1', odd: 'a "b" <c> & d' }
    );
    const verdict = results.reconcileText(merged);
    assert.equal(verdict.ok, true, results.formatReconciliation(verdict));
    assert.deepEqual(verdict.summary, {
      tests: SMALL_SUMMARY.tests + MEDIUM_SUMMARY.tests + COMPLEMENT_SUMMARY.tests,
      suites: SMALL_SUMMARY.suites + MEDIUM_SUMMARY.suites + COMPLEMENT_SUMMARY.suites + 1,
      pass: SMALL_SUMMARY.pass + MEDIUM_SUMMARY.pass + COMPLEMENT_SUMMARY.pass,
      fail: 0, cancelled: 0, skipped: 0, todo: 0,
      duration_ms: SMALL_SUMMARY.duration_ms + MEDIUM_SUMMARY.duration_ms + COMPLEMENT_SUMMARY.duration_ms
    });
    assert.ok(merged.includes('<property name="odd" value="a &quot;b&quot; &lt;c&gt; &amp; d"/>'));
  });

  it('requireGreenReport: refuses an incoherent report and a red one, each naming whose it is, and answers with a green one\'s reconciliation', () => {
    assert.throws(() => suite.requireGreenReport(junit(SUITE('a', 1, 0, CASE('x'))), 'CI\'s report'), /CI's report is not the coherent report of one run/);
    assert.equal(suite.requireGreenReport(COMPLEMENT_XML, 'x').canonical, 1);
    const redSummary = { ...SMALL_SUMMARY, tests: 2, pass: 1, fail: 1 };
    const redXml = junit(SUITE('a', 2, 1, [CASE('a1'), FAILED_CASE('a2')].join('\n')), redSummary);
    assert.throws(() => suite.requireGreenReport(redXml, 'x'), /x is not the whole green report of one run/);
  });

  it('sha256 is computed from the raw bytes, not a reserialized representation -- two byte-identical buffers digest identically', () => {
    const buf = Buffer.from(SMALL_XML, 'utf8');
    assert.equal(suite.sha256(buf), suite.sha256(Buffer.from(buf)));
    assert.notEqual(suite.sha256(buf), suite.sha256(Buffer.from(MEDIUM_XML, 'utf8')));
  });
});

describe('suite-evidence — ci-evidence.js is reused, not copied, and its command is unchanged', () => {
  it('the facts are read through ci-evidence.js\'s own step functions', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'suite-evidence.js'), 'utf8');
    for (const step of ['readTree', 'readRemote', 'readRepository', 'requireCheck', 'requireJob', 'readBaseBranch', 'requireRun', 'requireBase', 'readLedger', 'requireComplement']) {
      assert.ok(source.includes(`evidence.${step}(`), `uses evidence.${step}`);
      assert.ok(!new RegExp(`^function ${step}\\b`, 'm').test(source), `does not redefine ${step}`);
    }
    assert.equal(typeof evidence.gather, 'function', 'ci-evidence.js keeps its own command');
    assert.deepEqual(evidence.parseArgs([]), { base: null });
  });

  it('the expected shard set is read from require-test-reports.js, never redefined', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'suite-evidence.js'), 'utf8');
    assert.ok(source.includes('require(\'./require-test-reports\')'), 'imports require-test-reports.js');
    assert.ok(source.includes('expectedReports('), 'calls its expectedReports');
    assert.ok(!/EXPECTED_(DOCS|CODE)\s*=\s*Object\.freeze\(\[/.test(source), 'does not redefine the candidate shard lists locally');
  });
});

describe('suite-evidence — reading GitHub', () => {
  it('downloads one artifact of one run into the folder, through gh, and answers not-ok with the reason when gh fails', async (t) => {
    const calls = [];
    const original = suite._internal.exec;
    suite._internal.exec = async (args) => { calls.push(args); return { exitCode: 1, stdout: '', stderr: 'no artifact matches' }; };
    t.after(() => { suite._internal.exec = original; });
    const r = await suite.downloadArtifact(REPO, '39842690823', SMALL, '/tmp/x');
    assert.equal(r.ok, false);
    assert.match(r.reason, /gh run download/);
    assert.deepEqual(calls[0], ['run', 'download', '39842690823', '-R', REPO, '-n', SMALL, '-D', '/tmp/x']);
  });

  it('answers not-ok when gh answers with something that is not JSON', async (t) => {
    const original = suite._internal.exec;
    suite._internal.exec = async () => ({ exitCode: 0, stdout: 'not json' });
    t.after(() => { suite._internal.exec = original; });
    const read = await suite.readArtifacts(REPO, '1');
    assert.deepEqual(read, { ok: false, reason: 'gh answered with something that is not JSON' });
  });

  it('answers not-ok when gh itself exits non-zero', async (t) => {
    const original = suite._internal.exec;
    suite._internal.exec = async () => ({ exitCode: 1, stdout: '', stderr: 'rate limited' });
    t.after(() => { suite._internal.exec = original; });
    const read = await suite.readArtifacts(REPO, '1');
    assert.equal(read.ok, false);
    assert.match(read.reason, /rate limited/);
  });
});
