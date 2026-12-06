'use strict';

/**
 * Medusa upstream & local Hub drift (#2956): is the local `Jason-Vaughan/Medusa`
 * checkout behind its own `origin/main`, and does the running Hub's own
 * reported `gitSha` disagree with what is on disk right now?
 *
 * Two independent comparisons, both degrading gracefully rather than
 * refusing:
 * - **`updateAvailable`**: the local checkout (default: `MEDUSA_CHECKOUT_PATH`,
 *   or the sibling directory `Medusa-PM` next to wherever this repo is
 *   checked out) is behind the `Jason-Vaughan/Medusa` `origin/main` it has on
 *   disk. Never fetches on every call — the periodic check below does one
 *   bounded `git fetch` first; a caller wanting a fresh comparison without
 *   that cost reads whatever `origin/main` already points at.
 * - **`hubRestartNeeded`**: the running Hub's own `/health`/`/version`
 *   answer carries a `gitSha` that differs from the checkout's disk HEAD —
 *   the Hub is still running an older in-memory build than what a prior
 *   `git pull` already landed on disk, so a restart (not a fetch) is what's
 *   missing.
 *
 * Paired with `Jason-Vaughan/Medusa#70`: a Hub that predates it answers
 * `/health`/`/version` with no `gitSha`/`capabilities` at all, which this
 * module reads as "unknown", never as a drift finding.
 *
 * `onHubVersionUpdated`/`applyHubVersionUpdate` (`lib/medusa.js`) are the
 * push half: whichever frame handler learns of a Hub `hub.version_updated`
 * notification calls `applyHubVersionUpdate`, which this module subscribes
 * to and uses to invalidate its own cache and call back whoever registered
 * via {@link onDriftChange} here.
 *
 * @module lib/medusa-drift
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createLogger } = require('./logger');
const medusa = require('./medusa');

const log = createLogger('medusa-drift');

const DEFAULT_CHECKOUT_PATH = path.resolve(__dirname, '..', '..', 'Medusa-PM');
const GIT_TIMEOUT_MS = 8000;
const HUB_FETCH_TIMEOUT_MS = 5000;
const TTL_MS = 10 * 60 * 1000; // 10 min — a drift state changes only on a merge or a restart

const DEFAULT_CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 min — this is a drift CHECK, not a hot path
const HUB_RESTART_VERIFY_ATTEMPTS = 3; // #2956 R-Gate R2 — a restart command returning is not the Hub being back up
const HUB_RESTART_VERIFY_DELAY_MS = 1000;

let _cache = null; // { snapshot, fetchedAt }
let _inflight = null;
const _driftChangeListeners = new Set();
let _unsubscribeHubUpdate = null;
let _timer = null;
// #2956 R-Gate R3 — a restart this module itself knows it owes (just
// fast-forwarded, or a prior restart attempt failed/couldn't be verified),
// independent of whatever the plain local/hub gitSha comparison reads on
// its own: that comparison reads "no restart needed" both when the two
// truly match AND when either side's gitSha is simply unknown, which would
// otherwise let a pending restart silently drop off the next poll/click.
// Set only inside applyDriftAction; cleared only once getDrift's own fresh
// comparison proves the Hub reachable and reporting the checkout's own
// current gitSha.
let _restartPending = false;

/**
 * The local Medusa checkout's configured path.
 * @returns {string}
 */
function checkoutPath() {
  return process.env.MEDUSA_CHECKOUT_PATH || DEFAULT_CHECKOUT_PATH;
}

/**
 * Run one git command against the checkout. Never throws past its own
 * callers' own try/catch — every call site here wraps this.
 * @param {string[]} args - argv after `git`
 * @param {string} cwd - The checkout's directory
 * @returns {Promise<string>} stdout, untrimmed
 */
async function _git(args, cwd) {
  const { stdout } = await _internal.execFileAsync('git', args, { cwd, timeout: GIT_TIMEOUT_MS, encoding: 'utf8' });
  return stdout;
}

/**
 * Validate and normalize a raw `gitSha` value from the Hub's own `/health`/
 * `/version` answer (#3600): the only two things this module may ever treat
 * as "the Hub's current SHA" are a real hex string 7-40 characters long, or
 * nothing at all. Medusa's own fallback sentinel `"unknown"` (returned when
 * `git rev-parse HEAD` fails under macOS `launchd`'s stripped
 * `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, or on a pre-`Jason-Vaughan/Medusa#70`
 * Hub) is exactly as unusable as `null`/empty/garbage for a comparison, and
 * must never be compared `!==` against a real SHA as though it were one —
 * that read a legitimate, already-current Hub as perpetually drifted.
 *
 * Only an outer `trim()` is applied before the hex check; a value with
 * internal whitespace or other garbage is "non-hex", never coerced into a
 * valid SHA by stripping it out.
 * @param {*} raw - Whatever the Hub's JSON body carried at `gitSha`.
 * @returns {{gitSha: (string|null), rawGitSha: (string|null), reason: (string|null)}}
 *   `reason` is `null` only when `gitSha` is non-null; otherwise one of
 *   `'absent'` (not a string, or empty), `'hub-reports-unknown'` (the literal
 *   sentinel, case-insensitive), or `'non-hex'`.
 */
