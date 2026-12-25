'use strict';

/**
 * The launch kickoff (#1635).
 *
 * A silently primed session boots fully briefed and completely idle. The
 * SessionStart hook hands the prime to the engine as hidden model context, and
 * context is not a turn: the agent has everything it needs and nothing to
 * answer, so it sits at an empty prompt. Nothing in the launch path types into
 * that pane, because `_deferEngineInit`'s paste is the thing silent prime
 * exists to skip.
 *
 * The result was a launch that worked exactly as designed and still served its
 * first step ten minutes late — `launch-unready` was the only writer left, and
 * it is a monitor with a window measured in minutes. Two launches put the same
 * shape on the record: one waited out the window to the second, the other was
 * rescued by a human typing.
 *
 * This module sends ONE line, once, at launch: read your launch context. It is
 * the turn the silent path removed, not a new channel — `prime-delivery-direction.md`
 * §3 already permits serving rules by acknowledged pull, and its first bounding
 * condition is that the pull is acknowledged rather than merely available. A
 * pull nobody is asked to begin cannot be acknowledged, so restoring the prompt
 * is what makes that amendment reachable.
 *
 * What it deliberately is not:
 * - **It is not a retry loop.** It looks for a free pane again and again, but
 *   sends once per session, claimed before the send rather than counted after.
 *   At-most-once is the right side to fail on here: a duplicate turn is the
 *   worse outcome, and `launch-unready` is already the backstop for a send that
 *   never lands. The claim is given back only on the paths where nothing was
 *   typed at all, so a slow boot costs the kickoff nothing while an attempted
 *   write still spends it.
 * - **It is not a gate.** It cannot block, fail or delay a launch, and an
 *   engine it cannot type into safely is left exactly as it is today
 *   (`wrap-direction.md` commitment 3).
 * - **It is not authorization.** The line asks the session to READ its context.
 *   Every confirmation gate the prime carries survives it untouched.
 * - **It carries no rules,** so it writes no `session_rule_deliveries` row. The
 *   hook delivered the rules; a delivery row for a line that carries none is
 *   the true-but-useless accounting Direction §4 exists to forbid.
 *
 * The gates are borrowed, not invented. `ENGINE_WAKE_PROFILES` is what keeps
 * this engine-agnostic: an engine with no live-probed pane signature is never
 * typed into, and degrades to today's behavior with a recorded reason.
 * `assessSessionIdle` is the one idle gate — it refuses a pane that is working
 * and, through `composer-has-input`, one that holds an unsent draft.
 *
 * @module lib/launch-kickoff
 */

const { createLogger } = require('./logger');
const { shellWord } = require('./shell-word');
const paneWriter = require('./launch-pane-writer');
const launchBootstrap = require('./launch-bootstrap');
const { RESUME_AND_STOP, READY_VERDICT_PLACEHOLDER, STEP_COMMAND_CLOSE } = launchBootstrap;

const log = createLogger('launch-kickoff');

/** How many pane lines the idle gate reads, matching the other monitors. */
const TMUX_TAIL_LINES = 15;

/**
 * How long to keep looking for a typeable pane before giving up, and how often
 * to look. The idle gate needs consecutive observations to trust a pane, so a
 * single glance can never satisfy it.
 * @type {number}
 */
const IDLE_POLL_MS = 750;

/**
 * How long to keep looking for a typeable pane without a break.
 *
 * Sized to the same measured fact as `sessions.PANE_READY_TIMEOUT_MS`, and
 * deliberately equal to it: the 2026-08-18 antigravity regression recorded
 * boots north of 41 seconds ("Verifying your account…"), so any horizon
 * shorter than that expires while a slow engine is still starting. A kickoff
 * that times out on a slow boot is precisely the ten-minute wait this module
 * exists to remove, arriving by a different route.
 * @type {number}
 */
const IDLE_TIMEOUT_MS = 90_000;

/**
 * How often to look again once that window has passed, until the unready
 * window opens and `launch-unready` takes over.
 *
 * A screen can need longer to settle than the window lasts: on one host it took
 * 111 to 125 seconds from the launch in every one of 17 launches. A boot watch
 * that ends after a second leaves the window closing before that (#4144). Not
 * one long window instead, because each look asks tmux while the server waits.
 * @type {number}
 */
