#!/usr/bin/env node
'use strict';

/**
 * INT's merge preflight for one PR (#3533, issue track 3 of "tc CLI
 * Shell-Substitution Guard, Post-Merge Release-Doc Refresh & INT Preflight
 * Check").
 *
 * Splits what this command can MECHANICALLY verify against git/GitHub
 * itself (exact head/tree/base/merge-base, the required check's identity
 * and terminal state, mergeability, issue/changelog mapping, unexpected
 * scope) from the GOVERNANCE ATTESTATIONS (dual PRR ACCEPT, Arc A-Gate
 * PASS) this repo has no durable structured store for today — those arrive
 * as free-text Medusa messages between roles, never scraped or hard-coded
 * here. This command takes them as explicit, schema-validated input,
 * bound to the EXACT head it is checking, and fails closed on anything
 * missing, malformed, or not an ACCEPT.
 *
 * `landable` in this command's own output is informational only. It is
 * never, by itself, permission to merge: `authorizedToMerge` is always
 * `false` in the JSON this prints. Arc's own separate final landing gate
 * is the only thing that authorizes a merge; nothing here substitutes
 * for it, including a clean run of this command.
 *
 * Usage:
 *   node scripts/merge-preflight.js --pr <number> --head <sha>
 *     [--attestations <path>] [--expected-files <path>] [--json]
 *
 *   --pr <number>            The PR to check.
 *   --head <sha>             The exact head this run is for (40-hex). A PR
 *                            whose live head differs is an automatic HOLD
 *                            (stale candidate) — this command refuses to
 *                            silently check whatever GitHub answers with.
 *   --attestations <path>    A JSON file naming the governance attestations
 *                            (schema below). Omitted = HOLD for every
 *                            governance gate, named as such.
 *   --expected-files <path>  A JSON array of file paths the PR is
 *                            authorized to touch. Omitted = the scope
 *                            check is skipped, noted as skipped, not
 *                            silently passed.
 *   --json                   Machine-readable output only.
 *
 * Attestations file shape:
 *   {
 *     "prrA": { "verdict": "accept", "head": "<40-hex sha>", "source": "<a reference the attester can be asked about>" },
 *     "prrB": { "verdict": "accept", "head": "<40-hex sha>", "source": "..." },
 *     "arcGate": { "verdict": "accept", "head": "<40-hex sha>", "source": "..." }
 *   }
 * `head` in each entry must equal the `--head` this run was asked to
 * check; an attestation for a different head is rejected as stale, never
 * silently accepted.
 *
 * Exit: 0 whether landable or on HOLD — this command answers a question,
 * it does not fail the way a test does. 2 for a usage/environment error
 * (bad flags, `gh`/`git` unreachable) that prevented any answer at all.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileArgs, describeFailure } = require('../lib/exec');
const { readCheck, ACTIONS_APP } = require('../lib/github-checks');
const { readRepository, gitIn } = require('./ci-evidence');
const { readFragments } = require('../lib/changelog-fragments');

const CHECK_NAME = 'test';
const GH_TIMEOUT_MS = 15000;
const SHA_SHAPE = /^[0-9a-f]{40}$/;
const PR_FIELDS = 'number,state,isDraft,headRefOid,headRefName,baseRefName,baseRefOid,mergeable,mergeStateStatus,changedFiles,files,closingIssuesReferences,statusCheckRollup,url';
const GOVERNANCE_GATES = Object.freeze(['prrA', 'prrB', 'arcGate']);

/** The check-run conclusions and commit-status states GitHub counts as passing. */
const PASSING = Object.freeze(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/** A usage/environment refusal thrown by argument parsing; `main` reports it as exit 2. */
class Hold extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * One check's outcome, for the output's `checks` array.
 * @param {string} name
 * @param {'pass'|'hold'} status
 * @param {string} detail
 * @returns {{name: string, status: string, detail: string}}
 */
function entry(name, status, detail) {
  return { name, status, detail };
}

/** Seams for tests — offline/injectable per #3533's binding amendment. */
const _internal = {
  exec: (args) => execFileArgs('gh', args, { timeoutMs: GH_TIMEOUT_MS, maxBufferBytes: 2 * 1024 * 1024 })
};

/**
 * Read the PR from GitHub. Never throws — a failure becomes a single HOLD
 * entry covering every mechanical check, since nothing else can run
 * without this.
 * @param {string} repo - `owner/name`
 * @param {string} pr - The PR number, as a string
 * @returns {Promise<{ok: true, data: object}|{ok: false, reason: string}>}
 */
async function readPr(repo, pr) {
  let r;
  try {
    r = await _internal.exec(['pr', 'view', pr, '--repo', repo, '--json', PR_FIELDS]);
  } catch (err) {
    return { ok: false, reason: `gh pr view could not run: ${err && err.message}` };
  }
  if (r.exitCode !== 0) return { ok: false, reason: describeFailure(r, 'gh pr view') };
  try {
    return { ok: true, data: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, reason: 'gh pr view answered with something that is not JSON' };
  }
}

/**
 * Name the checks on the PR's head that are not passing, so an UNSTABLE that
 * is let through says what it is letting through. The newest run of each name
 * counts, so a re-run replaces the run it re-ran. One still running carries no
 * conclusion, and reads as not passing.
 * @param {*} rollup - `statusCheckRollup` as `gh pr view` answers it: check
 *   runs (`name`, `conclusion`) and commit statuses (`context`, `state`)
 * @returns {string[]} Names, in the order GitHub first lists them
 */
function notPassing(rollup) {
  const newest = new Map();
  for (const check of Array.isArray(rollup) ? rollup : []) {
    const name = check && (check.name || check.context);
    if (!name) continue;
    const seen = newest.get(name);
    if (!seen || String(check.startedAt) >= String(seen.startedAt)) newest.set(name, check);
  }
  return [...newest].filter(([, check]) => !PASSING.includes(check.conclusion || check.state)).map(([name]) => name);
}

/**
 * The exact tree a commit carries, and whether git has it locally at all.
 * Fetches the commit from origin first — a preflight run on a host that
 * never checked out this exact head must not silently report "tree
 * unknown" when a fetch would have answered it.
 * @param {function} git - The `gitIn(cwd)` seam
 * @param {string} sha
 * @returns {{ok: true, tree: string}|{ok: false, reason: string}}
 */
function readTreeOf(git, sha) {
  git(['fetch', '--quiet', 'origin', sha]);
  const r = git(['cat-file', '-p', sha]);
  if (r.status !== 0) return { ok: false, reason: `${sha} is not available locally even after fetching origin` };
  const m = /^tree ([0-9a-f]{40})$/m.exec(r.stdout);
  if (!m) return { ok: false, reason: `${sha} did not parse as a commit object` };
  return { ok: true, tree: m[1] };
}

/**
 * The merge-base of `base` and `head`, or a HOLD reason.
 * @param {function} git
 * @param {string} base
 * @param {string} head
 * @returns {{ok: true, mergeBase: string}|{ok: false, reason: string}}
 */
function readMergeBase(git, base, head) {
  const r = git(['merge-base', base, head]);
  const line = (r.stdout || '').trim();
  if (r.status !== 0 || !line) return { ok: false, reason: `git could not compute a merge-base between ${base} and ${head}` };
  return { ok: true, mergeBase: line };
}

/**
 * Validate one governance attestation entry against the exact head this
 * run is checking. Fails closed: missing, malformed, wrong head, or
 * anything other than an explicit "accept" verdict is a HOLD, never
 * assumed accepted.
 * @param {*} value - `attestations[gate]`, whatever the file held
 * @param {string} gate
 * @param {string} head - The exact head this run was asked to check
 * @returns {{name: string, status: 'pass'|'hold', detail: string}}
 */
function judgeAttestation(value, gate, head) {
  const name = `governance:${gate}`;
  if (value === undefined) return entry(name, 'hold', `${gate} attestation not supplied`);
  if (typeof value !== 'object' || value === null) return entry(name, 'hold', `${gate} attestation is not an object`);
  if (typeof value.source !== 'string' || !value.source.trim()) {
    return entry(name, 'hold', `${gate} attestation names no source reference`);
  }
  if (value.head !== head) {
    return entry(name, 'hold', `${gate} attestation is for head ${value.head || '(none)'}, not the exact head ${head} this run is checking`);
  }
  if (value.verdict !== 'accept') {
    return entry(name, 'hold', `${gate} attestation's verdict is ${JSON.stringify(value.verdict)}, not an explicit accept`);
  }
  return entry(name, 'pass', `${gate} accepted at ${head} (source: ${value.source})`);
}

/**
 * Run the full preflight. Never throws for an ordinary refusal — every
 * reachable failure becomes a HOLD entry in the returned report, so a
 * caller always gets an answer rather than a stack trace. Only an
 * environment-level problem (bad args) throws {@link Hold} to the CLI
 * wrapper, which reports it as a usage/environment error (exit 2).
 * @param {object} opts
 * @param {string} opts.cwd
 * @param {string} opts.pr
 * @param {string} opts.head
 * @param {object|null} opts.attestations
 * @param {string[]|null} opts.expectedFiles
 * @returns {Promise<object>} The full report
 */
async function runPreflight({ cwd, pr, head, attestations, expectedFiles }) {
  const git = gitIn(cwd);
  const checks = [];
  let landable = true;
  const hold = (c) => { checks.push(c); if (c.status === 'hold') landable = false; };

  const repoResult = (() => {
    try {
      return { ok: true, repo: readRepository(git, 'origin') };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  })();
  if (!repoResult.ok) {
    hold(entry('repository', 'hold', repoResult.reason));
    return { pr, head, landable: false, authorizedToMerge: false, checks };
  }
  const repo = repoResult.repo;

  const prResult = await readPr(repo, pr);
  if (!prResult.ok) {
    hold(entry('pr-read', 'hold', prResult.reason));
    return { pr, head, repo, landable: false, authorizedToMerge: false, checks };
  }
  const data = prResult.data;
  hold(entry('pr-read', 'pass', `PR #${data.number}, state ${data.state}`));

  if (data.isDraft) {
    hold(entry('draft', 'hold', 'the PR is a draft'));
  } else {
    hold(entry('draft', 'pass', 'not a draft'));
  }

  if (data.headRefOid !== head) {
    hold(entry('exact-head', 'hold', `the live PR head is ${data.headRefOid}, not the ${head} this run was asked to check — stale candidate`));
    // Every check below reads facts of a head we were not asked to check;
    // report nothing further as passing, but still answer what we can
    // about the repo/PR themselves.
    return { pr, head, repo, landable: false, authorizedToMerge: false, checks };
  }
  hold(entry('exact-head', 'pass', `PR head matches the exact head being checked: ${head}`));

  const baseTree = readTreeOf(git, data.baseRefOid);
  const headTree = readTreeOf(git, head);
  if (!headTree.ok) {
    hold(entry('tree', 'hold', headTree.reason));
  } else {
    hold(entry('tree', 'pass', `head ${head} carries tree ${headTree.tree}`));
  }

  const mb = readMergeBase(git, data.baseRefOid, head);
  if (!mb.ok) {
    hold(entry('merge-base', 'hold', mb.reason));
  } else if (mb.mergeBase !== data.baseRefOid) {
    hold(entry('merge-base', 'hold', `merge-base(${data.baseRefOid}, ${head}) = ${mb.mergeBase}, not the PR's own baseRefOid — the base has moved since this PR last rebased/merged it in`));
  } else {
    hold(entry('merge-base', 'pass', `head is a clean descendant of base ${data.baseRefOid}`));
  }

  const check = await readCheck(repo, head, CHECK_NAME);
  if (check.status === 'concluded' && check.conclusion === 'success' && check.app === ACTIONS_APP) {
    hold(entry('required-check', 'pass', `'${CHECK_NAME}' concluded success (run ${check.runId}, app ${check.app})`));
  } else if (check.status === 'concluded') {
    hold(entry('required-check', 'hold', `'${CHECK_NAME}' concluded ${check.conclusion} (app ${check.app}, run ${check.runId})`));
  } else if (check.status === 'running') {
    hold(entry('required-check', 'hold', `'${CHECK_NAME}' is still running (run ${check.runId})`));
  } else if (check.status === 'not-found') {
    hold(entry('required-check', 'hold', `no '${CHECK_NAME}' run found on ${head}`));
  } else {
    hold(entry('required-check', 'hold', `'${CHECK_NAME}' could not be read: ${check.reason}`));
  }

  // Fail-closed allowlist, not a DIRTY-only denylist: CLEAN passes; UNSTABLE
  // passes ONLY when the required check above is independently exact-head
  // SUCCESS from the expected Actions app. GitHub says UNSTABLE when any check
  // on the head is not passing, and branch protection does not require all of
  // them: the Vercel ones fail for reasons of their own, and must not block a
  // PR here. A failing test tier cannot pass this way, because the required
  // check fails with it, the medium tier's included (#3870). Every other named
  // state (BLOCKED, BEHIND, DIRTY, DRAFT, HAS_HOOKS, UNKNOWN), an empty value,
  // and anything not recognized at all, all hold.
  const requiredCheckGreen = check.status === 'concluded' && check.conclusion === 'success' && check.app === ACTIONS_APP;
  const mergeState = String(data.mergeStateStatus || '').toUpperCase();
  if (data.state !== 'OPEN') {
    hold(entry('mergeable', 'hold', `PR state is ${data.state}, not OPEN`));
  } else if (data.mergeable !== 'MERGEABLE') {
    hold(entry('mergeable', 'hold', `mergeable=${data.mergeable}, mergeStateStatus=${data.mergeStateStatus}`));
  } else if (mergeState === 'CLEAN') {
    hold(entry('mergeable', 'pass', `mergeable=MERGEABLE, mergeStateStatus=CLEAN`));
  } else if (mergeState === 'UNSTABLE' && requiredCheckGreen) {
    const others = notPassing(data.statusCheckRollup).map((name) => JSON.stringify(name));
    hold(entry('mergeable', 'pass', `mergeable=MERGEABLE, mergeStateStatus=UNSTABLE, but the required '${CHECK_NAME}' check is independently exact-head SUCCESS (run ${check.runId}, app ${check.app}), and it fails when any test tier does, medium included (#3870) — not passing, and not required: ${others.join(', ') || 'none that GitHub listed'}`));
  } else {
    hold(entry('mergeable', 'hold', `mergeable=${data.mergeable}, mergeStateStatus=${data.mergeStateStatus} is not in the fail-closed allowlist (CLEAN; or UNSTABLE with the required check independently exact-head SUCCESS)`));
  }

  const closingIssues = (data.closingIssuesReferences || []).map((i) => i.number).filter((n) => Number.isInteger(n));
  if (closingIssues.length === 0) {
    hold(entry('changelog-mapping', 'hold', 'the PR names no closing issue to map a changelog entry to'));
  } else {
    const fragResult = readFragments(cwd);
    const fragIssues = new Set((fragResult.fragments || []).map((f) => f.issue));
    const missing = closingIssues.filter((n) => !fragIssues.has(n));
    if (fragResult.refused.length) {
      hold(entry('changelog-mapping', 'hold', `changelog.d/ has ${fragResult.refused.length} refused fragment(s): ${fragResult.refused.map((r) => r.path).join(', ')}`));
    } else if (missing.length) {
      hold(entry('changelog-mapping', 'hold', `closing issue(s) ${missing.join(', ')} have no changelog.d/ fragment`));
    } else {
      hold(entry('changelog-mapping', 'pass', `every closing issue (${closingIssues.join(', ')}) has a changelog.d/ fragment`));
    }
  }

  if (expectedFiles === null) {
    hold(entry('scope', 'hold', 'no --expected-files given; scope was not checked — this is a skipped check, not a passed one'));
  } else {
    const actual = (data.files || []).map((f) => f.path);
    const expectedSet = new Set(expectedFiles);
    const unexpected = actual.filter((p) => !expectedSet.has(p));
    if (unexpected.length) {
      hold(entry('scope', 'hold', `touches file(s) outside the declared scope: ${unexpected.join(', ')}`));
    } else {
      hold(entry('scope', 'pass', `all ${actual.length} changed file(s) are within the declared scope`));
    }
  }

  for (const gate of GOVERNANCE_GATES) {
    hold(judgeAttestation(attestations ? attestations[gate] : undefined, gate, head));
  }

  return { pr, head, repo, headTree: headTree.ok ? headTree.tree : null, landable, authorizedToMerge: false, checks };
}

/**
 * Parse argv into options, or throw {@link Hold} naming the usage problem.
 * @param {string[]} argv
 * @returns {{pr: string, head: string, attestationsPath: string|null, expectedFilesPath: string|null, json: boolean}}
 */
function parseArgs(argv) {
  const out = { pr: null, head: null, attestationsPath: null, expectedFilesPath: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pr') out.pr = argv[++i];
    else if (a === '--head') out.head = argv[++i];
    else if (a === '--attestations') out.attestationsPath = argv[++i];
    else if (a === '--expected-files') out.expectedFilesPath = argv[++i];
    else if (a === '--json') out.json = true;
    else throw new Hold(`unknown argument ${a}`);
  }
  if (!out.pr || !/^\d+$/.test(out.pr)) throw new Hold('--pr <number> is required');
  if (!out.head || !SHA_SHAPE.test(out.head)) throw new Hold('--head <40-hex sha> is required');
  return out;
}

/**
 * Read and schema-validate the attestations file, if named. A missing or
 * unreadable file is not fatal here — it just means every governance gate
 * will report a HOLD by itself, which is more informative than refusing
 * the whole run over an optional file.
 * @param {string|null} attestationsPath
 * @returns {object|null}
 */
function readAttestations(attestationsPath) {
  if (!attestationsPath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(attestationsPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Read a JSON array of strings from `expectedFilesPath`, or null if not given.
 * @param {string|null} expectedFilesPath
 * @returns {string[]|null}
 */
function readExpectedFiles(expectedFilesPath) {
  if (!expectedFilesPath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(expectedFilesPath, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Render a report for a human.
 * @param {object} report
 * @returns {string}
 */
function renderHuman(report) {
  const lines = [`PR #${report.pr} @ ${report.head}${report.repo ? ` (${report.repo})` : ''}`];
  for (const c of report.checks || []) {
    lines.push(`  [${c.status === 'pass' ? 'PASS' : 'HOLD'}] ${c.name}: ${c.detail}`);
  }
  lines.push('');
  lines.push(`landable: ${report.landable} (informational only)`);
  lines.push('authorizedToMerge: false — this command never authorizes a merge; Arc\'s own final gate does.');
  return lines.join('\n') + '\n';
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof Hold) { process.stderr.write(`merge-preflight: ${err.reason}\n`); return 2; }
    throw err;
  }
  const attestations = readAttestations(opts.attestationsPath);
  const expectedFiles = readExpectedFiles(opts.expectedFilesPath);
  const report = await runPreflight({
    cwd: process.cwd(), pr: opts.pr, head: opts.head, attestations, expectedFiles
  });
  process.stdout.write(opts.json ? JSON.stringify(report, null, 2) + '\n' : renderHuman(report));
  return 0;
}

module.exports = {
  Hold, entry, readPr, readTreeOf, readMergeBase, judgeAttestation, runPreflight,
  parseArgs, readAttestations, readExpectedFiles, renderHuman, main,
  CHECK_NAME, PR_FIELDS, GOVERNANCE_GATES, SHA_SHAPE, _internal
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