function _normalizeGitSha(raw) {
  if (typeof raw !== 'string') return { gitSha: null, rawGitSha: null, reason: 'absent' };
  const trimmed = raw.trim();
  if (!trimmed) return { gitSha: null, rawGitSha: raw, reason: 'absent' };
  if (trimmed.toLowerCase() === 'unknown') return { gitSha: null, rawGitSha: raw, reason: 'hub-reports-unknown' };
  if (/^[0-9a-f]{7,40}$/i.test(trimmed)) return { gitSha: trimmed.toLowerCase(), rawGitSha: raw, reason: null };
  return { gitSha: null, rawGitSha: raw, reason: 'non-hex' };
}

/**
 * Whether two already-normalized gitSha values name the same commit: exact
 * equality, or one is a valid `>= 7`-char hex prefix of the other (a short
 * SHA from one source compared against a full 40-char SHA from another).
 * Both arguments must independently already be 7-40 lowercase-or-mixed hex
 * — this is not a second normalization pass, so a raw, unvalidated value
 * (an `"unknown"` sentinel, `null`) always reads as a non-match here, never
 * as a wildcard. Used everywhere a gitSha comparison decides something
 * (clearing a pending restart, detecting drift, verifying a restart) so a
 * short-vs-full SHA pairing never reads as a false mismatch.
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
function _shaMatches(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const na = a.toLowerCase();
  const nb = b.toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(na) || !/^[0-9a-f]{7,40}$/.test(nb)) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

/**
 * The local checkout's own HEAD and how far behind `origin/main` it reads,
 * from whatever refs are already on disk (no fetch — see {@link refreshDrift}
 * for the one place that fetches first). `packageVersion` (#3600) is the
 * checkout's own `package.json#version`, read best-effort for
 * {@link applyDriftAction}'s unknown-gitSha restart-verification fallback —
 * `null` on any read/parse failure, never thrown.
 * @param {object} [opts]
 * @param {string} [opts.checkoutPath] - Override the configured path (tests)
 * @returns {Promise<{installed: boolean, path: string, gitSha: (string|null),
 *   commitsBehind: (number|null), updateAvailable: boolean,
 *   packageVersion: (string|null), error: (string|null)}>}
 */
async function localCheckoutStatus(opts = {}) {
  const dir = opts.checkoutPath || checkoutPath();
  if (!_internal.pathExists(dir)) {
    return {
      installed: false, path: dir, gitSha: null, commitsBehind: null,
      updateAvailable: false, packageVersion: null, error: null
    };
  }
  let gitSha;
  try {
    gitSha = (await _git(['rev-parse', 'HEAD'], dir)).trim();
  } catch (err) {
    log.warn('Could not read the local Medusa checkout\'s HEAD', { dir, error: err.message });
    return {
      installed: true, path: dir, gitSha: null, commitsBehind: null,
      updateAvailable: false, packageVersion: null, error: err.message
    };
  }
  let commitsBehind = null;
  try {
    const count = parseInt((await _git(['rev-list', '--count', 'HEAD..origin/main'], dir)).trim(), 10);
    if (Number.isFinite(count)) commitsBehind = count;
  } catch (err) {
    // No origin/main ref on disk yet, or not a git repo at all -- the
    // checkout's HEAD above is still honest; only the comparison is unknown.
    log.warn('Could not compare the local Medusa checkout against origin/main', { dir, error: err.message });
  }
  return {
    installed: true, path: dir, gitSha, commitsBehind,
    updateAvailable: typeof commitsBehind === 'number' && commitsBehind > 0,
    packageVersion: _internal.readLocalPackageVersion(dir),
    error: null
  };
}

/**
 * Fetch `origin main` into the local checkout, bounded and best-effort: a
 * network failure or missing remote leaves whatever refs already exist on
 * disk untouched, and is logged rather than thrown.
 * @param {string} dir - The checkout's directory
 * @returns {Promise<boolean>} Whether the fetch succeeded
 */
async function _fetchOrigin(dir) {
  try {
    await _internal.execFileAsync('git', ['fetch', '--quiet', 'origin', 'main'], { cwd: dir, timeout: GIT_TIMEOUT_MS, encoding: 'utf8' });
    return true;
  } catch (err) {
    log.warn('Could not fetch the local Medusa checkout\'s origin/main', { dir, error: err.message });
    return false;
  }
}

/**
 * The running Hub's own reported version, read from `GET /health` first and
 * `GET /version` if that answers nothing usable -- tolerating a Hub that
 * predates `Jason-Vaughan/Medusa#70` and exposes neither `gitSha` nor
 * `capabilities` at all.
 * @param {object} [opts]
 * @param {string} [opts.bridgeHttpUrl] - Override the Hub's base URL (tests)
 * @returns {Promise<{reachable: boolean, gitSha: (string|null),
 *   rawGitSha: (string|null), gitShaReason: (string|null),
 *   version: (string|null), capabilities: (string[]|null),
 *   uptime: (number|null), startedAt: (string|null), error: (string|null)}>}
 */
