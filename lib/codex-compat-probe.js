'use strict';

/**
 * Digest-bound Codex compatibility receipts (#3735, A6815-1).
 *
 * Runtime never downloads or installs Codex. It probes only the exact,
 * absolute executable selected for the launch. The slow protocol exchange
 * runs in a bounded child process, so that a launch which holds the server's
 * thread never blocks forever on an experimental app-server, and one that lets
 * it go (#4150) only waits for a process to end.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const store = require('./store');
const { runBlocking, runAwaiting } = require('./launch-waits');

const PROBE_SCHEMA_VERSION = 1;
const RECEIPT_KIND = 'digest-bound compatibility receipt';
const PROBE_TIMEOUT_MS = 25_000;
const WORKER_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 7_500;
const OUTPUT_LIMIT = 16 * 1024;
const LOCK_WAIT_MS = PROBE_TIMEOUT_MS + 5_000;

const _seams = {
  spawn,
  spawnSync,
  now: () => Date.now(),
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  sleepLater: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  probeTimeoutMs: () => PROBE_TIMEOUT_MS,
  baseDir: () => store._getBasePath()
};

/**
 * The checks this process runs without holding its thread, by their lock: the
 * worker, once there is one, and the answer everyone who asks meanwhile gets.
 * @type {Map<string, {pid: (number|null), answer: Promise<object>}>}
 */
const _checks = new Map();

function _sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function _sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function _boundedReason(code, detail) {
  const clean = String(detail || code).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
  return { compatible: false, reasonCode: code, reason: clean || code };
}

/** Exact executable identity used by both the receipt key and invalidation. */
function executableBinding(engineId, enginePath, reportedVersion, probeSchemaVersion = PROBE_SCHEMA_VERSION) {
  if (typeof engineId !== 'string' || !engineId || typeof enginePath !== 'string' || !path.isAbsolute(enginePath)) {
    throw new Error('engineId and an absolute enginePath are required');
  }
  if (typeof reportedVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(reportedVersion)) {
    throw new Error('a canonical reportedVersion is required');
  }
  const canonicalExecutablePath = fs.realpathSync(enginePath);
  const executableSha256 = _sha256Buffer(fs.readFileSync(canonicalExecutablePath));
  return { engineId, canonicalExecutablePath, executableSha256, reportedVersion, probeSchemaVersion };
}

