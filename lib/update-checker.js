'use strict';

const { execSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { createLogger } = require('./logger');
const { redactRemoteOutput } = require('./remote-output');
const { execFileArgs, describeFailure, NO_PROMPT_ENV } = require('./exec');

const log = createLogger('update-checker');

let _cache = null;
let _timer = null;

// Callbacks waiting on the one in-flight async check, or null when idle. This is
// what stops N dashboard tabs from becoming N `git ls-remote` calls: the first
// caller starts the check, everyone after it queues here and is served the same
// result. See `refreshIfStale`.
let _inFlight = null;

// Memoized `origin`-derived release URL base. `undefined` = not yet computed;
// `null` = computed and there is no GitHub remote.
let _releasesUrlBase;

// When the origin lookup may next be attempted after a failed read, on the
// `_internal.now` clock (0 = not backing off). See `_getReleasesUrlBase`.
let _releasesUrlBaseRetryAt = 0;

// Whether the last completed measurement failed, so the log can carry the
// TRANSITION rather than the state. An unreachable `origin` is one fact that
// persists for hours; measurement frequency is a separate concern, and tying
// the log to it restates that fact at poll rate — up to ~288 times a day with a
// session page open (#956).
let _checkFailing = false;

/**
 * The version last REPORTED as available, or null when the install is up to
 * date (or has not been measured). Not a boolean, because the news is which
 * release is waiting: staying behind the same one says nothing the first line
 * did not, while a newer release appearing is a different fact.
 */
let _reportedAvailable = null;

/**
 * Whether the running version is currently unreadable. One latch for BOTH check
 * forms on purpose — the sync form is `update-applier`'s pre-flight path, so
 * two latches would let one episode be announced twice, once per path.
 */
let _versionUnreadable = false;

// The install directory. Exposed in every status payload so clients (e.g. the
// session beacon's self-update prompt) never hardcode the path —
// the repo root is wherever this checkout actually lives (#183).
const _repoRoot = path.resolve(__dirname, '..');

/**
 * How long the async tag query may take before it is ended and the check
 * counts as failed (#4041). A page is waiting for this answer, and a query that
 * works takes about a second, so eight leave room for a slow connection.
 */
const TAG_QUERY_TIMEOUT_MS = 8000;

/**
 * Options for the async tag query. Prompts are disabled: the server has no
 * terminal, so a credential prompt would only hold the check for its whole
 * timeout. A function so a test can read what the query runs with.
 * @returns {{cwd: string, timeoutMs: number, env: object}}
 */
function _lsRemoteOptions() {
  return { cwd: _repoRoot, timeoutMs: TAG_QUERY_TIMEOUT_MS, env: { ...process.env, ...NO_PROMPT_ENV } };
}

/**
 * Ask `origin` for its tags without blocking the event loop.
 *
 * Through `lib/exec.js` rather than `child_process.execFile`, for what happens
 * at the time limit (#4041). `execFile` ends `git` but not the helper `git`
 * started to talk to the remote, so every query that hung left a process
 * behind. And when the limit fires late, because the whole server stood still
 * while `git` finished, `execFile` drops the output it had not read yet and
 * still reports success. An empty tag list means "nothing newer", so the page
 * said "up to date" about a check that measured nothing.
 *
 * @param {(err: Error|null, stdout: string) => void} cb
 * @param {{cwd: string, timeoutMs: number, env: object}} [options] - Defaults to {@link _lsRemoteOptions}.
 * @returns {void}
 */
function _queryRemoteTags(cb, options = _lsRemoteOptions()) {
  execFileArgs('git', ['ls-remote', '--tags', 'origin'], options)
    .then((r) => cb(r.exitCode === 0 ? null : new Error(describeFailure(r, 'git ls-remote')), r.stdout));
}

/**
 * Options for the synchronous git calls, with prompts disabled for the same
 * reason as {@link _lsRemoteOptions}.
 * @param {number} timeout - Milliseconds
 * @returns {import('node:child_process').ExecSyncOptions}
 */
function _syncGitOptions(timeout) {
  return { cwd: _repoRoot, timeout, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...NO_PROMPT_ENV } };
}

/**
 * Run a fixed git command synchronously in the install directory, with
 * {@link _syncGitOptions}. `args` is a constant from this module, never input.
 * @param {string} args - e.g. `ls-remote --tags origin`
 * @param {number} timeout - Milliseconds
 * @returns {string} stdout
 */
function _syncGit(args, timeout) {
  return execSync(`git ${args}`, _syncGitOptions(timeout));
}

