'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const medusa = require('../lib/medusa');
const { FakeWS, makeFakeBridge, installBridgeProbeReset } = require('./helpers/medusa-test-harness');

installBridgeProbeReset();


describe('lib/medusa — send / roster (MED-2K9P Chunk 03)', () => {
  let bridge;
  let tempDir;
  const sid = 'c03-svc';
  let workspaceId;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-medusa-c03-svc-'));
    bridge = makeFakeBridge();
    await new Promise((resolve) => bridge.server.listen(0, '127.0.0.1', resolve));
    medusa._setBridgeHttpUrl(`http://127.0.0.1:${bridge.server.address().port}`);
  });

  beforeEach(() => {
    let fake;
    const status = medusa.startSession({
      projectPath: tempDir, sessionId: sid, name: 'Sender',
      wsFactory: (u) => (fake = new FakeWS(u))
    });
    workspaceId = status.workspaceId;
    fake._open();
    fake._recv({ type: 'registered', workspaceId, connectionId: 'c1' });
    bridge.received.length = 0;
  });

  afterEach(() => {
    medusa.stopSession(sid);
    bridge.setRoster([
      { id: 'live-ws', name: 'Live', listener: { active: true }, connected: true },
      { id: 'offline-ws', name: 'Offline', listener: { active: false }, connected: false }
    ]);
  });

  after(async () => {
    medusa._setBridgeHttpUrl(); // reset to env/default
    await new Promise((resolve) => bridge.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('sends to a live target → received, with the session workspace id as a truthful from', async () => {
    const result = await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hello there' });
    assert.equal(result.status, 'received');
    assert.equal(result.to, 'live-ws');
    assert.equal(bridge.received.length, 1);
    assert.deepEqual(bridge.received[0], { to: 'live-ws', from: workspaceId, message: 'hello there' });
  });

  it('sends to an offline target → queued (not a false "sent")', async () => {
    const result = await medusa.sendMessage({ sessionId: sid, to: 'offline-ws', message: 'ping' });
    assert.equal(result.status, 'queued');
  });

  it('recovers from a peer restart: the stale handle is re-resolved and the send lands (#1023)', async () => {
    // The live 2026-08-20 reproduction: TiLT v2 restarted mid-exchange and its
    // id rotated ad17fc67 -> 83811af0. The old id 404s; the message must still
    // arrive rather than being reported as a missing peer.
    bridge.setRoster([{ id: 'tilt-v2-83811af0', name: 'TiLT v2', listener: { active: true }, connected: true }]);

    const result = await medusa.sendMessage({ sessionId: sid, to: 'tilt-v2-ad17fc67', message: 'still here?' });

    assert.equal(result.status, 'received');
    assert.equal(result.to, 'tilt-v2-83811af0', 'delivered to the live id');
    assert.equal(result.retargetedFrom, 'tilt-v2-ad17fc67', 'and says so, rather than silently succeeding elsewhere');
    // Two attempts: the stale one, then the re-resolved one. Not more — a retry
    // loop over a genuinely absent workspace is just a slower error.
    assert.deepEqual(bridge.received.map((r) => r.to), ['tilt-v2-ad17fc67', 'tilt-v2-83811af0']);
  });

  it('does not retarget when the first attempt succeeds', async () => {
    const result = await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi' });
    assert.equal(result.retargetedFrom, null);
    assert.equal(bridge.received.length, 1, 'one attempt, no roster round-trip');
  });

  it('an unknown target is an honest failure, not a silent success', async () => {
    await assert.rejects(
      () => medusa.sendMessage({ sessionId: sid, to: 'ghost-ws', message: 'anyone?' }),
      (err) => {
        assert.equal(err.httpStatus, 502);
        assert.equal(err.code, 'SEND_REJECTED');
        // The message must say WHY the handle could not be recovered, not just
        // echo the Bridge's "not found" — that wording reads as "the peer is
        // gone" when the usual cause is a rotated handle, and the two need
        // different actions from the operator (#1023).
        assert.match(err.message, /ghost-ws is not a live workspace/);
        assert.match(err.message, /re-resolving it failed/);
        return true;
      }
    );
  });

  it('rejects an empty message BEFORE hitting the Bridge (Bridge would queue a blank)', async () => {
    await assert.rejects(
      () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: '   ' }),
      (err) => { assert.equal(err.code, 'EMPTY_MESSAGE'); assert.equal(err.httpStatus, 400); return true; }
    );
    // Critically: nothing was sent — no blank message reached the Bridge.
    assert.equal(bridge.received.length, 0);
  });

  it('rejects a missing target', async () => {
    await assert.rejects(
      () => medusa.sendMessage({ sessionId: sid, message: 'orphan' }),
      (err) => { assert.equal(err.code, 'NO_TARGET'); return true; }
    );
  });

  it('refuses to send to the session itself', async () => {
    await assert.rejects(
      () => medusa.sendMessage({ sessionId: sid, to: workspaceId, message: 'echo' }),
      (err) => { assert.equal(err.code, 'SELF_TARGET'); return true; }
    );
  });

  it('refuses to send when the session is not listening', async () => {
    medusa.stopSession(sid); // now off
    await assert.rejects(
      () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'nope' }),
      (err) => { assert.equal(err.code, 'NOT_LISTENING'); assert.equal(err.httpStatus, 409); return true; }
    );
  });

  it('surfaces a Bridge-unreachable failure honestly (no false success)', async () => {
    await assert.rejects(
      () => medusa.sendMessage({
        sessionId: sid, to: 'live-ws', message: 'hi',
        fetchImpl: () => Promise.reject(new Error('ECONNREFUSED'))
      }),
      (err) => { assert.equal(err.code, 'BRIDGE_UNREACHABLE'); assert.equal(err.httpStatus, 502); return true; }
    );
  });

  describe('idempotencyKey (#2347, Jason-Vaughan/Medusa#67/#69)', () => {
    it('a plain send omits idempotencyKey from the body, unchanged from before #2347', async () => {
      await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'no key here' });
      assert.equal('idempotencyKey' in bridge.received[0], false);
    });

    it('a resend under the SAME key and identical {to, message} replays: the SAME id, replayed:true', async () => {
      const first = await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hold the line', idempotencyKey: 'ck-1' });
      assert.equal(first.id, 'r-idem-1');

      const again = await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hold the line', idempotencyKey: 'ck-1' });
      assert.equal(again.id, first.id, 'the replayed id, never a second one');
      assert.equal(bridge.received.length, 2, 'two POSTs were made -- the replay is in the ANSWER, not skipped client-side');
    });

    it('the same key with a different recipient or text is refused 409, surfaced as hubOutcome: conflict, never retried', async () => {
      await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'original text', idempotencyKey: 'ck-2' });
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'a different message entirely', idempotencyKey: 'ck-2' }),
        (err) => {
          assert.equal(err.httpStatus, 409);
          assert.equal(err.code, 'IDEMPOTENCY_KEY_CONFLICT');
          assert.equal(err.hubOutcome, 'conflict');
          return true;
        }
      );
    });

    it('getMessageReceipt finds a key this Hub genuinely committed, and reports not found for one it never saw', async () => {
      const sent = await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'reconcile me', idempotencyKey: 'ck-3' });
      const receipt = await medusa.getMessageReceipt({ idempotencyKey: 'ck-3' });
      assert.deepEqual(receipt, { found: true, id: sent.id, status: 'received', to: 'live-ws' });

      const missing = await medusa.getMessageReceipt({ idempotencyKey: 'ck-never-sent' });
      assert.deepEqual(missing, { found: false });
    });

    it('getMessageReceipt surfaces an unreachable Hub honestly rather than a false not-found', async () => {
      await assert.rejects(
        () => medusa.getMessageReceipt({ idempotencyKey: 'ck-4', fetchImpl: () => Promise.reject(new Error('ECONNREFUSED')) }),
        (err) => { assert.equal(err.code, 'BRIDGE_UNREACHABLE'); assert.equal(err.httpStatus, 502); return true; }
      );
    });
  });

  // Refs #3602 Phase 1, Arc Gate 0 A-V6812-G0-LA-R5 — opt-in Medusa wire
  // codecs: default off and core-enforced (Invariant 1), validated and
  // bounded (Invariant 3), never silently stripped or retried without
  // (Invariant 4), idempotency-payload-complete (Invariant 5), and legacy
  // sends byte-for-byte unchanged (Invariant 8 — mutation-verified below:
  // the flag-off and legacy-parity tests in this block are exactly what
  // caught a first draft that defaulted the gate open).
  describe('codec / profile / canonicalMessage (Refs #3602 Phase 1)', () => {
    it('named while disabled fails closed BEFORE the Hub is ever reached — never silently stripped', async () => {
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', codec: 'typed-cmd-v1' }),
        (err) => { assert.equal(err.code, 'MEDUSA_CODECS_DISABLED'); assert.equal(err.httpStatus, 400); return true; }
      );
      assert.equal(bridge.received.length, 0, 'disabled: the Hub must never see this request at all');
    });

    it('profile named while disabled fails closed the same way as codec', async () => {
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', profile: 'stateless-cli' }),
        (err) => { assert.equal(err.code, 'MEDUSA_CODECS_DISABLED'); return true; }
      );
      assert.equal(bridge.received.length, 0);
    });

    it('canonicalMessage named while disabled fails closed the same way', async () => {
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', canonicalMessage: { kind: 'task.assign' } }),
        (err) => { assert.equal(err.code, 'MEDUSA_CODECS_DISABLED'); return true; }
      );
      assert.equal(bridge.received.length, 0);
    });

    it('naming none of the three is a no-op regardless of the opt-in flag — legacy body unchanged, mutation-verified', async () => {
      // `codecsEnabled: true` with NOTHING named must produce the EXACT same
      // body a plain legacy send does (line ~58 above): opting in, alone,
      // must never add fields nobody asked for.
      await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'still plain', codecsEnabled: true });
      assert.deepEqual(bridge.received[0], { to: 'live-ws', from: workspaceId, message: 'still plain' });
    });

    it('an unknown codec is refused with the exact allowlist, never reaching the Hub', async () => {
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', codec: 'evil-codec-v9', codecsEnabled: true }),
        (err) => { assert.equal(err.code, 'MEDUSA_CODEC_INVALID'); assert.equal(err.httpStatus, 400); return true; }
      );
      assert.equal(bridge.received.length, 0);
    });

    it('an unknown profile is refused the same way', async () => {
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', profile: 'made-up-profile', codecsEnabled: true }),
        (err) => { assert.equal(err.code, 'MEDUSA_PROFILE_INVALID'); return true; }
      );
      assert.equal(bridge.received.length, 0);
    });

    it('canonicalMessage over the byte ceiling is refused', async () => {
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', canonicalMessage: { blob: 'x'.repeat(20000) }, codecsEnabled: true }),
        (err) => { assert.equal(err.code, 'MEDUSA_CANONICAL_MESSAGE_INVALID'); return true; }
      );
      assert.equal(bridge.received.length, 0);
    });

    it('canonicalMessage nested deeper than the depth ceiling is refused', async () => {
      let deep = { leaf: true };
      for (let i = 0; i < 10; i++) deep = { nested: deep };
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', canonicalMessage: deep, codecsEnabled: true }),
        (err) => { assert.equal(err.code, 'MEDUSA_CANONICAL_MESSAGE_INVALID'); return true; }
      );
    });

    it('canonicalMessage with a prototype-pollution-shaped key is refused, even via a real JSON.parse (not an object literal, which sets the prototype instead of a key)', async () => {
      const malicious = JSON.parse('{"__proto__": {"polluted": true}}');
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', canonicalMessage: malicious, codecsEnabled: true }),
        (err) => { assert.equal(err.code, 'MEDUSA_CANONICAL_MESSAGE_INVALID'); assert.match(err.message, /forbidden key/); return true; }
      );
    });

    it('a valid opt-in send carries codec/profile/canonicalMessage to the Hub verbatim, alongside the legacy fields', async () => {
      const canonicalMessage = { kind: 'task.assign', issue: 3602, allowedFiles: ['lib/medusa.js'] };
      const result = await medusa.sendMessage({
        sessionId: sid, to: 'live-ws', message: 'structured send', codec: 'typed-cmd-v1', profile: 'stateless-cli', canonicalMessage, codecsEnabled: true
      });
      assert.equal(result.status, 'received');
      assert.deepEqual(bridge.received[0], {
        to: 'live-ws', from: workspaceId, message: 'structured send',
        codec: 'typed-cmd-v1', profile: 'stateless-cli', canonicalMessage
      });
    });

    it('the "auto" codec sentinel is accepted and forwarded verbatim — never resolved or downgraded locally (Invariant 4)', async () => {
      await medusa.sendMessage({ sessionId: sid, to: 'live-ws', message: 'hi', codec: 'auto', codecsEnabled: true });
      assert.equal(bridge.received[0].codec, 'auto');
    });

    it('idempotency is payload-complete: a resend under the SAME key carries the SAME codec fields, never stripped (Invariant 5)', async () => {
      const canonicalMessage = { kind: 'chunk.receipt', pr: 3693 };
      await medusa.sendMessage({
        sessionId: sid, to: 'live-ws', message: 'receipt', codec: 'compact-json-v1', canonicalMessage,
        idempotencyKey: 'ck-codec-1', codecsEnabled: true
      });
      await medusa.sendMessage({
        sessionId: sid, to: 'live-ws', message: 'receipt', codec: 'compact-json-v1', canonicalMessage,
        idempotencyKey: 'ck-codec-1', codecsEnabled: true
      });
      assert.equal(bridge.received.length, 2, 'the Hub\'s own idempotency comparison decides replay vs conflict; TC always resends the identical payload');
      assert.deepEqual(bridge.received[0], bridge.received[1]);
    });

    it('idempotency is payload-complete AT THE HUB BOUNDARY (Arc Round 2 m1): an identical structured retry replays, but the SAME key with a DIFFERENT codec/canonicalMessage conflicts', async () => {
      // The shared `makeFakeBridge()` harness (test/helpers/medusa-test-harness.js,
      // out of this car's frozen file scope) only fingerprints {to, message}
      // for its own idempotency simulation -- it was never asked to model
      // codec/profile/canonicalMessage, so it cannot prove this invariant on
      // its own. A local `fetchImpl` here fingerprints the FULL structured
      // payload instead, entirely within this test file's own scope, to
      // prove TangleClaw's sendMessage path carries every structured field
      // into what a real Hub's idempotency comparison would see -- not just
      // the two legacy fields the shared harness checks.
      const committed = new Map();
      let nextId = 0;
      const fetchImpl = async (url, opts) => {
        const body = JSON.parse(opts.body);
        const fingerprint = JSON.stringify({ to: body.to, message: body.message, codec: body.codec, profile: body.profile, canonicalMessage: body.canonicalMessage });
        if (body.idempotencyKey) {
          const prior = committed.get(body.idempotencyKey);
          if (prior && prior.fingerprint !== fingerprint) {
            return { ok: false, status: 409, json: async () => ({ error: 'idempotencyKey reused with different structured content', code: 'IDEMPOTENCY_KEY_CONFLICT' }) };
          }
          if (prior) return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: prior.id, to: body.to }) };
          const id = `fake-${++nextId}`;
          committed.set(body.idempotencyKey, { fingerprint, id });
          return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id, to: body.to }) };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: `fake-${++nextId}`, to: body.to }) };
      };

      const canonicalMessage = { kind: 'task.assign', issue: 3602 };
      const first = await medusa.sendMessage({
        sessionId: sid, to: 'live-ws', message: 'structured', codec: 'typed-cmd-v1', canonicalMessage,
        idempotencyKey: 'ck-hub-full-1', codecsEnabled: true, fetchImpl
      });
      const replay = await medusa.sendMessage({
        sessionId: sid, to: 'live-ws', message: 'structured', codec: 'typed-cmd-v1', canonicalMessage,
        idempotencyKey: 'ck-hub-full-1', codecsEnabled: true, fetchImpl
      });
      assert.equal(replay.id, first.id, 'an identical structured retry replays the SAME id, never a second one');

      await assert.rejects(
        () => medusa.sendMessage({
          sessionId: sid, to: 'live-ws', message: 'structured', codec: 'compact-json-v1', canonicalMessage,
          idempotencyKey: 'ck-hub-full-1', codecsEnabled: true, fetchImpl
        }),
        (err) => {
          assert.equal(err.code, 'IDEMPOTENCY_KEY_CONFLICT');
          assert.equal(err.httpStatus, 409);
          assert.equal(err.hubOutcome, 'conflict');
          return true;
        }
      );

      await assert.rejects(
        () => medusa.sendMessage({
          sessionId: sid, to: 'live-ws', message: 'structured', codec: 'typed-cmd-v1', canonicalMessage: { kind: 'task.assign', issue: 9999 },
          idempotencyKey: 'ck-hub-full-1', codecsEnabled: true, fetchImpl
        }),
        (err) => { assert.equal(err.code, 'IDEMPOTENCY_KEY_CONFLICT'); return true; },
        'a changed canonicalMessage under the same key conflicts too, not just a changed codec'
      );
    });

    it('no fallback resend: codec fields survive the EXISTING stale-handle retry unchanged, and a refusal never silently retries plaintext (Invariant 4)', async () => {
      // Reuses the real #1023 retarget mechanism (not a new one this car
      // added) as the one case where `sendMessage` legitimately attempts
      // twice -- proving codec fields ride along on BOTH attempts, rather
      // than being dropped on any retry path.
      bridge.setRoster([{ id: 'tilt-v2-83811af0', name: 'TiLT v2', listener: { active: true }, connected: true }]);
      const result = await medusa.sendMessage({
        sessionId: sid, to: 'tilt-v2-ad17fc67', message: 'still here?', codec: 'typed-cmd-v1', codecsEnabled: true
      });
      assert.equal(result.status, 'received');
      assert.deepEqual(bridge.received.map((r) => ({ to: r.to, codec: r.codec })), [
        { to: 'tilt-v2-ad17fc67', codec: 'typed-cmd-v1' },
        { to: 'tilt-v2-83811af0', codec: 'typed-cmd-v1' }
      ]);
    });

    it('a plain refusal with codec fields named stays a refusal — no transparent retry stripping them to plain text', async () => {
      await assert.rejects(
        () => medusa.sendMessage({ sessionId: sid, to: 'ghost-ws', message: 'anyone?', codec: 'typed-cmd-v1', codecsEnabled: true }),
        (err) => { assert.equal(err.code, 'SEND_REJECTED'); return true; }
      );
      // Every attempt the Bridge actually saw still named the codec -- none
      // of them silently dropped to a plain/legacy body.
      assert.ok(bridge.received.every((r) => r.codec === 'typed-cmd-v1'));
    });
  });

  it('roster returns other workspaces and excludes the calling session', async () => {
    bridge.setRoster([
      { id: 'live-ws', name: 'Live' },
      { id: workspaceId, name: 'Self' },
      { id: 'offline-ws', name: 'Offline' }
    ]);
    const roster = await medusa.getRoster({ sessionId: sid });
    const ids = roster.map((w) => w.id);
    assert.ok(ids.includes('live-ws') && ids.includes('offline-ws'));
    assert.ok(!ids.includes(workspaceId), 'own workspace must be excluded');
  });
});


