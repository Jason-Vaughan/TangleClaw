'use strict';

/**
 * `scripts/lessons-check.js` (#4365): the check of a checkout's own, git-ignored
 * lessons files. Every lesson in here is invented. The files are written to a
 * temporary checkout; the list of tracked files is given, so nothing is spawned.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lessons = require('../scripts/lessons-check');

const TRACKED = Object.freeze(['server.js', 'lib/garden.js', 'lib/beds/rose.js', 'public/garden.html', 'docs/a.md']);

/** In every invented rule and detail. The check must never print it. */
const TEXT = 'Water the roses';

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lessons-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/**
 * One invented rule line.
 * @param {number} n
 * @param {string} [more]
 * @returns {string}
 */
function rule(n, more = '') {
  return `- **L-${n}** ${TEXT}${more}.\n`;
}

/**
 * One invented detail.
 * @param {number} n
 * @returns {string}
 */
function detail(n) {
  return `\n## L-${n} Roses\n\n${TEXT}, because they were dry.\n`;
}

/**
 * The head of a `core.md` that names the detail folder of this test.
 * @returns {string}
 */
function coreHead() {
  return `# Lessons: core\n\nDetail folder: ${path.join(tmp, 'details')}\n\n`;
}

/**
 * A `core.md` with a line of filler above its rule, so that the whole has this many bytes.
 * @param {number} bytes
 * @returns {string}
 */
function coreOf(bytes) {
  const rest = `# Lessons: core\n\n\n${coreHead().split('\n').slice(2).join('\n')}${rule(901)}`;
  return rest.replace('\n\n\n', `\n\n${'x'.repeat(bytes - rest.length)}\n`);
}

/**
 * The files of a checkout whose lessons are in order.
 * @returns {{rules: Object<string, string>, details: Object<string, string>}}
 */
function inOrder() {
  return {
    rules: {
      'core.md': coreHead() + rule(901),
      'garden.md': `---\npaths:\n  - "lib/**/*.js"\n---\n# Lessons: garden\n\n${rule(902)}${rule(903)}`
    },
    details: { 'core.md': `# Details\n${detail(901)}`, 'garden.md': `# Details\n${detail(902)}${detail(903)}` }
  };
}

/**
 * Write the files and run the check on them.
 * @param {{rules: Object<string, string>, details: Object<string, string>}} files
 * @returns {{code: number, text: string}}
 */
