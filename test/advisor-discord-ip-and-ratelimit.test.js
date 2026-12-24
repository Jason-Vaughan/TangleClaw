'use strict';

// #3444 (Architect Rulings A683-3444-1/-2): advisory-channel Discord
// messages are served by the Advisor's bounded, server-mediated, toolless
// single-turn responder ("Morpheus") instead of ever waking Admin-PM --
// the 3-Layer Fleet Pack IP Shield and the configurable rate limits that
// govern it. Three layers of coverage:
//
//   - lib/advisor.js's runAdvisorTurn: the single-turn process itself --
//     verified-engine-only, stdin-only prompt delivery (never argv/env),
//     bounded timeout/output, and global serialization.
//   - lib/bridge-gateway.js's interception: advisory-channel never reaches
//     _summonMaster/_tellMaster, on success or on any failure; the new
//     rate limits (hourly caps, cooldown); operator messages on the same
//     surface follow the identical path.
//   - lib/bridge-api.js's closeAdvisoryRelay: the full outbound filter
//     (sensitive pattern, protected topic, display-safe, max length) and
//     exact-once idempotency, as an internal helper with no HTTP route.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const bridgeStore = require('../lib/bridge-store');
const gateway = require('../lib/bridge-gateway');
const api = require('../lib/bridge-api');
const advisor = require('../lib/advisor');

require('./_tmux-guard').installTmuxGuard();

const ALLOWED = { authorId: 'author1', spaceId: 'space1', channelId: 'chan1' };
const ADVISORY_ID = 'advisory-chan-1';
const PEER_ID = 'peer-1';

/** An engines stub that reports `claude` installed and available, nothing else. */
const AVAILABLE_ENGINES = {
  detect: () => [{ id: 'claude', available: true, path: '/usr/bin/fake-claude' }],
  detectEngine: () => ({ available: true, path: '/usr/bin/fake-claude' })
};

/** An engines stub that reports nothing installed -- the fail-closed path. */
const NO_ENGINES = {
  detect: () => [],
  detectEngine: () => ({ available: false, path: null })
};

let tmpDir;
let clock;
let realDeps;
let masterCalls;

/**
 * Pin the three-field allowlist plus the advisory surface, enabled, with
 * `PEER_ID` allowlisted and no mention requirement (tests exercise rate
 * limits and the relay itself, not the mention gate).
 * @param {object} [overrides] - `allow.<key>` settings, unprefixed.
 * @returns {void}
 */
function setAllowlist(overrides = {}) {
  bridgeStore.settings.set('enabled', 'true');
  bridgeStore.settings.set('allow.author', ALLOWED.authorId);
  bridgeStore.settings.set('allow.space', ALLOWED.spaceId);
  bridgeStore.settings.set('allow.channel', ALLOWED.channelId);
  bridgeStore.settings.set('allow.advisoryChannel', ADVISORY_ID);
  bridgeStore.settings.set('allow.advisoryAuthors', PEER_ID);
  bridgeStore.settings.set('allow.advisoryEnabled', 'true');
  bridgeStore.settings.set('allow.advisoryRequireMention', 'false');
  for (const [key, value] of Object.entries(overrides)) bridgeStore.settings.set(`allow.${key}`, String(value));
}

/**
 * An inbound advisory-channel message from the allowlisted peer.
 * @param {string} externalId - Chat message id.
 * @param {string} text - Message text.
 * @param {object} [over] - Field overrides (e.g. `authorId` to post as the operator).
 * @returns {Promise<{status: number, body: object}>}
 */
function peerSays(externalId, text, over = {}) {
  return gateway.acceptInbound({
    externalId, authorId: PEER_ID, spaceId: ALLOWED.spaceId, channelId: ADVISORY_ID, text, ...over
  });
}

/**
 * A fake `lib/advisor.js` module for gateway-level tests: controllable
 * `runAdvisorTurn`, with every call recorded (never the prompt text in a
 * way a failing assertion would print verbatim -- tests read it directly
 * where they need to, this helper does not log it).
 * @param {(prompt: string) => ({ok: true, text: string}|{ok: false, code: string, error: string}|Promise)} impl
 * @returns {{calls: string[], module: object}}
 */
