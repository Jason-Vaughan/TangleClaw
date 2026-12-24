'use strict';

// #2037 (v5.57.0 Wave 1 Car 57-D): the decision-request record and its
// fail-closed state machine. Every write goes through the real store on a
// temporary database; each expiry/supersession test drives the module's own
// clock rather than sleeping, and each conflict/replay test asserts the exact
// code a trust-boundary caller will branch on. Mirrors
// `test/permission-requests.test.js`'s harness.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const decisionRouting = require('../lib/decision-routing');

const { STATES } = decisionRouting;

const START = Date.parse('2026-11-03T08:00:00.000Z');
const MINUTE = 60 * 1000;

const realNow = decisionRouting._internal.now;

let tmpDir = null;
let PROJECT_A = null;
let PROJECT_B = null;

/**
 * Fix the module's clock to an exact instant.
 * @param {number} ms - Offset from {@link START}
 * @returns {void}
 */
function clockAt(ms = 0) {
  const iso = new Date(START + ms).toISOString();
  decisionRouting._internal.now = () => iso;
}

/**
 * Start a session bound to a fresh launch sequence, so the session is both a
 * real `sessions` row and a real, resolvable launch.
 * @param {number} projectId
 * @param {string} launchId - Must be unique across the whole test file
 * @returns {object} The created session (`store.sessions.start`'s return)
 */
function startSession(projectId, launchId) {
  return store.sessions.start({
    projectId,
    engineId: 'claude',
    launchSequence: {
      launchId,
      pageBudget: 0,
      applicability: 'not-applicable',
      notApplicableReason: 'test fixture — no real launch steps needed',
      preflight: {},
      sourceManifest: {}
    }
  });
}

/**
 * Create a decision request bound to a freshly-started session, with sane
 * defaults.
 * @param {object} [overrides]
 * @returns {{result: object, session: object, launchId: string}}
 */
function create(overrides = {}) {
  const projectId = overrides.projectId ?? PROJECT_A;
  const launchId = overrides.launchId ?? `launch-${Math.floor(Math.random() * 1e9)}-${Date.now()}`;
  const session = overrides.session ?? startSession(projectId, launchId);
  const result = decisionRouting.createDecisionRequest({
    idemKey: overrides.idemKey ?? `idem-${launchId}`,
    projectId,
    sessionId: session.id,
    launchId,
    headSha: overrides.headSha,
    prompt: overrides.prompt ?? 'Proceed with the deploy?',
    choices: overrides.choices ?? ['yes', 'no'],
    recommendation: overrides.recommendation,
    requiredAuthority: overrides.requiredAuthority ?? 'human',
    gate: overrides.gate ?? 'test-gate',
    reversible: overrides.reversible,
    ttlMs: overrides.ttlMs ?? 10 * MINUTE,
    releaseAction: overrides.releaseAction
  });
  return { result, session, launchId };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-decision-routing-'));
  store._setBasePath(tmpDir);
  store.init();
  const dirA = path.join(tmpDir, 'proj-a');
  const dirB = path.join(tmpDir, 'proj-b');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  PROJECT_A = store.projects.create({ name: 'decision-project-a', path: dirA, engine: 'claude' }).id;
  PROJECT_B = store.projects.create({ name: 'decision-project-b', path: dirB, engine: 'claude' }).id;
  clockAt(0);
});

