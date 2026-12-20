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
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'server.js');

/** How long to wait for the server to answer before giving up. */
const READY_TIMEOUT_MS = 15000;
/** How often to poll while waiting. */
const READY_POLL_MS = 100;
/** How long to wait for a graceful SIGTERM exit before escalating to SIGKILL. */
const SHUTDOWN_GRACE_MS = 3000;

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
 * Spawn an isolated TangleClaw server, run `fn` against it, and tear it
 * down — killing the process and removing both temp directories whether
 * `fn` resolves or throws.
 *
 * @param {function({baseUrl: string, homeDir: string, projectsDir: string}): Promise<any>} fn
 * @param {{readyTimeoutMs?: number, env?: object}} [opts]
 * @returns {Promise<any>} Whatever `fn` resolves to
 */
async function withScratchServer(fn, opts = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-home-'));
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-projects-'));
  // Isolated stand-ins for the child's own OS-level identity (#3666) --
  // distinct from TANGLECLAW_HOME (lib/tangleclaw-home.js's app-data root)
  // and from projectsDir above, neither of which touches $HOME-derived
  // paths like os.homedir() or the live fleet's tmux server socket.
  const osHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-os-home-'));
  const tmuxTmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-scratch-tmux-'));
  seedConfig(homeDir, projectsDir);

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

  // #3315: best-effort group kill if THIS process is itself killed (not a
  // graceful SIGTERM/SIGINT, which already reach `cleanup` below) --
  // 'exit' cannot run async work or stop the exit, so this is a last,
  // synchronous attempt, same spirit as `cleanup`'s own kill.
  const onParentExit = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (_err) { try { child.kill('SIGKILL'); } catch (_err2) { /* best effort */ } }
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
        }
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
    return await fn({ baseUrl: `http://127.0.0.1:${port}`, homeDir, projectsDir });
  } finally {
    await cleanup();
  }
}

module.exports = { withScratchServer, freePort, waitForReady, seedConfig, sanitizeEnv };

if (require.main === module) {
  // #3754: `withScratchServer` itself now owns SIGINT/SIGTERM teardown and
  // exits the process once cleanup finishes -- this callback just parks
  // until that happens, rather than racing its own separate SIGINT listener
  // against the library's.
  withScratchServer(async ({ baseUrl, homeDir, projectsDir }) => {
    process.stdout.write(`scratch server: ${baseUrl}\nhome: ${homeDir}\nprojects: ${projectsDir}\nPress Ctrl-C to stop.\n`);
    await new Promise(() => {});
  }).then(() => process.exit(0)).catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exitCode = 1; });
}