/**
 * Seam for the tag query, so tests can drive the async path without a real
 * remote. Mirrors `update-applier.js`'s `_internal` convention.
 */
const _internal = {
  lsRemote: (cb) => _queryRemoteTags(cb),
  // The sync form's seam. Present so the sync failure path can be driven by a
  // test rather than asserted by grepping this file for a log level — the two
  // paths are one family, and a source scan cannot show that the QUIETER one,
  // which runs unattended in `update-applier`'s pre-flight, still reports.
  lsRemoteSync: () => _syncGit('ls-remote --tags origin', 15000),
  gitRemote: () => _syncGit('remote get-url origin', 2000),
  // The running version, behind the same seam as the network and for the same
  // reason: "this install cannot tell what it is running" is a real state on the
  // path `update-applier` runs pre-flight, and it is only observable by forcing
  // it — no input to this module produces it. Delegates to `_getCurrentVersion`,
  // so the seam changes who can stub the answer and nothing else about it.
  //
  // EVERY caller in this module goes through it, including `getCachedStatus`,
  // which logs nothing and so needed it for no behaviour of its own. A seam that
  // two of three callers use is one a later reader has to check rather than
  // trust, and the third would answer differently from its siblings under a stub
  // for no reason anyone chose.
  currentVersion: () => _getCurrentVersion(),
  // The clock the origin lookup's failure back-off reads, so a test can step
  // past the window instead of waiting it out. Monotonic, because it only
  // measures an in-process interval: a wall clock stepped backwards would
  // stretch the back-off past its window.
  now: () => performance.now()
};

/**
 * Record the outcome of one measurement, warning only when it CHANGES.
 *
 * Both check forms route through this rather than logging at their own call
 * site, because they are one family: the sync form is `update-applier`'s
 * pre-flight path, so a fix applied to only the async one would leave the flood
 * on the path that decides whether an update can be applied at all.
 *
 * The `warn` level is deliberately kept for the transition, and is the reason
 * this narrows #916 rather than reversing it: `lib/logger.js` defaults to
 * `info`, so an install that had silently stopped being able to detect releases
 * must still leave a trace an operator would find. What #916 requires is that
 * the fact be *findable*, not that it be repeated — so the failure is warned
 * once when it starts, the recovery is warned when it comes back, and every
 * occurrence in between stays at `debug` where the per-attempt detail is still
 * available to anyone who turns the level up.
 *
 * A transition rather than a dedupe window, because a window is a second number
 * to tune and still restates a fact that has not changed.
 *
 * @param {Error|null} err - The measurement's failure, or null if it succeeded
 * @returns {void}
 */
function _reportCheckOutcome(err) {
  if (err) {
    log.debug('Update check failed', { error: redactRemoteOutput(err.message) });
    if (!_checkFailing) {
      _checkFailing = true;
      log.warn('Update checks are failing (likely offline) — releases cannot be detected until this recovers', {
        // The check fetches from a remote, so this message can carry the URL.
        error: redactRemoteOutput(err.message)
      });
    }
    return;
  }
  // Called on SUCCESS too, which is what makes the latch resettable — without
  // it the first failure would silence the warning permanently.
  if (_checkFailing) {
    _checkFailing = false;
    log.warn('Update checks have recovered — releases are detectable again');
  }
}

/**
 * Report whether the running version could be read, warning only on a change.
 *
 * Same construction and same reasoning as {@link _reportCheckOutcome}, for an
 * equally durable condition: a `version.json` that cannot be read does not start
 * working between two polls five minutes apart. Both check forms call this
 * rather than logging at their own call site, so one episode produces one
 * warning however many paths measured during it.
 *
 * The `warn` level is kept deliberately, per #916: an install that cannot tell
 * what it is running must leave a trace at the logger's default level. What is
 * narrowed is the repetition, never the level.
 *
 * @param {string|null} currentVersion - What `_getCurrentVersion` answered.
 * @returns {void}
 */
function _reportVersionRead(currentVersion) {
  if (!currentVersion) {
    log.debug('Could not read current version');
    if (!_versionUnreadable) {
      _versionUnreadable = true;
      log.warn('Could not read the running version — update checks cannot compare against it '
        + 'until this recovers');
    }
    return;
  }
  // Called on the readable path too, which is what makes the latch resettable:
  // without it the first unreadable measurement would silence the warning for
  // the life of the process.
  if (_versionUnreadable) {
    _versionUnreadable = false;
    log.warn('The running version is readable again — update checks have resumed comparing', {
      currentVersion
    });
  }
}

