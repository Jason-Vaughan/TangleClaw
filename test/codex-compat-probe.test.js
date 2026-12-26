'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const probe = require('../lib/codex-compat-probe');
const upgradeDrain = require('../scripts/codex-upgrade-drain');

/**
 * ensureCompatibility()'s own internal cleanup already blocks (up to ~4s) until
 * a `kill(-pgid, 0)` existence check on the probe worker's process group comes
 * back empty before it returns. Under real concurrent pool load, a `kill(pid, 0)`
 * on the one specific descendant pid we recorded can very briefly still answer
 * "alive" for a few milliseconds after that group-level check already read
 * empty (a reaping-order artifact between the two distinct kernel queries, not
 * an indication the production cleanup failed) — polled out here with a short,
 * bounded ceiling well under 1s, never by touching the production timeouts.
 */
function _waitForProcessDeathSync(pid, { maxWaitMs = 1000, pollMs = 50 } = {}) {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    try { process.kill(pid, 0); } catch { return true; }
    if (Date.now() >= deadline) return false;
    const start = Date.now();
    while (Date.now() - start < pollMs) { /* busy-wait poll */ }
  }
}

describe('Codex upgrade drain preflight (#3762)', () => {
  const sample = [
    '  101     1  01:23:45 /usr/local/bin/codex app-server --listen stdio',
    '  202   101     02:10 node /usr/local/lib/node_modules/@openai/codex/bin/codex.js app-server',
    '  303     1     00:04 node scripts/codex-upgrade-drain.js --json',
    '  505     1     00:03 /usr/local/bin/codex app-server --note codex-upgrade-drain.js',
    '  404     1     10:00 /usr/bin/other-service'
  ].join('\n');

  it('blocks while a Codex CLI or app-server remains and never sends a signal', () => {
    const report = upgradeDrain.buildReport(upgradeDrain.parseProcessList(sample), 303);
    assert.equal(report.safeToUpgrade, false);
    assert.equal(report.blockerCount, 3);
    assert.deepEqual(report.blockers.map((row) => row.pid), [101, 202, 505]);
    assert.equal(report.signalsSent, 0);
    assert.match(report.next, /Do not force-kill an active turn/);
  });

  it('reports the process-free boundary as safe', () => {
    const report = upgradeDrain.buildReport(upgradeDrain.parseProcessList(' 404 1 10:00 /usr/bin/other-service'));
    assert.equal(report.safeToUpgrade, true);
    assert.equal(report.blockerCount, 0);
    assert.equal(report.signalsSent, 0);
  });

  it('returns a blocking exit code and machine-readable evidence', () => {
    const lines = [];
    const status = upgradeDrain.main(['--json'], { log: (line) => lines.push(line), error: (line) => lines.push(line) }, () => ({ status: 0, stdout: sample, stderr: '' }));
    assert.equal(status, 2);
    assert.equal(JSON.parse(lines[0]).signalsSent, 0);
  });

  it('excludes only the checker identity, not a real Codex command that mentions its script', () => {
    const rows = upgradeDrain.parseProcessList(sample);
    assert.equal(upgradeDrain.isCheckerProcess(rows.find((row) => row.pid === 303), 303), true);
    assert.equal(upgradeDrain.isCodexProcess(rows.find((row) => row.pid === 303), 303), false);
    assert.equal(upgradeDrain.isCodexProcess(rows.find((row) => row.pid === 505), 303), true);
  });
});

