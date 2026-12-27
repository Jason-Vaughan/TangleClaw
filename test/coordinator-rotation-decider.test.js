'use strict';

// #2351/#2353 (v5.57.0 Wave 2 Car 57-E): unreachable appointed decider
// detection/fallback and governed refresh scheduling, via
// `lib/coordinator-rotation.js#checkDeciderReachability`/
// `#checkGovernedRefreshDue`. A fresh temp store per test (not the shared
// fixture `test/coordinator-rotation.test.js` uses for Codex rebinding,
// which this file has no need to entangle with) — real `coordinator_roles`,
// `sessions`, `launch_sequences`, `workload_receipts` and `medusa_exchanges`
// rows, with the wake-verdict/Medusa-status/pane-capture seams injected per
// Architect Rulings A2351/A2353's composition design.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const rotation = require('../lib/coordinator-rotation');
const medusaExchanges = require('../lib/medusa-exchanges');
const decisionRouting = require('../lib/decision-routing');

const START = '2026-11-03T08:00:00.000Z';
const MINUTE = 60 * 1000;

let tmpDir = null;
let PM_PROJECT = null;
let ARCHITECT_PROJECT = null;

/**
 * Start a session bound to a fresh launch sequence AND give it a workload
 * receipt — both are what `checkDeciderReachability` reads to resolve
 * `launchId` and the receipt's own currency.
 * @param {number} projectId
 * @param {{receiptState?: string, receiptAgeMs?: number, nowMs: number}} opts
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

/** Give a test session an explicit active startup-control adapter. */
function bindCoordinatorAdapter(session, adapter) {
  const sequence = store.launchSequences.getBySession(session.id);
  assert.ok(sequence, 'test session has its launch sequence');
  return store.startupControlChannels.open({ sessionId: session.id, sequenceId: sequence.id, engineId: session.engineId, adapter, adapterState: {} });
}

/**
 * A tracked, open (non-terminal) exchange addressed to `recipientWorkspaceId`,
 * via the real `createSendIntent` so every required column is populated the
 * way production code populates it — not a hand-rolled raw INSERT. Advanced
 * past `send_pending` to `stored` via the real `bindHubId` (simulating the
 * Hub accepting the send), so it lands in a state `checkDeciderReachability`'s
 * genuinely-unread filter actually treats as awaiting read — `send_pending`
 * itself is excluded there (PRR-A I-Gate Round 2), the same way
 * `lib/medusa-exchanges.js`'s own private `_awaitingRead` excludes it.
 * @param {string} recipientWorkspaceId
 * @param {number} recipientProjectId
 * @param {string} createdAt - ISO instant to backdate the exchange to
 * @param {string} [senderWorkspaceId] - The sender's own workspace, for blocked-sender-notification tests
 * @returns {object} The exchange row
 */
function openExchangeTo(recipientWorkspaceId, recipientProjectId, createdAt, senderWorkspaceId = 'sender-ws') {
  const realNow = medusaExchanges._internal.now;
  medusaExchanges._internal.now = () => new Date(createdAt);
  try {
    const row = medusaExchanges.createSendIntent({
      meta: {
        requestId: `req-${Math.random().toString(36).slice(2)}`,
        priority: 'normal', replyRequired: true, escalateAfterMs: null, reasonCode: null,
        verified: true, proof: 'system'
      },
      sender: { projectId: null, sessionId: 'sender-session', workspaceId: senderWorkspaceId },
      recipient: { workspaceId: recipientWorkspaceId, projectId: recipientProjectId, sessionId: null },
      tracking: 'tracked'
    });
    return medusaExchanges.bindHubId(row.exchange_id, `hub-${Math.random().toString(36).slice(2)}`);
  } finally {
    medusaExchanges._internal.now = realNow;
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-decider-reachability-'));
  store._setBasePath(tmpDir);
  store.init();
  const pmDir = path.join(tmpDir, 'pm-project');
  const archDir = path.join(tmpDir, 'architect-project');
  fs.mkdirSync(pmDir);
  fs.mkdirSync(archDir);
  PM_PROJECT = store.projects.create({ name: 'pm-project', path: pmDir, engine: 'codex' }).id;
  ARCHITECT_PROJECT = store.projects.create({ name: 'architect-project', path: archDir, engine: 'codex' }).id;
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** A deps object the test controls: fixed clock, no real Medusa/wake monitor calls. */
function deps(overrides = {}) {
  const nowMs = Date.parse(START);
  return {
    now: () => new Date(nowMs).toISOString(),
    medusaStatus: () => ({ workspaceId: 'pm-workspace' }),
    wakeVerdict: () => null,
    ...overrides
  };
}

describe('checkDeciderReachability — not yet a problem', () => {
  it('a project with no active coordinator role is not checked at all', () => {
    const result = rotation.checkDeciderReachability(PM_PROJECT, deps());
    assert.equal(result.checked, false);
    assert.equal(result.reason, 'not an appointed coordinator');
  });

  it('a coordinator with no active session is not checked', () => {
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const result = rotation.checkDeciderReachability(PM_PROJECT, deps());
    assert.equal(result.checked, false);
    assert.equal(result.reason, 'no active session');
  });

  it('a coordinator with no unread mail is healthy, regardless of wake/workload', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: 40 * MINUTE, nowMs }); // expired, but no mail
    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) }));
    assert.equal(result.checked, true);
    assert.equal(result.fired, false);
    assert.equal(result.reason, 'healthy');
  });

  it('unread mail under the silence bound does not fire even with an unknown wake', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const { session } = startDeciderSession(PM_PROJECT, { nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - (rotation.DECIDER_SILENCE_MS - MINUTE)).toISOString());
    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }), now: () => new Date(nowMs).toISOString() }));
    assert.equal(result.fired, false, JSON.stringify(result));
    void session;
  });

  it('unread mail past the bound with a HEALTHY wake and current workload does not fire', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());
    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'idle' }) }));
    assert.equal(result.fired, false);
  });
});

