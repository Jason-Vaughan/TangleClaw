#!/usr/bin/env node
'use strict';

/**
 * The fragment-name guard: no file under `test/` names a changelog fragment
 * that is waiting in this repo's `changelog.d/` (#4116).
 *
 * A release compiles and deletes every fragment, so a test that reads one by
 * name is green until the release commit and fails there with ENOENT. That
 * stopped the first v6.8.23 release commit (#4032's test).
 *
 * The name is judged by whether the fragment is there, not by its shape: many
 * tests use invented fragment names in a temp directory, and those are fine.
 * Nothing slips past that way. A test can only read a real fragment by name
 * while the file exists, and that is when this guard sees it. After a release
 * no fragment waits, so there is nothing to find until the next one is added.
 *
 * The type and the `.md` are left out of the comparison, so a name put together
 * from its parts is still found. A name built from variables is not, and
 * neither is a test that lists the directory and expects one entry to be there.
 *
 * Usage: node scripts/test-fragment-name-guard.js            the report
 *        node scripts/test-fragment-name-guard.js --check    Stage 1: exit 1 on any hit
 */

const fs = require('node:fs');
const path = require('node:path');

const { FRAGMENT_DIR, parseFragmentName } = require('../lib/changelog-fragments');

const ROOT = path.join(__dirname, '..');

/** What to do instead, said once under the hits. */
const REMEDY = [
  'A release deletes every fragment, and a test that reads one by name fails on the release commit.',
  'To check a changelog entry, look it up by issue number: readFragments(root) in lib/changelog-fragments.js',
  'while it waits, CHANGELOG.md once it is released. For sample data, use an invented name.'
].join('\n');

/**
 * The fragments waiting in a repo, each as `<issue>.<slug>`. A file the name
 * contract refuses is left to `test/changelog-fragments-repo.test.js`.
 * @param {string} root
 * @returns {string[]} Empty when there is no fragment directory
 */
function waitingFragments(root) {
  let names;
  try {
    names = fs.readdirSync(path.join(root, FRAGMENT_DIR));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = names.map((name) => parseFragmentName(name)).filter((p) => p.ok);
  return [...new Set(parsed.map((p) => `${p.issue}.${p.slug}`))].sort();
}

/**
 * Every place under `test/`, helpers and fixtures included, that names a
 * waiting fragment.
 * @param {{root?: string}} [io]
 * @returns {{waiting: number, hits: Array<{file: string, line: number, fragment: string}>}}
 */
function audit(io = {}) {
  const root = io.root || ROOT;
  const waiting = waitingFragments(root);
  const hits = [];
  if (waiting.length === 0) return { waiting: 0, hits };
  const entries = fs.readdirSync(path.join(root, 'test'), { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const abs = path.join(entry.parentPath, entry.name);
    const file = path.relative(root, abs).split(path.sep).join('/');
    const text = fs.readFileSync(abs, 'utf8');
    for (const fragment of waiting.filter((w) => text.includes(w))) {
      // Neither end may run on: `14032.x` and `4032.x-more` are other fragments.
      const named = new RegExp(`(?<!\\d)${fragment.replace('.', '\\.')}(?![a-z0-9-])`);
      text.split('\n').forEach((line, i) => { if (named.test(line)) hits.push({ file, line: i + 1, fragment }); });
    }
  }
  return { waiting: waiting.length, hits: hits.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1)) };
}

/**
 * The command line, and one of Stage 1's hygiene guards.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}, root?: string}} [io]
 * @returns {number} 1 on a usage error, or on a hit under `--check`; else 0
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const [flag, ...rest] = argv;
  if (rest.length > 0 || (flag !== undefined && flag !== '--check')) {
    out.write('usage: test-fragment-name-guard.js [--check]\n');
    return 1;
  }
  const { waiting, hits } = audit(io);
  for (const h of hits) out.write(`${h.file}:${h.line} names a waiting changelog fragment: ${h.fragment}\n`);
  if (hits.length > 0) out.write(`${REMEDY}\n`);
  out.write(`fragment-name: ${hits.length} hit(s), ${waiting} fragment(s) waiting\n`);
  return flag === '--check' && hits.length > 0 ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { REMEDY, waitingFragments, audit, main };
