'use strict';

// Tests for lib/server-info.js (#199 — stale-server detection).
// Covers: capture/snapshot semantics, no-git fallback, dirty-vs-clean
// transitions, commit-ahead counting, defensive shapes.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const serverInfo = require('../lib/server-info');

/**
 * Let one function answer for `git`: at boot, where the module waits for it,
 * and later, where it does not.
 * @param {function(string): string} answer - Gets the command line; returns what `git` prints, or throws.
 */
function stubGit(answer) {
  serverInfo._internal.execSync = answer;
  serverInfo._internal.execFile = (file, args, _options, done) => {
    let failure = null;
    let printed = '';
    try {
      printed = answer([file, ...args.filter((arg) => arg !== '--no-optional-locks')].join(' '));
    } catch (err) {
      failure = err;
    }
    setImmediate(() => done(failure, printed));
  };
}

/**
 * The state as both routes read it: ask `git`, then build the snapshot.
 * @returns {Promise<object>}
 */
async function infoNow() {
  return serverInfo.getServerInfo({ disk: await serverInfo.readDiskCommit() });
}

describe('lib/server-info (#199 stale-server detection)', () => {
  let origInternal;

  beforeEach(() => {
    origInternal = { ...serverInfo._internal };
    serverInfo.__unsafeResetForTest();
  });

  function restoreInternal() {
    Object.assign(serverInfo._internal, origInternal);
  }

  describe('captureStartup', () => {
    it('captures startup SHA and timestamp on first call', () => {
      serverInfo._internal.execSync = () => 'abc123\n';
      try {
        const result = serverInfo.captureStartup();
        assert.equal(result.startupSha, 'abc123');
        assert.match(result.startedAt, /^\d{4}-\d{2}-\d{2}T/, 'ISO timestamp');
      } finally {
        restoreInternal();
      }
    });

    it('is idempotent — subsequent calls return the same captured state', () => {
      let callCount = 0;
      serverInfo._internal.execSync = () => {
        callCount++;
        return `sha-${callCount}\n`;
      };
      try {
        const first = serverInfo.captureStartup();
        const second = serverInfo.captureStartup();
        assert.equal(first.startupSha, 'sha-1');
        assert.equal(second.startupSha, 'sha-1', 'second call must not re-detect');
        assert.equal(second.startedAt, first.startedAt);
      } finally {
        restoreInternal();
      }
    });

    it('handles git unavailable — startupSha is null but startedAt is still set', () => {
      serverInfo._internal.execSync = () => { throw new Error('git not found'); };
      try {
        const result = serverInfo.captureStartup();
        assert.equal(result.startupSha, null);
        assert.match(result.startedAt, /^\d{4}-\d{2}-\d{2}T/,
          'timestamp still captures even when git fails — uptime stays meaningful');
      } finally {
        restoreInternal();
      }
    });

    it('treats empty git output as null SHA (defensive)', () => {
      serverInfo._internal.execSync = () => '   \n';
      try {
        const result = serverInfo.captureStartup();
        assert.equal(result.startupSha, null);
      } finally {
        restoreInternal();
      }
    });
  });

  describe('getServerInfo — clean (in-sync) state', () => {
    it('isStale=false when startup SHA matches current disk SHA', async () => {
      stubGit(() => 'same-sha\n');
      try {
        serverInfo.captureStartup();
        const info = await infoNow();
        assert.equal(info.startupSha, 'same-sha');
        assert.equal(info.currentDiskSha, 'same-sha');
        assert.equal(info.isStale, false);
        assert.equal(info.commitsAhead, 0);
      } finally {
        restoreInternal();
      }
    });

    it('isStale=false when both SHAs are null (no-git fallback)', async () => {
      stubGit(() => { throw new Error('not a git repo'); });
      try {
        serverInfo.captureStartup();
        const info = await infoNow();
        assert.equal(info.startupSha, null);
        assert.equal(info.currentDiskSha, null);
        assert.equal(info.isStale, false,
          'no-git installs must never surface a stale banner — opt-in via git presence');
        assert.equal(info.commitsAhead, 0);
      } finally {
        restoreInternal();
      }
    });

    it('uptimeSeconds is a non-negative integer when captureStartup was called', () => {
      serverInfo._internal.execSync = () => 'abc\n';
      try {
        serverInfo.captureStartup();
        const info = serverInfo.getServerInfo();
        assert.equal(typeof info.uptimeSeconds, 'number');
        assert.ok(info.uptimeSeconds >= 0, 'uptime cannot be negative');
        assert.ok(Number.isInteger(info.uptimeSeconds), 'uptime is whole seconds');
      } finally {
        restoreInternal();
      }
    });
  });

  describe('getServerInfo — stale state (disk advanced)', () => {
    it('isStale=true when current disk SHA differs from startup', async () => {
      let call = 0;
      stubGit((cmd) => {
        call++;
        if (cmd.includes('rev-list')) return '3\n';
        // First call → startup, second → current disk
        return call <= 1 ? 'startup-sha\n' : 'disk-sha\n';
      });
      try {
        serverInfo.captureStartup();
        // Reset call counter for the snapshot reads
        const info = await infoNow();
        assert.equal(info.startupSha, 'startup-sha');
        assert.notEqual(info.currentDiskSha, 'startup-sha');
        assert.equal(info.isStale, true);
        assert.ok(info.commitsAhead > 0, 'commitsAhead should reflect rev-list count');
      } finally {
        restoreInternal();
      }
    });

    it('commitsAhead reflects the rev-list count', async () => {
      let phase = 'startup';
      stubGit((cmd) => {
        if (phase === 'startup') {
          phase = 'after-startup';
          return 'old\n';
        }
        if (cmd.startsWith('git rev-parse')) return 'new\n';
        if (cmd.includes('rev-list')) return '7\n';
        return '';
      });
      try {
        serverInfo.captureStartup();
        const info = await infoNow();
        assert.equal(info.commitsAhead, 7);
      } finally {
        restoreInternal();
      }
    });

    it('commitsAhead falls back to 0 when rev-list fails (defensive)', async () => {
      let phase = 'startup';
      stubGit((cmd) => {
        if (phase === 'startup') {
          phase = 'after-startup';
          return 'old\n';
        }
        if (cmd.startsWith('git rev-parse')) return 'new\n';
        if (cmd.includes('rev-list')) throw new Error('exec failed');
        return '';
      });
      try {
        serverInfo.captureStartup();
        const info = await infoNow();
        // Stale is still true (SHAs differ) but commit count degrades gracefully.
        assert.equal(info.isStale, true);
        assert.equal(info.commitsAhead, 0);
      } finally {
        restoreInternal();
      }
    });

    it('commitsAhead is 0 when rev-list output is non-numeric (defensive)', async () => {
      let phase = 'startup';
      stubGit((cmd) => {
        if (phase === 'startup') {
          phase = 'after-startup';
          return 'old\n';
        }
        if (cmd.startsWith('git rev-parse')) return 'new\n';
        if (cmd.includes('rev-list')) return 'garbage\n';
        return '';
      });
      try {
        serverInfo.captureStartup();
        const info = await infoNow();
        assert.equal(info.commitsAhead, 0);
      } finally {
        restoreInternal();
      }
    });
  });

  describe('getServerInfo — degraded states', () => {
    it('returns null fields when captureStartup was never called', async () => {
      // No captureStartup() — fresh after _resetForTest.
      stubGit(() => 'whatever\n');
      try {
        const info = await infoNow();
        assert.equal(info.startupSha, null);
        assert.equal(info.startedAt, null);
        assert.equal(info.uptimeSeconds, null);
        assert.equal(info.isStale, false, 'cannot be stale without a startup reference');
      } finally {
        restoreInternal();
      }
    });

    it('isStale=null (unknown) when startup was captured but current disk read fails (#1118)', async () => {
      let phase = 'startup';
      stubGit((cmd) => {
        if (phase === 'startup') {
          phase = 'after-startup';
          return 'startup-sha\n';
        }
        throw new Error('git removed mid-runtime');
      });
      try {
        serverInfo.captureStartup();
        const info = await infoNow();
        assert.equal(info.startupSha, 'startup-sha');
        assert.equal(info.currentDiskSha, null);
        assert.equal(info.isStale, null,
          'a failed probe is unknown, not a fact — neither stale nor confidently fresh');
        assert.match(String(info.staleUnknownReason), /current git SHA read failed/);
      } finally {
        restoreInternal();
      }
    });
  });

  describe('detached HEAD + mid-runtime degraded modes', () => {
    it('detached HEAD: SHA is still detectable and stale state surfaces correctly', async () => {
      // Detached HEAD returns a real SHA from `git rev-parse HEAD` — the
      // commit just isn't on a branch. The detection logic doesn't care.
      let phase = 'startup';
      stubGit((cmd) => {
        if (phase === 'startup') {
          phase = 'after-startup';
          return 'detached-startup-sha\n';
        }
        if (cmd.startsWith('git rev-parse')) return 'detached-disk-sha\n';
        if (cmd.includes('rev-list')) return '2\n';
        return '';
      });
      try {
        serverInfo.captureStartup();
        const info = await infoNow();
        assert.equal(info.startupSha, 'detached-startup-sha');
        assert.equal(info.currentDiskSha, 'detached-disk-sha');
        assert.equal(info.isStale, true);
      } finally {
        restoreInternal();
      }
    });

    it('exec timeout mid-runtime falls through the same catch as ENOENT — no crash', async () => {
      let phase = 'startup';
      stubGit((cmd) => {
        if (phase === 'startup') {
          phase = 'after-startup';
          return 'old-sha\n';
        }
        const err = new Error('timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      });
      try {
        serverInfo.captureStartup();
        // Should not throw — both currentDiskSha lookups (one for SHA, one
        // for rev-list) degrade to null/0.
        const info = await infoNow();
        assert.equal(info.startupSha, 'old-sha');
        assert.equal(info.currentDiskSha, null);
        assert.equal(info.isStale, null,
          'a timed-out probe is unknown, not a fact (#1118) — never reported as stale, never as fresh');
        assert.equal(info.commitsAhead, 0);
      } finally {
        restoreInternal();
      }
    });
  });

  describe('_countCommitsAhead — pure helper', () => {
    it('returns 0 when either SHA is null/empty', async () => {
      stubGit(() => '5\n');
      try {
        assert.equal(await serverInfo._countCommitsAhead(null, 'abc'), 0);
        assert.equal(await serverInfo._countCommitsAhead('abc', null), 0);
        assert.equal(await serverInfo._countCommitsAhead('', 'abc'), 0);
        assert.equal(await serverInfo._countCommitsAhead(null, null), 0);
      } finally {
        restoreInternal();
      }
    });

    it('returns 0 when SHAs match (no advancement)', async () => {
      // Doesn't even ask git — early-return short-circuits.
      let called = false;
      stubGit(() => { called = true; return '5\n'; });
      try {
        assert.equal(await serverInfo._countCommitsAhead('abc', 'abc'), 0);
        assert.equal(called, false, 'identical SHAs must not shell out');
      } finally {
        restoreInternal();
      }
    });

    it('returns 0 when git failed, whatever it had printed', async () => {
      serverInfo._internal.execFile = (_file, _args, _options, done) => done(new Error('killed'), '5\n');
      try {
        assert.equal(await serverInfo._countCommitsAhead('abc', 'def'), 0);
      } finally {
        restoreInternal();
      }
    });
  });

  describe('detectRestartMechanism (#235)', () => {
    it("returns 'launchctl' on macOS when the per-user plist exists AND launchd owns this process", () => {
      serverInfo._internal.platform = () => 'darwin';
      serverInfo._internal.existsSync = (p) => p === serverInfo.MACOS_PLIST_PATH;
      serverInfo._internal.env = () => ({ XPC_SERVICE_NAME: 'com.tangleclaw.server' });
      try {
        assert.equal(serverInfo.detectRestartMechanism(), 'launchctl');
      } finally {
        restoreInternal();
      }
    });

    it('returns null on macOS when the plist is absent (e.g. node started manually)', () => {
      serverInfo._internal.platform = () => 'darwin';
      serverInfo._internal.existsSync = () => false;
      serverInfo._internal.env = () => ({ XPC_SERVICE_NAME: 'com.tangleclaw.server' });
      try {
        assert.equal(serverInfo.detectRestartMechanism(), null);
      } finally {
        restoreInternal();
      }
    });

    it('returns null on macOS when the plist exists but this process was started by hand, not launchd (#1555)', () => {
      for (const xpc of [undefined, '0']) {
        serverInfo.__unsafeResetForTest();
        serverInfo._internal.platform = () => 'darwin';
        serverInfo._internal.existsSync = (p) => p === serverInfo.MACOS_PLIST_PATH;
        serverInfo._internal.env = () => (xpc === undefined ? {} : { XPC_SERVICE_NAME: xpc });
        try {
          assert.equal(serverInfo.detectRestartMechanism(), null, `XPC_SERVICE_NAME=${xpc}`);
        } finally {
          restoreInternal();
        }
      }
    });

    // Stub a Linux host whose `systemctl --user show` prints `props` (an
    // object, rendered as key=value lines) or fails (an Error). Records each
    // call so a test can pin what was run. `clock.now` drives the re-query
    // interval. `env` defaults to showing systemd membership (#1555) so every
    // existing SAFE-path test keeps exercising the MainPID/KillMode/reload
    // logic without also having to stub membership; pass `env: {}` (and stub
    // `readFileSync` if needed) to exercise the membership check itself.
    function stubSystemd(props, { pid = 4242, clock = { now: 1_000_000 }, env = { INVOCATION_ID: 'test-invocation' } } = {}) {
      const calls = [];
      serverInfo._internal.platform = () => 'linux';
      serverInfo._internal.pid = () => pid;
      serverInfo._internal.now = () => clock.now;
      serverInfo._internal.existsSync = () => { throw new Error('Linux detection must not stat files'); };
      serverInfo._internal.env = () => env;
      serverInfo._internal.execFileAsync = async (file, args, opts) => {
        calls.push({ file, args, opts });
        const current = typeof props === 'function' ? props() : props;
        if (current instanceof Error) throw current;
        return { stdout: Object.entries(current).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', stderr: '' };
      };
      return calls;
    }

    const SAFE = { LoadState: 'loaded', MainPID: '4242', KillMode: 'process', NeedDaemonReload: 'no' };

    // Let a query that a read started (the stub answers at once) land. Tests
    // wait this way rather than starting a query themselves, so they prove
    // the read is what asked systemd.
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    // Boot-time detection as server.js does it: start the query, let it land,
    // then read the cached answer.
    async function detectWith(props, opts) {
      serverInfo.__unsafeResetForTest();
      const calls = stubSystemd(props, opts);
      try {
        serverInfo.detectRestartMechanism();
        await settle();
        return { mechanism: serverInfo.detectRestartMechanism(), calls };
      } finally {
        restoreInternal();
      }
    }

    it("returns 'systemctl' when systemd reports the unit runs this process with KillMode=process and nothing to reload", async () => {
      assert.equal((await detectWith(SAFE)).mechanism, 'systemctl');
    });

    it('asks systemd for the loaded unit without a shell, with a timeout, once', async () => {
      const { calls } = await detectWith(SAFE);
      assert.equal(calls.length, 1, 'the boot query and the read that follows share one query');
      assert.equal(calls[0].file, 'systemctl');
      assert.deepEqual(calls[0].args, ['--user', 'show', 'tangleclaw.service',
        '-p', 'LoadState', '-p', 'MainPID', '-p', 'KillMode', '-p', 'NeedDaemonReload']);
      assert.ok(calls[0].opts.timeout > 0, 'a hung systemctl must not hold a query open forever');
    });

    it('never blocks: the first read returns null while systemd has not answered', () => {
      serverInfo.__unsafeResetForTest();
      let release;
      serverInfo._internal.platform = () => 'linux';
      serverInfo._internal.now = () => 1_000_000;
      serverInfo._internal.execFileAsync = () => new Promise((resolve) => { release = resolve; });
      try {
        assert.equal(serverInfo.detectRestartMechanism(), null);
        assert.equal(typeof release, 'function', 'the query was started');
      } finally {
        restoreInternal();
      }
    });

    it('returns null when the loaded KillMode would stop child processes — a restart would end every tmux session', async () => {
      for (const killMode of ['control-group', 'mixed', 'none', '']) {
        assert.equal((await detectWith({ ...SAFE, KillMode: killMode })).mechanism, null, `KillMode=${killMode}`);
      }
    });

    it('returns null when the unit changed on disk and systemd has not reloaded it', async () => {
      assert.equal((await detectWith({ ...SAFE, NeedDaemonReload: 'yes' })).mechanism, null);
    });

    it('returns null when the unit is not what runs this server', async () => {
      assert.equal((await detectWith({ ...SAFE, MainPID: '0' })).mechanism, null, 'unit stopped');
      assert.equal((await detectWith({ ...SAFE, MainPID: '9999' })).mechanism, null, 'unit runs a different process');
    });

    it('returns null when there is no such unit', async () => {
      assert.equal((await detectWith({ LoadState: 'not-found', MainPID: '0', KillMode: 'control-group', NeedDaemonReload: 'no' })).mechanism, null);
    });

    it('returns null when a property is missing from the output', async () => {
      const { NeedDaemonReload: _dropped, ...partial } = SAFE;
      assert.equal((await detectWith(partial)).mechanism, null);
    });

    it('returns null when systemctl is missing, fails, or times out', async () => {
      assert.equal((await detectWith(Object.assign(new Error('spawn systemctl ENOENT'), { code: 'ENOENT' }))).mechanism, null);
      assert.equal((await detectWith(Object.assign(new Error('Command failed'), { code: 1, stderr: 'Failed to connect to bus' }))).mechanism, null);
      assert.equal((await detectWith(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }))).mechanism, null);
    });

    it('a "no" is asked again after the re-query interval, so a fixed unit brings the button back', async () => {
      serverInfo.__unsafeResetForTest();
      let state = { ...SAFE, NeedDaemonReload: 'yes' };
      const clock = { now: 1_000_000 };
      const calls = stubSystemd(() => state, { clock });
      try {
        serverInfo.detectRestartMechanism();
        await settle();
        assert.equal(serverInfo.detectRestartMechanism(), null);

        state = SAFE; // the operator ran daemon-reload
        clock.now += serverInfo.SYSTEMD_REPROBE_MS - 1;
        assert.equal(serverInfo.detectRestartMechanism(), null);
        assert.equal(calls.length, 1, 'no re-query before the interval has passed');

        clock.now += 1;
        serverInfo.detectRestartMechanism();
        await settle();
        assert.equal(serverInfo.detectRestartMechanism(), 'systemctl');
      } finally {
        restoreInternal();
      }
    });

    describe('the restart-button-disabled log (#1563)', () => {
      /**
       * Query systemd once per state in order, recording what is logged.
       * @param {Array<object>} states - The `systemctl show` output for each query
       * @returns {Promise<Array<{msg: string, data: object}>>} The info lines logged
       */
      async function logsFor(states) {
        serverInfo.__unsafeResetForTest();
        let current;
        stubSystemd(() => current);
        const logged = [];
        serverInfo._internal.log = { info: (msg, data) => logged.push({ msg, data }) };
        try {
          for (const state of states) {
            current = state;
            await serverInfo.refreshSystemdMechanism();
          }
          return logged;
        } finally {
          restoreInternal();
        }
      }
      const RELOAD = { ...SAFE, NeedDaemonReload: 'yes' };
      const STOPPED = { ...SAFE, MainPID: '0' };
      const MISSING = { LoadState: 'not-found', MainPID: '0', KillMode: 'control-group', NeedDaemonReload: 'no' };

      it('logs a disqualifying reason once, with the reason', async () => {
        const logged = await logsFor([RELOAD]);
        assert.equal(logged.length, 1);
        assert.equal(logged[0].msg, 'restart button disabled');
        assert.match(logged[0].data.reason, /daemon-reload/);
      });

      it('does not log the same reason again on a re-query', async () => {
        assert.equal((await logsFor([RELOAD, RELOAD, RELOAD])).length, 1);
      });

      it('logs a reason that changed', async () => {
        const logged = await logsFor([RELOAD, STOPPED]);
        assert.equal(logged.length, 2);
        assert.match(logged[1].data.reason, /is not running this server/);
      });

      it('logs the first reason again after an ok answer or a missing unit forgot it', async () => {
        assert.equal((await logsFor([RELOAD, SAFE, RELOAD])).length, 2, 'ok resets the remembered reason');
        assert.equal((await logsFor([RELOAD, MISSING, RELOAD])).length, 2, 'a missing unit resets it too, and logs nothing itself');
      });
    });

    it('a "yes" is not re-queried on every read', async () => {
      serverInfo.__unsafeResetForTest();
      const clock = { now: 1_000_000 };
      const calls = stubSystemd(SAFE, { clock });
      try {
        serverInfo.detectRestartMechanism();
        await settle();
        clock.now += serverInfo.SYSTEMD_REPROBE_MS * 10;
        assert.equal(serverInfo.detectRestartMechanism(), 'systemctl');
        assert.equal(calls.length, 1);
      } finally {
        restoreInternal();
      }
    });

    it('a query still running when state is reset cannot write into the fresh state', async () => {
      serverInfo.__unsafeResetForTest();
      let releaseOld;
      serverInfo._internal.platform = () => 'linux';
      serverInfo._internal.pid = () => 4242;
      serverInfo._internal.now = () => 1_000_000;
      serverInfo._internal.execFileAsync = () => new Promise((resolve) => { releaseOld = resolve; });
      try {
        serverInfo.detectRestartMechanism(); // an old query, left hanging
        serverInfo.__unsafeResetForTest();
        let releaseNew;
        serverInfo._internal.execFileAsync = () => new Promise((resolve) => { releaseNew = resolve; });
        serverInfo.detectRestartMechanism(); // the fresh state's own query
        const fresh = serverInfo.refreshSystemdMechanism();

        releaseOld({ stdout: 'LoadState=loaded\nMainPID=4242\nKillMode=process\nNeedDaemonReload=no\n' });
        await settle();
        assert.equal(serverInfo.detectRestartMechanism(), null, 'the old answer is discarded');
        assert.strictEqual(serverInfo.refreshSystemdMechanism(), fresh,
          'the fresh query is still the one callers share');

        releaseNew({ stdout: 'LoadState=not-found\n' });
        await fresh;
        assert.equal(serverInfo.detectRestartMechanism(), null);
      } finally {
        restoreInternal();
      }
    });

    it('a failure inside the background query is handled, not left as an unhandled rejection', async () => {
      serverInfo.__unsafeResetForTest();
      stubSystemd(SAFE);
      // Output whose conversion throws makes the query itself reject, the one
      // way the background promise can fail.
      serverInfo._internal.execFileAsync = async () => ({ stdout: { toString() { throw new Error('boom'); } } });
      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        assert.equal(serverInfo.detectRestartMechanism(), null);
        await settle();
        await settle();
        assert.deepEqual(unhandled, [], 'the rejection must be caught');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        restoreInternal();
      }
    });

    it('probeSystemdUserUnit explains why a loaded unit does not qualify, and says nothing when there is no unit', async () => {
      const cases = [
        [{ ...SAFE, KillMode: 'control-group' }, /KillMode=control-group.*set KillMode=process/],
        [{ ...SAFE, NeedDaemonReload: 'yes' }, /daemon-reload/],
        [{ ...SAFE, MainPID: '0' }, /not running this server/],
        [Object.assign(new Error('Command failed'), { code: 1, stderr: 'Failed to connect to bus' }), /Failed to connect to bus/]
      ];
      for (const [props, pattern] of cases) {
        stubSystemd(props);
        try {
          assert.match((await serverInfo.probeSystemdUserUnit()).reason, pattern);
        } finally {
          restoreInternal();
        }
      }
      stubSystemd({ LoadState: 'not-found' });
      try {
        assert.deepEqual(await serverInfo.probeSystemdUserUnit(), { ok: false, reason: null });
      } finally {
        restoreInternal();
      }
    });

    it('refuses a MainPID match with no systemd membership of its own (#1555)', async () => {
      stubSystemd(SAFE, { env: {} });
      serverInfo._internal.readFileSync = () => { throw Object.assign(new Error('no such file'), { code: 'ENOENT' }); };
      try {
        const result = await serverInfo.probeSystemdUserUnit();
        assert.equal(result.ok, false);
        assert.match(result.reason, /systemd membership/);
      } finally {
        restoreInternal();
      }
    });

    it('accepts systemd membership shown by /proc/self/cgroup when INVOCATION_ID is unset', async () => {
      stubSystemd(SAFE, { env: {} });
      serverInfo._internal.readFileSync = () => '0::/user.slice/user-501.slice/user@501.service/tangleclaw.service\n';
      try {
        assert.deepEqual(await serverInfo.probeSystemdUserUnit(), { ok: true, reason: null });
      } finally {
        restoreInternal();
      }
    });

    it('accepts systemd membership shown by INVOCATION_ID alone, without reading /proc', async () => {
      stubSystemd(SAFE, { env: { INVOCATION_ID: 'abc123' } });
      serverInfo._internal.readFileSync = () => { throw new Error('INVOCATION_ID alone must be enough'); };
      try {
        assert.deepEqual(await serverInfo.probeSystemdUserUnit(), { ok: true, reason: null });
      } finally {
        restoreInternal();
      }
    });

    it('does not cross platforms — a launchd plist on Linux enables nothing, and macOS never asks systemd', async () => {
      serverInfo.__unsafeResetForTest();
      stubSystemd({ LoadState: 'not-found' });
      serverInfo._internal.existsSync = (p) => p === serverInfo.MACOS_PLIST_PATH;
      try {
        serverInfo.detectRestartMechanism();
        await settle();
        assert.equal(serverInfo.detectRestartMechanism(), null);
      } finally {
        restoreInternal();
      }
      serverInfo.__unsafeResetForTest();
      serverInfo._internal.platform = () => 'darwin';
      serverInfo._internal.existsSync = () => false;
      serverInfo._internal.execFileAsync = () => { throw new Error('macOS must not run systemctl'); };
      try {
        assert.equal(serverInfo.detectRestartMechanism(), null);
      } finally {
        restoreInternal();
      }
    });

    describe('confirmRestartMechanism — the re-check before a restart', () => {
      it('passes launchd through without asking systemd anything, when the plist still exists and launchd owns this process', async () => {
        serverInfo._internal.execFileAsync = () => { throw new Error('launchd must not be re-probed'); };
        serverInfo._internal.existsSync = (p) => p === serverInfo.MACOS_PLIST_PATH;
        serverInfo._internal.env = () => ({ XPC_SERVICE_NAME: 'com.tangleclaw.server' });
        try {
          assert.deepEqual(await serverInfo.confirmRestartMechanism('launchctl'), { ok: true, reason: null });
        } finally {
          restoreInternal();
        }
      });

      it('refuses launchctl, explaining a manual start, when launchd does not own this process (#1555)', async () => {
        // existsSync/execFileAsync are re-stubbed INSIDE the loop, not once
        // before it: restoreInternal() in the loop's own finally wipes them
        // after the first iteration, so a stub set only before the loop
        // silently falls through to the REAL filesystem on iteration two —
        // which happened to pass on a macOS dev machine with the real
        // plist installed, and failed on Linux CI where it is not (caught
        // by GitHub Actions on PR #2671, not locally).
        for (const xpc of [undefined, '0']) {
          serverInfo._internal.execFileAsync = () => { throw new Error('launchd must not be re-probed'); };
          serverInfo._internal.existsSync = (p) => p === serverInfo.MACOS_PLIST_PATH;
          serverInfo._internal.env = () => (xpc === undefined ? {} : { XPC_SERVICE_NAME: xpc });
          try {
            const result = await serverInfo.confirmRestartMechanism('launchctl');
            assert.equal(result.ok, false, `XPC_SERVICE_NAME=${xpc}`);
            assert.match(result.reason, /started manually|launchd is not managing/);
          } finally {
            restoreInternal();
          }
        }
      });

      it('refuses launchctl when the plist was uninstalled after the cached detection ran (R1, #1555)', async () => {
        // The exact scenario PRR-B's R-Gate caught: detectRestartMechanism
        // caches 'launchctl' for the process lifetime once the plist exists
        // AND ownership holds; an operator who uninstalls the LaunchAgent
        // afterward must not still get a 202 restart launchd can't perform.
        serverInfo.__unsafeResetForTest();
        serverInfo._internal.platform = () => 'darwin';
        serverInfo._internal.existsSync = (p) => p === serverInfo.MACOS_PLIST_PATH;
        serverInfo._internal.env = () => ({ XPC_SERVICE_NAME: 'com.tangleclaw.server' });
        try {
          assert.equal(serverInfo.detectRestartMechanism(), 'launchctl', 'precondition: cached while the plist exists');

          serverInfo._internal.existsSync = () => false; // the operator ran the uninstaller
          serverInfo._internal.execFileAsync = () => { throw new Error('launchd must not be re-probed'); };
          assert.equal(serverInfo.detectRestartMechanism(), 'launchctl', 'precondition: the cache is not re-read by detect alone');

          const result = await serverInfo.confirmRestartMechanism('launchctl');
          assert.equal(result.ok, false, 'the confirmation must catch what the cache missed');
          assert.match(result.reason, /no longer exists|uninstalled/);
        } finally {
          restoreInternal();
        }
      });

      it('asks systemd again, and passes when the unit still qualifies', async () => {
        const calls = stubSystemd(SAFE);
        try {
          assert.deepEqual(await serverInfo.confirmRestartMechanism('systemctl'), { ok: true, reason: null });
          assert.equal(calls.length, 1);
        } finally {
          restoreInternal();
        }
      });

      it('refuses with the reason when the unit changed since boot, and the button goes away until systemd says yes again', async () => {
        serverInfo.__unsafeResetForTest();
        let state = SAFE;
        const clock = { now: 1_000_000 };
        stubSystemd(() => state, { clock });
        try {
          serverInfo.detectRestartMechanism();
          await settle();
          assert.equal(serverInfo.detectRestartMechanism(), 'systemctl');

          state = { ...SAFE, NeedDaemonReload: 'yes' };
          const result = await serverInfo.confirmRestartMechanism('systemctl');
          assert.equal(result.ok, false);
          assert.match(result.reason, /daemon-reload/);
          assert.equal(serverInfo.detectRestartMechanism(), null, 'the next poll hides the button');

          state = SAFE;
          clock.now += serverInfo.SYSTEMD_REPROBE_MS;
          serverInfo.detectRestartMechanism();
          await settle();
          assert.equal(serverInfo.detectRestartMechanism(), 'systemctl', 'a transient failure is not final');
        } finally {
          restoreInternal();
        }
      });

      it('refuses with a reason even when the unit has disappeared entirely', async () => {
        stubSystemd({ LoadState: 'not-found' });
        try {
          const result = await serverInfo.confirmRestartMechanism('systemctl');
          assert.equal(result.ok, false);
          assert.match(result.reason, /no longer loaded/);
        } finally {
          restoreInternal();
        }
      });
    });

    it('returns null on unknown platforms (Windows, etc.)', () => {
      serverInfo._internal.platform = () => 'win32';
      serverInfo._internal.existsSync = () => true;
      try {
        assert.equal(serverInfo.detectRestartMechanism(), null);
      } finally {
        restoreInternal();
      }
    });

    it('caches the detection result — second call does not re-stat the plist', () => {
      // The plist file lives at a fixed location chosen at install
      // time; re-detecting every poll wastes filesystem calls. Pin
      // the caching invariant so a future refactor cannot quietly
      // drop it.
      let existsCalls = 0;
      serverInfo._internal.platform = () => 'darwin';
      serverInfo._internal.existsSync = () => { existsCalls++; return true; };
      serverInfo._internal.env = () => ({ XPC_SERVICE_NAME: 'com.tangleclaw.server' });
      try {
        assert.equal(serverInfo.detectRestartMechanism(), 'launchctl');
        assert.equal(serverInfo.detectRestartMechanism(), 'launchctl');
        assert.equal(serverInfo.detectRestartMechanism(), 'launchctl');
        assert.equal(existsCalls, 1, 'plist existence must be probed at most once per process');
      } finally {
        restoreInternal();
      }
    });
  });

  describe('buildRestartCommand (#235)', () => {
    it("emits the correct launchctl kickstart command for 'launchctl'", () => {
      const cmd = serverInfo.buildRestartCommand('launchctl');
      // gui/$(id -u)/com.tangleclaw.server — the per-user GUI domain.
      // Pin the exact shape so a future refactor (e.g. switching to
      // `launchctl bootout` followed by `bootstrap`) is caught.
      assert.equal(cmd, 'launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server');
    });

    it("emits a non-blocking user-manager restart for 'systemctl'", () => {
      // --user: the unit belongs to the operator's own service manager.
      // --no-block: the route runs this with execSync, which stalls the
      // event loop until the command returns; a blocking restart would wait
      // on a job that needs this very process to exit first.
      assert.equal(serverInfo.buildRestartCommand('systemctl'),
        'systemctl --user --no-block restart tangleclaw.service');
      assert.ok(serverInfo.buildRestartCommand('systemctl').endsWith(` ${serverInfo.SYSTEMD_USER_UNIT}`),
        'the command restarts the unit the probe asked about');
    });

    it('returns null for an unknown mechanism (defensive — should never reach the exec path)', () => {
      assert.equal(serverInfo.buildRestartCommand('unknown'), null);
      assert.equal(serverInfo.buildRestartCommand(null), null);
      assert.equal(serverInfo.buildRestartCommand(undefined), null);
    });
  });

  describe('getServerInfo — restartMechanism surface (#235)', () => {
    it('includes restartMechanism in the snapshot', () => {
      serverInfo._internal.execSync = () => 'sha-1\n';
      serverInfo._internal.platform = () => 'darwin';
      serverInfo._internal.existsSync = (p) => p === serverInfo.MACOS_PLIST_PATH;
      serverInfo._internal.env = () => ({ XPC_SERVICE_NAME: 'com.tangleclaw.server' });
      try {
        serverInfo.captureStartup();
        const info = serverInfo.getServerInfo();
        assert.equal(info.restartMechanism, 'launchctl');
      } finally {
        restoreInternal();
      }
    });

    it("surfaces 'systemctl' on Linux when systemd confirms the unit — the frontend shows the button on this signal", async () => {
      serverInfo._internal.execSync = () => 'sha-1\n';
      serverInfo._internal.platform = () => 'linux';
      serverInfo._internal.pid = () => 77;
      serverInfo._internal.env = () => ({ INVOCATION_ID: 'test-invocation' });
      serverInfo._internal.execFileAsync = async () => ({ stdout: 'LoadState=loaded\nMainPID=77\nKillMode=process\nNeedDaemonReload=no\n' });
      try {
        serverInfo.captureStartup();
        serverInfo.detectRestartMechanism();
        await new Promise((resolve) => setImmediate(resolve)); // let the boot query land
        const info = serverInfo.getServerInfo();
        assert.equal(info.restartMechanism, 'systemctl');
      } finally {
        restoreInternal();
      }
    });

    it("restartMechanism is null when no mechanism is available — frontend hides the button on this signal", () => {
      serverInfo._internal.execSync = () => 'sha-1\n';
      serverInfo._internal.platform = () => 'linux';
      serverInfo._internal.execFileAsync = async () => ({ stdout: 'LoadState=not-found\nMainPID=0\n' });
      try {
        serverInfo.captureStartup();
        const info = serverInfo.getServerInfo();
        assert.equal(info.restartMechanism, null);
      } finally {
        restoreInternal();
      }
    });
  });
});

describe('#1118 — boot-time SHA capture failure must not silently disable detection', () => {
  let origInternal;

  beforeEach(() => {
    origInternal = { ...serverInfo._internal };
    serverInfo.__unsafeResetForTest();
  });

  function restore() {
    Object.assign(serverInfo._internal, origInternal);
  }

  it('a boot probe failure with a working later probe recovers a late baseline — never a permanently latched null', async () => {
    let boot = true;
    stubGit((cmd) => {
      if (boot) { boot = false; const e = new Error('timeout'); e.code = 'ETIMEDOUT'; throw e; }
      if (String(cmd).includes('rev-list')) return '1\n';
      return 'recovered-sha\n';
    });
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.startupSha, 'recovered-sha', 'the first successful probe becomes the baseline');
      assert.equal(info.shaBaselineSource, 'late', 'a recovered baseline must say it is late, not pretend it is from boot');
      assert.equal(info.isStale, false);
    } finally {
      restore();
    }
  });

  it('after late recovery, a subsequent disk move IS detected — detection stops being dead', async () => {
    let phase = 'boot';
    stubGit((cmd) => {
      if (phase === 'boot') { phase = 'recover'; throw new Error('transient exec failure'); }
      if (String(cmd).includes('rev-list')) return '2\n';
      if (phase === 'recover') { phase = 'moved'; return 'baseline-sha\n'; }
      return 'moved-sha\n';
    });
    try {
      serverInfo.captureStartup();
      const first = await infoNow();
      assert.equal(first.isStale, false);
      const second = await infoNow();
      assert.equal(second.isStale, true, 'the recovered baseline must catch later merges');
      assert.equal(second.commitsAhead, 2);
    } finally {
      restore();
    }
  });

  it('boot failure with probes still failing reports isStale=null with a reason — never a confident false', async () => {
    stubGit(() => { const e = new Error('timeout'); e.code = 'ETIMEDOUT'; throw e; });
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.isStale, null, 'the live-install #1118 state: unknown rendered as unknown, not as all-clear');
      assert.match(String(info.staleUnknownReason), /failed at boot/);
      assert.equal(info.shaBaselineSource, null);
    } finally {
      restore();
    }
  });

  it('version signal still outranks SHA-unknown: a release on disk reports stale even while git fails', async () => {
    stubGit(() => { throw new Error('exec failure'); });
    let v = '5.14.0';
    serverInfo._internal.readFileSync = () => JSON.stringify({ version: v });
    try {
      serverInfo.captureStartup();
      v = '5.14.1';
      const info = await infoNow();
      assert.equal(info.isStale, true, 'a positive signal wins over an unknown one');
    } finally {
      restore();
    }
  });

  it('the designed no-git fallback stays a quiet false — not unknown', async () => {
    stubGit(() => { throw new Error('fatal: not a git repository (or any of the parent directories): .git'); });
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.isStale, false, 'tarball installs opted out by design must not warn forever');
      assert.equal(info.staleUnknownReason, null);
    } finally {
      restore();
    }
  });

  it('_classifyGitError separates the designed fallback from real failures', () => {
    const enoent = new Error('spawn git ENOENT'); enoent.code = 'ENOENT';
    assert.equal(serverInfo._classifyGitError(enoent), 'no-git');
    assert.equal(serverInfo._classifyGitError(new Error('fatal: not a git repository')), 'no-git');
    const timeout = new Error('timed out'); timeout.code = 'ETIMEDOUT';
    assert.equal(serverInfo._classifyGitError(timeout), 'failed');
    assert.equal(serverInfo._classifyGitError(new Error('anything else')), 'failed');
    const stderrCase = new Error('command failed'); stderrCase.stderr = 'fatal: not a git repository';
    assert.equal(serverInfo._classifyGitError(stderrCase), 'no-git');
  });
});

