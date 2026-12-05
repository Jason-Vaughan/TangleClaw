'use strict';

/**
 * Shared test-only fixtures for the Medusa service-layer/route test files
 * split out of the former test/api-medusa.test.js monolith (#3491):
 * Bridge-probe transport stand-ins, a minimal fake WebSocket matching what
 * MedusaListener drives, and a minimal fake Medusa Bridge HTTP server. Each
 * split file requires only the named exports it actually uses.
 */

const { beforeEach, afterEach } = require('node:test');
const http = require('node:http');
const medusa = require('../../lib/medusa');

const OPEN = 1;
const CONNECTING = 0;
const CLOSED = 3;

/**
 * Bind a TCP server on loopback, resolving to the server or to null when the
 * port is taken.
 * @param {number} port - Port to bind; 0 lets the OS choose.
 * @returns {Promise<import('node:net').Server|null>}
 */
function _bindLoopback(port) {
  const net = require('node:net');
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/**
 * Find an HTTP port that nothing is listening on, and whose WS neighbour
 * (port + 1, where the Bridge serves its WebSocket) is free too. Both are held
 * at once and then released, so the pair is free at the moment it is read,
 * and only then: any process in a parallel run may be handed it afterwards.
 * So a test uses it only as somewhere for a started listener to dial instead
 * of a real Bridge on this host, never as the thing a verdict depends on.
 * @returns {Promise<number>} The HTTP port of a free pair.
 */
async function _freeBridgePortPair() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const httpSide = await _bindLoopback(0);
    if (!httpSide) continue;
    const port = httpSide.address().port;
    const wsSide = port < 65535 ? await _bindLoopback(port + 1) : null;
    if (wsSide) await new Promise((resolve) => wsSide.close(resolve));
    await new Promise((resolve) => httpSide.close(resolve));
    if (wsSide) return port;
  }
  throw new Error('no free loopback port pair after 20 attempts');
}

/**
 * Transports for the Bridge probe that answer as a host with no Bridge does:
 * the HTTP request and the WS port both refused at once. The real classifier
 * still runs on what they answer; only the network is replaced.
 * @returns {{fetchImpl: Function, connectImpl: Function}}
 */
function _refusingBridgeTransports() {
  const { EventEmitter } = require('node:events');
  const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  return {
    fetchImpl: async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: refused() });
    },
    connectImpl: () => {
      const socket = Object.assign(new EventEmitter(), { destroy() {} });
      process.nextTick(() => socket.emit('error', refused()));
      return socket;
    }
  };
}

/**
 * Transports for the Bridge probe that answer as a healthy Bridge does: its
 * `/health` reports `hissing` and its WS port accepts.
 * @returns {{fetchImpl: Function, connectImpl: Function}}
 */
function _acceptingBridgeTransports() {
  const { EventEmitter } = require('node:events');
  return {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ status: 'hissing' }) }),
    connectImpl: () => {
      const socket = Object.assign(new EventEmitter(), { destroy() {} });
      process.nextTick(() => socket.emit('connect'));
      return socket;
    }
  };
}

/**
 * Make every Bridge probe the server runs use the given transports, until the
 * returned function restores the real probe. The server calls the probe
 * through the module object, so wrapping the export reaches it.
 * @param {{fetchImpl: Function, connectImpl: Function}} transports
 * @returns {() => void} Restores the real probe.
 */
function _probeBridgeWith(transports) {
  const realCheck = medusa.checkBridgeHealth;
  medusa.checkBridgeHealth = (options = {}) => realCheck({ ...options, ...transports });
  return () => { medusa.checkBridgeHealth = realCheck; };
}

/** Minimal fake WebSocket matching what MedusaListener drives (test seam). */
class FakeWS {
  /** @param {string} url - Requested URL. */
  constructor(url) {
    this.url = url;
    this.readyState = CONNECTING;
    /** @type {string[]} */
    this.sent = [];
    this._h = Object.create(null);
  }

  /**
   * @param {string} t - Event type.
   * @param {(e: object) => void} h - Handler.
   * @returns {void}
   */
  addEventListener(t, h) {
    (this._h[t] || (this._h[t] = [])).push(h);
  }

  /** @param {string} d - Serialized frame. @returns {void} */
  send(d) {
    this.sent.push(d);
  }

  /** @returns {void} */
  close() {
    this.readyState = CLOSED;
  }

