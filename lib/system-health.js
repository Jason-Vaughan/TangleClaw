'use strict';

/**
 * Machine-wide health detectors behind `GET /api/system/health` (#345).
 *
 * Three recurring conditions used to live only in memory files and issue
 * threads — the ttyd PTY-pool leak (#94/#144/#380), a server process older than
 * the code on disk (#199), and a launchd-spawned node without Full Disk Access
 * (#324/#859). Each detector here returns ONE of three states:
 *
 *   `fired`   — the condition was measured and is present; `remediation` is the
 *               one-line runnable fix, `hint` (when present) the prose around it.
 *   `clear`   — the condition was measured and is absent, or cannot exist on
 *               this platform (`detail` says which).
 *   `unknown` — the measurement itself failed; `detail` names why. This is never
 *               folded into `clear`: a probe that could not run has not said the
 *               machine is healthy, and the panel renders it as exactly that.
 *
 * Nothing here decides anything or restarts anything. The ttyd row reads the
 * watcher's own shared reading through `measureLeak` — the same measurement,
 * classification and thresholds the watcher acts on, with its PID, generation
 * and sample time — so the panel and the watchdog cannot disagree about one
 * instant. A failed measurement stays null there and is `unknown` here.
 *
 * A PROBE MUST NEVER HOLD THE EVENT LOOP: every other request and all terminal
 * traffic would wait with it. The ttyd reading shells out
 * (`launchctl`, `sysctl`, `ls`, `ps`) and `ps -A` on a box mid-PTY-exhaustion is
 * exactly the command that stalls — so the route reads a cached reading and, when
 * it is stale, STARTS a refresh it never awaits. The reading is warmed once at
 * boot (`warm()`), refreshed at most once per `TTYD_CACHE_TTL_MS` however many
 * tabs poll, and single-flighted so a slow measurement cannot pile up. The Full
 * Disk Access probe is a directory read in a scanner child under a hard deadline.
 * The TCC-authorized tmux server is asked anew for each answer, because a grant
 * can be revoked at any time: that answer waits for `tmux`, the loop does not
 * (#3987). The one program the loop still waits for is `git`, when
 * `lib/server-info.js` reads the checkout for the stale-server row (#3995).
 *
 * Every probe is injectable (`_setProbes`) so each state is testable without a
 * launchd, a PTY pool, or a TCC-protected directory on the test machine.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ttydWatcher = require('./ttyd-watcher');
const serverInfo = require('./server-info');
const serverPauses = require('./server-pauses');
const { TCC_PROTECTED_FOLDERS_PROSE } = require('./tcc-folders');
const checkoutState = require('./checkout-state');
const dirScanner = require('./dir-scanner');
const { createLogger } = require('./logger');

const log = createLogger('system-health');
const medusa = require('./medusa');
const store = require('./store');

const STATE_FIRED = 'fired';
const STATE_CLEAR = 'clear';
const STATE_UNKNOWN = 'unknown';

const TTYD_LABEL = ttydWatcher.DEFAULT_TTYD_LABEL;
const TTYD_REMEDIATION = `launchctl kickstart -k gui/$(id -u)/${TTYD_LABEL}`;
const SERVER_RESTART = 'launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server';
// Under the Linux systemd companion-unit stack (#2931/#2933), ttyd runs in
// its own `tangleclaw-ttyd.service` — the companion unit matching macOS's
// `com.tangleclaw.ttyd` launchd job — separately from the Node server's own
// `tangleclaw.service` (`com.tangleclaw.server`'s counterpart, restarted by
// `lib/server-info.js#buildRestartCommand` / named in `lib/master.js`'s
// troubleshooting prose). Restarting the right one matters: restarting
// `tangleclaw.service` here would not touch the process actually holding the
// leaked PTYs (#2934).
const LINUX_TTYD_REMEDIATION = 'systemctl --user restart tangleclaw-ttyd.service';
// `/proc/sys/kernel/pty/nr` (currently allocated) vs `/proc/sys/kernel/pty/max`
// (the kernel-wide ceiling) is the direct Linux equivalent of the macOS pool
// reading `measureLeak()` gets from `sysctl`/`ls /dev/ttys*` — same 85% default
// threshold as `ttyd-watcher.js#DEFAULT_PTY_THRESHOLD`, read fresh every call
// since it is a cheap synchronous file read, not something worth caching.
const LINUX_PTY_NR_PATH = '/proc/sys/kernel/pty/nr';
const LINUX_PTY_MAX_PATH = '/proc/sys/kernel/pty/max';
const LINUX_PTY_THRESHOLD_RATIO = 0.85;
// The runnable line is the restart that makes a fresh grant take effect; the
// grant itself is a System Settings gesture, which is prose, not a command.
const FDA_REMEDIATION = SERVER_RESTART;
// #3198: a grant made for a plain `which node` path (a Homebrew Cellar
// symlink) is lost the next time Homebrew upgrades node to a new patch
// directory — macOS binds the TCC grant to the resolved Mach-O path.
// Staging the owned, stable-path binary once and granting IT instead keeps
// the grant across every future upgrade; this is the one-time, Operator-gated
// System Settings step the acceptance criteria ask be clearly documented.
const FDA_HINT = 'Stage the owned, stable-path node binary once (`scripts/install-fda-anchor.sh --stage`), then grant '
  + 'IT Full Disk Access in System Settings → Privacy & Security → Full Disk Access (a one-time Operator step — this '
  + 'never does it for you), then run the restart — or keep every project outside '
  + `${TCC_PROTECTED_FOLDERS_PROSE}. A grant made for a plain \`which node\` path is lost again the next time Homebrew `
  + 'upgrades node; the owned path never moves.';
const RESTART_FALLBACK_REMEDIATION = 'Restart the TangleClaw server process (no launchd job or qualifying systemd user unit was found to restart it with)';

// #3318 (the 2026-11-26 disk-fill outage, #3315). The fixed ceiling, never
// operator-configurable: `diskWarningThresholdPercent` can move the WARNING
// point earlier or later, or disable it with 0/null, but can never raise or
// lower where this condition reads `critical` instead of `warning`.
const DISK_CRITICAL_THRESHOLD_PCT = 95;
const DISK_SPACE_REMEDIATION = 'Free up disk space on the host (remove old logs/backups, empty Trash, prune old sessions\' history) '
  + 'or move large data off this volume';

// The directory the Full Disk Access probe reads. `~/Documents` is the protected
// folder projects most often live under and the one #324/#859 were hit on; the
// full list is `lib/tcc-folders.js`.
const TCC_PROBE_SUBDIR = 'Documents';
const TCC_PROBE_TIMEOUT_MS = 5000;

// How long one ttyd reading is served before a refresh is started. Matches the
// dashboard's poll, so a single tab costs one measurement per minute and ten
// tabs still cost one.
const TTYD_CACHE_TTL_MS = 60 * 1000;

// A scanner of its own rather than the dashboard's shared background one: a
// probe that hangs kills the child it rides in, and every sibling request in
// that child dies with it. Sharing would let this panel's read cost the
// projects poll its answer. Forked lazily, so a server never asked for health
// never pays for it; the child exits on disconnect like the others.
let _healthScanner = null;

/**
 * The scanner instance the Full Disk Access probe uses, created on first use.
 * @returns {{request: Function, shutdown: Function}}
 */
