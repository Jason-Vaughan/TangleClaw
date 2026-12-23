'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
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

  it('leaves no process group or scratch directory when the parent hard timeout kills a hung worker', () => {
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

    const timedOut = probe.ensureCompatibility(input());

    assert.equal(timedOut.compatible, false);
    assert.equal(timedOut.reasonCode, 'probe_timeout');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(_waitForProcessDeathSync(childPid), true);
    const after = fs.readdirSync(dir).filter((name) => name.startsWith('tc-codex-probe-') && !before.has(name));
    assert.deepEqual(after, []);
  });

  it('leaves no process group or scratch directory when the app-server kills its worker immediately after spawn', () => {
    const pidFile = path.join(dir, 'crash-window-child.pid');
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.kill(process.ppid, 'SIGKILL');
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    probe._seams.spawnSync = realSeams.spawnSync;
    const before = new Set(fs.readdirSync(dir).filter((name) => name.startsWith('tc-codex-probe-')));

    const crashed = probe.ensureCompatibility(input());

    assert.equal(crashed.compatible, false);
    assert.equal(crashed.reasonCode, 'probe_nonzero_exit');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(_waitForProcessDeathSync(childPid), true);
    const after = fs.readdirSync(dir).filter((name) => name.startsWith('tc-codex-probe-') && !before.has(name));
    assert.deepEqual(after, []);
  });
});
