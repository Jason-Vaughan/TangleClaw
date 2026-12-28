'use strict';

// #2601 (Architect Ruling A2601): cross-engine Builder `gh pr merge` role
// guard. lib/merge-role-guard.js is a pure library: no environment read,
// no real command interception. Every assertion here drives the real
// exported function.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../lib/merge-role-guard');

describe('merge-role-guard: exported vocabulary', () => {
  it('exposes its own role/method vocabulary', () => {
    assert.deepEqual(guard.ROLE_CATEGORIES, ['builder', 'reviewer', 'architect', 'pm', 'integrator']);
    assert.deepEqual(guard.FORBIDDEN_ROLE_CATEGORIES, ['builder', 'reviewer', 'architect', 'pm']);
    assert.equal(guard.ALLOWED_MERGE_METHOD, 'merge');
    assert.deepEqual(guard.MERGE_METHODS, ['merge', 'squash', 'rebase']);
    assert.deepEqual(guard.SHORT_METHOD_FLAGS, { m: 'merge', s: 'squash', r: 'rebase' });
  });
});

describe('merge-role-guard: detectMergeInvocation (#2601)', () => {
  it('recognizes a plain "gh pr merge" invocation', () => {
    const r = guard.detectMergeInvocation('gh pr merge 123 --merge');
    assert.equal(r.isMergeInvocation, true);
    assert.equal(r.mergeMethod, 'merge');
    assert.equal(r.via, 'gh-pr-merge');
  });

  it('recognizes "gh api ... /pulls/<n>/merge"', () => {
    const r = guard.detectMergeInvocation('gh api -X PUT repos/Jason-Vaughan/TangleClaw/pulls/42/merge -f merge_method=merge');
    assert.equal(r.isMergeInvocation, true);
    assert.equal(r.via, 'gh-api');
    assert.equal(r.mergeMethod, 'merge');
  });

  it('recognizes a raw "curl -X PUT .../pulls/<n>/merge"', () => {
    const r = guard.detectMergeInvocation('curl -X PUT https://api.github.com/repos/x/y/pulls/5/merge -d \'{"merge_method":"squash"}\'');
    assert.equal(r.isMergeInvocation, true);
    assert.equal(r.via, 'rest-put');
    assert.equal(r.mergeMethod, 'squash');
  });

  it('is not a merge invocation for an unrelated command, even one mentioning "merge" loosely', () => {
    const r = guard.detectMergeInvocation('git log --oneline main..feature-merge-branch');
    assert.equal(r.isMergeInvocation, false);
    assert.equal(r.mergeMethod, null);
    assert.equal(r.via, null);
  });

  it('is not a merge invocation for "gh pr view" or "gh pr checks"', () => {
    assert.equal(guard.detectMergeInvocation('gh pr view 123').isMergeInvocation, false);
    assert.equal(guard.detectMergeInvocation('gh pr checks 123 --watch').isMergeInvocation, false);
  });

  it('refuses nothing on a missing/non-string commandText -- reports no invocation instead', () => {
    assert.equal(guard.detectMergeInvocation(undefined).isMergeInvocation, false);
    assert.equal(guard.detectMergeInvocation('').isMergeInvocation, false);
  });

  it('reads no merge method at all when none is named', () => {
    const r = guard.detectMergeInvocation('gh pr merge 123');
    assert.equal(r.isMergeInvocation, true);
    assert.equal(r.mergeMethod, null);
  });

  it('recognizes --squash and --rebase the same way as --merge', () => {
    assert.equal(guard.detectMergeInvocation('gh pr merge 123 --squash').mergeMethod, 'squash');
    assert.equal(guard.detectMergeInvocation('gh pr merge 123 --rebase').mergeMethod, 'rebase');
  });

  it('recognizes gh pr merge\'s own documented short aliases -s/-r/-m (PRR-B I-Gate Round 1 #1 on PR #2865)', () => {
    assert.equal(guard.detectMergeInvocation('gh pr merge 123 -s').mergeMethod, 'squash');
    assert.equal(guard.detectMergeInvocation('gh pr merge 123 -r').mergeMethod, 'rebase');
    assert.equal(guard.detectMergeInvocation('gh pr merge 123 -m').mergeMethod, 'merge');
  });

  it('does not mistake a long flag\'s own letters for a short alias (-s inside --squash is not a second match)', () => {
    const r = guard.detectMergeInvocation('gh pr merge 123 --squash');
    assert.equal(r.mergeMethod, 'squash');
  });

  it('does not mistake an unrelated short flag for a merge-method alias', () => {
    const r = guard.detectMergeInvocation('gh pr merge 123 -d');
    assert.equal(r.mergeMethod, null);
  });

  it('a short alias in the middle of other flags is still recognized', () => {
    assert.equal(guard.detectMergeInvocation('gh pr merge 123 -s --match-head-commit abc').mergeMethod, 'squash');
  });
});

describe('merge-role-guard: evaluateMergeRoleGuard (#2601)', () => {
  it('refuses a non-string commandText', () => {
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 123 }).code, 'MERGE_ROLE_GUARD_INVALID');
  });

  it('refuses a non-string role or lane when present', () => {
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 1', role: 42 }).code, 'MERGE_ROLE_GUARD_INVALID');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 1', lane: 42 }).code, 'MERGE_ROLE_GUARD_INVALID');
  });

  it('allows any command that is not a PR-merge invocation, whatever the role', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'git status', role: 'builder' });
    assert.equal(r.ok, true);
    assert.equal(r.result.allowed, true);
  });

  for (const role of ['builder', 'reviewer', 'architect', 'pm']) {
    it(`refuses a "${role}" role from merging (Rule #282)`, () => {
      const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', role });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MERGE_ROLE_FORBIDDEN');
    });
  }

  for (const [lane, label] of [['TC-Lane-A', 'builder'], ['TC-Lane-B', 'builder'], ['TC-Lane-C', 'builder'], ['TC-Lane-D', 'builder'],
    ['TC-Lane-PRR-A', 'reviewer'], ['TC-Lane-PRR-B', 'reviewer'], ['TC-Lane-Arc', 'architect'], ['TC-Lane-PM', 'pm']]) {
    it(`refuses lane "${lane}" (resolves as ${label}) from merging`, () => {
      const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', lane });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'MERGE_ROLE_FORBIDDEN');
    });
  }

  it('allows role "integrator" to merge with --merge', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', role: 'integrator' });
    assert.equal(r.ok, true);
    assert.equal(r.result.reason, 'authorized Integrator');
  });

  it('allows lane "TC-Lane-INT" to merge with --merge', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', lane: 'TC-Lane-INT' });
    assert.equal(r.ok, true);
  });

  it('allows an explicit operator context to merge with --merge', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', isOperator: true });
    assert.equal(r.ok, true);
    assert.equal(r.result.reason, 'explicit operator context');
  });

  it('refuses an integrator using --squash with MERGE_METHOD_FORBIDDEN, not MERGE_ROLE_FORBIDDEN', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --squash', role: 'integrator' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
  });

  it('refuses the operator using --rebase the same way', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --rebase', isOperator: true });
    assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
  });

  it('refuses an authorized Integrator using the short -s alias just as it would --squash (PRR-B I-Gate Round 1 #1 on PR #2865)', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 -s', role: 'integrator' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
  });

  it('refuses the operator using the short -r alias just as it would --rebase', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 -r', isOperator: true });
    assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
  });

  it('allows the short -m alias, same as --merge', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 -m', role: 'integrator' });
    assert.equal(r.ok, true);
  });

  it('a forbidden role using --squash is refused for the role, not the method (role checked first)', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --squash', role: 'builder' });
    assert.equal(r.code, 'MERGE_ROLE_FORBIDDEN');
  });

  it('an unrecognized role AND lane (neither given) is refused, failing closed', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MERGE_ROLE_FORBIDDEN');
  });

  it('isOperator: true overrides a forbidden role, never the reverse', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', role: 'builder', isOperator: true });
    assert.equal(r.ok, true);
    assert.equal(r.result.reason, 'explicit operator context');
  });

  it('an explicit role takes priority over a lane id when both are given', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', role: 'integrator', lane: 'TC-Lane-B' });
    assert.equal(r.ok, true);
  });

  it('a merge method with no --merge/--squash/--rebase flag at all is allowed for an authorized caller (defaults to the GitHub API default, not refused here)', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123', role: 'integrator' });
    assert.equal(r.ok, true);
  });

  it('refuses a forbidden-role gh api merge invocation the same way as gh pr merge', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh api -X PUT repos/x/y/pulls/5/merge', role: 'reviewer' });
    assert.equal(r.code, 'MERGE_ROLE_FORBIDDEN');
  });
});

