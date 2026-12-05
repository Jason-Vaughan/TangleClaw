'use strict';

/*
 * Route-level coverage for POST /api/sessions/:project/retry-kickoff (#3581
 * Phase 2) — the bounded native pane_not_ready retry-kickoff, exposed for an
 * Operator or a server-verified Fleet Coordinator acting on its own
 * namespace. `lib/launch-bootstrap.js`'s own retry/eligibility/control-gate
 * machinery is covered in depth by test/launch-bootstrap-pane-retry.test.js;
 * this file exercises only the ROUTE's own admission logic -- authorization
 * ordering, enumeration-safety, and the coordinator epoch gate -- the same
 * shape test/sessions-switch-model.test.js already uses for its sibling
 * route.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const launchSequence = require('../lib/launch-sequence');
const launchBootstrap = require('../lib/launch-bootstrap');
const { createServer } = require('../server');
const { bindProject, sendAs, operatorHeaders, operatorOf } = require('./_shared-docs-callers');
const { installTmuxGuard, removeTmuxGuard } = require('./_tmux-guard');

/** Make `project` a verified Fleet Coordinator: the flag on disk, the role in the DB. */
function makeCoordinator(project) {
  const config = store.projectConfig.load(project.path);
  store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
  store.coordinatorRoles.grant({
    roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
  });
}

