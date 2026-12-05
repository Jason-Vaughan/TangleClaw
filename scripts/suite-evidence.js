#!/usr/bin/env node
'use strict';

/**
 * The suite command a gate could be pointed at (#2371, proposed; #2498 W4-03).
 *
 * Declared nowhere today. `.prawduct/project-state.yaml` still names
 * `node --test …` as `test_command`, and a test pins that it does. This file
 * is written so that it COULD be declared instead, at an Operator-held cutover
 * described in the activation packet, and so that declaring it changes nothing
 * until the environment says otherwise:
 *
 *   local mode (the default, with no `TANGLECLAW_SUITE_EVIDENCE` set): runs
 *   exactly today's command, `node --test --test-reporter=junit
 *   --test-reporter-destination=<junit> test/*.test.js`, argument for argument,
 *   and exits with its code. The gate records what it records today.
 *
 *   ci mode (`TANGLECLAW_SUITE_EVIDENCE=ci`): the green CI run on the exact
 *   head commit is the suite, and this command is what establishes it. Every
 *   one of the ten facts `scripts/ci-evidence.js` reads must hold for HEAD (a
 *   clean tree; HEAD on the remote; the remote's repository; the `test` check
 *   SUCCESS on the exact head; a GitHub Actions job of that commit; a push or a
 *   pull request's run of HEAD into the base; the base's tip inside HEAD; the
 *   skip ledger compiles; the complement run by this command is green; nothing
 *   moved while it ran) AND CI's real junit reports for that run must exist as
 *   the workflow's uploaded shard artifacts and be downloaded here. The shard
 *   reports and the complement's are merged into <junit> with the binding
 *   facts as `<property>` elements, and the command exits 0.
 *
 * It fails closed. Any fact that does not hold, and a shard artifact that does
 * not exist, which is the state of every run until the Operator lands the
 * workflow step the packet carries, is a named refusal: nothing is written at
 * <junit>, and the gate reads red. There is no synthetic report in any path: a
 * report whose structure is invented is not evidence.
 *
 * #3573: `.github/workflows/test.yml` (#3488) uploads one artifact PER TIER
 * SHARD -- `test-results-small`, `test-results-medium`, `test-results-large-1`,
 * `test-results-large-2` on a code-touching run, or `test-results-records`
 * alone on a docs-only run -- never the single `test-results` artifact this
 * file originally expected (that name is retired; a run that still carries it
 * is a named refusal, not a silent fallback). The expected shard SET per mode
 * is read from `scripts/require-test-reports.js`'s `expectedReports(mode)` --
 * `.github/workflows/test.yml`'s own already-reviewed definition of what a run
 * produces -- never redefined here. #3563's medium tier is required to exist
 * and be a structurally coherent report, but never required to be green: its
 * real content, failures included, is merged in verbatim and visible, exactly
 * mirroring how `test.yml`'s own `test` job already excludes
 * `needs.test-medium.result` from what fails it closed.
 *
 * `--explain` says which mode would run and why, running nothing: in ci mode
 * it reads the facts it can read without a run and names the first that
 * refuses.
 *
 * Usage: node scripts/suite-evidence.js [--junit <path>] [--base <branch>] [--explain]
 *   --junit <path>   where the junit report goes (the gate passes {junit_xml});
 *                    a file under the OS temp dir, printed, when absent
 *   --base <branch>  ci mode only: the branch HEAD is headed for, as
 *                    ci-evidence.js takes it; the remote's default when absent
 *   --explain        print the mode and, in ci mode, each fact; run nothing
 * Exit 0 in local mode when the suite passed; in ci mode only when the merged
 * report was written; always for --explain, whose answer is its text.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { execFileArgs, describeFailure } = require('../lib/exec');
const { readCheck } = require('../lib/github-checks');
const results = require('../lib/test-results');
const evidence = require('./ci-evidence');
const { allArgv } = require('./test-stage');
const { DEFAULT_LEDGER } = require('./test-skip-audit');
const { runComplement } = require('./ci-complement');
const { expectedReports } = require('./require-test-reports');

const ROOT = path.join(__dirname, '..');

/** The environment variable that selects the mode, and the one value that selects ci mode. */
const MODE_ENV = 'TANGLECLAW_SUITE_EVIDENCE';
const CI_MODE = 'ci';

/**
 * The single-job workflow's one artifact, retired by #3488's tier sharding
 * (#3573). No run has produced this name since; seeing it is a named
 * refusal, not a silent fallback to a compatibility path that cannot be
 * verified against anything real.
 */
const LEGACY_ARTIFACT_NAME = 'test-results';

/** Every real shard artifact's name starts with this, legacy name excepted. */
const ARTIFACT_NAMESPACE_PREFIX = 'test-results-';

/** #3563: required to exist and be structurally coherent, never required green. */
const MEDIUM_ARTIFACT_NAME = 'test-results-medium';

/**
 * The exemption policy's version, written as a binding fact so a downstream
 * consumer can recognize exactly which contract these numbers follow and
 * refuse rather than guess if it ever changes shape (#3573 post-merge).
 */
