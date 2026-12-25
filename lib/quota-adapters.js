'use strict';

/**
 * One shape for "how much is left", whatever the quota is (#3483).
 *
 * A subscription CLI reports a percentage of a 5-hour or weekly window. A cloud
 * account has tokens or requests per minute, or money left in a budget. An
 * adapter reads one provider and returns its pools: accounts, API keys or cloud
 * projects, each with its own limits. This module turns every answer into the
 * same record and compares the pools that serve one engine.
 *
 * It fails closed. A reading that breaks the contract, a provider that throws
 * and one that never answers yield no record, only a problem that says why. A
 * reading whose age is not known never counts as current.
 *
 * It holds no provider of its own: `lib/usage-windows.js` registers the four
 * subscription CLIs. `docs/quota-adapters.md` shows how to write another one.
 *
 * @module lib/quota-adapters
 */

/** What a limit is counted in: a bare percentage, tokens or requests per minute, or US dollars. */
const QUOTA_UNITS = Object.freeze(['percent', 'tpm', 'rpm', 'usdSpend']);

/** The windows a limit can run over. `budget` is money without a fixed calendar window. */
const QUOTA_WINDOWS = Object.freeze(['minute', 'fiveHour', 'weekly', 'monthly', 'budget']);

const MINUTE_MS = 60000;

/** Longest time one provider may take to answer. */
const PROBE_TIMEOUT_MS = 15000;

/** How old a reading may be and still say something about now. */
const MAX_AGE_MS = 15 * MINUTE_MS;

/** An ISO time with a zone. A bare date or a local time would mean something else on another machine. */
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

/**
 * @typedef {object} QuotaReading What an adapter returns for one window of one pool.
 * @property {string} [engine] - The engine this pool serves; the provider id when absent
 * @property {string} [poolId] - A name for the account or key, never the key itself: people see it.
 *   The provider id when absent
 * @property {string} unit - One of {@link QUOTA_UNITS}
 * @property {string} [windowKind] - One of {@link QUOTA_WINDOWS}. `tpm` and `rpm` are always
 *   `minute`; `usdSpend` is `budget` when absent; `percent` has to name it
 * @property {number} [remainingPct] - For `percent`
 * @property {number} [limit] - For every other unit, with either `used` or `remaining`
 * @property {number} [used]
 * @property {number} [remaining]
 * @property {string|null} [observedAt] - When the provider said so, as an ISO time
 * @property {string|null} [resetsAt] - When the window starts again, as an ISO time
 */

/**
 * @typedef {object} QuotaRecord The normalized form.
 * @property {string} provider
 * @property {string} engine
 * @property {string} poolId
 * @property {string} windowKind
 * @property {string} unit
 * @property {number} remainingPct - 0 to 100, not rounded
 * @property {number|null} remaining - In `unit`; null for `percent`
 * @property {number|null} limit - In `unit`; null for `percent`
 * @property {string|null} resetsAt
 * @property {number|null} freshnessMs - Age of the reading, null when it is not known
 */

/** @type {Map<string, function(object): (QuotaReading[]|Promise<QuotaReading[]>)>} */
const adapters = new Map();

/**
 * @param {*} v
 * @returns {boolean} Whether it is a string with something in it
 */
function isText(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * Add a provider.
 *
 * A second adapter for the same id is refused, because one of the two would
 * silently stop counting. Take the first one out with the function it returned.
 *
 * @param {string} providerId
 * @param {function({nowMs: number, signal: AbortSignal, deps: object}): (QuotaReading[]|Promise<QuotaReading[]>)} probeFn -
 *   Returns one reading per pool and window. `signal` aborts when the answer comes too late
 * @returns {function(): void} Takes the adapter out again
 */
function registerQuotaAdapter(providerId, probeFn) {
  if (!isText(providerId)) throw new TypeError('registerQuotaAdapter: providerId must be a non-empty string');
  if (typeof probeFn !== 'function') throw new TypeError(`registerQuotaAdapter: the adapter for "${providerId}" must be a function`);
  if (adapters.has(providerId)) throw new Error(`registerQuotaAdapter: "${providerId}" already has an adapter`);
  adapters.set(providerId, probeFn);
  return () => { if (adapters.get(providerId) === probeFn) adapters.delete(providerId); };
}

/**
 * Read a time from an adapter.
 *
 * @param {*} value
 * @param {string} field - For the message
 * @returns {number|null} Epoch milliseconds, null when there is none
 * @throws {Error} When it is something else than an ISO time
 */
function timeOf(value, field) {
  if (value === undefined || value === null) return null;
  const ms = typeof value === 'string' && ISO_TIME.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) throw new Error(`${field} must be an ISO time with a zone, not ${JSON.stringify(value)}`);
  return ms;
}