async function hubVersionStatus(opts = {}) {
  const base = opts.bridgeHttpUrl || medusa.getBridgeHttpUrl();
  const doFetch = _internal.fetchImpl;
  for (const pathName of ['/health', '/version']) {
    try {
      const res = await doFetch(`${base}${pathName}`, { signal: AbortSignal.timeout(HUB_FETCH_TIMEOUT_MS) });
      if (!res.ok) continue;
      const data = await res.json();
      if (!data || typeof data !== 'object') continue;
      const norm = _normalizeGitSha(data.gitSha);
      return {
        reachable: true,
        gitSha: norm.gitSha,
        rawGitSha: norm.rawGitSha,
        gitShaReason: norm.reason,
        version: typeof data.version === 'string' ? data.version : null,
        capabilities: Array.isArray(data.capabilities) ? data.capabilities : null,
        // #3600: both read, both validated, both optional — a Hub that
        // predates either is still otherwise fully usable here.
        uptime: typeof data.uptime === 'number' && Number.isFinite(data.uptime) ? data.uptime : null,
        startedAt: typeof data.startedAt === 'string' && data.startedAt ? data.startedAt : null,
        error: null
      };
    } catch (err) {
      log.warn('Could not read the Medusa Hub\'s version endpoint', { base, path: pathName, error: err.message });
    }
  }
  return {
    reachable: false, gitSha: null, rawGitSha: null, gitShaReason: 'absent',
    version: null, capabilities: null, uptime: null, startedAt: null,
    error: 'the Hub answered neither /health nor /version'
  };
}

/**
 * The full drift snapshot: the local checkout, the running Hub, and the two
 * derived findings — `updateAvailable` (the checkout itself is behind
 * upstream) and `hubRestartNeeded` (the Hub's in-memory build disagrees with
 * what's on disk). Cached for `TTL_MS`; pass `force` to bypass it. Never
 * throws — every sub-check above already degrades on its own.
 * @param {object} [opts]
 * @param {boolean} [opts.force] - Bypass the cache
 * @param {boolean} [opts.fetch] - Fetch `origin/main` first (the periodic check's own default; a request-driven read defaults to false, reading whatever refs are already there)
 * @param {string} [opts.checkoutPath] - Override the configured checkout path (tests)
 * @param {string} [opts.bridgeHttpUrl] - Override the Hub's base URL (tests)
 * @returns {Promise<{checkedAt: string, local: object, hub: object,
 *   updateAvailable: boolean, hubRestartNeeded: boolean}>}
 */
async function getDrift(opts = {}) {
  if (!opts.force && _cache && (Date.now() - _cache.fetchedAt) < TTL_MS) return _cache.snapshot;
  if (_inflight) return _inflight;
  const run = (async () => {
    const dir = opts.checkoutPath || checkoutPath();
    if (opts.fetch && _internal.pathExists(dir)) await _fetchOrigin(dir);
    const [local, hub] = await Promise.all([
      localCheckoutStatus({ checkoutPath: opts.checkoutPath }),
      hubVersionStatus({ bridgeHttpUrl: opts.bridgeHttpUrl })
    ]);
    // A positive, explicit match is the only thing allowed to clear a
    // pending restart (#2956 R-Gate R3) — "no mismatch detected" also covers
    // "can't tell" (either gitSha unknown/non-hex, normalized to null by
    // hubVersionStatus — #3600), which must not read as cleared. `_shaMatches`
    // requires both sides to already be valid 7-40 hex, so an unresolvable
    // comparison here is never a false positive match either.
    if (local.installed && hub.reachable && _shaMatches(hub.gitSha, local.gitSha)) {
      _restartPending = false;
    }
    // #3600: hubRestartNeeded is set ONLY by `_restartPending` (an action
    // this module itself knows it owes) or an explicit mismatch between two
    // VALID, normalized SHAs — never solely because the Hub's gitSha is
    // null/unknown. An indeterminate comparison is "can't tell", not "drift
    // detected"; `applyDriftAction`'s own `fastForwarded`/`!hub.reachable`
    // checks already cover the "something might need fixing" cases that
    // don't reduce to a real SHA disagreement.
    const hubRestartNeeded = _restartPending || Boolean(
      local.installed && hub.reachable && hub.gitSha && local.gitSha && !_shaMatches(hub.gitSha, local.gitSha)
    );
    const snapshot = {
      checkedAt: new Date().toISOString(),
      local, hub,
      updateAvailable: local.updateAvailable,
      hubRestartNeeded
    };
    _cache = { snapshot, fetchedAt: Date.now() };
    return snapshot;
  })().finally(() => { _inflight = null; });
  _inflight = run;
  return run;
}

/**
 * Mark a restart as owed (a restart command itself failed, or its result
 * could not be verified) — #2956 R-Gate R4: this must take effect in
 * whatever is cached and whatever is about to be returned RIGHT NOW, not
 * just for the next fresh computation. `_restartPending` alone only
 * changes what a FUTURE `getDrift` call computes; the snapshot that was
 * already built (and is sitting in `_cache`, and is about to be handed
 * back to this very caller) was computed before this function ever ran,
 * so without patching it directly, a non-forced `GET
 * /api/system/medusa-drift` — and this action's own response — would both
 * keep reading `hubRestartNeeded: false` from that stale snapshot for up
 * to `TTL_MS`, hiding the retry button right after the thing that makes it
 * necessary.
 * @param {object|null} snapshot - The most recent snapshot in hand, if any.
 * @returns {void}
 */
function _markRestartPending(snapshot) {
  _restartPending = true;
  if (snapshot) snapshot.hubRestartNeeded = true;
  if (_cache && _cache.snapshot) _cache.snapshot.hubRestartNeeded = true;
}

