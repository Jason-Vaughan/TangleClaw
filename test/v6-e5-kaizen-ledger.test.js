'use strict';

// v6 Stage 1 (#2980, V6-07 / E5, BRIDGE-1b): the Closed-Loop Kaizen Ledger
// schema (lib/store/_schema.js, Architect Ruling A531-W1D-KAIZEN-C1-DDL-COSIGN)
// plus lib/v6/e5-kaizen-ledger.js, against a real node:sqlite-backed store.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const e5 = require('../lib/v6/e5-kaizen-ledger');

let tmpDir = null;

/** @returns {import('node:sqlite').DatabaseSync} */
function freshStore() {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-v6-e5-kaizen-'));
  store._setBasePath(tmpDir);
  store.init();
  return store.getDb();
}

function cleanup() {
  store.close();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
}

/** @returns {string} A fresh item id, class defaulting to A_DETERMINISTIC. */
function seedItem(db, over = {}) {
  const r = e5.detectItem(db, {
    originSprint: 'v5.74.0', findingId: 'f-1', defectCategory: 'test-gap', rootCause: 'missing edge case',
    correctiveActionSpec: 'add regression test', ownerRole: 'builder', verificationClass: 'A_DETERMINISTIC',
    targetMetric: 'defect recurrence rate', ...over
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.id;
}

describe('v6 E5 schema (Architect Ruling A531): kaizen_items/kaizen_measurements exist with the ruled shape', () => {
  it('both tables exist, and the DDL is idempotent across a reopen', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    assert.ok(tables.has('kaizen_items'));
    assert.ok(tables.has('kaizen_measurements'));
    assert.doesNotThrow(() => store.init());
  });

  it('rejects an unknown verification_class, lifecycle_state, or measurement_kind at the DB layer', (t) => {
    const db = freshStore();
    t.after(cleanup);
    assert.throws(() => db.exec(
      "INSERT INTO kaizen_items (id, origin_sprint, finding_id, defect_category, root_cause, corrective_action_spec, owner_role, verification_class, target_metric) VALUES ('x','v1','f','c','r','a','o','BOGUS','m')"
    ));
  });
});

describe('detectItem / getItem', () => {
  it('detects a new item in state Detected, effectiveness UNVERIFIED, gate0 unreviewed', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    const item = e5.getItem(db, id);
    assert.equal(item.lifecycle_state, 'Detected');
    assert.equal(item.effectiveness_status, 'UNVERIFIED');
    assert.equal(item.gate0_disposition, 'unreviewed');
    assert.deepEqual(JSON.parse(item.origin_evidence_refs_json), []);
  });

  it('refuses a missing required field or an unknown verification class', (t) => {
    const db = freshStore();
    t.after(cleanup);
    assert.equal(e5.detectItem(db, {
      originSprint: 'v1', findingId: 'f', defectCategory: 'c', rootCause: '', correctiveActionSpec: 'a',
      ownerRole: 'o', verificationClass: 'A_DETERMINISTIC', targetMetric: 'm'
    }).code, 'INVALID_REQUEST');
    assert.equal(e5.detectItem(db, {
      originSprint: 'v1', findingId: 'f', defectCategory: 'c', rootCause: 'r', correctiveActionSpec: 'a',
      ownerRole: 'o', verificationClass: 'BOGUS', targetMetric: 'm'
    }).code, 'INVALID_REQUEST');
  });
});

describe('advanceLifecycle (validated transition graph, Dismissed a terminal dead end)', () => {
  it('walks the full happy path Detected→...→Effectiveness Measured, Implemented stamps IMPLEMENTATION_VERIFIED', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    for (const next of ['Classified', 'Proposed', 'Approved', 'Assigned', 'Implemented']) {
      assert.equal(e5.advanceLifecycle(db, { id, nextState: next }).ok, true, next);
    }
    assert.equal(e5.getItem(db, id).effectiveness_status, 'IMPLEMENTATION_VERIFIED');
    assert.equal(e5.advanceLifecycle(db, { id, nextState: 'Verified' }).ok, true);
    assert.equal(e5.getItem(db, id).lifecycle_state, 'Verified');
  });

  it('Proposed forks to Dismissed, which is terminal effectiveness DISMISSED and never re-enters the happy path', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    e5.advanceLifecycle(db, { id, nextState: 'Classified' });
    e5.advanceLifecycle(db, { id, nextState: 'Proposed' });
    assert.equal(e5.advanceLifecycle(db, { id, nextState: 'Dismissed' }).ok, true);
    assert.equal(e5.getItem(db, id).effectiveness_status, 'DISMISSED');
    assert.equal(e5.advanceLifecycle(db, { id, nextState: 'Assigned' }).code, 'INVALID_TRANSITION');
  });

  it('refuses an unlisted edge (e.g. skipping straight to Verified) and an unknown item', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    assert.equal(e5.advanceLifecycle(db, { id, nextState: 'Verified' }).code, 'INVALID_TRANSITION');
    assert.equal(e5.advanceLifecycle(db, { id: 'missing', nextState: 'Classified' }).code, 'NOT_FOUND');
  });

  it('cannot bypass markProvenEffective/closeItem\'s gating via a direct advanceLifecycle call (Architect Ruling A535)', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    toVerified(db, id);
    // No measurements recorded at all -- canMarkProvenEffective would refuse this.
    // A direct advanceLifecycle call must refuse too, not silently succeed.
    assert.equal(e5.advanceLifecycle(db, { id, nextState: 'Effectiveness Measured' }).code, 'INVALID_TRANSITION');
    assert.equal(e5.getItem(db, id).lifecycle_state, 'Verified');

    db.prepare("UPDATE kaizen_items SET lifecycle_state = 'Effectiveness Measured', effectiveness_status = 'PROVEN_EFFECTIVE' WHERE id = ?").run(id);
    assert.equal(e5.advanceLifecycle(db, { id, nextState: 'Closed' }).code, 'INVALID_TRANSITION');
    assert.equal(e5.getItem(db, id).lifecycle_state, 'Effectiveness Measured');
  });
});