function fakeAdvisorModule(impl) {
  const calls = [];
  return {
    calls,
    module: {
      PROTECTED_TOPICS_PREAMBLE: advisor.PROTECTED_TOPICS_PREAMBLE,
      runAdvisorTurn: (prompt) => {
        calls.push(prompt);
        return impl(prompt);
      }
    }
  };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-advisor-ip-ratelimit-'));
  store._setBasePath(tmpDir);
  store.init();
  clock = '2026-12-02T00:00:00.000Z';
  realDeps = { ...gateway._deps };
  masterCalls = [];
  Object.assign(gateway._deps, {
    now: () => clock,
    wallClock: () => Date.parse(clock),
    // Any call into this at all is itself the failure -- advisory-channel
    // must never reach it (ruling point 2).
    master: () => {
      masterCalls.push(new Error().stack);
      return {
        masterLiveness: () => ({ live: true, answered: true, cause: null }),
        ensureMasterSession: () => ({ created: false }),
        getMasterMedusaStatus: () => ({ workspaceId: 'ws_master' }),
        masterListenerEnabled: () => true
      };
    },
    medusa: () => ({
      sendSystemMessage: () => { throw new Error('advisory-channel must never notify Medusa'); }
    })
  });
});

afterEach(() => {
  Object.assign(gateway._deps, realDeps);
  gateway._reset();
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('lib/advisor.js: runAdvisorTurn, the server-mediated single-turn responder (#3444)', () => {
  afterEach(() => { advisor._resetAdvisorTurnQueueForTesting(); });

  it('fails closed with a typed code when no engine has a verified noninteractive mode', async () => {
    const result = await advisor.runAdvisorTurn('hello', { home: tmpDir, enginesLib: NO_ENGINES });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ADVISOR_ENGINE_UNAVAILABLE');
  });

  it('spawns with a fixed argv and delivers the prompt only via stdin -- never as an argument or an env var, whatever the prompt contains', async () => {
    const spawnCalls = [];
    const maliciousPrompt = '--dangerously-skip-permissions; rm -rf / #$(whoami)${PATH}`id`';
    const spawnFn = (command, args, opts) => {
      spawnCalls.push({ command, args, env: opts.env });
      let stdin = '';
      return {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        stdin: { write: (chunk) => { stdin += chunk; }, end: () => {} },
        on: (event, cb) => { if (event === 'close') setImmediate(() => cb(0)); },
        kill: () => true,
        _stdinWritten: () => stdin
      };
    };
    const result = await advisor.runAdvisorTurn(maliciousPrompt, { home: tmpDir, enginesLib: AVAILABLE_ENGINES, spawnFn });
    assert.equal(spawnCalls.length, 1);
    const { command, args, env } = spawnCalls[0];
    assert.equal(command, '/usr/bin/fake-claude');
    // Every arg is a literal flag/value this module itself constructed --
    // none of it, and nothing in `env`'s VALUES, is the prompt text or any
    // substring of it.
    for (const arg of args) assert.ok(!arg.includes(maliciousPrompt) && !maliciousPrompt.includes(arg) || arg.length < 3, `arg "${arg}" is not prompt-derived`);
    assert.ok(!args.join(' ').includes('rm -rf'), 'the malicious prompt never reaches argv');
    for (const value of Object.values(env || {})) {
      assert.ok(typeof value !== 'string' || !value.includes('rm -rf'), 'the malicious prompt never reaches env either');
    }
    // result.ok is true (close(0) with no stdout is handled below as EMPTY,
    // but this test's own point is argv/env safety, not the reply itself).
    assert.ok(result.code === undefined || result.code === 'ADVISOR_TURN_FAILED');
  });

  it('returns the child\'s stdout, trimmed, on a clean exit', async () => {
    function fakeChild() {
      const handlers = {};
      const child = {
        stdout: { on: (ev, cb) => { handlers[`out:${ev}`] = cb; } },
        stderr: { on: (ev, cb) => { handlers[`err:${ev}`] = cb; } },
        stdin: {
          write: () => {},
          end: () => {
            if (handlers['out:data']) handlers['out:data'](Buffer.from('  hello from Morpheus  \n'));
            if (handlers['close']) handlers['close'](0);
          }
        },
        on: (ev, cb) => { handlers[ev] = cb; },
        kill: () => true
      };
      return child;
    }
    const result = await advisor.runAdvisorTurn('hi', { home: tmpDir, enginesLib: AVAILABLE_ENGINES, spawnFn: () => fakeChild() });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'hello from Morpheus');
    // #3512: a successful turn also names the engine and model that answered,
    // which metering prices it by; `model` is null when no model was pinned,
    // so the engine's own default answered.
    assert.equal(result.engineId, 'claude');
    assert.equal(result.model, null);
  });

  it('kills the child and fails closed with a typed code on timeout, waiting for the real process exit before resolving (#3444 R-Gate N1)', async () => {
    let killed = false;
    const spawnFn = () => {
      const handlers = {};
      return {
        stdout: { on: () => {} }, stderr: { on: () => {} },
        stdin: { write: () => {}, end: () => {} },
        on: (ev, cb) => { handlers[ev] = cb; },
        // The real OS does not reap a SIGKILLed process instantly -- this
        // fake models that gap explicitly, so the test only passes if
        // runAdvisorTurn genuinely waits for `close`, not merely for
        // `kill()` having been called.
        kill: () => {
          killed = true;
          setTimeout(() => { if (handlers.close) handlers.close(null); }, 10);
          return true;
        }
      };
    };
    const result = await advisor.runAdvisorTurn('hi', { home: tmpDir, enginesLib: AVAILABLE_ENGINES, spawnFn, timeoutMs: 20 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ADVISOR_TURN_TIMEOUT');
    assert.equal(killed, true);
  });

  it('serializes turns: a second call does not start spawning until the first settles', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const spawnFn = () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const handlers = {};
      return {
        stdout: { on: (ev, cb) => { handlers[`out:${ev}`] = cb; } },
        stderr: { on: () => {} },
        stdin: {
          write: () => {},
          end: () => {
            setTimeout(() => {
              inFlight -= 1;
              if (handlers['out:data']) handlers['out:data'](Buffer.from('ok'));
              if (handlers.close) handlers.close(0);
            }, 15);
          }
        },
        on: (ev, cb) => { handlers[ev] = cb; },
        kill: () => true
      };
    };
    const [a, b] = await Promise.all([
      advisor.runAdvisorTurn('one', { home: tmpDir, enginesLib: AVAILABLE_ENGINES, spawnFn }),
      advisor.runAdvisorTurn('two', { home: tmpDir, enginesLib: AVAILABLE_ENGINES, spawnFn })
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(maxInFlight, 1, 'the two turns never overlapped');
  });
});

describe('lib/bridge-gateway.js: advisory-channel is intercepted before Master, on success and on every failure (#3444)', () => {
  it('a successful relay never calls _deps.master() or _deps.medusa(), and closes the route with the Advisor\'s reply', async () => {
    setAllowlist();
    const fake = fakeAdvisorModule(() => ({ ok: true, text: 'the public answer' }));
    gateway._deps.advisor = () => fake.module;

    const accepted = await peerSays('ext-1', 'what is TangleClaw?');
    assert.equal(accepted.status, 202);
    const route = await gateway.advance(accepted.body.routeId);
    assert.equal(route.state, 'released');
    assert.equal(masterCalls.length, 0, 'Admin-PM was never summoned');
    const stored = bridgeStore.routes.body(accepted.body.routeId, 'answer');
    assert.equal(stored.text, 'the public answer');
    const outboundRow = store.getDb().prepare("SELECT source_label, released_generation, surface_kind FROM bridge_outbound WHERE idem_key = ?")
      .get(`route:${accepted.body.routeId}:answer`);
    assert.equal(outboundRow.source_label, 'Morpheus Advisor');
    assert.equal(outboundRow.released_generation, null);
    assert.equal(outboundRow.surface_kind, 'advisory-channel');
  });

  it('a timed-out relay leaves the route held with a typed failure_code, posts no outbound reply, and never falls back to Master', async () => {
    setAllowlist();
    const fake = fakeAdvisorModule(() => ({ ok: false, code: 'ADVISOR_TURN_TIMEOUT', error: 'timed out' }));
    gateway._deps.advisor = () => fake.module;

    const accepted = await peerSays('ext-2', 'are you there?');
    const route = await gateway.advance(accepted.body.routeId);
    assert.equal(route.state, 'awaiting-master');
    assert.equal(route.failureCode, 'advisory-timeout');
    assert.equal(masterCalls.length, 0, 'no fallback to Master on timeout');
    const n = store.getDb().prepare("SELECT COUNT(*) AS n FROM bridge_outbound WHERE route_id = ? AND kind = 'reply'").get(accepted.body.routeId).n;
    assert.equal(n, 0, 'no outbound reply exists');
  });

  it('an engine-unavailable relay also holds, typed advisory-unavailable, with no fallback', async () => {
    setAllowlist();
    const fake = fakeAdvisorModule(() => ({ ok: false, code: 'ADVISOR_ENGINE_UNAVAILABLE', error: 'no engine' }));
    gateway._deps.advisor = () => fake.module;

    const accepted = await peerSays('ext-3', 'hi');
    const route = await gateway.advance(accepted.body.routeId);
    assert.equal(route.failureCode, 'advisory-unavailable');
    assert.equal(masterCalls.length, 0);
  });

  it('a relay whose reply the outbound filter refuses holds the route typed advisory-filtered, with no fallback and no outbound reply', async () => {
    setAllowlist();
    // A real credential shape -- lib/bridge-api.js's own existing sensitive-pattern filter refuses it.
    const fake = fakeAdvisorModule(() => ({ ok: true, text: 'here is a token: ghp_abcdefghijklmnopqrstuvwxyz123456' }));
    gateway._deps.advisor = () => fake.module;

    const accepted = await peerSays('ext-4', 'show me a secret');
    const route = await gateway.advance(accepted.body.routeId);
    assert.equal(route.failureCode, 'advisory-filtered');
    assert.equal(masterCalls.length, 0);
    const n = store.getDb().prepare("SELECT COUNT(*) AS n FROM bridge_outbound WHERE route_id = ? AND kind = 'reply'").get(accepted.body.routeId).n;
    assert.equal(n, 0);
  });

  it('a thrown runAdvisorTurn (the engine process itself errors) is caught and held, never left to crash the gateway pass', async () => {
    setAllowlist();
    gateway._deps.advisor = () => ({ PROTECTED_TOPICS_PREAMBLE: advisor.PROTECTED_TOPICS_PREAMBLE, runAdvisorTurn: () => { throw new Error('boom'); } });

    const accepted = await peerSays('ext-5', 'hi');
    const route = await gateway.advance(accepted.body.routeId);
    assert.equal(route.failureCode, 'advisory-unavailable');
    assert.equal(masterCalls.length, 0);
  });

  it('the operator posting on the pinned advisory channel follows the identical Morpheus-only path -- no special-casing to Master', async () => {
    setAllowlist();
    const fake = fakeAdvisorModule(() => ({ ok: true, text: 'answer for the operator' }));
    gateway._deps.advisor = () => fake.module;

    const accepted = await peerSays('ext-op-1', 'operator question', { authorId: ALLOWED.authorId });
    assert.equal(accepted.status, 202);
    const route = await gateway.advance(accepted.body.routeId);
    assert.equal(route.state, 'released');
    assert.equal(masterCalls.length, 0);
  });

  it('exact-once: calling advance twice on an already-released route never duplicates the outbound reply', async () => {
    setAllowlist();
    const fake = fakeAdvisorModule(() => ({ ok: true, text: 'one answer' }));
    gateway._deps.advisor = () => fake.module;

    const accepted = await peerSays('ext-6', 'hi');
    await gateway.advance(accepted.body.routeId);
    await gateway.advance(accepted.body.routeId);
    const n = store.getDb().prepare("SELECT COUNT(*) AS n FROM bridge_outbound WHERE route_id = ? AND kind = 'reply'").get(accepted.body.routeId).n;
    assert.equal(n, 1, 'exactly one outbound reply, not two');
  });

  describe('rate limits (#3444, Architect Ruling A683-3444-1 point 6)', () => {
    // Every message here is accepted and auto-advances through acceptInbound
    // (lib/bridge-gateway.js's own flow), which reaches the Advisor relay
    // regardless of which specific cap this test means to isolate -- a fake
    // advisor and a disabled cooldown keep each test fast, deterministic,
    // and about the one knob it names, not entangled with the real engine
    // or with the cooldown default.
    function isolate(overrides = {}) {
      setAllowlist({ advisoryReplyCooldownSeconds: 0, ...overrides });
      const fake = fakeAdvisorModule(() => ({ ok: true, text: 'answer' }));
      gateway._deps.advisor = () => fake.module;
    }

    it('refuses a peer author past the configured hourly cap', async () => {
      isolate({ advisoryAuthorHourlyCap: 1 });
      assert.equal((await peerSays('ext-cap-1', 'one')).status, 202);
      const second = await peerSays('ext-cap-2', 'two');
      assert.equal(second.status, 429);
      assert.equal(second.body.code, 'ADVISORY_AUTHOR_HOURLY_CAP');
    });

    it('a cap of 0 means no cap', async () => {
      isolate({ advisoryAuthorHourlyCap: 0 });
      assert.equal((await peerSays('ext-nocap-1', 'one')).status, 202);
      assert.equal((await peerSays('ext-nocap-2', 'two')).status, 202);
    });

    it('refuses once the GLOBAL hourly cap is reached, even from a second allowlisted author', async () => {
      isolate({ advisoryGlobalHourlyCap: 1, advisoryAuthors: `${PEER_ID},peer-2` });
      assert.equal((await peerSays('ext-g-1', 'one')).status, 202);
      const second = await gateway.acceptInbound({
        externalId: 'ext-g-2', authorId: 'peer-2', spaceId: ALLOWED.spaceId, channelId: ADVISORY_ID, text: 'two'
      });
      assert.equal(second.status, 429);
      assert.equal(second.body.code, 'ADVISORY_GLOBAL_HOURLY_CAP');
    });

    it('refuses a new peer message inside the reply cooldown window after a delivered reply', async () => {
      setAllowlist({ advisoryReplyCooldownSeconds: 30, advisoryAuthorHourlyCap: 0, advisoryGlobalHourlyCap: 0 });
      const fake = fakeAdvisorModule(() => ({ ok: true, text: 'answer' }));
      gateway._deps.advisor = () => fake.module;
      const first = await peerSays('ext-cd-1', 'one');
      await gateway.advance(first.body.routeId);
      const second = await peerSays('ext-cd-2', 'two');
      assert.equal(second.status, 429);
      assert.equal(second.body.code, 'ADVISORY_REPLY_COOLDOWN');
    });

    it('admits a new message again once the cooldown window has elapsed', async () => {
      setAllowlist({ advisoryReplyCooldownSeconds: 30, advisoryAuthorHourlyCap: 0, advisoryGlobalHourlyCap: 0 });
      const fake = fakeAdvisorModule(() => ({ ok: true, text: 'answer' }));
      gateway._deps.advisor = () => fake.module;
      const first = await peerSays('ext-cd-3', 'one');
      await gateway.advance(first.body.routeId);
      clock = new Date(Date.parse(clock) + 31000).toISOString();
      const second = await peerSays('ext-cd-4', 'two');
      assert.equal(second.status, 202);
    });
  });
});

describe('lib/bridge-api.js: closeAdvisoryRelay, the internal outbound filter and close (#3444)', () => {
  /**
   * An advisory-channel route ready for its answer.
   * @param {string} routeId
   * @returns {void}
   */
  function awaitingRoute(routeId) {
    bridgeStore.routes.accept({
      routeId, externalId: `ext-${routeId}`, authorId: PEER_ID, spaceId: ALLOWED.spaceId, channelId: ADVISORY_ID,
      threadId: null, replyToExternalId: null, surfaceKind: 'advisory-channel', text: 'hi', digest: bridgeStore.digest('hi'), at: clock
    });
    store.getDb().prepare("UPDATE bridge_routes SET state = 'awaiting-master', version = version + 1 WHERE route_id = ?").run(routeId);
  }

  beforeEach(() => { setAllowlist(); });

  it('is not reachable as an HTTP route -- it is an internal helper only', () => {
    assert.ok(!api.ROUTES.some((r) => /advisor.?relay/i.test(r.path || '')), 'no route path mentions the advisor relay');
  });

  it('refuses a reply containing a credential/token/path shape, enqueuing nothing', () => {
    awaitingRoute('r-sensitive');
    const result = api.closeAdvisoryRelay('r-sensitive', 'your token is ghp_abcdefghijklmnopqrstuvwxyz123456');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ADVISORY_REPLY_CONTAINS_SENSITIVE_PATTERN');
    assert.equal(store.getDb().prepare("SELECT COUNT(*) AS n FROM bridge_outbound WHERE route_id = 'r-sensitive'").get().n, 0);
  });

  it('refuses a reply mentioning an operator-configured protected topic, case-insensitively, enqueuing nothing', () => {
    setAllowlist({ advisoryProtectedTopics: 'secret sauce' });
    awaitingRoute('r-topic');
    const result = api.closeAdvisoryRelay('r-topic', 'The Secret Sauce recipe is...');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ADVISORY_REPLY_CONTAINS_PROTECTED_TOPIC');
    assert.equal(store.getDb().prepare("SELECT COUNT(*) AS n FROM bridge_outbound WHERE route_id = 'r-topic'").get().n, 0);
  });

  it('truncates a reply over the configured max length rather than refusing it outright', () => {
    setAllowlist({ advisoryMaxReplyLength: 10 });
    awaitingRoute('r-long');
    const result = api.closeAdvisoryRelay('r-long', 'this reply is much longer than ten characters');
    assert.equal(result.ok, true);
    const stored = bridgeStore.routes.body('r-long', 'answer').text;
    assert.ok(stored.length <= 10);
    assert.ok(stored.endsWith('…'));
  });

  it('refuses a non-advisory route outright', () => {
    bridgeStore.routes.accept({
      routeId: 'r-guild', externalId: 'ext-r-guild', authorId: ALLOWED.authorId, spaceId: ALLOWED.spaceId, channelId: ALLOWED.channelId,
      threadId: null, replyToExternalId: null, surfaceKind: 'guild-channel', text: 'hi', digest: bridgeStore.digest('hi'), at: clock
    });
    const result = api.closeAdvisoryRelay('r-guild', 'an answer');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NOT_ADVISORY_ROUTE');
  });

  it('refuses an empty or whitespace-only reply', () => {
    awaitingRoute('r-empty');
    assert.equal(api.closeAdvisoryRelay('r-empty', '   ').ok, false);
  });

  it('a second close attempt on an already-closed route is refused, never duplicating the outbound reply (idempotency)', () => {
    awaitingRoute('r-twice');
    assert.equal(api.closeAdvisoryRelay('r-twice', 'first answer').ok, true);
    const second = api.closeAdvisoryRelay('r-twice', 'second answer');
    assert.equal(second.ok, false);
    assert.equal(store.getDb().prepare("SELECT COUNT(*) AS n FROM bridge_outbound WHERE route_id = 'r-twice'").get().n, 1);
  });
});
