'use strict';

/*
 * One headroom record for every kind of quota (#3483): the subscription CLIs'
 * percentages, tokens and requests per minute, and money. And the comparison of
 * several accounts or keys that serve one engine.
 *
 * No provider, database or clock is real here. The built-in adapters read
 * stand-ins for their two stores, which are empty unless a test fills them.
 */

const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

const usageWindows = require('../lib/usage-windows');

const { aggregateQuotaPools } = usageWindows;
const NOW = Date.parse('2026-12-24T12:00:00.000Z');
/** An ISO time some minutes from now. */
const at = (minutes) => new Date(NOW + minutes * 60000).toISOString();

const added = [];
/** Register an adapter for this test only. */
const register = (id, answer) => {
  const takeOut = usageWindows.registerQuotaAdapter(id, typeof answer === 'function' ? answer : () => answer);
  added.push(takeOut);
  return takeOut;
};
afterEach(() => { while (added.length) added.pop()(); mock.timers.reset(); });

/** Read the headroom. `probes` and `calibrations` are what the CLIs' stores hold, by provider. */
const read = ({ probes = {}, calibrations = {}, ...deps } = {}) => usageWindows.readQuotaHeadroom({
  now: () => NOW, probeStore: { get: (id) => probes[id] }, calibrationStore: { get: (id) => calibrations[id] }, ...deps
});
/** The only record of one adapter's answer. */
const only = async (reading) => {
  const takeOut = register('cloud', [reading]);
  const { records, problems } = await read();
  takeOut();
  assert.deepEqual([records.length, problems], [1, []]);
  return records[0];
};
/** What is wrong with one adapter's answer. */
const problemWith = async (reading) => {
  const takeOut = register('cloud', [reading]);
  const { records, problems } = await read();
  takeOut();
  assert.deepEqual([records, problems.map((p) => p.provider)], [[], ['cloud']]);
  return problems[0].message;
};

