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
const { baseDir } = require('../lib/tangleclaw-home');
const { FakeWS, makeFakeBridge, installBridgeProbeReset } = require('./helpers/medusa-test-harness');

installBridgeProbeReset();


describe('API — Medusa Chunk 03 routes (send / roster)', () => {
  let bridge;
  let server;
  let port;
  let tempDir;
  let project;
  let active;
  let workspaceId;
  let pane;
  /** @returns {Record<string, string>} The headers the operator's dashboard sends (the loop controls, the command bar, the wrap drawer) */
  const dashboard = () => operatorHeaders(server);

  before(async () => {
    bridge = makeFakeBridge();
    await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${bridge.server.address().port}`);

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-c03-api-'));
    store._setBasePath(tempDir);
    store.init();
    const projPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-c03-proj-'));
    project = store.projects.create({ name: 'sender', path: projPath, engine: 'claude' });
    // The session carries a launch binding, so its own sends and reads can say
    // which pane they come from.
    pane = bindProject(project);
    active = store.sessions.get(pane.sessionId);

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  });

  beforeEach(() => {
    let fake;
    const status = medusa.startSession({
      projectPath: project.path, sessionId: active.id, name: project.name,
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    workspaceId = status.workspaceId;
    fake._open();
    fake._recv({ type: 'registered', workspaceId, connectionId: 'c1' });
    bridge.received.length = 0;
    // Fresh Bridge loop store per test — stale TC-tracked ids 404-drop on the
    // next read (the untrack-on-404 path), so loop assertions stay isolated.
    bridge.loops.length = 0;
    bridge.loopStore.clear();
  });

  afterEach(() => {
    medusa.stopSession(active.id);
  });

  after(async () => {
    medusa._setBridgeHttpUrl();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => bridge.server.close(resolve));
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * @param {string} urlPath - Path to request.
   * @param {string} method - HTTP method.
   * @param {object|Buffer|null} [body] - JSON object, exact payload bytes, or null for no body.
   * @param {Record<string, string>} [callerHeaders] - Who is asking.
   * @returns {Promise<{status: number, data: object}>}
   */
  function req(urlPath, method, body, callerHeaders = {}) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.isBuffer(body) ? body : body && JSON.stringify(body);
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

  let mate;
  let fleets = 0;
  /**
   * Put the sender in a project group with a project that owns the fake
   * Bridge's 'live-ws' and 'offline-ws' (#3077). 'stranger-ws' stays
   * unmapped, so it is outside a grouped sender's fleet.
   * @returns {function(): void} Undo: both projects leave the group.
   */
  function joinFleet() {
    // Leaving a group keeps its projects' registries. Give each workspace
    // one owner so project sort order cannot change which fleet it belongs to.
    if (!mate) {
      mate = store.projects.create({
        name: 'fleetmate-c03', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-c03-mate-')), engine: 'claude'
      });
      ['live-ws', 'offline-ws'].forEach((id, i) => {
        require('../lib/medusa-registry').ensureWorkspaceId(mate.path, `mate-${i}`, 'Mate', id);
      });
    }
    const group = store.projectGroups.create({ name: `c03-fleet-${++fleets}` });
    store.projectGroups.addMember(group.id, project.id);
    store.projectGroups.addMember(group.id, mate.id);
    return () => {
      store.projectGroups.removeMember(group.id, project.id);
      store.projectGroups.removeMember(group.id, mate.id);
    };
  }

  it('send returns 404 for an unknown project', async () => {
    const { status } = await req('/api/sessions/nope/medusa/send', 'POST', { to: 'live-ws', message: 'hi' }, pane.headers);
    assert.equal(status, 404);
  });

  it('send returns 409 when the project has no active session', async () => {
    store.projects.create({
      name: 'no-session-c03', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-c03-nosess-')),
      engine: 'claude'
    });
    const { status, data } = await req('/api/sessions/no-session-c03/medusa/send', 'POST', { to: 'live-ws', message: 'hi' }, pane.headers);
    assert.equal(status, 409);
    assert.equal(data.code, 'NO_SESSION');
  });

  it('send delivers to a live target → 200 received', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: 'hello' }, pane.headers);
    assert.equal(status, 200);
    assert.equal(data.status, 'received');
    assert.equal(bridge.received[0].from, workspaceId);
  });

  it('a caller-supplied `from` never reaches the Bridge — TC owns that field (#1108 review)', async () => {
    // The Bridge copies whatever `from` its caller sends, so nothing downstream
    // authenticates this field. What makes it trustworthy is that TC refuses to
    // accept one: the route reads `to` and `message` only, and `sendMessage`
    // fills `from` from the sending listener's own workspace id. Two consumers
    // now key a decision on it — the shared-doc coalescing check and the
    // system-broadcast drain, both of which treat `from: 'system'` as proof that
    // no peer is waiting — so a session able to label itself `system` could
    // suppress another reader's notices or get its own message drained away.
    const { status } = await req('/api/sessions/sender/medusa/send', 'POST', {
      to: 'live-ws', message: 'hello', from: 'system'
    }, pane.headers);
    assert.equal(status, 200);
    assert.equal(bridge.received[0].from, workspaceId,
      'a sender that can name itself `system` can silence a reader or expire its own mail');
    assert.notEqual(bridge.received[0].from, 'system');
  });

  it('a project in managed context rotation sends and acknowledges nothing until a replacement is bound (#2032)', async () => {
    const now = new Date().toISOString();
    store.coordinatorRotations.insert({
      rotationId: 'rot_send_fence', attemptKey: 'send-fence-0001', projectId: project.id, sessionId: active.id,
      launchId: 'l', engineId: 'codex', channelId: 1, sequenceId: 1, generation: 1, priorThreadId: 't',
      checkpointSchema: 1, checkpointDigest: 'd'.repeat(64), checkpoint: {}, inboxIds: [],
      roleId: 'role_x', authorityVersion: 1, checkout: {}, now
    });
    try {
      const fenced = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: 'go build #9' }, pane.headers);
      assert.equal(fenced.status, 409);
      assert.equal(fenced.data.code, 'COORDINATOR_FENCED');
      assert.equal(bridge.received.length, 0, 'nothing reached the Bridge');
      const reply = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: 'yes', inReplyTo: 'msg-1' }, pane.headers);
      assert.equal(reply.data.code, 'COORDINATOR_FENCED', 'before a replacement is bound, even a reply is held');
      const ack = await req('/api/sessions/sender/medusa/read', 'POST', { ids: ['msg-1'] }, pane.headers);
      assert.equal(ack.data.code, 'COORDINATOR_FENCED', 'and so is acknowledging mail');
      store.coordinatorRotations.updateIf('rot_send_fence', 'fenced', { state: 'abandoned' }, { now });
      const lifted = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: 'go build #9' }, pane.headers);
      assert.equal(lifted.status, 200);
    } finally {
      store.getDb().prepare("DELETE FROM coordinator_rotations WHERE rotation_id = 'rot_send_fence'").run();
    }
  });

  it('send to an offline target → 200 queued (surfaced as queued, not sent)', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'offline-ws', message: 'later' }, pane.headers);
    assert.equal(status, 200);
    assert.equal(data.status, 'queued');
  });

  it('send to an unknown target → 502 honest failure', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'ghost-ws', message: 'anyone?' }, pane.headers);
    assert.equal(status, 502);
    assert.equal(data.code, 'SEND_REJECTED');
  });

  it('send with an empty message → 400', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: '' }, pane.headers);
    assert.equal(status, 400);
    assert.equal(data.code, 'EMPTY_MESSAGE');
  });

  it('send refuses a caller presenting no launch headers at all — 403 before the Bridge ever hears about it, via the '
    + 'dispatcher\'s own launch-binding floor (#2233), which already covers this half of #1875', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: 'hi' }, {});
    assert.equal(status, 403);
    assert.equal(data.code, 'LAUNCH_BINDING_REQUIRED');
    assert.equal(bridge.received.length, 0);
  });

  it('send refuses another project\'s verified launch claiming to be this one — 403, the Bridge never hears about it '
    + '(#1865 — the project-74 → project-96 impersonation this issue reproduces)', async () => {
    const otherProject = store.projects.create({
      name: 'other-sender', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-c03-other-')), engine: 'claude'
    });
    const otherPane = bindProject(otherProject);
    const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: 'hi' }, otherPane.headers);
    assert.equal(status, 403);
    assert.equal(data.code, 'SENDER_PROJECT_MISMATCH');
    assert.equal(bridge.received.length, 0);
  });

  it('send refuses a launch whose session has since ended, even while its project has a newer active one — 403, again '
    + 'via the dispatcher\'s own launch-binding floor (#2233), which already covers this half of #1865 too', async () => {
    const staleProject = store.projects.create({
      name: 'stale-sender', path: fs.mkdtempSync(path.join(os.tmpdir(), 'tc-c03-stale-')), engine: 'claude'
    });
    const retiredPane = bindProject(staleProject);
    store.sessions.kill(retiredPane.sessionId, 'test: ended for #1865/#1875');
    bindProject(staleProject); // a fresh launch, so the project still has an active session
    const { status, data } = await req('/api/sessions/stale-sender/medusa/send', 'POST', { to: 'live-ws', message: 'hi' }, retiredPane.headers);
    assert.equal(status, 403);
    assert.equal(data.code, 'LAUNCH_BINDING_INVALID');
  });

  it('send still works for the operator — the gate does not require a project launch (#1865, #1875)', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'live-ws', message: 'from the dashboard' }, dashboard());
    assert.equal(status, 200);
    assert.equal(data.status, 'received');
  });

  it('roster returns the other workspaces, excluding self', async () => {
    bridge.setRoster([
      { id: 'live-ws', name: 'Live' },
      { id: workspaceId, name: 'Self' }
    ]);
    const { status, data } = await req('/api/sessions/sender/medusa/roster', 'GET');
    assert.equal(status, 200);
    const ids = data.workspaces.map((w) => w.id);
    assert.ok(ids.includes('live-ws'));
    assert.ok(!ids.includes(workspaceId));
    bridge.setRoster([{ id: 'live-ws', name: 'Live' }, { id: 'offline-ws', name: 'Offline' }]);
  });

  describe('fleet isolation at the routes (#3077)', () => {
    // 'stranger-ws' is on the Bridge but belongs to no local project, so a
    // grouped sender does not reach it implicitly (A738 edge 6).
    let leaveFleet;

    beforeEach(() => {
      leaveFleet = joinFleet();
      bridge.setRoster([{ id: 'live-ws', name: 'Live' }, { id: 'stranger-ws', name: 'Stranger' }]);
    });

    afterEach(() => {
      leaveFleet();
      bridge.setRoster([{ id: 'live-ws', name: 'Live' }, { id: 'offline-ws', name: 'Offline' }]);
    });

    it('a project\'s roster is its fleet, and says so; ?scope=all lists every fleet', async () => {
      const fleet = await req('/api/sessions/sender/medusa/roster', 'GET', null, pane.headers);
      assert.equal(fleet.status, 200);
      assert.equal(fleet.data.scope, 'fleet');
      assert.deepEqual(fleet.data.workspaces.map((w) => w.id), ['live-ws']);
      const all = await req('/api/sessions/sender/medusa/roster?scope=all', 'GET', null, pane.headers);
      assert.equal(all.data.scope, 'all');
      assert.deepEqual(all.data.workspaces.map((w) => w.id).sort(), ['live-ws', 'stranger-ws']);
    });

    it('the Operator reads the whole roster', async () => {
      const { data } = await req('/api/sessions/sender/medusa/roster', 'GET', null, dashboard());
      assert.equal(data.scope, 'all');
      assert.ok(data.workspaces.some((w) => w.id === 'stranger-ws'));
    });

    it('a cross-fleet send is refused 403 before the Bridge; allowCrossFleet: true sends it', async () => {
      const refused = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'stranger-ws', message: 'hi' }, pane.headers);
      assert.equal(refused.status, 403);
      assert.equal(refused.data.code, 'CROSS_FLEET_FORBIDDEN');
      assert.equal(bridge.received.length, 0);
      const allowed = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'stranger-ws', message: 'hi', allowCrossFleet: true }, pane.headers);
      assert.equal(allowed.status, 200);
      assert.equal(bridge.received.length, 1);
    });

    for (const policy of [undefined, 'opt-in']) {
      for (const [label, payload] of [['zero bytes', Buffer.alloc(0)], ['JSON null', Buffer.from('null')]]) {
        it(`refuses a project send with ${label} and ${policy ?? 'absent'} policy (#4420)`, async (t) => {
          const intents = t.mock.method(require('../lib/medusa-exchanges'), 'createSendIntent');
          const sends = t.mock.method(medusa, 'sendMessage');
          const wake = require('../lib/medusa-wake');
          const scans = t.mock.method(wake, 'requestScan');
          const marks = t.mock.method(wake, 'markNoWake');
          const previous = store.config.load({ persistedOnly: true });
          try {
            // JSON serialization omits the undefined key, as in a legacy config.
            store.config.save({ ...previous, medusaCrossFleetPolicy: policy });
            const { status, data } = await req('/api/sessions/sender/medusa/send', 'POST', payload, pane.headers);
            assert.equal(status, 403);
            assert.equal(data.code, 'CROSS_FLEET_FORBIDDEN');
            assert.match(data.error, /--cross-fleet/);
            assert.equal(intents.mock.callCount(), 0);
            assert.equal(sends.mock.callCount(), 0);
            assert.equal(bridge.received.length, 0);
            assert.equal(scans.mock.callCount(), 0);
            assert.equal(marks.mock.callCount(), 0);
          } finally {
            store.config.save(previous);
          }
        });
      }
    }

    it('blocked refuses an override before intent, Bridge or wake and still admits ordinary sends', async (t) => {
      const intents = t.mock.method(require('../lib/medusa-exchanges'), 'createSendIntent');
      const wakes = t.mock.method(require('../lib/medusa-wake'), 'markNoWake');
      const previous = store.config.load().medusaCrossFleetPolicy;
      const send = (body) => req('/api/sessions/sender/medusa/send', 'POST', { message: 'hi', ...body }, pane.headers);
      try {
        store.config.set('medusaCrossFleetPolicy', 'blocked');
        for (const extra of [{}, { allowCrossFleet: true, noWake: true }, { allowCrossFleet: 'true' }]) {
          const refused = await send({ to: 'stranger-ws', ...extra });
          assert.equal(refused.status, 403);
          assert.equal(refused.data.code, 'CROSS_FLEET_FORBIDDEN');
          assert.equal(refused.data.details.policyReason, 'CROSS_FLEET_BLOCKED');
          assert.doesNotMatch(refused.data.error, /allowCrossFleet|--cross-fleet/);
        }
        assert.equal(intents.mock.callCount(), 0);
        assert.equal(wakes.mock.callCount(), 0);
        assert.equal(bridge.received.length, 0);
        assert.equal((await send({ to: 'live-ws', allowCrossFleet: true })).status, 200);
        store.config.set('medusaCrossFleetPolicy', 'opt-in');
        assert.equal((await send({ to: 'stranger-ws', allowCrossFleet: true })).status, 200);
        assert.equal(bridge.received.length, 2);
      } finally {
        store.config.set('medusaCrossFleetPolicy', previous);
      }
    });

    it('the Operator sends across fleets with no override', async () => {
      const { status } = await req('/api/sessions/sender/medusa/send', 'POST', { to: 'stranger-ws', message: 'hi' }, dashboard());
      assert.equal(status, 200);
    });
  });

  it('roster returns 409 when the project has no active session', async () => {
    const { status, data } = await req('/api/sessions/no-session-c03/medusa/roster', 'GET');
    assert.equal(status, 409);
    assert.equal(data.code, 'NO_SESSION');
  });

  // #918. The reachability read is gated exactly as the roster is — whatever
  // may list the peers may ask about one, and nothing else may. Each refusal
  // is asserted against the roster's own answer, so the two cannot drift.
  describe('GET /peers/:workspaceId (#918)', () => {
    it('refuses an unknown project exactly as the roster does', async () => {
      const roster = await req('/api/sessions/nope/medusa/roster', 'GET');
      const peers = await req('/api/sessions/nope/medusa/peers/live-ws', 'GET');
      assert.equal(roster.status, 404);
      assert.deepEqual([peers.status, peers.data.code], [roster.status, roster.data.code]);
    });

    it('refuses a project with no live session exactly as the roster does', async () => {
      const roster = await req('/api/sessions/no-session-c03/medusa/roster', 'GET');
      const peers = await req('/api/sessions/no-session-c03/medusa/peers/live-ws', 'GET');
      assert.equal(roster.status, 409);
      assert.deepEqual([peers.status, peers.data.code], [roster.status, roster.data.code]);
    });

    it('answers local:false for a workspace no TangleClaw session on this host holds', async () => {
      const { status, data } = await req('/api/sessions/sender/medusa/peers/live-ws', 'GET');
      assert.equal(status, 200);
      assert.deepEqual(data, { workspaceId: 'live-ws', local: false });
    });

    it('answers a local session with a reason code, not-observed until the monitor has scanned it', async () => {
      const { status, data } = await req(`/api/sessions/sender/medusa/peers/${encodeURIComponent(workspaceId)}`, 'GET');
      assert.equal(status, 200);
      assert.equal(data.workspaceId, workspaceId);
      assert.equal(data.local, true);
      assert.equal(data.reason, 'not-observed');
      assert.equal(data.meaning, require('../lib/medusa-wake').PEER_REASON_MEANINGS['not-observed'],
        'the route carries the declared meaning beside the code');
      assert.equal(data.observedAt, null);
      assert.equal(typeof data.monitorRunning, 'boolean');
    });
  });

  it('loop route returns 404 for an unknown project', async () => {
    const { status } = await req('/api/sessions/nope/medusa/loop', 'POST', {
      target: 'live-ws', task: 't', doneCriteria: 'd'
    }, dashboard());
    assert.equal(status, 404);
  });

  it('loop route returns 409 when the project has no active session', async () => {
    const { status, data } = await req('/api/sessions/no-session-c03/medusa/loop', 'POST', {
      target: 'live-ws', task: 't', doneCriteria: 'd'
    }, dashboard());
    assert.equal(status, 409);
    assert.equal(data.code, 'NO_SESSION');
  });

  it('loop route opens a loop — no out-of-band task notice (TC#552: the Bridge delivers the loopInvite)', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 'do the thing', doneCriteria: 'the thing is done',
      mode: 'supervised', guards: { maxRounds: 5, maxWallTimeSeconds: 120 }
    }, dashboard());
    assert.equal(status, 200);
    assert.equal(data.loop.state, 'initiated');
    assert.equal(data.loop.initiator, workspaceId);
    assert.deepEqual(data.loop.guards, { maxRounds: 5, maxWallTimeSeconds: 120 });
    // TC#552: the response carries no taskDelivery and TC sent no direct
    // message — the server-side loopInvite is the single notification.
    assert.equal(data.taskDelivery, undefined);
    assert.equal(bridge.received.length, 0);
  });

  it('loop route surfaces validation failures as 400s', async () => {
    const { status, data } = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: '', doneCriteria: 'd'
    }, dashboard());
    assert.equal(status, 400);
    assert.equal(data.code, 'EMPTY_TASK');
  });

  it('status route carries the known loops (the banner loop view rides the status poll) — MED-2K9P v2 T4', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 'watch me', doneCriteria: 'seen'
    }, dashboard());
    assert.equal(open.status, 200);
    const { status, data } = await req('/api/sessions/sender/medusa/status', 'GET');
    assert.equal(status, 200);
    assert.equal(data.state, 'listening');
    assert.equal(data.loops.length, 1);
    assert.equal(data.loops[0].id, open.data.loop.id);
    assert.equal(data.loops[0].role, 'initiator');
    assert.equal(data.loopsError, undefined);
  });

  it('status route says since when the listener has been listening, and null once it is off', async () => {
    const on = await req('/api/sessions/sender/medusa/status', 'GET');
    assert.equal(on.status, 200);
    assert.equal(on.data.state, 'listening');
    assert.equal(new Date(on.data.listeningSince).toISOString(), on.data.listeningSince, 'an ISO time while listening');
    assert.equal(on.data.listeningSince, medusa.getStatus(active.id).listeningSince);
    medusa.stopSession(active.id);
    const off = await req('/api/sessions/sender/medusa/status', 'GET');
    assert.equal(off.data.state, 'off');
    assert.equal(off.data.listeningSince, null);
  });

  it('status route degrades honestly when the Bridge is unreachable mid-poll (loops:[] + loopsError, listener status intact)', async () => {
    await req('/api/sessions/sender/medusa/loop', 'POST', { target: 'live-ws', task: 't', doneCriteria: 'd' }, dashboard());
    const goodUrl = `http://127.0.0.1:${bridge.server.address().port}`;
    medusa._setBridgeHttpUrl('http://127.0.0.1:1'); // nothing listens here
    try {
      const { status, data } = await req('/api/sessions/sender/medusa/status', 'GET');
      assert.equal(status, 200);
      assert.equal(data.state, 'listening');
      assert.deepEqual(data.loops, []);
      assert.match(data.loopsError, /unreachable/);
    } finally {
      medusa._setBridgeHttpUrl(goodUrl);
    }
  });

  it('force-done route ends an initiated loop with the structured force-done closeSignal', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 'stop me', doneCriteria: 'never'
    }, dashboard());
    const loopId = open.data.loop.id;
    bridge.loopStore.get(loopId).state = 'responded';
    const { status, data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/force-done`, 'POST', null, dashboard());
    assert.equal(status, 200);
    assert.equal(data.loopState, 'complete');
    assert.equal(data.closeSignal.reason, 'force-done');
  });

  it('force-done on a guard-halted loop → 400 verbatim ("a halted loop cannot be closed")', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 't', doneCriteria: 'd'
    }, dashboard());
    const loopId = open.data.loop.id;
    bridge.loopStore.get(loopId).state = 'halted';
    const { status, data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/force-done`, 'POST', null, dashboard());
    assert.equal(status, 400);
    assert.equal(data.code, 'FORCE_DONE_REJECTED');
    assert.match(data.error, /already in halted state/);
  });

  it('force-done route returns 404 for an unknown project and 409 with no active session', async () => {
    const a = await req('/api/sessions/nope/medusa/loops/loop-1/force-done', 'POST', null, dashboard());
    assert.equal(a.status, 404);
    const b = await req('/api/sessions/no-session-c03/medusa/loops/loop-1/force-done', 'POST', null, dashboard());
    assert.equal(b.status, 409);
    assert.equal(b.data.code, 'NO_SESSION');
  });

  // ── TC#561: continue (FEEDBACK) + closeout (satisfied CLOSEOUT) ──

  it('continue route sends an initiator feedback round → responded advances to continue (round++)', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 'do the thing', doneCriteria: 'done well'
    }, dashboard());
    const loopId = open.data.loop.id;
    bridge.loopStore.get(loopId).state = 'responded'; // target has replied
    const { status, data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/continue`, 'POST', { message: 'try again, but tidier' }, dashboard());
    assert.equal(status, 200);
    assert.equal(data.loopState, 'continue');
    assert.equal(data.round, 1);
    assert.equal(data.delivered, true);
  });

  it('continue route rejects empty feedback client-of-server-side (400 EMPTY_FEEDBACK, never reaches the Bridge)', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 't', doneCriteria: 'd'
    }, dashboard());
    const loopId = open.data.loop.id;
    bridge.loopStore.get(loopId).state = 'responded';
    const { status, data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/continue`, 'POST', { message: '   ' }, dashboard());
    assert.equal(status, 400);
    assert.equal(data.code, 'EMPTY_FEEDBACK');
  });

  it('continue route passes the Bridge "target response first" 400 through verbatim (wrong-state click)', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 't', doneCriteria: 'd'
    }, dashboard());
    const loopId = open.data.loop.id; // still `initiated` — target hasn't responded
    const { status, data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/continue`, 'POST', { message: 'go' }, dashboard());
    assert.equal(status, 400);
    assert.equal(data.code, 'CONTINUE_REJECTED');
    assert.match(data.error, /target response first/);
  });

  it('continue route: maxRounds guard auto-halts on the round that reaches the cap', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 't', doneCriteria: 'd', guards: { maxRounds: 1 }
    }, dashboard());
    const loopId = open.data.loop.id;
    bridge.loopStore.get(loopId).state = 'responded';
    const { data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/continue`, 'POST', { message: 'once' }, dashboard());
    assert.equal(data.loopState, 'halted', 'round 1 hits maxRounds:1 → Bridge halts');
  });

  it('closeout route ends a responded loop as SATISFIED (distinct reason from force-done)', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 'wrap it', doneCriteria: 'good enough'
    }, dashboard());
    const loopId = open.data.loop.id;
    bridge.loopStore.get(loopId).state = 'responded';
    const { status, data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/closeout`, 'POST', null, dashboard());
    assert.equal(status, 200);
    assert.equal(data.loopState, 'complete');
    assert.equal(data.closeSignal.reason, 'satisfied');
  });

  it('closeout on an already-closed loop → 400 verbatim (CLOSEOUT_REJECTED)', async () => {
    const open = await req('/api/sessions/sender/medusa/loop', 'POST', {
      target: 'live-ws', task: 't', doneCriteria: 'd'
    }, dashboard());
    const loopId = open.data.loop.id;
    bridge.loopStore.get(loopId).state = 'complete';
    const { status, data } = await req(`/api/sessions/sender/medusa/loops/${loopId}/closeout`, 'POST', null, dashboard());
    assert.equal(status, 400);
    assert.equal(data.code, 'CLOSEOUT_REJECTED');
  });

  it('continue + closeout routes return 409 with no active session', async () => {
    const a = await req('/api/sessions/no-session-c03/medusa/loops/loop-1/continue', 'POST', { message: 'x' }, dashboard());
    assert.equal(a.status, 409);
    assert.equal(a.data.code, 'NO_SESSION');
    const b = await req('/api/sessions/no-session-c03/medusa/loops/loop-1/closeout', 'POST', null, dashboard());
    assert.equal(b.status, 409);
    assert.equal(b.data.code, 'NO_SESSION');
  });

  // ── #1514: message-carrying routes take a 64 KB body, and a 413 names sizes ──

  describe('message body limit (#1514)', () => {
    const { MESSAGE_BODY_LIMIT_BYTES, MAX_BODY_SIZE } = require('../server');

    /**
     * POST a raw body, either with a Content-Length (the browser / fetch shape)
     * or chunked with none, so both `receivedBytes` paths are exercised.
     * @param {string} urlPath - Path.
     * @param {string} raw - The exact body bytes to send.
     * @param {{chunked?: boolean, caller?: Record<string, string>}} [opts] - `caller` is who is asking.
     * @returns {Promise<{status: number, data: object}>}
     */
    function rawPost(urlPath, raw, opts = {}) {
      return new Promise((resolve, reject) => {
        const headers = { 'Content-Type': 'application/json', ...(opts.caller || {}) };
        if (!opts.chunked) headers['Content-Length'] = Buffer.byteLength(raw);
        const r = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'POST', headers }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let data;
            try { data = JSON.parse(text); } catch { data = text; }
            resolve({ status: res.statusCode, data });
          });
        });
        r.on('error', reject);
        if (opts.chunked) {
          // Several writes, so the server sees the body arrive in pieces.
          const buf = Buffer.from(raw);
          for (let i = 0; i < buf.length; i += 16 * 1024) r.write(buf.subarray(i, i + 16 * 1024));
        } else {
          r.write(raw);
        }
        r.end();
      });
    }

    /** A JSON body whose `message` pads it to exactly `bytes` bytes. */
    function bodyOfSize(fields, bytes) {
      const empty = JSON.stringify({ ...fields, message: '' });
      const body = JSON.stringify({ ...fields, message: 'x'.repeat(bytes - Buffer.byteLength(empty)) });
      assert.equal(Buffer.byteLength(body), bytes);
      return body;
    }

    it('the limit is 64 KB and is served on the status the compose boxes already poll', async () => {
      assert.equal(MESSAGE_BODY_LIMIT_BYTES, 64 * 1024);
      assert.ok(MESSAGE_BODY_LIMIT_BYTES > MAX_BODY_SIZE, 'the message routes must not inherit the 10 KB default');
      const { status, data } = await req('/api/sessions/sender/medusa/status', 'GET');
      assert.equal(status, 200);
      assert.equal(data.messageLimitBytes, MESSAGE_BODY_LIMIT_BYTES);
    });

    it('a 60 KB send is delivered', async () => {
      const { status, data } = await rawPost('/api/sessions/sender/medusa/send', bodyOfSize({ to: 'live-ws' }, 60 * 1024), { caller: pane.headers });
      assert.equal(status, 200);
      assert.equal(data.status, 'received');
      assert.equal(bridge.received.at(-1).message.length > 59 * 1024, true, 'the whole message reached the Bridge');
    });

    it('a body of exactly the limit is accepted; one byte more is refused', async () => {
      const at = await rawPost('/api/sessions/sender/medusa/send', bodyOfSize({ to: 'live-ws' }, MESSAGE_BODY_LIMIT_BYTES), { caller: pane.headers });
      assert.equal(at.status, 200);
      const over = await rawPost('/api/sessions/sender/medusa/send', bodyOfSize({ to: 'live-ws' }, MESSAGE_BODY_LIMIT_BYTES + 1), { caller: pane.headers });
      assert.equal(over.status, 413);
      assert.equal(over.data.receivedBytes, MESSAGE_BODY_LIMIT_BYTES + 1);
    });

    it('a 70 KB send gets a 413 carrying limitBytes and the exact receivedBytes, and never reaches the Bridge', async () => {
      const before = bridge.received.length;
      const { status, data } = await rawPost('/api/sessions/sender/medusa/send', bodyOfSize({ to: 'live-ws' }, 70 * 1024), { caller: pane.headers });
      assert.equal(status, 413);
      assert.equal(data.code, 'BODY_TOO_LARGE');
      assert.equal(data.limitBytes, MESSAGE_BODY_LIMIT_BYTES);
      assert.equal(data.receivedBytes, 70 * 1024);
      assert.equal(data.receivedBytesIsLowerBound, undefined, 'a declared Content-Length is an exact size');
      assert.equal(bridge.received.length, before);
    });

    it('without a Content-Length the size is a lower bound, and says so', async () => {
      const { status, data } = await rawPost('/api/sessions/sender/medusa/send', bodyOfSize({ to: 'live-ws' }, 70 * 1024), { chunked: true, caller: pane.headers });
      assert.equal(status, 413);
      assert.equal(data.limitBytes, MESSAGE_BODY_LIMIT_BYTES);
      assert.ok(data.receivedBytes > MESSAGE_BODY_LIMIT_BYTES, 'at least more than the limit');
      assert.ok(data.receivedBytes <= 70 * 1024);
      assert.equal(data.receivedBytesIsLowerBound, true);
    });

    it('loop and continue take a 60 KB body and refuse a 70 KB one with the sizes', async () => {
      const task = 'y'.repeat(60 * 1024);
      const open = await req('/api/sessions/sender/medusa/loop', 'POST', { target: 'live-ws', task, doneCriteria: 'd' }, dashboard());
      assert.equal(open.status, 200);
      const loopId = open.data.loop.id;
      bridge.loopStore.get(loopId).state = 'responded';
      const cont = await rawPost(`/api/sessions/sender/medusa/loops/${loopId}/continue`, bodyOfSize({}, 60 * 1024), { caller: dashboard() });
      assert.equal(cont.status, 200);

      for (const urlPath of ['/api/sessions/sender/medusa/loop', `/api/sessions/sender/medusa/loops/${loopId}/continue`]) {
        const { status, data } = await rawPost(urlPath, bodyOfSize({ target: 'live-ws', doneCriteria: 'd' }, 70 * 1024), { caller: dashboard() });
        assert.equal(status, 413, urlPath);
        assert.equal(data.limitBytes, MESSAGE_BODY_LIMIT_BYTES, urlPath);
        assert.equal(data.receivedBytes, 70 * 1024, urlPath);
      }
    });

    it('the command route is in the family: a 12 KB body passes the body cap, a 70 KB one is refused with sizes', async () => {
      // 4000 three-byte characters: inside the route's own 4096-character cap,
      // over the old 10 KB body default. No tmux session → the route's 404, not a 413.
      const fits = await rawPost('/api/sessions/no-session-c03/command', JSON.stringify({ command: '\u4e2d'.repeat(4000) }), { caller: dashboard() });
      assert.notEqual(fits.status, 413);
      assert.equal(fits.status, 404);
      const { status, data } = await rawPost('/api/sessions/no-session-c03/command', bodyOfSize({}, 70 * 1024), { caller: dashboard() });
      assert.equal(status, 413);
      assert.equal(data.limitBytes, MESSAGE_BODY_LIMIT_BYTES);
      assert.equal(data.receivedBytes, 70 * 1024);
    });

    it('the wrap routes that carry prose into a session are in the family too (handback, wrap/complete)', async () => {
      // Every route that carries operator or agent prose into a session takes the
      // same body cap — a hand-kept list of the ones somebody noticed is how the
      // handback stayed on 10 KB while its own cap allows ~11 KB of multibyte text.
      for (const urlPath of ['/api/sessions/no-session-c04/wrap/handback', '/api/sessions/no-session-c04/wrap/complete']) {
        const fits = await rawPost(urlPath, bodyOfSize({}, 12 * 1024), { caller: dashboard() });
        assert.notEqual(fits.status, 413, `${urlPath} must accept 12 KB`);
        const { status, data } = await rawPost(urlPath, bodyOfSize({}, 70 * 1024), { caller: dashboard() });
        assert.equal(status, 413, urlPath);
        assert.equal(data.limitBytes, MESSAGE_BODY_LIMIT_BYTES, urlPath);
      }
    });

    it('a route left on the default still 413s at 10 KB, now with its own limit named', async () => {
      const { status, data } = await rawPost('/api/sessions/sender/medusa/read', bodyOfSize({}, 11 * 1024), { caller: pane.headers });
      assert.equal(status, 413);
      assert.equal(data.limitBytes, MAX_BODY_SIZE);
    });

    it('`tc message send` reports the too-long refusal as "message is X KB, limit is 64 KB"', async () => {
      const { execFile } = require('node:child_process');
      const run = (text) => new Promise((resolve) => {
        execFile(path.join(__dirname, '..', 'bin', 'tc'), ['message', 'send', 'live-ws', text], {
          env: {
            PATH: process.env.PATH, TANGLECLAW_HOME: baseDir(), TANGLECLAW_API: `http://127.0.0.1:${port}`,
            TANGLECLAW_PROJECT_ID: String(project.id), TANGLECLAW_LAUNCH_ID: pane.launchId
          },
          encoding: 'utf8'
        }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
      });
      const big = await run('z'.repeat(70 * 1024));
      assert.equal(big.code, 2);
      assert.match(big.stderr, /\[BODY_TOO_LARGE\]/);
      // The body is the message plus its JSON envelope, so a touch over 70 KB.
      assert.match(big.stderr, /message is 70\.\d KB, limit is 64 KB/);
      const ok = await run('z'.repeat(60 * 1024));
      assert.equal(ok.code, 0, ok.stderr);
      assert.match(ok.stdout, /received/);
    });
  });

  describe('POST /broadcast (#1224, explicit system-wide broadcast, HTTP layer)', () => {
    // Every real caller identity this route can resolve a sender from is fixed
    // for the whole life of this describe block (the operator always resolves
    // to no senderId → medusa.js's own 'system' default; this one bound
    // project pane always resolves to the SAME `workspaceId`) — unlike the
    // lib-level `broadcastAll` tests above, an HTTP test here cannot pick a
    // fresh senderId per call. `_broadcastCooldowns` is real module state with
    // a real 30s wall-clock window, so each identity's successful broadcast
    // and its own follow-up cooldown checks are chained inside ONE `it()`
    // rather than split across several — splitting them would make a later
    // test's "first" call collide with an earlier test's already-set cooldown.

    it('refuses a caller presenting no launch headers at all — 403, via the dispatcher\'s own launch-binding '
      + 'floor (#2233), before this route (or broadcastAll\'s own BROADCAST_FORBIDDEN) is ever reached', async () => {
      const { status, data } = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'hi all' }, {});
      assert.equal(status, 403);
      assert.equal(data.code, 'LAUNCH_BINDING_REQUIRED');
      assert.equal(bridge.received.length, 0);
    });

    it('requires a non-empty message — 400 EMPTY_MESSAGE, before the roster is ever read', async () => {
      const { status, data } = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: '' }, dashboard());
      assert.equal(status, 400);
      assert.equal(data.code, 'EMPTY_MESSAGE');
      assert.equal(bridge.received.length, 0);
    });

    it('an operator (the dashboard) broadcasts to every other roster workspace; a same-window retry coalesces, '
      + 'a same-window different message is rate-limited', async () => {
      const first = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'operator broadcast' }, dashboard());
      assert.equal(first.status, 200);
      assert.deepEqual(first.data.sentTo.sort(), ['live-ws', 'offline-ws']);
      assert.equal(first.data.failedTo.length, 0);
      assert.equal(bridge.received.length, 2);
      for (const call of bridge.received) {
        assert.equal(call.message, '[BROADCAST scope=all] operator broadcast');
      }

      const retry = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'operator broadcast' }, dashboard());
      assert.equal(retry.status, 200);
      assert.equal(retry.data.coalesced, true);
      assert.equal(bridge.received.length, 2, 'the coalesced retry fans out nothing new');

      const different = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'a different message' }, dashboard());
      assert.equal(different.status, 429);
      assert.equal(different.data.code, 'BROADCAST_RATE_LIMITED');
      assert.equal(bridge.received.length, 2);
    });

    it('refuses a plain, non-coordinator project session — 403 BROADCAST_FORBIDDEN (I-Gate Round 1 C1): '
      + 'a verified launch alone is not a granted coordinator role', async () => {
      assert.equal(store.coordinatorRoles.getActiveForProject(project.id), null, 'precondition: no role granted yet');
      const { status, data } = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'hi all' }, pane.headers);
      assert.equal(status, 403);
      assert.equal(data.code, 'BROADCAST_FORBIDDEN');
      assert.equal(bridge.received.length, 0);
    });

    it('a coordinator-granted project session broadcasts too, excluded from its own fan-out; a same-window different '
      + 'message is rate-limited independently of the operator\'s own cooldown above (I-Gate Round 1 C1)', async () => {
      const now = new Date().toISOString();
      store.coordinatorRoles.grant({ roleId: 'role_broadcast_c1', projectId: project.id, role: 'architect', note: null, now });
      const leaveFleet = joinFleet();
      try {
        // #3077: the body's scope and targets reach broadcastAll; both
        // refusals run before the cooldown, so the broadcast below is still
        // this sender's first.
        const unconfirmed = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'everyone', scope: 'all' }, pane.headers);
        assert.equal(unconfirmed.status, 403);
        assert.equal(unconfirmed.data.code, 'BROADCAST_ALL_REQUIRES_EMERGENCY');
        const outside = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'you', targets: ['stranger-ws'] }, pane.headers);
        assert.equal(outside.status, 403);
        assert.equal(outside.data.code, 'CROSS_FLEET_FORBIDDEN');
        assert.equal(bridge.received.length, 0);

        const first = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'project broadcast' }, pane.headers);
        assert.equal(first.status, 200);
        assert.equal(first.data.scope, 'fleet', 'a coordinator project reaches its own fleet by default');
        assert.ok(bridge.received.every((call) => call.message === '[BROADCAST scope=fleet] project broadcast'));
        assert.deepEqual(first.data.sentTo.sort(), ['live-ws', 'offline-ws']);
        assert.ok(bridge.received.every((call) => call.from === workspaceId));
        assert.ok(!first.data.sentTo.includes(workspaceId), 'the sender\'s own live workspace never receives its own broadcast');

        const different = await req('/api/sessions/sender/medusa/broadcast', 'POST', { message: 'a different message' }, pane.headers);
        assert.equal(different.status, 429);
        assert.equal(different.data.code, 'BROADCAST_RATE_LIMITED');
      } finally {
        leaveFleet();
        store.coordinatorRoles.revoke(project.id, new Date().toISOString());
      }
    });
  });
});
