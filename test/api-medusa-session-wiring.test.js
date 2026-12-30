'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createServer } = require('../server');
const { operatorHeaders, bindProject } = require('./_shared-docs-callers');
const store = require('../lib/store');
const medusa = require('../lib/medusa');
const sessions = require('../lib/sessions');
const tmux = require('../lib/tmux');
const { FakeWS, _freeBridgePortPair, _refusingBridgeTransports, _acceptingBridgeTransports, _probeBridgeWith, installBridgeProbeReset } = require('./helpers/medusa-test-harness');

installBridgeProbeReset();


describe('API — Medusa Chunk 02 routes (toggle / messages / read)', () => {
  let server;
  let port;
  let tempDir;
  let project;
  let active;
  let pane;
  /** @returns {Record<string, string>} The headers the operator's dashboard sends (it owns the toggle) */
  const dashboard = () => operatorHeaders(server);

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-c02-'));
    store._setBasePath(tempDir);
    store.init();
    const projPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-c02-proj-'));
    project = store.projects.create({ name: 'switchboard', path: projPath, engine: 'claude' });
    // A real active-session row so getActive resolves (no tmux needed — the row
    // is all the routes read). It carries a launch binding, so the session's
    // own writes (marking mail read) can say which pane they come from.
    pane = bindProject(project);
    active = store.sessions.get(pane.sessionId);

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  });

  afterEach(() => {
    // Drop any listener a test started so the module singleton doesn't leak.
    medusa.stopSession(active.id);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * @param {string} urlPath - Path to request.
   * @param {string} method - HTTP method.
   * @param {object|null} [body] - JSON body to send.
   * @param {Record<string, string>} [callerHeaders] - Who is asking.
   * @returns {Promise<{status: number, data: object}>}
   */
  function req(urlPath, method, body, callerHeaders = {}) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const headers = {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...callerHeaders
      };
      const r = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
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
      if (payload) r.write(payload);
      r.end();
    });
  }

  /**
   * Pre-seed a driven-to-listening listener for the active session using a fake
   * socket, so route behavior is deterministic (no real Bridge connection).
   * @returns {FakeWS} The fake socket, already registered + listening.
   */
  function seedListener() {
    let fake;
    const { workspaceId } = medusa.startSession({
      projectPath: project.path, sessionId: active.id, name: project.name,
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    fake._open();
    fake._recv({ type: 'registered', workspaceId, connectionId: 'c1' });
    return fake;
  }

  it('shares Admin-PM wake evidence across status reads without a dashboard probe (#4457)', async (t) => {
    const wake = require('../lib/medusa-wake');
    const master = require('../lib/master');
    const block = { reason: 'unconfirmed', since: '2026-12-30T01:00:00.000Z',
      reasonSince: '2026-12-30T01:01:00.000Z', observedAt: '2026-12-30T01:01:30.000Z' };
    const saved = store.config.load();
    store.config.save({ ...saved, master: { ...saved.master, medusaEnabled: true, medusaWake: true } });
    t.after(() => store.config.save(saved));
    t.mock.method(wake, 'wakeBlockFor', (s) => s.isMaster ? block : null);
    let live = true;
    t.mock.method(wake, 'masterIsLive', () => live);
    const probe = t.mock.method(master, 'masterLiveness', () => ({ answered: true, live }));
    t.mock.method(medusa, 'getStatus', () => ({ state: 'listening', unread: 1 }));
    t.mock.method(medusa, 'getLoops', async () => []);
    t.mock.method(master, 'getMasterStatusAsync', async () => master.getMasterStatus({
      home: tempDir, tmuxLib: { probeSession: () => ({ answered: true, live }),
        sessionCreatedAt: () => ({ answered: true, createdAt: 100 }), capturePane: () => ({ lines: [] }) }
    }));
    const get = async (path) => (await req(path, 'GET', null, dashboard())).data;
    assert.deepEqual((await get('/api/server-info')).masterWakeBlock, block);
    assert.equal(probe.mock.callCount(), 0);
    assert.deepEqual((await get('/api/master/medusa/status')).wakeBlock, block);
    assert.deepEqual((await get('/api/master/status')).medusa.wakeBlock, block);
    live = null;
    assert.equal((await get('/api/server-info')).masterWakeBlock, null);
  });

  it('only projects a wake warning for the current project on a listening control (#4457)', async (t) => {
    const wake = require('../lib/medusa-wake');
    const saved = store.projectConfig.load(project.path);
    store.projectConfig.save(project.path, { ...saved, medusaEnabled: true, medusaWake: true });
    t.after(() => store.projectConfig.save(project.path, saved || {}));
    const block = { reason: 'busy', since: '2026-12-30T01:00:00.000Z',
      reasonSince: '2026-12-30T01:01:00.000Z', observedAt: '2026-12-30T01:01:30.000Z' };
    const read = t.mock.method(wake, 'wakeBlockFor', () => block);
    const status = () => req('/api/sessions/switchboard/medusa/status', 'GET', null, dashboard());
    assert.equal((await status()).data.wakeBlock, null);
    assert.equal(read.mock.callCount(), 0);
    seedListener();
    const result = await status();
    assert.equal(result.data.state, 'listening');
    assert.deepEqual(result.data.wakeBlock, block);
    assert.equal(read.mock.calls[0].arguments[0].id, active.id);
    // Historical fallback ids cannot qualify for the active-session field.
    const other = store.projects.create({ name: 'offline', path: tempDir, engine: 'claude' });
    const prior = await req('/api/sessions/' + other.name + '/medusa/status?sessionId=' + active.id, 'GET', null, dashboard());
    assert.equal(prior.status, 200);
    assert.equal(Object.hasOwn(prior.data, 'wakeBlock'), false);
    assert.equal(read.mock.callCount(), 1);
  });

  it('toggle returns 404 for an unknown project', async () => {
    const { status } = await req('/api/sessions/nope/medusa/toggle', 'POST', {}, dashboard());
    assert.equal(status, 404);
  });

  it('toggle returns 409 when the project has no active session', async () => {
    const solo = store.projects.create({
      name: 'no-session', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-c02-nosess-')),
      engine: 'claude'
    });
    assert.ok(solo);
    const { status, data } = await req('/api/sessions/no-session/medusa/toggle', 'POST', {}, dashboard());
    assert.equal(status, 409);
    assert.equal(data.code, 'NO_SESSION');
  });

  it('toggle {enabled:false} stops a running listener (→ off)', async () => {
    seedListener();
    assert.equal(medusa.getStatus(active.id).state, 'listening');
    const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', { enabled: false }, dashboard());
    assert.equal(status, 200);
    assert.deepEqual(data, {
      state: 'off', listeningSince: null, workspaceId: null, unread: 0, lastError: null, lastErrorCode: null,
      bridgeVersion: null, bridgeUpdaterStatus: null
    });
  });

  it('toggle {enabled:true} does NOT refuse when the Bridge is absent — it starts, and says why', async () => {
    // The operator decision (2026-09-08): a retrying listener registers by itself
    // once the Bridge appears, and a refused toggle starts nothing to retry. What
    // the preflight buys is the diagnosis at the moment of the click, not a veto.
    //
    // The verdict comes from transports that refuse at once, so it cannot hang
    // on a port another process in a parallel run was handed, or on a probe
    // deadline missed under load. The URL only gives the started listener
    // somewhere other than a real Bridge to dial.
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${await _freeBridgePortPair()}`);
    const restoreProbe = _probeBridgeWith(_refusingBridgeTransports());
    try {
      const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', { enabled: true }, dashboard());
      assert.equal(status, 200, 'the toggle must not refuse');
      assert.notEqual(data.state, 'off', 'the listener must still have started');
      assert.equal(data.bridge.healthy, false);
      assert.equal(data.bridge.code, 'BRIDGE_ABSENT');
      assert.ok(data.bridge.hint, 'and the operator is told what to do about it');
    } finally {
      restoreProbe();
      medusa._setBridgeHttpUrl();
      medusa.stopSession(active.id);
    }
  });

  it('toggle {enabled:true} takes its Bridge verdict from the probe the test supplies', async () => {
    // The case above is only as good as this: with transports that answer as a
    // healthy Bridge, the same toggle reports BRIDGE_OK. So its BRIDGE_ABSENT
    // came from the refusing transports, not from whatever the network did.
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${await _freeBridgePortPair()}`);
    const restoreProbe = _probeBridgeWith(_acceptingBridgeTransports());
    try {
      const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', { enabled: true }, dashboard());
      assert.equal(status, 200);
      assert.equal(data.bridge.healthy, true);
      assert.equal(data.bridge.code, 'BRIDGE_OK');
    } finally {
      restoreProbe();
      medusa._setBridgeHttpUrl();
      medusa.stopSession(active.id);
    }
  });

  it('toggle {enabled:false} reports no verdict at all rather than a null one', async () => {
    // A `bridge: null` would read as "we looked and found nothing" on a path that
    // never looked — the same class of false report as the rest of this car.
    seedListener();
    const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', { enabled: false }, dashboard());
    assert.equal(status, 200);
    assert.ok(!('bridge' in data), 'a toggle-off carries no preflight verdict');
  });

  it('toggle {enabled:true} is idempotent against an already-listening session', async () => {
    const fake = seedListener();
    const before = medusa.getStatus(active.id);
    const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', { enabled: true }, dashboard());
    assert.equal(status, 200);
    assert.equal(data.state, 'listening');
    assert.equal(data.workspaceId, before.workspaceId);
    // No second register frame — the existing socket was reused, not replaced.
    assert.equal(fake.sent.filter((f) => JSON.parse(f).type === 'register').length, 1);
  });

  it('toggle {enabled:true} surfaces WS_URL_REFUSED, not a generic off, on an explicit refused WS override (#2354)', async () => {
    // startSession() returns the refusal directly, but the route re-derives
    // its response from getStatus() right after (server.js) — this pins that
    // the SAME refusal survives that re-fetch rather than reading back a
    // bare, unexplained `off`.
    medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
    try {
      const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', { enabled: true }, dashboard());
      assert.equal(status, 200);
      assert.equal(data.state, 'off');
      assert.equal(data.lastErrorCode, 'WS_URL_REFUSED');
      assert.match(data.lastError, /MEDUSA_BRIDGE_WS_URL/);
      assert.match(data.lastError, /192\.168\.1\.50/, 'the rejected value itself is named');
      assert.match(data.lastError, /non-loopback/);
      // The health preflight the toggle also runs must agree, not report a
      // healthy default Bridge while no listener started.
      assert.equal(data.bridge.code, 'BRIDGE_WS_URL_REFUSED');
      assert.equal(data.bridge.healthy, false);
      assert.equal(medusa.activeListenerCount(), 0, 'no listener was created');
    } finally {
      medusa._setBridgeWsUrl();
    }
  });

  it('a later GET status poll still reports the refusal, not a bare off (#2354)', async () => {
    medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
    try {
      medusa.startSession({ projectPath: project.path, sessionId: active.id, name: project.name });
      const { status, data } = await req('/api/sessions/switchboard/medusa/status', 'GET');
      assert.equal(status, 200);
      assert.equal(data.state, 'off');
      assert.equal(data.lastErrorCode, 'WS_URL_REFUSED');
      assert.match(data.lastError, /MEDUSA_BRIDGE_WS_URL/);
      assert.match(data.lastError, /192\.168\.1\.50/, 'the rejected value itself is named');
    } finally {
      medusa._setBridgeWsUrl();
    }
  });

  it('an explicit toggle {enabled:false} clears a recorded refusal back to a clean off (#2354)', async () => {
    medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
    medusa.startSession({ projectPath: project.path, sessionId: active.id, name: project.name });
    assert.equal(medusa.getStatus(active.id).lastErrorCode, 'WS_URL_REFUSED');
    medusa._setBridgeWsUrl();
    const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', { enabled: false }, dashboard());
    assert.equal(status, 200);
    assert.deepEqual(data, {
      state: 'off', listeningSince: null, workspaceId: null, unread: 0, lastError: null, lastErrorCode: null,
      bridgeVersion: null, bridgeUpdaterStatus: null
    });
  });

  it('toggle with no body flips off→on (starts a listener)', async () => {
    assert.equal(medusa.getStatus(active.id).state, 'off');
    const { status, data } = await req('/api/sessions/switchboard/medusa/toggle', 'POST', null, dashboard());
    assert.equal(status, 200);
    // Real socket path (no Bridge up in tests) → connecting, honest and non-off.
    assert.notEqual(data.state, 'off');
    assert.match(data.workspaceId, /^switchboard-[0-9a-f]{8}$/);
  });

  it('messages returns the inbox; read clears the unread badge', async () => {
    const fake = seedListener();
    fake._recv({ type: 'new_message', messageId: 'm1', message: { id: 'm1', from: 'peer-a', message: 'ping' } });
    fake._recv({ type: 'new_message', messageId: 'm2', message: { id: 'm2', from: 'peer-b', message: 'pong' } });

    const msgs = await req('/api/sessions/switchboard/medusa/messages', 'GET');
    assert.equal(msgs.status, 200);
    assert.equal(msgs.data.messages.length, 2);
    assert.equal(msgs.data.messages[0].message, 'ping');
    // GET is a pure read — unread is untouched.
    assert.equal(medusa.getStatus(active.id).unread, 2);

    // No `ids` in the body is a BADGE CLEAR: the counter resets and nothing is
    // discarded — not from the inbox, and not from the Hub's durable queue.
    const read = await req('/api/sessions/switchboard/medusa/read', 'POST', {}, pane.headers);
    assert.equal(read.status, 200);
    assert.equal(read.data.unread, 0);
    const after = await req('/api/sessions/switchboard/medusa/messages', 'GET');
    assert.equal(after.data.messages.length, 2);
  });

  it('read with ids reports those messages handled — they leave the inbox', async () => {
    const fake = seedListener();
    fake._recv({ type: 'new_message', messageId: 'm1', message: { id: 'm1', from: 'peer-a', message: 'ping' } });
    fake._recv({ type: 'new_message', messageId: 'm2', message: { id: 'm2', from: 'peer-b', message: 'pong' } });

    const read = await req('/api/sessions/switchboard/medusa/read', 'POST', { ids: ['m1'] }, pane.headers);
    assert.equal(read.status, 200);

    const after = await req('/api/sessions/switchboard/medusa/messages', 'GET');
    assert.deepEqual(after.data.messages.map((m) => m.id), ['m2'],
      'only the handled message may leave the inbox');
  });

  it('messages returns an empty inbox when no listener is running', async () => {
    const { status, data } = await req('/api/sessions/switchboard/medusa/messages', 'GET');
    assert.equal(status, 200);
    assert.deepEqual(data, { messages: [] });
  });

  it('read is a safe no-op when no listener is running', async () => {
    const { status, data } = await req('/api/sessions/switchboard/medusa/read', 'POST', {}, pane.headers);
    assert.equal(status, 200);
    assert.equal(data.state, 'off');
  });
});


