#!/usr/bin/env node
'use strict';

/**
 * Run a callback against an isolated, disposable TangleClaw server instance
 * (#2596; A473-A3's isolated browser-check pass).
 *
 * **CRITICAL (#2604): a scratch server must never see the operator's real
 * `~/Documents/Projects` or their real database.** Two things make that true,
 * both done before the server's first config load (its very first request
 * reads `config.json` off disk):
 *
 *   1. `TANGLECLAW_HOME` points the whole base directory (database, config,
 *      logs, engines — `lib/tangleclaw-home.js`) at a fresh temp directory.
 *   2. A `config.json` is pre-seeded in that temp directory naming
 *      `projectsDir` as a second, separate temp directory. Without this, a
 *      fresh install's first `store.config.load()` has no `projectsDir` key
 *      and defaults to `lib/store.js`'s `LEGACY_PROJECTS_DIR`
 *      (`~/Documents/Projects`) — exactly the real directory this exists to
 *      protect.
 *
 * **CRITICAL (#3666): a scratch server must never bind wide or inherit the
 * caller's live identity.** `seedConfig` explicitly seeds `bindAllInterfaces:
 * false` — without it, the config carries `setupComplete: true` (the wizard
 * is deliberately skipped) and no `bindAllInterfaces` key, a shape
 * `lib/bind-policy.js#migrateLegacyBind` can only resolve safely by falling
 * through to `store.hasPriorUse()` answering `false`; that function is
 * documented to fail toward "used" (by design, to never strand a real remote
 * operator) on anything short of a clean negative, which reads as a legacy
 * install in `grace` and makes `server.js` bind `*:PORT` with no password —
 * observed directly on a real scratch server (#3666). Seeding the key
 * directly removes the dependency on that heuristic entirely, rather than
 * relying on it continuing to answer `false` for every future scratch boot.
 * Separately, `sanitizeEnv` strips every inherited `TANGLECLAW_*` variable
 * (live launch binding, credentials, paths into the real install) and `TMUX`
 * (the live fleet's tmux server socket) before the child's env is built, so
 * a scratch server carries no ambient identity beyond what this file sets
 * explicitly — notably, an un-isolated `$HOME` would let `server.js`'s own
 * boot-time `ttydBind.reconcileInstalledJob` resolve the REAL machine's
 * `~/Library/LaunchAgents/com.tangleclaw.ttyd.plist`, not merely a
 * read-only concern (confirmed by reading `lib/ttyd-bind.js`'s own
 * no-installed-plist short-circuit, which only no-ops because this file
 * now points `$HOME` at an empty, isolated directory).
 *
 * The server is spawned as a child `node server.js` on an OS-assigned free
 * port (never a hardcoded or `PortHub`-leased one: this is a disposable
 * process that lives for the length of one check, not a standing service),
 * polled for readiness, and killed — plus both temp directories removed —
 * whether the callback resolves or throws.
 *
 * Usage (as a library):
 *   const { withScratchServer } = require('./with-scratch-server');
 *   await withScratchServer(async ({ baseUrl, homeDir, projectsDir }) => {
 *     // drive baseUrl with a browser or fetch; homeDir/projectsDir are
 *     // the isolated temp roots, for assertions that nothing escaped them
 *   });
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn, execFile, execFileSync } = require('node:child_process');

const { TCC_AUTHORIZED_SOCKET } = require('../lib/tmux-guard');

const ROOT = path.join(__dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'server.js');

/** How long to wait for the server to answer before giving up. */
const READY_TIMEOUT_MS = 15000;
/** How often to poll while waiting. */
const READY_POLL_MS = 100;
/** How long to wait for a graceful SIGTERM exit before escalating to SIGKILL. */
const SHUTDOWN_GRACE_MS = 3000;
/** How long one tmux call may take before it is abandoned (#3913, A1). */
const TMUX_CALL_TIMEOUT_MS = 3000;
/** The synchronous last-chance `kill-server` on `'exit'` (#3913, A4): no waiting, so shorter. */
const TMUX_EXIT_KILL_TIMEOUT_MS = 2000;
/** The socket walk's bounds (#3913, A1): production is `tmux-<uid>/{default,…}` at depth 2. */
const TMUX_WALK_MAX_DEPTH = 4;
const TMUX_WALK_MAX_ENTRIES = 256;
/** The longest unix socket path macOS accepts, in bytes; Linux accepts four more. */
const SOCKET_PATH_MAX_BYTES = 103;
/** How often the teardown polls a pid it is waiting on. */
const REAP_POLL_MS = 50;
/** The last wait after SIGKILL before a pid is reported as surviving. */
const REAP_FINAL_WAIT_MS = 1000;

