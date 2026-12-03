'use strict';

/**
 * The Gate 4 telemetry provenance collector (#3509, KZ-v683-03, Rule #283).
 *
 * It turns primary-source sprint facts into one structured JSON receipt for
 * the 16-point Rule #283 audit:
 *   - the t1..t8 boundary timestamps, each with the source that recorded it;
 *   - per-car stage waits (build, CI, PRR queue, review, INT) from that car's
 *     own event timestamps;
 *   - PRR finding totals per car and overall, zeros included;
 *   - role/model usage, normalized and counted.
 *
 * It never estimates. A missing, unparseable or out-of-order input is kept in
 * the receipt as `{unavailable: <reason>}` and counted under `completeness`,
 * so a reader can tell "measured zero" from "not measured" and an audit can
 * score what is actually evidenced. All inputs are plain data passed in; the
 * collector reads nothing itself.
 *
 * @module lib/kaizen-provenance
 */

/** The receipt format this module writes. */
const RECEIPT_SCHEMA = 'tc-gate4-provenance/1';
/** The sprint boundaries, in order. */
const BOUNDARY_KEYS = Object.freeze(['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']);
/**
 * The per-car stages and the two events that bound each, in the order a car
 * moves through them. Every event is an ISO-8601 timestamp on the car's
 * `events` object.
 */
const STAGES = Object.freeze({
  build: ['startedAt', 'readyAt'],
  ci: ['ciStartedAt', 'ciCompletedAt'],
  prrQueue: ['prrDispatchedAt', 'prrVerdictAt'],
  review: ['readyAt', 'reviewCompletedAt'],
  int: ['reviewCompletedAt', 'mergedAt']
});
/** The finding counts a PRR verdict carries, each a non-negative integer. */
const FINDING_FIELDS = Object.freeze(['blocking', 'warnings', 'notes']);

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Parse a strict ISO-8601 timestamp with a zone, or null.
 * @param {*} v
 * @returns {number|null} Epoch milliseconds.
 */
