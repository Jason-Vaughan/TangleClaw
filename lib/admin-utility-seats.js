'use strict';

/**
 * Admin Fleet utility seats (#3443, #3467): real, directory-backed sessions
 * for `Admin-Claude`, `Admin-Codex`, `Admin-AGY` and `Admin-Grok` — the four
 * seats `lib/master.js#ADMIN_FLEET_UTILITY_SEATS` carried as honest `wired:
 * false` placeholders until this module gave them somewhere real to attach.
 *
 * This module invents no new session abstraction. Every seat is an ordinary
 * TangleClaw Project (`store.projects`), launched through the exact same
 * `lib/sessions.js#launchSession` path, model-checked and effort-checked by
 * the exact same `lib/engine-models.js` confirmation every other launch goes
 * through, and recovered from a model-sunset failure through the exact same
 * `lib/model-switch.js#attemptModelRetirementRecovery` + governed
 * remap-and-relaunch every live project session already uses (see that
 * function's own doc comment: "the Admin-seat half... has nothing to wire
 * into yet (tracked at #3467)" — this module is that wiring, not a
 * replacement for the machinery it names).
 *
 * Architect Ruling A683-3443-3467-1 (2026-12-02) accepted the one trade-off
 * this design carries on purpose: these rows are ordinary, visible Projects
 * — `lib/store.js` has no hidden/synthetic-project flag, and inventing one
 * here would be a cross-cutting storage/migration/list/UI change this car
 * does not own. Each seat gets an unmistakable Admin Fleet name and the
 * `ADMIN_SEAT_TAG` below instead, so it reads honestly as a managed
 * utility-seat project rather than pretending to be hidden.
 *
 * @module lib/admin-utility-seats
 */

const path = require('node:path');
const fs = require('node:fs');

const store = require('./store');
const engineModels = require('./engine-models');
const sessionsLib = require('./sessions');
const modelSwitch = require('./model-switch');
const tangleclawHome = require('./tangleclaw-home');
const { createLogger } = require('./logger');

const log = createLogger('admin-utility-seats');

/** Tag every seat's Project row carries, so it reads as a managed utility seat rather than an ordinary project (Ruling A683-3443-3467-1(b)). */
const ADMIN_SEAT_TAG = 'admin-fleet-utility-seat';

/**
 * The four seats this module provisions, in the same display order and with
 * the same `key`/`name` values as `lib/master.js#ADMIN_FLEET_UTILITY_SEATS`
 * — kept in sync by convention (both are small, hand-written, reviewed
 * tables) rather than one importing the other, since `lib/master.js`'s own
 * table is about DISPLAY and this one is about PROVISIONING, and the two
 * have never needed to change in the same commit.
 * @type {ReadonlyArray<{key: string, name: string, engineId: string}>}
 */
const ADMIN_UTILITY_SEAT_DEFS = Object.freeze([
  Object.freeze({ key: 'admin-claude', name: 'Admin-Claude', engineId: 'claude' }),
  Object.freeze({ key: 'admin-codex', name: 'Admin-Codex', engineId: 'codex' }),
  Object.freeze({ key: 'admin-agy', name: 'Admin-AGY', engineId: 'antigravity' }),
  Object.freeze({ key: 'admin-grok', name: 'Admin-Grok', engineId: 'grok' })
]);

/**
 * The seat's dedicated home directory — never a user's project directory,
 * never shared between seats. `<TangleClaw base>/admin-seats/<seat-key>/`.
 * @param {string} seatKey - One of `ADMIN_UTILITY_SEAT_DEFS[].key`.
 * @param {object} [deps]
 * @param {object} [deps.tangleclawHome] - Override (tests).
 * @returns {string} Absolute path.
 */
function adminSeatHome(seatKey, deps = {}) {
  const home = deps.tangleclawHome || tangleclawHome;
  return path.join(home.baseDir(), 'admin-seats', seatKey);
}

