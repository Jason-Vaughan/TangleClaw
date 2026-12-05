'use strict';

/**
 * `scripts/audit-source-readers.js`: which tests read product source as
 * text, in which class, and with what runtime proof (#2498 W4-05).
 *
 * Pinned on an in-memory tree, one test file per case: a read by literal,
 * by a joined root constant and by a constant naming a file; a read on a
 * renamed `node:fs` binding, on `node:fs/promises`, on an inline
 * `require('node:fs')` of an inline `require('node:path').join`, and of a
 * `require.resolve`; a helper reading a directory by a literal file name,
 * and by names built at run time (a sweep); a read from the root that names
 * no source (not a source read); a read whose path is a variable, and one on
 * a receiver that is not the file system (both opaque, never classified); a
 * read inside a comment (not a read). Classes: LIFT for a lift-helper user, REGEX for a
 * named code file (`.js`, or a `bin/` command), GUARD otherwise. Runtime
 * proof: SELF when the test loads what it reads (through a script it spawns
 * too), OTHER when another test does, NONE when no test does, and `public/`
 * is never counted as loaded.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const audit = require('../scripts/audit-source-readers');
const graphLib = require('../scripts/_require-graph');

const ROOT = path.resolve('/virtual');

const HEAD = "const fs = require('node:fs');\nconst path = require('node:path');\n";

const FILES = {
  'lib/a.js': 'module.exports = { a: 1 };',
  'lib/b.js': 'module.exports = { b: 1 };',
  'lib/c.js': 'module.exports = { c: 1 };',
  'public/app.js': 'function esc() {}',
  'public/style.css': '.x { color: red; }',
  'scripts/s.js': "require('../lib/b');",
  'bin/tc': "#!/usr/bin/env node\nrequire('../lib/c');",
  'docs/x.md': '# x',
  'test/helpers/lift.js': 'module.exports = {};',
  'test/self.test.js': `${HEAD}require('../lib/a');\nconst src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'a.js'), 'utf8');`,
  'test/other.test.js': `${HEAD}const ROOT = path.join(__dirname, '..');\nconst A = path.join(ROOT, 'lib', 'a.js');\nfs.readFileSync(A, 'utf8');`,
  'test/none.test.js': `${HEAD}const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');\npub('app.js');`,
  'test/css.test.js': `${HEAD}fs.readFileSync('public/style.css', 'utf8');`,
  'test/sweep.test.js': `${HEAD}const LIB = path.join(__dirname, '..', 'lib');\nfor (const f of fs.readdirSync(LIB)) fs.readFileSync(path.join(LIB, f), 'utf8');`,
  'test/lift.test.js': `${HEAD}const { liftFunction } = require('./helpers/lift');\nliftFunction('app.js', 'function esc(');`,
  'test/spawn.test.js': `${HEAD}const { spawnSync } = require('node:child_process');\nconst ROOT = path.join(__dirname, '..');\nspawnSync(process.execPath, [path.join(ROOT, 'scripts', 's.js')]);\nfs.readFileSync(path.join(ROOT, 'lib', 'b.js'), 'utf8');`,
  'test/bin.test.js': `${HEAD}fs.readFileSync('bin/tc', 'utf8');`,
  'test/rootdoc.test.js': `${HEAD}const ROOT = path.join(__dirname, '..');\nconst read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');\nread('docs/x.md');`,
  'test/opaque.test.js': `${HEAD}const cfgPath = makeTemp();\nfs.readFileSync(cfgPath, 'utf8');`,
  'test/comment.test.js': `${HEAD}// fs.readFileSync('lib/a.js')\nconst s = "fs.readFileSync('lib/b.js')";`,
  'server.js': "require('./lib/a');",
  'test/renamed.test.js': "const fsMod = require('node:fs');\nconst path = require('node:path');\nfsMod.readFileSync(path.join(__dirname, '..', 'lib', 'c.js'), 'utf8');",
  'test/inline.test.js': "const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');",
  'test/resolve.test.js': `${HEAD}fs.readFileSync(require.resolve('../lib/a.js'), 'utf8');`,
  'test/promises.test.js': "const fsp = require('node:fs/promises');\nfsp.readFile('lib/b.js', 'utf8');",
  'test/stranger.test.js': "const store = makeStore();\nstore.readFile('lib/a.js');"
};

/**
 * An in-memory repository: the walker's seam and the test files, absolute.
 *
 * @returns {{root: string, tests: string[], graphIo: object}}
 */