/**
 * Report an available update, at `info`, only when which release is waiting
 * CHANGES.
 *
 * THIS IS THE WORST MEMBER OF THE FAMILY and the least obvious. It lives in
 * `_buildStatus`, which runs on every measurement from four call sites, and the
 * client's poll cadence equals {@link AUTO_REFRESH_MIN_AGE_MS} — so an install
 * one release behind emitted this on nearly every tick, at `info`, which is
 * `lib/logger.js`'s default. "An update is available" stays true until the
 * operator updates; it is about as durable a state as this module has.
 *
 * Keyed on the version rather than a boolean so a NEWER release still announces
 * itself — the operator learning that v5.23.0 landed while they were still on
 * v5.21.0 is the whole point of the line.
 *
 * THE UP-TO-DATE PATH STAYS AT `debug` AND GAINS NO TRANSITION LINE. Clearing
 * the latch silently is what lets a later "behind again" report; announcing the
 * recovery would add a visible line this module never had, which is scope this
 * change does not own.
 *
 * @param {boolean} updateAvailable - Whether the latest release is newer.
 * @param {string} currentVersion - The running version.
 * @param {string} latestVersion - The newest released version, without a leading `v`.
 * @returns {void}
 */
function _reportAvailability(updateAvailable, currentVersion, latestVersion) {
  if (!updateAvailable) {
    _reportedAvailable = null;
    log.debug(`Up to date: v${currentVersion}`);
    return;
  }
  log.debug(`Update available: v${currentVersion} → v${latestVersion}`);
  if (_reportedAvailable !== latestVersion) {
    _reportedAvailable = latestVersion;
    log.info(`Update available: v${currentVersion} → v${latestVersion}`);
  }
}

/**
 * The version to compare releases against — what this process loaded, falling
 * back to `version.json` only when startup was never captured.
 * @returns {string|null}
 */
function _getCurrentVersion() {
  // "Is there an update?" is a question about the code that is RUNNING, so it
  // is answered from what this process loaded, not from the working tree.
  //
  // Reading the tree makes the checker agree with itself out of an update and
  // then contradict the running server: after a self-update checks out the new
  // release, `version.json` already reads the new number while the old code
  // still serves, so the checker concludes "up to date" and the dashboard takes
  // the update beacon down — for a server that has not restarted onto it. The
  // stale-server banner covers that window, but only after the beacon has already
  // said the opposite.
  //
  // Required lazily: `server-info` is a peer module and this is called from a
  // timer, so a top-level require would fix the load order between two modules
  // that otherwise do not depend on each other.
  const running = require('./server-info').getRunningVersion();
  if (running) return running;

  // Fallback for a process that never captured startup — tests, and any
  // consumer of this module outside the server.
  try {
    const versionFile = path.join(__dirname, '..', 'version.json');
    const data = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
    return data.version || null;
  } catch {
    return null;
  }
}

/**
 * Parse a semver string into { major, minor, patch } numbers.
 * Strips leading 'v' and ignores pre-release suffixes.
 * @param {string} version
 * @returns {{ major: number, minor: number, patch: number }|null}
 */
function parseSemver(version) {
  if (!version || typeof version !== 'string') return null;
  const cleaned = version.replace(/^v/, '').split('-')[0];
  const parts = cleaned.split('.');
  if (parts.length < 3) return null;
  const major = parseInt(parts[0], 10);
  const minor = parseInt(parts[1], 10);
  const patch = parseInt(parts[2], 10);
  if (isNaN(major) || isNaN(minor) || isNaN(patch)) return null;
  return { major, minor, patch };
}

/**
 * Compare two semver objects. Returns 1 if a > b, -1 if a < b, 0 if equal.
 * @param {{ major: number, minor: number, patch: number }} a
 * @param {{ major: number, minor: number, patch: number }} b
 * @returns {number}
 */
function compareSemver(a, b) {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  return 0;
}

/**
 * Parse git ls-remote --tags output into an array of version strings.
 * @param {string} output - Raw git ls-remote output
 * @returns {string[]}
 */
function parseTagsOutput(output) {
  if (!output || typeof output !== 'string') return [];
  const versions = [];
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Format: <sha>\trefs/tags/<tagname>
    const match = trimmed.match(/refs\/tags\/(v?\d+\.\d+\.\d+[^\s^]*)$/);
    if (match) {
      // Skip annotated tag derefs (^{})
      const tag = match[1];
      if (tag.includes('^')) continue;
      versions.push(tag);
    }
  }
  return versions;
}

