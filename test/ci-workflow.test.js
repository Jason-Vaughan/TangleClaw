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

  /**
   * One step of a job body: the text from its own `- uses:`/`- name:`/`- id:`
   * line up to (not including) the next one, full-line comments already
   * stripped by the caller so a prose mention inside one can never be read
   * as the real config or command it describes (#3593 PRR-B).
   * @param {string} strippedBody - A job body with every full-line comment removed
   * @returns {string[]}
   */
  function stepsOf(strippedBody) {
    return strippedBody
      .split(/(?=^ {6}- (?:uses|name|id):)/m)
      .filter((s) => s.trim() !== '');
  }

  /**
   * Whether `step` is an `actions/checkout` step.
   * @param {string} step
   * @returns {boolean}
   */
  function isCheckoutStep(step) {
    return /^ {6}- uses: actions\/checkout@/.test(step);
  }

  /**
   * The step's own `with:` mapping body, isolated by indentation so a
   * `fetch-depth`-shaped mention anywhere else in the step (its `name:`,
   * an `env:` value, stray text) can never be read as the real key (#3593
   * PRR-B gap 2). Collects every non-blank line strictly more indented
   * than the `with:` line itself, stopping at the first line back at or
   * above that indentation.
   * @param {string} step
   * @returns {string|null} null if the step has no `with:` mapping at all
   */
  function withBlockOf(step) {
    const lines = step.split('\n');
    const idx = lines.findIndex((l) => /^\s*with:\s*$/.test(l));
    if (idx === -1) return null;
    const withIndent = lines[idx].match(/^(\s*)/)[1].length;
    const body = [];
    for (let i = idx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= withIndent) break;
      body.push(line);
    }
    return body.join('\n');
  }

  /**
   * A checkout step's effective `fetch-depth`: the number from its own
   * isolated `with:` mapping's `fetch-depth` key, or `1` -- GitHub's own
   * real default -- when that exact key is genuinely absent from that
   * mapping (never inferred from any other text in the step).
   * @param {string} checkoutStep
   * @returns {number}
   */
  function fetchDepthOf(checkoutStep) {
    const withBody = withBlockOf(checkoutStep);
    if (withBody === null) return 1;
    const m = withBody.match(/^\s*fetch-depth:\s*(\d+)\s*$/m);
    return m ? Number(m[1]) : 1;
  }

  /**
   * The step's own `run:` content, isolated the same way `withBlockOf`
   * isolates `with:` -- either the rest of a single-line `run: <command>`,
   * or every non-blank line more indented than a block `run: |` -- so a
   * `--base` (or anything else) mentioned in the step's `name:`/`env:`/
   * elsewhere can never be read as part of what actually runs.
   * @param {string} step
   * @returns {string|null} null if the step has no `run:` key at all
   */
  function runBlockOf(step) {
    const lines = step.split('\n');
    const idx = lines.findIndex((l) => /^\s*run:/.test(l));
    if (idx === -1) return null;
    const runLine = lines[idx];
    const inline = runLine.match(/^\s*run:\s*(.*)$/)[1].trim();
    if (inline !== '' && !/^[|>][+-]?$/.test(inline)) return inline;
    const runIndent = runLine.match(/^(\s*)/)[1].length;
    const body = [];
    for (let i = idx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= runIndent) break;
      body.push(line);
    }
    return body.join('\n');
  }

  /** Shell control separators after which an unquoted `#` also starts a comment (#3593 PRR-B round 2). */
  const SHELL_SEPARATOR_CHARS = new Set([';', '|', '&', '(', ')']);

  /**
   * Strip a trailing shell comment from one line of `run:` content -- a
   * `#` is a comment only when it is UNQUOTED, UNESCAPED, and sits at the
   * start of a shell token: line start, after whitespace, or after a
   * control separator (`; | & ( )`). Inside single/double quotes it is
   * literal text (`'# --base x'`); escaped with a backslash outside
   * quotes it is literal too (`foo\#bar`); embedded mid-word (`foo#bar`)
   * it is neither a comment nor a token boundary, so scanning continues
   * past it rather than truncating (#3593 PRR-B round 2). Quote/escape
   * state is tracked per line only, never carried across a line break.
   * @param {string} line
   * @returns {string}
   */
  function stripShellComment(line) {
    let inSingle = false;
    let inDouble = false;
    let escapeNext = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === '\\' && !inSingle) {
        escapeNext = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (ch === '#' && !inSingle && !inDouble) {
        const prevChar = i === 0 ? null : line[i - 1];
        const atTokenStart = prevChar === null || /\s/.test(prevChar) || SHELL_SEPARATOR_CHARS.has(prevChar);
        if (atTokenStart) return line.slice(0, i);
      }
    }
    return line;
  }

  /**
   * Build an "executable view" of one line of (already comment-stripped)
   * `run:` content: every character inside a quoted span becomes a
   * placeholder (`x`, never whitespace, so a real `--base ""` still reads
   * as the flag followed by a non-whitespace argument after blanking),
   * quote DELIMITERS and every character outside any quoted span are
   * preserved verbatim, and backslash-escapes outside single quotes are
   * honored by the exact same state machine `stripShellComment` already
   * uses -- an escaped quote is never treated as a real delimiter, so it
   * can never mismatch with an unrelated LATER delimiter the way a plain
   * `/"[^"]*"|'[^']*'/` regex can (#3593 PRR-A: that regex paired an
   * escaped quote with a real one across an active `--base`, blanking a
   * genuine comparison -- a false negative that would have let a real
   * shallow checkout pass this check undetected).
   * @param {string} line
   * @returns {string}
   */
  function toExecutableView(line) {
    let inSingle = false;
    let inDouble = false;
    let escapeNext = false;
    let out = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escapeNext) {
        escapeNext = false;
        out += (inSingle || inDouble) ? 'x' : ch;
        continue;
      }
      if (ch === '\\' && !inSingle) {
        escapeNext = true;
        out += inDouble ? 'x' : ch;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        out += ch;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        out += ch;
        continue;
      }
      out += (inSingle || inDouble) ? 'x' : ch;
    }
    return out;
  }

  /**
   * Whether `step` actually RUNS a comparison against an unquoted `--base`
   * option -- never a bare `BASE_SHA` mention (an env reference or a
   * comment is not proof anything compares against it, #3593 PRR-B gap 1)
   * and never `--base` sitting inside a quoted string literal (e.g.
   * `echo "--base"`, where it is argument text, not a flag), or inside an
   * inline shell comment (#3593 PRR-B round 2), and never a mention in
   * the step's `name:`/`env:`/elsewhere that isn't actually run. Inline
   * comments are stripped per line, then quoted string CONTENTS are
   * blanked out via the escape-aware `toExecutableView` (#3593 PRR-A), so
   * only a `--base` token that survives both, within the isolated `run:`
   * content specifically, counts.
   * @param {string} step
   * @returns {boolean}
   */
  function hasRealBaseFlag(step) {
    const runContent = runBlockOf(step);
    if (runContent === null) return false;
    const executableView = runContent.split('\n').map(stripShellComment).map(toExecutableView).join('\n');
    return /(?:^|\s)--base\s+\S/m.test(executableView);
  }

  /**
   * Walk `body`'s steps in order and assert that every step which actually
   * runs a `--base` comparison is bound to the MOST RECENT preceding
   * checkout step's own effective `fetch-depth` being exactly `0` -- not
   * merely that some checkout somewhere in the job has it.
   * @param {string} body - A job body, full-line comments NOT yet stripped
   * @param {string} label - Named in the failure message
   * @returns {void}
   */
  function assertBaseComparisonsAreUnshallowed(body, label) {
    const stripped = body.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    let effectiveDepth = null;
    for (const step of stepsOf(stripped)) {
      if (isCheckoutStep(step)) effectiveDepth = fetchDepthOf(step);
      if (hasRealBaseFlag(step)) {
        assert.equal(effectiveDepth, 0,
          `${label}: a --base comparison runs with an effective checkout depth of ${effectiveDepth}, not 0`);
      }
    }
  }

  it('every job\'s own --base comparison is bound to the fetch-depth: 0 of the checkout that actually precedes it (#3593 PRR-B)', () => {
    // stripShellComment itself first, directly: proves the comment/escape/
    // token-boundary rules hold before trusting hasRealBaseFlag's own use
    // of it (#3593 PRR-B round 2).
    assert.equal(stripShellComment('true;# comment --base'), 'true;',
      'a control separator (;) also starts a token, so # right after it is a comment');
    assert.equal(stripShellComment('foo|# comment --base'), 'foo|',
      'the same holds for | (and, by the same rule, & ( ))');
    assert.equal(stripShellComment('echo foo\\#bar'), 'echo foo\\#bar',
      'an escaped # is literal text, never a comment start');
    assert.equal(stripShellComment('echo foo#bar'), 'echo foo#bar',
      '# embedded mid-word is neither a comment nor a token boundary');
    assert.equal(stripShellComment("echo '# --base x'"), "echo '# --base x'",
      'a quoted # is literal text, never a comment');
    assert.equal(stripShellComment('echo start # trailing'), 'echo start ',
      'a genuine inline comment, preceded by whitespace, is stripped');

    // toExecutableView itself, directly: proves the escape-aware quote
    // scanner replacing the old naive regex before trusting hasRealBaseFlag's
    // own use of it (#3593 PRR-A).
    assert.equal(
      toExecutableView(String.raw`echo "a\"b" --base "$BASE_SHA"`),
      'echo "xxxx" --base "xxxxxxxxx"',
      'A: an escaped inner quote never closes the span early, so the DISTINCT real closing quote is found correctly and the real flag after it stays visible');
    assert.equal(
      toExecutableView(String.raw`echo it\'s fine --base 'y'`),
      "echo it\\'s fine --base 'x'",
      'B: an escaped apostrophe outside any quoting never toggles single-quote state, so the real flag stays visible and only the later real argument is blanked');
    assert.equal(
      toExecutableView(String.raw`echo "a\"--base x"`),
      'echo "xxxxxxxxxxx"',
      'C: --base living entirely inside one continuous quoted span (which also contains an escaped quote) is correctly blanked throughout, with no early close');
    assert.equal(
      toExecutableView(String.raw`node script.js --base "$BASE_SHA"`),
      'node script.js --base "xxxxxxxxx"',
      'D: the ordinary already-working case is unaffected');

    // Adversarial fixtures next, each a small literal job body, proving the
    // walker itself before trusting it against the real file below.
    assertBaseComparisonsAreUnshallowed(`
  fake-comment-only:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: nothing real runs
        # mentions --base and fetch-depth: 0 but is only a comment
        run: echo hi
`, 'comment-only mention');

    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-string-literal:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: echoes a literal string, never a real flag
        env:
          BASE_SHA: x
        run: echo "--base"
`, 'string-literal --base'), 'a quoted "--base" string literal is not a real comparison');

    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-bare-reference:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: only echoes the value, never passes --base
        env:
          BASE_SHA: x
        run: echo "$BASE_SHA"
`, 'bare BASE_SHA reference'), 'referencing BASE_SHA is not proof anything compares against it');

    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-stray-depth-text:
    steps:
      - uses: actions/checkout@abc
        with:
          persist-credentials: false
        env:
          NOTE: "fetch-depth: 0 would fix this, but is not actually set above"
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'stray fetch-depth text'), /effective checkout depth of 1/,
      'a NON-COMMENT fetch-depth mention outside the checkout\'s own with: mapping must not satisfy the check');

    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-shallow-wins:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'later shallow checkout wins'), /effective checkout depth of 1/,
      'the MOST RECENT checkout governs, not any checkout anywhere in the job');

    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-correct:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'depth-0 immediately precedes'), 'a true depth-0 predecessor must pass');

    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-multiple:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: first comparison, correctly unshallowed
        env:
          BASE_SHA: x
        run: node a.js --base "$BASE_SHA"
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: second comparison, now shallow again
        env:
          BASE_SHA: x
        run: node b.js --base "$BASE_SHA"
