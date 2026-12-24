'use strict';

// #3886: what `reviewerRolesReadiness()` tells the Operator before the
// release-lease policy is enabled. A PRR grant can stop counting without being
// revoked: its project becomes an Architect, is archived (#3904) or is deleted.
// A lease exercise already refuses that holder's receipts, so readiness must
// not say "ready".
// Every case runs on the real store in a temporary database.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const releaseLeases = require('../lib/release-leases');

const NOW = '2026-12-24T00:00:00.000Z';
const realAppRoot = releaseLeases._internal.appRoot;

/** Each PRR role, its slot in the readiness answer, and the other slot. */
const SLOTS = [
  { role: 'prr-a', slot: 'prrA', other: 'prrB' },
  { role: 'prr-b', slot: 'prrB', other: 'prrA' }
];

let tmpDir = null;
let prevBase = null;
/** The project holding each role, by slot. */
let holders = null;

/**
 * Create a project in this test's store.
 * @param {string} name
 * @returns {object} The project row
 */
function createProject(name) {
  return store.projects.create({ name, path: path.join(tmpDir, name), engine: 'claude' });
}

/**
 * Give a project an active coordinator role straight in the store. `grantRole`
 * refuses `architect` for a PRR holder (#3887), so this stands for a role
 * granted before that refusal existed, or written around it.
 * @param {number} projectId
 * @param {string} role
 * @returns {void}
 */
function setCoordinatorRole(projectId, role) {
  store.coordinatorRoles.grant({ roleId: `role_${projectId}_${role}`, projectId, role, note: null, now: NOW });
}

beforeEach(() => {
  prevBase = store._getBasePath();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-reviewer-roles-'));
  store._setBasePath(tmpDir);
  store.init();
  holders = { prrA: createProject('Reviewer-A'), prrB: createProject('Reviewer-B') };
  for (const { role, slot } of SLOTS) {
    assert.equal(releaseLeases.grantReviewerRole({ projectId: holders[slot].id, role }).ok, true);
  }
});