function _root() {
  const dir = path.join(_seams.baseDir(), 'codex-compatibility');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

function _key(binding) {
  return _sha256Text(JSON.stringify(binding));
}

function _receiptPath(binding) {
  const dir = path.join(_root(), 'receipts');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return path.join(dir, `${_key(binding)}.json`);
}

function _soundReceipt(receipt, binding) {
  if (!receipt || receipt.kind !== RECEIPT_KIND || receipt.status !== 'pass') return false;
  return ['engineId', 'canonicalExecutablePath', 'executableSha256', 'reportedVersion', 'probeSchemaVersion']
    .every((field) => receipt[field] === binding[field]);
}

function readReceipt(binding) {
  let receipt;
  try {
    const file = _receiptPath(binding);
    const st = fs.statSync(file);
    if ((st.mode & 0o077) !== 0) return null;
    receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  return _soundReceipt(receipt, binding) ? receipt : null;
}

function compatibilityStatus(input) {
  let binding;
  try {
    binding = executableBinding(input.engineId, input.enginePath, input.reportedVersion, input.probeSchemaVersion);
  } catch (err) {
    return _boundedReason('receipt_identity_unavailable', err.message);
  }
  const receipt = readReceipt(binding);
  return receipt
    ? { compatible: true, receipt, cached: true }
    : _boundedReason('compatibility_receipt_missing', 'no digest-bound compatibility receipt matches this executable, content digest, version, and probe schema');
}

function _atomicReceipt(binding, evidence) {
  const file = _receiptPath(binding);
  const receipt = {
    kind: RECEIPT_KIND,
    status: 'pass',
    ...binding,
    probedAt: new Date().toISOString(),
    evidence
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return receipt;
}

function _lockPath(binding) {
  const dir = path.join(_root(), 'locks');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return path.join(dir, _sha256Text(binding.canonicalExecutablePath));
}

function _probeScratch() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-probe-'));
  fs.chmodSync(scratch, 0o700);
  return scratch;
}

function _groupAlive(pid) {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

/**
 * A pause, for steps that `launch-waits.js` drives.
 * @param {number} ms
 * @returns {{blocking: () => void, awaiting: () => Promise<void>}}
 */
function _pause(ms) {
  return { blocking: () => _seams.sleep(ms), awaiting: () => _seams.sleepLater(ms) };
}

/**
 * End what is left of a worker's process group and remove its scratch directory.
 * @param {string} scratch
 * @param {number|null|undefined} workerPid - The worker, which leads the group.
 * @returns {Generator<object, {ok: boolean, reason?: string}, *>}
 */
function* _parentCleanup(scratch, workerPid) {
  const pid = Number.isInteger(workerPid) && workerPid > 1 ? workerPid : null;
  if (pid && _groupAlive(pid)) {
    try { process.kill(-pid, 'SIGTERM'); } catch { /* it may have exited */ }
    const termDeadline = _seams.now() + 2000;
    while (_groupAlive(pid) && _seams.now() < termDeadline) yield _pause(25);
    if (_groupAlive(pid)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* it may have exited */ }
      const killDeadline = _seams.now() + 2000;
      while (_groupAlive(pid) && _seams.now() < killDeadline) yield _pause(25);
    }
  }
  if (pid && _groupAlive(pid)) return { ok: false, reason: 'the probe worker process group survived parent SIGTERM and SIGKILL cleanup' };
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (err) { return { ok: false, reason: `the parent could not remove the probe scratch directory: ${err.message}` }; }
  return fs.existsSync(scratch)
    ? { ok: false, reason: 'the probe scratch directory survived parent cleanup' }
    : { ok: true };
}

/**
 * Run a command to its end without holding the thread.
 * @param {string} command
 * @param {string[]} args
 * @param {object} options - As for `spawnSync`: `timeout` and `maxBuffer` end the command.
 * @param {(pid: number) => void} started - Told the process id as soon as there is one.
 * @returns {Promise<{pid: number, status: (number|null), stdout: string, stderr: string, error: (Error|null)}>}
 */
function _runLater(command, args, { timeout, maxBuffer, encoding, ...options }, started) {
  return new Promise((resolve) => {
    const child = _seams.spawn(command, args, options);
    started(child.pid);
    const out = { stdout: '', stderr: '' };
    let timer = null;
    const finish = (status, error = null) => {
      clearTimeout(timer);
      resolve({ pid: child.pid, status, ...out, error });
    };
    // Its process group is ended by `_parentCleanup`, for this end as for every other.
    const giveUp = (code, message) => finish(null, Object.assign(new Error(message), { code }));
    timer = setTimeout(() => giveUp('ETIMEDOUT', `the compatibility check did not end within ${timeout}ms`), timeout);
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding(encoding);
      child[name].on('data', (text) => {
        out[name] += text;
        if (out[name].length > maxBuffer) giveUp('ENOBUFS', `the compatibility check wrote more than ${maxBuffer} characters`);
      });
    }
    child.on('error', (err) => finish(null, err));
    child.on('close', (status) => finish(status));
  });
}

/**
 * Ensure a receipt, with one probe in flight per canonical executable.
 * Existing exact static versions never call this function.
 *
 * It holds the thread. When this same process is already checking the
 * executable without holding it, that check cannot end before this returns, so
 * the answer is `busy` at once: nothing is known yet, ask again.
 * @param {{engineId: string, enginePath: string, reportedVersion: string, probeSchemaVersion: number}} input
 * @returns {{compatible: true, receipt: object, cached: boolean} | {compatible: false, reasonCode: string, reason: string, busy?: true}}
 */
function ensureCompatibility(input) {
  return runBlocking(_ensureSteps(input));
}

/**
 * {@link ensureCompatibility} without holding the thread. Whoever asks while
 * this process checks the same executable gets that check's answer.
 * @param {object} input - As for `ensureCompatibility`.
 * @returns {object|Promise<object>} What `ensureCompatibility` returns; never `busy`.
 */
function ensureCompatibilityAwaiting(input) {
  return runAwaiting(_ensureSteps(input));
}

/**
 * End the checks that let the thread go: their workers, and their locks, which
 * would refuse every later check of the same executable. For the shutdown.
 * A worker that is told to end removes its own scratch directory.
 * @returns {number} How many there were.
 */
function stopChecks() {
  for (const [lock, check] of _checks) {
    if (check.pid) {
      try { process.kill(-check.pid, 'SIGTERM'); } catch { /* it may have exited */ }
    }
    _unlock(lock);
  }
  return _checks.size;
}

/**
 * Give a lock back.
 * @param {string} lock - Its directory.
 * @returns {void}
 */
function _unlock(lock) {
  try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* a stale lock fails later calls closed */ }
}