const EXEMPTION_POLICY = 'medium-tier-v1';

/** The `exempt_red_source` value when no shard is exempt (docs mode: no medium shard exists). */
const EXEMPTION_SOURCE_NONE = 'none';

/** The name of the testsuite that carries the binding facts in the merged report. */
const BINDING_SUITE = 'suite-evidence: binding';

/** A download's time budget: the report of a full run is a few megabytes. */
const DOWNLOAD_TIMEOUT_MS = 120000;

const ID_SHAPE = /^[1-9][0-9]{0,18}$/;

/** The ten facts of ci-evidence.js, numbered as docs/lane-ci-evidence.md numbers them, then the artifacts. */
const FACTS = Object.freeze([
  [1, 'the working tree is clean and HEAD is a commit'],
  [2, 'HEAD is on the remote'],
  [3, 'the repository is the remote\'s'],
  [4, 'the `test` check on HEAD concluded with success'],
  [5, 'the check run is a GitHub Actions job of HEAD'],
  [6, 'the workflow run tested HEAD against the base branch'],
  [7, 'the base branch\'s tip, read from GitHub, is inside HEAD'],
  [8, 'the ledger compiles'],
  ['artifact', 'CI\'s junit reports exist as the run\'s expected shard artifacts and were downloaded'],
  [9, 'the complement, run by this command, is green'],
  [10, 'nothing moved while it ran']
]);

const { Refusal } = evidence;

/** Seams for tests. */
const _internal = {
  exec: (args, timeoutMs) => execFileArgs('gh', args, { timeoutMs, maxBufferBytes: 64 * 1024 })
};

/**
 * Which mode the environment selects.
 *
 * @param {Object<string, string|undefined>} env - The process environment
 * @returns {'local'|'ci'} The mode
 */
function modeOf(env) {
  const value = env[MODE_ENV];
  if (value === undefined || value === '') return 'local';
  if (value === CI_MODE) return CI_MODE;
  throw new Refusal(`${MODE_ENV} is "${value}", which selects no mode: unset it for the local suite, or set it to "${CI_MODE}"`);
}

/**
 * Parse argv.
 *
 * @param {string[]} argv - Arguments after the script name
 * @returns {{junitPath: string|null, base: string|null, explain: boolean}}
 */
function parseArgs(argv) {
  const parsed = { junitPath: null, base: null, explain: false };
  const usage = 'usage: suite-evidence.js [--junit <path>] [--base <branch>] [--explain]';
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--explain') { parsed.explain = true; continue; }
    if ((flag === '--junit' || flag === '--base') && argv[i + 1]) {
      if (flag === '--junit') parsed.junitPath = path.resolve(argv[++i]);
      else parsed.base = argv[++i];
      continue;
    }
    throw new Refusal(`${flag === '--junit' || flag === '--base' ? `${flag} needs a value` : `unknown argument "${flag}"`}\n${usage}\n`
      + 'the mode comes from the environment, and every fact of ci mode is read, never typed');
  }
  return parsed;
}

/**
 * The shard artifact names a run in `mode` is expected to carry -- the `.xml`
 * file names `require-test-reports.js` names, with the suffix stripped:
 * those are the exact names `.github/workflows/test.yml` uploads each as.
 *
 * @param {'docs'|'code'} mode
 * @returns {string[]}
 */
function shardArtifactNames(mode) {
  return expectedReports(mode).map((f) => f.replace(/\.xml$/, ''));
}

/**
 * Whether `name` is this script's concern at all: the retired legacy name, or
 * one of the real sharded names. The trailing hyphen in the prefix matters --
 * without it, the bare legacy name would itself satisfy a prefix test and
 * the two could never be told apart.
 *
 * @param {string} name
 * @returns {boolean}
 */
function isInArtifactNamespace(name) {
  return name === LEGACY_ARTIFACT_NAME || name.startsWith(ARTIFACT_NAMESPACE_PREFIX);
}

/**
 * Read one object from the GitHub API through `gh`.
 *
 * @param {string} apiPath - The path after `api`
 * @returns {Promise<{ok: true, value: *}|{ok: false, reason: string}>}
 */
async function ghRead(apiPath) {
  const r = await _internal.exec(['api', apiPath, '--paginate', '--slurp'], 10000);
  if (r.exitCode !== 0) return { ok: false, reason: describeFailure(r, 'gh api') };
  try {
    return { ok: true, value: JSON.parse(r.stdout) };
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return { ok: false, reason: 'gh answered with something that is not JSON' };
  }
}

