'use strict';

/**
 * #583 — In-memory wrap-run registry: server-side single-flight guard +
 * observable run state for the wrap pipeline.
 *
 * The 2026-07-16 incident proved that client-side single-flight guards
 * (#519 / UI-3B8N) cannot span tabs, devices, or page reloads: a wrap
 * lived and died with one HTTP POST, so a dropped connection read as
 * "Wrap failed", the operator re-POSTed, and a second full pipeline
 * re-fired every AI content step from step 0 — while the first ran on
 * (or had been killed) invisibly. This registry is the server-side
 * truth for "is a wrap running for this project, and what happened to
 * the last one":
 *
 *   - `begin` is the single-flight gate — one running wrap per project.
 *     It mints the run's `runId`, the handle a client presents to
 *     `GET /api/sessions/:project/wrap/stream/:runId` (#185).
 *   - `emit` records pipeline progress as an ordered event log (wired to
 *     the runner's `onStepEvent` hook) so the status endpoint can say
 *     WHERE a running wrap is, and the stream route can replay what a
 *     late subscriber missed before handing it live events.
 *   - `finish` stores the completed run's result so any client — a
 *     reloaded page, another device — can fetch the outcome
 *     (`GET /api/sessions/:project/wrap/status`) instead of blindly
 *     re-wrapping — and appends the terminal `run-done` event, which
 *     is what closes every open stream.
 *
 * Process-local BY DESIGN: a pipeline cannot survive a server restart — its
 * promise chain, its `onStepEvent` closures, everything in `_runs` dies with
 * the process. What survives is a durable CHECKPOINT trail (#1816): `begin`,
 * every `step-start`, and the moment a run passes its cancel boundary (commit
 * has started) each write one `wrap.run_checkpoint` activity row, and `finish`
 * writes `wrap.run_settled` for the same `runId`. That is not pipeline
 * persistence — nothing resumes a run from its last step — it is a trail an
 * empty post-restart registry cannot answer from: the first `get` for a
 * project with no in-memory run reads the latest checkpoint and, finding no
 * matching `run_settled`, reports `interrupted: true` with the step the run
 * last reached and whether it had started committing. A post-restart `begin`
 * still legitimately starts fresh — the interrupted report is informational,
 * never a block.
 *
 * Stale takeover: pipeline wall-time is bounded well under 30 minutes
 * (3 × 5-min ai-content caps + tests + git steps), so a "running" entry
 * older than STALE_RUN_MS is a wedged/leaked run, not a live one — but a
 * wedged run is not a GONE run: the pipeline holding it may still be
 * executing (#1805). A new `begin` splits on whether that pipeline could
 * still be about to mutate git state: past its OWN cancel boundary
 * (`cancellable: false` — it may already be committing, branching or
 * pushing), the takeover is refused, same as a live run, because no amount
 * of taking over makes two concurrent git mutations safe. Short of that
 * boundary, the takeover proceeds — ending the displaced run's subscribers,
 * who were watching a run that no longer exists — AND tells the displaced
 * pipeline to stop (`_displacedCancelled`), so if it is still alive it never
 * reaches that boundary at all.
 *
 * Every READER applies the same STALE_RUN_MS threshold through `_isLive`, and
 * does so because for a while only `begin` did: a wedged run was recoverable
 * for the next wrap and permanent for everything that asked, which refused
 * `POST /api/server/restart` forever and silently stopped the wake monitor
 * nudging the project (#1314). A stale run is reported, never reaped — `stale`
 * on the `get` payload, so the safe boolean is what an unaware consumer sees.
 * `warnStale` is the one-shot record that a reader's staleness-driven verdict
 * changed something observable (#1321): called by `anyRunning` (the restart
 * gate) and by the wake monitor, it warns once per run per call site the
 * moment that site permits something a live run would have refused — never on
 * every poll, because the latch is keyed on `${site}:${project}` and tracks
 * which `runId` it already warned about there.
 */

const crypto = require('node:crypto');
const { createLogger } = require('./logger');
// Shared with the browser, which subscribes by these exact names.
const { WRAP_STREAM_EVENTS: EV } = require('../public/wrap-stream-events');

const log = createLogger('wrap-run-registry');

// A running entry older than this is treated as wedged and may be taken
// over by a new `begin`. Generous multiple of the worst-case pipeline
// wall-time (~17 min) so a slow-but-alive run is never stolen from.
const STALE_RUN_MS = 30 * 60 * 1000;

// #1816 — the durable checkpoint trail. `EVENT_CHECKPOINT` rows are a point-in-
// time snapshot (one per `begin`, per `step-start`, and per cancel-boundary
// admission); `EVENT_SETTLED` marks a `runId` as having reached `finish` for
// real, in-process. A restart recovery reads the newest checkpoint and asks
// whether a settled row exists for ITS `runId` — if not, the process died
// between that checkpoint and `finish`.
const EVENT_CHECKPOINT = 'wrap.run_checkpoint';
const EVENT_SETTLED = 'wrap.run_settled';

// Per-project memo of the interrupted-run recovery read (#1816): computed at
// most once per project per process, from `_internal.readInterruptedCheckpoint`.
// `undefined` means "not checked yet"; `null` means "checked, nothing
// interrupted". Never re-checked once a project's `_runs` entry exists — `get`
// only consults this map while there is none, so a fresh `begin` in this
// process makes the memo irrelevant without needing to clear it.
const _recovered = new Map();

// #1321 — the one-shot stale-permits-action log, per `${site}:${projectName}`,
// holding the newest `runId` that site has already warned about. A site reads
// its own staleness independently (a restart attempt; a wake tick), so each
// gets its own latch; the same run is never warned twice at the same site.
const _staleWarned = new Map();

