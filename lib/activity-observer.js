'use strict';

/**
 * The bounded background activity observer (#1912, ADR 0020 §5): the only
 * source of a lane's `engine` block in the fleet read.
 *
 * It exists because nothing else observes the fleet. The wake monitor stops
 * for a session at no-mail, before any pane is looked at, so most lanes would
 * never be observed; and the per-request status route captures a pane
 * synchronously, which a fleet read must never do. This module runs on its
 * own clock, independent of inbox state, and keeps one in-memory record per
 * live session that every reader shares.
 *
 * The budget is the contract:
 * - one tick every {@link TICK_MS};
 * - captures run serially, at most one per live session per tick, each bounded
 *   by {@link CAPTURE_TIMEOUT_MS};
 * - a tick stops starting captures once {@link TICK_BUDGET_MS} has elapsed, and
 *   the next tick resumes where it stopped (round-robin), so no session
 *   starves;
 * - an observation older than {@link FRESH_MS} reads as `unknown`.
 *
 * Captures are asynchronous (`execFile`), unlike `lib/tmux.js`, whose helpers
 * run through `execSync`. A synchronous capture would stall the whole server's
 * event loop for its duration, up to the full tick budget every tick.
 *
 * Classification reuses the wake monitor's pane assessment
 * (`assessSessionIdle`, which applies `_assessActivity`, the empty-composer
 * check and the pane-digest stability rule), so there is one definition of
 * "at rest". The observer asks the strictest form of it: typeable, two
 * consecutive stable observations. Output idleness alone never yields
 * `at-rest`.
 *
 * It reads engine activity only. It never derives workload or clearance from
 * pane text (ADR 0020 §8), and nothing it produces can assert availability:
 * the composition may only use it to downgrade.
 *
 * **A startup dialog is named, never treated as rest (#3845).** A dialog's
 * selected option is drawn with the composer's own glyph, so the assessment
 * above can only say the pane is not safe to type into. When it says that, the
 * same capture is read by `lib/startup-dialog.js#classify`, and a CONFIRMED
 * declared dialog is recorded as reason `startup-dialog` with its code. The
 * activity stays `not-at-rest`: `at-rest` is what other modules read as leave
 * to type into the pane or act on the lane.
 *
 * **Rules-hook redelivery piggyback (#1176, PRR-B BLOCKING 2).** This is the
 * one piece of production runtime that already ticks on its own clock,
 * independent of inbox state — exactly what
 * `lib/rule-receipt-redelivery.js#checkAndRedeliver` needs to actually run
 * somewhere outside a test. Each `tick()` call runs one best-effort pass of
 * it up front, before anything else in that call (including the no-sessions
 * early return): `checkAndRedeliver`'s own candidates come from the live
 * store, not from this observer's own (unrelated) pane list, so a tick with
 * nothing to capture must still get a chance to run it. Never allowed to
 * affect this tick's own result or its capture-budget accounting (both
 * computed independently of it), and never allowed to throw past `tick()`: a
 * failure (including "no store yet," which a bare unit-test observer with no
 * live store hits on every call) is logged and dropped, the same posture
 * this module already gives a failed capture. `deps.checkRuleReceipts` is
 * the seam — tests that build their own observer and never ask for this
 * never pay more than the lazy `require` + one rejected promise it takes to
 * find that out.
 *
 * The real default (`defaultCheckRuleReceipts`, built inside
 * `createObserver`'s own closure so it can read this observer's `get`)
 * passes two things `lib/rule-receipt-redelivery.js` needs from PRR-A
 * Round 3's review of #1176: `isPaneSafeToDeliver`, built from this
 * observer's OWN already-ticked idle/at-rest record rather than a second,
 * redundant capture (a session this observer has never recorded reads
 * `'unknown'`, treated as not-safe — the gate fails toward deferring, not
 * toward assuming); and `maxCandidatesPerPass: 1`, so one tick's piggybacked
 * pass never costs meaningfully more than this tick's own capture budget
 * even when several deliveries are stuck at once.
 *
 * @module lib/activity-observer
 */