/**
 * Pure parser: given a `git remote get-url` style remote string, return
 * `{ owner, repo }` for GitHub remotes or `null` for everything else.
 *
 * Accepts the four remote forms real users + CI environments produce:
 *   - `https://github.com/<owner>/<repo>(.git)?(/)?`
 *   - `https://<user>(:<token>)?@github.com/<owner>/<repo>(.git)?(/)?` — `gh auth setup-git` tokenized clones
 *   - `ssh://git@github.com/<owner>/<repo>(.git)?(/)?` — Docker / CI variant
 *   - `git@github.com:<owner>/<repo>(.git)?` — classic SSH form
 *
 * Host match is case-insensitive (`GitHub.com` is served as a valid alias).
 * Owner and repo are restricted to GitHub's character class (`[A-Za-z0-9._-]+`)
 * as a defense-in-depth gate against malformed remotes propagating junk into
 * the rendered href even though `esc()` is the real escape boundary.
 *
 * @param {string} remoteUrl - Raw output of `git remote get-url origin`
 * @returns {{ owner: string, repo: string }|null}
 */
function _parseGitHubRemote(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  const segment = '[A-Za-z0-9._-]+';

  // HTTPS forms (with optional userinfo@ for tokenized clones), case-insensitive host
  let m = trimmed.match(new RegExp(`^https?://(?:[^@/]+@)?github\\.com/(${segment})/(${segment}?)(?:\\.git)?/?$`, 'i'));
  if (!m) {
    // ssh://git@github.com/<owner>/<repo>(.git)? — protocol form (Docker / CI)
    m = trimmed.match(new RegExp(`^ssh://git@github\\.com/(${segment})/(${segment}?)(?:\\.git)?/?$`, 'i'));
  }
  if (!m) {
    // git@github.com:<owner>/<repo>(.git)? — classic SCP-style SSH form
    m = trimmed.match(new RegExp(`^git@github\\.com:(${segment})/(${segment}?)(?:\\.git)?$`, 'i'));
  }
  if (!m) return null;
  const owner = m[1];
  const repo = m[2];
  if (!owner || !repo) return null;
  return { owner, repo };
}

/**
 * Derive a GitHub release-tag URL base from the local repo's `origin` remote.
 * Mirrors the same `origin` that `checkForUpdate` polls for tags, so a fork
 * install links to its own fork's release pages instead of the canonical repo.
 *
 * Returns null on any non-GitHub remote, missing remote, or git failure
 * (caller falls back to omitting `releaseUrl` from the response).
 *
 * @returns {string|null} `https://github.com/<owner>/<repo>/releases/tag/` (trailing slash) or null
 */
function _getReleasesUrlBase() {
  // Memoized because this is a synchronous spawn and the request path now
  // reaches it on every page load and tab refocus. `origin` cannot change
  // under a running process without someone editing git config by hand, and a
  // synchronous spawn on this platform is not merely slow: an install whose
  // repo sits under a TCC-protected directory can have one hang outright
  // (#324). One call per process, off the hot path.
  if (_releasesUrlBase !== undefined) return _releasesUrlBase;
  if (_internal.now() < _releasesUrlBaseRetryAt) return null;
  const computed = _computeReleasesUrlBase();
  // Memoize only a real ANSWER. `undefined` means the read threw — and the very
  // hazard that motivated caching (a synchronous spawn hanging under a
  // TCC-protected directory, #324) is one that throws, so caching it would
  // permanently lose the release-notes link on an install that is already in
  // trouble. A parsed "not a GitHub remote" is a genuine answer and is cached.
  //
  // A failure is backed off instead: retrying on every check would re-pay the
  // 2s synchronous stall at the manual refresh floor, while a window keeps the
  // link recoverable and bounds the stall to one per window.
  if (computed === undefined) {
    _releasesUrlBaseRetryAt = _internal.now() + ORIGIN_LOOKUP_BACKOFF_MS;
    return null;
  }
  _releasesUrlBase = computed;
  return computed;
}

/**
 * Read `origin` and derive the release-tag URL base. Uncached — callers go
 * through `_getReleasesUrlBase`.
 * @returns {string|null|undefined} The URL base; `null` when `origin` is not a
 *   GitHub remote (a real answer); `undefined` when the read failed (retryable).
 */