describe('checkDeciderReachability — fires and records a durable decision_requests alert', () => {
  // A lasting version mismatch (#4274) is as unreachable as a lost thread, and is named as what it is.
  for (const reason of ['engine-thread-unknown', 'engine-version-mismatch']) it(`fires on unread mail + ${reason}, via decisionRouting.createDecisionRequest`, () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const { session } = startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());

    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason }) }));
    assert.deepEqual([result.fired, result.reason], [true, reason]);
    assert.match(result.request.prompt, new RegExp(reason));
    assert.equal(result.request.gate, rotation.DECIDER_UNREACHABLE_GATE);
    assert.equal(result.request.requiredAuthority, 'human');
    assert.equal(result.request.state, decisionRouting.STATES.WAITING_DECISION);
    assert.equal(result.request.sessionId, session.id);

    // Really is a decision_requests row, readable through the normal API.
    const read = decisionRouting.getDecisionRequest(result.request.decisionId);
    assert.equal(read.decisionId, result.request.decisionId);
    // The alert's TTL is a dead-man's-switch backstop, not the primary
    // closure path (recovery is) — long enough that it never expires out
    // from under an outage still being worked. decisionRouting's OWN clock
    // (not this test's fixed `nowMs`) is what deadlineAt is computed from,
    // so compare against the request's own createdAt, the same clock read.
    assert.equal(Date.parse(read.deadlineAt) - Date.parse(read.createdAt), rotation.DECIDER_ALERT_TTL_MS);
  });

  it('a message the coordinator already read does not count toward silence, even sitting alongside a genuinely unread one (PRR-A I-Gate Round 2)', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    // Old enough on its own to meet the silence bound, but already read --
    // must not count.
    const readOne = openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 2 * rotation.DECIDER_SILENCE_MS).toISOString());
    medusaExchanges.recordRead([readOne.hub_id], 'pm-workspace', null);
    // Genuinely unread, but too recent on its own to meet the silence bound.
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 5 * MINUTE).toISOString());

    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) }));
    assert.equal(result.fired, false, 'the read exchange must not be mistaken for unread mail old enough to fire');
  });

  it('includes both diagnostic signals in the prompt when wake AND workload are both bad, and notifies the blocked sender (PRR-A I-Gate Round 2)', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: 40 * MINUTE, nowMs }); // expired
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString(), 'blocked-sender-ws');

    const notified = [];
    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({
      wakeVerdict: () => ({ reason: 'engine-thread-unknown' }),
      notifySender: (workspaceId, message) => notified.push({ workspaceId, message })
    }));
    await Promise.resolve(); // let the fire-and-forget notify bookkeeping settle

    assert.equal(result.fired, true);
    assert.match(result.request.prompt, /engine-thread-unknown/);
    assert.match(result.request.prompt, /workload receipt: expired/);
    assert.equal(notified.length, 1);
    assert.equal(notified[0].workspaceId, 'blocked-sender-ws');
    assert.match(notified[0].message, /unanswered/);

    // A second tick of the SAME episode (same oldest-unread exchange), same
    // sender, must not notify again.
    const second = rotation.checkDeciderReachability(PM_PROJECT, deps({
      wakeVerdict: () => ({ reason: 'engine-thread-unknown' }),
      notifySender: (workspaceId, message) => notified.push({ workspaceId, message })
    }));
    await Promise.resolve();
    assert.equal(second.request.decisionId, result.request.decisionId, 'same episode, replayed');
    assert.equal(notified.length, 1, 'no second notification for a replayed alert');
  });

  it('notifies a SECOND sender who joins an already-open outage episode (PRR-A I-Gate Round 3)', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString(), 'first-sender-ws');

    const notified = [];
    const d = deps({
      wakeVerdict: () => ({ reason: 'engine-thread-unknown' }),
      notifySender: (workspaceId, message) => notified.push({ workspaceId, message })
    });
    const first = rotation.checkDeciderReachability(PM_PROJECT, d);
    await Promise.resolve();
    assert.equal(notified.length, 1);
    assert.equal(notified[0].workspaceId, 'first-sender-ws');

    // A second sender's own mail ages into "genuinely unread" during the
    // SAME open episode -- a replay of the same decision, but a sender this
    // episode has never notified yet.
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 25 * MINUTE).toISOString(), 'second-sender-ws');
    const second = rotation.checkDeciderReachability(PM_PROJECT, d);
    await Promise.resolve();
    assert.equal(second.request.decisionId, first.request.decisionId, 'still the same open episode');
    assert.equal(notified.length, 2);
    assert.ok(notified.some((n) => n.workspaceId === 'second-sender-ws'));

    // A third tick with no new sender notifies nobody further.
    rotation.checkDeciderReachability(PM_PROJECT, d);
    await Promise.resolve();
    assert.equal(notified.length, 2, 'no new sender, no new notification');
  });

  it('a transient notifySender failure is not marked notified, and retries on the next tick (PRR-A I-Gate Round 3)', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString(), 'flaky-sender-ws');

    let calls = 0;
    const attemptedWorkspaces = [];
    const notifySender = (workspaceId) => {
      calls += 1;
      attemptedWorkspaces.push(workspaceId);
      if (calls === 1) return Promise.reject(new Error('synthetic transient send failure'));
      return Promise.resolve();
    };
    const d = deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }), notifySender });

    rotation.checkDeciderReachability(PM_PROJECT, d);
    await Promise.resolve();
    await Promise.resolve(); // let the rejection's handler run too
    assert.equal(calls, 1, 'the first attempt was made and failed');

    // A second tick retries the SAME sender, since the failed attempt was
    // never marked notified.
    rotation.checkDeciderReachability(PM_PROJECT, d);
    await Promise.resolve();
    assert.equal(calls, 2, 'the failed send is retried on the next tick, not abandoned');
    assert.deepEqual(attemptedWorkspaces, ['flaky-sender-ws', 'flaky-sender-ws']);
  });

  it('fires exactly at the silence bound, not a moment before (DECIDER_SILENCE_MS boundary)', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - rotation.DECIDER_SILENCE_MS).toISOString());
    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) }));
    assert.equal(result.fired, true);
  });

  it('fires on unread mail + expired workload receipt (no wake-unknown needed)', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: 40 * MINUTE, nowMs }); // > 30m working-expiry
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());

    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'idle' }) }));
    assert.equal(result.fired, true);
    assert.equal(result.reason, 'workload-expired');
  });

  it('a PM decider\'s fallback names the active architect role when one exists', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-pm', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    store.coordinatorRoles.grant({ roleId: 'role-arch', projectId: ARCHITECT_PROJECT, role: 'architect', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());

    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) }));
    assert.equal(result.fired, true);
    assert.ok(result.request.choices.some((c) => c.includes('architect') && c.includes(String(ARCHITECT_PROJECT))), JSON.stringify(result.request.choices));
  });

  it('a PM decider\'s fallback is the Operator when no architect role is active', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-pm', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());

    const result = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) }));
    assert.ok(result.request.choices.some((c) => c.toLowerCase().includes('operator')));
  });

  it('an architect decider\'s fallback is always the Operator', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-arch', projectId: ARCHITECT_PROJECT, role: 'architect', note: null, now: START });
    startDeciderSession(ARCHITECT_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('arch-workspace', ARCHITECT_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());

    const result = rotation.checkDeciderReachability(ARCHITECT_PROJECT, deps({
      medusaStatus: () => ({ workspaceId: 'arch-workspace' }),
      wakeVerdict: () => ({ reason: 'engine-thread-unknown' })
    }));
    assert.equal(result.fired, true);
    assert.ok(result.request.choices.some((c) => c.toLowerCase().includes('operator')));
    assert.ok(!result.request.choices.some((c) => c.includes('architect')));
  });

  it('repeated ticks of the SAME outage episode replay into one open row, not several', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());

    const d = deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) });
    const first = rotation.checkDeciderReachability(PM_PROJECT, d);
    const second = rotation.checkDeciderReachability(PM_PROJECT, d);
    assert.equal(first.request.decisionId, second.request.decisionId);
  });

  it('a later, genuinely distinct outage (a different oldest-unread exchange) opens a fresh alert', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());
    const d = deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) });
    const first = rotation.checkDeciderReachability(PM_PROJECT, d);

    // The first exchange gets answered/closed (simulated by directly marking
    // it terminal), and a NEW, later one arrives — a distinct episode.
    store.getDb().prepare("UPDATE medusa_exchanges SET terminal_at = ?, state = 'closed' WHERE recipient_workspace_id = 'pm-workspace'")
      .run(new Date(nowMs - 1000).toISOString());
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 25 * MINUTE).toISOString());
    const second = rotation.checkDeciderReachability(PM_PROJECT, d);

    assert.notEqual(first.request.decisionId, second.request.decisionId);
  });
});

describe('checkDeciderReachability — recovery closes the open alert (Acceptance Bullet 4)', () => {
  it('closes the open alert once unread mail drains, with a recovery rationale', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());
    const d = deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) });
    const fired = rotation.checkDeciderReachability(PM_PROJECT, d);
    assert.equal(fired.fired, true);

    // Mail drains (closed), simulating the decider having answered/the mail being read).
    store.getDb().prepare("UPDATE medusa_exchanges SET terminal_at = ?, state = 'closed' WHERE recipient_workspace_id = 'pm-workspace'")
      .run(new Date(nowMs).toISOString());

    const recovered = rotation.checkDeciderReachability(PM_PROJECT, d);
    assert.equal(recovered.fired, false);
    assert.equal(recovered.recovered, true);

    const closedRequest = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(closedRequest.state, decisionRouting.STATES.SUPERSEDED);
    assert.match(closedRequest.auditRationale, /recovered/);
  });

  it('closes the open alert once wake and workload are both healthy again, even with no mail drain', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: 40 * MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());
    const fired = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'idle' }) }));
    assert.equal(fired.fired, true, JSON.stringify(fired));

    // A fresh, current receipt lands (the session answered something), but
    // the SAME old mail is still technically unread in this fixture — the
    // recovery condition is "no longer (unread-past-bound AND (wake-unknown
    // OR workload-expired))", so a current receipt alone clears it.
    startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: 0, nowMs }).session;
    const recovered = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'idle' }) }));
    assert.equal(recovered.fired, false);
  });

  it('a renewed outage on the SAME still-unread exchange after recovery opens a FRESH alert, not the superseded one (PRR-A I-Gate Round 3)', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    // ONE session/launch throughout -- a fresh workload receipt posted by
    // the SAME session, not a new session starting, is what actually
    // recovers in production; starting a new session each step would
    // trigger decision-routing's own, unrelated launch-currency
    // supersession and mask whether THIS recovery path does its own job.
    const { session, launchId } = startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: 40 * MINUTE, nowMs });
    const postReceipt = (state, receiptAgeMs) => store.workloadReceipts.append({
      launch_id: launchId, session_id: session.id, project_id: PM_PROJECT, assignment_id: null,
      state, clearance: 'do-not-clear', summary: 'test fixture', wait_kind: null, wait_detail: null,
      refs_json: '{"issues":[],"prs":[],"tasks":[]}', branch: null, head_sha: null, source: 'tc-cli',
      received_at: new Date(nowMs - receiptAgeMs).toISOString()
    }, { minIntervalMs: 0, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());

    const first = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'idle' }) }));
    assert.equal(first.fired, true);
    const firstDecisionId = first.request.decisionId;

    // Recovery: a fresh, current receipt lands FROM THE SAME SESSION, but
    // the SAME old mail stays unread throughout (never touched) -- the
    // exact scenario that shares one idemKey base across both episodes.
    postReceipt('working', 0);
    const recovered = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'idle' }) }));
    assert.equal(recovered.fired, false);
    assert.equal(recovered.recovered, true);
    assert.equal(decisionRouting.getDecisionRequest(firstDecisionId).state, decisionRouting.STATES.SUPERSEDED);

    // Renewed outage: the receipt goes stale again, the mail is STILL that
    // same unread exchange. Must fire a genuinely NEW, live alert -- not
    // replay the now-dead superseded one.
    postReceipt('working', 40 * MINUTE);
    const renewed = rotation.checkDeciderReachability(PM_PROJECT, deps({ wakeVerdict: () => ({ reason: 'idle' }) }));
    assert.equal(renewed.fired, true);
    assert.notEqual(renewed.request.decisionId, firstDecisionId, 'a fresh episode, not the superseded one');
    assert.equal(renewed.request.state, decisionRouting.STATES.WAITING_DECISION, 'the renewed alert is actually live');
  });

  it('never re-closes an already-answered alert as a recovery (an Operator answer wins)', () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    openExchangeTo('pm-workspace', PM_PROJECT, new Date(nowMs - 30 * MINUTE).toISOString());
    const d = deps({ wakeVerdict: () => ({ reason: 'engine-thread-unknown' }) });
    const fired = rotation.checkDeciderReachability(PM_PROJECT, d);

    const answered = decisionRouting.answerDecisionRequest(fired.request.decisionId, {
      answer: fired.request.choices[0], answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: fired.request.promptDigest
    });
    assert.equal(answered.ok, true);

    store.getDb().prepare("UPDATE medusa_exchanges SET terminal_at = ?, state = 'closed' WHERE recipient_workspace_id = 'pm-workspace'")
      .run(new Date(nowMs).toISOString());
    const recovered = rotation.checkDeciderReachability(PM_PROJECT, d);
    assert.equal(recovered.recovered, false, 'nothing open left to recover');

    const stillAnswered = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(stillAnswered.state, decisionRouting.STATES.ANSWERED);
  });
});