describe('merge-role-guard: multi-fleet Integrators & standalone merge methods (#3110)', () => {
  for (const lane of ['TC-Lane-INT', 'TV-INT', 'TiLT-v2', 'Monad-1']) {
    it(`_resolveRoleCategory resolves lane "${lane}" as 'integrator'`, () => {
      assert.equal(guard._resolveRoleCategory({ lane }), 'integrator');
    });
  }

  it('_resolveRoleCategory resolves a "<fleet>-Lane-INT" shape as integrator too', () => {
    assert.equal(guard._resolveRoleCategory({ lane: 'TV-Lane-INT' }), 'integrator');
  });

  it('_resolveRoleCategory does not treat an unrelated "...INT"-containing lane as an integrator', () => {
    assert.equal(guard._resolveRoleCategory({ lane: 'Sprint-INT-Thing' }), null);
  });

  it('_resolveRoleCategory resolves "TiLT v2" (a space, the real stored project name) the same as "TiLT-v2"', () => {
    // PRR-B I-Gate R1 BLOCKING 2 (PR #3118): lib/routes/sessions.js resolves this module's
    // `lane` from store.projects' own `name` column, which holds the space, not the
    // tmux-session-name form a hyphen would be.
    assert.equal(guard._resolveRoleCategory({ lane: 'TiLT v2' }), 'integrator');
  });

  for (const [lane, category] of [
    ['Medusa-PM', 'pm'], ['TV-PM', 'pm'], ['Zig-PM', 'pm'],
    ['Medusa-Arc', 'architect'],
    ['Medusa-PRR', 'reviewer'], ['TC-Lane-Obsr', 'reviewer'], ['TV-Obsr', 'reviewer'], ['Medusa-Obsr', 'reviewer'],
    ['TV-Lane-A', 'builder'], ['Medusa-Lane-A', 'builder']
  ]) {
    it(`_resolveRoleCategory resolves the multi-fleet lane "${lane}" as '${category}' (#3110, PRR-B I-Gate R1 BLOCKING 2)`, () => {
      assert.equal(guard._resolveRoleCategory({ lane }), category);
    });
  }

  it('_resolveRoleCategory does not generalize the builder pattern to a bare "<fleet>-<letter>" with no "Lane"', () => {
    assert.equal(guard._resolveRoleCategory({ lane: 'TV-A' }), null);
  });

  for (const lane of ['TC-Lane-INT', 'TV-INT', 'TiLT-v2', 'Monad-1']) {
    it(`allows lane "${lane}" to merge with --merge`, () => {
      const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', lane });
      assert.equal(r.ok, true);
    });
  }

  it('allows Monad-1 to merge with --squash (Rule #401 standalone-repo convention)', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --squash', lane: 'Monad-1' });
    assert.equal(r.ok, true);
    assert.equal(r.result.allowed, true);
  });

  it('allows Monad-1 to merge with the short -s alias, same as --squash', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 -s', lane: 'Monad-1' });
    assert.equal(r.ok, true);
  });

  it('still refuses TC-Lane-INT (and every other fleet) using --squash -- the Monad-1 exception does not generalize', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --squash', lane: 'TC-Lane-INT' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
  });

  it('still refuses TV-INT and TiLT-v2 using --squash -- only Monad-1 by name is exempted', () => {
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --squash', lane: 'TV-INT' }).code, 'MERGE_METHOD_FORBIDDEN');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --squash', lane: 'TiLT-v2' }).code, 'MERGE_METHOD_FORBIDDEN');
  });

  it('refuses Monad-1 using --rebase -- the exception is squash-only, not every non-merge method', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --rebase', lane: 'Monad-1' });
    assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
  });

  it('allowedMergeMethods generalizes the same exception to any other caller named per call', () => {
    // Another fleet's Integrator, not TangleClaw's own: since #4404 a
    // TC-Lane-* lane is true-merge-only whatever set is offered (see the
    // #4404 block below), so the per-call hatch is shown on TV-INT.
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --rebase', lane: 'TV-INT', allowedMergeMethods: ['rebase'] });
    assert.equal(r.ok, true);
  });

  it('refuses a non-array allowedMergeMethods', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --merge', lane: 'Monad-1', allowedMergeMethods: 'squash' });
    assert.equal(r.code, 'MERGE_ROLE_GUARD_INVALID');
  });

  it('a forbidden role\'s lane is still checked for role before the Monad-1 squash exception could apply', () => {
    // A builder lane cannot spoof an exception meant for Monad-1's own identity.
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 123 --squash', lane: 'TC-Lane-A' });
    assert.equal(r.code, 'MERGE_ROLE_FORBIDDEN');
  });
});

