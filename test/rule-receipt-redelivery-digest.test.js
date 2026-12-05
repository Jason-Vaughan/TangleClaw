'use strict';

/*
 * #3579 — the canonical rule-content digest and the receipt-backed
 * acknowledgment it enables.
 *
 * A row's numeric rule ids rotate under a re-sync even when the CONTENT they
 * name is byte-for-byte unchanged, so `_processOne`'s existing dedup logic
 * (before this car) had no way to tell "this session already has this exact
 * content, under a different id" from "this is genuinely new content" — it
 * could only compare ids. This file pins:
 *
 *  - `ruleContentDigest`/`ruleContentDigestLabel`/`ruleSetDigest`: exact
 *    UTF-8 content, no normalization, duplicates preserved, order-independent
 *    for a set.
 *  - `recordAcknowledgedDigest`: the ONLY place an acknowledgment is ever
 *    written — after `store.sessionRuleDeliveries.markDelivered` itself
 *    succeeds (`lib/routes/tc.js`), never from a mere paste succeeding (a
 *    successful paste only proves the reminder was sent, never that the
 *    engine consumed it, and this feature does not change that). Fails
 *    closed: any unresolvable ruleId records nothing at all.
 *  - `isAlreadyAcknowledged`: same-session, same-content (by digest, not by
 *    id) suppression; fails closed toward NOT suppressing on any read
 *    failure or absence.
 *  - The `_processOne` integration: a candidate whose content is already
 *    acknowledged is suppressed before ever reserving an attempt or pasting;
 *    changed content is NOT suppressed and proceeds to a real redelivery;
 *    a corrupt state file is still caught by the EXISTING
 *    `attempt-state-error` refusal, never silently treated as a pass in
 *    either direction (suppressed or delivered).
 */

