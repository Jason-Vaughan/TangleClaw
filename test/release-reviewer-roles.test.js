'use strict';

// #3886: what `reviewerRolesReadiness()` tells the Operator before the
// release-lease policy is enabled. A PRR grant can stop counting without being
// revoked: its project becomes an Architect, or is deleted. A lease exercise
// already refuses that holder's receipts, so readiness must not say "ready".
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
  }

  it('reports a deleted project as missing even when it was also an Architect', () => {
    setCoordinatorRole(holders.prrA.id, 'architect');
    store.projects.delete(holders.prrA.id);
    assert.equal(releaseLeases.reviewerRolesReadiness().prrA.problem, 'project-missing');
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