/**
 * The steps of {@link ensureCompatibility}.
 * @param {object} input - As for `ensureCompatibility`.
 * @returns {Generator<object, object, *>} Returns what `ensureCompatibility` does.
 */
function* _ensureSteps(input) {
  let binding;
  try {
    binding = executableBinding(input.engineId, input.enginePath, input.reportedVersion, input.probeSchemaVersion);
  } catch (err) {
    return _boundedReason('receipt_identity_unavailable', err.message);
  }
  const cached = readReceipt(binding);
  if (cached) return { compatible: true, receipt: cached, cached: true };

  const lock = _lockPath(binding);
  const running = _checks.get(lock);
  if (running) {
    return yield {
      blocking: () => ({ ..._boundedReason('probe_running', 'TangleClaw is checking this version for another session that is starting'), busy: true }),
      awaiting: () => running.answer
    };
  }
  let owned = false;
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
    owned = true;
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return _boundedReason('probe_lock_failed', err.message);
  }

  if (!owned) {
    const deadline = _seams.now() + LOCK_WAIT_MS;
    while (_seams.now() < deadline) {
      const landed = readReceipt(binding);
      if (landed) return { compatible: true, receipt: landed, cached: true, waitedForSingleFlight: true };
      yield _pause(100);
    }
    return _boundedReason('probe_lock_timeout', `another compatibility probe did not publish a matching receipt within ${LOCK_WAIT_MS}ms`);
  }

  let settle;
  const check = { pid: null, answer: new Promise((resolve) => { settle = resolve; }) };
  _checks.set(lock, check);
  let answer = _boundedReason('probe_failed', 'the compatibility check ended without an answer');
  try {
    answer = yield* _checkSteps(input, binding, check);
    return answer;
  } finally {
    _checks.delete(lock);
    _unlock(lock);
    settle(answer);
  }
}

/**
 * The check itself, by whoever holds the lock.
 * @param {object} input - As for `ensureCompatibility`.
 * @param {object} binding - The executable's identity.
 * @param {{pid: (number|null)}} check - Told the worker's process id.
 * @returns {Generator<object, object, *>} Returns what `ensureCompatibility` does.
 */
function* _checkSteps(input, binding, check) {
  let scratch;
  try { scratch = _probeScratch(); } catch (err) { return _boundedReason('probe_scratch_failed', err.message); }
  const workerInput = Buffer.from(JSON.stringify({
    binding,
    enginePath: binding.canonicalExecutablePath,
    scratch,
    workerTimeoutMs: WORKER_TIMEOUT_MS
  }), 'utf8').toString('base64url');
  let run;
  let parentCleanup;
  try {
    // The worker is the group leader before it can create an app-server.
    // Its PID therefore names every possible probe descendant even if the
    // worker crashes on the instruction immediately after spawn.
    const args = [__filename, '--worker', workerInput];
    const options = {
      cwd: os.tmpdir(),
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: os.tmpdir(), TMPDIR: os.tmpdir(), LC_ALL: 'C' },
      detached: true,
      encoding: 'utf8',
      timeout: _seams.probeTimeoutMs(),
      maxBuffer: OUTPUT_LIMIT * 2,
      stdio: ['ignore', 'pipe', 'pipe']
    };
    run = yield {
      blocking: () => _seams.spawnSync(process.execPath, args, options),
      awaiting: () => _runLater(process.execPath, args, options, (pid) => { check.pid = pid; })
    };
  } catch (err) {
    return _boundedReason('probe_spawn_failed', err.message);
  } finally {
    parentCleanup = yield* _parentCleanup(scratch, run && run.pid);
  }
  if (!parentCleanup.ok) return _boundedReason('probe_cleanup_incomplete', parentCleanup.reason);
  if (run.error) {
    const code = run.error.code === 'ETIMEDOUT' ? 'probe_timeout' : 'probe_spawn_failed';
    return _boundedReason(code, run.error.message);
  }
  let answer;
  try { answer = JSON.parse(run.stdout); } catch {
    if (run.status !== 0) return _boundedReason('probe_nonzero_exit', (run.stderr || run.stdout || `worker exited ${run.status}`).slice(0, 500));
    return _boundedReason('probe_malformed_output', String(run.stdout).slice(0, 500));
  }
  if (run.status !== 0 && (!answer || answer.compatible !== false)) {
    return _boundedReason('probe_nonzero_exit', (run.stderr || `worker exited ${run.status}`).slice(0, 500));
  }
  if (!answer || answer.compatible !== true || !answer.evidence) {
    return _boundedReason(answer && answer.reasonCode ? answer.reasonCode : 'probe_failed', answer && answer.reason ? answer.reason : 'the compatibility worker did not return a pass');
  }
  // Re-read the executable after the worker. Replacing it during the probe
  // invalidates the result instead of publishing a receipt for old bytes.
  let after;
  try { after = executableBinding(input.engineId, input.enginePath, input.reportedVersion, input.probeSchemaVersion); } catch (err) {
    return _boundedReason('receipt_identity_changed', err.message);
  }
  if (_key(after) !== _key(binding)) return _boundedReason('receipt_identity_changed', 'the executable content or canonical path changed while it was being probed');
  try {
    return { compatible: true, receipt: _atomicReceipt(binding, answer.evidence), cached: false };
  } catch (err) {
    return _boundedReason('receipt_write_failed', err.message);
  }
}

