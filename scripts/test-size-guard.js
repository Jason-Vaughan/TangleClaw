#!/usr/bin/env node
'use strict';

/**
 * The test-size guard: no `test/*.test.js` file grows past `SIZE_CAP_LINES`
 * (#3490, Every-10-Releases Audit, `docs/TEST_AUDIT_CADENCE.md`).
 *
 * A file that keeps growing is a file nobody can hold in their head at
 * review time, and this suite's own pattern for that failure is well known:
 * a handful of files absorb every new assertion for their feature instead of
 * splitting along a seam, the way `scripts/hygiene-guards.js`'s sibling
 * guards already ratchet other kinds of test-suite drift.
 *
 * `--check` (Stage 1) is a ratchet against the tracked baseline
 * `test/test-size-baseline.json`: it exits 1 on a file over the cap the
 * baseline does not list (new growth), and on a baseline entry whose file
 * has shrunk back under the cap or no longer exists (a stale baseline, which
 * must shrink with the code it describes), so the oversized list only ever
 * goes down. `--write-baseline` rewrites the baseline from the current scan,
 * for the commit that retires a batch (splitting a file under the cap).
 *
 * Usage: node scripts/test-size-guard.js            the report
 *        node scripts/test-size-guard.js --check    exit 1 on growth or a stale baseline
 *        node scripts/test-size-guard.js --write-baseline
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TEST_DIR = path.join(ROOT, 'test');
const BASELINE = path.join(TEST_DIR, 'test-size-baseline.json');

/** Lines a `test/*.test.js` file may hold before this guard calls it oversized. */
const SIZE_CAP_LINES = 1500;

/** What the baseline file says at its top. */
const BASELINE_COMMENT = Object.freeze([
  `test/*.test.js files over ${SIZE_CAP_LINES} lines, as \`node scripts/test-size-guard.js\` found`,
  'them (#3490). A ratchet: `--check` (Stage 1) fails on a file over the cap this list does not',
  'name, and on an entry whose file has shrunk back under the cap or no longer exists. Splitting',
  'a file under the cap shrinks this with `--write-baseline`; nothing adds to it by hand.'
]);

/**
 * Every `test/*.test.js` file, repo-relative with a leading `test/`, sorted.
 * @param {{listDir?: function(string): string[]}} [io]
 * @returns {string[]}
 */
function suiteFiles(io = {}) {
  const list = io.listDir ? io.listDir(TEST_DIR) : fs.readdirSync(TEST_DIR);
  return list.filter((f) => f.endsWith('.test.js')).map((f) => `test/${f}`).sort();
}

/**
 * Line count of a file (the number of `\n`-terminated or trailing lines).
 * @param {string} text
 * @returns {number}
 */
function lineCount(text) {
  if (text.length === 0) return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

/**
 * Scan the suite for files over the cap.
 * @param {{root?: string, readFile?: function(string): string}} [io]
 * @returns {{oversized: Array<{file: string, lines: number}>}}
 */
function audit(io = {}) {
  const root = io.root || ROOT;
  const readFile = io.readFile || ((abs) => fs.readFileSync(abs, 'utf8'));
  const oversized = [];
  for (const rel of suiteFiles(io)) {
    const lines = lineCount(readFile(path.join(root, rel)));
    if (lines > SIZE_CAP_LINES) oversized.push({ file: rel, lines });
  }
  return { oversized: oversized.sort((a, b) => (a.file < b.file ? -1 : 1)) };
}

/**
 * Read and validate the tracked baseline.
 * @param {string} file
 * @returns {{entries: Map<string, number>|null, problems: string[]}} `entries` null when
 *   unreadable; a missing file carries a named diagnostic (PRR-A Round 3, #3490) so `--check`
 *   fails closed on a deleted/missing tracked baseline instead of silently reporting clean —
 *   `--write-baseline` and plain report mode never call this, so bootstrapping a fresh baseline
 *   is unaffected.
 */
function readBaseline(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { entries: null, problems: [`missing baseline file: ${file} — run --write-baseline to create it, or restore it if deleted by mistake`] };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { entries: null, problems: [`malformed baseline: ${err.message}`] };
  }
  if (!parsed || !Array.isArray(parsed.oversized)) {
    return { entries: null, problems: ['malformed baseline: "oversized" must be an array of {file, lines}'] };
  }
  const problems = [];
  const entries = new Map();
  for (const e of parsed.oversized) {
    if (!e || typeof e.file !== 'string' || !/^test\/[^/]+\.test\.js$/.test(e.file) || typeof e.lines !== 'number') {
      problems.push(`malformed baseline entry: ${JSON.stringify(e)}`);
      continue;
    }
    if (entries.has(e.file)) problems.push(`duplicate baseline entry: ${e.file}`);
    entries.set(e.file, e.lines);
  }
  return { entries, problems };
}

/**
 * The ratchet: the current oversized list against the baseline.
 * @param {ReturnType<typeof audit>} result
 * @param {ReturnType<typeof readBaseline>} baseline
 * @returns {{ok: boolean, output: string}}
 */
function check(result, baseline) {
  const lines = [...baseline.problems];
  const listed = baseline.entries || new Map();
  const now = new Map(result.oversized.map((e) => [e.file, e.lines]));
  const grown = baseline.entries === null ? [] : [...now.keys()].filter((f) => !listed.has(f)).sort();
  const stale = [...listed.keys()].filter((f) => !now.has(f)).sort();
  for (const f of grown) lines.push(`new oversized file (not in the baseline): ${f} (${now.get(f)} lines, cap ${SIZE_CAP_LINES})`);
  for (const f of stale) lines.push(`stale baseline entry (shrunk under the cap, or gone): ${f}`);
  if (lines.length === 0) {
    return { ok: true, output: `test-size: ${listed.size} file(s) over ${SIZE_CAP_LINES} lines in the baseline, 0 new, 0 stale` };
  }
  lines.push(`test-size: ${grown.length} new, ${stale.length} stale, ${baseline.problems.length} baseline problem(s) against a baseline of ${listed.size}`);
  return { ok: false, output: lines.join('\n') };
}

/**
 * Serialize a baseline the way the tracked file is written.
 * @param {ReturnType<typeof audit>} result
 * @returns {string}
 */
function formatBaseline(result) {
  return `${JSON.stringify({
    _comment: BASELINE_COMMENT,
    oversized: result.oversized.map((e) => ({ file: e.file, lines: e.lines }))
  }, null, 2)}\n`;
}

/**
 * Human-readable report.
 * @param {ReturnType<typeof audit>} result
 * @param {{write: function(string): any}} out
 */
function report(result, out) {
  out.write(`test-size: ${result.oversized.length} file(s) over ${SIZE_CAP_LINES} lines\n`);
  for (const e of result.oversized) out.write(`  ${e.file}: ${e.lines}\n`);
}

/**
 * The command line, and Stage 1's step.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}, root?: string, readFile?: function(string): string, listDir?: function(string): string[], baselinePath?: string}} [io]
 * @returns {number}
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const baselinePath = io.baselinePath || BASELINE;
  const [flag, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== '--check' && flag !== '--write-baseline')) {
    out.write('usage: test-size-guard.js [--check | --write-baseline]\n');
    return 1;
  }
  const result = audit(io);
  if (flag === '--write-baseline') {
    fs.writeFileSync(baselinePath, formatBaseline(result));
    out.write(`wrote test/test-size-baseline.json: ${result.oversized.length} file(s)\n`);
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

module.exports = { SIZE_CAP_LINES, BASELINE, BASELINE_COMMENT, suiteFiles, lineCount, audit, readBaseline, check, formatBaseline, report, main };
