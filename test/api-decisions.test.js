'use strict';

// #2037 (v5.57.0 Wave 1 Car 57-D): the four HTTP routes over
// `lib/decision-routing.js`. The state machine itself (digest binding,
// expiry, supersession, replay/conflict) is covered by
// `test/decision-routing.test.js`; this file is the trust boundary each
// route adds on top — who may create, read, and answer. Mirrors
// `test/api-permissions.test.js`.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const decisionRouting = require('../lib/decision-routing');
const { createServer } = require('../server');
const { bindProject, sendAs, operatorOf, operatorHeaders, signInOperator } = require('./_shared-docs-callers');

describe('decision-request routes (#2037)', () => {
  let tmpDir;
  let server;
  let project;
  let projectDir;
  let binding;
  let writeHeaders;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-decisions-'));
    store._setBasePath(tmpDir);
    store.init();

    projectDir = path.join(tmpDir, 'decision-route-project-dir');
    fs.mkdirSync(projectDir);
    project = store.projects.create({ name: 'decision-route-project', path: projectDir, engine: 'claude' });
    binding = bindProject(project);

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    writeHeaders = await operatorOf(server)();
    const me = await sendAs(server, 'GET', '/api/auth/me', undefined, operatorHeaders(server));
    if (me.data && me.data.openInstallToken) writeHeaders = { ...writeHeaders, 'x-tc-open-token': me.data.openInstallToken };
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Create a decision request as the bound project launch, with sane defaults.
   * @param {Record<string, string>} headers
   * @param {object} [body]
   * @returns {Promise<{status: number, data: object}>}
   */
  function createAs(headers, body = {}) {
    return sendAs(server, 'POST', `/api/sessions/${encodeURIComponent(project.name)}/decisions`, {
      requestId: body.requestId || `req-${Math.random().toString(36).slice(2)}`,
      prompt: 'Proceed with the deploy?', choices: ['yes', 'no'], requiredAuthority: 'human',
      gate: 'test-gate', ttlMs: 60000,
      ...body
    }, headers);
  }

  it('lets the bound project launch create a decision request', async () => {
    const res = await createAs(binding.headers);
    assert.equal(res.status, 201);
    assert.equal(res.data.request.state, 'waiting_decision');
    assert.equal(res.data.request.sessionId, binding.sessionId);
    assert.equal(res.data.request.promptDigest.length, 64);
  });

  it('refuses creation from a caller that is not this project\'s own verified launch', async () => {
    const asOperator = await createAs(writeHeaders);
    assert.equal(asOperator.status, 403);
    const asNobody = await createAs({});
    assert.equal(asNobody.status, 403);
  });

  it('is idempotent on repeated requestId: same row, 200 not 201', async () => {
    const first = await createAs(binding.headers, { requestId: 'fixed-decision-req-id' });
    const second = await createAs(binding.headers, { requestId: 'fixed-decision-req-id' });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.data.request.decisionId, first.data.request.decisionId);
  });

  it('refuses a malformed body (fewer than two choices) with 400', async () => {
    const res = await createAs(binding.headers, { requestId: 'req-bad-choices', choices: ['only-one'] });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'DECISION_REQUEST_INVALID');
  });

  it('lets the Operator and the requesting project list the session\'s decisions; refuses anyone else', async () => {
    const created = await createAs(binding.headers, { requestId: 'req-for-listing' });
    const listUrl = `/api/sessions/${encodeURIComponent(project.name)}/decisions`;

    const asOperator = await sendAs(server, 'GET', listUrl, undefined, writeHeaders);
    assert.equal(asOperator.status, 200);
    assert.ok(asOperator.data.requests.some((r) => r.decisionId === created.data.request.decisionId));

    const asProject = await sendAs(server, 'GET', listUrl, undefined, binding.headers);
    assert.equal(asProject.status, 200);

    const asNobody = await sendAs(server, 'GET', listUrl);
    assert.equal(asNobody.status, 403);
  });

  it('404s a single read for an unknown decision id', async () => {
    const res = await sendAs(server, 'GET', '/api/decisions/dec_does_not_exist', undefined, writeHeaders);
    assert.equal(res.status, 404);
    assert.equal(res.data.code, 'DECISION_REQUEST_NOT_FOUND');
  });

  it('reads a single decision as the Operator or the requesting project; refuses anyone else', async () => {
    const created = await createAs(binding.headers, { requestId: 'req-for-single-read' });
    const readUrl = `/api/decisions/${encodeURIComponent(created.data.request.decisionId)}`;

    const asOperator = await sendAs(server, 'GET', readUrl, undefined, writeHeaders);
    assert.equal(asOperator.status, 200);

    const asProject = await sendAs(server, 'GET', readUrl, undefined, binding.headers);
    assert.equal(asProject.status, 200);

    const asNobody = await sendAs(server, 'GET', readUrl);
    assert.equal(asNobody.status, 403);
  });

  it('the Operator can answer a human-authority decision; the requesting launch alone cannot', async () => {
    const created = await createAs(binding.headers, { requestId: 'req-for-operator-answer' });
    const decisionId = created.data.request.decisionId;
    const promptDigest = created.data.request.promptDigest;

    const asProjectLaunch = await sendAs(server, 'POST', `/api/decisions/${encodeURIComponent(decisionId)}/answer`,
      { answer: 'yes', expectedPromptDigest: promptDigest }, binding.headers);
    assert.equal(asProjectLaunch.status, 403, 'a human-authority decision is Operator-only');

    const res = await sendAs(server, 'POST', `/api/decisions/${encodeURIComponent(decisionId)}/answer`,
      { answer: 'yes', expectedPromptDigest: promptDigest }, writeHeaders);
    assert.equal(res.status, 201);
    assert.equal(res.data.request.state, 'answered');
    assert.equal(res.data.request.answeredBySurface, 'operator');
  });

  it('refuses an answer attempt from nobody', async () => {
    const created = await createAs(binding.headers, { requestId: 'req-for-nobody-answer' });
    const res = await sendAs(server, 'POST', `/api/decisions/${encodeURIComponent(created.data.request.decisionId)}/answer`,
      { answer: 'yes', expectedPromptDigest: created.data.request.promptDigest });
    assert.equal(res.status, 403);
  });

  it('409s DECISION_PROMPT_MISMATCH over HTTP when the supplied digest is stale', async () => {
    const created = await createAs(binding.headers, { requestId: 'req-for-stale-digest' });
    const res = await sendAs(server, 'POST', `/api/decisions/${encodeURIComponent(created.data.request.decisionId)}/answer`,
      { answer: 'yes', expectedPromptDigest: 'a-stale-digest-from-an-earlier-prompt' }, writeHeaders);
    assert.equal(res.status, 409);
    assert.equal(res.data.code, 'DECISION_PROMPT_MISMATCH');
  });

  it('409s DECISION_REQUEST_CLOSED over HTTP when the request was closed without an answer, and says why (#4034)', async () => {
    const created = await createAs(binding.headers, { requestId: 'req-for-late-approve' });
    const { decisionId, promptDigest } = created.data.request;
    decisionRouting.supersedeDecisionRequest(decisionId, { reason: 'TangleClaw v2.0.0 was installed.' });
    const res = await sendAs(server, 'POST', `/api/decisions/${encodeURIComponent(decisionId)}/answer`,
      { answer: 'yes', expectedPromptDigest: promptDigest }, writeHeaders);
    assert.equal(res.status, 409);
    assert.equal(res.data.code, 'DECISION_REQUEST_CLOSED');
    assert.equal(res.data.error, 'This decision request was closed without an answer: TangleClaw v2.0.0 was installed.');
    assert.equal(res.data.request.answer, null);
  });

  it('refuses a self-answer regardless of requiredAuthority, reversible or gate — every decision is Operator-only (#2037 PRR-B Round 2)', async () => {
    // Round 1 let a session self-answer an "autonomous-within-lease" +
    // reversible + allowlisted-gate decision. Round 2 found the allowlist
    // itself unenforceable (the answering session can write its own
    // project.json directly, bypassing any HTTP admission check) and the
    // gate/reversible fields unverified free text — so self-answering was
    // removed entirely rather than patched a third time.
    const created = await createAs(binding.headers, {
      requestId: 'req-for-no-self-answer', requiredAuthority: 'autonomous-within-lease', reversible: true, gate: 'anything-at-all'
    });
    const res = await sendAs(server, 'POST', `/api/decisions/${encodeURIComponent(created.data.request.decisionId)}/answer`,
      { answer: 'yes', expectedPromptDigest: created.data.request.promptDigest }, binding.headers);
    assert.equal(res.status, 403);
  });

  it('falls back to the project\'s configured decisionAuthorityPolicy when the request names no authority class (#2037 PRR-B)', async () => {
    fs.mkdirSync(path.join(projectDir, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.tangleclaw', 'project.json'), JSON.stringify({ decisionAuthorityPolicy: 'architect' }));

    const res = await createAs(binding.headers, { requestId: 'req-for-policy-fallback', requiredAuthority: undefined });
    assert.equal(res.status, 201);
    assert.equal(res.data.request.requiredAuthority, 'architect');

    fs.rmSync(path.join(projectDir, '.tangleclaw'), { recursive: true, force: true });
  });

  it('a request that does name an authority class is not overridden by the project\'s policy', async () => {
    fs.mkdirSync(path.join(projectDir, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.tangleclaw', 'project.json'), JSON.stringify({ decisionAuthorityPolicy: 'architect' }));

    const res = await createAs(binding.headers, { requestId: 'req-for-explicit-authority', requiredAuthority: 'pm' });
    assert.equal(res.status, 201);
    assert.equal(res.data.request.requiredAuthority, 'pm');

    fs.rmSync(path.join(projectDir, '.tangleclaw'), { recursive: true, force: true });
  });

  it('the Operator answers an autonomous-within-lease decision directly — no self-answer path exists for any class', async () => {
    const created = await createAs(binding.headers, {
      requestId: 'req-for-operator-over-autonomous', requiredAuthority: 'autonomous-within-lease', reversible: true, gate: 'whatever-gate'
    });
    const res = await sendAs(server, 'POST', `/api/decisions/${encodeURIComponent(created.data.request.decisionId)}/answer`,
      { answer: 'no', expectedPromptDigest: created.data.request.promptDigest }, writeHeaders);
    assert.equal(res.status, 201);
    assert.equal(res.data.request.answeredBySurface, 'operator');
  });

  // ── #3831 (v6.8.20 W1-E): the release-lease routes and the delegated answer ──
  //
  // The lease state machine itself is covered by test/decision-routing.test.js;
  // this is the trust boundary each route adds: who may read, who may toggle
  // the policy, mint and revoke (a signed-in Operator, Class A), who may
  // record a qualification receipt (a verified launch whose role the SERVER
  // resolves), and who may exercise a lease (the named approver's verified
  // launch, never the requester, never the operator's shape).
  describe('release leases (#3831)', () => {
    const releaseLeases = require('../lib/release-leases');
    const HEAD = '1'.repeat(40);
    const TREE = '2'.repeat(40);
    const realAppRoot = releaseLeases._internal.appRoot;
    let approver;
    let bApprover;
    let prrA;
    let prrB;
    let arc;
    let bPrrA;
    let bPrrB;
    let bArc;
    let builder;
    let bBuilder;

    /**
     * A project under the scratch store, by name.
     * @param {string} name
     * @returns {object}
     */
    function mkProject(name) {
      const dir = path.join(tmpDir, name);
      fs.mkdirSync(dir);
      return store.projects.create({ name, path: dir, engine: 'claude' });
    }

    before(() => {
      const root = path.join(tmpDir, 'approot');
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: '6.8.20' }));
      releaseLeases._internal.appRoot = root;
      approver = mkProject('Fixture-PM');
      bApprover = bindProject(approver);
      prrA = mkProject('Fixture-PRR-A');
      prrB = mkProject('Fixture-PRR-B');
      arc = mkProject('Fixture-Arc');
      store.coordinatorRoles.grant({ roleId: 'role_fixture_arc', projectId: arc.id, role: 'architect', note: null, now: new Date().toISOString() });
      // #3848 (contract change authorized by Arc A6821-W2-2 d96e3b3b): the
      // PRR roles come from the Operator's grant table, never from the
      // `-PRR-A`/`-PRR-B` names these fixtures still carry.
      assert.equal(releaseLeases.grantReviewerRole({ projectId: prrA.id, role: 'prr-a', actor: 'operator' }).ok, true);
      assert.equal(releaseLeases.grantReviewerRole({ projectId: prrB.id, role: 'prr-b', actor: 'operator' }).ok, true);
      bPrrA = bindProject(prrA);
      bPrrB = bindProject(prrB);
      bArc = bindProject(arc);
      builder = mkProject('Fixture-Builder');
      bBuilder = bindProject(builder);
    });

    after(() => {
      releaseLeases._internal.appRoot = realAppRoot;
    });

    /**
     * Record one ACCEPT receipt over HTTP as the given reviewer binding.
     * @param {{headers: object}} b
     * @param {object} [over]
     * @returns {Promise<{status: number, data: object}>}
     */
    function receiptAs(b, over = {}) {
      return sendAs(server, 'POST', '/api/release-qualification-receipts',
        { prNumber: 100, headSha: HEAD, treeSha: TREE, version: 'v6.8.21', verdict: 'ACCEPT', ...over }, b.headers);
    }

    /**
     * A canonical proof over the three receipts given.
     * @param {{prrA: string, prrB: string, architect: string}} receiptIds
     * @param {object} [over]
     * @returns {object}
     */
    function proofOf(receiptIds, over = {}) {
      return { action: 'release-cut:patch', version: 'v6.8.21', prNumber: 100, headSha: HEAD, treeSha: TREE, receiptIds, ...over };
    }

    it('reads the policy (default disabled) as the operator shape or a project launch; refuses nobody', async () => {
      const asOperator = await sendAs(server, 'GET', '/api/release-leases/policy', undefined, writeHeaders);
      assert.equal(asOperator.status, 200, JSON.stringify(asOperator.data));
      assert.equal(asOperator.data.active, false);
      assert.equal(asOperator.data.policy.policyEnabled, false);
      assert.deepEqual(asOperator.data.trustedBase, { version: '6.8.20' });
      const asProject = await sendAs(server, 'GET', '/api/release-leases/policy', undefined, binding.headers);
      assert.equal(asProject.status, 200);
      const asNobody = await sendAs(server, 'GET', '/api/release-leases/policy');
      assert.equal(asNobody.status, 403);
      const leases = await sendAs(server, 'GET', '/api/release-leases', undefined, binding.headers);
      assert.equal(leases.status, 200);
      assert.deepEqual(leases.data.leases, []);
    });

    it('refuses the policy toggle, mint and revoke to the operator\'s shape on this open install: Class A needs a signed-in operator', async () => {
      for (const [method, url, body] of [
        ['PUT', '/api/release-leases/policy', { enabled: true, ratifiedRuleDigest: 'c0ffee00'.repeat(8) }],
        ['POST', '/api/release-leases', { approverProjectId: approver.id, allowedVersions: ['v6.8.21'], ttlMs: 60000 }],
        ['POST', '/api/release-leases/lease_x/revoke', {}],
        ['DELETE', '/api/release-leases/lease_x', undefined]
      ]) {
        const res = await sendAs(server, method, url, body, writeHeaders);
        assert.equal(res.status, 403, `${method} ${url}: ${JSON.stringify(res.data)}`);
        assert.equal(res.data.code, 'LOGIN_GATE_REQUIRED', `${method} ${url}`);
      }
      assert.equal(releaseLeases.isPolicyActive(), false, 'nothing changed');
    });

    it('refuses a project launch — even the approver — on the policy toggle, mint and revoke', async () => {
      for (const [method, url, body] of [
        ['PUT', '/api/release-leases/policy', { enabled: true, ratifiedRuleDigest: 'c0ffee00'.repeat(8) }],
        ['POST', '/api/release-leases', { approverProjectId: approver.id, allowedVersions: ['v6.8.21'], ttlMs: 60000 }],
        ['POST', '/api/release-leases/lease_x/revoke', {}]
      ]) {
        const res = await sendAs(server, method, url, body, bApprover.headers);
        assert.equal(res.status, 403, `${method} ${url}: ${JSON.stringify(res.data)}`);
        assert.equal(res.data.code, 'FORBIDDEN', `${method} ${url}`);
      }
    });

    describe('qualification receipts', () => {
      it('refuses an unidentified caller and the operator\'s shape: a receipt comes from a verified project launch only', async () => {
        const asNobody = await receiptAs({ headers: {} });
        assert.equal(asNobody.status, 403, JSON.stringify(asNobody.data));
        const asOperator = await receiptAs({ headers: writeHeaders });
        assert.equal(asOperator.status, 403);
        assert.equal(asOperator.data.code, 'FORBIDDEN');
      });

      it('refuses a verified launch the server does not recognize as a reviewer or architect, whatever role it claims', async () => {
        const res = await receiptAs(bBuilder, { reviewerRole: 'architect' });
        assert.equal(res.status, 403, JSON.stringify(res.data));
        assert.equal(res.data.code, 'RELEASE_RECEIPT_ROLE_UNRECOGNIZED');
        assert.equal(releaseLeases.listQualificationReceipts().length, 0);
      });

      it('refuses a name-suffixed project with no Operator grant: a -PRR-A name supplies no leg (#3848)', async () => {
        const spoof = mkProject('Spoof-Coordinator-PRR-A');
        const bSpoof = bindProject(spoof);
        const res = await receiptAs(bSpoof, { reviewerRole: 'prr-a' });
        assert.equal(res.status, 403, JSON.stringify(res.data));
        assert.equal(res.data.code, 'RELEASE_RECEIPT_ROLE_UNRECOGNIZED');
        assert.match(res.data.recovery, /reviewer-roles/);
        const spoofB = mkProject('Spoof-PRR-B');
        const resB = await receiptAs(bindProject(spoofB), { reviewerRole: 'prr-b' });
        assert.equal(resB.data.code, 'RELEASE_RECEIPT_ROLE_UNRECOGNIZED');
        assert.equal(releaseLeases.listQualificationReceipts().length, 0);
      });

      it('reads the grants and readiness as the operator shape or a project launch; refuses nobody', async () => {
        const asOperator = await sendAs(server, 'GET', '/api/release-leases/reviewer-roles', undefined, writeHeaders);
        assert.equal(asOperator.status, 200, JSON.stringify(asOperator.data));
        assert.deepEqual(asOperator.data.grants.map((g) => [g.role, g.projectId]), [['prr-a', prrA.id], ['prr-b', prrB.id]]);
        assert.equal(asOperator.data.readiness.ready, true);
        const asProject = await sendAs(server, 'GET', '/api/release-leases/reviewer-roles', undefined, binding.headers);
        assert.equal(asProject.status, 200);
        const asNobody = await sendAs(server, 'GET', '/api/release-leases/reviewer-roles');
        assert.equal(asNobody.status, 403);
        const policy = await sendAs(server, 'GET', '/api/release-leases/policy', undefined, writeHeaders);
        assert.equal(policy.data.reviewerRoles.ready, true, 'the policy read carries the precondition');
      });

      it('refuses grant and revoke to the operator\'s shape on this open install (Class A) and to a project launch', async () => {
        for (const [method, url, body] of [
          ['POST', '/api/release-leases/reviewer-roles', { projectId: builder.id, role: 'prr-a' }],
          ['POST', `/api/release-leases/reviewer-roles/${prrA.id}/revoke`, {}],
          ['DELETE', `/api/release-leases/reviewer-roles/${prrA.id}`, undefined]
        ]) {
          const shape = await sendAs(server, method, url, body, writeHeaders);
          assert.equal(shape.status, 403, `${method} ${url}: ${JSON.stringify(shape.data)}`);
          assert.equal(shape.data.code, 'LOGIN_GATE_REQUIRED', `${method} ${url}`);
          const launch = await sendAs(server, method, url, body, bApprover.headers);
          assert.equal(launch.status, 403, `${method} ${url}: ${JSON.stringify(launch.data)}`);
          assert.equal(launch.data.code, 'FORBIDDEN', `${method} ${url}`);
        }
        assert.equal(releaseLeases.resolveReviewerRole(prrA.id), 'prr-a', 'nothing changed');
      });

      it('records a receipt under the SERVER-resolved role, ignoring any role the body claims', async () => {
        const res = await receiptAs(bPrrA, { reviewerRole: 'architect', prNumber: 7 });
        assert.equal(res.status, 201, JSON.stringify(res.data));
        assert.equal(res.data.receipt.reviewerRole, 'prr-a', 'the body said architect; the server knows better');
        assert.equal(res.data.receipt.senderProjectId, prrA.id);
        assert.equal(res.data.receipt.senderSessionId, bPrrA.sessionId);
        assert.equal(res.data.receipt.senderProjectName, 'Fixture-PRR-A');
        const listed = await sendAs(server, 'GET', '/api/release-qualification-receipts?prNumber=7', undefined, writeHeaders);
        assert.equal(listed.status, 200);
        assert.equal(listed.data.receipts.length, 1);
        assert.equal(listed.data.receipts[0].receiptId, res.data.receipt.receiptId);
      });

      it('refuses a malformed receipt with 400', async () => {
        const res = await receiptAs(bArc, { verdict: 'LGTM' });
        assert.equal(res.status, 400);
        assert.equal(res.data.code, 'RELEASE_RECEIPT_INVALID');
      });
    });

    describe('with the login on (armed), a signed-in operator', () => {
      let restore;
      let session;
      let leaseId;
      let receiptIds;

      before(async () => {
        const config = store.config.load();
        restore = { authEnabled: config.authEnabled, basicAuthUser: config.basicAuthUser, basicAuthHash: config.basicAuthHash };
        store.config.save({ ...config, authEnabled: true, basicAuthUser: null, basicAuthHash: null });
        session = await signInOperator(server);
      });

      after(() => {
        store.config.save({ ...store.config.load(), ...restore });
        store.getDb().prepare('DELETE FROM auth_sessions').run();
        store.getDb().prepare('DELETE FROM recovery_codes').run();
        store.getDb().prepare('DELETE FROM users').run();
      });

      it('cannot mint while the policy is off: 403 RELEASE_LEASE_POLICY_DISABLED', async () => {
        const res = await sendAs(server, 'POST', '/api/release-leases', { approverProjectId: approver.id, allowedVersions: ['v6.8.21'], ttlMs: 60000 }, session);
        assert.equal(res.status, 403, JSON.stringify(res.data));
        assert.equal(res.data.code, 'RELEASE_LEASE_POLICY_DISABLED');
        assert.match(res.data.recovery, /PUT \/api\/release-leases\/policy/);
      });

      it('enables the policy against the ratified digest, recording who did it', async () => {
        const bad = await sendAs(server, 'PUT', '/api/release-leases/policy', { enabled: true }, session);
        assert.equal(bad.status, 400);
        assert.equal(bad.data.code, 'RELEASE_LEASE_POLICY_INVALID');
        const res = await sendAs(server, 'PUT', '/api/release-leases/policy',
          { enabled: true, ratifiedRuleDigest: 'C0FFEE00'.repeat(8), ratificationReceipt: 'Rule #292 amendment ratified (fixture)' }, session);
        assert.equal(res.status, 200, JSON.stringify(res.data));
        assert.equal(res.data.policy.policyEnabled, true);
        assert.equal(res.data.policy.ratifiedRuleDigest, 'c0ffee00'.repeat(8));
        assert.equal(res.data.policy.enabledBy, 'operator');
        const read = await sendAs(server, 'GET', '/api/release-leases/policy', undefined, session);
        assert.equal(read.data.active, true);
      });

      it('refuses to mint v7.0.1, v6.9.1, v6.9.0, v6.8.20 and v6.8.19 from base 6.8.20', async () => {
        for (const bad of ['v7.0.1', 'v6.9.1', 'v6.9.0', 'v6.8.20', 'v6.8.19']) {
          const res = await sendAs(server, 'POST', '/api/release-leases', { approverProjectId: approver.id, allowedVersions: [bad], ttlMs: 60000 }, session);
          assert.equal(res.status, 403, `${bad}: ${JSON.stringify(res.data)}`);
          assert.equal(res.data.code, 'RELEASE_LEASE_VERSION_REFUSED', bad);
          assert.equal(res.data.baseVersion, '6.8.20', bad);
        }
        const listed = await sendAs(server, 'GET', '/api/release-leases', undefined, session);
        assert.deepEqual(listed.data.leases, [], 'nothing was minted');
      });

      it('refuses to mint for an approver that holds a PRR or Architect role: 409, nothing minted (#3964)', async () => {
        const asPrr = await sendAs(server, 'POST', '/api/release-leases', { approverProjectId: prrA.id, allowedVersions: ['v6.8.21'], ttlMs: 60000 }, session);
        assert.equal(asPrr.status, 409, JSON.stringify(asPrr.data));
        assert.equal(asPrr.data.code, 'RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE');
        assert.match(asPrr.data.error, /holds an active prr-a role/, 'the HTTP body carries the message as error');
        assert.match(asPrr.data.recovery, /reviewer-roles\/:projectId\/revoke/);
        const asArc = await sendAs(server, 'POST', '/api/release-leases', { approverProjectName: 'Fixture-Arc', allowedVersions: ['v6.8.21'], ttlMs: 60000 }, session);
        assert.equal(asArc.status, 409, JSON.stringify(asArc.data));
        assert.equal(asArc.data.code, 'RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE');
        assert.match(asArc.data.error, /holds an active architect role/);
        const listed = await sendAs(server, 'GET', '/api/release-leases', undefined, session);
        assert.deepEqual(listed.data.leases, [], 'nothing was minted');
      });

      it('mints a lease by approver name, and reads it back with its trusted base', async () => {
        const res = await sendAs(server, 'POST', '/api/release-leases',
          { approverProjectName: 'Fixture-PM', allowedVersions: ['v6.8.21', 'v6.8.22'], maxUses: 2, ttlMs: 60 * 60 * 1000, note: 'overnight look-ahead' }, session);
        assert.equal(res.status, 201, JSON.stringify(res.data));
        leaseId = res.data.lease.leaseId;
        assert.equal(res.data.lease.approverProjectId, approver.id);
        assert.equal(res.data.lease.approverProjectName, 'Fixture-PM');
        assert.equal(res.data.lease.baseVersion, '6.8.20');
        assert.equal(res.data.lease.state, 'active');
        assert.equal(res.data.lease.grantedByActor, 'operator');
        const one = await sendAs(server, 'GET', `/api/release-leases/${leaseId}`, undefined, bApprover.headers);
        assert.equal(one.status, 200);
        assert.equal(one.data.lease.leaseId, leaseId);
        assert.deepEqual(one.data.lease.exercises, []);
        const missing = await sendAs(server, 'GET', '/api/release-leases/lease_missing', undefined, session);
        assert.equal(missing.status, 404);
        assert.equal(missing.data.code, 'RELEASE_LEASE_NOT_FOUND');
      });

      it('#4048: a replayed requestId returns the same lease, an identical live mint is refused as RELEASE_LEASE_DUPLICATE, and a revoked twin frees the way', async () => {
        // A shape no earlier case minted (the live-twin guard would otherwise refuse the first mint here, as it should).
        const body = { requestId: 'panel-click-4048-a', approverProjectId: approver.id, allowedVersions: ['v6.8.23', 'v6.8.22'], maxUses: 3, ttlMs: 60000 };
        const first = await sendAs(server, 'POST', '/api/release-leases', body, session);
        assert.equal(first.status, 201, JSON.stringify(first.data));
        assert.equal(first.data.lease.requestId, 'panel-click-4048-a');
        const replay = await sendAs(server, 'POST', '/api/release-leases', body, session);
        assert.equal(replay.status, 200, JSON.stringify(replay.data));
        assert.equal(replay.data.replay, true);
        assert.equal(replay.data.lease.leaseId, first.data.lease.leaseId, 'the same lease, no second row');
        const twin = await sendAs(server, 'POST', '/api/release-leases', { ...body, requestId: 'panel-click-4048-b', allowedVersions: ['v6.8.22', 'v6.8.23'] }, session);
        assert.equal(twin.status, 409, JSON.stringify(twin.data));
        assert.equal(twin.data.code, 'RELEASE_LEASE_DUPLICATE');
        assert.equal(twin.data.leaseId, first.data.lease.leaseId, 'the refusal names the live lease');
        assert.match(twin.data.recovery, /revoke it first/);
        const listed = await sendAs(server, 'GET', '/api/release-leases', undefined, session);
        assert.equal(listed.data.leases.filter((l) => l.requestId === 'panel-click-4048-a').length, 1, 'exactly one live lease for the key');
        const revoked = await sendAs(server, 'POST', `/api/release-leases/${first.data.lease.leaseId}/revoke`, { reason: 'twin test' }, session);
        assert.equal(revoked.status, 200);
        const again = await sendAs(server, 'POST', '/api/release-leases', { ...body, requestId: 'panel-click-4048-c' }, session);
        assert.equal(again.status, 201, 'with the twin revoked, the same lease may be minted again');
        await sendAs(server, 'POST', `/api/release-leases/${again.data.lease.leaseId}/revoke`, { reason: 'cleanup' }, session);
      });

      it('end to end: three reviewer receipts, then the approver exercises the lease on another project\'s decision', async () => {
        const a = await receiptAs(bPrrA);
        const b = await receiptAs(bPrrB);
        const c = await receiptAs(bArc);
        for (const r of [a, b, c]) assert.equal(r.status, 201, JSON.stringify(r.data));
        assert.equal(c.data.receipt.reviewerRole, 'architect');
        receiptIds = { prrA: a.data.receipt.receiptId, prrB: b.data.receipt.receiptId, architect: c.data.receipt.receiptId };

        const releaseAction = { version: 'v6.8.21', prNumber: 100, headSha: HEAD, treeSha: TREE };
        const malformed = await createAs(binding.headers, { requestId: 'req-release-cut-bad', gate: 'release-cut', choices: ['approve', 'hold'], releaseAction: { ...releaseAction, headSha: 'abc1234' } });
        assert.equal(malformed.status, 400, JSON.stringify(malformed.data));
        assert.equal(malformed.data.code, 'DECISION_REQUEST_INVALID');

        const created = await createAs(binding.headers, { requestId: 'req-release-cut-1', gate: 'release-cut', choices: ['approve', 'hold'], releaseAction });
        assert.equal(created.status, 201, JSON.stringify(created.data));
        assert.equal(created.data.request.releaseAction.prNumber, 100);
        assert.equal(created.data.request.releaseAction.requesterProjectId, project.id);

        // PRR-A B1: an unrelated live decision of the same requester, no
        // release binding — the approver's valid lease and receipts buy nothing.
        const unrelated = await createAs(binding.headers, { requestId: 'req-unrelated-1', gate: 'deploy-prod', choices: ['approve', 'hold'] });
        assert.equal(unrelated.data.request.releaseAction, null);
        const unbound = await sendAs(server, 'POST', `/api/decisions/${unrelated.data.request.decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: unrelated.data.request.promptDigest, leaseId, proof: proofOf(receiptIds) }, bApprover.headers);
        assert.equal(unbound.status, 403, JSON.stringify(unbound.data));
        assert.equal(unbound.data.code, 'RELEASE_DECISION_UNBOUND');
        assert.equal((await sendAs(server, 'GET', `/api/decisions/${unrelated.data.request.decisionId}`, undefined, session)).data.request.state, 'waiting_decision');
        assert.equal((await sendAs(server, 'GET', `/api/release-leases/${leaseId}`, undefined, session)).data.lease.uses, 0);

        // And a decision bound to a different PR than the proof names.
        const otherPr = await createAs(binding.headers, { requestId: 'req-release-cut-other-pr', gate: 'release-cut', choices: ['approve', 'hold'], releaseAction: { ...releaseAction, prNumber: 101 } });
        const mismatch = await sendAs(server, 'POST', `/api/decisions/${otherPr.data.request.decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: otherPr.data.request.promptDigest, leaseId, proof: proofOf(receiptIds) }, bApprover.headers);
        assert.equal(mismatch.status, 403, JSON.stringify(mismatch.data));
        assert.equal(mismatch.data.code, 'RELEASE_DECISION_BINDING_MISMATCH');
        assert.equal(created.status, 201);
        const decisionId = created.data.request.decisionId;
        const digest = created.data.request.promptDigest;

        // The requester itself, lease in hand, is refused before anything is read.
        const self = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: digest, leaseId, proof: proofOf(receiptIds) }, binding.headers);
        assert.equal(self.status, 403, JSON.stringify(self.data));
        assert.equal(self.data.code, 'RELEASE_LEASE_SELF_APPROVAL');

        // A project the lease does not name is refused.
        const stranger = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: digest, leaseId, proof: proofOf(receiptIds) }, bBuilder.headers);
        assert.equal(stranger.status, 403, JSON.stringify(stranger.data));
        assert.equal(stranger.data.code, 'RELEASE_LEASE_APPROVER_MISMATCH');

        // The approver without a lease id is the ordinary project caller: refused as ever.
        const noLease = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: digest }, bApprover.headers);
        assert.equal(noLease.status, 403);
        assert.equal(noLease.data.code, 'FORBIDDEN');

        // A forged proof: the architect slot pointing at PRR-A's receipt.
        const forged = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: digest, leaseId, proof: proofOf({ ...receiptIds, architect: receiptIds.prrA }) }, bApprover.headers);
        assert.equal(forged.status, 403, JSON.stringify(forged.data));
        assert.equal(forged.data.code, 'RELEASE_PROOF_RECEIPT_ROLE_MISMATCH');

        // A version the lease allows but the receipts were not recorded for.
        const otherVersion = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: digest, leaseId, proof: proofOf(receiptIds, { version: 'v6.8.22' }) }, bApprover.headers);
        assert.equal(otherVersion.status, 403);
        assert.equal(otherVersion.data.code, 'RELEASE_PROOF_RECEIPT_MISMATCH');

        const still = await sendAs(server, 'GET', `/api/decisions/${decisionId}`, undefined, session);
        assert.equal(still.data.request.state, 'waiting_decision', 'none of the refusals answered anything');

        const res = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: digest, leaseId, proof: proofOf(receiptIds), auditRationale: 'Triple-ACCEPT on PR #100' }, bApprover.headers);
        assert.equal(res.status, 201, JSON.stringify(res.data));
        assert.equal(res.data.request.state, 'answered');
        assert.equal(res.data.request.answeredBySurface, 'delegated_release_lease');
        assert.equal(res.data.request.answeredByActor, `delegated:Fixture-PM (lease:${leaseId}, grantedBy:operator)`);
        assert.equal(res.data.request.auditRationale, 'Triple-ACCEPT on PR #100');
        assert.equal(res.data.exercise.version, 'v6.8.21');
        assert.deepEqual(res.data.exercise.receiptIds, receiptIds);

        const read = await sendAs(server, 'GET', `/api/decisions/${decisionId}`, undefined, session);
        assert.equal(read.data.request.answeredBySurface, 'delegated_release_lease');
        const events = store.getDb().prepare("SELECT surface FROM decision_request_events WHERE decision_id = ? AND kind = 'answered'").all(decisionId);
        assert.deepEqual(events.map((e) => e.surface), ['delegated_release_lease']);

        const lease = await sendAs(server, 'GET', `/api/release-leases/${leaseId}`, undefined, session);
        assert.equal(lease.data.lease.uses, 1);
        assert.equal(lease.data.lease.remainingUses, 1);
        assert.equal(lease.data.lease.exercises.length, 1);
        assert.equal(lease.data.lease.exercises[0].decisionId, decisionId);

        const replay = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: digest, leaseId, proof: proofOf(receiptIds) }, bApprover.headers);
        assert.equal(replay.status, 200, 'the identical delegated answer replays');
        assert.equal(replay.data.replay, true);
        assert.equal((await sendAs(server, 'GET', `/api/release-leases/${leaseId}`, undefined, session)).data.lease.uses, 1, 'a replay spends nothing');
      });

      it('refuses the exercise once the policy is disabled again, lease row and all, then once the lease is revoked', async () => {
        const created = await createAs(binding.headers, { requestId: 'req-release-cut-2', gate: 'release-cut', choices: ['approve', 'hold'], releaseAction: { version: 'v6.8.21', prNumber: 100, headSha: HEAD, treeSha: TREE } });
        const decisionId = created.data.request.decisionId;
        const digest = created.data.request.promptDigest;
        const answerBody = { answer: 'approve', expectedPromptDigest: digest, leaseId, proof: proofOf(receiptIds) };

        const off = await sendAs(server, 'PUT', '/api/release-leases/policy', { enabled: false }, session);
        assert.equal(off.status, 200, JSON.stringify(off.data));
        const disabled = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`, answerBody, bApprover.headers);
        assert.equal(disabled.status, 403, JSON.stringify(disabled.data));
        assert.equal(disabled.data.code, 'RELEASE_LEASE_POLICY_DISABLED');

        await sendAs(server, 'PUT', '/api/release-leases/policy', { enabled: true, ratifiedRuleDigest: 'c0ffee00'.repeat(8) }, session);
        const revoked = await sendAs(server, 'DELETE', `/api/release-leases/${leaseId}`, undefined, session);
        assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
        assert.equal(revoked.data.lease.state, 'revoked');
        const again = await sendAs(server, 'POST', `/api/release-leases/${leaseId}/revoke`, { reason: 'twice' }, session);
        assert.equal(again.status, 200);
        assert.equal(again.data.replay, true);

        const afterRevoke = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`, answerBody, bApprover.headers);
        assert.equal(afterRevoke.status, 409, JSON.stringify(afterRevoke.data));
        assert.equal(afterRevoke.data.code, 'RELEASE_LEASE_REVOKED');
        const still = await sendAs(server, 'GET', `/api/decisions/${decisionId}`, undefined, session);
        assert.equal(still.data.request.state, 'waiting_decision');
        const missing = await sendAs(server, 'POST', `/api/decisions/${decisionId}/answer`, { ...answerBody, leaseId: 'lease_missing' }, bApprover.headers);
        assert.equal(missing.status, 404);
        assert.equal(missing.data.code, 'RELEASE_LEASE_NOT_FOUND');
      });

      it('grants and revokes reviewer roles over HTTP as a signed-in operator, with exclusivity and conflicts enforced (#3848)', async () => {
        const taken = await sendAs(server, 'POST', '/api/release-leases/reviewer-roles', { projectName: 'Fixture-Builder', role: 'prr-a' }, session);
        assert.equal(taken.status, 409, JSON.stringify(taken.data));
        assert.equal(taken.data.code, 'RELEASE_REVIEWER_ROLE_TAKEN');
        const exclusive = await sendAs(server, 'POST', '/api/release-leases/reviewer-roles', { projectId: arc.id, role: 'prr-b' }, session);
        assert.equal(exclusive.status, 409);
        assert.equal(exclusive.data.code, 'RELEASE_REVIEWER_ROLE_EXCLUSIVE');
        const bad = await sendAs(server, 'POST', '/api/release-leases/reviewer-roles', { projectId: builder.id, role: 'architect' }, session);
        assert.equal(bad.status, 400);
        assert.equal(bad.data.code, 'RELEASE_REVIEWER_ROLE_INVALID');

        // #3904: an archived project cannot review, so it is not granted a role,
        // and an archived holder's grant stops counting until it is unarchived.
        const parked = mkProject('Fixture-Archived');
        store.projects.archive(parked.id);
        const archived = await sendAs(server, 'POST', '/api/release-leases/reviewer-roles', { projectId: parked.id, role: 'prr-a' }, session);
        assert.equal(archived.status, 409, JSON.stringify(archived.data));
        assert.equal(archived.data.code, 'RELEASE_REVIEWER_ROLE_ARCHIVED');
        assert.match(archived.data.error, /"Fixture-Archived" is archived/);
        assert.match(archived.data.recovery, /unarchive/);
        store.projects.archive(prrA.id);
        const parkedReadiness = await sendAs(server, 'GET', '/api/release-leases/reviewer-roles', undefined, session);
        assert.equal(parkedReadiness.data.readiness.ready, false, 'an archived holder cannot review');
        assert.equal(parkedReadiness.data.readiness.prrA.problem, 'project-archived');
        store.projects.unarchive(prrA.id);
        const restored = await sendAs(server, 'GET', '/api/release-leases/reviewer-roles', undefined, session);
        assert.equal(restored.data.readiness.ready, true, 'unarchiving restores the grant with nothing lost');

        const revoked = await sendAs(server, 'DELETE', `/api/release-leases/reviewer-roles/${prrA.id}`, undefined, session);
        assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
        assert.equal(revoked.data.grant.status, 'revoked');
        assert.equal(revoked.data.grant.revokedBy, 'operator');
        const readiness = await sendAs(server, 'GET', '/api/release-leases/policy', undefined, session);
        assert.equal(readiness.data.reviewerRoles.ready, false, 'one role is now ungranted');

        // A receipt prrA recorded while granted lapses: a new release decision
        // with the old three receipts cannot be exercised now.
        const created = await createAs(binding.headers, { requestId: 'req-release-cut-4', gate: 'release-cut', choices: ['approve', 'hold'], releaseAction: { version: 'v6.8.21', prNumber: 100, headSha: HEAD, treeSha: TREE } });
        await sendAs(server, 'PUT', '/api/release-leases/policy', { enabled: true, ratifiedRuleDigest: 'c0ffee00'.repeat(8) }, session);
        const fresh = await sendAs(server, 'POST', '/api/release-leases', { approverProjectId: approver.id, allowedVersions: ['v6.8.21'], maxUses: 1, ttlMs: 60 * 60 * 1000 }, session);
        assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
        const lapsed = await sendAs(server, 'POST', `/api/decisions/${created.data.request.decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: created.data.request.promptDigest, leaseId: fresh.data.lease.leaseId, proof: proofOf(receiptIds) }, bApprover.headers);
        assert.equal(lapsed.status, 403, JSON.stringify(lapsed.data));
        assert.equal(lapsed.data.code, 'RELEASE_PROOF_RECEIPT_ROLE_LAPSED');
        assert.equal((await sendAs(server, 'GET', `/api/release-leases/${fresh.data.lease.leaseId}`, undefined, session)).data.lease.uses, 0);
        // And a receipt POST from the revoked project is refused outright.
        const noLonger = await receiptAs(bPrrA);
        assert.equal(noLonger.status, 403);
        assert.equal(noLonger.data.code, 'RELEASE_RECEIPT_ROLE_UNRECOGNIZED');

        // Re-grant by name, via the route; the idempotent re-grant replays.
        const granted = await sendAs(server, 'POST', '/api/release-leases/reviewer-roles', { projectName: 'Fixture-PRR-A', role: 'prr-a', note: 'back on rotation' }, session);
        assert.equal(granted.status, 201, JSON.stringify(granted.data));
        assert.equal(granted.data.grant.projectId, prrA.id);
        assert.equal(granted.data.grant.createdByActor, 'operator');
        const replay = await sendAs(server, 'POST', '/api/release-leases/reviewer-roles', { projectId: prrA.id, role: 'prr-a' }, session);
        assert.equal(replay.status, 200);
        assert.equal(replay.data.replay, true);
        const again = await sendAs(server, 'POST', `/api/decisions/${created.data.request.decisionId}/answer`,
          { answer: 'approve', expectedPromptDigest: created.data.request.promptDigest, leaseId: fresh.data.lease.leaseId, proof: proofOf(receiptIds) }, bApprover.headers);
        assert.equal(again.status, 201, JSON.stringify(again.data));
        const history = await sendAs(server, 'GET', '/api/release-leases/reviewer-roles?includeRevoked=1', undefined, session);
        assert.equal(history.data.grants.length, 3);
        const missing = await sendAs(server, 'POST', `/api/release-leases/reviewer-roles/${builder.id}/revoke`, {}, session);
        assert.equal(missing.status, 404);
        assert.equal(missing.data.code, 'RELEASE_REVIEWER_ROLE_NOT_FOUND');
      });

      it('the Operator still answers any decision directly, under the operator surface', async () => {
        const created = await createAs(binding.headers, { requestId: 'req-release-cut-3', gate: 'release-cut', choices: ['approve', 'hold'] });
        const res = await sendAs(server, 'POST', `/api/decisions/${created.data.request.decisionId}/answer`,
          { answer: 'hold', expectedPromptDigest: created.data.request.promptDigest }, session);
        assert.equal(res.status, 201, JSON.stringify(res.data));
        assert.equal(res.data.request.answeredBySurface, 'operator');
      });
    });
  });
});