/**
 * The symmetric clear (#3600): a restart {@link applyDriftAction} just
 * confirmed via its unknown-gitSha fallback (version match plus a
 * `startedAt` advance or `uptime` reset) is a positive result `getDrift`'s
 * own plain gitSha comparison can never produce on its own, since that
 * comparison requires a VALID hub gitSha to clear anything (#3600's own
 * normalization rule). Without patching the snapshot/cache in hand the same
 * way {@link _markRestartPending} does, a caller reading the response (or
 * the next non-forced poll, for up to `TTL_MS`) would still see
 * `hubRestartNeeded: true` right after the thing that was supposed to clear
 * it, re-arming a retry nothing is actually owed.
 * @param {object|null} snapshot - The verified snapshot in hand, if any.
 * @returns {void}
 */
function _clearRestartPending(snapshot) {
  _restartPending = false;
  if (snapshot) snapshot.hubRestartNeeded = false;
  if (_cache && _cache.snapshot) _cache.snapshot.hubRestartNeeded = false;
}

/**
 * Notify every {@link onDriftChange} subscriber of a fresh snapshot. Pulled
 * out of {@link refreshDrift} so {@link applyDriftAction}'s own
 * restart-verification poll (below — it computes its own fresh snapshots
 * directly, to avoid an unnecessary extra `git fetch` per attempt) can fan
 * out its final snapshot the same way.
 * @param {object} snapshot
 * @returns {void}
 */
function _notifyDriftChange(snapshot) {
  for (const fn of _driftChangeListeners) {
    try {
      fn(snapshot);
    } catch (err) { // prawduct:allow prawduct/broad-except -- one bad subscriber must not break the others or the refresh itself
      log.warn('A drift-change subscriber threw', { error: err && err.message });
    }
  }
}

/**
 * Force a fresh check, fetching `origin/main` first — what the periodic
 * background check and the push-triggered refresh below both call.
 * @returns {Promise<object>} The fresh snapshot, see {@link getDrift}
 */
async function refreshDrift() {
  const snapshot = await getDrift({ force: true, fetch: true });
  _notifyDriftChange(snapshot);
  return snapshot;
}

/**
 * Subscribe to a fresh drift snapshot every time one is computed via
 * {@link refreshDrift} (the periodic check, and the push listener below).
 * @param {function(object): void} fn
 * @returns {function(): void} Unsubscribe
 */
function onDriftChange(fn) {
  if (typeof fn !== 'function') return () => {};
  _driftChangeListeners.add(fn);
  return () => _driftChangeListeners.delete(fn);
}

/**
 * The command that restarts `com.medusa.hub`, platform-specific:
 * `launchctl kickstart -k gui/<uid>/com.medusa.hub` on darwin (the `-k`
 * kills the running job first, a true restart rather than a no-op on an
 * already-running one), `systemctl --user restart medusa-hub.service`
 * elsewhere. Pulled out as its own function, injectable via `_internal`
 * (`restartHubCommand`), so a test can assert the exact argv for a given
 * platform without actually running it.
 * @param {{platform?: string, uid?: number}} [opts] - Overrides for tests;
 *   production always reads `process.platform`/`process.getuid()`.
 * @returns {{cmd: string, args: string[]}}
 */