const { createLogger } = require('./logger');

const log = createLogger('activity-observer');

/** Tick period. */
const TICK_MS = 10000;
/** Per-capture deadline, covering every tmux call a capture makes. */
const CAPTURE_TIMEOUT_MS = 1000;
/** Wall time after which a tick starts no further capture. */
const TICK_BUDGET_MS = 3000;
/** An observation older than this reads as `unknown`. */
const FRESH_MS = 30000;
/** Consecutive stable observations required for `at-rest`. */
const AT_REST_OBSERVATIONS = 2;
/** Lines of pane tail a capture reads (the wake monitor's own window). */
const TAIL_LINES = 15;

/** Engine activity values (ADR 0020 §5). */
const ACTIVITY = Object.freeze({
  BUSY: 'busy',
  AT_REST: 'at-rest',
  NOT_AT_REST: 'not-at-rest',
  UNKNOWN: 'unknown'
});

/**
 * Model-sunset/retirement failure signatures a live pane may show when the
 * engine itself refuses to run because the vendor retired the selected
 * model (#3440), one whole-line grammar per family (#4421): an "unknown
 * model key" refusal, a "model not found" refusal, a `MODEL_PLACEHOLDER_*`
 * sentinel, or an explicit model notice — the engine's own
 * `This model has been retired. Use "<id>" instead.`, the launch refusal
 * `Model "<id>" has been retired. Suggested replacement: "<id>".`, a dated
 * `model retired on YYYY-MM-DD`, or the legacy `sunset notice: <id>`.
 *
 * Each pattern accepts the message as the WHOLE line, its fixed phrases
 * spelled with their literal single spaces: in front of it only horizontal
 * whitespace, a `⎿` marker, `Error:`, `API Error:` with an optional
 * three-digit status, or `code:`; after it at most one period (the two
 * exact source sentences keep their own punctuation); nothing else. A
 * model key is an argument only where the refusal names one — quoted, or
 * bare after a `:`/`=` separator — never a bare word where a verb or adverb
 * could stand. So ordinary assistant prose that uses the word retired,
 * deprecated or sunset, a quoted or Markdown-quoted report of a refusal, an
 * inline-code mention, a negation, or an unrelated error followed by prose
 * matches none of them (#4421: "that session then retired" raised the
 * signal on a healthy pane, and the signal feeds unattended utility-seat
 * recovery and takeover eligibility). Residual: a pane that prints exactly
 * one of these sentences as text is indistinguishable from the notice
 * itself, a vendor format outside these four families is not recognized,
 * and nothing here proves the line came from the engine.
 * Detection only — this module raises the signal through `get()`'s record;
 * ACTING on it (refreshing the live roster, remapping a utility seat to the
 * next-lowest valid model, offering a recovery action) is a launch-path/
 * route concern this file does not own.
 * @type {RegExp[]}
 */