describe('one record for every kind of quota (#3483)', () => {
  it('a subscription, two rate limits and a budget come out in the same shape', async () => {
    register('bedrock', async () => [
      { engine: 'claude', poolId: 'team-eu', unit: 'tpm', limit: 200000, used: 50000, observedAt: at(0) },
      { engine: 'claude', poolId: 'team-eu', unit: 'rpm', limit: 500, remaining: 100, observedAt: at(0), resetsAt: at(0.5) }
    ]);
    register('openai-api', [{ engine: 'codex', poolId: 'key-2', unit: 'usdSpend', windowKind: 'monthly', limit: 400, used: 100, observedAt: at(-10), resetsAt: '2027-01-01T01:00:00+01:00' }]);
    const answer = await read({ probes: { claude: { observedAt: at(-5), weeklyRemainingPct: 62, weeklyResetAt: at(3000), fiveHourRemainingPct: null, fiveHourResetAt: null } } });
    assert.deepEqual(answer, {
      nowMs: NOW,
      problems: [],
      records: [
        { provider: 'claude', engine: 'claude', poolId: 'claude', windowKind: 'weekly', unit: 'percent', remainingPct: 62, remaining: null, limit: null, resetsAt: at(3000), freshnessMs: 300000 },
        { provider: 'bedrock', engine: 'claude', poolId: 'team-eu', windowKind: 'minute', unit: 'tpm', remainingPct: 75, remaining: 150000, limit: 200000, resetsAt: at(1), freshnessMs: 0 },
        { provider: 'bedrock', engine: 'claude', poolId: 'team-eu', windowKind: 'minute', unit: 'rpm', remainingPct: 20, remaining: 100, limit: 500, resetsAt: at(0.5), freshnessMs: 0 },
        { provider: 'openai-api', engine: 'codex', poolId: 'key-2', windowKind: 'monthly', unit: 'usdSpend', remainingPct: 75, remaining: 300, limit: 400, resetsAt: '2027-01-01T00:00:00.000Z', freshnessMs: 600000 }
      ]
    });
  });

  it('an adapter that names no engine, pool or budget window gets the obvious ones', async () => {
    const { engine, poolId, windowKind, resetsAt } = await only({ unit: 'usdSpend', limit: 10, used: 1, observedAt: at(0) });
    assert.deepEqual([engine, poolId, windowKind, resetsAt], ['cloud', 'cloud', 'budget', null]);
  });

  it('a cap stays between 0 and 100: overspent, no budget at all, and more left than the limit', async () => {
    const cap = async (amounts) => { const r = await only({ unit: 'usdSpend', observedAt: at(0), ...amounts }); return [r.remainingPct, r.remaining]; };
    assert.deepEqual(await cap({ limit: 100, used: 130 }), [0, 0]);
    assert.deepEqual(await cap({ limit: 0, used: 0 }), [0, 0]);
    assert.deepEqual(await cap({ limit: 0, remaining: 5 }), [0, 5]);
    assert.deepEqual(await cap({ limit: 100, remaining: 120 }), [100, 120]);
  });

  it('a reading that breaks the contract is left out and says why', async () => {
    const tpm = { unit: 'tpm', limit: 10, used: 1, observedAt: at(0) };
    const pct = { unit: 'percent', windowKind: 'weekly', remainingPct: 50, observedAt: at(0) };
    for (const [reading, message] of [
      [null, /must be an object/],
      ['50%', /must be an object/],
      [{ ...tpm, engine: ' ' }, /^engine must be/],
      [{ ...tpm, poolId: '' }, /^poolId must be/],
      [{ ...tpm, poolId: 7 }, /^poolId must be/],
      [{ ...tpm, unit: 'tokens' }, /^unit must be one of percent, tpm, rpm, usdSpend$/],
      [{ ...tpm, windowKind: 'weekly' }, /^tpm is a limit per minute, not "weekly"$/],
      [{ ...tpm, unit: 'rpm', windowKind: 'monthly' }, /^rpm is a limit per minute/],
      [{ ...tpm, limit: undefined }, /^limit must be a number/],
      [{ ...tpm, limit: -1 }, /^limit must be a number/],
      [{ ...tpm, limit: '10' }, /^limit must be a number/],
      [{ ...tpm, used: undefined }, /^a cap needs either used or remaining$/],
      [{ ...tpm, remaining: 9 }, /^a cap needs either used or remaining$/],
      [{ ...tpm, used: NaN }, /^used must be a number/],
      [{ ...tpm, used: undefined, remaining: -1 }, /^remaining must be a number/],
      [{ ...pct, windowKind: undefined }, /^windowKind must be one of minute, fiveHour, weekly, monthly, budget$/],
      [{ ...pct, windowKind: 'daily' }, /^windowKind must be one of/],
      [{ ...pct, remainingPct: undefined }, /^remainingPct must be a number/],
      [{ ...pct, remainingPct: 101 }, /^remainingPct must not be over 100$/],
      [{ ...pct, observedAt: NOW }, /^observedAt must be an ISO time with a zone, not \d+$/],
      [{ ...pct, observedAt: '2026-12-24T12:00:00' }, /^observedAt must be an ISO time/],
      [{ ...pct, resetsAt: 'Thursday' }, /^resetsAt must be an ISO time with a zone, not "Thursday"$/],
      [{ ...pct, resetsAt: '2026-13-45T00:00:00Z' }, /^resetsAt must be an ISO time/]
    ]) assert.match(await problemWith(reading), message);
  });
});