// #1805 — `runId`s a stale takeover displaced before their pipeline (if still
// alive) ever reached its cancel boundary. `admitStep`/`isCancelRequested` are
// keyed on "is this the project's CURRENT run" everywhere else in this module,
// which a takeover breaks on purpose (the new run must not inherit the old
// one's state) — but it also means a displaced pipeline's own later calls,
// still carrying its original `runId`, read the NEW run's identity, mismatch,
// and fall through to the ordinary "nothing to do with you" answer
// (`'proceed'` / `false`). This set is consulted FIRST, by identity alone, so
// a displaced pipeline is told to stop regardless of what currently holds the
// project's slot. Entries are removed once nothing can read them again: the
// run finishes (for real) or the process restarts (new `Set`).
const _displacedCancelled = new Set();

/**
 * Should a READER still believe this run is in progress?
 *
 * The single staleness test in this module. `STALE_RUN_MS` used to be applied
 * by `begin` alone, so a wedged run was recoverable for the next wrap and
 * permanent for everything that asked about it: the restart route refused
 * forever and the wake monitor withheld every nudge for the project (#1314).
 * One predicate means a reader added later cannot miss the check.
 *
 * Distinct from `run.running`, which answers the WRITER's question — has this
 * run settled? `emit` and `finish` keep asking that one, so a wedged pipeline
 * that finally completes can still record its outcome instead of stranding the
 * run wedged with no result.
 *
 * @param {object|undefined} run - Registry entry
 * @returns {boolean} True while the run is running and younger than STALE_RUN_MS
 */
function _isLive(run) {
  return Boolean(run && run.running && (_internal.now() - run.startedAt) < STALE_RUN_MS);
}

/**
 * Is this run wedged — claimed, never settled, and now past STALE_RUN_MS?
 *
 * Reported rather than reaped: `begin` already recovers the slot, and dropping
 * the entry would lose the `finishedAt`/`result` the stream route replays. It
 * is also the honest answer for a display, which can say a wrap started and
 * stopped reporting rather than choosing between "wrapping" and "no wrap".
 *
 * @param {object|undefined} run - Registry entry
 * @returns {boolean} True only for a running run past the threshold
 */
function _isStale(run) {
  return Boolean(run && run.running && !_isLive(run));
}

/**
 * Per-project run state, keyed by project name.
 * @type {Map<string, {
 *   runId: string,
 *   running: boolean,
 *   sessionId: number|null,
 *   startedAt: number,
 *   currentStepId: string|null,
 *   finishedAt: number|null,
 *   result: object|null,
 *   options: object|null,
 *   cancelRequested: boolean,
 *   cancellable: boolean,
 *   stepIds: string[],
 *   events: Array<{seq: number, type: string}>,
 *   subscribers: Set<{onEvent: Function, onEnd: Function}>
 * }>}
 */
const _runs = new Map();

/**
 * End every subscriber of a run and forget them. Used when the run
 * finishes (the stream's normal close) and when a stale run is taken over
 * (the stream's abnormal close — its run is gone). A throwing subscriber is
 * dropped and logged: one broken client must not stop the others, or the
 * pipeline, from finishing.
 *
 * @param {object} run - Registry entry
 * @param {string} projectName - For the log line
 * @returns {void}
 */
function _endSubscribers(run, projectName) {
  for (const sub of run.subscribers) {
    try {
      sub.onEnd();
    } catch (err) { // prawduct:allow prawduct/broad-except -- a subscriber is a network client; its failure is logged and must not reach the pipeline
      log.warn('wrap-run subscriber threw on end', { project: projectName, error: err.message });
    }
  }
  run.subscribers.clear();
}

/**
 * Try to claim the single-flight slot for a project's wrap. Exactly one
 * caller may hold it at a time; the loser gets the running run's info so
 * routes can answer 409 with "since when / where it is".
 *
 * A stale running entry (older than STALE_RUN_MS — a wedged or leaked
 * pipeline) is taken over with a warning instead of blocking forever.
 *
 * The `runId` is 128 random bits, hex — unguessable, so presenting it to
 * the stream route is evidence the caller learned it from a route that
 * already answered them, and unique per run, so a stream opened against
 * a previous wrap's id is refused rather than fed the wrong run's events.
 *
 * The run keeps a copy of the operator's `options` because a Retry replays
 * them and a reloaded page has no copy of its own (#1492). Some of those
 * choices are unsafe to forget: a Hold read back as Auto lets a ready `auto`
 * project cut a release the operator refused.
 *
 * **A stale takeover never leaves an old pipeline running unaccounted for
 * (#1805), and does it without needing an operator to confirm anything — a
 * takeover is one HTTP round trip (the Wrap button, retried), and nothing
 * downstream of it can ask the operator a question.** Two cases, split on
 * whether the stale run had reached its OWN cancel boundary
 * (`existing.cancellable`, the same flag `admitStep` flips — see there):
 *
 * - **Not yet past its boundary (`cancellable: true`).** The pipeline
 *   holding it, if still alive, has not committed, branched or pushed —
 *   stopping it is both safe and enough. The takeover proceeds (as before
 *   #1805), its subscribers are ended (they were watching a run that no
 *   longer exists), AND the displaced `runId` is marked cancelled
 *   (`_displacedCancelled`) — a side table `admitStep`/`isCancelRequested`
 *   consult BEFORE the current-run-identity check the rest of this module
 *   uses, because a takeover replaces the project's `_runs` entry, and a
 *   displaced pipeline's own calls would otherwise read the NEW run's
 *   identity, mismatch, and fall through to `'proceed'`/`false` — the exact
 *   gap that let a displaced pipeline run on with no way to reach it. If that
 *   pipeline is still alive, its own next `admitStep` reads `'cancelled'` and
 *   stops before committing anything; if it already finished, this is a
 *   harmless no-op nothing ever reads again.
 * - **Already past its boundary (`cancellable: false`).** The pipeline may
 *   have already committed, branched or pushed — the one case two pipelines
 *   racing on git operations is genuinely dangerous, and no amount of
 *   confirming makes concurrent pushes safe. This is refused exactly like a
 *   live run, with no override: the slot frees itself the ordinary way, when
 *   that pipeline finally calls `finish` (a late finish still settles its own
 *   run — see `finish`'s own docs), or when the server restarts.
 *
 * The run keeps a copy of the operator's `options` because a Retry replays
 * them and a reloaded page has no copy of its own (#1492). Some of those
 * choices are unsafe to forget: a Hold read back as Auto lets a ready `auto`
 * project cut a release the operator refused.
 *
 * @param {string} projectName - Registry key (route-level project name)
 * @param {number|null} sessionId - Session record id the wrap targets
 * @param {object} [options] - The per-wrap choices the run was started with
 * @returns {{ok: true, runId: string} | {ok: false, running: {runId: string, sessionId: number|null, startedAt: number, currentStepId: string|null, stale?: boolean}}}
 */