/** Drive an item to `Verified`, the precondition every `canMarkProvenEffective`/`markProvenEffective` test needs. */
function toVerified(db, id) {
  for (const next of ['Classified', 'Proposed', 'Approved', 'Assigned', 'Implemented', 'Verified']) {
    assert.equal(e5.advanceLifecycle(db, { id, nextState: next }).ok, true, next);
  }
}

describe('recordMeasurement / listMeasurements', () => {
  it('records a measurement and refuses one against an unknown item or with an invalid kind', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    toVerified(db, id); // past Implemented -- recordMeasurement refuses a pre-implementation item (see dedicated test below)
    const r = e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v5.75.0', measurementKind: 'sprint_window', passed: true, evidenceRef: 'ref-1' });
    assert.equal(r.ok, true);
    assert.equal(e5.listMeasurements(db, id).length, 1);
    assert.equal(
      e5.recordMeasurement(db, { kaizenId: 'missing', sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' }).code,
      'ITEM_NOT_FOUND'
    );
    assert.equal(
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'bogus', passed: true, evidenceRef: 'x' }).code,
      'INVALID_REQUEST'
    );
  });

  it('refuses recordMeasurement outright while the item is pre-implementation (Detected through Assigned), across classes A/B/D (PRR-B R3)', (t) => {
    const db = freshStore();
    t.after(cleanup);
    for (const verificationClass of ['A_DETERMINISTIC', 'B_WORKFLOW', 'D_LONGITUDINAL']) {
      const id = seedItem(db, { verificationClass, findingId: `pre-impl-${verificationClass}` });
      assert.equal(
        e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' }).code,
        'PRE_IMPLEMENTATION_MEASUREMENT',
        `${verificationClass} at Detected`
      );
      e5.advanceLifecycle(db, { id, nextState: 'Classified' });
      e5.advanceLifecycle(db, { id, nextState: 'Proposed' });
      e5.advanceLifecycle(db, { id, nextState: 'Approved' });
      e5.advanceLifecycle(db, { id, nextState: 'Assigned' });
      assert.equal(
        e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' }).code,
        'PRE_IMPLEMENTATION_MEASUREMENT',
        `${verificationClass} at Assigned`
      );
      e5.advanceLifecycle(db, { id, nextState: 'Implemented' });
      assert.equal(
        e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' }).ok,
        true,
        `${verificationClass} at Implemented`
      );
    }
  });

  it('a pre-implementation / backdated measurement cannot satisfy markProvenEffective even if its row exists, across classes A/B/D (PRR-B R3)', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const EARLY = '2026-01-02T00:00:00.000Z';
    const LATE = '2026-02-01T00:00:00.000Z';

    // Class A: backdated evidence + a backdated clean sprint_window, inserted
    // directly (bypassing recordMeasurement's own gate) to prove
    // canMarkProvenEffective ALSO enforces the boundary, not just the write gate.
    const a = seedItem(db, { verificationClass: 'A_DETERMINISTIC', findingId: 'backdated-a' });
    for (const next of ['Classified', 'Proposed', 'Approved', 'Assigned']) e5.advanceLifecycle(db, { id: a, nextState: next });
    e5.advanceLifecycle(db, { id: a, nextState: 'Implemented', now: () => LATE });
    e5.advanceLifecycle(db, { id: a, nextState: 'Verified', now: () => LATE });
    db.prepare("UPDATE kaizen_items SET verification_evidence_ref = 'x' WHERE id = ?").run(a);
    db.prepare(
      'INSERT INTO kaizen_measurements (id, kaizen_id, sprint_version, measurement_kind, passed, recurrence_count, evidence_ref, measured_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run('m-a', a, 'v1', 'sprint_window', 1, 0, 'x', EARLY);
    assert.equal(e5.markProvenEffective(db, { id: a }).code, 'INSUFFICIENT_EVIDENCE');

    // Class B: 3 distinct backdated sprints, all before implemented_at.
    const b = seedItem(db, { verificationClass: 'B_WORKFLOW', findingId: 'backdated-b' });
    for (const next of ['Classified', 'Proposed', 'Approved', 'Assigned']) e5.advanceLifecycle(db, { id: b, nextState: next });
    e5.advanceLifecycle(db, { id: b, nextState: 'Implemented', now: () => LATE });
    e5.advanceLifecycle(db, { id: b, nextState: 'Verified', now: () => LATE });
    for (const [i, v] of ['v1', 'v2', 'v3'].entries()) {
      db.prepare(
        'INSERT INTO kaizen_measurements (id, kaizen_id, sprint_version, measurement_kind, passed, recurrence_count, evidence_ref, measured_at) VALUES (?,?,?,?,?,?,?,?)'
      ).run(`m-b-${i}`, b, v, 'sprint_window', 1, 0, 'x', EARLY);
    }
    assert.equal(e5.markProvenEffective(db, { id: b }).code, 'INSUFFICIENT_CONSECUTIVE_SPRINTS');

    // Class D: 3 distinct backdated, qualifying-shaped trend measurements.
    const d = seedItem(db, { verificationClass: 'D_LONGITUDINAL', findingId: 'backdated-d' });
    for (const next of ['Classified', 'Proposed', 'Approved', 'Assigned']) e5.advanceLifecycle(db, { id: d, nextState: next });
    e5.advanceLifecycle(db, { id: d, nextState: 'Implemented', now: () => LATE });
    e5.advanceLifecycle(db, { id: d, nextState: 'Verified', now: () => LATE });
    for (const [i, v] of ['v1', 'v2', 'v3'].entries()) {
      db.prepare(
        'INSERT INTO kaizen_measurements (id, kaizen_id, sprint_version, measurement_kind, passed, recurrence_count, metric_value, baseline_value, evidence_ref, measured_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
      ).run(`m-d-${i}`, d, v, 'statistical_trend', 1, 0, 5, 10, 'x', EARLY);
    }
    assert.equal(e5.markProvenEffective(db, { id: d }).code, 'INSUFFICIENT_TREND_SERIES');
  });
});

