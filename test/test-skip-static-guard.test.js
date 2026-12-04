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

describe('realCommentTextByLine — PRR-A/PRR-B Round 4: keyword-led regex literals, a single-character heuristic cannot distinguish a keyword from a value-producing identifier', () => {
  const byLine = (text) => guard.realCommentTextByLine(text);
  const has = (map, line, expectComment) => assert.equal(map.has(line), expectComment);

  for (const kw of ['throw', 'typeof', 'void', 'delete']) {
    it(`a ${kw}-keyword regex literal's character-class spoof is never read as a real comment`, () => {
      has(byLine(`${kw} /[//] #123/;`), 1, false);
    });
    it(`a real comment is still found after a ${kw}-keyword regex literal`, () => {
      assert.equal(byLine(`${kw} /a\\/b/; // #777 real`).get(1), '// #777 real');
    });
  }

  it('a return-keyword regex literal\'s character-class spoof is never read as a real comment (the original reviewer repro)', () => {
    has(byLine('function f() {\n  return /[//] #123/;\n}'), 2, false);
  });
  it('a real comment is still found after a return-keyword regex literal', () => {
    assert.equal(byLine('function f() {\n  return /a\\/b/; // #778 real\n}').get(2), '// #778 real');
  });
  it('a new-keyword regex literal\'s character-class spoof is never read as a real comment', () => {
    has(byLine("new RegExp(/[//] #123/);"), 1, false);
  });
  it('a case-keyword regex literal\'s character-class spoof is never read as a real comment', () => {
    has(byLine('switch(x) { case /[//] #123/.test(y): break; }'), 1, false);
  });
  it('a yield-keyword regex literal\'s character-class spoof is never read as a real comment', () => {
    has(byLine('function* g() { yield /[//] #123/; }'), 1, false);
  });
  it('an await-keyword regex literal\'s character-class spoof is never read as a real comment', () => {
    has(byLine('async function a() { await /[//] #123/; }'), 1, false);
  });

  it('an if-control-head regex statement\'s character-class spoof is never read as a real comment', () => {
    has(byLine("if (true) /[//] #123/.test('x');"), 1, false);
  });
  it('a real comment is still found after an if-control-head regex statement', () => {
    assert.equal(byLine("if (true) /a\\/b/; // #779 real").get(1), '// #779 real');
  });
  it('a while-control-head regex statement\'s character-class spoof is never read as a real comment', () => {
    has(byLine("while (false) /[//] #123/.test('x');"), 1, false);
  });
  it('a bare for-control-head regex statement\'s character-class spoof is never read as a real comment', () => {
    has(byLine("for (;;) /[//] #123/.test('x');"), 1, false);
  });
  it('a with-control-head regex statement\'s character-class spoof is never read as a real comment', () => {
    has(byLine("with (x) /[//] #123/.test('y');"), 1, false);
  });
  it('a real comment is still found after a with-control-head regex statement', () => {
    assert.equal(byLine('with (x) /a\\/b/; // #780 real').get(1), '// #780 real');
  });
  it('a for-await-control-head regex statement\'s character-class spoof is never read as a real comment (await does not downgrade the pending control-head)', () => {
    has(byLine("async function f() {\n  for await (const x of y) /[//] #123/.test('z');\n}"), 2, false);
  });
  it('a real comment is still found after a for-await-control-head regex statement', () => {
    assert.equal(byLine('async function f() {\n  for await (const x of y) /a\\/b/; // #781 real\n}').get(2), '// #781 real');
  });
  it('switch\'s own discriminant paren does not leak a control-head role onto a later grouping paren', () => {
    assert.equal(byLine('switch (x) { case 1: break; }\nconst y = (a+b)/c; // #782 real').get(2), '// #782 real');
  });
  it('a grouping paren (not a control head) still reads division after its close', () => {
    assert.equal(byLine('const y = (a+b)/c; // #783 real').get(1), '// #783 real');
  });
  it('a call paren (not a control head) still reads division after its close', () => {
    assert.equal(byLine('const y = f(a,b)/c; // #784 real').get(1), '// #784 real');
  });
  it('a property literally named like a control keyword, called, still reads division after its close (the pending-control-keyword flag respects the dot override)', () => {
    assert.equal(byLine('const z = obj.if(x) /2; // #785 real').get(1), '// #785 real');
  });

  it('a labeled break\'s ASI statement start is not evaded by the label token itself', () => {
    has(byLine("outer: while (true) {\n  break outer\n  /[//] #123/.test('x');\n}"), 3, false);
  });
  it('a labeled continue\'s ASI statement start is not evaded by the label token itself', () => {
    has(byLine("outer: while (true) {\n  continue outer\n  /[//] #123/.test('x');\n}"), 3, false);
  });
  it('a real comment is still found on the line after a labeled break', () => {
    assert.equal(byLine('outer: while (true) {\n  break outer\n  /a\\/b/; // #786 real\n}').get(3), '// #786 real');
  });
  it('an unlabeled break\'s ASI statement start is still correctly closed (regression guard)', () => {
    has(byLine("while (true) {\n  break\n  /[//] #123/.test('x');\n}"), 3, false);
  });
  it('a debugger statement\'s ASI statement start is not evaded', () => {
    has(byLine("debugger\n/[//] #123/.test('x');"), 2, false);
  });
  it('an explicit break; (no label) does not leak labelExpected into the following, unrelated statement', () => {
    assert.equal(byLine('while (true) { break; }\nconst z = obj.prop /2; // #787 real').get(2), '// #787 real');
  });

  it('a class-extends regex literal\'s character-class spoof is never read as a real comment', () => {
    has(byLine('class A extends /[//] #123/ {}'), 1, false);
  });
  it('a real comment is still found after a class-extends regex literal', () => {
    assert.equal(byLine('class A extends /a\\/b/ {} // #788 real').get(1), '// #788 real');
  });

  it('postfix ++ then division is not mistaken for a regex literal', () => {
    assert.equal(byLine('let x = 1; x++ /2; // #789 real').get(1), '// #789 real');
  });
  it('postfix -- then division is not mistaken for a regex literal', () => {
    assert.equal(byLine('let x = 1; x-- /2; // #790 real').get(1), '// #790 real');
  });
  it('prefix ++ before an identifier does not itself break later division', () => {
    assert.equal(byLine('let x = 1; ++x; const y = x/2; // #791 real').get(1), '// #791 real');
  });

  it('obj.return is a property access, not the return keyword — division after it is correctly recognized', () => {
    assert.equal(byLine('const z = obj.return /2; // #792 real').get(1), '// #792 real');
  });
  it('obj?.return (optional chaining) is also a property access', () => {
    assert.equal(byLine('const z = obj?.return /2; // #793 real').get(1), '// #793 real');
  });
  it('obj.typeof is a property access, not the typeof keyword', () => {
    assert.equal(byLine('const z = obj.typeof /2; // #794 real').get(1), '// #794 real');
  });

  it('a ternary followed by a decimal literal is not mistaken for optional chaining', () => {
    assert.equal(byLine('const z = x ? .5 : 1; const w = y/2; // #795 real').get(1), '// #795 real');
  });
  it('a scientific-notation numeric literal then division is correctly recognized', () => {
    assert.equal(byLine('const z = 1e+10/2; // #796 real').get(1), '// #796 real');
  });
  it('a regex with flags then division is correctly recognized', () => {
    assert.equal(byLine('const r = /ab/gi; const z = c/d; // #797 real').get(1), '// #797 real');
  });
});

