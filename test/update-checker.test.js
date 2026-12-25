'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const updateChecker = require('../lib/update-checker');

describe('update-checker', () => {
  afterEach(() => {
    updateChecker._reset();
  });

  describe('parseSemver', () => {
    it('parses standard semver string', () => {
      const result = updateChecker.parseSemver('3.1.5');
      assert.deepEqual(result, { major: 3, minor: 1, patch: 5 });
    });

    it('strips leading v', () => {
      const result = updateChecker.parseSemver('v3.2.0');
      assert.deepEqual(result, { major: 3, minor: 2, patch: 0 });
    });

    it('ignores pre-release suffix', () => {
      const result = updateChecker.parseSemver('3.2.0-beta.1');
      assert.deepEqual(result, { major: 3, minor: 2, patch: 0 });
    });

    it('returns null for invalid input', () => {
      assert.equal(updateChecker.parseSemver(null), null);
      assert.equal(updateChecker.parseSemver(''), null);
      assert.equal(updateChecker.parseSemver('not-a-version'), null);
      assert.equal(updateChecker.parseSemver('1.2'), null);
    });
  });

  describe('compareSemver', () => {
    it('returns 0 for equal versions', () => {
      const a = { major: 3, minor: 1, patch: 5 };
      const b = { major: 3, minor: 1, patch: 5 };
      assert.equal(updateChecker.compareSemver(a, b), 0);
    });

    it('returns 1 when a is newer (major)', () => {
      const a = { major: 4, minor: 0, patch: 0 };
      const b = { major: 3, minor: 9, patch: 9 };
      assert.equal(updateChecker.compareSemver(a, b), 1);
    });

    it('returns -1 when a is older (major)', () => {
      const a = { major: 2, minor: 9, patch: 9 };
      const b = { major: 3, minor: 0, patch: 0 };
      assert.equal(updateChecker.compareSemver(a, b), -1);
    });

    it('returns 1 when a is newer (minor)', () => {
      const a = { major: 3, minor: 2, patch: 0 };
      const b = { major: 3, minor: 1, patch: 9 };
      assert.equal(updateChecker.compareSemver(a, b), 1);
    });

    it('returns -1 when a is older (minor)', () => {
      const a = { major: 3, minor: 1, patch: 9 };
      const b = { major: 3, minor: 2, patch: 0 };
      assert.equal(updateChecker.compareSemver(a, b), -1);
    });

    it('returns 1 when a is newer (patch)', () => {
      const a = { major: 3, minor: 1, patch: 6 };
      const b = { major: 3, minor: 1, patch: 5 };
      assert.equal(updateChecker.compareSemver(a, b), 1);
    });

    it('returns -1 when a is older (patch)', () => {
      const a = { major: 3, minor: 1, patch: 4 };
      const b = { major: 3, minor: 1, patch: 5 };
      assert.equal(updateChecker.compareSemver(a, b), -1);
    });
  });

  describe('parseTagsOutput', () => {
    it('parses standard git ls-remote output', () => {
      const output = [
        'abc123\trefs/tags/v3.0.0',
        'def456\trefs/tags/v3.1.0',
        'ghi789\trefs/tags/v3.1.5'
      ].join('\n');
      const result = updateChecker.parseTagsOutput(output);
      assert.deepEqual(result, ['v3.0.0', 'v3.1.0', 'v3.1.5']);
    });

    it('filters out annotated tag derefs', () => {
      const output = [
        'abc123\trefs/tags/v3.0.0',
        'def456\trefs/tags/v3.0.0^{}'
      ].join('\n');
      const result = updateChecker.parseTagsOutput(output);
      assert.deepEqual(result, ['v3.0.0']);
    });

    it('handles tags without v prefix', () => {
      const output = 'abc123\trefs/tags/3.1.0\n';
      const result = updateChecker.parseTagsOutput(output);
      assert.deepEqual(result, ['3.1.0']);
    });

    it('ignores non-semver tags', () => {
      const output = [
        'abc\trefs/tags/release-candidate',
        'def\trefs/tags/v3.1.0',
        'ghi\trefs/tags/latest'
      ].join('\n');
      const result = updateChecker.parseTagsOutput(output);
      assert.deepEqual(result, ['v3.1.0']);
    });

    it('returns empty array for empty/null input', () => {
      assert.deepEqual(updateChecker.parseTagsOutput(''), []);
      assert.deepEqual(updateChecker.parseTagsOutput(null), []);
    });

    it('handles whitespace and blank lines', () => {
      const output = '\n  abc123\trefs/tags/v3.0.0  \n\n';
      const result = updateChecker.parseTagsOutput(output);
      assert.deepEqual(result, ['v3.0.0']);
    });
  });

  describe('findLatestVersion', () => {
    it('returns the highest version', () => {
      const versions = ['v3.0.0', 'v3.1.5', 'v3.1.0', 'v3.2.0'];
      assert.equal(updateChecker.findLatestVersion(versions), 'v3.2.0');
    });

    it('returns null for empty array', () => {
      assert.equal(updateChecker.findLatestVersion([]), null);
    });

    it('handles single version', () => {
      assert.equal(updateChecker.findLatestVersion(['v1.0.0']), 'v1.0.0');
    });

    it('compares across major versions', () => {
      const versions = ['v2.9.9', 'v3.0.0', 'v1.99.99'];
      assert.equal(updateChecker.findLatestVersion(versions), 'v3.0.0');
    });
  });

  describe('getCachedStatus', () => {
    it('returns default status when no check has been done', () => {
      const status = updateChecker.getCachedStatus();
      assert.equal(status.updateAvailable, false);
      assert.equal(status.latestVersion, null);
      assert.equal(status.checkedAt, null);
      assert.equal(typeof status.currentVersion, 'string');
    });

    it('returns cached result after checkForUpdate', () => {
      // This will run an actual git ls-remote — it may fail (no remote)
      // but the cache should still be populated
      updateChecker.checkForUpdate();
      const status = updateChecker.getCachedStatus();
      assert.notEqual(status.checkedAt, null);
      assert.equal(typeof status.updateAvailable, 'boolean');
    });

    it('carries the install repoRoot in the default (uncached) status (#183)', () => {
      const status = updateChecker.getCachedStatus();
      assert.equal(status.repoRoot, path.resolve(__dirname, '..'));
    });

    it('carries the install repoRoot after checkForUpdate, success or failure (#183)', () => {
      updateChecker.checkForUpdate();
      const status = updateChecker.getCachedStatus();
      assert.equal(status.repoRoot, path.resolve(__dirname, '..'));
    });
  });

  describe('startChecker / stopChecker', () => {
    it('starts and stops without error', () => {
      // Use long delays so nothing actually fires during the test
      updateChecker.startChecker(999999, 999999);
      updateChecker.stopChecker();
    });

    it('calling stop twice is safe', () => {
      updateChecker.startChecker(999999, 999999);
      updateChecker.stopChecker();
      updateChecker.stopChecker(); // should not throw
    });

    it('calling start twice replaces the previous timer', () => {
      updateChecker.startChecker(999999, 999999);
      updateChecker.startChecker(999999, 999999); // should not throw
      updateChecker.stopChecker();
    });

    it('ticks through the non-blocking form, never the execSync one', async () => {
      // The property that makes the interval safe to shorten, and the reason
      // this is a test rather than a comment. `checkForUpdate` measures through
      // `execSync`, so a tick against a slow or unreachable remote stalls the
      // single-threaded server — every request, terminal websockets included —
      // for up to the 15s timeout. Shortening the interval while the timer still
      // used it would have multiplied those stalls instead of just improving
      // freshness.
      //
      // The two forms are told apart by their seam, not by reading the source:
      // only the async form measures through `_internal.lsRemote`. A revert to
      // `checkForUpdate()` leaves this stub untouched and the assertion fails.
      const realLsRemote = updateChecker._internal.lsRemote;
      let calls = 0;
      updateChecker._internal.lsRemote = (cb) => { calls++; cb(null, ''); };
      try {
        updateChecker.startChecker(999999, 1);
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(calls, 1, 'the first tick measures without blocking the loop');
      } finally {
        updateChecker.stopChecker();
        updateChecker._internal.lsRemote = realLsRemote;
      }
    });
  });
});

