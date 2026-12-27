'use strict';

/**
 * Behind-origin detection (#227) — is the local clone behind `origin/main`?
 *
 * The staleness chain has three layers. `lib/update-checker.js` watches for a
 * new *release tag* on GitHub; `lib/server-info.js` watches for the *running
 * process* lagging the on-disk checkout (#199). Between them sat a gap: a
 * commit lands on `main` upstream and nothing on the dashboard says so until
 * the next release, so an operator who does not watch the repo sits on an old
 * checkout without knowing it. This module closes that gap.
 *
 * `getRemoteCommitsAhead()` runs `git fetch --quiet origin` and then counts
 * `HEAD..origin/main`. It resolves to `0` — never rejects — when there is no
 * remote, the fetch fails (offline, no credentials), the branch is absent, or
 * git itself is missing: the banner is opt-in via a working remote, the same
 * no-git fallback #199 takes. `0` is reported as "nothing to say", not as a
 * proven fact, which is why the payload carries `checkedAt` alongside it.
 *
 * **Detached HEAD is skipped, not counted.** The self-updater leaves a healthy
 * install detached at a release tag (`lib/update-applier.js`), and a tag is
 * behind `main` for the whole release interval by construction. Counting there
 * would show the banner permanently on every non-developer install, telling
 * the operator to pull when the guarded *Update now* is the right path. So
 * HEAD is checked with `git symbolic-ref` first and, when it is not on a
 * branch, no fetch is made at all and the payload says `skipped:
 * 'detached-head'`.
 *
 * **Never synchronous.** The fetch is a network call to GitHub with a timeout
 * measured in seconds; `execSync` would stall the single-threaded server —
 * terminal websockets included — for that long. Every git call here goes
 * through `execFile`, and the dashboard route reads the cache without waiting.
 * The fetch runs with `GIT_TERMINAL_PROMPT=0` and ssh in batch mode so a
 * remote that wants credentials fails instead of waiting on a tty nobody has.
 *
 * **Cache + single-flight.** One measurement is kept in memory for
 * `CACHE_TTL_MS` (15 minutes). `snapshot()` returns it immediately and starts
 * at most one background refresh when it has expired, so N open dashboard tabs
 * polling `/api/server-info` cannot become N fetches against origin.
 *
 * **Opt-out.** The check is a periodic network call to GitHub, which an
 * operator on a metered or privacy-conscious connection may not want.
 * `config.behindOriginCheckEnabled: false` skips it entirely — no fetch is
 * ever started and the payload says `enabled: false` so the UI stays quiet.
 * The environment variable `TC_BEHIND_ORIGIN_DISABLED=1` does the same from
 * outside the config (CI, sandboxes, a test process that must not touch the
 * network or the developer's `.git`). See `docs/configuration-reference.md`.
 *
 * **Copy/paste + safe Pull (#1367, #1223).** `snapshot()` also carries
 * `repoRoot` and `pullCommand`, so the dashboard can show the exact command
 * an operator over SSH would otherwise have to construct by hand.
 * `canFastForwardPull(liveCheckout, behindOriginSnap)` answers whether a
 * fast-forward is provably safe right now (on `main`, strictly behind,
 * nothing ahead, clean tree) — true only in the branch case, which is also
 * the only case this module ever fetches for (see "Detached HEAD" above), so
 * showing the command here never contradicts the #730 guard that keeps a
 * raw pull away from a tagged install: a tagged install never reaches this
 * banner in the first place. `pullFastForward()` is the click-time action:
 * it re-verifies the same three conditions against a FRESH measurement
 * (never the cache, which can be up to `CACHE_TTL_MS` old) and only then
 * runs `git merge --ff-only`, which is itself a second, independent safety
 * net if the checkout changed in the gap between the check and the merge.
 *
 * @module lib/behind-origin
 */

