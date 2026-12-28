'use strict';

/*
 * #2299 — `docs/tc-cli-reference.md` keeps up with the `tc` roster.
 *
 * The page is prose a person edits; the roster is what `tc --help` prints from
 * `lib/tc-verbs.js#VERB_ROSTER`. Nothing else fails when a verb is added and
 * the page is not touched, so this reads the verbs from the help of the head
 * under test and asks the page for a table row for each one.
 *
 * `tc --help` answers before it reads any environment, so it runs here with no
 * API, no launch identity, no pane, and nothing to stub. The one variable it
 * gets is where starting `tc` may refresh its staged copy: with none, that is
 * the live install of whoever runs the suite (#3967).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { VERB_ROSTER, CHUNK_BOUNDARY_SUBVERBS, renderUsage, renderFamilyHelp, renderHelpManifest } = require('../lib/tc-verbs');
const { baseDir } = require('../lib/tangleclaw-home');
const { IMPLEMENTATION_SUBVERBS } = require('../lib/operating-primer');

const ROOT = path.join(__dirname, '..');
const { helpForms } = require('../docs/cli-help-index.json');
const TC_BIN = path.join(ROOT, 'bin', 'tc');
const PAGE = fs.readFileSync(path.join(ROOT, 'docs', 'tc-cli-reference.md'), 'utf8');

/**
 * The top-level verbs `tc --help` lists, in its order. Each usage line in the
 * help is indented two spaces and starts with `tc <verb>`; its summary line is
 * indented further and is not read.
 * @returns {string[]}
 */
function helpVerbs() {
  const r = spawnSync(process.execPath, [TC_BIN, '--help'], { env: { TANGLECLAW_HOME: baseDir() }, encoding: 'utf8' });
  assert.equal(r.status, 0, `tc --help exited ${r.status}: ${r.stderr}`);
  const verbs = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^ {2}tc ([a-z][a-z-]*)\b/.exec(line);
    if (m && !verbs.includes(m[1])) verbs.push(m[1]);
  }
  return verbs;
}

/**
 * The verbs the page gives a table row of their own: a row whose first cell
 * starts with a backticked `tc <verb>` command.
 * @param {string} page - The page's markdown
 * @returns {Set<string>}
 */
function pageRowVerbs(page) {
  const verbs = new Set();
  for (const m of page.matchAll(/^\| `tc ([a-z][a-z-]*)[ `]/gm)) verbs.add(m[1]);
  return verbs;
}

describe('docs/tc-cli-reference.md names every verb tc --help lists (#2299)', () => {
  const verbs = helpVerbs();
  const onPage = pageRowVerbs(PAGE);

  it('reads every verb from the help, so a parse that misses some cannot pass', () => {
    assert.deepEqual(verbs, VERB_ROSTER.map((v) => v.id));
  });

  for (const verb of verbs) {
    it(`has a table row for tc ${verb}`, () => {
      assert.ok(onPage.has(verb), `docs/tc-cli-reference.md has no table row starting \`tc ${verb}\`; describe the verb there`);
    });
  }

  it('gives no row to a verb tc does not have', () => {
    const unknown = [...onPage].filter((v) => !verbs.includes(v));
    assert.deepEqual(unknown, [], `rows for verbs tc --help does not list: ${unknown.join(', ')}`);
  });

  it('finds no row for a verb the page does not mention, so the check is not vacuous', () => {
    const without = PAGE.replace(/^\| `tc learnings`.*\n/gm, '');
    assert.equal(pageRowVerbs(without).has('learnings'), false);
  });
});

/**
 * Whether the page gives one specific subverb its own table row: a row
 * whose command cell starts with the exact `tc <verb> <subverbId>` prefix
 * (a space or closing backtick immediately after, so `tc bridge nickname`
 * does not satisfy `tc bridge nickname set`'s own, more specific check).
 * @param {string} page
 * @param {string} verb
 * @param {string} subverbId - May itself contain a space (e.g. `nickname set`).
 * @returns {boolean}
 */
function pageHasSubverbRow(page, verb, subverbId) {
  const escaped = `tc ${verb} ${subverbId}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\| \`${escaped}[ \`]`, 'm').test(page);
}