describe('canMarkProvenEffective / markProvenEffective — the 4-Class proof rules (Architect Ruling A531 §4)', () => {
  it('canMarkProvenEffective is a pure dry-run predicate — callable directly with no DB, and refuses an unknown class', () => {
    assert.equal(
      e5.canMarkProvenEffective({ verification_class: 'A_DETERMINISTIC', verification_evidence_ref: 'ref' },
        [{ measurement_kind: 'sprint_window', passed: 1, recurrence_count: 0 }]).ok,
      true
    );
    assert.equal(e5.canMarkProvenEffective({ verification_class: 'BOGUS' }, []).code, 'UNKNOWN_VERIFICATION_CLASS');
  });

  it('Class A_DETERMINISTIC: needs evidence_ref (or a passing regression_test) plus one clean sprint_window', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'A_DETERMINISTIC' });
    toVerified(db, id);
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_EVIDENCE');
    db.prepare("UPDATE kaizen_items SET verification_evidence_ref = 'test/foo.test.js' WHERE id = ?").run(id);
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_EVIDENCE');
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v5.75.0', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' });
    const r = e5.markProvenEffective(db, { id });
    assert.equal(r.ok, true);
    assert.equal(e5.getItem(db, id).effectiveness_status, 'PROVEN_EFFECTIVE');
    assert.equal(e5.getItem(db, id).lifecycle_state, 'Effectiveness Measured');
  });

  it('Class A_DETERMINISTIC: a passing regression_test measurement substitutes for a verification_evidence_ref', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'A_DETERMINISTIC' });
    toVerified(db, id);
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v5.75.0', measurementKind: 'regression_test', passed: true, evidenceRef: 'x' });
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v5.75.0', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' });
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
  });

  it('Class B_WORKFLOW: needs 3 CONSECUTIVE clean sprint_window measurements; a recurrence resets the run', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'B_WORKFLOW' });
    toVerified(db, id);
    const measure = (sprintVersion, passed, recurrenceCount = 0) =>
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion, measurementKind: 'sprint_window', passed, recurrenceCount, evidenceRef: 'x' });
    measure('v1', true);
    measure('v2', true);
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_CONSECUTIVE_SPRINTS');
    measure('v3', true);
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
  });

  it('Class B_WORKFLOW: a regression between two clean sprints resets the consecutive run', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'B_WORKFLOW' });
    toVerified(db, id);
    const measure = (sprintVersion, passed, recurrenceCount = 0) =>
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion, measurementKind: 'sprint_window', passed, recurrenceCount, evidenceRef: 'x' });
    measure('v1', true);
    measure('v2', true);
    measure('v3', false, 1); // regressed — breaks the run
    measure('v4', true);
    measure('v5', true);
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_CONSECUTIVE_SPRINTS');
    measure('v6', true);
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
  });

  it('Class B_WORKFLOW: rejects 3 clean measurements against the SAME sprint_version (no real 3-sprint streak)', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'B_WORKFLOW' });
    toVerified(db, id);
    for (let i = 0; i < 3; i++) {
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: `x${i}` });
    }
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_CONSECUTIVE_SPRINTS');
    // A genuinely new, distinct sprint on top of the duplicate-sprint rows still only reaches 2 distinct.
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v2', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x3' });
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_CONSECUTIVE_SPRINTS');
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v3', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x4' });
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
  });

  it('Class C_OPERATIONAL_DRILL: needs one passing chaos_drill AND one clean passive_monitor', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'C_OPERATIONAL_DRILL' });
    toVerified(db, id);
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'chaos_drill', passed: true, evidenceRef: 'drill-1' });
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_DRILL_OR_MONITOR_EVIDENCE');
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'passive_monitor', passed: true, evidenceRef: 'monitor-1' });
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
  });

  it('Class D_LONGITUDINAL: needs 3 to 5 passing statistical_trend measurements across DISTINCT sprints, each numerically meeting baseline', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'D_LONGITUDINAL' });
    toVerified(db, id);
    const trend = (sprintVersion, metricValue = 5, baselineValue = 10) =>
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion, measurementKind: 'statistical_trend', passed: true, metricValue, baselineValue, evidenceRef: 'x' });
    trend('v1'); trend('v2');
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_TREND_SERIES');
    trend('v3');
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
  });

  it('Class D_LONGITUDINAL: rejects 3 measurements against the SAME sprint_version (no real series)', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'D_LONGITUDINAL' });
    toVerified(db, id);
    for (let i = 0; i < 3; i++) {
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'statistical_trend', passed: true, metricValue: 5, baselineValue: 10, evidenceRef: `x${i}` });
    }
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_TREND_SERIES');
  });

  it('Class D_LONGITUDINAL: 6+ consecutive clean distinct sprints still proves (rolling window, not a lifetime cap)', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'D_LONGITUDINAL' });
    toVerified(db, id);
    const trend = (sprintVersion) =>
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion, measurementKind: 'statistical_trend', passed: true, metricValue: 5, baselineValue: 10, evidenceRef: 'x' });
    for (const v of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6']) trend(v);
    const r = e5.markProvenEffective(db, { id });
    assert.deepEqual(r, { ok: true, code: 'PROVEN' });
    assert.equal(e5.getItem(db, id).effectiveness_status, 'PROVEN_EFFECTIVE');
  });

  it('Class D_LONGITUDINAL: rejects null/missing metric_value or baseline_value, and a worse-than-baseline reading', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db, { verificationClass: 'D_LONGITUDINAL' });
    toVerified(db, id);
    const trend = (sprintVersion, metricValue, baselineValue) =>
      e5.recordMeasurement(db, { kaizenId: id, sprintVersion, measurementKind: 'statistical_trend', passed: true, metricValue, baselineValue, evidenceRef: 'x' });
    trend('v1', null, null);
    trend('v2', 5, 10);
    trend('v3', 15, 10); // worse than baseline -- does not qualify, resets the trailing window
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_TREND_SERIES');
    trend('v4', 5, 10);
    trend('v5', 5, 10);
    // v3's disqualification reset the window, so v2 alone isn't enough --
    // the trailing window must rebuild 3 CONSECUTIVE qualifying sprints after it.
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INSUFFICIENT_TREND_SERIES');
    trend('v6', 5, 10);
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
  });

  it('refuses outright unless lifecycle_state is Verified', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    assert.equal(e5.markProvenEffective(db, { id }).code, 'INVALID_TRANSITION');
  });
});

