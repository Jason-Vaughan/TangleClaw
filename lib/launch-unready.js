'use strict';

/**
 * The unready-launch monitor (Train 21, car 21.5).
 *
 * A launch sequence is served on demand: TangleClaw hands out the steps when
 * the session asks for them, and until this monitor existed a session that
 * never asked was indistinguishable from one that read everything. The operator
 * was the transport — they noticed, or nobody did.
 *
 * Each tick this stamps the sequences whose window has passed with no
 * attestation, and nudges each one **once**, in its own pane.
 *
 * What it deliberately is not:
 * - **It is not a gate.** `unready_at` moves no cursor, requires no recovery,
 *   and takes nothing away from a later READY (plan §2.3). A launch is never
 *   blocked by it — that is R2, and it is the whole reason this is a monitor
 *   and not a check on the serving path.
 * - **It is not a retry loop.** `nudge_count` counts nudges SENT, on the
 *   sequence row rather than in the pruned activity log, and one is the budget.
 *   A session that ignores a nudge has been told; telling it again is noise the
 *   operator did not ask for.
 *
 * The idle gate is the wake monitor's (`medusaWake.assessSessionIdle`), not a
 * second one: deciding whether a pane is safe to type into is one question with
 * one answer, and `lib/sessions.js#_awaitPaneReady` already reuses it for the
 * prime paste. A pane that is not typeable is left alone and retried next tick.
 *
 * Lifecycle mirrors the other boot-time monitors (`engine-error-monitor`,
 * `medusa-wake`): `start()` arms a `setInterval` wired in `server.js`, `stop()`
 * clears it. The per-sequence state here is in-memory and ephemeral — the
 * durable facts (the stamp, the nudge count) are on the sequence row, so a
 * restart re-derives the rest rather than re-nudging.
 *
 * @module lib/launch-unready
 */

const { createLogger } = require('./logger');
const paneWriter = require('./launch-pane-writer');

const log = createLogger('launch-unready');

/**
 * Tick cadence. Short relative to the window (minutes) because the idle gate
 * needs consecutive observations to trust a pane, and a one-minute cadence
 * would turn that streak into a multi-minute wait after the window has already
 * passed.
 * @type {number}
 */
const DEFAULT_INTERVAL_MS = 15_000;

/** How many pane lines the idle gate reads, matching the wake monitor's window. */
const TMUX_TAIL_LINES = 15;

/**
 * What each tick's verdict means, keyed by the code the tick returns.
 *
 * Declared rather than left as bare strings: these are what the log and the
 * tests read, and a code with no meaning here is a state nobody can explain.
 * @type {Record<string, string>}
 */
const VERDICT_MEANINGS = Object.freeze({
  'within-window': 'the session still has time to attest; nothing is owed yet',
  nudged: 'the window passed and the session was nudged once, in its pane',
  'already-nudged': 'this launch has had its one nudge; the session owns it now',
  'no-project': 'the sequence names a project this install no longer has',
  'unreadable-created-at': 'the sequence has no readable creation time, so no window can be measured',
  'session-gone': 'the session ended between the query and this tick',
  'no-pane': 'the session has no tmux pane to nudge (a web UI session)',
  // (#3581) The PERSISTED verdict for every native-delivery outcome stays
  // this single, pre-existing code -- `launch_sequences.last_unready_verdict`
  // has a DB-level CHECK constraint enumerating its exact allowed values
  // (`lib/store/_schema.js`'s own frozen `UNREADY_VERDICTS`, deliberately
  // provisioned so this module's own car never needs a schema/migration
  // edit), so a NEW verdict string here would violate it at the first write,
  // not merely look wrong. `retryKickoff`'s own, more specific result is
  // still captured -- in the `log.info` call and the activity entry's
  // `detail` (plain, unconstrained `TEXT`), never in this returned/persisted
  // code. This launch selected its engine's native startup channel, so
  // nothing is ever typed into its pane -- recovery goes through
  // `launch-bootstrap`'s own gated kickoff/retry mechanism exclusively,
  // never this file's idle/profile/injectLine chain.
  'native-startup': 'this launch selected its engine\'s native startup channel, so nothing is ever typed into its pane; recovery goes through launch-bootstrap\'s own gated retry (the activity log\'s detail names the specific attempt result)',
  'unprofiled-engine': 'the engine has no live-probed pane signature, so nothing may be typed into it safely',
  'pane-capture-failed': 'the pane could not be read this tick; the next tick tries again',
  'pane-busy': 'the pane is working or holds unsent input; the next tick tries again',
  'inject-failed': 'typing the nudge into the pane failed; the next tick tries again',
  'control-held': 'the lane is held or stopped by its control assignment, so nothing is typed into it; the next tick checks again'
});