describe('realCommentTextByLine — PRR Round 4/5: restricted-production ASI across comments and every JS line-terminator code point', () => {
  const byLine = (text) => guard.realCommentTextByLine(text);
  const has = (map, line, expectComment) => assert.equal(map.has(line), expectComment);

  it('return, then a block comment WITH an embedded line terminator, is still an ASI boundary (the character right after the comment is not itself one)', () => {
    has(byLine("function f() {\n  return /*\n*/ {}\n  /[//] #930/.test('x');\n}"), 4, false);
  });
  it('return, then a line comment, then a newline, is still an ASI boundary', () => {
    has(byLine("function f() {\n  return //x\n  {}\n  /[//] #931/.test('x');\n}"), 4, false);
  });
  it('return, then a SAME-LINE block comment with NO embedded line terminator, is NOT an ASI boundary — the operand still follows on this line', () => {
    assert.equal(byLine('function f() { return /* x */ {} ; } // #932 real').get(1), '// #932 real');
  });
  it('yield, then a block comment WITH an embedded line terminator, is still an ASI boundary', () => {
    has(byLine("function* g() {\n  yield /*\n*/ {}\n  /[//] #933/.test('x');\n}"), 4, false);
  });
  it('return, then a bare CR, is still an ASI boundary (not just LF)', () => {
    has(byLine('function f() { return\r{}\r/[//] #934/.test(\'x\'); }'), 1, false);
  });
  it('throw never gets ASI treatment — a line terminator right after it is itself invalid JS, so the operand is unconditionally same-line', () => {
    has(byLine("function f() { throw /[//] #936/; }"), 1, false);
  });
});

