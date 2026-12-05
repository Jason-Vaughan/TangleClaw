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
// `return`/`yield` are handled in their own branch (restricted-production
// ASI, below); `function`/`class`/`export`/`default`/`async` are handled
// in their own branches too (expression-vs-declaration body tracking).
const OPERAND_KEYWORDS = new Set([
  'return', 'throw', 'case', 'yield', 'await', 'delete', 'void', 'typeof',
  'new', 'in', 'of', 'instanceof', 'default',
  'break', 'continue', 'debugger', 'extends'
]);
const VALUE_KEYWORDS = new Set(['this', 'true', 'false', 'null', 'undefined', 'super']);
// Keywords whose `(` is a CONTROL HEAD: the statement following its `)`
// can start with anything, including a bare regex-literal expression
// statement. Every other `(` (grouping, call, function/arrow params) is
// a GROUPING role, where what follows `)` is itself a produced value.
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'with']);
// `else`/`do`/`try`/`finally`: the statement that follows is 'operand'
// (same as a control head), but it ALSO leads to a bare `{` being a BLOCK,
// never an object literal -- a distinction CONTROL_KEYWORDS' own `(`-based
// tracking doesn't apply to these (none of the four take a paren).
const BLOCK_LEADING_KEYWORDS = new Set(['else', 'do', 'try', 'finally']);
// `;` is deliberately excluded -- it has its own dedicated branch (sets
// blockBraceExpected=true, unlike the rest of this set), and including it
// here too made that branch unreachable dead code (PRR, Round 5: found
// while isolating the export-default adversarial case; never deployed).
const OPERAND_PUNCT = /[(,=:[!&|?{}+\-*%<>~^]/;
const WORD_START = /[a-zA-Z_$]/;
const WORD_CONT = /[\w$]/;
const DIGIT = /[0-9]/;
const FLAG_CHAR = /[a-zA-Z]/;
// Every JS LineTerminator code point (PRR, Round 4) -- `\n` alone misses
// a bare CR, CRLF (matched on its `\r`), U+2028 and U+2029, all of which
// are real ASI/line-comment-ending boundaries per spec.
const LINE_TERM = /[\n\r\u2028\u2029]/;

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
 * Three further axes, each independently tracked, refine the plain
 * `'operand'`/`'value'` model above:
 *   - OBJECT vs. BLOCK `{`/`}` (a `braces` role stack): a `{` is an
 *     object literal only where `blockBraceExpected` is false (after `=`,
 *     `(`, `[`, `,`, a binary/unary operator, an operand-taking keyword,
 *     a ternary branch, or an object-literal property value); it
 *     defaults `true` (block) everywhere else, including every
 *     genuinely ambiguous position — matching real JS's own
 *     disambiguation rule, which always resolves an ambiguous `{` as a
 *     block, never an object literal. `:` is itself 3-way ambiguous
 *     (label / object-key / ternary-branch), resolved by a
 *     `ternaryPending` counter (a bare `?`, excluding `?.` and `??`)
 *     and, failing that, by the brace stack's current top.
 *   - FUNCTION/CLASS body: EXPRESSION-valued vs. DECLARATION/control
 *     (a `pendingFunctionBodies` stack, keyed by paren depth so a
 *     default-parameter value's own object literal — at one paren level
 *     deeper — never wrongly consumes the entry): `const f = function()
 *     {}` leaves `'value'` after the body closes (the function VALUE
 *     feeds the assignment); a bare `function foo() {}` leaves
 *     `'operand'` (a fresh statement follows). `export default
 *     function/class` is always the declaration form regardless of
 *     `blockBraceExpected` — tracked by its own sequence-bound state
 *     machine (`exportDefaultState`: `'none' → 'export' → 'exportDefault'
 *     → 'exportDefaultAsync'`, transitioned only by the exact words
 *     `export`/`default`/`async`/`function`/`class`, reset by any other
 *     real token — never armed by the bare word `default` alone, which a
 *     `switch` case label or an object key of that name could otherwise
 *     trigger with no `export` in sight).
 *   - `return`/`yield` RESTRICTED-PRODUCTION ASI (`restrictedPending`): a
 *     `LineTerminatorSequence` immediately after either keyword — even
 *     one embedded inside a block comment, or at the end of a line
 *     comment, and whether it is LF, CR, CRLF, U+2028 or U+2029 — means
 *     the keyword took no operand; `blockBraceExpected` reverts to
 *     `true` so a following bare `{` is still a block. `throw` never
 *     gets this treatment (a line terminator right after it is itself a
 *     syntax error); `typeof`/`new`/`delete`/`void`/`await` are not
 *     restricted productions either (verified empirically) and keep the
 *     plain unconditional treatment.
 *
 * Fail-closed direction: every ambiguous default above resolves toward
 * `'operand'`/block. Resolving toward `'operand'` when `'value'` was
 * actually correct can only make the scanner OVER-skip a span of real
 * code as if it were a regex body — which can only SUPPRESS comment
 * recognition inside that span (a real comment there goes unseen,
 * producing an extra, safe false-positive violation a human can
 * resolve). It can NEVER grant a FAKE annotation real status, because a
 * fake annotation is only ever recognized via the plain-code path that
 * genuinely checks `//` at every position — never via the regex-skip
 * path, which records nothing. The dangerous direction — resolving
 * toward `'value'` when a real keyword/control-head/label/declaration
 * context was correct — is exactly what every explicit rule above exists
 * to rule out, never left to a default.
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
  const braces = []; // 'object' | 'block' | 'value-body', one per open `{`
  let pendingControlKeyword = false; // last word-token was if/while/for/switch/with
  let labelExpected = false; // just saw break/continue, same line: the next
                              // word-token (if any, before a line break) is
                              // a label reference, never a value-producing
                              // identifier.
  let blockBraceExpected = true; // the NEXT `{` (if reached before anything
                                  // else changes this) is a BLOCK, not an
                                  // object literal -- true at file start
                                  // (statement position), matching real
                                  // JS's own ambiguous-position default.
  let ternaryPending = 0; // bare `?` operators awaiting their matching `:`
  const pendingFunctionBodies = []; // {role: 'expr'|'decl', parenDepth},
                                     // pushed when function/class is seen,
                                     // popped and consumed only by the `{`
                                     // reached once the paren stack returns
                                     // to that recorded depth -- a `{}`
                                     // still inside an open parameter list
                                     // (a default value) is deeper, and
                                     // correctly left to the ordinary
                                     // object/block rule instead.
  let restrictedPending = false; // just saw return/yield, same line: a
                                  // line terminator (LF/CR/CRLF/U+2028/
                                  // U+2029, including one embedded inside
                                  // a block comment) before any other real
                                  // token is a restricted-production ASI
                                  // boundary -- the statement took no
                                  // operand, so blockBraceExpected reverts
                                  // to true (a fresh statement, possibly a
                                  // bare block, follows).
  // A sequence-bound state machine, not a loose flag: 'none' -> 'export'
  // (saw `export`) -> 'exportDefault' (saw `default` right after) ->
  // 'exportDefaultAsync' (saw `async` right after that) -> consumed by the
  // next `function`/`class`, which is then an export-default DECLARATION
  // regardless of blockBraceExpected. Only a word-token transitions this
  // machine (in the word-token branch below); comments and whitespace are
  // transparent to it; any OTHER real token resets it to 'none', since the
  // grammar never allows anything but whitespace/comments between these
  // specific keyword tokens. (A design that armed on the bare word
  // `default` alone was rejected: a `switch` case label or an object key
  // of that name could trigger it with no `export` in sight.)
  let exportDefaultState = 'none';

  const skipString = (quote) => {
    i++;
    while (i < text.length && text[i] !== quote && text[i] !== '\n') {
      if (text[i] === '\\') i++;
      i++;
    }
    i++;
    state = 'value';
    blockBraceExpected = false;
  };
  const skipTemplate = () => {
    i++;
    while (i < text.length && text[i] !== '`') {
      if (text[i] === '\\') i += 2;
      else if (text[i] === '$' && text[i + 1] === '{') {
        i += 2;
        state = 'operand';
        blockBraceExpected = false;
        code(true);
        i++;
      } else i++;
    }
    i++;
    state = 'value';
    blockBraceExpected = false;
  };
  // Scan code from `i`. Inside a `${…}` it returns at the unmatched `}`
  // that closes it, leaving `i` on that brace.
  const code = (inExpression) => {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      const next = text[i + 1];
      if (inExpression && c === '}' && depth === 0) return;

      // exportDefaultState is transparent to whitespace and comments, and
      // transitioned only by word-tokens (handled in that branch below);
      // any OTHER real token here -- punctuation, a digit, a
      // string/template/regex start, spread/rest, ++/--/=>, ... -- resets
      // it unconditionally, since several of those branches `continue`
      // past the rest of this loop body.
      if (exportDefaultState !== 'none' && !/\s/.test(c) && !WORD_START.test(c)
          && !(c === '/' && (next === '/' || next === '*'))) {
        exportDefaultState = 'none';
      }

      // return/yield's restricted-production ASI boundary: checked
      // unconditionally, before any other branch, so it applies no
      // matter what kind of token follows (whitespace, a string, a
      // brace, a comment, ...).
      if (restrictedPending) {
        if (LINE_TERM.test(c)) {
          blockBraceExpected = true;
          restrictedPending = false;
        } else if (c === '/' && next === '/') {
          // A line comment always ends at a line terminator or EOF --
          // let it resolve naturally once the scan reaches that
          // terminator (checked again next iteration), rather than
          // treating the comment's own `/` as "the operand arrived".
        } else if (c === '/' && next === '*') {
          // A block comment containing an embedded line terminator
          // counts as ASI even though the character immediately AFTER
          // the comment is not itself one (e.g. `return /*\n*/ {}`) --
          // verified against real JS. A same-line block comment with no
          // embedded terminator does not resolve anything here; leave
          // restrictedPending pending for whatever follows the comment.
          const end = text.indexOf('*/', i + 2);
          const body = text.slice(i, end === -1 ? text.length : end + 2);
          if (LINE_TERM.test(body)) {
            blockBraceExpected = true;
            restrictedPending = false;
          }
        } else if (!/\s/.test(c)) {
          restrictedPending = false;
        }
      }

      if (c === '/' && next === '/') {
        // A line comment ends at ANY JS line-terminator code point, not
        // just `\n` -- a bare CR, CRLF, U+2028 or U+2029 all terminate it
        // too; searching only for `\n` would otherwise swallow following
        // content into the recorded comment text.
        const rest = text.slice(i).search(LINE_TERM);
        const stop = rest === -1 ? text.length : i + rest;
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
        blockBraceExpected = false;
        continue;
      }

      // Spread/rest `...` is one atomic token: it never makes the
      // following word a property name, and never itself changes state
      // -- a bare dot-by-dot scan left `justSawDot=true` after the third
      // dot, so `...await /regex/` misread `await` as a property access
      // instead of the operand-keyword it is.
      if (c === '.' && next === '.' && text[i + 2] === '.') {
        i += 3;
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
      if (c === '?' && next === '?') {
        // Nullish-coalescing `??`: a binary operator, not a ternary --
        // never pushes a pending `:` to match.
        i += 2;
        state = 'operand';
        blockBraceExpected = false;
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
      if (c === '=' && next === '>') {
        // Arrow `=>`: its body, if a bare `{`, is ALWAYS a block (to get
        // an object-literal body you must wrap it in parens, which the
        // `(` branch already marks as expression-continuing on its own).
        i += 2;
        state = 'operand';
        blockBraceExpected = true;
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
          blockBraceExpected = false; // a label's statement is handled at its own `:`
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
        } else if (word === 'return' || word === 'yield') {
          // Restricted productions: a line terminator immediately after
          // either keyword is ALWAYS an ASI boundary (verified:
          // `return\n123;` really is two statements, per the spec's
          // restricted-production rule -- never "return 123;"), applied
          // by the unconditional check at the top of this loop. Same-line,
          // an operand genuinely follows, exactly like the other
          // OPERAND_KEYWORDS.
          state = 'operand';
          blockBraceExpected = false;
          restrictedPending = true;
        } else if (word === 'function' || word === 'class') {
          // Expression-valued vs. declaration/control body: `const f =
          // function() {}` / `class C { m = class {} }` leaves 'value'
          // after the body's `}` (the function/class VALUE feeds the
          // enclosing expression); a bare `function foo() {}` / `class
          // Foo {}` declaration leaves 'operand' (a fresh statement
          // follows). Determined by blockBraceExpected's value RIGHT NOW,
          // before this keyword changes anything -- UNLESS
          // exportDefaultState says this is the `export default
          // function/class` form: forced to 'decl' regardless, since
          // that form is always a declaration per spec, even anonymous,
          // even though the preceding `default` is itself operand-like.
          // Carried via a stack (not a scalar) so a nested function/class
          // -- e.g. inside a default parameter value -- pushes and fully
          // pops its own entry before this one's own body `{` is ever
          // reached.
          const isExportDefault = exportDefaultState === 'exportDefault' || exportDefaultState === 'exportDefaultAsync';
          pendingFunctionBodies.push({ role: (isExportDefault || blockBraceExpected) ? 'decl' : 'expr', parenDepth: parens.length });
          exportDefaultState = 'none';
          state = 'value';
        } else if (word === 'async') {
          // Pass-through word on the way to `function` -- for a bare
          // `async function` it behaves like any other identifier/keyword
          // normally would (the ONLY thing that matters next is whether
          // `function` follows); for `export default async function...`
          // specifically, advance the sequence so the `function` that
          // follows is still recognized as the declaration form.
          if (exportDefaultState === 'exportDefault') exportDefaultState = 'exportDefaultAsync';
          state = 'operand';
        } else if (BLOCK_LEADING_KEYWORDS.has(word)) {
          state = 'operand';
          blockBraceExpected = true; // else/do/try/finally: a block follows
        } else if (word === 'export') {
          state = 'value';
          exportDefaultState = 'export';
        } else if (word === 'default') {
          state = 'operand';
          blockBraceExpected = false;
          // Sequence-bound: only advances when the IMMEDIATELY preceding
          // word-token was `export` -- a switch's own `default:` or an
          // object key named `default` never reach this transition,
          // since exportDefaultState is 'none' for them.
          exportDefaultState = exportDefaultState === 'export' ? 'exportDefault' : 'none';
        } else if (OPERAND_KEYWORDS.has(word)) {
          state = 'operand';
          blockBraceExpected = false; // a genuine expression operand follows
        } else if (VALUE_KEYWORDS.has(word)) {
          state = 'value';
          blockBraceExpected = false;
        } else {
          state = 'value'; // a plain identifier/label just evaluated, or
                            // about to be followed by `:` (handled by the
                            // `:` punctuation rule below either way)
        }
        pendingControlKeyword = !justSawDot && (CONTROL_KEYWORDS.has(word) || awaitContinuesControl);
        // exportDefaultState is already correctly set by the
        // export/default/async/function/class branches above; any OTHER
        // word-token ends the sequence unconditionally -- it is never
        // transparent to anything but whitespace and comments.
        if (word !== 'export' && word !== 'default' && word !== 'async' && word !== 'function' && word !== 'class') {
          exportDefaultState = 'none';
        }
        justSawDot = false;
        continue;
      }

      if (DIGIT.test(c)) {
        i++;
        while (i < text.length && /[\w.]/.test(text[i])) i++;
        state = 'value';
        justSawDot = false;
        blockBraceExpected = false;
        continue;
      }

      // Single-character punctuation and operators.
      if (c === '(') {
        parens.push(pendingControlKeyword ? 'control' : 'group');
        pendingControlKeyword = false;
        state = 'operand';
        blockBraceExpected = false; // whatever opens right inside `(` is an expression position
      } else if (c === ')') {
        const role = parens.pop() || 'group';
        state = role === 'control' ? 'operand' : 'value';
        blockBraceExpected = true; // a complete statement/expression just closed; default to block unless overridden
      } else if (c === ']') {
        state = 'value';
        blockBraceExpected = true;
      } else if (c === '{') {
        depth++;
        const pendingTop = pendingFunctionBodies[pendingFunctionBodies.length - 1];
        if (pendingTop && pendingTop.parenDepth === parens.length) {
          // This `{` is a function/class's OWN body -- found only once
          // its parameter list (if any) is fully closed back down to the
          // same paren depth the keyword itself was seen at. A `{}` still
          // INSIDE an open parameter list (a default value, a
          // destructuring pattern) is at a GREATER paren depth and is
          // correctly left to the ordinary object/block rule instead.
          braces.push(pendingFunctionBodies.pop().role === 'expr' ? 'value-body' : 'block');
        } else {
          braces.push(blockBraceExpected ? 'block' : 'object');
        }
        state = 'operand';
        blockBraceExpected = true; // the FIRST thing inside a fresh `{` is statement position (block) or a key/shorthand (object) -- either way the content right inside starts fresh; a nested bare `{}` defaults block, matching real JS's own statement-position default
      } else if (c === '}') {
        depth--;
        const role = braces.pop() || 'block';
        state = (role === 'object' || role === 'value-body') ? 'value' : 'operand';
        blockBraceExpected = role === 'block'; // after a block statement, a fresh statement (possibly another bare block) follows; after an object/function/class VALUE, whatever follows is expression-continuing until something resets it
      } else if (c === ':') {
        if (ternaryPending > 0) {
          ternaryPending--;
          blockBraceExpected = false; // the ternary's else-branch is an expression
        } else if (braces[braces.length - 1] === 'object') {
          blockBraceExpected = false; // an object-literal property's value is an expression
        } else {
          blockBraceExpected = true; // a label's statement -- conservatively, could itself be a bare block
        }
        state = 'operand';
      } else if (c === '?') {
        ternaryPending++;
        state = 'operand';
        blockBraceExpected = false;
      } else if (c === '/') {
        state = 'operand'; // division or /=: the divisor operand follows
        blockBraceExpected = false;
      } else if (OPERAND_PUNCT.test(c)) {
        state = 'operand';
        blockBraceExpected = false;
      } else if (c === ';') {
        state = 'operand';
        blockBraceExpected = true;
      }
      // Whitespace never clears pendingControlKeyword/justSawDot --
      // preserves "if (" / "while  (" across the space before a
      // control keyword's `(`. A line terminator specifically ends
      // ASI's window for an optional break/continue label (same-line
      // only): clear labelExpected there, but not on a plain space/tab.
      if (LINE_TERM.test(c)) labelExpected = false;
      if (!/\s/.test(c)) {
        justSawDot = false;
        pendingControlKeyword = false;
        labelExpected = false;
        // exportDefaultState's own punctuation reset is already handled
        // by the unconditional top-of-loop check above (it needs the
        // comment-start exemption that check has, which this generic
        // bottom section does not).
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
