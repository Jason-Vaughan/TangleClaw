'use strict';

/**
 * Session Profile Reconciler (#1967).
 *
 * Motivating incident: during the #1957 security audit, a `[cyber]` safeguard
 * forced a fallback from one model to another, and the attempted restoration
 * back to the original model failed silently and unverified — a state-drift
 * capability gap nobody caught until after the fact.
 *
 * This module answers one question for one resource (a tmux session, a pane,
 * anything an adapter can observe and control): is the profile actually
 * running the one that was asked for, and if not, can it be brought back
 * without guessing? It never assumes success. An observation it cannot make
 * sense of, a control an adapter does not support, or a reconciliation that
 * still does not match afterward all fail CLOSED — a held resource, not a
 * resource treated as fine because nothing threw.
 *
 * Design choices the required contract calls for directly:
 * - Desired profile is stored per resource (`setDesiredProfile`), never a
 *   module-wide default. A resource nobody has set a profile for is UNKNOWN,
 *   not "the default" — there is no default.
 * - A `/clear` is never issued without a fresh safe-to-clear checkpoint
 *   recorded for that resource first (`recordCheckpoint`).
 * - Controls are tried in the declared, fixed order — `/clear`, then an
 *   explicit `/model <id>` argument, then effort/mode — and only the ones an
 *   adapter's `supports()` admits. Nothing here ever navigates an interactive
 *   menu by sending arrow keys or guessed keystrokes; every control is one
 *   direct, explicit command.
 * - Every transition (`requested`, `applied`, `verified`, `refused`) is
 *   appended to an audit log, per resource, in order.
 * - No API key, token, or other secret is read anywhere in this file. Every
 *   adapter acts only through what it can send to and read from the pane.
 *
 * Out of scope here (deferred, not dropped): wiring this into an actual wrap
 * or launch pipeline, and a Codex/Gemini adapter. Only the Claude adapter
 * ships in this version, per the issue's own "Claude adapter first,
 * extensible to Codex/Gemini" contract.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanFromStart, readFromEnd } = require('./jsonl-ends');
const { createLogger } = require('./logger');
const transcript = require('./transcript');

const log = createLogger('profile-reconciler');

/**
 * The controls a reconciliation may try, in the fixed order the contract
 * requires: a full reset first, then telling the engine explicitly what to
 * run, then the finer-grained effort/mode knob. An adapter that supports
 * fewer than all three is asked only for the ones it supports; the ones it
 * doesn't are never attempted and never silently skipped without an audit
 * entry saying so.
 * @type {string[]}
 */
const CONTROL_ORDER = ['clear', 'explicitModel', 'effortMode'];

/** Desired profile per resource. `resourceId -> {engine, model, effort?, mode?}`. */
const _desired = new Map();

/** The latest safe-to-clear checkpoint per resource. `resourceId -> {at, safeToClear, note}`. */
const _checkpoints = new Map();

/** Append-only per-resource audit log. `resourceId -> Array<entry>`. */
const _audit = new Map();

/**
 * Per-resource admission state (PRR-A finding 1, round 2 on PR #2757):
 * `'pending'` (default, before any reconciliation ran), `'verified'`
 * (the last one succeeded), or `'held'` (it did not — a mismatch, an
 * unsupported engine, a superseded resource; see `reconcile`). Read with
 * `getAdmissionState`; a caller that gates work acceptance or a READY check
 * on a resource's profile should hold on anything but `'verified'`.
 */
const _admissionState = new Map();

/** Adapters by engine id. Claude ships here; Codex observes, not yet controls. */
const _adapters = new Map();

/**
 * Whether a value is a usable desired-profile shape.
 * @param {*} profile
 * @returns {string|null} A problem sentence, or null when the shape is fine.
 */
function _profileProblem(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return 'profile must be an object';
  }
  if (typeof profile.engine !== 'string' || !profile.engine.trim()) {
    return 'profile.engine must be a non-empty string';
  }
  if (profile.model !== undefined && profile.model !== null
    && (typeof profile.model !== 'string' || !profile.model.trim())) {
    return 'profile.model must be a non-empty string or null';
  }
  if (profile.effort !== undefined && profile.effort !== null && typeof profile.effort !== 'string') {
    return 'profile.effort must be a string or null';
  }
  if (profile.mode !== undefined && profile.mode !== null && typeof profile.mode !== 'string') {
    return 'profile.mode must be a string or null';
  }
  return null;
}

/**
 * Record the profile a resource is supposed to be running. Per resource —
 * setting one resource's desired profile never implies anything about any
 * other resource's.
 * @param {string} resourceId
 * @param {{engine: string, model?: (string|null), effort?: (string|null), mode?: (string|null)}} profile
 * @returns {{ok: true}|{ok: false, reason: string}}
 */
function setDesiredProfile(resourceId, profile) {
  if (typeof resourceId !== 'string' || !resourceId.trim()) {
    return { ok: false, reason: 'resourceId must be a non-empty string' };
  }
  const problem = _profileProblem(profile);
  if (problem) return { ok: false, reason: problem };
  _desired.set(resourceId, { engine: profile.engine, model: profile.model || null, effort: profile.effort || null, mode: profile.mode || null });
  return { ok: true };
}

/**
 * The desired profile for a resource, or null when none was ever set.
 * @param {string} resourceId
 * @returns {object|null}
 */
function getDesiredProfile(resourceId) {
  return _desired.get(resourceId) || null;
}

/**
 * Register (or replace) the control adapter for an engine id.
 * @param {string} engineId
 * @param {object} adapter - See `CLAUDE_ADAPTER` for the shape every adapter must implement.
 */
function registerAdapter(engineId, adapter) {
  _adapters.set(engineId, adapter);
}

/**
 * The adapter registered for an engine id, or null.
 * @param {string} engineId
 * @returns {object|null}
 */
function getAdapter(engineId) {
  return _adapters.get(engineId) || null;
}

/**
 * Record a safe-to-clear checkpoint for a resource. `reconcile` refuses to
 * issue `/clear` against a resource with no checkpoint, one whose
 * `safeToClear` was not `true`, one bound to a generation other than the
 * resource's current one, or one old enough to have gone stale — the
 * clear-before-restore step the motivating incident skipped.
 *
 * A checkpoint is bound to a `generation` (a session id, a config revision,
 * whatever the caller's resource uses to mean "this specific live state") —
 * required, never a bare timestamp alone (PRR-A finding 3): a timestamp says
 * only when the checkpoint was written, not that it is STILL the checkpoint
 * for the resource as it stands right now. A resource that has moved on
 * (relaunched under a new session id, had its config revised) holds a
 * checkpoint whose generation no longer matches, and `reconcile` refuses it
 * on that basis alone, whatever its age.
 * @param {string} resourceId
 * @param {{safeToClear: boolean, generation: (string|number), note?: string}} receipt
 * @param {object} [deps] - `now` (seam for tests).
 * @returns {{ok: true}|{ok: false, reason: string}}
 */
function recordCheckpoint(resourceId, receipt, deps = {}) {
  if (!receipt || typeof receipt !== 'object' || typeof receipt.safeToClear !== 'boolean') {
    return { ok: false, reason: 'receipt.safeToClear must be a boolean' };
  }
  if (receipt.generation === undefined || receipt.generation === null || receipt.generation === '') {
    return { ok: false, reason: 'receipt.generation must identify the resource\'s current session/config generation' };
  }
  const now = (deps.now || Date.now)();
  _checkpoints.set(resourceId, {
    at: now, safeToClear: receipt.safeToClear, generation: receipt.generation, note: receipt.note || null
  });
  return { ok: true };
}

/**
 * The most recent checkpoint for a resource, or null when none was recorded
 * (or it was already consumed by a prior `/clear` — see `reconcile`).
 * @param {string} resourceId
 * @returns {object|null}
 */
function getCheckpoint(resourceId) {
  return _checkpoints.get(resourceId) || null;
}

