'use strict';

/*
 * Source pins for `.github/workflows/release.yml`'s exact-commit rule (#1551):
 * a release publishes only the commit the same run tested, and only under a
 * tag that dereferences to it.
 *
 * The workflow is config GitHub executes, not code the suite can run, so these
 * pin its load-bearing text: which job runs the suite, what the publishing job
 * waits on, where the tag gate is called, and who holds the write token. They
 * show what the file says, not what GitHub does with it; the first release run
 * after a change here is the live proof.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOWS = path.join(__dirname, '..', '.github', 'workflows');
const RELEASE = fs.readFileSync(path.join(WORKFLOWS, 'release.yml'), 'utf8');
const TEST = fs.readFileSync(path.join(WORKFLOWS, 'test.yml'), 'utf8');

/**
 * Return the text of one top-level key's block (from `key:` to the next
 * unindented key).
 * @param {string} src - Workflow source.
 * @param {string} key - Top-level key, e.g. `permissions`.
 * @returns {string}
 */
function topLevelBlock(src, key) {
  const m = new RegExp(`^${key}:[^\\n]*\\n((?:(?:[ \\t]+[^\\n]*|[ \\t]*)\\n)*)`, 'm').exec(src);
  assert.ok(m, `no top-level ${key}: block`);
  return m[0];
}

/**
 * Split the `jobs:` block into job name → job text, keyed on two-space
 * indented names.
 * @param {string} src - Workflow source.
 * @returns {Map<string, string>}
 */
function jobs(src) {
  const block = topLevelBlock(src, 'jobs');
  const out = new Map();
  const re = /^ {2}([A-Za-z0-9_-]+):[ \t]*$/gm;
  const heads = [...block.matchAll(re)];
  heads.forEach((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : block.length;
    out.set(h[1], block.slice(h.index, end));
  });
  return out;
}

/**
 * Strip YAML comment lines so an assertion cannot be satisfied by prose.
 * @param {string} text - Workflow text.
 * @returns {string}
 */
function code(text) {
  return text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
}

const RELEASE_JOBS = jobs(RELEASE);
const PUBLISH = code(RELEASE_JOBS.get('release') || '');
const TEST_JOBS = jobs(TEST);

/**
 * Index of a step's `- name:` line in the publishing job.
 * @param {string} name - Step name.
 * @returns {number}
 */
function stepIndex(name) {
  const i = PUBLISH.indexOf(`- name: ${name}`);
  assert.ok(i >= 0, `release job has no step named "${name}"`);
  return i;
}

/**
 * The text of one step, from its `- name:` line to the next step.
 * @param {string} name - Step name.
 * @returns {string}
 */
function step(name) {
  const start = stepIndex(name);
  const next = PUBLISH.indexOf('\n      - ', start + 1);
  return PUBLISH.slice(start, next < 0 ? PUBLISH.length : next);
}

describe('release.yml publishes only the commit this run tested (#1551)', () => {
  it('test.yml can be called as a reusable workflow', () => {
    const on = code(topLevelBlock(TEST, 'on'));
    assert.match(on, /^ {2}workflow_call:/m, 'test.yml has no workflow_call trigger, so release.yml cannot run it');
  });

  it('a test job runs test.yml inside the release run', () => {
    const test = code(RELEASE_JOBS.get('test') || '');
    assert.ok(test, 'release.yml has no `test` job');
    assert.match(test, /^\s+uses:\s+\.\/\.github\/workflows\/test\.yml\s*$/m);
  });

  it('the publishing job needs both the test job and the soak job (#3488)', () => {
    // #3488 pulled the 17 soak/chaos files out of `test` (now sharded, soak
    // excluded, via test.yml); `soak` is the one place a release's exact
    // commit still proves them, so publishing must depend on it too, not
    // just `test` alone.
    assert.ok(PUBLISH, 'release.yml has no `release` job');
    assert.match(PUBLISH, /^\s+needs:\s+\[\s*test\s*,\s*soak\s*\]\s*$/m);
  });

  it('the soak job runs scripts/test-stage.js soak, and release needs it fresh — not a status function that defaults to green', () => {
    const soak = code(RELEASE_JOBS.get('soak') || '');
    assert.ok(soak, 'release.yml has no `soak` job');
    assert.match(soak, /node scripts\/test-stage\.js soak\b/);
  });

  it('the publishing job has no status function that would run it after a failed test', () => {
    const ifs = [...PUBLISH.matchAll(/^ {4}if:\s*(.*)$/gm)].map((m) => m[1]);
    for (const cond of ifs) {
      assert.doesNotMatch(cond, /always\(\)|cancelled\(\)|failure\(\)/, `job-level if: ${cond}`);
    }
  });

  it('confirms the checkout is GITHUB_SHA before tagging', () => {
    const confirm = stepIndex('Confirm the checkout is the tested commit');
    assert.ok(confirm < stepIndex('Create and push the tag'));
    const body = PUBLISH.slice(confirm, stepIndex('Read the version being released'));
    assert.match(body, /git rev-parse HEAD/);
    assert.match(body, /!= "\$GITHUB_SHA"/);
  });
});

