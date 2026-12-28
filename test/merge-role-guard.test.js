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
      const policy = guard.resolveMergePolicy({ cwd: loop, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME, topLevel: loop });
      assert.equal(policy.kind, 'undeterminable', 'an unexamined project file is not an absent one');
      assert.equal(policy.basis, 'undeterminable');
      assert.match(policy.reason, /lookup failed at .*ELOOP; an unexamined/);
      const notFile = path.join(base, 'dir-named-json');
      fs.mkdirSync(path.join(notFile, '.tangleclaw', 'project.json'), { recursive: true });
      assert.match(guard.locateProjectConfig(notFile).error, /not a regular file$/);
      assert.equal(guard.resolveMergePolicy({ cwd: notFile, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME, topLevel: notFile }).kind, 'undeterminable');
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
          const r = guard.resolveMergePolicy({ cwd, commandText: 'gh pr merge 7 --squash', lane, originUrl: null, topLevel: cwd });
          assert.equal(r.kind, 'undeterminable', `${lane} in ${cwd === none ? 'an unconfigured' : 'a squash-listed'} checkout`);
          assert.equal(r.target, null);
          assert.equal(r.basis, 'undeterminable');
          assert.match(r.reason, /names no repository and this checkout has no readable origin remote/);
        }
      }
      const named = guard.resolveMergePolicy({ cwd: none, commandText: 'gh pr merge 7 --repo acme/widgets --squash', lane: 'TV-INT', originUrl: null, topLevel: none });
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
        const c = guard.resolveMergePolicy({ cwd: nul, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME, topLevel: nul });
        assert.equal(c.kind, 'unrestricted', 'mergeMethods: null is the documented "no restriction"');
        assert.equal(c.basis, 'unrestricted-managed');
        const a = guard.resolveMergePolicy({ cwd: none, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME, topLevel: none });
        assert.equal(a.kind, 'unrestricted');
        assert.equal(a.basis, 'unrestricted-managed');
        assert.equal(a.methods, null);
        assert.equal(a.target, 'github.com/acme/widgets');
        assert.match(a.reason, /no .*project\.json at the top level of the checkout/);
        const b = guard.resolveMergePolicy({ cwd: empty, commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', originUrl: ACME, topLevel: empty });
        assert.equal(b.kind, 'unrestricted');
        assert.match(b.reason, /configures no mergeMethods/);
      } finally {
        fs.rmSync(none, { recursive: true, force: true }); fs.rmSync(empty, { recursive: true, force: true }); fs.rmSync(nul, { recursive: true, force: true });
      }
    });

    it('a valid list restricts all three methods for the checkout\'s own repository, named or not', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const own = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME, topLevel: d });
        assert.deepEqual([own.kind, own.methods, own.source, own.basis], ['restricted', ['squash'], 'project-config', 'standalone-restricted']);
        const named = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --repo ACME/Widgets --merge', lane: 'TV-INT', originUrl: ACME, topLevel: d });
        assert.deepEqual([named.kind, named.methods], ['restricted', ['squash']], 'the same repository, case aside');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('absent is unrestricted; malformed, unreadable and not-an-object are undeterminable, never read as absent', () => {
      for (const [raw, re] of [[JSON.stringify({ mergeMethods: 'squash' }), /must be a non-empty array/], ['{not json', /could not be read as JSON/], ['[]', /not a JSON object/], [JSON.stringify({ mergeMethods: ['squash', 'ff'] }), /may hold only/]]) {
        const d = root(raw);
        try {
          const r = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME, topLevel: d });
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
        const other = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --repo other/repo --squash', lane: 'TV-INT', originUrl: ACME, topLevel: d });
        assert.equal(other.kind, 'undeterminable');
        assert.equal(other.basis, 'undeterminable');
        assert.equal(other.target, 'github.com/other/repo');
        const tc = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 4404 --repo Jason-Vaughan/TangleClaw --merge', lane: 'TV-INT', originUrl: ACME, topLevel: d });
        assert.equal(tc.kind, 'undeterminable', 'a known floor bounds the method; it does not say the target has no further restriction');
        assert.equal(tc.target, 'github.com/Jason-Vaughan/TangleClaw');
        const tcRest = guard.resolveMergePolicy({ cwd: d, commandText: 'curl -X PUT https://api.github.com/repos/jason-vaughan/tangleclaw/pulls/4404/merge -d \'{"merge_method":"merge"}\'', lane: 'TV-INT', originUrl: ACME, topLevel: d });
        assert.equal(tcRest.kind, 'undeterminable');
        assert.match(other.reason, /names repository github\.com\/other\/repo, not this checkout's origin \(github\.com\/acme\/widgets\)/);
        const noOrigin = guard.resolveMergePolicy({ cwd: d, commandText: 'gh api repos/acme/widgets/pulls/7/merge -f merge_method=squash', lane: 'TV-INT', originUrl: null, topLevel: d });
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
          const r = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --squash', lane, originUrl: ACME, topLevel: d });
          assert.deepEqual([r.kind, r.methods], ['restricted', ['merge']], lane);
          assert.match(r.source, /tangleclaw-fleet/);
        }
        const none = root();
        try {
          const r = guard.resolveMergePolicy({ cwd: none, commandText: 'gh pr merge 7 --squash', lane: 'TC-Lane-INT', originUrl: ACME, topLevel: none });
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
        const byOrigin = guard.resolveMergePolicy({ cwd: widened, commandText: 'gh pr merge 4404 --squash', lane: 'TV-INT', originUrl: TC, topLevel: widened });
        assert.deepEqual([byOrigin.kind, byOrigin.methods, byOrigin.target], ['restricted', ['merge'], 'github.com/Jason-Vaughan/TangleClaw']);
        assert.match(byOrigin.source, /tangleclaw-repository/);
        const byFlagOwn = guard.resolveMergePolicy({ cwd: widened, commandText: 'gh pr merge 4404 --repo jason-vaughan/tangleclaw --squash', lane: 'TV-INT', originUrl: TC, topLevel: widened });
        assert.deepEqual([byFlagOwn.kind, byFlagOwn.methods], ['restricted', ['merge']], 'named, but it IS this checkout\'s origin: the floor applies over the widened list');
        const byRestOwn = guard.resolveMergePolicy({ cwd: widened, commandText: 'curl -X PUT https://api.github.com/repos/Jason-Vaughan/TangleClaw/pulls/4404/merge -d \'{"merge_method":"rebase"}\'', lane: 'TV-INT', originUrl: TC, topLevel: widened });
        assert.deepEqual([byRestOwn.kind, byRestOwn.methods], ['restricted', ['merge']]);
        assert.equal(acme !== null, true);
        const both = guard.resolveMergePolicy({ cwd: widened, commandText: 'gh pr merge 4404 --squash', lane: 'TC-Lane-INT', originUrl: TC, topLevel: widened });
        assert.equal(both.source, 'tangleclaw-fleet+tangleclaw-repository+project-config', 'the configured list is a consulted source even when it names all three methods');
        assert.deepEqual(both.methods, ['merge'], 'the floor still wins over the widened list');
      } finally {
        fs.rmSync(widened, { recursive: true, force: true }); fs.rmSync(acme, { recursive: true, force: true });
      }
    });

    it('restrictions intersect: a squash-only list under the TangleClaw floor leaves no method at all', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const r = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 4404 --squash', lane: 'TV-INT', originUrl: TC, topLevel: d });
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
    return guard.resolveMergePolicy({ cwd, commandText, lane, originUrl: ACME, topLevel: cwd, ...extra });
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
        const tcElsewhere = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 1 --squash', lane: 'TV-INT', originUrl: 'https://ghe.example/Jason-Vaughan/TangleClaw.git', topLevel: d });
        assert.deepEqual([tcElsewhere.kind, tcElsewhere.methods, tcElsewhere.source], ['restricted', ['squash'], 'project-config'], 'no TangleClaw floor for a same-named repository on another host');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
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
        const policy = guard.resolveMergePolicy({ cwd: broken, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME, topLevel: broken });
        assert.equal(policy.kind, 'undeterminable', 'something was configured there and it cannot be read: never "absent"');
        assert.match(policy.reason, /broken configuration link/);
        const linked = path.join(base, 'linked');
        fs.mkdirSync(path.join(linked, '.tangleclaw'), { recursive: true });
        fs.writeFileSync(path.join(base, 'real.json'), JSON.stringify({ mergeMethods: ['rebase'] }));
        fs.symlinkSync(path.join(base, 'real.json'), path.join(linked, '.tangleclaw', 'project.json'));
        assert.deepEqual(guard.resolveMergePolicy({ cwd: linked, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME, topLevel: linked }).methods, ['rebase'], 'a link to a real file is read through');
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

describe('merge-role-guard: #4404 corrections, round 2 (A-691-4449-2; PRR-A on PR #4449) -- one checkout setting, one command boundary, the method field, every explicit target', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const ACME = 'git@github.com:acme/widgets.git';
  const URL = 'https://api.github.com/repos/acme/widgets/pulls/7/merge';
  const MERGE_ONLY = { kind: 'restricted', methods: ['merge'], target: 'github.com/acme/widgets', source: 'project-config', reason: 'merge only' };
  const UNRESTRICTED = { kind: 'unrestricted', methods: null, target: 'github.com/acme/widgets', source: null, reason: 'none' };

  /**
   * A temp directory standing in for a checkout root, with a project file when `raw` is given.
   * @param {string} [raw]
   * @returns {string}
   */
  function root(raw) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4449b-'));
    if (raw !== undefined) writeProject(dir, raw);
    return dir;
  }

  /**
   * Write `.tangleclaw/project.json` under `dir`.
   * @param {string} dir
   * @param {string} raw
   */
  function writeProject(dir, raw) {
    fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), raw);
  }

  describe('\u00a72 only the project file at the checkout\'s top level governs', () => {
    it('the decision is the same from the root and from a subdirectory whose own project file is empty, broader or conflicting', () => {
      const top = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        // The bounded lookup answers the checkout's real path, as `git` reports it; a temp root may be a symlink (macOS /var).
        const topFile = path.join(fs.realpathSync(top), '.tangleclaw', 'project.json');
        const sub = path.join(top, 'src', 'deep');
        fs.mkdirSync(sub, { recursive: true });
        for (const own of ['{}', JSON.stringify({ mergeMethods: ['merge', 'squash', 'rebase'] }), JSON.stringify({ mergeMethods: ['rebase'] })]) {
          writeProject(path.join(top, 'src'), own);
          for (const cwd of [top, sub]) {
            const where = `${own} from ${cwd === top ? 'the root' : 'a subdirectory'}`;
            assert.deepEqual(guard.locateProjectConfig(cwd, top), { configFile: topFile, error: null }, where);
            const p = guard.resolveMergePolicy({ cwd, commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', originUrl: ACME, topLevel: top });
            assert.deepEqual([p.kind, p.methods, p.configFile], ['restricted', ['squash'], topFile], where);
            assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --rebase', lane: 'TV-INT', mergePolicy: p }).code, 'MERGE_METHOD_FORBIDDEN', where);
            assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', mergePolicy: p }).ok, true, where);
          }
        }
      } finally {
        fs.rmSync(top, { recursive: true, force: true });
      }
    });

    it('a subdirectory\'s own file never stands in for an absent or broken top-level file; the path-only walk is unchanged', () => {
      const top = root();
      try {
        const sub = path.join(top, 'src');
        writeProject(sub, JSON.stringify({ mergeMethods: ['rebase'] }));
        assert.deepEqual(guard.locateProjectConfig(sub, top), { configFile: null, error: null }, 'absent at the top level is absent, whatever the subdirectory holds');
        const p = guard.resolveMergePolicy({ cwd: sub, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME, topLevel: top });
        assert.deepEqual([p.kind, p.configFile], ['unrestricted', null]);
        assert.match(p.reason, /at the top level of the checkout/);
        assert.equal(guard.findProjectConfigFile(sub), path.join(sub, '.tangleclaw', 'project.json'), 'the path-only reader, with no boundary, still finds the nearest file (legacy walk)');
        fs.mkdirSync(path.join(top, '.tangleclaw'));
        fs.symlinkSync(path.join(top, 'missing.json'), path.join(top, '.tangleclaw', 'project.json'));
        assert.match(guard.locateProjectConfig(sub, top).error, /project\.json: broken configuration link$/);
        assert.equal(guard.resolveMergePolicy({ cwd: sub, commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', originUrl: ACME, topLevel: top }).kind, 'undeterminable', 'a broken top-level link is a failure, never the subdirectory\'s list');
      } finally {
        fs.rmSync(top, { recursive: true, force: true });
      }
    });

    it('the resolver reads no setting without its checkout boundary', () => {
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const p = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME, topLevel: null });
        assert.deepEqual([p.kind, p.configFile], ['undeterminable', null]);
        assert.match(p.reason, /no readable top level/);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });
  });

  describe('\u00a73 the command is identified by its arguments\' positions, at one boundary every reader shares', () => {
    it('descriptive arguments are inert: a subject, body or field reading "api", "gh pr merge" or "curl -X PUT" changes neither the shape nor the method', () => {
      for (const [cmd, via, method] of [
        ['gh pr merge 7 --squash --subject api', 'gh-pr-merge', 'squash'],
        ['gh pr merge 7 --squash --body api', 'gh-pr-merge', 'squash'],
        ['gh pr merge 7 --squash -t api', 'gh-pr-merge', 'squash'],
        ['gh pr merge api --merge', 'gh-pr-merge', 'merge'],
        ['gh pr merge 7 --merge --body "curl -X PUT https://api.github.com/repos/x/y/pulls/1/merge"', 'gh-pr-merge', 'merge'],
        ['gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge -f commit_message="gh pr merge 7 --squash"', 'gh-api', 'merge'],
        ['gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge -f commit_message="merge_method=squash"', 'gh-api', 'merge']
      ]) {
        const r = guard.detectMergeInvocation(cmd);
        assert.deepEqual([r.via, r.mergeMethod, r.conflictingMethods, r.conflictingTargets], [via, method, false, false], cmd);
      }
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo acme/widgets --subject api'), 'github.com/acme/widgets');
      assert.deepEqual(guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets --subject api').targetEvidence, [{ kind: 'flag', repo: 'github.com/acme/widgets' }], 'flag evidence, not a REST path');
      assert.deepEqual(guard.summarizeMergeCommand('gh pr merge 7 --squash --subject api'), { text: 'gh pr merge 7 --squash', withheld: 2 });
      const r = guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash --subject api', lane: 'TV-INT', mergePolicy: MERGE_ONLY });
      assert.equal(r.code, 'MERGE_METHOD_FORBIDDEN', 'the selection is kept, so the refusal names the method, never an ambiguity');
      assert.match(r.message, /^--squash is forbidden/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash --subject api', lane: 'TV-INT', mergePolicy: { ...MERGE_ONLY, methods: ['squash'] } }).ok, true);
      const argv = ['gh', 'pr', 'merge', '7', '--squash', '--subject', 'api'];
      assert.equal(guard.detectMergeInvocation(argv.join(' '), { argv }).mergeMethod, 'squash', 'the real vector reads the same');
    });

    it('a command is its arguments, not its words: a GET, a view, a quoted mention are no merge invocation; a path to gh is gh; a query string is not the path', () => {
      for (const cmd of [
        'curl -X GET https://api.github.com/repos/acme/widgets/pulls/7/merge',
        'curl https://api.github.com/repos/acme/widgets/pulls/7/merge -d \'{"merge_method":"squash"}\'',
        'gh pr view 7 -R acme/widgets',
        'gh api repos/acme/widgets/pulls/7',
        'echo "gh pr merge 7 --merge"',
        'echo "curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge"'
      ]) {
        assert.equal(guard.detectMergeInvocation(cmd).isMergeInvocation, false, cmd);
        assert.equal(guard.parseRepoFromCommand(cmd), null, `${cmd}: no merge, no target evidence`);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder' }).ok, true, cmd);
      }
      assert.equal(guard.detectMergeInvocation('curl https://ghe.example/api/v3/repos/acme/widgets/pulls/7/merge -X put -d \'{"merge_method":"merge"}\'').via, 'rest-put', 'the method option anywhere, in any case');
      assert.equal(guard.detectMergeInvocation('curl -XPUT https://api.github.com/repos/acme/widgets/pulls/7/merge').via, 'rest-put');
      assert.equal(guard.detectMergeInvocation('/usr/local/bin/gh pr merge 7 --merge').via, 'gh-pr-merge');
      assert.equal(guard.detectMergeInvocation('gh api -X PUT "repos/acme/widgets/pulls/7/merge?x=1" -f merge_method=merge').repo, 'github.com/acme/widgets');
    });

    it('the forms a shell hook has always seen stay recognized: assignments, env, sudo, command, exec, timeout, a cd &&, an earlier command before ;', () => {
      for (const [cmd, method, before] of [
        ['sudo gh pr merge 7 --merge', 'merge', 1],
        ['env GH_REPO=acme/widgets gh pr merge 7 --merge', 'merge', 2],
        ['GH_REPO=acme/widgets gh pr merge 7 --merge', 'merge', 1],
        ['command gh pr merge 7 --merge', 'merge', 1],
        ['exec gh pr merge 7 --merge', 'merge', 1],
        ['timeout 30 gh pr merge 7 --merge', 'merge', 2],
        ['nice -n 5 gh pr merge 7 --merge', 'merge', 3],
        ['cd /work/widgets && gh pr merge 7 --merge', 'merge', 3],
        ['gh pr view 7; gh pr merge 7 --squash', 'squash', 5],
        ['gh pr view 7 && gh pr merge 7 --squash', 'squash', 5],
        ['sudo curl -X PUT https://api.github.com/repos/acme/widgets/pulls/7/merge -d \'{"merge_method":"merge"}\'', 'merge', 1]
      ]) {
        const r = guard.detectMergeInvocation(cmd);
        assert.deepEqual([r.isMergeInvocation, r.mergeMethod, r.conflictingMethods], [true, method, false], cmd);
        const s = guard.summarizeMergeCommand(cmd);
        assert.match(s.text, /^(gh pr merge|curl -X PUT)/, `${cmd}: the summary begins at the command (${s.text})`);
        assert.equal(s.withheld, before, `${cmd}: the tokens before the command are withheld`);
      }
      assert.equal(guard.detectMergeInvocation('GH_REPO=other/repo gh pr merge 7 --merge').repo, null, 'an assignment in the text is withheld, never read as target evidence');
      assert.equal(guard.detectMergeInvocation('GH_REPO=other/repo gh pr merge 7 --merge', { env: { GH_REPO: 'acme/widgets' } }).repo, 'github.com/acme/widgets', 'the environment given is the evidence');
      assert.doesNotMatch(guard.summarizeMergeCommand('GH_TOKEN=secret gh pr merge 7 --merge').text, /secret/);
      assert.deepEqual(guard.summarizeMergeCommand('gh pr merge 7 --merge; gh pr view 7'), { text: 'gh pr merge 7 --merge', withheld: 5 }, 'the command ends at the separator; what follows is withheld');
    });

    it('parity: detection, the repository read and the summary derive from one boundary', () => {
      for (const [cmd, opts] of [
        ['gh pr merge 7 --squash --subject api --repo acme/widgets', undefined],
        ['sudo gh pr merge https://ghe.example/acme/widgets/pull/7 --merge', undefined],
        ['gh pr view 7; gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge', undefined],
        ['cd /x && curl -X PUT https://ghe.example/api/v3/repos/acme/widgets/pulls/7/merge -d \'{"merge_method":"merge"}\'', undefined],
        ['GH_REPO=other/repo gh pr merge 7 --merge', { env: { GH_REPO: 'acme/widgets', GH_HOST: 'ghe' } }],
        ['gh pr view 7 -R acme/widgets', undefined]
      ]) {
        const d = guard.detectMergeInvocation(cmd, opts);
        assert.equal(guard.parseRepoFromCommand(cmd, opts), d.repo, cmd);
        const s = guard.summarizeMergeCommand(cmd, opts);
        if (d.isMergeInvocation) assert.match(s.text, d.via === 'rest-put' ? /^curl / : /^gh /, cmd);
        else assert.equal(s.text, cmd.split(' ').slice(0, 2).join(' '), cmd);
      }
    });
  });

  describe('\u00a73 the method is the request field, never the body text', () => {
    it('JSON: the top-level merge_method member only; descriptive text and nested objects select nothing', () => {
      for (const [body, method] of [
        ['{"merge_method":"merge","commit_message":"we discussed merge_method=squash before"}', 'merge'],
        ['{"merge_method":"merge","commit_title":"\\"merge_method\\": \\"rebase\\""}', 'merge'],
        ['{"merge_method":"merge","extra":{"merge_method":"squash"}}', 'merge'],
        ['{"commit_message":"merge_method=squash"}', null],
        ['{"merge_method":"MERGE"}', 'merge']
      ]) {
        const d = guard.detectMergeInvocation(`curl -X PUT ${URL} -d '${body}'`);
        assert.deepEqual([d.isMergeInvocation, d.mergeMethod, d.conflictingMethods], [true, method, false], `-d ${body}`);
        const j = guard.detectMergeInvocation(`curl -X PUT ${URL} --json '${body}'`);
        assert.deepEqual([j.mergeMethod, j.conflictingMethods], [method, false], `--json ${body}`);
      }
      const s = guard.summarizeMergeCommand(`curl -X PUT ${URL} -d '{"merge_method":"merge","commit_message":"we discussed merge_method=squash before"}'`);
      assert.equal(s.text, `curl -X PUT ${URL} -d {"merge_method":"merge"}`);
      assert.doesNotMatch(s.text, /discussed|squash/);
    });

    it('form data: the merge_method key only; a merge_method= inside another key\'s value is that key\'s value', () => {
      for (const [data, method] of [
        ['-d \'merge_method=squash&commit_title=merge_method=merge\'', 'squash'],
        ['--data-urlencode \'commit_message=merge_method=rebase\' -d \'merge_method=squash\'', 'squash'],
        ['--data-urlencode \'merge_method=squash\'', 'squash'],
        ['--data-urlencode \'commit_message=merge_method=rebase\'', null],
        ['-d \'commit_title=merge_method=rebase\'', null]
      ]) {
        const d = guard.detectMergeInvocation(`curl -X PUT ${URL} ${data}`);
        assert.deepEqual([d.mergeMethod, d.conflictingMethods], [method, false], data);
      }
    });

    it('unread data demonstrates no method: a file reference, text that does not parse, a non-object document', () => {
      for (const data of ['-d @body.json', '-d @-', '-d \'{merge_method: squash\'', '-d \'["merge_method","squash"]\'', '--json \'"merge_method=squash"\'', '-d \'\'']) {
        const d = guard.detectMergeInvocation(`curl -X PUT ${URL} ${data}`);
        assert.deepEqual([d.isMergeInvocation, d.mergeMethod, d.mergeMethods], [true, null, []], data);
      }
      const r = guard.evaluateMergeRoleGuard({ commandText: `curl -X PUT ${URL} -d @body.json`, lane: 'TV-INT', mergePolicy: MERGE_ONLY });
      assert.equal(r.code, 'MERGE_METHOD_AMBIGUOUS', 'under a bound, unread data proves no permitted method');
      assert.match(r.message, /no merge method is named/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: `curl -X PUT ${URL} -d @body.json`, lane: 'TV-INT', mergePolicy: UNRESTRICTED }).ok, true, 'conclusively unrestricted: passed through once as given');
    });

    it('the method field given more than once is ambiguous, equal values included; genuine conflicts stay conflicts; a repeated boolean flag is not a field', () => {
      for (const cmd of [
        `curl -X PUT ${URL} -d '{"merge_method":"squash","merge_method":"squash"}'`,
        `curl -X PUT ${URL} -d '{"merge_method":"squash","merge_method":"merge"}'`,
        `curl -X PUT ${URL} -d 'merge_method=squash&merge_method=squash'`,
        `curl -X PUT ${URL} -d '{"merge_method":"squash"}' -d '{"merge_method":"squash"}'`,
        'gh api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=squash -f merge_method=squash',
        `curl -X PUT ${URL} -d '{"merge_method":"squash"}' -d '{"merge_method":"rebase"}'`
      ]) {
        const d = guard.detectMergeInvocation(cmd);
        assert.deepEqual([d.conflictingMethods, d.mergeMethod], [true, null], cmd);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: { ...MERGE_ONLY, methods: ['squash'] } }).code, 'MERGE_METHOD_AMBIGUOUS', cmd);
      }
      const twice = guard.detectMergeInvocation(`curl -X PUT ${URL} -d '{"merge_method":"squash","merge_method":"squash"}'`);
      assert.deepEqual([twice.duplicateSelection, twice.mergeMethods], [true, ['squash']]);
      assert.match(guard.evaluateMergeRoleGuard({ commandText: `curl -X PUT ${URL} -d '{"merge_method":"squash","merge_method":"squash"}'`, lane: 'TV-INT', mergePolicy: { ...MERGE_ONLY, methods: ['squash'] } }).message, /the method field given more than once/);
      assert.equal(guard.detectMergeInvocation('gh pr merge 7 --squash --squash').conflictingMethods, false, 'a boolean flag repeated is one selection, as before');
      assert.deepEqual(guard.detectMergeInvocation(`curl -X PUT ${URL} -d '{"merge_method":"fast-forward"}'`).mergeMethods, ['?fast-forward'], 'an unknown value is unknown, as before');
      assert.deepEqual(guard.detectMergeInvocation(`curl -X PUT ${URL} -d '{"merge_method":7}'`).mergeMethods, ['?number'], 'a non-string member is no method');
    });
  });

  describe('\u00a72 every explicit target is retained; one the guard cannot read never defaults to the checkout', () => {
    it('a single-label host is a host, consistently: --repo, GH_HOST, GH_REPO, --hostname, a REST URL, a pull-request URL and an origin', () => {
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo ghe/acme/widgets'), 'ghe/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --repo acme/widgets', { env: { GH_HOST: 'ghe' } }), 'ghe/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh pr merge 7 --merge', { env: { GH_REPO: 'acme/widgets', GH_HOST: 'ghe' } }), 'ghe/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh api -X PUT repos/acme/widgets/pulls/7/merge --hostname ghe -f merge_method=merge'), 'ghe/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('curl -X PUT https://ghe/api/v3/repos/acme/widgets/pulls/7/merge'), 'ghe/acme/widgets');
      assert.equal(guard.parseRepoFromCommand('gh pr merge https://ghe/acme/widgets/pull/7 --merge'), 'ghe/acme/widgets');
      assert.equal(guard.repoFromOriginUrl('https://ghe/acme/widgets.git'), 'ghe/acme/widgets');
      assert.equal(guard.repoFromOriginUrl('git@ghe:acme/widgets.git'), 'ghe/acme/widgets');
      const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
      try {
        const p = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --repo ghe/acme/widgets --rebase', lane: 'TV-INT', originUrl: 'https://ghe/acme/widgets.git', topLevel: d });
        assert.deepEqual([p.kind, p.methods, p.target], ['restricted', ['squash'], 'ghe/acme/widgets'], 'matched on the single-label host and bounded by the checkout');
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --repo ghe/acme/widgets --rebase', lane: 'TV-INT', mergePolicy: p }).code, 'MERGE_METHOD_FORBIDDEN');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('an explicit --repo or -R that cannot be read is an explicit target still: refused with or without a policy, never the checkout\'s list, its value kept nowhere', () => {
      const d = root(JSON.stringify({ mergeMethods: ['merge'] }));
      try {
        for (const [cmd, env] of [
          ['gh pr merge 7 --merge --repo "not a repo"', {}],
          ['gh pr merge 7 --merge --repo=acme', {}],
          ['gh pr merge 7 --merge -R', {}],
          ['gh pr merge 7 --merge --repo', {}],
          ['gh pr merge 7 --merge --repo acme/widgets/extra/deep', {}],
          ['gh pr merge 7 --merge', { GH_REPO: 'acme/widgets', GH_HOST: 'not a host' }]
        ]) {
          const r = guard.detectMergeInvocation(cmd, { env });
          assert.deepEqual([r.isMergeInvocation, r.unreadableTarget, r.repo, r.conflictingTargets], [true, true, null, false], cmd);
          assert.doesNotMatch(JSON.stringify(r), /not a repo|not a host|extra\/deep/, cmd);
          const p = guard.resolveMergePolicy({ cwd: d, commandText: cmd, lane: 'TV-INT', env, originUrl: ACME, topLevel: d });
          assert.deepEqual([p.kind, p.target, p.configFile], ['undeterminable', null, null], `${cmd}: no target the checkout could stand in for, its file never consulted`);
          assert.match(p.reason, /cannot be read as host\/owner\/name/, cmd);
          for (const policy of [p, undefined]) {
            const e = guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', env, mergePolicy: policy });
            assert.equal(e.code, 'MERGE_POLICY_UNDETERMINED', `${cmd} (${policy ? 'with' : 'without'} a policy)`);
            assert.match(e.message, /cannot be read as host\/owner\/name/, cmd);
            assert.doesNotMatch(JSON.stringify(e), /not a repo|not a host|extra\/deep/, cmd);
          }
          assert.doesNotMatch(guard.summarizeMergeCommand(cmd, { env }).text, /not a repo|extra\/deep/, cmd);
        }
        assert.equal(guard.summarizeMergeCommand('gh pr merge 7 --merge --repo "not a repo"').text, 'gh pr merge 7 --merge --repo (unreadable)');
        assert.equal(guard.summarizeMergeCommand('gh pr merge 7 --merge --repo=acme').text, 'gh pr merge 7 --merge --repo=(unreadable)');
        assert.equal(guard.summarizeMergeCommand('gh pr merge 7 --merge -Racme').text, 'gh pr merge 7 --merge -R(unreadable)');
        assert.equal(guard.summarizeMergeCommand('gh pr merge 7 --merge -R').text, 'gh pr merge 7 --merge -R (unreadable)');
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --squash --repo "not a repo"', role: 'builder' }).code, 'MERGE_ROLE_FORBIDDEN', 'the role is checked first, as ever');
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('explicit targets that agree are one target; two that differ, or one beside an unreadable one, conflict; a later flag never replaces an earlier one', () => {
      const same = guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets -R ACME/Widgets --merge');
      assert.deepEqual([same.repo, same.conflictingTargets, same.unreadableTarget, same.targetEvidence.length], ['github.com/acme/widgets', false, false, 2]);
      const differ = guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets -R acme/gadgets --merge');
      assert.deepEqual([differ.repo, differ.conflictingTargets], [null, true]);
      assert.match(differ.conflictDetail, /flag names github\.com\/acme\/widgets, flag names github\.com\/acme\/gadgets/);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr merge 7 --repo acme/widgets -R acme/gadgets --merge', lane: 'TV-INT' }).code, 'MERGE_POLICY_UNDETERMINED');
      const mixed = guard.detectMergeInvocation('gh pr merge 7 --repo acme/widgets --repo "not a repo" --merge');
      assert.deepEqual([mixed.conflictingTargets, mixed.unreadableTarget, mixed.repo], [true, true, null]);
      assert.match(mixed.conflictDetail, /flag names \(unreadable --repo\)/);
      assert.deepEqual(mixed.targetEvidence, [{ kind: 'flag', repo: 'github.com/acme/widgets' }, { kind: 'flag', repo: '(unreadable --repo)' }]);
      const d = root(JSON.stringify({ mergeMethods: ['merge'] }));
      try {
        const p = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr merge 7 --repo other/repo --repo acme/widgets --merge', lane: 'TV-INT', originUrl: ACME, topLevel: d });
        assert.equal(p.kind, 'undeterminable', 'two explicit targets, one of them not this checkout: nothing is resolved');
        assert.match(p.reason, /target evidence conflicts/);
        const file = path.join(d, 'blocked.jsonl');
        guard.recordBlockedAttempt(file, { commandText: 'gh pr merge 7 --merge', lane: 'TV-INT', code: 'MERGE_POLICY_UNDETERMINED', message: 'x', mergePolicy: 'undeterminable', mergeTarget: null, mergeTargetEvidence: mixed.targetEvidence });
        const line = JSON.parse(fs.readFileSync(file, 'utf8').trim());
        assert.deepEqual(line.mergeTargetEvidence, ['flag', 'flag'], 'labels only, the unreadable piece included');
        assert.doesNotMatch(JSON.stringify(line), /unreadable|acme/);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });

    it('a gh api path, a --hostname or a REST URL that reads as no repository is an unreadable target, labelled in the summary', () => {
      const r = guard.detectMergeInvocation('gh api -X PUT repos/acme/pulls/7/merge -f merge_method=merge');
      assert.deepEqual([r.isMergeInvocation, r.unreadableTarget, r.repo, r.targetEvidence], [true, true, null, [{ kind: 'path', repo: '(unreadable path)' }]]);
      assert.equal(guard.summarizeMergeCommand('gh api -X PUT repos/acme/pulls/7/merge -f merge_method=merge').text, 'gh api -X PUT (unreadable path) -f merge_method=merge');
      assert.equal(guard.detectMergeInvocation('gh api -X PUT repos/acme/widgets/pulls/7/merge --hostname "not a host" -f merge_method=merge').unreadableTarget, true);
      const c = guard.detectMergeInvocation('curl -X PUT https://api.github.com/repos/acme/pulls/7/merge -d \'{"merge_method":"merge"}\'');
      assert.deepEqual([c.unreadableTarget, c.targetEvidence], [true, [{ kind: 'path', repo: '(unreadable path)' }]]);
      assert.match(guard.summarizeMergeCommand('curl -X PUT https://api.github.com/repos/acme/pulls/7/merge -d \'{"merge_method":"merge"}\'').text, /^curl -X PUT \(unreadable URL\) -d /);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh api -X PUT repos/acme/pulls/7/merge -f merge_method=merge', lane: 'TV-INT' }).code, 'MERGE_POLICY_UNDETERMINED');
    });
  });
});

describe('merge-role-guard: #4404 corrections, round 2 continued (PRR-B on PR #4449) -- the inherited repository option in every position, placeholders, unquoted separators only', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const ACME = 'git@github.com:acme/widgets.git';
  const MERGE_ONLY = { kind: 'restricted', methods: ['merge'], target: 'github.com/acme/widgets', source: 'project-config', reason: 'merge only' };

  it('-R/--repo before merge, in every spelling, is the same command with the same target evidence: role, agreement and restriction apply regardless of position', () => {
    for (const cmd of [
      'gh pr -R acme/widgets merge 7 --squash',
      'gh pr --repo acme/widgets merge 7 --squash',
      'gh pr --repo=acme/widgets merge 7 --squash',
      'gh pr -Racme/widgets merge 7 --squash',
      'gh pr merge -R acme/widgets 7 --squash',
      'gh pr merge 7 --squash --repo acme/widgets'
    ]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.isMergeInvocation, r.via, r.mergeMethod, r.repo, r.targetEvidence], [true, 'gh-pr-merge', 'squash', 'github.com/acme/widgets', [{ kind: 'flag', repo: 'github.com/acme/widgets' }]], cmd);
      assert.equal(guard.parseRepoFromCommand(cmd), 'github.com/acme/widgets', cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder' }).code, 'MERGE_ROLE_FORBIDDEN', `${cmd}: a Builder is refused wherever the option sits`);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).code, 'MERGE_METHOD_FORBIDDEN', cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: { ...MERGE_ONLY, methods: ['squash'] } }).ok, true, cmd);
      const argv = cmd.split(' ');
      assert.equal(guard.detectMergeInvocation(cmd, { argv }).repo, 'github.com/acme/widgets', `${cmd}: the real vector reads the same`);
    }
    assert.deepEqual(guard.summarizeMergeCommand('gh pr -R acme/widgets merge 7 --squash --body private'), { text: 'gh pr -R acme/widgets merge 7 --squash', withheld: 2 }, 'the head is kept in order');
    assert.deepEqual(guard.summarizeMergeCommand('gh pr --repo=acme/widgets merge 7 --squash'), { text: 'gh pr --repo=acme/widgets merge 7 --squash', withheld: 0 });
    const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
    try {
      const p = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr -R acme/widgets merge 7 --rebase', lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.deepEqual([p.kind, p.methods, p.target], ['restricted', ['squash'], 'github.com/acme/widgets'], 'the checkout\'s restriction applies to the repository named before merge');
      const other = guard.resolveMergePolicy({ cwd: d, commandText: 'gh pr -R other/repo merge 7 --squash', lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.equal(other.kind, 'undeterminable');
      assert.match(other.reason, /names repository github\.com\/other\/repo/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('an inherited option that cannot be read, or that disagrees with a later one, is refused like any other explicit target', () => {
    const bad = guard.detectMergeInvocation('gh pr -R "bad value" merge 7 --merge');
    assert.deepEqual([bad.isMergeInvocation, bad.unreadableTarget, bad.repo], [true, true, null]);
    assert.doesNotMatch(JSON.stringify(bad), /bad value/);
    assert.equal(guard.summarizeMergeCommand('gh pr -R "bad value" merge 7 --merge').text, 'gh pr -R (unreadable) merge 7 --merge');
    assert.equal(guard.summarizeMergeCommand('gh pr --repo=x merge 7 --merge').text, 'gh pr --repo=(unreadable) merge 7 --merge');
    assert.equal(guard.summarizeMergeCommand('gh pr -Rx merge 7 --merge').text, 'gh pr -R(unreadable) merge 7 --merge');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh pr -R "bad value" merge 7 --merge', lane: 'TV-INT' }).code, 'MERGE_POLICY_UNDETERMINED');
    const differ = guard.detectMergeInvocation('gh pr -R acme/widgets merge 7 --repo acme/gadgets --merge');
    assert.deepEqual([differ.conflictingTargets, differ.repo], [true, null]);
    assert.match(differ.conflictDetail, /flag names github\.com\/acme\/widgets, flag names github\.com\/acme\/gadgets/);
    const agree = guard.detectMergeInvocation('gh pr -R acme/widgets merge 7 --repo ACME/Widgets --merge');
    assert.deepEqual([agree.conflictingTargets, agree.repo], [false, 'github.com/acme/widgets']);
    assert.equal(guard.detectMergeInvocation('gh pr --help merge 7 --squash').isMergeInvocation, true, 'another option in the head does not hide a recognized merge; what gh makes of it is not this guard\'s claim');
    assert.equal(guard.detectMergeInvocation('gh pr -R acme/widgets view 7').isMergeInvocation, false, 'a view with the option is no merge');
  });

  it('gh api on the inherited repository: the {owner}/{repo} placeholders name no repository of their own; the checkout, or GH_REPO, decides', () => {
    const cmd = 'gh api -X PUT repos/{owner}/{repo}/pulls/7/merge -f merge_method=merge';
    const r = guard.detectMergeInvocation(cmd);
    assert.deepEqual([r.isMergeInvocation, r.via, r.mergeMethod, r.repo, r.targetEvidence, r.unreadableTarget], [true, 'gh-api', 'merge', null, [], false]);
    assert.equal(guard.detectMergeInvocation(cmd, { env: { GH_REPO: 'acme/widgets' } }).repo, 'github.com/acme/widgets', 'GH_REPO is what gh fills the placeholders from');
    assert.equal(guard.summarizeMergeCommand(cmd).text, cmd, 'the placeholders carry no value to withhold');
    assert.equal(guard.detectMergeInvocation('gh api -X PUT repos/{owner}/widgets/pulls/7/merge -f merge_method=merge').unreadableTarget, true, 'one placeholder beside a name is no form gh fills');
    assert.equal(guard.detectMergeInvocation('gh api -X PUT repos/acme/widgets/pulls/7/merge --hostname=ghe -f merge_method=merge').repo, 'ghe/acme/widgets', '--hostname= spelling');
    assert.equal(guard.detectMergeInvocation('gh api --hostname ghe -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge').repo, 'ghe/acme/widgets', '--hostname before the endpoint');
    const d = root(JSON.stringify({ mergeMethods: ['merge'] }));
    try {
      const p = guard.resolveMergePolicy({ cwd: d, commandText: cmd, lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.deepEqual([p.kind, p.methods, p.target], ['restricted', ['merge'], 'github.com/acme/widgets'], 'the checkout is the inherited repository');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: p }).ok, true);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd.replace('merge_method=merge', 'merge_method=squash'), lane: 'TV-INT', mergePolicy: p }).code, 'MERGE_METHOD_FORBIDDEN');
      const env = guard.resolveMergePolicy({ cwd: d, commandText: cmd, lane: 'TV-INT', env: { GH_REPO: 'other/repo' }, originUrl: ACME, topLevel: d });
      assert.equal(env.kind, 'undeterminable', 'GH_REPO names another repository for the placeholders');
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder' }).code, 'MERGE_ROLE_FORBIDDEN');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('only an unquoted separator ends a command: quoted or option-value data never does, and an unquoted one always does', () => {
    for (const [cmd, withheld] of [
      ['gh pr merge 7 --merge --body "done; next | more && stuff"', 2],
      ["gh pr merge 7 --merge --subject ';'", 2],
      ['gh pr merge 7 --merge --body \'a && b\'', 2]
    ]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.mergeMethod, r.conflictingMethods], ['merge', false], cmd);
      assert.deepEqual(guard.summarizeMergeCommand(cmd), { text: 'gh pr merge 7 --merge', withheld }, cmd);
    }
    assert.deepEqual(guard.summarizeMergeCommand('gh pr merge 7 --merge | tee log'), { text: 'gh pr merge 7 --merge', withheld: 3 });
    assert.deepEqual(guard.summarizeMergeCommand('gh pr merge 7 --merge;gh pr view 7'), { text: 'gh pr merge 7 --merge', withheld: 5 }, 'a separator needs no space around it');
    assert.equal(guard.detectMergeInvocation('gh pr view 7 || gh pr merge 7 --rebase').mergeMethod, 'rebase');
    assert.equal(guard.detectMergeInvocation('gh pr merge 7 --merge &').mergeMethod, 'merge');
  });

  /**
   * A temp directory standing in for a checkout root, with a project file when `raw` is given.
   * @param {string} [raw]
   * @returns {string}
   */
  function root(raw) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4449c-'));
    if (raw !== undefined) {
      fs.mkdirSync(path.join(dir, '.tangleclaw'));
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), raw);
    }
    return dir;
  }
});