describe('resolveCheckInterval (#720)', () => {
  const uc = require('../lib/update-checker');

  it('defaults to 30 minutes, down from 4h and 24h before that', () => {
    // Shortened deliberately, twice, for the same reason each time: a
    // long-running server sat through most of a release's life without noticing
    // it. The prior assertion pinned 4h and is reversed here rather than
    // relaxed — see `startChecker` below for the change that made shortening it
    // safe, which is the half of this that actually needed a guard.
    assert.equal(uc.DEFAULT_CHECK_INTERVAL_MS, 30 * 60 * 1000);
    assert.deepEqual(uc.resolveCheckInterval(undefined), { intervalMs: 30 * 60 * 1000, warning: null });
    assert.deepEqual(uc.resolveCheckInterval(null), { intervalMs: 30 * 60 * 1000, warning: null });
  });

  it('honors a valid configured interval', () => {
    assert.deepEqual(uc.resolveCheckInterval(7200000), { intervalMs: 7200000, warning: null });
  });

  it('rejects a non-number rather than feeding it to setInterval', () => {
    const r = uc.resolveCheckInterval('4h');
    assert.equal(r.intervalMs, uc.DEFAULT_CHECK_INTERVAL_MS);
    assert.match(r.warning, /must be a number/);
  });

  it('rejects NaN and Infinity', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const r = uc.resolveCheckInterval(bad);
      assert.equal(r.intervalMs, uc.DEFAULT_CHECK_INTERVAL_MS, `${bad} should fall back`);
      assert.ok(r.warning);
    }
  });

  it('rejects a value below the floor — a typo must not become a tight poll on origin', () => {
    const r = uc.resolveCheckInterval(1000);
    assert.equal(r.intervalMs, uc.DEFAULT_CHECK_INTERVAL_MS);
    assert.match(r.warning, /below the .* floor/);
    assert.deepEqual(uc.resolveCheckInterval(uc.MIN_CHECK_INTERVAL_MS),
      { intervalMs: uc.MIN_CHECK_INTERVAL_MS, warning: null }, 'the floor itself is allowed');
  });
});

