#!/usr/bin/env node
'use strict';

/**
 * The public-behavior guard: no NEW `test/*.test.js` file reads a
 * `public/*.js` file as source text (a static regex over its markup/wiring)
 * without also executing it (#3490, Every-10-Releases Audit,
 * `docs/TEST_AUDIT_CADENCE.md`).
 *
 * `scripts/audit-source-readers.js#triage` already classifies every reader:
 * `regex` means it asserts about a code file's TEXT with no runtime proof
 * either way, and the exact failure class #928 R-1 records — a source pin
 * proves a branch exists, never that it runs, let alone runs correctly. This
 * guard is that same classification filtered to `public/` specifically
 * (the browser surface `test/helpers/lift.js` + `test/_mini-dom.js` + `vm`
 * exist to let a test run instead of merely read), and turned into a ratchet
 * exactly like `scripts/audit-dead-exports.js`'s: `--check` (Stage 1) fails
 * on a `public/`-regex reader the tracked baseline
 * (`test/public-behavior-baseline.json`) does not list (a new one), and on a
 * baseline entry that is no longer a `public/`-regex reader (converted —
 * the happy path) or no longer exists, so the list only ever goes down.
 * `--write-baseline` rewrites it for the commit that lands a conversion.
 *
 * Usage: node scripts/public-behavior-guard.js            the report
 *        node scripts/public-behavior-guard.js --check    exit 1 on growth or a stale baseline
 *        node scripts/public-behavior-guard.js --write-baseline
 */

const fs = require('node:fs');
const path = require('node:path');

const graphLib = require('./_require-graph');
const tiers = require('./test-tiers');
const readers = require('./audit-source-readers');

const ROOT = graphLib.ROOT;
const BASELINE = path.join(ROOT, 'test', 'public-behavior-baseline.json');

/** What the baseline file says at its top. */
const BASELINE_COMMENT = Object.freeze([
  'test/*.test.js files that read a public/*.js file as source text with no runtime proof',
  '(audit-source-readers.js\'s own `regex` class), as `node scripts/public-behavior-guard.js`',
  'found them (#3490). A ratchet: `--check` (Stage 1) fails on one this list does not name',
  '(new), and on an entry that converted to real execution or no longer exists (stale).',
  'Converting a file to run it (test/helpers/lift.js, _mini-dom.js, vm) shrinks this with',
  '`--write-baseline`; nothing adds to it by hand.'
]);

/**
 * Every `test/*.test.js` reader of at least one `public/*.js` file with no
 * runtime proof it was ever loaded.
 * @param {{root?: string, graphIo?: object, tests?: string[], ledger?: object}} [io]
 * @returns {{readers: string[]}}
 */
function audit(io = {}) {
  const root = io.root || ROOT;
  const graphIo = io.graphIo || { ...graphLib.FS_IO, root };
  const tests = io.tests || tiers.suiteFiles().map((f) => path.join(root, f));
  const ledger = io.ledger || tiers.loadLedger();
  const tierOf = new Map();
  for (const t of tiers.TIERS) for (const f of ledger[t]) tierOf.set(f, t);
  const triaged = readers.triage({ root, tests, graphIo, tierOf });
  const hits = triaged.readers
    .filter((r) => r.cls === 'regex' && r.reads.some((p) => p.startsWith('public/') && p.endsWith('.js')))
    .map((r) => r.file);
  return { readers: hits.sort() };
}

/**
 * Read and validate the tracked baseline.
 * @param {string} file
 * @returns {{entries: Set<string>|null, problems: string[]}} `entries` null when unreadable; a
 *   missing file carries a named diagnostic (PRR-A Round 3, #3490) so `--check` fails closed on
 *   a deleted/missing tracked baseline instead of silently reporting clean — `--write-baseline`
 *   and plain report mode never call this, so bootstrapping a fresh baseline is unaffected.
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
  if (!parsed || !Array.isArray(parsed.readers)) {
    return { entries: null, problems: ['malformed baseline: "readers" must be an array of test file paths'] };
  }
  const problems = [];
  const entries = new Set();
  for (const e of parsed.readers) {
    if (typeof e !== 'string' || !/^test\/[^/]+\.test\.js$/.test(e)) { problems.push(`malformed baseline entry: ${JSON.stringify(e)}`); continue; }
    if (entries.has(e)) problems.push(`duplicate baseline entry: ${e}`);
    entries.add(e);
  }
  return { entries, problems };
}

/**
 * The ratchet: the current `public/`-regex readers against the baseline.
 * @param {ReturnType<typeof audit>} result
 * @param {ReturnType<typeof readBaseline>} baseline
 * @returns {{ok: boolean, output: string}}
 */
function check(result, baseline) {
  const lines = [...baseline.problems];
  const listed = baseline.entries || new Set();
  const now = new Set(result.readers);
  const grown = baseline.entries === null ? [] : [...now].filter((f) => !listed.has(f)).sort();
  const stale = [...listed].filter((f) => !now.has(f)).sort();
  for (const f of grown) lines.push(`new public/*.js regex reader (not in the baseline): ${f}`);
  for (const f of stale) lines.push(`stale baseline entry (converted to real execution, or gone): ${f}`);
  if (lines.length === 0) {
    return { ok: true, output: `public-behavior: ${listed.size} reader(s) in the baseline, 0 new, 0 stale` };
  }
  lines.push(`public-behavior: ${grown.length} new, ${stale.length} stale against a baseline of ${listed.size}`);
  return { ok: false, output: lines.join('\n') };
}

/**
 * Serialize a baseline the way the tracked file is written.
 * @param {ReturnType<typeof audit>} result
 * @returns {string}
 */
function formatBaseline(result) {
  return `${JSON.stringify({ _comment: BASELINE_COMMENT, readers: [...result.readers].sort() }, null, 2)}\n`;
}

/**
 * Human-readable report.
 * @param {ReturnType<typeof audit>} result
 * @param {{write: function(string): any}} out
 */
function report(result, out) {
  out.write(`public-behavior: ${result.readers.length} public/*.js regex reader(s)\n`);
  for (const f of result.readers) out.write(`  ${f}\n`);
}

/**
 * The command line, and Stage 1's step.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}, root?: string, graphIo?: object, tests?: string[], ledger?: object, baselinePath?: string}} [io]
 * @returns {number}
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const baselinePath = io.baselinePath || BASELINE;
  const [flag, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== '--check' && flag !== '--write-baseline')) {
    out.write('usage: public-behavior-guard.js [--check | --write-baseline]\n');
    return 1;
  }
  const result = audit(io);
  if (flag === '--write-baseline') {
    fs.writeFileSync(baselinePath, formatBaseline(result));
    out.write(`wrote test/public-behavior-baseline.json: ${result.readers.length} reader(s)\n`);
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

module.exports = { BASELINE, BASELINE_COMMENT, audit, readBaseline, check, formatBaseline, report, main };
