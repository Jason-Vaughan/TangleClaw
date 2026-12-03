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

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Days in a month of a proleptic Gregorian year.
 * @param {number} year
 * @param {number} month - 1..12
 * @returns {number}
 */
function _daysInMonth(year, month) {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Parse a strict RFC 3339 timestamp (date, time, and a `Z` or `+hh:mm` zone)
 * to epoch milliseconds, or null. Every component is checked against real
 * calendar and clock bounds before anything is computed (year 0001-9999,
 * month 1-12, a day that exists in that month and year, hour 0-23, minute and
 * second 0-59, a zone offset of at most 23:59), so an impossible value such
 * as `2026-02-30T00:00:00Z` is refused rather than rolled over into March the
 * way `Date.parse` would.
 * @param {*} v
 * @returns {number|null}
 */
function _ms(v) {
  if (typeof v !== 'string') return null;
  const m = v.match(ISO_RE);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > _daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  if (m[8] !== 'Z') {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return null;
    offsetMinutes = (m[9] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const fraction = m[7] ? Math.floor(Number(`0${m[7]}`) * 1000) : 0;
  // setUTCFullYear, not Date.UTC: Date.UTC reads years 0-99 as 1900-1999, so
  // 0099-12-31 would land after 0100-01-01. Setting the fields on a Date keeps
  // the literal year.
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, fraction);
  const utc = d.getTime() - offsetMinutes * 60000;
  return Number.isFinite(utc) ? utc : null;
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
  if (_ms(entry.at) === null) {
    if (typeof entry.at === 'string' && entry.at) return { unavailable: `invalid timestamp ${entry.at}` };
    return { unavailable: `no primary-source timestamp (${entry.reason || 'missing'})` };
  }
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
  if (a === null || b === null) {
    const name = a === null ? from : to;
    const raw = events ? events[name] : undefined;
    return { unavailable: raw === undefined || raw === null || raw === '' ? `missing ${name}` : `invalid ${name} ${String(raw)}` };
  }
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
 * @param {Array<{car: string, events?: object, prrFindings?: (object[]|null)}>} [input.cars] - An explicit `[]` is a measured zero; omitted, null or not a list is unavailable.
 * @param {Array<{role: string, engine: string, model: string}>} [input.roleModelUsage] - The same rule as `cars`.
 * @param {() => Date} [input.now]
 * @returns {object} The receipt (see the module doc).
 * @throws {Error} When `version` is missing.
 */
function collectProvenance({ version, boundaries = [], cars, roleModelUsage, now = () => new Date() } = {}) {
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
  // A collection the caller never supplied, or supplied as something other
  // than a list, is unavailable; it must not read as "no cars" or "no usage".
  // An explicit empty list is a measured zero.
  const collection = (name, v) => {
    if (v === undefined || v === null) return note(`collections.${name}`, { unavailable: `${name} not supplied` });
    if (!Array.isArray(v)) return note(`collections.${name}`, { unavailable: `${name} is not a list` });
    return note(`collections.${name}`, { count: v.length });
  };
  const collections = { cars: collection('cars', cars), roleModelUsage: collection('roleModelUsage', roleModelUsage) };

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
  if (rejectedUsage.length) unavailable.push({ path: 'roleModelUsage.entries', reason: `${rejectedUsage.length} entr${rejectedUsage.length === 1 ? 'y' : 'ies'} rejected` });

  return {
    schema: RECEIPT_SCHEMA,
    version: version.trim(),
    generatedAt: now().toISOString(),
    boundaries: boundaryOut,
    anomalies,
    collections,
    cars: carsOut,
    stageTotals,
    prrFindingTotals: findingTotals,
    roleModelUsage: [...usage.values()].sort((a, b) => (a.role + a.engine + a.model).localeCompare(b.role + b.engine + b.model)),
    rejectedUsage,
    completeness: { measured, unavailable: unavailable.length, items: unavailable }
  };
}

module.exports = { BOUNDARY_KEYS, parseBoundaryLedger, collectProvenance };
