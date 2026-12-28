'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execSync, execFile, execFileSync } = require('node:child_process');
const { createLogger } = require('./logger');
const { wasTimedOut } = require('./exec-timeout');
const { createConditionLog } = require('./condition-log');
const serverInfo = require('./server-info');
const { LAUNCH_IDENTITY_KEYS, undecidedIdentityKeys } = require('./launch-identity');
const tangleclawHome = require('./tangleclaw-home');
const { shellWord } = require('./shell-word');
const tccFolders = require('./tcc-folders');

const log = createLogger('tmux');

// The listing runs once per `GET /api/projects`, which the dashboard polls every
// ten seconds for as long as a tab is open. A wedge does not un-wedge between
// polls, so reporting it on every failure means an error line every ten seconds,
// forever — and the wedge is exactly when an operator reads the log.
const conditionLog = createConditionLog(log);

// One tmux SERVER, so one key: the condition is "the server did not answer",
// not "this caller did not get an answer". Keying per call would restore the
// flood through the back door, since each poll is a new call.
const TMUX_UNREACHABLE = 'tmux-list-sessions-unreachable';

const SESSION_NAME_REGEX = /^[a-zA-Z0-9_-]+$/;
const DEFAULT_TIMEOUT = 5000;

// Node's own default (1 MiB for `execSync`, historically 1 MiB for `execFile`
// too before maxBuffer was explicitly set here) is well under a long-lived
// session's real scrollback: a `capture-pane -S - -E -` full-history read on a
// session that has been open for hours routinely exceeds it (#3628). 20 MiB
// comfortably covers the >4 MiB scrollback the issue was filed against, while
// still being bounded — `capturePane`'s own tail fallback below is what
// degrades deterministically on the sessions large enough to blow even this.
const DEFAULT_MAX_BUFFER = 20 * 1024 * 1024;

// Last-resort bound when even `DEFAULT_MAX_BUFFER` overflows on a full-history
// capture (#3628): re-capture just the most recent N lines instead of the
// whole scrollback. Large enough to still carry a completion marker that's
// usually near the end of the pane, small enough that the retry's own output
// cannot plausibly overflow `DEFAULT_MAX_BUFFER` itself.
const CAPTURE_TAIL_FALLBACK_LINES = 20000;
/** Suppress repeated subprocess churn for the same stale pinned pane (#3771). */
const VISIBLE_PANE_FAILURE_BACKOFF_MS = 1000;
const visiblePaneFailures = new Map();

/**
 * Whether a child-process error means the command's OUTPUT exceeded
 * `maxBuffer`, not that it timed out.
 *
 * Checked ahead of `wasTimedOut` at every call site in this file, because the
 * synchronous shape collides with a timeout by coincidence: `execSync` kills
 * the child with the SAME `SIGTERM` on a buffer overflow as it does on our
 * own timeout, so `wasTimedOut`'s own `signal === 'SIGTERM'` fallback would
 * otherwise misclassify a buffer overflow as a timeout (#3628 — a long-lived
 * tmux pane's `capture-pane -S - -E -` output overflowing the 1 MiB default
 * `execSync` `maxBuffer` was logged and surfaced as "tmux command timed out",
 * not as what it actually was).
 *
 * Verified empirically against this Node version, not assumed from docs — the
 * two APIs report the overflow through entirely different shapes:
 *   `execSync` / `execFileSync` — throws with `code: 'ENOBUFS'`,
 *     `signal: 'SIGTERM'` (indistinguishable from a timeout without this check).
 *   `exec` / `execFile` (async) — the callback error carries
 *     `code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'`, with `killed`/`signal` both
 *     `undefined` (does not collide with a timeout, but had no name of its own).
 *
 * Also true for `tcBufferExceeded: true` — the tag `_exec`/`_execAsync`
 * themselves set when THEY are the ones who caught one of the two raw shapes
 * above and re-threw a named error instead of the raw one: a caller one level
 * up (`capturePane`'s own catch, reading what `_exec` threw) sees only the
 * re-thrown error, never the original `err.code`, so without this a check one
 * layer removed from the raw `child_process` call would silently never match.
 *
 * @param {Error|null|undefined} err - Error thrown by, or handed to, a
 *   `child_process` call (or re-thrown by `_exec`/`_execAsync`).
 * @returns {boolean} True when the command's own output overran `maxBuffer`.
 */
function _wasBufferExceeded(err) {
  if (!err) return false;
  return err.code === 'ENOBUFS' || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || err.tcBufferExceeded === true;
}

/**
 * Default window geometry for a newly created session with no attached
 * client (#3167): tmux falls back to 80x24 in that case, which chops TUI
 * output — a wide engine pane, or a `capturePane` read, both want more.
 * @type {number}
 */
const DEFAULT_TMUX_COLS = 200;
/** @type {number} */
const DEFAULT_TMUX_ROWS = 50;
/**
 * Below this column width, {@link ensureMinWindowWidth} resizes a session's
 * window back up to {@link DEFAULT_TMUX_COLS}/{@link DEFAULT_TMUX_ROWS} — a
 * narrow mobile/browser client (45x9, 80x24) can shrink the window merely by
 * attaching, and tmux never grows it back on its own once that client
 * detaches. The Classic page asks for all {@link DEFAULT_TMUX_COLS} columns
 * when it has room for fewer than this (`applyTerminalLayout`).
 * @type {number}
 */
const MIN_TMUX_COLS = 120;

// The word that marks a status bar as one TangleClaw wrote. `refreshStatusBars`
// re-stamps only bars carrying it, so a tmux session started by hand — which
// `listSessions()` returns alongside ours — never gets branded by us.
const STATUS_BRAND = 'TangleClaw';

/**
 * Convert a project name to a tmux-safe session name.
 * Replaces spaces with hyphens and strips characters not in [a-zA-Z0-9_-].
 * @param {string} name - Project name
 * @returns {string}
 */
function toSessionName(name) {
  return name.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9_-]/g, '');
}

/**
 * Validate a tmux session name.
 * @param {string} name - Session name to validate
 * @returns {boolean}
 */
function isValidSessionName(name) {
  if (!name || typeof name !== 'string') return false;
  if (name.length > 128) return false;
  return SESSION_NAME_REGEX.test(name);
}

/**
 * The child env every tmux invocation in this file runs with: a copy of
 * `process.env` with `TMUX` removed.
 *
 * `TMUX` (`<socket-path>,<pid>,<session-id>`) is how a tmux CLIENT resolves
 * which server to talk to when no `-L`/`-S` socket flag is given -- it is
 * set on every pane this Node process might itself be running inside. A
 * default-socket call (no `-L`) made from inside a non-default server, e.g.
 * `tangleclaw-tcc-authorized`, would otherwise silently redirect to THAT
 * socket instead of the default one, so `probeSession`/`killSession`/
 * `createSession` would target the wrong tmux server (#3130). Stripping it
 * unconditionally is safe for `-L`-targeted calls too: an explicit `-L`
 * always outranks `$TMUX`, so removing the var changes nothing for them.
 * @returns {object}
 */
function _defaultChildEnv() {
  const env = { ...process.env };
  delete env.TMUX;
  return env;
}

/**
 * Execute a tmux command with timeout protection.
 * @param {string} command - Shell command to run
 * @param {object} [options] - Options
 * @param {number} [options.timeout] - Timeout in ms (default 5000)
 * @param {number} [options.maxBuffer] - Max stdout bytes (default {@link DEFAULT_MAX_BUFFER}); throws with `tcBufferExceeded: true` when exceeded (#3628)
 * @returns {string} - stdout output
 */
function _exec(command, options = {}) {
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  const maxBuffer = options.maxBuffer || DEFAULT_MAX_BUFFER;
  try {
    // `keepStderr`: what tmux complains about goes to the caller in the error, and not to the server's own stderr too.
    return execSync(command, { timeout, maxBuffer, encoding: 'utf8', env: _defaultChildEnv(), ...(options.keepStderr ? { stdio: 'pipe' } : {}) }).trim();
  } catch (err) {
    // Checked AHEAD of `wasTimedOut`: `execSync` kills the child with the same
    // `SIGTERM` on a buffer overflow as it does on our own timeout, so
    // `wasTimedOut`'s signal-based fallback would otherwise misclassify an
    // oversized capture as "timed out" (#3628 — that is exactly what made a
    // long-lived session's capture silently come back empty instead of naming
    // the real cause).
    if (_wasBufferExceeded(err)) {
      throw Object.assign(new Error(`tmux command output exceeded maxBuffer (${maxBuffer} bytes)`),
        { tcBufferExceeded: true, maxBuffer });
    }
    // `wasTimedOut`, not `err.killed`: `execSync` never sets that flag on the
    // error it throws, so this branch existed and had never once run — a wedged
    // tmux server produced no timeout log at all (#894).
    if (wasTimedOut(err)) {
      log.error('tmux command timed out', { command, timeout });
      // Flagged, because this throw REPLACES the error `wasTimedOut` can read:
      // a caller that needs to tell "tmux said no" from "tmux said nothing"
      // cannot re-derive it from a message string. `tcTimedOut` is the name the
      // scanner already uses for the same distinction (`lib/dir-scanner.js`).
      throw Object.assign(new Error(`tmux command timed out after ${timeout}ms`),
        { tcTimedOut: true });
    }
    throw err;
  }
}

/**
 * List all tmux sessions.
 * @returns {{ name: string, windows: number, created: string, attached: boolean }[]}
 */
function listSessions() {
  try {
    const output = _exec('tmux list-sessions -F "#{session_name}|#{session_windows}|#{session_created}|#{session_attached}" 2>/dev/null');
    if (!output) return [];
    return output.split('\n').filter(Boolean).map((line) => {
      const [name, windows, created, attached] = line.split('|');
      return {
        name,
        windows: parseInt(windows, 10) || 1,
        created: created || '',
        attached: attached === '1'
      };
    });
  } catch {
    return [];
  }
}

/**
 * Read every live session name in ONE invocation, asynchronously.
 *
 * `-F '#{session_name}'` alone, rather than the `|`-joined format `listSessions`
 * uses: one field has no delimiter to mis-split, so a session someone else
 * created whose name contains a `|` cannot be truncated into a name that
 * collides with one of ours. Run through `execFile` with an argv rather than a
 * shell string for the same reason — nothing here is re-parsed.
 *
 * NEVER REJECTS, and it never reports an absence it did not observe. Three
 * outcomes reach the caller, not two: tmux listed the live names, tmux told us
 * there is nothing live, or tmux did not answer at all. The third used to be
 * folded into the second — an unknown wearing a fact's clothes, which made a
 * wedged server report every running session as dead across the whole fleet
 * view (#94/#144/#380 record this install reaching exactly that state).
 *
 * ONLY A STOP WE CAUSED IS AN UNKNOWN. A tmux that replied — including the
 * exit-1 `no server running` that is the ordinary state of a machine with no
 * sessions, and a missing `tmux` binary — told us something, and that something
 * is "nothing is live". Calling every failure unknown would invert the bug
 * rather than fix it: after a reboot, every stale `active` row would sit at
 * unknown forever on every machine where tmux is simply not running. `git`
 * draws the same line with `weStopped` (`lib/git.js`).
 *
 * @param {Function} execFn - `execFile`-shaped runner.
 * @param {number} timeout - Milliseconds before the invocation is killed.
 * @returns {Promise<{names: Set<string>, answered: boolean, cause: string|null}>}
 *   `answered: false` means the set says nothing about what is live.
 */
function _readSessionNames(execFn, timeout) {
  return new Promise((resolve) => {
    execFn('tmux', ['list-sessions', '-F', '#{session_name}'],
      { timeout, encoding: 'utf8', env: _defaultChildEnv() }, (err, stdout) => {
        if (err) {
          // A timeout is worth saying out loud; "no server running" is the
          // ordinary state of a machine with no sessions and would be noise.
          if (wasTimedOut(err)) {
            conditionLog.report(TMUX_UNREACHABLE, 'error',
              'tmux session listing timed out — no session\'s liveness can be '
              + 'established from this read', { timeout });
            resolve({ names: new Set(), answered: false, cause: 'read-timed-out' });
            return;
          }
          // tmux ANSWERED — including the exit-1 "no server running" that is the
          // ordinary state of a machine with no sessions. Whatever it says, a
          // server that replies is not a wedged one, so the next wedge is a new
          // incident and has to be loud again.
          conditionLog.resolved(TMUX_UNREACHABLE);
          resolve({ names: new Set(), answered: true, cause: null });
          return;
        }
        conditionLog.resolved(TMUX_UNREACHABLE);
        const names = new Set();
        for (const line of String(stdout || '').split('\n')) {
          const name = line.trim();
          if (name) names.add(name);
        }
        resolve({ names, answered: true, cause: null });
      });
  });
}

/**
 * A single-flight, lazily-loaded snapshot of the live session names.
 *
 * Exists because liveness used to be asked one project at a time: enriching a
 * fleet ran `tmux has-session` once per project, on the event loop, each with
 * its own 5s cap — so the honest worst case scaled with the project count while
 * the answer for all of them fits in one invocation.
 *
 * Lazy AND memoised, both load-bearing. Lazy: a fleet whose projects have no
 * sessions at all must still cost nothing, so nothing is spawned until someone
 * asks. Memoised on the PROMISE rather than the result: the callers run
 * concurrently under `Promise.all`, so caching only the settled value would let
 * every one of them miss and spawn before the first reply landed — N spawns
 * again, from a cache that looks like it works.
 *
 * Deliberately one-shot, with no expiry. A snapshot is meant to answer one
 * list, and its holder throws it away; a long-lived cache here would hand
 * stale liveness to callers that kill and type into sessions.
 *
 * `get()` resolves the whole VERDICT — `{ names, answered, cause }` — not a bare
 * set, so a caller cannot read "this name is not in the set" without also being
 * told whether tmux answered at all. That is the shape, rather than a set plus
 * a second accessor, because the failure being prevented is precisely reading
 * one without the other.
 *
 * @param {object} [options] - Options.
 * @param {Function} [options.execFn] - Injected `execFile` (tests).
 * @param {number} [options.timeout] - Milliseconds before the invocation is killed.
 * @returns {{ get: () => Promise<{names: Set<string>, answered: boolean, cause: string|null}> }}
 */
function createSessionNameSnapshot(options = {}) {
  const execFn = options.execFn || execFile;
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  let pending = null;
  return {
    get() {
      if (!pending) pending = _readSessionNames(execFn, timeout);
      return pending;
    }
  };
}

/**
 * Check if a tmux session exists.
 *
 * Matches the name EXACTLY: a live `Foo-Bar` does not make `hasSession('Foo')`
 * true. Callers rely on this to decide whether to kill, adopt, or type into a
 * session, so a near-miss must read as absent (see `_target`).
 *
 * Deliberately uncached and synchronous. Its callers kill, adopt and type into
 * the session they are asking about, so an answer that was true a moment ago is
 * not good enough — `createSessionNameSnapshot` is for the read-only fleet view,
 * this is for acting on one session.
 *
 * FALSE MEANS "not confirmed live", which is the right answer for a caller about
 * to act on a pane and the wrong one for a caller about to RECORD that the pane
 * is gone — a tmux that did not answer would have a live session written off as
 * crashed. Anything that persists or refuses on the strength of the answer must
 * use `probeSession` and check `answered` first.
 *
 * @param {string} name - Session name
 * @param {object} [options] - Passed through to the exec (`timeout`).
 * @returns {boolean}
 */
function hasSession(name, options) {
  return probeSession(name, options).live;
}

/**
 * Ask whether one session is live, and whether tmux answered at all.
 *
 * The same question `hasSession` asks, with the third outcome kept instead of
 * flattened: a wedged tmux server (#94/#144/#380) makes every probe fail, and a
 * caller that treats that failure as "the pane is gone" writes a fact nobody
 * established. `createSessionNameSnapshot` draws the same distinction for the
 * whole fleet at once; this is the single-session form, for callers that need
 * an answer about a specific pane right now.
 *
 * `answered: true` with `live: false` is a real negative — tmux ran and said the
 * session is not there. Only a read our own timeout stopped is unknown; the
 * asymmetry, and why widening it would invert the bug, is argued at
 * `_readSessionNames`.
 *
 * @param {string} name - Session name
 * @param {object} [options] - Passed through to the exec.
 * @param {number} [options.timeout] - Milliseconds before the probe is killed.
 *   The same injection seam `createSessionNameSnapshot` takes, and for the same
 *   reason: the unanswered branch can only be driven by a probe that really is
 *   killed, and a test cannot wait out the default cap to see it.
 * @param {boolean} [options.strict] - Take only tmux's own "it is not there" for an absence ({@link _failedStrictProbe})
 * @returns {{live: boolean, answered: boolean, cause: string|null, noTmux?: boolean}}
 */
function probeSession(name, options = {}) {
  let result;
  try {
    const command = `tmux has-session -t ${_target(name)}`;
    if (options.strict) _exec(command, { ...options, keepStderr: true });
    else _exec(`${command} 2>/dev/null`, options);
    result = { live: true, answered: true, cause: null };
  } catch (err) {
    if (err && err.tcTimedOut) result = { live: false, answered: false, cause: 'read-timed-out' };
    else result = options.strict ? _failedStrictProbe(err) : { live: false, answered: true, cause: null };
  }
  if (options.recoverTcc === true && result.answered && !result.live) {
    return probeSessionWithTccRecovery(name, { ...options, recoverTcc: false });
  }
  return result;
}

/**
 * What a strict probe makes of a `has-session` that failed. The exit code does
 * not say: tmux ends with 1 for a session that is not there, for a server it
 * lost while asking, and for one that speaks another protocol version. So only
 * tmux's own words for "not there" are an absence. After any other failure
 * nobody knows, and nothing may be recorded or refused on the strength of it.
 *
 * The words are read from stderr alone. The error's message holds the command
 * too, and with it the session's name, which could be any of them.
 * @param {Error} err - From a blocking call (`status`) or one in the background (`code`), with tmux's `stderr`
 * @returns {{live: false, answered: boolean, cause: string|null, noTmux?: boolean}} `noTmux` when there is no such
 *   program, so that no pane can be there either; the other ways it cannot be started say nothing about panes
 */
function _failedStrictProbe(err) {
  // 127 is the shell's word for a program it cannot find; ENOENT is Node's.
  const exit = typeof err.status === 'number' ? err.status : err.code;
  const noTmux = exit === 127 || exit === 'ENOENT';
  if (noTmux || typeof exit !== 'number') return { live: false, answered: false, cause: 'probe-failed', noTmux };
  return _ABSENT_TCC_SESSION_RE.test(String(err.stderr || ''))
    ? { live: false, answered: true, cause: null }
    : { live: false, answered: false, cause: 'tmux-failed', noTmux };
}

/** Environment variable names `readSessionEnv` will ask tmux about. */
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Read one variable from a session's tmux environment.
 *
 * `new-session -e KEY=VALUE` records the variable in the session environment
 * as well as passing it to the launch command, so this reads back what a pane
 * was started with, for as long as the session lives, across TangleClaw
 * restarts.
 *
 * Three-state, like {@link probeSession}: `answered: false` means tmux said
 * nothing (timed out), which is not the same as "no value". A caller that makes
 * an access decision on this must refuse on `answered: false`. Any other
 * failure (no such session, no tmux server, the variable unset) is an answer:
 * there is no value.
 *
 * @param {string} name - Session name, matched exactly
 * @param {string} key - Variable name (upper-case shell identifier)
 * @param {object} [options] - Passed through to the exec.
 * @param {number} [options.timeout] - Milliseconds before the read is killed.
 * @returns {{value: string|null, answered: boolean, cause: string|null}}
 */
function readSessionEnv(name, key, options = {}) {
  if (!ENV_KEY_RE.test(String(key))) {
    throw new Error(`Invalid environment variable name: "${key}"`);
  }
  let out;
  try {
    out = _exec(`tmux show-environment -t ${_target(name)} ${key} 2>/dev/null`, options);
  } catch (err) {
    if (err && err.tcTimedOut) return { value: null, answered: false, cause: 'read-timed-out' };
    return { value: null, answered: true, cause: null };
  }
  // `KEY=value` when set; `-KEY` when the session marks it removed.
  const prefix = `${key}=`;
  const value = out.startsWith(prefix) ? out.slice(prefix.length) : null;
  return { value: value === '' ? null : value, answered: true, cause: null };
}

/**
 * The launch identity variables a `tmux show-environment` listing gives a value.
 *
 * Names only, and only names from {@link LAUNCH_IDENTITY_KEYS}: a launch id is
 * what the server accepts as a caller's binding, so its value is dropped here,
 * where the listing is read, and nothing downstream can log or serve it. An
 * empty value is not counted: a pane that inherits it reads the same as one
 * that inherits nothing. `-KEY` is tmux's mark for a variable it removes.
 * @param {string} text - The listing, one `KEY=value` or `-KEY` per line
 * @returns {string[]} The keys found, in {@link LAUNCH_IDENTITY_KEYS} order
 */
function _identityKeysIn(text) {
  const found = new Set();
  for (const line of String(text || '').split('\n')) {
    const at = line.indexOf('=');
    if (at <= 0 || at === line.length - 1) continue;
    found.add(line.slice(0, at));
  }
  return LAUNCH_IDENTITY_KEYS.filter((key) => found.has(key));
}

/** What tmux says, and exits 1, when asked for something with no server running. */
const NO_TMUX_SERVER_RE = /^(no server running on |error connecting to .* \((No such file or directory|Connection refused)\))/m;

/**
 * Which launch identity variables the tmux server's global environment holds.
 *
 * tmux starts every new session from that environment, so one found there is
 * what a launch would inherit if it did not decide the variable itself. This
 * only reads: `show-environment -g` starts no server and changes nothing.
 *
 * `answered: true` is an outcome tmux reached: the listing, or no server to
 * have one (`present` is then empty, and that is a fact: with no tmux server
 * there is no global environment). Everything else is `answered: false`, and
 * `cause` says which: `read-timed-out` when tmux said nothing in time,
 * `read-failed` when the read ended any other way, with what a person needs
 * to act on in `failure` (tmux's exit status, the signal that ended it, or
 * the error code when it could not be run). A caller must not take either for
 * "none found".
 *
 * Run without a shell and outside {@link _exec}, so that tmux's own words on
 * a failure can be read here and a timeout is logged once, by the caller.
 * Those words are read in the C locale and are not returned or logged.
 *
 * @param {object} [options]
 * @param {number} [options.timeout] - Milliseconds before the read is killed.
 * @returns {{present: string[], answered: boolean, cause: string|null, failure?: {status: (number|null), signal: (string|null), code: (string|null)}}}
 */
function readGlobalIdentityKeys(options = {}) {
  let out;
  try {
    out = execFileSync('tmux', ['show-environment', '-g'], {
      timeout: options.timeout || DEFAULT_TIMEOUT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ..._defaultChildEnv(), LC_ALL: 'C' }
    });
  } catch (err) {
    if (wasTimedOut(err)) return { present: [], answered: false, cause: 'read-timed-out' };
    if (err && err.status === 1 && NO_TMUX_SERVER_RE.test(String(err.stderr || ''))) {
      return { present: [], answered: true, cause: null };
    }
    const failure = {
      status: err && typeof err.status === 'number' ? err.status : null,
      signal: (err && err.signal) || null,
      code: err && typeof err.code === 'string' ? err.code : null
    };
    return { present: [], answered: false, cause: 'read-failed', failure };
  }
  return { present: _identityKeysIn(out), answered: true, cause: null };
}

/**
 * When a session was created, as a Unix timestamp in seconds.
 *
 * Exists so a caller can tell whether a LIVE session predates a file it was
 * supposed to read at launch — the Project Master loads its `CLAUDE.md` into
 * context once, at start, and never re-reads it, so an identity written after
 * the session began has reached nobody (#968).
 *
 * Three-state, exactly like {@link probeSession} and for the same reason: a
 * wedged tmux server (#94/#144/#380) makes every read fail, and a caller that
 * flattens that into "not stale" writes a fact nobody established. `answered:
 * true` with `createdAt: null` and no `cause` is a real negative — tmux ran and
 * there is no such session; the same shape WITH `cause: 'unparseable'` is not,
 * so a caller must read `cause`, not just `answered`.
 *
 * @param {string} name - Session name
 * @param {object} [options] - Passed through to the exec.
 * @param {number} [options.timeout] - Milliseconds before the read is killed.
 * @param {object} [options.probe] - A `probeSession` result the caller already
 *   has, reused instead of re-probing.
 * @returns {{createdAt: number|null, answered: boolean, cause: string|null}}
 */
function sessionCreatedAt(name, options = {}) {
  // Existence checked FIRST, and not as belt-and-braces: `display-message` is the
  // one target-taking command that does not fail on an absent session — it
  // silently answers for the attached client instead, so `_target`'s exact-match
  // wrapper cannot protect it the way it protects the others. Without this, a
  // machine with no Master session gets some OTHER session's start time back, and
  // the "no such session" branch below is unreachable in production.
  // `isAlternateScreen` guards the same way for the same reason.
  //
  // Through `probeSession` rather than `hasSession`, because this function's
  // whole contract is three-state: a probe that could not run must stay unknown
  // rather than collapsing into "no session".
  // An injected probe is used as-is: `getMasterStatus` already asked this exact
  // question a line earlier, and re-asking spawns another tmux on an install
  // whose recurring failure mode is running out of PTYs.
  const probe = options.probe || probeSession(name, options);
  if (!probe.answered) return { createdAt: null, answered: false, cause: probe.cause };
  if (!probe.live) return { createdAt: null, answered: true, cause: null };

  try {
    const raw = _exec(`tmux display-message -p -t ${_target(name)} '#{session_created}' 2>/dev/null`, options);
    const seconds = Number(String(raw).trim());
    // A tmux that answers with something unparseable is NOT the same as one that
    // did not answer, but it is equally unusable — so it reports answered with
    // no timestamp, and the caller's unknown branch handles both.
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return { createdAt: null, answered: true, cause: 'unparseable' };
    }
    return { createdAt: seconds, answered: true, cause: null };
  } catch (err) {
    if (err && err.tcTimedOut) return { createdAt: null, answered: false, cause: 'read-timed-out' };
    // `probeSession` just confirmed this session is LIVE, so a failure here is
    // not "no such session" — it is a read that did not happen. Returning the
    // bare negative would let a caller read it as "nothing to be stale about",
    // which is a report reassuring from a failed read. Named so the caller can
    // tell the two apart.
    return { createdAt: null, answered: true, cause: 'read-failed' };
  }
}

/**
 * Build the tmux `status-left` string for a TangleClaw session.
 *
 * The version is what makes the bar worth reading: a session is often the only
 * surface an operator has open, and until now it could not tell them which
 * TangleClaw they were talking to.
 *
 * A missing version degrades to the bare brand rather than to `v` + nothing or
 * `vnull`. That case is real — `getRunningVersion()` is null until the server
 * captures startup — and a bar that silently lies about the version is worse
 * than one that declines to name it.
 *
 * @param {string|null} [version] - The running version, e.g. `'4.35.0'`.
 * @returns {string} A tmux format string, already colour-prefixed.
 */
function buildStatusLeft(version) {
  const clean = typeof version === 'string' ? version.trim() : '';
  const label = clean ? `${STATUS_BRAND} v${clean}` : STATUS_BRAND;
  return `#[fg=#8BC34A,bold] ${label} `;
}

/**
 * Re-stamp the status bar of every session TangleClaw branded, so sessions that
 * predate an update stop advertising the version they were born under.
 *
 * Called at server startup, which is sufficient rather than merely convenient:
 * the running version can only change by this process restarting, so there is
 * no window in which a bar is stale and no need to poll or to embed a `#()`
 * subshell that would re-run per session on every status interval.
 *
 * Two refusals keep it from doing damage on a machine it does not own:
 * `listSessions()` returns every tmux session on the host, so a bar without the
 * TangleClaw brand is left untouched; and with no known version there is
 * nothing to correct, so it does not run at all — re-stamping then would strip
 * a good version off every bar.
 *
 * Never throws: a status bar is cosmetic, and a tmux quirk on one session must
 * not take down server startup.
 *
 * @param {object} [deps] - Seams for testing; defaults to this module's own.
 * @param {function(): {name: string}[]} [deps.listSessions] - Session lister.
 * @param {function(string): string} [deps.exec] - tmux command runner.
 * @param {function(): (string|null)} [deps.version] - Running-version reader.
 * @returns {{updated: number, skipped: number, alreadyCurrent: number, foreign: number, failed: number}}
 *   `skipped` is the sum of the three breakdown counts, kept for callers that
 *   only care about the total.
 */
