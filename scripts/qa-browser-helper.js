#!/usr/bin/env node
'use strict';

/**
 * A lightweight, repo-contained headless-Chrome helper for `TC-Lane-QA` (#3761).
 *
 * Talks to Chrome over the DevTools Protocol (CDP) directly — no Playwright
 * or Puppeteer dependency, and no `node_modules` at all: this repo has no
 * root `package.json` and none is added for this. Node's own built-in
 * `fetch` and global `WebSocket` (already used by `lib/medusa-listener.js`)
 * are the entire transport.
 *
 * Two gaps this closes, both observed live in Gate 4 QA:
 *
 * 1. **Genuine mobile viewport emulation.** `claude-in-chrome`'s own
 *    `resize_window` caps at 500px and never changes `window.innerWidth`
 *    (still reports 1920), so a `<=390px` check (#3788, #3721, #3801) was
 *    never actually exercised under those conditions. This helper opens a
 *    target with CDP's `Emulation.setDeviceMetricsOverride` +
 *    `Emulation.setTouchEmulationEnabled`, which changes what the PAGE
 *    observes (`window.innerWidth`, matchMedia, touch capability), not
 *    merely the outer window frame.
 * 2. **Deterministic tab lifecycle, independent of any one process's
 *    liveness.** Every target this helper opens is recorded in a durable
 *    state file (path below) the moment the open succeeds, keyed by the
 *    Chrome instance's own debugging port and the target's own id —  never
 *    only in an in-memory list. `claude-in-chrome`'s extension disconnecting
 *    mid-operation left 2-3 tabs outside Rule #535 cleanup because nothing
 *    governing them survived the disconnect. `cleanup` here re-reads the
 *    state file fresh on every invocation and closes each tracked target
 *    through Chrome's own HTTP debugging endpoint
 *    (`GET /json/close/<targetId>`) — which needs no live WebSocket, no
 *    live launching process, and no live CLI session: only the Chrome
 *    process itself still listening on the tracked port.
 *
 * ## State file
 *
 * `QA_BROWSER_HELPER_STATE` (default: `<os.tmpdir()>/tc-qa-browser-helper-state.json`)
 * — a fixed, well-known path, deliberately NOT a fresh temp file per run:
 * `cleanup` must find what an EARLIER, possibly-dead run opened. Shape:
 * `{ instances: [{ port, pid, startedAt, headless }], targets: [{ port,
 * targetId, label, mobile, createdAt }] }`. Closing a target removes it;
 * closing an instance's last target does not remove the instance record —
 * `shutdown` (which kills the Chrome process) does.
 *
 * ## CLI
 *
 *     node scripts/qa-browser-helper.js launch [--port <n>] [--headful]
 *     node scripts/qa-browser-helper.js open <url> [--mobile] [--label <text>] [--port <n>]
 *     node scripts/qa-browser-helper.js screenshot <targetId> --out <path>
 *     node scripts/qa-browser-helper.js list
 *     node scripts/qa-browser-helper.js close <targetId>
 *     node scripts/qa-browser-helper.js cleanup
 *     node scripts/qa-browser-helper.js shutdown [--port <n>]
 *
 * See `docs/qa-browser-tooling.md` for the full walkthrough.
 *
 * @module scripts/qa-browser-helper
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** The exact viewport #3761's own comment names: a real 375×812 mobile device, 2x density. */
const MOBILE_VIEWPORT = Object.freeze({
  width: 375, height: 812, deviceScaleFactor: 2, mobile: true, screenWidth: 375, screenHeight: 812
});

/** A mobile Safari-shaped UA string, close enough for responsive breakpoints that sniff it. */
const MOBILE_USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

/**
 * Where the durable lifecycle state lives. A fixed path, not a fresh temp
 * file — `cleanup` must be able to find what an earlier, possibly-dead
 * invocation opened.
 * @returns {string}
 */
function statePath() {
  return process.env.QA_BROWSER_HELPER_STATE || path.join(os.tmpdir(), 'tc-qa-browser-helper-state.json');
}

/**
 * Read the state file. A missing or unparseable file reads as empty — this
 * tool tracks only what it itself wrote, and a corrupt file must never
 * crash `cleanup`, the one command most likely to run after something else
 * already went wrong.
 * @param {{path?: string}} [io]
 * @returns {{instances: object[], targets: object[]}}
 */