/**
 * Validate and flatten `--paginate --slurp`'s one JSON array of per-page
 * `{total_count, artifacts}` objects into one artifact list (#3573).
 *
 * `--paginate` alone, on this endpoint (a top-level OBJECT, not a bare
 * array), emits one JSON document per page concatenated with no separator --
 * unparseable by a single `JSON.parse`. `--slurp` wraps every page into one
 * JSON array instead, which this function is the one reader of. Validated
 * BEFORE any artifact-name filtering: a page that is not the expected shape,
 * pages that disagree on `total_count`, a flattened count that does not
 * match that agreed total, two artifacts sharing an id across pages, or an
 * individual artifact RECORD that is not an object, has no valid positive
 * safe-integer id, or no non-empty string name, are all refused here,
 * closed -- a pagination- or record-level problem is never allowed to reach
 * namespace or mode logic looking like a clean, if short, list.
 *
 * @param {*} pages - The slurped array, parsed
 * @returns {{ok: true, value: {total_count: number, artifacts: object[]}}|{ok: false, reason: string}}
 */
function flattenArtifactPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { ok: false, reason: 'GitHub answered with something that holds no page of artifacts' };
  }
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page || typeof page !== 'object' || !Number.isInteger(page.total_count) || !Array.isArray(page.artifacts)) {
      return { ok: false, reason: `page ${i + 1} of ${pages.length} is not a {total_count, artifacts} object` };
    }
  }
  const totals = new Set(pages.map((p) => p.total_count));
  if (totals.size > 1) {
    return { ok: false, reason: `the pages disagree on their own total_count: ${[...totals].join(', ')}` };
  }
  const [total_count] = totals;
  // Every raw record is validated BEFORE projection -- the fields namespace
  // filtering and mode inference touch (id, name) must never reach them
  // malformed. A record of unknown provenance refuses here regardless of
  // whether it would later turn out to be in-namespace or not; "ignored"
  // in this module means a real, well-shaped artifact outside the
  // test-results namespace, never a record this shape check can't trust.
  const raw = pages.flatMap((p) => p.artifacts);
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      return { ok: false, reason: `artifact record ${i + 1} of ${raw.length} is not an object: ${JSON.stringify(a)}` };
    }
    // isSafeInteger, not isInteger: an id JSON numeric precision can no
    // longer preserve exactly must never pass as if it identified anything.
    if (!Number.isSafeInteger(a.id) || a.id <= 0) {
      return { ok: false, reason: `artifact record ${i + 1} of ${raw.length} has no valid positive integer id: ${JSON.stringify(a.id)}` };
    }
    if (typeof a.name !== 'string' || a.name.length === 0) {
      return { ok: false, reason: `artifact record ${i + 1} of ${raw.length} (id ${a.id}) has no valid non-empty string name: ${JSON.stringify(a.name)}` };
    }
  }
  const artifacts = raw.map((a) => ({
    id: a.id, name: a.name, expired: a.expired, size_in_bytes: a.size_in_bytes,
    workflow_run: { id: a.workflow_run && a.workflow_run.id, head_sha: a.workflow_run && a.workflow_run.head_sha }
  }));
  if (artifacts.length !== total_count) {
    return { ok: false, reason: `the flattened artifact list holds ${artifacts.length} entries, not the agreed total_count ${total_count}` };
  }
  const ids = artifacts.map((a) => a.id);
  const dupe = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dupe !== undefined) {
    return { ok: false, reason: `artifact id ${dupe} appears more than once across the paginated list: a pagination-level duplicate, not a named-artifact one` };
  }
  return { ok: true, value: { total_count, artifacts } };
}

/**
 * Read the artifacts of a workflow run from GitHub, paginated correctly.
 *
 * @param {string} repo - `owner/name`
 * @param {string} workflowRunId - The workflow run's id
 * @returns {Promise<{ok: true, value: object}|{ok: false, reason: string}>}
 */
async function readArtifacts(repo, workflowRunId) {
  const read = await ghRead(`repos/${repo}/actions/runs/${workflowRunId}/artifacts`);
  if (!read.ok) return read;
  return flattenArtifactPages(read.value);
}

/**
 * Download one artifact of a workflow run into a folder, through `gh`, which
 * unpacks it.
 *
 * @param {string} repo - `owner/name`
 * @param {string} workflowRunId - The workflow run's id
 * @param {string} name - The artifact's name
 * @param {string} dir - The folder to unpack into
 * @returns {Promise<{ok: true}|{ok: false, reason: string}>}
 */
async function downloadArtifact(repo, workflowRunId, name, dir) {
  const r = await _internal.exec(['run', 'download', workflowRunId, '-R', repo, '-n', name, '-D', dir], DOWNLOAD_TIMEOUT_MS);
  if (r.exitCode !== 0) return { ok: false, reason: describeFailure(r, 'gh run download') };
  return { ok: true };
}

/**
 * Infer which mode a run's artifacts belong to from the namespace-scoped
 * names actually present, and return the expected shard list for it.
 *
 * Never reads a workflow output (`precheck`'s `docs_only` is not visible to
 * this post-hoc, REST-only script) -- the artifact set itself is the only
 * fact available, and it is read, never guessed. The retired legacy name is
 * named explicitly when present, rather than left to read as a generic
 * mismatch.
 *
 * @param {string[]} namesInNamespace - Every `test-results`-namespace artifact name present (may repeat)
 * @returns {{mode: 'docs'|'code', expected: string[]}}
 * @throws {Refusal} When the present set matches neither candidate exactly
 */