const path = require('node:path');
const childProcess = require('node:child_process');
const { createLogger } = require('./logger');
const { redactRemoteOutput } = require('./remote-output');
const gitProbe = require('./git-probe');
const checkoutState = require('./checkout-state');
const { shellWord } = require('./shell-word');
const updateGate = require('./update-gate');

const log = createLogger('behind-origin');

const _repoRoot = path.resolve(__dirname, '..');

/** The copy/pasteable remedy (#1367) — fixed for the life of the process.
 * `shellWord` (#1399) is the one POSIX single-quote escaper under `lib/` —
 * double quotes alone would still let `/bin/sh` expand `$var`/backticks/`$()`. */
const PULL_COMMAND = `cd ${shellWord(_repoRoot)} && git pull`;

/** How long one measurement is served before a fresh fetch is started. */
const CACHE_TTL_MS = 15 * 60 * 1000;

/** Upper bound on one `git fetch` — a hung remote must not pin the slot. */
const FETCH_TIMEOUT_MS = 20000;
/** Upper bound on the local-only git calls (rev-list, symbolic-ref). */
const LOCAL_GIT_TIMEOUT_MS = 5000;

/** The upstream ref the local HEAD is compared against. */
const UPSTREAM_REF = 'origin/main';

/** Environment kill switch — any non-empty value other than `0` disables. */
const ENV_KILL_SWITCH = 'TC_BEHIND_ORIGIN_DISABLED';

/** Why nothing is fetched while an update is applied (#4207). */
const UPDATING_REASON = 'an update is being applied';

// { commitsAhead: number, skipped: string|null, checkedAt: string } — the
// last completed measurement.
let _cache = null;
// Promise of the one in-flight measurement, or null when idle.
let _inFlight = null;

/**
 * Why the default git seam must not spawn anything, or null when it may.
 * A process under Node's test runner (`NODE_TEST_CONTEXT` is set for every
 * file it runs) is the case this exists for: eight unstubbed route tests were
 * each spawning a real `git fetch origin` into the developer's checkout.
 *
 * @returns {string|null}
 */
function _spawnBlockedReason() {
  return gitProbe.spawnBlockedReason();
}

/**
 * Options for the network-bound fetch. `GIT_TERMINAL_PROMPT=0` makes an HTTPS
 * remote that wants credentials fail at once instead of prompting; ssh batch
 * mode does the same for an SSH remote. Neither prompt could be answered — the
 * server has no tty — so without these the fetch would hang until its timeout
 * on every tick. Built by a function so a test can pin the timeout.
 *
 * @returns {import('node:child_process').ExecFileOptions}
 */
function _fetchOptions() {
  return {
    cwd: _repoRoot,
    timeout: FETCH_TIMEOUT_MS,
    encoding: 'utf8',
    env: gitProbe.callEnv(true)
  };
}

/**
 * Options for the local-only git calls.
 * @returns {import('node:child_process').ExecFileOptions}
 */
function _localOptions() {
  return { cwd: _repoRoot, timeout: LOCAL_GIT_TIMEOUT_MS, encoding: 'utf8' };
}

/**
 * Run one git command through the injectable `execFile`, refusing to spawn
 * when the environment says so. argv form — nothing is parsed by a shell.
 *
 * @param {string[]} args - git arguments.
 * @param {object} options - execFile options.
 * @param {(err: Error|null, stdout?: string) => void} cb
 */
function _git(args, options, cb) {
  const blocked = _spawnBlockedReason();
  if (blocked) {
    return void setImmediate(() => cb(new Error(`git spawn blocked: ${blocked}`)));
  }
  _internal.execFile('git', args, options, cb);
}

/**
 * Seam for the git calls, so tests drive every branch without a remote.
 * `execFile` is the lowest injection point (used to pin the options); the
 * three named calls sit above it for tests that only care about outcomes.
 */