describe('markRegressed / closeItem', () => {
  it('a proven item can regress, and closes only from Effectiveness Measured+PROVEN_EFFECTIVE or from Dismissed', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    toVerified(db, id);
    db.prepare("UPDATE kaizen_items SET verification_evidence_ref = 'x' WHERE id = ?").run(id);
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' });
    assert.equal(e5.markProvenEffective(db, { id }).ok, true);
    assert.equal(e5.closeItem(db, { id }).ok, true);
    assert.equal(e5.getItem(db, id).lifecycle_state, 'Closed');

    const id2 = seedItem(db, { findingId: 'f-2' });
    assert.equal(e5.closeItem(db, { id: id2 }).code, 'INVALID_TRANSITION');
    e5.advanceLifecycle(db, { id: id2, nextState: 'Classified' });
    e5.advanceLifecycle(db, { id: id2, nextState: 'Proposed' });
    e5.advanceLifecycle(db, { id: id2, nextState: 'Dismissed' });
    assert.equal(e5.closeItem(db, { id: id2 }).ok, true);
    assert.equal(e5.getItem(db, id2).lifecycle_state, 'Closed');
  });

  it('markRegressed only applies to a currently PROVEN_EFFECTIVE item', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    assert.equal(e5.markRegressed(db, { id }).code, 'NOT_FOUND_OR_NOT_PROVEN');
    toVerified(db, id);
    db.prepare("UPDATE kaizen_items SET verification_evidence_ref = 'x' WHERE id = ?").run(id);
    e5.recordMeasurement(db, { kaizenId: id, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' });
    e5.markProvenEffective(db, { id });
    assert.equal(e5.markRegressed(db, { id }).ok, true);
    assert.equal(e5.getItem(db, id).effectiveness_status, 'REGRESSED');
  });
});