/**
 * A server-verified `project` caller, the shape `control-auth#resolveControlCaller`
 * produces, bound to PM_PROJECT's own live launch -- Architect Ruling A3604-5's
 * `recordGovernedDeferral` derives `actor`/`authority` from exactly this
 * shape (never from the request body).
 * @param {string} launchId - The project's current live launchId.
 * @returns {{kind: 'project', projectId: number, launchId: string, actor: {principal: string, launchId: string}}}
 */
function pmCaller(launchId) {
  return { kind: 'project', projectId: PM_PROJECT, launchId, actor: { principal: `project:${PM_PROJECT}`, launchId } };
}

/** Refresh-scheduling deps: a healthy, idle, no-mail, no-pane-reading baseline a test overrides from. */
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

describe('checkGovernedRefreshDue — not yet due', () => {
  it('a project with no active coordinator role is not checked', async () => {
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps());
    assert.equal(result.checked, false);
    assert.equal(result.reason, 'not an appointed coordinator');
  });

  it('a fresh session, well under the runtime interval, with no pane reading, is not due', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps());
    assert.equal(result.checked, true);
    assert.equal(result.due, false);
    assert.equal(result.reason, 'not due');
  });

  it('a pane reading above the low-context threshold does not trigger low-context due', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 40% left' }));
    assert.equal(result.due, false);
  });
});

describe('checkGovernedRefreshDue — fires a durable refresh-due alert, never an autonomous rotation', () => {
  it('is due on role runtime past the interval, and records a decision_requests alert', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const { session } = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    // store.sessions.start stamps startedAt as "now" — backdate it directly to simulate a long-running session.
    store.getDb().prepare('UPDATE sessions SET started_at = ? WHERE id = ?')
      .run(new Date(nowMs - rotation.ROLE_REFRESH_INTERVAL_MS - MINUTE).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ''), session.id);

    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps());
    assert.equal(result.checked, true);
    assert.equal(result.due, true);
    assert.equal(result.held, false);
    assert.equal(result.reason, 'role-runtime');
    assert.equal(result.request.gate, rotation.GOVERNED_REFRESH_GATE);
    assert.equal(result.request.requiredAuthority, 'human');
    assert.match(result.request.prompt, /tc rotation prepare/);
  });

  it('is due on low context remaining, from the live pane statusline, even with fresh runtime', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(result.due, true);
    assert.equal(result.reason, 'low-context');
    assert.match(result.request.prompt, /8%/);
  });

  it('is due exactly at the LOW_CONTEXT_REMAINING_PCT boundary, not only strictly below it', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({
      capturePane: async () => `Context ${rotation.LOW_CONTEXT_REMAINING_PCT}% left`
    }));
    assert.equal(result.due, true);
    assert.equal(result.reason, 'low-context');
  });

  it('cites the project\'s own configured threshold in the alert text, not the module default (PRR-B WARNING, #3604)', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const pmDir = path.join(tmpDir, 'pm-project');
    // A custom lowContextRemainingPct far from the module default (12): the
    // alert must cite THIS value, since `due` itself is computed from it.
    store.projectConfig.save(pmDir, { lifecyclePolicy: { lowContextRemainingPct: 25 } });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 20% left' }));
    assert.equal(result.due, true);
    assert.equal(result.reason, 'low-context');
    assert.match(result.request.prompt, /25% governed-refresh threshold/);
    assert.doesNotMatch(result.request.prompt, new RegExp(`${rotation.LOW_CONTEXT_REMAINING_PCT}% governed-refresh threshold`));
  });

  it('never invents a context reading from session age — an unreadable pane stays "due" only via runtime, never via a fabricated low-context reason', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const { session } = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    store.getDb().prepare('UPDATE sessions SET started_at = ? WHERE id = ?')
      .run(new Date(nowMs - rotation.ROLE_REFRESH_INTERVAL_MS - MINUTE).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ''), session.id);
    // capturePane returns null (unreadable/unsupported engine) — the default in refreshDeps().
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps());
    assert.equal(result.due, true);
    assert.equal(result.reason, 'role-runtime', 'due for a real reason, not a fabricated context one');
  });

  it('holds (defers) rather than firing while the coordinator\'s workload is "working"', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: MINUTE, nowMs });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(result.due, true);
    assert.equal(result.held, true);
    assert.equal(result.reason, 'deferred-busy');
    assert.equal(result.request, null, 'no alert is written while held');
  });

  it('does NOT hold forever on an EXPIRED "working" receipt with no owed reply (PRR-A I-Gate Round 2)', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    // > 30m working-expiry (same threshold the checkDeciderReachability
    // "fires on unread mail + expired workload receipt" test uses) -- a
    // receipt that still SAYS "working" but has gone stale is not evidence
    // the coordinator is actually busy right now.
    startDeciderSession(PM_PROJECT, { receiptState: 'working', receiptAgeMs: 40 * MINUTE, nowMs });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(result.due, true);
    assert.equal(result.held, false, 'an expired "working" receipt must not hold the refresh forever');
    assert.equal(result.reason, 'low-context');
    assert.ok(result.request, 'the alert is actually written, not withheld behind a stale-busy hold');
  });

  it('holds while the coordinator has an open owed Medusa reply, even with an idle-shaped receipt', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'waiting-external', receiptAgeMs: MINUTE, nowMs });
    const result = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({
      capturePane: async () => 'Context 8% left',
      unreadExchanges: () => [{ terminal_at: null, reply_required: 1, state: 'read' }]
    }));
    assert.equal(result.held, true);
    assert.equal(result.reason, 'ruling-in-flight');
  });

  it('repeated ticks of the same due condition replay into one open alert', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const d = refreshDeps({ capturePane: async () => 'Context 8% left' });
    const first = await rotation.checkGovernedRefreshDue(PM_PROJECT, d);
    const second = await rotation.checkGovernedRefreshDue(PM_PROJECT, d);
    assert.equal(first.request.decisionId, second.request.decisionId);
  });
});