function _computeReleasesUrlBase() {
  try {
    const remote = _internal.gitRemote();

    const parsed = _parseGitHubRemote(remote);
    if (!parsed) return null;
    return `https://github.com/${parsed.owner}/${parsed.repo}/releases/tag/`;
  } catch (err) {
    log.debug('Could not derive releases URL base', { error: err.message });
    // NOT null — see `_getReleasesUrlBase`. A failure must stay retryable.
    return undefined;
  }
}

/**
 * Find the latest semver version from a list of version strings.
 * @param {string[]} versions
 * @returns {string|null}
 */
function findLatestVersion(versions) {
  let latest = null;
  let latestParsed = null;
  for (const v of versions) {
    const parsed = parseSemver(v);
    if (!parsed) continue;
    if (!latestParsed || compareSemver(parsed, latestParsed) > 0) {
      latestParsed = parsed;
      latest = v;
    }
  }
  return latest;
}

/**
 * Assemble a status payload from raw `git ls-remote --tags` output.
 *
 * Pure apart from logging and the local `git remote get-url` read, and the only
 * place the tag list is interpreted — the synchronous and asynchronous checks
 * differ solely in how they obtain `output`, so the two can never disagree about
 * what a given tag list means.
 *
 * `output === null` means the query did not produce a usable answer (it threw,
 * timed out, or the current version could not be read). That is reported as
 * `checkOk: false` rather than folded into "no update", because a check that
 * failed and a check that succeeded and found nothing are different facts: the
 * first must not be rendered to an operator as "you are up to date".
 *
 * @param {string|null} currentVersion - The running version, or null if unreadable
 * @param {string|null} output - Raw `git ls-remote --tags` stdout, or null on failure
 * @param {string} checkedAt - ISO timestamp for this attempt
 * @returns {{ updateAvailable: boolean, currentVersion: string|null, latestVersion: string|null, releaseUrl: string|null, repoRoot: string, checkedAt: string, checkOk: boolean }}
 */
function _buildStatus(currentVersion, output, checkedAt) {
  const unmeasured = {
    updateAvailable: false,
    currentVersion: currentVersion || null,
    latestVersion: null,
    releaseUrl: null,
    repoRoot: _repoRoot,
    checkedAt,
    checkOk: false
  };

  if (!currentVersion || output === null || output === undefined) return unmeasured;

  const latestTag = findLatestVersion(parseTagsOutput(output));

  // A reachable remote with no version tags IS a successful measurement — it
  // genuinely has nothing to offer — so this answers `checkOk: true` while the
  // failure path above does not.
  if (!latestTag) {
    log.debug('No remote tags found');
    return { ...unmeasured, checkOk: true };
  }

  const currentParsed = parseSemver(currentVersion);
  const latestParsed = parseSemver(latestTag);

  const updateAvailable = currentParsed && latestParsed
    ? compareSemver(latestParsed, currentParsed) > 0
    : false;

  // Normalize latestVersion without leading 'v'
  const latestVersion = latestTag.replace(/^v/, '');

  // Build release-tag URL from the same `origin` we just polled, so a fork
  // install gets fork-scoped links. Use the raw tag (which preserves any
  // leading `v`) so the URL matches what GitHub actually serves.
  const urlBase = _getReleasesUrlBase();
  const releaseUrl = urlBase ? `${urlBase}${latestTag}` : null;

  _reportAvailability(updateAvailable, currentVersion, latestVersion);

  return { updateAvailable, currentVersion, latestVersion, releaseUrl, repoRoot: _repoRoot, checkedAt, checkOk: true };
}

/**
 * Check for updates by fetching git remote tags, synchronously.
 *
 * Retained as the synchronous form for ONE remaining caller that needs an answer
 * inline: `update-applier`'s pre-flight guard. The periodic timer used to be the
 * other, and no longer is — it measures through `checkForUpdateAsync`, which is
 * what let its interval be shortened.
 *
 * Request handlers must use `refreshIfStale` instead — this blocks the event
 * loop for as long as the network takes, up to the 15s timeout. The one
 * surviving caller runs in a process of its own (`lib/update-runner.js`).
 *
 * @returns {{ updateAvailable: boolean, currentVersion: string|null, latestVersion: string|null, releaseUrl: string|null, repoRoot: string, checkedAt: string, checkOk: boolean }}
 */