afterEach(() => {
  releaseLeases._internal.resolveReviewerRole = null;
  releaseLeases._internal.appRoot = realAppRoot;
  store.close();
  store._setBasePath(prevBase);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('release-lease readiness checks that each PRR grant still counts (#3886)', () => {
  it('is ready when both holders exist and neither is an Architect, and returns each grant as recorded', () => {
    const readiness = releaseLeases.reviewerRolesReadiness();
    assert.equal(readiness.ready, true);
    for (const { role, slot } of SLOTS) {
      assert.deepEqual(readiness[slot], { ...releaseLeases.getReviewerForRole(role), verified: true, problem: null });
    }
  });

  for (const { role, slot, other } of SLOTS) {
    it(`is not ready while the ${role} holder is also an Architect, and is again once that role ends`, () => {
      setCoordinatorRole(holders[slot].id, 'architect');
      const readiness = releaseLeases.reviewerRolesReadiness();
      assert.equal(readiness.ready, false);
      assert.deepEqual(readiness[slot], { ...releaseLeases.getReviewerForRole(role), verified: false, problem: 'architect-role' });
      assert.equal(readiness[slot].projectName, holders[slot].name, 'the Operator can see which project to fix');
      assert.equal(readiness[other].verified, true, 'the other holder is not blamed');

      store.coordinatorRoles.revoke(holders[slot].id, NOW);
      assert.equal(releaseLeases.reviewerRolesReadiness().ready, true);
    });

    it(`is not ready once the ${role} holder's project is deleted, and is again when the role moves to another project`, () => {
      const goneId = holders[slot].id;
      store.projects.delete(goneId);
      const readiness = releaseLeases.reviewerRolesReadiness();
      assert.equal(readiness.ready, false);
      assert.deepEqual(readiness[slot], { ...releaseLeases.getReviewerForRole(role), verified: false, problem: 'project-missing' });
      assert.equal(readiness[slot].projectId, goneId, 'the id the Operator needs to revoke it');
      assert.equal(readiness[other].verified, true, 'the other holder is not blamed');

      assert.equal(releaseLeases.revokeReviewerRole(goneId).ok, true);
      assert.equal(releaseLeases.grantReviewerRole({ projectId: createProject('Replacement').id, role }).ok, true);
      assert.equal(releaseLeases.reviewerRolesReadiness().ready, true);
    });

    it(`is not ready while the ${role} holder is archived, and is again once it is unarchived, with nothing lost (#3904)`, () => {
      store.projects.archive(holders[slot].id);
      assert.equal(releaseLeases.resolveReviewerRole(holders[slot].id), null, 'the one check receipts and lease exercises share');
      const readiness = releaseLeases.reviewerRolesReadiness();
      assert.equal(readiness.ready, false);
      assert.deepEqual(readiness[slot], { ...releaseLeases.getReviewerForRole(role), verified: false, problem: 'project-archived' });
      assert.equal(readiness[slot].projectName, holders[slot].name, 'the grant is kept, so the Operator sees which project to unarchive');
      assert.equal(readiness[other].verified, true, 'the other holder is not blamed');

      store.projects.unarchive(holders[slot].id);
      assert.equal(releaseLeases.resolveReviewerRole(holders[slot].id), role);
      assert.deepEqual(releaseLeases.reviewerRolesReadiness()[slot], { ...releaseLeases.getReviewerForRole(role), verified: true, problem: null });
      assert.equal(releaseLeases.reviewerRolesReadiness().ready, true);
    });
  }

  it('reports a deleted project as missing even when it was also an Architect', () => {
    setCoordinatorRole(holders.prrA.id, 'architect');
    store.projects.delete(holders.prrA.id);
    assert.equal(releaseLeases.reviewerRolesReadiness().prrA.problem, 'project-missing');
  });

  it('reports an archived project as archived before any role question, and as missing once it is deleted (#3904)', () => {
    setCoordinatorRole(holders.prrA.id, 'architect');
    store.projects.archive(holders.prrA.id);
    assert.equal(releaseLeases.reviewerRolesReadiness().prrA.problem, 'project-archived');
    store.projects.delete(holders.prrA.id);
    assert.equal(releaseLeases.reviewerRolesReadiness().prrA.problem, 'project-missing');
  });

  it('refuses to grant a role to an archived project, records nothing, and grants it once the project is unarchived (#3904)', () => {
    const parked = createProject('Parked');
    store.projects.archive(parked.id);
    assert.equal(releaseLeases.revokeReviewerRole(holders.prrA.id).ok, true, 'prr-a is free, so only the archive can refuse');
    const refused = releaseLeases.grantReviewerRole({ projectId: parked.id, role: 'prr-a' });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'RELEASE_REVIEWER_ROLE_ARCHIVED');
    assert.equal(refused.projectId, parked.id);
    assert.match(refused.message, /"Parked" is archived/);
    assert.match(refused.recovery, /unarchive/);
    assert.equal(releaseLeases.getActiveReviewerRole(parked.id), null, 'nothing was recorded');
    assert.equal(releaseLeases.reviewerRolesReadiness().prrA, null, 'the slot stays ungranted');

    store.projects.unarchive(parked.id);
    assert.equal(releaseLeases.grantReviewerRole({ projectId: parked.id, role: 'prr-a' }).ok, true);
    assert.equal(releaseLeases.reviewerRolesReadiness().ready, true);
  });

  it('refuses an archived project before asking whether the role is taken or the project is an Architect (#3904)', () => {
    const parked = createProject('Parked');
    setCoordinatorRole(parked.id, 'architect');
    store.projects.archive(parked.id);
    const refused = releaseLeases.grantReviewerRole({ projectId: parked.id, role: 'prr-a' });
    assert.equal(refused.code, 'RELEASE_REVIEWER_ROLE_ARCHIVED', 'not TAKEN, not EXCLUSIVE: the project itself is the problem');
    assert.equal(releaseLeases.grantReviewerRole({ projectId: 999999, role: 'prr-a' }).code, 'RELEASE_REVIEWER_ROLE_INVALID', 'a missing project is still invalid, not archived');
  });

  it('still counts a holder that is a project-manager: only the Architect role is exclusive', () => {
    setCoordinatorRole(holders.prrB.id, 'project-manager');
    const readiness = releaseLeases.reviewerRolesReadiness();
    assert.equal(readiness.ready, true);
    assert.equal(readiness.prrB.problem, null);
  });

  it('is not ready when a holder resolves to some other role, and does not call a project-manager an Architect', () => {
    setCoordinatorRole(holders.prrA.id, 'project-manager');
    releaseLeases._internal.resolveReviewerRole = () => 'prr-b';
    const readiness = releaseLeases.reviewerRolesReadiness();
    assert.equal(readiness.ready, false);
    assert.equal(readiness.prrA.verified, false);
    assert.equal(readiness.prrA.problem, 'role-mismatch');
    assert.equal(readiness.prrB.verified, true);
  });
});

describe('a release lease is refused for an approver that holds a reviewer or Architect role (#3964)', () => {
  // A lease is exercised by its approver, and every receipt from a party to
  // the decision is refused as self-authored, so a holder of one of the three
  // receipt legs could never use the lease the Operator just minted. Refuse it
  // at mint time, naming the role, instead of handing out an unusable lease.
  let approver = null;

  /**
   * Point the trusted base at a fresh version.json and enable the policy, the
   * two gates a mint passes before it looks at the approver.
   * @returns {void}
   */
  function enableMinting() {
    const root = fs.mkdtempSync(path.join(tmpDir, 'approot-'));
    fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: '6.8.22' }));
    releaseLeases._internal.appRoot = root;
    const policy = releaseLeases.setPolicy({ enabled: true, ratifiedRuleDigest: 'c0ffee00'.repeat(8), ratificationReceipt: 'Rule #292 amendment ratified (fixture)', actor: 'operator' });
    assert.equal(policy.ok, true, JSON.stringify(policy));
  }

  /**
   * @param {number} approverProjectId
   * @returns {object} The mint result
   */
  function mintFor(approverProjectId) {
    return releaseLeases.mintLease({ approverProjectId, allowedVersions: ['v6.8.23'], ttlMs: 60000 });
  }

  beforeEach(() => {
    enableMinting();
    approver = createProject('Project-Manager');
  });

  it('mints for a project that holds neither role, and for a project-manager coordinator', () => {
    const plain = mintFor(approver.id);
    assert.equal(plain.ok, true, JSON.stringify(plain));
    assert.equal(plain.lease.approverProjectId, approver.id);
    setCoordinatorRole(approver.id, 'project-manager');
    // The same shape minted again while `plain` is live is a twin, which
    // #4048 refuses (RELEASE_LEASE_DUPLICATE); revoke it first so what this
    // case proves is the role check alone.
    assert.equal(releaseLeases.revokeLease(plain.lease.leaseId, { reason: 'role check continues' }).ok, true);
    assert.equal(mintFor(approver.id).ok, true, 'a project-manager role is not a receipt leg');
  });

  for (const { role, slot } of SLOTS) {
    it(`refuses an approver that holds ${role}, naming the role, and mints once that grant is revoked`, () => {
      const refused = mintFor(holders[slot].id);
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE');
      assert.equal(refused.approverRole, role);
      assert.equal(refused.approverProjectId, holders[slot].id);
      assert.match(refused.message, new RegExp(`holds an active ${role} role`));
      assert.match(refused.message, /RELEASE_PROOF_SELF_AUTHORED/, 'says why the lease would be unusable');
      assert.match(refused.recovery, /reviewer-roles\/:projectId\/revoke/, 'the recovery names the revoke route');
      assert.equal(releaseLeases.listLeases().length, 0, 'nothing was minted');
      assert.equal(releaseLeases.reviewerRolesReadiness().ready, true, 'readiness speaks for the grants, not for the approver');

      assert.equal(releaseLeases.revokeReviewerRole(holders[slot].id).ok, true);
      assert.equal(mintFor(holders[slot].id).ok, true, 'without the grant the project may hold a lease');
    });
  }

  it('refuses an approver that holds the architect coordinator role, and one that holds both roles names both', () => {
    setCoordinatorRole(approver.id, 'architect');
    const architect = mintFor(approver.id);
    assert.equal(architect.ok, false);
    assert.equal(architect.code, 'RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE');
    assert.equal(architect.approverRole, 'architect');

    setCoordinatorRole(holders.prrB.id, 'architect');
    const both = mintFor(holders.prrB.id);
    assert.equal(both.ok, false);
    assert.equal(both.approverRole, 'architect and prr-b', 'every role held is named, so the Operator knows what to revoke');
    assert.equal(releaseLeases.listLeases().length, 0);
  });

  it('checks the approver only after the policy gate and the existence check, so those refusals keep their own codes', () => {
    assert.equal(mintFor(999999).code, 'RELEASE_LEASE_INVALID');
    releaseLeases.setPolicy({ enabled: false, ratifiedRuleDigest: 'c0ffee00'.repeat(8), ratificationReceipt: 'disabled (fixture)', actor: 'operator' });
    assert.equal(mintFor(holders.prrA.id).code, 'RELEASE_LEASE_POLICY_DISABLED');
  });
});