describe('merge-role-guard: #4404 corrections, round 2 continued (PRR-B on PR #4449) -- the repository option before the subcommand, PR and API forms', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const ACME = 'git@github.com:acme/widgets.git';
  const MERGE_ONLY = { kind: 'restricted', methods: ['merge'], target: 'github.com/acme/widgets', source: 'project-config', reason: 'merge only' };
  const SQUASH_ONLY = { ...MERGE_ONLY, methods: ['squash'], reason: 'squash only' };
  const PLACEHOLDERS = '-X PUT repos/{owner}/{repo}/pulls/7/merge -f merge_method=merge';

  it('PR form: -R/--repo before pr, in every spelling, is the same merge with the same flag evidence, role check and restriction', () => {
    for (const cmd of ['gh -R acme/widgets pr merge 7 --squash', 'gh --repo acme/widgets pr merge 7 --squash', 'gh --repo=acme/widgets pr merge 7 --squash', 'gh -Racme/widgets pr merge 7 --squash']) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.isMergeInvocation, r.via, r.mergeMethod, r.repo, r.targetEvidence, r.unreadableTarget], [true, 'gh-pr-merge', 'squash', 'github.com/acme/widgets', [{ kind: 'flag', repo: 'github.com/acme/widgets' }], false], cmd);
      assert.equal(guard.parseRepoFromCommand(cmd), 'github.com/acme/widgets', cmd);
      assert.equal(guard.detectMergeInvocation(cmd, { argv: cmd.split(' ') }).repo, 'github.com/acme/widgets', `${cmd}: the real vector reads the same`);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder' }).code, 'MERGE_ROLE_FORBIDDEN', cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).code, 'MERGE_METHOD_FORBIDDEN', cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: SQUASH_ONLY }).ok, true, cmd);
      assert.equal(guard.summarizeMergeCommand(`${cmd} --body private`).text, cmd, `${cmd}: the head is kept in order`);
    }
    assert.deepEqual(guard.summarizeMergeCommand('gh -R acme/widgets pr merge 7 --squash --body private'), { text: 'gh -R acme/widgets pr merge 7 --squash', withheld: 2 });
    const bad = guard.detectMergeInvocation('gh -R "bad value" pr merge 7 --merge');
    assert.deepEqual([bad.isMergeInvocation, bad.unreadableTarget, bad.repo, bad.targetEvidence], [true, true, null, [{ kind: 'flag', repo: '(unreadable --repo)' }]]);
    assert.equal(guard.summarizeMergeCommand('gh -R "bad value" pr merge 7 --merge').text, 'gh -R (unreadable) pr merge 7 --merge');
    assert.equal(guard.summarizeMergeCommand('gh --repo=x pr merge 7 --merge').text, 'gh --repo=(unreadable) pr merge 7 --merge');
    assert.equal(guard.summarizeMergeCommand('gh -Rx pr merge 7 --merge').text, 'gh -R(unreadable) pr merge 7 --merge');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: 'gh -R "bad value" pr merge 7 --merge', lane: 'TV-INT', mergePolicy: MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED');
    const differ = guard.detectMergeInvocation('gh -R acme/widgets pr merge 7 --repo acme/gadgets --merge');
    assert.deepEqual([differ.conflictingTargets, differ.repo], [true, null]);
    assert.match(differ.conflictDetail, /flag names github\.com\/acme\/widgets, flag names github\.com\/acme\/gadgets/);
    assert.equal(guard.detectMergeInvocation('gh -R acme/widgets pr merge 7 --repo ACME/Widgets --merge').repo, 'github.com/acme/widgets', 'agreeing options are one target');
    assert.equal(guard.detectMergeInvocation('gh -R acme/widgets pr view 7').isMergeInvocation, false, 'a view with a leading option is no merge');
    assert.equal(guard.parseRepoFromCommand('gh -R acme/widgets pr view 7'), null);
    assert.deepEqual(guard.summarizeMergeCommand('gh -R acme/widgets pr view 7'), { text: 'gh -R', withheld: 4 }, 'a non-merge summary is its first two tokens');
    const d = root(JSON.stringify({ mergeMethods: ['squash'] }));
    try {
      const p = guard.resolveMergePolicy({ cwd: d, commandText: 'gh -R acme/widgets pr merge 7 --rebase', lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.deepEqual([p.kind, p.methods, p.target], ['restricted', ['squash'], 'github.com/acme/widgets'], 'the checkout\'s restriction applies to the repository named before pr');
      const other = guard.resolveMergePolicy({ cwd: d, commandText: 'gh -R other/repo pr merge 7 --squash', lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.equal(other.kind, 'undeterminable');
      assert.match(other.reason, /names repository github\.com\/other\/repo/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('API form: -R/--repo and --hostname before api are read like the ones after it, and a repository option fills the placeholders', () => {
    for (const cmd of [`gh -R acme/widgets api ${PLACEHOLDERS}`, `gh --repo acme/widgets api ${PLACEHOLDERS}`, `gh --repo=acme/widgets api ${PLACEHOLDERS}`, `gh -Racme/widgets api ${PLACEHOLDERS}`]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.isMergeInvocation, r.via, r.mergeMethod, r.repo, r.targetEvidence, r.unreadableTarget], [true, 'gh-api', 'merge', 'github.com/acme/widgets', [{ kind: 'flag', repo: 'github.com/acme/widgets' }], false], cmd);
      assert.equal(guard.parseRepoFromCommand(cmd), 'github.com/acme/widgets', cmd);
      assert.equal(guard.detectMergeInvocation(cmd, { argv: cmd.split(' ') }).repo, 'github.com/acme/widgets', `${cmd}: the real vector reads the same`);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder' }).code, 'MERGE_ROLE_FORBIDDEN', cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).ok, true, cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: SQUASH_ONLY }).code, 'MERGE_METHOD_FORBIDDEN', cmd);
      assert.equal(guard.summarizeMergeCommand(cmd).text, cmd, `${cmd}: nothing to withhold, the head kept in order`);
    }
    const agree = guard.detectMergeInvocation('gh -R acme/widgets api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge');
    assert.deepEqual([agree.conflictingTargets, agree.repo, agree.targetEvidence.map((p) => p.kind)], [false, 'github.com/acme/widgets', ['flag', 'path']]);
    const differ = guard.detectMergeInvocation('gh -R acme/gadgets api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge');
    assert.deepEqual([differ.conflictingTargets, differ.repo], [true, null]);
    assert.match(differ.conflictDetail, /flag names github\.com\/acme\/gadgets, path names github\.com\/acme\/widgets/);
    assert.equal(guard.detectMergeInvocation('gh --hostname ghe api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge').repo, 'ghe/acme/widgets', 'a leading --hostname is the host of the path');
    assert.equal(guard.detectMergeInvocation(`gh --hostname=ghe -R acme/widgets api ${PLACEHOLDERS}`).repo, 'ghe/acme/widgets', 'a leading --hostname is the host of a leading repository option too');
    assert.equal(guard.detectMergeInvocation(`gh -R acme/widgets api --hostname ghe ${PLACEHOLDERS}`).repo, 'ghe/acme/widgets', 'wherever the host option sits');
    const bad = guard.detectMergeInvocation(`gh -R "bad value" api ${PLACEHOLDERS}`);
    assert.deepEqual([bad.isMergeInvocation, bad.unreadableTarget, bad.repo, bad.targetEvidence], [true, true, null, [{ kind: 'flag', repo: '(unreadable --repo)' }]]);
    const badText = guard.summarizeMergeCommand(`gh -R "bad value" api ${PLACEHOLDERS}`).text;
    assert.equal(badText, `gh -R (unreadable) api ${PLACEHOLDERS}`);
    assert.equal(guard.summarizeMergeCommand(`gh --repo=x api ${PLACEHOLDERS}`).text, `gh --repo=(unreadable) api ${PLACEHOLDERS}`);
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: `gh -R "bad value" api ${PLACEHOLDERS}`, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED');
    assert.equal(guard.detectMergeInvocation(`gh -R acme/widgets api ${PLACEHOLDERS}`, { env: { GH_REPO: 'acme/widgets' } }).repo, 'github.com/acme/widgets', 'GH_REPO agreeing with the option is one target');
    assert.equal(guard.detectMergeInvocation(`gh -R acme/widgets api ${PLACEHOLDERS}`, { env: { GH_REPO: 'other/repo' } }).conflictingTargets, true, 'GH_REPO naming another repository conflicts with the option');
    assert.equal(guard.detectMergeInvocation('gh -R acme/widgets api repos/acme/widgets/pulls/7').isMergeInvocation, false, 'a read of the pull request is no merge');
    assert.equal(guard.parseRepoFromCommand('gh -R acme/widgets api repos/acme/widgets/pulls/7'), null);
    const d = root(JSON.stringify({ mergeMethods: ['merge'] }));
    try {
      const p = guard.resolveMergePolicy({ cwd: d, commandText: `gh -R acme/widgets api ${PLACEHOLDERS}`, lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.deepEqual([p.kind, p.methods, p.target], ['restricted', ['merge'], 'github.com/acme/widgets'], 'the option names the checkout\'s repository, so its restriction applies');
      const other = guard.resolveMergePolicy({ cwd: d, commandText: `gh -R other/repo api ${PLACEHOLDERS}`, lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.equal(other.kind, 'undeterminable');
      assert.match(other.reason, /names repository github\.com\/other\/repo/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('descriptive text stays inert with a leading option, and a leading option never turns a non-merge into one', () => {
    const r = guard.detectMergeInvocation('gh -R acme/widgets pr merge 7 --merge --body "run gh --repo acme/gadgets api -X PUT repos/acme/gadgets/pulls/7/merge -f merge_method=squash"');
    assert.deepEqual([r.mergeMethod, r.conflictingMethods, r.conflictingTargets, r.repo], ['merge', false, false, 'github.com/acme/widgets']);
    assert.equal(guard.summarizeMergeCommand('gh -R acme/widgets pr merge 7 --merge --body "run gh --repo acme/gadgets api -X PUT repos/acme/gadgets/pulls/7/merge -f merge_method=squash"').text, 'gh -R acme/widgets pr merge 7 --merge');
    assert.equal(guard.detectMergeInvocation(`gh -R acme/widgets api -X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge -f commit_message='gh --repo acme/gadgets pr merge 7 --squash'`).mergeMethod, 'merge');
    assert.equal(guard.detectMergeInvocation('gh -R acme/widgets issue create --title merge').isMergeInvocation, false);
    assert.equal(guard.detectMergeInvocation('gh --repo acme/widgets release create v1 --notes "pr merge"').isMergeInvocation, false);
  });

  /**
   * A temp directory standing in for a checkout root, with a project file when `raw` is given.
   * @param {string} [raw]
   * @returns {string}
   */
  function root(raw) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-4449d-'));
    if (raw !== undefined) {
      fs.mkdirSync(path.join(dir, '.tangleclaw'));
      fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), raw);
    }
    return dir;
  }
});