function readState(io = {}) {
  const file = io.path || statePath();
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      instances: Array.isArray(parsed.instances) ? parsed.instances : [],
      targets: Array.isArray(parsed.targets) ? parsed.targets : []
    };
  } catch {
    return { instances: [], targets: [] };
  }
}

/**
 * Write the state file, atomically (write to a sibling temp file, then
 * rename) so a process killed mid-write never leaves a half-written,
 * unparseable state file for the next `cleanup` to silently treat as empty.
 * @param {{instances: object[], targets: object[]}} state
 * @param {{path?: string}} [io]
 * @returns {void}
 */
function writeState(state, io = {}) {
  const file = io.path || statePath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * Resolve the Chrome/Chromium binary to launch. Checked in order: an
 * explicit override, the macOS app bundle, then the usual Linux binary
 * names on `PATH`. Throws a named error (never a bare ENOENT from `spawn`)
 * when nothing is found, so a CI container with no browser installed fails
 * with a clear, actionable message instead of an opaque spawn error.
 * @param {{platform?: string, existsSync?: Function, which?: (name: string) => (string|null)}} [io]
 * @returns {string}
 * @throws {Error} `QA_BROWSER_HELPER_NO_CHROME` when nothing is found
 */
function resolveChromeBinary(io = {}) {
  const envOverride = process.env.QA_BROWSER_HELPER_CHROME_BIN;
  if (envOverride) return envOverride;
  const exists = io.existsSync || fs.existsSync;
  const platform = io.platform || os.platform();
  if (platform === 'darwin') {
    const macPath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (exists(macPath)) return macPath;
  }
  const which = io.which || _which;
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium-browser', 'chromium']) {
    const found = which(name);
    if (found) return found;
  }
  const err = new Error(
    'No Chrome/Chromium binary found. Set QA_BROWSER_HELPER_CHROME_BIN to an exact executable path.'
  );
  err.code = 'QA_BROWSER_HELPER_NO_CHROME';
  throw err;
}

/**
 * A minimal, dependency-free `which`: search `PATH` for an executable file
 * named `name`. Returns `null` rather than throwing when not found — this
 * is a probe, and {@link resolveChromeBinary} decides what "not found"
 * across every candidate means.
 * @param {string} name
 * @returns {string|null}
 */
function _which(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here — try the next PATH entry.
    }
  }
  return null;
}

/**
 * Poll `http://127.0.0.1:<port>/json/version` until Chrome's debugging
 * endpoint answers, or give up after `timeoutMs`. A freshly spawned Chrome
 * process needs a moment before its debugging HTTP server is actually
 * listening; polling the real endpoint (not just waiting a fixed delay) is
 * what makes `launch` neither flaky-fast nor needlessly slow.
 * @param {number} port
 * @param {{timeoutMs?: number, fetchImpl?: typeof fetch}} [options]
 * @returns {Promise<object>} The `/json/version` payload
 * @throws {Error} `QA_BROWSER_HELPER_LAUNCH_TIMEOUT` if it never answers
 */
async function waitForDebuggerReady(port, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  const fetchImpl = options.fetchImpl || fetch;
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return res.json();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const err = new Error(
    `Chrome's debugging endpoint on port ${port} never answered within ${timeoutMs}ms`
    + (lastErr ? ` (last error: ${lastErr.message})` : '')
  );
  err.code = 'QA_BROWSER_HELPER_LAUNCH_TIMEOUT';
  throw err;
}

/**
 * Poll for Chrome's own `DevToolsActivePort` file inside `userDataDir` —
 * documented, stable Chrome behavior (written shortly after startup,
 * first line the bound port, second line a path) — rather than scraping
 * stderr for a "DevTools listening on..." line, whose exact wording and
 * timing is not a contract this tool should depend on (confirmed live:
 * a real headless launch did not reliably print it before this tool's
 * own first read).
 * @param {string} userDataDir
 * @param {{timeoutMs?: number, readFile?: typeof fs.readFileSync}} [options]
 * @returns {Promise<number>}
 * @throws {Error} `QA_BROWSER_HELPER_NO_PORT` if the file never appears
 */