  /**
   * @param {string} t - Event type.
   * @param {object} e - Event payload.
   * @returns {void}
   */
  _fire(t, e) {
    for (const h of this._h[t] || []) h(e);
  }

  /** @returns {void} */
  _open() {
    this.readyState = OPEN;
    this._fire('open', {});
  }

  /** @param {object} obj - Inbound frame object. @returns {void} */
  _recv(obj) {
    this._fire('message', { data: JSON.stringify(obj) });
  }
}


/**
 * A minimal fake Medusa Bridge HTTP server keyed to the verify-api shapes
 * (2026-07-10, loops re-probed 2026-07-13, close/read mirrored from Bridge
 * source 2026-07-14): `POST /messages/direct` → received / queued /
 * 404-not-found; `GET /workspaces` → a roster; `POST /loops` → a 201 loop
 * object in `state: initiated` (the Bridge delivers the loopInvite itself
 * since Medusa PR #48); `GET /loops/:id` → the stored loop or 404;
 * `POST /loops/:id/close` → initiator-only (403), already-complete/halted →
 * 400, else `complete` with the closeSignal recorded. Records every send and
 * loop-open body so tests can assert the truthful `from`/`initiator` and that
 * a rejected call never reached the Bridge. `loopStore` (id → loop object) is
 * exposed so tests can force states (`halted`, rounds) directly.
 * @returns {{server: import('node:http').Server, received: object[], loops: object[], loopStore: Map<string, object>, setRoster: (r: object[]) => void}}
 */