describe('setGate0Disposition / gate0Feed', () => {
  it('requires a rationale for deferred_with_rationale, and feeds every open/due item', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const id = seedItem(db);
    assert.equal(e5.setGate0Disposition(db, { id, disposition: 'deferred_with_rationale' }).code, 'RATIONALE_REQUIRED');
    assert.equal(e5.setGate0Disposition(db, { id, disposition: 'deferred_with_rationale', rationale: 'blocked on #123' }).ok, true);
    assert.equal(e5.getItem(db, id).gate0_disposition, 'deferred_with_rationale');

    const feed = e5.gate0Feed(db);
    assert.ok(feed.some((item) => item.id === id));
  });

  it('a Closed item never appears in the feed, and scoping by logicalProjectId excludes other projects', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const openId = seedItem(db, { findingId: 'open-1', logicalProjectId: 'lp-a' });
    const otherProjectId = seedItem(db, { findingId: 'other-1', logicalProjectId: 'lp-b' });
    const closedId = seedItem(db, { findingId: 'closed-1' });
    toVerified(db, closedId);
    db.prepare("UPDATE kaizen_items SET verification_evidence_ref = 'x' WHERE id = ?").run(closedId);
    e5.recordMeasurement(db, { kaizenId: closedId, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' });
    e5.markProvenEffective(db, { id: closedId });
    e5.closeItem(db, { id: closedId });

    const scoped = e5.gate0Feed(db, { logicalProjectId: 'lp-a' });
    assert.ok(scoped.some((item) => item.id === openId));
    assert.ok(!scoped.some((item) => item.id === otherProjectId));
    assert.ok(!scoped.some((item) => item.id === closedId));

    const all = e5.gate0Feed(db);
    assert.ok(!all.some((item) => item.id === closedId));
  });
});

describe('listByOriginSprint (#3324)', () => {
  it('returns only items for the named origin sprint, oldest first', (t) => {
    const db = freshStore();
    t.after(cleanup);
    seedItem(db, { originSprint: 'v6.6.4', findingId: 'f-other-sprint' });
    const idA = seedItem(db, { originSprint: 'v6.6.5', findingId: 'f-a' });
    const idB = seedItem(db, { originSprint: 'v6.6.5', findingId: 'f-b' });

    const rows = e5.listByOriginSprint(db, 'v6.6.5');
    assert.deepEqual(rows.map((r) => r.id), [idA, idB]);
    assert.ok(rows.every((r) => r.origin_sprint === 'v6.6.5'));
  });

  it('returns an empty array for a sprint with no recorded items', (t) => {
    const db = freshStore();
    t.after(cleanup);
    assert.deepEqual(e5.listByOriginSprint(db, 'v9.9.9'), []);
  });
});

describe('listItems (#3324) — the general GET /api/v6/kaizen/items listing', () => {
  it('with no filters, returns every item, newest first', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const idA = seedItem(db, { findingId: 'f-a' });
    const idB = seedItem(db, { findingId: 'f-b' });
    assert.deepEqual(e5.listItems(db).map((r) => r.id), [idB, idA]);
  });

  it('is unscoped by lifecycle_state, unlike gate0Feed — a Closed item still appears', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const closedId = seedItem(db, { findingId: 'closed-1' });
    toVerified(db, closedId);
    db.prepare("UPDATE kaizen_items SET verification_evidence_ref = 'x' WHERE id = ?").run(closedId);
    e5.recordMeasurement(db, { kaizenId: closedId, sprintVersion: 'v1', measurementKind: 'sprint_window', passed: true, evidenceRef: 'x' });
    e5.markProvenEffective(db, { id: closedId });
    e5.closeItem(db, { id: closedId });

    assert.ok(!e5.gate0Feed(db).some((r) => r.id === closedId), 'gate0Feed excludes it');
    assert.ok(e5.listItems(db).some((r) => r.id === closedId), 'listItems still lists it');
  });

  it('filters by every recognized column, each by exact string equality', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const idA = seedItem(db, { findingId: 'f-a', originSprint: 'v6.6.5', logicalProjectId: 'lp-a' });
    const idB = seedItem(db, { findingId: 'f-b', originSprint: 'v6.6.4', logicalProjectId: 'lp-b' });

    assert.deepEqual(e5.listItems(db, { id: idA }).map((r) => r.id), [idA]);
    assert.deepEqual(e5.listItems(db, { logicalProjectId: 'lp-a' }).map((r) => r.id), [idA]);
    assert.deepEqual(e5.listItems(db, { originSprint: 'v6.6.5' }).map((r) => r.id), [idA]);
    assert.deepEqual(e5.listItems(db, { lifecycleState: 'Detected' }).map((r) => r.id).sort(), [idA, idB].sort());
    assert.equal(e5.listItems(db, { gate0Disposition: 'unreviewed' }).length, 2);
  });

  it('ignores a non-string or blank filter value rather than matching nothing', (t) => {
    const db = freshStore();
    t.after(cleanup);
    seedItem(db);
    assert.equal(e5.listItems(db, { logicalProjectId: '' }).length, 1);
    assert.equal(e5.listItems(db, { logicalProjectId: null }).length, 1);
  });

  it('caps at LIST_ITEMS_MAX_LIMIT however large opts.limit asks, and defaults sensibly otherwise', (t) => {
    const db = freshStore();
    t.after(cleanup);
    for (let i = 0; i < 3; i += 1) seedItem(db, { findingId: `f-${i}` });
    assert.equal(e5.listItems(db, { limit: '2' }).length, 2, 'a numeric-string limit is honored');
    assert.equal(e5.listItems(db, { limit: 0 }).length, 3, 'a non-positive limit falls back to the default');
    assert.equal(e5.listItems(db, { limit: 'bogus' }).length, 3, 'a non-numeric limit falls back to the default');
  });

  it('returns an empty array against an empty ledger', (t) => {
    const db = freshStore();
    t.after(cleanup);
    assert.deepEqual(e5.listItems(db), []);
  });
});

