'use strict';

/**
 * Tests for the Medusa listener core (MED-2K9P Chunk 01):
 *   - lib/medusa-listener.js — WS client + state machine + inbox
 *   - lib/medusa-registry.js — session↔workspace-id mint/persist/reuse
 *
 * The listener is exercised WITHOUT real networking by injecting a
 * `wsFactory` that returns a `FakeWebSocket` (below). This is the clean seam:
 * the listener attaches handlers via `addEventListener` (as the Node 22 built-in
 * `WebSocket` global supports), and the fake records `send`s + lets a test drive
 * `open`/`message`/`close`/`error` events on demand.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MedusaListener, DEFAULT_MAX_INBOX, SYSTEM_MESSAGE_RETENTION, _setSystemMessageRetention,
  LISTENER_ERROR_CODES
} = require('../lib/medusa-listener');
const registry = require('../lib/medusa-registry');
const logger = require('../lib/logger');

/** WebSocket readyState constants (subset used by the listener). */
const READY = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };

/**
 * Minimal EventTarget-style fake WebSocket for the listener's `wsFactory` seam.
 * Records outbound frames in `sent`, and exposes `_open`/`_message`/`_rawMessage`
 * /`_closeEvent`/`_errorEvent` helpers so a test can drive lifecycle events.
 */
class FakeWebSocket {
  /**
   * @param {string} url - The Bridge URL the listener asked for.
   */
  constructor(url) {
    this.url = url;
    this.readyState = READY.CONNECTING;
    /** @type {string[]} JSON strings the listener sent. */
    this.sent = [];
    this._listeners = Object.create(null);
  }

  /**
   * Register an event handler.
   * @param {string} type - Event name.
   * @param {(event: object) => void} handler - Listener.
   * @returns {void}
   */
  addEventListener(type, handler) {
    (this._listeners[type] || (this._listeners[type] = [])).push(handler);
  }

  /**
   * Record an outbound frame.
   * @param {string} data - Serialized frame.
   * @returns {void}
   */
  send(data) {
    this.sent.push(data);
  }

  /**
   * Close the socket (sets state; does NOT auto-fire a close event — tests fire
   * events explicitly to model expected vs unexpected closure).
   * @returns {void}
   */
  close() {
    this.readyState = READY.CLOSED;
  }

  /**
   * Dispatch to registered handlers.
   * @param {string} type - Event name.
   * @param {object} event - Event payload.
   * @returns {void}
   */
  _fire(type, event) {
    for (const h of this._listeners[type] || []) h(event);
  }

  /** Simulate the socket opening. @returns {void} */
  _open() {
    this.readyState = READY.OPEN;
    this._fire('open', {});
  }

  /**
   * Simulate an inbound frame from an object (serialized to JSON).
   * @param {object} obj - The frame.
   * @returns {void}
   */
  _message(obj) {
    this._fire('message', { data: JSON.stringify(obj) });
  }

  /**
   * Simulate an inbound raw (possibly malformed) frame string.
   * @param {string} str - Raw payload.
   * @returns {void}
   */
  _rawMessage(str) {
    this._fire('message', { data: str });
  }

  /**
   * Simulate the socket closing.
   * @param {number} [code] - Close code.
   * @returns {void}
   */
  _closeEvent(code = 1006) {
    this.readyState = READY.CLOSED;
    this._fire('close', { code, reason: '' });
  }

  /**
   * Simulate a socket error.
   * @param {string} [message] - Error message.
   * @returns {void}
   */
  _errorEvent(message = 'boom') {
    this._fire('error', { message });
  }
}

/**
 * Build a wsFactory that records every socket it creates.
 * @returns {{factory: (url: string) => FakeWebSocket, sockets: FakeWebSocket[]}}
 */
function makeFactory() {
  const sockets = [];
  const factory = (url) => {
    const s = new FakeWebSocket(url);
    sockets.push(s);
    return s;
  };
  return { factory, sockets };
}

/**
 * Await a fixed delay.
 * @param {number} ms - Milliseconds.
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('every failure carries a machine-readable code (#1130)', () => {
  // `lastError` is prose assembled at seven sites, and #1130 records the cost of
  // having only that: a published lastError -> bridge-condition mapping drove an
  // entirely wrong hypothesis, because two installs in the SAME bridge condition
  // produced two different strings. Each case below names the CONDITION; the
  // string is free to be reworded without reding these.

  it('classifies a socket error as a failed connect', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5000, wsFactory: factory });
    l.start();
    sockets[0]._errorEvent('ECONNREFUSED');
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.CONNECT_FAILED);
    assert.equal(l.getStatus().lastErrorCode, LISTENER_ERROR_CODES.CONNECT_FAILED);
    l.stop();
  });

  it('classifies an unexpected close distinctly from a failed connect', () => {
    // The distinction #1130 is about: something ACCEPTED the connection and then
    // dropped it, which is a different remedy from nothing being there at all.
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5000, wsFactory: factory });
    l.start();
    sockets[0]._closeEvent(1006);
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.CLOSED_UNEXPECTEDLY);
    assert.notEqual(l.lastErrorCode, LISTENER_ERROR_CODES.CONNECT_FAILED);
    l.stop();
  });

  it('classifies a stalled handshake', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 20, backoffBaseMs: 5000, wsFactory: factory
    });
    l.start();
    sockets[0]._open();
    await waitForCode(l, LISTENER_ERROR_CODES.HANDSHAKE_TIMEOUT);
    l.stop();
  });

  it('classifies an unreadable frame and a Bridge error frame separately', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5000, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._rawMessage('{not json');
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.BAD_FRAME);
    sockets[0]._message({ type: 'error', message: 'workspace rejected' });
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.BRIDGE_ERROR);
    l.stop();
  });

  it('clears BOTH halves on a successful register — a stale code is a stale diagnosis', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5000, wsFactory: factory });
    l.start();
    sockets[0]._errorEvent('ECONNREFUSED');
    assert.ok(l.lastErrorCode);
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.lastError, null);
    assert.equal(l.lastErrorCode, null);
    l.stop();
  });

  it('classifies a socket the factory refuses to build — the one code with no other driver', () => {
    // Reachable but rare: Car 1's acceptance gate keeps most bad URLs from ever
    // reaching the factory, so without this the member is declared and undriven,
    // which is the "coverage that covers nothing" shape the vocabulary guards.
    const l = new MedusaListener({
      workspaceId: 'ws-1', backoffBaseMs: 5000,
      wsFactory: () => { throw new Error('refused to construct'); }
    });
    l.start();
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.SOCKET_OPEN_FAILED);
    assert.equal(l.state, 'error');
    l.stop();
  });

  it('a code recorded while still LISTENING does not claim the listener is down', () => {
    // BRIDGE_ERROR and BAD_FRAME are recorded with the connection deliberately
    // kept. A surface reading the code as "not listening" would report a healthy
    // session as broken over one unreadable frame.
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5000, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.state, 'listening');
    sockets[0]._message({ type: 'error', message: 'nope' });
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.BRIDGE_ERROR);
    assert.equal(l.state, 'listening', 'the connection is deliberately kept');
    l.stop();
  });

  it('the frontend help table covers every declared code, and invents none', () => {
    // A rename in LISTENER_ERROR_CODES without a row in LISTENER_CODE_HELP blanks
    // the operator's help SILENTLY rather than failing — the same translated-field
    // shape boundary-patterns.md records for `cause` and `git.incomplete`.
    const helper = fs.readFileSync(path.join(__dirname, '..', 'public', 'api-helper.js'), 'utf8');
    const table = helper.slice(helper.indexOf('const LISTENER_CODE_HELP'));
    const body = table.slice(0, table.indexOf('});'));
    const helpKeys = [...body.matchAll(/^\s{6}(\w+):/gm)].map((m) => m[1]).sort();
    const declared = Object.keys(LISTENER_ERROR_CODES).sort();
    assert.deepEqual(helpKeys, declared,
      'LISTENER_CODE_HELP and LISTENER_ERROR_CODES must name exactly the same set');
  });

  it('every code the listener can set is a declared member', () => {
    // Guards the drift this vocabulary exists to prevent: a seventh failure site
    // added later with a literal string, or a typo, would not be in the frozen set.
    const declared = new Set(Object.values(LISTENER_ERROR_CODES));
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'medusa-listener.js'), 'utf8');
    const used = [...source.matchAll(/_fail\(LISTENER_ERROR_CODES\.(\w+)/g)].map((m) => m[1]);
    assert.ok(used.length >= 6, `expected the failure sites to route through _fail, found ${used.length}`);
    for (const name of used) {
      assert.ok(declared.has(LISTENER_ERROR_CODES[name]), `${name} is not a declared code`);
    }
    // And nothing sets the field outside its three legitimate writers: the
    // constructor's initialiser, `_fail`, and `_clearFailure`. A fourth is a site
    // that set the code without the sentence, which is the drift the owner exists
    // to prevent.
    const raw = [...source.matchAll(/this\.lastErrorCode = /g)].length;
    assert.equal(raw, 3, 'lastErrorCode is written only by the constructor, _fail and _clearFailure');
  });
});

/**
 * Wait until the listener carries `code`, or fail.
 * @param {object} l - The listener.
 * @param {string} code - Expected `lastErrorCode`.
 * @param {number} [capMs] - Generous ceiling.
 * @returns {Promise<void>}
 */
