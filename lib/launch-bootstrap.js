'use strict';

/**
 * The automatic bootstrap at launch (#1825 B3).
 *
 * A launch that selected its engine's native startup channel — the launch row
 * says `startupDelivery: 'native'`, decided when the channel started and the
 * sequence applied, and frozen in the same transaction that bound the sequence
 * — gets its first turn from ONE automatic fire of the operator's startup
 * prompt through `startupPrompt.fire`, the same service the dashboard and the
 * API use. Nothing is typed into that pane: not the prime, not the kickoff,
 * and (`launch-unready`) not the nudge. The engine's own receipt, on the fire
 * row, is what says the prompt arrived.
 *
 * A launch that selected the keystroke path (`legacy`) is left exactly as it
 * was — the paste or the kickoff runs — and this module's one job for it is to
 * RECORD why it could not go native: the same service is asked with the same
 * internal caller, and its typed `unsupported` or `blocked` answer is the
 * durable reason (S3, Architect F4). This module never writes a fire row itself.
 *
 * Prerequisite for a native send: the pane must have been found ready. Where
 * the engine's adapter can prove that itself (its launch's thread idle, and
 * the launch's pane positively showing an empty composer), its answer is the
 * gate, and an adapter that has that read and cannot answer is a gate that
 * did not pass: nothing is sent, and no other gate is consulted in its place.
 * Only an engine whose adapter has no such read keeps the at-rest marker gate
 * (`_awaitPaneReady`). Either gate that does not pass still produces the
 * audited attempt, carried into the service as a launch-only pre-send result,
 * which settles the row `blocked` with `pane_not_ready` and never asks the
 * adapter to send. A pane that was seen not ready is tried again for a short,
 * bounded while. After that nothing is tried on a guess: once the launch is past
 * its unready window, {@link recoverUnready} only LOOKS, about once a minute,
 * and fires when the look says the session is ready (#4317). There is no
 * keystroke fallback: the launch panel shows the reason, and a human may Fire.
 *
 * Like the kickoff, this is at-most-once per session, claimed before the send
 * and given back only where nothing could have reached the engine.
 *
 * This module also owns a second, unrelated thing (#1693): `OPENING_ORDER`,
 * the single sequence every launch-surface narration renders from, so the
 * name collision with that feature's dispatch is resolved by sharing the
 * file rather than a new one.
 *
 * @module lib/launch-bootstrap
 */

const crypto = require('node:crypto');
const { createLogger } = require('./logger');

const log = createLogger('launch-bootstrap');

/**
 * The launch's opening order (#1693): the stages every surface narrates, in
 * sequence. Four call sites render this — the prime's own ordering block
 * (`lib/sessions.js`), the all-acked and already-attested pages
 * (`lib/launch-sequence.js`), and the kickoff line (`lib/launch-kickoff.js`)
 * — and before this array existed none of them owned the order, so it
 * drifted: #1680's review caught it three times running, each round on the
 * sibling the previous fix had just pointed at. A surface still writes its
 * own framing per stage (a prime section, a CLI page and a tmux one-liner
 * each need a different one), but walks this array to decide what comes
 * before what, so reordering a stage — or discovering a fifth one — is one
 * edit here rather than a silent, independent one per surface.
 * @type {ReadonlyArray<'banner'|'sequence'|'freshness'|'propose'>}
 */
const OPENING_ORDER = Object.freeze(['banner', 'sequence', 'freshness', 'propose']);

/**
 * Where a stage sits in the opening order, for a renderer that wants to
 * assert its own output follows it rather than restate the sequence.
 * @param {string} id - One of `OPENING_ORDER`
 * @returns {number} -1 if `id` is not a recognized stage
 */
function openingOrderIndex(id) {
  return OPENING_ORDER.indexOf(id);
}

/**
 * The letter a prime-style renderer labels a stage with, by its position in
 * `OPENING_ORDER` — so relabeling is a side effect of reordering the array,
 * never a second hand-edit.
 * @param {string} id - One of `OPENING_ORDER`
 * @returns {string} e.g. `'(a)'`
 */
function openingOrderLetter(id) {
  const i = openingOrderIndex(id);
  if (i < 0) throw new Error(`launch-bootstrap: "${id}" is not a stage in OPENING_ORDER`);
  return `(${String.fromCharCode(97 + i)})`;
}

/**
 * The verbatim close every surface uses once it reaches the opening order's
 * last stage — identical across the three surfaces that narrate it
 * mid-sentence (the all-acked page, the already-attested page, the kickoff
 * line). The prime's own ordering block frames stage `propose` differently,
 * because unlike the other three it renders before the task step's actual
 * proposal exists to describe.
 * @type {string}
 */
const RESUME_AND_STOP = 'emit the resume proposal the task step describes, and stop there for the operator';

/**
 * The verbatim placeholder for the preflight verdict in a `tc start ready`
 * command, shared by every surface that writes the command out in full.
 * @type {string}
 */
const READY_VERDICT_PLACEHOLDER = 'the preflight verdict step 3 stated';

/**
 * The verbatim close of an acknowledgement instruction once the command a
 * step prints is the detail left for the agent to find — shared by the
 * prime's own stage `sequence` and the kickoff line.
 * @type {string}
 */
const STEP_COMMAND_CLOSE = 'the command that step prints';

/**
 * What each outcome means, keyed by the code `bootstrap` returns.
 * @type {Record<string, string>}
 */
const OUTCOME_MEANINGS = Object.freeze({
  fired: 'the startup prompt was fired once through the engine\'s native channel; the fire row carries the engine\'s receipt',
  'not-sent': 'the one automatic attempt was recorded and nothing was sent; the fire row names the blocker (the pane gate, the adapter\'s own pre-send check, or its last look before the send)',
  'legacy-recorded': 'this launch keeps the keystroke path; why it could not go native is recorded on a fire row',
  'no-sequence': 'this launch has no sequence to read, so there is nothing to bootstrap and nothing to record',
  'already-fired': 'this launch has had its one automatic attempt',
  'session-gone': 'the session or its launch was gone when the bootstrap ran',
  'service-refused': 'the fire service refused the attempt for a reason that is not a launch outcome; the log names the code and nothing was sent',
  'control-refused': 'the control gate (HELD, STOPPED, or UNAVAILABLE) refused the attempt before anything was sent',
  'retry-scheduled': '(#3581) the attempt saw pane_not_ready; a bounded, detached background retry for this launch is now running, and this call returned without waiting for it',
  'retry-in-progress': '(#3581) a bounded background retry for this launch is already running; this call changed nothing',
  'look-scheduled': '(#4317) one look at whether this launch can be started now is under way; it fires only on a ready answer, and this call returned without waiting for it',
  'look-in-progress': '(#4317) a look at this launch is still under way; this call changed nothing',
  'look-waiting': '(#4317) the last look at this launch is recent; the next one is not due yet'
});

