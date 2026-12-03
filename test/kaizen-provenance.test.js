'use strict';

// #3509, KZ-v683-03: the Gate 4 telemetry provenance collector. Every
// missing or bad input must surface as unavailable, never as an estimate.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const p = require('../lib/kaizen-provenance');

const fixedNow = () => new Date('2026-12-03T15:00:00Z');

/** A complete t1..t8 boundary list, one hour apart. */
function boundaries() {
  return p.BOUNDARY_KEYS.map((key, i) => ({ key, at: `2026-12-03T0${i}:00:00Z`, source: `receipt ${key}` }));
}

/** A car with every stage event, in order. */
function car(id, over = {}) {
  return {
    car: id,
    events: {
      startedAt: '2026-12-03T00:00:00Z',
      readyAt: '2026-12-03T01:00:00Z',
      ciStartedAt: '2026-12-03T01:00:00Z',
      ciCompletedAt: '2026-12-03T01:30:00Z',
      prrDispatchedAt: '2026-12-03T01:30:00Z',
      prrVerdictAt: '2026-12-03T02:00:00Z',
      reviewCompletedAt: '2026-12-03T02:30:00Z',
      mergedAt: '2026-12-03T03:00:00Z',
      ...(over.events || {})
    },
    prrFindings: over.prrFindings === undefined ? [{ reviewer: 'PRR-A', blocking: 0, warnings: 1, notes: 0 }, { reviewer: 'PRR-B', blocking: 1, warnings: 0, notes: 2 }] : over.prrFindings
  };
}

describe('parseBoundaryLedger', () => {
  it('reads timestamped rows with their source and keeps PENDING rows as unmeasured', () => {
    const text = [
      '| Boundary | Time | Source |',
      '| --- | --- | --- |',
      '| `t1` first governed activity | `2026-12-03T01:08:24.137Z` (provisional) | Lane A dispatch, exchange `mx_1` |',
      '| `t2` first commit | `2026-12-03T02:06:38Z` | PR #3511 first commit |',
      '| `t6` tag/release publication | `PENDING` | — |',
      '| `t7` live deployment | `yesterday` | operator |'
    ].join('\n');
    assert.deepEqual(p.parseBoundaryLedger(text), [
      { key: 't1', at: '2026-12-03T01:08:24.137Z', source: 'Lane A dispatch, exchange `mx_1`', reason: null },
      { key: 't2', at: '2026-12-03T02:06:38Z', source: 'PR #3511 first commit', reason: null },
      { key: 't6', at: null, source: null, reason: '`PENDING`' },
      { key: 't7', at: null, source: 'operator', reason: '`yesterday`' }
    ]);
  });
});