function restartHubCommand(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'darwin') {
    const uid = typeof opts.uid === 'number' ? opts.uid : process.getuid();
    return { cmd: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/com.medusa.hub`] };
  }
  return { cmd: 'systemctl', args: ['--user', 'restart', 'medusa-hub.service'] };
}

const DIRTY_SUMMARY_LIMIT = 5;
const RUNTIME_STATE_PREFIX = '.tangleclaw/';

/**
 * The tracked changes that block a fast-forward, from `git status
 * --porcelain=v1 -z --untracked-files=no` output (#3048). Untracked files are
 * never listed, and `.tangleclaw/` runtime metadata is dropped: neither is
 * something this action would overwrite silently, because `git merge
 * --ff-only` itself refuses to clobber a local file the incoming commits
 * touch. A rename/copy entry is followed by its original path as a separate
 * NUL-delimited field, which is skipped rather than read as an entry.
 * @param {string} out - The command's raw stdout
 * @returns {string[]} The blocking paths, in git's order
 */
function _blockingChanges(out) {
  const fields = out.split('\0');
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    if (/[RC]/.test(xy)) i++; // the next field is the original path
    if (!file.startsWith(RUNTIME_STATE_PREFIX)) paths.push(file);
  }
  return paths;
}

/**
 * The checkout's current branch, best-effort, for a refusal's diagnostics
 * (#3048): `null` when it cannot be read, `'(detached HEAD)'` when HEAD names
 * no branch (`rev-parse --abbrev-ref` then prints `HEAD` itself).
 * @param {string} dir - The checkout's directory
 * @returns {Promise<string|null>}
 */
async function _currentBranch(dir) {
  let name;
  try {
    name = (await _git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim();
  } catch (err) {
    log.warn('Could not read the local Medusa checkout\'s branch', { dir, error: err.message });
    return null;
  }
  if (!name) return null;
  return name === 'HEAD' ? '(detached HEAD)' : name;
}

/**
 * ` (branch <name>)` for a refusal message, or nothing when the branch is unknown.
 * @param {string|null} branch
 * @returns {string}
 */
function _onBranch(branch) {
  return branch ? ` (branch ${branch})` : '';
}

/**
 * The paths git named in an "untracked working tree files would be
 * overwritten by merge" refusal, or `null` when the failure is anything
 * else (#3600) — modeled directly on `lib/update-applier.js`'s own
 * `_diagnoseCollision`, which does the same thing for the sibling
 * `"...overwritten by checkout:"` refusal `git checkout` produces; only the
 * marker text and the command differ. Reads both `err.stderr` and
 * `err.message`, since the real marker can land in either depending on how
 * the failure was raised. Every OTHER merge failure (diverged history, a
 * missing ref, network) leaves this returning `null`, and the caller keeps
 * reporting it as the existing generic `not-fast-forwardable` refusal.
 * @param {Error} err - The failed `git merge --ff-only`'s error.
 * @returns {string[]|null}
 */
function _diagnoseUntrackedCollision(err) {
  const text = `${err && err.stderr ? String(err.stderr) : ''}\n${err && err.message ? err.message : ''}`;
  if (!/untracked working tree files would be overwritten by merge:/.test(text)) return null;
  const paths = new Set();
  let inList = false;
  for (const line of text.split('\n')) {
    if (/untracked working tree files would be overwritten by merge:/.test(line)) { inList = true; continue; }
    if (inList && line.startsWith('\t')) paths.add(line.slice(1).trim());
    else inList = false;
  }
  return paths.size ? [...paths] : null;
}

/**
 * The `WorkingDirectory` the `com.medusa.hub` LaunchAgent declares (#3048),
 * read by converting the plist to JSON with `plutil`, so an XML or a binary
 * plist both work. `plutil -extract` is not used: it answers "No value at
 * that key path" both for a dictionary without the key and for a file whose
 * root is not a dictionary at all (a corrupt plist can parse as a bare
 * string), and only the first means launchd's default directory applies.
 * @param {string} plistPath
 * @returns {Promise<{present: boolean, workingDirectory: (string|null), error: (string|null)}>}
 *   `present: false` when there is no plist at all; `workingDirectory: null`
 *   with no error when the plist declares none; `error` when the plist exists
 *   but could not be read as a launchd job dictionary.
 */
async function _launchAgentWorkingDirectory(plistPath) {
  if (!_internal.fileExists(plistPath)) return { present: false, workingDirectory: null, error: null };
  let job;
  try {
    const out = await _internal.execFileAsync('plutil', ['-convert', 'json', '-o', '-', plistPath],
      { timeout: GIT_TIMEOUT_MS, encoding: 'utf8' });
    job = JSON.parse(out.stdout);
  } catch (err) {
    return { present: true, workingDirectory: null, error: (err.message || 'plutil failed').trim() };
  }
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    return { present: true, workingDirectory: null, error: 'its root is not a dictionary' };
  }
  if (job.WorkingDirectory === undefined) return { present: true, workingDirectory: null, error: null };
  if (typeof job.WorkingDirectory !== 'string' || !job.WorkingDirectory) {
    return { present: true, workingDirectory: null, error: 'its WorkingDirectory is not a path' };
  }
  return { present: true, workingDirectory: job.WorkingDirectory, error: null };
}

/**
 * Why a `launchctl kickstart -k` must not run (#3048), or `null` when it may.
 * `-k` kills the running Hub before launchd respawns it, so if the
 * LaunchAgent names a `WorkingDirectory` that no longer exists (a renamed
 * checkout), the respawn fails and the click leaves no Hub at all. A plist
 * that exists but cannot be read is refused too: whether the respawn would
 * work is then unknown, and the kill cannot be undone. Any other restart
 * command (`systemctl`, a test stub) is not checked.
 * @param {{cmd: string, args: string[]}} command - What {@link restartHubCommand} returned
 * @returns {Promise<string|null>}
 */
async function _restartRefusal(command) {
  if (command.cmd !== 'launchctl' || !command.args.includes('-k')) return null;
  const plistPath = _internal.hubPlistPath();
  const agent = await _launchAgentWorkingDirectory(plistPath);
  if (agent.error) {
    return `could not read ${plistPath} (${agent.error}), so a restart could not be shown to respawn the Hub; `
      + 'the running Hub was left alone.';
  }
  if (agent.workingDirectory && !_internal.pathExists(agent.workingDirectory)) {
    return `${plistPath} sets WorkingDirectory to ${agent.workingDirectory}, which does not exist, so launchd could `
      + 'not respawn the Hub after `kickstart -k` killed it; the running Hub was left alone. Point the plist at the '
      + 'current checkout and reload it, then retry.';
  }
  return null;
}

/**
 * The primary restart-verification path: the Hub is reachable and its own
 * (already-normalized) gitSha matches the checkout's, exactly or by a
 * valid `>= 7`-char prefix. Retained as primary over the fallback below —
 * a real, positive SHA match is always tried and trusted first (#3600).
 * @param {object} snapshot - A `getDrift` snapshot.
 * @returns {boolean}
 */
function _verifiedBySha(snapshot) {
  return Boolean(
    snapshot.hub.reachable && snapshot.hub.gitSha && snapshot.local.gitSha
    && _shaMatches(snapshot.hub.gitSha, snapshot.local.gitSha)
  );
}

/**
 * The fallback restart-verification path (#3600), for the one case the SHA
 * comparison can never resolve: the Hub's gitSha normalized to `null`
 * (`"unknown"`, absent, or malformed — the stripped-`launchd`-`PATH` case
 * `Jason-Vaughan/Medusa#91` fixes). Never consulted when the Hub DOES
 * report a valid gitSha — a real, positive mismatch there is an actual
 * disagreement this path must never paper over, whatever the uptime/version
 * reads.
 *
 * Requires, together: the Hub reachable; a usable PRE-restart baseline
 * (`before.hub.reachable`) to compare a transition against — with no such
 * baseline there is nothing a transition can be measured relative to, so
 * this reads unconfirmed rather than guessing; the Hub's own reported
 * `version` exactly equal to the checkout's `package.json` version (both
 * present); and either `startedAt` strictly advancing or `uptime` reading
 * LOWER than the pre-restart snapshot's own value (a genuine process
 * restart resets `process.uptime()` near zero; a merely slow-to-answer
 * still-old process does not).
 * @param {object} before - The snapshot taken before this action began.
 * @param {object} snapshot - A `getDrift` snapshot taken after the restart command.
 * @returns {boolean}
 */