/**
 * What the bounded, detached native `pane_not_ready` retry loop (#3581)
 * settles on, once it stops -- distinct from `OUTCOME_MEANINGS`, which
 * `bootstrap()`/`retryKickoff()` return SYNCHRONOUSLY and promptly, never
 * blocking on this loop. Observable via `_retryState` and the
 * `launch.bootstrap-retry` activity entry the loop logs on every terminal
 * state.
 * @type {Record<string, string>}
 */
const RETRY_OUTCOME_MEANINGS = Object.freeze({
  succeeded: 'a later attempt found the pane ready and fired',
  exhausted: 'every attempt saw pane_not_ready and the bound (the attempt cap or the wall-clock ceiling) was reached with no fire',
  'lifecycle-abort': 'the sequence disappeared, was replaced, its cursor advanced, or a fire already active/applied for it was found -- something else took this launch past the point a retry could still matter',
  'control-refusal': 'the control gate refused an attempt (HELD, STOPPED, or UNAVAILABLE) and the loop stopped without sending',
  'non-retryable': 'a later attempt returned something other than pane_not_ready or a fire, and the loop stopped to surface that rather than keep retrying',
  waiting: '(#4317) the start text has not been sent and the fire row says why; TangleClaw goes on looking and sends it when the session is ready. Logged once for each reason',
  stopped: '(#4317) a person stopped the turn of the start text in the pane, so TangleClaw does not send it again by itself for this launch; Fire startup prompt and retry-kickoff still do',
  unmeasured: '(#4269) the engine version draws a screen TangleClaw has not measured, so no attempt was made: another automatic fire would be held for the same reason, and the launch\'s own fire row says what the operator does'
});

/**
 * How many sessions to remember having bootstrapped; see `launch-kickoff`.
 * @type {number}
 */
const FIRED_MEMORY = 512;

/** Sessions that have had their one automatic attempt (in-memory; the durable record is the fire row). @type {Set<number>} */
const _fired = new Set();

/**
 * In-process, per-SEQUENCE (the launch identity, Arc's binding correction
 * #3581 -- never merely sessionId, since a session's fresh launch and the
 * fire history belong to its sequence) one-flight state for the bounded
 * native `pane_not_ready` retry. Purely a THIS-PROCESS dedup lock, never the
 * source of truth for "was this ever attempted": a process restart resets
 * every entry to absent (read as `idle`), and the durable fire rows
 * (`firesForSession`/`activeFire`) are read fresh on every call to decide
 * real eligibility. Only `retrying` blocks a new call from starting its own
 * loop; `exhausted`/`succeeded` (or no entry, `idle`) all permit a fresh
 * attempt -- the durable eligibility check is what actually stops a
 * pointless re-fire once something has truly succeeded.
 * @type {Map<number, {state: 'retrying'|'exhausted'|'succeeded'|'unmeasured', attempts: number, done: Promise<string>}>}
 */
const _retryState = new Map();

/**
 * How many settled (`exhausted`/`succeeded`) `_retryState` entries to
 * remember before the oldest are pruned; see `FIRED_MEMORY`'s identical
 * purpose for `_fired`. A `retrying` entry is a live one-flight lock, never
 * evicted by this cap: pruning only ever removes settled history, so a
 * process with more than this many sequences retrying AT ONCE temporarily
 * exceeds it rather than dropping a live lock -- the bound is on unbounded
 * settled-history growth, not on concurrency.
 * @type {number}
 */
const RETRY_STATE_MEMORY = 512;

/**
 * Evict the oldest SETTLED entries of a per-sequence map once it exceeds
 * `RETRY_STATE_MEMORY`, oldest-insertion-order first (`Map` iteration
 * order), skipping over any live entry rather than evicting it.
 * @param {Map<number, object>} map - `_retryState` or `_looks`.
 * @param {(state: object) => boolean} live - Whether an entry is a one-flight lock now.
 * @returns {void}
 */
function _pruneSettled(map, live) {
  if (map.size <= RETRY_STATE_MEMORY) return;
  for (const [key, state] of map) {
    if (map.size <= RETRY_STATE_MEMORY) break;
    if (!live(state)) map.delete(key);
  }
}

/**
 * The recovery's looks at each unready launch, by sequence (#4317): whether one
 * is under way, when the next is due, and how many there were. In this process
 * only. What must survive a restart is read from the fire rows: how many
 * retry loops the recovery started, and which refusals it has recorded.
 * @type {Map<number, {looking: boolean, nextAt: number, looks: number, done: (Promise<string>|null)}>}
 */
const _looks = new Map();

/** How long after the start of a look the next one is due: soon after the first, then once a minute. */
const LOOK_GAPS_MS = Object.freeze([15_000, 60_000]);

/**
 * How much sooner than that a look may start. The monitor asks every 15 seconds,
 * so a look that was due a moment after a tick would wait for the next one.
 */
const LOOK_SLACK_MS = 2000;

/**
 * How many retry loops the recovery starts for one launch whose readiness
 * cannot be read at all. A launch that can be read needs none: it is looked at.
 */
const BLIND_LOOP_LIMIT = 3;

/**
 * How many fires in a row the recovery sends off on a ready look before it stops
 * trying on that evidence. A look and a fire make the same checks, so one that is
 * refused after a ready look is a fault that trying again does not clear; a turn
 * that failed counts the same, or it would be sent again every minute. A look that found the session not ready in between starts the count
 * again: somebody may have been typing.
 */
const READY_ATTEMPT_LIMIT = 3;

/**
 * How many times the recovery records why one launch is still waiting. A reason
 * is recorded when it is not the one recorded last, so two that take turns would
 * otherwise add a row a minute for as long as the session is open.
 */
const WAITING_ROW_LIMIT = 10;

/**
 * Fixed interval between bounded retry attempts.
 * @type {number}
 */
const RETRY_INTERVAL_MS = 4_000;

/**
 * Attempt cap for the bounded retry loop, independent of the wall-clock
 * ceiling -- the loop stops the moment EITHER bound is reached.
 * @type {number}
 */
const RETRY_ATTEMPT_CAP = 10;

/**
 * Wall-clock ceiling for the bounded retry loop (~45-60s per #3581's own
 * acceptance criterion), independent of the attempt cap.
 * @type {number}
 */