function _ms(v) {
  if (typeof v !== 'string' || !ISO_RE.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/**
 * Read the t1..t8 rows of a queue's timestamp ledger table:
 * `| \`t1\` <label> | \`<ISO>\` (<note>) | <source> |`. A row whose time cell
 * holds no backticked ISO timestamp (for example `PENDING`) is returned with
 * `at: null` and its cell text as the reason.
 * @param {string} text
 * @returns {Array<{key: string, at: (string|null), source: (string|null), reason: (string|null)}>}
 */
function parseBoundaryLedger(text) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const m = raw.match(/^\|\s*`(t[1-8])`[^|]*\|([^|]*)\|([^|]*)\|/);
    if (!m) continue;
    const timeCell = m[2].trim();
    const iso = (timeCell.match(/`([^`]+)`/) || [])[1];
    const source = m[3].trim().replace(/^—$|^-$/, '');
    const at = iso && _ms(iso) !== null ? iso : null;
    out.push({ key: m[1], at, source: source || null, reason: at ? null : (timeCell || 'empty') });
  }
  return out;
}

/**
 * One boundary, measured or unavailable.
 * @param {object|undefined} entry
 * @returns {object}
 */
function _boundary(entry) {
  if (!entry) return { unavailable: 'no ledger row' };
  if (_ms(entry.at) === null) return { unavailable: `no primary-source timestamp (${entry.reason || 'missing'})` };
  if (typeof entry.source !== 'string' || !entry.source.trim()) return { unavailable: 'timestamp has no source' };
  return { at: entry.at, source: entry.source.trim() };
}

/**
 * One stage's duration from a car's events, or why it cannot be measured.
 * @param {object} events
 * @param {string} from
 * @param {string} to
 * @returns {{ms: number}|{unavailable: string}}
 */
function _stage(events, from, to) {
  const a = _ms(events && events[from]);
  const b = _ms(events && events[to]);
  if (a === null || b === null) return { unavailable: `missing or invalid ${a === null ? from : to}` };
  if (b < a) return { unavailable: `${to} precedes ${from}` };
  return { ms: b - a };
}

/**
 * A car's PRR finding totals, or why they cannot be stated.
 * @param {*} verdicts - An array of `{reviewer, blocking, warnings, notes}`, or null when no record exists.
 * @returns {object}
 */
function _findings(verdicts) {
  if (verdicts === null || verdicts === undefined) return { unavailable: 'no review record' };
  if (!Array.isArray(verdicts)) return { unavailable: 'review record is not a list' };
  const totals = { blocking: 0, warnings: 0, notes: 0, reviews: verdicts.length };
  for (const v of verdicts) {
    for (const f of FINDING_FIELDS) {
      if (!v || !Number.isSafeInteger(v[f]) || v[f] < 0) return { unavailable: `a review lacks a valid ${f} count` };
      totals[f] += v[f];
    }
  }
  return totals;
}

/**
 * Collect one sprint's provenance receipt.
 * @param {object} input
 * @param {string} input.version - e.g. `v6.8.5`.
 * @param {Array<{key: string, at: (string|null), source: (string|null), reason?: string}>} [input.boundaries] - Typically {@link parseBoundaryLedger}'s output.
 * @param {Array<{car: string, events?: object, prrFindings?: (object[]|null)}>} [input.cars]
 * @param {Array<{role: string, engine: string, model: string}>} [input.roleModelUsage]
 * @param {() => Date} [input.now]
 * @returns {object} The receipt (see the module doc).
 * @throws {Error} When `version` is missing.
 */
function collectProvenance({ version, boundaries = [], cars = [], roleModelUsage = [], now = () => new Date() } = {}) {
  if (typeof version !== 'string' || !version.trim()) throw new Error('collectProvenance needs a version');
  const unavailable = [];
  let measured = 0;
  const note = (pathName, item) => {
    if (item && item.unavailable) unavailable.push({ path: pathName, reason: item.unavailable });
    else measured += 1;
    return item;
  };

  // Boundaries are ordered: each is checked against the latest earlier
  // boundary that is still measured, skipping any that are unavailable. One
  // that precedes it is impossible, so it is recorded unavailable (and the
  // anomaly kept for diagnosis), and it never becomes the reference point
  // itself. Every later boundary that also precedes the last valid one is
  // therefore refused too, instead of being measured against a bad value.
  const byKey = new Map((Array.isArray(boundaries) ? boundaries : []).map((b) => [b && b.key, b]));
  const boundaryOut = {};
  const anomalies = [];
  let lastValid = null;
  for (const key of BOUNDARY_KEYS) {
    let record = _boundary(byKey.get(key));
    if (record.at) {
      if (lastValid && _ms(record.at) < _ms(lastValid.at)) {
        const message = `${key} (${record.at}) precedes ${lastValid.key} (${lastValid.at})`;
        anomalies.push({ code: 'BOUNDARY_OUT_OF_ORDER', boundary: key, message });
        record = { unavailable: `out of order: ${message}` };
      } else {
        lastValid = { key, at: record.at };
      }
    }
    boundaryOut[key] = note(`boundaries.${key}`, record);
  }

  const stageTotals = Object.fromEntries(Object.keys(STAGES).map((s) => [s, { ms: 0, measured: 0, unavailable: 0 }]));
  const findingTotals = { blocking: 0, warnings: 0, notes: 0, reviews: 0, carsMeasured: 0, carsUnavailable: 0 };
  const carsOut = (Array.isArray(cars) ? cars : []).map((c, i) => {
    const id = c && typeof c.car === 'string' && c.car ? c.car : `#${i}`;
    const stages = {};
    for (const [stage, [from, to]] of Object.entries(STAGES)) {
      const r = note(`cars.${id}.stages.${stage}`, _stage(c && c.events, from, to));
      stages[stage] = r;
      if (r.unavailable) stageTotals[stage].unavailable += 1;
      else { stageTotals[stage].ms += r.ms; stageTotals[stage].measured += 1; }
    }
    const findings = note(`cars.${id}.prrFindings`, _findings(c && c.prrFindings));
    if (findings.unavailable) findingTotals.carsUnavailable += 1;
    else {
      findingTotals.carsMeasured += 1;
      for (const f of [...FINDING_FIELDS, 'reviews']) findingTotals[f] += findings[f];
    }
    return { car: id, stages, prrFindings: findings };
  });

  const usage = new Map();
  const rejectedUsage = [];
  (Array.isArray(roleModelUsage) ? roleModelUsage : []).forEach((u, i) => {
    const role = u && typeof u.role === 'string' ? u.role.trim() : '';
    const engine = u && typeof u.engine === 'string' ? u.engine.trim().toLowerCase() : '';
    const model = u && typeof u.model === 'string' ? u.model.trim() : '';
    if (!role || !engine || !model) { rejectedUsage.push({ index: i, reason: 'role, engine and model are all required' }); return; }
    const k = `${role}\u0000${engine}\u0000${model}`;
    const cur = usage.get(k) || { role, engine, model, count: 0 };
    cur.count += 1;
    usage.set(k, cur);
  });
  if (rejectedUsage.length) unavailable.push({ path: 'roleModelUsage', reason: `${rejectedUsage.length} entr${rejectedUsage.length === 1 ? 'y' : 'ies'} rejected` });

  return {
    schema: RECEIPT_SCHEMA,
    version: version.trim(),
    generatedAt: now().toISOString(),
    boundaries: boundaryOut,
    anomalies,
    cars: carsOut,
    stageTotals,
    prrFindingTotals: findingTotals,
    roleModelUsage: [...usage.values()].sort((a, b) => (a.role + a.engine + a.model).localeCompare(b.role + b.engine + b.model)),
    rejectedUsage,
    completeness: { measured, unavailable: unavailable.length, items: unavailable }
  };
}

module.exports = { BOUNDARY_KEYS, parseBoundaryLedger, collectProvenance };