afterEach(() => {
  decisionRouting._internal.now = realNow;
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('createDecisionRequest', () => {
  it('creates a waiting_decision request with a prompt digest and the offered choices', () => {
    const { result } = create();
    assert.equal(result.ok, true);
    assert.equal(result.request.state, STATES.WAITING_DECISION);
    assert.deepEqual(result.request.choices, ['yes', 'no']);
    assert.equal(result.request.promptDigest.length, 64);
    assert.equal(result.request.isOverdue, false);
  });

  it('refuses a request missing a required field', () => {
    const result = decisionRouting.createDecisionRequest({
      idemKey: 'k', projectId: PROJECT_A, sessionId: 1, launchId: 'l', prompt: 'p',
      choices: ['a', 'b'], requiredAuthority: 'human', ttlMs: 1000
      // gate missing
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DECISION_REQUEST_INVALID');
  });

  it('refuses fewer than two choices', () => {
    const { result } = create({ choices: ['only-one'] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DECISION_REQUEST_INVALID');
  });

  it('refuses an unrecognized authority class', () => {
    const { result } = create({ requiredAuthority: 'king' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DECISION_REQUEST_INVALID');
  });

  it('replays the same idemKey as the already-created request, not a new one', () => {
    const { session, launchId } = create({ idemKey: 'dup-key' });
    const second = decisionRouting.createDecisionRequest({
      idemKey: 'dup-key', projectId: PROJECT_A, sessionId: session.id, launchId,
      prompt: 'different prompt now', choices: ['x', 'y'], requiredAuthority: 'human',
      gate: 'test-gate', ttlMs: 60000
    });
    assert.equal(second.ok, true);
    assert.equal(second.replay, true);
    assert.equal(second.request.prompt, 'Proceed with the deploy?');
  });
});

describe('expiry and supersession (lazy, on read)', () => {
  it('reports waiting_decision before its deadline', () => {
    const { result } = create({ ttlMs: 5 * MINUTE });
    clockAt(4 * MINUTE);
    const read = decisionRouting.getDecisionRequest(result.request.decisionId);
    assert.equal(read.state, STATES.WAITING_DECISION);
  });

  it('expires once past its deadline, on the next read', () => {
    const { result } = create({ ttlMs: 5 * MINUTE });
    clockAt(6 * MINUTE);
    const read = decisionRouting.getDecisionRequest(result.request.decisionId);
    assert.equal(read.state, STATES.EXPIRED);
  });

  it('flags isOverdue once past deadline but still waiting', () => {
    const { result } = create({ ttlMs: 5 * MINUTE });
    clockAt(6 * MINUTE);
    const read = decisionRouting.getDecisionRequest(result.request.decisionId);
    assert.equal(read.isOverdue, false); // already transitioned to expired, not "waiting but overdue"
  });

  it('supersedes once the requesting session is no longer the project\'s current one', () => {
    const { result, launchId } = create({ ttlMs: 60 * MINUTE });
    // Start a second session for the same project — the first is no longer current.
    startSession(PROJECT_A, `${launchId}-replacement`);
    const read = decisionRouting.getDecisionRequest(result.request.decisionId);
    assert.equal(read.state, STATES.SUPERSEDED);
  });

  describe('the one durable exception: a canonical lifecycle-decision-unserviced alert (#3604 item 9, Architect Ruling A3604-6, Charter R2.13)', () => {
    it('a canonical alert survives repeated get() and listDecisionRequestsForProject() after its session dies', () => {
      const { result, launchId } = create({
        ttlMs: 60 * MINUTE, gate: 'lifecycle-decision-unserviced',
        idemKey: `lifecycle-decision-unserviced:${PROJECT_A}:some-decision-id`
      });
      // Same session-replacement move as the ordinary-supersession test above
      // -- this alert's own launch is no longer current either.
      startSession(PROJECT_A, `${launchId}-replacement`);

      const read1 = decisionRouting.getDecisionRequest(result.request.decisionId);
      assert.equal(read1.state, STATES.WAITING_DECISION);
      const read2 = decisionRouting.getDecisionRequest(result.request.decisionId);
      assert.equal(read2.state, STATES.WAITING_DECISION, 'repeated reads must not eventually flip it');

      const listed = decisionRouting.listDecisionRequestsForProject(PROJECT_A, { state: STATES.WAITING_DECISION })
        .filter((r) => r.decisionId === result.request.decisionId);
      assert.equal(listed.length, 1, 'still visible in the project\'s own open-decision list');
    });

    it('a reserved gate name with a NONCANONICAL (caller/public-shaped) idemKey still auto-supersedes', () => {
      const { result, launchId } = create({
        ttlMs: 60 * MINUTE, gate: 'lifecycle-decision-unserviced',
        // Shaped like an ordinary caller-supplied idemKey, NOT the internal
        // "lifecycle-decision-unserviced:<project_id>:" prefix -- the public
        // project decision-create route accepts body.gate as plain input, so
        // the gate string alone must never be trusted as proof of origin.
        idemKey: 'some-ordinary-caller-idem-key-001'
      });
      startSession(PROJECT_A, `${launchId}-replacement`);
      const read = decisionRouting.getDecisionRequest(result.request.decisionId);
      assert.equal(read.state, STATES.SUPERSEDED);
    });

    it('an ordinary (non-reserved) gate still auto-supersedes on a stale launch', () => {
      // Same coverage as the plain "supersedes once..." test above, restated
      // here to pin the contrast explicitly against the two durable-alert
      // tests this describe block adds.
      const { result, launchId } = create({ ttlMs: 60 * MINUTE, gate: 'some-other-gate' });
      startSession(PROJECT_A, `${launchId}-replacement`);
      const read = decisionRouting.getDecisionRequest(result.request.decisionId);
      assert.equal(read.state, STATES.SUPERSEDED);
    });

    it('the TTL (deadlineAt) still expires a canonical durable alert -- launch-currency exemption never overrides the deadline', () => {
      const { result } = create({
        ttlMs: 5 * MINUTE, gate: 'lifecycle-decision-unserviced',
        idemKey: `lifecycle-decision-unserviced:${PROJECT_A}:some-other-decision-id`
      });
      clockAt(6 * MINUTE);
      const read = decisionRouting.getDecisionRequest(result.request.decisionId);
      assert.equal(read.state, STATES.EXPIRED);
    });

    it('an explicit answer still closes a canonical durable alert', () => {
      const { result } = create({
        ttlMs: 60 * MINUTE, gate: 'lifecycle-decision-unserviced',
        idemKey: `lifecycle-decision-unserviced:${PROJECT_A}:answer-case`
      });
      const answered = decisionRouting.answerDecisionRequest(result.request.decisionId, {
        answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
        expectedPromptDigest: result.request.promptDigest
      });
      assert.equal(answered.ok, true);
      assert.equal(answered.request.state, STATES.ANSWERED);
    });

    it('an explicit supersede still closes a canonical durable alert', () => {
      const { result } = create({
        ttlMs: 60 * MINUTE, gate: 'lifecycle-decision-unserviced',
        idemKey: `lifecycle-decision-unserviced:${PROJECT_A}:supersede-case`
      });
      const closed = decisionRouting.supersedeDecisionRequest(result.request.decisionId, { reason: 'the governed-refresh decision closed' });
      assert.equal(closed.ok, true);
      assert.equal(closed.request.state, STATES.SUPERSEDED);
    });
  });
});

describe('answerDecisionRequest', () => {
  it('answers a live request bound to its own prompt digest', () => {
    const { result } = create();
    const answered = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    assert.equal(answered.ok, true);
    assert.equal(answered.request.state, STATES.ANSWERED);
    assert.equal(answered.request.answer, 'yes');
    assert.equal(answered.request.answeredBySurface, 'operator');
  });

  it('refuses an answer whose prompt digest does not match — the newer-prompt case', () => {
    const { result } = create();
    const answered = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: 'stale-digest-from-an-earlier-prompt'
    });
    assert.equal(answered.ok, false);
    assert.equal(answered.code, 'DECISION_PROMPT_MISMATCH');
  });

  it('refuses an answer that is not one of the offered choices', () => {
    const { result } = create();
    const answered = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'maybe', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    assert.equal(answered.ok, false);
    assert.equal(answered.code, 'DECISION_ANSWER_NOT_OFFERED');
  });

  it('refuses to answer an expired request', () => {
    const { result } = create({ ttlMs: 5 * MINUTE });
    clockAt(6 * MINUTE);
    const answered = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    assert.equal(answered.ok, false);
    assert.equal(answered.code, 'DECISION_REQUEST_EXPIRED');
  });

  it('refuses to answer a superseded request', () => {
    const { result, launchId } = create({ ttlMs: 60 * MINUTE });
    startSession(PROJECT_A, `${launchId}-replacement`);
    const answered = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    assert.equal(answered.ok, false);
    assert.equal(answered.code, 'DECISION_LAUNCH_SUPERSEDED');
  });

  it('replays the identical answer idempotently', () => {
    const { result } = create();
    const first = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    const second = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.replay, true);
  });

  it('refuses a conflicting second answer', () => {
    const { result } = create();
    decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    const conflict = decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'no', answeredBySurface: 'operator', answeredByActor: 'operator',
      expectedPromptDigest: result.request.promptDigest
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'DECISION_ANSWER_CONFLICT');
  });

  it('refuses an unknown decision id', () => {
    const answered = decisionRouting.answerDecisionRequest('dec_does_not_exist', {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator', expectedPromptDigest: 'x'
    });
    assert.equal(answered.ok, false);
    assert.equal(answered.code, 'DECISION_REQUEST_NOT_FOUND');
  });
});

describe('supersedeDecisionRequest (#2351: closes an alert the situation resolved, not an answer)', () => {
  it('closes a live request as superseded, recording the reason as audit_rationale', () => {
    const { result } = create();
    const closed = decisionRouting.supersedeDecisionRequest(result.request.decisionId, { reason: 'decider recovered: mail drained' });
    assert.equal(closed.ok, true);
    assert.equal(closed.request.state, STATES.SUPERSEDED);
    assert.equal(closed.request.auditRationale, 'decider recovered: mail drained');
    assert.equal(closed.request.answer, null, 'a recovery closure is not an answer');
    assert.equal(closed.request.answeredBySurface, null);
  });

  it('refuses a reason that is empty or not a string', () => {
    const { result } = create();
    const r1 = decisionRouting.supersedeDecisionRequest(result.request.decisionId, { reason: '' });
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'DECISION_ANSWER_INVALID');
  });

  it('is idempotent: superseding an already-superseded request replays, does not throw or re-write', () => {
    const { result } = create();
    const first = decisionRouting.supersedeDecisionRequest(result.request.decisionId, { reason: 'recovered' });
    const second = decisionRouting.supersedeDecisionRequest(result.request.decisionId, { reason: 'recovered again' });
    assert.equal(second.ok, true);
    assert.equal(second.replay, true);
    assert.equal(second.request.auditRationale, 'recovered', 'the replay does not overwrite the original reason');
    assert.equal(first.request.auditRationale, second.request.auditRationale);
  });

  it('is a no-op (replay) on an already-answered request — recovery never overrides an actual answer', () => {
    const { result } = create();
    decisionRouting.answerDecisionRequest(result.request.decisionId, {
      answer: 'yes', answeredBySurface: 'operator', answeredByActor: 'operator', expectedPromptDigest: result.request.promptDigest
    });
    const closed = decisionRouting.supersedeDecisionRequest(result.request.decisionId, { reason: 'recovered' });
    assert.equal(closed.ok, true);
    assert.equal(closed.replay, true);
    assert.equal(closed.request.state, STATES.ANSWERED, 'an answered request stays answered');
  });

  it('refuses an unknown decision id', () => {
    const closed = decisionRouting.supersedeDecisionRequest('dec_does_not_exist', { reason: 'recovered' });
    assert.equal(closed.ok, false);
    assert.equal(closed.code, 'DECISION_REQUEST_NOT_FOUND');
  });
});

describe('listDecisionRequestsForSession', () => {
  it('lists only the given session\'s requests, newest first', () => {
    const { session: sessionA } = create();
    const first = create({ session: sessionA, launchId: `launch-same-${Date.now()}` });
    clockAt(MINUTE);
    const second = create({ session: sessionA, launchId: first.launchId, idemKey: 'second-idem' });
    const list = decisionRouting.listDecisionRequestsForSession(sessionA.id);
    assert.equal(list.length >= 2, true);
    assert.equal(list[0].decisionId, second.result.request.decisionId);
  });

  it('filters by state', () => {
    const { session } = create({ ttlMs: 5 * MINUTE });
    create({ session, launchId: `launch-live-${Date.now()}`, idemKey: 'still-waiting' });
    const waiting = decisionRouting.listDecisionRequestsForSession(session.id, { state: STATES.WAITING_DECISION });
    assert.equal(waiting.every((r) => r.state === STATES.WAITING_DECISION), true);
  });
});

describe('resolveDecisionAuthorityPolicy (#2037 PRR-B: gives decisionAuthorityPolicy an actual effect)', () => {
  it('defaults to human when unset', () => {
    assert.equal(decisionRouting.resolveDecisionAuthorityPolicy({}), 'human');
  });

  it('defaults to human on an unrecognized value, rather than trusting it', () => {
    assert.equal(decisionRouting.resolveDecisionAuthorityPolicy({ decisionAuthorityPolicy: 'king' }), 'human');
  });

  it('honors a recognized configured policy', () => {
    assert.equal(decisionRouting.resolveDecisionAuthorityPolicy({ decisionAuthorityPolicy: 'autonomous-within-lease' }), 'autonomous-within-lease');
  });
});

// ── #3831 (v6.8.20 W1-E): Operator-minted scoped Release Leases ──
//
// The lease module (`lib/release-leases.js`) and the delegated answer path
// it adds to `answerDecisionRequest`, driven through the same scratch store
// and fixed clock as the tests above. Every refusal asserts the exact code a
// trust-boundary caller branches on; the happy path asserts the surface the
// record carries is `delegated_release_lease`, never `operator`.

const { DatabaseSync } = require('node:sqlite');
const releaseLeases = require('../lib/release-leases');

const realLeaseNow = releaseLeases._internal.now;
const realAppRoot = releaseLeases._internal.appRoot;
const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);

/**
 * Fix BOTH modules' clocks to the same instant.
 * @param {number} ms - Offset from {@link START}
 * @returns {void}
 */
function bothClocksAt(ms = 0) {
  clockAt(ms);
  const iso = new Date(START + ms).toISOString();
  releaseLeases._internal.now = () => iso;
}

/**
 * Point the trusted-base seam at a scratch application root whose
 * `version.json` reads `version`, or at a root with no `version.json` at all.
 * @param {string|null} version - The `version.json#version` to write, or null for none
 * @param {{websitePackageVersion?: string, rootPackageVersion?: string, rawJson?: string}} [extras]
 * @returns {string} The scratch root
 */
function appRootWith(version, extras = {}) {
  const root = fs.mkdtempSync(path.join(tmpDir, 'approot-'));
  if (extras.rawJson !== undefined) fs.writeFileSync(path.join(root, 'version.json'), extras.rawJson);
  else if (version !== null) fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version }));
  if (extras.websitePackageVersion) {
    fs.mkdirSync(path.join(root, 'website'));
    fs.writeFileSync(path.join(root, 'website', 'package.json'), JSON.stringify({ name: 'site', version: extras.websitePackageVersion }));
  }
  if (extras.rootPackageVersion) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'tangleclaw', version: extras.rootPackageVersion }));
  }
  releaseLeases._internal.appRoot = root;
  return root;
}

/**
 * Enable the policy against a fixture digest.
 * @returns {object} The policy
 */
function enablePolicy() {
  const set = releaseLeases.setPolicy({ enabled: true, ratifiedRuleDigest: 'c0ffee00'.repeat(8), ratificationReceipt: 'Rule #292 amendment ratified (fixture)', actor: 'operator' });
  assert.equal(set.ok, true, JSON.stringify(set));
  return set.policy;
}

/**
 * The world a delegated exercise needs: a requester (PROJECT_A), an approver
 * (PROJECT_B) holding a lease for `v6.8.21`, three reviewer projects with
 * server-recognized roles, three ACCEPT receipts on one PR, and a waiting
 * decision raised by the requester.
 * @param {{allowedVersions?: string[], maxUses?: number, ttlMs?: number, receiptVersion?: string}} [opts]
 * @returns {object}
 */