const RETRY_CEILING_MS = 45_000;

/**
 * The deterministic key of a launch's automatic attempt (Architect F3): the
 * launch, at the prompt revision it fired. A replay of the same key returns
 * the same row and never reinjects.
 *
 * The legacy, attempt-1 form (`launch-<sequence>-r<revision>`) is preserved
 * EXACTLY as it already is -- every existing row/test keeps its key. Only
 * attempt 2+ (the bounded retry, #3581) adds a `-a<N>` suffix, so a retried
 * attempt gets its OWN key rather than replaying attempt 1's stored,
 * already-blocked result (`lib/startup-prompt.js`'s own idempotency guard
 * would otherwise return the first row forever).
 *
 * An attempt of the recovery also says what started it (`by`, #4317): `m<K>`
 * for the K-th retry loop, `look` for a ready look. The row is the durable
 * record both limits are counted from.
 * @param {number} sequenceId - Launch-sequence row id.
 * @param {number} revision - Prompt revision.
 * @param {number} [attemptNumber] - 1 (or omitted) for the legacy key; 2+ for a bounded retry.
 * @param {string|null} [by] - What in the recovery started this attempt.
 * @returns {string}
 */
function attemptKey(sequenceId, revision, attemptNumber, by = null) {
  if (by) return `launch-${sequenceId}-r${revision}-${by}-a${attemptNumber}`;
  return attemptNumber && attemptNumber > 1
    ? `launch-${sequenceId}-r${revision}-a${attemptNumber}`
    : `launch-${sequenceId}-r${revision}`;
}

/**
 * The next attempt number for this sequence's native automatic attempts,
 * derived from the DURABLE fire rows -- never from in-process state, so a
 * process restart mid-retry re-derives the correct next number rather than
 * restarting at 1 and colliding with a key that already exists
 * (Arc's binding correction, #3581: "derive N from same-sequence
 * callerKind=launch rows across revisions").
 * @param {number} sessionId
 * @param {number} sequenceId
 * @returns {number}
 */
function _nextAttemptNumber(sessionId, sequenceId) {
  const rows = _internal.firesForSession(sessionId);
  const priorAttempts = rows.filter((r) => r.sequenceId === sequenceId && r.callerKind === 'launch').length;
  return priorAttempts + 1;
}

/**
 * Whether this sequence already has a fire that makes a NEW attempt moot --
 * one still active (pending/dispatching/indeterminate/accepted), or one that
 * has already applied, AT ANY REVISION and regardless of caller kind (Arc's
 * binding correction, #3581: "`appliedFire(sequenceId,currentRevision)`
 * alone is insufficient if the prompt changed after delivery" -- a revision-
 * scoped check would miss a fire that applied an EARLIER revision after this
 * attempt's own revision read).
 * @param {number} sessionId
 * @param {number} sequenceId
 * @returns {boolean}
 */
function _hasMootingFire(sessionId, sequenceId) {
  if (_internal.activeFire(sequenceId)) return true;
  return _internal.firesForSession(sessionId).some((r) => r.sequenceId === sequenceId && r.outcome === 'applied');
}

/**
 * Bootstrap a freshly launched session — once.
 *
 * Never throws and never rejects: a launch must not fail on this, so every
 * failure resolves to a code instead.
 * @param {object} args
 * @param {number} args.sessionId - The session, and the one-shot key
 * @param {number} args.projectId - Its project
 * @param {string} args.projectName - The project name the fire route is keyed by
 * @param {string|null} args.tmuxName - The tmux session name, or null for a web UI session
 * @param {string} args.engineId - Which engine is driving the pane
 * @param {boolean} args.hasSequence - Whether this launch has a sequence to read
 * @param {'legacy'|'native'} args.startupDelivery - The path the launch selected
 * @returns {Promise<string>} A code from `OUTCOME_MEANINGS`
 */
async function bootstrap(args) {
  const { sessionId, projectId, projectName, tmuxName, engineId, hasSequence, startupDelivery } = args;
  if (!hasSequence) return 'no-sequence';
  if (_fired.has(sessionId)) return 'already-fired';
  // Claimed BEFORE the send: the question is whether a second turn could ever
  // be submitted, and the answer must be no while the first is in flight.
  _fired.add(sessionId);
  while (_fired.size > FIRED_MEMORY) _fired.delete(_fired.values().next().value);

  const native = startupDelivery === 'native';
  let sequence;
  try {
    sequence = _internal.getSequence(sessionId);
  } catch (err) {
    log.warn('launch-bootstrap: the launch sequence could not be read', { session: sessionId, error: err.message });
    sequence = null;
  }
  if (!sequence) {
    _fired.delete(sessionId);
    return 'session-gone';
  }

  // The pane gate is the native path's prerequisite. A legacy launch is not
  // waiting on anything: its record is written now, and its paste or kickoff
  // runs on its own timers.
  const paneGate = native ? await _paneGate({ sessionId, sequenceId: sequence.id, tmuxName, engineId }) : null;

  const outcome = await _attempt({ sessionId, projectId, projectName, sequence, paneGate, native, attemptNumber: 1 });
  _internal.logActivity({
    projectId,
    sessionId,
    eventType: 'launch.bootstrap',
    detail: { sequenceId: sequence.id, startupDelivery, outcome: outcome.code, fireId: outcome.fireId, reasonCode: outcome.reasonCode }
  });
  log.info('Launch bootstrap outcome', {
    project: projectName, session: sessionId, startupDelivery, outcome: outcome.code,
    reasonCode: outcome.reasonCode, meaning: OUTCOME_MEANINGS[outcome.code]
  });

  // (#3581) A native attempt that saw pane_not_ready is no longer terminal:
  // a bounded, detached retry is armed instead, and THIS call still returns
  // promptly, never awaiting it (Arc's binding correction: "bootstrap/
  // recovery callers do not await the full <=60s window"). Gated on the
  // INITIAL paneGate's own structured `unavailable` fact, never on
  // `outcome.reasonCode` alone: the fire service stamps the same
  // `pane_not_ready` reasonCode whether the pane was genuinely OBSERVED
  // not-ready or the adapter couldn't read it at all (unknown), threw, or
  // the marker gate itself was unavailable -- only a real, observable
  // not-ready fact is retryable; an unavailable/unobservable one is not an
  // affirmative pane-observed-not-ready fact and must not arm a retry that
  // creates up to `RETRY_ATTEMPT_CAP` additional durable fire rows for a
  // condition that was never actually observed.
  if (native && outcome.code === 'not-sent' && outcome.reasonCode === 'pane_not_ready' && paneGate && paneGate.unavailable !== true) {
    return _armRetry({ sessionId, projectId, projectName, sequence, cursor: sequence.cursor });
  }
  return outcome.code;
}

