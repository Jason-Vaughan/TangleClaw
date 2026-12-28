'use strict';

// #4404, PR #4449, third review (A-691-4449-3): the explicit API host of a
// `gh api` command whose owner and repository are inherited, read in every
// position and spelling, as host evidence of its own; an explicitly set
// GH_HOST where no repository names the host, beside --hostname or alone, the
// two compared and refused when they disagree; repository options after `api`
// as well as before; every destination of a `gh api` or `curl` command
// retained, and more than one refused. Every assertion drives the real
// exported functions of lib/merge-role-guard.js; nothing here says what the
// live client accepts of these spellings, only what the guard reads and
// refuses. Small tier: pure in-process JavaScript (a temp directory for the
// resolver's project file; no subprocess, socket or database).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../lib/merge-role-guard');

/** The ordinary checkout's origin on github.com, and the same repository on a single-label enterprise host. */
const ACME = 'git@github.com:acme/widgets.git';
const ACME_GHE = 'https://ghe/acme/widgets.git';
/** The inherited-repository merge, `gh api`'s placeholders as gh spells them. */
const P = '-X PUT repos/{owner}/{repo}/pulls/7/merge -f merge_method=merge';
const LITERAL = '-X PUT repos/acme/widgets/pulls/7/merge -f merge_method=merge';
const MERGE_ONLY = { kind: 'restricted', methods: ['merge'], target: 'github.com/acme/widgets', source: 'project-config', reason: 'merge only' };
const GHE_MERGE_ONLY = { ...MERGE_ONLY, target: 'ghe/acme/widgets' };
const GHE_SQUASH_ONLY = { ...GHE_MERGE_ONLY, methods: ['squash'], reason: 'squash only' };

/**
 * A fresh temp directory standing in for a checkout root, with a project
 * file holding `raw` when given and none at all when not; the caller
 * removes it.
 * @param {string} [raw]
 * @returns {string}
 */
function root(raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrg-host-4404-'));
  if (raw !== undefined) {
    fs.mkdirSync(path.join(dir, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), raw);
  }
  return dir;
}

/** The kinds of a detection's target evidence, in the published order. */
const kinds = (r) => r.targetEvidence.map((p) => p.kind);

