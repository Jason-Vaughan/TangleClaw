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
    assert.deepEqual(guard.TRUE_MERGE_ONLY_REPOS, ['Jason-Vaughan/TangleClaw']);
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
      assert.equal(named.target, 'acme/widgets');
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
        assert.equal(a.target, 'acme/widgets');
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
        assert.equal(other.target, 'other/repo');
        const tc = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 4404 --repo Jason-Vaughan/TangleClaw --merge', lane: 'TV-INT', originUrl: ACME });
        assert.equal(tc.kind, 'undeterminable', 'a known floor bounds the method; it does not say the target has no further restriction');
        assert.equal(tc.target, 'Jason-Vaughan/TangleClaw');
        const tcRest = guard.resolveMergePolicy({ cwd: d, commandText: 'curl -X PUT https://api.github.com/repos/jason-vaughan/tangleclaw/pulls/4404/merge -d \'{"merge_method":"merge"}\'', lane: 'TV-INT', originUrl: ACME });
        assert.equal(tcRest.kind, 'undeterminable');
        assert.match(other.reason, /names repository other\/repo, not this checkout's origin \(acme\/widgets\)/);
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
        assert.deepEqual([byOrigin.kind, byOrigin.methods, byOrigin.target], ['restricted', ['merge'], 'Jason-Vaughan/TangleClaw']);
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
      assert.match(r.message, /the TangleClaw repository \(Jason-Vaughan\/TangleClaw\) merges only via a true merge commit/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 4404 --merge', isOperator: true, mergePolicy: { ...tc, kind: 'restricted', methods: ['squash'] } }).code, 'MERGE_METHOD_FORBIDDEN', 'the floor and a squash-only list leave nothing');
    });

    it('a malformed mergePolicy is an invalid input, never a permission', () => {
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', mergePolicy: { kind: 'anything-goes' } }).code, 'MERGE_ROLE_GUARD_INVALID');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', mergePolicy: null }).code, 'MERGE_ROLE_GUARD_INVALID');
    });

    it('without a policy the standalone Rule #282 path is unchanged: merge only, Monad-1 squash, the per-call hatch, never a TC lane', () => {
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
