'use strict';

/**
 * Test helper: initialise a throwaway git repository that reads nothing from
 * this machine.
 *
 * ## Why this exists
 *
 * A bare `git init` honours the global `init.templateDir`. On a developer
 * machine that is `~/.tangleclaw/git-template` — a directory TangleClaw itself
 * rewrites (`lib/git-template.js`, from `server.js` and `lib/projects.js`).
 * When the running server regenerates it while a test's `git init` is copying
 * from it, the copy fails mid-way and the test errors in its `beforeEach` with
 * a message about a hook file that "does not exist" (#831). The suite was
 * non-deterministic on every machine where TangleClaw was running — which is
 * every developer machine and the one that produces release evidence — and the
 * failure looked like a flake in an unrelated subsystem.
 *
 * ## Why one helper and not a `--template=` flag at every site
 *
 * Call sites each carrying the flag drift: the next test that shells out to
 * `git init` forgets it, and the flake is back with no signal. So the suite
 * has exactly one way to make a repository — `initRepo` for a fresh one,
 * `cloneRepo` for a clone, because `git clone` runs the same template copy —
 * and `test/temp-repo.test.js` scans `test/` and fails on any other `init` or
 * `clone` invocation: a command string, an argv (with `-c`/`-C` options before
 * the subcommand), a `-c init.templateDir=` workaround, or a git wrapper the
 * file defines — called with the subcommand first (`run('init')`), after the
 * directory (`git(dir, 'init')`), or as an argv array (`git(dir, ['clone', …])`,
 * `run(['init', …])`). Joining the family means calling one of these two; the
 * guard is what makes that a rule rather than a convention. (The first version
 * of the guard pinned two textual shapes and was green over four survivors; it
 * now pins the subcommand, not the syntax.)
 *
 * The shapes it still cannot see are listed beside its SHAPES in
 * `test/temp-repo.test.js`, the one place to extend when a new one appears.
 *
 * The one sanctioned exception is `test/git-template.test.js`'s end-to-end
 * case, which exists to prove the template mechanism works and sandboxes its
 * own global config to do so.
 *
 * ## Why loading it also replaces git's settings
 *
 * A repository made here started clean, but every later `git` call in it still
 * read the machine's own settings. Where those sign every commit with a key
 * nobody is there to unlock, or name a hooks folder whose hook fails, tests
 * failed although the code was fine (#3929). So loading this file points the
 * whole test process, and every program it starts, at an empty settings file
 * of its own. A test file that loads it reads none of this machine's git
 * settings, and a `--global` write made under it lands in that file.
 *
 * It is a real file, not `os.devNull`, because git cannot write its settings
 * to `/dev/null`. TangleClaw's server runs `git config --global` when it starts
 * (`lib/git-template.js`), so a test that starts one needs a file that takes
 * the write. It names no author, because tests bring their own.
 *
 * What still gets through: the default ignore and attributes files in
 * `~/.config/git/`, which git reads without any setting; settings passed in
 * the environment itself (`GIT_CONFIG_COUNT`); and all of the machine's
 * settings, once a test gives git an environment without these two variables.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Set over any inherited value: it may name the machine's own settings file,
// and that one must not reach the suite either.
const gitConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-temp-repo-gitconfig-'));
const gitConfigFile = path.join(gitConfigDir, 'gitconfig');
fs.writeFileSync(gitConfigFile, '');
process.env.GIT_CONFIG_GLOBAL = gitConfigFile;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.on('exit', () => {
  try { fs.rmSync(gitConfigDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

/**
 * Run `git init` in `dir` with template inheritance disabled.
 *
 * `--template=` (empty) tells git to copy no template at all, which outranks
 * both the `init.templateDir` config and the `GIT_TEMPLATE_DIR` environment
 * variable — so the result is the same on a machine with TangleClaw running,
 * on a CI runner, and on a machine with no template configured.
 *
 * @param {string} dir - Existing directory to initialise. Not created here: the
 *   caller owns the directory's lifetime, this owns only the `git init`.
 * @param {string[]} [extraArgs=[]] - Further `git init` arguments, e.g.
 *   `['-b', 'main']` or `['--bare']`, appended after the isolation flags.
 * @param {object} [execOpts={}] - Extra `execFileSync` options merged over the
 *   defaults (`cwd: dir`, piped stdio). `env` is the usual reason: a test that
 *   sandboxes its own global git config passes it here.
 * @returns {string} `dir`, for chaining.
 */
function initRepo(dir, extraArgs = [], execOpts = {}) {
  execFileSync('git', ['init', '--template=', '-q', ...extraArgs], {
    cwd: dir,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...execOpts
  });
  return dir;
}

/**
 * Run `git clone` with template inheritance disabled and no local hardlinks.
 *
 * A clone initialises its `.git` the same way `init` does, template copy
 * included (`lib/git-template.js` relies on exactly that), so a bare clone in
 * a test reads the machine's template too.
 *
 * `--no-local` forces a real copy of the source's objects instead of git's
 * default optimisation of hardlinking them when `src` and `dest` share a
 * filesystem. The hardlink path raced a concurrent writer under the same temp
 * root on CI (`fatal: hardlink different from source at
 * '.../.git/objects/pack/tmp_idx_...'`, #2362) even though nothing in the
 * clone being tested wrote there; `--no-local` has no such race because it
 * never links to the source's files at all.
 *
 * @param {string} src - Repository to clone (path or URL)
 * @param {string} dest - Destination path, relative to `execOpts.cwd` when given
 * @param {string[]} [extraArgs=[]] - Further `git clone` arguments, e.g. `['--depth', '1']`
 * @param {object} [execOpts={}] - Extra `execFileSync` options merged over the
 *   defaults (piped stdio; `cwd` is the process's unless given)
 * @returns {string} `dest`, for chaining.
 */
function cloneRepo(src, dest, extraArgs = [], execOpts = {}) {
  execFileSync('git', ['clone', '--template=', '--no-local', '-q', ...extraArgs, src, dest], {
    stdio: ['pipe', 'pipe', 'pipe'],
    ...execOpts
  });
  return dest;
}

module.exports = { initRepo, cloneRepo };