const MODEL_RETIREMENT_PATTERNS = (() => {
  const HWS = String.raw`[ \t]`;
  // The only decorations accepted in front of the message.
  const DECOR = String.raw`^${HWS}*(?:⎿${HWS}*)?(?:API Error:${HWS}+(?:\d{3}${HWS}+)?|[Ee]rror:${HWS}+|code:${HWS}+)?`;
  // One model key: nonempty, no whitespace, dots only inside it (never a trailing period).
  const KEY = String.raw`[A-Za-z0-9][A-Za-z0-9_:/-]*(?:\.[A-Za-z0-9][A-Za-z0-9_:/-]*)*`;
  // A model key as a quoted argument (\x60 is a backtick).
  const QKEY = String.raw`(?:"${KEY}"|'${KEY}'|\x60${KEY}\x60)`;
  // The argument a refusal names after its message: quoted, or after a separator.
  const ARG = String.raw`(?:${HWS}+${QKEY}|${HWS}*[:=]${HWS}*(?:${QKEY}|${KEY}))`;
  const DATE = String.raw`\d{4}-\d{2}-\d{2}`;
  const STATE = String.raw`(?:deprecated|retired|sunset)`;
  // At most one period, then the end of the line.
  const END = String.raw`\.?${HWS}*$`;
  // The explicit model notices, the model itself the subject. Every fixed
  // phrase keeps its literal single spaces: whitespace is free only around
  // the message, its decorations and its argument.
  const NOTICE_SENTENCE = String.raw`(?:(?:this|the|selected) )?model(?: ${QKEY})? (?:has been|was|is) ${STATE}(?: on ${DATE})?`;
  const NOTICE_DATED = String.raw`model ${STATE} on ${DATE}`;
  const NOTICE_LEGACY = String.raw`sunset notice: (?:${QKEY}|${KEY})`;
  // lib/engine-models.js#_refusedReason, verbatim, its final period mandatory.
  const NOTICE_ENGINE = String.raw`this model has been retired\. use "${KEY}" instead\.`;
  // lib/sessions.js's launch refusal, verbatim, both ids quoted, both periods mandatory.
  const NOTICE_LAUNCH = String.raw`model "${KEY}" has been retired(?: on ${DATE})?\. suggested replacement: "${KEY}"\.`;
  return [
    new RegExp(DECOR + String.raw`unknown model key${ARG}?${END}`, 'i'),
    new RegExp(DECOR + String.raw`model not found${ARG}?${END}`, 'i'),
    new RegExp(DECOR + String.raw`MODEL_PLACEHOLDER_[A-Z][A-Z0-9_]*${END}`),
    new RegExp(DECOR + String.raw`(?:(?:${NOTICE_SENTENCE}|${NOTICE_DATED}|${NOTICE_LEGACY})\.?|${NOTICE_ENGINE}|${NOTICE_LAUNCH})${HWS}*$`, 'i')
  ];
})();

/**
 * Whether any captured pane line is, as a whole line, a known model-sunset/
 * retirement failure signature (#3440, #4421), and the first such line in
 * capture order, trimmed. Non-string entries are ignored; non-array input
 * is not suspected.
 * @param {string[]} lines - Captured pane lines.
 * @returns {{suspected: boolean, match: (string|null)}}
 */
function detectModelRetirementFailure(lines) {
  if (!Array.isArray(lines)) return { suspected: false, match: null };
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    for (const pattern of MODEL_RETIREMENT_PATTERNS) {
      if (pattern.test(line)) return { suspected: true, match: line.trim() };
    }
  }
  return { suspected: false, match: null };
}

/**
 * Assessment reasons that mean the engine is doing something: a turn in flight
 * (the busy marker, or the pane still writing) or running agents (ADR 0020 §5).
 * Every other refusal means only that rest is not established: a filled
 * composer, a dialog, a first unconfirmed observation, and a missing at-rest
 * marker (`not-at-rest`), which a permission prompt, a menu or a resting Codex
 * pane also produce.
 */
const { ACTIVITY_REASONS } = require('./medusa-wake');
const BUSY_REASONS = new Set([
  ACTIVITY_REASONS.TURN_IN_FLIGHT, ACTIVITY_REASONS.AGENTS_RUNNING, ACTIVITY_REASONS.PANE_WRITING
]);

/**
 * Capture a pane's tail and cursor asynchronously, inside one overall deadline.
 * Uses tmux.js's socket-aware reader so a TCC-backed pane is queried directly
 * on TCC_SOCKET, never through the default-server proxy (#3771).
 * @param {string} tmuxSession - Session name
 * @param {number} [timeoutMs] - Overall deadline
 * @returns {Promise<{lines: string[], cursor: ({x: number, y: number, line: string}|null)}>}
 */
async function captureAsync(tmuxSession, timeoutMs = CAPTURE_TIMEOUT_MS) {
  const { cap, cursor } = await require('./tmux').readPaneAsync(tmuxSession, {
    timeout: timeoutMs,
    lines: TAIL_LINES,
    dismissSurvey: false
  });
  return { lines: cap.lines, cursor };
}

