#!/usr/bin/env node
'use strict';

/**
 * The test tier ledger: which of `test/*.test.js` is Small, Medium or Large,
 * and the static classifier that proposes and checks it.
 *
 * A tier is a promise about what a test file DOES at run time, not what it
 * loads: a product module may require `child_process` at its top and still
 * be fine in a Small test that never asks it to spawn.
 *
 *   small   starts no subprocess, opens no database, listens on no socket —
 *           pure in-process JavaScript
 *   medium  starts no subprocess; a temp SQLite database or an in-process
 *           HTTP server is fine
 *   large   anything, including subprocesses, tmux, git worktrees and CLIs
 *
 * The ledger (`test/tiers.json`) is the declaration; the runtime guards
 * (`test/helpers/preload-small.js`, `test/helpers/preload-medium.js`) are the
 * enforcement. This script sits between them: `--propose` reads a file's text
 * and names the fastest tier its visible requires allow, `--write` regenerates
 * the ledger from that scan, and `--check` refuses a ledger that is not total
 * (a test file missing or listed twice, or a listed file that no longer
 * exists) or that declares a file FASTER than its text allows. Declaring a
 * file slower than the scan says is always allowed: the guarded run is what
 * finds the subprocess a product module reaches, and demoting the file is the
 * honest answer, so `--write` keeps an existing slower declaration.
 *
 * The scan is deliberately shallow on the product side. It walks requires of
 * other files under `test/` (helpers and fixtures), because a helper that
 * spawns makes every test that loads it Large, but it does not walk into
 * `lib/`: that is the guard's job at run time, and a text scan of the product
 * would turn into a second require graph nobody maintains.
 *
 * The ledger also writes `.testament.toml`, the manifest Testament reads to
 * run the three tiers on a pool of machines: `--testament` generates it from
 * the ledger, the stage runner's own tier command lines and the area map
 * (`docs/areas.json`, which names the product area each test reports under),
 * and `--check` refuses a manifest that is not exactly what `--testament`
 * would write, so the declarations cannot drift apart.
 *
 * Usage: node scripts/test-tiers.js --check
 *        node scripts/test-tiers.js --list <small|medium|large>
 *        node scripts/test-tiers.js --propose [<file> ...]
 *        node scripts/test-tiers.js --write
 *        node scripts/test-tiers.js --testament
 * Exit 0 on success; `--check` exits 1 naming every failure.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TEST_DIR = path.join(ROOT, 'test');

/** The ledger's path. Tracked, so the declaration is reviewed like code. */
const DEFAULT_LEDGER = path.join(TEST_DIR, 'tiers.json');

/** The Testament manifest's path: the repository root, where `testament` looks for it. */
const DEFAULT_MANIFEST = path.join(ROOT, '.testament.toml');

/** The area map's path: which product area owns which source paths. */
const AREA_MAP = path.join(ROOT, 'docs', 'areas.json');

/** The tiers, fastest first. The index is the order `--check` compares by. */
const TIERS = Object.freeze(['small', 'medium', 'large']);

/**
 * What marks a file Large: it binds `child_process` AND calls a spawner. The
 * require alone is not a signal, because the guard refuses the call and not
 * the load. The call alone is not one either: `re.exec(` and SQLite's
 * `db.exec(` are not spawns, and a file that never binds `child_process`
 * cannot be calling one of its functions except through a product module,
 * which is the guard's to catch. Both together catch the destructured
 * `const { spawn } = require(...)` whose require line is far from the call.
 */
