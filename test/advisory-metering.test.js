'use strict';

// #3512: advisory metering -- per-author daily prompt and token quotas,
// prompt and token-weighted credit burn, prepaid non-expiring credit, the
// zero-LLM exhaustion reply, operator overrides and the operator-present
// grace window, the operator's own per-model rates, the advisory server
// pinned apart from the operator's, and the guards a permitted bot is held
// to. Three layers:
//
//   - lib/advisory-metering.js: the pure rules, each on its own.
//   - lib/bridge-gateway.js: metering applied to real advisory routes, with
//     the Advisor faked so every engine call is counted -- an exhausted peer
//     must cost zero of them.
//   - lib/bridge-api.js: the operator's routes, called through their declared
//     route entries.
//
// Every id is synthetic: no real Discord snowflake, author, server, URL or
// price appears here.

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
const metering = require('../lib/advisory-metering');

const ALLOWED = { authorId: 'operator-1', spaceId: 'operator-space-1', channelId: 'operator-chan-1' };
const ADVISORY_ID = 'advisory-chan-1';
const ADVISORY_SPACE = 'advisory-space-1';
const PEER = 'peer-1';
const PEER_2 = 'peer-2';
const BOT = 'peer-bot-1';
const TOP_UP = 'https://pay.example.test/advisory?plan=basic';
const OPERATOR = { user: 'operator@example.test' };

let tmpDir;
let clock;
let realDeps;
let masterCalls;

/**
 * Move the shared clock on.
 * @param {number} seconds - How far.
 * @returns {void}
 */
function later(seconds) {
  clock = new Date(Date.parse(clock) + seconds * 1000).toISOString();
}

/**
 * Pin the operator's surface and an enabled advisory surface with no mention
 * gate, no consecutive-turn cap and no reply cooldown, so each test sees only
 * the metering it sets up.
 * @param {object} [overrides] - `allow.<key>` settings, unprefixed.
 * @returns {void}
 */
function setAllowlist(overrides = {}) {
  bridgeStore.settings.set('enabled', 'true');
  bridgeStore.settings.set('allow.author', ALLOWED.authorId);
  bridgeStore.settings.set('allow.space', ALLOWED.spaceId);
  bridgeStore.settings.set('allow.channel', ALLOWED.channelId);
  bridgeStore.settings.set('allow.advisoryChannel', ADVISORY_ID);
  bridgeStore.settings.set('allow.advisoryAuthors', [PEER, PEER_2].join(','));
  bridgeStore.settings.set('allow.advisoryEnabled', 'true');
  bridgeStore.settings.set('allow.advisoryRequireMention', 'false');
  bridgeStore.settings.set('allow.advisoryMaxConsecutiveTurns', '0');
  bridgeStore.settings.set('allow.advisoryReplyCooldownSeconds', '0');
  for (const [key, value] of Object.entries(overrides)) bridgeStore.settings.set(`allow.${key}`, String(value));
}

/**
 * Turn metering on through the operator's own route.
 * @param {object} body - The metering change.
 * @returns {object} The route's answer body.
 */
function meter(body) {
  const answer = api.routeFor('POST', '/api/bridge/operator/advisory-metering').handler({ body: { enabled: true, ...body } }, OPERATOR);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
}

let seq = 0;

/**
 * An advisory-channel message, accepted and served in the same call.
 * @param {string} authorId - Its author.
 * @param {string} [text] - Its text.
 * @param {object} [over] - Field overrides.
 * @returns {Promise<{status: number, body: object}>}
 */
function says(authorId, text = 'a question', over = {}) {
  return gateway.acceptInbound({
    externalId: `ext-${++seq}`, authorId, spaceId: ALLOWED.spaceId, channelId: ADVISORY_ID, text, ...over
  });
}

/**
 * Install a fake Advisor that counts its turns and answers with `text`.
 * @param {object} [result] - Fields of a successful turn.
 * @param {number} [delayMs] - How long each turn takes.
 * @returns {{calls: string[]}}
 */
function fakeAdvisor(result = {}, delayMs = 0) {
  const calls = [];
  gateway._deps.advisor = () => ({
    PROTECTED_TOPICS_PREAMBLE: advisor.PROTECTED_TOPICS_PREAMBLE,
    runAdvisorTurn: (prompt) => {
      calls.push(prompt);
      const answer = { ok: true, text: 'an answer', engineId: 'claude', model: 'model-a', ...result };
      return delayMs ? new Promise((resolve) => setTimeout(() => resolve(answer), delayMs)) : Promise.resolve(answer);
    }
  });
  return { calls };
}

/**
 * What a route's posted reply was, and under which label.
 * @param {string} routeId - Route id.
 * @returns {{label: string, text: string}|null}
 */
function replyOf(routeId) {
  const row = store.getDb().prepare("SELECT source_label, text FROM bridge_outbound WHERE route_id = ? AND kind = 'reply'").get(routeId);
  return row ? { label: row.source_label, text: row.text } : null;
}

/**
 * Every ledger row, oldest first.
 * @returns {object[]}
 */