/** Default maximum age, in ms, a safe-to-clear checkpoint remains usable before it is stale. */
const DEFAULT_CHECKPOINT_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Whether a recorded checkpoint currently authorizes `/clear` for a resource
 * at a given generation, and why not when it does not. Checked in this
 * order because each is a different fact: nothing was ever recorded, what
 * was recorded doesn't say clear, the caller did not say what generation it
 * is asking for, what was recorded no longer speaks for the generation the
 * caller DID name, or it has simply gone stale.
 *
 * `currentGeneration` is REQUIRED (PRR-A finding 3, round 2 on PR #2757):
 * there is no "opt out" of the generation check. An omitted value used to
 * skip it entirely, which meant a caller that forgot to thread its
 * generation through got `/clear` authorized on a checkpoint's bare
 * timestamp alone — exactly the gap the generation binding exists to close.
 * A missing generation is now itself a refusal, under the same code a
 * mismatched one gets: both are "this checkpoint does not provably speak
 * for what is asking right now."
 * @param {object|null} checkpoint
 * @param {*} currentGeneration - The resource's generation right now. Required.
 * @param {number} maxAgeMs
 * @param {number} now
 * @returns {{ok: true}|{ok: false, reason: string}}
 */
function _checkpointVerdict(checkpoint, currentGeneration, maxAgeMs, now) {
  if (!checkpoint || checkpoint.safeToClear !== true) return { ok: false, reason: 'NO_SAFE_TO_CLEAR_CHECKPOINT' };
  if (currentGeneration === undefined || currentGeneration === null || checkpoint.generation !== currentGeneration) {
    return { ok: false, reason: 'CHECKPOINT_GENERATION_MISMATCH' };
  }
  if (now - checkpoint.at > maxAgeMs) return { ok: false, reason: 'CHECKPOINT_STALE' };
  return { ok: true };
}

/**
 * Append one transition to a resource's audit log.
 * @param {string} resourceId
 * @param {{transition: string, control: (string|null), detail: object}} entry
 * @param {object} [deps] - `now` (seam for tests).
 */
function _recordTransition(resourceId, entry, deps = {}) {
  const now = (deps.now || Date.now)();
  const list = _audit.get(resourceId) || [];
  list.push({ at: now, ...entry });
  _audit.set(resourceId, list);
  log.info('Profile reconciler transition', { resourceId, ...entry });
}

/**
 * The audit log for a resource, oldest first. A copy — callers cannot mutate
 * the recorded history.
 * @param {string} resourceId
 * @returns {object[]}
 */
function getAudit(resourceId) {
  return (_audit.get(resourceId) || []).slice();
}

/**
 * A resource's admission state: `'pending'`, `'verified'`, or `'held'`. See
 * `_admissionState`'s own doc comment for what each means and who should
 * read it.
 * @param {string} resourceId
 * @returns {string}
 */
function getAdmissionState(resourceId) {
  return _admissionState.get(resourceId) || 'pending';
}

/**
 * Whether an observed profile matches a desired one. `model`/`effort`/`mode`
 * compare only the fields the desired profile actually names (undefined/null
 * in `desired` is "don't care" for that field) — but `engine` always compares,
 * because a profile for the wrong engine is never a match whatever else lines up.
 *
 * `model` stays STRICT (PRR-A R2 C4, #2188's A122 "unverified blocks READY"):
 * an `observed.model` that is missing or wrong is exactly the case this
 * module exists to catch — the engine hasn't confirmed it, or confirmed the
 * wrong thing — and a round 1 attempt at leniency here (treating a missing
 * `observed.model` as "nothing to compare" the same way effort/mode below
 * are treated) would have made `_matches` return true for a model that was
 * never actually observed at all, which is worse than the bug it was fixing.
 *
 * `effort`/`mode` are different: `observeActiveProfile` NEVER populates
 * either field, for any adapter — `{engine, model}` is the whole shape both
 * readers return, today and for the foreseeable future, not "sometimes
 * missing, sometimes present" the way `model` can genuinely be absent on an
 * early read. Comparing a field that is categorically unobservable would
 * make every reconciliation of a session with an effort selection read as
 * mismatched forever, never `verified`, from a field this module cannot
 * confirm one way or the other — not from anything actually wrong. So only
 * these two skip the field when `observed` doesn't carry it, never `model`.
 * @param {object|null} observed
 * @param {object} desired
 * @returns {boolean}
 */
function _matches(observed, desired) {
  if (!observed) return false;
  if (observed.engine !== desired.engine) return false;
  if (desired.model && observed.model !== desired.model) return false;
  for (const field of ['effort', 'mode']) {
    if (observed[field] === undefined) continue;
    if (desired[field] && observed[field] !== desired[field]) return false;
  }
  return true;
}

/**
 * Reconcile one resource's running profile against its desired one.
 *
 * Order of operations, matching the required contract:
 * 1. A resource with no desired profile, or no registered adapter for the
 *    desired engine, is refused outright — there is no default to fall back to.
 * 2. The CURRENT profile is observed before anything is dispatched. A match
 *    is reported `verified` with nothing sent to the pane.
 * 3. On a mismatch (or an observation the adapter could not make sense of),
 *    each control in `CONTROL_ORDER` the adapter supports is tried in order:
 *    `clear` only when a fresh `safeToClear: true` checkpoint is on record,
 *    then `explicitModel` with the desired model id as a literal argument,
 *    then `effortMode`. Every attempt is `requested` before it is sent and
 *    `applied` or `refused` after.
 * 4. After the attempted controls, the profile is observed again. A match is
 *    `verified`; anything else is `refused` and the resource comes back
 *    `hold: true` — fail closed, never a guess that it probably worked.
 *
 * `deps.stillValid` (PRR-A finding 4, round 2 on PR #2757) is an optional
 * `() => boolean` the caller supplies when `session`/`resourceId` name
 * something that can be SUPERSEDED while this call is in flight — a tmux
 * name a project might relaunch under a different session id between this
 * call starting and it finishing, for instance. Checked before the first
 * observation, before every control this loop is about to send, and before
 * the final re-observation: a `false` at any of those points aborts the
 * whole reconciliation immediately as `RESOURCE_SUPERSEDED`, sending nothing
 * further — the resource this call was asked to verify is not the one that
 * is there any more, and nothing past that point can mean what it says it
 * means. Omitted, every check passes (a resource with no such risk, or a
 * direct unit test, opts out explicitly by never supplying it).
 *
 * `deps.onlyMutateOnMismatch` (PRR-A round 6 on PR #2757): a `null` initial
 * observation means the engine simply hasn't written its first structured
 * record yet, which is a different fact from a MISMATCHED one (it wrote one,
 * and it names the wrong model) — treating them alike meant a post-launch
 * check that ran before the engine's first turn landed fired a real
 * `/clear`/`/model` purely to poll for a file that did not exist yet. When
 * this is `true`, a `null` initial observation holds immediately with
 * `unobserved: true` and sends nothing; retrying later (once the record may
 * have appeared) is the caller's job, not this call's. Omitted or `false`,
 * a `null` observation is treated as any other mismatch and `CONTROL_ORDER`
 * runs as before — the behavior every direct unit test of `reconcile`'s
 * controls still exercises.
 *
 * `deps.requireClear` (PRR-A Round 4 on PR #2762, #2598): an in-place model
 * switch on an ALREADY-RUNNING resource can have its desired model coincide
 * with stale pre-switch evidence (the engine's own transcript still shows
 * the old model because no turn has run since a prior switch) — the initial
 * observation above would then report `verified` without ever confirming
 * the switch actually took effect. When `deps.requireClear === true`, this
 * coincidence is never trusted: the initial match is skipped outright, so
 * `clear` always runs (refusing immediately, rather than silently skipping
 * it, if the checkpoint is missing/refused or the adapter errors), and the
 * FINAL re-observation is scoped to `deps.minRecordTimestampMs` at the
 * instant `/clear` actually applied — see `_readClaudeActiveModel` /
 * `_readCodexActiveModel` — so only evidence written after this clear can
 * satisfy it. Omitted or `false`, behavior is unchanged from before this
 * option existed.
 *
 * @param {string} resourceId
 * @param {string} session - The adapter-specific handle for the resource (a tmux session name).
 * @param {object} [deps] - `now`, `stillValid` (seams for tests/production); forwarded to the adapter as-is.
 * @returns {Promise<{ok: boolean, state: string, reason?: string, observed?: (object|null)}>}
 */
async function reconcile(resourceId, session, deps = {}) {
  const result = await _reconcileAttempt(resourceId, session, deps);
  // PRR-A finding 1, round 2 on PR #2757: a session/project admission state,
  // readable independently of the result this call just returned — the
  // point being a caller elsewhere (a READY gate, a work-acceptance check)
  // can ask "is this resource's profile verified right now" without having
  // just called `reconcile` itself. `held` covers every non-`verified`
  // outcome uniformly: a mismatch, an unsupported engine, a superseded
  // resource, all mean the same thing to an admission check — the profile
  // is not confirmed, so work should not be accepted on the strength of it.
  _admissionState.set(resourceId, result.ok ? 'verified' : 'held');
  return result;
}

/**
 * The actual reconciliation attempt `reconcile` wraps to record admission
 * state uniformly. See `reconcile`'s own doc comment for the contract.
 * @param {string} resourceId
 * @param {string} session
 * @param {object} deps
 * @returns {Promise<{ok: boolean, state: string, reason?: string, observed?: (object|null)}>}
 */
async function _reconcileAttempt(resourceId, session, deps) {
  const stillValid = deps.stillValid || (() => true);
  const supersededRefusal = () => {
    _recordTransition(resourceId, { transition: 'refused', control: null, detail: { reason: 'RESOURCE_SUPERSEDED' } }, deps);
    return { ok: false, state: 'hold', reason: 'the resource is no longer the one this reconciliation was asked to verify' };
  };

  const desired = getDesiredProfile(resourceId);
  if (!desired) {
    _recordTransition(resourceId, { transition: 'refused', control: null, detail: { reason: 'NO_DESIRED_PROFILE' } }, deps);
    return { ok: false, state: 'hold', reason: 'no desired profile is on record for this resource' };
  }
  const adapter = getAdapter(desired.engine);
  if (!adapter) {
    _recordTransition(resourceId, { transition: 'refused', control: null, detail: { reason: 'UNSUPPORTED_ENGINE', engine: desired.engine } }, deps);
    return { ok: false, state: 'hold', reason: `no control adapter is registered for engine "${desired.engine}"` };
  }
  if (!stillValid()) return supersededRefusal();

  let observed = await adapter.observeActiveProfile(session, deps);
  // `deps.requireClear === true` (PRR-A Round 4, #2598): never trust a
  // match found BEFORE any control ran — a live switch's desired model can
  // coincide with stale pre-switch evidence. Skip straight to the control
  // loop so `clear` always runs.
  if (!deps.requireClear && _matches(observed, desired)) {
    _recordTransition(resourceId, { transition: 'verified', control: null, detail: { observed } }, deps);
    return { ok: true, state: 'verified', observed };
  }

  if (observed === null && deps.onlyMutateOnMismatch === true) {
    _recordTransition(resourceId, { transition: 'refused', control: null, detail: { reason: 'UNOBSERVED' } }, deps);
    return { ok: false, state: 'hold', reason: 'active profile could not be observed yet', unobserved: true, observed: null };
  }

  let clearApplied = false;
  let clearAppliedAtMs = NaN;
  for (const control of CONTROL_ORDER) {
    if (!adapter.supports(control)) continue;
    if (!stillValid()) return supersededRefusal();

    if (control === 'clear') {
      const checkpoint = getCheckpoint(resourceId);
      const maxAgeMs = deps.checkpointMaxAgeMs || DEFAULT_CHECKPOINT_MAX_AGE_MS;
      const now = (deps.now || Date.now)();
      const verdict = _checkpointVerdict(checkpoint, deps.currentGeneration, maxAgeMs, now);
      if (!verdict.ok) {
        _recordTransition(resourceId, { transition: 'refused', control, detail: { reason: verdict.reason } }, deps);
        // `requireClear` refuses immediately rather than continuing on to
        // `explicitModel`/`effortMode` without ever having cleared — a
        // live switch that cannot clear has not switched, however the
        // other controls land.
        if (deps.requireClear === true) {
          return { ok: false, state: 'hold', reason: `/clear is required for this reconciliation but was refused: ${verdict.reason}` };
        }
        continue;
      }
      _recordTransition(resourceId, { transition: 'requested', control, detail: {} }, deps);
      // Consumed by a clear that succeeds: the checkpoint said "safe to clear ONCE",
      // not "safe to clear for as long as it stays within its age window" — a
      // second /clear against the same resource needs a fresh checkpoint,
      // even if the first one hasn't gone stale yet (PRR-A finding 3). Taken
      // before the send, which others run beside, and given back if it fails.
      _checkpoints.delete(resourceId);
      try {
        await adapter.issueClear(session, deps);
        clearApplied = true;
        // Stamped AFTER `issueClear` resolves (PRR-A Round 6 WARNING,
        // #2598), not from `now` above (captured before the checkpoint
        // verdict check and the await) — `issueClear` can itself take real
        // time (a tmux round-trip), and `minRecordTimestampMs` exists
        // specifically to exclude evidence from BEFORE the clear actually
        // ran; anchoring it to a timestamp taken before the clear even
        // started would let evidence written DURING that gap slip through
        // as if it postdated the clear.
        clearAppliedAtMs = (deps.now || Date.now)();
        _recordTransition(resourceId, { transition: 'applied', control, detail: {} }, deps);
      } catch (err) {
        if (!_checkpoints.has(resourceId)) _checkpoints.set(resourceId, checkpoint);
        _recordTransition(resourceId, { transition: 'refused', control, detail: { reason: 'ADAPTER_ERROR', error: err.message } }, deps);
        if (deps.requireClear === true) {
          return { ok: false, state: 'hold', reason: `/clear is required for this reconciliation but the adapter failed: ${err.message}` };
        }
      }
      continue;
    }

    if (control === 'explicitModel') {
      if (!desired.model) continue;
      _recordTransition(resourceId, { transition: 'requested', control, detail: { model: desired.model } }, deps);
      try {
        await adapter.issueModel(session, desired.model, deps);
        _recordTransition(resourceId, { transition: 'applied', control, detail: { model: desired.model } }, deps);
      } catch (err) {
        _recordTransition(resourceId, { transition: 'refused', control, detail: { reason: 'ADAPTER_ERROR', error: err.message } }, deps);
      }
      continue;
    }

    // effortMode
    if (!desired.effort && !desired.mode) continue;
    _recordTransition(resourceId, { transition: 'requested', control, detail: { effort: desired.effort, mode: desired.mode } }, deps);
    try {
      await adapter.issueEffortMode(session, { effort: desired.effort, mode: desired.mode }, deps);
      _recordTransition(resourceId, { transition: 'applied', control, detail: { effort: desired.effort, mode: desired.mode } }, deps);
    } catch (err) {
      _recordTransition(resourceId, { transition: 'refused', control, detail: { reason: 'ADAPTER_ERROR', error: err.message } }, deps);
    }
  }

  // The adapter never even offered a `clear` control (`supports('clear')`
  // false) — `requireClear` cannot have been satisfied by anything above.
  if (deps.requireClear === true && !clearApplied) {
    _recordTransition(resourceId, { transition: 'refused', control: null, detail: { reason: 'CLEAR_REQUIRED_NOT_APPLIED' } }, deps);
    return { ok: false, state: 'hold', reason: '/clear is required for this reconciliation but was never applied' };
  }

  // Recency-scoped (PRR-A Round 4, #2598): once `/clear` actually ran, only
  // evidence written AT OR AFTER that instant can confirm the switch — see
  // `_readClaudeActiveModel`/`_readCodexActiveModel`'s `minRecordTimestampMs`.
  // Without it, the file's own LAST-mentioned model (possibly from before
  // this clear, if nothing has prompted the engine since) could coincide
  // with `desired` and pass as confirmation of a switch that never actually
  // happened.
  const postClearDeps = clearApplied ? { ...deps, minRecordTimestampMs: clearAppliedAtMs } : deps;
  // Bounded async poll (PRR-A Round 5, #2598): `tmux.sendKeysAsync` settles the
  // instant it delivers the keystrokes, before the CLI has necessarily
  // flushed its own record to disk — and at a clean chunk boundary no new
  // assistant WORK TURN runs at all, so a single immediate re-observation
  // can race the write it is checking for. Retried on a short interval,
  // bounded so a genuine mismatch still fails in well under a second
  // rather than hanging. `deps.sleep` is the real timer by default; a test
  // overrides it to drive the loop without real wall-clock delay.
  //
  // Opt-in, not a new default for every caller: `maxAttempts` defaults to
  // `1` (one observation, zero retries — this function's own prior
  // behavior, unchanged) unless the caller supplies
  // `postControlPollAttempts` itself. #2188's own post-launch verification,
  // and the great majority of this function's own direct unit tests, never
  // had this race (a fresh launch's first observation already waits on the
  // engine's own startup, and most tests observe a FIXED fake value that
  // retrying can never change) — defaulting the retry budget to real
  // wall-clock delay for every one of them would have made the whole
  // reconciler slower for a race that is specific to one caller
  // (`lib/model-switch.js`'s same-provider live switch, which supplies its
  // own non-default budget explicitly).
  const maxAttempts = Number.isFinite(deps.postControlPollAttempts) ? deps.postControlPollAttempts : 1;
  const intervalMs = Number.isFinite(deps.postControlPollMs) ? deps.postControlPollMs : 50;
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!stillValid()) return supersededRefusal();
    observed = await adapter.observeActiveProfile(session, postClearDeps);
    if (_matches(observed, desired)) {
      _recordTransition(resourceId, { transition: 'verified', control: null, detail: { observed, pollAttempt: attempt } }, deps);
      return { ok: true, state: 'verified', observed };
    }
    if (attempt < maxAttempts - 1) await sleep(intervalMs);
  }

  _recordTransition(resourceId, { transition: 'refused', control: null, detail: { reason: 'STILL_MISMATCHED', observed } }, deps);
  return { ok: false, state: 'hold', reason: 'the observed profile still did not match after reconciliation', observed };
}

