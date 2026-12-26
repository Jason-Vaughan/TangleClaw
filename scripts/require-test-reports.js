#!/usr/bin/env node
'use strict';

/**
 * Confirm every test report a CI run was supposed to produce actually
 * arrived on disk (#3488 PRR-B).
 *
 * `.github/workflows/test.yml`'s `test` job downloads every shard's
 * `test-results-*.xml` artifact, then audits whatever it finds with
 * `scripts/test-skip-audit.js`. That audit only reads what exists — a job
 * that reported success at the job level while its own `upload-artifact`
 * step still failed to produce the file (a transient upload error, a step
 * that crashed before writing junit) would leave a gap the audit cannot
 * see, since it has no way to know a file was EXPECTED and never arrived.
 *
 * This names the expected set explicitly, by mode, and fails loudly on any
 * gap — existence only: a report that exists but records test failures still
 * passes this check, because what it decides is "did the expected file
 * arrive," never what it says. The failures themselves fail the `test` job in
 * its first step, which reads the result of every job before it.
 *
 * Usage: node require-test-reports.js --mode docs|code
 *   docs -> exactly test-results-records.xml
 *   code -> exactly test-results-small.xml, test-results-medium.xml,
 *           test-results-large-1.xml, test-results-large-2.xml
 * Exit 0 when every expected file for the mode is present; 1 when one is
 * missing (named) or the mode is missing/unrecognized.
 */

const fs = require('node:fs');
const path = require('node:path');

/** The docs-only Records Gate's one report. */
const EXPECTED_DOCS = Object.freeze(['test-results-records.xml']);

/** The four tier-shard reports a code-change run produces. */
const EXPECTED_CODE = Object.freeze([
  'test-results-small.xml', 'test-results-medium.xml', 'test-results-large-1.xml', 'test-results-large-2.xml'
]);

/**
 * The exact report filenames a run in `mode` must produce. Returns a fresh
 * copy each call — `EXPECTED_DOCS`/`EXPECTED_CODE` are frozen already, but a
 * copy means a caller's own mutation can never reach a later caller either,
 * with no reliance on strict-mode throwing to notice it tried.
 * @param {string} mode - `'docs'` or `'code'`
 * @returns {string[]}
 * @throws {Error} When `mode` is neither
 */
function expectedReports(mode) {
  if (mode === 'docs') return [...EXPECTED_DOCS];
  if (mode === 'code') return [...EXPECTED_CODE];
  throw new Error(`unknown --mode "${mode}" (expected docs or code)`);
}

/**
 * @param {string[]} argv
 * @returns {{mode: string}}
 * @throws {Error} On a missing or malformed `--mode`
 */
function parseArgs(argv) {
  const i = argv.indexOf('--mode');
  const mode = i !== -1 ? argv[i + 1] : undefined;
  if (mode !== 'docs' && mode !== 'code') {
    throw new Error('usage: require-test-reports.js --mode docs|code');
  }
  return { mode };
}

/**
 * @param {string[]} argv - Arguments after the script name
 * @param {{cwd?: string, existsSync?: function(string): boolean,
 *   stdout?: {write: function(string): any}}} [io] - Injection seam;
 *   `existsSync` and `cwd` default to the real filesystem and process cwd
 * @returns {number} 0 when every expected report for the mode is present; 1 otherwise
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const cwd = io.cwd || process.cwd();
  const existsSync = io.existsSync || fs.existsSync;
  let expected;
  try {
    const { mode } = parseArgs(argv);
    expected = expectedReports(mode);
  } catch (err) {
    out.write(`${err.message}\n`);
    return 1;
  }
  // Checks the named set only — an unrelated extra file in `cwd` is never
  // read and can never substitute for one of these.
  const missing = expected.filter((f) => !existsSync(path.join(cwd, f)));
  if (missing.length > 0) {
    out.write(`::error::missing expected report file(s): ${missing.join(' ')}\n`);
    return 1;
  }
  out.write(`every expected report file is present: ${expected.join(' ')}\n`);
  return 0;
}

module.exports = { expectedReports, parseArgs, main, EXPECTED_DOCS, EXPECTED_CODE };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