const REARM_EVERY_MS = 30_000;

/**
 * How long such a later look lasts: a pane that has just stopped writing needs
 * three polls to give the idle gate the two equal ones it asks for.
 * @type {number}
 */
const REARM_LOOK_MS = 3 * IDLE_POLL_MS;

/** How many of the rows that kept changing the log names, the busiest first. */
const LOGGED_ROWS = 5;

/**
 * How long to wait for the tmux server to return from the TCC probe command
 * before treating the read as hung. Sized to complete well before the
 * `_awaitTypeable` window begins: a blocked TCC read never returns, so
 * anything above a few seconds is wasted wall-clock.
 * @type {number}
 */
const PROBE_TIMEOUT_MS = 3000;

/**
 * What each outcome means, keyed by the code `kickoff` returns.
 *
 * Declared rather than left as bare strings, for the same reason
 * `launch-unready` declares its own: these are what the log and the tests read,
 * and a code with no meaning here is a state nobody can explain.
 * @type {Record<string, string>}
 */
const OUTCOME_MEANINGS = Object.freeze({
  sent: 'the session was asked, once, to read its launch context',
  'already-fired': 'this launch has had its one kickoff; the session owns it now',
  'no-sequence': 'this launch has no sequence to read, so there is nothing to begin',
  'not-silent': 'the prime was pasted into the pane, which is itself the first turn',
  'no-pane': 'the session has no tmux pane to type into (a web UI session)',
  'unprofiled-engine': 'the engine has no live-probed pane signature, so nothing may be typed into it safely',
  'pane-busy': 'the pane stayed busy, or held unsent input, until the unready monitor took over',
  'already-begun': 'the session started reading on its own while the pane was being watched, so it needs no kickoff',
  'sequence-gone': 'the launch sequence was not there to read when the pane came free',
  'session-gone': 'the session ended while its pane was being watched',
  'inject-failed': 'typing the kickoff into the pane failed',
  'control-held': 'the lane is held or stopped by its control assignment, so no kickoff was typed; the launch context still says so',
  'tcc-probe-skipped': 'not darwin, project path not TCC-protected, or project path could not be resolved — probe does not apply',
  'tcc-probe-ok': 'the tmux server can read a file inside the project directory',
  'tcc-probe-blocked': 'the tmux server timed out or returned non-zero reading the probe file, while Node can read it — TCC permission gap; remediation logged',
  'tcc-probe-failed': 'the probe could not run (tmux unavailable, unexpected error); kickoff continues'
});

/**
 * How many sessions to remember having kicked off.
 *
 * The set has no natural eviction signal — this module never learns that a
 * session ended — so without a bound it grows for the server's whole life. The
 * oldest entries are the safe ones to drop: session ids only increase, and a
 * session old enough to fall off this window launched long ago and is not about
 * to be kicked off a second time.
 * @type {number}
 */
const FIRED_MEMORY = 512;

/**
 * Sessions already kicked off, so a second call cannot produce a second turn.
 * Keyed by session because that is the granularity of the thing being
 * protected: one launch gets one pane and one first turn.
 *
 * In-memory and ephemeral on purpose: the kickoff is a launch-time one-shot,
 * and the durable answer to whether it worked is already on the sequence row as
 * `pagesServed`/`servedAt`. A restart loses the marker and the unready monitor
 * covers what follows.
 * @type {Set<number>}
 */
const _fired = new Set();

/**
 * The kickoff line, containing only TangleClaw-controlled bytes.
 *
 * One line with no embedded newlines: `tmux.sendKeys` sends a single Enter
 * after the whole line, so a second line would submit half a sentence.
 *
 * It states what reading costs and what it does not buy, because the line is
 * the first thing the session acts on and an instruction to start reading is
 * one word away from reading as an instruction to start working.
 *
 * #1599, in the sibling this module was written beside: the count is read from
 * the sequence rather than assumed, because a line that describes a state it
 * did not observe is the exact failure that train exists to end. A launch is
 * only kicked off at a cursor of zero — `kickoff` returns `already-begun`
 * otherwise — but the number still comes from the row, so the two can never
 * drift apart silently.
 *
 * The freshness/attest/propose wording shares its verbatim fragments with
 * `lib/launch-bootstrap.js`'s `OPENING_ORDER` (#1693), and which of the
 * stages below comes first is not written here either: `_KICKOFF_STAGE_PROSE`
 * walks `launchBootstrap.OPENING_ORDER` at call time (not a module-load-time
 * destructure, so a test can retarget it), the same way the prime and the
 * launch-sequence pages do.
 * @param {object} sequence - The observed sequence row
 * @param {number} stepCount - How many steps the sequence has
 * @returns {string}
 */