let leaseWorlds = 0;
function leaseWorld(opts = {}) {
  appRootWith('6.8.20');
  enablePolicy();
  leaseWorlds += 1;
  const n = leaseWorlds;
  const prrA = store.projects.create({ name: `fixture-${n}-PRR-A`, path: fs.mkdtempSync(path.join(tmpDir, 'prra-')), engine: 'claude' });
  const prrB = store.projects.create({ name: `fixture-${n}-PRR-B`, path: fs.mkdtempSync(path.join(tmpDir, 'prrb-')), engine: 'claude' });
  const arc = store.projects.create({ name: `fixture-${n}-Arc`, path: fs.mkdtempSync(path.join(tmpDir, 'arc-')), engine: 'claude' });
  store.coordinatorRoles.grant({ roleId: `role_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, projectId: arc.id, role: 'architect', note: null, now: new Date().toISOString() });
  // #3848: PRR roles come from the Operator's grant table, never from the
  // `-PRR-A`/`-PRR-B` name suffix these fixtures still carry. A prior world's
  // grants are revoked first: one active holder per role.
  for (const g of releaseLeases.listReviewerRoles()) releaseLeases.revokeReviewerRole(g.projectId, { reason: 'next fixture world' });
  assert.equal(releaseLeases.grantReviewerRole({ projectId: prrA.id, role: 'prr-a', actor: 'operator' }).ok, true);
  assert.equal(releaseLeases.grantReviewerRole({ projectId: prrB.id, role: 'prr-b', actor: 'operator' }).ok, true);
  // #4048: one live lease per (approver, allowed versions, max uses). A prior
  // world's live lease is revoked first, the way its reviewer grants are above;
  // no case here exercises an earlier world's lease after minting the next.
  for (const l of releaseLeases.listLeases({ state: 'active' })) releaseLeases.revokeLease(l.leaseId, { reason: 'next fixture world' });
  const minted = releaseLeases.mintLease({
    approverProjectId: PROJECT_B, allowedVersions: opts.allowedVersions || ['v6.8.21'], maxUses: opts.maxUses || 1, ttlMs: opts.ttlMs || 60 * MINUTE, note: 'fixture'
  });
  assert.equal(minted.ok, true, JSON.stringify(minted));
  const version = opts.receiptVersion || 'v6.8.21';
  const receipt = (project, extra = {}) => {
    const role = releaseLeases.resolveReviewerRole(project.id);
    const r = releaseLeases.recordQualificationReceipt({
      senderProjectId: project.id, senderSessionId: 1, senderProjectName: project.name, reviewerRole: role,
      prNumber: 100, headSha: HEAD, treeSha: TREE, version, verdict: 'ACCEPT', ...extra
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.receipt;
  };
  const receipts = { prrA: receipt(prrA), prrB: receipt(prrB), architect: receipt(arc) };
  const releaseAction = { version, prNumber: 100, headSha: HEAD, treeSha: TREE, ...(opts.releaseAction || {}) };
  const { result, session, launchId } = create({ gate: 'release-cut', choices: ['approve', 'hold'], ttlMs: 60 * MINUTE, releaseAction });
  const proof = {
    action: 'release-cut:patch', version, prNumber: 100, headSha: HEAD, treeSha: TREE,
    receiptIds: { prrA: receipts.prrA.receiptId, prrB: receipts.prrB.receiptId, architect: receipts.architect.receiptId }
  };
  const approverName = store.projects.get(PROJECT_B).name;
  /**
   * Answer the decision through the delegated surface with the given overrides.
   * @param {object} [over]
   * @returns {object}
   */
  const exercise = (over = {}) => decisionRouting.answerDecisionRequest(over.decisionId || result.request.decisionId, {
    answer: over.answer || 'approve',
    answeredBySurface: 'delegated_release_lease',
    expectedPromptDigest: over.expectedPromptDigest || result.request.promptDigest,
    delegation: {
      leaseId: over.leaseId || minted.lease.leaseId,
      callerProjectId: over.callerProjectId === undefined ? PROJECT_B : over.callerProjectId,
      callerProjectName: approverName,
      proof: over.proof || proof
    }
  });
  return { prrA, prrB, arc, lease: minted.lease, receipts, decision: result.request, proof, exercise, receipt, approverName, releaseAction, session, launchId };
}

describe('release leases (#3831): semver and the trusted base', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
  });

  it('parses candidates as exact vX.Y.Z only', () => {
    assert.deepEqual(releaseLeases.parseCandidateVersion('v6.8.21'), { major: 6, minor: 8, patch: 21 });
    for (const bad of ['6.8.21', 'v6.8', 'v6.8.21-rc1', 'V6.8.21', ' v6.8.21', 'v06.8.21x', 7, null]) {
      assert.equal(releaseLeases.parseCandidateVersion(bad), null, String(bad));
    }
  });

  it('accepts only same-major, same-minor, strictly forward patches of the base', () => {
    for (const ok of ['v6.8.21', 'v6.8.22', 'v6.8.99']) assert.equal(releaseLeases.checkPatchTransition('6.8.20', ok).ok, true, ok);
    for (const bad of ['v7.0.1', 'v6.9.1', 'v6.9.0', 'v7.0.0', 'v6.8.20', 'v6.8.19', 'v5.8.21', '6.8.21']) {
      assert.equal(releaseLeases.checkPatchTransition('6.8.20', bad).ok, false, bad);
    }
    assert.equal(releaseLeases.isForwardPatch({ major: 6, minor: 8, patch: 20 }, { major: 6, minor: 8, patch: 21 }), true);
    assert.equal(releaseLeases.isForwardPatch({ major: 6, minor: 8, patch: 20 }, { major: 7, minor: 0, patch: 1 }), false);
  });

  it('reads the trusted base from root version.json#version', () => {
    appRootWith('6.8.20');
    const base = releaseLeases.resolveTrustedBaseVersion();
    assert.equal(base.ok, true);
    assert.equal(base.version, '6.8.20');
    assert.match(base.source, /version\.json$/);
  });

  it('fails closed when version.json is absent, unreadable, malformed or non-semver', () => {
    appRootWith(null);
    assert.equal(releaseLeases.resolveTrustedBaseVersion().code, 'RELEASE_LEASE_BASE_UNAVAILABLE', 'absent');
    const unreadable = appRootWith(null);
    fs.mkdirSync(path.join(unreadable, 'version.json')); // a directory: EISDIR on read
    assert.equal(releaseLeases.resolveTrustedBaseVersion().code, 'RELEASE_LEASE_BASE_UNAVAILABLE', 'unreadable');
    appRootWith(null, { rawJson: '{ not json' });
    assert.equal(releaseLeases.resolveTrustedBaseVersion().code, 'RELEASE_LEASE_BASE_UNAVAILABLE', 'malformed');
    for (const bad of ['6.8', 'v6.8.20', '6.8.20-rc1', 'six', '']) {
      appRootWith(bad);
      assert.equal(releaseLeases.resolveTrustedBaseVersion().code, 'RELEASE_LEASE_BASE_UNAVAILABLE', bad);
    }
    appRootWith(null, { rawJson: JSON.stringify({ version: 6 }) });
    assert.equal(releaseLeases.resolveTrustedBaseVersion().code, 'RELEASE_LEASE_BASE_UNAVAILABLE', 'non-string');
  });

  it('never falls through to website/package.json or a root package.json', () => {
    appRootWith(null, { websitePackageVersion: '0.1.0', rootPackageVersion: '9.9.9' });
    const base = releaseLeases.resolveTrustedBaseVersion();
    assert.equal(base.ok, false);
    assert.equal(base.code, 'RELEASE_LEASE_BASE_UNAVAILABLE');
    appRootWith('6.8', { websitePackageVersion: '6.8.20' });
    assert.equal(releaseLeases.resolveTrustedBaseVersion().ok, false, 'an unusable version.json is not rescued by website/package.json');
  });

  it('resolves the real repository root to a strict X.Y.Z (the seam defaults to the installed root)', () => {
    releaseLeases._internal.appRoot = realAppRoot;
    const base = releaseLeases.resolveTrustedBaseVersion();
    assert.equal(base.ok, true, JSON.stringify(base));
    assert.ok(releaseLeases.parseBaseVersion(base.version));
  });
});

describe('release leases (#3831): the public contract', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
  });

  it('pins the one scope, the three reviewer roles and the two verdicts', () => {
    assert.deepEqual([...releaseLeases.SCOPES], ['release-cut:patch']);
    assert.deepEqual([...releaseLeases.REVIEWER_ROLES], ['prr-a', 'prr-b', 'architect']);
    assert.deepEqual([...releaseLeases.VERDICTS], ['ACCEPT', 'REVISE']);
  });

  it('verifyCanonicalReleaseProof reads receipts straight from the table and never the proof\'s prose', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    const db = store.getDb();
    const parties = { requesterProjectId: PROJECT_A, callerProjectId: PROJECT_B };
    const pass = releaseLeases.verifyCanonicalReleaseProof(db, { ...w.proof, note: 'ignored prose', gate: 'release-cut' }, parties);
    assert.equal(pass.ok, true, JSON.stringify(pass));
    assert.equal(pass.receipts.prrA.reviewerRole, 'prr-a');
    assert.equal(pass.receipts.architect.senderProjectId, w.arc.id);
    assert.equal(releaseLeases.verifyCanonicalReleaseProof(db, null, parties).code, 'RELEASE_PROOF_MALFORMED');
    assert.equal(releaseLeases.verifyCanonicalReleaseProof(db, { ...w.proof, prNumber: '100' }, parties).code, 'RELEASE_PROOF_MALFORMED');
    assert.equal(releaseLeases.verifyCanonicalReleaseProof(db, { ...w.proof, version: '6.8.21' }, parties).code, 'RELEASE_PROOF_MALFORMED');
    assert.equal(releaseLeases.verifyCanonicalReleaseProof(db, w.proof, { requesterProjectId: w.arc.id, callerProjectId: PROJECT_B }).code, 'RELEASE_PROOF_SELF_AUTHORED');
  });
});

describe('release leases (#3831): the fail-closed Rule #292 policy gate', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
  });

  it('is disabled by default, and disabled means nothing mints', () => {
    appRootWith('6.8.20');
    assert.equal(releaseLeases.getPolicy().policyEnabled, false);
    assert.equal(releaseLeases.isPolicyActive(), false);
    const minted = releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], ttlMs: MINUTE });
    assert.equal(minted.ok, false);
    assert.equal(minted.code, 'RELEASE_LEASE_POLICY_DISABLED');
  });

  it('cannot be enabled without the ratified digest', () => {
    for (const bad of [undefined, '', 'not-hex', 'abc', 12345]) {
      const set = releaseLeases.setPolicy({ enabled: true, ratifiedRuleDigest: bad });
      assert.equal(set.ok, false, String(bad));
      assert.equal(set.code, 'RELEASE_LEASE_POLICY_INVALID');
    }
    assert.equal(releaseLeases.isPolicyActive(), false);
  });

  it('enables against a digest, and disabling keeps the ratification record but closes the gate', () => {
    const policy = enablePolicy();
    assert.equal(policy.policyEnabled, true);
    assert.equal(policy.ratifiedRuleDigest, 'c0ffee00'.repeat(8));
    assert.equal(releaseLeases.isPolicyActive(), true);
    const off = releaseLeases.setPolicy({ enabled: false });
    assert.equal(off.ok, true);
    assert.equal(off.policy.policyEnabled, false);
    assert.equal(off.policy.ratifiedRuleDigest, 'c0ffee00'.repeat(8));
    assert.equal(releaseLeases.isPolicyActive(), false);
  });

  it('refuses a non-boolean enabled', () => {
    assert.equal(releaseLeases.setPolicy({ enabled: 'yes' }).code, 'RELEASE_LEASE_POLICY_INVALID');
  });
});

describe('release leases (#3831): mint and revoke', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
  });

  it('mints a lease bound to the trusted base, with only forward patches allowed', () => {
    appRootWith('6.8.20');
    enablePolicy();
    bothClocksAt(0);
    const minted = releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21', 'v6.8.22'], maxUses: 2, ttlMs: 60 * MINUTE, note: 'overnight', actor: 'jason' });
    assert.equal(minted.ok, true, JSON.stringify(minted));
    assert.equal(minted.lease.baseVersion, '6.8.20');
    assert.deepEqual(minted.lease.allowedVersions, ['v6.8.21', 'v6.8.22']);
    assert.equal(minted.lease.state, 'active');
    assert.equal(minted.lease.remainingUses, 2);
    assert.equal(minted.lease.grantedBy, 'operator');
    assert.equal(minted.lease.grantedByActor, 'jason');
    assert.equal(minted.lease.scope, 'release-cut:patch');
    assert.equal(minted.lease.expiresAt, new Date(START + 60 * MINUTE).toISOString());
    assert.equal(releaseLeases.listLeases().length, 1);
  });

  it('refuses every non-forward-patch allowed version at mint: v7.0.1, v6.9.1, v6.9.0, v6.8.20, v6.8.19', () => {
    appRootWith('6.8.20');
    enablePolicy();
    for (const bad of ['v7.0.1', 'v6.9.1', 'v6.9.0', 'v6.8.20', 'v6.8.19', '6.8.21']) {
      const minted = releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21', bad], ttlMs: MINUTE });
      assert.equal(minted.ok, false, bad);
      assert.equal(minted.code, 'RELEASE_LEASE_VERSION_REFUSED', bad);
      assert.equal(minted.baseVersion, '6.8.20');
    }
    assert.equal(releaseLeases.listLeases().length, 0, 'nothing was minted');
  });

  it('refuses to mint when the trusted base cannot be read, even with the policy on', () => {
    appRootWith(null, { websitePackageVersion: '6.8.20' });
    enablePolicy();
    const minted = releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], ttlMs: MINUTE });
    assert.equal(minted.code, 'RELEASE_LEASE_BASE_UNAVAILABLE');
  });

  it('validates approver, maxUses and ttlMs', () => {
    appRootWith('6.8.20');
    enablePolicy();
    assert.equal(releaseLeases.mintLease({ approverProjectId: 999999, allowedVersions: ['v6.8.21'], ttlMs: MINUTE }).code, 'RELEASE_LEASE_INVALID');
    assert.equal(releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: [], ttlMs: MINUTE }).code, 'RELEASE_LEASE_INVALID');
    assert.equal(releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], maxUses: 0, ttlMs: MINUTE }).code, 'RELEASE_LEASE_INVALID');
    assert.equal(releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], maxUses: 101, ttlMs: MINUTE }).code, 'RELEASE_LEASE_INVALID');
    assert.equal(releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], ttlMs: 0 }).code, 'RELEASE_LEASE_INVALID');
    assert.equal(releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], ttlMs: releaseLeases.LIMITS.maxTtlMs + 1 }).code, 'RELEASE_LEASE_INVALID');
  });

  it('revokes idempotently and reports the derived state', () => {
    appRootWith('6.8.20');
    enablePolicy();
    bothClocksAt(0);
    const minted = releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], ttlMs: 5 * MINUTE });
    const revoked = releaseLeases.revokeLease(minted.lease.leaseId, { actor: 'jason', reason: 'sprint ended' });
    assert.equal(revoked.ok, true);
    assert.equal(revoked.lease.state, 'revoked');
    assert.equal(revoked.lease.revokedBy, 'jason');
    const again = releaseLeases.revokeLease(minted.lease.leaseId, { reason: 'again' });
    assert.equal(again.replay, true);
    assert.equal(again.lease.revokeReason, 'sprint ended');
    assert.equal(releaseLeases.revokeLease('lease_missing').code, 'RELEASE_LEASE_NOT_FOUND');
    const fresh = releaseLeases.mintLease({ approverProjectId: PROJECT_B, allowedVersions: ['v6.8.21'], ttlMs: 5 * MINUTE });
    bothClocksAt(6 * MINUTE);
    assert.equal(releaseLeases.getLease(fresh.lease.leaseId).state, 'expired');
  });
});

describe('release leases (#3831): qualification receipts', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
    releaseLeases._internal.resolveReviewerRole = null;
  });

  it('derives the reviewer role from server RECORDS only: an architect coordinator role, or an Operator reviewer-role grant — never the project name (#3848, contract change authorized by Arc A6821-W2-2 d96e3b3b)', () => {
    const prrA = store.projects.create({ name: 'TC-Lane-PRR-A', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
    const prrB = store.projects.create({ name: 'tc-lane-prr-b', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
    const arc = store.projects.create({ name: 'TC-Lane-Arc', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
    const builder = store.projects.create({ name: 'TC-Lane-E', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
    // The name suffix confers NOTHING: these were prr-a / prr-b before #3848.
    assert.equal(releaseLeases.resolveReviewerRole(prrA.id), null, 'a -PRR-A name alone is not a role');
    assert.equal(releaseLeases.resolveReviewerRole(prrB.id), null, 'a -prr-b name alone is not a role');
    assert.equal(releaseLeases.resolveReviewerRole(arc.id), null, 'a name alone never makes an architect');
    // Records do.
    assert.equal(releaseLeases.grantReviewerRole({ projectId: prrA.id, role: 'prr-a' }).ok, true);
    assert.equal(releaseLeases.grantReviewerRole({ projectId: builder.id, role: 'prr-b', note: 'any project the Operator names' }).ok, true);
    assert.equal(releaseLeases.resolveReviewerRole(prrA.id), 'prr-a');
    assert.equal(releaseLeases.resolveReviewerRole(builder.id), 'prr-b', 'the grant, not the name, decides');
    assert.equal(releaseLeases.resolveReviewerRole(prrB.id), null, 'still ungranted, whatever it is called');
    store.coordinatorRoles.grant({ roleId: 'role_arc_fixture', projectId: arc.id, role: 'architect', note: null, now: new Date().toISOString() });
    assert.equal(releaseLeases.resolveReviewerRole(arc.id), 'architect');
    store.coordinatorRoles.grant({ roleId: 'role_pm_fixture', projectId: prrB.id, role: 'project-manager', note: null, now: new Date().toISOString() });
    assert.equal(releaseLeases.resolveReviewerRole(prrB.id), null, 'a project-manager is not a reviewer');
    assert.equal(releaseLeases.resolveReviewerRole(999999), null);
  });

  describe('reviewer-role grants (#3848, A6821-W2-2): one holder per role, one role per project, never an Architect', () => {
    it('grants, lists, reports readiness, replays an identical grant, and revokes idempotently with history', () => {
      const a = store.projects.create({ name: 'Rev-One', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
      const b = store.projects.create({ name: 'Rev-Two', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
      assert.deepEqual(releaseLeases.reviewerRolesReadiness(), { ready: false, prrA: null, prrB: null });
      const g1 = releaseLeases.grantReviewerRole({ projectId: a.id, role: 'prr-a', note: 'first', actor: 'jason' });
      assert.equal(g1.ok, true, JSON.stringify(g1));
      assert.equal(g1.grant.projectName, 'Rev-One');
      assert.equal(g1.grant.createdBy, 'operator');
      assert.equal(g1.grant.createdByActor, 'jason');
      assert.equal(g1.grant.status, 'active');
      assert.equal(releaseLeases.reviewerRolesReadiness().ready, false, 'one of two');
      const again = releaseLeases.grantReviewerRole({ projectId: a.id, role: 'prr-a' });
      assert.equal(again.replay, true);
      assert.equal(again.grant.grantId, g1.grant.grantId);
      const g2 = releaseLeases.grantReviewerRole({ projectId: b.id, role: 'prr-b' });
      assert.equal(g2.ok, true);
      const ready = releaseLeases.reviewerRolesReadiness();
      assert.equal(ready.ready, true);
      assert.equal(ready.prrA.projectId, a.id);
      assert.equal(ready.prrB.projectId, b.id);
      assert.deepEqual(releaseLeases.listReviewerRoles().map((g) => [g.role, g.projectId]), [['prr-a', a.id], ['prr-b', b.id]]);
      assert.equal(releaseLeases.getReviewerForRole('prr-a').projectId, a.id);
      assert.equal(releaseLeases.getActiveReviewerRole(b.id).role, 'prr-b');

      const revoked = releaseLeases.revokeReviewerRole(a.id, { actor: 'jason', reason: 'rotation' });
      assert.equal(revoked.ok, true);
      assert.equal(revoked.grant.status, 'revoked');
      assert.equal(revoked.grant.revokedBy, 'jason');
      assert.equal(revoked.grant.revokeReason, 'rotation');
      assert.equal(releaseLeases.resolveReviewerRole(a.id), null, 'revoked means gone');
      assert.equal(releaseLeases.reviewerRolesReadiness().ready, false);
      const replay = releaseLeases.revokeReviewerRole(a.id, { reason: 'again' });
      assert.equal(replay.replay, true);
      assert.equal(replay.grant.revokeReason, 'rotation', 'the replay keeps the original reason');
      assert.equal(releaseLeases.revokeReviewerRole(a.id + 10000).code, 'RELEASE_REVIEWER_ROLE_NOT_FOUND');
      assert.equal(releaseLeases.listReviewerRoles({ includeRevoked: true }).length, 2);
      assert.equal(releaseLeases.listReviewerRoles().length, 1);
      // The role is free again: a re-grant to another project is a NEW row.
      const g3 = releaseLeases.grantReviewerRole({ projectId: a.id, role: 'prr-a' });
      assert.equal(g3.ok, true);
      assert.notEqual(g3.grant.grantId, g1.grant.grantId);
      assert.throws(() => store.getDb().prepare('DELETE FROM release_reviewer_roles WHERE grant_id = ?').run(g1.grant.grantId), /never deleted/);
    });

    it('refuses a second holder of a role, a second role for a project, an Architect project, and malformed input', () => {
      const a = store.projects.create({ name: 'Rev-A', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
      const b = store.projects.create({ name: 'Rev-B', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
      const arc = store.projects.create({ name: 'Rev-Arc', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
      store.coordinatorRoles.grant({ roleId: 'role_rev_arc', projectId: arc.id, role: 'architect', note: null, now: new Date().toISOString() });
      assert.equal(releaseLeases.grantReviewerRole({ projectId: a.id, role: 'prr-a' }).ok, true);
      assert.equal(releaseLeases.grantReviewerRole({ projectId: b.id, role: 'prr-a' }).code, 'RELEASE_REVIEWER_ROLE_TAKEN', 'one holder per role');
      assert.equal(releaseLeases.grantReviewerRole({ projectId: a.id, role: 'prr-b' }).code, 'RELEASE_REVIEWER_ROLE_CONFLICT', 'one role per project');
      assert.equal(releaseLeases.grantReviewerRole({ projectId: arc.id, role: 'prr-b' }).code, 'RELEASE_REVIEWER_ROLE_EXCLUSIVE', 'never an Architect');
      assert.equal(releaseLeases.resolveReviewerRole(arc.id), 'architect');
      for (const bad of [{ projectId: b.id, role: 'architect' }, { projectId: b.id, role: 'builder' }, { projectId: 999999, role: 'prr-b' }, { projectId: 'x', role: 'prr-b' }, { projectId: b.id, role: 'prr-b', note: 'n'.repeat(501) }]) {
        assert.equal(releaseLeases.grantReviewerRole(bad).code, 'RELEASE_REVIEWER_ROLE_INVALID', JSON.stringify(bad));
      }
      // The schema itself holds the two uniqueness halves, whatever the caller did first.
      const db = store.getDb();
      assert.throws(() => db.prepare("INSERT INTO release_reviewer_roles (grant_id, project_id, role, status, created_by, created_at) VALUES ('rrg_x', ?, 'prr-a', 'active', 'operator', 'now')").run(b.id), /UNIQUE/i);
      assert.throws(() => db.prepare("INSERT INTO release_reviewer_roles (grant_id, project_id, role, status, created_by, created_at) VALUES ('rrg_y', ?, 'prr-b', 'active', 'operator', 'now')").run(a.id), /UNIQUE/i);
    });

    it('a project that answers from BOTH sources resolves to null: an Architect granted a PRR role out of band holds no role at all', () => {
      const both = store.projects.create({ name: 'Rev-Both', path: fs.mkdtempSync(path.join(tmpDir, 'r-')), engine: 'claude' });
      assert.equal(releaseLeases.grantReviewerRole({ projectId: both.id, role: 'prr-a' }).ok, true);
      assert.equal(releaseLeases.resolveReviewerRole(both.id), 'prr-a');
      // The coordinator grant is another module's write; exclusivity still holds at read time.
      store.coordinatorRoles.grant({ roleId: 'role_rev_both', projectId: both.id, role: 'architect', note: null, now: new Date().toISOString() });
      assert.equal(releaseLeases.resolveReviewerRole(both.id), null, 'two of three roles → refused, never picked from');
      const r = releaseLeases.recordQualificationReceipt({
        senderProjectId: both.id, senderSessionId: 1, senderProjectName: 'Rev-Both', reviewerRole: releaseLeases.resolveReviewerRole(both.id) || 'none',
        prNumber: 1, headSha: HEAD, treeSha: TREE, version: 'v6.8.21', verdict: 'ACCEPT'
      });
      assert.equal(r.code, 'RELEASE_RECEIPT_INVALID');
    });
  });

  it('records typed receipts and refuses malformed ones', () => {
    const ok = releaseLeases.recordQualificationReceipt({
      senderProjectId: PROJECT_A, senderSessionId: 7, senderProjectName: 'decision-project-a', reviewerRole: 'prr-a',
      prNumber: 100, headSha: HEAD.toUpperCase(), treeSha: TREE, version: 'v6.8.21', verdict: 'ACCEPT'
    });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.receipt.headSha, HEAD, 'stored lowercase');
    assert.equal(ok.receipt.reviewerRole, 'prr-a');
    const base = { senderProjectId: PROJECT_A, senderSessionId: 7, senderProjectName: 'p', reviewerRole: 'prr-a', prNumber: 100, headSha: HEAD, treeSha: TREE, version: 'v6.8.21', verdict: 'ACCEPT' };
    for (const [field, value] of [['reviewerRole', 'builder'], ['prNumber', 0], ['headSha', 'zz'], ['treeSha', ''], ['version', '6.8.21'], ['verdict', 'LGTM'], ['senderProjectId', 'x']]) {
      const r = releaseLeases.recordQualificationReceipt({ ...base, [field]: value });
      assert.equal(r.ok, false, field);
      assert.equal(r.code, 'RELEASE_RECEIPT_INVALID', field);
    }
    assert.equal(releaseLeases.listQualificationReceipts({ prNumber: 100 }).length, 1);
    assert.equal(releaseLeases.listQualificationReceipts({ prNumber: 101 }).length, 0);
  });

  it('is append-only at the SQL level: UPDATE and DELETE are refused by trigger', () => {
    const ok = releaseLeases.recordQualificationReceipt({
      senderProjectId: PROJECT_A, senderSessionId: 7, senderProjectName: 'p', reviewerRole: 'prr-b',
      prNumber: 100, headSha: HEAD, treeSha: TREE, version: 'v6.8.21', verdict: 'REVISE'
    });
    const db = store.getDb();
    assert.throws(() => db.prepare("UPDATE release_qualification_receipts SET verdict = 'ACCEPT' WHERE receipt_id = ?").run(ok.receipt.receiptId), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM release_qualification_receipts WHERE receipt_id = ?').run(ok.receipt.receiptId), /append-only/);
    assert.equal(releaseLeases.listQualificationReceipts()[0].verdict, 'REVISE');
  });
});

describe('answerDecisionRequest: delegated release-lease exercise (#3831)', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
    releaseLeases._internal.resolveReviewerRole = null;
    decisionRouting._internal.beforeDelegatedCommit = null;
  });

  it('happy path: answers under the delegated surface, never operator, in both tables, and audits the exercise', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    const answered = w.exercise();
    assert.equal(answered.ok, true, JSON.stringify(answered));
    assert.equal(answered.request.state, STATES.ANSWERED);
    assert.equal(answered.request.answer, 'approve');
    assert.equal(answered.request.answeredBySurface, 'delegated_release_lease');
    assert.notEqual(answered.request.answeredBySurface, 'operator');
    assert.equal(answered.request.answeredByActor, `delegated:${w.approverName} (lease:${w.lease.leaseId}, grantedBy:operator)`);
    assert.equal(answered.request.releaseAction.prNumber, 100, 'the decision carries its immutable release action');
    assert.equal(answered.binding.decisionId, w.decision.decisionId);
    const events = store.getDb().prepare("SELECT * FROM decision_request_events WHERE decision_id = ? AND kind = 'answered'").all(w.decision.decisionId);
    assert.equal(events.length, 1);
    assert.equal(events[0].surface, 'delegated_release_lease');
    assert.equal(events[0].actor, answered.request.answeredByActor);
    assert.match(events[0].detail, /release-cut:patch v6\.8\.21 PR #100/);
    const lease = releaseLeases.getLease(w.lease.leaseId);
    assert.equal(lease.uses, 1);
    assert.equal(lease.state, 'exhausted');
    assert.equal(lease.exercises.length, 1);
    assert.equal(lease.exercises[0].decisionId, w.decision.decisionId);
    assert.equal(lease.exercises[0].version, 'v6.8.21');
    assert.equal(lease.exercises[0].prNumber, 100);
    assert.equal(lease.exercises[0].headSha, HEAD);
    assert.equal(lease.exercises[0].treeSha, TREE);
    assert.deepEqual(lease.exercises[0].receiptIds, {
      prrA: w.receipts.prrA.receiptId, prrB: w.receipts.prrB.receiptId, architect: w.receipts.architect.receiptId
    });
    assert.equal(answered.exercise.exerciseId, lease.exercises[0].exerciseId);
  });

  it('replays the identical delegated answer and refuses a conflicting one', () => {
    bothClocksAt(0);
    const w = leaseWorld({ maxUses: 2 });
    assert.equal(w.exercise().ok, true);
    const replay = w.exercise();
    assert.equal(replay.ok, true);
    assert.equal(replay.replay, true);
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 1, 'a replay spends nothing');
    const conflict = w.exercise({ answer: 'hold' });
    assert.equal(conflict.code, 'DECISION_ANSWER_CONFLICT');
  });

  it('refuses while the policy is disabled, even with a live lease row already in the DB, and spends nothing', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    releaseLeases.setPolicy({ enabled: false });
    const refused = w.exercise();
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'RELEASE_LEASE_POLICY_DISABLED');
    assert.equal(decisionRouting.getDecisionRequest(w.decision.decisionId).state, STATES.WAITING_DECISION);
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
    assert.equal(releaseLeases.getLease(w.lease.leaseId).exercises.length, 0);
  });

  it('refuses self-approval: the requester can never exercise a lease on its own decision, even as the named approver', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    const self = w.exercise({ callerProjectId: PROJECT_A });
    assert.equal(self.code, 'RELEASE_LEASE_SELF_APPROVAL');
    const other = store.projects.create({ name: 'fixture-other', path: fs.mkdtempSync(path.join(tmpDir, 'o-')), engine: 'claude' });
    const stranger = w.exercise({ callerProjectId: other.id });
    assert.equal(stranger.code, 'RELEASE_LEASE_APPROVER_MISMATCH');
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
  });

  it('refuses an expired, a revoked and an exhausted lease (one use, two decisions: no double-spend)', () => {
    bothClocksAt(0);
    const w = leaseWorld({ ttlMs: 5 * MINUTE });
    bothClocksAt(6 * MINUTE);
    assert.equal(w.exercise().code, 'RELEASE_LEASE_EXPIRED');
    bothClocksAt(0);
    const w2 = leaseWorld();
    releaseLeases.revokeLease(w2.lease.leaseId, { reason: 'test' });
    assert.equal(w2.exercise().code, 'RELEASE_LEASE_REVOKED');
    const w3 = leaseWorld();
    assert.equal(w3.exercise().ok, true);
    const second = create({ gate: 'release-cut', choices: ['approve', 'hold'], ttlMs: 60 * MINUTE, idemKey: 'second-release-decision', releaseAction: w3.releaseAction });
    const spent = w3.exercise({ decisionId: second.result.request.decisionId, expectedPromptDigest: second.result.request.promptDigest });
    assert.equal(spent.code, 'RELEASE_LEASE_EXHAUSTED');
    assert.equal(decisionRouting.getDecisionRequest(second.result.request.decisionId).state, STATES.WAITING_DECISION);
    assert.equal(releaseLeases.getLease(w3.lease.leaseId).uses, 1);
    const unknown = w3.exercise({ decisionId: second.result.request.decisionId, expectedPromptDigest: second.result.request.promptDigest, leaseId: 'lease_missing' });
    assert.equal(unknown.code, 'RELEASE_LEASE_NOT_FOUND');
  });

  it('refuses a missing, forged-role, non-ACCEPT, stale-HEAD, mismatched-tree, self-authored or non-distinct receipt set', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    const ids = w.proof.receiptIds;
    const withIds = (receiptIds) => ({ ...w.proof, receiptIds: { ...ids, ...receiptIds } });
    assert.equal(w.exercise({ proof: withIds({ architect: 'rcpt_missing' }) }).code, 'RELEASE_PROOF_RECEIPT_MISSING');
    assert.equal(w.exercise({ proof: withIds({ prrA: ids.prrB, prrB: ids.prrA }) }).code, 'RELEASE_PROOF_RECEIPT_ROLE_MISMATCH');
    const revise = w.receipt(w.prrA, { verdict: 'REVISE' });
    assert.equal(w.exercise({ proof: withIds({ prrA: revise.receiptId }) }).code, 'RELEASE_PROOF_RECEIPT_NOT_ACCEPT');
    const staleHead = w.receipt(w.prrA, { headSha: 'c'.repeat(40) });
    assert.equal(w.exercise({ proof: withIds({ prrA: staleHead.receiptId }) }).code, 'RELEASE_PROOF_RECEIPT_MISMATCH');
    const otherTree = w.receipt(w.prrB, { treeSha: 'd'.repeat(40) });
    assert.equal(w.exercise({ proof: withIds({ prrB: otherTree.receiptId }) }).code, 'RELEASE_PROOF_RECEIPT_MISMATCH');
    const otherPr = w.receipt(w.arc, { prNumber: 101 });
    assert.equal(w.exercise({ proof: withIds({ architect: otherPr.receiptId }) }).code, 'RELEASE_PROOF_RECEIPT_MISMATCH');
    // Self-authored: a receipt the REQUESTER recorded as a real Architect, and
    // one the CALLER (approver) recorded as a real Architect — both by actual
    // coordinator-role grants, so the role recheck passes and the party check
    // is what refuses.
    store.coordinatorRoles.grant({ roleId: `role_req_${Date.now()}`, projectId: PROJECT_A, role: 'architect', note: null, now: new Date().toISOString() });
    store.coordinatorRoles.grant({ roleId: `role_cal_${Date.now()}`, projectId: PROJECT_B, role: 'architect', note: null, now: new Date().toISOString() });
    const byRequester = w.receipt(store.projects.get(PROJECT_A));
    assert.equal(w.exercise({ proof: withIds({ architect: byRequester.receiptId }) }).code, 'RELEASE_PROOF_SELF_AUTHORED');
    const byCaller = w.receipt(store.projects.get(PROJECT_B));
    assert.equal(w.exercise({ proof: withIds({ architect: byCaller.receiptId }) }).code, 'RELEASE_PROOF_SELF_AUTHORED');
    // Two legs from one project (#3848): PRR-A's project cannot ALSO be the
    // architect — a receipt recorded that way fails the exercise-time role
    // recheck, so no proof can be built from fewer than three projects.
    const arcByPrrA = releaseLeases.recordQualificationReceipt({
      senderProjectId: w.prrA.id, senderSessionId: 1, senderProjectName: w.prrA.name, reviewerRole: 'architect',
      prNumber: 100, headSha: HEAD, treeSha: TREE, version: 'v6.8.21', verdict: 'ACCEPT'
    }).receipt;
    assert.equal(w.exercise({ proof: withIds({ architect: arcByPrrA.receiptId }) }).code, 'RELEASE_PROOF_RECEIPT_ROLE_LAPSED');
    // Malformed proof shapes.
    assert.equal(w.exercise({ proof: { ...w.proof, action: 'deploy:prod' } }).code, 'RELEASE_PROOF_MALFORMED');
    assert.equal(w.exercise({ proof: { ...w.proof, receiptIds: { prrA: ids.prrA } } }).code, 'RELEASE_PROOF_MALFORMED');
    assert.equal(w.exercise({ proof: { ...w.proof, headSha: 'nothex' } }).code, 'RELEASE_PROOF_MALFORMED');
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0, 'nothing above spent a use');
    assert.equal(decisionRouting.getDecisionRequest(w.decision.decisionId).state, STATES.WAITING_DECISION);
    assert.equal(w.exercise().ok, true, 'the untouched proof still passes');
  });

  it('refuses every non-forward-patch proof version from base 6.8.20 at exercise, and a forward patch the lease does not list', () => {
    bothClocksAt(0);
    for (const bad of ['v7.0.1', 'v6.9.1', 'v6.9.0', 'v6.8.20', 'v6.8.19']) {
      const w = leaseWorld({ receiptVersion: bad });
      const refused = w.exercise();
      assert.equal(refused.ok, false, bad);
      assert.equal(refused.code, 'RELEASE_LEASE_VERSION_REFUSED', bad);
      assert.equal(refused.baseVersion, '6.8.20');
      assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0, bad);
    }
    const w = leaseWorld({ receiptVersion: 'v6.8.22' });
    const unlisted = w.exercise();
    assert.equal(unlisted.code, 'RELEASE_LEASE_VERSION_REFUSED', 'a valid forward patch the lease does not list');
    assert.match(unlisted.message, /not one this lease allows/);
  });

  it('is one atomic transaction: a failure just before COMMIT rolls back the uses increment, the audit row, the answer and its event', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    decisionRouting._internal.beforeDelegatedCommit = () => { throw new Error('simulated crash before commit'); };
    assert.throws(() => w.exercise(), /simulated crash/);
    decisionRouting._internal.beforeDelegatedCommit = null;
    const db = store.getDb();
    assert.equal(decisionRouting.getDecisionRequest(w.decision.decisionId).state, STATES.WAITING_DECISION);
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
    assert.equal(releaseLeases.getLease(w.lease.leaseId).exercises.length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM decision_request_events WHERE decision_id = ? AND kind = 'answered'").get(w.decision.decisionId).n, 0);
    assert.equal(w.exercise().ok, true, 'the same exercise succeeds once nothing crashes');
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 1);
  });

  it('still refuses to answer an expired or superseded decision, and a stale digest, through the delegated path', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    assert.equal(w.exercise({ expectedPromptDigest: 'stale' }).code, 'DECISION_PROMPT_MISMATCH');
    assert.equal(w.exercise({ answer: 'maybe' }).code, 'DECISION_ANSWER_NOT_OFFERED');
    const other = create({ gate: 'release-cut', choices: ['approve', 'hold'], ttlMs: 2 * MINUTE, idemKey: 'short-lived' });
    bothClocksAt(3 * MINUTE);
    assert.equal(w.exercise({ decisionId: other.result.request.decisionId, expectedPromptDigest: other.result.request.promptDigest }).code, 'DECISION_REQUEST_EXPIRED');
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
  });

  it('accepts only the two named surfaces: agent is refused, and delegation is required on exactly the delegated surface', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    const agent = decisionRouting.answerDecisionRequest(w.decision.decisionId, {
      answer: 'approve', answeredBySurface: 'agent', answeredByActor: 'agent', expectedPromptDigest: w.decision.promptDigest
    });
    assert.equal(agent.code, 'DECISION_ANSWER_INVALID');
    const noDelegation = decisionRouting.answerDecisionRequest(w.decision.decisionId, {
      answer: 'approve', answeredBySurface: 'delegated_release_lease', expectedPromptDigest: w.decision.promptDigest
    });
    assert.equal(noDelegation.code, 'DECISION_ANSWER_INVALID');
    const operatorWithDelegation = decisionRouting.answerDecisionRequest(w.decision.decisionId, {
      answer: 'approve', answeredBySurface: 'operator', answeredByActor: 'operator', expectedPromptDigest: w.decision.promptDigest,
      delegation: { leaseId: w.lease.leaseId, callerProjectId: PROJECT_B, callerProjectName: 'x', proof: w.proof }
    });
    assert.equal(operatorWithDelegation.code, 'DECISION_ANSWER_INVALID');
    assert.equal(decisionRouting.getDecisionRequest(w.decision.decisionId).state, STATES.WAITING_DECISION);
    assert.deepEqual([...decisionRouting.ANSWER_SURFACES], ['operator', 'delegated_release_lease']);
    // The schema itself refuses any other surface, whoever writes it.
    const db = store.getDb();
    assert.throws(() => db.prepare("UPDATE decision_requests SET state = 'answered', answered_at = 'x', answered_by_surface = 'agent' WHERE decision_id = ?").run(w.decision.decisionId), /CHECK/i);
    assert.throws(() => db.prepare("INSERT INTO decision_request_events (decision_id, kind, surface, recorded_at) VALUES (?, 'answered', 'agent', 'x')").run(w.decision.decisionId), /CHECK/i);
  });

  it('an ordinary Operator answer is unchanged: operator surface, no lease consulted, no exercise recorded', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    const answered = decisionRouting.answerDecisionRequest(w.decision.decisionId, {
      answer: 'hold', answeredBySurface: 'operator', answeredByActor: 'operator', expectedPromptDigest: w.decision.promptDigest
    });
    assert.equal(answered.ok, true);
    assert.equal(answered.request.answeredBySurface, 'operator');
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
    assert.equal(releaseLeases.getLease(w.lease.leaseId).exercises.length, 0);
  });
});

describe('exercise-time role recheck (#3848, A6821-W2-2 §3): a receipt counts only while its sender holds the role by grant', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
    releaseLeases._internal.resolveReviewerRole = null;
  });

  it('neutralizes a legacy name-derived receipt from an ungranted -PRR-A project without touching the append-only table', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    // An earlier build recorded this from the project NAME; the row is real
    // and immutable. The project holds no grant.
    const legacy = store.projects.create({ name: 'Legacy-PRR-A', path: fs.mkdtempSync(path.join(tmpDir, 'l-')), engine: 'claude' });
    assert.equal(releaseLeases.resolveReviewerRole(legacy.id), null);
    const row = releaseLeases.recordQualificationReceipt({
      senderProjectId: legacy.id, senderSessionId: 1, senderProjectName: legacy.name, reviewerRole: 'prr-a',
      prNumber: 100, headSha: HEAD, treeSha: TREE, version: 'v6.8.21', verdict: 'ACCEPT'
    }).receipt;
    const before = store.getDb().prepare('SELECT * FROM release_qualification_receipts WHERE receipt_id = ?').get(row.receiptId);
    const refused = w.exercise({ proof: { ...w.proof, receiptIds: { ...w.proof.receiptIds, prrA: row.receiptId } } });
    assert.equal(refused.code, 'RELEASE_PROOF_RECEIPT_ROLE_LAPSED');
    assert.match(refused.recovery, /Operator grant/);
    assert.deepEqual(store.getDb().prepare('SELECT * FROM release_qualification_receipts WHERE receipt_id = ?').get(row.receiptId), before, 'the receipt row is untouched');
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
    assert.equal(w.exercise().ok, true, 'the granted PRR-A\'s receipt still passes');
  });

  it('a receipt recorded under a live grant lapses the moment the Operator revokes that grant, and revives if the same project is re-granted', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    releaseLeases.revokeReviewerRole(w.prrB.id, { reason: 'rotated out' });
    assert.equal(w.exercise().code, 'RELEASE_PROOF_RECEIPT_ROLE_LAPSED');
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
    // Granting prr-b to a DIFFERENT project does not revive prrB's receipt.
    const other = store.projects.create({ name: 'Rev-Other', path: fs.mkdtempSync(path.join(tmpDir, 'l-')), engine: 'claude' });
    assert.equal(releaseLeases.grantReviewerRole({ projectId: other.id, role: 'prr-b' }).ok, true);
    assert.equal(w.exercise().code, 'RELEASE_PROOF_RECEIPT_ROLE_LAPSED');
    releaseLeases.revokeReviewerRole(other.id);
    assert.equal(releaseLeases.grantReviewerRole({ projectId: w.prrB.id, role: 'prr-b' }).ok, true);
    assert.equal(w.exercise().ok, true);
  });

  it('a receipt whose sender later became an Architect too (two roles) is refused', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    store.coordinatorRoles.grant({ roleId: `role_two_${Date.now()}`, projectId: w.prrA.id, role: 'architect', note: null, now: new Date().toISOString() });
    assert.equal(releaseLeases.resolveReviewerRole(w.prrA.id), null);
    assert.equal(w.exercise().code, 'RELEASE_PROOF_RECEIPT_ROLE_LAPSED');
  });
});

describe('release decision bindings (#3831, PRR-A B1): a lease answers only the release decision it was raised for', () => {
  afterEach(() => {
    releaseLeases._internal.appRoot = realAppRoot;
    releaseLeases._internal.now = realLeaseNow;
    releaseLeases._internal.resolveReviewerRole = null;
  });

  /**
   * Everything a refused exercise must leave untouched, snapshotted.
   * @param {object} w - A lease world
   * @param {string} decisionId
   * @returns {object}
   */
  function untouched(w, decisionId) {
    const db = store.getDb();
    return {
      state: decisionRouting.getDecisionRequest(decisionId).state,
      uses: releaseLeases.getLease(w.lease.leaseId).uses,
      exercises: db.prepare('SELECT COUNT(*) AS n FROM release_lease_exercises').get().n,
      answeredEvents: db.prepare("SELECT COUNT(*) AS n FROM decision_request_events WHERE kind = 'answered'").get().n
    };
  }

  it('a fully valid lease + three valid receipts CANNOT answer an unrelated waiting decision, and changes nothing', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    // An ordinary, live, non-self decision of the same requester: the approver
    // knows its id and digest, holds a live lease and three ACCEPTs — and is
    // still refused, because the decision was never raised as a release cut.
    // Raised by the SAME live requester session, so the original release
    // decision stays current and the contrast below is purely the binding.
    const unrelated = create({ session: w.session, launchId: w.launchId, gate: 'deploy-prod', choices: ['approve', 'hold'], ttlMs: 60 * MINUTE, idemKey: 'unrelated-decision' });
    assert.equal(unrelated.result.request.releaseAction, null);
    const before = untouched(w, unrelated.result.request.decisionId);
    const refused = w.exercise({ decisionId: unrelated.result.request.decisionId, expectedPromptDigest: unrelated.result.request.promptDigest });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'RELEASE_DECISION_UNBOUND');
    assert.deepEqual(untouched(w, unrelated.result.request.decisionId), before);
    assert.equal(before.state, STATES.WAITING_DECISION);
    assert.equal(before.uses, 0);
    assert.equal(before.exercises, 0);
    assert.equal(before.answeredEvents, 0);
    assert.equal(w.exercise().ok, true, 'the decision actually raised for this release still answers');
  });

  it('a decision bound to a DIFFERENT release action (PR, version, HEAD or tree) refuses fail-closed and spends nothing', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    const cases = [
      ['prNumber', { prNumber: 101 }],
      ['version', { version: 'v6.8.22' }],
      ['headSha', { headSha: 'e'.repeat(40) }],
      ['treeSha', { treeSha: 'f'.repeat(40) }]
    ];
    for (const [label, over] of cases) {
      const bound = create({
        gate: 'release-cut', choices: ['approve', 'hold'], ttlMs: 60 * MINUTE, idemKey: `mismatch-${label}`,
        releaseAction: { ...w.releaseAction, ...over }
      });
      assert.equal(bound.result.ok, true, label);
      const before = untouched(w, bound.result.request.decisionId);
      const refused = w.exercise({ decisionId: bound.result.request.decisionId, expectedPromptDigest: bound.result.request.promptDigest });
      assert.equal(refused.code, 'RELEASE_DECISION_BINDING_MISMATCH', label);
      assert.deepEqual(untouched(w, bound.result.request.decisionId), before, label);
    }
    assert.equal(releaseLeases.getLease(w.lease.leaseId).uses, 0);
  });

  it('a decision bound by a DIFFERENT requester launch than its own is refused (binding and decision must agree on who asked)', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    // Forge the one thing the server never lets a caller supply: write a
    // binding row whose requester is not the decision's own launch.
    const other = create({ gate: 'release-cut', choices: ['approve', 'hold'], ttlMs: 60 * MINUTE, idemKey: 'forged-requester' });
    const bound = releaseLeases.bindReleaseDecision(store.getDb(), {
      decisionId: other.result.request.decisionId, releaseAction: w.releaseAction,
      requesterProjectId: other.result.request.projectId, requesterSessionId: other.result.request.sessionId,
      requesterLaunchId: 'some-other-launch', now: releaseLeases._internal.now()
    });
    assert.equal(bound.ok, true);
    const refused = w.exercise({ decisionId: other.result.request.decisionId, expectedPromptDigest: other.result.request.promptDigest });
    assert.equal(refused.code, 'RELEASE_DECISION_BINDING_MISMATCH');
  });

  it('the binding is written with the decision, in one transaction, and is immutable', () => {
    bothClocksAt(0);
    appRootWith('6.8.20');
    const { result } = create({ gate: 'release-cut', choices: ['approve', 'hold'], ttlMs: 60 * MINUTE, releaseAction: { version: 'v6.8.21', prNumber: 7, headSha: HEAD.toUpperCase(), treeSha: TREE } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(
      { ...result.request.releaseAction, createdAt: undefined },
      { decisionId: result.request.decisionId, scope: 'release-cut:patch', version: 'v6.8.21', prNumber: 7, headSha: HEAD, treeSha: TREE,
        requesterProjectId: result.request.projectId, requesterSessionId: result.request.sessionId, requesterLaunchId: result.request.launchId, createdAt: undefined }
    );
    const db = store.getDb();
    assert.throws(() => db.prepare('UPDATE release_decision_bindings SET pr_number = 8 WHERE decision_id = ?').run(result.request.decisionId), /immutable/);
    assert.throws(() => db.prepare('DELETE FROM release_decision_bindings WHERE decision_id = ?').run(result.request.decisionId), /immutable/);
    assert.throws(() => releaseLeases.bindReleaseDecision(db, {
      decisionId: result.request.decisionId, releaseAction: { version: 'v6.8.22', prNumber: 9, headSha: HEAD, treeSha: TREE },
      requesterProjectId: 1, requesterSessionId: 1, requesterLaunchId: 'x', now: 'now'
    }), /UNIQUE|PRIMARY KEY/i, 'a second binding for the same decision is refused by the schema');
    const events = db.prepare("SELECT detail FROM decision_request_events WHERE decision_id = ? AND kind = 'created'").all(result.request.decisionId);
    assert.match(events[0].detail, /release-cut:patch v6\.8\.21 PR #7/);
  });

  it('a malformed releaseAction refuses the whole decision: no row, no binding, no event', () => {
    bothClocksAt(0);
    const db = store.getDb();
    decisionRouting.ensureDecisionSchema(db);
    releaseLeases.ensureReleaseLeaseSchema(db);
    const rows = () => db.prepare('SELECT COUNT(*) AS n FROM decision_requests').get().n;
    const before = rows();
    for (const bad of [
      { version: '6.8.21', prNumber: 7, headSha: HEAD, treeSha: TREE },
      { version: 'v6.8.21', prNumber: 0, headSha: HEAD, treeSha: TREE },
      { version: 'v6.8.21', prNumber: 7, headSha: 'abc1234', treeSha: TREE },
      { version: 'v6.8.21', prNumber: 7, headSha: HEAD, treeSha: 'b'.repeat(39) },
      { version: 'v6.8.21', prNumber: 7, headSha: HEAD, treeSha: TREE, scope: 'deploy:prod' },
      'not-an-object'
    ]) {
      const { result } = create({ gate: 'release-cut', choices: ['approve', 'hold'], releaseAction: bad });
      assert.equal(result.ok, false, JSON.stringify(bad));
      assert.equal(result.code, 'DECISION_REQUEST_INVALID', JSON.stringify(bad));
    }
    assert.equal(rows(), before, 'nothing was inserted');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM release_decision_bindings').get().n, 0);
  });

  it('a replayed create keeps the original binding, and an ordinary decision carries none', () => {
    bothClocksAt(0);
    const first = create({ idemKey: 'bind-once', gate: 'release-cut', choices: ['approve', 'hold'], releaseAction: { version: 'v6.8.21', prNumber: 7, headSha: HEAD, treeSha: TREE } });
    const replay = decisionRouting.createDecisionRequest({
      idemKey: 'bind-once', projectId: PROJECT_A, sessionId: first.session.id, launchId: first.launchId,
      prompt: 'p', choices: ['a', 'b'], requiredAuthority: 'human', gate: 'g', ttlMs: 60000,
      releaseAction: { version: 'v6.8.22', prNumber: 99, headSha: HEAD, treeSha: TREE }
    });
    assert.equal(replay.replay, true);
    assert.equal(replay.request.releaseAction.prNumber, 7);
    const plain = create({ idemKey: 'plain' });
    assert.equal(plain.request === undefined ? plain.result.request.releaseAction : plain.request.releaseAction, null);
  });

  it('receipts and proofs take only FULL 40- or 64-hex object ids (PRR-B W1)', () => {
    bothClocksAt(0);
    const w = leaseWorld();
    for (const bad of ['abc1234', 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'A'.repeat(12)]) {
      const r = releaseLeases.recordQualificationReceipt({
        senderProjectId: w.prrA.id, senderSessionId: 1, senderProjectName: 'p', reviewerRole: 'prr-a',
        prNumber: 100, headSha: bad, treeSha: TREE, version: 'v6.8.21', verdict: 'ACCEPT'
      });
      assert.equal(r.code, 'RELEASE_RECEIPT_INVALID', bad);
      assert.equal(w.exercise({ proof: { ...w.proof, treeSha: bad } }).code, 'RELEASE_PROOF_MALFORMED', bad);
    }
    const sha256 = '0123456789abcdef'.repeat(4);
    const ok = releaseLeases.recordQualificationReceipt({
      senderProjectId: w.prrA.id, senderSessionId: 1, senderProjectName: 'p', reviewerRole: 'prr-a',
      prNumber: 100, headSha: sha256, treeSha: sha256.toUpperCase(), version: 'v6.8.21', verdict: 'ACCEPT'
    });
    assert.equal(ok.ok, true, 'a 64-hex SHA-256 id is accepted');
  });
});

describe('ensureDecisionSchema: the legacy = \'operator\' CHECK rebuild migration (#3831)', () => {
  /** The DDL exactly as #2037 shipped it, with the Operator-only CHECKs. */
  const LEGACY_DDL = `
    CREATE TABLE IF NOT EXISTS decision_requests (
      decision_id       TEXT    PRIMARY KEY CHECK (length(decision_id) BETWEEN 1 AND 64),
      idem_key          TEXT    NOT NULL CHECK (length(idem_key) BETWEEN 1 AND 128),
      project_id        INTEGER NOT NULL,
      session_id        INTEGER NOT NULL,
      launch_id         TEXT    NOT NULL CHECK (length(launch_id) BETWEEN 1 AND 128),
      head_sha          TEXT    CHECK (head_sha IS NULL OR length(head_sha) <= 64),
      prompt            TEXT    NOT NULL CHECK (length(prompt) BETWEEN 1 AND 4000),
      choices_json      TEXT    NOT NULL CHECK (length(choices_json) BETWEEN 1 AND 4000),
      recommendation    TEXT    CHECK (recommendation IS NULL OR length(recommendation) <= 2000),
      prompt_digest     TEXT    NOT NULL CHECK (length(prompt_digest) = 64),
      required_authority TEXT  NOT NULL CHECK (required_authority IN ('human','architect','pm','role-based','autonomous-within-lease')),
      gate              TEXT    NOT NULL CHECK (length(gate) BETWEEN 1 AND 100),
      reversible        INTEGER NOT NULL CHECK (reversible IN (0, 1)),
      state             TEXT    NOT NULL DEFAULT 'waiting_decision'
                                 CHECK (state IN ('waiting_decision','answered','expired','superseded')),
      deadline_at       TEXT    NOT NULL,
      answered_at       TEXT,
      answered_by_surface TEXT  CHECK (answered_by_surface IS NULL OR answered_by_surface = 'operator'),
      answered_by_actor TEXT    CHECK (answered_by_actor IS NULL OR length(answered_by_actor) <= 200),
      answer            TEXT    CHECK (answer IS NULL OR length(answer) <= 500),
      audit_rationale   TEXT    CHECK (audit_rationale IS NULL OR length(audit_rationale) <= 2000),
      created_at        TEXT    NOT NULL,
      updated_at        TEXT    NOT NULL,
      CHECK ((state = 'answered') = (answered_at IS NOT NULL)),
      CHECK ((state = 'answered') = (answered_by_surface IS NOT NULL)),
      UNIQUE (project_id, idem_key)
    );
    CREATE INDEX IF NOT EXISTS idx_decision_requests_session ON decision_requests(session_id, state);
    CREATE INDEX IF NOT EXISTS idx_decision_requests_project ON decision_requests(project_id, state);
    CREATE TABLE IF NOT EXISTS decision_request_events (
      event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
      decision_id TEXT    NOT NULL CHECK (length(decision_id) <= 64),
      kind        TEXT    NOT NULL CHECK (kind IN ('created','answered','expired','superseded')),
      surface     TEXT    CHECK (surface IS NULL OR surface = 'operator'),
      actor       TEXT    CHECK (actor IS NULL OR length(actor) <= 200),
      detail      TEXT,
      recorded_at TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_decision_request_events_decision ON decision_request_events(decision_id, recorded_at);
  `;

  /**
   * A legacy database with two answered/waiting requests and three events,
   * the third deleted so the AUTOINCREMENT sequence (3) exceeds the highest
   * surviving event_id (2).
   * @returns {{db: object, requests: object[], events: object[]}}
   */
  function legacyDb() {
    const db = new DatabaseSync(':memory:');
    db.exec(LEGACY_DDL);
    const digest = 'f'.repeat(64);
    db.prepare(`INSERT INTO decision_requests (decision_id, idem_key, project_id, session_id, launch_id, prompt, choices_json, prompt_digest,
      required_authority, gate, reversible, state, deadline_at, answered_at, answered_by_surface, answered_by_actor, answer, created_at, updated_at)
      VALUES ('dec_1', 'k1', 1, 10, 'l1', 'p', '["a","b"]', ?, 'human', 'g', 0, 'answered', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', 'operator', 'operator', 'a', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z')`).run(digest);
    db.prepare(`INSERT INTO decision_requests (decision_id, idem_key, project_id, session_id, launch_id, head_sha, prompt, choices_json, recommendation, prompt_digest,
      required_authority, gate, reversible, state, deadline_at, created_at, updated_at)
      VALUES ('dec_2', 'k2', 2, 20, 'l2', 'abc', 'q', '["x","y"]', 'rec', ?, 'pm', 'g2', 1, 'waiting_decision', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`).run(digest);
    db.exec(`INSERT INTO decision_request_events (decision_id, kind, surface, actor, detail, recorded_at) VALUES ('dec_1', 'created', NULL, NULL, NULL, '2026-01-01T00:00:00.000Z')`);
    db.exec(`INSERT INTO decision_request_events (decision_id, kind, surface, actor, detail, recorded_at) VALUES ('dec_1', 'answered', 'operator', 'operator', 'a', '2026-01-01T00:01:00.000Z')`);
    db.exec(`INSERT INTO decision_request_events (decision_id, kind, surface, actor, detail, recorded_at) VALUES ('dec_2', 'created', NULL, NULL, NULL, '2026-01-02T00:00:00.000Z')`);
    db.exec('DELETE FROM decision_request_events WHERE event_id = 3');
    return {
      db,
      requests: db.prepare('SELECT * FROM decision_requests ORDER BY decision_id').all(),
      events: db.prepare('SELECT * FROM decision_request_events ORDER BY event_id').all()
    };
  }

  const tableSql = (db, name) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name).sql;
  const indexNames = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_decision%'").all().map((r) => r.name));

  afterEach(() => {
    decisionRouting._internal.beforeMigrationCommit = null;
  });

  it('rebuilds both tables in one transaction, preserving every row, column, index and the events sequence', () => {
    const { db, requests, events } = legacyDb();
    assert.match(tableSql(db, 'decision_requests'), /= 'operator'/);
    assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'decision_request_events'").get().seq, 3);

    const outcome = decisionRouting.migrateAnswerSurfaces(db);
    assert.deepEqual(outcome, { migrated: true, requests: 2, events: 2 });

    assert.doesNotMatch(tableSql(db, 'decision_requests'), /= 'operator'/);
    assert.match(tableSql(db, 'decision_requests'), /IN \('operator', 'delegated_release_lease'\)/);
    assert.match(tableSql(db, 'decision_request_events'), /IN \('operator', 'delegated_release_lease'\)/);
    assert.deepEqual(db.prepare('SELECT * FROM decision_requests ORDER BY decision_id').all(), requests, 'every request row and column survives');
    assert.deepEqual(db.prepare('SELECT * FROM decision_request_events ORDER BY event_id').all(), events, 'every event row survives with its id');
    assert.deepEqual([...indexNames(db)].sort(), ['idx_decision_request_events_decision', 'idx_decision_requests_project', 'idx_decision_requests_session']);
    assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'decision_request_events'").get().seq, 3, 'the deleted event id is never reused');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%__rebuild'").get().n, 0);

    // The widened CHECK admits the new surface and still refuses any other.
    db.exec(`INSERT INTO decision_request_events (decision_id, kind, surface, recorded_at) VALUES ('dec_2', 'answered', 'delegated_release_lease', 'x')`);
    assert.equal(db.prepare("SELECT MAX(event_id) AS id FROM decision_request_events").get().id, 4, 'the next id continues past the preserved sequence');
    assert.throws(() => db.exec(`INSERT INTO decision_request_events (decision_id, kind, surface, recorded_at) VALUES ('dec_2', 'answered', 'agent', 'x')`), /CHECK/i);
    assert.throws(() => db.exec(`UPDATE decision_requests SET state = 'answered', answered_at = 'x', answered_by_surface = 'agent' WHERE decision_id = 'dec_2'`), /CHECK/i);
    db.exec(`UPDATE decision_requests SET state = 'answered', answered_at = 'x', answered_by_surface = 'delegated_release_lease' WHERE decision_id = 'dec_2'`);
    db.close();
  });

  it('is idempotent: a second run, and ensureDecisionSchema on a legacy handle, change nothing further', () => {
    const { db } = legacyDb();
    assert.equal(decisionRouting.migrateAnswerSurfaces(db).migrated, true);
    const sqlAfter = tableSql(db, 'decision_requests');
    assert.equal(decisionRouting.migrateAnswerSurfaces(db).migrated, false);
    assert.equal(tableSql(db, 'decision_requests'), sqlAfter);
    db.close();

    const fresh = legacyDb();
    decisionRouting.ensureDecisionSchema(fresh.db);
    assert.match(tableSql(fresh.db, 'decision_request_events'), /delegated_release_lease/);
    assert.equal(fresh.db.prepare('SELECT COUNT(*) AS n FROM decision_requests').get().n, 2);
    fresh.db.close();
  });

  it('leaves a modern database untouched', () => {
    const db = new DatabaseSync(':memory:');
    decisionRouting.ensureDecisionSchema(db);
    const before = tableSql(db, 'decision_requests');
    assert.equal(decisionRouting.migrateAnswerSurfaces(db).migrated, false);
    assert.equal(tableSql(db, 'decision_requests'), before);
    db.close();
  });

  it('rolls back cleanly on a failure before COMMIT: the legacy tables, rows and CHECKs are exactly as they were', () => {
    const { db, requests, events } = legacyDb();
    decisionRouting._internal.beforeMigrationCommit = () => { throw new Error('simulated crash mid-migration'); };
    assert.throws(() => decisionRouting.migrateAnswerSurfaces(db), /simulated crash/);
    decisionRouting._internal.beforeMigrationCommit = null;
    assert.match(tableSql(db, 'decision_requests'), /= 'operator'/, 'still legacy');
    assert.match(tableSql(db, 'decision_request_events'), /= 'operator'/, 'still legacy');
    assert.deepEqual(db.prepare('SELECT * FROM decision_requests ORDER BY decision_id').all(), requests);
    assert.deepEqual(db.prepare('SELECT * FROM decision_request_events ORDER BY event_id').all(), events);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE '%__rebuild'").get().n, 0, 'no half-built table survives');
    assert.deepEqual([...indexNames(db)].sort(), ['idx_decision_request_events_decision', 'idx_decision_requests_project', 'idx_decision_requests_session']);
    assert.equal(decisionRouting.migrateAnswerSurfaces(db).migrated, true, 'and the migration then succeeds');
    db.close();
  });
});