describe('release.yml refuses a tag that does not dereference to the tested commit (#1551)', () => {
  const gateCalls = [...PUBLISH.matchAll(/node scripts\/release-tag-gate\.js([^\n]*)/g)];

  it('checks every existing tag, released or not, before creating, pushing or publishing', () => {
    const existing = stepIndex('Check what already exists');
    const body = PUBLISH.slice(existing, stepIndex('Extract release notes from CHANGELOG'));
    const lines = body.split('\n');
    const call = lines.findIndex((l) => l.includes('release-tag-gate.js'));
    assert.ok(call > 0, 'the existence check does not call the gate');
    assert.match(lines[call], /--tag "\$TAG" --expect "\$GITHUB_SHA"\s*$/);
    // Guarded on the tag existing ONLY: a tag + Release on another commit refuses too.
    const guard = lines.slice(0, call).reverse().find((l) => /^\s*(?:if|elif) /.test(l));
    assert.match(guard, /^\s*if \[ "\$TAG_EXISTS" = true \]; then\s*$/);
    // It runs before anything reports "already fully released".
    assert.ok(body.indexOf('release-tag-gate.js') < body.indexOf('already fully released'));
    assert.ok(existing < stepIndex('Create and push the tag'));
  });

  it('verifies the pushed tag on origin before publishing, with no escape flag', () => {
    const verify = stepIndex('Verify the tag on origin names the tested commit');
    assert.ok(stepIndex('Create and push the tag') < verify);
    assert.ok(verify < stepIndex('Publish the GitHub Release'));
    const body = PUBLISH.slice(verify, stepIndex('Publish the GitHub Release'));
    const call = /release-tag-gate\.js([^\n]*)/.exec(body);
    assert.ok(call, 'verify step does not call the gate');
    assert.match(call[1], /--expect "\$GITHUB_SHA"/);
    assert.doesNotMatch(call[1], /--allow-absent|--warn-only/);
  });

  it('always compares against GITHUB_SHA, with no escape flag', () => {
    assert.ok(gateCalls.length >= 2, 'expected the pre-existing and post-push gate calls');
    for (const [, argv] of gateCalls) {
      assert.match(argv, /--expect "\$GITHUB_SHA"/);
      assert.doesNotMatch(argv, /--allow-absent|--warn-only/);
    }
  });

  it('asks ls-remote for the peeled ^{} line every time it reads the tag', () => {
    const calls = [...PUBLISH.matchAll(/git ls-remote --tags origin([^\n)]*)/g)];
    assert.ok(calls.length >= 2);
    for (const [, argv] of calls) {
      assert.match(argv, /"refs\/tags\/\$TAG\^\{\}"/, `ls-remote without the peeled pattern: ${argv}`);
    }
  });
});

describe('release.yml grants the write token only to the publishing job', () => {
  it('top-level permissions are read-only', () => {
    const perms = code(topLevelBlock(RELEASE, 'permissions'));
    assert.match(perms, /contents:\s*read/);
    assert.doesNotMatch(perms, /write/);
  });

  it('only the release job holds contents: write', () => {
    for (const [name, text] of RELEASE_JOBS) {
      const hasWrite = /contents:\s*write/.test(code(text));
      assert.equal(hasWrite, name === 'release', `job ${name} write grant`);
    }
  });

  it('grants pull request write access only to the release job for its docs finalizer', () => {
    for (const [name, text] of RELEASE_JOBS) {
      const hasWrite = /pull-requests:\s*write/.test(code(text));
      assert.equal(hasWrite, name === 'release', `job ${name} pull request write grant`);
    }
  });
});

describe('release.yml refuses unpublishable release notes before any tag, push or release (#2080)', () => {
  const GATE = 'Refuse release notes GitHub cannot publish';

  it('measures the extracted notes after extraction and before the tag is created, pushed or verified, and before publishing', () => {
    const gate = stepIndex(GATE);
    assert.ok(stepIndex('Extract release notes from CHANGELOG') < gate);
    assert.ok(gate < stepIndex('Create and push the tag'));
    assert.ok(gate < stepIndex('Verify the tag on origin names the tested commit'));
    assert.ok(gate < stepIndex('Publish the GitHub Release'));
    assert.match(step(GATE), /^\s+run: \|\s*\n\s+set -euo pipefail\s*\n\s+node scripts\/release-notes-gate\.js release-notes\.md\s*$/m);
    assert.match(step(GATE), /^\s+id: notes-gate\s*$/m);
    assert.match(step('Publish the GitHub Release'), /--notes-file release-notes\.md/, 'the file measured is the file published');
  });

  it('runs whenever a Release will be published', () => {
    assert.match(step(GATE), /^\s+if: steps\.existing\.outputs\.release_exists == 'false'\s*$/m);
  });

  it('tags only after the gate PASSED, so a skipped or refused gate never creates or pushes a tag', () => {
    assert.match(step('Create and push the tag'),
      /^\s+if: steps\.existing\.outputs\.tag_exists == 'false' && steps\.notes-gate\.outcome == 'success'\s*$/m);
  });

  it('nothing after a refusal can still run: no continue-on-error and no status function anywhere in the job', () => {
    assert.doesNotMatch(PUBLISH, /continue-on-error/);
    for (const [, cond] of PUBLISH.matchAll(/^\s+if:\s*(.*)$/gm)) {
      assert.doesNotMatch(cond, /always\(\)|cancelled\(\)|failure\(\)|success\(\)/, `if: ${cond}`);
    }
  });
});