function checkForUpdate() {
  const currentVersion = _internal.currentVersion();
  const checkedAt = new Date().toISOString();

  // Reported on BOTH outcomes, not only the failure: the readable path is what
  // clears the latch, so a recovery is visible instead of the first unreadable
  // measurement silencing the warning for the life of the process.
  _reportVersionRead(currentVersion);
  if (!currentVersion) {
    _cache = _buildStatus(null, null, checkedAt);
    return _cache;
  }

  let output = null;
  let failure = null;
  try {
    output = _internal.lsRemoteSync();
  } catch (err) { // prawduct:allow prawduct/broad-except -- offline, missing git, timeout and non-zero exit are one fact here: the remote could not be measured. Recorded, then reported as checkOk:false.
    failure = err;
  }
  // Outside the try on purpose: the waiver above covers exactly one thing — the
  // remote could not be measured — and reporting inside it would let a fault in
  // the reporter be swallowed as though the network had failed. This is
  // `update-applier`'s pre-flight path, so that distinction is the difference
  // between "no update available" and "could not tell". See
  // `_reportCheckOutcome` for why the transition warns and the repeat does not.
  _reportCheckOutcome(failure);

  _cache = _buildStatus(currentVersion, output, checkedAt);
  return _cache;
}

/**
 * Check for updates without blocking the event loop.
 *
 * Same measurement as `checkForUpdate`, over {@link _queryRemoteTags} instead of `execSync`.
 * This is the form anything request-triggered must use: the server is
 * single-threaded, so a synchronous `git ls-remote` on a slow or flaky network
 * would stall every other request — terminal websockets included — for up to
 * the full 15s timeout.
 *
 * @param {(status: object) => void} cb - Receives the fresh status; never called with an error
 * @returns {void}
 */
function checkForUpdateAsync(cb) {
  const currentVersion = _internal.currentVersion();
  const checkedAt = new Date().toISOString();

  _reportVersionRead(currentVersion);
  if (!currentVersion) {
    _cache = _buildStatus(null, null, checkedAt);
    return void cb(_cache);
  }

  _internal.lsRemote((err, stdout) => {
    // Reported on success as well as failure — the success is what clears the
    // latch, so a recovery is visible instead of the first failure silencing
    // the warning for the life of the process.
    _reportCheckOutcome(err || null);
    _cache = _buildStatus(currentVersion, err ? null : stdout, checkedAt);
    cb(_cache);
  });
}

/**
 * The staleness floor a refresh request should use.
 *
 * Pure, and exported, because it is the one place the operator-asked-for-it
 * distinction turns into a number — inline in a route handler an inverted
 * ternary would hand automatic checks the aggressive floor and operator
 * requests the lazy one, which is exactly backwards and invisible in review.
 *
 * @param {boolean} manual - True when the operator explicitly asked
 * @returns {number} Milliseconds
 */
function resolveRefreshFloor(manual) {
  return manual === true ? MANUAL_REFRESH_MIN_AGE_MS : AUTO_REFRESH_MIN_AGE_MS;
}

/**
 * Serve the cached status when it is fresh enough, otherwise measure again.
 *
 * The entry point for every event-driven check (dashboard load, tab refocus, the
 * operator asking). Two properties make it safe to call from a request handler:
 *
 * - **Throttled** — a cache younger than `maxAgeMs` is returned as-is, so a
 *   reload loop cannot turn into a `git ls-remote` loop.
 * - **Single-flight** — concurrent callers past the throttle share one check
 *   rather than each starting their own, so open tabs do not multiply network
 *   calls against `origin`.
 *
 * A cache with no `checkedAt` (never measured) is always stale regardless of
 * `maxAgeMs` — that is the state a freshly booted server sits in, and it is
 * precisely when an answer is most wanted. A `checkedAt` in the future (clock
 * skew) is likewise treated as stale rather than trusted.
 *
 * @param {number} maxAgeMs - Serve cache when it is younger than this
 * @param {(status: object, refreshed: boolean) => void} cb - Status, and whether it was re-measured
 * @returns {void}
 */
function refreshIfStale(maxAgeMs, cb) {
  const cached = _cache;
  if (cached && cached.checkedAt) {
    const age = Date.now() - Date.parse(cached.checkedAt);
    if (Number.isFinite(age) && age >= 0 && age < maxAgeMs) {
      return void cb(cached, false);
    }
  }

  if (_inFlight) {
    _inFlight.push(cb);
    return;
  }

  _inFlight = [cb];
  checkForUpdateAsync((status) => {
    const waiting = _inFlight || [];
    _inFlight = null;
    for (const fn of waiting) {
      // Isolated per waiter. These callbacks write HTTP responses, and writing
      // to a socket the client already closed throws — an unguarded loop would
      // abandon every remaining waiter mid-fan-out, and the server's
      // non-exiting uncaughtException handler would turn those into requests
      // that simply never answer.
      try {
        fn(status, true);
      } catch (err) { // prawduct:allow prawduct/broad-except -- one waiter's failure must not strand its siblings; logged with context
        log.warn('update-status waiter threw', { error: err.message });
      }
    }
  });
}

