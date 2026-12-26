#!/usr/bin/env node
'use strict';

/**
 * One entry point for the five stages of the test pyramid, and for the whole
 * suite (#2498).
 *
 *   1    static: every tracked `.js` parses, no conflict markers, no bare
 *        `node:assert`, the CLAUDE.md block is in sync, the tier ledger is
 *        total, no `lib/` export went dead past the tracked baseline, and the
 *        three static-ring tests pass. In-process where the check is a
 *        function; its wall time is printed, and the pull request that
 *        changes it carries the measurement.
 *   2    touched: the tests a diff reaches (`scripts/test-touched.js`), each
 *        tier under its guard. It fails closed: when the selection cannot be
 *        trusted it says why, runs Stage 3 whole instead, and says so.
 *   3    small: the Small tier under its guard
 *   4    medium: the Medium tier under its guard
 *   5    large: the Large tier, no spawn/exec guard, but still `--test-timeout`-bounded (#2691)
 *   all  the suite as the declared `test_command` runs it: one `node --test`
 *        over `test/*.test.js`, the same arguments in the same order, so what
 *        this runs and what the gate records are one command.
 *
 * Every tier runs with `--test-timeout`. In a guarded tier (Small, Medium) a
 * refused spawn is a throw, and product code waiting for the process it
 * never got can wait forever; the timeout turns that into a cancelled test
 * that names the file. The Large tier has no such guard — it is allowed to
 * spawn and open real resources — so the same timeout is the only thing
 * standing between one hung large file and the whole stage blocking
 * indefinitely with no recovery (#2691). The value is the one measured when
 * the ledger was first written (the slowest honest Medium file is past 120 s
 * with its tier sharing the host); re-measure before lowering it.
 *
 * Every run that executes tests writes a junit report and ends by reconciling
 * it with the runner's own summary (`lib/test-results.js`): the canonical count
 * is the runner's `tests`, the report's leaf count is printed beside it, and a
 * report that is not the run the summary describes, or that carries a failure
 * the summary does not count, exits 1 whatever node's exit code was.
 *
 * Stages 3-5 try the Testament pool first (#2733): probe, then run the tier's
 * manifest suite there, falling through to the local run above whenever
 * offload is bypassed (`TANGLECLAW_NO_TESTAMENT=1`, `CI`, a synthetic fixture
 * root with no `io.testament` seam) or the pool answers that it can't take
 * the run (no coordinator, the project not yet allowed, or any other
 * `--probe`/`--no-fallback` exit other than a clean pass or fail). When the
 * connection drops, the pool is asked a second time first (#3959). A pool run
 * never writes a junit report — it is a quick pass/fail, not a `test_command`
 * run the evidence recorder can ingest.
 *
 * Every run of tests on this machine, in stages 2-5, `soak` and `all`, takes
 * turns with those of the other checkouts (`scripts/local-turn.js`, #4200).
 * CI doesn't, and `TANGLECLAW_NO_LOCAL_TURN=1` switches it off.
 *
 * Usage: node scripts/test-stage.js <1|2|3|4|5|all> [--junit <path>] [--spec <path|stdout>] [--base <ref>]
 *   --junit  where the junit report goes (default: a file under the OS temp dir, printed);
 *            Stage 2 writes one per tier beside it, `<path>.<tier>.xml`
 *   --spec   also write the spec reporter there; `stdout` streams it. Stages 3-5
 *            default to `stdout` so a person sees the failing test; `all`
 *            defaults to none, which keeps its arguments identical to `test_command`.
 *   --base   Stage 2 only: the ref the diff is against (default `origin/main`)
 * Exit 0 when the stage is green, 1 on any red, 2 on a usage error.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');

const tiers = require('./test-tiers');
const conflictMarkers = require('./conflict-marker-scan');
const assertStrict = require('./assert-strict-guard');
const deadExports = require('./audit-dead-exports');
const touched = require('./test-touched');
const localTurn = require('./local-turn');
const results = require('../lib/test-results');

const ROOT = path.join(__dirname, '..');

/** The three static-ring tests, as the lane rules name them. */
const STATIC_RING = Object.freeze([
  'test/auto-merge-callers.test.js',
  'test/tmux-session-names.test.js',
  'test/wrap-indicator-card.test.js'
]);

/**
 * `--test-timeout` for a guarded tier, in milliseconds. Measured when the
 * ledger was first written: `test/check-watch-monitor.test.js` is 10 s alone
 * and past 120 s with the Medium tier sharing the host.
 */
const GUARDED_TIMEOUT_MS = 300000;