/** @type {NodeJS.Timeout|null} */
let _timer = null;

/**
 * Per-sequence monitor state, keyed by sequence id. Ephemeral: every durable
 * fact lives on the sequence row.
 * @type {Map<number, {idleTicks: number, prevDigest: (string|undefined), warnedCreatedAt: boolean,
 *   warnedWindow: boolean, loggedUnprofiled: boolean, cursorWarnLogged: boolean, loggedNative: boolean}>}
 */
const _sequences = new Map();

/**
 * The recovery gate's answer for a sequence, and its sentence when it is
 * withholding. The sentence is asked for only then: it reads the store.
 * @param {object} sequence - The sequence row
 * @returns {{taskWithheld: boolean, heldHint: (string|null)}}
 */
function _withheldOpts(sequence) {
  const taskWithheld = _internal.taskWithheld(sequence);
  return { taskWithheld, heldHint: taskWithheld ? _internal.heldHint(sequence) : null };
}

/**
 * The nudge line, containing only TangleClaw-controlled bytes.
 *
 * One line with no embedded newlines: `tmux.sendKeys` sends a single Enter
 * after the whole line, so a second line would submit half a sentence.
 * @param {object} sequence - The sequence row
 * @param {number} stepCount - How many steps the sequence has
 * @param {object} [opts]
 * @param {boolean} [opts.taskWithheld=false] - The recovery gate's answer for
 *   this sequence (`launchSequence.taskStepWithheld`), asked by the caller so
 *   this line describes the gate rather than re-deciding it
 * @param {string|null} [opts.heldHint=null] - Why the launch is held and what
 *   can be done about it now (`launchSequence.operatorHeldHintFor`), one line.
 *   Without it the line says only that the operator must be told.
 * @returns {string}
 */
function nudgeLine(sequence, stepCount, { taskWithheld = false, heldHint = null } = {}) {
  // #1937 — behind the operator-mode recovery gate the task step is withheld
  // and READY is refused, so either ordinary shape would ask for something the
  // server will not give. The line names the gate and who opens it instead.
  if (taskWithheld) {
    // What can be done about it depends on the login gate as it stands, so the
    // sentence is the caller's: this line must not promise a clear from the
    // Launch readiness panel on an install where that clear is refused.
    return '[TangleClaw] Your launch is waiting: its preflight asked for recovery, so the task step is withheld '
      + `and READY is refused until that recovery is cleared. ${heldHint || 'Tell the operator; nothing you can run opens it.'}`;
  }
  const attest = '`tc start ready --verdict <the preflight verdict step 3 stated> '
    + '--first-action "<what you propose to do first>"`';

  // #1599 — two shapes, because the cursor decides which is true. With every
  // step acknowledged, the old single sentence contradicted its own number
  // ("not acknowledged: 4 of 4") and sent the session back to re-read steps it
  // had already read. A nudge that describes a state it did not observe is the
  // exact failure this train exists to end.
  if (sequence.cursor >= stepCount) {
    return `[TangleClaw] Every step of your launch context is acknowledged (${stepCount} of ${stepCount}), `
      + `but you have not attested yet. Attest with ${attest}. `
      + 'Attesting records that the context arrived and was read; it authorizes nothing. '
      + 'There is nothing to re-read: if you cannot attest, say why.';
  }
  return `[TangleClaw] Your launch context is not acknowledged: ${sequence.cursor} of ${stepCount} step(s). `
    + 'Read each step with `tc start next` and acknowledge it with the command that step prints, then attest with '
    + `${attest}. `
    + 'Attesting records that the context arrived and was read; it authorizes nothing. '
    + 'If you cannot read the steps, say so rather than working from context you never received.';
}

