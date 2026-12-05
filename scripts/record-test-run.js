#!/usr/bin/env node
'use strict';

/**
 * Record the suite as Prawduct's evidence without letting Prawduct under-count
 * it (#2521).
 *
 * Prawduct's recorder counts only the `<testcase>`s beneath a top-level
 * `<testsuite>`, and node:test's junit reporter puts cases elsewhere too (see
 * `lib/test-results.js`, "Handing a report to Prawduct"). A full-suite record
 * made the ordinary way can therefore read green over a deterministic red.
 * This command is the path that cannot: it runs the suite, judges the report
 * itself, hands Prawduct a report it reads whole, and checks what Prawduct
 * wrote. Five steps, in order, and the first that does not hold refuses:
 *
 *   1. run       `scripts/suite-evidence.js --junit <raw>`, so the mode is
 *                whatever `TANGLECLAW_SUITE_EVIDENCE` selects (local: the
 *                declared suite; ci: CI's exact-head report merged with the
 *                complement). This command runs no suite of its own.
 *   2. reconcile the raw report with `lib/test-results.js`: it must be the run
 *                its summary describes, and either green or carrying only
 *                the precisely validated CI exemption for medium's own
 *                #3573-disclosed red (never anything else).
 *   3. hoist     every leaf beneath a top-level `<testsuite>`, conserving
 *                leaves, failures and skips.
 *   4. ingest    `prawduct-hook test-evidence record --from-junit <hoisted>`.
 *   5. verify    `.prawduct/.test-evidence.json`: Prawduct's passed + failed +
 *                skipped equal the report's leaves, failed equals exactly
 *                the validated exemption total (zero normally, never more),
 *                and skipped equals the report's skipped elements.
 *
 * The record names one commit and is about that commit only. The checkout must
 * be clean (tracked changes and untracked files alike; gitignored files are
 * not the tree) when the run starts; HEAD, its tree and that cleanliness are
 * read again after the suite and again just before the ingest, and any change
 * refuses; and Prawduct's own `evidence_tree`, the tree it captured at ingest,
 * must equal HEAD's tree. A run cannot be recorded against a head it did not
 * test, nor a head against a run of something else.
 *
 * Prawduct is reached only at step 4, so a refusal before it records nothing.
 * The prior `.prawduct/.test-evidence.json` is removed immediately before
 * every ingest attempt -- local or ci, green or exempt-red -- so a failed
 * attempt never leaves a stale record from a different invocation looking
 * current: after step 4, there is either no record at all (the hook never
 * wrote one, or wrote one this command did not yet verify) or the one this
 * exact invocation just wrote, never an old one standing in for it.
 * A refusal at step 5 cannot withdraw Prawduct's record; the receipt says it is
 * wrong and the command exits 1.
 *
 * Both reports are kept beside each other, named by the head commit, so what
 * was recorded can be re-read: `<keep>/<head>.raw.junit.xml` as the runner or
 * suite-evidence wrote it, and `<keep>/<head>.prawduct.junit.xml` as handed to
 * Prawduct. The raw report of the same head is removed before the run, so a
 * report left by an earlier attempt can never be read as this run's.
 *
 * Every outcome writes the receipt `.tangleclaw/test-recorder.json`: the head
 * and its tree, the mode, the runner's summary and the report's tally, both
 * reports with their sha256, what Prawduct recorded, and the verdict or the
 * refusal with its step. `.tangleclaw/*` is gitignored, so the receipt and the
 * kept reports stay on the host.
 *
 * Usage: node scripts/record-test-run.js [--keep <dir>] [--base <branch>]
 *   --keep <dir>     where the two reports go (default `.tangleclaw/test-runs`);
 *                    inside the checkout it must be gitignored, or it is refused
 *   --base <branch>  passed to suite-evidence.js; read in ci mode only
 * Exit 0 when Prawduct's record was verified; 1 on any refusal.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const results = require('../lib/test-results');
const { modeOf, BINDING_SUITE, MEDIUM_ARTIFACT_NAME, EXEMPTION_POLICY, EXEMPTION_SOURCE_NONE } = require('./suite-evidence');

const ROOT = path.join(__dirname, '..');
const SUITE_EVIDENCE = path.join(__dirname, 'suite-evidence.js');

/** The receipt, the kept reports and Prawduct's record, relative to the repository root. */
const PATHS = Object.freeze({
  keep: path.join('.tangleclaw', 'test-runs'),
  receipt: path.join('.tangleclaw', 'test-recorder.json'),
  evidence: path.join('.prawduct', '.test-evidence.json')
});