/**
 * `--test-timeout` for the Large tier (#2691), in milliseconds. The Large
 * tier is allowed real subprocesses and real I/O, so its own slowest file
 * runs far longer than Medium's: `test/soak-guest.test.js` measured ~804 s
 * ALONE before a fix to two real slowness causes (a deferred-cleanup bug in
 * `deploy/soak/guest/guest-setup.sh`'s `bounded()` watchdog, and a fresh
 * macOS Gatekeeper/syspolicyd scan on every one of the dozens of brand-new
 * fake-command executables the test created per run); fixed, it measures
 * ~270 s ALONE, 208/208 passing both times — slow by design (deliberate
 * probe-hang simulations), never actually stuck. `GUARDED_TIMEOUT_MS` is
 * calibrated for Medium and would still cancel this file as a false
 * failure even post-fix.
 *
 * Measured for real under full Stage 5 contention (#2706, this repository at
 * this chunk's own head, a laptop): a full 312-file Large run, 12,286 tests,
 * green, 635,777 ms total; `test/soak-guest.test.js`'s own eight top-level
 * describes (which run sequentially within the file's one process — no
 * `concurrency` is declared) summed to ~486.9 s, a ~1.8x slowdown from its
 * ~270 s alone — far gentler than the ~12x alone-to-shared swing the Medium
 * tier's calibration saw, since this file is I/O/subprocess-bound rather
 * than CPU-bound against 300+ sibling processes. `GUARDED_TIMEOUT_MS` above
 * applies ~2.5x headroom over ITS OWN measured-shared number (120 s → 300 s);
 * the same ratio over 486.9 s would be ~1,217 s, so 1,500,000 ms (25 min,
 * ~3.1x headroom) is comfortably above that while still cutting the previous
 * unmeasured 60-minute placeholder by more than half. Re-measure if a new
 * slowest file emerges or this one changes materially; it is still a
 * *bound*, not an unbound run — a file that is genuinely stuck (as opposed
 * to merely slow) is cancelled and named instead of blocking the whole stage
 * forever with no recovery.
 */
const LARGE_TIMEOUT_MS = 1500000;

/** The tier each tier stage runs, and the guard each tier runs under. */
const TIER_OF_STAGE = Object.freeze({ 3: 'small', 4: 'medium', 5: 'large' });
const GUARD_OF_TIER = Object.freeze({
  small: './test/helpers/preload-small.js',
  medium: './test/helpers/preload-medium.js'
});

// #3819: every tier's own `--require`, which is NOT the same set as
// `GUARD_OF_TIER` above — `large`'s entry is a preload, never a refusal
// guard. It carries no spawn/exec/socket check (large keeps its guard-free
// shape, #2691), only disabling SQLite's fsync-per-commit
// (`test/helpers/sqlite-test-sync.js`), so the same `monad-1`
// overlayfs-/tmp timeout #3794 already fixed for one Medium test is routed
// around for every Large file too, and for `stage soak` below (soak files
// are the real-subprocess/I/O ones this fix is for). `tierArgv()` is the
// only reader: the stage-5 label and `scripts/audit-test-redundancy.js`
// both still key off `GUARD_OF_TIER` directly, which is deliberately
// untouched here, so neither reads large as guarded or inherits a tier
// timeout that was never meant for it.
const PRELOAD_OF_TIER = Object.freeze({ ...GUARD_OF_TIER, large: './test/helpers/preload-large.js' });

/** `--test-timeout` for each tier (#2691: every tier is now bounded, not just the guarded ones). */
const TIMEOUT_OF_TIER = Object.freeze({
  small: GUARDED_TIMEOUT_MS,
  medium: GUARDED_TIMEOUT_MS,
  large: LARGE_TIMEOUT_MS
});

/**
 * Client-side ceiling for one `testament run` of a tier (#2733): double the
 * manifest's own per-batch bound, covering queueing on the pool plus the run
 * itself. The pool enforces the batch bound on each runner; this is only a
 * guard against a `testament` CLI invocation that never returns at all.
 */
const TESTAMENT_RUN_TIMEOUT_MS = 2 * tiers.TESTAMENT_BATCH_TIMEOUT_S * 1000;

/** How long after a dropped connection the pool is asked again: such an outage is usually short (#3959). */
const POOL_RETRY_WAIT_MS = 30000;

/**
 * Why a tier must run locally rather than through the Testament pool: an
 * explicit opt-out, CI (which has its own evidence path and no business
 * depending on an external pool), or a synthetic fixture repo under test
 * (unless the test supplies its own `io.testament` seam, in which case the
 * fixture root is exactly what it means to exercise).
 *
 * @param {string} root
 * @param {{testament?: object}} io
 * @returns {string|null} The reason, or null when offload is allowed
 */
function testamentBypassReason(root, io) {
  if (process.env.TANGLECLAW_NO_TESTAMENT === '1') return 'TANGLECLAW_NO_TESTAMENT=1';
  if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') return 'CI';
  if (path.resolve(root) !== ROOT && !io.testament) return `root ${root} is not this repository`;
  return null;
}

/**
 * The `testament` binary: `testament` on `PATH`, else `~/.local/bin/testament`.
 *
 * @returns {string|null} An absolute path, or null when neither exists
 */
function resolveTestamentBin() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(dir, 'testament');
    if (fs.existsSync(candidate)) return candidate;
  }
  const home = path.join(os.homedir(), '.local', 'bin', 'testament');
  return fs.existsSync(home) ? home : null;
}

/**
 * This process's environment without the variables that tie git to one
 * repository, for a child that works in repositories of its own.
 *
 * A push from a linked worktree gives its hooks `GIT_DIR`, which points into
 * the clone all the worktrees share. With it set, `git init --bare` in any
 * folder turns that clone bare instead of making a new repository (#4081).
 * Git names the variables itself, so the list always fits the git in use.
 *
 * @returns {Object<string, string>}
 */