describe('merge-role-guard: #4404 third review -- an explicit API host on an inherited identity', () => {
  it('--hostname in every position and spelling is host evidence of its own: the repository stays inherited, the host is retained, nothing is withheld', () => {
    for (const cmd of [`gh --hostname ghe api ${P}`, `gh --hostname=ghe api ${P}`, `gh api --hostname ghe ${P}`, `gh api --hostname=ghe ${P}`, `gh api ${P} --hostname ghe`]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.isMergeInvocation, r.via, r.mergeMethod, r.repo, r.host, r.conflictingTargets, r.unreadableTarget, r.multipleDestinations, r.destinations],
        [true, 'gh-api', 'merge', null, 'ghe', false, false, false, 1], cmd);
      assert.deepEqual(r.targetEvidence, [{ kind: 'host', repo: 'ghe', source: 'option' }], cmd);
      assert.equal(guard.detectMergeInvocation(cmd, { argv: cmd.split(' ') }).host, 'ghe', `${cmd}: the real vector reads the same`);
      assert.equal(guard.parseRepoFromCommand(cmd), null, `${cmd}: a host alone names no repository`);
      assert.deepEqual(guard.summarizeMergeCommand(cmd), { text: cmd, withheld: 0 }, cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder', mergePolicy: GHE_MERGE_ONLY }).code, 'MERGE_ROLE_FORBIDDEN', `${cmd}: the role check comes first`);
    }
    assert.equal(guard.detectMergeInvocation(`gh --hostname GHE api ${P}`).host, 'ghe', 'the host is lower-cased');
    assert.equal(guard.detectMergeInvocation(`gh api --hostname ghe repos/acme/widgets/pulls/7`).isMergeInvocation, false, 'a read of the pull request is no merge, host or not');
  });

  it('the resolver completes the inherited identity with the explicit host: a matching single-label origin keeps the checkout\'s list, another host and no origin are undeterminable', () => {
    const squash = root(JSON.stringify({ mergeMethods: ['squash'] }));
    const none = root();
    try {
      for (const cmd of [`gh --hostname ghe api ${P}`, `gh api ${P} --hostname=ghe`]) {
        const p = guard.resolveMergePolicy({ cwd: squash, commandText: cmd, lane: 'TV-INT', originUrl: ACME_GHE, topLevel: squash });
        assert.deepEqual([p.kind, p.methods, p.target, p.targetEvidence.map((e) => e.kind)], ['restricted', ['squash'], 'ghe/acme/widgets', ['host']], cmd);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: p }).code, 'MERGE_METHOD_FORBIDDEN', `${cmd}: the list on that host is retained`);
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd.replace('merge_method=merge', 'merge_method=squash'), lane: 'TV-INT', mergePolicy: p }).ok, true, cmd);
        const open = guard.resolveMergePolicy({ cwd: none, commandText: cmd, lane: 'TV-INT', originUrl: ACME_GHE, topLevel: none });
        assert.deepEqual([open.kind, open.methods, open.target], ['unrestricted', null, 'ghe/acme/widgets'], cmd);
        const elsewhere = guard.resolveMergePolicy({ cwd: squash, commandText: cmd, lane: 'TV-INT', originUrl: ACME, topLevel: squash });
        assert.equal(elsewhere.kind, 'undeterminable', cmd);
        assert.match(elsewhere.reason, /names API host ghe/, cmd);
        assert.match(elsewhere.reason, /is on github\.com/, cmd);
        assert.equal(elsewhere.target, 'github.com/acme/widgets', 'the origin is what was compared');
        assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: elsewhere }).code, 'MERGE_POLICY_UNDETERMINED', cmd);
        const orphan = guard.resolveMergePolicy({ cwd: squash, commandText: cmd, lane: 'TV-INT', originUrl: null, topLevel: squash });
        assert.deepEqual([orphan.kind, orphan.target], ['undeterminable', null], cmd);
        assert.match(orphan.reason, /no readable origin/, cmd);
      }
      const plain = guard.resolveMergePolicy({ cwd: squash, commandText: `gh api ${P}`, lane: 'TV-INT', originUrl: ACME, topLevel: squash });
      assert.deepEqual([plain.kind, plain.target, plain.targetEvidence], ['restricted', 'github.com/acme/widgets', []], 'no explicit host: the origin alone, as before');
    } finally {
      fs.rmSync(squash, { recursive: true, force: true });
      fs.rmSync(none, { recursive: true, force: true });
    }
  });

  it('an explicit host that does not read is an unreadable target: its label replaces the value everywhere and nothing merges', () => {
    for (const [cmd, text] of [
      [`gh api --hostname "not a host" ${P}`, `gh api --hostname (unreadable) ${P}`],
      [`gh --hostname= api ${P}`, `gh --hostname=(unreadable) api ${P}`],
      [`gh api ${P} --hostname "://x"`, `gh api ${P} --hostname (unreadable)`]
    ]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.unreadableTarget, r.host, r.repo, r.targetEvidence], [true, null, null, [{ kind: 'host', repo: '(unreadable --hostname)', source: 'option' }]], cmd);
      assert.equal(guard.summarizeMergeCommand(cmd).text, text, cmd);
      assert.doesNotMatch(JSON.stringify(r), /not a host|:\/\/x/, cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: GHE_MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED', cmd);
    }
    const d = root(JSON.stringify({ mergeMethods: ['merge'] }));
    try {
      const p = guard.resolveMergePolicy({ cwd: d, commandText: `gh api --hostname "not a host" ${P}`, lane: 'TV-INT', originUrl: ACME_GHE, topLevel: d });
      assert.deepEqual([p.kind, p.target], ['undeterminable', null]);
      assert.match(p.reason, /cannot be read as host\/owner\/name \(host\)/);
      assert.doesNotMatch(JSON.stringify(p), /not a host/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
    const beside = guard.detectMergeInvocation(`gh api --hostname "not a host" ${LITERAL}`);
    assert.deepEqual([beside.unreadableTarget, kinds(beside)], [true, ['path', 'host']], 'a literal path cannot be qualified by a host that does not read, so it is unreadable too');
  });

  it('an explicitly set GH_HOST is host evidence where it supplies the inherited host, and nothing is invented from an absent one', () => {
    const r = guard.detectMergeInvocation(`gh api ${P}`, { env: { GH_HOST: 'ghe' } });
    assert.deepEqual([r.host, r.repo, r.targetEvidence], ['ghe', null, [{ kind: 'host', repo: 'ghe', source: 'env' }]]);
    assert.deepEqual(guard.detectMergeInvocation(`gh api ${P}`, { env: {} }).targetEvidence, [], 'unset: no host piece');
    assert.equal(guard.detectMergeInvocation(`gh api ${P}`).host, null);
    assert.deepEqual(guard.detectMergeInvocation(`gh api ${P}`, { env: { GH_HOST: '  ' } }).targetEvidence, [], 'blank is unset');
    const bad = guard.detectMergeInvocation(`gh api ${P}`, { env: { GH_HOST: 'not a host' } });
    assert.deepEqual([bad.unreadableTarget, bad.targetEvidence], [true, [{ kind: 'host', repo: '(unreadable GH_HOST)', source: 'env' }]]);
    assert.doesNotMatch(JSON.stringify(bad), /not a host/);
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: `gh api ${P}`, env: { GH_HOST: 'not a host' }, lane: 'TV-INT', mergePolicy: GHE_MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED');
    const twoHosts = guard.detectMergeInvocation(`gh api --hostname ghe ${P}`, { env: { GH_HOST: 'other' } });
    assert.deepEqual([twoHosts.conflictingTargets, twoHosts.host, twoHosts.repo, twoHosts.targetEvidence], [true, null, null, [{ kind: 'host', repo: 'ghe', source: 'option' }, { kind: 'host', repo: 'other', source: 'env' }]], 'an explicit GH_HOST is host evidence beside --hostname too; the two disagree');
    assert.equal(twoHosts.conflictDetail, 'host names ghe, host (GH_HOST) names other');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: `gh api --hostname ghe ${P}`, env: { GH_HOST: 'other' }, lane: 'TV-INT', mergePolicy: GHE_MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED');
    const sameHost = guard.detectMergeInvocation(`gh api --hostname ghe ${P}`, { env: { GH_HOST: 'ghe' } });
    assert.deepEqual([sameHost.conflictingTargets, sameHost.host, kinds(sameHost)], [false, 'ghe', ['host', 'host']], 'the same host twice agrees and is retained twice');
    const invalidWithRepo = guard.detectMergeInvocation(`gh api --hostname "not a host" ${P}`, { env: { GH_REPO: 'acme/widgets' } });
    assert.deepEqual([invalidWithRepo.unreadableTarget, invalidWithRepo.conflictingTargets, invalidWithRepo.repo, invalidWithRepo.host, invalidWithRepo.targetEvidence],
      [true, true, null, null, [{ kind: 'host', repo: '(unreadable --hostname)', source: 'option' }, { kind: 'env', repo: 'github.com/acme/widgets' }]], 'an invalid explicit host beside GH_REPO: unreadable, and agreeing with nothing');
    assert.equal(guard.summarizeMergeCommand(`gh api --hostname "not a host" ${P}`, { env: { GH_REPO: 'acme/widgets' } }).text, `gh api --hostname (unreadable) ${P}`);
    assert.doesNotMatch(JSON.stringify(invalidWithRepo), /not a host/);
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: `gh api --hostname "not a host" ${P}`, env: { GH_REPO: 'acme/widgets' }, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED');
    const invalidEnvWithRepo = guard.detectMergeInvocation(`gh api ${P}`, { env: { GH_REPO: 'acme/widgets', GH_HOST: 'not a host' } });
    assert.deepEqual([invalidEnvWithRepo.unreadableTarget, invalidEnvWithRepo.targetEvidence], [true, [{ kind: 'env', repo: '(unreadable GH_REPO)' }]], 'an invalid GH_HOST under GH_REPO makes the repository unreadable; no second piece');
    assert.doesNotMatch(JSON.stringify(invalidEnvWithRepo), /not a host/);
    assert.deepEqual(kinds(guard.detectMergeInvocation(`gh api ${P}`, { env: { GH_REPO: 'acme/widgets', GH_HOST: 'ghe' } })), ['env'], 'GH_REPO carries the host GH_HOST gives it; no separate host piece');
    assert.equal(guard.detectMergeInvocation(`gh api ${P}`, { env: { GH_REPO: 'acme/widgets', GH_HOST: 'ghe' } }).repo, 'ghe/acme/widgets');
    assert.deepEqual(kinds(guard.detectMergeInvocation(`gh -R acme/widgets api ${P}`, { env: { GH_HOST: 'ghe' } })), ['flag'], 'a repository option carries it too');
    assert.equal(guard.detectMergeInvocation('gh pr merge 7 --merge', { env: { GH_HOST: 'ghe' } }).host, null, 'GH_HOST is API host evidence for the API form only');
    const squash = root(JSON.stringify({ mergeMethods: ['squash'] }));
    try {
      const match = guard.resolveMergePolicy({ cwd: squash, commandText: `gh api ${P}`, lane: 'TV-INT', env: { GH_HOST: 'ghe' }, originUrl: ACME_GHE, topLevel: squash });
      assert.deepEqual([match.kind, match.methods, match.target], ['restricted', ['squash'], 'ghe/acme/widgets'], 'GH_HOST naming the origin\'s host keeps the list');
      const differ = guard.resolveMergePolicy({ cwd: squash, commandText: `gh api ${P}`, lane: 'TV-INT', env: { GH_HOST: 'ghe' }, originUrl: ACME, topLevel: squash });
      assert.equal(differ.kind, 'undeterminable');
      assert.match(differ.reason, /names API host ghe/);
    } finally {
      fs.rmSync(squash, { recursive: true, force: true });
    }
  });

  it('host evidence is compared with the complete identities, never as one: GH_REPO keeps its own host and must agree, a shared host makes no two repositories agree', () => {
    const disagree = guard.detectMergeInvocation(`gh --hostname ghe api ${P}`, { env: { GH_REPO: 'acme/widgets' } });
    assert.deepEqual([disagree.conflictingTargets, disagree.repo, disagree.host, kinds(disagree)], [true, null, null, ['host', 'env']]);
    assert.equal(disagree.conflictDetail, 'env names github.com/acme/widgets, host names ghe', 'GH_REPO stays on GH_HOST or the default, never re-qualified by --hostname');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: `gh --hostname ghe api ${P}`, env: { GH_REPO: 'acme/widgets' }, lane: 'TV-INT', mergePolicy: GHE_MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED');
    const agree = guard.detectMergeInvocation(`gh --hostname ghe api ${P}`, { env: { GH_REPO: 'ghe/acme/widgets' } });
    assert.deepEqual([agree.conflictingTargets, agree.repo, agree.host, kinds(agree)], [false, 'ghe/acme/widgets', 'ghe', ['host', 'env']]);
    const viaHost = guard.detectMergeInvocation(`gh --hostname ghe api ${P}`, { env: { GH_REPO: 'acme/widgets', GH_HOST: 'ghe' } });
    assert.deepEqual([viaHost.conflictingTargets, viaHost.repo], [false, 'ghe/acme/widgets']);
    const literal = guard.detectMergeInvocation(`gh --hostname ghe api ${LITERAL}`);
    assert.deepEqual([literal.repo, literal.host, kinds(literal)], ['ghe/acme/widgets', 'ghe', ['path', 'host']]);
    const twoRepos = guard.detectMergeInvocation(`gh --hostname ghe -R acme/gadgets api ${LITERAL}`);
    assert.deepEqual([twoRepos.conflictingTargets, kinds(twoRepos)], [true, ['flag', 'path', 'host']]);
    assert.equal(twoRepos.conflictDetail, 'flag names ghe/acme/gadgets, path names ghe/acme/widgets', 'the repositories conflict first, whatever host they share');
    const twoHosts = guard.detectMergeInvocation(`gh --hostname ghe api --hostname other ${P}`);
    assert.deepEqual([twoHosts.conflictingTargets, twoHosts.host, kinds(twoHosts)], [true, null, ['host', 'host']]);
    assert.equal(twoHosts.conflictDetail, 'host names ghe, host names other');
    const same = guard.detectMergeInvocation(`gh --hostname ghe api --hostname ghe ${P}`);
    assert.deepEqual([same.conflictingTargets, same.host, kinds(same)], [false, 'ghe', ['host', 'host']], 'repeated evidence is retained, and agrees');
    const hostOff = guard.detectMergeInvocation(`gh --hostname other api ${LITERAL}`);
    assert.deepEqual([hostOff.conflictingTargets, hostOff.repo], [false, 'other/acme/widgets'], 'a literal path takes the host of the command; the checkout comparison is the resolver\'s');
    const order = guard.detectMergeInvocation(`gh --hostname ghe -R acme/widgets api ${LITERAL}`, { env: { GH_REPO: 'ghe/acme/widgets' } });
    assert.deepEqual([kinds(order), order.repo, order.host], [['flag', 'path', 'host', 'env'], 'ghe/acme/widgets', 'ghe'], 'the published order: flag, path, host, env');
    const envHost = guard.detectMergeInvocation(`gh api ${LITERAL}`, { env: { GH_HOST: 'ghe' } });
    assert.deepEqual([kinds(envHost), envHost.repo], [['path'], 'ghe/acme/widgets'], 'a literal path qualified by GH_HOST carries it; no separate piece');
  });

  it('a supplied policy is held to the same parity: its target must be on the host the command names', () => {
    const cmd = `gh --hostname ghe api ${P}`;
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED', 'resolved for github.com, named for ghe');
    assert.match(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).message, /names API host ghe/);
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: GHE_MERGE_ONLY }).ok, true);
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: GHE_SQUASH_ONLY }).code, 'MERGE_METHOD_FORBIDDEN');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd.replace('merge_method=merge', 'merge_method=squash'), lane: 'TV-INT', mergePolicy: GHE_SQUASH_ONLY }).ok, true);
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TC-Lane-INT', mergePolicy: GHE_SQUASH_ONLY }).code, 'MERGE_METHOD_FORBIDDEN', 'the fleet floor still binds: a true merge only, so a squash-only list leaves nothing');
    assert.equal(guard.evaluateMergeRoleGuard({ commandText: `gh api ${P}`, env: { GH_HOST: 'ghe' }, lane: 'TV-INT', mergePolicy: MERGE_ONLY }).code, 'MERGE_POLICY_UNDETERMINED', 'GH_HOST evidence, the same parity');
  });
});