async function waitForCode(l, code, capMs = 5000) {
  const until = Date.now() + capMs;
  while (l.lastErrorCode !== code && Date.now() < until) await delay(5);
  assert.equal(l.lastErrorCode, code);
}

describe('the register handshake has a deadline (#1131)', () => {
  /**
   * Wait until `predicate()` holds, or fail after `capMs`.
   *
   * Every assertion in this block is about a TIMEOUT, so none of them may sleep a
   * fixed interval and read the state after it: a delayed timer under load is
   * indistinguishable from the deadline never firing, which is the flake shape a
   * guard about timeouts must never have (`learnings.md`, and #1205 in this repo's
   * own suite). Backoffs here are set far longer than any window being asserted,
   * so a slow machine waits longer and still sees the same states in the same order.
   *
   * @param {() => boolean} predicate - Condition to wait for.
   * @param {string} what - What we are waiting for, for the failure message.
   * @param {number} [capMs] - Generous ceiling; only a genuine hang reaches it.
   * @returns {Promise<void>}
   */
  async function waitFor(predicate, what, capMs = 5000) {
    const until = Date.now() + capMs;
    while (!predicate() && Date.now() < until) await delay(5);
    assert.ok(predicate(), `timed out after ${capMs}ms waiting for ${what}`);
  }

  // Deliberately driven through the `wsFactory` seam rather than a real loopback
  // Bridge. A real socket would prove the same property while scoring host
  // scheduling, and this repo already carries an intermittently-red wall-clock
  // guard for exactly that reason (#1205). The seam asserts the mechanism
  // deterministically; the real-network behaviour was confirmed by probe before
  // this was written, and is recorded in the build plan rather than in a test
  // that would flake on a loaded machine.

  it('a Bridge that upgrades and never answers `register` fails instead of waiting forever', async () => {
    // The defect: `_onOpen` sends the register frame and NOTHING else ever fires.
    // The socket is open and healthy as far as the client is concerned, so no
    // close, no error, and the reconnect loop is never entered — the listener
    // parks in `connecting` indefinitely.
    const { factory, sockets } = makeFactory();
    // The backoff is far longer than the deadline on purpose: it makes the window
    // between the deadline firing and the reconnect wide enough that no assertion
    // below is racing a timer. Recovery is a separate test, so nothing here needs
    // the backoff to elapse.
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 20, backoffBaseMs: 5000, wsFactory: factory
    });
    l.start();
    sockets[0]._open();
    assert.deepEqual(JSON.parse(sockets[0].sent[0]).type, 'register');
    assert.equal(l.state, 'connecting');

    await waitFor(() => l.state === 'error', 'the handshake deadline to fire');
    assert.match(l.lastError, /did not complete the register handshake/);
    assert.equal(sockets.length, 1, 'the reconnect is still backing off, so nothing else closed it');

    // The HANDOFF is the property, and it is asserted on the timer rather than on
    // a second socket: with a 5s backoff no socket has appeared yet, and calling
    // `_connect()` by hand to conjure one would make the assertion true by the
    // test's own action. Deleting `_scheduleReconnect()` from the deadline
    // callback reds exactly this line and nothing else in the file.
    assert.ok(l._reconnectTimer, 'the deadline must hand off to the reconnect path');
    l.stop();
  });

  it('recovers on its own once the Bridge starts answering — no daemon restart', async () => {
    // The other half of #1131's Done-when, split out so the reconnect can be the
    // listener's OWN rather than one the test triggered. Timings are chosen so
    // both waits are wide: the deadline (200ms) is long enough that the
    // replacement socket has 200ms of headroom before its own deadline, and the
    // backoff (20ms) is short enough that the automatic reconnect arrives
    // promptly. Nothing here sleeps a guessed interval.
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 200, backoffBaseMs: 20, wsFactory: factory
    });
    l.start();
    sockets[0]._open(); // upgraded, and the Bridge never answers `register`

    await waitFor(() => sockets.length > 1, 'the deadline to drive an automatic reconnect', 10000);
    const next = sockets[sockets.length - 1];
    assert.notEqual(next, sockets[0], 'the replacement socket must be a fresh one');

    // The Bridge is healthy now.
    next._open();
    next._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.state, 'listening');
    assert.equal(l.lastError, null);
    l.stop();
  });

  it('abandons the stalled socket rather than leaving it open and ignored', async () => {
    // The socket may be perfectly healthy, so nothing else will ever end it. An
    // abandoned-but-live socket keeps receiving frames the identity guard drops
    // silently, which is a leak wearing the costume of a working connection.
    const { factory, sockets } = makeFactory();
    // The backoff MUST outlast this assertion. `_connect` closes the prior socket
    // when it reconnects, so with a short backoff this passes whether or not the
    // deadline closed anything — it would be measuring the reconnect's cleanup.
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 20, backoffBaseMs: 5000, wsFactory: factory
    });
    l.start();
    sockets[0]._open();
    await waitFor(() => l.state === 'error', 'the handshake deadline to fire');
    assert.equal(sockets.length, 1, 'no reconnect yet — so only the deadline can have closed it');
    assert.equal(sockets[0].readyState, READY.CLOSED, 'the stalled socket should have been closed');
    l.stop();
  });

  it('bounds a socket that never opens at all — a filtered port fires no event', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 20, backoffBaseMs: 5000, wsFactory: factory
    });
    l.start();
    assert.equal(sockets.length, 1);
    // No _open, no _errorEvent, no _closeEvent — the SYN went nowhere.
    assert.equal(l.state, 'connecting');
    await waitFor(() => l.state === 'error', 'the handshake deadline to fire');
    assert.match(l.lastError, /did not complete the register handshake/);
    l.stop();
  });

  it('never fires on a healthy register', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 20, backoffBaseMs: 5, wsFactory: factory
    });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.state, 'listening');
    await delay(50); // well past the deadline
    assert.equal(l.state, 'listening');
    assert.equal(l.lastError, null);
    assert.equal(sockets.length, 1, 'a listening socket should not have been replaced');
    l.stop();
  });

  it('does not overwrite a truthful lastError while a reconnect is backing off', async () => {
    // The deadline is armed per attempt. If a connection is REFUSED it must stay
    // refused: an armed deadline expiring mid-backoff would relabel a socket
    // error as a handshake timeout and describe a socket that is long gone.
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 20, backoffBaseMs: 5000, wsFactory: factory
    });
    l.start();
    sockets[0]._errorEvent('connection refused');
    assert.match(l.lastError, /Socket error/);
    // Well past the 20ms deadline and nowhere near the 5s backoff, so a machine
    // slow enough to stretch this is still inside the window being asserted.
    await delay(200);
    assert.match(l.lastError, /Socket error/, 'the refusal must survive the backoff window');
    l.stop();
  });

  it('stop() disarms the deadline AND a stopped listener stays off', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 20, backoffBaseMs: 5, wsFactory: factory
    });
    l.start();
    sockets[0]._open();
    l.stop();
    // Asserted on the timer itself, not only on the outcome: the deadline's own
    // `_intendedRunning` guard makes a LEAKED timer harmless, so the behavioural
    // half below passes whether or not `_clearTimers` owns this timer. Only the
    // field says whether stop() actually disarmed it.
    assert.equal(l._handshakeTimer, null, 'stop() must disarm the handshake deadline');
    await delay(40);
    assert.equal(l.state, 'off');
    assert.equal(sockets.length, 1, 'a stopped listener must not reconnect');
  });

  it('REGRESSION (#1131 as filed): an absent Bridge that later appears is registered without a restart', async () => {
    // The mechanism the issue reported as broken. It was already correct — a
    // live-loopback probe registered within 5ms of a healthy Bridge appearing —
    // so this pins behaviour rather than fixing it: `_connect` builds a FRESH
    // socket every attempt and no state survives a failure. Kept because the
    // reported scenario must not silently regress just because its filed
    // mechanism turned out to be the wrong diagnosis.
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({
      workspaceId: 'ws-1', handshakeTimeoutMs: 500, backoffBaseMs: 5, wsFactory: factory
    });
    l.start();
    for (let i = 0; i < 3; i++) {
      sockets[sockets.length - 1]._errorEvent('ECONNREFUSED');
      sockets[sockets.length - 1]._closeEvent(1006);
      await delay(20);
    }
    assert.ok(sockets.length > 1, 'the reconnect loop should have built new sockets');
    const healthy = sockets[sockets.length - 1];
    healthy._open();
    healthy._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.state, 'listening');
    assert.equal(l.lastError, null);
    l.stop();
  });
});