// #3533 (Track 2) — docs/releases/vX.Y.Z.md is drafted inside the release-cut
// PR, before merge/tag/publish are true, and nothing ever revisited it after
// they became true (v6.8.5 shipped on main still saying "not merged, tagged,
// or published" well after it was all three).
describe('release.yml finalizes the release doc after publish (#3533)', () => {
  const FINALIZE = 'Finalize the release doc\'s "Release state" section';

  it('runs after the publish step, unconditionally — including the already-released healing path', () => {
    assert.ok(stepIndex('Publish the GitHub Release') < stepIndex(FINALIZE));
    // Unlike the steps above it, this one carries no `if:` gating it on
    // release_exists — by this point in the job the tag+Release are
    // confirmed to exist either way, which is exactly what "also runs when
    // healing an already-released state" requires.
    const body = step(FINALIZE);
    assert.doesNotMatch(body, /^\s+if:/m, 'must run whether this job just published or was healing an already-released state');
  });

  it('fetches fresh origin/main, opens a version-specific branch, and never force-pushes or touches a tag', () => {
    const body = step(FINALIZE);
    assert.match(body, /git fetch --quiet origin main/);
    assert.match(body, /git checkout --quiet origin\/main/);
    assert.match(body, /BRANCH="docs\/finalize-v\$VERSION-release"/);
    assert.match(body, /git switch --quiet --create "\$BRANCH"/);
    assert.match(body, /git push origin "HEAD:refs\/heads\/\$BRANCH"/);
    assert.doesNotMatch(body, /--force|-f\b/, 'never force-pushes');
    assert.doesNotMatch(body, /git tag|git push origin.*refs\/tags/, 'never creates or moves a tag');
  });

  it('runs the finalize script scoped to the released version, and only commits when it actually changed something', () => {
    const body = step(FINALIZE);
    assert.match(body, /node scripts\/release-doc-finalize\.js --version "\$VERSION"/);
    assert.match(body, /DOC_PATH="docs\/releases\/v\$VERSION\.md"/);
    assert.match(body, /git diff --quiet -- "\$DOC_PATH"/);
  });

  it('validates an existing open PR before accepting it as idempotent', () => {
    const body = step(FINALIZE);
    const start = body.indexOf('if [ -n "$EXISTING_PR" ]');
    const end = body.indexOf('if git ls-remote', start);
    const existingPr = body.slice(start, end);
    assert.ok(start >= 0 && end > start, 'existing-PR validation block is present');
    assert.match(body, /gh pr list --state open --head "\$BRANCH" --json number/);
    assert.match(existingPr, /EXISTING_BASE=.*gh pr view "\$EXISTING_PR" --json baseRefName/);
    assert.match(existingPr, /\[ "\$EXISTING_BASE" != main \]/);
    assert.match(existingPr, /EXISTING_FILES=.*gh pr diff "\$EXISTING_PR" --name-only/);
    assert.match(existingPr, /git fetch --quiet origin "\$EXISTING_HEAD"/);
    assert.match(existingPr, /verify_release_doc FETCH_HEAD "\$EXISTING_FILES" "existing PR #\$EXISTING_PR"/);
    assert.match(existingPr, /Release doc PR #\$EXISTING_PR already exists and matches/);
    assert.match(body, /git show "\$ref:\$DOC_PATH" \| cmp -s - "\$DOC_PATH"/);
    assert.match(body, /changes files outside \$DOC_PATH/);
    assert.match(body, /has stale or modified \$DOC_PATH/);
  });

  it('validates the existing branch file set and generated content before opening its PR', () => {
    const body = step(FINALIZE);
    const start = body.indexOf('if git ls-remote');
    const end = body.indexOf('git switch --quiet --create', start);
    const existingBranch = body.slice(start, end);
    assert.ok(start >= 0 && end > start, 'existing-branch recovery block is present');
    assert.match(existingBranch, /git fetch --quiet origin "\$BRANCH"/);
    assert.match(existingBranch, /EXISTING_FILES=.*git diff --name-only origin\/main\.\.\.FETCH_HEAD/);
    assert.match(existingBranch, /verify_release_doc FETCH_HEAD "\$EXISTING_FILES" "existing branch \$BRANCH"/);
    assert.match(existingBranch, /gh pr create/);
  });

  it('opens the docs_only PR and refuses any direct push to main', () => {
    const body = step(FINALIZE);
    assert.match(body, /gh pr create \\/);
    assert.match(body, /--base main/);
    assert.match(body, /--head "\$BRANCH"/);
    assert.match(body, /docs_only PR/);
    assert.doesNotMatch(body, /git push origin[^\n]*\bmain\b|git push[^\n]*HEAD:main/, 'finalizer never pushes directly to main');
    assert.doesNotMatch(body, /git push[^\n]*--force|-f\b/, 'finalizer never force-pushes');
    assert.match(body, /if ! git push origin "HEAD:refs\/heads\/\$BRANCH"; then/);
    assert.match(body, /::error::/);
    assert.match(body, /exit 1/);
  });
});

// #3714 — `gh pr create` here can fail for a reason neither GITHUB_TOKEN nor
// this job's own `permissions:` block controls (a repo-level Actions setting),
// independent of the workflow's own pull-requests: write grant (already
// asserted present above). The failure must still fail the job -- the
// finalize PR genuinely did not open -- but name the real remedy instead of
// surfacing only the raw GraphQL error.
describe('release.yml explains a repo-setting-blocked finalize PR instead of just failing red (#3714)', () => {
  const FINALIZE = 'Finalize the release doc\'s "Release state" section';

  it('defines one shared helper, called from both gh pr create call sites, that still exits 1', () => {
    const body = step(FINALIZE);
    const helperMatches = [...body.matchAll(/explain_pr_create_failure\(\)\s*\{/g)];
    assert.equal(helperMatches.length, 1, 'exactly one helper definition, not duplicated per call site');
    const callMatches = [...body.matchAll(/explain_pr_create_failure "\$PR_OUTPUT" "\$BRANCH"/g)];
    assert.equal(callMatches.length, 2, 'called from both the existing-branch and the fresh-branch gh pr create sites');
    // Every call site still exits 1 after routing through the helper -- a
    // repo setting blocking the real PR creation must never read as success.
    for (const call of callMatches) {
      const after = body.slice(call.index, call.index + 200);
      assert.match(after, /\n\s*exit 1\b/, 'the helper call is immediately followed by exit 1');
    }
  });

  it('names the actual cause and the operator-only remedy, distinct from a generic token/permission error', () => {
    const body = step(FINALIZE);
    assert.match(body, /not permitted to create or approve pull requests/, 'detects the exact known GraphQL error text');
    assert.match(body, /independent of this workflow's own pull-requests: write grant/, 'explicitly rules out "the workflow permission is missing", since it is already granted');
    assert.match(body, /Allow GitHub Actions to create and approve pull requests/, 'names the exact repo Settings toggle, not just "check your permissions"');
    assert.match(body, /workflow_dispatch/, 'tells the reader how to retry once the setting is fixed');
    assert.match(body, /release \(tag \+ GitHub Release\) already published successfully/, 'makes clear the real release is unaffected -- only the docs finalize PR failed');
  });

  it('falls back to echoing the raw gh output for any OTHER gh pr create failure', () => {
    const body = step(FINALIZE);
    // The helper's else branch is the generic fallback -- not swallowed, not
    // replaced by a message that would misattribute an unrelated failure to
    // the repo setting.
    const helperStart = body.indexOf('explain_pr_create_failure() {');
    const helperEnd = body.indexOf('\n          }', helperStart);
    const helperBody = body.slice(helperStart, helperEnd);
    assert.match(helperBody, /else\s*\n\s*echo "::error::\$output"/);
  });

  it('both gh pr create calls capture combined stdout+stderr and still print it on success', () => {
    const body = step(FINALIZE);
    const createCalls = [...body.matchAll(/PR_OUTPUT="\$\(gh pr create \\/g)];
    assert.equal(createCalls.length, 2, 'both call sites capture gh pr create\'s own output');
    const redirectCalls = [...body.matchAll(/\.md after the release is published\." 2>&1\)"; then/g)];
    assert.equal(redirectCalls.length, 2, 'both captures redirect stderr into the same captured output the helper inspects');
    const printCalls = [...body.matchAll(/printf '%s\\n' "\$PR_OUTPUT"/g)];
    assert.equal(printCalls.length, 2, 'the captured output is still surfaced in the log on success, not silently discarded, at both call sites');
  });
});

// #3714 (v6.8.19): while the repository setting stays off, an optional
// RELEASE_PR_TOKEN secret can open the docs-only PR instead -- but only for
// that exact refusal, only after GITHUB_TOKEN was tried first, and never by
// printing the secret. Every outcome is written to the step summary.
describe('release.yml retries a settings-blocked finalize PR with an optional RELEASE_PR_TOKEN (#3714)', () => {
  const FINALIZE = 'Finalize the release doc\'s "Release state" section';

  /**
   * The body of one shell function defined inside the finalize step.
   * @param {string} name
   * @returns {string}
   */
  function fn(name) {
    const body = step(FINALIZE);
    const start = body.indexOf(`${name}() {`);
    assert.ok(start >= 0, `finalize step defines ${name}()`);
    const end = body.indexOf('\n          }', start);
    return body.slice(start, end);
  }

  it('reads the secret only into this step\'s env, and keeps GITHUB_TOKEN as the step\'s default token', () => {
    const raw = RELEASE_JOBS.get('release');
    assert.equal((raw.match(/secrets\.RELEASE_PR_TOKEN/g) || []).length, 1, 'referenced exactly once');
    const body = step(FINALIZE);
    assert.match(body, /RELEASE_PR_TOKEN: \$\{\{ secrets\.RELEASE_PR_TOKEN \}\}/);
    assert.match(body, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  });

  it('retries only on the settings refusal, only when the secret is set, and only after GITHUB_TOKEN failed', () => {
    const retry = fn('open_with_release_pr_token');
    assert.match(retry, /grep -q "\$PR_BLOCKED_TEXT" \|\| return 1/, 'any other failure is never retried');
    assert.match(retry, /if \[ -z "\$\{RELEASE_PR_TOKEN:-\}" \]; then[\s\S]*?return 1/, 'no secret, no retry');
    assert.match(retry, /GH_TOKEN="\$RELEASE_PR_TOKEN" gh pr create --base main --head "\$branch"/, 'the retry is scoped to the one gh call');
    const body = step(FINALIZE);
    const sites = [...body.matchAll(/if ! open_with_release_pr_token "\$BRANCH"; then\s*\n\s*explain_pr_create_failure "\$PR_OUTPUT" "\$BRANCH"\s*\n\s*exit 1/g)];
    assert.equal(sites.length, 2, 'both gh pr create sites try the fallback before explaining and failing');
  });

  it('never prints the secret itself', () => {
    const body = step(FINALIZE);
    assert.doesNotMatch(body, /(echo|printf|summary)[^\n]*\$\{?RELEASE_PR_TOKEN\b(?!:-)/, 'only its presence is ever reported');
    assert.match(fn('token_state'), /\[ -n "\$\{RELEASE_PR_TOKEN:-\}" \]; then echo configured; else echo "not configured"; fi/);
  });

  it('a refused fallback reports itself and restores the original output for the explanation', () => {
    const retry = fn('open_with_release_pr_token');
    assert.match(retry, /::error::the RELEASE_PR_TOKEN fallback was refused too/);
    assert.match(retry, /PR_OUTPUT="\$first_output"\s*\n\s*return 1/);
  });

  it('writes every outcome to the step summary, with all three remedies on a settings refusal', () => {
    const body = step(FINALIZE);
    assert.match(fn('summary'), /printf '%s\\n' "\$@" >> "\$\{GITHUB_STEP_SUMMARY:-\/dev\/null\}"/);
    assert.match(body, /summary "### Release doc finalization \(v\$VERSION\)" "" "RELEASE_PR_TOKEN fallback: \$\(token_state\)\."/);
    const explain = fn('explain_pr_create_failure');
    assert.match(explain, /Allow GitHub Actions to create and approve pull requests\*\*/);
    assert.match(explain, /Add a \*\*RELEASE_PR_TOKEN\*\* repository secret/);
    assert.match(explain, /gh pr create --base main --head \$branch/);
    assert.match(body, /Opened with the RELEASE_PR_TOKEN fallback/);
    assert.match(body, /already finalized; no PR needed/);
  });
});

describe('scripts/release-doc-finalize.js — pure decision logic (offline, no network)', () => {
  const finalize = require('../scripts/release-doc-finalize');

  const PENDING_DOC = '# v9.9.9 — Title\n\nSome prose.\n\n## Release state\n\n'
    + 'This document is part of the release-cut PR. The cut is not merged, tagged, or published. '
    + 'This PR does not create a tag or publish a release. The later landing must be a true '
    + 'two-parent merge so the Release workflow tests and tags the landed merge SHA before publishing.\n';

  it('isAdopted: the floor is v6.8.5, nothing before it, nothing retroactive', () => {
    assert.equal(finalize.isAdopted('6.8.5'), true);
    assert.equal(finalize.isAdopted('6.8.6'), true);
    assert.equal(finalize.isAdopted('6.9.0'), true);
    assert.equal(finalize.isAdopted('7.0.0'), true);
    assert.equal(finalize.isAdopted('6.8.4'), false);
    assert.equal(finalize.isAdopted('6.7.9'), false);
    assert.equal(finalize.isAdopted('5.0.0'), false);
  });

  it('decide: a tagged + released fact set finalizes a pending doc, naming the exact commit/tag/url', () => {
    const facts = { version: '9.9.9', tag: 'v9.9.9', tagExists: true, released: true, commit: 'a'.repeat(40), url: 'https://example.invalid/v9.9.9' };
    const r = finalize.decide(PENDING_DOC, facts);
    assert.equal(r.ok, true);
    assert.equal(r.changed, true);
    assert.match(r.text, /This release is merged, tagged, and published: commit a{40}, tag v9\.9\.9, published at https:\/\/example\.invalid\/v9\.9\.9\./);
    assert.ok(r.text.startsWith('# v9.9.9 — Title\n\nSome prose.\n\n'), 'everything before the section is untouched');
  });

  it('decide: idempotent — finalizing an already-finalized doc changes nothing', () => {
    const facts = { version: '9.9.9', tag: 'v9.9.9', tagExists: true, released: true, commit: 'b'.repeat(40), url: 'https://example.invalid/v9.9.9' };
    const once = finalize.decide(PENDING_DOC, facts);
    const twice = finalize.decide(once.text, facts);
    assert.equal(twice.changed, false);
    assert.equal(twice.text, once.text);
  });

  it('decide: no tag yet → stays pending, never finalized early', () => {
    const r = finalize.decide(PENDING_DOC, { version: '9.9.9', tag: 'v9.9.9', tagExists: false, released: false });
    assert.equal(r.changed, false, 'already pending, and a missing tag must not finalize it');
    assert.match(r.text, /not merged, tagged, or published/);
  });

  it('decide: a tag that exists but a draft (unpublished) Release → stays pending, not finalized', () => {
    const r = finalize.decide(PENDING_DOC, { version: '9.9.9', tag: 'v9.9.9', tagExists: true, released: false });
    assert.equal(r.changed, false);
    assert.match(r.text, /not merged, tagged, or published/);
  });

  it('applySection: refuses when the doc has no "## Release state" heading at all, rather than guessing where to write', () => {
    const r = finalize.applySection('# no such section here\n', finalize.pendingSection());
    assert.equal(r.ok, false);
    assert.match(r.reason, /no ".*Release state.* section found/);
  });

  it('parseArgs: --version X.Y.Z is required and validated by shape', () => {
    assert.throws(() => finalize.parseArgs([]), /--version X\.Y\.Z is required/);
    assert.throws(() => finalize.parseArgs(['--version', 'not-semver']), /--version X\.Y\.Z is required/);
    assert.throws(() => finalize.parseArgs(['--version', '1.2.3', '--bogus']), /unknown argument --bogus/);
    assert.deepEqual(finalize.parseArgs(['--version', '6.8.6', '--json']), { version: '6.8.6', json: true });
  });

  it('resolveReleaseFacts: an inconclusive fetch AND an inconclusive ls-remote probe fails closed (not "tag absent")', async () => {
    const alwaysFails = () => ({ status: 1, stdout: '' });
    const r = await finalize.resolveReleaseFacts(alwaysFails, 'v9.9.9');
    assert.equal(r.ok, false, 'an unreadable fact must never read as "not tagged yet" — that would un-finalize a real release');
  });

  it('resolveReleaseFacts: a clean "no such tag" (ls-remote exit 2) reads as genuinely untagged, not an error', async () => {
    const git = (args) => {
      if (args[0] === 'fetch') return { status: 1, stdout: '' };
      if (args[0] === 'ls-remote') return { status: 2, stdout: '' };
      return { status: 1, stdout: '' };
    };
    const r = await finalize.resolveReleaseFacts(git, 'v9.9.9');
    assert.deepEqual(r, { ok: true, tagExists: false, released: false });
  });

  it('resolveReleaseFacts: tag present, Release view fails → fails closed (never defaults to "no Release")', async () => {
    const git = (args) => {
      if (args[0] === 'fetch') return { status: 0, stdout: '' };
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${'c'.repeat(40)}\n` };
      return { status: 1, stdout: '' };
    };
    const r = await finalize.resolveReleaseFacts(git, 'v9.9.9', { exec: async () => ({ exitCode: 1, stdout: '', stderr: 'rate limited' }) });
    assert.equal(r.ok, false);
  });

  it('resolveReleaseFacts: tag present, published Release confirmed → ok with commit and url', async () => {
    const git = (args) => {
      if (args[0] === 'fetch') return { status: 0, stdout: '' };
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${'d'.repeat(40)}\n` };
      return { status: 1, stdout: '' };
    };
    const r = await finalize.resolveReleaseFacts(git, 'v9.9.9', {
      exec: async () => ({ exitCode: 0, stdout: JSON.stringify({ isDraft: false, url: 'https://example.invalid/v9.9.9', tagName: 'v9.9.9' }), stderr: '' })
    });
    assert.deepEqual(r, { ok: true, tagExists: true, released: true, commit: 'd'.repeat(40), url: 'https://example.invalid/v9.9.9' });
  });

  // #3533 HOLD finding 1 (Critic): resolveReleaseFacts must not fail OPEN on
  // successful-but-malformed JSON -- JSON.parse succeeding proves nothing
  // about shape. Each case below is valid JSON that the old code would have
  // silently read as "released" (a falsy isDraft) or crashed reading .url.
  const SOME_GIT = (args) => {
    if (args[0] === 'fetch') return { status: 0, stdout: '' };
    if (args[0] === 'rev-parse') return { status: 0, stdout: `${'e'.repeat(40)}\n` };
    return { status: 1, stdout: '' };
  };
  const ghAnswering = (body) => ({ exec: async () => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: '' }) });

  for (const [label, body] of [
    ['an empty object', {}],
    ['isDraft present but missing url', { tagName: 'v9.9.9', isDraft: false }],
    ['url of the wrong type', { tagName: 'v9.9.9', isDraft: false, url: 12345 }],
    ['an empty-string url', { tagName: 'v9.9.9', isDraft: false, url: '' }],
    ['a relative-path url', { tagName: 'v9.9.9', isDraft: false, url: '/releases/v9.9.9' }],
    ['an http:// (not https://) url', { tagName: 'v9.9.9', isDraft: false, url: 'http://example.invalid/v9.9.9' }],
    ['a mismatched tagName', { tagName: 'v1.0.0', isDraft: false, url: 'https://example.invalid/v9.9.9' }],
    ['isDraft as a string, not a boolean', { tagName: 'v9.9.9', isDraft: 'false', url: 'https://example.invalid/v9.9.9' }],
  ]) {
    it(`resolveReleaseFacts: ${label} → fails closed, never guesses released:true`, async () => {
      const r = await finalize.resolveReleaseFacts(SOME_GIT, 'v9.9.9', ghAnswering(body));
      assert.equal(r.ok, false, `${label} must refuse, not silently resolve`);
    });
  }

  it('resolveReleaseFacts: a matching draft release (isDraft:true, matching tag) → ok, released:false', async () => {
    const r = await finalize.resolveReleaseFacts(SOME_GIT, 'v9.9.9', ghAnswering({ tagName: 'v9.9.9', isDraft: true }));
    assert.deepEqual(r, { ok: true, tagExists: true, released: false, commit: 'e'.repeat(40) });
  });

  it('resolveReleaseFacts: a draft release for a DIFFERENT tag → fails closed, not "this tag is draft"', async () => {
    const r = await finalize.resolveReleaseFacts(SOME_GIT, 'v9.9.9', ghAnswering({ tagName: 'v1.0.0', isDraft: true }));
    assert.equal(r.ok, false);
  });

  describe('isValidReleaseUrl (#3533 HOLD finding 1)', () => {
    it('requires an absolute https:// URL with a hostname; rejects http:, file:, relative, empty, and non-string', () => {
      assert.equal(finalize.isValidReleaseUrl('https://github.com/x/y/releases/tag/v1.0.0'), true);
      assert.equal(finalize.isValidReleaseUrl('http://github.com/x/y'), false);
      assert.equal(finalize.isValidReleaseUrl('file:///etc/passwd'), false);
      assert.equal(finalize.isValidReleaseUrl('/relative/path'), false);
      assert.equal(finalize.isValidReleaseUrl(''), false);
      assert.equal(finalize.isValidReleaseUrl(undefined), false);
      assert.equal(finalize.isValidReleaseUrl(42), false);
      assert.equal(finalize.isValidReleaseUrl('not a url at all'), false);
    });

    // #3533 HOLD finding (round 2, PRR-B): new URL() silently strips/trims
    // characters this module must never treat as absent, or the untouched
    // raw string reaches the committed doc with them still in it. Exact
    // round-trip equality (new URL(raw).href === raw) rejects every shape
    // below in one check; real GitHub URLs round-trip exactly (next test).
    const INJECTION_SHAPES = {
      'embedded LF (the exact Markdown-heading-injection reproduction)': 'https://safe.example/\n## Injected',
      'embedded CR': 'https://safe.example/\r## Injected',
      'embedded CRLF': 'https://safe.example/\r\n## Injected',
      'embedded TAB': 'https://safe.example/\t## Injected',
      'another ASCII control (NUL)': 'https://safe.example/\x00abc',
      'another ASCII control (VT)': 'https://safe.example/\x0babc',
      'leading whitespace': ' https://safe.example/abc',
      'trailing whitespace': 'https://safe.example/abc ',
      'Unicode LINE SEPARATOR (U+2028)': 'https://safe.example/ ## Injected',
      'Unicode PARAGRAPH SEPARATOR (U+2029)': 'https://safe.example/ ## Injected',
      'Unicode NEL (U+0085)': 'https://safe.example/\u0085## Injected',
    };
    for (const [label, url] of Object.entries(INJECTION_SHAPES)) {
      it(`rejects a url with ${label} — new URL() would silently strip/trim it, not reject it`, () => {
        assert.equal(finalize.isValidReleaseUrl(url), false, `${label} must be rejected`);
      });
    }

    it('every real/fixture GitHub-shaped URL round-trips exactly and is still accepted', () => {
      for (const url of [
        'https://github.com/Jason-Vaughan/TangleClaw/releases/tag/v6.8.5',
        'https://example.invalid/v9.9.9',
        'https://example.invalid/releases/tag/v9.9.9',
      ]) {
        assert.equal(new URL(url).href, url, `${url} must round-trip exactly for this test to be meaningful`);
        assert.equal(finalize.isValidReleaseUrl(url), true);
      }
    });
  });

  describe('resolveReleaseFacts / decide — URL injection defense in depth (#3533 HOLD round 2)', () => {
    it('resolveReleaseFacts: a gh release view answer with an LF-injected url → fails closed, never reaches decide()', async () => {
      const git = (args) => {
        if (args[0] === 'fetch') return { status: 0, stdout: '' };
        if (args[0] === 'rev-parse') return { status: 0, stdout: `${'f'.repeat(40)}\n` };
        return { status: 1, stdout: '' };
      };
      const r = await finalize.resolveReleaseFacts(git, 'v9.9.9', {
        exec: async () => ({ exitCode: 0, stdout: JSON.stringify({ tagName: 'v9.9.9', isDraft: false, url: 'https://safe.example/\n## Injected' }), stderr: '' })
      });
      assert.equal(r.ok, false, 'an injected url must fail closed, not resolve to released:true');
    });

    it('decide(): malicious facts (bypassing resolveReleaseFacts) still refuse at the write boundary — doc bytes unchanged, deterministic reason, no injected heading', () => {
      const pending = finalize.pendingSection();
      const doc = `# Title\n\n${pending}`;
      const maliciousFacts = { tagExists: true, released: true, commit: 'a'.repeat(40), tag: 'v9.9.9', url: 'https://safe.example/\n## Injected' };
      const r = finalize.decide(doc, maliciousFacts);
      assert.equal(r.ok, false);
      assert.match(r.reason, /not a valid, exact-round-trip HTTPS release URL/);
      // decide() returns {ok:false, reason}, never a `text` field -- there is
      // nothing a caller could mistakenly write. The original doc itself
      // was never touched: assert that directly too, for the record.
      assert.equal(doc, `# Title\n\n${pending}`, 'the original document string must be unchanged');
      assert.ok(!doc.includes('## Injected'), 'no injected heading must ever appear');
    });
  });

  describe('applySection — bounded splice, never a blind EOF replacement (#3533 HOLD finding 3)', () => {
    const FACTS = { commit: 'f'.repeat(40), tag: 'v9.9.9', url: 'https://example.invalid/releases/tag/v9.9.9' };
    const FINALIZED = finalize.finalizedSection(FACTS);
    const PENDING = finalize.pendingSection();

    it('a later top-level section after "## Release state" → refused, not silently deleted', () => {
      const doc = `# Title\n\n${PENDING}## Appendix\n\nmore stuff here\n`;
      const r = finalize.applySection(doc, FINALIZED);
      assert.equal(r.ok, false);
      assert.match(r.reason, /another top-level section follows/);
    });

    it('unexpected hand-written prose in the Release state body → refused, not silently deleted', () => {
      const doc = `# Title\n\n${finalize.RELEASE_STATE_HEADING}\n\nSomeone wrote a manual note here.\n`;
      const r = finalize.applySection(doc, FINALIZED);
      assert.equal(r.ok, false);
      assert.match(r.reason, /not one of the two recognized generated shapes/);
    });

    it('a truncated/corrupted finalized body (one field missing) → refused, not silently deleted', () => {
      const doc = `# Title\n\n${finalize.RELEASE_STATE_HEADING}\n\nThis release is merged, tagged, and published: commit ${'f'.repeat(40)}\n`;
      const r = finalize.applySection(doc, FINALIZED);
      assert.equal(r.ok, false);
      assert.match(r.reason, /not one of the two recognized generated shapes/);
    });

    it('pending → finalized transition still applies (positive case)', () => {
      const doc = `# Title\n\n${PENDING}`;
      const r = finalize.applySection(doc, FINALIZED);
      assert.equal(r.ok, true);
      assert.equal(r.text, `# Title\n\n${FINALIZED}`);
    });

    it('already finalized, re-run with the identical section → idempotent, no silent loss', () => {
      const doc = `# Title\n\n${FINALIZED}`;
      const r = finalize.applySection(doc, FINALIZED);
      assert.equal(r.ok, true);
      assert.equal(r.text, doc);
    });

    it('finalized for an OLDER run → correctly replaced by the new finalized section', () => {
      const older = finalize.finalizedSection({ commit: 'a'.repeat(40), tag: 'v9.9.8', url: 'https://example.invalid/releases/tag/v9.9.8' });
      const doc = `# Title\n\n${older}`;
      const r = finalize.applySection(doc, FINALIZED);
      assert.equal(r.ok, true);
      assert.equal(r.text, `# Title\n\n${FINALIZED}`);
    });
  });
});

// A live cross-check against real tag/Release status was tried here and in
// test/ci-evidence.test.js and withdrawn (#3533): `gh release view` refuses
// outright with no token, even for a public release, and test.yml's "Run
// test suite" step carries no GH_TOKEN -- the check would be permanently
// red in real CI for an auth reason unrelated to the actual invariant.
// The full real-state check (exact tag peel + published non-draft Release)
// remains mandatory in PRODUCTION: release.yml's own authenticated
// finalization step (which does carry secrets.GITHUB_TOKEN) verifies it
// before every doc-only update, every release. What this file keeps is
// full offline coverage of scripts/release-doc-finalize.js's own decision
// logic above -- including the tag-peel and published/draft Release cases,
// exercised through resolveReleaseFacts()'s injectable `exec`, not a live
// network call.

describe('release.yml opts test.yml\'s workflow_call into the #3563 medium exemption, and only there (#3597)', () => {
  it('allow-medium-failure:true appears exactly once across every release.yml job, and only on the test job', () => {
    const all = [...RELEASE.matchAll(/^\s*allow-medium-failure:\s*true\s*$/gm)];
    assert.equal(all.length, 1, `expected exactly one allow-medium-failure:true, found ${all.length}`);
    const testJob = code(RELEASE_JOBS.get('test') || '');
    assert.match(testJob, /^\s+allow-medium-failure:\s*true\s*$/m, 'release.yml\'s test job must pass allow-medium-failure: true');
  });

  it('soak and release carry no allow-medium-failure, and release keeps its existing fail-closed shape', () => {
    const soak = code(RELEASE_JOBS.get('soak') || '');
    assert.doesNotMatch(soak, /allow-medium-failure/, 'the soak job must not opt into the medium exemption');
    assert.doesNotMatch(PUBLISH, /allow-medium-failure/, 'the release job must not opt into the medium exemption');
    // Re-assert (not just trust) the pre-existing invariants this change
    // must not disturb: needs: [test, soak] and no status function.
    assert.match(PUBLISH, /^\s+needs:\s+\[\s*test\s*,\s*soak\s*\]\s*$/m);
    const ifs = [...PUBLISH.matchAll(/^ {4}if:\s*(.*)$/gm)].map((m) => m[1]);
    for (const cond of ifs) {
      assert.doesNotMatch(cond, /always\(\)|cancelled\(\)|failure\(\)/, `job-level if: ${cond}`);
    }
  });

  it('test.yml\'s test-medium job is the only place continue-on-error exists, and it is conditioned on this exact input', () => {
    const medium = TEST_JOBS.get('test-medium');
    assert.ok(medium, 'test.yml has no test-medium job');
    assert.match(code(medium), /continue-on-error:\s*\$\{\{\s*inputs\.allow-medium-failure\s*==\s*true\s*\}\}/);
    const jobsBlock = topLevelBlock(TEST, 'jobs');
    const occurrences = [...code(jobsBlock).matchAll(/^\s*continue-on-error:/gm)];
    assert.equal(occurrences.length, 1, `expected exactly one continue-on-error in test.yml, found ${occurrences.length}`);
  });

  it('workflow_call declares allow-medium-failure as optional, boolean, defaulting false -- directly, not via a sibling or a misplaced attribute (#3597 PRR-B HOLD / PRR-A N1)', () => {
    // Narrow, direct-child scoping only -- deliberately NOT the adversarial
    // fixture suite (that proof lives once, in ci-workflow.test.js's own
    // #3597 describe, over the same `inputBody` extraction logic; re-running
    // it here would duplicate a claim about the EXTRACTOR, not add a new
    // claim about this file's own cross-workflow concern).
    const on = code(topLevelBlock(TEST, 'on'));
    const inputsStart = on.indexOf('\n    inputs:');
    assert.ok(inputsStart !== -1, 'workflow_call.inputs missing');
    const inputsBlock = on.slice(inputsStart + 1);
    const nameStart = inputsBlock.indexOf('\n      allow-medium-failure:');
    assert.ok(nameStart !== -1, 'input "allow-medium-failure" not found');
    const rest = inputsBlock.slice(nameStart + 1);
    const next = rest.slice(1).search(/^      \w[\w-]*:/m);
    const body = next === -1 ? rest : rest.slice(0, next + 1);
    assert.match(body, /^ {8}type: boolean *$/m);
    assert.match(body, /^ {8}required: false *$/m);
    assert.match(body, /^ {8}default: false *$/m);
  });
});