function _verifiedByFallback(before, snapshot) {
  if (snapshot.hub.gitSha) return false; // a valid-but-mismatched SHA is a real disagreement, never rescued here
  if (!snapshot.hub.reachable) return false;
  if (!before || !before.hub || !before.hub.reachable) return false; // no pre-action signal to compare against
  const localVersion = snapshot.local.packageVersion;
  const hubVersion = snapshot.hub.version;
  if (!localVersion || !hubVersion || localVersion !== hubVersion) return false;
  const startedAtAdvanced = typeof before.hub.startedAt === 'string' && typeof snapshot.hub.startedAt === 'string'
    && snapshot.hub.startedAt !== before.hub.startedAt
    && Date.parse(snapshot.hub.startedAt) > Date.parse(before.hub.startedAt);
  const uptimeReset = typeof before.hub.uptime === 'number' && typeof snapshot.hub.uptime === 'number'
    && snapshot.hub.uptime < before.hub.uptime;
  return startedAtAdvanced || uptimeReset;
}

/**
 * Fast-forward the local checkout onto `origin/main` when behind, restart
 * `com.medusa.hub` when it needs one (or was just fast-forwarded onto a new
 * HEAD the Hub hasn't picked up), then refresh the snapshot — the
 * "one-click Operator action" #2956's own proposal asked for, minus the
 * dirty-tree auto-discard `lib/update-applier.js` offers for TangleClaw's
 * own self-update: a dirty Medusa checkout is refused outright, never
 * discarded, since nothing here has proven any of its local changes are
 * this module's own the way that applier proves TangleClaw's.
 *
 * Nothing here is attempted unless there is something to do: a checkout
 * that is current and a Hub that already matches it is a no-op success,
 * not an error.
 *
 * A restart that was COMMANDED is not the same claim as a Hub that is now
 * actually up and in sync (#2956 R-Gate R2) — `launchctl kickstart -k`/
 * `systemctl restart` can return before the job has finished coming back
 * up, and either one STARTS a job that was not running at all, so a Hub
 * that was unreachable before this action is exactly the case a restart
 * must still be attempted for, not skipped. Once a restart is attempted,
 * this polls {@link getDrift} up to `HUB_RESTART_VERIFY_ATTEMPTS` times
 * (short delay between) until the Hub reports reachable with a `gitSha`
 * matching the checkout's own disk HEAD, and reports failure rather than a
 * false `ok: true` if it never does.
 * @param {object} [opts]
 * @param {string} [opts.checkoutPath] - Override the configured path (tests)
 * @param {string} [opts.bridgeHttpUrl] - Override the Hub's base URL (tests)
 * @returns {Promise<{ok: boolean, code?: string, error?: string,
 *   fastForwarded: boolean, restarted: boolean, snapshot?: object}>}
 */