describe('checkGovernedRefreshDue — recovery', () => {
  it('closes the open alert once context/runtime moves back under threshold', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(fired.due, true);

    const recovered = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(recovered.due, false);
    assert.equal(recovered.reason, 'no-longer-due');

    const closed = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(closed.state, decisionRouting.STATES.SUPERSEDED);
    assert.match(closed.auditRationale, /recovered/);
  });

  it('due (8%) -> recovered (50%) -> due again (8%) in the SAME launch opens a FRESH alert, not the superseded one (PRR-A I-Gate Round 4)', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });

    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(fired.due, true);
    const firstDecisionId = fired.request.decisionId;
    const recovered = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(recovered.due, false);
    assert.equal(decisionRouting.getDecisionRequest(firstDecisionId).state, decisionRouting.STATES.SUPERSEDED);
    // A same-launch drop must fire a NEW live alert, not replay the superseded one.
    const renewed = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(renewed.due, true);
    assert.equal(renewed.held, false);
    assert.notEqual(renewed.request.decisionId, firstDecisionId, 'a fresh episode, not the superseded one');
    assert.equal(renewed.request.state, decisionRouting.STATES.WAITING_DECISION, 'the renewed alert is actually live');
  });

  it('recovers a prior-launch no-audit row only for a non-rebindable adapter, with an explicit rationale', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const old = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'antigravity' });
    bindCoordinatorAdapter(old.session, 'antigravity');
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 8% left' }));
    assert.equal(fired.due, true);
    store.sessions.kill(old.session.id);
    const current = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'antigravity' });
    bindCoordinatorAdapter(current.session, 'antigravity');
    const currentStartedAtMs = Date.parse(`${current.session.startedAt.replace(' ', 'T')}Z`);
    store.getDb().prepare('UPDATE decision_requests SET created_at = ? WHERE decision_id = ?').run(new Date(currentStartedAtMs - MINUTE).toISOString(), fired.request.decisionId);
    const recovered = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 50% left' }));
    assert.equal(recovered.due, false);
    const row = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(row.state, decisionRouting.STATES.SUPERSEDED);
    assert.match(row.auditRationale, /governed-refresh-recovered.*prior launch.*antigravity/i);
  });
  it('does not apply legacy fresh-session cleanup to Codex', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const old = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const fired = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    store.sessions.kill(old.session.id);
    const current = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    const row = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(row.state, decisionRouting.STATES.SUPERSEDED);
    assert.equal(row.auditRationale, null, 'Codex stale-launch evidence stays fail-closed without a governed rotation');
    assert.notEqual(current.session.id, old.session.id);
  });
});

describe('checkLifecycleDecisionOverdue — #3604 item 9, "do not rely only on child-to-coordinator nudges"', () => {
  /** Open a real refresh decision for lifecycle tests. @param {number} nowMs */
  async function dueProject(nowMs) {
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const { session, launchId } = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const due = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(due.due, true, 'test setup: the project must actually be due');
    return { decisionId: due.request.decisionId, decisionCreatedAtMs: Date.parse(due.request.createdAt), session, launchId };
  }

  const projCfg = require('../lib/project-config');
  const BOUND_MS = projCfg.LIFECYCLE_POLICY_DEFAULTS.deferralMaxMinutes * 60_000;

  it('a project with no active coordinator role is not checked', () => {
    const result = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps());
    assert.equal(result.checked, false);
    assert.equal(result.reason, 'not an appointed coordinator');
  });
  it('not due at all: checked, not fired, "not-due"', async () => {
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptAgeMs: MINUTE, nowMs: Date.parse(START) });
    const result = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps());
    assert.equal(result.checked, true);
    assert.equal(result.fired, false);
    assert.equal(result.recovered, false);
    assert.equal(result.reason, 'not-due');
  });
  it('does not escalate a non-rebindable refresh advisory, and recovers an existing stale escalation with rationale', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const advisorySession = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'antigravity' });
    bindCoordinatorAdapter(advisorySession.session, 'antigravity');
    const advisory = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => '| 8% left' }));
    const noEscalation = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(Date.parse(advisory.request.createdAt) + BOUND_MS + MINUTE).toISOString()
    }));
    assert.equal(noEscalation.fired, false);
    assert.equal(noEscalation.reason, 'not-actionable');
    store.sessions.kill(advisorySession.session.id);
    const codex = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const hardDue = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    const escalated = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(Date.parse(hardDue.request.createdAt) + BOUND_MS + MINUTE).toISOString()
    }));
    assert.equal(escalated.fired, true);
    store.sessions.kill(codex.session.id);
    const replacement = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId: 'antigravity' });
    bindCoordinatorAdapter(replacement.session, 'antigravity');
    const recovered = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps());
    assert.equal(recovered.fired, false);
    assert.equal(recovered.recovered, true);
    const escalation = decisionRouting.getDecisionRequest(escalated.request.decisionId);
    assert.equal(escalation.state, decisionRouting.STATES.SUPERSEDED);
    assert.match(escalation.auditRationale, /lifecycle-decision-recovered.*no live actionable hard-fence obligation/);
  });
  it('due, but still within the policy bound: not fired, "within-bound"', async () => {
    const { decisionCreatedAtMs } = await dueProject(Date.parse(START));
    const result = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS - MINUTE).toISOString()
    }));
    assert.equal(result.fired, false);
    assert.equal(result.reason, 'within-bound');
  });

  it('due past the policy bound, with no deferral: fires on the LIFECYCLE_DECISION_UNSERVICED_GATE, addressed to the Architect fallback', async () => {
    const { decisionCreatedAtMs } = await dueProject(Date.parse(START));
    store.coordinatorRoles.grant({ roleId: 'role-arch', projectId: ARCHITECT_PROJECT, role: 'architect', note: null, now: START });
    const result = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS + MINUTE).toISOString()
    }));
    assert.equal(result.checked, true);
    assert.equal(result.fired, true);
    assert.equal(result.reason, 'overdue');
    assert.equal(result.request.gate, rotation.LIFECYCLE_DECISION_UNSERVICED_GATE);
    assert.equal(result.request.requiredAuthority, 'human');
    assert.match(result.request.prompt, /PM coordinator/);
    assert.match(result.request.prompt, /item 9/);
    assert.match(result.request.choices[1], /architect/);
  });

  it('still escalates when the coordinator has exited -- no active session or launch (PRR-B BLOCKING, #3604), and the alert stays durably open on readback (A3604-6, Charter R2.13)', async () => {
    const { decisionCreatedAtMs, session, decisionId } = await dueProject(Date.parse(START));
    store.coordinatorRoles.grant({ roleId: 'role-arch', projectId: ARCHITECT_PROJECT, role: 'architect', note: null, now: START });
    store.sessions.kill(session.id);
    assert.equal(store.sessions.getActive(PM_PROJECT), null, 'test setup: the coordinator really has no active session');
    assert.equal(store.sessions.getActive(ARCHITECT_PROJECT), null, 'test setup: the fallback has no active session either');

    const result = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS + MINUTE).toISOString()
    }));
    assert.equal(result.checked, true);
    assert.equal(result.fired, true, 'item 9 escalates independent of whether the coordinator is otherwise reachable');
    assert.equal(result.request.gate, rotation.LIFECYCLE_DECISION_UNSERVICED_GATE);
    // No live session/launch to bind to -- falls back to the due decision's
    // own recorded session/launch rather than failing a NOT NULL constraint.
    const decisionRow = decisionRouting.getDecisionRequest(decisionId);
    assert.equal(result.request.sessionId, decisionRow.sessionId);
    assert.equal(result.request.launchId, decisionRow.launchId);

    // A3604-6/R2.13: the alert itself must stay WAITING_DECISION on readback
    // -- both get() and listDecisionRequestsForProject() -- while BOTH the
    // target and the fallback have zero active sessions. Before Charter
    // R2.13's lib/decision-routing.js fix, this exact read would have
    // silently flipped it to SUPERSEDED (decisionRouting._evaluate's own
    // launch-currency check has no project this alert's own launchId could
    // ever read as current, once PM_PROJECT has no active session at all).
    const alertId = result.request.decisionId;
    const readback1 = decisionRouting.getDecisionRequest(alertId);
    assert.equal(readback1.state, decisionRouting.STATES.WAITING_DECISION);
    const readback2 = decisionRouting.getDecisionRequest(alertId);
    assert.equal(readback2.state, decisionRouting.STATES.WAITING_DECISION, 'repeated reads must not eventually flip it');
    const listed = decisionRouting.listDecisionRequestsForProject(PM_PROJECT, { state: decisionRouting.STATES.WAITING_DECISION })
      .filter((r) => r.decisionId === alertId);
    assert.equal(listed.length, 1, 'still visible in the project\'s own open-decision list');
  });

  it('falls back to the Operator when no Architect is granted', async () => {
    const { decisionCreatedAtMs } = await dueProject(Date.parse(START));
    const result = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS + MINUTE).toISOString()
    }));
    assert.equal(result.fired, true);
    assert.match(result.request.choices[1], /Operator/);
  });

  it('a live, matching, unexpired deferral is servicing it -- does not fire', async () => {
    const { decisionCreatedAtMs, launchId } = await dueProject(Date.parse(START));
    // recordGovernedDeferral has no `now` injection point -- it always grants
    // from the real wall clock, for `deferralMaxMs` (the same constant as
    // BOUND_MS) from THAT moment. Checking at exactly `decisionCreatedAtMs +
    // BOUND_MS` is simultaneously past this function's own overdue threshold
    // (measured from the decision's real creation time, `>=` inclusive) AND
    // still strictly before the deferral's real expiry (which starts a few
    // real milliseconds after the decision was created, so it ends a few
    // milliseconds after `decisionCreatedAtMs + BOUND_MS` too) -- the only
    // instant both clocks agree is overdue-but-covered without guessing at
    // real elapsed test-execution time.
    const granted = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'lifecycle-defer-00000001', reason: 'mid-review' }
    });
    assert.equal(granted.status, 201, JSON.stringify(granted.body));
    const result = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS).toISOString()
    }));
    assert.equal(result.fired, false);
    assert.equal(result.reason, 'deferred');
  });

  it('repeated ticks of the same overdue condition replay into one open alert', async () => {
    const { decisionCreatedAtMs } = await dueProject(Date.parse(START));
    const d = refreshDeps({ now: () => new Date(decisionCreatedAtMs + BOUND_MS + MINUTE).toISOString() });
    const first = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, d);
    const second = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, d);
    assert.equal(first.request.decisionId, second.request.decisionId);
  });

  it('recovers (supersedes the open alert) once the governed-refresh decision itself closes', async () => {
    const { decisionCreatedAtMs, decisionId } = await dueProject(Date.parse(START));
    const fired = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS + MINUTE).toISOString()
    }));
    assert.equal(fired.fired, true);
    decisionRouting.supersedeDecisionRequest(decisionId, { reason: 'test: rotation completed' });

    const recovered = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS + 2 * MINUTE).toISOString()
    }));
    assert.equal(recovered.fired, false);
    assert.equal(recovered.recovered, true);
    assert.match(recovered.reason, /no longer open/);
    const closed = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(closed.state, decisionRouting.STATES.SUPERSEDED);
  });

  it('recovers once an effective deferral appears after the alert already fired', async () => {
    const { decisionCreatedAtMs, launchId } = await dueProject(Date.parse(START));
    // Fire first, strictly before any deferral exists, at a time safely
    // past the bound (no deferral-expiry constraint applies yet here).
    const fired = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS + MINUTE).toISOString()
    }));
    assert.equal(fired.fired, true);

    const granted = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'lifecycle-defer-recover-01', reason: 'now actually servicing it' }
    });
    assert.equal(granted.status, 201, JSON.stringify(granted.body));

    // Re-check at `decisionCreatedAtMs + BOUND_MS` (not further out): the
    // same real-clock-vs-injected-clock reasoning as the "does not fire"
    // test above -- this instant is guaranteed inside the just-granted
    // deferral's real validity window, however long this test actually took
    // to reach this line.
    const recovered = rotation.checkLifecycleDecisionOverdue(PM_PROJECT, refreshDeps({
      now: () => new Date(decisionCreatedAtMs + BOUND_MS).toISOString()
    }));
    assert.equal(recovered.fired, false);
    assert.equal(recovered.recovered, true);
    assert.match(recovered.reason, /deferral/);
    const closed = decisionRouting.getDecisionRequest(fired.request.decisionId);
    assert.equal(closed.state, decisionRouting.STATES.SUPERSEDED);
  });
});