/**
 * This line's per-stage framing, keyed by `OPENING_ORDER` stage id. `banner`
 * does not apply — by the time a kickoff fires, the prime already covered it
 * — so only these three are ever selected.
 * @type {Record<string, () => string>}
 */
const _KICKOFF_STAGE_PROSE = {
  sequence: () => `Begin now with \`tc start next\`, acknowledge each step with ${STEP_COMMAND_CLOSE}`,
  freshness: () => 'Then do the read-only freshness checks the task step asks for and attest with '
    + `\`tc start ready --verdict <${READY_VERDICT_PLACEHOLDER}> --first-action "<what you propose to do first>"\``,
  propose: () => `Then ${RESUME_AND_STOP}`
};

function kickoffLine(sequence, stepCount) {
  const body = launchBootstrap.OPENING_ORDER
    .filter((id) => Object.prototype.hasOwnProperty.call(_KICKOFF_STAGE_PROSE, id))
    .map((id) => _KICKOFF_STAGE_PROSE[id]())
    .join('. ');
  return '[TangleClaw] Your launch context is waiting and none of it has been read yet: '
    + `${sequence.cursor} of ${stepCount} step(s) acknowledged. ${body}. `
    + 'Reading and attesting record that the context arrived; they authorize nothing, so honour every '
    + 'confirmation gate your context states. '
    + 'If you cannot read the steps, say so rather than working from context you never received.';
}

/**
 * Probe whether the tmux server process can read inside the project directory
 * on macOS (#2576).
 *
 * A launchd-spawned tmux daemon can lack TCC access to ~/Documents even when
 * the TangleClaw Node process can read it: the daemon gets no EPERM and no
 * prompt — reads simply never answer. This probe runs BEFORE the fire-once
 * slot is claimed, so a blocked daemon produces a structured error at kickoff
 * time rather than a silent wait that costs minutes of diagnosis.
 *
 * Uses `_internal.readdirSync` as the Node baseline: `stat` exits 0 even
 * without TCC access, but `opendir`/`readdir` do not. After listing, the
 * probe attempts to read one byte from the first regular file via
 * `_internal.readByte`; only if Node can read it does the tmux command target
 * that file (head -c 1). If the file is listed but unreadable by Node (e.g.
 * mode 000), both processes are equally blocked — not a TCC gap — so the
 * probe falls back to directory enumeration (ls) for both. Paths are
 * POSIX-single-quoted so names with spaces and special characters are safe.
 * @param {string|null} resolvedPath - Absolute project path, or null
 * @param {string} tmuxName - The tmux session name
 * @returns {string} A code from OUTCOME_MEANINGS
 */