function begin(projectName, sessionId, options) {
  const existing = _runs.get(projectName);
  if (_isLive(existing)) {
    return {
      ok: false,
      running: {
        runId: existing.runId,
        sessionId: existing.sessionId,
        startedAt: existing.startedAt,
        currentStepId: existing.currentStepId
      }
    };
  }
  if (_isStale(existing)) {
    if (!existing.cancellable) {
      // Past its own cancel boundary: it may already be committing, branching
      // or pushing. Refused, not taken over — see this function's own docs.
      return {
        ok: false,
        running: {
          runId: existing.runId,
          sessionId: existing.sessionId,
          startedAt: existing.startedAt,
          currentStepId: existing.currentStepId,
          stale: true
        }
      };
    }
    log.warn('Taking over stale wrap run', {
      project: projectName,
      staleSessionId: existing.sessionId,
      ageMs: _internal.now() - existing.startedAt
    });
    // #1805 — told to stop before it can reach its own cancel boundary. See
    // `_displacedCancelled`'s own doc for why this cannot simply be
    // `existing.cancelRequested = true`.
    _displacedCancelled.add(existing.runId);
    _endSubscribers(existing, projectName);
  }
  const runId = _internal.newRunId();
  const run = {
    runId,
    running: true,
    sessionId: sessionId == null ? null : sessionId,
    startedAt: _internal.now(),
    currentStepId: null,
    currentStepStartedAt: null,
    finishedAt: null,
    result: null,
    options: _recordableOptions(options),
    // #1707 — an operator's cancel, read by the pipeline at its next step
    // boundary; and whether one can still be honoured (false once the run's
    // cancel-boundary step, `commit`, has started).
    cancelRequested: false,
    cancellable: true,
    // #4312 — when somebody answered a stopped run with "keep working without a
    // wrap"; null while nobody has.
    setAsideAt: null,
    // Step ids in run order, from `run-start`; how a cancel names the step the
    // run will stop before.
    stepIds: [],
    events: [],
    subscribers: new Set()
  };
  _runs.set(projectName, run);
  // #1816 — the run's own memo is irrelevant the moment it has a live entry
  // (`get` only ever reads `_recovered` while `_runs` holds nothing for this
  // project), but dropping it here means a LATER restart's recovery read is
  // never answered from a stale in-process memo of an even earlier run.
  _recovered.delete(projectName);
  _internal.persistCheckpoint(projectName, run);
  // #2073/#2817 PRR-B I-Gate Round 4: a real wrap beginning is exactly the
  // moment `lib/lifecycle-handoff.js` needs durable, un-pruneable proof of
  // for its own open handoff (if any) on this project -- see that pin's own
  // doc for why `persistCheckpoint`'s activity-log row alone is not enough.
  if (sessionId != null) _internal.pinHandoffEvidence(projectName, sessionId);
  return { ok: true, runId };
}

/**
 * A detached copy of a run's options that survives JSON, or null.
 *
 * Detached because the pipeline adds its own hooks to the object it is handed,
 * and a status reader must see what the operator chose, not those. JSON because
 * the only reader is `/wrap/status`. Options that can't be serialized are
 * recorded as null rather than failing the claim: losing the replay copy is a
 * degraded reload, while refusing the wrap would be an outage.
 *
 * @param {*} options - Options as the wrap was started with
 * @returns {object|null}
 */
function _recordableOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
  try {
    return JSON.parse(JSON.stringify(options));
  } catch (err) {
    log.warn('wrap options could not be recorded for replay', { error: err.message });
    return null;
  }
}

/**
 * Append one event to the running run's log and deliver it to every open
 * subscriber. No-op when no run is active for the project (a
 * finished/taken-over run must not be scribbled on by a zombie pipeline's
 * late callbacks).
 *
 * The stored event is the caller's payload plus a monotonic `seq`, which
 * is the SSE `id:` a reconnecting client sends back as `Last-Event-ID`, and
 * `at`, the server time in epoch ms.
 *
 * @param {object} run - Registry entry (must be running)
 * @param {string} projectName - For log lines
 * @param {{type: string}} event - Event payload; `type` is required
 * @returns {object} The stored event, `seq` included
 */
function _append(run, projectName, event) {
  // `at` is when the event happened, stamped once here, so a replay after a
  // reload carries the original time and the page can show how long the current
  // step has been running rather than how long since it re-read the log.
  const stored = { ...event, seq: run.events.length + 1, at: _internal.now() };
  run.events.push(stored);
  for (const sub of run.subscribers) {
    try {
      sub.onEvent(stored);
    } catch (err) { // prawduct:allow prawduct/broad-except -- a subscriber is a network client; its failure is logged and dropped so the pipeline's progress reporting cannot alter its outcome
      log.warn('wrap-run subscriber threw — dropping it', { project: projectName, error: err.message });
      run.subscribers.delete(sub);
    }
  }
  return stored;
}

