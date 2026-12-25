'use strict';

/**
 * `hooks/pre-commit` must run the tests away from the commit being made (#4092).
 *
 * Git gives the hook `GIT_INDEX_FILE`, and in a linked worktree `GIT_DIR` too.
 * The hook passed them on to the tests, so a test that makes a repository of
 * its own worked on the real one: its commit landed on the real branch, or its
 * files went into the commit being made.
 *
 * These tests make real commits in throwaway clones that have the real hook
 * installed and one test, which commits in a repository of its own.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { initRepo } = require('./_temp-repo');

const HOOK = path.resolve(__dirname, '..', 'hooks', 'pre-commit');

/** The clone's only test: it commits in a repository of its own, which it makes in `$OWN`. */
const TEST_WITH_A_REPOSITORY = `
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { initRepo } = require(${JSON.stringify(path.join(__dirname, '_temp-repo.js'))});
require('node:test').test('commits in a repository of its own', () => {
  const own = process.env.OWN;
  fs.mkdirSync(own);
  initRepo(own);
  fs.writeFileSync(path.join(own, 'fixture.txt'), 'x');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: own });
  git('add', 'fixture.txt');
  git('commit', '--quiet', '-m', 'made by a test');
});
`;

/**
 * Run git and return what it printed.
 *
 * @param {string} cwd - Where to run it
 * @param {...string} args - Arguments after `git`
 * @returns {string}
 */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('hooks/pre-commit runs the tests away from the commit being made (#4092)', () => {
  let tmp;

  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pre-commit-')); });
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /**
   * Make a clone with the hook installed, change a file and commit it.
   *
   * @param {string} name - Folder for this clone
   * @param {boolean} linked - Commit from a linked worktree instead of the main one
   */
  function commitAndCheck(name, linked) {
    const clone = path.join(tmp, name, 'clone');
    const own = path.join(tmp, name, 'own');
    fs.mkdirSync(path.join(clone, 'test'), { recursive: true });
    initRepo(clone, ['-b', 'main']);
    git(clone, 'config', 'user.email', 'test@example.com');
    git(clone, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(clone, 'test', 'own.test.js'), TEST_WITH_A_REPOSITORY);
    fs.writeFileSync(path.join(clone, 'notes.txt'), 'one\n');
    git(clone, 'add', '.');
    git(clone, 'commit', '--quiet', '-m', 'start');
    const tree = linked ? path.join(tmp, name, 'worktree') : clone;
    if (linked) git(clone, 'worktree', 'add', '--quiet', '-b', 'side', tree);
    fs.mkdirSync(path.join(clone, '.git', 'hooks'), { recursive: true });
    fs.copyFileSync(HOOK, path.join(clone, '.git', 'hooks', 'pre-commit'));
    fs.chmodSync(path.join(clone, '.git', 'hooks', 'pre-commit'), 0o755);

    fs.writeFileSync(path.join(tree, 'notes.txt'), 'two\n');
    const env = { ...process.env, OWN: own, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` };
    // Or the hook's `node --test` would report to this run instead of running its own.
    delete env.NODE_TEST_CONTEXT;
    const commit = spawnSync('git', ['commit', '-am', 'my change'], { cwd: tree, env, encoding: 'utf8' });

    const said = `${commit.stdout}${commit.stderr}`;
    const bare = git(tmp, 'config', '--file', path.join(clone, '.git', 'config'), 'core.bare');
    assert.equal(bare, 'false', `the clone is still an ordinary one\n${said}`);
    assert.equal(git(tree, 'log', '--format=%s'), 'my change\nstart', `the branch has only its own commits\n${said}`);
    assert.equal(git(tree, 'show', '--format=', '--name-only', 'HEAD'), 'notes.txt', 'the commit has only what was changed');
    assert.equal(commit.status, 0, said);
    assert.equal(git(own, 'log', '--format=%s'), 'made by a test', "the test's commit is in its own repository");
  }

  it('on a commit from a linked worktree', () => commitAndCheck('linked', true));

  it('on a commit from the main working tree', () => commitAndCheck('main', false));
});