/**
 * Create or reconcile the Project row backing one seat. Idempotent: a second
 * call for the same seat finds the row it already made and changes nothing.
 * Fails closed on any identity/path collision rather than adopting or
 * overwriting a row this module did not create — a project already named
 * `Admin-Claude` that was NOT created by this module (wrong path, or missing
 * the seat tag) is left exactly as it is, and the collision is reported
 * rather than silently taken over.
 * @param {{key: string, name: string, engineId: string}} seatDef
 * @param {object} [deps]
 * @param {object} [deps.store] - Override (tests).
 * @param {object} [deps.fs] - Override (tests).
 * @param {object} [deps.tangleclawHome] - Override (tests).
 * @returns {{ok: true, project: object, home: string, created: boolean}
 *   |{ok: false, code: string, error: string}}
 */
function provisionUtilitySeat(seatDef, deps = {}) {
  const st = deps.store || store;
  const fsImpl = deps.fs || fs;
  const home = adminSeatHome(seatDef.key, deps);

  try {
    fsImpl.mkdirSync(home, { recursive: true });
  } catch (err) {
    return { ok: false, code: 'SEAT_HOME_UNWRITABLE', error: `Could not create the home directory for "${seatDef.name}" (${home}): ${err.message}` };
  }

  const existing = st.projects.getByNameCaseInsensitive(seatDef.name);
  if (existing) {
    const sameHome = path.resolve(existing.path) === path.resolve(home);
    const taggedAsSeat = Array.isArray(existing.tags) && existing.tags.includes(ADMIN_SEAT_TAG);
    if (!sameHome || !taggedAsSeat) {
      return {
        ok: false, code: 'SEAT_IDENTITY_COLLISION',
        error: `A project named "${existing.name}" already exists at "${existing.path}" and is not this module's own `
          + `"${seatDef.name}" seat (expected path "${home}", expected tag "${ADMIN_SEAT_TAG}") — refusing to adopt or overwrite it.`
      };
    }
    return { ok: true, project: existing, home, created: false };
  }

  let project;
  try {
    project = st.projects.create({
      name: seatDef.name, path: home, engine: seatDef.engineId, tags: [ADMIN_SEAT_TAG], ports: {}
    });
  } catch (err) {
    return { ok: false, code: 'SEAT_CREATE_FAILED', error: `Could not create the project row for "${seatDef.name}": ${err.message}` };
  }
  log.info('Admin Fleet utility seat provisioned', { seat: seatDef.key, project: seatDef.name, home });
  return { ok: true, project, home, created: true };
}

/**
 * The model and (where the engine genuinely offers one) effort level to
 * request for a seat's launch — resolved, never invented: the model is the
 * engine's own `defaults.minimum` (`lib/engine-models.js#defaultModelFor`),
 * and `effort: 'low'` is requested ONLY when the engine profile declares a
 * usable effort axis at all (`effortSelectionState(...).state === 'ok'`).
 * Today that is Antigravity alone — `claude`/`codex`/`grok` have no `effort`
 * block in their profiles, and `lib/sessions.js#launchSession` refuses a
 * launch with `EFFORT_UNCONFIRMED`/`ENGINE_HAS_NO_EFFORT` for an effort level
 * an engine cannot select at all, so requesting one unconditionally for every
 * seat would break three of the four launches outright rather than no-op.
 * Neither value is independently re-verified against the live roster here:
 * `launchSession` itself runs the real `checkSelection`/`checkEffortSelection`
 * confirmation on whatever this function requests, which is the one
 * confirmation this module defers to rather than duplicating.
 * @param {object} engineProfile
 * @param {object} [deps]
 * @param {object} [deps.engineModels] - Override (tests).
 * @returns {{ok: true, model: string, effort: (string|undefined)}
 *   |{ok: false, code: string, error: string}}
 */
function resolveSeatLaunchOptions(engineProfile, deps = {}) {
  const em = deps.engineModels || engineModels;
  const model = em.defaultModelFor(engineProfile, 'minimum');
  if (!model) {
    return { ok: false, code: 'NO_MINIMUM_MODEL', error: `Engine "${engineProfile && engineProfile.id}" declares no "minimum" tier default model.` };
  }
  const effortState = em.effortSelectionState(engineProfile);
  const effort = effortState.state === 'ok' ? 'low' : undefined;
  return { ok: true, model, effort };
}