/**
 * Get the cached update status.
 * @returns {{ updateAvailable: boolean, currentVersion: string|null, latestVersion: string|null, releaseUrl: string|null, repoRoot: string, checkedAt: string|null, checkOk: boolean }}
 *   `checkedAt: null` with `checkOk: false` is the never-measured state every
 *   boot passes through — consumers must not render it as up-to-date.
 */
function getCachedStatus() {
  if (_cache) return _cache;
  return { updateAvailable: false, currentVersion: _internal.currentVersion(), latestVersion: null, releaseUrl: null, repoRoot: _repoRoot, checkedAt: null, checkOk: false };
}

/**
 * Take over a measurement the update process made, as if it had been made here.
 * @param {object|null} status - What that process's `getCachedStatus` answered.
 * @returns {void}
 */
function adoptStatus(status) {
  if (status && status.checkedAt) _cache = status;
}

// How often a running server re-checks for a release, and the freshness floor
// for the case nobody is looking — a page that IS open drives its own checks
// through `refreshIfStale`, which is both throttled and single-flight.
//
// Half an hour, down from four and from twenty-four before that. Each drop had
// the same cause: on a project that releases far more often than the interval
// assumed, a long-running server sat through most of a release's life without
// noticing it.
//
// Dropping it was only safe once `startChecker` stopped using the blocking form
// of the check. While each tick called `checkForUpdate`, the interval was
// load-bearing for LATENCY and not only for freshness — every tick could stall
// the single-threaded server, terminal websockets included, for up to the 15s
// `git ls-remote` timeout, so shortening it would have multiplied those stalls.
// It no longer does; see `startChecker`.
//
// Not shorter than this by default. With any page open the effective floor is
// already `AUTO_REFRESH_MIN_AGE_MS`, so a shorter interval buys freshness only
// for installs nobody is looking at, and spends every install's origin traffic
// to do it. An operator who wants it shorter sets `updateCheckIntervalMs`.
const DEFAULT_CHECK_INTERVAL_MS = 30 * 60 * 1000;

// Floor for an operator-supplied interval. Guards against a typo (a stray unit,
// a value in seconds) turning into a tight poll against origin.
const MIN_CHECK_INTERVAL_MS = 60 * 1000;

// How fresh a cached answer must be for an automatic event-driven check (page
// load, tab refocus) to accept it instead of measuring again. Set at the
// dashboard's existing status-poll cadence: often enough that a release is
// noticed within minutes of the operator looking at the page, rare enough that
// backgrounding and foregrounding a phone all afternoon is not a poll loop
// against origin.
const AUTO_REFRESH_MIN_AGE_MS = 5 * 60 * 1000;

// The same floor for an explicit operator request. Far shorter, because someone
// who deliberately asks "is there an update?" is owed a real measurement rather
// than a minutes-old recollection — this exists only so a double-tap cannot
// start two checks.
const MANUAL_REFRESH_MIN_AGE_MS = 10 * 1000;

// How long a failed origin lookup waits before it is attempted again. The same
// length as the automatic floor, so an unattended install pays at most one
// extra synchronous spawn per automatic cadence, but its own constant: this is
// also the bound on how soon the release-notes link returns once git recovers,
// and retuning the refresh floor must not silently move it. See
// `_getReleasesUrlBase`.
const ORIGIN_LOOKUP_BACKOFF_MS = 5 * 60 * 1000;

/**
 * Resolve the configured update-check interval to a usable value.
 *
 * Falls back to the default for anything missing, non-numeric, or below the
 * floor, rather than propagating it into `setInterval` — a malformed value there
 * would either poll origin continuously or (for `NaN`) silently degrade to a
 * timer that fires far more often than intended.
 *
 * @param {*} configured - Raw `config.updateCheckIntervalMs`
 * @returns {{ intervalMs: number, warning: string|null }} Resolved interval, and
 *   a reason string when the configured value was rejected (caller logs it —
 *   this stays pure so config regeneration can call it freely).
 */
