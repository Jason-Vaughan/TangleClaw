'use strict';

// #3569 / Charter R6 §1.3: a landed PR may release only the exact, latest
// Builder receipt that is waiting on that PR, with a live assignment/launch,
// checkout metadata, fresh at-rest observation and an atomic compare-and-set.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const workload = require('../lib/workload');
const nudge = require('../lib/workload-nudge');
const sessions = require('../lib/sessions');
const sessionFinalize = require('../lib/session-finalize');
const { bindProject } = require('./_shared-docs-callers');

const PR = 3569;
const HEAD = 'a'.repeat(40);
const LANDED = 'b'.repeat(40);
const WORKSPACE = 'workspace-builder-3569';

let tmpDir;
let realLaneContext;
let realWorkspaceId;
let realSendMessage;
let realLaunchTransaction;
let realLifecycle = [];
let lifecycleSpies = [];

function project(name) {
  const projectPath = path.join(tmpDir, name);
  fs.mkdirSync(projectPath);
  return store.projects.create({ name, path: projectPath, engine: 'claude' });
}

async function readyReceipt({ pr = PR, head = HEAD, branch = 'feat/3569-merge-queue-builder-release', waitKind = 'merge' } = {}) {
  const p = project(`builder-${Math.random().toString(16).slice(2)}`);
  const b = bindProject(p);
  const assignmentId = `assignment-3569-${Math.random().toString(16).slice(2)}`;
  store.control.insertAssignment({
    assignment_id: assignmentId, project_id: p.id, issue_ref: `#${PR}`, authority_json: '{}',
    bound_session_id: b.sessionId, bound_launch_id: b.launchId,
    state: 'active', state_generation: 1, created_by_kind: 'operator'
  });
  store.control.insertEvent({
    event_id: `event-${Math.random().toString(16).slice(2)}`, assignment_id: assignmentId,
    kind: 'create', state_generation: 1, issuer_principal: 'operator', reason_code: 'created',
    request_id: `request-${Math.random().toString(16).slice(2)}`
  });
  // Control events have second precision. Use the store's injected clock to
  // make the receipt one second newer without a wall-clock sleep.
  const event = store.control.latestStateEvent(assignmentId);
  const releaseNowMs = Date.parse(event.created_at.replace(' ', 'T') + 'Z') + 1000;
  const receipt = store.workloadReceipts.append({
    project_id: p.id, session_id: b.sessionId, launch_id: b.launchId, assignment_id: assignmentId,
    state: 'waiting-external', clearance: 'do-not-clear', summary: `Waiting for PR #${pr}`,
    wait_kind: waitKind, wait_detail: `PR #${pr}`, refs_json: JSON.stringify({ issues: [PR], prs: [pr], tasks: [], assignmentGeneration: 1 }),
    branch, head_sha: head, source: 'tc-cli', received_at: new Date(releaseNowMs).toISOString()
  }, { minIntervalMs: 0, nowMs: releaseNowMs }).row;
  return { project: p, binding: b, receipt, assignmentId, releaseNowMs };
}

function contextFor({ activity = 'at-rest', receiptId = null } = {}) {
  return (session) => {
    const latest = store.workloadReceipts.latestForLaunch(store.launchSequences.getBySession(session.id).launchId);
    return {
      launchId: latest.launch_id,
      receiptId: receiptId === null ? latest.receipt_id : receiptId,
      lane: {
        engine: {
          activity, provenance: 'engine-observed', ageSeconds: 1,
          observedAt: new Date().toISOString(), reason: 'test-at-rest'
        }
      }
    };
  };
}

function receiptCount(launchId) {
  return store.workloadReceipts.listForLaunch(launchId).length;
}