function inferMode(namesInNamespace) {
  const present = new Set(namesInNamespace);
  if (present.has(LEGACY_ARTIFACT_NAME)) {
    throw new Refusal(`\`${LEGACY_ARTIFACT_NAME}\` is the retired single-artifact name: no shard-mode candidate set includes it, `
      + 'and the single-artifact fallback was explicitly dropped once the workflow sharded (#3488/#3573) -- present: '
      + `${[...present].sort().join(', ') || '(none)'}`);
  }
  const docs = shardArtifactNames('docs');
  const code = shardArtifactNames('code');
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  const presentList = [...present];
  if (sameSet(presentList, docs)) return { mode: 'docs', expected: docs };
  if (sameSet(presentList, code)) return { mode: 'code', expected: code };
  throw new Refusal('the test-results-namespace artifacts on this run match neither candidate shard set -- '
    + `present: ${presentList.sort().join(', ') || '(none)'}; docs mode expects exactly: ${docs.join(', ')}; `
    + `code mode expects exactly: ${code.join(', ')}`);
}

/**
 * Hold the run's artifacts to carrying every expected shard's report: each
 * expected name present exactly once, of this workflow run and this commit,
 * not expired, not empty. Applied identically to every shard, medium
 * included -- medium's EXEMPTION from being green is a content question,
 * decided later from its downloaded report, never from its identity here.
 *
 * @param {object[]} artifacts - The flattened, already pagination-validated list
 * @param {{workflowRunId: string}} check - Output of `evidence.requireCheck`
 * @param {string} head - HEAD's full id
 * @param {string[]} expectedNames - The exact shard names this mode requires
 * @returns {{id: string, name: string, sizeInBytes: number}[]} In `expectedNames` order
 */
function requireShardArtifacts(artifacts, check, head, expectedNames) {
  const at = `workflow run ${check.workflowRunId}`;
  return expectedNames.map((name) => {
    const named = artifacts.filter((a) => a && a.name === name);
    if (named.length === 0) {
      throw new Refusal(`no artifact named \`${name}\` on ${at}: the workflow uploads none until the Operator lands the packet's upload step, `
        + 'so that shard\'s report cannot be read and nothing stands in for it');
    }
    if (named.length > 1) throw new Refusal(`${named.length} artifacts named \`${name}\` on ${at}: which is that shard's report is not decidable`);
    const [artifact] = named;
    if (artifact.expired === true) throw new Refusal(`the \`${name}\` artifact of ${at} has expired: GitHub no longer holds that shard's report`);
    if (!artifact.workflow_run || String(artifact.workflow_run.id) !== check.workflowRunId) {
      throw new Refusal(`the \`${name}\` artifact answered belongs to another workflow run than ${at}`);
    }
    if (artifact.workflow_run.head_sha !== head) {
      throw new Refusal(`the \`${name}\` artifact of ${at} is of another commit (${String(artifact.workflow_run.head_sha)}), not of HEAD`);
    }
    if (!Number.isInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0) throw new Refusal(`the \`${name}\` artifact of ${at} is empty`);
    if (!ID_SHAPE.test(String(artifact.id))) throw new Refusal(`the \`${name}\` artifact of ${at} was read without an id`);
    return { id: String(artifact.id), name, sizeInBytes: artifact.size_in_bytes };
  });
}

/**
 * Hold a junit report to being the coherent report of one run, and -- unless
 * `allowRed` -- to carrying no failure.
 *
 * `allowRed` exists for exactly one caller: the medium shard (#3563), which
 * must be real, structurally coherent evidence (the identity holds, a real
 * summary exists) without being required green -- its disclosed failures
 * are preserved, never erased, normalized, or silently absorbed.
 *
 * @param {string} xml - The report's text
 * @param {string} what - Whose report, for the refusal
 * @param {{allowRed?: boolean}} [opts]
 * @returns {ReturnType<typeof results.reconcile>} The reconciliation
 */
function requireReport(xml, what, opts = {}) {
  const verdict = results.reconcileText(xml);
  if (verdict.problems.length > 0) {
    throw new Refusal(`${what} is not the coherent report of one run:\n${results.formatReconciliation(verdict)}`);
  }
  if (!opts.allowRed && verdict.red.length > 0) {
    throw new Refusal(`${what} is not the whole green report of one run:\n${results.formatReconciliation(verdict)}`);
  }
  return verdict;
}

/**
 * Hold a junit report to being the whole, green report of one run (never
 * allows red). Kept as the strict-only entry point `requireReport` generalizes.
 *
 * @param {string} xml
 * @param {string} what
 * @returns {ReturnType<typeof results.reconcile>}
 */
function requireGreenReport(xml, what) {
  return requireReport(xml, what, { allowRed: false });
}