describe('merge-role-guard: merge-method policy for the actual target, TangleClaw true-merge-only (#4404, A-691-4404-1)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const TC = 'https://github.com/Jason-Vaughan/TangleClaw.git';
  const ACME = 'git@github.com:acme/widgets.git';

  /** A temp checkout root holding `.tangleclaw/project.json` with `raw`, or none. @returns {string} */
  function root(raw) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4404-'));
    if (raw !== undefined) {
      fs.mkdirSync(path.join(dir, '.tangleclaw'));
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), raw);
    }
    return dir;
  }

  it('exports the floors and the policy kinds', () => {
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('TC-Lane-INT'), true);
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('TC-Lane-A'), true);
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('TV-INT'), false);
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('Monad-1'), false);
    assert.deepEqual(guard.TRUE_MERGE_ONLY_REPOS, ['github.com/Jason-Vaughan/TangleClaw']);
    assert.equal(guard.DEFAULT_REPO_HOST, 'github.com');
    assert.equal(guard.isTrueMergeOnlyRepo('jason-vaughan/tangleclaw'), true);
    assert.equal(guard.isTrueMergeOnlyRepo('acme/widgets'), false);
    assert.equal(guard.isTrueMergeOnlyRepo(null), false);
    assert.deepEqual(guard.MERGE_POLICY_KINDS, ['unrestricted', 'restricted', 'undeterminable']);
  });

  it('mergeMethodsProblem accepts a non-empty distinct subset and names what is wrong otherwise', () => {
    assert.equal(guard.mergeMethodsProblem(['squash']), null);
    assert.equal(guard.mergeMethodsProblem(['merge', 'squash', 'rebase']), null);
    assert.match(guard.mergeMethodsProblem([]), /non-empty array/);
    assert.match(guard.mergeMethodsProblem('squash'), /non-empty array/);
    assert.match(guard.mergeMethodsProblem(['squash', 'fast-forward']), /may hold only merge, squash, rebase/);
    assert.match(guard.mergeMethodsProblem(['squash', 'squash']), /must not repeat/);
  });

  it('readProjectMergeMethods keeps absent, listed and invalid apart (absent is never invalid, invalid is never absent)', () => {
    const none = root('{}');
    const listed = root(JSON.stringify({ mergeMethods: ['squash', 'rebase'] }));
    const badValue = root(JSON.stringify({ mergeMethods: 'squash' }));
    const badJson = root('{not json');
    const notObject = root('[1]');
    try {
      const f = (d) => path.join(d, '.tangleclaw', 'project.json');
      assert.equal(guard.readProjectMergeMethods(f(none)).kind, 'none');
      assert.deepEqual(guard.readProjectMergeMethods(f(listed)), { kind: 'list', methods: ['squash', 'rebase'], reason: `mergeMethods in ${f(listed)}: squash, rebase` });
      assert.equal(guard.readProjectMergeMethods(f(badValue)).kind, 'invalid');
      assert.match(guard.readProjectMergeMethods(f(badValue)).reason, /must be a non-empty array/);
      assert.equal(guard.readProjectMergeMethods(f(badJson)).kind, 'invalid');
      assert.match(guard.readProjectMergeMethods(f(badJson)).reason, /could not be read as JSON/);
      assert.equal(guard.readProjectMergeMethods(f(notObject)).kind, 'invalid');
      assert.equal(guard.readProjectMergeMethods(path.join(none, 'missing.json')).kind, 'invalid');
    } finally {
      for (const d of [none, listed, badValue, badJson, notObject]) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('parseRepoFromCommand reads --repo/-R in every gh spelling and the REST path, else null', () => {
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo acme/widgets --squash'), 'github.com/acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 -R acme/widgets'), 'github.com/acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo=github.com/acme/widgets'), 'github.com/acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=squash'), 'github.com/acme/widgets');
    assert.equal(guard.parseRepoFromCommand('curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge'), 'github.com/acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --squash'), null);
    assert.equal(guard.parseRepoFromCommand(''), null);
  });

  it('detectMergeInvocation carries the named repository, null when the checkout decides', () => {
    assert.equal(guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets').repo, 'github.com/acme/widgets');
    assert.equal(guard.detectMergeInvocation('gh pr merge 7').repo, null);
    assert.equal(guard.detectMergeInvocation('gh pr view 7 --repo acme/widgets').repo, null);
  });

  it('repoFromOriginUrl reads https, ssh and ssh:// remotes with or without .git', () => {
    assert.equal(guard.repoFromOriginUrl('https://github.com/acme/widgets.git'), 'github.com/acme/widgets');
    assert.equal(guard.repoFromOriginUrl('https://github.com/acme/widgets'), 'github.com/acme/widgets');
    assert.equal(guard.repoFromOriginUrl('git@github.com:acme/widgets.git'), 'github.com/acme/widgets');
    assert.equal(guard.repoFromOriginUrl('ssh://git@github.com/acme/widgets.git'), 'github.com/acme/widgets');
    assert.equal(guard.repoFromOriginUrl(''), null);
    assert.equal(guard.repoFromOriginUrl(null), null);
  });

  it('findProjectConfigFile walks up from a subdirectory and answers null above every project', () => {
    const base = root();
    try {
      const proj = path.join(base, 'proj');
      fs.mkdirSync(path.join(proj, '.tangleclaw'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'deep', 'er'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.tangleclaw', 'project.json'), '{}');
      assert.equal(guard.findProjectConfigFile(path.join(proj, 'deep', 'er')), path.join(proj, '.tangleclaw', 'project.json'));
      fs.mkdirSync(path.join(base, 'bare'));
      assert.equal(guard.findProjectConfigFile(path.join(base, 'bare')), null);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('locateProjectConfig tells absence from a lookup failure: a symlink loop is a failure, never "no configuration"', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4404-lookup-'));
    try {
      fs.mkdirSync(path.join(base, 'plain'));
      const absent = guard.locateProjectConfig(path.join(base, 'plain'));
      assert.deepEqual(absent, { configFile: null, error: null }, 'nothing above the directory: absent, no error');
      const fileInTheWay = path.join(base, 'file-in-the-way');
      fs.mkdirSync(fileInTheWay);
      fs.writeFileSync(path.join(fileInTheWay, '.tangleclaw'), 'not a directory');
      assert.deepEqual(guard.locateProjectConfig(fileInTheWay), { configFile: null, error: null }, 'a file where the directory would be is absence (ENOTDIR), and the walk goes on');
      const loop = path.join(base, 'loop');
      fs.mkdirSync(path.join(loop, '.tangleclaw'), { recursive: true });
      fs.symlinkSync('project.json', path.join(loop, '.tangleclaw', 'project.json'));
      fs.mkdirSync(path.join(loop, 'sub'));
      const failed = guard.locateProjectConfig(path.join(loop, 'sub'));
      assert.equal(failed.configFile, null);
      assert.match(failed.error, /project\.json: ELOOP$/, 'the failure names the path and the code');
      assert.equal(guard.findProjectConfigFile(path.join(loop)), null, 'the path-only reader answers null for both, which is why the policy never uses it alone');
      const policy = guard.resolveMergePolicy({ cwd: loop, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME });
      assert.equal(policy.kind, 'undeterminable', 'an unexamined project file is not an absent one');
      assert.equal(policy.basis, 'undeterminable');
      assert.match(policy.reason, /lookup failed at .*ELOOP; an unexamined/);
      const notFile = path.join(base, 'dir-named-json');
      fs.mkdirSync(path.join(notFile, '.tangleclaw', 'project.json'), { recursive: true });
      assert.match(guard.locateProjectConfig(notFile).error, /not a regular file$/);
      assert.equal(guard.resolveMergePolicy({ cwd: notFile, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME }).kind, 'undeterminable');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('an unresolved target is undeterminable: no repository named and no readable origin, whatever the lane or the checkout lists', () => {
    const none = root();
    const listed = root(JSON.stringify({ mergeMethods: ['squash'] }));
    try {
      for (const lane of ['TV-INT', 'TC-Lane-INT']) {
        for (const cwd of [none, listed]) {
          const r = guard.resolveMergePolicy({ cwd, commandText: 'gh pr merge 7 --squash', lane, originUrl: null });
          assert.equal(r.kind, 'undeterminable', `${lane} in ${cwd === none ? 'an unconfigured' : 'a squash-listed'} checkout`);
          assert.equal(r.target, null);
          assert.equal(r.basis, 'undeterminable');
          assert.match(r.reason, /names no repository and this checkout has no readable origin remote/);
        }
      }
      const named = guard.resolveMergePolicy({ cwd: none, commandText: 'gh pr merge 7 --repo acme/widgets --squash', lane: 'TV-INT', originUrl: null });
      assert.equal(named.kind, 'undeterminable', 'a named repository with no origin to match it against stays undeterminable too');
      assert.equal(named.target, 'github.com/acme/widgets');
      assert.match(named.reason, /no readable origin to match it against/);
    } finally {
      fs.rmSync(none, { recursive: true, force: true }); fs.rmSync(listed, { recursive: true, force: true });
    }
  });

  describe('resolveMergePolicy (§1 unrestricted, §2 explicit restrictions, §3 TangleClaw floors)', () => {
    it('an ordinary repository with no project file, no list, or an explicit null is unrestricted: the repository decides', () => {
      const none = root();
      const empty = root('{}');
      const nul = root(JSON.stringify({ mergeMethods: null }));
      try {
        const c = guard.resolveMergePolicy({ cwd: nul, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME });
        assert.equal(c.kind, 'unrestricted', 'mergeMethods: null is the documented "no restriction"');
        assert.equal(c.basis, 'unrestricted-managed');
        const a = guard.resolveMergePolicy({ cwd: none, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME });
        assert.equal(a.kind, 'unrestricted');
        assert.equal(a.basis, 'unrestricted-managed');
        assert.equal(a.methods, null);
        assert.equal(a.target, 'github.com/acme/widgets');
        assert.match(a.reason, /no .*project\.json at or above/);
        const b = guard.resolveMergePolicy({ cwd: empty, commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', originUrl: ACME });
        assert.equal(b.kind, 'unrestricted');
        assert.match(b.reason, /configures no mergeMethods/);
      } finally {
        fs.rmSync(none, { recursive: true, force: true }); fs.rmSync(empty, { recursive: true, force: true }); fs.rmSync(nul, { recursive: true, force: true });
      }
    });

    it('a valid list restricts all three methods for the checkout\'s own repository, named or not', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const own = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME });
        assert.deepEqual([own.kind, own.methods, own.source, own.basis], ['restricted', ['squash'], 'project-config', 'standalone-restricted']);
        const named = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --repo ACME/Widgets --merge', lane: 'TV-INT', originUrl: ACME });
        assert.deepEqual([named.kind, named.methods], ['restricted', ['squash']], 'the same repository, case aside');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('absent is unrestricted; malformed, unreadable and not-an-object are undeterminable, never read as absent', () => {
      for (const [raw, re] of [[JSON.stringify({ mergeMethods: 'squash' }), /must be a non-empty array/], ['{not json', /could not be read as JSON/], ['[]', /not a JSON object/], [JSON.stringify({ mergeMethods: ['squash', 'ff'] }), /may hold only/]]) {
        const d = root(raw);
        try {
          const r = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME });
          assert.equal(r.kind, 'undeterminable', raw);
          assert.equal(r.methods, null);
          assert.match(r.reason, re);
        } finally {
          fs.rmSync(d, { recursive: true, force: true });
        }
      }
    });

    it('a command naming another repository never borrows this checkout\'s list: its policy is undeterminable here, the TangleClaw repository included', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const other = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --repo other/repo --squash', lane: 'TV-INT', originUrl: ACME });
        assert.equal(other.kind, 'undeterminable');
        assert.equal(other.basis, 'undeterminable');
        assert.equal(other.target, 'github.com/other/repo');
        const tc = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 4404 --repo Jason-Vaughan/TangleClaw --merge', lane: 'TV-INT', originUrl: ACME });
        assert.equal(tc.kind, 'undeterminable', 'a known floor bounds the method; it does not say the target has no further restriction');
        assert.equal(tc.target, 'github.com/Jason-Vaughan/TangleClaw');
        const tcRest = guard.resolveMergePolicy({ cwd: d, commandText: 'curl -X PUT https://api.github.com/repos/jason-vaughan/tangleclaw/pulls/4404/merge -d \'{"merge_method":"merge"}\'', lane: 'TV-INT', originUrl: ACME });
        assert.equal(tcRest.kind, 'undeterminable');
        assert.match(other.reason, /names repository github\.com\/other\/repo, not this checkout's origin \(github\.com\/acme\/widgets\)/);
        const noOrigin = guard.resolveMergePolicy({ cwd: d, commandText: 'gh api repos/acme/widgets/pulls/7/merge -f merge_method=squash', lane: 'TV-INT', originUrl: null });
        assert.equal(noOrigin.kind, 'undeterminable', 'no origin to match the named repository against');
        assert.match(noOrigin.reason, /no readable origin/);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('TangleClaw\'s fleet floor: a TC-Lane-* lane is bounded to a true merge, whatever the checkout lists', () => {
      const d = root(JSON.stringify({ mergeMethods: ['merge', 'squash', 'rebase'] }));
      try {
        for (const lane of ['TC-Lane-INT', 'tc-lane-int', 'TC-Lane-A']) {
          const r = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --squash', lane, originUrl: ACME });
          assert.deepEqual([r.kind, r.methods], ['restricted', ['merge']], lane);
          assert.match(r.source, /tangleclaw-fleet/);
        }
        const none = root();
        try {
          const r = guard.resolveMergePolicy({ cwd: none, commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-INT', originUrl: ACME });
          assert.deepEqual([r.kind, r.methods, r.source, r.basis], ['restricted', ['merge'], 'tangleclaw-fleet', 'tangleclaw-floor'], 'no project file: the floor alone');
        } finally {
          fs.rmSync(none, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('TangleClaw\'s repository floor: the TangleClaw repository as target is bounded to a true merge from any checkout and lane', () => {
      const widened = root(JSON.stringify({ mergeMethods: ['merge', 'squash', 'rebase'] }));
      const acme = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const byOrigin = guard.resolveMergePolicy({ cwd: widened, commandText: 'gh pr merge 4404 --squash', lane: 'TV-INT', originUrl: TC });
        assert.deepEqual([byOrigin.kind, byOrigin.methods, byOrigin.target], ['restricted', ['merge'], 'github.com/Jason-Vaughan/TangleClaw']);
        assert.match(byOrigin.source, /tangleclaw-repository/);
        const byFlagOwn = guard.resolveMergePolicy({ cwd: widened, commandText: 'gh pr merge 4404 --repo jason-vaughan/tangleclaw --squash', lane: 'TV-INT', originUrl: TC });
        assert.deepEqual([byFlagOwn.kind, byFlagOwn.methods], ['restricted', ['merge']], 'named, but it IS this checkout\'s origin: the floor applies over the widened list');
        const byRestOwn = guard.resolveMergePolicy({ cwd: widened, commandText: 'curl -X PUT https://api.github.com/repos/Jason-Vaughan/TangleClaw/pulls/4404/merge -d \'{"merge_method":"rebase"}\'', lane: 'TV-INT', originUrl: TC });
        assert.deepEqual([byRestOwn.kind, byRestOwn.methods], ['restricted', ['merge']]);
        assert.equal(acme !== null, true);
        const both = guard.resolveMergePolicy({ cwd: widened, commandText: 'gh pr merge 4404 --squash', lane: 'TC-Lane-INT', originUrl: TC });
        assert.equal(both.source, 'tangleclaw-fleet+tangleclaw-repository+project-config', 'the configured list is a consulted source even when it names all three methods');
        assert.deepEqual(both.methods, ['merge'], 'the floor still wins over the widened list');
      } finally {
        fs.rmSync(widened, { recursive: true, force: true }); fs.rmSync(acme, { recursive: true, force: true });
      }
    });

    it('restrictions intersect: a squash-only list under the TangleClaw floor leaves no method at all', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const r = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 4404 --squash', lane: 'TV-INT', originUrl: TC });
        assert.deepEqual([r.kind, r.methods, r.basis], ['restricted', [], 'standalone-restricted+tangleclaw-floor']);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });
  });

  describe('evaluateMergeRoleGuard with a resolved policy', () => {
    const unrestricted = { kind: 'unrestricted', methods: null, target: 'acme/widgets', source: null, reason: 'no project.json' };
    const squashOnly = { kind: 'restricted', methods: ['squash'], target: 'acme/widgets', source: 'project-config', reason: 'mergeMethods: squash' };
    const multi = { kind: 'restricted', methods: ['squash', 'rebase'], target: 'acme/widgets', source: 'project-config', reason: 'mergeMethods: squash, rebase' };
    const unknown = { kind: 'undeterminable', methods: null, target: 'other/repo', source: null, reason: 'names repository other/repo' };

    it('unrestricted: another fleet\'s Integrator may request any method, or none, and the repository decides', () => {
      for (const cmd of ['gh pr merge 7 --merge', 'gh pr merge 7 --squash', 'gh pr merge 7 --rebase', 'gh pr merge 7 -s', 'gh pr merge 7']) {
        const r = guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: unrestricted });
        assert.equal(r.ok, true, cmd);
        assert.match(r.result.reason, /the repository decides/);
      }
    });

    it('restricted: a squash-only list refuses merge AND rebase, permits squash, and refuses a request naming no method', () => {
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', mergePolicy: squashOnly }).ok, true);
      const merge = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', mergePolicy: squashOnly });
      assert.equal(merge.code, 'MERGE_METHOD_FORBIDDEN');
      assert.match(merge.message, /--merge is forbidden; this target's policy allows --squash/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', mergePolicy: squashOnly }).code, 'MERGE_METHOD_FORBIDDEN');
      const none = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7', lane: 'TV-INT', mergePolicy: squashOnly });
      assert.equal(none.code, 'MERGE_METHOD_AMBIGUOUS');
      assert.match(none.message, /restricted to --squash/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', mergePolicy: multi }).ok, true);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', mergePolicy: multi }).code, 'MERGE_METHOD_FORBIDDEN');
    });

    it('undeterminable: every method is refused, merge included, with the reason', () => {
      for (const cmd of ['gh pr merge 7 --merge', 'gh pr merge 7 --squash', 'gh pr merge 7']) {
        const r = guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: unknown });
        assert.equal(r.code, 'MERGE_POLICY_UNDETERMINED', cmd);
        assert.match(r.message, /names repository other\/repo/);
      }
    });

    it('the role is checked before any policy: a Builder is refused for the role under every kind', () => {
      for (const policy of [unrestricted, squashOnly, unknown]) {
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-Lane-A', mergePolicy: policy }).code, 'MERGE_ROLE_FORBIDDEN');
      }
    });

    it('TangleClaw\'s fleet is bounded to a true merge here too, even against an unrestricted or widened policy (zero gap, no per-call widening)', () => {
      const widened = { kind: 'restricted', methods: ['merge', 'squash', 'rebase'], target: 'acme/widgets', source: 'project-config', reason: 'all three' };
      for (const policy of [unrestricted, widened]) {
        for (const lane of ['TC-Lane-INT', 'tc-lane-int']) {
          const ok = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane, mergePolicy: policy });
          assert.equal(ok.ok, true, lane);
          for (const cmd of ['gh pr merge 7 --squash', 'gh pr merge 7 --rebase', 'gh pr merge 7 -s', 'gh pr merge 7 -r']) {
            const r = guard.evaluateMergeRoleGuard({ commandText: cmd, lane, mergePolicy: policy, allowedMergeMethods: ['squash', 'rebase'] });
            assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN', `${lane} ${cmd}`);
            assert.match(r.message, /TangleClaw's own fleet \(.*\) merges only via a true merge commit/);
          }
          assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7', lane, mergePolicy: policy }).code, 'MERGE_METHOD_AMBIGUOUS', 'a TangleClaw lane must name --merge');
        }
      }
    });

    it('TangleClaw\'s repository is bounded to a true merge here too, whatever lane and policy kind', () => {
      const tc = { kind: 'unrestricted', methods: null, target: 'Jason-Vaughan/TangleClaw', source: null, reason: 'mis-resolved on purpose' };
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 4404 --merge', lane: 'TV-INT', mergePolicy: tc }).ok, true);
      const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 4404 --squash', lane: 'TV-INT', mergePolicy: tc });
      assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
      assert.match(r.message, /the TangleClaw repository \(Jason-Vaughan\/TangleClaw\) merges only via a true merge commit/, 'a policy target given bare is read on the default host and named as given');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 4404 --merge', isOperator: true, mergePolicy: { ...tc, kind: 'restricted', methods: ['squash'] } }).code, 'MERGE_METHOD_FORBIDDEN', 'the floor and a squash-only list leave nothing');
    });

    it('a malformed mergePolicy is an invalid input, never a permission', () => {
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', mergePolicy: { kind: 'anything-goes' } }).code, 'MERGE_ROLE_GUARD_INVALID');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', mergePolicy: null }).code, 'MERGE_ROLE_GUARD_INVALID');
    });

    it('without a policy the standalone Rule #282 path holds: merge only, Monad-1 squash by its convention, the per-call hatch for an ordinary caller, never a TC lane', () => {
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT' }).code, 'MERGE_METHOD_FORBIDDEN');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'Monad-1' }).ok, true);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', allowedMergeMethods: ['rebase'] }).ok, true);
      const tc = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-INT', allowedMergeMethods: ['squash'] });
      assert.equal(tc.code, 'MERGE_METHOD_FORBIDDEN');
      assert.match(tc.message, /TangleClaw's own fleet \(TC-Lane-INT\)/);
    });
  });

  it('a blocked-attempt record carries the resolved policy, its source, reason and target, when given', () => {
    const d = root();
    try {
      const file = path.join(d, 'blocked.jsonl');
      guard.recordBlockedAttempt(file, { commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-INT', code: 'MERGE_METHOD_FORBIDDEN', message: 'x', mergePolicy: 'restricted', mergePolicyBasis: 'tangleclaw-floor', mergePolicySource: 'tangleclaw-fleet', mergePolicyReason: 'lane', mergeTarget: 'acme/widgets' });
      guard.recordBlockedAttempt(file, { commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-A', code: 'MERGE_ROLE_FORBIDDEN', message: 'y' });
      const [a, b] = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual([a.mergePolicy, a.mergePolicyBasis, a.mergePolicySource, a.mergePolicyReason, a.mergeTarget], ['restricted', 'tangleclaw-floor', 'tangleclaw-fleet', 'lane', 'acme/widgets']);
      assert.equal('mergePolicy' in b, false);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('merge-role-guard: #4404 corrections (A-691-4449-1; PRR-B on PR #4449) -- named conventions, bound identity, evaluator parity', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { initRepo } = require('./_temp-repo');
  const ACME = 'git@github.com:acme/widgets.git';
  const UNRESTRICTED = { kind: 'unrestricted', methods: null, target: 'github.com/acme/widgets', source: null, reason: 'none' };

  /**
   * A temp directory standing in for a checkout root, with a project file when `raw` is given.
   * @param {string} [raw]
   * @returns {string}
   */
  function root(raw) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4449-'));
    if (raw !== undefined) {
      fs.mkdirSync(path.join(dir, '.tangleclaw'));
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), raw);
    }
    return dir;
  }

  /**
   * Resolve a policy for a command run from `cwd`, the checkout's origin being acme/widgets unless overridden.
   * @param {string} cwd
   * @param {string} commandText
   * @param {string} lane
   * @param {object} [extra]
   * @returns {ReturnType<typeof guard.resolveMergePolicy>}
   */
  function policyAt(cwd, commandText, lane, extra = {}) {
    return guard.resolveMergePolicy({ cwd, commandText, lane, originUrl: ACME, ...extra });
  }

  describe('\u00a73 selections are read from argument tokens, one method at a time', () => {
    it('a method word in an option value or in free text selects nothing', () => {
      for (const cmd of ['gh pr merge 7 --merge --body "we usually squash"', "gh pr merge 7 --merge --subject 'rebase notes'", 'gh pr merge 7 --merge --body --squash', 'gh pr merge 7 --merge -b squash', 'gh pr merge 7 --merge -t "squash?"']) {
        const r = guard.detectMergeInvocation(cmd);
        assert.deepEqual([r.mergeMethod, r.mergeMethods, r.conflictingMethods], ['merge', ['merge'], false], cmd);
      }
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --body "use --squash"').mergeMethod, null, 'quoted text, no selection at all');
    });

    it('two different methods are a conflict, never a first match: long, short, clustered and field forms', () => {
      for (const cmd of [
        'gh pr merge 7 --merge --squash', 'gh pr merge 7 -s --merge', 'gh pr merge 7 -sm',
        'gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=squash -f merge_method=merge',
        'curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge -d \'{"merge_method":"squash"}\' -d \'{"merge_method":"rebase"}\''
      ]) {
        const r = guard.detectMergeInvocation(cmd);
        assert.equal(r.conflictingMethods, true, cmd);
        assert.equal(r.mergeMethod, null, cmd);
        assert.equal(r.mergeMethods.length, 2, cmd);
      }
      assert.deepEqual(guard.detectMergeInvocation('gh pr merge 7 --squash --squash').mergeMethods, ['squash'], 'the same method twice is one selection');
    });

    it('a short cluster, an explicit boolean value and curl\'s -m are read as gh and curl read them', () => {
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 -sd').mergeMethod, 'squash');
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 -ds --match-head-commit abc').mergeMethod, 'squash');
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --squash=false --merge').mergeMethod, 'merge');
      assert.equal(guard.detectMergeInvocation('curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge -m 10 -d \'{"merge_method":"squash"}\'').mergeMethod, 'squash', 'curl -m is max-time, not a merge');
      assert.equal(guard.detectMergeInvocation('gh api -X PUT repos/acme/widgets/pulls/7/merge --field merge_method=rebase').mergeMethod, 'rebase');
    });

    it('the real argument vector, when given, is authoritative over the joined text', () => {
      const argv = ['gh', 'pr', 'merge', '7', '--merge', '--body', 'please --squash'];
      const r = guard.detectMergeInvocation(argv.join(' '), { argv });
      assert.deepEqual([r.mergeMethod, r.conflictingMethods], ['merge', false]);
    });
  });

  describe('\u00a72 the target is host, owner and name, from every piece of evidence the program reads', () => {
    it('a positional pull-request URL names the repository, host included', () => {
      assert.equal(guard.detectMergeInvocation('gh pr merge https://github.com/acme/widgets/pull/7 --merge').repo, 'github.com/acme/widgets');
      assert.equal(guard.detectMergeInvocation('gh pr merge https://ghe.example/acme/widgets/pull/7 --merge').repo, 'ghe.example/acme/widgets');
      assert.deepEqual(guard.detectMergeInvocation('gh pr merge https://github.com/acme/widgets/pull/7 --merge').targetEvidence, [{ kind: 'url', repo: 'github.com/acme/widgets' }]);
    });

    it('a qualified --repo keeps its host; a bare one is on GH_HOST, else github.com', () => {
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo ghe.example/acme/widgets'), 'ghe.example/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo acme/widgets', { env: { GH_HOST: 'ghe.example' } }), 'ghe.example/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo acme/widgets', { env: {} }), 'github.com/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 -Racme/widgets'), 'github.com/acme/widgets');
    });

    it('GH_REPO is evidence for a gh shape, read only from the env given, never from this process', () => {
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --merge', { env: { GH_REPO: 'acme/widgets' } }).repo, 'github.com/acme/widgets');
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --merge', { env: { GH_REPO: 'ghe.example/acme/widgets' } }).repo, 'ghe.example/acme/widgets');
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --merge', { env: { GH_REPO: 'acme/widgets', GH_HOST: 'ghe.example' } }).repo, 'ghe.example/acme/widgets');
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --merge').repo, null, 'no env given: no evidence');
      assert.equal(guard.detectMergeInvocation('curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge', { env: { GH_REPO: 'other/repo' } }).repo, 'github.com/acme/widgets', 'curl reads no GH_REPO');
      const unreadable = guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets --merge', { env: { GH_REPO: 'not a repository at all' } });
      assert.equal(unreadable.conflictingTargets, true, 'an unreadable GH_REPO still selects something, so it conflicts with the flag');
      assert.deepEqual(unreadable.targetEvidence[1], { kind: 'env', repo: '(unreadable GH_REPO)' }, 'the label only: the raw value is never carried');
      assert.doesNotMatch(JSON.stringify(unreadable), /not a repository at all/);
    });

    it('a REST path carries the host of its URL: api.github.com is github.com, an enterprise host is itself, gh api uses --hostname', () => {
      assert.equal(guard.parseRepoFromCommand('curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge'), 'github.com/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('curl -X PUT https://ghe.example/api/v3/repos/acme/widgets/pulls/7/merge'), 'ghe.example/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh api -X PUT repos/acme/widgets/pulls/7/merge --hostname ghe.example -f merge_method=merge'), 'ghe.example/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge'), 'github.com/acme/widgets');
    });

    it('two pieces of evidence naming different repositories conflict, and the conflict names both', () => {
      const r = guard.detectMergeInvocation('gh pr merge https://github.com/acme/widgets/pull/7 --repo other/repo --merge');
      assert.equal(r.conflictingTargets, true);
      assert.equal(r.repo, null);
      assert.match(r.conflictDetail, /flag names github\.com\/other\/repo, url names github\.com\/acme\/widgets/);
      const env = guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets --merge', { env: { GH_REPO: 'other/repo' } });
      assert.equal(env.conflictingTargets, true);
      assert.match(env.conflictDetail, /env names github\.com\/other\/repo/);
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets --merge', { env: { GH_REPO: 'ACME/Widgets' } }).conflictingTargets, false, 'case is not a conflict');
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets --merge', { env: { GH_REPO: 'ghe.example/acme/widgets' } }).conflictingTargets, true, 'the host is part of the identity');
    });

    it('repoFromOriginUrl keeps the host (and an https port), drops an ssh port and a .git suffix', () => {
      assert.equal(guard.repoFromOriginUrl('https://ghe.example/acme/widgets.git'), 'ghe.example/acme/widgets');
      assert.equal(guard.repoFromOriginUrl('http://127.0.0.1:3000/acme/widgets.git'), '127.0.0.1:3000/acme/widgets');
      assert.equal(guard.repoFromOriginUrl('ssh://git@ghe.example:2222/acme/widgets.git'), 'ghe.example/acme/widgets');
      assert.equal(guard.repoFromOriginUrl('git@ghe.example:acme/widgets'), 'ghe.example/acme/widgets');
    });

    it('the TangleClaw floor is the repository on github.com, not a same-named repository elsewhere', () => {
      assert.equal(guard.isTrueMergeOnlyRepo('github.com/Jason-Vaughan/TangleClaw'), true);
      assert.equal(guard.isTrueMergeOnlyRepo('Jason-Vaughan/TangleClaw'), true, 'a bare owner/name is read on the default host');
      assert.equal(guard.isTrueMergeOnlyRepo('GITHUB.COM/jason-vaughan/tangleclaw'), true);
      assert.equal(guard.isTrueMergeOnlyRepo('ghe.example/Jason-Vaughan/TangleClaw'), false);
    });

    it('resolveMergePolicy: a PR URL of this checkout applies its policy; another repository, by URL or by GH_REPO, is undeterminable; differing hosts are different repositories', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const same = policyAt(d, 'gh pr merge https://github.com/acme/widgets/pull/7 --squash', 'TV-INT');
        assert.deepEqual([same.kind, same.methods, same.target], ['restricted', ['squash'], 'github.com/acme/widgets']);
        assert.deepEqual(same.targetEvidence, [{ kind: 'url', repo: 'github.com/acme/widgets' }]);
        const other = policyAt(d, 'gh pr merge https://github.com/other/repo/pull/7 --squash', 'TV-INT');
        assert.equal(other.kind, 'undeterminable');
        assert.match(other.reason, /names repository github\.com\/other\/repo, not this checkout's origin \(github\.com\/acme\/widgets\)/);
        const env = policyAt(d, 'gh pr merge 7 --squash', 'TV-INT', { env: { GH_REPO: 'other/repo' } });
        assert.equal(env.kind, 'undeterminable');
        assert.match(env.reason, /\(via GH_REPO\)/);
        const envSame = policyAt(d, 'gh pr merge 7 --squash', 'TV-INT', { env: { GH_REPO: 'acme/widgets' } });
        assert.deepEqual([envSame.kind, envSame.methods], ['restricted', ['squash']]);
        const host = policyAt(d, 'gh pr merge 7 --repo acme/widgets --squash', 'TV-INT', { env: { GH_HOST: 'ghe.example' } });
        assert.equal(host.kind, 'undeterminable', 'GH_HOST puts a bare --repo on another host than this checkout\'s origin');
        const conflict = policyAt(d, 'gh pr merge 7 --repo acme/widgets --squash', 'TV-INT', { env: { GH_REPO: 'other/repo' } });
        assert.equal(conflict.kind, 'undeterminable');
        assert.match(conflict.reason, /target evidence conflicts \(flag names github\.com\/acme\/widgets, env names github\.com\/other\/repo\)/);
        const tcElsewhere = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 1 --squash', lane: 'TV-INT', originUrl: 'https://ghe.example/Jason-Vaughan/TangleClaw.git' });
        assert.deepEqual([tcElsewhere.kind, tcElsewhere.methods, tcElsewhere.source], ['restricted', ['squash'], 'project-config'], 'no TangleClaw floor for a same-named repository on another host');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('the project file is read within the checkout git reports: a nested checkout inherits nothing, a subdirectory reads its own root\'s file', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4449-nest-'));
      try {
        const outer = path.join(base, 'outer');
        fs.mkdirSync(path.join(outer, '.tangleclaw'), { recursive: true });
        fs.writeFileSync(path.join(outer, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: ['squash'] }));
        initRepo(outer, ['-q']);
        execFileSync('git', ['-C', outer, 'remote', 'add', 'origin', ACME]);
        const inner = path.join(outer, 'vendor', 'inner');
        fs.mkdirSync(inner, { recursive: true });
        initRepo(inner, ['-q']);
        execFileSync('git', ['-C', inner, 'remote', 'add', 'origin', 'https://github.com/other/inner.git']);
        const innerPolicy = guard.resolveMergePolicy({ cwd: inner, commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT' });
        assert.deepEqual([innerPolicy.kind, innerPolicy.target, innerPolicy.configFile], ['unrestricted', 'github.com/other/inner', null], 'the inner checkout has no file and inherits none');
        const sub = path.join(outer, 'src', 'deep');
        fs.mkdirSync(sub, { recursive: true });
        const subPolicy = guard.resolveMergePolicy({ cwd: sub, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT' });
        assert.deepEqual([subPolicy.kind, subPolicy.methods, subPolicy.target], ['restricted', ['squash'], 'github.com/acme/widgets'], 'a plain subdirectory reads its checkout\'s file');
        fs.mkdirSync(path.join(inner, '.tangleclaw'));
        fs.writeFileSync(path.join(inner, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: ['merge'] }));
        assert.deepEqual(guard.resolveMergePolicy({ cwd: inner, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT' }).methods, ['merge'], 'its own file, once it has one');
        const outside = guard.resolveMergePolicy({ cwd: base, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT' });
        assert.equal(outside.kind, 'undeterminable', 'outside any checkout there is no origin, so no target');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    });

    it('locateProjectConfig stops at the boundary it is given, and tells a broken configuration link from an absent file', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4449-bound-'));
      try {
        const outer = path.join(base, 'outer');
        fs.mkdirSync(path.join(outer, '.tangleclaw'), { recursive: true });
        fs.writeFileSync(path.join(outer, '.tangleclaw', 'project.json'), '{}');
        const inner = path.join(outer, 'inner');
        fs.mkdirSync(inner);
        assert.deepEqual(guard.locateProjectConfig(inner, inner), { configFile: null, error: null }, 'bounded at inner: outer\'s file is out of reach');
        assert.equal(guard.locateProjectConfig(inner, outer).configFile, path.join(fs.realpathSync(outer), '.tangleclaw', 'project.json'), 'bounded at outer: found');
        assert.match(guard.locateProjectConfig(base, outer).error, /not inside the checkout/);
        const broken = path.join(base, 'broken');
        fs.mkdirSync(path.join(broken, '.tangleclaw'), { recursive: true });
        fs.symlinkSync(path.join(base, 'missing.json'), path.join(broken, '.tangleclaw', 'project.json'));
        assert.match(guard.locateProjectConfig(broken).error, /project\.json: broken configuration link$/);
        const policy = guard.resolveMergePolicy({ cwd: broken, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME });
        assert.equal(policy.kind, 'undeterminable', 'something was configured there and it cannot be read: never "absent"');
        assert.match(policy.reason, /broken configuration link/);
        const linked = path.join(base, 'linked');
        fs.mkdirSync(path.join(linked, '.tangleclaw'), { recursive: true });
        fs.writeFileSync(path.join(base, 'real.json'), JSON.stringify({ mergeMethods: ['rebase'] }));
        fs.symlinkSync(path.join(base, 'real.json'), path.join(linked, '.tangleclaw', 'project.json'));
        assert.deepEqual(guard.resolveMergePolicy({ cwd: linked, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME }).methods, ['rebase'], 'a link to a real file is read through');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    });
  });

  describe('\u00a71 named standalone conventions bound the resolved policy and the direct call alike', () => {
    for (const [lane, limit] of [['TiLT v2', ['merge']], ['TiLT-v2', ['merge']], ['Monad-1', ['merge', 'squash']]]) {
      it(`${lane}: absent, broader, equal, narrower and disjoint checkout lists all intersect with [${limit.join(', ')}]`, () => {
        const lists = { absent: undefined, broader: ['merge', 'squash', 'rebase'], equal: limit, narrower: ['merge'], disjoint: limit.includes('squash') ? ['rebase'] : ['squash'] };
        for (const [name, list] of Object.entries(lists)) {
          const d = root(list === undefined ? undefined : JSON.stringify({ mergeMethods: list }));
          try {
            const p = policyAt(d, 'gh pr merge 7 --merge', lane);
            const expected = list === undefined ? limit : limit.filter((m) => list.includes(m));
            assert.deepEqual([p.kind, p.methods], ['restricted', expected], `${lane} ${name}`);
            assert.match(p.source, /standalone-convention/, `${lane} ${name}`);
            if (list !== undefined) {
              assert.match(p.source, /project-config/, `${lane} ${name}: the list is a consulted source`);
              assert.equal(p.basis, 'standalone-restricted+standalone-named', `${lane} ${name}`);
            } else {
              assert.equal(p.basis, 'standalone-named', `${lane} ${name}`);
            }
            for (const method of guard.MERGE_METHODS) {
              const v = guard.evaluateMergeRoleGuard({ commandText: `gh pr merge 7 --${method}`, lane, mergePolicy: p });
              assert.equal(v.ok, expected.includes(method), `${lane} ${name} --${method}: ${v.message || 'allowed'}`);
              if (!v.ok) assert.equal(v.code, 'MERGE_METHOD_FORBIDDEN');
            }
            assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7', lane, mergePolicy: p }).code, 'MERGE_METHOD_AMBIGUOUS', `${lane} ${name}: a method must be named`);
          } finally {
            fs.rmSync(d, { recursive: true, force: true });
          }
        }
      });
    }

    it('a refusal cites the convention or the floor only when it excludes the requested method; otherwise it names the effective policy or the empty intersection', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const p = policyAt(d, 'gh pr merge 7 --merge', 'Monad-1');
        assert.deepEqual(p.methods, ['squash']);
        const merge = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'Monad-1', mergePolicy: p });
        assert.equal(merge.code, 'MERGE_METHOD_FORBIDDEN');
        assert.match(merge.message, /^--merge is forbidden; this target's policy allows --squash/, 'the list excluded it, so the policy is the reason');
        assert.doesNotMatch(merge.message, /^--merge is forbidden; Monad-1 merges only/, 'a convention that allows --merge is not the reason it was refused');
        const rebase = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'Monad-1', mergePolicy: p });
        assert.equal(rebase.code, 'MERGE_METHOD_FORBIDDEN');
        assert.match(rebase.message, /^--rebase is forbidden; Monad-1 merges only via --merge or --squash under its own standalone convention/, 'outside the convention, the convention is the reason');
        const direct = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'Monad-1' });
        assert.match(direct.message, /^--rebase is forbidden; Monad-1 merges only via/, 'the same with no policy');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
      const empty = { kind: 'restricted', methods: [], target: 'github.com/acme/widgets', source: 'tangleclaw-fleet+project-config', reason: 'empty' };
      const floorMerge = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'TC-Lane-INT', mergePolicy: empty });
      assert.equal(floorMerge.code, 'MERGE_METHOD_FORBIDDEN');
      assert.match(floorMerge.message, /^--merge is forbidden; no method satisfies every applicable restriction/, 'a true-merge floor never explains a refused --merge; the empty intersection does');
      const floorSquash = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-INT', mergePolicy: empty });
      assert.match(floorSquash.message, /^--squash is forbidden; TangleClaw's own fleet \(TC-Lane-INT\) merges only via a true merge commit/, 'the floor excludes --squash, so the floor is the reason');
    });

    it('the convention holds in the evaluator against an unrestricted or widened policy, and in a direct call with no policy, per-call allowance included', () => {
      const wide = { kind: 'restricted', methods: ['merge', 'squash', 'rebase'], target: 'github.com/acme/widgets', source: 'project-config', reason: 'all' };
      for (const policy of [UNRESTRICTED, wide, undefined]) {
        const opts = policy === undefined ? {} : { mergePolicy: policy };
        const label = policy === undefined ? 'no policy' : policy.kind;
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'Monad-1', allowedMergeMethods: ['rebase'], ...opts }).code, 'MERGE_METHOD_FORBIDDEN', label);
        assert.match(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'Monad-1', ...opts }).message, /Monad-1 merges only via --merge or --squash under its own standalone convention/, label);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'Monad-1', ...opts }).ok, true, label);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TiLT v2', allowedMergeMethods: ['squash'], ...opts }).code, 'MERGE_METHOD_FORBIDDEN', label);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'TiLT-v2', ...opts }).ok, true, label);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7', lane: 'Monad-1', ...opts }).code, 'MERGE_METHOD_AMBIGUOUS', label);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge --squash', lane: 'Monad-1', ...opts }).code, 'MERGE_METHOD_AMBIGUOUS', label);
      }
    });

    it('an ordinary Integrator is untouched: unrestricted passes any single selection, a missing one and even a doubled one through once; the per-call allowance still widens the no-policy default', () => {
      for (const cmd of ['gh pr merge 7 --merge', 'gh pr merge 7 --squash', 'gh pr merge 7 --rebase', 'gh pr merge 7', 'gh pr merge 7 --merge --squash']) {
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: UNRESTRICTED }).ok, true, cmd);
      }
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', allowedMergeMethods: ['rebase'] }).ok, true);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge --squash', lane: 'TV-INT' }).code, 'MERGE_METHOD_AMBIGUOUS', 'two methods under the Rule #282 default is ambiguous');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7', lane: 'TV-INT' }).ok, true, 'no method under the default: the service\'s own default, as #2601 settled');
    });
  });

  describe('\u00a73 the evaluator applies the repository rules to the repository the command names', () => {
    it('a direct call naming the TangleClaw repository is a true merge only, from any lane, with any allowance, by flag, URL and REST path', () => {
      for (const cmd of [
        'gh pr merge 1 --squash --repo Jason-Vaughan/TangleClaw',
        'gh pr merge https://github.com/Jason-Vaughan/TangleClaw/pull/1 --squash',
        'gh api -X PUT repos/Jason-Vaughan/TangleClaw/pulls/1/merge -f merge_method=squash',
        'curl -X PUT https://api.github.com/repos/Jason-Vaughan/TangleClaw/pulls/1/merge -d \'{"merge_method":"squash"}\''
      ]) {
        for (const lane of ['TV-INT', 'Monad-1']) {
          const r = guard.evaluateMergeRoleGuard({ commandText: cmd, lane, allowedMergeMethods: ['squash'] });
          assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN', `${lane}: ${cmd}`);
          assert.match(r.message, /the TangleClaw repository \(github\.com\/Jason-Vaughan\/TangleClaw\) merges only via a true merge commit/, `${lane}: ${cmd}`);
        }
      }
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 1 --merge --repo Jason-Vaughan/TangleClaw', lane: 'TV-INT' }).ok, true);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 1 --repo Jason-Vaughan/TangleClaw', lane: 'TV-INT' }).code, 'MERGE_METHOD_AMBIGUOUS', 'the floor is a bound: the method must be named');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 1 --squash --repo ghe.example/Jason-Vaughan/TangleClaw', lane: 'TV-INT', allowedMergeMethods: ['squash'] }).ok, true, 'a same-named repository on another host has no floor here');
    });

    it('inconsistent target evidence is refused: conflicting pieces, and a policy resolved for another repository than the command names', () => {
      const conflict = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge https://github.com/acme/widgets/pull/7 --repo other/repo --merge', lane: 'TV-INT', mergePolicy: UNRESTRICTED });
      assert.equal(conflict.code, 'MERGE_POLICY_UNDETERMINED');
      assert.match(conflict.message, /target evidence conflicts/);
      const envConflict = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --repo acme/widgets --merge', lane: 'TV-INT', env: { GH_REPO: 'other/repo' } });
      assert.equal(envConflict.code, 'MERGE_POLICY_UNDETERMINED', 'with no policy at all, conflicting evidence still refuses');
      const mismatch = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --repo other/repo --merge', lane: 'TV-INT', mergePolicy: UNRESTRICTED });
      assert.equal(mismatch.code, 'MERGE_POLICY_UNDETERMINED');
      assert.match(mismatch.message, /resolved for github\.com\/acme\/widgets but the command names github\.com\/other\/repo/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --repo ACME/WIDGETS --merge', lane: 'TV-INT', mergePolicy: UNRESTRICTED }).ok, true, 'the same repository, case aside, is consistent');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', argv: 'not-an-array' }).code, 'MERGE_ROLE_GUARD_INVALID');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', env: 'GH_REPO=x' }).code, 'MERGE_ROLE_GUARD_INVALID');
    });

    it('a restricted request with conflicting selections is ambiguous, like one with none; text in another argument is not a selection', () => {
      const two = { kind: 'restricted', methods: ['squash', 'merge'], target: 'github.com/acme/widgets', source: 'project-config', reason: 'two' };
      const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge --squash', lane: 'TV-INT', mergePolicy: two });
      assert.equal(r.code, 'MERGE_METHOD_AMBIGUOUS');
      assert.match(r.message, /conflicting merge methods are named \(--merge, --squash\)/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 -sm', lane: 'TC-Lane-INT' }).code, 'MERGE_METHOD_AMBIGUOUS', 'a TangleClaw lane, no policy, two methods');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge --body "squash it"', lane: 'TV-INT', mergePolicy: two }).ok, true, 'text in a body is not a selection');
    });

    it('summarizeMergeCommand keeps the merge-relevant arguments only and counts the rest; the blocked record carries the count and the evidence', () => {
      assert.deepEqual(guard.summarizeMergeCommand('gh pr merge 7 --merge'), { text: 'gh pr merge 7 --merge', withheld: 0 });
      const s = guard.summarizeMergeCommand('gh pr merge 7 --squash --body "private notes" --match-head-commit abc --author-email me@example.test --delete-branch');
      assert.equal(s.text, 'gh pr merge 7 --squash --match-head-commit abc');
      assert.ok(s.withheld >= 3, String(s.withheld));
      assert.doesNotMatch(s.text, /private|example\.test/);
      const c = guard.summarizeMergeCommand('curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge -H "Authorization: token SECRET" -d \'{"merge_method":"squash","commit_title":"private"}\'');
      assert.equal(c.text, 'curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge -d {"merge_method":"squash"}');
      assert.doesNotMatch(c.text, /SECRET|private/);
      assert.deepEqual(guard.summarizeMergeCommand('gh pr view 7 --repo acme/widgets'), { text: 'gh pr', withheld: 4 }, 'six tokens, two retained');
      const d = root();
      try {
        const file = path.join(d, 'blocked.jsonl');
        guard.recordBlockedAttempt(file, { commandText: s.text, withheldArguments: s.withheld, lane: 'TV-INT', code: 'MERGE_METHOD_FORBIDDEN', message: 'x', mergePolicy: 'restricted', mergePolicyBasis: 'standalone-restricted', mergePolicySource: 'project-config', mergePolicyReason: 'list', mergeTarget: 'github.com/acme/widgets', mergeTargetEvidence: ['flag', 'env'] });
        guard.recordBlockedAttempt(file, { commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', code: 'MERGE_POLICY_UNDETERMINED', message: 'x', mergePolicy: 'undeterminable', mergeTarget: null, mergeTargetEvidence: [{ kind: 'flag', repo: 'github.com/acme/widgets' }, { kind: 'env', repo: '(unreadable GH_REPO)' }, 'url', 7, null, { repo: 'no kind' }] });
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.equal(lines[0].withheldArguments, s.withheld);
        assert.deepEqual(lines[0].mergeTargetEvidence, ['flag', 'env'], 'labels persist as given');
        assert.equal(lines[0].mergeTarget, 'github.com/acme/widgets', 'the resolved target is kept apart from the evidence');
        assert.equal(lines[0].commandText, s.text);
        assert.deepEqual(lines[1].mergeTargetEvidence, ['flag', 'env', 'url'], 'objects reduce to their kind; values and shapeless pieces are dropped');
        assert.doesNotMatch(JSON.stringify(lines[1].mergeTargetEvidence), /acme|widgets|unreadable|GH_REPO/, 'no repository or environment value rides on the evidence field');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });
  });
});