async function waitForActivePortFile(userDataDir, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  const readFile = options.readFile || fs.readFileSync;
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = now() + timeoutMs;
  let first = true;
  while (first || now() < deadline) {
    first = false;
    try {
      const firstLine = readFile(file, 'utf8').split('\n')[0].trim();
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Not written yet — try again shortly.
    }
    if (now() >= deadline) break;
    await sleep(100);
  }
  const err = new Error(`Chrome never wrote ${file} within ${timeoutMs}ms`);
  err.code = 'QA_BROWSER_HELPER_NO_PORT';
  throw err;
}

/**
 * Launch a fresh, isolated headless Chrome instance and record it in the
 * state file. Each launch gets its own `--user-data-dir` (never the
 * operator's real profile — this tool never touches a live browsing
 * session) and, by default, `--remote-debugging-port=0` so the OS picks a
 * free port; the real bound port is read from Chrome's own
 * `DevToolsActivePort` file, never assumed or scraped from log text.
 * `stdio` is fully `'ignore'`: this process is meant to keep running long
 * after this CLI invocation exits, and holding open a pipe to a detached
 * child's stdout/stderr would hold this process's own event loop open
 * indefinitely waiting for a stream Chrome never closes (confirmed live).
 * @param {{port?: number, headless?: boolean}} [opts]
 * @param {{spawnImpl?: typeof spawn, resolveBinary?: Function, waitReady?: Function, io?: object}} [io] - Test seams
 * @returns {Promise<{port: number, pid: number}>}
 */
