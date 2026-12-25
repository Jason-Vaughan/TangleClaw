'use strict';

/*
 * #345 — the machine-wide health detectors behind GET /api/system/health.
 *
 * Each detector has THREE states and every one of them is driven here through
 * injected probes: fired, clear, and unknown-with-reason. The property under
 * test throughout is that a probe which could not run never comes back as
 * `clear` — the mutation each unknown-case guard catches is "fold the failed
 * reading into the healthy branch", which is how the watcher's own 0-on-error
 * reading would render if it were reused as-is.
 *
 * The other property is that NOTHING here holds the event loop: the ttyd reading is
 * cached and refreshed off the request path, so a measurement that never
 * completes cannot hold the route, and other requests are served while `tmux` is
 * being asked (#3987).
 */

const { describe, it, beforeEach, afterEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { execFileSync } = childProcess;
const { setLevel } = require('../lib/logger');
const lift = require('./helpers/lift');

setLevel('error');

const systemHealth = require('../lib/system-health');

/**
 * A `fs.statfsSync`-shaped answer for a given used-percent (#3318), at a
 * fixed `bsize`/`blocks` so a test's own math is easy to eyeball.
 * @param {number} usedPct
 * @param {number} [blocks]
 * @returns {{bsize: number, blocks: number, bavail: number}}
 */
function STATFS(usedPct, blocks = 1000) {
  return { bsize: 4096, blocks, bavail: Math.round(blocks * (1 - usedPct / 100)) };
}

const DARWIN = {
  platform: () => 'darwin', homedir: () => '/Users/op',
  // #3974: the real probe runs up to three blocking `tmux` calls against this
  // machine's own tmux server. A test about that server overrides this.
  tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: false, anchorAlive: false, readable: null }),
  // #3318: deterministic "nothing to see here" defaults so every test in
  // this file that spreads DARWIN gets a fixed, clear disk-space reading
  // (10% used, well under the 85% default threshold) rather than this test
  // MACHINE's own real, unpredictable disk usage — a test that wants to
  // exercise disk-space logic itself overrides these three directly.
  diskWarningThresholdPercent: () => 85,
  basePath: () => '/fake/base',
  statfs: () => STATFS(10)
};

/**
 * A healthy ttyd reading, in the shape `ttydWatcher.measureLeak` really returns.
 *
 * Every field the producer emits is carried here deliberately — the reading's
 * identity (`generation`, `sampledAt`), the unconfirmed `transient` count, the
 * kill-switch state and the last receipt: a fixture missing a field the real
 * producer emits makes every branch that reads it unreachable, so the test
 * passes while the code is unexercised.
 */
function healthyLeak(overrides) {
  return {
    pid: 4242,
    generation: '4242@Fri Sep 25 11:28:54 2026',
    sampledAt: Date.parse('2026-09-25T18:40:00Z'),
    pool: { exhausted: false, used: 40, cap: 511, ratio: 0.078 },
    orphans: 1,
    transient: 0,
    orphanGate: false,
    orphanThreshold: 20,
    ptyThresholdRatio: 0.85,
    wedgeAgeMs: 30 * 1000,
    disabled: false,
    disabledBy: null,
    lastReceipt: null,
    ...overrides
  };
}

/**
 * How long a test waits before it calls something hung. It only turns a hang
 * into a failure and is never a claim about speed (#3974): a busy host may need
 * many times longer than an idle one for the same work.
 */
const HANG_MS = 30000;

/**
 * Wait until something has happened, however long this host takes for it.
 * @param {() => boolean} happened - Checked every 20 ms.
 * @param {string} missing - What never happened; the failure when it does not.
 * @returns {Promise<void>}
 */