function probeTmuxTcc(resolvedPath, tmuxName) {
  if (_internal.platform() !== 'darwin') return 'tcc-probe-skipped';
  if (!resolvedPath) return 'tcc-probe-skipped';
  const home = _internal.homeDir();
  if (!require('./tcc-folders').projectPathIsProtected(resolvedPath, home)) return 'tcc-probe-skipped';

  let entries;
  try {
    entries = _internal.readdirSync(resolvedPath, { withFileTypes: true });
  } catch {
    // Node itself cannot read the project path; no baseline to compare against.
    return 'tcc-probe-skipped';
  }

  const firstFile = entries.find((e) => e.isFile());
  let probeFilePath = null;
  if (firstFile) {
    const candidate = require('node:path').join(resolvedPath, firstFile.name);
    try {
      _internal.readByte(candidate);
      probeFilePath = candidate;
    } catch (_) {
      // File listed but unreadable by Node; both processes are equally blocked
      // — not a TCC gap. Fall through to directory probe.
    }
  }
  let cmd;
  if (probeFilePath) {
    cmd = `/usr/bin/head -c 1 ${shellWord(probeFilePath)} >/dev/null 2>&1`;
  } else {
    cmd = `/bin/ls ${shellWord(resolvedPath)} >/dev/null 2>&1`;
  }

  let result;
  try {
    result = _internal.runTmuxShell(tmuxName, cmd);
  } catch {
    return 'tcc-probe-failed';
  }

  if (result.error?.code === 'ENOENT') return 'tcc-probe-failed';
  if (result.status === 0 && result.signal == null) return 'tcc-probe-ok';

  log.warn('The tmux server may lack macOS TCC access to the project directory', {
    projectPath: resolvedPath,
    tmuxName,
    status: result.status,
    signal: result.signal,
    remediation: 'Quit the Terminal, re-open it to let macOS prompt for ~/Documents access, then restart TangleClaw — or grant Full Disk Access to the tmux helper in System Settings → Privacy & Security.'
  });
  return 'tcc-probe-blocked';
}

/**
 * What was seen of a pane while waiting for it.
 * @typedef {object} PaneWatch
 * @property {number} since - When the watch began, in ms
 * @property {string} reason - What the last look said
 * @property {string|undefined} digest - The last look's digest of the pane
 * @property {number} digestChanges - How often that digest was another than the look before
 * @property {string[]} rows - The last look's rows, as plain text
 * @property {Map<number, {changes: number, words: boolean}>} changed - Per row, counted from the bottom, starting at 1
 */

/** @returns {PaneWatch} A watch that has seen nothing yet. */
function _newWatch() {
  return { since: _internal.now(), reason: 'no window to look in', digest: undefined, digestChanges: 0, rows: [], changed: new Map() };
}

/**
 * Add one look to a watch: whether the pane moved, and which rows did.
 * @param {PaneWatch} watch - The watch
 * @param {string} digest - This look's digest
 * @param {string[]} lines - This look's rows
 * @returns {void}
 */
function _noteLook(watch, digest, lines) {
  const rows = lines.map((line) => _internal.plainText(line).trimEnd()).reverse();
  if (watch.digest !== undefined && watch.digest !== digest) {
    watch.digestChanges += 1;
    const words = (row) => (row || '').replace(/[^\p{L}]+/gu, ' ').trim();
    for (let i = 0; i < Math.max(rows.length, watch.rows.length); i++) {
      if ((rows[i] || '') === (watch.rows[i] || '')) continue;
      const seen = watch.changed.get(i + 1) || { changes: 0, words: false };
      watch.changed.set(i + 1, { changes: seen.changes + 1, words: seen.words || words(rows[i]) !== words(watch.rows[i]) });
    }
  }
  watch.digest = digest;
  watch.rows = rows;
}

/**
 * What a watch comes to, for the log and the activity entry. The rows are named
 * by where they are and by what kind of change they saw, never by their text:
 * a pane holds whatever its session is about.
 * @param {PaneWatch} watch - The watch
 * @returns {{summary: {reason: string, digestChanges: number, watchedMs: number},
 *   changedRows: Array<{fromBottom: number, changes: number, words: boolean}>}} `words` is false for a row in
 *   which only digits and symbols changed, as a clock or a spinner does
 */
function _summarize(watch) {
  const changedRows = [...watch.changed].map(([fromBottom, seen]) => ({ fromBottom, ...seen }))
    .sort((a, b) => b.changes - a.changes || a.fromBottom - b.fromBottom).slice(0, LOGGED_ROWS);
  return {
    summary: { reason: watch.reason, digestChanges: watch.digestChanges, watchedMs: _internal.now() - watch.since },
    changedRows
  };
}

/**
 * Wait for a pane that is safe to type into, using the shared idle gate.
 *
 * Returns as soon as the gate has seen the streak it requires, so a pane that
 * is ready immediately costs one extra poll rather than the whole window.
 * @param {string} tmuxName - The tmux session name
 * @param {object} profile - The engine's wake profile
 * @param {number} deadline - Absolute ms after which to give up
 * @param {PaneWatch} watch - Gets what each look sees
 * @returns {Promise<boolean>} Whether the pane is safe to type into
 */
