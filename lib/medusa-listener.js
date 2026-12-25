'use strict';

/**
 * Per-session Medusa Bridge WebSocket listener (MED-2K9P Chunk 01).
 *
 * A `MedusaListener` is an in-TC-server WebSocket client that registers a
 * workspace against the Medusa Bridge, receives inbound messages (both the
 * post-`registered` offline-queue drain and live pushes), keeps its presence
 * fresh with periodic `listener_heartbeat` frames, and exposes an observable
 * state machine plus an in-memory inbox. It owns the WS connection ONLY — no
 * HTTP, no Express, no persistence (that lives in `medusa-registry.js`).
 *
 * The Bridge contract this speaks (verified — see
 * `.prawduct/artifacts/api-notes-medusa.md`):
 *   - client → `{ type:'register', workspaceId }` on open
 *   - server → `{ type:'registered', ... }`, then drains the offline queue FIFO
 *     as `{ type:'new_message', messageId, message:{...} }`, then live pushes
 *     arrive as the same `new_message` envelope
 *   - keepalive: client → `{ type:'listener_heartbeat', status:'active' }`,
 *     server → `{ type:'heartbeat_ack', ... }`
 *   - `{ type:'pong' }` / `{ type:'error', message }` frames are tolerated
 *
 * Trust model is trusted-local loopback — the WS path is unauthenticated at the
 * workspace layer, so the Bridge URL must stay bound to localhost.
 *
 * The `wsFactory` constructor option is the test seam: it defaults to the Node
 * 22 built-in `WebSocket` global, and tests inject a fake so the listener can be
 * exercised with no real networking.
 */

const EventEmitter = require('node:events');
const { createLogger } = require('./logger');
const { validateCodecEnvelope } = require('./medusa-codecs');

const log = createLogger('medusa-listener');

/**
 * @type {string} Default Bridge WebSocket URL (loopback per the trust model).
 * This is the listener's own fallback so it stays independently constructible;
 * in production `lib/medusa.js#resolveBridgeWsUrl` decides the URL and passes it
 * in, so this value is not necessarily what a running listener is using — read
 * `bridgeUrl` on the instance, which every connection-outcome log line carries.
 * NOTE: Medusa serves its WS on the HTTP port + 1 (HTTP `:3009` → WS `:3010`,
 * `medusa-server.js` `protocolPort + 1`). Consumers that know only the HTTP port
 * must add 1 for the WS URL. Verified via live smoke 2026-07-10.
 */
const DEFAULT_BRIDGE_URL = 'ws://localhost:3010';
/** @type {number} Default heartbeat cadence in milliseconds. */
const DEFAULT_HEARTBEAT_MS = 20000;
/**
 * @type {number} Default deadline on the whole register handshake, in ms.
 *
 * Bounds the interval from "we asked for a socket" to "the Bridge answered
 * `registered`". Without it a Bridge that ACCEPTS the WebSocket upgrade and never
 * answers leaves the listener in `connecting` forever: `_onOpen` sends the
 * register frame and nothing else ever fires, so the reconnect loop — which
 * exists precisely to survive a Bridge outage — is never entered, because from
 * the listener's point of view nothing has failed (#1131).
 *
 * Sized against what is actually measurable, not against the other constants: a
 * healthy loopback Bridge answers `register` in single-digit milliseconds, so 10s
 * is three orders of magnitude of headroom for a local service while still being
 * short enough that an operator gets a named diagnosis rather than a wait. The
 * heartbeat interval is NOT a constraint here even though it looks like a sibling
 * — `_startHeartbeat` runs only from `_onRegistered`, so no heartbeat exists
 * during the window this bounds.
 */
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;
/**
 * @type {number} How many missed heartbeat windows the Bridge gets before a
 * silent one is treated as gone (#1364).
 *
 * A Bridge that keeps the TCP/WS connection up but stops answering
 * `listener_heartbeat` with `heartbeat_ack` leaves `_onMessage`'s tolerant
 * `heartbeat_ack`/`pong` case with nothing to report: the socket is still
 * `OPEN`, so nothing closes it, so the reconnect path built to survive an
 * outage is never entered — the same shape #1131 already fixed for a Bridge
 * that never answers `registered` at all, one layer up the handshake. Sized in
 * heartbeat windows rather than a flat timeout so the deadline tracks
 * whatever cadence the listener was constructed with; 3 windows tolerates one
 * dropped frame without flapping on normal network jitter.
 */
const DEFAULT_MISSED_HEARTBEAT_LIMIT = 3;
/** @type {number} Default reconnect backoff base in milliseconds. */
const DEFAULT_BACKOFF_BASE_MS = 1000;
/** @type {number} Maximum reconnect backoff in milliseconds (cap). */
const MAX_BACKOFF_MS = 30000;
/**
 * @type {number} Default cap on the in-memory inbox. Oldest messages are dropped
 * beyond this so an always-on listening session can't grow memory without bound
 * (v1 badge-receive is low-volume; the unread counter is independent of the cap).
 */
const DEFAULT_MAX_INBOX = 500;
/**
 * @type {number} Cap on the un-handled SYSTEM messages one inbox retains.
 *
 * `maxInbox` above bounds memory and nothing else: it drops the oldest entry
 * locally and never ACKs it, so the Hub keeps its durable copy and re-floods on
 * the next reconnect. That is the right call for a peer's message — losing one
 * silently would break an exchange somebody is waiting on — and the wrong one
 * for a broadcast, which is why an inbox nobody drains grew without bound
 * (#1108). This cap is the drain: past it, the oldest system messages are
 * discarded AND ACKed, so they stop existing rather than stopping being visible.
 *
 * Sized against this install rather than estimated: `shared_documents` holds 72
 * docs across 7 groups, and the largest group ("habitat group") holds 43. Since
 * coalescing keeps at most one pending notice per `(doc, reader)`, a reader in
 * that group tops out at 43 — so a cap of 150 leaves room for that group to more
 * than triple before this becomes the binding mechanism instead of the backstop
 * it is meant to be, while staying well under `maxInbox` so it remains a
 * distinct ceiling rather than a second name for the memory bound.
 *
 * Which mechanism actually bounds a given inbox is worth being honest about:
 * for the shared-doc broadcasts that make up every system message today,
 * coalescing is, and this never fires. It exists for what coalescing does not
 * cover — a future system message with no per-key collapse, or a group that
 * outgrows the headroom above. A cap that never fires on today's data is the
 * intended state, not dead code, and the `drained > 1` convergence report stays
 * reachable through a lowered cap.
 */