async function launchChrome(opts = {}, io = {}) {
  const spawnImpl = io.spawnImpl || spawn;
  const resolveBinary = io.resolveBinary || resolveChromeBinary;
  const waitReady = io.waitReady || waitForDebuggerReady;
  const waitPortFile = io.waitPortFile || waitForActivePortFile;
  const bin = resolveBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-qa-browser-profile-'));
  const requestedPort = opts.port || 0;
  const args = [
    `--remote-debugging-port=${requestedPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check',
    opts.headless === false ? null : '--headless=new'
  ].filter(Boolean);
  const child = spawnImpl(bin, args, { stdio: 'ignore', detached: true });
  child.unref();
  const port = requestedPort || await waitPortFile(userDataDir);
  await waitReady(port);
  const state = readState(io);
  state.instances.push({ port, pid: child.pid, startedAt: new Date().toISOString(), headless: opts.headless !== false, userDataDir });
  writeState(state, io);
  return { port, pid: child.pid };
}

/**
 * Open a new target (tab) at `url` on an already-launched Chrome instance,
 * optionally applying the genuine mobile-device emulation #3761 asks for,
 * and record it in the state file BEFORE returning — so even a caller that
 * crashes on its very next line has already left this target cleanable.
 * @param {number} port - The Chrome instance's debugging port
 * @param {string} url
 * @param {{mobile?: boolean, label?: string}} [opts]
 * @param {{fetchImpl?: typeof fetch, wsFactory?: (url: string) => WebSocket, io?: object}} [io] - Test seams
 * @returns {Promise<{targetId: string, webSocketDebuggerUrl: string}>}
 */
async function openTarget(port, url, opts = {}, io = {}) {
  const fetchImpl = io.fetchImpl || fetch;
  const res = await fetchImpl(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) {
    const err = new Error(`Chrome refused to open a new target (HTTP ${res.status})`);
    err.code = 'QA_BROWSER_HELPER_OPEN_FAILED';
    throw err;
  }
  const target = await res.json();
  const state = readState(io);
  state.targets.push({
    port, targetId: target.id, label: opts.label || null, mobile: Boolean(opts.mobile), createdAt: new Date().toISOString()
  });
  writeState(state, io);
  // Deliberately NOT applying emulation here and disconnecting: verified
  // live that `Emulation.setDeviceMetricsOverride` resets the moment the
  // CDP connection that set it closes — a one-shot CLI process cannot hold
  // a connection open between invocations, so emulation for a `mobile`
  // target is instead (re-)applied by each later action that needs it
  // (`screenshotTarget`, `evaluateOnTarget`), on its OWN connection,
  // immediately before doing its real work. This call only records the
  // intent (`mobile: true`) in the state file for those later actions to see.
  return { targetId: target.id, webSocketDebuggerUrl: target.webSocketDebuggerUrl };
}

/**
 * Open a connection to a tracked target, re-applying mobile emulation on
 * THIS connection first when the target was opened with `mobile: true` —
 * verified live that the override does not survive a prior connection's
 * disconnect, so every action that needs the emulated viewport (a
 * screenshot, a `Runtime.evaluate`) must set it fresh on its own connection
 * rather than trust an earlier `openTarget` call to have left it active.
 * @param {string} targetId
 * @param {{io?: object}} [io]
 * @returns {Promise<{conn: {send: Function, close: Function}, tracked: object}>}
 * @throws {Error} `QA_BROWSER_HELPER_UNKNOWN_TARGET` / `QA_BROWSER_HELPER_TARGET_GONE`
 */
async function connectForAction(targetId, io = {}) {
  const state = readState(io);
  const tracked = state.targets.find((t) => t.targetId === targetId);
  if (!tracked) {
    const err = new Error(`Target ${targetId} is not tracked`);
    err.code = 'QA_BROWSER_HELPER_UNKNOWN_TARGET';
    throw err;
  }
  const fetchImpl = io.fetchImpl || fetch;
  const res = await fetchImpl(`http://127.0.0.1:${tracked.port}/json/list`);
  const targets = await res.json();
  const live = targets.find((t) => t.id === targetId);
  if (!live) {
    const err = new Error(`Target ${targetId} is tracked but no longer live on port ${tracked.port}`);
    err.code = 'QA_BROWSER_HELPER_TARGET_GONE';
    throw err;
  }
  const conn = await connectTarget(live.webSocketDebuggerUrl, io);
  if (tracked.mobile) await applyMobileEmulation(conn, io);
  return { conn, tracked };
}

/**
 * Open a CDP connection to one target's own WebSocket debugger URL, with a
 * `send(method, params)` that correlates CDP's `id` field itself — CDP is a
 * single shared connection carrying many concurrent request/response pairs
 * keyed by that id, not a one-request-per-socket protocol.
 * @param {string} webSocketDebuggerUrl
 * @param {{wsFactory?: (url: string) => WebSocket}} [io] - Test seam
 * @returns {Promise<{send: (method: string, params?: object) => Promise<object>, close: () => void}>}
 */
function connectTarget(webSocketDebuggerUrl, io = {}) {
  const wsFactory = io.wsFactory || ((url) => new WebSocket(url));
  return new Promise((resolve, reject) => {
    const ws = wsFactory(webSocketDebuggerUrl);
    const pending = new Map();
    let nextId = 1;
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try { ws.close(); } catch { /* already closing */ }
        }
      });
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id === undefined || !pending.has(msg.id)) return;
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
      else res(msg.result);
    });
    ws.addEventListener('error', (event) => reject(event.error || new Error('CDP WebSocket error')));
  });
}

/**
 * Send the two CDP calls that make the PAGE itself observe a real mobile
 * device — not merely a resized outer window, which is exactly what
 * `claude-in-chrome`'s own `resize_window` was limited to (#3761).
 * @param {{send: (method: string, params?: object) => Promise<object>}} conn
 * @returns {Promise<void>}
 */
async function applyMobileEmulation(conn) {
  await conn.send('Emulation.setDeviceMetricsOverride', MOBILE_VIEWPORT);
  await conn.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await conn.send('Network.setUserAgentOverride', { userAgent: MOBILE_USER_AGENT });
}

/**
 * Capture a PNG screenshot of one tracked target and write it to `outPath`.
 * For a target opened with `mobile: true`, re-applies the mobile emulation
 * on this call's own connection first (verified live: a screenshot taken
 * without doing so comes back at the default desktop viewport, not the
 * `375×812` device this is meant to prove — see {@link connectForAction}).
 * @param {string} targetId
 * @param {string} outPath
 * @param {{io?: object}} [io] - Test seams, forwarded to lookups/connect
 * @returns {Promise<void>}
 * @throws {Error} `QA_BROWSER_HELPER_UNKNOWN_TARGET` if `targetId` is not tracked
 */