/**
 * Re-check an engine resource's active profile right now, with no control
 * issued (#3257): a Codex launch that stayed `unobserved` through every
 * launch-time retry — no `rollout-*.jsonl` file existed yet within that
 * window, or this process restarted and lost the in-memory record of a
 * reconciliation that already ran — is never asked again on its own.
 * Something has to ask; this is that ask, for a caller (`_modelAdmissionBlock`
 * in `lib/sessions.js`) that only has the durable `session.model-launch-verified`
 * row to go on, not a live `resourceId`'s original `deps`.
 *
 * Codex's own adapter cannot issue a control (`CODEX_ADAPTER.supports()` is
 * false for all three), so there is nothing to retry beyond re-reading the
 * trusted source — this never calls `reconcile`/`issueClear`/`issueModel`,
 * only `_readCodexActiveModel`. On a match it sets admission state
 * `'verified'` directly, the same effect a successful `reconcile` has.
 * @param {string} resourceId
 * @param {string} engineId - Only `'codex'` can ever match; anything else
 *   returns `{ok: false}` outright (the Claude/Claude-shaped adapters are
 *   never left `unobserved` this way — they always have a control to retry).
 * @param {string} model - The model this launch actually wanted verified.
 * @param {object} deps - `projectPath`, `startedAtMs` (and anything else
 *   `_readCodexActiveModel` reads), re-derived fresh by the caller.
 * @returns {{ok: boolean, observed: ({engine: string, model: string}|null)}}
 */
function recheckUnobservedModel(resourceId, engineId, model, deps = {}) {
  if (!canRecheckUnobserved(engineId)) return { ok: false, observed: null };
  // Claude (#3578): the same read-only re-read of the engine's own out-of-band
  // record, through `_readClaudeActiveModel` with every one of its fail-closed
  // rules intact (both `projectPath` and a finite `startedAtMs` required; a
  // predecessor transcript whose first timestamp predates this launch is
  // skipped; the second-aligned ambiguity rule still answers `null`). A
  // launch that timed out UNOBSERVED because no assistant turn had run yet
  // verifies the moment one exists -- the `minRecordTimestampMs` floor keeps
  // a pre-launch row from ever supplying the model. Never issues `/model` or
  // `/clear`: a recheck observes; it does not steer.
  const observed = engineId === 'claude'
    ? _readClaudeActiveModel({ ...deps, minRecordTimestampMs: Number.isFinite(deps.minRecordTimestampMs) ? deps.minRecordTimestampMs : deps.startedAtMs })
    : _readCodexActiveModel(deps);
  const ok = Boolean(observed && observed.model === model);
  if (ok) _admissionState.set(resourceId, 'verified');
  return { ok, observed };
}

/**
 * The engines whose UNOBSERVED launch verification can be re-read later from
 * the engine's own out-of-band record with no control issued (#3257 codex,
 * #3578 claude). Every other engine either has no structured record to
 * re-read or is never left `unobserved` by its adapter in the first place.
 * @type {ReadonlyArray<string>}
 */
const RECHECKABLE_ENGINES = Object.freeze(['codex', 'claude']);

/**
 * Whether {@link recheckUnobservedModel} can do anything for an engine.
 * The one predicate `lib/sessions.js#_recheckModelAdmission` and the
 * reconciler share, so the admission gate can never ask for a recheck this
 * module cannot perform, nor refuse one it can.
 * @param {string} engineId
 * @returns {boolean}
 */
function canRecheckUnobserved(engineId) {
  return RECHECKABLE_ENGINES.includes(engineId);
}

/**
 * Retired (PRR-A, round 5 on PR #2757): UNCONDITIONALLY returns `null`, kept
 * exported only so a spoof regression test can call it directly.
 *
 * Four rounds of review tried to make raw `tmux.capturePane` text trustworthy
 * — a trailing-line window, a separator boundary, a strict line allowlist,
 * rejecting multiple matches — and round 5's finding is the one that actually
 * ends the chase: NONE of that can ever work, because the pane is not an
 * authenticated channel. Every byte in it, including anything that looks
 * exactly like a real status line, can originate from untrusted model or
 * transcript output. `['────', 'Model: desired-model', '>']` passes every
 * rule the last four rounds added and is still just a forged line an
 * adversary (or an unlucky echo) typed. The fix is not a cleverer parser; it
 * is reading the engine's own OUT-OF-BAND session record instead — see
 * `_readCodexActiveModel` / `_readClaudeActiveModel` and
 * `_observeViaTrustedSource`, which is what every adapter's
 * `observeActiveProfile` calls now.
 * @param {string[]} lines - Captured pane lines, most recent last. Unused;
 *   kept as a parameter so the frozen signature still documents what this
 *   used to read.
 * @returns {null}
 */
// eslint-disable-next-line no-unused-vars
function _defaultParseActiveModel(lines) {
  return null;
}

/** How many files' (or sessions') worth of reading is remembered before starting over. */
const REMEMBERED_MAX = 10_000;

/** What a session file's first records say. `path -> {ino, size, head}`. */
const _heads = new Map();

/** What a session file's newest records say, until the file changes. `path -> {ino, size, mtimeMs, since, tail}`. */
const _tails = new Map();

/** Looks for a session's transcript outside its project's own folder. `session -> {folder, searched, rootMtimeMs, heldUntil}`. */
const _looksElsewhere = new Map();

/** The longest one such look may hold the server. */
const ELSEWHERE_BUDGET_MS = 200;

/** How long "it is nowhere else either" stands: one refresh interval of the per-session usage readings. */
const ELSEWHERE_HOLD_MS = 5000;

/**
 * Store `value` under `key`, emptying a map that has grown past
 * {@link REMEMBERED_MAX} first: everything in it can be read again.
 * @template T
 * @param {Map<string, T>} map
 * @param {string} key
 * @param {T} value
 * @returns {T} `value`.
 */
function _remember(map, key, value) {
  if (map.size >= REMEMBERED_MAX && !map.has(key)) map.clear();
  map.set(key, value);
  return value;
}

/**
 * The entries under `root` that `wanted` picks, each with what `stat` says of
 * it now. Returns `[]` (never throws) for a root that does not exist or cannot
 * be read — a missing session directory is "nothing to read," not a crash.
 * @param {string} root
 * @param {(entry: object) => boolean} wanted
 * @param {boolean} [recursive] - Go below `root`'s own entries.
 * @returns {{path: string, mtimeMs: number, size: number, ino: number}[]}
 */
function _entriesUnder(root, wanted, recursive = false) {
  let entries;
  try {
    entries = fs.readdirSync(root, { recursive, withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!wanted(entry)) continue;
    const full = path.join(entry.parentPath || entry.path || root, entry.name);
    try {
      const { mtimeMs, size, ino } = fs.statSync(full);
      out.push({ path: full, mtimeMs, size, ino });
    } catch { /* an entry that vanished between readdir and stat is nothing to read */ }
  }
  return out;
}

/**
 * What a session file's first records say. An engine only ever adds to the end
 * of these files, so once the first records are all there they are never read
 * again (#4035); before that, only when the file has grown.
 * @param {{path: string, size: number, ino: number}} file
 * @param {(filePath: string) => {complete: boolean}} readHead
 * @returns {object} What `readHead` answered.
 */
function _headOf(file, readHead) {
  const known = _heads.get(file.path);
  if (known && known.ino === file.ino && (known.head.complete ? known.size <= file.size : known.size === file.size)) {
    return known.head;
  }
  return _remember(_heads, file.path, { ino: file.ino, size: file.size, head: readHead(file.path) }).head;
}

/**
 * What a session file's newest records say, read again only once the file has
 * changed (#4035).
 * @param {{path: string, mtimeMs: number, size: number, ino: number}} file
 * @param {number|undefined} since - Passed to `readTail`; a different one is a different question.
 * @param {(filePath: string, since: (number|undefined)) => *} readTail
 * @returns {*} What `readTail` answered.
 */
function _tailOf(file, since, readTail) {
  const known = _tails.get(file.path);
  if (known && known.ino === file.ino && known.size === file.size && known.mtimeMs === file.mtimeMs && Object.is(known.since, since)) {
    return known.tail;
  }
  const { ino, size, mtimeMs } = file;
  return _remember(_tails, file.path, { ino, size, mtimeMs, since, tail: readTail(file.path, since) }).tail;
}

/**
 * The time a record says it was written.
 * @param {object} record
 * @returns {number} `NaN` when it names none.
 */
function _recordMs(record) {
  return typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
}

/**
 * Whether a record is recent enough to say which model is active. With no
 * `since`, every record is.
 * @param {object} record
 * @param {number|undefined} since
 * @returns {boolean}
 */
function _countsSince(record, since) {
  return !Number.isFinite(since) || _recordMs(record) >= since;
}

/**
 * Whether these records already begin before `since`, so that no earlier one
 * in the file could count.
 * @param {object[]} records - Oldest first.
 * @param {number|undefined} since
 * @returns {boolean}
 */
function _beginBefore(records, since) {
  const first = records.find((record) => Number.isFinite(_recordMs(record)));
  return first !== undefined && _recordMs(first) < since;
}

/**
 * Parse a launch-adjacent timestamp into milliseconds, treating a bare
 * SQLite UTC string as UTC regardless of host `TZ` (PRR-A round 7 on PR
 * #2757). `sessions.started_at` is written by SQLite's `datetime('now')`,
 * which has NO timezone suffix (`'2026-10-31 19:00:00'`) and is always UTC —
 * but plain `Date.parse` on a string shaped like that parses it as LOCAL
 * time. On `TZ=America/Los_Angeles` that turned a `19:00:00` UTC write into
 * a `02:00:00Z` READ, 7 hours in the future, which made every genuine
 * structured record written moments later look like it predated the launch
 * and get rejected by the fail-closed check both readers below now have.
 * @param {number|string|null|undefined} value - A ms epoch number (returned as-is); a bare SQLite UTC string (`'YYYY-MM-DD HH:MM:SS[.sss]'`, normalized to UTC before parsing); or any other string (parsed as `Date.parse` already would — an ISO string carrying its own `Z`/offset is unaffected).
 * @returns {number} `NaN` for anything that doesn't parse — every caller here already treats a non-finite `startedAtMs` as "fail closed."
 */
function parseLaunchTimestampMs(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return Date.parse(`${value.replace(' ', 'T')}Z`);
  }
  return Date.parse(value);
}

/**
 * Whether `id` is in `excludeSessionIds`, which may be a `Set`, a plain
 * array, or `null`/`undefined` (nothing excluded).
 * @param {Set<string>|string[]|null|undefined} excludeSessionIds
 * @param {string|null} id
 * @returns {boolean}
 */
function _idExcluded(excludeSessionIds, id) {
  if (!excludeSessionIds || !id) return false;
  if (typeof excludeSessionIds.has === 'function') return excludeSessionIds.has(id);
  if (Array.isArray(excludeSessionIds)) return excludeSessionIds.includes(id);
  return false;
}

/**
 * Codex's own folder.
 * @param {object} deps - `codexHome` (test seam), else `$CODEX_HOME`, else `~/.codex`.
 * @returns {string}
 */