/** The steps, in the order they run; a refusal names one. */
const STEPS = Object.freeze(['run', 'reconcile', 'hoist', 'ingest', 'verify']);

/** What a refusal at each step leaves in Prawduct's record. */
const AFTER_REFUSAL = Object.freeze({
  run: 'nothing was recorded',
  reconcile: 'nothing was recorded',
  hoist: 'nothing was recorded',
  ingest: 'Prawduct refused or could not be reached: the prior evidence was already cleared before this attempt, so nothing current exists -- never the record of an earlier run',
  verify: 'the receipt marks Prawduct\'s record wrong'
});

/** A step that did not hold. */
class Refusal extends Error {
  /**
   * @param {string} step - One of {@link STEPS}, or 'args'
   * @param {string} message - Why
   */
  constructor(step, message) {
    super(message);
    this.step = step;
  }
}

/**
 * Parse argv.
 *
 * @param {string[]} argv - Arguments after the script name
 * @returns {{keep: string|null, base: string|null}}
 * @throws {Refusal} On an unknown argument or a flag with no value
 */
function parseArgs(argv) {
  const parsed = { keep: null, base: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if ((flag === '--keep' || flag === '--base') && argv[i + 1]) {
      parsed[flag.slice(2)] = argv[++i];
      continue;
    }
    throw new Refusal('args', `${flag === '--keep' || flag === '--base' ? `${flag} needs a value` : `unknown argument "${flag}"`}\n`
      + 'usage: record-test-run.js [--keep <dir>] [--base <branch>]');
  }
  return parsed;
}

/**
 * The sha256 of a file's bytes, or null when it cannot be read.
 *
 * @param {string} file - Path to the file
 * @returns {string|null}
 */