const CHILD_PROCESS_REQUIRE = /require\(\s*['"](?:node:)?child_process['"]\s*\)/;
const SPAWNER_CALL = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/;

/**
 * What marks a file at least Medium: it opens a database, listens, serves or
 * fetches. A require of the store facade or the server counts because a
 * test that loads either nearly always opens one, and a text scan cannot
 * tell the exception; such a test is declared medium and loses nothing.
 */
const MEDIUM_PATTERNS = Object.freeze([
  /\bnew\s+DatabaseSync\b/,
  /require\(\s*['"]\.\.\/lib\/store(?:\/[^'"]*)?['"]\s*\)/,
  /require\(\s*['"]\.\.\/server['"]\s*\)/,
  /require\(\s*['"](?:node:)?(?:net|http|https|http2|dgram)['"]\s*\)/,
  /\.listen\s*\(/,
  /\bcreateServer\s*\(/,
  /\bfetch\s*\(/,
  /\bhttp\.request\s*\(/
]);

/** A require of another file under `test/`: the scan follows these. */
const LOCAL_REQUIRE = /require\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;

/**
 * Comment text contributes nothing to a classification: a sentence like
 * "no child_process here" must not make a file Large. Block and line comments
 * are blanked before the patterns run; string contents are kept, because a
 * test that builds a `require` from pieces is rare and the guard catches it.
 *
 * @param {string} text - A JavaScript source
 * @returns {string} The same text with comments replaced by spaces
 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

/**
 * Resolve a local require the way node does for a file under `test/`.
 *
 * @param {string} fromFile - The requiring file's absolute path
 * @param {string} request - The require argument
 * @param {string} [testDir] - The directory the scan stays inside; `test/` by default
 * @returns {string|null} The absolute path of a file under `testDir`, or null
 *   when the request leaves it or names nothing that exists
 */
function resolveLocal(fromFile, request, testDir = TEST_DIR) {
  const base = path.resolve(path.dirname(fromFile), request);
  if (!base.startsWith(testDir + path.sep)) return null;
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * The fastest tier one text allows, from its own lines alone.
 *
 * @param {string} text - A JavaScript source
 * @returns {string} `small`, `medium` or `large`
 */
function classifyText(text) {
  const code = stripComments(text);
  if (CHILD_PROCESS_REQUIRE.test(code) && SPAWNER_CALL.test(code)) return 'large';
  if (MEDIUM_PATTERNS.some((re) => re.test(code))) return 'medium';
  return 'small';
}

/**
 * The fastest tier a file allows, following its requires of other files
 * under `test/` so a helper's subprocess counts against every test that
 * loads it.
 *
 * @param {string} file - Absolute path of a test file
 * @param {{readFile?: function(string): string, testDir?: string}} [io] - Injection seam:
 *   `testDir` is the directory the scan stays inside, `test/` by default
 * @returns {string} `small`, `medium` or `large`
 */
function classifyFile(file, io = {}) {
  const readFile = io.readFile || ((f) => fs.readFileSync(f, 'utf8'));
  const testDir = io.testDir || TEST_DIR;
  const seen = new Set();
  let slowest = 0;
  const visit = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    const text = readFile(f);
    slowest = Math.max(slowest, TIERS.indexOf(classifyText(text)));
    if (slowest === TIERS.length - 1) return;
    const code = stripComments(text);
    for (const m of code.matchAll(LOCAL_REQUIRE)) {
      const target = resolveLocal(f, m[1], testDir);
      if (target) visit(target);
    }
  };
  visit(file);
  return TIERS[slowest];
}

/**
 * Every test file the suite runs, as paths relative to the repository root,
 * sorted. This is the same set `node --test 'test/*.test.js'` sees.
 *
 * @returns {string[]}
 */
function suiteFiles() {
  return fs.readdirSync(TEST_DIR)
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => `test/${name}`)
    .sort();
}

/**
 * Read and shape-check the ledger.
 *
 * @param {string} [ledgerPath] - Defaults to `test/tiers.json`
 * @returns {{small: string[], medium: string[], large: string[]}}
 */
function loadLedger(ledgerPath = DEFAULT_LEDGER) {
  const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const ledger = {};
  for (const tier of TIERS) {
    if (!Array.isArray(raw[tier]) || raw[tier].some((f) => typeof f !== 'string')) {
      throw new Error(`tiers ledger: "${tier}" must be an array of file paths`);
    }
    ledger[tier] = raw[tier];
  }
  return ledger;
}

/**
 * Check a ledger against the files on disk and the scan.
 *
 * @param {{small: string[], medium: string[], large: string[]}} ledger
 * @param {{files?: string[], classify?: function(string): string}} [io] - Injection seam:
 *   `files` the suite's files, `classify` the scan, both relative-path based
 * @returns {{ok: boolean, failures: string[]}} Every failure named, in a stable order
 */
function checkLedger(ledger, io = {}) {
  const files = io.files || suiteFiles();
  const classify = io.classify || ((rel) => classifyFile(path.join(ROOT, rel)));
  const failures = [];
  const declared = new Map();
  for (const tier of TIERS) {
    for (const rel of ledger[tier]) {
      if (declared.has(rel)) failures.push(`listed twice: ${rel} (${declared.get(rel)} and ${tier})`);
      declared.set(rel, tier);
    }
  }
  const onDisk = new Set(files);
  for (const rel of files) {
    if (!declared.has(rel)) failures.push(`not in the ledger: ${rel}`);
  }
  for (const [rel, tier] of declared) {
    if (!onDisk.has(rel)) {
      failures.push(`in the ledger but not in the suite: ${rel} (${tier})`);
      continue;
    }
    const allowed = classify(rel);
    if (TIERS.indexOf(tier) < TIERS.indexOf(allowed)) {
      failures.push(`declared ${tier} but its text allows no faster than ${allowed}: ${rel}`);
    }
  }
  for (const tier of TIERS) {
    const sorted = [...ledger[tier]].sort();
    if (sorted.some((f, i) => f !== ledger[tier][i])) failures.push(`"${tier}" is not sorted`);
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Build a ledger from the scan, keeping any existing declaration that is
 * slower than the scan allows (a demotion the guarded run earned).
 *
 * @param {{small: string[], medium: string[], large: string[]}|null} existing - The current ledger, or null
 * @param {{files?: string[], classify?: function(string): string}} [io] - Injection seam
 * @returns {{small: string[], medium: string[], large: string[]}}
 */
function buildLedger(existing, io = {}) {
  const files = io.files || suiteFiles();
  const classify = io.classify || ((rel) => classifyFile(path.join(ROOT, rel)));
  const current = new Map();
  if (existing) for (const tier of TIERS) for (const rel of existing[tier]) current.set(rel, tier);
  const ledger = { small: [], medium: [], large: [] };
  for (const rel of files) {
    const scanned = classify(rel);
    const kept = current.get(rel);
    const tier = kept && TIERS.indexOf(kept) > TIERS.indexOf(scanned) ? kept : scanned;
    ledger[tier].push(rel);
  }
  for (const tier of TIERS) ledger[tier].sort();
  return ledger;
}

/** The text at the top of the written ledger: what each tier promises. */
const LEDGER_COMMENT = Object.freeze([
  'Which tier each test file is in (#2498). The tier is a promise about what the file DOES',
  'at run time (not what it loads), and test/helpers/preload-<tier>.js enforces it when the',
  'tier runs:',
  '  small   starts no subprocess, opens no node:sqlite database, listens on no socket',
  '  medium  starts no subprocess',
  '  large   anything',
  'Every test/*.test.js is listed exactly once. `node scripts/test-tiers.js --check` refuses a',
  'file that is missing, listed twice, gone, or declared faster than its text allows; declaring',
  'a file slower than the scan says is always allowed, and is how a file is demoted when the',
  'guarded run shows product code it calls starting a process or opening a database.',
  '`--write` regenerates this file from the scan and keeps those demotions.'
]);

/**
 * Serialize a ledger the way the tracked file is written.
 *
 * @param {{small: string[], medium: string[], large: string[]}} ledger
 * @returns {string}
 */
function formatLedger(ledger) {
  return `${JSON.stringify({ _comment: LEDGER_COMMENT, ...ledger }, null, 2)}\n`;
}

/**
 * Seconds a Testament batch may run before it is killed. A killed batch
 * reports none of its files, so the bound sits far above anything one file
 * takes here: six times the stage runner's per-test timeout for a guarded
 * tier, and above the whole suite run in one process on a laptop.
 */
const TESTAMENT_BATCH_TIMEOUT_S = 1800;

/**
 * The command a Testament `files` suite runs for one tier: the stage runner's
 * own command line for that tier (guard, timeout and junit reporter
 * included), with Testament's placeholders where the files and the report
 * path go, and one file at a time because the pool is the parallelism.
 *
 * @param {string} tier - `small` | `medium` | `large`
 * @returns {string[]} The command, starting with `node`
 */
function testamentCommand(tier) {
  // Required here, not at the top: the stage runner requires this module.
  const stage = require('./test-stage');
  const argv = stage.tierArgv(tier, ['{files}'], '{junit}');
  argv.splice(1, 0, '--test-concurrency=1');
  return ['node', ...argv];
}

/**
 * A TOML basic string. JSON's escapes (`\"`, `\\`, `\n`, `\uXXXX` and the
 * rest it emits) are all valid TOML escapes, so JSON's quoting is TOML's.
 *
 * @param {string} value
 * @returns {string}
 */
function tomlString(value) {
  return JSON.stringify(value);
}

/**
 * Read the area map.
 *
 * @returns {Object<string, {paths: string[]}>} Each area's name and the source globs it owns
 */
function loadAreas() {
  return JSON.parse(fs.readFileSync(AREA_MAP, 'utf8')).areas;
}

/**
 * The names a test file can start with to belong to an area. A test is named
 * for the module it tests, so an area answers to its own name (`sessions`,
 * and `session`) and to each module it owns: the file's name, the part before
 * a `*`, or the directory a `/**` spans. An area's own name beats a module of
 * the same name in another area; between two modules, the first declared wins.
 *
 * @param {Object<string, {paths: string[]}>} areas - The area map
 * @returns {Map<string, string>} Test-name prefix to area name
 */
function areaPrefixes(areas) {
  const prefixes = new Map();
  const add = (raw, area) => {
    const prefix = raw.replace(/^_+|-+$/g, '');
    if (prefix && !prefixes.has(prefix)) prefixes.set(prefix, area);
  };
  for (const area of Object.keys(areas)) add(area, area);
  for (const area of Object.keys(areas)) add(area.replace(/s$/, ''), area);
  for (const [area, { paths }] of Object.entries(areas)) {
    for (const glob of paths) {
      const segments = glob.split('/');
      const last = segments.at(-1) === '**' ? segments.at(-2) : segments.at(-1);
      add(last.replace(/\.js$/, '').replace(/\*.*$/, ''), area);
    }
  }
  return prefixes;
}

/**
 * The area a test file reports under, from its name alone: the longest run of
 * its leading `-` separated words that is an area's prefix. A test of a
 * module's route or page is named `api-<module>` or `ui-<module>`, so those
 * two words are set aside when the whole name matches nothing.
 *
 * @param {string} rel - A test file, `test/<name>.test.js`
 * @param {Map<string, string>} prefixes - From `areaPrefixes`
 * @returns {string|null} The area's name, or null when the name says nothing
 */
function areaOfTest(rel, prefixes) {
  const name = path.basename(rel, '.test.js');
  for (const candidate of [name, name.replace(/^(?:api|ui)-/, '')]) {
    const words = candidate.split('-');
    for (let n = words.length; n > 0; n -= 1) {
      const area = prefixes.get(words.slice(0, n).join('-'));
      if (area) return area;
    }
  }
  return null;
}

/**
 * One tier's Testament areas. Each area's files are written as the shortest
 * word-prefix globs that match no other file of the tier, because Testament
 * allows an area 64 globs and one area here has nearly that many files. A
 * file no area claims is left out, and Testament reports it `(unassigned)`.
 *
 * @param {string[]} files - The tier's test files
 * @param {Object<string, {paths: string[]}>} areas - The area map
 * @returns {Object<string, string[]>} Area name to globs, in the map's order, areas with no test omitted
 */
function tierAreas(files, areas) {
  const prefixes = areaPrefixes(areas);
  const areaOf = new Map(files.map((rel) => [rel, areaOfTest(rel, prefixes)]));
  const globs = new Map(Object.keys(areas).map((area) => [area, new Set()]));
  for (const [rel, area] of areaOf) {
    if (!area) continue;
    const words = rel.slice(0, -'.test.js'.length).split('-');
    const prefix = words.map((_, i) => words.slice(0, i + 1).join('-'))
      .find((p) => files.every((f) => !f.startsWith(p) || areaOf.get(f) === area));
    globs.get(area).add(prefix ? `${prefix}*` : rel);
  }
  return Object.fromEntries([...globs].filter(([, set]) => set.size > 0).map(([area, set]) => [area, [...set].sort()]));
}

/**
 * Serialize the Testament manifest for a ledger: one `files` suite per tier,
 * each listing the tier's paths (a literal path is a glob that matches only
 * itself), with the product areas its tests report under. Testament refuses
 * a `files` suite with no files, so an empty tier is refused here, by name,
 * rather than written into a manifest that fails on the pool.
 *
 * @param {{small: string[], medium: string[], large: string[]}} ledger
 * @param {{command?: function(string): string[], areas?: Object<string, {paths: string[]}>}} [io] - Injection
 *   seam: the per-tier command, and the area map
 * @returns {string} The manifest's text
 */
function formatTestament(ledger, io = {}) {
  const command = io.command || testamentCommand;
  const areas = io.areas || loadAreas();
  const lines = [
    '# Generated from test/tiers.json and docs/areas.json by `node scripts/test-tiers.js --testament`;',
    '# do not edit by hand. `node scripts/test-tiers.js --check` refuses this file when it differs from',
    '# what that command writes. What it declares and how the pool is set up: docs/test-pyramid.md.',
    '#',
    '# Container executor (#2733): the pool builds .devcontainer/Dockerfile, which gives every',
    '# tier tmux, git and the other CLIs the Large tier drives. No setup steps: the suite has no',
    "# dependencies to install. Each suite runs one file per process because node's junit report",
    '# before Node 24 does not say which file a test was in.',
    'manifest_version = 3',
    `name = ${tomlString('tangleclaw')}`,
    `executor = ${tomlString('container')}`,
    `env_inputs = [${tomlString('.devcontainer/Dockerfile')}, ${tomlString('.node-version')}]`,
    `batch_timeout_s = ${TESTAMENT_BATCH_TIMEOUT_S}`,
    '',
    '[image]',
    `dockerfile = ${tomlString('.devcontainer/Dockerfile')}`,
    `inputs = [${tomlString('.devcontainer/Dockerfile')}]`,
    '',
    '[setup]',
    'steps = []'
  ];
  for (const tier of TIERS) {
    if (ledger[tier].length === 0) throw new Error(`testament manifest: the "${tier}" tier is empty, and Testament refuses a files suite with no files`);
    lines.push(
      '',
      `[suites.${tier}]`,
      `adapter = ${tomlString('files')}`,
      `cwd = ${tomlString('.')}`,
      'files = [',
      ...ledger[tier].map((rel) => `  ${tomlString(rel)},`),
      ']',
      `command = [${command(tier).map(tomlString).join(', ')}]`,
      'one_file_per_process = true'
    );
    const grouped = Object.entries(tierAreas(ledger[tier], areas));
    if (grouped.length > 0) {
      lines.push('', `[suites.${tier}.areas]`, ...grouped.map(([area, globs]) => `${area} = [${globs.map(tomlString).join(', ')}]`));
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Check the manifest on disk against the one the ledger generates.
 *
 * @param {{small: string[], medium: string[], large: string[]}} ledger
 * @param {string|null} text - The manifest's text, or null when the file does not exist
 * @param {{command?: function(string): string[], areas?: Object<string, {paths: string[]}>}} [io] - Injection
 *   seam, as for `formatTestament`
 * @returns {string[]} Every failure named; empty when the manifest is current
 */
function checkManifest(ledger, text, io = {}) {
  const fix = 'run `node scripts/test-tiers.js --testament`';
  let expected;
  try {
    expected = formatTestament(ledger, io);
  } catch (err) {
    return [err.message];
  }
  if (text === null) return [`.testament.toml is missing: ${fix}`];
  if (text !== expected) return [`.testament.toml is not what test/tiers.json and docs/areas.json generate: ${fix}`];
  return [];
}

/**
 * Parse argv into one command.
 *
 * @param {string[]} argv - Arguments after the script name
 * @returns {{command: string, tier?: string, files?: string[]}}
 */
function parseArgs(argv) {
  const [flag, ...rest] = argv;
  if (flag === '--check' && rest.length === 0) return { command: 'check' };
  if (flag === '--write' && rest.length === 0) return { command: 'write' };
  if (flag === '--testament' && rest.length === 0) return { command: 'testament' };
  if (flag === '--propose') return { command: 'propose', files: rest };
  if (flag === '--list' && rest.length === 1 && TIERS.includes(rest[0])) return { command: 'list', tier: rest[0] };
  throw new Error('usage: test-tiers.js --check | --list <small|medium|large> | --propose [<file> ...] | --write | --testament');
}

/**
 * Read a file that may not exist.
 *
 * @param {string} file
 * @returns {string|null} Its text, or null when there is no such file
 */
function readIfPresent(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Run one command and return the process exit code.
 *
 * @param {string[]} argv - Arguments after the script name
 * @param {{stdout?: {write: function(string): any}, ledgerPath?: string, manifestPath?: string}} [io] - Injection seam
 * @returns {number} 0 on success, 1 on a failed check or a usage error
 */
function main(argv, io = {}) {
  const out = io.stdout || process.stdout;
  const ledgerPath = io.ledgerPath || DEFAULT_LEDGER;
  const manifestPath = io.manifestPath || DEFAULT_MANIFEST;
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    out.write(`${err.message}\n`);
    return 1;
  }
  if (parsed.command === 'propose') {
    const files = parsed.files.length > 0 ? parsed.files : suiteFiles();
    for (const rel of files) out.write(`${classifyFile(path.resolve(ROOT, rel))}\t${rel}\n`);
    return 0;
  }
  if (parsed.command === 'write') {
    const existing = fs.existsSync(ledgerPath) ? loadLedger(ledgerPath) : null;
    const ledger = buildLedger(existing);
    fs.writeFileSync(ledgerPath, formatLedger(ledger));
    out.write(`wrote ${path.relative(ROOT, ledgerPath)}: ${TIERS.map((t) => `${t} ${ledger[t].length}`).join(', ')}\n`);
    return 0;
  }
  const ledger = loadLedger(ledgerPath);
  if (parsed.command === 'list') {
    for (const rel of ledger[parsed.tier]) out.write(`${rel}\n`);
    return 0;
  }
  if (parsed.command === 'testament') {
    let text;
    try {
      text = formatTestament(ledger);
    } catch (err) {
      out.write(`${err.message}\n`);
      return 1;
    }
    fs.writeFileSync(manifestPath, text);
    out.write(`wrote ${path.relative(ROOT, manifestPath)}: ${TIERS.map((t) => `${t} ${ledger[t].length}`).join(', ')}\n`);
    return 0;
  }
  const failures = [...checkLedger(ledger).failures, ...checkManifest(ledger, readIfPresent(manifestPath))];
  if (failures.length === 0) {
    out.write(`tiers ledger ok: ${TIERS.map((t) => `${t} ${ledger[t].length}`).join(', ')}; .testament.toml current\n`);
    return 0;
  }
  for (const line of failures) out.write(`${line}\n`);
  out.write(`tiers ledger: ${failures.length} failure(s)\n`);
  return 1;
}

module.exports = {
  TIERS, DEFAULT_LEDGER, DEFAULT_MANIFEST, LEDGER_COMMENT, TESTAMENT_BATCH_TIMEOUT_S, stripComments,
  classifyText, classifyFile, suiteFiles, loadLedger, checkLedger, buildLedger, formatLedger,
  testamentCommand, loadAreas, areaPrefixes, areaOfTest, tierAreas, formatTestament, checkManifest, parseArgs, main
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