const { describe, it, before, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const tmux = require('../lib/tmux');
const redelivery = require('../lib/rule-receipt-redelivery');
// The pure digest derivation itself lives in `./rule-label`
// (store-free) — exercise the real import path every real caller uses.
const { ruleContentDigest, ruleContentDigestLabel, ruleSetDigest } = require('../lib/rule-label');

describe('#3579 — canonical rule-content digest', () => {
  it('ruleContentDigest is a 64-character lowercase hex sha256 of the exact UTF-8 bytes', () => {
    const d = ruleContentDigest('hello');
    assert.match(d, /^[0-9a-f]{64}$/);
    const crypto = require('node:crypto');
    assert.equal(d, crypto.createHash('sha256').update('hello', 'utf8').digest('hex'));
  });

  it('never trims or normalizes — a trailing space or newline is a genuinely different digest', () => {
    const a = ruleContentDigest('always X');
    const b = ruleContentDigest('always X ');
    const c = ruleContentDigest('always X\n');
    assert.notEqual(a, b);
    assert.notEqual(a, c);
    assert.notEqual(b, c);
  });

  it('ruleContentDigestLabel is the first 12 characters of the SAME full digest — one derivation, not two', () => {
    const content = 'a rule';
    assert.equal(ruleContentDigestLabel(content), ruleContentDigest(content).slice(0, 12));
  });

  it('ruleSetDigest is order-independent — two reads of the same set, differently ordered, identify alike', () => {
    const a = ruleSetDigest(['rule one', 'rule two', 'rule three']);
    const b = ruleSetDigest(['rule three', 'rule one', 'rule two']);
    assert.equal(a, b);
  });

  it('ruleSetDigest preserves duplicates — two different rules sharing identical content both count', () => {
    const one = ruleSetDigest(['same text']);
    const two = ruleSetDigest(['same text', 'same text']);
    assert.notEqual(one, two);
  });

  it('ruleSetDigest differs for a different set, even one with the same total count', () => {
    const a = ruleSetDigest(['a', 'b']);
    const b = ruleSetDigest(['a', 'c']);
    assert.notEqual(a, b);
  });

  it('ruleSetDigest of an empty set is a fixed, deterministic value, not an error', () => {
    assert.equal(ruleSetDigest([]), ruleSetDigest([]));
  });
});

describe('#3579 — recordAcknowledgedDigest / isAlreadyAcknowledged', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3579-digest-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let _uidCounter = 0;
  const uid = () => (++_uidCounter);

  function makeProject() {
    const name = `proj-${uid()}`;
    const projDir = path.join(projectsDir, name);
    fs.mkdirSync(projDir, { recursive: true });
    return store.projects.create({ name, path: projDir, engine: 'claude' });
  }

  function stateFile(project) {
    return redelivery._redeliveryStatePath(project.path);
  }

  it('records a digest derived from the delivered rows\' own resolved content', () => {
    const project = makeProject();
    const rule = store.sessionRules.create({ projectId: project.id, content: 'rule content A', kind: 'startup', createdBy: 'operator' });
    const result = redelivery.recordAcknowledgedDigest(project.path, 101, [rule.id]);
    assert.equal(result.recorded, true);
    assert.equal(result.digest, ruleSetDigest(['rule content A']));
  });

  it('fails closed — records NOTHING at all when any named ruleId cannot be resolved (retired/rotated away)', () => {
    const project = makeProject();
    const rule = store.sessionRules.create({ projectId: project.id, content: 'rule content B', kind: 'startup', createdBy: 'operator' });
    const result = redelivery.recordAcknowledgedDigest(project.path, 102, [rule.id, 999999]);
    assert.equal(result.recorded, false);
    assert.equal(result.digest, null);
    assert.equal(fs.existsSync(stateFile(project)), false, 'nothing at all should be written on a partial resolution');
  });

  it('preserves existing attempt-bookkeeping entries via read-merge-write, never a bare overwrite', () => {
    const project = makeProject();
    fs.mkdirSync(path.dirname(stateFile(project)), { recursive: true });
    fs.writeFileSync(stateFile(project), JSON.stringify({ 55: { count: 1, lastAttemptAt: 123, exhaustedAt: null } }));
    const rule = store.sessionRules.create({ projectId: project.id, content: 'rule content C', kind: 'startup', createdBy: 'operator' });
    redelivery.recordAcknowledgedDigest(project.path, 103, [rule.id]);
    const onDisk = JSON.parse(fs.readFileSync(stateFile(project), 'utf8'));
    assert.deepEqual(onDisk[55], { count: 1, lastAttemptAt: 123, exhaustedAt: null });
    assert.equal(onDisk.acknowledged[103], ruleSetDigest(['rule content C']));
  });

  it('preserves a DIFFERENT session\'s existing acknowledgment when recording a new one', () => {
    const project = makeProject();
    const ruleA = store.sessionRules.create({ projectId: project.id, content: 'A', kind: 'startup', createdBy: 'operator' });
    const ruleB = store.sessionRules.create({ projectId: project.id, content: 'B', kind: 'startup', createdBy: 'operator' });
    redelivery.recordAcknowledgedDigest(project.path, 201, [ruleA.id]);
    redelivery.recordAcknowledgedDigest(project.path, 202, [ruleB.id]);
    assert.equal(redelivery.isAlreadyAcknowledged(project.path, 201, [{ content: 'A' }]), true);
    assert.equal(redelivery.isAlreadyAcknowledged(project.path, 202, [{ content: 'B' }]), true);
    assert.equal(redelivery.isAlreadyAcknowledged(project.path, 201, [{ content: 'B' }]), false);
  });

  it('isAlreadyAcknowledged matches by CONTENT, stable across a numeric-id rotation', () => {
    const project = makeProject();
    const originalRule = store.sessionRules.create({ projectId: project.id, content: 'stable content', kind: 'startup', createdBy: 'operator' });
    redelivery.recordAcknowledgedDigest(project.path, 301, [originalRule.id]);
    // The SAME content under a brand-new numeric id (as a re-sync would
    // produce) must still read as acknowledged.
    assert.equal(redelivery.isAlreadyAcknowledged(project.path, 301, [{ content: 'stable content' }]), true);
  });

  it('isAlreadyAcknowledged answers false for even a trivially changed content — real redelivery must proceed', () => {
    const project = makeProject();
    const rule = store.sessionRules.create({ projectId: project.id, content: 'original', kind: 'startup', createdBy: 'operator' });
    redelivery.recordAcknowledgedDigest(project.path, 401, [rule.id]);
    assert.equal(redelivery.isAlreadyAcknowledged(project.path, 401, [{ content: 'original ' }]), false);
  });

  it('isAlreadyAcknowledged answers false — not a throw — when nothing has ever been acknowledged for this project', () => {
    const project = makeProject();
    assert.equal(redelivery.isAlreadyAcknowledged(project.path, 501, [{ content: 'anything' }]), false);
  });

  it('isAlreadyAcknowledged answers false on a corrupt state file — fails closed toward NOT suppressing, never toward silently suppressing on unverifiable state', () => {
    const project = makeProject();
    fs.mkdirSync(path.dirname(stateFile(project)), { recursive: true });
    fs.writeFileSync(stateFile(project), 'not valid json {{{');
    assert.equal(redelivery.isAlreadyAcknowledged(project.path, 601, [{ content: 'anything' }]), false);
  });
});

