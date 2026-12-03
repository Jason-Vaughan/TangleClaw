'use strict';

/**
 * LANE_QUEUE rollover hygiene and the Gate 3 fleet snapshot (#3509,
 * KZ-v683-02, Rule #283).
 *
 * Byte caps: the live queue must stay below {@link LIVE_CAP_BYTES} at every
 * live checkpoint, and below {@link EXIT_CAP_BYTES} when a sprint exits.
 *
 * Wave-boundary archival (Arc Gate-0 ruling, #3509): at rollover or wave
 * close, the live Active table holds no terminal (merged or closed) car rows,
 * every terminal row from the closing wave is present in the immutable
 * versioned archive, and the live queue starts the next wave with only
 * non-terminal rows of the current wave.
 *
 * A car row is a Markdown table row whose first cell is a backticked car id
 * (`` `v685-W1-A` ``); its state is the first bold token (`**...**`) in its
 * last cell; its wave comes from the `-W<n>-` part of its id. A row whose
 * state cannot be read, or whose wave cannot be read where the wave decides
 * the outcome, is a violation, never assumed non-terminal or in-wave.
 *
 * The Gate 3 snapshot runs a fixed set of probes (freshness, ports,
 * sessions, workload) through an injected runner and records each one's exit
 * code and output in one timestamped receipt. A probe that cannot run is a
 * failed probe, so the receipt is never green by omission.
 *
 * @module lib/lane-queue-hygiene
 */

const crypto = require('node:crypto');

/** The live queue must be smaller than this many bytes at every live checkpoint. */
const LIVE_CAP_BYTES = 15360;
/** The live queue must be smaller than this many bytes when a sprint exits. */
const EXIT_CAP_BYTES = 6144;
/** State words that make a car row terminal. */
const TERMINAL_WORDS = Object.freeze(['MERGED', 'CLOSED', 'LANDED', 'WITHDRAWN', 'ABANDONED']);
/** The probes a Gate 3 fleet snapshot runs, in order. */
const GATE3_PROBES = Object.freeze([
  { id: 'freshness', argv: ['tc', 'freshness'] },
  { id: 'ports', argv: ['tc', 'ports'] },
  { id: 'sessions', argv: ['tc', 'sessions'] },
  { id: 'workload', argv: ['tc', 'workload', 'show'] }
]);
/** Characters of each probe's output kept in the receipt. */
const PROBE_OUTPUT_LIMIT = 8000;

const CAR_ROW_RE = /^\|\s*`([A-Za-z0-9][A-Za-z0-9._/-]*)`\s*\|/;
const WAVE_RE = /-W(\d+)(?:-|$)/i;

/**
 * The wave number in a car id's `-W<n>-` segment, or null when there is none
 * or it is outside the supported domain: digits with no leading zero, a
 * positive safe integer. `W9007199254740993` would round to a different
 * number and `W0`/`W01` are not well-formed waves, so all of them are null and
 * the row is unclassifiable rather than read as some other wave.
 * @param {string} car
 * @returns {number|null}
 */
function _waveOf(car) {
  const m = car.match(WAVE_RE);
  if (!m || !/^[1-9]\d*$/.test(m[1])) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && String(n) === m[1] ? n : null;
}

/**
 * Whether a wave argument is in the supported domain (a positive safe integer).
 * @param {*} n
 * @returns {boolean}
 */
function _isWave(n) {
  return Number.isSafeInteger(n) && n >= 1;
}

/**
 * Check the queue's size against the cap for a checkpoint.
 * @param {string|Buffer} queue - The queue's bytes.
 * @param {'live'|'exit'} checkpoint
 * @returns {{ok: boolean, bytes: number, cap: number, checkpoint: string}}
 * @throws {Error} For an unknown checkpoint.
 */
function checkQueueCaps(queue, checkpoint) {
  const caps = { live: LIVE_CAP_BYTES, exit: EXIT_CAP_BYTES };
  if (!Object.prototype.hasOwnProperty.call(caps, checkpoint)) throw new Error('checkpoint must be "live" or "exit"');
  const bytes = Buffer.isBuffer(queue) ? queue.length : Buffer.byteLength(String(queue), 'utf8');
  return { ok: bytes < caps[checkpoint], bytes, cap: caps[checkpoint], checkpoint };
}

/**
 * Every car row in a queue's Markdown tables.
 * @param {string} text
 * @returns {Array<{car: string, wave: (number|null), state: (string|null), terminal: (boolean|null), line: number, raw: string}>}
 */
function parseCarRows(text) {
  const rows = [];
  String(text).split('\n').forEach((raw, i) => {
    const m = raw.match(CAR_ROW_RE);
    if (!m) return;
    const cells = raw.split('|').slice(1, -1);
    const last = cells.length ? cells[cells.length - 1] : '';
    const bold = last.match(/\*\*([^*]+)\*\*/);
    const state = bold ? bold[1].trim() : null;
    rows.push({
      car: m[1],
      wave: _waveOf(m[1]),
      state,
      terminal: state === null ? null : TERMINAL_WORDS.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(state)),
      line: i + 1,
      raw
    });
  });
  return rows;
}

