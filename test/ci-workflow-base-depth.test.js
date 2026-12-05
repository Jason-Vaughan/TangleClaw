'use strict';

/*
 * #3593 base-depth scanner: whether every job in
 * `.github/workflows/test.yml` that actually runs a real `--base`
 * comparison is bound to a preceding checkout's own `fetch-depth: 0`.
 *
 * Split out of `test/ci-workflow.test.js` (#3490's test-size-guard ratchet
 * caps any `test/*.test.js` file at 1,500 lines; the combined file grew
 * past that cap once this unit's full shell/YAML scanner and its
 * adversarial fixtures were complete) -- this file owns the ENTIRE unit:
 * its private step/run/with/fetch-depth/shell-word/block-header helpers
 * and the complete every-job base-comparison test, old and new fixtures
 * together. `test/ci-workflow.test.js` keeps the workflow's general
 * assertions and its own separate, unrelated helpers; neither file
 * duplicates the scanner logic here.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW = path.join(__dirname, '..', '.github', 'workflows', 'test.yml');

describe('CI workflow (.github/workflows/test.yml) -- #3593 base-depth scanner', () => {
  /**
   * Read the workflow file once per assertion set.
   * @returns {string}
   */
  function workflowSource() {
    return fs.readFileSync(WORKFLOW, 'utf8');
  }

  /**
   * One job's own body (its header line through, but not including, the
   * next 2-space-indented job header), by name -- so an assertion about one
   * job cannot accidentally match a step name or string that happens to
   * live in a DIFFERENT job.
   * @param {string} src - workflowSource()
   * @param {string} name - Job key, e.g. 'test-small'
   * @returns {string}
   */
  function jobBody(src, name) {
    const jobsBlock = src.slice(src.indexOf('\njobs:'));
    const start = jobsBlock.indexOf(`\n  ${name}:`);
    assert.ok(start !== -1, `job "${name}" not found`);
    const rest = jobsBlock.slice(start + 1);
    const next = rest.slice(1).search(/^  \w[\w-]*:$/m);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /**
   * One step of a job body: the text from its own `- ` list-item marker up
   * to (not including) the next one -- ANY step marker, regardless of
   * which key follows it, so an "unnamed" step whose own first (and only)
   * key is `run:` (e.g. `- run: ...`, with no `uses:`/`name:`/`id:` at
   * all) is still recognized as its own step rather than merging into the
   * PRECEDING one (#3593). Comment handling lives entirely inside
   * `hasRealBaseFlag`'s own `buildExecutableView` now, not as a pre-pass
   * here, since a blind "delete any line starting with #" pre-pass could
   * delete a line that is really inside an open multi-line quote from an
   * earlier line -- `stepsOf` itself never depended on that pre-pass for
   * correctness, since no comment line can ever match this split pattern.
   * @param {string} body - A job body
   * @returns {string[]}
   */
  function stepsOf(body) {
    return body
      .split(/(?=^ {6}- )/m)
      .filter((s) => s.trim() !== '');
  }

  /**
   * Whether `step` is an `actions/checkout` step -- recognized whether
   * `uses:` is the step's own first key (`      - uses: ...`, 6-space
   * marker) or sits at the step's own direct-child level, nested under a
   * `name:`/`id:` that came first (`        uses: ...`, exactly 8 spaces,
   * #3593). Uses the same `directStepKeyLineIndices` ownership model as
   * `run:`/`with:`/`fetch-depth:`: anchored to those two EXACT
   * indentations, never an unbounded `/^\s*uses:/` -- a `uses:` key
   * nested deeper still (e.g. inside an `env:`/`with:` mapping, where a
   * value happens to be named `uses` too) sits at 10+ spaces and must
   * never match -- and fails closed (throws) on more than one direct
   * `uses:` key, same as the sibling helpers.
   *
   * Once the one direct-key line is found, its value is parsed with a
   * SINGLE fully-anchored match over that one line alone (never an
   * unanchored scan, never anything that could span into a different
   * line): an ordinary unquoted scalar, a double-quoted scalar, or a
   * single-quoted scalar (#3593) -- a real `uses:` reference legally
   * takes any of the three -- optionally followed by whitespace and a
   * legal trailing comment, with nothing else permitted before the end
   * of the line. An unterminated quote, trailing non-comment junk after
   * a quoted value, or any other malformed syntax matches nothing and is
   * correctly NOT recognized as a checkout (fails closed: it is never
   * credited as advancing `effectiveDepth`, the same safe direction as
   * not being a checkout at all). The resolved value is then compared
   * for an EXACT, nonempty `actions/checkout@<ref>` form -- a quoted
   * reference to some other action, or an empty ref, is correctly not a
   * checkout either.
   * @param {string} step
   * @returns {boolean}
   */
  function isCheckoutStep(step) {
    const candidates = directStepKeyLineIndices(step, 'uses');
    assert.ok(candidates.length <= 1, `step has ${candidates.length} direct uses: keys -- ambiguous`);
    if (candidates.length === 0) return false;
    const line = step.split('\n')[candidates[0]];
    const m = line.match(/^\s*(?:- )?uses:\s*(?:"([^"]*)"|'([^']*)'|((?!["'])\S+))\s*(?:#.*)?$/);
    if (!m) return false;
    const resolved = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]);
    return /^actions\/checkout@\S+$/.test(resolved);
  }

  /**
   * Every line index in `step` whose own key, at the exact step-key
   * level, is `key:` -- either the step's first line (6-space `- key:`
   * marker) or its direct-child level (exactly 8 spaces, `key:`), never
   * a deeper-nested occurrence of the same key name inside some OTHER
   * mapping (`env:`, `with:`) (#3593). Collecting every match rather
   * than the first lets a caller fail closed on genuine ambiguity
   * (duplicate direct keys -- invalid YAML in practice, but this
   * hand-rolled scanner refuses to silently guess rather than parse it).
   * @param {string} step
   * @param {string} key - A literal key name (`uses`, `with`, `run`)
   * @returns {number[]}
   */
  function directStepKeyLineIndices(step, key) {
    const lines = step.split('\n');
    const indices = [];
    lines.forEach((l, i) => {
      if (new RegExp(`^ {6}- ${key}:`).test(l) || new RegExp(`^ {8}${key}:`).test(l)) indices.push(i);
    });
    return indices;
  }

  /**
   * The step's own `with:` mapping, isolated by indentation so a
   * `fetch-depth`-shaped mention anywhere else in the step (its `name:`,
   * an `env:` value, stray text) can never be read as the real key
   * (#3593). Collects every non-blank line strictly more indented than
   * the `with:` line itself, stopping at the first line back at or
   * above that indentation. Throws if more than one direct `with:` key
   * exists (ambiguous); returns null if none does.
   * @param {string} step
   * @returns {{indent: number, text: string}|null}
   */
  function withBlockOf(step) {
    const lines = step.split('\n');
    const candidates = directStepKeyLineIndices(step, 'with');
    assert.ok(candidates.length <= 1, `step has ${candidates.length} direct with: keys -- ambiguous`);
    if (candidates.length === 0) return null;
    const idx = candidates[0];
    const withIndent = lines[idx].match(/^(\s*)/)[1].length;
    const body = [];
    for (let i = idx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= withIndent) break;
      body.push(line);
    }
    return { indent: withIndent, text: body.join('\n') };
  }

  /**
   * A checkout step's effective `fetch-depth`: the number from its own
   * isolated `with:` mapping's `fetch-depth` key, or `1` -- GitHub's own
   * real default -- when that exact key is genuinely absent from that
   * mapping. Matched at EXACTLY `with:`'s own direct-child indentation
   * (`withIndent + 2`, this file's established 2-space YAML step), a
   * fixed, deterministic offset rather than inferred from whichever line
   * happens to come first in the collected body -- so a `fetch-depth:`
   * mentioned inside a deeper-nested sub-mapping, or inside a
   * block-scalar value's own text content (`note: |` followed by a line
   * that just happens to read "fetch-depth: 0 would fix this"), is never
   * read as the real key (#3593). Throws if more than one direct
   * `fetch-depth` key exists at that exact indentation (ambiguous).
   * @param {string} checkoutStep
   * @returns {number}
   */
  function fetchDepthOf(checkoutStep) {
    const withBlock = withBlockOf(checkoutStep);
    if (withBlock === null) return 1;
    const directChildIndent = withBlock.indent + 2;
    const matches = withBlock.text.match(new RegExp(`^ {${directChildIndent}}fetch-depth:\\s*(\\d+)\\s*$`, 'gm')) || [];
    assert.ok(matches.length <= 1, `with: mapping has ${matches.length} direct fetch-depth keys -- ambiguous`);
    if (matches.length === 0) return 1;
    return Number(matches[0].match(/fetch-depth:\s*(\d+)/)[1]);
  }

  /**
   * Parse a YAML block-scalar header (the part of `run: <header>` after
   * the key, once it is known to start with `|` or `>` -- the only way it
   * can under real YAML, since those are reserved indicators) (#3593).
   * Accepts the full legal header grammar: an optional explicit
   * indentation indicator (`1`-`9`) and an optional chomping indicator
   * (`+`/`-`), in EITHER legal order (`|2-` and `|-2` are both valid),
   * plus an optional trailing header comment. A header that does not
   * match this grammar at all (a `0` indentation indicator, a duplicate
   * indicator, trailing junk) throws -- never silently falls through to
   * being read as literal inline command text.
   *
   * Folded style (`>`) is a SEPARATE, deliberate refusal, not covered by
   * the malformed-header case above: real YAML folding turns an ordinary
   * physical newline into a literal space in the resolved value, so a
   * shell `#` comment opened on one folded line genuinely continues
   * across what looks like a line break here, all the way to a real
   * retained newline -- comment/escape state cannot simply clear at
   * every `\n` the way it correctly does for literal style, where a
   * physical newline IS a real line break. Supporting that correctly
   * needs real YAML fold-point rules (plain lines fold to a space; a
   * blank line or a more-indented line stays a real newline), which the
   * current workflow file has no need for (verified: it has no folded
   * `run:` block at all today) -- so a valid folded header fails closed
   * with its own distinct message instead of being extracted with
   * (wrong) literal semantics.
   * @param {string} inline - trimmed text after `run:`, starting with `|` or `>`
   * @returns {{explicitIndent: number|null}}
   */
  function parseBlockHeader(inline) {
    const headerMatch = inline.match(/^([|>])((?:[1-9][+-]?|[+-]?[1-9]?))(?:\s+#.*)?$/);
    assert.ok(headerMatch, `malformed block scalar header: ${JSON.stringify(inline)}`);
    assert.ok(headerMatch[1] === '|',
      `unsupported folded (>) run block -- only literal (|) block scalars are supported: ${JSON.stringify(inline)}`);
    const digitMatch = headerMatch[2].match(/[1-9]/);
    return { explicitIndent: digitMatch ? Number(digitMatch[0]) : null };
  }

  /**
   * Collect a block scalar's body lines, strip their indentation, and
   * join them back into one string (#3593). When `explicitIndent` is
   * given (the header's own `1`-`9` digit), the strip amount is the
   * fixed `runIndent + explicitIndent`, matching real YAML's explicit-
   * indentation rule exactly -- never inferred. Otherwise (no digit),
   * the strip amount is auto-detected from the FIRST collected line,
   * matching real YAML's own auto-detect rule. Either way, only that one
   * fixed amount is stripped from every line, so content indented
   * further still (an `if`/`fi` body nested inside the block) keeps its
   * own relative nesting intact.
   * @param {string[]} lines
   * @param {number} idx - index of the `run:` header line
   * @param {number} runIndent
   * @param {number|null} explicitIndent
   * @returns {string}
   */
  function extractBlockBody(lines, idx, runIndent, explicitIndent) {
    const body = [];
    let blockIndent = explicitIndent !== null ? runIndent + explicitIndent : null;
    for (let i = idx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= runIndent) break;
      if (blockIndent === null) blockIndent = indent;
      body.push(line.slice(blockIndent));
    }
    return body.join('\n');
  }

  /**
   * The step's own `run:` content, isolated the same way `withBlockOf`
   * isolates `with:` -- either the rest of a single-line `run: <command>`,
   * or a block scalar's body -- so a `--base` (or anything else)
   * mentioned in the step's `name:`/`env:`/elsewhere can never be read as
   * part of what actually runs. Recognizes `run:` whether it sits at the
   * step's direct-child level (nested under a `name:`/`id:` that came
   * first) or as the step's OWN first key right after its `- ` marker (an
   * "unnamed" step) -- but never a `run:` key nested deeper still, inside
   * some OTHER mapping like `env:` (#3593). Throws if more than one
   * direct `run:` key exists (ambiguous), or if the header looks like a
   * block scalar but is malformed or folded (see `parseBlockHeader`).
   * @param {string} step
   * @returns {string|null} null if the step has no direct `run:` key at all
   */
  function runBlockOf(step) {
    const lines = step.split('\n');
    const candidates = directStepKeyLineIndices(step, 'run');
    assert.ok(candidates.length <= 1, `step has ${candidates.length} direct run: keys -- ambiguous`);
    if (candidates.length === 0) return null;
    const idx = candidates[0];
    const runLine = lines[idx];
    const inline = runLine.match(/^\s*-?\s*run:\s*(.*)$/)[1].trim();
    const runIndent = runLine.match(/^(\s*)/)[1].length;
    if (inline === '') return extractBlockBody(lines, idx, runIndent, null);
    if (/^[|>]/.test(inline)) {
      const { explicitIndent } = parseBlockHeader(inline);
      return extractBlockBody(lines, idx, runIndent, explicitIndent);
    }
    return inline;
  }

  /** Shell control separators after which an unquoted `#` also starts a comment (#3593). */
  const SHELL_SEPARATOR_CHARS = new Set([';', '|', '&', '(', ')']);

  /**
   * Build an "executable view" of the WHOLE (possibly multi-line) `run:`
   * content in ONE continuous pass: quote and escape state persist ACROSS
   * physical newlines, never reset per line (#3593). Every character
   * inside a quoted span becomes a placeholder (`x`, never whitespace, so
   * a real `--base ""` still reads as the flag followed by a
   * non-whitespace argument after blanking); quote DELIMITERS and every
   * character outside any quoted span are preserved verbatim; a
   * backslash-escape outside single quotes is honored the same way
   * throughout, so an escaped quote never toggles quote state and can
   * never mismatch with an unrelated LATER delimiter the way a plain
   * `/"[^"]*"|'[^']*'/` regex can.
   *
   * Two real bash behaviors this models explicitly, not merely
   * approximates: (1) an unescaped backslash immediately followed by a
   * newline, whenever outside single quotes (including inside double
   * quotes, where this is one of the few escapes that still applies),
   * is a LINE CONTINUATION -- both characters are removed entirely,
   * joining the current word with whatever follows on the next physical
   * line, so `--ba\` + newline + `se "$X"` is read as the single active
   * token `--base "$X"`, never two fragments split by a newline. (2)
   * whether an unquoted, unescaped `#` starts a comment is decided from
   * explicit LEXICAL word-start state (`atTokenStart`, true initially
   * and after a real separator or newline, explicitly cleared the
   * instant any character is consumed as an escape or a quote toggle),
   * never from re-inspecting the raw previous character's literal
   * value -- so an escaped whitespace character (`foo\ #notcomment`, a
   * literal space WITHIN one word, not a separator) correctly keeps the
   * following `#` mid-word rather than starting a comment, and a LATER
   * real command past a control separator on the same line (`; node ...
   * --base ...`) stays visible rather than being swallowed by a
   * wrongly-triggered comment.
   *
   * A real comment (an unquoted, unescaped `#` genuinely at a token
   * boundary: line start, after whitespace, or after a control
   * separator `; | & ( )`) is skipped only to the END OF ITS OWN LINE,
   * matching real shell semantics, and reaching a newline always clears
   * both the in-comment state and any pending escape -- `inSingle`/
   * `inDouble` themselves are never touched by reaching a newline, since
   * a quoted span genuinely spans the line break, and a `#`-led line
   * fully inside an open multi-line quote is quoted CONTENT, never a
   * comment, so a later real closer plus a new command can still expose
   * an active `--base` after it.
   * @param {string} runContent
   * @returns {string}
   */
  function buildExecutableView(runContent) {
    let inSingle = false;
    let inDouble = false;
    let escapeNext = false;
    let inComment = false;
    let atTokenStart = true;
    let out = '';
    for (let i = 0; i < runContent.length; i++) {
      const ch = runContent[i];

      // Bash line continuation: remove an unescaped backslash-newline
      // pair outright, whenever outside single quotes (including inside
      // double quotes), joining the current word with what follows.
      if (ch === '\\' && !inSingle && !escapeNext && runContent[i + 1] === '\n') {
        i += 1;
        continue;
      }

      if (ch === '\n') {
        inComment = false;
        escapeNext = false;
        atTokenStart = true;
        out += '\n';
        continue;
      }
      if (inComment) continue;
      if (escapeNext) {
        escapeNext = false;
        atTokenStart = false;
        out += (inSingle || inDouble) ? 'x' : ch;
        continue;
      }
      if (ch === '\\' && !inSingle) {
        escapeNext = true;
        atTokenStart = false;
        out += inDouble ? 'x' : ch;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        atTokenStart = false;
        out += ch;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        atTokenStart = false;
        out += ch;
        continue;
      }
      if (ch === '#' && !inSingle && !inDouble && atTokenStart) {
        inComment = true;
        continue;
      }
      atTokenStart = !inSingle && !inDouble && (/\s/.test(ch) || SHELL_SEPARATOR_CHARS.has(ch));
      out += (inSingle || inDouble) ? 'x' : ch;
    }
    return out;
  }

  /**
   * Split `runContent` into shell WORDS with quotes removed and escapes
   * resolved, exactly the way a real shell would resolve each argv word,
   * rather than merely blanking quoted text and substring-matching
   * (#3593). Shares `buildExecutableView`'s own quote/escape/comment/
   * line-continuation state machine (single-quote content taken
   * literally; double-quote content with escapes resolved; comments only
   * at a real unquoted token boundary; a real backslash-newline removed
   * outright), but a quote delimiter (`'`/`"`) now TOGGLES quote state
   * and contributes no character WITHOUT ending the word -- so adjacent
   * quoted/unquoted segments concatenate into one resolved word exactly
   * as bash does (`--"base"`, `'--ba'se` both resolve to the single word
   * `--base`). A real unquoted/unescaped separator (whitespace, or a
   * control separator `; | & ( )`) or a newline ends the current word.
   * `buildExecutableView` itself is unchanged and still used only by its
   * own direct fixtures -- this is a separate pass, since blanking
   * quoted content would destroy the very value this needs to compare.
   * @param {string} runContent
   * @returns {string[]}
   */
  function resolvedWordsOf(runContent) {
    let inSingle = false;
    let inDouble = false;
    let escapeNext = false;
    let inComment = false;
    let atTokenStart = true;
    let currentWord = null;
    const words = [];
    const endWord = () => {
      if (currentWord !== null) {
        words.push(currentWord);
        currentWord = null;
      }
    };
    for (let i = 0; i < runContent.length; i++) {
      const ch = runContent[i];
      if (ch === '\\' && !inSingle && !escapeNext && runContent[i + 1] === '\n') {
        i += 1;
        continue;
      }
      if (ch === '\n') {
        inComment = false;
        escapeNext = false;
        atTokenStart = true;
        endWord();
        continue;
      }
      if (inComment) continue;
      if (escapeNext) {
        escapeNext = false;
        atTokenStart = false;
        currentWord = (currentWord === null ? '' : currentWord) + ch;
        continue;
      }
      if (ch === '\\' && !inSingle) {
        escapeNext = true;
        atTokenStart = false;
        if (currentWord === null) currentWord = '';
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        atTokenStart = false;
        if (currentWord === null) currentWord = '';
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        atTokenStart = false;
        if (currentWord === null) currentWord = '';
        continue;
      }
      if (ch === '#' && !inSingle && !inDouble && atTokenStart) {
        inComment = true;
        continue;
      }
      const isSeparator = !inSingle && !inDouble && (/\s/.test(ch) || SHELL_SEPARATOR_CHARS.has(ch));
      if (isSeparator) {
        endWord();
        atTokenStart = true;
        continue;
      }
      atTokenStart = false;
      currentWord = (currentWord === null ? '' : currentWord) + ch;
    }
    endWord();
    return words;
  }

  /**
   * Whether `step` actually RUNS a comparison against an unquoted `--base`
   * option -- never a bare `BASE_SHA` mention (an env reference or a
   * comment is not proof anything compares against it, #3593) and never
   * `--base` sitting inside a larger resolved word (`--base-extra`, or a
   * whole quoted phrase like `"prefix --base suffix"`, which resolves to
   * one word with its internal space intact), and never a mention in the
   * step's `name:`/`env:`/elsewhere that isn't actually run. Matches a
   * resolved shell word EXACTLY equal to `--base` -- deliberately
   * conservative even for a command like `echo`/`printf` that would not
   * itself treat it as a flag, since missing a real one is worse than a
   * rare false positive on a command that merely echoes it.
   * @param {string} step
   * @returns {boolean}
   */
  function hasRealBaseFlag(step) {
    const runContent = runBlockOf(step);
    if (runContent === null) return false;
    return resolvedWordsOf(runContent).includes('--base');
  }

  /**
   * Walk `body`'s steps in order and assert that every step which actually
   * runs a `--base` comparison is bound to the MOST RECENT preceding
   * checkout step's own effective `fetch-depth` being exactly `0` -- not
   * merely that some checkout somewhere in the job has it.
   * @param {string} body - A job body, full-line comments NOT yet stripped
   * @param {string} label - Named in the failure message
   * @returns {void}
   */
  function assertBaseComparisonsAreUnshallowed(body, label) {
    // No blind job-body-level comment stripping here (#3593): that would
    // delete a line starting with `#` even when it is really inside an
    // open multi-line quote carried from an earlier line. Comment
    // handling lives entirely inside hasRealBaseFlag's own
    // buildExecutableView now; stepsOf/withBlockOf/fetchDepthOf never
    // depended on a comment pre-pass for correctness in the first place
    // (no comment line can match stepsOf's own split pattern, and
    // fetchDepthOf's regex is anchored to an exact "fetch-depth: N" line
    // a comment-prefixed line can never match).
    let effectiveDepth = null;
    for (const step of stepsOf(body)) {
      if (isCheckoutStep(step)) effectiveDepth = fetchDepthOf(step);
      if (hasRealBaseFlag(step)) {
        assert.equal(effectiveDepth, 0,
          `${label}: a --base comparison runs with an effective checkout depth of ${effectiveDepth}, not 0`);
      }
    }
  }

  it('a control separator (;) starts a token boundary for #', () => {
    assert.equal(buildExecutableView('true;# comment --base'), 'true;',
      'a control separator (;) also starts a token, so # right after it is a comment');
  });

  it('the same holds for other control separators (| & ( ))', () => {
    assert.equal(buildExecutableView('foo|# comment --base'), 'foo|',
      'the same holds for | (and, by the same rule, & ( ))');
  });

  it('an escaped # is literal text, never a comment start', () => {
    assert.equal(buildExecutableView('echo foo\\#bar'), 'echo foo\\#bar',
      'an escaped # is literal text, never a comment start');
  });

  it('# embedded mid-word is neither a comment nor a token boundary', () => {
    assert.equal(buildExecutableView('echo foo#bar'), 'echo foo#bar',
      '# embedded mid-word is neither a comment nor a token boundary');
  });

  it('a quoted # is literal text, never a comment, and its content is blanked', () => {
    assert.equal(buildExecutableView("echo '# --base x'"), "echo 'xxxxxxxxxx'",
      'a quoted # is literal text, never a comment -- and its quoted CONTENT (including the --base it contains) is correctly blanked, same as any other quoted span');
  });

  it('a genuine inline comment is stripped', () => {
    assert.equal(buildExecutableView('echo start # trailing'), 'echo start ',
      'a genuine inline comment, preceded by whitespace, is stripped');
  });

  it('case A: an escaped inner quote does not close the span early', () => {
    assert.equal(
      buildExecutableView(String.raw`echo "a\"b" --base "$BASE_SHA"`),
      'echo "xxxx" --base "xxxxxxxxx"',
      'A: an escaped inner quote never closes the span early, so the DISTINCT real closing quote is found correctly and the real flag after it stays visible');
  });

  it('case B: an escaped apostrophe outside quoting does not toggle single-quote state', () => {
    assert.equal(
      buildExecutableView(String.raw`echo it\'s fine --base 'y'`),
      "echo it\\'s fine --base 'x'",
      'B: an escaped apostrophe outside any quoting never toggles single-quote state, so the real flag stays visible and only the later real argument is blanked');
  });

  it('case C: --base entirely inside one continuous quoted span is blanked', () => {
    assert.equal(
      buildExecutableView(String.raw`echo "a\"--base x"`),
      'echo "xxxxxxxxxxx"',
      'C: --base living entirely inside one continuous quoted span (which also contains an escaped quote) is correctly blanked throughout, with no early close');
  });

  it('case D: the ordinary already-working case is unaffected', () => {
    assert.equal(
      buildExecutableView(String.raw`node script.js --base "$BASE_SHA"`),
      'node script.js --base "xxxxxxxxx"',
      'D: the ordinary already-working case is unaffected');
  });

  it('case H: a real bash line continuation joins a word split across physical lines', () => {
    assert.equal(
      buildExecutableView('node x.js --ba\\\nse "$BASE_SHA"'),
      'node x.js --base "xxxxxxxxx"',
      'H: a real bash line continuation joins a word split across physical lines -- --ba\\<newline>se is the single active token --base, not two fragments either side of a newline');
  });

  it('case I: an escaped whitespace character keeps a later # mid-word', () => {
    assert.equal(
      buildExecutableView('echo foo\\ #notcomment ; node x.js --base "$BASE_SHA"'),
      'echo foo\\ #notcomment ; node x.js --base "xxxxxxxxx"',
      'I: an escaped whitespace character keeps the following # mid-word (never a comment start), so a later real command past a ; separator on the same line stays visible');
  });

  it('case E: a #-led line fully inside an open multi-line quote is quoted content, never a comment', () => {
    // #3593: quote/escape state now carries across a physical newline
    // within a multi-line run: | block.
    assert.equal(
      buildExecutableView('echo "line one\n# not a comment, inside the quote\nstill quoted"\nnode x.js --base "$BASE_SHA"'),
      'echo "xxxxxxxx\nxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nxxxxxxxxxxxx"\nnode x.js --base "xxxxxxxxx"',
      'E: a #-led line fully inside an open multi-line quote is quoted content, never a comment; the real closer two lines later correctly exposes the later active flag');
  });

  it('case F: --base entirely inside a still-open multi-line quote is not a real comparison', () => {
    assert.equal(
      buildExecutableView('echo "line one\n--base should not count here\nstill quoted"'),
      'echo "xxxxxxxx\nxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nxxxxxxxxxxxx"',
      'F: --base living entirely inside the still-open multi-line quote (no later real closer before it) stays blanked throughout');
  });

  it('case G: a trailing unquoted backslash-newline removes the line continuation', () => {
    assert.equal(
      buildExecutableView('echo hi \\\n"literal" --base "$BASE_SHA"'),
      'echo hi "xxxxxxx" --base "xxxxxxxxx"',
      'G: a trailing unquoted backslash-newline is a real bash line continuation -- removed entirely, joining the two lines, so the real quote-open right after it and the active flag that follows are both read correctly on one continuous line');
  });

  it('comment-only mention is not a real comparison', () => {
    // Adversarial fixtures next, each a small literal job body, proving the
    // walker itself before trusting it against the real file below.
    assertBaseComparisonsAreUnshallowed(`
  fake-comment-only:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: nothing real runs
        # mentions --base and fetch-depth: 0 but is only a comment
        run: echo hi
`, 'comment-only mention');
  });

  it('a fully-quoted "--base" word, shallow checkout, must throw', () => {
    // #3593: a resolved shell word exactly equal to --base counts even
    // when it is fully quoted and even for a command (echo) that would
    // not itself treat it as a flag -- deliberately conservative, since
    // missing a real --base this way is worse than a rare false
    // positive. Proven as a pair so the fail-closed direction (depth 1
    // throws) and the safe direction (depth 0 does not) are each shown
    // independently, not inferred from one shared outcome.
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-base-word-shallow:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a fully-quoted --base still resolves to the exact word --base
        env:
          BASE_SHA: x
        run: node script.js "--base" "$BASE_SHA"
`, 'quoted --base word, shallow'), /effective checkout depth of 1/,
      'a fully-quoted "--base" resolves to the exact word --base and must still be bound to fetch-depth: 0, same as the unquoted form');
  });

  it('the same fully-quoted "--base" word, unshallowed checkout, must not throw', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-base-word-unshallowed:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: a fully-quoted --base still resolves to the exact word --base
        env:
          BASE_SHA: x
        run: node script.js "--base" "$BASE_SHA"
`, 'quoted --base word, unshallowed'), 'the same fully-quoted --base must not throw once the preceding checkout is correctly unshallowed');
  });

  it('concatenated quote segments resolve to one word', () => {
    // #3593: adjacent quoted/unquoted segments concatenate into ONE
    // resolved word exactly as bash does -- --"base" and '--ba'se must
    // both resolve to the single word --base, never be missed because
    // the literal text contains quote delimiters in the middle.
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-concatenated-quote-segments:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: quote segments concatenate into one word
        env:
          BASE_SHA: x
        run: node x.js --"base" "$BASE_SHA"
`, 'concatenated quote segments'), /effective checkout depth of 1/,
      '--"base" must resolve to the single word --base, concatenating the unquoted prefix with the quoted remainder');
  });

  it('--base-extra suffix is one word, not the flag', () => {
    // #3593: --base as a PREFIX of a larger resolved word (no separator
    // after it) must never count -- exact-word matching only.
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-base-extra-suffix:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: --base-extra is one word, not the flag
        run: node x.js --base-extra y
`, '--base-extra suffix'), '--base-extra is a single resolved word, not an exact match for --base, and must not trigger even at a shallow depth');
  });

  it('--base inside a larger quoted phrase is only a substring', () => {
    // #3593: a whole quoted phrase containing the substring --base
    // resolves to ONE word with its internal space intact (the space is
    // inside the quote, so it is not a separator) -- must never count.
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-base-inside-quoted-phrase:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: --base is only a substring of one larger quoted word
        run: echo "prefix --base suffix"
`, '--base inside a quoted phrase'), 'a whole quoted phrase resolves to one word with --base only as a substring, never an exact match');
  });

  it('bare BASE_SHA reference is not proof anything compares against it', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-bare-reference:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: only echoes the value, never passes --base
        env:
          BASE_SHA: x
        run: echo "$BASE_SHA"
`, 'bare BASE_SHA reference'), 'referencing BASE_SHA is not proof anything compares against it');
  });

  it('stray fetch-depth text outside the with: mapping does not satisfy the check', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-stray-depth-text:
    steps:
      - uses: actions/checkout@abc
        with:
          persist-credentials: false
        env:
          NOTE: "fetch-depth: 0 would fix this, but is not actually set above"
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'stray fetch-depth text'), /effective checkout depth of 1/,
      'a NON-COMMENT fetch-depth mention outside the checkout\'s own with: mapping must not satisfy the check');
  });

  it('the most recent checkout governs, not any checkout anywhere in the job', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-shallow-wins:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'later shallow checkout wins'), /effective checkout depth of 1/,
      'the MOST RECENT checkout governs, not any checkout anywhere in the job');
  });

  it('a true depth-0 predecessor must pass', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-correct:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'depth-0 immediately precedes'), 'a true depth-0 predecessor must pass');
  });

  it('each comparison binds to its own preceding checkout', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-multiple:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: first comparison, correctly unshallowed
        env:
          BASE_SHA: x
        run: node a.js --base "$BASE_SHA"
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: second comparison, now shallow again
        env:
          BASE_SHA: x
        run: node b.js --base "$BASE_SHA"
`, 'second comparison regresses'), /effective checkout depth of 1/,
      'each comparison binds to its OWN preceding checkout, not the first one seen in the job');
  });

  it('a single-line inline comment is not a real comparison', () => {
    // #3593: an inline shell comment -- one that follows real content on
    // the same line, rather than being the line's own first character --
    // must be stripped by hasRealBaseFlag itself.
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-inline-comment:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a fake comparison living only in an inline comment
        run: echo hi # node script.js --base ""
`, 'single-line inline comment'), 'a --base inside an inline comment is not a real comparison');
  });

  it('an inline comment inside a run: | block is stripped, real content before it survives', () => {
    // The block form specifically: a line with REAL content before its
    // own inline `#`, inside a multi-line run: | block, must have only
    // the trailing comment removed -- the real content before it on the
    // same line must survive.
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-inline-comment-in-block:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a multi-line run with a genuinely inline comment
        run: |
          echo start
          echo mid # node script.js --base ""
          echo end
`, 'inline comment inside a run: | block'), 'a --base inside a block-form inline comment is not a real comparison');
  });

  it('a quoted # is literal text and never a real flag either way (pipeline)', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-hash:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: echoes a literal string containing a hash, never a comment
        run: echo '# --base x'
`, 'quoted #'), 'a # inside a quoted string is literal text, never a comment, and never a real flag either way');
  });

  it('a real --base before a trailing comment is not stripped along with it', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-real-before-trailing-comment:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a real comparison followed by an explanatory comment
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA" # explanation
`, 'real --base before a trailing comment'), /effective checkout depth of 1/,
      'stripping the trailing comment must not also strip the real flag that precedes it');
  });

  it('case A (pipeline): an escaped inner quote must not hide the real flag that follows', () => {
    // #3593: the pipeline-level A-D cases, same shell text as the direct
    // buildExecutableView fixtures above, now through the full
    // assertBaseComparisonsAreUnshallowed walker.
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-a-double-quote-escape:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case A -- escaped inner quote, then a DISTINCT real closer, before the flag
        env:
          BASE_SHA: x
        run: echo "a\\"b" --base "$BASE_SHA"
`, 'case A'), /effective checkout depth of 1/,
      'an escaped inner quote must not close the span early, hiding the real flag that follows');
  });

  it('case B (pipeline): an escaped apostrophe must not hide the real flag', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-b-single-quote-escape:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case B -- escaped apostrophe outside quoting, a real flag, a real later argument
        env:
          BASE_SHA: x
        run: echo it\\'s fine --base 'y'
`, 'case B'), /effective checkout depth of 1/,
      'an escaped apostrophe outside any quoting must not toggle single-quote state and must not hide the real flag');
  });

  it('case C (pipeline): --base entirely inside one quoted span is not a real comparison', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-c-quoted-only:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case C -- --base living entirely inside one continuous quoted span
        run: echo "a\\"--base x"
`, 'case C'), '--base entirely inside one quoted span, even one containing an escaped quote, is not a real comparison');
  });

  it('case D (pipeline): the ordinary unquoted-flag case must remain unaffected', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-d-ordinary:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case D -- the ordinary, already-working case
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'case D'), /effective checkout depth of 1/,
      'the ordinary unquoted-flag-with-quoted-argument case must remain unaffected');
  });

  it('case E (pipeline): the embedded #-led line stays quoted content', () => {
    // #3593 (pipeline level): quote state carried across physical
    // newlines in a real run: | block.
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-e-multiline-quote-with-comment-line:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case E -- a #-led line fully inside an open multi-line quote
        env:
          BASE_SHA: x
        run: |
          echo "line one
          # not a comment, inside the quote
          still quoted"
          node x.js --base "$BASE_SHA"
`, 'case E'), /effective checkout depth of 1/,
      'the embedded #-led line must stay quoted content, so the real closer and the later active flag are both correctly seen');
  });

  it('case F (pipeline): --base entirely inside an open multi-line quote is not a real comparison', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-f-multiline-quoted-only:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case F -- --base entirely inside a still-open multi-line quote
        run: |
          echo "line one
          --base should not count here
          still quoted"
`, 'case F'), '--base entirely inside an open multi-line quote, with no later real closer before it, is not a real comparison');
  });

  it('case G (pipeline): the real quote-open and active flag after a backslash-newline are read correctly', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-g-backslash-newline:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case G -- a trailing unquoted backslash must not escape across the line break
        env:
          BASE_SHA: x
        run: |
          echo hi \\
          "literal" --base "$BASE_SHA"
`, 'case G'), /effective checkout depth of 1/,
      'the real quote-open and the active flag right after a trailing backslash-newline must both be read correctly, not swallowed by a leaked escape');
  });

  it('an unnamed run: step is recognized as its own step, not merged into the preceding one', () => {
    // #3593 (pipeline level and direct structural proof): an "unnamed"
    // step whose own first (and only) key is `run:` must be recognized as
    // its own step, not merged into the preceding named one.
    const namedThenUnnamedBody = `
  fake-named-then-unnamed:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: harmless named run
        run: echo hi
      - run: node x.js --base "$BASE_SHA"
`;
    const namedThenUnnamedSteps = stepsOf(namedThenUnnamedBody);
    assert.equal(namedThenUnnamedSteps.length, 4,
      'the job preamble, the checkout, the named step, and the unnamed step must each be their own element');
    assert.equal(hasRealBaseFlag(namedThenUnnamedSteps[3]), true,
      'the LAST element -- the unnamed step specifically -- must be the one that owns the active comparison, proving it was not merged into the named step before it');
    assert.throws(() => assertBaseComparisonsAreUnshallowed(namedThenUnnamedBody, 'named then unnamed'), /effective checkout depth of 1/,
      'the overall walk must still throw: the unnamed step\'s own real comparison is bound to the shallow checkout that precedes it');
  });

  it('an unnamed step whose --base is entirely quoted must not trigger', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-unnamed-quoted-only:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - run: echo "--base x"
`, 'unnamed quoted-only'), 'an unnamed step whose --base is entirely quoted must not trigger, even though it is correctly recognized as its own step');
  });

  it('a name:-first checkout step is still recognized', () => {
    // #3593: isCheckoutStep must recognize a name:-first checkout step
    // (uses: nested at the step's own 8-space child level),
    // and must NOT recognize a `uses:` key nested deeper still (e.g.
    // inside env:), even when its value happens to look like a real
    // checkout action reference.
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-name-first-checkout:
    steps:
      - name: Checkout
        uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'name-first checkout'), 'a name:-first checkout step must still be recognized, and its own fetch-depth: 0 correctly read');
  });

  it('a uses: key nested inside env: is never read as a real checkout', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-deeper-nested-uses-is-not-checkout:
    steps:
      - name: not a checkout at all
        env:
          uses: "actions/checkout@fake"
        run: echo hi
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'deeper-nested env.uses is not a checkout'), /effective checkout depth of null/,
      'a uses: key nested inside env: (10 spaces, not the step\'s own 6/8-space key level) must never be read as a real checkout -- effectiveDepth stays null, so the later comparison correctly cannot find any preceding checkout at all');
  });

  it('the first comparison alone, correctly preceded by depth 0, must not throw', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-depth-zero-alone:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: named harmless
        run: echo hi
      - run: node x.js --base "$BASE_SHA"
`, 'depth zero alone'), 'the first comparison alone, correctly preceded by depth 0, must not throw -- proven independently of the second, bad comparison below');
  });

  it('effectiveDepth tracking carries correctly across a mix of named and unnamed steps', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-depth-across-mixed-steps:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: named harmless
        run: echo hi
      - run: node x.js --base "$BASE_SHA"
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - run: node y.js --base "$BASE_SHA"
`, 'depth across mixed steps'), /effective checkout depth of 1/,
      'effectiveDepth tracking must still correctly carry across a mix of named and unnamed steps: appending a second, shallow checkout and comparison to the already-proven-safe sequence above must throw on that second one specifically');
  });

  it('case H (pipeline): a word split by a real line continuation reads as one active flag', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-h-backslash-newline-join:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case H -- a word split by a real line continuation must still read as one active flag
        env:
          BASE_SHA: x
        run: |
          node x.js --ba\\
          se "$BASE_SHA"
`, 'case H'), /effective checkout depth of 1/,
      'a word split across a real bash line continuation (--ba\\<newline>se) must still be read as the single active token --base, not two harmless fragments either side of a newline');
  });

  it('case I (pipeline): an escaped space keeps a later # mid-word', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-case-i-escaped-whitespace-keeps-hash:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: case I -- an escaped space keeps a later # mid-word, so a real flag past a ; separator stays visible
        env:
          BASE_SHA: x
        run: echo foo\\ #notcomment ; node x.js --base "$BASE_SHA"
`, 'case I'), /effective checkout depth of 1/,
      'an escaped whitespace character must keep the following # mid-word rather than starting a comment, so the later real --base past the ; separator on the same line remains visible');
  });

  it('run: |2 -- explicit indentation indicator, no chomping', () => {
    // #3593: runBlockOf must recognize the full legal literal (|) block
    // header grammar -- an optional explicit indentation digit (1-9) and
    // an optional chomping indicator (+/-), in either legal order -- not
    // just a bare | or |+/-.
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-explicit-indent-2:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: run: |2 -- explicit indentation indicator, no chomping
        run: |2
          node x.js --base "$BASE_SHA"
`, 'explicit indent |2'), /effective checkout depth of 1/,
      'run: |2 must be recognized as a literal block header with explicit indentation 2, not misread as literal inline command text "|2"');
  });

  it('run: |2- -- explicit indentation plus strip chomping, nested content keeps its own relative indent', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-explicit-indent-2-strip:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: run: |2- -- explicit indentation plus strip chomping, nested content keeps its own relative indent
        run: |2-
          if true; then
            node x.js --base "$BASE_SHA"
          fi
`, 'explicit indent and chomping |2-'), /effective checkout depth of 1/,
      'run: |2- must strip only the explicit 2-space indentation, leaving the if/fi body\'s own deeper nesting intact so the real flag inside it is still found');
  });

  it('run: |-2 -- the other legal header order', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-reversed-indicator-order:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: run: |-2 -- chomping before the indentation digit, the other legal order
        run: |-2
          node x.js --base "$BASE_SHA"
`, 'reversed indicator order |-2'), 'run: |-2 (chomping before the digit) is the other legal header order and must parse the same as |2-, correctly finding depth 0 safe');
  });

  it('a legal trailing header comment does not prevent the header from being recognized', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-header-trailing-comment:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: run: |2 with a legal trailing header comment
        run: |2 # keep history
          node x.js --base "$BASE_SHA"
`, 'header trailing comment'), /effective checkout depth of 1/,
      'a legal trailing comment after the block header itself must not prevent the header from being recognized');
  });

  it('a malformed block scalar header fails closed', () => {
    // #3593: a header that LOOKS like a block scalar (starts with | or
    // >, the only way an unquoted plain scalar legally can) but does not
    // match the grammar must throw -- never silently become literal
    // inline command text.
    for (const malformed of ['|0', '|22', '|+-', '|2x']) {
      assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-malformed-header:
    steps:
      - name: malformed block header ${malformed}
        run: ${malformed}
          node x.js --base "$BASE_SHA"
`, 'malformed header'), /malformed block scalar header/,
        `run: ${malformed} is not a legal block scalar header and must fail closed, not be read as literal command text`);
    }
  });

  it('a valid folded (>) header is refused with its own distinct message', () => {
    // #3593: folded style (>) is a deliberate, disclosed refusal, not a
    // malformed-header case -- a VALID folded header must still throw,
    // with its own distinct message, rather than being extracted with
    // (wrong) literal semantics. The real workflow file has no folded
    // run: block today.
    for (const folded of ['>', '>2+', '>+2']) {
      assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-folded-unsupported:
    steps:
      - name: folded block header ${folded}
        run: ${folded}
          node x.js --base "$BASE_SHA"
`, 'folded header'), /unsupported folded/,
        `run: ${folded} is a legal folded header but must be refused with its own distinct message, since folding is not supported`);
    }
  });

  it('runBlockOf selects the step\'s own direct run:, never a nested env.run', () => {
    // #3593: runBlockOf/withBlockOf/fetchDepthOf must each be
    // bounded to the step's own direct key, never a deeper-nested
    // occurrence of the same key name inside some OTHER mapping.
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-nested-env-run:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: has a fake nested run key inside env, with no real flag in it
        env:
          run: "totally unrelated text"
        run: node x.js --base "$BASE_SHA"
`, 'nested env.run'), /effective checkout depth of 1/,
      'runBlockOf must select the step\'s own direct run: (which has the real flag), never the nested env.run text (which has none) -- the nested one must never be read as what actually runs');
  });

  it('fetchDepthOf ignores fetch-depth text inside a deeper block-scalar value', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-nested-fetch-depth-text:
    steps:
      - uses: actions/checkout@abc
        with:
          persist-credentials: false
          note: |
            fetch-depth: 0 would fix this
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'nested fetch-depth text'), /effective checkout depth of 1/,
      'fetchDepthOf must ignore a "fetch-depth: 0" mention inside a deeper block-scalar value\'s own text content, correctly defaulting to 1 -- never mistaking prose for the real direct key');
  });

  it('two direct run: keys on the same step is ambiguous and fails closed', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-duplicate-direct-run:
    steps:
      - name: duplicate run keys
        run: node x.js --base "$BASE_SHA"
        run: echo something else
`, 'duplicate direct run'), /ambiguous/,
      'two direct run: keys on the same step is malformed -- runBlockOf must fail closed (throw) rather than silently picking one');
  });

  it('two direct with: keys on the same step is ambiguous and fails closed', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-duplicate-direct-with:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
        with:
          fetch-depth: 1
`, 'duplicate direct with'), /ambiguous/,
      'two direct with: keys on the same step is malformed -- withBlockOf must fail closed (throw) rather than silently picking one');
  });

  it('two direct fetch-depth: keys is ambiguous and fails closed', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-duplicate-fetch-depth:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
          fetch-depth: 1
`, 'duplicate fetch-depth'), /ambiguous/,
      'two direct fetch-depth: keys inside one with: mapping is malformed -- fetchDepthOf must fail closed (throw) rather than silently picking one');
  });

  it('two direct uses: keys on the same step is ambiguous and fails closed', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-duplicate-direct-uses:
    steps:
      - uses: actions/checkout@abc
        uses: actions/checkout@def
        with:
          fetch-depth: 0
`, 'duplicate direct uses'), /ambiguous/,
      'two direct uses: keys on the same step is malformed -- isCheckoutStep must fail closed (throw) rather than silently picking one');
  });

  // #3593: isCheckoutStep's unquoted-only value check missed a LEGAL
  // quoted uses: reference entirely, so a real depth-0 checkout followed
  // by a real but quoted shallow checkout left effectiveDepth falsely
  // stuck at the EARLIER safe value, letting a later active comparison
  // wrongly pass.
  it('a quoted checkout following a safe one is still recognized, closing the regression', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-checkout-regression:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: a second, legally quoted checkout, shallow this time
        uses: "actions/checkout@abc"
        with:
          fetch-depth: 1
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'quoted checkout regression'), /effective checkout depth of 1/,
      'the later quoted checkout must be recognized and must update effectiveDepth to its own shallow depth, not leave the earlier safe depth-0 wrongly governing a comparison it does not actually precede');
  });

  it('a double-quoted uses: value is recognized as a real checkout', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-double-quoted-checkout:
    steps:
      - uses: "actions/checkout@abc"
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'double-quoted checkout'), 'a double-quoted uses: value must be recognized as a real checkout, correctly reading its own fetch-depth: 0');
  });

  it('a single-quoted uses: value is recognized as a real checkout', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-single-quoted-checkout:
    steps:
      - uses: 'actions/checkout@abc'
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'single-quoted checkout'), 'a single-quoted uses: value must be recognized as a real checkout, correctly reading its own fetch-depth: 0');
  });

  it('an unquoted uses: value is still recognized (conservation)', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-unquoted-checkout-conserved:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'unquoted checkout conserved'), 'the original unquoted form must still be recognized exactly as before, proving no regression from widening to quoted forms');
  });

  it('a legal trailing comment after a quoted checkout does not prevent recognition', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-checkout-trailing-comment:
    steps:
      - uses: "actions/checkout@abc" # pin this version
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'checkout trailing comment'), 'a legal trailing comment after the quoted uses: value must not prevent the checkout from being recognized');
  });

  it('a quoted non-checkout action is correctly not recognized as a checkout', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-non-checkout:
    steps:
      - uses: "actions/setup-node@v4"
        with:
          node-version: 22
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'quoted non-checkout action'), /effective checkout depth of null/,
      'a quoted reference to a DIFFERENT action must never be credited as a checkout, so effectiveDepth stays null -- no preceding checkout exists at all');
  });

  it('an unterminated quote on a uses: value is not recognized as a checkout (fails closed)', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-unterminated-quote-checkout:
    steps:
      - name: a malformed uses: value, unterminated quote
        uses: "actions/checkout@abc
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'unterminated quote checkout'), /effective checkout depth of null/,
      'an unterminated quote must not be credited as a real checkout at all -- effectiveDepth stays null, proving the malformed step\'s own fetch-depth: 0 is never wrongly trusted to make the later comparison safe');
  });

  it('trailing junk after a quoted uses: value is not recognized as a checkout (fails closed)', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-trailing-junk-checkout:
    steps:
      - name: a malformed uses: value, trailing junk after the quote
        uses: "actions/checkout@abc"junk
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'trailing junk checkout'), /effective checkout depth of null/,
      'trailing non-comment junk after a quoted value must not be credited as a real checkout -- effectiveDepth stays null, proving the malformed step\'s own fetch-depth: 0 is never wrongly trusted');
  });

  it('an empty checkout ref is not recognized as a checkout (fails closed)', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-empty-ref-checkout:
    steps:
      - name: a malformed uses: value, empty ref after @
        uses: actions/checkout@
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'empty ref checkout'), /effective checkout depth of null/,
      'an empty ref after the @ must not be credited as a real checkout -- effectiveDepth stays null, proving the malformed step\'s own fetch-depth: 0 is never wrongly trusted');
  });

  it('a cross-line match can never credit a checkout from a different line', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-cross-line-checkout:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: a step whose uses: value could only be completed by reading the NEXT line
        uses: "actions/checkout@abc
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'cross-line checkout'), /effective checkout depth of 1/,
      'the scanner must parse only the one selected line -- it must never read the following with: fetch-depth: 0 line as if it completed the unterminated quote above it, which would wrongly credit a checkout that is not actually there');
  });

  it('the real workflow: every job is scanned for its own base comparison (#3593)', () => {
    // #3593: `test-records` runs `verify-features-index.js --base
    // "$BASE_SHA"`, which needs `git log/diff BASE_SHA...HEAD` -- unresolvable
    // in the default depth-1 checkout, and deterministically failed every
    // PR's required `test` job (never a flake) until fixed. precheck and
    // test have an identical need and already carried fetch-depth: 0.
    // Proven here against the REAL, current file, over EVERY job -- not a
    // hardcoded list of the three known today -- using the same anchored
    // job-name enumeration the file's own "bounds every job with an
    // explicit timeout-minutes (#1550)" test already relies on, so a
    // future job with this same need is caught the same way, not just the
    // one this fix was built from.
    const src = workflowSource();
    const jobsBlock = src.slice(src.indexOf('\njobs:'));
    const jobNames = (jobsBlock.match(/^  \w[\w-]*:$/gm) || []).map((m) => m.trim().slice(0, -1));
    assert.ok(jobNames.length > 0, 'no jobs found in the workflow');
    for (const name of jobNames) {
      assertBaseComparisonsAreUnshallowed(jobBody(src, name), name);
    }
  });


});