const SYSTEM_MESSAGE_RETENTION = 150;

/**
 * @type {Readonly<Record<string, string>>} The last thing that went wrong.
 *
 * Mostly that IS why a listener is not listening — but `BRIDGE_ERROR` and
 * `BAD_FRAME` are recorded while the connection is deliberately kept, so the
 * field can carry a code in the `listening` state. Read `state` for whether the
 * listener works and this for what last failed; conflating them is how a surface
 * reports a healthy session as broken over one unreadable frame.
 *
 * `lastError` is a free-text sentence assembled at seven sites, so a consumer
 * wanting to know WHY had to pattern-match English — and #1130 records what that
 * cost: a published `lastError` → bridge-condition mapping drove an entirely
 * wrong port-ownership hypothesis, because two installs in the same bridge
 * condition produced two different strings. The sentence stays, for people; the
 * code is what a surface or a check may key on.
 *
 * Deliberately describes what THIS END observed, never what the Bridge's state
 * is. `CONNECT_FAILED` means the socket never opened, not "the Bridge is down" —
 * naming a remote cause from a local symptom is the misdiagnosis this exists to
 * stop.
 */
const LISTENER_ERROR_CODES = Object.freeze({
  /** The socket could not be created at all (a URL the client refuses). */
  SOCKET_OPEN_FAILED: 'SOCKET_OPEN_FAILED',
  /** The socket reported an error — refused, reset, or a failed upgrade. */
  CONNECT_FAILED: 'CONNECT_FAILED',
  /** The socket closed when we had not asked it to. */
  CLOSED_UNEXPECTEDLY: 'CLOSED_UNEXPECTEDLY',
  /** Connected, but `registered` never arrived inside the deadline (#1131). */
  HANDSHAKE_TIMEOUT: 'HANDSHAKE_TIMEOUT',
  /** The Bridge answered, and what it said was an error frame. */
  BRIDGE_ERROR: 'BRIDGE_ERROR',
  /** The Bridge answered with something this client could not read. */
  BAD_FRAME: 'BAD_FRAME',
  /**
   * Connected and registered, but the Bridge stopped answering
   * `listener_heartbeat` with `heartbeat_ack` for `heartbeatAckTimeoutMs`
   * (#1364) — the connection looked alive with nothing behind it.
   */
  HEARTBEAT_TIMEOUT: 'HEARTBEAT_TIMEOUT',
  /**
   * An explicit `MEDUSA_BRIDGE_WS_URL` override was refused before any
   * socket was attempted (#2354) — unlike every other code here, this one is
   * set by `lib/medusa.js#startSession` directly on an `off`-shaped status,
   * never by this listener, because no listener was constructed.
   */
  WS_URL_REFUSED: 'WS_URL_REFUSED'
});

/** Live retention, defaulting to the constant; overridable via the test seam. */
let _systemMessageRetention = SYSTEM_MESSAGE_RETENTION;

/**
 * Test/embedder seam to override the system-message retention, mirroring
 * `store._setActivityLogRetention`.
 * @param {number} n - System messages to keep per inbox; <= 0 keeps all.
 * @returns {void}
 */
function _setSystemMessageRetention(n) {
  _systemMessageRetention = n;
}

/**
 * Whether an inbox entry may be drained without breaking an exchange.
 *
 * Keyed on the ONE property that makes it safe: the envelope's `from` is
 * `system`, meaning no peer sent it, so no peer is waiting on a reply. The
 * switchboard's contract is that the initiator closes the loop — expiring a
 * peer's message would close it for them, silently. Deliberately not keyed on
 * the payload's shape (`type: 'system'` in the body, an `event` name): a peer
 * can type any body it likes.
 *
 * The guarantee is TangleClaw's, not the Bridge's, and the difference matters
 * to whoever keys the next decision on this field. The Bridge copies the `from`
 * its caller supplies; what makes it trustworthy here is that TC never accepts
 * one — `/medusa/send` reads only `to` and `message`, and
 * `lib/medusa.js#sendMessage` fills `from` from the sending listener's own
 * workspace id (pinned by a test). So no sender routed through TC can label
 * itself `system`; a process reaching the Bridge's loopback endpoint directly
 * can, and would get its own message drained. That is the true boundary.
 *
 * @param {{message: object}} entry - An inbox entry.
 * @returns {boolean} True when the entry is a system broadcast.
 */
function isDrainable(entry) {
  return !!(entry && entry.message && entry.message.from === 'system');
}

/**
 * Deep-freeze a plain object/array in place, recursively — only ever
 * called on a value this module itself just deep-cloned via
 * `JSON.parse(JSON.stringify(...))`, so there is nothing else holding a
 * mutable reference to freeze out from under.
 * @param {*} value
 * @returns {*} `value`, frozen.
 */
function _deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) _deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/**
 * Sanitize an inbound `codecEnvelope` (Refs #3602 Invariant 6), held to the
 * limits of `lib/medusa-codecs.js#validateCodecEnvelope`: depth, keys, array,
 * string and byte limits sized to what the Hub's codecs make of a message a
 * sender may send, and prototype-pollution-key rejection. A plain object is
 * required at the top level — an array or primitive is not a valid
 * envelope shape.
 * @param {*} value - `message.codecEnvelope`, exactly as the Hub sent it.
 * @returns {object|null} A deep-cloned, deep-frozen, read-only copy, or
 *   `null` when `value` fails the shape or the bounds check.
 */
function _sanitizeInboundCodecEnvelope(value) {
  if (!validateCodecEnvelope(value).ok) return null;
  let clone;
  try {
    clone = JSON.parse(JSON.stringify(value));
  } catch { // prawduct:allow prawduct/broad-except -- a value the bounds check already accepted but JSON cannot round-trip is exactly as unusable as one that failed outright
    return null;
  }
  return _deepFreeze(clone);
}

/** @type {number} WebSocket `readyState` value for an OPEN socket. */
const WS_OPEN = 1;

