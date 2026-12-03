'use strict';

// #3509, KZ-v683-02: LANE_QUEUE byte caps, the wave-boundary archival check
// (Arc Gate-0 ruling), and the Gate 3 fleet snapshot built through an
// injected runner.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const h = require('../lib/lane-queue-hygiene');

/**
 * A queue whose Active table holds the given rows.
 * @param {Array<[string, string]>} rows - `[carId, state]`.
 * @returns {string}
 */
function queue(rows) {
  return [
    '# LANE_QUEUE',
    '',
    '| Car | Lane | Scope | Exact state |',
    '| --- | --- | --- | --- |',
    ...rows.map(([car, state]) => `| \`${car}\` | \`TC-Lane-A\` | #1 | **${state}.** detail |`),
    ''
  ].join('\n');
}

describe('checkQueueCaps', () => {
  it('holds the live queue below 15,360 bytes and the exit queue below 6,144, counting UTF-8 bytes', () => {
    assert.deepEqual(h.checkQueueCaps('x'.repeat(15359), 'live'), { ok: true, bytes: 15359, cap: 15360, checkpoint: 'live' });
    assert.equal(h.checkQueueCaps('x'.repeat(15360), 'live').ok, false);
    assert.equal(h.checkQueueCaps('x'.repeat(6143), 'exit').ok, true);
    assert.equal(h.checkQueueCaps('x'.repeat(6144), 'exit').ok, false);
    assert.equal(h.checkQueueCaps('é'.repeat(3072), 'exit').bytes, 6144, 'two bytes per é');
    assert.equal(h.checkQueueCaps(Buffer.alloc(10), 'exit').bytes, 10);
  });

  it('refuses an unknown checkpoint', () => {
    assert.throws(() => h.checkQueueCaps('x', 'final'), /checkpoint must be/);
  });
});

describe('parseCarRows', () => {
  it('reads car rows, their wave and their bold state, and marks terminal states', () => {
    const rows = h.parseCarRows(queue([['v685-W1-A', 'I-GATE READY'], ['v685-W1-B', 'MERGED'], ['v685-W2-C', 'CLOSED / superseded']]));
    assert.deepEqual(rows.map((r) => [r.car, r.wave, r.state, r.terminal]), [
      ['v685-W1-A', 1, 'I-GATE READY.', false],
      ['v685-W1-B', 1, 'MERGED.', true],
      ['v685-W2-C', 2, 'CLOSED / superseded.', true]
    ]);
  });

  it('reads a row with no bold state token as unclassifiable, never as open', () => {
    const [row] = h.parseCarRows('| `v685-W1-A` | lane | scope | merged without a status token |');
    assert.equal(row.terminal, null);
  });

  it('ignores prose and non-car table rows', () => {
    assert.deepEqual(h.parseCarRows('| Car | Lane |\n| --- | --- |\nsome `v685-W1-A` prose'), []);
  });
});