describe('lib/medusa — sendSystemMessage (#2270)', () => {
  it('sends and reports the Bridge\'s own status/id', async () => {
    const r = await medusa.sendSystemMessage({
      to: 'ws-1', message: 'hello',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: 'm-1' }) })
    });
    assert.deepEqual(r, { status: 'received', id: 'm-1', to: 'ws-1' });
  });

  it('an unreachable Bridge is BRIDGE_UNREACHABLE, 502', async () => {
    await assert.rejects(
      medusa.sendSystemMessage({
        to: 'ws-1', message: 'hello',
        fetchImpl: async () => { throw Object.assign(new Error('connect'), { cause: { code: 'ECONNREFUSED' } }); }
      }),
      (err) => { assert.equal(err.code, 'BRIDGE_UNREACHABLE'); assert.equal(err.httpStatus, 502); return true; }
    );
  });

  it('a Bridge that rejects the send is BRIDGE_REJECTED, carrying its own status', async () => {
    await assert.rejects(
      medusa.sendSystemMessage({
        to: 'ws-1', message: 'hello',
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: 'Peer not found' }) })
      }),
      (err) => { assert.equal(err.code, 'BRIDGE_REJECTED'); assert.equal(err.httpStatus, 404); return true; }
    );
  });

  it('is bounded: a Bridge that accepts the connection and never answers resolves as BRIDGE_UNREACHABLE, not forever (#2270)', async () => {
    // A real send that genuinely hangs — the fake fetch returns a promise that
    // only ever settles from the real AbortSignal firing, exactly like a real
    // `fetch` would. A short `timeoutMs` keeps the test itself fast.
    const hang = async (url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      });
    });
    // `AbortSignal.timeout()` deliberately uses an UNREF'D timer (Node's own
    // docs), so with nothing else pending, the event loop can resolve and
    // abandon this promise before the real timer ever fires — not a flake in
    // the production code, a property of the primitive under test. Keep the
    // loop alive for the ~20ms this needs.
    const keepAlive = setInterval(() => {}, 5);
    try {
      await assert.rejects(
        medusa.sendSystemMessage({ to: 'ws-1', message: 'hello', fetchImpl: hang, timeoutMs: 20 }),
        (err) => { assert.equal(err.code, 'BRIDGE_UNREACHABLE'); assert.equal(err.httpStatus, 502); return true; }
      );
    } finally {
      clearInterval(keepAlive);
    }
  });

  it('passes a real AbortSignal, defaulting to BRIDGE_SEND_TIMEOUT_MS when timeoutMs is not given', async () => {
    let seenSignal = null;
    await medusa.sendSystemMessage({
      to: 'ws-1', message: 'hello',
      fetchImpl: async (url, opts) => {
        seenSignal = opts.signal;
        return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: 'm-1' }) };
      }
    });
    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, false, 'the default deadline must not already have fired');
  });
});