describe('connection-outcome logs name the URL that was tried (#1100)', () => {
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

  it('every outcome line carries bridgeUrl, so a URL pointing at nothing is diagnosable', () => {
    // While the URL was a constant, its absence from these lines cost nothing —
    // ws://localhost:3010 was the only value there could be. It is now derived
    // (env, then port arithmetic, then a possible loopback fallback), so an
    // operator aimed at the wrong port would otherwise see only generic
    // reconnect churn: the wrong-cause diagnosis #1130 was filed about.
    const { factory, sockets } = makeFactory();
    const url = 'ws://localhost:4321';
    const l = new MedusaListener({ bridgeUrl: url, workspaceId: 'ws-log', backoffBaseMs: 5, wsFactory: factory });
    const lines = captureLog(() => {
      l.start();
      sockets[0]._open();
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-log' });
      sockets[0]._errorEvent('nope');
      sockets[0]._closeEvent(1006);
    });
    l.stop();

    for (const marker of [
      'Medusa socket open; registering',
      'Medusa registered; listening',
      'Medusa socket error',
      'Medusa socket closed unexpectedly',
      'Scheduling Medusa reconnect'
    ]) {
      const line = lines.find((x) => x.includes(marker));
      assert.ok(line, `expected a line for ${marker}`);
      assert.ok(line.includes(url), `${marker} should name the URL it tried`);
    }
  });
});