function _scanner() {
  if (!_healthScanner) _healthScanner = dirScanner.createScanner();
  return _healthScanner;
}

/**
 * Read one directory in the scanner child under a deadline. Resolves when the
 * read answered; rejects with the scanner's error (carrying `tcTimedOut` when
 * the path never answered) otherwise.
 * @param {string} dir - Absolute path to read.
 * @returns {Promise<{entries: number}>}
 */
function _defaultProbeDir(dir) {
  return _scanner().request('probeDir', { dir }, {
    timeoutMs: TCC_PROBE_TIMEOUT_MS,
    what: `health probe of ${dir}`,
    // Opt into the backoff: a path that did not answer is not asked again for
    // 30s, widening to 5 minutes, so a dashboard polling this route cannot
    // turn one unreadable folder into a killed child per poll.
    pathKey: dir
  });
}

const _defaultProbes = {
  platform: () => process.platform,
  homedir: () => os.homedir(),
  now: () => Date.now(),
  measureLeak: () => ttydWatcher.measureLeak(),
  // Where the owned ttyd runtime lives (#1245, ADR 0018), so the ttyd row can
  // say when launchd is running some other binary and the fix is not in force.
  managedTtydPath: () => require('./ttyd-runtime').runtimePaths(require('./tangleclaw-home').baseDir()).ttyd,
  // The watcher's newest reading, so a cached panel reading of a ttyd that has
  // since been restarted is dropped instead of being served as current.
  latestGeneration: () => {
    const r = ttydWatcher.latestReading();
    return r ? r.generation : null;
  },
  serverInfo: async () => serverInfo.getServerInfo({ disk: await serverInfo.readDiskCommit() }),
  // The same cached classification the stale banner reads, so the two cannot
  // disagree about whether a restart would load anything.
  restartImpact: (info) => checkoutState.impactSnapshot(serverInfo.getRepoRoot(), info.startupSha, info.currentDiskSha),
  probeDir: _defaultProbeDir,
  medusaListenerCount: () => medusa.activeListenerCount(),
  medusaBridgeHealth: () => medusa.checkBridgeHealth(),
  // Read as plain strings, not parsed here, so a probe override in tests can
  // hand back malformed content and exercise the same parse-failure path a
  // real unreadable/garbled /proc file would hit.
  readLinuxPtyNr: () => fs.readFileSync(LINUX_PTY_NR_PATH, 'utf8'),
  readLinuxPtyMax: () => fs.readFileSync(LINUX_PTY_MAX_PATH, 'utf8'),
  // #3198: the FDA row's own node identity — which binary this process
  // actually is, resolved past any Homebrew Cellar symlink, and the stable
  // path the owned runtime (scripts/install-fda-anchor.sh) would stage it
  // at, so the panel can say whether a Homebrew patch upgrade has already
  // moved `node` out from under a grant that was made for the OLD Cellar
  // path (#3198's own root cause) rather than leaving that silent until a
  // stopped session under ~/Documents fails to launch.
  execPath: () => process.execPath,
  realpath: (p) => fs.realpathSync(p),
  managedNodePath: () => path.join(require('./tangleclaw-home').baseDir(), 'bin', 'node'),
  // Non-mutating (#3198) — never starts the TCC-authorized tmux server or
  // recreates its anchor session; see `lib/tmux.js#probeTccServerHealth`. The
  // Async form, because this runs on a request (#3987).
  // PRR-A R1 BLOCKING 2: pass the same protected directory
  // `detectFullDiskAccess`'s own probe targets, as `cwd`, so `readable` is
  // actually measured in production instead of staying `null` forever —
  // `GET /api/system/health` is the whole reason this socket's readability
  // matters, not just whether the server/anchor are up.
  tccSocketHealth: () => require('./tmux').probeTccServerHealthAsync({ cwd: path.join(os.homedir(), TCC_PROBE_SUBDIR) }),
  // #3318: the operator's own configured threshold (0/null disables the
  // check entirely), and the writable data volume to measure — the
  // directory TangleClaw's own database, configs and session history live
  // under, which is the volume that actually fills from this project's own
  // use, whatever else shares the host disk. `statfs` is the one
  // synchronous syscall this detector makes; everything above it (reading
  // config, resolving the base path) is already cheap and in-memory, so
  // neither needed its own probe seam beyond what these two already give a
  // test to override.
  diskWarningThresholdPercent: () => store.config.load().diskWarningThresholdPercent,
  basePath: () => store._getBasePath(),
  statfs: (dir) => fs.statfsSync(dir)
};

