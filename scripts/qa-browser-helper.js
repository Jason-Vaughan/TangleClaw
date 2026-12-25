#!/usr/bin/env node
'use strict';

/**
 * A lightweight, repo-contained headless-Chrome helper for `TC-Lane-QA` (#3761).
 *
 * Talks to Chrome over the DevTools Protocol (CDP) directly — no Playwright
 * or Puppeteer dependency, and no `node_modules` at all: this repo has no
 * root `package.json` and none is added for this. Node's own built-in
 * `fetch` and global `WebSocket` (already used by `lib/medusa-listener.js`)
 * are the entire transport.
 *
 * Two gaps this closes, both observed live in Gate 4 QA:
 *
 * 1. **Genuine mobile viewport emulation.** `claude-in-chrome`'s own
 *    `resize_window` caps at 500px and never changes `window.innerWidth`
 *    (still reports 1920), so a `<=390px` check (#3788, #3721, #3801) was
 *    never actually exercised under those conditions. This helper opens a
 *    target with CDP's `Emulation.setDeviceMetricsOverride` +
 *    `Emulation.setTouchEmulationEnabled`, which changes what the PAGE
 *    observes (`window.innerWidth`, matchMedia, touch capability), not
 *    merely the outer window frame. A `--mobile` open creates a blank
 *    target, applies emulation, and ONLY THEN navigates — a plain
 *    `/json/new?<url>` navigates immediately, before this tool gets a
 *    chance to set the override, so any load-time JS/CSS or server-side
 *    UA sniffing would see desktop characteristics (Architect Ruling
 *    A6819-W1D Finding B3).
 * 2. **Deterministic tab lifecycle, independent of any one process's
 *    liveness.** Every target this helper opens is recorded in a durable
 *    state file (path below) the moment the open succeeds, keyed by the
 *    Chrome instance's own debugging port and the target's own id —  never
 *    only in an in-memory list. `claude-in-chrome`'s extension disconnecting
 *    mid-operation left 2-3 tabs outside Rule #535 cleanup because nothing
 *    governing them survived the disconnect. `cleanup` here re-reads the
 *    state file fresh on every invocation and closes each tracked target
 *    through Chrome's own HTTP debugging endpoint
 *    (`GET /json/close/<targetId>`) — which needs no live WebSocket, no
 *    live launching process, and no live CLI session: only the Chrome
 *    process itself still listening on the tracked port. A close that
 *    cannot be confirmed (Chrome's response failed, and an independent
 *    `/json/list` check cannot confirm the target is actually gone) is
 *    reported as ambiguous and its record is RETAINED, not dropped
 *    (Finding B1) — dropping an unconfirmed record would let a genuinely
 *    still-open tab silently fall outside Rule #535 the same way the
 *    original extension-disconnect incident did.
 *
 * ## State file
 *
 * `QA_BROWSER_HELPER_STATE` (default: `<os.tmpdir()>/tc-qa-browser-helper-state.json`)
 * — a fixed, well-known path, deliberately NOT a fresh temp file per run:
 * `cleanup` must find what an EARLIER, possibly-dead run opened. Shape:
 * `{ instances: [{ port, pid, startedAt, headless, userDataDir }], targets:
 * [{ port, targetId, label, mobile, createdAt }] }`. A missing file reads as
 * a legitimate empty first-run state; a PRESENT-but-corrupt or wrong-shaped
 * file is quarantined (renamed to `<path>.corrupt-<timestamp>`, never
 * silently read as empty) and every read reports `corrupt: true` so
 * `cleanup`/`shutdown` refuse to report false success (Finding B4). Closing
 * a target removes it; closing an instance's last target does not remove
 * the instance record — `shutdown` (which kills the Chrome process) does.
 *
 * ## CLI
 *
 *     node scripts/qa-browser-helper.js launch [--port <n>] [--headful]
 *     node scripts/qa-browser-helper.js open <url> [--mobile] [--label <text>] [--port <n>]
 *     node scripts/qa-browser-helper.js screenshot <targetId> --out <path>
 *     node scripts/qa-browser-helper.js list
 *     node scripts/qa-browser-helper.js close <targetId> [--port <n>]
 *     node scripts/qa-browser-helper.js cleanup
 *     node scripts/qa-browser-helper.js shutdown [--port <n>]
 *     node scripts/qa-browser-helper.js request-view --reason <text>
 *     node scripts/qa-browser-helper.js collect-view [--url <address>] [--port <n>]
 *     node scripts/qa-browser-helper.js end-view
 *
 * The last three open the pages of an install that asks for a login, view-only
 * and only once the operator approved it (#3836, `scripts/qa-view-access.js`).
 *
 * See `docs/qa-browser-tooling.md` for the full walkthrough.
 *
 * @module scripts/qa-browser-helper
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const viewAccess = require('./qa-view-access');

/** The exact viewport #3761's own comment names: a real 375×812 mobile device, 2x density. */
const MOBILE_VIEWPORT = Object.freeze({
  width: 375, height: 812, deviceScaleFactor: 2, mobile: true, screenWidth: 375, screenHeight: 812
});

/** A mobile Safari-shaped UA string, close enough for responsive breakpoints that sniff it. */
const MOBILE_USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

/**
 * Where the durable lifecycle state lives. A fixed path, not a fresh temp
 * file — `cleanup` must be able to find what an earlier, possibly-dead
 * invocation opened.
 * @returns {string}
 */
function statePath() {
  return process.env.QA_BROWSER_HELPER_STATE || path.join(os.tmpdir(), 'tc-qa-browser-helper-state.json');
}

/**
 * Move a state file found to be corrupt aside rather than overwriting or
 * deleting it, so the operator can inspect what was actually on disk
 * (Architect Ruling A6819-W1D Finding B4) — best-effort: if the rename
 * itself fails, the caller still learns `corrupt: true` from {@link readState}.
 * @param {string} file
 * @param {{renameSync?: typeof fs.renameSync}} [io]
 * @returns {void}
 */
/**
 * The durable corruption marker's path for a given state file — separate
 * from the state file itself, so the corruption FACT survives the state
 * file being renamed away during quarantine, or even an entirely new state
 * file later existing at the same path (Architect Ruling A6819-W1D Finding
 * B4; PRR-B R2 binding revise: quarantining alone is one-shot — the rename
 * makes the NEXT read see plain `ENOENT`, which `readState` otherwise
 * reads as a legitimate empty first run, silently forgetting the loss).
 * @param {string} file
 * @returns {string}
 */
function _corruptMarkerPath(file) {
  return `${file}.corrupt-marker`;
}

/**
 * Move a state file found to be corrupt aside rather than overwriting or
 * deleting it, so the operator can inspect what was actually on disk, AND
 * write a durable marker recording the fact — the marker, not the
 * quarantined file's mere presence, is what every later `readState` call
 * checks, since the quarantined file's own path includes a timestamp and
 * is never looked for again once renamed.
 * @param {string} file
 * @param {string} reason
 * @param {{renameSync?: typeof fs.renameSync, writeFileSync?: typeof fs.writeFileSync}} [io]
 * @returns {void}
 */
function _quarantineCorruptState(file, reason, io = {}) {
  const rename = io.renameSync || fs.renameSync;
  const writeFile = io.writeFileSync || fs.writeFileSync;
  try {
    rename(file, `${file}.corrupt-${Date.now()}`);
  } catch {
    // Best-effort: the marker written below is what actually matters.
  }
  try {
    writeFile(_corruptMarkerPath(file), JSON.stringify({ at: new Date().toISOString(), reason }));
  } catch {
    // If even the marker can't be written, readState() still reports
    // corrupt:true for THIS call from the caller it's returning to, which
    // is the one call that matters most; a later call losing the signal
    // in this specific double-failure case is an accepted, logged gap.
  }
}

/**
 * Remove the durable corruption marker a prior {@link readState} call left
 * behind — the only way corruption stops being reported, since neither a
 * plain re-read nor a fresh `writeState` clears it on its own (Architect
 * Ruling A6819-W1D Finding B4 / PRR-B R2). Callers decide for themselves
 * when it's safe to call this; this module never calls it automatically.
 * @param {{path?: string, unlinkSync?: typeof fs.unlinkSync}} [io]
 * @returns {void}
 */
function clearCorruptMarker(io = {}) {
  const file = io.path || statePath();
  const unlink = io.unlinkSync || fs.unlinkSync;
  try { unlink(_corruptMarkerPath(file)); } catch { /* already clear */ }
}

/**
 * Throw a consistent `QA_BROWSER_HELPER_STATE_CORRUPT` error when `state`
 * (a {@link readState} result) is known-corrupt — the single check every
 * operational function that reads state must apply BEFORE doing anything
 * with what it read, so corrupt:true can never be misread as "nothing is
 * tracked," "already gone," or any other normal-looking outcome (Architect
 * Ruling A6819-W1D-R1 Finding B1: centralize the guard across every
 * reader/mutator, not just the ones a prior round happened to touch).
 * @param {{corrupt: boolean, corruptReason?: string}} state
 * @param {{path?: string}} [io]
 * @returns {void}
 * @throws {Error} `QA_BROWSER_HELPER_STATE_CORRUPT`
 */
function _throwIfCorrupt(state, io = {}) {
  if (!state.corrupt) return;
  const err = new Error(
    `State at ${io.path || statePath()} is known-corrupt (${state.corruptReason}); `
    + 'refusing to report or act on it as though it were empty or normal. '
    + 'Investigate the quarantined copy, then call clearCorruptMarker() explicitly.'
  );
  err.code = 'QA_BROWSER_HELPER_STATE_CORRUPT';
  throw err;
}

/**
 * Read the state file. A genuinely MISSING file with no corruption marker
 * reads as a legitimate empty first-run state (`corrupt: false`). A file
 * that EXISTS but cannot be parsed as `{instances: [], targets: []}` —
 * invalid JSON, the wrong top-level shape, or an unreadable (e.g.
 * permission-denied) file — is quarantined and reported `corrupt: true`;
 * a durable marker (see {@link _quarantineCorruptState}) makes every
 * SUBSEQUENT call keep reporting `corrupt: true` too, even once the
 * quarantined file is gone and the path reads as plain `ENOENT` — a
 * caller (especially `cleanup`) that cannot tell "nothing was ever
 * tracked" apart from "the record of what was tracked was lost" could
 * report false success while real, untracked Chrome processes/targets are
 * still running. Only an explicit {@link clearCorruptMarker} call ends
 * this state.
 * @param {{path?: string, renameSync?: typeof fs.renameSync, existsSync?: typeof fs.existsSync}} [io]
 * @returns {{instances: object[], targets: object[], corrupt: boolean, corruptReason?: string}}
 */
