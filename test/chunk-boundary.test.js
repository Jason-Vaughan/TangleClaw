'use strict';

// #1889 (v5.58.0 Wave 1 Car 58-C, Slice 1): durable chunk-boundary receipts
// and the next-dispatch admission gate, via `lib/chunk-boundary.js`. A fresh
// temp store per test -- real `chunk_boundary_receipts`/`chunk_boundary_events`
// rows, no mocks, mirroring `test/decision-routing.test.js`'s own harness.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const cb = require('../lib/chunk-boundary');
const launchSequence = require('../lib/launch-sequence');
const handoffPublication = require('../lib/handoff-publication');
const handoffLockfile = require('../lib/handoff-lockfile');
const { publishHandoff } = require('../lib/handoff-publish');
const controlState = require('../lib/control-state');

let tmpDir = null;
let project = null;
let legacyFixtureCounter = 0;

/** A minimal, fully-valid creation input; override per test. */
function validInput(overrides = {}) {
  return {
    projectId: project.id,
    train: 'v5.58.0',
    lane: 'TC-Lane-D',
    planRef: '.tangleclaw/plans/v5580-sprint-charter.md#car-58-c',
    builder: 'TC-Lane-D',
    assignmentId: 'asg-1',
    chunkNumber: 1,
    commitSha: 'a'.repeat(40),
    verificationReceipt: { suite: 'testament-small', passed: 100 },
    planCheckpoint: { step: 1 },
    reflectionComplete: true,
    childAccountingComplete: true,
    builderAcknowledged: true,
    ...overrides
  };
}

/** Drive a fresh receipt all the way to `ready_after_clear`, returning its id. */
function readyAfterClearReceipt(overrides = {}) {
  const created = cb.createChunkBoundaryReceipt(validInput(overrides));
  const id = created.receipt.receiptId;
  cb.markReadyToClear(id);
  cb.recordClearIntent(id, { targetSessionId: 1 });
  cb.recordClearOutcome(id, { outcome: 'success' });
  cb.acknowledgeReadyAfterClear(id);
  return id;
}

