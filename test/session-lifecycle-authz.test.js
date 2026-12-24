'use strict';

/**
 * #2129: session-lifecycle mutation routes (launch, kill, the four `/wrap*`
 * routes) must independently enforce WHO may do WHAT, rather than relying on
 * the generic launch-binding floor (`judge()`, already proven elsewhere) plus
 * caller self-restraint. This file tests the NEW narrower rule
 * `_requireSessionLifecycleCaller` adds on top of that floor: launch/kill are
 * operator-or-Master-only (never a project's own session, even its own), a
 * wrap is the operator, the Master, or the project's own CURRENT session
 * acting on ITSELF (never another project's), and the Master additionally
 * passes through its own lifecycle-authority gate (#2132/#966).
 *
 * @module test/session-lifecycle-authz
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const master = require('../lib/master');
const masterAuthority = require('../lib/master-authority');
const advisor = require('../lib/advisor');
const { createServer } = require('../server');
const { operatorHeaders, bindProject } = require('./_shared-docs-callers');
require('./_tmux-guard').installTmuxGuard();

function request(server, method, urlPath, body, callerHeaders = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const bodyStr = body !== undefined ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...callerHeaders };
    if (bodyStr !== null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
    const req = http.request({ hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

function operatorRequest(server, method, urlPath, body) {
  return request(server, method, urlPath, body, operatorHeaders(server));
}

/**
 * Headers that make a request the live Project Master, by stubbing
 * `master.liveMasterLaunchId` to answer the given id — the same pattern
 * `test/api-sessions.test.js` already uses for this.
 * @param {string} launchId
 * @returns {Record<string, string>}
 */
function masterHeaders(launchId) {
  return { 'x-tangleclaw-role': 'master', 'x-tangleclaw-launch-id': launchId };
}

