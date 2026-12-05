'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createServer } = require('../server');
const store = require('../lib/store');
const medusa = require('../lib/medusa');
const sessions = require('../lib/sessions');
const { FakeWS, makeFakeBridge, installBridgeProbeReset } = require('./helpers/medusa-test-harness');

installBridgeProbeReset();


describe('lib/medusa — openLoop (MED-2K9P v2 T3)', () => {
  let bridge;
  let tempDir;
  const sid = 't3-loop-svc';
  let workspaceId;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-t3-svc-'));
    bridge = makeFakeBridge();
    await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${bridge.server.address().port}`);
  });

  beforeEach(() => {
    let fake;
    const status = medusa.startSession({
      projectPath: tempDir, sessionId: sid, name: 'Looper',
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    workspaceId = status.workspaceId;
    fake._open();
    fake._recv({ type: 'registered', workspaceId, connectionId: 'c1' });
    bridge.received.length = 0;
    bridge.loops.length = 0;
  });

  afterEach(() => {
    medusa.stopSession(sid);
  });

  after(async () => {
    medusa._setBridgeHttpUrl();
    await new Promise((resolve) => bridge.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('opens a loop with a truthful initiator and sends NO out-of-band task notice (TC#552 — the Bridge delivers the loopInvite)', async () => {
    const result = await medusa.openLoop({
      sessionId: sid, target: 'live-ws', task: 'audit the tests', doneCriteria: 'all green',
      mode: 'autonomous', guards: { maxRounds: 3, maxWallTimeSeconds: 60 }
    });
    assert.equal(result.loop.id, 'loop-1');
    assert.equal(result.loop.state, 'initiated');
    // TC#552: the Medusa#47 workaround is gone — no taskDelivery in the result
    // and no direct message behind the Bridge's back (a second notice would
    // double-notify the target on top of the server-side loopInvite).
    assert.equal(result.taskDelivery, undefined);
    assert.equal(bridge.received.length, 0);
    // The Bridge saw the loop open with the session's workspace id as initiator.
    assert.equal(bridge.loops.length, 1);
    assert.equal(bridge.loops[0].initiator, workspaceId);
    assert.equal(bridge.loops[0].mode, 'autonomous');
  });

  // MED-6V3R: the wall clock is enforced as total elapsed since first delivery
  // — never paused, never reset per round — so it bounds AGENT WORK when
  // autonomous but the INITIATOR'S DELIBERATION when supervised. A supervised
  // loop cannot run away (a round needs a human send; maxRounds already bounds
  // it), so its clock is an abandonment bound. One shared default cannot be
  // right for both; the old 600s pinned here halted live fixtures three times
  // purely because the operator stepped away (VRF-561).
  it('defaults: supervised mode, maxRounds 10, and the supervised 8h wall clock', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' });
    assert.equal(bridge.loops[0].mode, 'supervised');
    assert.deepEqual(bridge.loops[0].guards, { maxRounds: 10, maxWallTimeSeconds: 28800 });
  });

  it('defaults the wall clock PER MODE — autonomous keeps the 10-minute runaway bound', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'autonomous' });
    assert.equal(bridge.loops[0].mode, 'autonomous');
    assert.equal(bridge.loops[0].guards.maxWallTimeSeconds, 600);
  });

  it('supervised gets a strictly larger budget than autonomous — the modes bound different things (VRF-561 regression)', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'supervised' });
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'autonomous' });
    const [supervised, autonomous] = bridge.loops;
    assert.ok(
      supervised.guards.maxWallTimeSeconds > autonomous.guards.maxWallTimeSeconds,
      'a supervised loop must not inherit the autonomous runaway bound — it measures human thinking time'
    );
  });

  it('an explicit wall clock still wins over the per-mode default, in both modes', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd', guards: { maxWallTimeSeconds: 90 } });
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'autonomous', guards: { maxWallTimeSeconds: 90 } });
    assert.equal(bridge.loops[0].guards.maxWallTimeSeconds, 90);
    assert.equal(bridge.loops[1].guards.maxWallTimeSeconds, 90);
  });

  it('the per-mode default does not disturb maxRounds', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'autonomous', guards: { maxRounds: 3 } });
    assert.deepEqual(bridge.loops[0].guards, { maxRounds: 3, maxWallTimeSeconds: 600 });
  });

  it('an offline target still opens the loop — the Bridge queues its loopInvite durably (nothing extra for TC to send)', async () => {
    const result = await medusa.openLoop({ sessionId: sid, target: 'offline-ws', task: 't', doneCriteria: 'd' });
    assert.equal(result.loop.id, 'loop-1');
    assert.equal(bridge.received.length, 0);
  });

  for (const [name, args, code] of [
    ['empty task', { target: 'live-ws', task: '  ', doneCriteria: 'd' }, 'EMPTY_TASK'],
    ['empty done criteria', { target: 'live-ws', task: 't', doneCriteria: '' }, 'EMPTY_DONE_CRITERIA'],
    ['missing target', { task: 't', doneCriteria: 'd' }, 'NO_TARGET'],
    ['bad mode', { target: 'live-ws', task: 't', doneCriteria: 'd', mode: 'yolo' }, 'BAD_MODE'],
    ['zero maxRounds', { target: 'live-ws', task: 't', doneCriteria: 'd', guards: { maxRounds: 0 } }, 'BAD_GUARDS'],
    ['non-integer wall-clock', { target: 'live-ws', task: 't', doneCriteria: 'd', guards: { maxWallTimeSeconds: 1.5 } }, 'BAD_GUARDS']
  ]) {
    it(`rejects ${name} BEFORE hitting the Bridge`, async () => {
      await assert.rejects(
        () => medusa.openLoop({ sessionId: sid, ...args }),
        (err) => { assert.equal(err.code, code); assert.equal(err.httpStatus, 400); return true; }
      );
      assert.equal(bridge.loops.length, 0);
      assert.equal(bridge.received.length, 0);
    });
  }

  it('refuses a loop with the session itself', async () => {
    await assert.rejects(
      () => medusa.openLoop({ sessionId: sid, target: workspaceId, task: 't', doneCriteria: 'd' }),
      (err) => { assert.equal(err.code, 'SELF_TARGET'); return true; }
    );
  });

  it('refuses when the session is not listening', async () => {
    medusa.stopSession(sid);
    await assert.rejects(
      () => medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' }),
      (err) => { assert.equal(err.code, 'NOT_LISTENING'); assert.equal(err.httpStatus, 409); return true; }
    );
  });

  it('opens against a peer that restarted, by re-resolving its rotated handle (#1023)', async () => {
    // A loop outlives a direct send, so it is MORE likely to be opened against a
    // handle its peer has already rotated away from.
    bridge.setRoster([{ id: 'tilt-v2-83811af0', name: 'TiLT v2', listener: { active: true }, connected: true }]);

    const { loop } = await medusa.openLoop({
      sessionId: sid, target: 'tilt-v2-ad17fc67', task: 'review', doneCriteria: 'done'
    });

    assert.equal(loop.target, 'tilt-v2-83811af0', 'the loop is opened against the LIVE id');
    // Exactly one loop exists: the failed first attempt created nothing, which
    // is what makes retrying safe here.
    assert.equal(bridge.loops.length, 1);
  });

  it('a Bridge rejection is an honest failure (no loop, nothing sent)', async () => {
    await assert.rejects(
      () => medusa.openLoop({ sessionId: sid, target: 'ghost-ws', task: 't', doneCriteria: 'd' }),
      (err) => {
        assert.equal(err.code, 'LOOP_REJECTED');
        assert.equal(err.httpStatus, 502);
        assert.match(err.message, /ghost-ws is not a live workspace/);
        return true;
      }
    );
    assert.equal(bridge.received.length, 0);
  });

  it('an unreachable Bridge surfaces honestly', async () => {
    await assert.rejects(
      () => medusa.openLoop({
        sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd',
        fetchImpl: () => Promise.reject(new Error('ECONNREFUSED'))
      }),
      (err) => { assert.equal(err.code, 'BRIDGE_UNREACHABLE'); return true; }
    );
  });
});


describe('lib/medusa — getLoops / forceDoneLoop (MED-2K9P v2 T4)', () => {
  let bridge;
  let tempDir;
  const sid = 't4-loop-view-svc';
  let workspaceId;
  let fake;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-t4-svc-'));
    bridge = makeFakeBridge();
    await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${bridge.server.address().port}`);
  });

  beforeEach(() => {
    const status = medusa.startSession({
      projectPath: tempDir, sessionId: sid, name: 'Viewer',
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    workspaceId = status.workspaceId;
    fake._open();
    fake._recv({ type: 'registered', workspaceId, connectionId: 'c1' });
    bridge.received.length = 0;
    bridge.loops.length = 0;
    bridge.loopStore.clear();
  });

  afterEach(() => {
    medusa.stopSession(sid);
  });

  after(async () => {
    medusa._setBridgeHttpUrl();
    await new Promise((resolve) => bridge.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns [] for a session with no listener (no identity → no vantage point)', async () => {
    assert.deepEqual(await medusa.getLoops({ sessionId: 'nobody' }), []);
  });

  it('returns [] when the session knows no loops (and never hits the Bridge)', async () => {
    assert.deepEqual(await medusa.getLoops({
      sessionId: sid,
      fetchImpl: () => { throw new Error('should not be called'); }
    }), []);
  });

  it('lists a loop opened by this session with live Bridge state and role=initiator', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 'do it', doneCriteria: 'done' });
    const loops = await medusa.getLoops({ sessionId: sid });
    assert.equal(loops.length, 1);
    assert.equal(loops[0].id, 'loop-1');
    assert.equal(loops[0].state, 'initiated');
    assert.equal(loops[0].round, 0);
    assert.equal(loops[0].role, 'initiator');
  });

  it('reflects Bridge-side state changes on the next read (round advance, guard halt)', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' });
    const stored = bridge.loopStore.get('loop-1');
    stored.state = 'responded';
    stored.round = 2;
    let loops = await medusa.getLoops({ sessionId: sid });
    assert.equal(loops[0].state, 'responded');
    assert.equal(loops[0].round, 2);
    stored.state = 'halted';
    loops = await medusa.getLoops({ sessionId: sid });
    assert.equal(loops[0].state, 'halted');
  });

  it('re-learns a loop from an inbound loop-tagged message (the target side\'s only discovery path)', async () => {
    // Seed the Bridge with a loop initiated by SOMEONE ELSE targeting us.
    bridge.loopStore.set('loop-x', {
      id: 'loop-x', initiator: 'other-ws', target: workspaceId, task: 'review',
      doneCriteria: 'ok', mode: 'supervised', guards: { maxRounds: 5, maxWallTimeSeconds: 60 },
      round: 0, state: 'initiated', closeSignal: null, createdAt: '2026-07-14T00:00:00.000Z'
    });
    // The loopInvite lands in this session's inbox tagged with loopId.
    fake._recv({
      type: 'new_message', messageId: 'm-1',
      message: { id: 'm-1', from: 'other-ws', to: workspaceId, message: 'New loop invitation', loopId: 'loop-x' }
    });
    const loops = await medusa.getLoops({ sessionId: sid });
    assert.equal(loops.length, 1);
    assert.equal(loops[0].id, 'loop-x');
    assert.equal(loops[0].role, 'target');
  });

  it('keeps a loop that was learned from a message since handled (#784 clear-on-handled)', async () => {
    // Loop ids are recorded as mail ARRIVES, not by scanning retained mail. A
    // lazy scan would lose any loop whose only mention was handled before the
    // banner first looked — the loop would silently vanish from the view.
    bridge.loopStore.set('loop-y', {
      id: 'loop-y', initiator: 'other-ws', target: workspaceId, task: 'review',
      doneCriteria: 'ok', mode: 'supervised', guards: { maxRounds: 5, maxWallTimeSeconds: 60 },
      round: 0, state: 'initiated', closeSignal: null, createdAt: '2026-07-14T00:00:00.000Z'
    });
    fake._recv({
      type: 'new_message', messageId: 'm-y',
      message: { id: 'm-y', from: 'other-ws', to: workspaceId, message: 'New loop invitation', loopId: 'loop-y' }
    });
    // Handled before anything ever called getLoops.
    medusa.markHandled(sid, ['m-y']);
    assert.deepEqual(medusa.getMessages(sid), [], 'precondition: the message is gone');

    const loops = await medusa.getLoops({ sessionId: sid });
    assert.deepEqual(loops.map((l) => l.id), ['loop-y']);
  });

  it('a Bridge 404 untracks the loop (Bridge restarted, loop store lost) — no phantom rows', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' });
    bridge.loopStore.clear(); // the Bridge "restarted"
    assert.deepEqual(await medusa.getLoops({ sessionId: sid }), []);
    // Untracked for good: the next read doesn't re-fetch the dead id.
    assert.deepEqual(await medusa.getLoops({
      sessionId: sid,
      fetchImpl: () => { throw new Error('should not be called'); }
    }), []);
  });

  it('an unreachable Bridge surfaces honestly (no silently-empty loop list)', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' });
    await assert.rejects(
      () => medusa.getLoops({ sessionId: sid, fetchImpl: () => Promise.reject(new Error('ECONNREFUSED')) }),
      (err) => { assert.equal(err.code, 'BRIDGE_UNREACHABLE'); return true; }
    );
  });

  it('sorts active loops before ended ones', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 'a', doneCriteria: 'd' });
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 'b', doneCriteria: 'd' });
    bridge.loopStore.get('loop-1').state = 'halted';
    const loops = await medusa.getLoops({ sessionId: sid });
    assert.deepEqual(loops.map((l) => l.id), ['loop-2', 'loop-1']);
  });

  it('force-done closes via the contract with a structured force-done closeSignal (honest complete, not a fake halted)', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' });
    // Force-done works mid-round too — advance to responded first.
    bridge.loopStore.get('loop-1').state = 'responded';
    const result = await medusa.forceDoneLoop({ sessionId: sid, loopId: 'loop-1' });
    assert.equal(result.loopState, 'complete');
    assert.equal(result.closeSignal.reason, 'force-done');
    // The Bridge recorded the close with this session's truthful identity.
    assert.equal(bridge.loopStore.get('loop-1').state, 'complete');
    assert.equal(bridge.loopStore.get('loop-1').closeSignal.reason, 'force-done');
  });

  it('a guard-halted loop cannot be force-done — the Bridge 400 surfaces verbatim', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' });
    bridge.loopStore.get('loop-1').state = 'halted';
    await assert.rejects(
      () => medusa.forceDoneLoop({ sessionId: sid, loopId: 'loop-1' }),
      (err) => {
        assert.equal(err.code, 'FORCE_DONE_REJECTED');
        assert.equal(err.httpStatus, 400);
        assert.match(err.message, /already in halted state/);
        return true;
      }
    );
  });

  it('only the initiator may force-done — a target-side attempt is a Bridge 403, surfaced', async () => {
    // A loop initiated by someone else; this session is the target.
    bridge.loopStore.set('loop-x', {
      id: 'loop-x', initiator: 'other-ws', target: workspaceId, task: 't',
      doneCriteria: 'd', mode: 'supervised', guards: {}, round: 1,
      state: 'responded', closeSignal: null, createdAt: '2026-07-14T00:00:00.000Z'
    });
    await assert.rejects(
      () => medusa.forceDoneLoop({ sessionId: sid, loopId: 'loop-x' }),
      (err) => {
        assert.equal(err.code, 'FORCE_DONE_REJECTED');
        assert.equal(err.httpStatus, 403);
        assert.match(err.message, /Only the initiator/);
        return true;
      }
    );
    assert.equal(bridge.loopStore.get('loop-x').state, 'responded');
  });

  it('an unknown loop id is a 404, not a silent success', async () => {
    await assert.rejects(
      () => medusa.forceDoneLoop({ sessionId: sid, loopId: 'loop-ghost' }),
      (err) => { assert.equal(err.code, 'FORCE_DONE_REJECTED'); assert.equal(err.httpStatus, 404); return true; }
    );
  });

  it('refuses force-done when the session is not listening', async () => {
    medusa.stopSession(sid);
    await assert.rejects(
      () => medusa.forceDoneLoop({ sessionId: sid, loopId: 'loop-1' }),
      (err) => { assert.equal(err.code, 'NOT_LISTENING'); assert.equal(err.httpStatus, 409); return true; }
    );
  });

  it('a banner toggle cycle keeps loop tracking; session END (forgetSession) drops it', async () => {
    await medusa.openLoop({ sessionId: sid, target: 'live-ws', task: 't', doneCriteria: 'd' });
    // Toggle off + on (same session id, fresh listener) — the loop stays visible.
    medusa.stopSession(sid);
    const status = medusa.startSession({
      projectPath: tempDir, sessionId: sid, name: 'Viewer',
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    fake._open();
    fake._recv({ type: 'registered', workspaceId: status.workspaceId, connectionId: 'c2' });
    let loops = await medusa.getLoops({ sessionId: sid });
    assert.equal(loops.length, 1);
    // Session end forgets the identity AND the tracked loops.
    medusa.forgetSession({ projectPath: tempDir, sessionId: sid });
    medusa.startSession({
      projectPath: tempDir, sessionId: sid, name: 'Viewer',
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    fake._open();
    loops = await medusa.getLoops({
      sessionId: sid,
      fetchImpl: () => { throw new Error('should not be called'); }
    });
    assert.deepEqual(loops, []);
  });
});


describe('MED-2K9P v2 T1 — workspace-id pre-mint + launch threading', () => {
  const medusaRegistry = require('../lib/medusa-registry');
  let tempDir;
  const started = [];

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-t1-'));
  });

  afterEach(() => {
    while (started.length) medusa.stopSession(started.pop());
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('mintId returns a slug-8hex id and does NOT persist it', () => {
    const id = medusaRegistry.mintId('Pre Mint');
    assert.match(id, /^pre-mint-[0-9a-f]{8}$/);
    // Nothing written — the registry file does not exist yet.
    assert.equal(fs.existsSync(path.join(tempDir, '.tangleclaw', 'medusa', 'registry.json')), false);
  });

  it('mintWorkspaceId (service facade) delegates to the registry mint', () => {
    assert.match(medusa.mintWorkspaceId('Facade Mint'), /^facade-mint-[0-9a-f]{8}$/);
  });

  it('ensureWorkspaceId adopts a preferredId when no entry exists', () => {
    const preferred = medusaRegistry.mintId('Adopt Me');
    const got = medusaRegistry.ensureWorkspaceId(tempDir, 't1-adopt', 'Adopt Me', preferred);
    assert.equal(got, preferred);
    // Persisted: a later preferred-less call returns the adopted id.
    assert.equal(medusaRegistry.ensureWorkspaceId(tempDir, 't1-adopt', 'Adopt Me'), preferred);
  });

  it('ensureWorkspaceId without preferredId keeps an existing entry (stability regression)', () => {
    const first = medusaRegistry.ensureWorkspaceId(tempDir, 't1-stable', 'Stable');
    const second = medusaRegistry.ensureWorkspaceId(tempDir, 't1-stable', 'Stable');
    assert.equal(second, first);
  });

  it('ensureWorkspaceId supersedes a stale differing entry when the launch supplies preferredId', () => {
    const stale = medusaRegistry.ensureWorkspaceId(tempDir, 't1-stale', 'Stale');
    const preferred = medusaRegistry.mintId('Stale');
    const got = medusaRegistry.ensureWorkspaceId(tempDir, 't1-stale', 'Stale', preferred);
    assert.equal(got, preferred);
    assert.notEqual(got, stale);
    // The supersede is durable, not just the return value.
    assert.equal(medusaRegistry.getWorkspaceId(tempDir, 't1-stale'), preferred);
  });

  it('startSession registers under a caller-supplied workspaceId (prime ↔ listener identity seam)', () => {
    const preferred = medusa.mintWorkspaceId('Seam Test');
    const sid = 't1-seam';
    started.push(sid);
    let fake;
    const status = medusa.startSession({
      projectPath: tempDir, sessionId: sid, name: 'Seam Test',
      workspaceId: preferred,
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    assert.equal(status.workspaceId, preferred);
    fake._open();
    // The WS register frame carries the SAME id the prime was given.
    assert.deepEqual(JSON.parse(fake.sent[0]), { type: 'register', workspaceId: preferred });
  });

  it('_maybeAutoStartMedusa threads the pre-minted id through to the listener', () => {
    store.projectConfig.save(tempDir, { medusaEnabled: true });
    const preferred = medusa.mintWorkspaceId('Thread Test');
    const sid = 't1-thread';
    started.push(sid);
    sessions._maybeAutoStartMedusa({ path: tempDir, name: 'Thread Test' }, { id: sid }, preferred);
    assert.equal(medusa.getStatus(sid).workspaceId, preferred);
  });

  it('_maybeAutoStartMedusa without a workspaceId keeps the mint-fresh behavior (webui/toggle path)', () => {
    store.projectConfig.save(tempDir, { medusaEnabled: true });
    const sid = 't1-nothread';
    started.push(sid);
    sessions._maybeAutoStartMedusa({ path: tempDir, name: 'No Thread' }, { id: sid });
    assert.match(medusa.getStatus(sid).workspaceId, /^no-thread-[0-9a-f]{8}$/);
  });
});


describe('MED-2K9P v2 T1 — medusa.readContract (consumer-contract resolution)', () => {
  let tempDir;
  let savedEnv;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-contract-'));
    savedEnv = process.env.MEDUSA_CONTRACT_PATH;
  });

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.MEDUSA_CONTRACT_PATH;
    else process.env.MEDUSA_CONTRACT_PATH = savedEnv;
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('resolves via the MEDUSA_CONTRACT_PATH env override first', () => {
    const envDoc = path.join(tempDir, 'env-contract.md');
    fs.writeFileSync(envDoc, '# Env Contract\n');
    const projDir = path.join(tempDir, 'medusa-proj');
    fs.mkdirSync(path.join(projDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'docs', 'CONSUMER-CONTRACT.md'), '# Project Contract\n');

    process.env.MEDUSA_CONTRACT_PATH = envDoc;
    const got = medusa.readContract({ medusaProjectPath: projDir });
    assert.equal(got.text, '# Env Contract\n');
    assert.equal(got.source, envDoc);
  });

  it('falls back to <medusaProjectPath>/docs/CONSUMER-CONTRACT.md', () => {
    delete process.env.MEDUSA_CONTRACT_PATH;
    const projDir = path.join(tempDir, 'medusa-proj2');
    fs.mkdirSync(path.join(projDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'docs', 'CONSUMER-CONTRACT.md'), '# Project Contract 2\n');
    const got = medusa.readContract({ medusaProjectPath: projDir });
    assert.equal(got.text, '# Project Contract 2\n');
    assert.equal(got.source, path.join(projDir, 'docs', 'CONSUMER-CONTRACT.md'));
  });

  it('reports every path tried when nothing resolves (honest failure)', () => {
    delete process.env.MEDUSA_CONTRACT_PATH;
    const got = medusa.readContract({ medusaProjectPath: path.join(tempDir, 'nope') });
    assert.equal(got.text, null);
    assert.equal(got.tried.length, 1);
    assert.match(got.tried[0], /CONSUMER-CONTRACT\.md \(ENOENT\)/);
  });

  it('treats an empty contract file as unresolved, not a silent blank injection', () => {
    const emptyDoc = path.join(tempDir, 'empty.md');
    fs.writeFileSync(emptyDoc, '   \n');
    process.env.MEDUSA_CONTRACT_PATH = emptyDoc;
    const got = medusa.readContract({});
    assert.equal(got.text, null);
    assert.match(got.tried[0], /\(empty\)$/);
  });

  it('returns an empty tried list when there are no candidates at all', () => {
    delete process.env.MEDUSA_CONTRACT_PATH;
    const got = medusa.readContract({});
    assert.deepEqual(got, { text: null, tried: [] });
  });

  // #873 — the checkout resolver hits the project store and logs when it
  // rejects a candidate. Calling it on a launch the override already answered
  // means an operator who took the remedy the prime itself recommends still
  // gets a per-launch warning naming their project. A thunk makes the laziness
  // structural rather than a caller's good intention.
  it('does not resolve the checkout at all when the override already answered', () => {
    const envDoc = path.join(tempDir, 'override.md');
    fs.writeFileSync(envDoc, '# Override Contract\n');
    process.env.MEDUSA_CONTRACT_PATH = envDoc;

    let calls = 0;
    const got = medusa.readContract({ medusaProjectPath: () => { calls++; return tempDir; } });

    assert.equal(got.source, envDoc, 'the override still resolves');
    assert.equal(calls, 0, 'the checkout resolver must not run once the override has answered');
  });

  it('calls the checkout thunk when the override is absent', () => {
    delete process.env.MEDUSA_CONTRACT_PATH;
    const projDir = path.join(tempDir, 'medusa-thunk');
    fs.mkdirSync(path.join(projDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(projDir, medusa.CONTRACT_RELATIVE_PATH), '# Thunk Contract\n');

    let calls = 0;
    const got = medusa.readContract({ medusaProjectPath: () => { calls++; return projDir; } });

    assert.equal(calls, 1, 'with no override the thunk is the only way to reach a checkout');
    assert.equal(got.text, '# Thunk Contract\n');
  });
});


describe('#873 — medusa.hasContract (checkout corroboration)', () => {
  let tempDir;

  before(() => { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-has-contract-')); });
  after(() => { fs.rmSync(tempDir, { recursive: true, force: true }); });

  it('corroborates a directory holding a non-blank contract', () => {
    const root = path.join(tempDir, 'real');
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, medusa.CONTRACT_RELATIVE_PATH), '# Real\n');
    assert.equal(medusa.hasContract(root), true);
  });

  it('refuses a directory with no contract at all', () => {
    const root = path.join(tempDir, 'bare');
    fs.mkdirSync(root, { recursive: true });
    assert.equal(medusa.hasContract(root), false);
  });

  it('refuses a BLANK contract — the same test readContract accepts on', () => {
    const root = path.join(tempDir, 'blank');
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, medusa.CONTRACT_RELATIVE_PATH), '  \n\t\n');
    assert.equal(
      medusa.hasContract(root), false,
      'vetting must not admit a candidate the read then rejects'
    );
  });

  it('refuses null/undefined rather than throwing on a path join', () => {
    assert.equal(medusa.hasContract(null), false);
    assert.equal(medusa.hasContract(undefined), false);
  });
});


describe('lib/projects — medusaEnabled flip syncs the LIVE session listener (TC#549, v2 T3)', () => {
  const projects = require('../lib/projects');
  let tempDir;
  let projDir;
  let active;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-549-'));
    store._setBasePath(tempDir);
    store.init();
    projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-549-proj-'));
    const project = store.projects.create({ name: 'live-flip', path: projDir, engine: 'claude' });
    active = store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'fake-549' });
  });

  after(() => {
    medusa.stopSession(active.id);
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  });

  it('OFF→ON registers the live session immediately (no relaunch needed)', async () => {
    assert.equal(medusa.getStatus(active.id).state, 'off');
    const result = await projects.updateProject('live-flip', { medusaEnabled: true });
    assert.equal(result.errors.length, 0);
    // The listener is up for the ALREADY-RUNNING session — the TC#549 contract.
    // (Real socket path, no Bridge in tests → honest non-off state; the guard
    // this pins: remove the _syncLiveMedusaListener call and this stays 'off'.)
    assert.notEqual(medusa.getStatus(active.id).state, 'off');
    assert.match(medusa.getStatus(active.id).workspaceId, /^live-flip-[0-9a-f]{8}$/);
  });

  it('ON→OFF stops the live session listener immediately', async () => {
    assert.notEqual(medusa.getStatus(active.id).state, 'off');
    const result = await projects.updateProject('live-flip', { medusaEnabled: false });
    assert.equal(result.errors.length, 0);
    assert.equal(medusa.getStatus(active.id).state, 'off');
  });

  it('a project with NO live session flips the pref cleanly (listener untouched)', async () => {
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-549-idle-'));
    store.projects.create({ name: 'idle-flip', path: otherDir, engine: 'claude' });
    const result = await projects.updateProject('idle-flip', { medusaEnabled: true });
    assert.equal(result.errors.length, 0);
    assert.equal(store.projectConfig.load(otherDir).medusaEnabled, true);
    fs.rmSync(otherDir, { recursive: true, force: true });
  });
});