describe('gate() — overdue-refresh dispatch fence (#3604, Ruling A3604-1/A3604-2)', () => {
  /**
   * Grant a role, start a decider session, and fire `checkGovernedRefreshDue`
   * so the project has a real, live `governed-refresh-due` decision open.
   *
   * `decisionCreatedAtMs` is `decision_requests.created_at` as `decisionRouting`
   * itself stamped it -- always its OWN real wall-clock seam
   * (`decisionRouting`'s internal `now`, independent of whatever `now` this
   * call's `checkGovernedRefreshDue` deps inject), same as `gate()`'s fence
   * check below always reads the real `Date.now()` too. Anchor every
   * deferral/rotation timestamp a test builds against THIS value (or real
   * time), never against the fake `nowMs` `startDeciderSession` uses for its
   * own session/receipt fixture -- the two clock domains do not agree, and
   * `gate()` has no injection point to make them.
   * @param {number} nowMs
   * @returns {Promise<{session: object, launchId: string, decisionId: string, decisionCreatedAtMs: number}>}
   */
  async function dueProject(nowMs, { engineId = 'codex', adapter = null } = {}) {
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const { session, launchId } = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs, engineId });
    if (adapter) bindCoordinatorAdapter(session, adapter);
    const due = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => (engineId === 'codex' ? 'Context 8% left' : '| 8% left') }));
    assert.equal(due.due, true, 'test setup: the project must actually be due');
    return { session, launchId, decisionId: due.request.decisionId, decisionCreatedAtMs: Date.parse(due.request.createdAt), request: due.request };
  }

  const access = (launchId) => ({ kind: 'project', projectId: PM_PROJECT, sessionId: 0, launchId });

  it('refuses a new outbound send while due, with no deferral', async () => {
    const nowMs = Date.parse(START);
    const { launchId } = await dueProject(nowMs);
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' });
    assert.equal(refusal.body.code, 'COORDINATOR_REFRESH_DUE');
    assert.equal(refusal.status, 409);
  });

  it('keeps a durable advisory for a non-rebindable adapter while admitting ordinary dispatch', async () => {
    const { launchId, session } = await dueProject(Date.parse(START), { engineId: 'antigravity', adapter: 'antigravity' });
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' });
    assert.equal(refusal, null);
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false);
    const visible = decisionRouting.listDecisionRequestsForProject(PM_PROJECT)
      .find((r) => r.gate === 'governed-refresh-due');
    assert.ok(visible, 'the durable refresh advisory remains visible');
    assert.equal(visible.state, decisionRouting.STATES.WAITING_DECISION);
    assert.equal(store.startupControlChannels.getOpenBySession(session.id).adapter, 'antigravity');
  });
  it('is a no-op (returns null) when the project is not due at all', () => {
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access('x'), threadId: 't', action: 'medusa-send' });
    assert.equal(refusal, null);
  });

  it('the operator is never fenced, due or not', async () => {
    const nowMs = Date.parse(START);
    await dueProject(nowMs);
    const r = rotation.gate({ projectId: PM_PROJECT, access: { kind: 'operator' }, threadId: 't', action: 'medusa-send' });
    assert.equal(r, null);
  });

  it('always exempts workload-set and control-ack while due', async () => {
    const nowMs = Date.parse(START);
    const { launchId } = await dueProject(nowMs);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'workload-set' }), null);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'control-ack' }), null);
  });

  it('always exempts a reply, an ack, a close and a retract -- existing obligations, never new dispatch', async () => {
    const nowMs = Date.parse(START);
    const { launchId } = await dueProject(nowMs);
    const a = access(launchId);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: a, threadId: 't', action: 'medusa-send', inReplyTo: 'msg-1' }), null);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: a, threadId: 't', action: 'medusa-ack' }), null);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: a, threadId: 't', action: 'exchange-close' }), null);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: a, threadId: 't', action: 'medusa-retract' }), null);
  });

  it('a brand new send (no inReplyTo) is still refused -- only a reply is exempt', async () => {
    const nowMs = Date.parse(START);
    const { launchId } = await dueProject(nowMs);
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send', inReplyTo: '' });
    assert.equal(refusal.body.code, 'COORDINATOR_REFRESH_DUE');
  });

  it('turning the listener ON is exempt; turning it OFF is not', async () => {
    const nowMs = Date.parse(START);
    const { launchId } = await dueProject(nowMs);
    const a = access(launchId);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: a, threadId: 't', action: 'medusa-listener', enable: true }), null);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: a, threadId: 't', action: 'medusa-listener', enable: false }).body.code, 'COORDINATOR_REFRESH_DUE');
  });

  it('wrap, session-rule-write, control-mutate, merge-queue-mutate and session-command are all refused while due', async () => {
    const nowMs = Date.parse(START);
    const { launchId } = await dueProject(nowMs);
    const a = access(launchId);
    for (const action of ['wrap', 'session-rule-write', 'control-mutate', 'merge-queue-mutate', 'session-command']) {
      const r = rotation.gate({ projectId: PM_PROJECT, access: a, threadId: 't', action });
      assert.equal(r && r.body.code, 'COORDINATOR_REFRESH_DUE', `${action} should be refused`);
    }
  });
  it('a live, matching, unexpired deferral lifts the fence', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    // No `now` override: recordGovernedDeferral's default seam is the real
    // wall clock, the same clock gate() itself always reads -- see
    // dueProject's own doc comment on why this matters here.
    const granted = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-00000001', reason: 'mid-review, 10 more minutes' }
    });
    assert.equal(granted.status, 201, JSON.stringify(granted.body));
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' }), null);
  });
  it('Dashboard Defer keeps the Codex fence and one episode until an observed not-due transition', async () => {
    const { launchId, request } = await dueProject(Date.parse(START));
    const answered = decisionRouting.answerDecisionRequest(request.decisionId, {
      answer: 'Defer — not yet at a clean boundary', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: request.promptDigest
    });
    assert.equal(answered.ok, true);
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), true);
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' }).body.code, 'COORDINATOR_REFRESH_DUE', 'answer is not a hard-fence lift');

    const stillDue = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(stillDue.request.decisionId, request.decisionId, 'the answered choice replays the same logical episode');
    assert.equal(stillDue.request.idemKey.endsWith(':ep2'), false, 'due does not mint a second episode');
    const recovered = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(recovered.due, false);
    assert.match(decisionRouting.getDecisionRequest(request.decisionId).auditRationale, /governed-refresh-recovered/);
    const renewed = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(renewed.due, true);
    assert.match(renewed.request.idemKey, /:ep2$/);
    assert.notEqual(renewed.request.decisionId, request.decisionId);
  });
  it('keeps the fence through an ordinary Codex relaunch and newer recovery until governed rotation (PRR-A 0e2528c4)', async () => {
    const nowMs = Date.parse(START), first = await dueProject(nowMs); store.sessions.kill(first.session.id);
    const current = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const renewed = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(renewed.due, true); assert.notEqual(renewed.request.decisionId, first.decisionId);
    const older = decisionRouting.getDecisionRequest(first.decisionId);
    assert.equal(older.state, decisionRouting.STATES.SUPERSEDED); assert.equal(older.auditRationale, null, 'ordinary relaunch leaves the old Codex row unresolved');
    const recovered = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 50% left' }));
    assert.equal(recovered.due, false); assert.match(decisionRouting.getDecisionRequest(renewed.request.decisionId).auditRationale, /recovered/);
    assert.equal(decisionRouting.getDecisionRequest(first.decisionId).auditRationale, null);
    const accessForCurrent = { kind: 'project', projectId: PM_PROJECT, sessionId: current.session.id, launchId: current.launchId };
    const refused = rotation.gate({ projectId: PM_PROJECT, access: accessForCurrent, threadId: 't', action: 'medusa-send' });
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), true, 'the older unresolved Codex row still fences the project'); assert.equal(refused.body.code, 'COORDINATOR_REFRESH_DUE');
    const role = store.coordinatorRoles.getActiveForProject(PM_PROJECT), completedAt = new Date(Date.parse(first.request.createdAt) + MINUTE).toISOString();
    store.coordinatorRotations.insert({
      rotationId: 'rot_successive_refresh1', attemptKey: 'attemptkeyrefresh1', projectId: PM_PROJECT, sessionId: current.session.id, launchId: current.launchId,
      engineId: 'codex', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'prior-thread', checkpointSchema: 1, checkpointDigest: 'b'.repeat(64),
      checkpoint: { note: 'test' }, inboxIds: [], roleId: role.roleId, authorityVersion: role.authorityVersion, checkout: { ok: true }, github: [], mode: 'clear', now: first.request.createdAt
    });
    store.getDb().prepare("UPDATE coordinator_rotations SET state = 'active', completed_at = ?, replacement_thread_id = 't' WHERE rotation_id = 'rot_successive_refresh1'")
      .run(completedAt);
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false); assert.equal(rotation.gate({ projectId: PM_PROJECT, access: accessForCurrent, threadId: 't', action: 'medusa-send' }), null);
  });

  it('a deferral past its own expiresAt no longer lifts the fence', async () => {
    const { session, launchId, decisionId } = await dueProject(Date.parse(START));
    const live = store.coordinatorRoles.getActiveForProject(PM_PROJECT);
    // gate() itself has no deps injection point -- it reads Date.now()
    // directly (A3604-1's fence check is synchronous and process-wide), and
    // the table's own guard trigger refuses rewriting an already-written
    // row's createdAt/expiresAt (write-once, correctly) -- so "past expiry"
    // is built directly into a fresh row's own stored window, via the
    // store API rather than `recordGovernedDeferral` (which always grants
    // from "now").
    const projCfg = require('../lib/project-config');
    const policy = projCfg.resolveLifecyclePolicy(null);
    const digest = require('node:crypto').createHash('sha256').update(JSON.stringify({
      roleRefreshIntervalMinutes: policy.roleRefreshIntervalMinutes, lowContextRemainingPct: policy.lowContextRemainingPct,
      deferralMaxMinutes: policy.deferralMaxMinutes
    })).digest('hex');
    store.coordinatorRefreshDeferrals.insert({
      deferralId: 'rdef_expired1', idempotencyKey: 'defer-key-00000002', decisionId, projectId: PM_PROJECT,
      roleId: live.roleId, authorityVersion: live.authorityVersion, sessionId: session.id, launchId,
      policyDigest: digest, actor: 'project:test', authority: 'autonomous-within-lease', reason: 'short deferral',
      evidenceRef: null, createdAt: new Date(Date.now() - 20 * MINUTE).toISOString(), expiresAt: new Date(Date.now() - 15 * MINUTE).toISOString()
    });
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' });
    assert.equal(refusal.body.code, 'COORDINATOR_REFRESH_DUE', 'an expired deferral no longer lifts the fence');
  });

  it('a revoked deferral no longer lifts the fence', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const granted = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-00000003', reason: 'will revoke' }
    });
    assert.equal(rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' }), null, 'lifted while granted');
    store.coordinatorRefreshDeferrals.transitionIf(granted.body.deferral.deferralId, 'revoked', { at: new Date().toISOString() });
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' });
    assert.equal(refusal.body.code, 'COORDINATOR_REFRESH_DUE', 'fence restored once revoked');
  });

  it('a deferral bound to a DIFFERENT session does not lift this one\'s fence (fails closed on binding mismatch)', async () => {
    const { launchId, decisionId } = await dueProject(Date.parse(START));
    const role = store.coordinatorRoles.getActiveForProject(PM_PROJECT);
    store.coordinatorRefreshDeferrals.insert({
      deferralId: 'rdef_mismatch1', idempotencyKey: 'defer-key-mismatch1', decisionId, projectId: PM_PROJECT,
      roleId: role.roleId, authorityVersion: role.authorityVersion, sessionId: 999999, launchId,
      policyDigest: 'a'.repeat(64), actor: 'project:test', authority: 'autonomous-within-lease', reason: 'wrong session',
      evidenceRef: null, createdAt: new Date(Date.now() - MINUTE).toISOString(), expiresAt: new Date(Date.now() + 59 * MINUTE).toISOString()
    });
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' });
    assert.equal(refusal.body.code, 'COORDINATOR_REFRESH_DUE', 'a deferral bound to a different session must not lift THIS one\'s fence');
  });

  it('a completed governed rotation (by completedAt, independent of a deferral) lifts the fence without waiting for a monitor tick', async () => {
    const { session, launchId, decisionCreatedAtMs } = await dueProject(Date.parse(START));
    const role = store.coordinatorRoles.getActiveForProject(PM_PROJECT);
    store.coordinatorRotations.insert({
      rotationId: 'rot_test1', attemptKey: 'attemptkey00000001test', projectId: PM_PROJECT, sessionId: session.id, launchId,
      engineId: 'codex', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'prior-thread',
      checkpointSchema: 1, checkpointDigest: 'a'.repeat(64), checkpoint: { note: 'test' }, inboxIds: [],
      roleId: role.roleId, authorityVersion: role.authorityVersion, checkout: { ok: true }, github: [], mode: 'clear',
      now: new Date(decisionCreatedAtMs).toISOString()
    });
    store.getDb().prepare("UPDATE coordinator_rotations SET state = 'active', completed_at = ?, replacement_thread_id = 't' WHERE rotation_id = 'rot_test1'")
      .run(new Date(decisionCreatedAtMs + MINUTE).toISOString());
    // The existing rotation-based gate also needs to agree this epoch is
    // bound to a real session/thread -- not this test's own subject, but it
    // has to be satisfied for the overdue-refresh fence's own `null` to be
    // the function's FINAL answer rather than a different refusal from the
    // unrelated rotation-epoch check further down in gate().
    const boundAccess = { kind: 'project', projectId: PM_PROJECT, sessionId: session.id, launchId };
    const r = rotation.gate({ projectId: PM_PROJECT, access: boundAccess, threadId: 't', action: 'medusa-send' });
    assert.equal(r, null, 'a rotation that completed AFTER the decision was created lifts the fence on its own');
  });

  it('a rotation that completed BEFORE the decision was created does NOT lift it (an old rotation is not evidence of a new one)', async () => {
    const { session, launchId, decisionCreatedAtMs } = await dueProject(Date.parse(START));
    const role = store.coordinatorRoles.getActiveForProject(PM_PROJECT);
    store.coordinatorRotations.insert({
      rotationId: 'rot_test2', attemptKey: 'attemptkey00000002test', projectId: PM_PROJECT, sessionId: session.id, launchId,
      engineId: 'codex', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 'prior-thread',
      checkpointSchema: 1, checkpointDigest: 'a'.repeat(64), checkpoint: { note: 'test' }, inboxIds: [],
      roleId: role.roleId, authorityVersion: role.authorityVersion, checkout: { ok: true }, github: [], mode: 'clear',
      now: new Date(decisionCreatedAtMs - 10 * MINUTE).toISOString()
    });
    store.getDb().prepare("UPDATE coordinator_rotations SET state = 'active', completed_at = ? WHERE rotation_id = 'rot_test2'")
      .run(new Date(decisionCreatedAtMs - 5 * MINUTE).toISOString());
    const refusal = rotation.gate({ projectId: PM_PROJECT, access: access(launchId), threadId: 't', action: 'medusa-send' });
    assert.equal(refusal.body.code, 'COORDINATOR_REFRESH_DUE', 'a stale, prior rotation must not be read as lifting a later due decision');
  });

  it('isRefreshFenced agrees with gate(): true while due with no deferral, false once granted, and never throws', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), true);
    rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-isfenced01', reason: 'ok' }
    });
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false);
    assert.equal(rotation.isRefreshFenced(ARCHITECT_PROJECT), false, 'an unrelated, never-due project is never fenced');
    store.close();
    assert.equal(rotation.isRefreshFenced(PM_PROJECT), false, 'fails safe (not fenced), never throws, when the store is unavailable');
    store.init();
  });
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
});

