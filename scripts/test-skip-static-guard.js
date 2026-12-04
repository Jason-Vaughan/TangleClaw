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
 * Every genuine `//` line comment's real text, by its 1-indexed line
 * number (PRR-A Round 3, #3490: a raw-line regex scan is spoofable — a
 * STRING containing the text `// #123` is not a comment, but a naive scan
 * cannot tell the difference, nor can a per-line scanner that only tracks
 * quotes: it cannot distinguish a `/` starting a regex literal from one
 * starting a comment or a division operator, and cannot correctly skip a
 * block comment or a multi-line template).
 *
 * A full-source single pass, structurally modeled on
 * `_require-graph.js#mask`'s own string/template/regex/comment state
 * machine (same quote/escape handling, the same `${...}` recursive
 * template-expression handling, and the same `lastCode`-driven
 * regex-vs-division heuristic — a `/` is a regex literal's start only
 * where an operand is expected, never after an identifier, number, or
 * closing bracket) — but instead of blanking matched spans, this records
 * only the genuine `//` line comments it finds along the way. A block
 * comment is skipped as a single unit, exactly like `mask()`, so content
 * inside one — including a `//`-looking substring — is never read as a
 * separate line comment. Kept local rather than added to
 * `_require-graph.js`: that file's `mask()` has many other consumers, and
 * this guard's need (real comment TEXT, not a blanked string) is narrower.
 * @param {string} text
 * @returns {Map<number, string>} 1-indexed line → that line's real
 *   trailing `//...` comment text (lines with none are absent)
 */
function realCommentTextByLine(text) {
  const starts = graphLib.lineStarts(text);
  const out = new Map();
  let i = 0;
  let lastCode = '';
  const skipString = (quote) => {
    i++;
    while (i < text.length && text[i] !== quote && text[i] !== '\n') {
      if (text[i] === '\\') i++;
      i++;
    }
    i++;
  };
  const skipTemplate = () => {
    i++;
    while (i < text.length && text[i] !== '`') {
      if (text[i] === '\\') i += 2;
      else if (text[i] === '$' && text[i + 1] === '{') {
        i += 2;
        lastCode = '{';
        code(true);
        i++;
      } else i++;
    }
    i++;
    lastCode = '`';
  };
  // Mask code from `i`. Inside a `${…}` it returns at the unmatched `}`
  // that closes it, leaving `i` on that brace — same contract as
  // `_require-graph.js#mask`'s own `code()`.
  const code = (inExpression) => {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      const next = text[i + 1];
      if (inExpression && c === '}' && depth === 0) return;
      if (c === '/' && next === '/') {
        const end = text.indexOf('\n', i);
        const stop = end === -1 ? text.length : end;
        out.set(graphLib.lineOf(starts, i), text.slice(i, stop));
        i = stop;
      } else if (c === '/' && next === '*') {
        const end = text.indexOf('*/', i + 2);
        i = end === -1 ? text.length : end + 2;
      } else if (c === '\'' || c === '"') {
        skipString(c);
        lastCode = c;
      } else if (c === '`') {
        skipTemplate();
      } else if (c === '/' && /[(,=:[!&|?{};+\-*%<>~^]/.test(lastCode || '(') && !/[\w$)\]]/.test(lastCode)) {
        // A regex literal: `/` where an operand is expected. Its body is
        // skipped, never scanned for a comment start.
        i++;
        let inClass = false;
        while (i < text.length && text[i] !== '\n' && (inClass || text[i] !== '/')) {
          if (text[i] === '\\') i++;
          else if (text[i] === '[') inClass = true;
          else if (text[i] === ']') inClass = false;
          i++;
        }
        i++;
        lastCode = '/';
      } else {
        if (c === '{') depth++;
        else if (c === '}') depth--;
        if (!/\s/.test(c)) lastCode = c;
        i++;
      }
    }
  };
  code(false);
  return out;
}

/**
 * Whether the comment on `line` (1-indexed) or the line before it names a
 * reason: a `#`-prefixed issue reference, or the word `ledger`. Only a
 * GENUINE `//` comment counts (PRR-A Round 3, #3490) — never text that
 * merely looks like one inside a string, template, or regex literal.
 * @param {Map<number, string>} commentsByLine - `realCommentTextByLine`'s own map.
 * @param {number} line - 1-indexed line of the `.skip(` call.
 * @returns {boolean}
 */
function hasLedgerComment(commentsByLine, line) {
  const candidates = [commentsByLine.get(line) || '', commentsByLine.get(line - 1) || ''];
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
  const commentsByLine = realCommentTextByLine(text);
  const out = [];
  let m;
  DECL_CALL.lastIndex = 0;
  while ((m = DECL_CALL.exec(masked)) !== null) {
    const kind = m[2];
    const line = graphLib.lineOf(starts, m.index);
    if (kind === 'skip' && hasLedgerComment(commentsByLine, line)) continue;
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

module.exports = { suiteFiles, realCommentTextByLine, hasLedgerComment, violationsIn, audit, report, main };