async function applyDriftAction(opts = {}) {
  const dir = opts.checkoutPath || checkoutPath();
  const before = await getDrift({ force: true, fetch: true, checkoutPath: opts.checkoutPath, bridgeHttpUrl: opts.bridgeHttpUrl });
  let fastForwarded = false;

  // `updateAvailable` is only ever true for an installed checkout (see
  // `localCheckoutStatus`), so nothing here needs to re-check that.
  if (before.local.updateAvailable) {
    let status;
    try {
      status = await _git(['status', '--porcelain=v1', '-z', '--untracked-files=no'], dir);
    } catch (err) {
      return { ok: false, code: 'git-error', error: err.message, fastForwarded: false, restarted: false };
    }
    const blocking = _blockingChanges(status);
    if (blocking.length > 0) {
      const branch = await _currentBranch(dir);
      const shown = blocking.slice(0, DIRTY_SUMMARY_LIMIT).join(', ');
      const more = blocking.length > DIRTY_SUMMARY_LIMIT ? ` and ${blocking.length - DIRTY_SUMMARY_LIMIT} more` : '';
      return {
        ok: false, code: 'dirty-tree', fastForwarded: false, restarted: false,
        error: `the local Medusa checkout${_onBranch(branch)} has uncommitted changes to ${shown}${more}; `
          + 'nothing was touched. Commit or stash them, then retry.'
      };
    }
    try {
      await _git(['merge', '--ff-only', 'origin/main'], dir);
      fastForwarded = true;
    } catch (err) {
      const branch = await _currentBranch(dir);
      // #3600: a real collision (newly-tracked upstream files colliding
      // with the checkout's own untracked ones, as happened on the Medusa
      // v1.0.0-rc2 -> v1.4.0 jump) is named explicitly, rather than left to
      // read like diverged git history under the generic message below.
      const collision = _diagnoseUntrackedCollision(err);
      if (collision) {
        const shown = collision.slice(0, DIRTY_SUMMARY_LIMIT).join(', ');
        const more = collision.length > DIRTY_SUMMARY_LIMIT ? ` and ${collision.length - DIRTY_SUMMARY_LIMIT} more` : '';
        return {
          ok: false, code: 'untracked-collision', fastForwarded: false, restarted: false,
          error: `the local Medusa checkout${_onBranch(branch)} has untracked files that collide with upstream: `
            + `${shown}${more}; nothing was touched. Move or remove them, then retry.`
        };
      }
      return {
        ok: false, code: 'not-fast-forwardable', fastForwarded: false, restarted: false,
        error: `the local Medusa checkout${_onBranch(branch)} could not be fast-forwarded onto origin/main: ${err.message}`
      };
    }
  }

  let restarted = false;
  // Attempt a restart whenever there is a reason to, regardless of whether
  // the Hub was reachable BEFORE this action: gating on prior reachability
  // (the earlier bug) silently left a Hub that was simply down still down
  // after a fast-forward that moved the checkout onto a HEAD it never
  // picked up. `!before.hub.reachable` on its own (#2956 R-Gate R3) covers
  // a Hub that is down for a reason unrelated to this checkout at all —
  // the one-click action's own confirm text promises "fast-forward AND/OR
  // restart", so a down Hub is always something this click tries to fix.
  if (before.hubRestartNeeded || fastForwarded || !before.hub.reachable) {
    const command = _internal.restartHubCommand();
    const { cmd, args } = command;
    const refusal = await _restartRefusal(command);
    if (refusal) {
      // Same bookkeeping as a restart that failed: the restart is still owed.
      _markRestartPending(before);
      _notifyDriftChange(before);
      return { ok: false, code: 'restart-failed', error: refusal, fastForwarded, restarted: false, snapshot: before };
    }
    try {
      await _internal.execFileAsync(cmd, args, { timeout: GIT_TIMEOUT_MS, encoding: 'utf8' });
      restarted = true;
    } catch (err) {
      // `before` is still exactly what's cached (nothing has recomputed the
      // drift since it was read above) -- patch it and the cache in place
      // rather than letting a stale hubRestartNeeded: false sit there.
      _markRestartPending(before);
      _notifyDriftChange(before);
      return { ok: false, code: 'restart-failed', error: err.message, fastForwarded, restarted: false, snapshot: before };
    }
  }

  if (!restarted) {
    const snapshot = await refreshDrift();
    return { ok: true, fastForwarded, restarted, snapshot };
  }

  // A restart command returning is not the Hub being verifiably back in
  // sync (#2956 R-Gate R2) — and `hubRestartNeeded`'s plain comparison
  // reads false whenever either side's gitSha is unknown (R-Gate R3), which
  // is "can't tell", not "confirmed current". Verification requires an
  // explicit, positive match (by SHA, primarily — or, when the Hub's own
  // gitSha is unconfirmable, by the version+uptime/startedAt fallback,
  // #3600), not the absence of a detected mismatch. `before` (captured at
  // the very top of this function, prior to any fast-forward or restart)
  // is the fallback's only source of a pre-action baseline to compare a
  // transition against — retry conservatively, same attempts/delay as the
  // primary path, no new aggressiveness.
  let snapshot;
  for (let attempt = 1; attempt <= HUB_RESTART_VERIFY_ATTEMPTS; attempt++) {
    snapshot = await getDrift({ force: true, fetch: false, checkoutPath: opts.checkoutPath, bridgeHttpUrl: opts.bridgeHttpUrl });
    if (_verifiedBySha(snapshot) || _verifiedByFallback(before, snapshot)) break;
    if (attempt < HUB_RESTART_VERIFY_ATTEMPTS) await _internal.sleep(HUB_RESTART_VERIFY_DELAY_MS);
  }

  const verified = _verifiedBySha(snapshot) || _verifiedByFallback(before, snapshot);
  if (verified) {
    // #3600: `getDrift`'s own comparison only ever clears `_restartPending`
    // via a valid SHA match (the primary path above already produces
    // that); the fallback path proved success a way `getDrift` itself
    // cannot see, so it is cleared explicitly here, in whatever snapshot
    // and cache are in hand, before this is reported to anyone.
    _clearRestartPending(snapshot);
  } else {
    // Owed again next time, independent of whatever this exact checkout/Hub
    // comparison reads on its own next poll (e.g. a pre-#70 Hub whose
    // gitSha is always null, which this comparison can never resolve) --
    // and patched into THIS already-built snapshot/cache immediately
    // (#2956 R-Gate R4), since `snapshot` here already reads
    // hubRestartNeeded: false from the loop's own last comparison.
    _markRestartPending(snapshot);
  }
  _notifyDriftChange(snapshot);

  if (!verified) {
    let error;
    if (!snapshot.hub.reachable) {
      error = 'com.medusa.hub restart command completed, but the Hub is not answering /health or /version';
    } else if (!snapshot.local.gitSha) {
      error = 'com.medusa.hub restarted, but this checkout\'s own HEAD could not be read to confirm it';
    } else if (!snapshot.hub.gitSha) {
      // #3600: a confirmed "unknown"/non-hex gitSha gets its own targeted
      // diagnostic, distinct from the genuinely-no-gitSha-at-all (pre-#70)
      // case right below -- the fallback above was tried and did not
      // confirm (unreachable before-baseline, version mismatch, or no
      // startedAt/uptime transition).
      error = snapshot.hub.gitShaReason === 'hub-reports-unknown'
        ? 'com.medusa.hub restarted and reports gitSha: "unknown" (a stripped launchd PATH, or a Hub '
          + 'predating Jason-Vaughan/Medusa#70/#91 -- upgrade Medusa to v1.4.1+), and the restart could '
          + 'not be confirmed by version/uptime either'
        : 'com.medusa.hub restarted and is reachable, but it does not report its own gitSha (it may predate Jason-Vaughan/Medusa#70), so the restart cannot be confirmed';
    } else {
      error = 'com.medusa.hub restarted but still reports a gitSha that does not match the checkout';
    }
    return { ok: false, code: 'restart-unverified', fastForwarded, restarted, snapshot, error };
  }
  return { ok: true, fastForwarded, restarted, snapshot };
}