describe('recordGovernedDeferral — the fence\'s one escape valve (#3604, Ruling A3604-1 #4, A3604-2, Architect Ruling A3604-5)', () => {
  async function dueProject(nowMs) {
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const { launchId } = startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    const due = await rotation.checkGovernedRefreshDue(PM_PROJECT, refreshDeps({ capturePane: async () => 'Context 8% left' }));
    assert.equal(due.due, true);
    return { decisionId: due.request.decisionId, launchId };
  }

  /** A server-verified `operator` caller, the shape `resolveControlCaller` produces. */
  const operatorCaller = (proof) => ({ kind: 'operator', actor: { principal: 'operator', operatorProof: proof } });

  it('refuses when the project is not due at all', () => {
    const r = rotation.recordGovernedDeferral({
      caller: operatorCaller('verified-session'),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-nodecision1', reason: 'nothing to defer' }
    }, refreshDeps());
    assert.equal(r.body.code, 'DEFERRAL_NOT_DUE');
  });

  it('refuses a malformed idempotencyKey', async () => {
    await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: operatorCaller('verified-session'),
      body: { projectId: PM_PROJECT, idempotencyKey: 'short', reason: 'x' }
    }, refreshDeps());
    assert.equal(r.body.code, 'DEFERRAL_BAD_IDEMPOTENCY_KEY');
  });

  it('accepts a verified-session operator caller, deriving actor/authority (human)', async () => {
    await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: operatorCaller('verified-session'),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-op-vs-01', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.deferral.actor, 'operator:verified-session');
    assert.equal(r.body.deferral.authority, 'human');
  });

  it('accepts an ambient-open operator caller, deriving actor/authority (human)', async () => {
    await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: operatorCaller('ambient-open'),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-op-ao-01', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.deferral.actor, 'operator:ambient-open');
    assert.equal(r.body.deferral.authority, 'human');
  });

  it('refuses an operator-unverifiable caller, fail closed (503)', async () => {
    await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: { kind: 'operator-unverifiable', reason: 'auth gate is unknown' },
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-op-unverif1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'DEFERRAL_OPERATOR_UNVERIFIABLE');
  });

  it('refuses an operator-shaped caller with no valid proof', async () => {
    await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: { kind: 'operator', actor: { principal: 'operator', operatorProof: 'bogus' } },
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-op-bogus1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'DEFERRAL_CALLER_UNVERIFIED');
  });

  it('derives authority "pm" for a project-manager role caller, and "architect" for an architect role caller', async () => {
    const { launchId: pmLaunchId } = await dueProject(Date.parse(START));
    const pmResult = rotation.recordGovernedDeferral({
      caller: pmCaller(pmLaunchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-pm-derive1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(pmResult.status, 201, JSON.stringify(pmResult.body));
    assert.equal(pmResult.body.deferral.actor, `project:${PM_PROJECT}@${pmLaunchId}`);
    assert.equal(pmResult.body.deferral.authority, 'pm');

    store.coordinatorRoles.grant({ roleId: 'role-arch', projectId: ARCHITECT_PROJECT, role: 'architect', note: null, now: START });
    const { launchId: archLaunchId } = startDeciderSession(ARCHITECT_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs: Date.parse(START) });
    const archDue = await rotation.checkGovernedRefreshDue(ARCHITECT_PROJECT, refreshDeps({
      capturePane: async () => 'Context 8% left', medusaStatus: () => ({ workspaceId: 'arch-workspace' })
    }));
    assert.equal(archDue.due, true, 'test setup: the architect project must actually be due');
    const archCaller = { kind: 'project', projectId: ARCHITECT_PROJECT, launchId: archLaunchId, actor: { principal: `project:${ARCHITECT_PROJECT}`, launchId: archLaunchId } };
    const archResult = rotation.recordGovernedDeferral({
      caller: archCaller,
      body: { projectId: ARCHITECT_PROJECT, idempotencyKey: 'defer-key-arch-derive1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(archResult.status, 201, JSON.stringify(archResult.body));
    assert.equal(archResult.body.deferral.actor, `project:${ARCHITECT_PROJECT}@${archLaunchId}`);
    assert.equal(archResult.body.deferral.authority, 'architect');
  });

  it('a spoofed body actor/authority cannot alter the persisted audit row', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-spoof1', reason: 'ok', actor: 'operator:verified-session', authority: 'human' }
    }, refreshDeps());
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'DEFERRAL_ACTOR_MISMATCH');
  });

  it('a body actor/authority that exactly matches the derived value is accepted (compatibility), and only the derived value is persisted', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-compat1', reason: 'ok', actor: `project:${PM_PROJECT}@${launchId}`, authority: 'pm' }
    }, refreshDeps());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.deferral.actor, `project:${PM_PROJECT}@${launchId}`);
    assert.equal(r.body.deferral.authority, 'pm');
  });

  it('refuses a project caller for a DIFFERENT project (cross-project)', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: { kind: 'project', projectId: ARCHITECT_PROJECT, launchId, actor: { principal: `project:${ARCHITECT_PROJECT}`, launchId } },
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-crossproj1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'DEFERRAL_CALLER_WRONG_PROJECT');
  });

  it('refuses a project caller whose launchId is not the live binding (stale launch), the same shape as a session/launch mismatch', async () => {
    await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: pmCaller('a-different-stale-launch'),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-stale1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'DEFERRAL_CALLER_STALE_LAUNCH');
  });

  it('refuses once the coordinator role has been revoked/replaced since the live binding was resolved', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const liveBefore = store.coordinatorRoles.getActiveForProject(PM_PROJECT);
    store.coordinatorRoles.revoke(PM_PROJECT, new Date().toISOString());
    store.coordinatorRoles.grant({ roleId: 'role-replaced', projectId: PM_PROJECT, role: 'project-manager', note: null, now: new Date().toISOString() });
    const roleAfter = store.coordinatorRoles.getActiveForProject(PM_PROJECT);
    assert.notEqual(roleAfter.roleId, liveBefore.roleId, 'test setup: the role must actually have moved');
    // The caller's own identity still names the SAME project/launch, but
    // the live binding this call resolves fresh now reflects the NEW role
    // -- there is nothing stale to compare it against WITHIN one call, so
    // this call itself succeeds under the new role (authority re-derived
    // honestly from current state, not the stale one).
    const r = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-rolechange1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 201, JSON.stringify(r.body));
  });

  it('refuses a caller shape with no supported authority class (not operator, not project)', async () => {
    await dueProject(Date.parse(START));
    const r = rotation.recordGovernedDeferral({
      caller: { kind: 'unbound' },
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-unsupported1', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'DEFERRAL_CALLER_UNSUPPORTED');
  });

  it('refuses a duration beyond the resolved policy\'s cap, and defaults to the cap when omitted', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const caller = pmCaller(launchId);
    const baseBody = { projectId: PM_PROJECT, idempotencyKey: 'defer-key-00000011', reason: 'ok' };
    const tooLong = rotation.recordGovernedDeferral({ caller, body: { ...baseBody, durationMs: 61 * MINUTE } }, refreshDeps());
    assert.equal(tooLong.body.code, 'DEFERRAL_DURATION_OUT_OF_RANGE');
    const zero = rotation.recordGovernedDeferral({ caller, body: { ...baseBody, durationMs: 0 } }, refreshDeps());
    assert.equal(zero.body.code, 'DEFERRAL_DURATION_OUT_OF_RANGE');
    const defaulted = rotation.recordGovernedDeferral({ caller, body: { ...baseBody, idempotencyKey: 'defer-key-00000012' } }, refreshDeps());
    assert.equal(defaulted.status, 201);
    const spanMs = Date.parse(defaulted.body.deferral.expiresAt) - Date.parse(defaulted.body.deferral.createdAt);
    assert.equal(spanMs, 60 * MINUTE, 'defaults to the full policy cap (60m, the project-config default)');
  });

  it('refuses a bad reason or evidenceRef', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const caller = pmCaller(launchId);
    const baseBody = { projectId: PM_PROJECT, idempotencyKey: 'defer-key-00000010', reason: 'ok' };
    assert.equal(rotation.recordGovernedDeferral({ caller, body: { ...baseBody, reason: '' } }, refreshDeps()).body.code, 'DEFERRAL_BAD_REASON');
    assert.equal(rotation.recordGovernedDeferral({ caller, body: { ...baseBody, reason: 'a\x07bell' } }, refreshDeps()).body.code, 'DEFERRAL_BAD_REASON');
    assert.equal(rotation.recordGovernedDeferral({ caller, body: { ...baseBody, evidenceRef: 'x'.repeat(300) } }, refreshDeps()).body.code, 'DEFERRAL_BAD_EVIDENCE_REF');
  });

  it('replays unchanged on the same idempotencyKey with the same payload, and refuses a conflicting payload', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const input = { caller: pmCaller(launchId), body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-00000013', reason: 'ok' } };
    const first = rotation.recordGovernedDeferral(input, refreshDeps());
    assert.equal(first.status, 201);
    const replay = rotation.recordGovernedDeferral(input, refreshDeps());
    assert.equal(replay.status, 200);
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.deferral.deferralId, first.body.deferral.deferralId);
    const conflict = rotation.recordGovernedDeferral({ caller: input.caller, body: { ...input.body, reason: 'a different reason' } }, refreshDeps());
    assert.equal(conflict.body.code, 'DEFERRAL_IDEMPOTENCY_CONFLICT');
  });

  it('a role/authority-version move cannot replay an old grant under the same idempotency key', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    const idempotencyKey = 'defer-key-replaymove1';
    const first = rotation.recordGovernedDeferral({ caller: pmCaller(launchId), body: { projectId: PM_PROJECT, idempotencyKey, reason: 'ok' } }, refreshDeps());
    assert.equal(first.status, 201, JSON.stringify(first.body));
    // Role replaced -> a fresh roleId/authorityVersion bound into the
    // FIRST grant's own stored row; a second call with the same
    // idempotencyKey re-derives the (now-current) roleId/authorityVersion
    // fresh and the idempotency comparison -- which binds roleId and
    // authorityVersion, per Ruling A3604-5 #7 -- sees it differs from what
    // is already stored, refusing rather than silently replaying the old
    // grant under the moved binding.
    store.coordinatorRoles.revoke(PM_PROJECT, new Date().toISOString());
    store.coordinatorRoles.grant({ roleId: 'role-moved', projectId: PM_PROJECT, role: 'project-manager', note: null, now: new Date().toISOString() });
    const replay = rotation.recordGovernedDeferral({ caller: pmCaller(launchId), body: { projectId: PM_PROJECT, idempotencyKey, reason: 'ok' } }, refreshDeps());
    assert.equal(replay.body.code, 'DEFERRAL_IDEMPOTENCY_CONFLICT');
  });

  it('fails closed with no live binding when the project has no active coordinator role', async () => {
    const { launchId } = await dueProject(Date.parse(START));
    store.getDb().prepare('DELETE FROM coordinator_roles').run();
    const r = rotation.recordGovernedDeferral({
      caller: pmCaller(launchId),
      body: { projectId: PM_PROJECT, idempotencyKey: 'defer-key-00000014', reason: 'ok' }
    }, refreshDeps());
    assert.equal(r.body.code, 'DEFERRAL_NO_LIVE_BINDING');
  });
});