describe('version-based staleness (independent of git)', () => {
  let origInternal;

  beforeEach(() => {
    origInternal = { ...serverInfo._internal };
    serverInfo.__unsafeResetForTest();
  });

  function restore() {
    Object.assign(serverInfo._internal, origInternal);
  }

  function stubVersion(v) {
    serverInfo._internal.readFileSync = () => JSON.stringify({ version: v });
  }

  it('reports stale when version.json moved even though git detection fails', async () => {
    // The case that matters: a self-update rewrote version.json, the restart
    // did not take, and git is unavailable — so the SHA check cannot fire.
    stubGit(() => { throw new Error('git unavailable'); });
    stubVersion('4.32.0');
    try {
      serverInfo.captureStartup();
      stubVersion('4.32.1');
      const info = await infoNow();
      assert.equal(info.isStale, true, 'disk moved but no banner would show');
      assert.equal(info.runningVersion, '4.32.0');
      assert.equal(info.diskVersion, '4.32.1');
      assert.equal(info.commitsAhead, 0, 'no git means no commit count to claim');
    } finally {
      restore();
    }
  });

  it('is not stale when the version is unchanged and git agrees', async () => {
    stubGit(() => 'samesha\n');
    stubVersion('4.32.1');
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.isStale, false);
      assert.equal(info.runningVersion, '4.32.1');
      assert.equal(info.diskVersion, '4.32.1');
    } finally {
      restore();
    }
  });

  it('still reports stale from the SHA check when the version is unchanged', async () => {
    // A merge that does not bump the version must keep the original signal.
    let n = 0;
    stubGit((cmd) => {
      if (String(cmd).includes('rev-list')) return '3\n';
      n += 1;
      return n === 1 ? 'oldsha\n' : 'newsha\n';
    });
    stubVersion('4.32.1');
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.isStale, true);
      assert.equal(info.commitsAhead, 3);
    } finally {
      restore();
    }
  });

  it('reports unknown (not fresh) when git probes fail and the version cannot be read at all (#1118)', async () => {
    // 'no git' does not say "not a git repository" — it is a *failure*, not
    // the designed no-git fallback, so with the version signal also blind
    // the honest answer is "cannot tell".
    stubGit(() => { throw new Error('no git'); });
    serverInfo._internal.readFileSync = () => { throw new Error('no version.json'); };
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.isStale, null, 'unknown state must not render as a fact in either direction');
      assert.equal(info.runningVersion, null);
      assert.equal(info.diskVersion, null);
    } finally {
      restore();
    }
  });

  it('tolerates malformed version.json without throwing', async () => {
    stubGit(() => { throw new Error('no git'); });
    serverInfo._internal.readFileSync = () => '{ not json';
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.diskVersion, null);
      assert.equal(info.isStale, null,
        'a failed git probe plus an unreadable version is unknown, not fresh (#1118)');
    } finally {
      restore();
    }
  });
});