function refreshStatusBars(deps = {}) {
  const list = deps.listSessions || listSessions;
  const exec = deps.exec || _exec;
  const readVersion = deps.version || serverInfo.getRunningVersion;

  const version = readVersion();
  if (!version) {
    log.warn('Skipped status-bar refresh — running version unknown');
    return { updated: 0, skipped: 0, alreadyCurrent: 0, foreign: 0, failed: 0 };
  }

  const desired = buildStatusLeft(version);
  let updated = 0;
  // Each counted at its own site rather than inferred by subtraction — a
  // bare skip count cannot tell a healthy no-op from a guard that stopped
  // recognizing our own bars, and a subtraction only restates whatever the
  // other two already said instead of attesting its own outcome.
  let alreadyCurrent = 0;
  let foreign = 0;
  let failed = 0;

  for (const session of list()) {
    try {
      const current = exec(`tmux show-option -t ${_target(session.name)} status-left 2>/dev/null`);
      // Not ours: re-stamping an unbranded bar would put TangleClaw's name on
      // a session someone else started.
      if (!current || !current.includes(STATUS_BRAND)) {
        foreign++;
        continue;
      }
      // Already correct. Anchored at the end of the version rather than matched
      // as a bare substring: `v4.3` is contained in `v4.35.0`, so a plain
      // `includes` would read a v4.3 bar as current on a v4.35.0 server and
      // never correct it. Anchored on a character class instead of a trailing
      // space, because that space survives `_exec`'s trim only while tmux
      // chooses to quote a value containing one — a formatting detail this
      // should not depend on. The colour prefix is deliberately not compared: a
      // bar is current when it names the right version, whatever it is painted.
      const currentLabel = new RegExp(
        `${STATUS_BRAND} v${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`
      );
      if (currentLabel.test(current)) {
        alreadyCurrent++;
        continue;
      }
      exec(`tmux set-option -t ${_target(session.name)} status-left ${_escapeArg(desired)}`);
      updated++;
    } catch (err) {
      // One unhealthy session must not stop the rest from being corrected.
      failed++;
      log.warn('Failed to refresh status bar', { session: session.name, error: err.message });
    }
  }

  const skipped = alreadyCurrent + foreign + failed;
  // Both outcomes are logged, and the skip reasons are broken out, because
  // "touched nothing" is also the shape a broken refresh takes — a changed
  // status-left format, or tmux answering in a way the guard no longer
  // recognizes. A bare skip count cannot tell that from a healthy no-op, and
  // on a host with hand-started tmux sessions it would report bars as current
  // that were never ours to begin with.
  if (updated > 0 || skipped > 0) {
    log.info('Session status bars reconciled',
      { updated, alreadyCurrent, foreign, failed, version });
  }
  return { updated, skipped, alreadyCurrent, foreign, failed };
}

/**
 * A tmux server's identity: its process id and the second it started. A pane
 * id (`%N`) is unique only within one server, so a recorded pane id means the
 * same pane only while this still reads the same.
 */
const _SERVER_FORMAT = '#{pid}.#{start_time}';

/**
 * The `-e KEY=VALUE` flags a `new-session` command line needs: every entry
 * in `env`, then an empty entry for every identity key `env` left undecided.
 * Shared by {@link _newSessionCommand} and {@link _tccNewSessionCommand} so
 * the two tmux servers this file can create a session on build this part of
 * their command line identically.
 * @param {object|null} env - As `createSession`'s `options.env`
 * @returns {string} Appended as-is to a `tmux new-session ...` command
 */
function _envFlags(env) {
  let flags = '';
  // Env vars must be set on the new-session invocation via `-e KEY=VALUE`
  // (tmux ≥ 2.8) so they're present in the spawned launch command's
  // process env. Setting them via `tmux set-environment` AFTER the
  // session exists is too late — the initial command (e.g. an engine
  // launcher like `aider`) has already inherited the unsupplemented
  // parent env. `set-environment` only affects subsequently spawned
  // child processes within the session, which doesn't help the launch
  // command itself.
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      flags += ` -e ${_escapeArg(`${key}=${String(value)}`)}`;
    }
  }
  // A new session starts from the tmux server's global environment, which
  // holds whatever the process that started that server held. An identity
  // variable this launch gives no value for would therefore arrive with
  // another launch's value, and `tc` in the pane would speak as that launch.
  // The empty entry decides it here, in the invocation that creates the pane:
  // the session records it, so every window and pane opened in the session
  // later reads the same empty value instead of the global one.
  for (const key of undecidedIdentityKeys(env)) {
    flags += ` -e ${_escapeArg(`${key}=`)}`;
  }
  return flags;
}

/**
 * The `tmux new-session` command line that creates a session, built apart from
 * running it so the arguments can be read without a tmux server.
 * @param {string} name - Session name, already validated
 * @param {object} [options] - `createSession`'s options
 * @param {string} [options.cwd] - Working directory
 * @param {string} [options.command] - Initial command to run
 * @param {object} [options.env] - Environment variables
 * @returns {string} The shell command
 */
function _newSessionCommand(name, options = {}) {
  // `-P -F` makes the creating invocation itself print the pane it created
  // and the server it created it in. `-x`/`-y` (#3167) give the detached
  // session a wide starting window — tmux otherwise defaults an unattached
  // session to 80x24, which chops TUI output at column 80.
  let cmd = `tmux new-session -d -x ${DEFAULT_TMUX_COLS} -y ${DEFAULT_TMUX_ROWS} -P -F ${_escapeArg(`#{pane_id} ${_SERVER_FORMAT}`)} -s ${_escapeArg(name)}`;

  if (options.cwd) {
    cmd += ` -c ${_escapeArg(options.cwd)}`;
  }

  cmd += _envFlags(options.env && typeof options.env === 'object' ? options.env : null);

  if (options.command) {
    cmd += ` ${_escapeArg(options.command)}`;
  }
  return cmd;
}

/** What every session name a test makes on purpose starts with (`test/_tmux-session-names.js`). */
const TEST_SESSION_PREFIX = '__tc_test_';

/**
 * Whether starting session `name` must be refused because a test would start
 * it on the machine's own tmux server (#4022). Node's test runner sets
 * `NODE_TEST_CONTEXT` in every test process, and every process a test starts
 * inherits it. Without this, a test that reaches a launch runs the real
 * engine in a session that outlives the test (#902, #4008).
 *
 * Like `lib/folder-trust.js#refusesHostStoreUnderTest`, it decides on where
 * the session would really land. The default socket and {@link TCC_SOCKET}
 * both live under `TMUX_TMPDIR`, and tmux falls back to `/tmp` when that is
 * unset or does not resolve. Only a `TMUX_TMPDIR` that resolves to a folder
 * inside the temp directory is a private server, as
 * `scripts/with-scratch-server.js` makes one: its projects have ordinary
 * names, and have to start. Any other folder may be how this machine always
 * runs tmux, so it counts as the machine's own.
 *
 * TangleClaw does not run under the test runner, so this never refuses a real
 * launch.
 * @param {string} name - Session name, already validated
 * @param {object} [deps] - Seams: `env`, `tmpdir`
 * @returns {boolean}
 */
function _refusesHostSessionUnderTest(name, deps = {}) {
  const env = deps.env || process.env;
  if (!env.NODE_TEST_CONTEXT || name.startsWith(TEST_SESSION_PREFIX)) return false;
  const resolve = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const socketRoot = env.TMUX_TMPDIR ? resolve(env.TMUX_TMPDIR) : null;
  if (!socketRoot) return true;
  const tempRoots = [(deps.tmpdir || os.tmpdir)(), '/tmp'].map(resolve).filter(Boolean);
  // A temp directory itself is shared, and `/tmp` is where the machine's own server is.
  if (tempRoots.includes(socketRoot)) return true;
  return !tempRoots.some((root) => socketRoot.startsWith(root + path.sep));
}

/**
 * Throw when {@link _refusesHostSessionUnderTest} refuses `name`, before
 * anything is asked of tmux.
 * @param {string} name - Session name, already validated
 * @returns {void}
 */
function _assertNotHostSessionUnderTest(name) {
  if (!_refusesHostSessionUnderTest(name)) return;
  throw new Error(
    `Refusing to start tmux session "${name}" on this machine's own tmux server while the tests are running (#4022). ` +
    'It would run a real engine and outlive the test. ' +
    'If the test does not need a real session, install the guard: require(\'./_tmux-guard\').installTmuxGuard(). ' +
    'If it does, take the name from uniqueSessionName() in test/_tmux-session-names.js.'
  );
}

/**
 * Create a new tmux session.
 * @param {string} name - Session name
 * @param {object} [options] - Options
 * @param {string} [options.cwd] - Working directory
 * @param {string} [options.command] - Initial command to run
 * @param {object} [options.env] - Environment variables
 * @param {object} [options.born] - Filled in by this call: `born.paneId` is the id of the pane the
 *   new session started with (`%N`) and `born.server` the identity of the tmux server it was
 *   created in (`<pid>.<start time>`), both as printed by the same `new-session` that created it.
 *   Both are null when tmux printed nothing usable, the session already existed, or creation
 *   threw. A pane id asked for afterwards is not the same fact: the session's panes can be
 *   replaced in between. A pane id without its server is not one either: ids start again at `%0`
 *   in a new server.
 * @returns {boolean} - Whether session was created
 * @throws {Error} When a test would start it on the machine's own server ({@link _refusesHostSessionUnderTest})
 */
function createSession(name, options = {}) {
  if (!isValidSessionName(name)) {
    throw new Error(`Invalid tmux session name: "${name}"`);
  }
  const born = options.born && typeof options.born === 'object' ? options.born : null;
  // Cleared first, so no exit below leaves an earlier call's answer in it.
  if (born) { born.paneId = null; born.server = null; }
  _assertNotHostSessionUnderTest(name);

  if (hasSession(name)) {
    log.warn('Session already exists', { name });
    return false;
  }

  let printed;
  try {
    printed = _exec(_newSessionCommand(name, options));
  } catch (err) {
    const msg = (err.message || '') + (err.stderr ? String(err.stderr) : '');
    if (!msg.includes('server exited unexpectedly')) throw err;
    // Exit-empty server teardown race: killing the last tmux session triggers an
    // automatic server shutdown; a new-session that races the dying server's socket
    // unlink gets this error. Check for partial creation before retrying.
    if (hasSession(name)) {
      log.warn('Session already exists', { name });
      return false;
    }
    execSync('sleep 0.02');
    if (hasSession(name)) {
      log.warn('Session already exists', { name });
      return false;
    }
    printed = _exec(_newSessionCommand(name, options));
  }
  _surveyPaneIsNew(name);

  const made = born ? /^(%\d+) (\d+\.\d+)$/.exec(String(printed)) : null;
  if (made) { born.paneId = made[1]; born.server = made[2]; }

  // #3212 Phase 1.2, PRR-A R1 BLOCKING C1: the launch command already has whatever `options.env`
  // gave it (it was passed via `-e KEY=VALUE` on the `new-session` that just ran) — this closes
  // the window a LATER peer read of the session's own table has, per `scrubSessionLaunchSecrets`'s
  // own doc. Gated on `options.env` actually carrying one of these keys, so an ordinary launch
  // that never does costs nothing extra.
  if (module.exports._envCarriesEphemeralSecret(options.env)) {
    module.exports.scrubSessionLaunchSecrets(name);
  }

  // Set scrollback history to 50K lines for full peek capture
  try {
    _exec(`tmux set-option -t ${_target(name)} history-limit 50000`);
  } catch (err) {
    log.warn('Failed to set history-limit', { name, error: err.message });
  }

  // Configure status bar — show "TangleClaw v<version>" on left, time/date on right
  try {
    _exec(`tmux set-option -t ${_target(name)} status-left ${_escapeArg(buildStatusLeft(serverInfo.getRunningVersion()))}`);
    _exec(`tmux set-option -t ${_target(name)} status-right ${_escapeArg('#[fg=#777777] %H:%M  %Y-%m-%d ')}`);
  } catch (err) {
    log.warn('Failed to set status bar options', { name, error: err.message });
  }

  log.info('Created tmux session', { name });
  return true;
}

// ── TCC-authorized server bootstrap (#2625) ──
//
// A node process launchd starts with no Full Disk Access gets no prompt and
// no EPERM reading inside ~/Documents, ~/Desktop or ~/Downloads — the read
// simply never answers (`lib/tcc-folders.js`). When the tmux SERVER that
// would own a new session is in that state, `tmux new-session -c <cwd>`
// hangs forever instead of failing. The fix is not to grant the default
// server Full Disk Access (an operator-level, one-time grant this code
// cannot make) but to keep one SEPARATE, already-authorized tmux server on
// its own socket (`TCC_SOCKET`, below) for exactly these launches, and make
// the switch invisible to every other function in this file: the real
// session lives on that server, and the default server gets a same-named
// session whose only job is to `attach` into it. Every existing tmux.js
// function that addresses a session by name keeps working unmodified,
// against the proxy.

/**
 * The tmux server a TCC-blocked launch's real session is created on instead
 * of the default one. Deliberately NOT the short, generic-looking `tc-tcc`
 * the issue's own illustrative name suggested: on at least one real install
 * that string is already in use as the socket name of the host's actual
 * TangleClaw-managed tmux server (every lane's own live pane lives there) —
 * a name collision this module must never create a session on top of.
 * Namespaced long enough that no independently-chosen socket name is
 * plausibly this.
 */
const TCC_SOCKET = 'tangleclaw-tcc-authorized';

/** How long the readability probe waits before concluding the default server cannot read the path. */
const TCC_PROBE_TIMEOUT_MS = 1500;

/** How long to wait after triggering `bootstrapTccAuthorizedServer` before re-probing: Terminal.app needs a moment to actually open and run the typed command. */
const TCC_BOOTSTRAP_SETTLE_MS = 2000;

/**
 * Test seams for `createSessionWithTccBootstrap`:
 * - `homedir`: where it reads the home directory from. Production reads the
 *   real one; a test overrides it to a scratch directory so "a protected
 *   path" never means a real, live `~/Documents`.
 * - `baseDir`: where it reads TangleClaw's base directory from, for
 *   `_tccSafeWrapperDir`'s fallback.
 * - `settle`: how it waits, after triggering `bootstrapTccAuthorizedServer`,
 *   before re-probing the TCC-authorized server — `do script` types the
 *   command into Terminal.app rather than running it synchronously, so some
 *   wait is real production behavior. A test overrides it to a no-op so a
 *   stubbed bootstrap (which never needs Terminal.app's own startup time)
 *   does not pay a real multi-second delay.
 */
const _tccSeams = {
  homedir: () => os.homedir(),
  baseDir: () => tangleclawHome.baseDir(),
  settle: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TCC_BOOTSTRAP_SETTLE_MS); }
};

/**
 * Exit codes {@link probeReadableDiagnostic}'s own wrapped shell script
 * re-exits with to report WHY its `ls` failed, not just that it did.
 *
 * `tmux run-shell` never forwards the wrapped command's stdout/stderr back to
 * the process that invoked `tmux run-shell` itself — confirmed directly
 * against the real binary: a failing wrapped command's own stderr reaches
 * neither this process's stdout nor stderr even when nothing redirects it,
 * since `run-shell` only ever surfaces output as an in-tmux pane overlay or
 * status message to an attached CLIENT, never back to an external caller.
 * The only channel back to THIS process is `run-shell`'s own exit status, and
 * an ordinary `ls` exit code (1 or 2 on macOS, for either a missing path or a
 * permission failure alike) does not itself distinguish a macOS TCC/FDA
 * `EPERM` ("Operation not permitted") from an ordinary `ENOENT` ("No such
 * file or directory") — exactly the ambiguity #3663's incident record is
 * filed against. The wrapped script below captures its own `ls` stderr text
 * into a shell variable, inspects it, and re-exits with one of these two
 * values instead, so that text survives as an exit code where nothing else
 * would carry it back.
 */
const _PROBE_EXIT_EPERM = 90;
const _PROBE_EXIT_ENOENT = 91;

/**
 * Classify why {@link probeReadableDiagnostic}'s probe failed, from the error
 * {@link _exec} (or an injected `execFn`) throws.
 * @param {(Error & {tcTimedOut?: boolean, status?: number})|null|undefined} err
 * @returns {'timeout'|'eperm'|'enoent'|'other'}
 */
function _classifyReadableProbeFailure(err) {
  if (err && err.tcTimedOut) return 'timeout';
  if (err && err.status === _PROBE_EXIT_EPERM) return 'eperm';
  if (err && err.status === _PROBE_EXIT_ENOENT) return 'enoent';
  return 'other';
}

/**
 * The script a readability probe hands to `tmux run-shell`: list `cwd`, and
 * exit with a code that says why when that fails. The blocking
 * {@link probeReadableDiagnostic} and {@link probeTccServerHealthAsync} both
 * use it, so the two can never test for different things.
 * @param {string} cwd - Absolute path to probe
 * @returns {string} A POSIX shell script on one line
 */
function _readableProbeScript(cwd) {
  // `ls`'s own stderr is captured into `$err` entirely INSIDE this one
  // `run-shell` argument -- never redirected to a file, so there is nothing
  // to leak or clean up -- and inspected there, because nothing outside this
  // script will ever see it (see the exit-code constants' own doc above).
  //
  // `LC_ALL=C` (PRR-A m1, Round 2): without it, `ls`'s own `strerror`
  // diagnostic is whatever locale the server process (or the shell
  // `run-shell` hands the script to) happens to be running under -- on a
  // non-English macOS locale, a real EPERM's message text is localized and
  // would silently fall through to `other` instead of `eperm`, the one
  // outcome this classification exists to never miss. Forcing it on `ls`
  // alone, not the whole script, is enough: `$err`'s text is the only thing
  // classified below, and nothing else in this script produces user-facing
  // text.
  //
  // A pure POSIX `case` glob match, not `grep`: identical classification,
  // with no external-binary PATH dependency at all inside the probe (`ls`
  // itself is still invoked by its own absolute path, same as before).
  const lsCmd = `LC_ALL=C /bin/ls -- ${_escapeArg(cwd)} 2>&1 >/dev/null`;
  return `err=$(${lsCmd}); code=$?; if [ $code -eq 0 ]; then exit 0; fi; `
    + `case "$err" in *'Operation not permitted'*) exit ${_PROBE_EXIT_EPERM} ;; `
    + `*'No such file'*) exit ${_PROBE_EXIT_ENOENT} ;; `
    + '*) exit 1 ;; esac';
}

/**
 * Whether a tmux server can read `cwd` right now, and — unlike
 * {@link probeTccReadable}, which this function's body now backs — WHY it
 * cannot, the moment it cannot: run a directory-read command (`/bin/ls`)
 * inside the target server via `run-shell`, rather than actually `chdir`-ing
 * a session there. On macOS Sequoia/Tahoe, a `chdir` into a TCC-protected
 * directory can succeed immediately (VFS `x-bit` traversal is permitted
 * before TCC's own `opendir` check runs) while the directory READ the caller
 * actually needs then fails with `EPERM` — a `new-session -c <cwd>` probe
 * never sees that: it neither hangs nor errors, so it answered "readable" for
 * a directory the server could not actually read (#2929). Probing the read
 * directly closes that gap: ANY non-zero exit (including a fast `EPERM`) or
 * timeout now reads as "not readable", never just a hang.
 *
 * `#3663`'s own incident (macOS revoking `~/Documents` TCC/FDA access MID-
 * SESSION, every live lane failing identically with `EPERM` until the
 * Operator manually restored it) is exactly the case a bare boolean cannot
 * surface: a caller watching for that specific revocation, as opposed to an
 * ordinary missing/renamed project directory, needs `reason: 'eperm'`
 * distinctly from `reason: 'enoent'`, which this answers via
 * {@link _PROBE_EXIT_EPERM}/{@link _PROBE_EXIT_ENOENT} (see their own doc for
 * why the exit code, not stderr text, is the only channel available). A dead
 * socket or any other tmux-level failure (the target server/socket itself
 * gone, rather than `ls` running and failing inside it) never reaches the
 * wrapped script at all, so it falls to `other` here, never `eperm` — this
 * function answers "can the path be read," never "is the server up," which
 * every caller already checks separately (`_tccServerRunning`,
 * `ensureTccAnchorAlive`) before ever reaching this probe.
 *
 * Probes the DEFAULT server unless `options.socket` names one — passed when
 * checking the TCC-authorized server's OWN readability ({@link TCC_SOCKET}).
 * That form must only ever be called once {@link _tccServerRunning} has
 * already confirmed a server answers that socket: a probe against an
 * entirely absent socket must never be the thing that starts one, which is
 * exactly the unauthorized, launchd-owned server this bootstrap exists to
 * avoid (`run-shell`, unlike `new-session`, never starts a server on its
 * own, but every call site still only reaches this function once the target
 * socket is already confirmed running).
 *
 * Deliberately UNCACHED and synchronous, same as the function it now backs:
 * a verdict here answers "right now," never "as of the last time someone
 * asked." The real incident this exists to catch is macOS silently revoking
 * TCC/FDA access to an already-running session's cwd — a cached
 * `{readable: true}` from an earlier, still-authorized call would hide
 * exactly that revocation from a caller re-probing specifically to catch it.
 * Any future caller that wants a cheaper repeated check (e.g. a health-
 * monitor poll) must build its own explicit, bounded re-probe interval on
 * top of this; nothing in this file memoizes a verdict for it.
 *
 * Injectable `execFn`/`timeoutMs` so tests can assert every outcome without
 * a real protected folder — `test/tmux-tcc.test.js` proves the timeout
 * branch with a slow fake `tmux` on PATH, the same technique `#894` uses.
 * @param {string} cwd - Absolute path to probe
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @param {number} [options.timeoutMs] - Probe timeout
 * @param {string} [options.socket] - `-L` socket to probe instead of the default server
 * @returns {{readable: boolean, reason: ('readable'|'eperm'|'enoent'|'timeout'|'other')}}
 */
function probeReadableDiagnostic(cwd, options = {}) {
  const execFn = options.execFn || _exec;
  const timeout = options.timeoutMs || TCC_PROBE_TIMEOUT_MS;
  const socketFlag = options.socket ? `-L ${_escapeArg(options.socket)} ` : '';
  // A `run-shell` with no `-t` target renders any non-zero exit (a real
  // EPERM included) or stray output as a `[0/0]` copy-mode overlay on
  // whatever pane the TARGET SERVER currently considers "current" -- on the
  // TCC-authorized server that is, in practice, the very session an attach
  // proxy is showing the operator, so the probe's own failure froze the
  // project's own pane (#3130). Pointed at the always-present anchor session
  // instead (never called until {@link ensureTccAnchorAlive}'s caller has
  // confirmed it's there), any such overlay lands on a pane nothing is
  // watching. Only meaningful for a non-default socket -- the default server
  // has no anchor session to target, and this probe is never called against
  // it in production.
  const targetFlag = options.socket ? `-t ${_target(TCC_ANCHOR_SESSION)} ` : '';
  const script = _readableProbeScript(cwd);
  try {
    execFn(
      `tmux ${socketFlag}run-shell ${targetFlag}${_escapeArg(script)}`,
      { timeout }
    );
    return { readable: true, reason: 'readable' };
  } catch (err) {
    return { readable: false, reason: _classifyReadableProbeFailure(err) };
  }
}

/**
 * Whether a tmux server can read `cwd` right now. A thin boolean-returning
 * wrapper over {@link probeReadableDiagnostic} — kept so every existing
 * caller's `if (!probeTccReadable(...))`-shaped contract never changes —
 * see that function for the mechanism and why it is deliberately uncached.
 * @param {string} cwd - Absolute path to probe
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @param {number} [options.timeoutMs] - Probe timeout
 * @param {string} [options.socket] - `-L` socket to probe instead of the default server
 * @returns {boolean} Whether the server could read `cwd` before the timeout
 */
function probeTccReadable(cwd, options = {}) {
  return probeReadableDiagnostic(cwd, options).readable;
}

/**
 * The disposable session name the TCC-authorized server's bootstrap creates,
 * purely to keep that server alive — tmux's default `exit-empty` kills a
 * server the instant its last session closes, and a server that exits the
 * moment `bootstrapTccAuthorizedServer` returns would never be there for the
 * caller's own session to land on. Never attached to or addressed by
 * anything else in this file.
 */
const TCC_ANCHOR_SESSION = 'tc-tcc-anchor';

/**
 * Recreate {@link TCC_ANCHOR_SESSION} if it has died, without going through
 * Terminal.app/`osascript`.
 *
 * The anchor's own doc comment says it is "never attached to or addressed by
 * anything else in this file" -- true at creation, but nothing then ever
 * re-verified it stayed alive. A sibling session on the same server can keep
 * the SERVER itself up (tmux's `exit-empty` only tears down a server with
 * ZERO sessions) while the anchor's own shell exits on its own (its Terminal
 * window closed, its shell crashed) -- and {@link probeTccReadable} now
 * targets this session by name, so an absent anchor would make every probe
 * fail closed for a reason that has nothing to do with readability (#3130).
 *
 * Called only once the caller has already confirmed the TCC-authorized
 * server itself is running (`_tccServerRunning`): a plain `new-session` is
 * then enough, since the authorized server -- unlike the default one -- is
 * already known reachable and does not need Terminal.app's own authorization
 * step to accept a new session on it.
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @returns {boolean} Whether the anchor session is alive when this returns
 */
function ensureTccAnchorAlive(options = {}) {
  const execFn = options.execFn || _exec;
  try {
    execFn(`tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} has-session -t ${_target(TCC_ANCHOR_SESSION)}`, options);
    return true;
  } catch (err) {
    // Absent -- fall through and recreate directly below.
  }
  try {
    execFn(`tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} new-session -d -s ${_escapeArg(TCC_ANCHOR_SESSION)} -c /tmp`, options);
    return true;
  } catch (err) {
    log.warn('Could not recreate the tc-tcc-anchor session on an already-running TCC-authorized server', { error: err.message });
    return false;
  }
}

/**
 * Whether a tmux server is reachable right now, checked with a command that
 * never starts one: unlike `new-session`, `list-sessions` against a socket
 * with no server fails immediately ("No such file or directory") rather
 * than spawning a server to answer it. This matters because a tmux SERVER
 * daemonizes independently of the short-lived CLIENT invocation that asked
 * for it — a `new-session`-based probe against an absent socket can leave
 * an orphaned, unprivileged server running in the background even when the
 * probe's own client call times out and is killed (PRR-B Round 3, #2625).
 *
 * Checks the DEFAULT server when `options.socket` is omitted, or a named
 * one otherwise (passed when checking the TCC-authorized server's own
 * presence, {@link TCC_SOCKET}). Only once this answers `true` for a given
 * socket is it safe to probe that socket's readability with
 * {@link probeTccReadable}'s `run-shell` probe (#2929) — which, unlike
 * `new-session`, never starts an absent server on its own, but still needs
 * one already running to connect to at all.
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @param {string} [options.socket] - `-L` socket to check instead of the default server
 * @returns {boolean}
 */
