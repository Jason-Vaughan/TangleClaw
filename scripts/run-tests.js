#!/usr/bin/env node
'use strict';

/**
 * Run the test files you name, and nothing else (#4162).
 *
 *   node scripts/run-tests.js [--timeout <seconds>] [--test-<option>=<value> ...] <file> [<file> ...]
 *
 * A plain `node --test` is easy to start wrongly from a script. Without a file
 * it looks for test files itself, which here is the whole suite. A name that
 * does not exist is left out without a word when another one does, and the run
 * passes. It also reads a name as a pattern: with `a[1].test.js` and
 * `a1.test.js` side by side, naming the first runs the second. This refuses all
 * of these before anything starts.
 *
 * It also leaves nothing behind. `node --test` starts a process per file, and
 * the tests start more: when the runner is stopped, or a test forgets to end
 * what it started, those run on. So the run gets a process group of its own,
 * and that whole group is ended when the run finishes, runs out of time or is
 * stopped by one of STOP_SIGNALS.
 *
 * Three things it can't do. When any other signal ends this script (`kill -9`,
 * a crash), the group runs on, because nobody is told. While this script is
 * paused (Ctrl-Z), the tests go on and the time limit waits. And a process that
 * a test puts in a group of its own (`detached: true`, a tmux server) is outside
 * this one: that test has to end it.
 *
 * Exit code: the test runner's own; 2 refused, nothing ran; 124 out of time;
 * 128 plus the signal's number when stopped; 1 when the tests passed but what
 * they left running could not be ended.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _killProcessGroupUntilGone, _groupAlive, TIMEOUT_EXIT_CODE } = require('../lib/exec');

/** How long a run may take unless `--timeout` says otherwise. */
const DEFAULT_TIMEOUT_S = 600;

/** The longest `--timeout`: a day. Node turns a longer timer than 24.8 days into 1 ms. */
const MAX_TIMEOUT_S = 86400;

/**
 * The signals that end the run and what it started: those a terminal, a person
 * or a time limit sends (`perl -e 'alarm N; exec …'` stands in for `timeout` on
 * a Mac). Left out are the ones that report a crash, which are not safe to
 * handle, and SIGUSR1, which starts Node's debugger.
 */
const STOP_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGALRM', 'SIGUSR2']);

/**
 * How long what is left of the run gets to end by itself before it is killed.
 * Well under the 500 ms that lib/exec.js gives a command it stops: when this
 * script is that command, it has to be done before it is killed itself.
 */
const GRACE_MS = 200;

/** What `node --test` reads as a pattern in a name. It then runs what matches, which need not be that file. */
const PATTERN_IN_NAME = /[*?[\]{}\\]|[+@!]\(/;

const USAGE = 'usage: node scripts/run-tests.js [--timeout <seconds>] [--test-<option>=<value> ...] <file> [<file> ...]';

/**
 * Why a name can't be run as a test file, or null when it can.
 *
 * @param {string} name - As it was given
 * @returns {string|null}
 */
function whyNotAFile(name) {
  if (name.trim() === '') return 'an empty file name: a variable or a lookup that found nothing?';
  let st;
  try {
    st = fs.statSync(name);
  } catch (err) {
    return err.code === 'ENOENT' ? `no such file: ${name}` : `can't read ${name} (${err.code})`;
  }
  if (!st.isFile()) return `not a file: ${name}`;
  if (PATTERN_IN_NAME.test(name)) return `Node reads this name as a pattern and could run other files: ${name}`;
  if (!path.isAbsolute(name) && path.normalize(name).split(path.sep).includes('node_modules')) {
    return `Node leaves out what is under node_modules, unless you give the full path: ${name}`;
  }
  return null;
}

/**
 * Read the command line. Every problem is collected, so that one refusal names them all.
 *
 * @param {string[]} argv - Without `node` and the script
 * @returns {{files: string[], testOptions: string[], timeoutMs: number, problems: string[]}}
 */
function parseArgs(argv) {
  const files = [];
  const testOptions = [];
  const problems = [];
  let timeoutS = DEFAULT_TIMEOUT_S;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg === '--timeout' ? argv[i += 1] : arg.slice('--timeout='.length);
      timeoutS = /^\d+$/.test(value || '') ? Number(value) : 0;
      if (timeoutS < 1 || timeoutS > MAX_TIMEOUT_S) problems.push(`--timeout needs whole seconds from 1 to ${MAX_TIMEOUT_S}`);
    } else if (arg.startsWith('--test-')) {
      testOptions.push(arg);
    } else if (arg.startsWith('-')) {
      problems.push(`unknown option: ${arg}`);
    } else {
      const why = whyNotAFile(arg);
      if (why) problems.push(why);
      else files.push(arg);
    }
  }
  if (files.length === 0 && problems.length === 0) problems.push('no test file given');
  return { files, testOptions, timeoutMs: timeoutS * 1000, problems };
}