/**
 * Judge one unready sequence and act on it.
 * @param {object} sequence - A row from `listUnready`
 * @param {number} now - The tick's clock reading, in ms
 * @returns {Promise<string>} A code from `VERDICT_MEANINGS`
 */
async function _judge(sequence, now) {
  let st = _sequences.get(sequence.id);
  if (!st) {
    // One flag per message, not one shared flag: a single `logged` boolean lets
    // whichever condition fires first silence the others for the whole launch.
    st = {
      idleTicks: 0, prevDigest: undefined,
      warnedCreatedAt: false, warnedWindow: false, loggedUnprofiled: false, cursorWarnLogged: false, loggedNative: false
    };
    _sequences.set(sequence.id, st);
  }

  const project = _internal.getProject(sequence.projectId);
  if (!project) return 'no-project';

  const createdMs = _internal.parseSqliteUtcMs(sequence.createdAt);
  if (!Number.isFinite(createdMs)) {
    if (!st.warnedCreatedAt) {
      st.warnedCreatedAt = true;
      log.warn('A launch sequence has no readable creation time, so its window cannot be measured', {
        sequence: sequence.id, createdAt: sequence.createdAt
      });
    }
    return 'unreadable-created-at';
  }
  const window = _internal.resolveUnreadyWindow(_internal.loadProjectConfig(project.path));
  if (window.warning && !st.warnedWindow) {
    st.warnedWindow = true;
    log.warn('Project config falls back for the unready window', { project: project.name, warning: window.warning });
  }
  if (now - createdMs < window.ms) return 'within-window';

  // The stamp comes first and unconditionally: it is the observation, and it
  // must not depend on whether a pane happens to be typeable. A session whose
  // pane can never be typed into is exactly the one the operator most needs to
  // see on the dashboard.
  if (_internal.markUnready(sequence.id)) {
    log.info('A launched session has not attested its context within the window', {
      sequence: sequence.id, session: sequence.sessionId, project: project.name, minutes: window.minutes
    });
    _internal.logActivity({
      projectId: sequence.projectId,
      sessionId: sequence.sessionId,
      eventType: 'launch.unready',
      detail: { sequenceId: sequence.id, windowMinutes: window.minutes, cursor: sequence.cursor }
    });
  }

  // A launch that selected its native startup channel is never typed into
  // (#1825 B3, Architect F2): this nudge is a keystroke fallback, and the pane
  // may be sitting on the very trust or login dialog the native path refused to
  // type through. The stamp above still stands — the operator sees the launch
  // is unready. It is never handed to the idle/profile/`injectLine` chain
  // below (#3581) -- that chain keeps its exact legacy-delivery behavior,
  // untouched, and native recovery goes ONLY through `launch-bootstrap`'s own
  // gated kickoff/retry mechanism, re-validating every gate fresh, never a
  // raw pane write. This check runs before the one-nudge cap below, since
  // native delivery never spends that budget at all.
  if (sequence.startupDelivery === 'native') {
    const result = _internal.retryKickoff(sequence.sessionId);
    if (!st.loggedNative) {
      st.loggedNative = true;
      log.info('An unready native-startup session attempts recovery through startup-control', {
        sequence: sequence.id, session: sequence.sessionId, project: project.name, result
      });
    } else {
      log.debug('An unready native-startup session re-attempted recovery through startup-control', {
        sequence: sequence.id, session: sequence.sessionId, project: project.name, result
      });
    }
    // The PERSISTED verdict is always this one, pre-existing code -- see
    // VERDICT_MEANINGS's own comment on why a new string here cannot be
    // introduced; `result` (logged above) carries the real, specific
    // outcome.
    return 'native-startup';
  }

  if (sequence.nudgeCount > 0) return 'already-nudged';

  const session = _internal.getSession(sequence.sessionId);
  if (!session) return 'session-gone';
  if (session.sessionMode === 'webui' || !session.tmuxSession) return 'no-pane';

  const profile = _internal.wakeProfiles()[session.engineId];
  if (!profile) {
    if (!st.loggedUnprofiled) {
      st.loggedUnprofiled = true;
      log.info('An unready session cannot be nudged: its engine has no probed pane signature', {
        sequence: sequence.id, engine: session.engineId
      });
    }
    return 'unprofiled-engine';
  }

  let verdict;
  try {
    verdict = paneWriter.assessPaneIdle(session.tmuxSession, {
      capturePane: _internal.capturePane,
      cursorInfo: _internal.cursorInfo,
      assessIdle: _internal.assessIdle,
      profile,
      lineCount: TMUX_TAIL_LINES,
      prevDigest: st.prevDigest,
      idleTicks: st.idleTicks,
      onCursorError: (err) => {
        // Best-effort, never fatal: a pane that cannot report a cursor is still
        // judged by the weaker text check rather than losing its nudge to a tmux
        // query that failed while the pane itself read fine.
        if (!st.cursorWarnLogged) {
          st.cursorWarnLogged = true;
          log.warn('Cursor probe failed for an unready session — falling back to the text prompt check', {
            sequence: sequence.id, error: err.message
          });
        }
      }
    });
  } catch {
    // The pane vanished mid-poll (a session dying). The prune pass below drops
    // its state once the sequence stops being listed.
    st.idleTicks = 0;
    return 'pane-capture-failed';
  }
  st.prevDigest = verdict.digest;
  st.idleTicks = verdict.idleTicks;
  if (!verdict.idle) {
    // One code, because every one of these is the same answer to the operator:
    // not typed into, try again. Which gate held it is a debug fact, not a state.
    log.debug('An unready session was not nudged this tick', { sequence: sequence.id, reason: verdict.reason });
    return 'pane-busy';
  }

  const lineFor = (row) => nudgeLine(row, _internal.stepCount(), _withheldOpts(row));
  const line = lineFor(sequence);
  const send = (marked) => paneWriter.injectLine(_internal.inject, project.name, line, {
    sessionId: sequence.sessionId,
    ...marked,
    recheck: () => {
      // The session goes on while tmux is asked, and may have attested or read a step.
      const row = _internal.getSequence(sequence.sessionId);
      const owed = row && row.id === sequence.id && !row.readyAt && !row.nudgeCount && lineFor(row) === line;
      return owed ? null : { ok: false, error: 'the session has moved on since it was judged', moot: true };
    }
  });
  let { code, sent } = await send();
  // A session whose model was never observed takes no ordinary line, and this may be the turn that
  // shows it, as the kickoff would have been. Only then: a launch's own send goes past that hold,
  // so it is not used where nothing is held.
  if (sent.code === 'MODEL_ADMISSION_HELD') ({ code, sent } = await send({ launchSend: true }));
  if (code === 'pane-taken' || code === 'moot') {
    st.idleTicks = 0;
    log.debug('An unready session was not nudged this tick', { sequence: sequence.id, reason: sent.error });
    return 'pane-busy';
  }
  if (code === 'control-held') {
    // #1861: a held lane refused the nudge before anything was typed. That is
    // the control state working, not a pane fault.
    log.debug('An unready session was not nudged: its lane is held', { sequence: sequence.id, code: sent.controlRefusal.code });
    return 'control-held';
  }
  if (code === 'inject-failed') {
    log.warn('Could not type the unready nudge into the session pane', {
      sequence: sequence.id, project: project.name, error: sent.error
    });
    return 'inject-failed';
  }
  // Counted only after a successful send: the count answers "was this session
  // told", and a failed paste told it nothing.
  _internal.recordNudge(sequence.id);
  st.idleTicks = 0;
  log.info('Nudged a session that had not attested its launch context', {
    sequence: sequence.id, session: sequence.sessionId, project: project.name
  });
  _internal.logActivity({
    projectId: sequence.projectId,
    sessionId: sequence.sessionId,
    eventType: 'launch.nudged',
    detail: { sequenceId: sequence.id, cursor: sequence.cursor }
  });
  return 'nudged';
}