const _internal = {
  execFile: childProcess.execFile,
  gitSymbolicRef: (cb) => _git(['symbolic-ref', '-q', 'HEAD'], _localOptions(), cb),
  gitFetch: (cb) => _git(['fetch', '--quiet', 'origin'], _fetchOptions(), cb),
  gitRevList: (cb) => _git(['rev-list', `HEAD..${UPSTREAM_REF}`, '--count'], _localOptions(), cb),
  gitMerge: (cb) => _git(['merge', '--ff-only', UPSTREAM_REF], _localOptions(), cb),
  measureCheckout: (dir) => checkoutState.measure(dir),
  refreshCheckout: (dir) => checkoutState.refresh(dir),
  now: () => Date.now()
};

/**
 * Whether the environment kill switch is set. `0` and empty mean "not set",
 * so `TC_BEHIND_ORIGIN_DISABLED=0` reads the way an operator expects.
 *
 * @returns {boolean}
 */
function _envDisabled() {
  const v = process.env[ENV_KILL_SWITCH];
  return typeof v === 'string' && v.length > 0 && v !== '0';
}

/**
 * Whether the check is on for this install. Off when the environment kill
 * switch is set, or when config carries an explicit `false`. An absent config
 * key (an install predating the setting) and any non-boolean value leave the
 * default — on — in force, matching how `PATCH /api/config` refuses a
 * non-boolean rather than guessing at it.
 *
 * @param {object|null|undefined} config - Loaded global config.
 * @returns {boolean}
 */
function isCheckEnabled(config) {
  if (_envDisabled()) return false;
  return !(config && config.behindOriginCheckEnabled === false);
}

/**
 * Classify a `git symbolic-ref -q HEAD` failure. Exit status 1 is the
 * documented, silent answer for a detached HEAD. A missing binary or a
 * directory that is not a repository is the no-git opt-out. Anything else —
 * a timeout (the child is killed, so there is no exit status 1), a corrupt
 * repository — is a failure.
 *
 * @param {Error & {code?: number|string, killed?: boolean, stderr?: string}} err
 * @returns {'detached'|'no-git'|'failed'}
 */
function _symbolicRefFailure(err) {
  if (!err) return 'failed';
  if (gitProbe.isNoGit(err)) return 'no-git';
  if (err.code === 1 && !err.killed) return 'detached';
  return 'failed';
}

/**
 * Parse `git rev-list --count` output, or null when it is not a non-negative
 * integer. Garbage is not collapsed to 0: the caller reports it as an unknown
 * measurement, never as "nothing upstream", and the banner never renders it.
 *
 * @param {string|Buffer|null|undefined} out - Raw stdout.
 * @returns {number|null}
 */
function _parseCountStrict(out) {
  const s = String(out || '').trim();
  return /^\d+$/.test(s) ? Number(s) : null;
}

/**
 * One full measurement: is HEAD on a branch, fetch, count. Resolves — never
 * rejects — to `{commitsAhead, skipped}`; every failure is `commitsAhead: 0`
 * and a detached HEAD is `skipped: 'detached-head'` with no fetch made.
 * A failed step is logged at debug level only; it is the expected state of
 * an offline laptop, not a fault.
 *
 * `state` says which: `'measured'` (a fetch and count succeeded),
 * `'skipped'` (detached HEAD, no fetch made) or `'unknown'` (a step failed;
 * `reason` names it and `commitsAhead` is 0 only for older consumers).
 *
 * It counts as work in the checkout until it has ended, however it ends, so an
 * update of this server waits for a fetch that is under way. An update can also
 * be started by another process, which does not see that; so the fetch is not
 * started when one began since the measurement did (#4207).
 *
 * @returns {Promise<{commitsAhead: number, skipped: string|null, state: 'measured'|'skipped'|'unknown', reason: string|null}>}
 */
