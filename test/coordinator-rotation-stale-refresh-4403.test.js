'use strict';
// #4403: a `governed-refresh-due` row left behind by a coordinator on a
// NON-REBINDABLE engine (Claude, Antigravity) must not fence or escalate the
// coordinator that replaced it on Codex after a governed wrap and relaunch,
// while a Codex-era row keeps fencing through an ordinary Codex relaunch.
// Exercises `lib/coordinator-rotation.js#_unresolvedRefreshDueDecision` through
// its public readers (`gate`, `isRefreshFenced`, `checkGovernedRefreshDue`,
// `checkLifecycleDecisionOverdue`). The fixture is the one
// `test/coordinator-rotation-decider.test.js` uses, kept apart because that
// file sits at Stage 1's test-size cap.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const rotation = require('../lib/coordinator-rotation');
const decisionRouting = require('../lib/decision-routing');

const START = '2026-11-03T08:00:00.000Z';
const MINUTE = 60 * 1000;

let tmpDir = null;
let PM_PROJECT = null;

/**
 * Start a coordinator session with a launch sequence and one workload
 * receipt, as the decider fixture does.
 * @param {number} projectId
 * @param {{receiptState?: string, receiptAgeMs?: number, nowMs: number, engineId?: string}} opts
 * @returns {{session: object, launchId: string}}
 */
function startDeciderSession(projectId, { receiptState = 'working', receiptAgeMs = MINUTE, nowMs, engineId = 'codex' }) {
  const launchId = `launch-${projectId}-${Math.floor(Math.random() * 1e9)}`;
  const session = store.sessions.start({
    projectId,
    engineId,
    tmuxSession: `test-tmux-${projectId}-${Math.floor(Math.random() * 1e9)}`,
    launchSequence: {
      launchId, pageBudget: 0, applicability: 'not-applicable',
      notApplicableReason: 'test fixture', preflight: {}, sourceManifest: {}
    }
  });
  const receivedAt = new Date(nowMs - receiptAgeMs).toISOString();
  store.workloadReceipts.append({
    launch_id: launchId, session_id: session.id, project_id: projectId, assignment_id: null,
    state: receiptState, clearance: 'do-not-clear', summary: 'test fixture', wait_kind: null, wait_detail: null,
    refs_json: '{"issues":[],"prs":[],"tasks":[]}', branch: null, head_sha: null, source: 'tc-cli', received_at: receivedAt
  }, { minIntervalMs: 0, nowMs });
  return { session, launchId };
}

/**
 * Open a startup-control channel on the session with the given adapter.
 * @param {object} session
 * @param {string} adapter
 * @returns {object}
 */
function bindCoordinatorAdapter(session, adapter) {
  const sequence = store.launchSequences.getBySession(session.id);
  assert.ok(sequence, 'test session has its launch sequence');
  return store.startupControlChannels.open({ sessionId: session.id, sequenceId: sequence.id, engineId: session.engineId, adapter, adapterState: {} });
}

/**
 * The seams `checkGovernedRefreshDue` and `checkLifecycleDecisionOverdue` take.
 * @param {object} [overrides]
 * @returns {object}
 */
