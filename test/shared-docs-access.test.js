'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');
const store = require('../lib/store');
const access = require('../lib/shared-docs-access');

setLevel('error');

const { KINDS, INVALID_REASONS } = access;

/**
 * Fake store lookups: one live launch for project 7 (session 70, groups g-a
 * and g-b), one launch for project 8 whose session was wrapped.
 * @returns {object} deps for `resolveAccess`
 */
function fakeDeps() {
  const launches = {
    'live-7': { projectId: 7, sessionId: 70 },
    'wrapped-8': { projectId: 8, sessionId: 80 }
  };
  const sessions = {
    70: { id: 70, status: 'active' },
    80: { id: 80, status: 'wrapped' }
  };
  const groups = { 7: [{ id: 'g-a' }, { id: 'g-b' }], 8: [{ id: 'g-c' }] };
  return {
    getLaunch: (id) => launches[id] || null,
    getSession: (id) => sessions[id] || null,
    groupsForProject: (pid) => groups[pid] || [],
    liveMasterLaunch: () => ({ launchId: 'master-live', answered: true, cause: null })
  };
}

/**
 * A request as `server.js` hands it to a route.
 * @param {object} headers - Request headers (lower-cased keys)
 * @param {object} [extra] - `tcSession` / `tcGateActive`
 * @returns {object}
 */
function req(headers, extra = {}) {
  return { headers, tcSession: null, tcGateActive: true, ...extra };
}

const BOUND_7 = { 'x-tangleclaw-launch-id': 'live-7', 'x-tangleclaw-project-id': '7' };

describe('resolveAccess — operator', () => {
  it('a signed-in session is the operator, whatever else the request carries', () => {
    const a = access.resolveAccess(req({}, { tcSession: { username: 'op' } }), fakeDeps());
    assert.equal(a.kind, KINDS.OPERATOR);
  });

  it('a browser-shaped request is the operator when the gate stands down', () => {
    const a = access.resolveAccess(req({ 'sec-fetch-site': 'same-origin' }, { tcGateActive: false }), fakeDeps());
    assert.equal(a.kind, KINDS.OPERATOR);
    const b = access.resolveAccess(req({ origin: 'https://host' }, { tcGateActive: false }), fakeDeps());
    assert.equal(b.kind, KINDS.OPERATOR);
  });

  it('a browser-shaped request without a session is NOT the operator while the gate is live', () => {
    const a = access.resolveAccess(req({ 'sec-fetch-site': 'same-origin' }, { tcGateActive: true }), fakeDeps());
    assert.equal(a.kind, KINDS.UNBOUND);
  });

  it('browser shape counts only when the gate state was stated as down', () => {
    const r = { headers: { 'sec-fetch-site': 'same-origin' } };
    assert.equal(access.resolveAccess(r, fakeDeps()).kind, KINDS.UNBOUND);
  });

  it('a local non-browser caller with the gate down is not the operator for being local', () => {
    const a = access.resolveAccess(req({}, { tcGateActive: false }), fakeDeps());
    assert.equal(a.kind, KINDS.UNBOUND);
  });
});