/**
 * Find a free TCP port by letting the OS assign one, then releasing it.
 * There is a small window in which another process could claim the same
 * port before the real spawn below — acceptable for a disposable,
 * short-lived scratch server; a standing service leases through `PortHub`
 * instead (`CLAUDE.md`'s port rules), which this explicitly is not.
 *
 * @param {object} [io] - Injection seam
 * @param {function(): import('node:net').Server} [io.createServer] - Server factory
 * @returns {Promise<number>}
 */
function freePort(io = {}) {
  const createServer = io.createServer || (() => net.createServer());
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Poll `http://127.0.0.1:<port>/` until it answers (any status code counts —
 * this only proves the process is up and listening) or the timeout elapses.
 *
 * @param {number} port
 * @param {number} timeoutMs
 * @param {{get?: Function}} [io] - Injection seam
 * @returns {Promise<void>}
 * @throws {Error} on timeout
 */
function waitForReady(port, timeoutMs, io = {}) {
  const get = io.get || http.get;
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() > deadline) { reject(new Error(`scratch server on port ${port} never answered within ${timeoutMs}ms`)); return; }
        setTimeout(attempt, READY_POLL_MS);
      });
      req.on('timeout', () => req.destroy());
    };
    attempt();
  });
}

/**
 * Make the scratch server's own `TMUX_TMPDIR`: in the temp root, or in `/tmp`
 * when a socket path there would be too long for the operating system (#4015).
 * macOS gives each user a long temp root. tmux then answers "File name too
 * long" for the TCC-authorized server, which TangleClaw rightly reads as
 * "unknown", so a Project Master it had just stopped was never confirmed as
 * stopped.
 *
 * @param {string} [root] - The temp root to prefer
 * @returns {string} The created directory, open to this user only
 */
function makeTmuxTmpdir(root = os.tmpdir()) {
  const prefix = 'tc-scratch-tmux-';
  // tmux resolves links in TMUX_TMPDIR before it builds the path.
  const uid = process.getuid ? process.getuid() : 0;
  const longest = path.join(fs.realpathSync(root), `${prefix}XXXXXX`, `tmux-${uid}`, TCC_AUTHORIZED_SOCKET);
  const fits = process.platform === 'win32' || Buffer.byteLength(longest) <= SOCKET_PATH_MAX_BYTES;
  return fs.mkdtempSync(path.join(fits ? root : '/tmp', prefix));
}

/**
 * Write the minimal `config.json` a fresh scratch install needs so its first
 * load never falls back to the real projects directory.
 *
 * @param {string} homeDir - The isolated `TANGLECLAW_HOME`
 * @param {string} projectsDir - The isolated projects root
 */
function seedConfig(homeDir, projectsDir) {
  fs.mkdirSync(homeDir, { recursive: true });
  // `bindAllInterfaces: false` is explicit, not left to the legacy-install
  // migration heuristic (#3666) -- see the module docstring's CRITICAL note.
  const config = { setupComplete: true, projectsDir, bindAllInterfaces: false };
  fs.writeFileSync(path.join(homeDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * A copy of `env` with every `TANGLECLAW_*` variable and `TMUX` removed
 * (#3666) -- a scratch server must never inherit the caller's live launch
 * binding, credentials, paths into the real install, or tmux server socket.
 * Callers re-add exactly the variables the scratch server needs afterward.
 *
 * @param {object} env - The environment to sanitize.
 * @returns {object} A new object; `env` is not mutated.
 */
function sanitizeEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('TANGLECLAW_') || key === 'TMUX') continue;
    out[key] = value;
  }
  return out;
}

/**
 * The real process and filesystem calls the tmux teardown makes, each
 * replaceable from `opts.io` for a test (#3913, A5/A6) -- the same pattern as
 * `freePort(io)` and `waitForReady(io)`.
 * @param {object} [io]
 * @returns {{execFile: Function, execFileSync: Function, kill: Function, ps: function(string[]): string,
 *   readdirSync: Function, lstatSync: Function}}
 */
function teardownIo(io = {}) {
  const sync = io.execFileSync || execFileSync;
  return {
    execFile: io.execFile || execFile,
    execFileSync: sync,
    kill: io.kill || ((pid, signal) => process.kill(pid, signal)),
    // `ps(args)` -> stdout, '' when ps fails or the pid is gone.
    ps: io.ps || ((args) => {
      try { return String(sync('ps', args, { encoding: 'utf8', timeout: TMUX_CALL_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] })).trim(); } catch { return ''; }
    }),
    readdirSync: io.readdirSync || fs.readdirSync,
    lstatSync: io.lstatSync || fs.lstatSync
  };
}

