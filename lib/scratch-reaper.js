'use strict';

/**
 * Cleans up after a scratch server whose harness was killed (#3928).
 *
 * `scripts/with-scratch-server.js` stops its server, the scratch tmux server
 * and every process in its panes, and removes its temporary directories. A
 * harness that dies from a signal it does not handle (SIGKILL, or SIGHUP from
 * a closed terminal) does none of that. The scratch server notices
 * (`server.js`'s #3315 watchdog) and calls {@link start}.
 *
 * The work happens in a process of its own, because it begins with stopping
 * the server: nothing the server runs may start another tmux, or write a
 * directory again, once the cleanup has passed it. The steps, their order and
 * the functions are the harness's own.
 *
 * Which directories to remove comes from the environment, so nothing is
 * touched unless its name, type and owner show that a harness made it (see
 * {@link harnessDirs}). An unset `TMUX_TMPDIR` in particular would mean the
 * tmux server of the live fleet.
 *
 * @module lib/scratch-reaper
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');

/** How long a stopped program may take to end before SIGKILL, as in the harness. */
const GRACE_MS = 3000;
/** When the server ends by itself because no cleanup process has stopped it. */
const START_TIMEOUT_MS = 5000;
/** How long one `ps` call may take. */
const PS_TIMEOUT_MS = 3000;

/**
 * Whether the harness made `dir` for `kind`: an absolute path with the name
 * `fs.mkdtempSync` gives it there, a real directory (never a link to one),
 * owned by this user.
 * @param {unknown} dir
 * @param {'home'|'projects'|'os-home'|'tmux'} kind
 * @returns {boolean}
 */
function isHarnessDir(dir, kind) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
  if (!new RegExp(`^tc-scratch-${kind}-[A-Za-z0-9]{6}$`).test(path.basename(dir))) return false;
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && st.uid === process.getuid();
  } catch {
    return false;
  }
}

/**
 * The directories the harness made for the server that runs with `env`. The
 * projects directory is only in the scratch `config.json`, and may have been
 * changed there to one of the user's own, which the name check then leaves out.
 * @param {object} env
 * @returns {{tmux: string|null, all: string[]}} `tmux` is also in `all`.
 */
function harnessDirs(env) {
  let projectsDir;
  try {
    projectsDir = JSON.parse(fs.readFileSync(path.join(env.TANGLECLAW_HOME, 'config.json'), 'utf8')).projectsDir;
  } catch { /* no home, or no readable config: the other directories still count */ }
  const all = [[env.TANGLECLAW_HOME, 'home'], [projectsDir, 'projects'], [env.HOME, 'os-home'], [env.TMUX_TMPDIR, 'tmux']]
    .filter(([dir, kind]) => isHarnessDir(dir, kind))
    .map(([dir]) => dir);
  return { tmux: isHarnessDir(env.TMUX_TMPDIR, 'tmux') ? env.TMUX_TMPDIR : null, all };
}

/**
 * Stop the scratch server and what it left running, then its tmux server and
 * the processes in its panes, then remove the directories.
 * @param {number} serverPid - The scratch server, which leads its own process group.
 * @param {object} env - The environment the scratch server runs with.
 * @returns {Promise<void>}
 */
async function reap(serverPid, env) {
  const { stopServerGroup, reapScratchTmux } = require('../scripts/with-scratch-server');
  const dirs = harnessDirs(env);
  await stopServerGroup(serverPid, GRACE_MS);
  if (dirs.tmux) {
    const io = {
      execFile,
      kill: (pid, signal) => process.kill(pid, signal),
      ps: (args) => {
        try { return execFileSync('ps', args, { encoding: 'utf8', timeout: PS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
      },
      readdirSync: fs.readdirSync,
      lstatSync: fs.lstatSync
    };
    await reapScratchTmux({ tmuxTmpdir: dirs.tmux, childPid: serverPid, io, graceMs: GRACE_MS });
  }
  for (const dir of dirs.all) fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Start the cleanup from inside the scratch server. The cleanup process stops
 * this server first. If it cannot start, or never gets that far, `exit` ends
 * the server, which must not outlive its harness either way.
 * @param {function(): void} exit
 * @param {{spawn?: Function, timeoutMs?: number}} [io] - Injection seam
 * @returns {void}
 */
function start(exit, io = {}) {
  // Armed first, so that it also covers a spawn that throws.
  setTimeout(exit, io.timeoutMs || START_TIMEOUT_MS);
  const child = (io.spawn || spawn)(process.execPath, [__filename, String(process.pid)], { detached: true, stdio: 'ignore' });
  child.once('error', exit);
  child.unref();
}

module.exports = { start, harnessDirs };

if (require.main === module) {
  const serverPid = Number(process.argv[2]);
  if (Number.isSafeInteger(serverPid) && serverPid > 1) reap(serverPid, process.env);
}
