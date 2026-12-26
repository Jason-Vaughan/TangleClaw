'use strict';

/**
 * Server runtime-vs-disk diff detection (#199).
 *
 * Node caches required modules at process start. When the operator
 * pulls or merges new code while the TC server is running, the on-disk
 * code advances but the running process keeps using the in-memory copy
 * until restart. The browser, by contrast, fetches fresh static assets
 * each page load — so the front-end shows the latest UI while the
 * server still runs old behaviour. This produces silent-mismatch bugs
 * (e.g. the #199-surfacing case: Feature Index toggle clicked in a
 * post-#208 UI, sent to a pre-#208 backend that doesn't recognize
 * `featureIndexEnabled` and silently drops it on save).
 *
 * This module captures the git HEAD SHA at server boot and exposes a
 * snapshot comparison API that the front-end can poll to surface a
 * "server is stale, restart to load N new commit(s)" banner.
 *
 * **No-git fallback.** When TC is run outside a git checkout (tarball
 * install, packaged distribution, CI), `git rev-parse HEAD` fails and
 * `startupSha` / `currentDiskSha` both stay `null`. `isStale` reduces
 * to `false` in that case so the banner never fires — the
 * detection is opt-in via the presence of a git working tree.
 *
 * **Three-state staleness (#1118).** A git probe that *fails* (timeout,
 * transient exec error) is not the same as the designed no-git fallback,
 * and rendering it as `isStale: false` reports unknown as a fact — the
 * failure mode that left this install undetectable while the disk was
 * three commits ahead. `isStale` is therefore `true | false | null`:
 * `null` means "cannot determine", with `staleUnknownReason` saying why.
 * A boot-time probe failure no longer latches for the process lifetime:
 * the first later probe that succeeds is adopted as a *late baseline*
 * (`shaBaselineSource: 'late'`) — commits merged before that moment are
 * undetectable, but everything after it is watched again.
 *
 * **Never on the event loop (#3995).** Both routes that report this state are
 * polled by every open dashboard, and a `git` that hangs would stop every
 * other request and all terminal traffic with them. So {@link getServerInfo}
 * runs no program: a caller first awaits {@link readDiskCommit}, which asks
 * `git` without blocking, and passes on what it said. Only
 * {@link captureStartup} waits for `git`, once, before the server listens.
 *
 * **Dirty tree.** Uncommitted local changes don't bump HEAD so they
 * don't surface here: this module detects merged-since-startup commits
 * only. What the checkout itself is on — branch, unpushed commits,
 * uncommitted and untracked files — is `lib/checkout-state.js`, carried
 * beside this payload as `liveCheckout` (#993).
 *
 * **Checkout resolution and worktree coupling (#1672).** This module's own
 * checkout root (`getRepoRoot()`, and therefore every git/disk read above)
 * is ALWAYS wherever this module's own files actually sit
 * (`path.resolve(__dirname, '..')`, the actual running code's checkout) —
 * never a `TANGLECLAW_SERVER_ROOT` override, even a validated one (Round 2,
 * #1672). Substituting the override here would let `/api/server-info`
 * report a DIFFERENT checkout's freshness than the one whose code this
 * process actually loaded: strictly worse than the coupling problem the
 * override exists to describe, since it would silently claim "in sync"
 * while serving stale code from wherever the process really started.
 * `TANGLECLAW_SERVER_ROOT` is surfaced instead as a separate, purely
 * informational declaration in `getServerInfo()`'s `checkoutCoupling` field
 * (`declaredRoot`, `matchesRunningProcess`, and `invalidServerRootOverride`
 * when the override was set but failed validation) — an operator compares
 * it against the real running root to tell whether the server has actually
 * been repointed to a dedicated install, or only declares one it isn't yet
 * running from. `checkoutCoupling` also reports whether the REAL running
 * root is itself a linked worktree, or is a primary with one or more
 * Builder/agent worktrees linked off it right now — see
 * `lib/checkout-layout.js#describeServerRootCoupling` and
 * `#resolveServerCheckoutRoot`/`#validateServerCheckoutRoot`.
 *
 * @module lib/server-info
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createLogger } = require('./logger');
const checkoutLayout = require('./checkout-layout');
const gitProbe = require('./git-probe');

// The checkout this process's own code actually loaded from — the only
// correct basis for staleness/identity detection (#1672 Round 2; see the
// module docstring's "Checkout resolution and worktree coupling" section
// for why a TANGLECLAW_SERVER_ROOT override must never replace this).
const _repoRoot = path.resolve(__dirname, '..');

// What TANGLECLAW_SERVER_ROOT declares (if anything), resolved and validated
// against `_repoRoot` as the fallback — purely informational (see
// `_checkoutCoupling` below), never substituted into `_repoRoot` itself.
const _declaredServerRoot = checkoutLayout.resolveServerCheckoutRoot(_repoRoot);
const _log = createLogger('server-info');

// Captured by `captureStartup()` once at server boot. Tests use
// `_resetForTest()` to clear state between cases.
let _startupSha = null;
let _startupShaError = null; // null | 'no-git' | 'failed' — why _startupSha is null
let _shaBaselineSource = null; // 'startup' | 'late' | null — how the SHA baseline was obtained
let _startupTs = null;
let _startupVersion = null;
let _restartMechanism = undefined; // undefined = not yet detected; null = no mechanism available
let _systemdProbeAt = 0; // when the systemd unit was last queried (ms since epoch); see detectRestartMechanism()
let _systemdProbeInFlight = null; // the pending query, shared by concurrent callers
let _systemdLastReason = null; // last reason logged for a disqualified unit, so a repeat is not re-logged
let _systemdGeneration = 0; // bumped by a state reset; a query from an older generation is discarded
let _bindConfig = null; // the config the socket was bound from; see setBindConfig()
let _ttydNotice = null; // set once at boot; see setTtydNotice()
let _caddyDriftNotice = null; // set once at boot in caddy mode; see setCaddyDriftNotice()
// What the operator last acknowledged via the banner's "Acknowledge Intentional
// Drift" action (#1415) — the raw findings array, compared against the LIVE
// notice's findings on every read via `caddyDrift.shouldShowDrift`, never
// persisted. Module-level and reset at boot like `_caddyDriftNotice` itself on
// purpose: the notice it gates is also re-measured fresh every boot, never
// read from disk, so "re-confirm after a restart" is consistent with how the
// whole feature already behaves rather than a new inconsistency.
let _caddyDriftAcknowledgedFindings = null;
let _launchIdentityNotice = null; // set once at boot; null means the read has not been made; see setLaunchIdentityNotice()

const GIT_TIMEOUT_MS = 5000;

// macOS launchd plist installed by `deploy/install.sh`. When present,
// the host is macOS, AND launchd is the one running this process for that
// job (#1555 — a plist on disk is not proof this process was started by
// it; see `_isLaunchdOwned`), restartMechanism is 'launchctl' and the
// frontend "Restart TangleClaw" button is enabled (#235). Linux uses a
// systemd user unit instead (below).
const MACOS_PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.tangleclaw.server.plist');

// Linux systemd USER unit — the equivalent of the per-user launchd job.
// Only a user unit qualifies: the server runs unprivileged, so a system-wide
// unit is one it cannot restart without root or a polkit grant. No installer
// writes it yet (#1424); an operator who installs it by hand gets the button
// once systemd confirms it is safe (see probeSystemdUserUnit).
const SYSTEMD_USER_UNIT = 'tangleclaw.service';
const SYSTEMCTL_TIMEOUT_MS = 3000;
// How long a "no" from systemd stands before it is asked again. A "no" is
// often fixed by the operator (daemon-reload, a corrected unit) without
// restarting the server, so it must not be final.
const SYSTEMD_REPROBE_MS = 30000;

/**
 * Classify why a git probe threw. `'no-git'` is the designed fallback —
 * the binary is missing (ENOENT) or the directory is not a repository —
 * where SHA detection legitimately opts out. Everything else (timeout,
 * transient exec failure) is `'failed'`: git was expected to work and
 * did not, so the caller must treat the state as unknown, not absent.
 *
 * @param {Error & {code?: string, stderr?: string|Buffer}} err
 * @returns {'no-git'|'failed'}
 */