describe('how old a reading is (#3483)', () => {
  const weekly = { unit: 'percent', windowKind: 'weekly', remainingPct: 50 };

  it('counts from when the provider said it, and is unknown when nobody knows', async () => {
    assert.equal((await only({ ...weekly, observedAt: at(-90) })).freshnessMs, 5400000);
    assert.equal((await only(weekly)).freshnessMs, null);
    assert.equal((await only({ ...weekly, observedAt: null })).freshnessMs, null);
  });

  it('forgives a provider\'s clock one minute ahead, and no more', async () => {
    assert.equal((await only({ ...weekly, observedAt: at(1) })).freshnessMs, 0);
    assert.equal((await only({ ...weekly, observedAt: at(1.001) })).freshnessMs, null);
  });

  it('refers to the moment of the answer, not of the question', async () => {
    let clock = NOW;
    register('slow', () => { clock += 4000; return [{ ...weekly, observedAt: at(0) }]; });
    const { nowMs, records } = await read({ now: () => clock });
    assert.deepEqual([nowMs, records[0].freshnessMs], [NOW + 4000, 4000]);
  });

  it('a limit per minute is over after a minute, whatever reset the provider names', async () => {
    const minute = { unit: 'tpm', limit: 10, used: 9 };
    assert.equal((await only({ ...minute, observedAt: at(-3) })).resetsAt, at(-2));
    assert.equal((await only({ ...minute, observedAt: at(0), resetsAt: at(6) })).resetsAt, at(1));
    assert.equal((await only(minute)).resetsAt, null, 'nobody knows when');
  });
});

describe('providers come and go, and fail one by one (#3483)', () => {
  const fine = [{ unit: 'rpm', limit: 10, used: 5, observedAt: at(0) }];

  it('refuses a second adapter for an id, the built-in ones included, until the first is taken out', async () => {
    const takeOut = register('cloud', fine);
    assert.throws(() => register('cloud', fine), /"cloud" already has an adapter/);
    for (const id of usageWindows.PROVIDERS) assert.throws(() => register(id, fine), /already has an adapter/);
    takeOut();
    register('cloud', []);
    takeOut();
    assert.throws(() => register('cloud', fine), /already has an adapter/, 'an old take-out does not remove its successor');
  });

  it('refuses an adapter without a name or a function', () => {
    assert.throws(() => usageWindows.registerQuotaAdapter('  ', () => []), /providerId must be/);
    assert.throws(() => usageWindows.registerQuotaAdapter(undefined, () => []), /providerId must be/);
    assert.throws(() => usageWindows.registerQuotaAdapter('cloud', fine), /"cloud" must be a function/);
  });

  it('one that throws, rejects or answers nonsense is a problem, and the others still count', async () => {
    register('throws', () => { throw new Error('no credentials'); });
    register('rejects', () => Promise.reject(new Error('HTTP 503')));
    register('nothing', () => undefined);
    register('odd', () => { throw 'just text'; });
    register('cloud', fine);
    const { records, problems } = await read();
    assert.deepEqual(records.map((r) => r.provider), ['cloud']);
    assert.deepEqual(problems, [
      { provider: 'throws', message: 'no credentials' }, { provider: 'rejects', message: 'HTTP 503' },
      { provider: 'nothing', message: 'the adapter must return a list of readings' }, { provider: 'odd', message: 'just text' }
    ]);
  });

  it('one bad reading does not take the adapter\'s other readings with it', async () => {
    register('cloud', [{ unit: 'tpm' }, ...fine]);
    const { records, problems } = await read();
    assert.deepEqual([records.length, problems.length], [1, 1]);
  });

  it('one that never answers is given up after 15 seconds and told so', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    let signal;
    register('hangs', (ask) => { ({ signal } = ask); return new Promise(() => {}); });
    register('cloud', fine);
    const answer = read();
    mock.timers.tick(14999);
    await Promise.resolve();
    assert.equal(signal.aborted, false);
    mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    const { records, problems } = await answer;
    assert.deepEqual(records.map((r) => r.provider), ['cloud']);
    assert.deepEqual(problems, [{ provider: 'hangs', message: 'gave no answer within 15 s' }]);
  });

  it('asks all of them at once', async () => {
    let meet;
    const met = new Promise((resolve) => { meet = resolve; });
    register('first', () => met.then(() => []));
    register('second', () => { meet(); return []; });
    assert.deepEqual((await read()).problems, []);
  });

  it('does not count a window twice: the second reading of it is a problem', async () => {
    register('cloud', [{ ...fine[0], engine: 'codex', poolId: 'a' }, { ...fine[0], engine: 'codex', poolId: 'b' }, { ...fine[0], engine: 'codex', poolId: 'a', used: 1 }]);
    register('other', [{ ...fine[0], engine: 'codex', poolId: 'b' }, { ...fine[0], engine: 'claude', poolId: 'b' }]);
    const { records, problems } = await read();
    assert.deepEqual(records.map((r) => [r.engine, r.poolId, r.remainingPct]), [['codex', 'a', 50], ['codex', 'b', 50], ['claude', 'b', 50]]);
    assert.deepEqual(problems, [
      { provider: 'cloud', message: 'there is already a minute rpm reading for pool "a" of codex' },
      { provider: 'other', message: 'there is already a minute rpm reading for pool "b" of codex' }
    ]);
  });
});

