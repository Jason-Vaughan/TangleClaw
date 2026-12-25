'use strict';

/**
 * #4165: a checkout TangleClaw attaches gets the `.prawduct/project-state.yaml`
 * its repository ignores, so Prawduct does not offer to migrate a backlog that
 * has already moved to GitHub Issues.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initRepo, cloneRepo } = require('./_temp-repo');
const { setLevel } = require('../lib/logger');
const store = require('../lib/store');
const { seedPrawductStateIfNeeded } = require('../lib/project-prawduct-state');

setLevel('error');

const ROOT = path.join(__dirname, '..');
const STATE = path.join('.prawduct', 'project-state.yaml');
const NOTICE = '# Backlog\n\n> ## FROZEN HISTORY\n>\n> The live backlog is **<https://github.com/acme/widget/issues>**.\n\n## Open\n';
const SEEDED = '# .prawduct/project-state.yaml: per-checkout, gitignored, not a copy of another clone\'s.\nbacklog_service_repo: acme/widget\n';

let tmpDir;
let projectsDir;
let projects;
let count = 0;

/**
 * A git checkout whose folder holds these files.
 * @param {{ignore?: string, backlog?: (string|null)}} [opts]
 * @returns {string} Its path.
 */
function checkout({ ignore = '.prawduct/*\n!.prawduct/backlog.md\n', backlog = NOTICE } = {}) {
  const dir = path.join(projectsDir, `co-${++count}`);
  fs.mkdirSync(path.join(dir, '.prawduct'), { recursive: true });
  initRepo(dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), ignore);
  if (backlog !== null) fs.writeFileSync(path.join(dir, '.prawduct', 'backlog.md'), backlog);
  return dir;
}

/** @param {string} dir @returns {string|null} The state file's text, or null when there is none. */
function state(dir) {
  try {
    return fs.readFileSync(path.join(dir, STATE), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Assert that seeding `dir` does nothing and reports nothing. @param {string} dir @param {string} why */
async function refuses(dir, why) {
  assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: false, errors: [] }, why);
  assert.equal(state(dir), null, why);
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-prawduct-state-'));
  store._setBasePath(tmpDir);
  store.init();
  projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir);
  store.config.save({ ...store.config.load(), projectsDir });
  projects = require('../lib/projects');
});