function readState(io = {}) {
  const file = io.path || statePath();
  const exists = io.existsSync || fs.existsSync;
  const markerPath = _corruptMarkerPath(file);
  let markerReason = null;
  if (exists(markerPath)) {
    try {
      markerReason = JSON.parse(fs.readFileSync(markerPath, 'utf8')).reason;
    } catch {
      markerReason = 'a known-corrupt marker exists but could not itself be read';
    }
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (markerReason) return { instances: [], targets: [], corrupt: true, corruptReason: markerReason };
    if (err.code === 'ENOENT') return { instances: [], targets: [], corrupt: false };
    _quarantineCorruptState(file, err.message, io);
    return { instances: [], targets: [], corrupt: true, corruptReason: err.message };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    _quarantineCorruptState(file, `invalid JSON: ${err.message}`, io);
    return { instances: [], targets: [], corrupt: true, corruptReason: `invalid JSON: ${err.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || !Array.isArray(parsed.instances) || !Array.isArray(parsed.targets)) {
    _quarantineCorruptState(file, 'unexpected shape', io);
    return { instances: [], targets: [], corrupt: true, corruptReason: 'unexpected shape' };
  }
  if (markerReason) return { instances: [], targets: [], corrupt: true, corruptReason: markerReason };
  return { instances: parsed.instances, targets: parsed.targets, corrupt: false };
}

/**
 * Write the state file, atomically (write to a sibling temp file, then
 * rename) so a process killed mid-write never leaves a half-written,
 * unparseable state file for the next `cleanup` to silently treat as empty.
 * Writes only the `instances`/`targets` fields — never a stray `corrupt`/
 * `corruptReason` a caller's `state` object may still be carrying from a
 * {@link readState} call, so a self-healing write never re-taints the file.
 * @param {{instances: object[], targets: object[]}} state
 * @param {{path?: string}} [io]
 * @returns {void}
 */
function writeState(state, io = {}) {
  const file = io.path || statePath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ instances: state.instances, targets: state.targets }, null, 2));
  fs.renameSync(tmp, file);
}

/**
 * Serialize every mutation of `lockPath` itself (create, steal, release)
 * behind a short-lived, non-stealable mutex at `<lockPath>.mut`. This is
 * what makes those mutations atomic with respect to EACH OTHER: while one
 * caller holds the mutex, no other caller can be running its own
 * check-then-act sequence against `lockPath`, so the window where a
 * steal's final "is this still the lock I inspected" read could go stale
 * before the matching `unlinkSync` — the exact gap PRR-A, PRR-B and the
 * Architect converged on in R3/R4 — can no longer open at all, for either
 * a steal or a release. `fn` runs with that guarantee held; whatever it
 * reads about `lockPath` is still true when it acts on it, because nothing
 * else could have touched `lockPath` in between.
 *
 * The mutex is deliberately never stolen by staleness, unlike `lockPath`
 * itself — its own critical section is meant to be a handful of
 * synchronous `fs` calls, microseconds long. If one is ever left behind by
 * a crash mid-section, every later acquirer fails closed with an explicit
 * diagnostic naming the exact file to inspect and remove by hand, rather
 * than inventing a second staleness heuristic that would just reopen the
 * same class of race one level up.
 * @param {string} lockPath
 * @param {object} io
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @throws {Error} `QA_BROWSER_HELPER_MUTEX_TIMEOUT`
 * @template T
 */
async function _withLockMutex(lockPath, io, fn) {
  const mutPath = `${lockPath}.mut`;
  const openSync = io.openSync || fs.openSync;
  const closeSync = io.closeSync || fs.closeSync;
  const unlinkSync = io.unlinkSync || fs.unlinkSync;
  const wait = io.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = io.now || (() => Date.now());
  const mutexTimeoutMs = io.mutexTimeoutMs ?? 5000;
  const deadline = now() + mutexTimeoutMs;

  for (;;) {
    try {
      const fd = openSync(mutPath, 'wx');
      closeSync(fd);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (now() >= deadline) {
        const timeoutErr = new Error(
          `Timed out acquiring the lock mutex at ${mutPath} -- a prior holder may have crashed `
          + `while holding it. After confirming no qa-browser-helper process is actually running `
          + `against this state file, remove ${mutPath} by hand and retry.`
        );
        timeoutErr.code = 'QA_BROWSER_HELPER_MUTEX_TIMEOUT';
        throw timeoutErr;
      }
      await wait(20);
    }
  }

  try {
    return await fn();
  } finally {
    try { unlinkSync(mutPath); } catch { /* already gone -- nothing more to do */ }
  }
}

/**
 * Acquire an exclusive, cross-PROCESS lock on the state file before a
 * read-modify-write — this tool's every command is a separate CLI
 * invocation, so a concurrent `open`/`close`/`cleanup` running at the same
 * moment is a realistic scenario, not a hypothetical one, and an unlocked
 * read-modify-write is a last-writer-wins race that can silently drop a
 * target/instance another process just recorded.
 *
 * Uses an exclusive-create lock file (`<statePath>.lock`) as the mutex —
 * `fs.openSync(path, 'wx')` fails with `EEXIST` iff the file already
 * exists, which is what makes this atomic across processes (unlike a
 * check-then-create pair).
 *
 * Each acquisition writes `<ownerPid>:<token>` into the lock file's own
 * contents. Two independent protections, both required (Architect Ruling
 * A6819-W1D-R1 Finding B2; PRR-A/PRR-B/Arc R3 converged Finding B1 —
 * "dead-owner-only, never merely on age"; Dual-PRR + Architect R4 FINAL
 * converged Finding B1 — "a genuinely atomic primitive, not another
 * read/stat then unlink sequence"):
 *
 * 1. **Takeover is dead-owner-only, never age-only.** A lock older than
 *    `staleMs` is a CANDIDATE for takeover, not an automatic one: its
 *    recorded owner PID must be POSITIVELY confirmed dead (`isAlive()`
 *    returning `false`, meaning `ESRCH` — no such process) before anything
 *    is removed. A holder that is merely slow (alive, or alive-but-
 *    unprovable, e.g. `EPERM`) is never stolen from on age alone — age by
 *    itself proved nothing about whether the holder is actually gone.
 *    Malformed lock contents (not `pid:token`) are equally never a basis
 *    for stealing; fail closed on uncertainty, every time.
 * 2. **Every mutation of `lockPath` is serialized by {@link _withLockMutex}.**
 *    The create-if-absent attempt, the steal-after-staleness-check, and
 *    `release()` all run inside the same mutex gate, so at any moment at
 *    most one of them can be acting on `lockPath`. That makes the earlier
 *    "re-read immediately before unlinking" guard unnecessary rather than
 *    insufficient: while the mutex is held, nothing else CAN have touched
 *    `lockPath` since the read that informed the decision, so there is no
 *    gap left for a replacement to land in.
 *
 * `release()` mirrors this: inside the same mutex, it only unlinks after
 * confirming the file still holds the exact `pid:token` this call wrote,
 * so a holder that ran past `staleMs` itself and had its lock legitimately
 * stolen can never erase the new holder's lock on its own (late) release.
 * @param {{path?: string, openSync?: typeof fs.openSync, closeSync?: typeof fs.closeSync, unlinkSync?: typeof fs.unlinkSync, statSync?: typeof fs.statSync, readFileSync?: typeof fs.readFileSync, writeSync?: typeof fs.writeSync, wait?: (ms: number) => Promise<void>, now?: () => number, isAlive?: (pid: number) => boolean, ownerPid?: number, timeoutMs?: number, staleMs?: number, mutexTimeoutMs?: number, token?: string}} [io]
 * @returns {Promise<() => Promise<void>>} A release function — always await it, in a `finally`
 * @throws {Error} `QA_BROWSER_HELPER_LOCK_TIMEOUT`
 */
async function _acquireStateLock(io = {}) {
  const lockPath = `${io.path || statePath()}.lock`;
  const openSync = io.openSync || fs.openSync;
  const closeSync = io.closeSync || fs.closeSync;
  const unlinkSync = io.unlinkSync || fs.unlinkSync;
  const statSync = io.statSync || fs.statSync;
  const readFile = io.readFileSync || fs.readFileSync;
  const writeSync = io.writeSync || fs.writeSync;
  const wait = io.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = io.now || (() => Date.now());
  const isAlive = io.isAlive || _isAlive;
  const ownerPid = io.ownerPid ?? process.pid;
  const timeoutMs = io.timeoutMs ?? 5000;
  const staleMs = io.staleMs ?? 10000;
  const token = io.token || `${ownerPid}-${now()}-${Math.random().toString(36).slice(2)}`;
  const content = `${ownerPid}:${token}`;
  const deadline = now() + timeoutMs;

  /** Parse `<pid>:<token>`, or `null` for anything that isn't exactly that shape. */
  const parseLock = (raw) => {
    const sep = raw.indexOf(':');
    if (sep <= 0) return null;
    const pid = Number(raw.slice(0, sep));
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid };
  };

  for (;;) {
    const outcome = await _withLockMutex(lockPath, io, async () => {
      try {
        const fd = openSync(lockPath, 'wx');
        try {
          writeSync(fd, content);
        } finally {
          closeSync(fd);
        }
        return 'acquired';
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;

        let st;
        try {
          st = statSync(lockPath);
        } catch {
          return 'vanished'; // Vanished (released) between the failed open and here -- retry fresh.
        }

        if (now() - st.mtimeMs > staleMs) {
          let raw;
          try {
            raw = readFile(lockPath, 'utf8');
          } catch {
            return 'vanished'; // Vanished again -- retry fresh.
          }
          const parsed = parseLock(raw);
          // No concurrent mutator can be racing this check: every mutation
          // of `lockPath` holds this same mutex, so what was just read is
          // still exactly what is on disk right now -- no re-read-before-
          // unlink guard is needed to make this safe.
          if (parsed && !isAlive(parsed.pid)) {
            try {
              unlinkSync(lockPath);
            } catch {
              return 'contended'; // Unexpected -- back off and retry fresh rather than assume we won.
            }
            const fd2 = openSync(lockPath, 'wx');
            try {
              writeSync(fd2, content);
            } finally {
              closeSync(fd2);
            }
            return 'acquired';
          }
          // else: malformed ownership, or the owner's absence could not be
          // positively confirmed (alive, or alive-but-unprovable) -- age
          // alone is never sufficient; fail closed.
        }
        return 'contended';
      }
    });

    if (outcome === 'acquired') {
      return () => _withLockMutex(lockPath, io, async () => {
        try {
          if (readFile(lockPath, 'utf8') === content) unlinkSync(lockPath);
          // else: this lock was stolen out from under us while we held it
          // (we ran past `staleMs` ourselves); whoever holds it now owns
          // it, and we must not touch their lock.
        } catch {
          // Already gone (released, or stolen then released by someone
          // else) -- nothing more to do.
        }
      });
    }

    if (now() >= deadline) {
      const timeoutErr = new Error(`Timed out acquiring the state lock at ${lockPath}`);
      timeoutErr.code = 'QA_BROWSER_HELPER_LOCK_TIMEOUT';
      throw timeoutErr;
    }
    await wait(50);
  }
}

/**
 * Resolve the Chrome/Chromium binary to launch. Checked in order: an
 * explicit override, the macOS app bundle, then the usual Linux binary
 * names on `PATH`. Throws a named error (never a bare ENOENT from `spawn`)
 * when nothing is found, so a CI container with no browser installed fails
 * with a clear, actionable message instead of an opaque spawn error.
 * @param {{platform?: string, existsSync?: Function, which?: (name: string) => (string|null)}} [io]
 * @returns {string}
 * @throws {Error} `QA_BROWSER_HELPER_NO_CHROME` when nothing is found
 */
function resolveChromeBinary(io = {}) {
  const envOverride = process.env.QA_BROWSER_HELPER_CHROME_BIN;
  if (envOverride) return envOverride;
  const exists = io.existsSync || fs.existsSync;
  const platform = io.platform || os.platform();
  if (platform === 'darwin') {
    const macPath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (exists(macPath)) return macPath;
  }
  const which = io.which || _which;
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium-browser', 'chromium']) {
    const found = which(name);
    if (found) return found;
  }
  const err = new Error(
    'No Chrome/Chromium binary found. Set QA_BROWSER_HELPER_CHROME_BIN to an exact executable path.'
  );
  err.code = 'QA_BROWSER_HELPER_NO_CHROME';
  throw err;
}

/**
 * A minimal, dependency-free `which`: search `PATH` for an executable file
 * named `name`. Returns `null` rather than throwing when not found — this
 * is a probe, and {@link resolveChromeBinary} decides what "not found"
 * across every candidate means.
 * @param {string} name
 * @returns {string|null}
 */
function _which(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here — try the next PATH entry.
    }
  }
  return null;
}

/**
 * Whether `pid` currently names a live process — `kill(pid, 0)` signals
 * nothing, it only probes. Shared by every function here that needs to
 * reason about a tracked process's liveness, so they agree on one notion
 * of "alive."
 *
 * Only `ESRCH` ("no such process") is treated as confirmed-dead. Any OTHER
 * failure — most notably `EPERM`, meaning the process exists but this one
 * lacks permission to signal it — means the process is still ALIVE, just
 * unprovable BY THIS CHECK; collapsing both to "not alive" (the original
 * behavior) could let a caller that gates a destructive action on "confirmed
 * dead" wrongly delete a still-live process's files or erase its tracking
 * record (Architect Ruling A6819-W1D-R1 Finding B3). Every caller here
 * already treats "alive" as the safe default when uncertain, so returning
 * `true` for EPERM is the conservative answer, not merely the literal one.
 * @param {number} pid
 * @returns {boolean}
 */
function _isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

/**
 * Read a live process's command line, portably, for identity confirmation
 * before signaling a PID this tool only knows from a possibly-stale state
 * file — a PID is reused by the OS once its original holder has been
 * reaped, so "this PID is alive" is not evidence it is still OUR Chrome
 * (Architect Ruling A6819-W1D Finding B2). Returns `null` when the command
 * line cannot be determined (process gone, permission denied, the lookup
 * mechanism itself failed) — callers must treat `null` as "unprovable," not
 * as "confirmed not ours."
 * @param {number} pid
 * @param {{platform?: string, readFile?: typeof fs.readFileSync, execFileSync?: typeof execFileSync}} [io]
 * @returns {string|null}
 */
function _readCmdline(pid, io = {}) {
  try {
    const platform = io.platform || os.platform();
    if (platform === 'linux') {
      const readFile = io.readFile || fs.readFileSync;
      return readFile(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ');
    }
    const execFile = io.execFileSync || execFileSync;
    return execFile('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  } catch {
    return null;
  }
}

/**
 * Every process this user owns, from one read of the process table: what
 * `shutdown` needs to prove which group a browser leads and to find what
 * outlived it (#3878). Another user's processes are left out here, so none
 * can ever become a candidate. `null` means the table could not be read:
 * callers must take that as "cannot say what is still running", never as
 * "nothing is".
 * @param {{platform?: string, uid?: number, readFile?: typeof fs.readFileSync, readdirSync?: typeof fs.readdirSync, execFileSync?: typeof execFileSync}} [io]
 * @returns {Array<{pid: number, ppid: number, pgid: number, cmdline: string}>|null}
 */
function _listProcesses(io = {}) {
  try {
    const uid = io.uid ?? process.getuid();
    const rows = (io.platform || os.platform()) === 'linux' ? _procRows(io) : _psRows(io);
    const own = rows.filter((r) => r.uid === uid).map(({ pid, ppid, pgid, cmdline }) => ({ pid, ppid, pgid, cmdline }));
    return own.length > 0 ? own : null; // this process is always there, so an empty table is a failed read
  } catch {
    return null;
  }
}

/**
 * The process table from `ps`. `-ww` keeps long command lines whole: a
 * truncated one could lose the profile folder that identifies a process.
 * @param {{execFileSync?: typeof execFileSync}} io
 * @returns {Array<{pid: number, ppid: number, pgid: number, uid: number, cmdline: string}>}
 */
function _psRows(io) {
  const execFile = io.execFileSync || execFileSync;
  const text = execFile('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,uid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return text.split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map(([, pid, ppid, pgid, uid, cmdline]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), cmdline }));
}

/**
 * The process table from `/proc`, so Linux needs no `ps` installed (the same
 * choice {@link _readCmdline} makes). The owner comes from `status`, not
 * from who owns the `/proc/<pid>` folder, which reads as root for a
 * sandboxed Chrome process.
 * @param {{readFile?: typeof fs.readFileSync, readdirSync?: typeof fs.readdirSync}} io
 * @returns {Array<{pid: number, ppid: number, pgid: number, uid: number, cmdline: string}>}
 */
function _procRows(io) {
  const read = (pid, name) => (io.readFile || fs.readFileSync)(`/proc/${pid}/${name}`, 'utf8');
  const rows = [];
  for (const pid of (io.readdirSync || fs.readdirSync)('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = read(pid, 'stat'); // `pid (name) state ppid pgrp ...`, and the name may itself hold ") "
      const [, ppid, pgid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const uid = /^Uid:\s+(\d+)/m.exec(read(pid, 'status'))[1];
      rows.push({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), cmdline: read(pid, 'cmdline').split('\0').join(' ') });
    } catch {
      // Exited between the listing and this read.
    }
  }
  return rows;
}

/**
 * The spellings a profile folder can have in a command line. Chrome resolves
 * the folder it hands its crash handler, so on macOS a profile recorded as
 * `/var/folders/...` appears there as `/private/var/folders/...`. Only the
 * parent is resolved, so this still works once the folder itself is gone.
 * @param {string|undefined} userDataDir
 * @param {{realpathSync?: typeof fs.realpathSync}} [io]
 * @returns {string[]} Empty when nothing was recorded, so nothing can match
 */
function _profileSpellings(userDataDir, io = {}) {
  if (!userDataDir) return [];
  try {
    const parent = (io.realpathSync || fs.realpathSync)(path.dirname(userDataDir));
    return [...new Set([userDataDir, path.join(parent, path.basename(userDataDir))])];
  } catch {
    return [userDataDir];
  }
}

/**
 * Whether a command line belongs to the browser started on this profile:
 * the exact folder, whole, as the value of a `--switch=`. That is how
 * Chrome's own processes (`--user-data-dir=<dir>`) and its crash handler
 * (`--database=<dir>/Crashpad`) name it. Never a match on a program's name
 * or on part of a path (Architect Ruling A5).
 *
 * A mere mention is not enough. An agent runs this tool from
 * `zsh -c '<its whole script>'`, so matching any mention of the folder would
 * end the very shell that asked for the shutdown.
 * @param {string} cmdline
 * @param {string[]} spellings - From {@link _profileSpellings}
 * @returns {boolean}
 */
function _namesProfile(cmdline, spellings) {
  return spellings.some((dir) => {
    for (let at = cmdline.indexOf(dir); at !== -1; at = cmdline.indexOf(dir, at + 1)) {
      const next = cmdline[at + dir.length];
      if (/(?:^|\s)--[\w-]+=$/.test(cmdline.slice(0, at)) && (next === undefined || /[\s/]/.test(next))) return true;
    }
    return false;
  });
}

/**
 * The pids in the process group `pid` leads, itself included, or none when
 * it cannot be shown to lead one: signalling a group is only safe once the
 * group is known to be that browser's own. Pids 0 and 1 never qualify, since
 * `kill(-1)` reaches every process this user owns and `kill(-0)` the
 * caller's own group.
 * @param {number} pid
 * @param {Array<{pid: number, pgid: number}>|null} rows
 * @returns {number[]}
 */
function _groupLedBy(pid, rows) {
  const leader = pid > 1 && (rows || []).find((r) => r.pid === pid);
  return leader && leader.pgid === pid ? rows.filter((r) => r.pgid === pid).map((r) => r.pid) : [];
}

/**
 * This process and everything it runs under, which a sweep must never end.
 * @param {Array<{pid: number, ppid: number}>} rows
 * @returns {Set<number>}
 */
function _ownLineage(rows) {
  const parentOf = new Map(rows.map((r) => [r.pid, r.ppid]));
  const lineage = new Set();
  for (let pid = process.pid; pid > 1 && !lineage.has(pid); pid = parentOf.get(pid)) lineage.add(pid);
  return lineage;
}

/**
 * Append a durable recovery note for a process/resource compensation could
 * not fully resolve (identity unprovable, or still alive after a forced
 * kill) — a SEPARATE, simple append-only log, not the main state file,
 * since the whole reason compensation is running is often that the normal
 * state-file write already failed (Architect Ruling A6819-W1D-R1 Finding
 * B3: "retain a durable recovery record" rather than silently dropping the
 * information once a compensation attempt itself can't fully conclude).
 * Best-effort: if even this append fails, there is no further fallback.
 * @param {object} entry
 * @param {{path?: string, appendFileSync?: typeof fs.appendFileSync}} [io]
 * @returns {void}
 */
function _recordOrphan(entry, io = {}) {
  const file = `${io.path || statePath()}.orphans.log`;
  const append = io.appendFileSync || fs.appendFileSync;
  try {
    append(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  } catch {
    // No further fallback.
  }
}

/**
 * Poll `http://127.0.0.1:<port>/json/version` until Chrome's debugging
 * endpoint answers, or give up after `timeoutMs`. A freshly spawned Chrome
 * process needs a moment before its debugging HTTP server is actually
 * listening; polling the real endpoint (not just waiting a fixed delay) is
 * what makes `launch` neither flaky-fast nor needlessly slow.
 * @param {number} port
 * @param {{timeoutMs?: number, fetchImpl?: typeof fetch}} [options]
 * @returns {Promise<object>} The `/json/version` payload
 * @throws {Error} `QA_BROWSER_HELPER_LAUNCH_TIMEOUT` if it never answers
 */
async function waitForDebuggerReady(port, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  const fetchImpl = options.fetchImpl || fetch;
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return res.json();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const err = new Error(
    `Chrome's debugging endpoint on port ${port} never answered within ${timeoutMs}ms`
    + (lastErr ? ` (last error: ${lastErr.message})` : '')
  );
  err.code = 'QA_BROWSER_HELPER_LAUNCH_TIMEOUT';
  throw err;
}

/**
 * Poll for Chrome's own `DevToolsActivePort` file inside `userDataDir` —
 * documented, stable Chrome behavior (written shortly after startup,
 * first line the bound port, second line a path) — rather than scraping
 * stderr for a "DevTools listening on..." line, whose exact wording and
 * timing is not a contract this tool should depend on (confirmed live:
 * a real headless launch did not reliably print it before this tool's
 * own first read).
 * @param {string} userDataDir
 * @param {{timeoutMs?: number, readFile?: typeof fs.readFileSync}} [options]
 * @returns {Promise<number>}
 * @throws {Error} `QA_BROWSER_HELPER_NO_PORT` if the file never appears
 */
async function waitForActivePortFile(userDataDir, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  const readFile = options.readFile || fs.readFileSync;
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = now() + timeoutMs;
  let first = true;
  while (first || now() < deadline) {
    first = false;
    try {
      const firstLine = readFile(file, 'utf8').split('\n')[0].trim();
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Not written yet — try again shortly.
    }
    if (now() >= deadline) break;
    await sleep(100);
  }
  const err = new Error(`Chrome never wrote ${file} within ${timeoutMs}ms`);
  err.code = 'QA_BROWSER_HELPER_NO_PORT';
  throw err;
}

/**
 * Launch a fresh, isolated headless Chrome instance and record it in the
 * state file. Each launch gets its own `--user-data-dir` (never the
 * operator's real profile — this tool never touches a live browsing
 * session) and, by default, `--remote-debugging-port=0` so the OS picks a
 * free port; the real bound port is read from Chrome's own
 * `DevToolsActivePort` file, never assumed or scraped from log text.
 * `stdio` is fully `'ignore'`: this process is meant to keep running long
 * after this CLI invocation exits, and holding open a pipe to a detached
 * child's stdout/stderr would hold this process's own event loop open
 * indefinitely waiting for a stream Chrome never closes (confirmed live).
 *
 * If anything fails AFTER the process is spawned but BEFORE its record is
 * durably persisted — the readiness wait, the state lock, the write itself
 * — the spawned process and its profile directory are compensated (killed
 * and removed) rather than left behind as an untracked, unreachable leak
 * no `cleanup`/`shutdown` can ever find, since nothing ever recorded it.
 * This includes `spawnImpl` reporting a bad binary (missing,
 * non-executable) ASYNCHRONOUSLY via Chrome's own `'error'` event, not a
 * thrown exception — the readiness wait races against that event rather
 * than only against its own timeout, and a permanent listener on `child`
 * is what stops an unhandled `'error'` event from crashing this entire CLI
 * process outright (PRR-A R1 revise Finding B3, verified live).
 * @param {{port?: number, headless?: boolean}} [opts]
 * @param {{spawnImpl?: typeof spawn, resolveBinary?: Function, waitReady?: Function, mkdtempSync?: typeof fs.mkdtempSync, isAlive?: (pid: number) => boolean, readCmdline?: (pid: number) => (string|null), io?: object}} [io] - Test seams
 * @returns {Promise<{port: number, pid: number}>}
 */
async function launchChrome(opts = {}, io = {}) {
  const spawnImpl = io.spawnImpl || spawn;
  const resolveBinary = io.resolveBinary || resolveChromeBinary;
  const waitReady = io.waitReady || waitForDebuggerReady;
  const waitPortFile = io.waitPortFile || waitForActivePortFile;
  const killImpl = io.killImpl || ((pid, signal) => process.kill(pid, signal));
  const rm = io.rmSync || fs.rmSync;
  const bin = resolveBinary();
  const mkdtemp = io.mkdtempSync || fs.mkdtempSync;
  const userDataDir = mkdtemp(path.join(os.tmpdir(), 'tc-qa-browser-profile-'));
  const requestedPort = opts.port || 0;
  const args = [
    `--remote-debugging-port=${requestedPort}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check',
    // About 20s after launch Chrome starts Google's own updater, which runs in
    // its own process group, outlives the browser, and keeps the browser's
    // crash handler alive with it (#3878). A throwaway browser has no
    // business waking the operator's updater.
    '--disable-updater-scheduler',
    opts.headless === false ? null : '--headless=new'
  ].filter(Boolean);
  // Chrome starts a crash handler in a process group of its own, and by
  // default points it at the operator's REAL Chrome crash folder whatever
  // `--user-data-dir` says. Nothing on that handler's command line then says
  // which browser it came from, so `shutdown` could not tell a leaked one
  // from the operator's own (#3878, seen live on Chrome 159). This variable
  // moves the crash folder into the throwaway profile, which both names the
  // profile on the handler's command line and keeps QA crash reports out of
  // the operator's Chrome data.
  const env = { ...process.env, BREAKPAD_DUMP_LOCATION: path.join(userDataDir, 'Crashpad') };
  // Node's own `child_process.spawn` reports a bad binary (missing,
  // non-executable) ASYNCHRONOUSLY via an 'error' event on the returned
  // ChildProcess, not by throwing -- an EventEmitter with no 'error'
  // listener at all turns that into an UNCAUGHT exception that crashes
  // this entire CLI process, never reaching `compensate()` (PRR-A R1
  // revise Finding B3, verified live: a resolved-but-actually-missing
  // binary killed the whole process with `Unhandled 'error' event`). A
  // permanent listener here is what prevents that crash outright; the
  // one-shot promise below is what lets the LAUNCH sequence itself treat
  // a spawn error as the failure it is, racing it against the normal
  // readiness wait so compensation still runs.
  let child;
  try {
    child = spawnImpl(bin, args, { stdio: 'ignore', detached: true, env });
  } catch (err) {
    try { rm(userDataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    throw err;
  }
  child.unref();
  let notifySpawnError;
  const spawnErrorPromise = new Promise((resolve) => { notifySpawnError = resolve; });
  let spawnErrorAlreadyNotified = false;
  child.on('error', (err) => {
    if (!spawnErrorAlreadyNotified) {
      spawnErrorAlreadyNotified = true;
      notifySpawnError(err);
    }
    // Any FURTHER error after the first is swallowed here -- this
    // listener's mere presence is what matters for preventing the crash;
    // the launch sequence below only ever acts on the first one.
  });
  const isAlive = io.isAlive || _isAlive;
  const readCmdline = io.readCmdline || ((p) => _readCmdline(p, io));
  const wait = io.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = io.now || (() => Date.now());
  // Identity-bound, fail-closed compensation (Architect Ruling
  // A6819-W1D-R1 Finding B3): confirms death before deleting the profile
  // dir, never signals a PID whose identity can't be confirmed against
  // `userDataDir`, and retains a durable recovery record (see
  // `_recordOrphan`) rather than silently discarding the information when
  // death or identity can't be confirmed.
  const compensate = async () => {
    // A genuine spawn failure (a missing/non-executable binary) never gets
    // a real PID at all -- `child.pid` is `undefined`, not a dead-but-once-
    // real process. Nothing was ever running; clean up directly rather
    // than asking `isAlive`/`readCmdline` to reason about a non-PID (which
    // they can, via their own generic catches, but only by way of a
    // spurious `ps -p undefined` invocation along the way).
    if (!Number.isInteger(child.pid) || !isAlive(child.pid)) {
      try { rm(userDataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      return;
    }
    const cmdline = readCmdline(child.pid);
    if (cmdline === null || !cmdline.includes(userDataDir)) {
      _recordOrphan({
        pid: child.pid, userDataDir,
        reason: cmdline === null ? 'identity-unprovable' : 'pid-reused-before-compensation'
      }, io);
      return;
    }
    try { killImpl(child.pid, 'SIGKILL'); } catch { /* raced to exit on its own */ }
    const deadline = now() + 2000;
    while (isAlive(child.pid) && now() < deadline) await wait(100);
    if (isAlive(child.pid)) {
      _recordOrphan({ pid: child.pid, userDataDir, reason: 'still-alive-after-sigkill' }, io);
      return;
    }
    try { rm(userDataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  const orSpawnError = (p) => Promise.race([p, spawnErrorPromise.then((err) => { throw err; })]);
  let port;
  try {
    port = requestedPort || await orSpawnError(waitPortFile(userDataDir));
    await orSpawnError(waitReady(port));
  } catch (err) {
    await compensate();
    throw err;
  }
  let release;
  try {
    release = await _acquireStateLock(io);
  } catch (err) {
    await compensate();
    throw err;
  }
  try {
    const state = readState(io);
    _throwIfCorrupt(state, io);
    state.instances.push({ port, pid: child.pid, startedAt: new Date().toISOString(), headless: opts.headless !== false, userDataDir });
    writeState(state, io);
  } catch (err) {
    await compensate();
    throw err;
  } finally {
    await release();
  }
  return { port, pid: child.pid };
}

/**
 * Wait for one CDP event on `conn` (e.g. `Page.loadEventFired`), bounded by
 * `timeoutMs` — registers the waiter BEFORE the caller sends the command
 * that triggers the event, so a fast event firing between two `await`s can
 * never be missed.
 * @param {{waitForEvent: (method: string, timeoutMs?: number) => Promise<object>}} conn
 * @param {string} method
 * @param {number} [timeoutMs]
 * @returns {Promise<object>}
 */
function _waitForEvent(conn, method, timeoutMs = 10000) {
  return conn.waitForEvent(method, timeoutMs);
}

/**
 * Run the exact bounded probe #3761's mobile emulation is meant to satisfy:
 * read `window.innerWidth/innerHeight/devicePixelRatio`, touch capability,
 * and the `(max-width: 390px)` media query back from the live page, and
 * throw if any disagree with {@link MOBILE_VIEWPORT} — so a load-order
 * regression (emulation applied but not actually in effect on the loaded
 * page) fails loudly instead of silently shipping a desktop-shaped
 * "mobile" check (Architect Ruling A6819-W1D Finding B3).
 *
 * A refusal in plain text has no viewport of its own, so it fails this check
 * too. Then what the server answered is the news, not the emulation (#4197).
 * @param {{send: (method: string, params?: object) => Promise<object>}} conn
 * @param {{probeTimeoutMs?: number, setTimeoutImpl?: typeof setTimeout, clearTimeoutImpl?: typeof clearTimeout}} [options]
 * @returns {Promise<void>}
 * @throws {Error} `QA_BROWSER_HELPER_EMULATION_MISMATCH` / `QA_BROWSER_HELPER_PAGE_REFUSED` / `QA_BROWSER_HELPER_PROBE_TIMEOUT`
 */
async function _assertMobileViewport(conn, options = {}) {
  const timeoutMs = options.probeTimeoutMs ?? 5000;
  const setTimeoutImpl = options.setTimeoutImpl || setTimeout;
  const clearTimeoutImpl = options.clearTimeoutImpl || clearTimeout;
  const expression = 'JSON.stringify({w: window.innerWidth, h: window.innerHeight, '
    + 'dpr: window.devicePixelRatio, touch: ("ontouchstart" in window), '
    + 'mq: window.matchMedia("(max-width: 390px)").matches, '
    + 'status: (performance.getEntriesByType("navigation")[0] || {}).responseStatus, '
    + 'text: document.body ? document.body.innerText.slice(0, 300) : ""})';
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeoutImpl(() => {
      const err = new Error(`Mobile-viewport probe did not answer within ${timeoutMs}ms`);
      err.code = 'QA_BROWSER_HELPER_PROBE_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });
  let evalResult;
  try {
    evalResult = await Promise.race([conn.send('Runtime.evaluate', { expression, returnByValue: false }), timeoutPromise]);
  } finally {
    clearTimeoutImpl(timer);
  }
  const { status, text, ...actual } = JSON.parse(evalResult.result.value);
  const expected = {
    w: MOBILE_VIEWPORT.width, h: MOBILE_VIEWPORT.height, dpr: MOBILE_VIEWPORT.deviceScaleFactor,
    touch: true, mq: true
  };
  const mismatches = Object.keys(expected).filter((k) => actual[k] !== expected[k]);
  if (mismatches.length > 0 && status >= 400) {
    const err = new Error(`The page was not shown. The server answered HTTP ${status}: ${JSON.stringify(text)}`);
    err.code = 'QA_BROWSER_HELPER_PAGE_REFUSED';
    throw err;
  }
  if (mismatches.length > 0) {
    const err = new Error(
      `Mobile emulation did not take effect on the loaded page: expected ${JSON.stringify(expected)}, `
      + `got ${JSON.stringify(actual)} (mismatched: ${mismatches.join(', ')})`
    );
    err.code = 'QA_BROWSER_HELPER_EMULATION_MISMATCH';
    throw err;
  }
}

/**
 * Open a new target (tab) at `url` on an already-launched Chrome instance,
 * optionally applying the genuine mobile-device emulation #3761 asks for,
 * and record it in the state file BEFORE returning — so even a caller that
 * crashes on its very next line has already left this target cleanable.
 *
 * For `mobile: true`, the target is created BLANK (`about:blank`) first,
 * emulation is applied, and only then does `Page.navigate` send it to the
 * real `url` — a plain `/json/new?<url>` navigates immediately, before any
 * override can be set, so load-time JS/CSS and any server-side UA sniffing
 * would see desktop characteristics even though a LATER read (after the
 * override) correctly reports mobile values (Architect Ruling A6819-W1D
 * Finding B3). A bounded probe confirms the loaded page actually observes
 * the mobile viewport before this returns.
 * @param {number} port - The Chrome instance's debugging port
 * @param {string} url
 * @param {{mobile?: boolean, label?: string}} [opts]
 * @param {{fetchImpl?: typeof fetch, wsFactory?: (url: string) => WebSocket, io?: object}} [io] - Test seams
 * @returns {Promise<{targetId: string, webSocketDebuggerUrl: string}>}
 */
async function openTarget(port, url, opts = {}, io = {}) {
  const fetchImpl = io.fetchImpl || fetch;
  const mobile = Boolean(opts.mobile);
  const createUrl = mobile
    ? `http://127.0.0.1:${port}/json/new?about:blank`
    : `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`;
  const res = await fetchImpl(createUrl, { method: 'PUT' });
  if (!res.ok) {
    const err = new Error(`Chrome refused to open a new target (HTTP ${res.status})`);
    err.code = 'QA_BROWSER_HELPER_OPEN_FAILED';
    throw err;
  }
  const target = await res.json();
  // Compensate (close the just-created target) if anything between here
  // and a durable record existing fails — otherwise a lock timeout or a
  // state-write error leaves a target genuinely open in Chrome with no
  // record anywhere, outside what `cleanup`/`list` can ever find again.
  // Uses the same confirmed-close rigor `closeTarget` itself applies
  // (PRR-B R2 binding revise Finding B2: the original version here
  // neither checked the close response's status nor confirmed absence) —
  // an UNCONFIRMED compensation augments the original error with an
  // explicit, actionable warning rather than silently swallowing it.
  const compensate = async () => {
    const result = await _attemptCloseConfirmed(port, target.id, { fetchImpl });
    return result !== null;
  };
  const augmentIfUnconfirmed = (err, confirmed) => {
    if (!confirmed) {
      err.message += ` (additionally: could not confirm target ${target.id} on port ${port} was `
        + `actually closed after this failure — it may still be open and untracked; close it `
        + `manually, e.g. 'node scripts/qa-browser-helper.js close ${target.id} --port ${port}')`;
    }
    return err;
  };
  let release;
  try {
    release = await _acquireStateLock(io);
  } catch (err) {
    throw augmentIfUnconfirmed(err, await compensate());
  }
  try {
    const state = readState(io);
    _throwIfCorrupt(state, io);
    state.targets.push({
      port, targetId: target.id, label: opts.label || null, mobile, createdAt: new Date().toISOString()
    });
    writeState(state, io);
  } catch (err) {
    throw augmentIfUnconfirmed(err, await compensate());
  } finally {
    await release();
  }

  if (mobile) {
    const conn = await connectTarget(target.webSocketDebuggerUrl, io);
    try {
      await applyMobileEmulation(conn, io);
      await conn.send('Page.enable');
      const loaded = _waitForEvent(conn, 'Page.loadEventFired', io.loadTimeoutMs || 15000);
      await conn.send('Page.navigate', { url });
      await loaded;
      await _assertMobileViewport(conn, {
        probeTimeoutMs: io.probeTimeoutMs,
        setTimeoutImpl: io.setTimeoutImpl,
        clearTimeoutImpl: io.clearTimeoutImpl
      });
    } finally {
      conn.close();
    }
  }
  return { targetId: target.id, webSocketDebuggerUrl: target.webSocketDebuggerUrl };
}

/**
 * Open a connection to a tracked target, re-applying mobile emulation on
 * THIS connection first when the target was opened with `mobile: true` —
 * verified live that the override does not survive a prior connection's
 * disconnect, so every action that needs the emulated viewport (a
 * screenshot, a `Runtime.evaluate`) must set it fresh on its own connection
 * rather than trust an earlier `openTarget` call to have left it active.
 * @param {string} targetId
 * @param {{io?: object}} [io]
 * @returns {Promise<{conn: {send: Function, close: Function}, tracked: object}>}
 * @throws {Error} `QA_BROWSER_HELPER_STATE_CORRUPT` / `QA_BROWSER_HELPER_UNKNOWN_TARGET` / `QA_BROWSER_HELPER_TARGET_GONE`
 */
async function connectForAction(targetId, io = {}) {
  const state = readState(io);
  _throwIfCorrupt(state, io);
  const tracked = state.targets.find((t) => t.targetId === targetId);
  if (!tracked) {
    const err = new Error(`Target ${targetId} is not tracked`);
    err.code = 'QA_BROWSER_HELPER_UNKNOWN_TARGET';
    throw err;
  }
  const fetchImpl = io.fetchImpl || fetch;
  const res = await fetchImpl(`http://127.0.0.1:${tracked.port}/json/list`);
  const targets = await res.json();
  const live = targets.find((t) => t.id === targetId);
  if (!live) {
    const err = new Error(`Target ${targetId} is tracked but no longer live on port ${tracked.port}`);
    err.code = 'QA_BROWSER_HELPER_TARGET_GONE';
    throw err;
  }
  const conn = await connectTarget(live.webSocketDebuggerUrl, io);
  if (tracked.mobile) await applyMobileEmulation(conn, io);
  return { conn, tracked };
}

/**
 * Open a CDP connection to one target's own WebSocket debugger URL, with a
 * `send(method, params)` that correlates CDP's `id` field itself — CDP is a
 * single shared connection carrying many concurrent request/response pairs
 * keyed by that id, not a one-request-per-socket protocol — and a
 * `waitForEvent(method, timeoutMs)` for CDP's `id`-less push EVENTS (like
 * `Page.loadEventFired`), which `send`'s id-keyed correlation cannot see.
 *
 * A disconnect — a `close`, or an `error` arriving AFTER the connection has
 * already resolved once on `open` — rejects every still-pending `send()`
 * and `waitForEvent()` call with `QA_BROWSER_HELPER_CONNECTION_CLOSED`,
 * and any `send()`/`waitForEvent()` call made AFTER that point rejects the
 * same way immediately. The original design only called the outer
 * connection promise's own `reject` on `error` — a no-op once that promise
 * had already settled on `open` — leaving any command sent after that
 * point to hang forever if the socket then disconnected mid-flight.
 * @param {string} webSocketDebuggerUrl
 * @param {{wsFactory?: (url: string) => WebSocket, setTimeoutImpl?: typeof setTimeout, clearTimeoutImpl?: typeof clearTimeout}} [io] - Test seams
 * @returns {Promise<{send: (method: string, params?: object) => Promise<object>, waitForEvent: (method: string, timeoutMs?: number) => Promise<object>, close: () => void}>}
 */
function connectTarget(webSocketDebuggerUrl, io = {}) {
  const wsFactory = io.wsFactory || ((url) => new WebSocket(url));
  const setTimeoutImpl = io.setTimeoutImpl || setTimeout;
  const clearTimeoutImpl = io.clearTimeoutImpl || clearTimeout;
  return new Promise((resolve, reject) => {
    const ws = wsFactory(webSocketDebuggerUrl);
    const pending = new Map();
    const eventWaiters = new Map();
    let nextId = 1;
    let closed = false;
    let closedError = null;

    function rejectEverythingPending(err) {
      closed = true;
      closedError = err;
      for (const { rej } of pending.values()) rej(err);
      pending.clear();
      for (const waiters of eventWaiters.values()) {
        for (const w of waiters) { clearTimeoutImpl(w.timer); w.rej(err); }
      }
      eventWaiters.clear();
    }

    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          if (closed) return Promise.reject(closedError);
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        waitForEvent(method, timeoutMs = 10000) {
          if (closed) return Promise.reject(closedError);
          return new Promise((res, rej) => {
            const entry = { res: null, rej };
            const timer = setTimeoutImpl(() => {
              const arr = eventWaiters.get(method);
              if (arr) {
                const idx = arr.indexOf(entry);
                if (idx !== -1) arr.splice(idx, 1);
              }
              const err = new Error(`Timed out waiting for CDP event ${method}`);
              err.code = 'QA_BROWSER_HELPER_EVENT_TIMEOUT';
              rej(err);
            }, timeoutMs);
            entry.res = (params) => { clearTimeoutImpl(timer); res(params); };
            entry.timer = timer;
            if (!eventWaiters.has(method)) eventWaiters.set(method, []);
            eventWaiters.get(method).push(entry);
          });
        },
        close() {
          try { ws.close(); } catch { /* already closing */ }
        }
      });
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id === undefined) {
        if (msg.method && eventWaiters.has(msg.method)) {
          const waiters = eventWaiters.get(msg.method);
          eventWaiters.delete(msg.method);
          for (const w of waiters) w.res(msg.params);
        }
        return;
      }
      if (!pending.has(msg.id)) return;
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
      else res(msg.result);
    });
    ws.addEventListener('close', () => {
      const err = new Error('CDP WebSocket closed');
      err.code = 'QA_BROWSER_HELPER_CONNECTION_CLOSED';
      rejectEverythingPending(err);
    });
    ws.addEventListener('error', (event) => {
      const err = event.error || new Error('CDP WebSocket error');
      err.code = err.code || 'QA_BROWSER_HELPER_CONNECTION_CLOSED';
      reject(err); // no-op once already resolved on 'open' -- the real effect below
      rejectEverythingPending(err);
    });
  });
}