/**
 * Arm the bounded native retry for a sequence that just saw `pane_not_ready`
 * -- shared by `bootstrap()`'s own first attempt and `retryKickoff()`'s
 * later recovery call. One flight per sequence: a sequence already
 * `retrying` returns `'retry-in-progress'` immediately rather than starting
 * a second concurrent loop.
 * @param {{sessionId: number, projectId: number, projectName: string, sequence: object, cursor: (number|undefined), askGate?: boolean, by?: (string|null), asked?: boolean}} a
 *   `askGate`: the caller has not just asked the launch gate, so the loop asks it once before its first attempt.
 *   `by`: what in the recovery started this loop, for its attempts' keys.
 *   `asked`: a person asked for it, so a start text that was stopped in the pane does not end it.
 * @returns {string} `'retry-scheduled'` or `'retry-in-progress'`
 */
function _armRetry(a) {
  const { sessionId, projectId, projectName, sequence, cursor, askGate = false, by = null, asked = false } = a;
  const existing = _retryState.get(sequence.id);
  if (existing && existing.state === 'retrying') return 'retry-in-progress';
  const state = { state: 'retrying', attempts: 1, done: null };
  _retryState.set(sequence.id, state);
  _pruneSettled(_retryState, (s) => s.state === 'retrying');
  state.done = _runRetryLoop({ sessionId, projectId, projectName, sequence, startCursor: typeof cursor === 'number' ? cursor : sequence.cursor, state, askGate, by, asked, repeated: !!existing && existing.state === 'unmeasured' });
  return 'retry-scheduled';
}

/**
 * The bounded, detached retry loop itself (#3581): re-validates everything
 * fresh before every attempt, never trusting that the first attempt's
 * context is still true. Scheduled via the injectable `_internal.setTimeout`
 * seam so tests can drive it to completion deterministically, with no real
 * wall-clock wait.
 * @param {object} a - `sessionId, projectId, projectName, sequence, startCursor, state, askGate, by, asked`, and `repeated`: the
 *   recovery before this one already settled `unmeasured`, so settling that way again is not logged a second time.
 * @returns {Promise<string>} A code from `RETRY_OUTCOME_MEANINGS`
 */
function _runRetryLoop(a) {
  const { sessionId, projectId, projectName, sequence: capturedSequence, startCursor, state, askGate, by, asked, repeated } = a;
  const startedAt = _internal.now();

  return new Promise((resolve) => {
    const settle = (code, extra = {}) => {
      state.state = code === 'succeeded' || code === 'unmeasured' ? code : 'exhausted';
      if (code === 'unmeasured' && repeated) return resolve(code);
      _internal.logActivity({
        projectId, sessionId,
        eventType: 'launch.bootstrap-retry',
        detail: { sequenceId: capturedSequence.id, outcome: code, attempts: state.attempts, ...extra }
      });
      log.info('Launch bootstrap retry settled', {
        project: projectName, session: sessionId, sequence: capturedSequence.id,
        outcome: code, attempts: state.attempts, meaning: RETRY_OUTCOME_MEANINGS[code]
      });
      resolve(code);
    };

    let gateAsked = !askGate;
    const tick = async () => {
      // Asked before everything below is re-read, so nothing is judged on
      // facts that are as old as this look (#4269).
      if (!gateAsked) {
        gateAsked = true;
        if (await _screenUnmeasured(sessionId, capturedSequence)) return settle('unmeasured');
      }
      // Re-read the sequence fresh -- never trust the captured one past this point.
      let sequence;
      try {
        sequence = _internal.getSequence(sessionId);
      } catch (err) {
        log.warn('launch-bootstrap: retry could not re-read the launch sequence', { session: sessionId, error: err.message });
        sequence = null;
      }
      if (!sequence || sequence.id !== capturedSequence.id) return settle('lifecycle-abort', { reason: sequence ? 'replaced' : 'disappeared' });
      if (sequence.cursor !== startCursor) return settle('lifecycle-abort', { reason: 'cursor-advanced' });
      if (_hasMootingFire(sessionId, sequence.id)) return settle('lifecycle-abort', { reason: 'fire-already-active-or-applied' });
      if (!asked && _stoppedByPerson(sessionId, sequence.id)) return settle('stopped');

      // Strict pre-attempt wall-clock gate (#3591): the post-attempt check
      // below only catches the ceiling once an attempt has already finished,
      // so a single slow fire (a slow service round trip, a slow control
      // check) could otherwise push total wall-clock time well past
      // RETRY_CEILING_MS before the loop gives up. This is a second layer,
      // not a replacement -- it stops an already-expired budget from firing
      // one more attempt; the post-attempt check still bounds the common case.
      if (_internal.now() - startedAt >= RETRY_CEILING_MS) return settle('exhausted');

      // Fail-closed, immediately before this loop's own fire attempt --
      // HELD, STOPPED, and UNAVAILABLE all terminate without a send.
      const refusal = _internal.controlCheck(projectId);
      if (refusal) return settle('control-refusal', { controlCode: refusal.code });

      // Re-check the ceiling AFTER controlCheck too (PRR-A, #3591 R2): a slow
      // control check is itself real wall-clock time, named in the comment
      // above as exactly the kind of slow step this gate exists to catch --
      // the check above this one cannot see time controlCheck itself spent.
      if (_internal.now() - startedAt >= RETRY_CEILING_MS) return settle('exhausted');

      const attemptNumber = _nextAttemptNumber(sessionId, sequence.id);

      // Re-check the ceiling once more, immediately before _attempt (PRR-A,
      // #3591 R3): _nextAttemptNumber's own firesForSession read is a
      // durable store read, real wall-clock time just like controlCheck
      // above -- this is the LAST thing that runs before the fire call, so
      // nothing after it can push the clock past the ceiling unseen.
      if (_internal.now() - startedAt >= RETRY_CEILING_MS) return settle('exhausted');

      const outcome = await _attempt({ sessionId, projectId, projectName, sequence, paneGate: null, native: true, attemptNumber, by });
      if (outcome.code === 'fired') return settle('succeeded', { fireId: outcome.fireId });
      if (outcome.code !== 'not-sent' || outcome.reasonCode !== 'pane_not_ready') return settle('non-retryable', { outcomeCode: outcome.code, reasonCode: outcome.reasonCode });

      state.attempts += 1;
      if (state.attempts > RETRY_ATTEMPT_CAP || _internal.now() - startedAt >= RETRY_CEILING_MS) return settle('exhausted');

      const t = _internal.setTimeout(tick, RETRY_INTERVAL_MS);
      if (t && t.unref) t.unref();
    };

    const t = _internal.setTimeout(tick, RETRY_INTERVAL_MS);
    if (t && t.unref) t.unref();
  });
}