describe('resolveAccess — project binding', () => {
  it('a live launch whose project matches the claim binds to that project and its groups', () => {
    const a = access.resolveAccess(req(BOUND_7), fakeDeps());
    assert.deepEqual(a, {
      kind: KINDS.PROJECT, projectId: 7, groupIds: ['g-a', 'g-b'], reason: null, sessionId: 70, launchId: 'live-7'
    });
  });

  it('with no launch id the caller is unbound, even with a project claim', () => {
    assert.equal(access.resolveAccess(req({}), fakeDeps()).kind, KINDS.UNBOUND);
    assert.equal(access.resolveAccess(req({ 'x-tangleclaw-project-id': '7' }), fakeDeps()).kind, KINDS.UNBOUND);
    assert.equal(access.resolveAccess(req({ 'x-tangleclaw-launch-id': '' }), fakeDeps()).kind, KINDS.UNBOUND);
  });

  it('a launch id without a project claim is invalid, not bound by the launch alone', () => {
    const a = access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'live-7' }), fakeDeps());
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.PROJECT_CLAIM_MISSING);
  });

  it('a garbled project claim is invalid', () => {
    for (const bad of ['7abc', '-7', '7.0', ' 7', '']) {
      const a = access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'live-7', 'x-tangleclaw-project-id': bad }), fakeDeps());
      assert.equal(a.kind, KINDS.INVALID, `claim ${JSON.stringify(bad)}`);
      assert.equal(a.reason, INVALID_REASONS.PROJECT_CLAIM_MISSING);
    }
  });

  it('an unknown launch id is invalid', () => {
    const a = access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'forged', 'x-tangleclaw-project-id': '7' }), fakeDeps());
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.UNKNOWN_LAUNCH);
  });

  it('a launch id presented with another project\'s claim is invalid and binds to neither', () => {
    const a = access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'live-7', 'x-tangleclaw-project-id': '8' }), fakeDeps());
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.PROJECT_MISMATCH);
    assert.equal(a.projectId, null);
    assert.deepEqual(a.groupIds, []);
  });

  it('a launch whose session is no longer active is invalid', () => {
    const a = access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'wrapped-8', 'x-tangleclaw-project-id': '8' }), fakeDeps());
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.SESSION_NOT_ACTIVE);
  });

  it('a launch whose session row is gone is invalid', () => {
    const deps = { ...fakeDeps(), getSession: () => null };
    assert.equal(access.resolveAccess(req(BOUND_7), deps).reason, INVALID_REASONS.SESSION_NOT_ACTIVE);
  });
});

const MASTER = { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'master-live' };

describe('resolveAccess — Project Master binding', () => {
  it('the live Master\'s launch id with the role header is the Master', () => {
    const a = access.resolveAccess(req(MASTER), fakeDeps());
    assert.deepEqual(a, { kind: KINDS.MASTER, projectId: null, groupIds: [], reason: null });
  });

  it('a replaced or ended Master\'s id is invalid, never the Master', () => {
    const a = access.resolveAccess(req({ ...MASTER, 'x-tangleclaw-launch-id': 'master-before-relaunch' }), fakeDeps());
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.MASTER_LAUNCH_STALE);
    const ended = { ...fakeDeps(), liveMasterLaunch: () => ({ launchId: null, answered: true, cause: null }) };
    assert.equal(access.resolveAccess(req(MASTER), ended).reason, INVALID_REASONS.MASTER_LAUNCH_STALE);
  });

  it('refuses when tmux cannot say which id is the live Master\'s', () => {
    const silent = { ...fakeDeps(), liveMasterLaunch: () => ({ launchId: null, answered: false, cause: 'read-timed-out' }) };
    const a = access.resolveAccess(req(MASTER), silent);
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.MASTER_UNVERIFIABLE);
    assert.equal(a.cause, 'read-timed-out', 'why tmux did not answer travels with the refusal');
  });

  it('the role header with no launch id is unbound', () => {
    assert.equal(access.resolveAccess(req({ 'x-tangleclaw-role': 'master' }), fakeDeps()).kind, KINDS.UNBOUND);
  });

  it('a project launch id with the role header is that project, never the Master', () => {
    const a = access.resolveAccess(req({ ...BOUND_7, 'x-tangleclaw-role': 'master' }), fakeDeps());
    assert.equal(a.kind, KINDS.PROJECT);
    assert.equal(a.projectId, 7);
    // Even without its project claim, it is refused as a project, not promoted.
    const noClaim = access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'live-7', 'x-tangleclaw-role': 'master' }), fakeDeps());
    assert.equal(noClaim.kind, KINDS.INVALID);
    assert.equal(noClaim.reason, INVALID_REASONS.PROJECT_CLAIM_MISSING);
  });

  it('the live Master\'s id without the role header is not the Master', () => {
    const a = access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'master-live', 'x-tangleclaw-project-id': '7' }), fakeDeps());
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.UNKNOWN_LAUNCH);
  });

  it('asks tmux only for a request that claims the Master role', () => {
    let asked = 0;
    const counting = { ...fakeDeps(), liveMasterLaunch: () => { asked += 1; return { launchId: 'master-live', answered: true, cause: null }; } };
    access.resolveAccess(req(BOUND_7), counting);
    access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'forged', 'x-tangleclaw-project-id': '7' }), counting);
    access.resolveAccess(req({ ...BOUND_7, 'x-tangleclaw-role': 'master' }), counting);
    assert.equal(asked, 0);
    access.resolveAccess(req(MASTER), counting);
    assert.equal(asked, 1);
  });

  it('a role other than master changes nothing', () => {
    const a = access.resolveAccess(req({ ...MASTER, 'x-tangleclaw-role': 'Master' }), fakeDeps());
    assert.equal(a.kind, KINDS.INVALID);
    assert.equal(a.reason, INVALID_REASONS.PROJECT_CLAIM_MISSING);
  });
});

