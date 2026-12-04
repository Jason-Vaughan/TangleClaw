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

// Keywords after which an operand (including a regex literal) is
// expected. `break`/`continue`/`debugger` never take a slash-adjacent
// operand of their own, but the statement that follows them (at the next
// ASI boundary or `;`) can start with anything, including a bare
// regex-literal expression statement, so they classify the same way.
const OPERAND_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'delete', 'void', 'typeof',
  'new', 'in', 'of', 'instanceof', 'else', 'do', 'default',
  'break', 'continue', 'debugger', 'extends'
]);
const VALUE_KEYWORDS = new Set(['this', 'true', 'false', 'null', 'undefined', 'super']);
// Keywords whose `(` is a CONTROL HEAD: the statement following its `)`
// can start with anything, including a bare regex-literal expression
// statement. Every other `(` (grouping, call, function/arrow params) is
// a GROUPING role, where what follows `)` is itself a produced value.
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'with']);
const OPERAND_PUNCT = /[(,=:[!&|?{};+\-*%<>~^]/;
const WORD_START = /[a-zA-Z_$]/;
const WORD_CONT = /[\w$]/;
const DIGIT = /[0-9]/;
const FLAG_CHAR = /[a-zA-Z]/;

/**
 * Every genuine `//` line comment's real text, by its 1-indexed line
 * number (PRR-A, #3490: a raw-line regex scan is spoofable — a STRING
 * containing the text `// #123` is not a comment, but a naive scan cannot
 * tell the difference; nor can a per-line, quote-only scanner, which
 * cannot distinguish a `/` starting a regex literal from one starting a
 * comment or a division operator, nor correctly skip a block comment or
 * multi-line template; nor can a single-character "last code character"
 * heuristic (`_require-graph.js#mask`'s own regex-vs-division check,
 * which this guard's first fix modeled itself on), since a KEYWORD ending
 * in a word character — `return`, `break`, `extends`, … — then reads
 * identically to an IDENTIFIER having just produced a value).
 *
 * A full-source single pass with an explicit whole-TOKEN
 * `'operand'`/`'value'` classifier (never a single trailing character):
 *   - `'operand'` (a following `/` starts a regex literal) after: open
 *     delimiters/operators already in `OPERAND_PUNCT`; the keywords in
 *     `OPERAND_KEYWORDS` (an operand, or a statement that can itself
 *     start with a regex, genuinely follows each one); the CLOSE of a
 *     CONTROL-HEAD paren (`if (…)`, `while (…)`, `for (…)`, `for await
 *     (…)` — `await` never downgrades a pending control-head to a plain
 *     grouping paren — `switch (…)`, `with (…)`); an optional same-line
 *     LABEL immediately after `break`/`continue` (tracked through to the
 *     next line-terminator/`;`, so the label word itself never gets
 *     mis-read as a value-producing identifier); and the ambiguous close
 *     of `}` (ends either a block statement or an object literal — fails
 *     closed toward `'operand'`, see below).
 *   - `'value'` (a following `/` is division or `/=`) after: any OTHER
 *     identifier, the literal keywords in `VALUE_KEYWORDS`, a number, a
 *     string/template (fully skipped as a unit), a closing `)`/`]` from a
 *     GROUPING/call/parameter paren (anything not tagged `'control'` on
 *     a paren-role stack), postfix `++`/`--`, and a complete regex
 *     literal including its trailing flags.
 *   - a word-token immediately preceded by `.` or `?.` is ALWAYS a
 *     property name (`'value'`), whatever it is spelled — `obj.return`,
 *     `obj.typeof` — never checked against the keyword sets at all.
 *   - `//` and `/*` are checked first, UNCONDITIONALLY, before any
 *     operand/value branching — matching real JS, where a `/` immediately
 *     followed by `/` or `*` can never start a regex literal, in any
 *     context.
 *
 * Fail-closed direction: every ambiguous default above resolves toward
 * `'operand'`. Resolving toward `'operand'` when `'value'` was actually
 * correct can only make the scanner OVER-skip a span of real code as if
 * it were a regex body — which can only SUPPRESS comment recognition
 * inside that span (a real comment there goes unseen, producing an
 * extra, safe false-positive violation a human can resolve). It can
 * NEVER grant a FAKE annotation real status, because a fake annotation
 * is only ever recognized via the plain-code path that genuinely checks
 * `//` at every position — never via the regex-skip path, which records
 * nothing. The dangerous direction — resolving toward `'value'` when a
 * real keyword/control-head/label context was correct — is exactly what
 * every explicit rule above exists to rule out, never left to a default.
 *
 * Kept local rather than folded into `_require-graph.js#mask`: that
 * file's `mask()` has many other consumers and shares this same
 * single-character blind spot for its own purpose; this guard's need
 * (real comment TEXT, under an adversarial reviewer, not a blanked
 * string) is narrower and significantly stricter.
 * @param {string} text
 * @returns {Map<number, string>} 1-indexed line → that line's real
 *   trailing `//...` comment text (lines with none are absent)
 */
function realCommentTextByLine(text) {
  const starts = graphLib.lineStarts(text);
  const out = new Map();
  let i = 0;
  let state = 'operand';
  let justSawDot = false; // last token was `.` or `?.`: the next word-token is a property name
  const parens = []; // 'control' | 'group', one per open `(`
  let pendingControlKeyword = false; // last word-token was if/while/for/switch/with
  let labelExpected = false; // just saw break/continue, same line: the next
                              // word-token (if any, before a line break) is
                              // a label reference, never a value-producing
                              // identifier.
  const skipString = (quote) => {
    i++;
    while (i < text.length && text[i] !== quote && text[i] !== '\n') {
      if (text[i] === '\\') i++;
      i++;
    }
    i++;
    state = 'value';
  };
  const skipTemplate = () => {
    i++;
    while (i < text.length && text[i] !== '`') {
      if (text[i] === '\\') i += 2;
      else if (text[i] === '$' && text[i + 1] === '{') {
        i += 2;
        state = 'operand';
        code(true);
        i++;
      } else i++;
    }
    i++;
    state = 'value';
  };
  // Scan code from `i`. Inside a `${…}` it returns at the unmatched `}`
  // that closes it, leaving `i` on that brace.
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
        continue;
      }
      if (c === '/' && next === '*') {
        const end = text.indexOf('*/', i + 2);
        i = end === -1 ? text.length : end + 2;
        continue;
      }
      if (c === '\'' || c === '"') { skipString(c); justSawDot = false; continue; }
      if (c === '`') { skipTemplate(); justSawDot = false; continue; }

      if (c === '/' && state === 'operand') {
        // A regex literal: `/` where an operand is expected. Its body
        // (and trailing flags) are skipped as a unit, never scanned for
        // a comment start.
        i++;
        let inClass = false;
        while (i < text.length && text[i] !== '\n' && (inClass || text[i] !== '/')) {
          if (text[i] === '\\') i++;
          else if (text[i] === '[') inClass = true;
          else if (text[i] === ']') inClass = false;
          i++;
        }
        i++; // past the closing /
        while (i < text.length && FLAG_CHAR.test(text[i])) i++; // flags
        state = 'value';
        justSawDot = false;
        continue;
      }

      if (c === '?' && next === '.' && !DIGIT.test(text[i + 2] || '')) {
        // Optional chaining `?.` (not a ternary `?` immediately followed
        // by a decimal literal, e.g. `x ? .5 : 1`).
        i += 2;
        justSawDot = true;
        continue;
      }
      if (c === '.' && !DIGIT.test(next || '')) {
        // A member-access dot (not the start of a decimal like `.5`).
        i++;
        justSawDot = true;
        continue;
      }

      if ((c === '+' && next === '+') || (c === '-' && next === '-')) {
        // Postfix/prefix `++`/`--`: a 2-character token that leaves state
        // unchanged either way — postfix (state was 'value') stays
        // 'value' (the incremented expression is itself a value); prefix
        // (state was 'operand') stays 'operand' (an operand still
        // follows). Handled before the generic `+`/`-` punctuation check,
        // which would otherwise fire on the FIRST character alone.
        i += 2;
        justSawDot = false;
        continue;
      }

      if (WORD_START.test(c)) {
        const wordStart = i;
        i++;
        while (i < text.length && WORD_CONT.test(text[i])) i++;
        const word = text.slice(wordStart, i);

        if (labelExpected && !justSawDot) {
          // A `break`/`continue` LABEL, same line: not an expression —
          // state stays 'operand' for the statement that follows this
          // one's own line-terminator/`;`.
          state = 'operand';
          labelExpected = false;
          pendingControlKeyword = false;
          justSawDot = false;
          continue;
        }

        const awaitContinuesControl = word === 'await' && pendingControlKeyword && !justSawDot;
        if (justSawDot) {
          state = 'value'; // a property name, whatever it's spelled
        } else if (awaitContinuesControl) {
          state = 'operand'; // `for await (` -- irrelevant until `)` pops
        } else if (CONTROL_KEYWORDS.has(word)) {
          state = 'operand'; // irrelevant until the matching `)` pops
        } else if (word === 'break' || word === 'continue') {
          state = 'operand';
          labelExpected = true;
        } else if (OPERAND_KEYWORDS.has(word)) {
          state = 'operand';
        } else if (VALUE_KEYWORDS.has(word)) {
          state = 'value';
        } else {
          state = 'value'; // a plain identifier/label just evaluated, or
                            // about to be followed by `:` (handled by the
                            // `:` punctuation rule below either way)
        }
        pendingControlKeyword = !justSawDot && (CONTROL_KEYWORDS.has(word) || awaitContinuesControl);
        justSawDot = false;
        continue;
      }

      if (DIGIT.test(c)) {
        i++;
        while (i < text.length && /[\w.]/.test(text[i])) i++;
        state = 'value';
        justSawDot = false;
        continue;
      }

      // Single-character punctuation and operators.
      if (c === '(') {
        parens.push(pendingControlKeyword ? 'control' : 'group');
        pendingControlKeyword = false;
        state = 'operand';
      } else if (c === ')') {
        const role = parens.pop() || 'group';
        state = role === 'control' ? 'operand' : 'value';
      } else if (c === ']') {
        state = 'value';
      } else if (c === '{') {
        depth++;
        state = 'operand';
      } else if (c === '}') {
        depth--;
        state = 'operand'; // ambiguous (block vs. object-literal close); fails closed toward regex-allowed
      } else if (c === '/') {
        state = 'operand'; // division or /=: the divisor operand follows
      } else if (OPERAND_PUNCT.test(c)) {
        state = 'operand';
      }
      // Whitespace never clears pendingControlKeyword/justSawDot --
      // preserves "if (" / "while  (" across the space before a
      // control keyword's `(`. A line terminator specifically ends
      // ASI's window for an optional break/continue label (same-line
      // only): clear labelExpected there, but not on a plain space/tab.
      if (c === '\n') labelExpected = false;
      if (!/\s/.test(c)) {
        justSawDot = false;
        pendingControlKeyword = false;
        labelExpected = false;
      }
      i++;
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