/**
 * The inner markup of a junit report: what sits between `<testsuites>` and
 * `</testsuites>`, minus the runner's trailing summary comments, which the
 * merged report writes once for the whole.
 *
 * @param {string} xml - The report's text
 * @param {string} what - Whose report, for the refusal
 * @returns {string} The children, verbatim
 */
function childrenOf(xml, what) {
  const open = /<testsuites\b[^>]*>/.exec(xml);
  const close = xml.lastIndexOf('</testsuites>');
  if (!open || close === -1 || close < open.index) throw new Refusal(`${what} is not a junit document: no <testsuites> root`);
  return xml.slice(open.index + open[0].length, close)
    .split('\n')
    .filter((line) => !/^[ \t]*<!--[ \t]*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)[ \t]+\d+(?:\.\d+)?[ \t]*-->[ \t]*$/.test(line))
    .join('\n');
}

/**
 * Escape text for an XML attribute value.
 *
 * @param {string} s - Raw text
 * @returns {string} Escaped text
 */
function xmlAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * sha256 of raw bytes, hex-encoded -- used only to compare whole downloaded
 * artifact payloads for byte-identity, never to deduplicate by anything a
 * human wrote (a suite name, a title): see #3573's own learning on why a
 * descriptive label is never a safe dedup key, but a whole file's bytes are.
 *
 * @param {Buffer} buf
 * @returns {string}
 */
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Merge every shard's report and the complement's into one junit document:
 * every set of suites verbatim and in order, one more suite carrying the
 * binding facts as `<property>` elements, and one trailing summary that is
 * the sum of every part's, so the merged document obeys the same identity
 * each part does (testcases + testsuites == tests + suites). The merged
 * document itself is NOT required green by this function -- medium's real,
 * disclosed failures (#3563) are summed into the merged total exactly like
 * any other shard's, deliberately visible rather than hidden; the caller
 * decides success from each shard's own, already-checked verdict, not from
 * reconciling the merged whole.
 *
 * @param {{name: string, xml: string, summary: object}[]} shards - Every shard's report and its reconciled summary, in order
 * @param {{xml: string, summary: object}} complement - The complement's report and its reconciled summary
 * @param {Object<string, string>} binding - The facts, by property name
 * @returns {string} The merged document
 */
function mergeReports(shards, complement, binding) {
  const summary = {};
  for (const k of results.SUMMARY_KEYS) {
    summary[k] = complement.summary[k] + shards.reduce((sum, s) => sum + s.summary[k], 0);
  }
  summary.suites += 1;
  const durations = [...shards.map((s) => s.summary.duration_ms), complement.summary.duration_ms];
  if (durations.every((d) => typeof d === 'number')) {
    summary.duration_ms = durations.reduce((sum, d) => sum + d, 0);
  }
  const properties = Object.entries(binding)
    .map(([name, value]) => `\t\t\t<property name="${xmlAttr(name)}" value="${xmlAttr(value)}"/>`)
    .join('\n');
  const trailer = Object.entries(summary).map(([k, v]) => `\t<!-- ${k} ${v} -->`).join('\n');
  const shardComment = shards.map((s) => s.name).join(', ');
  const shardBodies = shards.map((s) => `${childrenOf(s.xml, `the \`${s.name}\` shard's report`).replace(/^\n+|\n+$/g, '')}\n`).join('');
  return '<?xml version="1.0" encoding="utf-8"?>\n'
    + '<testsuites>\n'
    + `\t<!-- suite-evidence: CI's shard reports (${xmlAttr(shardComment)} of workflow run ${xmlAttr(binding.workflow_run_id)}) `
    + `followed by the complement's, then the suite "${BINDING_SUITE}" holding the facts that bind them to commit ${xmlAttr(binding.head)} -->\n`
    + shardBodies
    + `${childrenOf(complement.xml, 'the complement\'s report').replace(/^\n+|\n+$/g, '')}\n`
    + `\t<testsuite name="${xmlAttr(BINDING_SUITE)}" time="0" disabled="0" errors="0" tests="0" failures="0" skipped="0">\n`
    + '\t\t<properties>\n'
    + `${properties}\n`
    + '\t\t</properties>\n'
    + '\t</testsuite>\n'
    + `${trailer}\n`
    + '</testsuites>\n';
}

/**
 * Read the facts that need no run: 1 to 8, then the artifacts. The first that
 * does not hold is thrown as a `Refusal`; the facts read before it are in
 * `held`.
 *
 * @param {{base: string|null}} parsed - Output of `parseArgs`
 * @param {object} seams - The resolved seams of `main`
 * @param {Array<[number|string, string, string]>} held - Filled with `[fact, 'holds', detail]` as each holds
 * @returns {Promise<object>} What was read: head, tree, remote, repository, check, workflowName, branch, event, base, ledgerSha256, mode, shardArtifacts
 */