function repo() {
  const abs = new Map(Object.entries(FILES).map(([r, t]) => [path.join(ROOT, r), t]));
  const dirs = new Set([ROOT]);
  for (const f of abs.keys()) { let d = path.dirname(f); while (d !== ROOT) { dirs.add(d); d = path.dirname(d); } }
  const graphIo = { root: ROOT, readFile: (f) => abs.get(f), isFile: (f) => abs.has(f), isDir: (f) => dirs.has(f) };
  const tests = [...abs.keys()].filter((f) => f.endsWith('.test.js')).sort();
  return { root: ROOT, tests, graphIo };
}

/** A stdout sink. */
function sink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

/**
 * The triage of the in-memory tree, by test file.
 *
 * @returns {{byFile: Map<string, object>, result: object}}
 */
function run() {
  const tierOf = new Map([['test/self.test.js', 'medium'], ['test/spawn.test.js', 'large']]);
  const result = audit.triage({ ...repo(), tierOf });
  return { byFile: new Map(result.readers.map((r) => [r.file, r])), result };
}

describe('triage', () => {
  it('finds the readers and only the readers: the root doc read, the opaque read and the commented read are none of them', () => {
    const { byFile } = run();
    assert.deepEqual([...byFile.keys()], [
      'test/bin.test.js', 'test/css.test.js', 'test/inline.test.js', 'test/lift.test.js', 'test/none.test.js',
      'test/other.test.js', 'test/promises.test.js', 'test/renamed.test.js', 'test/resolve.test.js',
      'test/self.test.js', 'test/spawn.test.js', 'test/sweep.test.js'
    ]);
  });

  it('a read on a name the test binds to node:fs is a read: here of a module no test loads, so NONE', () => {
    const r = run().byFile.get('test/renamed.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads, r.unloaded], ['regex', 'none', ['lib/c.js'], ['lib/c.js']]);
  });

  it('an inline require(\'node:fs\') reading an inline require(\'node:path\').join is a read', () => {
    const r = run().byFile.get('test/inline.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads], ['regex', 'none', ['server.js']]);
  });

  it('a read of require.resolve(\'../lib/a.js\') reads that file: OTHER, since self.test loads it', () => {
    const r = run().byFile.get('test/resolve.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads], ['regex', 'other', ['lib/a.js']]);
  });

  it('a read on a node:fs/promises binding is a read: OTHER, since a script spawn.test runs loads lib/b.js', () => {
    const r = run().byFile.get('test/promises.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads], ['regex', 'other', ['lib/b.js']]);
  });

  it('a test that loads the module it reads is REGEX, SELF', () => {
    const r = run().byFile.get('test/self.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads, r.tier], ['regex', 'self', ['lib/a.js'], 'medium']);
  });

  it('a read through a constant naming the file, of a module another test loads, is REGEX, OTHER', () => {
    const r = run().byFile.get('test/other.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads, r.tier], ['regex', 'other', ['lib/a.js'], null]);
  });

  it('a helper reading public/ by a literal file name is REGEX, NONE: public/ is never counted as loaded', () => {
    const r = run().byFile.get('test/none.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads, r.unloaded], ['regex', 'none', ['public/app.js'], ['public/app.js']]);
  });

  it('a bin/ command is code: reading it with nothing that runs it is REGEX, NONE', () => {
    const r = run().byFile.get('test/bin.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads], ['regex', 'none', ['bin/tc']]);
  });

  it('a module loaded through a script the test spawns is the test\'s own load: SELF', () => {
    const r = run().byFile.get('test/spawn.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads, r.tier], ['regex', 'self', ['lib/b.js'], 'large']);
  });

  it('reading only a non-code file is GUARD', () => {
    const r = run().byFile.get('test/css.test.js');
    assert.deepEqual([r.cls, r.proof, r.reads, r.sweeps], ['guard', null, ['public/style.css'], []]);
  });

  it('reading a directory by names built at run time is a sweep, and GUARD', () => {
    const r = run().byFile.get('test/sweep.test.js');
    assert.deepEqual([r.cls, r.reads, r.sweeps], ['guard', [], ['lib/']]);
  });

  it('a lift-helper user is LIFT, whatever else it reads', () => {
    const r = run().byFile.get('test/lift.test.js');
    assert.deepEqual([r.cls, r.proof], ['lift', null]);
  });

  it('an opaque read is listed with its file and line, never classified: a path it cannot resolve, and a read on a receiver that is not the file system', () => {
    assert.deepEqual(run().result.opaque, [
      { file: 'test/opaque.test.js', line: 4, arg: 'cfgPath' },
      { file: 'test/stranger.test.js', line: 2, arg: 'store.readFile(…)' }
    ]);
  });
});

describe('isSource / isCode', () => {
  it('the root and the five source roots are source; a look-alike and docs are not', () => {
    for (const p of ['', 'server.js', 'lib/a.js', 'public/x.css', 'bin/tc', 'scripts/s.js']) assert.equal(audit.isSource(path.join(ROOT, p), ROOT), true, p);
    for (const p of ['docs/x.md', 'libx/a.js', 'server.json']) assert.equal(audit.isSource(path.join(ROOT, p), ROOT), false, p);
  });

  it('a .js file and a bin/ command are code; a stylesheet is not', () => {
    assert.equal(audit.isCode(path.join(ROOT, 'lib/a.js'), ROOT), true);
    assert.equal(audit.isCode(path.join(ROOT, 'bin/tc'), ROOT), true);
    assert.equal(audit.isCode(path.join(ROOT, 'public/style.css'), ROOT), false);
  });
});

describe('vmExecutesShippedSource (PRR-A R1 P2, #3490, 2026-12-04)', () => {
  const mask = (text) => require('../scripts/_require-graph').mask(text);

  it('negative regression: a bare require("vm") fed only an unrelated fixture is NOT evidence, even with a separate regex-only public/ read', () => {
    const text = [
      "const vm = require('node:vm');",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const UI = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
      'assert.match(UI, /some regex/);',
      'const ctx = vm.createContext({});',
      "vm.runInContext('1 + 1', ctx);" // unrelated fixture, never derived from UI
    ].join('\n');
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), false);
  });

  it('positive: vm.runInContext fed a bare readFileSync()\'d variable directly', () => {
    const text = [
      "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
      'vm.runInContext(SRC, ctx);'
    ].join('\n');
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true);
  });

  it('positive: vm.runInContext fed a liftDeclaration()/liftBody() call directly', () => {
    const text = "vm.runInContext(liftDeclaration(UI_SRC, 'function x('), ctx);";
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true);
  });

  it('positive: a template-literal interpolation carrying the evidence (test/landing-wrap-single-flight.test.js\'s own shape)', () => {
    const text = [
      "const fnSrc = `${decl} ${liftBody(landing, decl)}`;",
      "vm.runInContext(`${fnSrc}\\nthis.f = x;`, ctx);"
    ].join('\n');
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true);
  });

  it('positive: a chained transformation of a readFileSync\'d variable (test/auth2-wizard-admin.test.js\'s own shape)', () => {
    const text = [
      "const RAW_SRC = fs.readFileSync(SETUP_JS_PATH, 'utf8');",
      "const SETUP_JS_SRC = RAW_SRC.replace(/a/, 'b');",
      'vm.runInContext(SETUP_JS_SRC, sandbox);'
    ].join('\n');
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true);
  });

  it('positive: a parameterized loader helper, resolved through its call sites (test/v6-workspace-tabs-and-isolation-3465.test.js\'s own shape)', () => {
    const text = [
      "const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
      'function load(src) {',
      '  const sandbox = {};',
      '  vm.createContext(sandbox);',
      '  vm.runInContext(src, sandbox);',
      '  return sandbox;',
      '}',
      'load(UI_SRC);'
    ].join('\n');
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true);
  });

  it('positive: vm.runInNewContext (combines context + execution in one call)', () => {
    const text = [
      "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');",
      'vm.runInNewContext(SRC, sandbox);'
    ].join('\n');
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true);
  });

  it('a bare require("vm") with no runInContext/runInNewContext/Script call anywhere is not evidence', () => {
    const text = "const vm = require('node:vm');\nvoid vm;";
    assert.equal(audit.vmExecutesShippedSource(text, mask(text)), false);
  });

  describe('Round 2 (PRR-A/PRR-B, remediation Round 2, #3490, 2026-12-04): createContext is setup, never execution', () => {
    it('negative: vm.createContext alone, even fed evidence-shaped content, is NOT an execution sink', () => {
      const text = [
        "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
        'const ctx = vm.createContext(SRC);' // SRC passed to createContext, not to a real sink
      ].join('\n');
      assert.equal(audit.vmExecutesShippedSource(text, mask(text)), false);
    });

    it('negative: createContext alongside an UNRELATED runInContext call stays false (the sink itself must be fed the evidence, not merely coexist with it)', () => {
      const text = [
        "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
        'const ctx = vm.createContext(SRC);',
        "vm.runInContext('1 + 1', ctx);" // the real sink is fed an unrelated literal
      ].join('\n');
      assert.equal(audit.vmExecutesShippedSource(text, mask(text)), false);
    });

    it('negative: a new vm.Script(code) instance that is constructed but never run on any method is compilation only', () => {
      const text = [
        "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
        'const script = new vm.Script(SRC);' // never run
      ].join('\n');
      assert.equal(audit.vmExecutesShippedSource(text, mask(text)), false);
    });

    it('negative: a Script instance run, but a DIFFERENT instance\'s code — source-to-instance identity must not cross-credit', () => {
      const text = [
        "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
        'const liftedScript = new vm.Script(SRC);', // never run
        "const unrelatedScript = new vm.Script('1 + 1');",
        'unrelatedScript.runInContext(ctx);' // a DIFFERENT instance is the one actually run
      ].join('\n');
      assert.equal(audit.vmExecutesShippedSource(text, mask(text)), false);
    });

    it('positive: a new vm.Script(code) instance that IS later run via .runInContext()', () => {
      const text = [
        "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
        'const script = new vm.Script(SRC);',
        'script.runInContext(ctx);'
      ].join('\n');
      assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true);
    });

    it('positive: the same Script pattern via .runInNewContext() and .runInThisContext()', () => {
      for (const method of ['runInNewContext', 'runInThisContext']) {
        const text = [
          "const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
          'const script = new vm.Script(SRC);',
          `script.${method}(ctx);`
        ].join('\n');
        assert.equal(audit.vmExecutesShippedSource(text, mask(text)), true, method);
      }
    });
  });
});