/**
 * Whether a seat already has a live, active session — the idempotency check
 * {@link ensureUtilitySeat} uses to decide whether launching is even needed.
 * @param {string} seatName
 * @param {object} [deps]
 * @param {object} [deps.sessionsLib] - Override (tests).
 * @returns {boolean}
 */
function _seatIsActive(seatName, deps = {}) {
  const sess = deps.sessionsLib || sessionsLib;
  const status = sess.getSessionStatus(seatName);
  return Boolean(status && status.active);
}

/**
 * Provision the seat's Project row if needed, then launch it through the
 * REAL session-launch path (`lib/sessions.js#launchSession`) with the
 * resolved minimum model / (where offered) low effort, opted into the
 * existing generic retirement auto-remap (`autoRemapRetiredModel: true,
 * retiredModelTier: 'minimum'` — the exact opt-in
 * `resolveModelRetirementForLaunch`'s own doc comment reserves for "a
 * non-interactive/utility-seat caller"). Never launches a second time over
 * an already-active seat — call this once per seat per boot/recovery, not on
 * a tight loop.
 * @param {{key: string, name: string, engineId: string}} seatDef
 * @param {object} [deps] - Forwarded to {@link provisionUtilitySeat},
 *   {@link resolveSeatLaunchOptions}, and `launchSession`. `deps.store`,
 *   `deps.engineModels`, `deps.sessionsLib`, `deps.fs`, `deps.tangleclawHome`.
 * @returns {object} `launchSession`'s own result shape on an attempted
 *   launch, or `{ok: false, code, error}` if provisioning/resolution failed
 *   before a launch was ever attempted, or `{skipped: true, reason:
 *   'already-active', project}` when nothing needed to happen.
 */
function ensureUtilitySeat(seatDef, deps = {}) {
  const st = deps.store || store;
  const sess = deps.sessionsLib || sessionsLib;

  const provision = provisionUtilitySeat(seatDef, deps);
  if (!provision.ok) return provision;

  if (_seatIsActive(seatDef.name, deps)) {
    return { skipped: true, reason: 'already-active', project: provision.project };
  }

  const engineProfile = st.engines.get(seatDef.engineId);
  if (!engineProfile) {
    return { ok: false, code: 'ENGINE_UNKNOWN', error: `"${seatDef.engineId}" is not an installed engine` };
  }
  const launchOpts = resolveSeatLaunchOptions(engineProfile, deps);
  if (!launchOpts.ok) return launchOpts;

  const launch = sess.launchSession(seatDef.name, {
    model: launchOpts.model,
    ...(launchOpts.effort ? { effort: launchOpts.effort } : {}),
    autoRemapRetiredModel: true,
    retiredModelTier: 'minimum'
  });
  if (launch.error) {
    log.warn('Admin Fleet utility seat launch failed', { seat: seatDef.key, project: seatDef.name, error: launch.error, code: launch.code });
  } else {
    log.info('Admin Fleet utility seat launched', { seat: seatDef.key, project: seatDef.name, model: launchOpts.model, effort: launchOpts.effort || null });
  }
  return launch;
}

/**
 * {@link ensureUtilitySeat} for every seat. One seat's failure never blocks
 * another's — each result is reported independently, keyed by seat `key`.
 * @param {object} [deps] - Forwarded to {@link ensureUtilitySeat}.
 * @returns {Object<string, object>} Seat key -> that seat's ensure result.
 */
function ensureAllUtilitySeats(deps = {}) {
  const results = {};
  for (const seatDef of ADMIN_UTILITY_SEAT_DEFS) {
    try {
      results[seatDef.key] = ensureUtilitySeat(seatDef, deps);
    } catch (err) {
      results[seatDef.key] = { ok: false, code: 'SEAT_ENSURE_THREW', error: err.message };
    }
  }
  return results;
}