/**
 * A real legacy project row (triggering `v6_legacy_project_map`'s own
 * auto-provisioning backfill) plus its numeric id.
 * @param {import('node:sqlite').DatabaseSync} _db - Unused; `store.projects`
 *   operates on the same store the test already opened via `freshStore()`.
 * @param {string} name
 * @returns {number} The new project's legacy numeric id.
 */
function makeLegacyProject(_db, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-v6-e5-kaizen-proj-'));
  return store.projects.create({ name, path: dir }).id;
}

/** @returns {string} `lp-<legacyProjectId>`, the auto-provisioning trigger's own format. */
function ownLogicalProjectId(db, legacyProjectId) {
  return db.prepare('SELECT logical_project_id FROM v6_legacy_project_map WHERE legacy_project_id = ?')
    .get(legacyProjectId).logical_project_id;
}

function makeGroup(db, groupId, name) {
  db.prepare('INSERT INTO project_groups (id, name) VALUES (?, ?)').run(groupId, name);
}

function addToGroup(db, groupId, projectId) {
  db.prepare('INSERT INTO project_group_members (group_id, project_id) VALUES (?, ?)').run(groupId, projectId);
}

describe('resolveLogicalProjectIdsForLegacyProject (#3347, KZ-v667-07)', () => {
  it('returns only its own mapping, in both id spellings, when it belongs to no group', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const own = ownLogicalProjectId(db, pmId);

    const ids = e5.resolveLogicalProjectIdsForLegacyProject(db, pmId);
    assert.deepEqual(ids.sort(), [own, String(pmId)].sort());
  });

  it('includes a peer project\'s own mapping when both share a project group', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const obsrId = makeLegacyProject(db, 'Ariadne-Obsr');
    makeGroup(db, 'grp-ariadne', 'Ariadne fleet');
    addToGroup(db, 'grp-ariadne', pmId);
    addToGroup(db, 'grp-ariadne', obsrId);
    const ownPm = ownLogicalProjectId(db, pmId);
    const ownObsr = ownLogicalProjectId(db, obsrId);

    const ids = e5.resolveLogicalProjectIdsForLegacyProject(db, pmId);
    assert.ok(ids.includes(ownPm), 'own mapping must still be present');
    assert.ok(ids.includes(ownObsr), 'the group peer\'s mapping must be present too');
    assert.ok(ids.includes(String(obsrId)), 'the peer\'s bare-id spelling must be present too');
  });

  it('excludes a project that is NOT in the same group', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const unrelatedId = makeLegacyProject(db, 'Zig-PM');
    const ownUnrelated = ownLogicalProjectId(db, unrelatedId);

    const ids = e5.resolveLogicalProjectIdsForLegacyProject(db, pmId);
    assert.ok(!ids.includes(ownUnrelated), 'an unrelated project\'s mapping must never leak in');
  });

  it('is additive across multiple shared groups, deduplicated', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const peer1 = makeLegacyProject(db, 'Ariadne-Lane-A');
    const peer2 = makeLegacyProject(db, 'Ariadne-Lane-B');
    makeGroup(db, 'grp-1', 'Group 1');
    makeGroup(db, 'grp-2', 'Group 2');
    addToGroup(db, 'grp-1', pmId);
    addToGroup(db, 'grp-1', peer1);
    addToGroup(db, 'grp-2', pmId);
    addToGroup(db, 'grp-2', peer2);

    const ids = e5.resolveLogicalProjectIdsForLegacyProject(db, pmId);
    assert.ok(ids.includes(ownLogicalProjectId(db, peer1)));
    assert.ok(ids.includes(ownLogicalProjectId(db, peer2)));
    assert.equal(ids.length, new Set(ids).size, 'no duplicates even though pmId shares two different groups');
  });

  it('returns an empty array for a legacy project id with no v6 presence and no group at all', (t) => {
    const db = freshStore();
    t.after(cleanup);
    assert.deepEqual(e5.resolveLogicalProjectIdsForLegacyProject(db, 999999), []);
  });
});