/**
 * Whether the launch gate, asked for one look now, says this launch's engine
 * version draws a screen TangleClaw has not measured (#4269). Only that answer
 * stops a recovery before its first attempt. Every other one, a gate that
 * could not answer included, leaves the attempts to decide as they always did.
 * @param {number} sessionId - The session.
 * @param {object} sequence - Its launch-sequence row.
 * @returns {Promise<boolean>}
 */
async function _screenUnmeasured(sessionId, sequence) {
  const asked = await _askGateOnce(sessionId, sequence);
  return !!asked && asked.unmeasured === true;
}

/**
 * The launch gate, asked for one look now instead of a whole window.
 * @param {number} sessionId - The session.
 * @param {object} sequence - Its launch-sequence row.
 * @returns {Promise<object|null>} The gate's answer, or null when there was none.
 */
async function _askGateOnce(sessionId, sequence) {
  try {
    const session = _internal.getSession(sessionId);
    if (!session) return null;
    return await _internal.launchGate({ sessionId, sequenceId: sequence.id, engineId: session.engineId, windowMs: 0 });
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- a gate that threw decides nothing; whoever fires re-checks everything
    log.warn('launch-bootstrap: the launch-readiness read before a recovery threw', { session: sessionId, error: err.message });
    return null;
  }
}

/**
 * A native launch's kickoff tried again because a person asked (#3581): the
 * `retry-kickoff` route. What the unready monitor calls is
 * {@link recoverUnready}, and what is asked for here counts against none of its
 * limits. Re-reads the session/sequence itself and uses the bounded loop and
 * `startupPrompt.fire` directly -- never `assessPaneIdle`/`injectLine`, and
 * never a raw pane write. Re-validates every gate fresh; does not trust
 * `_fired` membership, since the whole point is a legitimate SECOND attempt
 * after the first one's bound was exhausted, or a first real attempt for a
 * sequence that was never kicked off at all.
 *
 * Deliberately NOT async: every check here is synchronous (the actual
 * bounded retry, once armed, runs detached and is never awaited), so the
 * caller reads its real status back immediately.
 * @param {number} sessionId
 * @returns {string} A code from `OUTCOME_MEANINGS`
 */
function retryKickoff(sessionId) {
  let sequence;
  try {
    sequence = _internal.getSequence(sessionId);
  } catch (err) {
    log.warn('launch-bootstrap: retryKickoff could not read the launch sequence', { session: sessionId, error: err.message });
    sequence = null;
  }
  if (!sequence) return 'session-gone';

  const existing = _retryState.get(sequence.id);
  if (existing && existing.state === 'retrying') return 'retry-in-progress';
  if (_hasMootingFire(sessionId, sequence.id)) return 'already-fired';

  const refusal = _internal.controlCheck(sequence.projectId);
  if (refusal) return 'control-refused';

  const project = _internal.getProject(sequence.projectId);
  if (!project) return 'session-gone';

  return _armRetry({ sessionId, projectId: sequence.projectId, projectName: project.name, sequence, cursor: sequence.cursor, askGate: true, asked: true });
}

/**
 * One look for a launch the unready monitor found (#4317), started here and not
 * waited for. Called about every 15 seconds for as long as the launch is unready;
 * most calls find that no look is due.
 *
 * A look writes no fire row and sends nothing by itself. What follows from it:
 *
 * - ready, and nothing else would refuse a fire: one fire is made.
 * - not ready, or a fire would be refused: that is recorded once for each reason,
 *   with what the operator can do, and the looking goes on. So somebody who
 *   answers a sign-in question an hour later still gets the start text.
 * - a turn of the start text was stopped in the pane: nothing is sent any more, and
 *   that is said once.
 * - the launch gate could not answer at all: the bounded retry loop decides, as it
 *   did before there were looks, at most `BLIND_LOOP_LIMIT` times per launch.
 * @param {number} sessionId - The session.
 * @returns {string} A code from `OUTCOME_MEANINGS`
 */
function recoverUnready(sessionId) {
  let sequence;
  try {
    sequence = _internal.getSequence(sessionId);
  } catch (err) {
    log.warn('launch-bootstrap: the recovery could not read the launch sequence', { session: sessionId, error: err.message });
    sequence = null;
  }
  if (!sequence) return 'session-gone';
  const retry = _retryState.get(sequence.id);
  if (retry && retry.state === 'retrying') return 'retry-in-progress';
  const look = _looks.get(sequence.id) || { looking: false, nextAt: 0, looks: 0, done: null };
  if (look.looking) return 'look-in-progress';
  if (_internal.now() < look.nextAt) return 'look-waiting';
  if (_hasMootingFire(sessionId, sequence.id)) return 'already-fired';
  if (_internal.controlCheck(sequence.projectId)) return 'control-refused';
  const project = _internal.getProject(sequence.projectId);
  if (!project) return 'session-gone';

  _looks.set(sequence.id, look);
  _pruneSettled(_looks, (s) => s.looking);
  look.looking = true;
  look.nextAt = _internal.now() + LOOK_GAPS_MS[Math.min(look.looks, LOOK_GAPS_MS.length - 1)] - LOOK_SLACK_MS;
  look.looks += 1;
  look.done = _look({ sessionId, projectId: sequence.projectId, projectName: project.name, sequence }).catch((err) => {
    // prawduct:allow prawduct/broad-except -- a look that failed decides nothing; the next one is due as usual
    log.warn('launch-bootstrap: a look at an unready launch failed', { session: sessionId, error: err.message });
    return 'service-refused';
  }).finally(() => {
    look.looking = false;
  });
  return 'look-scheduled';
}

/**
 * The look itself; see {@link recoverUnready}.
 * @param {{sessionId: number, projectId: number, projectName: string, sequence: object}} launch - The launch, as it was when the look began.
 * @returns {Promise<string>} A code from `OUTCOME_MEANINGS` or `RETRY_OUTCOME_MEANINGS`
 */
