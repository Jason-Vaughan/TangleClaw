'use strict';

/**
 * A push from a linked worktree must leave the clone as it was (#4081).
 *
 * In a linked worktree git gives its hooks `GIT_DIR`, which points into the
 * clone that all the worktrees share. The pre-push gate passed it on, so a
 * `git init --bare` in any folder, by the `testament` client or by a test, set
 * up that clone again as a bare one instead of making a new repository.
 *
 * These tests push for real, from a linked worktree of a throwaway clone. Its
 * `pre-push` hook runs the real `scripts/test-stage.js` and
 * `scripts/pre-push-gate.js`; `testament` is a stand-in found on `PATH`.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { initRepo } = require('./_temp-repo');
const stage = require('../scripts/test-stage');

const REPO = path.resolve(__dirname, '..');

/** What the stand-in client and the throwaway clone's own test both do: make a store of their own. */
const MAKE_STORE = `
require('node:fs').mkdirSync(process.env.STORE, { recursive: true });
require(${JSON.stringify(path.join(__dirname, '_temp-repo.js'))}).initRepo(process.env.STORE, ['--bare']);
`;

/** A `testament` that has a pool: it answers the probe, and makes its store before a run. */
const STAND_IN = `#!${process.execPath}
if (process.argv.includes('--probe')) {
  console.log(JSON.stringify({ status: 'ok' }));
} else {
${MAKE_STORE}
  console.log(JSON.stringify({ exit_code: 0, report: { counts: { passed: 1 } } }));
}
`;

/**
 * The hook's program. It notes the `GIT_DIR` it was given, then runs the
 * large tier through the pool (`pool`), or the whole gate without one
 * (`gate`). Stage 1 is left out of the gate, because it only ever runs
 * against this repository.
 */
const HOOK = `
const fs = require('node:fs');
const stage = require(${JSON.stringify(path.join(REPO, 'scripts', 'test-stage.js'))});
const gate = require(${JSON.stringify(path.join(REPO, 'scripts', 'pre-push-gate.js'))});
const touched = require(${JSON.stringify(path.join(REPO, 'scripts', 'test-touched.js'))});
const root = process.cwd();
fs.writeFileSync(process.env.SEEN, process.env.GIT_DIR || '');
if (process.env.ROUTE === 'pool') {
  process.exitCode = stage.main(['5'], { root, testament: {} });
} else {
  const main = stage.main;
  stage.main = (argv, io) => (argv[0] === '1' ? 0 : main(argv, io));
  process.exitCode = gate.main([], { root, touchedIo: { ...touched.repoIo(root), ring: [] } });
}
`;

describe('a push from a linked worktree leaves the clone alone (#4081)', () => {
  let tmp;
  let clone;
  let worktree;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-push-worktree-'));
    clone = path.join(tmp, 'clone');
    worktree = path.join(tmp, 'worktree');
    const upstream = path.join(tmp, 'upstream.git');
    fs.mkdirSync(path.join(clone, 'test', 'helpers'), { recursive: true });
    fs.mkdirSync(upstream);
    fs.mkdirSync(path.join(tmp, 'bin'));
    fs.writeFileSync(path.join(tmp, 'bin', 'testament'), STAND_IN, { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'hook.js'), HOOK);
    initRepo(upstream, ['--bare']);
    initRepo(clone, ['-b', 'main']);

    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
    git(clone, 'config', 'user.email', 'test@example.com');
    git(clone, 'config', 'user.name', 'Test');
    git(clone, 'remote', 'add', 'origin', upstream);
    fs.writeFileSync(path.join(clone, 'test', 'helpers', 'preload-large.js'), '');
    fs.writeFileSync(path.join(clone, 'test', 'tiers.json'),
      JSON.stringify({ small: [], medium: [], large: ['test/store.test.js'] }));
    fs.writeFileSync(path.join(clone, 'test', 'store.test.js'), "require('node:test').test('nothing yet', () => {});\n");
    git(clone, 'add', '.');
    git(clone, 'commit', '--quiet', '-m', 'start');
    git(clone, 'push', '--quiet', 'origin', 'main');

    git(clone, 'worktree', 'add', '--quiet', '-b', 'side', worktree);
    fs.writeFileSync(path.join(worktree, 'test', 'store.test.js'),
      `require('node:test').test('makes a store', () => {${MAKE_STORE}});\n`);
    git(worktree, 'commit', '--quiet', '-am', 'a test that makes a store');
    fs.mkdirSync(path.join(clone, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(clone, '.git', 'hooks', 'pre-push'),
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(tmp, 'hook.js')}"\n`, { mode: 0o755 });
  });

  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /**
   * Push the linked worktree's commit, and check what it did to the clone.
   *
   * @param {'pool'|'gate'} route - What the hook runs
   * @returns {string} Everything the push printed
   */
  function pushAndCheck(route) {
    const store = path.join(tmp, `store-${route}`);
    const seen = path.join(tmp, `seen-${route}`);
    const config = path.join(clone, '.git', 'config');
    const env = {
      ...process.env,
      ROUTE: route,
      STORE: store,
      SEEN: seen,
      PATH: `${path.join(tmp, 'bin')}${path.delimiter}${process.env.PATH}`
    };
    // Each of these sends the stages past the pool.
    for (const name of ['CI', 'GITHUB_ACTIONS', 'TANGLECLAW_NO_TESTAMENT']) delete env[name];

    // An ordinary clone again, whatever the test before this one did to it.
    execFileSync('git', ['config', '--file', config, 'core.bare', 'false']);

    const push = spawnSync('git', ['push', 'origin', `side:${route}`], { cwd: worktree, env, encoding: 'utf8' });

    const said = `${push.stdout}${push.stderr}`;
    assert.match(fs.readFileSync(seen, 'utf8'), /\/clone\/\.git\/worktrees\/worktree$/, 'git gave the hook the shared clone');
    const bare = execFileSync('git', ['config', '--file', config, 'core.bare'], { encoding: 'utf8' });
    assert.equal(bare.trim(), 'false', `the clone is still an ordinary one\n${said}`);
    assert.ok(fs.existsSync(path.join(store, 'HEAD')), `the store was made in its own folder\n${said}`);
    assert.equal(push.status, 0, said);
    return said;
  }

  it('when the testament client makes its store', () => {
    assert.match(pushAndCheck('pool'), /testament: large passed on the pool/);
  });

  it('when a test that the gate runs here makes a repository', () => {
    assert.match(pushAndCheck('gate'), /stage 1 and stage 2 are green; push allowed/);
  });
});

describe('what the gate hands to testament (#4081)', () => {
  it('is everything but the variables that tie git to one repository', () => {
    const tied = { GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/elsewhere', GIT_INDEX_FILE: '/elsewhere/index', GIT_PREFIX: 'lib/' };
    const saved = Object.fromEntries(Object.keys(tied).map((name) => [name, process.env[name]]));
    let handed = null;
    Object.assign(process.env, tied);
    try {
      stage.runTestament(['run'], 1000, { bin: 'testament', spawnSync: (bin, argv, options) => { handed = options.env; return { status: 0, stdout: '{}' }; } });
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    assert.ok(handed, 'testament is given an environment of its own');
    for (const name of Object.keys(tied)) assert.equal(name in handed, false, `${name} is not passed on`);
    assert.equal(handed.PATH, process.env.PATH);
    assert.equal(handed.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_GLOBAL, 'a git setting that names no repository stays');
  });
});