describe('the subscription CLIs as adapters (#3483)', () => {
  const probe = { observedAt: at(-20), weeklyRemainingPct: 62, weeklyResetAt: at(3000), fiveHourRemainingPct: 0, fiveHourResetAt: at(100), subTiers: { fable: { weeklyRemainingPct: 3, weeklyResetAt: at(3000) } } };
  /** Window, percentage, age in minutes and reset of every record. */
  const windows = async (stores) => (await read(stores)).records.map((r) => [r.engine, r.windowKind, r.remainingPct, r.freshnessMs / 60000, r.resetsAt]);

  it('gives both windows of the last probe, 0% included, and no sub-tier', async () => {
    for (const id of usageWindows.PROVIDERS) {
      assert.deepEqual(await windows({ probes: { [id]: probe } }), [[id, 'weekly', 62, 20, at(3000)], [id, 'fiveHour', 0, 20, at(100)]]);
    }
  });

  it('says nothing about a CLI that was never read or has no percentage', async () => {
    assert.deepEqual(await read({ probes: { grok: { observedAt: at(-1), weeklyRemainingPct: null, fiveHourRemainingPct: null } } }), { nowMs: NOW, records: [], problems: [] });
  });

  it('takes the operator\'s correction where it is newer than the probe', async () => {
    const calibrations = { claude: { weeklyPct: 5, fiveHourPct: null, calibratedAt: NOW - 60000 } };
    assert.deepEqual(await windows({ probes: { claude: probe }, calibrations }), [['claude', 'weekly', 5, 1, at(3000)], ['claude', 'fiveHour', 0, 20, at(100)]]);
    assert.deepEqual(await windows({ calibrations }), [['claude', 'weekly', 5, 1, null]], 'also without any probe');
  });

  it('keeps the probe where it is as new or newer: it writes a calibration of its own', async () => {
    for (const minutes of [-20, -21]) {
      const calibrations = { claude: { weeklyPct: 5, fiveHourPct: 5, calibratedAt: NOW + minutes * 60000 } };
      assert.deepEqual(await windows({ probes: { claude: probe }, calibrations }), [['claude', 'weekly', 62, 20, at(3000)], ['claude', 'fiveHour', 0, 20, at(100)]]);
    }
  });

  it('does not tie a correction to a reset that was already over when it was made', async () => {
    const calibrations = { claude: { weeklyPct: 90, fiveHourPct: null, calibratedAt: NOW - 60000 } };
    assert.deepEqual(await windows({ probes: { claude: { ...probe, fiveHourRemainingPct: null, weeklyResetAt: at(-5) } }, calibrations }), [['claude', 'weekly', 90, 1, null]]);
  });

  it('a store that cannot be read is a problem of its provider alone', async () => {
    const probeStore = { get: (id) => { if (id === 'codex') throw new Error('unreadable'); return id === 'claude' ? probe : null; } };
    const { records, problems } = await read({ probeStore });
    assert.deepEqual([records.length, problems], [2, [{ provider: 'codex', message: 'unreadable' }]]);
  });
});