async function waitUntil(happened, missing) {
  const giveUpAt = Date.now() + HANG_MS;
  while (!happened()) {
    assert.ok(Date.now() < giveUpAt, `${missing} (gave up after ${HANG_MS} ms)`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A restart-impact probe that classifies the range as code the server loads. */
const EXECUTABLE = () => ({ impact: 'executable' });

/** A clean server-info snapshot. */
function syncedInfo(overrides) {
  return {
    startupSha: 'abcdef1234567',
    currentDiskSha: 'abcdef1234567',
    isStale: false,
    staleUnknownReason: null,
    commitsAhead: 0,
    runningVersion: '5.18.0',
    diskVersion: '5.18.0',
    restartMechanism: 'launchctl',
    ...overrides
  };
}

/**
 * Classify the ttyd condition with a fresh cache: the first call starts the
 * measurement, settling it lands the reading, the second call classifies it.
 * @param {object} probes - Probe overrides.
 * @returns {Promise<object>} The condition.
 */
async function ttydVerdict(probes) {
  systemHealth._setProbes({ ...DARWIN, ...probes });
  systemHealth.detectTtydLeak();
  await systemHealth._settleTtyd();
  return systemHealth.detectTtydLeak();
}

describe('lib/system-health (#345)', () => {
  beforeEach(() => systemHealth._reset());
  afterEach(() => systemHealth._reset());

  describe('detectTtydLeak', () => {
    it('is clear (not applicable) off macOS and off Linux without measuring anything', async () => {
      let measured = false;
      systemHealth._setProbes({ platform: () => 'win32', measureLeak: async () => { measured = true; return healthyLeak(); } });
      const c = systemHealth.detectTtydLeak();
      await systemHealth._settleTtyd();
      assert.equal(c.state, 'clear');
      assert.match(c.detail, /not applicable on win32/);
      assert.equal(c.applicable, false, 'said as a value, so certification can refuse without reading detail');
      assert.equal(measured, false, 'no launchctl/ps on a platform that has neither');
    });

    describe('on Linux (#2934)', () => {
      it('fires when the kernel-wide PTY pool crosses the 85% threshold', () => {
        systemHealth._setProbes({
          platform: () => 'linux',
          readLinuxPtyNr: () => '870\n',
          readLinuxPtyMax: () => '1000\n'
        });
        const c = systemHealth.detectTtydLeak();
        assert.equal(c.state, 'fired');
        assert.match(c.detail, /PTY pool 870\/1000 slots in use \(threshold 85%\)/);
        assert.equal(c.remediation, 'systemctl --user restart tangleclaw-ttyd.service');
        assert.deepEqual(c.reading.pool, { used: 870, cap: 1000, exhausted: true });
      });

      it('is clear under the threshold', () => {
        systemHealth._setProbes({
          platform: () => 'linux',
          readLinuxPtyNr: () => '12',
          readLinuxPtyMax: () => '4096'
        });
        const c = systemHealth.detectTtydLeak();
        assert.equal(c.state, 'clear');
        assert.match(c.detail, /PTY pool 12\/4096 slots in use/);
        assert.deepEqual(c.reading.pool, { used: 12, cap: 4096, exhausted: false });
      });

      it('is unknown, not clear, when /proc cannot be read', () => {
        systemHealth._setProbes({
          platform: () => 'linux',
          readLinuxPtyNr: () => { throw new Error('ENOENT'); },
          readLinuxPtyMax: () => '4096'
        });
        const c = systemHealth.detectTtydLeak();
        assert.equal(c.state, 'unknown');
        assert.match(c.detail, /could not read \/proc\/sys\/kernel\/pty\/nr/);
      });

      it('is unknown, not clear, when /proc content does not parse as a number', () => {
        systemHealth._setProbes({
          platform: () => 'linux',
          readLinuxPtyNr: () => 'not-a-number',
          readLinuxPtyMax: () => '4096'
        });
        const c = systemHealth.detectTtydLeak();
        assert.equal(c.state, 'unknown');
        assert.match(c.detail, /did not parse as numbers/);
      });

      it('is unknown, not clear, on trailing junk a bare parseInt would silently accept', () => {
        // THE MUTATION THIS CATCHES: `parseInt('870junk', 10)` returns the
        // finite number 870, so a `Number.isFinite` check alone reads a
        // truncated/corrupted procfs line as a real, merely-smaller count.
        systemHealth._setProbes({
          platform: () => 'linux',
          readLinuxPtyNr: () => '870junk',
          readLinuxPtyMax: () => '4096'
        });
        const c = systemHealth.detectTtydLeak();
        assert.equal(c.state, 'unknown');
        assert.match(c.detail, /did not parse as numbers/);
      });

      it('is unknown, not clear, on a negative count a bare parseInt would silently accept', () => {
        // THE MUTATION THIS CATCHES: `parseInt('-1', 10)` is finite too, so
        // the old `!Number.isFinite(nr)` guard let a negative (impossible)
        // PTY count through as though it were a real reading.
        systemHealth._setProbes({
          platform: () => 'linux',
          readLinuxPtyNr: () => '-1',
          readLinuxPtyMax: () => '4096'
        });
        const c = systemHealth.detectTtydLeak();
        assert.equal(c.state, 'unknown');
        assert.match(c.detail, /did not parse as numbers/);
      });

      it('never touches the macOS measureLeak probe', async () => {
        let measured = false;
        systemHealth._setProbes({
          platform: () => 'linux',
          measureLeak: async () => { measured = true; return healthyLeak(); },
          readLinuxPtyNr: () => '1',
          readLinuxPtyMax: () => '4096'
        });
        systemHealth.detectTtydLeak();
        await systemHealth._settleTtyd();
        assert.equal(measured, false);
      });
    });

    it('is unknown, not clear, before the first measurement has landed', () => {
      // THE MUTATION THIS CATCHES: serving a null reading through the clear
      // branch. Before the first reading exists nothing has been measured.
      systemHealth._setProbes({ ...DARWIN, measureLeak: () => new Promise(() => {}) });
      const c = systemHealth.detectTtydLeak();
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /first measurement is still running/);
    });

    it('never awaits the measurement — a probe that never completes does not delay the verdict', async () => {
      // THE MUTATION THIS CATCHES: `await probes.measureLeak()` on the request
      // path, which is the BLOCKING finding: `ps -A` stalls during the very
      // incident this detects.
      //
      // The probe NEVER settles, so a getHealth that awaited it could never
      // resolve: resolving at all is the proof, and no elapsed-time bound is
      // involved. The other probes are stubbed so the answer does not depend on
      // git, the filesystem or the network on a loaded host. The race below is
      // only a hang detector, so a regression fails instead of stalling the run.
      let probeStarted = false;
      systemHealth._setProbes({
        ...DARWIN,
        measureLeak: () => { probeStarted = true; return new Promise(() => {}); },
        serverInfo: () => syncedInfo(),
        restartImpact: EXECUTABLE,
        probeDir: async () => ({ entries: 3 })
      });
      const HUNG = Symbol('hung');
      let guard;
      const health = await Promise.race([
        systemHealth.getHealth(),
        new Promise((resolve) => { guard = setTimeout(() => resolve(HUNG), 30000); })
      ]);
      clearTimeout(guard);
      assert.notEqual(health, HUNG, 'getHealth waited on a measurement that never completes');
      assert.equal(probeStarted, true, 'the measurement was started, so resolving is not vacuous');
      assert.equal(health.conditions[0].state, 'unknown');
    });

    it('is clear when both gates were read and neither tripped', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak() });
      assert.equal(c.state, 'clear');
      assert.match(c.detail, /40\/511/);
      assert.match(c.detail, /1 leaked/);
    });

    it('fires on pool exhaustion with the kickstart remediation', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ pool: { exhausted: true, used: 480, cap: 511, ratio: 0.94 } }) });
      assert.equal(c.state, 'fired');
      assert.match(c.detail, /480\/511/);
      assert.equal(c.remediation, 'launchctl kickstart -k gui/$(id -u)/com.tangleclaw.ttyd');
    });

    it('fires on the orphan gate alone, even with a healthy pool ratio (#380)', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ orphans: 90 }) });
      assert.equal(c.state, 'fired');
      assert.match(c.detail, /90 leaked tmux clients/);
    });

    // #1245 — the count is CONFIRMED wedges only, the number the watcher acts
    // on. A reconnect burst's children are exiting but not yet confirmed; the
    // panel names them separately, so a burst is visible without reading as a
    // leak and without inviting a restart that would only make another burst.
    it('does not fire on a reconnect burst — unconfirmed exiting children are named, not counted', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ orphans: 0, transient: 25 }) });
      assert.equal(c.state, 'clear');
      assert.match(c.detail, /0 leaked tmux clients/);
      assert.match(c.detail, /25 more exiting but not yet confirmed wedged \(not yet seen exiting for 30s\)/);
    });

    it('fires on confirmed wedges and names the unconfirmed burst beside them', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ orphans: 22, transient: 6 }) });
      assert.equal(c.state, 'fired');
      assert.match(c.detail, /22 leaked tmux clients under ttyd \(threshold 20\)/);
      assert.match(c.detail, /6 more exiting but not yet confirmed/);
    });

    it('says nothing about transients when there are none', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ orphans: 25 }) });
      assert.equal(c.state, 'fired');
      assert.ok(!/not yet confirmed/.test(c.detail), c.detail);
    });

    // The kill switch (R22 Q5): with the watcher off nothing restarts a leaking
    // ttyd, so a healthy reading can never read as clear.
    it('is unknown — never clear — while the watcher is disabled, and names the switch', async () => {
      const c = await ttydVerdict({
        measureLeak: async () => healthyLeak({ disabled: true, disabledBy: 'TANGLECLAW_TTYD_WATCHER=off' })
      });
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /ttyd watcher is disabled \(TANGLECLAW_TTYD_WATCHER=off\)/);
      assert.match(c.detail, /40\/511 slots in use; 1 leaked tmux clients/, 'the counts are still shown');
    });

    // With the watcher off, the panel is the only thing left that can prompt a
    // restart, so a leak it can see must never be downgraded to "Could not check".
    it('still FIRES on a full pool or confirmed wedges while the watcher is disabled, and says to act by hand', async () => {
      const off = { disabled: true, disabledBy: 'TANGLECLAW_TTYD_WATCHER=off' };
      const pool = await ttydVerdict({ measureLeak: async () => healthyLeak({ ...off, pool: { exhausted: true, used: 480, cap: 511, ratio: 0.94 } }) });
      assert.equal(pool.state, 'fired');
      assert.match(pool.detail, /disabled .*restart it by hand/);
      systemHealth._reset();
      const orphans = await ttydVerdict({ measureLeak: async () => healthyLeak({ ...off, orphans: 25 }) });
      assert.equal(orphans.state, 'fired');
    });

    // The payload's `checkedAt` is the REQUEST time. Which ttyd and when it was
    // sampled have to travel with the verdict, or the panel and the watcher can
    // appear to disagree about the same instant (R22 Q2).
    it('carries the reading\'s own pid, generation and sample time, and the last receipt', async () => {
      const receipt = { at: 1, reason: 'orphan-children', from: { pid: 1, generation: 'g1' }, to: { pid: 4242, generation: 'g2' }, outcome: 'ok' };
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ lastReceipt: receipt }) });
      assert.deepEqual(c.reading, {
        pid: 4242,
        generation: '4242@Fri Sep 25 11:28:54 2026',
        sampledAt: '2026-09-25T18:40:00.000Z',
        wedged: 1,
        orphanGate: false,
        pool: { used: 40, cap: 511 },
        binary: null,
        managed: null
      });
      assert.deepEqual(c.lastReceipt, receipt);
    });

    // Release-candidate certification (#1949) judges the wedged count, the
    // orphan gate and pool use from this reading, so they travel as values a
    // machine can compare, and unmeasured stays null rather than becoming 0.
    it('carries the wedged count, orphan gate and pool use as values', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ orphans: 0, orphanGate: false }) });
      assert.equal(c.reading.wedged, 0);
      assert.equal(c.reading.orphanGate, false);
      assert.deepEqual(c.reading.pool, { used: 40, cap: 511 });
      systemHealth._reset();
      const blind = await ttydVerdict({ measureLeak: async () => healthyLeak({ orphans: null, orphanGate: null, pool: null }) });
      assert.equal(blind.reading.wedged, null);
      assert.equal(blind.reading.orphanGate, null);
      assert.equal(blind.reading.pool, null);
    });

    // #1245, ADR 0018: the fix lives in the owned runtime. A machine still on
    // the Homebrew ttyd is not fixed, whatever its counts say today, and the
    // live certification must be able to see which binary it is measuring.
    it('says when launchd is running a binary other than the owned runtime', async () => {
      const managedTtydPath = () => '/Users/op/.tangleclaw/bin/ttyd';
      const c = await ttydVerdict({ managedTtydPath, measureLeak: async () => healthyLeak({ binary: '/opt/homebrew/bin/ttyd' }) });
      assert.equal(c.state, 'clear', 'a note, not a state change');
      assert.match(c.detail, /ttyd is running \/opt\/homebrew\/bin\/ttyd, not the owned runtime \/Users\/op\/\.tangleclaw\/bin\/ttyd, so the #1245 leak fix is not in force/);
      assert.equal(c.reading.binary, '/opt/homebrew/bin/ttyd');
      assert.equal(c.reading.managed, false);
    });

    it('says the binary is UNKNOWN — not "not managed" — when the probe could not read it', async () => {
      const managedTtydPath = () => '/Users/op/.tangleclaw/bin/ttyd';
      const c = await ttydVerdict({ managedTtydPath, measureLeak: async () => healthyLeak({ binary: null }) });
      assert.equal(c.reading.managed, null);
      assert.match(c.detail, /could not read which ttyd binary launchd is running/);
      assert.ok(!/not the owned runtime/.test(c.detail), c.detail);
    });

    it('says nothing extra when launchd runs the owned runtime, and marks the reading managed', async () => {
      const managedTtydPath = () => '/Users/op/.tangleclaw/bin/ttyd';
      const c = await ttydVerdict({ managedTtydPath, measureLeak: async () => healthyLeak({ binary: '/Users/op/.tangleclaw/bin/ttyd' }) });
      assert.ok(!/not in force/.test(c.detail), c.detail);
      assert.equal(c.reading.managed, true);
    });

    it('drops a cached reading once ttyd has been replaced, instead of serving the dead process\'s counts', async () => {
      let latest = '4242@Fri Sep 25 11:28:54 2026';
      let calls = 0;
      const c1 = await ttydVerdict({
        latestGeneration: () => latest,
        measureLeak: async () => { calls++; return healthyLeak({ orphans: 25 }); }
      });
      assert.equal(c1.state, 'fired');
      latest = '5555@Fri Sep 25 12:00:00 2026';
      const c2 = systemHealth.detectTtydLeak();
      assert.equal(c2.state, 'unknown');
      assert.match(c2.detail, /ttyd has restarted since the last reading/);
      await systemHealth._settleTtyd();
      assert.equal(calls, 2, 'a restart forces a re-measurement inside the TTL');
    });

    it('fires on the orphan gate when the pool reading failed — a broken pool never suppresses a leak', async () => {
      assert.equal((await ttydVerdict({ measureLeak: async () => healthyLeak({ pool: null, orphans: 25 }) })).state, 'fired');
    });

    it('is unknown when ttyd is not running under launchd', async () => {
      const c = await ttydVerdict({ measureLeak: async () => ({ pid: null, pool: null, orphans: null, orphanThreshold: 20, ptyThresholdRatio: 0.85 }) });
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /com\.tangleclaw\.ttyd is not running/);
    });

    it('is unknown, not clear, when the pool could not be read and the orphan count is low', async () => {
      // THE MUTATION THIS CATCHES: `if (poolFired || orphanFired) fired else clear` —
      // the watcher's fail-safe shape, which is right for a kickstart decision
      // and wrong for a panel that would then call a broken reading healthy.
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ pool: null }) });
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /could not read PTY pool/);
    });

    it('is unknown, not clear, when ps failed and the pool is fine', async () => {
      const c = await ttydVerdict({ measureLeak: async () => healthyLeak({ orphans: null }) });
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /ttyd child processes/);
    });

    it('is unknown with the error when the measurement rejects', async () => {
      const c = await ttydVerdict({ measureLeak: async () => { throw new Error('boom'); } });
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /boom/);
    });

    it('serves one reading per TTL however many requests arrive, then refreshes once', async () => {
      // THE MUTATION THIS CATCHES: measuring on every request (the per-tab
      // per-minute spawn storm), or never refreshing a stale reading.
      let now = 1_000_000;
      let calls = 0;
      systemHealth._setProbes({ ...DARWIN, now: () => now, measureLeak: async () => { calls++; return healthyLeak({ orphans: calls }); } });
      systemHealth.detectTtydLeak();
      await systemHealth._settleTtyd();
      for (let i = 0; i < 5; i++) systemHealth.detectTtydLeak();
      await systemHealth._settleTtyd();
      assert.equal(calls, 1, 'five polls inside the TTL cost no measurement');
      now += systemHealth.TTYD_CACHE_TTL_MS;
      const stale = systemHealth.detectTtydLeak();
      assert.match(stale.detail, /1 leaked/, 'the stale reading is served while the refresh runs');
      systemHealth.detectTtydLeak();
      await systemHealth._settleTtyd();
      assert.equal(calls, 2, 'one refresh, single-flighted across the two stale polls');
      assert.match(systemHealth.detectTtydLeak().detail, /2 leaked/);
    });

    it('keeps the last good reading when a later refresh never completes', async () => {
      let now = 1_000_000;
      let hang = false;
      systemHealth._setProbes({ ...DARWIN, now: () => now, measureLeak: () => (hang ? new Promise(() => {}) : Promise.resolve(healthyLeak())) });
      systemHealth.detectTtydLeak();
      await systemHealth._settleTtyd();
      hang = true;
      now += systemHealth.TTYD_CACHE_TTL_MS;
      assert.equal(systemHealth.detectTtydLeak().state, 'clear');
    });
  });

  describe('warm', () => {
    it('starts the first measurement on macOS and skips it elsewhere', async () => {
      let calls = 0;
      systemHealth._setProbes({ ...DARWIN, measureLeak: async () => { calls++; return healthyLeak(); } });
      systemHealth.warm();
      await systemHealth._settleTtyd();
      assert.equal(calls, 1);
      assert.equal(systemHealth.detectTtydLeak().state, 'clear', 'the first poll after boot finds a reading');

      systemHealth._reset();
      systemHealth._setProbes({ platform: () => 'linux', measureLeak: async () => { calls++; return healthyLeak(); } });
      systemHealth.warm();
      await systemHealth._settleTtyd();
      assert.equal(calls, 1, 'nothing to warm where the condition cannot exist');
    });
  });

  describe('detectStaleServer', () => {
    it('is clear when the running SHA matches disk', async () => {
      systemHealth._setProbes({ serverInfo: () => syncedInfo() });
      const c = await systemHealth.detectStaleServer();
      assert.equal(c.state, 'clear');
      assert.match(c.detail, /abcdef1/);
    });

    it('fires on a SHA delta with the launchctl restart as remediation', async () => {
      systemHealth._setProbes({ serverInfo: () => syncedInfo({ isStale: true, currentDiskSha: '9999999abcdef', commitsAhead: 3 }) , restartImpact: EXECUTABLE });
      const c = await systemHealth.detectStaleServer();
      assert.equal(c.state, 'fired');
      assert.match(c.detail, /abcdef1.*9999999.*3 commits ahead/);
      assert.equal(c.remediation, 'launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server');
    });

    it('leads with versions when a release is downloaded but not running', async () => {
      systemHealth._setProbes({ serverInfo: () => syncedInfo({ isStale: true, diskVersion: '5.19.0' }) , restartImpact: EXECUTABLE });
      const c = await systemHealth.detectStaleServer();
      assert.equal(c.state, 'fired');
      assert.match(c.detail, /running v5\.18\.0, v5\.19\.0 is on disk/);
    });

    it('names a manual restart when no restart mechanism exists', async () => {
      systemHealth._setProbes({ serverInfo: () => syncedInfo({ isStale: true, restartMechanism: null }) , restartImpact: EXECUTABLE });
      const c = await systemHealth.detectStaleServer();
      assert.equal(c.state, 'fired');
      assert.match(c.remediation, /Restart the TangleClaw server process/);
    });

    it('is clear for a records-only range, saying no restart is needed (#1678)', async () => {
      const seen = [];
      systemHealth._setProbes({
        serverInfo: () => syncedInfo({ isStale: true, currentDiskSha: '9999999abcdef', commitsAhead: 2 }),
        restartImpact: (info) => { seen.push([info.startupSha, info.currentDiskSha]); return { impact: 'records-only' }; }
      });
      const c = await systemHealth.detectStaleServer();
      assert.equal(c.state, 'clear');
      assert.match(c.detail, /abcdef1.*9999999.*records-only commits, no restart needed/);
      assert.deepEqual(seen, [['abcdef1234567', '9999999abcdef']], 'classifies the running-to-disk range');
    });

    it('fires for a mixed range', async () => {
      systemHealth._setProbes({ serverInfo: () => syncedInfo({ isStale: true }), restartImpact: () => ({ impact: 'mixed' }) });
      const c = await systemHealth.detectStaleServer();
      assert.equal(c.state, 'fired');
      assert.doesNotMatch(c.detail, /unknown|no restart/);
    });

    for (const [label, probe] of [
      ['pending', () => ({ impact: 'pending' })],
      ['unknown', () => ({ impact: 'unknown' })],
      ['absent', () => null],
      ['throwing', () => { throw new Error('boom'); }]
    ]) {
      it(`stays fired when the restart impact is ${label}: missing evidence never clears it`, async () => {
        systemHealth._setProbes({ serverInfo: () => syncedInfo({ isStale: true }), restartImpact: probe });
        const c = await systemHealth.detectStaleServer();
        assert.equal(c.state, 'fired');
        assert.match(c.detail, /restart impact unknown/);
      });
    }

    it('does not classify anything when the server is not stale', async () => {
      let calls = 0;
      systemHealth._setProbes({ serverInfo: () => syncedInfo(), restartImpact: () => { calls += 1; return { impact: 'records-only' }; } });
      assert.equal((await systemHealth.detectStaleServer()).state, 'clear');
      assert.equal(calls, 0);
    });

    it('is unknown with the server-info reason when isStale is null (#1118)', async () => {
      // THE MUTATION THIS CATCHES: `if (!info.isStale) clear` — the bare-falsy
      // check that once rendered an undetectable server as healthy.
      systemHealth._setProbes({ serverInfo: () => syncedInfo({ isStale: null, staleUnknownReason: 'current git SHA read failed' }) });
      const c = await systemHealth.detectStaleServer();
      assert.equal(c.state, 'unknown');
      assert.equal(c.detail, 'current git SHA read failed');
    });

    for (const [when, serverInfo] of [
      ['at once', () => { throw new Error('no git'); }],
      ['later', async () => { throw new Error('no git'); }]
    ]) {
      it(`is unknown when server-info itself throws, ${when}`, async () => {
        systemHealth._setProbes({ serverInfo });
        const c = await systemHealth.detectStaleServer();
        assert.equal(c.state, 'unknown');
        assert.match(c.detail, /no git/);
      });
    }
  });

  describe('detectFullDiskAccess', () => {
    it('is clear (not applicable) off macOS without probing', async () => {
      let probed = false;
      systemHealth._setProbes({ platform: () => 'linux', homedir: () => '/home/op', probeDir: async () => { probed = true; return { entries: 1 }; } });
      const c = await systemHealth.detectFullDiskAccess();
      assert.equal(c.state, 'clear');
      assert.match(c.detail, /no TCC gate/);
      assert.equal(probed, false);
    });

    it('probes ~/Documents and is clear when the read answers', async () => {
      const seen = [];
      systemHealth._setProbes({ ...DARWIN, probeDir: async (dir) => { seen.push(dir); return { entries: 12 }; } });
      const c = await systemHealth.detectFullDiskAccess();
      assert.equal(c.state, 'clear');
      assert.deepEqual(seen, ['/Users/op/Documents']);
      assert.match(c.detail, /12 entries/);
    });

    it('fires when the read never answered (the scanner deadline killed it), with a runnable fix and a prose hint', async () => {
      systemHealth._setProbes({ ...DARWIN, probeDir: async () => { const e = new Error('did not answer'); e.tcTimedOut = true; throw e; } });
      const c = await systemHealth.detectFullDiskAccess();
      assert.equal(c.state, 'fired');
      assert.match(c.detail, /did not answer within 5s/);
      assert.equal(c.remediation, 'launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server', 'the copyable line is a command');
      assert.match(c.hint, /Full Disk Access/);
      assert.match(c.hint, /which node/);
      assert.doesNotMatch(c.remediation, /System Settings/, 'prose stays out of the <code>');
    });

    it('fires on an EPERM/EACCES refusal too — a denied read is the TCC outcome, not a mystery', async () => {
      // THE MUTATION THIS CATCHES: routing a refusal into the generic unknown
      // branch. When macOS does answer, and answers no, that IS the missing grant.
      for (const code of ['EPERM', 'EACCES']) {
        systemHealth._setProbes({ ...DARWIN, probeDir: async () => { const e = new Error('refused'); e.code = code; throw e; } });
        const c = await systemHealth.detectFullDiskAccess();
        assert.equal(c.state, 'fired', code);
        assert.match(c.detail, new RegExp(`refused the read \\(${code}\\)`));
      }
    });

    it('fires on the cached backoff answer too — the condition is unchanged, only its cost', async () => {
      systemHealth._setProbes({ ...DARWIN, probeDir: async () => { const e = new Error('not trying again for 30s'); e.tcTimedOut = true; e.tcCached = true; throw e; } });
      assert.equal((await systemHealth.detectFullDiskAccess()).state, 'fired');
    });

    it('is unknown, not clear, when ~/Documents does not exist', async () => {
      // THE MUTATION THIS CATCHES: treating "nothing to read" as "read fine".
      systemHealth._setProbes({ ...DARWIN, probeDir: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } });
      const c = await systemHealth.detectFullDiskAccess();
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /does not exist/);
    });

    it('is unknown with the error for any other probe failure', async () => {
      systemHealth._setProbes({ ...DARWIN, probeDir: async () => { throw new Error('child crashed'); } });
      const c = await systemHealth.detectFullDiskAccess();
      assert.equal(c.state, 'unknown');
      assert.match(c.detail, /child crashed/);
    });

    // #3198: the resolved node identity and TCC-socket reading, on every
    // state — a Homebrew-upgrade-induced FDA loss and a stopped-session TCC
    // anchor problem must be visible even on an otherwise-clear read.
    describe('the #3198 node-identity and TCC-socket reading', () => {
      const MANAGED = '/Users/op/.tangleclaw/bin/node';
      const CLEAR_PROBES = { ...DARWIN, probeDir: async () => ({ entries: 1 }) };

      it('reports usingManagedNode true when the resolved execPath is the owned stable path', async () => {
        systemHealth._setProbes({
          ...CLEAR_PROBES, execPath: () => MANAGED, realpath: (p) => p, managedNodePath: () => MANAGED,
          tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: true, anchorAlive: true, readable: null })
        });
        const c = await systemHealth.detectFullDiskAccess();
        assert.equal(c.reading.usingManagedNode, true);
        assert.equal(c.reading.resolvedExecPath, MANAGED);
        assert.match(c.detail, /the owned, stable-path runtime/);
      });

      it('reports usingManagedNode false and flags the drift when node resolves through a Homebrew Cellar symlink', async () => {
        const cellar = '/opt/homebrew/Cellar/node@22/22.22.3/bin/node';
        systemHealth._setProbes({
          ...CLEAR_PROBES, execPath: () => '/opt/homebrew/bin/node', realpath: () => cellar, managedNodePath: () => MANAGED,
          tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: false, anchorAlive: false, readable: null })
        });
        const c = await systemHealth.detectFullDiskAccess();
        assert.equal(c.reading.usingManagedNode, false);
        assert.equal(c.reading.resolvedExecPath, cellar);
        assert.equal(c.reading.execPath, '/opt/homebrew/bin/node');
        assert.match(c.detail, /NOT the owned stable-path runtime/);
        assert.match(c.detail, new RegExp(cellar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      });

      it('reports the TCC-authorized socket as not running, distinct from running-without-its-anchor', async () => {
        systemHealth._setProbes({
          ...CLEAR_PROBES, execPath: () => MANAGED, realpath: (p) => p, managedNodePath: () => MANAGED,
          tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: false, anchorAlive: false, readable: null })
        });
        const notRunning = await systemHealth.detectFullDiskAccess();
        assert.deepEqual(notRunning.reading.tccSocket, { name: 'tangleclaw-tcc-authorized', running: false, anchorAlive: false, readable: null });
        assert.match(notRunning.detail, /tangleclaw-tcc-authorized tmux server is not running/);

        systemHealth._setProbes({
          ...CLEAR_PROBES, execPath: () => MANAGED, realpath: (p) => p, managedNodePath: () => MANAGED,
          tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: true, anchorAlive: false, readable: null })
        });
        const noAnchor = await systemHealth.detectFullDiskAccess();
        assert.equal(noAnchor.reading.tccSocket.anchorAlive, false);
        assert.match(noAnchor.detail, /running but its anchor session is gone/);
      });

      it('reports readable when the socket probe carries it (a caller-supplied cwd reached probeTccServerHealth)', async () => {
        systemHealth._setProbes({
          ...CLEAR_PROBES, execPath: () => MANAGED, realpath: (p) => p, managedNodePath: () => MANAGED,
          tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: true, anchorAlive: true, readable: true })
        });
        const c = await systemHealth.detectFullDiskAccess();
        assert.equal(c.reading.tccSocket.readable, true);
      });

      it('degrades resolvedExecPath to execPath, rather than failing the whole condition, when realpath throws', async () => {
        systemHealth._setProbes({
          ...CLEAR_PROBES, execPath: () => '/opt/homebrew/bin/node',
          realpath: () => { throw new Error('ENOENT: no such file'); },
          managedNodePath: () => MANAGED, tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: false, anchorAlive: false, readable: null })
        });
        const c = await systemHealth.detectFullDiskAccess();
        assert.equal(c.state, 'clear', 'an unreadable symlink is not itself an FDA failure');
        assert.equal(c.reading.resolvedExecPath, '/opt/homebrew/bin/node');
        assert.equal(c.reading.usingManagedNode, false);
      });

      it('degrades tccSocket to its own "nothing learned" shape, rather than failing the whole condition, when the socket probe throws', async () => {
        systemHealth._setProbes({
          ...CLEAR_PROBES, execPath: () => MANAGED, realpath: (p) => p, managedNodePath: () => MANAGED,
          tccSocketHealth: () => { throw new Error('tmux not on PATH'); }
        });
        const c = await systemHealth.detectFullDiskAccess();
        assert.equal(c.state, 'clear', 'a socket-probe failure is not itself an FDA failure');
        assert.deepEqual(c.reading.tccSocket, { name: null, running: false, anchorAlive: false, readable: null });
        assert.match(c.detail, /the TCC-authorized tmux server is not running/);
      });

      it('carries reading on a fired state too, not only clear', async () => {
        systemHealth._setProbes({
          ...DARWIN, probeDir: async () => { const e = new Error('refused'); e.code = 'EPERM'; throw e; },
          execPath: () => MANAGED, realpath: (p) => p, managedNodePath: () => MANAGED,
          tccSocketHealth: () => ({ socket: 'tangleclaw-tcc-authorized', running: true, anchorAlive: true, readable: null })
        });
        const c = await systemHealth.detectFullDiskAccess();
        assert.equal(c.state, 'fired');
        assert.equal(c.reading.usingManagedNode, true);
      });

      // PRR-A R1 BLOCKING 2: every other test in this describe block
      // overrides `tccSocketHealth` directly (as production code itself
      // never could — the override IS the test), so none of them can
      // prove the REAL, non-overridden probe actually measures readable in
      // production rather than leaving it permanently null. This one leaves
      // the probe alone and answers in the place of `tmux`.
      it('the real (non-overridden) tccSocketHealth probe measures whether the real ~/Documents is readable', async () => {
        const tmux = require('../lib/tmux');
        const { execFile } = tmux._async;
        const asked = [];
        tmux._async.execFile = (_bin, args, _options, done) => { asked.push(args); setImmediate(done, null, '', ''); };
        try {
          const { tccSocketHealth: _overridden, ...probes } = CLEAR_PROBES;
          systemHealth._setProbes(probes);
          const c = await systemHealth.detectFullDiskAccess();
          assert.deepEqual(asked.map((args) => args[2]), ['list-sessions', 'has-session', 'run-shell'], 'through the call that does not block (#3987)');
          assert.deepEqual(c.reading.tccSocket, { name: tmux.TCC_SOCKET, running: true, anchorAlive: true, readable: true });
          assert.ok(asked[2].at(-1).includes(`'${path.join(os.homedir(), 'Documents')}'`), 'rooted at the real home directory, not a placeholder');
        } finally {
          tmux._async.execFile = execFile;
        }
      });
    });
  });

  describe('detectDiskSpace (#3318, the 2026-11-26 disk-fill outage, #3315)', () => {
    it('is disabled, with a null disk summary, when the threshold is 0', () => {
      const c = systemHealth.detectDiskSpace({ ...DARWIN, diskWarningThresholdPercent: () => 0, statfs: () => { throw new Error('must not be called'); } });
      assert.equal(c.id, 'disk-space');
      assert.equal(c.state, systemHealth.STATE_CLEAR);
      assert.equal(c.disk, null);
      assert.match(c.detail, /disabled/);
    });

    it('is disabled, with a null disk summary, when the threshold is null', () => {
      const c = systemHealth.detectDiskSpace({ ...DARWIN, diskWarningThresholdPercent: () => null });
      assert.equal(c.state, systemHealth.STATE_CLEAR);
      assert.equal(c.disk, null);
    });

    it('is clear, with disk.status "ok", well under the threshold', () => {
      const c = systemHealth.detectDiskSpace({ ...DARWIN, statfs: () => STATFS(40) });
      assert.equal(c.state, systemHealth.STATE_CLEAR);
      assert.equal(c.disk.status, 'ok');
      assert.equal(c.disk.usedPct, 40);
      assert.equal(c.disk.thresholdPct, 85);
    });

    it('fires, with disk.status "warning", at or above the operator\'s own threshold', () => {
      const atThreshold = systemHealth.detectDiskSpace({ ...DARWIN, statfs: () => STATFS(85) });
      assert.equal(atThreshold.state, systemHealth.STATE_FIRED);
      assert.equal(atThreshold.disk.status, 'warning');

      const aboveThreshold = systemHealth.detectDiskSpace({ ...DARWIN, statfs: () => STATFS(90) });
      assert.equal(aboveThreshold.state, systemHealth.STATE_FIRED);
      assert.equal(aboveThreshold.disk.status, 'warning');
    });

    it('fires, with disk.status "critical", at or above the FIXED 95% ceiling, regardless of the operator\'s own threshold', () => {
      const c = systemHealth.detectDiskSpace({ ...DARWIN, diskWarningThresholdPercent: () => 98, statfs: () => STATFS(96) });
      assert.equal(c.state, systemHealth.STATE_FIRED);
      assert.equal(c.disk.status, 'critical');
    });

    it('a raised threshold moves the warning point, but never the critical ceiling', () => {
      const raised = systemHealth.detectDiskSpace({ ...DARWIN, diskWarningThresholdPercent: () => 98, statfs: () => STATFS(96) });
      assert.equal(raised.disk.thresholdPct, 98, 'the warning point moved to 98');
      assert.equal(raised.disk.status, 'critical', 'but 96% is still above the fixed 95% ceiling, unmoved by the operator\'s own setting');
      assert.equal(systemHealth.DISK_CRITICAL_THRESHOLD_PCT, 95);
    });

    it('is unknown, with a null disk summary, when the threshold probe itself throws', () => {
      const c = systemHealth.detectDiskSpace({ ...DARWIN, diskWarningThresholdPercent: () => { throw new Error('config unreadable'); } });
      assert.equal(c.state, systemHealth.STATE_UNKNOWN);
      assert.equal(c.disk, null);
      assert.match(c.detail, /config unreadable/);
    });

    it('is unknown, with a null disk summary, when the disk-usage probe itself throws', () => {
      const c = systemHealth.detectDiskSpace({ ...DARWIN, statfs: () => { throw new Error('statfs failed: ENOENT'); } });
      assert.equal(c.state, systemHealth.STATE_UNKNOWN);
      assert.equal(c.disk, null);
      assert.match(c.detail, /statfs failed/);
    });

    it('is unknown, never a divide-by-zero, when statfs answers no usable totals', () => {
      const c = systemHealth.detectDiskSpace({ ...DARWIN, statfs: () => ({ bsize: 0, blocks: 0, bavail: 0 }) });
      assert.equal(c.state, systemHealth.STATE_UNKNOWN);
      assert.equal(c.disk, null);
    });
  });

  describe('getHealth', () => {
    it('includes the top-level disk summary alongside the disk-space condition', async () => {
      systemHealth._setProbes({
        ...DARWIN, statfs: () => STATFS(40),
        measureLeak: async () => { throw new Error('ps gone'); },
        serverInfo: () => syncedInfo({ isStale: false }),
        restartImpact: EXECUTABLE,
        probeDir: async () => ({ entries: 3 })
      });
      systemHealth.warm();
      await systemHealth._settleTtyd();
      const health = await systemHealth.getHealth();
      assert.ok(health.disk);
      assert.equal(health.disk.usedPct, 40);
      assert.equal(health.disk.status, 'ok');
      const diskCondition = health.conditions.find((c) => c.id === 'disk-space');
      assert.deepEqual(diskCondition.disk, health.disk, 'the top-level summary and the condition\'s own disk field never disagree');
    });

    it('returns every condition with a timestamp, one broken probe never hiding the others', async () => {
      systemHealth._setProbes({
        ...DARWIN,
        measureLeak: async () => { throw new Error('ps gone'); },
        serverInfo: () => syncedInfo({ isStale: true, commitsAhead: 1, currentDiskSha: 'fffffff000000' }),
        restartImpact: EXECUTABLE,
        probeDir: async () => ({ entries: 3 })
      });
      systemHealth.warm();
      await systemHealth._settleTtyd();
      const health = await systemHealth.getHealth();
      assert.match(health.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.deepEqual(health.conditions.map((c) => [c.id, c.state]), [
        ['ttyd-leak', 'unknown'],
        ['stale-server', 'fired'],
        ['full-disk-access', 'clear'],
        // No listener is running in this process, so the Bridge is not required
        // and the condition is measured-and-absent rather than unknown.
        ['medusa-bridge', 'clear'],
        // DARWIN's own fixed, deterministic 10%-used reading (#3318).
        ['disk-space', 'clear']
      ]);
      for (const c of health.conditions) {
        assert.equal(typeof c.title, 'string');
        assert.equal(typeof c.detail, 'string');
        assert.equal(typeof c.remediation, 'string');
      }
    });
  });

describe('the Medusa Bridge condition (#1130)', () => {
  // Fires only when something DEPENDS on the Bridge. A condition that fires on
  // every install is one operators learn to ignore, and a host that never enabled
  // Medusa does not have a problem.

  it('is clear when no listener is running, without probing at all', async () => {
    let probed = false;
    const c = await systemHealth.detectMedusaBridge({
      medusaListenerCount: () => 0,
      medusaBridgeHealth: async () => { probed = true; return { healthy: true }; }
    });
    assert.equal(c.state, systemHealth.STATE_CLEAR);
    assert.equal(probed, false, 'a host with no listeners must not pay for a probe');
  });

  it('fires when listeners are running against an unusable Bridge, naming the code and the remedy', async () => {
    const c = await systemHealth.detectMedusaBridge({
      medusaListenerCount: () => 2,
      medusaBridgeHealth: async () => ({
        healthy: false, code: 'BRIDGE_ABSENT', detail: 'nothing answered anywhere',
        hint: 'install it', httpUrl: 'http://localhost:3009'
      })
    });
    assert.equal(c.state, systemHealth.STATE_FIRED);
    assert.match(c.detail, /2 listener/);
    assert.match(c.detail, /BRIDGE_ABSENT/);
    assert.equal(c.hint, 'install it');
    assert.match(c.remediation, /curl .*\/health/);
  });

  it('a probe that TIMED OUT is unknown, not fired — the panel must not assert a negative', async () => {
    // One layer up from the ABSENT/UNKNOWN split inside the probe: reporting
    // `fired` for a check that merely did not finish is the same false certainty,
    // wearing the panel's vocabulary instead of the probe's.
    const c = await systemHealth.detectMedusaBridge({
      medusaListenerCount: () => 2,
      medusaBridgeHealth: async () => ({
        healthy: false, code: 'BRIDGE_UNKNOWN',
        detail: 'the Bridge could not be checked within 2000ms',
        hint: 'This is a check that did not finish, not a Bridge that is missing.',
        httpUrl: 'http://localhost:3009'
      })
    });
    assert.equal(c.state, systemHealth.STATE_UNKNOWN);
    assert.notEqual(c.state, systemHealth.STATE_FIRED);
    assert.doesNotMatch(c.detail, /not usable/, 'an unfinished check states no verdict about the Bridge');
  });

  it('reports UNKNOWN, never clear, when the probe itself could not be made', async () => {
    // The three-state vocabulary is why this module was the right home: a probe
    // that could not run has not said the Bridge is fine.
    const c = await systemHealth.detectMedusaBridge({
      medusaListenerCount: () => 1,
      medusaBridgeHealth: async () => { throw new Error('probe exploded'); }
    });
    assert.equal(c.state, systemHealth.STATE_UNKNOWN);
    assert.notEqual(c.state, systemHealth.STATE_CLEAR);
    assert.match(c.detail, /probe exploded/);
  });

  it('reports UNKNOWN when even the listener count cannot be read', async () => {
    const c = await systemHealth.detectMedusaBridge({
      medusaListenerCount: () => { throw new Error('module gone'); }
    });
    assert.equal(c.state, systemHealth.STATE_UNKNOWN);
  });

  it('counts through the listener map, so the Project Master is covered', () => {
    // ADR 0008: the master has no sessions row and was the first listener the
    // install in #1130 saw fail. A sessions-table walk would skip exactly it.
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'system-health.js'), 'utf8');
    const fn = source.slice(source.indexOf('async function detectMedusaBridge'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.ok(!/store\.sessions|sessions\.getActive/.test(body),
      'the condition must not iterate the sessions table — that is what skips the master');
    assert.match(body, /medusaListenerCount/);
  });
});

  describe('GET /api/system/health', () => {
    const { createServer } = require('../server');
    const store = require('../lib/store');
    let server;
    let port;
    let tempDir;

    before(async () => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tangleclaw-system-health-test-'));
      store._setBasePath(tempDir);
      store.init();
      server = createServer();
      await new Promise((resolve) => { server.listen(0, () => { port = server.address().port; resolve(); }); });
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      store.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    /**
     * GET a path from the test server. The time limit is only a hang detector:
     * a route that never answers fails its test instead of stalling the run.
     * @param {string} urlPath - Request path.
     * @returns {Promise<{status: number, data: object}>}
     */
    function get(urlPath) {
      return new Promise((resolve, reject) => {
        const req = http.get({ hostname: '127.0.0.1', port, path: urlPath, timeout: HANG_MS }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('timeout', () => req.destroy(new Error(`GET ${urlPath} never answered (gave up after ${HANG_MS} ms)`)));
        req.on('error', reject);
      });
    }

    it('serves the detectors\' verdicts, including an unknown one, verbatim', async () => {
      systemHealth._setProbes({
        ...DARWIN,
        measureLeak: async () => healthyLeak({ orphans: 30 }),
        serverInfo: () => syncedInfo(),
        probeDir: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      });
      systemHealth.warm();
      await systemHealth._settleTtyd();
      const { status, data } = await get('/api/system/health');
      assert.equal(status, 200);
      assert.deepEqual(data.conditions.map((c) => c.state), ['fired', 'clear', 'unknown', 'clear', 'clear']);
      assert.equal(data.conditions[0].remediation, systemHealth.TTYD_REMEDIATION);
      assert.equal(data.conditions[2].hint, systemHealth.FDA_HINT);
    });

    it('answers promptly while the ttyd measurement never completes', async (t) => {
      // THE MUTATION THIS CATCHES: any `await` of the measurement on the route,
      // with or without a deadline of its own.
      //
      // The measurement never ends and no timer fires, so a route that waited,
      // for the reading or for a while, could never answer: answering at all is
      // the proof. No elapsed time is checked, because a busy host is slow for
      // reasons that are not the route's (#3974).
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
      let measuring = false;
      systemHealth._setProbes({
        ...DARWIN,
        measureLeak: () => { measuring = true; return new Promise(() => {}); },
        serverInfo: () => syncedInfo(),
        probeDir: async () => ({ entries: 0 })
      });
      const { status, data } = await get('/api/system/health');
      assert.equal(status, 200);
      assert.equal(measuring, true, 'the measurement was started, so answering is not vacuous');
      assert.equal(data.conditions[0].state, 'unknown');
    });

    it('is not swallowed by the plain /api/system stats route', async () => {
      systemHealth._setProbes({ ...DARWIN, measureLeak: async () => healthyLeak(), serverInfo: () => syncedInfo(), probeDir: async () => ({ entries: 0 }) });
      const { data } = await get('/api/system/health');
      assert.ok(Array.isArray(data.conditions), 'the health route answers with conditions, not CPU stats');
      assert.equal(data.cpu, undefined);
    });

    describe('while tmux has not answered yet (#3987)', () => {
      const tmux = require('../lib/tmux');
      const QUESTIONS = ['list-sessions', 'has-session', 'run-shell'];

      /**
       * Ask for the health report, and make another request during each question to `tmux`.
       *
       * `tmux` is a stand-in here, but a real program: for each question it
       * notes its process id and then waits to be released. So this measures no
       * time, which a busy host would spoil. The other request was either
       * answered while that program was still running, or it was not.
       * @param {object} probes - Probes to use instead of the real ones.
       * @param {number} patience - Seconds until the stand-in gives up and fails.
       * @returns {Promise<string[]>} The questions during which the other request was answered.
       */
      async function servedDuring(probes, patience) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tangleclaw-slow-tmux-'));
        fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
echo $$ > "${dir}/new" && mv "${dir}/new" "${dir}/$3.pid"
giveUpAt=$(($(date +%s) + ${patience}))
until [ -e "${dir}/$3.go" ] || [ "$(date +%s)" -ge $giveUpAt ]; do sleep 0.05; done
[ -e "${dir}/$3.go" ]
`, { mode: 0o755 });
        const realPath = process.env.PATH;
        const { execFile } = tmux._async;
        process.env.PATH = `${dir}:${realPath}`;
        // The stand-in decides when it ends, not the check's own time limits.
        tmux._async.execFile = (bin, args, options, done) => execFile(bin, args, { ...options, timeout: 0 }, done);
        try {
          const { tccSocketHealth: _overridden, ...rest } = DARWIN;
          systemHealth._setProbes({ ...rest, measureLeak: async () => healthyLeak(), serverInfo: () => syncedInfo(), probeDir: async () => ({ entries: 0 }), ...probes });
          const served = [];
          let reported = false;
          const report = get('/api/system/health').finally(() => { reported = true; });
          for (const question of QUESTIONS) {
            const pidFile = path.join(dir, `${question}.pid`);
            while (!reported && !fs.existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 10));
            if (reported) break;
            assert.equal((await get('/api/version')).status, 200);
            try {
              process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0);
              served.push(question);
            } catch { /* that program had already ended */ }
            fs.writeFileSync(path.join(dir, `${question}.go`), '');
          }
          assert.equal((await report).status, 200);
          return served;
        } finally {
          process.env.PATH = realPath;
          tmux._async.execFile = execFile;
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }

      it('serves other requests during every question — the mutation this catches is execSync back on this path', async () => {
        assert.deepEqual(await servedDuring({}, 30), QUESTIONS);
      });

      it('control: with the blocking check in its place, no other request is served', async () => {
        assert.deepEqual(await servedDuring({ tccSocketHealth: () => tmux.probeTccServerHealth({ cwd: '/' }) }, 1), []);
      });
    });
  });
});

describe('GET /api/health — public assets (#1368)', () => {
  // #1368 — a moved or renamed install directory leaves the server running
  // but serving no UI: every route under public/ 404s while the API itself
  // stays up. _checkPublicAssets is the detector; GET /api/health is where
  // it surfaces. The route always resolves PUBLIC_DIR to this repo's real
  // `public/` directory (which is always present in CI), so the degraded
  // branch is exercised directly against `_checkPublicAssets`, which takes
  // the directory as a parameter for exactly this reason; the wiring from
  // that helper into the route's `allOk`/`services.assets` is pinned by
  // source probes below rather than by moving the real directory out from
  // under a server that's live in another test file.
  const { _checkPublicAssets } = require('../server');

  describe('_checkPublicAssets', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-public-assets-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it('is true when the directory and index.html both exist', () => {
      fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
      assert.equal(_checkPublicAssets(dir), true);
    });

    it('is false when the directory itself is missing', () => {
      assert.equal(_checkPublicAssets(path.join(dir, 'no-such-dir')), false);
    });

    it('is false when the directory exists but index.html does not', () => {
      assert.equal(_checkPublicAssets(dir), false);
    });

    it('is false when index.html is a directory, not a file — mere existence is not health (R-Gate R1)', () => {
      fs.mkdirSync(path.join(dir, 'index.html'));
      assert.equal(_checkPublicAssets(dir), false);
    });

    it('is false when index.html exists but is unreadable (R-Gate R1)', (t) => {
      if (process.getuid && process.getuid() === 0) {
        t.skip('root bypasses file permissions, so chmod 0 does not make the file unreadable');
        return;
      }
      const indexPath = path.join(dir, 'index.html');
      fs.writeFileSync(indexPath, '<html></html>');
      fs.chmodSync(indexPath, 0o000);
      try {
        assert.equal(_checkPublicAssets(dir), false);
      } finally {
        fs.chmodSync(indexPath, 0o644); // restore so afterEach's rmSync can clean up
      }
    });

    it('defaults to this install\'s real public/ directory, which exists in this checkout', () => {
      assert.equal(_checkPublicAssets(), true);
    });
  });

  describe('GET /api/health response shape', () => {
    const { createServer, _setPublicDir } = require('../server');
    const store = require('../lib/store');
    let server, port, tempDir;

    before(async () => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tangleclaw-health-assets-test-'));
      store._setBasePath(tempDir);
      store.init();
      server = createServer();
      await new Promise((resolve) => { server.listen(0, () => { port = server.address().port; resolve(); }); });
    });

    after(async () => {
      await new Promise((resolve) => server.close(resolve));
      store.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function getHealth() {
      return new Promise((resolve, reject) => {
        http.get({ hostname: '127.0.0.1', port, path: '/api/health' }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        }).on('error', reject);
      });
    }

    it('reports services.assets ok against this checkout\'s real public/ directory', async () => {
      const { data } = await getHealth();
      assert.equal(data.services.assets, 'ok');
    });

    it('degrades when the live PUBLIC_DIR\'s index.html is a directory (R-Gate R1, route-level)', async () => {
      const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-broken-public-'));
      fs.mkdirSync(path.join(brokenDir, 'index.html'));
      _setPublicDir(brokenDir);
      try {
        const { status, data } = await getHealth();
        assert.equal(data.services.assets, 'unavailable');
        assert.equal(data.status, 'degraded');
        assert.equal(status, 200, 'assets alone must not flip the HTTP status to 503 — only the db check does that');
      } finally {
        _setPublicDir(null);
        fs.rmSync(brokenDir, { recursive: true, force: true });
      }
    });

    it('answers 503 and degraded while the database is closed (#3958)', async () => {
      store.close();
      try {
        const { status, data } = await getHealth();
        assert.deepEqual([status, data.status, data.services.database], [503, 'degraded', 'unavailable']);
      } finally {
        store.init();
      }
    });
  });

  describe('the degraded verdict and the boot warning reach the operator (source probes)', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

    it('GET /api/health folds assetsOk into allOk and reports services.assets', () => {
      const src = read('server.js');
      assert.match(src, /^\s*const allOk = dbStatus === 'ok' && ttyd === 'ok' && assetsOk;$/m);
      assert.match(src, /^\s*assets: assetsOk \? 'ok' : 'unavailable'$/m);
    });

    it('boot logs an error naming the install-moved cause when assets are missing', () => {
      const src = read('server.js');
      assert.match(src, /if \(!_checkPublicAssets\(\)\) \{/);
      assert.match(src, /log\.error\('Static asset directory \(public\/index\.html\) is missing or unreadable — UI routes will 404; '/);
      assert.match(src, /check if the install directory was moved or renamed while running/);
    });
  });
});

// #2140 — the restart route's 300ms-later exec regressed to a false
// "spawnSync /bin/sh ETIMEDOUT" failure log on a SUCCESSFUL restart: the
// synchronous execSync held the event loop for up to its own 5s timeout,
// which kept this process from handling the SIGTERM the restart mechanism
// sent it the instant the new process came up. Landed here (not in
// test/api-system.test.js, where POST /api/server/restart's other
// contract tests live) because this car's authorized file scope names only
// test/system-health.test.js and test/launchagent-scan.test.js — flagged in
// the PR body as a dispatch gap rather than expanding scope mid-build.
describe('POST /api/server/restart — non-blocking exec (#2140)', () => {
  const { createServer } = require('../server');
  const store = require('../lib/store');
  const serverInfo = require('../lib/server-info');
  const { operatorHeaders } = require('./_shared-docs-callers');
  let server, port, tempDir;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tangleclaw-restart-nonblocking-test-'));
    store._setBasePath(tempDir);
    store.init();
    server = createServer();
    await new Promise((resolve) => { server.listen(0, () => { port = server.address().port; resolve(); }); });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function request(method, urlPath) {
    return new Promise((resolve, reject) => {
      // Its own connection: after a long stall the server closes an idle one,
      // and the test would report a reset instead of the stall.
      const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, agent: false, headers: operatorHeaders(server) }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('answers a concurrent request while the scheduled exec is in flight — the mutation this catches is execSync back on the event loop', async () => {
    const origDetect = serverInfo.detectRestartMechanism;
    const origConfirm = serverInfo.confirmRestartMechanism;
    const origBuild = serverInfo.buildRestartCommand;
    serverInfo.detectRestartMechanism = () => 'launchctl';
    // confirmRestartMechanism's re-check for 'launchctl' asks whether THIS
    // process (the test runner) was started by launchd (#1555) — never true
    // here — so it must be stubbed alongside detectRestartMechanism.
    serverInfo.confirmRestartMechanism = () => ({ ok: true, reason: null });
    // The command runs until this test tells it to finish, after the answer is
    // in. An execSync holds the loop that would tell it, so the command gives up
    // by itself first and is over before anything is answered. It ignores
    // SIGTERM, so that a slow host does not run into the route's own 5s kill.
    const [started, finish, ended] = ['started', 'finish', 'ended'].map((step) => path.join(tempDir, `restart-${step}`));
    serverInfo.buildRestartCommand = () => `trap '' TERM; touch "${started}"; giveUpAt=$(($(date +%s) + ${HANG_MS / 1000})); `
      + `until [ -e "${finish}" ] || [ $(date +%s) -ge $giveUpAt ]; do sleep 0.05; done; touch "${ended}"`;
    try {
      const { status } = await request('POST', '/api/server/restart');
      assert.equal(status, 202);
      await waitUntil(() => fs.existsSync(started), 'the restart command never started');
      const version = await request('GET', '/api/version');
      assert.equal(version.status, 200);
      assert.equal(fs.existsSync(ended), false, 'a concurrent request must not wait on the pending restart exec');
    } finally {
      serverInfo.detectRestartMechanism = origDetect;
      serverInfo.confirmRestartMechanism = origConfirm;
      serverInfo.buildRestartCommand = origBuild;
      fs.writeFileSync(finish, '');
    }
    await waitUntil(() => fs.existsSync(ended), 'the restart command never ended'); // before after() removes its files
  });

  it('does not log an exec-failed line when the child dies to the process\'s own SIGTERM (the expected successful-restart path)', async () => {
    const origDetect = serverInfo.detectRestartMechanism;
    const origConfirm = serverInfo.confirmRestartMechanism;
    const origBuild = serverInfo.buildRestartCommand;
    const origError = console.error;
    const origExec = childProcess.exec;
    const logged = [];
    serverInfo.detectRestartMechanism = () => 'launchctl';
    serverInfo.confirmRestartMechanism = () => ({ ok: true, reason: null });
    // Simulates what a real restart mechanism does to this process: deliver
    // SIGTERM to the child exec spawned, without the child ever reporting a
    // non-zero exit for any OTHER reason.
    serverInfo.buildRestartCommand = () => 'kill -TERM $$; sleep 1';
    // Look only after the route's own callback has run. A fixed wait would look
    // too early on a slow host and find nothing logged, whatever the route does.
    let decided = false;
    childProcess.exec = (command, options, callback) => origExec(command, options, (...result) => {
      callback(...result);
      decided = true;
    });
    console.error = (...args) => { logged.push(args.join(' ')); };
    try {
      const { status } = await request('POST', '/api/server/restart');
      assert.equal(status, 202);
      await waitUntil(() => decided, 'the restart command never came back to the route');
      assert.ok(!logged.some((l) => l.includes('[server-restart] exec failed')),
        `a SIGTERM-killed child must not be logged as a failure, got: ${JSON.stringify(logged)}`);
    } finally {
      console.error = origError;
      childProcess.exec = origExec;
      serverInfo.detectRestartMechanism = origDetect;
      serverInfo.confirmRestartMechanism = origConfirm;
      serverInfo.buildRestartCommand = origBuild;
    }
  });

  it('still logs when the command genuinely hangs and node has to kill it on timeout — the guard must not swallow a real failure', async () => {
    // Distinguishes the two signal: 'SIGTERM' cases: a child that
    // self-terminates (killed: false, the test above) is the expected
    // shutdown path, but a command that just hangs and gets killed by
    // node's own `{ timeout: 5000 }` (killed: true) is a genuine failure —
    // the previous execSync path always logged this, and a guard that
    // conflates the two would silently drop it.
    const origDetect = serverInfo.detectRestartMechanism;
    const origConfirm = serverInfo.confirmRestartMechanism;
    const origBuild = serverInfo.buildRestartCommand;
    const origError = console.error;
    const logged = [];
    serverInfo.detectRestartMechanism = () => 'launchctl';
    serverInfo.confirmRestartMechanism = () => ({ ok: true, reason: null });
    serverInfo.buildRestartCommand = () => 'sleep 30';
    console.error = (...args) => { logged.push(args.join(' ')); };
    try {
      const { status } = await request('POST', '/api/server/restart');
      assert.equal(status, 202);
      // Node kills it after the route's 300ms delay and the exec's own 5000ms
      // timeout, and the line follows whenever this host gets to it.
      await waitUntil(() => logged.some((l) => l.includes('[server-restart] exec failed')),
        'a node-enforced timeout kill must still be logged');
    } finally {
      console.error = origError;
      serverInfo.detectRestartMechanism = origDetect;
      serverInfo.confirmRestartMechanism = origConfirm;
      serverInfo.buildRestartCommand = origBuild;
    }
  });

  it('wires exec (not execSync) with the signal/killed guard (source probe)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const route = src.slice(src.indexOf("route('POST', '/api/server/restart'"));
    const body = route.slice(0, route.indexOf('\n});\n'));
    assert.doesNotMatch(body, /execSync\(/, 'the restart exec must not block the event loop');
    assert.match(body, /require\('node:child_process'\)\.exec\(command, \{ timeout: 5000 \}/);
    assert.match(body, /if \(err\.signal === 'SIGTERM' && !err\.killed\) return;/);
  });
});

/*
 * #3198 — scripts/install-fda-anchor.sh, run for real against a scratch
 * --base-dir (never the operator's own ~/.tangleclaw): the staged binary
 * must actually RUN, not just exist, since that is the whole point — a
 * copy that cannot execute would be caught by its own run-verification and
 * never promoted, but these tests prove that promise from the outside.
 */
describe('scripts/install-fda-anchor.sh (#3198)', () => {
  const SCRIPT = path.join(__dirname, '..', 'scripts', 'install-fda-anchor.sh');
  let baseDir;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-fda-anchor-'));
  });

  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  function run(args, extraEnv) {
    return execFileSync(SCRIPT, args, { encoding: 'utf8', env: extraEnv ? { ...process.env, ...extraEnv } : process.env });
  }

  it('is executable', () => {
    assert.ok(fs.statSync(SCRIPT).mode & 0o111, 'scripts/install-fda-anchor.sh must be chmod +x');
  });

  it('--status on an unstaged base-dir reports staged:false and the current process node, without creating anything', () => {
    const out = run(['--status', '--base-dir', baseDir, '--json']);
    const status = JSON.parse(out);
    assert.equal(status.staged, false);
    assert.equal(status.managedNodePath, path.join(baseDir, 'bin', 'node'));
    assert.equal(status.currentProcessVersion, process.version, 'reads the same node this test itself is running on');
    assert.equal(fs.existsSync(path.join(baseDir, 'bin')), false, '--status must never create the staging directory');
  });

  it('--stage copies a binary that actually runs and reports the right version', () => {
    run(['--stage', '--base-dir', baseDir]);
    const managedNode = path.join(baseDir, 'bin', 'node');
    assert.ok(fs.existsSync(managedNode));
    assert.ok(fs.statSync(managedNode).mode & 0o111, 'the staged binary must be executable');
    const version = execFileSync(managedNode, ['--version'], { encoding: 'utf8' }).trim();
    assert.equal(version, process.version, 'the staged copy runs and reports the same version as the source it was staged from');
  });

  it('--stage writes a manifest in the exact schema #3198 asks for', () => {
    run(['--stage', '--base-dir', baseDir]);
    const manifest = JSON.parse(fs.readFileSync(path.join(baseDir, 'bin', 'node.manifest.json'), 'utf8'));
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.binary.path, path.join(baseDir, 'bin', 'node'));
    assert.match(manifest.binary.sourcePath, /node$/);
    assert.match(manifest.binary.sourceRealpath, /node$/);
    assert.equal(manifest.binary.version, process.version);
    assert.match(manifest.binary.sha256, /^[0-9a-f]{64}$/);
    assert.match(manifest.stagedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('--status on a staged base-dir reports staged:true with the matching version and sha256', () => {
    run(['--stage', '--base-dir', baseDir]);
    const manifest = JSON.parse(fs.readFileSync(path.join(baseDir, 'bin', 'node.manifest.json'), 'utf8'));
    const status = JSON.parse(run(['--status', '--base-dir', baseDir, '--json']));
    assert.equal(status.staged, true);
    assert.equal(status.stagedVersion, process.version);
    assert.equal(status.stagedSha256, manifest.binary.sha256);
  });

  it('a second --stage is idempotent: same sha256, says "nothing to do", never fails', () => {
    run(['--stage', '--base-dir', baseDir]);
    const first = JSON.parse(fs.readFileSync(path.join(baseDir, 'bin', 'node.manifest.json'), 'utf8'));
    const secondOut = run(['--stage', '--base-dir', baseDir]);
    const second = JSON.parse(fs.readFileSync(path.join(baseDir, 'bin', 'node.manifest.json'), 'utf8'));
    assert.match(secondOut, /Already staged/);
    assert.equal(second.binary.sha256, first.binary.sha256);
    assert.equal(second.stagedAt, first.stagedAt, 'a true no-op never rewrites the manifest');
  });

  it('re-stages (does not just report "nothing to do") when the staged binary cannot currently run', () => {
    run(['--stage', '--base-dir', baseDir]);
    // Simulate the staged copy having been broken independently of this
    // script (its dylib sibling deleted, disk corruption, …) without
    // touching the manifest, whose sha256 would otherwise still match.
    fs.writeFileSync(path.join(baseDir, 'bin', 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const out = run(['--stage', '--base-dir', baseDir]);
    assert.doesNotMatch(out, /Already staged/, 'a staged binary that cannot run must never be reported as fine');
    const version = execFileSync(path.join(baseDir, 'bin', 'node'), ['--version'], { encoding: 'utf8' }).trim();
    assert.equal(version, process.version, 'the broken copy was actually replaced, not left in place');
  });

  it('prints the one-time Operator FDA-grant instruction naming the staged path, never claiming to grant it itself', () => {
    const out = run(['--stage', '--base-dir', baseDir]);
    assert.match(out, /ONE-TIME OPERATOR STEP/);
    assert.match(out, /this script never does it for you/);
    assert.match(out, new RegExp(path.join(baseDir, 'bin', 'node').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(out, /granted|authorized Full Disk Access/i, 'never claims to have performed the grant itself');
  });

  it('never touches macOS TCC.db, from any subcommand (source check)', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    // The doc header names TCC.db once, as the thing never to touch — this
    // checks for an actual OPERATION against it (sqlite3/any command whose
    // arguments reach it), not the mere word, which the prose above (and
    // this very assertion) must be free to say.
    assert.doesNotMatch(src, /\bTCC\.db\b[^\n]*(sqlite3|INSERT|UPDATE|DELETE)/i);
    assert.doesNotMatch(src, /sqlite3[^\n]*TCC\.db/i);
  });

  // Extracts one named function's body out of the script source, so a
  // source check can assert what a SPECIFIC subcommand does without a false
  // positive/negative from a sibling function elsewhere in the same file.
  // Delegates the actual brace-balancing to the shared lift helper (#1903)
  // rather than a private copy.
  function functionBody(src, name) {
    return lift.liftBody(src, `\n${name}() {`);
  }

  it('--stage and --status never write the plist (PRR-A R1 BLOCKING 3 — only --cutover may, source check)', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    for (const fn of ['stage', 'status']) {
      const body = functionBody(src, fn);
      assert.doesNotMatch(body, /PlistBuddy -c ['"]?Set/, `${fn}() must never Set the plist — only cutover() may`);
      assert.doesNotMatch(body, /Set :ProgramArguments/, `${fn}() must never write ProgramArguments`);
    }
    // status() still only ever Prints — unchanged read-only contract.
    assert.match(functionBody(src, 'plist_node_path'), /PlistBuddy -c ['"]Print/);
  });

  it('--cutover is the one place that writes ProgramArguments[0], and only there (source check)', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const cutoverBody = functionBody(src, 'cutover');
    assert.match(cutoverBody, /PlistBuddy -c "Set :ProgramArguments:0/);
    const withoutCutover = src.replace(cutoverBody, '');
    assert.doesNotMatch(withoutCutover, /Set :ProgramArguments/, 'ProgramArguments is written from exactly one place: cutover()');
  });

  it('rejects an unknown flag with a non-zero exit and the usage text, mutating nothing', () => {
    assert.throws(() => execFileSync(SCRIPT, ['--nonsense', '--base-dir', baseDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(fs.readdirSync(baseDir).length, 0, 'an unknown flag must not stage anything');
  });

  it('--help prints usage and exits 0', () => {
    const out = run(['--help']);
    assert.match(out, /Usage: install-fda-anchor\.sh/);
  });

  it('--stage prints the exact --cutover command to run once FDA is granted', () => {
    const out = run(['--stage', '--base-dir', baseDir]);
    assert.match(out, new RegExp(`--cutover --base-dir ${baseDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  describe('--cutover (PRR-A R1 BLOCKING 3)', () => {
    let plistPath;
    let fakeHome;

    beforeEach(() => {
      plistPath = path.join(baseDir, 'fake-server.plist');
      fs.writeFileSync(plistPath, [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        '<key>Label</key><string>com.tangleclaw.server</string>',
        '<key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>server.js</string></array>',
        '</dict></plist>',
        ''
      ].join('\n'));
      // check_fda reads the real $HOME/Documents, with no override of its
      // own — on a Linux CI runner (or any host that has never created one)
      // that directory genuinely does not exist, which is a different
      // failure (ENOENT, fast) from the one most of these tests mean to
      // exercise. A fixture HOME with a real, always-present Documents
      // directory makes the check's REAL pass/fail path portable across
      // every host, not just a macOS dev machine that happens to have one.
      fakeHome = path.join(baseDir, 'fake-home');
      fs.mkdirSync(path.join(fakeHome, 'Documents'), { recursive: true });
    });

    it('refuses when nothing is staged yet, and changes nothing', () => {
      assert.throws(() => execFileSync(SCRIPT, ['--cutover', '--base-dir', baseDir, '--plist', plistPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
      assert.match(fs.readFileSync(plistPath, 'utf8'), /\/opt\/homebrew\/bin\/node/, 'plist must be untouched');
      assert.equal(fs.readdirSync(baseDir).filter((f) => f.startsWith('fake-server.plist')).length, 1, 'no backup must be made either');
    });

    it('refuses when the staged binary cannot run, and changes nothing', () => {
      const binDir = path.join(baseDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      assert.throws(() => execFileSync(SCRIPT, ['--cutover', '--base-dir', baseDir, '--plist', plistPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
      assert.match(fs.readFileSync(plistPath, 'utf8'), /\/opt\/homebrew\/bin\/node/);
    });

    it('refuses when the Full Disk Access check never answers in time (hang), and changes nothing', { timeout: 10000 }, () => {
      run(['--stage', '--base-dir', baseDir]);
      const managedNode = path.join(baseDir, 'bin', 'node');
      // Replace the staged binary with a fake that behaves exactly like the
      // real failure mode #3198 documents: --version returns instantly
      // (so cutover's own run-check passes), but the FDA read itself
      // (`-e ...`) never returns at all — the same shape a genuinely
      // missing Full Disk Access grant produces (`lib/tcc-folders.js`'s
      // own documented symptom), which is why check_fda must be killed
      // from OUTSIDE rather than racing an in-process timer against it.
      // `exec` replaces the sh process's own image with sleep's — sleep's
      // pid IS this script's pid, with no separate child — so `kill -9`
      // on the one pid run_with_timeout captured ends it outright. A
      // plain backgrounded `sleep 999 &` would instead leave sleep as an
      // orphaned grandchild still holding the test's stdout/stderr pipes
      // open after the sh parent is killed, hanging execFileSync's own
      // wait for EOF — not the behavior under test, just an artifact of
      // faking the hang with a real subprocess.
      fs.writeFileSync(managedNode, [
        '#!/bin/sh',
        'case "$1" in',
        '  --version) echo "v99.0.0"; exit 0 ;;',
        '  -e) exec sleep 999 ;;',
        'esac'
      ].join('\n'), { mode: 0o755 });

      let threw = false;
      let stderr = '';
      try {
        execFileSync(SCRIPT, ['--cutover', '--base-dir', baseDir, '--plist', plistPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, TANGLECLAW_FDA_CHECK_TIMEOUT_SECS: '1' }
        });
      } catch (err) {
        threw = true;
        stderr = String(err.stderr || '');
      }
      assert.ok(threw, 'a hanging FDA check must make --cutover fail, never hang the test itself');
      assert.match(stderr, /could not read .* within/);
      assert.match(fs.readFileSync(plistPath, 'utf8'), /\/opt\/homebrew\/bin\/node/, 'a timed-out FDA check must never reach the plist write');
    });

    it('stages, passes FDA (this test process can itself read ~/Documents), backs up the plist, and rewrites ProgramArguments[0]', () => {
      run(['--stage', '--base-dir', baseDir]);
      const managedNode = path.join(baseDir, 'bin', 'node');
      const out = run(['--cutover', '--base-dir', baseDir, '--plist', plistPath], { HOME: fakeHome });
      assert.match(out, /Full Disk Access confirmed/);
      assert.match(out, /Backed up/);
      assert.match(out, /VERIFY/);
      assert.match(out, /launchctl kickstart/);
      assert.match(out, /ROLLBACK/);
      const updated = fs.readFileSync(plistPath, 'utf8');
      assert.match(updated, new RegExp(managedNode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.doesNotMatch(updated, /\/opt\/homebrew\/bin\/node/, 'the old path must be gone, not merely appended alongside');
      const backups = fs.readdirSync(baseDir).filter((f) => f.startsWith('fake-server.plist.pre-fda-anchor-'));
      assert.equal(backups.length, 1, 'exactly one backup must exist');
      assert.match(fs.readFileSync(path.join(baseDir, backups[0]), 'utf8'), /\/opt\/homebrew\/bin\/node/, 'the backup preserves the pre-cutover content');
    });

    it('refuses when the named plist does not exist, and never fabricates one', () => {
      run(['--stage', '--base-dir', baseDir]);
      const missingPlist = path.join(baseDir, 'does-not-exist.plist');
      let stderr = '';
      assert.throws(() => {
        try {
          execFileSync(SCRIPT, ['--cutover', '--base-dir', baseDir, '--plist', missingPlist], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: fakeHome }
          });
        } catch (err) {
          stderr = String(err.stderr || '');
          throw err;
        }
      });
      // Pins the ACTUAL refusal reason — without a real FDA pass first (the
      // fixture HOME above), this would also throw, but for the wrong
      // reason, and the test would pass without proving what its own name
      // claims.
      assert.match(stderr, /does not exist; nothing to cut over/);
      assert.equal(fs.existsSync(missingPlist), false);
    });

    describe('the Node XML fallback (#3198 R3 — no PlistBuddy, e.g. Linux CI)', () => {
      it('--status reads ProgramArguments[0] via the Node fallback, matching PlistBuddy\'s own answer', () => {
        run(['--stage', '--base-dir', baseDir]);
        run(['--cutover', '--base-dir', baseDir, '--plist', plistPath], { HOME: fakeHome });
        const viaPlistBuddy = JSON.parse(run(['--status', '--base-dir', baseDir, '--plist', plistPath, '--json']));
        const viaFallback = JSON.parse(run(
          ['--status', '--base-dir', baseDir, '--plist', plistPath, '--json'],
          { TANGLECLAW_FDA_FORCE_NODE_PLIST: '1' }
        ));
        assert.equal(viaFallback.plistProgramArgument0, viaPlistBuddy.plistProgramArgument0);
        assert.equal(viaFallback.plistUsingManagedNode, true);
      });

      it('--cutover writes ProgramArguments[0] via the Node fallback, byte-identical in effect to PlistBuddy\'s Set', () => {
        run(['--stage', '--base-dir', baseDir]);
        const managedNode = path.join(baseDir, 'bin', 'node');
        run(['--cutover', '--base-dir', baseDir, '--plist', plistPath],
          { HOME: fakeHome, TANGLECLAW_FDA_FORCE_NODE_PLIST: '1' });
        const updated = fs.readFileSync(plistPath, 'utf8');
        assert.match(updated, new RegExp(managedNode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        assert.doesNotMatch(updated, /\/opt\/homebrew\/bin\/node/);
        // Every surrounding line is untouched — the fallback edits only the
        // one <string>, never rewrites the file wholesale.
        assert.match(updated, /<key>Label<\/key><string>com\.tangleclaw\.server<\/string>/);
        assert.match(updated, /<string>server\.js<\/string>/);
      });

      it('--cutover refuses, changing nothing, when the plist does not have the expected ProgramArguments shape', () => {
        run(['--stage', '--base-dir', baseDir]);
        const unshapedPlist = '<plist version="1.0"><dict><key>Label</key><string>x</string></dict></plist>';
        fs.writeFileSync(plistPath, unshapedPlist);
        assert.throws(() => execFileSync(SCRIPT, ['--cutover', '--base-dir', baseDir, '--plist', plistPath], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, HOME: fakeHome, TANGLECLAW_FDA_FORCE_NODE_PLIST: '1' }
        }));
        // The backup is made before the write is attempted (so a partial
        // write can always be rolled back) — a harmless, already-shipped
        // R2 behavior this test isn't about; what matters here is that the
        // LIVE plist itself is never touched when the shape doesn't match.
        assert.equal(fs.readFileSync(plistPath, 'utf8'), unshapedPlist, 'a plist the fallback cannot parse must be left byte-for-byte unchanged');
      });
    });
  });
});