describe('resolveLiftedTargets -- per-target proof is an exact, bounded expression grammar (PRR-A R2 remediation, Arc Round 1-5 rulings, #3490, 2026-12-04)', () => {
  const TESTFILE = path.join(ROOT, 'test', 'fixture.test.js');
  const RFS = (file) => `fs.readFileSync(path.join(__dirname, '..', 'public', '${file}'), 'utf8')`;
  const WIZARD_REPLACE = ".replace(/^const wizard = /m, 'var wizard = ')";

  /** Resolve `expr` against `assignText`'s own declarations, as a per-target reader would. */
  function resolve(expr, assignText) {
    const text = `${assignText}\n${expr};`;
    const rhsOf = audit.assignmentsOf(text);
    const masked = graphLib.mask(text);
    const roots = graphLib.rootConstants(text, masked, TESTFILE);
    roots.set('__dirname', path.dirname(TESTFILE)); // rootConstants deletes __dirname; resolveJoin needs it directly
    const found = audit.resolveLiftedTargets(expr, rhsOf, roots, ROOT, new Set(), { calls: 0 }, 0);
    return [...found].map((p) => path.relative(ROOT, p)).sort();
  }

  it('a bare identifier assigned via readFileSync resolves to its own target', () => {
    assert.deepEqual(resolve('SESSION_SRC', `const SESSION_SRC = ${RFS('session.js')};`), ['public/session.js']);
  });

  it('the one named .replace() form on a readFileSync-derived constant resolves to its source target (the setup.js wizard-hoist shape)', () => {
    assert.deepEqual(resolve('DERIVED', `const RAW_SRC = ${RFS('session.js')};\nconst DERIVED = RAW_SRC${WIZARD_REPLACE};`), ['public/session.js']);
  });

  it('a +-concatenation of two readFileSync-derived constants resolves both targets', () => {
    assert.deepEqual(resolve('A + B', `const A = ${RFS('session.js')};\nconst B = ${RFS('ui.js')};`), ['public/session.js', 'public/ui.js']);
  });

  it('the real setup.js wizard-hoist shape: a named .replace() call as one +-operand, not the whole expression, still resolves correctly', () => {
    const expr = `RAW_SRC${WIZARD_REPLACE} + '\\n;globalThis.wizard = wizard;\\n'`;
    assert.deepEqual(resolve(expr, `const RAW_SRC = ${RFS('setup.js')};`), ['public/setup.js']);
  });

  it('a template-literal interpolation of a readFileSync-derived constant resolves its target', () => {
    assert.deepEqual(resolve('`${SESSION_SRC}\\nextra`', `const SESSION_SRC = ${RFS('session.js')};`), ['public/session.js']);
  });

  it('a liftDeclaration/liftBody call wrapping a readFileSync-derived constant resolves its target', () => {
    assert.deepEqual(resolve("liftDeclaration(SESSION_SRC, 'function f(')", `const SESSION_SRC = ${RFS('session.js')};`), ['public/session.js']);
  });

  it('a parameterized loader\'s call-site argument resolves through paramEvidenceAliases (the v6-workspace-tabs-and-isolation-3465.test.js shape)', () => {
    const text = `const SHELL_SRC = ${RFS('v6-shell.js')};\nfunction load(src) { return src; }\nload(SHELL_SRC);`;
    const rhsOf = audit.assignmentsOf(text);
    const masked = graphLib.mask(text);
    for (const [param, argText] of audit.paramEvidenceAliases(text, masked)) if (!rhsOf.has(param)) rhsOf.set(param, argText);
    const roots = graphLib.rootConstants(text, masked, TESTFILE);
    roots.set('__dirname', path.dirname(TESTFILE));
    const found = audit.resolveLiftedTargets('src', rhsOf, roots, ROOT, new Set(), { calls: 0 }, 0);
    assert.deepEqual([...found].map((p) => path.relative(ROOT, p)), ['public/v6-shell.js']);
  });

  it('negative: a string literal merely containing an identifier\'s name proves nothing', () => {
    assert.deepEqual(resolve("'SESSION_SRC'", `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('negative: an identifier used as an object-key, not a value, proves nothing', () => {
    assert.deepEqual(resolve("{ SESSION_SRC: 'unrelated' }", `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('negative: an identifier present only as an unused sibling object member proves nothing', () => {
    assert.deepEqual(resolve("{ a: SESSION_SRC, b: 'realThing' }.b", `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('negative: an identifier inside an unselected ternary branch proves nothing', () => {
    assert.deepEqual(resolve('false ? SESSION_SRC : \'x\'', `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('negative: a property access on an unrelated base object proves nothing', () => {
    assert.deepEqual(resolve('obj.SESSION_SRC', `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('negative: an identifier\'s name appearing only inside a comment proves nothing', () => {
    assert.deepEqual(resolve("/* SESSION_SRC */ 'y'", `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('negative: an unrelated method-chain expression with no lift/readFileSync call anywhere proves nothing (the account-self-service-ui.test.js extract() wrapper shape)', () => {
    assert.deepEqual(resolve("fns.map((f) => extract(SESSION_SRC, f)).join('\\n')", `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('negative: readFileSync-looking text inside a string literal argument is not a real call', () => {
    assert.deepEqual(resolve("'calls readFileSync(oops) here'", `const SESSION_SRC = ${RFS('session.js')};`), []);
  });

  it('property access on one member of a multi-member object literal credits only that member, never its siblings (the error-string-parity.test.js SRC.ui shape)', () => {
    const assignText = `const SRC = { session: ${RFS('session.js')}, ui: ${RFS('ui.js')}, landing: ${RFS('landing.js')} };`;
    assert.deepEqual(resolve('SRC.ui', assignText), ['public/ui.js']);
  });

  it('negative: property access naming a key the object literal does not have fails closed', () => {
    const assignText = `const SRC = { session: ${RFS('session.js')}, ui: ${RFS('ui.js')} };`;
    assert.deepEqual(resolve('SRC.missing', assignText), []);
  });

  it('negative: a nested object literal\'s same-named key one level deeper does not satisfy a depth-1 property lookup', () => {
    const assignText = `const SRC = { session: ${RFS('session.js')}, wrapper: { ui: ${RFS('ui.js')} } };`;
    assert.deepEqual(resolve('SRC.ui', assignText), []);
  });

  it('negative: a direct readFileSync call inside an unselected conditional branch proves nothing', () => {
    assert.deepEqual(resolve("false ? RAW : 'x'", `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: a direct readFileSync call as an unused object member proves nothing', () => {
    assert.deepEqual(resolve("{ a: RAW, b: 'realThing' }.b", `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: .includes() is not an accepted method and refuses outright', () => {
    assert.deepEqual(resolve("RAW.includes('x')", `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: .indexOf() is not an accepted method and refuses outright', () => {
    assert.deepEqual(resolve("RAW.indexOf('x')", `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: .match() is not an accepted method and refuses outright', () => {
    assert.deepEqual(resolve('RAW.match(/x/)', `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: a custom/unknown method name is not accepted and refuses outright', () => {
    assert.deepEqual(resolve('RAW.customTransform()', `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: .replace() with any argument pair other than the one named form refuses outright', () => {
    assert.deepEqual(resolve("RAW.replace('a','b')", `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: .slice(0, 0) is empty-string-producing and not accepted -- refuses, no fallback', () => {
    assert.deepEqual(resolve('RAW.slice(0, 0)', `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: .slice() with equal dynamic boundaries (indexOf results that happen to match) is not accepted -- refuses', () => {
    assert.deepEqual(resolve("RAW.slice(RAW.indexOf('x'), RAW.indexOf('x'))", `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: .slice(start, end) with any arguments at all is not accepted, even plausible-looking ones -- refuses, no fallback', () => {
    assert.deepEqual(resolve('RAW.slice(10, 200)', `const RAW = ${RFS('session.js')};`), []);
  });

  it('negative: exact no-argument .slice() is also not accepted (the corpus never uses this form on a source constant, so no exception is carved for it)', () => {
    assert.deepEqual(resolve('RAW.slice()', `const RAW = ${RFS('session.js')};`), []);
  });

  it('depth and total-call budget bound a pathological expression without hanging (run directly against the real account-self-service-ui.test.js vm.runInContext argument)', () => {
    const realArg = "`${fns.map((f) => extract(SESSION_SRC, f)).join('\\n')}\\n`";
    const assignText = `const SESSION_SRC = ${RFS('session.js')};\nconst fns = ['a', 'b'];\nfunction extract(src, name) { return liftDeclaration(src, 'function ' + name + '('); }`;
    const start = Date.now();
    const result = resolve(realArg, assignText);
    assert.ok(Date.now() - start < 1000, 'must not hang');
    assert.deepEqual(result, []); // extract()'s own liftDeclaration call is buried inside a .map() callback, never a recognized exact position
  });
});

describe('provenTargetsOf -- sink-reaching proof, not mere lift-call existence (PRR-A R2 Round 6, #3490, 2026-12-05)', () => {
  const TESTFILE2 = path.join(ROOT, 'test', 'fixture2.test.js');
  const RFS2 = (file) => `fs.readFileSync(path.join(__dirname, '..', 'public', '${file}'), 'utf8')`;

  /** Every target `bodyLines`' lift/vm/new-Function evidence provably executes. */
  function proven(bodyLines) {
    const text = bodyLines.join('\n');
    const masked = graphLib.mask(text);
    const found = audit.provenTargetsOf(TESTFILE2, text, masked, [], ROOT);
    return [...found].map((p) => path.relative(ROOT, p)).sort();
  }

  it('negative: a discarded liftDeclaration result (extraction with no execution) proves nothing', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "liftDeclaration(UI_SRC, 'function someFunc(');"
    ]), []);
  });

  it('negative: a liftBody result assigned but never passed to any sink proves nothing', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "const body = liftBody(UI_SRC, 'function someFunc(');"
    ]), []);
  });

  it('negative: obj.liftBody (a receiver-qualified call, not the bare helper) proves nothing -- not a recognized call form', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "obj.liftBody(UI_SRC, 'function someFunc(');"
    ]), []);
  });

  it('positive: vm.runInContext fed liftDeclaration directly (direct nesting, baseline case)', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "vm.runInContext(liftDeclaration(UI_SRC, 'function f('), ctx);"
    ]), ['public/ui.js']);
  });

  it('positive: a liftDeclaration result aliased through a variable, then fed to vm.runInContext (one-hop indirection)', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "const src = liftDeclaration(UI_SRC, 'function f(');",
      'vm.runInContext(src, ctx);'
    ]), ['public/ui.js']);
  });

  it('positive: new Function(...) immediately invoked with a template-literal body interpolating liftDeclaration (the dominant real corpus shape)', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "new Function(`${liftDeclaration(UI_SRC, 'function f(')}\\nreturn f;`)();"
    ]), ['public/ui.js']);
  });

  it('positive: new Function(...) assigned to a variable, invoked later within the same function body (the master-control-bar.test.js loadX() shape)', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      'function loadIt() {',
      "  return new Function(`${liftDeclaration(UI_SRC, 'function f(')}\\nreturn f;`)();",
      '}',
      'loadIt();'
    ]), ['public/ui.js']);
  });

  it('negative: new Function(...) constructed but never invoked anywhere -- compilation only, same standard as vm.Script', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "const factory = new Function(`${liftDeclaration(UI_SRC, 'function f(')}\\nreturn f;`);"
    ]), []);
  });

  it('positive: new Function with spread param names and spread call args, immediately invoked (the project-rules-modal.test.js build() shape)', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "const names = ['a', 'b'];",
      "const build = (sig, decl) => new Function(...names, `return ${sig} ${liftBody(UI_SRC, decl)};`)(...names.map((n) => n));"
    ]), ['public/ui.js']);
  });

  it('mixed-target: one target proven via a real sink, a different target read by regex only -- the original PRR-A R1 finding shape', () => {
    assert.deepEqual(proven([
      `const SESSION_SRC = ${RFS2('session.js')};`,
      `const UI_SRC = ${RFS2('ui.js')};`,
      "vm.runInContext(liftDeclaration(SESSION_SRC, 'function s('), ctx);",
      'assert.match(UI_SRC, /function u/);'
    ]), ['public/session.js']);
  });

  it('indirect/dynamic: a lift call buried inside a .map() callback feeding new Function -- opaque, refuses (the account-self-service-ui.test.js extract() precedent)', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      "const fns = ['a', 'b'];",
      "const body = fns.map((f) => liftDeclaration(UI_SRC, 'function ' + f + '(')).join('\\n');",
      'new Function(body)();'
    ]), []);
  });

  it('regression: two DIFFERENT it() blocks each declare a same-named local (`loader`) wrapping a different target -- both must prove, neither collapsed by a file-wide name map (the terminal-touch-scroll.test.js / terminal-drag-copy.test.js real shape)', () => {
    assert.deepEqual(proven([
      `const SESSION_SRC = ${RFS2('session.js')};`,
      `const UI_SRC = ${RFS2('ui.js')};`,
      "it('session', () => {",
      "  const loader = new Function(`${liftDeclaration(SESSION_SRC, 'function s(')}\\nreturn s;`);",
      '  const s = loader();',
      '});',
      "it('ui', () => {",
      "  const loader = new Function(`${liftDeclaration(UI_SRC, 'function u(')}\\nreturn u;`);",
      '  const u = loader();',
      '});'
    ]), ['public/session.js', 'public/ui.js']);
  });

  it('Arc Round 6 amendment #1 required regression: the SAME local identifier in two ORDINARY helper functions -- one invoked within its own body, one dead -- unrelated helper scopes must not lend proof to each other', () => {
    assert.deepEqual(proven([
      `const SESSION_SRC = ${RFS2('session.js')};`,
      `const UI_SRC = ${RFS2('ui.js')};`,
      'function helperInvoked() {',
      "  const loader = new Function(`${liftDeclaration(SESSION_SRC, 'function s(')}\\nreturn s;`);",
      '  return loader();',
      '}',
      'function helperDead() {',
      "  const loader = new Function(`${liftDeclaration(UI_SRC, 'function u(')}\\nreturn u;`);",
      '  // loader is never called here',
      '}',
      'helperInvoked();'
    ]), ['public/session.js']);
  });

  it('lexical-scope: a plain if-block nested inside a function is transparent -- a call site outside the if-block but still within the same function must still prove', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      'function helper(cond) {',
      '  if (cond) {',
      "    const loader = new Function(`${liftDeclaration(UI_SRC, 'function u(')}\\nreturn u;`);",
      '    return loader();',
      '  }',
      '}',
      'helper(true);'
    ]), ['public/ui.js']);
  });

  it('lexical-scope: a call site in a SIBLING nested function must not lend proof across function boundaries, even though both share an outer enclosing function', () => {
    assert.deepEqual(proven([
      `const UI_SRC = ${RFS2('ui.js')};`,
      'function outer() {',
      '  function inner1() {',
      "    const loader = new Function(`${liftDeclaration(UI_SRC, 'function u(')}\\nreturn u;`);",
      '  }',
      '  function inner2() {',
      '    return loader();',
      '  }',
      '  inner1(); inner2();',
      '}',
      'outer();'
    ]), []);
  });
});