let _probes = { ..._defaultProbes };

// The cached ttyd reading. `at === 0` means no measurement has completed yet;
// `error` is set when the last one threw. `inFlight` is the single-flight
// promise, so however many requests find the reading stale, one refresh runs.
let _ttyd = { reading: null, error: null, at: 0, inFlight: null };

// The set of condition ids that fired at the last `getHealth`, as a key, so the
// warn log fires on a transition rather than on every poll of every tab.
let _lastFiredKey = null;

/**
 * Build one condition record in the shape the route serves and the panel reads.
 * @param {string} id - Stable identifier, unique across the detector list.
 * @param {string} title - Short human name for the condition.
 * @param {'fired'|'clear'|'unknown'} state - The detector's verdict.
 * @param {string} detail - What was measured, or why it could not be.
 * @param {string} remediation - One-line runnable fix; carried on every state so
 *   a client can show it wherever it chooses, but the panel shows it only on `fired`.
 * @param {string} [hint] - Prose around the fix (a Settings gesture, an alternative).
 * @param {object} [extra] - Extra fields merged onto the record as-is (#3198's own
 *   `reading`), for a detector whose condition carries more than the shared shape.
 * @returns {{id: string, title: string, state: string, detail: string, remediation: string, hint?: string}}
 */
function _condition(id, title, state, detail, remediation, hint, extra) {
  const c = { id, title, state, detail, remediation };
  if (hint) c.hint = hint;
  if (extra) Object.assign(c, extra);
  return c;
}

/**
 * Start a ttyd measurement unless one is already running. Never awaited by a
 * request: the result lands in `_ttyd` when it lands, and the NEXT read serves
 * it. A measurement that throws is recorded as such (rendered `unknown`), and
 * one that never settles leaves the last good reading in place.
 * @param {object} probes - The probes in force.
 * @returns {Promise<void>} The in-flight refresh (a test seam; production ignores it).
 */
function _refreshTtyd(probes) {
  if (_ttyd.inFlight) return _ttyd.inFlight;
  _ttyd.inFlight = Promise.resolve()
    .then(() => probes.measureLeak())
    .then(
      (reading) => { _ttyd.reading = reading; _ttyd.error = null; _ttyd.at = probes.now(); },
      (err) => { _ttyd.reading = null; _ttyd.error = err; _ttyd.at = probes.now(); }
    )
    .finally(() => { _ttyd.inFlight = null; });
  return _ttyd.inFlight;
}

/**
 * Take the first ttyd reading at boot so the dashboard's first poll after a
 * restart finds a measurement rather than "still running". No-op off macOS,
 * where the condition cannot exist. Fire-and-forget.
 * @returns {void}
 */
function warm() {
  if (_probes.platform() !== 'darwin') return;
  _refreshTtyd(_probes);
}

/**
 * Linux's half of detector (a): there is no per-process `tmux attach` leak to
 * count the way macOS's `measureLeak()` does against the `tangleclaw-ttyd`
 * companion unit — the Linux-relevant failure mode is the kernel-wide PTY
 * pool itself running out, read directly from `/proc/sys/kernel/pty/{nr,max}`.
 * Synchronous and uncached on purpose: both reads are a few bytes from procfs,
 * nowhere near the cost `measureLeak()`'s `sysctl`/`ps` shell-outs justify a
 * cache for on macOS.
 * @param {string} title - The condition's title (shared with the macOS path).
 * @param {object} probes - Injected probes (test seam).
 * @returns {{id: string, title: string, state: string, detail: string, remediation: string}}
 */
function _detectLinuxPty(title, probes) {
  let nrRaw;
  let maxRaw;
  try {
    nrRaw = probes.readLinuxPtyNr();
    maxRaw = probes.readLinuxPtyMax();
  } catch (err) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      `could not read ${LINUX_PTY_NR_PATH} / ${LINUX_PTY_MAX_PATH}: ${err.message}`,
      LINUX_TTYD_REMEDIATION);
  }
  // `parseInt` alone accepts leading digits and silently drops everything
  // after them ('870junk' -> 870) and accepts a leading '-', so a truncated
  // or corrupted procfs read would parse as if it were a real, merely-small
  // or merely-negative count instead of being caught here. Require the WHOLE
  // trimmed string to be an unsigned integer first.
  const nrTrimmed = String(nrRaw).trim();
  const maxTrimmed = String(maxRaw).trim();
  if (!/^\d+$/.test(nrTrimmed) || !/^\d+$/.test(maxTrimmed)) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      `${LINUX_PTY_NR_PATH} / ${LINUX_PTY_MAX_PATH} did not parse as numbers (got ${JSON.stringify(nrTrimmed)} / ${JSON.stringify(maxTrimmed)})`,
      LINUX_TTYD_REMEDIATION);
  }
  const nr = parseInt(nrTrimmed, 10);
  const max = parseInt(maxTrimmed, 10);
  if (!Number.isFinite(nr) || !Number.isFinite(max) || max <= 0) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      `${LINUX_PTY_NR_PATH} / ${LINUX_PTY_MAX_PATH} did not parse as numbers (got ${JSON.stringify(nrTrimmed)} / ${JSON.stringify(maxTrimmed)})`,
      LINUX_TTYD_REMEDIATION);
  }
  const ratio = nr / max;
  const exhausted = ratio >= LINUX_PTY_THRESHOLD_RATIO;
  const detail = `PTY pool ${nr}/${max} slots in use (threshold ${Math.round(LINUX_PTY_THRESHOLD_RATIO * 100)}%)`;
  const condition = _condition('ttyd-leak', title, exhausted ? STATE_FIRED : STATE_CLEAR, detail, LINUX_TTYD_REMEDIATION);
  condition.reading = { pool: { used: nr, cap: max, exhausted }, orphans: null };
  return condition;
}

