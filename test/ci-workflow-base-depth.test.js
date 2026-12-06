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
const { parseYamlScalar } = require('./helpers/yaml-scalar');

const WORKFLOW = path.join(__dirname, '..', '.github', 'workflows', 'test.yml');

describe('CI workflow (.github/workflows/test.yml) -- #3593 base-depth scanner', () => {
const scanner = require('./helpers/ci-base-depth-scanner');
const {
  stepsOf, isCheckoutStep, withBlockOf, fetchDepthOf, runBlockOf, parseBlockHeader,
  buildExecutableView, resolvedWordsOf, hasRealBaseFlag, assertBaseComparisonsAreUnshallowed,
  workflowSource, jobBody,
} = scanner;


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

  // #3593: a YAML-quoted inline run: value was previously returned raw,
  // quote delimiters included -- the shell scanner then misread the
  // YAML quotes as shell quotes and swallowed the whole decoded command
  // into one non-matching word, silently hiding a real --base. Both
  // quote styles, table-driven.
  for (const style of [
    { label: 'double-quoted inline run: value', run: '"node script.js --base $BASE_SHA"' },
    { label: 'single-quoted inline run: value', run: "'node script.js --base $BASE_SHA'" },
  ]) {
    it(`a ${style.label} is decoded before shell scanning, exposing its real --base`, () => {
      assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-inline-run:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: ${style.label}
        env:
          BASE_SHA: x
        run: ${style.run}
`, style.label), /effective checkout depth of 1/,
        `${style.label}: the YAML quoting must be decoded first so the shell scanner sees the real command text, not the YAML delimiters, and correctly finds the active --base inside it`);
    });
  }

  it('a decoded double-quoted run: value still has its own shell-level comment correctly suppressed', () => {
    assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-run-shell-comment:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: decoded text has its own shell comment hiding --base
        run: "echo ok # --base fake"
`, 'quoted run shell comment'), 'once decoded to the real shell text "echo ok # --base fake", the shell scanner\'s OWN comment handling must still correctly suppress the --base after the #, not merely pass by coincidence of never reaching it');
  });

  it('a decoded double-quoted run: value with nested shell quoting still exposes its active flag', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-quoted-run-nested-shell-quote:
    steps:
      - uses: actions/checkout@abc
        with:
          fetch-depth: 1
      - name: YAML-escaped inner double quotes decode to real shell double quotes
        env:
          BASE_SHA: x
        run: "echo --base \\"$BASE_SHA\\""
`, 'quoted run nested shell quote'), /effective checkout depth of 1/,
      'once decoded, the YAML-escaped \\" sequences become real shell double quotes around $BASE_SHA -- the shell scanner must still correctly resolve --base as its own exact word through both layers');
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
