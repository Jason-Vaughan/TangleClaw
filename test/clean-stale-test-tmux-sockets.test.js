'use strict';

/*
 * `scripts/clean-stale-test-tmux-sockets.sh` (#3443): a shell script, not a
 * JS module, so this is a real end-to-end run against real fixtures rather
 * than a faked seam -- the thing worth proving is that the ACTUAL script,
 * invoked the way a cron job or a developer would, removes a genuinely dead
 * socket, leaves a genuinely live one alone, and never touches a
 * non-isolated name, even inside its own scratch directory.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, spawn } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'clean-stale-test-tmux-sockets.sh');

function runScript(args) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8' });
}

/**
 * Start a real unix-domain listener at `sockPath`, then SIGKILL the owning
 * process before it can run its own close/unlink handler -- the one
 * reliable way to leave a real, orphaned socket FILE with nothing behind
 * it (a graceful `server.close()` unlinks the path itself, which is the
 * opposite of what a crashed test leaves behind).
 * @returns {Promise<void>} Resolves once the file exists and the process is dead.
 */
function spawnOrphanedSocket(sockPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', `
      const net = require('net');
      const server = net.createServer();
      server.listen(process.argv[1], () => { process.stdout.write('ready\\n'); });
    `, sockPath], { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => reject(new Error('orphan fixture did not report ready')), 5000);
    child.stdout.once('data', () => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      child.once('exit', () => resolve());
    });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

/**
 * Start a real, still-live unix-domain listener and keep a handle the test
 * can kill afterward. It does not speak the tmux wire protocol -- which is
 * exactly what exercises the script's own probe timeout/fail-closed path,
 * the same way a wedged peer would.
 * @returns {Promise<import('node:child_process').ChildProcess>}
 */
function spawnLiveSocket(sockPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', `
      const net = require('net');
      const server = net.createServer();
      server.listen(process.argv[1], () => { process.stdout.write('ready\\n'); });
    `, sockPath], { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => reject(new Error('live fixture did not report ready')), 5000);
    child.stdout.once('data', () => { clearTimeout(timer); resolve(child); });
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

describe('scripts/clean-stale-test-tmux-sockets.sh', () => {
  it('reports usage and exits 2 on an unknown argument', () => {
    const result = runScript(['--bogus']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
  });

  it('dry run lists a genuinely orphaned __tc_test_ socket without removing it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-'));
    const sockPath = path.join(dir, '__tc_test_dryrun_sock');
    await spawnOrphanedSocket(sockPath);
    try {
      assert.equal(fs.existsSync(sockPath), true, 'fixture setup: socket file must exist before the script runs');
      const result = runScript(['--dir', dir]);
      assert.equal(result.status, 0);
      assert.match(result.stdout, /would remove stale test socket:.*__tc_test_dryrun_sock/);
      assert.equal(fs.existsSync(sockPath), true, 'dry run must never remove anything');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--apply removes a genuinely orphaned tc-test-panes- socket', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-'));
    const sockPath = path.join(dir, 'tc-test-panes-123456');
    await spawnOrphanedSocket(sockPath);
    try {
      const result = runScript(['--dir', dir, '--apply']);
      assert.equal(result.status, 0);
      assert.match(result.stdout, /removed stale test socket:.*tc-test-panes-123456/);
      assert.equal(fs.existsSync(sockPath), false, '--apply must remove the confirmed-dead socket');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never touches a socket whose basename is not on the isolated allowlist, even when stale', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-'));
    const sockPath = path.join(dir, 'default');
    await spawnOrphanedSocket(sockPath);
    try {
      const result = runScript(['--dir', dir, '--apply']);
      assert.equal(result.status, 0);
      assert.doesNotMatch(result.stdout, /default/);
      assert.equal(fs.existsSync(sockPath), true, 'a non-isolated name must survive even --apply');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a live __tc_test_ socket alone and reports it inconclusive rather than hanging or removing it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-'));
    const sockPath = path.join(dir, '__tc_test_live_sock');
    const child = await spawnLiveSocket(sockPath);
    try {
      const start = Date.now();
      const result = runScript(['--dir', dir, '--apply']);
      const elapsedMs = Date.now() - start;
      assert.equal(result.status, 0);
      assert.match(result.stdout, /inconclusive/);
      assert.ok(elapsedMs < 10000, `probe must be bounded, took ${elapsedMs}ms`);
      assert.equal(fs.existsSync(sockPath), true, 'a live (even if protocol-silent) socket must never be removed');
    } finally {
      child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is a no-op when the socket directory does not exist', () => {
    const result = runScript(['--dir', '/tmp/does-not-exist-tmux-dir-xyz']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /0 matching socket/);
  });
});