async function _look(launch) {
  const { sessionId, sequence } = launch;
  if (_stoppedByPerson(sessionId, sequence.id)) return _sayWaiting(launch, { reasonCode: 'turn_interrupted', why: STOPPED_TEXT, stopped: true });
  const asked = await _askGateOnce(sessionId, sequence);
  const seen = asked && asked.answer === 'not-ready' && (asked.unavailable !== true || asked.unmeasured === true);
  if (seen) return _sayWaiting(launch, { reasonCode: 'pane_not_ready', why: asked.whole || asked.observation, remedy: asked.whole ? null : asked.remedy });
  if (!asked || asked.answer !== 'ready') {
    const loops = _blindLoops(sessionId, sequence.id);
    if (loops < BLIND_LOOP_LIMIT) return _overtaken(launch) || _armRetry({ ...launch, cursor: sequence.cursor, by: `m${loops + 1}` });
    return _sayWaiting(launch, { reasonCode: 'pane_not_ready', why: (asked && asked.observation) || 'whether the session is ready could not be read', remedy: asked && asked.remedy });
  }
  const blocker = await _internal.sendBlocker({ sessionId, sequenceId: sequence.id });
  if (blocker) return _sayWaiting(launch, { reasonCode: blocker.reasonCode, why: blocker.reason });
  const missed = _missedInARow(sessionId, sequence.id);
  if (missed.length >= READY_ATTEMPT_LIMIT) return _sayWaiting(launch, { reasonCode: missed[0].reasonCode, why: missed[0].reason, gaveUp: true });

  const overtaken = _overtaken(launch);
  if (overtaken) return overtaken;
  const outcome = await _attempt({ ...launch, paneGate: null, native: true, attemptNumber: _nextAttemptNumber(sessionId, sequence.id), by: 'look' });
  if (outcome.code === 'fired') _recordRecovery(launch, 'succeeded', { fireId: outcome.fireId });
  return outcome.code;
}

/**
 * The rows the recovery itself wrote for one launch, newest first.
 * @param {number} sessionId - The session.
 * @param {number} sequenceId - The launch.
 * @returns {object[]}
 */
function _recoveryRows(sessionId, sequenceId) {
  return _internal.firesForSession(sessionId)
    .filter((r) => r.sequenceId === sequenceId && /-(look|m\d+)-a\d+$|-waiting-\d+-/.test(r.idempotencyKey || ''));
}

/** What the launch panel says once a person has stopped the turn of the start text. */
const STOPPED_TEXT = 'The start text was stopped in the pane, so TangleClaw does not send it again. Fire startup prompt sends it.';

/**
 * Whether a turn of this launch's start text was stopped in the pane, whoever
 * fired it. That was somebody's decision, so nothing is sent by itself after it,
 * whatever the session does meanwhile: whoever stops it and types makes the
 * session busy. Only what a person asks for sends it again.
 * @param {number} sessionId - The session.
 * @param {number} sequenceId - The launch.
 * @returns {boolean}
 */
function _stoppedByPerson(sessionId, sequenceId) {
  return _internal.firesForSession(sessionId).some((r) => r.sequenceId === sequenceId && r.outcome === 'interrupted');
}

/**
 * The fires made right after a ready look that did not start the session, newest
 * first, back to the last look that found the session not ready. Whatever ended
 * them counts, whatever its name. One that is still under way or was applied is
 * never here, because then nothing looks; nor is one that a person stopped
 * ({@link _stoppedByPerson}).
 * @param {number} sessionId - The session.
 * @param {number} sequenceId - The launch.
 * @returns {object[]}
 */
function _missedInARow(sessionId, sequenceId) {
  const rows = _recoveryRows(sessionId, sequenceId);
  const last = rows.findIndex((r) => /-waiting-\d+-[0-9a-f]+$/.test(r.idempotencyKey));
  return (last === -1 ? rows : rows.slice(0, last)).filter((r) => /-look-a\d+$/.test(r.idempotencyKey));
}

/**
 * Whether something else took this launch on while it was being looked at, or
 * its lane was held, or a person stopped its start text. The last thing asked
 * before the recovery acts on a look.
 * @param {{sessionId: number, projectId: number, sequence: object}} launch - The launch, as it was when the look began.
 * @param {boolean} [stopped=false] - Whether the caller acts on that stop itself.
 * @returns {string|null} A code from `OUTCOME_MEANINGS`, or null when the look still stands.
 */
function _overtaken({ sessionId, projectId, sequence: before }, stopped = false) {
  const now = _internal.getSequence(sessionId);
  if (!now || now.id !== before.id) return 'session-gone';
  if (now.cursor !== before.cursor || now.readyAt || _hasMootingFire(sessionId, now.id)) return 'already-fired';
  if (!stopped && _stoppedByPerson(sessionId, now.id)) return 'stopped';
  return _internal.controlCheck(projectId) ? 'control-refused' : null;
}

/**
 * How many retry loops the recovery has started for a launch, from its fire rows.
 * @param {number} sessionId - The session.
 * @param {number} sequenceId - The launch.
 * @returns {number}
 */
function _blindLoops(sessionId, sequenceId) {
  return _internal.firesForSession(sessionId).reduce((most, r) => {
    const by = r.sequenceId === sequenceId ? /-m(\d+)-a\d+$/.exec(r.idempotencyKey || '') : null;
    return by ? Math.max(most, Number(by[1])) : most;
  }, 0);
}

/**
 * Record that the start text has not been sent, why, whether TangleClaw goes on
 * looking, and what the operator can do: one fire row (which the launch panel
 * shows), one activity entry, one log line. Said again only when the newest row
 * of the recovery says something else, and at most `WAITING_ROW_LIMIT` times. The
 * row's key carries the reason, so the same refusal is known again after a restart
 * of the server; `-end` marks the row that says no further fire follows. Numbers
 * do not make a reason another one: they are times and shares, which change from
 * look to look.
 * @param {{sessionId: number, projectId: number, projectName: string, sequence: object}} launch - The launch.
 * @param {{reasonCode: string, why: string, remedy?: (string|null), gaveUp?: boolean, stopped?: boolean}} found - What the look found; `stopped` when a person stopped the start text, and `why` is then the whole message; `gaveUp` when fires in a row that did not start the session end the sending until the session has changed.
 * @returns {Promise<string>} `waiting` or `stopped`, or why the look no longer stands.
 */