/**
 * Record a pipeline progress event for the running wrap (#185). The
 * runner's `onStepEvent` hook lands here. A `step-start` event also moves
 * `currentStepId`, so `GET /wrap/status` and the stream agree on where the
 * run is.
 *
 * **Keyed on the run, not the project.** The zombie this guards against is a
 * displaced pipeline still holding its callbacks: a stale-run takeover
 * replaces the project's entry while the old pipeline runs on, and a
 * project-name check alone would let that pipeline's next event land in the
 * TAKEOVER's log — a run's own subscribers fed another run's steps, which is
 * precisely what `subscribe` refuses to do at the door. `runId` is required
 * for that reason; a mismatch is dropped with a warning, because a live
 * pipeline writing into a run it does not own is worth seeing.
 *
 * @param {string} projectName - Registry key
 * @param {string} runId - The run the caller believes it is; from `begin`
 * @param {{type: string, stepId?: string}} event - Runner event
 *   (`run-start` / `step-start` / `step-done` / `step-blocked`)
 * @returns {object|null} The stored event (with `seq`), or null when dropped
 */
function emit(projectName, runId, event) {
  const run = _runs.get(projectName);
  if (!run || !run.running) {
    log.debug('wrap-run event with no running run — dropped', { project: projectName, type: event && event.type });
    return null;
  }
  if (run.runId !== runId) {
    log.warn('wrap-run event from a displaced run — dropped', {
      project: projectName, from: runId, current: run.runId, type: event && event.type
    });
    return null;
  }
  if (!event || typeof event.type !== 'string' || event.type === '') {
    log.warn('wrap-run event without a type — dropped', { project: projectName });
    return null;
  }
  const stored = _append(run, projectName, event);
  if (event.type === EV.RUN_START && Array.isArray(event.steps)) {
    run.stepIds = event.steps.map((s) => s && s.stepId).filter((id) => typeof id === 'string');
  }
  if (event.type === EV.STEP_START && typeof event.stepId === 'string') {
    run.currentStepId = event.stepId;
    run.currentStepStartedAt = stored.at;
    // #1816 — a checkpoint per step, so an interrupted run's recovery read
    // names the step it actually reached, not just that it once began.
    _internal.persistCheckpoint(projectName, run);
  }
  return stored;
}

/**
 * Ask a running wrap to stop at its next step boundary (#1707).
 *
 * Honoured only while the run has not reached its cancel boundary (the
 * `commit` step, see `wrap-pipeline.cancelBoundaryIndex`); from there on the run
 * may have branched, committed, pushed or opened a PR, and is left to finish.
 * The step running when the cancel arrives always finishes: nothing is
 * interrupted mid-step.
 *
 * Keyed on the run, not the project, for the same reason `emit` is: a cancel
 * aimed at the run a caller is watching must never land on a different one.
 * A repeated cancel of the same run answers as the first did.
 *
 * @param {string} projectName - Registry key
 * @param {string} runId - The run the caller means to cancel
 * @returns {{ok: true, willStopBefore: string|null, finishingStepId: string|null} | {ok: false, code: 'WRAP_RUN_NOT_FOUND'} | {ok: false, code: 'WRAP_NOT_CANCELLABLE', currentStepId: string|null}}
 *   `willStopBefore` is the first step that has not started (null when the running
 *   step is the last); `finishingStepId` is the step still running, or null.
 */
function requestCancel(projectName, runId) {
  const run = _runs.get(projectName);
  if (!run || !_isLive(run) || typeof runId !== 'string' || run.runId !== runId) {
    return { ok: false, code: 'WRAP_RUN_NOT_FOUND' };
  }
  if (!run.cancellable) {
    return { ok: false, code: 'WRAP_NOT_CANCELLABLE', currentStepId: run.currentStepId };
  }
  const answer = { ok: true, willStopBefore: _nextStepId(run), finishingStepId: run.currentStepId };
  if (!run.cancelRequested) {
    run.cancelRequested = true;
    // On the run's own log, so every watcher and every replay learns it, not
    // only the caller. Once: a repeated cancel changes nothing to announce.
    _append(run, projectName, { type: EV.CANCEL_REQUESTED, willStopBefore: answer.willStopBefore, finishingStepId: answer.finishingStepId });
  }
  // The running step always finishes; the caller says so rather than implying
  // the run stopped already.
  return answer;
}

/**
 * The step a cancelled run will stop before: the one after the running step,
 * or the first step when none has started yet.
 *
 * @param {object} run - Registry entry
 * @returns {string|null}
 */
function _nextStepId(run) {
  if (run.currentStepId === null) return run.stepIds[0] || null;
  const at = run.stepIds.indexOf(run.currentStepId);
  return at >= 0 && at + 1 < run.stepIds.length ? run.stepIds[at + 1] : null;
}

/**
 * Decide one step boundary of a running wrap (#1707): stop the run here, or
 * admit the step. The runner calls this before every step.
 *
 * This is the only place a run stops being cancellable. Admitting the cancel
 * boundary step (`commit`) and refusing later cancels happen in this one call,
 * so `requestCancel` can never answer 202 for a run whose commit step has
 * already been admitted, nor let a run past it stop.
 *
 * **Checks `_displacedCancelled` first, by `runId` alone (#1805).** A
 * displaced pipeline keeps calling this with its original `runId` after a
 * stale takeover replaced the project's entry; the project-keyed lookup below
 * would mismatch and say `'proceed'` to a run nothing should still be
 * admitting steps for.
 *
 * @param {string} projectName - Registry key
 * @param {string} runId - The run asking
 * @param {{stepId: string, pastCancelBoundary: boolean}} step - The step about to run
 * @returns {'cancelled'|'proceed'}
 */
