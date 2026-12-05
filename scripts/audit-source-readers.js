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

/** `new vm.Script(` — compilation only; paired with a later run call by `vmScriptRunCodes`. */
const SCRIPT_CTOR = /\bnew\s+vm\.Script\s*\(/g;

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
 * constructor code is evidence only if the SAME instance later has
 * `.runInContext(`/`.runInNewContext(`/`.runInThisContext(` called on it,
 * by the exact binding/extent/nested-exclusion grammar `oneHopInvoked`
 * applies to `new Function` below -- no file-wide name map collapses
 * scopes for this mechanism either (Arc Round 7 addendum #B binding
 * correction, #3490, 2026-12-05: the ORIGINAL file-wide `byVar` Map here,
 * keyed by the same unconstrained assignment regex later also found
 * vulnerable on `new Function`, had zero scoping at all -- worse than
 * that bug, not merely its sibling). A `Script` built but never run on
 * any of those three is compilation only, never evidence (PRR-A R1 P2
 * remediation Round 2, #3490, 2026-12-04).
 *
 * @param {string} text - The file's full source.
 * @param {string} masked - Its mask.
 * @param {Map<string, string>} rhsOf - identifier → its own RHS text, from `assignmentsOf`.
 * @returns {boolean}
 */
function scriptRunEvidence(text, masked, rhsOf) {
  for (const code of vmScriptRunCodes(masked, text)) {
    if (looksLikeLiftedSource(code, rhsOf)) return true;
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

// The ONE named, exact `.replace(...)` form this repo's real corpus uses to
// derive a lift-ready source constant (the setup.js wizard IIFE -> `var`
// hoist, identical across 6 files: setup-engine-picker, setup-wizard-dir-
// error, setup-wizard-login-gate, setup-wizard-engines, setup-wizard-
// notice-wording, setup-wizard-https). Both arguments must match this EXACT
// literal text -- not "any regex"/"any string" -- because an unrestricted
// `.replace` can erase or rewrite arbitrary content; this one specific,
// reviewed substitution provably rewrites only one anchored line's leading
// keyword and leaves everything else byte-identical (PRR-A R2/Arc Round
// 4/5, #3490, 2026-12-04).
const ALLOWED_REPLACE_ARGS = ["/^const wizard = /m", "'var wizard = '"];

/**
 * The value text of one top-level property of a `{...}` object-literal
 * source, by name -- depth-1 only (a nested object's own same-named key
 * never matches), found on MASKED text so a colon inside a string/comment
 * can't manufacture a false property boundary. Returns null (fail closed)
 * when `objText` isn't a whole object literal or the property isn't found
 * at depth 1 -- callers must never fall back to the whole object's value on
 * a miss, since forwarding a multi-member object's FULL text for a single
 * accessed property is exactly the false-positive shape a `SRC.ui` access
 * on `const SRC = {session: ..., ui: ..., landing: ...}` -- a real pattern
 * in this repo (`test/error-string-parity.test.js`) -- would otherwise
 * produce: crediting session's/landing's own evidence to a property access
 * that only ever read `ui`.
 *
 * @param {string} objText - Candidate object-literal source text.
 * @param {string} propName - The property name to project to.
 * @returns {string|null}
 */
function objectLiteralPropertyValue(objText, propName) {
  const trimmed = objText.trim();
  const masked = graphLib.mask(trimmed);
  if (!/^\{[\s\S]*\}$/.test(masked)) return null;
  const keyRe = new RegExp(`(?:^|[{,])\\s*(?:'${propName}'|"${propName}"|${propName})\\s*:`, 'g');
  let m;
  while ((m = keyRe.exec(masked)) !== null) {
    // Depth at the match start, counting braces/brackets/parens up to AND
    // INCLUDING the matched boundary character itself -- when the match
    // starts with `{` (the object's or a nested object's own FIRST key),
    // that opening brace is AT `m.index`, so a strict `k < m.index` loop
    // would never count it, under-counting depth by exactly 1 for every
    // first-key match (nested or not).
    let d = 0;
    for (let k = 0; k <= m.index; k++) {
      const c = masked[k];
      if (c === '{' || c === '[' || c === '(') d++;
      else if (c === '}' || c === ']' || c === ')') d--;
    }
    if (d !== 1) continue; // only a depth-1 key (direct member of THIS object) qualifies
    const colonEnd = m.index + m[0].length;
    let j = colonEnd, d2 = 1;
    while (j < masked.length && d2 > 0) {
      const c = masked[j];
      if (c === '{' || c === '[' || c === '(') d2++;
      else if (c === '}' || c === ']' || c === ')') { d2--; if (d2 === 0) break; }
      else if (c === ',' && d2 === 1) break;
      j++;
    }
    return trimmed.slice(colonEnd, j).trim();
  }
  return null;
}

/**
 * A `readFileSync` argument's own path argument, resolved the same way
 * `readsOf` resolves a read's path argument: a literal, a `path.join`/
 * `path.resolve` of a root constant and literal segments, or a bare root
 * constant itself.
 *
 * @param {string} argText - The argument's source text.
 * @param {Map<string, string>} roots - From `graphLib.rootConstants`, plus `__dirname`.
 * @param {string} root
 * @returns {string|null}
 */
function resolvePathArgText(argText, roots, root) {
  const a = normalizePathCall(argText.trim());
  const lit = graphLib.literalOf(a);
  if (lit !== null) return path.resolve(root, lit);
  const join = /^path\.(?:join|resolve)\(/.exec(a);
  if (join) {
    const joinArgs = graphLib.splitArgs(graphLib.mask(a), a, join[0].length - 1).args;
    const r = graphLib.resolveJoin(joinArgs, roots);
    return r ? r.resolved : null;
  }
  if (roots.has(a)) return roots.get(a);
  return null;
}

/** Strip balanced outer parentheses, repeatedly, when they wrap the WHOLE expression. */
function stripOuterParens(trimmed) {
  for (;;) {
    if (trimmed[0] !== '(' || trimmed[trimmed.length - 1] !== ')') return trimmed;
    const masked = graphLib.mask(trimmed);
    let d = 0, closesAtEnd = true;
    for (let i = 0; i < masked.length; i++) {
      if (masked[i] === '(') d++;
      else if (masked[i] === ')') { d--; if (d === 0 && i !== masked.length - 1) { closesAtEnd = false; break; } }
    }
    if (!closesAtEnd) return trimmed;
    trimmed = trimmed.slice(1, -1).trim();
  }
}

/**
 * The last TOP-LEVEL (bracket-depth-0) `.` in `masked`, or -1. Used to peel
 * one trailing `.prop` / `.method(...)` layer off the expression so its
 * BASE can be resolved recursively, regardless of the base's own shape.
 */
function lastTopLevelDot(masked) {
  let d = 0, last = -1;
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') d++;
    else if (c === ')' || c === ']' || c === '}') d--;
    else if (c === '.' && d === 0) last = i;
  }
  return last;
}

/**
 * Every TOP-LEVEL (bracket-depth-0) `+` position in `masked`, or an empty
 * array when none exist. `+` is the lowest-precedence operator this grammar
 * recognizes, so a top-level `+` must be split BEFORE any other check runs
 * -- `RAW.replace(...) + 'literal'` is a +-concatenation whose FIRST operand
 * happens to end in a method call, not a method call whose argument happens
 * to be followed by `+`; checking the trailing-chain peel first would
 * wrongly treat the whole expression as "ends in a call" and miss that the
 * call is only one operand of an outer `+` (Arc Round 4 correction, #3490,
 * 2026-12-04).
 */
function topLevelPlusPositions(masked) {
  let d = 0;
  const positions = [];
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') d++;
    else if (c === ')' || c === ']' || c === '}') d--;
    else if (c === '+' && d === 0) positions.push(i);
  }
  return positions;
}

/**
 * Resolve `text` down to an object-literal VALUE TEXT for `.prop`
 * projection -- only a bare identifier/alias chase is allowed here (never a
 * `.method()`/readFileSync/lift call, which never themselves PRODUCE an
 * object literal in this repo's real patterns), so this is intentionally
 * narrower than `resolveLiftedTargets` below.
 *
 * @param {string} text
 * @param {Map<string, string>} rhsOf
 * @param {Set<string>} seen
 * @returns {string|null}
 */
function resolveToObjectLiteral(text, rhsOf, seen) {
  const trimmed = stripOuterParens(text.trim());
  const masked = graphLib.mask(trimmed);
  if (/^\{[\s\S]*\}$/.test(masked)) return trimmed;
  if (/^[A-Za-z_$][\w$]*$/.test(masked) && rhsOf.has(trimmed) && !seen.has(`obj:${trimmed}`)) {
    seen.add(`obj:${trimmed}`);
    return resolveToObjectLiteral(rhsOf.get(trimmed), rhsOf, seen);
  }
  return null;
}

/**
 * Sound, bounded, EXACT-GRAMMAR per-target proof resolver (PRR-A R2
 * remediation, Arc Round 1-5 rulings, #3490, 2026-12-04): every branch
 * below is an ANCHORED match against the WHOLE (paren-stripped) expression
 * -- never a scan for evidence "somewhere inside" an arbitrary expression
 * -- so a readFileSync call sitting in an unselected ternary branch, an
 * unused object member, a string literal, or a comment contributes
 * nothing: none of those positions can ever BE the whole expression this
 * function is asked to resolve, by construction, since the caller only
 * ever hands this function a position its OWN grammar already decided is a
 * real value-carrying slot (a +-operand, a template interpolation, a
 * traced base, a lift call's own source argument) -- conditionals, logical
 * selection, and whole object/array literal VALUES are never such a slot
 * and are refused outright.
 *
 * Dispatch order (lowest precedence first): (1) strip outer parens; (2)
 * top-level `+`: split, recurse every operand -- checked FIRST, see
 * `topLevelPlusPositions`'s own doc for why order matters; (3) an EXACT
 * `readFileSync(...)` call spanning the whole expression, checked before
 * the generic trailing-chain peel below (its own receiver, `fs.`/
 * `require('fs').`, would otherwise be mistaken for an arbitrary
 * chained-method base with "readFileSync" misread as the method name);
 * (4) an EXACT `liftDeclaration(source, ...)`/`liftBody(source, ...)`
 * call, tracing ONLY the source argument, checked before the peel for the
 * same reason; (5) a trailing `.method(...)`/`.prop` peeled off a BASE
 * that is itself resolved through this SAME function, recursively, so a
 * chain of any depth stays exact at every hop -- the ONLY accepted method
 * is the one named `.replace(/^const wizard = /m, 'var wizard = ')` form
 * (exact literal arguments only); every other method name, including
 * `.slice(...)` in any argument form (Arc Round 5: "cannot introduce
 * foreign bytes" is weaker than "necessarily contributes target bytes" --
 * `.slice(0, 0)`, equal dynamic boundaries, or an out-of-range pair can
 * return an empty string a vm call executes successfully with zero
 * shipped target bytes actually run; the corpus never uses even an exact
 * no-argument `.slice()` on a source constant, so no exception is carved
 * for it either), refuses outright with no fallback to any other grammar
 * rule for that same text; a bare `.prop` (no call) projects through
 * `objectLiteralPropertyValue` only, a miss resolving nothing; (6) an
 * exact bare identifier/alias; (7) an exact whole template literal:
 * recurse ONLY the real `${...}` interpolations, via `graphLib.mask`'s
 * `keepTemplateExpressions: true` mode (its default mode blanks a
 * template's interpolations right along with its literal text, so finding
 * them needs this purpose-built view); (8) anything else -- a conditional
 * (`?:`), logical selection (`&&`/`||`), a whole object/array literal
 * VALUE, an arbitrary call, any other shape -- refuses outright, failing
 * closed by construction rather than by an added exclusion list.
 *
 * Bounded by a depth ceiling (8) AND a total-call budget (2000) together,
 * not depth alone: a pathological expression simply stops contributing
 * further targets, never hangs (verified directly against the real
 * `test/account-self-service-ui.test.js`, the file whose
 * `vm.runInContext` argument hung an earlier, unbounded recursive design).
 *
 * @param {string} expr
 * @param {Map<string, string>} rhsOf - identifier -> its own RHS text, from `assignmentsOf`.
 * @param {Map<string, string>} roots - From `graphLib.rootConstants`, plus `__dirname`.
 * @param {string} root
 * @param {Set<string>} seen - Identifiers already followed, cycle guard.
 * @param {{calls: number}} budget - Total-call budget, shared across one top-level call's whole recursion.
 * @param {number} depth
 * @returns {Set<string>} Absolute paths this expression provably reads.
 */
function resolveLiftedTargets(expr, rhsOf, roots, root, seen, budget, depth) {
  const found = new Set();
  budget.calls++;
  if (depth > 8 || budget.calls > 2000) return found; // depth + total-call budget, not depth alone
  const trimmed = stripOuterParens(expr.trim());
  const masked = graphLib.mask(trimmed);

  // Top-level `+`-concatenation, checked FIRST (lowest precedence): every
  // operand is traced recursively, and this is the whole match for this
  // expression.
  {
    const plusPositions = topLevelPlusPositions(masked);
    if (plusPositions.length > 0) {
      let partStart = 0;
      for (const i of [...plusPositions, masked.length]) {
        const part = trimmed.slice(partStart, i);
        for (const p of resolveLiftedTargets(part, rhsOf, roots, root, seen, budget, depth + 1)) found.add(p);
        partStart = i + 1;
      }
      return found;
    }
  }

  // Exact direct readFileSync(...) call -- checked BEFORE the generic
  // trailing-chain peel below. Anchored at position 0, with ONLY the
  // known-safe receiver prefixes this repo's own real reads use (bare,
  // `fs.`, or `require('fs'|'node:fs').`) accepted ahead of it -- not an
  // arbitrary prefix -- and the call must span the WHOLE expression.
  {
    // Matched against the REAL (unmasked) text, not `masked` -- the
    // receiver's own quoted module specifier ('fs'/'node:fs') is exactly
    // the string content `mask()` blanks, so this one anchored,
    // position-0 check reads the real characters rather than scanning
    // arbitrary text for evidence.
    const prefix = /^(?:fs\s*\.\s*|require\(\s*(['"])(?:node:)?fs\1\s*\)\s*\.\s*)?readFileSync\s*\(/;
    const m = prefix.exec(trimmed);
    if (m) {
      const open = m[0].length - 1; // the match (anchored at index 0) ends in its own '('
      const { args, end } = graphLib.splitArgs(masked, trimmed, open);
      if (end === masked.length - 1 && args.length > 0) {
        const p = resolvePathArgText(args[0], roots, root);
        if (p) found.add(p);
        return found;
      }
    }
  }

  // Exact direct liftDeclaration(source, ...) / liftBody(source, ...)
  // call, spanning the whole expression; trace ONLY the source argument.
  // Also checked before the generic peel, for the same reason.
  {
    const m = /^(?:liftDeclaration|liftBody)\s*\(/.exec(masked);
    if (m) {
      const open = masked.indexOf('(', m.index);
      const { args, end } = graphLib.splitArgs(masked, trimmed, open);
      if (end === masked.length - 1 && args.length > 0) {
        for (const p of resolveLiftedTargets(args[0], rhsOf, roots, root, seen, budget, depth + 1)) found.add(p);
        return found;
      }
    }
  }

  // Peel a trailing `.method(...)` or `.prop` layer -- whichever comes
  // last in the text is the OUTERMOST operation applied to everything
  // before it, so it must be checked before any "is the WHOLE expression
  // exactly X" check below (those only apply when there is no trailing
  // chain left to peel). readFileSync/liftDeclaration/liftBody already
  // matched above when they are themselves the outermost call, so a
  // method name reaching here is never one of those three.
  const dot = lastTopLevelDot(masked);
  if (dot !== -1) {
    const baseText = trimmed.slice(0, dot);
    const afterDot = masked.slice(dot + 1);
    const callMatch = /^([A-Za-z_$][\w$]*)\s*\(/.exec(afterDot);
    if (callMatch) {
      const open = dot + 1 + callMatch[0].length - 1;
      const { args, end } = graphLib.splitArgs(masked, trimmed, open);
      const methodName = callMatch[1];
      const isWholeExpr = end === masked.length - 1;
      // The ONLY accepted method, in any form: the one named `.replace`
      // call, with exact literal arguments -- `.slice(...)` (any
      // arguments, including none) and every other method name refuse
      // outright, with no fallback to any other grammar rule for this
      // same text, since the expression's own shape (ends in a call)
      // rules out every other accepted form (Arc Round 5, #3490).
      if (isWholeExpr && methodName === 'replace'
        && args.length === 2
        && args[0].trim() === ALLOWED_REPLACE_ARGS[0]
        && args[1].trim() === ALLOWED_REPLACE_ARGS[1]) {
        for (const p of resolveLiftedTargets(baseText, rhsOf, roots, root, seen, budget, depth + 1)) found.add(p);
        return found;
      }
      return found;
    }
    const propMatch = /^([A-Za-z_$][\w$]*)$/.exec(afterDot);
    if (propMatch) {
      const baseVal = resolveToObjectLiteral(baseText, rhsOf, seen);
      if (baseVal !== null) {
        const propVal = objectLiteralPropertyValue(baseVal, propMatch[1]);
        if (propVal !== null) {
          for (const p of resolveLiftedTargets(propVal, rhsOf, roots, root, seen, budget, depth + 1)) found.add(p);
        }
      }
      return found;
    }
    // A trailing `.` that isn't a plain `.prop` or `.method(...)` (e.g.
    // ends mid-expression some other way) refuses -- fails closed.
    return found;
  }

  // No readFileSync/lift call and no trailing chain to peel: the WHOLE
  // expression must itself be exactly one of the remaining base forms.

  // Exact bare identifier/alias.
  if (/^[A-Za-z_$][\w$]*$/.test(masked)) {
    if (rhsOf.has(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      for (const p of resolveLiftedTargets(rhsOf.get(trimmed), rhsOf, roots, root, seen, budget, depth + 1)) found.add(p);
    }
    return found;
  }

  // Exact whole template literal: recurse ONLY the real `${...}`
  // interpolations, via graphLib.mask's keepTemplateExpressions:true mode.
  if (/^`[\s\S]*`$/.test(masked)) {
    const maskedKeep = graphLib.mask(trimmed, { keepTemplateExpressions: true });
    let i = 0, open = -1;
    while ((open = maskedKeep.indexOf('${', i)) !== -1) {
      let d = 1, j = open + 2;
      while (j < maskedKeep.length && d > 0) { if (maskedKeep[j] === '{') d++; else if (maskedKeep[j] === '}') d--; j++; }
      const part = trimmed.slice(open + 2, j - 1);
      for (const p of resolveLiftedTargets(part, rhsOf, roots, root, seen, budget, depth + 1)) found.add(p);
      i = j;
    }
    return found;
  }

  // Conditionals (?:), logical selection (&&/||), whole object/array
  // literal VALUES, arbitrary calls, and anything else: refused outright,
  // no match -- fails closed.
  return found;
}

/**
 * `new Function(...)` -- the dominant real-corpus execution sink for a
 * lifted/read source constant (50 test files, PRR-A R2 Round 6, #3490,
 * 2026-12-05), not previously recognized at all.
 */
const NEW_FUNCTION_CTOR = /\bnew\s+Function\s*\(/g;

/**
 * Classify what a `{` at `openPos` in `masked` opens, by what precedes it
 * (masked text, so a string/comment can't manufacture a false keyword).
 * Arc Round 6 amendment #1, #3490, 2026-12-05: the one-hop invocation
 * proof below must be LEXICAL-SCOPE sound, not merely test-block sound --
 * a plain control-flow block (if/for/while/switch/try/catch/do/else/
 * finally) or any other non-callable block is TRANSPARENT (never itself
 * a scope boundary for this search, consistent with real JS: a function
 * body is what matters for "where can this name be called from", not an
 * arbitrary nested block), while a function/arrow-with-block-body/method-
 * shorthand/getter/setter opener IS a boundary. A `{` this classifier
 * cannot place in either category returns `'unknown'` -- the caller must
 * refuse proof rather than guess which way it goes.
 *
 * @param {string} masked
 * @param {number} openPos - Index of the `{`.
 * @returns {'function'|'transparent'|'unknown'}
 */
function classifyBrace(masked, openPos) {
  const before = masked.slice(Math.max(0, openPos - 400), openPos);
  // Arrow function with a block body: `(...) => {` or `ident => {`.
  if (/(?:\)|[A-Za-z_$][\w$]*)\s*=>\s*$/.test(before)) return 'function';
  // function keyword -- declaration or expression, named/anonymous, generator or not.
  if (/\bfunction\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\([^()]*\)\s*$/.test(before)) return 'function';
  // Unambiguous control-flow/plain-block openers -- never a scope boundary.
  if (/\b(?:if|for|while|switch|do|else|try|finally)\s*(?:\([^()]*\))?\s*$/.test(before)) return 'transparent';
  if (/\bcatch\s*(?:\([^()]*\))?\s*$/.test(before)) return 'transparent';
  // A bare block statement, or the start of the file: `;`/`{`/`}`/start immediately before `{`.
  if (/(?:^|[;{}])\s*$/.test(before)) return 'transparent';
  // Method shorthand / getter / setter in an object or class body:
  // `name(...) {`, `get name() {`, `set name(...) {`, optionally async/generator.
  if (/(?:^|[,;{}(])\s*(?:async\s+)?(?:\*\s*)?(?:get\s+|set\s+)?[A-Za-z_$][\w$]*\s*\([^()]*\)\s*$/.test(before)) return 'function';
  return 'unknown';
}

/**
 * The `[openBrace, closeBrace]` span of the NEAREST enclosing
 * function-like body containing `pos`, walking OUTWARD through the real
 * brace-nesting stack (built once, by a single forward scan) -- skipping
 * past every TRANSPARENT (plain-block) ancestor, stopping at the first
 * FUNCTION-like one. Returns `null` when `pos` is at genuine
 * program-top-level (no function-like ancestor at all -- a file-tail
 * search is then permitted). Returns `'AMBIGUOUS'` the moment an
 * UNCLASSIFIABLE brace is encountered on the way out, before any
 * function-like boundary is found -- the caller must refuse proof for
 * this occurrence entirely rather than guess past it.
 *
 * @param {string} masked
 * @param {number} pos
 * @returns {[number, number]|null|'AMBIGUOUS'}
 */
function nearestCallableBodySpan(masked, pos) {
  const stack = [];
  for (let i = 0; i < pos; i++) {
    const c = masked[i];
    if (c === '{') stack.push(i);
    else if (c === '}') stack.pop();
  }
  for (let k = stack.length - 1; k >= 0; k--) {
    const openPos = stack[k];
    const cls = classifyBrace(masked, openPos);
    if (cls === 'unknown') return 'AMBIGUOUS';
    if (cls === 'function') {
      let d = 1, j = openPos + 1;
      while (j < masked.length && d > 0) {
        if (masked[j] === '{') d++;
        else if (masked[j] === '}') d--;
        j++;
      }
      return [openPos, j - 1];
    }
    // transparent -- keep walking outward
  }
  return null; // genuine program-top-level
}

/**
 * The `[openBrace, closeBrace]` span of the SINGLE immediately-enclosing
 * `{...}` block of ANY KIND containing `pos` -- no classification, no
 * transparent-skipping, since a `const`/`let` declaration's own scope IS
 * its immediately-enclosing block, whatever kind it is (Arc Round 7
 * addendum #A, #3490, 2026-12-05: block-scoping, not callable-scoping --
 * `{ const loader = new Function(...); } loader();` must not credit the
 * outer-scope call, since real JS block-scopes `const`/`let` to their own
 * declaring block, unlike `var`, which stays function/program-scoped via
 * `nearestCallableBodySpan` above). Returns `null` at genuine
 * program-top-level (no enclosing brace at all) -- the declaration's
 * scope is then the rest of the module.
 *
 * @param {string} masked
 * @param {number} pos
 * @returns {[number, number]|null}
 */
function nearestEnclosingBlockSpan(masked, pos) {
  const stack = [];
  for (let i = 0; i < pos; i++) {
    if (masked[i] === '{') stack.push(i);
    else if (masked[i] === '}') stack.pop();
  }
  if (stack.length === 0) return null;
  const openPos = stack[stack.length - 1];
  let d = 1, j = openPos + 1;
  while (j < masked.length && d > 0) {
    if (masked[j] === '{') d++;
    else if (masked[j] === '}') d--;
    j++;
  }
  return [openPos, j - 1];
}

/**
 * The index, within `text`, of the first top-level `;` or `of`/`in`
 * separator -- "top-level" meaning not inside any `(){}[]` nesting
 * (Arc Round 7 third addendum, #3490, 2026-12-05: a flat `[^;]*`/
 * `[^()]*` approximation cannot stay correct once a computed key,
 * default value, call, or nested destructuring puts one of those
 * characters inside the span it's trying to bound -- depth is tracked
 * properly instead). Used to find the end of a `for` header's own
 * binding-pattern clause (before `of`/`in`, or before the first `;` in
 * a 3-clause `for`), never used for `catch`, whose whole header IS the
 * pattern.
 *
 * @param {string} text
 * @returns {number} -1 if no top-level separator is found.
 */
function topLevelForSeparator(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '{' || c === '[') { depth++; continue; }
    if (c === ')' || c === '}' || c === ']') { depth--; continue; }
    if (depth !== 0) continue;
    if (c === ';') return i;
    if (/^\s+(?:of|in)\s+/.test(text.slice(i))) return i;
  }
  return -1;
}

/**
 * Whether a `for`/`catch` header's own text lexically binds `name`
 * (Arc Round 7 third addendum, #3490, 2026-12-05). For `catch`, the
 * whole header IS the binding pattern (simple `catch (name)` or
 * destructured `catch ({name})`/`catch ([name])`, any depth/alias/
 * default) -- a bare presence test is enough and deliberately
 * conservative ("overmasking a source-key-only occurrence is
 * acceptable; false credit is not"). For `for` (including the async
 * `for await` sibling, Arc's binding amendment, #3490, 2026-12-05 --
 * the caller normalizes both to `'for'` since the header grammar is
 * identical), only a leading `const`/`let` declares a NEW
 * per-iteration/per-clause lexical binding (a bare `var`, or no
 * declaration at all -- `for (i = 0; ...)`, `for (;;)` -- is never
 * treated as a shadow here); the binding clause runs up to the first
 * TOP-LEVEL `of`/`in`/`;` (`topLevelForSeparator`), so a nested call's
 * own parens/commas/semicolons inside e.g. an iterable expression or a
 * default value never truncate it early or extend it too far.
 *
 * @param {'for'|'catch'} keyword
 * @param {string} headerText - The text strictly between the header's own balanced parens.
 * @param {string} name
 * @returns {boolean}
 */
function headerBindsName(keyword, headerText, name) {
  const nameRe = new RegExp(`\\b${name}\\b`);
  if (keyword === 'catch') return nameRe.test(headerText);
  const declMatch = /^\s*(?:const|let)\s*/.exec(headerText);
  if (!declMatch) return false;
  const rest = headerText.slice(declMatch[0].length);
  const sepIdx = topLevelForSeparator(rest);
  const bindingText = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
  return nameRe.test(bindingText);
}

/**
 * The index of the start of the matching `(` for a `)` at `closeParenPos`,
 * scanning backward with proper paren-depth counting (never a flat
 * lookbehind regex, which cannot stay balanced across nested parens).
 *
 * @param {string} masked
 * @param {number} closeParenPos
 * @returns {number} -1 if unbalanced.
 */
function matchingOpenParen(masked, closeParenPos) {
  let d = 1, i = closeParenPos - 1;
  while (i >= 0 && d > 0) {
    if (masked[i] === ')') d++;
    else if (masked[i] === '(') d--;
    i--;
  }
  return d === 0 ? i + 1 : -1;
}

/**
 * Whether `[open, close]` (inclusive brace positions) DIRECTLY declares
 * `varName` with `const`/`let` at its OWN statement level -- a
 * declaration sitting only inside a deeper NESTED block does not count
 * (Arc Round 7 binding correction, #3490, 2026-12-05: "shadow masking
 * must follow exact lexical ownership... a declaration solely inside a
 * deeper descendant must not cause its ancestors to be blanked"), OR
 * whose own HEADER (a `catch (...)`/`for (...)`/`for await (...)`
 * immediately preceding this exact `{`, found via balanced backward
 * paren-matching, never a flat `[^()]*` approximation that a nested
 * call/computed key/default inside the header would break) lexically
 * binds `varName` (Arc Round 7 third addendum + binding amendment,
 * #3490, 2026-12-05).
 *
 * Built by walking this block's own direct statement level, blanking
 * every nested BLOCK STATEMENT's `{...}` span (so a deeper block's own
 * declaration never counts as direct), while a `{` or `[` immediately
 * preceded by `const`/`let` (ignoring whitespace) is a DESTRUCTURING
 * PATTERN opener, not a block statement: its FULL matching span (found
 * by same-type depth counting, so an internal mix of the other bracket
 * kind -- `const [{ loader }] = xs`, `const { a: { loader } } = x` --
 * never breaks it) is tested directly for `varName` and never blanked
 * or recursed into, at any nesting depth (a destructuring pattern
 * cannot contain a block statement, so nothing inside one needs
 * excluding on these grounds either way). A block-scoped `class name`
 * declaration and a block-level `function`/generator/async-generator
 * `name(` declaration are also recognized directly. `var` is
 * deliberately never treated as a shadow by any of this -- a `var`
 * "redeclaration" anywhere is the SAME function-scoped binding.
 *
 * @param {string} masked
 * @param {number} open
 * @param {number} close
 * @param {string} varName
 * @returns {boolean}
 */
function directlyDeclares(masked, open, close, varName) {
  const nameRe = new RegExp(`\\b${varName}\\b`);
  const classFnRe = new RegExp(`\\bclass\\s+${varName}\\b|\\bfunction\\s*\\*?\\s*${varName}\\s*\\(|\\b(?:const|let)\\s+${varName}\\b`);
  const chars = masked.slice(open, close + 1).split('');
  let i = 1; // skip the block's own opening '{'
  while (i < chars.length - 1) { // stop before the block's own closing '}'
    const c = chars[i];
    if (c === '{' || c === '[') {
      const absolutePos = open + i;
      const isPatternOpener = /\b(?:const|let)\s*$/.test(masked.slice(Math.max(0, absolutePos - 20), absolutePos));
      if (c === '[' && !isPatternOpener) { i++; continue; } // an ordinary array literal value -- never walked, as before
      const closeChar = c === '{' ? '}' : ']';
      let d = 1, j = i + 1;
      while (j < chars.length && d > 0) {
        if (chars[j] === c) d++;
        else if (chars[j] === closeChar) d--;
        j++;
      }
      if (isPatternOpener) {
        if (nameRe.test(chars.slice(i, j).join(''))) return true;
      } else {
        for (let k = i; k < j && k < chars.length; k++) if (chars[k] !== '\n') chars[k] = ' ';
      }
      i = j;
      continue;
    }
    i++;
  }
  if (classFnRe.test(chars.join(''))) return true;
  // This block's own header, if it has one (`catch (...) {`/`for (...)
  // {`/`for await (...) {` immediately before `open`).
  let k = open - 1;
  while (k >= 0 && /\s/.test(masked[k])) k--;
  if (masked[k] === ')') {
    const openParen = matchingOpenParen(masked, k);
    if (openParen !== -1) {
      const keywordMatch = /\b(for(?:\s+await)?|catch)\s*$/.exec(masked.slice(Math.max(0, openParen - 20), openParen));
      if (keywordMatch && headerBindsName(keywordMatch[1].startsWith('for') ? 'for' : 'catch', masked.slice(openParen + 1, k), varName)) return true;
    }
  }
  return false;
}

/**
 * Whether an UNBRACED `for`/`for-in`/`for-of`/`for await` loop lexically
 * binding `name` appears anywhere in `masked.slice(start, end)` -- the
 * one shadow-capable shape with NO block span to exclude at all, since
 * its single-statement body is never wrapped in `{...}` (Arc Round 7
 * second addendum, #3490, 2026-12-05: "when the binding extent cannot
 * be represented safely... refuse proof... rather than expose a
 * possibly shadowed call"). "Unbraced" is decided by the actual
 * IMMEDIATE token following the header's own balanced closing paren --
 * `{` means braced (handled instead by `directlyDeclares` when
 * `maskExcludedRegions`'s own walk reaches that specific brace); any
 * other token, including a DIFFERENT control construct whose OWN body
 * happens to be braced (`for (const loader of xs) if (ok) { loader();
 * }` -- the for-loop's immediate body is the `if` statement, not a
 * brace, so this is UNBRACED), never inferred from a later descendant
 * brace (Arc Round 7 third addendum, #3490, 2026-12-05). The caller
 * fails closed on a hit: refuses the OUTER occurrence's proof entirely
 * for this region, never attempting to carve out just the loop's own
 * single statement.
 *
 * @param {string} masked
 * @param {number} start
 * @param {number} end
 * @param {string} name
 * @returns {boolean}
 */
function hasUnbracedLoopShadow(masked, start, end, name) {
  const FOR_RE = /\bfor(?:\s+await)?\s*\(/g;
  FOR_RE.lastIndex = start;
  let m;
  while ((m = FOR_RE.exec(masked)) !== null && m.index < end) {
    const openParen = m.index + m[0].length - 1;
    let d = 1, j = openParen + 1;
    while (j < masked.length && d > 0) {
      if (masked[j] === '(') d++;
      else if (masked[j] === ')') d--;
      j++;
    }
    if (d !== 0 || j > end) { FOR_RE.lastIndex = m.index + 1; continue; } // unbalanced/out-of-region -- not this region's concern
    if (headerBindsName('for', masked.slice(openParen + 1, j - 1), name)) {
      const afterHeader = masked.slice(j, end).replace(/^\s+/, '');
      if (!afterHeader.startsWith('{')) return true;
    }
    FOR_RE.lastIndex = j;
  }
  return false;
}

/**
 * `masked.slice(start, end)` with every EXCLUDED nested span blanked out.
 * A span is excluded when it is a nested function-like body (a nested
 * callable body covers its own var/parameter/function-local bindings
 * entirely, excluded wholesale regardless), OR when classifying it is
 * genuinely ambiguous (`classifyBrace` returns `'unknown'` -- fails
 * closed LOCALLY: this specific span is excluded, never left exposed to
 * the search), OR when it is the EXACT block whose own DIRECT lexical
 * scope declares `varName` (`directlyDeclares` -- never a deeper
 * descendant's declaration, Arc Round 7 addendum #A/binding correction,
 * #3490, 2026-12-05: `const loader = X; { loader(); { const loader = Y;
 * loader(); } loader(); }` excludes ONLY the inner `{ const loader = Y;
 * ... }` block -- both outer `loader()` calls, before and after it,
 * remain visible and still credit X). A plain block with NONE of these
 * properties stays transparent: the scan advances by one and continues
 * linearly into its own content, so a function-like body, an ambiguous
 * span, or the exact shadow block nested further inside it is still
 * found and excluded on its own terms -- never by blanking an ancestor
 * that merely CONTAINS one.
 *
 * @param {string} masked
 * @param {number} start
 * @param {number} end
 * @param {string} varName - The binding this search is trying to prove a call for.
 * @returns {string} Same length as `masked.slice(start, end)`.
 */
function maskExcludedRegions(masked, start, end, varName) {
  const chars = masked.slice(start, end).split('');
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '{') {
      const absolutePos = start + i;
      let d = 1, j = absolutePos + 1;
      while (j < end && d > 0) {
        if (masked[j] === '{') d++;
        else if (masked[j] === '}') d--;
        j++;
      }
      const cls = classifyBrace(masked, absolutePos);
      const exclude = cls === 'function' || cls === 'unknown' || directlyDeclares(masked, absolutePos, j - 1, varName);
      if (exclude) {
        for (let k = i; k < j - start && k < chars.length; k++) {
          if (chars[k] !== '\n') chars[k] = ' ';
        }
        i = j - start;
        continue;
      }
      // transparent, no direct shadow here -- advance linearly so nested
      // structure within it is still examined on its own terms.
    }
    i++;
  }
  return chars.join('');
}

/**
 * The assigned-to identifier and declaration kind, ONLY for a simple,
 * unambiguous statement-level `const|let|var ident = ` declaration
 * immediately preceding a constructor call (Arc Round 7 addendum,
 * #3490, 2026-12-05: "prefer the smallest corpus-sufficient contract" --
 * bare reassignment, property/optional-chain assignment, parameter
 * defaults, for-loop headers, destructuring, and multi-declarator
 * statements are ALL refused outright, never specially carved around --
 * the real corpus's own one-hop usage is 100% simple `const`
 * declarations). The declaration keyword itself must be immediately
 * preceded (ignoring whitespace) by a genuine STATEMENT boundary --
 * start-of-file, `;`, `{`, or `}` -- which is what excludes a for-loop's
 * own init clause (`for (const x = ...; ...)`, preceded by `for (`) from
 * being misread as a real top-level declaration. Multi-declarator
 * statements (`const a = 1, loader = ...`) and destructuring are
 * excluded by construction: the pattern requires the keyword immediately
 * before the identifier with only whitespace between, which neither
 * shape satisfies.
 *
 * @param {string} before - Masked text up to (not including) the constructor call's own match start.
 * @returns {{name: string, kind: 'const'|'let'|'var'}|null}
 */
function declarationTarget(before) {
  const m = /(?:^|[;{}])\s*(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
  if (!m) return null;
  return { name: m[2], kind: m[1] };
}

/**
 * Whether a constructor's assigned-to binding is genuinely invoked, by
 * the exact rule its declaration kind implies (Arc Round 7 addendum,
 * #3490, 2026-12-05): `const`/`let` bound proof search to the declaring
 * LEXICAL BLOCK (`nearestEnclosingBlockSpan` -- its own real JS scope);
 * `var` bounds it to the declaring CALLABLE/program region
 * (`nearestCallableBodySpan` -- matching `var`'s real hoisting
 * semantics). In every case, `maskExcludedRegions` excludes every
 * nested callable body, ambiguous span, and exact shadow block within
 * that region before the call-site regex runs. Any non-declaration LHS
 * shape refuses outright via `declarationTarget` returning `null`.
 * Shared by BOTH `new Function(...)` (`buildCallRe` matches a bare call
 * `ident(`) and `new vm.Script(code)` (`buildCallRe` matches
 * `ident.runInContext(`-shaped) -- no file-wide name map collapses
 * scopes for either.
 *
 * @param {string} masked
 * @param {number} ctorMatchIndex - Index of the constructor call's own match start.
 * @param {number} ctorEnd - Index of the constructor call's own closing paren.
 * @param {(name: string) => RegExp} buildCallRe
 * @returns {boolean}
 */
function oneHopInvoked(masked, ctorMatchIndex, ctorEnd, buildCallRe) {
  const before = masked.slice(0, ctorMatchIndex);
  const decl = declarationTarget(before);
  if (decl === null) return false;
  let regionSpan;
  if (decl.kind === 'var') {
    regionSpan = nearestCallableBodySpan(masked, ctorMatchIndex);
    if (regionSpan === 'AMBIGUOUS') return false;
  } else {
    regionSpan = nearestEnclosingBlockSpan(masked, ctorMatchIndex);
  }
  const searchStart = ctorEnd + 1;
  const searchEnd = regionSpan === null ? masked.length : regionSpan[1] + 1;
  if (searchEnd <= searchStart) return false;
  if (hasUnbracedLoopShadow(masked, searchStart, searchEnd, decl.name)) return false;
  const searchRegion = maskExcludedRegions(masked, searchStart, searchEnd, decl.name);
  return buildCallRe(decl.name).test(searchRegion);
}

const SCRIPT_RUN_CALL_RE = (name) => new RegExp(`(?<![\\w$.])${name}\\s*\\.\\s*(?:runInContext|runInNewContext|runInThisContext)\\s*\\(`);

/**
 * Every `new vm.Script(code)` construction in this file whose assigned
 * instance is genuinely, scope-soundly run, yielding each one's own
 * `code` argument. Shared by `scriptRunEvidence` (file-wide existence
 * check) and `provenTargetsOf` (per-target proof) so both consumers of
 * this mechanism apply the identical binding/extent/nested-exclusion
 * grammar `oneHopInvoked` already applies to `new Function` -- no
 * file-wide name map collapses scopes for either (Arc Round 7 addendum
 * #B, #3490, 2026-12-05).
 *
 * @param {string} masked
 * @param {string} text
 * @returns {Generator<string>}
 */
function* vmScriptRunCodes(masked, text) {
  SCRIPT_CTOR.lastIndex = 0;
  let m;
  while ((m = SCRIPT_CTOR.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const { args, end } = graphLib.splitArgs(masked, text, open);
    if (args.length === 0) continue;
    if (oneHopInvoked(masked, m.index, end, SCRIPT_RUN_CALL_RE)) yield args[0];
  }
}

/**
 * Every `public/*.js` target this test file's `liftDeclaration`/
 * `liftBody`/`vm`/`new Function` evidence provably executes, by the
 * exact grammar above. Combines the mechanisms `triage()` already
 * recognizes at the file level: a direct `require('../public/x.js')`
 * (exact, already target-specific); `test/_api-helper-globals.js` (a
 * FIXED-target helper, hardcoded to always load exactly
 * `public/api-helper.js`, no parameter, so requiring it proves exactly
 * that one path); every `vm.runInContext`/`vm.runInNewContext` call
 * argument plus any `vm.Script` instance later actually run; and every
 * `new Function(...)` construction that is genuinely INVOKED (PRR-A R2
 * Round 6, #3490, 2026-12-05 -- the dominant real-corpus sink, 50 files,
 * not previously recognized at all). `paramEvidenceAliases` is merged
 * into `rhsOf` first, so a parameterized loader helper's call-site
 * arguments still resolve (`test/v6-workspace-tabs-and-isolation-3465.
 * test.js`'s own shape).
 *
 * A standalone top-level `liftDeclaration(`/`liftBody(` scan -- crediting
 * a call's target merely because the call exists, regardless of what
 * happens to its return value -- was REMOVED outright (PRR-A R2 Round 6
 * P2 #1, #3490, 2026-12-05: "helper invocation is extraction, not
 * execution"; a discarded or never-sunk result proved nothing real, and
 * every legitimate case is already found by tracing a genuine sink's own
 * argument backward through this same grammar, which already recognizes
 * liftDeclaration/liftBody as an intermediate position).
 *
 * @param {string} t - Absolute test file path.
 * @param {string} text - Its full source.
 * @param {string} masked - Its mask.
 * @param {Array<{resolved: string|null}>} reqs - `scan.requires`.
 * @param {string} root
 * @returns {Set<string>} Absolute paths this file provably executes.
 */
function provenTargetsOf(t, text, masked, reqs, root) {
  const proven = new Set();
  const publicDir = path.join(root, 'public') + path.sep;
  for (const q of reqs) if (q.resolved && q.resolved.startsWith(publicDir)) proven.add(q.resolved);
  if (reqs.some((q) => q.resolved === path.join(root, 'test', '_api-helper-globals.js'))) {
    proven.add(path.join(root, 'public', 'api-helper.js'));
  }

  const roots = graphLib.rootConstants(text, masked, t);
  roots.set('__dirname', path.dirname(t));
  const rhsOf = assignmentsOf(text);
  for (const [param, argText] of paramEvidenceAliases(text, masked)) {
    if (!rhsOf.has(param)) rhsOf.set(param, argText);
  }
  const budget = { calls: 0 };
  let m;

  VM_EXEC_CALL.lastIndex = 0;
  while ((m = VM_EXEC_CALL.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const { args } = graphLib.splitArgs(masked, text, open);
    for (const a of args) for (const p of resolveLiftedTargets(a, rhsOf, roots, root, new Set(), budget, 0)) proven.add(p);
  }
  for (const code of vmScriptRunCodes(masked, text)) {
    for (const p of resolveLiftedTargets(code, rhsOf, roots, root, new Set(), budget, 0)) proven.add(p);
  }

  // new Function(...params, body) -- the LAST argument is always the
  // body per JS semantics, regardless of how many param args precede it
  // or whether they're spread. Proof requires genuine invocation: either
  // IMMEDIATE (`new Function(...)()`, directly chained), or the same
  // scope-sound one-hop indirection `oneHopInvoked` applies to vm.Script
  // above (Arc Round 7 addendum, #3490, 2026-12-05 -- binding extent by
  // declaration kind, nested-callable/ambiguous/shadow exclusion, bare
  // reassignment refused entirely). Never assumed invoked merely because
  // it was constructed (the same "compilation only" standard already
  // applied to vm.Script above).
  const NEW_FUNCTION_CALL_RE = (name) => new RegExp(`(?<![\\w$.])${name}\\s*\\(`);
  NEW_FUNCTION_CTOR.lastIndex = 0;
  while ((m = NEW_FUNCTION_CTOR.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const { args, end } = graphLib.splitArgs(masked, text, open);
    if (args.length === 0) continue;
    const body = args[args.length - 1];
    const afterCtor = masked.slice(end + 1).trimStart();
    if (afterCtor.startsWith('(')) {
      for (const p of resolveLiftedTargets(body, rhsOf, roots, root, new Set(), budget, 0)) proven.add(p);
      continue;
    }
    if (oneHopInvoked(masked, m.index, end, NEW_FUNCTION_CALL_RE)) {
      for (const p of resolveLiftedTargets(body, rhsOf, roots, root, new Set(), budget, 0)) proven.add(p);
    }
  }

  return proven;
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
 *     reads: string[], unloaded: string[], sweeps: string[], unproven: string[]}>,
 *   opaque: Array<{file: string, line: number, arg: string}>
 * }} Paths repo-relative, sorted. `unproven` lists any `public/*.js` target
 *   this reader reads but cannot prove executed (empty when `cls` is not
 *   `'regex'`, or when every public target it reads is proven).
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
    const js = r.files.map((f) => f.path).filter((p) => isCode(p, root));
    const publicDir = path.join(root, 'public') + path.sep;
    const publicJs = js.filter((p) => p.startsWith(publicDir));
    let text = null, masked = null;
    const ensureText = () => { if (text === null) { text = ctx.graphIo.readFile(t); masked = graphLib.mask(text); } };
    let vmProven = false;
    if (usesBareVm) {
      ensureText();
      vmProven = vmExecutesShippedSource(text, masked);
    }
    const lifts = reqs.some((q) => q.resolved === lift || q.resolved === apiHelperGlobals
      || (q.resolved && q.resolved.startsWith(path.join(root, 'public') + path.sep)))
      || vmProven;
    if (!lifts && r.files.length === 0 && r.sweeps.length === 0) continue;
    // A FILE-WIDE `lifts` boolean (any of the 4 mechanisms exists SOMEWHERE
    // in the file) is not the same claim as "every public/*.js target this
    // file reads is actually proven" (PRR-A R1 P2 remediation, Arc Round
    // 1-5 rulings, #3490, 2026-12-04 — the original BLOCKING finding: a
    // file using the lift mechanism for ONE target classified 'lift' even
    // when it separately reads ANOTHER public target by regex only, with
    // zero execution proof for that second target). When `lifts` is true
    // AND this file reads at least one public/*.js file, `cls` requires
    // EVERY one of them to be in `provenTargetsOf`'s per-target result,
    // not merely that the file-wide `lifts` flag is true. A file with
    // `lifts` already false needs no per-target check at all — it was
    // already correctly 'regex' (zero lift evidence anywhere), and running
    // `provenTargetsOf` on it would trivially find nothing, wrongly
    // populating `unproven` with every public target it reads even though
    // nothing about its classification is actually in question. Likewise
    // a file with no public/*.js reads at all (only lib/server/scripts,
    // which `public-behavior-guard.js` never looks at) keeps the original
    // file-wide `lifts` gate unchanged, since nothing in this
    // remediation's reviewed scope extends per-target proof there.
    let cls;
    let unproven = [];
    if (lifts && publicJs.length > 0) {
      ensureText();
      const proven = provenTargetsOf(t, text, masked, reqs, root);
      unproven = publicJs.filter((p) => !proven.has(p));
      cls = unproven.length === 0 ? 'lift' : js.length > 0 ? 'regex' : 'guard';
    } else {
      cls = lifts ? 'lift' : js.length > 0 ? 'regex' : 'guard';
    }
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
      sweeps: [...new Set(r.sweeps.map((s) => `${rel(s.dir)}/`))].sort(),
      unproven: unproven.map(rel)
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
  objectLiteralPropertyValue, resolveLiftedTargets, provenTargetsOf,
  triage, report, main
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
