#!/usr/bin/env node
'use strict';

/**
 * The soak-duration guard: no `small`/`medium` tier `test/*.test.js` file
 * blocks on a real wall-clock timer (#3490, Every-10-Releases Audit,
 * `docs/TEST_AUDIT_CADENCE.md`).
 *
 * `test/tiers.json`'s own contract already bans a subprocess/socket/database
 * from `small`/`medium` (enforced by `test/helpers/preload-<tier>.js`); it
 * says nothing about a real `setTimeout`-driven wait, which is the OTHER way
 * a test spends real wall-clock time it does not need to. A test that
 * blocks on the clock to let an async path settle can almost always use
 * `node:test`'s mock-timers API instead (`t.mock.timers.enable()` +
 * `.tick()`) — `test/terminal-drag-copy.test.js`'s own ghost-mouse-window
 * and long-press tests are the worked example (#3490) — and a test that
 * genuinely needs the clock to move (a real soak/duration probe) belongs in
 * the dedicated soak split Lane A's own `scripts/test-stage.js` hook owns
 * (#3488), tagged `large`, not left timing out `small`/`medium`'s 5-minute
 * CI matrix one `setTimeout` at a time.
 *
 * `--check` (Stage 1) is a ratchet against the tracked baseline
 * `test/soak-duration-baseline.json`, exactly like `scripts/audit-dead-
 * exports.js`'s: it exits 1 on a `small`/`medium` file with a real-timer
 * wait the baseline does not list (new), and on a baseline entry whose file
 * converted (mock timers, or moved to `large`/the soak split) or no longer
 * exists (stale), so the list only ever goes down.
 *
 * Usage: node scripts/test-soak-duration-guard.js            the report
 *        node scripts/test-soak-duration-guard.js --check    exit 1 on growth or a stale baseline
 *        node scripts/test-soak-duration-guard.js --write-baseline
 */

const fs = require('node:fs');
const path = require('node:path');

const graphLib = require('./_require-graph');
const tiers = require('./test-tiers');

const ROOT = path.join(__dirname, '..');
const BASELINE = path.join(ROOT, 'test', 'soak-duration-baseline.json');

