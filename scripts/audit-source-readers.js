#!/usr/bin/env node
'use strict';

/**
 * The source-reader triage: which test files read product source as text,
 * and which of those duplicate what a runtime test already loads (#2498 W4-05).
 *
 * A SOURCE READ is a `readFileSync` / `readFile` call on the file system
 * (bare, as a destructured name; on any name the test binds to `fs`,
 * `node:fs` or their `promises`, `.promises` included; or on an inline
 * `require('node:fs')`) whose first argument names a path under `server.js`,
 * `lib/`, `public/`, `bin/` or `scripts/`, read with the walker's own
 * resolution (`scripts/_require-graph.js`): a literal, a `path.join` /
 * `path.resolve` (or an inline `require('node:path').join`) of a root
 * constant and literal segments, a `require.resolve('./…')`, or a constant
 * the file defines that way. A read call on any other receiver is opaque. A read whose path ends in a run-time segment
 * (`path.join(LIB, name)`, or a helper `pub(f)` joining a directory with its
 * argument) reads from a DIRECTORY; its targets are the product files the
 * same test names under that directory, by a path or by a string literal
 * that is a file name there (`pub('app.js')`), and when it names none, the
 * read is a SWEEP of the directory (the root itself is not source: a read
 * from it that names no source file is not a source read). A read the walker cannot resolve (a
 * variable, a call) is OPAQUE: counted per file, never classified. Most are
 * temporary files and fixtures; any could be a source read.
 *
 * Every reader falls in one class, first match wins:
 *   - LIFT: it requires `test/helpers/lift.js` (brace-matched extraction),
 *     `test/_api-helper-globals.js` (a `vm.runInContext` load of the whole
 *     file), a `public/*.js` file directly (its IIFE binds to `globalThis`
 *     when `window` is absent, so a plain `require()` runs it), or
 *     `node:vm`/`vm` directly WITH EVIDENCE an actual execution sink —
 *     `vm.runInContext`/`vm.runInNewContext`, or a `new vm.Script(code)`
 *     instance whose OWN variable later has `.runInContext(`/
 *     `.runInNewContext(`/`.runInThisContext(` called on it — runs code
 *     tracing to a `liftDeclaration(`/`liftBody(` call or a
 *     `readFileSync(`-derived variable (`vmExecutesShippedSource`). A bare
 *     `require('vm')` alone, or `vm.createContext` alone (sandbox setup,
 *     never execution), is NOT evidence, and a `Script` built but never
 *     run on one of those three methods is compilation only (PRR-A R1 P2,
 *     #3490, both rounds 2026-12-04). Any of the recognized sinks RUNS a
 *     shipped function from its text rather than asserting about the text
 *     itself. Kept: it is how `public/` is tested in node.
 *   - REGEX-OF-BEHAVIOUR: it reads at least one named product code file (a
 *     `.js` file, or a `bin/` command, which is node with no extension).
 *     Split by RUNTIME PROOF, read from the require graph of every test file
 *     (and every `bin/` or `scripts/` entry a test names but does not read,
 *     which it spawns): SELF when the test itself loads every code file it
 *     reads, OTHER when some test loads each of them, NONE when some file it
 *     reads no test loads. SELF and OTHER are the candidates whose text
 *     assertions may duplicate a runtime test; NONE is a candidate for a
 *     runtime test (a require, or a lift for `public/`). A `public/` file is
 *     never counted as loaded: node runs it only through the lift helper,
 *     whose file argument this audit does not resolve.
 *   - GUARD: everything else, its reads all sweeps or non-JavaScript files
 *     (markup, styles, shell). It asserts a property of the text itself, which
 *     no runtime test can. Kept.
 *
 * Loading a module is not proving the behaviour a regex asserts about it, so
 * every class is a candidate list for a consolidation wave to read, never a
 * verdict (D4: no test is retired without its batch's acceptance).
 *
 * Usage: node scripts/audit-source-readers.js
 */

const path = require('node:path');

const graphLib = require('./_require-graph');
const tiers = require('./test-tiers');

const ROOT = graphLib.ROOT;

/** The product directories (and one file) whose text a source read reads. */
const SOURCE_ROOTS = Object.freeze(['server.js', 'lib', 'public', 'bin', 'scripts']);