function admitStep(projectName, runId, step) {
  if (_displacedCancelled.has(runId)) return 'cancelled';
  const run = _runs.get(projectName);
  if (!run || run.runId !== runId) return 'proceed';
  // An accepted cancel stops the run at this boundary, the boundary step
  // included: a cancel can only have been accepted while the run was still
  // cancellable, so its 202 promised a stop before this step.
  if (run.cancelRequested) return 'cancelled';
  // One-way: admitting the boundary step means the run may now branch, commit
  // or push, and no later step makes it cancellable again.
  if (step && step.pastCancelBoundary === true && run.cancellable) {
    run.cancellable = false;
    // #1816 — the exact moment "whether commit had started" turns true, so an
    // interrupted run's recovery read can say so without guessing from a step
    // id's name.
    _internal.persistCheckpoint(projectName, run);
  }
  return 'proceed';
}

/**
 * Whether an operator has asked this run to stop (#1707), OR a stale takeover
 * displaced it before it could reach its cancel boundary (#1805 —
 * `_displacedCancelled`, checked first, by `runId` alone, for the same reason
 * {@link admitStep} checks it first). The pipeline's `isCancelRequested` hook
 * reads this at each step boundary.
 *
 * @param {string} projectName - Registry key
 * @param {string} runId - The run asking
 * @returns {boolean} False for a run that is not the project's current one
 *   and was not displaced
 */
function isCancelRequested(projectName, runId) {
  if (_displacedCancelled.has(runId)) return true;
  const run = _runs.get(projectName);
  return Boolean(run && run.runId === runId && run.cancelRequested);
}

/**
 * Mark the project's wrap run finished and retain its result for
 * later `get` calls (the reattach path). Keeps the LAST result only —
 * replaced when the next run begins. No-op when no run is active
 * (e.g. a taken-over stale run finishing late must not clobber the
 * takeover's state).
 *
 * Appends the terminal `run-done` event carrying the result, delivers it,
 * and ends every subscriber: that is how a stream closes. The result is
 * stored on the event raw — the stream route shapes it into the result
 * payload at write time, the same way `GET /wrap/status` does, so the two
 * surfaces cannot drift.
 *
 * Keyed on the run for the same reason `emit` is: a displaced pipeline
 * finishing late must not close out the takeover's run and end its
 * subscribers, which is the very case the project-name check was written to
 * catch and could not see.
 *
 * Clears `_displacedCancelled` for `runId` unconditionally, before anything
 * else (#1805): once a run — displaced or not — reaches `finish`, nothing
 * will ever call `admitStep`/`isCancelRequested` for it again, so the entry
 * has nothing left to do and would otherwise sit there for the life of the
 * process.
 *
 * @param {string} projectName - Registry key
 * @param {string} runId - The run the caller believes it is; from `begin`
 * @param {object|null} result - The outer `triggerWrap` result for the run
 * @returns {boolean} True when this call settled the run
 */
function finish(projectName, runId, result) {
  _displacedCancelled.delete(runId);
  const run = _runs.get(projectName);
  if (!run || !run.running) return false;
  if (run.runId !== runId) {
    log.warn('wrap-run finish from a displaced run — ignored', {
      project: projectName, from: runId, current: run.runId
    });
    return false;
  }
  run.running = false;
  run.finishedAt = _internal.now();
  run.result = result == null ? null : result;
  run.currentStepId = null;
  run.currentStepStartedAt = null;
  _append(run, projectName, { type: EV.RUN_DONE, result: run.result });
  _endSubscribers(run, projectName);
  // #1816 — marks this runId as settled IN-PROCESS, so a later restart's
  // recovery read never calls this run interrupted: the checkpoint trail and
  // this marker are the only durable record once `_runs` is gone.
  _internal.markSettled(projectName, run.runId);
  // #2086: the wake monitor types nothing while a wrap runs. Now that this one
  // has finished, it is asked to look at the session, which may hold mail.
  if (run.sessionId != null) _internal.requestWakeScan(run.sessionId, 'wrap-finished');
  return true;
}

/**
 * How a settled run ended, in one word (#4312). The one place that reads it off
 * the recorded result, so the project list, the workload receipt and the routes
 * cannot disagree about whether a wrap is still waiting for an answer.
 *
 * - `finished` — the pipeline ran to its end, whatever became of the session.
 * - `cancelled` — an operator stopped it; there is nothing to answer.
 * - `blocked` — a step stopped it and wants an answer.
 * - `failed` — it ended without a step to point at (it threw, or recorded nothing).
 *
 * @param {{running: boolean, result: object|null}} run - A run, or what {@link get} answers for one
 * @returns {'finished'|'cancelled'|'blocked'|'failed'|null} Null while it has not settled
 */
function outcomeOf(run) {
  // The raw flag, not `_isLive`: a wedged run has not settled either.
  if (!run || run.running || run.finishedAt === null) return null;
  const result = run.result;
  if (!result) return 'failed';
  if (result.ok === true) return 'finished';
  if (result.outcome === 'cancelled') return 'cancelled';
  return result.pipelineResult && typeof result.pipelineResult.blockedAt === 'string' ? 'blocked' : 'failed';
}

/**
 * The wrap of `sessionId` that stopped and is still waiting for an answer
 * (#4312), or null. It stops waiting when a new run begins (which replaces the
 * record), when the session ends (the record names another one), when somebody
 * sets it aside, and when the server restarts (the registry is process-local).
 *
 * @param {object|null} run - What {@link get} answers for the project
 * @param {number|null} sessionId - The session that is active now
 * @returns {{runId: string, step: string|null, since: number|null, failed: boolean}|null}
 *   `step` is null for a run that failed without one
 */