describe('lib/sessions — _maybeAutoStartMedusa (per-project auto-enable)', () => {
  let tempDir;
  const sid = 'autostart-sess';

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-autostart-'));
  });

  afterEach(() => {
    medusa.stopSession(sid);
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('does NOT start a listener when medusaEnabled is absent/false', () => {
    // No project.json medusaEnabled key → default off.
    sessions._maybeAutoStartMedusa({ path: tempDir, name: 'AutoOff' }, { id: sid });
    assert.equal(medusa.getStatus(sid).state, 'off');
  });

  it('starts a listener when medusaEnabled is true', () => {
    store.projectConfig.save(tempDir, { medusaEnabled: true });
    sessions._maybeAutoStartMedusa({ path: tempDir, name: 'AutoOn' }, { id: sid });
    // Real socket path (no Bridge in tests) → honest non-off state, listener present.
    assert.notEqual(medusa.getStatus(sid).state, 'off');
    assert.match(medusa.getStatus(sid).workspaceId, /^autoon-[0-9a-f]{8}$/);
  });

  it('never throws even if start fails (launch must not be bricked)', () => {
    // A bogus project path still must not throw out of the helper.
    assert.doesNotThrow(() => sessions._maybeAutoStartMedusa({ path: '/no/such/dir', name: 'Bad' }, { id: 'x' }));
    medusa.stopSession('x');
  });

  it('_teardownMedusa stops a session listener + forgets its id (MED-2K9P Chunk 04)', () => {
    const project = { path: tempDir, name: 'Teardown' };
    const session = { id: 'teardown-sess' };
    const a = medusa.startSession({ projectPath: project.path, sessionId: session.id, name: project.name, wsFactory: (u) => new FakeWS(u) });
    assert.notEqual(medusa.getStatus(session.id).state, 'off');
    sessions._teardownMedusa(project, session);
    assert.equal(medusa.getStatus(session.id).state, 'off');
    // Id forgotten → a fresh start after teardown mints a new id.
    const b = medusa.startSession({ projectPath: project.path, sessionId: session.id, name: project.name, wsFactory: (u) => new FakeWS(u) });
    medusa.stopSession(session.id);
    assert.notEqual(b.workspaceId, a.workspaceId);
  });

  it('_teardownMedusa is a safe no-op when project or session is missing', () => {
    assert.doesNotThrow(() => sessions._teardownMedusa(null, { id: 'x' }));
    assert.doesNotThrow(() => sessions._teardownMedusa({ path: tempDir }, null));
  });
});