function envForAnyRepo() {
  const env = { ...process.env };
  for (const name of execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n')) delete env[name];
  return env;
}

/**
 * Run `testament` with the given arguments and parse its `--json` output.
 * Never throws for what `testament` does: a missing binary, a spawn error, a timeout or unparseable
 * output are all reported as `ok: false` / `parsed: null` for the caller to
 * treat as "fall back to a local run".
 *
 * @param {string[]} argv - Arguments after `testament`
 * @param {number} timeoutMs
 * @param {{bin?: string|null, spawnSync?: function(string, string[], object): object}} [seam] - Injection seam
 * @returns {{ok: boolean, exitCode: number|null, parsed: object|null}}
 */
function runTestament(argv, timeoutMs, seam = {}) {
  const bin = 'bin' in seam ? seam.bin : resolveTestamentBin();
  if (!bin) return { ok: false, exitCode: null, parsed: null };
  const spawn = seam.spawnSync || spawnSync;
  const r = spawn(bin, argv, { env: envForAnyRepo(), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || typeof r.status !== 'number') return { ok: false, exitCode: r.status ?? null, parsed: null };
  let parsed = null;
  try { parsed = JSON.parse(r.stdout || ''); } catch { /* unparseable: caller falls back */ }
  return { ok: true, exitCode: r.status, parsed };
}

/**
 * Ask the Testament pool once to run a tier (#2733): probe, then
 * `--no-fallback --suite <tier>`. No verdict means the pool answered that it
 * can't take the run right now, or the envelope is treated
 * as malformed rather than trusted blind: the process's own exit code
 * (`run.exitCode`) and the envelope's self-reported `exit_code` must agree
 * (per `client.py`'s `Outcome.envelope()`, the two are the same value by
 * construction, so a mismatch means something corrupted the pipe between
 * them), and a pass needs a `report.counts` object while a fail needs a
 * non-empty `report.items` array — an empty `{}` on pass or an empty
 * `items` on fail is treated the same as a missing `report`, never trusted
 * as a vacuous success/failure. A verdict means Testament ran the tier.
 *
 * Progress and fallback-diagnostic lines go to `io.err` (stderr), per the
 * sprint plan's own spec ("Log to stderr" for the offload notice, "log the
 * pool error code on stderr and fall back") and matching Testament's own
 * CLI philosophy (`cli.py`'s `_run`: "stdout carries the envelope alone...
 * progress is for whoever watches the run, and stderr is where that goes").
 * The actual pass/fail verdict stays on `io.out` (stdout), alongside every
 * other result this file prints.
 *
 * @param {string} tier
 * @param {{out: {write: function(string): any}, err: {write: function(string): any}, testament?: object}} io
 * @param {{retry?: boolean, onReady?: function(): void}} [opts] - `retry`: the caller asks again
 *   after a dropped connection, so say that; `onReady`: called when the pool can take the run
 * @returns {{verdict: number|null, lost: boolean}} 0 or 1 when Testament ran the tier, null when it
 *   did not; `lost` when `retry` was given and the connection dropped
 */
function askPool(tier, io, { retry = false, onReady = () => {} } = {}) {
  const seam = io.testament || {};
  /**
   * Say why there is no verdict and what happens now.
   * @param {string} why
   * @param {string} [code] - The pool's error code
   * @returns {{verdict: null, lost: boolean}}
   */
  const noVerdict = (why, code) => {
    const lost = retry && code === 'connection_lost';
    io.err.write(`testament: ${why}; ${lost ? `asking the pool again in ${POOL_RETRY_WAIT_MS / 1000} s` : 'running locally'}\n`);
    return { verdict: null, lost };
  };
  io.err.write(`testament: probing the pool for ${tier}...\n`);
  const probe = runTestament(['run', '--probe', '--json'], 5000, seam);
  if (!probe.ok || probe.exitCode !== 0 || probe.parsed?.status !== 'ok') {
    const code = probe.parsed?.error?.code;
    return noVerdict(`pool unavailable for ${tier} (${code || 'probe failed'})`, code);
  }
  onReady();
  io.err.write(`testament: running ${tier} on the pool (this blocks until the batch finishes)...\n`);
  const run = runTestament(['run', '--no-fallback', '--suite', tier, '--json=summary'], TESTAMENT_RUN_TIMEOUT_MS, seam);
  if (!run.ok || run.parsed === null) return noVerdict(`pool run for ${tier} produced no usable report`);
  if (run.exitCode === 0 && run.parsed.exit_code === 0) {
    if (!run.parsed.report || typeof run.parsed.report !== 'object' || !run.parsed.report.counts || typeof run.parsed.report.counts !== 'object' || Object.keys(run.parsed.report.counts).length === 0) {
      return noVerdict(`pool run for ${tier} reported pass but the envelope carries no usable report`);
    }
    io.out.write(`testament: ${tier} passed on the pool (${JSON.stringify(run.parsed.report.counts)})\n`);
    return { verdict: 0, lost: false };
  }
  if (run.exitCode === 1 && run.parsed.exit_code === 1) {
    if (!run.parsed.report || !Array.isArray(run.parsed.report.items) || run.parsed.report.items.length === 0) {
      return noVerdict(`pool run for ${tier} reported failure but the envelope carries no usable report`);
    }
    const items = run.parsed.report.items.map((it) => `  ${it.id || JSON.stringify(it)}`).join('\n');
    io.out.write(`testament: ${tier} failed on the pool:\n${items}\n`);
    return { verdict: 1, lost: false };
  }
  const code = run.parsed?.error?.code;
  return noVerdict(`pool run for ${tier} exited ${run.exitCode} (${code || 'unknown'})`, code);
}

/**
 * Try to run a tier on the Testament pool. Null means "run it locally": offload
 * is bypassed (`testamentBypassReason`) or the pool gave no verdict (`askPool`).
 * After a dropped connection the pool is asked once more, a moment later
 * (#3959). That repeats nothing that counted: a dropped run has no verdict.
 *
 * @param {string} tier
 * @param {{root: string, out: {write: function(string): any}, err: {write: function(string): any}, testament?: object}} io
 * @returns {number|null} 0 or 1 when Testament ran the tier; null to run it locally
 */
function offloadTier(tier, io) {
  if (testamentBypassReason(io.root, io)) return null;
  const first = askPool(tier, io, { retry: true });
  if (!first.lost) return first.verdict;
  const sleep = io.testament?.sleep || ((ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
  sleep(POOL_RETRY_WAIT_MS);
  return askPool(tier, io).verdict;
}

/**
 * Get a tier's verdict from the pool, or the place to run it in here (#3959).
 *
 * A tier that runs here takes turns with the other wide runs on this machine
 * (`scripts/local-turn.js`). Whoever had to wait asks the pool again first, and
 * if the pool is back gives the place away at once, so that those behind it get
 * to the pool too. If the pool then fails after all, the next turn is used for a
 * local run without asking: the pool has had its chances.
 *
 * With `TANGLECLAW_NO_TESTAMENT=1` the pool is never asked, but the run takes its
 * turn like any other (#4200). CI waits for nobody. A test that brings its own
 * pool brings its own lock file or has none: it runs inside a suite that may
 * hold the machine's place itself.
 *
 * @param {string} tier
 * @param {{root: string, out: {write: function(string): any}, err: {write: function(string): any}, testament?: object,
 *   changed?: function(): string|null}} io - `changed` from `local-turn.watchTree`, when what is tested was settled earlier
 * @returns {{verdict: number|null, release: function(): any}} The pool's verdict, or null and
 *   what to call when the local run is over; 1 when the checkout changed during a wait
 */
function placeTier(tier, io) {
  const seam = io.testament;
  const file = localTurn.fileFor(io.root, seam);
  const changed = file && (io.changed || localTurn.watchTree(io.root));
  const verdict = offloadTier(tier, io);
  if (verdict === null && !file) localTurn.sayOff(io.root, seam, io.err);
  if (verdict !== null || !file) return { verdict, release: () => {} };
  const nextTurn = () => localTurn.take(file, { what: localTurn.label(`the ${tier} suite`, io.root), err: io.err, limitMs: TESTAMENT_RUN_TIMEOUT_MS, ...seam?.turn });
  let turn = nextTurn();
  if (!turn.waited) return { verdict: null, release: turn.release };
  /** Leave the place with a red verdict if the checkout is no longer what it was, or null. */
  const refusal = () => {
    const reason = localTurn.refusal({ ...turn, waited: true }, changed); // a lost pool run takes time too
    if (reason === null) return null;
    turn.release();
    io.err.write(`local run: REFUSED: ${reason}\n`);
    return { verdict: 1, release: () => {} };
  };
  const refused = refusal();
  if (refused || testamentBypassReason(io.root, io)) return refused || { verdict: null, release: turn.release };
  let gaveUp = false;
  const later = askPool(tier, io, { onReady: () => { gaveUp = turn.held && turn.release(); } }).verdict;
  if (later !== null) {
    turn.release();
    return { verdict: later, release: () => {} };
  }
  if (gaveUp) turn = nextTurn();
  return refusal() || { verdict: null, release: turn.release };
}

/** What `test_command` declares, split the way the recorder splits it. */
const DECLARED_SUITE = Object.freeze(['--test', '--test-reporter=junit', '--test-reporter-destination={junit_xml}', 'test/*.test.js']);

/** The stages `main` accepts, in the order the pyramid lists them. */
const STAGES = Object.freeze(['1', '2', '3', '4', '5', 'soak', 'all']);

/**
 * A `*soak*.test.js` file, by the one naming convention every soak/chaos
 * suite in this repo actually uses (verified against `git ls-files`: exactly
 * the 17 files this matches, nothing else) — never by tier, since the
 * ledger classifies by what a file DOES at run time, not by what it is
 * named, and these 17 span the small, medium and large tiers (#3488).
 */
const SOAK_PATTERN = /soak/i;

/**
 * @param {string} file - A repo-relative test file path
 * @returns {boolean}
 */
function isSoakFile(file) {
  return SOAK_PATTERN.test(path.basename(file));
}

/**
 * Drop every `*soak*.test.js` file from a tier's list (#3488): PR CI runs
 * the tiers with this applied, so the 17 soak/chaos suites — the long
 * serial tail `.github/workflows/soak-nightly.yml` and `release.yml` cover
 * instead — never ride a PR's wall-clock.
 *
 * @param {string[]} files
 * @returns {string[]}
 */
function excludeSoakFiles(files) {
  return files.filter((f) => !isSoakFile(f));
}

/**
 * Every `*soak*.test.js` file across all three tiers, for the `soak` stage
 * (#3488) — the nightly/release-only counterpart to `excludeSoakFiles`.
 *
 * @param {string} ledgerPath - Path to `test/tiers.json`
 * @returns {string[]}
 */
function soakFiles(ledgerPath) {
  const ledger = tiers.loadLedger(ledgerPath);
  return [...ledger.small, ...ledger.medium, ...ledger.large].filter(isSoakFile);
}

/**
 * Take this shard's slice of `files` (#3488, "2x large" in CI): a stable,
 * deterministic partition by index — so a file's shard never depends on run
 * order — rather than a byte range, so adding or removing a file shifts at
 * most that file's own neighbors' totals, never the whole partition.
 *
 * @param {string[]} files
 * @param {{index: number, total: number}} shard - 1-indexed `index`
 * @returns {string[]}
 */
function shardFiles(files, shard) {
  return files.filter((_, i) => i % shard.total === shard.index - 1);
}

/**
 * The arguments `all` hands node: the declared `test_command` with
 * `{junit_xml}` filled in and, only when asked, the spec reporter appended
 * before the glob.
 *
 * @param {string} junitPath - Where the junit report goes
 * @param {string|null} [specPath] - Where the spec reporter goes, or null for none
 * @returns {string[]} Arguments after `node`
 */
function allArgv(junitPath, specPath = null) {
  const argv = DECLARED_SUITE.map((a) => a.replace('{junit_xml}', junitPath));
  if (specPath) argv.splice(argv.length - 1, 0, '--test-reporter=spec', `--test-reporter-destination=${specPath}`);
  return argv;
}

/**
 * The arguments a tier stage hands node: the guard and the timeout for a
 * guarded tier, the reporters, then the tier's files from the ledger.
 *
 * @param {string} tier - `small` | `medium` | `large`
 * @param {string[]} files - The tier's files, repo-relative
 * @param {string} junitPath - Where the junit report goes
 * @param {string|null} [specPath] - Where the spec reporter goes, or null for none
 * @returns {string[]} Arguments after `node`
 */
function tierArgv(tier, files, junitPath, specPath = null) {
  const argv = ['--test'];
  if (PRELOAD_OF_TIER[tier]) argv.push('--require', PRELOAD_OF_TIER[tier]);
  argv.push(`--test-timeout=${TIMEOUT_OF_TIER[tier]}`);
  argv.push('--test-reporter=junit', `--test-reporter-destination=${junitPath}`);
  if (specPath) argv.push('--test-reporter=spec', `--test-reporter-destination=${specPath}`);
  argv.push(...files);
  return argv;
}

/**
 * Parse every tracked `.js` file in-process, without running any of it.
 *
 * `vm.Script` compiles the text as a classic script, which is what every
 * tracked file here is (CommonJS modules and browser scripts); a syntax error
 * is thrown with the file name. One process for the whole tree: a `node
 * --check` per file would be a thousand spawns.
 *
 * @param {string[]} files - Repo-relative paths
 * @param {{readFile?: function(string): string}} [io] - Injection seam
 * @returns {{ok: boolean, output: string}}
 */
function syntaxCheck(files, io = {}) {
  const readFile = io.readFile || ((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'));
  const bad = [];
  for (const f of files) {
    try {
      new vm.Script(readFile(f), { filename: f });
    } catch (err) {
      bad.push(`${f}: ${err.message}`);
    }
  }
  return {
    ok: bad.length === 0,
    output: bad.length === 0 ? `${files.length} tracked .js files parse` : bad.join('\n')
  };
}

/**
 * Every tracked `.js` file, as git lists it.
 *
 * @param {string} root - The repository
 * @returns {string[]} Repo-relative paths
 */
function trackedJs(root) {
  return execFileSync('git', ['ls-files', '-z', '--', '*.js'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
}

/**
 * A console-shaped sink that keeps what a step writes, so the stage prints it
 * only when the step failed.
 *
 * @returns {{log: function(string): void, error: function(string): void, write: function(string): any, text: function(): string}}
 */
function sink() {
  const lines = [];
  return {
    log: (s) => lines.push(String(s)),
    error: (s) => lines.push(String(s)),
    write: (s) => { lines.push(String(s).replace(/\n$/, '')); return true; },
    text: () => lines.join('\n')
  };
}

/**
 * The steps of Stage 1. Bound to this repository, not to a `root` a caller
 * passes: the syntax step reads the files git tracks here, and the ledger
 * step is `test-tiers --check`, which measures the suite under this
 * repository's `test/` whatever ledger path it is handed. A stage that could
 * be pointed at another checkout and silently check this one instead would
 * be worse than one that cannot be pointed at all.
 *
 * @param {{hygieneGuardsExists?: function(): boolean,
 *   requireHygieneGuards?: function(): {main: function(string[], object): number}}} [io] -
 *   Test seam for the optional hygiene-guards step (#3488 PRR-A): both
 *   default to the real `fs.existsSync(scripts/hygiene-guards.js)` /
 *   `require('./hygiene-guards')` when omitted, so production behavior
 *   (`runStatic`, which calls this with no `io`) is unchanged. Lets a test
 *   prove both the absent and the present/executed branch without ever
 *   creating, overwriting or unlinking the real file. Every OTHER key on
 *   `io` (PRR-A Round 3, #3490) is forwarded as-is to the real barrel's own
 *   `main(['--check'], io)` call, alongside `stdout` — production calls
 *   this with no `io` at all, so that forwarded remainder is `{}` and
 *   behavior is unchanged; a test can use it to drive a REAL underlying
 *   guard (via its own documented `io` contract: `root`, `listDir`,
 *   `readFile`, `ledger`, `tests`, `baselinePath`, …) to a real violation
 *   through the real composed step, rather than a fake double.
 * @returns {Array<{name: string, run: function(): {ok: boolean, output: string}}>}
 */
function staticSteps(io = {}) {
  const root = ROOT;
  const { hygieneGuardsExists: _hgExists, requireHygieneGuards: _reqHg, ...guardIo } = io;
  const hygieneGuardsExists = io.hygieneGuardsExists || (() => fs.existsSync(path.join(root, 'scripts', 'hygiene-guards.js')));
  const requireHygieneGuards = io.requireHygieneGuards || (() => require('./hygiene-guards'));
  return [
    { name: 'syntax', run: () => syntaxCheck(trackedJs(root)) },
    {
      name: 'conflict markers',
      run: () => { const out = sink(); const code = conflictMarkers.main([root], out); return { ok: code === 0, output: out.text() }; }
    },
    {
      name: 'strict assertions',
      run: () => { const r = assertStrict.scan(path.join(root, 'test'), root); return { ok: r.offenders.length === 0, output: assertStrict.report(r) }; }
    },
    {
      name: 'CLAUDE.md block',
      run: () => {
        // Required here, not at the top: it loads the store, which Stage 2
        // onward never needs.
        const sync = require('./sync-claude-md-block');
        const out = sink();
        const code = sync.main(['--file', path.join(root, 'CLAUDE.md')], out);
        return { ok: code === 0, output: out.text() };
      }
    },
    {
      name: 'tiers ledger',
      run: () => { const out = sink(); const code = tiers.main(['--check'], { stdout: out, ledgerPath: path.join(root, 'test', 'tiers.json') }); return { ok: code === 0, output: out.text() }; }
    },
    {
      name: 'dead exports',
      run: () => { const out = sink(); const code = deadExports.main(['--check'], { stdout: out }); return { ok: code === 0, output: out.text() }; }
    },
    {
      name: 'static ring',
      run: () => {
        const r = runNode(['--test', ...STATIC_RING], root, 'pipe');
        return { ok: r.status === 0, output: `${r.stdout || ''}${r.stderr || ''}`.trim() };
      }
    },
    // #3488: an optional seam for a repo hygiene guard owned elsewhere
    // (W1-C, scripts/hygiene-guards.js). Absent today — this step is simply
    // not in the list until that file lands, so this car and that one land
    // with zero conflict either order. Once present, its own `main(argv,
    // io)` contract matches every other step here that gates on a real
    // check: `['--check']` for argv (PRR-A Round 3, #3490 — an empty argv
    // runs every guard in report-only mode, which always exits 0 and never
    // gates anything), `{ ...guardIo, stdout: out }` for io (the seam's own
    // remainder, `{}` in production — see this function's own JSDoc), exit
    // 0 for pass.
    ...(hygieneGuardsExists() ? [{
      name: 'hygiene guards',
      run: () => {
        const guards = requireHygieneGuards();
        const out = sink();
        const code = guards.main(['--check'], { ...guardIo, stdout: out });
        return { ok: code === 0, output: out.text() };
      }
    }] : [])
  ];
}

/**
 * Run node with the given arguments in the repository, as a top-level runner
 * rather than a subtest of whatever test is running this script, and without
 * a hook's git variables (`envForAnyRepo`): tests make repositories of their own.
 *
 * @param {string[]} argv - Arguments after `node`
 * @param {string} root - Working directory
 * @param {'inherit'|'pipe'} stdio - Whether the child's output streams through or is captured
 * @returns {{status: number|null, stdout?: string, stderr?: string}}
 */
function runNode(argv, root, stdio) {
  const env = envForAnyRepo();
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, argv, { cwd: root, env, stdio: ['ignore', stdio, stdio], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Run Stage 1 against this repository and print one line per step.
 *
 * @param {{write: function(string): any}} out - Where the lines go
 * @returns {number} 0 when every step passed, 1 otherwise
 */
function runStatic(out) {
  const t0 = Date.now();
  let failed = 0;
  for (const step of staticSteps()) {
    const s0 = Date.now();
    let r;
    try {
      r = step.run();
    } catch (err) {
      r = { ok: false, output: err.stack || String(err) };
    }
    out.write(`  ${r.ok ? 'ok  ' : 'FAIL'} ${step.name} (${Date.now() - s0} ms)\n`);
    if (!r.ok) {
      failed++;
      out.write(`${r.output.replace(/^/gm, '       ')}\n`);
    }
  }
  out.write(`stage 1 (static): ${Date.now() - t0} ms, ${failed === 0 ? 'green' : `${failed} step(s) red`}\n`);
  return failed === 0 ? 0 : 1;
}

/**
 * Run a `node --test` stage, then reconcile its report with the runner's
 * summary and print both.
 *
 * @param {string} label - What the stage is, for the lines it prints
 * @param {string[]} argv - Arguments after `node`
 * @param {{root: string, junitPath: string, specPath: string|null, out: {write: function(string): any}, shown?: string}} io
 *   `shown` is the command line to print in place of the full argv, for a
 *   tier whose hundreds of file names are already the ledger's
 * @returns {number} 0 when node exited 0 and the reconciliation is green, 1 otherwise
 */
function runSuite(label, argv, io) {
  io.out.write(`${label}: node ${io.shown || argv.join(' ')}\n`);
  const t0 = Date.now();
  const r = runNode(argv, io.root, 'inherit');
  const ms = Date.now() - t0;
  io.out.write(`${label}: ${ms} ms, node exit ${r.status}\n`);
  if (!fs.existsSync(io.junitPath)) {
    io.out.write(`REFUSED: no junit report at ${io.junitPath}: the run certified nothing\n`);
    return 1;
  }
  const junitXml = fs.readFileSync(io.junitPath, 'utf8');
  const summaryText = io.specPath && io.specPath !== 'stdout' ? fs.readFileSync(io.specPath, 'utf8') : junitXml;
  const verdict = results.reconcileText(junitXml, summaryText);
  io.out.write(`${results.formatReconciliation(verdict)}\n`);
  io.out.write(`junit: ${io.junitPath}\n`);
  return r.status === 0 && verdict.ok ? 0 : 1;
}

/**
 * Parse argv into the stage and its options.
 *
 * @param {string[]} argv - Arguments after the script name
 * @returns {{stage: string, junitPath: string|null, specPath: string|null, base: string|null,
 *   excludeSoak: boolean, shard: ({index: number, total: number}|null)}}
 */
function parseArgs(argv) {
  const [stage, ...rest] = argv;
  if (!STAGES.includes(stage)) {
    throw new Error('usage: test-stage.js <1|2|3|4|5|soak|all> [--junit <path>] [--spec <path|stdout>] '
      + '[--base <ref>] [--exclude-soak] [--shard <i>/<n>]');
  }
  const parsed = { stage, junitPath: null, specPath: null, base: null, excludeSoak: false, shard: null };
  for (let i = 0; i < rest.length;) {
    const flag = rest[i];
    if (flag === '--exclude-soak' && ['3', '4', '5'].includes(stage)) {
      parsed.excludeSoak = true;
      i += 1;
      continue;
    }
    const value = rest[i + 1];
    if (flag === '--junit' && value) parsed.junitPath = path.resolve(value);
    else if (flag === '--spec' && value) parsed.specPath = value === 'stdout' ? 'stdout' : path.resolve(value);
    else if (flag === '--base' && value && stage === '2') parsed.base = value;
    else if (flag === '--shard' && value && ['3', '4', '5'].includes(stage)) {
      const m = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
      if (!m || Number(m[1]) > Number(m[2])) throw new Error(`--shard requires <i>/<n>, 1-indexed and i <= n, got ${value}`);
      parsed.shard = { index: Number(m[1]), total: Number(m[2]) };
    } else throw new Error(`unknown or incomplete argument: ${flag}`);
    i += 2;
  }
  return parsed;
}

/**
 * Run one stage and return the process exit code.
 *
 * @param {string[]} argv - Arguments after the script name
 * @param {{stdout?: {write: function(string): any}, stderr?: {write: function(string): any}, root?: string, touchedIo?: object, testament?: object, changed?: function(): string|null}} [io] - Injection seam: `root` runs
 *   the test-running stages (2, 3, 4, 5, `all`) against another checkout, which is how the runner is
 *   proved on a fixture repository; `touchedIo` replaces Stage 2's git and file system (`test-touched.repoIo`);
 *   `stderr` is where stages 3-5 route Testament offload progress/fallback diagnostics (`placeTier`),
 *   and every run of tests says whom it waits for (`scripts/local-turn.js`);
 *   `testament` is a test's own pool (`bin`, `spawnSync`, `sleep`) and place (`lockFile`, `turn`);
 *   `changed` is Stage 2's watch on the checkout, when it hands its tests to stage 3;
 *   Stage 1 is bound to this repository (see `staticSteps`)
 * @returns {number} 0 green, 1 red, 2 usage
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const errOut = io.stderr || process.stderr;
  const root = io.root || ROOT;
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    out.write(`${err.message}\n`);
    return 2;
  }
  if (parsed.stage === '1') {
    if (path.resolve(root) !== ROOT) {
      out.write('stage 1 runs only against this repository and cannot be pointed at another checkout\n');
      return 2;
    }
    return runStatic(out);
  }
  if (parsed.stage === '2') {
    return touched.stage2({ base: parsed.base || 'origin/main', run: true, explain: false, junitPath: parsed.junitPath }, { stdout: out, stderr: errOut, root, io: io.touchedIo, testament: io.testament });
  }
  const junitPath = parsed.junitPath || path.join(os.tmpdir(), `tc-test-stage-${parsed.stage}-${process.pid}.xml`);
  const turnIo = { root, err: errOut, seam: io.testament };
  if (parsed.stage === 'all') {
    return localTurn.inTurn('the whole suite', () => runSuite('all (the declared suite)', allArgv(junitPath, parsed.specPath), { root, junitPath, specPath: parsed.specPath, out }), () => 1, turnIo);
  }
  if (parsed.stage === 'soak') {
    // The nightly/release-only counterpart to `--exclude-soak`: every
    // soak/chaos file, wherever its tier ledger entry puts it, run with the
    // large tier's own guard-free, long-timeout shape (#3488) — these files
    // do real subprocess/I/O work by design.
    const files = soakFiles(path.join(root, 'test', 'tiers.json'));
    if (files.length === 0) {
      // #3488 PRR-B: a stage that certified nothing must never report green —
      // an empty selection used to return 0 here, which a downstream
      // aggregate that only audits reports it actually received cannot tell
      // apart from "ran, all passed."
      out.write('stage soak: REFUSED: the ledger lists no *soak*.test.js files — never report a stage that certified nothing as green\n');
      return 1;
    }
    const specPath = parsed.specPath === null ? 'stdout' : parsed.specPath;
    const nodeArgv = tierArgv('large', files, junitPath, specPath);
    return localTurn.inTurn('the soak tests', () => runSuite(`stage soak (${files.length} files, no spawn/exec guard, --test-timeout=${LARGE_TIMEOUT_MS})`,
      nodeArgv, { root, junitPath, specPath, out }), () => 1, turnIo);
  }
  const tier = TIER_OF_STAGE[parsed.stage];
  let files = tiers.loadLedger(path.join(root, 'test', 'tiers.json'))[tier];
  if (parsed.excludeSoak) files = excludeSoakFiles(files);
  if (parsed.shard) files = shardFiles(files, parsed.shard);
  const shardLabel = parsed.shard ? `, shard ${parsed.shard.index}/${parsed.shard.total}` : '';
  const soakLabel = parsed.excludeSoak ? ', soak excluded' : '';
  if (files.length === 0) {
    // #3488 PRR-B: never hand node an empty file list (it would discover
    // the whole suite, not this tier) — but a selection that certifies
    // nothing must also never report green. A silent `return 0` here, with
    // no junit written, is indistinguishable from "ran, all passed" to a
    // downstream aggregate that only audits reports it actually received
    // (a missing file, not a failing one). REFUSE loudly instead: a
    // misconfigured --shard total, or a future ledger change that empties
    // a tier, fails the job rather than silently certifying nothing.
    out.write(`stage ${parsed.stage} (${tier}${shardLabel}${soakLabel}): REFUSED: the configured selection has no files to run — never report a stage that certified nothing as green\n`);
    return 1;
  }
  const place = placeTier(tier, { root, out, err: errOut, testament: io.testament, changed: io.changed });
  if (place.verdict !== null) return place.verdict;
  const specPath = parsed.specPath === null ? 'stdout' : parsed.specPath;
  const guard = GUARD_OF_TIER[tier]
    ? `, guard ${GUARD_OF_TIER[tier]}, --test-timeout=${TIMEOUT_OF_TIER[tier]}`
    : `, no spawn/exec guard, --test-timeout=${TIMEOUT_OF_TIER[tier]}`;
  const nodeArgv = tierArgv(tier, files, junitPath, specPath);
  const shown = `${nodeArgv.slice(0, nodeArgv.length - files.length).join(' ')} <${files.length} files: test/tiers.json ${tier}${shardLabel}${soakLabel}>`;
  try {
    return runSuite(`stage ${parsed.stage} (${tier}, ${files.length} files${guard}${shardLabel}${soakLabel})`, nodeArgv, { root, junitPath, specPath, out, shown });
  } finally {
    place.release();
  }
}

module.exports = {
  STATIC_RING, GUARDED_TIMEOUT_MS, LARGE_TIMEOUT_MS, TIMEOUT_OF_TIER, TIER_OF_STAGE, GUARD_OF_TIER, PRELOAD_OF_TIER, DECLARED_SUITE, STAGES,
  TESTAMENT_RUN_TIMEOUT_MS, POOL_RETRY_WAIT_MS, SOAK_PATTERN,
  allArgv, tierArgv, syntaxCheck, trackedJs, staticSteps, runStatic, runSuite, parseArgs, main,
  testamentBypassReason, resolveTestamentBin, envForAnyRepo, runTestament, offloadTier, placeTier,
  isSoakFile, excludeSoakFiles, soakFiles, shardFiles
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