describe('session-lifecycle caller-identity enforcement (#2129)', () => {
  let tmpDir;
  let server;
  let projectA;
  let projectB;
  const realLiveMasterLaunchId = master.liveMasterLaunchId;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-session-authz-'));
    store._setBasePath(tmpDir);
    store.init();

    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);

    for (const name of ['authz-a', 'authz-b']) {
      const dir = path.join(projectsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      store.projects.create({ name, path: dir, engine: 'claude' });
    }
    projectA = store.projects.getByName('authz-a');
    projectB = store.projects.getByName('authz-b');

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    master.liveMasterLaunchId = realLiveMasterLaunchId;
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  require('./_tmux-guard').standInForTmux(); // an admitted request here runs the real launch (#4008)

  beforeEach(() => {
    master.liveMasterLaunchId = realLiveMasterLaunchId;
    const config = store.config.load();
    delete config.master;
    store.config.save(config);
  });

  describe('launch (POST /api/sessions/:project) — operator or Master only', () => {
    // Whatever the launch mechanics themselves decide (they need a real
    // engine binary, absent on a CI runner that has no `claude` installed —
    // 400 ENGINE_NOT_AVAILABLE is a legitimate, environment-dependent
    // outcome, not a caller-identity refusal) — the point of these two
    // tests is only that _requireSessionLifecycleCaller let the request
    // THROUGH. It must never read as the project-only or binding refusals
    // that gate this same route for other callers.
    function assertNotCallerIdentityRefusal(res) {
      assert.notEqual(res.status, 403, JSON.stringify(res.body));
      assert.notEqual(res.body && res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      assert.notEqual(res.body && res.body.code, 'LAUNCH_BINDING_REQUIRED');
      assert.notEqual(res.body && res.body.code, 'LAUNCH_BINDING_INVALID');
    }

    it('the operator may launch', async () => {
      const res = await operatorRequest(server, 'POST', '/api/sessions/authz-a', {});
      assertNotCallerIdentityRefusal(res);
      if (res.status === 201) await operatorRequest(server, 'DELETE', '/api/sessions/authz-a', {});
    });

    it('the Master, with lifecycle authority granted, may launch', async () => {
      master.liveMasterLaunchId = () => ({ launchId: 'm-launch-1', answered: true, cause: null });
      const config = store.config.load();
      config.master = { apiTokenEnabled: true };
      masterAuthority.ensureApiTokenWhenEnabled(config);
      masterAuthority.applyOperatorAuthorityChange(config, { accessLevel: 'write', actor: 'test-operator' });
      store.config.save(config);

      const res = await request(server, 'POST', '/api/sessions/authz-a', {},
        { ...masterHeaders('m-launch-1'), Authorization: `Bearer ${config.master.apiToken}` });
      assertNotCallerIdentityRefusal(res);
      if (res.status === 201) await operatorRequest(server, 'DELETE', '/api/sessions/authz-a', {});
    });

    it('the Master is refused while its lifecycle authority is read-only (403 AUTHORITY_READ_ONLY)', async () => {
      master.liveMasterLaunchId = () => ({ launchId: 'm-launch-2', answered: true, cause: null });
      const config = store.config.load();
      config.master = { apiTokenEnabled: true };
      masterAuthority.ensureApiTokenWhenEnabled(config);
      store.config.save(config);

      const res = await request(server, 'POST', '/api/sessions/authz-a', {},
        { ...masterHeaders('m-launch-2'), Authorization: `Bearer ${config.master.apiToken}` });
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'AUTHORITY_READ_ONLY');
    });

    it('the Master is refused with a wrong token (401 INVALID_MASTER_API_TOKEN)', async () => {
      master.liveMasterLaunchId = () => ({ launchId: 'm-launch-3', answered: true, cause: null });
      const config = store.config.load();
      config.master = { apiTokenEnabled: true };
      masterAuthority.ensureApiTokenWhenEnabled(config);
      masterAuthority.applyOperatorAuthorityChange(config, { accessLevel: 'write', actor: 'test-operator' });
      store.config.save(config);

      const res = await request(server, 'POST', '/api/sessions/authz-a', {},
        { ...masterHeaders('m-launch-3'), Authorization: 'Bearer not-the-real-token' });
      assert.equal(res.status, 401);
      assert.equal(res.body.code, 'INVALID_MASTER_API_TOKEN');
    });

    it('a project\'s own current session may NOT launch itself (403 SESSION_LIFECYCLE_FORBIDDEN) — the gap #2129 closes', async () => {
      const bound = bindProject(projectA);
      const res = await request(server, 'POST', '/api/sessions/authz-a', {}, bound.headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      store.sessions.kill(bound.sessionId, 'test cleanup');
    });

    it('an unbound (headerless) caller is refused before reaching this check (403 LAUNCH_BINDING_REQUIRED)', async () => {
      const res = await request(server, 'POST', '/api/sessions/authz-a', {});
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'LAUNCH_BINDING_REQUIRED');
    });
  });

  describe('kill (DELETE /api/sessions/:project) — operator or Master only', () => {
    it('a project\'s own current session may NOT kill itself (403 SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      // No real launch needed: `bindProject` already creates a genuinely
      // ACTIVE session row directly in the store — exactly what
      // `_requireSessionLifecycleCaller`'s project branch checks — without
      // depending on a real engine binary to start a pane.
      const bound = bindProject(projectA);
      const res = await request(server, 'DELETE', '/api/sessions/authz-a', {}, bound.headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      store.sessions.kill(bound.sessionId, 'test cleanup');
    });

    it('the operator may kill', async () => {
      // Whatever killSession itself decides (404 "no active session" is a
      // legitimate, real answer when nothing was actually launched — this
      // environment may have no real engine binary to launch one with) —
      // the point is only that the operator was never refused as a
      // caller-identity mismatch.
      const res = await operatorRequest(server, 'DELETE', '/api/sessions/authz-a', {});
      assert.notEqual(res.status, 403, JSON.stringify(res.body));
      assert.notEqual(res.body && res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
    });
  });

  describe('wrap (POST /api/sessions/:project/wrap and siblings) — operator, Master, or the project\'s OWN current session', () => {
    it('the project\'s own current session may start a wrap on itself', async () => {
      const bound = bindProject(projectA);
      const res = await request(server, 'POST', '/api/sessions/authz-a/wrap', {}, bound.headers);
      // Whatever the wrap pipeline itself decides (it may 409 on a password/
      // config precondition) — the point is it is NOT refused as a caller-
      // identity mismatch; it must never read SESSION_LIFECYCLE_FORBIDDEN or
      // the generic launch-binding codes.
      assert.notEqual(res.body && res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      assert.notEqual(res.status, 403);
      store.sessions.kill(bound.sessionId, 'test cleanup');
    });

    it('a project\'s own current session may NOT wrap a DIFFERENT project (403 SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      const boundA = bindProject(projectA);
      const res = await request(server, 'POST', '/api/sessions/authz-b/wrap', {}, boundA.headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      store.sessions.kill(boundA.sessionId, 'test cleanup');
    });

    it('a stale project claim (the launch exists but is not the project\'s CURRENT session) is refused as LAUNCH_BINDING_INVALID', async () => {
      const first = bindProject(projectA);
      const second = bindProject(projectA); // supersedes `first` as the current session
      const res = await request(server, 'POST', '/api/sessions/authz-a/wrap', {}, first.headers);
      assert.equal(res.status, 403);
      assert.equal(res.body.code, 'LAUNCH_BINDING_INVALID');
      store.sessions.kill(first.sessionId, 'test cleanup');
      store.sessions.kill(second.sessionId, 'test cleanup');
    });
  });

  describe('delegated lifecycle authority (#2824): a Fleet Coordinator/ProjectManager session named in a target\'s own open assignment', () => {
    /**
     * Grant `delegate`'s project lifecycle authority over `target` through a
     * real open control assignment, as the operator — the same mechanism
     * `lib/session-finalize.js`'s DELEGATED mode already honors. Each test
     * closes what it opens (`closeAssignment`): a project may hold only one
     * open assignment at a time, and these tests share `projectA`/`projectB`.
     * @param {object} target - Project row the assignment governs
     * @param {string[]} lifecycle - `authority.lifecycle`, as `project:<id>` strings
     * @returns {Promise<string>} Assignment id
     */
    async function grantLifecycleAuthority(target, lifecycle) {
      const res = await operatorRequest(server, 'POST', '/api/control/assignments', {
        projectId: target.id, requestId: crypto.randomUUID(), issueRef: '#2824', authority: { lifecycle }
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.assignment.assignmentId;
    }

    /**
     * Close an assignment opened by {@link grantLifecycleAuthority}, directly
     * at the store layer. The real `/close` route needs a genuinely
     * signed-in operator (`signedInOperator`), which this bare test server
     * (no login configured) cannot produce — this is test-fixture cleanup
     * between cases sharing `projectA`/`projectB`, not something under test,
     * the same way the "unreadable matrix" case below stubs the store
     * directly rather than going through HTTP.
     * @param {string} assignmentId
     * @returns {void}
     */
    function closeAssignment(assignmentId) {
      const row = store.control.getAssignment(assignmentId);
      store.control.setAssignmentState(assignmentId, { state: 'closed', state_generation: row.state_generation + 1 });
    }

    it('a delegated coordinator may launch a member lane it does not own (never SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      const pmBound = bindProject(projectA);
      const assignmentId = await grantLifecycleAuthority(projectB, [`project:${projectA.id}`]);
      try {
        // #3716 Round 2: a delegated launch requires {continuityMode: "continue"}
        // exactly -- an empty body is now correctly refused on its own terms
        // (DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY), which is a DIFFERENT thing
        // than the caller-identity refusal this test exists to rule out.
        const res = await request(server, 'POST', '/api/sessions/authz-b', { continuityMode: 'continue' }, pmBound.headers);
        assert.notEqual(res.status, 403, JSON.stringify(res.body));
        assert.notEqual(res.body && res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
        if (res.status === 201) await operatorRequest(server, 'DELETE', '/api/sessions/authz-b', {});
      } finally {
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        await closeAssignment(assignmentId);
      }
    });

    it('a delegated coordinator may NEVER kill a member lane it does not own, even with lifecycle authority (PRR-B I-Gate Round 1 Finding 1)', async () => {
      const pmBound = bindProject(projectA);
      const targetBound = bindProject(projectB);
      const assignmentId = await grantLifecycleAuthority(projectB, [`project:${projectA.id}`]);
      try {
        const res = await request(server, 'DELETE', '/api/sessions/authz-b', {}, pmBound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
        assert.equal(store.sessions.get(targetBound.sessionId).status, 'active', 'the target session was never touched');
      } finally {
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
        await closeAssignment(assignmentId);
      }
    });

    it('a delegated coordinator may wrap a member lane it does not own (never SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      const pmBound = bindProject(projectA);
      const targetBound = bindProject(projectB);
      const assignmentId = await grantLifecycleAuthority(projectB, [`project:${projectA.id}`]);
      try {
        const res = await request(server, 'POST', '/api/sessions/authz-b/wrap', {}, pmBound.headers);
        assert.notEqual(res.status, 403, JSON.stringify(res.body));
        assert.notEqual(res.body && res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      } finally {
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
        await closeAssignment(assignmentId);
      }
    });

    it('an assignment naming a DIFFERENT project still refuses the actual caller (403 SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      // projectA's assignment over authz-b names some other principal, not
      // projectA itself: the grant must be read exactly, never "any open
      // assignment on the target admits any coordinator".
      const pmBound = bindProject(projectA);
      const assignmentId = await grantLifecycleAuthority(projectB, ['project:999999']);
      try {
        const res = await request(server, 'POST', '/api/sessions/authz-b/wrap', {}, pmBound.headers);
        assert.equal(res.status, 403);
        assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      } finally {
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        await closeAssignment(assignmentId);
      }
    });

    it('the control layer itself refuses a project lifecycle authority over its own assignment — belt-and-suspenders with `allowOwnProject`', async () => {
      const res = await operatorRequest(server, 'POST', '/api/control/assignments', {
        projectId: projectA.id, requestId: crypto.randomUUID(), issueRef: '#2824',
        authority: { lifecycle: [`project:${projectA.id}`] }
      });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.code, 'CONTROL_MALFORMED');
    });

    it('an unreadable target authority matrix answers 503 CONTROL_STATE_UNAVAILABLE, not a caller-blaming refusal', async () => {
      const pmBound = bindProject(projectA);
      const targetBound = bindProject(projectB);
      const assignmentId = await grantLifecycleAuthority(projectB, [`project:${projectA.id}`]);
      const origGetOpen = store.control.getOpenForProject;
      store.control.getOpenForProject = (projectId) => {
        const row = origGetOpen.call(store.control, projectId);
        return row ? { ...row, authority_json: '{not json' } : row;
      };
      try {
        const res = await request(server, 'POST', '/api/sessions/authz-b/wrap', {}, pmBound.headers);
        assert.equal(res.status, 503, JSON.stringify(res.body));
        assert.equal(res.body.code, 'CONTROL_STATE_UNAVAILABLE');
      } finally {
        store.control.getOpenForProject = origGetOpen;
        store.sessions.kill(pmBound.sessionId, 'test cleanup');
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
        await closeAssignment(assignmentId);
      }
    });
  });

  /**
   * A disposable project for a hierarchy/fleet fixture, outside `projectA`/
   * `projectB`'s own shared-state reuse — these tests need specific NAMES
   * (`<Prefix>-PM`, `<Prefix>-member`) the shared fixtures don't carry.
   * @param {string} name
   * @param {string} [engine='claude']
   * @returns {object} Project row
   */
  function newProject(name, engine = 'claude') {
    return store.projects.create({ name, path: fs.mkdtempSync(path.join(tmpDir, 'tc-3716-')), engine });
  }

  function assertNotCallerIdentityRefusal(res) {
    assert.notEqual(res.status, 403, JSON.stringify(res.body));
    assert.notEqual(res.body && res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
  }

  describe('#1578 session-hierarchy "launch" delegation (#3716, Architect Gate 0 condition 1)', () => {
    const sessionHierarchy = require('../lib/session-hierarchy');

    it('a configured superior with "launch" delegated may launch its subordinate (never SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      const superior = newProject(`hier-sup-${Math.random().toString(36).slice(2)}`);
      const subordinate = newProject(`hier-sub-${Math.random().toString(36).slice(2)}`);
      sessionHierarchy.setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      const bound = bindProject(superior);
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assertNotCallerIdentityRefusal(res);
        if (res.status === 201) await operatorRequest(server, 'DELETE', `/api/sessions/${subordinate.name}`, {});
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('"wrap" delegated alone never implies "launch" — a superior with only "wrap" is refused launching (403 SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      const superior = newProject(`hier-sup-${Math.random().toString(36).slice(2)}`);
      const subordinate = newProject(`hier-sub-${Math.random().toString(36).slice(2)}`);
      sessionHierarchy.setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['wrap'] });
      const bound = bindProject(superior);
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, {}, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('admission is ONLY the exact configured superior — a caller the subordinate does not name is refused even if it holds hierarchy authority elsewhere', async () => {
      const superior = newProject(`hier-sup-${Math.random().toString(36).slice(2)}`);
      const impostor = newProject(`hier-imp-${Math.random().toString(36).slice(2)}`);
      const subordinate = newProject(`hier-sub-${Math.random().toString(36).slice(2)}`);
      sessionHierarchy.setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      const bound = bindProject(impostor);
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, {}, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });
  });

  describe('verified Fleet Coordinator launch admission (#3507/#2937, #3716)', () => {
    function makeCoordinator(project) {
      const config = store.projectConfig.load(project.path);
      store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
      store.coordinatorRoles.grant({
        roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
      });
    }

    it('a verified Fleet Coordinator may launch a member lane inside its own fleet namespace', async () => {
      const prefix = `Fleet3716-${Math.random().toString(36).slice(2, 8)}`;
      const pm = newProject(`${prefix}-PM`);
      makeCoordinator(pm);
      const member = newProject(`${prefix}-member`);
      const bound = bindProject(pm);
      try {
        const res = await request(server, 'POST', `/api/sessions/${member.name}`, { continuityMode: 'continue' }, bound.headers);
        assertNotCallerIdentityRefusal(res);
        if (res.status === 201) await operatorRequest(server, 'DELETE', `/api/sessions/${member.name}`, {});
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('a verified Fleet Coordinator is refused launching a project OUTSIDE its own namespace (403 SESSION_LIFECYCLE_FORBIDDEN)', async () => {
      const prefix = `Fleet3716-${Math.random().toString(36).slice(2, 8)}`;
      const pm = newProject(`${prefix}-PM`);
      makeCoordinator(pm);
      const outsider = newProject(`NotInFleet-${Math.random().toString(36).slice(2, 8)}`);
      const bound = bindProject(pm);
      try {
        const res = await request(server, 'POST', `/api/sessions/${outsider.name}`, {}, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('a caller with no Fleet Coordinator role at all is refused launching another project (403)', async () => {
      const caller = newProject(`NoCoord-${Math.random().toString(36).slice(2, 8)}`);
      const target = newProject(`NoCoordTarget-${Math.random().toString(36).slice(2, 8)}`);
      const bound = bindProject(caller);
      try {
        const res = await request(server, 'POST', `/api/sessions/${target.name}`, {}, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'SESSION_LIFECYCLE_FORBIDDEN');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });
  });

  describe('GET /api/sessions/:project/launch-check — read-only (#3716, Architect Gate 0 condition 3)', () => {
    it('the operator is always authorized', async () => {
      const res = await operatorRequest(server, 'GET', '/api/sessions/authz-a/launch-check');
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.authorized, true);
      assert.equal(res.body.basis, 'operator');
    });

    it('a caller with no authority over the target reports authorized:false and basis:null, never a 403 (it is a successful read)', async () => {
      const caller = newProject(`CheckNone-${Math.random().toString(36).slice(2, 8)}`);
      const target = newProject(`CheckTarget-${Math.random().toString(36).slice(2, 8)}`);
      const bound = bindProject(caller);
      try {
        const res = await request(server, 'GET', `/api/sessions/${target.name}/launch-check`, undefined, bound.headers);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.authorized, false);
        assert.equal(res.body.basis, null);
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('a project checking ITSELF is never authorized (matches allowOwnProject: false on the real launch route)', async () => {
      const bound = bindProject(projectA);
      try {
        const res = await request(server, 'GET', '/api/sessions/authz-a/launch-check', undefined, bound.headers);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.authorized, false);
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('reports ready:false with a reason when the target already has an active session, independent of authorization', async () => {
      const targetBound = bindProject(projectB);
      try {
        const res = await operatorRequest(server, 'GET', '/api/sessions/authz-b/launch-check');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.authorized, true, 'the operator is authorized...');
        assert.equal(res.body.ready, false, '...but not ready, because authz-b already has a live session');
        assert.match(res.body.readyReason, /already has an active session/);
      } finally {
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
    });

    it('the Advisor is refused outright, same as the mutating launch route', async () => {
      // `isAdvisorRequest` proves itself against a real tmux Advisor pane
      // (the role header alone is not load-bearing, per #2819) -- stubbed
      // here the same way test/advisor.test.js itself stubs it to exercise
      // a caller downstream of the real check.
      const original = advisor.isAdvisorRequest;
      advisor.isAdvisorRequest = () => true;
      const bound = bindProject(projectA);
      try {
        const res = await request(server, 'GET', '/api/sessions/authz-a/launch-check', undefined, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'ADVISOR_SCOPE_VIOLATION');
      } finally {
        advisor.isAdvisorRequest = original;
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('an unbound (headerless) caller is refused, never silently answered', async () => {
      const res = await request(server, 'GET', '/api/sessions/authz-a/launch-check');
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.code, 'LAUNCH_BINDING_REQUIRED');
    });

    it('a 404 for a project that does not exist', async () => {
      const res = await operatorRequest(server, 'GET', '/api/sessions/does-not-exist-3716/launch-check');
      assert.equal(res.status, 404);
    });

    it('agrees with the real mutating launch route: whatever the check calls authorized, an actual launch attempt is never refused as a caller-identity problem (the ONE evaluator property)', async () => {
      const sessionHierarchy = require('../lib/session-hierarchy');
      const superior = newProject(`agree-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`agree-sub-${Math.random().toString(36).slice(2, 8)}`);
      sessionHierarchy.setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      const bound = bindProject(superior);
      try {
        const checkRes = await request(server, 'GET', `/api/sessions/${subordinate.name}/launch-check`, undefined, bound.headers);
        assert.equal(checkRes.status, 200, JSON.stringify(checkRes.body));
        assert.equal(checkRes.body.authorized, true);
        assert.equal(checkRes.body.basis, 'session-hierarchy');

        const launchRes = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assertNotCallerIdentityRefusal(launchRes);
        if (launchRes.status === 201) await operatorRequest(server, 'DELETE', `/api/sessions/${subordinate.name}`, {});
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });
  });

  describe('single-flight launch admission — concurrent/ambiguous retries never create two replacements (#3716, Architect Gate 0 condition 5)', () => {
    it('two concurrent launch requests for the same project: exactly one is admitted, the other refused as already-active, never two sessions', async () => {
      const target = newProject(`Dup3716-${Math.random().toString(36).slice(2, 8)}`);
      const [first, second] = await Promise.all([
        operatorRequest(server, 'POST', `/api/sessions/${target.name}`, {}),
        operatorRequest(server, 'POST', `/api/sessions/${target.name}`, {})
      ]);
      const statuses = [first.status, second.status].sort();
      // Node's run-to-completion semantics make `launchSession` itself
      // race-free for two requests arriving in the SAME process (confirmed
      // by reading lib/sessions.js#launchSession: no `await` exists between
      // its own `getActive` check and creating the session row) -- this
      // proves the observable outcome, not just the mechanism. Either both
      // could legitimately fail for an environment reason (no `claude`
      // binary here), but they can never BOTH read as "succeeded" or
      // disagree in a way that implies two sessions got created.
      assert.ok(
        (statuses[0] === 201 && statuses[1] === 409)
        || (statuses[0] === statuses[1] && statuses[0] !== 201),
        `expected exactly one 201 and one 409 (or both failed identically for an environment reason), got ${JSON.stringify(statuses)}`
      );
      const active = store.sessions.getActive(target.id);
      if (active) {
        store.sessions.kill(active.id, 'test cleanup');
        if (first.status === 201 || second.status === 201) await operatorRequest(server, 'DELETE', `/api/sessions/${target.name}`, {});
      }
    });
  });

  describe('--continue sends ONLY continuityMode — saved project settings, no override (#3716, Architect Gate 0 condition 5)', () => {
    it('a launch with only {continuityMode: "continue"} inherits the project\'s own saved engine, never a default or a guessed override', async () => {
      const target = newProject(`Continue3716-${Math.random().toString(36).slice(2, 8)}`);
      const res = await operatorRequest(server, 'POST', `/api/sessions/${target.name}`, { continuityMode: 'continue' });
      assertNotCallerIdentityRefusal(res);
      if (res.status === 201) {
        assert.equal(res.body.engine, target.engineId, 'the saved engine was used, not an override');
        await operatorRequest(server, 'DELETE', `/api/sessions/${target.name}`, {});
      }
    });
  });

  // #3716 Round 2 (PRR-A BLOCKING 1, PRR-B BLOCKING 1): the coordinator
  // epoch gate (lib/coordinator-rotation.js, 'launch' now in GATED_ACTIONS)
  // applies to delegated launch admission -- a Fleet Coordinator/hierarchy/
  // #2824 caller whose OWN project has rotated binds to the exact
  // replacement thread, same as `wrap`/`session-command` already require.
  describe('coordinator epoch gate applies to delegated launch admission (#3716 Round 2, Gate 0 condition 4)', () => {
    function makeCoordinator(project) {
      const config = store.projectConfig.load(project.path);
      store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
      store.coordinatorRoles.grant({
        roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
      });
    }

    /**
     * Bind `pmProject`'s OWN rotation to `replacementThreadId`, active, so the
     * epoch gate judges every coordinator-authority mutation `pmProject`
     * makes against it -- the same mechanism `test/api-coordinator-rotation.test.js`'s
     * fixture builds, reused here specifically WITH a delegated-launch caller.
     * @param {object} pmProject
     * @param {string} replacementThreadId
     * @returns {string} The bound launch id this project's active session must present.
     */
    function bindRotation(pmProject, replacementThreadId, state = 'active') {
      const launchId = `rot-launch-${pmProject.id}`;
      const priorActive = store.sessions.getActive(pmProject.id);
      if (priorActive) store.sessions.kill(priorActive.id, 'rebinding for rotation fixture');
      const sess = store.sessions.start({
        projectId: pmProject.id, engineId: 'claude', tmuxSession: `tc-rot-${pmProject.id}`, primePrompt: '',
        launchSequence: { launchId, pageBudget: 10000, applicability: 'not-applicable', notApplicableReason: 'test', preflight: {}, sourceManifest: {}, steps: [] }
      });
      const now = new Date().toISOString();
      const rotation = store.coordinatorRotations.insert({
        rotationId: `rot_${pmProject.id}`, attemptKey: `rot-attempt-${pmProject.id}`, projectId: pmProject.id, sessionId: sess.id,
        launchId, engineId: 'claude', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'prior-thread',
        checkpointSchema: 1, checkpointDigest: 'd'.repeat(64), checkpoint: { exchanges: [] }, inboxIds: [], roleId: 'role_x', authorityVersion: 1,
        checkout: {}, github: [], now
      });
      const updated = state === 'fenced' ? { written: true, rotation }
        : store.coordinatorRotations.updateIf(rotation.rotationId, 'fenced', { state, replacementThreadId }, { now });
      assert.equal(updated.written, true, 'rotation fixture must bind active');
      return { launchId, sessionId: sess.id };
    }

    it('a missing engine-thread header is refused (409 COORDINATOR_EPOCH_MISMATCH), even though project/launch/session are all genuinely current', async () => {
      const prefix = `RotGate3716-${Math.random().toString(36).slice(2, 8)}`;
      const pm = newProject(`${prefix}-PM`);
      makeCoordinator(pm);
      const member = newProject(`${prefix}-member`);
      const { launchId } = bindRotation(pm, 'the-real-bound-thread');
      const headers = { 'x-tangleclaw-project-id': String(pm.id), 'x-tangleclaw-launch-id': launchId }; // no engine-thread at all
      try {
        const res = await request(server, 'POST', `/api/sessions/${member.name}`, { continuityMode: 'continue' }, headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'COORDINATOR_EPOCH_MISMATCH');
      } finally {
        const active = store.sessions.getActive(pm.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('a mismatched (stale/forged) engine-thread header is refused identically (409 COORDINATOR_EPOCH_MISMATCH) -- the gate treats any non-matching thread the same way', async () => {
      const prefix = `RotGate3716-${Math.random().toString(36).slice(2, 8)}`;
      const pm = newProject(`${prefix}-PM`);
      makeCoordinator(pm);
      const member = newProject(`${prefix}-member`);
      const { launchId } = bindRotation(pm, 'the-real-bound-thread');
      const headers = {
        'x-tangleclaw-project-id': String(pm.id), 'x-tangleclaw-launch-id': launchId,
        'x-tangleclaw-engine-thread': 'a-different-thread-entirely'
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${member.name}`, { continuityMode: 'continue' }, headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'COORDINATOR_EPOCH_MISMATCH');
      } finally {
        const active = store.sessions.getActive(pm.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('the exact bound thread is admitted (never COORDINATOR_EPOCH_MISMATCH) -- the gate is not merely fail-closed always', async () => {
      const prefix = `RotGate3716-${Math.random().toString(36).slice(2, 8)}`;
      const pm = newProject(`${prefix}-PM`);
      makeCoordinator(pm);
      const member = newProject(`${prefix}-member`);
      const { launchId } = bindRotation(pm, 'the-real-bound-thread');
      const headers = {
        'x-tangleclaw-project-id': String(pm.id), 'x-tangleclaw-launch-id': launchId,
        'x-tangleclaw-engine-thread': 'the-real-bound-thread'
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${member.name}`, { continuityMode: 'continue' }, headers);
        assert.notEqual(res.body && res.body.code, 'COORDINATOR_EPOCH_MISMATCH', JSON.stringify(res.body));
        if (res.status === 201) await operatorRequest(server, 'DELETE', `/api/sessions/${member.name}`, {});
      } finally {
        const active = store.sessions.getActive(pm.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('the SAME gate applies to the read-only launch-check route', async () => {
      const prefix = `RotGate3716-${Math.random().toString(36).slice(2, 8)}`;
      const pm = newProject(`${prefix}-PM`);
      makeCoordinator(pm);
      const member = newProject(`${prefix}-member`);
      const { launchId } = bindRotation(pm, 'the-real-bound-thread');
      const headers = { 'x-tangleclaw-project-id': String(pm.id), 'x-tangleclaw-launch-id': launchId };
      try {
        const res = await request(server, 'GET', `/api/sessions/${member.name}/launch-check`, undefined, headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'COORDINATOR_EPOCH_MISMATCH');
      } finally {
        const active = store.sessions.getActive(pm.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('a companion without the target thread may check and relaunch an ended target whose epoch is already active (#3725)', async () => {
      const caller = newProject(`CrossEpoch3716-PM-${Math.random().toString(36).slice(2, 8)}`, 'antigravity');
      const target = newProject(`CrossEpoch3716-Arc-${Math.random().toString(36).slice(2, 8)}`);
      require('../lib/session-hierarchy').setConfig(target, { reportsTo: caller.name, delegatedScope: ['launch'] });
      const targetRotation = bindRotation(target, 'target-bound-thread');
      store.sessions.kill(targetRotation.sessionId, 'target wrapped before companion relaunch');
      const callerLaunchId = require('../lib/launch-sequence').mintLaunchId();
      const callerSnapshot = require('../lib/launch-sequence').buildSnapshot({
        launchId: callerLaunchId, project: caller, engineProfile: store.engines.get('antigravity'),
        applicability: { applicable: false, reason: 'test binding' }, rendered: null, rules: []
      });
      const callerSession = store.sessions.start({ projectId: caller.id, engineId: 'antigravity', launchSequence: callerSnapshot });
      const boundCaller = {
        launchId: callerLaunchId,
        sessionId: callerSession.id,
        headers: { 'x-tangleclaw-project-id': String(caller.id), 'x-tangleclaw-launch-id': callerLaunchId }
      };
      // Antigravity supplies no Codex thread id. The caller's own project has
      // no rotation, so its launch binding is sufficient; it must never be
      // compared with the TARGET's bound Codex thread.
      const headers = { ...boundCaller.headers };
      delete headers['x-tangleclaw-engine-thread'];
      try {
        const check = await request(server, 'GET', `/api/sessions/${target.name}/launch-check`, undefined, headers);
        assert.equal(check.status, 200, JSON.stringify(check.body));
        assert.equal(check.body.authorized, true);
        assert.equal(check.body.ready, true);
        const launched = await request(server, 'POST', `/api/sessions/${target.name}`, { continuityMode: 'continue' }, headers);
        assert.notEqual(launched.body && launched.body.code, 'COORDINATOR_EPOCH_MISMATCH', JSON.stringify(launched.body));
        if (launched.status === 201) await operatorRequest(server, 'DELETE', `/api/sessions/${target.name}`, {});
      } finally {
        const activeTarget = store.sessions.getActive(target.id);
        if (activeTarget) store.sessions.kill(activeTarget.id, 'test cleanup');
        store.sessions.kill(boundCaller.sessionId, 'test cleanup');
      }
    });

    for (const state of ['fenced', 'rebinding', 'reconciling']) {
      it(`blocks delegated, operator, and Master launch surfaces while the target rotation is ${state} (#3725)`, async () => {
        const caller = newProject(`CrossFence3716-PM-${state}-${Math.random().toString(36).slice(2, 8)}`, 'antigravity');
        const target = newProject(`CrossFence3716-Arc-${state}-${Math.random().toString(36).slice(2, 8)}`);
        require('../lib/session-hierarchy').setConfig(target, { reportsTo: caller.name, delegatedScope: ['launch'] });
        const targetRotation = bindRotation(target, 'target-unsettled-thread', state);
        store.sessions.kill(targetRotation.sessionId, 'prove the rotation fence, not active-session readiness, refuses launch');
        const boundCaller = bindProject(caller);
        const masterLaunchId = `master-unsettled-${state}`;
        master.liveMasterLaunchId = () => ({ launchId: masterLaunchId, answered: true, cause: null });
        const config = store.config.load();
        config.master = { apiTokenEnabled: true };
        masterAuthority.ensureApiTokenWhenEnabled(config);
        masterAuthority.applyOperatorAuthorityChange(config, { accessLevel: 'write', actor: 'test-operator' });
        store.config.save(config);
        const authorities = [
          ['delegated project', boundCaller.headers],
          ['operator', operatorHeaders(server)],
          ['Master', { ...masterHeaders(masterLaunchId), Authorization: `Bearer ${config.master.apiToken}` }]
        ];
        try {
          for (const [authority, headers] of authorities) {
            for (const [method, suffix, body] of [
              ['GET', '/launch-check', undefined],
              ['POST', '', { continuityMode: 'continue' }]
            ]) {
              const res = await request(server, method, `/api/sessions/${target.name}${suffix}`, body, headers);
              assert.equal(res.status, 409, `${authority} ${method} ${state}: ${JSON.stringify(res.body)}`);
              assert.equal(res.body.code, 'COORDINATOR_FENCED');
              assert.equal(res.body.state, state);
            }
          }
        } finally {
          store.sessions.kill(boundCaller.sessionId, 'test cleanup');
        }
      });
    }

    for (const state of ['fenced', 'rebinding', 'reconciling']) {
      for (const authority of ['operator', 'Master']) {
        it(`rechecks the target fence after warmup when the ${authority} target becomes ${state} mid-flight (#3725 R4)`, async () => {
          const target = newProject(`WarmFence3716-${authority}-${state}-${Math.random().toString(36).slice(2, 8)}`);
          const targetRotation = bindRotation(target, 'target-active-at-request-time');
          store.sessions.kill(targetRotation.sessionId, 'leave target free while its settled rotation remains active');

          let headers = operatorHeaders(server);
          if (authority === 'Master') {
            const masterLaunchId = `master-warm-${state}`;
            master.liveMasterLaunchId = () => ({ launchId: masterLaunchId, answered: true, cause: null });
            const config = store.config.load();
            config.master = { apiTokenEnabled: true };
            masterAuthority.ensureApiTokenWhenEnabled(config);
            masterAuthority.applyOperatorAuthorityChange(config, { accessLevel: 'write', actor: 'test-operator' });
            store.config.save(config);
            headers = { ...masterHeaders(masterLaunchId), Authorization: `Bearer ${config.master.apiToken}` };
          }

          const launchWarmup = require('../lib/launch-warmup');
          const originalWarm = launchWarmup.warmForLaunch;
          launchWarmup.warmForLaunch = async () => {
            const moved = store.coordinatorRotations.updateIf(
              `rot_${target.id}`, 'active', { state }, { now: new Date().toISOString() }
            );
            assert.equal(moved.written, true, 'the target must become unsettled during warmup');
          };
          try {
            const res = await request(server, 'POST', `/api/sessions/${target.name}`, {}, headers);
            assert.equal(res.status, 409, JSON.stringify(res.body));
            assert.equal(res.body.code, 'COORDINATOR_FENCED');
            assert.equal(res.body.state, state);
            assert.equal(store.sessions.getActive(target.id), null, 'the post-warmup fence must prevent launch execution');
          } finally {
            launchWarmup.warmForLaunch = originalWarm;
          }
        });
      }
    }
  });

  // #3716 Round 2 (PRR-B BLOCKING 2): the server-side authority boundary, not
  // just CLI syntax, enforces the canonical continuation shape for a
  // DELEGATED caller.
  describe('server-side saved-settings-only enforcement for delegated launch (#3716 Round 2, Gate 0 condition 5a)', () => {
    function setup() {
      const superior = newProject(`SettingsOnly3716-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`SettingsOnly3716-sub-${Math.random().toString(36).slice(2, 8)}`);
      require('../lib/session-hierarchy').setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      return { superior, subordinate, bound: bindProject(superior) };
    }

    for (const [label, body] of [
      ['an engineOverride', { continuityMode: 'continue', engineOverride: 'codex' }],
      ['a model override', { continuityMode: 'continue', model: 'claude-opus-5-5' }],
      ['a launchMode override', { continuityMode: 'continue', launchMode: 'yesAlways' }],
      // #3716 Round 3 (PRR-A/PRR-B): Round 2's denylist omitted `force`,
      // which the WebUI branch consumes to force-clean an existing SSH
      // tunnel -- a real launch side effect beyond "saved settings only".
      // The Round 3 ALLOWLIST catches this and any other key by construction.
      ['a force key', { continuityMode: 'continue', force: true }],
      ['an entirely unrecognized key (allowlist, not a denylist, catches it)', { continuityMode: 'continue', somethingNobodyNamedYet: 1 }],
      ['a non-continue continuityMode', { continuityMode: 'fresh' }],
      ['no continuityMode at all', {}]
    ]) {
      it(`refuses (403 DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY) a delegated launch body carrying ${label}`, async () => {
        const { subordinate, bound } = setup();
        try {
          const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, body, bound.headers);
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(res.body.code, 'DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY');
        } finally {
          store.sessions.kill(bound.sessionId, 'test cleanup');
        }
      });
    }

    it('refuses the identical ?async=true QUERY STRING form too, not just the body key', async () => {
      const { subordinate, bound } = setup();
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}?async=true`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('the operator keeps every existing override on the SAME route -- this restriction never applies outside a delegated caller', async () => {
      const target = newProject(`SettingsOnly3716-op-${Math.random().toString(36).slice(2, 8)}`);
      const res = await operatorRequest(server, 'POST', `/api/sessions/${target.name}`, { continuityMode: 'continue', model: 'claude-opus-5-5' });
      assert.notEqual(res.body && res.body.code, 'DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY', JSON.stringify(res.body));
      if (res.status === 201) await operatorRequest(server, 'DELETE', `/api/sessions/${target.name}`, {});
    });
  });

  // #3716 Round 2 (PRR-B BLOCKING 3): a delegated launch must prove the
  // target's final lifecycle state is actually settled, not merely that no
  // session row is currently active.
  describe('settled final lifecycle state required for delegated launch (#3716 Round 2, Gate 0 condition 5b)', () => {
    function setup() {
      const superior = newProject(`Settled3716-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`Settled3716-sub-${Math.random().toString(36).slice(2, 8)}`);
      require('../lib/session-hierarchy').setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      return { superior, subordinate, bound: bindProject(superior) };
    }

    it('refuses (409 LIFECYCLE_HANDOFF_OPEN) while a governed lifecycle handoff is open for the target, so the generic route can never race the governed replacement', async () => {
      const { subordinate, bound } = setup();
      const lifecycleHandoff = require('../lib/lifecycle-handoff');
      // The real race window: a source session opened the handoff, then
      // ended (terminal confirmation is a LATER step this test never
      // reaches) -- the handoff stays open with no active session, which is
      // exactly the state a generic delegated launch must not be able to
      // fill in behind the governed replacement's back.
      const sourceBound = bindProject(subordinate);
      const h = lifecycleHandoff.createHandoff({
        projectName: subordinate.name, sourceSessionId: sourceBound.sessionId, transitionType: 'wrap', delegatePrincipal: 'operator', checkpoint: {}
      });
      assert.equal(h.ok, true, JSON.stringify(h));
      store.sessions.kill(sourceBound.sessionId, 'source ended before terminal-confirmed');
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'LIFECYCLE_HANDOFF_OPEN');

        const checkRes = await request(server, 'GET', `/api/sessions/${subordinate.name}/launch-check`, undefined, bound.headers);
        assert.equal(checkRes.status, 200, JSON.stringify(checkRes.body));
        assert.equal(checkRes.body.ready, false, 'the check must report the same unreadiness, for any caller');
        assert.match(checkRes.body.readyReason, /open governed lifecycle handoff/);
      } finally {
        lifecycleHandoff.cancelHandoff(h.handoff.handoffId, 'test cleanup');
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('refuses (409 WRAP_RUNNING) while the wrap-run registry shows a wrap in progress for the target', async () => {
      const { subordinate, bound } = setup();
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      const begun = wrapRunRegistry.begin(subordinate.name, 999999, {});
      assert.equal(begun.ok, true, JSON.stringify(begun));
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'WRAP_RUNNING');

        const checkRes = await request(server, 'GET', `/api/sessions/${subordinate.name}/launch-check`, undefined, bound.headers);
        assert.equal(checkRes.body.ready, false);
        assert.match(checkRes.body.readyReason, /wrap is running/);
      } finally {
        wrapRunRegistry.finish(subordinate.name, begun.runId, { ok: true });
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    // #3716 Round 3 (PRR-A BLOCKING 2, PRR-B BLOCKING 1): the FIRST
    // settlement check (above, before `await launchWarmup.warmForLaunch`)
    // necessarily cannot see a handoff that opens DURING that await --
    // this test stubs `warmForLaunch` to open one mid-flight, proving the
    // SECOND, post-warmup check (not just the first) is what actually
    // refuses it.
    it('a handoff opened DURING launchWarmup.warmForLaunch\'s own await is still caught -- the post-warmup revalidation, not just the pre-warmup check', async () => {
      const { subordinate, bound } = setup();
      const launchWarmup = require('../lib/launch-warmup');
      const lifecycleHandoff = require('../lib/lifecycle-handoff');
      const originalWarm = launchWarmup.warmForLaunch;
      let handoffResult = null;
      launchWarmup.warmForLaunch = async (warmProject) => {
        // Simulate the exact race: nothing was open when the route's FIRST
        // check ran (confirmed by the caller's own admission above this
        // stub ever runs), but by the time warmup finishes, a real source
        // session opened a handoff and then ended -- indistinguishable from
        // the real #2073 flow's own "terminal confirmed, no replacement yet".
        const raceBound = bindProject(subordinate);
        handoffResult = lifecycleHandoff.createHandoff({
          projectName: subordinate.name, sourceSessionId: raceBound.sessionId, transitionType: 'wrap',
          delegatePrincipal: 'operator', checkpoint: {}
        });
        store.sessions.kill(raceBound.sessionId, 'race: ended mid-warmup for test');
        return originalWarm(warmProject);
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'LIFECYCLE_HANDOFF_OPEN');
        assert.ok(handoffResult && handoffResult.ok, 'the race fixture itself must have actually opened a handoff, proving this is a real post-check catch, not an accident');
      } finally {
        launchWarmup.warmForLaunch = originalWarm;
        if (handoffResult && handoffResult.ok) lifecycleHandoff.cancelHandoff(handoffResult.handoff.handoffId, 'test cleanup');
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });
  });

  // #3716 Round 6 (Architect R-Gate BLOCKING 1): the pre-warmup checks prove
  // caller identity, central authority, and both coordinator epochs are
  // valid when the request ARRIVES -- but `await launchWarmup.warmForLaunch`
  // is a real window where a grant can be revoked, a caller's own session
  // can end, or a coordinator can rotate. These tests stub `warmForLaunch`
  // to break each one of those facts mid-flight, proving the POST-warmup
  // revalidation (not just the pre-warmup check) is what catches it.
  describe('post-warmup caller authority + dual epoch revalidation (#3716 Round 6, Architect R-Gate BLOCKING 1)', () => {
    function setup() {
      const superior = newProject(`PostWarmup3716-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`PostWarmup3716-sub-${Math.random().toString(36).slice(2, 8)}`);
      require('../lib/session-hierarchy').setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      return { superior, subordinate, bound: bindProject(superior) };
    }

    it('a hierarchy "launch" grant revoked DURING warmForLaunch\'s own await is caught, fails closed (403 DELEGATED_LAUNCH_AUTHORITY_REVOKED), and records a refused receipt', async () => {
      const { superior, subordinate, bound } = setup();
      const launchWarmup = require('../lib/launch-warmup');
      const sessionHierarchy = require('../lib/session-hierarchy');
      const originalWarm = launchWarmup.warmForLaunch;
      launchWarmup.warmForLaunch = async (warmProject) => {
        // The grant was live when the request arrived (confirmed by setup
        // reaching this stub at all) -- revoked here, mid-warmup, exactly
        // the window the pre-warmup check cannot see.
        sessionHierarchy.setConfig(subordinate, { reportsTo: superior.name, delegatedScope: [] });
        return originalWarm(warmProject);
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'DELEGATED_LAUNCH_AUTHORITY_REVOKED');
        const rows = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const refused = rows.find((r) => r.detail && r.detail.outcome === 'refused' && r.detail.code === 'DELEGATED_LAUNCH_AUTHORITY_REVOKED');
        assert.ok(refused, JSON.stringify(rows));
        assert.equal(refused.detail.callerProjectId, superior.id);
      } finally {
        launchWarmup.warmForLaunch = originalWarm;
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('the caller\'s own session ending DURING warmForLaunch\'s own await is caught, fails closed (403 LAUNCH_BINDING_INVALID), and records a refused receipt', async () => {
      const { superior, subordinate, bound } = setup();
      const launchWarmup = require('../lib/launch-warmup');
      const originalWarm = launchWarmup.warmForLaunch;
      launchWarmup.warmForLaunch = async (warmProject) => {
        // The caller's own session was genuinely current when the request
        // arrived -- ended here, mid-warmup, simulating a rotation/relaunch
        // that superseded it before the launch this session started could
        // actually execute.
        store.sessions.kill(bound.sessionId, 'caller session ended mid-warmup for test');
        return originalWarm(warmProject);
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.code, 'LAUNCH_BINDING_INVALID');
        const rows = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const refused = rows.find((r) => r.detail && r.detail.outcome === 'refused' && r.detail.code === 'LAUNCH_BINDING_INVALID');
        assert.ok(refused, JSON.stringify(rows));
        assert.equal(refused.detail.callerProjectId, superior.id);
      } finally {
        launchWarmup.warmForLaunch = originalWarm;
        // Already ended by the stub above; nothing left to kill.
      }
    });

    it('a Fleet Coordinator caller\'s own rotation epoch superseding its bound thread DURING warmForLaunch\'s own await is caught, fails closed (409 COORDINATOR_EPOCH_MISMATCH), and records a refused receipt', async () => {
      const prefix = `PostWarmupRot3716-${Math.random().toString(36).slice(2, 8)}`;
      const pm = newProject(`${prefix}-PM`);
      const config = store.projectConfig.load(pm.path);
      store.projectConfig.save(pm.path, { ...config, fleetCoordinator: true });
      store.coordinatorRoles.grant({ roleId: `role_${pm.id}`, projectId: pm.id, role: 'project-manager', note: null, now: new Date().toISOString() });
      const member = newProject(`${prefix}-member`);
      const launchId = `rot-launch-${pm.id}`;
      const sess = store.sessions.start({
        projectId: pm.id, engineId: 'claude', tmuxSession: `tc-rot-${pm.id}`, primePrompt: '',
        launchSequence: { launchId, pageBudget: 10000, applicability: 'not-applicable', notApplicableReason: 'test', preflight: {}, sourceManifest: {}, steps: [] }
      });
      const now = new Date().toISOString();
      const rotation = store.coordinatorRotations.insert({
        rotationId: `rot_${pm.id}`, attemptKey: `rot-attempt-${pm.id}`, projectId: pm.id, sessionId: sess.id,
        launchId, engineId: 'claude', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'prior-thread',
        checkpointSchema: 1, checkpointDigest: 'd'.repeat(64), checkpoint: { exchanges: [] }, inboxIds: [], roleId: 'role_x', authorityVersion: 1,
        checkout: {}, github: [], now
      });
      const bound1 = store.coordinatorRotations.updateIf(rotation.rotationId, 'fenced', { state: 'active', replacementThreadId: 'thread-at-request-time' }, { now });
      assert.equal(bound1.written, true, 'rotation fixture must bind active');
      const headers = {
        'x-tangleclaw-project-id': String(pm.id), 'x-tangleclaw-launch-id': launchId,
        'x-tangleclaw-engine-thread': 'thread-at-request-time'
      };
      const launchWarmup = require('../lib/launch-warmup');
      const originalWarm = launchWarmup.warmForLaunch;
      launchWarmup.warmForLaunch = async (warmProject) => {
        // The bound thread was genuinely current when the request arrived --
        // superseded here, mid-warmup, by a new rotation generation binding a
        // DIFFERENT thread, exactly what a real coordinator rotation during a
        // pending launch would do.
        store.coordinatorRotations.updateIf(rotation.rotationId, 'active', { replacementThreadId: 'a-newer-superseding-thread' }, { now: new Date().toISOString() });
        return originalWarm(warmProject);
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${member.name}`, { continuityMode: 'continue' }, headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'COORDINATOR_EPOCH_MISMATCH');
        const rows = store.activity.query({ projectId: member.id, eventType: 'session.delegated_launch', limit: 10 });
        const refused = rows.find((r) => r.detail && r.detail.outcome === 'refused' && r.detail.code === 'COORDINATOR_EPOCH_MISMATCH');
        assert.ok(refused, JSON.stringify(rows));
      } finally {
        launchWarmup.warmForLaunch = originalWarm;
        const active = store.sessions.getActive(pm.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });
  });

  // #3716 Round 7 (PRR-B BLOCKING 1): the post-warmup re-evaluation added in
  // Round 6 correctly re-checks that AUTHORITY still exists, but ignored
  // which BASIS it now rests on -- a caller can hold BOTH #2824 delegated-
  // lifecycle and #1578 hierarchy launch authority over the same target at
  // once; if #2824 is revoked mid-warmup while #1578 remains, the
  // re-evaluation correctly still admits (now on `session-hierarchy`), but
  // every receipt from Round 6 kept naming the STALE pre-warmup basis
  // (`delegated-lifecycle`) instead of the one actually current.
  describe('post-warmup basis transition is carried forward into every later receipt (#3716 Round 7, PRR-B BLOCKING 1)', () => {
    async function grantLifecycleAuthority(target, lifecycle) {
      const res = await operatorRequest(server, 'POST', '/api/control/assignments', {
        projectId: target.id, requestId: require('node:crypto').randomUUID(), issueRef: '#2824', authority: { lifecycle }
      });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.assignment.assignmentId;
    }
    function closeAssignment(assignmentId) {
      const row = store.control.getAssignment(assignmentId);
      store.control.setAssignmentState(assignmentId, { state: 'closed', state_generation: row.state_generation + 1 });
    }

    it('revoking the ORIGINAL (#2824) basis mid-warmup while #1578 hierarchy authority independently remains still admits, and the receipt names the LIVE basis ("session-hierarchy"), not the stale one', async () => {
      const superior = newProject(`BasisSwitch3716-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`BasisSwitch3716-sub-${Math.random().toString(36).slice(2, 8)}`);
      // Both bases are live when the request arrives: #2824 (checked FIRST
      // by evaluateDelegatedLaunchAuthority, so this is what admits
      // pre-warmup) AND #1578, independently.
      const assignmentId = await grantLifecycleAuthority(subordinate, [`project:${superior.id}`]);
      require('../lib/session-hierarchy').setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      const bound = bindProject(superior);
      const launchWarmup = require('../lib/launch-warmup');
      const originalWarm = launchWarmup.warmForLaunch;
      launchWarmup.warmForLaunch = async (warmProject) => {
        // #2824 was genuinely live for the pre-warmup check (confirmed by
        // reaching this stub at all) -- revoked here, mid-warmup, leaving
        // ONLY #1578 live for the post-warmup re-evaluation to find.
        closeAssignment(assignmentId);
        return originalWarm(warmProject);
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.notEqual(res.status, 403, JSON.stringify(res.body));
        assert.notEqual(res.body && res.body.code, 'DELEGATED_LAUNCH_AUTHORITY_REVOKED',
          'this must still admit on the surviving #1578 basis, not refuse as if ALL authority were gone');
        const rows = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const last = rows[rows.length - 1];
        assert.ok(last, JSON.stringify(rows));
        assert.equal(last.detail.basis, 'session-hierarchy',
          `the receipt must name the LIVE basis, not the stale pre-warmup one: ${JSON.stringify(last.detail)}`);
      } finally {
        launchWarmup.warmForLaunch = originalWarm;
        const active = store.sessions.getActive(subordinate.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('records the LIVE switched basis when the target also becomes fenced during warmup (#3725 R5)', async () => {
      const superior = newProject(`BasisFence3716-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`BasisFence3716-sub-${Math.random().toString(36).slice(2, 8)}`);
      const assignmentId = await grantLifecycleAuthority(subordinate, [`project:${superior.id}`]);
      require('../lib/session-hierarchy').setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      const bound = bindProject(superior);
      const launchWarmup = require('../lib/launch-warmup');
      const originalWarm = launchWarmup.warmForLaunch;
      launchWarmup.warmForLaunch = async (warmProject) => {
        // The preferred #2824 basis disappears while #1578 survives; after real warmup,
        // begin a target rotation in the same async window so its receipt needs the live basis.
        closeAssignment(assignmentId);
        const warmed = await originalWarm(warmProject);
        const launchId = `basis-fence-${subordinate.id}`;
        const targetSession = store.sessions.start({
          projectId: subordinate.id, engineId: 'claude', tmuxSession: `tc-basis-fence-${subordinate.id}`, primePrompt: '',
          launchSequence: { launchId, pageBudget: 10000, applicability: 'not-applicable', notApplicableReason: 'test', preflight: {}, sourceManifest: {}, steps: [] }
        });
        const now = new Date().toISOString();
        store.coordinatorRotations.insert({
          rotationId: `rot_basis_fence_${subordinate.id}`, attemptKey: `basis-fence-${subordinate.id}`, projectId: subordinate.id,
          sessionId: targetSession.id, launchId, engineId: 'claude', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'prior-thread',
          checkpointSchema: 1, checkpointDigest: 'd'.repeat(64), checkpoint: { exchanges: [] }, inboxIds: [], roleId: 'role_basis_fence', authorityVersion: 1, checkout: {}, github: [], now
        });
        store.sessions.kill(targetSession.id, 'target rotation began during warmup');
        return warmed;
      };
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'COORDINATOR_FENCED');
        const rows = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const refused = rows.find((row) => row.detail && row.detail.outcome === 'refused' && row.detail.code === 'COORDINATOR_FENCED');
        assert.ok(refused, JSON.stringify(rows));
        assert.equal(refused.detail.basis, 'session-hierarchy', `target-fence receipt must name live basis: ${JSON.stringify(refused.detail)}`);
      } finally {
        launchWarmup.warmForLaunch = originalWarm;
        const active = store.sessions.getActive(subordinate.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });
  });

  // #3716 Round 2 (PRR-B BLOCKING 4): launch-check must disclose enough
  // identity evidence for a caller to reconcile an ambiguous prior attempt.
  describe('launch-check discloses active-session identity for reconciliation (#3716 Round 2, Gate 0 condition 5c)', () => {
    it('reports activeSession {sessionId, startedAt} when the target is active, and null when it is not', async () => {
      const targetBound = bindProject(projectB);
      try {
        const res = await operatorRequest(server, 'GET', '/api/sessions/authz-b/launch-check');
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.activeSession.sessionId, targetBound.sessionId);
        assert.ok(res.body.activeSession.startedAt);
      } finally {
        store.sessions.kill(targetBound.sessionId, 'test cleanup');
      }
      const after = await operatorRequest(server, 'GET', '/api/sessions/authz-b/launch-check');
      assert.equal(after.body.activeSession, null);
    });
  });

  // #3716 Round 2 (PRR-B BLOCKING 5): a durable, test-covered audit receipt,
  // never just an application log line, ties the verified caller, the
  // basis, the target, and the resulting session identity together.
  describe('durable audit receipt for delegated launch admission/refusal (#3716 Round 2, Gate 0 condition 6)', () => {
    function setup() {
      const superior = newProject(`Receipt3716-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`Receipt3716-sub-${Math.random().toString(36).slice(2, 8)}`);
      require('../lib/session-hierarchy').setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      return { superior, subordinate, bound: bindProject(superior) };
    }

    it('records an "admitted" receipt naming caller, basis, target, and the resulting session id on a successful delegated launch', async () => {
      const { superior, subordinate, bound } = setup();
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        if (res.status !== 201) return; // environment-dependent (no real engine binary here); the refusal-side receipt test below covers the mechanism directly
        const rows = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const admitted = rows.find((r) => r.detail && r.detail.outcome === 'admitted' && r.detail.sessionId === res.body.sessionId);
        assert.ok(admitted, JSON.stringify(rows));
        assert.equal(admitted.detail.basis, 'session-hierarchy');
        assert.equal(admitted.detail.callerProjectId, superior.id);
        assert.equal(admitted.detail.targetProjectName, subordinate.name);
        await operatorRequest(server, 'DELETE', `/api/sessions/${subordinate.name}`, {});
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    // #3716 Round 4 (PRR-B WARNING 1): the test above is environment-
    // dependent (no real engine binary here means it usually returns early
    // without ever reaching the WebUI branch at all) -- this test forces
    // that branch deterministically by stubbing `lib/sessions.js`'s own
    // `launchSession`/`launchWebuiSession` directly (this codebase's
    // established stubbing convention: direct property reassignment on the
    // required module), covering BOTH the admitted and refused WebUI
    // outcomes the Round 3 fix added receipts for but never pinned with a
    // branch-specific test.
    it('records admitted AND refused receipts for the WebUI delegated-launch branch specifically, forced deterministically', async () => {
      const { superior, subordinate, bound } = setup();
      const sessionsLib = require('../lib/sessions');
      const originalLaunchSession = sessionsLib.launchSession;
      const originalLaunchWebuiSession = sessionsLib.launchWebuiSession;
      let webuiShouldFail = false;
      let realWebuiSessionId;
      sessionsLib.launchSession = () => ({
        webui: true, session: null, _conn: 'fake-conn', _engineId: 'openclaw', _engineProfile: {}, _project: subordinate,
        strandedUnchecked: null
      });
      sessionsLib.launchWebuiSession = async () => {
        if (webuiShouldFail) return { error: 'deliberate webui failure for test', staleTunnel: false };
        // A REAL session row -- `activity_log.session_id` is a foreign key,
        // so a purely fabricated id would silently fail the receipt insert
        // (store.activity.log never throws) rather than failing this test
        // loudly; a real row is what the production WebUI path would create too.
        const real = store.sessions.start({
          projectId: subordinate.id, engineId: 'openclaw', tmuxSession: null, primePrompt: '',
          launchSequence: { launchId: `webui-test-${Date.now()}`, pageBudget: 1, applicability: 'not-applicable', notApplicableReason: 'test', preflight: {}, sourceManifest: {}, steps: [] }
        });
        realWebuiSessionId = real.id;
        return { session: real, iframeUrl: 'http://x.example/' };
      };
      try {
        const admitRes = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(admitRes.status, 201, JSON.stringify(admitRes.body));
        assert.equal(admitRes.body.sessionMode, 'webui');
        assert.equal(admitRes.body.sessionId, realWebuiSessionId);
        const rowsAdmit = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const admitted = rowsAdmit.find((r) => r.detail && r.detail.outcome === 'admitted' && r.detail.sessionId === realWebuiSessionId);
        assert.ok(admitted, JSON.stringify(rowsAdmit));
        assert.equal(admitted.detail.basis, 'session-hierarchy');
        assert.equal(admitted.detail.callerProjectId, superior.id);

        // The admitted call above created a REAL active session for
        // subordinate -- end it first, or the settlement check (correctly)
        // refuses the second call as CONFLICT before ever reaching the
        // WebUI branch this test exists to force.
        store.sessions.kill(realWebuiSessionId, 'ending the admitted WebUI session before the refused-path call');
        webuiShouldFail = true;
        const refuseRes = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.equal(refuseRes.status, 500, JSON.stringify(refuseRes.body));
        const rowsRefuse = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const refused = rowsRefuse.find((r) => r.detail && r.detail.outcome === 'refused' && r.detail.code === 'INTERNAL_ERROR');
        assert.ok(refused, JSON.stringify(rowsRefuse));
        assert.equal(refused.detail.basis, 'session-hierarchy');
      } finally {
        sessionsLib.launchSession = originalLaunchSession;
        sessionsLib.launchWebuiSession = originalLaunchWebuiSession;
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    it('records a "refused" receipt, with its code, for a delegated launch the saved-settings-only boundary rejects', async () => {
      const { superior, subordinate, bound } = setup();
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue', model: 'x' }, bound.headers);
        assert.equal(res.status, 403);
        const rows = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const refused = rows.find((r) => r.detail && r.detail.outcome === 'refused' && r.detail.code === 'DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY');
        assert.ok(refused, JSON.stringify(rows));
        assert.equal(refused.detail.callerProjectId, superior.id);
        assert.equal(refused.detail.basis, 'session-hierarchy');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });

    // #3716 Round 3 (PRR-B BLOCKING 3): Round 2 only recorded receipts for
    // its OWN three checks (saved-settings/handoff/wrap) and the one
    // synchronous admission -- the PREFLIGHT gate (an entirely separate,
    // pre-existing refusal path this delegated feature never touched
    // directly) had none. `_refuseDelegated` now wraps it too.
    it('records a "refused" receipt for a PREFLIGHT gate refusal -- a refusal path Round 2 never instrumented', async () => {
      const superior = newProject(`Receipt3716R3-sup-${Math.random().toString(36).slice(2, 8)}`);
      const subordinate = newProject(`Receipt3716R3-sub-${Math.random().toString(36).slice(2, 8)}`);
      require('../lib/session-hierarchy').setConfig(subordinate, { reportsTo: superior.name, delegatedScope: ['launch'] });
      // Corrupt ONLY .tangleclaw/project.json (a sibling file in the same
      // directory `setConfig` just wrote session-hierarchy.json into) so
      // `project_config_readable` fails the preflight gate for a real
      // reason -- authorization itself must still succeed, so the hierarchy
      // config file (a DIFFERENT file) must survive untouched.
      fs.writeFileSync(path.join(subordinate.path, '.tangleclaw', 'project.json'), 'not valid json{');
      const bound = bindProject(superior);
      try {
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, { continuityMode: 'continue' }, bound.headers);
        assert.notEqual(res.status, 201, JSON.stringify(res.body));
        assert.notEqual(res.body.code, 'DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY', 'this must be the PREFLIGHT gate refusing, not the saved-settings check');
        const rows = store.activity.query({ projectId: subordinate.id, eventType: 'session.delegated_launch', limit: 10 });
        const refused = rows.find((r) => r.detail && r.detail.outcome === 'refused' && r.detail.code === res.body.code);
        assert.ok(refused, JSON.stringify({ response: res.body, rows }));
        assert.equal(refused.detail.basis, 'session-hierarchy');
      } finally {
        store.sessions.kill(bound.sessionId, 'test cleanup');
      }
    });
  });

  // #3716 Round 6 (Architect R-Gate BLOCKING 2): `launchWebuiSession`
  // creates its session row only after its own awaits settle --
  // `_asyncLaunchesInFlight` already closes this gap for the async launch
  // path; `claimLaunchInFlight`/`releaseLaunchInFlight` share that SAME
  // claim for this synchronous continuation too. Forced deterministically
  // by holding the first call open (never racing real concurrency, which
  // cannot guarantee which request would actually claim first) and firing
  // the second only once the first has definitely claimed the slot.
  describe('per-project in-flight claim for the synchronous WebUI launch continuation (#3716 Round 6, Architect R-Gate BLOCKING 2)', () => {
    it('a second WebUI-mode launch for the same project while the first is still in flight is refused (409 LAUNCH_IN_FLIGHT), never entering tunnel/session creation', async () => {
      const target = newProject(`WebuiFlight3716-${Math.random().toString(36).slice(2, 8)}`);
      const sessionsLib = require('../lib/sessions');
      const originalLaunchSession = sessionsLib.launchSession;
      const originalLaunchWebuiSession = sessionsLib.launchWebuiSession;
      let entryCount = 0;
      let releaseFirst;
      const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
      sessionsLib.launchSession = () => ({
        webui: true, session: null, _conn: 'fake-conn', _engineId: 'openclaw', _engineProfile: {}, _project: target,
        strandedUnchecked: null
      });
      sessionsLib.launchWebuiSession = async () => {
        entryCount++;
        await firstGate; // held open until the test explicitly releases it
        const real = store.sessions.start({
          projectId: target.id, engineId: 'openclaw', tmuxSession: null, primePrompt: '',
          launchSequence: { launchId: `webui-flight-test-${Date.now()}`, pageBudget: 1, applicability: 'not-applicable', notApplicableReason: 'test', preflight: {}, sourceManifest: {}, steps: [] }
        });
        return { session: real, iframeUrl: 'http://x.example/' };
      };
      try {
        const firstPromise = operatorRequest(server, 'POST', `/api/sessions/${target.name}`, {});
        // Poll (real wall-clock, not just event-loop ticks -- the first
        // request's own `await launchWarmup.warmForLaunch` does real async
        // work before it ever reaches the claim) until the first request
        // has definitely entered launchWebuiSession, and therefore
        // definitely already holds the claim, taken synchronously BEFORE
        // this call -- deterministic, not a race: the second request is
        // fired only once this is true.
        for (let i = 0; i < 300 && entryCount < 1; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(entryCount, 1, 'the first request must have reached launchWebuiSession before the second is fired');
        const secondRes = await operatorRequest(server, 'POST', `/api/sessions/${target.name}`, {});
        assert.equal(secondRes.status, 409, JSON.stringify(secondRes.body));
        assert.equal(secondRes.body.code, 'LAUNCH_IN_FLIGHT');
        assert.equal(entryCount, 1, 'the second request must never have entered launchWebuiSession while the first was still in flight');
        releaseFirst();
        const firstRes = await firstPromise;
        assert.equal(firstRes.status, 201, JSON.stringify(firstRes.body));
        await operatorRequest(server, 'DELETE', `/api/sessions/${target.name}`, {});
      } finally {
        sessionsLib.launchSession = originalLaunchSession;
        sessionsLib.launchWebuiSession = originalLaunchWebuiSession;
        releaseFirst();
        const active = store.sessions.getActive(target.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });
  });

  // #3716 Round 7 (PRR-A BLOCKING 1): Round 6 only protected the WebUI
  // continuation and `launchSessionAsync` against each other -- an ORDINARY
  // synchronous `launchSession` call never checked the shared claim at all,
  // so while a WebUI launch's own awaited tunnel/health work is pending (no
  // session row yet), a concurrent plain launch for the SAME project could
  // walk straight past "nothing active" and race it. Tested directly at the
  // `lib/sessions.js` level (where PRR-A's finding points), not through the
  // HTTP route: the check runs before any engine/tmux work at all, so a
  // lightweight test project with no real engine binary is enough to prove
  // it fires, deterministically, with no need to orchestrate real concurrency.
  describe('ordinary synchronous launchSession honors the shared per-project in-flight claim (#3716 Round 7, PRR-A BLOCKING 1)', () => {
    it('refuses (LAUNCH_IN_FLIGHT) while the shared claim is held by another launch path, and proceeds past that check once released', () => {
      const target = newProject(`SyncClaim3716-${Math.random().toString(36).slice(2, 8)}`);
      const sessionsLib = require('../lib/sessions');
      assert.equal(sessionsLib.claimLaunchInFlight(target.name), true, 'claiming a free slot must succeed');
      try {
        const blocked = sessionsLib.launchSession(target.name, {});
        assert.equal(blocked.code, 'LAUNCH_IN_FLIGHT', JSON.stringify(blocked));
        assert.equal(blocked.session, null);
        assert.equal(store.sessions.getActive(target.id), null, 'a refused launch must never create a session row');
      } finally {
        sessionsLib.releaseLaunchInFlight(target.name);
      }
      const afterRelease = sessionsLib.launchSession(target.name, {});
      assert.notEqual(afterRelease.code, 'LAUNCH_IN_FLIGHT', JSON.stringify(afterRelease));
      const active = store.sessions.getActive(target.id);
      if (active) store.sessions.kill(active.id, 'test cleanup');
    });

    it('the claim is honored regardless of who holds it: claiming it directly refuses a plain launchSession call the same way the WebUI continuation\'s own claim does', () => {
      const target = newProject(`SyncClaim3716b-${Math.random().toString(36).slice(2, 8)}`);
      const sessionsLib = require('../lib/sessions');
      assert.equal(sessionsLib.claimLaunchInFlight(target.name), true);
      assert.equal(sessionsLib.claimLaunchInFlight(target.name), false, 'a second claim on an already-held slot must fail');
      try {
        const blocked = sessionsLib.launchSession(target.name, {});
        assert.equal(blocked.code, 'LAUNCH_IN_FLIGHT', JSON.stringify(blocked));
      } finally {
        sessionsLib.releaseLaunchInFlight(target.name);
      }
    });
  });
});