/**
 * Detector (a): ttyd PTY-pool exhaustion / leaked `tmux attach` children
 * (#94/#144/#380). Classifies the CACHED reading from `measureLeak`, starting a
 * refresh when it is older than `TTYD_CACHE_TTL_MS` — never waiting for one.
 *
 * Fires when EITHER gate trips. Clear only when BOTH were measured and neither
 * tripped — one gate measured clear beside one that could not be read is
 * `unknown`, because the watcher's own history (#380: 90 orphans at pool ratio
 * 0.45) is that the gates disagree exactly when it matters.
 *
 * @param {object} [probes=_probes] - Injected probes (test seam).
 * @returns {{id: string, title: string, state: string, detail: string, remediation: string}}
 */
function detectTtydLeak(probes = _probes) {
  const title = 'Terminal (ttyd) PTY leak';
  const platform = probes.platform();
  if (platform === 'linux') return _detectLinuxPty(title, probes);
  if (platform !== 'darwin') {
    const condition = _condition('ttyd-leak', title, STATE_CLEAR,
      `not applicable on ${platform}: the leak is a macOS kernel behaviour and the watcher only runs there`,
      TTYD_REMEDIATION);
    // Said as a value, not only in `detail`: release certification refuses a
    // platform with no owned ttyd rather than waiting on a reading that never comes.
    condition.applicable = false;
    return condition;
  }
  // A cached reading of a ttyd that has since been replaced describes a process
  // that no longer exists. Drop it and re-measure rather than serve its counts.
  const latestGeneration = probes.latestGeneration ? probes.latestGeneration() : null;
  const cachedGeneration = _ttyd.reading ? _ttyd.reading.generation : null;
  const replaced = !!(latestGeneration && cachedGeneration && latestGeneration !== cachedGeneration);
  if (_ttyd.at === 0 || replaced || probes.now() - _ttyd.at >= TTYD_CACHE_TTL_MS) {
    _refreshTtyd(probes);
  }
  if (_ttyd.at === 0) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      'the first measurement is still running; it is taken off the request path and will be here on the next poll',
      TTYD_REMEDIATION);
  }
  if (replaced) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      'ttyd has restarted since the last reading; the new process is being measured and will be here on the next poll',
      TTYD_REMEDIATION);
  }
  if (_ttyd.error) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      `measurement threw: ${_ttyd.error.message}`, TTYD_REMEDIATION);
  }
  const m = _ttyd.reading;
  if (m.pid === null) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      `launchd job ${TTYD_LABEL} is not running, so its child processes cannot be counted`,
      TTYD_REMEDIATION);
  }
  const condition = _withReading(_classifyTtyd(m, title), m);
  return _noteBinary(condition, m, probes);
}

/**
 * Say, on the ttyd row, when launchd is running a binary other than the owned
 * runtime: the #1245 fix lives in that runtime, so a machine still on the
 * Homebrew ttyd (not yet cut over, or deliberately rolled back) is leaking
 * whatever its counts say today. A note, not a state change: the counts are
 * still what they are.
 * @param {object} condition - The ttyd verdict.
 * @param {object} m - The `measureLeak` summary.
 * @param {object} probes - The probes in force.
 * @returns {object} The same condition.
 */
function _noteBinary(condition, m, probes) {
  let managed = null;
  try { managed = probes.managedTtydPath ? probes.managedTtydPath() : null; } catch { managed = null; }
  condition.reading.binary = m.binary || null;
  // Unknown is not "not managed": a probe that could not say which binary is
  // running establishes nothing about whether the fix is in force.
  condition.reading.managed = (!managed || !m.binary) ? null : m.binary === managed;
  if (managed && !m.binary && m.pid !== null) {
    condition.detail += '; could not read which ttyd binary launchd is running, so whether the #1245 fix is in force is unknown';
  }
  if (managed && m.binary && m.binary !== managed) {
    condition.detail += `; ttyd is running ${m.binary}, not the owned runtime ${managed}, so the #1245 leak fix is not in force`;
  }
  return condition;
}

/**
 * The verdict for one ttyd reading that has a running process behind it.
 * @param {object} m - The `measureLeak` summary.
 * @param {string} title - The condition's title.
 * @returns {{id: string, title: string, state: string, detail: string, remediation: string}}
 */