/** A real wall-clock wait: `setTimeout(`/`setInterval(` with no mock-timers guard on the same file. */
const TIMER_CALL = /\b(?:setTimeout|setInterval)\s*\(/g;

/** What the baseline file says at its top. */
const BASELINE_COMMENT = Object.freeze([
  'small/medium-tier test/*.test.js files that block on a real setTimeout/setInterval wait,',
  'as `node scripts/test-soak-duration-guard.js` found them (#3490). A ratchet: `--check`',
  '(Stage 1) fails on a small/medium file with a real-timer wait this list does not name',
  '(new), and on an entry that converted (node:test mock timers, or moved to the large/soak',
  'tier) or no longer exists (stale). Converting a wait shrinks this with `--write-baseline`;',
  'nothing adds to it by hand.'
]);

/** An `it(`/`test(` call, including its `.only`/`.skip`/etc. dotted forms — a test body's own boundary. */
const TEST_CALL = /\b(?:it|test)(?:\.\w+)?\s*\(/g;

/**
 * Every `it(`/`test(` call's balanced-paren span in masked text — the test
 * body boundary a timer call site is scoped against.
 * @param {string} masked
 * @returns {Array<[number, number]>} `[openParenIndex, closeParenIndex]`, inclusive
 */
function testBlockSpans(masked) {
  const spans = [];
  let m;
  TEST_CALL.lastIndex = 0;
  while ((m = TEST_CALL.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const { end } = graphLib.splitArgs(masked, masked, open);
    if (end > open) spans.push([open, end]);
  }
  return spans;
}

/**
 * Real-timer call sites in one file's masked text. A call inside an
 * `it(`/`test(` body is exempt only when `mock.timers.enable(` ALSO appears
 * inside that SAME body — the file-wide exemption this replaced let one
 * test's mock-timer use silently cover a real wait in an unrelated sibling
 * test (PRR-A R1 P2, #3490 2026-12-04). A timer call outside every test
 * body (a shared top-level helper, a `before`/`beforeEach` hook) is never
 * exempt — no mock-timer scope can cover a cross-test helper, so this
 * stays conservative rather than guessing.
 * @param {string} text
 * @param {string} masked
 * @returns {number[]} 1-indexed lines
 */
function violatingLines(text, masked) {
  const starts = graphLib.lineStarts(text);
  const spans = testBlockSpans(masked);
  const lines = [];
  let m;
  TIMER_CALL.lastIndex = 0;
  while ((m = TIMER_CALL.exec(masked)) !== null) {
    const enclosing = spans.find(([open, end]) => m.index > open && m.index < end);
    if (enclosing && /\bmock\.timers\.enable\s*\(/.test(masked.slice(enclosing[0], enclosing[1]))) continue;
    lines.push(graphLib.lineOf(starts, m.index));
  }
  return lines;
}

/**
 * Scan every small/medium tier file.
 * @param {{root?: string, readFile?: function(string): string, ledger?: object}} [io]
 * @returns {{violations: Array<{file: string, lines: number[]}>}}
 */
function audit(io = {}) {
  const root = io.root || ROOT;
  const readFile = io.readFile || ((abs) => fs.readFileSync(abs, 'utf8'));
  const ledger = io.ledger || tiers.loadLedger();
  const violations = [];
  for (const tier of ['small', 'medium']) {
    for (const rel of ledger[tier]) {
      const text = readFile(path.join(root, rel));
      const lines = violatingLines(text, graphLib.mask(text));
      if (lines.length > 0) violations.push({ file: rel, lines });
    }
  }
  return { violations: violations.sort((a, b) => (a.file < b.file ? -1 : 1)) };
}

/**
 * Read and validate the tracked baseline.
 * @param {string} file
 * @returns {{entries: Set<string>|null, problems: string[]}} `entries` null when unreadable (fresh baseline)
 */
function readBaseline(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { entries: null, problems: [] };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { entries: null, problems: [`malformed baseline: ${err.message}`] };
  }
  if (!parsed || !Array.isArray(parsed.files)) {
    return { entries: null, problems: ['malformed baseline: "files" must be an array of test file paths'] };
  }
  const problems = [];
  const entries = new Set();
  for (const e of parsed.files) {
    if (typeof e !== 'string' || !/^test\/[^/]+\.test\.js$/.test(e)) { problems.push(`malformed baseline entry: ${JSON.stringify(e)}`); continue; }
    if (entries.has(e)) problems.push(`duplicate baseline entry: ${e}`);
    entries.add(e);
  }
  return { entries, problems };
}

/**
 * The ratchet: the current violation list against the baseline.
 * @param {ReturnType<typeof audit>} result
 * @param {ReturnType<typeof readBaseline>} baseline
 * @returns {{ok: boolean, output: string}}
 */
function check(result, baseline) {
  const lines = [...baseline.problems];
  const listed = baseline.entries || new Set();
  const now = new Set(result.violations.map((v) => v.file));
  const grown = baseline.entries === null ? [] : [...now].filter((f) => !listed.has(f)).sort();
  const stale = [...listed].filter((f) => !now.has(f)).sort();
  for (const f of grown) lines.push(`new real-timer wait in a small/medium file (not in the baseline): ${f}`);
  for (const f of stale) lines.push(`stale baseline entry (converted to mock timers, moved tier, or gone): ${f}`);
  if (lines.length === 0) {
    return { ok: true, output: `soak-duration: ${listed.size} file(s) in the baseline, 0 new, 0 stale` };
  }
  lines.push(`soak-duration: ${grown.length} new, ${stale.length} stale against a baseline of ${listed.size}`);
  return { ok: false, output: lines.join('\n') };
}

/**
 * Serialize a baseline the way the tracked file is written.
 * @param {ReturnType<typeof audit>} result
 * @returns {string}
 */
function formatBaseline(result) {
  return `${JSON.stringify({ _comment: BASELINE_COMMENT, files: result.violations.map((v) => v.file).sort() }, null, 2)}\n`;
}

/**
 * Human-readable report.
 * @param {ReturnType<typeof audit>} result
 * @param {{write: function(string): any}} out
 */
function report(result, out) {
  out.write(`soak-duration: ${result.violations.length} small/medium file(s) with a real-timer wait\n`);
  for (const v of result.violations) out.write(`  ${v.file}: line(s) ${v.lines.join(', ')}\n`);
}

/**
 * The command line, and Stage 1's step.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}, root?: string, readFile?: function(string): string, ledger?: object, baselinePath?: string}} [io]
 * @returns {number}
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const baselinePath = io.baselinePath || BASELINE;
  const [flag, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== '--check' && flag !== '--write-baseline')) {
    out.write('usage: test-soak-duration-guard.js [--check | --write-baseline]\n');
    return 1;
  }
  const result = audit(io);
  if (flag === '--write-baseline') {
    fs.writeFileSync(baselinePath, formatBaseline(result));
    out.write(`wrote test/soak-duration-baseline.json: ${result.violations.length} file(s)\n`);
    return 0;
  }
  if (flag === '--check') {
    const r = check(result, readBaseline(baselinePath));
    out.write(`${r.output}\n`);
    return r.ok ? 0 : 1;
  }
  report(result, out);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { BASELINE, BASELINE_COMMENT, testBlockSpans, violatingLines, audit, readBaseline, check, formatBaseline, report, main };