/**
 * Read an amount from an adapter.
 *
 * @param {*} value
 * @param {string} field - For the message
 * @returns {number}
 * @throws {Error} When it is not a number of zero or more
 */
function amountOf(value, field) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${field} must be a number of 0 or more, not ${JSON.stringify(value)}`);
  return value;
}

/**
 * How much of a cap is left.
 *
 * @param {QuotaReading} reading
 * @returns {{remainingPct: number, remaining: number, limit: number}} A cap of 0 has nothing left
 * @throws {Error} When the amounts don't make sense
 */
function capHeadroom({ limit, used, remaining }) {
  amountOf(limit, 'limit');
  if ((used === undefined) === (remaining === undefined)) throw new Error('a cap needs either used or remaining');
  const left = remaining === undefined ? Math.max(0, limit - amountOf(used, 'used')) : amountOf(remaining, 'remaining');
  return { remainingPct: limit === 0 ? 0 : Math.min(100, (left / limit) * 100), remaining: left, limit };
}

/**
 * Turn one reading into a record.
 *
 * @param {string} provider
 * @param {QuotaReading} reading
 * @param {number} nowMs
 * @returns {QuotaRecord}
 * @throws {Error} With what is wrong, when the reading breaks the contract
 */
function normalizeReading(provider, reading, nowMs) {
  if (reading === null || typeof reading !== 'object') throw new Error('a reading must be an object');
  const { engine = provider, poolId = provider, unit } = reading;
  if (!isText(engine)) throw new Error('engine must be a non-empty string');
  if (!isText(poolId)) throw new Error('poolId must be a non-empty string');
  if (!QUOTA_UNITS.includes(unit)) throw new Error(`unit must be one of ${QUOTA_UNITS.join(', ')}`);
  const perMinute = unit === 'tpm' || unit === 'rpm';
  const windowKind = reading.windowKind ?? (perMinute ? 'minute' : unit === 'usdSpend' ? 'budget' : undefined);
  if (!QUOTA_WINDOWS.includes(windowKind)) throw new Error(`windowKind must be one of ${QUOTA_WINDOWS.join(', ')}`);
  if (perMinute && windowKind !== 'minute') throw new Error(`${unit} is a limit per minute, not "${windowKind}"`);

  let left;
  if (unit === 'percent') {
    if (amountOf(reading.remainingPct, 'remainingPct') > 100) throw new Error('remainingPct must not be over 100');
    left = { remainingPct: reading.remainingPct, remaining: null, limit: null };
  } else {
    left = capHeadroom(reading);
  }

  const observedMs = timeOf(reading.observedAt, 'observedAt');
  let resetMs = timeOf(reading.resetsAt, 'resetsAt');
  // Whatever was left of a minute says nothing once that minute is over.
  if (windowKind === 'minute' && observedMs !== null) resetMs = Math.min(resetMs ?? Infinity, observedMs + MINUTE_MS);
  // A provider's clock may run a little ahead of ours. Further ahead, the time is wrong and the age unknown.
  const ageMs = observedMs === null || observedMs - nowMs > MINUTE_MS ? null : Math.max(0, nowMs - observedMs);
  return {
    provider, engine, poolId, windowKind, unit, ...left,
    resetsAt: resetMs === null ? null : new Date(resetMs).toISOString(),
    freshnessMs: ageMs
  };
}

/**
 * Ask one adapter, for a limited time.
 *
 * @param {function(object): *} probeFn
 * @param {object} deps - Handed on to the adapter
 * @param {number} nowMs
 * @returns {Promise<QuotaReading[]>}
 */
async function ask(probeFn, deps, nowMs) {
  const abort = new AbortController();
  const late = new Promise((_, reject) => { abort.signal.addEventListener('abort', () => reject(abort.signal.reason)); });
  const timer = setTimeout(() => abort.abort(new Error(`gave no answer within ${PROBE_TIMEOUT_MS / 1000} s`)), PROBE_TIMEOUT_MS);
  try {
    const readings = await Promise.race([probeFn({ nowMs, signal: abort.signal, deps }), late]);
    if (!Array.isArray(readings)) throw new Error('the adapter must return a list of readings');
    return readings;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask every registered provider, all at once, and normalize what they say.
 *
 * Never rejects: whatever goes wrong with one provider is a problem in the
 * answer, and the others still count. Two readings for the same window of the
 * same pool would count double, so the second is left out and reported.
 *
 * @param {object} [deps] - Handed on to the adapters. `now` replaces the clock
 * @returns {Promise<{nowMs: number, records: QuotaRecord[], problems: Array<{provider: string, message: string}>}>}
 *   `nowMs` is the moment the ages refer to
 */
async function readQuotaHeadroom(deps = {}) {
  const now = deps.now || Date.now;
  const asked = [...adapters];
  const startedMs = now();
  const answers = await Promise.allSettled(asked.map(([, probeFn]) => ask(probeFn, deps, startedMs)));
  const nowMs = now();
  const records = [];
  const problems = [];
  const seen = new Set();
  answers.forEach((answer, i) => {
    const provider = asked[i][0];
    const problem = (err) => problems.push({ provider, message: String((err && err.message) || err) });
    if (answer.status === 'rejected') return problem(answer.reason);
    for (const reading of answer.value) {
      try {
        const record = normalizeReading(provider, reading, nowMs);
        const key = JSON.stringify([record.engine, record.poolId, record.windowKind, record.unit]);
        if (seen.has(key)) throw new Error(`there is already a ${record.windowKind} ${record.unit} reading for pool "${record.poolId}" of ${record.engine}`);
        seen.add(key);
        records.push(record);
      } catch (err) {
        problem(err);
      }
    }
  });
  return { nowMs, records, problems };
}

/**
 * Whether a record still says something about now: young enough, and its window
 * has not started again since.
 *
 * @param {QuotaRecord} record
 * @param {number} nowMs
 * @param {number} maxAgeMs
 * @returns {boolean}
 */
function isCurrent({ freshnessMs, resetsAt }, nowMs, maxAgeMs) {
  return freshnessMs !== null && freshnessMs <= maxAgeMs && (resetsAt === null || Date.parse(resetsAt) > nowMs);
}

/**
 * Compare the pools that serve each engine, so that work can move to another
 * pool before it moves to another engine.
 *
 * A pool is everything known about one `poolId` of an engine, also when two
 * adapters each report a part of it, such as its rate and its budget. It has as
 * much left as its tightest window: 90% of the week is no use
 * while no tokens are left this minute. An engine has as much left as its best
 * pool. A pool with any reading that is not current is unknown, and unknown is
 * never headroom.
 *
 * `totals` adds up what the pools have together. Percentages are not in it:
 * they don't say how large their pool is.
 *
 * @param {QuotaRecord[]} records - From {@link readQuotaHeadroom}
 * @param {{nowMs: number, maxAgeMs?: number}} at - `nowMs` from the same answer
 * @returns {Array<{engine: string, remainingPct: number|null, bestPoolId: string|null,
 *   pools: Array<{poolId: string, remainingPct: number|null, tightest: QuotaRecord|null}>,
 *   totals: Array<{windowKind: string, unit: string, remaining: number, limit: number, pools: number}>}>}
 *   Pools best first, the unknown ones last
 */
function aggregateQuotaPools(records, { nowMs, maxAgeMs = MAX_AGE_MS }) {
  const engines = new Map();
  for (const record of records) {
    if (!engines.has(record.engine)) engines.set(record.engine, new Map());
    const pools = engines.get(record.engine);
    pools.set(record.poolId, [...(pools.get(record.poolId) || []), record]);
  }
  return [...engines].map(([engine, byPool]) => {
    const totals = new Map();
    const pools = [...byPool].map(([poolId, windows]) => {
      const known = windows.every((record) => isCurrent(record, nowMs, maxAgeMs));
      const tightest = known ? windows.reduce((a, b) => (b.remainingPct < a.remainingPct ? b : a)) : null;
      for (const { windowKind, unit, remaining, limit } of known ? windows : []) {
        if (limit === null) continue;
        const sum = totals.get(`${windowKind} ${unit}`) || { windowKind, unit, remaining: 0, limit: 0, pools: 0 };
        totals.set(`${windowKind} ${unit}`, { ...sum, remaining: sum.remaining + remaining, limit: sum.limit + limit, pools: sum.pools + 1 });
      }
      return { poolId, remainingPct: tightest && tightest.remainingPct, tightest };
    });
    pools.sort((a, b) => (b.remainingPct ?? -1) - (a.remainingPct ?? -1) || (a.poolId < b.poolId ? -1 : 1));
    const best = pools[0].tightest ? pools[0] : null;
    return { engine, remainingPct: best && best.remainingPct, bestPoolId: best && best.poolId, pools, totals: [...totals.values()] };
  });
}

module.exports = { registerQuotaAdapter, readQuotaHeadroom, aggregateQuotaPools };
