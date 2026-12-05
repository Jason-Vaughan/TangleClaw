'use strict';

/*
 * #3593 base-depth scanner: whether every job in
 * `.github/workflows/test.yml` that actually runs a real `--base`
 * comparison is bound to a preceding checkout's own `fetch-depth: 0`.
 *
 * Shared by `test/ci-workflow-base-depth.test.js` (the run:-content/
 * shell-scanning domain) and `test/ci-workflow-checkout-step.test.js`
 * (the checkout-recognition domain) -- moved here, verbatim, once those
 * two pipeline suites both needed the complete scanner closure and
 * duplicating it across files was exactly the "scanner logic duplicated
 * across files" this unit's own original split was built to avoid.
 * Neither consumer suite redefines any of this; both require it.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseYamlScalar } = require('./yaml-scalar');

const WORKFLOW = path.join(__dirname, '..', '..', '.github', 'workflows', 'test.yml');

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
 * A quoted value (single- or double-quoted) is resolved through the
 * shared `parseYamlScalar`, which correctly decodes legal YAML
 * escaping (#3593) -- a doubled apostrophe in a single-quoted value,
 * or `\"`/`\\` in a double-quoted one. If that returns `null` (a
 * malformed quote, an unsupported escape, or any other form this
 * bounded parser does not resolve), this THROWS rather than returning
 * `false`: the `uses:` key and a quote character both being present
 * means the author plainly intended a real checkout reference here,
 * so silently treating it as "not a checkout" would let an intended
 * checkout vanish from the depth-tracking model entirely -- the
 * opposite of fail-closed. An UNQUOTED value has no such ambiguity
 * (nothing here signals checkout intent beyond the plain text itself),
 * so it keeps the original, deliberately asymmetric behavior: a
 * malformed, empty-ref, or non-checkout unquoted value simply returns
 * `false`, same as not being a checkout step at all. Either way, a
 * successfully resolved value is compared for an EXACT, nonempty
 * `actions/checkout@<ref>` form -- a valid quoted reference to some
 * OTHER action is correctly `false`, never a throw.
 * @param {string} step
 * @returns {boolean}
 */
function isCheckoutStep(step) {
  const candidates = directStepKeyLineIndices(step, 'uses');
  assert.ok(candidates.length <= 1, `step has ${candidates.length} direct uses: keys -- ambiguous`);
  if (candidates.length === 0) return false;
  const line = step.split('\n')[candidates[0]];
  const afterKey = line.match(/^\s*(?:- )?uses:(.*)$/)[1];
  const trimmedValue = afterKey.replace(/^\s+/, '');
  if (trimmedValue[0] === '"' || trimmedValue[0] === "'") {
    const resolved = parseYamlScalar(afterKey);
    assert.ok(resolved !== null, `malformed or unsupported quoted uses: value: ${JSON.stringify(trimmedValue)}`);
    return /^actions\/checkout@\S+$/.test(resolved);
  }
  const m = trimmedValue.match(/^((?!["'])\S+)\s*(?:#.*)?$/);
  if (!m) return false;
  return /^actions\/checkout@\S+$/.test(m[1]);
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
 *
 * An inline (non-block) value that starts with a quote character is
 * resolved through the shared `parseYamlScalar` first (#3593) -- a
 * YAML-quoted `run:` value returned raw, quote delimiters and all,
 * would have those YAML-level quotes misread as SHELL-level quotes by
 * the downstream shell scanner, which can hide a real `--base` inside
 * what the scanner wrongly treats as one already-quoted span. If
 * `parseYamlScalar` returns `null` (malformed or an unsupported
 * escape), this THROWS: there is no safe fallback value to hand the
 * shell scanner, and silently proceeding on a guess could just as
 * easily hide a real comparison as not. A PLAIN (unquoted) inline
 * value is returned exactly as before, unchanged -- it was never
 * affected by this, since YAML and shell happen to agree on what an
 * unquoted value means.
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
  const afterKey = runLine.match(/^\s*(?:- )?run:(.*)$/)[1];
  const inline = afterKey.trim();
  const runIndent = runLine.match(/^(\s*)/)[1].length;
  if (inline === '') return extractBlockBody(lines, idx, runIndent, null);
  if (/^[|>]/.test(inline)) {
    const { explicitIndent } = parseBlockHeader(inline);
    return extractBlockBody(lines, idx, runIndent, explicitIndent);
  }
  if (inline[0] === '"' || inline[0] === "'") {
    const resolved = parseYamlScalar(afterKey);
    assert.ok(resolved !== null, `malformed or unsupported quoted run: value: ${JSON.stringify(inline)}`);
    return resolved;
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

module.exports = {
  workflowSource,
  jobBody,
  stepsOf,
  isCheckoutStep,
  directStepKeyLineIndices,
  withBlockOf,
  fetchDepthOf,
  parseBlockHeader,
  extractBlockBody,
  runBlockOf,
  SHELL_SEPARATOR_CHARS,
  buildExecutableView,
  resolvedWordsOf,
  hasRealBaseFlag,
  assertBaseComparisonsAreUnshallowed,
};
