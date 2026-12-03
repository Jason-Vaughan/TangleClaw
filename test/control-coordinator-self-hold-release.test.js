'use strict';

/*
 * #3461: a verified Fleet Coordinator (or any principal already trusted with
 * `lifecycle` authority over an assignment — the shape every
 * Fleet-Coordinator-provisioned sibling's binding grants its coordinator,
 * lib/fleet-provisioner.js#_pendingBindFor) can release a sibling's own
 * self-hold without the Operator hand-editing authority JSON. The fix lives
 * in `normalizeAuthority` (lib/control-state.js): any principal in
 * `authority.lifecycle` automatically also gets `releaseDelegations` over the
 * target's own principal, in addition to whatever the caller explicitly
 * supplied — releasing a self-hold is strictly narrower than the lifecycle
 * control that principal already holds.
 *
 * test/control-state.test.js's "the target may self-HOLD but never releases"
 * test already proves the underlying release/`_mayRelease` mechanics and the
 * target's own unconditional 403 — cited here, not duplicated. This file
 * proves only the NEW part: the delegation now arrives automatically, is
 * additive (never overrides an explicit entry), is scoped to `lifecycle`
 * (not the broader `hold`), and is audited at the HTTP layer
 * (lib/control-api.js#releaseAssignment).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel, getLevel, setConsoleStream } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const control = require('../lib/control-state');

const OPERATOR = { principal: 'operator', operatorProof: 'verified-session' };
const COORDINATOR = { principal: 'project:74' };
const HOLD_ONLY_PEER = { principal: 'project:70' };

describe('lib/control-state — normalizeAuthority auto-delegates self-hold release to lifecycle authorities (#3461)', () => {
  let tmpDir;
  let seq = 0;
  const rid = () => { seq += 1; return `req-${seq}`; };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-control-self-hold-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * A fresh project per test — `control.create` throws ASSIGNMENT_OPEN on a
   * project that already has a live (non-stopped) assignment, so each test
   * needs its own.
   * @returns {{target: object, targetActor: {principal: string}}}
   */
  function freshTarget() {
    const name = `target-${rid()}`;
    const dir = path.join(tmpDir, name);
    fs.mkdirSync(dir);
    const target = store.projects.create({ name, path: dir, engine: 'claude' });
    return { target, targetActor: { principal: `project:${target.id}` } };
  }

  it('a lifecycle authority releases the target\'s self-hold with NO explicit releaseDelegations entry', () => {
    const { target, targetActor } = freshTarget();
    const a = control.create({
      projectId: target.id, requestId: rid(), issueRef: '#3461',
      authority: { hold: [COORDINATOR.principal], stop: [COORDINATOR.principal], lifecycle: [COORDINATOR.principal] }
    }, OPERATOR).assignment;
    const self = control.hold({ assignmentId: a.assignmentId, requestId: rid(), reasonCode: 'self-hold' }, targetActor);
    const r = control.release({
      assignmentId: a.assignmentId, holdIds: [self.holdId], expectedGeneration: 2, requestId: rid(), reasonCode: 'resolved'
    }, COORDINATOR);
    assert.equal(r.assignment.state, 'active');
  });

  it('the target\'s own direct self-release attempt still 403s, unaffected by the new auto-delegation', () => {
    const { target, targetActor } = freshTarget();
    const a = control.create({
      projectId: target.id, requestId: rid(), issueRef: '#3461',
      authority: { hold: [COORDINATOR.principal], lifecycle: [COORDINATOR.principal] }
    }, OPERATOR).assignment;
    const self = control.hold({ assignmentId: a.assignmentId, requestId: rid(), reasonCode: 'self-hold' }, targetActor);
    let caught = null;
    try {
      control.release({
        assignmentId: a.assignmentId, holdIds: [self.holdId], expectedGeneration: 2, requestId: rid(), reasonCode: 'resolved'
      }, targetActor);
    } catch (err) { caught = err; }
    assert.ok(caught instanceof control.ControlError);
    assert.equal(caught.code, 'CONTROL_UNAUTHORIZED');
    assert.equal(caught.status, 403);
  });

  it('a principal with only `hold` (not `lifecycle`) authority does NOT get the auto-delegation', () => {
    const { target, targetActor } = freshTarget();
    const a = control.create({
      projectId: target.id, requestId: rid(), issueRef: '#3461',
      authority: { hold: [HOLD_ONLY_PEER.principal] }
    }, OPERATOR).assignment;
    const self = control.hold({ assignmentId: a.assignmentId, requestId: rid(), reasonCode: 'self-hold' }, targetActor);
    let caught = null;
    try {
      control.release({
        assignmentId: a.assignmentId, holdIds: [self.holdId], expectedGeneration: 2, requestId: rid(), reasonCode: 'resolved'
      }, HOLD_ONLY_PEER);
    } catch (err) { caught = err; }
    assert.ok(caught instanceof control.ControlError, 'a hold-only peer must not silently inherit release authority meant for lifecycle holders');
    assert.equal(caught.code, 'CONTROL_UNAUTHORIZED');
  });

  it('an explicit releaseDelegations entry for a lifecycle authority is preserved and merged, not overwritten', () => {
    const { target, targetActor } = freshTarget();
    const a = control.create({
      projectId: target.id, requestId: rid(), issueRef: '#3461',
      authority: {
        hold: [COORDINATOR.principal, HOLD_ONLY_PEER.principal], lifecycle: [COORDINATOR.principal],
        releaseDelegations: { [COORDINATOR.principal]: [HOLD_ONLY_PEER.principal] }
      }
    }, OPERATOR).assignment;
    // The explicit entry (release HOLD_ONLY_PEER's holds) must still work...
    const peerHold = control.hold({ assignmentId: a.assignmentId, requestId: rid(), reasonCode: 'boundary' }, HOLD_ONLY_PEER);
    const r1 = control.release({
      assignmentId: a.assignmentId, holdIds: [peerHold.holdId], expectedGeneration: 2, requestId: rid(), reasonCode: 'resolved'
    }, COORDINATOR);
    assert.equal(r1.assignment.state, 'active');
    // ...AND the auto-added self-hold delegation must also still work, additively.
    const self = control.hold({ assignmentId: a.assignmentId, requestId: rid(), reasonCode: 'self-hold' }, targetActor);
    const r2 = control.release({
      assignmentId: a.assignmentId, holdIds: [self.holdId], expectedGeneration: 4, requestId: rid(), reasonCode: 'resolved'
    }, COORDINATOR);
    assert.equal(r2.assignment.state, 'active');
  });

  it('idempotent: a caller-supplied releaseDelegations entry that already includes the target is not duplicated', () => {
    const { target, targetActor } = freshTarget();
    const a = control.create({
      projectId: target.id, requestId: rid(), issueRef: '#3461',
      authority: {
        hold: [COORDINATOR.principal], lifecycle: [COORDINATOR.principal],
        releaseDelegations: { [COORDINATOR.principal]: [`project:${target.id}`] }
      }
    }, OPERATOR).assignment;
    const self = control.hold({ assignmentId: a.assignmentId, requestId: rid(), reasonCode: 'self-hold' }, targetActor);
    const r = control.release({
      assignmentId: a.assignmentId, holdIds: [self.holdId], expectedGeneration: 2, requestId: rid(), reasonCode: 'resolved'
    }, COORDINATOR);
    assert.equal(r.assignment.state, 'active');
  });
});