describe('triage: per-target proof, not file-wide (PRR-A R2 remediation, Arc Round 1-5/6 rulings, #3490, 2026-12-05)', () => {
  function tinyRepo(files) {
    const abs = new Map(Object.entries(files).map(([r, t]) => [path.join(ROOT, r), t]));
    const dirs = new Set([ROOT]);
    for (const f of abs.keys()) { let d = path.dirname(f); while (d !== ROOT) { dirs.add(d); d = path.dirname(d); } }
    const graphIo = { root: ROOT, readFile: (f) => abs.get(f), isFile: (f) => abs.has(f), isDir: (f) => dirs.has(f) };
    const tests = [...abs.keys()].filter((f) => f.endsWith('.test.js')).sort();
    return { root: ROOT, tests, graphIo };
  }

  it('a test file proving only SOME of its public/*.js targets classifies regex, not lift', () => {
    const files = {
      'public/session.js': 'function s() {}',
      'public/ui.js': 'function u() {}',
      'test/helpers/lift.js': 'module.exports = {};',
      'test/mixed.test.js': [
        HEAD,
        "const vm = require('node:vm');",
        "const { liftDeclaration } = require('./helpers/lift');",
        "const SESSION_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');",
        "const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
        "vm.runInContext(liftDeclaration(SESSION_SRC, 'function s('), ctx);", // reaches a real sink -- proves session.js
        'assert.match(UI_SRC, /function u/);' // ui.js is read but never reaches any sink
      ].join('\n')
    };
    const result = audit.triage(tinyRepo(files));
    const reader = result.readers.find((r) => r.file === 'test/mixed.test.js');
    assert.equal(reader.cls, 'regex');
    assert.deepEqual(reader.unproven, ['public/ui.js']);
  });

  it('a test file proving EVERY one of its public/*.js targets still classifies lift (no regression for a fully-proven file)', () => {
    const files = {
      'public/session.js': 'function s() {}',
      'public/ui.js': 'function u() {}',
      'test/helpers/lift.js': 'module.exports = {};',
      'test/full.test.js': [
        HEAD,
        "const vm = require('node:vm');",
        "const { liftDeclaration } = require('./helpers/lift');",
        "const SESSION_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');",
        "const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'ui.js'), 'utf8');",
        "vm.runInContext(liftDeclaration(SESSION_SRC, 'function s('), ctx);",
        "vm.runInContext(liftDeclaration(UI_SRC, 'function u('), ctx);"
      ].join('\n')
    };
    const result = audit.triage(tinyRepo(files));
    const reader = result.readers.find((r) => r.file === 'test/full.test.js');
    assert.equal(reader.cls, 'lift');
    assert.deepEqual(reader.unproven, []);
  });

  it('a discarded liftDeclaration result (extraction with no execution) does NOT prove its target -- the exact PRR-A R2 Round 6 P2 #1 finding, reproduced at the triage() level', () => {
    const files = {
      'public/session.js': 'function s() {}',
      'test/helpers/lift.js': 'module.exports = {};',
      'test/discarded.test.js': [
        HEAD,
        "const { liftDeclaration } = require('./helpers/lift');",
        "const SESSION_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');",
        "liftDeclaration(SESSION_SRC, 'function s(');", // extraction only -- its return value is discarded, never reaches a sink
        'assert.match(SESSION_SRC, /function s/);'
      ].join('\n')
    };
    const result = audit.triage(tinyRepo(files));
    const reader = result.readers.find((r) => r.file === 'test/discarded.test.js');
    assert.equal(reader.cls, 'regex');
    assert.deepEqual(reader.unproven, ['public/session.js']);
  });

  it('a test file with zero lift evidence anywhere stays regex with an EMPTY unproven list (not every public target it reads)', () => {
    const files = {
      'public/session.js': 'function s() {}',
      'test/pureregex.test.js': [
        HEAD,
        "const SESSION_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'session.js'), 'utf8');",
        'assert.match(SESSION_SRC, /function s/);'
      ].join('\n')
    };
    const result = audit.triage(tinyRepo(files));
    const reader = result.readers.find((r) => r.file === 'test/pureregex.test.js');
    assert.equal(reader.cls, 'regex');
    assert.deepEqual(reader.unproven, []);
  });
});