function _classifyGitError(err) {
  if (err && err.code === 'ENOENT') return 'no-git';
  const text = `${(err && err.message) || ''} ${(err && err.stderr) || ''}`;
  if (/not a git repo/i.test(text)) return 'no-git';
  return 'failed';
}

/**
 * What one `git rev-parse HEAD` said. A miss carries its reason — `'no-git'`
 * (designed fallback) vs `'failed'` (a probe that should have worked) —
 * because the two demand different downstream honesty: no-git disables
 * detection by design, a failure makes staleness *unknown* (#1118).
 *
 * @param {Error|null} err - Why the command failed, or null when it did not.
 * @param {string} [stdout] - What it printed.
 * @returns {{sha: string|null, error: 'no-git'|'failed'|null, detail: string|null}}
 */
function _shaReading(err, stdout) {
  if (err) return { sha: null, error: _classifyGitError(err), detail: String(err.message || err) };
  const sha = String(stdout || '').trim();
  if (sha.length > 0) return { sha, error: null, detail: null };
  return { sha: null, error: 'failed', detail: 'empty rev-parse output' };
}

/**
 * Run `git rev-parse HEAD` in the TC repo root and wait for it. Never throws.
 *
 * Nothing else in the process runs while this waits, so it is for
 * {@link captureStartup} alone, before the server listens. Everything later
 * goes through {@link readDiskCommit}.
 *
 * @returns {{sha: string|null, error: 'no-git'|'failed'|null, detail: string|null}}
 */
function _probeSha() {
  try {
    return _shaReading(null, _internal.execSync('git rev-parse HEAD', {
      cwd: _internal.repoRoot,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe']
    }));
  } catch (err) {
    return _shaReading(err);
  }
}

/**
 * Run one git command in the TC repo root without holding the event loop.
 * Never rejects.
 *
 * @param {string[]} args
 * @returns {Promise<{ok: boolean, stdout: string, err: Error|null}>}
 */
function _git(args) {
  return gitProbe.runGit(_internal.execFile, _internal.repoRoot, args, { timeoutMs: GIT_TIMEOUT_MS });
}