describe('docs/tc-cli-reference.md names every IMPLEMENTED subverb too, not just the top-level verb (Architect Ruling A2070, PRR-B I-Gate Round 4 on PR #2841)', () => {
  // The top-level check above passed while the page had no row at all for
  // `tc message retract` or `tc candidate status`, because it only ever
  // asked "does this VERB have a row" -- never "does this SUBVERB". Checked
  // against lib/tc-verbs.js's own `*_SUBVERBS` ground truth (the same
  // source lib/operating-primer.js#subverbManifestParity checks
  // SUBVERB_MANIFEST against), not the manifest, so a manifest that already
  // agrees with itself cannot mask a gap in the page.
  for (const [verb, subverbIds] of Object.entries(IMPLEMENTATION_SUBVERBS)) {
    for (const subverbId of subverbIds) {
      it(`has a table row for tc ${verb} ${subverbId}`, () => {
        assert.ok(pageHasSubverbRow(PAGE, verb, subverbId),
          `docs/tc-cli-reference.md has no row starting \`tc ${verb} ${subverbId}\`; describe the subverb there`);
      });
    }
  }
});

it('shows intentional cross-fleet sends and replies and the blocked policy', () => {
  assert.match(PAGE, /tc message send --cross-fleet <workspace-id>/);
  assert.match(PAGE, /--allow-cross-fleet/);
  assert.match(PAGE, /--cross-fleet --in-reply-to/);
  assert.match(PAGE, /blocked.*CROSS_FLEET_FORBIDDEN/);
});

describe('docs/tc-cli-reference.md documents --no-wake and single-action-owner targeting (#3155)', () => {
  it('has a row for `tc message send --no-wake`', () => {
    assert.match(PAGE, /\| `tc message send --no-wake /);
  });

  it('codifies single-action-owner targeting in prose, not just a table row', () => {
    assert.match(PAGE, /owns the next action/);
    assert.match(PAGE, /--no-wake/);
  });
});

describe('every form of help the page names answers (#4409)', () => {
  /** Run `tc` with nothing it could reach a server or a pane with. */
  const tc = (args) => {
    const r = spawnSync(process.execPath, [TC_BIN, ...args], { env: { TANGLECLAW_HOME: baseDir() }, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  /**
   * Run `tc` for its JSON. That loads the store, whose `node:sqlite` makes Node
   * itself write one notice of two lines to stderr. Those are taken out, and
   * nothing else is; the JSON on stdout is never touched.
   */
  const tcJson = (args) => {
    const r = tc(args);
    return { ...r, stderr: r.stderr.replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature.*\n\(Use `node --trace-warnings .*\n/, '') };
  };
  /** What a form answers when all is well. */
  const answer = (stdout) => ({ code: 0, stdout, stderr: '' });

  const tested = {
    tc: () => assert.deepEqual(tc([]), { code: 1, stdout: '', stderr: renderUsage() }),
    'tc --help': () => assert.deepEqual(tc(['--help']), answer(renderUsage())),
    'tc -h': () => assert.deepEqual(tc(['-h']), answer(renderUsage())),
    'tc --help --json': () => assert.deepEqual(tcJson(['--help', '--json']), answer(renderHelpManifest())),
    'tc -h --json': () => assert.deepEqual(tcJson(['-h', '--json']), answer(renderHelpManifest())),
    'tc help --json': () => assert.deepEqual(tcJson(['help', '--json']), answer(renderHelpManifest())),
    'tc <verb> --help': () => {
      for (const verb of VERB_ROSTER) assert.deepEqual(tc([verb.id, '--help']), answer(renderFamilyHelp(verb)), verb.id);
      const [first] = VERB_ROSTER;
      assert.deepEqual(tc([first.id, '--help', '--json']), answer(renderFamilyHelp(first)), 'the help of a verb is text, also with --json');
    },
    'tc <verb> -h': () => {
      for (const verb of VERB_ROSTER) assert.deepEqual(tc([verb.id, '-h']), answer(renderFamilyHelp(verb)), verb.id);
    },
    'tc chunk-boundary <step> --help': () => stepHelp('--help'),
    'tc chunk-boundary <step> -h': () => stepHelp('-h')
  };

  /**
   * The help of every step. It comes after `tc` has read its environment, so
   * the verb is run here, with nothing it could ask a server by.
   */
  async function stepHelp(flag) {
    const verb = VERB_ROSTER.find((v) => v.id === 'chunk-boundary');
    for (const step of CHUNK_BOUNDARY_SUBVERBS) {
      const r = await verb.run({ argv: [step, flag] });
      assert.equal(r.code, 0, step);
      assert.match(r.stdout, new RegExp(`^usage: tc chunk-boundary ${step} .*\\n$`));
    }
  }

  it('has a test for each form docs/cli-help-index.json lists, and no other', () => {
    assert.deepEqual(Object.keys(tested).sort(), [...helpForms].sort());
  });

  for (const [form, test] of Object.entries(tested)) it(`\`${form}\` answers`, test);
});
