'use strict';

/*
 * Source pins for `.github/workflows/test.yml` (backlog CI-9F3T; sharded
 * #3488).
 *
 * The workflow is config GitHub executes, not code the suite can run, so
 * these tests pin its load-bearing choices as text: the PR + push-to-main
 * triggers (PR gating and the README badge's source of truth respectively),
 * the Node 22 floor `node:sqlite` requires, and — since #3488 split the
 * single `test` job into a `precheck` plus four tier shards plus a
 * `test-records` docs-only path, fanning back into the one `test` job
 * branch protection still names — that every shard still reduces to
 * `scripts/test-stage.js`'s own tiers (pinned as "together are exactly
 * test/*.test.js" in `test/test-stage.test.js`, not restated here) and that
 * the aggregation (`needs`, the explicit fail-closed check, the artifact
 * download, the audit over every shard's report) is wired the way the old
 * single job's own suite-then-audit ordering was.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WORKFLOW = path.join(__dirname, '..', '.github', 'workflows', 'test.yml');
const README = path.join(__dirname, '..', 'README.md');
const requireTestReports = require('../scripts/require-test-reports');

describe('CI workflow (.github/workflows/test.yml)', () => {
  /**
   * Read the workflow file once per assertion set.
   * @returns {string}
   */
  function workflowSource() {
    return fs.readFileSync(WORKFLOW, 'utf8');
  }

  /**
   * One job's own body (its header line through, but not including, the
   * next 2-space-indented job header), by name — so an assertion about one
   * job cannot accidentally match a step name or string that happens to
   * live in a DIFFERENT job.
   * @param {string} src - workflowSource()
   * @param {string} name - Job key, e.g. 'test-small'
   * @returns {string}
   */
  function jobBody(src, name) {
    const jobsBlock = src.slice(src.indexOf('\njobs:'));
    const start = jobsBlock.indexOf(`\n  ${name}:`);
    assert.ok(start !== -1, `job "${name}" not found`);
    const rest = jobsBlock.slice(start + 1);
    const next = rest.slice(1).search(/^  \w[\w-]*:$/m);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /**
   * A throwaway directory seeded with empty `files`, for exercising
   * `scripts/require-test-reports.js`'s real `main()` against a real
   * filesystem — called in-process (never spawned), so this file needs no
   * subprocess and stays legitimately Small (#3488 PRR-B).
   * @param {string[]} files - Filenames to create (empty) in the scratch dir
   * @returns {string} The directory; caller removes it
   */
  function seedReportDir(files) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ci-workflow-reports-'));
    for (const f of files) fs.writeFileSync(path.join(cwd, f), '');
    return cwd;
  }

  it('exists', () => {
    assert.ok(fs.existsSync(WORKFLOW), 'workflow file missing');
  });

  it('a contributor\'s local command still matches what README documents — CI itself now shards through test-stage.js (#3488)', () => {
    const readme = fs.readFileSync(README, 'utf8');
    assert.ok(
      readme.includes("node --test 'test/*.test.js'"),
      'README must still document the one command a contributor runs locally for the whole suite'
    );
  });

  it('every tier shard runs through scripts/test-stage.js, soak excluded, each stage named once (#3488)', () => {
    const src = workflowSource();
    // Each of the four parallel tier jobs below `precheck` must run exactly
    // one stage, with soak files excluded (soak moved to
    // soak-nightly.yml/release.yml instead) — this is the sharded
    // replacement for the old single `node --test ... 'test/*.test.js'`.
    for (const stage of ['3', '4', '5']) {
      assert.match(src, new RegExp(`node scripts/test-stage\\.js ${stage} --exclude-soak\\b`),
        `stage ${stage} must run through test-stage.js with soak excluded`);
    }
    assert.match(src, /node scripts\/test-stage\.js 5 --exclude-soak --shard 1\/2\b/, 'the large tier is split 2-ways');
    assert.match(src, /node scripts\/test-stage\.js 5 --exclude-soak --shard 2\/2\b/, 'the large tier is split 2-ways');
  });

  it('triggers on pull_request and on push to every long-lived branch and to a merge queue candidate', () => {
    // The branch list is pinned by NAME, not loosened to "any list", because the
    // whole point is that a long-lived branch nobody validates accumulates silent
    // failures. `feat/710-chunk2` reached 17 CI failures without a single run,
    // because CI had never been triggered on it — the PR that opened it was the
    // first. v5-baseline is the integration branch chunk PRs target, so a push to
    // it must be validated like a push to main. Adding a branch here is a
    // deliberate act; this assertion is what makes it one. The third entry is
    // the merge queue's candidate branches (#2322): TangleClaw makes one by
    // merging a pull request's head into the tip of main, and no pull request is
    // opened for it, so a push is the only event that can test it.
    const src = workflowSource();
    assert.match(src, /^\s*pull_request:/m);
    // Anchored to `push:` and tolerant of comment lines between the two, so this
    // binds THREE facts the way the original did: push: exists, it carries a
    // branch filter, and the filter is exactly this list. Matching `branches:`
    // anywhere would pass green if `push:` were deleted and the filter left
    // dangling under `pull_request:` — CI would stop running on pushes entirely
    // while the test still said it triggered on them.
    const branches = src.match(/^\s*push:\n(?:\s*#.*\n)*\s*branches: \[(.+)\]/m);
    assert.ok(branches, 'push: must exist and carry an explicit branch list directly under it');
    // Quotes are YAML's, not part of the pattern: `*` needs them, a name does not.
    const listed = branches[1].split(',').map((b) => b.trim().replace(/^(['"])(.*)\1$/, '$2'));
    // The queue's pattern is built from the constant the queue writes under,
    // so this list and the module cannot name two different prefixes.
    const { CANDIDATE_PREFIX } = require('../lib/merge-queue-github');
    assert.deepEqual(listed, ['main', 'v5-baseline', `${CANDIDATE_PREFIX}**`],
      'CI must run on pushes to main, to the v5 integration branch and to a merge queue candidate, and to nothing else');
  });

  it('can be started by hand (#2558)', () => {
    // When GitHub drops a push webhook, a commit on main gets no run, and the
    // only way to test it without pushing another commit is a manual run.
    // Pinned at the `on:` block's indentation so a key nested under another
    // trigger does not pass for it.
    assert.match(workflowSource(), /^ {2}workflow_dispatch:/m,
      'test.yml must keep workflow_dispatch so a missed run can be started by hand');
  });

  it('every shard uploads a distinct test-results-* artifact, and the test job downloads + audits all of them (#844, #3488)', () => {
    // Each shard job (and test-records) must write its own junit report and
    // upload it under a name the `test-results-*` pattern matches, or the
    // aggregate audit below reads nothing for it.
    const src = workflowSource();
    for (const name of ['small', 'medium', 'large-1', 'large-2']) {
      assert.match(src, new RegExp(`--junit test-results-${name}\\.xml\\b`), `${name} shard must write test-results-${name}.xml`);
    }
    // test-records keeps the raw `node --test` reporter flags the single-job
    // workflow used (it is not a test-stage.js tier), so it names its
    // destination that way instead of `--junit`.
    assert.match(src, /--test-reporter-destination=test-results-records\.xml\b/, 'the records gate must write test-results-records.xml');
    for (const name of ['small', 'medium', 'large-1', 'large-2', 'records']) {
      assert.match(src, new RegExp(`name: test-results-${name}\\n\\s+path: test-results-${name}\\.xml`),
        `${name} shard must upload its own report under that exact name`);
    }
    assert.match(src, /pattern: test-results-\*/, 'the test job downloads every shard\'s artifact by pattern');
    assert.match(src, /merge-multiple: true/, 'every shard\'s report lands in one flat directory the audit can glob');
    assert.match(src, /node scripts\/test-skip-audit\.js test-results-\*\.xml/,
      'the audit reads every downloaded report, whichever shards actually ran');
    // The download and audit must both live in the `test` job — a step in
    // the wrong job would have nothing to read, or would read a stale
    // artifact from an earlier run.
    const testJob = jobBody(src, 'test');
    assert.ok(testJob.includes('download-artifact'), 'the download step must live in the test job');
    assert.ok(testJob.indexOf('download-artifact') < testJob.indexOf('test-skip-audit.js'),
      'the audit runs after the download, in the same job');
  });

  it('#3488 PRR-B: the test job invokes scripts/require-test-reports.js after download and before the audit', () => {
    const src = workflowSource();
    const testJob = jobBody(src, 'test');
    assert.match(testJob, /run: node scripts\/require-test-reports\.js --mode "\$REPORT_MODE"/,
      'the required job must call the real helper, not a reimplementation');
    assert.match(testJob, /REPORT_MODE: \$\{\{ needs\.precheck\.outputs\.docs_only == 'true' && 'docs' \|\| 'code' \}\}/,
      'docs_only must map to exactly the two modes the helper accepts');
    const iDownload = testJob.indexOf('download-artifact');
    const iMissingCheck = testJob.indexOf('require-test-reports.js');
    const iAudit = testJob.indexOf('test-skip-audit.js');
    assert.ok(iDownload !== -1 && iMissingCheck !== -1 && iAudit !== -1, 'all three must exist in the test job');
    assert.ok(iDownload < iMissingCheck && iMissingCheck < iAudit,
      'ordering must be download -> missing-report check -> audit, or a missing report could reach the audit unnoticed');
  });

  it('#3488 PRR-B: scripts/require-test-reports.js — expectedReports returns exactly the right set per mode, as independent copies', () => {
    assert.deepEqual(requireTestReports.expectedReports('docs'), ['test-results-records.xml']);
    assert.deepEqual(requireTestReports.expectedReports('code'),
      ['test-results-small.xml', 'test-results-medium.xml', 'test-results-large-1.xml', 'test-results-large-2.xml']);
    assert.throws(() => requireTestReports.expectedReports('bogus'), /unknown --mode/);
    // A caller mutating what it got back must never corrupt the shared
    // constant or a later caller's own copy.
    const first = requireTestReports.expectedReports('code');
    first.push('something-a-caller-added.xml');
    first[0] = 'mutated.xml';
    const second = requireTestReports.expectedReports('code');
    assert.deepEqual(second, ['test-results-small.xml', 'test-results-medium.xml', 'test-results-large-1.xml', 'test-results-large-2.xml'],
      'mutating one returned array must never affect a later call');
  });

  it('#3488 PRR-B: scripts/require-test-reports.js — parseArgs: valid docs/code, missing --mode, and a malformed value', () => {
    assert.deepEqual(requireTestReports.parseArgs(['--mode', 'docs']), { mode: 'docs' });
    assert.deepEqual(requireTestReports.parseArgs(['--mode', 'code']), { mode: 'code' });
    assert.throws(() => requireTestReports.parseArgs([]), /usage: require-test-reports\.js --mode docs\|code/);
    assert.throws(() => requireTestReports.parseArgs(['--mode']), /usage: require-test-reports\.js --mode docs\|code/, 'a --mode with no value must refuse, not read the next flag as the value');
    assert.throws(() => requireTestReports.parseArgs(['--mode', 'bogus']), /usage: require-test-reports\.js --mode docs\|code/);
  });

  it('#3488 PRR-B: scripts/require-test-reports.js main() — real in-process execution, exact sets, all-present, each-missing (always alongside an unrelated extra), bad mode', () => {
    // Calls the REAL exported main() directly (a function call, not a
    // reimplementation and not a spawned process — #3488 PRR-B explicitly
    // asked for this over a shell-spawn, which would have forced this file
    // out of the Small tier for no real gain) against a real filesystem.
    const EXTRA = 'test-results-soak-nightly.xml';

    let dir = seedReportDir(['test-results-records.xml', EXTRA]);
    try {
      const out = { text: '', write(s) { this.text += s; } };
      assert.equal(requireTestReports.main(['--mode', 'docs'], { cwd: dir, stdout: out }), 0, out.text);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    dir = seedReportDir([EXTRA]);
    try {
      const out = { text: '', write(s) { this.text += s; } };
      const code = requireTestReports.main(['--mode', 'docs'], { cwd: dir, stdout: out });
      assert.equal(code, 1);
      assert.match(out.text, /missing expected report file\(s\): test-results-records\.xml/, 'the unrelated extra must never substitute for the missing expected file');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    const codeFiles = ['test-results-small.xml', 'test-results-medium.xml', 'test-results-large-1.xml', 'test-results-large-2.xml'];
    // An unrelated extra file alongside all four expected ones: proves the
    // check only ever reads the named set and never lets an extra file
    // substitute for one of them.
    dir = seedReportDir([...codeFiles, EXTRA]);
    try {
      const out = { text: '', write(s) { this.text += s; } };
      assert.equal(requireTestReports.main(['--mode', 'code'], { cwd: dir, stdout: out }), 0, out.text);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    // #3563: test-results-medium.xml existing is all this check verifies —
    // it never reads WHAT the report says, so a medium report recording
    // real failures still passes here (the job's own non-required status,
    // not this command, is what keeps #3563 from gating). Each missing-one
    // scenario ALSO carries the unrelated extra file, proving it cannot
    // mask or substitute for the one genuinely missing file either.
    for (const missingOne of codeFiles) {
      dir = seedReportDir([...codeFiles.filter((f) => f !== missingOne), EXTRA]);
      try {
        const out = { text: '', write(s) { this.text += s; } };
        const code = requireTestReports.main(['--mode', 'code'], { cwd: dir, stdout: out });
        assert.equal(code, 1, `missing ${missingOne} must fail`);
        assert.match(out.text, new RegExp(`missing expected report file\\(s\\): ${missingOne.replace(/\./g, '\\.')}$`, 'm'),
          `the failure must name exactly the missing file (${missingOne}), not a generic message, and not be masked by the unrelated extra`);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }

    dir = seedReportDir([EXTRA]);
    try {
      const out = { text: '', write(s) { this.text += s; } };
      assert.equal(requireTestReports.main(['--mode', 'bogus'], { cwd: dir, stdout: out }), 1, 'a malformed mode must fail closed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('scans for conflict markers in precheck, and does it first (#882, #3488)', () => {
    // Markers reached main in a tracked governance file and sat there across
    // three sessions. The scan is the cheapest question CI can ask, so it
    // runs in `precheck`, which every tier shard depends on — a tree that is
    // syntactically corrupt makes every later answer suspect, and a fast red
    // is a clearer signal than four parallel slow ones.
    const src = workflowSource();
    assert.match(src, /node scripts\/conflict-marker-scan\.js/,
      'the conflict-marker scan must run in CI, or the detection gap is still open');
    assert.ok(jobBody(src, 'precheck').includes('scripts/conflict-marker-scan.js'), 'the scan must run inside precheck');
    for (const dependent of ['test-small', 'test-medium', 'test-large-1', 'test-large-2', 'test-records']) {
      assert.match(jobBody(src, dependent), /needs: precheck/,
        `${dependent} must depend on precheck, or it could run — and burn a runner — before the scan clears it`);
    }
  });

  it('guards the service-worker cache generation, with the history that needs (#625)', () => {
    // A guard nothing calls is a file. This one asks whether a cache-first
    // public/* asset changed relative to the merge base, so it needs BOTH sides
    // in the clone — the default depth-1 checkout leaves `merge-base` unable to
    // answer, and the script exits 1 rather than reporting a pass it cannot
    // support. The base is passed through the environment, never interpolated
    // into the shell line.
    const src = workflowSource();
    assert.match(src, /node scripts\/cache-bump-guard\.js --base "\$BASE_SHA"/,
      'the guard must run with a comparison base taken from the environment');
    assert.match(src, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/,
      'the base comes from the pull request GitHub resolved');
    // Scoped to the `test` job's OWN body (#3593): an unscoped match against
    // the whole file would pass even if THIS job's own checkout lacked
    // `fetch-depth: 0`, as long as some OTHER job's checkout happened to
    // carry it — exactly the blind spot that let `test-records` ship
    // without one.
    assert.match(jobBody(src, 'test'), /fetch-depth: 0/,
      'merge-base cannot answer in a depth-1 clone');
  });

  it('the cache guard runs in the job branch protection requires, which still depends on every other job and fails closed (#625, #3488)', () => {
    // Two properties, both of which decide whether the guard GATES or merely
    // reports. First, it must be a step of `test`: a job name is what branch
    // protection enumerates, `main` requires only `test`, and this repo's
    // standing habit is `gh pr merge --auto` — which waits for the required set
    // and merges past a red optional check. #3488 split the suite across six
    // other jobs, so `test` surviving as the ONE name protection requires
    // depends on it still depending on (and failing closed against) every
    // one of them — a guard living in an unreferenced job would announce the
    // miss into a run nobody blocks on, same as before the split.
    //
    // Second, `!cancelled()`: the suite's verdict and the guard's are
    // independent, so a failing suite must not withhold the second answer and
    // cost a whole round trip to learn it.
    const src = workflowSource();
    const testJob = jobBody(src, 'test');
    assert.ok(testJob.includes('scripts/cache-bump-guard.js'),
      'the guard must run inside the required `test` job, not a job of its own');
    assert.match(testJob, /needs: \[precheck, test-small, test-medium, test-large-1, test-large-2, test-records\]/,
      'test must depend on every job whose outcome the merge decision rests on');
    assert.match(testJob, /if: always\(\)/, 'test must still report when a dependency failed, not be skipped itself');
    // Named per dependency in the actual `if:` expression, not
    // `contains(needs.*.result, ...)`: that wildcard form has a known
    // GitHub Actions evaluation bug. Scoped to the `if:` block itself
    // (through `run:`), not the whole job body, so an explanatory comment
    // that names the avoided pattern for documentation cannot trip this.
    const ifBlock = testJob.slice(testJob.indexOf('if: >-'), testJob.indexOf('run: |'));
    assert.doesNotMatch(ifBlock, /needs\.\*\.result/,
      'the actual if: expression must not use the wildcard form — it has a known GitHub Actions evaluation bug');
    // test-medium deliberately excluded from the fail-closed check (#3563:
    // its tier has 31 pre-existing failures under full concurrency,
    // reproduced on a clean main with zero diff — not this change's
    // regression) while staying in `needs:` above, so its report still
    // reaches the download/audit step for visibility.
    for (const dep of ['precheck', 'test-small', 'test-large-1', 'test-large-2', 'test-records']) {
      assert.match(testJob, new RegExp(`needs\\.${dep}\\.result == 'failure'`),
        `test must fail closed when ${dep} failed — if: always() alone would let it report green regardless`);
      assert.match(testJob, new RegExp(`needs\\.${dep}\\.result == 'cancelled'`),
        `test must fail closed when ${dep} was cancelled too`);
    }
    assert.doesNotMatch(ifBlock, /needs\.test-medium\.result/,
      '#3563: test-medium must not gate the merge decision until its pre-existing concurrency failures are fixed');
    assert.match(src, /if: \$\{\{ !cancelled\(\) && github\.event_name == 'pull_request' \}\}/,
      'the guard reports even when the suite failed, and only where a base exists');
  });

  it('#3488 PRR-B: the fail-closed if: expression, evaluated (not text-matched) against real scenarios — a required shard\'s failure reaches the gate, test-medium\'s does not', () => {
    // Extracts every `needs.<job>.result == '<value>'` clause from the
    // actual if: text and builds the SAME OR-of-equalities the real
    // expression is, then evaluates it against mock `needs` objects —
    // proof of the expression's actual boolean semantics, not of which
    // substrings appear in its source.
    const src = workflowSource();
    const testJob = jobBody(src, 'test');
    const ifBlock = testJob.slice(testJob.indexOf('if: >-'), testJob.indexOf('run: |'));
    const clauses = [...ifBlock.matchAll(/needs\.([\w-]+)\.result == '(\w+)'/g)].map((m) => ({ job: m[1], value: m[2] }));
    assert.ok(clauses.length > 0, 'found no needs.<job>.result == \'<value>\' clauses to evaluate — extraction itself is broken');
    const evaluate = (needsMock) => clauses.some((c) => needsMock[c.job] && needsMock[c.job].result === c.value);

    const allGreen = {
      precheck: { result: 'success' }, 'test-small': { result: 'success' }, 'test-medium': { result: 'success' },
      'test-large-1': { result: 'success' }, 'test-large-2': { result: 'success' }, 'test-records': { result: 'skipped' }
    };
    assert.equal(evaluate(allGreen), false, 'nothing failed -> the gate must not self-fail');

    for (const dep of ['precheck', 'test-small', 'test-large-1', 'test-large-2', 'test-records']) {
      assert.equal(evaluate({ ...allGreen, [dep]: { result: 'failure' } }), true, `${dep} failing must reach the gate`);
      assert.equal(evaluate({ ...allGreen, [dep]: { result: 'cancelled' } }), true, `${dep} being cancelled must reach the gate too`);
    }

    // #3563: proven against the expression's real semantics, not merely the
    // absence of the string 'test-medium' from the if: text.
    assert.equal(evaluate({ ...allGreen, 'test-medium': { result: 'failure' } }), false,
      '#3563: test-medium failing alone must NOT reach the gate');
    assert.equal(evaluate({ ...allGreen, 'test-medium': { result: 'cancelled' } }), false,
      '#3563: test-medium being cancelled must NOT reach the gate either');
  });

  it('pins Node 22 (node:sqlite floor / production runtime)', () => {
    assert.match(workflowSource(), /node-version: 22/);
  });

  it('does not persist checkout credentials for any job (#1550)', () => {
    // This workflow runs an approved fork PR's own code once a maintainer
    // approves the run — a later step in that same untrusted run must not be
    // able to read a lingering git credential back out of the checkout and
    // use it against the repo.
    const src = workflowSource();
    const checkouts = src.match(/uses: actions\/checkout@\S+[\s\S]*?(?=\n {6}- (?:uses|name)|\n {4}\w|\n*$)/g) || [];
    assert.ok(checkouts.length > 0, 'no actions/checkout step found');
    for (const step of checkouts) {
      assert.match(step, /persist-credentials: false/,
        `every actions/checkout step must set persist-credentials: false, got:\n${step}`);
    }
  });

  it('bounds every job with an explicit timeout-minutes (#1550)', () => {
    // An approved fork PR run is untrusted code, not merely a build to wait
    // on — a wedged or deliberately stalling test must not occupy a runner
    // indefinitely. One job today (`test`), checked generically so a second
    // job added later cannot slip in unbounded.
    const src = workflowSource();
    const jobsBlock = src.slice(src.indexOf('\njobs:'));
    const jobNames = jobsBlock.match(/^  \w[\w-]*:$/gm) || [];
    assert.ok(jobNames.length > 0, 'no jobs found in the workflow');
    const jobBodies = jobsBlock.split(/^  \w[\w-]*:$/m).slice(1);
    assert.equal(jobBodies.length, jobNames.length);
    jobNames.forEach((name, i) => {
      assert.match(jobBodies[i], /^\s+timeout-minutes: \d+$/m,
        `job ${name.trim()} must declare an explicit timeout-minutes`);
    });
  });

  it('gives each tier shard room for its own share of the suite, and still bounds it (#3075, #3488)', () => {
    // At 20 minutes the OLD single job's cap cancelled healthy runs partway
    // through a suite that took 16-20 minutes serially (#3049, #3069 and two
    // release runs). #3488 sharded the suite specifically so no one job
    // needs anywhere near that again — each tier shard's own timeout is
    // generous relative to its OWN slice, not the old whole-suite figure,
    // while #1550's "a stalled run cannot hold a runner" still holds.
    const src = workflowSource();
    for (const [name, max] of [['test-small', 60], ['test-medium', 60], ['test-large-1', 60], ['test-large-2', 60]]) {
      const m = jobBody(src, name).match(/^\s+timeout-minutes: (\d+)$/m);
      assert.ok(m, `${name} declares a timeout-minutes`);
      const minutes = Number(m[1]);
      assert.ok(minutes < 35, `${name}'s timeout (${minutes}m) should be well under the old single-job 35m — that was the whole suite, this is one shard of it`);
      assert.ok(minutes <= max, `${name} stays bounded (#1550)`);
    }
  });

  it('README badge points at this workflow', () => {
    const readme = fs.readFileSync(README, 'utf8');
    assert.ok(
      readme.includes('actions/workflows/test.yml/badge.svg'),
      'README badge for the Tests workflow missing'
    );
  });
});

describe('CI workflow (.github/workflows/test.yml) -- #3597 workflow_call medium-tier exemption', () => {
  /**
   * Read the workflow file once per assertion set (same contract as the
   * sibling describe above; not shared across describes on purpose, since
   * each is independently readable).
   * @returns {string}
   */
  function workflowSource() {
    return fs.readFileSync(WORKFLOW, 'utf8');
  }

  /**
   * Same scoping contract as the sibling describe's own `jobBody` (by
   * design: this file deliberately keeps two copies rather than share one
   * across describes, the same way `test/helpers/ci-base-depth-scanner.js`
   * keeps its own copy rather than import this file's).
   * @param {string} src - workflowSource()
   * @param {string} name - Job key, e.g. 'test-medium'
   * @returns {string}
   */
  function jobBody(src, name) {
    const jobsBlock = src.slice(src.indexOf('\njobs:'));
    const start = jobsBlock.indexOf(`\n  ${name}:`);
    assert.ok(start !== -1, `job "${name}" not found`);
    const rest = jobsBlock.slice(start + 1);
    const next = rest.slice(1).search(/^  \w[\w-]*:$/m);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /**
   * `on.workflow_call`'s own body, scoped the same way `jobBody` scopes a
   * job — from its header through, but not including, the next top-level
   * `on.*` trigger key — so an assertion about its `inputs:` cannot
   * accidentally match `workflow_dispatch:` or any other trigger.
   * @param {string} src - workflowSource()
   * @returns {string}
   */
  function workflowCallBody(src) {
    const onBlock = src.slice(src.indexOf('\non:'), src.indexOf('\npermissions:'));
    const start = onBlock.indexOf('\n  workflow_call:');
    assert.ok(start !== -1, 'on.workflow_call missing');
    const rest = onBlock.slice(start + 1);
    const next = rest.slice(1).search(/^  \w[\w-]*:$/m);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /**
   * A named `workflow_call.inputs` entry's own body — from its `<name>:`
   * line (6-space indent) through, but not including, the next sibling
   * input at that SAME indent, or the end of the `inputs:` block. Its own
   * attributes (`type:`, `required:`, `default:`) live one level deeper,
   * at 8 spaces (confirmed exact against the real file). Scoping this
   * tightly — and pairing it with an EXACT `/^ {8}.../m` match, never a
   * loose `^\s+` one — is what lets an assertion distinguish "this input's
   * own attribute" from a sibling's identically-worded one, from one
   * misplaced at the same 6-space level as the key itself, and from one
   * nested deeper than 8 spaces (#3597 PRR-B HOLD / PRR-A N1).
   * @param {string} src - workflowSource(), or an adversarial fixture of
   *   the same on/workflow_call/inputs/permissions/jobs shape.
   * @param {string} name - Input key, e.g. 'allow-medium-failure'.
   * @returns {string}
   */
  function inputBody(src, name) {
    const callBlock = workflowCallBody(src);
    const inputsStart = callBlock.indexOf('\n    inputs:');
    assert.ok(inputsStart !== -1, 'workflow_call.inputs missing');
    const inputsBlock = callBlock.slice(inputsStart + 1);
    const nameStart = inputsBlock.indexOf(`\n      ${name}:`);
    assert.ok(nameStart !== -1, `input "${name}" not found`);
    const rest = inputsBlock.slice(nameStart + 1);
    const next = rest.slice(1).search(/^      \w[\w-]*:/m);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /**
   * A minimal `on.workflow_call.inputs`-shaped fixture, for exercising
   * `inputBody`'s own scoping in isolation from today's real YAML (#3597
   * adversarial controls) — same `on:` / `permissions:` / `jobs:` markers
   * `workflowCallBody`/`inputBody` require, nothing else real.
   * @param {string} inputsBody - Raw lines under `inputs:`, caller-indented.
   * @returns {string}
   */
  function fakeWorkflowCallSource(inputsBody) {
    return [
      'name: Fixture',
      '',
      'on:',
      '  workflow_call:',
      '    inputs:',
      inputsBody,
      '  workflow_dispatch:',
      '',
      'permissions:',
      '  contents: read',
      '',
      'jobs:',
      '  x:',
      '    runs-on: ubuntu-latest',
      ''
    ].join('\n');
  }

  it('allow-medium-failure directly owns exactly eight-space type: boolean / required: false / default: false — not a sibling\'s, not misplaced (#3597 PRR-B HOLD / PRR-A N1)', () => {
    const body = inputBody(workflowSource(), 'allow-medium-failure');
    assert.match(body, /^ {8}type: boolean *$/m);
    assert.match(body, /^ {8}required: false *$/m);
    assert.match(body, /^ {8}default: false *$/m);
  });

  it('a correctly shaped SIBLING input cannot satisfy allow-medium-failure\'s own missing attributes — and does satisfy itself when queried directly (#3597 adversarial fixture)', () => {
    const src = fakeWorkflowCallSource([
      '      allow-medium-failure:',
      '        description: deliberately missing type/required/default',
      '      other-flag:',
      '        type: boolean',
      '        required: false',
      '        default: false'
    ].join('\n'));
    const target = inputBody(src, 'allow-medium-failure');
    assert.doesNotMatch(target, /type: boolean/);
    assert.doesNotMatch(target, /required: false/);
    assert.doesNotMatch(target, /default: false/);
    // Positive control: the sibling itself, correctly shaped, still passes
    // when queried by its own name — proves the scoping works at all, not
    // just that it refuses the malformed target.
    const sibling = inputBody(src, 'other-flag');
    assert.match(sibling, /^ {8}type: boolean *$/m);
    assert.match(sibling, /^ {8}required: false *$/m);
    assert.match(sibling, /^ {8}default: false *$/m);
  });

  it('attributes misplaced at the SAME six-space level as the key itself (not nested under it) cannot satisfy it (#3597 adversarial fixture)', () => {
    const src = fakeWorkflowCallSource([
      '      allow-medium-failure:',
      '      type: boolean',
      '      required: false',
      '      default: false'
    ].join('\n'));
    const body = inputBody(src, 'allow-medium-failure');
    assert.doesNotMatch(body, /^ {8}type: boolean/m);
    assert.doesNotMatch(body, /^ {8}required: false/m);
    assert.doesNotMatch(body, /^ {8}default: false/m);
  });

  it('attributes nested DEEPER than eight spaces cannot satisfy the exact eight-space ownership check (#3597 adversarial fixture)', () => {
    const src = fakeWorkflowCallSource([
      '      allow-medium-failure:',
      '        unexpected-wrapper:',
      '          type: boolean',
      '          required: false',
      '          default: false'
    ].join('\n'));
    const body = inputBody(src, 'allow-medium-failure');
    assert.doesNotMatch(body, /^ {8}type: boolean/m);
    assert.doesNotMatch(body, /^ {8}required: false/m);
    assert.doesNotMatch(body, /^ {8}default: false/m);
  });

  it('continue-on-error appears exactly once across every job, and only on test-medium\'s "Run the medium tier" step', () => {
    const src = workflowSource();
    const jobsBlock = src.slice(src.indexOf('\njobs:'));
    const all = [...jobsBlock.matchAll(/^\s*continue-on-error:.*$/gm)];
    assert.equal(all.length, 1, `expected exactly one continue-on-error workflow-wide, found ${all.length}`);
    assert.match(all[0][0], /\$\{\{\s*inputs\.allow-medium-failure\s*==\s*true\s*\}\}/);

    const medium = jobBody(src, 'test-medium');
    const stepStart = medium.indexOf('- name: Run the medium tier');
    assert.ok(stepStart !== -1, 'test-medium has no "Run the medium tier" step');
    const nextStep = medium.indexOf('\n      - ', stepStart + 1);
    const stepBody = nextStep === -1 ? medium.slice(stepStart) : medium.slice(stepStart, nextStep);
    assert.match(stepBody, /continue-on-error:/, 'continue-on-error must sit on the "Run the medium tier" step itself');

    // Negative check: no OTHER job carries it, including test-medium's own
    // other two steps (checkout, setup-node) and "Upload test results".
    for (const name of ['precheck', 'test-small', 'test-large-1', 'test-large-2', 'test-records', 'test']) {
      assert.doesNotMatch(jobBody(src, name), /continue-on-error:/, `job "${name}" must not carry continue-on-error`);
    }
    const beforeStep = medium.slice(0, stepStart);
    assert.doesNotMatch(beforeStep, /continue-on-error:/, 'checkout/setup-node steps must not carry continue-on-error');
  });

  it('the medium tier still runs its real command and still uploads its results unconditionally', () => {
    const medium = jobBody(workflowSource(), 'test-medium');
    assert.match(medium, /run: node scripts\/test-stage\.js 4 --exclude-soak --junit test-results-medium\.xml --spec stdout/,
      'test-medium must still run the real medium-tier command, unmodified');
    assert.match(medium, /- name: Upload test results\s*\n\s+if: always\(\)/,
      'test-medium must still upload test-results-medium.xml unconditionally, regardless of continue-on-error');
  });

  it('the aggregate test job still validates every shard\'s report, including the medium artifact (#3488 PRR-B coverage, explicitly re-checked for #3597)', () => {
    // continue-on-error touches only test-medium's own step; this job
    // (test.yml's "test", downstream of every shard) must still download
    // every test-results-* artifact (medium's included), still run
    // require-test-reports.js, and still run test-skip-audit.js over
    // test-results-*.xml. Checked explicitly here rather than trusted
    // implicitly from the sibling describe's own pre-existing coverage.
    const testJob = jobBody(workflowSource(), 'test');
    assert.match(testJob, /pattern: test-results-\*/, 'the download step must still glob every shard, medium included');
    assert.match(testJob, /run: node scripts\/require-test-reports\.js --mode "\$REPORT_MODE"/,
      'require-test-reports.js must still run and still see the medium report via its named expected set');
    assert.match(testJob, /run: node scripts\/test-skip-audit\.js test-results-\*\.xml/,
      'test-skip-audit.js must still run over every shard\'s report, medium included');
  });
});