describe('several pools for one engine (#3483)', () => {
  /** A current weekly percentage. */
  const record = (engine, poolId, remainingPct, more = {}) => ({ provider: 'p', engine, poolId, windowKind: 'weekly', unit: 'percent', remainingPct, remaining: null, limit: null, resetsAt: at(600), freshnessMs: 0, ...more });
  const rank = (records, more) => aggregateQuotaPools(records, { nowMs: NOW, ...more });
  const short = (engines) => engines.map((e) => [e.engine, e.bestPoolId, e.remainingPct, e.pools.map((p) => [p.poolId, p.remainingPct])]);

  it('ranks the pools of each engine, and the engine has what its best pool has', () => {
    assert.deepEqual(short(rank([record('claude', 'a', 10), record('codex', 'x', 0), record('claude', 'b', 70), record('claude', 'c', 40)])), [
      ['claude', 'b', 70, [['b', 70], ['c', 40], ['a', 10]]],
      ['codex', 'x', 0, [['x', 0]]]
    ]);
    assert.deepEqual(rank([]), []);
  });

  it('a pool has no more than its tightest window, and names it', () => {
    const minute = record('claude', 'a', 0, { provider: 'q', windowKind: 'minute', unit: 'tpm', remaining: 0, limit: 10, resetsAt: at(1) });
    const [claude] = rank([record('claude', 'a', 90), minute, record('claude', 'b', 30)]);
    assert.deepEqual(short([claude]), [['claude', 'b', 30, [['b', 30], ['a', 0]]]]);
    assert.equal(claude.pools[1].tightest, minute);
  });

  it('does not mix windows of different pools: one without tokens and one without a week are both empty', () => {
    const fiveHour = { windowKind: 'fiveHour' };
    const [claude] = rank([record('claude', 'a', 0), record('claude', 'a', 100, fiveHour), record('claude', 'b', 100), record('claude', 'b', 0, fiveHour)]);
    assert.equal(claude.remainingPct, 0);
  });

  it('a pool with an old, undated or finished reading is unknown, never headroom', () => {
    for (const more of [{ freshnessMs: 900001 }, { freshnessMs: null }, { resetsAt: at(0) }, { resetsAt: at(-1), freshnessMs: 120000 }]) {
      const engines = rank([record('claude', 'a', 99, more), record('claude', 'a', 98, { windowKind: 'fiveHour' }), record('claude', 'b', 0), record('grok', 'g', 80, more)]);
      assert.deepEqual(short(engines), [['claude', 'b', 0, [['b', 0], ['a', null]]], ['grok', null, null, [['g', null]]]], JSON.stringify(more));
      assert.equal(engines[0].pools[1].tightest, null);
    }
    assert.equal(rank([record('claude', 'a', 99, { freshnessMs: 900000, resetsAt: null })])[0].remainingPct, 99, '15 minutes still count, and so does a window without a known reset');
    assert.equal(rank([record('claude', 'a', 99, { freshnessMs: 2000 })], { maxAgeMs: 1999 })[0].remainingPct, null, 'the caller may be stricter');
  });

  it('gives the same order every time, also for equal pools', () => {
    const equal = [record('claude', 'b', 50), record('claude', 'a', 50), record('claude', 'c', 50, { freshnessMs: null })];
    for (const records of [equal, equal.toReversed()]) assert.deepEqual(rank(records)[0].pools.map((p) => p.poolId), ['a', 'b', 'c']);
  });

  it('adds up what can be added: same unit, same window, known pools', () => {
    const cap = (poolId, unit, windowKind, remaining, limit, more) => record('claude', poolId, (remaining / limit) * 100, { unit, windowKind, remaining, limit, ...more });
    const [claude] = rank([
      cap('a', 'tpm', 'minute', 10, 100), cap('b', 'tpm', 'minute', 50, 300), cap('c', 'tpm', 'minute', 90, 100, { freshnessMs: null }),
      cap('a', 'usdSpend', 'budget', 5, 20), cap('b', 'usdSpend', 'monthly', 7, 70), record('claude', 'cli', 80)
    ]);
    assert.deepEqual(claude.totals, [
      { windowKind: 'minute', unit: 'tpm', remaining: 60, limit: 400, pools: 2 },
      { windowKind: 'budget', unit: 'usdSpend', remaining: 5, limit: 20, pools: 1 },
      { windowKind: 'monthly', unit: 'usdSpend', remaining: 7, limit: 70, pools: 1 }
    ]);
  });
});
