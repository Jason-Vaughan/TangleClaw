'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const evidence = require('../scripts/ci-evidence');
const { initRepo, cloneRepo } = require('./_temp-repo');

const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const BASE_TIP = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const REPO = 'Jason-Vaughan/TangleClaw';
const REF = 'refs/heads/feat/x';
const UPSTREAM_REF = 'refs/remotes/origin/feat/x';
const NOW = '2026-10-12T13:00:00.000Z';

const LEDGER = JSON.stringify({
  entries: [
    { id: 'pty', match: '^watcher > reads the real ps output$', why: 'linux runner', runsWhere: 'macOS', requires: ['platform:darwin'] },
    { id: 'flags', match: '^launch flags > .*$', why: 'no engine CLI', runsWhere: 'a host with one', requires: ['engine-cli:each'] }
  ]
});

/** CI's reading of a green `test` check that is a workflow's own job. */
const GREEN = Object.freeze({
  status: 'concluded', conclusion: 'success', runId: '114790000001', completedAt: '2026-10-12T12:10:00.000Z',
  app: 'github-actions', workflowRunId: '38245150001'
});

/** The job GitHub answers for that check run. */
const JOB = Object.freeze({ id: 114790000001, run_id: 38245150001, head_sha: HEAD, workflow_name: 'Tests' });

/** The workflow run GitHub answers for that job: a pull request's run, of HEAD into main. */
const RUN = Object.freeze({
  id: 38245150001, event: 'pull_request', head_sha: HEAD, pull_requests: [{ head_sha: HEAD, base_ref: 'main' }]
});

/**
 * A green complement verdict over the two entries of `LEDGER`, as `runComplement` returns one.
 *
 * @returns {object}
 */