/**
 * Start the runner in a process group of its own and wait for the first thing
 * that ends the run: its exit, the time limit, or a signal to this process.
 *
 * @param {string[]} files
 * @param {string[]} testOptions
 * @param {number} timeoutMs
 * @returns {Promise<{pid: number|undefined, code: number, why: string|null}>}
 *   `why` is null when the runner ended by itself
 */
function runGroup(files, testOptions, timeoutMs) {
  const env = { ...process.env };
  // Set when a test starts this script; the runner would take itself for a subtest.
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    // The handlers stay until this process ends: a second Ctrl-C must not cut
    // the clean-up short, which takes a few seconds at most.
    for (const name of STOP_SIGNALS) {
      process.on(name, () => settle(128 + os.constants.signals[name], `stopped by ${name}`));
    }
    const child = spawn(process.execPath, ['--test', ...testOptions, ...files], {
      env, detached: true, stdio: ['ignore', 'inherit', 'inherit']
    });
    const timer = setTimeout(() => settle(TIMEOUT_EXIT_CODE, `out of time after ${timeoutMs / 1000} s`), timeoutMs);
    /**
     * Report how the run ended. Only the first call counts.
     * @param {number} code
     * @param {string|null} why
     * @returns {void}
     */
    function settle(code, why) {
      clearTimeout(timer);
      resolve({ pid: child.pid, code, why });
    }
    child.on('error', (err) => settle(1, `the test runner did not start: ${err.message}`));
    child.on('exit', (code, signal) => (signal
      ? settle(128 + os.constants.signals[signal], `the test runner was ended by ${signal}`)
      : settle(code, null)));
  });
}

/**
 * End whatever is left of the run's process group.
 *
 * @param {number|undefined} pid - The runner's, which is also the group's; undefined when it never started
 * @returns {Promise<'nothing'|'ended'|'unconfirmed'>}
 */
async function endGroup(pid) {
  if (!pid || !_groupAlive(pid)) return 'nothing';
  await _killProcessGroupUntilGone(pid, GRACE_MS);
  // Asked again here: that function also answers "gone" when it was not allowed to signal the group.
  return _groupAlive(pid) ? 'unconfirmed' : 'ended';
}

/**
 * Refuse, or run the named files and clean up after them.
 *
 * @param {string[]} argv - Without `node` and the script
 * @returns {Promise<number>} The exit code
 */
async function main(argv) {
  const { files, testOptions, timeoutMs, problems } = parseArgs(argv);
  if (problems.length > 0) {
    process.stderr.write(`run-tests: refused, nothing was run\n${problems.map((p) => `  ${p}\n`).join('')}${USAGE}\n`);
    return 2;
  }
  const run = await runGroup(files, testOptions, timeoutMs);
  const rest = await endGroup(run.pid);
  if (run.why) process.stderr.write(`run-tests: ${run.why}\n`);
  if (rest === 'unconfirmed') {
    process.stderr.write(`run-tests: could not end every process of this run; look for process group ${run.pid}\n`);
    return run.code || 1;
  }
  if (rest === 'ended' && !run.why) process.stderr.write('run-tests: ended processes the tests had left running\n');
  return run.code;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = { DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S, parseArgs, endGroup, main };