describe('MedusaListener', () => {
  it('sends the register frame first on open', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    assert.equal(l.state, 'connecting');
    sockets[0]._open();
    assert.equal(sockets[0].sent.length, 1);
    assert.deepEqual(JSON.parse(sockets[0].sent[0]), { type: 'register', workspaceId: 'ws-1' });
    l.stop();
  });

  it('transitions to listening on the registered frame', () => {
    const { factory, sockets } = makeFactory();
    const states = [];
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.on('state', (s) => states.push(s));
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1', connectionId: 'conn-x' });
    assert.equal(l.state, 'listening');
    assert.deepEqual(states, ['connecting', 'listening']);
    assert.equal(l.getStatus().state, 'listening');
    l.stop();
  });

  it('says since when it has been listening, and nothing in any other state', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory, backoffBaseMs: 1 });
    const seen = [];
    l.on('state', (s) => seen.push([s, l.getStatus().listeningSince]));
    assert.equal(l.getStatus().listeningSince, null);
    l.start();
    assert.equal(l.getStatus().listeningSince, null, 'connecting is not listening');
    const before = Date.now();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1', connectionId: 'conn-x' });
    const since = l.getStatus().listeningSince;
    assert.equal(new Date(since).toISOString(), since, 'an ISO time');
    assert.ok(Date.parse(since) >= before && Date.parse(since) <= Date.now());
    // A handler told of the change already reads the time that goes with it.
    assert.deepEqual(seen, [['connecting', null], ['listening', since]]);
    sockets[0]._closeEvent(1006);
    assert.equal(l.getStatus().state, 'connecting');
    assert.equal(l.getStatus().listeningSince, null, 'a dropped connection is no longer listening since anything');
    l.stop();
    assert.equal(l.getStatus().listeningSince, null);
  });

  it('a connection that comes back is listening since it came back, not since the first time', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory, backoffBaseMs: 1 });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1', connectionId: 'conn-x' });
    const first = l.getStatus().listeningSince;
    sockets[0]._closeEvent(1006);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sockets.length, 2, 'it reconnected');
    assert.equal(l.getStatus().listeningSince, null, 'not until it has registered again');
    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-1', connectionId: 'conn-y' });
    const second = l.getStatus().listeningSince;
    assert.ok(Date.parse(second) > Date.parse(first), `${second} is after ${first}`);
    l.stop();
  });

  it('pushes a new_message onto the inbox and increments unread', () => {
    const { factory, sockets } = makeFactory();
    const received = [];
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.on('message', (m) => received.push(m));
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    const msg = { id: 'm1', type: 'direct', from: 'ws-2', to: 'ws-1', message: 'hi', timestamp: 1 };
    sockets[0]._message({ type: 'new_message', messageId: 'm1', message: msg });
    assert.equal(l.inbox.length, 1);
    assert.deepEqual(l.inbox[0], msg);
    assert.equal(l.unread, 1);
    assert.deepEqual(received, [msg]);
    l.stop();
  });

  // Refs #3602 Phase 1, Arc Gate 0 A-V6812-G0-LA-R5 Invariant 6 — inbound
  // compatibility: legacy `message` is always preserved; an optional
  // `codecEnvelope` is sanitized, bounded, cloned/read-only, and kept
  // nested, never merged into this envelope's own top-level fields; ack/
  // unread/dedup identity stays the Hub's own `messageId`.
  describe('inbound codecEnvelope (Refs #3602 Phase 1)', () => {
    it('a valid, bounded codecEnvelope survives nested, alongside the untouched legacy message text', () => {
      const { factory, sockets } = makeFactory();
      const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
      l.start();
      sockets[0]._open();
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
      const msg = {
        id: 'm1', from: 'ws-2', to: 'ws-1', message: 'legacy text, unaffected',
        codecEnvelope: { codec: 'typed-cmd-v1', schemaVersion: '1.0.0', wireText: '!v1 task.assign', humanAuditText: 'audit line' }
      };
      sockets[0]._message({ type: 'new_message', messageId: 'm1', message: msg });
      const entry = l.inbox[0];
      assert.equal(entry.message, 'legacy text, unaffected', 'the legacy message field is always preserved verbatim');
      assert.deepEqual(entry.codecEnvelope, msg.codecEnvelope);
      l.stop();
    });

    it('an oversized codecEnvelope is dropped entirely, but the legacy message still arrives and nothing crashes', () => {
      const { factory, sockets } = makeFactory();
      const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
      l.start();
      sockets[0]._open();
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
      const msg = { id: 'm1', from: 'ws-2', to: 'ws-1', message: 'still arrives', codecEnvelope: { blob: 'x'.repeat(20000) } };
      sockets[0]._message({ type: 'new_message', messageId: 'm1', message: msg });
      const entry = l.inbox[0];
      assert.equal(entry.message, 'still arrives');
      assert.equal('codecEnvelope' in entry, false, 'an invalid envelope is dropped, not kept malformed');
      l.stop();
    });

    it('a codecEnvelope with a real prototype-pollution key (via JSON.parse, not an object literal) is dropped', () => {
      const { factory, sockets } = makeFactory();
      const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
      l.start();
      sockets[0]._open();
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
      const malicious = JSON.parse('{"__proto__": {"polluted": true}}');
      const msg = { id: 'm1', from: 'ws-2', to: 'ws-1', message: 'legacy survives', codecEnvelope: malicious };
      sockets[0]._message({ type: 'new_message', messageId: 'm1', message: msg });
      const entry = l.inbox[0];
      assert.equal(entry.message, 'legacy survives');
      assert.equal('codecEnvelope' in entry, false);
      assert.equal({}.polluted, undefined, 'Object.prototype itself must come out unpolluted');
      l.stop();
    });

    it('the stored codecEnvelope is a frozen, read-only clone — mutation has no effect', () => {
      const { factory, sockets } = makeFactory();
      const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
      l.start();
      sockets[0]._open();
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
      const original = { codec: 'typed-cmd-v1' };
      const msg = { id: 'm1', from: 'ws-2', to: 'ws-1', message: 'x', codecEnvelope: original };
      sockets[0]._message({ type: 'new_message', messageId: 'm1', message: msg });
      const stored = l.inbox[0].codecEnvelope;
      assert.notEqual(stored, original, 'stored as a clone, never the same reference the frame carried');
      assert.ok(Object.isFrozen(stored));
      assert.throws(() => { 'use strict'; stored.codec = 'tampered'; }, /read only|frozen|Cannot assign/);
      assert.equal(stored.codec, 'typed-cmd-v1');
      l.stop();
    });

    it('never merged into top-level fields: a codecEnvelope key never appears as a sibling of message/from/to', () => {
      const { factory, sockets } = makeFactory();
      const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
      l.start();
      sockets[0]._open();
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
      const msg = { id: 'm1', from: 'ws-2', to: 'ws-1', message: 'x', codecEnvelope: { onlyInsideEnvelope: 'should-not-leak' } };
      sockets[0]._message({ type: 'new_message', messageId: 'm1', message: msg });
      const entry = l.inbox[0];
      assert.equal('onlyInsideEnvelope' in entry, false, 'a codecEnvelope key must never be hoisted to the top level');
      assert.equal(entry.codecEnvelope.onlyInsideEnvelope, 'should-not-leak', 'it still exists, just nested where it belongs');
      l.stop();
    });

    it('ack/unread/dedup identity stays the Hub messageId regardless of codecEnvelope content: a duplicate messageId is still dropped', () => {
      const { factory, sockets } = makeFactory();
      const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
      l.start();
      sockets[0]._open();
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
      sockets[0]._message({ type: 'new_message', messageId: 'dup', message: { id: 'dup', from: 'ws-2', to: 'ws-1', message: 'first', codecEnvelope: { codec: 'typed-cmd-v1' } } });
      // Same messageId, a COMPLETELY DIFFERENT codecEnvelope -- dedup must
      // still key on the envelope id, never on the codec content.
      sockets[0]._message({ type: 'new_message', messageId: 'dup', message: { id: 'dup', from: 'ws-2', to: 'ws-1', message: 'second', codecEnvelope: { codec: 'compact-json-v1' } } });
      assert.equal(l.inbox.length, 1, 'the second delivery under the same messageId is a dropped duplicate');
      assert.equal(l.inbox[0].message, 'first');
      l.stop();
    });
  });

  it('preserves FIFO order of a drained backlog', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    for (const id of ['a', 'b', 'c']) {
      sockets[0]._message({ type: 'new_message', messageId: id, message: { id, message: id } });
    }
    assert.deepEqual(l.inbox.map((m) => m.id), ['a', 'b', 'c']);
    assert.equal(l.unread, 3);
    l.stop();
  });

  it('caps the inbox at maxInbox, dropping the oldest', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', maxInbox: 3, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      sockets[0]._message({ type: 'new_message', messageId: id, message: { id, message: id } });
    }
    // Oldest two ('a','b') dropped; most-recent three retained in order.
    assert.deepEqual(l.inbox.map((m) => m.id), ['c', 'd', 'e']);
    assert.equal(l.unread, 5); // unread counter is independent of the cap.
    l.stop();
  });

  it('markRead resets unread but keeps the inbox (badge clear only)', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    sockets[0]._message({ type: 'new_message', message: { id: 'a' } });
    assert.equal(l.unread, 1);
    l.markRead();
    assert.equal(l.unread, 0);
    assert.equal(l.inbox.length, 1);
    l.stop();
  });

  it('a badge clear never acks — the Hub keeps its durable copies (#785)', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    sockets[0]._message({ type: 'new_message', messageId: 'a', message: { id: 'a' } });
    l.markRead();
    const acks = sockets[0].sent.map((x) => JSON.parse(x)).filter((f) => f.type === 'ack');
    assert.deepEqual(acks, [], 'clearing the badge must not drop the Hub copy');
    assert.equal(l.inbox.length, 1, 'clearing the badge must not discard mail');
    l.stop();
  });

  it('markHandled removes exactly the named messages from the inbox', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    for (const id of ['a', 'b', 'c']) {
      sockets[0]._message({ type: 'new_message', messageId: id, message: { id } });
    }
    l.markHandled(['a', 'c']);
    assert.deepEqual(l.inbox.map((m) => m.id), ['b']);
    assert.equal(l.unread, 1);
    l.stop();
  });

  it('markHandled matches a message whose body id differs from its envelope id', () => {
    // `GET /messages` hands out message BODIES, so a consumer names a message by
    // the body's `id`. If that ever diverges from the envelope's `messageId`,
    // envelope-only matching would silently no-op: nothing would leave the inbox,
    // nothing would be acked, and the Hub would re-flood on every reconnect.
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    sockets[0]._message({ type: 'new_message', messageId: 'env-1', message: { id: 'body-1' } });
    l.markHandled(['body-1']);
    assert.equal(l.inbox.length, 0, 'a body-id report must remove the message');
    const acks = sockets[0].sent.map((x) => JSON.parse(x)).filter((f) => f.type === 'ack');
    assert.deepEqual(acks[0].messageIds, ['env-1'], 'the ack must carry the id the HUB knows');
    l.stop();
  });

  it('markHandled ignores unknown ids and is safe to replay', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    sockets[0]._message({ type: 'new_message', messageId: 'a', message: { id: 'a' } });
    l.markHandled(['nope']);
    assert.equal(l.inbox.length, 1);
    assert.equal(l.unread, 1);
    l.markHandled(['a']);
    l.markHandled(['a']);
    assert.equal(l.inbox.length, 0);
    assert.equal(l.unread, 0);
    l.stop();
  });

  it('un-handled mail survives a listener replacement; handled mail does not come back', () => {
    // The reachable #785 trigger: a Medusa toggle cycle (or a TC restart) keeps
    // the registry's workspace id and builds a FRESH listener, so the in-memory
    // inbox is discarded while the session still reports `listening`. Because
    // only handled mail is acked, the Hub still holds the rest and re-drains it.
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    sockets[0]._message({ type: 'new_message', messageId: 'seen', message: { id: 'seen' } });
    sockets[0]._message({ type: 'new_message', messageId: 'unseen', message: { id: 'unseen' } });
    l.markHandled(['seen']);
    sockets[0]._message({ type: 'ack_response', success: true, messageIds: ['seen'] });

    // Replacement: a brand-new listener under the SAME workspace id.
    l.stop();
    const fresh = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    fresh.start();
    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-1' });
    // The Hub drains what it still holds — the un-handled message only.
    sockets[1]._message({ type: 'new_message', messageId: 'unseen', message: { id: 'unseen' } });
    assert.deepEqual(fresh.inbox.map((m) => m.id), ['unseen']);
    fresh.stop();
  });

  it('tolerates a malformed frame without crashing and stays listening', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.doesNotThrow(() => sockets[0]._rawMessage('{ not json'));
    assert.equal(l.state, 'listening');
    assert.match(l.lastError, /Malformed frame/);
    // Still processes valid frames after a bad one.
    sockets[0]._message({ type: 'new_message', message: { id: 'x' } });
    assert.equal(l.inbox.length, 1);
    l.stop();
  });

  it('tolerates error / pong / heartbeat_ack frames', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.doesNotThrow(() => {
      sockets[0]._message({ type: 'pong', timestamp: 1 });
      sockets[0]._message({ type: 'heartbeat_ack', timestamp: 1, autonomousMode: false });
      sockets[0]._message({ type: 'error', message: 'bad client frame' });
    });
    assert.equal(l.state, 'listening');
    assert.match(l.lastError, /Bridge error/);
    l.stop();
  });

  it('sends a listener_heartbeat after registered', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', heartbeatMs: 10, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    await delay(35);
    const heartbeats = sockets[0].sent
      .map((s) => JSON.parse(s))
      .filter((f) => f.type === 'listener_heartbeat');
    assert.ok(heartbeats.length >= 1, 'expected at least one heartbeat');
    assert.deepEqual(heartbeats[0], { type: 'listener_heartbeat', status: 'active' });
    l.stop();
  });

  it('stop() sets state off and suppresses reconnect', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    l.stop();
    assert.equal(l.state, 'off');
    // A close event arriving after stop() must not trigger a reconnect.
    sockets[0]._closeEvent();
    await delay(30);
    assert.equal(sockets.length, 1, 'no new socket should be created after stop()');
    assert.equal(l.state, 'off');
  });

  it('reconnects after an unexpected close (with tiny backoff)', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    // Unexpected drop while intended-running.
    sockets[0]._closeEvent(1006);
    assert.equal(l.state, 'connecting');
    await delay(40);
    assert.ok(sockets.length >= 2, 'expected a reconnect socket to be created');
    // The reconnected socket registers again on open.
    sockets[1]._open();
    assert.deepEqual(JSON.parse(sockets[1].sent[0]), { type: 'register', workspaceId: 'ws-1' });
    l.stop();
  });

  it('surfaces an error state on socket error and reconnects', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._errorEvent('connection refused');
    assert.equal(l.state, 'error');
    assert.match(l.lastError, /connection refused/);
    await delay(40);
    assert.ok(sockets.length >= 2, 'expected a reconnect after error');
    l.stop();
  });

  // ── MED-2K9P Chunk 04: resilience hardening ──

  it('de-dups a repeated messageId (no double-inject / double-unread)', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    const env = { type: 'new_message', messageId: 'dup-1', message: { id: 'dup-1', message: 'once' } };
    sockets[0]._message(env);
    sockets[0]._message(env); // exact duplicate (e.g. drain overlapping a live push)
    assert.equal(l.inbox.length, 1, 'duplicate must not be re-injected');
    assert.equal(l.unread, 1, 'duplicate must not re-increment unread');
    // A different messageId still lands.
    sockets[0]._message({ type: 'new_message', messageId: 'dup-2', message: { id: 'dup-2', message: 'twice' } });
    assert.equal(l.inbox.length, 2);
    l.stop();
  });

  it('a late event from a superseded socket cannot perturb live state (identity guard)', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    // Force a reconnect: the old socket (sockets[0]) is now superseded.
    sockets[0]._closeEvent(1006);
    await delay(40);
    assert.ok(sockets.length >= 2, 'expected a reconnect socket');
    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.state, 'listening');
    // The OLD socket now fires late events — they must be ignored entirely.
    sockets[0]._errorEvent('late error from dead socket');
    sockets[0]._closeEvent(1011);
    sockets[0]._message({ type: 'new_message', messageId: 'ghost', message: { id: 'ghost' } });
    assert.equal(l.state, 'listening', 'stale socket must not flip state');
    assert.equal(l.inbox.length, 0, 'stale socket must not inject a message');
    assert.equal(l.lastError, null, 'stale socket must not set lastError');
    l.stop();
  });

  it('recovers to listening after a Bridge drop and reconnect', async () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', backoffBaseMs: 5, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.state, 'listening');
    // Bridge drops.
    sockets[0]._closeEvent(1006);
    assert.equal(l.state, 'connecting');
    assert.match(l.lastError, /closed/);
    // Reconnect + re-register → back to listening, error cleared.
    await delay(40);
    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(l.state, 'listening');
    assert.equal(l.lastError, null);
    l.stop();
  });

  it('getStatus returns the observable snapshot shape', () => {
    const { factory } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-9', wsFactory: factory });
    const status = l.getStatus();
    assert.deepEqual(
      Object.keys(status).sort(),
      ['lastError', 'lastErrorCode', 'listeningSince', 'state', 'unread', 'workspaceId']
    );
    assert.equal(status.state, 'off');
    assert.equal(status.workspaceId, 'ws-9');
    assert.equal(status.unread, 0);
    assert.equal(status.lastError, null);
    assert.equal(status.lastErrorCode, null);
  });
});