/**
 * Every unix socket under the harness's own tmux directory (#3913, A1): a
 * bounded `lstat` walk from `root` that never follows a symbolic link (a
 * link is skipped even when it points back inside), collects only
 * `isSocket()` entries, builds every path with `path.join` from the root
 * (never from a link's target), and stops at {@link TMUX_WALK_MAX_DEPTH}
 * levels or {@link TMUX_WALK_MAX_ENTRIES} entries. The live fleet's tmux
 * sockets live elsewhere and can never be reached from here.
 * @param {string} root - The harness's `tmuxTmpdir`.
 * @param {{readdirSync: Function, lstatSync: Function}} io
 * @returns {string[]} Socket paths, in walk order.
 */
function discoverScratchTmuxSockets(root, io) {
  const sockets = [];
  let seen = 0;
  const walk = (dir, depth) => {
    let entries;
    try { entries = io.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++seen > TMUX_WALK_MAX_ENTRIES) return;
      const full = path.join(dir, entry.name);
      let st;
      try { st = io.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isSocket()) sockets.push(full);
      else if (st.isDirectory() && depth < TMUX_WALK_MAX_DEPTH) walk(full, depth + 1);
    }
  };
  walk(root, 1);
  return sockets;
}

/**
 * One bounded tmux call against one socket, by bare name on the inherited
 * PATH so it goes through the lane's role-guard wrapper (#3913, A2), as an
 * argv array with `-S <sock>` first and a timeout (A1); never a shell
 * string, never `-L`, never the caller's `$TMUX`. Never throws: a refused,
 * failed, timed-out or absent tmux resolves `{ok: false}`; `timedOut` says
 * that it did not answer in time.
 * @param {{execFile: Function}} io
 * @param {string} sock
 * @param {string[]} args
 * @returns {Promise<{ok: boolean, timedOut: boolean, stdout: string}>}
 */
function tmuxCall(io, sock, args) {
  const env = { ...process.env };
  delete env.TMUX;
  return new Promise((resolve) => {
    try {
      io.execFile('tmux', ['-S', sock, ...args], { timeout: TMUX_CALL_TIMEOUT_MS, env, encoding: 'utf8' }, (err, stdout) => {
        resolve({ ok: !err, timedOut: Boolean(err && err.killed), stdout: String(stdout || '') });
      });
    } catch {
      resolve({ ok: false, timedOut: false, stdout: '' });
    }
  });
}

/** @returns {boolean} Whether `pid` (or, when negative, any member of that process group) is alive, by signal 0 through the seam. */
function alive(io, pid) {
  try { io.kill(pid, 0); return true; } catch { return false; }
}

/** @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait until none of `pids` is alive, or `graceMs` has passed.
 * @param {object} io
 * @param {number[]} pids
 * @param {number} graceMs
 * @returns {Promise<number[]>} The pids still alive.
 */
async function waitForExit(io, pids, graceMs) {
  const deadline = Date.now() + graceMs;
  let left = pids.filter((pid) => alive(io, pid));
  while (left.length && Date.now() < deadline) {
    await sleep(REAP_POLL_MS);
    left = left.filter((pid) => alive(io, pid));
  }
  return left;
}

/**
 * Stop whatever the scratch server left running in its process group, and
 * wait until it is gone (#3997). The server starts programs of its own, `gh`
 * for the roadmap feed among them. One that starts just after the teardown's
 * SIGTERM misses it, outlives the server, and creates the scratch home again
 * by writing into it after it was removed.
 *
 * SIGTERM comes first, so that a `git` at work in this checkout can still
 * remove its lock files; SIGKILL is for what is left after the grace. Call
 * this as soon as the server has exited: the group's id cannot be reused
 * while a member is left, and the first "no such process" ends it. A program
 * the server put in a group of its own is out of reach here.
 * @param {number} pgid - The server's pid, which is also its group's id.
 * @param {number} graceMs - How long a program may take to end after SIGTERM.
 * @returns {Promise<boolean>} Whether the group is empty.
 */