describe('canSeeGroup', () => {
  it('the operator sees every group; a project only its own; nobody else any', () => {
    assert.equal(access.canSeeGroup({ kind: KINDS.OPERATOR, groupIds: [] }, 'g-z'), true);
    const bound = access.resolveAccess(req(BOUND_7), fakeDeps());
    assert.equal(access.canSeeGroup(bound, 'g-a'), true);
    assert.equal(access.canSeeGroup(bound, 'g-c'), false);
    assert.equal(access.canSeeGroup({ kind: KINDS.UNBOUND, groupIds: ['g-a'] }, 'g-a'), false);
    assert.equal(access.canSeeGroup({ kind: KINDS.INVALID, groupIds: ['g-a'] }, 'g-a'), false);
  });

  it('the bound Master sees every group', () => {
    const m = access.resolveAccess(req(MASTER), fakeDeps());
    assert.equal(access.canSeeGroup(m, 'g-a'), true);
    assert.equal(access.canSeeGroup(m, 'g-z'), true);
  });
});

describe('canWriteGroup', () => {
  it('lets the operator write any group and a project only its own', () => {
    assert.equal(access.canWriteGroup({ kind: KINDS.OPERATOR, groupIds: [] }, 'g1'), true);
    assert.equal(access.canWriteGroup({ kind: KINDS.PROJECT, groupIds: ['g1'] }, 'g1'), true);
    assert.equal(access.canWriteGroup({ kind: KINDS.PROJECT, groupIds: ['g1'] }, 'g2'), false);
  });

  it('never lets the Master write, although it may see every group', () => {
    const masterAccess = { kind: KINDS.MASTER, groupIds: [] };
    assert.equal(access.canSeeGroup(masterAccess, 'g1'), true);
    assert.equal(access.canWriteGroup(masterAccess, 'g1'), false);
  });

  it('lets no unbound or invalid caller write', () => {
    assert.equal(access.canWriteGroup({ kind: KINDS.UNBOUND, groupIds: [] }, 'g1'), false);
    assert.equal(access.canWriteGroup({ kind: KINDS.INVALID, groupIds: ['g1'] }, 'g1'), false);
  });
});