describe('MedusaListener — ACK-on-handled (TC#547, narrowed by #785)', () => {
  /**
   * Parse a socket's outbound `ack` frames.
   * @param {FakeWebSocket} socket - The fake socket.
   * @returns {Array<{type: string, messageIds: string[]}>} Ack frames, in order.
   */
  function ackFrames(socket) {
    return socket.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'ack');
  }

  /**
   * Start a listener, register it, and deliver the given envelope ids.
   * @param {string[]} ids - Envelope messageIds to deliver.
   * @returns {{l: MedusaListener, sockets: FakeWebSocket[]}}
   */
  function listeningWith(ids) {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-1', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1' });
    for (const id of ids) {
      sockets[0]._message({ type: 'new_message', messageId: id, message: { id, message: id } });
    }
    return { l, sockets };
  }

  it('does NOT ack on receipt — an unread message stays queued Hub-side', () => {
    const { l, sockets } = listeningWith(['m1', 'm2']);
    assert.equal(ackFrames(sockets[0]).length, 0);
    l.stop();
  });

  it('markHandled acks every handled message id in one frame', () => {
    const { l, sockets } = listeningWith(['m1', 'm2']);
    l.markHandled(['m1', 'm2']);
    const acks = ackFrames(sockets[0]);
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].messageIds.sort(), ['m1', 'm2']);
    l.stop();
  });

  it('a confirmed ack is not re-sent on the next markHandled or reconnect (multi-hop)', () => {
    const { l, sockets } = listeningWith(['m1']);
    l.markHandled(['m1']);
    sockets[0]._message({ type: 'ack_response', success: true, messageIds: ['m1'] });
    // Hop 2: re-reporting the same id sends nothing new.
    l.markHandled(['m1']);
    assert.equal(ackFrames(sockets[0]).length, 1);
    // Hop 3: a reconnect re-register must not re-flush a confirmed ack.
    sockets[0]._closeEvent();
    // (reconnect is timer-driven; drive a fresh connect deterministically)
    l.stop();
    l.start();
    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(ackFrames(sockets[1]).length, 0);
    l.stop();
  });

  it('an UNconfirmed ack re-flushes on the next registered handshake (lost-frame retry)', () => {
    const { l, sockets } = listeningWith(['m1', 'm2']);
    l.markHandled(['m1', 'm2']); // ack sent, but the Hub never answers (lost frame)
    l.stop();
    l.start();
    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-1' });
    const acks = ackFrames(sockets[1]);
    assert.equal(acks.length, 1);
    assert.deepEqual(acks[0].messageIds.sort(), ['m1', 'm2']);
    // The Hub's post-register drain redelivers the un-acked messages; the
    // de-dup keeps them out of the inbox AND unread stays read (no re-badge).
    sockets[1]._message({ type: 'new_message', messageId: 'm1', message: { id: 'm1', message: 'm1' } });
    assert.equal(l.unread, 0);
    // Both were handled, so both left the inbox; the redelivery is de-duped.
    assert.equal(l.inbox.length, 0);
    l.stop();
  });

  it('a failed ack_response leaves ids awaiting (never confirmed-by-assumption)', () => {
    const { l, sockets } = listeningWith(['m1']);
    l.markHandled(['m1']);
    sockets[0]._message({ type: 'ack_response', success: false, messageIds: ['m1'] });
    l.stop();
    l.start();
    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-1' });
    assert.equal(ackFrames(sockets[1]).length, 1, 'unconfirmed id must re-flush');
    l.stop();
  });

  it('messages handled AFTER an earlier confirmed batch ack independently', () => {
    const { l, sockets } = listeningWith(['m1']);
    l.markHandled(['m1']);
    sockets[0]._message({ type: 'ack_response', success: true, messageIds: ['m1'] });
    sockets[0]._message({ type: 'new_message', messageId: 'm2', message: { id: 'm2', message: 'm2' } });
    assert.equal(l.unread, 1);
    l.markHandled(['m2']);
    const acks = ackFrames(sockets[0]);
    assert.equal(acks.length, 2);
    assert.deepEqual(acks[1].messageIds, ['m2']);
    l.stop();
  });

  it('a message with no envelope id is readable without acking (nothing to ack)', () => {
    const { l, sockets } = listeningWith([]);
    sockets[0]._message({ type: 'new_message', message: { id: 'x', message: 'no envelope id' } });
    assert.equal(l.unread, 1);
    l.markRead();
    assert.equal(l.unread, 0);
    assert.equal(ackFrames(sockets[0]).length, 0);
    l.stop();
  });
});

/*
 * #1108, half two — an inbox nobody drains still has a ceiling.
 *
 * `medusa-wake` skips a session whose engine has no wake profile, forever and
 * by design: guessing an engine's idle signature is the false-idle hazard that
 * module exists to prevent. So no consumer ever reports that session's mail
 * handled, nothing ever ACKs it, and its inbox is append-only for the life of
 * the workspace id. `maxInbox` is not a drain — it drops the oldest entry
 * locally while the Hub keeps its durable copy and re-floods on the next
 * reconnect.
 *
 * The boundary this must not cross: only a SYSTEM broadcast may be drained. A
 * peer-to-peer message has a sender waiting on it and the switchboard's rule is
 * that the initiator closes the loop, so expiring one would close somebody
 * else's exchange silently. The property keyed on is the envelope's
 * `from === 'system'` rather than anything in the payload, which any peer can
 * write. That `from` is trustworthy because TANGLECLAW fills it — the Bridge
 * copies what its caller supplies, while `/medusa/send` reads only `to` and
 * `message` and `lib/medusa.js#sendMessage` uses the sending listener's own
 * workspace id (pinned in `test/api-medusa.test.js`).
 */