function _classifyTtyd(m, title) {
  const poolFired = !!(m.pool && m.pool.exhausted);
  const orphanFired = m.orphans !== null && m.orphans >= m.orphanThreshold;
  // Children exiting right now but not yet seen exiting long enough to be
  // confirmed: the normal cost of tabs closing. Named so a reconnect burst is
  // visible without being counted as a leak, which is also exactly what the
  // watcher does with them.
  const transientNote = m.transient > 0
    ? `${m.transient} more exiting but not yet confirmed wedged (not yet seen exiting for ${Math.round(m.wedgeAgeMs / 1000)}s)`
    : null;
  // With the watcher switched off nothing restarts a leaking ttyd, so the panel
  // is the only prompt left. A leak it can see must still read as fired; only a
  // HEALTHY reading is downgraded, because "clear" would claim a safety net
  // that is not there.
  const disabledNote = m.disabled
    ? `the ttyd watcher is disabled (${m.disabledBy}), so nothing will restart a leaking ttyd`
    : null;
  if (poolFired || orphanFired) {
    const parts = [];
    if (poolFired) parts.push(`PTY pool ${m.pool.used}/${m.pool.cap} slots in use (threshold ${Math.round(m.ptyThresholdRatio * 100)}%)`);
    if (orphanFired) parts.push(`${m.orphans} leaked tmux clients under ttyd (threshold ${m.orphanThreshold})`);
    if (transientNote) parts.push(transientNote);
    if (disabledNote) parts.push(`${disabledNote}: restart it by hand`);
    return _condition('ttyd-leak', title, STATE_FIRED, parts.join('; '), TTYD_REMEDIATION);
  }
  if (m.pool === null || m.orphans === null) {
    const failed = [];
    if (m.pool === null) failed.push('PTY pool (sysctl / ls /dev/ttys*)');
    if (m.orphans === null) failed.push('ttyd child processes (ps)');
    return _condition('ttyd-leak', title, STATE_UNKNOWN,
      `could not read ${failed.join(' and ')}` + (disabledNote ? `; ${disabledNote}` : ''), TTYD_REMEDIATION);
  }
  const counts = `PTY pool ${m.pool.used}/${m.pool.cap} slots in use; ${m.orphans} leaked tmux clients`
    + (transientNote ? `; ${transientNote}` : '');
  if (disabledNote) {
    return _condition('ttyd-leak', title, STATE_UNKNOWN, `${disabledNote}; ${counts}`, TTYD_REMEDIATION);
  }
  return _condition('ttyd-leak', title, STATE_CLEAR, counts, TTYD_REMEDIATION);
}

/**
 * Attach the identity of the reading a ttyd verdict was made from, and the last
 * kickstart receipt, so a reader can tell WHICH ttyd and WHEN — the payload's
 * `checkedAt` is the request time, which says nothing about how old the reading is.
 *
 * The counts travel as numbers too, so a machine reader (release-candidate
 * certification) judges the same wedged count, orphan gate and pool use the
 * verdict was made from, without parsing `detail`. Each is null when it could
 * not be measured, never zero.
 *
 * @param {object} condition - The verdict.
 * @param {object} m - The `measureLeak` summary it came from.
 * @returns {object} The same condition, extended.
 */
function _withReading(condition, m) {
  condition.reading = {
    pid: m.pid,
    generation: m.generation,
    sampledAt: typeof m.sampledAt === 'number' ? new Date(m.sampledAt).toISOString() : null,
    wedged: Number.isSafeInteger(m.orphans) ? m.orphans : null,
    orphanGate: typeof m.orphanGate === 'boolean' ? m.orphanGate : null,
    pool: m.pool ? { used: m.pool.used, cap: m.pool.cap } : null
  };
  condition.lastReceipt = m.lastReceipt || null;
  return condition;
}

/**
 * The restart-impact verdict for a stale server, or `'unknown'` when the
 * classification cannot be read.
 * @param {object} probes - Injected probes.
 * @param {object} info - Server info.
 * @returns {string} `records-only`, `executable`, `mixed`, `pending` or `unknown`.
 */
function _restartImpact(probes, info) {
  try {
    const snap = probes.restartImpact(info);
    return (snap && typeof snap.impact === 'string') ? snap.impact : 'unknown';
  } catch (err) {
    log.warn('restart-impact read failed during the stale-server check', { error: err.message });
    return 'unknown';
  }
}

/**
 * Detector (b): the running server is older than the code on disk (#199).
 * Reuses `lib/server-info.js` — the same three-state `isStale` the stale-server
 * banner reads — rather than probing git a second time, and the same cached
 * restart-impact classification: a range of records-only commits (docs,
 * tests, plans) is clear, because a restart would load nothing.
 *
 * @param {object} [probes=_probes] - Injected probes (test seam).
 * @returns {Promise<{id: string, title: string, state: string, detail: string, remediation: string}>}
 */
async function detectStaleServer(probes = _probes) {
  const title = 'Server running old code';
  let info;
  try {
    info = await probes.serverInfo();
  } catch (err) {
    return _condition('stale-server', title, STATE_UNKNOWN,
      `server-info read threw: ${err.message}`, RESTART_FALLBACK_REMEDIATION);
  }
  const remediation = serverInfo.buildRestartCommand(info.restartMechanism) || RESTART_FALLBACK_REMEDIATION;
  if (info.isStale === true) {
    const versionMoved = info.runningVersion && info.diskVersion && info.runningVersion !== info.diskVersion;
    const detail = versionMoved
      ? `running v${info.runningVersion}, v${info.diskVersion} is on disk`
      : `running ${String(info.startupSha || '?').slice(0, 7)}, disk is at ${String(info.currentDiskSha || '?').slice(0, 7)}`
        + (info.commitsAhead > 0 ? ` (${info.commitsAhead} commit${info.commitsAhead === 1 ? '' : 's'} ahead)` : '');
    const impact = _restartImpact(probes, info);
    // Only a range classified records-only clears: missing or unfinished
    // evidence never downgrades the condition.
    if (impact === 'records-only') {
      return _condition('stale-server', title, STATE_CLEAR, `${detail}: records-only commits, no restart needed`, remediation);
    }
    if (impact === 'executable' || impact === 'mixed') {
      return _condition('stale-server', title, STATE_FIRED, detail, remediation);
    }
    return _condition('stale-server', title, STATE_FIRED, `${detail}; restart impact unknown`, remediation);
  }
  if (info.isStale === false) {
    return _condition('stale-server', title, STATE_CLEAR,
      info.startupSha ? `running ${String(info.startupSha).slice(0, 7)}, same as disk` : 'running code matches disk',
      remediation);
  }
  return _condition('stale-server', title, STATE_UNKNOWN,
    info.staleUnknownReason || 'staleness could not be determined', remediation);
}