function _codexHome(deps) {
  return deps.codexHome || (deps.env && deps.env.CODEX_HOME) || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

/**
 * Every rollout file under Codex's `sessions` folder, whatever it files them by.
 * @param {string} home
 * @returns {{path: string, mtimeMs: number, size: number, ino: number}[]}
 */
function _codexRollouts(home) {
  return _entriesUnder(path.join(home, 'sessions'),
    (entry) => entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl'), true);
}

/**
 * Whose rollout file this is, from its first `session_meta` record. A forked
 * session's file goes on to repeat its parent's, which is why the first one is
 * the file's own.
 * @param {string} filePath
 * @returns {{id: (string|null), cwd: (string|null), startedMs: number, complete: boolean}}
 */
function _codexHead(filePath) {
  const head = { id: null, cwd: null, startedMs: NaN, complete: false };
  scanFromStart(filePath, (record) => {
    if (record.type !== 'session_meta' || !record.payload) return false;
    const { id, cwd, timestamp } = record.payload;
    if (typeof id === 'string') head.id = id;
    if (typeof cwd === 'string') head.cwd = cwd;
    head.startedMs = Date.parse(timestamp || record.timestamp);
    head.complete = true;
    return true;
  });
  return head;
}

/**
 * The folder Claude Code keeps its transcripts in, one folder per project.
 * @param {object} deps - `claudeHome` (test seam), else `$CLAUDE_CONFIG_DIR`, else `~/.claude`.
 * @returns {string}
 */
function _claudeProjectsRoot(deps) {
  const home = deps.claudeHome || (deps.env && deps.env.CLAUDE_CONFIG_DIR) || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(home, 'projects');
}

/**
 * The project folders under {@link _claudeProjectsRoot}.
 * @param {string} root
 * @returns {{path: string, mtimeMs: number}[]}
 */
function _claudeFolders(root) {
  return _entriesUnder(root, (entry) => entry.isDirectory());
}

/**
 * The transcripts in one project folder, each one a session's own.
 *
 * A subagent's transcript is never a session, neither to the reader nor to the
 * launch snapshot. Its records name the project's folder and the session that
 * started it, but it may run another model, and no launch could be mistaken
 * for it. Claude Code keeps them at `<session>/subagents/agent-<id>.jsonl`, so
 * a file in a folder of that name, or with a name of that form, is not listed.
 * @param {string} folder
 * @returns {{path: string, mtimeMs: number, size: number, ino: number}[]}
 */
function _claudeTranscripts(folder) {
  if (path.basename(folder) === 'subagents') return [];
  return _entriesUnder(folder, (entry) => entry.isFile() && entry.name.endsWith('.jsonl') && !entry.name.startsWith('agent-'));
}

/**
 * The Claude session a transcript belongs to: its file name.
 * @param {{path: string}} file
 * @returns {string}
 */
function _claudeSessionId(file) {
  return path.basename(file.path, '.jsonl');
}

/**
 * Where and when a Claude transcript begins: the first folder and the first
 * time its records name. The very first line usually names neither.
 * @param {string} filePath
 * @returns {{cwd: (string|null), startedMs: number, complete: boolean}}
 */
function _claudeHead(filePath) {
  const head = { cwd: null, startedMs: NaN, complete: false };
  scanFromStart(filePath, (record) => {
    if (head.cwd === null && typeof record.cwd === 'string') head.cwd = record.cwd;
    if (!Number.isFinite(head.startedMs)) head.startedMs = _recordMs(record);
    head.complete = head.cwd !== null && Number.isFinite(head.startedMs);
    return head.complete;
  });
  return head;
}

/**
 * The work both snapshot variants share, one step per file or database row:
 * the session id it holds when that session is this project's, else `null`.
 *
 * Claude's folder names cannot narrow this down to the project's own folder.
 * One project's history can be split between that folder and another (an older
 * Claude Code named them differently), and an id that is missing here is one
 * the new launch could take for its own. So every folder's transcripts are
 * asked, but only for their first records, and each only once (#4035).
 * @param {string} projectPath
 * @param {string} engineId
 * @param {object} deps
 * @yields {string|null}
 */
function* _existingSessionIds(projectPath, engineId, deps) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return;
  if (engineId === 'codex') {
    const home = _codexHome(deps);
    for (const file of _codexRollouts(home)) {
      const head = _headOf(file, _codexHead);
      yield head.cwd === projectPath ? head.id : null;
    }
    // #3456: Codex v0.156.1+ also (or instead) records threads in
    // `state_*.sqlite` — a snapshot of the rollout files alone would miss a
    // pre-existing thread entirely and let `_readCodexActiveModelFromSqlite`
    // mistake it for one this launch created.
    for (const dbPath of _findCodexStateDbs(home)) {
      for (const row of _readCodexThreadRows(dbPath)) {
        yield row && row.cwd === projectPath ? row.id : null;
      }
    }
  } else if (engineId === 'claude') {
    for (const folder of _claudeFolders(_claudeProjectsRoot(deps))) {
      for (const file of _claudeTranscripts(folder.path)) {
        yield _headOf(file, _claudeHead).cwd === projectPath ? _claudeSessionId(file) : null;
      }
    }
  } else if (engineId === 'antigravity') {
    // #3440: a pre-existing conversation for this project must never be
    // mistaken by `_readAntigravityActiveModel` for one THIS launch created.
    for (const row of _readAntigravityConversationSummaries(_antigravityHome(deps))) {
      yield row && _antigravityWorkspaceMatches(row.workspace_uris, projectPath) ? row.conversation_id : null;
    }
  }
}

/**
 * The structured session identifiers already on disk for
 * `(projectPath, engineId)` BEFORE a new engine process starts (#2757) — a
 * codex rollout file's `session_meta.payload.id`, or a claude transcript
 * file's own basename (`<id>.jsonl`). Snapshotting this immediately before
 * the new engine process spawns is what lets
 * `_readCodexActiveModel`/`_readClaudeActiveModel` exclude every PRE-EXISTING
 * file by identity, which matters because SQLite's `started_at` is only
 * second-resolution: a same-second rapid relaunch (the old session wrote its
 * own record a few hundred ms into the same clock second a brand-new launch
 * starts in) cannot be told apart by timestamp alone.
 * @param {string} projectPath
 * @param {string} engineId - `'codex'`, `'claude'` or `'antigravity'`; any other engine returns an empty set (nothing to snapshot).
 * @param {object} [deps] - `codexHome`/`claudeHome`/`antigravityHome` (test seams), same lookup the readers use.
 * @returns {Set<string>} Session ids already present. Empty when the engine has no structured reader, `projectPath` is missing, or reading the directory fails.
 */
function snapshotExistingSessionIds(projectPath, engineId, deps = {}) {
  return new Set([..._existingSessionIds(projectPath, engineId, deps)].filter(Boolean));
}

/**
 * {@link snapshotExistingSessionIds}, giving the event loop a turn every 20
 * files (#3216). `launchSessionAsync`'s deferred launch uses it, so a machine
 * with a long session history stays responsive while a session starts.
 * @param {string} projectPath
 * @param {string} engineId
 * @param {object} [deps]
 * @returns {Promise<Set<string>>}
 */
async function snapshotExistingSessionIdsAsync(projectPath, engineId, deps = {}) {
  const ids = new Set();
  let steps = 0;
  for (const id of _existingSessionIds(projectPath, engineId, deps)) {
    if (id) ids.add(id);
    steps += 1;
    if (steps % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  return ids;
}

/**
 * Codex v0.156.1+ state databases under `codexHome`, matching `state_*.sqlite`
 * (`state_5.sqlite` is the current name as of #3456; the glob tolerates a
 * future rename with no code change), mtime-newest-first so a stale leftover
 * database never shadows the one Codex is actually writing. Returns `[]`
 * (never throws) for a `codexHome` that does not exist or cannot be read —
 * an older Codex install with no state database at all is "nothing to
 * read," the same contract {@link _entriesUnder} already has.
 * @param {string} home
 * @returns {string[]}
 */
function _findCodexStateDbs(home) {
  let entries;
  try {
    entries = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile || !entry.isFile()) continue;
    if (!/^state_.*\.sqlite$/.test(entry.name)) continue;
    const full = path.join(home, entry.name);
    try {
      out.push({ path: full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch { /* vanished between readdir and stat */ }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.map((e) => e.path);
}

/**
 * Every row of `dbPath`'s `threads` table (`id`, `cwd`, `model`, `created_at`,
 * `updated_at`), opened read-only. Returns `[]` (never throws) when the file
 * cannot be opened (missing, locked, not a database) or has no `threads`
 * table yet — this reader is read-only on a database Codex itself owns and
 * actively writes, so any failure to read it is "nothing observed," never
 * this module's error to raise.
 * @param {string} dbPath
 * @returns {{id: string, cwd: string, model: string|null, created_at: number, updated_at: number}[]}
 */
function _readCodexThreadRows(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(dbPath, { readonly: true });
  } catch {
    return [];
  }
  try {
    return db.prepare('SELECT id, cwd, model, created_at, updated_at FROM threads').all();
  } catch {
    return [];
  } finally {
    try { db.close(); } catch { /* already unusable */ }
  }
}

/**
 * Normalize a Codex `threads.created_at`/`updated_at` column to epoch
 * milliseconds. The live row confirmed for #3456 stores Unix SECONDS
 * (`1796089328`, 10 digits) — a value already at or past the millisecond
 * range (`>= 1e12`) is treated as already-ms, so this does not double-convert
 * if a future Codex version switches units.
 * @param {number} value
 * @returns {number} `NaN` for anything that isn't a finite number.
 */
function _codexThreadTimestampMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return NaN;
  return value >= 1e12 ? value : value * 1000;
}

/**
 * The active model Codex v0.156.1+ itself recorded for a project, read from
 * its own `CODEX_HOME/state_*.sqlite` `threads` table (#3456) — never from
 * pane text. Starting 2026-11-30, Codex moved session persistence from
 * `rollout-*.jsonl` files into this table; {@link _readCodexActiveModel}
 * tries this reader FIRST and falls back to
 * {@link _readCodexActiveModelFromJsonl} only when no state database exists
 * or nothing in it matches, so an older Codex install with no `state_*.sqlite`
 * sees zero behavior change.
 *
 * Same fail-closed contract as the jsonl reader, mirrored guard for guard: a
 * candidate row must have `cwd === deps.projectPath` and at least one of
 * `created_at`/`updated_at` (normalized to ms by {@link _codexThreadTimestampMs})
 * `>= deps.startedAtMs` — a thread this launch created, or one an earlier
 * process only just finished its first turn on. A row whose `id` is in
 * `deps.excludeSessionIds` is skipped outright (a pre-existing thread this
 * launch did not create). When `deps.engineSessionId` is given, only a row
 * with that exact `id` can match. With no disambiguator, more than one
 * distinct model among the matches, or a `deps.startedAtMs` landing in the
 * same second-resolution window a Unix-seconds column cannot rule out, makes
 * the read ambiguous and this returns `null` rather than guess.
 * @param {object} deps - Same shape as {@link _readCodexActiveModel}.
 * @returns {{engine: 'codex', model: string}|null}
 */
function _readCodexActiveModelFromSqlite(deps) {
  const dbPaths = _findCodexStateDbs(_codexHome(deps));
  if (dbPaths.length === 0) return null;

  const matches = [];
  for (const dbPath of dbPaths) {
    for (const row of _readCodexThreadRows(dbPath)) {
      if (!row || row.cwd !== deps.projectPath) continue;
      if (_idExcluded(deps.excludeSessionIds, row.id)) continue;
      if (deps.engineSessionId && row.id !== deps.engineSessionId) continue;
      const createdMs = _codexThreadTimestampMs(row.created_at);
      const updatedMs = _codexThreadTimestampMs(row.updated_at);
      const newestMs = Math.max(
        Number.isFinite(createdMs) ? createdMs : -Infinity,
        Number.isFinite(updatedMs) ? updatedMs : -Infinity
      );
      if (!Number.isFinite(newestMs) || newestMs < deps.startedAtMs) continue;
      const noDisambiguator = !deps.engineSessionId && deps.excludeSessionIds == null;
      if (noDisambiguator && deps.startedAtMs % 1000 === 0 && newestMs < deps.startedAtMs + 1000) {
        return null;
      }
      if (typeof row.model !== 'string' || !row.model.trim()) continue;
      matches.push(row.model);
      if (deps.engineSessionId) break;
    }
    if (deps.engineSessionId && matches.length) break;
  }
  if (matches.length === 0) return null;
  if (!deps.engineSessionId && new Set(matches).size > 1) return null;
  return { engine: 'codex', model: matches[0] };
}

/**
 * The active model Codex itself recorded for a project (#3456): tries
 * {@link _readCodexActiveModelFromSqlite} (Codex v0.156.1+'s own `threads`
 * table) first, falling back to {@link _readCodexActiveModelFromJsonl} (older
 * installs, or a launch whose thread row has not appeared yet) only when the
 * SQLite reader found nothing. Fails CLOSED unless BOTH `deps.projectPath`
 * (a non-empty string) and `deps.startedAtMs` (a finite number) are given —
 * neither reader has anything to bind its read to THIS launch without them.
 * @param {object} [deps] - `codexHome` (overrides `$CODEX_HOME`, default
 *   `~/.codex`), `projectPath`, `startedAtMs`, `engineSessionId`,
 *   `excludeSessionIds` (`Set`/array of session/thread ids to skip
 *   outright), `minRecordTimestampMs` (jsonl reader only — see
 *   {@link _readCodexActiveModelFromJsonl}).
 * @returns {{engine: 'codex', model: string}|null}
 */
function _readCodexActiveModel(deps = {}) {
  if (typeof deps.projectPath !== 'string' || !deps.projectPath.trim() || !Number.isFinite(deps.startedAtMs)) {
    return null;
  }
  return _readCodexActiveModelFromSqlite(deps) || _readCodexActiveModelFromJsonl(deps);
}

/**
 * The model a rollout file names last, read from the file's end (#4035).
 * @param {string} filePath
 * @param {number|undefined} since - Only a record written at or after this can name it.
 * @returns {string|null}
 */
function _codexTail(filePath, since) {
  const latest = (records) => records.findLast((record) => record.payload && typeof record.payload.model === 'string'
    && record.payload.model.trim() && _countsSince(record, since));
  const { records } = readFromEnd(filePath, (seen) => latest(seen) !== undefined || _beginBefore(seen, since));
  const record = latest(records);
  return record ? record.payload.model : null;
}

/**
 * The active model Codex itself recorded for a project, read from its own
 * `CODEX_HOME/sessions/**\/rollout-*.jsonl` files (#2757) — never from pane
 * text. Each rollout file's first `session_meta` record names the session's
 * `cwd` and its own `id`/`timestamp`; `turn_context` records carry the model
 * in effect for each turn, and the latest one wins. Only those two ends of a
 * file are read (#4035): it grows with the session, past a hundred megabytes.
 * Kept as the fallback for an older Codex install with no `state_*.sqlite`
 * (#3456) — see {@link _readCodexActiveModel}.
 *
 * Fails CLOSED unless BOTH `deps.projectPath` (a non-empty string) and
 * `deps.startedAtMs` (a finite number) are given — without them there is
 * nothing to bind the read to THIS launch, and an earlier session's own
 * leftover rollout file would otherwise be indistinguishable from the current
 * one. Given both, a candidate file must clear every one of: its own
 * `mtimeMs >= startedAtMs` (no slack — a file last written before this launch
 * even started cannot be its record); `payload.cwd === deps.projectPath`; a
 * `session_meta` timestamp (`payload.timestamp`) `>= startedAtMs` (an earlier
 * session's file touched moments before a rapid relaunch still carries its
 * OWN, earlier timestamp); and, when `deps.engineSessionId` is given, a
 * `payload.id` that matches it exactly. Files are read newest-mtime first.
 * With no `engineSessionId` to disambiguate, every file that clears every
 * check is collected before deciding — if more than one does and they
 * disagree on the model, the read is ambiguous and this returns `null` rather
 * than guess which is current.
 *
 * Two more checks: a `payload.id` in `deps.excludeSessionIds` is skipped
 * outright — this is how a rapid same-project relaunch excludes the PREVIOUS
 * session's own rollout file by identity rather than by timestamp, which
 * matters because `deps.startedAtMs` can be no finer than SQLite's
 * second-resolution `started_at` column (see `parseLaunchTimestampMs`). And
 * when `deps.startedAtMs` is exactly second-aligned (`% 1000 === 0` — the
 * signal that it came from that low-resolution fallback rather than a precise
 * pre-spawn capture) AND neither `deps.engineSessionId` nor
 * `deps.excludeSessionIds` was supplied at all to disambiguate, a candidate
 * whose own timestamp falls in that same one-second window
 * `[startedAtMs, startedAtMs + 1000)` makes the whole read ambiguous (a
 * same-second prior session cannot be ruled out) and this returns `null`
 * rather than risk picking the wrong file.
 * @param {object} [deps] - `codexHome` (overrides `$CODEX_HOME`, default `~/.codex`), `projectPath`, `startedAtMs`, `engineSessionId`, `excludeSessionIds` (`Set`/array of session ids to skip outright), `minRecordTimestampMs` (#2598: when given, only a record whose OWN timestamp is `>= minRecordTimestampMs` can supply `model` — the file-identity checks above are unaffected, so a session that started earlier can still supply fresh evidence in a later record).
 * @returns {{engine: 'codex', model: string}|null}
 */
function _readCodexActiveModelFromJsonl(deps = {}) {
  if (typeof deps.projectPath !== 'string' || !deps.projectPath.trim() || !Number.isFinite(deps.startedAtMs)) {
    return null;
  }
  const files = _codexRollouts(_codexHome(deps)).filter((file) => file.mtimeMs >= deps.startedAtMs);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const matches = [];
  for (const file of files) {
    const head = _headOf(file, _codexHead);
    if (head.cwd !== deps.projectPath) continue;
    if (!Number.isFinite(head.startedMs) || head.startedMs < deps.startedAtMs) continue;
    if (_idExcluded(deps.excludeSessionIds, head.id)) continue;
    if (deps.engineSessionId && head.id !== deps.engineSessionId) continue;
    const noDisambiguator = !deps.engineSessionId && deps.excludeSessionIds == null;
    if (noDisambiguator && deps.startedAtMs % 1000 === 0 && head.startedMs < deps.startedAtMs + 1000) {
      return null;
    }
    const model = _tailOf(file, deps.minRecordTimestampMs, _codexTail);
    if (!model) continue;
    matches.push(model);
    if (deps.engineSessionId) break;
  }
  if (matches.length === 0) return null;
  if (!deps.engineSessionId && new Set(matches).size > 1) return null;
  return { engine: 'codex', model: matches[0] };
}

/**
 * Whether a transcript is this session's own: not one the launch excluded, its
 * first record in exactly this project's folder, and begun no earlier than the
 * launch. A folder's name cannot say the second (two projects can share one),
 * and a file's mtime cannot say the third: an older session's transcript
 * touched moments before a rapid relaunch still begins when it began.
 * @param {{path: string, mtimeMs: number, size: number, ino: number}} file
 * @param {object} deps - Same shape as {@link _readClaudeActiveModel}.
 * @returns {boolean}
 */
function _isClaudeSessionFile(file, deps) {
  if (file.mtimeMs < deps.startedAtMs || _idExcluded(deps.excludeSessionIds, _claudeSessionId(file))) return false;
  const head = _headOf(file, _claudeHead);
  return head.cwd === deps.projectPath && head.startedMs >= deps.startedAtMs;
}

/**
 * This session's own transcripts in one project folder, newest first. More
 * than one when a `/clear` has started a new one.
 * @param {string} folder
 * @param {object} deps - Same shape as {@link _readClaudeActiveModel}.
 * @returns {{path: string, mtimeMs: number, size: number, ino: number}[]}
 */
function _claudeSessionFilesIn(folder, deps) {
  return _claudeTranscripts(folder)
    .filter((file) => _isClaudeSessionFile(file, deps))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * This session's own transcripts when its project's own folder holds none: the
 * safety net for a folder Claude Code named by another rule.
 *
 * One look goes through every folder a transcript of this session could be in,
 * but holds the server for {@link ELSEWHERE_BUDGET_MS} at most; the next look
 * goes on from there, since first records already read are not read again.
 * After a look that found nothing, only folders that gained or lost a file are
 * looked through, and no sooner than {@link ELSEWHERE_HOLD_MS} later unless a
 * project folder has come or gone. So a session with no transcript costs next
 * to nothing, and one whose transcript is late is still found (#4035).
 * @param {string} root
 * @param {string} own - The project's own folder, already looked through.
 * @param {object} deps - Same shape as {@link _readClaudeActiveModel}.
 * @returns {{path: string, mtimeMs: number, size: number, ino: number}[]}
 */
function _claudeSessionFilesElsewhere(root, own, deps) {
  const session = [root, deps.projectPath, deps.startedAtMs].join('\n');
  const look = _looksElsewhere.get(session)
    || _remember(_looksElsewhere, session, { folder: null, searched: new Map(), rootMtimeMs: NaN, heldUntil: 0 });
  if (look.folder) {
    const files = _claudeSessionFilesIn(look.folder, deps);
    if (files.length > 0) return files;
    look.folder = null; // it holds none any more, so look again
  }
  const begunAt = performance.now();
  let rootMtimeMs;
  try {
    rootMtimeMs = fs.statSync(root).mtimeMs;
  } catch {
    return []; // no transcripts at all
  }
  if (begunAt < look.heldUntil && rootMtimeMs === look.rootMtimeMs) return [];
  for (const folder of _claudeFolders(root)) {
    // The session's own transcript came after its launch, and with it a new mtime for the folder.
    if (folder.path === own || folder.mtimeMs < deps.startedAtMs || look.searched.get(folder.path) === folder.mtimeMs) continue;
    let settled = true;
    for (const file of _claudeTranscripts(folder.path)) {
      if (performance.now() - begunAt > ELSEWHERE_BUDGET_MS) return [];
      if (_isClaudeSessionFile(file, deps)) {
        look.folder = folder.path;
        return _claudeSessionFilesIn(folder.path, deps);
      }
      // A transcript that does not say yet whose it is keeps its folder in the next look.
      if (file.mtimeMs >= deps.startedAtMs && !_headOf(file, _claudeHead).complete) settled = false;
    }
    if (settled) look.searched.set(folder.path, folder.mtimeMs);
  }
  look.rootMtimeMs = rootMtimeMs;
  look.heldUntil = performance.now() + ELSEWHERE_HOLD_MS;
  return [];
}

/**
 * What Claude Code writes as the model of a message it made itself, such as the
 * error that stands in for an answer when a request fails (#4056).
 */
const CLAUDE_OWN_MESSAGE_MODEL = '<synthetic>';

/**
 * The model in effect after a run of Claude transcript records, and whether
 * that is settled or an earlier record could still change it.
 *
 * Two kinds of record name the model: an `assistant` turn's own
 * `message.model`, or the two rows Claude Code writes for a `/model <id>`
 * command, which need no turn at all. Captured from a live Claude Code
 * v2.1.283 on this host (#2598):
 *   ACCEPTED (`/model claude-sonnet-4-6`): both rows `type: "user"`, content
 *   on `message.content`, neither carrying `commandRun`:
 *     request: {"type":"user","uuid":"A","message":{"content":
 *       "<command-name>/model</command-name>
 *       ...<command-args>claude-sonnet-4-6</command-args>"}}
 *     answer:  {"type":"user","parentUuid":"A","message":{"content":
 *       "<local-command-stdout>Set model to `Sonnet 4.6` and saved as your
 *       default for new sessions</local-command-stdout>"}}
 *   REJECTED (`/model bogus-nonexistent-model-xyz`): both rows
 *   `type: "system", subtype: "local_command"`, content on `content`:
 *     request: {"uuid":"B","content":"<command-name>/model</command-name>
 *       ...<command-args>bogus-nonexistent-model-xyz</command-args>"}
 *     answer:  {"parentUuid":"B","content":"<local-command-stdout>Model
 *       'bogus-nonexistent-model-xyz' not found</local-command-stdout>",
 *       "commandRun":{"command":"model","args":"bogus-nonexistent-model-xyz"}}
 * A rejection names the refused id in `commandRun`, so neither that field nor
 * a row's `type` says a switch happened. Only the answer's own text does:
 * `Set model to ` against `Model '...' not found`. Anything else is not
 * treated as applied, whatever id the request named.
 *
 * A message Claude Code made itself says nothing about the model: the one
 * before it stays in effect.
 * @param {object[]} records - Oldest first; the newest of the file.
 * @param {number|undefined} since - Only a record written at or after this can name the model.
 * @param {boolean} whole - Whether these are all the file's records.
 * @returns {{model: (string|null), settled: boolean}}
 */
function _claudeModelIn(records, since, whole) {
  const asked = new Map(); // the id each `/model` request named, by `uuid`; `null` once answered
  let model = null;
  let unnamed = false; // an accepted switch whose request is earlier than these records
  for (const record of records) {
    const message = record.message || {};
    if (record.type === 'assistant' && typeof message.model === 'string' && message.model.trim()) {
      if (message.model !== CLAUDE_OWN_MESSAGE_MODEL && _countsSince(record, since)) {
        model = message.model;
        unnamed = false;
      }
      continue;
    }
    const content = typeof message.content === 'string' ? message.content : record.content;
    if (typeof content !== 'string') continue;
    const request = content.match(/<command-name>\/model<\/command-name>[\s\S]*?<command-args>([^<\s][^<]*?)<\/command-args>/);
    if (request && typeof record.uuid === 'string') {
      asked.set(record.uuid, request[1].trim());
      continue;
    }
    if (typeof record.parentUuid !== 'string') continue;
    const id = asked.get(record.parentUuid);
    if (id) asked.set(record.parentUuid, null);
    if (!/^<local-command-stdout>Set model to\b/.test(content) || !_countsSince(record, since)) continue;
    if (id) {
      model = id;
      unnamed = false;
    } else if (id === undefined && !whole) {
      unnamed = true;
    }
  }
  return { model: unnamed ? null : model, settled: !unnamed && (model !== null || _beginBefore(records, since)) };
}

/**
 * What a transcript's newest records say, read from the file's end (#4035):
 * the model in effect, and the folders and sessions those records name.
 * @param {string} filePath
 * @param {number|undefined} since - Only a record written at or after this can name the model.
 * @returns {{model: (string|null), cwds: string[], sessionIds: string[]}}
 */
function _claudeTail(filePath, since) {
  const { records, whole } = readFromEnd(filePath, (seen) => _claudeModelIn(seen, since, false).settled);
  const named = (key) => [...new Set(records.map((record) => record[key]).filter((value) => typeof value === 'string'))];
  return { model: _claudeModelIn(records, since, whole).model, cwds: named('cwd'), sessionIds: named('sessionId') };
}

/**
 * The active model Claude Code itself recorded for a project, read from its
 * own `CLAUDE_CONFIG_DIR/projects/<folder>/<session>.jsonl` transcripts
 * (#2757) — never from pane text. See {@link _claudeModelIn} for the records
 * that name it.
 *
 * A transcript grows with its session, past a hundred megabytes, and every
 * session on the machine has one. So the reader looks in the project's own
 * folder instead of searching them all, reads only a file's first records
 * (whose it is) and its newest ones (what it says), and does neither again
 * until the file changes (#4035).
 *
 * Fails CLOSED unless BOTH `deps.projectPath` and `deps.startedAtMs` (a finite
 * number) are given, for the same reason as `_readCodexActiveModel`. Given
 * both, a candidate file must clear every one of: `mtimeMs >= startedAtMs` (no
 * slack); a first `cwd` that is exactly `deps.projectPath`, and no `cwd`
 * outside that folder in the records read (a session that works in a
 * subfolder of its project is still this project's); a first timestamp
 * `>= startedAtMs`; and, when `deps.engineSessionId` is given, that id as the
 * file's own basename, or as some record's `sessionId` when no file is named
 * after it. Newest mtime first; the first file that clears every check and
 * names a model wins.
 *
 * Two more checks, mirroring `_readCodexActiveModel`: a file whose own
 * basename is in `deps.excludeSessionIds` is skipped outright (identity-based
 * exclusion of the PREVIOUS session's transcript in a rapid same-project
 * relaunch). And when `deps.startedAtMs` is second-aligned (`% 1000 === 0`)
 * AND neither `deps.engineSessionId` nor `deps.excludeSessionIds` was supplied
 * at all, a candidate whose first timestamp falls in that same one-second
 * window `[startedAtMs, startedAtMs + 1000)` makes the whole read ambiguous
 * and this returns `null`.
 * @param {object} [deps] - `claudeHome` (overrides `$CLAUDE_CONFIG_DIR`, default `~/.claude`), `projectPath`, `startedAtMs`, `engineSessionId`, `excludeSessionIds` (`Set`/array of file basenames to skip outright), `minRecordTimestampMs` (#2598: when given, only a record whose OWN timestamp is `>= minRecordTimestampMs` can supply `model` — the file-identity checks above are unaffected, so a session that started earlier can still supply fresh evidence in a later record).
 * @returns {{engine: 'claude', model: string}|null}
 */
function _readClaudeActiveModel(deps = {}) {
  if (typeof deps.projectPath !== 'string' || !deps.projectPath.trim() || !Number.isFinite(deps.startedAtMs)) {
    return null;
  }
  const root = _claudeProjectsRoot(deps);
  const own = path.join(root, transcript._encodeDir(deps.projectPath));
  let files = _claudeSessionFilesIn(own, deps);
  if (files.length === 0) files = _claudeSessionFilesElsewhere(root, own, deps);
  const named = files.filter((file) => _claudeSessionId(file) === deps.engineSessionId);
  if (named.length > 0) files = named;
  for (const file of files) {
    const tail = _tailOf(file, deps.minRecordTimestampMs, _claudeTail);
    if (tail.cwds.some((cwd) => cwd !== deps.projectPath && !cwd.startsWith(deps.projectPath + path.sep))) continue;
    if (deps.engineSessionId && named.length === 0 && !tail.sessionIds.includes(deps.engineSessionId)) continue;
    const noDisambiguator = !deps.engineSessionId && deps.excludeSessionIds == null;
    if (noDisambiguator && deps.startedAtMs % 1000 === 0 && _headOf(file, _claudeHead).startedMs < deps.startedAtMs + 1000) {
      return null;
    }
    if (tail.model) return { engine: 'claude', model: tail.model };
  }
  return null;
}

/**
 * Read Grok's currently-active model from its own out-of-band session
 * record (#3367/#3369's own model-selection axis), without ever parsing
 * `tmux.capturePane` text.
 *
 * Unlike Codex's flat rollout directory (identity-disambiguated by scanning
 * every file's own `session_meta` for a matching `cwd`/timestamp — see
 * `_readCodexActiveModel`'s own doc comment), Grok keeps a dedicated index,
 * `~/.grok/active_sessions.json` (`[{ session_id, pid, pid_start, cwd,
 * opened_at }]`, live-measured on `grok 1.0.92`/#3367), naming exactly which
 * session owns which `cwd` and when it opened — so identity resolution here
 * is a lookup, not a scan. Once the matching `session_id` is found, its own
 * `~/.grok/sessions/<encodeURIComponent(cwd)>/<session_id>/summary.json`
 * carries `current_model_id`, refreshed by Grok itself as the session runs
 * (unlike the launch-time-only fact TangleClaw itself requested), which is
 * exactly the independent confirmation this module exists to read.
 *
 * @param {object} [deps] - `grokHome` (overrides `$HOME`-relative `~/.grok`,
 *   default via `homedir`), `projectPath`, `startedAtMs`, `engineSessionId`
 *   (skips the index lookup and reads that session directly when known),
 *   `excludeSessionIds` (`Set`/array of session ids to skip outright — same
 *   contract as the Codex/Claude readers), `readFile`/`homedir` (test seams).
 * @returns {{engine: 'grok', model: string}|null}
 */
function _readGrokActiveModel(deps = {}) {
  if (typeof deps.projectPath !== 'string' || !deps.projectPath.trim() || !Number.isFinite(deps.startedAtMs)) {
    return null;
  }
  const readFile = deps.readFile || fs.readFileSync;
  const home = deps.grokHome || path.join((deps.homedir || os.homedir)(), '.grok');

  let sessionId = deps.engineSessionId || null;
  if (!sessionId) {
    let active;
    try {
      active = JSON.parse(readFile(path.join(home, 'active_sessions.json'), 'utf8'));
    } catch {
      return null;
    }
    if (!Array.isArray(active)) return null;
    const candidates = active.filter((row) => row && row.cwd === deps.projectPath
      && typeof row.session_id === 'string'
      && !_idExcluded(deps.excludeSessionIds, row.session_id));
    const opened = candidates
      .map((row) => ({ row, openedAt: Date.parse(row.opened_at) }))
      .filter((c) => Number.isFinite(c.openedAt) && c.openedAt >= deps.startedAtMs);
    if (opened.length === 0) return null;
    // Newest first, same "ambiguous beats wrong" discipline the Codex
    // reader applies: more than one session opened for this exact cwd after
    // this launch started, with nothing else to tell them apart, answers
    // unknown rather than guessing.
    opened.sort((a, b) => b.openedAt - a.openedAt);
    if (opened.length > 1 && opened[0].openedAt === opened[1].openedAt) return null;
    sessionId = opened[0].row.session_id;
  }

  const encodedCwd = encodeURIComponent(deps.projectPath);
  let summary;
  try {
    summary = JSON.parse(readFile(path.join(home, 'sessions', encodedCwd, sessionId, 'summary.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!summary || typeof summary.current_model_id !== 'string' || !summary.current_model_id.trim()) return null;
  return { engine: 'grok', model: summary.current_model_id };
}

/**
 * Read Aider's currently-active model from its own chat history file
 * (#3368, PRR-A round 1 on PR #3377): Aider DOES support switching models
 * mid-session via its own `/model <id>` chat command — a session that
 * switched after launch must not read as still running the model it
 * launched with, which `AIDER_ADAPTER`'s own earlier shortcut (echoing the
 * resource's own desired profile, on the mistaken belief Aider has no
 * runtime model-switch mechanism at all) would have silently done.
 *
 * `<projectPath>/.aider.chat.history.md` is Aider's own append-only,
 * in-repo transcript (`lib/transcript.js`'s own comment already names this
 * file). It records both a `Main model: <id>` startup/switch banner line
 * and the literal `> /model <id>` command echo when the operator types
 * one — the LAST (most recent, by line order) match of either pattern
 * anywhere in the file is the live answer, since the file is strictly
 * append-only/chronological.
 *
 * When no chat history file exists yet (a session that has not sent its
 * first message), falls back to `.aider.conf.yml`'s own `model:` key — the
 * launch-time default `lib/engines.js#_generateAiderConf` itself wrote,
 * matching exactly what the session was actually launched with before any
 * chat happened. A chat history that exists but names no model at all does
 * NOT fall through to the config file: that shape is unexpected, and
 * guessing from the launch-time config could paper over a real parse gap
 * rather than surface it.
 *
 * Fails closed (returns `null`, never a guess) when neither file exists or
 * neither names a model — the same "unreadable means unverified, never
 * verified by default" contract every other reader in this file keeps.
 * @param {object} [deps] - `projectPath` (required), `readFile` (test seam).
 * @returns {{engine: 'aider', model: string}|null}
 */
function _readAiderActiveModel(deps = {}) {
  if (typeof deps.projectPath !== 'string' || !deps.projectPath.trim()) return null;
  const readFile = deps.readFile || fs.readFileSync;

  let history;
  try {
    history = readFile(path.join(deps.projectPath, '.aider.chat.history.md'), 'utf8');
  } catch {
    history = null;
  }
  if (typeof history === 'string') {
    const lines = history.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const mainModel = /^Main model:\s*(\S+)/.exec(lines[i]);
      if (mainModel) return { engine: 'aider', model: mainModel[1] };
      const switched = /^>\s*\/model\s+(\S+)/.exec(lines[i]);
      if (switched) return { engine: 'aider', model: switched[1] };
    }
    return null;
  }

  let confText;
  try {
    confText = readFile(path.join(deps.projectPath, '.aider.conf.yml'), 'utf8');
  } catch {
    return null;
  }
  const confMatch = /^model:\s*"?([^"\n]+?)"?\s*$/m.exec(confText);
  if (!confMatch) return null;
  return { engine: 'aider', model: confMatch[1] };
}

/**
 * Antigravity's own `~/.gemini/antigravity-cli` data directory (#3440).
 * No env-var override is established for this engine (unlike
 * `CODEX_HOME`/`CLAUDE_CONFIG_DIR`) — `lib/usage-windows.js#parseAntigravityTranscripts`,
 * the one other reader of this engine's own data in this repo, uses the
 * same bare default with no env var either.
 * @param {object} deps - `antigravityHome` (test seam).
 * @returns {string}
 */
function _antigravityHome(deps) {
  return deps.antigravityHome || path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

/**
 * Decode a `file://` URI (as stored in `conversation_summaries.workspace_uris`)
 * to a plain filesystem path, for exact comparison against `deps.projectPath`.
 * @param {string} uri
 * @returns {string|null}
 */
function _decodeFileUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  try {
    return decodeURIComponent(uri.slice('file://'.length));
  } catch {
    return null;
  }
}

/**
 * Every row of `conversation_summaries.db`'s `conversation_summaries` table
 * (#3440) — `conversation_id`, `workspace_uris` (JSON array of `file://`
 * URIs), `status`, `last_modified_time`. VERIFIED against this machine's
 * own live `~/.gemini/antigravity-cli/conversation_summaries.db`: exactly
 * this table and these four columns (among others this reader does not
 * need) exist, and a real row's `workspace_uris` reads e.g.
 * `["file:///Users/jasonvaughan/.tangleclaw/master"]` with `status`
 * `"CASCADE_RUN_STATUS_IDLE"`. Read-only; returns `[]` (never throws) when
 * the database cannot be opened or queried — the same contract
 * {@link _readCodexThreadRows} already has.
 * @param {string} home
 * @returns {{conversation_id: string, workspace_uris: string, status: string, last_modified_time: string}[]}
 */
function _readAntigravityConversationSummaries(home) {
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(path.join(home, 'conversation_summaries.db'), { readonly: true });
  } catch {
    return [];
  }
  try {
    return db.prepare('SELECT conversation_id, workspace_uris, status, last_modified_time FROM conversation_summaries').all();
  } catch {
    return [];
  } finally {
    try { db.close(); } catch { /* already unusable */ }
  }
}

/**
 * Whether a `conversation_summaries.workspace_uris` value (a JSON-encoded
 * array of `file://` URIs) names `projectPath` exactly.
 * @param {string} workspaceUris
 * @param {string} projectPath
 * @returns {boolean}
 */
function _antigravityWorkspaceMatches(workspaceUris, projectPath) {
  let uris;
  try {
    uris = JSON.parse(workspaceUris);
  } catch {
    return false;
  }
  if (!Array.isArray(uris)) return false;
  return uris.some((u) => _decodeFileUri(u) === projectPath);
}

/**
 * Extract the most recent Antigravity "Model Selection" change recorded
 * inside one `gen_metadata.data` blob (#3440): a `<USER_SETTINGS_CHANGE>…
 * </USER_SETTINGS_CHANGE>` block whose body reads, verbatim, `` The user
 * changed setting `Model Selection` from … to <label>. ``.
 *
 * VERIFIED against one real, live conversation on this machine (#3440):
 * `~/.gemini/antigravity-cli/conversations/<id>.db`'s newest `gen_metadata`
 * row, for a conversation whose summary named workspace
 * `file:///Users/jasonvaughan/.tangleclaw/master` and status
 * `CASCADE_RUN_STATUS_IDLE`, contained exactly one `<USER_SETTINGS_CHANGE>`
 * block reading `The user changed setting \`Model Selection\` from  to
 * Gemini 4 Neon (High).` — `"Gemini 4 Neon (High)"` and the literal id
 * `"gemini-4-neon-high"` each appeared exactly once in that ~1.3 MB blob,
 * and the id's one occurrence sat inside an UNRELATED tool-schema fragment
 * describing a model-selection parameter's own enumerated choices (not a
 * second, conflicting selection record) — scanning every
 * `<USER_SETTINGS_CHANGE>` block specifically, rather than a bare substring
 * search for a model id anywhere in the blob, is what keeps that tool
 * schema from ever being misread as an observation.
 *
 * The terminating period must not be immediately followed by a digit
 * (`(?!\d)`) — PRR-A/PRR-B R-Gate BLOCKING 4: a bare `[^.\n]+` capture
 * stops at the FIRST period, truncating any decimal label (`"Claude Opus
 * 5.5 (High)"`, `"Claude Sonnet 5.5 (Medium)"` — both real, live roster
 * labels for this engine) to `"Claude Opus 5"` at the decimal point. The
 * lookahead distinguishes a decimal point (always followed by another
 * digit, e.g. the second `5` in `5.5`) from the sentence-ending period
 * that actually closes the record (followed by a space, in every real
 * example seen).
 *
 * UNVERIFIED: whether an explicit `agy --model <id>` CLI launch flag (the
 * case this module actually needs to confirm) writes this same record at
 * launch time, as opposed to only an interactive mid-session settings-panel
 * switch — which is what produced the one real example this was checked
 * against. A prior, unrelated reader of this engine's OWN session data
 * (`lib/usage-windows.js#parseAntigravityTranscripts`, a different file —
 * `brain/<id>/.system_generated/logs/transcript.jsonl`) already concluded
 * ITS data source carries no per-step model id at all and reports
 * `model: 'unknown'` rather than guess one — a reminder that this engine's
 * records were not designed around surfacing the active model. This
 * function is written to fail closed (return null) on anything short of
 * the exact tagged pattern, so an unconfirmed launch-time write only ever
 * costs a missed `verified` (the session stays `held`, same as before this
 * adapter existed) — it can never manufacture a false match.
 * @param {Buffer} blob - One `gen_metadata.data` value.
 * @returns {string|null} The display label (e.g. `"Gemini 4 Neon (High)"`), or null.
 */
function _extractAntigravityModelSelectionLabel(blob) {
  if (!Buffer.isBuffer(blob)) return null;
  const text = blob.toString('latin1');
  const blockRe = /<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/g;
  let label = null;
  let match;
  while ((match = blockRe.exec(text)) !== null) {
    const m = /changed setting `Model Selection` from .*? to (.+?)\.(?!\d)/.exec(match[1]);
    if (m) label = m[1].trim();
  }
  return label || null;
}

/**
 * How many of a conversation's newest `gen_metadata` rows
 * {@link _readAntigravityModelSelection} scans before giving up. A real
 * conversation can hold hundreds of rows, each up to low-single-digit MB
 * (265 rows, up to ~1.3 MB each, on this machine's own live example) — this
 * repo's own `_readCodexActiveModel`/`_readClaudeActiveModel` read every
 * candidate FILE in full because each is one bounded, separate file, but
 * reading every row of one growing table unconditionally would not bound
 * memory the same way. The conversations this reader is ever asked about
 * are already filtered to "modified after this launch started" (see
 * {@link _readAntigravityActiveModel}), so a model-selection change
 * relevant to THIS launch is expected near the end, not arbitrarily far
 * back — a judgment call, not a measurement, same honesty this file
 * already gives `DISPLAY_CACHE_TTL_MS`-style bounds elsewhere.
 */
const ANTIGRAVITY_GEN_METADATA_SCAN_LIMIT = 50;

/**
 * The most recent "Model Selection" display label recorded for one
 * conversation (#3440), scanning its `gen_metadata` rows newest-first and
 * stopping at the first (= most recent) block that names one, or after
 * {@link ANTIGRAVITY_GEN_METADATA_SCAN_LIMIT} rows. Read-only; returns null
 * (never throws) on anything that cannot be opened, queried, or decoded.
 * @param {string} convDbPath
 * @returns {string|null}
 */
function _readAntigravityModelSelection(convDbPath) {
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(convDbPath, { readonly: true });
  } catch {
    return null;
  }
  try {
    const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT ?').all(ANTIGRAVITY_GEN_METADATA_SCAN_LIMIT);
    for (const row of rows) {
      const label = _extractAntigravityModelSelectionLabel(Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data));
      if (label) return label;
    }
    return null;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* already unusable */ }
  }
}

/**
 * The active model Antigravity itself recorded for a project (#3440),
 * read from its own `~/.gemini/antigravity-cli/conversation_summaries.db`
 * (which conversation belongs to this project, and whether it is fresh
 * enough to be this launch's) and that conversation's own `conversations/
 * <id>.db` `gen_metadata` blobs (what model it was last explicitly set
 * to) — never from pane text.
 *
 * Fails CLOSED unless BOTH `deps.projectPath` and a finite
 * `deps.startedAtMs` are given, same contract as every other reader here.
 * A candidate summary row must have a `workspace_uris` that decodes to
 * `deps.projectPath` exactly, an `last_modified_time` that parses to an
 * instant `>= deps.startedAtMs` (this conversation was touched after THIS
 * launch started — a pre-existing, untouched conversation for the same
 * project is not this launch's), and a `conversation_id` that is neither
 * in `deps.excludeSessionIds` nor, when `deps.engineSessionId` is given,
 * anything other than it. With no disambiguator, more than one candidate
 * whose own selection label resolves to a DIFFERENT model makes the read
 * ambiguous and this returns `null`, mirroring every other reader's own
 * guard; so does a `deps.startedAtMs` landing in the coarse-second window
 * a non-millisecond-resolution timestamp cannot rule out.
 *
 * The label {@link _readAntigravityModelSelection} finds is resolved to a
 * model id via the LIVE roster (`lib/engine-models.js#asyncRoster`,
 * reading the real, synced `antigravity` engine profile through
 * `lib/store.js` directly — never a hand-maintained label-to-id table that
 * could drift from it) rather than guessed from the label's own text.
 * @param {object} [deps] - `antigravityHome` (test seam), `projectPath`,
 *   `startedAtMs`, `engineSessionId`, `excludeSessionIds`, `runAgyModels`
 *   (forwarded to `asyncRoster` — test seam).
 * @returns {Promise<{engine: 'antigravity', model: string}|null>}
 */
async function _readAntigravityActiveModel(deps = {}) {
  if (typeof deps.projectPath !== 'string' || !deps.projectPath.trim() || !Number.isFinite(deps.startedAtMs)) {
    return null;
  }
  const home = _antigravityHome(deps);
  const summaries = _readAntigravityConversationSummaries(home);

  const matchedLabels = [];
  for (const row of summaries) {
    if (!row || !_antigravityWorkspaceMatches(row.workspace_uris, deps.projectPath)) continue;
    if (_idExcluded(deps.excludeSessionIds, row.conversation_id)) continue;
    if (deps.engineSessionId && row.conversation_id !== deps.engineSessionId) continue;
    const modifiedMs = Date.parse(row.last_modified_time);
    if (!Number.isFinite(modifiedMs) || modifiedMs < deps.startedAtMs) continue;
    const noDisambiguator = !deps.engineSessionId && deps.excludeSessionIds == null;
    if (noDisambiguator && deps.startedAtMs % 1000 === 0 && modifiedMs < deps.startedAtMs + 1000) {
      return null;
    }
    const label = _readAntigravityModelSelection(path.join(home, 'conversations', `${row.conversation_id}.db`));
    if (!label) continue;
    matchedLabels.push(label);
    if (deps.engineSessionId) break;
  }
  if (matchedLabels.length === 0) return null;

  const engineModels = require('./engine-models');
  const engineProfile = deps.engineProfile || require('./store').engines.get('antigravity');
  const read = await engineModels.asyncRoster(engineProfile, deps);
  if (read.unavailable) return null;
  const idFor = (label) => {
    const entry = read.models.find((m) => m.label === label);
    return entry ? entry.id : null;
  };
  const resolvedIds = matchedLabels.map(idFor).filter(Boolean);
  if (resolvedIds.length === 0) return null;
  if (!deps.engineSessionId && new Set(resolvedIds).size > 1) return null;
  return { engine: 'antigravity', model: resolvedIds[0] };
}

/**
 * The one observation path every adapter now uses (PRR-A round 5 on PR
 * #2757): the engine's own out-of-band session record, NEVER a parse of
 * `tmux.capturePane` text — that path is retired for good in
 * `_defaultParseActiveModel`. `deps.readTrustedActiveProfile`, when a test
 * supplies it, replaces the structured-file reader entirely rather than
 * supplementing it; production never sets it, so production always goes
 * through the real reader for `engineId`, or returns `null` for an engine
 * with none.
 * @param {string} engineId
 * @param {string} session - Unused here (the structured readers key on `deps.projectPath`, not the pane handle) — kept for parity with every other adapter method's signature.
 * @param {object} deps
 * @returns {Promise<{engine: string, model: string}|null>}
 */
async function _observeViaTrustedSource(engineId, session, deps) {
  if (typeof deps.readTrustedActiveProfile === 'function') {
    // An observation source that cannot be read is unknown, not fatal — the
    // same contract `observeActiveProfile` already promised the pane-reading
    // adapters (a capture failure returns null, never throws out of
    // `reconcile`), now honored for a caller-supplied seam too.
    try {
      return await deps.readTrustedActiveProfile(session, { engine: engineId, ...deps });
    } catch (err) {
      log.warn('readTrustedActiveProfile threw; treating the profile as unobserved', { engine: engineId, error: err.message });
      return null;
    }
  }
  if (engineId === 'codex') return _readCodexActiveModel(deps);
  if (engineId === 'claude') return _readClaudeActiveModel(deps);
  if (engineId === 'grok') return _readGrokActiveModel(deps);
  if (engineId === 'aider') return _readAiderActiveModel(deps);
  if (engineId === 'antigravity') return _readAntigravityActiveModel(deps);
  return null;
}

/**
 * What a control's send asks again right before it types: the resource may have
 * been replaced while tmux was asked, and the pane's name reused.
 * @param {object} deps - {@link reconcile}'s, for `stillValid`
 * @returns {() => void} Throws when the resource is no longer the one to control
 */
function _stillValidCheck(deps) {
  return () => {
    if (deps.stillValid && !deps.stillValid()) throw new Error('the resource is no longer the one to control; nothing was typed');
  };
}

/**
 * The Claude adapter (first implementation; the required contract names it
 * "Claude adapter first, extensible to Codex/Gemini"). Acts only through
 * `deps.tmux` (defaulting to the real `./tmux`) sending literal, explicit
 * commands — never a guessed keystroke or menu navigation.
 */
const CLAUDE_ADAPTER = {
  id: 'claude',

  /**
   * @param {string} control - One of `CONTROL_ORDER`.
   * @returns {boolean}
   */
  supports(control) {
    // Claude Code's effort/mode controls are not a single explicit
    // slash-command argument the way `/model <id>` is (#2188's own sibling
    // work is still settling what that argument looks like) — so this
    // adapter claims only the two controls it can issue as one direct,
    // unambiguous command today. Claiming effortMode before that is settled
    // would be a control this module pretends to have.
    return control === 'clear' || control === 'explicitModel';
  },

  /**
   * @param {string} session
   * @param {object} [deps]
   */
  async issueClear(session, deps = {}) {
    const tmux = deps.tmux || require('./tmux');
    await tmux.sendKeysAsync(session, '/clear', { engineId: 'claude', queue: true, check: _stillValidCheck(deps) });
  },

  /**
   * @param {string} session
   * @param {string} modelId - Sent verbatim as `/model`'s explicit argument — never through a picker.
   * @param {object} [deps]
   */
  async issueModel(session, modelId, deps = {}) {
    const tmux = deps.tmux || require('./tmux');
    await tmux.sendKeysAsync(session, `/model ${modelId}`, { engineId: 'claude', queue: true, check: _stillValidCheck(deps) });
  },

  /**
   * Not yet supported — see `supports()`. Throwing here (rather than being
   * reachable at all) would be unreachable in practice since `reconcile`
   * checks `supports()` first, but a direct caller gets a clear refusal
   * rather than a silent no-op.
   * @param {string} session
   * @param {{effort: (string|null), mode: (string|null)}} target
   * @param {object} [deps]
   */
  async issueEffortMode(session, target, deps = {}) {
    throw new Error('the Claude adapter does not yet support an effort/mode control');
  },

  /**
   * Read back what the pane actually shows, never what was last sent.
   * Reads Claude's own out-of-band session record (PRR-A round 5 on PR
   * #2757) via `_observeViaTrustedSource` / `_readClaudeActiveModel` — NEVER
   * `tmux.capturePane`. `deps.readTrustedActiveProfile`, when a test
   * supplies it, replaces the reader outright.
   * @param {string} session
   * @param {object} [deps]
   * @returns {Promise<{engine: string, model: (string|null)}|null>}
   */
  async observeActiveProfile(session, deps = {}) {
    return _observeViaTrustedSource('claude', session, deps);
  }
};

registerAdapter('claude', CLAUDE_ADAPTER);

/**
 * The Codex adapter — OBSERVATION ONLY (PRR-A finding 1, round 2 on PR
 * #2757). Registering it closes the gap where every Codex launch with a
 * selected model (#2188's own motivating example is Codex) landed in
 * `UNSUPPORTED_ENGINE`/held forever, with no way to ever reach `verified`,
 * because no adapter existed for it at all.
 *
 * It claims no controls (`supports()` is false for all three): this
 * session has no measured evidence for what Codex's own equivalent of
 * `/clear` or an explicit model-switch slash command looks like — claiming
 * one without that evidence would be sending a real keystroke on a guess,
 * which is exactly what this module's own contract forbids. A Codex
 * resource can therefore reach `verified` (its own session record already
 * matches) or stay `held` (it does not, and nothing here can correct it) —
 * never a false `verified` from a control that silently did nothing.
 */
const CODEX_ADAPTER = {
  id: 'codex',
  supports() {
    return false;
  },
  async issueClear() {
    throw new Error('the Codex adapter does not support /clear — observation only');
  },
  async issueModel() {
    throw new Error('the Codex adapter does not support an explicit model switch — observation only');
  },
  async issueEffortMode() {
    throw new Error('the Codex adapter does not support an effort/mode control — observation only');
  },
  /**
   * Reads Codex's own out-of-band session record (PRR-A round 5 on PR
   * #2757) via `_observeViaTrustedSource` / `_readCodexActiveModel` — NEVER
   * `tmux.capturePane`.
   * @param {string} session
   * @param {object} [deps]
   * @returns {Promise<{engine: string, model: (string|null)}|null>}
   */
  async observeActiveProfile(session, deps = {}) {
    return _observeViaTrustedSource('codex', session, deps);
  }
};

registerAdapter('codex', CODEX_ADAPTER);

/**
 * The Grok adapter — OBSERVATION ONLY, same shape as `CODEX_ADAPTER` and
 * for the same reason (#3367/#3369): registering it is what closes the gap
 * where a Grok launch with a selected model would otherwise land in
 * `UNSUPPORTED_ENGINE`/held forever — no adapter at all means no way to
 * ever reach `verified`, exactly the live admission-lock regression this
 * module's own test suite (`test/engine-models.test.js`'s "every other
 * engine offers none either") exists to catch for an engine with a `models`
 * block and nothing here to confirm it.
 *
 * Claims no controls: there is no measured evidence of a Grok slash-command
 * or keybinding for an explicit mid-session model switch (`data/engines/
 * grok.json`'s own `commands` list has none), so claiming one without that
 * evidence would be sending a real keystroke on a guess. A Grok resource
 * therefore reaches `verified` (its own `summary.json` already matches) or
 * stays `held` (it does not, and nothing here can correct it) — never a
 * false `verified` from a control that silently did nothing.
 */
const GROK_ADAPTER = {
  id: 'grok',
  supports() {
    return false;
  },
  async issueClear() {
    throw new Error('the Grok adapter does not support /clear — observation only');
  },
  async issueModel() {
    throw new Error('the Grok adapter does not support an explicit model switch — observation only');
  },
  async issueEffortMode() {
    throw new Error('the Grok adapter does not support an effort/mode control — observation only');
  },
  /**
   * Reads Grok's own out-of-band session record via `_observeViaTrustedSource`
   * / `_readGrokActiveModel` — NEVER `tmux.capturePane`.
   * @param {string} session
   * @param {object} [deps]
   * @returns {Promise<{engine: string, model: (string|null)}|null>}
   */
  async observeActiveProfile(session, deps = {}) {
    return _observeViaTrustedSource('grok', session, deps);
  }
};

registerAdapter('grok', GROK_ADAPTER);

/**
 * The Aider adapter — OBSERVATION ONLY, same shape as `CODEX_ADAPTER`/
 * `GROK_ADAPTER` (#3368, PRR-A round 1 on PR #3377).
 *
 * An earlier version of this adapter echoed the resource's own DESIRED
 * profile back as if it were an observation, on the mistaken belief that
 * Aider has no runtime model-switch mechanism at all. It does: Aider's own
 * `/model <id>` chat command switches the active model mid-session, so a
 * session that switched after launch must be read as running the SWITCHED
 * model, never the one it launched with — the earlier shortcut would have
 * reported such a session `verified` against its stale, pre-switch desired
 * profile. Registering a real adapter here is still what prevents the
 * admission-lock regression `GROK_ADAPTER`'s own doc comment names for
 * Grok: a `models` block with no adapter at all would hold every Aider
 * launch with a selected model at `UNSUPPORTED_ENGINE` forever.
 *
 * Claims no controls: there is no measured evidence of Aider's own
 * equivalent of `/clear`, and this adapter does not issue `/model` itself
 * either — it only ever reads back what Aider's own chat history or
 * config already says, via `_readAiderActiveModel`.
 */
const AIDER_ADAPTER = {
  id: 'aider',
  supports() {
    return false;
  },
  async issueClear() {
    throw new Error('the Aider adapter does not support /clear — observation only');
  },
  async issueModel() {
    throw new Error('the Aider adapter does not support an explicit model switch — observation only');
  },
  async issueEffortMode() {
    throw new Error('the Aider adapter does not support an effort/mode control — observation only');
  },
  /**
   * Reads Aider's own out-of-band chat history / config via
   * `_observeViaTrustedSource` / `_readAiderActiveModel` — NEVER
   * `tmux.capturePane`.
   * @param {string} session
   * @param {object} [deps]
   * @returns {Promise<{engine: string, model: (string|null)}|null>}
   */
  async observeActiveProfile(session, deps = {}) {
    return _observeViaTrustedSource('aider', session, deps);
  }
};

registerAdapter('aider', AIDER_ADAPTER);

/**
 * The Antigravity adapter — OBSERVATION ONLY, same shape as `CODEX_ADAPTER`/
 * `GROK_ADAPTER`/`AIDER_ADAPTER` (#3440). Registering it is what closes the
 * UNSUPPORTED_ENGINE/held-forever gap `test/engine-models.test.js`'s "every
 * other engine offers none either" assertion exists to catch: giving this
 * engine a `models` block with no adapter registered would otherwise hold
 * every launch with a selected model forever, since nothing could ever
 * reach `verified`.
 *
 * Claims no controls: there is no measured evidence of an Antigravity
 * slash-command or keybinding for an explicit mid-session model switch —
 * `data/engines/antigravity.json`'s own `commands` list is empty. An
 * Antigravity resource therefore reaches `verified` (a `<USER_SETTINGS_
 * CHANGE>`/"Model Selection" record this launch wrote already matches) or
 * stays `held` (none does yet, or none ever will for this launch — see
 * `_readAntigravityActiveModel`'s own doc comment for the one open
 * question about launch-time coverage) — never a false `verified` from a
 * control that silently did nothing.
 */
const ANTIGRAVITY_ADAPTER = {
  id: 'antigravity',
  supports() {
    return false;
  },
  async issueClear() {
    throw new Error('the Antigravity adapter does not support /clear — observation only');
  },
  async issueModel() {
    throw new Error('the Antigravity adapter does not support an explicit model switch — observation only');
  },
  async issueEffortMode() {
    throw new Error('the Antigravity adapter does not support an effort/mode control — observation only');
  },
  /**
   * Reads Antigravity's own out-of-band conversation records via
   * `_observeViaTrustedSource` / `_readAntigravityActiveModel` — NEVER
   * `tmux.capturePane`.
   * @param {string} session
   * @param {object} [deps]
   * @returns {Promise<{engine: string, model: (string|null)}|null>}
   */
  async observeActiveProfile(session, deps = {}) {
    return _observeViaTrustedSource('antigravity', session, deps);
  }
};

registerAdapter('antigravity', ANTIGRAVITY_ADAPTER);

module.exports = {
  CONTROL_ORDER,
  setDesiredProfile,
  getDesiredProfile,
  registerAdapter,
  getAdapter,
  recordCheckpoint,
  getCheckpoint,
  getAudit,
  getAdmissionState,
  reconcile,
  recheckUnobservedModel,
  RECHECKABLE_ENGINES,
  canRecheckUnobserved,
  CLAUDE_ADAPTER,
  CODEX_ADAPTER,
  GROK_ADAPTER,
  AIDER_ADAPTER,
  ANTIGRAVITY_ADAPTER,
  _defaultParseActiveModel,
  _readCodexActiveModel,
  _readClaudeActiveModel,
  _readGrokActiveModel,
  _readAiderActiveModel,
  _readAntigravityActiveModel,
  _extractAntigravityModelSelectionLabel,
  _antigravityWorkspaceMatches,
  _observeViaTrustedSource,
  _matches,
  parseLaunchTimestampMs,
  snapshotExistingSessionIds,
  snapshotExistingSessionIdsAsync,
  // Test-only: empty every in-memory store so one test's resource ids (or
  // files) cannot answer another's — every map is module-level and otherwise
  // outlives any one test file's own fixtures.
  _resetForTests() {
    for (const map of [_desired, _checkpoints, _audit, _admissionState, _heads, _tails, _looksElsewhere]) map.clear();
  }
};