describe('MedusaListener — the system-broadcast drain (#1108)', () => {
  /**
   * Parse a socket's outbound `ack` frames.
   * @param {FakeWebSocket} socket - The fake socket.
   * @returns {Array<{type: string, messageIds: string[]}>} Ack frames, in order.
   */
  function ackFrames(socket) {
    return socket.sent.map((s) => JSON.parse(s)).filter((f) => f.type === 'ack');
  }

  /**
   * Every envelope id this socket has ACKed, across all frames.
   * @param {FakeWebSocket} socket - The fake socket.
   * @returns {string[]} Acked ids.
   */
  function ackedIds(socket) {
    return ackFrames(socket).flatMap((f) => f.messageIds);
  }

  /** Start and register a listener. @returns {{l: MedusaListener, sockets: FakeWebSocket[]}} */
  function listening() {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-unprofiled', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-unprofiled' });
    return { l, sockets };
  }

  /**
   * Deliver a broadcast in the shape `sendSystemMessage` produces.
   * @param {FakeWebSocket} socket - The fake socket.
   * @param {string} id - Envelope id.
   * @param {string} [doc] - Doc name carried in the payload.
   * @returns {void}
   */
  function deliverSystem(socket, id, doc = 'BOARD') {
    socket._message({
      type: 'new_message',
      messageId: id,
      message: {
        id, from: 'system', to: 'ws-unprofiled',
        message: JSON.stringify({ type: 'system', event: 'shared_doc_updated', doc })
      }
    });
  }

  /**
   * Deliver a peer-to-peer message — one with a sender waiting on a reply.
   * @param {FakeWebSocket} socket - The fake socket.
   * @param {string} id - Envelope id.
   * @returns {void}
   */
  function deliverPeer(socket, id) {
    socket._message({
      type: 'new_message',
      messageId: id,
      message: { id, from: 'ws-a-real-peer', to: 'ws-unprofiled', message: 'are you there?' }
    });
  }

  afterEach(() => { _setSystemMessageRetention(SYSTEM_MESSAGE_RETENTION); });

  it('bounds an inbox that nothing ever drains', () => {
    _setSystemMessageRetention(3);
    const { l, sockets } = listening();
    for (let i = 0; i < 50; i++) deliverSystem(sockets[0], `s${i}`);

    assert.equal(l.inbox.length, 3,
      'nothing here ever reports a message handled — the cap is the only ceiling');
    assert.equal(l.unread, 3,
      'a badge counting mail that no longer exists is a count nothing can explain');
    l.stop();
  });

  it('drains the OLDEST and keeps the newest — the freshest change is the one worth having', () => {
    _setSystemMessageRetention(2);
    const { l, sockets } = listening();
    for (const id of ['s1', 's2', 's3', 's4']) deliverSystem(sockets[0], id);

    assert.deepEqual(l.inbox.map((m) => m.id), ['s3', 's4']);
    l.stop();
  });

  it('ACKs what it drains, so the Hub stops re-flooding it', () => {
    // This is the whole difference from `maxInbox`, which drops locally and
    // leaves the durable copy queued: the message comes straight back on the
    // next reconnect and the inbox is unbounded again through a second door.
    _setSystemMessageRetention(1);
    const { l, sockets } = listening();
    for (const id of ['s1', 's2', 's3']) deliverSystem(sockets[0], id);

    // De-duplicated: `_flushAcks` re-sends every id still awaiting the Hub's
    // `ack_response`, and this fake never answers, so an id legitimately
    // appears in more than one frame. What matters is which ids were ACKed.
    assert.deepEqual([...new Set(ackedIds(sockets[0]))].sort(), ['s1', 's2'],
      'a drained message must stop existing, not stop being visible');
    assert.ok(!ackedIds(sockets[0]).includes('s3'),
      'and the message still in the inbox must stay queued Hub-side, un-ACKed');
    l.stop();
  });

  it('NEVER drains a peer message — the initiator closes the loop, not the cap', () => {
    // The assertion that pins the boundary. A peer is blocked on this reply;
    // expiring it closes their exchange without them knowing.
    _setSystemMessageRetention(1);
    const { l, sockets } = listening();
    deliverPeer(sockets[0], 'p1');
    for (let i = 0; i < 20; i++) deliverSystem(sockets[0], `s${i}`);

    const froms = l.inbox.map((m) => m.from);
    assert.ok(froms.includes('ws-a-real-peer'),
      'a peer\'s unanswered message survives any volume of broadcast');
    assert.ok(!ackedIds(sockets[0]).includes('p1'),
      'and is never ACKed out of the Hub behind its sender\'s back');
    l.stop();
  });

  it('does not count peer messages toward the system cap', () => {
    // Counting them would let a peer conversation evict the broadcasts, and a
    // burst of broadcasts evict itself early — the cap must describe one
    // population, not two.
    _setSystemMessageRetention(3);
    const { l, sockets } = listening();
    for (const id of ['p1', 'p2', 'p3', 'p4']) deliverPeer(sockets[0], id);
    for (const id of ['s1', 's2', 's3']) deliverSystem(sockets[0], id);

    assert.equal(l.inbox.filter((m) => m.from === 'system').length, 3,
      'three system messages against a cap of three is at the cap, not over it');
    assert.equal(l.inbox.filter((m) => m.from !== 'system').length, 4,
      'and every peer message is still there');
    l.stop();
  });

  it('keys on the envelope sender, not on the payload a peer can write', () => {
    _setSystemMessageRetention(1);
    const { l, sockets } = listening();
    sockets[0]._message({
      type: 'new_message',
      messageId: 'forged',
      message: {
        id: 'forged', from: 'ws-a-real-peer',
        message: JSON.stringify({ type: 'system', event: 'shared_doc_updated', doc: 'BOARD' })
      }
    });
    for (const id of ['s1', 's2']) deliverSystem(sockets[0], id);

    assert.ok(l.inbox.some((m) => m.id === 'forged'),
      'a peer typing "type":"system" into its body must not make its own message expirable');
    l.stop();
  });

  it('a retention of 0 keeps everything — the cap is disableable, and off is off', () => {
    _setSystemMessageRetention(0);
    const { l, sockets } = listening();
    for (let i = 0; i < 30; i++) deliverSystem(sockets[0], `s${i}`);

    assert.equal(l.inbox.length, 30);
    assert.equal(ackedIds(sockets[0]).length, 0);
    l.stop();
  });

  it('bounds the unconfirmed-ack set, so an unanswering Hub cannot reproduce the leak elsewhere', () => {
    // The drain adds one id per arrival on exactly the sessions with no consumer,
    // and ids leave `_ackAwaiting` only on a Hub `ack_response` this fake never
    // sends. Unbounded, that is #1108's end state one collection over, with
    // `_flushAcks` re-sending the whole set every time.
    _setSystemMessageRetention(1);
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-unprofiled', maxInbox: 5, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-unprofiled' });
    for (let i = 0; i < 40; i++) deliverSystem(sockets[0], `s${i}`);

    assert.ok(l._ackAwaiting.size <= 5,
      'every other collection on the receive path is capped; this one was not');
    const last = ackFrames(sockets[0]).at(-1);
    assert.ok(last.messageIds.length <= 5,
      'and the frame it sends must not grow with the number of messages ever drained');
    l.stop();
  });

  it('an evicted ack id leaves its message queued Hub-side rather than being re-ACKed forever', () => {
    // The cost of the bound, stated as a test: eviction is allowed precisely
    // because the at-least-once contract already covers it.
    _setSystemMessageRetention(1);
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-unprofiled', maxInbox: 2, wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-unprofiled' });
    for (let i = 0; i < 10; i++) deliverSystem(sockets[0], `s${i}`);

    const last = ackFrames(sockets[0]).at(-1);
    assert.ok(!last.messageIds.includes('s0'),
      'the oldest unconfirmed id is the one a responsive Hub would have answered by now');
    l.stop();
  });

  it('ships with a cap that is actually a ceiling, and a distinct one', () => {
    // The call site's policy argument is code. Stated as a RELATION rather than
    // a number, because the number was re-decided once already (#1108 review:
    // 20 sat below the 43 documents this install's largest group holds, so it
    // bound the ordinary case instead of backstopping it) and a test asserting
    // a literal would have to be re-decided alongside it. What must stay true:
    // it bounds something, and it is not a second name for the memory bound —
    // if it reached `maxInbox` the drain would never fire before the silent
    // local shift already did. How much headroom it leaves over a real group's
    // document count is a fact about the install, recorded where it was
    // measured, in the constant's own JSDoc.
    assert.ok(SYSTEM_MESSAGE_RETENTION > 0,
      'a cap of zero disables the drain, and every test above would measure a seam nothing reaches');
    assert.ok(SYSTEM_MESSAGE_RETENTION < DEFAULT_MAX_INBOX,
      'a cap at or above maxInbox never fires — the memory shift gets there first, silently');
    const { l, sockets } = listening();
    for (let i = 0; i < SYSTEM_MESSAGE_RETENTION + 5; i++) deliverSystem(sockets[0], `s${i}`);
    assert.equal(l.inbox.length, SYSTEM_MESSAGE_RETENTION,
      'the shipped default must be the one that applies with no seam touched');
    l.stop();
  });
});