function resolveCheckInterval(configured) {
  if (configured === undefined || configured === null) {
    return { intervalMs: DEFAULT_CHECK_INTERVAL_MS, warning: null };
  }
  if (typeof configured !== 'number' || !Number.isFinite(configured)) {
    return {
      intervalMs: DEFAULT_CHECK_INTERVAL_MS,
      warning: `updateCheckIntervalMs must be a number, got ${JSON.stringify(configured)}`
    };
  }
  if (configured < MIN_CHECK_INTERVAL_MS) {
    return {
      intervalMs: DEFAULT_CHECK_INTERVAL_MS,
      warning: `updateCheckIntervalMs ${configured}ms is below the ${MIN_CHECK_INTERVAL_MS}ms floor`
    };
  }
  return { intervalMs: configured, warning: null };
}

/**
 * Start the periodic update checker.
 * First check runs after initialDelayMs (default 60s), then every intervalMs
 * (default `DEFAULT_CHECK_INTERVAL_MS`).
 * @param {number} [intervalMs] - Check interval in ms; defaults to `DEFAULT_CHECK_INTERVAL_MS`
 * @param {number} [initialDelayMs=60000] - Delay before first check
 */
function startChecker(intervalMs, initialDelayMs) {
  stopChecker();
  const interval = intervalMs || DEFAULT_CHECK_INTERVAL_MS;
  const delay = typeof initialDelayMs === 'number' ? initialDelayMs : 60000;

  log.debug('Starting update checker', { intervalMs: interval, initialDelayMs: delay });

  // `checkForUpdateAsync`, never `checkForUpdate`. The synchronous form runs
  // `git ls-remote` through `execSync`, so on a slow or unreachable remote a
  // tick stalls the single-threaded server — every request, terminal websockets
  // included — for up to the full 15s timeout. A timer firing unattended is no
  // more entitled to block the loop than a request is, and this one fires on a
  // schedule nobody is watching. It is also what makes the interval free to
  // shorten: while this blocked, the interval was the only thing limiting how
  // often it could.
  //
  // The status routes take the same care. `update-applier`'s pre-flight guard
  // is the one caller that still measures synchronously, and it runs in a
  // process of its own (`lib/update-runner.js`).
  //
  // Deliberately NOT routed through `refreshIfStale(interval, ...)`, which would
  // otherwise be the tidier call. Its "serve the cache when younger than
  // maxAgeMs" test compares against a `checkedAt` stamped when the previous tick
  // STARTED, so at maxAgeMs === interval the comparison lands on its boundary
  // and a few milliseconds of timer drift decide whether a tick measures or
  // skips — a skip silently doubling the interval. This measures unconditionally
  // and leaves the throttling to the callers that need it.
  const tick = () => checkForUpdateAsync(() => {});

  // First check after delay, then periodic checks
  _timer = setTimeout(() => {
    tick();
    _timer = setInterval(tick, interval);
  }, delay);
}

/**
 * Stop the periodic update checker.
 */
function stopChecker() {
  if (_timer) {
    clearTimeout(_timer);
    clearInterval(_timer);
    _timer = null;
  }
}

/**
 * Reset internal state (for testing).
 */
function _reset() {
  stopChecker();
  _cache = null;
  // Callbacks queued behind an in-flight check would otherwise survive into the
  // next test and be resolved by its measurement.
  _inFlight = null;
  _releasesUrlBase = undefined;
  _releasesUrlBaseRetryAt = 0;
  // A latch left set would suppress the next test's first-failure warning, so a
  // test asserting the flood is fixed would pass even if the fix were removed.
  // Every latch in this module has that property, so every one is cleared here.
  _checkFailing = false;
  _reportedAvailable = null;
  _versionUnreadable = false;
}

module.exports = {
  checkForUpdate,
  checkForUpdateAsync,
  refreshIfStale,
  resolveRefreshFloor,
  getCachedStatus,
  adoptStatus,
  startChecker,
  stopChecker,
  _reset,
  AUTO_REFRESH_MIN_AGE_MS,
  MANUAL_REFRESH_MIN_AGE_MS,
  // Exposed for testing
  parseSemver,
  compareSemver,
  parseTagsOutput,
  findLatestVersion,
  resolveCheckInterval,
  DEFAULT_CHECK_INTERVAL_MS,
  MIN_CHECK_INTERVAL_MS,
  ORIGIN_LOOKUP_BACKOFF_MS,
  _getReleasesUrlBase,
  _lsRemoteOptions,
  _queryRemoteTags,
  _syncGitOptions,
  _syncGit,
  _parseGitHubRemote,
  _getCurrentVersion,
  _buildStatus,
  _internal
};