describe('merge queue releases the exact Builder merge-wait receipt (#3569)', () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-merge-queue-builder-release-'));
    store._setBasePath(tmpDir);
    store.init();
    realLaneContext = workload._mergeReleaseInternals.laneContext;
    realWorkspaceId = workload._mergeReleaseInternals.workspaceId;
    realSendMessage = workload._mergeReleaseInternals.sendMessage;
    realLaunchTransaction = store.launchSequences.transaction;
    workload._mergeReleaseInternals.workspaceId = () => WORKSPACE;
    workload._mergeReleaseInternals.sendMessage = async () => ({ status: 'sent', id: 'message-1' });

    const watchedModules = [sessions, sessionFinalize];
    for (const mod of watchedModules) {
      for (const name of Object.keys(mod)) {
        if (!/clear|final|stop|restart|launch|wrap/i.test(name) || typeof mod[name] !== 'function') continue;
        const original = mod[name];
        lifecycleSpies.push(() => { mod[name] = original; });
        mod[name] = (...args) => {
          realLifecycle.push(name);
          return original(...args);
        };
      }
    }
  });

  after(() => {
    workload._mergeReleaseInternals.laneContext = realLaneContext;
    workload._mergeReleaseInternals.workspaceId = realWorkspaceId;
    workload._mergeReleaseInternals.sendMessage = realSendMessage;
    store.launchSequences.transaction = realLaunchTransaction;
    for (const restore of lifecycleSpies) restore();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('atomically appends an AVAILABLE release receipt for the exact latest PR wait and notifies the Builder', async () => {
    const { project: p, binding: b, receipt, releaseNowMs } = await readyReceipt();
    const notices = [];
    workload._mergeReleaseInternals.laneContext = contextFor();
    workload._mergeReleaseInternals.sendMessage = async (message) => { notices.push(message); return { status: 'sent' }; };

    const result = await workload.releaseMergedPrReceipt({
      projectId: p.id, launchId: b.launchId, prNumber: PR, headSha: HEAD, landedSha: LANDED
    }, { nowMs: releaseNowMs + 1 });

    assert.equal(result.released, true);
    assert.equal(result.notified, true);
    assert.equal(receiptCount(b.launchId), 2);
    const latest = store.workloadReceipts.latestForLaunch(b.launchId);
    assert.equal(latest.seq, receipt.seq + 1);
    assert.equal(latest.assignment_id, receipt.assignment_id);
    assert.equal(latest.state, 'complete');
    assert.equal(latest.clearance, 'safe-to-clear');
    assert.equal(latest.wait_kind, null);
    assert.equal(latest.branch, receipt.branch);
    assert.equal(latest.head_sha, HEAD);
    assert.match(latest.summary, /PR #3569 merged/);
    assert.equal(notices.length, 1);
    assert.match(notices[0].message, /PR #3569 merged/);
    assert.match(notices[0].message, /No clear, stop, finalize or relaunch was performed/);
  });

  it('leaves the receipt unchanged when the assignment generation changes after its wait receipt', async () => {
    const { project: p, binding: b, assignmentId, receipt, releaseNowMs } = await readyReceipt();
    workload._mergeReleaseInternals.laneContext = contextFor();
    const getAssignment = store.control.getAssignment;
    const latestStateEvent = store.control.latestStateEvent;
    store.control.getAssignment = (id) => id === assignmentId
      ? { ...getAssignment.call(store.control, id), state_generation: 2 }
      : getAssignment.call(store.control, id);
    store.control.latestStateEvent = (id) => id === assignmentId
      ? { ...latestStateEvent.call(store.control, id), state_generation: 2,
        created_at: new Date(Date.parse(receipt.received_at) + 1000).toISOString().replace('T', ' ').slice(0, 19) }
      : latestStateEvent.call(store.control, id);
    const before = receiptCount(b.launchId);

    const result = await workload.releaseMergedPrReceipt({ projectId: p.id, launchId: b.launchId, prNumber: PR, headSha: HEAD, landedSha: LANDED }, { nowMs: releaseNowMs + 1 });
    store.control.getAssignment = getAssignment;
    store.control.latestStateEvent = latestStateEvent;

    assert.equal(result.released, false);
    assert.equal(receiptCount(b.launchId), before);
    assert.equal(store.workloadReceipts.latestForLaunch(b.launchId).state, 'waiting-external');
  });

  it('rejects a stale generation receipt appended after the assignment generation changes', async () => {
    const stale = await readyReceipt();
    const { project: p, binding: b, assignmentId, receipt, releaseNowMs } = stale;
    workload._mergeReleaseInternals.laneContext = contextFor();
    const getAssignment = store.control.getAssignment;
    const latestStateEvent = store.control.latestStateEvent;
    store.control.getAssignment = (id) => id === assignmentId
      ? { ...getAssignment.call(store.control, id), state_generation: 2 }
      : getAssignment.call(store.control, id);
    store.control.latestStateEvent = (id) => id === assignmentId
      ? { ...latestStateEvent.call(store.control, id), state_generation: 2,
        created_at: new Date(releaseNowMs).toISOString().replace('T', ' ').slice(0, 19) }
      : latestStateEvent.call(store.control, id);

    // Simulate a writer that resolved generation 1, then appended its stale
    // PR wait after generation 2 became current.
    const staleReceipt = store.workloadReceipts.append({
      project_id: p.id, session_id: b.sessionId, launch_id: b.launchId, assignment_id: assignmentId,
      state: 'waiting-external', clearance: 'do-not-clear', summary: 'stale PR wait',
      wait_kind: 'merge', wait_detail: `PR #${PR}`,
      refs_json: JSON.stringify({ issues: [PR], prs: [PR], tasks: [], assignmentGeneration: 1 }),
      branch: receipt.branch, head_sha: receipt.head_sha, source: 'tc-cli',
      received_at: new Date(releaseNowMs + 1000).toISOString()
    }, { minIntervalMs: 0, nowMs: releaseNowMs + 1000 }).row;
    const before = receiptCount(b.launchId);
    const result = await workload.releaseMergedPrReceipt({
      projectId: p.id, launchId: b.launchId, prNumber: PR, headSha: HEAD, landedSha: LANDED
    }, { nowMs: releaseNowMs + 2000 });
    store.control.getAssignment = getAssignment;
    store.control.latestStateEvent = latestStateEvent;

    assert.ok(staleReceipt.receipt_id);
    assert.equal(result.released, false);
    assert.equal(receiptCount(b.launchId), before);
    assert.equal(store.workloadReceipts.latestForLaunch(b.launchId).state, 'waiting-external');
  });

  it('refuses a different PR or non-at-rest Builder without changing the receipt', async () => {
    const { project: p, binding: b, releaseNowMs } = await readyReceipt();
    workload._mergeReleaseInternals.laneContext = contextFor();
    const before = receiptCount(b.launchId);
    const wrongPr = await workload.releaseMergedPrReceipt({ projectId: p.id, launchId: b.launchId, prNumber: PR + 1, headSha: HEAD, landedSha: LANDED }, { nowMs: releaseNowMs + 1 });
    assert.equal(wrongPr.released, false);
    assert.equal(receiptCount(b.launchId), before);

    workload._mergeReleaseInternals.laneContext = contextFor({ activity: 'busy' });
    const busy = await workload.releaseMergedPrReceipt({ projectId: p.id, launchId: b.launchId, prNumber: PR, headSha: HEAD, landedSha: LANDED }, { nowMs: releaseNowMs + 1 });
    assert.equal(busy.released, false);
    assert.equal(receiptCount(b.launchId), before);
    assert.equal(store.workloadReceipts.latestForLaunch(b.launchId).state, 'waiting-external');
  });

  it('fails closed when checkout metadata is missing and when a newer receipt wins the CAS', async () => {
    const missing = await readyReceipt({ branch: null });
    workload._mergeReleaseInternals.laneContext = contextFor();
    const beforeMissing = receiptCount(missing.binding.launchId);
    const missingResult = await workload.releaseMergedPrReceipt({
      projectId: missing.project.id, launchId: missing.binding.launchId, prNumber: PR, headSha: HEAD, landedSha: LANDED
    }, { nowMs: missing.releaseNowMs + 1 });
    assert.equal(missingResult.released, false);
    assert.equal(receiptCount(missing.binding.launchId), beforeMissing);

    const racing = await readyReceipt();
    workload._mergeReleaseInternals.laneContext = contextFor();
    store.launchSequences.transaction = (fn) => {
      store.launchSequences.transaction = realLaunchTransaction;
      store.workloadReceipts.append({
        project_id: racing.project.id, session_id: racing.binding.sessionId, launch_id: racing.binding.launchId,
        assignment_id: racing.assignmentId, state: 'working', clearance: 'do-not-clear', summary: 'newer Builder work',
        wait_kind: null, wait_detail: null, refs_json: JSON.stringify({ issues: [], prs: [], tasks: [], assignmentGeneration: 1 }),
        branch: racing.receipt.branch, head_sha: racing.receipt.head_sha, source: 'tc-cli', received_at: new Date().toISOString()
      }, { minIntervalMs: 0, nowMs: Date.now() });
      return realLaunchTransaction(fn);
    };
    const raced = await workload.releaseMergedPrReceipt({
      projectId: racing.project.id, launchId: racing.binding.launchId, prNumber: PR, headSha: HEAD, landedSha: LANDED
    }, { nowMs: racing.releaseNowMs + 1 });
    assert.equal(raced.released, false);
    assert.equal(store.workloadReceipts.latestForLaunch(racing.binding.launchId).state, 'working');
    assert.equal(receiptCount(racing.binding.launchId), 2);
  });

  it('keeps lifecycle methods out of the merge release path', async () => {
    const { project: p, binding: b, releaseNowMs } = await readyReceipt();
    realLifecycle = [];
    workload._mergeReleaseInternals.laneContext = contextFor();
    const result = await workload.releaseMergedPrReceipt({ projectId: p.id, launchId: b.launchId, prNumber: PR, headSha: HEAD, landedSha: LANDED }, { nowMs: releaseNowMs + 1 });
    assert.equal(result.released, true);
    assert.deepEqual(realLifecycle, []);
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'merge-queue.js'), 'utf8');
    assert.match(source, /releaseMergedPrReceipt/);
    assert.doesNotMatch(source, /require\(['"]\.\/session-finalize['"]\)|require\(['"]\.\/sessions['"]\)/);
  });
});