describe('medusa delivery ledger (#792)', () => {
  let server;
  let port;
  let tempDir;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-ledger-'));
    store._setBasePath(tempDir);
    store.init();
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * GET a JSON route off the local test server.
   * @param {string} urlPath - Path with query string.
   * @returns {Promise<{status: number, data: object}>}
   */
  function get(urlPath) {
    return new Promise((resolve, reject) => {
      const r = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try { data = JSON.parse(raw); } catch { data = raw; }
          resolve({ status: res.statusCode, data });
        });
      });
      r.on('error', reject);
      r.end();
    });
  }

  it('refuses the states that cannot be true', () => {
    // The ledger's only value is that its rows can be trusted as evidence, so a
    // self-contradictory row must be unstorable rather than merely unwritten.
    assert.throws(
      () => store.medusaDeliveries.record({ sessionId: 1, messageKey: 'k', channel: 'none', outcome: 'nudged' }),
      /channel 'none' cannot be nudged/
    );
    assert.throws(
      () => store.medusaDeliveries.record({ sessionId: 1, messageKey: 'k', channel: 'none', outcome: 'skipped' }),
      /skipReason is required/
    );
    assert.throws(
      () => store.medusaDeliveries.record({ sessionId: 1, channel: 'none', outcome: 'skipped', skipReason: 'x' }),
      /messageKey is required/
    );
    assert.throws(
      () => store.medusaDeliveries.record({ sessionId: 1, messageKey: 'k', channel: 'carrier-pigeon', outcome: 'nudged' }),
      /channel must be one of/
    );
  });

  it('keeps a miss and a delivery apart for the same session', () => {
    store.medusaDeliveries.record({ sessionId: 7001, projectId: 1, messageKey: 'k1', unread: 2, channel: 'none', outcome: 'skipped', skipReason: 'wake-not-opted-in' });
    store.medusaDeliveries.record({ sessionId: 7001, projectId: 1, messageKey: 'k2', unread: 1, channel: 'tmux-inject', outcome: 'nudged' });

    const rows = store.medusaDeliveries.listForSession(7001);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].messageKey, 'k2', 'newest first');
    assert.equal(rows[0].nudged, true);
    assert.equal(rows[1].nudged, false);
    assert.equal(rows[1].skipReason, 'wake-not-opted-in');
  });

  it('addresses the Project Master by its string session key', () => {
    // The Master is a participant too and its session key is the literal
    // 'master' — an integer column would have collapsed every Master row into
    // one null bucket.
    store.medusaDeliveries.record({ sessionId: 'master', messageKey: 'k9', channel: 'master-inject', outcome: 'nudged' });
    const rows = store.medusaDeliveries.listForSession('master');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, 'master');
  });

  it('answers the fleet question: whose newest mail was never announced', () => {
    // A session whose LAST word was a miss is silent; one that was nudged since
    // is not. Reporting the first as still-missed would make the query useless.
    store.medusaDeliveries.record({ sessionId: 7101, messageKey: 'a1', channel: 'none', outcome: 'skipped', skipReason: 'wake-not-opted-in' });
    store.medusaDeliveries.record({ sessionId: 7102, messageKey: 'b1', channel: 'none', outcome: 'skipped', skipReason: 'listener-connecting' });
    store.medusaDeliveries.record({ sessionId: 7102, messageKey: 'b2', channel: 'tmux-inject', outcome: 'nudged' });

    const silent = store.medusaDeliveries.sessionsWithUndeliveredMail().map((r) => String(r.sessionId));
    assert.ok(silent.includes('7101'), 'a session still sitting on an unannounced edge');
    assert.ok(!silent.includes('7102'), 'a session nudged since its miss is not silent');
  });

  it('GET /api/medusa/deliveries returns the fleet answer, and ?sessionId= narrows it', async () => {
    store.medusaDeliveries.record({ sessionId: 7201, messageKey: 'c1', unread: 3, channel: 'none', outcome: 'skipped', skipReason: 'pane-turn-in-flight' });

    const fleet = await get('/api/medusa/deliveries');
    assert.equal(fleet.status, 200);
    assert.ok(fleet.data.undelivered.some((r) => String(r.sessionId) === '7201'));

    const one = await get('/api/medusa/deliveries?sessionId=7201');
    assert.equal(one.status, 200);
    assert.equal(one.data.deliveries.length, 1);
    assert.equal(one.data.deliveries[0].skipReason, 'pane-turn-in-flight');
  });

  // #2086: the same list, classified. `undelivered` stays complete; the three
  // partitions are the same items again, and a summary counts them.
  describe('GET /api/medusa/deliveries classifies what it returns (#2086)', () => {
    let waiting;
    let optedOut;
    let ended;
    const wake = require('../lib/medusa-wake');
    let monitorWasRunning;

    /**
     * Put the wake monitor back as this suite found it, whatever a test did to it.
     * @returns {void}
     */
    const restoreMonitor = () => {
      if (monitorWasRunning) wake.start({ intervalMs: 2 ** 30 }); else wake.stop();
    };

    /**
     * Run a test body with the monitor positively running, on an interval too
     * long ever to fire, and put it back afterwards.
     * @template T
     * @param {() => Promise<T>} fn - The test body
     * @returns {Promise<T>}
     */
    const withMonitorRunning = async (fn) => {
      wake.start({ intervalMs: 2 ** 30 });
      try {
        return await fn();
      } finally {
        wake.stop();
        restoreMonitor();
      }
    };

    after(() => restoreMonitor());

    before(() => {
      monitorWasRunning = wake.isRunning();
      const mk = (tag) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-disposition-${tag}-`));
        const proj = store.projects.create({ name: `disposition-${tag}`, path: dir, engine: 'claude' });
        return store.sessions.start({ projectId: proj.id, engineId: 'claude', tmuxSession: `fake-disposition-${tag}` });
      };
      waiting = mk('waiting');
      optedOut = mk('opted-out');
      ended = mk('ended');
      store.medusaDeliveries.record({ sessionId: waiting.id, messageKey: 'w1', unread: 1, channel: 'none', outcome: 'skipped', skipReason: 'pane-turn-in-flight' });
      store.medusaDeliveries.record({ sessionId: optedOut.id, messageKey: 'o1', unread: 1, channel: 'none', outcome: 'skipped', skipReason: 'wake-not-opted-in' });
      store.medusaDeliveries.record({ sessionId: ended.id, messageKey: 'e1', unread: 2, channel: 'none', outcome: 'skipped', skipReason: 'wrap-running' });
      store.sessions.kill(ended.id, 'test: ended with mail deferred');
    });

    /**
     * The item for one session in a list.
     * @param {object[]} list - A list from the response
     * @param {object} session - The session
     * @returns {object|undefined}
     */
    const of = (list, session) => list.find((r) => String(r.sessionId) === String(session.id));

    it('a live session held by a busy pane is actionable while the monitor is running: it retries by itself', async () => {
      const { data } = await withMonitorRunning(() => get('/api/medusa/deliveries'));
      const item = of(data.undelivered, waiting);
      assert.deepEqual([item.class, item.live, item.reason, item.nextAction], ['actionable', true, 'pane-turn-in-flight', 'wait']);
      assert.ok(of(data.actionable, waiting));
      assert.equal(typeof item.ageMs, 'number');
      assert.equal(item.since, item.createdAt);
      assert.match(item.nextActionMeaning, /retries by itself/);
    });

    it('a live session that never opted in is configuration: someone has to act', async () => {
      const { data } = await get('/api/medusa/deliveries');
      const item = of(data.undelivered, optedOut);
      assert.deepEqual([item.class, item.live, item.nextAction], ['configuration', true, 'enable-wake']);
      assert.ok(of(data.configuration, optedOut));
      assert.equal(of(data.actionable, optedOut), undefined);
    });

    it('a session that ended with mail deferred is historical, whatever held it at the end', async () => {
      const { data } = await get('/api/medusa/deliveries');
      const item = of(data.undelivered, ended);
      assert.deepEqual([item.class, item.live, item.reason, item.nextAction, item.lastAssessedAt], ['historical', false, 'wrap-running', 'resend', null]);
      assert.ok(of(data.historical, ended));
    });

    it('a row whose session id the store has never held is historical too', async () => {
      const { data } = await get('/api/medusa/deliveries');
      const item = data.undelivered.find((r) => String(r.sessionId) === '7201');
      assert.deepEqual([item.class, item.live], ['historical', false]);
    });

    it('a stopped Master with mail deferred is configuration, to be started, and never historical', async () => {
      const masterKey = require('../lib/master').MASTER_MEDUSA_KEY;
      store.medusaDeliveries.record({ sessionId: masterKey, messageKey: 'mm1', unread: 1, channel: 'none', outcome: 'skipped', skipReason: 'pane-turn-in-flight' });
      const saved = { ...wake._internal };
      try {
        // The monitor's last tick found no Master running.
        wake._internal.listLiveAll = () => [];
        wake._internal.masterWakeRecord = () => null;
        wake._internal.tick();
        assert.equal(wake.masterIsLive(), false);
        const { data } = await get('/api/medusa/deliveries');
        const item = data.undelivered.find((r) => String(r.sessionId) === masterKey);
        assert.deepEqual([item.class, item.live, item.nextAction], ['configuration', false, 'start-recipient']);
        assert.ok(data.configuration.includes(data.configuration.find((r) => String(r.sessionId) === masterKey)));
        assert.equal(data.historical.find((r) => String(r.sessionId) === masterKey), undefined);
      } finally {
        Object.assign(wake._internal, saved);
        wake.stop();
        restoreMonitor();
      }
    });

    it('a Master the monitor has not ticked over is liveness-unknown: configuration, to be investigated, never historical', async () => {
      const masterKey = require('../lib/master').MASTER_MEDUSA_KEY;
      // A stopped monitor has asked nothing about the Master.
      wake.stop();
      let data;
      try {
        assert.equal(wake.masterIsLive(), null);
        ({ data } = await get('/api/medusa/deliveries'));
      } finally {
        restoreMonitor();
      }
      const item = data.undelivered.find((r) => String(r.sessionId) === masterKey);
      assert.ok(item, 'the Master\'s row is listed');
      assert.deepEqual([item.class, item.live, item.nextAction], ['configuration', null, 'investigate']);
      assert.ok(data.configuration.includes(data.configuration.find((r) => String(r.sessionId) === masterKey)));
      assert.equal(data.historical.find((r) => String(r.sessionId) === masterKey), undefined);
      assert.equal(data.actionable.find((r) => String(r.sessionId) === masterKey), undefined);
    });

    it('with the monitor not running, no row is actionable or promises a retry, and nothing else about the list changes', async () => {
      const disposition = require('../lib/medusa-delivery-disposition');
      // Retryable reasons, an undeclared one, and the rows the suite already holds.
      const mk = (tag) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-disposition-${tag}-`));
        const proj = store.projects.create({ name: `disposition-${tag}`, path: dir, engine: 'claude' });
        return store.sessions.start({ projectId: proj.id, engineId: 'claude', tmuxSession: `fake-disposition-${tag}` });
      };
      const cases = { 'wrap-running': mk('stopped-wrap'), 'listener-connecting': mk('stopped-listener'), 'engine-thread-unknown': mk('stopped-engine'), 'brand-new-gate': mk('stopped-unknown') };
      for (const [skipReason, session] of Object.entries(cases)) {
        store.medusaDeliveries.record({ sessionId: session.id, messageKey: `s-${session.id}`, unread: 1, channel: 'none', outcome: 'skipped', skipReason });
      }
      const ledger = JSON.stringify(store.medusaDeliveries.sessionsWithUndeliveredMail());

      const running = (await withMonitorRunning(() => get('/api/medusa/deliveries'))).data;
      wake.stop();
      let stopped;
      try {
        assert.equal(wake.isRunning(), false);
        stopped = (await get('/api/medusa/deliveries')).data;
      } finally {
        restoreMonitor();
      }

      // Running: the retryable ones are actionable, the undeclared one is not.
      for (const code of ['wrap-running', 'listener-connecting', 'engine-thread-unknown']) {
        assert.equal(of(running.undelivered, cases[code]).class, 'actionable', code);
      }
      assert.deepEqual([of(running.undelivered, cases['brand-new-gate']).class, of(running.undelivered, cases['brand-new-gate']).nextAction], ['configuration', 'investigate']);
      assert.ok(running.summary.unknownReasons.includes('brand-new-gate'));

      // Stopped: nothing is actionable, and nothing says the monitor retries.
      assert.deepEqual(stopped.actionable, []);
      assert.equal(stopped.summary.actionable, 0);
      for (const item of stopped.undelivered) {
        assert.notEqual(item.class, 'actionable', String(item.sessionId));
        assert.doesNotMatch(item.nextActionMeaning, /retries by itself/, String(item.sessionId));
      }
      for (const session of [...Object.values(cases), waiting]) {
        const item = of(stopped.undelivered, session);
        assert.deepEqual([item.class, item.nextAction, item.nextActionMeaning], ['configuration', 'investigate', disposition.NEXT_ACTIONS.investigate]);
      }

      // What was not actionable is classed exactly as it was.
      assert.deepEqual([of(stopped.undelivered, optedOut).class, of(stopped.undelivered, optedOut).nextAction], ['configuration', 'enable-wake']);
      assert.deepEqual([of(stopped.undelivered, ended).class, of(stopped.undelivered, ended).nextAction], ['historical', 'resend']);
      assert.deepEqual(stopped.historical.map((r) => String(r.sessionId)), running.historical.map((r) => String(r.sessionId)));

      // Membership, order and every legacy field are as they were.
      assert.deepEqual(stopped.undelivered.map((r) => String(r.sessionId)), running.undelivered.map((r) => String(r.sessionId)));
      const stored = store.medusaDeliveries.sessionsWithUndeliveredMail();
      for (const [i, raw] of stored.entries()) {
        for (const key of Object.keys(raw)) assert.deepEqual(stopped.undelivered[i][key], raw[key], `${key} of row ${i}`);
      }

      // The partitions still add up, and nothing was written.
      assert.equal(stopped.actionable.length + stopped.configuration.length + stopped.historical.length, stopped.undelivered.length);
      assert.equal(stopped.summary.total, stopped.undelivered.length);
      assert.equal(JSON.stringify(store.medusaDeliveries.sessionsWithUndeliveredMail()), ledger);
    });

    it('undelivered is still the whole list in its old order, and every old field is still there', async () => {
      const { data } = await get('/api/medusa/deliveries');
      const stored = store.medusaDeliveries.sessionsWithUndeliveredMail();
      assert.deepEqual(data.undelivered.map((r) => String(r.sessionId)), stored.map((r) => String(r.sessionId)));
      for (const [i, raw] of stored.entries()) {
        for (const key of Object.keys(raw)) assert.deepEqual(data.undelivered[i][key], raw[key], `${key} of row ${i}`);
      }
    });

    it('the three partitions are the same items and add up to undelivered', async () => {
      const { data } = await get('/api/medusa/deliveries');
      const parts = [...data.actionable, ...data.configuration, ...data.historical];
      assert.equal(parts.length, data.undelivered.length);
      assert.deepEqual(parts.map((r) => String(r.sessionId)).sort(), data.undelivered.map((r) => String(r.sessionId)).sort());
      assert.deepEqual(
        [data.summary.total, data.summary.actionable, data.summary.configuration, data.summary.historical],
        [data.undelivered.length, data.actionable.length, data.configuration.length, data.historical.length]
      );
      for (const r of data.actionable) assert.equal(r.class, 'actionable');
      for (const r of data.historical) assert.equal(r.live, false);
    });

    it('reading the list writes nothing', async () => {
      const before = JSON.stringify(store.medusaDeliveries.sessionsWithUndeliveredMail());
      const history = JSON.stringify(store.medusaDeliveries.listForSession(waiting.id));
      await get('/api/medusa/deliveries');
      await get('/api/medusa/deliveries');
      assert.equal(JSON.stringify(store.medusaDeliveries.sessionsWithUndeliveredMail()), before);
      assert.equal(JSON.stringify(store.medusaDeliveries.listForSession(waiting.id)), history);
    });

    it('the per-session history route is unchanged', async () => {
      const one = await get(`/api/medusa/deliveries?sessionId=${waiting.id}`);
      assert.deepEqual(Object.keys(one.data), ['deliveries']);
      assert.equal(one.data.deliveries[0].class, undefined);
    });
  });

  describe('bounded retention (#1331)', () => {
    it('prunes the active-session cap even when the caller passes a numeric sessionId (the TEXT bind bug)', () => {
      // session_id is TEXT; before the fix, an uncoerced JS number bound
      // against it never matched the session's own TEXT rows, so the cap
      // silently never fired for a caller that passed session.id raw.
      store.medusaDeliveries._setRetention({ perSession: 3 });
      try {
        const numericSessionId = 844001;
        for (let i = 0; i < 7; i++) {
          store.medusaDeliveries.record({ sessionId: numericSessionId, messageKey: `n${i}`, channel: 'none', outcome: 'skipped', skipReason: 'x' });
        }
        assert.equal(store.medusaDeliveries.listForSession(numericSessionId).length, 3, 'a JS number sessionId caps exactly like a string one');
      } finally {
        store.medusaDeliveries._setRetention({ perSession: 100 });
      }
    });

    it('never touches an active session, or the Master, under the ended-session or orphan sweep — even at a zero quota', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-retention-active-'));
      const proj = store.projects.create({ name: 'retention-active', path: dir, engine: 'claude' });
      const active = store.sessions.start({ projectId: proj.id, engineId: 'claude', tmuxSession: 'fake-retention-active' });
      store.medusaDeliveries._setRetention({ endedSessionsPerProject: 0, endedSessionRows: 0, unattachedEndedRows: 0 });
      try {
        for (let i = 0; i < 5; i++) {
          store.medusaDeliveries.record({ sessionId: active.id, projectId: proj.id, messageKey: `a${i}`, channel: 'none', outcome: 'skipped', skipReason: 'x' });
        }
        assert.equal(store.medusaDeliveries.listForSession(active.id).length, 5, 'an active session is exempt from every sweep, even a zero quota');
        store.medusaDeliveries.record({ sessionId: 'master', messageKey: 'retention-m1', channel: 'master-inject', outcome: 'nudged' });
        assert.equal(store.medusaDeliveries.listForSession('master').length >= 1, true, "'master' is exempt too");
      } finally {
        store.medusaDeliveries._setRetention({ endedSessionsPerProject: 20, endedSessionRows: 10, unattachedEndedRows: 200 });
      }
    });

    it('ranks a project\'s ended sessions newest-first: the top N trimmed to M rows each, the rest deleted outright', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-retention-ended-'));
      const proj = store.projects.create({ name: 'retention-ended', path: dir, engine: 'claude' });
      const ended = [];
      for (let i = 0; i < 4; i++) {
        const s = store.sessions.start({ projectId: proj.id, engineId: 'claude', tmuxSession: `fake-retention-ended-${i}` });
        // No projectId on these writes: the sweep this test exercises must
        // not run until the explicit prune() call below, so every session
        // ends with its full, unswept row count first.
        store.medusaDeliveries.record({ sessionId: s.id, messageKey: `${i}-1`, channel: 'none', outcome: 'skipped', skipReason: 'x' });
        store.medusaDeliveries.record({ sessionId: s.id, messageKey: `${i}-2`, channel: 'none', outcome: 'skipped', skipReason: 'x' });
        ended.push(s);
      }
      for (const s of ended) store.sessions.kill(s.id, 'test: retention ended-session sweep');

      store.medusaDeliveries._setRetention({ endedSessionsPerProject: 2, endedSessionRows: 1 });
      try {
        store.medusaDeliveries.prune({ projectId: proj.id });
        // All four sessions ended within the same instant, so the id DESC
        // tie-break ranks the most recently CREATED session first — the
        // same newest-first ordering `COALESCE(ended_at, started_at) DESC`
        // would give across distinct timestamps.
        assert.equal(store.medusaDeliveries.listForSession(ended[3].id).length, 1, 'rank 0 (newest) trimmed to the row quota, not deleted');
        assert.equal(store.medusaDeliveries.listForSession(ended[2].id).length, 1, 'rank 1 trimmed to the row quota, not deleted');
        assert.equal(store.medusaDeliveries.listForSession(ended[1].id).length, 0, 'rank 2 — beyond the session quota — fully deleted');
        assert.equal(store.medusaDeliveries.listForSession(ended[0].id).length, 0, 'rank 3 fully deleted');
      } finally {
        store.medusaDeliveries._setRetention({ endedSessionsPerProject: 20, endedSessionRows: 10, unattachedEndedRows: 200 });
      }
    });

    it('caps orphan rows (session_id matching no sessions row) globally, oldest dropped first', () => {
      store.medusaDeliveries._setRetention({ unattachedEndedRows: 3 });
      try {
        const ids = [];
        for (let i = 0; i < 6; i++) {
          const sid = `orphan-${900000 + i}`;
          store.medusaDeliveries.record({ sessionId: sid, messageKey: `o${i}`, channel: 'none', outcome: 'skipped', skipReason: 'x' });
          ids.push(sid);
        }
        const survivors = ids.filter((sid) => store.medusaDeliveries.listForSession(sid).length > 0);
        assert.deepEqual(survivors, ids.slice(3), 'only the newest 3 rows survive the global orphan cap');
      } finally {
        store.medusaDeliveries._setRetention({ unattachedEndedRows: 200 });
      }
    });

    it('_setRetention rejects a negative quota instead of turning it into an unbounded SQLite LIMIT', () => {
      // SQLite treats a negative LIMIT as "no limit" (LIMIT -1 means
      // unlimited), so an accepted negative override would silently defeat
      // the exact cap this chunk exists to add.
      store.medusaDeliveries._setRetention({ perSession: 5, endedSessionsPerProject: 5, endedSessionRows: 5, unattachedEndedRows: 5 });
      try {
        store.medusaDeliveries._setRetention({ perSession: -1 });
        store.medusaDeliveries._setRetention({ endedSessionsPerProject: -1 });
        store.medusaDeliveries._setRetention({ endedSessionRows: -1 });
        store.medusaDeliveries._setRetention({ unattachedEndedRows: -1 });
        const numericSessionId = 844002;
        for (let i = 0; i < 7; i++) {
          store.medusaDeliveries.record({ sessionId: numericSessionId, messageKey: `neg${i}`, channel: 'none', outcome: 'skipped', skipReason: 'x' });
        }
        assert.equal(store.medusaDeliveries.listForSession(numericSessionId).length, 5, 'a rejected negative perSession leaves the prior valid quota (5) in effect, not unlimited');
      } finally {
        store.medusaDeliveries._setRetention({ perSession: 100, endedSessionsPerProject: 20, endedSessionRows: 10, unattachedEndedRows: 200 });
      }
    });

    it('prune() with no projectId runs only the orphan trim, leaving endedSessions at 0', () => {
      const result = store.medusaDeliveries.prune({});
      assert.deepEqual(result, { endedSessions: 0, unattached: result.unattached }, 'no projectId means no per-project sweep to run');
    });

    it('prune() rejects an unknown option key', () => {
      assert.throws(
        () => store.medusaDeliveries.prune({ projectId: 1, bogus: true }),
        /Unknown option "bogus"/
      );
    });
  });
});