async function stopServerGroup(pgid, graceMs) {
  const io = teardownIo();
  for (const [signal, waitMs] of [['SIGTERM', graceMs], ['SIGKILL', REAP_FINAL_WAIT_MS]]) {
    try { io.kill(-pgid, signal); } catch { return true; } // nobody left to signal
    if (!(await waitForExit(io, [-pgid], waitMs)).length) return true;
  }
  return false;
}

/**
 * Stop the scratch tmux server(s) and every process in their panes
 * (#3913). `tmux` daemonises into its own session when it starts, so the
 * scratch server's own process-group kill never reached it; once its socket
 * directory was removed, nothing could, and a `claude` started from a
 * scratch Admin Fleet page ran on for hours.
 *
 * Order (Architect A6822-LA-WAVE6 A3): one bounded `list-panes -a` per
 * socket collects the server pid, each pane pid and every other process on a
 * pane's terminal, with its start time (`ps -o lstart=`); the terminal is
 * what a background job still has in common with its pane once the shell that
 * started it has ended (#4095); a dead pane, which tmux can keep on show, has
 * neither any more -> `kill-server` through the role-guard wrapper (a
 * refusal is not an error, A2) -> wait up to the grace for them to exit ->
 * for each survivor, re-confirm it is alive AND its start time is unchanged
 * (a changed start time means the pid was reused: skipped, never signalled)
 * -> SIGTERM to its process group (`-pid`) when `ps -o pgid=` says the pid
 * leads one (tmux gives each pane its own session, so that reaches a
 * `sh -c` child's descendants), else to the pid -> wait -> re-confirm ->
 * SIGKILL the same way -> a final short wait. A pid at or below 1, this
 * process, the scratch server child and this process's own group leader
 * are never candidates. No socket under the directory means tmux is never
 * invoked at all. POSIX only. Silent on the clean path; one stderr line
 * when a pid survived SIGKILL or was skipped, and one for a tmux server that
 * did not answer: its processes are unknown, and it cannot be reached any
 * more once its directory is gone (#4095).
 * @param {{tmuxTmpdir: string, tmuxTmpdirReal?: string, childPid: number|undefined, io: object, graceMs: number}} input -
 *   `tmuxTmpdirReal` is the directory's real path, computed once when it was
 *   made; the walk starts from the created path and falls back to the real
 *   one only if the created path cannot be read.
 * @returns {Promise<{sockets: number, pids: number[], survivors: number[], skipped: number[]}>}
 */