after(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('seedPrawductStateIfNeeded (#4165)', () => {
  it('writes the one setting, and leaves the checkout with nothing to commit', async () => {
    const dir = checkout();
    assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: true, errors: [] });
    assert.equal(state(dir), SEEDED);
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' });
    assert.doesNotMatch(dirty, /project-state/);
  });

  it('never changes a file that is there, and a second run does nothing', async () => {
    const dir = checkout();
    fs.writeFileSync(path.join(dir, STATE), 'test_command: mine\n');
    assert.deepEqual(await seedPrawductStateIfNeeded(dir), { created: false, errors: [] });
    assert.equal(state(dir), 'test_command: mine\n');
  });

  it('does nothing where git does not ignore the file: that project keeps it in git', async () => {
    await refuses(checkout({ ignore: 'node_modules\n' }), 'not ignored');
  });

  it('does nothing unless the backlog says it moved, and to one repository', async () => {
    await refuses(checkout({ backlog: null }), 'no backlog');
    await refuses(checkout({ backlog: '# Backlog\n\n## Open\n\n- **[A-1]** An item\n' }), 'a live backlog');
    await refuses(checkout({ backlog: '# Backlog\n\n> See <https://github.com/acme/widget/issues>.\n' }), 'a link, but not frozen');
    await refuses(checkout({ backlog: '# Backlog\n\n> FROZEN HISTORY\n' }), 'frozen, but no link');
    await refuses(checkout({ backlog: '# Backlog\n\n> FROZEN HISTORY: https://github.com/acme/widget/issues or https://github.com/acme/other/issues\n' }), 'two repositories');
    await refuses(checkout({ backlog: `# Backlog\n\n## Open\n\n- An item that quotes the notice:\n\n${NOTICE.slice(NOTICE.indexOf('>'))}` }), 'the words further down');
  });

  it('does nothing outside a git checkout, and in a folder without .prawduct', async () => {
    // Under the system temp folder, not under a repository.
    const dir = fs.mkdtempSync(path.join(tmpDir, 'plain-'));
    await refuses(dir, 'no .prawduct');
    fs.mkdirSync(path.join(dir, '.prawduct'));
    fs.writeFileSync(path.join(dir, '.prawduct', 'backlog.md'), NOTICE);
    await refuses(dir, 'not a git checkout');
  });

  it('does not follow a link out of the checkout', async () => {
    const outside = path.join(tmpDir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'backlog.md'), NOTICE);
    const linkedFolder = checkout({ ignore: '.prawduct\n' });
    fs.rmSync(path.join(linkedFolder, '.prawduct'), { recursive: true });
    fs.symlinkSync(outside, path.join(linkedFolder, '.prawduct'));
    await refuses(linkedFolder, 'the folder is a link');
    assert.deepEqual(fs.readdirSync(outside), ['backlog.md']);

    const linkedFile = checkout({ backlog: null });
    fs.symlinkSync(path.join(outside, 'backlog.md'), path.join(linkedFile, '.prawduct', 'backlog.md'));
    await refuses(linkedFile, 'the backlog is a link');
  });

  it('returns a failure to write instead of throwing', async () => {
    const dir = checkout();
    const real = fs.promises.writeFile;
    fs.promises.writeFile = async () => { throw Object.assign(new Error('read-only file system'), { code: 'EROFS' }); };
    try {
      assert.deepEqual(await seedPrawductStateIfNeeded(dir),
        { created: false, errors: ['Failed to create .prawduct/project-state.yaml: read-only file system'] });
    } finally {
      fs.promises.writeFile = real;
    }
  });

  it('writes for this repository exactly the file CONTRIBUTING.md shows', async () => {
    const dir = checkout({
      ignore: fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'),
      backlog: fs.readFileSync(path.join(ROOT, '.prawduct', 'backlog.md'), 'utf8')
    });
    assert.equal((await seedPrawductStateIfNeeded(dir)).created, true);
    const shown = /```yaml\n(# \.prawduct\/project-state\.yaml[\s\S]*?)```/.exec(fs.readFileSync(path.join(ROOT, 'CONTRIBUTING.md'), 'utf8'));
    assert.equal(state(dir), shown[1]);
  });
});

describe('attachProject seeds a new checkout (#4165)', () => {
  let source;

  beforeEach(() => {
    source = checkout();
    const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: source, stdio: 'pipe' });
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    fs.writeFileSync(path.join(source, STATE), 'backlog_service_repo: acme/widget\n');
  });

  it('for a clone and for a worktree, and never touches the source', async () => {
    const clone = `clone-${count}`;
    const worktree = `worktree-${count}`;
    cloneRepo(source, path.join(projectsDir, clone));
    execFileSync('git', ['worktree', 'add', '-q', '-b', worktree, path.join(projectsDir, worktree)], { cwd: source, stdio: 'pipe' });
    for (const name of [clone, worktree]) {
      assert.equal(state(path.join(projectsDir, name)), null, 'a fresh checkout has no such file');
      const made = await projects.attachProject(name, { engine: 'claude' });
      assert.ok(made.project, made.errors.join('; '));
      assert.deepEqual(made.errors, []);
      assert.equal(state(path.join(projectsDir, name)), SEEDED);
    }
    assert.equal(state(source), 'backlog_service_repo: acme/widget\n');
  });

  it('and still attaches the project when the file cannot be written, with the reason', async () => {
    const name = `clone-${count}`;
    cloneRepo(source, path.join(projectsDir, name));
    const real = fs.promises.writeFile;
    fs.promises.writeFile = async (file, ...rest) => {
      if (String(file).endsWith('project-state.yaml')) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      return real(file, ...rest);
    };
    try {
      const made = await projects.attachProject(name, { engine: 'claude' });
      assert.ok(made.project);
      assert.deepEqual(made.errors, ['Failed to create .prawduct/project-state.yaml: no space left']);
    } finally {
      fs.promises.writeFile = real;
    }
  });
});