/**
 * An observable per-session Medusa listener.
 *
 * Emits:
 *   - `'state'` with the new state string on every state transition.
 *   - `'message'` with the inner `message` object on each received `new_message`.
 *
 * @extends EventEmitter
 */
class MedusaListener extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} [options.bridgeUrl] - Bridge WS URL (default `ws://localhost:3010`; note Medusa's WS port is its HTTP port + 1).
   * @param {string} options.workspaceId - Stable workspace id to register.
   * @param {string} [options.name] - Human-readable name (for logging).
   * @param {number} [options.heartbeatMs] - Heartbeat cadence (default 20000).
   * @param {number} [options.heartbeatAckTimeoutMs] - Deadline on a `heartbeat_ack` reply before the connection is treated as gone (default `heartbeatMs * 3`, #1364).
   * @param {number} [options.backoffBaseMs] - Reconnect backoff base (default 1000).
   * @param {number} [options.handshakeTimeoutMs] - Deadline on connect-through-`registered` (default 10000).
   * @param {number} [options.maxInbox] - Cap on retained inbox messages (default 500).
   * @param {(url: string) => object} [options.wsFactory] - Socket factory (test seam).
   * @param {() => (Promise<*>|null)} [options.beforeRegister] - Called on every
   *   socket open, before the `register` frame. A promise holds the frame until
   *   it settles, either way; null sends it at once (#3602).
   */
  constructor({
    bridgeUrl, workspaceId, name, heartbeatMs, heartbeatAckTimeoutMs, backoffBaseMs, handshakeTimeoutMs, maxInbox,
    wsFactory, beforeRegister
  } = {}) {
    super();
    this.bridgeUrl = bridgeUrl || DEFAULT_BRIDGE_URL;
    this.workspaceId = workspaceId;
    this.name = name || workspaceId;
    this.heartbeatMs = heartbeatMs || DEFAULT_HEARTBEAT_MS;
    this.heartbeatAckTimeoutMs = heartbeatAckTimeoutMs || (this.heartbeatMs * DEFAULT_MISSED_HEARTBEAT_LIMIT);
    this.backoffBaseMs = backoffBaseMs || DEFAULT_BACKOFF_BASE_MS;
    this.handshakeTimeoutMs = handshakeTimeoutMs || DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.maxInbox = maxInbox || DEFAULT_MAX_INBOX;
    this.wsFactory = wsFactory || ((url) => new WebSocket(url));
    this.beforeRegister = beforeRegister || null;

    /** @type {'off'|'connecting'|'listening'|'error'} */
    this.state = 'off';
    /**
     * When this listener last reached `listening`, as an ISO time, and null in
     * every other state: a reader can tell how long the connection has been up
     * without a break, which the state alone does not say.
     * @type {string|null}
     */
    this.listeningSince = null;
    /** @type {string|null} */
    this.lastError = null;
    /** @type {string|null} A `LISTENER_ERROR_CODES` member, or null while healthy. */
    this.lastErrorCode = null;
    /** @type {string|null} The code most recently logged, so a steady failure logs once. */
    this._loggedErrorCode = null;
    // The inbox holds messages that have NOT been handled yet. Each entry keeps
    // its envelope id alongside the message so `markHandled` can remove exactly
    // the messages a consumer names — the inner message body is the Bridge's to
    // shape, so the id is tracked beside it rather than read out of it.
    /** @type {Array<{envelopeId: (string|null), message: object}>} Un-handled mail. */
    this._entries = [];
    /** @type {number} Count of messages received since the last badge clear. */
    this.unread = 0;

    // De-dup by envelope `messageId` (bounded, FIFO-evicted) so a duplicate
    // delivery — e.g. a re-`registered` drain overlapping a live push — is not
    // double-injected into the inbox. Independent of the Bridge's own ~5-min cache.
    /** @type {Set<string>} */
    this._seenMessageIds = new Set();
    /** @type {string[]} Insertion order for bounded eviction of `_seenMessageIds`. */
    this._seenOrder = [];

    // ACK-on-handled (TC#547, narrowed by #785). The Hub retains every delivered
    // message until it is ACK'd (at-least-once, Medusa#46), so a listener that
    // never ACKs re-floods its whole handled inbox on every reconnect/TC restart
    // — stale unread badges and stale wake nudges. TC ACKs when a consumer
    // reports the message HANDLED, not on receipt and not on a badge clear: an
    // un-handled message stays queued Hub-side and honestly redelivers after a
    // restart, which is what makes the in-memory inbox safe to lose.
    /** @type {string[]} Envelope ids received but not yet handled (in arrival order). */
    this._unackedIds = [];
    // Bounded like every other collection on the receive path, and for the same
    // reason (#1108 review): ids leave it only on a Hub `ack_response`, which
    // `_onAckResponse` itself treats as not guaranteed, and the system-broadcast
    // drain now adds one per arrival on exactly the sessions that have no
    // consumer to ACK anything — an unanswering Hub would otherwise reproduce
    // the unbounded accumulation this file just closed, one collection over,
    // with `_flushAcks` re-sending the whole set on every message. Evicting an
    // id costs nothing worse than the at-least-once contract already documents:
    // the message stays queued Hub-side and honestly redelivers.
    /** @type {Set<string>} Ids handled or drained whose ACK the Hub has not yet confirmed (FIFO-capped at `maxInbox`). */
    this._ackAwaiting = new Set();

    // Internal
    /** @type {boolean} Whether the un-confirmed-ack overflow has been reported. */
    this._ackOverflowLogged = false;
    this._ws = null;
    this._intendedRunning = false;
    this._heartbeatTimer = null;
    this._heartbeatAckTimer = null;
    this._reconnectTimer = null;
    this._handshakeTimer = null;
    this._backoffAttempt = 0;

    // Bound handlers so we can attach/detach consistently across sockets.
    this._onOpen = this._onOpen.bind(this);
    this._onMessage = this._onMessage.bind(this);
    this._onClose = this._onClose.bind(this);
    this._onError = this._onError.bind(this);
  }

  /**
   * The un-handled messages, oldest first. A message leaves this list when a
   * consumer reports it handled (`markHandled`), or when it is a system
   * broadcast past the retention cap (`_drainSystemBacklog`) — never on a badge
   * clear, and never on a mere read of this property.
   * @returns {Array<object>} The message bodies, oldest first.
   */
  get inbox() {
    return this._entries.map((e) => e.message);
  }

  /**
   * Begin listening: open a socket and drive the register handshake. Reconnects
   * automatically on unexpected failures until `stop()` is called. Calling
   * `start()` while already running is a no-op.
   * @returns {void}
   */
  start() {
    if (this._intendedRunning) return;
    this._intendedRunning = true;
    this._backoffAttempt = 0;
    this._connect();
  }

  /**
   * Stop listening: clear timers, close the socket, and set state to `off`.
   * Suppresses any reconnect. Idempotent.
   * @returns {void}
   */
  stop() {
    this._intendedRunning = false;
    this._clearTimers();
    if (this._ws) {
      // Detached before it is closed, as in `_connect`: whatever its closing
      // dispatches then fails the identity guard.
      const prev = this._ws;
      this._ws = null;
      try {
        prev.close();
      } catch (err) {
        log.warn('Error closing Medusa socket on stop', { workspaceId: this.workspaceId, error: err.message });
      }
    }
    this._setState('off');
  }

  /**
   * Clear the unread badge. Resets the counter and nothing else: the inbox keeps
   * every message and the Hub keeps its durable copies.
   *
   * This is deliberately inert. The Hub drops an ACKed message from its durable
   * queue for good, and the inbox is in-memory, so an ACK is the point past which
   * a message exists nowhere. Firing that from a badge clear meant opening the
   * inbox panel destroyed the last copy of whatever it displayed (#785). Only a
   * consumer reporting a message HANDLED can now do that, via `markHandled`.
   * @returns {void}
   */
  markRead() {
    this.unread = 0;
  }

  /**
   * Report messages handled: drop them from the inbox and ACK them to the Hub.
   *
   * Irreversible, and one of the two paths that is — `_drainSystemBacklog` is
   * the other, for system broadcasts past the retention cap. Anything neither
   * verb touches stays in the inbox
   * AND stays queued Hub-side, so a listener replacement — a Medusa toggle cycle
   * or a TC restart, both of which keep the registry's workspace id and build a
   * fresh listener — re-drains it on register instead of losing it silently.
   * Unknown ids are ignored: a consumer may replay its own list.
   * @param {string[]} ids - Envelope ids the consumer has handled.
   * @returns {void}
   */
  markHandled(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const wanted = new Set(ids.map((id) => String(id)));
    const before = this._entries.length;

    // A consumer names a message by the id it was GIVEN. `GET /messages` hands
    // out the Bridge's message bodies, whose own `id` is not guaranteed to be
    // the envelope's `messageId` — so match on either and ACK with the envelope
    // id, which is the only one the Hub knows. Matching envelope-only would let
    // a divergence silently no-op: nothing would ever leave the inbox or get
    // ACKed, and the Hub would re-flood on every reconnect.
    const doomed = this._entries.filter((e) => {
      const byEnvelope = e.envelopeId !== null && wanted.has(e.envelopeId);
      const byBody = e.message && e.message.id != null && wanted.has(String(e.message.id));
      return byEnvelope || byBody;
    });
    const removed = this._discard(doomed);
    if (removed > 0) {
      log.info('Medusa messages handled', { workspaceId: this.workspaceId, removed, remaining: this._entries.length });
    }
    if (before > 0 && this._entries.length === 0) {
      // #785 asked for a non-empty -> empty transition to be visible. Handling
      // is a legitimate way to reach empty; the point is that reaching empty is
      // never silent, so a future path that empties it wrongly leaves a trace.
      log.info('Medusa inbox is now empty (all handled)', { workspaceId: this.workspaceId });
    }
    this._flushAcks();
  }

  /**
   * Prepend mail carried over from a predecessor session's listener (#1806):
   * messages still unhandled when an earlier session for the same project
   * ended and its workspace id was retired. The Hub's own redelivery-on-
   * register (TC#547) never reaches them, because nothing reconnects under a
   * retired id — `lib/medusa.js#claimCarriedMail` is what hands them here.
   *
   * Seeded with `envelopeId: null`, never the original envelope id: that id
   * belongs to the OLD workspace's registration, and ACKing it over THIS
   * listener's connection would be an ack this connection does not own.
   * `markHandled`'s `byBody` match (the message's own `id`) still lets a
   * consumer clear them normally — nulling the envelope id only means that
   * clearing is local-only, sending the Hub no ACK frame for an id it was
   * never told this connection holds.
   *
   * Call before `start()` so no live arrival can interleave with the splice.
   * @param {object[]} messages - Message bodies to carry forward, oldest first.
   * @returns {void}
   */
  seedCarriedMail(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const entries = messages.map((message) => ({ envelopeId: null, message }));
    this._entries = entries.concat(this._entries);
    this.unread += entries.length;
    log.info('Seeded mail carried over from a predecessor session', { workspaceId: this.workspaceId, count: entries.length });
  }

  /**
   * Remove entries from the inbox and queue their envelope ids for ACK.
   *
   * The mechanical half of discarding mail, shared by the two verbs that do it
   * for different reasons — a consumer reporting messages handled, and the
   * system-broadcast drain. Selection and reporting stay with each caller,
   * because those are what differ: one is told which messages to drop, the
   * other decides. Does NOT flush; the caller does, so a caller discarding in
   * two steps sends one batch of acks.
   *
   * @param {Array<{envelopeId: (string|null), message: object}>} entries -
   *   Entries to discard; any not currently in the inbox are ignored.
   * @returns {number} How many entries were actually removed.
   */
  _discard(entries) {
    if (!entries || entries.length === 0) return 0;
    const doomed = new Set(entries);
    const before = this._entries.length;
    const kept = [];
    const ackable = [];
    for (const e of this._entries) {
      if (doomed.has(e)) {
        if (e.envelopeId !== null) ackable.push(e.envelopeId);
        // The badge counts mail a reader has not seen. A discarded message is
        // no longer there to see, so leaving it counted shows a badge for an
        // inbox that cannot explain it.
        this.unread = Math.max(0, this.unread - 1);
      } else {
        kept.push(e);
      }
    }
    this._entries = kept;
    for (const id of ackable) {
      const idx = this._unackedIds.indexOf(id);
      if (idx !== -1) this._unackedIds.splice(idx, 1);
      this._ackAwaiting.add(id);
    }
    this._capAckAwaiting();
    return before - this._entries.length;
  }

  /**
   * Drop the oldest system broadcasts past the retention cap, ACKing them.
   *
   * The half of #1108 that gives an inbox nobody drains a ceiling. A session on
   * an engine with no wake profile is skipped forever by `medusa-wake` — by
   * design, since guessing an engine's idle signature is the false-idle hazard
   * that module exists to prevent — so no consumer ever reports its mail
   * handled and nothing ever ACKs it. Coalescing bounds how many notices one
   * document produces; this bounds the total.
   *
   * Only system broadcasts are counted and only system broadcasts are dropped,
   * so a peer message is neither displaced by broadcast volume nor drained
   * itself. See `isDrainable` for why that property is the safe one.
   *
   * @returns {void}
   */
  _drainSystemBacklog() {
    const keep = _systemMessageRetention;
    if (!keep || keep <= 0) return;
    const system = this._entries.filter(isDrainable);
    if (system.length <= keep) return;

    const doomed = system.slice(0, system.length - keep);
    const drained = this._discard(doomed);
    if (drained <= 0) return;

    // Reported only when a backlog CONVERGES, for the reason the activity-log
    // retention sweep records: at steady state each arrival evicts exactly one,
    // so warning on every drain would put one WARN in the log per broadcast
    // received — the flood, relocated. More than one means the cap was newly
    // applied or lowered, which is the case that discards history an operator
    // may be looking for. The per-message line stays at debug so a steady drain
    // is not invisible, only quiet.
    if (drained > 1) {
      log.warn('Drained system broadcasts past the inbox retention cap', {
        workspaceId: this.workspaceId, drained, keep, remaining: this._entries.length
      });
    } else {
      log.debug('Drained a system broadcast past the inbox retention cap', {
        workspaceId: this.workspaceId, keep, remaining: this._entries.length
      });
    }
    this._flushAcks();
  }

  /**
   * Evict the oldest unconfirmed ack ids past `maxInbox`, warning the first time.
   *
   * A `Set` iterates in insertion order, so the oldest are the ones that have
   * gone unconfirmed longest — the ones a Hub that answers at all would have
   * answered by now. Crossing the cap means ACKs are not coming back, which is
   * a real condition nothing else reports: `_send` no-ops silently on a closed
   * socket and `_onAckResponse` warns only about a frame that arrives malformed.
   * Warned once per listener so a persistently silent Hub is visible without
   * becoming its own flood.
   *
   * @returns {void}
   */
  _capAckAwaiting() {
    if (this._ackAwaiting.size <= this.maxInbox) return;
    if (!this._ackOverflowLogged) {
      this._ackOverflowLogged = true;
      log.warn('Medusa acks are not being confirmed — dropping the oldest unconfirmed ids', {
        workspaceId: this.workspaceId, awaiting: this._ackAwaiting.size, cap: this.maxInbox,
        consequence: 'a dropped id leaves its message queued Hub-side, which the at-least-once '
          + 'contract already allows; a growing count means the Hub is not answering ack frames'
      });
    }
    while (this._ackAwaiting.size > this.maxInbox) {
      const oldest = this._ackAwaiting.values().next().value;
      this._ackAwaiting.delete(oldest);
    }
  }

  /**
   * Send one `ack` frame for every id still awaiting Hub confirmation. Safe to
   * call with an empty set or a closed socket (no-op / dropped send — the
   * `registered` re-flush covers it).
   * @returns {void}
   */
  _flushAcks() {
    if (this._ackAwaiting.size === 0) return;
    this._send({ type: 'ack', messageIds: [...this._ackAwaiting] });
  }

  /**
   * Observable status snapshot.
   * @returns {{state: string, listeningSince: (string|null), workspaceId: (string|undefined), unread: number, lastError: (string|null), lastErrorCode: (string|null)}}
   */
  getStatus() {
    return {
      state: this.state,
      listeningSince: this.listeningSince,
      workspaceId: this.workspaceId,
      unread: this.unread,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode
    };
  }

  /**
   * Record a failure: the human sentence and the machine classification together.
   *
   * One owner rather than a pair of assignments at each of the seven sites that
   * can fail. The prose and the code are two descriptions of one event, and a
   * site that sets only one of them is the drift this exists to prevent —
   * `lastError` alone is what #1130 was filed about.
   *
   * @param {string} code - A `LISTENER_ERROR_CODES` member.
   * @param {string} message - Operator-readable sentence.
   * @returns {void}
   */
  _fail(code, message) {
    this.lastError = message;
    this.lastErrorCode = code;
    // The classification must be greppable in the LOG, not only on the status
    // API: #1130 was misdiagnosed from a log line, and a code no one can grep for
    // leaves the next diagnosis where that one started. Logged on the TRANSITION
    // so a listener failing the same way for an hour is one line, not hundreds
    // (the log-flood shape #956/#1335 narrowed twice).
    if (code !== this._loggedErrorCode) {
      this._loggedErrorCode = code;
      log.warn('Medusa listener failure', {
        workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl, code, error: message
      });
    }
  }

  /**
   * Clear both halves of the failure record.
   * @returns {void}
   */
  _clearFailure() {
    this.lastError = null;
    this.lastErrorCode = null;
    this._loggedErrorCode = null;
  }

  /**
   * Transition state and emit `'state'` when it actually changes.
   * @param {'off'|'connecting'|'listening'|'error'} next - The new state.
   * @returns {void}
   */
  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.listeningSince = next === 'listening' ? new Date().toISOString() : null;
    this.emit('state', next);
  }

  /**
   * Open a new socket and attach handlers. Sets state to `connecting`. A
   * synchronous factory failure surfaces as `error` and schedules a reconnect.
   * @returns {void}
   */
  _connect() {
    this._setState('connecting');
    // Defensive: drop + close any prior socket before opening a new one, so a
    // superseded socket (e.g. an `error` with no following `close`, or a throw
    // below) can't linger open or slip a late event through during backoff. It
    // is detached BEFORE it is closed: Node's WebSocket reports the closing of a
    // socket still connecting as an `error` dispatched synchronously inside
    // `close()`, and while the socket is still `_ws` that error passes the
    // identity guard and arms a reconnect that later replaces the new socket.
    if (this._ws) {
      const prev = this._ws;
      this._ws = null;
      try {
        prev.close();
      } catch (err) {
        log.warn('Error closing superseded Medusa socket', { workspaceId: this.workspaceId, error: err.message });
      }
    }
    let ws;
    try {
      ws = this.wsFactory(this.bridgeUrl);
    } catch (err) {
      this._fail(LISTENER_ERROR_CODES.SOCKET_OPEN_FAILED, `Failed to open socket: ${err.message}`);
      log.error('Failed to open Medusa socket', { bridgeUrl: this.bridgeUrl, error: err.message });
      this._setState('error');
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;
    // Armed after the socket is installed rather than at the top of this method:
    // arming first would make correctness depend on the teardown above not
    // dispatching a close synchronously, which is true in both realms today and
    // is not a property worth relying on.
    this._armHandshakeDeadline();
    // Socket-identity guard: a reconnect replaces `this._ws`, but
    // the superseded socket can still fire a late `close`/`error`/`message`. Gate
    // every handler on the firing socket still being the current one, so a stale
    // event from a replaced (or post-`stop()`) socket cannot perturb live state.
    const guard = (fn) => (event) => { if (ws !== this._ws) return; fn(event); };
    ws.addEventListener('open', guard(this._onOpen));
    ws.addEventListener('message', guard(this._onMessage));
    ws.addEventListener('close', guard(this._onClose));
    ws.addEventListener('error', guard(this._onError));
  }

  /**
   * On socket open: send the `register` frame. The Bridge replies `registered`.
   *
   * Work that has to reach the Hub first (`beforeRegister`) holds the frame until
   * it settles. A failure there never costs the session its connection, and the
   * handshake deadline already running covers the wait. The frame is sent only on
   * the socket this open belongs to: one replaced or stopped meanwhile registers
   * nothing.
   * @returns {void}
   */
  _onOpen() {
    log.info('Medusa socket open; registering', { workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl });
    const ws = this._ws;
    /** @returns {void} */
    const register = () => {
      if (ws === this._ws) this._send({ type: 'register', workspaceId: this.workspaceId });
    };
    let first = null;
    try {
      first = this.beforeRegister ? this.beforeRegister() : null;
    } catch (err) { // prawduct:allow prawduct/broad-except -- optional work before the handshake; the session must still connect, and the cause is logged
      log.warn('Work before Medusa registration failed; registering without it', { workspaceId: this.workspaceId, error: err.message });
    }
    if (!first) {
      register();
      return;
    }
    first.catch((err) => {
      log.warn('Work before Medusa registration failed; registering without it', { workspaceId: this.workspaceId, error: err.message });
    }).then(register);
  }

  /**
   * Handle an inbound frame. Malformed JSON is recorded on `lastError` and
   * dropped — it never crashes the listener, which stays listening.
   * @param {{data: (string|Buffer)}} event - The WS message event.
   * @returns {void}
   */
  _onMessage(event) {
    let frame;
    try {
      frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch (err) {
      this._fail(LISTENER_ERROR_CODES.BAD_FRAME, `Malformed frame: ${err.message}`);
      log.warn('Dropped malformed Medusa frame', { workspaceId: this.workspaceId, error: err.message });
      return;
    }

    switch (frame && frame.type) {
      case 'registered':
        this._onRegistered(frame);
        break;
      case 'new_message':
        this._onNewMessage(frame);
        break;
      case 'ack_response':
        this._onAckResponse(frame);
        break;
      case 'hub.version_updated':
        this._onHubVersionUpdated(frame);
        break;
      case 'heartbeat_ack':
        // The Bridge is still answering — push the silence deadline out
        // another window rather than resetting a counter, so the deadline
        // tracks actual elapsed silence regardless of how many heartbeats
        // landed in between (#1364).
        this._armHeartbeatAckDeadline();
        break;
      case 'pong':
        // Presence/keepalive ack — nothing to do, tolerate.
        break;
      case 'error':
        // Bridge-reported error (e.g. it parsed a bad client frame). Record it
        // but stay listening; the connection is not closed by the Bridge here.
        this._fail(LISTENER_ERROR_CODES.BRIDGE_ERROR, `Bridge error: ${frame.message || 'unknown'}`);
        log.warn('Medusa Bridge reported an error', { workspaceId: this.workspaceId, message: frame.message });
        break;
      default:
        log.debug('Ignoring unrecognized Medusa frame', { workspaceId: this.workspaceId, type: frame && frame.type });
    }
  }

  /**
   * Handle the `registered` acknowledgement: enter `listening`, clear the last
   * error, reset backoff, cancel any pending reconnect, and start the heartbeat
   * interval. A reconnect armed by an earlier failure must not run once a socket
   * has registered, or it would close this working one. Any read-but-
   * unconfirmed ACKs are re-flushed (TC#547): the Hub's post-register drain
   * redelivers them (the `_seenMessageIds` de-dup keeps them out of the inbox),
   * and this retry removes them from the durable queue for good.
   *
   * The handshake itself can carry the Hub's own `version`/`gitSha`/
   * `capabilities` (#2956, paired with `Jason-Vaughan/Medusa#70`) -- every
   * connection re-registers, so this is a second, independent chance to
   * learn of drift beyond the dedicated `hub.version_updated` frame, fanned
   * out the same way. Absent on a Hub that predates that handshake; a frame
   * with none of the three fields fans out nothing, same as
   * `hub.version_updated` always does regardless.
   * @param {object} [frame] - The `registered` frame, type included
   * @returns {void}
   */
  _onRegistered(frame) {
    log.info('Medusa registered; listening', { workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl });
    this._clearHandshakeDeadline();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._clearFailure();
    this._backoffAttempt = 0;
    this._setState('listening');
    this._startHeartbeat();
    this._flushAcks();
    if (frame && (frame.version !== undefined || frame.gitSha !== undefined || frame.capabilities !== undefined)) {
      require('./medusa').applyHubVersionUpdate(frame);
    }
  }

  /**
   * Handle the Hub's `ack_response` (TC#547): drop confirmed ids from the
   * awaiting set. A failed/partial response leaves ids in place for the next
   * re-flush — never confirmed-by-assumption.
   * @param {{success?: boolean, messageIds?: string[]}} frame - The response frame.
   * @returns {void}
   */
  _onAckResponse(frame) {
    if (!frame || frame.success !== true || !Array.isArray(frame.messageIds)) {
      log.warn('Medusa ack not confirmed by the Hub', { workspaceId: this.workspaceId, frame });
      return;
    }
    for (const id of frame.messageIds) this._ackAwaiting.delete(String(id));
  }

  /**
   * Handle the Hub's `hub.version_updated` notification (#2956): its own
   * build changed (a restart onto a newer checkout, typically), fanned out
   * through `lib/medusa.js#applyHubVersionUpdate` to whoever subscribed via
   * `onHubVersionUpdated` — `lib/medusa-drift.js` is the one subscriber
   * today, invalidating its cache and refreshing rather than waiting for its
   * own next poll.
   *
   * `require`d lazily, not at this module's own top level: `lib/medusa.js`
   * already requires THIS module to construct its listeners, so a top-level
   * `require('./medusa')` here would close a cycle and capture that
   * module's exports before its own `module.exports = {...}` assignment
   * ever runs, binding to a stale, empty object forever. Deferred to inside
   * this method, both modules are already fully loaded by the time any real
   * frame arrives.
   * @param {object} frame - The frame, `type` included; passed through as-is
   * @returns {void}
   */
  _onHubVersionUpdated(frame) {
    log.info('Medusa Hub reported a version update', { workspaceId: this.workspaceId });
    require('./medusa').applyHubVersionUpdate(frame);
  }

  /**
   * Handle a `new_message` envelope: push the inner message onto the inbox,
   * increment unread, and emit `'message'`.
   *
   * Refs #3602 Invariant 6: the legacy `message.message` text is always
   * preserved untouched. An optional `message.codecEnvelope` is sanitized
   * here (`_sanitizeInboundCodecEnvelope`), then replaced with a deep-frozen
   * clone, or dropped entirely if it fails that check; it is never merged into
   * this envelope's own top-level fields, and `messageId` (ack/unread/dedup
   * identity, just below) is never read from it.
   * @param {{message: object}} frame - The `new_message` envelope.
   * @returns {void}
   */
  _onNewMessage(frame) {
    const message = frame.message;
    if (!message || typeof message !== 'object') {
      this._fail(LISTENER_ERROR_CODES.BAD_FRAME, 'Received new_message with no message body');
      log.warn('new_message missing message body', { workspaceId: this.workspaceId });
      return;
    }
    if (message.codecEnvelope !== undefined) {
      const sanitized = _sanitizeInboundCodecEnvelope(message.codecEnvelope);
      if (sanitized === null) {
        log.warn('Dropped an invalid or oversized inbound codecEnvelope', { workspaceId: this.workspaceId });
        delete message.codecEnvelope;
      } else {
        message.codecEnvelope = sanitized;
      }
    }
    // Drop a duplicate delivery (same envelope messageId) so a reconnect drain
    // overlapping a live push can't double-count unread or duplicate the inbox row.
    const messageId = frame.messageId != null ? String(frame.messageId) : null;
    if (messageId !== null) {
      if (this._seenMessageIds.has(messageId)) {
        log.debug('Dropped duplicate Medusa message', { workspaceId: this.workspaceId, messageId });
        return;
      }
      this._seenMessageIds.add(messageId);
      this._seenOrder.push(messageId);
      if (this._seenOrder.length > this.maxInbox) {
        this._seenMessageIds.delete(this._seenOrder.shift());
      }
      // TC#547: remember the envelope id so markRead can ACK it. Bounded like
      // the inbox — an evicted id simply stays queued Hub-side (at-least-once).
      this._unackedIds.push(messageId);
      if (this._unackedIds.length > this.maxInbox) this._unackedIds.shift();
    }
    this._entries.push({ envelopeId: messageId, message });
    if (this._entries.length > this.maxInbox) this._entries.shift(); // drop oldest — bounded memory.
    this.unread += 1;
    // Bound the un-handled system backlog before anything else reads the inbox
    // — the `'message'` emit below reaches consumers, and `getStatus().unread`
    // is what the delivery ledger records.
    this._drainSystemBacklog();
    log.info('Medusa message received', { workspaceId: this.workspaceId, from: message.from, unread: this.unread });
    this.emit('message', message);
  }

  /**
   * On socket close: stop the heartbeat. If closure was unexpected (i.e. we did
   * not `stop()`), surface it and schedule a reconnect.
   * @param {{code?: number, reason?: string}} [event] - The WS close event.
   * @returns {void}
   */
  _onClose(event) {
    this._clearHeartbeat();
    if (!this._intendedRunning) return; // explicit stop() — stay `off`.
    const code = event && event.code;
    this._fail(LISTENER_ERROR_CODES.CLOSED_UNEXPECTEDLY, `Connection closed${code != null ? ` (code ${code})` : ''}`);
    log.warn('Medusa socket closed unexpectedly; reconnecting', { workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl, code });
    this._setState('connecting');
    this._scheduleReconnect();
  }

  /**
   * On socket error: record it and (while intended-running) schedule a
   * reconnect. A `close` typically follows; the reconnect guard prevents a
   * double schedule.
   * @param {{message?: string, error?: Error}} [event] - The WS error event.
   * @returns {void}
   */
  _onError(event) {
    if (!this._intendedRunning) return;
    const msg = (event && (event.message || (event.error && event.error.message))) || 'socket error';
    this._fail(LISTENER_ERROR_CODES.CONNECT_FAILED, `Socket error: ${msg}`);
    log.warn('Medusa socket error', { workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl, error: msg });
    this._setState('error');
    this._scheduleReconnect();
  }

  /**
   * Serialize and send a frame if the socket is open. Send failures are logged,
   * not thrown (a dead socket triggers the close/reconnect path).
   * @param {object} obj - The frame to send.
   * @returns {void}
   */
  _send(obj) {
    if (!this._ws || this._ws.readyState !== WS_OPEN) return;
    try {
      this._ws.send(JSON.stringify(obj));
    } catch (err) {
      log.warn('Failed to send Medusa frame', { workspaceId: this.workspaceId, type: obj.type, error: err.message });
    }
  }

  /**
   * Start (or restart) the heartbeat interval that keeps presence fresh, and
   * arm the ack deadline that detects a Bridge that stops answering it (#1364).
   * @returns {void}
   */
  _startHeartbeat() {
    this._clearHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      this._send({ type: 'listener_heartbeat', status: 'active' });
    }, this.heartbeatMs);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
    this._armHeartbeatAckDeadline();
  }

  /**
   * Clear the heartbeat interval if running, and its ack deadline with it —
   * the deadline only means anything while heartbeats are actually being sent.
   * @returns {void}
   */
  _clearHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this._clearHeartbeatAckDeadline();
  }

  /**
   * (Re)arm the deadline on a `heartbeat_ack` reply. Mirrors
   * `_armHandshakeDeadline`: armed when heartbeats start, and pushed out
   * again on every `heartbeat_ack`, so it always measures elapsed silence
   * since the Bridge last answered rather than a fixed window from
   * registration (#1364). A Bridge that goes quiet without closing the
   * socket — the shape #1131 fixed for `registered`, one layer up — leaves
   * nothing else to notice: the socket stays `OPEN`, so neither `close` nor
   * `error` ever fires.
   * @returns {void}
   */
  _armHeartbeatAckDeadline() {
    this._clearHeartbeatAckDeadline();
    this._heartbeatAckTimer = setTimeout(() => {
      this._heartbeatAckTimer = null;
      if (!this._intendedRunning) return;
      this._fail(LISTENER_ERROR_CODES.HEARTBEAT_TIMEOUT,
        `Bridge stopped answering heartbeats (no ack within ${this.heartbeatAckTimeoutMs}ms)`);
      log.warn('Medusa heartbeat ack deadline expired; abandoning the socket', {
        workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl, timeoutMs: this.heartbeatAckTimeoutMs
      });
      // Detached before it is closed, as in `_armHandshakeDeadline`: the
      // socket may be perfectly open, so nothing else will ever end it, and
      // closing it while it is still `this._ws` would let a synchronous
      // close-time error pass the identity guard and overwrite the code above.
      this._clearHeartbeat();
      if (this._ws) {
        const prev = this._ws;
        this._ws = null;
        try {
          prev.close();
        } catch (err) {
          log.warn('Error closing a Medusa socket that missed the heartbeat ack deadline', {
            workspaceId: this.workspaceId, error: err.message
          });
        }
      }
      this._setState('error');
      this._scheduleReconnect();
    }, this.heartbeatAckTimeoutMs);
    if (this._heartbeatAckTimer.unref) this._heartbeatAckTimer.unref();
  }

  /**
   * Clear the heartbeat ack deadline if armed.
   * @returns {void}
   */
  _clearHeartbeatAckDeadline() {
    if (this._heartbeatAckTimer) {
      clearTimeout(this._heartbeatAckTimer);
      this._heartbeatAckTimer = null;
    }
  }

  /**
   * Arm the handshake deadline for the attempt just started.
   *
   * Deliberately spans the WHOLE handshake — from the connect attempt to
   * `registered` — rather than only the post-open wait, because both halves can
   * hang and neither reports anything when it does: a filtered port swallows the
   * SYN with no event ever firing, and a Bridge that upgrades but never answers
   * leaves an open socket nothing will close. One deadline covers both, and the
   * reconnect path it hands off to is known to recover once it is reached.
   * @returns {void}
   */
  _armHandshakeDeadline() {
    this._clearHandshakeDeadline();
    this._handshakeTimer = setTimeout(() => {
      this._handshakeTimer = null;
      if (!this._intendedRunning) return;
      this._fail(LISTENER_ERROR_CODES.HANDSHAKE_TIMEOUT,
        `Bridge did not complete the register handshake within ${this.handshakeTimeoutMs}ms`);
      log.warn('Medusa handshake deadline expired; abandoning the socket', {
        workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl, timeoutMs: this.handshakeTimeoutMs
      });
      // Close before scheduling: the socket may be perfectly open, so nothing
      // else will ever end it, and an abandoned-but-live socket would keep
      // receiving frames the identity guard silently drops. Detached before it
      // is closed, as in `_connect`, so a synchronous error from closing a
      // socket still connecting cannot replace the code recorded above.
      if (this._ws) {
        const prev = this._ws;
        this._ws = null;
        try {
          prev.close();
        } catch (err) {
          log.warn('Error closing a Medusa socket that missed the handshake deadline', {
            workspaceId: this.workspaceId, error: err.message
          });
        }
      }
      this._setState('error');
      this._scheduleReconnect();
    }, this.handshakeTimeoutMs);
    if (this._handshakeTimer.unref) this._handshakeTimer.unref();
  }

  /**
   * Clear the handshake deadline if armed.
   * @returns {void}
   */
  _clearHandshakeDeadline() {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
  }

  /**
   * Schedule a reconnect with capped exponential backoff, unless a reconnect is
   * already pending or `stop()` was called.
   * @returns {void}
   */
  _scheduleReconnect() {
    // Every path that abandons an attempt funnels through here, so this is the
    // one place the deadline is disarmed on failure. Leaving it armed would let
    // it expire mid-backoff and overwrite a truthful `lastError` (a refusal, a
    // 1006 close) with a handshake message describing a socket that is long gone.
    this._clearHandshakeDeadline();
    if (!this._intendedRunning) return;
    if (this._reconnectTimer) return; // already scheduled — don't double up.
    const delay = Math.min(this.backoffBaseMs * (2 ** this._backoffAttempt), MAX_BACKOFF_MS);
    this._backoffAttempt += 1;
    log.info('Scheduling Medusa reconnect', { workspaceId: this.workspaceId, bridgeUrl: this.bridgeUrl, delayMs: delay });
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._intendedRunning) this._connect();
    }, delay);
    if (this._reconnectTimer.unref) this._reconnectTimer.unref();
  }

  /**
   * Clear every timer this listener owns: heartbeat, handshake deadline, reconnect.
   * @returns {void}
   */
  _clearTimers() {
    this._clearHeartbeat();
    this._clearHandshakeDeadline();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }
}

module.exports = {
  MedusaListener, DEFAULT_BRIDGE_URL, DEFAULT_MAX_INBOX, SYSTEM_MESSAGE_RETENTION,
  LISTENER_ERROR_CODES,
  _setSystemMessageRetention
};
