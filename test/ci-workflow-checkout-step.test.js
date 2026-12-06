'use strict';

/*
 * #3593 checkout-recognition domain: whether a step's own `uses:` value
 * is correctly resolved as a real `actions/checkout` reference --
 * unquoted, single-quoted, or double-quoted, with legal YAML escaping
 * decoded, and fail-closed on anything malformed or unsupported.
 *
 * Split out of `test/ci-workflow-base-depth.test.js` once both this
 * domain and the run:-content/shell-scanning domain needed the complete
 * scanner closure and the combined file grew past the tracked
 * 1,500-line test-size-guard ratchet. Both this file and
 * `test/ci-workflow-base-depth.test.js` require the SAME shared
 * scanner module, `test/helpers/ci-base-depth-scanner.js` -- neither
 * redefines any of it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const scanner = require('./helpers/ci-base-depth-scanner');
const { assertBaseComparisonsAreUnshallowed } = scanner;

describe('CI workflow (.github/workflows/test.yml) -- #3593 checkout-recognition', () => {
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

  // #3593: an ESCAPED quoted checkout reference (a doubled apostrophe in
  // a single-quoted value, or a backslash escape in a double-quoted
  // one) must be resolved correctly, not rejected as malformed -- and
  // the resolved depth must correctly govern a later comparison in both
  // the safe (depth 0) and shallow (depth 1) direction, for both quote
  // styles, table-driven in one case.
  for (const scenario of [
    { label: 'single-quoted escaped apostrophe, shallow', quoted: "'actions/checkout@abc''def'", depth: 1, shouldThrow: true },
    { label: 'single-quoted escaped apostrophe, safe', quoted: "'actions/checkout@abc''def'", depth: 0, shouldThrow: false },
    { label: 'double-quoted escaped backslash, shallow', quoted: '"actions/checkout@abc\\\\def"', depth: 1, shouldThrow: true },
    { label: 'double-quoted escaped backslash, safe', quoted: '"actions/checkout@abc\\\\def"', depth: 0, shouldThrow: false },
  ]) {
    it(`an escaped quoted checkout is correctly resolved and tracked: ${scenario.label}`, () => {
      const body = `
  fake-escaped-quoted-checkout:
    steps:
      - name: an escaped quoted checkout
        uses: ${scenario.quoted}
        with:
          fetch-depth: ${scenario.depth}
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`;
      if (scenario.shouldThrow) {
        assert.throws(() => assertBaseComparisonsAreUnshallowed(body, scenario.label), /effective checkout depth of 1/,
          `${scenario.label}: the escaped checkout must be recognized and its own shallow depth must govern the later comparison`);
      } else {
        assert.doesNotThrow(() => assertBaseComparisonsAreUnshallowed(body, scenario.label),
          `${scenario.label}: the escaped checkout must be recognized and its own safe depth must govern the later comparison`);
      }
    });
  }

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

  it('an unterminated quote on a uses: value throws immediately (fails closed)', () => {
    // #3593 binding correction: a uses: value that STARTS with a quote
    // character but cannot be resolved must THROW, not quietly become
    // "not a checkout" -- the quote character signals real checkout
    // intent, so silently dropping it would let an intended checkout
    // vanish from the depth-tracking model instead of failing closed.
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
`, 'unterminated quote checkout'), /malformed or unsupported quoted uses:/,
      'an unterminated quote must throw immediately -- isCheckoutStep itself refuses rather than the walker later discovering a null effectiveDepth');
  });

  it('trailing junk after a quoted uses: value throws immediately (fails closed)', () => {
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
`, 'trailing junk checkout'), /malformed or unsupported quoted uses:/,
      'trailing non-comment junk after a quoted value must throw immediately, the same fail-closed contract as an unterminated quote');
  });

  it('an unsupported escape in a quoted uses: value throws immediately (fails closed)', () => {
    assert.throws(() => assertBaseComparisonsAreUnshallowed(`
  fake-unsupported-escape-checkout:
    steps:
      - name: a malformed uses: value, an unsupported \\n escape
        uses: "actions/checkout@abc\\n"
        with:
          fetch-depth: 0
      - name: real comparison
        env:
          BASE_SHA: x
        run: node script.js --base "$BASE_SHA"
`, 'unsupported escape checkout'), /malformed or unsupported quoted uses:/,
      'a legal-but-unsupported YAML escape (\\n) inside a quoted uses: value must throw immediately, same as any other unresolvable quoted form');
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
    // #3593 binding correction: the malformed step now throws
    // immediately when isCheckoutStep examines it, regardless of the
    // earlier real checkout -- proving the scanner parses only the one
    // selected line (never reading the following with: fetch-depth: 0
    // line as if it completed the unterminated quote above it) rather
    // than reaching the later real comparison at all.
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
`, 'cross-line checkout'), /malformed or unsupported quoted uses:/,
      'the scanner must parse only the one selected line and throw immediately on it, never reading the following with: fetch-depth: 0 line as if it completed the unterminated quote above it');
  });
});
