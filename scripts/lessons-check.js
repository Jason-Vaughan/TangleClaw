#!/usr/bin/env node
'use strict';

/**
 * The check of a checkout's own lessons files (#4365).
 *
 * A checkout may keep lessons in `.claude/rules/learnings/`. That folder is
 * git-ignored, so no reviewer and no CI run ever sees it, and Claude loads it
 * into its sessions: `core.md` always, any other file when a file that its
 * `paths:` globs match is read. A lessons file that grows without a limit is
 * paid for in every session, and nothing in the repository would notice. This
 * check runs in the push gate, the one place that looks at the checkout itself.
 *
 * The shape it asks for: one rule is one line, `- **L-<number>** <text>`. The
 * text behind a number stands once, under `## L-<number> <title>`, in a folder
 * that `core.md` names in a line `Detail folder: <path>`. That folder can serve
 * several checkouts, so it can hold details whose rule is not in this one.
 *
 * What it reports:
 *   - `core.md` over 12 KB, any other file over 16 KB
 *   - a rule line over 250 characters or without a number, text under a rule, a
 *     file without any rule, a file that cannot be read
 *   - a number that two rules have, or that has two details
 *   - a rule without a detail, when the detail folder can be read
 *   - a `paths:` glob that no tracked file matches, and `paths:` in `core.md`
 *
 * It warns first. Once a run finds nothing to report it leaves a marker beside
 * the files, and from then on a fault blocks the push: a checkout whose lessons
 * were never put in order is not stopped by them, and one that was in order
 * cannot slide back. No lessons at all, or no detail folder on this machine, is
 * said and passes.
 *
 * Usage: node scripts/lessons-check.js
 * Exit 0 when there is nothing to report or it only warns, 1 when it blocks, 2 on a usage error.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { _globToRegExp } = require('../lib/wrap-steps/changelog-coverage');

const ROOT = path.join(__dirname, '..');
const RULES_DIR = path.join('.claude', 'rules', 'learnings');
const CORE_FILE = 'core.md';
const CORE_MAX_BYTES = 12 * 1024;
const AREA_MAX_BYTES = 16 * 1024;
const RULE_MAX_CHARS = 250;

/** Written beside the lessons by the first run without a fault. Not a `.md` file, so no session loads it. */
const MARKER = '.within-limits';

const RULE_NUMBER = /^- \*\*(L-\d{3,})\*\* \S/;
const DETAIL_NUMBER = /^## (L-\d{3,})\b/;
const DETAIL_FOLDER = /^Detail folder: *(\S.*?) *$/m;

/** What a read says when the file or folder is not there or may not be read. */
const UNREADABLE = Object.freeze(['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM']);

/**
 * What a read gives, or null when the file or folder is not there or may not be read.
 * @template T
 * @param {function(): T} read
 * @returns {T|null}
 */
function readable(read) {
  try {
    return read();
  } catch (err) {
    if (UNREADABLE.includes(err.code)) return null;
    throw err;
  }
}

/**
 * The `.md` files under a folder, sorted, or null when it cannot be read.
 * @param {string} dir
 * @param {boolean} recursive - Claude loads the rules folder with its subfolders; the detail folder's subfolders hold old texts
 * @returns {string[]|null}
 */
function markdownFiles(dir, recursive) {
  const names = readable(() => fs.readdirSync(dir, { recursive }));
  return names && names.filter((name) => name.endsWith('.md')).sort();
}

/**
 * `src/{a,b}/*.js` as `src/a/*.js` and `src/b/*.js`; a glob without braces as itself.
 * @param {string} glob
 * @returns {string[]}
 */
function expandBraces(glob) {
  const group = /\{([^{}]*)\}/.exec(glob);
  if (!group) return [glob];
  const [before, after] = [glob.slice(0, group.index), glob.slice(group.index + group[0].length)];
  return group[1].split(',').flatMap((part) => expandBraces(before + part + after));
}