/** The reason recorded while a confirmed declared startup dialog is on the pane (#3845). */
const STARTUP_DIALOG_REASON = 'startup-dialog';

/**
 * The code of the declared startup dialog a captured frame confirms, or null.
 * Only `classify`'s full `dialog` verdict counts: a `partial` frame shares some
 * of a dialog's text without being one, so it names nothing here.
 * @param {string[]} lines - Captured pane lines
 * @param {object|null} cursor - The cursor read with them
 * @param {object|null} engineProfile - The session's engine profile, which declares its dialogs
 * @returns {string|null}
 */
function detectStartupDialog(lines, cursor, engineProfile) {
  const startupDialog = require('./startup-dialog');
  const { dialogs, wake } = startupDialog.resolve(engineProfile);
  if (!dialogs.length) return null;
  const seen = startupDialog.classify(lines, dialogs, wake, cursor);
  return seen.state === 'dialog' ? seen.dialog.code : null;
}

/**
 * The stored engine profile a session's engine id names, or null when the
 * store does not hold it as that profile.
 * @param {string} engineId - A session's engine id
 * @returns {object|null}
 */
function storedEngineProfile(engineId) {
  const startupDialog = require('./startup-dialog');
  const profileId = startupDialog.profileIdOf(engineId);
  return startupDialog.identify(require('./store').engines.get(profileId), profileId).profile;
}

/**
 * The default dependencies: the live store, the wake profiles and real tmux.
 * Required lazily so this module loads before `store.init()`.
 *
 * `checkRuleReceipts` is NOT set here (PRR-A Round 3 BLOCKING 2): its real
 * default needs this observer's OWN `get`, built inside `createObserver`'s
 * closure below, so it can gate a redelivery paste on this observer's
 * already-ticked idle record rather than taking a second, redundant
 * capture. `overrides.checkRuleReceipts` still fully replaces it there.
 * @returns {{listSessions: function(): object[], profileFor: function(string): (object|null), engineProfileFor: function(string): (object|null), capture: function(string, number): Promise<object>, assess: function(object): object, now: function(): number}}
 */
function defaultDeps() {
  return {
    listSessions: () => require('./store').sessions.listLiveAll(),
    profileFor: (engineId) => require('./medusa-wake').ENGINE_WAKE_PROFILES[engineId] || null,
    engineProfileFor: storedEngineProfile,
    capture: captureAsync,
    assess: (opts) => require('./medusa-wake').assessSessionIdle(opts),
    now: () => Date.now()
  };
}

/**
 * Create an observer. `server.js` owns the one live instance; tests make
 * their own with injected dependencies.
 * @param {object} [overrides] - Replacement dependencies (see {@link defaultDeps})
 * @returns {{tick: function(): Promise<object>, get: function(number, number=): object, start: function(): void, stop: function(): void, stats: function(): object}}
 */
