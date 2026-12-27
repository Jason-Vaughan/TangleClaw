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

describe('merge-role-guard: per-project merge methods, TangleClaw true-merge-only (#4404)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  it('exports the fail-closed default and the fleet pattern', () => {
    assert.deepEqual(guard.DEFAULT_MERGE_METHODS, ['merge']);
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('TC-Lane-INT'), true);
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('TC-Lane-A'), true);
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('TV-INT'), false);
    assert.equal(guard.TRUE_MERGE_ONLY_LANE_RE.test('Monad-1'), false);
  });

  it('mergeMethodsProblem accepts a non-empty distinct subset and names what is wrong otherwise', () => {
    assert.equal(guard.mergeMethodsProblem(['squash']), null);
    assert.equal(guard.mergeMethodsProblem(['merge', 'squash', 'rebase']), null);
    assert.match(guard.mergeMethodsProblem([]), /non-empty array/);
    assert.match(guard.mergeMethodsProblem('squash'), /non-empty array/);
    assert.match(guard.mergeMethodsProblem(['squash', 'fast-forward']), /may hold only merge, squash, rebase/);
    assert.match(guard.mergeMethodsProblem(['squash', 'squash']), /must not repeat/);
  });

  it('resolveMergeMethodsFromConfig: absent is the default, a bad value is the default with a warning, never wider', () => {
    assert.deepEqual(guard.resolveMergeMethodsFromConfig(undefined), { methods: ['merge'], source: 'default', warning: null });
    assert.deepEqual(guard.resolveMergeMethodsFromConfig(null), { methods: ['merge'], source: 'default', warning: null });
    const bad = guard.resolveMergeMethodsFromConfig(['everything']);
    assert.deepEqual(bad.methods, ['merge']);
    assert.equal(bad.source, 'invalid');
    assert.match(bad.warning, /mergeMethods in .*project\.json may hold only/);
    const good = guard.resolveMergeMethodsFromConfig(['squash', 'rebase']);
    assert.deepEqual(good, { methods: ['squash', 'rebase'], source: 'mergeMethods', warning: null });
  });

  it('parseRepoFromCommand reads --repo/-R in every gh spelling and the REST path, else null', () => {
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo acme/widgets --squash'), 'acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 -R acme/widgets'), 'acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo=github.com/acme/widgets'), 'acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=squash'), 'acme/widgets');
    assert.equal(guard.parseRepoFromCommand('curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge'), 'acme/widgets');
    assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --squash'), null);
    assert.equal(guard.parseRepoFromCommand(''), null);
  });

  it('detectMergeInvocation carries the named repository, null when the checkout decides', () => {
    assert.equal(guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets').repo, 'acme/widgets');
    assert.equal(guard.detectMergeInvocation('gh pr merge 7').repo, null);
    assert.equal(guard.detectMergeInvocation('gh pr view 7 --repo acme/widgets').repo, null);
  });

  it('repoFromOriginUrl reads https, ssh and ssh:// remotes with or without .git', () => {
    assert.equal(guard.repoFromOriginUrl('https://github.com/acme/widgets.git'), 'acme/widgets');
    assert.equal(guard.repoFromOriginUrl('https://github.com/acme/widgets'), 'acme/widgets');
    assert.equal(guard.repoFromOriginUrl('git@github.com:acme/widgets.git'), 'acme/widgets');
    assert.equal(guard.repoFromOriginUrl('ssh://git@github.com/acme/widgets.git'), 'acme/widgets');
    assert.equal(guard.repoFromOriginUrl(''), null);
    assert.equal(guard.repoFromOriginUrl(null), null);
  });

  it('another fleet\'s Integrator may use a configured method, is refused an unconfigured one naming the allowed set', () => {
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', allowedMergeMethods: ['squash'] }).ok, true);
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', allowedMergeMethods: ['squash'] });
    assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN');
    assert.match(r.message, /this project allows --squash \(mergeMethods in .*project\.json\)/);
  });

  it('TangleClaw\'s own fleet stays true-merge-only whatever set is offered (zero transition gap)', () => {
    for (const lane of ['TC-Lane-INT', 'tc-lane-int', 'TC-Lane-A']) {
      const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane, allowedMergeMethods: ['merge', 'squash', 'rebase'] });
      assert.equal(r.ok, false, lane);
    }
    const int = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-INT', allowedMergeMethods: ['squash'] });
    assert.equal(int.code, 'MERGE_METHOD_FORBIDDEN');
    assert.match(int.message, /TangleClaw's own fleet \(TC-Lane-INT\) merges only via a true merge commit/);
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'TC-Lane-INT', allowedMergeMethods: ['rebase'] }).code, 'MERGE_METHOD_FORBIDDEN');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --merge', lane: 'TC-Lane-INT', allowedMergeMethods: ['squash'] }).ok, true);
  });

  it('a Builder in a squash-only project is still refused for the role, before any method policy', () => {
    const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-Lane-A', allowedMergeMethods: ['squash'] });
    assert.equal(r.code, 'MERGE_ROLE_FORBIDDEN');
  });

  it('findProjectConfigFile walks up from a subdirectory and answers null above every project', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4404-'));
    try {
      const proj = path.join(root, 'proj');
      fs.mkdirSync(path.join(proj, '.tangleclaw'), { recursive: true });
      fs.mkdirSync(path.join(proj, 'deep', 'er'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.tangleclaw', 'project.json'), '{}');
      assert.equal(guard.findProjectConfigFile(path.join(proj, 'deep', 'er')), path.join(proj, '.tangleclaw', 'project.json'));
      assert.equal(guard.findProjectConfigFile(proj), path.join(proj, '.tangleclaw', 'project.json'));
      fs.mkdirSync(path.join(root, 'bare'));
      // The temp root's own ancestors hold no project.json either, so the walk ends at null.
      assert.equal(guard.findProjectConfigFile(path.join(root, 'bare')), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('allowedMergeMethodsFor: configured set applies to the checkout\'s own repository only', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4404-'));
    try {
      fs.mkdirSync(path.join(root, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(root, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: ['squash'] }));
      const origin = 'git@github.com:acme/widgets.git';
      const own = guard.allowedMergeMethodsFor({ cwd: root, commandText: 'gh pr merge 7 --squash', originUrl: origin });
      assert.deepEqual(own.methods, ['squash']);
      assert.equal(own.source, 'mergeMethods');
      const named = guard.allowedMergeMethodsFor({ cwd: root, commandText: 'gh pr merge 7 --repo ACME/Widgets --squash', originUrl: origin });
      assert.equal(named.source, 'mergeMethods', 'the same repository, case aside');
      const other = guard.allowedMergeMethodsFor({ cwd: root, commandText: 'gh pr merge 7 --repo other/repo --squash', originUrl: origin });
      assert.deepEqual(other.methods, ['merge']);
      assert.equal(other.source, 'default');
      assert.match(other.reason, /names repository other\/repo, not this checkout's origin \(acme\/widgets\)/);
      const noOrigin = guard.allowedMergeMethodsFor({ cwd: root, commandText: 'gh api repos/acme/widgets/pulls/7/merge -f merge_method=squash', originUrl: null });
      assert.equal(noOrigin.source, 'default', 'no origin to match against: the policy is not borrowed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('allowedMergeMethodsFor: no file, an invalid value and unreadable JSON all resolve to the default and say why', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4404-'));
    try {
      const none = guard.allowedMergeMethodsFor({ cwd: root, commandText: 'gh pr merge 7 --squash' });
      assert.deepEqual(none.methods, ['merge']);
      assert.match(none.reason, /no .*project\.json at or above/);
      fs.mkdirSync(path.join(root, '.tangleclaw'));
      fs.writeFileSync(path.join(root, '.tangleclaw', 'project.json'), JSON.stringify({ mergeMethods: 'squash' }));
      const invalid = guard.allowedMergeMethodsFor({ cwd: root, commandText: 'gh pr merge 7 --squash' });
      assert.equal(invalid.source, 'invalid');
      assert.deepEqual(invalid.methods, ['merge']);
      fs.writeFileSync(path.join(root, '.tangleclaw', 'project.json'), '{not json');
      const broken = guard.allowedMergeMethodsFor({ cwd: root, commandText: 'gh pr merge 7 --squash' });
      assert.equal(broken.source, 'default');
      assert.match(broken.reason, /could not be read as JSON/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a blocked-attempt record carries the merge policy the wrapper applied, when given', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4404-'));
    try {
      const file = path.join(root, 'blocked.jsonl');
      guard.recordBlockedAttempt(file, { commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-INT', code: 'MERGE_METHOD_FORBIDDEN', message: 'x', mergePolicy: 'mergeMethods', mergePolicyReason: null });
      guard.recordBlockedAttempt(file, { commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-A', code: 'MERGE_ROLE_FORBIDDEN', message: 'y' });
      const [a, b] = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(a.mergePolicy, 'mergeMethods');
      assert.equal(a.mergePolicyReason, null);
      assert.equal('mergePolicy' in b, false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