/**
 * Ask `git` which commit the checkout is on now, and how many commits that is
 * past the one this process started on. The answer is {@link getServerInfo}'s
 * `disk`. Never rejects, and nothing else in the server waits for it (#3995).
 *
 * @returns {Promise<{sha: string|null, error: 'no-git'|'failed'|null, commitsAhead: number}>}
 */
async function readDiskCommit() {
  const { err, stdout } = await _git(['rev-parse', 'HEAD']);
  const { sha, error } = _shaReading(err, stdout);

  // Late-baseline recovery (#1118). A boot-time probe miss used to latch
  // null for the process lifetime, silently disabling SHA detection. When
  // a later probe succeeds, adopt its SHA as the baseline: commits merged
  // between boot and now stay undetectable (and `shaBaselineSource: 'late'`
  // says so), but everything after this moment is watched again — a late
  // baseline is usable, a null one never is.
  if (_startupTs !== null && _startupSha === null && _startupShaError !== null && sha) {
    _startupSha = sha;
    _startupShaError = null;
    _shaBaselineSource = 'late';
    _log.warn('startup SHA baseline recovered late — staleness between boot and now was undetectable', { baseline: sha });
  }

  return { sha, error, commitsAhead: await _countCommitsAhead(_startupSha, sha) };
}

/**
 * Read the version from `version.json` at the repo root. Returns `null`
 * on any failure. Never throws.
 *
 * Deliberately re-read on every call rather than cached: the self-updater
 * rewrites this file by checking out a release tag while the process keeps
 * running, so a cached value would describe the process, not the disk.
 *
 * @returns {string|null}
 */