/** Seed the durable records accepted by the supported legacy reconciliation path. */
function legacyWrapFixture({ successorAssignmentId = null, handoffKind = 'final', wrapOutcome = 'complete', missingEvidence = [] } = {}) {
  const suffix = String(++legacyFixtureCounter);
  const coordinatorDir = path.join(tmpDir, `coordinator-${suffix}`);
  fs.mkdirSync(coordinatorDir);
  const coordinatorProject = store.projects.create({ name: `coordinator-${suffix}`, path: coordinatorDir, engine: 'codex' });
  const assignment = controlState.create(
    {
      projectId: project.id, requestId: `legacy-wrap-bridge-${suffix}`,
      authority: { lifecycle: [`project:${coordinatorProject.id}`] }
    },
    { principal: 'operator', operatorProof: 'verified-session' }
  ).assignment;

  const sourceLaunchId = launchSequence.mintLaunchId();
  const sourceSnapshot = launchSequence.buildSnapshot({
    launchId: sourceLaunchId, project, engineProfile: store.engines.get('codex'),
    applicability: { applicable: false, reason: 'legacy fixture' }, rendered: null, rules: []
  });
  const source = store.sessions.start({ projectId: project.id, engineId: 'codex', launchSequence: sourceSnapshot });
  const sourceSequence = store.launchSequences.getBySession(source.id);
  const sourceReadyDigest = 'source-ready-digest';
  store.launchSequences.markReady(sourceSequence.id, sourceSequence.revision, { schema: 'tc.ready/1' }, sourceReadyDigest);
  store.launchReadinessReceipts.emit({
    receiptId: `legacy-source-ready-${suffix}`, sequenceId: sourceSequence.id, launchId: sourceLaunchId,
    sessionId: source.id, projectId: project.id, assignmentId: assignment.assignmentId,
    revision: sourceSequence.revision, readyDigest: sourceReadyDigest
  });

  const publicationId = handoffPublication.newPublicationId();
  const wrapRunId = 'legacy-wrap-run';
  const now = new Date().toISOString();
  const doc = handoffPublication.buildHandoffDocument({
    publicationId, projectId: project.id, sessionId: source.id, wrapRunId, engineId: 'codex',
    kind: handoffKind, stagedAt: now,
    worktree: { path: project.path, toplevel: project.path, headSha: 'b'.repeat(40) },
    wrapOutcome, missingEvidence
  });
  const staged = handoffLockfile.writeStaged(project, doc);
  store.handoffs.stage({
    publicationId, projectId: project.id, sessionId: source.id, wrapRunId, kind: handoffKind,
    fileDigest: staged.digest, stagedAt: now
  });
  if (handoffKind === 'final') store.handoffs.bindLifecycleEligibility(publicationId, source.id, wrapRunId, now);
  else store.handoffs.markCheckpointComplete(publicationId, wrapRunId, now);
  store.getDb().prepare("UPDATE sessions SET status = 'wrapped' WHERE id = ?").run(source.id);
  const published = publishHandoff(project, publicationId);
  assert.equal(published.published, true, published.reason);

  const successorLaunchId = launchSequence.mintLaunchId();
  const successorSnapshot = launchSequence.buildSnapshot({
    launchId: successorLaunchId, project, engineProfile: store.engines.get('codex'),
    applicability: { applicable: false, reason: 'legacy fixture' }, rendered: null, rules: [],
    renderContext: { handoffResume: { publicationId, digest: staged.digest } }
  });
  const successor = store.sessions.start({ projectId: project.id, engineId: 'codex', launchSequence: successorSnapshot });
  controlState.rebind({ projectId: project.id, sessionId: successor.id, launchId: successorLaunchId });
  const successorSequence = store.launchSequences.getBySession(successor.id);
  const successorReadyDigest = 'successor-ready-digest';
  store.launchSequences.markReady(successorSequence.id, successorSequence.revision, { schema: 'tc.ready/1' }, successorReadyDigest);
  store.launchReadinessReceipts.emit({
    receiptId: `legacy-successor-ready-${suffix}`, sequenceId: successorSequence.id, launchId: successorLaunchId,
    sessionId: successor.id, projectId: project.id, assignmentId: successorAssignmentId || assignment.assignmentId,
    revision: successorSequence.revision, readyDigest: successorReadyDigest
  });

  return {
    assignment, coordinatorProject, publicationId, successor,
    input: { assignmentId: assignment.assignmentId, train: 'v5.58.0' },
    context: { callerCoordinatorProjectId: coordinatorProject.id }
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-chunk-boundary-'));
  store._setBasePath(tmpDir);
  store.init();
  const projDir = path.join(tmpDir, 'proj');
  fs.mkdirSync(projDir);
  project = store.projects.create({ name: 'proj', path: projDir, engine: 'codex' });
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('createChunkBoundaryReceipt — the one creation path, and what it refuses', () => {
  it('creates in prepare_clear with every field recorded', () => {
    const r = cb.createChunkBoundaryReceipt(validInput());
    assert.equal(r.ok, true);
    assert.equal(r.receipt.state, cb.STATES.PREPARE_CLEAR);
    assert.equal(r.receipt.builderAcknowledged, true);
    assert.equal(r.receipt.reflectionComplete, true);
    assert.equal(r.receipt.childAccountingComplete, true);
    assert.deepEqual(r.receipt.verificationReceipt, { suite: 'testament-small', passed: 100 });
    assert.deepEqual(r.receipt.planCheckpoint, { step: 1 });
    assert.equal(r.receipt.clearAttempts, 0);
    assert.equal(r.receipt.supersededAt, null);
  });

  it('replays idempotently on the same (project, assignment, chunk) triple', () => {
    const first = cb.createChunkBoundaryReceipt(validInput());
    const second = cb.createChunkBoundaryReceipt(validInput());
    assert.equal(second.replay, true);
    assert.equal(second.receipt.receiptId, first.receipt.receiptId);
  });

  it('a different chunk number for the same assignment creates a second receipt', () => {
    const first = cb.createChunkBoundaryReceipt(validInput({ chunkNumber: 1 }));
    const second = cb.createChunkBoundaryReceipt(validInput({ chunkNumber: 2 }));
    assert.notEqual(first.receipt.receiptId, second.receipt.receiptId);
  });

  for (const field of ['projectId', 'train', 'lane', 'planRef', 'builder', 'assignmentId', 'commitSha', 'verificationReceipt', 'planCheckpoint']) {
    it(`refuses creation when "${field}" is missing`, () => {
      const r = cb.createChunkBoundaryReceipt(validInput({ [field]: undefined }));
      assert.equal(r.ok, false);
      assert.match(r.code, /REQUIRED/);
    });
  }

  it('refuses a chunkNumber below 1', () => {
    const r = cb.createChunkBoundaryReceipt(validInput({ chunkNumber: 0 }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_CHUNK_NUMBER_INVALID');
  });

  it('refuses a commitSha that is not exactly 40 hex characters', () => {
    const r = cb.createChunkBoundaryReceipt(validInput({ commitSha: 'deadbeef' }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_COMMIT_INVALID');
  });

  it('never creates a row when reflectionComplete is not exactly true (incomplete evidence)', () => {
    for (const bad of [false, 'yes', 1, null]) {
      const r = cb.createChunkBoundaryReceipt(validInput({ reflectionComplete: bad }));
      assert.equal(r.ok, false, `reflectionComplete=${JSON.stringify(bad)} must be refused`);
      assert.equal(r.code, 'CHUNK_BOUNDARY_REFLECTION_INCOMPLETE');
    }
    assert.equal(cb.getReceiptForChunk(project.id, 'asg-1', 1), null, 'no partial row was ever written');
  });

  it('never creates a row when childAccountingComplete is not exactly true', () => {
    const r = cb.createChunkBoundaryReceipt(validInput({ childAccountingComplete: false }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_CHILD_ACCOUNTING_INCOMPLETE');
    assert.equal(cb.getReceiptForChunk(project.id, 'asg-1', 1), null);
  });

  it('the compaction non-completion invariant: a PM assertion alone (builderAcknowledged not exactly true) never creates a valid receipt', () => {
    for (const bad of [false, undefined, null, 'true', 1]) {
      const r = cb.createChunkBoundaryReceipt(validInput({ builderAcknowledged: bad }));
      assert.equal(r.ok, false, `builderAcknowledged=${JSON.stringify(bad)} must be refused`);
      assert.equal(r.code, 'CHUNK_BOUNDARY_NOT_ACKNOWLEDGED');
    }
    assert.equal(cb.getReceiptForChunk(project.id, 'asg-1', 1), null, 'no row was ever written without acknowledgment');
  });
});

describe('reconcileLegacyChunkBoundary — durable legacy wrap bridge', () => {
  it('reconciles a complete published final wrap consumed by a READY successor, idempotently', () => {
    const fixture = legacyWrapFixture();
    const first = cb.reconcileLegacyChunkBoundary(fixture.input, fixture.context);
    assert.equal(first.ok, true, first.message);
    assert.equal(first.receipt.state, cb.STATES.READY_AFTER_CLEAR);
    assert.equal(first.receipt.chunkNumber, 1);
    assert.equal(first.receipt.clearTargetSessionId, fixture.successor.id);
    assert.equal(first.receipt.commitSha, 'b'.repeat(40));
    assert.equal(first.receipt.verificationReceipt.legacyReconciliation.publicationId, fixture.publicationId);

    const replay = cb.reconcileLegacyChunkBoundary(fixture.input, fixture.context);
    assert.equal(replay.ok, true, replay.message);
    assert.equal(replay.replay, true);
    assert.equal(replay.receipt.receiptId, first.receipt.receiptId);
  });

  it('refuses narrative evidence and an incomplete successor boundary', () => {
    assert.equal(
      cb.reconcileLegacyChunkBoundary({ assignmentId: 'asg-1', train: 'v5.58.0', wrapSummary: 'complete' }).code,
      'CHUNK_BOUNDARY_NARRATIVE_EVIDENCE_REFUSED'
    );
    assert.equal(
      cb.reconcileLegacyChunkBoundary({ assignmentId: 'asg-missing', train: 'v5.58.0' }, { callerCoordinatorProjectId: project.id }).code,
      'CHUNK_BOUNDARY_ASSIGNMENT_NOT_ACTIVE'
    );
    const incompleteCoordinatorDir = path.join(tmpDir, 'incomplete-coordinator');
    fs.mkdirSync(incompleteCoordinatorDir);
    const incompleteCoordinator = store.projects.create({ name: 'incomplete-coordinator', path: incompleteCoordinatorDir, engine: 'codex' });
    const incompleteAssignment = controlState.create(
      {
        projectId: project.id, requestId: 'incomplete-target-check',
        authority: { lifecycle: [`project:${incompleteCoordinator.id}`] }
      },
      { principal: 'operator', operatorProof: 'verified-session' }
    ).assignment;
    assert.equal(
      cb.reconcileLegacyChunkBoundary(
        { assignmentId: incompleteAssignment.assignmentId, train: 'v5.58.0' },
        { callerCoordinatorProjectId: incompleteCoordinator.id }
      ).code,
      'CHUNK_BOUNDARY_SUCCESSOR_NOT_READY'
    );
    const unrelatedDir = path.join(tmpDir, 'unrelated-project');
    fs.mkdirSync(unrelatedDir);
    const unrelated = store.projects.create({ name: 'unrelated', path: unrelatedDir, engine: 'codex' });
    const unrelatedAssignment = controlState.create(
      { projectId: unrelated.id, requestId: 'unrelated-target-check', authority: {} },
      { principal: 'operator', operatorProof: 'verified-session' }
    ).assignment;
    assert.equal(
      cb.reconcileLegacyChunkBoundary(
        { assignmentId: unrelatedAssignment.assignmentId, train: 'v5.58.0' },
        { callerCoordinatorProjectId: project.id }
      ).code,
      'CHUNK_BOUNDARY_COORDINATOR_NOT_DELEGATED'
    );
  });

  it('refuses a READY receipt whose assignment evidence belongs to a different assignment', () => {
    const fixture = legacyWrapFixture({ successorAssignmentId: 'asg-unrelated-evidence' });
    const result = cb.reconcileLegacyChunkBoundary(fixture.input, fixture.context);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CHUNK_BOUNDARY_SUCCESSOR_NOT_READY');
  });

  it('refuses incomplete final-handoff evidence', () => {
    const incomplete = legacyWrapFixture({ wrapOutcome: 'degraded', missingEvidence: ['reflection'] });
    const incompleteResult = cb.reconcileLegacyChunkBoundary(incomplete.input, incomplete.context);
    assert.equal(incompleteResult.ok, false);
    assert.equal(incompleteResult.code, 'CHUNK_BOUNDARY_HANDOFF_EVIDENCE_INCOMPLETE');
  });

  it('refuses a published checkpoint as nonlegacy final-handoff evidence', () => {
    const checkpoint = legacyWrapFixture({ handoffKind: 'checkpoint' });
    const checkpointResult = cb.reconcileLegacyChunkBoundary(checkpoint.input, checkpoint.context);
    assert.equal(checkpointResult.ok, false);
    assert.equal(checkpointResult.code, 'CHUNK_BOUNDARY_HANDOFF_NOT_FINAL');
  });
});

describe('the clear-boundary state machine — PREPARE_CLEAR -> READY_TO_CLEAR -> CLEAR_INTENT_SENT -> READY_AFTER_CLEAR', () => {
  it('walks the full happy path', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;

    const r1 = cb.markReadyToClear(id);
    assert.equal(r1.ok, true);
    assert.equal(r1.receipt.state, cb.STATES.READY_TO_CLEAR);

    const r2 = cb.recordClearIntent(id, { targetSessionId: 7 });
    assert.equal(r2.ok, true);
    assert.equal(r2.receipt.state, cb.STATES.CLEAR_INTENT_SENT);
    assert.equal(r2.receipt.clearAttempts, 1);
    assert.equal(r2.receipt.clearTargetSessionId, 7);
    assert.ok(r2.receipt.clearIntentSentAt);

    const r3 = cb.recordClearOutcome(id, { outcome: 'success' });
    assert.equal(r3.ok, true);
    assert.equal(r3.receipt.state, cb.STATES.CLEAR_INTENT_SENT, 'outcome recording does not itself advance state');
    assert.equal(r3.receipt.clearOutcome, 'success');

    const r4 = cb.acknowledgeReadyAfterClear(id, { sessionGeneration: 'gen-abc' });
    assert.equal(r4.ok, true);
    assert.equal(r4.receipt.state, cb.STATES.READY_AFTER_CLEAR);
    assert.equal(r4.receipt.sessionGeneration, 'gen-abc');
    assert.ok(r4.receipt.readyAfterClearAt);
  });

  it('rejects skipping a state: recordClearIntent directly from prepare_clear', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const r = cb.recordClearIntent(created.receipt.receiptId, { targetSessionId: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_TRANSITION_INVALID');
  });

  it('rejects markReadyToClear a second time (already past prepare_clear)', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    cb.markReadyToClear(id);
    const r = cb.markReadyToClear(id);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_TRANSITION_INVALID');
  });

  it('rejects acknowledging re-entry before any clear outcome was ever recorded', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    cb.markReadyToClear(id);
    cb.recordClearIntent(id, { targetSessionId: 1 });
    const r = cb.acknowledgeReadyAfterClear(id);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_OUTCOME_NOT_SUCCESSFUL');
  });

  it('an "uncertain" or "failed" outcome is a visible HOLD, never auto-retried, and does not advance the state', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    cb.markReadyToClear(id);
    cb.recordClearIntent(id, { targetSessionId: 1 });
    const outcome = cb.recordClearOutcome(id, { outcome: 'uncertain', detail: 'pane read timed out' });
    assert.equal(outcome.receipt.state, cb.STATES.CLEAR_INTENT_SENT);
    const ack = cb.acknowledgeReadyAfterClear(id);
    assert.equal(ack.ok, false);
    assert.equal(ack.code, 'CHUNK_BOUNDARY_OUTCOME_NOT_SUCCESSFUL');
    // Nothing here moved it forward on its own -- confirmed by reading it fresh.
    assert.equal(cb.getChunkBoundaryReceipt(id).state, cb.STATES.CLEAR_INTENT_SENT);
  });

  it('a fresh recordClearIntent after "uncertain" is an explicit new attempt, counted', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    cb.markReadyToClear(id);
    cb.recordClearIntent(id, { targetSessionId: 1 });
    cb.recordClearOutcome(id, { outcome: 'uncertain' });
    const retry = cb.recordClearIntent(id, { targetSessionId: 1 });
    assert.equal(retry.ok, true);
    assert.equal(retry.receipt.clearAttempts, 2);
    assert.equal(retry.receipt.clearOutcome, null, 'the stale outcome is cleared by the new attempt');
  });

  it('recordClearOutcome refuses an unrecognized outcome value', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    cb.markReadyToClear(id);
    cb.recordClearIntent(id, { targetSessionId: 1 });
    const r = cb.recordClearOutcome(id, { outcome: 'maybe' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_OUTCOME_INVALID');
  });

  it('recordClearOutcome refuses to overwrite an already-recorded outcome with a DIFFERENT one, without a fresh clear-intent (PRR-A I-Gate Round 2)', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    cb.markReadyToClear(id);
    cb.recordClearIntent(id, { targetSessionId: 1 });
    cb.recordClearOutcome(id, { outcome: 'uncertain' });

    // Recording 'success' for the SAME attempt, with no fresh
    // recordClearIntent in between, must be refused -- otherwise
    // acknowledgeReadyAfterClear would admit a dispatch on an attempt that
    // never actually succeeded.
    const overwrite = cb.recordClearOutcome(id, { outcome: 'success' });
    assert.equal(overwrite.ok, false);
    assert.equal(overwrite.code, 'CHUNK_BOUNDARY_OUTCOME_ALREADY_RECORDED');
    assert.equal(cb.getChunkBoundaryReceipt(id).clearOutcome, 'uncertain', 'the original outcome is unchanged');

    // The exact same outcome recorded again is a harmless replay, not an
    // overwrite.
    const replay = cb.recordClearOutcome(id, { outcome: 'uncertain' });
    assert.equal(replay.ok, true);

    // A fresh clear-intent clears the way for a genuinely new outcome.
    cb.recordClearIntent(id, { targetSessionId: 1 });
    const fresh = cb.recordClearOutcome(id, { outcome: 'success' });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.receipt.clearOutcome, 'success');
  });

  it('recordClearOutcome refuses outside clear_intent_sent', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const r = cb.recordClearOutcome(created.receipt.receiptId, { outcome: 'success' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_TRANSITION_INVALID');
  });

  it('every transition function refuses an unknown receipt id', () => {
    assert.equal(cb.markReadyToClear('cbr_missing').code, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');
    assert.equal(cb.recordClearIntent('cbr_missing', { targetSessionId: 1 }).code, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');
    assert.equal(cb.recordClearOutcome('cbr_missing', { outcome: 'success' }).code, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');
    assert.equal(cb.acknowledgeReadyAfterClear('cbr_missing').code, 'CHUNK_BOUNDARY_RECEIPT_NOT_FOUND');
  });
});

describe('supersedeChunkBoundaryReceipt — the non-answer closure', () => {
  it('supersedes and blocks every further transition', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    const sup = cb.supersedeChunkBoundaryReceipt(id, { reason: 'duplicate dispatch, chunk re-planned' });
    assert.equal(sup.ok, true);
    assert.ok(sup.receipt.supersededAt);
    assert.equal(sup.receipt.supersededReason, 'duplicate dispatch, chunk re-planned');

    assert.equal(cb.markReadyToClear(id).code, 'CHUNK_BOUNDARY_SUPERSEDED');
  });

  it('replays idempotently once already superseded', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    const first = cb.supersedeChunkBoundaryReceipt(id, { reason: 'first reason' });
    const second = cb.supersedeChunkBoundaryReceipt(id, { reason: 'a different later reason' });
    assert.equal(second.replay, true);
    assert.equal(second.receipt.supersededReason, first.receipt.supersededReason, 'the original reason is kept, not overwritten by the replay');
  });

  it('refuses an empty reason', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const r = cb.supersedeChunkBoundaryReceipt(created.receipt.receiptId, { reason: '' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CHUNK_BOUNDARY_REASON_REQUIRED');
  });

  it('once superseded, a REPLACEMENT receipt for the same (project, assignment, chunk) can be created -- it is not permanently blocked (PRR-A I-Gate Round 2)', () => {
    const first = cb.createChunkBoundaryReceipt(validInput({ commitSha: 'a'.repeat(40) }));
    cb.supersedeChunkBoundaryReceipt(first.receipt.receiptId, { reason: 'duplicate dispatch, re-planned' });

    // A genuine re-attempt: same project/assignment/chunk, a different
    // (corrected) commit.
    const second = cb.createChunkBoundaryReceipt(validInput({ commitSha: 'b'.repeat(40) }));
    assert.equal(second.ok, true);
    assert.notEqual(second.receipt.receiptId, first.receipt.receiptId, 'a genuinely new row, not a replay of the dead one');
    assert.equal(second.receipt.commitSha, 'b'.repeat(40));

    // getReceiptForChunk resolves to the LIVE row, not the superseded one.
    const resolved = cb.getReceiptForChunk(project.id, 'asg-1', 1);
    assert.equal(resolved.receiptId, second.receipt.receiptId);
    assert.equal(resolved.supersededAt, null);

    // The next dispatch is no longer permanently HELD once the replacement
    // reaches ready_after_clear.
    cb.markReadyToClear(second.receipt.receiptId);
    cb.recordClearIntent(second.receipt.receiptId, { targetSessionId: 1 });
    cb.recordClearOutcome(second.receipt.receiptId, { outcome: 'success' });
    cb.acknowledgeReadyAfterClear(second.receipt.receiptId);
    const admit = cb.validateNextChunkDispatch({
      projectId: project.id, train: 'v5.58.0', lane: 'TC-Lane-D', builder: 'TC-Lane-D', assignmentId: 'asg-1', nextChunkNumber: 2
    });
    assert.equal(admit.ok, true);
    assert.equal(admit.receipt.receiptId, second.receipt.receiptId);
  });

  it('creating again while a LIVE receipt still exists for the same triple still replays into it, not a new row', () => {
    const first = cb.createChunkBoundaryReceipt(validInput());
    const second = cb.createChunkBoundaryReceipt(validInput());
    assert.equal(second.replay, true);
    assert.equal(second.receipt.receiptId, first.receipt.receiptId);
  });
});

describe('validateNextChunkDispatch — the admission gate', () => {
  const dispatchFor = (overrides = {}) => ({
    projectId: project.id, train: 'v5.58.0', lane: 'TC-Lane-D', builder: 'TC-Lane-D',
    assignmentId: 'asg-1', nextChunkNumber: 2, ...overrides
  });

  it('HOLDs missing-prior-receipt when no receipt exists at all for the assignment', () => {
    const r = cb.validateNextChunkDispatch(dispatchFor());
    assert.equal(r.ok, false);
    assert.equal(r.hold, true);
    assert.equal(r.reason, cb.HOLD_REASONS.MISSING_PRIOR_RECEIPT);
    assert.equal(r.receipt, null);
  });

  it('HOLDs missing-prior-receipt for nextChunkNumber=1 (there is no chunk 0)', () => {
    const r = cb.validateNextChunkDispatch(dispatchFor({ nextChunkNumber: 1 }));
    assert.equal(r.reason, cb.HOLD_REASONS.MISSING_PRIOR_RECEIPT);
  });

  it('HOLDs boundary-incomplete while the prior receipt has not reached ready_after_clear', () => {
    cb.createChunkBoundaryReceipt(validInput({ chunkNumber: 1 }));
    const r = cb.validateNextChunkDispatch(dispatchFor());
    assert.equal(r.reason, cb.HOLD_REASONS.BOUNDARY_INCOMPLETE);
    assert.ok(r.receipt, 'the incomplete receipt is still handed back, for diagnosis');
  });

  it('admits once the prior receipt is ready_after_clear', () => {
    readyAfterClearReceipt({ chunkNumber: 1 });
    const r = cb.validateNextChunkDispatch(dispatchFor());
    assert.equal(r.ok, true);
    assert.equal(r.receipt.chunkNumber, 1);
  });

  it('is idempotent across repeated calls with the same inputs', () => {
    readyAfterClearReceipt({ chunkNumber: 1 });
    const first = cb.validateNextChunkDispatch(dispatchFor());
    const second = cb.validateNextChunkDispatch(dispatchFor());
    assert.deepEqual(first, second);
  });

  it('HOLDs commit-mismatch when expectedPriorCommit disagrees with the receipt', () => {
    readyAfterClearReceipt({ chunkNumber: 1, commitSha: 'a'.repeat(40) });
    const r = cb.validateNextChunkDispatch(dispatchFor({ expectedPriorCommit: 'b'.repeat(40) }));
    assert.equal(r.reason, cb.HOLD_REASONS.COMMIT_MISMATCH);
  });

  it('admits when expectedPriorCommit matches, case-insensitively', () => {
    readyAfterClearReceipt({ chunkNumber: 1, commitSha: 'a'.repeat(40) });
    const r = cb.validateNextChunkDispatch(dispatchFor({ expectedPriorCommit: 'A'.repeat(40) }));
    assert.equal(r.ok, true);
  });

  it('HOLDs lane-mismatch when train/lane/builder disagrees with the receipt', () => {
    readyAfterClearReceipt({ chunkNumber: 1 });
    assert.equal(cb.validateNextChunkDispatch(dispatchFor({ lane: 'TC-Lane-WRONG' })).reason, cb.HOLD_REASONS.LANE_MISMATCH);
    assert.equal(cb.validateNextChunkDispatch(dispatchFor({ builder: 'TC-Lane-WRONG' })).reason, cb.HOLD_REASONS.LANE_MISMATCH);
    assert.equal(cb.validateNextChunkDispatch(dispatchFor({ train: 'v9.9.9' })).reason, cb.HOLD_REASONS.LANE_MISMATCH);
  });

  it('HOLDs receipt-stale once the receipt is older than maxAgeMs', () => {
    readyAfterClearReceipt({ chunkNumber: 1 });
    const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const r = cb.validateNextChunkDispatch(dispatchFor(), { maxAgeMs: 1000, now: farFuture });
    assert.equal(r.reason, cb.HOLD_REASONS.RECEIPT_STALE);
  });

  it('HOLDs receipt-superseded once the prior receipt was superseded', () => {
    const id = readyAfterClearReceipt({ chunkNumber: 1 });
    cb.supersedeChunkBoundaryReceipt(id, { reason: 're-planned' });
    const r = cb.validateNextChunkDispatch(dispatchFor());
    assert.equal(r.reason, cb.HOLD_REASONS.RECEIPT_SUPERSEDED);
  });

  it('every HOLD_REASONS code has a meaning in HOLD_MEANINGS', () => {
    for (const code of Object.values(cb.HOLD_REASONS)) {
      assert.ok(cb.HOLD_MEANINGS[code], `HOLD_MEANINGS is missing an entry for "${code}"`);
    }
  });
});

describe('roleProjectionLines / protocolDigest — the versioned role projection', () => {
  it('both formats carry the same version and digest', () => {
    const md = cb.roleProjectionLines('md');
    const comment = cb.roleProjectionLines('comment');
    assert.match(md[0], new RegExp(`v${cb.PROTOCOL_VERSION.replace(/\./g, '\\.')}`));
    assert.ok(md.some((l) => l.includes(cb.protocolDigest())), 'md carries the digest');
    assert.ok(comment.some((l) => l.includes(cb.protocolDigest())), 'comment carries the same digest');
  });

  it('the digest is stable across calls and does not recurse', () => {
    assert.equal(cb.protocolDigest(), cb.protocolDigest());
    assert.equal(cb.protocolDigest().length, 12);
  });

  it('covers both the Project Manager and the Builder in one block (no first-class role field exists yet)', () => {
    const text = cb.roleProjectionLines('md').join('\n');
    assert.match(text, /Project Manager/);
    assert.match(text, /Builder/);
  });

  it('DEFAULT_MAX_RECEIPT_AGE_MS is the default validateNextChunkDispatch actually uses', () => {
    assert.equal(cb.DEFAULT_MAX_RECEIPT_AGE_MS, 24 * 60 * 60 * 1000);
    readyAfterClearReceipt({ chunkNumber: 1 });
    const justInside = new Date(Date.now() + cb.DEFAULT_MAX_RECEIPT_AGE_MS - 1000).toISOString();
    const r = cb.validateNextChunkDispatch(
      { projectId: project.id, train: 'v5.58.0', lane: 'TC-Lane-D', builder: 'TC-Lane-D', assignmentId: 'asg-1', nextChunkNumber: 2 },
      { now: justInside }
    );
    assert.equal(r.ok, true, 'still fresh just inside the default bound, with no maxAgeMs override');
  });
});

describe('seams -- _internal, CLEAR_OUTCOMES, ensureChunkBoundarySchema', () => {
  it('_internal.now/_internal.id are the actual clock/id source a receipt is created with', () => {
    const realNow = cb._internal.now;
    const realId = cb._internal.id;
    cb._internal.now = () => '2026-01-01T00:00:00.000Z';
    cb._internal.id = () => 'cbr_fixed-test-id';
    try {
      const r = cb.createChunkBoundaryReceipt(validInput());
      assert.equal(r.receipt.receiptId, 'cbr_fixed-test-id');
      assert.equal(r.receipt.createdAt, '2026-01-01T00:00:00.000Z');
      assert.equal(r.receipt.updatedAt, '2026-01-01T00:00:00.000Z');
    } finally {
      cb._internal.now = realNow;
      cb._internal.id = realId;
    }
  });

  it('CLEAR_OUTCOMES is the exact set recordClearOutcome accepts', () => {
    const created = cb.createChunkBoundaryReceipt(validInput());
    const id = created.receipt.receiptId;
    cb.markReadyToClear(id);
    cb.recordClearIntent(id, { targetSessionId: 1 });
    for (const outcome of cb.CLEAR_OUTCOMES) {
      // Each is independently valid as a value, even outside its one
      // reachable state here -- the invalid-value rejection is covered
      // separately above.
      assert.ok(['success', 'uncertain', 'failed'].includes(outcome));
    }
    const r = cb.recordClearOutcome(id, { outcome: cb.CLEAR_OUTCOMES[0] });
    assert.equal(r.ok, true);
    assert.equal(r.receipt.clearOutcome, cb.CLEAR_OUTCOMES[0]);
  });

  it('ensureChunkBoundarySchema is idempotent and leaves a usable table behind', () => {
    const db = store.getDb();
    cb.ensureChunkBoundarySchema(db);
    cb.ensureChunkBoundarySchema(db); // second call, same handle: must not throw or re-run DDL oddly
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chunk_boundary_receipts'").get();
    assert.ok(row, 'the table exists after ensureChunkBoundarySchema runs directly');
  });
});