describe('main', () => {
  it('prints every class with its per-tier counts and the opaque reads per file, exit 0', () => {
    const out = sink();
    const ledger = { small: [], medium: ['test/self.test.js'], large: ['test/spawn.test.js'] };
    assert.equal(audit.main([], { stdout: out, ...repo(), ledger }), 0);
    const text = out.text();
    assert.match(text, /^source-reader triage: 12 test file\(s\) .* \(small 0, medium 1, large 1, not in the ledger 10\); 2 read\(s\) in 2 file\(s\) are opaque/m);
    assert.match(text, /^guard .*: 2 \(/m);
    assert.match(text, /^lift .*: 1 \(/m);
    assert.match(text, /^regex-of-behaviour .*: 9 \(/m);
    assert.match(text, /^ {2}self: .*: 2 \(small 0, medium 1, large 1\)$/m);
    assert.match(text, /^ {2}test\/sweep\.test\.js: lib\/ \(sweep\)$/m);
    assert.match(text, /^ {4}test\/none\.test\.js: public\/app\.js \[unloaded: public\/app\.js\]$/m);
    assert.match(text, /^ {2}test\/opaque\.test\.js: 1 \(line 4\)$/m);
  });

  it('refuses any argument, exit 1', () => {
    const out = sink();
    assert.equal(audit.main(['--check'], { stdout: out }), 1);
    assert.equal(out.text(), 'usage: audit-source-readers.js\n');
  });
});