describe('refusalFor', () => {
  it('refuses unbound and invalid callers with 403 and names the headers and env vars', () => {
    const unbound = access.refusalFor({ kind: KINDS.UNBOUND, reason: null });
    assert.equal(unbound.status, 403);
    assert.equal(unbound.code, 'SHARED_DOCS_BINDING_REQUIRED');
    const invalid = access.refusalFor({ kind: KINDS.INVALID, reason: INVALID_REASONS.PROJECT_MISMATCH });
    assert.equal(invalid.status, 403);
    assert.equal(invalid.code, 'SHARED_DOCS_BINDING_INVALID');
    assert.match(invalid.message, /project-mismatch/);
    for (const r of [unbound, invalid]) {
      for (const needle of ['x-tangleclaw-project-id', 'x-tangleclaw-launch-id', '$TANGLECLAW_PROJECT_ID', '$TANGLECLAW_LAUNCH_ID']) {
        assert.ok(r.message.includes(needle), `${r.code} names ${needle}`);
      }
    }
  });

  it('refuses nobody who is bound', () => {
    assert.equal(access.refusalFor({ kind: KINDS.OPERATOR, reason: null }), null);
    assert.equal(access.refusalFor({ kind: KINDS.PROJECT, reason: null }), null);
    assert.equal(access.refusalFor({ kind: KINDS.MASTER, reason: null }), null);
  });

  it('tells a refused Master how the Master binds, not how a project does', () => {
    for (const reason of [INVALID_REASONS.MASTER_LAUNCH_STALE, INVALID_REASONS.MASTER_UNVERIFIABLE]) {
      const r = access.refusalFor({ kind: KINDS.INVALID, reason });
      assert.equal(r.status, 403);
      assert.equal(r.code, 'SHARED_DOCS_BINDING_INVALID');
      assert.ok(r.message.includes(reason));
      for (const needle of ['x-tangleclaw-role: master', 'x-tangleclaw-launch-id', '$TANGLECLAW_LAUNCH_ID', 'relaunch the Project Master']) {
        assert.ok(r.message.includes(needle), `${reason} names ${needle}`);
      }
      assert.ok(!r.message.includes('$TANGLECLAW_PROJECT_ID'), 'the Master has no project id to send');
    }
  });

  it('a write admits the operator and a bound project, and refuses the Master as read-only', () => {
    const { WRITE } = access.NEEDS;
    assert.equal(access.refusalFor({ kind: KINDS.OPERATOR, reason: null }, WRITE), null);
    assert.equal(access.refusalFor({ kind: KINDS.PROJECT, reason: null }, WRITE), null);
    const master = access.refusalFor({ kind: KINDS.MASTER, reason: null }, WRITE);
    assert.equal(master.status, 403);
    assert.equal(master.code, 'SHARED_DOCS_READ_ONLY');
  });

  it('a write refuses an unbound or invalid caller exactly as a read does', () => {
    for (const a of [{ kind: KINDS.UNBOUND, reason: null }, { kind: KINDS.INVALID, reason: INVALID_REASONS.UNKNOWN_LAUNCH }]) {
      assert.deepEqual(access.refusalFor(a, access.NEEDS.WRITE), access.refusalFor(a));
    }
  });

  it('an operator-only route admits the operator alone, and says no binding would help', () => {
    const { OPERATOR } = access.NEEDS;
    assert.equal(access.refusalFor({ kind: KINDS.OPERATOR, reason: null }, OPERATOR), null);
    const others = [
      { kind: KINDS.PROJECT, reason: null },
      { kind: KINDS.MASTER, reason: null },
      { kind: KINDS.UNBOUND, reason: null },
      { kind: KINDS.INVALID, reason: INVALID_REASONS.PROJECT_MISMATCH }
    ];
    for (const a of others) {
      const r = access.refusalFor(a, OPERATOR);
      assert.equal(r.status, 403, a.kind);
      assert.equal(r.code, 'OPERATOR_ONLY', a.kind);
      assert.match(r.message, /no project or Project Master binding/, a.kind);
    }
  });
});

describe('resolveAccess — the dashboard label on a stood-down gate (#1753)', () => {
  const LABEL = { [access.CLIENT_HEADER]: access.DASHBOARD_CLIENT };

  it('a request carrying only the dashboard label is the operator when the gate stands down', () => {
    // A plain-http dashboard's same-origin GET sends neither Sec-Fetch-Site nor Origin.
    const a = access.resolveAccess(req(LABEL, { tcGateActive: false }), fakeDeps());
    assert.equal(a.kind, KINDS.OPERATOR);
  });

  it('the label counts for nothing while the gate is live', () => {
    const a = access.resolveAccess(req(LABEL, { tcGateActive: true }), fakeDeps());
    assert.equal(a.kind, KINDS.UNBOUND);
  });

  it('the label counts only when the gate state was stated as down', () => {
    assert.equal(access.resolveAccess({ headers: LABEL }, fakeDeps()).kind, KINDS.UNBOUND);
  });

  it('only the exact value is the label', () => {
    const a = access.resolveAccess(req({ [access.CLIENT_HEADER]: 'script' }, { tcGateActive: false }), fakeDeps());
    assert.equal(a.kind, KINDS.UNBOUND);
  });
});