/**
 * Detector (d): the host's writable data volume is running low on space
 * (#3318, the 2026-11-26 disk-fill outage, #3315).
 *
 * Measures `store._getBasePath()`'s own volume — the directory
 * TangleClaw's own database, configs and session history live under, which
 * is the volume that actually fills from this project's own use, whatever
 * else shares the host disk. `state` is `clear` below the operator's own
 * `diskWarningThresholdPercent` (default 85, range 50-98; 0 or null
 * disables the check entirely — `detail` and `disk` both say so rather than
 * reporting a fake measurement), `fired` at or above it. `disk.status` goes
 * further than `state` can: `'ok'`, `'warning'` (at/above the threshold) or
 * `'critical'` (at/above the FIXED `DISK_CRITICAL_THRESHOLD_PCT`, 95%,
 * which the operator's own threshold can never move) — a client wanting the
 * three-way severity reads `disk.status`, one wanting the shared
 * fired/clear/unknown contract every other condition here uses reads
 * `state`.
 *
 * `disk` is null on every path that measured nothing at all (disabled, or a
 * probe that threw) — never a zeroed-out object a caller could mistake for
 * "0% used".
 *
 * @param {object} [probes=_probes] - Injected probes (test seam).
 * @returns {{id: string, title: string, state: string, detail: string, remediation: string,
 *   disk: ({totalBytes: number, availBytes: number, usedPct: number, thresholdPct: number, status: string}|null)}}
 */
function detectDiskSpace(probes = _probes) {
  const title = 'Host storage running low';
  const remediation = DISK_SPACE_REMEDIATION;

  let thresholdPct;
  try {
    thresholdPct = probes.diskWarningThresholdPercent();
  } catch (err) {
    return _condition('disk-space', title, STATE_UNKNOWN, `threshold read threw: ${err.message}`, remediation, null, { disk: null });
  }
  if (thresholdPct === 0 || thresholdPct === null || thresholdPct === undefined) {
    return _condition('disk-space', title, STATE_CLEAR, 'disk space warning disabled by configuration', remediation, null, { disk: null });
  }

  let stat;
  try {
    stat = probes.statfs(probes.basePath());
  } catch (err) {
    return _condition('disk-space', title, STATE_UNKNOWN, `disk usage read threw: ${err.message}`, remediation, null, { disk: null });
  }
  const totalBytes = stat.blocks * stat.bsize;
  const availBytes = stat.bavail * stat.bsize;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return _condition('disk-space', title, STATE_UNKNOWN, 'disk usage read returned no usable totals', remediation, null, { disk: null });
  }

  const usedPct = Math.round(((totalBytes - availBytes) / totalBytes) * 1000) / 10;
  const status = usedPct >= DISK_CRITICAL_THRESHOLD_PCT ? 'critical' : usedPct >= thresholdPct ? 'warning' : 'ok';
  const disk = { totalBytes, availBytes, usedPct, thresholdPct, status };
  const detail = `${usedPct}% used (warn at ${thresholdPct}%, critical at ${DISK_CRITICAL_THRESHOLD_PCT}%)`;

  if (status === 'ok') return _condition('disk-space', title, STATE_CLEAR, detail, remediation, null, { disk });
  return _condition('disk-space', title, STATE_FIRED, detail, remediation, null, { disk });
}

/**
 * The FDA condition's own node-identity and TCC-socket reading (#3198):
 * which `node` binary this process actually is, resolved past any Homebrew
 * Cellar symlink, whether that resolved path is the owned stable-path
 * runtime `scripts/install-fda-anchor.sh` stages, and a non-mutating
 * summary of the TCC-authorized tmux server (`lib/tmux.js#TCC_SOCKET`).
 * Never throws: an unreadable realpath, or a socket probe that itself
 * throws, degrades that one field rather than the whole reading.
 * @param {object} probes
 * @returns {Promise<{execPath: string, resolvedExecPath: string, managedNodePath: string, usingManagedNode: boolean,
 *   tccSocket: {name: string|null, running: boolean, anchorAlive: boolean, readable: boolean|null}}>}
 */
async function _fdaReading(probes) {
  const execPath = probes.execPath();
  let resolvedExecPath = execPath;
  try {
    resolvedExecPath = probes.realpath(execPath);
  } catch { // prawduct:allow prawduct/broad-except -- an unreadable symlink degrades this one field, not the whole FDA reading
    /* keep execPath unresolved */
  }
  const managedNodePath = probes.managedNodePath();
  const usingManagedNode = resolvedExecPath === managedNodePath || execPath === managedNodePath;
  let socket = null;
  try {
    socket = await probes.tccSocketHealth();
  } catch { // prawduct:allow prawduct/broad-except -- a probe failure degrades tccSocket to its own "nothing learned" shape, not the whole FDA reading
    socket = null;
  }
  const tccSocket = {
    name: socket ? socket.socket : null,
    running: Boolean(socket && socket.running),
    anchorAlive: Boolean(socket && socket.anchorAlive),
    readable: socket ? socket.readable : null
  };
  return { execPath, resolvedExecPath, managedNodePath, usingManagedNode, tccSocket };
}