function sha256Of(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Read one line of git output.
 *
 * @param {function(string[]): {status: (number|null), stdout: string}} git - Runs git in the repository
 * @param {string[]} args - git arguments
 * @returns {string|null} The trimmed output, or null when git failed
 */
function gitLine(git, args) {
  const r = git(args);
  return r.status === 0 ? String(r.stdout).trim() : null;
}

/**
 * Read the commit the run is about: HEAD, its tree, and whether the checkout
 * holds anything else (tracked changes or untracked files; gitignored files
 * are not part of the tree).
 *
 * @param {function(string[]): {status: (number|null), stdout: string}} git - Runs git in the repository
 * @returns {{head: string|null, tree: string|null, dirty: boolean|null, changes: string}}
 */
function readCheckout(git) {
  const status = git(['status', '--porcelain', '--untracked-files=all']);
  const changes = status.status === 0 ? String(status.stdout).trim() : '';
  return {
    head: gitLine(git, ['rev-parse', 'HEAD']),
    tree: gitLine(git, ['rev-parse', 'HEAD^{tree}']),
    dirty: status.status === 0 ? changes !== '' : null,
    changes
  };
}

/**
 * Refuse unless the checkout is still exactly the clean commit the run began on.
 *
 * @param {function(string[]): {status: (number|null), stdout: string}} git - Runs git in the repository
 * @param {{head: string, tree: string}} expected - The commit the run began on
 * @param {string} when - When this is checked, for the refusal's text
 * @throws {Refusal} step 'run' when HEAD or its tree moved or the checkout is not clean
 */
function requireSameCheckout(git, expected, when) {
  const now = readCheckout(git);
  if (now.head !== expected.head || now.tree !== expected.tree) {
    throw new Refusal('run', `HEAD moved ${when}: the run began on ${expected.head} (tree ${expected.tree}) and the checkout is now ${now.head} (tree ${now.tree}), so the report is not a run of the head it would be recorded against`);
  }
  if (now.dirty !== false) {
    throw new Refusal('run', `the checkout is not clean ${when}${now.changes ? `: ${now.changes.split('\n').slice(0, 5).join('; ')}` : ' (git status failed)'}`);
  }
}

/**
 * Hold Prawduct's record to the report it was given.
 *
 * @param {{passed: number, failed: number, skipped: number}} recorded - From `.test-evidence.json`
 * @param {{testcases: number, failures: number, skipped: number, todo: number}} tally - The raw report's tally
 * @param {{fail: number, cancelled: number}} [exemption] - The validated #3573 post-merge exemption; `{fail:0, cancelled:0}` when none
 * @returns {string[]} Every disagreement, empty when the record is the report's
 */
function disagreements(recorded, tally, exemption = { fail: 0, cancelled: 0 }) {
  const out = [];
  const leaves = recorded.passed + recorded.failed + recorded.skipped;
  if (![recorded.passed, recorded.failed, recorded.skipped].every(Number.isInteger)) {
    return [`the record's counts are not integers: passed ${recorded.passed}, failed ${recorded.failed}, skipped ${recorded.skipped}`];
  }
  if (leaves !== tally.testcases) out.push(`Prawduct recorded ${leaves} leaves (passed ${recorded.passed} + failed ${recorded.failed} + skipped ${recorded.skipped}); the report holds ${tally.testcases}`);
  // With no exemption (the default, and every pre-#3573-post-merge case),
  // tolerated is 0 -- byte-for-byte the original "read as green" check.
  // With a validated exemption, Prawduct's own count is still required to
  // match EXACTLY what the exemption accounts for -- never more (a real,
  // non-exempt failure), never less (hoisting or ingest silently dropping
  // the exempt shard's own real, disclosed failures would be exactly the
  // kind of masking #3563 forbids).
  const tolerated = exemption.fail + exemption.cancelled;
  if (recorded.failed !== tolerated) {
    out.push(`Prawduct recorded failed ${recorded.failed}, not the ${tolerated} this report's validated exemption tolerates`);
  }
  if (recorded.skipped !== tally.skipped + tally.todo) out.push(`Prawduct recorded skipped ${recorded.skipped}; the report holds ${tally.skipped + tally.todo} skipped elements`);
  return out;
}

/** A canonical non-negative decimal integer: no sign, no leading zero except "0" itself. */
const COUNT_SHAPE = /^(?:0|[1-9][0-9]{0,8})$/;

/** Every raw `<property` element start, self-closing or not -- the backstop's own count. */
const PROPERTY_START_RE = /<property\b/g;
/** One `<property ...>` element, attributes in either order, self-closing or not. */
const PROPERTY_TAG_RE = /<property\b([^>]*)>/g;
/** The whole attribute blob (after stripping a trailing "/"): zero or more whitespace-led name="value" pairs, nothing else. */
const PROPERTY_BLOB_RE = /^(?:\s+[a-zA-Z_][a-zA-Z0-9_]*="[^"]*")*\s*$/;
/** One attribute pair, applied only once the blob is confirmed to be exactly a sequence of these. */
const PROPERTY_ATTR_RE = /([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"/g;

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Read the #3573 post-merge exemption contract from the one
 * `suite-evidence: binding` testsuite a ci-mode merged report carries, if
 * any -- never a global scan of every `<property>` in the document, so a
 * forged property anywhere inside an ordinary shard's own content cannot be
 * mistaken for this contract.
 *
 * Absent entirely (local mode, or an older report format predating this
 * contract): `{present: false}` -- the caller's own default, zero
 * tolerance, applies; this is the ONLY case allowed to default rather than
 * refuse, because no claim was made at all. Present but malformed in any
 * way -- more than one binding suite, a duplicate property, a missing,
 * wrong, or malformed value, a policy/source/mode mismatch -- is always
 * `{present: true, ok: false, reason}`: a claim was made and it does not
 * hold, which refuses, never defaults permissively. `mode` here is the
 * binding suite's OWN `code`/`docs` artifact-mode property (`suite-
 * evidence.js`'s `read.mode`) -- distinct from this file's own
 * `local`/`ci` `receipt.mode`, which the caller gates on separately before
 * ever calling this function.
 *
 * The binding suite legitimately carries many more properties than the 5
 * exemption fields (repository/head/tree/check/workflow/base/ledger/shard/
 * complement/read facts -- `suite-evidence.js`'s own `binding` object).
 * Every `<property>` element is parsed structurally regardless of its
 * attribute order and regardless of whether its name is one of the 5; an
 * unrecognized name is tolerated as an uninterpreted binding fact, never
 * refused. Only the element's own well-formedness (self-closing, exactly
 * `name`/`value` attributes, no attribute repeated within one element) and
 * a DUPLICATE decoded name anywhere in the suite (any name, either
 * attribute order) are refused -- a duplicate is never decidable as to
 * which copy is real, so it is never silently resolved by picking one.
 *
 * @param {string} xml - The raw merged report
 * @returns {{present: false}|{present: true, ok: true, policy: string, source: string, fail: number, cancelled: number}|{present: true, ok: false, reason: string}}
 */
function readExemption(xml) {
  const suiteRe = new RegExp(`<testsuite\\b[^>]*\\bname="${escapeRegExp(BINDING_SUITE)}"[^>]*>([\\s\\S]*?)<\\/testsuite>`, 'g');
  const suites = [...xml.matchAll(suiteRe)];
  if (suites.length === 0) return { present: false };
  if (suites.length > 1) return { present: true, ok: false, reason: `${suites.length} "${BINDING_SUITE}" testsuites found; which carries the real facts is not decidable` };
  const body = suites[0][1];

  const props = {};
  let recognized = 0;
  for (const [, rawAttrs] of body.matchAll(PROPERTY_TAG_RE)) {
    recognized++;
    const trimmed = rawAttrs.trimEnd();
    if (!trimmed.endsWith('/')) {
      return { present: true, ok: false, reason: 'a "<property>" element in the binding suite is not self-closing' };
    }
    const blob = trimmed.slice(0, -1);
    if (!PROPERTY_BLOB_RE.test(blob)) {
      return { present: true, ok: false, reason: 'a "<property>" element in the binding suite has attributes that are not a clean, double-quoted name="value" list' };
    }
    const attrs = {};
    for (const [, key, value] of blob.matchAll(PROPERTY_ATTR_RE)) {
      if (key !== 'name' && key !== 'value') {
        return { present: true, ok: false, reason: `a "<property>" element in the binding suite carries an attribute other than name/value: "${key}"` };
      }
      if (Object.hasOwn(attrs, key)) {
        return { present: true, ok: false, reason: `a "<property>" element in the binding suite repeats its own "${key}" attribute` };
      }
      attrs[key] = value;
    }
    if (!Object.hasOwn(attrs, 'name') || !Object.hasOwn(attrs, 'value')) {
      return { present: true, ok: false, reason: 'a "<property>" element in the binding suite is missing its name or value attribute' };
    }
    const name = results.decodeXml(attrs.name);
    if (Object.hasOwn(props, name)) return { present: true, ok: false, reason: `the binding suite carries more than one "${name}" property` };
    props[name] = results.decodeXml(attrs.value);
  }
  const rawCount = [...body.matchAll(PROPERTY_START_RE)].length;
  if (rawCount !== recognized) {
    return { present: true, ok: false, reason: 'the binding suite contains a "<property" occurrence that was not recognized as a well-formed, self-closing element' };
  }

  const required = ['mode', 'exempt_red_policy', 'exempt_red_source', 'exempt_red_fail', 'exempt_red_cancelled'];
  const missing = required.filter((k) => !Object.hasOwn(props, k));
  if (missing.length) return { present: true, ok: false, reason: `the binding suite is missing: ${missing.join(', ')}` };
  if (props.mode !== 'code' && props.mode !== 'docs') {
    return { present: true, ok: false, reason: `mode is ${JSON.stringify(props.mode)}, neither "code" nor "docs"` };
  }
  if (props.exempt_red_policy !== EXEMPTION_POLICY) {
    return { present: true, ok: false, reason: `exempt_red_policy is ${JSON.stringify(props.exempt_red_policy)}, not the recognized "${EXEMPTION_POLICY}"` };
  }
  if (props.mode === 'code' && props.exempt_red_source !== MEDIUM_ARTIFACT_NAME) {
    return { present: true, ok: false, reason: `mode is code but exempt_red_source is ${JSON.stringify(props.exempt_red_source)}, not "${MEDIUM_ARTIFACT_NAME}"` };
  }
  if (props.mode === 'docs' && props.exempt_red_source !== EXEMPTION_SOURCE_NONE) {
    return { present: true, ok: false, reason: `mode is docs but exempt_red_source is ${JSON.stringify(props.exempt_red_source)}, not "${EXEMPTION_SOURCE_NONE}"` };
  }
  if (!COUNT_SHAPE.test(props.exempt_red_fail) || !COUNT_SHAPE.test(props.exempt_red_cancelled)) {
    return { present: true, ok: false, reason: `exempt_red_fail/exempt_red_cancelled are not both canonical non-negative decimal integers: ${JSON.stringify(props.exempt_red_fail)}, ${JSON.stringify(props.exempt_red_cancelled)}` };
  }
  if (props.mode === 'docs' && (props.exempt_red_fail !== '0' || props.exempt_red_cancelled !== '0')) {
    return { present: true, ok: false, reason: `mode is docs but exempt_red_fail/exempt_red_cancelled are not both "0" (${JSON.stringify(props.exempt_red_fail)}, ${JSON.stringify(props.exempt_red_cancelled)}); docs mode has no medium shard and therefore no legitimate nonzero exemption` };
  }
  return {
    present: true, ok: true, policy: props.exempt_red_policy, source: props.exempt_red_source,
    fail: Number(props.exempt_red_fail), cancelled: Number(props.exempt_red_cancelled)
  };
}

/**
 * Run the five steps and write the receipt.
 *
 * The seams exist for the tests; a caller on the command line reaches none of
 * them.
 *
 * @param {string[]} argv - Arguments after the script name
 * @param {object} [io] - Injection seams
 * @param {{write: function(string): any}} [io.stdout] - Where the lines go
 * @param {Object<string, string|undefined>} [io.env] - The environment, passed to suite-evidence.js
 * @param {string} [io.root] - The repository root the paths are under
 * @param {function(string[]): {status: (number|null), stdout: string}} [io.git] - Runs git in the repository
 * @param {function(string[], Object<string, string|undefined>): {status: (number|null), error?: Error}} [io.runSuiteEvidence] - Runs suite-evidence.js with these arguments
 * @param {function(string[]): {status: (number|null), stdout?: string, stderr?: string, error?: Error}} [io.runPrawduct] - Runs prawduct-hook with these arguments
 * @param {function(): Date} [io.now] - The clock
 * @returns {number} The exit code
 */
function recordTestRun(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const env = io.env || process.env;
  const root = io.root || ROOT;
  const git = io.git || ((args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }));
  const runSuiteEvidence = io.runSuiteEvidence
    || ((args, childEnv) => spawnSync(process.execPath, [SUITE_EVIDENCE, ...args], { cwd: root, env: childEnv, stdio: 'inherit' }));
  const runPrawduct = io.runPrawduct
    || ((args) => spawnSync('prawduct-hook', args, { cwd: root, encoding: 'utf8' }));
  const now = io.now || (() => new Date());

  const receipt = {
    head: null, tree: null, dirty: null, mode: null, summary: null, tally: null, exemption: null,
    raw: null, hoisted: null, prawduct: null, verdict: 'refused', refusal: null, written_at: null
  };
  const receiptPath = path.join(root, PATHS.receipt);
  const finish = (code) => {
    receipt.written_at = now().toISOString();
    fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
    fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    out.write(`receipt: ${receiptPath}\n`);
    return code;
  };

  try {
    const parsed = parseArgs(argv);
    const start = readCheckout(git);
    receipt.head = start.head;
    receipt.tree = start.tree;
    receipt.dirty = start.dirty;
    if (!receipt.head || !receipt.tree) throw new Refusal('run', 'git could not read HEAD and its tree');
    if (start.dirty !== false) {
      throw new Refusal('run', `the checkout is not clean before the run${start.changes ? `: ${start.changes.split('\n').slice(0, 5).join('; ')}` : ' (git status failed)'}; commit or remove the changes, since a record names a commit and a dirty tree is not one`);
    }
    const expected = { head: receipt.head, tree: receipt.tree };

    // 1. run
    try {
      receipt.mode = modeOf(env);
    } catch (err) {
      throw new Refusal('run', err.message);
    }
    const keep = path.resolve(root, parsed.keep || PATHS.keep);
    const keepRel = path.relative(root, keep);
    if (!keepRel.startsWith('..') && !path.isAbsolute(keepRel)) {
      // Reports written inside the checkout must be ignored by git, or they make
      // the checkout dirty and the after-suite check refuses every run.
      const probe = path.join(keepRel, `${receipt.head}.raw.junit.xml`);
      if (git(['check-ignore', '-q', '--', probe]).status !== 0) {
        throw new Refusal('args', `--keep ${parsed.keep} is inside the checkout and not ignored by git, so the reports would make it dirty; use a gitignored folder (the default ${PATHS.keep} is) or one outside the checkout`);
      }
    }
    fs.mkdirSync(keep, { recursive: true });
    const rawPath = path.join(keep, `${receipt.head}.raw.junit.xml`);
    const hoistedPath = path.join(keep, `${receipt.head}.prawduct.junit.xml`);
    fs.rmSync(rawPath, { force: true });
    fs.rmSync(hoistedPath, { force: true });
    out.write(`step 1 run: suite-evidence.js in ${receipt.mode} mode on ${receipt.head} (tree ${receipt.tree}, clean)\n`);
    const args = ['--junit', rawPath, ...(parsed.base ? ['--base', parsed.base] : [])];
    const run = runSuiteEvidence(args, env);
    if (run.error) throw new Refusal('run', `suite-evidence.js could not be started: ${run.error.message}`);
    receipt.raw = { path: rawPath, sha256: sha256Of(rawPath) };
    if (!receipt.raw.sha256) throw new Refusal('run', `suite-evidence.js wrote no report at ${rawPath} (exit ${run.status})`);
    requireSameCheckout(git, expected, 'after the suite');

    // 2. reconcile
    const rawXml = fs.readFileSync(rawPath, 'utf8');
    const judged = results.reconcileText(rawXml);
    receipt.summary = judged.summary;
    receipt.tally = judged.tally;
    out.write(`step 2 reconcile:\n${results.formatReconciliation(judged)}\n`);

    // #3573 post-merge: a ci-mode report may carry a validated, bounded
    // exemption for medium's own #3563-disclosed red -- consulted ONLY in
    // ci mode and ONLY once suite-evidence.js itself exited 0 (a nonzero
    // child exit always refuses below, exemption or not). `judged.red`'s
    // TEXT is never pattern-matched; the allowed arithmetic is explicit:
    // residual fail/cancelled (summary minus the validated exemption,
    // never negative in effect since a residual <= 0 simply isn't red)
    // and the separate "uncounted failure element" anomaly (a suite body
    // that threw before its tests ran) are recomputed independently here
    // from judged's own structured fields, and neither bypasses
    // `judged.problems`, which are never exempt.
    //
    // `judged.problems` are NEVER exempt -- checked first and alone, before
    // anything below ever touches `judged.summary`, which is `null`
    // precisely when a problem (e.g. no runner summary at all) is what's
    // wrong, not a count the exemption arithmetic could read.
    if (judged.problems.length > 0) {
      throw new Refusal('reconcile', [...judged.problems, ...judged.red].join('; '));
    }
    // A present contract is validated unconditionally -- on a GREEN report
    // too, not only a red one (#3573's own post-merge mistake: a forged or
    // mismatched claim riding a green report bypassed validation entirely
    // because it was once read only inside the red branch below).
    let exemption = { fail: 0, cancelled: 0 };
    let claimed = { present: false };
    if (receipt.mode === 'ci' && run.status === 0) {
      claimed = readExemption(rawXml);
      if (claimed.present && !claimed.ok) {
        throw new Refusal('reconcile', `the binding suite's exemption contract is invalid: ${claimed.reason}`);
      }
    }
    if (claimed.present) {
      // Checked before the generic exceeds-the-reconciled-counts check
      // below: every green summary's fail/cancelled are both 0 by
      // `reconcile()`'s own contract, so a generic `claimed.fail >
      // judged.summary.fail` would ALWAYS fire first for any nonzero
      // claim against a green report, making this branch unreachable if
      // it ran second -- a nonzero claim against green is its own,
      // distinctly-worded refusal, not an instance of "exceeds."
      if (judged.ok && (claimed.fail > 0 || claimed.cancelled > 0)) {
        throw new Refusal('reconcile', `the binding suite claims an exemption (fail ${claimed.fail}, cancelled ${claimed.cancelled}) but the reconciled report is already green; a nonzero exemption against a green summary is excessive/mismatched`);
      }
      if (claimed.fail > judged.summary.fail || claimed.cancelled > judged.summary.cancelled) {
        throw new Refusal('reconcile', `the binding suite claims an exemption (fail ${claimed.fail}, cancelled ${claimed.cancelled}) exceeding the reconciled counts (fail ${judged.summary.fail}, cancelled ${judged.summary.cancelled})`);
      }
      exemption = { fail: claimed.fail, cancelled: claimed.cancelled };
    }
    if (!judged.ok) {
      const residualFail = judged.summary.fail - exemption.fail;
      const residualCancelled = judged.summary.cancelled - exemption.cancelled;
      const uncountedFailureElements = judged.tally.failures > 0 && judged.summary.fail + judged.summary.cancelled === 0;
      if (residualFail > 0 || residualCancelled > 0 || uncountedFailureElements) {
        throw new Refusal('reconcile', [...judged.problems, ...judged.red].join('; '));
      }
      out.write(`step 2 reconcile: tolerated a validated exemption (fail ${exemption.fail}, cancelled ${exemption.cancelled}) -- every other red reason absent\n`);
    }
    receipt.exemption = exemption;
    if (run.status !== 0) throw new Refusal('run', `suite-evidence.js exited ${run.status} although its report reads green`);

    // 3. hoist
    let hoisted;
    try {
      hoisted = results.hoistToTopLevelSuites(rawXml);
    } catch (err) {
      if (err.code !== 'JUNIT_SHAPE') throw err;
      throw new Refusal('hoist', err.message);
    }
    fs.writeFileSync(hoistedPath, hoisted.xml);
    receipt.hoisted = { path: hoistedPath, sha256: sha256Of(hoistedPath), added: hoisted.added };
    out.write(`step 3 hoist: ${hoisted.added} element(s) became or were wrapped in a top-level <testsuite>; Prawduct will read ${judged.tally.testcases} leaves (it would have read ${results.prawductView(rawXml).testcases} of the raw report)\n`);

    // 4. ingest
    requireSameCheckout(git, expected, 'before the ingest');
    // Freshness is a general ingest invariant -- local or ci, green or
    // exempt-red: a failed attempt may intentionally leave NO current
    // evidence rather than preserve a leftover record from a different
    // invocation that could otherwise be mistaken for this one's.
    const evidencePath = path.join(root, PATHS.evidence);
    fs.rmSync(evidencePath, { force: true });
    const ingest = runPrawduct(['test-evidence', 'record', '--from-junit', hoistedPath]);
    if (ingest.error) throw new Refusal('ingest', `prawduct-hook could not be started: ${ingest.error.message}`);
    const exemptTotal = exemption.fail + exemption.cancelled;
    if (ingest.status === 1 && exemptTotal > 0) {
      // Exit 1 from `record --from-junit` means, and only means, a complete
      // record was already atomically written and its own failed count is
      // nonzero -- never a crash or a parse failure, both of which are exit
      // 2. Tolerated ONLY when a validated exemption already independently
      // justifies disclosed failures; step 5 remains the sole count
      // authority (disagreements() against receipt.exemption), never
      // duplicated here.
      if (!fs.existsSync(evidencePath)) {
        throw new Refusal('ingest', `prawduct-hook test-evidence record exited 1 but left no evidence record behind -- a validated exemption (fail ${exemption.fail}, cancelled ${exemption.cancelled}) was expected to tolerate disclosed failures, but nothing fresh exists to verify`);
      }
      out.write(`step 4 ingest: prawduct-hook test-evidence record --from-junit exited 1 (expected -- a validated exemption of fail ${exemption.fail}, cancelled ${exemption.cancelled} tolerates disclosed failures); record accepted, continuing to verify\n`);
    } else if (ingest.status !== 0) {
      throw new Refusal('ingest', `prawduct-hook test-evidence record exited ${ingest.status}: ${String(ingest.stderr || ingest.stdout || '').trim()}`);
    } else {
      out.write('step 4 ingest: prawduct-hook test-evidence record --from-junit accepted the report\n');
    }

    // 5. verify
    let record;
    try {
      record = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    } catch (err) {
      throw new Refusal('verify', `${PATHS.evidence} could not be read back: ${err.message}`);
    }
    receipt.prawduct = { passed: record.passed, failed: record.failed, skipped: record.skipped, command: record.command, evidence_tree: record.evidence_tree === undefined ? null : record.evidence_tree };
    // Exact match only -- a substring/contains check would accept any
    // command merely mentioning hoistedPath somewhere (a wrong invocation
    // with an extra argument, a prefix/suffix path, a second --from-junit),
    // none of which is actually the one real invocation this run made.
    const expectedCommand = `--from-junit ${hoistedPath}`;
    if (record.command !== expectedCommand) {
      throw new Refusal('verify', `${PATHS.evidence} is not the record of ${hoistedPath} (its command is ${JSON.stringify(record.command)}, expected exactly ${JSON.stringify(expectedCommand)})`);
    }
    if (record.evidence_tree !== receipt.tree) {
      throw new Refusal('verify', record.evidence_tree === undefined
        ? `${PATHS.evidence} carries no evidence_tree, so nothing ties Prawduct's record to the tree ${receipt.tree} that ran`
        : `Prawduct captured tree ${record.evidence_tree} at ingest; the run was of ${receipt.head}'s tree ${receipt.tree}`);
    }
    const wrong = disagreements(record, judged.tally, receipt.exemption);
    if (wrong.length) throw new Refusal('verify', wrong.join('; '));
    receipt.verdict = 'recorded';
    out.write(`step 5 verify: Prawduct recorded passed ${record.passed}, failed ${record.failed}, skipped ${record.skipped}: the report's ${judged.tally.testcases} leaves, all of them\n`);
    return finish(0);
  } catch (err) {
    if (!(err instanceof Refusal)) {
      // Not a step that refused but this command failing: the receipt still
      // says so, so it never keeps an earlier run's verdict beside this head.
      receipt.verdict = 'refused';
      receipt.refusal = { step: 'error', reason: err.message };
      finish(1);
      throw err;
    }
    receipt.refusal = { step: err.step, reason: err.message };
    out.write(`REFUSED at step ${err.step}: ${err.message}\n${AFTER_REFUSAL[err.step] || AFTER_REFUSAL.run}\n`);
    return finish(1);
  }
}

module.exports = { SUITE_EVIDENCE, PATHS, STEPS, Refusal, parseArgs, readCheckout, disagreements, readExemption, recordTestRun };

if (require.main === module) {
  process.exitCode = recordTestRun(process.argv.slice(2));
}