/*
 * #716 — an answer nobody re-measures is not an answer.
 *
 * Reproduced on this repo 2026-07-29: the server checked once, 60s after boot,
 * 37 minutes before the release it was asked about existed, and the next check
 * was four hours out. GET /api/update-status is a pure cache read, so the
 * dashboard's own 5-minute poll re-read that same stale value ~48 times.
 */
describe('#716 measuring on demand', () => {
  const uc = require('../lib/update-checker');
  const TAGS = '0000\trefs/tags/v9.9.9\n1111\trefs/tags/v1.0.0\n';

  let realLsRemote;
  let realLsRemoteSync;
  let realGitRemote;
  let realCurrentVersion;
  let realNow;

  beforeEach(() => {
    realLsRemote = uc._internal.lsRemote;
    realLsRemoteSync = uc._internal.lsRemoteSync;
    realGitRemote = uc._internal.gitRemote;
    realCurrentVersion = uc._internal.currentVersion;
    realNow = uc._internal.now;
    uc._reset();
  });

  afterEach(() => {
    uc._internal.lsRemote = realLsRemote;
    uc._internal.lsRemoteSync = realLsRemoteSync;
    uc._internal.gitRemote = realGitRemote;
    // Restored by ASSIGNMENT, never `delete`: removing the key strands the seam
    // for every later test in the file, which fails them for a reason that has
    // nothing to do with what they assert.
    uc._internal.currentVersion = realCurrentVersion;
    uc._internal.now = realNow;
    uc._reset();
  });

  /**
   * Install a synchronous lsRemote stub for the `update-applier` pre-flight path.
   * @param {string|null} output - stdout to return, or null to throw
   * @returns {{count: () => number}}
   */
  function stubLsRemoteSync(output) {
    let calls = 0;
    uc._internal.lsRemoteSync = () => {
      calls++;
      if (output === null) throw new Error('offline');
      return output;
    };
    return { count: () => calls };
  }

  /**
   * Capture log output at the level an operator actually runs at.
   * `lib/logger.js` defaults to `info`, and the suite runs at `error`, so a
   * transition asserted without raising the level would pass while invisible.
   * @returns {{warnings: () => string[], all: () => string[], stop: () => void}}
   */
  function captureAtInfo() {
    const logger = require('../lib/logger');
    const lines = [];
    logger.setConsoleStream({ write: (s) => lines.push(s) });
    logger.setLevel('info');
    return {
      all: () => lines,
      warnings: () => lines.filter((l) => /\[WARN\].*\[update-checker\]/.test(l)),
      stop: () => { logger.setConsoleStream(null); logger.setLevel('error'); }
    };
  }

  /**
   * Install an lsRemote stub and count how often the network was touched.
   * @param {string|null} output - stdout to yield, or null to fail the call
   * @returns {{count: () => number}}
   */
  function stubLsRemote(output) {
    let calls = 0;
    uc._internal.lsRemote = (cb) => {
      calls++;
      // Async on purpose: a synchronous stub would let a broken single-flight
      // pass, because the second caller could never arrive mid-check.
      setImmediate(() => (output === null
        ? cb(new Error('offline'), '')
        : cb(null, output)));
    };
    return { count: () => calls };
  }

  // #4041: the real query, against a stand-in `git` that misbehaves the way a
  // remote can make it.
  describe('#4041: a tag query that does not come back', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    let dir;

    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tag-query-')); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    /**
     * Make every check in this test ask a stand-in `git`.
     * @param {string} script - What the stand-in does, as shell lines
     * @param {{timeoutMs?: number}} [limit] - A limit in place of the real one
     * @returns {void}
     */
    function standInGit(script, limit) {
      fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      const real = uc._lsRemoteOptions();
      const options = { ...real, ...limit, env: { ...real.env, PATH: `${dir}${path.delimiter}${real.env.PATH}` } };
      uc._internal.lsRemote = (cb) => uc._queryRemoteTags(cb, options);
      uc._internal.currentVersion = () => '1.0.0';
    }

    /**
     * Wait for something real while `setTimeout` is mocked.
     * @param {() => any} done - Answers a truthy value once it has happened
     * @returns {Promise<any>} That value
     */
    async function eventually(done) {
      const giveUp = Date.now() + 30_000;
      for (;;) {
        const value = done();
        if (value) return value;
        assert.ok(Date.now() < giveUp, 'it did not happen within 30 s');
        await new Promise(setImmediate);
      }
    }

    it('is ended after eight seconds, with the helper it started, and the check counts as failed', async (t) => {
      const pidFile = path.join(dir, 'helper.pid');
      // `git` talks to a remote through a helper process of its own.
      standInGit(`sleep 60 &\necho $! > '${pidFile}'\nwait`);
      // The clock is the test's, so the helper is running before the limit
      // passes, however slowly this machine starts it.
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let status = null;
      refresh(0).then((r) => { status = r.status; });
      const pid = await eventually(() => fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8')));

      const isRunning = () => { try { process.kill(pid, 0); return true; } catch { return false; } };

      t.mock.timers.tick(7_999);
      assert.equal(isRunning(), true, 'still waiting just before the limit');
      t.mock.timers.tick(1);
      await eventually(() => !isRunning()); // the clock stands still here, so it is this limit that ended it

      await eventually(() => { t.mock.timers.tick(20); return status; });
      assert.equal(status.checkOk, false);
      assert.equal(status.updateAvailable, false);
    });

    it('never reads as "up to date" when the limit passed while the server stood still', async () => {
      // `git` answers at once, but nothing here reads the answer before the
      // limit has passed. A new release is out, so "up to date" would be wrong.
      standInGit("printf '0000\\trefs/tags/v9.9.9\\n'", { timeoutMs: 200 });
      const checked = refresh(0);
      const until = Date.now() + 600;
      while (Date.now() < until) { /* the server stands still */ }
      const { status } = await checked;
      assert.ok(!status.checkOk || status.updateAvailable, `reported ${JSON.stringify({ checkOk: status.checkOk, updateAvailable: status.updateAvailable })}`);
    });

    it('says why in the log when the remote drops the connection', async () => {
      standInGit("echo 'fatal: unable to access: Recv failure: Connection reset by peer' >&2\nexit 128", { timeoutMs: 60_000 });
      const log = captureAtInfo();
      try {
        const { status } = await refresh(0);
        assert.equal(status.checkOk, false);
        assert.match(log.warnings().join('\n'), /git ls-remote failed: .*Connection reset by peer/);
      } finally {
        log.stop();
      }
    });
  });

  /** @returns {Promise<{status: object, refreshed: boolean}>} */
  function refresh(maxAgeMs) {
    return new Promise((resolve) => {
      uc.refreshIfStale(maxAgeMs, (status, refreshed) => resolve({ status, refreshed }));
    });
  }

  describe('_buildStatus separates "could not measure" from "nothing to offer"', () => {
    it('reports a failed query as checkOk:false, never as up to date', () => {
      // Before this field these two produced byte-identical payloads, so an
      // offline install rendered exactly like a current one.
      const s = uc._buildStatus('1.0.0', null, '2026-07-29T00:00:00Z');
      assert.equal(s.checkOk, false);
      assert.equal(s.updateAvailable, false);
      assert.equal(s.latestVersion, null);
    });

    it('reports a reachable remote with no version tags as a real measurement', () => {
      const s = uc._buildStatus('1.0.0', 'abc\trefs/heads/main\n', '2026-07-29T00:00:00Z');
      assert.equal(s.checkOk, true, 'nothing to offer IS an answer');
      assert.equal(s.latestVersion, null);
    });

    it('still detects a newer tag', () => {
      const s = uc._buildStatus('1.0.0', TAGS, '2026-07-29T00:00:00Z');
      assert.equal(s.checkOk, true);
      assert.equal(s.updateAvailable, true);
      assert.equal(s.latestVersion, '9.9.9');
    });

    it('cannot measure without a current version to compare against', () => {
      const s = uc._buildStatus(null, TAGS, '2026-07-29T00:00:00Z');
      assert.equal(s.checkOk, false);
      assert.equal(s.currentVersion, null);
    });
  });

  it('both transports interpret the tag list in one place', () => {
    // The sync form still serves the timer and update-applier; the async form
    // serves requests. Two parsers would eventually disagree about the same
    // remote, and the disagreement would surface as a phantom or missing pill.
    const src = require('node:fs').readFileSync(
      path.join(__dirname, '..', 'lib', 'update-checker.js'), 'utf8');
    const sync = src.slice(src.indexOf('function checkForUpdate('), src.indexOf('function checkForUpdateAsync('));
    const async_ = src.slice(src.indexOf('function checkForUpdateAsync('), src.indexOf('function refreshIfStale('));
    assert.match(sync, /_buildStatus\(/, 'checkForUpdate must delegate parsing');
    assert.match(async_, /_buildStatus\(/, 'checkForUpdateAsync must delegate parsing');
  });

  describe('refreshIfStale', () => {
    it('measures when nothing has ever been checked, whatever the floor', async () => {
      // The state every freshly booted server sits in, and precisely when an
      // answer is most wanted — a cold cache must never be served as fresh.
      const net = stubLsRemote(TAGS);
      const { refreshed, status } = await refresh(60 * 60 * 1000);
      assert.equal(refreshed, true);
      assert.equal(net.count(), 1);
      assert.equal(status.checkOk, true);
    });

    it('serves the cache inside the window instead of touching the network', async () => {
      const net = stubLsRemote(TAGS);
      await refresh(60000);
      assert.equal(net.count(), 1);

      const second = await refresh(60000);
      assert.equal(second.refreshed, false, 'a reload loop must not become a git ls-remote loop');
      assert.equal(net.count(), 1);
    });

    it('measures again once the cache ages past the window', async () => {
      const net = stubLsRemote(TAGS);
      await refresh(60000);
      // Age the cached answer rather than sleeping.
      uc.getCachedStatus().checkedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();

      const again = await refresh(60000);
      assert.equal(again.refreshed, true);
      assert.equal(net.count(), 2);
    });

    it('does not trust a timestamp from the future', async () => {
      const net = stubLsRemote(TAGS);
      await refresh(60000);
      uc.getCachedStatus().checkedAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

      const again = await refresh(60000);
      assert.equal(again.refreshed, true, 'clock skew must fail toward measuring, not toward silence');
      assert.equal(net.count(), 2);
    });

    it('coalesces concurrent callers into one network call', async () => {
      // Every open tab refreshes on focus. Without single-flight, N tabs are N
      // simultaneous git ls-remote calls against origin.
      const net = stubLsRemote(TAGS);
      const results = await Promise.all([refresh(60000), refresh(60000), refresh(60000)]);
      assert.equal(net.count(), 1);
      for (const r of results) {
        assert.equal(r.refreshed, true);
        assert.equal(r.status.latestVersion, '9.9.9', 'every waiter gets the real result');
      }
    });

    it('reports a failed measurement rather than a false all-clear', async () => {
      const net = stubLsRemote(null);
      const { status, refreshed } = await refresh(60000);
      assert.equal(refreshed, true);
      assert.equal(net.count(), 1);
      assert.equal(status.checkOk, false);
      assert.equal(status.updateAvailable, false);
    });

    it('releases the in-flight queue so a later caller can measure again', async () => {
      // A queue left populated would strand every subsequent caller forever.
      const net = stubLsRemote(TAGS);
      await refresh(60000);
      uc.getCachedStatus().checkedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const again = await refresh(60000);
      assert.equal(again.refreshed, true);
      assert.equal(net.count(), 2);
    });
  });

  it('gives an operator-initiated check a much shorter floor than an automatic one', () => {
    // Same throttle, two floors: an automatic refocus should settle for a recent
    // answer; someone who deliberately asked is owed a real measurement.
    assert.ok(uc.MANUAL_REFRESH_MIN_AGE_MS < uc.AUTO_REFRESH_MIN_AGE_MS);
    assert.ok(uc.MANUAL_REFRESH_MIN_AGE_MS > 0, 'still guards against a double-tap');
  });

  describe('the origin lookup is memoized, but only when it answered', () => {
    /** @returns {{count: () => number}} */
    function stubGitRemote(value) {
      let calls = 0;
      uc._internal.gitRemote = () => {
        calls++;
        if (value instanceof Error) throw value;
        return value;
      };
      return { count: () => calls };
    }

    /**
     * Install a controllable clock behind the module's `now` seam.
     * @returns {{advance: (ms: number) => void}}
     */
    function stubClock() {
      let t = 1_000_000;
      uc._internal.now = () => t;
      return { advance: (ms) => { t += ms; } };
    }

    it('spawns once for a real answer, not on every request', () => {
      // This is a SYNCHRONOUS spawn now reached from every page load and tab
      // refocus. Without the memo it is a 2s-timeout blocking call on the hot
      // request path.
      const git = stubGitRemote('https://github.com/o/r.git\n');
      const first = uc._getReleasesUrlBase();
      const second = uc._getReleasesUrlBase();
      assert.equal(first, 'https://github.com/o/r/releases/tag/');
      assert.equal(second, first);
      assert.equal(git.count(), 1);
    });

    it('memoizes "not a GitHub remote" — that is a real answer', () => {
      const git = stubGitRemote('git@gitlab.com:o/r.git\n');
      assert.equal(uc._getReleasesUrlBase(), null);
      assert.equal(uc._getReleasesUrlBase(), null);
      assert.equal(git.count(), 1);
    });

    it('does NOT memoize a failure — one timeout must not kill the link forever', () => {
      // The hazard that motivated memoizing at all is a sync spawn that HANGS
      // (#324), and that is the case which throws. Caching it would trade a
      // repeated stall for permanently losing every release-notes link on an
      // install already in trouble.
      const clock = stubClock();
      const failing = stubGitRemote(new Error('spawn timed out'));
      assert.equal(uc._getReleasesUrlBase(), null, 'degrades to no link for now');
      assert.equal(failing.count(), 1);

      clock.advance(uc.ORIGIN_LOOKUP_BACKOFF_MS);
      const recovered = stubGitRemote('https://github.com/o/r.git\n');
      assert.equal(uc._getReleasesUrlBase(), 'https://github.com/o/r/releases/tag/',
        'and the link comes back once git works again');
      assert.equal(uc._getReleasesUrlBase(), 'https://github.com/o/r/releases/tag/');
      assert.equal(recovered.count(), 1, 'a recovered answer is memoized like any other');
    });

    describe('a failure backs off instead of re-spawning on every check', () => {
      // Each attempt is a synchronous spawn of up to 2s on the event loop. With
      // the manual refresh floor at 10s, retrying on every check lets a degraded
      // install stall the whole server every few seconds.

      it('does not spawn again inside the back-off window', () => {
        const clock = stubClock();
        const failing = stubGitRemote(new Error('spawn timed out'));
        assert.equal(uc._getReleasesUrlBase(), null);
        clock.advance(uc.ORIGIN_LOOKUP_BACKOFF_MS - 1);
        assert.equal(uc._getReleasesUrlBase(), null, 'still no link while backing off');
        assert.equal(failing.count(), 1, 'no second spawn inside the window');
      });

      it('retries once the window has passed, and re-arms if it fails again', () => {
        const clock = stubClock();
        const failing = stubGitRemote(new Error('spawn timed out'));
        uc._getReleasesUrlBase();
        clock.advance(uc.ORIGIN_LOOKUP_BACKOFF_MS);
        assert.equal(uc._getReleasesUrlBase(), null);
        assert.equal(failing.count(), 2, 'the window elapsed, so the lookup ran again');

        clock.advance(uc.ORIGIN_LOOKUP_BACKOFF_MS - 1);
        uc._getReleasesUrlBase();
        assert.equal(failing.count(), 2, 'the second failure started a fresh window');
        clock.advance(1);
        uc._getReleasesUrlBase();
        assert.equal(failing.count(), 3);
      });

      it('_reset clears the back-off', () => {
        stubClock();
        const failing = stubGitRemote(new Error('spawn timed out'));
        uc._getReleasesUrlBase();
        uc._reset();
        uc._getReleasesUrlBase();
        assert.equal(failing.count(), 2);
      });

      it('holds across measurements, which is where the stall was paid', async () => {
        // `_buildStatus` reaches the lookup only when a tag was found, so the
        // stub serves one. Both measurements run inside the window.
        stubClock();
        stubLsRemote(TAGS);
        const failing = stubGitRemote(new Error('spawn timed out'));
        const first = await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        const second = await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        assert.equal(first.releaseUrl, null);
        assert.equal(second.releaseUrl, null);
        assert.equal(second.checkOk, true, 'the lookup failing is not a failed measurement');
        assert.equal(failing.count(), 1);
      });
    });
  });

  it('a failed check is visible at the default log level', async () => {
    // `lib/logger.js` defaults to `info`. At debug, an install that had quietly
    // stopped being able to detect releases left no trace an operator would
    // ever find — the failure mode is silence, so the log IS the feature.
    // #956 narrowed WHEN this fires (the transition, not every occurrence); it
    // did not narrow the level, which is the half that must not regress.
    const lines = captureAtInfo();
    try {
      stubLsRemote(null);
      await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
    } finally {
      lines.stop();
    }
    assert.ok(lines.all().some((l) => /Update checks are failing/.test(l)),
      'a failed check must surface at info, not only at debug');
  });

  describe('a durable failure is logged when it changes, not when it repeats (#956)', () => {
    it('warns once for an episode, however many times the check runs', async () => {
      // The flood: the client poll cadence equals AUTO_REFRESH_MIN_AGE_MS, so a
      // visible session page measured on nearly every tick — ~288 warnings a day
      // restating one fact that had not changed.
      const lines = captureAtInfo();
      try {
        stubLsRemote(null);
        for (let i = 0; i < 10; i++) {
          await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        }
      } finally {
        lines.stop();
      }
      assert.equal(lines.warnings().length, 1,
        'ten failed measurements are one episode, and one warning');
    });

    it('warns on the recovery, so the end of the episode is visible too', async () => {
      const lines = captureAtInfo();
      try {
        stubLsRemote(null);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        stubLsRemote(TAGS);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
      } finally {
        lines.stop();
      }
      const warnings = lines.warnings();
      assert.equal(warnings.length, 2, 'the episode has two ends and both are logged');
      assert.match(warnings[0], /failing/, 'the first says detection stopped');
      assert.match(warnings[1], /recovered/, 'the second says it came back');
    });

    it('warns again on a SECOND episode — the latch resets', async () => {
      // The mutation this exists to catch is a latch that is set and never
      // cleared: it silences the flood and also silences every future outage,
      // which looks identical to a healthy install in the log.
      const lines = captureAtInfo();
      try {
        stubLsRemote(null);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        stubLsRemote(TAGS);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        stubLsRemote(null);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
      } finally {
        lines.stop();
      }
      const warnings = lines.warnings();
      assert.equal(warnings.length, 3, 'fail, recover, fail — three transitions');
      assert.match(warnings[2], /failing/, 'the second outage is reported, not swallowed');
    });

    it('keeps the per-occurrence detail at debug rather than discarding it', async () => {
      // Narrowing the norm must not delete the evidence: every attempt is still
      // recorded with its own error, one level down, for anyone who turns it up.
      const logger = require('../lib/logger');
      const lines = [];
      logger.setConsoleStream({ write: (s) => lines.push(s) });
      logger.setLevel('debug');
      try {
        stubLsRemote(null);
        for (let i = 0; i < 3; i++) {
          await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        }
      } finally {
        logger.setConsoleStream(null);
        logger.setLevel('error');
      }
      const debugLines = lines.filter((l) => /\[DEBUG\].*Update check failed/.test(l));
      assert.equal(debugLines.length, 3, 'each attempt is still recorded at debug');
      assert.match(debugLines[0], /error=offline/, 'with its own error, not a summary');
    });

    it('the sync pre-flight path shares the same episode state', async () => {
      // One family, one latch. If the sync path kept its own state, an outage
      // seen first by the async timer would warn a second time the moment
      // `update-applier` ran its pre-flight — the flood returning by another door.
      const lines = captureAtInfo();
      try {
        stubLsRemote(null);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        stubLsRemoteSync(null);
        uc.checkForUpdate();
        uc.checkForUpdate();
      } finally {
        lines.stop();
      }
      assert.equal(lines.warnings().length, 1,
        'the same outage is one episode across both check forms');
    });

    it('a recovery seen by the sync path clears an episode the async path opened', async () => {
      const lines = captureAtInfo();
      try {
        stubLsRemote(null);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        stubLsRemoteSync(TAGS);
        uc.checkForUpdate();
      } finally {
        lines.stop();
      }
      const warnings = lines.warnings();
      assert.equal(warnings.length, 2);
      assert.match(warnings[1], /recovered/, 'either form can close the episode');
    });
  });

  describe('the rest of the family: three more durable states (#1335)', () => {
    /** Every `info` line this module emitted, in order. */
    const infos = (lines) => lines.all().filter((l) => /\[INFO\].*\[update-checker\]/.test(l));

    it('announces an available update once, not once per measurement', async () => {
      // THE WORST MEMBER, and the least obvious: this lives in `_buildStatus`,
      // which runs on EVERY measurement from four call sites, and it is at
      // `info` — `lib/logger.js`'s default — so unlike a debug line it shows up
      // without anyone turning the level up. The client's poll cadence equals
      // AUTO_REFRESH_MIN_AGE_MS, so an install one release behind emitted this
      // on nearly every tick.
      //
      // THE MUTATION: log unconditionally in `_reportAvailability` and this is
      // ten lines, not one.
      const lines = captureAtInfo();
      try {
        stubLsRemote(TAGS);
        for (let i = 0; i < 10; i++) {
          await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        }
      } finally {
        lines.stop();
      }
      const available = infos(lines).filter((l) => /Update available/.test(l));
      assert.equal(available.length, 1,
        'ten measurements of one unchanged fact are one line');
      assert.match(available[0], /v9\.9\.9/, 'and it names the release that is waiting');
    });

    it('announces AGAIN when a newer release appears — the version is the news', async () => {
      // Keyed on the version rather than a boolean, because an operator still on
      // an old release learning that a newer one landed is the whole point of
      // the line. A boolean latch would swallow it.
      //
      // THE MUTATION: latch on a boolean and the second release is never
      // announced.
      const lines = captureAtInfo();
      try {
        stubLsRemote(TAGS);
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        stubLsRemote('2222\trefs/tags/v10.0.0\n');
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
      } finally {
        lines.stop();
      }
      const available = infos(lines).filter((l) => /Update available/.test(l));
      assert.equal(available.length, 2, 'a different release is a different fact');
      assert.match(available[1], /v10\.0\.0/);
    });

    it('keeps the per-measurement detail at debug rather than discarding it', () => {
      // Same bargain #956 struck: narrowing the norm must not delete the
      // evidence. Every measurement still records what it saw, one level down.
      const logger = require('../lib/logger');
      const lines = [];
      logger.setConsoleStream({ write: (s) => lines.push(s) });
      logger.setLevel('debug');
      try {
        stubLsRemoteSync(TAGS);
        uc.checkForUpdate();
        uc.checkForUpdate();
        uc.checkForUpdate();
      } finally {
        logger.setConsoleStream(null);
        logger.setLevel('error');
      }
      const debugLines = lines.filter((l) => /\[DEBUG\].*Update available/.test(l));
      assert.equal(debugLines.length, 3, 'each measurement is still recorded at debug');
    });

    // THESE THREE ARE WHAT KEEPS #916 FROM REGRESSING, and they are behavioural.
    // A source-level guard asserting the levels stood here and was deleted: it
    // sliced across both reporters with an unbounded `[\s\S]*`, so demoting the
    // recovery to `debug` left it GREEN — it matched the surviving `log.warn(`
    // of the other reporter and spanned forward into the demoted call. Each test
    // in this block runs at `info` via `captureAtInfo`, so a demotion makes the
    // line vanish from the capture and the assertion fails. That is the guard.
    it('an unreadable running version warns once per episode, across BOTH check forms', async () => {
      // One family, one latch — the same property #956 established for the
      // offline case. The sync form is `update-applier`'s pre-flight, so two
      // latches would announce one episode twice, once per path.
      //
      // THE MUTATION: give the two call sites their own latches and this is 2.
      const lines = captureAtInfo();
      try {
        stubLsRemote(TAGS);
        stubLsRemoteSync(TAGS);
        uc._internal.currentVersion = () => null;
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        uc.checkForUpdate();
        uc.checkForUpdate();
      } finally {
        lines.stop();
      }
      const unreadable = lines.warnings().filter((l) => /running version/.test(l));
      assert.equal(unreadable.length, 1,
        'three measurements of one unreadable version are one episode');
    });

    it('warns on the recovery, so the end of the episode is visible too', async () => {
      const lines = captureAtInfo();
      const readable = uc._internal.currentVersion;
      try {
        stubLsRemote(TAGS);
        uc._internal.currentVersion = () => null;
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
        uc._internal.currentVersion = readable;
        await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
      } finally {
        lines.stop();
      }
      const versionWarnings = lines.warnings().filter((l) => /running version/.test(l));
      assert.equal(versionWarnings.length, 2, 'the episode opens and closes');
      assert.match(versionWarnings[1], /readable again/);
    });

  });

  it('reports from BOTH failure paths, not just the one under test', async () => {
    // The sync path is what `update-applier` runs pre-flight — i.e. one that
    // fails on an unattended server, where nobody is watching a dashboard.
    // Fixing only the async path would leave the quieter path dark.
    //
    // This asserted the PROPERTY by grepping this module for `log.warn('Update
    // check failed` twice. That tell stopped tracking the property when #956
    // moved the level decision into `_reportCheckOutcome` — so it now drives
    // each path for real, which is what the string count was standing in for.
    for (const drive of [
      () => { stubLsRemoteSync(null); uc.checkForUpdate(); },
      async () => { stubLsRemote(null); await new Promise((r) => uc.checkForUpdateAsync(r)); }
    ]) {
      uc._reset();
      const lines = captureAtInfo();
      try {
        await drive();
      } finally {
        lines.stop();
      }
      assert.ok(lines.warnings().length === 1,
        'each path reports its first failure at a level the operator sees');
    }
  });

  it('one throwing waiter cannot strand the others', async () => {
    // These callbacks write HTTP responses; writing to a socket the client
    // already closed throws. A bare fan-out loop would abandon every waiter
    // after the first, and the server's non-exiting uncaughtException handler
    // turns those into requests that simply never answer.
    stubLsRemote(TAGS);
    const served = [];
    await new Promise((resolve) => {
      uc.refreshIfStale(60000, () => { throw new Error('socket destroyed'); });
      uc.refreshIfStale(60000, (s) => { served.push(s.latestVersion); });
      uc.refreshIfStale(60000, (s) => { served.push(s.latestVersion); resolve(); });
    });
    assert.deepEqual(served, ['9.9.9', '9.9.9'], 'siblings of a throwing waiter still get served');
  });

  it('maps the manual flag to the right floor, in the right direction', () => {
    // The mutation this exists to catch is an inverted ternary, which hands
    // automatic checks the aggressive floor and operator requests the lazy one
    // — backwards, and invisible in review because both values are plausible.
    assert.equal(uc.resolveRefreshFloor(true), uc.MANUAL_REFRESH_MIN_AGE_MS);
    assert.equal(uc.resolveRefreshFloor(false), uc.AUTO_REFRESH_MIN_AGE_MS);
    // A malformed body must degrade to the SAFER (longer) floor, never the
    // aggressive one — `{"manual": "yes"}` is not consent to poll harder.
    for (const junk of [undefined, null, 'true', 1, {}]) {
      assert.equal(uc.resolveRefreshFloor(junk), uc.AUTO_REFRESH_MIN_AGE_MS,
        `${JSON.stringify(junk)} must not buy the manual floor`);
    }
  });

  it('the async transport builds exactly what _buildStatus builds', async () => {
    // The previous guard only checked that both functions mention _buildStatus.
    // That passes even if the async path hands it the wrong argument — so this
    // compares the actual payloads for the same tag list.
    stubLsRemote(TAGS);
    const viaAsync = await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
    const direct = uc._buildStatus(viaAsync.currentVersion, TAGS, viaAsync.checkedAt);
    assert.deepEqual(viaAsync, direct);
    assert.equal(viaAsync.latestVersion, '9.9.9', 'and it is the real parse, not two matching nulls');
  });

  it('a failed async query yields the failure payload, not a parse of empty output', async () => {
    stubLsRemote(null);
    const failed = await new Promise((resolve) => uc.checkForUpdateAsync(resolve));
    assert.deepEqual(failed, uc._buildStatus(failed.currentVersion, null, failed.checkedAt));
    assert.equal(failed.checkOk, false);
  });
});