async function _awaitTypeable(tmuxName, profile, deadline, watch) {
  let idleTicks = 0;
  while (_internal.now() < deadline) {
    let verdict = null;
    let lines = [];
    try {
      verdict = paneWriter.assessPaneIdle(tmuxName, {
        capturePane: (name, options) => {
          const captured = _internal.capturePane(name, options);
          lines = (captured && captured.lines) || [];
          return captured;
        },
        cursorInfo: _internal.cursorInfo,
        assessIdle: _internal.assessIdle,
        profile,
        lineCount: TMUX_TAIL_LINES,
        prevDigest: watch.digest,
        idleTicks
        // No onCursorError: best-effort, exactly as the unready monitor treats
        // it, but this poll loop logs nothing on a failed cursor probe.
      });
    } catch (err) {
      // Not-ready, not broken: the pane may not exist for the first instants of
      // a launch. A persistent failure still ends at the deadline.
      watch.reason = `pane could not be read (${err.message})`;
    }
    if (verdict) {
      _noteLook(watch, verdict.digest, lines);
      idleTicks = verdict.idleTicks;
      watch.reason = verdict.reason;
      if (verdict.idle) return true;
    }
    await _internal.sleep(IDLE_POLL_MS);
  }
  return false;
}

/**
 * When the unready monitor may nudge this launch, which is when the kickoff
 * leaves the pane to it.
 * @param {number} sessionId - The session
 * @param {number} projectId - Its project, whose own window counts
 * @returns {number} Absolute ms
 */
function _nudgeDueAt(sessionId, projectId) {
  try {
    const project = _internal.getProject(projectId);
    const due = _internal.parseSqliteUtcMs(_internal.getSequence(sessionId).createdAt)
      + _internal.unreadyWindowMs(project && project.path);
    if (Number.isFinite(due)) return due;
  // prawduct:allow prawduct/broad-except -- a launch whose window cannot be read gets the default one, counted from now
  } catch (err) {
    log.debug('The unready window of a launch could not be read; the default counts', { session: sessionId, error: err.message });
  }
  return _internal.now() + _internal.unreadyWindowMs(null);
}

/**
 * Why a launch no longer needs a kickoff, if so.
 * @param {number} sessionId - The session
 * @returns {('already-begun'|'sequence-gone'|'session-gone'|null)} An outcome code from `OUTCOME_MEANINGS`
 */
function _noLongerOwed(sessionId) {
  try {
    if (_internal.sessionEnded(sessionId)) return 'session-gone';
    const sequence = _internal.getSequence(sessionId);
    if (!sequence) return 'sequence-gone';
    return sequence.cursor > 0 ? 'already-begun' : null;
  // prawduct:allow prawduct/broad-except -- a store that cannot be read says nothing about the session; the next look asks again
  } catch (err) {
    log.debug('Whether a launch still needs its kickoff could not be read', { session: sessionId, error: err.message });
    return null;
  }
}

/**
 * Ask a freshly launched session to read its launch context — once.
 *
 * Never throws and never rejects: a launch must not fail on this, so every
 * failure resolves to a code instead.
 * @param {object} args
 * @param {number} args.sessionId - The session whose pane to type into, and the one-shot key
 * @param {number} args.projectId - The project, for the activity entry
 * @param {string} args.projectName - The project name `injectCommand` addresses
 * @param {string|null} args.tmuxName - The tmux session name, or null for a web UI session
 * @param {string} args.engineId - Which engine is driving the pane
 * @param {boolean} args.silentPrime - Whether the prime was delivered silently
 * @param {boolean} args.hasSequence - Whether this launch has a sequence to read
 * @returns {Promise<string>} A code from `OUTCOME_MEANINGS`
 */