/**
 * One line summarizing an FDA reading for `detail` — the resolved node path,
 * whether it is the owned stable-path runtime, and the TCC-authorized tmux
 * server's own running/anchor state, so an operator reading `detail` alone
 * (never just `condition.reading`) already sees the #3198 root cause.
 * @param {Awaited<ReturnType<typeof _fdaReading>>} reading
 * @returns {string}
 */
function _fdaReadingSummary(reading) {
  const nodeNote = reading.usingManagedNode
    ? 'the owned, stable-path runtime'
    : 'NOT the owned stable-path runtime — a Homebrew upgrade can move this path and drop its FDA grant';
  const socketName = reading.tccSocket.name || 'the TCC-authorized';
  const socketNote = !reading.tccSocket.running ? 'not running'
    : reading.tccSocket.anchorAlive ? 'running with its anchor session alive' : 'running but its anchor session is gone';
  return `node is ${reading.resolvedExecPath} (${nodeNote}); ${socketName} tmux server is ${socketNote}`;
}

/**
 * Detector (c): the install / launchd TCC hazard (#324, #859) — this node
 * process lacks Full Disk Access, so a read under `~/Documents` never returns.
 *
 * Measured the way the product already survives it: the read runs in a
 * scanner child under a deadline (`lib/dir-scanner.js`), because an in-process
 * read on the event loop is the exact defect #859 fixed. Two outcomes are the
 * hazard: a read that timed out (the launchd case — no error, no answer), and
 * an `EPERM`/`EACCES` refusal (the case where macOS does answer, and answers
 * no). A read that answered is clear; a target that does not exist, or any
 * other error, is unknown — nothing was learned about the grant.
 *
 * #3198: every state also carries `reading` — the resolved node identity and
 * TCC-authorized tmux socket health from {@link _fdaReading} — so a
 * pre-deploy/post-deploy check can tell a Homebrew-upgrade-induced FDA loss
 * (`usingManagedNode: false`) apart from a stopped-session TCC anchor
 * problem (`tccSocket.anchorAlive: false`) even on a `clear` read, before
 * either one actually breaks a launch.
 *
 * @param {object} [probes=_probes] - Injected probes (test seam).
 * @returns {Promise<{id: string, title: string, state: string, detail: string, remediation: string, hint?: string, reading: object}>}
 */
async function detectFullDiskAccess(probes = _probes) {
  const title = 'Full Disk Access missing';
  const platform = probes.platform();
  if (platform !== 'darwin') {
    return _condition('full-disk-access', title, STATE_CLEAR,
      `not applicable on ${platform}: there is no TCC gate on this platform`, FDA_REMEDIATION, FDA_HINT);
  }
  const reading = await _fdaReading(probes);
  const readingSummary = _fdaReadingSummary(reading);
  const target = path.join(probes.homedir(), TCC_PROBE_SUBDIR);
  try {
    const result = await probes.probeDir(target);
    return _condition('full-disk-access', title, STATE_CLEAR,
      `${target} answered (${result.entries} entries). ${readingSummary}`, FDA_REMEDIATION, FDA_HINT, { reading });
  } catch (err) {
    if (err && err.tcTimedOut) {
      return _condition('full-disk-access', title, STATE_FIRED,
        `${target} did not answer within ${TCC_PROBE_TIMEOUT_MS / 1000}s — on macOS that is what a protected folder does when node has no Full Disk Access. ${readingSummary}`,
        FDA_REMEDIATION, FDA_HINT, { reading });
    }
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return _condition('full-disk-access', title, STATE_FIRED,
        `${target} refused the read (${err.code}) — macOS denies a process without Full Disk Access. ${readingSummary}`,
        FDA_REMEDIATION, FDA_HINT, { reading });
    }
    if (err && err.code === 'ENOENT') {
      return _condition('full-disk-access', title, STATE_UNKNOWN,
        `${target} does not exist, so there was nothing to probe. ${readingSummary}`, FDA_REMEDIATION, FDA_HINT, { reading });
    }
    return _condition('full-disk-access', title, STATE_UNKNOWN,
      `probe of ${target} failed: ${(err && err.message) || String(err)}. ${readingSummary}`, FDA_REMEDIATION, FDA_HINT, { reading });
  }
}

/**
 * A Bridge that is required and not there (#1130).
 *
 * Fires only when something is actually depending on it — at least one listener
 * is running — because a host that has never enabled Medusa does not have a
 * problem, and a condition that fires on every install is one operators learn to
 * ignore. That count comes from the listener map rather than the sessions table:
 * the Project Master has no sessions row (ADR 0008) and was the first listener
 * the reporting install saw fail, so a sessions walk would skip exactly it.
 *
 * The `unknown` state is real here and belongs to this function rather than to
 * the probe: `checkBridgeHealth` always reaches a verdict, so the only way to
 * have no answer is to have failed to reach it at all.
 *
 * @param {typeof _defaultProbes} [probes] - Probe seam, like every other detector
 *   here. Deliberately NOT a private `deps` object: `getHealth` calls the
 *   detectors with no arguments, so a second seam would be unreachable from a
 *   `_setProbes` test of the whole payload — and a suite that happened to start a
 *   listener would then make real network calls from a unit test.
 * @returns {Promise<{id: string, title: string, state: string, detail: string, remediation: string, hint?: string}>}
 */