async function readFacts(parsed, seams, held) {
  const { git, ledgerPath } = seams;
  const read = {};
  const hold = (fact, detail) => held.push([fact, 'holds', detail]);
  Object.assign(read, evidence.readTree(git));
  hold(1, `HEAD ${read.head}`);
  read.remote = evidence.readRemote(git, read.head);
  hold(2, `the branch's upstream on ${read.remote} is HEAD`);
  read.repository = evidence.readRepository(git, read.remote);
  hold(3, read.repository);
  read.check = evidence.requireCheck(await seams.readCheck(read.repository, read.head, evidence.CHECK_NAME), read.head);
  hold(4, `check run ${read.check.runId} concluded ${read.check.conclusion} at ${read.check.completedAt}`);
  read.workflowName = evidence.requireJob(await seams.readJob(read.repository, read.check.runId), read.check, read.head);
  hold(5, `a job of workflow "${read.workflowName}", run ${read.check.workflowRunId}`);
  read.branch = evidence.readBaseBranch(git, read.remote, parsed.base);
  read.event = evidence.requireRun(await seams.readRun(read.repository, read.check.workflowRunId), read.check, read.branch, read.head);
  hold(6, `a ${read.event} run${read.event === 'pull_request' ? ` of HEAD into ${read.branch}` : ''}`);
  read.base = evidence.requireBase(await seams.readBaseTip(read.repository, read.branch), read.branch, read.head, git);
  hold(7, `${read.base.branch} is at ${read.base.tip}`);
  read.ledgerSha256 = evidence.readLedger(ledgerPath);
  hold(8, `sha256 ${read.ledgerSha256}`);

  const listed = await seams.readArtifacts(read.repository, read.check.workflowRunId);
  if (!listed || !listed.ok) {
    throw new Refusal(`the artifacts of workflow run ${read.check.workflowRunId} could not be read: ${listed && listed.reason ? listed.reason : 'no answer'}`);
  }
  const list = listed.value;
  if (!list || typeof list !== 'object' || !Array.isArray(list.artifacts)) {
    throw new Refusal(`GitHub answered for the artifacts of workflow run ${read.check.workflowRunId} with something that lists none`);
  }
  const inNamespace = list.artifacts.filter((a) => a && isInArtifactNamespace(a.name));
  const { mode, expected } = inferMode(inNamespace.map((a) => a.name));
  read.mode = mode;
  read.shardArtifacts = requireShardArtifacts(list.artifacts, read.check, read.head, expected);
  hold('artifact', `mode ${mode}: ${read.shardArtifacts.map((a) => `${a.name} (${a.id}, ${a.sizeInBytes} bytes)`).join('; ')}`);
  return read;
}

/**
 * Run ci mode end to end: every fact, the downloads, the complement, the
 * second read of the tree, the merge, the write. Throws a `Refusal` at the
 * first fact that does not hold; nothing is written before the last line.
 *
 * @param {{base: string|null, junitPath: string}} parsed - Output of `parseArgs`, the junit path resolved
 * @param {object} seams - The resolved seams of `main`
 * @returns {Promise<{read: object, merged: {canonical: number|null, leaf: number}}>}
 */