describe('realCommentTextByLine — PRR Round 5: export default function/class is a declaration, sequence-bound to export -> default -> async -> function|class', () => {
  const byLine = (text) => guard.realCommentTextByLine(text);
  const has = (map, line, expectComment) => assert.equal(map.has(line), expectComment);

  it('export default anonymous function is a declaration', () => {
    has(byLine("export default function() {}\n/[//] #940/.test('x');"), 2, false);
  });
  it('export default named function is a declaration', () => {
    has(byLine("export default function foo() {}\n/[//] #941/.test('x');"), 2, false);
  });
  it('export default async function is a declaration', () => {
    has(byLine("export default async function() {}\n/[//] #942/.test('x');"), 2, false);
  });
  it('export default anonymous class is a declaration', () => {
    has(byLine("export default class {}\n/[//] #943/.test('x');"), 2, false);
  });
  it('export default named class is a declaration', () => {
    has(byLine("export default class Foo {}\n/[//] #944/.test('x');"), 2, false);
  });
  it('a comment between default and function does not break the sequence', () => {
    has(byLine("export default /* c */ function() {}\n/[//] #966/.test('x');"), 2, false);
  });
  it('a comment between async and function does not break the sequence', () => {
    has(byLine("export default async /* c */ function() {}\n/[//] #968/.test('x');"), 2, false);
  });
  it('a real comment after an export-default declaration is still correctly recognized', () => {
    assert.equal(byLine('export default function() {}\n// #969 real').get(2), '// #969 real');
  });

  it('a switch default case label does not arm the sequence — no export in sight', () => {
    assert.equal(byLine('switch (x) { default: function f(){}; break; }\nconst z = a/b; // #970 real').get(2), '// #970 real');
  });
  it('an object property named default does not arm the sequence — a value, not export-default', () => {
    assert.equal(byLine('const o = {default: function(){}};\nconst z = a/b; // #971 real').get(2), '// #971 real');
  });
  it('a parenthesized export-default function expression is correctly division-eligible, not a declaration', () => {
    assert.equal(byLine('export default (function() {}) / 2; // #972 real').get(1), '// #972 real');
  });
  it('export default of an arbitrary expression leaves a LATER, unrelated function declaration unaffected', () => {
    assert.equal(byLine('export default 1;\nconst f = function() {} / 2; // #973 real').get(2), '// #973 real');
  });
  it('export {x as default} does not arm the sequence for a later unrelated function', () => {
    has(byLine("const x = 1;\nexport {x as default};\nfunction f() {}\n/[//] #974/.test('x');"), 4, false);
  });
  it('a plain identifier merely starting with "default" is never matched', () => {
    assert.equal(byLine('const default_ = 1;\nconst f = function() {} / 2; // #977 real').get(2), '// #977 real');
  });
});

describe('violationsIn', () => {
  it('PRR-A/PRR-B Round 4: a return-keyword regex literal\'s character-class spoof no longer evades an un-ledgered it.skip that follows', () => {
    const text = "function f() {\n  return /[//] #123/;\n  it.skip('x', () => {});\n}";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), [{ line: 3, kind: 'it.skip' }]);
  });

  it('PRR-A/PRR-B Round 4: an if-control-head regex statement no longer evades an un-ledgered it.skip that follows', () => {
    const text = "if (true) /[//] #123/.test('x');\nit.skip('x', () => {});";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), [{ line: 2, kind: 'it.skip' }]);
  });

  it('PRR-A/PRR-B Round 4: a labeled break\'s ASI statement start no longer evades an un-ledgered it.skip that follows', () => {
    const text = "outer: while (true) {\n  break outer\n  /[//] #123/.test('x');\n}\nit.skip('x', () => {});";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), [{ line: 5, kind: 'it.skip' }]);
  });

  it('PRR-A/PRR-B Round 4: a class-extends regex literal no longer evades an un-ledgered it.skip that follows', () => {
    const text = "class A extends /[//] #123/ {}\nit.skip('x', () => {});";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), [{ line: 2, kind: 'it.skip' }]);
  });

  it('PRR Round 4: a return-ASI-then-comment bypass no longer evades an un-ledgered it.skip that follows', () => {
    const text = "function f() {\n  return /*\n*/ {}\n  /[//] #930/.test('x');\n  it.skip('x', () => {});\n}";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), [{ line: 5, kind: 'it.skip' }]);
  });

  it('PRR Round 5: an export-default function declaration bypass no longer evades an un-ledgered it.skip that follows', () => {
    const text = "export default function() {}\n/[//] #940/.test('x');\nit.skip('x', () => {});";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), [{ line: 3, kind: 'it.skip' }]);
  });

  it('PRR Round 5: a semicolon immediately before an unrelated function declaration does not open a bypass (OPERAND_PUNCT/dedicated-branch regression)', () => {
    const text = "x;\nfunction f() {}\n/[//] #999/.test('x');\nit.skip('x', () => {});";
    const masked = require('../scripts/_require-graph').mask(text);
    assert.deepEqual(guard.violationsIn(text, masked), [{ line: 4, kind: 'it.skip' }]);
  });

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