describe('/api/control/assignments/:id/release — audit trail for a delegated release (#3461)', () => {
  const http = require('node:http');
  const { createServer } = require('../server');
  const { operatorHeaders, bindProject } = require('./_shared-docs-callers');

  let tmpDir;
  let server;
  let op;
  let coordinator;
  let bCoordinator;
  let n = 0;

  /**
   * Send a JSON request to the test server.
   * @param {string} method - HTTP method
   * @param {string} urlPath - Request path
   * @param {object|null} body - JSON body
   * @param {Record<string, string>} headers - Request headers
   * @returns {Promise<{status: number, data: object}>}
   */
  function send(method, urlPath, body, headers) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : '';
      const r = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: urlPath, method,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try { data = JSON.parse(raw); } catch { data = null; }
          resolve({ status: res.statusCode, data });
        });
      });
      r.on('error', reject);
      r.end(payload);
    });
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-control-self-hold-audit-'));
    store._setBasePath(tmpDir);
    store.init();
    coordinator = store.projects.create({
      name: 'coordinator-project', path: fs.mkdtempSync(path.join(tmpDir, 'coord-')), engine: 'claude'
    });
    bCoordinator = bindProject(coordinator);
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    op = operatorHeaders(server);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** @returns {object} A fresh project per test — see freshTarget's rationale above. */
  function freshTarget() {
    n += 1;
    const dir = fs.mkdtempSync(path.join(tmpDir, `audited-target-${n}-`));
    return store.projects.create({ name: `audited-target-${n}`, path: dir, engine: 'claude' });
  }

  it('logs the releasing coordinator, the assignment and the released holds', async () => {
    const target = freshTarget();
    const create = await send('POST', '/api/control/assignments', {
      projectId: target.id, requestId: `audit-create-${n}`, issueRef: '#3461',
      authority: { hold: [`project:${coordinator.id}`], lifecycle: [`project:${coordinator.id}`] }
    }, op);
    assert.equal(create.status, 201, JSON.stringify(create.data));
    const assignmentId = create.data.assignment.assignmentId;

    // The coordinator holds and then releases its OWN hold: this exercises
    // the audit log's condition (releaser is neither the operator nor the
    // target) without needing a genuine self-hold, which the first describe
    // block above already covers in full.
    const hold = await send('POST', `/api/control/assignments/${assignmentId}/hold`, {
      requestId: `audit-hold-${n}`, reasonCode: 'boundary'
    }, bCoordinator.headers);
    assert.equal(hold.status, 201, JSON.stringify(hold.data));

    const lines = [];
    const priorLevel = getLevel();
    setLevel('info');
    setConsoleStream({ write: (s) => lines.push(s) });
    let release;
    try {
      release = await send('POST', `/api/control/assignments/${assignmentId}/release`, {
        holdIds: [hold.data.holdId], expectedGeneration: 2, requestId: `audit-release-${n}`, reasonCode: 'resolved'
      }, bCoordinator.headers);
    } finally {
      setConsoleStream(null);
      setLevel(priorLevel);
    }
    assert.equal(release.status, 200, JSON.stringify(release.data));
    const audited = lines.filter((l) => /Delegated hold release on an assignment the releaser does not own/.test(l));
    assert.equal(audited.length, 1, lines.join('\n'));
    assert.match(audited[0], new RegExp(`releasingPrincipal=project:${coordinator.id}\\b`));
    assert.match(audited[0], new RegExp(`targetProjectId=${target.id}\\b`));
  });

  it('does NOT log an audit entry for the operator\'s own release', async () => {
    const target = freshTarget();
    const create = await send('POST', '/api/control/assignments', {
      projectId: target.id, requestId: `audit-create-${n}`, issueRef: '#3461',
      authority: { hold: [`project:${coordinator.id}`] }
    }, op);
    const assignmentId = create.data.assignment.assignmentId;
    const hold = await send('POST', `/api/control/assignments/${assignmentId}/hold`, {
      requestId: `audit-hold-${n}`, reasonCode: 'operator-directive'
    }, op);
    assert.equal(hold.status, 201, JSON.stringify(hold.data));

    const lines = [];
    const priorLevel = getLevel();
    setLevel('info');
    setConsoleStream({ write: (s) => lines.push(s) });
    try {
      await send('POST', `/api/control/assignments/${assignmentId}/release`, {
        holdIds: [hold.data.holdId], expectedGeneration: 2, requestId: `audit-release-${n}`, reasonCode: 'resolved'
      }, op);
    } finally {
      setConsoleStream(null);
      setLevel(priorLevel);
    }
    const audited = lines.filter((l) => /Delegated hold release on an assignment the releaser does not own/.test(l));
    assert.equal(audited.length, 0, 'the operator releasing its own command is not a delegated release');
  });
});