/**
 * Send the two CDP calls that make the PAGE itself observe a real mobile
 * device — not merely a resized outer window, which is exactly what
 * `claude-in-chrome`'s own `resize_window` was limited to (#3761).
 * @param {{send: (method: string, params?: object) => Promise<object>}} conn
 * @returns {Promise<void>}
 */
async function applyMobileEmulation(conn) {
  await conn.send('Emulation.setDeviceMetricsOverride', MOBILE_VIEWPORT);
  await conn.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await conn.send('Network.setUserAgentOverride', { userAgent: MOBILE_USER_AGENT });
}

/**
 * Capture a PNG screenshot of one tracked target and write it to `outPath`.
 * For a target opened with `mobile: true`, re-applies the mobile emulation
 * on this call's own connection first (verified live: a screenshot taken
 * without doing so comes back at the default desktop viewport, not the
 * `375×812` device this is meant to prove — see {@link connectForAction}).
 * @param {string} targetId
 * @param {string} outPath
 * @param {{io?: object}} [io] - Test seams, forwarded to lookups/connect
 * @returns {Promise<void>}
 * @throws {Error} `QA_BROWSER_HELPER_UNKNOWN_TARGET` if `targetId` is not tracked
 */
async function screenshotTarget(targetId, outPath, io = {}) {
  const { conn } = await connectForAction(targetId, io);
  try {
    const { data } = await conn.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  } finally {
    conn.close();
  }
}