describe('#3579 — _processOne / checkAndRedeliver integration', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-3579-integration-'));
    store._setBasePath(tmpDir);
    store.init();
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    redelivery._resetAttemptState();
  });

  let _uidCounter = 0;
  const uid = () => (++_uidCounter);

  function makeProject() {
    const name = `proj-${uid()}`;
    const projDir = path.join(projectsDir, name);
    fs.mkdirSync(projDir, { recursive: true });
    return store.projects.create({ name, path: projDir, engine: 'claude' });
  }

  function makeSession(project, overrides = {}) {
    return store.sessions.start({ projectId: project.id, engineId: 'claude', ...overrides });
  }

  function writtenDelivery(session, project, ruleIds = [1, 2]) {
    return store.sessionRuleDeliveries.record({
      sessionId: session.id, projectId: project.id, engineId: 'claude',
      channel: 'rules-hook', outcome: 'written', ruleIds, digest: 'd'.repeat(64)
    });
  }

  function pastGraceNow() {
    return Date.now() + redelivery.DEFAULT_GRACE_MS + 60_000;
  }

  it('suppresses a candidate whose content this session has already been receipt-confirmed for — no attempt reserved, no paste', async () => {
    const project = makeProject();
    const session = makeSession(project);
    const rule1 = store.sessionRules.create({ projectId: project.id, content: 'rule one', kind: 'startup', createdBy: 'operator' });
    const rule2 = store.sessionRules.create({ projectId: project.id, content: 'rule two', kind: 'startup', createdBy: 'operator' });
    const delivery = writtenDelivery(session, project, [rule1.id, rule2.id]);

    redelivery.recordAcknowledgedDigest(project.path, session.id, [rule1.id, rule2.id]);

    let pasted = false;
    const outcomes = await redelivery.checkAndRedeliver({
      now: pastGraceNow,
      listCandidates: () => [{ delivery, session }],
      getRules: () => [{ id: rule1.id, content: 'rule one' }, { id: rule2.id, content: 'rule two' }],
      deliverViaOpenChannel: async () => { pasted = true; }
    });

    assert.equal(outcomes[0].status, 'suppressed-already-acknowledged');
    assert.equal(pasted, false);
    const state = JSON.parse(fs.readFileSync(redelivery._redeliveryStatePath(project.path), 'utf8'));
    assert.equal(state[delivery.id], undefined, 'no attempt entry should be reserved for a suppressed candidate');
  });

  it('does NOT suppress — and proceeds to a real redelivery — when the content has genuinely changed since the acknowledgment', async () => {
    const project = makeProject();
    const session = makeSession(project);
    const rule1 = store.sessionRules.create({ projectId: project.id, content: 'rule one', kind: 'startup', createdBy: 'operator' });
    const rule2 = store.sessionRules.create({ projectId: project.id, content: 'rule two', kind: 'startup', createdBy: 'operator' });
    const delivery = writtenDelivery(session, project, [rule1.id, rule2.id]);

    redelivery.recordAcknowledgedDigest(project.path, session.id, [rule1.id, rule2.id]);

    let pasted = false;
    const outcomes = await redelivery.checkAndRedeliver({
      now: pastGraceNow,
      listCandidates: () => [{ delivery, session }],
      // Different content from what was acknowledged above.
      getRules: () => [{ id: rule1.id, content: 'rule one CHANGED' }, { id: rule2.id, content: 'rule two' }],
      deliverViaOpenChannel: async () => { pasted = true; }
    });

    assert.equal(outcomes[0].status, 'redelivered');
    assert.equal(pasted, true);
  });

  it('does NOT suppress a DIFFERENT session\'s delivery, even with identical content acknowledged elsewhere', async () => {
    const project = makeProject();
    const sessionA = makeSession(project);
    const sessionB = makeSession(project);
    const rule1 = store.sessionRules.create({ projectId: project.id, content: 'rule one', kind: 'startup', createdBy: 'operator' });
    const rule2 = store.sessionRules.create({ projectId: project.id, content: 'rule two', kind: 'startup', createdBy: 'operator' });
    const deliveryB = writtenDelivery(sessionB, project, [rule1.id, rule2.id]);

    redelivery.recordAcknowledgedDigest(project.path, sessionA.id, [rule1.id, rule2.id]);

    let pasted = false;
    const outcomes = await redelivery.checkAndRedeliver({
      now: pastGraceNow,
      listCandidates: () => [{ delivery: deliveryB, session: sessionB }],
      getRules: () => [{ id: rule1.id, content: 'rule one' }, { id: rule2.id, content: 'rule two' }],
      deliverViaOpenChannel: async () => { pasted = true; }
    });

    assert.equal(outcomes[0].status, 'redelivered');
    assert.equal(pasted, true);
  });

  it('a corrupt state file is still caught by the EXISTING attempt-state-error refusal — never silently suppressed, never silently delivered past the corruption', async () => {
    const project = makeProject();
    const session = makeSession(project);
    const delivery = writtenDelivery(session, project);

    fs.mkdirSync(path.dirname(redelivery._redeliveryStatePath(project.path)), { recursive: true });
    fs.writeFileSync(redelivery._redeliveryStatePath(project.path), 'not valid json {{{');

    let pasted = false;
    const outcomes = await redelivery.checkAndRedeliver({
      now: pastGraceNow,
      listCandidates: () => [{ delivery, session }],
      getRules: () => [{ id: 1, content: 'rule one' }, { id: 2, content: 'rule two' }],
      deliverViaOpenChannel: async () => { pasted = true; }
    });

    assert.equal(outcomes[0].status, 'attempt-state-error');
    assert.equal(pasted, false);
  });

  it('end-to-end: the real rule-receipt route path (recordAcknowledgedDigest after a confirmed receipt) suppresses the next pass', async () => {
    const project = makeProject();
    const session = makeSession(project);
    const rule1 = store.sessionRules.create({ projectId: project.id, content: 'rule one', kind: 'startup', createdBy: 'operator' });
    const rule2 = store.sessionRules.create({ projectId: project.id, content: 'rule two', kind: 'startup', createdBy: 'operator' });
    const delivery = writtenDelivery(session, project, [rule1.id, rule2.id]);

    // Mirrors exactly what lib/routes/tc.js's POST /api/tc/rule-receipt does
    // once store.sessionRuleDeliveries.markDelivered succeeds.
    const upgraded = store.sessionRuleDeliveries.markDelivered(delivery.id);
    assert.ok(upgraded, 'precondition: the receipt genuinely upgrades the row');
    redelivery.recordAcknowledgedDigest(project.path, upgraded.sessionId, upgraded.ruleIds);

    // Re-sync rotates the ids but not the content — a NEW written row for
    // the SAME session, same content, different numeric ids.
    const rule1b = store.sessionRules.create({ projectId: project.id, content: 'rule one', kind: 'startup', createdBy: 'operator' });
    const rule2b = store.sessionRules.create({ projectId: project.id, content: 'rule two', kind: 'startup', createdBy: 'operator' });
    const laterDelivery = writtenDelivery(session, project, [rule1b.id, rule2b.id]);

    let pasted = false;
    const outcomes = await redelivery.checkAndRedeliver({
      now: pastGraceNow,
      listCandidates: () => [{ delivery: laterDelivery, session }],
      getRules: () => [{ id: rule1b.id, content: 'rule one' }, { id: rule2b.id, content: 'rule two' }],
      deliverViaOpenChannel: async () => { pasted = true; }
    });

    assert.equal(outcomes[0].status, 'suppressed-already-acknowledged');
    assert.equal(pasted, false);
  });
});