function openStop(run, sessionId) {
  if (!run || run.setAside || run.sessionId == null || run.sessionId !== sessionId) return null;
  if (run.outcome !== 'blocked' && run.outcome !== 'failed') return null;
  return {
    runId: run.runId,
    step: run.outcome === 'blocked' ? run.result.pipelineResult.blockedAt : null,
    since: run.finishedAt,
    failed: run.outcome === 'failed'
  };
}

/**
 * Answer a stopped run with "keep working without a wrap" (#4312). The run stays
 * on record, but it no longer waits for anybody, on any device. Nothing is
 * committed, deleted or undone: what the wrap's steps already changed stays.
 *
 * Bound to the run id, as a cancel is: a run that has begun since is never
 * touched. The recorded choices are dropped, because a later wrap is a new one
 * and not a Retry of this one. A repeated call answers as the first did.
 *
 * @param {string} projectName - Registry key
 * @param {string} runId - The stopped run the caller is looking at
 * @returns {{ok: true} | {ok: false, code: 'WRAP_RUN_NOT_FOUND'} | {ok: false, code: 'WRAP_NOT_STOPPED', outcome: string|null}}
 */
function setAside(projectName, runId) {
  const run = _runs.get(projectName);
  if (!run || typeof runId !== 'string' || run.runId !== runId) return { ok: false, code: 'WRAP_RUN_NOT_FOUND' };
  const outcome = outcomeOf(run);
  if (outcome !== 'blocked' && outcome !== 'failed') return { ok: false, code: 'WRAP_NOT_STOPPED', outcome };
  if (run.setAsideAt === null) {
    run.setAsideAt = _internal.now();
    run.options = null;
  }
  return { ok: true };
}

/**
 * Read a project's wrap-run state — the payload behind
 * `GET /api/sessions/:project/wrap/status`.
 *
 * `running` is the reader's question, so it goes through `_isLive`: a wedged
 * run reports `running: false` with `stale: true` beside it. The boolean stays
 * the safe default for every consumer that only asks whether a wrap is in
 * progress, and the one surface that wants to say "started 40 minutes ago and
 * stopped reporting" has `stale` and `startedAt` to say it with.
 *
 * **Interrupted-run recovery (#1816).** Only consulted while this process
 * holds no `_runs` entry for the project — a restart before `finish` leaves a
 * durable checkpoint with no matching `run_settled`, and a fresh `begin` in
 * this process makes the question moot again. The read is memoised per
 * project (`_recovered`): at most one `store.activity.query` per project per
 * process, not one per status poll.
 *
 * `outcome` is {@link outcomeOf}'s one word for how the run ended, null until it
 * has; `setAside` says a stopped run was answered with {@link setAside} (#4312).
 *
 * @param {string} projectName - Registry key
 * @returns {{runId: string|null, running: boolean, stale: boolean, sessionId: number|null, startedAt: number|null, currentStepId: string|null, currentStepStartedAt: number|null, finishedAt: number|null, result: object|null, options: object|null, cancelRequested: boolean, cancellable: boolean, outcome: string|null, setAside: boolean, interrupted: boolean, interruptedStepId: string|null, interruptedCommitStarted: boolean, interruptedAt: string|null}}
 */
function get(projectName) {
  const run = _runs.get(projectName);
  if (!run) {
    const interrupted = _recoverInterrupted(projectName);
    return {
      runId: interrupted ? interrupted.runId : null,
      running: false,
      stale: false,
      sessionId: null,
      startedAt: null,
      currentStepId: null,
      currentStepStartedAt: null,
      finishedAt: null,
      result: null,
      options: null,
      cancelRequested: false,
      cancellable: false,
      outcome: null,
      setAside: false,
      interrupted: Boolean(interrupted),
      interruptedStepId: interrupted ? interrupted.lastStepId : null,
      interruptedCommitStarted: interrupted ? interrupted.commitStarted : false,
      interruptedAt: interrupted ? interrupted.checkpointAt : null
    };
  }
  return {
    runId: run.runId,
    running: _isLive(run),
    stale: _isStale(run),
    sessionId: run.sessionId,
    startedAt: run.startedAt,
    currentStepId: run.currentStepId,
    currentStepStartedAt: run.currentStepStartedAt,
    finishedAt: run.finishedAt,
    result: run.result,
    options: run.options,
    cancelRequested: run.cancelRequested,
    // Only a live run can be cancelled; a finished or wedged one cannot.
    cancellable: _isLive(run) && run.cancellable,
    outcome: outcomeOf(run),
    setAside: run.setAsideAt !== null,
    interrupted: false,
    interruptedStepId: null,
    interruptedCommitStarted: false,
    interruptedAt: null
  };
}

/**
 * The project's interrupted-run recovery verdict, read at most once per
 * project per process (#1816).
 *
 * @param {string} projectName - Registry key
 * @returns {{runId: string, lastStepId: string|null, commitStarted: boolean, checkpointAt: string|null}|null}
 */
function _recoverInterrupted(projectName) {
  if (_recovered.has(projectName)) return _recovered.get(projectName);
  let result = null;
  try {
    result = _internal.readInterruptedCheckpoint(projectName);
  } catch (err) { // prawduct:allow prawduct/broad-except -- a recovery read must never break `get`; an unreadable store answers "nothing interrupted" and is logged
    log.warn('Could not read the wrap-run checkpoint trail for interrupted-run recovery', {
      project: projectName, error: err.message
    });
  }
  _recovered.set(projectName, result);
  return result;
}