function _tmuxServerRunning(options = {}) {
  const execFn = options.execFn || _exec;
  const socketFlag = options.socket ? `-L ${_escapeArg(options.socket)} ` : '';
  try {
    execFn(`tmux ${socketFlag}list-sessions`, {});
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the TCC-authorized server ({@link TCC_SOCKET}) specifically is
 * reachable right now — see {@link _tmuxServerRunning}.
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @returns {boolean}
 */
function _tccServerRunning(options = {}) {
  // Through the exported reference, not the closure-local constant: a test
  // overrides `module.exports.TCC_SOCKET` to a unique per-test socket so its
  // own cleanup never targets a real, already-running production TCC server
  // (PRR-B Round 7, #2625) — the same reason `createSessionWithTccBootstrap`
  // calls `module.exports.createSession` rather than the closure-local one.
  return _tmuxServerRunning({ ...options, socket: module.exports.TCC_SOCKET });
}

/**
 * A non-mutating health summary for the TCC-authorized server
 * ({@link TCC_SOCKET}, #3198), for the launch check in `lib/sessions.js` — never starts
 * an unauthorized server and never recreates the anchor session; it only
 * reports what is there right now, the same three things
 * {@link createSessionWithTccBootstrap} itself checks, in the same order,
 * before ever probing readability — so a health panel and that bootstrap
 * path can never disagree about which step actually failed:
 *   1. `running` — {@link _tccServerRunning}: is the server even up.
 *   2. `anchorAlive` — a plain `has-session` for {@link TCC_ANCHOR_SESSION},
 *      read-only (never {@link ensureTccAnchorAlive}'s own recreate — a
 *      health read must never mutate what it is reporting on).
 *   3. `readable` — only when both above are true AND `options.cwd` is
 *      given: probing an absent server, or targeting a dead anchor's `-t`
 *      flag, would answer a question that was never actually asked.
 *      `null` (not checked) otherwise, never coerced to `false` — the
 *      panel renders "not checked" differently from "checked and failed".
 * @param {object} [options]
 * @param {string} [options.cwd] - Directory to probe readability for; omitted skips that check.
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @returns {{socket: string, running: boolean, anchorAlive: boolean, readable: boolean|null}}
 */
function probeTccServerHealth(options = {}) {
  const execFn = options.execFn || _exec;
  const socket = module.exports.TCC_SOCKET;
  const running = _tccServerRunning({ execFn });
  // Reuses {@link _probeTccSession}'s own `-t` site rather than a second,
  // raw `has-session -t` literal here (PRR-A R1 BLOCKING 1) — a new literal
  // site is exactly what test/tmux.test.js's own count of every `-t` site
  // in this file polices, and this read is identical to what that function
  // already does.
  const anchorAlive = running ? _probeTccSession(TCC_ANCHOR_SESSION, { execFn }).live : false;
  let readable = null;
  if (running && anchorAlive && options.cwd) {
    readable = probeTccReadable(options.cwd, { execFn, socket });
  }
  return { socket, running, anchorAlive, readable };
}

/**
 * {@link probeTccServerHealth} without blocking the event loop, for
 * `GET /api/system/health` (#3987). The blocking form holds every other request
 * and all terminal traffic until `tmux` has answered, and for five seconds when
 * `tmux` hangs.
 *
 * It asks the same three questions in the same order, with the same time
 * limits. A question that fails, or gets no answer in time, is a "no" here too.
 * @param {object} [options]
 * @param {string} [options.cwd] - Directory to probe readability for; omitted skips that check.
 * @returns {Promise<{socket: string, running: boolean, anchorAlive: boolean, readable: boolean|null}>}
 */
async function probeTccServerHealthAsync(options = {}) {
  const socket = module.exports.TCC_SOCKET;
  const anchor = `=${TCC_ANCHOR_SESSION}:`;
  /**
   * Ask the TCC-authorized server one thing.
   * @param {string[]} args - tmux command and its arguments
   * @param {number} [timeout] - Milliseconds before the command is killed
   * @returns {Promise<boolean>} Whether tmux answered with success
   */
  const ask = (args, timeout = DEFAULT_TIMEOUT) => _execAsync(['-L', socket, ...args], timeout).then(() => true, () => false);

  const running = await ask(['list-sessions']);
  const anchorAlive = running && await ask(['has-session', '-t', anchor]);
  let readable = null;
  if (anchorAlive && options.cwd) {
    readable = await ask(['run-shell', '-t', anchor, _readableProbeScript(options.cwd)], TCC_PROBE_TIMEOUT_MS);
  }
  return { socket, running, anchorAlive, readable };
}

/**
 * {@link probeTccReadable} on the default server without blocking the event
 * loop: the same script, with the same time limit (#4359).
 * @param {string} cwd - Absolute path to probe
 * @returns {Promise<boolean>} Whether the server could read `cwd` before the timeout
 */
function probeTccReadableAsync(cwd) {
  return _execAsync(['run-shell', _readableProbeScript(cwd)], TCC_PROBE_TIMEOUT_MS).then(() => true, () => false);
}

/**
 * The `-L` socket arguments that reach the tmux server a NAMED session
 * actually lives on: the TCC-authorized server ({@link TCC_SOCKET}) when a
 * same-named session is live there, or the default server (no flag)
 * otherwise.
 *
 * A TCC-bootstrapped session shares its name with a thin attach-proxy
 * session of the same name on the DEFAULT server
 * ({@link _createTccAttachProxy}), so checking the default socket alone
 * cannot tell the two apart — a plain `has-session` there answers `true`
 * either way, even though the proxy is not where the session's own process
 * lives. Checking the TCC-authorized socket FIRST is the only way to route
 * a probe (`run-shell`, etc.) at the server that actually hosts the
 * session: one sent to the default socket's proxy would run inside the
 * DEFAULT server's own process instead, answering for the wrong server
 * (#2929 — a post-launch readability probe that targeted the proxy's
 * server, not the real one).
 * @param {string} name - Session name
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @returns {string[]} `['-L', TCC_SOCKET]` when the session lives there, else `[]`
 */
function sessionSocketFlags(name, options = {}) {
  return _probeTccSession(name, options).live ? ['-L', module.exports.TCC_SOCKET] : [];
}

/**
 * Env var names {@link scrubSessionLaunchSecrets} removes when the caller gives no list of its
 * own — the one `#3212` Phase 1.2 names (`docs/security/tangleclaw-security-posture-and-
 * credential-isolation-assessment.md`, `SEC-05`): a peer session sharing this host's UID can
 * read a long-lived session's tmux environment table via `tmux show-environment`, so a secret
 * handed to a launch command this way outlives the moment that command actually needed it.
 * @type {string[]}
 */
const EPHEMERAL_LAUNCH_SECRET_KEYS = Object.freeze(['TANGLECLAW_LAUNCH_SECRET']);

/** Env var key names {@link scrubSessionLaunchSecrets} accepts; anything else is dropped, not thrown on. */
const ENV_SCRUB_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Whether `env` hands a session any key {@link scrubSessionLaunchSecrets}'s default list would
 * remove — the gate `createSession`/`createSessionWithTccBootstrap` use to decide whether a
 * freshly spawned session needs the post-bootstrap scrub at all (PRR-A R1 BLOCKING C1, #3212
 * Phase 1.2: a session that was never handed one of these keys has nothing to scrub, so this
 * avoids an extra `tmux` round trip on every ordinary launch).
 * @param {object|null} env - As `createSession`'s `options.env`
 * @returns {boolean}
 */
function _envCarriesEphemeralSecret(env) {
  if (!env || typeof env !== 'object') return false;
  return EPHEMERAL_LAUNCH_SECRET_KEYS.some((key) => Object.prototype.hasOwnProperty.call(env, key));
}

/**
 * Remove ephemeral launch-secret variables from a session's tmux environment table, after
 * bootstrap, so a peer session under the same UID cannot read them back via `tmux
 * show-environment` (`#3212` Phase 1.2, SEC-05).
 *
 * Runs against the default server, and — only when `name` actually lives there, per
 * {@link sessionSocketFlags} — the TCC-authorized server too: a TCC-bootstrapped session's
 * default-server session is a thin attach proxy carrying the SAME `options.env` the real session
 * got (`_createTccAttachProxy`, #2929), so scrubbing only one leaves the secret readable on the
 * other.
 *
 * `set-environment -u` only updates the session's own environment TABLE — it cannot reach back
 * into a process tmux already spawned with the value inherited. That is by design: the launch
 * command needed the value once, at spawn; this closes the window a LATER peer read has, which is
 * the actual threat `SEC-05` describes, not the original launch itself.
 *
 * Best-effort and never throws: a missing session, a dead tmux server, or a key that was never
 * set all just leave that key out of the result — scrubbing is defense in depth, not a
 * precondition anything else should block on.
 *
 * Runs via `execFileSync` with an argv array, not a shell command string: this file's
 * `_target()`-based `-t` shell-string call sites are a counted set (`test/tmux.test.js`'s
 * `targets.length` assertion, out of this car's file scope), and nothing here needs a shell. The
 * exact-match target form `_target()` builds (`=name:`) is reproduced directly, raw — `_target()`'s
 * own return value is a single-quoted SHELL word (`shellWord`/`_escapeArg`), which `execFileSync`
 * would pass through literally, quotes included, since there is no shell here to strip them.
 *
 * @param {string} name - Session name
 * @param {string[]} [envKeys] - Variable names to remove; defaults to {@link EPHEMERAL_LAUNCH_SECRET_KEYS}
 * @param {object} [options]
 * @param {number} [options.timeout] - Milliseconds before each removal is killed
 * @returns {{scrubbed: string[], sockets: string[]}} `scrubbed`: keys unset on at least one
 *   socket; `sockets`: which socket(s) scrubbing actually ran against (`'default'` and/or
 *   {@link TCC_SOCKET}'s value)
 */
function scrubSessionLaunchSecrets(name, envKeys = EPHEMERAL_LAUNCH_SECRET_KEYS, options = {}) {
  if (!isValidSessionName(name)) return { scrubbed: [], sockets: [] };
  const keys = Array.isArray(envKeys) ? envKeys.filter((key) => ENV_SCRUB_KEY_RE.test(String(key))) : [];
  if (keys.length === 0) return { scrubbed: [], sockets: [] };

  const targets = [{ socketName: 'default', socketArgs: [] }];
  const tccFlags = module.exports.sessionSocketFlags(name, options);
  if (tccFlags.length === 2) {
    targets.push({ socketName: tccFlags[1], socketArgs: ['-L', tccFlags[1]] });
  }

  const exactTarget = `=${name}:`;
  const scrubbed = new Set();
  const sockets = [];
  for (const target of targets) {
    let scrubbedHere = false;
    for (const key of keys) {
      try {
        execFileSync('tmux', [...target.socketArgs, 'set-environment', '-t', exactTarget, '-u', key], {
          timeout: options.timeout || DEFAULT_TIMEOUT,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: _defaultChildEnv()
        });
        scrubbed.add(key);
        scrubbedHere = true;
      } catch {
        // No such session/server, or tmux otherwise refused — nothing to scrub there.
      }
    }
    if (scrubbedHere) sockets.push(target.socketName);
  }
  return { scrubbed: [...scrubbed], sockets };
}

/**
 * The error text tmux itself uses for "there is genuinely nothing here"
 * against a `has-session`/`kill-session` call, on the TCC server and, for a
 * strict probe ({@link _failedStrictProbe}), on the default one: an absent session, an
 * absent server, or an absent socket file entirely (confirmed against the
 * real binary — `can't find session: <name>` for a running server with no
 * such session, `error connecting to <path> (No such file or directory)`
 * for an absent socket). The `(No such file or directory)` reason is
 * required on the connection-error branch rather than matching bare
 * `error connecting to`: tmux uses that SAME prefix for a socket that
 * DOES exist but can't be connected to for a real reason — confirmed
 * against the real binary as `(Permission denied)` on a socket this
 * process can't read, and documented as `(Connection refused)` for a
 * stale socket left by a server that died without cleaning up (PM Round
 * 5 dispatch, #2929: PRR-A R-Gate HOLD) — neither of which is "nothing to
 * clean up." Anything that doesn't match at all (a permission error, a
 * garbled response) is treated as a real, unexplained problem.
 * @type {RegExp}
 */
const _ABSENT_TCC_SESSION_RE = /can't find session|session not found|no server running|error connecting to [^\r\n]*\(No such file or directory\)/i;

/**
 * Whether `name` is a live session on the TCC-authorized server, in the
 * same `{live, answered, cause}` shape {@link probeSession} already uses
 * for the default server: a wedged/unreachable TCC server, or any error
 * that isn't recognizably "absent" by {@link _ABSENT_TCC_SESSION_RE}
 * (`answered: false`), is kept distinct from a quick, definite "no such
 * session" answer (`answered: true, live: false`) — collapsing the two is
 * exactly what let a TCC probe failure read as "confirmed absent" (PRR-A
 * R-Gate HOLD, #2929, across two rounds: first just a timeout, then also a
 * fast-but-real connection/permission error). A caller that must never
 * claim success without a real answer (e.g. {@link killSession}) can tell
 * the two apart here, while {@link sessionSocketFlags}'s own simpler
 * boolean contract — fine for a low-stakes routing decision like which
 * socket to probe — stays exactly as it is.
 *
 * Runs the probe with stderr NOT redirected to `/dev/null`, unlike most of
 * this file's other probes: `execSync` captures a failed child's stderr
 * into the thrown error rather than echoing it to this process's own
 * stderr, so nothing is printed either way, and the classification above
 * needs the real text to work from.
 * @param {string} name - Session name
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @returns {{live: boolean, answered: boolean, cause: string|null}}
 */
function _probeTccSession(name, options = {}) {
  const execFn = options.execFn || _exec;
  try {
    execFn(`tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} has-session -t ${_target(name)}`, options);
    return { live: true, answered: true, cause: null };
  } catch (err) {
    return _notOnTccServer(err);
  }
}

/**
 * What a failed {@link _probeTccSession} says: the session is not there, or
 * nobody could tell.
 * @param {Error & {tcTimedOut?: boolean, stderr?: string}} err
 * @returns {{live: false, answered: boolean, cause: string|null}}
 */
function _notOnTccServer(err) {
  if (err && err.tcTimedOut) return { live: false, answered: false, cause: 'read-timed-out' };
  const message = String((err && (err.stderr || err.message)) || '');
  if (_ABSENT_TCC_SESSION_RE.test(message)) {
    return { live: false, answered: true, cause: null };
  }
  return { live: false, answered: false, cause: 'unexpected-error' };
}

/**
 * {@link _probeTccSession} without blocking the event loop (#4359).
 * @param {string} name - Session name, matched exactly
 * @returns {Promise<{live: boolean, answered: boolean, cause: string|null}>}
 */
function probeTccSessionAsync(name) {
  return _execAsync(['-L', module.exports.TCC_SOCKET, 'has-session', '-t', `=${String(name)}:`], DEFAULT_TIMEOUT)
    .then(() => ({ live: true, answered: true, cause: null }), _notOnTccServer);
}

/**
 * The `osascript` command line that bootstraps the TCC-authorized server
 * inside a real Terminal.app window. A process Terminal.app launches
 * inherits that app's own Full Disk Access grant (an operator-level,
 * one-time grant this code cannot make itself) — a launchd-spawned `tmux -L
 * ... new-session` has no such grant and would be just as unprivileged as
 * the default server, defeating the whole point of a separate socket.
 *
 * `-A` (#3148): without it, a TCC_SOCKET server that is already up and
 * already holds a session named {@link TCC_ANCHOR_SESSION} — because
 * {@link createSessionWithTccBootstrap}'s own eviction only fires when the
 * server holds NOTHING else, never when it holds other, real sessions too —
 * makes this `new-session` fail with `duplicate session: tc-tcc-anchor`
 * inside the Terminal.app window, where nothing surfaces the error back to
 * this process. `-A` makes tmux behave like `new-session` when the named
 * session is absent and a no-op attach when it already exists, so this
 * command always succeeds either way.
 * @returns {string}
 */
function _tccBootstrapCommand() {
  const tmuxCmd = `tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} new-session -A -d -s ${_escapeArg(TCC_ANCHOR_SESSION)} -c /tmp`;
  const appleScript = `tell application "Terminal" to do script ${JSON.stringify(tmuxCmd)}`;
  return `osascript -e ${_escapeArg(appleScript)}`;
}

/**
 * Whether the TCC-authorized server ({@link TCC_SOCKET}) is up but holds no
 * live session other than {@link TCC_ANCHOR_SESSION} — the shape of a
 * server that was bootstrapped once (so it is running, and `exit-empty`
 * never tore it down because the anchor kept it alive) but never actually
 * went on to host a real, protected-cwd session, e.g. because every launch
 * since then found it unable to read `cwd` and fell through this file's own
 * default-server fallback instead (#3148). Such a server is safe to evict
 * and recreate — unlike a {@link _tccServerRunning} `true` that also holds
 * other real sessions, which this must never kill out from under.
 *
 * Only called once {@link _tccServerRunning} has already confirmed a server
 * answers {@link TCC_SOCKET} — same precondition {@link probeTccReadable}'s
 * `options.socket` form documents, for the same reason.
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @returns {boolean}
 */
function _tccAuthorizedServerHoldsOnlyAnchor(options = {}) {
  const execFn = options.execFn || _exec;
  try {
    const output = execFn(
      `tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} list-sessions -F '#{session_name}'`,
      options
    );
    const names = String(output).split('\n').map((line) => line.trim()).filter(Boolean);
    return names.every((sessionName) => sessionName === TCC_ANCHOR_SESSION);
  } catch (err) {
    return false;
  }
}

/**
 * Bootstrap the TCC-authorized server by opening it inside a real
 * Terminal.app window via `osascript`, when {@link createSessionWithTccBootstrap}
 * finds it absent or unable to read a protected `cwd`. `do script` types the
 * command into an interactive shell rather than running it synchronously
 * within `osascript`'s own process, so this function's return does not mean
 * the server is up yet — the caller re-probes afterward and fails closed if
 * it still isn't (PRR-B Round 2, #2625).
 *
 * Exported, and always called through `module.exports.bootstrapTccAuthorizedServer`
 * from {@link createSessionWithTccBootstrap} rather than the closure-local
 * name, so tests can stub it and never open a real Terminal.app window —
 * the same reason {@link createSessionWithTccBootstrap} itself calls
 * `module.exports.createSession` rather than the closure-local `createSession`.
 * @param {object} [options]
 * @param {(command: string, options: object) => string} [options.execFn] - Injected `_exec`-shaped runner
 * @returns {void}
 */
function bootstrapTccAuthorizedServer(options = {}) {
  const execFn = options.execFn || _exec;
  log.info('Bootstrapping the TCC-authorized tmux server via Terminal.app', { socket: module.exports.TCC_SOCKET });
  execFn(_tccBootstrapCommand(), { timeout: 10000 });
}

/**
 * The TCC-authorized server's `new-session` command line for the real
 * session. Built apart from `_newSessionCommand` itself — that function (and
 * `createSession`'s cosmetic follow-up calls) address the default server by
 * construction, and threading a server flag through every one of their
 * `_exec` calls for this one bootstrap path was judged not worth the risk to
 * an already heavily-tested, exported function — but shares its env-flag
 * building with it via {@link _envFlags}. Supports exactly the fields the
 * bootstrap needs — `cwd`, `command`, `env` — not the cosmetic
 * history-limit/status-bar setup `createSession` also applies, which stays a
 * default-server-only nicety (`docs/areas.json`-adjacent scope decision, not
 * an oversight).
 * @param {string} name - Session name, already validated
 * @param {object} [options]
 * @param {string} [options.cwd]
 * @param {string} [options.command]
 * @param {object} [options.env]
 * @returns {string}
 */
function _tccNewSessionCommand(name, options = {}) {
  // `-x`/`-y` (#3167): the same wide starting geometry as `_newSessionCommand`
  // — a protected-cwd session has no less need of it than a default-server one.
  // `-P -F` (#3257): print the pane and server identity this new-session just
  // created, the same way `_newSessionCommand` does, so `createSessionWithTccBootstrap`
  // can record a real `born.paneId`/`born.server` instead of nulling both out.
  let cmd = `tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} new-session -d -x ${DEFAULT_TMUX_COLS} -y ${DEFAULT_TMUX_ROWS} -P -F ${_escapeArg(`#{pane_id} ${_SERVER_FORMAT}`)} -s ${_escapeArg(name)}`;
  if (options.cwd) cmd += ` -c ${_escapeArg(options.cwd)}`;
  cmd += _envFlags(options.env && typeof options.env === 'object' ? options.env : null);
  if (options.command) cmd += ` ${_escapeArg(options.command)}`;
  return cmd;
}

/**
 * Create `name` on the default tmux server as a transparent proxy into the
 * same-named session on the TCC-authorized server: its one and only command
 * is to attach there, in UTF-8 (`-u`, matching the engine panes' own
 * attachment), with the proxy's OWN status line off (`status off`) so only
 * the real session's status bar — already configured when it was created —
 * ever shows.
 *
 * Carries `options.env` onto the proxy's own session environment the same
 * way {@link _tccNewSessionCommand} carries it onto the real session (#2929
 * follow-up, issue comment #6699775329): `readSessionEnv` reads
 * `TANGLECLAW_LAUNCH_ID`/`TANGLECLAW_PROJECT_ID` from whichever server's
 * session answers `name` first, which in practice is this proxy on the
 * default server — an empty environment there read as "unlaunched" even
 * though the real, TCC-authorized session had it all along.
 * @param {string} name - Session name, already validated
 * @param {object} [options] - As {@link createSessionWithTccBootstrap} takes; only `options.env` is read here
 * @returns {void}
 */
function _createTccAttachProxy(name, options = {}) {
  const attachCommand = `tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} -u attach -t ${_target(name)}`;
  const envFlags = _envFlags(options.env && typeof options.env === 'object' ? options.env : null);
  _exec(`tmux new-session -d -s ${_escapeArg(name)}${envFlags} ${_escapeArg(attachCommand)}`);
  try {
    _exec(`tmux set-option -t ${_target(name)} status off`);
  } catch (err) {
    log.warn('Failed to turn off the TCC attach proxy\'s own status line', { name, error: err.message });
  }
}

/**
 * Recover only the non-secret launch identity needed on a rebuilt attach
 * proxy. The real TCC session is the source of truth; a failed read throws so
 * recovery preserves the live backing pane without creating an unbound proxy.
 * @param {string} name
 * @param {object} [options]
 * @returns {Object<string, string>}
 */
function _readTccProxyEnvironment(name, options = {}) {
  const out = _exec(
    `tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} show-environment -t ${_target(name)}`,
    options
  );
  const env = {};
  for (const line of String(out).split('\n')) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const key = line.slice(0, at);
    if (LAUNCH_IDENTITY_KEYS.includes(key)) env[key] = line.slice(at + 1);
  }
  return env;
}

/**
 * Require the live TCC pane to carry the identity the active DB session
 * expects before adopting it or rebuilding a same-named proxy (#3769).
 * Values are never logged; only mismatching key names are returned.
 * @param {Object<string, string>} env
 * @param {{launchId:string, projectId:string, workspaceId:string}|null} expected
 * @returns {{ok:boolean, mismatched:string[]}}
 */
function _matchesExpectedTccIdentity(env, expected) {
  if (!expected || typeof expected !== 'object') {
    return { ok: false, mismatched: ['expected-identity'] };
  }
  const pairs = [
    ['TANGLECLAW_LAUNCH_ID', expected.launchId],
    ['TANGLECLAW_PROJECT_ID', expected.projectId],
    ['TANGLECLAW_WORKSPACE_ID', expected.workspaceId]
  ];
  const mismatched = pairs
    .filter(([, value]) => typeof value !== 'string')
    .map(([key]) => key);
  for (const [key, value] of pairs) {
    if (typeof value === 'string' && env[key] !== value) mismatched.push(key);
  }
  return { ok: mismatched.length === 0, mismatched };
}

/**
 * Probe a session's operator-visible default proxy, then recover it when the
 * real TCC-backed engine session is still live (#3769). The live backing pane
 * is authoritative: failure to recreate the convenience proxy must never be
 * converted into a false crash or an orphan cleanup that kills live work.
 *
 * @param {string} name
 * @param {object} [options]
 * @returns {{live: boolean, answered: boolean, cause: string|null, backingSocket?: string, proxyRecovered?: boolean}}
 */
function probeSessionWithTccRecovery(name, options = {}) {
  const primary = probeSession(name, { ...options, recoverTcc: false });
  if (primary.live || !primary.answered || !isValidSessionName(name)) return primary;

  const tcc = _probeTccSession(name, options);
  if (!tcc.answered) {
    return { live: false, answered: false, cause: tcc.cause || 'tcc-probe-failed' };
  }
  if (!tcc.live) return primary;

  let env;
  try {
    env = _readTccProxyEnvironment(name, options);
  } catch (err) {
    log.warn('Could not verify a same-named TCC session before proxy recovery', {
      name, socket: module.exports.TCC_SOCKET, error: err.message
    });
    return { live: false, answered: false, cause: 'tcc-identity-read-failed' };
  }
  const identity = _matchesExpectedTccIdentity(env, options.expectedIdentity || null);
  if (!identity.ok) {
    log.warn('Refused to adopt a same-named TCC session whose launch identity does not match the active DB session', {
      name, socket: module.exports.TCC_SOCKET, mismatched: identity.mismatched
    });
    return { live: false, answered: false, cause: 'tcc-identity-mismatch' };
  }

  let proxyRecovered = false;
  try {
    _createTccAttachProxy(name, { env });
    proxyRecovered = probeSession(name, { ...options, recoverTcc: false }).live;
    if (proxyRecovered) {
      log.warn('Recreated a missing default-server attach proxy for a live TCC session', {
        name, socket: module.exports.TCC_SOCKET
      });
    }
  } catch (err) {
    // A concurrent recovery may have won the same-name race. Re-probe before
    // calling it a failure, and either way preserve the live TCC verdict.
    proxyRecovered = probeSession(name, { ...options, recoverTcc: false }).live;
    if (!proxyRecovered) {
      log.warn('Could not recreate a missing attach proxy; preserving the live TCC session', {
        name, socket: module.exports.TCC_SOCKET, error: err.message
      });
    }
  }
  return {
    live: true,
    answered: true,
    cause: proxyRecovered ? 'attach-proxy-recreated' : 'tcc-backing-live',
    backingSocket: module.exports.TCC_SOCKET,
    proxyRecovered
  };
}

/**
 * The two guard modules {@link createRoleGuardWrapperScripts} (`lib/merge-role-guard.js`,
 * not in this file) writes a `require()` of into the generated `gh`/`curl`/`tmux`
 * PATH-wrapper scripts, by their own basename inside the wrapper directory —
 * never the checkout's absolute path once {@link _stageTccSafeWrapperModules}
 * has staged a copy there.
 */
const TCC_SAFE_WRAPPER_MODULES = Object.freeze(['merge-role-guard.js', 'tmux-guard.js']);
const TCC_SAFE_WRAPPER_SCRIPTS = Object.freeze(['gh', 'curl', 'tmux']);

/**
 * The directory `lib/merge-role-guard.js#createRoleGuardWrapperScripts` wrote
 * the `gh`/`curl`/`tmux` PATH-wrapper scripts into for this session, found on
 * its own `PATH` by basename rather than read from the store's live base
 * directory (`lib/sessions.js#_mergeRoleGuardWrapperDir`'s own
 * `store._getBasePath()` is this file's one dependency to avoid — `lib/tmux.js`
 * has no business importing the store). Falling back to
 * `merge-role-guard-wrapper` under the base directory (`~/.tangleclaw`, or
 * `TANGLECLAW_HOME`, #4010) only when PATH carries no such entry
 * at all (a launch that never ran `_paneEnvironment`, e.g. a bare test).
 * @param {string|undefined|null} envPath - `options.env.PATH` as given to {@link createSessionWithTccBootstrap}
 * @returns {string} The wrapper directory to stage into
 */
function _tccSafeWrapperDir(envPath) {
  if (typeof envPath === 'string' && envPath !== '') {
    const fromPath = envPath.split(path.delimiter).find((dir) => path.basename(dir) === 'merge-role-guard-wrapper');
    if (fromPath) return fromPath;
  }
  return path.join(_tccSeams.baseDir(), 'merge-role-guard-wrapper');
}

/**
 * Stage `lib/merge-role-guard.js` and `lib/tmux-guard.js` into the session's
 * own merge-role-guard-wrapper directory, and rewrite the generated `gh`,
 * `curl`, and `tmux` wrapper scripts there to `require()` the staged copy
 * instead of the checkout's own absolute path (#3108 secondary bug).
 *
 * `createRoleGuardWrapperScripts` substitutes each wrapper's `require()` with
 * `__filename` — this module's own absolute path inside the checkout — at
 * write time. For a checkout living under `~/Documents` (every `TC-Lane-*`
 * clone on this host), that absolute path is exactly the TCC-protected
 * location the whole bootstrap in this file exists to route sessions AROUND;
 * a wrapper that still `require()`s it is exposed to the identical EPERM the
 * session itself was just protected from, the moment the default server (not
 * this one) loses `~/Documents` access while running `gh`/`curl`/`tmux`
 * through it. Staging a copy of each guard module into the wrapper directory
 * itself (already outside `~/Documents` — `~/.tangleclaw/...` or wherever
 * `TANGLECLAW_HOME` points) and repointing the `require()` there closes that
 * gap.
 *
 * Runs on every protected-cwd session creation, after `lib/sessions.js`'s own
 * `_paneEnvironment` has (re)generated the wrapper scripts for this launch —
 * never the other way around, or this would stage a fix the next
 * regeneration immediately overwrites. Best-effort and silent on any I/O
 * failure: a session must never fail to launch because this staging step
 * did not succeed, and an unstaged wrapper is no worse off than before this
 * existed — it just keeps `require()`ing the checkout path, exactly as it
 * already did.
 * No-ops immediately, before resolving any path at all (not even the
 * base-directory fallback), when `env` is not a real object: now that the
 * caller runs this unconditionally — not only for a protected `cwd` — a bare
 * call with no launch environment (the shape dozens of existing tests use,
 * `createSessionWithTccBootstrap(name, { cwd: os.tmpdir() })`) must never
 * reach for the host's own real `~/.tangleclaw/merge-role-guard-wrapper`
 * (PRR-A R1 BLOCKING 2, #3108).
 * @param {object|null} env - `options.env` as given to {@link createSessionWithTccBootstrap}
 * @returns {void}
 */
function _stageTccSafeWrapperModules(env) {
  if (!env || typeof env !== 'object') return;
  try {
    const wrapperDir = _tccSafeWrapperDir(env.PATH);
    if (!fs.existsSync(wrapperDir)) return;
    for (const moduleName of TCC_SAFE_WRAPPER_MODULES) {
      const src = path.join(__dirname, moduleName);
      if (!fs.existsSync(src)) continue;
      fs.copyFileSync(src, path.join(wrapperDir, moduleName));
    }
    for (const scriptName of TCC_SAFE_WRAPPER_SCRIPTS) {
      const scriptPath = path.join(wrapperDir, scriptName);
      if (!fs.existsSync(scriptPath)) continue;
      const contents = fs.readFileSync(scriptPath, 'utf8');
      const rewritten = contents.replace(
        /require\("[^"]*\/(merge-role-guard|tmux-guard)\.js"\)/g,
        (_match, moduleBasename) => `require("./${moduleBasename}.js")`
      );
      if (rewritten !== contents) fs.writeFileSync(scriptPath, rewritten);
    }
  } catch (err) {
    log.warn('Failed to stage TCC-safe wrapper modules outside ~/Documents', { error: err.message });
  }
}

/**
 * Create a new tmux session, routing through the TCC-authorized server
 * (`-L` {@link TCC_SOCKET}) whenever `options.cwd` is inside a TCC-protected
 * folder (`lib/tcc-folders.js`). Every other case — an unprotected `cwd` —
 * is unchanged: identical to calling {@link createSession} directly, on the
 * default server alone.
 *
 * A protected `cwd` always checks the TCC-authorized server FIRST, and a
 * default-server probe passing never pre-empts that check (#3108): the
 * default tmux server is `launchd`-parented, and macOS re-evaluates ITS
 * responsible process's Full Disk Access grant independently of the
 * TCC-authorized server's own (Terminal.app-inherited) one, so toggling FDA
 * for `tmux` in System Settings can make the default server transiently
 * pass a readability probe right at that moment, then lose `~/Documents`
 * access again with `EPERM` some 20-30 minutes later once `tccd` catches
 * up. A default-server probe is therefore never consulted BEFORE the
 * TCC-authorized server's own readability — only after it has already
 * failed (#3148, below).
 *
 * Only once the TCC-authorized server itself is absent or genuinely cannot
 * read `cwd` does this consult the default server at all, and only as a
 * last resort before paying for a Terminal.app/`osascript` bootstrap
 * (#3148): live forensic evidence on that issue showed the inverse of
 * #3108's usual failure mode is also real on this host — Terminal.app
 * itself can lack `~/Documents` Full Disk Access while the already-running
 * default server has it and is already hosting dozens of other sessions
 * under the same protected tree. Refusing the default server
 * unconditionally in that situation only trades a real outage for a
 * Terminal.app-window-leaking one. This narrows #3108's invariant rather
 * than reversing it: #3108's own regression tests all start from the
 * TCC-authorized server already being readable, so they never reach this
 * branch, which only runs after that server has already failed its own
 * probe.
 *
 * Before ever creating the real session on the TCC-authorized server, this
 * confirms that server can actually read `cwd` itself. If it's absent or
 * still can't read `cwd` AND the default server can't read it either, the
 * TCC-authorized server is bootstrapped via Terminal.app/`osascript`
 * ({@link bootstrapTccAuthorizedServer}) and re-probed once; if it STILL
 * can't after that, this fails closed (throws) rather than falling through
 * to `tmux -L <socket> new-session` directly, which — against a socket with
 * no server — would silently start one anyway, unprivileged and
 * launchd-owned, defeating the entire point of the separate socket (PRR-B
 * Round 2, #2625).
 * @param {string} name - Session name, already validated
 * @param {object} [options] - As {@link createSession} takes
 * @param {object} [options.born] - As {@link createSession} fills in; null when bootstrapped onto the TCC-authorized server, since that session is not the one `createSession`'s own `new-session -P -F` printed from
 * @returns {boolean} Whether a session was created (either path)
 * @throws {Error} When a test would start it on the machine's own server ({@link _refusesHostSessionUnderTest})
 */
function createSessionWithTccBootstrap(name, options = {}) {
  // Before the protectedCwd branch, and regardless of it (PRR-A R1 BLOCKING
  // 2, #3108): the wrapper directory `_stageTccSafeWrapperModules` repairs is
  // ONE shared location (`lib/sessions.js#_mergeRoleGuardWrapperDir`), not
  // one per session. `_paneEnvironment` regenerates its gh/curl/tmux scripts
  // on EVERY launch, protected cwd or not — so running the repair only for a
  // protected cwd would leave the very next unprotected-cwd launch to
  // silently undo it for every session already sharing that directory.
  // Through the exported reference, so a test can stub it without
  // exercising real filesystem I/O against a real wrapper directory.
  // `_stageTccSafeWrapperModules` itself no-ops when `options.env` is absent
  // (a bare test call with no launch environment), so this never reaches
  // for the host's real `~/.tangleclaw` from such a call.
  module.exports._stageTccSafeWrapperModules(options.env);

  const cwd = options.cwd;
  const home = _tccSeams.homedir();
  const protectedCwd = Boolean(cwd) && tccFolders.projectPathIsProtected(cwd, home);
  if (!protectedCwd) {
    return module.exports.createSession(name, options);
  }
  if (!isValidSessionName(name)) {
    throw new Error(`Invalid tmux session name: "${name}"`);
  }
  // Only on this path: the unprotected one above goes through `createSession`,
  // which checks for itself, and which a test may have replaced.
  _assertNotHostSessionUnderTest(name);
  if (hasSession(name)) {
    log.warn('Session already exists', { name });
    return false;
  }
  // The anchor can die (its shell exits, its Terminal.app window closes)
  // while a sibling session keeps the SERVER itself alive, and the
  // readability probe below now targets the anchor by name -- so it must be
  // confirmed alive, and recreated if not, before every probe (#3130).
  let serverRunning = _tccServerRunning();
  if (serverRunning) module.exports.ensureTccAnchorAlive();
  if (!serverRunning || !probeTccReadable(cwd, { socket: module.exports.TCC_SOCKET })) {
    // #3148 — only reached once the TCC-authorized server has already
    // failed its own probe (absent, or genuinely unreadable): if the
    // default server can read `cwd` right now, use it directly rather than
    // opening/leaking a Terminal.app window for a bootstrap that may not
    // even be needed. Does not reopen #3108 — that fix's invariant is about
    // never letting a default-server pass pre-empt the TCC-authorized
    // server's own check; TCC-authorized is still checked first,
    // unconditionally, on every call, above this line.
    if (_tmuxServerRunning() && probeTccReadable(cwd)) {
      log.info('TCC-authorized tmux server is absent or cannot read cwd, but the default tmux server can read it right now; using the default server directly (#3148)', { cwd });
      return module.exports.createSession(name, options);
    }
    log.info('TCC-authorized tmux server is absent or cannot read cwd, and the default server cannot read it either; bootstrapping via Terminal.app', { cwd, socket: module.exports.TCC_SOCKET });
    // #3148 — a server that is up but holds nothing beyond the anchor
    // session is a stale leftover from a prior bootstrap that never went on
    // to host a real session (e.g. every attempt since then took the
    // default-server fallback just above instead); evicting it before
    // bootstrapping again avoids `new-session` failing inside the
    // Terminal.app window with `duplicate session: tc-tcc-anchor`, where
    // nothing can report that failure back to this process. A server
    // holding other, real sessions is left alone — only
    // `_tccBootstrapCommand`'s own `-A` flag protects that case.
    if (serverRunning && module.exports._tccAuthorizedServerHoldsOnlyAnchor()) {
      log.info('Evicting the stale TCC-authorized tmux server (holds only the anchor session) before bootstrapping a fresh one', { socket: module.exports.TCC_SOCKET });
      try {
        _exec(`tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} kill-server`);
      } catch (err) {
        log.warn('Failed to evict the stale TCC-authorized tmux server', { error: err.message });
      }
    }
    // Through the exported reference, not the closure-local function: tests
    // stub this so they never open a real Terminal.app window, exactly the
    // reason the fallback above calls `module.exports.createSession`.
    module.exports.bootstrapTccAuthorizedServer();
    _tccSeams.settle();
    serverRunning = _tccServerRunning();
    if (serverRunning) module.exports.ensureTccAnchorAlive();
    if (!serverRunning || !probeTccReadable(cwd, { socket: module.exports.TCC_SOCKET })) {
      throw new Error(
        `TCC-authorized tmux server ("${module.exports.TCC_SOCKET}") is still absent or cannot read "${cwd}" after a bootstrap attempt; ` +
        'failing closed rather than auto-starting an unauthorized server under launchd.'
      );
    }
  }
  log.info('Bootstrapping a TCC-protected launch onto the TCC-authorized tmux server', { name, cwd, socket: module.exports.TCC_SOCKET });
  // A prior real session under this exact name can still be alive on
  // TCC_SOCKET even though the default-server proxy that named it is gone
  // (#2929 follow-up, issue comment #6699775329): `killSession` used to kill
  // only the default proxy, so a kill+relaunch left the real session
  // orphaned there, and this `new-session` crashed with "duplicate session".
  // Best-effort: an absent orphan ({@link _ABSENT_TCC_SESSION_RE}) is the
  // common case, not a failure, and is never logged. Anything else — a
  // timeout, a permission/connection error — is a different signal
  // entirely: the TCC-authorized server may not be healthy right before
  // this function is about to create a real session on it, and is logged
  // rather than left silent (R3/R4, #2929: PRR-A R-Gate HOLD, two rounds),
  // though still not treated as fatal here: the probe/create calls
  // immediately below are what actually decide whether to proceed or fail
  // closed.
  try {
    _exec(`tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} kill-session -t ${_target(name)}`);
  } catch (err) {
    const message = String((err && (err.stderr || err.message)) || '');
    if (!_ABSENT_TCC_SESSION_RE.test(message)) {
      log.warn('Orphan cleanup on the TCC-authorized server failed unexpectedly before bootstrapping a new session', {
        name, socket: module.exports.TCC_SOCKET, error: err.message, timedOut: Boolean(err && err.tcTimedOut)
      });
    }
  }
  const printed = _exec(_tccNewSessionCommand(name, options));
  _surveyPaneIsNew(name);
  _createTccAttachProxy(name, options);
  // #3212 Phase 1.2, PRR-A R1 BLOCKING C1: both the real session (just created, on
  // `TCC_SOCKET`) and the attach proxy just created above (on the default server, carrying the
  // SAME `options.env`) have whatever ephemeral secret this launch handed them — scrub both
  // right after creation, same as the plain `createSession` path above. Gated the same way:
  // nothing extra for an ordinary launch that never carries one of these keys.
  if (module.exports._envCarriesEphemeralSecret(options.env)) {
    module.exports.scrubSessionLaunchSecrets(name);
  }
  if (options.born && typeof options.born === 'object') {
    // #3257: now printed by this path too (`_tccNewSessionCommand`'s own
    // `-P -F`) — the real pane id and server identity on the TCC-authorized
    // server that actually hosts this session, not the attach proxy's own
    // (irrelevant) pane on the default one. Malformed/missing output (tmux
    // ran but printed nothing usable) leaves both null, same as before.
    const made = /^(%\d+) (\d+\.\d+)$/.exec(String(printed));
    options.born.paneId = made ? made[1] : null;
    options.born.server = made ? made[2] : null;
  }
  log.info('Created tmux session (TCC-authorized server, attach proxy on default)', { name });
  return true;
}

/**
 * How many pane rows to read when locating a composer that holds a draft. Deep
 * enough for a multi-row draft plus the rows the engine draws below it; a
 * composer taller than this is reported as not located rather than guessed at.
 */
const DRAFT_TAIL_LINES = 80;

/**
 * The pane reads the draft capture makes, as seams so tests can hand it real
 * captured bytes without a live engine. Production reads the pane itself.
 */
const _draftSeams = {
  cursorInfo: (session) => cursorInfo(session),
  capturePane: (session, options) => capturePane(session, options),
  saveDraft: (attemptKey, draft) => require('./draft-store').saveDraft(attemptKey, draft),
  sessionCreatedAt: (session) => sessionCreatedAt(session),
  // Lets the engine repaint after a line-kill before the composer is re-read.
  settle: () => execSync('sleep 0.2')
};

/**
 * The attempt a draft belongs to: the caller's session id when it has one, else
 * the pane's own identity (its name and tmux creation time), which a relaunch
 * under the same name changes. Null when neither can be established.
 *
 * @param {string} session - tmux session name.
 * @param {string|null} attemptKey - The caller's key (`draftStore.sessionAttemptKey`).
 * @returns {string|null}
 */
function _draftAttemptKey(session, attemptKey) {
  if (attemptKey) return attemptKey;
  const created = _draftSeams.sessionCreatedAt(session);
  return created && created.createdAt ? `${session}@${created.createdAt}` : null;
}

/**
 * What the composer holds, read the way the wake gate reads it (#1507).
 *
 * The composer is found from the engine's own declared profile and the cursor,
 * never by line position: every modern TUI draws a status footer BELOW its
 * composer, so "the last non-empty line" is the footer, and reading it logged
 * chrome as the operator's draft on every injection while the real draft was
 * destroyed unrecorded. The reading itself is `medusa-wake.readComposerDraft`,
 * the one definition of where the composer is and what in it was typed; this
 * function only gathers the pane, the cursor and the engine's profile for it.
 *
 * Never throws: it runs ahead of a delivery and must not stop one.
 *
 * @param {string} session - tmux session name.
 * @param {string|null|undefined} engineId - The session's engine. An
 *   `openclaw:<connection>` id is read as `openclaw`.
 * @param {object} [pane] - A {@link readPaneAsync} answer to judge instead of reading the pane here.
 * @returns {{state: 'empty'|'draft'|'not-located', text: string, reason: (string|null),
 *   draftPresent: (boolean|null), rows: number, complete: boolean}}
 */
function _readDraft(session, engineId, pane) {
  const notLocated = (reason) => ({ state: 'not-located', text: '', reason, draftPresent: null, rows: 0, complete: false });
  const baseId = typeof engineId === 'string' && engineId ? engineId.split(':')[0] : null;
  if (!baseId) return notLocated('the session\'s engine is unknown');
  let wake;
  try {
    // Lazy: medusa-wake reads panes through this module.
    wake = require('./medusa-wake');
  } catch (err) {
    return notLocated(`the composer profiles could not be loaded: ${err.message}`);
  }
  const profile = wake.ENGINE_WAKE_PROFILES[baseId];
  if (!profile) return notLocated(`engine "${baseId}" declares no composer profile`);

  let cursor;
  try {
    cursor = pane ? pane.cursor : _draftSeams.cursorInfo(session);
  } catch (err) {
    return notLocated(`the cursor could not be read: ${err.message}`);
  }
  if (!cursor) return notLocated('the cursor position was unavailable');
  const { lines } = pane ? pane.cap : _draftSeams.capturePane(session, { lines: DRAFT_TAIL_LINES });
  return wake.readComposerDraft(lines, cursor, profile);
}

/** Most line-kills one prompt clear sends for text the switchboard may remove, however many rows it filled. */
const MAX_RESIDUE_LINE_KILLS = 12;

/**
 * Composer text with every space and line break removed, so text a composer
 * wrapped one way compares equal to the same text wrapped another.
 * @param {string} text - Composer text.
 * @returns {string}
 */
function _flatComposer(text) {
  return String(text || '').replace(/[\s\u00a0]+/g, '');
}

/**
 * Send one line-kill to a session's prompt, clearing one soft-wrapped visual
 * row per call — the same contract every engine is sent on, even though the
 * literal keystroke is engine-aware. Never throws: a prompt that could not be
 * cleared is logged, and the caller decides what that means.
 *
 * `C-u` is the terminal line-kill convention, and what every engine but one
 * is sent. Antigravity's TUI binds `ctrl+u` at the top level to `KeyHalfPageUp`
 * (scroll the message viewport), so it never reaches `EditArea`
 * (`charmbracelet/bubbles/textarea`) at all — `_clearPromptLine`'s read-after-
 * clear loop then sees the composer unchanged and reports residue (#2716).
 * Neither `C-a` (`LineStart`) nor `C-k` (`DeleteAfterCursor`) is intercepted by
 * that top-level keymap, and sending both — cursor to the start of the current
 * wrapped row, then delete to its end — clears exactly that one row, matching
 * what every other engine's `C-u` already does here.
 * @param {string} session - Session name.
 * @param {string|null} [engineId] - The session's engine, which selects the keystroke.
 * @returns {boolean} Whether the keystroke was sent.
 */
function _lineKill(session, engineId = null) {
  try {
    _exec(`tmux send-keys -t ${_target(session)} ${_lineKillKeys(engineId).join(' ')}`);
    return true;
  } catch (err) {
    log.warn('Could not clear the prompt before pasting', { session, engineId, error: err.message });
    return false;
  }
}

/**
 * The keystrokes of one line-kill, by engine: see {@link _lineKill}.
 * @param {string|null} engineId - The session's engine.
 * @returns {string[]}
 */
function _lineKillKeys(engineId) {
  return engineId === 'antigravity' ? ['C-a', 'C-k'] : ['C-u'];
}

/**
 * Clear whatever is typed at a session's prompt, recording a draft first.
 *
 * `C-u` is the terminal line-kill convention and is what a human sends by hand
 * before injecting. It is best-effort by nature: an app that does not implement
 * line-kill simply ignores it.
 *
 * The prompt is cleared even when the composer cannot be located, because not
 * clearing is worse: `paste-buffer` appends, so an operator's half-typed text
 * and ours would be submitted together as one instruction nobody wrote (#812).
 * What that costs is recorded honestly — a draft that was observed is kept in
 * the private draft store (`lib/draft-store.js`) and the log says where, an
 * empty composer records nothing, and a composer that could not be read logs
 * that no draft was captured and why (#1507).
 *
 * Never throws; a failure to read or clear must not stop the caller's delivery.
 *
 * It yields what it needs done to the pane, `'read'` or `'kill'`, and is told what
 * came of it: a `_readDraft` answer, or whether the keystroke was sent. So the
 * send that holds the thread and the one that does not (#4129) clear by the same
 * rules.
 *
 * @param {string} session - Session name
 * @param {string|null} [engineId] - The session's engine, which locates its composer.
 * @param {string|null} [attemptKey] - The attempt the pane belongs to, which keys
 *   the draft store; derived from the pane itself when absent.
 * @yields {'read'|'kill'}
 * @returns {{state: string, text: string, reason: (string|null), draftPresent: (boolean|null), rows: number, complete: boolean,
 *   strandedNudgeResidue?: boolean, terminalReplyResidue?: boolean}} From `_readDraft`; either flag means
 *   text the switchboard would have removed is still there, and the caller must not paste.
 */
function* _clearPromptSteps(session, engineId, attemptKey = null) {
  let draft;
  try {
    draft = yield 'read';
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- the read runs ahead of a delivery and must never stop one; the failure is recorded below as an uncaptured draft
    draft = { state: 'not-located', text: '', reason: `the pane could not be read: ${err.message}`, draftPresent: null, rows: 0, complete: false };
  }

  // A composer holding only the switchboard's own nudge, stranded by a lost
  // Enter, holds nothing the operator typed (#1621). Keeping it would file the
  // switchboard's text in the operator's draft store on every recovery.
  let ownNudge = false;
  if (draft.state === 'draft' && draft.complete) {
    try {
      ownNudge = require('./medusa-wake').isOwnNudge(draft.text);
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- the check runs ahead of a delivery and must never stop one; an unchecked draft is kept, the safe default
      log.warn('Could not check whether the prompt holds a stranded switchboard nudge; keeping it as a draft', { session, error: err.message });
    }
  }

  // A device-attributes reply the terminal typed into the composer (#2555) is
  // no more the operator's than the nudge is, and is not kept either.
  let replyResidue = false;
  if (!ownNudge && draft.state === 'draft' && draft.rows === 1) {
    try {
      replyResidue = require('./medusa-wake').isTerminalReplyResidue(draft.text);
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- the check runs ahead of a delivery and must never stop one; an unchecked draft is kept, the safe default
      log.warn('Could not check whether the prompt holds a terminal reply; keeping it as a draft', { session, error: err.message });
    }
  }

  // Kept BEFORE the clear, so the draft is on disk by the time `C-u` destroys
  // it. The text goes to the private draft store, never the log: logs carry
  // names, never payloads, and a half-typed line can hold a secret.
  let kept = null;
  if (draft.state === 'draft' && !ownNudge && !replyResidue) {
    try {
      const key = _draftAttemptKey(session, attemptKey);
      if (!key) throw new Error('the pane\'s attempt could not be identified');
      kept = _draftSeams.saveDraft(key, { engineId: engineId || null, text: draft.text, rows: draft.rows, complete: draft.complete });
    } catch (err) {
      log.warn('A draft at the prompt could not be kept before clearing it', { session, engineId, error: err.message });
    }
  }

  if (!(yield 'kill')) return draft;

  if (ownNudge || replyResidue) {
    // A stranded nudge wraps across several rows, and a line-kill clears only
    // the row it is sent on in some engines and all of them in others: which,
    // is the engine's behaviour, not ours. Anything left would be submitted
    // together with the fresh paste as one garbled instruction. So the
    // composer is read again after each line-kill, and another is sent while
    // what remains is still part of what was there, up to one per row it
    // filled. A line-kill sent from the end of the last row leaves the text's
    // head behind, so what is left must be how it began: what is left after
    // the last line-kill allowed, anything else (the operator typed meanwhile,
    // even a few characters), or a composer that cannot be read, makes the
    // caller refuse to paste.
    const what = ownNudge ? 'stranded switchboard nudge' : 'terminal reply';
    const was = _flatComposer(draft.text);
    const allowed = Math.min(Math.max(draft.rows, 1), MAX_RESIDUE_LINE_KILLS);
    let sent = 1;
    let after;
    for (;;) {
      try {
        after = yield 'read';
      } catch (err) {
        // prawduct:allow prawduct/broad-except -- an unreadable composer after the clear is treated as leftover text, the safe direction
        after = { state: 'not-located', reason: err.message };
      }
      if (after.state === 'empty') break;
      const left = after.state === 'draft' ? _flatComposer(after.text) : '';
      if (!left || !was.startsWith(left) || sent >= allowed) break;
      if (!(yield 'kill')) break;
      sent += 1;
    }
    if (after.state !== 'empty') {
      log.warn(`A ${what} was not fully cleared from the prompt; not pasting after it`, {
        session, engineId, rows: draft.rows, lineKills: sent, after: after.state, reason: after.reason || null
      });
      return { ...draft, [ownNudge ? 'strandedNudgeResidue' : 'terminalReplyResidue']: true };
    }
    log.info(`Cleared a ${what} from the prompt before injecting`, { session, engineId, rows: draft.rows, lineKills: sent });
  } else if (kept) {
    // An opaque reference and a size — never the text, nor anything derived
    // from it: a digest of a short draft confirms a guess at it.
    log.info('Cleared a draft from the prompt before injecting; kept in the draft store', {
      session, engineId, draftRef: kept.draftRef, rows: kept.rows, chars: kept.chars
    });
  } else if (draft.state === 'not-located') {
    log.info('Cleared the prompt before injecting; draft not captured: composer not located', {
      session, engineId: engineId || null, reason: draft.reason, draftPresent: draft.draftPresent
    });
  }
  return draft;
}

/**
 * Clear a prompt while the thread waits: {@link _clearPromptSteps}, done at once.
 * @param {string} session - Session name
 * @param {string|null} [engineId] - The session's engine.
 * @param {string|null} [attemptKey] - The attempt the pane belongs to.
 * @returns {object} What {@link _clearPromptSteps} returns
 */
function _clearPromptLine(session, engineId, attemptKey = null) {
  const steps = _clearPromptSteps(session, engineId, attemptKey);
  let killed = false;
  let step = steps.next();
  while (!step.done) {
    try {
      if (step.value === 'kill') {
        killed = true;
        step = steps.next(_lineKill(session, engineId));
      } else {
        // The engine repaints after a line-kill before the composer is read again.
        if (killed) _draftSeams.settle();
        step = steps.next(_readDraft(session, engineId));
      }
    } catch (err) {
      step = steps.throw(err);
    }
  }
  return step.value;
}

/**
 * Kill a tmux session.
 *
 * Also kills a same-named session on the TCC-authorized server (#2929
 * follow-up, issue comment #6699775329): for a TCC-bootstrapped launch, the
 * default server only ever held an attach PROXY into the real session on
 * `TCC_SOCKET` — killing just the proxy left that real session orphaned
 * there, so the next launch under the same name crashed with tmux's own
 * "duplicate session" error instead of creating cleanly.
 *
 * Existence on each server is checked FIRST (`hasSession` for the default
 * server, {@link _probeTccSession} for `TCC_SOCKET`), so a `kill-session`
 * attempted only when that check already confirmed a session is there —
 * and a failure at that point is a REAL problem (a wedged server, a
 * permission error), never "there was nothing to kill." Unlike the
 * `catch {}` this replaced (R2 Round 3, #2929: PRR-A R-Gate HOLD), that
 * failure is neither swallowed nor reported as success: it is logged, and
 * the overall return value is `false` whenever any server that had a
 * session failed to have it killed, so a caller cannot read `true` while a
 * session — on either server — is still actually alive.
 *
 * Fails closed when the TCC-authorized server's own existence check never
 * answers at all (R3 Round 3, #2929: PRR-A R-Gate HOLD) — a genuine timeout
 * is "unknown," not "confirmed absent," and treating it as the latter would
 * read a wedged TCC server as nothing to clean up, then report success. The
 * kill is still attempted in that case (harmless against an absent
 * session), but an unanswered TCC probe makes this function return `false`
 * regardless of what happens on either server, since whether a TCC session
 * is still alive was never actually established.
 * @param {string} name - Session name
 * @returns {boolean} - Whether every session that existed under this name,
 *   on either server, was confirmed killed; `false` if nothing existed, if
 *   a session existed but its kill failed, or if the TCC-authorized
 *   server's existence could not be confirmed at all.
 */
function killSession(name) {
  const hadDefault = hasSession(name);
  const tccProbe = _probeTccSession(name);
  const tccUnknown = !tccProbe.answered;

  let tccOk = true;
  if (tccProbe.live || tccUnknown) {
    try {
      _exec(`tmux -L ${_escapeArg(module.exports.TCC_SOCKET)} kill-session -t ${_target(name)} ${tccUnknown ? '2>/dev/null' : ''}`.trim());
    } catch (err) {
      if (!tccUnknown) {
        tccOk = false;
        log.warn('Failed to kill the TCC-authorized session while killing a tmux session', { name, error: err.message });
      } else {
        log.warn('Could not confirm the TCC-authorized server\'s session existence before killing; attempted the kill anyway', { name, cause: tccProbe.cause });
      }
    }
  }
  const hadTcc = tccProbe.live || tccUnknown;

  // Re-checked rather than trusting `hadDefault`'s pre-kill snapshot: the
  // default server's attach PROXY (when there is one) has no command of
  // its own beyond attaching to the real session just killed above, so a
  // successful TCC-authorized kill can make the proxy exit on its own,
  // same as any other client watching a session that just disappeared. A
  // kill attempt that then finds nothing there is the TCC kill's own
  // success taking effect, never this one failing.
  const stillHasDefault = hasSession(name);
  let defaultOk = true;
  if (stillHasDefault) {
    try {
      _exec(`tmux kill-session -t ${_target(name)}`);
    } catch (err) {
      defaultOk = false;
      log.warn('Failed to kill the default-server session while killing a tmux session', { name, error: err.message });
    }
  }

  if (!hadDefault && !hadTcc) return false;
  log.info('Killed tmux session', {
    name, defaultKilled: hadDefault && defaultOk, tccKilled: tccProbe.live && tccOk, tccUnknown
  });
  return !tccUnknown && (!hadDefault || defaultOk) && (!tccProbe.live || tccOk);
}

/** Marks a delivery buffer as TangleClaw's to anyone reading `tmux list-buffers`. Nothing matches on it. */
const PASTE_BUFFER_PREFIX = 'tc-send-';

/**
 * Load text into a tmux buffer that belongs to one send, and return its name.
 *
 * Buffers belong to the tmux SERVER, which every session, test run and operator
 * on the host shares. A load with no name creates "the newest buffer", and a
 * paste with no name takes whichever buffer is newest at that moment, so two
 * senders loading at the same time can each paste the other's text. A name
 * drawn for this send alone ties the paste to this load. The name has to be
 * unguessable rather than merely distinct per process: tmux replaces the
 * contents of an existing name without complaint, so a collision cannot be
 * detected, only made not to happen. 128 random bits do that across processes,
 * pid namespaces and pid reuse, which a pid or a timestamp does not.
 *
 * The text reaches tmux in a private file and never on a command line, so no
 * command string, error message or log line holds it. The file takes the same
 * per-send token, is created exclusively and readable by this user only, and
 * is removed only when this call created it: a path that already existed is
 * someone else's.
 *
 * If the load fails or times out, the named buffer is deleted on the way out.
 * A load that timed out may still have reached the server.
 *
 * @param {string} text - The text to deliver; must not be empty
 * @returns {string} The buffer's name, for `_pasteNamedBuffer`
 * @throws {Error} When the file cannot be created or tmux refuses the load
 */
function _loadPasteBuffer(text) {
  const { bufferName, tmpFile } = _writePasteFile(text);
  try {
    _exec(`tmux load-buffer -b ${_escapeArg(bufferName)} ${_escapeArg(tmpFile)}`);
  } catch (err) {
    _deletePasteBuffer(bufferName);
    throw err;
  } finally {
    _dropPasteFile(tmpFile);
  }
  return bufferName;
}

/**
 * Write one send's text to the private file tmux loads it from, and name the
 * buffer it goes into: see {@link _loadPasteBuffer}.
 * @param {string} text - The text to deliver
 * @returns {{bufferName: string, tmpFile: string}} The caller removes the file.
 * @throws {Error} When the file cannot be created or written
 */
function _writePasteFile(text) {
  const token = crypto.randomBytes(16).toString('hex');
  const bufferName = `${PASTE_BUFFER_PREFIX}${token}`;
  const tmpFile = path.join(os.tmpdir(), `tangleclaw-paste-${token}.tmp`);
  const fd = fs.openSync(tmpFile, 'wx', 0o600);
  try {
    // `writeFileSync` on the descriptor keeps writing until all of it is
    // down; a single `writeSync` may stop short and load a truncated prompt.
    fs.writeFileSync(fd, text);
  } catch (err) {
    _dropPasteFile(tmpFile);
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  return { bufferName, tmpFile };
}

/**
 * Remove a paste file this process created.
 * @param {string} tmpFile - Its path
 * @returns {void}
 */
function _dropPasteFile(tmpFile) {
  try { fs.unlinkSync(tmpFile); } catch (_e) { /* ignore cleanup errors */ }
}

/**
 * Paste one named buffer into a session and delete it.
 *
 * The -p flag inserts bracketed-paste control codes (CSI 200~ / CSI 201~)
 * when the target app advertises bracketed-paste mode. Without -p, tmux
 * replaces every LF with CR (its documented default), which collapses
 * multi-line payloads into a single line inside TUIs like Claude Code (#75).
 *
 * `-d` deletes the buffer once pasted. Buffers are server-global, so one left
 * behind per send accumulates for the life of the server: one install held
 * 3,331, all command-bar sends and switchboard nudges (#438). The flag sits
 * after `-t` so the #75 source pin on `-p -t` keeps reading as written.
 *
 * tmux keeps the buffer when the paste fails, so a failed or timed-out paste
 * deletes it here. There is no second attempt and no other buffer is ever
 * pasted in its place: the newest unnamed buffer is the operator's copy or
 * another sender's text.
 *
 * What can still be left behind: a process killed between the load and the
 * paste leaves its buffer until the tmux server exits, and so does a command
 * that timed out here and reached the server only after the delete. Such a
 * buffer is never what an unnamed read or paste picks, and `buffer-limit` does
 * not evict it. Nothing sweeps by prefix, because a sweep cannot tell a
 * leftover from another process's buffer between its load and its paste.
 *
 * @param {string} session - Session name
 * @param {string} bufferName - The name `_loadPasteBuffer` returned
 * @throws {Error} tmux's own error when the paste fails
 */
function _pasteNamedBuffer(session, bufferName) {
  try {
    _exec(`tmux paste-buffer -p -t ${_target(session)} -d -b ${_escapeArg(bufferName)}`);
  } catch (err) {
    _deletePasteBuffer(bufferName);
    throw err;
  }
}

/**
 * Delete one named delivery buffer after a failed send. Best effort.
 *
 * Never throws: the caller is already reporting the failure that matters, and
 * "unknown buffer" is the expected answer when the failed command never
 * created it or had already deleted it. tmux's complaint is discarded for the
 * same reason.
 *
 * @param {string} bufferName - The exact buffer to delete; never a pattern
 * @returns {boolean} Whether tmux reported deleting it
 */
function _deletePasteBuffer(bufferName) {
  try {
    execFileSync('tmux', ['delete-buffer', '-b', bufferName], { timeout: DEFAULT_TIMEOUT, stdio: 'ignore', env: _defaultChildEnv() });
    return true;
  } catch (_e) {
    return false;
  }
}

/**
 * Best-effort: cancel a stray copy-mode overlay on `session`'s pane before a
 * write that assumes the pane is at its normal prompt (#3130).
 *
 * `send-keys -X cancel` on a pane that is NOT in copy-mode exits non-zero
 * ("not in a mode") — not the silent no-op it might look like — so this is
 * always wrapped and its result discarded: a session with no overlay to
 * clear is the ordinary case, not a failure worth logging.
 *
 * Also cancels copy-mode on the INNER `TCC_SOCKET` pane when `session` is
 * TCC-bootstrapped (#3247): the default-server send above only ever reaches
 * the thin attach-proxy's own outer client ({@link _isTccAttachProxyPane}),
 * never the real pane a TCC-protected session actually types into, so a
 * copy-mode overlay there survived this call entirely before this fix —
 * exactly the "frozen scrollback" shape #3130 exists to prevent, just on
 * the one socket this function never looked at. Reuses {@link
 * _resolveCapturePaneTarget}'s own proxy detection (#3182) rather than
 * re-deriving it a second way; its `socketFlag` is `''` for an ordinary
 * session, so the extra send is skipped entirely there, at no extra cost.
 * @param {string} session - Session name
 * @returns {void}
 */
function _cancelStrayCopyMode(session) {
  try {
    _exec(`tmux send-keys -t ${_target(session)} -X cancel`);
  } catch (_err) {
    // Expected when the pane was never in copy-mode; nothing to report.
  }
  const { socketFlag } = module.exports._resolveCapturePaneTarget(session);
  if (socketFlag) {
    try {
      _exec(`tmux ${socketFlag}send-keys -t ${_target(session)} -X cancel`);
    } catch (_err) {
      // Expected when the inner pane was never in copy-mode either.
    }
  }
}

/**
 * Send keys to a tmux session.
 *
 * The prompt is cleared before pasting unless `clearPrompt` is false. tmux
 * `paste-buffer` APPENDS: with unsent text already at the prompt, the paste
 * lands after it and the Enter below submits BOTH — the operator's half-typed
 * instruction concatenated with ours, executed, with nothing to distinguish the
 * result from a clean injection (#812). Drafts are common in exactly the state
 * an injection targets: someone types a line, walks away, and the session sits
 * idle with it queued.
 *
 * A draft standing at the prompt is located through the engine's composer
 * profile and kept in the private draft store before it is cleared, so a
 * discarded draft is recoverable; where the composer cannot be located, the log
 * says so rather than recording something else as the draft.
 * Restoring it afterwards is deliberately NOT attempted: some TUIs restore the
 * draft themselves and re-typing would duplicate it, and that behaviour differs
 * per engine — this project does not build on a single engine's behaviour.
 *
 * The text travels in a tmux buffer named for this send alone (see
 * `_loadPasteBuffer`), so a load on the same tmux server by another process
 * cannot change what this send pastes.
 *
 * @param {string} session - Session name
 * @param {string} text - Text to send. An empty string is refused before
 *   anything is cleared or sent; whitespace is text and is delivered as given.
 * @param {object} [options] - Options
 * @param {boolean} [options.enter] - Whether to send Enter after text (default true)
 * @param {boolean} [options.clearPrompt] - Clear the prompt line first (default true)
 * @param {string|null} [options.engineId] - The session's engine, so a draft
 *   cleared before the paste can be located and recorded (#1507). Without it
 *   the prompt is still cleared, and the log says no draft could be captured.
 * @param {string|null} [options.attemptKey] - The attempt the pane belongs to
 *   (`draftStore.sessionAttemptKey(sessionId)`), which keys the draft store.
 *   Without it the pane's own name and creation time are used.
 */
function sendKeys(session, text, options = {}) {
  // Refused first, while the prompt is still as the operator left it. tmux
  // loads an empty file without error and creates no buffer, so there would be
  // nothing of ours to paste, and no Enter should follow a paste that never
  // happened.
  if (text === '') {
    throw new Error('sendKeys was given empty text; there is nothing to paste');
  }
  _takePane(session);
  if (!hasSession(session)) {
    throw new Error(`tmux session "${session}" does not exist`);
  }

  // A stray `[0/0]` copy-mode overlay (#3130 — a `run-shell` with no target
  // elsewhere left one behind) reads back as blank/frozen and would also
  // confuse the startup-dialog/prompt-clear reads below it; cleared first,
  // best-effort, before anything else touches this pane.
  _cancelStrayCopyMode(session);

  const enter = options.enter !== false;
  const enterDelay = options.enterDelay || ENTER_DELAY_MS;

  // An engine startup dialog takes no text (#2128): its default option can be
  // "exit", and this function ends a paste with Enter. Checked HERE, where text
  // sends converge, and before the prompt clear, which is a keystroke too. A
  // caller that knows the session (`sessions.injectCommand`, the launch's own
  // sends) checks first so it can record the blocker; this is the floor under a
  // text send that does not. What it covers depends on what the send names:
  // one that names its engine has the pane read against that engine's
  // declared dialogs; one that names none cannot be read that way, and is
  // refused only while a blocker is already stored for the pane's session. A
  // raw key (`sendRawKey`) is not checked here; the launch guards its own.
  _refuseAtDialog(_startupDialogOn(session, options.engineId));

  if (options.clearPrompt !== false) {
    _refuseAfterResidue(_clearPromptLine(session, options.engineId, options.attemptKey || null));
  }

  // Use tmux load-buffer + paste-buffer for reliable delivery of large text.
  _pasteNamedBuffer(session, _loadPasteBuffer(text));

  if (enter) {
    // Delay to let the terminal process the pasted content before sending Enter
    execSync(`sleep ${enterDelay / 1000}`);
    _pressEnter(session);
  }

  log.debug('Sent keys to session', { session, length: text.length });
}

/**
 * Send Enter to a pane.
 * @param {string} session - Session name
 * @returns {void}
 */
function _pressEnter(session) {
  _exec(`tmux send-keys -t ${_target(session)} Enter`);
}

/**
 * Refuse a send whose pane shows a startup dialog.
 * @param {object|null} dialog - What {@link _startupDialogOn} answered
 * @returns {void}
 * @throws {Error} `code: 'STARTUP_DIALOG'`, with the dialog
 */
function _refuseAtDialog(dialog) {
  if (!dialog) return;
  const err = new Error(require('./startup-dialog').refusalText(dialog));
  err.code = 'STARTUP_DIALOG';
  err.startupDialog = { code: dialog.code, label: dialog.label, meaning: dialog.meaning };
  throw err;
}

/**
 * Refuse a send whose prompt still holds text that would be submitted with it.
 * @param {object} cleared - What {@link _clearPromptSteps} answered
 * @returns {void}
 */
function _refuseAfterResidue(cleared) {
  if (cleared && cleared.strandedNudgeResidue) {
    throw new Error('A stranded switchboard nudge was not fully cleared from the prompt; refusing to paste after it');
  }
  if (cleared && cleared.terminalReplyResidue) {
    throw new Error('A terminal reply was not fully cleared from the prompt; refusing to paste after it');
  }
}

/** How long the terminal gets to take in a paste before Enter follows it. */
const ENTER_DELAY_MS = 500;

/** How long the engine gets to repaint after a line-kill before its composer is read again. */
const REPAINT_MS = 200;

/**
 * The sends under way that do not hold the thread, by pane: at most one each
 * (#4129). `pastedAt` is null until the text goes in, `entered` says whether
 * Enter has been sent for it, and `lost` that another send took the pane first.
 * `done` resolves once it is over, however it ended.
 * @type {Map<string, {enterDelay: number, pastedAt: (number|null), entered: boolean, lost: boolean, error: (Error|null), done: Promise<void>}>}
 */
const _sending = new Map();

/**
 * The end of every send in {@link _sending} and of those that have left it but
 * are not over: another send took their pane, or gave them their Enter (#4176).
 * @type {Set<Promise<void>>}
 */
const _unfinished = new Set();

/**
 * The end of the last turn asked for in each pane where queued text is not
 * finished (#4176). A send keeps its turn while it starts over, so those behind
 * it stay behind it.
 * @type {Map<string, Promise<void>>}
 */
const _turns = new Map();

/** How often {@link settleSends} has run. A send that waited across one of them is not typed any more. */
let _settled = 0;

/**
 * Make room for a send that holds the thread, in a pane where
 * {@link sendKeysAsync} is not finished. That one cannot be waited for, so it
 * is settled here: before its paste it gives up, and after it its text is in the
 * composer and gets its Enter now, once the terminal has had its time.
 * So two sends to one pane never mix, as when every send held the thread.
 * @param {string} session - Session name
 * @returns {void}
 */
function _takePane(session) {
  const send = _sending.get(session);
  if (!send) return;
  _sending.delete(session);
  if (send.pastedAt === null) {
    send.lost = true;
    return;
  }
  if (send.entered) return;
  send.entered = true;
  const wait = send.pastedAt + send.enterDelay - Date.now();
  if (wait > 0) _storedBlockerSeams.wait(wait);
  try {
    _pressEnter(session);
  } catch (err) {
    send.error = err;
  }
}

/**
 * Settle every send that is not finished, for a server about to stop: no text is
 * left in a composer without its Enter, and none is pasted any more, also not
 * by a send that still waits for its turn. All of that is done when this
 * returns.
 * @returns {Promise<void>} Resolves once those sends are over and whoever asked for them has
 *   had the turn in which to record what was typed. A nudge typed and not recorded is typed
 *   again after the restart.
 */
function settleSends() {
  _settled += 1;
  // Also those an earlier call submitted: a monitor that stops makes one of its own.
  const over = [..._unfinished];
  for (const session of [..._sending.keys()]) _takePane(session);
  return Promise.all(over).then(() => new Promise((resolve) => { setImmediate(resolve); }));
}

/**
 * The refusal of a send that did not get its pane.
 * @param {string} why - What had the pane
 * @param {string} session - Session name
 * @returns {Error} With `code: 'PANE_TAKEN'`
 */
function _paneTaken(why, session) {
  return Object.assign(new Error(`${why} "${session}"; nothing was typed`), { code: 'PANE_TAKEN' });
}

/**
 * Whether a send that does not hold the thread is under way in a pane. For a
 * caller that must not start on something it can only do once, while the pane
 * is being typed into.
 * @param {string} session - Session name
 * @returns {boolean}
 */
function sendUnderWay(session) {
  return _sending.has(session);
}

/**
 * {@link sendKeys} without holding the server's thread (#4129): tmux is asked in
 * the background, and the pause before Enter is a timer. It decides what
 * `sendKeys` decides, by the same functions.
 *
 * What the thread used to guarantee is asked for here instead. One such send per
 * pane: a second one is refused, or with `options.queue` waits for its turn. A
 * `sendKeys` or `sendRawKey` to the same pane goes first ({@link _takePane}).
 * And because the world moves while tmux answers, `options.check` is asked in
 * the same turn as the first keystroke and as the paste.
 * @param {string} session - Session name
 * @param {string} text - As `sendKeys`
 * @param {object} [options] - As `sendKeys`, and:
 * @param {(pane: object) => void} [options.check] - Throws when the text must not
 *   be typed after all. Given the pane as {@link readPaneAsync} just read it.
 * @param {boolean} [options.queue] - For text somebody asked for, which must go
 *   in (#4139): it is typed after what is under way in the pane, in the order it
 *   was asked for, and starts over, still in its turn, when a key takes the pane before its paste.
 *   Every tmux command then gets the time `sendKeys` gives it. Without this the
 *   send is refused, for a caller that looks at the pane again later anyway.
 * @returns {Promise<void>} Settles once Enter has been sent. Rejects as `sendKeys` throws, and
 *   with `code: 'PANE_TAKEN'` when another send had the pane and nothing was typed. With `queue`
 *   that happens only when the server stops.
 */
async function sendKeysAsync(session, text, options = {}) {
  if (text === '') {
    throw new Error('sendKeysAsync was given empty text; there is nothing to paste');
  }
  if (!options.queue) return _typeAsync(session, text, options);
  const settled = _settled;
  const before = _turns.get(session);
  let over;
  const turn = new Promise((resolve) => { over = resolve; });
  _turns.set(session, turn);
  try {
    if (before) await before;
    for (;;) {
      // No turn of the event loop passes between the end of this wait and the claim in `_typeAsync`.
      while (_sending.has(session)) await _sending.get(session).done;
      if (_settled !== settled) throw _paneTaken('the server is stopping, before the turn of a send to', session);
      try {
        return await _typeAsync(session, text, options);
      } catch (err) {
        if (err.code !== 'PANE_TAKEN') throw err;
      }
    }
  } finally {
    if (_turns.get(session) === turn) _turns.delete(session);
    over();
  }
}

/**
 * Wait until no text is on its way into a pane (#4139), for a key that must
 * follow the text asked for before it: `sendRawKey` itself goes first.
 * @param {string} session - Session name
 * @returns {Promise<void>} Never rejects.
 */
async function paneFree(session) {
  const before = _turns.get(session);
  if (before) await before;
  while (_sending.has(session)) await _sending.get(session).done;
}

/**
 * One attempt of {@link sendKeysAsync}, for a pane that is refused when another
 * such send is under way in it.
 * @param {string} session - Session name
 * @param {string} text - Not empty
 * @param {object} options - `sendKeysAsync`'s
 * @returns {Promise<void>}
 */
async function _typeAsync(session, text, options) {
  if (_sending.has(session)) throw _paneTaken('another send is not finished in', session);
  const send = { enterDelay: options.enterDelay || ENTER_DELAY_MS, pastedAt: null, entered: options.enter === false, lost: false, error: null };
  let over;
  send.done = new Promise((resolve) => { over = resolve; });
  _sending.set(session, send);
  _unfinished.add(send.done);
  const target = `=${String(session)}:`;
  const deadline = Date.now() + DEFAULT_TIMEOUT;
  // Never 0: that is no limit at all to a child process.
  const left = () => (options.queue ? DEFAULT_TIMEOUT : Math.max(1, deadline - Date.now()));
  const read = () => module.exports.readPaneAsync(session, { lines: DRAFT_TAIL_LINES, timeout: left() });
  let bufferName = null;
  try {
    await _cancelStrayCopyModeAsync(session, left());
    // Loaded first, so that as little as possible comes between the look at the pane and the paste.
    bufferName = await _loadPasteBufferAsync(text, left());
    let pane = await read();
    const keepPane = () => { if (send.lost) throw _paneTaken('another send took over', session); };
    const mayType = () => {
      keepPane();
      if (options.check) options.check(pane);
    };
    mayType();
    _refuseAtDialog(_startupDialogOn(session, options.engineId, pane));

    if (options.clearPrompt !== false) {
      const steps = _clearPromptSteps(session, options.engineId, options.attemptKey || null);
      let killed = false;
      let step = steps.next();
      while (!step.done) {
        // Before every keystroke: the pane may be another send's by now.
        keepPane();
        try {
          if (step.value === 'kill') {
            killed = true;
            step = steps.next(await _lineKillAsync(session, options.engineId, left()));
          } else {
            if (killed) {
              await _pause(REPAINT_MS);
              pane = await read();
            }
            step = steps.next(_readDraft(session, options.engineId, pane));
          }
        } catch (err) {
          step = steps.throw(err);
        }
      }
      _refuseAfterResidue(step.value);
    }

    mayType();
    send.pastedAt = Date.now();
    await _execAsync(['paste-buffer', '-p', '-t', target, '-d', '-b', bufferName], DEFAULT_TIMEOUT);
    bufferName = null;
    if (!send.entered) await _pause(send.enterDelay);
    if (!send.entered) {
      send.entered = true;
      await _execAsync(['send-keys', '-t', target, 'Enter'], DEFAULT_TIMEOUT);
    }
    if (send.error) throw send.error;
  } finally {
    if (_sending.get(session) === send) _sending.delete(session);
    _unfinished.delete(send.done);
    over();
    // Best effort, for the reasons `_deletePasteBuffer` gives.
    if (bufferName) _execAsync(['delete-buffer', '-b', bufferName], DEFAULT_TIMEOUT).catch(() => {});
  }
  log.debug('Sent keys to session', { session, length: text.length });
}

/**
 * Let `ms` milliseconds pass without holding the thread.
 * @param {number} ms - Milliseconds
 * @returns {Promise<void>}
 */
function _pause(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * {@link _cancelStrayCopyMode} without holding the thread.
 * @param {string} session - Session name
 * @param {number} timeout - Milliseconds before each command is killed
 * @returns {Promise<void>} Never rejects.
 */
async function _cancelStrayCopyModeAsync(session, timeout) {
  const cancel = (socketArgs) => _execAsync([...socketArgs, 'send-keys', '-t', `=${String(session)}:`, '-X', 'cancel'], timeout)
    .catch(() => { /* the pane was not in copy-mode, the ordinary case */ });
  await cancel([]);
  const { socketArgs } = await module.exports._resolveCapturePaneTargetAsync(session, timeout);
  if (socketArgs.length) await cancel(socketArgs);
}

/**
 * {@link _lineKill} without holding the thread.
 * @param {string} session - Session name
 * @param {string|null} engineId - The session's engine
 * @param {number} timeout - Milliseconds before the command is killed
 * @returns {Promise<boolean>} Whether the keystroke was sent.
 */
function _lineKillAsync(session, engineId, timeout) {
  return _execAsync(['send-keys', '-t', `=${String(session)}:`, ..._lineKillKeys(engineId)], timeout).then(() => true, (err) => {
    log.warn('Could not clear the prompt before pasting', { session, engineId, error: err.message });
    return false;
  });
}

/**
 * {@link _loadPasteBuffer} without holding the thread.
 * @param {string} text - The text to deliver; must not be empty
 * @param {number} timeout - Milliseconds before the command is killed
 * @returns {Promise<string>} The buffer's name
 */
async function _loadPasteBufferAsync(text, timeout) {
  const { bufferName, tmpFile } = _writePasteFile(text);
  try {
    await _execAsync(['load-buffer', '-b', bufferName, tmpFile], timeout);
  } catch (err) {
    _execAsync(['delete-buffer', '-b', bufferName], DEFAULT_TIMEOUT).catch(() => {});
    throw err;
  } finally {
    _dropPasteFile(tmpFile);
  }
  return bufferName;
}

/** How long the stored launch-blocker lookup waits before its one retry. */
const STORED_BLOCKER_RETRY_WAIT_MS = 50;

// The SQLite primary result codes the lookup's diagnostic names. Anything
// else is `unknown`, so the condition keys stay a short, fixed list whatever
// is thrown; the raw message still goes into the log line.
const SQLITE_ERROR_CLASSES = Object.freeze({
  1: 'SQLITE_ERROR',
  5: 'SQLITE_BUSY',
  10: 'SQLITE_IOERR',
  11: 'SQLITE_CORRUPT',
  13: 'SQLITE_FULL'
});

// Kept apart from the tmux condition log: these keys describe the store, and
// a successful lookup resolves exactly them.
const storedBlockerConditionLog = createConditionLog(log);
const _storedBlockerReported = new Set();

/**
 * Seams for the lookup's wait, so a test can count the wait without sleeping.
 * The send gate is synchronous, so the wait is too.
 */
const _storedBlockerSeams = {
  /**
   * Block this thread for `ms` milliseconds.
   * @param {number} ms - Milliseconds to wait
   * @returns {void}
   */
  wait: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
};

/**
 * The bounded class of a failed store read: an SQLite primary code from the
 * allowlist, or `unknown`. Extended codes (an `SQLITE_IOERR_*` variant) map to
 * their primary code. A plain error carrying SQLite's busy message is
 * `SQLITE_BUSY`, as the store's own retry test reads it.
 * @param {Error} err - What the lookup threw
 * @returns {string}
 */
function _storeErrorClass(err) {
  if (err && typeof err.errcode === 'number') {
    return SQLITE_ERROR_CLASSES[err.errcode & 0xff] || 'unknown';
  }
  if (/database is locked|SQLITE_BUSY/i.test(String(err && err.message))) return 'SQLITE_BUSY';
  return 'unknown';
}

/**
 * Whether a failed store read is the database being locked by another
 * connection, which clears by itself and so is worth one retry.
 * @param {Error} err - What the lookup threw
 * @returns {boolean}
 */
function _isStoreBusy(err) {
  return _storeErrorClass(err) === 'SQLITE_BUSY';
}

/**
 * The launch blocker stored for the active session holding a pane, read for a
 * send gate (#2206).
 *
 * **A lookup that throws is never "no blocker".** Only a lookup that returned
 * can set `storedUnknown` to null; a throw leaves `stored` null and
 * `storedUnknown` the error's message, which `startupDialog.withholdFor` lets
 * through only on a positive prompt reading.
 *
 * A locked database (`SQLITE_BUSY`) is retried once after
 * `STORED_BLOCKER_RETRY_WAIT_MS`: another connection's commit holds the lock
 * for milliseconds, while a writer that keeps it is not helped by more tries,
 * only made slower. No other failure is retried. A failure is logged once per
 * error class while it persists, then at debug, and a lookup that answers
 * makes every class loud again for the next incident.
 *
 * It does not ask whether a store is open: each caller keeps its own rule for
 * that, and without one a closed store's throw is carried as unknown.
 * @param {string} tmuxName - The pane's tmux session name
 * @returns {{stored: (object|null), storedUnknown: (string|null)}}
 */
function readStoredLaunchBlocker(tmuxName) {
  const store = require('./store');
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      const active = store.sessions.getActiveByTmuxSession(tmuxName);
      for (const key of _storedBlockerReported) storedBlockerConditionLog.resolved(key);
      _storedBlockerReported.clear();
      return { stored: (active && active.launchBlocker) || null, storedUnknown: null };
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- a failed lookup is carried as "unknown", which withholds on anything short of a positive reading; it is never read as "no blocker"
      if (attempts === 1 && _isStoreBusy(err)) {
        _storedBlockerSeams.wait(STORED_BLOCKER_RETRY_WAIT_MS);
        continue;
      }
      const errorClass = _storeErrorClass(err);
      const key = `stored-launch-blocker-unreadable:${errorClass}`;
      _storedBlockerReported.add(key);
      storedBlockerConditionLog.report(key, 'warn',
        'Could not read the stored launch blocker; sends are refused unless the pane shows the prompt',
        { pane: tmuxName, errorClass, attempts, error: err && err.message });
      return { stored: null, storedUnknown: (err && err.message) || 'the store did not answer' };
    }
  }
}

/**
 * The engine startup dialog a text send must not be typed over, if any (#2128).
 *
 * Reads the pane's stored launch blocker and, where the send names its engine,
 * the pane itself, and puts both to `startupDialog.withholdFor`, which is the
 * one statement of the decision. A stored blocker keeps refusing whenever the
 * read falls short of positive evidence. A look that could not be completed
 * (the engine's profile is not available, nothing of its declaration could be
 * read, or the look itself threw) refuses the send in its own right, stored
 * blocker or not: see `startupDialog.look`. A send that names no engine has
 * nothing to look up and is refused only while a blocker is stored.
 *
 * **If the stored blocker cannot be read, it is not assumed absent.** The
 * record is the floor under exactly the readings that fall short, so a lookup
 * that throws leaves only a positive prompt reading able to let the send
 * through. A dialog or half-drawn one still withholds under its own name; an
 * unreadable or undecided pane refuses as `launch_blocker_unreadable`, which
 * claims no dialog. A process with no store open is a separate, explicit case
 * (`store.getDb()` is null): it has no sessions and no records to consult.
 * @param {string} session - Session name
 * @param {string|null} [engineId] - The session's engine
 * @param {object} [pane] - A {@link readPaneAsync} answer to judge instead of reading the pane here
 * @returns {{code: string, label: (string|null), meaning: string, why: string}|null}
 */
function _startupDialogOn(session, engineId, pane) {
  const startupDialog = require('./startup-dialog');
  const store = require('./store');
  // The blocker standing on this pane's active session. Read first, and for
  // every send, because it is what must keep refusing when the check below
  // cannot be made at all: no engine named, no profile found, a throw.
  //
  // Three outcomes, kept apart:
  // - the lookup found a blocker, or found none: `stored` is the answer;
  // - the lookup THREW: the answer is unknown, which is not "none". The
  //   record exists to cover the readings that fall short, so a send is then
  //   allowed only on a positive prompt reading;
  // - this process has no store open at all. That is its own, explicit case,
  //   asked of the store rather than inferred from an exception: such a
  //   process has launched no session and holds no blocker, so there is no
  //   record to consult.
  let stored = null;
  let storedUnknown = null;
  if (store.getDb() !== null) {
    ({ stored, storedUnknown } = readStoredLaunchBlocker(session));
  }
  // A send that names no engine has no declaration to read the pane against,
  // so the check "could not be made".
  if (!engineId) return startupDialog.withholdFor(null, stored, { storedUnknown });
  let seen = null;
  try {
    // The profile fetch is part of the look: a named engine whose profile
    // cannot be fetched is refused there, not waved through here.
    seen = startupDialog.look(session, { engineId, pane });
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- reached only when `look` passes a throw on, which it does for a process with no store open and nothing else here (an unnamed send returned above); for a named engine with the store open a failed look is carried in its answer and refused
    log.warn('Could not check for an engine startup dialog before sending keys', { session, engineId, error: err.message });
  }
  return startupDialog.withholdFor(seen, stored, { storedUnknown });
}

/**
 * Send a raw tmux key name (e.g. Enter, Down, Up, Escape).
 * Unlike sendKeys which sends text, this sends tmux key literals directly.
 * @param {string} session - Session name
 * @param {string} key - tmux key name (e.g. 'Enter', 'Down', 'Up')
 */
function sendRawKey(session, key) {
  _takePane(session);
  if (!hasSession(session)) {
    throw new Error(`tmux session "${session}" does not exist`);
  }
  _exec(`tmux send-keys -t ${_target(session)} ${_escapeArg(key)}`);
  log.debug('Sent raw key to session', { session, key });
}

/**
 * Whether the DEFAULT server's own pane for `session` is actually the thin
 * TCC attach-proxy (#3182), not a real engine pane. `_createTccAttachProxy`
 * attaches with `tmux -u attach`, which puts that outer client into
 * alternate-screen mode on the default server (`#{alternate_on}=1`) running
 * the proxy command itself (`#{pane_current_command}=tmux`) — a shape no
 * genuine pane on the default server produces, since nothing a session
 * actually runs is named `tmux`.
 * @param {string} rawInfo - `"#{alternate_on},#{pane_current_command}"`, as read by {@link _resolveCapturePaneTarget}.
 * @returns {boolean}
 */
function _isTccAttachProxyPane(rawInfo) {
  const [altOn, cmd] = String(rawInfo || '').trim().split(',');
  return altOn === '1' && cmd === 'tmux';
}

/**
 * Resolves which tmux socket actually hosts `session`'s real pane, and that
 * pane's own alternate-screen state (#3182). A TCC-bootstrapped session's
 * DEFAULT-server pane is the thin attach-proxy described at
 * {@link _isTccAttachProxyPane} — querying `#{alternate_on}` there alone
 * always answers `true` (the proxy's own outer client), even while the real
 * session on {@link TCC_SOCKET} is nowhere near its alternate screen and has
 * thousands of lines of real scrollback. Detected from the SAME single
 * `display-message` read {@link isAlternateScreen} and {@link capturePane}
 * already made before this fix (one extra field, `#{pane_current_command}`)
 * — a non-proxy session costs no extra subprocess; only a detected proxy
 * pays for one follow-up read against `TCC_SOCKET` for the real
 * `#{alternate_on}`.
 * @param {string} session - Session name
 * @param {object} [options]
 * @param {boolean} [options._sessionVerified] - Skip the existence check:
 *   the caller (`capturePane`) already made it, and a second synchronous
 *   `has-session` spawn for the same session is a pure redundant cost.
 * @returns {{altScreen: boolean, socketFlag: string}} `socketFlag` is `''`
 *   or `-L <TCC_SOCKET> ` (trailing space), ready to splice into a command.
 */
function _resolveCapturePaneTarget(session, options = {}) {
  // #968: display-message falls back to the attached client's own session
  // instead of failing on an absent target — check existence explicitly
  // here too, not just in this function's own callers, the same discipline
  // every other display-message site in this file holds. Skipped when the
  // caller already did this exact check (`_sessionVerified`).
  if (!options._sessionVerified && !hasSession(session)) {
    return { altScreen: false, socketFlag: '' };
  }

  // Both display-message reads below share this one exact-match target site
  // via `_target(session)` — only `prefix` (an optional `-L <socket> `) and
  // the `-p` format differ, the target itself never does.
  const readPane = (prefix, fmt) => _exec(`tmux ${prefix}display-message -t ${_target(session)} -p '${fmt}'`);

  try {
    // A comma, not a tab: `display-message -p` sanitizes its output the
    // same way the status line does, silently rewriting an embedded TAB
    // (and other control bytes) to `_` — which would merge both fields into
    // one indistinguishable string. A plain printable separator survives.
    const info = readPane('', '#{alternate_on},#{pane_current_command}');
    if (module.exports._isTccAttachProxyPane(info)) {
      const socketFlag = `-L ${_escapeArg(module.exports.TCC_SOCKET)} `;
      try {
        const tccAltOn = readPane(socketFlag, '#{alternate_on}');
        return { altScreen: tccAltOn.trim() === '1', socketFlag };
      } catch {
        return { altScreen: false, socketFlag };
      }
    }
    return { altScreen: info.trim().split(',')[0] === '1', socketFlag: '' };
  } catch {
    return { altScreen: false, socketFlag: '' };
  }
}

/**
 * Check if a tmux pane is in alternate screen mode.
 * TUI applications (Codex, vim, etc.) switch to the alternate screen buffer,
 * which has no scrollback history and requires different capture handling.
 *
 * #3182: on a TCC-bootstrapped session, this is the REAL session's own
 * alternate-screen state (via {@link _resolveCapturePaneTarget}), not the
 * default server's always-alternate-screen attach-proxy pane.
 * @param {string} session - Session name
 * @returns {boolean}
 */
function isAlternateScreen(session) {
  // display-message is the one target-taking command that does NOT fail on an
  // absent session — it silently answers for the attached client instead, so an
  // exact-match target cannot protect it the way it protects the others. Check
  // existence explicitly, or a missing session reads as "whatever pane the
  // operator happens to be looking at".
  if (!hasSession(session)) {
    return false;
  }

  return module.exports._resolveCapturePaneTarget(session).altScreen;
}

/**
 * Whether the Antigravity inline CLI feedback-survey prompt
 * ("How's the CLI experience so far? Help us improve: [1] Good [2] Fine
 * [3] Bad [0] Skip") is on screen right now (#3111). It blocks Medusa wake
 * delivery with `pane-no-prompt` because it is neither the engine's own
 * prompt nor a dialog any existing profile recognizes, and nothing but an
 * operator happening to see it ever clears it.
 *
 * Matched against the LAST non-empty captured rows only (trailing
 * whitespace stripped — `tmux capture-pane -p` pads every row to the pane
 * width): this is an active, bottom-of-pane prompt, never scrollback text
 * an engine printed earlier and has already scrolled past.
 * @param {string[]} lines - As {@link capturePane} returns
 * @returns {boolean}
 */
function _isAntigravitySurveyPrompt(lines) {
  const nonEmpty = (lines || []).map((line) => line.replace(/\s+$/, '')).filter((line) => line !== '');
  const tail = nonEmpty.slice(-6).join('\n');
  return /How's the CLI experience so far\?/i.test(tail) && /\[0\]\s*Skip/i.test(tail);
}

/** Milliseconds after a key to the survey in which no other is sent: the survey may only not have been redrawn yet. */
const SURVEY_COOLDOWN_MS = 2000;

/**
 * The age at which a reading sends no key to the survey any more, in
 * milliseconds. The last key of a pane is remembered for longer than that, so
 * when it is forgotten no reading from before it can act.
 */
const SURVEY_MEMORY_MS = 60000;

/**
 * The last key sent to the survey in each pane, by session name (#4417). `turn`
 * is where its end stands in {@link _surveyTurn}. `quietUntil` is when the next
 * may go: never, while this one is on its way.
 *
 * Every reader of a pane puts the survey away, and they do not wait for each
 * other. The second `0` of two would be typed into the composer. This knows the
 * keys THIS process sends: not those of a person at the terminal, nor those of
 * another process that reads the same pane.
 * @type {Map<string, {turn: number, quietUntil: number}>}
 */
const _surveyKeys = new Map();

/** Counts on when such a key is over and when a pane is new: what came first, where a clock may show the same time. */
let _surveyTurn = 0;

/**
 * Note that a reading of a pane begins. Taken before anything is asked of tmux,
 * so whatever happens to the survey afterwards is known to be later.
 * @returns {{turn: number, at: number}}
 */
function _surveyReading() {
  return { turn: _surveyTurn, at: _async.now() };
}

/**
 * Remember a pane's last key, and forget those nobody can need any more.
 * @param {string} session - Session name
 * @param {{turn: number, quietUntil: number}} key
 * @returns {void}
 */
function _keepSurveyKey(session, key) {
  const now = _async.now();
  for (const [name, { quietUntil }] of _surveyKeys) {
    if (now - quietUntil >= SURVEY_MEMORY_MS) _surveyKeys.delete(name);
  }
  _surveyKeys.set(session, key);
}

/**
 * Ask for the right to send the key that puts the survey away. Whoever gets it
 * holds it at once, before the key is sent, and must say when that is over.
 *
 * Refused while another key is on its way, for a reading that began before the
 * last one was over (it may show the pane from before that key, however long
 * ago that is), and for {@link SURVEY_COOLDOWN_MS} after it.
 * @param {string} session - Session name
 * @param {{turn: number, at: number}} reading - What {@link _surveyReading} answered when the pane's reading began
 * @returns {(function(): void)|null} Call it when the send has ended. Also when it failed or timed out: the key may
 *   have arrived all the same. Null when no key may be sent
 */
function _takeSurveyKey(session, reading) {
  const now = _async.now();
  if (now - reading.at >= SURVEY_MEMORY_MS) return null;
  const last = _surveyKeys.get(session);
  if (last && (reading.turn < last.turn || now < last.quietUntil)) return null;
  const key = { turn: _surveyTurn, quietUntil: Infinity };
  _keepSurveyKey(session, key);
  return () => { Object.assign(key, { turn: ++_surveyTurn, quietUntil: _async.now() + SURVEY_COOLDOWN_MS }); };
}

/**
 * Note that a session's pane was just created. The next session of a project
 * gets the name of the last one: a reading of the old pane must not press a key
 * in this one, and a key sent to the old one says nothing about it.
 * @param {string} session - Session name
 * @returns {void}
 */
function _surveyPaneIsNew(session) {
  _keepSurveyKey(session, { turn: ++_surveyTurn, quietUntil: _async.now() });
}

/**
 * Whether tmux can size a window by its viewers again (#4119). `resize-window`
 * switches the window's `window-size` to `manual`, and from then on every
 * viewer narrower than the window sees a cut-out of it, with the ends of long
 * lines missing. A window of another width was sized by someone else, and stays.
 * @param {string} state - `#{window_width} #{window-size}` as tmux printed it
 * @param {number} pinnedCols - The width the window is pinned at
 * @returns {boolean} true for a window pinned at that width
 */
function _isPinnedAt(state, pinnedCols) {
  return state.trim() === `${pinnedCols} manual`;
}

/**
 * Whether every viewer is wide enough for the window to follow it.
 * @param {string} widths - `#{client_width}` of each client, one per line; empty with none
 * @param {number} minCols - The narrowest window allowed
 * @returns {boolean}
 */
function _allAtLeast(widths, minCols) {
  return widths.split('\n').filter(Boolean).every((width) => Number(width) >= minCols);
}

/**
 * Resize `sessionName`'s window back up to a wide default when it has
 * shrunk below `minCols` (#3167): tmux sizes an attached session's window to
 * the smallest client currently watching it, and never grows the window
 * back on its own once a narrow client (a mobile browser, a small terminal,
 * `45x9`/`80x24`) detaches — the session is then stuck at that width for
 * every future `capturePane`/peek read, chopping TUI output mid-line.
 *
 * Once no narrow client is left, the window follows its viewers again (#4119).
 *
 * Best-effort and never throws: a window-geometry nicety must not fail the
 * caller's actual pane read. Targets the plain session name with no `-L`
 * flag, the same way {@link capturePane} itself does — a TCC-bootstrapped
 * session's default-server entry is a real attached client of the session
 * on {@link TCC_SOCKET} (`_createTccAttachProxy`), so resizing THAT window
 * reports the new size to the real session exactly as any other attached
 * client resizing would.
 * @param {string} sessionName - Session name, already known to exist
 * @param {object} [options]
 * @param {number} [options.minCols] - Resize only below this width (default {@link MIN_TMUX_COLS})
 * @param {number} [options.targetCols] - Width to resize to (default {@link DEFAULT_TMUX_COLS})
 * @param {number} [options.targetRows] - Height to resize to (default {@link DEFAULT_TMUX_ROWS})
 * @param {boolean} [options._sessionVerified] - Skip the existence check: the
 *   caller (`capturePane`) already made it, and a second synchronous
 *   `has-session` spawn for the same session is a pure redundant cost.
 * @returns {void}
 */
function ensureMinWindowWidth(sessionName, options = {}) {
  // `display-message` answers for the ATTACHED CLIENT when `-t` names an
  // absent session, rather than failing (same hazard `paneCurrentPath`'s own
  // doc comment names) — checked first so an absent session is a clean
  // no-op, never a read of (and a resize targeted at) whatever session this
  // process happens to be attached to. Skipped when the caller already did
  // this exact check (`_sessionVerified`).
  if (!options._sessionVerified && !hasSession(sessionName)) return;
  const minCols = options.minCols || MIN_TMUX_COLS;
  const targetCols = options.targetCols || DEFAULT_TMUX_COLS;
  const targetRows = options.targetRows || DEFAULT_TMUX_ROWS;
  try {
    const state = _exec(`tmux display-message -p -t ${_target(sessionName)} '#{window_width} #{window-size}'`);
    const width = parseInt(state, 10);
    if (width > 0 && width < minCols) {
      _exec(`tmux resize-window -t ${_target(sessionName)} -x ${targetCols} -y ${targetRows}`);
    } else if (_isPinnedAt(state, targetCols)
      && _allAtLeast(_exec(`tmux list-clients -t ${_target(sessionName)} -F '#{client_width}'`), minCols)) {
      _exec(`tmux set-option -w -u -t ${_target(sessionName)} window-size`);
    }
  } catch (err) {
    log.warn('Failed to ensure minimum tmux window width', { session: sessionName, error: err.message });
  }
}

/**
 * Capture the current pane output.
 * For panes in alternate screen mode (TUI engines like Codex), the full
 * scrollback range flags (-S - -E -) may fail or return empty content.
 * In that case, falls back to capturing just the visible pane content.
 *
 * When the capture shows the Antigravity CLI survey prompt (#3111) and
 * `options.dismissSurvey` is not explicitly `false`, sends `0` ("Skip") and
 * re-captures once so this function's own callers see the pane back at its
 * real prompt rather than wedged behind the survey with `pane-no-prompt`.
 * `lib/medusa-wake.js`'s live async wake loop reads panes through
 * {@link readPaneAsync}, not this function (PRR-A R1 BLOCKING 1) — it needs,
 * and has, the identical dismiss there; this function covers every other
 * caller, including `medusa-wake`'s own synchronous fallback read. Best-effort:
 * a failed dismissal attempt is logged, never thrown, and the re-capture call
 * passes `dismissSurvey: false` so a survey still on screen after one attempt
 * is returned as-is rather than retried forever. When another reader has sent
 * that key already, only the second look is taken ({@link _takeSurveyKey}).
 *
 * #3182: on a TCC-bootstrapped session, both the alternate-screen check and
 * the actual `capture-pane` run against the REAL session on `TCC_SOCKET`
 * (via {@link _resolveCapturePaneTarget}) rather than the default server's
 * thin attach-proxy pane, which always reports alternate-screen and has no
 * scrollback of its own to capture — so Under the Hood sees the same full
 * scrollback Classic View does, not just the proxy's visible rows.
 * @param {string} session - Session name
 * @param {object} [options] - Options
 * @param {number} [options.lines] - Number of lines to capture (default 5)
 * @param {boolean} [options.full] - Capture full scrollback buffer
 * @param {boolean} [options.dismissSurvey] - Set `false` to skip the Antigravity survey auto-dismiss (and its one re-capture)
 * @param {number} [options.maxBuffer] - Max stdout bytes for the underlying `_exec` call (default {@link DEFAULT_MAX_BUFFER}); overridable for tests (#3628)
 * @returns {{ lines: string[], alternateScreen: boolean, truncated?: boolean, captureError?: string }} `truncated` is set (true) only when a `full` capture overflowed `maxBuffer` and fell back to the most recent {@link CAPTURE_TAIL_FALLBACK_LINES} lines; `captureError` is set only when that fallback also failed, in which case `lines` is empty (#3628)
 */
function capturePane(session, options = {}) {
  const reading = _surveyReading();
  if (!hasSession(session)) {
    throw new Error(`tmux session "${session}" does not exist`);
  }

  // #3167 — a session narrowed by an earlier narrow client never grows back
  // on its own; restore it before reading so this capture, not just the
  // next one, sees the wide width.
  // `_sessionVerified: true` on both calls below: the `hasSession` check
  // just above already answered for this exact session, so neither helper
  // needs to spawn its own redundant `has-session` subprocess.
  module.exports.ensureMinWindowWidth(session, { _sessionVerified: true });

  const { altScreen, socketFlag } = module.exports._resolveCapturePaneTarget(session, { _sessionVerified: true });
  let result;

  // Alternate screen panes have no scrollback history — skip range flags
  // and capture only the visible content.
  if (altScreen) {
    try {
      const output = _exec(
        `tmux ${socketFlag}capture-pane -t ${_target(session)} -p`
      );
      result = { lines: output.split('\n'), alternateScreen: true };
    } catch (err) {
      log.error('Failed to capture alternate screen pane', { session, error: err.message });
      result = { lines: [], alternateScreen: true };
    }
  } else {
    let rangeFlag;
    if (options.full) {
      rangeFlag = '-S - -E -';
    } else {
      const lines = options.lines || 5;
      rangeFlag = `-S ${-lines}`;
    }

    try {
      const output = _exec(
        `tmux ${socketFlag}capture-pane -t ${_target(session)} -p ${rangeFlag}`,
        { maxBuffer: options.maxBuffer }
      );
      result = { lines: output.split('\n'), alternateScreen: false };
    } catch (err) {
      // #3628 — a full-history capture on a long-lived session can overflow
      // even the raised `DEFAULT_MAX_BUFFER`. Degrade deterministically to the
      // most recent `CAPTURE_TAIL_FALLBACK_LINES` lines rather than silently
      // returning nothing: a completion marker or required field is almost
      // always near the END of the pane, so the tail is the useful half to
      // keep. `truncated: true` tells a caller (e.g. `ai-content.js`'s
      // `_captureAndValidate`) this capture is incomplete, so a downstream
      // "missing field"/"response too short" blocker can name the real cause
      // instead of reading as an ordinary empty response.
      if (_wasBufferExceeded(err) && options.full) {
        try {
          const tailOutput = _exec(
            `tmux ${socketFlag}capture-pane -t ${_target(session)} -p -S ${-CAPTURE_TAIL_FALLBACK_LINES}`,
            { maxBuffer: options.maxBuffer }
          );
          result = { lines: tailOutput.split('\n'), alternateScreen: false, truncated: true };
        } catch (tailErr) {
          log.error('Failed to capture pane even after tail fallback', { session, error: tailErr.message });
          result = { lines: [], alternateScreen: false, truncated: true, captureError: tailErr.message };
        }
      } else {
        log.error('Failed to capture pane', { session, error: err.message });
        result = { lines: [], alternateScreen: false };
      }
    }
  }

  if (options.dismissSurvey !== false && module.exports._isAntigravitySurveyPrompt(result.lines)) {
    const sent = _takeSurveyKey(session, reading);
    try {
      if (sent) sendRawKey(session, '0');
    } catch (err) {
      log.warn('Failed to auto-dismiss the Antigravity CLI survey prompt', { session, error: err.message });
    } finally {
      if (sent) sent();
    }
    return module.exports.capturePane(session, { ...options, dismissSurvey: false });
  }

  return result;
}

/**
 * Where the cursor sits in a pane, plus the one line it sits on with styling
 * intact.
 *
 * Both halves answer a question `capturePane` structurally cannot (#1103):
 * whether the operator has typed anything. A TUI that offers an inline
 * suggestion draws it on the prompt line, so the rendered text is identical to
 * typed input — but the cursor stays at the first input column, and the
 * suggestion is drawn faint. `capturePane` omits `-e`, so tmux strips the SGR
 * attributes and the distinction is gone before any caller sees it.
 *
 * The line is addressed by `cursor_y` rather than by searching the capture:
 * `-S y -E y` is pane-relative and 0-indexed from the top of the visible pane,
 * which is the same origin `cursor_y` uses, so the two cannot disagree about
 * which line is meant.
 *
 * @param {string} session - Session name.
 * @returns {{x: number, y: number, line: string, visible: (boolean|null)}|null} Cursor column and row
 *   (0-indexed), the raw line with escape sequences retained, and whether the
 *   cursor is shown (`null` when tmux did not say); or `null` if tmux reported
 *   a position that could not be parsed.
 * @throws {Error} If the session does not exist.
 */
function cursorInfo(session) {
  if (!hasSession(session)) {
    throw new Error(`tmux session "${session}" does not exist`);
  }

  const pos = _exec(`tmux display-message -p -t ${_target(session)} '#{cursor_x},#{cursor_y},#{cursor_flag}'`);
  const [rawX, rawY, rawFlag] = String(pos).split(',');
  const x = Number.parseInt(rawX, 10);
  const y = Number.parseInt(rawY, 10);
  // Not an error: a pane in an odd state can report an empty or partial
  // position, and a caller must be able to fall back rather than guess.
  if (!Number.isInteger(x) || !Number.isInteger(y)) return null;

  const line = _exec(`tmux capture-pane -e -p -t ${_target(session)} -S ${y} -E ${y}`);
  return { x, y, line: String(line), visible: _cursorShown(rawFlag) };
}

/**
 * Whether the terminal cursor is shown, from tmux's `#{cursor_flag}`.
 *
 * An engine shows the cursor in its input line and hides it while a selector
 * is up, so this tells the two apart where their text cannot. Anything other
 * than tmux's own `1` or `0` is "not known", never a guess either way.
 * @param {*} rawFlag - The flag as tmux printed it
 * @returns {boolean|null} true shown, false hidden, null when tmux did not say
 */
function _cursorShown(rawFlag) {
  const flag = String(rawFlag == null ? '' : rawFlag).trim();
  if (flag === '1') return true;
  if (flag === '0') return false;
  return null;
}

/**
 * The id of a session's one pane, for a caller that must keep reading the same
 * pane (#2186).
 *
 * `=name:` resolves to whichever pane is current, so two reads through it can
 * land on two panes. This pins one. It answers only for a session that has
 * exactly one pane in all its windows: with a second pane there is no saying
 * which one a launch meant, and the caller is refused rather than handed a
 * guess.
 *
 * With `expectedServer` (#3506 R2.7): a TCC-bootstrapped session exists on
 * BOTH the TCC-authorized server (the real session) and the default server (a
 * thin attach proxy of the same name, {@link _createTccAttachProxy}) —
 * querying the default server alone, as the one-argument form always has,
 * answers for whichever one happens to be there and can silently return the
 * PROXY's own (unrelated) pane id instead of the real session's. This makes
 * the pin identity-checked instead of name-checked, the same contract
 * `visiblePane`/`_execVisiblePane` already hold a pane to: both the default
 * and the TCC-authorized server are examined (default first, same order as
 * `visiblePane`'s own fallback), and only a response whose own reported
 * server identity, session name, exactly-one-window-one-pane shape, and pane
 * id all check out is accepted. Neither socket is ever trusted merely because
 * it answered, or merely because its name matches — a socket that answers for
 * the WRONG server identity is treated exactly like one that did not answer
 * at all. If neither proves it, this fails closed.
 *
 * @param {string} session - Session name.
 * @param {string} [expectedServer] - The tmux server identity (`pid.start_time`) the pane
 *   was created on, from `createSession`'s `born.server`. Omitted, this preserves the
 *   original server-unchecked behavior verbatim.
 * @returns {string} The pane id (`%<n>`).
 * @throws {Error} If the session does not exist or does not have exactly one pane
 *   (no `expectedServer`), or (with `expectedServer`) not a valid server identity, or
 *   no server examined proves that exact identity with exactly one pane.
 */
function solePaneId(session, expectedServer) {
  if (expectedServer === undefined) {
    if (!hasSession(session)) {
      throw new Error(`tmux session "${session}" does not exist`);
    }
    const ids = _exec(`tmux list-panes -s -t ${_target(session)} -F '#{pane_id}'`).split('\n').filter((id) => id !== '');
    if (ids.length !== 1 || !/^%\d+$/.test(ids[0])) {
      throw new Error(`tmux session "${session}" does not have exactly one pane`);
    }
    return ids[0];
  }
  if (typeof expectedServer !== 'string' || !/^\d+\.\d+$/.test(expectedServer)) {
    throw new Error('not a tmux server identity');
  }
  const bySocket = (socketArg) => {
    let out;
    try {
      out = execSync(
        `tmux${socketArg} list-panes -s -t ${_target(session)} -F '#{pane_id},#{session_windows},#{window_panes},${_SERVER_FORMAT},#{session_name}'`,
        { timeout: DEFAULT_TIMEOUT, encoding: 'utf8', env: _defaultChildEnv() }
      );
    } catch {
      return null; // no such session/server on this socket -- not a match, not an error either
    }
    const lines = out.split('\n').filter((l) => l !== '');
    if (lines.length !== 1) return null; // zero or more than one pane on THIS server: no single answer to trust
    const fields = lines[0].split(',');
    if (fields.length < 5) return null;
    const [paneId, windows, panes, server] = fields;
    const sessionName = fields.slice(4).join(',');
    if (server !== expectedServer) return null; // never accept a socket merely because it answered
    if (sessionName !== session || windows !== '1' || panes !== '1' || !/^%\d+$/.test(paneId)) return null;
    return paneId;
  };
  const fromDefault = bySocket('');
  if (fromDefault !== null) return fromDefault;
  const fromTcc = bySocket(` -L ${_escapeArg(module.exports.TCC_SOCKET)}`);
  if (fromTcc !== null) return fromTcc;
  throw new Error(`tmux session "${session}" is not exactly one pane on the server identified by ${expectedServer}`);
}

/** What `visiblePane` asks tmux to print ahead of the rows. The session name is last: it is the one field that may hold a comma. */
const _VISIBLE_PANE_FORMAT = `#{pane_id},#{session_windows},#{window_panes},#{pane_height},#{cursor_x},#{cursor_y},${_SERVER_FORMAT},#{session_name}`;

/**
 * One pinned pane and its cursor, read together, with every row in place.
 *
 * `capturePane` and `cursorInfo` answer two questions in two round trips, and
 * `_exec` trims what comes back: a capture loses its leading blank rows, so a
 * row's index in it is not its row on the pane, and `cursor_y` cannot be laid
 * over it. A caller that has to know WHICH row the cursor is on (#2186) needs
 * a read in which the rows are in place and nothing is dropped. This is that
 * read: one tmux invocation prints the pane's identity, height and cursor,
 * then the visible rows with their styling, and the output is split without
 * trimming.
 *
 * Both subcommands are aimed at the pane id the caller pinned
 * (`solePaneId`), never at the session's current pane, so selecting another
 * pane between them, or between two calls, cannot move the read. The answer is
 * checked: it must name that pane, in that session, in the tmux server the
 * caller says the pane was created in, and the session must still have one
 * window with one pane.
 *
 * The two commands run one after the other inside the invocation, not
 * atomically: the pane can redraw between them. What this gives is rows that
 * line up with the cursor's row number, not a screen held still, which is why
 * a caller that must not be fooled by a redraw reads twice and compares.
 *
 * `rows[y]` is the row under the cursor. `rows.length === height` always; a
 * read that does not come back that way is refused, never padded or cut.
 *
 * @param {string} session - Session name.
 * @param {string} paneId - The pane to read, from `solePaneId`.
 * @param {string} server - The tmux server the pane was created in, from `createSession`'s `born.server`.
 * @returns {{paneId: string, height: number, x: number, y: number, rows: string[]}}
 * @throws {Error} If the session does not exist, tmux fails, the answer is for
 *   another pane or session, the session has gained a pane or a window, or the
 *   rows do not number the height with the cursor inside them. An answer from
 *   another tmux server throws with `tcOtherServer: true`: that one does not
 *   clear by waiting.
 */
function visiblePane(session, paneId, server) {
  // Checked here, not left to `_target`: without a pane id that helper names
  // the session's CURRENT pane, which is the read this function exists to avoid.
  if (typeof paneId !== 'string' || !/^%\d+$/.test(paneId)) throw new Error('not a tmux pane id');
  if (typeof server !== 'string' || !/^\d+\.\d+$/.test(server)) throw new Error('not a tmux server identity');
  const failureKey = `${server}\0${session}\0${paneId}`;
  const held = visiblePaneFailures.get(failureKey);
  if (held && held.until > Date.now()) {
    throw Object.assign(new Error(held.message), { tcPaneBackoff: true });
  }
  visiblePaneFailures.delete(failureKey);

  // Query by NAME first, then send the pinned %pane id only to the server
  // proven to own that name. This avoids the old default-first "can't find
  // pane: %NNN" failure for every TCC read (#3771).
  const tcc = _probeTccSession(session);
  if (!tcc.answered) {
    const message = `tmux could not establish whether TCC owns session "${session}"; refusing a default-server pane lookup`;
    visiblePaneFailures.set(failureKey, {
      until: Date.now() + VISIBLE_PANE_FAILURE_BACKOFF_MS,
      message
    });
    throw Object.assign(new Error(message), { tcTccUnanswered: true });
  }
  const tccArg = ` -L ${_escapeArg(module.exports.TCC_SOCKET)}`;
  // A live TCC name is authoritative even when its same-named proxy also
  // exists. Otherwise the default attempt's own in-function name probe below
  // establishes whether that server owns the session before using %pane.
  const attempts = tcc.live ? [tccArg] : [''];
  let firstError = null;
  for (const socketArg of attempts) {
    try {
      const pane = _execVisiblePane(socketArg, session, paneId, server);
      visiblePaneFailures.delete(failureKey);
      return pane;
    } catch (err) {
      if (!firstError) firstError = err;
    }
  }
  visiblePaneFailures.set(failureKey, {
    until: Date.now() + VISIBLE_PANE_FAILURE_BACKOFF_MS,
    message: firstError ? firstError.message : 'tmux could not read the pinned pane'
  });
  throw firstError || new Error('tmux could not read the pinned pane');
}

/**
 * {@link visiblePane}'s own tmux invocation, against a given socket.
 * @param {string} socketArg - `''` for the default server, or ` -L <socket>` (leading space).
 * @param {string} session
 * @param {string} paneId
 * @param {string} server
 * @returns {{paneId: string, height: number, x: number, y: number, rows: string[]}}
 */
function _execVisiblePane(socketArg, session, paneId, server) {
  // Re-checked here too (`visiblePane` already checked once): this is the
  // function that actually runs `display-message`, which answers for the
  // ATTACHED CLIENT's session when `-t` cannot resolve one, rather than
  // failing (#968) — the guard has to sit in the same function body as the
  // command it guards, not just somewhere earlier in the call chain.
  const existence = socketArg ? _probeTccSession(session) : probeSession(session);
  if (!existence.live) {
    throw new Error(`tmux session "${session}" does not exist`);
  }
  // Not `_exec`: it trims, and a trimmed capture has lost its leading rows.
  const out = execSync(
    `tmux${socketArg} display-message -p -t ${_target(session, paneId)} '${_VISIBLE_PANE_FORMAT}' \\; capture-pane -e -p -t ${_target(session, paneId)}`,
    { timeout: DEFAULT_TIMEOUT, encoding: 'utf8', env: _defaultChildEnv() }
  );
  return _parseVisiblePane(out, { session, paneId, server });
}

/**
 * Split `visiblePane`'s raw output into the pane's identity, height, cursor
 * and rows, refusing anything that is not the pinned pane or does not line up
 * row for row.
 * @param {string} out - The identity line (`_VISIBLE_PANE_FORMAT`), then one line per visible row.
 * @param {{session: string, paneId: string, server: string}} expect - The pane that was asked for, and the server it was created in.
 * @returns {{paneId: string, height: number, x: number, y: number, rows: string[]}}
 * @throws {Error} If the first line is malformed, names another pane, session
 *   or server (`tcOtherServer: true` for the last), reports more than one window
 *   or pane, the rows do not number the height, or the cursor is outside them.
 */
function _parseVisiblePane(out, expect) {
  const all = String(out).split('\n');
  // Whole fields only: `parseInt` would read `12abc` as 12. The session name is
  // everything after the seventh comma.
  const fields = String(all[0]).split(',');
  if (fields.length < 8) throw new Error('tmux did not return the visible pane row for row');
  const [paneId, windows, panes, h, cx, cy, server] = fields;
  const sessionName = fields.slice(7).join(',');
  // The server first: a pane id and a session name can both recur in a new
  // server, and there they name something else.
  if (!expect || typeof expect.server !== 'string' || !/^\d+\.\d+$/.test(expect.server) || server !== expect.server) {
    throw Object.assign(new Error('tmux answered from a different server than the one the pane was created in'), { tcOtherServer: true });
  }
  if (paneId !== expect.paneId || sessionName !== String(expect.session)) {
    throw new Error('tmux answered for a different pane or session than the one pinned');
  }
  if (windows !== '1' || panes !== '1') {
    throw new Error('the session no longer has exactly one pane');
  }
  const [height, x, y] = [h, cx, cy].every((f) => /^\d+$/.test(f)) ? [h, cx, cy].map(Number) : [NaN, NaN, NaN];
  // tmux ends the capture with a newline, so the split leaves one empty tail.
  const rows = all.slice(1, all[all.length - 1] === '' ? -1 : undefined);
  if (!Number.isInteger(height) || !Number.isInteger(x) || !Number.isInteger(y)
    || rows.length !== height || y < 0 || y >= height) {
    throw new Error('tmux did not return the visible pane row for row');
  }
  return { paneId, height, x, y, rows };
}

/**
 * The working directory of a session's active pane — where the engine process
 * running in it actually is. An engine can move into a git worktree after launch,
 * so this can differ from the directory the session was created in, and the wrap
 * needs to know which tree the session's edits landed in (#1469).
 *
 * `display-message` falls back to the attached client when the target session is
 * absent instead of erroring, which would report some OTHER session's directory;
 * existence is checked first for that reason.
 *
 * Checks the TCC-authorized server FIRST (#2929 follow-up, issue comment
 * #6699775329, R2 Round 3 PRR-A R-Gate HOLD): for a TCC-bootstrapped
 * session, the default server only holds an attach proxy whose own pane is
 * the attach command itself, not the engine's actual working directory —
 * querying it would report the wrong path. Existence on `TCC_SOCKET` is
 * checked via {@link _probeTccSession} rather than inferred from whether
 * `display-message` happened to error there, for the same reason existence
 * on the default server is checked rather than inferred: a prior version of
 * this fix checked `hasSession` (default only) BEFORE trying `TCC_SOCKET` at
 * all, so a session that exists ONLY on `TCC_SOCKET` (no default-server
 * proxy) returned `null` immediately, without ever querying the server that
 * actually has it.
 *
 * Returns `null` outright, never falling through to the default server, if
 * the TCC-authorized existence check itself never answers (R3 Round 3,
 * #2929: PRR-A R-Gate HOLD) — an unanswered probe is "unknown," and the
 * default server's own answer (if it has a same-named attach proxy at all)
 * would be the proxy's own pane, not the real session's, which is exactly
 * the wrong path this function exists to avoid reporting.
 *
 * @param {string} session - Session name.
 * @returns {string|null} Absolute path, or null when the session does not
 *   exist on either server, TCC existence could not be confirmed, tmux did
 *   not answer, or reported nothing.
 */
function paneCurrentPath(session) {
  try {
    const tccProbe = _probeTccSession(session);
    if (!tccProbe.answered) {
      log.debug('Could not confirm TCC-authorized session existence before reading pane_current_path', { session, cause: tccProbe.cause });
      return null;
    }
    if (!tccProbe.live && !hasSession(session)) return null;
    const socketFlag = tccProbe.live ? `-L ${_escapeArg(module.exports.TCC_SOCKET)} ` : '';
    const out = _exec(`tmux ${socketFlag}display-message -p -t ${_target(session)} '#{pane_current_path}'`);
    return String(out || '').trim() || null;
  } catch (err) {
    log.debug('pane_current_path could not be read', { session, error: err.message });
    return null;
  }
}

/**
 * Set tmux mouse mode on or off for a session.
 * @param {string} session - Session name
 * @param {boolean} on - Whether to enable mouse mode
 * @param {object} [options] - Options
 * @param {boolean} [options.hooks] - Set mouse-toggle hooks
 */
function setMouse(session, on, options = {}) {
  if (!hasSession(session)) {
    throw new Error(`tmux session "${session}" does not exist`);
  }

  const value = on ? 'on' : 'off';
  _exec(`tmux set-option -t ${_target(session)} mouse ${value}`);

  if (options.hooks) {
    if (on) {
      // Set hooks that auto-toggle mouse on window changes
      try {
        _exec(`tmux set-hook -t ${_target(session)} after-select-window "set mouse on"`);
        _exec(`tmux set-hook -t ${_target(session)} after-select-pane "set mouse on"`);
      } catch (err) {
        log.warn('Failed to set mouse hooks', { session, error: err.message });
      }
    } else {
      try {
        _exec(`tmux set-hook -u -t ${_target(session)} after-select-window`);
        _exec(`tmux set-hook -u -t ${_target(session)} after-select-pane`);
      } catch (err) {
        log.warn('Failed to unset mouse hooks', { session, error: err.message });
      }
    }
  }

  log.debug('Set mouse mode', { session, mouse: on });
}

/**
 * Resolve the EFFECTIVE tmux mouse value from the session-level and global
 * reads (#574 RC1). tmux's session-level `show-options -v mouse` is EMPTY
 * when the session carries no override, so the session value alone
 * misreports every global-`mouse on` session (deploy/tmux.conf) as off —
 * which poisoned `sessionState.mouseOn` and let select mode strand
 * session-level `mouse off` overrides. Empty session value → fall back to
 * the global.
 * @param {string} sessionVal - Trimmed `show-options -t <s> -v mouse` output
 * @param {string} globalVal - Trimmed `show-options -g -v mouse` output
 * @returns {boolean}
 */
function _resolveMouseValue(sessionVal, globalVal) {
  return _resolveMouseState(sessionVal, globalVal).on;
}

/**
 * Resolve the effective mouse value AND whether it comes from a
 * session-level override (#579). The value alone loses information a
 * correct restore needs: `mouse on` inherited from the global and `mouse on`
 * explicitly set on the session are the same boolean but different
 * configurations — restoring an inherited state by SETTING the value
 * strands a session-level override that pins the session against future
 * global changes (the benign-valued sibling of #574 RC2).
 * @param {string} sessionVal - Trimmed `show-options -t <s> -v mouse` output
 * @param {string} globalVal - Trimmed `show-options -g -v mouse` output
 * @returns {{on: boolean, explicit: boolean}} `explicit` = a session-level
 *   override exists (the session does NOT inherit the global)
 */
function _resolveMouseState(sessionVal, globalVal) {
  const explicit = sessionVal !== '';
  const effective = explicit ? sessionVal : globalVal;
  return { on: effective === 'on', explicit };
}

/**
 * Get the current EFFECTIVE mouse mode for a session: its session-level
 * override when one exists, else the global value it inherits.
 * @param {string} session - Session name
 * @returns {boolean}
 */
function getMouse(session) {
  return getMouseState(session).on;
}

/**
 * Get the effective mouse mode for a session plus its SOURCE (#579):
 * whether the value is a session-level override or inherited from the
 * global. Consumers restoring a prior state need the source — an inherited
 * state is restored by unsetting (see unsetMouse), not by re-setting the
 * value.
 * @param {string} session - Session name
 * @returns {{on: boolean, explicit: boolean}}
 */
function getMouseState(session) {
  if (!hasSession(session)) {
    throw new Error(`tmux session "${session}" does not exist`);
  }

  try {
    const sessionVal = _exec(`tmux show-options -t ${_target(session)} -v mouse 2>/dev/null`).trim();
    const globalVal = _exec('tmux show-options -g -v mouse 2>/dev/null').trim();
    return _resolveMouseState(sessionVal, globalVal);
  } catch {
    return { on: false, explicit: false };
  }
}

/**
 * Remove a session-level mouse override so the session inherits the global
 * value again (#579). This is the correct "restore" when the pre-change
 * state was inherited — setMouse would write an override that pins the
 * session against future global changes.
 * @param {string} session - Session name
 */
function unsetMouse(session) {
  if (!hasSession(session)) {
    throw new Error(`tmux session "${session}" does not exist`);
  }
  _exec(`tmux set-option -u -t ${_target(session)} mouse`);
  log.debug('Unset session-level mouse override', { session });
}

/**
 * Read the newest tmux paste buffer — the text the operator last copied.
 *
 * A drag in the web terminal is consumed by the TUI, which copies on the HOST
 * (pbcopy plus a tmux buffer) and never reaches the viewing device (#431). The
 * buffer is the one half of that copy a browser can be handed, so the session
 * page's Copy button reads it here (#438).
 *
 * Buffers belong to the tmux SERVER, not to a session; every TangleClaw session
 * shares the default server, so the newest buffer is the last thing copied
 * anywhere on it. `sendKeys` deletes its own delivery buffers for that reason.
 *
 * Deliberately not routed through `_exec`: that helper trims its output, and a
 * copied snippet's leading indentation is content, not noise.
 *
 * **Never a bare `tmux show-buffer` (#2773).** That reads whichever buffer
 * tmux itself considers "newest" with no `-b`, and on tmux 3.3a (Debian
 * bookworm's packaged version, so the Testament container pool's — plausibly
 * in the wild too) that can be a `tc-send-*` delivery buffer still in flight
 * between `_loadPasteBuffer` creating it and `_pasteNamedBuffer` deleting it:
 * confirmed on the real pool, `show-buffer` answered the in-flight delivery
 * text instead of the operator's own copy. tmux 3.6a does not have this gap
 * — `show-buffer` there already skips a named buffer — but this function
 * must not depend on which tmux build it's running against. Reading the
 * ordered buffer list (newest-created first, named and anonymous
 * interleaved — verified against a real tmux server) and skipping every
 * `tc-send-*` name explicitly is correct on both.
 *
 * **Never a bare `show-buffer` call at all, even when the list came back
 * empty (PRR-B, Round 2 of #2773).** A fallback to bare `show-buffer` for
 * "the list had nothing to filter" reopens the exact race this function
 * exists to close: `list-buffers` and the read are two separate commands,
 * and a concurrent `_loadPasteBuffer` can create a `tc-send-*` buffer in
 * the gap between them — on tmux 3.3a the bare call would then answer with
 * that delivery text, not "no buffer," the empty list having proven
 * nothing about what exists a moment later. An empty list answers
 * `no-buffer` directly instead; a buffer that appears after this function
 * already decided there was nothing is a later caller's to see, not a
 * reason to risk reading the wrong one now.
 * @param {object} [options] - Options
 * @param {number} [options.timeout] - Timeout in ms (default 5000)
 * @returns {{ ok: true, text: string } | { ok: false, cause: 'no-buffer'|'no-server'|'tmux-missing'|'error', error: string }}
 *   `cause` tells apart the three honest "nothing to hand you" states:
 *   `no-buffer` (server up, nothing but a delivery-in-flight buffer, or
 *   nothing at all, copied yet), `no-server` (no tmux server on this socket —
 *   nothing has been copied either), `tmux-missing` (no `tmux` binary on PATH
 *   at all); `error` is anything else, with the message.
 */
function readNewestBuffer(options = {}) {
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  const execOpts = { timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: _defaultChildEnv() };
  try {
    const list = execFileSync('tmux', ['list-buffers', '-F', '#{buffer_name}'], execOpts);
    const name = list.split('\n').filter(Boolean).find((n) => !n.startsWith(PASTE_BUFFER_PREFIX));
    if (!name) {
      return { ok: false, cause: 'no-buffer', error: 'Nothing to copy yet — no terminal selection has been copied' };
    }
    const text = execFileSync('tmux', ['show-buffer', '-b', name], execOpts);
    return { ok: true, text };
  } catch (err) {
    const stderr = String((err && err.stderr) || '');
    if (err && err.code === 'ENOENT') {
      return { ok: false, cause: 'tmux-missing', error: 'tmux is not installed on the TangleClaw host' };
    }
    if (wasTimedOut(err)) {
      log.error('tmux show-buffer timed out', { timeout });
      return { ok: false, cause: 'error', error: `tmux did not answer within ${timeout}ms` };
    }
    // Plural ("no buffers", list-buffers/show-buffer with no `-b` on an empty
    // server) and singular ("no buffer <name>", a `-b` race: the named buffer
    // listed a moment ago was deleted — by its own paste — before this read).
    if (/no buffers?\b/i.test(stderr)) {
      return { ok: false, cause: 'no-buffer', error: 'Nothing to copy yet — no terminal selection has been copied' };
    }
    if (/no server running|error connecting/i.test(stderr)) {
      return { ok: false, cause: 'no-server', error: 'Nothing to copy yet — the tmux server is not running' };
    }
    const message = stderr.trim() || (err && err.message) || 'tmux show-buffer failed';
    log.error('tmux show-buffer failed', { error: message });
    return { ok: false, cause: 'error', error: message };
  }
}

/**
 * Check if tmux server is running.
 * @returns {boolean}
 */
function isServerRunning() {
  try {
    _exec('tmux list-sessions 2>/dev/null');
    return true;
  } catch {
    // tmux server not running or no sessions — check if binary exists
    try {
      _exec('which tmux');
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Escape a shell argument for safe use in commands. This is
 * {@link shellWord} itself, kept under this name because the call sites and
 * the tests that read this module use it.
 * @type {(arg: *) => string}
 */
const _escapeArg = shellWord;

/**
 * Build a `-t` target argument that matches a session name EXACTLY.
 *
 * tmux resolves a target name by trying, in order: the exact session name, then
 * a unique PREFIX of one, then an fnmatch pattern. That fallback is a
 * convenience for humans typing at a prompt, and it is destructive from code:
 * with no session named `TangleClaw`, `kill-session -t TangleClaw` silently
 * resolves to `TangleClaw-Roadmap` and kills a different project's session —
 * which is how one project's relaunch killed another's live session. The same
 * fallback was verified on `send-keys` and `set-option`, so it could also type
 * into, and reconfigure, a neighbour.
 *
 * The `=` prefix demands an exact match. The trailing colon is not cosmetic:
 * `=name` is honoured only by commands taking a *target-session*
 * (`has-session`, `kill-session`). Commands taking a target-pane or an option
 * scope — `send-keys`, `capture-pane`, `paste-buffer`, `set-option`,
 * `show-option(s)`, `set-hook` — reject a bare `=name` outright ("can't find
 * pane"), and accept `=name:` , which resolves the session exactly and then
 * takes its current window/pane. Verified against tmux 3.6a, including that
 * `set-option -t '=name:'` still writes the SESSION option, not a window one.
 *
 * Every `-t` in this module must go through here. The one command this cannot
 * protect is `display-message`, which falls back to the attached client instead
 * of erroring on an absent session — its caller guards existence separately.
 *
 * With a pane id, the target is that one pane and nothing else. `=name:` names
 * a session's CURRENT pane, which changes when another pane is selected; a
 * caller that must keep reading the same pane (#2186) pins its id (`%12`) and
 * passes it here. A pane id is server-wide, so the session name does not
 * narrow it: the caller checks the pane still belongs to the session.
 *
 * @param {string} name - Session name
 * @param {string} [paneId] - A pinned pane id (`%<n>`); the target is then exactly that pane
 * @returns {string} Shell-escaped exact-match target (e.g. `'=TangleClaw:'`, or `'%12'`)
 * @throws {Error} If `paneId` is given and is not a pane id
 */
function _target(name, paneId) {
  if (paneId !== undefined) {
    if (typeof paneId !== 'string' || !/^%\d+$/.test(paneId)) throw new Error('not a tmux pane id');
    return _escapeArg(paneId);
  }
  return _escapeArg(`=${String(name)}:`);
}

/**
 * Seams for the non-blocking pane read. `bin` is the program run, so a test
 * can stand a slow or failing one in for tmux; `execFile` is the spawner.
 * `now` is the clock the keys to the survey go by, in milliseconds: one that
 * nobody sets, so it never goes back.
 */
const _async = {
  bin: 'tmux',
  execFile,
  now: () => performance.now()
};

/**
 * What a read rejects with when its time is used up before it can ask on.
 * @returns {Error} Marked as a command that ran over its limit is
 */
function _outOfTime() {
  return Object.assign(new Error('tmux command timed out before it started'), { tcTimedOut: true });
}

/**
 * Run one tmux command without blocking the event loop.
 *
 * `execFile` with an argument array: no shell is involved, so a session name
 * is data and never syntax. The child is killed outright when it outlives
 * `timeout`, and Node reaps it, so a wedged tmux leaves no process behind.
 *
 * @param {string[]} args - tmux arguments
 * @param {number} timeout - Milliseconds before the child is killed
 * @param {object} [options]
 * @param {boolean} [options.trim=true] - Set `false` for stdout as tmux printed it
 * @returns {Promise<string>} stdout, trimmed as `_exec` trims it
 */
function _execAsync(args, timeout, { trim = true } = {}) {
  return new Promise((resolve, reject) => {
    if (!(timeout > 0)) {
      reject(_outOfTime());
      return;
    }
    _async.execFile(_async.bin, args, { timeout, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: DEFAULT_MAX_BUFFER, env: _defaultChildEnv() },
      (err, stdout, stderr) => {
        if (!err) { resolve(trim ? String(stdout).trim() : String(stdout)); return; }
        if (stderr && !err.stderr) err.stderr = String(stderr);
        // Checked ahead of the timeout branch below for the same reason as
        // `_exec` (#3628): named explicitly rather than left to fall through
        // to the generic `reject(err)`, so a caller reading `err.code` doesn't
        // have to know Node's async maxBuffer error shape itself.
        if (_wasBufferExceeded(err)) {
          reject(Object.assign(new Error(`tmux command output exceeded maxBuffer (${DEFAULT_MAX_BUFFER} bytes)`),
            { tcBufferExceeded: true, maxBuffer: DEFAULT_MAX_BUFFER }));
          return;
        }
        // Node marks a child it killed for running over `timeout`.
        if (err.killed || wasTimedOut(err)) {
          log.error('tmux command timed out', { args, timeout });
          reject(Object.assign(new Error(`tmux command timed out after ${timeout}ms`), { tcTimedOut: true }));
          return;
        }
        reject(err);
      });
  });
}

/**
 * Undo the quoting tmux applies when it prints `#{pane_start_command}`.
 *
 * tmux prints a command with no special character bare, and any other wrapped
 * in double quotes with `"`, a backslash, and a `$` that opens a variable name
 * escaped by a backslash. It also writes a line break and a tab as `\n` and
 * `\t`. Only the first three are undone, in both forms tmux has written the
 * `$` in. Anything else answers null: a caller that judges this string
 * must be handed exactly what was given to tmux, or nothing.
 * @param {string} printed - One pane's `#{pane_start_command}`, as tmux printed it.
 * @returns {string|null} The command; '' for a pane with none; null when it cannot be read back exactly.
 */
function unquoteStartCommand(printed) {
  if (typeof printed !== 'string') return null;
  if (!printed.startsWith('"')) return /["\\]/.test(printed) ? null : printed;
  if (printed.length < 2 || !printed.endsWith('"')) return null;
  const body = printed.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '"') return null;
    if (ch !== '\\') { out += ch; continue; }
    const next = body[i + 1];
    if (next !== '"' && next !== '$' && next !== '\\') return null;
    // tmux 3.4 writes a `$` that opens a variable name as `\\$`, where 3.3a and
    // 3.6a write `\$` (each measured). No measured version writes `\\$name`
    // for anything else: a real backslash in front of such a `$` comes out as
    // `\\\\$` on 3.4 and `\\\$` on the others, and both still read correctly here.
    if (next === '\\' && body[i + 2] === '$' && /[A-Za-z_{]/.test(body[i + 3] || '')) {
      out += '$';
      i += 2;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

/**
 * What separates a session's name from its start command in the listing. A
 * colon, because tmux never lets one into a session name (it stores `a:b` as
 * `a_b`), so the first colon on a line always ends the name. Not a tab or
 * any other control character: a tmux client that does not take its output
 * to be UTF-8 prints those as `_`, and the line can no longer be split. The
 * listing asks for UTF-8 as well, and this does not depend on that holding.
 */
const PANE_COMMAND_SEPARATOR = ':';
const PANE_COMMAND_FORMAT = `#{session_name}${PANE_COMMAND_SEPARATOR}#{pane_start_command}`;

/**
 * What tmux prints when there is no server to ask: none is running, or its
 * socket does not exist. Anything else it fails with is not this.
 */
const NO_SERVER = /(^|\n)(no server running on |error connecting to .* \(No such file or directory\))/;

/**
 * The command every live pane was started with, by session, in one
 * invocation and without blocking the event loop.
 *
 * tmux keeps the string it was handed for as long as the pane lives, across
 * restarts of TangleClaw, so this is a record of how each session was launched
 * that needs no table. A pane opened later by a split has no start command
 * and is left out; its session is still listed.
 *
 * Three outcomes: the panes; an answered "nothing is live", only when tmux
 * itself said there is no server to ask; or `answered: false` for every other
 * failure, a listing that cannot be split into names and commands included.
 * An unanswered read says nothing about any session.
 *
 * Stricter than {@link _readSessionNames}, on purpose. That reader takes any
 * reply from tmux, and a missing tmux, as "nothing is live", because its
 * callers must not leave stale rows unknown forever. This one feeds a verdict
 * that reads "no pane" as nothing to act on, so a tmux that refused the
 * client, lost its socket's permissions or failed some other way must not
 * arrive there as an empty fleet.
 * @param {object} [options] - Options.
 * @param {number} [options.timeout] - Milliseconds before the invocation is killed.
 * @returns {Promise<{answered: boolean, cause: (string|null), sessions: Map<string, Array<string|null>>}>}
 *   Per session, one entry per pane that has a start command; null for one that could not be read back.
 */
async function listPaneStartCommands(options = {}) {
  const sessions = new Map();
  let out;
  try {
    // `-u`: a client that is not told its output is UTF-8 prints every control
    // and non-ASCII character as `_`. tmux decides that from `TMUX` and the
    // locale, and the server has neither, so a command holding such a
    // character would come back altered and be judged as if it were exact.
    out = await _execAsync(['-u', 'list-panes', '-a', '-F', PANE_COMMAND_FORMAT], options.timeout || DEFAULT_TIMEOUT);
  } catch (err) {
    if (err && err.tcTimedOut) return { answered: false, cause: 'read-timed-out', sessions };
    // A string code is the spawn failing: there was no tmux to run.
    if (err && typeof err.code === 'string') return { answered: false, cause: 'tmux-not-run', sessions };
    if (NO_SERVER.test(String((err && err.message) || ''))) return { answered: true, cause: null, sessions };
    log.warn('tmux could not list panes; no session\'s start command was read', { error: String((err && err.message) || '').split('\n').slice(1).join(' ').trim().slice(0, 200) });
    return { answered: false, cause: 'tmux-failed', sessions };
  }
  for (const line of out.split('\n')) {
    if (line === '') continue;
    // Every line tmux prints for this format holds the separator after a
    // name. One that does not is output this reader does not understand, and
    // nothing read from it can be trusted: not this line, and not the others.
    const at = line.indexOf(PANE_COMMAND_SEPARATOR);
    if (at <= 0) {
      log.warn('tmux listed panes in a form that could not be split; no session\'s start command was read');
      return { answered: false, cause: 'unparseable', sessions: new Map() };
    }
    const name = line.slice(0, at);
    if (!sessions.has(name)) sessions.set(name, []);
    const printed = line.slice(at + 1);
    if (printed === '') continue;
    sessions.get(name).push(unquoteStartCommand(printed));
  }
  return { answered: true, cause: null, sessions };
}

/**
 * Ask whether one session is live without blocking the event loop.
 *
 * The non-blocking form of {@link probeSession}, with the same three answers:
 * live, a real negative, or `answered: false` when tmux gave no answer: it
 * said nothing in time, or it could not be run at all.
 *
 * @param {string} name - Session name, matched exactly
 * @param {number} [timeout] - Milliseconds before the probe is killed
 * @param {object} [options]
 * @param {boolean} [options.strict] - Take only tmux's own "it is not there" for an absence ({@link _failedStrictProbe});
 *   without it every exit code is one
 * @returns {Promise<{live: boolean, answered: boolean, cause: (string|null), noTmux?: boolean}>}
 */
async function probeSessionAsync(name, timeout = DEFAULT_TIMEOUT, options = {}) {
  try {
    await _execAsync(['has-session', '-t', `=${String(name)}:`], timeout);
    return { live: true, answered: true, cause: null };
  } catch (err) {
    if (err && err.tcTimedOut) return { live: false, answered: false, cause: 'read-timed-out' };
    if (options.strict) return _failedStrictProbe(err);
    // tmux answering "no" exits with a number. Anything else (no such program,
    // no process or descriptor to run it with) is tmux not being asked at all,
    // and that must not be reported as the session being absent.
    if (!err || typeof err.code !== 'number') return { live: false, answered: false, cause: 'probe-failed' };
    return { live: false, answered: true, cause: null };
  }
}

/**
 * {@link sessionCreatedAt} without blocking the event loop (#4055), with the same
 * answers. It too asks first whether the session is there, or takes the
 * caller's word for it.
 * @param {string} name - Session name, matched exactly
 * @param {object} [options]
 * @param {number} [options.timeout] - Milliseconds before a command is killed
 * @param {object} [options.probe] - A {@link probeSessionAsync} result the caller
 *   already has, reused instead of asking again.
 * @returns {Promise<{createdAt: number|null, answered: boolean, cause: string|null}>}
 */
async function sessionCreatedAtAsync(name, options = {}) {
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  const probe = options.probe || await module.exports.probeSessionAsync(name, timeout);
  if (!probe.live) return { createdAt: null, answered: probe.answered, cause: probe.cause };
  try {
    const seconds = Number(await _execAsync(['display-message', '-p', '-t', `=${String(name)}:`, '#{session_created}'], timeout));
    return seconds > 0
      ? { createdAt: seconds, answered: true, cause: null }
      : { createdAt: null, answered: true, cause: 'unparseable' };
  } catch (err) {
    return err.tcTimedOut
      ? { createdAt: null, answered: false, cause: 'read-timed-out' }
      : { createdAt: null, answered: true, cause: 'read-failed' };
  }
}

/**
 * Whether tmux can be run on this machine, asked without blocking the event
 * loop (#4055), for `GET /api/health`. It asks tmux for its version, which needs
 * no tmux server. Only a program that cannot be started is a "no": one that
 * takes too long is there.
 * @param {number} [timeout] - Milliseconds before the command is killed
 * @returns {Promise<boolean>}
 */
function canRunAsync(timeout = 2000) {
  return _execAsync(['-V'], timeout).then(() => true, (err) => typeof err.code !== 'string');
}

/**
 * Resolve the tmux server that owns a named engine pane. TCC is checked
 * first because protected launches also have a same-named default-server
 * attach proxy; reading that proxy is not reading the engine pane (#3771).
 * An unanswered TCC probe fails closed instead of falling through to the
 * wrong server.
 *
 * @param {string} name
 * @param {number} timeout - Milliseconds for both questions together
 * @param {object} [options] - For {@link probeSessionAsync}; the question to the TCC server is always a strict one
 * @returns {Promise<{live: boolean, answered: boolean, cause: string|null, socketArgs: string[]}>}
 */
async function probeSessionSocketAsync(name, timeout, options = {}) {
  const endsAt = Date.now() + timeout;
  const left = () => endsAt - Date.now();
  try {
    await _execAsync(['-L', module.exports.TCC_SOCKET, 'has-session', '-t', `=${String(name)}:`], left());
    return { live: true, answered: true, cause: null, socketArgs: ['-L', module.exports.TCC_SOCKET] };
  } catch (err) {
    if (err && err.tcTimedOut) {
      return { live: false, answered: false, cause: 'tcc-read-timed-out', socketArgs: [] };
    }
    // From stderr alone, as in `_failedStrictProbe`: the message holds the command too, and is no word of tmux.
    if (!err || typeof err.code !== 'number' || !_ABSENT_TCC_SESSION_RE.test(String(err.stderr || ''))) {
      return { live: false, answered: false, cause: 'tcc-probe-failed', socketArgs: [] };
    }
  }
  const fallback = await module.exports.probeSessionAsync(name, left(), options);
  return { ...fallback, socketArgs: [] };
}

/**
 * Read a pane's tail and its cursor without blocking the event loop (#2086).
 *
 * The non-blocking form of `capturePane` followed by `cursorInfo`, for a
 * caller that judges many panes and must not be held by one of them. It
 * answers what those two answer, from four tmux commands where they run
 * seven: the session is probed once, and one `display-message` reports the
 * alternate-screen flag and the cursor together.
 *
 * It keeps their contracts:
 *   - an absent session rejects, as `capturePane` throws;
 *   - a capture that fails resolves with no lines, as `capturePane` returns;
 *   - a cursor that cannot be read resolves `cursor: null`, which a caller
 *     treats as "judge by text alone";
 *   - a read tmux did not answer in time rejects with `tcTimedOut`.
 *
 * `timeout` bounds the whole read, not each command.
 *
 * @param {string} session - Session name, matched exactly
 * This is `lib/medusa-wake.js`'s own live async read path — every one of its
 * three production wake triggers (periodic ticks, requested scans, booked
 * follow-ups) reads a pane through this function, never `capturePane`. When
 * the captured tail shows the Antigravity CLI survey prompt (#3111) and
 * `options.dismissSurvey` is not explicitly `false`, sends `0` ("Skip") and
 * re-reads once, within the SAME overall deadline, so `medusa-wake` is never
 * left wedged on `pane-no-prompt` behind a banner nothing else would clear.
 * Best-effort: a failed dismissal attempt is logged, never thrown, and the
 * re-read passes `dismissSurvey: false` so a survey still on screen after
 * one attempt is returned as-is rather than retried forever.
 * @param {object} [options]
 * @param {number} [options.lines=5] - Lines of tail to capture
 * @param {number} [options.timeout=5000] - Milliseconds for the whole read
 * @param {boolean} [options.dismissSurvey] - Set `false` to skip the Antigravity survey auto-dismiss (and its one re-read)
 * @param {boolean} [options.strict] - A capture that fails rejects with `tcUnreadable` instead of resolving with no lines,
 *   and only tmux's own word that the session is not there counts as absent
 * @returns {Promise<{cap: {lines: string[], alternateScreen: boolean}, above: number, cursor: ({x: number, y: number, line: string, visible: (boolean|null)}|null)}>}
 *   `above` is how many of the lines come before the screen ({@link _rowsAboveScreen})
 */
async function readPaneAsync(session, options = {}) {
  const reading = _surveyReading();
  const target = `=${String(session)}:`;
  const deadline = Date.now() + (options.timeout || DEFAULT_TIMEOUT);
  const left = () => deadline - Date.now();

  // Existence first, as every `display-message` caller must: that command
  // answers for the attached client when its target is absent.
  const probe = await module.exports.probeSessionSocketAsync(session, left(), { strict: options.strict });
  if (!probe.answered) {
    // Flagged as tmux saying nothing, whichever way it failed to answer: a
    // caller must not read this as "the session is gone".
    throw Object.assign(new Error(`tmux gave no answer to the session probe (${probe.cause})`), { tcTimedOut: true, tcProbeCause: probe.cause });
  }
  if (!probe.live) throw new Error(`tmux session "${session}" does not exist`);

  // One round trip for the three facts the two synchronous readers ask for
  // separately. A failure here is not fatal to the capture: the pane is read
  // as an ordinary screen with no cursor, which is the weaker judgment.
  let alternateScreen = false;
  let x = NaN;
  let y = NaN;
  let visible = null;
  let height = NaN;
  try {
    const facts = await _execAsync([...probe.socketArgs, 'display-message', '-p', '-t', target, '#{alternate_on},#{cursor_x},#{cursor_y},#{cursor_flag},#{pane_height}'], left());
    const [alt, rawX, rawY, rawFlag, rawHeight] = String(facts).split(',');
    visible = _cursorShown(rawFlag);
    height = Number.parseInt(rawHeight, 10);
    alternateScreen = String(alt).trim() === '1';
    x = Number.parseInt(rawX, 10);
    y = Number.parseInt(rawY, 10);
  } catch (err) {
    if (err && err.tcTimedOut) throw err;
  }

  let lines = [];
  let above = 0;
  try {
    // An alternate-screen pane has no scrollback, so it takes no range flag.
    const range = alternateScreen ? [] : ['-S', String(-(options.lines || 5))];
    const printed = await _execAsync([...probe.socketArgs, 'capture-pane', '-t', target, '-p', ...range], left(), { trim: false });
    lines = printed.trim().split('\n');
    above = _rowsAboveScreen(printed, height);
  } catch (err) {
    if (err && err.tcTimedOut) throw err;
    log.error('Failed to capture pane', { session, error: err.message });
    if (options.strict) throw Object.assign(err, { tcUnreadable: true });
  }

  if (options.dismissSurvey !== false && module.exports._isAntigravitySurveyPrompt(lines)) {
    const sent = _takeSurveyKey(session, reading);
    try {
      if (sent) await _execAsync([...probe.socketArgs, 'send-keys', '-t', target, '0'], left());
    } catch (err) {
      log.warn('Failed to auto-dismiss the Antigravity CLI survey prompt', { session, error: err.message });
    } finally {
      if (sent) sent();
    }
    const rest = left();
    if (!(rest > 0)) throw _outOfTime();
    return module.exports.readPaneAsync(session, { ...options, dismissSurvey: false, timeout: rest });
  }

  let cursor = null;
  if (Number.isInteger(x) && Number.isInteger(y)) {
    try {
      const line = await _execAsync([...probe.socketArgs, 'capture-pane', '-e', '-p', '-t', target, '-S', String(y), '-E', String(y)], left());
      cursor = { x, y, line: String(line), visible };
    } catch (err) {
      if (err && err.tcTimedOut) throw err;
    }
  }
  return { cap: { lines, alternateScreen }, above, cursor };
}

/**
 * How many rows of a capture come before the screen, from the history tmux
 * keeps above it. tmux prints every row of the screen, also the blank ones, so
 * the rows over the pane's height are history. Blank rows the capture begins
 * with are left out, because trimming it for the reader takes them away.
 * @param {string} printed - What `capture-pane` printed, untrimmed
 * @param {number} height - The pane's height, or NaN when tmux did not say
 * @returns {number} 0 when it cannot be told, so nothing is taken for history that may be on the screen
 */
function _rowsAboveScreen(printed, height) {
  if (!(height > 0)) return 0;
  const rows = printed.replace(/\n$/, '').split('\n');
  const blank = rows.findIndex((row) => row.trim() !== '');
  return Math.max(0, rows.length - height - Math.max(0, blank));
}

/**
 * The capture {@link readPaneAsync} would have answered for fewer `lines`, taken
 * from a reading it made with more: the whole screen, and that many rows above
 * it. For a check that has to judge a pane at one depth whoever read it.
 * @param {{cap: {lines: string[], alternateScreen: boolean}, above: number}} pane - The reading
 * @param {number} lines - Rows to keep above the screen
 * @returns {{lines: string[], alternateScreen: boolean}}
 */
function capAtDepth(pane, lines) {
  if (!(pane.above > lines)) return pane.cap;
  return { ...pane.cap, lines: pane.cap.lines.slice(pane.above - lines).join('\n').trim().split('\n') };
}

/**
 * Resize `sessionName`'s window back up to a wide default when it has
 * shrunk below {@link MIN_TMUX_COLS}, and let it follow its viewers again once
 * they are all wide enough, without blocking the event loop — the async sibling
 * of {@link ensureMinWindowWidth}.
 *
 * `display-message` answers for the ATTACHED CLIENT when `-t` names an
 * absent session, rather than failing (same hazard the sync version's own
 * doc comment names) — checked first via `probeSessionAsync`, unless the
 * caller ({@link capturePaneAsync}) already made that exact check
 * (`_sessionVerified`), in which case a second async `has-session` spawn
 * for the same session is a pure redundant cost.
 *
 * Best-effort and never throws, including on its own timeout: a
 * window-geometry nicety must not fail or even delay the caller's actual
 * pane read.
 * @param {string} session - Session name
 * @param {number} timeout - Milliseconds for all its commands together
 * @param {object} [options]
 * @param {boolean} [options._sessionVerified] - Skip the existence check
 * @returns {Promise<void>}
 */
async function _ensureMinWindowWidthAsync(session, timeout, options = {}) {
  const target = `=${String(session)}:`;
  const endsAt = Date.now() + timeout;
  const left = () => endsAt - Date.now();
  try {
    if (!options._sessionVerified) {
      const probe = await module.exports.probeSessionAsync(session, left());
      if (!probe.answered || !probe.live) return;
    }
    const state = await _execAsync(['display-message', '-p', '-t', target, '#{window_width} #{window-size}'], left());
    const width = parseInt(state, 10);
    if (width > 0 && width < MIN_TMUX_COLS) {
      await _execAsync(['resize-window', '-t', target, '-x', String(DEFAULT_TMUX_COLS), '-y', String(DEFAULT_TMUX_ROWS)], left());
    } else if (_isPinnedAt(state, DEFAULT_TMUX_COLS)
      && _allAtLeast(await _execAsync(['list-clients', '-t', target, '-F', '#{client_width}'], left()), MIN_TMUX_COLS)) {
      await _execAsync(['set-option', '-w', '-u', '-t', target, 'window-size'], left());
    }
  } catch (err) {
    log.warn('Failed to ensure minimum tmux window width (async)', { session, error: err.message });
  }
}

/**
 * The async sibling of {@link _resolveCapturePaneTarget}: resolves which
 * tmux socket actually hosts `session`'s real pane, without blocking the
 * event loop.
 *
 * `display-message` falls back to the attached client's own session
 * instead of failing on an absent target — checked first via
 * `probeSessionAsync`, unless the caller ({@link capturePaneAsync}) already
 * made that exact check (`_sessionVerified`).
 * @param {string} session - Session name
 * @param {number} timeout - Milliseconds for all its commands together
 * @param {object} [options]
 * @param {boolean} [options._sessionVerified] - Skip the existence check
 * @returns {Promise<{altScreen: boolean, socketArgs: string[]}>} `socketArgs`
 *   is `[]` or `['-L', TCC_SOCKET]`, ready to spread into an `_execAsync` call.
 */
async function _resolveCapturePaneTargetAsync(session, timeout, options = {}) {
  const target = `=${String(session)}:`;
  const endsAt = Date.now() + timeout;
  const left = () => endsAt - Date.now();
  try {
    if (!options._sessionVerified) {
      const probe = await module.exports.probeSessionAsync(session, left());
      if (!probe.answered || !probe.live) return { altScreen: false, socketArgs: [] };
    }
    // A comma, not a tab, for the same reason the sync version uses one:
    // `display-message -p` rewrites an embedded tab to `_`, which would
    // merge both fields into one indistinguishable string.
    const info = await _execAsync(['display-message', '-t', target, '-p', '#{alternate_on},#{pane_current_command}'], left());
    if (module.exports._isTccAttachProxyPane(info)) {
      const socketArgs = ['-L', module.exports.TCC_SOCKET];
      try {
        const tccAltOn = await _execAsync([...socketArgs, 'display-message', '-t', target, '-p', '#{alternate_on}'], left());
        return { altScreen: String(tccAltOn).trim() === '1', socketArgs };
      } catch {
        return { altScreen: false, socketArgs };
      }
    }
    return { altScreen: String(info).trim().split(',')[0] === '1', socketArgs: [] };
  } catch {
    return { altScreen: false, socketArgs: [] };
  }
}

/**
 * Capture the current pane output without blocking the event loop — the
 * async sibling of {@link capturePane}, for a caller (`engine-error-monitor`'s
 * scan tick, the engine-health probe loop) that judges many sessions and
 * must not freeze the whole process behind one synchronous `execSync` per
 * tmux subprocess (#3369).
 *
 * Preserves every behavior {@link capturePane} has: the TCC attach-proxy
 * target resolution ({@link _resolveCapturePaneTargetAsync}), the minimum
 * window width restoration ({@link _ensureMinWindowWidthAsync}), and the
 * Antigravity CLI survey auto-dismiss with its one re-capture.
 *
 * `timeout` bounds the whole call, not each command — the same budget
 * {@link readPaneAsync} uses.
 *
 * When tmux does not answer whether the session is there, or runs out of time,
 * it rejects with `tcTimedOut`; when tmux says the session is not there, without
 * it. A capture that fails for any other reason resolves with no lines, unless
 * the caller asks for `strict`. An empty screen has one empty line, always.
 * @param {string} session - Session name
 * @param {object} [options]
 * @param {number} [options.lines] - Number of lines to capture (default 5)
 * @param {boolean} [options.full] - Capture full scrollback buffer
 * @param {number} [options.timeout] - Milliseconds for the whole call (default {@link DEFAULT_TIMEOUT})
 * @param {boolean} [options.dismissSurvey] - Set `false` to skip the Antigravity survey auto-dismiss (and its one re-capture)
 * @param {boolean} [options.strict] - A capture that fails, the shorter one after an overflow included, rejects with `tcUnreadable`
 * @returns {Promise<{lines: string[], alternateScreen: boolean, truncated?: boolean, captureError?: string}>} `truncated`/`captureError` mirror the sync {@link capturePane}'s tail-fallback contract (#3628)
 */
async function capturePaneAsync(session, options = {}) {
  const reading = _surveyReading();
  const deadline = Date.now() + (options.timeout || DEFAULT_TIMEOUT);
  const left = () => deadline - Date.now();

  const probe = await module.exports.probeSessionAsync(session, left(), { strict: options.strict });
  if (!probe.answered) {
    throw Object.assign(new Error(`tmux gave no answer to the session probe (${probe.cause})`), { tcTimedOut: true });
  }
  if (!probe.live) throw new Error(`tmux session "${session}" does not exist`);

  // #3369 — restore a narrowed window before reading, best-effort, same as
  // the sync `capturePane` does; never throws, so a slow/failing resize
  // never costs the caller its actual pane read. `_sessionVerified: true`
  // on both calls below: the probe just above already answered for this
  // exact session, so neither helper needs its own redundant probe.
  await _ensureMinWindowWidthAsync(session, left(), { _sessionVerified: true });

  const { altScreen, socketArgs } = await module.exports._resolveCapturePaneTargetAsync(session, left(), { _sessionVerified: true });
  const target = `=${String(session)}:`;

  let result;
  try {
    // Alternate screen panes have no scrollback history — skip range flags
    // and capture only the visible content, same as the sync version.
    const range = altScreen ? [] : (options.full ? ['-S', '-', '-E', '-'] : ['-S', String(-(options.lines || 5))]);
    const output = await _execAsync([...socketArgs, 'capture-pane', '-t', target, '-p', ...range], left());
    result = { lines: output.split('\n'), alternateScreen: altScreen };
  } catch (err) {
    if (err && err.tcTimedOut) throw err;
    // #3628 — same tail-fallback contract as the sync `capturePane`: a
    // full-history overflow degrades to the most recent
    // `CAPTURE_TAIL_FALLBACK_LINES` lines instead of silently returning
    // nothing, so a completion marker near the end of the pane still surfaces.
    if (_wasBufferExceeded(err) && options.full && !altScreen) {
      try {
        const tailOutput = await _execAsync(
          [...socketArgs, 'capture-pane', '-t', target, '-p', '-S', String(-CAPTURE_TAIL_FALLBACK_LINES)], left());
        result = { lines: tailOutput.split('\n'), alternateScreen: false, truncated: true };
      } catch (tailErr) {
        // Same contract the outer catch above already honors: an unanswered
        // tmux read rejects with `tcTimedOut`, it does not resolve as if it
        // had answered with nothing. Only a genuine capture failure (a
        // second buffer overflow, or any other real error) becomes the
        // named `captureError` result — a timeout on the RETRY must still
        // propagate as a timeout, or a caller distinguishing "unanswered"
        // from "answered empty" sees the wrong one (Arc R-Gate finding, #3628).
        if (tailErr && tailErr.tcTimedOut) throw tailErr;
        log.error('Failed to capture pane even after tail fallback (async)', { session, error: tailErr.message });
        if (options.strict) throw Object.assign(tailErr, { tcUnreadable: true });
        result = { lines: [], alternateScreen: false, truncated: true, captureError: tailErr.message };
      }
    } else {
      log.error('Failed to capture pane (async)', { session, error: err.message });
      if (options.strict) throw Object.assign(err, { tcUnreadable: true });
      result = { lines: [], alternateScreen: altScreen };
    }
  }

  if (options.dismissSurvey !== false && module.exports._isAntigravitySurveyPrompt(result.lines)) {
    const sent = _takeSurveyKey(session, reading);
    try {
      if (sent) await _execAsync(['send-keys', '-t', target, '0'], left());
    } catch (err) {
      log.warn('Failed to auto-dismiss the Antigravity CLI survey prompt (async)', { session, error: err.message });
    } finally {
      if (sent) sent();
    }
    const rest = left();
    if (!(rest > 0)) throw _outOfTime();
    return module.exports.capturePaneAsync(session, { ...options, dismissSurvey: false, timeout: rest });
  }

  return result;
}

module.exports = {
  _startupDialogOn,
  sendKeysAsync,
  paneFree,
  sendUnderWay,
  settleSends,
  readStoredLaunchBlocker,
  STORED_BLOCKER_RETRY_WAIT_MS,
  // #3628 — exported so a test can check its own fixture's real retained
  // size against the exact bound the tail fallback retries with, rather
  // than hardcoding a second copy of this number that could drift from it.
  CAPTURE_TAIL_FALLBACK_LINES,
  readPaneAsync,
  capAtDepth,
  probeSessionAsync,
  sessionCreatedAtAsync,
  canRunAsync,
  probeSessionSocketAsync,
  listPaneStartCommands,
  // #3369 — async capturePane sibling, so engine-error-monitor's scan tick
  // and the engine-health probe loop never block the event loop.
  capturePaneAsync,
  _resolveCapturePaneTargetAsync,
  unquoteStartCommand,
  _async,
  // Test seam: what is remembered of the keys sent to the survey, to start from none and to see it end.
  _surveyKeys,
  toSessionName,
  isValidSessionName,
  listSessions,
  createSessionNameSnapshot,
  hasSession,
  probeSession,
  probeSessionWithTccRecovery,
  readSessionEnv,
  readGlobalIdentityKeys,
  _identityKeysIn,
  sessionCreatedAt,
  createSession,
  _refusesHostSessionUnderTest,
  _newSessionCommand,
  // #2625 — TCC-authorized server bootstrap.
  TCC_SOCKET,
  TCC_PROBE_TIMEOUT_MS,
  TCC_ANCHOR_SESSION,
  ensureTccAnchorAlive,
  probeTccReadable,
  probeTccReadableAsync,
  probeReadableDiagnostic,
  probeTccServerHealth,
  probeTccServerHealthAsync,
  sessionSocketFlags,
  _probeTccSession,
  probeTccSessionAsync,
  // #3212 Phase 1.2 — ephemeral launch-secret scrubbing.
  EPHEMERAL_LAUNCH_SECRET_KEYS,
  scrubSessionLaunchSecrets,
  _envCarriesEphemeralSecret,
  createSessionWithTccBootstrap,
  bootstrapTccAuthorizedServer,
  _tccAuthorizedServerHoldsOnlyAnchor,
  _tccNewSessionCommand,
  _createTccAttachProxy,
  _tccSeams,
  // #3108 secondary bug — staging the merge-role-guard/tmux-guard PATH
  // wrappers' own required modules outside ~/Documents.
  _tccSafeWrapperDir,
  _stageTccSafeWrapperModules,
  buildStatusLeft,
  refreshStatusBars,
  killSession,
  sendKeys,
  _cancelStrayCopyMode,
  sendRawKey,
  isAlternateScreen,
  // #3182 — route alt-screen check + capture at the real TCC_SOCKET session,
  // not the default server's always-alternate-screen attach proxy.
  _isTccAttachProxyPane,
  _resolveCapturePaneTarget,
  // #3111 — Antigravity CLI survey-prompt auto-dismiss, inside capturePane.
  _isAntigravitySurveyPrompt,
  // #3167 — wide default/minimum tmux window geometry.
  DEFAULT_TMUX_COLS,
  DEFAULT_TMUX_ROWS,
  MIN_TMUX_COLS,
  ensureMinWindowWidth,
  capturePane,
  cursorInfo,
  visiblePane,
  _parseVisiblePane,
  solePaneId,
  paneCurrentPath,
  setMouse,
  unsetMouse,
  getMouse,
  getMouseState,
  readNewestBuffer,
  _resolveMouseValue,
  _resolveMouseState,
  isServerRunning,
  _exec,
  _defaultChildEnv,
  _escapeArg,
  _loadPasteBuffer,
  _pasteNamedBuffer,
  // #1507. The draft capture and its pane seams, so its tests can use real
  // captured panes rather than a live engine.
  _readDraft,
  _clearPromptLine,
  _draftSeams,
  // Test seam. The cadence state is process-lifetime by design, so a guard for
  // "the second wedge is loud again" needs a way to start from a known point
  // rather than inferring it from whatever earlier tests happened to log.
  _conditionLog: conditionLog,
  _TMUX_UNREACHABLE: TMUX_UNREACHABLE,
  // Test seams for the stored launch-blocker lookup: its wait, and its
  // condition log, so a guard can assert the classes held without inferring
  // them from log volume.
  _storedBlockerSeams,
  _storedBlockerConditionLog: storedBlockerConditionLog
};