function greenRun() {
  return {
    ok: true,
    problems: [],
    stopped: null,
    junitPath: '/tmp/complement.xml',
    strayFailures: [],
    entries: [{ id: 'pty', requires: ['platform:darwin'] }, { id: 'flags', requires: ['engine-cli:each'] }],
    host: new Map([
      ['platform:darwin', true],
      ['engine-cli:each', new Map([['claude', { installed: true, declaresFlags: true }], ['codex', { installed: false, declaresFlags: true }]])]
    ]),
    results: [
      { id: 'pty', verdict: 'passed', ok: true, ran: true, detail: '1 test' },
      { id: 'flags', verdict: 'passed', ok: true, ran: true, detail: '3 tests' }
    ]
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
 * Run the command against a temporary ledger and evidence folder, every seam faked.
 *
 * @param {import('node:test').TestContext} t - The test, for cleanup
 * @param {object} [opts]
 * @param {string[]} [opts.argv] - Arguments
 * @param {Object<string, object|function>} [opts.git] - Overrides for the git seam
 * @param {object} [opts.check] - What `readCheck` answers
 * @param {object} [opts.job] - What `readJob` answers
 * @param {object} [opts.workflowRun] - What `readRun` answers
 * @param {object} [opts.baseTip] - What `readBaseTip` answers
 * @param {function(object, string): object} [opts.complement] - The complement seam; handed its io and the folder
 * @param {string|null} [opts.ledger] - The ledger's text, or null for no file
 * @param {string} [opts.existing] - Bytes already at the evidence file's path
 * @returns {Promise<{code: number, out: string, file: string, dir: string, ledgerPath: string, seen: object, gitCalls: string[]}>}
 */
async function run(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ci-evidence-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, 'skip-ledger.json');
  const ledger = opts.ledger === undefined ? LEDGER : opts.ledger;
  if (ledger !== null) fs.writeFileSync(ledgerPath, ledger);
  const evidenceDir = path.join(dir, 'lane-evidence');
  const file = path.join(evidenceDir, `ci-${HEAD}.json`);
  if (opts.existing !== undefined) {
    fs.mkdirSync(evidenceDir);
    fs.writeFileSync(file, opts.existing);
  }
  const { git, calls: gitCalls } = fakeGit(opts.git);
  const seen = { check: [], job: [], workflowRun: [], baseTip: [], complement: [] };
  let out = '';
  const code = await evidence.main(opts.argv || [], {
    stdout: { write: (s) => { out += s; } },
    git,
    ledgerPath,
    evidenceDir,
    now: () => new Date(NOW),
    readCheck: async (...args) => { seen.check.push(args); return opts.check || GREEN; },
    readJob: async (...args) => { seen.job.push(args); return opts.job || { ok: true, value: JOB }; },
    readRun: async (...args) => { seen.workflowRun.push(args); return opts.workflowRun || { ok: true, value: RUN }; },
    readBaseTip: async (...args) => { seen.baseTip.push(args); return opts.baseTip || { ok: true, value: { name: args[1], sha: BASE_TIP } }; },
    runComplement: (io) => { seen.complement.push(io); return (opts.complement || greenRun)(io, dir); }
  });
  return { code, out, file, dir, ledgerPath, seen, gitCalls };
}

/**
 * Assert a run refused: exit 1, the fact named, and no file.
 *
 * @param {Awaited<ReturnType<typeof run>>} r - The run
 * @param {RegExp} fact - What the refusal must say
 */
function assertRefused(r, fact) {
  assert.equal(r.code, 1);
  assert.match(r.out, /^REFUSED: /m);
  assert.match(r.out, fact);
  assert.match(r.out, /no evidence was written\n$/);
  assert.equal(fs.existsSync(r.file), false, 'a refusal must write no file');
}

describe('ci-evidence — the file a green run writes', () => {
  it('writes every field, each with the value this run read', async (t) => {
    const r = await run(t);
    assert.equal(r.code, 0, r.out);
    const written = JSON.parse(fs.readFileSync(r.file, 'utf8'));
    assert.deepEqual(written, {
      repository: REPO,
      check: {
        name: 'test', runId: '114790000001', workflowRunId: '38245150001', app: 'github-actions',
        conclusion: 'success', completedAt: '2026-10-12T12:10:00.000Z', workflowName: 'Tests', event: 'pull_request'
      },
      head: HEAD,
      tree: TREE,
      base: { branch: 'main', tip: BASE_TIP },
      ledger: {
        path: path.relative(path.join(__dirname, '..'), r.ledgerPath),
        sha256: crypto.createHash('sha256').update(LEDGER).digest('hex')
      },
      complement: {
        ok: true,
        entriesRan: 2,
        entriesTotal: 2,
        entries: [
          { id: 'pty', verdict: 'passed', detail: '1 test', requires: { 'platform:darwin': true } },
          { id: 'flags', verdict: 'passed', detail: '3 tests', requires: { 'engine-cli:each': { claude: true, codex: false } } }
        ]
      },
      readAt: NOW
    });
  });

  it('asks GitHub about exactly HEAD in the remote\'s repository, and for the job that is the check run', async (t) => {
    const r = await run(t);
    assert.deepEqual(r.seen.check, [[REPO, HEAD, 'test']]);
    assert.deepEqual(r.seen.job, [[REPO, '114790000001']]);
    assert.deepEqual(r.seen.workflowRun, [[REPO, '38245150001']]);
    assert.deepEqual(r.seen.baseTip, [[REPO, 'main']]);
  });

  it('runs the complement itself, once, on the same ledger, and hands it nothing else', async (t) => {
    const r = await run(t);
    assert.deepEqual(r.seen.complement, [{ ledgerPath: r.ledgerPath }]);
  });

  it('reads the tree again after the complement ran', async (t) => {
    const r = await run(t);
    assert.equal(r.gitCalls.filter((c) => c === 'status --porcelain --untracked-files=all').length, 2);
    assert.equal(r.gitCalls.filter((c) => c === 'rev-parse --verify HEAD^{tree}').length, 2);
  });

  it('says where the file is, that no gate reads it, and which command the lane rules ask for', async (t) => {
    const r = await run(t);
    assert.match(r.out, new RegExp(`^CI evidence written: ${r.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.match(r.out, /the complement is green: 2 of 2 ledger entries ran here/);
    assert.match(r.out, /no gate reads it\. The lane rules ask for scripts\/suite-evidence\.js with TANGLECLAW_SUITE_EVIDENCE=ci, which reads the same facts itself/);
  });

  it('records an entry that was not expected here with the measurement that says why', async (t) => {
    const r = await run(t, {
      complement: () => {
        const v = greenRun();
        v.host.set('platform:darwin', false);
        v.results[0] = { id: 'pty', verdict: 'not-expected', ok: true, ran: false, detail: 'platform:darwin is false' };
        return v;
      }
    });
    assert.equal(r.code, 0, r.out);
    const { complement } = JSON.parse(fs.readFileSync(r.file, 'utf8'));
    assert.equal(complement.entriesRan, 1);
    assert.equal(complement.entriesTotal, 2);
    assert.deepEqual(complement.entries[0], {
      id: 'pty', verdict: 'not-expected', detail: 'platform:darwin is false', requires: { 'platform:darwin': false }
    });
  });

  it('accepts a push run of HEAD, which merged nothing, and records the event', async (t) => {
    const r = await run(t, { workflowRun: { ok: true, value: { ...RUN, event: 'push', pull_requests: [] } } });
    assert.equal(r.code, 0, r.out);
    assert.equal(JSON.parse(fs.readFileSync(r.file, 'utf8')).check.event, 'push');
    assert.equal(r.gitCalls.includes(`merge-base --is-ancestor ${BASE_TIP} ${HEAD}`), true, 'the base tip is still held inside HEAD');
  });

  it('accepts a pull request\'s run that names several pull requests when one is of HEAD into the base', async (t) => {
    const prs = [{ head_sha: OTHER, base_ref: 'main' }, { head_sha: HEAD, base_ref: 'v5-baseline' }, { head_sha: HEAD, base_ref: 'main' }];
    const r = await run(t, { workflowRun: { ok: true, value: { ...RUN, pull_requests: prs } } });
    assert.equal(r.code, 0, r.out);
  });

  it('binds to the base named with --base, and reads that branch\'s tip', async (t) => {
    const r = await run(t, {
      argv: ['--base', 'release/5.33'],
      workflowRun: { ok: true, value: { ...RUN, pull_requests: [{ head_sha: HEAD, base_ref: 'release/5.33' }] } }
    });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.seen.baseTip, [[REPO, 'release/5.33']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(r.file, 'utf8')).base, { branch: 'release/5.33', tip: BASE_TIP });
    assert.equal(r.gitCalls.includes('symbolic-ref --short -q refs/remotes/origin/HEAD'), false);
  });

  it('reads the repository from each spelling of a GitHub remote', () => {
    for (const url of [
      `https://github.com/${REPO}.git`, `https://github.com/${REPO}`, `https://x-access-token:secret@github.com/${REPO}.git`,
      `git@github.com:${REPO}.git`, `ssh://git@github.com/${REPO}.git`
    ]) {
      const { git } = fakeGit({ 'remote get-url origin': { status: 0, stdout: `${url}\n` } });
      assert.equal(evidence.readRepository(git, 'origin'), REPO, url);
    }
  });
});

describe('ci-evidence — each refusal alone writes no file and names its fact', () => {
  it('the working tree is not clean', async (t) => {
    const r = await run(t, { git: { 'status --porcelain --untracked-files=all': { status: 0, stdout: '?? scratch.txt\n' } } });
    assertRefused(r, /the working tree is not clean/);
    assert.deepEqual(r.seen.check, [], 'GitHub is not asked about a tree that is not clean');
    assert.deepEqual(r.seen.complement, []);
  });

  it('git cannot read the working tree', async (t) => {
    assertRefused(await run(t, { git: { 'status --porcelain --untracked-files=all': { status: null, stdout: '' } } }),
      /git could not read the working tree/);
  });

  it('HEAD is not a commit', async (t) => {
    assertRefused(await run(t, { git: { 'rev-parse --verify HEAD^{commit}': { status: 128, stdout: '' } } }), /HEAD is not a commit/);
  });

  it('HEAD is detached, so it has no upstream', async (t) => {
    assertRefused(await run(t, { git: { 'symbolic-ref -q HEAD': { status: 1, stdout: '' } } }), /HEAD is not on a branch/);
  });

  it('the branch was never pushed', async (t) => {
    assertRefused(await run(t, { git: { [`for-each-ref --format=%(upstream:remotename) ${REF}`]: { status: 0, stdout: '\n' } } }),
      /no upstream on a remote: push it first/);
  });

  it('the branch tracks a local branch', async (t) => {
    assertRefused(await run(t, { git: { [`for-each-ref --format=%(upstream:remotename) ${REF}`]: { status: 0, stdout: '.\n' } } }),
      /tracks a local branch/);
  });

  it('the remote cannot be fetched', async (t) => {
    const r = await run(t, { git: { 'fetch --quiet origin': { status: 128, stdout: '' } } });
    assertRefused(r, /could not fetch origin/);
    assert.deepEqual(r.seen.check, []);
  });

  it('HEAD is not pushed: the upstream is another commit', async (t) => {
    const r = await run(t, { git: { [`rev-parse --verify ${UPSTREAM_REF}^{commit}`]: { status: 0, stdout: `${OTHER}\n` } } });
    assertRefused(r, new RegExp(`HEAD is not on the remote: the branch's upstream is ${OTHER} and HEAD is ${HEAD}`));
    assert.deepEqual(r.seen.check, []);
  });

  it('the remote\'s URL is unreadable', async (t) => {
    assertRefused(await run(t, { git: { 'remote get-url origin': { status: 2, stdout: '' } } }), /could not read the URL of the remote origin/);
  });

  it('the remote is not a GitHub repository, and its URL is not printed', async (t) => {
    const r = await run(t, { git: { 'remote get-url origin': { status: 0, stdout: 'https://user:hunter2@example.com/a/b.git\n' } } });
    assertRefused(r, /does not name a GitHub repository/);
    assert.doesNotMatch(r.out, /hunter2|example\.com/);
  });

  it('the check is unavailable', async (t) => {
    const r = await run(t, { check: { status: 'unavailable', reason: 'gh api timed out' } });
    assertRefused(r, /could not be read: gh api timed out/);
    assert.deepEqual(r.seen.complement, [], 'the complement is not run for a check that was not read');
  });

  it('the check is not found', async (t) => {
    assertRefused(await run(t, { check: { status: 'not-found' } }), /does not exist: CI has not run on this commit/);
  });

  it('the check is still running', async (t) => {
    assertRefused(await run(t, { check: { status: 'running', runId: '1', app: 'github-actions' } }), /has not finished/);
  });

  it('the check concluded, but not with success', async (t) => {
    for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out']) {
      assertRefused(await run(t, { check: { ...GREEN, conclusion } }), new RegExp(`concluded ${conclusion}, not success`));
    }
  });

  it('a check of the same name made by another app', async (t) => {
    const r = await run(t, { check: { ...GREEN, app: 'some-bot', workflowRunId: undefined } });
    assertRefused(r, /made by the app some-bot, not by github-actions/);
    assert.deepEqual(r.seen.job, []);
  });

  it('a reading without its run id, its app or its completion time', async (t) => {
    for (const missing of ['runId', 'app', 'completedAt']) {
      const check = { ...GREEN };
      delete check[missing];
      assertRefused(await run(t, { check }), /read without its run id, its app or its completion time/);
    }
  });

  it('an Actions check run whose link names no workflow run as its own job', async (t) => {
    const check = { ...GREEN };
    delete check.workflowRunId;
    const r = await run(t, { check });
    assertRefused(r, /does not link to a workflow run in this repository as its own job/);
    assert.deepEqual(r.seen.job, []);
  });

  it('the job cannot be read: a check run that is no job answers 404', async (t) => {
    const r = await run(t, { job: { ok: false, reason: 'gh api failed: gh: Not Found (HTTP 404)' } });
    assertRefused(r, /check run 114790000001 could not be read as a GitHub Actions job: gh api failed: gh: Not Found/);
    assert.deepEqual(r.seen.complement, []);
  });

  it('the job answered is another job', async (t) => {
    assertRefused(await run(t, { job: { ok: true, value: { ...JOB, id: 5 } } }), /is not the job GitHub answered with/);
  });

  it('the job is of another commit', async (t) => {
    assertRefused(await run(t, { job: { ok: true, value: { ...JOB, head_sha: OTHER } } }),
      new RegExp(`is a job of another commit \\(${OTHER}\\), not of HEAD`));
  });

  it('the job belongs to another workflow run than the link names', async (t) => {
    assertRefused(await run(t, { job: { ok: true, value: { ...JOB, run_id: 777 } } }),
      /is a job of workflow run 777, not of the run its link names \(38245150001\)/);
  });

  it('the job does not name its workflow', async (t) => {
    assertRefused(await run(t, { job: { ok: true, value: { ...JOB, workflow_name: null } } }), /read without its workflow's name/);
  });

  it('the workflow run cannot be read', async (t) => {
    const r = await run(t, { workflowRun: { ok: false, reason: 'gh api timed out' } });
    assertRefused(r, /workflow run 38245150001 could not be read: gh api timed out/);
    assert.deepEqual(r.seen.complement, []);
  });

  it('the workflow run answered is another run, or is malformed', async (t) => {
    for (const value of [{ ...RUN, id: 9 }, { ...RUN, pull_requests: null }, null]) {
      assertRefused(await run(t, { workflowRun: { ok: true, value } }), /is not the run GitHub answered with/);
    }
  });

  it('the workflow run is of another commit', async (t) => {
    assertRefused(await run(t, { workflowRun: { ok: true, value: { ...RUN, head_sha: OTHER } } }),
      new RegExp(`is a run of another commit \\(${OTHER}\\), not of HEAD`));
  });

  it('the workflow run was started by an event that is neither a push nor a pull request', async (t) => {
    for (const event of ['workflow_dispatch', 'pull_request_target', 'schedule', undefined]) {
      assertRefused(await run(t, { workflowRun: { ok: true, value: { ...RUN, event } } }), /only a push or a pull request's run is read/);
    }
  });

  it('a pull request\'s run into another base than the one bound: CI tested a different merge', async (t) => {
    const r = await run(t, { workflowRun: { ok: true, value: { ...RUN, pull_requests: [{ head_sha: HEAD, base_ref: 'v5-baseline' }] } } });
    assertRefused(r, /names no pull request of HEAD into main: CI did not test this commit against that base/);
    assert.deepEqual(r.seen.complement, []);
  });

  it('a pull request\'s run that names no pull request: one that is merged, or from a fork', async (t) => {
    assertRefused(await run(t, { workflowRun: { ok: true, value: { ...RUN, pull_requests: [] } } }),
      /names no pull request of HEAD into main.*merged or comes from a fork/);
  });

  it('a pull request\'s run whose pull request into the base is of another commit', async (t) => {
    assertRefused(await run(t, { workflowRun: { ok: true, value: { ...RUN, pull_requests: [{ head_sha: OTHER, base_ref: 'main' }] } } }),
      /names no pull request of HEAD into main/);
  });

  it('a pull request\'s run into the right base still refuses when the base\'s tip is not inside HEAD', async (t) => {
    const r = await run(t, { git: { [`merge-base --is-ancestor ${BASE_TIP} ${HEAD}`]: { status: 1, stdout: '' } } });
    assertRefused(r, /which is not inside HEAD/);
    assert.equal(r.seen.workflowRun.length, 1, 'the run was read and accepted first: the two checks are separate');
  });

  it('the remote\'s default branch is not recorded and no base is named', async (t) => {
    assertRefused(await run(t, { git: { 'symbolic-ref --short -q refs/remotes/origin/HEAD': { status: 1, stdout: '' } } }),
      /name the base with --base/);
  });

  it('a base name that is not a branch name', async (t) => {
    const r = await run(t, { argv: ['--base', '../../users/someone'] });
    assertRefused(r, /base branch's name is not one this command reads/);
    assert.deepEqual(r.seen.baseTip, []);
  });

  it('the base tip is unreadable', async (t) => {
    assertRefused(await run(t, { baseTip: { ok: false, reason: 'gh api timed out' } }),
      /tip of the base branch main could not be read from GitHub: gh api timed out/);
  });

  it('GitHub answers for the base with no commit, or with another branch', async (t) => {
    assertRefused(await run(t, { baseTip: { ok: true, value: { name: 'main', sha: 'abc' } } }), /names no commit of it/);
    assertRefused(await run(t, { baseTip: { ok: true, value: { name: 'other', sha: BASE_TIP } } }), /names no commit of it/);
  });

  it('the base tip is not inside HEAD', async (t) => {
    const r = await run(t, { git: { [`merge-base --is-ancestor ${BASE_TIP} ${HEAD}`]: { status: 1, stdout: '' } } });
    assertRefused(r, new RegExp(`the base branch main is at ${BASE_TIP}, which is not inside HEAD`));
    assert.deepEqual(r.seen.complement, []);
  });

  it('the base tip is a commit this clone cannot compare', async (t) => {
    assertRefused(await run(t, { git: { [`merge-base --is-ancestor ${BASE_TIP} ${HEAD}`]: { status: 128, stdout: '' } } }),
      /which git could not compare with HEAD/);
  });

  it('the ledger is missing, is not JSON, or does not compile', async (t) => {
    const noRequires = JSON.stringify({ entries: [{ id: 'a', match: '^a$', why: 'w', runsWhere: 'r' }] });
    for (const ledger of [null, '{ not json', noRequires]) {
      const r = await run(t, { ledger });
      assertRefused(r, /the skip ledger cannot be read: /);
      assert.deepEqual(r.seen.complement, []);
    }
  });

  it('the complement is red, and its lines are printed', async (t) => {
    const r = await run(t, {
      complement: () => {
        const v = greenRun();
        v.ok = false;
        v.results[0] = { id: 'pty', verdict: 'skipped', ok: false, ran: false, detail: 'watcher > reads the real ps output (not on this host)' };
        return v;
      }
    });
    assertRefused(r, /REFUSED: the complement is red/);
    assert.match(r.out, /^expected here and SKIPPED: pty \(watcher > reads the real ps output \(not on this host\)\)$/m);
    assert.match(r.out, /^COMPLEMENT RED: 1 of 2 ledger entries ran here/m);
  });

  it('the complement could not start', async (t) => {
    const r = await run(t, {
      complement: () => ({
        ...greenRun(), ok: false, results: [], stopped: 'the test run could not start: spawn ENOENT',
        problems: ['the test run could not start: spawn ENOENT', 'report not found: /tmp/x.xml. The run wrote no junit output, so nothing was certified']
      })
    });
    assertRefused(r, /REFUSED: the complement did not run to a verdict/);
    assert.match(r.out, /^the test run could not start: spawn ENOENT$/m);
  });

  it('a complement that reports a problem is never read as green, whatever else it says', async (t) => {
    assertRefused(await run(t, { complement: () => ({ ...greenRun(), problems: ['no test cases in /tmp/x.xml: nothing was certified'] }) }),
      /did not run to a verdict/);
  });

  it('a complement that answers with no verdict', async (t) => {
    assertRefused(await run(t, { complement: () => undefined }), /answered with no verdict/);
  });

  it('the tree changed during the run: a file was left behind', async (t) => {
    let reads = 0;
    const r = await run(t, {
      git: { 'status --porcelain --untracked-files=all': () => ({ status: 0, stdout: ++reads === 1 ? '' : '?? left-behind.txt\n' }) }
    });
    assertRefused(r, /the working tree is not clean/);
    assert.equal(r.seen.complement.length, 1, 'the refusal is the second read\'s, after the run');
  });

  it('the tree changed during the run: HEAD moved', async (t) => {
    let reads = 0;
    const r = await run(t, {
      git: { 'rev-parse --verify HEAD^{commit}': () => ({ status: 0, stdout: `${++reads === 1 ? HEAD : OTHER}\n` }) }
    });
    assertRefused(r, /HEAD moved while the complement ran/);
  });

  it('the ledger changed during the run', async (t) => {
    const r = await run(t, {
      complement: (io) => {
        fs.writeFileSync(io.ledgerPath, LEDGER.replace('linux runner', 'another reason'));
        return greenRun();
      }
    });
    assertRefused(r, /the skip ledger changed while the complement ran/);
  });
});

describe('ci-evidence — the git steps against a real repository', () => {
  // The cases above fake git, so they cannot tell a command git accepts from one it refuses.
  // These run the same steps through real git, on a clone with a real remote.
  const ENV = {
    ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid'
  };

  /**
   * A clone on a pushed feature branch, one commit ahead of its remote's `main`.
   *
   * @param {import('node:test').TestContext} t - The test, for cleanup
   * @returns {{clone: string, git: function(string[]): object, sh: function(...string): string}}
   */
  function realClone(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ci-evidence-git-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { execFileSync } = require('node:child_process');
    const at = (cwd) => (...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const remote = path.join(dir, 'remote.git');
    const clone = path.join(dir, 'clone');
    fs.mkdirSync(remote);
    initRepo(remote, ['--bare', '--initial-branch=main'], { env: ENV });
    cloneRepo(remote, clone, [], { env: ENV });
    const sh = at(clone);
    // Named here, not left to git: an older git does not carry an empty remote's branch name across a clone.
    sh('symbolic-ref', 'HEAD', 'refs/heads/main');
    fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n');
    sh('add', 'a.txt');
    sh('commit', '--quiet', '-m', 'one');
    sh('push', '--quiet', '-u', 'origin', 'main');
    sh('remote', 'set-head', 'origin', 'main');
    sh('switch', '--quiet', '-c', 'feat/x');
    fs.writeFileSync(path.join(clone, 'b.txt'), 'two\n');
    sh('add', 'b.txt');
    sh('commit', '--quiet', '-m', 'two');
    sh('push', '--quiet', '-u', 'origin', 'feat/x');
    return { clone, git: evidence.gitIn(clone), sh };
  }

  it('reads a clean tree, finds a pushed HEAD on its remote, and names the remote\'s default branch', (t) => {
    const { git, sh } = realClone(t);
    const tree = evidence.readTree(git);
    assert.equal(tree.head, sh('rev-parse', 'HEAD'));
    assert.equal(tree.tree, sh('rev-parse', 'HEAD^{tree}'));
    assert.equal(evidence.readRemote(git, tree.head), 'origin');
    assert.equal(evidence.readBaseBranch(git, 'origin', null), 'main');
  });

  it('reads the repository from the URL git gives for the remote, and refuses one that is not GitHub\'s', (t) => {
    const { git, sh } = realClone(t);
    assert.throws(() => evidence.readRepository(git, 'origin'), /does not name a GitHub repository/);
    sh('remote', 'set-url', 'origin', `https://github.com/${REPO}.git`);
    assert.equal(evidence.readRepository(git, 'origin'), REPO);
    assert.throws(() => evidence.readRepository(git, 'elsewhere'), /could not read the URL of the remote elsewhere/);
  });

  it('holds the base\'s tip inside HEAD, and refuses a tip that is not', (t) => {
    const { git, sh } = realClone(t);
    const head = sh('rev-parse', 'HEAD');
    const mainTip = sh('rev-parse', 'origin/main');
    assert.deepEqual(evidence.requireBase({ ok: true, value: { name: 'main', sha: mainTip } }, 'main', head, git), { branch: 'main', tip: mainTip });
    assert.throws(() => evidence.requireBase({ ok: true, value: { name: 'main', sha: head } }, 'main', mainTip, git), /which is not inside HEAD/);
    assert.throws(() => evidence.requireBase({ ok: true, value: { name: 'main', sha: OTHER } }, 'main', head, git), /could not compare with HEAD/);
  });

  it('refuses a commit made after the push', (t) => {
    const { clone, git, sh } = realClone(t);
    fs.writeFileSync(path.join(clone, 'c.txt'), 'three\n');
    sh('add', 'c.txt');
    sh('commit', '--quiet', '-m', 'three');
    assert.throws(() => evidence.readRemote(git, sh('rev-parse', 'HEAD')), /HEAD is not on the remote/);
  });

  it('refuses a branch that was never pushed, and a detached HEAD', (t) => {
    const { git, sh } = realClone(t);
    sh('switch', '--quiet', '--no-track', '-c', 'feat/local');
    assert.throws(() => evidence.readRemote(git, sh('rev-parse', 'HEAD')), /no upstream on a remote/);
    sh('switch', '--quiet', '--detach');
    assert.throws(() => evidence.readRemote(git, sh('rev-parse', 'HEAD')), /HEAD is not on a branch/);
  });

  it('refuses a tree with an untracked file, and one with an edit', (t) => {
    const { clone, git } = realClone(t);
    fs.writeFileSync(path.join(clone, 'scratch.txt'), '');
    assert.throws(() => evidence.readTree(git), /the working tree is not clean/);
    fs.rmSync(path.join(clone, 'scratch.txt'));
    fs.writeFileSync(path.join(clone, 'a.txt'), 'edited\n');
    assert.throws(() => evidence.readTree(git), /the working tree is not clean/);
  });

  it('refuses when the remote cannot be fetched', (t) => {
    const { clone, git, sh } = realClone(t);
    const head = sh('rev-parse', 'HEAD');
    fs.rmSync(path.join(clone, '..', 'remote.git'), { recursive: true, force: true });
    assert.throws(() => evidence.readRemote(git, head), /could not fetch origin/);
  });
});

describe('ci-evidence — nothing typed supplies a fact', () => {
  it('refuses an argument naming a commit, a repository, a check, a ledger or a result', async (t) => {
    for (const argv of [
      [HEAD], ['--sha', HEAD], ['--head', HEAD], ['--repo', REPO], ['--check', 'test'], ['--ledger', 'other.json'],
      ['--complement', 'green'], ['--junit', 'report.xml'], ['--result', 'ok'], ['--base', 'main', HEAD]
    ]) {
      const r = await run(t, { argv });
      assertRefused(r, /unknown argument/);
      assert.match(r.out, /are read, never typed/);
      assert.deepEqual(r.gitCalls, [], `${argv.join(' ')}: nothing is read once an argument is refused`);
    }
  });

  it('refuses --base without a branch', async (t) => {
    assertRefused(await run(t, { argv: ['--base'] }), /--base needs a branch/);
  });
});

describe('ci-evidence — a file already at the path', () => {
  const STALE = 'not json: an earlier run\'s file, or something a person placed\n';

  it('is replaced by a success without being read', async (t) => {
    const r = await run(t, { existing: STALE });
    assert.equal(r.code, 0, r.out);
    assert.equal(JSON.parse(fs.readFileSync(r.file, 'utf8')).head, HEAD);
    assert.deepEqual(fs.readdirSync(path.dirname(r.file)), [`ci-${HEAD}.json`], 'no temporary file is left beside it');
  });

  it('is left exactly as it was by a refusal', async (t) => {
    const r = await run(t, { existing: STALE, check: { status: 'not-found' } });
    assert.equal(r.code, 1);
    assert.match(r.out, /no evidence was written/);
    assert.equal(fs.readFileSync(r.file, 'utf8'), STALE);
  });
});

describe('ci-evidence — reading GitHub', () => {
  /**
   * Replace the gh seam for one test.
   *
   * @param {import('node:test').TestContext} t - The test, for restoring the seam
   * @param {object} result - What the fake `gh` resolves with
   * @returns {Array<string[]>} The argument lists `gh` was called with
   */
  function fakeGh(t, result) {
    const original = evidence._internal.exec;
    const calls = [];
    evidence._internal.exec = async (args) => { calls.push(args); return result; };
    t.after(() => { evidence._internal.exec = original; });
    return calls;
  }

  const answered = (stdout) => ({ exitCode: 0, stdout, stderr: '', error: null, errorCode: null, signal: null, timedOut: false });

  it('reads a job by the check run\'s id, keeping the four fields it judges', async (t) => {
    const calls = fakeGh(t, answered(JSON.stringify(JOB)));
    assert.deepEqual(await evidence.readJob(REPO, '114790000001'), { ok: true, value: JOB });
    assert.equal(calls[0][0], 'api');
    assert.equal(calls[0][1], `repos/${REPO}/actions/jobs/114790000001`);
    assert.match(calls[0][3], /id: \.id, run_id: \.run_id, head_sha: \.head_sha, workflow_name: \.workflow_name/);
  });

  it('reads a workflow run by its id, keeping its event, its commit and each pull request\'s head and base', async (t) => {
    const calls = fakeGh(t, answered(JSON.stringify(RUN)));
    assert.deepEqual(await evidence.readRun(REPO, '38245150001'), { ok: true, value: RUN });
    assert.equal(calls[0][1], `repos/${REPO}/actions/runs/38245150001`);
    assert.match(calls[0][3], /event: \.event, head_sha: \.head_sha, pull_requests: \[\.pull_requests\[\] \| \{head_sha: \.head\.sha, base_ref: \.base\.ref\}\]/);
  });

  it('reads a branch\'s tip, a slash in the name kept as a path', async (t) => {
    const calls = fakeGh(t, answered(JSON.stringify({ name: 'release/5.33', sha: BASE_TIP })));
    assert.deepEqual(await evidence.readBaseTip(REPO, 'release/5.33'), { ok: true, value: { name: 'release/5.33', sha: BASE_TIP } });
    assert.equal(calls[0][1], `repos/${REPO}/branches/release/5.33`);
  });

  it('answers not-ok with the reason when gh fails, as it does for a check run that is no job', async (t) => {
    fakeGh(t, { ...answered(''), exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' });
    const r = await evidence.readJob(REPO, '5');
    assert.equal(r.ok, false);
    assert.match(r.reason, /gh api failed: gh: Not Found \(HTTP 404\)/);
  });

  it('answers not-ok when gh answers with something that is not JSON', async (t) => {
    fakeGh(t, answered('<html>'));
    assert.deepEqual(await evidence.readBaseTip(REPO, 'main'), { ok: false, reason: 'gh answered with something that is not JSON' });
  });
});

describe('ci-evidence — what the documents must keep saying', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'docs', 'lane-ci-evidence.md'), 'utf8');
  const feedback = fs.readFileSync(path.join(__dirname, '..', 'docs', 'prawduct-feedback.md'), 'utf8');
  const RECORD_HEADING = '## How it came into force: the proposal of October 2026, kept as a record';

  it('the page opens by saying the lane rules require the suite command, and points at the rule', () => {
    const opening = page.split('\n## ')[0].replace(/\s+/g, ' ');
    assert.match(opening, /The lane rules require that last one on a pull request's head: \[What is in force\]\(#what-is-in-force\)/);
  });

  it('what is in force names the rule by its title and the command it requires', () => {
    const section = page.slice(page.indexOf('\n## What is in force\n') + 1).split('\n## ')[0].replace(/\s+/g, ' ');
    assert.match(section, /^## What is in force /);
    assert.match(section, /clause 5 of the Team Common Core, under "Testament \+ CI-Backed Suite Gate"/);
    assert.match(section, /`TANGLECLAW_SUITE_EVIDENCE=ci node scripts\/suite-evidence\.js` on the exact head commit/);
  });

  it('what is in force says the rule binds and the page does not, and what the rule leaves out', () => {
    const section = page.slice(page.indexOf('\n## What is in force\n') + 1).split('\n## ')[0].replace(/\s+/g, ' ');
    assert.match(section, /That text is what binds, not this page/);
    assert.match(section, /It does not name this page, or a digest of it/);
    assert.match(section, /It does not carry the list of changes that still need the full local suite/);
    assert.match(page, /^### The rule text proposed in October 2026 \(the active rule does not carry its exceptions\)$/m);
  });

  it('the proposal is kept as a record and says it is not what binds', () => {
    const record = page.slice(page.indexOf(RECORD_HEADING)).replace(/\s+/g, ' ');
    assert.match(record, /It is history: what binds a lane today is the rule named in \[What is in force\]\(#what-is-in-force\)/);
    assert.doesNotMatch(page, /NOT IN FORCE|declared nowhere/);
  });

  it('the proposed rule keeps every case that still needs the full local suite', () => {
    // The rule is a block quote: its markers go before the line breaks do.
    assert.notEqual(page.indexOf(RECORD_HEADING), -1, 'the record is on the page');
    const rule = page.slice(page.indexOf(RECORD_HEADING)).replace(/^> ?/gm, '').replace(/\s+/g, ' ');
    for (const kept of [
      'any edit to `test/skip-ledger.json`', 'the test runner, the audit or evidence machinery or its configuration', 'schema',
      '`lib/store.js`', '`server.js`', 'shared test helpers', 'the last chunk of an issue', 'once before a deploy',
      'current-base exact-head evidence cannot be established'
    ]) {
      assert.ok(rule.includes(kept), `the proposed rule no longer says: ${kept}`);
    }
  });

  it('the upstream report\'s draft is marked not sent', () => {
    const at = feedback.indexOf('CI evidence');
    assert.notEqual(at, -1, 'the draft is in docs/prawduct-feedback.md');
    assert.match(feedback.slice(feedback.lastIndexOf('\n## ', at)), /\*\*NOT SENT\.\*\*/);
  });
});

// #3533 — INT's merge preflight: separates what git/GitHub itself can prove
// (exact head/tree/base/merge-base, the required check's identity and
// terminal state, mergeability, changelog mapping, scope) from governance
// attestations (dual PRR, Arc A-Gate) this repo has no durable store for —
// those are explicit, schema-validated input, never scraped or hard-coded,
// and the command's own `landable` verdict never authorizes a merge itself.
describe('merge-preflight — pure logic (no network)', () => {
  const mp = require('../scripts/merge-preflight');
  const HEAD2 = 'e'.repeat(40);

  it('judgeAttestation: missing entry → hold, names the gate', () => {
    const r = mp.judgeAttestation(undefined, 'prrA', HEAD);
    assert.equal(r.status, 'hold');
    assert.match(r.detail, /not supplied/);
  });

  it('judgeAttestation: wrong head → hold, never silently accepted for a different head', () => {
    const r = mp.judgeAttestation({ verdict: 'accept', head: OTHER, source: 'mx-1' }, 'prrA', HEAD);
    assert.equal(r.status, 'hold');
    assert.match(r.detail, /not the exact head/);
  });

  it('judgeAttestation: non-"accept" verdict → hold', () => {
    const r = mp.judgeAttestation({ verdict: 'reject', head: HEAD, source: 'mx-1' }, 'prrA', HEAD);
    assert.equal(r.status, 'hold');
    assert.match(r.detail, /not an explicit accept/);
  });

  it('judgeAttestation: missing source reference → hold', () => {
    const r = mp.judgeAttestation({ verdict: 'accept', head: HEAD }, 'prrA', HEAD);
    assert.equal(r.status, 'hold');
    assert.match(r.detail, /names no source reference/);
  });

  it('judgeAttestation: valid entry at the exact head → pass', () => {
    const r = mp.judgeAttestation({ verdict: 'accept', head: HEAD, source: 'mx-1' }, 'prrA', HEAD);
    assert.equal(r.status, 'pass');
  });

  it('parseArgs: --pr and --head are required, each validated by shape', () => {
    assert.throws(() => mp.parseArgs(['--head', HEAD]), /--pr <number> is required/);
    assert.throws(() => mp.parseArgs(['--pr', '1', '--head', 'not-a-sha']), /--head <40-hex sha> is required/);
    assert.throws(() => mp.parseArgs(['--pr', '1', '--head', HEAD, '--bogus']), /unknown argument --bogus/);
    assert.deepEqual(mp.parseArgs(['--pr', '42', '--head', HEAD, '--json']),
      { pr: '42', head: HEAD, attestationsPath: null, expectedFilesPath: null, json: true });
  });

  it('readMergeBase: reads the one-line answer, or holds on a non-zero/empty result', () => {
    const ok = (args) => (args[0] === 'merge-base' ? { status: 0, stdout: `${BASE_TIP}\n` } : { status: 1, stdout: '' });
    assert.deepEqual(mp.readMergeBase(ok, BASE_TIP, HEAD), { ok: true, mergeBase: BASE_TIP });
    const fails = () => ({ status: 1, stdout: '' });
    assert.equal(mp.readMergeBase(fails, BASE_TIP, HEAD).ok, false);
  });

  it('readTreeOf: parses the tree line from a commit object, holds when git cannot read it even after fetching', () => {
    const git = (args) => {
      if (args[0] === 'fetch') return { status: 0, stdout: '' };
      if (args[0] === 'cat-file') return { status: 0, stdout: `tree ${TREE}\nparent abc\nauthor x\n\nmsg\n` };
      return { status: 1, stdout: '' };
    };
    assert.deepEqual(mp.readTreeOf(git, HEAD), { ok: true, tree: TREE });
    const missing = (args) => (args[0] === 'fetch' ? { status: 0, stdout: '' } : { status: 128, stdout: '' });
    assert.equal(mp.readTreeOf(missing, HEAD).ok, false);
  });

  it('readAttestations: a missing/unparseable file reads as {} (every gate then holds on its own), not a thrown error', () => {
    assert.deepEqual(mp.readAttestations(null), null);
    assert.deepEqual(mp.readAttestations('/no/such/attestations.json'), {});
  });

  it('readExpectedFiles: a missing/unparseable file reads as [] (scope check then holds on "touches files outside"), not a thrown error', () => {
    assert.deepEqual(mp.readExpectedFiles(null), null);
    assert.deepEqual(mp.readExpectedFiles('/no/such/expected.json'), []);
  });

  it('renderHuman: names the PR, every check with PASS/HOLD, and always states authorizedToMerge is false', () => {
    const text = mp.renderHuman({
      pr: '7', head: HEAD, repo: 'o/r', landable: true, authorizedToMerge: false,
      checks: [{ name: 'exact-head', status: 'pass', detail: 'matches' }, { name: 'mergeable', status: 'hold', detail: 'DIRTY' }]
    });
    assert.match(text, /PR #7 @/);
    assert.match(text, /\[PASS\] exact-head: matches/);
    assert.match(text, /\[HOLD\] mergeable: DIRTY/);
    assert.match(text, /landable: true \(informational only\)/);
    assert.match(text, /authorizedToMerge: false/);
  });

  it('never names a transient message id (mx_... or a bare UUID) anywhere in its own source', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'merge-preflight.js'), 'utf8');
    assert.doesNotMatch(src, /\bmx_[A-Za-z0-9_-]+\b/, 'no hard-coded Medusa exchange id');
    assert.doesNotMatch(src, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'no hard-coded UUID-shaped message id');
  });
});

describe('merge-preflight — authorizedToMerge is always false, whatever landable is', () => {
  const mp = require('../scripts/merge-preflight');

  it('is false on the earliest refusal path (no git repo / no origin remote) — never computed, never omitted', async () => {
    const outsideAnyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-merge-preflight-norepo-'));
    const report = await mp.runPreflight({ cwd: outsideAnyRepo, pr: '1', head: HEAD, attestations: null, expectedFiles: null });
    assert.equal(report.landable, false);
    assert.equal(report.authorizedToMerge, false, 'this command never authorizes a merge, landable or not');
    assert.equal(report.checks[0].name, 'repository');
    assert.equal(report.checks[0].status, 'hold');
  });

  it('source never computes authorizedToMerge — every object-literal assignment of it is the literal false', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'merge-preflight.js'), 'utf8');
    // Anchored to a real object-literal property (ends in `,` or `}`), not a
    // prose string that happens to contain the same words.
    const occurrences = [...src.matchAll(/authorizedToMerge:\s*(\w+)\s*[,}]/g)].map((m) => m[1]);
    assert.ok(occurrences.length > 0, 'authorizedToMerge must appear in every returned report');
    for (const value of occurrences) assert.equal(value, 'false', `authorizedToMerge must be the literal false, found: ${value}`);
  });
});

// Critic R-1: runPreflight()'s own 9-branch decision logic had no coverage
// beyond the single earliest-refusal path. A REAL throwaway local repo
// (initRepo, same isolation every other real-git test in this file uses)
// gives real tree/merge-base/head answers with no network; only the two
// seams that actually touch GitHub (mp._internal.exec for `gh pr view`,
// lib/github-checks's own _internal.exec for the required check) are
// mocked.
describe('merge-preflight — runPreflight() end to end, against a real local repo', () => {
  const mp = require('../scripts/merge-preflight');
  const githubChecks = require('../lib/github-checks');
  const { execFileSync } = require('node:child_process');

  /**
   * A throwaway repo with one base commit on `main`, one child commit on
   * `feature` (the "PR head"), and an `origin` remote `readRepository`
   * can parse. `readTreeOf()` DOES run a real `git fetch origin <sha>` --
   * `http.proxy` is pointed at a local port nothing listens on, so that
   * fetch fails in milliseconds with no real network traffic ever leaving
   * the machine (readTreeOf already tolerates a failed fetch and falls
   * through to the local `cat-file`, which is all these tests need, since
   * the commit is already present locally). A `url.insteadOf` rewrite was
   * tried first and rejected: it also rewrites what `git remote get-url`
   * itself reports, which broke `readRepository`'s own parsing.
   * `initRepo` is the one imported at the top of this file, same
   * isolation every other real-git test here already uses.
   * @returns {{dir: string, base: string, head: string, git: function}}
   */
  function makeRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-merge-preflight-repo-'));
    initRepo(dir, ['-b', 'main']);
    const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    git(['config', 'user.email', 'test@example.invalid']);
    git(['config', 'user.name', 'Test']);
    git(['remote', 'add', 'origin', 'https://github.com/Jason-Vaughan/TangleClaw.git']);
    git(['config', 'http.proxy', 'http://127.0.0.1:1']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
    git(['add', 'a.txt']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']).trim();
    git(['checkout', '-q', '-b', 'feature']);
    fs.writeFileSync(path.join(dir, 'b.txt'), 'head\n');
    git(['add', 'b.txt']);
    git(['commit', '-q', '-m', 'head']);
    const head = git(['rev-parse', 'HEAD']).trim();
    return { dir, base, head, git };
  }

  /** A full PR payload shaped like `gh pr view --json <PR_FIELDS>`'s answer. */
  function prPayload({ base, head, overrides = {} }) {
    return {
      number: 7, state: 'OPEN', isDraft: false, headRefOid: head, headRefName: 'feature',
      baseRefName: 'main', baseRefOid: base, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      changedFiles: 1, files: [{ path: 'b.txt' }], closingIssuesReferences: [{ number: 9001 }], statusCheckRollup: [],
      url: 'https://github.com/Jason-Vaughan/TangleClaw/pull/7', ...overrides
    };
  }

  /** A `readCheck`-shaped success answer for the 'test' check. */
  const GREEN_CHECK_ANSWER = {
    total_count: 1,
    check_runs: [{ id: 1, name: 'test', head_sha: null, status: 'completed', conclusion: 'success', app: 'github-actions', started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:05:00Z' }]
  };

  const ACCEPTED_ATTESTATIONS = (head) => ({
    prrA: { verdict: 'accept', head, source: 'mx-aaa' },
    prrB: { verdict: 'accept', head, source: 'mx-bbb' },
    arcGate: { verdict: 'accept', head, source: 'mx-ccc' }
  });

  /**
   * Install fake execs for `gh pr view` (this module) and the required
   * check (lib/github-checks), restoring the real ones after `fn`.
   * @param {object} prData - What `gh pr view` should answer (already the parsed object).
   * @param {object} checkAnswer - What the check-runs API should answer (already parsed).
   * @param {() => Promise<*>} fn
   */
  async function withFakeNetwork(prData, checkAnswer, fn) {
    const realMpExec = mp._internal.exec;
    const realChecksExec = githubChecks._internal.exec;
    // Like `gh` itself, answer only the fields asked for: one dropped from PR_FIELDS is then missing here too.
    mp._internal.exec = async (args) => {
      const asked = args[args.indexOf('--json') + 1].split(',');
      return { exitCode: 0, stdout: JSON.stringify(Object.fromEntries(asked.map((field) => [field, prData[field]]))), stderr: '' };
    };
    githubChecks._internal.exec = async () => ({ exitCode: 0, stdout: JSON.stringify({ ...checkAnswer, check_runs: checkAnswer.check_runs.map((r) => ({ ...r, head_sha: prData.headRefOid })) }), stderr: '' });
    try {
      return await fn();
    } finally {
      mp._internal.exec = realMpExec;
      githubChecks._internal.exec = realChecksExec;
    }
  }

  it('every mechanical + governance gate passing → landable true, authorizedToMerge still false', async () => {
    const { dir, base, head } = makeRepo();
    fs.mkdirSync(path.join(dir, 'changelog.d'));
    fs.writeFileSync(path.join(dir, 'changelog.d', '9001.x.added.md'), '- Something (#9001)\n');
    const report = await withFakeNetwork(prPayload({ base, head }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: ['b.txt'] }));
    assert.equal(report.landable, true, JSON.stringify(report.checks, null, 2));
    assert.equal(report.authorizedToMerge, false);
    const byName = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
    assert.deepEqual(byName, {
      'pr-read': 'pass', draft: 'pass', 'exact-head': 'pass', tree: 'pass', 'merge-base': 'pass',
      'required-check': 'pass', mergeable: 'pass', 'changelog-mapping': 'pass', scope: 'pass',
      'governance:prrA': 'pass', 'governance:prrB': 'pass', 'governance:arcGate': 'pass'
    });
  });

  it('a stale candidate (live PR head differs from the head being checked) → HOLD on exact-head, nothing further mechanically checked', async () => {
    const { dir, base, head } = makeRepo();
    const liveHeadMovedOn = 'f'.repeat(40);
    const report = await withFakeNetwork(prPayload({ base, head: liveHeadMovedOn }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.landable, false);
    assert.equal(report.authorizedToMerge, false);
    const exactHead = report.checks.find((c) => c.name === 'exact-head');
    assert.equal(exactHead.status, 'hold');
    assert.match(exactHead.detail, new RegExp(liveHeadMovedOn));
    assert.equal(report.checks.some((c) => c.name === 'required-check'), false, 'nothing past exact-head is even attempted on a stale candidate');
  });

  it('the required check failed → HOLD on required-check only, everything else can still pass', async () => {
    const { dir, base, head } = makeRepo();
    const redCheck = { total_count: 1, check_runs: [{ id: 2, name: 'test', head_sha: null, status: 'completed', conclusion: 'failure', app: 'github-actions', started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:05:00Z' }] };
    const report = await withFakeNetwork(prPayload({ base, head }), redCheck, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.landable, false);
    const rc = report.checks.find((c) => c.name === 'required-check');
    assert.equal(rc.status, 'hold');
    assert.match(rc.detail, /concluded failure/);
  });

  it('GitHub reports a conflicting merge → HOLD on mergeable', async () => {
    const { dir, base, head } = makeRepo();
    const report = await withFakeNetwork(prPayload({ base, head, overrides: { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.landable, false);
    assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'hold');
  });

  // #3533 HOLD finding 2 (Critic): the mergeable gate must be a fail-closed
  // allowlist (CLEAN; or UNSTABLE only when the required check is
  // independently exact-head SUCCESS), not a DIRTY-only denylist, and it
  // must gate on PR state === OPEN too.
  const RED_CHECK_ANSWER = {
    total_count: 1,
    check_runs: [{ id: 2, name: 'test', head_sha: null, status: 'completed', conclusion: 'failure', app: 'github-actions', started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:05:00Z' }]
  };

  for (const mergeStateStatus of ['BLOCKED', 'BEHIND', 'DRAFT', 'HAS_HOOKS', 'UNKNOWN', '']) {
    it(`mergeStateStatus=${JSON.stringify(mergeStateStatus)} (mergeable=MERGEABLE) → HOLD on mergeable, not a silent pass`, async () => {
      const { dir, base, head } = makeRepo();
      const report = await withFakeNetwork(prPayload({ base, head, overrides: { mergeStateStatus } }), GREEN_CHECK_ANSWER, () =>
        mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
      assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'hold', `mergeStateStatus=${mergeStateStatus} must not pass`);
    });
  }

  it('an unrecognized/future mergeStateStatus value → HOLD, never a silent pass by default', async () => {
    const { dir, base, head } = makeRepo();
    const report = await withFakeNetwork(prPayload({ base, head, overrides: { mergeStateStatus: 'SOME_FUTURE_GITHUB_VALUE' } }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'hold');
  });

  it('mergeStateStatus=UNSTABLE with the required check NOT green → HOLD (the carve-out only covers an independently green required check)', async () => {
    const { dir, base, head } = makeRepo();
    const report = await withFakeNetwork(prPayload({ base, head, overrides: { mergeStateStatus: 'UNSTABLE' } }), RED_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.checks.find((c) => c.name === 'required-check').status, 'hold');
    assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'hold');
  });

  it('mergeStateStatus=UNSTABLE with a green \'test\' check from another app → HOLD: only the Actions app\'s own run counts', async () => {
    const { dir, base, head } = makeRepo();
    const foreign = { ...GREEN_CHECK_ANSWER, check_runs: [{ ...GREEN_CHECK_ANSWER.check_runs[0], app: 'some-other-app' }] };
    const report = await withFakeNetwork(prPayload({ base, head, overrides: { mergeStateStatus: 'UNSTABLE' } }), foreign, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.checks.find((c) => c.name === 'required-check').status, 'hold');
    assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'hold');
  });

  it('mergeStateStatus=UNSTABLE with the required check independently exact-head SUCCESS → passes, naming the checks that are not required and not passing', async () => {
    const { dir, base, head } = makeRepo();
    // The two shapes GitHub answers with: a check run, whose conclusion is empty until it finishes, and a commit status.
    const checkRun = (name, conclusion, startedAt = '2026-01-01T00:00:00Z') => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, startedAt });
    const statusCheckRollup = [
      checkRun('test', 'SUCCESS'), checkRun('test-records', 'SKIPPED'), checkRun('advice', 'NEUTRAL'),
      { __typename: 'StatusContext', context: 'Vercel', state: 'FAILURE', startedAt: '2026-01-01T00:00:00Z' },
      checkRun('Vercel Preview Comments', ''),
      // A failure that a later run of the same name replaced, whichever order GitHub lists them in.
      checkRun('test-small', 'FAILURE'), checkRun('test-small', 'SUCCESS', '2026-01-01T01:00:00Z'),
      checkRun('test-large-1', 'SUCCESS', '2026-01-01T01:00:00Z'), checkRun('test-large-1', 'FAILURE')
    ];
    const report = await withFakeNetwork(prPayload({ base, head, overrides: { mergeStateStatus: 'UNSTABLE', statusCheckRollup } }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.checks.find((c) => c.name === 'required-check').status, 'pass');
    const mergeable = report.checks.find((c) => c.name === 'mergeable');
    assert.equal(mergeable.status, 'pass');
    assert.match(mergeable.detail, /it fails when any test tier does, medium included \(#3870\) — not passing, and not required: "Vercel", "Vercel Preview Comments"$/);
  });

  it('mergeStateStatus=UNSTABLE passes on the required check alone: a rollup that is missing or names nothing changes only the wording', async () => {
    const { dir, base, head } = makeRepo();
    for (const statusCheckRollup of [undefined, null, []]) {
      const report = await withFakeNetwork(prPayload({ base, head, overrides: { mergeStateStatus: 'UNSTABLE', statusCheckRollup } }), GREEN_CHECK_ANSWER, () =>
        mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
      const mergeable = report.checks.find((c) => c.name === 'mergeable');
      assert.equal(mergeable.status, 'pass', String(statusCheckRollup));
      assert.match(mergeable.detail, /not required: none that GitHub listed$/);
    }
  });

  it('PR state is not OPEN (e.g. CLOSED) → HOLD on mergeable regardless of mergeable/mergeStateStatus', async () => {
    const { dir, base, head } = makeRepo();
    const report = await withFakeNetwork(prPayload({ base, head, overrides: { state: 'CLOSED' } }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'hold');
    assert.match(report.checks.find((c) => c.name === 'mergeable').detail, /not OPEN/);
  });

  it('CLEAN + MERGEABLE + OPEN still passes (positive regression — the baseline happy path)', async () => {
    const { dir, base, head } = makeRepo();
    const report = await withFakeNetwork(prPayload({ base, head }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'pass');
  });

  it('touches a file outside the declared --expected-files scope → HOLD on scope, naming the file', async () => {
    const { dir, base, head } = makeRepo();
    const report = await withFakeNetwork(prPayload({ base, head }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: ['some-other-file.txt'] }));
    const scope = report.checks.find((c) => c.name === 'scope');
    assert.equal(scope.status, 'hold');
    assert.match(scope.detail, /b\.txt/);
  });

  it('a draft PR → HOLD on draft, independent of everything else', async () => {
    const { dir, base, head } = makeRepo();
    const report = await withFakeNetwork(prPayload({ base, head, overrides: { isDraft: true } }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.checks.find((c) => c.name === 'draft').status, 'hold');
  });

  it('a closing issue with no changelog.d/ fragment → HOLD on changelog-mapping, naming the issue', async () => {
    const { dir, base, head } = makeRepo();
    // No changelog.d/ created at all -- the closing issue (#9001, from
    // prPayload's default) has nowhere a fragment could live.
    const report = await withFakeNetwork(prPayload({ base, head }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    const mapping = report.checks.find((c) => c.name === 'changelog-mapping');
    assert.equal(mapping.status, 'hold');
    assert.match(mapping.detail, /9001/);
  });

  it('a head unresolvable even locally (not fetchable, not a real object) → HOLD on tree', async () => {
    const { dir, base, head } = makeRepo();
    const unresolvableHead = 'b'.repeat(40);
    const report = await withFakeNetwork(prPayload({ base, head: unresolvableHead }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head: unresolvableHead, attestations: ACCEPTED_ATTESTATIONS(unresolvableHead), expectedFiles: null }));
    assert.equal(report.landable, false);
    const tree = report.checks.find((c) => c.name === 'tree');
    assert.equal(tree.status, 'hold');
    assert.match(tree.detail, /not available locally even after fetching origin/);
  });

  it('the PR\'s claimed base has moved past what the head actually descends from → HOLD on merge-base', async () => {
    const { dir, base, head, git } = makeRepo();
    // Advance `main` with a THIRD commit `head` was branched before and
    // never rebased onto -- merge-base(newerMain, head) resolves to the
    // original `base`, not `newerMain`, exactly the "base moved since this
    // PR last rebased it in" case runPreflight's merge-base check exists for.
    git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(dir, 'c.txt'), 'newer main\n');
    git(['add', 'c.txt']);
    git(['commit', '-q', '-m', 'main moved on']);
    const newerMain = git(['rev-parse', 'HEAD']).trim();
    assert.notEqual(newerMain, base, 'sanity: main genuinely moved');
    const report = await withFakeNetwork(prPayload({ base: newerMain, head }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations: ACCEPTED_ATTESTATIONS(head), expectedFiles: null }));
    assert.equal(report.landable, false);
    const mergeBase = report.checks.find((c) => c.name === 'merge-base');
    assert.equal(mergeBase.status, 'hold');
    assert.match(mergeBase.detail, /the base has moved/);
  });

  it('a missing governance attestation → HOLD on that one gate only, mechanical gates unaffected', async () => {
    const { dir, base, head } = makeRepo();
    fs.mkdirSync(path.join(dir, 'changelog.d'));
    fs.writeFileSync(path.join(dir, 'changelog.d', '9001.x.added.md'), '- Something (#9001)\n');
    const attestations = ACCEPTED_ATTESTATIONS(head);
    delete attestations.arcGate;
    const report = await withFakeNetwork(prPayload({ base, head }), GREEN_CHECK_ANSWER, () =>
      mp.runPreflight({ cwd: dir, pr: '7', head, attestations, expectedFiles: ['b.txt'] }));
    assert.equal(report.landable, false);
    assert.equal(report.checks.find((c) => c.name === 'governance:arcGate').status, 'hold');
    assert.equal(report.checks.find((c) => c.name === 'governance:prrA').status, 'pass');
    assert.equal(report.checks.find((c) => c.name === 'mergeable').status, 'pass', 'mechanical gates are independent of governance gates');
  });

  // readPr()'s three failure branches: `gh pr view` throwing, exiting
  // non-zero, or answering something that is not JSON. Each must become a
  // single `pr-read` HOLD, never a thrown exception out of runPreflight.
  it('readPr: gh pr view throws → HOLD on pr-read, not a thrown exception', async () => {
    const { dir } = makeRepo();
    const realExec = mp._internal.exec;
    mp._internal.exec = async () => { throw new Error('ECONNRESET'); };
    try {
      const report = await mp.runPreflight({ cwd: dir, pr: '7', head: HEAD, attestations: null, expectedFiles: null });
      assert.equal(report.landable, false);
      assert.equal(report.checks.find((c) => c.name === 'pr-read').status, 'hold');
      assert.match(report.checks.find((c) => c.name === 'pr-read').detail, /could not run/);
    } finally {
      mp._internal.exec = realExec;
    }
  });

  it('readPr: gh pr view exits non-zero → HOLD on pr-read', async () => {
    const { dir } = makeRepo();
    const realExec = mp._internal.exec;
    mp._internal.exec = async () => ({ exitCode: 1, stdout: '', stderr: 'gh: PR not found' });
    try {
      const report = await mp.runPreflight({ cwd: dir, pr: '7', head: HEAD, attestations: null, expectedFiles: null });
      assert.equal(report.landable, false);
      assert.equal(report.checks.find((c) => c.name === 'pr-read').status, 'hold');
    } finally {
      mp._internal.exec = realExec;
    }
  });

  it('readPr: gh pr view answers something that is not JSON → HOLD on pr-read', async () => {
    const { dir } = makeRepo();
    const realExec = mp._internal.exec;
    mp._internal.exec = async () => ({ exitCode: 0, stdout: 'not json at all', stderr: '' });
    try {
      const report = await mp.runPreflight({ cwd: dir, pr: '7', head: HEAD, attestations: null, expectedFiles: null });
      assert.equal(report.landable, false);
      assert.equal(report.checks.find((c) => c.name === 'pr-read').status, 'hold');
      assert.match(report.checks.find((c) => c.name === 'pr-read').detail, /not JSON/);
    } finally {
      mp._internal.exec = realExec;
    }
  });

  // required-check's remaining branches: still running, no run found at
  // all, and the read itself failing/unreadable. `readCheck`'s own
  // `_internal.exec` seam is used directly here (not via withFakeNetwork's
  // GREEN_CHECK_ANSWER) so each check-runs answer is exact.
  it('required-check: the check is still running → HOLD, names the run id', async () => {
    const { dir, base, head } = makeRepo();
    const running = { total_count: 1, check_runs: [{ id: 3, name: 'test', head_sha: head, status: 'in_progress', conclusion: null, app: 'github-actions', started_at: '2026-01-01T00:00:00Z', completed_at: null }] };
    const realMpExec = mp._internal.exec;
    const realChecksExec = githubChecks._internal.exec;
    mp._internal.exec = async () => ({ exitCode: 0, stdout: JSON.stringify(prPayload({ base, head })), stderr: '' });
    githubChecks._internal.exec = async () => ({ exitCode: 0, stdout: JSON.stringify(running), stderr: '' });
    try {
      const report = await mp.runPreflight({ cwd: dir, pr: '7', head, attestations: null, expectedFiles: null });
      const rc = report.checks.find((c) => c.name === 'required-check');
      assert.equal(rc.status, 'hold');
      assert.match(rc.detail, /still running \(run 3\)/);
    } finally {
      mp._internal.exec = realMpExec;
      githubChecks._internal.exec = realChecksExec;
    }
  });

  it('required-check: no run found on this head at all → HOLD', async () => {
    const { dir, base, head } = makeRepo();
    const notFound = { total_count: 0, check_runs: [] };
    const realMpExec = mp._internal.exec;
    const realChecksExec = githubChecks._internal.exec;
    mp._internal.exec = async () => ({ exitCode: 0, stdout: JSON.stringify(prPayload({ base, head })), stderr: '' });
    githubChecks._internal.exec = async () => ({ exitCode: 0, stdout: JSON.stringify(notFound), stderr: '' });
    try {
      const report = await mp.runPreflight({ cwd: dir, pr: '7', head, attestations: null, expectedFiles: null });
      const rc = report.checks.find((c) => c.name === 'required-check');
      assert.equal(rc.status, 'hold');
      assert.match(rc.detail, /no 'test' run found/);
    } finally {
      mp._internal.exec = realMpExec;
      githubChecks._internal.exec = realChecksExec;
    }
  });

  it('required-check: the read itself is unavailable (gh api failure) → HOLD, never a thrown exception', async () => {
    const { dir, base, head } = makeRepo();
    const realMpExec = mp._internal.exec;
    const realChecksExec = githubChecks._internal.exec;
    mp._internal.exec = async () => ({ exitCode: 0, stdout: JSON.stringify(prPayload({ base, head })), stderr: '' });
    githubChecks._internal.exec = async () => { throw new Error('rate limited'); };
    try {
      const report = await mp.runPreflight({ cwd: dir, pr: '7', head, attestations: null, expectedFiles: null });
      const rc = report.checks.find((c) => c.name === 'required-check');
      assert.equal(rc.status, 'hold');
      assert.match(rc.detail, /could not be read/);
    } finally {
      mp._internal.exec = realMpExec;
      githubChecks._internal.exec = realChecksExec;
    }
  });
});
