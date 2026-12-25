'use strict';

/**
 * `scripts/test-fragment-name-guard.js`: no file under `test/` names a changelog
 * fragment that is waiting in `changelog.d/`, because a release deletes it (#4116).
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const guard = require('../scripts/test-fragment-name-guard');

const WAITING = 'changelog.d/70.new-shell.added.md';
const made = [];

/**
 * A repo on disk, with one fragment waiting unless `files` says otherwise.
 * @param {Object<string, string>} files - Repo-relative path to content
 * @returns {string} Its root
 */
function repo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fragment-name-'));
  made.push(root);
  for (const [file, content] of Object.entries({ 'test/empty.test.js': '', [WAITING]: '- New shell (#70)\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
}

/**
 * @param {string} root
 * @param {string[]} [argv]
 * @returns {{code: number, text: string}} What `main` returned and printed
 */
function run(root, argv = ['--check']) {
  let text = '';
  const code = guard.main(argv, { root, stdout: { write: (s) => { text += s; return true; } } });
  return { code, text };
}

afterEach(() => { for (const root of made.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('a test that names a waiting fragment', () => {
  it('is refused with its line, the fragment and what to do instead', () => {
    // The shape of the test that stopped the first v6.8.23 release commit.
    const root = repo({ 'test/shell.test.js': "const a = 1;\nconst fragment = read('changelog.d', '70.new-shell.added.md');\n" });
    const { code, text } = run(root);
    assert.equal(code, 1);
    assert.match(text, /^test\/shell\.test\.js:2 names a waiting changelog fragment: 70\.new-shell$/m);
    assert.ok(text.includes(guard.REMEDY));
    assert.match(text, /^fragment-name: 1 hit\(s\), 1 fragment\(s\) waiting$/m);
  });

  for (const [how, line] of [
    ['as one path', "fs.readFileSync('changelog.d/70.new-shell.added.md')"],
    ['with the ending added later', "read('70.new-shell' + '.added.md')"],
    ['behind a check that it exists', "if (fs.existsSync('changelog.d/70.new-shell.added.md')) read()"]
  ]) {
    it(`is refused when it names it ${how}`, () => {
      assert.equal(run(repo({ 'test/a.test.js': line })).code, 1);
    });
  }

  it('is found in a helper and in a fixture, at any depth, in order', () => {
    const name = "'70.new-shell.added.md'\n";
    const root = repo({ 'test/z.test.js': `\n${name}${name}`, 'test/_helper.js': name, 'test/fixtures/deep/list.json': name });
    assert.deepEqual(guard.audit({ root }).hits.map((h) => `${h.file}:${h.line}`),
      ['test/_helper.js:1', 'test/fixtures/deep/list.json:1', 'test/z.test.js:2', 'test/z.test.js:3']);
  });

  it('is only reported, not refused, without --check', () => {
    const { code, text } = run(repo({ 'test/a.test.js': "'70.new-shell.added.md'" }), []);
    assert.equal(code, 0);
    assert.match(text, /1 hit\(s\)/);
  });
});

describe('what stays allowed', () => {
  for (const [what, line] of [
    ['an invented name in a temp directory', "fs.writeFileSync(path.join(dir, 'changelog.d', '42.left-behind.fixed.md'), '- x')"],
    ['a longer issue number with the same ending', "'170.new-shell.added.md'"],
    ['a longer slug with the same start', "'70.new-shell-two.added.md'"],
    ['listing the directory', "fs.readdirSync('changelog.d')"],
    ['the issue number alone', 'readFragments(root).fragments.find((f) => f.issue === 70)']
  ]) {
    it(what, () => assert.deepEqual(run(repo({ 'test/a.test.js': line })), { code: 0, text: 'fragment-name: 0 hit(s), 1 fragment(s) waiting\n' }));
  }

  it('the same name outside test/', () => {
    assert.equal(run(repo({ 'docs/a.md': '70.new-shell.added.md', 'lib/a.js': "'70.new-shell.added.md'" })).code, 0);
  });

  it('a name whose fragment a release has deleted, with or without the directory left', () => {
    const root = repo({ 'test/a.test.js': "'70.new-shell.added.md'" });
    fs.rmSync(path.join(root, WAITING));
    assert.equal(run(root).code, 0);
    fs.rmdirSync(path.join(root, 'changelog.d'));
    assert.deepEqual(run(root), { code: 0, text: 'fragment-name: 0 hit(s), 0 fragment(s) waiting\n' });
  });
});

it('a file the fragment contract refuses is not a fragment, and does not stop the scan', () => {
  assert.deepEqual(guard.waitingFragments(repo({ 'changelog.d/README.md': 'x', 'changelog.d/7.x.docs.md': 'x' })), ['70.new-shell']);
});

it('an unknown flag is a usage error', () => {
  const { code, text } = run(repo({}), ['--write-baseline']);
  assert.equal(code, 1);
  assert.match(text, /^usage: test-fragment-name-guard\.js/);
});