/**
 * Attach a listener to one run's event log (#185) — the stream route's
 * whole contract. Synchronous on purpose: the replay snapshot and the
 * listener registration happen in one call, so no event can land between
 * them and be neither replayed nor delivered.
 *
 * Refused (`ok:false`) when the project has no run or the `runId` names a
 * different one — a stream must never be fed another run's events. A
 * finished run is still subscribable: its full log is replayed and
 * `finished` tells the caller to close immediately rather than wait for a
 * `run-done` that has already been delivered.
 *
 * A WEDGED run is `finished` too, and its replay ends with a synthesised
 * `run-done` carrying `stale: true` and no result. Without it the caller would
 * close a stream that never delivered a terminal frame, which a browser reads
 * as a dropped connection and retries forever.
 *
 * @param {string} projectName - Registry key
 * @param {string} runId - The run the caller means to watch
 * @param {object} listener
 * @param {(event: object) => void} listener.onEvent - Called for each live event
 * @param {() => void} listener.onEnd - Called once when the run finishes or is displaced
 * @param {number} [listener.afterSeq=0] - Replay only events with `seq` above this
 *   (a reconnecting client's `Last-Event-ID`)
 * @returns {{ok: false} | {ok: true, replay: object[], finished: boolean, unsubscribe: () => void}}
 */
function subscribe(projectName, runId, listener) {
  const run = _runs.get(projectName);
  if (!run || typeof runId !== 'string' || run.runId !== runId) return { ok: false };
  const afterSeq = Number.isFinite(listener.afterSeq) && listener.afterSeq > 0 ? listener.afterSeq : 0;
  const replay = run.events.filter((ev) => ev.seq > afterSeq);
  if (!_isLive(run)) {
    // A run `finish` settled ends its log with `run-done`, so the route always
    // had a terminal frame to write before closing. A wedged run has no such
    // event and never will, and an `EventSource` treats a close it did not ask
    // for as a blip: it reconnects every few seconds forever, never reaching
    // the fallback its error path would paint. The terminal frame is
    // SYNTHESISED rather than appended — a read must not write to the log, and
    // the run may still settle for real — and it carries no result, because a
    // wedged pipeline's outcome is precisely what nobody knows (#1314).
    if (_isStale(run)) {
      replay.push({ type: EV.RUN_DONE, seq: run.events.length + 1, stale: true, result: null });
    }
    return { ok: true, replay, finished: true, unsubscribe: () => {} };
  }
  const sub = { onEvent: listener.onEvent, onEnd: listener.onEnd };
  run.subscribers.add(sub);
  return {
    ok: true,
    replay,
    finished: false,
    unsubscribe: () => { run.subscribers.delete(sub); }
  };
}

/**
 * Name of the first project with a wrap currently running, or null. Says
 * nothing about a stale run: for a caller that only names the wrap and lets
 * nothing through because there is none.
 * @returns {string|null}
 */
function runningProject() {
  for (const [projectName, run] of _runs) if (_isLive(run)) return projectName;
  return null;
}

/**
 * The same question, asked to let a restart through when there is none.
 * Used by `POST /api/server/restart` to refuse restarting out from
 * under a live pipeline (the incident's first domino).
 *
 * #1321 — a stale project only reads as "restart just let this through" when
 * the restart is ACTUALLY permitted, which depends on the WHOLE registry, not
 * on that one project: a stale project warns only once no OTHER project is
 * known to be live — a live project anywhere refuses the restart regardless of
 * how many stale ones there are, and warning for those would claim an action
 * happened that did not.
 *
 * @returns {string|null}
 */
function anyRunning() {
  const live = runningProject();
  if (live) return live;
  for (const projectName of _runs.keys()) warnStale(projectName, 'restart');
  return null;
}

/**
 * Warn once, the first time an action site treats this project's run as not
 * blocking it BECAUSE the run is stale — never on every poll (#1321).
 *
 * Call this at the moment a site is about to permit something a live run
 * would have refused (a restart, a wake nudge), never speculatively: a
 * project with no run, or a run that is live or already settled, logs
 * nothing. The latch is keyed on `${site}:${projectName}` and holds the
 * `runId` last warned about there, so a NEW run (a confirmed takeover, or a
 * fresh `begin` after the slot freed) warns again if IT ever goes stale, and
 * the same stale run is never warned twice at the same site.
 *
 * @param {string} projectName - Registry key
 * @param {string} site - The caller's own name (e.g. `'restart'`, `'wake'`)
 * @returns {void}
 */
function warnStale(projectName, site) {
  const run = _runs.get(projectName);
  if (!_isStale(run)) return;
  const key = `${site}:${projectName}`;
  if (_staleWarned.get(key) === run.runId) return;
  _staleWarned.set(key, run.runId);
  log.warn('Stale wrap run permitted an action it would previously have blocked', {
    project: projectName,
    site,
    runId: run.runId,
    currentStepId: run.currentStepId,
    ageMs: _internal.now() - run.startedAt
  });
}

/**
 * Test-only: drop all registry state so suites are isolated.
 * @returns {void}
 */
function _resetForTests() {
  for (const [projectName, run] of _runs) _endSubscribers(run, projectName);
  _runs.clear();
  _recovered.clear();
  _staleWarned.clear();
  _displacedCancelled.clear();
}