function refreshDeps(overrides = {}) {
  const nowMs = Date.parse(START);
  return {
    now: () => new Date(nowMs).toISOString(),
    medusaStatus: () => ({ workspaceId: 'pm-workspace' }),
    unreadExchanges: () => [],
    capturePane: async () => null,
    ...overrides
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-stale-refresh-4403-'));
  store._setBasePath(tmpDir);
  store.init();
  const pmDir = path.join(tmpDir, 'pm-project');
  fs.mkdirSync(pmDir);
  PM_PROJECT = store.projects.create({ name: 'pm-project', path: pmDir, engine: 'codex' }).id;
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('#4403 — a stale refresh row from a non-rebindable launch does not fence the coordinator that replaced it', () => {
  const projCfg = require('../lib/project-config');
  const BOUND_MS = projCfg.LIFECYCLE_POLICY_DEFAULTS.deferralMaxMinutes * 60_000;
  const accessFor = (s) => ({ kind: 'project', projectId: PM_PROJECT, sessionId: s.session.id, launchId: s.launchId });
  const overdueDeps = (createdAt) => refreshDeps({ now: () => new Date(Date.parse(createdAt) + BOUND_MS + MINUTE).toISOString() });
  const backdate = (decisionId, session) => {
    // The fixture clock and the store's own clock disagree (see dueProject's
    // note): make the row predate the live session the way a real one does.
    const startedAtMs = Date.parse(`${session.startedAt.replace(' ', 'T')}Z`);
    store.getDb().prepare('UPDATE decision_requests SET created_at = ? WHERE decision_id = ?')
      .run(new Date(startedAtMs - MINUTE).toISOString(), decisionId);
  };

  it('(a) Claude -> Codex by governed wrap and relaunch: the Claude-era row neither fences nor escalates, and the next tick records why once', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const claude = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'claude' });
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 8% left' }));
    assert.equal(fired.due, true, 'test setup: the Claude coordinator is due');
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false, 'Claude has no rebind path: an advisory, never a fence');

    store.sessions.kill(claude.session.id);
    const codex = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    bindCoordinatorAdapter(codex.session, 'codex');

    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: accessFor(codex), threadId: 't', action: 'medusa-send' }), null,
      'the migrated Codex coordinator is not refused COORDINATOR_REFRESH_DUE for a row its Claude session left behind');
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false);
    const stale = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(stale.state, decisionRouting.STATES.SUPERSEDED, 'the row auto-superseded when its launch ended');
    assert.equal(stale.auditRationale, null, 'nothing has explained it yet');

    const overdue = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, overdueDeps(fired.request.createdAt));
    assert.equal(overdue.fired, false, 'not escalated as lifecycle-decision-unserviced');
    assert.equal(overdue.reason, 'not-due');
    assert.equal(decisionRouting.listDecisionRequestsForProject(PM_PROJECT)
      .filter((r) => r.gate === 'lifecycle-decision-unserviced').length, 0);

    backdate(fired.request.decisionId, codex.session);
    const tick = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(tick.due, false);
    assert.equal(tick.reason, 'no-longer-due', 'the tick recorded a recovery');
    const explained = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(explained.state, decisionRouting.STATES.SUPERSEDED);
    assert.match(explained.auditRationale, /governed-refresh-recovered.*source adapter claude is non-rebindable.*now runs on codex.*#4403/);
    const again = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(again.reason, 'not due', 'recorded once, not on every tick');
    assert.equal(decisionRouting.getDecisionRequest(fired.request.decisionId).auditRationale, explained.auditRationale);
  });

  it('(b)/(c) Codex crash -> ordinary Codex relaunch: SUPERSEDED alone proves nothing, the fence holds and the overdue row still escalates', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const first = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    bindCoordinatorAdapter(first.session, 'codex');
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(fired.due, true);
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), true);

    store.sessions.kill(first.session.id);
    const second = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    bindCoordinatorAdapter(second.session, 'codex');
    const stale = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(stale.state, decisionRouting.STATES.SUPERSEDED, 'auto-superseded by the relaunch, same shape as the Claude row in (a)');

    const refused = rotation.gate({ projectId: PM_PROJECT, access: accessFor(second), threadId: 't', action: 'medusa-send' });
    assert.equal(refused && refused.body.code, 'COORDINATOR_REFRESH_DUE', 'a Codex source launch could have rotated: the row stays open');
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), true);

    backdate(fired.request.decisionId, second.session);
    const tick = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(tick.due, false);
    assert.equal(decisionRouting.getDecisionRequest(fired.request.decisionId).auditRationale, null, 'no recovery is recorded for a Codex-era row');
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), true, 'still fenced after the not-due tick');

    const escalated = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, overdueDeps(fired.request.createdAt));
    assert.equal(escalated.fired, true, 'the unresolved Codex row past the bound is escalated');
    assert.equal(escalated.reason, 'overdue');
    assert.equal(escalated.request.gate, 'lifecycle-decision-unserviced');
  });

  it('a Claude-era row is recovered only once its launch has ended: the live Claude advisory stays visible and unexplained', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'claude' });
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 8% left' }));
    assert.equal(fired.due, true);
    const tick = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 50% left' }));
    assert.equal(tick.due, false);
    const row = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(row.state, decisionRouting.STATES.SUPERSEDED, 'the live launch recovered its own open alert');
    assert.match(row.auditRationale, /refresh no longer due/, 'closed by the ordinary same-launch recovery, not the #4403 path');
    assert.doesNotMatch(row.auditRationale, /#4403/);
  });

  it('an EXPIRED Claude-era row (never answered, then its launch ended) is recovered the same way, not escalated', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const claude = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'claude' });
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 8% left' }));
    assert.equal(fired.due, true, 'test setup: the Claude coordinator is due');
    // The alert runs out while the Claude launch is still live: nobody answered it.
    store.getDb().prepare('UPDATE decision_requests SET deadline_at = ? WHERE decision_id = ?')
      .run(new Date(Date.now() - MINUTE).toISOString(), fired.request.decisionId);
    const expired = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(expired.state, decisionRouting.STATES.EXPIRED, 'test setup: expired, not superseded');
    assert.equal(expired.auditRationale, null);

    store.sessions.kill(claude.session.id);
    const codex = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    bindCoordinatorAdapter(codex.session, 'codex');

    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: accessFor(codex), threadId: 't', action: 'medusa-send' }), null,
      'an expired Claude-era row fences the migrated Codex coordinator no more than a superseded one');
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false);
    const overdue = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, overdueDeps(fired.request.createdAt));
    assert.equal(overdue.fired, false, 'not escalated as lifecycle-decision-unserviced');

    backdate(fired.request.decisionId, codex.session);
    const tick = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(tick.due, false);
    assert.equal(tick.reason, 'no-longer-due');
    const explained = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(explained.state, decisionRouting.STATES.EXPIRED, 'the state is left as it was; only the rationale is written');
    assert.match(explained.auditRationale, /governed-refresh-recovered.*source adapter claude is non-rebindable.*#4403/);
  });

  it('Antigravity -> Codex: any non-rebindable source engine is recovered, not only Claude', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const antigravity = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'antigravity' });
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 8% left' }));
    assert.equal(fired.due, true, 'test setup: the Antigravity coordinator is due');
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false, 'Antigravity has no rebind path either');

    store.sessions.kill(antigravity.session.id);
    const codex = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    bindCoordinatorAdapter(codex.session, 'codex');

    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: accessFor(codex), threadId: 't', action: 'medusa-send' }), null);
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false);
    backdate(fired.request.decisionId, codex.session);
    const tick = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(tick.reason, 'no-longer-due');
    assert.match(decisionRouting.getDecisionRequest(fired.request.decisionId).auditRationale,
      /source adapter antigravity is non-rebindable.*now runs on codex.*#4403/);
  });
});