describe('a rotated workspace id is re-resolved, not reported as a missing peer (#1023)', () => {
  const medusa = require('../lib/medusa');

  describe('_reresolveWorkspaceId', () => {
    it('matches a stale id to the live one by its durable slug', () => {
      const roster = [{ id: 'tilt-v2-83811af0' }, { id: 'tangleclaw-f37deb95' }];
      assert.deepEqual(
        medusa._reresolveWorkspaceId('tilt-v2-ad17fc67', roster),
        { ok: true, id: 'tilt-v2-83811af0' }
      );
    });

    it('does NOT confuse two projects that share a first hyphen segment', () => {
      // The failure mode of the "just target the name" advice: Medusa matches a
      // WS-only client by `id.split('-')[0]`, so `tilt-v2-…` and `tilt-claw-…`
      // both answer to "tilt". Matching on the WHOLE slug keeps them apart.
      const roster = [{ id: 'tilt-claw-ad082f36' }, { id: 'tilt-v2-83811af0' }];
      assert.deepEqual(
        medusa._reresolveWorkspaceId('tilt-v2-ad17fc67', roster),
        { ok: true, id: 'tilt-v2-83811af0' }
      );
    });

    it('refuses to guess between two live sessions of the same project', () => {
      const roster = [{ id: 'tilt-v2-83811af0' }, { id: 'tilt-v2-11112222' }];
      const out = medusa._reresolveWorkspaceId('tilt-v2-ad17fc67', roster);
      assert.equal(out.ok, false);
      assert.equal(out.candidates.length, 2);
      assert.match(out.reason, /share the name tilt-v2/);
    });

    it('reports an absent peer differently from a stale handle', () => {
      const out = medusa._reresolveWorkspaceId('gone-v1-ad17fc67', [{ id: 'tilt-v2-83811af0' }]);
      assert.equal(out.ok, false);
      assert.match(out.reason, /no live workspace is named gone-v1/);
      assert.deepEqual(out.candidates, []);
    });

    it('declines an id it did not mint rather than inventing a slug', () => {
      const out = medusa._reresolveWorkspaceId('some-external-handle', [{ id: 'tilt-v2-83811af0' }]);
      assert.equal(out.ok, false);
      assert.match(out.reason, /not a TangleClaw-minted id/);
    });
  });
});