/**
 * Split a lessons file into its `paths:` globs and its lines.
 * @param {string} text
 * @returns {{globs: string[], lines: string[]}} No globs means that Claude always loads the file
 */
function parseRulesFile(text) {
  const lines = text.split(/\r?\n/);
  const end = lines[0].trim() === '---' ? lines.findIndex((line, i) => i > 0 && line.trim() === '---') : -1;
  if (end === -1) return { globs: [], lines };
  const head = lines.slice(1, end);
  const at = head.findIndex((line) => line.startsWith('paths:'));
  if (at === -1) return { globs: [], lines: lines.slice(end + 1) };
  const block = head.slice(at + 1);
  const next = block.findIndex((line) => /^[^\s#-]/.test(line));
  const values = [
    ...head[at].slice('paths:'.length).replace(/(^|\s)#.*$/, '').matchAll(/"([^"]+)"|'([^']+)'|([^\s,[\]"']+)/g),
    ...(next === -1 ? block : block.slice(0, next)).flatMap((line) => [...line.matchAll(/^\s*- +(?:"([^"]+)"|'([^']+)'|([^\s"']+))/g)])
  ];
  const globs = values.map((m) => (m[1] || m[2] || m[3]).replace(/^(?:\.?\/)+/, ''));
  return { globs: [...new Set(globs.flatMap(expandBraces))], lines: lines.slice(end + 1) };
}

/**
 * Read the numbers in the detail folder that `core.md` names.
 * @param {string} coreText
 * @returns {{counts: Map<string, number>|null, note: string|null}} How often each number has a detail; null and the reason when the folder cannot be read
 */
function readDetails(coreText) {
  const named = DETAIL_FOLDER.exec(coreText);
  if (!named) return { counts: null, note: `${CORE_FILE} names no detail folder, so the details were not checked` };
  const dir = named[1].replace(/^~(?=\/)/, os.homedir());
  const texts = markdownFiles(dir, false)?.map((name) => readable(() => fs.readFileSync(path.join(dir, name), 'utf8')));
  if (!texts || texts.includes(null)) return { counts: null, note: 'the detail folder is not on this machine or cannot be read, so the details were not checked' };
  const counts = new Map();
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      const number = DETAIL_NUMBER.exec(line)?.[1];
      if (number) counts.set(number, (counts.get(number) || 0) + 1);
    }
  }
  return { counts, note: null };
}

/**
 * The files git tracks, `/`-separated.
 * @param {string} root
 * @returns {string[]}
 */
function gitFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
}

/**
 * Check one lessons file on its own: size, shape of each rule, reach of its globs.
 * @param {string} name - Relative to the lessons folder
 * @param {string|null} text - Null when the file cannot be read
 * @param {function(): string[]} trackedFiles
 * @returns {{faults: string[], numbers: string[]}}
 */
function checkFile(name, text, trackedFiles) {
  if (text === null) return { faults: [`${name}: cannot be read`], numbers: [] };
  const faults = [];
  const numbers = [];
  const limit = name === CORE_FILE ? CORE_MAX_BYTES : AREA_MAX_BYTES;
  const bytes = Buffer.byteLength(text);
  if (bytes > limit) faults.push(`${name}: ${bytes} bytes, the limit is ${limit}`);
  const { globs, lines } = parseRulesFile(text);
  if (name === CORE_FILE && globs.length > 0) faults.push(`${name}: has paths:, so not every session loads it`);
  for (const glob of globs) {
    const matcher = _globToRegExp(glob);
    if (!trackedFiles().some((file) => matcher.test(file))) faults.push(`${name}: no tracked file matches paths: ${glob}`);
  }
  let unnumbered = 0;
  const first = lines.findIndex((line) => line.startsWith('- '));
  if (first === -1) faults.push(`${name}: has no rule (- **L-<number>** <text>)`);
  const loose = lines.slice(first).filter((line) => first !== -1 && line.trim() !== '' && !/^(- |#+ )/.test(line)).length;
  if (loose > 0) faults.push(`${name}: ${loose} line(s) of text after the first rule; a rule is one line`);
  for (const line of lines.filter((l) => l.startsWith('- '))) {
    const number = RULE_NUMBER.exec(line)?.[1];
    const length = [...line.trimEnd()].length;
    if (number) numbers.push(number);
    else unnumbered += 1;
    if (length > RULE_MAX_CHARS) faults.push(`${name}: ${number || 'a rule without a number'} has ${length} characters, the limit is ${RULE_MAX_CHARS}`);
  }
  if (unnumbered > 0) faults.push(`${name}: ${unnumbered} rule line(s) without a number (- **L-<number>** <text>)`);
  return { faults, numbers };
}

/**
 * Check all lessons of a checkout.
 * @param {string} root
 * @param {function(): string[]} trackedFiles
 * @returns {{files: number, rules: number, faults: string[], notes: string[]}|null} Null when the checkout has no lessons
 */
function audit(root, trackedFiles) {
  const dir = path.join(root, RULES_DIR);
  const files = markdownFiles(dir, true) || [];
  if (files.length === 0) return null;
  const texts = new Map(files.map((name) => [name, readable(() => fs.readFileSync(path.join(dir, name), 'utf8'))]));
  const checked = files.map((name) => checkFile(name, texts.get(name), trackedFiles));
  const faults = checked.flatMap((c) => c.faults);
  const numbers = checked.flatMap((c) => c.numbers);
  const rules = new Set(numbers);
  for (const number of rules) {
    const times = numbers.filter((n) => n === number).length;
    if (times > 1) faults.push(`${number}: ${times} rules have this number`);
  }
  const { counts, note } = readDetails(texts.get(CORE_FILE) || '');
  const notes = note ? [note] : [];
  if (counts) {
    for (const number of rules) if (!counts.has(number)) faults.push(`${number}: has no detail`);
    for (const [number, times] of counts) if (times > 1) faults.push(`${number}: ${times} details have this number`);
    const elsewhere = [...counts.keys()].filter((number) => !rules.has(number)).length;
    if (elsewhere > 0) notes.push(`${elsewhere} detail(s) belong to rules that this checkout does not have`);
  }
  return { files: files.length, rules: rules.size, faults, notes };
}

/**
 * The command line, and the push gate's first step.
 * @param {string[]} argv
 * @param {{stdout?: {write: function(string): any}, root?: string, trackedFiles?: function(): string[]}} [io]
 * @returns {number}
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  if (argv.length > 0) {
    out.write('usage: lessons-check.js\n');
    return 2;
  }
  const root = io.root || ROOT;
  let tracked;
  const result = audit(root, io.trackedFiles || (() => (tracked = tracked || gitFiles(root))));
  if (result === null) {
    out.write('lessons: this checkout has none\n');
    return 0;
  }
  const marker = path.join(root, RULES_DIR, MARKER);
  for (const note of result.notes) out.write(`lessons: note: ${note}\n`);
  if (result.faults.length === 0) {
    fs.writeFileSync(marker, 'The lessons beside this file were in order once. scripts/lessons-check.js now blocks a push when they are not.\n');
    out.write(`lessons: ${result.rules} rule(s) in ${result.files} file(s), in order\n`);
    return 0;
  }
  const blocks = fs.existsSync(marker);
  for (const fault of result.faults) out.write(`lessons: ${blocks ? 'fault' : 'warning'}: ${fault}\n`);
  out.write(blocks
    ? `lessons: ${result.faults.length} fault(s) in ${RULES_DIR}. Shorten or merge rules, or move text to the detail folder.\n`
    : `lessons: ${result.faults.length} warning(s) in ${RULES_DIR}. They block a push only after these files were in order once.\n`);
  return blocks ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { RULES_DIR, CORE_FILE, CORE_MAX_BYTES, AREA_MAX_BYTES, RULE_MAX_CHARS, MARKER, parseRulesFile, audit, main };