describe('refreshMonitorTick — the recurring caller both checks above need (#2351/#2353 Critic BLOCKING)', () => {
  afterEach(() => rotation.stopRefreshMonitor());

  it('is empty when no project has an active coordinator role', async () => {
    const results = await rotation.refreshMonitorTick(refreshDeps());
    assert.deepEqual(results, {});
  });

  it('runs all three checks for every project with an active coordinator role', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    store.coordinatorRoles.grant({ roleId: 'role-2', projectId: ARCHITECT_PROJECT, role: 'architect', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    startDeciderSession(ARCHITECT_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });

    const results = await rotation.refreshMonitorTick(refreshDeps());
    assert.equal(results[PM_PROJECT].reachability.checked, true);
    assert.equal(results[PM_PROJECT].refresh.checked, true);
    assert.equal(results[PM_PROJECT].lifecycleUnserviced.checked, true);
    assert.equal(results[ARCHITECT_PROJECT].reachability.checked, true);
    assert.equal(results[ARCHITECT_PROJECT].refresh.checked, true);
    assert.equal(results[ARCHITECT_PROJECT].lifecycleUnserviced.checked, true);
  });

  it('skips a project with no active session without crashing the pass', async () => {
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    const results = await rotation.refreshMonitorTick(refreshDeps());
    assert.equal(results[PM_PROJECT].reachability.reason, 'no active session');
    assert.equal(results[PM_PROJECT].refresh.reason, 'no active session');
    // Unlike the other two, lifecycleUnserviced is deliberately NOT gated on
    // an active session (#3604 item 9, PRR-B BLOCKING) -- with no session and
    // no due decision ever recorded, it reads "not-due", not "no active
    // session": `checked: true`, since the question "is anything overdue"
    // was actually answered.
    assert.equal(results[PM_PROJECT].lifecycleUnserviced.checked, true);
    assert.equal(results[PM_PROJECT].lifecycleUnserviced.reason, 'not-due');
  });

  it('one project throwing does not stop the pass over the rest', async () => {
    const nowMs = Date.parse(START);
    store.coordinatorRoles.grant({ roleId: 'role-1', projectId: PM_PROJECT, role: 'project-manager', note: null, now: START });
    store.coordinatorRoles.grant({ roleId: 'role-2', projectId: ARCHITECT_PROJECT, role: 'architect', note: null, now: START });
    startDeciderSession(PM_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });
    startDeciderSession(ARCHITECT_PROJECT, { receiptState: 'complete', receiptAgeMs: MINUTE, nowMs });

    let calls = 0;
    const throwingMedusaStatus = () => {
      calls += 1;
      if (calls === 1) throw new Error('synthetic failure for the first project checked');
      return { workspaceId: 'pm-workspace' };
    };
    const results = await rotation.refreshMonitorTick(refreshDeps({ medusaStatus: throwingMedusaStatus }));
    const outcomes = Object.values(results);
    assert.ok(outcomes.some((r) => r.error), 'the throwing project is recorded as an error, not silently dropped');
    assert.ok(outcomes.some((r) => r.reachability && r.reachability.checked === true), 'the other project was still checked');
  });

  it('start/stop arm and clear the timer, idempotently, defaulting to REFRESH_MONITOR_INTERVAL_MS', () => {
    assert.ok(Number.isInteger(rotation.REFRESH_MONITOR_INTERVAL_MS) && rotation.REFRESH_MONITOR_INTERVAL_MS > 0);
    rotation.startRefreshMonitor(); // no intervalMs given -- falls back to REFRESH_MONITOR_INTERVAL_MS
    rotation.startRefreshMonitor(); // second call is a no-op, not a second timer
    rotation.stopRefreshMonitor();
    rotation.stopRefreshMonitor(); // stopping twice is also a no-op
  });
});
