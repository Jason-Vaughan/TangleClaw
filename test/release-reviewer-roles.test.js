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
const vm = require('node:vm');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const releaseLeases = require('../lib/release-leases');
const { makeDocument } = require('./_mini-dom');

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

describe('the Release Leases panel says why a reviewer grant stopped counting (#3903)', () => {
  // The real panel script, drawn over the server's own readiness answer, so a
  // reason renamed on either side fails here.
  const PANEL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'release-leases.js'), 'utf8');
  const NOT_MET = 'Precondition NOT met — fix this before enabling the policy:';
  const GRANT_BOTH = 'Precondition NOT met — grant both PRR roles before enabling the policy:';

  /** Each reason the server gives: how a grant gets there, and what the panel says about it. */
  const PROBLEMS = [
    {
      problem: 'architect-role',
      cause: (holder) => setCoordinatorRole(holder.id, 'architect'),
      shownAs: (holder) => holder.name,
      says: (who) => `${who} is also an Architect. End one of the two roles.`
    },
    {
      problem: 'project-missing',
      cause: (holder) => store.projects.delete(holder.id),
      shownAs: (holder) => `Project ${holder.id}`,
      says: (who) => `${who} no longer exists. Revoke its role, then grant it to another seat.`
    },
    {
      problem: 'project-archived',
      cause: (holder) => store.projects.archive(holder.id),
      shownAs: (holder) => holder.name,
      says: (who) => `${who} is archived. Unarchive it, or revoke its role and grant it to another seat.`
    },
    {
      problem: 'role-mismatch',
      cause: (holder) => {
        releaseLeases._internal.resolveReviewerRole = (id) => (id === holder.id ? null : releaseLeases.getActiveReviewerRole(id).role);
      },
      shownAs: (holder) => holder.name,
      says: (who, role) => `${who} no longer counts as ${role}. Revoke the role and grant it again.`
    }
  ];

  /**
   * The words a piece of markup shows, as a browser would.
   * @param {string} html
   * @returns {string}
   */
  function words(html) {
    const entities = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&amp;': '&' };
    return html.replace(/<[^>]*>/g, '').replace(/&(?:lt|gt|quot|#39|amp);/g, (e) => entities[e]).replace(/\s+/g, ' ').trim();
  }

  /**
   * Refresh the panel against one readiness answer and read what it shows.
   * @param {object} [readiness] - Defaults to the server's current answer
   * @returns {Promise<{html: string, line: string, rows: Object<string, string>}>}
   *   The precondition's and the table's markup, the precondition line, and each role's table row
   */
  async function drawPanel(readiness = releaseLeases.reviewerRolesReadiness()) {
    const answers = {
      '/api/release-leases/policy': { policy: {}, active: false, trustedBase: { version: '6.8.22' } },
      '/api/release-leases': { leases: [] },
      '/api/release-leases/reviewer-roles': { grants: [], readiness },
      '/api/projects': { projects: [] },
      '/api/coordinator-roles': { roles: [] }
    };
    const { doc } = makeDocument(['fleetRecoveryToggle', 'fleetRecoveryPanel']);
    doc.head = doc.createElement('head');
    const page = {
      document: doc,
      tcFetch: async (url) => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(answers[url])) })
    };
    page.window = page;
    vm.runInNewContext(PANEL_SRC, page);
    await page.tcReleaseLeasesPanel.refresh();
    const { readiness: notice, rolesTable } = page.tcReleaseLeasesPanel._ui;
    const html = notice.innerHTML + rolesTable.innerHTML;
    const rows = Object.fromEntries(SLOTS.map(({ role }) => [role, words(html.match(new RegExp(`<tr data-reviewer-role="${role}">([\\s\\S]*?)</tr>`))[1])]));
    return { html, line: words(html.match(/<div [^>]*data-rl="readiness"[^>]*>([\s\S]*?)<\/div>/)[1]), rows };
  }

  for (const { problem, cause, shownAs, says } of PROBLEMS) {
    for (const { role, slot, other } of SLOTS) {
      it(`${problem}: names the ${role} holder, the reason and the fix, and marks only its Revoke button`, async () => {
        const holder = holders[slot];
        cause(holder);
        assert.equal(releaseLeases.reviewerRolesReadiness()[slot].problem, problem);
        const { line, rows } = await drawPanel();
        const shown = { prrA: 'PRR-A Reviewer-A', prrB: 'PRR-B Reviewer-B' };
        shown[slot] = `${role.toUpperCase()}: ${says(shownAs(holder), role)}`;
        assert.equal(line, `${NOT_MET} ${shown.prrA} ${shown.prrB}`);
        const otherRole = SLOTS.find((s) => s.slot === other).role;
        assert.ok(rows[role].startsWith(`${role} ${shownAs(holder)} operator at `), rows[role]);
        assert.ok(rows[role].endsWith(`Revoke ${role} no longer counts`), rows[role]);
        assert.ok(rows[otherRole].endsWith(`Revoke ${otherRole}`), rows[otherRole]);
      });
    }
  }

  it('asks to grant both roles only while one has no holder, and still explains a holder that stopped counting', async () => {
    const ready = await drawPanel();
    assert.equal(ready.line, 'Precondition met: PRR-A Reviewer-A PRR-B Reviewer-B');
    assert.doesNotMatch(ready.html, /no longer counts/);

    releaseLeases.revokeReviewerRole(holders.prrB.id);
    assert.equal((await drawPanel()).line, `${GRANT_BOTH} PRR-A Reviewer-A PRR-B ungranted`);

    setCoordinatorRole(holders.prrA.id, 'architect');
    assert.equal((await drawPanel()).line, `${GRANT_BOTH} PRR-A: Reviewer-A is also an Architect. End one of the two roles. PRR-B ungranted`);

    releaseLeases.revokeReviewerRole(holders.prrA.id);
    const none = await drawPanel();
    assert.equal(none.line, `${GRANT_BOTH} PRR-A ungranted PRR-B ungranted`);
    assert.doesNotMatch(none.html, /no longer counts/);
  });

  it('shows a reason it does not know as the server sent it, and the general fix when there is none', async () => {
    const readiness = releaseLeases.reviewerRolesReadiness();
    Object.assign(readiness, { ready: false });
    Object.assign(readiness.prrA, { verified: false, problem: 'constructor' });
    Object.assign(readiness.prrB, { verified: false, problem: null });
    const { line, rows } = await drawPanel(readiness);
    assert.equal(line, `${NOT_MET} PRR-A: Reviewer-A no longer counts as prr-a (constructor). Revoke the role and grant it again. `
      + 'PRR-B: Reviewer-B no longer counts as prr-b. Revoke the role and grant it again.');
    for (const { role } of SLOTS) assert.ok(rows[role].endsWith(`Revoke ${role} no longer counts`), rows[role]);
  });

  it('accuses nobody when the server does not say whether a grant counts, as one before #3886 does not', async () => {
    const readiness = releaseLeases.reviewerRolesReadiness();
    for (const { slot } of SLOTS) { delete readiness[slot].verified; delete readiness[slot].problem; }
    const { html, line } = await drawPanel(readiness);
    assert.equal(line, 'Precondition met: PRR-A Reviewer-A PRR-B Reviewer-B');
    assert.doesNotMatch(html, /no longer counts/);
  });

  it('never turns a project name or a reason into markup, whether or not the grant counts', async () => {
    const name = '<img src=x onerror="alert(1)">';
    const reasons = [...PROBLEMS.map(({ problem }) => problem), '<b>paused</b>'];
    for (const grant of [{ verified: true, problem: null }, ...reasons.map((problem) => ({ verified: false, problem }))]) {
      const readiness = releaseLeases.reviewerRolesReadiness();
      Object.assign(readiness.prrA, { projectName: name }, grant);
      const { html, line, rows } = await drawPanel(readiness);
      assert.doesNotMatch(html, /<img|<b>/, String(grant.problem));
      assert.ok(line.includes(` ${name} `), line);
      assert.ok(rows['prr-a'].startsWith(`prr-a ${name} operator at `), rows['prr-a']);
      assert.equal(line.includes('(<b>paused</b>)'), grant.problem === '<b>paused</b>', line);
    }
  });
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