/**
 * The message Node 22's built-in `WebSocket` reports when a socket still
 * CONNECTING is closed — the error line #2370's log shows at the reconnect.
 */
const CLOSED_BEFORE_ESTABLISHED = 'Connection was closed before it was established.';

/**
 * A fake that closes the way Node 22's built-in `WebSocket` was measured to:
 * `close()` on a socket still CONNECTING dispatches `error` synchronously,
 * inside the `close()` call, before the call returns. An OPEN socket closes
 * quietly, as the base fake does. An optional probe runs at the start of
 * `close()`, so a test can record what the listener held when it closed this
 * socket.
 */
class SyncErrorOnCloseWebSocket extends FakeWebSocket {
  /**
   * @param {string} url - The Bridge URL the listener asked for.
   * @param {(socket: SyncErrorOnCloseWebSocket) => void} [onCloseProbe] - Called first in `close()`.
   */
  constructor(url, onCloseProbe) {
    super(url);
    this._onCloseProbe = onCloseProbe || null;
    /** @type {number} How many times `close()` was called. */
    this.closeCalls = 0;
  }

  /**
   * Close the socket; a CONNECTING socket reports its own closing as an error,
   * synchronously.
   * @returns {void}
   */
  close() {
    this.closeCalls += 1;
    if (this._onCloseProbe) this._onCloseProbe(this);
    const wasConnecting = this.readyState === READY.CONNECTING;
    if (wasConnecting) this._fire('error', { message: CLOSED_BEFORE_ESTABLISHED });
    this.readyState = READY.CLOSED;
  }
}

describe('a reconnect never replaces a registered socket (#2370)', () => {
  // #2370: after a Hub outage the listener reconnected and registered, then
  // tore down that working connection one backoff step later. Two causes, both
  // fixed: closing a superseded socket while it was still `this._ws` let its
  // synchronous "closed before established" error through the identity guard,
  // which armed a fresh reconnect timer; and `registered` left that timer armed.
  // `mock.timers` drives every timeout, so nothing here waits on real time.

  const BASE = 1000;
  const DEADLINE = 5000;

  /**
   * Build a listener whose sockets close as Node 22's do, recording for each
   * socket whether the listener still held it when it was closed.
   * @returns {{l: MedusaListener, sockets: SyncErrorOnCloseWebSocket[], heldAtClose: boolean[]}}
   */
  function build() {
    const sockets = [];
    const heldAtClose = [];
    let l = null;
    const factory = (url) => {
      const s = new SyncErrorOnCloseWebSocket(url, (sock) => { heldAtClose.push(l._ws === sock); });
      sockets.push(s);
      return s;
    };
    l = new MedusaListener({
      workspaceId: 'ws-2370', backoffBaseMs: BASE, handshakeTimeoutMs: DEADLINE,
      // This describe block is about superseded-socket reconnect behavior, not
      // the heartbeat-ack deadline (#1364) — none of these sockets ever send a
      // heartbeat_ack, and some tests here tick past many backoff steps, which
      // the default ack deadline (heartbeatMs * 3) would otherwise trip first.
      // Sized to outlast every tick this block performs.
      heartbeatAckTimeoutMs: 10_000_000,
      wsFactory: factory
    });
    return { l, sockets, heldAtClose };
  }

  /**
   * Total of every backoff step up to the cap, so one tick passes any reconnect
   * the listener could have armed.
   * @returns {number} Milliseconds.
   */
  function pastEveryBackoffStep() {
    let total = 0;
    for (let step = BASE; step < 30000; step *= 2) total += step;
    return total + 30000 + 1;
  }

  it('reconnecting closes the superseded socket without arming another reconnect, and the new socket stays', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { l, sockets } = build();
    l.start();
    sockets[0]._errorEvent('Received network error or non-101 status code.');
    const asyncError = l.lastError;
    t.mock.timers.tick(BASE);
    assert.equal(sockets.length, 2, 'the scheduled reconnect opened a second socket');
    assert.equal(l._reconnectTimer, null, 'closing the superseded socket must not arm another reconnect');
    assert.equal(l.state, 'connecting');
    assert.equal(l.lastError, asyncError, 'the superseded socket\'s own closing must not overwrite lastError');

    sockets[1]._open();
    sockets[1]._message({ type: 'registered', workspaceId: 'ws-2370' });
    t.mock.timers.tick(pastEveryBackoffStep());
    assert.equal(sockets.length, 2, 'no reconnect may replace the registered socket');
    assert.equal(l._ws, sockets[1]);
    assert.equal(sockets[1].readyState, READY.OPEN);
    assert.equal(sockets[1].closeCalls, 0);
    assert.equal(l.state, 'listening');
    l.stop();
  });

  it('a missed handshake deadline keeps HANDSHAKE_TIMEOUT, closes a detached socket and reconnects once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { l, sockets, heldAtClose } = build();
    l.start();
    t.mock.timers.tick(DEADLINE);
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.HANDSHAKE_TIMEOUT,
      'the abandoned socket\'s synchronous error must not overwrite the deadline\'s code');
    assert.deepEqual(heldAtClose, [false], 'the socket is detached before it is closed');
    assert.equal(l.state, 'error');
    t.mock.timers.tick(BASE);
    assert.equal(sockets.length, 2, 'exactly one reconnect follows the deadline');
    l.stop();
  });

  it('stop() detaches a connecting socket before closing it (probe only: stop already ignores its error)', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { l, sockets, heldAtClose } = build();
    l.start();
    l.stop();
    assert.deepEqual(heldAtClose, [false], 'the socket is detached before it is closed');
    assert.equal(l.state, 'off');
    assert.equal(l.lastError, null);
    assert.equal(l._reconnectTimer, null);
    t.mock.timers.tick(pastEveryBackoffStep());
    assert.equal(sockets.length, 1);
  });

  it('registering cancels a reconnect an earlier failure left pending', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { l, sockets } = build();
    l.start();
    sockets[0]._open();
    sockets[0]._errorEvent('transient');
    assert.ok(l._reconnectTimer, 'precondition: the error armed a reconnect');
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-2370' });
    assert.equal(l._reconnectTimer, null, 'registered must cancel the pending reconnect');
    t.mock.timers.tick(BASE + 2 * BASE + 1);
    assert.equal(sockets.length, 1);
    assert.equal(l._ws, sockets[0]);
    assert.equal(sockets[0].readyState, READY.OPEN);
    assert.equal(l.state, 'listening');
    l.stop();
  });
});