function ledger() {
  return store.getDb().prepare('SELECT * FROM bridge_advisory_ledger ORDER BY entry_id').all();
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-advisory-metering-'));
  store._setBasePath(tmpDir);
  store.init();
  clock = '2026-12-02T10:00:00.000Z';
  realDeps = { ...gateway._deps };
  masterCalls = [];
  Object.assign(gateway._deps, {
    now: () => clock,
    wallClock: () => Date.parse(clock),
    master: () => {
      masterCalls.push(new Error().stack);
      return {
        masterLiveness: () => ({ live: true, answered: true, cause: null }),
        ensureMasterSession: () => ({ created: false }),
        getMasterMedusaStatus: () => ({ workspaceId: 'ws_master' }),
        masterListenerEnabled: () => true
      };
    },
    medusa: () => ({ sendSystemMessage: () => { throw new Error('advisory-channel must never notify Medusa'); } })
  });
  setAllowlist();
});

afterEach(() => {
  Object.assign(gateway._deps, realDeps);
  gateway._reset();
  advisor._resetAdvisorTurnQueueForTesting();
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('lib/advisory-metering.js: the rules (#3512)', () => {
  it('buckets by UTC day and resets at the next UTC midnight, across month and year ends', () => {
    assert.equal(metering.usageDay('2026-12-02T23:59:59.999Z'), '2026-12-02');
    assert.equal(metering.nextResetAt('2026-12-02T10:00:00.000Z'), '2026-12-03T00:00:00.000Z');
    assert.equal(metering.nextResetAt('2026-12-31T23:00:00.000Z'), '2027-01-01T00:00:00.000Z');
    assert.equal(metering.nextResetAt('2026-02-28T00:00:00.000Z'), '2026-03-01T00:00:00.000Z');
  });

  it('takes an engine\'s own token counts, and otherwise estimates exactly ceil((in + out) / 4) for the turn', () => {
    assert.deepEqual(metering.turnTokens('x'.repeat(10), 'y'.repeat(10), { inputTokens: 7, outputTokens: 3 }),
      { inputTokens: 7, outputTokens: 3, estimated: false });
    const est = metering.turnTokens('x'.repeat(5), 'y'.repeat(6), null);
    assert.equal(est.inputTokens + est.outputTokens, Math.ceil(11 / 4), 'the two halves add up to the spec formula');
    assert.deepEqual(est, { inputTokens: 2, outputTokens: 1, estimated: true });
    assert.equal(metering.turnTokens('x', '', { inputTokens: 1.5, outputTokens: 2 }).estimated, true, 'a malformed count is no count');
    assert.equal(metering.turnTokens('x', '', { inputTokens: -1, outputTokens: 2 }).estimated, true);
  });

  it('burns one credit per prompt, or ceil(tokens / tokensPerCredit) when token-weighted', () => {
    assert.equal(metering.creditsFor({ mode: 'prompt', tokensPerCredit: 1000 }, 99999), 1);
    assert.equal(metering.creditsFor({ mode: 'token_weighted', tokensPerCredit: 1000 }, 1000), 1);
    assert.equal(metering.creditsFor({ mode: 'token_weighted', tokensPerCredit: 1000 }, 1001), 2);
    assert.equal(metering.creditsFor({ mode: 'token_weighted', tokensPerCredit: 1000 }, 50000), 50, 'a large paste costs in proportion');
    assert.deepEqual(metering.METERING_MODES, ['prompt', 'token_weighted']);
  });

  it('admits by override, then grace, then the free allowance, then prepaid credit, and is otherwise exhausted', () => {
    const config = { dailyPromptCap: 2, dailyTokenCap: 100 };
    const base = { config, freeUsage: { prompts: 2, tokens: 0 }, bonusCredits: 0, overrideActive: false, graceActive: false };
    assert.deepEqual(metering.admit(base), { exhausted: true });
    assert.deepEqual(metering.admit({ ...base, bonusCredits: 1 }), { funding: 'bonus' });
    assert.deepEqual(metering.admit({ ...base, graceActive: true, bonusCredits: 1 }), { funding: 'grace' });
    assert.deepEqual(metering.admit({ ...base, overrideActive: true, graceActive: true }), { funding: 'override' });
    assert.deepEqual(metering.admit({ ...base, freeUsage: { prompts: 1, tokens: 0 } }), { funding: 'free' });
    assert.deepEqual(metering.admit({ ...base, freeUsage: { prompts: 0, tokens: 100 } }), { exhausted: true }, 'the token cap alone exhausts');
    assert.equal(metering.freeAvailable({ dailyPromptCap: 0, dailyTokenCap: 0 }, { prompts: 1e6, tokens: 1e9 }), true, '0 means no cap');
    assert.deepEqual(metering.FUNDING, ['override', 'grace', 'free', 'bonus'], 'the order they are tried in');
  });

  it('takes a prepaid turn\'s cost off the balance down to zero and no further, and nothing for any other funding', () => {
    assert.equal(metering.bonusDebit('bonus', 1, 5), 1);
    assert.equal(metering.bonusDebit('bonus', 9, 4), 4);
    assert.equal(metering.bonusDebit('free', 9, 4), 0);
    assert.equal(metering.bonusDebit('override', 9, 4), 0);
  });

  it('estimates cost only from a rate the operator set, never a guessed price', () => {
    assert.equal(metering.estimateCostUsd(null, 1000, 1000), null);
    assert.equal(metering.estimateCostUsd({ inputPer1k: 0.5, outputPer1k: 2 }, 2000, 500), 2);
  });

  it('times an override from when it was pressed, and the rest of the day to the next UTC midnight', () => {
    const at = '2026-12-02T22:30:00.000Z';
    assert.equal(metering.overrideExpiry('1h', at), '2026-12-02T23:30:00.000Z');
    assert.equal(metering.overrideExpiry('2h', at), '2026-12-03T00:30:00.000Z');
    assert.equal(metering.overrideExpiry('rest-of-day', at), '2026-12-03T00:00:00.000Z');
    assert.deepEqual(metering.OVERRIDE_DURATIONS, ['1h', '2h', 'rest-of-day']);
  });

  it('writes the exhaustion reply with the reset time, and a top-up link carrying the peer\'s id only when one is configured', () => {
    assert.equal(metering.topUpLink(null, PEER), null);
    const link = new URL(metering.topUpLink(TOP_UP, PEER));
    assert.equal(link.searchParams.get('client_reference_id'), PEER);
    assert.equal(link.searchParams.get('plan'), 'basic', 'the operator\'s own query is kept');
    assert.equal(new URL(metering.topUpLink(`${TOP_UP}&client_reference_id=someone-else`, PEER)).searchParams.getAll('client_reference_id').join(),
      PEER, 'set, never appended twice');
    const bare = metering.exhaustionText({ resetAt: '2026-12-03T00:00:00.000Z', topUpUrl: null, authorId: PEER });
    assert.match(bare, /resets at 2026-12-03T00:00:00\.000Z/);
    assert.ok(!/http/.test(bare), 'no link without a configured URL');
    assert.match(metering.exhaustionText({ resetAt: '2026-12-03T00:00:00.000Z', topUpUrl: TOP_UP, authorId: PEER }), /client_reference_id=peer-1/);
  });

  it('checks a metering change strictly, field by field, keeping what the change leaves out', () => {
    const current = { ...metering.DEFAULTS };
    assert.deepEqual(metering.normalizeConfig({}, current), { config: current }, 'nothing sent changes nothing');
    assert.equal(metering.normalizeConfig({ topUpUrl: '' }, { ...current, topUpUrl: TOP_UP }).config.topUpUrl, null, 'blank clears it');
    const refused = (body) => assert.ok(metering.normalizeConfig(body, current).error, JSON.stringify(body));
    refused({ enabled: 'yes' });
    refused({ mode: 'per-word' });
    refused({ mode: 'token_weighted', tokensPerCredit: 0 });
    refused({ tokensPerCredit: 1.5 });
    refused({ tokensPerCredit: metering.LIMITS.tokensPerCredit + 1 });
    refused({ dailyPromptCap: -1 });
    refused({ dailyTokenCap: 2.5 });
    refused({ maxInboundLength: metering.LIMITS.maxInboundLength + 1 });
    refused({ operatorGraceMinutes: metering.LIMITS.operatorGraceMinutes + 1 });
    refused({ topUpUrl: 'http://pay.example.test/plain' });
    refused({ topUpUrl: 'https://user:secret@pay.example.test/' });
    refused({ topUpUrl: 'not a url' });
    refused({ topUpUrl: `https://pay.example.test/${'x'.repeat(metering.LIMITS.topUpUrlLength)}` });
  });

  it('stores every rate it accepts exactly, at the precision boundary, and refuses a nonzero rate too small to price (#3537 R2)', () => {
    const { ratePer1kMinPositive: floor, ratePer1k: ceiling } = metering.LIMITS;
    for (const n of [0, floor, 1e-11, 0.1 + 0.2, 0.003, 123.456789012345, ceiling - 1e-13, ceiling]) {
      const checked = metering.normalizeRate({ model: 'model-a', inputPer1kUsd: n, outputPer1kUsd: n });
      assert.ok(checked.rate, `accepted: ${n}`);
      const back = metering.parseRate(metering.formatRate(checked.rate));
      assert.ok(back && Object.is(back.inputPer1k, n) && Object.is(back.outputPer1k, n), `${n} read back as ${JSON.stringify(back)}`);
    }
    assert.equal(metering.formatRate({ inputPer1k: 1e-11, outputPer1k: 0.1 + 0.2 }), '1e-11,0.30000000000000004', 'never rounded on the way out');
    for (const n of [floor * 0.999, 5e-324, ceiling * (1 + 1e-15), -1, NaN, Infinity]) {
      assert.ok(metering.normalizeRate({ model: 'model-a', inputPer1kUsd: n, outputPer1kUsd: 1 }).error, `refused: ${n}`);
    }
    for (const stored of ['1e-13,1', '2000,1', '1e400,1', '-1,1', '0x10,1']) {
      assert.equal(metering.parseRate(stored), null, `a stored ${stored} is no rate, never a different price`);
    }
    assert.ok(metering.estimateCostUsd({ inputPer1k: floor, outputPer1k: 0 }, 1, 0) > 0, 'the smallest rate prices one token above zero, unrounded');
  });

  it('reads a stored rate\'s zero from its own digits: text that underflows to zero is no rate, never a free one (#3537 R3)', () => {
    for (const stored of ['1e-999,1', '1,1e-999', '0.1e-998,1', '9e-1000,1', '1.5e-400,0', '00001e-999,1']) {
      assert.equal(metering.parseRate(stored), null, `${stored} names a nonzero rate the number cannot hold: unpriced`);
    }
    for (const stored of ['0,0', '0.0,0', '0e5,0', '0.000e-999,0', '00.000e+12,0']) {
      assert.deepEqual(metering.parseRate(stored), { inputPer1k: 0, outputPer1k: 0 }, `${stored} is a deliberate zero`);
    }
    assert.deepEqual(metering.parseRate('0e-999,1e-12'), { inputPer1k: 0, outputPer1k: 1e-12 }, 'a zero beside the smallest rate');
    assert.equal(metering.parseRate('1e400,1'), null, 'overflow is no rate either');
    assert.equal(metering.parseRate('9.99e-13,1'), null, 'and the 1e-12 floor still holds on read');
  });

  it('keeps a stored underflowing rate unpriced end to end, never priced as free (#3537 R3)', async () => {
    fakeAdvisor({ model: 'model-a' });
    meter({});
    bridgeStore.advisoryMetering.setRate('model-a', '1e-999,1');
    await says(PEER);
    assert.equal(ledger()[0].estimated_cost_usd, null, 'unpriced, not $0');
    assert.deepEqual(api.routeFor('GET', '/api/bridge/operator/advisory-usage').handler({ query: {} }, OPERATOR).body.rates, [],
      'and not listed as a rate at all');
  });

  it('keeps a per-model rate in a form it reads back exactly, and refuses a model name or amount it cannot hold', () => {
    const checked = metering.normalizeRate({ model: 'model-a', inputPer1kUsd: 0.003, outputPer1kUsd: 0.015 });
    assert.deepEqual(metering.parseRate(metering.formatRate(checked.rate)), { inputPer1k: 0.003, outputPer1k: 0.015 });
    assert.equal(metering.parseRate('1,two'), null);
    assert.equal(metering.parseRate(null), null);
    assert.ok(metering.normalizeRate({ model: 'has space', inputPer1kUsd: 1, outputPer1kUsd: 1 }).error);
    assert.ok(metering.normalizeRate({ model: 'model-a', inputPer1kUsd: -1, outputPer1kUsd: 1 }).error);
    assert.ok(metering.MODEL_KEY.test('provider/model-a:latest'), 'a model name with a provider and a tag fits a rate key');
  });
});

describe('lib/bridge-gateway.js: metering applied before any engine call (#3512)', () => {
  it('leaves the advisory surface exactly as it was while metering is off: every turn served, nothing recorded', async () => {
    const fake = fakeAdvisor();
    for (let i = 0; i < 3; i++) assert.equal((await says(PEER)).status, 202);
    assert.equal(fake.calls.length, 3);
    assert.equal(ledger().length, 0);
    assert.equal(gateway.advisoryMeteringConfig().enabled, false);
  });

  it('answers a peer past the daily prompt cap with the server\'s own reply -- zero engine calls -- naming the reset and the top-up link', async () => {
    const fake = fakeAdvisor();
    meter({ dailyPromptCap: 2, topUpUrl: TOP_UP });
    await says(PEER);
    await says(PEER);
    const third = await says(PEER);
    assert.equal(fake.calls.length, 2, 'the exhausted turn never reached the engine');
    assert.equal(third.body.state, 'released');
    const reply = replyOf(third.body.routeId);
    assert.equal(reply.label, 'Advisory allowance');
    assert.match(reply.text, /resets at 2026-12-03T00:00:00\.000Z/);
    assert.equal(new URL(reply.text.match(/https:\S+/)[0]).searchParams.get('client_reference_id'), PEER);
    assert.equal(masterCalls.length, 0, 'never a fallback to Master');
    assert.deepEqual(ledger().map((r) => r.funding), ['free', 'free']);
    assert.equal((await says(PEER_2)).body.state, 'released', 'another peer\'s allowance is their own');
    assert.equal(fake.calls.length, 3);
  });

  it('spends prepaid credit once the free allowance is used, and only then, and exhausts when it is gone', async () => {
    const fake = fakeAdvisor();
    meter({ dailyPromptCap: 1 });
    bridgeStore.advisoryMetering.grant(PEER, 1);
    await says(PEER);
    assert.equal(bridgeStore.advisoryMetering.balance(PEER), 1, 'the free turn left the prepaid balance alone');
    await says(PEER);
    assert.equal(bridgeStore.advisoryMetering.balance(PEER), 0);
    const exhausted = await says(PEER);
    assert.equal(fake.calls.length, 2);
    assert.equal(replyOf(exhausted.body.routeId).label, 'Advisory allowance');
    assert.deepEqual(ledger().map((r) => [r.funding, r.credits_burned, r.bonus_debited]), [['free', 1, 0], ['bonus', 1, 1]]);
  });

  it('burns token-weighted credit in proportion to the turn, and a prepaid turn costing more than is left takes the balance to zero', async () => {
    fakeAdvisor({ text: 'z'.repeat(40) });
    meter({ mode: 'token_weighted', tokensPerCredit: 10, dailyPromptCap: 1 });
    bridgeStore.advisoryMetering.grant(PEER, 3);
    await says(PEER, 'first');
    await says(PEER, 'y'.repeat(400));
    const [free, paid] = ledger();
    assert.equal(free.credits_burned, Math.ceil((free.input_tokens + free.output_tokens) / 10));
    assert.ok(paid.credits_burned > 3, 'a long message costs more than the balance');
    assert.equal(paid.bonus_debited, 3, 'the debit stops at what was left');
    assert.equal(paid.tokens_estimated, 1, 'no engine counts, so the estimate');
    assert.equal(bridgeStore.advisoryMetering.balance(PEER), 0);
  });

  it('exhausts on the daily token cap as well as the prompt cap', async () => {
    const fake = fakeAdvisor({ text: 'z'.repeat(400) });
    meter({ dailyTokenCap: 50 });
    await says(PEER);
    const second = await says(PEER);
    assert.equal(fake.calls.length, 1);
    assert.equal(replyOf(second.body.routeId).label, 'Advisory allowance');
  });

  it('lets an operator override through, unspent, until it is cleared', async () => {
    const fake = fakeAdvisor();
    meter({ dailyPromptCap: 1 });
    await says(PEER);
    api.routeFor('POST', '/api/bridge/operator/advisory-override').handler({ body: { authorId: PEER, duration: '1h' } }, OPERATOR);
    await says(PEER);
    await says(PEER);
    assert.equal(fake.calls.length, 3);
    assert.deepEqual(bridgeStore.advisoryMetering.freeUsage(PEER, '2026-12-02'), { prompts: 1, tokens: ledger()[0].input_tokens + ledger()[0].output_tokens },
      'override turns are recorded but never counted against the free allowance');
    later(3601);
    const expired = await says(PEER);
    assert.equal(replyOf(expired.body.routeId).label, 'Advisory allowance', 'the override has run out');
    api.routeFor('POST', '/api/bridge/operator/advisory-override').handler({ body: { authorId: PEER, duration: 'rest-of-day' } }, OPERATOR);
    api.routeFor('POST', '/api/bridge/operator/advisory-override').handler({ body: { authorId: PEER, duration: 'clear' } }, OPERATOR);
    assert.equal(replyOf((await says(PEER)).body.routeId).label, 'Advisory allowance', 'cleared means at once');
  });

  it('opens the operator-present grace window when the operator posts in the advisory channel, and closes it on time', async () => {
    const fake = fakeAdvisor();
    meter({ dailyPromptCap: 1, operatorGraceMinutes: 30 });
    await says(PEER);
    await says(ALLOWED.authorId, 'I am here');
    later(60);
    await says(PEER);
    assert.equal(ledger().at(-1).funding, 'grace');
    later(30 * 60);
    assert.equal(replyOf((await says(PEER)).body.routeId).label, 'Advisory allowance');
    assert.equal(fake.calls.length, 3, 'two peer turns and the operator\'s own');
  });

  it('never meters the operator\'s own advisory messages', async () => {
    const fake = fakeAdvisor();
    meter({ dailyPromptCap: 1 });
    for (let i = 0; i < 3; i++) await says(ALLOWED.authorId);
    assert.equal(fake.calls.length, 3);
    assert.equal(ledger().length, 0);
  });

  it('gives the free allowance back at UTC midnight', async () => {
    const fake = fakeAdvisor();
    meter({ dailyPromptCap: 1 });
    clock = '2026-12-02T23:59:00.000Z';
    await says(PEER);
    assert.equal(replyOf((await says(PEER)).body.routeId).label, 'Advisory allowance');
    clock = '2026-12-03T00:00:01.000Z';
    await says(PEER);
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(ledger().map((r) => r.usage_day), ['2026-12-02', '2026-12-03']);
  });

  it('prices a turn only by a rate the operator set for the model the Advisor reported', async () => {
    fakeAdvisor({ model: 'model-a' });
    meter({});
    api.routeFor('POST', '/api/bridge/operator/advisory-rates').handler({ body: { model: 'model-a', inputPer1kUsd: 1, outputPer1kUsd: 2 } }, OPERATOR);
    await says(PEER, 'x'.repeat(3000));
    const priced = ledger()[0];
    assert.equal(priced.model_used, 'model-a');
    assert.equal(priced.estimated_cost_usd, metering.estimateCostUsd({ inputPer1k: 1, outputPer1k: 2 }, priced.input_tokens, priced.output_tokens));
  });

  it('keeps a tiny rate exact through the operator route, storage and a fresh read, and prices a turn by it above zero (#3537 R2)', async () => {
    fakeAdvisor({ model: 'model-a' });
    meter({});
    const tiny = metering.LIMITS.ratePer1kMinPositive;
    const set = api.routeFor('POST', '/api/bridge/operator/advisory-rates').handler(
      { body: { model: 'model-a', inputPer1kUsd: tiny, outputPer1kUsd: 1e-11 } }, OPERATOR);
    assert.deepEqual(set.body.rates, [{ model: 'model-a', inputPer1kUsd: tiny, outputPer1kUsd: 1e-11 }]);
    assert.equal(bridgeStore.advisoryMetering.rate('model-a'), '1e-12,1e-11', 'stored as written, not as zero');
    // A fresh process reads only what is stored.
    store.close();
    store._setBasePath(tmpDir);
    store.init();
    setAllowlist();
    await says(PEER, 'a question');
    const turn = ledger()[0];
    assert.ok(turn.estimated_cost_usd > 0, `priced at ${turn.estimated_cost_usd}`);
    assert.equal(turn.estimated_cost_usd, metering.estimateCostUsd({ inputPer1k: tiny, outputPer1k: 1e-11 }, turn.input_tokens, turn.output_tokens));
    const read = api.routeFor('GET', '/api/bridge/operator/advisory-usage').handler({ query: {} }, OPERATOR).body;
    assert.equal(read.authors[0].estimatedCostUsd, turn.estimated_cost_usd, 'the usage read reports it unrounded');
    assert.equal(read.authors[0].unpricedTurns, 0);
  });

  it('never invents a model for a turn the engine\'s default answered: unknown and unpriced, even with a rate set under the engine\'s name', async () => {
    // The Advisor names its engine but no model: nothing was pinned, so the
    // engine's own default answered and nothing reported which model that was.
    fakeAdvisor({ engineId: 'claude', model: null });
    meter({});
    for (const model of ['claude:default', 'claude']) {
      api.routeFor('POST', '/api/bridge/operator/advisory-rates').handler({ body: { model, inputPer1kUsd: 5, outputPer1kUsd: 5 } }, OPERATOR);
    }
    await says(PEER);
    assert.deepEqual([ledger()[0].model_used, ledger()[0].estimated_cost_usd], [null, null]);
    assert.equal(api.routeFor('GET', '/api/bridge/operator/advisory-usage').handler({ query: {} }, OPERATOR).body.authors[0].unpricedTurns, 1,
      'and the usage read counts it as unpriced');
  });

  it('tolerates a turn result with no engine or model at all: it is still recorded and posted, unpriced', async () => {
    // An Advisor from before #3512 (or any stub) returns only {ok, text}.
    gateway._deps.advisor = () => ({
      PROTECTED_TOPICS_PREAMBLE: advisor.PROTECTED_TOPICS_PREAMBLE,
      runAdvisorTurn: () => Promise.resolve({ ok: true, text: 'an answer' })
    });
    meter({});
    const answered = await says(PEER);
    assert.equal(replyOf(answered.body.routeId).label, 'Morpheus Advisor');
    assert.deepEqual([ledger()[0].model_used, ledger()[0].estimated_cost_usd], [null, null]);
  });

  it('refuses a peer message over the operator\'s advisory length cap before it is ever accepted, and never the operator\'s', async () => {
    fakeAdvisor();
    meter({ maxInboundLength: 20 });
    const refused = await says(PEER, 'x'.repeat(21));
    assert.deepEqual([refused.status, refused.body.code], [413, 'ADVISORY_INBOUND_TOO_LONG']);
    assert.equal(store.getDb().prepare("SELECT COUNT(*) AS n FROM bridge_routes WHERE surface_kind = 'advisory-channel'").get().n, 0);
    assert.equal((await says(ALLOWED.authorId, 'x'.repeat(21))).status, 202);
    assert.equal((await says(PEER, 'x'.repeat(20))).status, 202);
  });

  it('admits two messages racing for the last of an allowance one at a time: one engine turn, one exhaustion reply', async () => {
    const fake = fakeAdvisor({}, 20);
    meter({ dailyPromptCap: 1 });
    const [a, b] = await Promise.all([says(PEER), says(PEER)]);
    assert.equal(fake.calls.length, 1, 'never both admitted before either was recorded');
    assert.deepEqual([replyOf(a.body.routeId).label, replyOf(b.body.routeId).label].sort(), ['Advisory allowance', 'Morpheus Advisor']);
    assert.equal(ledger().length, 1);
  });

  it('holds a turn it could not record rather than post an answer nobody was charged for', async () => {
    fakeAdvisor();
    meter({ dailyPromptCap: 5 });
    const realRecord = bridgeStore.advisoryMetering.record;
    bridgeStore.advisoryMetering.record = () => { throw new Error('disk full'); };
    try {
      const held = await says(PEER);
      const route = bridgeStore.routes.get(held.body.routeId);
      assert.deepEqual([route.state, route.failureCode], ['awaiting-master', 'advisory-unmetered']);
      assert.equal(replyOf(held.body.routeId), null);
    } finally {
      bridgeStore.advisoryMetering.record = realRecord;
    }
  });
});

describe('lib/bridge-gateway.js: a separate advisory server, and its permitted bots (#3512)', () => {
  it('matches the advisory channel within its own server, while the operator\'s surface still answers only to the operator\'s server', async () => {
    fakeAdvisor();
    setAllowlist({ advisorySpace: ADVISORY_SPACE });
    assert.equal((await says(PEER, 'hi', { spaceId: ADVISORY_SPACE })).status, 202);
    assert.equal((await says(PEER, 'hi', { spaceId: ALLOWED.spaceId })).body.code, 'NOT_ALLOWLISTED', 'the advisory channel id claimed from the operator\'s server');
    const fromAdvisoryServer = await gateway.acceptInbound({
      externalId: `ext-${++seq}`, authorId: ALLOWED.authorId, spaceId: ADVISORY_SPACE, channelId: ALLOWED.channelId, text: 'hi'
    });
    assert.equal(fromAdvisoryServer.body.code, 'NOT_ALLOWLISTED', 'the operator\'s channel id claimed from the advisory server is not the operator\'s surface');
    assert.equal(gateway.allowlist().advisorySpaceId, ADVISORY_SPACE);
  });

  it('hears a permitted bot only when it explicitly mentions the bridge, whatever advisoryRequireMention says, and never one answering the bridge', async () => {
    fakeAdvisor();
    setAllowlist({ advisoryBotAuthors: BOT, advisoryRequireMention: 'false' });
    const unmentioned = await says(BOT, 'hi', { mentionsOperator: true });
    assert.deepEqual([unmentioned.status, unmentioned.body.code], [403, 'ADVISORY_BOT_MENTION_REQUIRED'], 'the looser signal is not enough for a bot');
    const heard = await says(BOT, 'hi', { mentionsBot: true });
    assert.equal(heard.status, 202);
    // The bridge's answer to it, recorded as posted the way the helper records a message Discord confirmed.
    const answer = store.getDb().prepare("SELECT outbound_id FROM bridge_outbound WHERE route_id = ? AND kind = 'reply'").get(heard.body.routeId);
    store.getDb().prepare(
      "INSERT INTO bridge_outbound_parts (part_external_id, outbound_id, part_index, part_count, kind, route_id, delivered_at) VALUES (?, ?, 0, 1, 'reply', ?, ?)"
    ).run('posted-by-bridge', answer.outbound_id, heard.body.routeId, clock);
    const loop = await says(BOT, 'hi', { mentionsBot: true, replyToExternalId: 'posted-by-bridge' });
    assert.deepEqual([loop.status, loop.body.code], [403, 'ADVISORY_BOT_SELF_REFERENCE']);
    const person = await says(PEER, 'hi', { replyToExternalId: 'posted-by-bridge' });
    assert.equal(person.status, 202, 'a person answering the bridge is the ordinary conversation');
    assert.equal((await says('stray-bot', 'hi', { mentionsBot: true })).body.code, 'NOT_ALLOWLISTED', 'a bot on no allowlist');
  });

  it('counts a permitted bot\'s turns toward the consecutive-turn cap like any peer\'s', async () => {
    fakeAdvisor();
    setAllowlist({ advisoryBotAuthors: BOT, advisoryMaxConsecutiveTurns: 2 });
    await says(BOT, 'one', { mentionsBot: true });
    await says(PEER, 'two');
    assert.equal((await says(BOT, 'three', { mentionsBot: true })).body.code, 'ADVISORY_LOOP_PAUSED');
  });
});

describe('lib/bridge-api.js: the operator\'s advisory metering routes (#3512)', () => {
  const post = (pathName, body) => api.routeFor('POST', `/api/bridge/operator/${pathName}`).handler({ body }, OPERATOR);
  const usage = (query) => api.routeFor('GET', '/api/bridge/operator/advisory-usage').handler({ query: query || {} }, OPERATOR);
  const auditRows = () => store.getDb().prepare("SELECT op, detail_json FROM bridge_audit WHERE op LIKE 'advisory-%' ORDER BY audit_seq").all();

  it('declares every route as the signed-in operator\'s', () => {
    for (const [method, pathName] of [['POST', 'advisory-metering'], ['POST', 'advisory-rates'], ['POST', 'advisory-override'],
      ['POST', 'advisory-credits'], ['GET', 'advisory-usage']]) {
      assert.equal(api.routeFor(method, `/api/bridge/operator/${pathName}`).principal, 'operator', pathName);
    }
  });

  it('sets metering, reads it back, and refuses a bad field whole, naming it', () => {
    const set = post('advisory-metering', { enabled: true, mode: 'token_weighted', tokensPerCredit: 500, dailyPromptCap: 10, topUpUrl: TOP_UP });
    assert.equal(set.status, 200);
    assert.deepEqual(set.body.metering, { ...metering.DEFAULTS, enabled: true, mode: 'token_weighted', tokensPerCredit: 500, dailyPromptCap: 10, topUpUrl: TOP_UP });
    const bad = post('advisory-metering', { tokensPerCredit: 0, dailyPromptCap: 99 });
    assert.deepEqual([bad.status, bad.body.code], [400, 'BAD_ADVISORY_METERING']);
    assert.match(bad.body.error, /tokensPerCredit/);
    assert.equal(gateway.advisoryMeteringConfig().dailyPromptCap, 10, 'nothing of a refused change was applied');
  });

  it('reads a damaged stored value as its default, never as a broken limit', () => {
    bridgeStore.settings.set('allow.advisoryTokensPerCredit', '0');
    bridgeStore.settings.set('allow.advisoryMeteringMode', 'nonsense');
    bridgeStore.settings.set('allow.advisoryTopUpUrl', 'http://insecure.example.test/');
    const read = gateway.advisoryMeteringConfig();
    assert.deepEqual([read.tokensPerCredit, read.mode, read.topUpUrl, read.enabled], [1000, 'prompt', null, false]);
  });

  it('sets and clears a model\'s rate', () => {
    assert.deepEqual(post('advisory-rates', { model: 'model-a', inputPer1kUsd: 0.25, outputPer1kUsd: 1.5 }).body.rates,
      [{ model: 'model-a', inputPer1kUsd: 0.25, outputPer1kUsd: 1.5 }]);
    assert.equal(post('advisory-rates', { model: 'model a', inputPer1kUsd: 1, outputPer1kUsd: 1 }).body.code, 'BAD_ADVISORY_RATE');
    assert.deepEqual(post('advisory-rates', { model: 'model-a', clear: true }).body.rates, []);
  });

  it('overrides and grants only for a peer on the advisory allowlist, person or bot, and refuses a bad duration or amount', () => {
    setAllowlist({ advisoryBotAuthors: BOT });
    assert.equal(post('advisory-override', { authorId: 'nobody', duration: '1h' }).body.code, 'ADVISORY_PEER_UNKNOWN');
    assert.equal(post('advisory-override', { authorId: ALLOWED.authorId, duration: '1h' }).body.code, 'ADVISORY_PEER_UNKNOWN', 'the operator is never metered');
    assert.equal(post('advisory-override', { authorId: PEER, duration: '3h' }).body.code, 'BAD_ADVISORY_OVERRIDE');
    assert.deepEqual(post('advisory-override', { authorId: BOT, duration: '2h' }).body.override,
      { authorId: BOT, duration: '2h', setAt: clock, expiresAt: '2026-12-02T12:00:00.000Z' });
    assert.equal(post('advisory-credits', { authorId: PEER, credits: 0 }).body.code, 'BAD_ADVISORY_CREDITS');
    assert.equal(post('advisory-credits', { authorId: PEER, credits: metering.LIMITS.creditGrant + 1 }).body.code, 'BAD_ADVISORY_CREDITS');
    assert.equal(post('advisory-credits', { authorId: PEER, credits: 10 }).body.bonusCredits, 10);
    assert.equal(post('advisory-credits', { authorId: PEER, credits: 50 }).body.bonusCredits, 60, 'grants add up and never expire');
  });

  it('audits a usage read that answers, by operation and day, never a peer\'s id, and leaves a refused one unaudited like every refusal', () => {
    post('advisory-credits', { authorId: PEER, credits: 10 });
    const before = auditRows().length;
    assert.equal(usage({ day: 'yesterday' }).body.code, 'BAD_ADVISORY_DAY');
    assert.equal(auditRows().length, before, 'a refused read writes nothing');
    assert.equal(usage({ day: '2026-12-02' }).status, 200);
    const read = auditRows().at(-1);
    assert.equal(read.op, 'advisory-usage-read');
    assert.deepEqual(JSON.parse(read.detail_json), { day: '2026-12-02', peers: 1, user: OPERATOR.user });
    assert.ok(!read.detail_json.includes(PEER));
  });

  it('audits every change by operation alone: never a peer\'s id', () => {
    post('advisory-metering', { enabled: true });
    post('advisory-credits', { authorId: PEER, credits: 10 });
    post('advisory-override', { authorId: PEER, duration: '1h' });
    post('advisory-rates', { model: 'model-a', inputPer1kUsd: 1, outputPer1kUsd: 1 });
    const rows = auditRows();
    assert.deepEqual(rows.map((r) => r.op), ['advisory-metering', 'advisory-credit-grant', 'advisory-override-set', 'advisory-rate-set']);
    for (const row of rows) assert.ok(!String(row.detail_json).includes(PEER), row.op);
  });

  it('reads one day\'s usage per peer, with what each has left, their prepaid balance, a live override and the cost estimate', async () => {
    fakeAdvisor({ model: 'model-a' });
    meter({ dailyPromptCap: 3 });
    post('advisory-rates', { model: 'model-a', inputPer1kUsd: 1, outputPer1kUsd: 1 });
    await says(PEER);
    post('advisory-credits', { authorId: PEER_2, credits: 5 });
    post('advisory-override', { authorId: PEER_2, duration: '1h' });
    const read = usage();
    assert.equal(read.status, 200);
    assert.deepEqual([read.body.day, read.body.resetAt], ['2026-12-02', '2026-12-03T00:00:00.000Z']);
    const [one, two] = read.body.authors;
    assert.deepEqual([one.authorId, one.prompts, one.freePromptsLeft, one.freeTokensLeft, one.bonusCredits, one.override, one.unpricedTurns],
      [PEER, 1, 2, null, 0, null, 0]);
    assert.ok(one.estimatedCostUsd > 0);
    assert.deepEqual([two.authorId, two.prompts, two.bonusCredits, two.override.duration, two.estimatedCostUsd], [PEER_2, 0, 5, '1h', null]);
    assert.deepEqual(usage({ day: '2026-12-01' }).body.authors.map((a) => a.authorId), [PEER_2], 'a peer with credit or an override is listed on any day');
    assert.equal(usage({ day: '2026-02-30' }).body.code, 'BAD_ADVISORY_DAY');
    assert.equal(usage({ day: 'yesterday' }).body.code, 'BAD_ADVISORY_DAY');
  });

  it('pins the advisory server and the bot list on the advisory allowlist, an id never both a person and a bot', () => {
    const set = post('advisory-allowlist', { advisoryChannelId: ADVISORY_ID, advisoryAuthorIds: [], advisoryBotAuthorIds: [BOT],
      advisorySpaceId: ADVISORY_SPACE, advisoryEnabled: true });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual([set.body.allowlist.advisorySpaceId, set.body.allowlist.advisoryBotAuthorIds, set.body.allowlist.advisoryEnabled],
      [ADVISORY_SPACE, [BOT], true], 'a bot-only advisory surface is a valid one');
    assert.equal(post('advisory-allowlist', { advisoryAuthorIds: [BOT], advisoryBotAuthorIds: [BOT] }).body.code, 'BAD_ALLOWLIST', 'in both lists');
    const twice = post('advisory-allowlist', { advisoryAuthorIds: [PEER, PEER] });
    assert.deepEqual([twice.status, twice.body.code], [400, 'BAD_ALLOWLIST'], 'a person named twice');
    assert.match(twice.body.error, /advisoryAuthorIds may not name an id twice/);
    const botTwice = post('advisory-allowlist', { advisoryBotAuthorIds: [BOT, BOT] });
    assert.match(botTwice.body.error, /advisoryBotAuthorIds may not name an id twice/, 'a bot named twice');
    assert.deepEqual(gateway.allowlist().advisoryBotAuthorIds, [BOT], 'nothing of a refused change was stored');
    assert.equal(post('advisory-allowlist', { advisoryBotAuthorIds: [ALLOWED.authorId] }).body.code, 'BAD_ALLOWLIST');
    assert.equal(post('advisory-allowlist', { advisorySpaceId: 'not a chat id!' }).body.code, 'BAD_ALLOWLIST');
    const cleared = post('advisory-allowlist', { advisorySpaceId: null });
    assert.equal(cleared.body.allowlist.advisorySpaceId, ALLOWED.spaceId, 'unpinned, it is the operator\'s server again');
  });
});