describe('lib/sessions — resyncMedusaListeners (TC#550, MED-2K9P v2 T4)', () => {
  let tempDir;
  let onProj;
  let offProj;
  let onActive;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-resync-'));
    store._setBasePath(tempDir);
    store.init();
    const onPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-resync-on-'));
    const offPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-resync-off-'));
    onProj = store.projects.create({ name: 'resync-on', path: onPath, engine: 'claude' });
    offProj = store.projects.create({ name: 'resync-off', path: offPath, engine: 'claude' });
    store.projectConfig.save(onPath, { medusaEnabled: true });
    store.projectConfig.save(offPath, { medusaEnabled: false });
    onActive = store.sessions.start({ projectId: onProj.id, engineId: 'claude', tmuxSession: 'fake-resync-on' });
    store.sessions.start({ projectId: offProj.id, engineId: 'claude', tmuxSession: 'fake-resync-off' });
  });

  // These sessions carry FAKE tmux names, so real liveness is unknowable. The
  // resync gates on `probeSession` (#836), which without a stub answers "not
  // live" for every fixture and skips the whole sweep — so the default here is
  // an explicitly LIVE probe, and the tests that exercise the other two
  // outcomes override it.
  const realProbe = tmux.probeSession;
  // A Set, and never drained: these projects stay in the store for the rest of
  // the describe, so EVERY later sweep starts listeners for them again, not just
  // the test that minted them. Draining after the first close left those later
  // sockets open and the file hung instead of failing.
  /** @type {Set<string|number>} */
  const extraSessions = new Set();
  /** @type {Set<string>} Project dirs minted by `ownSession`, opted out after each test. */
  const extraPaths = new Set();
  beforeEach(() => {
    tmux.probeSession = () => ({ live: true, answered: true, cause: null });
  });

  afterEach(() => {
    tmux.probeSession = realProbe;
    medusa.stopSession(onActive.id);
    for (const id of extraSessions) medusa.stopSession(id);
    for (const dir of extraPaths) store.projectConfig.save(dir, { medusaEnabled: false });
  });

  after(() => {
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * A dedicated opted-in project + live session row, so a test that REAPS its
   * session cannot pull the fixture out from under the tests after it.
   * @param {string} tag - Unique suffix.
   * @returns {{session: object}}
   */
  function ownSession(tag) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-resync-${tag}-`));
    const proj = store.projects.create({ name: `resync-${tag}`, path: dir, engine: 'claude' });
    store.projectConfig.save(dir, { medusaEnabled: true });
    // Opted back OUT after this test, so the sweep in every LATER test skips it
    // before the probe. These projects live in the shared store for the rest of
    // the describe, and leaving them opted in changed what the pre-existing
    // tests were counting.
    extraPaths.add(dir);
    const session = store.sessions.start({ projectId: proj.id, engineId: 'claude', tmuxSession: `fake-${tag}` });
    // The sweep under test starts a listener for EVERY opted-in live session,
    // including this one, and a listener with no wsFactory opens a real socket.
    // Unclosed, those keep the runner's event loop alive and the file hangs
    // rather than failing — so every session this helper mints is closed below.
    extraSessions.add(session.id);
    return { session };
  }

  it('reaps a session whose tmux is confirmed dead instead of resurrecting its listener (#836)', () => {
    // The boot-resurrection half of #836: a DB row saying `active` survives a
    // crash, so re-registering from it put phantom workspaces back on the
    // roster reporting `connected: true` — peers then addressed sessions that
    // were gone and their messages queued into nothing.
    const { session } = ownSession('dead');
    // Only THIS pane is dead. A blanket stub would reap every opted-in fixture
    // in the shared store, and the tests after it would then be measuring the
    // wreckage rather than the sweep.
    tmux.probeSession = (name) => (name === 'fake-dead'
      ? { live: false, answered: true, cause: null }
      : { live: true, answered: true, cause: null });

    sessions.resyncMedusaListeners();

    // Asserted about THIS session, not about the sweep's total: other fixtures
    // in the shared store are legitimately live and legitimately resync, so a
    // count would be measuring them rather than the reaping.
    assert.equal(medusa.getStatus(session.id).state, 'off', 'the dead session must not get a listener');
    assert.equal(store.sessions.get(session.id).status, 'crashed', 'and the dead row is reaped, not left active');
  });

  it('refuses to resurrect when tmux does not answer — an unverified session is not put on the bus', () => {
    // Three-valued, like every other tmux read here. A listener claiming
    // `connected` for a session nobody could verify is the exact lie #836 is
    // about; an honest absence costs one toggle, a phantom costs the peer that
    // trusted it. The session row is deliberately NOT marked crashed.
    const { session } = ownSession('unknown');
    tmux.probeSession = (name) => (name === 'fake-unknown'
      ? { live: false, answered: false, cause: 'read-timed-out' }
      : { live: true, answered: true, cause: null });

    sessions.resyncMedusaListeners();

    assert.equal(medusa.getStatus(session.id).state, 'off', 'an unverified session must not be put on the bus');
    assert.equal(store.sessions.get(session.id).status, 'active', 'unknown is not death — the row stands');
  });

  it('binds TCC recovery to the active DB launch, project, and Medusa workspace identity', () => {
    const tag = 'identity-bound';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-resync-${tag}-`));
    const proj = store.projects.create({ name: `resync-${tag}`, path: dir, engine: 'claude' });
    store.projectConfig.save(dir, { medusaEnabled: true });
    extraPaths.add(dir);
    const session = store.sessions.start({
      projectId: proj.id,
      engineId: 'claude',
      tmuxSession: `fake-${tag}`,
      launchSequence: {
        launchId: 'launch-identity-bound',
        pageBudget: 1,
        applicability: 'not-applicable',
        notApplicableReason: 'test fixture',
        preflight: {},
        sourceManifest: {},
        steps: []
      }
    });
    extraSessions.add(session.id);
    const workspaceId = require('../lib/medusa-registry')
      .ensureWorkspaceId(dir, session.id, proj.name, 'workspace-identity-bound');
    let recoveryOptions = null;
    tmux.probeSession = (name, options) => {
      if (name === `fake-${tag}`) recoveryOptions = options;
      return { live: true, answered: true, cause: null };
    };

    sessions.resyncMedusaListeners();

    assert.deepEqual(recoveryOptions, {
      recoverTcc: true,
      expectedIdentity: {
        launchId: 'launch-identity-bound',
        projectId: String(proj.id),
        workspaceId
      }
    });
  });

  it('re-starts listeners ONLY for live sessions whose project opted in (same predicate as launch)', () => {
    // Simulate the post-restart state: sessions live in the DB, no listeners.
    assert.equal(medusa.getStatus(onActive.id).state, 'off');
    const { resynced } = sessions.resyncMedusaListeners();
    assert.equal(resynced, 1);
    assert.notEqual(medusa.getStatus(onActive.id).state, 'off');
  });

  it('reuses the persisted workspace id — identity is stable across the restart', () => {
    const first = medusa.startSession({
      projectPath: onProj.path, sessionId: onActive.id, name: onProj.name, wsFactory: (u) => new FakeWS(u)
    });
    medusa.stopSession(onActive.id); // the "restart" drops the in-memory listener…
    sessions.resyncMedusaListeners(); // …and boot re-sync brings it back
    assert.equal(medusa.getStatus(onActive.id).workspaceId, first.workspaceId);
  });

  it('is idempotent against an already-running listener (startSession per-session idempotency)', () => {
    sessions.resyncMedusaListeners();
    const ws = medusa.getStatus(onActive.id).workspaceId;
    const { resynced } = sessions.resyncMedusaListeners();
    assert.equal(resynced, 1); // counted, but startSession did not double-start
    assert.equal(medusa.getStatus(onActive.id).workspaceId, ws);
  });

  it('a broken project record never blocks the sweep (non-throwing per project)', () => {
    const badPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-resync-bad-'));
    const bad = store.projects.create({ name: 'resync-bad', path: badPath, engine: 'claude' });
    store.projectConfig.save(badPath, { medusaEnabled: true });
    store.sessions.start({ projectId: bad.id, engineId: 'claude', tmuxSession: 'fake-resync-bad' });
    fs.rmSync(badPath, { recursive: true, force: true }); // config load will fail
    let result;
    assert.doesNotThrow(() => { result = sessions.resyncMedusaListeners(); });
    // The healthy opt-in project still re-synced despite the broken one.
    assert.ok(result.resynced >= 1);
    assert.notEqual(medusa.getStatus(onActive.id).state, 'off');
  });

  it('server boot actually calls the re-sync (source pin — a regression here re-opens TC#550)', () => {
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    // Ordered by position rather than by a character budget between the two
    // calls. The contract is that boot re-syncs, after the wake monitor starts;
    // a budget also asserts that nothing is ever added between them, which is
    // not the contract and went red the first time a monitor was (Train 21).
    const wakeAt = serverSrc.indexOf('medusaWake.start();');
    const resyncAt = serverSrc.indexOf('sessions.resyncMedusaListeners()');
    assert.ok(wakeAt > -1, 'boot starts the wake monitor');
    assert.ok(resyncAt > -1, 'boot re-syncs the Medusa listeners');
    assert.ok(resyncAt > wakeAt, 'and re-syncs after the wake monitor is armed');
  });
});