describe('a silent Bridge missing heartbeat_ack is detected and reconnected (#1364)', () => {
  // A Bridge that keeps the socket OPEN but stops answering
  // `listener_heartbeat` with `heartbeat_ack` leaves `_onMessage`'s tolerant
  // heartbeat_ack/pong case with nothing to report — the connection looks
  // alive with nothing behind it, the same shape #1131 fixed one layer up for
  // a Bridge that never answers `registered`. `mock.timers` drives every
  // timeout deterministically; nothing here waits on real time (#1205).

  /**
   * Build and register a listener against a fresh FakeWebSocket pair.
   * @param {{factory: Function, heartbeatMs?: number, heartbeatAckTimeoutMs?: number}} opts - Build options.
   * @returns {MedusaListener} The registered listener.
   */
  function registeredListener({ factory, heartbeatMs = 10, heartbeatAckTimeoutMs } = {}) {
    const l = new MedusaListener({
      workspaceId: 'ws-1364', heartbeatMs, heartbeatAckTimeoutMs, backoffBaseMs: 1000, wsFactory: factory
    });
    return l;
  }

  it('transitions out of listening with HEARTBEAT_TIMEOUT once the missed-heartbeat window elapses with no ack', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { factory, sockets } = makeFactory();
    const l = registeredListener({ factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1364' });
    assert.equal(l.state, 'listening');
    t.mock.timers.tick(l.heartbeatAckTimeoutMs); // default: heartbeatMs * 3, no ack ever arrives
    assert.equal(l.lastErrorCode, LISTENER_ERROR_CODES.HEARTBEAT_TIMEOUT);
    assert.equal(l.state, 'error');
    l.stop();
  });

  it('each heartbeat_ack pushes the deadline out, so a Bridge that keeps answering never times out', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { factory, sockets } = makeFactory();
    const l = registeredListener({ factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1364' });
    const deadline = l.heartbeatAckTimeoutMs;
    for (let step = 0; step < 4; step += 1) {
      t.mock.timers.tick(deadline - 1);
      assert.equal(l.state, 'listening', `still listening before deadline, step ${step}`);
      sockets[0]._message({ type: 'heartbeat_ack', timestamp: step });
    }
    assert.equal(l.lastErrorCode, null);
    assert.equal(sockets.length, 1, 'never reconnected');
    l.stop();
  });

  it('abandons the silent socket (detached before close) and reconnects exactly once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { factory, sockets } = makeFactory();
    const l = registeredListener({ factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1364' });
    t.mock.timers.tick(l.heartbeatAckTimeoutMs);
    assert.equal(sockets[0].readyState, READY.CLOSED, 'the silent socket is closed');
    assert.equal(l._ws, null, 'the abandoned socket is detached before close, same as the handshake deadline');
    t.mock.timers.tick(l.backoffBaseMs);
    assert.equal(sockets.length, 2, 'exactly one reconnect follows the deadline');
    l.stop();
  });

  it('stop() during the silent window suppresses the timeout', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { factory, sockets } = makeFactory();
    const l = registeredListener({ factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1364' });
    l.stop();
    t.mock.timers.tick(l.heartbeatAckTimeoutMs * 5);
    assert.equal(l.lastErrorCode, null);
    assert.equal(sockets.length, 1);
  });

  it('honors an explicit heartbeatAckTimeoutMs override rather than deriving one from heartbeatMs', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { factory, sockets } = makeFactory();
    const l = registeredListener({ factory, heartbeatMs: 10, heartbeatAckTimeoutMs: 5000 });
    assert.equal(l.heartbeatAckTimeoutMs, 5000);
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-1364' });
    t.mock.timers.tick(30); // past the derived default (heartbeatMs * 3) but well under the override
    assert.equal(l.state, 'listening');
    assert.equal(l.lastErrorCode, null);
    l.stop();
  });
});

describe('MedusaListener — hub.version_updated (#2956)', () => {
  const medusa = require('../lib/medusa');

  it('fans a hub.version_updated frame out through lib/medusa.js#applyHubVersionUpdate, to every subscriber registered via onHubVersionUpdated', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-2956', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-2956' });
    const seen = [];
    const unsubscribe = medusa.onHubVersionUpdated((payload) => seen.push(payload));
    try {
      sockets[0]._message({ type: 'hub.version_updated', gitSha: 'deadbeef', version: '1.2.3' });
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0], { type: 'hub.version_updated', gitSha: 'deadbeef', version: '1.2.3' });
    } finally {
      unsubscribe();
      l.stop();
    }
  });

  it('a hub.version_updated frame with no subscribers registered is a no-op, never a throw', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-2956b', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-2956b' });
    assert.doesNotThrow(() => sockets[0]._message({ type: 'hub.version_updated', gitSha: 'deadbeef' }));
    assert.equal(l.lastErrorCode, null, 'read as a recognized frame, not a malformed one');
    l.stop();
  });

  it('one throwing subscriber does not stop the others, and does not reach the listener as a failure', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-2956c', wsFactory: factory });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-2956c' });
    let secondCalled = false;
    const un1 = medusa.onHubVersionUpdated(() => { throw new Error('boom'); });
    const un2 = medusa.onHubVersionUpdated(() => { secondCalled = true; });
    try {
      assert.doesNotThrow(() => sockets[0]._message({ type: 'hub.version_updated', gitSha: 'deadbeef' }));
      assert.equal(secondCalled, true);
      assert.equal(l.lastErrorCode, null);
    } finally {
      un1(); un2();
      l.stop();
    }
  });
});

describe('MedusaListener — the registered handshake can also carry version/gitSha/capabilities (#2956)', () => {
  const medusa = require('../lib/medusa');

  it('forwards the registered frame through applyHubVersionUpdate when it carries gitSha', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-2956d', wsFactory: factory });
    l.start();
    sockets[0]._open();
    const seen = [];
    const unsubscribe = medusa.onHubVersionUpdated((payload) => seen.push(payload));
    try {
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-2956d', gitSha: 'cafef00d', version: '2.0.0', capabilities: ['idempotency'] });
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0], { type: 'registered', workspaceId: 'ws-2956d', gitSha: 'cafef00d', version: '2.0.0', capabilities: ['idempotency'] });
    } finally {
      unsubscribe();
      l.stop();
    }
  });

  it('forwards when the frame carries ONLY capabilities (no version/gitSha)', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-2956e', wsFactory: factory });
    l.start();
    sockets[0]._open();
    const seen = [];
    const unsubscribe = medusa.onHubVersionUpdated((payload) => seen.push(payload));
    try {
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-2956e', capabilities: ['idempotency'] });
      assert.equal(seen.length, 1);
    } finally {
      unsubscribe();
      l.stop();
    }
  });

  it('a plain registered frame with none of the three fields forwards nothing (the ordinary case, every reconnect)', () => {
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-2956f', wsFactory: factory });
    l.start();
    sockets[0]._open();
    const seen = [];
    const unsubscribe = medusa.onHubVersionUpdated((payload) => seen.push(payload));
    try {
      sockets[0]._message({ type: 'registered', workspaceId: 'ws-2956f' });
      assert.equal(seen.length, 0);
    } finally {
      unsubscribe();
      l.stop();
    }
  });

  it('still enters listening/clears backoff/starts the heartbeat as before, whether or not the frame carries version info', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { factory, sockets } = makeFactory();
    const l = new MedusaListener({ workspaceId: 'ws-2956g', wsFactory: factory, heartbeatMs: 10 });
    l.start();
    sockets[0]._open();
    sockets[0]._message({ type: 'registered', workspaceId: 'ws-2956g', gitSha: 'cafef00d' });
    assert.equal(l.state, 'listening');
    assert.equal(l._backoffAttempt, 0);
    l.stop();
  });
});

describe('medusa-registry', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'medusa-reg-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('getWorkspaceId returns null before any mint', () => {
    assert.equal(registry.getWorkspaceId(tmpDir, 42), null);
  });

  it('ensureWorkspaceId mints a valid <slug>-<hex> id', () => {
    const id = registry.ensureWorkspaceId(tmpDir, 42, 'My Project!');
    assert.match(id, /^my-project-[0-9a-f]{8}$/);
  });

  it('ensureWorkspaceId reuses the same id on a second call (persistence)', () => {
    const first = registry.ensureWorkspaceId(tmpDir, 42, 'proj');
    const second = registry.ensureWorkspaceId(tmpDir, 42, 'proj');
    assert.equal(first, second);
    // getWorkspaceId reads it back from disk.
    assert.equal(registry.getWorkspaceId(tmpDir, 42), first);
  });

  it('id survives a simulated restart (fresh read from disk)', () => {
    const id = registry.ensureWorkspaceId(tmpDir, 7, 'proj');
    // No in-memory cache — a fresh getWorkspaceId reads the persisted file.
    assert.equal(registry.getWorkspaceId(tmpDir, 7), id);
    // Persisted at the documented path.
    const file = path.join(tmpDir, '.tangleclaw', 'medusa', 'registry.json');
    assert.ok(fs.existsSync(file));
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data['7'].workspaceId, id);
  });

  it('distinct sessions get distinct ids', () => {
    const a = registry.ensureWorkspaceId(tmpDir, 1, 'proj');
    const b = registry.ensureWorkspaceId(tmpDir, 2, 'proj');
    assert.notEqual(a, b);
  });

  it('slugifies a name with no alphanumerics to a workspace fallback', () => {
    const id = registry.ensureWorkspaceId(tmpDir, 3, '!!!');
    assert.match(id, /^workspace-[0-9a-f]{8}$/);
  });

  it('forgetWorkspace removes an entry and returns true; false when absent', () => {
    registry.ensureWorkspaceId(tmpDir, 5, 'proj');
    assert.equal(registry.forgetWorkspace(tmpDir, 5), true);
    assert.equal(registry.getWorkspaceId(tmpDir, 5), null);
    assert.equal(registry.forgetWorkspace(tmpDir, 5), false);
  });

  it('treats a corrupt registry.json as empty (no throw)', () => {
    const dir = path.join(tmpDir, '.tangleclaw', 'medusa');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'registry.json'), '{ not valid json', 'utf8');
    assert.doesNotThrow(() => {
      assert.equal(registry.getWorkspaceId(tmpDir, 1), null);
    });
    // And still mints fresh over the corrupt file.
    const id = registry.ensureWorkspaceId(tmpDir, 1, 'proj');
    assert.match(id, /^proj-[0-9a-f]{8}$/);
  });
});