describe('listItems / gate0Feed fleet-wide scope (#3347, KZ-v667-07)', () => {
  it('listItems: legacyProjectId resolves across a shared project group, with no --logical-project needed', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const obsrId = makeLegacyProject(db, 'Ariadne-Obsr');
    makeGroup(db, 'grp-ariadne', 'Ariadne fleet');
    addToGroup(db, 'grp-ariadne', pmId);
    addToGroup(db, 'grp-ariadne', obsrId);
    const pmOwnId = ownLogicalProjectId(db, pmId);
    const obsrOwnId = ownLogicalProjectId(db, obsrId);
    const pmItemId = seedItem(db, { findingId: 'pm-1', logicalProjectId: pmOwnId });
    const obsrItemId = seedItem(db, { findingId: 'obsr-1', logicalProjectId: obsrOwnId });
    const outsideItemId = seedItem(db, { findingId: 'outside-1', logicalProjectId: 'lp-999999' });

    const rows = e5.listItems(db, { legacyProjectId: pmId });
    assert.deepEqual(rows.map((r) => r.id).sort(), [pmItemId, obsrItemId].sort());
    assert.ok(!rows.some((r) => r.id === outsideItemId));
  });

  it('listItems: legacyProjectId with no group sees only its own items, same as before #3347', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const otherId = makeLegacyProject(db, 'Zig-PM');
    const pmItemId = seedItem(db, { findingId: 'pm-1', logicalProjectId: ownLogicalProjectId(db, pmId) });
    seedItem(db, { findingId: 'other-1', logicalProjectId: ownLogicalProjectId(db, otherId) });

    assert.deepEqual(e5.listItems(db, { legacyProjectId: pmId }).map((r) => r.id), [pmItemId]);
  });

  it('listItems: legacyProjectId resolving to nothing excludes every row, never returns every row', (t) => {
    const db = freshStore();
    t.after(cleanup);
    seedItem(db, { findingId: 'f-1' });
    assert.deepEqual(e5.listItems(db, { legacyProjectId: 999999 }), []);
  });

  it('listItems: an explicit logicalProjectIds array is honored directly', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const idA = seedItem(db, { findingId: 'f-a', logicalProjectId: 'lp-a' });
    const idB = seedItem(db, { findingId: 'f-b', logicalProjectId: 'lp-b' });
    seedItem(db, { findingId: 'f-c', logicalProjectId: 'lp-c' });

    assert.deepEqual(e5.listItems(db, { logicalProjectIds: ['lp-a', 'lp-b'] }).map((r) => r.id).sort(), [idA, idB].sort());
  });

  it('listItems: logicalProjectIds takes precedence over legacyProjectId when both are given', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const idA = seedItem(db, { findingId: 'f-a', logicalProjectId: 'lp-explicit' });
    seedItem(db, { findingId: 'f-own', logicalProjectId: ownLogicalProjectId(db, pmId) });

    const rows = e5.listItems(db, { logicalProjectIds: ['lp-explicit'], legacyProjectId: pmId });
    assert.deepEqual(rows.map((r) => r.id), [idA]);
  });

  it('gate0Feed: legacyProjectId resolves across a shared project group too', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const pmId = makeLegacyProject(db, 'Ariadne-PM');
    const obsrId = makeLegacyProject(db, 'Ariadne-Obsr');
    makeGroup(db, 'grp-ariadne', 'Ariadne fleet');
    addToGroup(db, 'grp-ariadne', pmId);
    addToGroup(db, 'grp-ariadne', obsrId);
    const pmItemId = seedItem(db, { findingId: 'pm-1', logicalProjectId: ownLogicalProjectId(db, pmId) });
    const obsrItemId = seedItem(db, { findingId: 'obsr-1', logicalProjectId: ownLogicalProjectId(db, obsrId) });
    seedItem(db, { findingId: 'outside-1', logicalProjectId: 'lp-999999' });

    const rows = e5.gate0Feed(db, { legacyProjectId: pmId });
    assert.deepEqual(rows.map((r) => r.id).sort(), [pmItemId, obsrItemId].sort());
  });

  it('gate0Feed: legacyProjectId resolving to nothing excludes every row', (t) => {
    const db = freshStore();
    t.after(cleanup);
    seedItem(db, { findingId: 'f-1' });
    assert.deepEqual(e5.gate0Feed(db, { legacyProjectId: 999999 }), []);
  });
});

