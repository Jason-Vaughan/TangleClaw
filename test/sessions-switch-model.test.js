'use strict';

/*
 * Route-level coverage for #2598's second admission bug: POST
 * /api/sessions/:project/switch-model refusing a verified Fleet Coordinator
 * switching one of its own fleet's sibling lanes (403 FORBIDDEN).
 * lib/model-switch.js's own boundary logic (the self-request exception, the
 * OTHER #2598 bug) is covered in test/model-switch.test.js; this file only
 * exercises the route handler's OWN admission branch (the `fleetCoordinator`
 * check in lib/routes/sessions.js), which nothing calling
 * switchSessionModel() directly can reach — that branch, and the message it
 * produces on refusal, live entirely in the route, not in lib/model-switch.js.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { createServer } = require('../server');
const { bindProject, sendAs } = require('./_shared-docs-callers');
const { installTmuxGuard, removeTmuxGuard } = require('./_tmux-guard');

/** Make `project` a verified Fleet Coordinator: the flag on disk, the role in the DB. */
function makeCoordinator(project) {
  const config = store.projectConfig.load(project.path);
  store.projectConfig.save(project.path, { ...config, fleetCoordinator: true });
  store.coordinatorRoles.grant({
    roleId: `role_${project.id}`, projectId: project.id, role: 'project-manager', note: null, now: new Date().toISOString()
  });
}