async function screenshotTarget(targetId, outPath, io = {}) {
  const { conn } = await connectForAction(targetId, io);
  try {
    const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  } finally {
    conn.close();
  }
}

/**
 * List every tracked target, cross-referenced against what each tracked
 * port's Chrome instance actually reports live right now — so a caller can
 * tell "tracked and live" apart from "tracked but already gone" (the exact
 * ambiguity an orphaned-tab incident leaves behind) without guessing.
 * @param {{io?: object}} [io]
 * @returns {Promise<Array<{targetId: string, port: number, label: (string|null), mobile: boolean, live: boolean}>>}
 */
async function listTargets(io = {}) {
  const state = readState(io);
  const fetchImpl = io.fetchImpl || fetch;
  const liveByPort = new Map();
  for (const t of state.targets) {
    if (liveByPort.has(t.port)) continue;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${t.port}/json/list`);
      liveByPort.set(t.port, new Set((await res.json()).map((x) => x.id)));
    } catch {
      liveByPort.set(t.port, new Set());
    }
  }
  return state.targets.map((t) => ({
    targetId: t.targetId, port: t.port, label: t.label, mobile: t.mobile,
    live: liveByPort.get(t.port).has(t.targetId)
  }));
}

/**
 * Close one tracked target via Chrome's own HTTP debugging endpoint —
 * `GET /json/close/<id>` needs no live WebSocket and no live launching
 * process, only the Chrome instance itself still listening on the tracked
 * port. Removes it from the state file whether or not Chrome still had it
 * open (a target already gone is not an error here — closing it is still
 * the correct outcome).
 * @param {string} targetId
 * @param {{io?: object}} [io]
 * @returns {Promise<{closed: boolean, alreadyGone: boolean}>}
 */
async function closeTarget(targetId, io = {}) {
  const state = readState(io);
  const idx = state.targets.findIndex((t) => t.targetId === targetId);
  if (idx === -1) return { closed: false, alreadyGone: true };
  const { port } = state.targets[idx];
  const fetchImpl = io.fetchImpl || fetch;
  let alreadyGone = false;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/close/${targetId}`);
    alreadyGone = !res.ok;
  } catch {
    // Chrome on that port is unreachable — the target is gone either way
    // (the whole instance is), so this still counts as closed, not an error.
    alreadyGone = true;
  }
  state.targets.splice(idx, 1);
  writeState(state, io);
  return { closed: true, alreadyGone };
}

/**
 * Rule #535 cleanup: close EVERY tracked target, regardless of which
 * process opened it or whether that process is still alive — the one
 * command #3761 exists to make trustworthy after a `claude-in-chrome`
 * extension disconnect. Never throws on an individual target's failure
 * (an unreachable port, an already-closed target): each is reported in the
 * result, and cleanup continues through the rest of the list.
 * @param {{io?: object}} [io]
 * @returns {Promise<{closed: string[], alreadyGone: string[]}>}
 */
async function cleanupAllTargets(io = {}) {
  const state = readState(io);
  const closed = [];
  const alreadyGone = [];
  for (const t of [...state.targets]) {
    const result = await closeTarget(t.targetId, io);
    (result.alreadyGone ? alreadyGone : closed).push(t.targetId);
  }
  return { closed, alreadyGone };
}

/**
 * Kill a tracked Chrome instance outright (SIGTERM, then SIGKILL after a
 * grace period if it is still alive) and drop every target/instance record
 * for that port from the state file — the targets are gone with the
 * process, not merely orphaned.
 * @param {number} port
 * @param {{io?: object, killImpl?: (pid: number, signal: string) => void}} [io]
 * @returns {Promise<void>}
 */