function measure() {
  const workDone = updateGate.beginWork();
  return new Promise((resolve) => {
    let settled = false;
    const done = (result, reason) => {
      if (settled) return;
      settled = true;
      if (reason) log.debug('behind-origin check yielded 0', { reason });
      resolve(result);
    };
    // A failed step still counts 0 so `commitsAhead` keeps its meaning for
    // older consumers, but `state: 'unknown'` and the reason say it was never
    // measured: a failed check must not read as "up to date" (#1678).
    const zero = (reason) => done({ commitsAhead: 0, skipped: null, state: 'unknown', reason }, reason);
    const call = (fn, onOk) => {
      try {
        fn((err, stdout) => onOk(err, stdout));
      } catch (err) {
        // The seam itself throwing (bad argv, spawn refused) must not escape —
        // the caller is a route handler that owns a response.
        zero(`git threw: ${redactRemoteOutput(err && err.message) || 'unknown'}`);
      }
    };
    call(_internal.gitSymbolicRef, (refErr) => {
      if (refErr) {
        // Every failure here skips the fetch, as before. What differs is what
        // the payload claims: `symbolic-ref -q` exits 1, silently, only on a
        // detached HEAD; no git or no repository is the designed opt-out; and
        // anything else (a timeout, a git error) is a check that did not run,
        // which must read as unknown rather than as a tagged install.
        const kind = _symbolicRefFailure(refErr);
        if (kind === 'detached') return done({ commitsAhead: 0, skipped: 'detached-head', state: 'skipped', reason: 'HEAD is not on a branch' });
        if (kind === 'no-git') return done({ commitsAhead: 0, skipped: 'no-git', state: 'skipped', reason: 'not a git checkout' });
        return zero(`branch check failed: ${redactRemoteOutput(String(refErr.message || refErr))}`);
      }
      if (updateGate.isUpdating()) return zero(UPDATING_REASON);
      call(_internal.gitFetch, (fetchErr) => {
        // `gitFetch` is the one call here that reaches origin, so its error can
        // echo a tokenised remote URL into this reason and the debug log.
        if (fetchErr) return zero(`fetch failed: ${redactRemoteOutput(String(fetchErr.message || fetchErr))}`);
        call(_internal.gitRevList, (revErr, stdout) => {
          if (revErr) return zero(`rev-list failed: ${redactRemoteOutput(String(revErr.message || revErr))}`);
          const n = _parseCountStrict(stdout);
          if (n === null) return zero('rev-list: unparseable output');
          done({ commitsAhead: n, skipped: null, state: 'measured', reason: null });
        });
      });
    });
  }).finally(workDone);
}

/**
 * Fetch `origin` and count the commits `origin/main` has that HEAD does not.
 *
 * Resolves to 0 — never rejects — on every failure: no remote configured,
 * fetch refused or timed out, `origin/main` absent after the fetch, git not
 * installed, unparseable output. Also 0 on a detached HEAD, where no fetch
 * is made (see `measure`).
 *
 * @returns {Promise<number>} Commits upstream that the local clone lacks.
 */
function getRemoteCommitsAhead() {
  return measure().then((r) => r.commitsAhead);
}

/**
 * Measure now, coalescing concurrent callers onto one in-flight measurement.
 * The cache is replaced only when the measurement completes. While an update is
 * applied nothing is fetched: two fetches on one repository can refuse each
 * other a ref, and the update's must not fail (#4207). Such a refusal is not
 * kept: the last answer stays, and the next call after the update measures.
 *
 * @returns {Promise<{commitsAhead: number, skipped: string|null, state: string, reason: string|null, checkedAt: string}>}
 */
function refresh() {
  if (_inFlight) return _inFlight;
  const notNow = { commitsAhead: 0, skipped: null, state: 'unknown', reason: UPDATING_REASON, checkedAt: null };
  if (updateGate.isUpdating()) return Promise.resolve(_cache || notNow);
  _inFlight = measure().then((r) => {
    _inFlight = null;
    if (r.reason === UPDATING_REASON) return _cache || notNow;
    _cache = { ...r, checkedAt: new Date(_internal.now()).toISOString() };
    return _cache;
  });
  return _inFlight;
}

/**
 * Whether the cached measurement is younger than `maxAgeMs`. A cache that
 * was never filled is always stale.
 *
 * @param {number} maxAgeMs
 * @returns {boolean}
 */