/** A `canChangeProject` 3rd-arg fake whose caller is never a verified Fleet Coordinator. */
const NOT_A_COORDINATOR_DEPS = Object.freeze({ verifyCoordinatorAuthority: () => null });

describe('canChangeProject', () => {
  it('lets the operator change any project and a bound project only its own', () => {
    assert.equal(access.canChangeProject({ kind: KINDS.OPERATOR, projectId: null }, 9), true);
    const bound = access.resolveAccess(req(BOUND_7), fakeDeps());
    assert.equal(access.canChangeProject(bound, 7), true);
    assert.equal(access.canChangeProject(bound, 8, NOT_A_COORDINATOR_DEPS), false);
  });

  it('lets the Master, an unbound and an invalid caller change none', () => {
    const m = access.resolveAccess(req(MASTER), fakeDeps());
    assert.equal(access.canChangeProject(m, 7), false);
    assert.equal(access.canChangeProject({ kind: KINDS.UNBOUND, projectId: null }, 7), false);
    assert.equal(access.canChangeProject({ kind: KINDS.INVALID, projectId: 7 }, 7), false);
  });
});

describe('canChangeProject — Fleet Coordinator sibling grant (#3335)', () => {
  const COORDINATOR_ID = 100;
  const SIBLING_ID = 101;
  const AUTHORITY = { project: { id: COORDINATOR_ID, name: 'TiLT-PM' }, prefix: 'TiLT' };

  /**
   * A fake `canChangeProject` 3rd-arg deps object: a verified coordinator (id
   * {@link COORDINATOR_ID}, prefix `TiLT`) and a sibling (id {@link SIBLING_ID}) outside its
   * fleet namespace by default, so each test only has to override whichever one thing it means
   * to test.
   * @param {object} [overrides] - Fields to override on the default fake.
   * @returns {object}
   */
  function fakeChangeDeps(overrides = {}) {
    return {
      verifyCoordinatorAuthority: (id) => (id === COORDINATOR_ID ? AUTHORITY : null),
      getProject: (id) => (id === SIBLING_ID ? { id: SIBLING_ID, name: 'Other-Fleet-Member' } : null),
      isInFleetNamespace: (name, prefix) => typeof name === 'string' && name.startsWith(`${prefix}-`),
      ...overrides
    };
  }

  it('lets a verified Fleet Coordinator change a sibling in its <Prefix>-* namespace', () => {
    const callerAccess = { kind: KINDS.PROJECT, projectId: COORDINATOR_ID };
    const deps = fakeChangeDeps({ getProject: () => ({ id: SIBLING_ID, name: 'TiLT-Arc' }) });
    assert.equal(access.canChangeProject(callerAccess, SIBLING_ID, deps), true);
  });

  it('denies a cross-fleet project outside the namespace, even for a verified coordinator', () => {
    const callerAccess = { kind: KINDS.PROJECT, projectId: COORDINATOR_ID };
    const deps = fakeChangeDeps();
    assert.equal(access.canChangeProject(callerAccess, SIBLING_ID, deps), false);
  });

  it('never grants the sibling change merely for sharing a project group — only the fleet namespace counts (#3335)', () => {
    // Regression for the Critic's R1 BLOCKING finding: #3335 (and parent #3331's Recommended
    // Fix #3) authorize only the <Prefix>-* namespace grant. A shared doc-sharing project group
    // is NOT an access-control boundary and must never substitute for it, however the caller's
    // own `access.groupIds` happens to be populated.
    const callerAccess = { kind: KINDS.PROJECT, projectId: COORDINATOR_ID, groupIds: ['g-shared-with-sibling'] };
    const deps = fakeChangeDeps();
    assert.equal(access.canChangeProject(callerAccess, SIBLING_ID, deps), false);
  });

  it('denies a non-coordinator project member, preserving the existing own-project-only restriction', () => {
    const callerAccess = { kind: KINDS.PROJECT, projectId: 999 };
    const deps = fakeChangeDeps();
    assert.equal(access.canChangeProject(callerAccess, SIBLING_ID, deps), false);
  });

  it('lets a verified Fleet Coordinator change its own project without reaching the sibling check at all', () => {
    const callerAccess = { kind: KINDS.PROJECT, projectId: COORDINATOR_ID };
    const deps = fakeChangeDeps({
      verifyCoordinatorAuthority: () => { throw new Error('must not be called for an own-project change'); }
    });
    assert.equal(access.canChangeProject(callerAccess, COORDINATOR_ID, deps), true);
  });

  it('denies when the target project cannot be found', () => {
    const callerAccess = { kind: KINDS.PROJECT, projectId: COORDINATOR_ID };
    const deps = fakeChangeDeps({ getProject: () => null });
    assert.equal(access.canChangeProject(callerAccess, 404, deps), false);
  });
});