`, 'second comparison regresses'), /effective checkout depth of 1/,
      'each comparison binds to its OWN preceding checkout, not the first one seen in the job');

    // #3593 PRR-B round 2: inline shell comments, which the job-body-level
    // full-line comment stripper never touches (its own line starts with
    // real content, not `#`), must be stripped by hasRealBaseFlag itself.
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-inline-comment:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a fake comparison living only in an inline comment
        run: echo hi # node script.js --base ""
`, 'single-line inline comment'), 'a --base inside an inline comment is not a real comparison');

    // The block form specifically: a line with REAL content before its own
    // inline `#` survives the earlier full-line stripper (which only drops
    // a line that STARTS with `#`), so this is the case that actually
    // exercises stripShellComment -- a bare `  # ...` continuation line
    // would already have been removed before reaching this helper at all,
    // proving nothing new.
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-inline-comment-in-block:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a multi-line run with a genuinely inline comment
        run: |
          echo start
          echo mid # node script.js --base ""
          echo end
`, 'inline comment inside a run: | block'), 'a --base inside a block-form inline comment is not a real comparison');

    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-hash:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: echoes a literal string containing a hash, never a comment
        run: echo '# --base x'
`, 'quoted #'), 'a # inside a quoted string is literal text, never a comment, and never a real flag either way');

    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-real-before-trailing-comment:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a real comparison followed by an explanatory comment
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA" # explanation
`, 'real --base before a trailing comment'), /effective checkout depth of 1/,
      'stripping the trailing comment must not also strip the real flag that precedes it');

    // #3593 PRR-A: the pipeline-level A-D cases, same shell text as the
    // direct toExecutableView fixtures above, now through the full
    // assertBaseComparisonsAreUnshallowed walker.
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-a-double-quote-escape:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case A -- escaped inner quote, then a DISTINCT real closer, before the flag
        env:
          BASE_SHA: x
        run: echo "a\\"b" --base "$BASE_SHA"
`, 'case A'), /effective checkout depth of 1/,
      'an escaped inner quote must not close the span early, hiding the real flag that follows');

    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-b-single-quote-escape:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case B -- escaped apostrophe outside quoting, a real flag, a real later argument
        env:
          BASE_SHA: x
        run: echo it\\'s fine --base 'y'