async function kickoff(args) {
  const {
    sessionId, projectId, projectName, tmuxName, engineId, silentPrime, hasSequence
  } = args;

  // The three shapes that have no turn to restore, cheapest first. A pasted
  // prime IS the session's first turn, so kicking off after one would be the
  // duplicate submission this fix must not introduce.
  if (!hasSequence) return 'no-sequence';
  if (!silentPrime) return 'not-silent';
  if (!tmuxName) return 'no-pane';

  if (_fired.has(sessionId)) return 'already-fired';

  // Resolve the project path so the TCC probe can check whether the tmux
  // server can read inside it. The probe runs BEFORE claiming the fire-once
  // slot: nothing has been typed, so there is no duplicate-turn risk to guard
  // against and the slot should not be spent on a blocked kickoff.
  let resolvedPath = args.projectPath || null;
  if (!resolvedPath && projectId != null) {
    try { resolvedPath = _internal.getProject(projectId)?.path || null; } catch (_) {}
  }
  const probeOutcome = probeTmuxTcc(resolvedPath, tmuxName);
  if (probeOutcome === 'tcc-probe-blocked') {
    log.info('Launch kickoff skipped: tmux TCC probe indicates the server cannot read the project directory', {
      session: sessionId, project: projectName, path: resolvedPath
    });
    return 'tcc-probe-blocked';
  }

  const profile = _internal.wakeProfiles()[engineId];
  if (!profile) {
    log.info('A launched session cannot be kicked off: its engine has no probed pane signature', {
      session: sessionId, engine: engineId
    });
    return 'unprofiled-engine';
  }

  // Marked BEFORE the send, not after. `launch-unready` counts nudges after a
  // success because it is answering "was this session told"; this one is
  // answering "could a second turn ever be submitted", and the honest answer to
  // that has to be no even when the send is still in flight.
  _fired.add(sessionId);
  // Oldest-first, which is the order a Set iterates in.
  while (_fired.size > FIRED_MEMORY) _fired.delete(_fired.values().next().value);

  return _typeWhenIdle(args, profile);
}

/**
 * The part of {@link kickoff} that waits for the pane and types, for a session
 * whose fire-once slot is claimed.
 * @param {object} args - {@link kickoff}'s
 * @param {object} profile - The engine's wake profile
 * @returns {Promise<string>} An outcome code from `OUTCOME_MEANINGS`
 */
async function _typeWhenIdle(args, profile) {
  const { sessionId, projectId, projectName, tmuxName } = args;
  const watch = _newWatch();
  const dueAt = _nudgeDueAt(sessionId, projectId);
  let until = watch.since + IDLE_TIMEOUT_MS;
  let waitingLogged = false;
  for (;;) {
    if (await _awaitTypeable(tmuxName, profile, until, watch)) {
      const outcome = await _type(args, watch);
      // Another send had the pane and nothing was typed, so the pane is waited for once more.
      if (outcome === 'pane-taken') continue;
      return outcome;
    }
    const over = _noLongerOwed(sessionId);
    if (over) return _notOwed(args, over);
    // These later looks end before the monitor's first, so none of them types beside it. The first
    // one can overlap with it, where the project's window is short or the boot watch ended late;
    // each needs a pane at rest and asks right before it types whether its line is still due.
    if (_internal.now() + REARM_EVERY_MS + REARM_LOOK_MS > dueAt) return _giveUp(args, watch);
    if (!waitingLogged) {
      waitingLogged = true;
      const { summary, changedRows } = _summarize(watch);
      log.info('A launched session is not kicked off yet: its pane is not safe to type into; it is looked at again until its unready window opens', {
        session: sessionId, project: projectName, everyMs: REARM_EVERY_MS, ...summary, changedRows
      });
    }
    await _internal.sleep(REARM_EVERY_MS);
    until = _internal.now() + REARM_LOOK_MS;
  }
}

/** What the log says when a launch no longer needs its kickoff, per outcome. */
const NOT_OWED_MESSAGES = Object.freeze({
  // The turn this module exists to create already happened. Sending now would
  // hand a session that is mid-read an instruction to begin reading.
  'already-begun': 'A launched session needed no kickoff: it had already begun reading its context',
  'sequence-gone': 'A launched session was not kicked off: its launch sequence was gone by the time its pane came free',
  'session-gone': 'A launched session was not kicked off: it ended while its pane was being watched'
});

/**
 * End a kickoff that is not needed any more. Nothing was typed, so the shot is given back.
 * @param {object} args - {@link kickoff}'s
 * @param {('already-begun'|'sequence-gone'|'session-gone')} outcome - Why
 * @returns {string} The outcome
 */