const DEFAULT_INITIAL_DELAY_MS = 60 * 1000; // 1 min — same floor lib/update-checker.js uses

/**
 * Wire this module to `lib/medusa.js`'s `hub.version_updated` fan-out
 * (idempotent — a second call replaces the first subscription rather than
 * stacking another one) and start the periodic background check. A push
 * notification invalidates the cache and triggers the same refresh the
 * periodic check runs, so a dashboard registered via {@link onDriftChange}
 * learns of a Hub restart without waiting for the next poll.
 *
 * The first check runs after `initialDelayMs`, not after a full
 * `intervalMs` — R-Gate review on #2956 caught the gap this closes: at the
 * default 30-minute cadence, an operator who just restarted the server
 * would otherwise see no drift reading at all for half an hour. Mirrors
 * `lib/update-checker.js#startChecker`'s own "first check after delay, then
 * periodic checks" shape exactly, for the same reason.
 * @param {object} [opts]
 * @param {number} [opts.intervalMs] - Periodic check cadence (default {@link DEFAULT_CHECK_INTERVAL_MS})
 * @param {number} [opts.initialDelayMs] - Delay before the first check (default {@link DEFAULT_INITIAL_DELAY_MS})
 * @returns {void}
 */
function start(opts = {}) {
  if (_unsubscribeHubUpdate) _unsubscribeHubUpdate();
  _unsubscribeHubUpdate = medusa.onHubVersionUpdated(() => {
    refreshDrift().catch((err) => log.warn('Drift refresh after hub.version_updated failed', { error: err && err.message }));
  });
  if (_timer) { clearTimeout(_timer); clearInterval(_timer); }
  const intervalMs = opts.intervalMs || DEFAULT_CHECK_INTERVAL_MS;
  const initialDelayMs = typeof opts.initialDelayMs === 'number' ? opts.initialDelayMs : DEFAULT_INITIAL_DELAY_MS;
  const tick = () => refreshDrift().catch((err) => log.warn('Periodic Medusa drift check failed', { error: err && err.message }));
  _timer = setTimeout(() => {
    tick();
    _timer = setInterval(tick, intervalMs);
    if (_timer.unref) _timer.unref();
  }, initialDelayMs);
  if (_timer.unref) _timer.unref(); // never hold the event loop open
}

/**
 * Undo {@link start} and drop every cached/registered state (tests).
 * @returns {void}
 */
function stop() {
  if (_unsubscribeHubUpdate) _unsubscribeHubUpdate();
  _unsubscribeHubUpdate = null;
  if (_timer) { clearTimeout(_timer); clearInterval(_timer); }
  _timer = null;
  _driftChangeListeners.clear();
  _cache = null;
  _restartPending = false;
  _inflight = null;
}

// Overridable for tests — zero live network/process calls without an explicit override.
const _internal = {
  execFileAsync: promisify(execFile),
  fetchImpl: fetch,
  pathExists: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
  fileExists: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  hubPlistPath: () => path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.medusa.hub.plist'),
  restartHubCommand,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // #3600: the checkout's own package.json#version, for applyDriftAction's
  // unknown-gitSha restart-verification fallback. Never throws -- a
  // missing/unreadable/malformed file, or a non-string version field, is
  // indistinguishable from "unknown" to that fallback.
  readLocalPackageVersion: (dir) => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      return typeof data.version === 'string' && data.version ? data.version : null;
    } catch {
      return null;
    }
  }
};

module.exports = {
  checkoutPath, localCheckoutStatus, hubVersionStatus, getDrift, refreshDrift,
  onDriftChange, start, stop, applyDriftAction, restartHubCommand,
  DEFAULT_CHECKOUT_PATH, DEFAULT_CHECK_INTERVAL_MS, DEFAULT_INITIAL_DELAY_MS, TTL_MS,
  HUB_RESTART_VERIFY_ATTEMPTS, HUB_RESTART_VERIFY_DELAY_MS, _internal
};