async function reapScratchTmux({ tmuxTmpdir, tmuxTmpdirReal, childPid, io, graceMs }) {
  const result = { sockets: 0, pids: [], survivors: [], skipped: [] };
  if (process.platform === 'win32') return result;
  let sockets = discoverScratchTmuxSockets(tmuxTmpdir, io);
  if (!sockets.length && tmuxTmpdirReal && tmuxTmpdirReal !== tmuxTmpdir) sockets = discoverScratchTmuxSockets(tmuxTmpdirReal, io);
  result.sockets = sockets.length;
  if (!sockets.length) return result;
  const ownPgid = Number.parseInt(io.ps(['-o', 'pgid=', '-p', String(process.pid)]), 10);
  const never = new Set([process.pid, childPid, ownPgid].filter((n) => Number.isInteger(n)));
  const lstartOf = (pid) => io.ps(['-o', 'lstart=', '-p', String(pid)]);
  /** @type {Map<number, string>} pid -> start time at collection */
  const started = new Map();
  const collect = (tokens) => {
    for (const token of tokens) {
      if (!/^\d+$/.test(token)) continue;
      const pid = Number.parseInt(token, 10);
      if (pid <= 1 || never.has(pid) || started.has(pid)) continue;
      started.set(pid, lstartOf(pid));
    }
  };
  const unlisted = new Set();
  const unanswered = [];
  for (const sock of sockets) {
    const listed = await tmuxCall(io, sock, ['list-panes', '-a', '-F', '#{pid} #{pane_pid} #{pane_dead} #{pane_tty}']);
    if (!listed.ok) { unlisted.add(sock); continue; }
    for (const line of listed.stdout.split('\n')) {
      const [serverPid, panePid, dead, tty] = line.trim().split(/\s+/);
      collect([serverPid]);
      if (dead === '1') continue; // tmux still names a pid and a terminal that the system may have given to others since
      collect([panePid]);
      if (tty) collect(io.ps(['-o', 'pid=', '-t', tty]).split(/\s+/));
    }
  }
  result.pids = [...started.keys()];
  for (const sock of sockets) {
    const killed = await tmuxCall(io, sock, ['kill-server']);
    if (killed.timedOut && unlisted.has(sock)) unanswered.push(sock);
  }
  let left = await waitForExit(io, result.pids, graceMs);
  const same = (pid, lstart) => started.get(pid) !== '' && lstart === started.get(pid);
  const signal = (pid, name) => {
    const pgid = Number.parseInt(io.ps(['-o', 'pgid=', '-p', String(pid)]), 10);
    try { io.kill(pgid === pid ? -pid : pid, name); } catch { /* already gone */ }
  };
  for (const name of ['SIGTERM', 'SIGKILL']) {
    if (!left.length) break;
    const targets = [];
    for (const pid of left) {
      // Read before the check that it still runs: a process that ended has no
      // start time either, and that is not a reused pid (#4095).
      const lstart = lstartOf(pid);
      if (!alive(io, pid)) continue;
      if (!same(pid, lstart)) { if (!result.skipped.includes(pid)) result.skipped.push(pid); continue; }
      signal(pid, name);
      targets.push(pid);
    }
    left = await waitForExit(io, targets, name === 'SIGKILL' ? REAP_FINAL_WAIT_MS : graceMs);
  }
  result.survivors = left.filter((pid) => !result.skipped.includes(pid));
  if (result.survivors.length || result.skipped.length) {
    process.stderr.write(`scratch tmux teardown: ${result.survivors.length} pid(s) survived SIGKILL [${result.survivors.join(', ')}], `
      + `${result.skipped.length} skipped because the pid was reused [${result.skipped.join(', ')}]\n`);
  }
  for (const sock of unanswered) {
    process.stderr.write(`scratch tmux teardown: the tmux server at ${sock} did not answer within ${TMUX_CALL_TIMEOUT_MS / 1000} s and may still run\n`);
  }
  return result;
}

/**
 * Spawn an isolated TangleClaw server, run `fn` against it, and tear it
 * down — killing the process and the programs it left running (#3997),
 * stopping any tmux server it started (#3913), and removing every temp
 * directory whether `fn` resolves or throws.
 *
 * @param {function({baseUrl: string, homeDir: string, projectsDir: string, tmuxTmpdir: string,
 *   exited: Promise<{code: number|null, signal: string|null}>}): Promise<any>} fn -
 *   #3913 (A5): `tmuxTmpdir` is the isolated `TMUX_TMPDIR` the scratch server
 *   runs with, so a caller can address a scratch tmux server by its full
 *   socket path and never a live one. `exited` resolves when the server ends,
 *   for a caller that has nothing else to wait for (#4095).
 * @param {{readyTimeoutMs?: number, env?: object, seed?: function({homeDir: string, projectsDir: string}): any,
 *   io?: {execFile?: Function, execFileSync?: Function,
 *   kill?: Function, ps?: function(string[]): string, readdirSync?: Function, lstatSync?: Function}}} [opts] -
 *   `seed` runs before the server starts, for a run whose server must find data already there (#4034).
 *   `io` replaces the process and filesystem calls the tmux teardown makes (tests).
 * @returns {Promise<any>} Whatever `fn` resolves to
 */