/**
 * List every tracked target, cross-referenced against what each tracked
 * port's Chrome instance actually reports live right now — so a caller can
 * tell "tracked and live" apart from "tracked but already gone" (the exact
 * ambiguity an orphaned-tab incident leaves behind) without guessing. Never
 * reports an empty list when the underlying state is known-corrupt — that
 * would be indistinguishable from "nothing is tracked" (Architect Ruling
 * A6819-W1D-R1 Finding B1).
 * @param {{io?: object}} [io]
 * @returns {Promise<Array<{targetId: string, port: number, label: (string|null), mobile: boolean, live: boolean}>>}
 * @throws {Error} `QA_BROWSER_HELPER_STATE_CORRUPT`
 */
async function listTargets(io = {}) {
  const state = readState(io);
  _throwIfCorrupt(state, io);
  const fetchImpl = io.fetchImpl || fetch;
  const liveByPort = new Map();
  for (const t of state.targets) {
    if (liveByPort.has(t.port)) continue;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${t.port}/json/list`);
      liveByPort.set(t.port, new Set((await res.json()).map((x) => x.id)));
    } catch {
      liveByPort.set(t.port, new Set());
    }
  }
  return state.targets.map((t) => ({
    targetId: t.targetId, port: t.port, label: t.label, mobile: t.mobile,
    live: liveByPort.get(t.port).has(t.targetId)
  }));
}

/**
 * Attempt to close `targetId` on `port` and independently confirm absence
 * when the close response itself isn't a clean success — the shared core
 * `closeTarget` and `openTarget`'s compensating cleanup on a failed open
 * both use, so compensation gets the SAME rigor as an ordinary close
 * rather than settling for a weaker "fire and forget" (Architect Ruling
 * A6819-W1D Finding B1; PRR-B R2 binding revise Finding B2: the original
 * compensate() neither checked the close response's status nor confirmed
 * absence at all).
 *
 * Neither a fetch exception/non-2xx close response NOR a 2xx one is proof
 * the target is gone on its own (Dual-PRR + Architect R4 FINAL converged
 * Finding B2: a 2xx `/json/close` response was trusted outright, with no
 * independent confirmation at all) — a close call can report success while
 * the target is still genuinely open, same as it can report failure while
 * the target is already gone. Either way, this independently confirms via
 * `/json/list` on that port: target absent there confirms it really is
 * gone, whichever way the close response read. If the whole port is
 * unreachable, the caller's `instancePid`/`isInstanceAlive` (when given)
 * lets this confirm absence anyway when that PID is confirmed dead — the
 * instance, and everything on it, is genuinely gone with it.
 *
 * Absence is confirmed ONLY when `/json/list` itself responds `ok`, its
 * body parses, AND that body is actually an array (Dual-PRR + Architect R5
 * FINAL converged finding: a non-2xx list response, or a 2xx one whose
 * body isn't an array, must never be read as "target absent" just because
 * its JSON happened to parse) — any of those three conditions failing
 * leaves confirmation unknown, same as an unreachable list.
 * @param {number} port
 * @param {string} targetId
 * @param {{fetchImpl?: typeof fetch, instancePid?: (number|null), isInstanceAlive?: (pid: number) => boolean}} [opts]
 * @returns {Promise<'closed'|'absent'|null>} `null` means unconfirmed — ambiguous, never treat as gone
 */
async function _attemptCloseConfirmed(port, targetId, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  let closeOk = false;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/close/${targetId}`);
    closeOk = res.ok;
  } catch {
    closeOk = false;
  }

  let listSaysAbsent = null; // true | false | null (list itself unreachable, non-2xx, or not an array)
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`);
    if (res.ok) {
      const targets = await res.json();
      if (Array.isArray(targets)) {
        listSaysAbsent = !targets.some((t) => t.id === targetId);
      }
    }
  } catch {
    listSaysAbsent = null;
  }
  if (listSaysAbsent === true) return closeOk ? 'closed' : 'absent';
  if (opts.instancePid != null && opts.isInstanceAlive && !opts.isInstanceAlive(opts.instancePid)) {
    return 'absent';
  }
  return null;
}

/**
 * Close one tracked target via Chrome's own HTTP debugging endpoint —
 * `GET /json/close/<id>` needs no live WebSocket and no live launching
 * process, only the Chrome instance itself still listening on the tracked
 * port. See {@link _attemptCloseConfirmed} for how a non-clean close is
 * independently confirmed (or not) before this ever touches the record.
 * An unconfirmed close is AMBIGUOUS — the record is RETAINED and the
 * result reports `ambiguous: true` so a caller (notably `cleanup`) can
 * retry or surface a real failure instead of silently losing track of a
 * tab that may still be open.
 *
 * The actual record removal re-reads state fresh under the exclusive state
 * lock, immediately before writing — not the same read used to route the
 * network checks above, which runs unlocked (those checks can be slow,
 * and holding the lock across them would block every other process doing
 * unrelated state I/O for no reason). A concurrent process may have
 * already removed or changed the same record by the time this re-reads
 * it; re-validating under the lock, rather than blindly re-applying an
 * index captured earlier, is what makes that safe (Architect Ruling
 * A6819-W1D; concurrency finding converged from PRR-A/PRR-B).
 * An UNTRACKED target with an explicit `io.port` given still attempts the
 * REAL network close rather than reporting `alreadyGone` on the strength of
 * "this tool never heard of it" alone (PRR-A R3 Finding B2) — this is
 * exactly the manual recovery path this module's own compensation error
 * messages advertise (`close <targetId> --port <port>`) for a resource a
 * failed persistence left genuinely open and untracked; reporting false
 * success there, verified live, left it open with no way to actually close
 * it short of hand-editing Chrome's own debugger protocol.
 * @param {string} targetId
 * @param {{io?: object, port?: number}} [io]
 * @returns {Promise<{closed: boolean, alreadyGone: boolean, ambiguous: boolean, corrupt: boolean, corruptReason?: string, diagnostic?: string}>}
 */
async function closeTarget(targetId, io = {}) {
  const initial = readState(io);
  if (initial.corrupt) {
    // Never report "already gone" for a target we simply can't see because
    // the whole record was lost — that is indistinguishable from a target
    // this tool never knew about at all, which is a lie by omission here
    // (Architect Ruling A6819-W1D-R1 Finding B1).
    return { closed: false, alreadyGone: false, ambiguous: true, corrupt: true, corruptReason: initial.corruptReason };
  }
  const fetchImpl = io.fetchImpl || fetch;
  const idx0 = initial.targets.findIndex((t) => t.targetId === targetId);
  if (idx0 === -1) {
    if (io.port == null) return { closed: false, alreadyGone: true, ambiguous: false, corrupt: false };
    const result = await _attemptCloseConfirmed(io.port, targetId, { fetchImpl });
    if (result === 'closed') return { closed: true, alreadyGone: false, ambiguous: false, corrupt: false };
    if (result === 'absent') return { closed: true, alreadyGone: true, ambiguous: false, corrupt: false };
    return {
      closed: false, alreadyGone: false, ambiguous: true, corrupt: false,
      diagnostic: `Could not confirm target ${targetId} on port ${io.port} is actually closed — it may `
        + 'still be genuinely open. Check that port\'s own /json/list directly, or retry.'
    };
  }
  const { port } = initial.targets[idx0];
  const isAlive = io.isAlive || _isAlive;
  const instance = initial.instances.find((i) => i.port === port);

  async function removeRecord() {
    const release = await _acquireStateLock(io);
    try {
      const state = readState(io);
      const idx = state.targets.findIndex((t) => t.targetId === targetId);
      if (idx !== -1) {
        state.targets.splice(idx, 1);
        writeState(state, io);
      }
    } finally {
      await release();
    }
  }

  const result = await _attemptCloseConfirmed(port, targetId, {
    fetchImpl, instancePid: instance ? instance.pid : null, isInstanceAlive: isAlive
  });
  if (result === 'closed') {
    await removeRecord();
    return { closed: true, alreadyGone: false, ambiguous: false, corrupt: false };
  }
  if (result === 'absent') {
    await removeRecord();
    return { closed: true, alreadyGone: true, ambiguous: false, corrupt: false };
  }
  return { closed: false, alreadyGone: false, ambiguous: true, corrupt: false };
}

/**
 * Rule #535 cleanup: close EVERY tracked target, regardless of which
 * process opened it or whether that process is still alive — the one
 * command #3761 exists to make trustworthy after a `claude-in-chrome`
 * extension disconnect. Never throws on an individual target's failure: an
 * ambiguous close (see {@link closeTarget}) is reported, not silently
 * dropped, and cleanup continues through the rest of the list. A corrupt
 * state file (Finding B4) is reported rather than silently treated as
 * "nothing to clean."
 * @param {{io?: object}} [io]
 * @returns {Promise<{closed: string[], alreadyGone: string[], ambiguous: string[], corrupt: boolean, corruptReason?: string}>}
 */
async function cleanupAllTargets(io = {}) {
  const state = readState(io);
  if (state.corrupt) {
    return { closed: [], alreadyGone: [], ambiguous: [], corrupt: true, corruptReason: state.corruptReason };
  }
  const closed = [];
  const alreadyGone = [];
  const ambiguous = [];
  for (const t of [...state.targets]) {
    const result = await closeTarget(t.targetId, io);
    if (result.ambiguous) ambiguous.push(t.targetId);
    else if (result.alreadyGone) alreadyGone.push(t.targetId);
    else closed.push(t.targetId);
  }
  return { closed, alreadyGone, ambiguous, corrupt: false };
}

/**
 * One browser's processes, as `shutdown` sees and signals them. Whether a
 * pid is still this browser's is read again at every question, never
 * remembered, because a pid can change hands between two looks.
 *
 * `list` is where Windows is ruled out: with no process table there is no
 * group to signal and nothing to sweep, so the caller falls back to the one
 * pid without a platform check of its own.
 * @param {{userDataDir?: string}} instance
 * @param {object} io - The seams {@link shutdownInstance} takes
 * @returns {{spellings: string[], isAlive: Function, isOurs: Function, remaining: Function, list: Function, end: Function, signaled: () => boolean}}
 */
function _browserProcesses(instance, io) {
  const killImpl = io.killImpl || ((pid, signal) => process.kill(pid, signal));
  const isAlive = io.isAlive || _isAlive;
  const readCmdline = io.readCmdline || ((pid) => _readCmdline(pid, io));
  const listProcesses = io.listProcesses || (() => _listProcesses(io));
  const posix = (io.platform || os.platform()) !== 'win32';
  const wait = io.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = io.now || (() => Date.now());
  const spellings = _profileSpellings(instance.userDataDir, io);
  let signaled = false;

  /** `null` when the command line cannot be read, which is neither yes nor no. */
  const isOurs = (pid) => {
    const cmdline = readCmdline(pid);
    return cmdline === null ? null : _namesProfile(cmdline, spellings);
  };

  /**
   * SIGTERM, a bounded wait, then SIGKILL and a shorter one. Each signal goes
   * only to a pid confirmed ours at that moment, and SIGKILL only to one that
   * was given SIGTERM first. Given the `group` a pid leads, the signal goes to
   * the group and the wait is for all of it.
   */
  const end = async (pids, group = []) => {
    let confirmed = pids;
    for (const [signal, ms] of [['SIGTERM', 5000], ['SIGKILL', 2000]]) {
      confirmed = confirmed.filter((pid) => (signal === 'SIGTERM' || isAlive(pid)) && isOurs(pid));
      for (const pid of confirmed) {
        signaled = true;
        try { killImpl(group.length > 0 ? -pid : pid, signal); } catch { /* raced to exit on its own */ }
      }
      const awaited = confirmed.length > 0 && group.length > 0 ? group : confirmed;
      const deadline = now() + ms;
      while (awaited.some((pid) => isAlive(pid)) && now() < deadline) await wait(100);
    }
  };

  return {
    spellings, isAlive, isOurs, end,
    /** Of `pids`, those still running and not provably someone else's by now. */
    remaining: (pids) => pids.filter((pid) => isAlive(pid) && isOurs(pid) !== false),
    list: () => (posix ? listProcesses() : []),
    signaled: () => signaled
  };
}

/**
 * End whatever is still running on a browser's profile once the browser
 * itself is gone, and fill in `reaped`. A process that was in the browser's
 * group but does not name the profile is never signalled here (Architect
 * Ruling A5), yet still counts as left over: a group id is not reused while
 * the group has members, so it can only be that browser's.
 * @param {ReturnType<typeof _browserProcesses>} browser
 * @param {number} leader - The browser's own pid, now gone
 * @param {number[]} group - The group it led when it was signalled, if any
 * @param {{group: number, swept: number, stillAlive: number[]}} reaped
 * @returns {Promise<string|null>} Why this is not finished, or `null` when nothing is left
 */
async function _sweepLeftovers(browser, leader, group, reaped) {
  const rows = browser.list();
  if (rows === null) {
    reaped.group = group.filter((pid) => !browser.isAlive(pid)).length;
    return 'leftovers-unprovable';
  }
  const inGroup = rows.filter((r) => group.includes(r.pid) && r.pgid === leader).map((r) => r.pid);
  reaped.group = group.length - inGroup.length;
  const spared = _ownLineage(rows);
  const found = rows.filter((r) => !spared.has(r.pid) && _namesProfile(r.cmdline, browser.spellings)).map((r) => r.pid);
  await browser.end(found);
  const left = browser.remaining(found);
  reaped.swept = found.length - left.length;
  reaped.stillAlive = [...new Set([...left, ...inGroup.filter((pid) => browser.isAlive(pid))])];
  return reaped.stillAlive.length > 0 ? 'still-alive-after-sigkill' : null;
}

/**
 * Kill a tracked Chrome instance outright and drop its instance/target
 * records from the state file — but only once its identity is confirmed,
 * and only once it is confirmed dead.
 *
 * A PID recorded in the state file can be reused by the OS once its
 * original holder exits, so "the PID is alive" is not evidence it is still
 * OUR Chrome (Architect Ruling A6819-W1D Finding B2). Before signaling:
 * if the PID is already dead, nothing needs signaling. If alive, its
 * command line must contain the launch's own unique `userDataDir` before
 * this sends anything — an unreadable command line ("unprovable") refuses
 * to signal AND refuses to delete anything, keeping the record for a later
 * retry; a readable command line that does NOT match means a different,
 * unrelated process now holds that PID (our Chrome already exited on its
 * own) — safe to clean up, but that unrelated process is never signaled.
 * Only a CONFIRMED-identity process is actually signaled: SIGTERM, a
 * bounded wait, then (re-confirming identity, in case something else took
 * the PID in the gap) SIGKILL, another bounded wait. If it is still alive
 * after that, this refuses to delete its profile directory or drop its
 * record out from under a still-running process, and reports failure.
 *
 * Ending the browser is not ending everything it started (#3878: a crash
 * handler per browser was left running while this reported `terminated`).
 * So, per Architect Ruling A5:
 *
 * 1. The signals go to the browser's whole process GROUP, once it is shown
 *    to lead one of its own. Otherwise they go to the one pid, as before.
 * 2. Once the browser is gone, whatever still names this exact profile (see
 *    {@link _namesProfile}) is ended the same way: confirm, SIGTERM, confirm
 *    again, SIGKILL. The crash handler needs this step, because Chrome gives
 *    it a group of its own. This also runs when the browser was already
 *    dead, because what it started can still be running.
 *
 * `shutdown: true` is reported only when nothing confirmed as this browser's
 * is still running. `signaled` says whether this call sent any signal.
 * `reaped` counts what ended: `group` in the browser's own group (itself
 * included), `swept` found afterwards by profile, and `stillAlive` lists the
 * pids that would not end. It is absent when this stopped before signalling
 * or looking for anything (`not-tracked`, `state-corrupt`,
 * `identity-unprovable`). If the process table cannot be read, what is left
 * is unknown, so the answer is `leftovers-unprovable` and the record is kept
 * for a retry.
 *
 * On Windows, which has no process groups, only the one pid is signalled.
 * @param {number} port
 * @param {{io?: object, platform?: string, killImpl?: (pid: number, signal: string) => void, isAlive?: (pid: number) => boolean, readCmdline?: (pid: number) => (string|null), listProcesses?: () => (Array<{pid: number, ppid: number, pgid: number, cmdline: string}>|null), realpathSync?: typeof fs.realpathSync, rmSync?: typeof fs.rmSync, wait?: (ms: number) => Promise<void>, now?: () => number}} [io]
 * @returns {Promise<{shutdown: boolean, signaled: boolean, reason: string, corruptReason?: string, reaped?: {group: number, swept: number, stillAlive: number[]}}>}
 */
async function shutdownInstance(port, io = {}) {
  const state = readState(io);
  if (state.corrupt) {
    return { shutdown: false, signaled: false, reason: 'state-corrupt', corruptReason: state.corruptReason };
  }
  const instance = state.instances.find((i) => i.port === port);
  const rm = io.rmSync || fs.rmSync;
  const wait = io.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  // Captured from this initial, pre-signal read — the signal/wait sequence
  // below can take several real seconds, long enough for a CONCURRENT
  // process to have shut this exact instance down and launched a brand
  // new one that happens to land on the SAME port (ports are freed and
  // reused). Removing "everything on this port" at drop time would erase
  // that unrelated, currently-live replacement's own records; removing
  // only the EXACT instance (port + the ORIGINAL pid) and only the
  // targets that already existed at this moment is what makes the removal
  // identity-conditional rather than port-keyed (PRR-B R2 binding revise
  // Finding B3).
  const targetIdsAtStart = new Set(state.targets.filter((t) => t.port === port).map((t) => t.targetId));

  async function dropRecords() {
    const release = await _acquireStateLock(io);
    try {
      const fresh = readState(io);
      if (instance) {
        fresh.instances = fresh.instances.filter((i) => !(i.port === port && i.pid === instance.pid));
      }
      fresh.targets = fresh.targets.filter((t) => !(t.port === port && targetIdsAtStart.has(t.targetId)));
      writeState(fresh, io);
    } finally {
      await release();
    }
  }

  if (!instance) {
    await dropRecords();
    return { shutdown: true, signaled: false, reason: 'not-tracked' };
  }

  const browser = _browserProcesses(instance, io);
  const reaped = { group: 0, swept: 0, stillAlive: [] };
  let group = [];
  let reason;
  if (!browser.isAlive(instance.pid)) {
    reason = 'already-dead';
  } else {
    // Listed before the identity check, so that nothing slow sits between
    // confirming who holds this pid and signalling it.
    const rows = browser.list();
    const ours = browser.isOurs(instance.pid);
    if (ours === null) {
      return { shutdown: false, signaled: false, reason: 'identity-unprovable' };
    }
    if (!ours) {
      // A different process now holds this PID -- our Chrome already
      // exited on its own. Never signal the current holder.
      reason = 'pid-reused';
    } else {
      group = _groupLedBy(instance.pid, rows);
      await browser.end([instance.pid], group);
      if (browser.remaining([instance.pid]).length > 0) {
        reaped.stillAlive = [instance.pid, ...group.filter((pid) => pid !== instance.pid && browser.isAlive(pid))];
        reaped.group = Math.max(0, group.length - reaped.stillAlive.length);
        return { shutdown: false, signaled: browser.signaled(), reason: 'still-alive-after-sigkill', reaped };
      }
      reason = 'terminated';
    }
  }
  const unfinished = await _sweepLeftovers(browser, instance.pid, group, reaped);
  if (unfinished) return { shutdown: false, signaled: browser.signaled(), reason: unfinished, reaped };

  // Confirmed dead (originally, after our own signals, or PID reuse implying
  // our process already exited), and nothing else is left on this profile --
  // safe to clean up.
  if (instance.userDataDir) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rm(instance.userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await wait(200);
      }
    }
  }
  await dropRecords();
  return { shutdown: true, signaled: browser.signaled(), reason, reaped };
}

/**
 * Parse CLI argv into `{command, args, flags}`. No external arg-parsing
 * dependency — this repo has none, and the surface here is small.
 * @param {string[]} argv
 * @returns {{command: (string|null), positional: string[], flags: Record<string, (string|boolean)>}}
 */
function parseArgv(argv) {
  const [command, ...rest] = argv;
  const positional = [];
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const name = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: command || null, positional, flags };
}

/**
 * The browser a command works in: the one named, else the last one launched,
 * else a new one.
 * @param {Record<string, (string|boolean)>} flags
 * @returns {Promise<number>} Its debugging port
 */
async function _portOrLaunch(flags) {
  if (flags.port) return Number(flags.port);
  const { instances } = readState();
  if (instances.length > 0) return instances[instances.length - 1].port;
  return (await launchChrome({})).port;
}

/**
 * End the view-only session after the browser's own work is done. A server that
 * cannot be reached must not make that work look failed, and the session ends
 * by itself within the hour.
 * @param {{write: Function}} err - Where to say so
 * @returns {Promise<void>}
 */
async function _endViewQuietly(err) {
  try {
    if (await viewAccess.endView()) err.write('The view-only session was ended.\n');
  } catch (e) {
    err.write(`Could not end the view-only session: ${e.message}. It ends by itself within the hour.\n`);
  }
}

/**
 * Run the CLI. Returns an exit code rather than calling `process.exit`
 * directly, so a test can call this without ending the test process.
 * @param {string[]} argv - `process.argv.slice(2)`
 * @param {{stdout?: {write: Function}, stderr?: {write: Function}}} [streams]
 * @returns {Promise<number>}
 */
async function main(argv, streams = {}) {
  const out = streams.stdout || process.stdout;
  const err = streams.stderr || process.stderr;
  const { command, positional, flags } = parseArgv(argv);
  try {
    switch (command) {
      case 'launch': {
        const result = await launchChrome({ port: flags.port ? Number(flags.port) : undefined, headless: !flags.headful });
        out.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      case 'open': {
        const url = positional[0];
        if (!url) { err.write('usage: open <url> [--mobile] [--label <text>] [--port <n>]\n'); return 2; }
        const port = await _portOrLaunch(flags);
        const result = await openTarget(port, url, { mobile: Boolean(flags.mobile), label: flags.label || null });
        out.write(`${JSON.stringify({ port, ...result })}\n`);
        return 0;
      }
      case 'screenshot': {
        const targetId = positional[0];
        if (!targetId || !flags.out) { err.write('usage: screenshot <targetId> --out <path>\n'); return 2; }
        await screenshotTarget(targetId, String(flags.out));
        out.write(`wrote ${flags.out}\n`);
        return 0;
      }
      case 'list': {
        const targets = await listTargets();
        out.write(`${JSON.stringify(targets, null, 2)}\n`);
        return 0;
      }
      case 'close': {
        const targetId = positional[0];
        if (!targetId) { err.write('usage: close <targetId> [--port <n>]\n'); return 2; }
        const result = await closeTarget(targetId, { port: flags.port ? Number(flags.port) : undefined });
        out.write(`${JSON.stringify(result)}\n`);
        return result.ambiguous ? 1 : 0;
      }
      case 'cleanup': {
        const result = await cleanupAllTargets();
        await _endViewQuietly(err);
        out.write(`${JSON.stringify(result)}\n`);
        return (result.corrupt || result.ambiguous.length > 0) ? 1 : 0;
      }
      case 'shutdown': {
        const port = flags.port ? Number(flags.port) : null;
        if (!port) { err.write('usage: shutdown --port <n>\n'); return 2; }
        const result = await shutdownInstance(port);
        await _endViewQuietly(err);
        out.write(`${JSON.stringify(result)}\n`);
        return result.shutdown ? 0 : 1;
      }
      case 'request-view': {
        if (typeof flags.reason !== 'string') { err.write('usage: request-view --reason <text>\n'); return 2; }
        out.write(`${JSON.stringify(await viewAccess.requestView(flags.reason))}\n`);
        err.write('The operator approves it in Settings, under "View-only access". Then run collect-view.\n');
        return 0;
      }
      case 'collect-view': {
        const port = await _portOrLaunch(flags);
        const result = await viewAccess.collectView(port, typeof flags.url === 'string' ? flags.url : null, { connect: connectTarget });
        out.write(`${JSON.stringify({ port, ...result })}\n`);
        return 0;
      }
      case 'end-view': {
        out.write(`${JSON.stringify({ ended: await viewAccess.endView() })}\n`);
        return 0;
      }
      default:
        err.write('usage: qa-browser-helper.js <launch|open|screenshot|list|close|cleanup|shutdown|request-view|collect-view|end-view> [...]\n');
        return 2;
    }
  } catch (e) {
    err.write(`${e.code ? `[${e.code}] ` : ''}${e.message}\n`);
    return 1;
  }
}

module.exports = {
  MOBILE_VIEWPORT, MOBILE_USER_AGENT,
  statePath, readState, writeState, _acquireStateLock, clearCorruptMarker,
  resolveChromeBinary, waitForDebuggerReady, waitForActivePortFile, launchChrome,
  openTarget, connectTarget, connectForAction, applyMobileEmulation,
  screenshotTarget, listTargets, closeTarget, cleanupAllTargets, shutdownInstance,
  parseArgv, main
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