/** A read call, on any receiver or none; the walker's mask keeps it from matching inside a string or comment. */
const READ_CALL = /(?<![\w$])(?:readFileSync|readFile)\s*\(/g;

/** The module names that are the file system (a binding to one of them is a reader's `fs`). */
const FS_MODULES = Object.freeze(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);

/**
 * The receiver a read call is made on, read backwards from the method name:
 * none (`readFileSync(…)`, destructured), an identifier (`fs.`, `fsMod.`,
 * `fsp.`, each optionally `.promises.`), or an inline `require('…').`.
 *
 * @param {string} masked - The masked source
 * @param {string} text - The original source
 * @param {number} at - Offset of the method name
 * @returns {{kind: 'none'}|{kind: 'id', id: string}|{kind: 'require', request: string}|{kind: 'other'}}
 */
function receiverOf(masked, text, at) {
  const before = masked.slice(Math.max(0, at - 200), at);
  if (!/\.\s*$/.test(before)) return { kind: 'none' };
  const req = /require\(\s*(['"])[^'"]*\1\s*\)(?:\s*\.\s*promises)?\s*\.\s*$/.exec(before);
  if (req) {
    const start = at - before.length + req.index;
    const lit = /require\(\s*(['"])((?:\\.|(?!\1).)*)\1/.exec(text.slice(start, at));
    return { kind: 'require', request: lit ? lit[2] : '' };
  }
  const id = /(?<![\w$.])([A-Za-z_$][\w$]*)(?:\s*\.\s*promises)?\s*\.\s*$/.exec(before);
  return id ? { kind: 'id', id: id[1] } : { kind: 'other' };
}

/**
 * A read's path argument with the inline spellings of `path` normalized, so
 * the walker's join resolution reads `require('node:path').join(…)` too.
 *
 * @param {string} arg - The argument's source text
 * @returns {string}
 */
function normalizePathCall(arg) {
  return arg.replace(/^require\(\s*(['"])(?:node:)?path\1\s*\)\s*\.\s*(join|resolve)\s*\(/, 'path.$2(');
}

/**
 * Whether an absolute path is product source, or the repository root itself
 * (a helper joining the root with a relative path reads from all of it).
 *
 * @param {string} abs
 * @param {string} root
 * @returns {boolean}
 */
function isSource(abs, root) {
  if (abs === root) return true;
  return SOURCE_ROOTS.some((s) => { const p = path.join(root, s); return abs === p || abs.startsWith(p + path.sep); });
}

/**
 * Whether a source file is code node runs: a `.js` file, or a `bin/` command
 * (node scripts with no extension).
 *
 * @param {string} abs
 * @param {string} root
 * @returns {boolean}
 */
function isCode(abs, root) {
  return abs.endsWith('.js') || abs.startsWith(path.join(root, 'bin') + path.sep);
}

/**
 * Every identifier this file's text assigns, directly or derived through a
 * `path.join`/`path.resolve` of another such identifier, from a temp-repo
 * fixture constructor: `fs.mkdtempSync(` (the standard scratch-dir pattern)
 * or `initRepo(` (`test/_temp-repo.js`'s fixture-repo constructor, itself
 * built on mkdtemp). Both hand back a throwaway directory a test populates
 * with its OWN fixture files, which can share a real source file's exact
 * name (`server.js`, `package.json`) with none of its content. The
 * assignment need not be a declaration (`let root;` then `root = ...` later
 * is the common shape here) — any `id = <expr>` counts.
 *
 * @param {string} text - The file's full source.
 * @returns {Set<string>}
 */
function tempRepoRoots(text) {
  const assign = /\b([A-Za-z_$][\w$]*)\s*=\s*(?!=)([^;]+);/g;
  const rhsOf = new Map();
  let m;
  while ((m = assign.exec(text)) !== null) if (!rhsOf.has(m[1])) rhsOf.set(m[1], m[2]);
  const found = new Set();
  for (const [id, rhs] of rhsOf) if (/\b(?:mkdtempSync|initRepo)\s*\(/.test(rhs)) found.add(id);
  for (let pass = 0; pass < 3; pass++) {
    for (const [id, rhs] of rhsOf) {
      if (found.has(id)) continue;
      const join = /^path\.(?:join|resolve)\(\s*([A-Za-z_$][\w$]*)\b/.exec(rhs);
      if (join && found.has(join[1])) found.add(id);
    }
  }
  return found;
}

/**
 * Whether a `path.join()`/`path.resolve()` first argument names a temp-repo
 * fixture root. @see tempRepoRoots
 * @param {string} id - The argument, as source text.
 * @param {string} text - The file's full source.
 * @returns {boolean}
 */
function isTempRepoRoot(id, text) {
  if (!/^[A-Za-z_$][\w$]*$/.test(id)) return false; // not a bare identifier
  return tempRepoRoots(text).has(id);
}

/**
 * A `vm.runInContext(`/`vm.runInNewContext(` call — the two MODULE-LEVEL
 * execution sinks `node:vm` offers (every use in this suite binds the
 * module to the literal name `vm`). Deliberately excludes
 * `vm.createContext(` — it only builds the sandbox OBJECT a sink later
 * runs code against; it never executes anything itself, so it is not an
 * execution sink no matter what it is fed (PRR-A R1 P2 remediation Round
 * 2, #3490, 2026-12-04: Round 1 wrongly treated it as one). A bare `new
 * vm.Script(code)` is COMPILATION, not execution either — handled
 * separately by `scriptRunEvidence`, which requires a later run-method
 * call on that SAME instance before its constructor code counts.
 */
const VM_EXEC_CALL = /\bvm\.(?:runInContext|runInNewContext)\s*\(/g;

/** `new vm.Script(` — compilation only; paired with a later run call by `scriptRunEvidence`. */
const SCRIPT_CTOR = /\bnew\s+vm\.Script\s*\(/g;

/** A `.runInContext(`/`.runInNewContext(`/`.runInThisContext(` instance method call, any receiver. */
const SCRIPT_RUN_METHOD = /\b([A-Za-z_$][\w$]*)\s*\.\s*(?:runInContext|runInNewContext|runInThisContext)\s*\(/g;

/**
 * Whether a candidate expression is EVIDENCE that shipped product source
 * (or a function extracted from it) is the code a `vm` call actually runs:
 * a `liftDeclaration(`/`liftBody(` call, or a `readFileSync(` call — either
 * directly in the expression, or one level of bare-identifier indirection
 * through `rhsOf` (the same variable this file's own assignment binds it
 * to). A bare `require('vm')` with no such call, or a `vm` call fed a
 * literal/unrelated expression, is NOT evidence (PRR-A R1 P2, #3490,
 * 2026-12-04: a generic module import is not proof of execution).
 *
 * @param {string} expr - The vm call's first-argument text (or similar).
 * @param {Map<string, string>} rhsOf - identifier → its own RHS text, from `assignmentsOf`.
 * @param {Set<string>} [seen] - Identifiers already followed, so a chain of
 *   derivations (`SETUP_JS_SRC = RAW_SRC.replace(...)`, `RAW_SRC =
 *   fs.readFileSync(...)` — `test/auth2-wizard-admin.test.js`'s own shape)
 *   terminates rather than looping.
 * @returns {boolean}
 */
function looksLikeLiftedSource(expr, rhsOf, seen = new Set()) {
  const EVIDENCE = /\b(?:liftDeclaration|liftBody|readFileSync)\s*\(/;
  if (EVIDENCE.test(expr)) return true;
  const trimmed = expr.trim();
  // The expression's own LEADING identifier, even under a `.prop`/`.method(…)`
  // chain (`RAW_SRC.replace(...)`) — not just a bare identifier alone, so a
  // transformation of already-read source still traces back to its read.
  const lead = /^([A-Za-z_$][\w$]*)\b/.exec(trimmed);
  if (lead && rhsOf.has(lead[1]) && !seen.has(lead[1])) {
    seen.add(lead[1]);
    if (looksLikeLiftedSource(rhsOf.get(lead[1]), rhsOf, seen)) return true;
  }
  // A template literal (`` `${fnSrc}\n...` `` — test/landing-wrap-single-
  // flight.test.js's own shape) carries its evidence inside a `${...}`
  // interpolation, not as the literal's own text; check each interpolated
  // expression the same way, recursively.
  if (/^`[\s\S]*`$/.test(trimmed)) {
    const interpolations = [...trimmed.matchAll(/\$\{([^{}]*)\}/g)].map((m) => m[1]);
    if (interpolations.some((part) => looksLikeLiftedSource(part, rhsOf, seen))) return true;
  }
  // A simple `+`-concatenation of several such expressions/identifiers
  // (`test/launch-isolation-override-ui.test.js`'s `sandbox()` builds its
  // injected source this way) — evidence in any one part is evidence for
  // the whole.
  if (expr.includes('+')) {
    return expr.split('+').some((part) => looksLikeLiftedSource(part.trim(), rhsOf, seen));
  }
  return false;
}

/**
 * Every bare identifier this file's text assigns, by its own RHS text (the
 * first assignment seen, declaration or plain `id = expr;`).
 * @param {string} text
 * @returns {Map<string, string>}
 */
function assignmentsOf(text) {
  const assign = /\b([A-Za-z_$][\w$]*)\s*=\s*(?!=)([^;]+);/g;
  const rhsOf = new Map();
  let m;
  while ((m = assign.exec(text)) !== null) if (!rhsOf.has(m[1])) rhsOf.set(m[1], m[2]);
  return rhsOf;
}

/**
 * Every named function declaration's parameter names, each aliased to the
 * `+`-joined text of every argument passed at that position across every
 * call site in the file — so a parameterized loader helper
 * (`function load(src) { ...; vm.runInContext(src, sandbox); }`, called as
 * `load(UI_SRC)`/`load(SHELL_SRC)` — `test/v6-workspace-tabs-and-
 * isolation-3465.test.js`'s own shape) traces a parameter back to the
 * `readFileSync`-derived arguments it was actually called with, the same
 * way `assignmentsOf` traces a plain variable. Simple param lists only (no
 * destructuring, no nested-paren defaults) — this codebase's own loader
 * helpers are always this plain.
 * @param {string} text - The file's full source.
 * @param {string} masked - Its mask.
 * @returns {Map<string, string>}
 */
function paramEvidenceAliases(text, masked) {
  const aliases = new Map();
  const funcDecl = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g;
  let m;
  while ((m = funcDecl.exec(masked)) !== null) {
    const name = m[1];
    const params = m[2].split(',').map((p) => p.trim().split(/[=\s]/)[0]).filter(Boolean);
    if (params.length === 0) continue;
    const callSite = new RegExp(`(?<!function\\s)\\b${name}\\s*\\(`, 'g');
    let c;
    while ((c = callSite.exec(masked)) !== null) {
      const open = c.index + c[0].length - 1;
      const { args } = graphLib.splitArgs(masked, text, open);
      params.forEach((p, i) => {
        if (args[i] === undefined) return;
        aliases.set(p, aliases.has(p) ? `${aliases.get(p)} + ${args[i]}` : args[i]);
      });
    }
  }
  return aliases;
}

/**
 * Whether a `new vm.Script(code)` instance is EVER actually run: its own
 * constructor code is evidence only if the SAME instance (identified by
 * the variable its constructor was assigned to — source-to-instance
 * identity, preserved rather than "a Script exists and a run call exists
 * somewhere") later has `.runInContext(`/`.runInNewContext(`/
 * `.runInThisContext(` called on it. A `Script` built but never run on any
 * of those three is compilation only, never evidence (PRR-A R1 P2
 * remediation Round 2, #3490, 2026-12-04).
 *
 * @param {string} text - The file's full source.
 * @param {string} masked - Its mask.
 * @param {Map<string, string>} rhsOf - identifier → its own RHS text, from `assignmentsOf`.
 * @returns {boolean}
 */
function scriptRunEvidence(text, masked, rhsOf) {
  const byVar = new Map(); // instance variable -> its constructor's code argument
  let m;
  SCRIPT_CTOR.lastIndex = 0;
  while ((m = SCRIPT_CTOR.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const { args } = graphLib.splitArgs(masked, text, open);
    // The variable this specific construction is assigned to, if any
    // (`const script = new vm.Script(...)` or `script = new vm.Script(...)`).
    const before = masked.slice(0, m.index);
    const assign = /\b(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
    if (assign && args.length > 0) byVar.set(assign[1], args[0]);
  }
  if (byVar.size === 0) return false;
  SCRIPT_RUN_METHOD.lastIndex = 0;
  while ((m = SCRIPT_RUN_METHOD.exec(masked)) !== null) {
    const code = byVar.get(m[1]);
    if (code !== undefined && looksLikeLiftedSource(code, rhsOf)) return true;
  }
  return false;
}

/**
 * Whether this file's text shows real evidence that an actual `vm`
 * execution sink — `vm.runInContext`/`vm.runInNewContext`, or a `new
 * vm.Script` instance that is LATER actually run — runs shipped product
 * source. Not merely that `vm`/`node:vm` appears in its require graph
 * (that import proves nothing on its own), and not `vm.createContext`
 * alone (setup, never execution).
 *
 * @param {string} text - The file's full source.
 * @param {string} masked - Its mask.
 * @returns {boolean}
 */
function vmExecutesShippedSource(text, masked) {
  const rhsOf = assignmentsOf(text);
  for (const [param, argText] of paramEvidenceAliases(text, masked)) {
    if (!rhsOf.has(param)) rhsOf.set(param, argText);
  }
  let m;
  VM_EXEC_CALL.lastIndex = 0;
  while ((m = VM_EXEC_CALL.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1; // the match ends in its own opening '('
    const { args } = graphLib.splitArgs(masked, text, open);
    if (args.some((a) => looksLikeLiftedSource(a, rhsOf))) return true;
  }
  return scriptRunEvidence(text, masked, rhsOf);
}

/**
 * The source reads in one test file.
 *
 * @param {ReturnType<typeof graphLib.scanFile>} scan - The walker's scan of the file
 * @param {{readFile: function(string): string, isFile: function(string): boolean, isDir: function(string): boolean, root?: string}} io - The walker's seam
 * @returns {{
 *   files: Array<{line: number, path: string}>, sweeps: Array<{line: number, dir: string}>,
 *   opaque: Array<{line: number, arg: string}>
 * }} Absolute paths; `files` unique by path
 */
function readsOf(scan, io) {
  const root = io.root || ROOT;
  const text = io.readFile(scan.file);
  const masked = scan.masked;
  const roots = graphLib.rootConstants(text, masked, scan.file);
  roots.set('__dirname', path.dirname(scan.file));
  const starts = graphLib.lineStarts(text);
  const files = new Map();
  const dirs = [];
  const opaque = [];
  // The names this file gives the file-system module: a read on any other
  // receiver may be a read, but this audit cannot say, so it is opaque.
  const fsNames = new Set(scan.requires.filter((q) => q.kind === 'bare' && FS_MODULES.includes(q.request) && q.binding && q.binding.kind === 'namespace').map((q) => q.binding.id));
  const shown = (a) => (a.length > 60 ? `${a.slice(0, 57)}...` : a);
  let m;
  READ_CALL.lastIndex = 0;
  while ((m = READ_CALL.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const { args } = graphLib.splitArgs(masked, text, open);
    if (args.length === 0) continue;
    const line = graphLib.lineOf(starts, m.index);
    const recv = receiverOf(masked, text, m.index);
    const onFs = recv.kind === 'none' || (recv.kind === 'id' && fsNames.has(recv.id)) || (recv.kind === 'require' && FS_MODULES.includes(recv.request));
    if (!onFs) { opaque.push({ line, arg: `${recv.kind === 'id' ? recv.id : '(expression)'}.${m[0].replace(/\s*\($/, '')}(…)` }); continue; }
    const a = normalizePathCall(args[0]);
    let r = null;
    const lit = graphLib.literalOf(a);
    const join = /^path\.(?:join|resolve)\(/.exec(a);
    const resolveReq = /^require\.resolve\(\s*(['"])((?:\\.|(?!\1).)*)\1\s*\)$/.exec(a);
    let joinArgs = null;
    if (lit !== null) {
      r = { resolved: path.resolve(root, lit), bounded: true }; // tests run from the root, so a relative read is root-relative
    } else if (join) {
      joinArgs = graphLib.splitArgs(graphLib.mask(a), a, join[0].length - 1).args;
      r = graphLib.resolveJoin(joinArgs, roots);
    } else if (resolveReq && /^\.\.?\//.test(resolveReq[2])) {
      const f = graphLib.resolveFile(path.resolve(path.dirname(scan.file), resolveReq[2]), io);
      if (f) r = { resolved: f, bounded: true };
    } else if (roots.has(a)) {
      r = { resolved: roots.get(a), bounded: !io.isDir(roots.get(a)) };
    }
    if (!r) {
      // A path.join() whose first segment is a temp-repo fixture root (a
      // mkdtemp'd scratch dir, or a path initRepo() handed back) reads a
      // FIXTURE under a name that happens to match a real source file
      // (`path.join(work, 'server.js')` inside a throwaway git repo) — never
      // product source, so it is excluded outright rather than left to swell
      // the opaque count as if it were a genuine ambiguity worth a look.
      if (!(joinArgs && joinArgs.length > 0 && isTempRepoRoot(joinArgs[0], text))) {
        opaque.push({ line, arg: shown(args[0]) });
      }
      continue;
    }
    if (!isSource(r.resolved, root)) continue;
    if (r.bounded) { if (!files.has(r.resolved)) files.set(r.resolved, { line, path: r.resolved }); } else dirs.push({ line, dir: r.resolved });
  }
  // A directory read takes its targets from the product files this test names
  // under that directory: by a path the walker resolved, or by a string
  // literal that is a file name under it (`pub('app.js')` for a helper
  // joining `public/` with its argument). A test that names none reads the
  // directory by names built at run time, which is a sweep.
  const required = new Set(scan.requires.map((q) => q.resolved).filter(Boolean));
  const literals = new Map();
  const str = /(['"])((?:\\.|(?!\1).)*)\1/g;
  while ((m = str.exec(text)) !== null) {
    if (masked[m.index] !== m[1] || !/^[\w@-][\w.@/-]*\.\w+$/.test(m[2])) continue; // a quote inside a comment or another literal; or not a file name
    if (!literals.has(m[2])) literals.set(m[2], graphLib.lineOf(starts, m.index));
  }
  const sweeps = [];
  for (const d of dirs) {
    const named = scan.paths.filter((p) => p.bounded && p.resolved.startsWith(d.dir + path.sep) && isSource(p.resolved, root) && !required.has(p.resolved));
    for (const [lit, line] of literals) {
      const abs = path.join(d.dir, lit);
      if (abs.startsWith(d.dir + path.sep) && isSource(abs, root) && io.isFile(abs) && !required.has(abs)) named.push({ line, resolved: abs });
    }
    if (named.length === 0) {
      // The root is not source, only the directories under it: a read from
      // it that names no source file reads something else (a doc, the log).
      if (d.dir !== root) sweeps.push(d);
      continue;
    }
    for (const p of named) if (!files.has(p.resolved)) files.set(p.resolved, { line: p.line, path: p.resolved });
  }
  return { files: [...files.values()].sort((x, y) => (x.path < y.path ? -1 : 1)), sweeps, opaque };
}

/**
 * The files some test loads at run time: the require closure of every test
 * file, plus the closure of every `bin/` or `scripts/` file a test names by
 * path without reading it (it is spawned). A `public/` file is never in it.
 *
 * @param {Map<string, ReturnType<typeof graphLib.scanFile>>} graph - From `buildGraph`
 * @param {string[]} tests - Absolute test paths
 * @param {Map<string, Set<string>>} readBy - Test → the files it reads as text
 * @param {string} root
 * @returns {{all: Set<string>, byTest: Map<string, Set<string>>}} `byTest` each test's own closure
 */
function runtimeLoads(graph, tests, readBy, root) {
  const closure = (start) => {
    const seen = new Set();
    const stack = [...start];
    while (stack.length > 0) {
      const f = stack.pop();
      if (seen.has(f)) continue;
      seen.add(f);
      const scan = graph.get(f);
      if (scan) for (const r of scan.requires) if (r.resolved) stack.push(r.resolved);
    }
    return seen;
  };
  const entry = new RegExp(`^${escapeRegExp(path.join(root, 'bin'))}/|^${escapeRegExp(path.join(root, 'scripts'))}/[^/]+\\.js$`);
  const all = new Set();
  const byTest = new Map();
  for (const t of tests) {
    const scan = graph.get(t);
    const reads = readBy.get(t) || new Set();
    const spawned = scan ? scan.paths.filter((p) => p.bounded && entry.test(p.resolved) && !reads.has(p.resolved)).map((p) => p.resolved) : [];
    const own = closure([t, ...spawned]);
    byTest.set(t, own);
    for (const f of own) all.add(f);
  }
  const publicDir = path.join(root, 'public') + path.sep;
  for (const set of [all, ...byTest.values()]) for (const f of [...set]) if (f.startsWith(publicDir)) set.delete(f);
  return { all, byTest };
}

/**
 * Escape a string for a regular expression.
 *
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Triage every test file.
 *
 * @param {{root: string, tests: string[], graphIo: object, tierOf?: Map<string, string>}} ctx -
 *   `tests` absolute; `tierOf` repo-relative test → tier, for the per-tier counts
 * @returns {{
 *   readers: Array<{file: string, tier: string|null, cls: 'lift'|'regex'|'guard', proof: 'self'|'other'|'none'|null,
 *     reads: string[], unloaded: string[], sweeps: string[]}>,
 *   opaque: Array<{file: string, line: number, arg: string}>
 * }} Paths repo-relative, sorted
 */
function triage(ctx) {
  const root = ctx.root;
  const rel = (abs) => path.relative(root, abs) || '.';
  const graph = graphLib.buildGraph(ctx.tests, ctx.graphIo);
  const lift = path.join(root, 'test', 'helpers', 'lift.js');
  const apiHelperGlobals = path.join(root, 'test', '_api-helper-globals.js');
  const found = new Map();
  const readBy = new Map();
  const opaque = [];
  for (const t of ctx.tests) {
    const scan = graph.get(t);
    if (!scan) continue;
    const r = readsOf(scan, ctx.graphIo);
    found.set(t, r);
    readBy.set(t, new Set(r.files.map((f) => f.path)));
    for (const o of r.opaque) opaque.push({ file: rel(t), line: o.line, arg: o.arg });
  }
  const loads = runtimeLoads(graph, ctx.tests, readBy, root);
  const readers = [];
  for (const t of ctx.tests) {
    const r = found.get(t);
    if (!r) continue;
    // LIFT also covers running a shipped file through `test/_api-helper-
    // globals.js`'s own whole-file `vm.runInContext` load, a direct
    // `node:vm` use that itself shows evidence of running lifted/read
    // product source (never a bare `require('vm')` alone — PRR-A R1 P2,
    // #3490, 2026-12-04: a generic module import proves nothing about what
    // it actually executes), or a DIRECT `require('../public/x.js')`
    // (`test/terminal-tap-link.test.js`'s own convention: `public/*.js`'s
    // IIFE binds to `globalThis` when `window` is absent, so plain
    // `require()` executes the real functions). All run the real code
    // rather than asserting about its source text (#3490).
    const reqs = graph.get(t).requires;
    const usesBareVm = reqs.some((q) => q.kind === 'bare' && (q.request === 'vm' || q.request === 'node:vm'));
    let vmProven = false;
    if (usesBareVm) {
      const text = ctx.graphIo.readFile(t);
      vmProven = vmExecutesShippedSource(text, graphLib.mask(text));
    }
    const lifts = reqs.some((q) => q.resolved === lift || q.resolved === apiHelperGlobals
      || (q.resolved && q.resolved.startsWith(path.join(root, 'public') + path.sep)))
      || vmProven;
    if (!lifts && r.files.length === 0 && r.sweeps.length === 0) continue;
    const js = r.files.map((f) => f.path).filter((p) => isCode(p, root));
    const cls = lifts ? 'lift' : js.length > 0 ? 'regex' : 'guard';
    let proof = null;
    const unloaded = js.filter((p) => !loads.all.has(p));
    if (cls === 'regex') {
      const own = loads.byTest.get(t);
      proof = unloaded.length > 0 ? 'none' : js.every((p) => own.has(p)) ? 'self' : 'other';
    }
    readers.push({
      file: rel(t),
      tier: ctx.tierOf ? ctx.tierOf.get(rel(t)) || null : null,
      cls,
      proof,
      reads: r.files.map((f) => rel(f.path)),
      unloaded: cls === 'regex' ? unloaded.map(rel) : [],
      sweeps: [...new Set(r.sweeps.map((s) => `${rel(s.dir)}/`))].sort()
    });
  }
  readers.sort((a, b) => (a.file < b.file ? -1 : 1));
  opaque.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return { readers, opaque };
}

/**
 * Print the report.
 *
 * @param {ReturnType<typeof triage>} result
 * @param {{write: function(string): any}} out
 */
function report(result, out) {
  const w = (s) => out.write(`${s}\n`);
  const { readers } = result;
  const of = (pred) => readers.filter(pred);
  const tierCounts = (list) => {
    const c = { small: 0, medium: 0, large: 0, unledgered: 0 };
    for (const r of list) c[r.tier || 'unledgered']++;
    return `small ${c.small}, medium ${c.medium}, large ${c.large}${c.unledgered ? `, not in the ledger ${c.unledgered}` : ''}`;
  };
  const opaqueFiles = new Set(result.opaque.map((o) => o.file)).size;
  w(`source-reader triage: ${readers.length} test file(s) read product source as text or lift it (${tierCounts(readers)}); ${result.opaque.length} read(s) in ${opaqueFiles} file(s) are opaque and not classified`);
  const what = (r) => [...r.reads, ...r.sweeps.map((s) => `${s} (sweep)`)].join(', ');
  const section = (title, list, line) => {
    w(`${title}: ${list.length} (${tierCounts(list)})`);
    for (const r of list) w(`  ${line(r)}`);
  };
  section('guard (asserts a property of the text no runtime test can; kept)', of((r) => r.cls === 'guard'), (r) => `${r.file}: ${what(r)}`);
  section('lift (runs a shipped browser function from its text; kept)', of((r) => r.cls === 'lift'), (r) => `${r.file}${r.reads.length || r.sweeps.length ? `: also reads ${what(r)}` : ''}`);
  const regex = of((r) => r.cls === 'regex');
  w(`regex-of-behaviour (reads a named product code file): ${regex.length} (${tierCounts(regex)})`);
  section('  self: the test also loads every file it reads (candidate: may duplicate its own runtime assertions)', of((r) => r.proof === 'self'), (r) => `  ${r.file}: ${what(r)}`);
  section('  other: another test loads every file it reads (candidate: may duplicate a runtime test)', of((r) => r.proof === 'other'), (r) => `  ${r.file}: ${what(r)}`);
  section('  none: no test loads a file it reads (candidate for a runtime test)', of((r) => r.proof === 'none'), (r) => `  ${r.file}: ${what(r)} [unloaded: ${r.unloaded.join(', ')}]`);
  w(`opaque reads (a path this audit cannot resolve, mostly temporary files and fixtures; not classified): ${result.opaque.length} in ${opaqueFiles} file(s)`);
  const byFile = new Map();
  for (const o of result.opaque) { if (!byFile.has(o.file)) byFile.set(o.file, []); byFile.get(o.file).push(o.line); }
  for (const [file, lines] of byFile) w(`  ${file}: ${lines.length} (line ${lines.join(', ')})`);
}

/**
 * The command line.
 *
 * @param {string[]} argv - Arguments after the script name
 * @param {{stdout?: {write: function(string): any}, root?: string, graphIo?: object, tests?: string[], ledger?: object}} [io] - Injection seam
 * @returns {number} 0 on a report, 1 on a usage error
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  if (argv.length > 0) { out.write('usage: audit-source-readers.js\n'); return 1; }
  const root = io.root || ROOT;
  const graphIo = io.graphIo || { ...graphLib.FS_IO, root };
  const tests = io.tests || tiers.suiteFiles().map((f) => path.join(root, f));
  const ledger = io.ledger || tiers.loadLedger();
  const tierOf = new Map();
  for (const t of tiers.TIERS) for (const f of ledger[t]) tierOf.set(f, t);
  report(triage({ root, tests, graphIo, tierOf }), out);
  return 0;
}

module.exports = {
  SOURCE_ROOTS, FS_MODULES, isSource, isCode, receiverOf, normalizePathCall, readsOf, runtimeLoads,
  tempRepoRoots, isTempRepoRoot, assignmentsOf, paramEvidenceAliases, looksLikeLiftedSource,
  scriptRunEvidence, vmExecutesShippedSource,
  triage, report, main
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