function _notOwed({ sessionId, projectName }, outcome) {
  _fired.delete(sessionId);
  log.info(NOT_OWED_MESSAGES[outcome], { session: sessionId, project: projectName });
  return outcome;
}

/**
 * End a kickoff whose pane never came free, and record that nobody has asked this session to begin.
 * @param {object} args - {@link kickoff}'s
 * @param {PaneWatch} watch - What was seen of the pane
 * @returns {string} The outcome
 */
function _giveUp({ sessionId, projectId, projectName }, watch) {
  // Nothing was typed, so the shot is given back. Claiming it protects against
  // a SECOND turn; a wait that ended without a send never risked one, and
  // keeping the claim here would spend the kickoff on exactly the slow boot it
  // is most needed for.
  _fired.delete(sessionId);
  const { summary, changedRows } = _summarize(watch);
  log.info('A launched session was not kicked off: its pane never became safe to type into', {
    session: sessionId, project: projectName, ...summary, changedRows
  });
  _internal.logActivity({ projectId, sessionId, eventType: 'launch.kickoff', detail: { observed: 'pane-busy', ...summary } });
  return 'pane-busy';
}

/**
 * Type the kickoff into a pane that has come free.
 * @param {object} args - {@link kickoff}'s
 * @param {PaneWatch} watch - What was seen of the pane
 * @returns {Promise<string>} An outcome code from `OUTCOME_MEANINGS`, or `'pane-taken'` when another send had the pane
 */
async function _type(args, watch) {
  const { sessionId, projectId, projectName } = args;
  // Read the sequence NOW rather than trusting the launch-time snapshot.
  // Minutes may have passed since the caller looked, and the whole point of
  // this wait is that something else may have moved in it — a human typing is
  // literally one of the two recorded launches. #1599's rule: state what was
  // observed, or do not state it.
  const sequence = _internal.getSequence(sessionId);
  if (!sequence) return _notOwed(args, 'sequence-gone');
  if (sequence.cursor > 0) return _notOwed(args, 'already-begun');

  // `launchSend`: the kickoff is one of the launch's own sends, so it is also
  // withheld from a pane that is not at the engine's empty input line (a menu
  // nothing declares, or text somebody typed there).
  const { code, sent } = await paneWriter.injectLine(_internal.inject, projectName,
    kickoffLine(sequence, _internal.stepCount()), {
      sessionId,
      launchSend: true,
      recheck: () => {
        const now = _internal.getSequence(sessionId);
        return now && now.cursor > 0 ? { ok: false, error: 'the session has begun reading', moot: true } : null;
      }
    });
  if (code === 'moot') return _notOwed(args, 'already-begun');
  if (code === 'pane-taken') return code;
  if (code === 'control-held') {
    // #1861: refused before anything reached the pane; the lane is held.
    log.info('Launch kickoff not typed: the lane is held', { session: sessionId, project: projectName, code: sent.controlRefusal.code });
    return 'control-held';
  }
  if (code === 'inject-failed') {
    // Deliberately NOT released. `injectCommand` reporting a failure does not
    // prove nothing reached the pane, and a half-written line that later
    // submits is the duplicate turn this one-shot exists to prevent. The
    // unready monitor remains the backstop for a session this leaves unasked.
    log.warn('Could not type the launch kickoff into the session pane', {
      session: sessionId, project: projectName, error: sent.error
    });
    return 'inject-failed';
  }

  const { summary, changedRows } = _summarize(watch);
  log.info('Asked a launched session to read its launch context', {
    session: sessionId, project: projectName, digestChanges: summary.digestChanges, watchedMs: summary.watchedMs, changedRows
  });
  // The activity entry records that the line was SENT. It deliberately claims
  // no more: typing bytes into a pane is not proof the engine consumed the
  // turn, and the receipt that settles that is the sequence's own `pagesServed`.
  _internal.logActivity({
    projectId,
    sessionId,
    eventType: 'launch.kickoff',
    detail: { observed: 'sent' }
  });
  return 'sent';
}

/**
 * Forget which sessions have been kicked off. For the tests, and for a caller
 * driving the module by hand.
 * @returns {void}
 */
function reset() {
  _fired.clear();
}