/**
 * One pass over the unready sequences of live sessions. All of them are judged
 * in the turn that lists them; only the typing takes longer, side by side.
 * @param {number} [now] - The clock reading to judge against
 * @returns {Promise<Record<number, string>>} The verdict per sequence id, for the tests
 *   and for a caller driving the monitor by hand
 */
async function tick(now = Date.now()) {
  const verdicts = {};
  const seen = new Set();
  const judged = _internal.listUnready().map(async (sequence) => {
    seen.add(sequence.id);
    try {
      const verdict = await _judge(sequence, now);
      verdicts[sequence.id] = verdict;
      _internal.recordUnreadyVerdict(sequence.id, verdict);
    // prawduct:allow prawduct/broad-except -- one sequence must not stop the pass; the next tick retries it
    } catch (err) {
      log.warn('Unready check failed for one launch sequence', { sequence: sequence.id, error: err.message });
      verdicts[sequence.id] = 'pane-capture-failed';
    }
  });
  // Sequences that attested, or whose session ended, stop being listed — their
  // in-memory state goes with them rather than accumulating for the process's life.
  for (const id of [..._sequences.keys()]) {
    if (!seen.has(id)) _sequences.delete(id);
  }
  await Promise.all(judged);
  return verdicts;
}

/**
 * Start the monitor. Idempotent — a second call while running is a no-op.
 * @param {object} [opts]
 * @param {number} [opts.intervalMs=15000] - Tick cadence
 * @returns {void}
 */