describe('Medusa teardown is wired into EVERY session-end path (MED-2K9P Chunk 04)', () => {
  // The behavioral stop-and-forget is covered above; these source-probes pin that
  // every terminal transition actually calls teardown, so a new end path can't
  // silently strand a live listener (a ghost roster peer) — Critic Chunk 04.
  const sessionsSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sessions.js'), 'utf8');
  // The tunnel-kill route lives with the OpenClaw route family, not in server.js.
  const openclawRoutesSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'openclaw.js'), 'utf8');

  /**
   * Slice a named function body out of a source string.
   * @param {string} src - The source.
   * @param {string} name - Function name.
   * @returns {string} The body slice.
   */
  function fnBody(src, name) {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `function ${name} not found`);
    const next = src.indexOf('\nfunction ', start + 1);
    return src.slice(start, next === -1 ? undefined : next);
  }

  for (const fn of ['killSession', '_completePipelineWrap', 'completeWrap', 'finishFinalization']) {
    it(`${fn} tears down Medusa`, () => {
      assert.match(fnBody(sessionsSrc, fn), /_teardownMedusa\(/, `${fn} must call _teardownMedusa`);
    });
  }

  it('governed finalization reaches its teardown on every path that records the end', () => {
    assert.match(fnBody(sessionsSrc, 'finalizeSession'), /finishFinalization\(/,
      'finalizeSession must hand the finalized session to finishFinalization');
  });

  // The three `markCrashed` sites end a session just as finally as a wrap or a
  // kill does, and they are anchored individually rather than by the function
  // that contains them: two of them live inside functions far larger than the
  // branch, so a `fnBody` match would pass on a teardown that belongs to some
  // other path in the same function.
  for (const [label, marker] of [
    ['the launch-time stale-active cleanup', "Cleaned up stale active session before launch"],
    ['the status read that observes a dead pane', "Active session tmux died"],
    ['the boot-time listener re-sync reaper', "Reaped a dead session instead of re-syncing its Medusa listener"]
  ]) {
    it(`${label} tears down the crashed session`, () => {
      const at = sessionsSrc.indexOf(marker);
      assert.ok(at >= 0, `marker not found: ${marker}`);
      // Look back from the log line to the markCrashed that precedes it: the
      // teardown must sit between the two.
      const from = sessionsSrc.lastIndexOf('markCrashed(', at);
      assert.ok(from >= 0, `no markCrashed precedes: ${marker}`);
      assert.match(sessionsSrc.slice(from, at), /_teardownMedusa\(/,
        `${label} must call _teardownMedusa`);
    });
  }

  it('the tunnel-kill path (lib/routes/openclaw.js) forgets the killed webui session', () => {
    assert.match(openclawRoutesSrc, /Tunnel killed from connection panel'[\s\S]{0,200}\);[\s\S]{0,200}medusa\.forgetSession\(/);
  });
});