/**
 * The `tmux` argv for running `cmd` inside `tmuxName`'s session via
 * `run-shell`, targeting whichever SERVER actually hosts that session.
 *
 * A session bootstrapped onto the TCC-authorized server
 * (`lib/tmux.js#createSessionWithTccBootstrap`) shares its name with a thin
 * attach-proxy session of the same name on the DEFAULT server — so a probe
 * sent with no `-L` flag reaches the proxy's server, not the real one, and
 * answers for the wrong process entirely (#2929). `tmux.sessionSocketFlags`
 * checks which server actually holds the name and returns the `-L` flags to
 * reach it (empty for the default server), so this probe is always run
 * against the same server the session itself lives on.
 * @param {string} tmuxName - The tmux session name
 * @param {string} cmd - The shell command to run via `run-shell`
 * @returns {string[]} The full `tmux` argv, socket flags first
 */
function _tmuxArgs(tmuxName, cmd) {
  const socketFlags = require('./tmux').sessionSocketFlags(tmuxName);
  return [...socketFlags, 'run-shell', '-t', tmuxName, cmd];
}

/**
 * Injectable seams, lazily required the way the other launch modules do it:
 * this module is reached from `lib/sessions.js`, which requires the store, the
 * wake monitor and tmux on its own.
 *
 * `getProject` follows the sibling seam in `lib/launch-unready.js:366`,
 * returning the full project row so the TCC probe can resolve the path
 * without requiring `lib/sessions.js` to pass it as an argument.
 */
const _internal = {
  stepCount: () => require('./store').LAUNCH_STEP_IDS.length,
  getSequence: (sessionId) => require('./store').launchSequences.getBySession(sessionId),
  sessionEnded: (sessionId) => {
    const store = require('./store');
    const session = store.sessions.get(sessionId);
    return !!session && session.status !== store.SESSION_STATUS.ACTIVE;
  },
  getProject: (projectId) => require('./store').projects.get(projectId),
  unreadyWindowMs: (projectPath) => require('./project-config')
    .resolveUnreadyWindow(projectPath ? require('./store').projectConfig.load(projectPath) : null).ms,
  parseSqliteUtcMs: (value) => require('./sessions')._parseSqliteUtcMs(value),
  plainText: (line) => require('./medusa-wake')._strip(line),
  wakeProfiles: () => require('./medusa-wake').ENGINE_WAKE_PROFILES,
  assessIdle: (opts) => require('./medusa-wake').assessSessionIdle(opts),
  capturePane: (session, options) => require('./tmux').capturePane(session, options),
  cursorInfo: (session) => require('./tmux').cursorInfo(session),
  inject: (projectName, command, options) => require('./sessions').injectCommandAsync(projectName, command, options),
  now: () => Date.now(),
  // The idle poll's wait is unref'd: a pending kickoff never holds a process
  // open by itself. The server's listener keeps its loop alive regardless, so
  // in production the poll runs to its deadline; a process with nothing else
  // to do (a test file, a script) exits instead of waiting out IDLE_TIMEOUT_MS
  // on a pane that will never answer.
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
  logActivity: (entry) => paneWriter.logActivityBestEffort(
    (e) => require('./store').activity.log(e), log, 'launch-kickoff: failed to log an activity entry', entry
  ),
  platform: () => process.platform,
  homeDir: () => require('node:os').homedir(),
  readdirSync: (p, opts) => require('node:fs').readdirSync(p, opts),
  readByte: (p) => {
    const fs = require('node:fs');
    const fd = fs.openSync(p, 'r');
    try { fs.readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { fs.closeSync(fd); }
  },
  runTmuxShell: (tmuxName, cmd) => {
    const { spawnSync } = require('node:child_process');
    return spawnSync('tmux', _tmuxArgs(tmuxName, cmd), { timeout: PROBE_TIMEOUT_MS, encoding: 'utf8' });
  }
};

module.exports = {
  kickoff,
  kickoffLine,
  probeTmuxTcc,
  reset,
  FIRED_MEMORY,
  IDLE_POLL_MS,
  IDLE_TIMEOUT_MS,
  REARM_EVERY_MS,
  OUTCOME_MEANINGS,
  _fired,
  _internal
};