describe('projectRefusalFor (#1752)', () => {
  const { OWN_PROJECT, OPERATOR } = access.NEEDS;

  it('own-project admits the operator and a bound project', () => {
    assert.equal(access.projectRefusalFor({ kind: KINDS.OPERATOR, reason: null }, OWN_PROJECT), null);
    assert.equal(access.projectRefusalFor({ kind: KINDS.PROJECT, reason: null }, OWN_PROJECT), null);
  });

  it('own-project refuses unbound and invalid callers with project codes that name the binding', () => {
    const unbound = access.projectRefusalFor({ kind: KINDS.UNBOUND, reason: null }, OWN_PROJECT);
    assert.equal(unbound.status, 403);
    assert.equal(unbound.code, 'PROJECT_BINDING_REQUIRED');
    const invalid = access.projectRefusalFor({ kind: KINDS.INVALID, reason: INVALID_REASONS.SESSION_NOT_ACTIVE }, OWN_PROJECT);
    assert.equal(invalid.code, 'PROJECT_BINDING_INVALID');
    assert.match(invalid.message, /session-not-active/);
    for (const r of [unbound, invalid]) {
      assert.ok(!/shared doc/i.test(r.message), `${r.code} does not talk about shared documents`);
      for (const needle of ['x-tangleclaw-project-id', 'x-tangleclaw-launch-id', '$TANGLECLAW_LAUNCH_ID']) {
        assert.ok(r.message.includes(needle), `${r.code} names ${needle}`);
      }
    }
  });

  it('refuses the Master on an own-project route, and says its access level grants no API authority', () => {
    const r = access.projectRefusalFor({ kind: KINDS.MASTER, reason: null }, OWN_PROJECT);
    assert.equal(r.status, 403);
    assert.equal(r.code, 'PROJECT_READ_ONLY');
    assert.match(r.message, /access level/);
    assert.match(r.message, /#966/);
  });

  it('a refused Master binding keeps the Master instructions and the project code', () => {
    const r = access.projectRefusalFor({ kind: KINDS.INVALID, reason: INVALID_REASONS.MASTER_LAUNCH_STALE }, OWN_PROJECT);
    assert.equal(r.code, 'PROJECT_BINDING_INVALID');
    assert.ok(r.message.includes('x-tangleclaw-role: master'));
  });

  it('operator-only admits the operator alone and names the refused action', () => {
    assert.equal(access.projectRefusalFor({ kind: KINDS.OPERATOR, reason: null }, OPERATOR, 'create a project'), null);
    for (const a of [
      { kind: KINDS.PROJECT, reason: null },
      { kind: KINDS.MASTER, reason: null },
      { kind: KINDS.UNBOUND, reason: null },
      { kind: KINDS.INVALID, reason: INVALID_REASONS.UNKNOWN_LAUNCH }
    ]) {
      const r = access.projectRefusalFor(a, OPERATOR, 'create a project');
      assert.equal(r.status, 403, a.kind);
      assert.equal(r.code, 'OPERATOR_ONLY', a.kind);
      assert.match(r.message, /^Only the operator can create a project\./, a.kind);
      assert.match(r.message, /no project or Project Master binding/, a.kind);
    }
  });

  it('throws for a need project routes do not have, so a read route cannot be gated through it', () => {
    for (const need of [access.NEEDS.READ, access.NEEDS.WRITE, undefined, 'own_project']) {
      assert.throws(() => access.projectRefusalFor({ kind: KINDS.OPERATOR, reason: null }, need), TypeError, String(need));
    }
  });

  it('leaves the shared-docs refusals exactly as they were', () => {
    const a = { kind: KINDS.UNBOUND, reason: null };
    assert.equal(access.refusalFor(a, access.NEEDS.READ).code, 'SHARED_DOCS_BINDING_REQUIRED');
    assert.equal(access.refusalFor({ kind: KINDS.MASTER, reason: null }, access.NEEDS.WRITE).code, 'SHARED_DOCS_READ_ONLY');
  });
});

describe('resolveAccess against a real store', () => {
  let tmpDir;
  let project;
  let other;
  let bound;
  let group;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-shared-docs-access-'));
    store._setBasePath(tmpDir);
    store.init();
    const launchSequence = require('../lib/launch-sequence');
    const mk = (name) => {
      const dir = path.join(tmpDir, 'projects', name);
      fs.mkdirSync(dir, { recursive: true });
      return store.projects.create({ name, path: dir, engine: 'claude' });
    };
    project = mk('reader');
    other = mk('neighbour');
    group = store.projectGroups.create({ name: 'readers' });
    store.projectGroups.addMember(group.id, project.id);
    store.projectGroups.create({ name: 'neighbours' });

    const engine = store.engines.get('claude');
    const launchId = launchSequence.mintLaunchId();
    const snapshot = launchSequence.buildSnapshot({
      launchId, project, engineProfile: engine,
      applicability: { applicable: false, reason: 'test' }, rendered: null, rules: []
    });
    const session = store.sessions.start({ projectId: project.id, engineId: 'claude', launchSequence: snapshot });
    bound = { launchId, session };
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('binds a live launch to its project and exactly that project\'s groups', () => {
    const a = access.resolveAccess(req({
      'x-tangleclaw-launch-id': bound.launchId, 'x-tangleclaw-project-id': String(project.id)
    }));
    assert.equal(a.kind, KINDS.PROJECT);
    assert.equal(a.projectId, project.id);
    assert.deepEqual(a.groupIds, [group.id]);
  });

  it('refuses the same launch id claimed for another project', () => {
    const a = access.resolveAccess(req({
      'x-tangleclaw-launch-id': bound.launchId, 'x-tangleclaw-project-id': String(other.id)
    }));
    assert.equal(a.reason, INVALID_REASONS.PROJECT_MISMATCH);
  });

  it('wires canChangeProject\'s default deps to the live store and fleet-provisioner (#3335)', () => {
    // No 3rd arg: exercises DEFAULT_CHANGE_DEPS itself. `project` is a real, non-fleet-coordinator
    // project, so the real lib/fleet-provisioner.js#verifyCoordinatorAuthority throws
    // NOT_FLEET_COORDINATOR and the sibling grant correctly denies, preserving the pre-#3335
    // own-project-only restriction end to end.
    const a = access.resolveAccess(req({
      'x-tangleclaw-launch-id': bound.launchId, 'x-tangleclaw-project-id': String(project.id)
    }));
    assert.equal(access.canChangeProject(a, other.id), false);
  });

  it('by default asks lib/master for the live Master\'s id, after the store says the id is no project\'s', () => {
    // Patched on the module object the lazy require returns, so this never
    // reads the Master session actually running on the test host.
    const master = require('../lib/master');
    const real = master.liveMasterLaunchId;
    master.liveMasterLaunchId = () => ({ launchId: 'master-live', answered: true, cause: null });
    try {
      assert.equal(access.resolveAccess(req({ 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': 'master-live' })).kind, KINDS.MASTER);
      const promoted = access.resolveAccess(req({
        'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': bound.launchId, 'x-tangleclaw-project-id': String(project.id)
      }));
      assert.equal(promoted.kind, KINDS.PROJECT, 'a real project launch id stays that project\'s');
    } finally {
      master.liveMasterLaunchId = real;
    }
  });

  it('stops honouring the launch once its session is wrapped', () => {
    store.sessions.wrap(bound.session.id, 'done');
    const a = access.resolveAccess(req({
      'x-tangleclaw-launch-id': bound.launchId, 'x-tangleclaw-project-id': String(project.id)
    }));
    assert.equal(a.reason, INVALID_REASONS.SESSION_NOT_ACTIVE);
  });
});

describe('resolveBinding — what the launch binding is worth, whoever else the request is (#2233)', () => {
  it('answers for the binding even when the request is also the operator', () => {
    const signedIn = { tcSession: { username: 'op' } };
    assert.equal(access.resolveAccess(req({ 'x-tangleclaw-launch-id': 'wrapped-8', 'x-tangleclaw-project-id': '8' }, signedIn), fakeDeps()).kind,
      KINDS.OPERATOR, 'the access answer stops at the operator');
    const b = access.resolveBinding(req({ 'x-tangleclaw-launch-id': 'wrapped-8', 'x-tangleclaw-project-id': '8' }, signedIn), fakeDeps());
    assert.equal(b.kind, KINDS.INVALID);
    assert.equal(b.reason, INVALID_REASONS.SESSION_NOT_ACTIVE);
  });

  it('never answers operator: a request with no launch id is unbound, signed in or not', () => {
    for (const extra of [{ tcSession: { username: 'op' } }, { tcGateActive: false }, {}]) {
      const b = access.resolveBinding(req({ 'sec-fetch-site': 'same-origin' }, extra), fakeDeps());
      assert.equal(b.kind, KINDS.UNBOUND);
    }
  });

  it('gives the same answer resolveAccess gives a caller who is not the operator', () => {
    const cases = [
      BOUND_7,
      { 'x-tangleclaw-launch-id': 'live-7' },
      { 'x-tangleclaw-launch-id': 'live-7', 'x-tangleclaw-project-id': '8' },
      { 'x-tangleclaw-launch-id': 'nobody', 'x-tangleclaw-project-id': '7' },
      { 'x-tangleclaw-launch-id': 'wrapped-8', 'x-tangleclaw-project-id': '8' },
      { 'x-tangleclaw-launch-id': 'master-live', 'x-tangleclaw-role': 'master' },
      { 'x-tangleclaw-launch-id': 'master-old', 'x-tangleclaw-role': 'master' },
      {}
    ];
    for (const headers of cases) {
      assert.deepEqual(access.resolveBinding(req(headers), fakeDeps()), access.resolveAccess(req(headers), fakeDeps()), JSON.stringify(headers));
    }
  });
});

describe('parseAuthorityGeneration (#3697) — the x-tangleclaw-authority-generation header', () => {
  it('parses a well-formed non-negative integer string', () => {
    assert.equal(access.parseAuthorityGeneration({ headers: { [access.AUTHORITY_GENERATION_HEADER]: '0' } }), 0);
    assert.equal(access.parseAuthorityGeneration({ headers: { [access.AUTHORITY_GENERATION_HEADER]: '7' } }), 7);
  });

  it('returns undefined — not 0 — when the header is absent, so callers never silently compare against a wrong default', () => {
    assert.equal(access.parseAuthorityGeneration({ headers: {} }), undefined);
    assert.equal(access.parseAuthorityGeneration({}), undefined);
    assert.equal(access.parseAuthorityGeneration(null), undefined);
  });

  it('refuses to parse a malformed value rather than coercing it', () => {
    for (const raw of ['', '  ', 'seven', '-1', '1.5', '7e3', '07x']) {
      assert.equal(access.parseAuthorityGeneration({ headers: { [access.AUTHORITY_GENERATION_HEADER]: raw } }), undefined, `raw: ${JSON.stringify(raw)}`);
    }
  });
});