describe('digest-bound Codex compatibility receipts', () => {
  let dir;
  let executable;
  let realSeams;
  let calls;
  let originalTmpdir;

  beforeEach(() => {
    originalTmpdir = process.env.TMPDIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-codex-compat-'));
    // lib/codex-compat-probe.js's _probeScratch() derives its scratch root from
    // a bare os.tmpdir() call, which reads TMPDIR dynamically on every call.
    // Redirecting it to this test's own unique directory confines every
    // tc-codex-probe-* scratch dir this test creates to an isolated subtree,
    // so a concurrent test-runner pool job's own scratch dirs in the shared
    // system tmp can never be mistaken for a leak this test left behind.
    process.env.TMPDIR = dir;
    executable = path.join(dir, 'codex');
    fs.writeFileSync(executable, 'first executable bytes', { mode: 0o700 });
    realSeams = { ...probe._seams };
    calls = 0;
    probe._seams.baseDir = () => dir;
    probe._seams.spawnSync = () => {
      calls += 1;
      return {
        status: 0,
        stdout: JSON.stringify({
          compatible: true,
          evidence: { initialize: { serverVersion: '0.178.0' }, configRead: { projectsShape: 'null' } }
        }),
        stderr: ''
      };
    };
  });

  afterEach(() => {
    Object.assign(probe._seams, realSeams);
    if (originalTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTmpdir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const input = () => ({
    engineId: 'codex', enginePath: executable, reportedVersion: '0.178.0', probeSchemaVersion: 1
  });

  it('publishes a private receipt bound to path, bytes, version, engine, and schema, then reuses only that exact receipt', () => {
    const first = probe.ensureCompatibility(input());
    assert.equal(first.compatible, true);
    assert.equal(first.cached, false);
    assert.equal(calls, 1);
    assert.equal(first.receipt.kind, 'digest-bound compatibility receipt');
    assert.equal(first.receipt.canonicalExecutablePath, fs.realpathSync(executable));
    assert.equal(first.receipt.reportedVersion, '0.178.0');
    assert.equal(first.receipt.probeSchemaVersion, 1);
    const receiptDir = path.join(dir, 'codex-compatibility', 'receipts');
    const receiptPath = path.join(receiptDir, fs.readdirSync(receiptDir)[0]);
    assert.equal(fs.statSync(receiptDir).mode & 0o077, 0);
    assert.equal(fs.statSync(receiptPath).mode & 0o077, 0);

    const cached = probe.ensureCompatibility(input());
    assert.equal(cached.compatible, true);
    assert.equal(cached.cached, true);
    assert.equal(calls, 1);
  });

  it('invalidates on executable content or probe-schema drift', () => {
    assert.equal(probe.ensureCompatibility(input()).compatible, true);
    fs.writeFileSync(executable, 'different executable bytes', { mode: 0o700 });
    assert.equal(probe.compatibilityStatus(input()).reasonCode, 'compatibility_receipt_missing');
    assert.equal(probe.ensureCompatibility(input()).compatible, true);
    assert.equal(calls, 2);
    assert.equal(probe.compatibilityStatus({ ...input(), probeSchemaVersion: 2 }).reasonCode, 'compatibility_receipt_missing');
  });

  /** Both ways to ask, for what must not depend on the way. */
  const ways = [['on the thread', (asked) => probe.ensureCompatibility(asked)], ['without holding it', (asked) => probe.ensureCompatibilityAwaiting(asked)]];

  /**
   * A worker that is started without holding the thread, and ends when it is told to.
   * @returns {{started: object[], end: (stdout?: string, status?: number) => void}}
   */
  function standInWorker() {
    const started = [];
    for (const name of ['spawnSync', 'sleep']) probe._seams[name] = () => { throw new Error(`${name} held the thread`); };
    probe._seams.spawn = () => {
      const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} });
      const child = Object.assign(new EventEmitter(), { pid: null, stdout: stream(), stderr: stream() });
      started.push(child);
      return child;
    };
    const pass = JSON.stringify({ compatible: true, evidence: { initialize: { serverVersion: '0.178.0' } } });
    return {
      started,
      end: (stdout = pass, status = 0) => { started.at(-1).stdout.emit('data', stdout); started.at(-1).emit('close', status); }
    };
  }

  const locks = () => fs.readdirSync(path.join(dir, 'codex-compatibility', 'locks'));

  describe('asked without holding the thread (#4150)', () => {
    it('lets the thread go, and everyone who waits for the same executable gets the one answer', async () => {
      const worker = standInWorker();
      const [first, second] = [probe.ensureCompatibilityAwaiting(input()), probe.ensureCompatibilityAwaiting(input())];
      assert.ok(first instanceof Promise && second instanceof Promise);
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.equal(locks().length, 1);
      worker.end();
      assert.equal((await first).cached, false);
      assert.deepEqual(await second, await first);
      assert.equal(worker.started.length, 1);
      assert.deepEqual(locks(), []);
      assert.equal(probe.ensureCompatibility(input()).cached, true, 'one who holds the thread reads the same receipt');
    });

    it('and one who holds the thread meanwhile is told so at once, not when a time is up', async () => {
      const worker = standInWorker();
      const running = probe.ensureCompatibilityAwaiting(input());
      const met = probe.ensureCompatibility(input());
      assert.deepEqual([met.compatible, met.busy, met.reasonCode], [false, true, 'probe_running']);
      assert.equal(locks().length, 1, 'the check keeps its lock');
      worker.end();
      assert.equal((await running).compatible, true);
    });

    it('a check that fails says so to everyone and can be made again', async () => {
      const worker = standInWorker();
      const both = [probe.ensureCompatibilityAwaiting(input()), probe.ensureCompatibilityAwaiting(input())];
      worker.end('not json');
      for (const answer of await Promise.all(both)) assert.equal(answer.reasonCode, 'probe_malformed_output');
      const again = probe.ensureCompatibilityAwaiting(input());
      worker.end();
      assert.equal((await again).compatible, true);
      assert.equal(worker.started.length, 2);
    });

    it('waits for the check of another process, and takes its receipt', async () => {
      const worker = standInWorker();
      const checked = probe.ensureCompatibilityAwaiting(input());
      const lock = path.join(dir, 'codex-compatibility', 'locks', locks()[0]);
      worker.end();
      const { receipt } = await checked;
      const file = path.join(dir, 'codex-compatibility', 'receipts', fs.readdirSync(path.join(dir, 'codex-compatibility', 'receipts'))[0]);
      fs.renameSync(file, `${file}.later`);
      fs.mkdirSync(lock);
      let looks = 0;
      probe._seams.sleepLater = async () => { looks += 1; if (looks === 3) fs.renameSync(`${file}.later`, file); };
      const landed = await probe.ensureCompatibilityAwaiting(input());
      assert.deepEqual([landed.receipt, landed.waitedForSingleFlight, looks], [receipt, true, 3]);
      fs.rmSync(file);
      let now = 0;
      probe._seams.now = () => now;
      probe._seams.sleepLater = async (ms) => { now += ms; };
      assert.equal((await probe.ensureCompatibilityAwaiting(input())).reasonCode, 'probe_lock_timeout');
      assert.equal(fs.existsSync(lock), true, 'the lock of another is left alone');
    });

    it('a worker that writes too much or cannot be started is a refusal', async () => {
      const worker = standInWorker();
      const flooded = probe.ensureCompatibilityAwaiting(input());
      worker.end('x'.repeat(40 * 1024));
      const answer = await flooded;
      assert.equal(answer.reasonCode, 'probe_spawn_failed');
      assert.match(answer.reason, /wrote more than/);
      const failed = probe.ensureCompatibilityAwaiting(input());
      worker.started.at(-1).emit('error', new Error('no more processes'));
      assert.match((await failed).reason, /no more processes/);
      probe._seams.spawn = () => { throw new Error('refused by the system'); };
      assert.match((await probe.ensureCompatibilityAwaiting(input())).reason, /refused by the system/);
      assert.deepEqual(locks(), []);
    });

    it('the shutdown ends a real check with its processes, and the next one can run', async () => {
      const pidFile = path.join(dir, 'stopped-child.pid');
      fs.writeFileSync(executable, `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
      const checked = probe.ensureCompatibilityAwaiting(input());
      const deadline = Date.now() + 10_000;
      while (!(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')) && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 10); });
      const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.equal(probe.stopChecks(), 1);
      assert.deepEqual(locks(), [], 'at once: nobody is left to give it back later');
      assert.equal((await checked).reasonCode, 'probe_nonzero_exit', 'it was told to end; by itself it would have named the socket it waited for');
      assert.equal(_waitForProcessDeathSync(childPid), true);
      assert.equal(probe.stopChecks(), 0);
      const worker = standInWorker();
      const again = probe.ensureCompatibilityAwaiting(input());
      worker.end();
      assert.equal((await again).compatible, true);
    });
  });

  it('does not publish a receipt for a bounded worker refusal or malformed output', () => {
    probe._seams.spawnSync = () => ({
      status: 2,
      stdout: JSON.stringify({ compatible: false, reasonCode: 'probe_config_schema_unknown', reason: 'unknown projects shape' }),
      stderr: ''
    });
    const refused = probe.ensureCompatibility(input());
    assert.equal(refused.compatible, false);
    assert.equal(refused.reasonCode, 'probe_config_schema_unknown');
    assert.equal(probe.compatibilityStatus(input()).compatible, false);

    probe._seams.spawnSync = () => ({ status: 0, stdout: 'not json', stderr: '' });
    assert.equal(probe.ensureCompatibility(input()).reasonCode, 'probe_malformed_output');
  });

  it('rejects a receipt whose permissions or identity were changed', () => {
    const made = probe.ensureCompatibility(input());
    const receiptDir = path.join(dir, 'codex-compatibility', 'receipts');
    const receiptPath = path.join(receiptDir, fs.readdirSync(receiptDir)[0]);
    fs.chmodSync(receiptPath, 0o644);
    assert.equal(probe.compatibilityStatus(input()).compatible, false);
    fs.chmodSync(receiptPath, 0o600);
    const changed = { ...made.receipt, reportedVersion: '0.178.1' };
    fs.writeFileSync(receiptPath, JSON.stringify(changed));
    fs.chmodSync(receiptPath, 0o600);
    assert.equal(probe.compatibilityStatus(input()).compatible, false);
  });

  for (const [way, ensure] of ways) it(`leaves no process group or scratch directory when the parent hard timeout kills a hung worker, asked ${way}`, async () => {
    const pidFile = path.join(dir, 'hung-child.pid');
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    probe._seams.spawnSync = realSeams.spawnSync;
    // Test-only speed constant, not a production SLA (the real default is
    // PROBE_TIMEOUT_MS = 25_000ms): bounds how long this test waits for the
    // hung worker to be declared timed out. 1000ms was tight enough that a
    // concurrent test-runner pool job's own CPU contention could delay this
    // test's own hung-child script past it before it even wrote its pidfile —
    // not a production defect, just real process-startup latency under load.
    // 2500ms gives real headroom while staying far short of the production
    // default, verified clean across 8-way concurrent repeats (#3825).
    probe._seams.probeTimeoutMs = () => 2500;
    const before = new Set(fs.readdirSync(dir).filter((name) => name.startsWith('tc-codex-probe-')));

    const timedOut = await ensure(input());

    assert.equal(timedOut.compatible, false);
    assert.equal(timedOut.reasonCode, 'probe_timeout');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(_waitForProcessDeathSync(childPid), true);
    const after = fs.readdirSync(dir).filter((name) => name.startsWith('tc-codex-probe-') && !before.has(name));
    assert.deepEqual(after, []);
  });

  for (const [way, ensure] of ways) it(`leaves no process group or scratch directory when the app-server kills its worker immediately after spawn, asked ${way}`, async () => {
    const pidFile = path.join(dir, 'crash-window-child.pid');
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.kill(process.ppid, 'SIGKILL');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    probe._seams.spawnSync = realSeams.spawnSync;
    const before = new Set(fs.readdirSync(dir).filter((name) => name.startsWith('tc-codex-probe-')));

    const crashed = await ensure(input());

    assert.equal(crashed.compatible, false);
    assert.equal(crashed.reasonCode, 'probe_nonzero_exit');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(_waitForProcessDeathSync(childPid), true);
    const after = fs.readdirSync(dir).filter((name) => name.startsWith('tc-codex-probe-') && !before.has(name));
    assert.deepEqual(after, []);
  });
});