describe('collectProvenance', () => {
  it('measures every boundary, stage and finding total from complete primary-source input', () => {
    const r = p.collectProvenance({
      version: ' v6.8.5 ', now: fixedNow, boundaries: boundaries(), cars: [car('v685-W2-A'), car('v685-W2-B')],
      roleModelUsage: [{ role: 'Builder', engine: 'Claude', model: 'opus-5.5' }, { role: 'Builder', engine: ' claude ', model: 'opus-5.5' }, { role: 'PRR', engine: 'codex', model: 'gpt-x' }]
    });
    assert.deepEqual([r.schema, r.version, r.generatedAt], ['tc-gate4-provenance/1', 'v6.8.5', '2026-12-03T15:00:00.000Z']);
    assert.deepEqual(r.boundaries.t3, { at: '2026-12-03T02:00:00Z', source: 'receipt t3' });
    assert.deepEqual(r.cars[0].stages, { build: { ms: 3600000 }, ci: { ms: 1800000 }, prrQueue: { ms: 1800000 }, review: { ms: 5400000 }, int: { ms: 1800000 } });
    assert.deepEqual(r.cars[0].prrFindings, { blocking: 1, warnings: 1, notes: 2, reviews: 2 });
    assert.deepEqual(r.prrFindingTotals, { blocking: 2, warnings: 2, notes: 4, reviews: 4, carsMeasured: 2, carsUnavailable: 0 });
    assert.deepEqual(r.stageTotals.ci, { ms: 3600000, measured: 2, unavailable: 0 });
    assert.deepEqual(r.roleModelUsage, [
      { role: 'Builder', engine: 'claude', model: 'opus-5.5', count: 2 },
      { role: 'PRR', engine: 'codex', model: 'gpt-x', count: 1 }
    ]);
    assert.deepEqual(r.completeness, { measured: 8 + 2 * 6 + 2, unavailable: 0, items: [] });
    assert.deepEqual(r.collections, { cars: { count: 2 }, roleModelUsage: { count: 3 } });
    assert.deepEqual(r.anomalies, []);
  });

  it('records zero findings as measured zeros, not as missing', () => {
    const r = p.collectProvenance({ version: 'v1.0.0', now: fixedNow, cars: [car('c', { prrFindings: [] })] });
    assert.deepEqual(r.cars[0].prrFindings, { blocking: 0, warnings: 0, notes: 0, reviews: 0 });
    assert.equal(r.prrFindingTotals.carsMeasured, 1);
  });

  it('never estimates: missing, malformed and out-of-order inputs are unavailable with a reason', () => {
    const b = boundaries().filter((x) => x.key !== 't5');
    b.find((x) => x.key === 't2').source = '';
    b.find((x) => x.key === 't4').at = '2026-12-03 03:00';
    b.find((x) => x.key === 't7').at = '2026-12-02T00:00:00Z';
    const r = p.collectProvenance({
      version: 'v6.8.5', now: fixedNow, boundaries: b,
      cars: [
        car('no-ci', { events: { ciCompletedAt: undefined } }),
        car('backwards', { events: { mergedAt: '2026-12-03T00:30:00Z' } }),
        car('no-review', { prrFindings: null }),
        car('bad-review', { prrFindings: [{ reviewer: 'PRR-A', blocking: 0, warnings: -1, notes: 0 }] })
      ],
      roleModelUsage: [{ role: 'Builder', engine: '', model: 'x' }, null]
    });
    assert.deepEqual(r.boundaries.t2, { unavailable: 'timestamp has no source' });
    assert.deepEqual(r.boundaries.t4, { unavailable: 'invalid timestamp 2026-12-03 03:00' });
    assert.deepEqual(r.boundaries.t5, { unavailable: 'no ledger row' });
    assert.deepEqual(r.anomalies.map((a) => [a.code, a.boundary]), [['BOUNDARY_OUT_OF_ORDER', 't7']]);
    assert.match(r.anomalies[0].message, /^t7 .* precedes t6/);
    assert.deepEqual(r.boundaries.t7, { unavailable: 'out of order: t7 (2026-12-02T00:00:00Z) precedes t6 (2026-12-03T05:00:00Z)' });
    assert.deepEqual(r.boundaries.t8, { at: '2026-12-03T07:00:00Z', source: 'receipt t8' }, 't8 still follows the last valid boundary, t6');
    assert.deepEqual(r.cars[0].stages.ci, { unavailable: 'missing ciCompletedAt' });
    assert.deepEqual(r.cars[0].stages.prrQueue, { ms: 1800000 }, 'the other stages of the same car still measure');
    assert.deepEqual(r.cars[1].stages.int, { unavailable: 'mergedAt precedes reviewCompletedAt' });
    assert.deepEqual(r.cars[2].prrFindings, { unavailable: 'no review record' });
    assert.deepEqual(r.cars[3].prrFindings, { unavailable: 'a review lacks a valid warnings count' });
    assert.deepEqual([r.prrFindingTotals.carsMeasured, r.prrFindingTotals.carsUnavailable], [2, 2]);
    assert.deepEqual(r.stageTotals.ci, { ms: 3 * 1800000, measured: 3, unavailable: 1 });
    assert.equal(r.rejectedUsage.length, 2);
    const paths = r.completeness.items.map((i) => i.path);
    for (const expected of ['boundaries.t2', 'boundaries.t4', 'boundaries.t5', 'boundaries.t7', 'cars.no-ci.stages.ci', 'cars.backwards.stages.int', 'cars.no-review.prrFindings', 'cars.bad-review.prrFindings', 'roleModelUsage.entries']) {
      assert.ok(paths.includes(expected), expected);
    }
    assert.equal(r.completeness.unavailable, r.completeness.items.length);
  });

  it('an out-of-order boundary is unavailable, counted in completeness, and keeps its anomaly', () => {
    const b = boundaries();
    b.find((x) => x.key === 't4').at = '2026-12-03T01:30:00Z';
    const r = p.collectProvenance({ version: 'v6.8.5', now: fixedNow, boundaries: b, cars: [], roleModelUsage: [] });
    assert.deepEqual(r.boundaries.t4, { unavailable: 'out of order: t4 (2026-12-03T01:30:00Z) precedes t3 (2026-12-03T02:00:00Z)' });
    assert.deepEqual(r.completeness, { measured: 7 + 2, unavailable: 1, items: [{ path: 'boundaries.t4', reason: r.boundaries.t4.unavailable }] });
    assert.deepEqual(r.anomalies.map((a) => [a.code, a.boundary]), [['BOUNDARY_OUT_OF_ORDER', 't4']]);
    assert.deepEqual(r.boundaries.t5, { at: '2026-12-03T04:00:00Z', source: 'receipt t5' }, 'the next boundary is judged against t3, not the refused t4');
  });

  it('cascades: every later boundary that precedes the last valid one is refused, never measured against a bad value', () => {
    const b = boundaries();
    b.find((x) => x.key === 't3').at = '2026-12-03T09:00:00Z';
    const r = p.collectProvenance({ version: 'v6.8.5', now: fixedNow, boundaries: b, cars: [], roleModelUsage: [] });
    assert.deepEqual(r.boundaries.t3, { at: '2026-12-03T09:00:00Z', source: 'receipt t3' });
    for (const key of ['t4', 't5', 't6', 't7', 't8']) {
      assert.match(r.boundaries[key].unavailable, new RegExp(`^out of order: ${key} .* precedes t3 `), key);
    }
    assert.deepEqual(r.anomalies.map((a) => a.boundary), ['t4', 't5', 't6', 't7', 't8']);
    assert.deepEqual([r.completeness.measured, r.completeness.unavailable], [3 + 2, 5]);
  });

  it('judges a boundary against the latest measured predecessor when the one right before it is missing', () => {
    const b = boundaries().filter((x) => x.key !== 't6');
    b.find((x) => x.key === 't7').at = '2026-12-03T03:30:00Z';
    const r = p.collectProvenance({ version: 'v6.8.5', now: fixedNow, boundaries: b });
    assert.deepEqual(r.boundaries.t6, { unavailable: 'no ledger row' });
    assert.match(r.boundaries.t7.unavailable, /^out of order: t7 .* precedes t5 /);
    assert.deepEqual(r.anomalies.map((a) => a.boundary), ['t7']);
  });

  describe('timestamps are real calendar instants, never normalized', () => {
    const INVALID = [
      '2026-02-30T00:00:00Z', '2025-02-29T00:00:00Z', '1900-02-29T00:00:00Z', '2026-04-31T00:00:00Z',
      '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z', '2026-12-00T00:00:00Z', '0000-01-01T00:00:00Z',
      '2026-12-03T24:00:00Z', '2026-12-03T23:60:00Z', '2026-12-03T23:59:60Z',
      '2026-12-03T10:00:00+24:00', '2026-12-03T10:00:00+05:60', '2026-12-03T10:00:00-24:00',
      '2026-12-03T10:00:00', '2026-12-03T10:00Z', '2026-12-03T10:00:00.Z', '2026-12-03t10:00:00z'
    ];
    const VALID = [
      ['2024-02-29T00:00:00Z', '2024-02-29T00:00:00.000Z'],
      ['2000-02-29T12:00:00Z', '2000-02-29T12:00:00.000Z'],
      ['2026-12-03T23:59:59Z', '2026-12-03T23:59:59.000Z'],
      ['2026-12-03T10:00:00.123Z', '2026-12-03T10:00:00.123Z'],
      ['2026-12-03T15:30:00+05:30', '2026-12-03T10:00:00.000Z'],
      ['2026-12-02T18:00:00-08:00', '2026-12-03T02:00:00.000Z'],
      ['2026-12-03T10:00:00+23:59', '2026-12-02T10:01:00.000Z']
    ];

    it('the ledger: an impossible or out-of-range timestamp is unavailable with a reason and counted', () => {
      for (const at of INVALID) {
        const r = p.collectProvenance({ version: 'v', now: fixedNow, boundaries: [{ key: 't1', at, source: 'receipt' }] });
        assert.deepEqual(r.boundaries.t1, { unavailable: `invalid timestamp ${at}` }, at);
        assert.ok(r.completeness.items.some((i) => i.path === 'boundaries.t1'), at);
      }
      const parsed = p.parseBoundaryLedger('| `t1` start | `2026-02-30T00:00:00Z` | dispatch receipt |');
      assert.deepEqual(parsed, [{ key: 't1', at: null, source: 'dispatch receipt', reason: '`2026-02-30T00:00:00Z`' }]);
      const fromLedger = p.collectProvenance({ version: 'v', now: fixedNow, boundaries: parsed });
      assert.match(fromLedger.boundaries.t1.unavailable, /2026-02-30T00:00:00Z/);
      assert.equal(fromLedger.completeness.measured, 0);
    });

    it('the ledger: valid Z, fractional and offset timestamps are measured', () => {
      for (const [at] of VALID) {
        const r = p.collectProvenance({ version: 'v', now: fixedNow, boundaries: [{ key: 't1', at, source: 'receipt' }] });
        assert.deepEqual(r.boundaries.t1, { at, source: 'receipt' }, at);
      }
    });

    it('events: an impossible timestamp makes only the stages it bounds unavailable, with a reason', () => {
      const r = p.collectProvenance({ version: 'v', now: fixedNow, cars: [car('c', { events: { ciCompletedAt: '2026-02-30T00:00:00Z' } })] });
      assert.deepEqual(r.cars[0].stages.ci, { unavailable: 'invalid ciCompletedAt 2026-02-30T00:00:00Z' });
      assert.deepEqual(r.cars[0].stages.build, { ms: 3600000 });
      assert.ok(r.completeness.items.some((i) => i.path === 'cars.c.stages.ci' && /2026-02-30/.test(i.reason)));
      for (const bad of INVALID) {
        const e = p.collectProvenance({ version: 'v', now: fixedNow, cars: [car('c', { events: { mergedAt: bad } })] });
        assert.deepEqual(e.cars[0].stages.int, { unavailable: `invalid mergedAt ${bad}` }, bad);
      }
    });

    it('low years keep their literal value: 0099 precedes 0100 in the ledger, events and chronology', () => {
      const ledger = p.parseBoundaryLedger([
        '| `t1` start | `0099-12-31T23:59:59Z` | receipt one |',
        '| `t2` next | `0100-01-01T00:00:00Z` | receipt two |'
      ].join('\n'));
      const inOrder = p.collectProvenance({ version: 'v', now: fixedNow, boundaries: ledger });
      assert.deepEqual([inOrder.boundaries.t1.at, inOrder.boundaries.t2.at, inOrder.anomalies], ['0099-12-31T23:59:59Z', '0100-01-01T00:00:00Z', []]);
      assert.equal(inOrder.completeness.measured, 2);
      const reversed = p.collectProvenance({
        version: 'v', now: fixedNow,
        boundaries: [{ key: 't1', at: '0100-01-01T00:00:00Z', source: 's' }, { key: 't2', at: '0099-12-31T23:59:59Z', source: 's' }]
      });
      assert.match(reversed.boundaries.t2.unavailable, /^out of order: t2 \(0099-12-31T23:59:59Z\) precedes t1/);
      assert.deepEqual(reversed.anomalies.map((a) => a.boundary), ['t2']);
      const events = p.collectProvenance({ version: 'v', now: fixedNow, cars: [car('c', { events: { reviewCompletedAt: '0099-12-31T23:59:59Z', mergedAt: '0100-01-01T00:00:00Z' } })] });
      assert.deepEqual(events.cars[0].stages.int, { ms: 1000 });
      const span = p.collectProvenance({ version: 'v', now: fixedNow, cars: [car('c', { events: { reviewCompletedAt: '0001-01-01T00:00:00Z', mergedAt: '2026-01-01T00:00:00Z' } })] });
      assert.deepEqual(span.cars[0].stages.int, { ms: Date.parse('2026-01-01T00:00:00Z') - Date.parse('0001-01-01T00:00:00Z') });
      const offset = p.collectProvenance({ version: 'v', now: fixedNow, cars: [car('c', { events: { reviewCompletedAt: '0099-12-31T23:30:00-00:30', mergedAt: '0100-01-01T00:00:00Z' } })] });
      assert.deepEqual(offset.cars[0].stages.int, { ms: 0 });
    });

    it('events: offsets are honored, so equal instants in different zones measure zero', () => {
      for (const [at, utc] of VALID) {
        const r = p.collectProvenance({ version: 'v', now: fixedNow, cars: [car('c', { events: { reviewCompletedAt: at, mergedAt: utc } })] });
        assert.deepEqual(r.cars[0].stages.int, { ms: 0 }, at);
      }
    });
  });

  describe('collections: an explicit empty list is measured, an absent or malformed one is unavailable', () => {
    it('version-only input: cars and usage are unavailable as not supplied, never read as none', () => {
      const r = p.collectProvenance({ version: 'v', now: fixedNow });
      assert.deepEqual(r.collections, { cars: { unavailable: 'cars not supplied' }, roleModelUsage: { unavailable: 'roleModelUsage not supplied' } });
      const paths = r.completeness.items.map((i) => i.path);
      assert.ok(paths.includes('collections.cars') && paths.includes('collections.roleModelUsage'));
      assert.deepEqual([r.cars, r.roleModelUsage], [[], []]);
    });

    it('null, object, scalar and string collections are unavailable as not supplied or not a list', () => {
      for (const [value, reason] of [[null, 'not supplied'], [{}, 'is not a list'], [5, 'is not a list'], ['car', 'is not a list'], [true, 'is not a list']]) {
        const r = p.collectProvenance({ version: 'v', now: fixedNow, cars: value, roleModelUsage: value });
        assert.deepEqual(r.collections.cars, { unavailable: `cars ${reason}` }, JSON.stringify(value));
        assert.deepEqual(r.collections.roleModelUsage, { unavailable: `roleModelUsage ${reason}` }, JSON.stringify(value));
        assert.equal(r.completeness.items.filter((i) => i.path.startsWith('collections.')).length, 2);
        assert.deepEqual([r.cars, r.roleModelUsage, r.prrFindingTotals.carsMeasured], [[], [], 0]);
      }
    });

    it('explicit empty lists are a measured zero, with no completeness finding', () => {
      const r = p.collectProvenance({ version: 'v', now: fixedNow, cars: [], roleModelUsage: [] });
      assert.deepEqual(r.collections, { cars: { count: 0 }, roleModelUsage: { count: 0 } });
      assert.equal(r.completeness.items.some((i) => i.path.startsWith('collections.')), false);
      assert.equal(r.completeness.measured, 2);
    });

    it('one supplied and one omitted collection are judged independently', () => {
      const r = p.collectProvenance({ version: 'v', now: fixedNow, cars: [car('c')] });
      assert.deepEqual(r.collections, { cars: { count: 1 }, roleModelUsage: { unavailable: 'roleModelUsage not supplied' } });
      assert.equal(r.cars.length, 1);
    });
  });

  it('an empty input yields an all-unavailable receipt, and a missing version is refused', () => {
    const r = p.collectProvenance({ version: 'v6.8.5', now: fixedNow });
    assert.equal(r.completeness.unavailable, 8 + 2);
    assert.equal(r.completeness.measured, 0);
    assert.throws(() => p.collectProvenance({}), /needs a version/);
  });
});