async function _sayWaiting(launch, { reasonCode, why, remedy, gaveUp = false, stopped = false }) {
  const { sessionId, sequence } = launch;
  const said = stopped ? 'stopped' : 'waiting';
  const overtaken = _overtaken(launch, stopped);
  if (overtaken) return overtaken;
  const digest = crypto.createHash('sha256').update(`${reasonCode}\n${why.replace(/\d+/g, '#')}`).digest('hex').slice(0, 16);
  const stem = `launch-${sequence.id}-waiting-`;
  const tail = `-${digest}${gaveUp || stopped ? '-end' : ''}`;
  const rows = _recoveryRows(sessionId, sequence.id);
  const count = rows.filter((r) => r.idempotencyKey.startsWith(stem)).length;
  const saidLast = rows.length > 0 && rows[0].idempotencyKey.startsWith(stem) && rows[0].idempotencyKey.endsWith(tail);
  if (count >= WAITING_ROW_LIMIT || saidLast) return said;
  const key = `${stem}${count + 1}${tail}`;
  const outcome = await _attempt({ ...launch, paneGate: { ready: false, proof: 'adapter', reasonCode, whole: stopped ? why : _waitingText(why, remedy, gaveUp) }, native: true, key });
  if (outcome.code !== 'not-sent') return outcome.code;
  _recordRecovery(launch, said, { reasonCode, fireId: outcome.fireId });
  return said;
}

/**
 * The least that is left of the start of a finding when it is shortened. The rest
 * of the room belongs to its last sentences.
 */
const FOUND_START_MIN = 40;

/**
 * What the launch panel says of a launch that is still waiting. Where it is too
 * long, what was found is cut in the middle: an adapter's refusal ends with what
 * the operator does, so the whole sentences at its end are kept, as many as fit.
 * @param {string} why - What the look found.
 * @param {string|null} [remedy] - What the operator does; absent, how to send the text by hand.
 * @param {boolean} [gaveUp=false] - Whether TangleClaw has stopped sending it until the session has changed.
 * @returns {string}
 */
function _waitingText(why, remedy, gaveUp = false) {
  const lead = 'TangleClaw has not sent the start text: ';
  const next = gaveUp ? 'It has tried several times in a row and tries again only after the session has changed.' : 'It goes on looking, about once a minute, and sends the text when the session is ready.';
  const tail = `. ${next} ${remedy || 'Once this is cleared, Fire startup prompt sends it at once.'}`;
  const room = _internal.reasonMax() - lead.length - tail.length;
  const found = why.replace(/[.\s]+$/, '');
  if (found.length <= room) return `${lead}${found}${tail}`;
  const end = found.slice(-Math.max(room - FOUND_START_MIN, 1));
  const sentence = end.indexOf('. ');
  const kept = sentence === -1 ? '' : end.slice(sentence + 1);
  return `${lead}${found.slice(0, Math.max(room - kept.length, 1) - 1)}…${kept}${tail}`;
}

/**
 * One activity entry and one log line for what the recovery did.
 * @param {{sessionId: number, projectId: number, projectName: string, sequence: object}} launch - The launch.
 * @param {string} outcome - A code from `RETRY_OUTCOME_MEANINGS`.
 * @param {object} extra - More detail.
 * @returns {void}
 */
function _recordRecovery({ sessionId, projectId, projectName, sequence }, outcome, extra) {
  _internal.logActivity({ projectId, sessionId, eventType: 'launch.bootstrap-retry', detail: { sequenceId: sequence.id, outcome, ...extra } });
  log.info('Launch recovery outcome', { project: projectName, session: sessionId, sequence: sequence.id, outcome, ...extra, meaning: RETRY_OUTCOME_MEANINGS[outcome] });
}

/**
 * Find out whether a native launch's pane is ready for its first turn.
 *
 * The engine's adapter is asked first. `unsupported` means it has no such
 * read, and only then is the at-rest marker gate used. Any other answer is
 * final: an adapter that has the read and could not make it (`unknown`) is not
 * ready, and the marker is never consulted to overrule that, whatever the pane
 * shows.
 * @param {{sessionId: number, sequenceId: number, tmuxName: (string|null), engineId: string}} a - The launch.
 * @returns {Promise<{ready: boolean, reason: string, proof?: 'adapter', unavailable?: boolean, remedy?: string, whole?: string}>}
 */
async function _paneGate(a) {
  const { sessionId, sequenceId, tmuxName, engineId } = a;
  if (!tmuxName) return { ready: false, reason: 'the session has no tmux pane to observe' };
  let asked;
  try {
    asked = await _internal.launchGate({ sessionId, sequenceId, engineId });
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- a launch must never fail on its gate; a gate that threw did not pass
    log.warn('launch-bootstrap: the launch-readiness read threw', { session: sessionId, error: err.message });
    asked = { answer: 'unknown', unavailable: true, observation: 'the launch-readiness read failed' };
  }
  if (!asked || asked.answer !== 'unsupported') {
    if (asked && asked.answer === 'ready') {
      return { ready: true, reason: 'the launch\'s thread was idle and its pane showed an empty composer', proof: 'adapter' };
    }
    const known = asked && (asked.answer === 'not-ready' || asked.answer === 'unknown');
    return {
      ready: false,
      proof: 'adapter',
      // Anything but a plain "seen not ready" is a proof that could not be made.
      unavailable: !(known && asked.answer === 'not-ready' && asked.unavailable !== true),
      reason: known && asked.observation ? asked.observation : 'the launch-readiness read gave no answer',
      ...(known && asked.remedy ? { remedy: asked.remedy } : {}),
      ...(known && asked.whole ? { whole: asked.whole } : {})
    };
  }
  try {
    const readiness = await _internal.awaitPaneReady(tmuxName, engineId);
    if (readiness.ready === true) {
      return { ready: true, reason: 'the pane rendered its at-rest marker over a settled transcript' };
    }
    if (readiness.gated === false) {
      // No at-rest marker exists for this engine at all -- never an
      // affirmative "observed not ready" fact, so this must not arm a retry.
      return { ready: false, unavailable: true, reason: readiness.reason || 'the engine declares no at-rest marker, so the pane cannot be observed ready' };
    }
    return { ready: false, reason: readiness.reason || 'the pane never rendered ready' };
  } catch (err) {
    // The readiness gate itself failed -- the same category as an adapter
    // throw above: not an affirmative observation, so this must not arm a
    // retry either.
    return { ready: false, unavailable: true, reason: `the readiness gate failed: ${err.message}` };
  }
}