/**
 * One seat's current state, read-only — never provisions, never launches.
 * For a status surface (a `GET`, or the UI's own poll) that must not have a
 * side effect just from being read.
 * @param {{key: string, name: string, engineId: string}} seatDef
 * @param {object} [deps]
 * @param {object} [deps.store] - Override (tests).
 * @param {object} [deps.sessionsLib] - Override (tests).
 * @param {object} [deps.tangleclawHome] - Override (tests).
 * @returns {{key: string, name: string, engineId: string, home: string,
 *   provisioned: boolean, managedTag: boolean, active: boolean}}
 */
function seatStatus(seatDef, deps = {}) {
  const st = deps.store || store;
  const sess = deps.sessionsLib || sessionsLib;
  const home = adminSeatHome(seatDef.key, deps);
  const project = st.projects.getByNameCaseInsensitive(seatDef.name);
  const status = project ? sess.getSessionStatus(seatDef.name) : null;
  return {
    key: seatDef.key,
    name: seatDef.name,
    engineId: seatDef.engineId,
    home,
    provisioned: Boolean(project),
    managedTag: Boolean(project && Array.isArray(project.tags) && project.tags.includes(ADMIN_SEAT_TAG)),
    active: Boolean(status && status.active)
  };
}

/**
 * {@link seatStatus} for every seat, in display order.
 * @param {object} [deps] - Forwarded to {@link seatStatus}.
 * @returns {Array<object>}
 */
function allSeatStatuses(deps = {}) {
  return ADMIN_UTILITY_SEAT_DEFS.map((seatDef) => seatStatus(seatDef, deps));
}

/**
 * Recover ONE seat from a model-sunset failure, through the exact existing
 * generic mechanism (`lib/model-switch.js#attemptModelRetirementRecovery`)
 * every live project session already uses — never a bespoke remap for
 * utility seats. `deps.observer` is required by that function and must be
 * the SAME observer instance actually polling live panes; this function
 * does not create one.
 * @param {{name: string}} seatDef
 * @param {object} deps - Forwarded to `attemptModelRetirementRecovery`; must include `observer`.
 * @returns {Promise<object>} That function's own result shape.
 */
function attemptSeatRetirementRecovery(seatDef, deps) {
  const ms = (deps && deps.modelSwitch) || modelSwitch;
  return ms.attemptModelRetirementRecovery(seatDef.name, deps);
}

/**
 * Seat keys with a recovery currently in flight (PRR-B R-Gate B1 on
 * #3443/#3467): guards {@link checkAndRecoverUtilitySeats} against the
 * automatic monitor re-entering a governed recovery for the same seat
 * before the prior attempt has settled. Module-level and persistent across
 * calls on purpose — the race is BETWEEN separate monitor ticks (separate
 * invocations of this function), not within one.
 * @type {Set<string>}
 */
const _recoveryInFlight = new Set();

/**
 * The automatic half of #3467: for every seat with a live session AND an
 * observed model-retirement signal, recover it — with no operator watching
 * and clicking a per-seat recovery button, which is the gap this function
 * closes (ordinary projects rely on exactly that operator click;
 * nobody is looking at a utility seat). Skips a seat with no live session
 * (nothing to recover) and a seat with no observed signal (nothing to do),
 * reporting `null` for either rather than attempting a call that would only
 * fail on `SESSION_NOT_FOUND`/`NO_RETIREMENT_SIGNAL`.
 * @param {object} deps - Must include `observer` (an activity-observer
 *   instance with a `get(sessionId)` method — the same one actually polling
 *   live panes). Forwarded to {@link attemptSeatRetirementRecovery}.
 * @returns {Promise<Object<string, (object|null)>>} Seat key -> recovery
 *   result, or `null` when recovery was never attempted for that seat
 *   (including when one was already in flight for it — see
 *   {@link _recoveryInFlight}).
 */