// #3995: `git` used to be asked through `execSync`, on the request itself, so
// every other request and all terminal traffic waited with it.
describe('asking git does not hold the server (#3995)', () => {
  const { before, after } = require('node:test');
  const childProcess = require('node:child_process');
  const fsMod = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const http = require('node:http');
  const store = require('../lib/store');
  const systemHealth = require('../lib/system-health');
  const { createServer } = require('../server');
  const STARTED_ON = '1'.repeat(40);
  const ON_DISK = '2'.repeat(40);
  const QUESTIONS = ['rev-parse', 'rev-list'];
  let origInternal;
  let server;
  let port;
  let tempDir;

  before(async () => {
    tempDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'tangleclaw-server-info-3995-'));
    store._setBasePath(tempDir);
    store.init();
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fsMod.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    origInternal = { ...serverInfo._internal };
    serverInfo.__unsafeResetForTest();
    serverInfo._internal.execSync = () => `${STARTED_ON}\n`;
    serverInfo.captureStartup();
  });

  afterEach(() => {
    Object.assign(serverInfo._internal, origInternal);
    serverInfo.__unsafeResetForTest();
    systemHealth._reset();
  });

  /**
   * GET a path from the test server, on a connection of its own: a reused one
   * may just have been closed by the server when the host stalls.
   * @param {string} urlPath
   * @returns {Promise<{status: number, data: object}>}
   */
  function get(urlPath) {
    return new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: urlPath, agent: false }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) }));
      }).on('error', reject);
    });
  }

  /**
   * Ask a route for its answer, and make another request during each question to `git`.
   *
   * `git` is a stand-in here, but a real program: for each question it notes
   * its process id and then waits to be released. So this measures no time,
   * which a busy host would spoil. The other request was either answered while
   * that program was still running, or it was not.
   * @param {string} route - The route that needs `git`.
   * @param {Function} execFile - How the program is started.
   * @param {number} patience - Seconds until the stand-in gives up and fails.
   * @returns {Promise<{served: string[], data: object}>} The questions during
   *   which the other request was answered, and the route's own answer.
   */
  async function servedDuring(route, execFile, patience) {
    const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'tangleclaw-slow-git-'));
    const file = (name) => pathMod.join(dir, name);
    const release = (question) => fsMod.writeFileSync(file(`${question}.go`), '');
    fsMod.writeFileSync(file('rev-parse.says'), `${ON_DISK}\n`);
    fsMod.writeFileSync(file('rev-list.says'), '3\n');
    fsMod.writeFileSync(file('git'), `#!/bin/sh
echo $$ > "${dir}/new" && mv "${dir}/new" "${dir}/$2.pid"
giveUpAt=$(($(date +%s) + ${patience}))
until [ -e "${dir}/$2.go" ] || [ "$(date +%s)" -ge $giveUpAt ]; do sleep 0.05; done
[ -e "${dir}/$2.go" ] && cat "${dir}/$2.says"
`, { mode: 0o755 });
    // Only these questions reach the stand-in, no other git call of the server.
    // And it decides itself when it ends, not the time limit of the question.
    serverInfo._internal.execFile = (_git, args, options, done) => execFile(file('git'), args, { ...options, timeout: 0 }, done);
    // Of the health report, only the row that needs git runs for real.
    systemHealth._setProbes({ platform: () => 'win32', diskWarningThresholdPercent: () => 0, medusaListenerCount: () => 0 });
    let answered = false;
    const answer = get(route).finally(() => { answered = true; });
    try {
      const served = [];
      for (const question of QUESTIONS) {
        while (!answered && !fsMod.existsSync(file(`${question}.pid`))) await new Promise((resolve) => setTimeout(resolve, 10));
        if (answered) break;
        assert.equal((await get('/api/version')).status, 200);
        try {
          process.kill(Number(fsMod.readFileSync(file(`${question}.pid`), 'utf8')), 0);
          served.push(question);
        } catch { /* that program had already ended */ }
        release(question);
      }
      const { status, data } = await answer;
      assert.equal(status, 200);
      return { served, data };
    } finally {
      // Whatever failed above, let a waiting stand-in end before its folder goes.
      QUESTIONS.forEach(release);
      await answer.catch(() => {});
      fsMod.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** `execFile` as it must not be: it returns only when the program has ended. */
  function blockingExecFile(file, args, options, done) {
    let printed;
    try {
      printed = childProcess.execFileSync(file, args, options);
    } catch (err) {
      return done(err, '');
    }
    return done(null, printed);
  }

  it('GET /api/server-info: other requests are served during every question — the mutation this catches is execSync back on this path', async () => {
    const { served, data } = await servedDuring('/api/server-info', childProcess.execFile, 30);
    assert.deepEqual(served, QUESTIONS);
    assert.deepEqual([data.isStale, data.startupSha, data.currentDiskSha, data.commitsAhead], [true, STARTED_ON, ON_DISK, 3]);
  });

  it('GET /api/system/health: other requests are served during every question', async () => {
    const { served, data } = await servedDuring('/api/system/health', childProcess.execFile, 30);
    assert.deepEqual(served, QUESTIONS);
    const row = data.conditions.find((condition) => condition.id === 'stale-server');
    assert.equal(row.state, 'fired');
    assert.match(row.detail, /^running 1111111, disk is at 2222222 \(3 commits ahead\)/);
  });

  for (const route of ['/api/server-info', '/api/system/health']) {
    it(`control: with a blocking git, no other request is served during GET ${route}`, async () => {
      assert.deepEqual((await servedDuring(route, blockingExecFile, 1)).served, []);
    });
  }

  it('asks in the checkout the server runs from, with a time limit, and counts only when the commit moved', async () => {
    const asked = [];
    let head = ON_DISK;
    serverInfo._internal.execFile = (file, args, options, done) => {
      asked.push([file, ...args, `in ${options.cwd}`, `limit ${options.timeout}`].join(' '));
      setImmediate(() => done(null, args.includes('rev-list') ? '3\n' : `${head}\n`));
    };
    serverInfo._internal.repoRoot = '/where/the/server/runs';
    const where = 'in /where/the/server/runs limit 5000';
    assert.deepEqual(await serverInfo.readDiskCommit(), { sha: ON_DISK, error: null, commitsAhead: 3 });
    assert.deepEqual(asked, [
      `git --no-optional-locks rev-parse HEAD ${where}`,
      `git --no-optional-locks rev-list ${STARTED_ON}..${ON_DISK} --count ${where}`
    ]);
    asked.length = 0;
    head = STARTED_ON;
    assert.deepEqual(await serverInfo.readDiskCommit(), { sha: STARTED_ON, error: null, commitsAhead: 0 });
    assert.deepEqual(asked, [`git --no-optional-locks rev-parse HEAD ${where}`]);
  });

  it('getServerInfo runs no program: without an answer from git it says unknown, not clear', () => {
    const ran = [];
    for (const seam of ['execSync', 'execFile']) serverInfo._internal[seam] = () => { ran.push(seam); return ''; };
    const info = serverInfo.getServerInfo();
    assert.deepEqual(ran, []);
    assert.deepEqual([info.startupSha, info.currentDiskSha, info.isStale, info.commitsAhead], [STARTED_ON, null, null, 0]);
    assert.match(info.staleUnknownReason, /current git SHA read failed/);
  });
});