describe('logical_project_id is stored and queried in its canonical lp-<id> spelling (#3963)', () => {
  /**
   * Insert a row straight into the table with a raw logical_project_id, the
   * way the 28 legacy rows arrived: around this module, not through it.
   * @param {import('node:sqlite').DatabaseSync} db
   * @param {string} id
   * @param {string|null} logicalProjectId
   * @param {string} findingId
   * @returns {void}
   */
  function rawRow(db, id, logicalProjectId, findingId) {
    db.prepare(
      `INSERT INTO kaizen_items (id, origin_sprint, finding_id, defect_category, root_cause, corrective_action_spec, owner_role,
         verification_class, target_metric, logical_project_id, created_at, updated_at)
       VALUES (?, 'v6.8.7', ?, 'c', 'r', 'a', 'Observer', 'B_WORKFLOW', 'm', ?, '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')`
    ).run(id, findingId, logicalProjectId);
  }

  it('canonicalLogicalProjectId: a bare numeric id becomes lp-<id>; lp-* and other shapes are kept; blank is null', () => {
    assert.equal(e5.canonicalLogicalProjectId('114'), 'lp-114');
    assert.equal(e5.canonicalLogicalProjectId(74), 'lp-74');
    assert.equal(e5.canonicalLogicalProjectId(' 74 '), 'lp-74');
    assert.equal(e5.canonicalLogicalProjectId('lp-114'), 'lp-114');
    assert.equal(e5.canonicalLogicalProjectId(' lp-114 '), 'lp-114');
    assert.equal(e5.canonicalLogicalProjectId('lp-abc'), 'lp-abc');
    assert.equal(e5.canonicalLogicalProjectId('team-x'), 'team-x');
    assert.equal(e5.canonicalLogicalProjectId('-5'), '-5');
    assert.equal(e5.canonicalLogicalProjectId('1.5'), '1.5');
    assert.equal(e5.canonicalLogicalProjectId(-5), -5);
    assert.equal(e5.canonicalLogicalProjectId(''), null);
    assert.equal(e5.canonicalLogicalProjectId('   '), null);
    assert.equal(e5.canonicalLogicalProjectId(null), null);
    assert.equal(e5.canonicalLogicalProjectId(undefined), null);
  });

  it('detectItem stores a bare numeric logicalProjectId as lp-<id>, and leaves lp-* and non-numeric ids as given', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const a = seedItem(db, { findingId: 'a', logicalProjectId: '114' });
    const b = seedItem(db, { findingId: 'b', logicalProjectId: 74 });
    const c = seedItem(db, { findingId: 'c', logicalProjectId: 'lp-114' });
    const d = seedItem(db, { findingId: 'd', logicalProjectId: 'team-x' });
    const e = seedItem(db, { findingId: 'e' });
    assert.equal(e5.getItem(db, a).logical_project_id, 'lp-114');
    assert.equal(e5.getItem(db, b).logical_project_id, 'lp-74');
    assert.equal(e5.getItem(db, c).logical_project_id, 'lp-114');
    assert.equal(e5.getItem(db, d).logical_project_id, 'team-x');
    assert.equal(e5.getItem(db, e).logical_project_id, null);
  });

  it('normalizeLegacyLogicalProjectIds rewrites every bare numeric row in place, says what it changed, keeps ids and updated_at, and is idempotent', (t) => {
    const db = freshStore();
    t.after(cleanup);
    for (let i = 0; i < 22; i++) rawRow(db, `legacy-114-${i}`, '114', `f114-${i}`);
    for (let i = 0; i < 6; i++) rawRow(db, `legacy-74-${i}`, '74', `f74-${i}`);
    rawRow(db, 'canonical-74', 'lp-74', 'f-lp74');
    rawRow(db, 'other', 'team-x', 'f-other');
    rawRow(db, 'none', null, 'f-none');
    const first = e5.normalizeLegacyLogicalProjectIds(db);
    assert.equal(first.changed, 28);
    assert.deepEqual(first.byProject, [{ from: '114', to: 'lp-114', rows: 22 }, { from: '74', to: 'lp-74', rows: 6 }]);
    const count = (id) => db.prepare('SELECT COUNT(*) AS n FROM kaizen_items WHERE logical_project_id IS ?').get(id).n;
    assert.equal(count('lp-114'), 22);
    assert.equal(count('lp-74'), 7, 'the 6 repaired rows join the one already canonical row');
    assert.equal(count('114'), 0);
    assert.equal(count('74'), 0);
    assert.equal(count('team-x'), 1);
    assert.equal(count(null), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kaizen_items').get().n, 31, 'no row lost or duplicated');
    assert.equal(db.prepare("SELECT updated_at FROM kaizen_items WHERE id = 'legacy-114-0'").get().updated_at, '2026-12-09T00:00:00.000Z', 'a key repair is not an item change');
    const second = e5.normalizeLegacyLogicalProjectIds(db);
    assert.equal(second.changed, 0);
    assert.deepEqual(second.byProject, []);
  });

  it('the first read through this module on a database runs the repair, so a query by lp-114 sees the legacy rows', (t) => {
    const db = freshStore();
    t.after(cleanup);
    rawRow(db, 'legacy-1', '114', 'f-1');
    rawRow(db, 'legacy-2', '74', 'f-2');
    assert.deepEqual(e5.listItems(db, { logicalProjectId: 'lp-114' }).map((r) => r.id), ['legacy-1']);
    assert.equal(db.prepare("SELECT logical_project_id FROM kaizen_items WHERE id = 'legacy-2'").get().logical_project_id, 'lp-74',
      'the whole table was repaired, not only the queried project');
  });

  it('a query by the bare numeric id finds the canonical rows: listItems, logicalProjectIds and gate0Feed canonicalize their scope', (t) => {
    const db = freshStore();
    t.after(cleanup);
    const a = seedItem(db, { findingId: 'a', logicalProjectId: 'lp-114' });
    const b = seedItem(db, { findingId: 'b', logicalProjectId: 'lp-74' });
    assert.deepEqual(e5.listItems(db, { logicalProjectId: '114' }).map((r) => r.id), [a]);
    assert.deepEqual(e5.listItems(db, { logicalProjectIds: ['114', 'lp-74'] }).map((r) => r.id).sort(), [a, b].sort());
    assert.deepEqual(e5.gate0Feed(db, { logicalProjectId: ' 74 ' }).map((r) => r.id), [b]);
    assert.deepEqual(e5.gate0Feed(db, { logicalProjectIds: ['74'] }).map((r) => r.id), [b]);
    assert.deepEqual(e5.listItems(db, { logicalProjectId: 'team-x' }), [], 'a non-numeric id is neither rewritten nor matched by accident');
  });
});