function _readDiskVersion() {
  try {
    const raw = _internal.readFileSync(path.join(_internal.repoRoot, 'version.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const v = parsed && parsed.version;
    return (typeof v === 'string' && v.length > 0) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Count commits between `startupSha` and current HEAD. Returns 0 when
 * either side is null or the range is empty (i.e. no advancement).
 * Never rejects.
 *
 * @param {string|null} startupSha
 * @param {string|null} currentSha
 * @returns {Promise<number>}
 */
async function _countCommitsAhead(startupSha, currentSha) {
  if (!startupSha || !currentSha || startupSha === currentSha) return 0;
  const { ok, stdout } = await _git(['rev-list', `${startupSha}..${currentSha}`, '--count']);
  const n = ok ? parseInt(stdout.trim(), 10) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Capture the startup SHA + timestamp. Idempotent — subsequent calls
 * are no-ops. Server boot calls this once; everything else reads via
 * `getServerInfo()`.
 *
 * @returns {{startupSha: string|null, startedAt: string}}
 */
function captureStartup() {
  if (_startupTs !== null) {
    return { startupSha: _startupSha, startedAt: _startupTs };
  }
  _startupTs = new Date().toISOString();
  const probe = _probeSha();
  _startupSha = probe.sha;
  _startupShaError = probe.sha ? null : probe.error;
  _shaBaselineSource = probe.sha ? 'startup' : null;
  if (_startupShaError === 'failed') {
    // Without this line the miss is invisible until an operator notices the
    // absence of a banner — the way #1118 was actually found.
    _log.warn('startup SHA capture failed — stale-server detection degraded until a later probe succeeds', { detail: probe.detail });
  }
  _startupVersion = _readDiskVersion();
  return { startupSha: _startupSha, startedAt: _startupTs };
}

/**
 * The version this process actually loaded, captured once at startup.
 *
 * Deliberately NOT a fresh read of `version.json`. The working tree and the
 * running process diverge for the whole window between a self-update's
 * checkout and the restart that loads it — the state `getServerInfo()` reports
 * as `versionStale`. Anything answering "which version is running?" from disk
 * announces the new release while the old code is still serving, which is the
 * one moment the answer carries weight.
 *
 * Returns `null` before `captureStartup()` has run, so callers can fall back to
 * saying nothing rather than to a version they cannot vouch for.
 *
 * @returns {string|null} Semver string, or null when startup was never captured.
 */
function getRunningVersion() {
  return _startupVersion;
}

/**
 * Ask systemd whether restarting the user unit is safe for THIS process.
 *
 * Reads the unit as systemd has it loaded, not as it sits on disk, so
 * drop-ins, every configuration directory and a pending `daemon-reload` are
 * all accounted for. Safe means all four hold:
 * - `MainPID` is this process — the unit is what runs this server, so the
 *   restart replaces it rather than failing to bind a second copy;
 * - this process independently shows systemd membership (#1555) —
 *   `MainPID` alone trusts systemd's report of the unit; this corroborates
 *   it from the process's own vantage point (see {@link _isSystemdUnitMember});
 * - `KillMode=process` — the default, `control-group`, stops every process
 *   in the unit's cgroup, including a tmux server the server started, while
 *   the restart dialog promises that sessions survive;
 * - `NeedDaemonReload=no` — edited unit files are not yet in force, so a
 *   restart would still use the old settings.
 *
 * Runs `systemctl` asynchronously, without a shell, and never rejects: a
 * slow user manager must not stall the server. `reason` is null when there
 * is simply no such unit, which is the normal case on a host that does not
 * run TangleClaw under systemd and not worth reporting.
 *
 * @returns {Promise<{ok: boolean, reason: string|null}>}
 */
async function probeSystemdUserUnit() {
  let out;
  try {
    const result = await _internal.execFileAsync('systemctl',
      ['--user', 'show', SYSTEMD_USER_UNIT, '-p', 'LoadState', '-p', 'MainPID', '-p', 'KillMode', '-p', 'NeedDaemonReload'],
      { encoding: 'utf8', timeout: SYSTEMCTL_TIMEOUT_MS });
    out = result.stdout;
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, reason: null }; // no systemctl on this host
    const detail = err && err.stderr ? String(err.stderr).trim() : '';
    return { ok: false, reason: `systemctl --user show failed: ${detail || (err && err.message) || 'unknown error'}` };
  }
  const props = {};
  for (const line of String(out).split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  if (props.LoadState !== 'loaded') return { ok: false, reason: null };
  if (props.MainPID !== String(_internal.pid())) {
    return { ok: false, reason: `${SYSTEMD_USER_UNIT} is not running this server (its MainPID is ${props.MainPID || 'unknown'})` };
  }
  if (!_isSystemdUnitMember()) {
    return { ok: false, reason: `this process shows no systemd membership of its own (no INVOCATION_ID, and /proc/self/cgroup does not name ${SYSTEMD_USER_UNIT}) despite matching MainPID` };
  }
  if (props.KillMode !== 'process') {
    return { ok: false, reason: `${SYSTEMD_USER_UNIT} has KillMode=${props.KillMode || 'unknown'}; a restart would end every tmux session — set KillMode=process` };
  }
  if (props.NeedDaemonReload !== 'no') {
    return { ok: false, reason: `${SYSTEMD_USER_UNIT} changed on disk since systemd loaded it — run systemctl --user daemon-reload` };
  }
  return { ok: true, reason: null };
}

/**
 * Query systemd and record the answer as the cached mechanism. Concurrent
 * callers share one query. A disqualified unit's reason is logged when it
 * first appears or changes, not on every re-query.
 *
 * @returns {Promise<{ok: boolean, reason: string|null}>}
 */
function refreshSystemdMechanism() {
  if (_systemdProbeInFlight) return _systemdProbeInFlight;
  const generation = _systemdGeneration;
  _systemdProbeAt = _internal.now();
  _systemdProbeInFlight = probeSystemdUserUnit().then((probe) => {
    if (generation !== _systemdGeneration) return probe; // state was reset while this query ran
    _restartMechanism = probe.ok ? 'systemctl' : null;
    if (probe.reason && probe.reason !== _systemdLastReason) {
      _internal.log.info('restart button disabled', { reason: probe.reason });
    }
    _systemdLastReason = probe.reason;
    return probe;
  }).finally(() => {
    if (generation === _systemdGeneration) _systemdProbeInFlight = null;
  });
  return _systemdProbeInFlight;
}

/**
 * The process-manager mechanism the server can use to restart itself
 * (#235): macOS launchd via the per-user plist — but only when launchd is
 * actually running THIS process for that job, not merely when the plist is
 * installed (#1555; see {@link _isLaunchdOwned}) — or a Linux systemd user
 * unit that systemd confirms is safe to restart and that this process
 * independently shows membership of (see {@link probeSystemdUserUnit}).
 * Other hosts (sysvinit, bare-node, Windows) have no mechanism.
 *
 * Synchronous and cheap: it returns the cached answer. On Linux the answer
 * comes from a background systemd query — `server.js` starts one at boot,
 * and a "no" (or no answer yet) starts another here once
 * {@link SYSTEMD_REPROBE_MS} has passed, so a unit the operator fixes brings
 * the button back on a later poll without a server restart. A "yes" stands
 * until {@link confirmRestartMechanism} finds otherwise.
 *
 * @returns {'launchctl'|'systemctl'|null}
 */
function detectRestartMechanism() {
  const platform = _internal.platform();
  if (platform !== 'linux') {
    if (_restartMechanism === undefined) {
      _restartMechanism = (platform === 'darwin'
        && _internal.existsSync(MACOS_PLIST_PATH)
        && _isLaunchdOwned())
        ? 'launchctl'
        : null;
    }
    return _restartMechanism;
  }
  if (_restartMechanism !== 'systemctl' && !_systemdProbeInFlight
      && _internal.now() - _systemdProbeAt >= SYSTEMD_REPROBE_MS) {
    refreshSystemdMechanism().catch((err) => {
      _log.warn('restart mechanism query failed', { error: err && err.message });
    });
  }
  return _restartMechanism === undefined ? null : _restartMechanism;
}

/**
 * Re-check, at the moment of a restart, that the mechanism is still safe to
 * use. For launchd this re-verifies BOTH conditions `detectRestartMechanism`
 * required — the plist still on disk AND process ownership (#1555) — rather
 * than trusting its cached answer: `detectRestartMechanism` caches
 * 'launchctl' for the process lifetime once both held, so an operator who
 * uninstalls the LaunchAgent (removing the plist) after that first
 * detection would otherwise still get a 202 restart that launchd can no
 * longer actually perform. Cheap and static for the life of the process —
 * the plist/ownership answer cannot change underneath a running server —
 * but still re-read here rather than assumed, since it's exactly the
 * uninstalled-mid-run case the cache would otherwise hide. For systemd the
 * unit is queried again (without blocking the server); when it no longer
 * qualifies, the cached answer becomes "no" until a later query says
 * otherwise.
 *
 * @param {string|null} mechanism - Return value of `detectRestartMechanism()`
 * @returns {Promise<{ok: boolean, reason: string|null}>}
 */
async function confirmRestartMechanism(mechanism) {
  if (mechanism === 'launchctl') {
    if (!_internal.existsSync(MACOS_PLIST_PATH)) {
      return { ok: false, reason: `${MACOS_PLIST_PATH} no longer exists — the launchd job was uninstalled since this was last detected` };
    }
    return _isLaunchdOwned()
      ? { ok: true, reason: null }
      : { ok: false, reason: 'this server was started manually, not by launchd — launchd is not managing this process, so it cannot bring a new one up' };
  }
  if (mechanism !== 'systemctl') return { ok: true, reason: null };
  const probe = await refreshSystemdMechanism();
  if (!probe.ok) {
    return { ok: false, reason: probe.reason || `${SYSTEMD_USER_UNIT} is no longer loaded` };
  }
  return probe;
}

/**
 * Build the shell command that kicks the TC server. Only called by
 * the route handler in `server.js` after the 202 response has been
 * flushed. Kept here (not in `server.js`) so the mechanism-detection
 * code and the mechanism-invocation code stay co-located — one place
 * to update when a mechanism is added.
 *
 * @param {string} mechanism - Return value of `detectRestartMechanism()`
 * @returns {string|null}
 */
function buildRestartCommand(mechanism) {
  if (mechanism === 'launchctl') {
    // `gui/$UID` targets the per-user GUI domain (where the plist
    // is loaded by `deploy/install.sh`). `kickstart -k` kills the
    // current instance and immediately launches a fresh one — the
    // process running this code is the one being killed, which is
    // why the route handler flushes 202 *before* calling exec.
    return `launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server`;
  }
  if (mechanism === 'systemctl') {
    // `--user` addresses the operator's own service manager, where the
    // unit lives. `--no-block` returns as soon as the restart job is
    // queued: the route runs this with execSync, which stalls the event
    // loop until the command exits, and a blocking restart would wait on
    // a job that cannot finish until this process has stopped.
    return `systemctl --user --no-block restart ${SYSTEMD_USER_UNIT}`;
  }
  return null;
}

/**
 * Whether the checkout this server actually runs from (`_internal.repoRoot`
 * — always the running code's own checkout, never a `TANGLECLAW_SERVER_ROOT`
 * override; see the module docstring) is coupled to some other active
 * checkout's lifecycle (#1672) — a linked worktree itself, or a primary with
 * a Builder/agent worktree linked off it — and separately, whether a
 * declared `TANGLECLAW_SERVER_ROOT` target actually matches where the
 * process is running from (Round 2).
 *
 * Computed fresh on every call: unlike the git/tmux probes elsewhere in this
 * module, this reads only `.git` bookkeeping on disk, no subprocess, so there
 * is no caching cost to avoid by capturing it once at boot — a worktree
 * created or removed while the server runs is reflected on the next poll.
 *
 * **Fails closed, not open (Round 2).** An unexpected read/probe error
 * reports `coupled: null, status: 'unknown'` with the bounded error reason —
 * never `coupled: false`, which would claim a clean, uncoupled install when
 * the truth is simply unknown. A clean read reports `status: 'ok'`.
 *
 * This is informational only. It never changes `startupSha`, `currentDiskSha`,
 * `isStale`, or anything else `getServerInfo` already reports — those keep
 * reading `_internal.repoRoot`'s own HEAD, which is correct for whatever
 * checkout that is, coupled or not.
 *
 * @returns {{
 *   status: 'ok'|'unknown',
 *   error: string|null,
 *   root: string,
 *   declaredRoot: string|null,
 *   matchesRunningProcess: boolean|null,
 *   invalidServerRootOverride: { requested: string, resolved: string, reason: string }|null,
 *   checkout: {primary: string, isWorktree: boolean}|null,
 *   isLinkedWorktree: boolean|null,
 *   hasLinkedWorktrees: boolean|null,
 *   linkedWorktreeCount: number|null,
 *   coupled: boolean|null
 * }} `declaredRoot` is the validated `TANGLECLAW_SERVER_ROOT` target, or
 *   `null` when none was declared (whether or not one failed validation —
 *   see `invalidServerRootOverride` for that case). `matchesRunningProcess`
 *   is `null` when no override was declared at all (there is nothing to
 *   compare); otherwise `declaredRoot === root`.
 */
function _checkoutCoupling() {
  const declared = _internal.declaredServerRoot;
  const declaredRoot = declared.source === 'override' ? declared.root : null;
  const base = {
    status: 'ok',
    error: null,
    root: _internal.repoRoot,
    declaredRoot,
    matchesRunningProcess: declaredRoot === null ? null : declaredRoot === _internal.repoRoot,
    invalidServerRootOverride: declared.invalidServerRootOverride || null,
    checkout: null,
    isLinkedWorktree: false,
    hasLinkedWorktrees: false,
    linkedWorktreeCount: 0,
    coupled: false
  };
  try {
    return { ...base, ...(_internal.describeServerRootCoupling(_internal.repoRoot) || {}) };
  } catch (err) { // prawduct:allow prawduct/broad-except -- a coupling read must never cost the whole status poll
    // Bounded (#1672 Round 3): an error's message is caller-influenced (a
    // thrown path, a stat failure naming an arbitrary filename) and this
    // field reaches an API response — unbounded, it could inflate the
    // payload or leak more of a path than intended. 160 chars is enough for
    // every reason this module's own catchable errors actually produce.
    const reason = String((err && err.message) || 'checkout_coupling_probe_failed').slice(0, 160);
    _log.warn('checkout-coupling read failed', { error: reason });
    return {
      ...base,
      status: 'unknown',
      error: reason,
      checkout: null,
      isLinkedWorktree: null,
      hasLinkedWorktrees: null,
      linkedWorktreeCount: null,
      coupled: null
    };
  }
}

/**
 * Snapshot of the server's runtime-vs-disk state. Safe to call before
 * `captureStartup()` — `startupSha` and `startedAt` will be null and
 * `isStale` falls through to `false` (a transient boot state, not a
 * detection failure).
 *
 * Runs no program (#3995): the disk side is what the caller got from
 * {@link readDiskCommit} for this answer. A caller that leaves it out gets
 * everything else, and staleness it cannot tell reads unknown, not clear.
 *
 * `isStale` is three-state (#1118): `true` (disk provably ahead), `false`
 * (provably in sync, or the designed no-git fallback), `null` (cannot
 * determine — a git probe failed where it was expected to work, and the
 * version signal is quiet). `staleUnknownReason` names the `null` cause.
 *
 * `bindNotice` pairs the bind recorded at listen time with the gate state the
 * caller passes, so it agrees with the `authStatus` the same request reports: an
 * account created after boot clears it, and an `authEnabled: false` edited in
 * after boot raises it. An omitted `gateState` counts as unguarded, so a caller
 * that did not ask never loses the warning.
 *
 * @param {object} [options]
 * @param {string|null} [options.gateState] - TangleClaw's gate state for this request.
 * @param {{sha: string|null, error: 'no-git'|'failed'|null, commitsAhead: number}} [options.disk] -
 *   What {@link readDiskCommit} answered.
 * @returns {{
 *   startupSha: string|null,
 *   currentDiskSha: string|null,
 *   isStale: boolean|null,
 *   staleUnknownReason: string|null,
 *   shaBaselineSource: 'startup'|'late'|null,
 *   commitsAhead: number,
 *   startedAt: string|null,
 *   uptimeSeconds: number|null,
 *   restartMechanism: 'launchctl'|'systemctl'|null,
 *   checkoutCoupling: {
 *     status: 'ok'|'unknown',
 *     error: string|null,
 *     root: string,
 *     declaredRoot: string|null,
 *     matchesRunningProcess: boolean|null,
 *     invalidServerRootOverride: { requested: string, resolved: string, reason: string }|null,
 *     checkout: {primary: string, isWorktree: boolean}|null,
 *     isLinkedWorktree: boolean|null,
 *     hasLinkedWorktrees: boolean|null,
 *     linkedWorktreeCount: number|null,
 *     coupled: boolean|null
 *   }
 * }}
 */
function getServerInfo(options = {}) {
  const disk = options.disk || { sha: null, error: null, commitsAhead: 0 };
  const startupSha = _startupSha;
  const currentDiskSha = disk.sha;
  const bothPresent = !!(startupSha && currentDiskSha);
  const shaStale = bothPresent && startupSha !== currentDiskSha;

  // Second, independent staleness signal (#713 follow-up). The SHA check is
  // the more precise one but it is entirely git-dependent: if `git rev-parse`
  // fails or times out, `currentDiskSha` is null, `bothPresent` is false, and
  // the SHA signal can say nothing — since #1118 that reports as unknown
  // rather than as a confident false, but unknown still shows no commit
  // count, while the disk has in fact moved. A self-update whose restart did
  // not take looks exactly like that: the operator sees an unchanged version
  // number and no explanation.
  //
  // Comparing version.json needs no git at all, so it still fires when SHA
  // detection is unavailable. It is coarser — it only moves on a release —
  // which is exactly the case the self-updater produces.
  const runningVersion = _startupVersion;
  const diskVersion = _readDiskVersion();
  const versionStale = !!(runningVersion && diskVersion && runningVersion !== diskVersion);

  // Three-state staleness (#1118). Positive signals win outright; a clean
  // SHA comparison or the designed no-git fallback is an honest `false`;
  // anything else post-boot means a probe failed where it should have
  // worked, and unknown must not be rendered as a fact — the same rule the
  // update beacon applies (`tcIsUpdateAnswer`: a failed check is not "up
  // to date").
  const noGitByDesign = _startupShaError === 'no-git' && disk.error === 'no-git';
  let isStale;
  let staleUnknownReason = null;
  if (shaStale || versionStale) {
    isStale = true;
  } else if (bothPresent || noGitByDesign || _startupTs === null) {
    isStale = false;
  } else {
    isStale = null;
    staleUnknownReason = startupSha === null
      ? 'git SHA detection failed at boot and has not recovered'
      : 'current git SHA read failed';
  }

  const commitsAhead = shaStale ? disk.commitsAhead : 0;
  const uptimeSeconds = _startupTs
    ? Math.floor((Date.now() - new Date(_startupTs).getTime()) / 1000)
    : null;
  return {
    startupSha,
    currentDiskSha,
    isStale,
    staleUnknownReason,
    shaBaselineSource: _shaBaselineSource,
    commitsAhead,
    runningVersion,
    diskVersion,
    startedAt: _startupTs,
    uptimeSeconds,
    restartMechanism: detectRestartMechanism(),
    checkoutCoupling: _checkoutCoupling(),
    bindNotice: _bindConfig
      ? require('./bind-policy').describeNarrowing(_bindConfig, options.gateState == null ? null : options.gateState)
      : null,
    ttydNotice: _ttydNotice,
    caddyDriftNotice: _visibleCaddyDriftNotice(),
    launchIdentityNotice: _launchIdentityNotice || _unreadLaunchIdentityNotice()
  };
}

/**
 * Record the config this process bound its socket from, so the dashboard can be
 * told when that socket is still wide with no password in front.
 *
 * Only the bind is fixed at listen time — the socket that exists is the one the
 * operator is being told about. Whether a login guards it is not: an account can
 * be created, or `authEnabled` turned off, without a restart. So the notice
 * itself is derived per call in {@link getServerInfo}, from this and the gate
 * state the request carries (`bindPolicy.describeNarrowing`).
 *
 * @param {object|null} config - The config the listener was bound from. Copied,
 *   so a later edit to the caller's object does not move the recorded bind.
 */
function setBindConfig(config) {
  _bindConfig = config ? { ...config } : null;
}

/**
 * Record that the terminal listener could NOT be pinned, so the operator learns
 * it from the dashboard rather than only from a log file.
 *
 * The re-pin refuses whenever it does not fully recognize the installed job —
 * the right call, since guessing could take every terminal down. But a refusal
 * leaves an unauthenticated `--writable` shell listening on the network, and a
 * server log is the wrong channel for that: the person who needs to know is
 * looking at a browser.
 *
 * @param {{message: string, setting: string, severity: string}|null} notice
 */
function setTtydNotice(notice) {
  _ttydNotice = notice || null;
}

/**
 * Record what the Caddyfile divergence check found, so the operator reads it in
 * the browser rather than in a boot log.
 *
 * Carried here for the same reason as the two notices above: it describes a
 * measurement taken once, at boot. Re-running `caddy adapt` twice per
 * `/api/server-info` poll would spawn subprocesses on a route the dashboard
 * polls continuously.
 *
 * The operator is almost never sitting at this machine, which is the whole
 * argument for a dashboard surface over a log line: a finding nobody reads
 * protects nothing.
 *
 * @param {{message: string, setting: string, severity: string, findings: string[]}|null} notice -
 *   From `caddyDrift.describeDrift()`; null when the check ran and every
 *   property holds.
 */
function setCaddyDriftNotice(notice) {
  _caddyDriftNotice = notice || null;
}

/**
 * The notice `getServerInfo()` actually hands the client (#1415): the live
 * one, unless the operator's last acknowledgment still covers every finding
 * in it, in which case `null` — the banner stays hidden until something NEW
 * and unacknowledged shows up. `caddyDrift.shouldShowDrift` owns that
 * comparison; this is only the plumbing that applies it on every read rather
 * than once.
 * @returns {object|null}
 */
function _visibleCaddyDriftNotice() {
  if (!_caddyDriftNotice) return null;
  const findings = Array.isArray(_caddyDriftNotice.findings) ? _caddyDriftNotice.findings : [];
  // Required here, not at the top: `./caddy-drift` pulls in `./store`, which
  // loads `node:sqlite` at module scope and prints an ExperimentalWarning to
  // stderr — `lib/tc-verbs.js`'s own comment on this documents the same
  // constraint for `bin/tc`, which transitively requires this file.
  if (!require('./caddy-drift').shouldShowDrift(findings, _caddyDriftAcknowledgedFindings)) return null;
  return _caddyDriftNotice;
}

/**
 * Record what the operator just acknowledged on the Caddy Drift banner
 * (#1415's "Acknowledge Intentional Drift"). Stores the raw findings array
 * as given — `_visibleCaddyDriftNotice` is where the comparison happens, on
 * every read, so a genuinely new violation reinstates the banner on its own.
 * @param {string[]} findings - The live notice's findings at the moment of acknowledgment.
 */
function acknowledgeCaddyDrift(findings) {
  _caddyDriftAcknowledgedFindings = Array.isArray(findings) ? [...findings] : [];
}

/**
 * Record what the read of tmux's global environment found at boot, so the
 * operator can be shown it rather than left to find a log line.
 *
 * A measurement taken once, like the Caddyfile check above: reading it again on
 * each `/api/server-info` poll would run `tmux` on a route the dashboard polls
 * continuously. `observedAt` is there because of that: a variable removed since
 * keeps its notice until the next restart, and the reader needs the time.
 *
 * Unlike the notices above, this one is never absent from the answer. Its
 * `state` says which outcome the read reached: `found`, `none`, or
 * `could-not-check`. A clean result told by a missing field cannot be told
 * from an older server, a dropped field or a read that never ran, so until a
 * notice is recorded the answer carries {@link _unreadLaunchIdentityNotice}.
 * No field holds the value of a variable.
 *
 * @param {{state: 'none'|'found'|'could-not-check', variables: string[], removeCommands: string[], observedAt: string, message: string}|null} notice -
 *   From `launchIdentity.reportGlobalIdentity()`. Null puts back "not checked".
 */
function setLaunchIdentityNotice(notice) {
  _launchIdentityNotice = notice || null;
}

/**
 * The launch identity notice for a read that has not been made. It is "could
 * not check", because nothing was checked; it is never "none".
 * @returns {{state: 'could-not-check', variables: string[], removeCommands: string[], observedAt: null, message: string}}
 */
function _unreadLaunchIdentityNotice() {
  return {
    state: 'could-not-check',
    variables: [],
    removeCommands: [],
    observedAt: null,
    message: 'TangleClaw has not checked tmux\'s global environment for launch identity variables. '
      + 'No pane TangleClaw launches inherits one either way: every launch sets each of them itself.'
  };
}

/**
 * Test-only reset. The double-underscore prefix + `unsafe` token in the
 * exported name make accidental production use loud — grep-friendly and
 * lint-friendly. Production code should never call this; startup state
 * is captured once per process lifetime.
 */
function __unsafeResetForTest() {
  _startupSha = null;
  _startupShaError = null;
  _shaBaselineSource = null;
  _startupTs = null;
  _startupVersion = null;
  _restartMechanism = undefined;
  _systemdProbeAt = 0;
  _systemdProbeInFlight = null;
  _systemdLastReason = null;
  _systemdGeneration += 1;
  _bindConfig = null;
  _ttydNotice = null;
  _caddyDriftNotice = null;
  _caddyDriftAcknowledgedFindings = null;
  _launchIdentityNotice = null;
}

const _internal = {
  execSync,
  execFile: gitProbe.defaultExecFile,
  repoRoot: _repoRoot,
  declaredServerRoot: _declaredServerRoot,
  describeServerRootCoupling: checkoutLayout.describeServerRootCoupling,
  platform: () => process.platform,
  execFileAsync: promisify(execFile),
  pid: () => process.pid,
  now: () => Date.now(),
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  env: () => process.env,
  log: _log
};

/**
 * Whether launchd is managing THIS process as the TangleClaw service job —
 * not merely that the per-user plist is installed on disk (#1555). launchd
 * sets `XPC_SERVICE_NAME` to the job label for every process it starts as a
 * service; a process started by hand from a shell gets no value, or the
 * literal string `'0'` (launchd's generic marker for a non-service
 * process), neither of which matches the job label.
 *
 * @returns {boolean}
 */
function _isLaunchdOwned() {
  return _internal.env().XPC_SERVICE_NAME === 'com.tangleclaw.server';
}

/**
 * Whether THIS process shows systemd unit membership from its own vantage
 * point (#1555) — a corroborating signal independent of
 * {@link probeSystemdUserUnit}'s `MainPID` comparison, which trusts
 * systemd's report of the unit rather than anything the process itself can
 * see. `INVOCATION_ID` is set by systemd in every unit's environment;
 * `/proc/self/cgroup` names the unit on any host where that is absent.
 *
 * @returns {boolean}
 */
function _isSystemdUnitMember() {
  if (_internal.env().INVOCATION_ID) return true;
  try {
    return String(_internal.readFileSync('/proc/self/cgroup', 'utf8')).includes(SYSTEMD_USER_UNIT);
  } catch {
    return false;
  }
}

/**
 * The commit the running process started on, or null when it was not read.
 * Staleness itself is `getServerInfo`'s question; this is the one fact a
 * caller that measures the disk side on its own needs.
 *
 * @returns {string|null}
 */
function getStartupSha() {
  return _startupSha;
}

/**
 * The repository root this server runs from — its own checkout.
 *
 * @returns {string}
 */
function getRepoRoot() {
  return _internal.repoRoot;
}

/**
 * An opaque identity for the checkout this server runs from: the sha256 of its
 * real path. Release-candidate certification (#1949) compares it with the same
 * digest of the worktree it certifies, which proves the server is running
 * that exact tree without the API ever disclosing a filesystem path. Null when
 * the path cannot be resolved.
 * @returns {string|null} Hex digest
 */
function getCheckoutId() {
  try {
    return require('./release-certification/formats').checkoutDigest(getRepoRoot());
  } catch {
    return null;
  }
}

module.exports = {
  captureStartup,
  getStartupSha,
  getRepoRoot,
  getCheckoutId,
  getRunningVersion,
  readDiskCommit,
  getServerInfo,
  setBindConfig,
  setTtydNotice,
  setCaddyDriftNotice,
  acknowledgeCaddyDrift,
  setLaunchIdentityNotice,
  detectRestartMechanism,
  confirmRestartMechanism,
  refreshSystemdMechanism,
  probeSystemdUserUnit,
  buildRestartCommand,
  _internal,
  __unsafeResetForTest,
  _probeSha,
  _classifyGitError,
  _countCommitsAhead,
  MACOS_PLIST_PATH,
  SYSTEMD_USER_UNIT,
  SYSTEMD_REPROBE_MS
};