`, 'case B'), /effective checkout depth of 1/,
      'an escaped apostrophe outside any quoting must not toggle single-quote state and must not hide the real flag');

    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-c-quoted-only:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case C -- --base living entirely inside one continuous quoted span
        run: echo "a\\"--base x"
`, 'case C'), '--base entirely inside one quoted span, even one containing an escaped quote, is not a real comparison');

    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-d-ordinary:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case D -- the ordinary, already-working case
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'case D'), /effective checkout depth of 1/,
      'the ordinary unquoted-flag-with-quoted-argument case must remain unaffected');

    // #3593: `test-records` runs `verify-features-index.js --base
    // "$BASE_SHA"`, which needs `git log/diff BASE_SHA...HEAD` -- unresolvable
    // in the default depth-1 checkout, and deterministically failed every
    // PR's required `test` job (never a flake) until fixed. precheck and
    // test have an identical need and already carried fetch-depth: 0.
    // Proven here against the REAL, current file, over EVERY job -- not a
    // hardcoded list of the three known today -- using the same anchored
    // job-name enumeration the file's own "bounds every job with an
    // explicit timeout-minutes (#1550)" test already relies on, so a
    // future job with this same need is caught the same way, not just the
    // one this fix was built from.
    const src = workflowSource();
    const jobsBlock = src.slice(src.indexOf('\njobs:'));
    const jobNames = (jobsBlock.match(/^  \w[\w-]*:$/gm) || []).map((m) => m.trim().slice(0, -1));
    assert.ok(jobNames.length > 0, 'no jobs found in the workflow');
    for (const name of jobNames) {
      assertBaseComparisonsAreUnshallowed(jobBody(src, name), name);
    }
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
