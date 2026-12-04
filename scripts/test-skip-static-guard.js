#!/usr/bin/env node
'use strict';

/**
 * The static test-skip guard: no `test/*.test.js` file ships a STATIC
 * `.only(`/`.todo(`, or a static `.skip(` with no ledger comment justifying
 * it (#3490, Every-10-Releases Audit, `docs/TEST_AUDIT_CADENCE.md`).
 *
 * "Static" distinguishes this from `scripts/test-skip-audit.js`'s own
 * concern: that script audits a RUNTIME `t.skip()` call a test's body makes
 * conditionally (an environment gate, checked against the committed
 * `test/skip-ledger.json` after a real run). This guard instead scans
 * SOURCE TEXT for `it.only(`/`describe.only(`/`test.only(`/`it.todo(`/
 * `describe.todo(`/`test.todo(`/`it.skip(`/`describe.skip(`/`test.skip(` —
 * a DECLARATION that narrows or disables a test/suite unconditionally, the
 * moment the file is loaded, which no junit report would ever show as a
 * surprising skip (`.only` quietly drops every OTHER test in the run;
 * `.skip`/`.todo` never execute at all).
 *
 * Supported receivers are exactly `it`, `describe`, and `test` — the three
 * names `node:test` exports and the only ones this repo's own convention
 * ever destructures un-aliased (every `test/*.test.js` file requires
 * `node:test` and binds these names directly: `const { describe, it } =
 * require('node:test')`, never a rename). An aliased or renamed destructure
 * (`const { it: t } = ...`) is a convention violation of its own and is
 * explicitly out of scope for this static scan — PRR-A R1 P2 (#3490,
 * 2026-12-04) flagged the missing `test` receiver specifically, not
 * aliasing, which would need real scope-aware name resolution this guard
 * does not attempt.
 *
 * `.only`/`.todo` are zero-tolerance: neither belongs in a committed file,
 * so either one fails this guard outright, with no baseline to grandfather
 * one in. A static `.skip` is allowed only paired with a same-line or
 * immediately-preceding-line comment naming why (a `#`-prefixed issue, or
 * the word `ledger`) — an un-annotated one fails too. A masked scan (string
 * and comment bodies excluded) keeps a fixture string like `"it.only(...)"`
 * from false-positiving.
 *
 * Usage: node scripts/test-skip-static-guard.js            the report
 *        node scripts/test-skip-static-guard.js --check    exit 1 on any violation
 */

const fs = require('node:fs');
const path = require('node:path');

const graphLib = require('./_require-graph');

const ROOT = path.join(__dirname, '..');
const TEST_DIR = path.join(ROOT, 'test');

const DECL_CALL = /\b(it|describe|test)\.(only|todo|skip)\s*\(/g;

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
 * Whether the comment on `line` (1-indexed) or the line before it names a
 * reason: a `#`-prefixed issue reference, or the word `ledger`.
 * @param {string[]} lines - The file split on `\n`.
 * @param {number} line - 1-indexed line of the `.skip(` call.
 * @returns {boolean}
 */
function hasLedgerComment(lines, line) {
  const candidates = [lines[line - 1] || '', lines[line - 2] || ''];
  return candidates.some((l) => /\/\/.*(#\d+|ledger)/i.test(l));
}

/**
 * Scan one file's text for static `.only`/`.todo`/un-annotated `.skip` declarations.
 * @param {string} text - The file's real source.
 * @param {string} masked - `scripts/_require-graph.js#mask`'s string/comment-blanked copy.
 * @returns {Array<{line: number, kind: string}>}
 */
function violationsIn(text, masked) {
  const starts = graphLib.lineStarts(text);
  const out = [];
  let m;
  DECL_CALL.lastIndex = 0;
  while ((m = DECL_CALL.exec(masked)) !== null) {
    const kind = m[2];
    const line = graphLib.lineOf(starts, m.index);
    if (kind === 'skip' && hasLedgerComment(text.split('\n'), line)) continue;
    out.push({ line, kind: `${m[1]}.${kind}` });
  }
  return out;
}

/**
 * Scan the whole suite.
 * @param {{root?: string, readFile?: function(string): string}} [io]
 * @returns {{violations: Array<{file: string, line: number, kind: string}>}}
 */
function audit(io = {}) {
  const root = io.root || ROOT;
  const readFile = io.readFile || ((abs) => fs.readFileSync(abs, 'utf8'));
  const violations = [];
  for (const rel of suiteFiles(io)) {
    const text = readFile(path.join(root, rel));
    const masked = graphLib.mask(text);
    for (const v of violationsIn(text, masked)) violations.push({ file: rel, line: v.line, kind: v.kind });
  }
  return { violations };
}

/**
 * Human-readable report.
 * @param {ReturnType<typeof audit>} result
 * @param {{write: function(string): any}} out
 */
function report(result, out) {
  out.write(`test-skip-static: ${result.violations.length} violation(s)\n`);
  for (const v of result.violations) out.write(`  ${v.file}:${v.line}: ${v.kind}(...)\n`);
}

/**
 * The command line, and Stage 1's step. Zero-tolerance — no baseline, no
 * ratchet: every violation fails every run.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}, root?: string, readFile?: function(string): string, listDir?: function(string): string[]}} [io]
 * @returns {number}
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const [flag, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== '--check')) {
    out.write('usage: test-skip-static-guard.js [--check]\n');
    return 1;
  }
  const result = audit(io);
  if (flag === '--check') {
    if (result.violations.length === 0) {
      out.write('test-skip-static: 0 violation(s)\n');
      return 0;
    }
    report(result, out);
    return 1;
  }
  report(result, out);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { suiteFiles, hasLedgerComment, violationsIn, audit, report, main };