function makeFakeBridge() {
  /** @type {object[]} */
  const received = [];
  /** @type {object[]} */
  const loops = [];
  /** @type {Map<string, object>} */
  const loopStore = new Map();
  // Every send this fake Bridge has committed under an idempotencyKey (#2347),
  // keyed by that string: a resend under the SAME key replays the SAME id
  // when `{to, message}` is unchanged, and is refused (409
  // IDEMPOTENCY_KEY_CONFLICT) when either differs -- mirroring the real Hub's
  // own idempotency contract (Jason-Vaughan/Medusa#67/#69).
  const idempotencyStore = new Map();
  let nextIdempotentId = 0;
  /** @type {object[]} */
  let roster = [
    { id: 'live-ws', name: 'Live', listener: { active: true }, connected: true },
    { id: 'offline-ws', name: 'Offline', listener: { active: false }, connected: false }
  ];
  /** @param {import('node:http').ServerResponse} res @param {number} code @param {object} obj @returns {void} */
  const json = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      if (req.method === 'POST' && req.url === '/messages/direct') {
        received.push(body);
        if (body.idempotencyKey) {
          const prior = idempotencyStore.get(body.idempotencyKey);
          if (prior && (prior.to !== body.to || prior.message !== body.message)) {
            return json(res, 409, { error: 'idempotencyKey was already used for a different message', code: 'IDEMPOTENCY_KEY_CONFLICT' });
          }
          if (prior) {
            return json(res, 200, { success: true, status: prior.status, id: prior.id, replayed: true, message: 'Replayed: already sent under this key.' });
          }
        }
        const commit = (status, id) => {
          if (body.idempotencyKey) idempotencyStore.set(body.idempotencyKey, { to: body.to, message: body.message, status, id });
        };
        if (body.to === 'offline-ws') {
          const id = body.idempotencyKey ? `q-idem-${++nextIdempotentId}` : 'q-1';
          commit('queued', id);
          return json(res, 200, { success: true, status: 'queued', id, message: 'Workspace offline. Message queued in Hub inbox.' });
        }
        if (body.to === 'live-ws' || roster.some((w) => w.id === body.to)) {
          const id = body.idempotencyKey ? `r-idem-${++nextIdempotentId}` : 'r-1';
          commit('received', id);
          return json(res, 200, { success: true, status: 'received', id, message: 'Delivered over WebSocket.' });
        }
        // Mirror the real Bridge: unknown target → 404 not-found (a real failure).
        return json(res, 404, { error: `Peer/Workspace ${body.to} not found.` });
      }
      if (req.method === 'GET' && req.url.startsWith('/messages/receipts/')) {
        const key = decodeURIComponent(req.url.slice('/messages/receipts/'.length));
        const prior = idempotencyStore.get(key);
        if (!prior) return json(res, 404, { error: 'No message under that idempotency key' });
        return json(res, 200, { id: prior.id, status: prior.status, to: prior.to });
      }
      if (req.method === 'GET' && req.url === '/workspaces') {
        return json(res, 200, { count: roster.length, workspaces: roster, telemetry: {} });
      }
      if (req.method === 'POST' && req.url === '/loops') {
        // Mirror the real Bridge's participant check (live probe 2026-07-13).
        // A TC-minted id that is not on the roster is a ROTATED handle — the
        // Bridge cannot tell that from an absent peer and 404s either way.
        const staleHandle = /-[0-9a-f]{8}$/.test(String(body.target || ''))
          && !roster.some((w) => w.id === body.target);
        if (body.target === 'ghost-ws' || staleHandle) {
          return json(res, 404, { error: 'Initiator or target workspace not found' });
        }
        loops.push(body);
        const loop = {
          id: `loop-${loops.length}`,
          initiator: body.initiator,
          target: body.target,
          task: body.task,
          doneCriteria: body.doneCriteria,
          mode: body.mode,
          guards: body.guards,
          round: 0,
          state: 'initiated',
          closeSignal: null,
          createdAt: '2026-07-13T00:00:00.000Z'
        };
        loopStore.set(loop.id, loop);
        return json(res, 201, loop);
      }
      const loopMatch = req.url.match(/^\/loops\/([^/]+)(?:\/(close|message))?$/);
      if (loopMatch) {
        const loop = loopStore.get(decodeURIComponent(loopMatch[1]));
        if (!loop) return json(res, 404, { error: `Loop ${loopMatch[1]} not found` });
        if (!loopMatch[2] && req.method === 'GET') {
          return json(res, 200, loop);
        }
        if (loopMatch[2] === 'close' && req.method === 'POST') {
          // Mirrors the real close handler (Bridge source, 2026-07-14).
          if (!body.from || !body.closeSignal) {
            return json(res, 400, { error: 'Missing required close fields (from, closeSignal)' });
          }
          if (body.from !== loop.initiator) {
            return json(res, 403, { error: 'Only the initiator may close the loop.' });
          }
          if (loop.state === 'complete' || loop.state === 'halted') {
            return json(res, 400, { error: `Loop is already in ${loop.state} state` });
          }
          loop.state = 'complete';
          loop.closeSignal = body.closeSignal;
          return json(res, 200, { success: true, loopState: loop.state, closeSignal: loop.closeSignal });
        }
        if (loopMatch[2] === 'message' && req.method === 'POST') {
          // Mirrors the real message/round handler (api-notes-medusa.md §T4):
          // the initiator may post only after the target responds; posting
          // while `initiated` is 400. A post from the initiator advances
          // `responded → continue` (round++), the maxRounds guard auto-halting.
          if (!body.from || typeof body.message !== 'string' || !body.message) {
            return json(res, 400, { error: 'Missing required message fields (from, message)' });
          }
          if (loop.state === 'complete' || loop.state === 'halted') {
            return json(res, 400, { error: `Loop is already in ${loop.state} state` });
          }
          if (body.from === loop.initiator && loop.state === 'initiated') {
            return json(res, 400, { error: 'Initiated loop expects target response first' });
          }
          loop.round = (loop.round || 0) + 1;
          loop.state = body.from === loop.initiator ? 'continue' : 'responded';
          const maxRounds = loop.guards && loop.guards.maxRounds;
          if (maxRounds && loop.round >= maxRounds) loop.state = 'halted';
          return json(res, 200, { success: true, loopState: loop.state, round: loop.round, messageId: `msg-${loop.round}`, delivered: true });
        }
      }
      return json(res, 404, { error: 'unmatched' });
    });
  });
  return { server, received, loops, loopStore, setRoster: (r) => { roster = r; }, idempotencyStore };
}

/**
 * Register the file-wide bridge-probe-generation reset every split file
 * needs (#1009 R-Gate Round 2): a probe that resolves after the cache has
 * been reset discards its result instead of writing it, so this must run
 * before AND after every test to guarantee a straggling background probe
 * from test N can never be observed by test N+1.
 * @returns {void}
 */
function installBridgeProbeReset() {
  beforeEach(() => {
    medusa._resetBridgeProbe();
  });
  afterEach(() => {
    medusa._resetBridgeProbe();
  });
}

module.exports = {
  OPEN,
  CONNECTING,
  CLOSED,
  FakeWS,
  makeFakeBridge,
  _bindLoopback,
  _freeBridgePortPair,
  _refusingBridgeTransports,
  _acceptingBridgeTransports,
  _probeBridgeWith,
  installBridgeProbeReset
};