describe('merge-role-guard: #4404 third review -- supported option positions and every destination', () => {
  it('a repository option after api is read like one before it, in all four spellings, bounded by its own value', () => {
    for (const cmd of [`gh api -R acme/widgets ${P}`, `gh api --repo acme/widgets ${P}`, `gh api --repo=acme/widgets ${P}`, `gh api -Racme/widgets ${P}`, `gh api ${P} -R acme/widgets`]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.isMergeInvocation, r.repo, kinds(r), r.destinations], [true, 'github.com/acme/widgets', ['flag'], 1], `${cmd}: the option's value is never a destination`);
      assert.equal(guard.detectMergeInvocation(cmd, { argv: cmd.split(' ') }).repo, 'github.com/acme/widgets', cmd);
      assert.deepEqual(guard.summarizeMergeCommand(cmd), { text: cmd, withheld: 0 }, cmd);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder' }).code, 'MERGE_ROLE_FORBIDDEN', cmd);
    }
    assert.equal(guard.detectMergeInvocation(`gh api --hostname ghe -R acme/widgets ${P}`).repo, 'ghe/acme/widgets', 'qualified with the command\'s host');
    assert.deepEqual(kinds(guard.detectMergeInvocation(`gh api --hostname ghe -R acme/widgets ${P}`)), ['flag', 'host']);
    const bad = guard.detectMergeInvocation(`gh api -R "bad value" ${P}`);
    assert.deepEqual([bad.unreadableTarget, bad.targetEvidence], [true, [{ kind: 'flag', repo: '(unreadable --repo)' }]]);
    assert.equal(guard.summarizeMergeCommand(`gh api -R "bad value" ${P}`).text, `gh api -R (unreadable) ${P}`);
    assert.equal(guard.summarizeMergeCommand(`gh api --repo=x ${P}`).text, `gh api --repo=(unreadable) ${P}`);
    assert.equal(guard.detectMergeInvocation('gh api -R acme/widgets repos/acme/widgets/pulls/7').isMergeInvocation, false, 'no merge endpoint, no merge');
  });

  it('gh api: every positional is a destination; two of them, agreeing, differing or an unknown option\'s value, send nothing, after the role check', () => {
    const literal = 'repos/acme/widgets/pulls/7/merge';
    for (const [cmd, why] of [
      [`gh api -X PUT ${literal} ${literal} -f merge_method=merge`, 'the same endpoint twice is still two destinations'],
      [`gh api -X PUT ${literal} repos/acme/gadgets/pulls/7/merge -f merge_method=merge`, 'two different endpoints'],
      [`gh api -X PUT repos/{owner}/{repo}/pulls/7/merge ${literal} -f merge_method=merge`, 'the placeholders and a literal'],
      [`gh api --unknown value -X PUT ${literal} -f merge_method=merge`, 'the value of an option the guard does not know cannot be told from a destination'],
      [`gh api extra ${literal} -X PUT -f merge_method=merge`, 'an earlier positional hides nothing and counts']
    ]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.isMergeInvocation, r.via, r.multipleDestinations, r.destinations], [true, 'gh-api', true, 2], `${why}: ${cmd}`);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder', mergePolicy: MERGE_ONLY }).code, 'MERGE_ROLE_FORBIDDEN', `${why}: the role check comes first`);
      const v = guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: MERGE_ONLY });
      assert.equal(v.code, 'MERGE_POLICY_UNDETERMINED', why);
      assert.match(v.message, /names 2 destinations/, why);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT' }).code, 'MERGE_POLICY_UNDETERMINED', `${why}: with no policy as well`);
    }
    const agreeing = guard.detectMergeInvocation(`gh api -X PUT ${literal} ${literal} -f merge_method=merge`);
    assert.deepEqual([agreeing.conflictingTargets, kinds(agreeing)], [false, ['path', 'path']], 'retained as evidence; agreement is not a single operation');
    const differing = guard.detectMergeInvocation(`gh api -X PUT ${literal} repos/acme/gadgets/pulls/7/merge -f merge_method=merge`);
    assert.deepEqual([differing.conflictingTargets, kinds(differing)], [true, ['path', 'path']]);
    const d = root(JSON.stringify({ mergeMethods: ['merge'] }));
    try {
      const p = guard.resolveMergePolicy({ cwd: d, commandText: `gh api -X PUT ${literal} ${literal} -f merge_method=merge`, lane: 'TV-INT', originUrl: ACME, topLevel: d });
      assert.equal(p.kind, 'undeterminable');
      assert.match(p.reason, /names 2 destinations/);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
    assert.equal(guard.detectMergeInvocation(`gh api -X PUT ${literal} -f merge_method=merge`).destinations, 1, 'one destination, as every earlier case');
  });

  it('curl: every URL, positional or --url, is a destination; one is one request, two send nothing, and an unreadable one is labelled', () => {
    const url = 'https://api.github.com/repos/acme/widgets/pulls/7/merge';
    const body = '-d \'{"merge_method":"merge"}\'';
    const one = guard.detectMergeInvocation(`curl -X PUT --url ${url} ${body}`);
    assert.deepEqual([one.isMergeInvocation, one.via, one.repo, one.destinations, one.multipleDestinations], [true, 'rest-put', 'github.com/acme/widgets', 1, false]);
    for (const [cmd, conflicting, why] of [
      [`curl -X PUT ${url} ${url} ${body}`, false, 'the same URL twice'],
      [`curl -X PUT --url ${url} ${url} ${body}`, false, '--url and a positional'],
      [`curl -X PUT ${url} https://api.github.com/repos/acme/gadgets/pulls/7/merge ${body}`, true, 'two repositories'],
      [`curl -X PUT ${url} https://api.github.com/repos/acme/pulls/7/merge ${body}`, true, 'one unreadable'],
      [`curl -X PUT https://example.com/hook ${url} ${body}`, true, 'a transfer that is no merge endpoint beside one that is']
    ]) {
      const r = guard.detectMergeInvocation(cmd);
      assert.deepEqual([r.isMergeInvocation, r.via, r.multipleDestinations, r.destinations, r.conflictingTargets, kinds(r)], [true, 'rest-put', true, 2, conflicting, ['path', 'path']], `${why}: ${cmd}`);
      assert.equal(guard.evaluateMergeRoleGuard({ commandText: cmd, role: 'builder' }).code, 'MERGE_ROLE_FORBIDDEN', why);
      const v = guard.evaluateMergeRoleGuard({ commandText: cmd, lane: 'TV-INT', mergePolicy: MERGE_ONLY });
      assert.equal(v.code, 'MERGE_POLICY_UNDETERMINED', why);
      assert.match(v.message, /names 2 destinations/, why);
    }
    const labelled = guard.summarizeMergeCommand(`curl -X PUT ${url} https://api.github.com/repos/acme/pulls/7/merge ${body}`);
    assert.equal(labelled.text, `curl -X PUT ${url} (unreadable URL) -d {"merge_method":"merge"}`);
    assert.equal(guard.summarizeMergeCommand(`curl -X PUT https://example.com/hook ${url} ${body}`).text, `curl -X PUT (unreadable URL) ${url} -d {"merge_method":"merge"}`);
    assert.match(guard.summarizeMergeCommand(`curl -X PUT --url https://api.github.com/repos/acme/pulls/7/merge ${body}`).text, /^curl -X PUT --url \(unreadable URL\) -d /, 'the --url value is labelled, not the option');
    assert.match(guard.summarizeMergeCommand(`curl -X PUT --url=https://api.github.com/repos/acme/pulls/7/merge ${body}`).text, /^curl -X PUT --url=\(unreadable URL\) -d /);
    assert.equal(guard.detectMergeInvocation(`curl -X PUT https://example.com/hook ${body}`).isMergeInvocation, false, 'no merge endpoint among the destinations, no merge');
  });
});
