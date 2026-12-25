#!/usr/bin/env node
'use strict';

/**
 * The Stage 1 hygiene barrel: runs every test-suite-hygiene guard's
 * `--check` and reports one combined verdict (#3490, Every-10-Releases
 * Audit, `docs/TEST_AUDIT_CADENCE.md`).
 *
 * Each guard is independent and separately runnable (`node scripts/<name>.js
 * --check`); this barrel exists so Lane A's `scripts/test-stage.js` hook (or
 * an operator) has one command and one exit code for all of them, with every
 * guard's own output still shown — a red barrel always names which guard
 * failed and why, never just "hygiene failed".
 *
 * Guards, in a fixed order (cheapest first, so a quick failure reports before
 * the slower scans run):
 *   1. test-skip-static-guard   zero-tolerance: no .only/.todo/un-ledgered .skip
 *   2. test-size-guard          ratchet: no test/*.test.js over 1,500 lines
 *   3. test-fragment-name-guard zero-tolerance: no test names a waiting changelog fragment
 *   4. test-soak-duration-guard ratchet: no small/medium real-timer wait
 *   5. public-behavior-guard    ratchet: no new public/*.js regex-only reader
 *
 * Usage: node scripts/hygiene-guards.js            every guard's report
 *        node scripts/hygiene-guards.js --check    Stage 1: exit 1 if any guard's --check fails
 */

const GUARDS = Object.freeze([
  { name: 'test-skip-static-guard', module: require('./test-skip-static-guard') },
  { name: 'test-size-guard', module: require('./test-size-guard') },
  { name: 'test-fragment-name-guard', module: require('./test-fragment-name-guard') },
  { name: 'test-soak-duration-guard', module: require('./test-soak-duration-guard') },
  { name: 'public-behavior-guard', module: require('./public-behavior-guard') }
]);

/** A stdout sink that also remembers everything written, for prefixing. */
function captureSink() {
  let text = '';
  return { write: (s) => { text += s; return true; }, text: () => text };
}

/**
 * Run one guard's `main` with the given flag, capturing its own output.
 * @param {{name: string, module: {main: Function}}} guard
 * @param {string[]} argv - Forwarded to the guard's own `main`.
 * @param {object} [io] - Forwarded to the guard's own `main` (tests inject fakes here).
 * @returns {{name: string, code: number, output: string}}
 */
function runOne(guard, argv, io) {
  const sink = captureSink();
  const code = guard.module.main(argv, { ...io, stdout: sink });
  return { name: guard.name, code, output: sink.text() };
}

/**
 * Run every guard with the given flag.
 * @param {string[]} argv
 * @param {object} [io]
 * @returns {Array<{name: string, code: number, output: string}>}
 */
function runAll(argv, io) {
  return GUARDS.map((g) => runOne(g, argv, io));
}

/**
 * The command line, and Stage 1's step.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}}} [io] - `io` besides `stdout` is forwarded to every guard (tests only; production passes none).
 * @returns {number} 0 when every guard's run exits 0, 1 otherwise or on a usage error
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const [flag, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== '--check')) {
    out.write('usage: hygiene-guards.js [--check]\n');
    return 1;
  }
  const guardArgv = flag === '--check' ? ['--check'] : [];
  const results = runAll(guardArgv, io);
  let failed = 0;
  for (const r of results) {
    const prefix = r.code === 0 ? 'ok ' : 'FAIL';
    for (const line of r.output.split('\n').filter(Boolean)) out.write(`[${prefix} ${r.name}] ${line}\n`);
    if (r.code !== 0) failed++;
  }
  out.write(`hygiene-guards: ${results.length - failed}/${results.length} guard(s) clean\n`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { GUARDS, runOne, runAll, main };
