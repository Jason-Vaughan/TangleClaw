'use strict';

/**
 * Test helper: a private tmux server, isolated from the host's own, for one
 * test file to drive real tmux panes against (#3254).
 *
 * ## Why this exists
 *
 * Several real-tmux test files called `tmux` with no socket override, so
 * every one of them -- and every concurrent run of the suite on the same
 * host/uid -- shared the SAME default tmux server. A buffer load/paste pair,
 * `list-buffers`, or a session name collision in one file could race a
 * concurrent file's identical real-tmux calls on that shared server
 * (`KNOWN_FLAKY_STAGE2`, #3254). `test/tmux-named-paste-buffer.test.js`
 * already solved this for itself by starting a private server under a
 * dedicated `TMUX_TMPDIR`; this module is that same pattern, extracted so
 * every real-tmux file can start its own private server instead of sharing
 * one.
 *
 * tmux prefers the socket named in `TMUX`, which every pane exports, over
 * `TMUX_TMPDIR` -- `TMUX` must be unset or a nested call would drive the
 * server the suite itself is running inside. `TMUX_TMPDIR` must be a SHORT
 * directory: a unix socket path has a length limit a nested temp directory
 * can exceed.
 *
 * `lib/tmux.js`'s own calls never pass an explicit `-S`; they rely on the
 * process environment to pick the server, which is exactly what `start()`
 * sets. A pane started on the private server also has its own `TMUX`
 * environment variable set by the server itself, so a `tmux wait-for`
 * command run FROM INSIDE that pane already reaches the private server with
 * no socket argument needed -- only a call made from the test file's own
 * process (outside any pane) needs `run()`'s explicit `-S`.
 *
 * @module test/helpers/tmux-sandbox
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { uniqueSessionName } = require('../_tmux-session-names');

const START_TIMEOUT_MS = 10000;

/**
 * Create a sandbox controller. Call `start()` once in the file's `before`
 * and `stop()` once in its `after`; nothing here runs until `start()` does.
 * @returns {{
 *   start: () => void,
 *   stop: () => void,
 *   run: (args: string[], opts?: object) => string,
 *   waitFor: (channel: string) => void,
 *   socketPath: () => string,
 * }}
 */
function createTmuxSandbox() {
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
  let root = null;
  let socket = null;

  /**
   * Run a tmux command explicitly targeted at this sandbox's private
   * server. Refuses to run before `start()` has proven the server private.
   * @param {string[]} args - tmux arguments (without `-S`).
   * @param {object} [opts] - extra execFileSync options.
   * @returns {string} stdout.
   */
  function run(args, opts = {}) {
    if (!socket) throw new Error('tmux-sandbox: the private tmux server was not established; refusing to run tmux');
    return execFileSync('tmux', ['-S', socket, ...args],
      { encoding: 'utf8', timeout: START_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  }

  /**
   * Start a private tmux server under a fresh short `TMUX_TMPDIR`, and
   * prove the server reached really is the one just started -- never trust
   * the path alone.
   */
  function start() {
    root = fs.mkdtempSync('/tmp/tc-tmux-sbx-');
    delete process.env.TMUX;
    process.env.TMUX_TMPDIR = root;
    try {
      // `-f /dev/null`: this call starts the server, and the operator's own
      // tmux config, hooks and plugins have no place in a test's private one.
      const probe = uniqueSessionName('tmux-sandbox-probe');
      execFileSync('tmux', ['-f', '/dev/null', 'new-session', '-d', '-s', probe, 'exec sleep 600'], { timeout: START_TIMEOUT_MS });
      const probedSocket = execFileSync('tmux', ['display-message', '-p', '-t', `=${probe}:`, '#{socket_path}'],
        { encoding: 'utf8', timeout: START_TIMEOUT_MS }).trim();
      if (!fs.realpathSync(probedSocket).startsWith(fs.realpathSync(root) + path.sep)) {
        // Not ours. Take back the one session just started there, by its exact
        // name, and stop: nothing may run against that server.
        try { execFileSync('tmux', ['kill-session', '-t', `=${probe}`], { timeout: START_TIMEOUT_MS, stdio: 'ignore' }); } catch { /* gone */ }
        throw new Error(`tmux-sandbox: the server must be private to this file, but tmux answered from ${probedSocket}`);
      }
      socket = probedSocket;
    } catch (err) {
      // Never leave the environment pointed at a root nothing will clean up:
      // restore it exactly as `stop()` would, then let the caller see why
      // starting failed.
      if (saved.TMUX === undefined) delete process.env.TMUX; else process.env.TMUX = saved.TMUX;
      if (saved.TMUX_TMPDIR === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = saved.TMUX_TMPDIR;
      if (root) fs.rmSync(root, { recursive: true, force: true });
      root = null;
      throw err;
    }
  }

  /**
   * Stop the private server (only ever by its own proven socket path) and
   * restore the environment and temp directory this file replaced.
   */
  function stop() {
    if (socket) {
      try { run(['kill-server']); } catch { /* already gone */ }
    }
    if (saved.TMUX === undefined) delete process.env.TMUX; else process.env.TMUX = saved.TMUX;
    if (saved.TMUX_TMPDIR === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = saved.TMUX_TMPDIR;
    if (root) fs.rmSync(root, { recursive: true, force: true });
    socket = null;
    root = null;
  }

  /**
   * Block until `channel` is signalled on the private server, from the test
   * file's own process (outside any pane, so the explicit socket is needed).
   * @param {string} channel - the `tmux wait-for` channel name.
   */
  function waitFor(channel) {
    run(['wait-for', channel]);
  }

  return { start, stop, run, waitFor, socketPath: () => socket };
}

module.exports = { createTmuxSandbox };