function _serverVersion(init) {
  const match = /^[^/]+\/(\d+\.\d+\.\d+)/.exec(String(init && init.userAgent ? init.userAgent : ''));
  return match ? match[1] : null;
}

function _resolvedSocket(requested) {
  try {
    const st = fs.lstatSync(requested);
    if (!st.isSymbolicLink()) return st.isSocket() ? requested : null;
    const target = fs.readlinkSync(requested);
    const resolved = path.isAbsolute(target) ? target : path.join(path.dirname(requested), target);
    return fs.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function _alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function _waitFor(predicate, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

async function _cleanup(child, conn, scratch) {
  try { if (conn) conn.close(); } catch { /* continue to process cleanup */ }
  if (child && child.pid && _alive(child.pid)) {
    try { process.kill(child.pid, 'SIGTERM'); } catch { /* it may have exited */ }
    if (!(await _waitFor(() => !_alive(child.pid), 2000))) {
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* it may have exited */ }
      await _waitFor(() => !_alive(child.pid), 2000);
    }
  }
  if (child && child.pid && _alive(child.pid)) return { ok: false, reason: 'the probe app-server remained alive after SIGTERM and SIGKILL' };
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch (err) { return { ok: false, reason: `the probe scratch directory was not removed: ${err.message}` }; }
  if (fs.existsSync(scratch)) return { ok: false, reason: 'the probe scratch directory still exists after cleanup' };
  return { ok: true };
}

function _remaining(deadline) {
  return Math.max(1, deadline - Date.now());
}

async function _within(promise, deadline) {
  const timeoutMs = _remaining(deadline);
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`the compatibility worker exceeded its ${WORKER_TIMEOUT_MS}ms internal deadline`);
          err.code = 'TIMEOUT';
          reject(err);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function _worker(input) {
  const scratch = input.scratch;
  const deadline = Date.now() + Math.min(Number(input.workerTimeoutMs) || WORKER_TIMEOUT_MS, WORKER_TIMEOUT_MS);
  if (typeof scratch !== 'string' || !path.isAbsolute(scratch) || !fs.statSync(scratch).isDirectory()) {
    return _boundedReason('probe_scratch_invalid', 'the parent-owned probe scratch directory was missing or invalid');
  }
  fs.chmodSync(scratch, 0o700);
  const codexHome = path.join(scratch, 'codex-home');
  const home = path.join(scratch, 'home');
  const cwd = path.join(scratch, 'cwd');
  for (const dir of [codexHome, home, cwd]) { fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700); }
  const requestedSocket = path.join(scratch, 'app.sock');
  if (fs.existsSync(requestedSocket)) return _boundedReason('probe_socket_reuse', 'the fresh probe socket path already existed');
  const env = {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CODEX_HOME: codexHome, TMPDIR: scratch,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
    LC_ALL: 'C', NO_COLOR: '1'
  };
  let stdout = '';
  let stderr = '';
  let overflow = false;
  let child = null;
  let conn = null;
  let result = null;
  let cleanup = null;
  let signalCleanup = false;
  const onSignal = () => {
    if (signalCleanup) return;
    signalCleanup = true;
    _cleanup(child, conn, scratch).finally(() => process.exit(2));
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  try {
    // Inherit the worker's already-known group. A detached app-server would
    // recreate the spawn-to-record ownership gap this group removes.
    child = _seams.spawn(input.enginePath, ['app-server', '--listen', `unix://${requestedSocket}`], {
      cwd, env, detached: false, stdio: ['ignore', 'pipe', 'pipe']
    });
    const collect = (which) => (chunk) => {
      const text = chunk.toString('utf8');
      if (which === 'stdout') stdout = (stdout + text).slice(0, OUTPUT_LIMIT + 1);
      else stderr = (stderr + text).slice(0, OUTPUT_LIMIT + 1);
      if (stdout.length > OUTPUT_LIMIT || stderr.length > OUTPUT_LIMIT) overflow = true;
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    const opened = await _within(_waitFor(() => Boolean(_resolvedSocket(requestedSocket)) || child.exitCode !== null || overflow, Math.min(5000, _remaining(deadline))), deadline);
    if (!opened || !_resolvedSocket(requestedSocket)) result = _boundedReason('probe_socket_timeout', 'the isolated app-server did not open its fresh socket within 5000ms');
    else if (child.exitCode !== null) result = _boundedReason('probe_unexpected_daemon_sharing', 'the probed app-server process exited before the fresh socket was used');
    else if (overflow) result = _boundedReason('probe_output_limit', `probe stdout or stderr exceeded ${OUTPUT_LIMIT} bytes`);
    else {
      const { AppServerConnection } = require('./startup-control-codex');
      conn = new AppServerConnection(_resolvedSocket(requestedSocket));
      const initialize = await _within(conn.open(), deadline);
      const serverVersion = _serverVersion(initialize);
      if (serverVersion !== input.binding.reportedVersion) {
        result = _boundedReason('probe_version_mismatch', `initialize reported ${serverVersion || 'no version'}, expected ${input.binding.reportedVersion}`);
      } else {
        const config = await _within(conn.call('config/read', { cwd }, Math.min(CALL_TIMEOUT_MS, _remaining(deadline))), deadline);
        const projects = config && config.config && config.config.projects;
        if (!config || typeof config !== 'object' || !config.config || typeof config.config !== 'object'
            || !Object.prototype.hasOwnProperty.call(config.config, 'projects')
            || !(projects === null || (typeof projects === 'object' && !Array.isArray(projects)))) {
          result = _boundedReason('probe_config_schema_unknown', 'config/read did not return config.projects as null or an object');
        } else if (child.exitCode !== null || !_alive(child.pid)) {
          result = _boundedReason('probe_unexpected_daemon_sharing', 'the exact app-server process did not remain alive through initialize and config/read');
        } else {
          let modelDiscovery;
          try {
            const models = await _within(conn.call('model/list', {}, Math.min(CALL_TIMEOUT_MS, 3000, _remaining(deadline))), deadline);
            modelDiscovery = { available: true, shape: models && typeof models === 'object' ? Object.keys(models).sort().slice(0, 20) : [] };
          } catch (err) {
            modelDiscovery = { available: false, reason: String(err.message || err).slice(0, 300) };
          }
          result = {
            compatible: true,
            evidence: {
              initialize: { serverVersion, userAgentPresent: typeof initialize.userAgent === 'string' },
              configRead: { projectsShape: projects === null ? 'null' : 'object' },
              modelDiscovery,
              isolation: { credentialEnvironmentInherited: false, cwdInsideScratch: true, socketWasFresh: true }
            }
          };
        }
      }
    }
  } catch (err) {
    result = _boundedReason(err && err.code === 'TIMEOUT' ? 'probe_protocol_timeout' : 'probe_protocol_failed', err.message);
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    cleanup = await _cleanup(child, conn, scratch);
  }
  if (!cleanup.ok) return _boundedReason('probe_cleanup_incomplete', cleanup.reason);
  if (overflow) return _boundedReason('probe_output_limit', `probe stdout or stderr exceeded ${OUTPUT_LIMIT} bytes`);
  return result || _boundedReason('probe_failed', stderr || stdout || 'the probe returned no verdict');
}

async function _mainWorker(encoded) {
  let input;
  try { input = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); } catch { input = null; }
  if (!input || !input.binding || typeof input.enginePath !== 'string') {
    process.stdout.write(JSON.stringify(_boundedReason('probe_input_invalid', 'worker input was malformed')));
    process.exitCode = 2;
    return;
  }
  const answer = await _worker(input);
  process.stdout.write(JSON.stringify(answer));
  if (!answer.compatible) process.exitCode = 2;
}

if (require.main === module && process.argv[2] === '--worker') {
  _mainWorker(process.argv[3]).catch((err) => {
    process.stdout.write(JSON.stringify(_boundedReason('probe_worker_failed', err.message)));
    process.exitCode = 2;
  });
}

module.exports = {
  PROBE_SCHEMA_VERSION,
  RECEIPT_KIND,
  ensureCompatibility,
  ensureCompatibilityAwaiting,
  stopChecks,
  compatibilityStatus,
  executableBinding,
  _soundReceipt,
  _seams
};