// #1949: release certification proves the server runs the worktree it
// certifies by comparing digests of the two real paths, so the API never
// has to disclose a path.
describe('getCheckoutId (#1949)', () => {
  const crypto = require('node:crypto');
  const fsMod = require('node:fs');

  it('is the sha256 of the real path of the checkout the server runs from', () => {
    const expected = crypto.createHash('sha256').update(fsMod.realpathSync(serverInfo.getRepoRoot())).digest('hex');
    assert.equal(serverInfo.getCheckoutId(), expected);
    assert.match(serverInfo.getCheckoutId(), /^[0-9a-f]{64}$/);
  });

  it('is served on GET /api/server-info', () => {
    const src = fsMod.readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(src, /info\.checkoutId = serverInfo\.getCheckoutId\(\)/);
  });
});

// Whether the checkout the server runs from is coupled to an active
// Builder/agent checkout's lifecycle — a linked worktree itself, or a
// primary with a Builder/agent worktree linked off it (#1672). Stubs
// `_internal.describeServerRootCoupling` rather than building real git
// worktrees here: `test/checkout-layout.test.js` already proves the real
// detection logic end-to-end against real repositories; this file only needs
// to prove `getServerInfo()` wires that answer through correctly and fails
// safe when the read throws.
describe('getServerInfo carries checkoutCoupling (#1672)', () => {
  let origInternal;
  beforeEach(() => { origInternal = { ...serverInfo._internal }; });
  function restore() { Object.assign(serverInfo._internal, origInternal); }

  it('reports root from _internal.repoRoot regardless of coupling state', () => {
    serverInfo._internal.repoRoot = '/fake/dedicated/root';
    serverInfo._internal.describeServerRootCoupling = () => ({
      checkout: { primary: '/fake/dedicated/root', isWorktree: false },
      isLinkedWorktree: false,
      hasLinkedWorktrees: false,
      linkedWorktreeCount: 0,
      coupled: false
    });
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.root, '/fake/dedicated/root');
      assert.equal(checkoutCoupling.status, 'ok');
      assert.equal(checkoutCoupling.coupled, false);
    } finally {
      restore();
    }
  });

  it('declaredRoot/matchesRunningProcess are null when no TANGLECLAW_SERVER_ROOT was declared', () => {
    serverInfo._internal.declaredServerRoot = { root: serverInfo._internal.repoRoot, source: 'default' };
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.declaredRoot, null);
      assert.equal(checkoutCoupling.matchesRunningProcess, null);
      assert.equal(checkoutCoupling.invalidServerRootOverride, null);
    } finally {
      restore();
    }
  });

  it('reports matchesRunningProcess=true when a declared override equals the real running root', () => {
    serverInfo._internal.repoRoot = '/real/running/root';
    serverInfo._internal.declaredServerRoot = { root: '/real/running/root', source: 'override' };
    serverInfo._internal.describeServerRootCoupling = () => ({
      checkout: { primary: '/real/running/root', isWorktree: false },
      isLinkedWorktree: false, hasLinkedWorktrees: false, linkedWorktreeCount: 0, coupled: false
    });
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.declaredRoot, '/real/running/root');
      assert.equal(checkoutCoupling.matchesRunningProcess, true);
    } finally {
      restore();
    }
  });

  it('reports matchesRunningProcess=false when a declared override does NOT match the real running root — the server declares a dedicated root it is not actually running from', () => {
    serverInfo._internal.repoRoot = '/real/running/root';
    serverInfo._internal.declaredServerRoot = { root: '/some/other/dedicated/install', source: 'override' };
    serverInfo._internal.describeServerRootCoupling = () => ({
      checkout: { primary: '/real/running/root', isWorktree: false },
      isLinkedWorktree: false, hasLinkedWorktrees: false, linkedWorktreeCount: 0, coupled: false
    });
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.declaredRoot, '/some/other/dedicated/install');
      assert.equal(checkoutCoupling.matchesRunningProcess, false);
      // The git/disk probing root must still be the REAL running root, never the declared one.
      assert.equal(checkoutCoupling.root, '/real/running/root');
    } finally {
      restore();
    }
  });

  it('surfaces invalidServerRootOverride when the declared override failed validation', () => {
    serverInfo._internal.declaredServerRoot = {
      root: serverInfo._internal.repoRoot,
      source: 'default',
      invalidServerRootOverride: { requested: '/typo/path', resolved: '/typo/path', reason: 'path does not exist' }
    };
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.declaredRoot, null);
      assert.deepEqual(checkoutCoupling.invalidServerRootOverride, {
        requested: '/typo/path', resolved: '/typo/path', reason: 'path does not exist'
      });
    } finally {
      restore();
    }
  });

  it('surfaces the resolved root being a linked worktree itself', () => {
    serverInfo._internal.describeServerRootCoupling = () => ({
      checkout: { primary: '/fake/primary', isWorktree: true },
      isLinkedWorktree: true,
      hasLinkedWorktrees: false,
      linkedWorktreeCount: 0,
      coupled: true
    });
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.isLinkedWorktree, true);
      assert.equal(checkoutCoupling.coupled, true);
    } finally {
      restore();
    }
  });

  it('surfaces a primary with a Builder/agent worktree linked off it, without flagging the primary itself as a worktree', () => {
    serverInfo._internal.describeServerRootCoupling = () => ({
      checkout: { primary: '/fake/primary', isWorktree: false },
      isLinkedWorktree: false,
      hasLinkedWorktrees: true,
      linkedWorktreeCount: 2,
      coupled: true
    });
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.isLinkedWorktree, false);
      assert.equal(checkoutCoupling.hasLinkedWorktrees, true);
      assert.equal(checkoutCoupling.linkedWorktreeCount, 2);
      assert.equal(checkoutCoupling.coupled, true);
    } finally {
      restore();
    }
  });

  it('never changes isStale/currentDiskSha/startupSha — coupling is informational only', async () => {
    serverInfo.__unsafeResetForTest();
    stubGit(() => 'same-sha\n');
    serverInfo._internal.describeServerRootCoupling = () => ({
      checkout: { primary: '/fake/primary', isWorktree: false },
      isLinkedWorktree: false,
      hasLinkedWorktrees: true,
      linkedWorktreeCount: 5,
      coupled: true
    });
    try {
      serverInfo.captureStartup();
      const info = await infoNow();
      assert.equal(info.isStale, false);
      assert.equal(info.startupSha, 'same-sha');
      assert.equal(info.currentDiskSha, 'same-sha');
      assert.equal(info.checkoutCoupling.coupled, true);
    } finally {
      restore();
    }
  });

  it('fails CLOSED (coupled: null, status: "unknown") rather than falsely reporting uncoupled when the coupling read itself throws (#1672 Round 2)', () => {
    serverInfo._internal.describeServerRootCoupling = () => { throw new Error('fs exploded'); };
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.status, 'unknown');
      assert.equal(checkoutCoupling.error, 'fs exploded');
      assert.equal(checkoutCoupling.coupled, null, 'must never claim a clean/uncoupled install when the read failed');
      assert.equal(checkoutCoupling.isLinkedWorktree, null);
      assert.equal(checkoutCoupling.hasLinkedWorktrees, null);
      assert.equal(checkoutCoupling.checkout, null);
      assert.equal(checkoutCoupling.root, serverInfo._internal.repoRoot);
    } finally {
      restore();
    }
  });

  it('bounds checkoutCoupling.error to 160 chars rather than leaking an unbounded message (#1672 Round 3)', () => {
    const huge = 'x'.repeat(10000);
    serverInfo._internal.describeServerRootCoupling = () => { throw new Error(huge); };
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.status, 'unknown');
      assert.equal(checkoutCoupling.error.length, 160);
      assert.equal(checkoutCoupling.error, huge.slice(0, 160));
    } finally {
      restore();
    }
  });

  it('falls back to a fixed reason when the thrown value has no message', () => {
    serverInfo._internal.describeServerRootCoupling = () => { throw 'not an Error object'; };
    try {
      const { checkoutCoupling } = serverInfo.getServerInfo();
      assert.equal(checkoutCoupling.error, 'checkout_coupling_probe_failed');
    } finally {
      restore();
    }
  });

  it('a clean read reports status "ok"', () => {
    const { checkoutCoupling } = serverInfo.getServerInfo();
    assert.equal(checkoutCoupling.status, 'ok');
    assert.equal(checkoutCoupling.error, null);
  });

  it('reflects the real checkout this test suite runs from when nothing is stubbed', () => {
    const { checkoutCoupling } = serverInfo.getServerInfo();
    assert.equal(checkoutCoupling.checkout.isWorktree, false);
    assert.equal(checkoutCoupling.isLinkedWorktree, false);
  });
});