function _isFresh(maxAgeMs) {
  if (!_cache || !_cache.checkedAt) return false;
  return (_internal.now() - Date.parse(_cache.checkedAt)) < maxAgeMs;
}

/**
 * Serve the cache when it is younger than `maxAgeMs`, otherwise measure.
 *
 * @param {number} [maxAgeMs=CACHE_TTL_MS]
 * @returns {Promise<{commitsAhead: number, skipped: string|null, checkedAt: string}>}
 */
function refreshIfStale(maxAgeMs = CACHE_TTL_MS) {
  if (_isFresh(maxAgeMs)) return Promise.resolve(_cache);
  return refresh();
}

/**
 * The payload `/api/server-info` carries. Returns the cached answer at once
 * and — when the check is enabled and the cache has expired — starts one
 * background refresh so the *next* poll sees the fresh number. The route
 * never waits on the network.
 *
 * Disabled installs get `{enabled: false, commitsAhead: 0, ...}` and no fetch
 * is started: the flag is the operator's word that this machine should not
 * call out, so a stale cache does not override it.
 *
 * `checkedAt: null` with `enabled: true` means "not measured yet" (the window
 * right after boot); `skipped: 'detached-head'` means HEAD is on a tag, not
 * a branch, so nothing was counted. The UI treats both like 0 — nothing to
 * say.
 *
 * `state` is the honest reading of the count (#1678): `'measured'`,
 * `'skipped'`, `'unknown'` (the last attempt failed — `commitsAhead: 0` then
 * means "not measured", never "up to date"), `'pending'` (never measured) or
 * `'disabled'`. `checkedAt` is when the last attempt finished, successful or
 * not; only a `'measured'` state makes it the time origin was last observed.
 *
 * @param {object|null|undefined} config - Loaded global config.
 * @returns {{enabled: boolean, commitsAhead: number, skipped: string|null, checkedAt: string|null,
 *   state: 'measured'|'skipped'|'unknown'|'pending'|'disabled', reason: string|null}}
 */
function snapshot(config) {
  if (!isCheckEnabled(config)) {
    return {
      enabled: false, commitsAhead: 0, skipped: null, checkedAt: null, state: 'disabled', reason: 'check turned off',
      repoRoot: _repoRoot, pullCommand: PULL_COMMAND
    };
  }
  if (!_isFresh(CACHE_TTL_MS)) {
    // Fire-and-forget: `refresh` never rejects, so nothing is left unhandled.
    refresh();
  }
  return {
    enabled: true,
    commitsAhead: _cache ? _cache.commitsAhead : 0,
    skipped: _cache ? _cache.skipped : null,
    checkedAt: _cache ? _cache.checkedAt : null,
    state: _cache ? _cache.state : 'pending',
    reason: _cache ? _cache.reason : 'not measured yet',
    repoRoot: _repoRoot,
    pullCommand: PULL_COMMAND
  };
}

/**
 * Whether a measured checkout (`lib/checkout-state.js`'s shape) is, right
 * now, provably safe to fast-forward — on branch `main` (never detached),
 * strictly behind `origin/main` with nothing ahead, and a completely clean
 * tree — and, if not, why. The ONE place this four-condition chain is
 * written: {@link canFastForwardPull} (render-time, from a cached poll) and
 * {@link pullFastForward} (click-time, from a fresh measurement) both read
 * it through this single function, so the boolean and its reason can never
 * drift apart from being edited in only one of two copies.
 *
 * @param {object|null|undefined} c - A `lib/checkout-state.js` payload.
 * @returns {{safe: boolean, reason: string|null}}
 */
function _fastForwardSafety(c) {
  if (!c || c.state !== 'measured') return { safe: false, reason: 'the checkout state could not be read' };
  if (c.detached !== false || c.branch !== 'main') return { safe: false, reason: 'HEAD is not on branch main' };
  if (c.relation !== 'behind' || !(typeof c.behind === 'number' && c.behind > 0) || c.ahead !== 0) {
    return { safe: false, reason: 'not strictly behind origin/main' };
  }
  if (!(c.dirtyTracked === 0 && c.untracked === 0)) return { safe: false, reason: 'the working tree is not clean' };
  return { safe: true, reason: null };
}