/**
 * The wave-boundary archival check.
 * @param {object} args
 * @param {string} args.before - The live queue as the closing wave ended (before rollover).
 * @param {string} args.after - The live queue after rollover.
 * @param {string} args.archive - The versioned archive written at rollover.
 * @param {number} args.closingWave - The wave that closed (e.g. 1).
 * @param {number} args.nextWave - The wave the live queue now runs (e.g. 2).
 * @param {string} [args.archiveSha256] - The digest recorded for the archive; when given, the archive must match it.
 * @returns {{ok: boolean, violations: Array<{code: string, car?: string, message: string}>}}
 */
function checkWaveBoundary({ before, after, archive, closingWave, nextWave, archiveSha256 } = {}) {
  const violations = [];
  for (const [name, v] of [['before', before], ['after', after], ['archive', archive]]) {
    if (typeof v !== 'string') violations.push({ code: 'INPUT_MISSING', message: `${name} queue text is required` });
  }
  if (!_isWave(closingWave) || !_isWave(nextWave)) {
    violations.push({ code: 'INPUT_MISSING', message: 'closingWave and nextWave must be positive safe integers' });
  }
  if (violations.length) return { ok: false, violations };
  if (archiveSha256 !== undefined) {
    const actual = crypto.createHash('sha256').update(archive).digest('hex');
    if (actual !== archiveSha256) {
      violations.push({ code: 'ARCHIVE_DIGEST_MISMATCH', message: `archive sha256 ${actual} does not match the recorded ${archiveSha256}` });
    }
  }
  const archived = new Map(parseCarRows(archive).map((r) => [r.car, r]));
  for (const row of parseCarRows(before)) {
    if (row.terminal === null) {
      violations.push({ code: 'STATE_UNREADABLE', car: row.car, message: `before line ${row.line}: no bold state token to classify` });
    } else if (row.terminal && row.wave === null) {
      violations.push({ code: 'WAVE_UNCLASSIFIABLE', car: row.car, message: `before line ${row.line}: terminal row has no -W<n>- wave in its id, so its archival cannot be checked` });
    } else if (row.terminal && row.wave === closingWave) {
      const kept = archived.get(row.car);
      if (!kept) violations.push({ code: 'TERMINAL_NOT_ARCHIVED', car: row.car, message: `terminal wave-${closingWave} row is missing from the archive` });
      else if (!kept.terminal) violations.push({ code: 'ARCHIVED_STATE_DIFFERS', car: row.car, message: 'the archive holds this row in a non-terminal state' });
    }
  }
  for (const row of parseCarRows(after)) {
    if (row.terminal === null) {
      violations.push({ code: 'STATE_UNREADABLE', car: row.car, message: `after line ${row.line}: no bold state token to classify` });
    } else if (row.terminal) {
      violations.push({ code: 'TERMINAL_ROW_LIVE', car: row.car, message: `terminal row still in the live queue (${row.state})` });
    } else if (row.wave === null) {
      violations.push({ code: 'WAVE_UNCLASSIFIABLE', car: row.car, message: `after line ${row.line}: live row has no -W<n>- wave in its id` });
    } else if (row.wave !== nextWave) {
      violations.push({ code: 'OFF_WAVE_ROW_LIVE', car: row.car, message: `live row belongs to wave ${row.wave}, not wave ${nextWave}` });
    }
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Build one timestamped Gate 3 fleet-hygiene receipt.
 * @param {object} args
 * @param {(argv: string[]) => Promise<{exitCode: number, stdout: string, stderr?: string}>} args.run - Runs one probe; a throw is recorded as a failed probe.
 * @param {() => Date} [args.now]
 * @param {Array<{id: string, argv: string[]}>} [args.probes] - Defaults to {@link GATE3_PROBES}.
 * @returns {Promise<{schema: string, generatedAt: string, ok: boolean, probes: object[], failed: string[]}>}
 */
async function buildGate3Snapshot({ run, now = () => new Date(), probes = GATE3_PROBES } = {}) {
  if (typeof run !== 'function') throw new Error('buildGate3Snapshot needs a run(argv) function');
  const results = [];
  for (const probe of probes) {
    // Sequential: each probe asks the same TangleClaw server, and the
    // receipt reads as one moment in probe order.
    let r;
    try {
      // eslint-disable-next-line no-await-in-loop
      const out = await run(probe.argv);
      const exitCode = Number.isInteger(out && out.exitCode) ? out.exitCode : null;
      r = {
        id: probe.id, argv: probe.argv, exitCode, ok: exitCode === 0,
        output: String((out && out.stdout) || '').slice(0, PROBE_OUTPUT_LIMIT),
        error: exitCode === 0 ? null : String((out && out.stderr) || 'non-zero or missing exit code').slice(0, PROBE_OUTPUT_LIMIT)
      };
    } catch (err) {
      r = { id: probe.id, argv: probe.argv, exitCode: null, ok: false, output: '', error: `could not run: ${err.message}` };
    }
    results.push(r);
  }
  const failed = results.filter((r) => !r.ok).map((r) => r.id);
  return { schema: 'tc-gate3-fleet-snapshot/1', generatedAt: now().toISOString(), ok: failed.length === 0, probes: results, failed };
}

module.exports = {
  checkQueueCaps,
  parseCarRows,
  checkWaveBoundary,
  buildGate3Snapshot
};
