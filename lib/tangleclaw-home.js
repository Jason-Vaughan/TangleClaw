'use strict';

/**
 * The one derivation of TangleClaw's base directory.
 *
 * Every piece of machine-local TangleClaw state — the database, `config.json`,
 * engine profiles, orchestration profiles, logs, the PID file, master state,
 * the git template, the ttyd attach script — lives under one directory. Where
 * that directory *is* was previously answered independently at each of those
 * sites, half of them from `process.env.HOME` and half from `os.homedir()`.
 *
 * **Why that is a bug and not just duplication.** The two sources do not agree
 * in every environment, and the disagreement is silent. `os.homedir()` prefers
 * `$HOME` when it is set and falls back to the passwd entry when it is not;
 * `process.env.HOME || ''` has no fallback. So a process launched WITHOUT
 * `HOME` — a `sudo` invocation, or a launchd job whose plist does not set it —
 * resolved the passwd home at one site and the empty string at another. The
 * empty one did not fail: `path.join('', '.tangleclaw')` drops the zero-length
 * segment and yields the RELATIVE `.tangleclaw`, so the store created its
 * database under the process's working directory — for the launchd job, inside
 * the operator's own checkout — while master state and git templates kept
 * writing to the real home. That is the shape worth naming: not a refused write
 * at an implausible path, but a silent one at a plausible one, leaving the
 * install half relocated and looking like it worked.
 *
 * **The supported override is `TANGLECLAW_HOME`, and it names the BASE
 * DIRECTORY, not a home directory.** Setting it to `/tmp/tc-test` puts the
 * database at `/tmp/tc-test/tangleclaw.db` — there is no `.tangleclaw` segment
 * appended, because the variable already names the thing. It exists so a second
 * install can be rehearsed on one machine without inventing a mechanism; an
 * earlier attempt assumed exactly this variable, found it unread, fell back to
 * overriding `HOME`, and migrated the live database (2026-07-20).
 *
 * **What the override does NOT relocate**, and must be said plainly because a
 * partial sandbox is the failure this module exists to prevent: the launchd
 * plist under `~/Library/LaunchAgents` (launchd reads a fixed per-user
 * location), the Caddy site label, and the ingress ports. A second concurrent
 * install on one machine is therefore still unsafe — this makes its *state*
 * separable, not its *ingress*.
 *
 * **Which of the two accessors to read.** `baseDir()` here is the DERIVATION —
 * where this install's state belongs. `store._getBasePath()` is the LIVE value,
 * seeded from this one at load and relocatable by `store._setBasePath()`, which
 * dozens of tests use. They agree in production and diverge under that seam, so
 * the rule is: a module that owns a piece of state under the base directory
 * reads `baseDir()`; a module acting on the store's own footprint — its logs,
 * its result files, anything a test redirecting the store must see redirected —
 * reads `store._getBasePath()`. When in doubt, ask whether a test that moved the
 * store should move you too.
 *
 * **Under Node's test runner the default is a temporary directory (#3943).**
 * Seventy-seven test files were found writing through this derivation into
 * the real `~/.tangleclaw` of whoever ran them — the live session-start hook
 * scripts, the `commit-msg` git template, the live Project Master's folder —
 * because they relocated the database through `store._setBasePath()` and
 * nothing else. Node marks every test-file process with `NODE_TEST_CONTEXT`,
 * under a plain `node --test <file>` as under the tiers, so while that is set
 * and `TANGLECLAW_HOME` is not, `baseDir()` answers one per-process
 * `tc-test-home-*` directory under `os.tmpdir()`, made on first use and
 * removed best-effort when the process exits. It is also WRITTEN BACK to
 * `process.env.TANGLECLAW_HOME`, so every child a test spawns — `server.js`,
 * `tc`, a nested `node --test` — inherits the same base through the override
 * branch, although a production child carries no `NODE_TEST_CONTEXT`. A test
 * that names its own `TANGLECLAW_HOME` is untouched: the override wins. The
 * one gap: a child spawned with a hand-built env that drops both variables
 * still reaches the real home. `canonicalBaseDir()` is the unredirected
 * derivation, for the tests that assert it.
 *
 * Deliberately a leaf module: node built-ins only, no project requires, so the
 * store, the PID file writer and `lib/wrap-steps/*` can all pull it in at
 * module top without entering a require cycle.
 *
 * @module lib/tangleclaw-home
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Environment variable naming the base directory outright.
 * @type {string}
 */
const HOME_ENV = 'TANGLECLAW_HOME';

/**
 * Directory name TangleClaw's state lives under, inside the user's home.
 * @type {string}
 */
const BASE_DIRNAME = '.tangleclaw';

/**
 * The user's home directory, from the one source the whole codebase uses.
 *
 * `os.homedir()` rather than `process.env.HOME`: it consults `$HOME` first and
 * falls back to the passwd entry, so it is a superset of the env read and
 * answers correctly in the HOME-less environments where the two used to
 * disagree. The env read stays as a last resort for a platform where
 * `os.homedir()` yields nothing.
 *
 * @returns {string} Absolute home directory, or `''` when none can be resolved.
 */
function userHome() {
  return os.homedir() || process.env.HOME || '';
}

/**
 * Environment variable Node sets in every test-file process it runs (#3943).
 * @type {string}
 */
const TEST_CONTEXT_ENV = 'NODE_TEST_CONTEXT';

/**
 * This process's temporary base directory under the test runner, once made
 * (#3943). Module state: one per process, never re-derived.
 * @type {string|null}
 */
let testBaseDir = null;

