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
const logger = require('../lib/logger');
const { FakeWS, installBridgeProbeReset } = require('./helpers/medusa-test-harness');

installBridgeProbeReset();

describe('lib/medusa — service layer', () => {
  let tempDir;
  const started = [];

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-svc-'));
  });

  afterEach(() => {
    // Stop anything a test started so the module singleton doesn't leak.
    while (started.length) medusa.stopSession(started.pop());
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('getStatus(null) and unknown session return an off status', () => {
    const off = {
      state: 'off', listeningSince: null, workspaceId: null, unread: 0, lastError: null, lastErrorCode: null,
      bridgeVersion: null, bridgeUpdaterStatus: null
    };
    assert.deepEqual(medusa.getStatus(null), off);
    assert.deepEqual(medusa.getStatus('no-such-session'), off);
  });

  it('getMessages/markRead on an unknown session are safe no-ops', () => {
    assert.deepEqual(medusa.getMessages('no-such-session'), []);
    assert.doesNotThrow(() => medusa.markRead('no-such-session'));
  });

  it('startSession registers, drives to listening, and surfaces received messages', () => {
    const sid = 'svc-1';
    started.push(sid);
    let fake;
    const status = medusa.startSession({
      projectPath: tempDir,
      sessionId: sid,
      name: 'Svc One',
      wsFactory: (url) => (fake = new FakeWS(url))
    });

    // Workspace id minted from the registry; connecting before the socket opens.
    assert.match(status.workspaceId, /^svc-one-[0-9a-f]{8}$/);
    assert.equal(status.state, 'connecting');

    fake._open();
    // First frame the listener sends is the register handshake.
    assert.deepEqual(JSON.parse(fake.sent[0]), { type: 'register', workspaceId: status.workspaceId });

    fake._recv({ type: 'registered', workspaceId: status.workspaceId, connectionId: 'c1' });
    assert.equal(medusa.getStatus(sid).state, 'listening');

    fake._recv({ type: 'new_message', messageId: 'm1', message: { id: 'm1', from: 'other', message: 'hi there' } });
    assert.equal(medusa.getStatus(sid).unread, 1);
    const msgs = medusa.getMessages(sid);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].message, 'hi there');

    medusa.markRead(sid);
    assert.equal(medusa.getStatus(sid).unread, 0);
  });

  it('startSession is idempotent per session (no double-start)', () => {
    const sid = 'svc-2';
    started.push(sid);
    const first = medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Svc Two', wsFactory: (u) => new FakeWS(u) });
    const second = medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Svc Two', wsFactory: (u) => new FakeWS(u) });
    assert.equal(second.workspaceId, first.workspaceId);
    // getStatus() carries the cached Bridge version/update-status reading
    // (#1009) on top of the listener's own status; startSession() returns
    // the listener's status directly, without that merge.
    const { bridgeVersion, bridgeUpdaterStatus, ...statusOnly } = medusa.getStatus(sid);
    assert.deepEqual(second, statusOnly);
  });

  it('stopSession removes the listener and reverts to off', () => {
    const sid = 'svc-3';
    medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Svc Three', wsFactory: (u) => new FakeWS(u) });
    assert.notEqual(medusa.getStatus(sid).state, 'off');
    medusa.stopSession(sid);
    assert.deepEqual(medusa.getStatus(sid), {
      state: 'off', listeningSince: null, workspaceId: null, unread: 0, lastError: null, lastErrorCode: null,
      bridgeVersion: null, bridgeUpdaterStatus: null
    });
  });

  it('reuses the same workspace id across restarts (registry persistence)', () => {
    const sid = 'svc-4';
    const a = medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Svc Four', wsFactory: (u) => new FakeWS(u) });
    medusa.stopSession(sid);
    const b = medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Svc Four', wsFactory: (u) => new FakeWS(u) });
    medusa.stopSession(sid);
    assert.equal(b.workspaceId, a.workspaceId);
  });

  it('forgetSession stops the listener AND forgets the id (fresh start mints a NEW id) — MED-2K9P Chunk 04', () => {
    const sid = 'svc-forget';
    const a = medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Forget Me', wsFactory: (u) => new FakeWS(u) });
    assert.notEqual(medusa.getStatus(sid).state, 'off');
    medusa.forgetSession({ projectPath: tempDir, sessionId: sid });
    // Listener stopped...
    assert.deepEqual(medusa.getStatus(sid), {
      state: 'off', listeningSince: null, workspaceId: null, unread: 0, lastError: null, lastErrorCode: null,
      bridgeVersion: null, bridgeUpdaterStatus: null
    });
    // ...and the id forgotten — unlike stopSession, a fresh start mints a NEW id.
    const b = medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Forget Me', wsFactory: (u) => new FakeWS(u) });
    started.push(sid);
    assert.notEqual(b.workspaceId, a.workspaceId);
  });

  it('forgetSession is a safe no-op for an unknown session and never throws on a bad path', () => {
    assert.doesNotThrow(() => medusa.forgetSession({ projectPath: tempDir, sessionId: 'never-started' }));
    assert.doesNotThrow(() => medusa.forgetSession({ projectPath: '/no/such/dir', sessionId: 'x' }));
  });

  describe('Bridge preflight (#1130)', () => {
    /**
     * A fake `net.connect` whose socket answers one way.
     * @param {boolean} accepting - Whether the port accepts.
     * @returns {(opts: object) => object} A `net.connect` stand-in.
     */
    function connectImplThat(accepting) {
      return () => {
        const EventEmitter = require('node:events');
        const socket = new EventEmitter();
        socket.destroy = () => {};
        setImmediate(() => {
          if (accepting) socket.emit('connect');
          else socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
        });
        return socket;
      };
    }

    /**
     * A fake `/health` built from what the Bridge ACTUALLY sends.
     *
     * Medusa answers **HTTP 200 on both paths** — `{status:'hissing'}` when well
     * and, from its own catch, `{status:'degraded', error}` when not (read in
     * `src/medusa/medusa-server.js`, 2026-09-08: `res.statusCode = 200` appears in
     * both branches). An earlier version of this fixture returned 503 for the
     * unhealthy case, which is a signal the producer never emits — so the code
     * read `res.ok`, called a degraded Bridge healthy, and these tests passed
     * against the fixture rather than against the wire.
     *
     * @param {'hissing'|'degraded'|'absent'|'timeout'|'unreadable'} kind - What to simulate.
     * @returns {typeof fetch} A fetch stand-in.
     */
    function fetchImplThat(kind) {
      return async () => {
        if (kind === 'absent') throw Object.assign(new Error('connect'), { cause: { code: 'ECONNREFUSED' } });
        if (kind === 'timeout') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        if (kind === 'unreadable') {
          return { ok: true, status: 200, json: async () => { throw new Error('not json'); } };
        }
        return {
          ok: true, status: 200,
          json: async () => (kind === 'hissing'
            ? { status: 'hissing', version: '1.0.0-rc2', updaterStatus: 'up-to-date' }
            : { status: 'degraded', error: 'store unavailable' })
        };
      };
    }

    afterEach(() => {
      medusa._setBridgeWsUrl();
      medusa._setBridgeHttpUrl();
    });

    // Both transports are probed because they fail INDEPENDENTLY and mean
    // different things: send/roster use HTTP, every listener uses the WebSocket.
    // Reporting healthy off one is the unverified assertion #1130 was filed about.
    for (const [label, kind, ws, code, healthy] of [
      ['both answer and the Bridge reports itself well', 'hissing', 'yes', 'BRIDGE_OK', true],
      ['nothing is there at all', 'absent', 'no', 'BRIDGE_ABSENT', false],
      ['HTTP is well but the WS port is not accepting', 'hissing', 'no', 'BRIDGE_WS_ABSENT', false],
      ['the WS port accepts but HTTP does not answer', 'absent', 'yes', 'BRIDGE_HTTP_ABSENT', false],
      ['the Bridge answers 200 and reports itself DEGRADED', 'degraded', 'yes', 'BRIDGE_UNHEALTHY', false],
      ['the Bridge answers 200 in a shape we cannot read', 'unreadable', 'yes', 'BRIDGE_UNHEALTHY', false],
      ['a probe deadline expired', 'timeout', 'yes', 'BRIDGE_UNKNOWN', false]
    ]) {
      it(`classifies: ${label}`, async () => {
        const r = await medusa.checkBridgeHealth({
          fetchImpl: fetchImplThat(kind), connectImpl: connectImplThat(ws === 'yes')
        });
        assert.equal(r.code, code);
        assert.equal(r.healthy, healthy);
        assert.ok(r.detail, 'every verdict names what it saw');
        if (!healthy) assert.ok(r.hint, 'every failure says what the operator can do');
      });
    }

    it('a 200 is NOT the verdict — the Bridge reports its own health in the body', async () => {
      // The producer answers 200 on both paths, so reading res.ok would report a
      // degraded Bridge as healthy and leave BRIDGE_UNHEALTHY unreachable against
      // a real Bridge, firing only for a non-Bridge service on the port.
      const r = await medusa.checkBridgeHealth({
        fetchImpl: fetchImplThat('degraded'), connectImpl: connectImplThat(true)
      });
      assert.equal(r.code, 'BRIDGE_UNHEALTHY');
      assert.match(r.detail, /degraded/);
      assert.match(r.detail, /store unavailable/, 'the Bridge\'s own error reaches the operator');
    });

    it('a stopped read is UNKNOWN, never ABSENT — we imposed that deadline', async () => {
      // Telling an operator whose host is merely slow to install software that is
      // already there is the misdiagnosis this whole car is about.
      const r = await medusa.checkBridgeHealth({
        fetchImpl: fetchImplThat('timeout'), connectImpl: connectImplThat(true)
      });
      assert.equal(r.code, 'BRIDGE_UNKNOWN');
      assert.notEqual(r.code, 'BRIDGE_ABSENT');
      assert.doesNotMatch(r.hint, /[Ii]nstall/, 'an unfinished check must not prescribe an install');
    });

    it('answered-badly is never reported as absent — the remedies differ', async () => {
      // ABSENT means install or start something; UNHEALTHY means read the logs of
      // a service that is already running. Collapsing them sends the operator to
      // reinstall a Bridge that is up.
      const unhealthy = await medusa.checkBridgeHealth({
        fetchImpl: fetchImplThat('degraded'), connectImpl: connectImplThat(false)
      });
      assert.equal(unhealthy.code, 'BRIDGE_UNHEALTHY');
      assert.notEqual(unhealthy.code, 'BRIDGE_ABSENT');
    });

    it('every declared code has a producer', async () => {
      // A vocabulary member nothing emits reads as coverage while covering
      // nothing; this pins that the frozen set and the reachable set agree.
      const produced = new Set();
      for (const [kind, ws] of [
        ['hissing', true], ['absent', false], ['hissing', false],
        ['absent', true], ['degraded', true], ['timeout', true]
      ]) {
        const r = await medusa.checkBridgeHealth({
          fetchImpl: fetchImplThat(kind), connectImpl: connectImplThat(ws)
        });
        produced.add(r.code);
      }
      // BRIDGE_WS_URL_REFUSED (#2354) has no (kind, ws) shape above that
      // produces it — it fires on the resolver, before either transport is
      // probed — so it needs its own call with an explicit, refused override.
      medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
      const refused = await medusa.checkBridgeHealth({
        fetchImpl: fetchImplThat('hissing'), connectImpl: connectImplThat(true)
      });
      produced.add(refused.code);
      assert.deepEqual([...produced].sort(), Object.values(medusa.BRIDGE_HEALTH_CODES).sort());
    });

    it('fails closed on an explicit, refused WS override rather than probing the default (#2354)', async () => {
      medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
      const r = await medusa.checkBridgeHealth({
        fetchImpl: fetchImplThat('hissing'), connectImpl: connectImplThat(true)
      });
      assert.equal(r.code, 'BRIDGE_WS_URL_REFUSED');
      assert.equal(r.healthy, false);
      assert.match(r.detail, /MEDUSA_BRIDGE_WS_URL/);
      assert.match(r.detail, /192\.168\.1\.50/);
      assert.match(r.detail, /no session listener will start/);
    });

    it('reads the WS half from the resolver, so an override moves the probe too', async () => {
      medusa._setBridgeHttpUrl('http://127.0.0.1:4009');
      const r = await medusa.checkBridgeHealth({
        fetchImpl: fetchImplThat('hissing'), connectImpl: connectImplThat(true)
      });
      assert.equal(r.wsUrl, 'ws://127.0.0.1:4010');
      assert.equal(r.httpUrl, 'http://127.0.0.1:4009');
    });

    it('never throws — a preflight that can fail is an outage of the thing it guards', async () => {
      const r = await medusa.checkBridgeHealth({
        fetchImpl: async () => { throw new Error('boom'); },
        connectImpl: () => { throw new Error('cannot even connect'); }
      });
      assert.equal(r.code, 'BRIDGE_ABSENT');
      assert.equal(r.healthy, false);
    });

    it('serves a recent verdict and collapses concurrent callers onto one probe', async () => {
      // Two sequential 2s probes run on every health poll AND every toggle; the
      // health module's own header is where "ten tabs still cost one" is written.
      medusa._resetBridgeProbe();
      let probes = 0;
      const realFetch = global.fetch;
      global.fetch = async () => { probes += 1; return { ok: true, status: 200, json: async () => ({ status: 'hissing' }) }; };
      const net = require('node:net');
      const realConnect = net.connect;
      // Stub the WS half too: `_probeWsPort` reads `net.connect` at call time, so
      // leaving it real makes a unit test open loopback sockets and, on a filtered
      // host, pay a 2s deadline per call for nothing either assertion needs.
      net.connect = () => {
        const EventEmitter = require('node:events');
        const socket = new EventEmitter();
        socket.destroy = () => {};
        setImmediate(() => socket.emit('connect'));
        return socket;
      };
      try {
        const [a, b] = await Promise.all([medusa.checkBridgeHealth(), medusa.checkBridgeHealth()]);
        assert.equal(a, b, 'concurrent callers share one in-flight probe');
        const c = await medusa.checkBridgeHealth();
        assert.equal(c, a, 'a fresh verdict is reused');
        assert.equal(probes, 1, `expected one probe for three calls, got ${probes}`);
      } finally {
        global.fetch = realFetch;
        net.connect = realConnect;
        medusa._resetBridgeProbe();
      }
    });

    it('moving the Bridge drops the cached verdict about the old one', async () => {
      medusa._resetBridgeProbe();
      const realFetch = global.fetch;
      let probes = 0;
      global.fetch = async () => { probes += 1; return { ok: true, status: 200, json: async () => ({ status: 'hissing' }) }; };
      const net = require('node:net');
      const realConnect = net.connect;
      net.connect = () => {
        const EventEmitter = require('node:events');
        const socket = new EventEmitter();
        socket.destroy = () => {};
        setImmediate(() => socket.emit('connect'));
        return socket;
      };
      try {
        await medusa.checkBridgeHealth();
        medusa._setBridgeHttpUrl('http://127.0.0.1:4009');
        await medusa.checkBridgeHealth();
        assert.equal(probes, 2, 'a verdict about the old URL must not answer for the new one');
      } finally {
        global.fetch = realFetch;
        net.connect = realConnect;
        medusa._setBridgeHttpUrl();
        medusa._resetBridgeProbe();
      }
    });

    it('counts live listeners off the listener map, which is where the master lives too', () => {
      // ADR 0008: the Project Master has no sessions row, so a sessions-table walk
      // would skip exactly the listener the reporting install saw fail first.
      const before = medusa.activeListenerCount();
      medusa.startSession({
        projectPath: tempDir, sessionId: 'count-1', name: 'Counted', wsFactory: (u) => new FakeWS(u)
      });
      assert.equal(medusa.activeListenerCount(), before + 1);
      medusa.stopSession('count-1');
      assert.equal(medusa.activeListenerCount(), before);
    });

    it('reads updaterStatus from the same /health body as version, never a second request (#1009)', async () => {
      const r = await medusa.checkBridgeHealth({
        fetchImpl: fetchImplThat('hissing'), connectImpl: connectImplThat(true)
      });
      assert.equal(r.version, '1.0.0-rc2');
      assert.equal(r.updaterStatus, 'up-to-date');
    });

    it('updaterStatus is null wherever version is null — never a half-trusted body', async () => {
      for (const kind of ['absent', 'timeout', 'degraded', 'unreadable']) {
        const r = await medusa.checkBridgeHealth({
          fetchImpl: fetchImplThat(kind), connectImpl: connectImplThat(true)
        });
        assert.equal(r.version, null, `${kind}: version`);
        assert.equal(r.updaterStatus, null, `${kind}: updaterStatus`);
      }
    });
  });

  describe('getStatus carries the cached Bridge version/updater status (#1009)', () => {
    afterEach(() => {
      medusa._resetBridgeProbe();
    });

    it('reads whatever checkBridgeHealth last measured, however it was measured', () => {
      medusa._setBridgeProbeVerdict({ healthy: true, version: '1.0.0-rc2', updaterStatus: 'up-to-date' });
      const status = medusa.getStatus(null);
      assert.equal(status.bridgeVersion, '1.0.0-rc2');
      assert.equal(status.bridgeUpdaterStatus, 'up-to-date');
    });

    it('is null for both until something has measured the Bridge at all', () => {
      medusa._resetBridgeProbe();
      const status = medusa.getStatus(null);
      assert.equal(status.bridgeVersion, null);
      assert.equal(status.bridgeUpdaterStatus, null);
    });

    it('rides every status shape — off, refused, and a real listener alike', () => {
      medusa._setBridgeProbeVerdict({ healthy: true, version: '2.0.0', updaterStatus: 'update-available' });
      // Off (no session, or an unknown one):
      assert.equal(medusa.getStatus('no-such-session').bridgeVersion, '2.0.0');
      // A real listener:
      const sid = 'bridge-info-live';
      medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Live', wsFactory: (u) => new FakeWS(u) });
      try {
        assert.equal(medusa.getStatus(sid).bridgeVersion, '2.0.0');
        assert.equal(medusa.getStatus(sid).bridgeUpdaterStatus, 'update-available');
      } finally {
        medusa.stopSession(sid);
      }
    });

    it('a status read on an active listener refreshes a stale/absent cache via the normal flow — no toggle, no dashboard poll (#1009 R-Gate Round 2)', async () => {
      // PRR-B's finding: a pure cache READ alone leaves a session that
      // reconnects with no toggle and no dashboard tab open carrying a
      // stale or absent reading forever. getStatus() on an active listener
      // must itself keep the cache warm.
      const sid = 'bridge-refresh-flow';
      medusa.startSession({ projectPath: tempDir, sessionId: sid, name: 'Refresh', wsFactory: (u) => new FakeWS(u) });
      const realFetch = global.fetch;
      const net = require('node:net');
      const realConnect = net.connect;
      let version = '1.0.0';
      global.fetch = async () => ({
        ok: true, status: 200,
        json: async () => ({ status: 'hissing', version, updaterStatus: 'checking' })
      });
      net.connect = () => {
        const EventEmitter = require('node:events');
        const socket = new EventEmitter();
        socket.destroy = () => {};
        setImmediate(() => socket.emit('connect'));
        return socket;
      };
      const settle = () => new Promise((r) => setImmediate(r));
      try {
        assert.equal(medusa.getStatus(sid).bridgeVersion, null, 'nothing measured yet');
        medusa.getStatus(sid); // the normal status-poll flow — fires the refresh
        await settle(); await settle(); await settle();
        assert.equal(medusa.getStatus(sid).bridgeVersion, '1.0.0',
          'refreshed with no toggle and no /api/system/health poll involved');

        // The Bridge updates; once the cache is due to refresh again, the
        // NEW version reaches the status payload the same way.
        version = '1.1.0';
        medusa._resetBridgeProbe(); // simulates the real TTL having elapsed
        medusa.getStatus(sid);
        await settle(); await settle(); await settle();
        assert.equal(medusa.getStatus(sid).bridgeVersion, '1.1.0',
          'a later Bridge version reaches the status payload once refreshed');
      } finally {
        global.fetch = realFetch;
        net.connect = realConnect;
        medusa.stopSession(sid);
        medusa._resetBridgeProbe();
      }
    });
  });

  describe('Bridge WS URL resolution (#1100)', () => {
    /**
     * Start a listener and report the URL the socket factory was actually asked
     * for. Asserting the RESOLVED url off the socket, rather than a resolver's
     * return value, is what pins that `startSession` consults the resolver at
     * all — the production callers pass no `bridgeUrl`, so a resolver nothing
     * calls would keep every direct unit test green.
     * @param {string} sid - Unique session id.
     * @returns {string} The URL handed to the socket factory.
     */
    function urlFor(sid) {
      let seen;
      try {
        medusa.startSession({
          projectPath: tempDir, sessionId: sid, name: 'Ws Url',
          wsFactory: (url) => { seen = url; return new FakeWS(url); }
        });
      } finally {
        // The service holds listeners in a module-level Map, so a listener left
        // behind by a throwing start leaks into every later test in this file.
        medusa.stopSession(sid);
      }
      return seen;
    }

    /**
     * Start a listener and return the `startSession` result directly — for the
     * explicit-override, fail-closed assertions (#2354), where there may be no
     * socket factory call to observe at all.
     * @param {string} sid - Unique session id.
     * @returns {object} The `startSession` result.
     */
    function statusFor(sid) {
      const status = medusa.startSession({
        projectPath: tempDir, sessionId: sid, name: 'Ws Url',
        wsFactory: (url) => new FakeWS(url)
      });
      medusa.stopSession(sid); // no-op when nothing started
      return status;
    }

    afterEach(() => {
      // Both no-arg: the WS seam defines `null` as "force derivation" and no
      // argument as "reset to the env value" — on a host that really sets
      // MEDUSA_BRIDGE_WS_URL, passing null would erase it for every later test.
      medusa._setBridgeWsUrl();
      medusa._setBridgeHttpUrl();
    });

    it('falls back to the documented loopback default when neither gate is set', () => {
      medusa._setBridgeHttpUrl('http://localhost:3009');
      assert.equal(urlFor('ws-url-default'), 'ws://localhost:3010');
    });

    it('derives host and port + 1 from the HTTP base, so one knob moves both gates', () => {
      medusa._setBridgeHttpUrl('http://127.0.0.1:4009');
      assert.equal(urlFor('ws-url-derived'), 'ws://127.0.0.1:4010');
    });

    it('honours an explicit WS override for an install whose WS port is not HTTP + 1', () => {
      medusa._setBridgeHttpUrl('http://localhost:3009');
      medusa._setBridgeWsUrl('ws://localhost:7777');
      assert.equal(urlFor('ws-url-explicit'), 'ws://localhost:7777');
    });

    it('an explicit bridgeUrl still wins, preserving the test seam', () => {
      medusa._setBridgeWsUrl('ws://localhost:7777');
      let seen;
      try {
        medusa.startSession({
          projectPath: tempDir, sessionId: 'ws-url-seam', name: 'Ws Url',
          bridgeUrl: 'ws://localhost:8888',
          wsFactory: (url) => { seen = url; return new FakeWS(url); }
        });
      } finally {
        medusa.stopSession('ws-url-seam');
      }
      assert.equal(seen, 'ws://localhost:8888');
    });

    it('fails closed on a non-loopback explicit WS override — the WS path is unauthenticated (#2354)', () => {
      // An explicit, refused override no longer falls back to the default
      // Bridge: on a rehearsal install that set the variable specifically to
      // stay off the live Bridge, silently redirecting there is the hazard
      // #2354 exists to close.
      const before = medusa.activeListenerCount();
      medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
      const status = statusFor('ws-url-remote');
      assert.equal(status.state, 'off');
      assert.equal(status.lastErrorCode, 'WS_URL_REFUSED');
      assert.match(status.lastError, /MEDUSA_BRIDGE_WS_URL/);
      assert.match(status.lastError, /192\.168\.1\.50/, 'the rejected value itself is named, not just the variable');
      assert.match(status.lastError, /non-loopback/);
      assert.equal(medusa.activeListenerCount(), before, 'no listener should have been created');
    });

    it('refuses to DERIVE a non-loopback WS URL from a non-loopback HTTP base', () => {
      // The HTTP side accepts a remote base; the WS side must not inherit it,
      // which is the one place the two gates are deliberately asymmetric. Not
      // an explicit WS override, so the unchanged fallback-to-default applies.
      medusa._setBridgeHttpUrl('http://medusa.example.com:3009');
      assert.equal(urlFor('ws-url-remote-derived'), 'ws://localhost:3010');
    });

    it('fails closed when the explicit WS override is unparseable (#2354)', () => {
      medusa._setBridgeWsUrl('not-a-url');
      assert.equal(statusFor('ws-url-garbage').lastErrorCode, 'WS_URL_REFUSED');
    });

    it('falls back rather than throwing when the HTTP-derived gate holds an unparseable URL', () => {
      // Not an explicit WS override, so this stays on the unchanged fallback path.
      medusa._setBridgeHttpUrl('also-not-a-url');
      assert.equal(urlFor('ws-url-garbage-http'), 'ws://localhost:3010');
    });

    it('carries an IPv6 host through the derivation still bracketed', () => {
      medusa._setBridgeHttpUrl('http://[::1]:3009');
      assert.equal(urlFor('ws-url-ipv6'), 'ws://[::1]:3010');
    });

    // Every member here is a URL that passes a host check and then makes
    // `new WebSocket` throw. The listener catches a factory throw and schedules a
    // reconnect (`lib/medusa-listener.js` `_connect`), so without the acceptance
    // gate each of these loops on an unreachable address at the 30s backoff cap
    // forever — the one bad-input shape that never reaches the documented default.
    for (const [label, gate, value] of [
      ['a derived port past the range', 'http', 'http://localhost:65535'],
      ['a fragment', 'ws', 'ws://localhost:3010/#x'],
      ['a bare trailing hash', 'ws', 'ws://localhost:3010/#'],
      ['a non-ws scheme', 'ws', 'ftp://localhost:3010']
    ]) {
      const sid = `ws-url-reject-${label.replace(/\W+/g, '-')}`;
      if (gate === 'ws') {
        // An explicit WS override carrying one of these fails closed (#2354) —
        // it never reaches the retry-loop hazard the derived path still guards.
        it(`fails closed on an explicit WS override carrying ${label} (#2354)`, () => {
          medusa._setBridgeWsUrl(value);
          assert.equal(statusFor(sid).lastErrorCode, 'WS_URL_REFUSED');
        });
      } else {
        it(`refuses ${label} rather than retrying a derived URL the WebSocket client rejects`, () => {
          medusa._setBridgeHttpUrl(value);
          assert.equal(urlFor(sid), 'ws://localhost:3010');
        });
      }
    }

    it('the members above really are rejected by the WebSocket client', () => {
      // Pins the premise the gate rests on. If a future Node accepts one of
      // these, the gate is over-strict and this reds rather than passing quietly.
      for (const bad of [
        'ws://localhost:65536', 'ws://localhost:3010/#x', 'ws://localhost:3010/#', 'ftp://localhost:3010'
      ]) {
        assert.throws(() => new WebSocket(bad), undefined, `${bad} should be rejected`);
      }
    });

    /**
     * Capture info-and-above while `fn` runs, restoring the quiet test posture.
     * @param {() => void} fn - Work to run while capturing.
     * @returns {string[]} The captured lines.
     */
    function captureLog(fn) {
      const lines = [];
      logger.setLevel('info');
      logger.setConsoleStream({ write: (line) => lines.push(line) });
      try {
        fn();
      } finally {
        logger.setConsoleStream(null);
        logger.setLevel('error');
      }
      return lines;
    }

    it('names the rejected value in the log, exactly once for repeated resolutions', () => {
      // The fail-closed status IS the operator's feedback now (#2354); this
      // line is the server-side trail alongside it. Two resolutions with no
      // seam call between them — the seams clear the once-per-value cache —
      // so a flood regression shows up as two lines.
      medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
      const lines = captureLog(() => {
        statusFor('ws-url-log-a');
        statusFor('ws-url-log-b');
      });
      const refusals = lines.filter((l) => l.includes('Refusing an explicit Medusa Bridge WS URL'));
      assert.equal(refusals.length, 1, `expected one refusal line, got ${refusals.length}`);
      assert.match(refusals[0], /192\.168\.1\.50/);
      assert.match(refusals[0], /MEDUSA_BRIDGE_WS_URL/);
      assert.match(refusals[0], /non-loopback/);
    });

    it('a different bad value gets its own line — the cache keys on the value, not on having reported', () => {
      const lines = captureLog(() => {
        medusa._setBridgeWsUrl('ws://192.168.1.50:3010');
        statusFor('ws-url-log-c');
        medusa._setBridgeWsUrl('ftp://localhost:3010');
        statusFor('ws-url-log-d');
      });
      const refusals = lines.filter((l) => l.includes('Refusing an explicit Medusa Bridge WS URL'));
      assert.equal(refusals.length, 2);
      assert.match(refusals[1], /bad-scheme/);
    });

    it('names the SPLIT install when a remote HTTP base forces the listener back to loopback', () => {
      // send/roster/loops stay remote while the listener does not — the operator
      // must not have to infer that from a bare "refused" line.
      const lines = captureLog(() => {
        medusa._setBridgeHttpUrl('http://medusa.example.com:3009');
        urlFor('ws-url-log-split');
      });
      const refusals = lines.filter((l) => l.includes('Refusing a Medusa Bridge WS URL'));
      assert.equal(refusals.length, 1);
      assert.match(refusals[0], /SPLIT/);
      assert.match(refusals[0], /non-loopback-http-base/);
    });

    it('reads the parsed hostname, so userinfo and suffix bypasses fail closed (#2354)', () => {
      // Both would be ACCEPTED by a naive substring or startsWith check on the
      // raw string, and both point at a remote host on an unauthenticated path.
      medusa._setBridgeWsUrl('ws://localhost@evil.com:3010');
      assert.equal(statusFor('ws-url-userinfo').lastErrorCode, 'WS_URL_REFUSED');
      medusa._setBridgeWsUrl('ws://localhost.evil.com:3010');
      assert.equal(statusFor('ws-url-suffix').lastErrorCode, 'WS_URL_REFUSED');
    });

    it('maps an https base to wss, deriving from its explicit port', () => {
      medusa._setBridgeHttpUrl('https://localhost:8443');
      assert.equal(urlFor('ws-url-https'), 'wss://localhost:8444');
    });

    it('refuses to derive from a portless base rather than adding 1 to a scheme default', () => {
      // `https://localhost` would give 444 and `http://localhost` 81 — ports no
      // Medusa serves, from a number the operator never chose.
      medusa._setBridgeHttpUrl('https://localhost');
      assert.equal(urlFor('ws-url-portless'), 'ws://localhost:3010');
    });
  });
});