// TANGLECLAW_SERVER_ROOT is read once, at module load (`_declaredServerRoot`
// is a module-level constant, not re-derived per call) — so proving its
// behavior at load time needs a fresh process with the env var set before
// the module is ever required, not a stub on an already-loaded instance.
// Spawned, not stubbed, for exactly that reason (#1672).
//
// Round 2 (#1672): a declared TANGLECLAW_SERVER_ROOT, even a VALID one,
// must never change getRepoRoot() or the git/disk probing root — only the
// actual running code's own checkout (`__dirname`-derived) may ever be
// that root, or /api/server-info could report a different checkout's
// freshness than the one whose code is actually executing. The override is
// surfaced only as `checkoutCoupling.declaredRoot`, compared against the
// real root via `matchesRunningProcess`.
describe('TANGLECLAW_SERVER_ROOT never overrides the running-code checkout root (#1672 Round 2)', () => {
  const { execFileSync } = require('node:child_process');
  const fsMod = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const { initRepo } = require('./_temp-repo');

  it("a declared (even valid-looking) override never changes getRepoRoot() — only declaredRoot/matchesRunningProcess reflect it", () => {
    const dedicated = fsMod.realpathSync(fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'tc-dedicated-')));
    try {
      const modulePath = JSON.stringify(require.resolve('../lib/server-info'));
      const probe = `
        const si = require(${modulePath});
        const info = si.getServerInfo();
        process.stdout.write(JSON.stringify({
          repoRoot: si.getRepoRoot(),
          declaredRoot: info.checkoutCoupling.declaredRoot,
          matchesRunningProcess: info.checkoutCoupling.matchesRunningProcess,
          coupledRoot: info.checkoutCoupling.root
        }));
      `;
      const out = execFileSync(process.execPath, ['-e', probe], {
        encoding: 'utf8',
        env: { ...process.env, TANGLECLAW_SERVER_ROOT: dedicated }
      });
      const result = JSON.parse(out);
      // getRepoRoot() stays the real server-info.js checkout — the dedicated
      // temp dir (no server.js, no .git) fails validation anyway, so it was
      // never a candidate either way; a real dedicated checkout that DID
      // validate would still not win here (see the next test).
      assert.notEqual(result.repoRoot, dedicated);
      assert.equal(result.coupledRoot, result.repoRoot);
      assert.equal(result.declaredRoot, null, 'an invalid override must not surface as declaredRoot');
    } finally {
      fsMod.rmSync(dedicated, { recursive: true, force: true });
    }
  });

  it('a VALID dedicated checkout declared via the override still never becomes getRepoRoot() — it only shows up as declaredRoot, with matchesRunningProcess: false', () => {
    const dedicated = fsMod.realpathSync(fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'tc-dedicated-valid-')));
    try {
      initRepo(dedicated, ['-b', 'main']);
      fsMod.writeFileSync(pathMod.join(dedicated, 'server.js'), '// stand-in\n');
      const modulePath = JSON.stringify(require.resolve('../lib/server-info'));
      const probe = `
        const si = require(${modulePath});
        const info = si.getServerInfo();
        process.stdout.write(JSON.stringify({
          repoRoot: si.getRepoRoot(),
          declaredRoot: info.checkoutCoupling.declaredRoot,
          matchesRunningProcess: info.checkoutCoupling.matchesRunningProcess
        }));
      `;
      const out = execFileSync(process.execPath, ['-e', probe], {
        encoding: 'utf8',
        env: { ...process.env, TANGLECLAW_SERVER_ROOT: dedicated }
      });
      const result = JSON.parse(out);
      assert.notEqual(result.repoRoot, dedicated, 'the probing root must always be the real running-code checkout');
      assert.equal(result.declaredRoot, dedicated, 'a VALID override must still surface as the declared target');
      assert.equal(result.matchesRunningProcess, false, 'the process is not actually running from the declared root');
    } finally {
      fsMod.rmSync(dedicated, { recursive: true, force: true });
    }
  });

  it('declaredRoot/matchesRunningProcess are both null when the override is unset', () => {
    const env = { ...process.env };
    delete env.TANGLECLAW_SERVER_ROOT;
    const modulePath = JSON.stringify(require.resolve('../lib/server-info'));
    const probe = `
      const si = require(${modulePath});
      const c = si.getServerInfo().checkoutCoupling;
      process.stdout.write(JSON.stringify({ declaredRoot: c.declaredRoot, matchesRunningProcess: c.matchesRunningProcess }));
    `;
    const out = execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8', env });
    const result = JSON.parse(out);
    assert.equal(result.declaredRoot, null);
    assert.equal(result.matchesRunningProcess, null);
  });
});