async function checkAndRecoverUtilitySeats(deps) {
  if (!deps || !deps.observer || typeof deps.observer.get !== 'function') {
    throw new Error('checkAndRecoverUtilitySeats: deps.observer with a get(sessionId) method is required');
  }
  const st = deps.store || store;
  const sess = deps.sessionsLib || sessionsLib;
  const results = {};
  for (const seatDef of ADMIN_UTILITY_SEAT_DEFS) {
    const project = st.projects.getByName(seatDef.name);
    const status = project ? sess.getSessionStatus(seatDef.name) : null;
    if (!status || !status.active || !status.sessionId) {
      results[seatDef.key] = null;
      continue;
    }
    const signal = deps.observer.get(status.sessionId);
    if (!signal || signal.modelRetirementSuspected !== true) {
      results[seatDef.key] = null;
      continue;
    }
    // PRR-B R-Gate B1: a governed recovery (model-switch + wrap + relaunch)
    // can outlast one monitor tick, and the retirement signal this check
    // just read stays true until the session actually comes back up on the
    // replacement model — so the NEXT tick, firing on its own interval
    // regardless of whether this one has finished, would otherwise start a
    // SECOND concurrent recovery for the same seat, racing the first one's
    // config/continuity/wrap writes. `_recoveryInFlight` is a lock per seat
    // KEY, not a global one: a different seat recovering at the same time
    // is unaffected, only a second attempt for THIS seat is skipped.
    if (_recoveryInFlight.has(seatDef.key)) {
      results[seatDef.key] = { ok: false, code: 'RECOVERY_ALREADY_IN_FLIGHT', error: `A recovery for "${seatDef.name}" is already in progress; skipping this tick.` };
      continue;
    }
    _recoveryInFlight.add(seatDef.key);
    try {
      results[seatDef.key] = await attemptSeatRetirementRecovery(seatDef, deps);
    } catch (err) {
      results[seatDef.key] = { ok: false, code: 'SEAT_RECOVERY_THREW', error: err.message };
    } finally {
      _recoveryInFlight.delete(seatDef.key);
    }
  }
  return results;
}

/** Default tick cadence for {@link startUtilitySeatMonitor}. */
const DEFAULT_MONITOR_INTERVAL_MS = 60000;

/** @type {NodeJS.Timeout|null} */
let _timer = null;

/**
 * Arm the periodic automatic-recovery check. Idempotent — a second call
 * while already running is a no-op, mirroring `lib/medusa-wake.js#start`'s
 * own shape. `opts.observer` is required (forwarded to {@link
 * checkAndRecoverUtilitySeats} on every tick) and the timer is `unref()`'d
 * so it never by itself holds the process open.
 *
 * NOTE: arming this still requires a caller to invoke it once at process
 * start with a real observer. Nothing in this module calls it at `require`
 * time (module-level side effects are deliberately avoided across this
 * codebase — see `lib/medusa-wake.js`'s own "module-level requires are
 * deliberately absent" comment); it is intended to be called from wherever
 * `activityObserver` is actually constructed, outside this car's file
 * envelope, and is flagged to Arc as the one remaining wiring step rather
 * than guessed at here.
 * @param {object} opts
 * @param {object} opts.observer - Required; see {@link checkAndRecoverUtilitySeats}.
 * @param {number} [opts.intervalMs=60000]
 * @returns {void}
 */
function startUtilitySeatMonitor(opts = {}) {
  if (_timer) return;
  if (!opts.observer || typeof opts.observer.get !== 'function') {
    throw new Error('startUtilitySeatMonitor: opts.observer with a get(sessionId) method is required');
  }
  const intervalMs = opts.intervalMs || DEFAULT_MONITOR_INTERVAL_MS;
  const deps = opts;
  _timer = setInterval(() => {
    checkAndRecoverUtilitySeats(deps).catch((err) => {
      log.warn('admin-utility-seats: automatic recovery tick failed', { error: err.message });
    });
  }, intervalMs);
  if (_timer.unref) _timer.unref();
  log.info('Admin Fleet utility-seat monitor started', { intervalMs });
}

/**
 * Stop the periodic check. Safe to call when not running.
 * @returns {void}
 */
function stopUtilitySeatMonitor() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}

module.exports = {
  ADMIN_SEAT_TAG,
  ADMIN_UTILITY_SEAT_DEFS,
  provisionUtilitySeat,
  resolveSeatLaunchOptions,
  ensureUtilitySeat,
  ensureAllUtilitySeats,
  seatStatus,
  allSeatStatuses,
  checkAndRecoverUtilitySeats,
  startUtilitySeatMonitor,
  stopUtilitySeatMonitor
};