describe('API — GET /api/sessions/:project/medusa/status', () => {
  let server;
  let port;
  let tempDir;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-api-'));
    store._setBasePath(tempDir);
    store.init();
    const projPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-proj-'));
    store.projects.create({ name: 'demo', path: projPath, engine: 'claude' });

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * @param {string} urlPath - Path to GET.
   * @returns {Promise<{status: number, data: object}>}
   */
  function get(urlPath) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try { data = JSON.parse(raw); } catch { data = raw; }
          resolve({ status: res.statusCode, data });
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('returns 404 for an unknown project', async () => {
    const { status } = await get('/api/sessions/nope/medusa/status');
    assert.equal(status, 404);
  });

  it('returns an off status when the project has no active session', async () => {
    const { status, data } = await get('/api/sessions/demo/medusa/status');
    assert.equal(status, 200);
    // `loops` joined the status payload in MED-2K9P v2 T4 (banner loop view);
    // `outbound` joined it in #996 (the access-level verdict a control renders
    // a disabled send from — always allowed for a project session); `enabled`
    // joined it in #820 (the DURABLE per-project opt-in, which gates whether
    // the control is shown at all — false here, since this project never set it);
    // `messageLimitBytes` joined it in #1514 (the body cap a compose box counts
    // against — served even when off, since it is a property of the routes).
    assert.deepEqual(data, {
      state: 'off', listeningSince: null, workspaceId: null, unread: 0, lastError: null, lastErrorCode: null, loops: [],
      outbound: { allowed: true, reason: null }, enabled: false, messageLimitBytes: 64 * 1024,
      // #1009: the Bridge's own cached version/update-status reading, never measured here.
      bridgeVersion: null, bridgeUpdaterStatus: null
    });
  });

  it('honors the ?sessionId= fallback (off for a session with no listener)', async () => {
    const { status, data } = await get('/api/sessions/demo/medusa/status?sessionId=ghost');
    assert.equal(status, 200);
    assert.equal(data.state, 'off');
  });
});