async function detectMedusaBridge(probes = _probes) {
  const title = 'Medusa Bridge reachable';
  const count = probes.medusaListenerCount;
  const check = probes.medusaBridgeHealth;
  let listenerCount;
  try {
    listenerCount = count();
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- this panel must degrade, never throw:
    // one condition that cannot be evaluated may not take the others off the panel.
    return _condition('medusa-bridge', title, STATE_UNKNOWN,
      `Could not tell whether any session has Medusa enabled: ${err.message}`,
      'Retry; if it persists the Medusa integration is failing to load.');
  }
  if (listenerCount === 0) {
    return _condition('medusa-bridge', title, STATE_CLEAR,
      'No session has Medusa enabled, so no Bridge is required.', '');
  }

  let health;
  try {
    health = await check();
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- same reason; a probe that throws is a
    // check we could not make, which is `unknown`, not a Bridge that is absent.
    return _condition('medusa-bridge', title, STATE_UNKNOWN,
      `${listenerCount} listener(s) are running but the Bridge could not be checked: ${err.message}`,
      'Retry; if it persists, check the Bridge by hand at its configured URL.');
  }

  if (health.code === medusa.BRIDGE_HEALTH_CODES.UNKNOWN) {
    // A probe deadline expired, so nothing about the Bridge was established.
    // Reporting `fired` here would assert a definite negative about a check that
    // merely did not finish — the exact false certainty this condition exists to
    // remove, one layer up from the ABSENT/UNKNOWN split inside the probe.
    return _condition('medusa-bridge', title, STATE_UNKNOWN,
      `${listenerCount} listener(s) are enabled and ${health.detail}`,
      `curl -sS ${health.httpUrl}/health`,
      health.hint || 'Retry, or reach the endpoints by hand.');
  }
  if (health.healthy) {
    return _condition('medusa-bridge', title, STATE_CLEAR,
      `${listenerCount} listener(s) running against a Bridge answering on both transports`
        + `${health.version ? ` (v${health.version})` : ''}.`, '');
  }
  return _condition('medusa-bridge', title, STATE_FIRED,
    `${listenerCount} listener(s) are enabled but the Bridge is not usable (${health.code}) — ${health.detail}`,
    `curl -sS ${health.httpUrl}/health`,
    health.hint || 'Check the Medusa Bridge on this host.');
}

/**
 * Run every detector and assemble the payload `GET /api/system/health` serves.
 * Detectors never reject: each maps its own failure to `unknown`, so one broken
 * probe cannot take the OTHER conditions off the panel. The fired set is
 * logged when it CHANGES — a condition that stays fired across a hundred polls
 * is one warn line, and its clearing is one info line.
 *
 * @returns {Promise<{checkedAt: string, conditions: Array<{id: string, title: string, state: string, detail: string, remediation: string, hint?: string}>, disk: (object|null), pauses: ({p99Ms: number, maxMs: number, pausedMs: number}|null)}>}
 */
async function getHealth() {
  const diskSpace = detectDiskSpace();
  const conditions = [
    detectTtydLeak(),
    await detectStaleServer(),
    await detectFullDiskAccess(),
    await detectMedusaBridge(),
    diskSpace
  ];
  const fired = conditions.filter((c) => c.state === STATE_FIRED).map((c) => c.id);
  const key = fired.join(',');
  if (key !== _lastFiredKey) {
    if (fired.length > 0) log.warn('system health conditions fired', { fired });
    else if (_lastFiredKey) log.info('system health conditions cleared', { previously: _lastFiredKey.split(',') });
    _lastFiredKey = key;
  }
  // #3318: a top-level summary alongside the condition row, for a caller
  // that wants the raw numbers (a dashboard meter, a settings panel showing
  // "X% used — Y GiB free of Z GiB") without re-deriving them from the
  // condition's own `detail` prose. Null exactly when `diskSpace.disk` is
  // (disabled, or the probe itself failed) — never a stand-in zero.
  //
  // `pauses` is how long the server itself stood still in the last minute
  // (#4035), or null when it has not been measured.
  return { checkedAt: new Date().toISOString(), conditions, disk: diskSpace.disk, pauses: serverPauses.read() };
}

/**
 * Replace probes for tests. Partial: unnamed probes keep their defaults.
 * @param {Partial<typeof _defaultProbes>} overrides - Probe functions to swap in.
 */
function _setProbes(overrides) {
  _probes = { ..._defaultProbes, ...overrides };
}

/**
 * Wait for the in-flight ttyd refresh, if any (test seam — production never
 * awaits a measurement on a request).
 * @returns {Promise<void>}
 */
function _settleTtyd() {
  return _ttyd.inFlight || Promise.resolve();
}

/**
 * Restore the default probes and drop the cached reading (test seam).
 */
function _reset() {
  _probes = { ..._defaultProbes };
  _ttyd = { reading: null, error: null, at: 0, inFlight: null };
  _lastFiredKey = null;
}

module.exports = {
  getHealth,
  warm,
  detectTtydLeak,
  detectStaleServer,
  detectFullDiskAccess,
  detectMedusaBridge,
  detectDiskSpace,
  _setProbes,
  _settleTtyd,
  _reset,
  STATE_FIRED,
  STATE_CLEAR,
  STATE_UNKNOWN,
  TTYD_REMEDIATION,
  FDA_HINT,
  TTYD_CACHE_TTL_MS,
  DISK_CRITICAL_THRESHOLD_PCT
};