const _internal = {
  now: () => Date.now(),
  /**
   * Ask the wake monitor to look at a session now (#2086). Required lazily,
   * since the wake monitor reads this registry. Never throws: a look that
   * cannot be requested is one the monitor's timer still makes.
   * @param {string|number} sessionId - The session whose wrap finished
   * @param {string} reason - What happened
   * @returns {void}
   */
  requestWakeScan: (sessionId, reason) => {
    try {
      require('./medusa-wake').requestScan(sessionId, reason);
    } catch (err) {
      log.warn('Could not ask the wake monitor for a scan', { sessionId, reason, error: err.message });
    }
  },
  /**
   * Mint a run id. A seam so tests can pin a known id; production ids are
   * 128 random bits.
   * @returns {string} 32 hex characters
   */
  newRunId: () => crypto.randomBytes(16).toString('hex'),
  /**
   * The store's project id for a registry key, or null. Required lazily:
   * `store` is a large dependency graph this module otherwise has none of,
   * and tests that never call `store.init()` must still be able to `begin`
   * and `emit` (persistence degrades, it does not block the wrap).
   * @param {string} projectName - Registry key
   * @returns {number|null}
   */
  projectIdFor: (projectName) => {
    const project = require('./store').projects.getByName(projectName);
    return project ? project.id : null;
  },
  /**
   * Write one durable checkpoint for a run (#1816): `begin`, every
   * `step-start`, and the moment it passes its cancel boundary. Never throws —
   * an unreadable or uninitialised store degrades the restart-recovery report,
   * never the wrap itself — and a project the store does not know (an
   * unregistered test fixture) is a silent no-op, not a logged one: that case
   * is routine in this module's own test suite.
   * @param {string} projectName - Registry key
   * @param {object} run - Registry entry
   * @returns {void}
   */
  persistCheckpoint: (projectName, run) => {
    try {
      const projectId = _internal.projectIdFor(projectName);
      if (projectId == null) return;
      require('./store').activity.log({
        projectId,
        sessionId: run.sessionId,
        eventType: EVENT_CHECKPOINT,
        detail: {
          runId: run.runId,
          currentStepId: run.currentStepId,
          committed: run.cancellable === false
        }
      });
    } catch (err) { // prawduct:allow prawduct/broad-except -- a checkpoint write must never break the wrap it is recording; the restart-recovery report degrades instead
      log.warn('Could not persist a wrap-run checkpoint', { project: projectName, runId: run.runId, error: err.message });
    }
  },
  /**
   * Durably pin this run's beginning for `lib/lifecycle-handoff.js`'s own
   * open handoff (if any) on this project -- {@link persistCheckpoint}'s
   * activity-log row proves the SAME fact, but that table prunes per
   * event_type GLOBALLY across every project, so unrelated fleet wraps can
   * displace it before a delayed/restarted delegate ever asks. A lazy
   * require, the same reason `store` itself is required lazily in this
   * module: `lifecycle-handoff.js` is a large, separate dependency graph
   * this registry otherwise has none of, and a project this module does
   * not know (a test fixture) is a silent no-op. Never throws, like
   * {@link persistCheckpoint}.
   * @param {string} projectName - Registry key
   * @param {number} sessionId - The session the wrap targets
   * @returns {void}
   */
  pinHandoffEvidence: (projectName, sessionId) => {
    try {
      const projectId = _internal.projectIdFor(projectName);
      if (projectId == null) return;
      require('./lifecycle-handoff').pinInitiationEvidence(projectId, sessionId, 'wrap');
    } catch (err) { // prawduct:allow prawduct/broad-except -- pinning a handoff's evidence must never break the wrap it is recording
      log.warn('Could not pin lifecycle-handoff wrap evidence', { project: projectName, sessionId, error: err.message });
    }
  },
  /**
   * Mark a run settled in the durable trail (#1816), so a later restart's
   * recovery read never calls it interrupted. Never throws, like
   * {@link persistCheckpoint}.
   * @param {string} projectName - Registry key
   * @param {string} runId - The run that just reached `finish`
   * @returns {void}
   */
  markSettled: (projectName, runId) => {
    try {
      const projectId = _internal.projectIdFor(projectName);
      if (projectId == null) return;
      require('./store').activity.log({ projectId, eventType: EVENT_SETTLED, detail: { runId } });
    } catch (err) { // prawduct:allow prawduct/broad-except -- marking settled must never break finish(); worst case a later recovery read over-reports an interruption that already resolved
      log.warn('Could not mark a wrap run settled', { project: projectName, runId, error: err.message });
    }
  },
  /**
   * The newest checkpoint for a project, if it names a `runId` with no
   * matching `run_settled` row — i.e. a run a restart cut off before `finish`
   * (#1816). Throws on an unreadable or uninitialised store; the only caller,
   * `_recoverInterrupted`, catches it and reports "nothing interrupted".
   * @param {string} projectName - Registry key
   * @returns {{runId: string, lastStepId: string|null, commitStarted: boolean, checkpointAt: string|null}|null}
   */
  readInterruptedCheckpoint: (projectName) => {
    const projectId = _internal.projectIdFor(projectName);
    if (projectId == null) return null;
    const store = require('./store');
    // `query`'s `ORDER BY created_at DESC` has one-second resolution — ties
    // within the same second have no total order from it — so the newest row
    // is found by `id` (AUTOINCREMENT, monotonic with insertion) instead, the
    // same correction `lib/stranded-wraps.js#_rows` applies to the same API.
    const checkpoints = store.activity.query({ projectId, eventType: EVENT_CHECKPOINT, limit: 50 })
      .filter((r) => r && r.detail && typeof r.detail.runId === 'string')
      .sort((a, b) => b.id - a.id);
    if (checkpoints.length === 0) return null;
    const latest = checkpoints[0];
    const settled = store.activity.query({ projectId, eventType: EVENT_SETTLED, limit: 50 })
      .some((r) => r && r.detail && r.detail.runId === latest.detail.runId);
    if (settled) return null;
    return {
      runId: latest.detail.runId,
      lastStepId: latest.detail.currentStepId || null,
      commitStarted: latest.detail.committed === true,
      checkpointAt: latest.createdAt || null
    };
  }
};

module.exports = {
  begin, emit, requestCancel, admitStep, isCancelRequested, finish, get, outcomeOf, openStop, setAside, subscribe, runningProject, anyRunning, warnStale,
  STALE_RUN_MS, EVENT_CHECKPOINT, EVENT_SETTLED, _resetForTests, _internal
};