describe('POST /api/sessions/:project/switch-model — Fleet Coordinator admission (#2598)', () => {
  let tmpDir;
  let server;
  let projectsDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-switch-model-route-'));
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
  });

  after(async () => {
    removeTmuxGuard();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeProject(name) {
    const dir = path.join(projectsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return store.projects.create({ name, path: dir });
  }

  it('a verified Fleet Coordinator passes admission for a sibling in its namespace (refused only for having no active session, never 403)', async () => {
    const pm = makeProject('TC-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const target = makeProject('TC-Lane-X');

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
      { engine: 'claude', model: 'claude-sonnet-5' }, pmBind.headers);

    // Proves admission, not a full switch: the route has no deps-injection
    // seam (unlike switchSessionModel() called directly, which
    // test/model-switch.test.js already exercises end to end with fakes for
    // the reconcile/relaunch pipeline), so this real call runs against this
    // fresh store's real engine registry. #3214 gave data/engines/claude.json
    // a real `models` block, so `claude-sonnet-5` now passes
    // validateModelSelection and the call deterministically reaches the next
    // downstream check instead — there is no active session for this target,
    // so it is NO_ACTIVE_SESSION (409), a downstream validation detail, not
    // this route's own admission gate. The one thing under test here is that
    // the admission gate itself lets the coordinator through to that
    // downstream code at all, rather than turning it back with the 403 it
    // got before #2598.
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.code, 'NO_ACTIVE_SESSION', 'must reach switchSessionModel, not be turned back at the 403 admission gate');
  });

  // #3514 replaces #2598's "outage-takeover is self/Operator/Master only": a
  // verified in-namespace coordinator may now request it, admitted only for a
  // lane that is verifiably wedged, startup-not-ready or stale. (The test this
  // replaces used a coordinator named `TC-PM2`, which derivePrefix rejects, so
  // its 403 never actually exercised the mode rule; every coordinator below is
  // a real `<Prefix>-PM`.)
  it('admits the verified Fleet Coordinator to outage-takeover mode (#3514): no 403; a target with no session reaches NO_ACTIVE_SESSION', async () => {
    const pm = makeProject('TCY-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const target = makeProject('TCY-Lane-Y');

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
      { engine: 'claude', model: 'claude-sonnet-5', mode: 'outage-takeover' }, pmBind.headers);

    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.code, 'NO_ACTIVE_SESSION');
  });

  it('refuses a coordinator outage-takeover of a lane that is not yet eligible (fresh launch), with the evidence', async () => {
    const pm = makeProject('TCF-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const target = makeProject('TCF-Lane-Fresh');
    const session = store.sessions.start({ projectId: target.id, engineId: 'claude', tmuxSession: 'tc-lane-fresh-3514' });
    try {
      const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
        { engine: 'claude', model: 'claude-sonnet-5', mode: 'outage-takeover' }, pmBind.headers);
      assert.equal(res.status, 409, JSON.stringify(res.data));
      assert.equal(res.data.code, 'TAKEOVER_NOT_ELIGIBLE');
      const e = res.data.takeoverEligibility;
      assert.equal(e.eligible, false);
      assert.equal(e.authority, 'fleet-coordinator');
      assert.equal(e.evidence.sessionId, session.id);
      assert.ok(e.evidence.launchStartedAt, 'the evidence carries its timestamps');
      assert.match(e.reasons.join(' '), /under 300s/);
    } finally {
      store.sessions.kill(session.id, 'test cleanup');
    }
  });

  it('admits a coordinator outage-takeover of a lane not READY for >= 5 minutes, past the gate (no pane is touched)', async () => {
    const pm = makeProject('TCS-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const target = makeProject('TCS-Lane-Stuck');
    const session = store.sessions.start({ projectId: target.id, engineId: 'claude', tmuxSession: 'tc-lane-stuck-3514' });
    store.getDb().prepare("UPDATE sessions SET started_at = datetime('now', '-6 minutes') WHERE id = ?").run(session.id);
    try {
      const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
        { engine: 'claude', model: 'claude-sonnet-5', mode: 'outage-takeover', takeoverEligibility: { eligible: true, path: 'forged' } }, pmBind.headers);
      // Admitted: the next step, the worktree snapshot, fails in this non-git
      // fixture BEFORE any session is killed, so nothing reaches tmux.
      assert.equal(res.data.code, 'SNAPSHOT_FAILED', JSON.stringify(res.data));
      assert.equal(store.sessions.get(session.id).status, 'active', 'the snapshot failed first, so the session was not killed');
    } finally {
      if (store.sessions.get(session.id).status === 'active') store.sessions.kill(session.id, 'test cleanup');
    }
  });

  it('gathers evidence for the target\'s CURRENT launch only: a receipt written under another launch counts as absent', () => {
    const modelSwitch = require('../lib/model-switch');
    const target = makeProject('TCL-Lane-Launch');
    const session = store.sessions.start({ projectId: target.id, engineId: 'claude', tmuxSession: 'tc-lane-launch-3514' });
    try {
      store.workloadReceipts.append({
        project_id: target.id, session_id: session.id, launch_id: 'some-other-launch', assignment_id: null,
        state: 'working', clearance: 'do-not-clear', summary: 'another launch', wait_kind: null, wait_detail: null,
        refs_json: '{"issues":[],"prs":[],"tasks":[]}', branch: null, head_sha: null, source: 'tc-cli', received_at: new Date().toISOString()
      }, { minIntervalMs: 0, nowMs: Date.now() });
      const ev = modelSwitch.gatherTakeoverEvidence(target, session, { observer: { get: () => ({ activity: 'unknown', reason: 'not-observed', observedAt: null, ageSeconds: null }) } });
      assert.equal(ev.sessionId, session.id);
      assert.equal(ev.launchId, null, 'this fixture has no launch sequence');
      assert.equal(ev.receipt.present, false, 'the other launch\'s receipt is not this launch\'s');
      assert.equal(ev.receipt.current, false);
      assert.equal(ev.readinessBlocker, 'missing-launch-sequence');
      assert.equal(ev.notReadyBasis, 'session-start');
    } finally {
      store.sessions.kill(session.id, 'test cleanup');
    }
  });

  it('refuses a verified Fleet Coordinator outage-takeover OUTSIDE its fleet namespace (403)', async () => {
    const pm = makeProject('TCO-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const outsider = makeProject('Other-Lane-Stuck');
    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(outsider.name)}/switch-model`,
      { engine: 'claude', model: 'claude-sonnet-5', mode: 'outage-takeover' }, pmBind.headers);
    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'FORBIDDEN');
  });

  it('refuses a verified Fleet Coordinator for a project OUTSIDE its own fleet namespace', async () => {
    const pm = makeProject('TC-PM3');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const outsider = makeProject('Other-Lane-X');

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(outsider.name)}/switch-model`,
      { engine: 'claude', model: 'claude-sonnet-5' }, pmBind.headers);

    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'FORBIDDEN');
    assert.match(res.data.error, /verified Fleet Coordinator/);
  });

  it('refuses a project that is not a verified Fleet Coordinator at all, trying to switch a sibling', async () => {
    const plain = makeProject('TC-Plain');
    const plainBind = bindProject(plain);
    const target = makeProject('TC-Lane-Z');

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
      { engine: 'claude', model: 'claude-sonnet-5' }, plainBind.headers);

    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'FORBIDDEN');
  });

  it('self-service is unaffected: a project switching its own model still reaches switchSessionModel (no regression)', async () => {
    const target = makeProject('TC-Lane-Self');
    const selfBind = bindProject(target);

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/switch-model`,
      { engine: 'claude', model: 'claude-sonnet-5' }, selfBind.headers);

    // Same reasoning as the coordinator case above: switchSessionModel()
    // validates engine/model before it ever reaches the boundary check, and
    // #3214's real claude.json `models` block now lets `claude-sonnet-5`
    // pass that validation. Self-service additionally requires a current
    // explicit complete/safe workload receipt before it will touch a live
    // model switch (a "clean chunk boundary" gate) — this fixture has none,
    // so it deterministically reaches SESSION_NOT_AT_BOUNDARY (409), a
    // downstream validation detail unrelated to this test's concern. The
    // one thing under test is that self-service is still admitted past the
    // 403 gate at all.
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.code, 'SESSION_NOT_AT_BOUNDARY');
  });
});

describe('POST /api/sessions/:project/recover-retired-model — admission (#3440 PRR-A/PRR-B R-Gate BLOCKING 3)', () => {
  // Reuses the EXACT admission pattern /switch-model's own describe block
  // above already proved (#2598) — this route's handler copies that access
  // control verbatim rather than inventing a narrower one, so these tests
  // mirror that file's own shape one for one, proving the same branches on
  // the new route.
  let tmpDir;
  let server;
  let projectsDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-recover-retired-model-route-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeProject(name) {
    const dir = path.join(projectsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    return store.projects.create({ name, path: dir });
  }

  it('a verified Fleet Coordinator passes admission for a sibling in its namespace (refused only for having no active session, never 403)', async () => {
    const pm = makeProject('TC-Recover-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const target = makeProject('TC-Recover-X');

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/recover-retired-model`, {}, pmBind.headers);

    // Same reasoning as /switch-model's own admission tests: this proves
    // the admission gate lets the coordinator through, not a full recovery
    // (there is no active session for this target at all).
    assert.equal(res.status, 404, JSON.stringify(res.data));
    assert.equal(res.data.code, 'SESSION_NOT_FOUND', 'must reach attemptModelRetirementRecovery, not be turned back at the 403 admission gate');
  });

  it('refuses a verified Fleet Coordinator for a project OUTSIDE its own fleet namespace', async () => {
    const pm = makeProject('TC-Recover2-PM');
    makeCoordinator(pm);
    const pmBind = bindProject(pm);
    const outsider = makeProject('Other-Lane-Recover');

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(outsider.name)}/recover-retired-model`, {}, pmBind.headers);

    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'FORBIDDEN');
  });

  it('refuses a project that is not a verified Fleet Coordinator at all, trying to recover a sibling', async () => {
    const plain = makeProject('TC-Plain-Recover');
    const plainBind = bindProject(plain);
    const target = makeProject('TC-Lane-Recover-Z');

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/recover-retired-model`, {}, plainBind.headers);

    assert.equal(res.status, 403);
    assert.equal(res.data.code, 'FORBIDDEN');
  });

  it('self-service is admitted: a project recovering its own session still reaches attemptModelRetirementRecovery (no regression)', async () => {
    const target = makeProject('TC-Lane-Recover-Self');
    const selfBind = bindProject(target);

    const res = await sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(target.name)}/recover-retired-model`, {}, selfBind.headers);

    // Same reasoning as /switch-model's own self-service test: `bindProject`
    // registers this project's OWN active session as part of establishing
    // its self identity, so this reaches `attemptModelRetirementRecovery`'s
    // NEXT check — no retirement has actually been observed for it — rather
    // than SESSION_NOT_FOUND. The one thing under test is that self-service
    // is admitted past the 403 gate at all.
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.code, 'NO_RETIREMENT_SIGNAL');
  });

  // #3443/#3467, Architect Ruling A683-3443-3467-1: admin-agy (and its three
  // siblings) now have a real backing mechanism (lib/admin-utility-seats.js)
  // -- the #3440/#3458-era condition this test asserted ("stays honestly
  // wired:false... it has no session, routes or lifecycle yet") was
  // explicitly scoped to THAT car and superseded by the follow-up this
  // ruling authorized, not a standing invariant.
  it('reports admin-agy as wired now that #3467 gives it a real provisioning/launch/recovery mechanism', () => {
    const master = require('../lib/master');
    const agySeat = master.ADMIN_FLEET.utilitySeats.find((s) => s.key === 'admin-agy');
    assert.ok(agySeat, 'admin-agy must still be listed in the fleet shape');
    assert.equal(agySeat.wired, true, 'admin-agy has a real mechanism now (lib/admin-utility-seats.js), not a fabricated one -- it is still never reported live without an actual session');
  });
});