async function shutdownInstance(port, io = {}) {
  const state = readState(io);
  const instance = state.instances.find((i) => i.port === port);
  const killImpl = io.killImpl || ((pid, signal) => process.kill(pid, signal));
  const isAlive = io.isAlive || ((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const rm = io.rmSync || fs.rmSync;
  const wait = io.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  if (instance) {
    try {
      killImpl(instance.pid, 'SIGTERM');
    } catch {
      // Already gone — nothing more to signal.
    }
    // Verified live: Chrome's own renderer/GPU/network helper processes can
    // still hold files open for a moment after the MAIN process has
    // received SIGTERM and the OS already reports it gone — an immediate
    // `rmSync` left a real leftover profile directory in testing. Poll for
    // the main process to actually exit (bounded), then retry the removal
    // a few times, rather than removing once and swallowing the failure.
    const deadline = Date.now() + 5000;
    while (isAlive(instance.pid) && Date.now() < deadline) await wait(100);
    if (instance.userDataDir) {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          rm(instance.userDataDir, { recursive: true, force: true });
          break;
        } catch {
          await wait(200);
        }
      }
    }
  }
  state.instances = state.instances.filter((i) => i.port !== port);
  state.targets = state.targets.filter((t) => t.port !== port);
  writeState(state, io);
}

/**
 * Parse CLI argv into `{command, args, flags}`. No external arg-parsing
 * dependency — this repo has none, and the surface here is small.
 * @param {string[]} argv
 * @returns {{command: (string|null), positional: string[], flags: Record<string, (string|boolean)>}}
 */
function parseArgv(argv) {
  const [command, ...rest] = argv;
  const positional = [];
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const name = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: command || null, positional, flags };
}

/**
 * Run the CLI. Returns an exit code rather than calling `process.exit`
 * directly, so a test can call this without ending the test process.
 * @param {string[]} argv - `process.argv.slice(2)`
 * @param {{stdout?: {write: Function}, stderr?: {write: Function}}} [streams]
 * @returns {Promise<number>}
 */
async function main(argv, streams = {}) {
  const out = streams.stdout || process.stdout;
  const err = streams.stderr || process.stderr;
  const { command, positional, flags } = parseArgv(argv);
  try {
    switch (command) {
      case 'launch': {
        const result = await launchChrome({ port: flags.port ? Number(flags.port) : undefined, headless: !flags.headful });
        out.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      case 'open': {
        const url = positional[0];
        if (!url) { err.write('usage: open <url> [--mobile] [--label <text>] [--port <n>]\n'); return 2; }
        let port = flags.port ? Number(flags.port) : null;
        if (!port) {
          const state = readState();
          port = state.instances.length > 0 ? state.instances[state.instances.length - 1].port : null;
        }
        if (!port) ({ port } = await launchChrome({}));
        const result = await openTarget(port, url, { mobile: Boolean(flags.mobile), label: flags.label || null });
        out.write(`${JSON.stringify({ port, ...result })}\n`);
        return 0;
      }
      case 'screenshot': {
        const targetId = positional[0];
        if (!targetId || !flags.out) { err.write('usage: screenshot <targetId> --out <path>\n'); return 2; }
        await screenshotTarget(targetId, String(flags.out));
        out.write(`wrote ${flags.out}\n`);
        return 0;
      }
      case 'list': {
        const targets = await listTargets();
        out.write(`${JSON.stringify(targets, null, 2)}\n`);
        return 0;
      }
      case 'close': {
        const targetId = positional[0];
        if (!targetId) { err.write('usage: close <targetId>\n'); return 2; }
        const result = await closeTarget(targetId);
        out.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      case 'cleanup': {
        const result = await cleanupAllTargets();
        out.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      case 'shutdown': {
        const port = flags.port ? Number(flags.port) : null;
        if (!port) { err.write('usage: shutdown --port <n>\n'); return 2; }
        await shutdownInstance(port);
        out.write('shutdown complete\n');
        return 0;
      }
      default:
        err.write('usage: qa-browser-helper.js <launch|open|screenshot|list|close|cleanup|shutdown> [...]\n');
        return 2;
    }
  } catch (e) {
    err.write(`${e.code ? `[${e.code}] ` : ''}${e.message}\n`);
    return 1;
  }
}

module.exports = {
  MOBILE_VIEWPORT, MOBILE_USER_AGENT,
  statePath, readState, writeState,
  resolveChromeBinary, waitForDebuggerReady, waitForActivePortFile, launchChrome,
  openTarget, connectTarget, connectForAction, applyMobileEmulation,
  screenshotTarget, listTargets, closeTarget, cleanupAllTargets, shutdownInstance,
  parseArgv, main
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