describe('checkWaveBoundary', () => {
  const before = queue([['v685-W1-A', 'MERGED'], ['v685-W1-B', 'CLOSED'], ['v685-W2-C', 'DISPATCHED']]);
  const archive = queue([['v685-W1-A', 'MERGED'], ['v685-W1-B', 'CLOSED']]);
  const after = queue([['v685-W2-C', 'DISPATCHED']]);

  it('passes a clean rollover, including the archive digest when one is recorded', () => {
    const archiveSha256 = crypto.createHash('sha256').update(archive).digest('hex');
    assert.deepEqual(h.checkWaveBoundary({ before, after, archive, closingWave: 1, nextWave: 2, archiveSha256 }), { ok: true, violations: [] });
  });

  it('flags a terminal row left live, a terminal row missing from the archive, and an off-wave live row', () => {
    const r = h.checkWaveBoundary({
      before,
      after: queue([['v685-W1-A', 'MERGED'], ['v685-W1-Z', 'REPAIR'], ['v685-W2-C', 'DISPATCHED']]),
      archive: queue([['v685-W1-A', 'MERGED']]),
      closingWave: 1,
      nextWave: 2
    });
    assert.equal(r.ok, false);
    assert.deepEqual(r.violations.map((v) => [v.code, v.car]), [
      ['TERMINAL_NOT_ARCHIVED', 'v685-W1-B'],
      ['TERMINAL_ROW_LIVE', 'v685-W1-A'],
      ['OFF_WAVE_ROW_LIVE', 'v685-W1-Z']
    ]);
  });

  it('flags an archive that holds a closing row as non-terminal, a changed archive, and unreadable states', () => {
    const r = h.checkWaveBoundary({
      before: `${before}| \`v685-W1-Q\` | lane | scope | no status |\n`,
      after,
      archive: queue([['v685-W1-A', 'MERGED'], ['v685-W1-B', 'REPAIR']]),
      closingWave: 1,
      nextWave: 2,
      archiveSha256: '0'.repeat(64)
    });
    assert.deepEqual(r.violations.map((v) => v.code), ['ARCHIVE_DIGEST_MISMATCH', 'ARCHIVED_STATE_DIFFERS', 'STATE_UNREADABLE']);
  });

  it('a terminal row whose wave cannot be read is never skipped, even beside valid rows', () => {
    const mixedBefore = queue([['v685-W1-A', 'MERGED'], ['v685-A', 'MERGED'], ['v685-W2-C', 'DISPATCHED']]);
    const r = h.checkWaveBoundary({ before: mixedBefore, after, archive, closingWave: 1, nextWave: 2 });
    assert.equal(r.ok, false);
    assert.deepEqual(r.violations.map((v) => [v.code, v.car]), [['WAVE_UNCLASSIFIABLE', 'v685-A']]);
    const mixedAfter = queue([['v685-W2-C', 'DISPATCHED'], ['v685-C', 'REPAIR'], ['v685-B', 'MERGED']]);
    const live = h.checkWaveBoundary({ before, after: mixedAfter, archive, closingWave: 1, nextWave: 2 });
    assert.equal(live.ok, false);
    assert.deepEqual(live.violations.map((v) => [v.code, v.car]), [['WAVE_UNCLASSIFIABLE', 'v685-C'], ['TERMINAL_ROW_LIVE', 'v685-B']]);
  });

  it('a wave outside the positive safe-integer domain is unclassifiable, never rounded or guessed', () => {
    const unsafeBefore = queue([['v685-W1-A', 'MERGED'], ['v685-W9007199254740993-A', 'MERGED'], ['v685-W2-C', 'DISPATCHED']]);
    const t = h.checkWaveBoundary({ before: unsafeBefore, after, archive, closingWave: 1, nextWave: 2 });
    assert.equal(t.ok, false);
    assert.deepEqual(t.violations.map((v) => [v.code, v.car]), [['WAVE_UNCLASSIFIABLE', 'v685-W9007199254740993-A']]);
    const unsafeAfter = queue([['v685-W2-C', 'DISPATCHED'], ['v685-W9007199254740993-B', 'REPAIR']]);
    const l = h.checkWaveBoundary({ before, after: unsafeAfter, archive, closingWave: 1, nextWave: 2 });
    assert.deepEqual(l.violations.map((v) => [v.code, v.car]), [['WAVE_UNCLASSIFIABLE', 'v685-W9007199254740993-B']]);
    for (const car of ['v685-W0-A', 'v685-W01-A', 'v685-W-1-A', 'v685-W1.5-A', 'v685-W9007199254740992-A', 'v685-W99999999999999999999-A']) {
      assert.equal(h.parseCarRows(queue([[car, 'MERGED']]))[0].wave, null, car);
    }
  });

  it('accepts the largest safe wave as a real wave, end to end', () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    assert.equal(h.parseCarRows(queue([[`v685-W${MAX}-A`, 'MERGED']]))[0].wave, MAX);
    const r = h.checkWaveBoundary({
      before: queue([[`v685-W${MAX}-A`, 'MERGED']]), after: queue([]), archive: queue([[`v685-W${MAX}-A`, 'MERGED']]),
      closingWave: MAX, nextWave: 1
    });
    assert.deepEqual(r, { ok: true, violations: [] });
  });

  it('refuses closing or next waves outside the positive safe-integer domain', () => {
    for (const w of [0, -1, 1.5, 2 ** 53, Number.NaN, '1']) {
      const r = h.checkWaveBoundary({ before, after, archive, closingWave: w, nextWave: 2 });
      assert.deepEqual(r.violations.map((v) => v.code), ['INPUT_MISSING'], String(w));
      const n = h.checkWaveBoundary({ before, after, archive, closingWave: 1, nextWave: w });
      assert.deepEqual(n.violations.map((v) => v.code), ['INPUT_MISSING'], String(w));
    }
  });

  it('refuses missing inputs instead of passing on nothing', () => {
    const r = h.checkWaveBoundary({ before, archive, closingWave: 1 });
    assert.equal(r.ok, false);
    assert.deepEqual([...new Set(r.violations.map((v) => v.code))], ['INPUT_MISSING']);
  });
});

describe('buildGate3Snapshot', () => {
  const fixedNow = () => new Date('2026-12-03T15:00:00Z');

  it('runs every probe in order and is green only when every probe exits 0', async () => {
    const seen = [];
    const r = await h.buildGate3Snapshot({ now: fixedNow, run: async (argv) => { seen.push(argv.join(' ')); return { exitCode: 0, stdout: `${argv[1]} ok` }; } });
    assert.deepEqual(seen, ['tc freshness', 'tc ports', 'tc sessions', 'tc workload show']);
    assert.deepEqual([r.schema, r.generatedAt, r.ok, r.failed], ['tc-gate3-fleet-snapshot/1', '2026-12-03T15:00:00.000Z', true, []]);
    assert.equal(r.probes[1].output, 'ports ok');
  });

  it('records a failing, throwing or malformed probe as failed, so the receipt is never green by omission', async () => {
    const r = await h.buildGate3Snapshot({
      now: fixedNow,
      run: async (argv) => {
        if (argv[1] === 'ports') return { exitCode: 2, stdout: '', stderr: 'lease conflict' };
        if (argv[1] === 'sessions') throw new Error('spawn tc ENOENT');
        if (argv[1] === 'workload') return {};
        return { exitCode: 0, stdout: 'x'.repeat(9000) };
      }
    });
    assert.deepEqual([r.ok, r.failed], [false, ['ports', 'sessions', 'workload']]);
    assert.equal(r.probes[0].output.length, 8000, 'output is capped');
    assert.equal(r.probes[1].error, 'lease conflict');
    assert.match(r.probes[2].error, /could not run: spawn tc ENOENT/);
    assert.equal(r.probes[3].exitCode, null);
  });

  it('needs a runner', async () => {
    await assert.rejects(h.buildGate3Snapshot({}), /needs a run/);
  });
});