function createObserver(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  /** @type {Map<number, {activity: string, reason: string, observedAt: number, digest: (string|undefined), idleTicks: number, activitySince: number}>} */
  const records = new Map();
  let nextIndex = 0;
  let timer = null;
  let running = false;
  const measured = { ticks: 0, lastTickMs: 0, maxCaptureMs: 0, lastCaptureMs: 0, captures: 0, skippedForBudget: 0 };

  /**
   * Store a session's record — the ONE place records are written (#3514), so
   * `activitySince` means the same thing for every outcome: when the session's
   * current activity class began, continuously observed. It carries over only
   * while the class is unchanged AND consecutive captures are no more than
   * {@link FRESH_MS} apart; it resets on every class change (including a
   * capture or profile failure that drops the session to `unknown`) and after
   * any longer gap. The map is in memory, so a restarted observer starts
   * every duration fresh.
   * @param {number} sessionId - Session id
   * @param {object} record - The new record (`activity`, `observedAt`, …)
   * @returns {void}
   */
  function setRecord(sessionId, record) {
    const prev = records.get(sessionId);
    // Continuity needs both the same class AND no gap: a capture more than
    // FRESH_MS after the last one cannot vouch for what happened in between
    // (PR #3529 R-Gate), so the onset restarts at the new capture.
    const continuous = prev && prev.activity === record.activity && Number.isFinite(prev.activitySince)
      && Number.isFinite(prev.observedAt) && record.observedAt - prev.observedAt <= FRESH_MS;
    const activitySince = continuous ? prev.activitySince : record.observedAt;
    records.set(sessionId, { ...record, activitySince });
  }

  /**
   * The confirmed startup dialog on a captured pane. A lookup that fails names
   * no dialog and leaves the observation itself standing: letting it throw
   * would record `unknown`, which vetoes less than the `not-at-rest` that was
   * actually observed.
   * @param {object} session - The live session row
   * @param {{lines: string[], cursor: (object|null)}} cap - Its capture
   * @param {object|undefined} prev - Its previous record, so a standing failure is logged once
   * @returns {{code: (string|null), failed: boolean}}
   */
  function startupDialogOn(session, cap, prev) {
    try {
      return { code: detectStartupDialog(cap.lines || [], cap.cursor || null, deps.engineProfileFor(session.engineId)), failed: false };
    } catch (err) { // prawduct:allow prawduct/broad-except -- naming a dialog is additional to the observation, which must survive a profile that cannot be read
      if (!prev || !prev.startupDialogFailed) {
        log.warn('activity observer could not check a pane for a startup dialog', { sessionId: session.id, error: err && err.message });
      }
      return { code: null, failed: true };
    }
  }

  /**
   * Observe one session and store its record.
   * @param {object} session - A live session row (`id`, `engineId`, `tmuxSession`, `sessionMode`)
   * @param {number} timeoutMs - This capture's deadline: the per-capture limit or what is left of the tick
   * @returns {Promise<void>}
   */
  async function observe(session, timeoutMs) {
    const now = deps.now();
    const prev = records.get(session.id);
    const profile = deps.profileFor(session.engineId);
    if (!profile || (session.sessionMode && session.sessionMode !== 'tmux') || !session.tmuxSession) {
      const reason = !profile ? 'no-wake-profile' : 'not-a-tmux-pane';
      setRecord(session.id, { activity: ACTIVITY.UNKNOWN, reason, observedAt: now, digest: undefined, idleTicks: 0 });
      return;
    }
    const started = deps.now();
    let cap;
    try {
      cap = await deps.capture(session.tmuxSession, timeoutMs);
    } catch (err) {
      const reason = err && err.tcTimedOut ? 'capture-timeout' : 'capture-failed';
      // Logged when a session starts failing, not on every tick: a tmux that
      // cannot run would otherwise leave every lane "engine unknown" in silence.
      if (!prev || prev.reason !== reason) {
        log.warn('activity observer could not capture a pane', { sessionId: session.id, reason, error: err && err.message });
      }
      setRecord(session.id, { activity: ACTIVITY.UNKNOWN, reason, observedAt: deps.now(), digest: undefined, idleTicks: 0 });
      return;
    } finally {
      const took = deps.now() - started;
      measured.captures += 1;
      measured.lastCaptureMs = took;
      measured.maxCaptureMs = Math.max(measured.maxCaptureMs, took);
    }
    if (prev && (prev.reason === 'capture-timeout' || prev.reason === 'capture-failed')) {
      log.info('activity observer capturing a pane again', { sessionId: session.id });
    }
    const verdict = deps.assess({
      lines: cap.lines || [],
      profile,
      cursor: cap.cursor === undefined ? null : cap.cursor,
      prevDigest: prev ? prev.digest : undefined,
      idleTicks: prev ? prev.idleTicks : 0,
      ticksRequired: AT_REST_OBSERVATIONS,
      mustBeTypeable: true
    });
    let activity;
    if (verdict.idle) activity = ACTIVITY.AT_REST;
    else if (BUSY_REASONS.has(verdict.reason)) activity = ACTIVITY.BUSY;
    else activity = ACTIVITY.NOT_AT_REST;
    const dialog = activity === ACTIVITY.NOT_AT_REST ? startupDialogOn(session, cap, prev) : { code: null, failed: false };
    let reason = verdict.idle ? 'at-rest' : verdict.reason;
    if (dialog.code) reason = STARTUP_DIALOG_REASON;
    const retirement = detectModelRetirementFailure(cap.lines);
    setRecord(session.id, {
      activity,
      reason,
      observedAt: deps.now(),
      digest: verdict.digest,
      idleTicks: verdict.idleTicks,
      modelRetirementSuspected: retirement.suspected,
      modelRetirementMatch: retirement.match,
      startupDialogCode: dialog.code,
      startupDialogFailed: dialog.failed
    });
  }

  /**
   * One tick: observe live sessions round-robin until the budget is spent,
   * and forget sessions that are no longer live.
   * @returns {Promise<{observed: number[], skipped: number[]}>}
   */
  async function tick() {
    const start = deps.now();
    const sessions = deps.listSessions().slice().sort((a, b) => a.id - b.id);
    const liveIds = new Set(sessions.map((s) => s.id));
    for (const id of records.keys()) if (!liveIds.has(id)) records.delete(id);

    // #1176, PRR-B BLOCKING 2: run once per tick() CALL, not once per
    // observed session, and before the no-sessions early return just below —
    // `checkAndRedeliver`'s own candidates come from the live store, not
    // from `deps.listSessions()` (this observer's unrelated pane-capture
    // list), so a project with no pane this observer tracks would otherwise
    // never get its stuck rules-hook delivery re-checked at all. Never
    // allowed to affect this tick's own result: a failure (including
    // "no store yet," which a bare unit-test observer hits every time) is
    // logged and dropped, the same posture a failed capture already gets.
    try {
      await (deps.checkRuleReceipts || defaultCheckRuleReceipts)();
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- a background loop must survive one bad pass; the next tick tries again
      log.warn('activity observer could not run the rules-hook redelivery check', { error: err && err.message });
    }

    const observed = [];
    const skipped = [];
    const n = sessions.length;
    if (n === 0) return { observed, skipped };
    const first = nextIndex % n;
    let i = 0;
    for (; i < n; i++) {
      const remaining = TICK_BUDGET_MS - (deps.now() - start);
      if (remaining <= 0) break;
      const session = sessions[(first + i) % n];
      // Never longer than what is left of the tick, so a capture started late
      // cannot carry the tick past its budget.
      try {
        await observe(session, Math.min(CAPTURE_TIMEOUT_MS, remaining));
      } catch (err) { // prawduct:allow prawduct/broad-except -- one session's failed assessment must not end the tick for every session after it; that session reads unknown and the rotation advances
        log.warn('activity observer could not assess a pane', { sessionId: session.id, error: err && err.message });
        setRecord(session.id, { activity: ACTIVITY.UNKNOWN, reason: 'assess-failed', observedAt: deps.now(), digest: undefined, idleTicks: 0 });
      }
      observed.push(session.id);
    }
    for (let k = i; k < n; k++) skipped.push(sessions[(first + k) % n].id);
    nextIndex = (first + i) % n;
    measured.ticks += 1;
    measured.lastTickMs = deps.now() - start;
    measured.skippedForBudget += skipped.length;
    return { observed, skipped };
  }

  /**
   * A lane's engine block, as the fleet read reports it. An observation past
   * the freshness window reads as `unknown`, and a session never observed is
   * `unknown` too.
   * @param {number} sessionId - Session id
   * @param {number} [nowMs] - Clock (defaults to the observer's)
   * @returns {{activity: string, reason: string, observedAt: (string|null), ageSeconds: (number|null), provenance: string, modelRetirementSuspected: boolean, modelRetirementMatch: (string|null), startupDialogCode: (string|null), activitySince: (string|null), activityForSeconds: (number|null)}}
   */
  function get(sessionId, nowMs = deps.now()) {
    const r = records.get(sessionId);
    if (!r) {
      return {
        activity: ACTIVITY.UNKNOWN, reason: 'not-observed', observedAt: null, ageSeconds: null, provenance: 'engine-observed',
        modelRetirementSuspected: false, modelRetirementMatch: null, startupDialogCode: null,
        activitySince: null, activityForSeconds: null
      };
    }
    const age = nowMs - r.observedAt;
    const stale = age > FRESH_MS;
    return {
      activity: stale ? ACTIVITY.UNKNOWN : r.activity,
      reason: stale ? 'stale-observation' : r.reason,
      observedAt: new Date(r.observedAt).toISOString(),
      ageSeconds: Math.max(0, Math.round(age / 1000)),
      provenance: 'engine-observed',
      // #3440 — a stale observation's retirement signal is exactly as stale
      // as its activity: both blank out together rather than one outliving
      // the other.
      modelRetirementSuspected: stale ? false : Boolean(r.modelRetirementSuspected),
      modelRetirementMatch: stale ? null : (r.modelRetirementMatch || null),
      // #3845: stale with the record too — a dialog seen once says nothing
      // about a pane that has not been read since.
      startupDialogCode: stale ? null : (r.startupDialogCode || null),
      // #3514: how long the reported class has held. A stale observation's
      // `unknown` is synthetic — its onset is not tracked — so it reports no
      // duration rather than the stored class's.
      activitySince: stale || !Number.isFinite(r.activitySince) ? null : new Date(r.activitySince).toISOString(),
      activityForSeconds: stale || !Number.isFinite(r.activitySince) ? null : Math.max(0, Math.round((nowMs - r.activitySince) / 1000))
    };
  }

  /**
   * The production rules-hook redelivery pass (#1176, PRR-B BLOCKING 2 /
   * PRR-A Round 3 WARNING 2 & BLOCKING 2): delegates entirely to
   * `lib/rule-receipt-redelivery.js`, which already owns its own grace
   * window, #1150 disambiguation and bounded/cooled-down attempts — this is
   * only the "run it somewhere, pane-safely, boundedly" wiring, never a
   * reimplementation of any of that.
   *
   * `isPaneSafeToDeliver` reads THIS observer's own already-ticked `get`
   * record — never a fresh capture of its own, which is exactly the
   * redundant-capture WARNING 2 names. `maxCandidatesPerPass: 1` bounds one
   * tick's piggybacked pass to a single candidate, so a backlog of stuck
   * deliveries spreads itself across ticks rather than ever costing one
   * tick noticeably more than its own capture budget.
   *
   * Required lazily, same reason every other store-touching default here
   * is: this module loads before `store.init()`.
   * @returns {Promise<void>}
   */
  async function defaultCheckRuleReceipts() {
    await require('./rule-receipt-redelivery').checkAndRedeliver({
      isPaneSafeToDeliver: (sessionId) => get(sessionId).activity === ACTIVITY.AT_REST,
      maxCandidatesPerPass: 1
    });
  }

  /**
   * Start ticking. A tick still running when the next is due is not
   * overlapped: the late tick is skipped, so the observer never runs two
   * capture loops at once.
   * @returns {void}
   */
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      if (running) return;
      running = true;
      tick()
        .catch((err) => log.warn('activity observer tick failed', { error: err.message })) // prawduct:allow prawduct/broad-except -- a background loop must survive one bad tick; the next tick re-observes
        .finally(() => { running = false; });
    }, TICK_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  /**
   * Stop ticking and forget every record.
   * @returns {void}
   */
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    records.clear();
  }

  /**
   * Measurements for the budget: tick and capture durations, and how many
   * sessions a tick had to leave for the next.
   * @returns {object}
   */
  function stats() {
    return { ...measured, tracked: records.size };
  }

  return { tick, get, start, stop, stats };
}

module.exports = {
  TICK_MS,
  CAPTURE_TIMEOUT_MS,
  TICK_BUDGET_MS,
  FRESH_MS,
  AT_REST_OBSERVATIONS,
  ACTIVITY,
  BUSY_REASONS,
  MODEL_RETIREMENT_PATTERNS,
  detectModelRetirementFailure,
  captureAsync,
  createObserver
};
