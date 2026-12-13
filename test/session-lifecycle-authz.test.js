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
        const res = await request(server, 'POST', '/api/sessions/authz-b', {}, pmBound.headers);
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
   * @returns {object} Project row
   */
  function newProject(name) {
    return store.projects.create({
      name, path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3716-')), engine: 'claude'
    });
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
        const res = await request(server, 'POST', `/api/sessions/${subordinate.name}`, {}, bound.headers);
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
        const res = await request(server, 'POST', `/api/sessions/${member.name}`, {}, bound.headers);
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

        const launchRes = await request(server, 'POST', `/api/sessions/${subordinate.name}`, {}, bound.headers);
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
});