async function withScratchServer(fn, opts = {}) {
  const io = teardownIo(opts.io);
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-home-'));
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-projects-'));
  // Isolated stand-ins for the child's own OS-level identity (#3666) --
  // distinct from TANGLECLAW_HOME (lib/tangleclaw-home.js's app-data root)
  // and from projectsDir above, neither of which touches $HOME-derived
  // paths like os.homedir() or the live fleet's tmux server socket.
  const osHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-os-home-'));
  const tmuxTmpdir = makeTmuxTmpdir();
  // #3913 (A1): the teardown's discovery root, and its real path (macOS
  // gives temp directories under /var/folders, a link to /private/var)
  // computed once, here, so no later read of a link decides where to look.
  let tmuxTmpdirReal = tmuxTmpdir;
  try { tmuxTmpdirReal = fs.realpathSync(tmuxTmpdir); } catch { /* the created path stands */ }
  seedConfig(homeDir, projectsDir);
  if (opts.seed) {
    try {
      await opts.seed({ homeDir, projectsDir });
    } catch (err) {
      for (const dir of [homeDir, projectsDir, osHomeDir, tmuxTmpdir]) fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  const port = await freePort();
  const env = {
    ...sanitizeEnv(opts.env || process.env),
    HOME: osHomeDir,
    TMUX_TMPDIR: tmuxTmpdir,
    TANGLECLAW_HOME: homeDir,
    TANGLECLAW_PORT: String(port),
    // #3315: lets the child watch for THIS process dying without running
    // the `finally` below (a SIGKILL this process cannot catch) — see
    // server.js's scratch-mode watchdog.
    TANGLECLAW_SCRATCH_PARENT_PID: String(process.pid)
  };
  // #3315: detached so the child heads its own process group, which lets
  // cleanup below kill that whole group (any grandchild included) rather
  // than only the one direct child pid.
  const child = spawn(process.execPath, [SERVER_ENTRY], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const exited = new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
  // #3997: from the moment the server ends, however it ends, and not only at
  // teardown: once the group is empty its id may go to a stranger.
  const groupStopped = exited.then(() => stopServerGroup(child.pid, SHUTDOWN_GRACE_MS));

  // #3315: best-effort group kill if THIS process is itself killed (not a
  // graceful SIGTERM/SIGINT, which already reach `cleanup` below) --
  // 'exit' cannot run async work or stop the exit, so this is a last,
  // synchronous attempt, same spirit as `cleanup`'s own kill.
  //
  // #3913 (A4): the same last chance for a scratch tmux server -- a
  // synchronous `kill-server` per socket through the role-guard wrapper,
  // bounded, no waiting and no pid signalling ('exit' cannot await). A
  // harness that is SIGKILLed fires no 'exit' at all: server.js's #3315
  // watchdog then starts `lib/scratch-reaper.js`, which cleans up (#3928).
  const onParentExit = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_err) { try { child.kill('SIGKILL'); } catch (_err2) { /* best effort */ } }
    }
    if (process.platform === 'win32') return;
    let sockets = [];
    try { sockets = discoverScratchTmuxSockets(tmuxTmpdir, io); } catch { /* best effort */ }
    const env = { ...process.env };
    delete env.TMUX;
    for (const sock of sockets) {
      try { io.execFileSync('tmux', ['-S', sock, 'kill-server'], { timeout: TMUX_EXIT_KILL_TIMEOUT_MS, stdio: 'ignore', env }); } catch { /* refused, failed or absent: best effort */ }
    }
  };
  process.once('exit', onParentExit);

  // #3754: a graceful SIGINT/SIGTERM delivered to THIS process (the
  // harness, not the child) must still run the same teardown `fn()`
  // resolving normally reaches -- safe to also run (or have already run)
  // from the `finally` block below. Before this fix, nothing here
  // listened for either signal at all: SIGTERM has no default handler a
  // Node process installs on its own, so an unhandled SIGTERM killed the
  // process immediately, skipping `finally` entirely; a SECOND SIGINT
  // (impatient double Ctrl-C) hit the same fate once any `once`-registered
  // listener elsewhere had already fired and detached.
  //
  // A plain `cleanedUp` boolean guard is not enough on its own (#3754
  // R1 REVISE): a bare early-return on a repeat call resolves immediately,
  // so its `onSignal` caller's `process.exit(0)` races ahead of the FIRST
  // call's still-pending `fs.rmSync` teardown below, reproducing the exact
  // double-signal leak this fix exists to close. Memoizing the in-flight
  // promise itself -- not just a boolean -- means every call, first or
  // repeat, awaits the SAME teardown through `fs.rmSync` before its own
  // caller can proceed.
  let cleanupPromise = null;
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        // Kill the whole process group (negative pid), not just the direct
        // child, in case it ever forks/re-execs (#3315); fall back to the
        // plain child kill if the group kill itself fails.
        try { process.kill(-child.pid, 'SIGTERM'); } catch (_err) { child.kill('SIGTERM'); }
        await Promise.race([exited, new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS))]);
        if (child.exitCode === null && child.signalCode === null) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (_err) { child.kill('SIGKILL'); }
          await Promise.race([exited, sleep(REAP_FINAL_WAIT_MS)]);
        }
      }
      // #3997: nothing the server started may still run when the directories
      // go, or it can create them again. Before the tmux step, because a late
      // program can also be a `tmux` that is about to start a server.
      const serverGone = child.exitCode !== null || child.signalCode !== null;
      if (serverGone && !(await groupStopped)) {
        process.stderr.write('scratch server teardown: a program the server started survived SIGKILL\n');
      }
      // #3913: stop the scratch tmux server and everything in its panes
      // BEFORE the directories go -- once the socket directory is removed
      // nothing can address that server again. Inside this memoised
      // promise, so SIGINT/SIGTERM and the #3754 double-signal case reach it
      // with no new listeners; never throws.
      try {
        await reapScratchTmux({ tmuxTmpdir, tmuxTmpdirReal, childPid: child.pid, io, graceMs: SHUTDOWN_GRACE_MS });
      } catch (err) {
        process.stderr.write(`scratch tmux teardown failed: ${err && err.message}\n`);
      }
      // Remove the signal listeners LAST, after every fs.rmSync below, not
      // before: dropping the only remaining 'SIGINT'/'SIGTERM' listener
      // reverts this process's disposition for that signal to the OS
      // default (terminate), and a second signal already pending at the
      // kernel -- exactly what a repeat signal during this same teardown
      // is -- can then kill the process immediately, pre-empting this
      // very synchronous block before the removals below run. Confirmed
      // directly: an isolated repro that removes a lone SIGINT listener
      // mid-handler, then busy-waits, gets killed by the pending second
      // SIGINT mid-busy-wait (exit code 130) -- the OS, not the event
      // loop, enforces default disposition, so it pre-empts true
      // synchronous JS, not just an awaited gap.
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(projectsDir, { recursive: true, force: true });
      fs.rmSync(osHomeDir, { recursive: true, force: true });
      fs.rmSync(tmuxTmpdir, { recursive: true, force: true });
      process.removeListener('exit', onParentExit);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    })();
    return cleanupPromise;
  };
  // `fn` may still be awaiting readiness/running when the signal lands --
  // cleanup (and exiting) does not wait for it; a caller's own callback
  // racing a `process.once('SIGINT', ...)` of its own (as the CLI entry
  // below used to) is harmless, since `cleanup` only ever runs once.
  const onSignal = () => { cleanup().finally(() => process.exit(0)); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    await Promise.race([
      waitForReady(port, opts.readyTimeoutMs || READY_TIMEOUT_MS),
      exited.then((exit) => { throw new Error(`scratch server exited before answering (code ${exit.code}, signal ${exit.signal}): ${stderr.slice(-2000)}`); })
    ]);
    return await fn({ baseUrl: `http://127.0.0.1:${port}`, homeDir, projectsDir, tmuxTmpdir, exited });
  } finally {
    await cleanup();
  }
}

module.exports = { withScratchServer, freePort, waitForReady, makeTmuxTmpdir, seedConfig, sanitizeEnv, stopServerGroup, discoverScratchTmuxSockets, reapScratchTmux };

if (require.main === module) {
  // #3754: `withScratchServer` itself now owns SIGINT/SIGTERM teardown and
  // exits the process once cleanup finishes -- this callback just parks
  // until that happens, rather than racing its own separate SIGINT listener
  // against the library's. It parks on the server's own end: once the server
  // is gone nothing else keeps this process running, and it would end without
  // any cleanup (#4095). After a signal the library has exited by then.
  withScratchServer(async ({ baseUrl, homeDir, projectsDir, tmuxTmpdir, exited }) => {
    process.stdout.write(`scratch server: ${baseUrl}\nhome: ${homeDir}\nprojects: ${projectsDir}\ntmux: ${tmuxTmpdir}\nPress Ctrl-C to stop.\n`);
    const { code, signal } = await exited;
    throw new Error(`the scratch server ended by itself (code ${code}, signal ${signal})`);
  }).then(() => process.exit(0)).catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exitCode = 1; });
}
