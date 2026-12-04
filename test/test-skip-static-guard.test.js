'use strict';

/**
 * `scripts/test-skip-static-guard.js`: zero-tolerance detection of a static
 * `it.only`/`describe.only`/`it.todo`/`describe.todo`, or an un-ledgered
 * static `it.skip`/`describe.skip` (#3490).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const guard = require('../scripts/test-skip-static-guard');

/** A stdout sink. */
function sink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

describe('hasLedgerComment', () => {
  it('reads the call\'s own line or the line before it for an issue reference or "ledger"', () => {
    const lines = ['// #1234 known gap', "it.skip('x', () => {});"];
    assert.equal(guard.hasLedgerComment(lines, 2), true);
  });

  it('is false with no annotation', () => {
    assert.equal(guard.hasLedgerComment(["it.skip('x', () => {});"], 1), false);
  });
});

describe('violationsIn', () => {
  it('flags .only and .todo unconditionally, and an un-ledgered .skip', () => {
    const text = [
      "it.only('a', () => {});",
      "describe.todo('b', () => {});",
      "it.skip('c', () => {});",
      '// #99 tracked',
      "it.skip('d', () => {});"
    ].join('\n');
    const masked = require('../scripts/_require-graph').mask(text);
    const v = guard.violationsIn(text, masked);
    assert.deepEqual(v, [{ line: 1, kind: 'it.only' }, { line: 2, kind: 'describe.todo' }, { line: 3, kind: 'it.skip' }]);
  });

  it('PRR-A R1 P2 regression: flags test.only/test.todo/test.skip the same way, and accepts a ledgered test.skip', () => {
    const text = [
      "test.only('a', () => {});",
      "test.todo('b', () => {});",
      "test.skip('c', () => {});",
      '// ledger: environment gate',
      "test.skip('d', () => {});"
    ].join('\n');
    const masked = require('../scripts/_require-graph').mask(text);
    const v = guard.violationsIn(text, masked);
    assert.deepEqual(v, [{ line: 1, kind: 'test.only' }, { line: 2, kind: 'test.todo' }, { line: 3, kind: 'test.skip' }]);
  });

  it('a fixture string merely containing the text is never flagged (masked scan)', () => {
    const text = "const s = \"it.only('fake', () => {})\";\nvoid s;";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), []);
  });
});

describe('main — no baseline, zero tolerance', () => {
  it('is green against the real suite', () => {
    const out = sink();
    assert.equal(guard.main(['--check'], { stdout: out }), 0);
    assert.match(out.text(), /0 violation\(s\)/);
  });

  it('fails --check against an in-memory file with a violation', () => {
    const out = sink();
    const io = {
      stdout: out,
      root: '/virtual',
      listDir: () => ['bad.test.js'],
      readFile: () => "it.only('a', () => {});"
    };
    assert.equal(guard.main(['--check'], io), 1);
    assert.match(out.text(), /test\/bad\.test\.js:1: it\.only/);
  });

  it('rejects an unknown flag', () => {
    const out = sink();
    assert.equal(guard.main(['--bogus'], { stdout: out }), 1);
    assert.match(out.text(), /usage: test-skip-static-guard\.js/);
  });
});