/**
 * Ask the fire service once, at the current prompt revision, retrying exactly
 * once if the prompt was saved between the read and the fire.
 *
 * The control-gate check (#3581) is deliberately NOT here: this function is
 * also the ORIGINAL, already-shipped, already-tested one-shot path
 * `bootstrap()` calls for attempt 1, which has never consulted the control
 * gate and whose existing tests don't prime one -- adding it unconditionally
 * here would be an unrelated, out-of-scope behavior change to that path.
 * The check belongs, and is applied, only to the NEW bounded-retry mechanism
 * (`_runRetryLoop`'s own `tick`), immediately before each of ITS OWN fire
 * attempts, which is exactly the surface #3581 adds.
 * @param {object} a - `sessionId, projectId, projectName, sequence, paneGate, native, attemptNumber`, and for the
 *   recovery `by` (see `attemptKey`), or `key`, the whole key of a row that only says why nothing is sent.
 * @returns {Promise<{code: string, fireId: (number|null), reasonCode: (string|null)}>}
 */
async function _attempt(a) {
  const { sessionId, projectId, projectName, sequence, paneGate, native, attemptNumber, by = null, key = null } = a;
  const caller = _internal.launchCaller({ sessionId, projectId });
  for (let tries = 0; tries < 2; tries++) {
    let revision;
    try {
      revision = _internal.currentPrompt().revision;
    } catch (err) {
      log.warn('launch-bootstrap: the startup prompt could not be read', { session: sessionId, error: err.message });
      return { code: 'service-refused', fireId: null, reasonCode: null };
    }
    let result;
    try {
      result = await _internal.fire({
        projectName, sessionId, sequenceId: sequence.id, expectedRevision: revision,
        idempotencyKey: key || attemptKey(sequence.id, revision, attemptNumber, by), caller, clearance: _internal.launchClearance(),
        ...(paneGate ? { paneGate } : {})
      });
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- a launch must never fail on its bootstrap; the outcome is logged
      log.warn('launch-bootstrap: the fire service threw', { session: sessionId, error: err.message });
      return { code: 'service-refused', fireId: null, reasonCode: null };
    }
    const body = result && result.body ? result.body : {};
    const fire = body.fire || null;
    if (result.status === 200) return { code: 'fired', fireId: fire ? fire.id : null, reasonCode: fire ? fire.reasonCode : null };
    if (body.code === 'STALE_STARTUP_PROMPT' && tries === 0) continue;
    if (body.code === 'STARTUP_CONTROL_UNSUPPORTED' || body.code === 'STARTUP_FIRE_BLOCKED') {
      return { code: native ? 'not-sent' : 'legacy-recorded', fireId: fire ? fire.id : null, reasonCode: fire ? fire.reasonCode : (body.reasonCode || null) };
    }
    if (body.code === 'SESSION_NOT_FOUND' || body.code === 'LAUNCH_NOT_CURRENT') {
      return { code: 'session-gone', fireId: null, reasonCode: null };
    }
    if (body.code === 'STARTUP_PROMPT_ALREADY_APPLIED' || body.code === 'STARTUP_FIRE_IN_FLIGHT') {
      return { code: 'already-fired', fireId: body.fire ? body.fire.id : null, reasonCode: null };
    }
    log.warn('launch-bootstrap: the fire service refused the automatic attempt', { session: sessionId, status: result.status, code: body.code });
    return { code: 'service-refused', fireId: null, reasonCode: null };
  }
  return { code: 'service-refused', fireId: null, reasonCode: null };
}

/**
 * Forget which sessions have been bootstrapped, and every in-process retry
 * and look state. For the tests.
 * @returns {void}
 */
function reset() {
  _fired.clear();
  _retryState.clear();
  _looks.clear();
}

/**
 * Injectable seams, lazily required the way `launch-kickoff` does it: this
 * module is reached from `lib/sessions.js`, which requires the store and the
 * fire service on its own.
 */
const _internal = {
  getSequence: (sessionId) => require('./store').launchSequences.getBySession(sessionId),
  getSession: (sessionId) => require('./store').sessions.get(sessionId),
  currentPrompt: () => require('./store').startupPrompts.current(),
  awaitPaneReady: (tmuxName, engineId) => require('./sessions')._awaitPaneReady(tmuxName, engineId),
  launchGate: (launch) => require('./startup-prompt').launchGate(launch),
  fire: (input) => require('./startup-prompt').fire(input),
  sendBlocker: (launch) => require('./startup-prompt').sendBlocker(launch),
  reasonMax: () => require('./startup-prompt').REASON_MAX,
  launchCaller: (launch) => require('./startup-prompt').launchCaller(launch),
  launchClearance: () => require('./startup-prompt').LAUNCH_CLEARANCE,
  // (#3581) Fire-row provenance, read-only -- no store/schema change: the
  // durable facts this module needs (attempt count, active/applied
  // eligibility) already exist via `startupPrompts`' own exports.
  firesForSession: (sessionId) => require('./store').startupPrompts.firesForSession(sessionId),
  activeFire: (sequenceId) => require('./store').startupPrompts.activeFire(sequenceId),
  getProject: (projectId) => require('./store').projects.get(projectId),
  // (#3581) The same low-level, non-route control-gate primitive several
  // other plain lib/*.js modules already call directly (e.g.
  // `lib/sessions.js`'s own launch sequence) -- never the HTTP-only
  // `controlRefused` route wrapper, which this module cannot reach.
  controlCheck: (projectId) => require('./control-gate').checkMutation({ surface: 'launch-bootstrap-retry', subject: { kind: 'target', projectId } }),
  // (#3581) The bounded retry's injectable clock/scheduler seam, so tests
  // can drive it to completion deterministically with no real wall-clock
  // wait.
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  logActivity: (entry) => {
    try {
      require('./store').activity.log(entry);
    } catch (err) {
      // A timeline write must never be the reason a session goes unbootstrapped.
      log.warn('launch-bootstrap: failed to log an activity entry', { eventType: entry.eventType, error: err.message });
    }
  }
};

module.exports = {
  bootstrap, attemptKey, reset, FIRED_MEMORY, OUTCOME_MEANINGS, _fired, _internal,
  OPENING_ORDER, openingOrderIndex, openingOrderLetter, RESUME_AND_STOP, READY_VERDICT_PLACEHOLDER, STEP_COMMAND_CLOSE,
  retryKickoff, recoverUnready, LOOK_GAPS_MS, BLIND_LOOP_LIMIT, READY_ATTEMPT_LIMIT, WAITING_ROW_LIMIT, _looks, RETRY_OUTCOME_MEANINGS, RETRY_ATTEMPT_CAP, RETRY_CEILING_MS, RETRY_INTERVAL_MS, _retryState, _waitingText,
  RETRY_STATE_MEMORY
};
