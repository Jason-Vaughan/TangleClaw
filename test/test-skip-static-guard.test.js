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
    const text = '// #1234 known gap\nit.skip(\'x\', () => {});';
    assert.equal(guard.hasLedgerComment(guard.realCommentTextByLine(text), 2), true);
  });

  it('is false with no annotation', () => {
    const text = "it.skip('x', () => {});";
    assert.equal(guard.hasLedgerComment(guard.realCommentTextByLine(text), 1), false);
  });
});

describe('realCommentTextByLine (PRR-A Round 3, #3490: full-source lexical pass, not a per-line scan)', () => {
  const byLine = (text) => guard.realCommentTextByLine(text);

  it('a raw-string spoof is never read as a real comment', () => {
    const map = byLine("it.skip('contains // #123 spoofed', () => {});");
    assert.equal(map.has(1), false);
  });

  it('an escaped-quote string spoof is never read as a real comment', () => {
    const map = byLine("it.skip('a \\'q\\' // #999 still string');");
    assert.equal(map.has(1), false);
  });

  it('a regex-literal spoof is never read as a real comment (a slash needs no escaping inside a character class, so // is valid regex content)', () => {
    const map = byLine("const r = /[//] #123/; it.skip('x', () => {});");
    assert.equal(map.has(1), false);
  });

  it('a real comment is still found on the same line AFTER a regex literal', () => {
    const map = byLine("const r = /a\\/b/; it.skip('x'); // #777 real");
    assert.equal(map.get(1), '// #777 real');
  });

  it('a template-literal spoof is never read as a real comment', () => {
    const map = byLine('const s = `// #123 inside template`; it.skip(\'x\', () => {});');
    assert.equal(map.has(1), false);
  });

  it('a real comment is still found on the same line AFTER a template literal', () => {
    const map = byLine("const s = `text`; it.skip('x'); // #555 real");
    assert.equal(map.get(1), '// #555 real');
  });

  it('a block-comment spoof is never read as a real comment', () => {
    const map = byLine("/* // #123 */ it.skip('x', () => {});");
    assert.equal(map.has(1), false);
  });

  it('a real comment is still found on the same line AFTER a block comment', () => {
    const map = byLine("/* noise */ it.skip('x'); // #321 real");
    assert.equal(map.get(1), '// #321 real');
  });

  it('a division operator is never mistaken for a comment start', () => {
    const map = byLine("const x = a/b; it.skip('x', () => {}); // #888 real");
    assert.equal(map.get(1), '// #888 real');
  });

  it('a genuine immediately-preceding-line comment is found', () => {
    const map = byLine('// #1234 known gap\nit.skip(\'x\', () => {});');
    assert.equal(map.get(1), '// #1234 known gap');
    assert.equal(map.has(2), false);
  });

  it('a genuine "ledger" word comment is found', () => {
    const map = byLine('// ledger: environment gate\nit.skip(\'x\', () => {});');
    assert.equal(map.get(1), '// ledger: environment gate');
  });

  it('a plain string with no comment anywhere on the line has no entry', () => {
    const map = byLine("const s = 'no comment here at all';");
    assert.equal(map.has(1), false);
  });
});

describe('violationsIn', () => {
  it('PRR-A Round 3, #3490: an un-ledgered .skip spoofing a fake annotation inside its own string argument is still flagged', () => {
    const text = "it.skip('contains // #123 spoofed inside a string', () => {});";
    const masked = require('../scripts/_require-graph').mask(text);
    const v = guard.violationsIn(text, masked);
    assert.deepEqual(v, [{ line: 1, kind: 'it.skip' }]);
  });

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