function run({ rules, details }) {
  const put = (dir, entries) => {
    for (const [name, text] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
  };
  put(path.join(tmp, lessons.RULES_DIR), rules);
  put(path.join(tmp, 'details'), details);
  return again();
}

/**
 * Run the check on what is there.
 * @returns {{code: number, text: string}}
 */
function again() {
  let text = '';
  const code = lessons.main([], { root: tmp, trackedFiles: () => TRACKED, stdout: { write: (s) => { text += s; } } });
  assert.ok(!text.includes(TEXT), `the check printed the text of a lesson:\n${text}`);
  return { code, text };
}

/** @returns {string} Where the marker of this test's checkout stands */
const marker = () => path.join(tmp, lessons.RULES_DIR, lessons.MARKER);

describe('lessons-check: a checkout without faults', () => {
  it('says that there are no lessons, and passes', () => {
    assert.deepEqual(again(), { code: 0, text: 'lessons: this checkout has none\n' });
    fs.mkdirSync(path.join(tmp, lessons.RULES_DIR), { recursive: true });
    assert.deepEqual(again(), { code: 0, text: 'lessons: this checkout has none\n' });
    assert.equal(fs.existsSync(marker()), false);
  });

  it('passes lessons that are in order, and remembers it beside them in a file no session loads', () => {
    assert.deepEqual(run(inOrder()), { code: 0, text: 'lessons: 3 rule(s) in 2 file(s), in order\n' });
    assert.equal(fs.existsSync(marker()), true);
    assert.equal(marker().endsWith('.md'), false);
  });

  it('allows exactly the limits, and counts characters, not bytes', () => {
    const files = inOrder();
    const line = rule(902).trimEnd();
    files.rules['garden.md'] = files.rules['garden.md'].replace(rule(902), `${line}${'ü'.repeat(249 - line.length)}🌹\n`);
    files.rules['core.md'] = coreOf(12 * 1024);
    files.rules['garden.md'] += '\n'.repeat(16 * 1024 - Buffer.byteLength(files.rules['garden.md']));
    assert.deepEqual(run(files), { code: 0, text: 'lessons: 3 rule(s) in 2 file(s), in order\n' });
  });

  it('passes a checkout that was in order and then lost its lessons', () => {
    run(inOrder());
    for (const name of ['core.md', 'garden.md']) fs.rmSync(path.join(tmp, lessons.RULES_DIR, name));
    assert.deepEqual(again(), { code: 0, text: 'lessons: this checkout has none\n' });
  });
});

/** Each fault: what is changed in the files that are in order, and what the check says about it. */
const FAULTS = [
  ['core.md over 12 KB', (f) => { f.rules['core.md'] = coreOf(12 * 1024 + 1); }, 'core.md: 12289 bytes, the limit is 12288'],
  ['another file over 16 KB', (f) => { f.rules['garden.md'] += '\n'.repeat(16 * 1024 + 1 - f.rules['garden.md'].length); }, 'garden.md: 16385 bytes, the limit is 16384'],
  ['a rule over 250 characters', (f) => { f.rules['core.md'] = coreHead() + rule(901, 'x'.repeat(251 - rule(901).trimEnd().length)); }, 'core.md: L-901 has 251 characters, the limit is 250'],
  ['a rule without a number', (f) => { f.rules['core.md'] += `- ${TEXT}.\n- ${TEXT} again.\n`; }, 'core.md: 2 rule line(s) without a number (- **L-<number>** <text>)'],
  ['a number of two digits', (f) => { f.rules['core.md'] += `- **L-12** ${TEXT}.\n`; }, 'core.md: 1 rule line(s) without a number (- **L-<number>** <text>)'],
  ['a number without a text', (f) => { f.rules['core.md'] += '- **L-904**\n'; }, 'core.md: 1 rule line(s) without a number (- **L-<number>** <text>)'],
  ['text under a rule', (f) => { f.rules['garden.md'] += `\n${TEXT} because they were dry.\n  - ${TEXT} twice.\n`; }, 'garden.md: 2 line(s) of text after the first rule; a rule is one line'],
  ['a file without a rule', (f) => { f.rules['sub/empty.md'] = `# Lessons: later\n\n${TEXT}.\n`; }, `${path.join('sub', 'empty.md')}: has no rule (- **L-<number>** <text>)`],
  ['a number in two files', (f) => { f.rules['garden.md'] += rule(901); }, 'L-901: 2 rules have this number'],
  ['a rule without a detail', (f) => { f.rules['core.md'] += rule(904); }, 'L-904: has no detail'],
  ['a detail that stands twice', (f) => { f.details['garden.md'] += detail(901); }, 'L-901: 2 details have this number'],
  ['a glob that matches no tracked file', (f) => { f.rules['garden.md'] = f.rules['garden.md'].replace('---\npaths:\n', '---\npaths:\n  - "library/**"\n'); }, 'garden.md: no tracked file matches paths: library/**'],
  ['a glob that needs a folder more than there is', (f) => { f.rules['garden.md'] = f.rules['garden.md'].replace('lib/**/*.js', 'public/*/*.html'); }, 'garden.md: no tracked file matches paths: public/*/*.html'],
  ['a glob with one dead half', (f) => { f.rules['garden.md'] = f.rules['garden.md'].replace('lib/**/*.js', '{lib,shed}/**'); }, 'garden.md: no tracked file matches paths: shed/**'],
  ['paths: in core.md', (f) => { f.rules['core.md'] = `---\npaths: ["lib/**"]\n---\n${f.rules['core.md']}`; }, 'core.md: has paths:, so not every session loads it']
];

describe('lessons-check: faults', () => {
  for (const [name, change, said] of FAULTS) {
    it(`${name}: warns before the lessons were in order, blocks afterwards`, () => {
      const files = inOrder();
      change(files);
      const before = run(files);
      assert.equal(before.code, 0);
      assert.equal(before.text, `lessons: warning: ${said}\nlessons: 1 warning(s) in ${lessons.RULES_DIR}. They block a push only after these files were in order once.\n`);
      assert.equal(fs.existsSync(marker()), false, 'a run with a warning must not count as in order');
      fs.writeFileSync(marker(), '');
      const after = again();
      assert.equal(after.code, 1);
      assert.equal(after.text.split('\n')[0], `lessons: fault: ${said}`);
    });
  }

  it('blocks a file that was in order and grew, and lets it pass again when it is repaired', () => {
    const files = inOrder();
    assert.equal(run(files).code, 0);
    const core = files.rules['core.md'];
    files.rules['core.md'] = core + rule(905);
    assert.equal(run(files).code, 1);
    files.rules['core.md'] = core;
    assert.equal(run(files).code, 0);
  });

  it('reports every fault of a run, and warns about a file it cannot read', () => {
    const files = inOrder();
    files.rules['core.md'] += `${rule(904)}${rule(905)}- ${TEXT}${'x'.repeat(249 - TEXT.length)}\n`;
    fs.mkdirSync(path.join(tmp, lessons.RULES_DIR, 'locked.md'), { recursive: true });
    const { code, text } = run(files);
    assert.equal(code, 0);
    assert.deepEqual(text.trimEnd().split('\n'), [
      'lessons: warning: core.md: a rule without a number has 251 characters, the limit is 250',
      'lessons: warning: core.md: 1 rule line(s) without a number (- **L-<number>** <text>)',
      'lessons: warning: locked.md: cannot be read',
      'lessons: warning: L-904: has no detail',
      'lessons: warning: L-905: has no detail',
      `lessons: 5 warning(s) in ${lessons.RULES_DIR}. They block a push only after these files were in order once.`
    ]);
  });
});

describe('lessons-check: the detail folder', () => {
  const absent = 'lessons: note: the detail folder is not on this machine or cannot be read, so the details were not checked\nlessons: 3 rule(s) in 2 file(s), in order\n';

  it('says that no folder is named, and passes even when the lessons were in order before', () => {
    const files = inOrder();
    run(files);
    files.rules['core.md'] = files.rules['core.md'].replace(/^Detail folder:.*$/m, '');
    assert.deepEqual(run(files), { code: 0, text: 'lessons: note: core.md names no detail folder, so the details were not checked\nlessons: 3 rule(s) in 2 file(s), in order\n' });
  });

  it('says that the folder is not there, and passes even when the lessons were in order before', () => {
    run(inOrder());
    fs.rmSync(path.join(tmp, 'details'), { recursive: true });
    assert.deepEqual(again(), { code: 0, text: absent });
    fs.writeFileSync(path.join(tmp, 'details'), 'a file, not a folder');
    assert.deepEqual(again(), { code: 0, text: absent });
  });

  it('says the same when one of its files cannot be read', () => {
    fs.mkdirSync(path.join(tmp, 'details', 'locked.md'), { recursive: true });
    assert.deepEqual(run(inOrder()), { code: 0, text: absent });
  });

  it('still checks everything else without the folder', () => {
    const files = inOrder();
    files.rules['garden.md'] += rule(901);
    run(files);
    fs.rmSync(path.join(tmp, 'details'), { recursive: true });
    assert.match(again().text, /warning: L-901: 2 rules have this number/);
  });

  it('only mentions details of other checkouts, and does not count old texts in a subfolder', () => {
    const files = inOrder();
    files.details['garden.md'] += detail(906) + detail(907);
    files.details['originals/old.md'] = detail(901) + detail(908);
    assert.deepEqual(run(files), { code: 0, text: 'lessons: note: 2 detail(s) belong to rules that this checkout does not have\nlessons: 3 rule(s) in 2 file(s), in order\n' });
  });

  it('finds a folder named from the home folder', () => {
    const files = inOrder();
    files.rules['core.md'] = files.rules['core.md'].replace(/^Detail folder:.*$/m, `Detail folder: ~/${path.relative(os.homedir(), path.join(tmp, 'details'))}`) + rule(904);
    assert.match(run(files).text, /warning: L-904: has no detail/);
  });
});

describe('lessons-check: paths:', () => {
  const globs = (head) => lessons.parseRulesFile(`${head}${rule(901)}`).globs;

  it('reads the forms Claude reads', () => {
    assert.deepEqual(globs('---\npaths:\n  - "lib/**"\n  - \'docs/*.md\' # the guides\n\n  # not this one\n- server.js\nname: x\n  - "after/**"\n---\n'), ['lib/**', 'docs/*.md', 'server.js']);
    assert.deepEqual(globs('---\nname: x\npaths: ["lib/**", docs/*.md] # both\n---\n'), ['lib/**', 'docs/*.md']);
    assert.deepEqual(globs('---\npaths: ./lib/**\n---\n'), ['lib/**']);
    assert.deepEqual(globs('---\r\npaths:\r\n  - "/lib/{a,b/{c,d}}/*.js"\r\n---\r\n'), ['lib/a/*.js', 'lib/b/c/*.js', 'lib/b/d/*.js']);
  });

  it('takes a file without them as always loaded', () => {
    assert.deepEqual(globs(''), []);
    assert.deepEqual(globs('---\nname: x\n---\n'), []);
    assert.deepEqual(globs('\n---\npaths: lib/**\n---\n'), [], 'the block must open on the first line');
    assert.deepEqual(globs('---\npaths: lib/**\n'), [], 'a block that never closes is none');
  });
});

describe('lessons-check: the command', () => {
  it('refuses an argument', () => {
    let text = '';
    assert.equal(lessons.main(['--fix'], { root: tmp, stdout: { write: (s) => { text += s; } } }), 2);
    assert.equal(text, 'usage: lessons-check.js\n');
  });
});