function start(opts = {}) {
  if (_timer) return;
  const intervalMs = opts.intervalMs || DEFAULT_INTERVAL_MS;
  let underWay = false;
  _timer = setInterval(async () => {
    // A tick that is still typing has not recorded yet whom it told.
    if (underWay) return;
    underWay = true;
    try {
      await tick();
    // prawduct:allow prawduct/broad-except -- a monitor tick must never take the server down
    } catch (err) {
      log.warn('launch-unready: tick error', { error: err.message });
    } finally {
      underWay = false;
    }
  }, intervalMs);
  if (_timer.unref) _timer.unref(); // never hold the event loop open
  log.info('launch-unready monitor started', { intervalMs });
}

/**
 * Stop the monitor and forget its in-memory state.
 * @returns {void}
 */
function stop() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
  _sequences.clear();
}

/**
 * Injectable seams, lazily required the way the other monitors do it: this
 * module is required by `server.js` at load, and `lib/sessions.js` requires the
 * store, the wake monitor and the engines table on its own.
 */
const _internal = {
  listUnready: () => require('./store').launchSequences.listUnreadyOfActiveSessions(),
  getProject: (projectId) => require('./store').projects.get(projectId),
  getSession: (sessionId) => require('./store').sessions.get(sessionId),
  getSequence: (sessionId) => require('./store').launchSequences.getBySession(sessionId),
  loadProjectConfig: (projectPath) => require('./store').projectConfig.load(projectPath),
  resolveUnreadyWindow: (projConfig) => require('./project-config').resolveUnreadyWindow(projConfig),
  markUnready: (sequenceId) => require('./store').launchSequences.markUnready(sequenceId),
  recordUnreadyVerdict: (sequenceId, verdict) => require('./store').launchSequences.recordUnreadyVerdict(sequenceId, verdict),
  recordNudge: (sequenceId) => require('./store').launchSequences.recordNudge(sequenceId),
  stepCount: () => require('./store').LAUNCH_STEP_IDS.length,
  taskWithheld: (sequence) => require('./launch-sequence').taskStepWithheld(sequence),
  heldHint: (sequence) => require('./launch-sequence').operatorHeldHintFor(sequence).text,
  logActivity: (entry) => paneWriter.logActivityBestEffort(
    (e) => require('./store').activity.log(e), log, 'launch-unready: failed to log an activity entry', entry
  ),
  parseSqliteUtcMs: (value) => require('./sessions')._parseSqliteUtcMs(value),
  wakeProfiles: () => require('./medusa-wake').ENGINE_WAKE_PROFILES,
  assessIdle: (opts) => require('./medusa-wake').assessSessionIdle(opts),
  capturePane: (session, options) => require('./tmux').capturePane(session, options),
  cursorInfo: (session) => require('./tmux').cursorInfo(session),
  inject: (projectName, command, options) => require('./sessions').injectCommandAsync(projectName, command, options),
  // (#3581) The only path native recovery goes through -- never this
  // file's own idle/profile/injectLine chain, never a raw pane write. Asked at
  // every tick; it decides itself when a look is due and when to stay quiet (#4317).
  retryKickoff: (sessionId) => require('./launch-bootstrap').recoverUnready(sessionId)
};

module.exports = {
  start,
  stop,
  tick,
  nudgeLine,
  DEFAULT_INTERVAL_MS,
  VERDICT_MEANINGS,
  _internal
};