// What the boot-time read of tmux's global environment found (#2268), carried
// on the object `GET /api/server-info` answers with. The notice is built by
// `launchIdentity.reportGlobalIdentity` from `tmux`'s reading of a listing;
// both run here for real, against a listing no tmux produced.
describe('getServerInfo carries the launch identity notice (#2268)', () => {
  const fsMod = require('node:fs');
  const tmux = require('../lib/tmux');
  const { reportGlobalIdentity, LAUNCH_IDENTITY_KEYS } = require('../lib/launch-identity');
  const SECRET = 'L-3f9c2b7e-0d41-4c7a-9b1e-secret';
  const FIELDS = ['message', 'observedAt', 'removeCommands', 'state', 'variables'];

  /**
   * Run the boot-time report into the real setter.
   * @param {function(): object} read - Stands for `tmux.readGlobalIdentityKeys`
   * @returns {Array<{message: string, meta: *}>} What it logged
   */
  function report(read) {
    const warnings = [];
    reportGlobalIdentity({ read, log: { warn: (message, meta) => warnings.push({ message, meta }) }, setNotice: serverInfo.setLaunchIdentityNotice });
    return warnings;
  }
  /** A read that answered with what a listing holds. */
  const listing = (text) => () => ({ present: tmux._identityKeysIn(text), answered: true, cause: null });

  beforeEach(() => serverInfo.__unsafeResetForTest());

  it('is never absent: before any read it says the check has not been made, which is not "none"', () => {
    const notice = serverInfo.getServerInfo().launchIdentityNotice;
    assert.deepEqual(Object.keys(notice).sort(), FIELDS);
    assert.equal(notice.state, 'could-not-check');
    assert.equal(notice.observedAt, null, 'no read, so no time of one');
    assert.deepEqual(notice.variables, []);
    assert.match(notice.message, /has not checked/);
  });

  it('none: says so, with the time of the read, after a read that found none', () => {
    const before = Date.now();
    assert.deepEqual(report(listing('PATH=/usr/bin\nTANGLECLAW_PORT=3102')), []);
    const notice = serverInfo.getServerInfo().launchIdentityNotice;
    assert.deepEqual(Object.keys(notice).sort(), FIELDS);
    assert.equal(notice.state, 'none');
    assert.deepEqual(notice.variables, []);
    assert.deepEqual(notice.removeCommands, []);
    assert.equal(notice.message, '');
    const at = new Date(notice.observedAt).getTime();
    assert.ok(at >= before && at <= Date.now());
  });

  it('found: carries the variables, the removing commands, the time of the read and the sentence', () => {
    const before = Date.now();
    report(listing('TANGLECLAW_ROLE=master\nTANGLECLAW_PROJECT_ID=74'));
    const notice = serverInfo.getServerInfo().launchIdentityNotice;
    assert.deepEqual(Object.keys(notice).sort(), FIELDS);
    assert.equal(notice.state, 'found');
    assert.deepEqual(notice.variables, ['TANGLECLAW_PROJECT_ID', 'TANGLECLAW_ROLE']);
    assert.deepEqual(notice.removeCommands, ['tmux set-environment -g -u TANGLECLAW_PROJECT_ID', 'tmux set-environment -g -u TANGLECLAW_ROLE']);
    assert.match(notice.message, /No pane TangleClaw launches inherits them/);
    const at = new Date(notice.observedAt).getTime();
    assert.ok(at >= before && at <= Date.now(), 'observedAt is when the read was made');
  });

  it('never holds the value of an identity variable, in the answer or in the log', () => {
    const text = LAUNCH_IDENTITY_KEYS.map((key) => `${key}=${SECRET}-${key.toLowerCase()}`).join('\n');
    const warnings = report(listing(text));
    const notice = serverInfo.getServerInfo().launchIdentityNotice;
    assert.deepEqual(notice.variables, [...LAUNCH_IDENTITY_KEYS], 'all four were found, so the check below has something to fail on');
    assert.equal(warnings.length, 1);
    for (const out of [JSON.stringify(serverInfo.getServerInfo()), JSON.stringify(warnings)]) {
      assert.ok(!out.includes(SECRET), 'no value of an identity variable');
    }
  });

  for (const [label, read] of [
    ['tmux did not answer', () => ({ present: [], answered: false, cause: 'read-timed-out' })],
    ['failed', () => ({ present: [], answered: false, cause: 'read-failed', failure: { status: 2, signal: null, code: null } })]
  ]) {
    it(`could not check: carried for a read that ${label}, with the time it was tried`, () => {
      report(read);
      const notice = serverInfo.getServerInfo().launchIdentityNotice;
      assert.deepEqual(Object.keys(notice).sort(), FIELDS);
      assert.equal(notice.state, 'could-not-check');
      assert.deepEqual(notice.variables, []);
      assert.match(notice.message, /could not check/);
      assert.match(notice.observedAt, /^\d{4}-\d{2}-\d{2}T/);
    });
  }

  it('is replaced by a later read, and goes back to "not checked" on the test reset and for an absent notice', () => {
    report(() => ({ present: ['TANGLECLAW_ROLE'], answered: true, cause: null }));
    report(() => ({ present: [], answered: true, cause: null }));
    assert.equal(serverInfo.getServerInfo().launchIdentityNotice.state, 'none');
    report(() => ({ present: ['TANGLECLAW_ROLE'], answered: true, cause: null }));
    serverInfo.__unsafeResetForTest();
    const unread = serverInfo.getServerInfo().launchIdentityNotice;
    assert.equal(unread.state, 'could-not-check');
    assert.equal(unread.observedAt, null);
    report(() => ({ present: ['TANGLECLAW_ROLE'], answered: true, cause: null }));
    serverInfo.setLaunchIdentityNotice(undefined);
    assert.deepEqual(serverInfo.getServerInfo().launchIdentityNotice, unread);
  });

  it('hands out a "not checked" notice a caller cannot change for the next one', () => {
    serverInfo.getServerInfo().launchIdentityNotice.variables.push('TANGLECLAW_ROLE');
    assert.deepEqual(serverInfo.getServerInfo().launchIdentityNotice.variables, []);
  });

  it('is read once at server start, before listen, in a try of its own', () => {
    const src = fsMod.readFileSync(require('node:path').join(__dirname, '..', 'server.js'), 'utf8');
    const call = "require('./lib/launch-identity').reportGlobalIdentity({ read: tmux.readGlobalIdentityKeys, log, setNotice: serverInfo.setLaunchIdentityNotice });";
    assert.equal(src.split('reportGlobalIdentity').length - 1, 1, 'one call, and nowhere a second read');
    assert.equal(src.split('readGlobalIdentityKeys').length - 1, 1);
    const at = src.indexOf(call);
    assert.ok(at > 0, 'the call as written');
    assert.match(src.slice(at - 12, at), /try \{\n\s+$/, 'the call is the first statement of its own try');
    assert.ok(at > src.indexOf('tmux.refreshStatusBars();'), 'beside the status-bar refresh, after it');
    assert.ok(at < src.indexOf('server.listen(', at) && src.indexOf('server.listen(', at) > 0, 'before the server listens');
  });
});

// The same three outcomes, read where a page reads them: the answer of the
// route itself, from a server on a port and a data directory of its own.
describe('GET /api/server-info states the outcome of the launch identity read (#2268)', () => {
  const { before, after } = require('node:test');
  const http = require('node:http');
  const fsMod = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const store = require('../lib/store');
  const { createServer } = require('../server');
  const { reportGlobalIdentity } = require('../lib/launch-identity');
  const SECRET = 'L-3f9c2b7e-0d41-4c7a-9b1e-secret';
  let server;
  let port;
  let tempDir;

  before(async () => {
    tempDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'tangleclaw-server-info-2268-'));
    store._setBasePath(tempDir);
    store.init();
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fsMod.rmSync(tempDir, { recursive: true, force: true });
    serverInfo.__unsafeResetForTest();
  });

  /**
   * Run the boot-time report with a stubbed read, then read the route.
   * @param {(function(): object)|null} read - Stands for `tmux.readGlobalIdentityKeys`; null to make no read
   * @returns {Promise<{status: number, text: string, notice: object}>}
   */
  async function routeAfter(read) {
    serverInfo.__unsafeResetForTest();
    if (read) reportGlobalIdentity({ read, log: { warn: () => {} }, setNotice: serverInfo.setLaunchIdentityNotice });
    const { status, text } = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/server-info' }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text: data }));
      }).on('error', reject);
    });
    return { status, text, notice: JSON.parse(text).launchIdentityNotice };
  }

  it('none', async () => {
    const { status, notice } = await routeAfter(() => ({ present: [], answered: true, cause: null }));
    assert.equal(status, 200);
    assert.equal(notice.state, 'none');
    assert.deepEqual(notice.variables, []);
    assert.deepEqual(notice.removeCommands, []);
    assert.equal(notice.message, '');
    assert.match(notice.observedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('found, with names and commands and no value', async () => {
    const tmux = require('../lib/tmux');
    const { status, text, notice } = await routeAfter(() => ({ present: tmux._identityKeysIn(`TANGLECLAW_LAUNCH_ID=${SECRET}\nTANGLECLAW_ROLE=master`), answered: true, cause: null }));
    assert.equal(status, 200);
    assert.equal(notice.state, 'found');
    assert.deepEqual(notice.variables, ['TANGLECLAW_LAUNCH_ID', 'TANGLECLAW_ROLE']);
    assert.deepEqual(notice.removeCommands, ['tmux set-environment -g -u TANGLECLAW_LAUNCH_ID', 'tmux set-environment -g -u TANGLECLAW_ROLE']);
    assert.match(notice.observedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(!text.includes(SECRET), 'the whole answer holds no value of an identity variable');
  });

  it('could not check, for a read tmux did not answer', async () => {
    const { status, notice } = await routeAfter(() => ({ present: [], answered: false, cause: 'read-timed-out' }));
    assert.equal(status, 200);
    assert.equal(notice.state, 'could-not-check');
    assert.match(notice.message, /could not check/);
    assert.match(notice.observedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('could not check, and not an absent field, on a server that made no read', async () => {
    const { status, notice } = await routeAfter(null);
    assert.equal(status, 200);
    assert.equal(notice.state, 'could-not-check');
    assert.equal(notice.observedAt, null);
  });
});

// #1223 — the safe fast-forward Pull action. `test/control-surfaces.test.js`
// is the repo's usual home for a new mutation route's control-gate coverage
// (#1861) but is outside this car's authorized file scope, so that coverage
// — plus the route's own success/refusal shapes — lives here instead,
// mirroring that file's setup for `/api/server/restart` and
// `/api/update/apply` exactly. `behindOrigin.pullFastForward` is stubbed
// throughout: the actual precondition logic and the merge itself are
// `lib/behind-origin.js`'s own unit tests (`test/behind-origin.test.js`).
describe('POST /api/update/pull (#1223)', () => {
  const { before, after } = require('node:test');
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const store = require('../lib/store');
  const control = require('../lib/control-state');
  const gate = require('../lib/control-gate');
  const behindOrigin = require('../lib/behind-origin');
  const { createServer } = require('../server');
  const { operatorHeaders, bindProject } = require('./_shared-docs-callers');

  const OPERATOR = { principal: 'operator', operatorProof: 'verified-session' };
  let tmpDir, server, op, bBuilder, bPM, savedPull, savedDetect;
  let n = 0;
  const rid = () => { n += 1; return `pull-${n}`; };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-update-pull-'));
    store._setBasePath(tmpDir);
    store.init();
    gate._resetForTests();
    const mk = (name) => {
      const dir = path.join(tmpDir, name);
      fs.mkdirSync(dir);
      return store.projects.create({ name, path: dir, engine: 'claude' });
    };
    const builder = mk('builder');
    const pm = mk('pm');
    bBuilder = bindProject(builder);
    bPM = bindProject(pm);
    const assignmentId = control.create({ projectId: builder.id, requestId: rid(), authority: { hold: [`project:${pm.id}`] } }, OPERATOR).assignment.assignmentId;
    control.hold({ assignmentId, requestId: rid(), reasonCode: 'boundary' }, { principal: `project:${pm.id}` });

    savedPull = behindOrigin.pullFastForward;
    savedDetect = serverInfo.detectRestartMechanism;
    // Default stub for every test that doesn't override it, so a test that
    // forgets to set its own expectation cannot fall through to a real spawn.
    behindOrigin.pullFastForward = async () => ({ ok: false, code: 'PULL_NOT_SAFE', error: 'unstubbed test default', fromSha: null, toSha: null });
    serverInfo.detectRestartMechanism = () => null;

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    op = operatorHeaders(server);
  });

  after(async () => {
    behindOrigin.pullFastForward = savedPull;
    serverInfo.detectRestartMechanism = savedDetect;
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * @returns {Promise<{status: number, data: object|null}>}
   */
  function send(headers) {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: '/api/update/pull', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': 0, ...headers }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data;
          try { data = JSON.parse(raw); } catch { data = null; }
          resolve({ status: res.statusCode, data });
        });
      });
      r.on('error', reject);
      r.end('');
    });
  }

  it('an unattributable caller is refused before the control gate (#2233)', async () => {
    const r = await send({});
    assert.equal(r.status, 403);
    assert.equal(r.data.code, 'LAUNCH_BINDING_REQUIRED');
  });

  it('a clear project caller is refused 403 OPERATOR_ONLY — this route is operator-only, unlike restart/update-apply (P20)', async () => {
    const r = await send(bPM.headers);
    assert.equal(r.status, 403);
    assert.equal(r.data.code, 'OPERATOR_ONLY');
  });

  it('the held Builder is ALSO refused 403 OPERATOR_ONLY, not 423 — the identity gate runs first, so a refused caller learns nothing else', async () => {
    const r = await send(bBuilder.headers);
    assert.equal(r.status, 403);
    assert.equal(r.data.code, 'OPERATOR_ONLY');
  });

  it('a clear caller (the operator) reaches the action; 409 PULL_NOT_SAFE when the fresh recheck fails', async () => {
    // Also proves the operator is not refused by a hold scoped to a different
    // project (`builder`, here) — the same control-gate behavior
    // test/control-surfaces.test.js's "operator passes a readable held lane"
    // case pins for /api/server/restart and /api/update/apply.
    behindOrigin.pullFastForward = async () => ({ ok: false, code: 'PULL_NOT_SAFE', error: 'the working tree is not clean', fromSha: null, toSha: null });
    const r = await send(op);
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'PULL_NOT_SAFE');
    assert.match(r.data.error, /not clean/);
  });

  it('409 MERGE_FAILED when the ff-only merge itself refuses', async () => {
    behindOrigin.pullFastForward = async () => ({ ok: false, code: 'MERGE_FAILED', error: 'fatal: Not possible to fast-forward, aborting.', fromSha: 'a'.repeat(40), toSha: null });
    const r = await send(op);
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'MERGE_FAILED');
  });

  it('500 GIT_ERROR when git itself is unavailable', async () => {
    behindOrigin.pullFastForward = async () => ({ ok: false, code: 'GIT_ERROR', error: 'git not found', fromSha: null, toSha: null });
    const r = await send(op);
    assert.equal(r.status, 500);
    assert.equal(r.data.code, 'GIT_ERROR');
  });

  it('200 with the SHA range and a restartMechanism on success', async () => {
    behindOrigin.pullFastForward = async () => ({ ok: true, code: null, error: null, fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40) });
    serverInfo.detectRestartMechanism = () => 'launchd';
    const r = await send(op);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ok: true, fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40), restartMechanism: 'launchd' });
  });

  it('restartMechanism is null, not omitted, when no mechanism is available (bare-node)', async () => {
    behindOrigin.pullFastForward = async () => ({ ok: true, code: null, error: null, fromSha: 'c'.repeat(40), toSha: 'd'.repeat(40) });
    serverInfo.detectRestartMechanism = () => null;
    const r = await send(op);
    assert.equal(r.status, 200);
    assert.equal(r.data.restartMechanism, null);
  });

  it('409 CHECK_DISABLED when the operator turned the behind-origin check off — a direct call must not merge anyway just because it skipped the gated button', async () => {
    const cfg = store.config.load();
    store.config.save({ ...cfg, behindOriginCheckEnabled: false });
    let merged = false;
    behindOrigin.pullFastForward = async () => { merged = true; return { ok: true, code: null, error: null, fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40) }; };
    try {
      const r = await send(op);
      assert.equal(r.status, 409);
      assert.equal(r.data.code, 'CHECK_DISABLED');
      assert.equal(merged, false, 'pullFastForward must never be reached once the switch is off');
    } finally {
      store.config.save(cfg);
    }
  });

  it('409 CHECK_DISABLED under the TC_BEHIND_ORIGIN_DISABLED env kill switch too (CI, sandboxes)', async () => {
    const saved = process.env[behindOrigin.ENV_KILL_SWITCH];
    process.env[behindOrigin.ENV_KILL_SWITCH] = '1';
    try {
      const r = await send(op);
      assert.equal(r.status, 409);
      assert.equal(r.data.code, 'CHECK_DISABLED');
    } finally {
      if (saved === undefined) delete process.env[behindOrigin.ENV_KILL_SWITCH];
      else process.env[behindOrigin.ENV_KILL_SWITCH] = saved;
    }
  });
});