describe('lib/medusa — broadcastAll (#1224, explicit system-wide broadcast)', () => {
  /**
   * A `fetchImpl` stub serving both the roster read and the per-target
   * sends — the two real Bridge endpoints `broadcastAll` calls, told apart
   * by URL the same way the real Bridge's own routes are.
   * @param {object} opts
   * @param {Array<{id: string}>} opts.workspaces - Roster to answer with.
   * @param {Set<string>} [opts.failIds] - Workspace ids whose send fails.
   * @param {Array} [opts.calls] - Every `{url, body}` this stub was called with, appended in order.
   * @returns {typeof fetch}
   */
  function stubFetch({ workspaces, failIds = new Set(), calls = [] }) {
    return async (url, opts) => {
      if (url.endsWith('/workspaces')) {
        return { ok: true, status: 200, json: async () => ({ workspaces }) };
      }
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url, body });
      if (body && failIds.has(body.to)) {
        return { ok: false, status: 404, json: async () => ({ error: 'Peer not found' }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: `m-${body.to}` }) };
    };
  }

  it('refuses a caller that is neither operator nor coordinator, before ever reading the roster', async () => {
    let rosterRead = false;
    await assert.rejects(
      medusa.broadcastAll({
        callerKind: 'project', message: 'hi everyone',
        fetchImpl: async (url) => { if (url.endsWith('/workspaces')) rosterRead = true; return { ok: true, json: async () => ({ workspaces: [] }) }; }
      }),
      (err) => { assert.equal(err.code, 'BROADCAST_FORBIDDEN'); assert.equal(err.httpStatus, 403); return true; }
    );
    assert.equal(rosterRead, false, 'an unauthorized caller must never reach the roster at all');
  });

  for (const callerKind of ['operator', 'coordinator']) {
    it(`allows a "${callerKind}" caller through the authorization gate`, async () => {
      const calls = [];
      const r = await medusa.broadcastAll({
        callerKind, senderId: `sender-${callerKind}`, message: 'all hands',
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }], calls })
      });
      assert.equal(r.ok, true);
      assert.deepEqual(r.sentTo, ['ws-a']);
    });
  }

  it('requires a non-empty message', async () => {
    await assert.rejects(
      medusa.broadcastAll({ callerKind: 'operator', message: '   ' }),
      (err) => { assert.equal(err.code, 'EMPTY_MESSAGE'); assert.equal(err.httpStatus, 400); return true; }
    );
  });

  it('sends to every roster workspace, prefixed [BROADCAST scope=all], excluding the sender', async () => {
    const calls = [];
    const r = await medusa.broadcastAll({
      callerKind: 'operator', senderId: 'sender-ws', message: 'deploy at 5pm',
      fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }, { id: 'ws-b' }, { id: 'sender-ws' }], calls })
    });
    assert.deepEqual(r.sentTo.sort(), ['ws-a', 'ws-b']);
    assert.equal(r.failedTo.length, 0);
    assert.equal(r.scope, 'all');
    assert.equal(calls.length, 2, 'the sender\'s own workspace must never be sent to');
    for (const call of calls) {
      assert.equal(call.body.message, '[BROADCAST scope=all] deploy at 5pm');
      assert.equal(call.body.from, 'sender-ws');
    }
  });

  // #1224 — every test below that reaches a successful (or roster-attempted)
  // broadcastAll call uses its OWN unique `senderId` (or relies on a
  // dedicated `nowMs` in the rate-limiting block below): `_broadcastCooldowns`
  // is module-level state that outlives any one test, so two tests sharing
  // a sender id (including two tests that both omit it, defaulting to the
  // same literal `'system'`) would otherwise rate-limit each other on pure
  // test order, not on anything this file is actually testing.

  it('defaults the sender to "system" when none is given, and still excludes nothing by that name', async () => {
    const calls = [];
    const r = await medusa.broadcastAll({
      callerKind: 'operator', message: 'no sender given, unique-1', nowMs: 2_000_000,
      fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }], calls })
    });
    assert.deepEqual(r.sentTo, ['ws-a']);
    assert.equal(calls[0].body.from, 'system');
  });

  it('reports a per-target failure without aborting the rest of the fan-out', async () => {
    const r = await medusa.broadcastAll({
      callerKind: 'operator', senderId: 'sender-partial-fanout', message: 'partial',
      fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }, { id: 'ws-b' }], failIds: new Set(['ws-a']) })
    });
    assert.deepEqual(r.sentTo, ['ws-b']);
    assert.equal(r.failedTo.length, 1);
    assert.equal(r.failedTo[0].workspaceId, 'ws-a');
    assert.match(r.failedTo[0].reason, /Peer not found/);
  });

  it('maps a roster-read failure to BROADCAST_ROSTER_FAILED, 502', async () => {
    await assert.rejects(
      medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-roster-fail', message: 'hi',
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
      }),
      (err) => { assert.equal(err.code, 'BROADCAST_ROSTER_FAILED'); assert.equal(err.httpStatus, 502); return true; }
    );
  });

  describe('per-sender rate-limiting / coalescing', () => {
    // Each test below uses its OWN unique senderId: `_broadcastCooldowns` is
    // module-level state that outlives any one test, so two tests sharing a
    // sender id would see each other's leftover cooldown entries depending
    // on execution order, not on anything either test itself sets up.
    it('refuses a DIFFERENT message from the same sender inside the cooldown window', async () => {
      const t0 = 1_000_000;
      await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-rl-different', message: 'first', nowMs: t0,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
      });
      await assert.rejects(
        medusa.broadcastAll({
          callerKind: 'operator', senderId: 'sender-rl-different', message: 'second, different', nowMs: t0 + 1000,
          fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
        }),
        (err) => { assert.equal(err.code, 'BROADCAST_RATE_LIMITED'); assert.equal(err.httpStatus, 429); return true; }
      );
    });

    it('coalesces an IDENTICAL retry inside the cooldown window — no second fan-out', async () => {
      const t0 = 1_000_000;
      const calls = [];
      const first = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-rl-coalesce', message: 'same message', nowMs: t0,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }], calls })
      });
      const second = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-rl-coalesce', message: 'same message', nowMs: t0 + 1000,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }], calls })
      });
      assert.equal(first.coalesced, false);
      assert.equal(second.coalesced, true);
      assert.deepEqual(second.sentTo, first.sentTo);
      assert.equal(calls.length, 1, 'the coalesced retry must never re-call the Bridge');
    });

    it('allows a new broadcast once the cooldown has fully elapsed', async () => {
      const t0 = 1_000_000;
      await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-rl-elapsed', message: 'first', nowMs: t0,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
      });
      const r = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-rl-elapsed', message: 'second, different', nowMs: t0 + medusa.BROADCAST_COOLDOWN_MS,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
      });
      assert.equal(r.coalesced, false);
      assert.deepEqual(r.sentTo, ['ws-a']);
    });

    it('rate-limits independently per sender — a different sender is never blocked by another\'s cooldown', async () => {
      const t0 = 1_000_000;
      await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-a', message: 'from a', nowMs: t0,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-x' }] })
      });
      const r = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-b', message: 'from b', nowMs: t0 + 1000,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-x' }] })
      });
      assert.equal(r.coalesced, false);
      assert.deepEqual(r.sentTo, ['ws-x']);
    });

    it('two concurrent DIFFERENT-message calls from the same sender at the same nowMs: only one proceeds, '
      + 'the other is rate-limited, never both (I-Gate Round 1 C2a)', async () => {
      const t0 = 1_000_000;
      const calls = [];
      const fetchImpl = stubFetch({ workspaces: [{ id: 'ws-a' }], calls });
      // Dispatched without awaiting between them — `broadcastAll`'s own
      // synchronous prefix (through the cooldown reservation) must run to
      // completion before either call's first `await`, so the second call
      // sees the first's reservation rather than racing past it.
      const p1 = medusa.broadcastAll({ callerKind: 'operator', senderId: 'sender-concurrent-c2a', message: 'first', nowMs: t0, fetchImpl });
      const p2 = medusa.broadcastAll({ callerKind: 'operator', senderId: 'sender-concurrent-c2a', message: 'second', nowMs: t0, fetchImpl });
      const results = await Promise.allSettled([p1, p2]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'exactly one concurrent call must actually broadcast');
      assert.equal(rejected.length, 1, 'the other must be refused, never silently also succeed');
      assert.equal(rejected[0].reason.code, 'BROADCAST_RATE_LIMITED');
      assert.equal(calls.length, 1, 'the Bridge is fanned out to exactly once, not twice (the race #1224 R-1 reproduced)');
    });

    it('a coalesced identical retry preserves the first call\'s failedTo — a partial delivery failure is never '
      + 'concealed as a clean retry (I-Gate Round 1 C2b)', async () => {
      const t0 = 1_000_000;
      const fetchImpl = stubFetch({ workspaces: [{ id: 'ws-ok' }, { id: 'ws-bad' }], failIds: new Set(['ws-bad']) });
      const first = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-rl-failedto', message: 'same message', nowMs: t0, fetchImpl
      });
      assert.equal(first.coalesced, false);
      assert.deepEqual(first.sentTo, ['ws-ok']);
      assert.equal(first.failedTo.length, 1);
      assert.equal(first.failedTo[0].workspaceId, 'ws-bad');

      const second = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-rl-failedto', message: 'same message', nowMs: t0 + 1000, fetchImpl
      });
      assert.equal(second.coalesced, true);
      assert.deepEqual(second.sentTo, first.sentTo);
      assert.deepEqual(second.failedTo, first.failedTo, 'the coalesced retry must report the SAME failure, not []');
    });

    it('an identical retry arriving WHILE the first call is still in flight awaits the real result, '
      + 'never the reservation\'s still-empty placeholder (I-Gate Round 2 C2)', async () => {
      const t0 = 1_000_000;
      let releaseRoster;
      const held = new Promise((resolve) => { releaseRoster = resolve; });
      const fetchImpl = async (url, opts) => {
        if (url.endsWith('/workspaces')) {
          await held;
          return { ok: true, status: 200, json: async () => ({ workspaces: [{ id: 'target-2916-r2' }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, status: 'received', id: 'm-1' }) };
      };
      const first = medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-inflight-ok', message: 'same message', nowMs: t0, fetchImpl
      });
      // No await between the two: the first call's own synchronous prefix
      // (through the cooldown reservation) has already run by the time this
      // line executes, so the retry's own read sees the reservation while
      // the roster fetch above is still held open.
      const retry = medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-inflight-ok', message: 'same message', nowMs: t0, fetchImpl
      });
      releaseRoster();
      const [firstResult, retryResult] = await Promise.all([first, retry]);
      assert.equal(firstResult.coalesced, false);
      assert.deepEqual(firstResult.sentTo, ['target-2916-r2']);
      assert.equal(retryResult.coalesced, true);
      assert.deepEqual(retryResult.sentTo, ['target-2916-r2'], 'the retry must see the REAL delivery, not an empty placeholder');
      assert.deepEqual(retryResult.failedTo, []);
    });

    it('an identical retry arriving WHILE the first call is still in flight rejects with the SAME error '
      + 'when the roster fetch the first call is waiting on fails (I-Gate Round 2 C2)', async () => {
      const t0 = 1_000_000;
      let failRoster;
      const held = new Promise((_resolve, reject) => { failRoster = reject; });
      const fetchImpl = (url) => (url.endsWith('/workspaces') ? held : Promise.resolve({
        ok: true, status: 200, json: async () => ({ success: true, status: 'received' })
      }));
      const first = medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-inflight-fail', message: 'same message', nowMs: t0, fetchImpl
      });
      const retry = medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-inflight-fail', message: 'same message', nowMs: t0, fetchImpl
      });
      failRoster(new Error('bridge unreachable'));
      await assert.rejects(first, (err) => { assert.equal(err.code, 'BROADCAST_ROSTER_FAILED'); return true; });
      await assert.rejects(retry, (err) => { assert.equal(err.code, 'BROADCAST_ROSTER_FAILED'); return true; });
      // The failed reservation was released, not left stuck "in flight"
      // forever — a fresh call for the same sender right after must be
      // treated as a brand-new attempt, not rate-limited against a dead one.
      const after = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-inflight-fail', message: 'same message', nowMs: t0 + 1,
        fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
      });
      assert.equal(after.coalesced, false);
      assert.deepEqual(after.sentTo, ['ws-a']);
    });

    it('a late-failing broadcast does not erase a NEWER reservation that replaced it after the cooldown '
      + 'window elapsed (I-Gate Round 3 C2)', async () => {
      const t0 = 1_000_000;
      let failFirstRoster;
      const heldFirst = new Promise((_resolve, reject) => { failFirstRoster = reject; });
      const fetchImpl1 = (url) => (url.endsWith('/workspaces') ? heldFirst : Promise.resolve({
        ok: true, status: 200, json: async () => ({ success: true, status: 'received' })
      }));
      const first = medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-identity-fail', message: 'first message', nowMs: t0, fetchImpl: fetchImpl1
      });

      // The first reservation is now 30s stale, so this is a brand-new,
      // immediately-successful attempt — it creates a SECOND reservation
      // for the same sender while the first call is still stuck on its
      // held roster fetch.
      const second = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-identity-fail', message: 'second message',
        nowMs: t0 + medusa.BROADCAST_COOLDOWN_MS, fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
      });
      assert.equal(second.coalesced, false);

      // Only now does the first call's long-held roster fetch fail.
      failFirstRoster(new Error('late failure'));
      await assert.rejects(first, (err) => { assert.equal(err.code, 'BROADCAST_ROSTER_FAILED'); return true; });

      // A third, DIFFERENT message right after `second` must still be
      // rate-limited against `second`'s reservation — if the first call's
      // late failure deleted it, this would wrongly proceed instead
      // (the exact race I-Gate Round 3 reproduced).
      await assert.rejects(
        medusa.broadcastAll({
          callerKind: 'operator', senderId: 'sender-identity-fail', message: 'third, different',
          nowMs: t0 + medusa.BROADCAST_COOLDOWN_MS + 1, fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
        }),
        (err) => { assert.equal(err.code, 'BROADCAST_RATE_LIMITED'); return true; }
      );
    });

    it('a late-succeeding broadcast does not overwrite a NEWER reservation\'s record with its own, older '
      + 'result (I-Gate Round 3 C2)', async () => {
      const t0 = 1_000_000;
      let releaseFirstRoster;
      const heldFirst = new Promise((resolve) => { releaseFirstRoster = resolve; });
      const fetchImpl1 = async (url) => {
        if (url.endsWith('/workspaces')) {
          await heldFirst;
          return { ok: true, status: 200, json: async () => ({ workspaces: [{ id: 'ws-old' }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, status: 'received' }) };
      };
      const first = medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-identity-success', message: 'first message', nowMs: t0, fetchImpl: fetchImpl1
      });

      const second = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-identity-success', message: 'second message',
        nowMs: t0 + medusa.BROADCAST_COOLDOWN_MS, fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
      });
      assert.equal(second.coalesced, false);

      releaseFirstRoster();
      const firstResult = await first;
      assert.deepEqual(firstResult.sentTo, ['ws-old'], 'the first call still gets ITS OWN honest result');

      // An identical retry of `second`'s own message, right after, must
      // coalesce against `second`'s reservation — not get rate-limited, and
      // not silently pick up the first call's older, now-irrelevant result.
      const third = await medusa.broadcastAll({
        callerKind: 'operator', senderId: 'sender-identity-success', message: 'second message',
        nowMs: t0 + medusa.BROADCAST_COOLDOWN_MS + 1, fetchImpl: stubFetch({ workspaces: [{ id: 'ws-a' }] })
      });
      assert.equal(third.coalesced, true);
      assert.deepEqual(third.sentTo, ['ws-a'], 'coalesced against the newer reservation, not overwritten by the late first');
    });
  });
});