/**
 * Whether the Pull button (#1223) should render. `true` only when the
 * behind-origin check is enabled (an operator who turned it off gets no
 * action derived from it) AND the checkout is provably safe to fast-forward.
 * This reads the CACHED `liveCheckout`/`behindOrigin` a poll already carries
 * — the click-time route re-verifies fresh (see `pullFastForward`), so a
 * stale "yes" here only ever costs a 409, never an unsafe merge.
 *
 * @param {object|null|undefined} liveCheckout - `lib/checkout-state.js`'s payload.
 * @param {{enabled?: boolean}|null|undefined} behindOriginSnap - `snapshot()`'s payload.
 * @returns {boolean}
 */
function canFastForwardPull(liveCheckout, behindOriginSnap) {
  if (!behindOriginSnap || behindOriginSnap.enabled === false) return false;
  return _fastForwardSafety(liveCheckout).safe;
}

/**
 * The click-time action (#1223): fast-forward HEAD to `origin/main` when,
 * and only when, it is provably safe right now. Resolves — never rejects —
 * to `{ok: true, code: null, error: null, fromSha, toSha}` or
 * `{ok: false, code, error, fromSha: null, toSha: null}`, the same shape
 * `lib/update-applier.js`'s `applyUpdate` uses, so the route that calls this
 * translates both the same way.
 *
 * The precondition check reads a FRESH measurement, never either module's
 * cache: `/api/server-info`'s poll that showed the button can be minutes
 * old, long enough for the tree to have gone dirty or a commit to have
 * landed since. `git merge --ff-only` is a second, independent net even
 * past that: if the checkout changed again in the gap between this check
 * and the merge, the merge itself refuses rather than creating a merge
 * commit.
 *
 * @returns {Promise<{ok: boolean, code: string|null, error: string|null, fromSha: string|null, toSha: string|null}>}
 */
function pullFastForward() {
  return Promise.resolve()
    .then(() => _internal.measureCheckout(_repoRoot))
    .catch((err) => ({ state: 'unknown', reason: `checkout measurement threw: ${redactRemoteOutput(err && err.message) || 'unknown'}` }))
    .then((fresh) => {
      const safety = _fastForwardSafety(fresh);
      if (!safety.safe) {
        return { ok: false, code: 'PULL_NOT_SAFE', error: safety.reason, fromSha: null, toSha: null };
      }
      const fromSha = fresh.headSha || null;
      return new Promise((resolve) => {
        _internal.gitMerge((err) => {
          if (err) {
            const code = gitProbe.isNoGit(err) ? 'GIT_ERROR' : 'MERGE_FAILED';
            const safe = redactRemoteOutput(String(err.message || err));
            log.warn('Pull fast-forward failed', { code, error: safe, fromSha });
            return resolve({ ok: false, code, error: safe, fromSha, toSha: null });
          }
          Promise.all([refresh(), Promise.resolve(_internal.refreshCheckout(_repoRoot))]).then(([, after]) => {
            resolve({ ok: true, code: null, error: null, fromSha, toSha: (after && after.headSha) || null });
          });
        });
      });
    });
}

/**
 * Reset module state (tests only).
 */
function _reset() {
  _cache = null;
  _inFlight = null;
}

module.exports = {
  getRemoteCommitsAhead,
  measure,
  refresh,
  refreshIfStale,
  snapshot,
  isCheckEnabled,
  canFastForwardPull,
  pullFastForward,
  CACHE_TTL_MS,
  FETCH_TIMEOUT_MS,
  LOCAL_GIT_TIMEOUT_MS,
  UPSTREAM_REF,
  ENV_KILL_SWITCH,
  PULL_COMMAND,
  _internal,
  _spawnBlockedReason,
  _reset
};