async function runCi(parsed, seams) {
  const { git, out, ledgerPath } = seams;
  const held = [];
  const read = await readFacts(parsed, seams, held);
  for (const [fact, , detail] of held) out.write(`fact ${fact} holds: ${detail}\n`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-suite-evidence-'));
  try {
    const shardReports = [];
    const digests = [];
    for (const artifact of read.shardArtifacts) {
      const shardDir = path.join(dir, artifact.name);
      const downloaded = await seams.downloadArtifact(read.repository, read.check.workflowRunId, artifact.name, shardDir);
      if (!downloaded || !downloaded.ok) {
        throw new Refusal(`the \`${artifact.name}\` artifact of workflow run ${read.check.workflowRunId} could not be downloaded: ${downloaded && downloaded.reason ? downloaded.reason : 'no answer'}`);
      }
      const shardFile = path.join(shardDir, `${artifact.name}.xml`);
      if (!fs.existsSync(shardFile)) throw new Refusal(`the \`${artifact.name}\` artifact unpacked no \`${artifact.name}.xml\`: it is not the report the workflow step uploads`);
      const buf = fs.readFileSync(shardFile);
      const digest = sha256(buf);
      const priorSameDigest = digests.find((d) => d.digest === digest);
      if (priorSameDigest) {
        throw new Refusal(`the \`${artifact.name}\` and \`${priorSameDigest.name}\` artifacts have byte-identical content (sha256 ${digest}): `
          + 'the same report was uploaded twice under two different shard names, which is not two shards\' worth of evidence');
      }
      digests.push({ name: artifact.name, digest });
      const xml = buf.toString('utf8');
      const allowRed = artifact.name === MEDIUM_ARTIFACT_NAME;
      const verdict = requireReport(xml, `the \`${artifact.name}\` shard's report`, { allowRed });
      out.write(`downloaded: \`${artifact.name}\`, ${verdict.canonical} tests (the runner's count), ${verdict.leaf} testcase leaves, `
        + `${verdict.red.length > 0 ? `red (${verdict.red.join('; ')}, preserved as disclosed evidence, non-gating per #3563)` : 'green'}\n`);
      shardReports.push({ name: artifact.name, xml, summary: verdict.summary });
    }

    out.write('running the complement: the tests CI is allowed to skip, on this machine\n');
    const complementJunit = path.join(dir, 'complement.xml');
    const complement = evidence.requireComplement(seams.runComplement({ ledgerPath, junitPath: complementJunit }), out);
    const complementXml = fs.readFileSync(complementJunit, 'utf8');
    const complementVerdict = requireGreenReport(complementXml, 'the complement\'s report');
    out.write(`fact 9 holds: ${complement.entriesRan} of ${complement.entriesTotal} ledger entries ran here; ${complementVerdict.canonical} tests in its report, green\n`);

    const after = evidence.readTree(git);
    if (after.head !== read.head || after.tree !== read.tree) throw new Refusal('HEAD moved while the complement ran');
    if (evidence.readLedger(ledgerPath) !== read.ledgerSha256) throw new Refusal('the skip ledger changed while the complement ran');
    out.write('fact 10 holds: the tree and the ledger are as they were\n');

    // #3573 post-merge: the exemption a downstream consumer may tolerate is
    // derived ONLY from the already-validated exact medium shard's own
    // verdict (shardReports' own summary, computed above by requireReport
    // against the real downloaded report) -- never a separate, independently
    // asserted number. Docs mode, or medium itself green, both produce the
    // explicit zero/no-exemption form, never an omitted property: a
    // consumer must see a definite "0, source none/medium" fact, not infer
    // zero from absence.
    const mediumReport = shardReports.find((s) => s.name === MEDIUM_ARTIFACT_NAME);
    const exemptRedFail = mediumReport ? mediumReport.summary.fail : 0;
    const exemptRedCancelled = mediumReport ? mediumReport.summary.cancelled : 0;
    const exemptRedSource = mediumReport ? MEDIUM_ARTIFACT_NAME : EXEMPTION_SOURCE_NONE;

    const binding = {
      repository: read.repository,
      head: read.head,
      tree: read.tree,
      check_name: read.check.name,
      check_run_id: read.check.runId,
      check_app: read.check.app,
      check_completed_at: read.check.completedAt,
      workflow_name: read.workflowName,
      workflow_run_id: read.check.workflowRunId,
      workflow_event: read.event,
      base_branch: read.base.branch,
      base_tip: read.base.tip,
      ledger_path: path.relative(ROOT, ledgerPath),
      ledger_sha256: read.ledgerSha256,
      mode: read.mode,
      shard_artifact_names: read.shardArtifacts.map((a) => a.name).join(','),
      shard_artifact_ids: read.shardArtifacts.map((a) => a.id).join(','),
      exempt_red_policy: EXEMPTION_POLICY,
      exempt_red_source: exemptRedSource,
      exempt_red_fail: String(exemptRedFail),
      exempt_red_cancelled: String(exemptRedCancelled),
      complement_entries_ran: String(complement.entriesRan),
      complement_entries_total: String(complement.entriesTotal),
      read_at: seams.now().toISOString()
    };
    const mergedXml = mergeReports(shardReports, { xml: complementXml, summary: complementVerdict.summary }, binding);
    // Not required green: a medium shard's real, disclosed failures (#3563)
    // are summed into this total deliberately -- structural coherence is
    // all this checks; command SUCCESS was already decided per shard above.
    const merged = requireReport(mergedXml, 'the merged report', { allowRed: true });

    // Whole or not at all: a reader never meets a half-written report.
    fs.mkdirSync(path.dirname(parsed.junitPath), { recursive: true });
    fs.writeFileSync(`${parsed.junitPath}.tmp`, mergedXml);
    fs.renameSync(`${parsed.junitPath}.tmp`, parsed.junitPath);
    return { read, merged };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Explain ci mode without running anything: read facts 1 to 8 and the
 * artifacts, print each as it holds or refuses, say that 9 and 10 need the
 * run, and end with the verdict the run would reach.
 *
 * @param {{base: string|null}} parsed - Output of `parseArgs`
 * @param {object} seams - The resolved seams of `main`
 * @returns {Promise<void>}
 */
async function explainCi(parsed, seams) {
  const { out } = seams;
  const held = [];
  let refused = null;
  try {
    await readFacts(parsed, seams, held);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    refused = err.message;
  }
  // Facts are read in FACTS order, so the first fact that neither held nor
  // needs the run is the one that refused; everything after it was not reached.
  const holds = new Map(held.map(([fact, , detail]) => [String(fact), detail]));
  let attributed = refused === null;
  for (const [fact, name] of FACTS) {
    let state;
    if (holds.has(String(fact))) state = `holds: ${holds.get(String(fact))}`;
    else if (fact === 9 || fact === 10) state = 'not read: --explain runs nothing, and this fact is read from the run';
    else if (!attributed) { state = `REFUSED: ${refused}`; attributed = true; }
    else state = 'not read: it depends on the fact that refused';
    out.write(`fact ${fact}, ${name}: ${state}\n`);
  }
  out.write(refused === null
    ? 'verdict: every fact that can be read without a run holds; the run would download every expected shard, run the complement, read facts 9 and 10, and merge every report\n'
    : 'verdict: the run would refuse, so nothing would be written and the gate would read red\n');
}

/**
 * Run the command end to end and return the process exit code.
 *
 * The seams exist for the tests: a caller on the command line reaches none of
 * them, so nothing typed can change what is read or what is run.
 *
 * @param {string[]} argv - Arguments after the script name
 * @param {object} [io] - Injection seams
 * @param {{write: function(string): any}} [io.stdout] - Where the lines go
 * @param {Object<string, string|undefined>} [io.env] - The environment read for the mode
 * @param {function(string[]): {status: (number|null)}} [io.runSuite] - Runs node with the suite's arguments in local mode
 * @param {function(string[]): {status: (number|null), stdout: string}} [io.git] - Runs git in the repository
 * @param {function(string, string, string): Promise<object>} [io.readCheck] - Reads the named check on a commit
 * @param {function(string, string): Promise<object>} [io.readJob] - Reads the job a check run claims to be
 * @param {function(string, string): Promise<object>} [io.readRun] - Reads the workflow run a job belongs to
 * @param {function(string, string): Promise<object>} [io.readBaseTip] - Reads a branch's tip from GitHub
 * @param {function(string, string): Promise<object>} [io.readArtifacts] - Reads a workflow run's artifacts
 * @param {function(string, string, string, string): Promise<object>} [io.downloadArtifact] - Downloads one artifact into a folder
 * @param {function(object): object} [io.runComplement] - Runs the complement and answers with its verdict
 * @param {function(): Date} [io.now] - The clock
 * @param {string} [io.ledgerPath] - The ledger to read
 * @returns {Promise<number>} The exit code
 */
async function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const seams = {
    out,
    git: io.git || evidence.gitIn(ROOT),
    readCheck: io.readCheck || readCheck,
    readJob: io.readJob || evidence.readJob,
    readRun: io.readRun || evidence.readRun,
    readBaseTip: io.readBaseTip || evidence.readBaseTip,
    readArtifacts: io.readArtifacts || readArtifacts,
    downloadArtifact: io.downloadArtifact || downloadArtifact,
    runComplement: io.runComplement || runComplement,
    now: io.now || (() => new Date()),
    ledgerPath: io.ledgerPath || DEFAULT_LEDGER
  };
  const runSuite = io.runSuite || ((args) => spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' }));
  let parsed;
  let mode;
  try {
    parsed = parseArgs(argv);
    mode = modeOf(io.env || process.env);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    out.write(`REFUSED: ${err.message}\nnothing was run and no report was written\n`);
    return 1;
  }
  const junitPath = parsed.junitPath || path.join(os.tmpdir(), `tc-suite-evidence-${process.pid}.xml`);

  if (mode === 'local') {
    const args = allArgv(junitPath);
    out.write(`mode: local (${MODE_ENV} is not set): the declared suite, node ${args.join(' ')}\n`);
    if (parsed.explain) return 0;
    const r = runSuite(args);
    out.write(`junit: ${junitPath}\n`);
    return r.status === 0 ? 0 : 1;
  }

  out.write(`mode: ci (${MODE_ENV}=${CI_MODE}): CI's run on the exact head is the suite if every fact holds\n`);
  if (parsed.explain) {
    await explainCi(parsed, seams);
    return 0;
  }
  let outcome;
  try {
    outcome = await runCi({ ...parsed, junitPath }, seams);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    out.write(`REFUSED: ${err.message}\nno report was written: there is no synthetic report, so the gate reads red\n`);
    return 1;
  }
  const { read, merged } = outcome;
  out.write(`suite evidence written: ${junitPath}\n`
    + `  CI's \`${read.check.name}\` check (run ${read.check.runId}, workflow "${read.workflowName}", ${read.event} run ${read.check.workflowRunId}) concluded ${read.check.conclusion} on ${read.head}\n`
    + `  the base branch ${read.base.branch} is at ${read.base.tip}, which is inside HEAD\n`
    + `  mode ${read.mode}: ${read.shardArtifacts.map((a) => a.name).join(', ')}\n`
    + `  merged: ${merged.canonical} tests (the runner's count), ${merged.leaf} testcase leaves\n`);
  return 0;
}

module.exports = {
  MODE_ENV, CI_MODE, LEGACY_ARTIFACT_NAME, ARTIFACT_NAMESPACE_PREFIX, MEDIUM_ARTIFACT_NAME, BINDING_SUITE, FACTS,
  EXEMPTION_POLICY, EXEMPTION_SOURCE_NONE,
  modeOf, parseArgs, shardArtifactNames, isInArtifactNamespace, flattenArtifactPages, readArtifacts, downloadArtifact,
  inferMode, requireShardArtifacts, requireReport, requireGreenReport, childrenOf, mergeReports, sha256,
  readFacts, runCi, explainCi, main, _internal
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
