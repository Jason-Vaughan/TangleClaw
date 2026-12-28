#!/usr/bin/env node
'use strict';

/**
 * Compare the `tc` command reference with what `tc help --json` prints (#4409).
 *
 * `docs/cli-help-index.json` under the root names the reference, the guide that
 * leads to it and the code whose flags count; the rest is read from there. It
 * writes nothing. `test/release-docs-parity.test.js` makes the same comparison
 * on every pull request; this is for a person who wants the list at once.
 *
 * Usage: node bin/tc help --json > manifest.json
 *        node scripts/cli-docs-parity.js --manifest manifest.json [--root <dir>]
 *   --manifest <file>  what `tc help --json` printed
 *   --root <dir>       the checkout to judge; default: the one this script is in
 * Exit 0: no difference. Exit 1: differences, one per line.
 * Exit 2: wrong arguments, or a file that could not be read or judged.
 */

const fs = require('node:fs');
const path = require('node:path');
const { UnreadableInput, assertIndex, checkCliDocs, describeFinding } = require('../lib/cli-docs-parity');

const USAGE = 'usage: node scripts/cli-docs-parity.js --manifest <file> [--root <dir>]';

/** Where the index stands under the root. */
const INDEX = 'docs/cli-help-index.json';

/**
 * Read the arguments.
 * @param {string[]} argv
 * @returns {{manifest: string, root: string}}
 * @throws {UnreadableInput}
 */
function _parseArgs(argv) {
  const given = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--(manifest|root)$/.exec(argv[i]);
    const value = argv[i + 1];
    if (!name || !value || value.startsWith('--') || given[name[1]] !== undefined) throw new UnreadableInput(USAGE);
    given[name[1]] = value;
  }
  if (!given.manifest) throw new UnreadableInput(USAGE);
  return { manifest: given.manifest, root: given.root || path.join(__dirname, '..') };
}

/**
 * Read a file.
 * @param {string} file
 * @returns {string}
 * @throws {UnreadableInput}
 */
function _read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new UnreadableInput(`${file} cannot be read: ${err.code || err.message}`);
  }
}

/**
 * Read a JSON file.
 * @param {string} file
 * @returns {*}
 * @throws {UnreadableInput}
 */
function _readJson(file) {
  const text = _read(file);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new UnreadableInput(`${file} is not JSON: ${err.message}`);
  }
}

/**
 * Read what a checkout says about its commands: everything the comparison takes
 * but the manifest.
 * @param {string} root
 * @returns {{index: object, page: string, guide: string, sources: Array<{file: string, source: string}>}}
 * @throws {UnreadableInput}
 */
function readCliDocs(root) {
  const index = _readJson(path.join(root, INDEX));
  assertIndex(index);
  return {
    index,
    page: _read(path.join(root, index.reference.file)),
    guide: _read(path.join(root, index.guide.file)),
    sources: Object.keys(index.flagBlocks).map((file) => ({ file, source: _read(path.join(root, file)) }))
  };
}

/**
 * Run the comparison.
 * @param {string[]} argv
 * @returns {{code: number, stdout: string, stderr: string}}
 */
function run(argv) {
  try {
    const { manifest, root } = _parseArgs(argv);
    const findings = checkCliDocs({ manifest: _readJson(manifest), ...readCliDocs(root) });
    if (findings.length === 0) return { code: 0, stdout: 'The commands and their documentation agree.\n', stderr: '' };
    return { code: 1, stdout: `${findings.map(describeFinding).join('\n')}\n`, stderr: '' };
  } catch (err) {
    if (!(err instanceof UnreadableInput)) throw err;
    return { code: 2, stdout: '', stderr: `cli-docs-parity: ${err.message}\n` };
  }
}

if (require.main === module) {
  const { code, stdout, stderr } = run(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}

module.exports = { readCliDocs, run };