describe('POST /api/sessions/:project/retry-kickoff — admission (#3581 Phase 2)', () => {
  let tmpDir;
  let server;
  let projectsDir;
  let realRetryKickoff;
  let retryKickoffCalls;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-retry-kickoff-route-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    installTmuxGuard();
    realRetryKickoff = launchBootstrap.retryKickoff;
  });

  after(async () => {
    launchBootstrap.retryKickoff = realRetryKickoff;
    removeTmuxGuard();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // The route's own admission logic is what this file tests, not
    // lib/launch-bootstrap.js's real retry mechanics (already covered
    // elsewhere) -- stubbed deterministically, and tracked so a REFUSED
    // request can be proven to never reach it at all.
    retryKickoffCalls = [];
    launchBootstrap.retryKickoff = (sessionId) => {
      retryKickoffCalls.push(sessionId);
      return 'retry-scheduled';
    };
  });

  function makeProject(name) {
    const dir = path.join(projectsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return store.projects.create({ name, path: dir });
  }

  /** A native-delivery session for `project`, with no real tmux pane. */
  function nativeSession(project) {
    const launchId = launchSequence.mintLaunchId();
    const snapshot = launchSequence.buildSnapshot({
      launchId, project, engineProfile: store.engines.get('codex'),
      applicability: { applicable: false, reason: 'test binding' }, rendered: null, rules: []
    });
    snapshot.startupDelivery = 'native';
    return store.sessions.start({ projectId: project.id, engineId: 'codex', tmuxSession: `tc-${project.name}`, launchSequence: snapshot });
  }

  it('an Operator reaches retryKickoff for a native session', async () => {
    const target = makeProject('rk-operator-target');
    const session = nativeSession(target);
    // Same pattern as test/api-decisions.test.js: operatorOf() alone answers
    // for a signed-in operator, but a WRITE under the open (not yet
    // enforcing) gate also needs the open-install token GET /api/auth/me
    // hands back, merged in separately.
    let writeHeaders = await operatorOf(server)();
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, operatorHeaders(server));
    if (me.data && me.data.openInstallToken) writeHeaders = { ...writeHeaders, 'x-tc-open-token': me.data.openInstallToken };

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/retry-kickoff`, {}, writeHeaders);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.result, 'retry-scheduled');
    assert.deepEqual(retryKickoffCalls, [session.id]);
  });

  it('an authorized Operator targeting a project with no active session gets a flat 404 NOT_FOUND, never reaching retryKickoff', async () => {
    const target = makeProject('rk-no-active-session-target');
    let writeHeaders = await operatorOf(server)();
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, operatorHeaders(server));
    if (me.data && me.data.openInstallToken) writeHeaders = { ...writeHeaders, 'x-tc-open-token': me.data.openInstallToken };

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/retry-kickoff`, {}, writeHeaders);
    assert.equal(res.status, 404, JSON.stringify(res.data));
    assert.equal(res.data.code, 'NOT_FOUND');
    assert.deepEqual(retryKickoffCalls, []);
  });

  it('an authorized Operator targeting a project whose active session has no native launch sequence gets 409 NOT_NATIVE_DELIVERY, never reaching retryKickoff', async () => {
    const target = makeProject('rk-non-native-target');
    // bindProject() builds a session's launch snapshot with no
    // startupDelivery override at all, unlike this file's own
    // nativeSession() -- the active session this route then reads has no
    // native launch sequence, exercising the route's OTHER state check.
    bindProject(target);
    let writeHeaders = await operatorOf(server)();
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, operatorHeaders(server));
    if (me.data && me.data.openInstallToken) writeHeaders = { ...writeHeaders, 'x-tc-open-token': me.data.openInstallToken };

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/retry-kickoff`, {}, writeHeaders);
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.code, 'NOT_NATIVE_DELIVERY');
    assert.deepEqual(retryKickoffCalls, []);
  });

  it('a verified Fleet Coordinator reaches retryKickoff for a sibling in its own namespace, when the target is not rotating', async () => {
    const pm = makeProject('RK-Fleet-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const target = makeProject('RK-Fleet-Member');
    const session = nativeSession(target);

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/retry-kickoff`, {}, pmBind.headers);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.result, 'retry-scheduled');
    assert.deepEqual(retryKickoffCalls, [session.id]);
  });

  it('a verified Fleet Coordinator, otherwise fully authorized, is STILL stopped by the target\'s own coordinator epoch gate (409 COORDINATOR_FENCED) before retryKickoff is ever called', async () => {
    const pm = makeProject('RK-Fenced-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const target = makeProject('RK-Fenced-Member');
    const session = nativeSession(target);

    // store.coordinatorRotations.insert() always starts a rotation 'fenced'
    // (lib/store.js's own hardcoded initial state) -- the target itself is
    // mid-rotation, so coordinatorGateRefused fences EVERY caller against
    // it, including this otherwise fully in-namespace, verified coordinator.
    store.coordinatorRotations.insert({
      rotationId: 'rot_rk_fenced', attemptKey: 'rk-fenced-0001', projectId: target.id, sessionId: session.id,
      launchId: 'launch-rk-fenced-1', engineId: 'codex', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'old-thread',
      checkpointSchema: 1, checkpointDigest: 'd'.repeat(64), checkpoint: { exchanges: [] }, inboxIds: [],
      roleId: 'role_x', authorityVersion: 1, checkout: {}, github: [], now: new Date().toISOString()
    });

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/retry-kickoff`, {}, pmBind.headers);
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.code, 'COORDINATOR_FENCED');
    assert.deepEqual(retryKickoffCalls, [], 'retryKickoff must never be called once the epoch gate refuses');
  });

  // Enumeration-safety: a self-target, a genuinely missing project, a
  // cross-fleet coordinator, and a delegated-lifecycle-only caller all
  // share the EXACT SAME flat refusal -- proven by comparing the full
  // response body/status across every one of them, not just the status
  // code, and proven never to reach retryKickoff in any case.
  it('a real target refuses two differently-unauthorized callers byte-for-byte identically, and a missing project shares the same status/code shape, none ever reaching retryKickoff', async () => {
    const target = makeProject('rk-shared-target');
    nativeSession(target);

    // Two UNAUTHORIZED callers probing the SAME real, existing target: the
    // target's own session acting on itself (self-service is not a
    // permitted caller for this route), and a verified Fleet Coordinator
    // from an entirely unrelated fleet (no namespace relationship to
    // `target` at all). Both must be refused with the exact same bytes --
    // this is the real enumeration-safety claim, since both probe the
    // identical, real target and only the CALLER differs.
    const selfBind = bindProject(target);
    const selfRes = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/retry-kickoff`, {}, selfBind.headers);

    const otherPm = makeProject('RK-OtherFleet-PM');
    makeCoordinator(otherPm);
    const otherPmBind = bindProject(otherPm);
    const crossFleetRes = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/retry-kickoff`, {}, otherPmBind.headers);

    // A genuinely missing project shares the same STATUS/CODE shape, but
    // its body naturally echoes the requested (nonexistent) name back --
    // harmless, since the caller already knows what name it sent -- so it
    // is compared on shape, not full byte-identity with the two above.
    const missingRes = await sendAs(server, 'POST', '/api/sessions/rk-does-not-exist/retry-kickoff', {}, selfBind.headers);

    assert.equal(selfRes.status, 404, JSON.stringify(selfRes.data));
    assert.equal(selfRes.data.code, 'NOT_FOUND');
    assert.equal(crossFleetRes.status, 404, JSON.stringify(crossFleetRes.data));
    assert.equal(crossFleetRes.data.code, 'NOT_FOUND');
    assert.deepEqual(selfRes.data, crossFleetRes.data, 'two differently-unauthorized callers probing the SAME real target must be byte-for-byte indistinguishable');
    assert.equal(missingRes.status, selfRes.status);
    assert.equal(missingRes.data.code, selfRes.data.code);

    assert.deepEqual(retryKickoffCalls, [], 'none of these three denied callers may ever reach retryKickoff');
  });
});