/**
 * The canonical derivation: `<home>/.tangleclaw`, with no override and no
 * test-runner redirect consulted. Production reaches it through `baseDir()`;
 * a test that asserts the derivation itself reads it here.
 *
 * Throws rather than composing a default when no home can be resolved: with an
 * empty home `path.join` drops the zero-length segment and yields a RELATIVE
 * `.tangleclaw`, and the store would then seed a config and open an empty
 * database under the process's working directory and report a healthy boot.
 * A boundary that could not be established has to say so
 * (`architecture.md`'s Direction), and this is the one place that can.
 *
 * @returns {string} Absolute path, `<home>/.tangleclaw`.
 * @throws {Error} When no home directory resolves.
 */
function canonicalBaseDir() {
  const home = userHome();
  if (home === '' || !path.isAbsolute(home)) {
    throw new Error(
      `Cannot locate TangleClaw's base directory: no home directory resolved (os.homedir() and $HOME are both unusable). `
      + `Set ${HOME_ENV} to the directory TangleClaw should keep its state in.`
    );
  }
  return path.join(home, BASE_DIRNAME);
}

/**
 * The per-process temporary base directory a test run gets instead of the
 * canonical one (#3943): made under `os.tmpdir()` on first use, resolved to
 * its real path, cached, removed best-effort at exit, and written back to
 * `TANGLECLAW_HOME` on every call so a test that deleted the override to look
 * at the default still hands the same base to the children it spawns.
 * @returns {string} Absolute, real path of the test base directory.
 */
function _testBaseDir() {
  if (testBaseDir === null) {
    const made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-home-')));
    testBaseDir = made;
    process.on('exit', () => {
      try { fs.rmSync(made, { recursive: true, force: true }); } catch (_) { /* best-effort: a child may still hold it */ }
    });
  }
  process.env[HOME_ENV] = testBaseDir;
  return testBaseDir;
}

/**
 * TangleClaw's base directory — the root of all machine-local state.
 *
 * Read at call time — but that is a property of THIS FUNCTION, not a guarantee
 * about the install. `lib/store.js` captures its value at require time (its
 * relocatable copy is then owned by `_setBasePath`), so **`TANGLECLAW_HOME` must
 * be set before any TangleClaw module loads**; setting it later moves the sites
 * that re-derive per call and leaves the store where it was, which is the same
 * half-relocation this module exists to prevent, shifted from which source to
 * which moment. Every other consumer re-derives on use.
 *
 * Resolution order: a non-blank `TANGLECLAW_HOME` names the base outright;
 * else, under Node's test runner (`NODE_TEST_CONTEXT` set), this process's
 * temporary base (#3943, see the module header); else the canonical
 * `<home>/.tangleclaw` ({@link canonicalBaseDir}), which throws when no home
 * resolves.
 *
 * @returns {string} Absolute path. `TANGLECLAW_HOME` verbatim (resolved to
 *   absolute) when that is set to a non-blank value; the process's temporary
 *   base under the test runner; else `<home>/.tangleclaw`.
 * @throws {Error} When no home directory resolves and no override is set,
 *   outside the test runner.
 */
function baseDir() {
  const override = typeof process.env[HOME_ENV] === 'string' ? process.env[HOME_ENV].trim() : '';
  if (override !== '') return path.resolve(override);
  if (typeof process.env[TEST_CONTEXT_ENV] === 'string' && process.env[TEST_CONTEXT_ENV] !== '') return _testBaseDir();
  return canonicalBaseDir();
}

/**
 * The base directory of the install on this host: the one the operator's
 * environment names, looking past this process's own temporary base (#3943).
 *
 * For the few tests that deliberately read the live install, such as the one
 * `test/skip-ledger.json` lists as `live-caddyfile`. Under the test runner with
 * no override set, `baseDir()` and everything built on it answer the temporary
 * base, which holds nothing live, so such a test would skip on the very machine
 * it is for. It cannot read `TANGLECLAW_HOME` for itself either: once any
 * module it loads has called `baseDir()`, as the store does while loading, the
 * temporary base is written there. Only this module knows which value is its
 * own, so it answers, whatever order a test file requires things in.
 *
 * Outside the runner this equals `baseDir()`, which is what
 * `scripts/ci-complement.js` measures the host by, so the measurement and the
 * test agree in every setup. A nested child inherits its parent's temporary
 * base as its host base: that is the isolation #3943 intends.
 *
 * @returns {string} Absolute path. `TANGLECLAW_HOME`, resolved to absolute,
 *   when it is non-blank and not this process's temporary base; else
 *   {@link canonicalBaseDir}.
 * @throws {Error} When no home directory resolves and no such override is set.
 */
function hostBaseDir() {
  const override = typeof process.env[HOME_ENV] === 'string' ? process.env[HOME_ENV].trim() : '';
  if (override === '') return canonicalBaseDir();
  const named = path.resolve(override);
  return named === testBaseDir ? canonicalBaseDir() : named;
}

/**
 * The environment entry that gives a pane TangleClaw opens this install's base
 * directory (#4010), so `tc` and the wrapper scripts in it use the same one.
 *
 * Every launch gives it, with an empty value when no override is set: a new
 * tmux session starts from the tmux server's global environment, so a pane that
 * is not told would inherit the base of whichever install started that server.
 * {@link baseDir} reads an empty value as no override.
 *
 * `baseDir()` runs first because under the test runner it writes the temporary
 * base back, and a pane opened by a test must get that one.
 *
 * @returns {Object<string, string>} `TANGLECLAW_HOME`: absolute, or `''`.
 * @throws {Error} As {@link baseDir}.
 */
function paneEnv() {
  const base = baseDir();
  const overridden = (process.env[HOME_ENV] || '').trim() !== '';
  return { [HOME_ENV]: overridden ? base : '' };
}

module.exports = { baseDir, canonicalBaseDir, hostBaseDir, paneEnv, userHome, HOME_ENV };
