'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseYamlScalar } = require('./helpers/yaml-scalar');

describe('parseYamlScalar (test/helpers/yaml-scalar.js, #3593)', () => {
  it('a plain scalar with no comment resolves to its full text', () => {
    assert.equal(parseYamlScalar('actions/checkout@v7'), 'actions/checkout@v7');
  });

  it('a plain scalar with a legal trailing comment strips only the comment', () => {
    assert.equal(parseYamlScalar('actions/checkout@v7 # pin this'), 'actions/checkout@v7');
  });

  it('a plain scalar\'s own # with no preceding whitespace remains data', () => {
    assert.equal(parseYamlScalar('actions/checkout@v7#frag'), 'actions/checkout@v7#frag');
  });

  it('a multi-word plain scalar (a run: command) resolves in full', () => {
    assert.equal(parseYamlScalar('node script.js --base $BASE_SHA'), 'node script.js --base $BASE_SHA');
  });

  it('a single-quoted scalar with no escapes resolves to its inner text', () => {
    assert.equal(parseYamlScalar("'actions/checkout@v7'"), 'actions/checkout@v7');
  });

  it('a single-quoted scalar decodes a doubled apostrophe to one literal apostrophe', () => {
    assert.equal(parseYamlScalar("'it''s fine'"), "it's fine");
  });

  it('a single-quoted scalar with a legal trailing comment strips only the comment', () => {
    assert.equal(parseYamlScalar("'actions/checkout@v7' # pin this"), 'actions/checkout@v7');
  });

  it('a single-quoted scalar\'s own # remains data, never a comment', () => {
    assert.equal(parseYamlScalar("'actions/checkout@v7#frag'"), 'actions/checkout@v7#frag');
  });

  it('a double-quoted scalar with no escapes resolves to its inner text', () => {
    assert.equal(parseYamlScalar('"actions/checkout@v7"'), 'actions/checkout@v7');
  });

  it('a double-quoted scalar decodes \\" to a literal quote', () => {
    assert.equal(parseYamlScalar('"a\\"b"'), 'a"b');
  });

  it('a double-quoted scalar decodes \\\\ to a literal backslash', () => {
    assert.equal(parseYamlScalar('"a\\\\b"'), 'a\\b');
  });

  it('a double-quoted scalar with a legal trailing comment strips only the comment', () => {
    assert.equal(parseYamlScalar('"actions/checkout@v7" # pin this'), 'actions/checkout@v7');
  });

  it('a double-quoted scalar\'s own # remains data, never a comment', () => {
    assert.equal(parseYamlScalar('"actions/checkout@v7#frag"'), 'actions/checkout@v7#frag');
  });

  // #3593: only \" and \\ are decoded -- every other escape refuses
  // (returns null) rather than guessing a decoded value or dropping the
  // backslash, including escapes YAML itself legally defines.
  it('an unsupported \\n escape (legal YAML, not decoded by this bounded parser) refuses', () => {
    assert.equal(parseYamlScalar('"a\\nb"'), null);
  });

  it('an unsupported \\t escape refuses', () => {
    assert.equal(parseYamlScalar('"a\\tb"'), null);
  });

  it('an unsupported \\x hex escape refuses', () => {
    assert.equal(parseYamlScalar('"a\\x41b"'), null);
  });

  it('an unsupported \\u unicode escape refuses', () => {
    assert.equal(parseYamlScalar('"a\\u0041b"'), null);
  });

  it('an illegal escape (not legal YAML at all) refuses the same way', () => {
    assert.equal(parseYamlScalar('"a\\qb"'), null);
  });

  it('an unterminated double-quoted scalar refuses', () => {
    assert.equal(parseYamlScalar('"actions/checkout@v7'), null);
  });

  it('an unterminated single-quoted scalar refuses', () => {
    assert.equal(parseYamlScalar("'actions/checkout@v7"), null);
  });

  it('trailing non-comment junk after a double-quoted value refuses', () => {
    assert.equal(parseYamlScalar('"actions/checkout@v7"junk'), null);
  });

  it('trailing non-comment junk after a single-quoted value refuses', () => {
    assert.equal(parseYamlScalar("'actions/checkout@v7'junk"), null);
  });

  it('an empty double-quoted value is not null but resolves to the empty string', () => {
    assert.equal(parseYamlScalar('""'), '');
  });

  it('a value that could only be completed by a second physical line refuses, never reading past this one', () => {
    // No closing quote anywhere in this single line, by construction --
    // parseYamlScalar is never given a second line to try.
    assert.equal(parseYamlScalar('"actions/checkout@v7 and more'), null);
  });
});
