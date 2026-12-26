'use strict';

/**
 * Startup dialogs: a screen an engine draws before its prompt, that a launch
 * must not type into.
 *
 * Claude Code asks "do you trust this folder?" the first time it opens a
 * repository, and the option under its cursor is "No, exit". A launch that
 * pastes its prime, or sends any line ending in Enter, while that is on screen
 * confirms the default: the engine exits, the pane dies, and the session reads
 * `crashed` with nothing to say why (#2128).
 *
 * This module is the seeing half. An engine profile declares the dialogs it can
 * show (`capabilities.startupDialogs`), each with the text that identifies it
 * and the code a blocker is recorded under. `watch` reads the pane during boot
 * and answers one of four things: a declared dialog is up, the engine reached
 * its prompt, the pane is gone, or the window passed without either. What a
 * launch does with the answer is the caller's.
 *
 * What it deliberately does not do:
 * - **It never types.** Answering a trust dialog is accepting the folder's
 *   hooks, MCP servers and permission rules on the operator's behalf. That is
 *   the operator's decision, so the dialog is reported and left alone.
 * - **It never guesses a dialog.** Only declared text matches, and only when
 *   every marker of an entry is on screen. A screen it does not recognise is
 *   "undecided", and at the end of the window the launch proceeds as it did
 *   before this module existed, so an unknown screen cannot fail a healthy
 *   launch. One unknown screen is the exception: a row led by the engine's
 *   prompt glyph that is not its composer at rest. That is a menu's selected
 *   option, or typed text, and a launch's own sends are withheld from it under
 *   a code that names no dialog (`withholdFor`).
 * - **It never takes a glyph for a prompt.** A selector draws its selected
 *   option with the engine's prompt glyph. Only the composer at rest is
 *   positive evidence (`_promptRow`).
 * - **It reads no engine state file.** The pane is the one source.
 *
 * @module lib/startup-dialog
 */

const { createLogger } = require('./logger');

const log = createLogger('startup-dialog');

/**
 * How long the boot watch looks for a dialog or a prompt before letting the
 * launch proceed unobserved. Claude Code drew its trust dialog 6 to 9 seconds
 * after launch on a loaded host; the bound leaves room for a much slower boot,
 * and its cost is paid only by a launch whose prompt is never recognised. It is
 * a bound on looking, not a gate on a positive at-rest reading: when it passes,
 * the launch types as it did before boot was watched, and each send takes one
 * last look of its own (`check`).
 * @type {number}
 */
const BOOT_WINDOW_MS = 45_000;

/** How often the boot watch reads the pane. @type {number} */
const BOOT_POLL_MS = 500;

/**
 * How long a dialog that is up is waited on for the operator to answer it.
 * Past this the launch's typed sends stay withheld for good and the blocker
 * stays on the session; the operator can still answer the dialog and type.
 * @type {number}
 */
const ANSWER_WINDOW_MS = 15 * 60_000;

/** How often a dialog that is up is re-read. @type {number} */
const ANSWER_POLL_MS = 2000;

/** How many pane rows each read covers: a dialog is drawn at the top of a fresh pane. @type {number} */
const CAPTURE_LINES = 80;

/**
 * The code a launch send is refused under when the pane's last glyph-led row
 * is not the engine's composer at rest. It names no dialog, because none was
 * recognised.
 * @type {string}
 */
const NOT_AT_PROMPT = 'pane_not_at_prompt';

/**
 * The code a launch send is refused under when the startup-dialog declaration
 * that applies to its engine profile could not be read.
 * @type {string}
 */
const DECLARATION_UNREADABLE = 'startup_dialogs_unreadable';

/**
 * The code a `partial` frame is reported under when its evidence is
 * genuinely ambiguous between MORE THAN ONE declared dialog (#2205): neither
 * is confirmed (its own full marker set, or match, is not on screen), and
 * more than one shares what IS visible (e.g. Claude's folder-trust dialog
 * and its bypass-permissions confirmation both offer "No, exit"). Naming
 * either one by guesswork is the bug this code exists to replace: the
 * refusal states that a startup screen may be showing, without asserting
 * which, rather than mis-attributing it.
 * @type {string}
 */
const STARTUP_SCREEN_SUSPECT = 'startup_screen_suspect';

/**
 * The code a `selector` reading is reported under instead of {@link NOT_AT_PROMPT}
 * when the pane also carries Claude Code's own mid-session `AskUserQuestion`
 * widget footer (#2826, Architect Ruling A2826). `_startupDialogOn` was built
 * to stop a launch's prime from confirming a BOOT-time trust dialog's default
 * ("No, exit"); applied unconditionally to a `READY` session's mid-session
 * `AskUserQuestion` selector, the identical generic reading deadlocked both
 * API command injection and Medusa switchboard nudges against a widget that
 * names no startup dialog at all. Distinguished here on the footer text
 * alone, never on session lifecycle state: wiring a caller-supplied "past
 * boot" signal would need `lib/sessions.js`/`lib/tmux.js`, outside this
 * ruling's own file envelope, and this module's own stated philosophy ("the
 * pane is the one source") already holds every other dialog to exactly this
 * evidentiary standard -- declared text matches, never inferred lifecycle.
 * @type {string}
 */
const ASK_USER_QUESTION = 'mid_session_ask_user_question';

/**
 * The three substrings Claude Code's `AskUserQuestion` widget always draws
 * together in its own footer row (`Enter to select · ↑/ↆ to navigate · Esc
 * to cancel`, per #2826's own issue text) -- matched as substrings across the
 * whole captured frame, not one exact line, so minor separator/whitespace
 * rendering differences never cost a real match.
 * @type {ReadonlyArray<string>}
 */
const ASK_USER_QUESTION_FOOTER_MARKERS = Object.freeze(['Enter to select', 'navigate', 'Esc to cancel']);

/**
 * Whether a captured frame carries Claude Code's `AskUserQuestion` widget's
 * own footer (#2826) -- positive, declared-style text evidence, never a
 * guess from a selector's shape alone (a selector with no such footer is
 * some OTHER menu this module has no declaration for, and stays on the
 * existing generic reading).
 * @param {string[]} lines - Captured pane rows
 * @returns {boolean}
 */
function _hasAskUserQuestionFooter(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return false;
  const joined = lines.join('\n');
  return ASK_USER_QUESTION_FOOTER_MARKERS.every((marker) => joined.includes(marker));
}

/**
 * What to do about each cause of an unresolved look, keyed by the structured
 * cause `check`, `checkEngine` and `look` put on their answer. Chosen by that
 * field only; no cause is recognised from the wording of a message.
 * @type {Record<string, string>}
 */
const UNRESOLVED_REMEDY = Object.freeze({
  lookup: 'Nothing was sent. Sends go through again as soon as TangleClaw can read its engine profiles. If this keeps happening, an engine profile file cannot be read and needs repair: the server log names the error.',
  profile: 'Nothing was sent. That engine profile may be missing, unreadable or malformed, or its file may not carry the profile\'s own `id`: install or restore a valid profile, or repair the file. Sends go through again at the first send after it can be read as that profile.',
  declaration: 'Nothing was sent. Correct the declaration in the engine profile, or set "startupDialogs": [] to declare none; sends go through again once the corrected profile is read (for a declaration taken from another profile, after TangleClaw restarts).',
  look_failed: 'Nothing was sent. Send it again: the check is made afresh each time. If this keeps happening, the server log names the error.'
});

/** Consecutive identical readings of a prompt with no dialog text before boot counts as clear. @type {number} */
const CLEAR_TICKS_REQUIRED = 2;

/**
 * What each `watch` outcome means, keyed by the code it returns.
 * @type {Record<string, string>}
 */
const OUTCOME_MEANINGS = Object.freeze({
  'undeclared': 'the engine declares no startup dialogs, so its pane was not watched',
  'unreadable': 'the engine\'s startup-dialog declaration could not be read, so a dialog it was written for cannot be recognised and its pane was not watched',
  'unprofiled': 'startup dialogs are declared for this engine but no measured prompt signature exists for its profile or its command, so a finished boot cannot be told from a dialog and its pane was not watched',
  'clear': 'the engine reached its prompt with no declared dialog on screen',
  'answered': 'a declared dialog was up, and the engine then reached its prompt',
  'unanswered': 'a declared dialog was still up when the wait for an answer ended',
  'pane-gone': 'the pane ended while it was being watched',
  'timeout': 'neither a declared dialog nor the engine\'s prompt was recognised within the boot window'
});

/**
 * Whether a value is a non-empty string.
 * @param {*} value - Anything
 * @returns {boolean}
 */
function _isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Why a declared dialog entry is unusable, or an empty list when it is sound.
 *
 * An optional `acceptKeys` names the tmux keys that answer the dialog
 * (prepared for `W2-B` `#2168`, which sends them); when present it must be a
 * non-empty list of non-empty strings, same as `markers`.
 * @param {*} entry - One element of `capabilities.startupDialogs`
 * @returns {string[]}
 */
function entryErrors(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return ['is not an object'];
  const errors = [];
  if (!_isText(entry.code) || !/^[a-z][a-z0-9_]*$/.test(entry.code)) errors.push('`code` must be a lower_snake_case string');
  if (!_isText(entry.label)) errors.push('`label` must be a non-empty string');
  if (!_isText(entry.meaning)) errors.push('`meaning` must be a non-empty string');
  if (!Array.isArray(entry.markers) || entry.markers.length === 0 || !entry.markers.every(_isText)) {
    errors.push('`markers` must be a non-empty list of non-empty strings');
  }
  if (entry.acceptKeys !== undefined) {
    if (!Array.isArray(entry.acceptKeys) || entry.acceptKeys.length === 0 || !entry.acceptKeys.every(_isText)) {
      errors.push('`acceptKeys` must be a non-empty list of non-empty strings when present');
    }
  }
  return errors;
}

/**
 * The sound entries of one profile's own `startupDialogs` list.
 * @param {object} engineProfile - Engine profile whose own list is read
 * @param {Array<*>} list - Its `capabilities.startupDialogs`
 * @returns {Array<{code: string, label: string, meaning: string, markers: string[]}>}
 */
function _sound(engineProfile, list) {
  const sound = [];
  for (const entry of list) {
    const errors = entryErrors(entry);
    if (errors.length) {
      // Not matched on, and not forgotten either: `unreadable` reports the
      // same entry, and a launch types nothing while one stands.
      log.warn('An engine declares a startup dialog that cannot be read; a launch on this profile types nothing until it is fixed', {
        engine: engineProfile.id || null, code: (entry && entry.code) || null, errors
      });
      continue;
    }
    sound.push({
      code: entry.code,
      label: entry.label,
      meaning: entry.meaning,
      markers: entry.markers.slice(),
      ...(entry.acceptKeys !== undefined ? { acceptKeys: entry.acceptKeys.slice() } : {})
    });
  }
  return sound;
}

/**
 * What is wrong with one profile's OWN `startupDialogs` declaration.
 *
 * A declaration that is present and cannot be read is not the same as one that
 * is absent, and it is the opposite of an empty one. `[]` is how a profile
 * says its program shows no dialogs; a list with a mistyped entry was written
 * to name a dialog this module can now no longer see. Reading the second as
 * the first would launch unwatched into exactly the screen the entry was for.
 * @param {object|null} profile - An engine profile
 * @returns {Array<{profile: (string|null), entry: (number|null), errors: string[]}>}
 *   One element per unreadable entry (`entry` is its position, from 1), or one
 *   with `entry: null` when the value is present and not a list; empty when
 *   the declaration is absent, empty, or sound
 */
function _ownProblems(profile) {
  const caps = profile && profile.capabilities;
  if (!caps || caps.startupDialogs === undefined) return [];
  const id = profile.id || null;
  if (!Array.isArray(caps.startupDialogs)) return [{ profile: id, entry: null, errors: ['`startupDialogs` must be a list (use [] to declare none)'] }];
  const problems = [];
  caps.startupDialogs.forEach((entry, i) => {
    const errors = entryErrors(entry);
    if (errors.length) problems.push({ profile: id, entry: i + 1, errors });
  });
  return problems;
}

/** @type {Map<string, {dialogs: Array<object>, sourceId: string, problems: Array<object>}>|null} Declared dialogs, the profile that declares them, and what in its declaration could not be read, keyed by engine command. Only a table built from a list that was read is kept here. */
let _byCommand = null;

/**
 * The dialogs declared for each engine COMMAND, from every installed profile.
 *
 * A dialog belongs to the program that draws it, not to the profile that
 * launches it. An operator's own profile for the same program (a second Claude
 * Code profile pinned to another model, say) is a copy made before this field
 * existed, and the bundled-profile sync never touches it, so read by profile
 * alone it would launch into the same dialog unprotected. The first failures
 * this module answers were on exactly such a profile.
 *
 * Built lazily and memoised like the wake table, for the same reason: the
 * store is initialised after every module is loaded, so an empty list means
 * "not ready yet" and is not cached.
 * @returns {Map<string, {dialogs: Array<object>, sourceId: string, problems: Array<object>}>}
 */
function _declaredByCommand() {
  if (_byCommand) return _byCommand;
  let profiles;
  try {
    profiles = _internal.engineProfiles();
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- the launch must not fail on the lookup; the failure is carried in the answer, and every reader of an inherited declaration treats it as unreadable
    log.warn('Engine profiles could not be read while resolving startup dialogs by command', { error: err.message });
    return _unresolved(`the installed engine profiles could not be read (${err.message || 'no reason given'})`);
  }
  // A caller only asks on behalf of a profile, so at least one is installed.
  // An empty list is therefore a store that is not ready or did not answer,
  // not a host with no profiles, and it is not cached.
  if (!profiles || !profiles.length) return _unresolved('the installed engine profiles came back empty');
  // One entry that is not a profile at all (a file holding `null`, a string, a
  // list) means the read of the installed profiles is not to be trusted. It is
  // a failed lookup, said so, and not an exception thrown from the sort below.
  if (!Array.isArray(profiles) || profiles.some((x) => !x || typeof x !== 'object' || Array.isArray(x))) {
    return _unresolved('an installed engine profile is not an object');
  }
  const table = new Map();
  // The profile named after its command first, so the program's canonical
  // profile wins over a variant that happens to sort ahead of it.
  const ordered = profiles.slice().sort((x, y) => Number(y.id === y.command) - Number(x.id === x.command));
  for (const profile of ordered) {
    const own = profile && profile.capabilities && profile.capabilities.startupDialogs;
    if (!profile.command || own === undefined || table.has(profile.command)) continue;
    const sound = Array.isArray(own) ? _sound(profile, own) : [];
    // A declaration that could not be read stands for the command as much as
    // a sound one does: a profile that inherits it inherits the refusal.
    const problems = _ownProblems(profile);
    if (sound.length || problems.length) table.set(profile.command, { dialogs: sound, sourceId: profile.id, problems });
  }
  table.fault = null;
  _byCommand = table;
  return table;
}

/**
 * The by-command table for a lookup that failed: no entries, and the reason.
 *
 * Not cached, so the next asker tries again and a store that recovers is
 * believed at once. **It is not an empty table.** "Nothing is declared for this
 * command" and "what is declared could not be found out" are different
 * answers, and `resolve` turns the second into an unreadable declaration:
 * a profile that takes its dialogs from its program has lost them, and a
 * launch on it must type nothing until they can be read again.
 * @param {string} fault - Why the installed profiles could not be consulted
 * @returns {Map<string, object>} An empty map carrying `fault`
 */
function _unresolved(fault) {
  const table = new Map();
  table.fault = fault;
  return table;
}

/**
 * Compile one `launch.guardedDialogs` entry (Codex's declaration shape, #2177).
 * `compiled` is null when the entry cannot be recognised: it must carry a
 * string `id` and a `match` that compiles as a regular expression.
 * `humanAction` is optional prose, never required — a legacy entry was never
 * asked for it. `error` carries why, only when the pattern itself failed to
 * compile (not when the entry was simply missing `id`/`match`).
 * @param {*} entry
 * @returns {{compiled: ({id: string, re: RegExp, humanAction: string}|null), error: (string|null)}}
 */
function _compileGuardedEntry(entry) {
  if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.match !== 'string' || !entry.match) return { compiled: null, error: null };
  try {
    return { compiled: { id: entry.id, re: new RegExp(entry.match), humanAction: typeof entry.humanAction === 'string' ? entry.humanAction : '' }, error: null };
  } catch (err) {
    // The caller's log line names the entry either way; this is the one
    // place that still knows WHY the pattern itself didn't compile.
    return { compiled: null, error: err.message };
  }
}

/**
 * A profile's `launch.guardedDialogs`, compiled to Codex's own historic
 * shape. `lib/launch-dialog-guard.js` delegates its `read` to this (#2221),
 * so the legacy declaration has one reader instead of two that could drift.
 * @param {object|null} engineProfile
 * @returns {{prompts: Array<{id: string, re: RegExp, humanAction: string}>, unreadable: number}}
 */
function guardedDialogs(engineProfile) {
  const list = engineProfile && engineProfile.launch && engineProfile.launch.guardedDialogs;
  if (list === undefined || list === null) return { prompts: [], unreadable: 0 };
  if (!Array.isArray(list)) {
    log.warn('launch.guardedDialogs is not a list, so the prompts it declares cannot be recognised', { engine: (engineProfile && engineProfile.id) || null });
    return { prompts: [], unreadable: 1 };
  }
  const prompts = [];
  let unreadable = 0;
  for (const entry of list) {
    const { compiled, error } = _compileGuardedEntry(entry);
    if (!compiled) {
      log.warn('A declared guarded dialog has no id/match or an unreadable match pattern, so it cannot be recognised', { engine: engineProfile.id || null, entry: (entry && entry.id) || null, ...(error ? { error } : {}) });
      unreadable += 1;
      continue;
    }
    prompts.push(compiled);
  }
  return { prompts, unreadable };
}

/** Strips ANSI control sequences, so a styled row matches like a plain one. Moved verbatim from `lib/launch-dialog-guard.js` (#2221 A483-W1A-RULING) — kept as its OWN pattern, not merged with this module's `medusa-wake`-based stripping, because `assessGuarded` below is unchanged algorithm with no measured evidence beyond Codex's own composer/dialog positioning; swapping its stripping for a broader one is exactly the kind of untested rewrite this module avoids. */
const _GUARDED_ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * What a captured pane is showing, for a launch deciding whether it may type —
 * Codex's `launch.guardedDialogs` reading (#2177). Moved here verbatim from
 * `lib/launch-dialog-guard.js` (#2221 A483-W1A-RULING) so `lib/launch-dialog-guard.js`
 * can become a pure delegation wrapper with no classification logic of its own.
 * UNCHANGED algorithm: it has no measured evidence or test coverage for anything
 * but Codex's own composer/dialog positioning, and rewriting it without that
 * evidence is exactly the kind of guess this module exists to avoid.
 *
 * The live screen is what lies BELOW the last bare composer row. Codex keeps
 * its opening composer drawn above a startup dialog, and keeps an answered
 * dialog in scrollback above the composer that replaced it, so the same text
 * can be on screen in both states: only its position says which one is live.
 *
 * - `prompt`: a declared guarded dialog is the live screen.
 * - `composer`: a bare composer row is, with no declared prompt below it.
 * - `unrecognised`: neither. Nothing here says the pane is safe to type into.
 *
 * @param {string[]} lines - Captured pane lines, top to bottom.
 * @param {{id: string, re: RegExp, humanAction: string}[]} prompts - From `guardedDialogs`.
 * @param {RegExp|null} promptRe - The engine's bare-composer row pattern, or null when it has none.
 * @returns {{state: 'prompt', prompt: {id: string, humanAction: string}} | {state: 'composer'} | {state: 'unrecognised'}}
 */
function assessGuarded(lines, prompts, promptRe) {
  const rows = (lines || []).map((l) => String(l).replace(_GUARDED_ANSI_RE, ''));
  let composerAt = -1;
  if (promptRe) {
    rows.forEach((row, i) => { if (promptRe.test(row)) composerAt = i; });
  }
  const live = rows.slice(composerAt + 1).join('\n');
  for (const prompt of prompts || []) {
    if (prompt.re.test(live)) return { state: 'prompt', prompt: { id: prompt.id, humanAction: prompt.humanAction } };
  }
  return composerAt >= 0 ? { state: 'composer' } : { state: 'unrecognised' };
}

/**
 * Everything this module knows about one engine profile, found out ONCE.
 *
 * The answer to "what applies to this profile" has three parts: the dialogs,
 * what in the declaration could not be read, and the prompt signature. They
 * come from the same lookup, and that lookup can fail and then recover between
 * two calls. Asked separately, one part can come from the failed lookup and
 * the next from the recovered one: `declared` empty and `unreadable` empty
 * together, which reads as "nothing declared, nothing wrong" and lets a launch
 * type. So an operation that decides anything (one `check`, one `watch`, one
 * launch deciding whether to watch) takes ONE of these and reads every part
 * from it. `declared`, `unreadable` and `promptSignatureFor` each return one
 * part of a snapshot of their own, for callers that need only that part.
 *
 * - A profile's own `capabilities.startupDialogs` is the answer when it has
 *   one, an empty list included: that is how a profile says its program shows
 *   none. Its unreadable entries are its problems.
 * - A profile with none of its own takes what is declared for the command it
 *   runs (see `_declaredByCommand`), problems included.
 * - When that lookup failed, a profile that inherits has ONE problem, the
 *   failure, and no dialogs: what it inherits could not be found out, which is
 *   not the same as nothing. A profile with a declaration of its own does not
 *   depend on the lookup for its dialogs.
 *
 * @param {object|null} engineProfile - Engine profile
 * @returns {{dialogs: Array<{code: string, label: string, meaning: string, markers: string[]}>,
 *   problems: Array<{profile: (string|null), entry: (number|null), errors: string[]}>,
 *   wake: (object|null), lookupFault: (string|null)}} `wake` is the prompt signature (see
 *   `promptSignatureFor`). `lookupFault` is why the installed profiles could not be
 *   consulted, for a profile that inherits; null in every other case, a malformed
 *   entry included.
 */
function resolve(engineProfile) {
  if (!engineProfile) return { dialogs: [], problems: [], wake: null, lookupFault: null };
  // Something that is not a profile at all (a number, a string, a list) is
  // not "a profile that declares nothing": it is a declaration nothing can be
  // read from, and a launch or a send on it is refused like any other.
  if (typeof engineProfile !== 'object' || Array.isArray(engineProfile)) {
    return { dialogs: [], problems: [{ profile: null, entry: null, errors: ['the engine profile is not an object'] }], wake: null, lookupFault: null };
  }
  const caps = engineProfile.capabilities;
  const own = caps ? caps.startupDialogs : undefined;
  const command = engineProfile.command || null;
  // The one lookup. Every part below is read from this table and no other.
  const table = command ? _declaredByCommand() : null;
  const forCommand = table && !table.fault ? (table.get(command) || null) : null;
  const copy = (list) => list.map((d) => ({ ...d, markers: (d.markers || []).slice() }));

  let dialogs = [];
  let problems = [];
  let lookupFault = null;
  if (own !== undefined) {
    problems = _ownProblems(engineProfile);
    // A value that is not a list protects later sends with its program's
    // dialogs where those are known; the launch is refused either way.
    dialogs = Array.isArray(own) ? _sound(engineProfile, own) : copy((forCommand && forCommand.dialogs) || []);
  } else if (command && table.fault) {
    // Carried as its own field, not only as a problem: a lookup that failed
    // leaves NOTHING to read the pane against, which is a different state from
    // a list with one bad entry whose sound entries still can. Readers tell the
    // two apart by this field, never by the wording of the problem.
    lookupFault = table.fault;
    problems = [{
      profile: engineProfile.id || null,
      entry: null,
      lookupFault: table.fault,
      command,
      errors: [`the startup dialogs declared for its command "${command}" could not be looked up: ${table.fault}`]
    }];
  } else if (forCommand) {
    dialogs = copy(forCommand.dialogs);
    problems = forCommand.problems.map((x) => ({ ...x, errors: x.errors.slice() }));
  }

  // #2221 deliberately does NOT merge `launch.guardedDialogs` into THIS
  // list: `lib/sessions.js#_deferEngineInit` (out of this car's file scope)
  // branches its whole launch path on `resolve(profile).dialogs.length`
  // being 0 for a profile with no `capabilities.startupDialogs` — that is
  // precisely Codex's shape today, and it is how a Codex launch reaches its
  // OWN, separately tested #2223 readiness-gate + guarded-dialog path
  // instead of this module's boot watch, which has no measured composer
  // evidence for Codex's rendering. Merging here would silently reroute
  // Codex onto an unverified path. `guardedDialogs`/`assessGuarded` still
  // give `launch.guardedDialogs` entries the ONE shared validator
  // (closing #2221's actual complaint — two declaration shapes with two
  // validation rules) via `lib/launch-dialog-guard.js`'s thin delegation;
  // they are just not folded into this function's own return value.
  const wakeTable = _internal.wakeProfiles() || {};
  const usable = (wake) => !!(wake && wake.promptRe instanceof RegExp && wake.promptGlyph);
  const ownWake = wakeTable[engineProfile.id];
  const sharedWake = forCommand ? wakeTable[forCommand.sourceId] : null;
  const wake = usable(ownWake) ? ownWake : (usable(sharedWake) ? sharedWake : null);
  return { dialogs, problems, wake, lookupFault };
}

/**
 * The startup dialogs that apply to an engine profile, malformed entries dropped.
 *
 * A profile's own `capabilities.startupDialogs` list is the answer when it has
 * one, an empty list included: that is how a profile says its program shows
 * none. A profile with no list of its own takes the dialogs declared for the
 * command it runs (see `_declaredByCommand`).
 *
 * A malformed entry is dropped rather than repaired: a dialog matched on
 * guessed text is the hazard this module exists to avoid.
 * @param {object|null} engineProfile - Engine profile
 * @returns {Array<{code: string, label: string, meaning: string, markers: string[]}>}
 */
function declared(engineProfile) {
  return resolve(engineProfile).dialogs;
}

/**
 * What in the startup-dialog declaration that applies to a profile could not
 * be read: the profile's own when it has one, else the one declared for the
 * command it runs.
 *
 * While this is not empty a launch on the profile types nothing (`watch`
 * answers `unreadable`, and `withholdFor` refuses a launch send), whatever the
 * pane shows. Only a literal `[]` opts a profile out.
 *
 * A profile that inherits is also reported here when the installed profiles
 * could not be consulted at all (the list threw, or came back empty): what it
 * inherits could not be found out, which is not the same as nothing. That
 * answer is not remembered, so it clears by itself when the list reads again.
 * A profile with a declaration of its own, `[]` included, does not depend on
 * the list and is unaffected.
 * @param {object|null} engineProfile - Engine profile
 * @returns {Array<{profile: (string|null), entry: (number|null), errors: string[]}>}
 */
function unreadable(engineProfile) {
  return resolve(engineProfile).problems;
}

/**
 * What could not be read, in words: the profile and each unreadable entry and
 * how to fix it, or, when the lookup of an inherited declaration failed, that
 * failure and the fact that it is not the profile's to fix.
 * @param {Array<{profile: (string|null), entry: (number|null), errors: string[]}>} problems - From `unreadable`
 * @returns {string}
 */
function describeUnreadable(problems) {
  const fault = problems.find((x) => x.lookupFault);
  if (fault) {
    // Not a mistake in the profile, so it does not say to fix one.
    return `startup dialogs that apply to engine profile "${fault.profile || 'this engine'}" could not be looked up: `
      + `it takes them from the profile that declares for its command "${fault.command}", and ${fault.lookupFault}. `
      + 'This is a failure to read TangleClaw\'s installed engine profiles, not an error in that profile';
  }
  const where = (x) => (x.entry === null ? 'its declaration' : `entry ${x.entry}`);
  const parts = problems.map((x) => `${where(x)}: ${x.errors.join('; ')}`);
  const profile = (problems[0] && problems[0].profile) || 'this engine';
  return `engine profile "${profile}" declares startup dialogs TangleClaw could not read (${parts.join(' | ')}). `
    + 'Fix the declaration in the engine profile, or set "startupDialogs": [] to declare none';
}

/**
 * The prompt signature a profile's pane can be read against: its wake profile,
 * with the measured pattern for the engine's BARE composer row.
 *
 * A profile's own measured `wake` block is the answer when it has one. A
 * profile without one takes the wake profile of the profile that declares the
 * dialogs for the command it runs: the prompt, like the dialog, belongs to the
 * program, and that profile's signature is measured, with evidence. What is
 * inherited is the whole signature (the composer pattern, the glyph, the pad
 * and the suggestion styling), never the glyph alone. This is what lets an
 * operator's second profile for the same program be watched through its boot
 * and positively cleared afterwards.
 *
 * It is never guessed. With no measured composer pattern for the profile or
 * its command, this answers null, and nothing can then be read as a prompt:
 * a glyph alone is not one, because a selector draws its selected option with
 * the same glyph.
 * @param {object|null} engineProfile - Engine profile
 * @returns {object|null} A wake profile carrying `promptRe`, or null
 */
function promptSignatureFor(engineProfile) {
  return resolve(engineProfile).wake;
}

/**
 * Forget the by-command table, so the next read rebuilds it. For tests, and for
 * a store that has been pointed somewhere else.
 * @returns {void}
 */
function reset() {
  _byCommand = null;
}

/**
 * Pane rows as one plain string: styling removed, runs of blanks collapsed.
 *
 * An engine colours a dialog word by word, so a marker is only findable once
 * the escape sequences between its words are gone. Blanks are collapsed because
 * a non-breaking space or a doubled space between two words is a rendering
 * detail, not a different dialog.
 * @param {string[]} lines - Captured pane rows
 * @returns {string}
 */
function _plain(lines) {
  const strip = require('./medusa-wake')._strip;
  return strip((lines || []).join('\n')).replace(/[ \t\u00a0]+/g, ' ');
}

/**
 * A marker with its blanks collapsed the way `_plain` collapses the pane's.
 * @param {string} marker - Declared marker text
 * @returns {string}
 */
function _norm(marker) {
  return marker.replace(/[ \t\u00a0]+/g, ' ');
}

/** The frame Grok draws around its composer (1.0.116): a plain top border, and a bottom one that carries the model's name. */
const _FRAME_TOP_RE = /^\s*╭─+╮\s*$/;
const _FRAME_BOTTOM_RE = /^\s*╰─.*─╯\s*$/;

/**
 * Is this row the only row of a frame drawn on all four sides?
 *
 * The bottom border can carry a label (`╰─…─ Grok 4.7 (high) ─╯`), so it is
 * text to `_isDivider`, which stays as strict as its other readers need. It
 * counts here only in its one measured shape: directly under a row led by `│`,
 * with a plain top border directly above, all three beginning in one column. A
 * list of two or more options cannot have that around one of its rows.
 * @param {string[]} rows - Plain (styling-stripped) pane rows
 * @param {number} i - The row asked about
 * @returns {boolean}
 */
function _inFrame(rows, i) {
  if (i < 1 || i + 1 >= rows.length) return false;
  const column = rows[i].search(/\S/);
  return rows[i][column] === '│' && _FRAME_TOP_RE.test(rows[i - 1]) && _FRAME_BOTTOM_RE.test(rows[i + 1])
    && rows[i - 1].indexOf('╭') === column && rows[i + 1].indexOf('╰') === column;
}

/**
 * Is this row inside the composer's box: a border row directly above it and
 * one directly below (Claude Code), or a frame around it (Grok, `_inFrame`)?
 * @param {string[]} rows - Plain (styling-stripped) pane rows
 * @param {number} i - The row asked about
 * @returns {boolean}
 */
function _boxed(rows, i) {
  if (i < 1 || i + 1 >= rows.length) return false;
  const { _isDivider } = require('./medusa-wake');
  return (_isDivider(rows[i - 1]) && _isDivider(rows[i + 1])) || _inFrame(rows, i);
}

/**
 * Where the engine's prompt glyph leads a captured row, and whether the LAST
 * such row is the engine's composer at rest: the only thing this module
 * accepts as positive evidence that a pane is at its prompt.
 *
 * **A row led by the prompt glyph is NOT that.** A selector, in a dialog or a
 * menu, draws its SELECTED option with the same glyph. Counting any glyph-led
 * row as a prompt read "❯ 2. Yes, I accept" as the composer, and a send's
 * Enter could then have confirmed that option.
 *
 * **Only the last glyph-led row is judged**, and every piece of evidence must
 * be about that one row. A session's transcript shows earlier turns under the
 * same glyph, and an old composer can sit above a menu drawn later, so an
 * earlier row that happens to be bare proves nothing about what is at the
 * bottom now. The other way round is the answered case: a menu left in the
 * history above a fresh composer is history.
 *
 * Two readings of that row count:
 *
 * 1. **Bare.** It matches the engine's measured bare-composer pattern
 *    (`promptRe`: the glyph and at most its one pad cell), and the row
 *    directly beneath it is not text. That second half is for an option whose
 *    label wrapped onto the next row, leaving the glyph alone on its own. The
 *    one measured exception is the same wake profile's positive `idleMarker`:
 *    some engines render that status row directly beneath their bare composer.
 *    It is allowed only when the declared marker is actually present; arbitrary
 *    footer text remains unsafe. A frame drawn around the row is not text
 *    either, whatever its bottom border is labelled with (`_inFrame`).
 *
 * 2. **Empty, showing the engine's suggestion.** A fresh composer draws a
 *    faint suggestion after the glyph, so it is not bare, and its text alone
 *    cannot be told from typed input or from an option label. It counts only
 *    when ALL of these hold:
 *    - the terminal cursor is on this row (its row is matched by text, because
 *      a capture can start in the scrollback or lose blank rows at its top,
 *      so the cursor's row number has no origin in common with these indices);
 *    - the cursor is SHOWN (`cursor.visible === true`, tmux's `cursor_flag`):
 *      an engine shows it in its input line and hides it while a selector is
 *      up. A flag tmux did not report is not "shown";
 *    - `medusa-wake`'s `_composerEmpty` says so from the cursor's own styled
 *      row: the cursor rests at the first input column after the glyph and
 *      everything to its right is drawn in the engine's suggestion styling;
 *    - the row is inside the composer's box: a border row directly above it
 *      and one directly below. `_composerEmpty` alone would pass an option
 *      label that happened to be painted faint; a row of a list of two or
 *      more options cannot have a border on both sides.
 *    With no cursor reading, no visibility flag, no styling, or no box, this
 *    reading does not apply and only the bare one can.
 *
 *    Measured on Claude Code 2.1.283 (2026-10-07): the fresh composer sits
 *    between two border rows with the cursor shown at the glyph's column plus
 *    two; on the folder trust dialog and on the `/model` selector the cursor
 *    is hidden and parked ON the selected row's glyph, no border adjoins the
 *    row, and no option text is faint.
 *
 * A composer holding typed text is neither reading, and is deliberately not
 * counted: its text cannot be told from an option row's by content alone —
 * but a THIRD reading, `selector`, is a positive finding that the row is
 * neither (#2219): the row's own cursor evidence says so, not its text.
 *
 * 3. **A selector's selected option.** Measured on the same captures: the
 *    cursor is hidden (`cursor.visible === false`) while it sits on this row,
 *    OR it sits on this row shown but resting exactly on the glyph's own
 *    column (not offset past it, the way a bare prompt's or a draft's cursor
 *    is) with no composer box around the row. Either is positive evidence on
 *    its own; neither composer nor draft can also be true when `selector` is,
 *    because the first disjunct needs the cursor hidden (composer/draft both
 *    require it shown) and the second needs the row unboxed (both require it
 *    boxed). With no cursor on this row at all, `selector` is false, same as
 *    composer and draft: a reading that cannot be told is never asserted.
 *
 * @param {string[]} lines - Captured pane rows
 * @param {object|null} wake - From `promptSignatureFor`; null means no reading
 * @param {{x: number, line: string, visible: (boolean|null)}|null} [cursor] - `tmux.cursorInfo` result, when the caller has one
 * @returns {{last: number, composer: boolean, draft: boolean, selector: boolean, key: string}} `last` is the
 *   index of the last glyph-led row, -1 when there is none or no signature to
 *   read by; `composer` is whether that row is the composer at rest; `draft`
 *   is whether it is positively the composer HOLDING TYPED TEXT (the same
 *   shown cursor, same row and same box, with the cursor reading saying
 *   "input", which is never positive evidence that the pane is at rest);
 *   `selector` is whether it is positively a selector's selected option
 *   (#2219); `key` holds everything the answer rested on (the row, its
 *   neighbours, the cursor), so two readings can be compared for "nothing
 *   moved"
 */
function _promptRow(lines, wake, cursor = null) {
  if (!wake || !(wake.promptRe instanceof RegExp) || !wake.promptGlyph) return { last: -1, composer: false, draft: false, selector: false, key: '' };
  const medusaWake = require('./medusa-wake');
  const rows = (lines || []).map((row) => medusaWake._strip(String(row)));
  let last = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (medusaWake._glyphLeads(rows[i], wake.promptGlyph)) { last = i; break; }
  }
  if (last === -1) return { last, composer: false, draft: false, selector: false, key: '' };
  const above = last > 0 ? rows[last - 1] : null;
  const below = last + 1 < rows.length ? rows[last + 1] : null;
  const key = JSON.stringify([above, rows[last], below, cursor ? [cursor.x, cursor.line, cursor.visible] : null]);
  if (wake.promptRe.test(rows[last])) {
    const textBelow = below !== null && below.trim() !== '' && !medusaWake._isDivider(below) && !_inFrame(rows, last);
    const measuredIdleBelow = textBelow && typeof wake.idleMarker === 'string'
      && wake.idleMarker.length > 0 && below.includes(wake.idleMarker);
    return { last, composer: !textBelow || measuredIdleBelow, draft: false, selector: false, key };
  }
  const onCursorRow = !!cursor && typeof cursor.line === 'string'
    && medusaWake._strip(cursor.line).trimEnd() === rows[last].trimEnd();
  const boxed = _boxed(rows, last);
  const shown = !!cursor && cursor.visible === true;
  const hidden = !!cursor && cursor.visible === false;
  const located = onCursorRow && shown && boxed;
  const empty = located ? _internal.composerEmpty(cursor, wake) : null;
  const composer = empty === true;
  const draft = empty === false;
  const selector = onCursorRow && !composer && !draft
    && (hidden || (shown && !boxed && _cursorOnGlyphColumn(cursor, wake)));
  return { last, composer, draft, selector, key };
}

/**
 * Whether a cursor known to be ON a glyph-led row (the caller's `onCursorRow`)
 * rests exactly on the glyph's own cell — not before it (the glyph was found
 * at all) and not past it (a bare prompt's suggestion, or a draft, moves the
 * cursor at least one cell right of the glyph; see `_composerEmpty`, which
 * this mirrors). Part of `selector`'s positive evidence (#2219): on every
 * selector captured for #2219's measurement, a SHOWN cursor that still sits
 * here, with no composer box around the row, is as telling as a hidden one.
 * @param {{x: number, line: string}} cursor - `tmux.cursorInfo` result
 * @param {{promptGlyph: string}} wake - From `promptSignatureFor`
 * @returns {boolean}
 */
function _cursorOnGlyphColumn(cursor, wake) {
  if (!cursor || !wake || !wake.promptGlyph || !Number.isInteger(cursor.x)) return false;
  const cells = require('./medusa-wake')._cells(cursor.line);
  const glyph = cells.findIndex((c) => c.ch === wake.promptGlyph);
  return glyph !== -1 && cursor.x === glyph;
}

/**
 * For each declared dialog, the index of the last captured row carrying any of
 * its markers, or -1 when no row does. One pass up the rows serves every
 * dialog; it stops once each dialog's row is found.
 * @param {string[]} plainRows - Rows from `_plain(lines).split('\n')`
 * @param {string[][]} markers - Each dialog's markers, normalised by `_norm`, in declaration order
 * @returns {number[]} One index per dialog, in the same order
 */
function _markerRows(plainRows, markers) {
  const last = markers.map(() => -1);
  let open = markers.length;
  for (let i = plainRows.length - 1; i >= 0 && open > 0; i--) {
    for (let j = 0; j < markers.length; j++) {
      if (last[j] === -1 && markers[j].some((m) => plainRows[i].includes(m))) { last[j] = i; open--; }
    }
  }
  return last;
}

/**
 * The index of the LAST row, anywhere in the capture, POSITIVELY the
 * engine's own composer slot: a row that itself starts with the engine's
 * prompt glyph, in the composer's box (`_boxed`). Content
 * beyond the glyph is not checked — the composer draws this shape whether
 * it is bare, showing its suggestion, or holding a draft (the three readings
 * `_promptRow` tells apart using the CURSOR, which only exists for the
 * final frame, not for a row buried in scrollback) — but the glyph itself
 * is required, which a dialog's own body text showing inside a similar box
 * (a title, a divider, a paragraph, a divider, a footer) will not carry
 * (#2711 PRR-A, the custom-dialog regression below). Requires a measured
 * `wake`: with none, nothing here can be POSITIVELY a composer at all
 * (`_promptRow` already answers every row unreadable without one), so this
 * answers -1 rather than guess.
 * @param {string[]} rows - Plain (styling-stripped) pane rows
 * @param {object|null} wake - From `promptSignatureFor`
 * @returns {number} The row index, or -1 when no such row exists
 */
function _lastComposerBoxRow(rows, wake) {
  if (!wake || !wake.promptGlyph) return -1;
  const { _glyphLeads, _isDivider } = require('./medusa-wake');
  for (let i = rows.length - 2; i >= 1; i--) {
    if (_glyphLeads(rows[i], wake.promptGlyph) && !_isDivider(rows[i]) && _boxed(rows, i)) return i;
  }
  return -1;
}

/**
 * One reading of a captured frame: everything `detect`, `assessBoot` and
 * `classify` judge by, each derived once.
 *
 * The three apply different rules to the same facts (the boot rule is
 * stricter than the rule every later look uses, on purpose), so they share
 * this reading and differ only in what they conclude from it. A missing list
 * of dialogs reads as an empty one; no production caller passes one, since
 * `declared` always answers with an array.
 *
 * `lastMarker` is the last row carrying evidence of ANY declared dialog, read
 * loosely (any marker, anywhere, including before the reset boundary below)
 * on purpose: it only ever makes `classify` MORE cautious (never reports
 * `clear` while anything marker-shaped lingers on screen). `dialog` and
 * `owners` are both judged against each dialog's own markers found AT OR
 * AFTER `_lastComposerBoxRow` — never by combining one marker found there
 * with a DIFFERENT marker from BEFORE that point just because both belong
 * to the same declared entry (#2711 PRR-A: a resolved dialog's stale unique
 * marker must not complete a DIFFERENT, merely-partial dialog's set just
 * because they share one marker that is now live) — but ONLY when
 * something marker-shaped exists AFTER the boundary too (`floor` below):
 * with nothing newer to prefer, the boundary would discard a resolved
 * dialog's own evidence with nothing to replace it, which is exactly the
 * naming PRR-A asked to keep for a plain "dialog, then the composer, as
 * expected" frame. `dialog` additionally RANKS every candidate whose full,
 * post-floor marker set is present and positioned no later than the pane's
 * current row, preferring whichever one's SLOWEST marker arrived LATEST —
 * never just the first declared entry that happens to qualify (#2711 PRR-A
 * C1), and the one thing that still needs ranking rather than the boundary
 * alone: with no measured `wake`, or nothing newer than the boundary, `floor`
 * is always -1, so ranking is what still prefers a live dialog over stale
 * history in both of those cases. `owners` lists EVERY declared entry with
 * that same post-floor evidence, in declaration order — `classify`'s
 * `partial` state names the one owner only when there is EXACTLY one; both
 * "none" and "more than one" report a neutral, unattributed code (#2205),
 * because naming either the wrong dialog or a guess between two is worse
 * than naming none.
 * @param {string[]} lines - Captured pane rows
 * @param {Array<{code: string, label: string, meaning: string, markers: string[]}>|null} dialogs - From `declared`
 * @param {object|null} wake - From `promptSignatureFor`
 * @param {object|null} cursor - `tmux.cursorInfo` result, when the caller has one
 * @returns {{text: string, rows: string[], prompt: {last: number, composer: boolean, draft: boolean, key: string}, lastMarker: number, dialog: ({code: string, label: string, meaning: string}|null), owners: Array<object>}}
 */
function _read(lines, dialogs, wake, cursor) {
  const list = dialogs || [];
  const text = _plain(lines);
  const rows = text.split('\n');
  const prompt = _promptRow(lines, wake, cursor);
  const markers = list.map((d) => d.markers.map(_norm));
  const markerRows = _markerRows(rows, markers);
  const lastMarker = Math.max(-1, ...markerRows);
  // Nothing at or before this point counts toward EITHER a confirmed
  // `dialog` match or a named `owners` entry: the composer was positively
  // rendered there, so whatever came before it was already superseded.
  //
  // Applied CONDITIONALLY, though: when nothing marker-shaped exists ANYWHERE
  // after that point either (`lastMarker <= resetAt`), there is no newer
  // evidence to prefer over the old — applying the boundary there would
  // discard a resolved dialog's own evidence with nothing to replace it,
  // turning "composer came after, as expected" into "nothing can be named",
  // which is a real behavior change PRR-A asked NOT to make (the existing
  // `[...TRUST_DIALOG, ...FRESH]`, no-cursor pins: still name trust_required,
  // since nothing newer than it ever appears). The boundary earns its keep
  // only when something DID appear after it (#2711 PRR-A, both rounds).
  const resetAt = _lastComposerBoxRow(rows, wake);
  const floor = lastMarker > resetAt ? resetAt : -1;
  // The LAST row, after that point, carrying EACH of a dialog's own markers
  // (not just "any marker of it" — that is `markerRows` above, kept loose
  // for `lastMarker`'s own looser purpose). Shared by `counts` and the
  // ranking below — the two differ only in what they DO with these
  // positions, never in how they are found.
  const markerPositions = markers.map((ms) => ms.map((m) => {
    let last = -1;
    for (let i = rows.length - 1; i > floor; i--) {
      if (rows[i].includes(m)) { last = i; break; }
    }
    return last;
  }));
  const counts = markerPositions.map((positions) => positions.filter((p) => p !== -1).length);
  const maxCount = Math.max(0, ...counts);
  // Only the dialog(s) with the MOST of their own post-boundary evidence are
  // candidates to be named: a dialog sharing one marker with a fuller match
  // is explained by that fuller match, not a genuine second possibility.
  const owners = maxCount > 0 ? list.filter((d, j) => counts[j] === maxCount) : [];
  // Among every dialog whose FULL marker set is present post-boundary, and
  // positioned no later than the pane's own current row, prefer whichever
  // one's SLOWEST marker arrived LATEST (the highest `Math.min` of its own
  // positions) — never just the first declared entry that happens to
  // qualify (#2711 PRR-A C1). An entry with no competing candidate needs no
  // comparison at all to win, which is what keeps this placing NO limit on
  // how far apart two markers of one truly live dialog may be, matching the
  // documented contract (`docs/configuration-reference.md`: "ALL must be on
  // screen") exactly. Ties (equal `Math.min`) keep declaration order, same
  // as `owners`.
  let dialog = null;
  let dialogRank = -1;
  for (let j = 0; j < list.length; j++) {
    const positions = markerPositions[j];
    if (!positions.every((p) => p !== -1)) continue;
    const latest = Math.max(...positions);
    if (prompt.last > latest) continue;
    const rank = Math.min(...positions);
    if (rank > dialogRank) {
      dialogRank = rank;
      dialog = { code: list[j].code, label: list[j].label, meaning: list[j].meaning };
    }
  }
  return { text, rows, prompt, lastMarker, dialog, owners };
}

/**
 * Which declared dialog is on screen, if any: the `dialog` of `_read`.
 *
 * Two conditions, both required:
 *
 * 1. EVERY marker of the entry is present. One marker alone can be ordinary
 *    text ("No, exit" is also an option of a different dialog), and a
 *    half-drawn frame must not read as a match.
 * 2. No row led by the prompt glyph sits below the dialog's last marker. A
 *    session that is merely TALKING about a dialog (a transcript quoting it, a
 *    tool printing it), or that answered one whose text is still in the
 *    captured history, has its composer drawn underneath; the dialog itself is
 *    the last thing on screen, and its selected option, the only glyph-led row
 *    it draws, is one of its markers. This says only "not this dialog now": it
 *    is NOT a finding that the pane is safe, which is `classify`'s to make,
 *    and a glyph-led row that is not the composer at rest still withholds
 *    every sender there. Without a measured prompt signature this condition
 *    cannot be tested and the answer rests on the markers alone.
 *
 * @param {string[]} lines - Captured pane rows
 * @param {Array<{code: string, label: string, meaning: string, markers: string[]}>} dialogs - From `declared`
 * @param {object|null} [wake] - From `promptSignatureFor`
 * @param {object|null} [cursor] - `tmux.cursorInfo` result, when the caller has one
 * @returns {{code: string, label: string, meaning: string}|null}
 */
function detect(lines, dialogs, wake = null, cursor = null) {
  if (!dialogs || !dialogs.length) return null;
  return _read(lines, dialogs, wake, cursor).dialog;
}

/**
 * One reading of a booting pane, by the boot rule, over `_read`.
 *
 * - `dialog`: a declared dialog is on screen (see `detect`).
 * - `clear`: the engine's composer is on screen (see `_promptRow`) and NO
 *   marker of any declared dialog is. "No marker at all" is stricter than "no
 *   dialog" on purpose: before any dialog has been seen, dialog text on a
 *   fresh pane is a dialog on its way, and a fresh pane has no transcript to
 *   quote one from, so the strictness costs a booting session nothing.
 * - `undecided`: anything else, including a pane that has drawn nothing yet,
 *   and a selector or menu, whose selected option is led by the prompt glyph
 *   but is not the composer.
 *
 * @param {string[]} lines - Captured pane rows
 * @param {Array<object>} dialogs - From `declared`
 * @param {object|null} wake - From `promptSignatureFor`
 * @param {object|null} [cursor] - `tmux.cursorInfo` result, when the caller has one
 * @returns {{state: 'dialog'|'clear'|'undecided', dialog?: object, key?: string}} `key` is
 *   what a `clear` rested on (see `_promptRow`)
 */
function assessBoot(lines, dialogs, wake, cursor = null) {
  const { dialog, prompt, lastMarker } = _read(lines, dialogs, wake, cursor);
  if (dialog) return { state: 'dialog', dialog };
  if (lastMarker !== -1) return { state: 'undecided', key: prompt.key };
  return { state: prompt.composer ? 'clear' : 'undecided', key: prompt.key };
}

/**
 * What one captured frame shows, by the rule every look AFTER boot uses,
 * over `_read`.
 *
 * - `dialog`: a declared dialog is on screen (see `detect`).
 * - `clear`: the engine's composer at rest (see `_promptRow`) is the last
 *   glyph-led row and sits BELOW the last row carrying a declared marker, or
 *   anywhere when no marker is on screen. It is positive evidence only there:
 *   a composer left ABOVE a dialog that is being drawn says nothing about the
 *   dialog, while the composer of a session that is merely quoting one, or has
 *   answered one whose text is still in the captured history, sits underneath
 *   it. With no measured prompt signature nothing is positive evidence and
 *   this is never `clear`.
 * - `noncomposer`: the last glyph-led row is NOT the composer at rest, and
 *   either no declared marker is on screen, or the row is below every marker
 *   and is positively the composer holding typed text (shown cursor on it,
 *   between its two border rows). The first covers both a selected option of
 *   a menu this module has no declaration for AND typed text, which this
 *   state alone does not tell apart — `selector` does (#2219), set true only
 *   when the row's own cursor evidence positively says "selected option" (see
 *   `_promptRow`); false for typed text, and false too when nothing on this
 *   row can say which. The second (`prompt.draft`) is a transcript quoting a
 *   dialog above an operator's draft; `selector` is always false there, since
 *   a located draft and a positive selector reading cannot both be true of
 *   the same row. This state names no dialog either way.
 * - `partial`: a declared marker is on screen with neither the composer at
 *   rest nor a located draft below it, short of a full dialog. A dialog
 *   half-drawn is this, and so is another screen that shares one of its
 *   option texts with a row of its own selected below it (`1. No, exit` above
 *   `❯ 2. Yes, I accept`). It names the entry the marker belongs to, and it
 *   withholds EVERY sender.
 * - `unknown`: no dialog, no marker and no glyph-led row at all.
 * - `empty`: the capture holds no text at all.
 *
 * The one-read `check` and the watch's answer stage both judge by this, so a
 * frame cannot be clear to one and not to the other.
 * @param {string[]} lines - Captured pane rows
 * @param {Array<{code: string, label: string, meaning: string, markers: string[]}>} dialogs - From `declared`
 * @param {object|null} wake - From `promptSignatureFor`, or null when none is measured
 * @param {object|null} [cursor] - `tmux.cursorInfo` result, when the caller has one
 * @returns {{state: 'dialog'|'clear'|'noncomposer'|'partial'|'unknown'|'empty', dialog?: object, partial?: object, key?: string, selector?: boolean, midSessionQuestion?: boolean}}
 *   `key` is what a `clear` or `noncomposer` rested on (see `_promptRow`); `selector` is
 *   present (and only ever `true` or `false`) when `state` is `noncomposer` (#2219).
 *   `midSessionQuestion` (#2826) is present alongside it, also only ever `true` or
 *   `false`: Claude Code's own `AskUserQuestion` footer text is on screen, so a
 *   `true` `selector` here is that widget, not an undeclared startup menu.
 */
function classify(lines, dialogs, wake, cursor = null) {
  const { text, dialog, prompt, lastMarker, owners } = _read(lines, dialogs, wake, cursor);
  if (!text.trim()) return { state: 'empty' };
  if (dialog) return { state: 'dialog', dialog };
  if (prompt.composer && prompt.last > lastMarker) return { state: 'clear', key: prompt.key };
  const midSessionQuestion = _hasAskUserQuestionFooter(lines);
  if (lastMarker === -1) {
    return prompt.last === -1
      ? { state: 'unknown' }
      : { state: 'noncomposer', key: prompt.key, selector: prompt.selector, midSessionQuestion };
  }
  // Marker words above a composer that is positively located and holds typed
  // text are a transcript, not a live dialog: the selected option of a screen
  // that shares a marker has no shown cursor and no box.
  if (prompt.draft && prompt.last > lastMarker) return { state: 'noncomposer', key: prompt.key, selector: false, midSessionQuestion };
  // #2205 / #2711 PRR-A — a specific owner is named only when EXACTLY one
  // declared dialog has the post-boundary evidence: more than one sharing
  // what is visible makes naming either a guess (neither is fully
  // confirmed, or `dialog` above would have matched), and NONE having any
  // (every candidate's own evidence is stale, pre-boundary, or absent) means
  // there is nothing left to attribute this screen to either — which is
  // exactly the case a resolved dialog's stale unique marker, sharing one
  // live marker with a genuinely partial different dialog, now falls into.
  // Both report the same neutral, unattributed code rather than guess.
  if (owners.length !== 1) {
    return {
      state: 'partial',
      partial: {
        code: STARTUP_SCREEN_SUSPECT, label: null,
        meaning: 'A startup screen may be showing, but TangleClaw cannot tell which one: what is visible is shared by more than one declared dialog, or does not confirm any one of them.'
      }
    };
  }
  const owner = owners[0];
  return { state: 'partial', partial: { code: owner.code, label: owner.label, meaning: owner.meaning } };
}

/**
 * Is a declared startup dialog on this pane right now?
 *
 * The question a sender asks immediately before it types, and the one the
 * stored blocker is checked against: the boot watch covers a launch's own
 * first sends, and this covers every later look, whoever makes it.
 *
 * Four answers, because "no dialog was matched" is not "the dialog is gone":
 *
 * - `dialog`: a declared dialog is on screen.
 * - `clear: true`: the pane was read, it shows the engine's prompt, and it
 *   shows no dialog. Only this is evidence that a dialog has been answered.
 * - `noncomposer: true`: the last row led by the prompt glyph is not the
 *   composer at rest. A menu this module has no declaration for draws its
 *   selected option that way, and so does a composer holding typed text.
 *   `selector: true` alongside it (#2219) is the narrower, positive reading:
 *   the row's own cursor evidence confirms it IS that selected option, not
 *   typed text, which is what lets `withholdFor` refuse it for every sender
 *   while still keeping an operator's draft on the broader reading alone.
 * - none of those: the pane says nothing either way. It could not be read
 *   (`unread` carries why, and a read that came back EMPTY counts: tmux's
 *   reader answers a failed capture with no lines rather than an error), or it
 *   shows neither a dialog nor a prompt.
 *
 * A frame caught while a dialog is being drawn shows some of its text and not
 * all of it. That is read once more after a short settle rather than taken as
 * "no dialog": the caller is about to type an Enter into it. A frame that still
 * carries a declared marker with no prompt beneath it after that re-read is
 * reported as `suspect`, naming the entry the marker belongs to. It is not a
 * confirmed dialog, so it is not recorded as one, but a sender must not type
 * into it: the cost of withholding one send is small, and the cost of
 * confirming "No, exit" is the session.
 *
 * A reader that types nothing (a status read) has no Enter to protect, so it
 * passes `settle: false` and is answered from the first frame: no sleep on the
 * server's event loop, and a half-drawn frame is still `suspect`, which is
 * never recorded as a blocker.
 *
 * A sender that must not hold the server's thread reads the pane itself and
 * hands it over as `pane` (#4129). There is no second look then: a half-drawn
 * frame is `suspect`, the send is withheld, and the sender tries again later.
 *
 * @param {string} tmuxName - The tmux session to read
 * @param {object|null} engineProfile - The engine's profile
 * @param {{settle?: boolean, pane?: object}} [opts] - `settle: false` skips the re-read of a
 *   half-drawn frame; every sender that reads the pane here leaves it on (the default).
 *   `pane` is a `tmux.readPaneAsync` answer to judge instead of reading the pane
 * @returns {{declared: boolean, dialog: (object|null), suspect: (object|null), clear: boolean, noncomposer: boolean, selector: boolean, unread: (string|null), promptKnown: boolean, unreadable: (string|null), unresolved: (string|null), unresolvedCause: (string|null)}}
 *   `unreadable` is the sentence from `describeUnreadable` when the declaration
 *   that applies to the profile could not be read, else null. `unresolved` is
 *   that same sentence ONLY when no dialog at all could be read (so the pane
 *   was not read either), and `unresolvedCause` says why: `lookup` (the lookup
 *   of an inherited declaration failed), `declaration` (the declaration is
 *   present and nothing in it is sound), `profile` (from `checkEngine`: the
 *   engine's profile is not available as a profile: missing, unreadable, or
 *   not an object), or `look_failed` (from `look`: the look itself threw). Both are null for a list
 *   with at least one sound entry, whose sound entries still read the pane.
 *   `promptKnown` is false when no measured prompt signature exists for the
 *   profile or its command, in which case `clear` can never be true. `selector`
 *   is true only when `noncomposer` is also true AND the row is positively a
 *   selector's selected option (#2219): the composer's typed-draft keeping path
 *   (Rule #38) is for `noncomposer` without it. `strayText` is there, and true,
 *   only when that row is the engine's composer at rest and holds nothing but
 *   text nobody typed (`medusa-wake.restsOnStrayText`), with the cursor shown:
 *   an engine hides it while a selector is up, so a cursor tmux did not report
 *   as shown proves nothing here (#4159).
 */
function check(tmuxName, engineProfile, opts = {}) {
  // One snapshot for this look: the dialogs, the problems and the prompt
  // signature are never mixed from two lookups (see `resolve`).
  const { dialogs, problems, wake, lookupFault } = resolve(engineProfile);
  const undeclarable = problems.length ? describeUnreadable(problems) : null;
  // `unresolved`: something stands against this declaration and NOT ONE dialog
  // of it could be read, so there is nothing to read the pane against. Two
  // causes, kept apart as a field and never told by their wording: the lookup
  // of an inherited declaration failed, or the declaration is there and every
  // entry of it (or the whole value) is unreadable. A list with at least one
  // sound entry is neither: it reads the pane.
  const unresolved = problems.length > 0 && dialogs.length === 0 ? undeclarable : null;
  const unresolvedCause = unresolved ? (lookupFault ? 'lookup' : 'declaration') : null;
  if (!dialogs.length) return { declared: false, dialog: null, suspect: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, unread: null, promptKnown: false, unreadable: undeclarable, unresolved, unresolvedCause };
  const promptKnown = wake !== null;

  /**
   * One read of the pane.
   * @returns {{unread: (string|null), dialog: (object|null), clear: boolean, noncomposer: boolean, selector: boolean, midSessionQuestion: boolean, partial: (object|null), strayText?: boolean}}
   */
  const look = () => {
    let lines;
    try {
      lines = ((opts.pane ? opts.pane.cap : _internal.capturePaneSync(tmuxName, { lines: CAPTURE_LINES })) || {}).lines || [];
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- the caller is about to type and must be told the pane was not read, not stopped by the read
      return { unread: err.message, dialog: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, partial: null };
    }
    let seen = classify(lines, dialogs, wake, null);
    let strayText = false;
    // The cursor is read only when it can change the answer: a glyph-led row
    // that is not the bare composer may be the composer showing its faint
    // suggestion, or holding a draft under quoted dialog text, which only the
    // cursor can tell from a selected option. A cursor
    // that cannot be read leaves the answer as it stood, which is the less
    // clear one.
    if (wake && (seen.state === 'noncomposer' || seen.state === 'dialog' || seen.state === 'partial')) {
      let cursor = null;
      try {
        cursor = opts.pane ? opts.pane.cursor : _internal.cursorInfoSync(tmuxName);
      } catch {
        // prawduct:allow prawduct/broad-except -- an unreadable cursor is "no cursor reading", which can only leave the answer less clear, never more
        cursor = null;
      }
      if (cursor) {
        seen = classify(lines, dialogs, wake, cursor);
        strayText = seen.state === 'noncomposer' && cursor.visible === true
          && require('./medusa-wake').restsOnStrayText(lines, wake, cursor);
      }
    }
    if (seen.state === 'empty') return { unread: 'the pane read came back empty', dialog: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, partial: null };
    return {
      unread: null, dialog: seen.dialog || null, clear: seen.state === 'clear',
      noncomposer: seen.state === 'noncomposer', selector: !!seen.selector, midSessionQuestion: !!seen.midSessionQuestion, partial: seen.partial || null,
      ...(strayText && { strayText })
    };
  };

  const first = look();
  if (!first.partial) {
    return { declared: true, dialog: first.dialog, suspect: null, clear: first.clear, noncomposer: first.noncomposer, selector: first.selector, midSessionQuestion: first.midSessionQuestion, unread: first.unread, promptKnown, unreadable: undeclarable, unresolved, unresolvedCause, ...(first.strayText && { strayText: true }) };
  }
  if (opts.settle === false || opts.pane) {
    return { declared: true, dialog: first.dialog, suspect: first.partial, clear: first.clear, noncomposer: first.noncomposer, selector: first.selector, midSessionQuestion: first.midSessionQuestion, unread: first.unread, promptKnown, unreadable: undeclarable, unresolved, unresolvedCause };
  }
  _internal.settleSync();
  const second = look();
  // The re-read decides only when it could see the pane. One that came back
  // unread or empty resolves nothing, and the first frame's marker is still the
  // last thing known about the pane, so it goes on withholding.
  const suspect = second.partial || (second.unread ? first.partial : null);
  return { declared: true, dialog: second.dialog, suspect, clear: second.clear, noncomposer: second.noncomposer, selector: second.selector, midSessionQuestion: second.midSessionQuestion, unread: second.unread, promptKnown, unreadable: undeclarable, unresolved, unresolvedCause, ...(second.strayText && { strayText: true }) };
}

/**
 * What, if anything, a send must not be typed over, from one `check` answer and
 * the blocker already stored for the session.
 *
 * THE one statement of this decision. Every sender asks it: the injection path
 * through the session's reconcile, and the pane writer underneath it. Written
 * out separately in each of those, the same table drifted, and each drift was
 * a way to type into a dialog.
 *
 * The rule: **a send goes ahead only on positive evidence, or when nothing
 * stands against it.**
 * - A dialog on the pane withholds.
 * - A declaration of which NOTHING could be read (`seen.unresolved`) withholds
 *   EVERY sender, launch or later: the lookup of an inherited declaration
 *   failed, or the declaration is present with no sound entry, or the engine's
 *   profile could not be fetched, or the look itself threw. No dialog is known for the engine at all, so
 *   nothing can be shown safe to type into. It lifts when a later look finds
 *   it readable. A stored blocker is named in that refusal as recorded and
 *   uncleared, never as on screen.
 * - A declaration with an unreadable entry beside at least one sound one
 *   withholds a LAUNCH send, whatever the pane shows: the entry that was lost names a dialog
 *   nothing can recognise now. Later injections are judged by the entries
 *   that could be read.
 * - A positive reading (the prompt, below any dialog text) withholds nothing.
 * - Otherwise a stored blocker withholds, whatever the reason the read fell
 *   short: the pane could not be checked or read, it shows neither the dialog
 *   nor the prompt, or the engine's profile no longer declares the dialog (in
 *   which case nothing can positively clear it, and it stands until the
 *   session ends or the declaration returns).
 * - With no blocker stored, a suspect frame (part of a declared dialog, no
 *   prompt beneath it) still withholds.
 * - With no blocker stored, a pane whose last glyph-led row is positively a
 *   selector's selected option (`seen.selector`, #2219) withholds EVERY
 *   sender, launch or later, under a code that names no dialog: the row's own
 *   cursor evidence confirms it is not a draft, so there is no draft to keep.
 * - With no blocker stored, a pane whose last glyph-led row is not the
 *   composer at rest, more broadly (`seen.noncomposer`, which also covers a
 *   reading too ambiguous to call `selector` either way), withholds a LAUNCH
 *   send (`opts.launchSend`), under a code that names no dialog. That row is
 *   the selected option of a menu nothing declares, or typed text, and a
 *   launch has no business typing over either: the boot watch gives up on a
 *   menu it cannot name, and without this its sends would follow. A later
 *   injection is not withheld on this broader reading alone (only on the
 *   narrower, positive `selector` above): it keeps an operator's draft and
 *   then clears it (`tmux._clearPromptLine`), which is how a stranded nudge
 *   is recovered, and refusing here would end that.
 *   One such row does not withhold a launch send: text nobody typed, which the
 *   idle gate excuses too (`seen.strayText`, #4159), and only from a send that
 *   clears the input line before it types (`opts.clearsLine`). A pre-key does
 *   not: its Enter would submit that text.
 * - A screen with no dialog text and no glyph-led row at all withholds
 *   nothing: an unrecognised screen must not cost a healthy launch its prime.
 * - When the stored blocker could not be READ, it is not assumed absent: only a
 *   positive reading lets the send through.
 *
 * @param {{declared: boolean, dialog: (object|null), suspect: (object|null), clear: boolean, noncomposer: boolean, selector: boolean, unread: (string|null), promptKnown: boolean, unreadable: (string|null), unresolved: (string|null)}|null} seen -
 *   A `check` answer, or null when the check itself could not be made
 * @param {{code: string, label: string, meaning: string}|null} stored - The session's stored launch blocker
 * @param {{storedUnknown?: (string|null), launchSend?: boolean, clearsLine?: boolean}} [opts] - `storedUnknown` is the reason the
 *   stored blocker could not be READ (a store error). It is a different fact from
 *   a successful read that found none, which is `stored: null` with no option.
 *   `launchSend` marks one of a launch's own sends (pre-keys, prime, kickoff).
 *   `clearsLine` says that the send clears the input line before it types.
 * @returns {{code: string, label: (string|null), meaning: string, why: string}|null}
 *   `label` is null for `launch_blocker_unreadable`, `pane_not_at_prompt` and `startup_dialogs_unreadable`, which name no dialog.
 */
function withholdFor(seen, stored, opts = {}) {
  if (seen && seen.dialog) return { code: seen.dialog.code, label: seen.dialog.label, meaning: seen.dialog.meaning, why: 'it is on screen' };
  // Nothing of this engine's declaration could be read (see `check`), or its
  // profile could not be fetched at all (`checkEngine`): no dialog is known,
  // so no send by anyone can be shown safe. Every sender is refused until a
  // later look finds it readable again.
  if (seen && seen.unresolved) {
    const remedy = UNRESOLVED_REMEDY[seen.unresolvedCause] || UNRESOLVED_REMEDY.profile;
    // A recorded blocker is named as what it is: a record that has not been
    // cleared. Whether its dialog is on screen now is exactly what cannot be
    // told here, so the refusal does not claim it.
    const recorded = stored
      ? ` A launch blocker is also recorded for this session and has not been cleared (${stored.code}${stored.label ? `, the engine's ${stored.label}` : ''}); TangleClaw cannot tell from here whether that dialog is still on screen.`
      : '';
    return { code: DECLARATION_UNREADABLE, label: null, meaning: `${remedy}${recorded}`, why: `The ${seen.unresolved}` };
  }
  // Ahead of a clear reading, on purpose: the pane may look at rest and the
  // dialog the unreadable entry was written for may still be about to draw.
  if (seen && seen.unreadable && opts.launchSend) {
    return {
      code: DECLARATION_UNREADABLE,
      label: null,
      meaning: 'The launch\'s own text was not sent and is not retried; start the session by typing in its pane.',
      why: `The ${seen.unreadable}`
    };
  }
  if (seen && seen.clear) return null;
  if (stored) {
    let why = 'its pane shows neither that dialog nor the engine\'s prompt';
    if (!seen) why = 'its pane could not be checked';
    else if (!seen.declared) why = 'the engine\'s profile declares no such dialog now, so its pane cannot be confirmed clear';
    else if (seen.unread) why = 'its pane could not be read';
    else if (seen.selector) why = 'its pane shows a selected menu option where the engine\'s empty input line would be';
    else if (seen.noncomposer) why = 'its pane shows a selected menu option or typed text where the engine\'s empty input line would be';
    else if (seen.promptKnown === false) {
      why = 'this engine profile has no verified prompt signature, so TangleClaw cannot confirm the dialog was answered; '
        + 'relaunch the session after approving it, or add a measured wake declaration to the profile';
    }
    return { code: stored.code, label: stored.label, meaning: stored.meaning, why };
  }
  if (seen && seen.suspect) {
    return { code: seen.suspect.code, label: seen.suspect.label, meaning: seen.suspect.meaning, why: 'part of it is on screen and it may still be drawing' };
  }
  // #2826: a selector carrying Claude Code's own `AskUserQuestion` footer is
  // reported under its own code, named for what it actually is, BEFORE the
  // generic #2219 selector reading below ever gets a look -- every other
  // selector (no such footer: an undeclared menu this module cannot name)
  // still falls through to it unchanged.
  if (seen && seen.selector && seen.midSessionQuestion) {
    return {
      code: ASK_USER_QUESTION,
      label: null,
      meaning: 'This is Claude Code\'s own mid-session AskUserQuestion menu, not a startup dialog; the send was not typed and is not retried here, but a caller may choose to answer it directly rather than withholding indefinitely.',
      why: 'The pane shows a selected menu option together with Claude Code\'s AskUserQuestion footer text ("Enter to select" / "navigate" / "Esc to cancel")'
    };
  }
  // #2219: refused for EVERY sender, not gated on `opts.launchSend` the way
  // the broader `noncomposer` check below is. `seen.selector` is set only on
  // positive cursor evidence (see `_promptRow`), which is exactly what makes
  // this safe to refuse unconditionally without also ending draft keeping: a
  // row this module cannot positively call a selector still falls through to
  // the narrower, launch-only check, preserving the mid-session draft path.
  if (seen && seen.selector) {
    return {
      code: NOT_AT_PROMPT,
      label: null,
      meaning: 'Answer or dismiss what is on the pane, or empty its input line; the send was not typed and is not retried.',
      why: 'The last line led by the engine\'s prompt mark is positively a selected menu option: the cursor is hidden, or rests on the prompt mark\'s own column with no composer border around the row'
    };
  }
  if (seen && seen.noncomposer && opts.launchSend && !(seen.strayText && opts.clearsLine)) {
    return {
      code: NOT_AT_PROMPT,
      label: null,
      meaning: 'Answer or dismiss what is on the pane, or empty its input line; the launch\'s own text was not sent and is not retried.',
      why: 'The last line led by the engine\'s prompt mark is not its empty input line: it is a selected menu option, or text already typed there'
    };
  }
  // Whether a blocker is stored could not be read. That is not "none stored":
  // the record is the floor under exactly the readings that fall short here,
  // so without it only a positive reading (handled above) lets a send through.
  // The refusal says what is true, that the record could not be read, and
  // claims no dialog.
  if (opts.storedUnknown) {
    return {
      code: 'launch_blocker_unreadable',
      label: null,
      meaning: 'Retry the send. If it keeps happening, the server log names the store error.',
      why: `TangleClaw could not read whether a launch blocker is recorded for this session (${opts.storedUnknown}), `
        + 'and its pane does not positively show the engine\'s prompt'
    };
  }
  return null;
}

/**
 * The profile id a session's engine id names.
 *
 * A session's engine id is not always a profile id: an OpenClaw session
 * carries `openclaw:<connection>`, and its profile is the base `openclaw` one
 * (the mapping `sessions.launchSession` makes when it starts the session).
 * Every reader here resolves through this, so a connection-qualified engine is
 * never mistaken for a profile that is missing.
 * @param {string|null|undefined} engineId - A session's engine id
 * @returns {string|null} The profile id, or null when no engine is named
 */
function profileIdOf(engineId) {
  if (typeof engineId !== 'string' || !engineId) return null;
  return engineId.startsWith('openclaw:') ? 'openclaw' : engineId;
}

/**
 * Whether what the profile store handed back IS the profile that was asked for.
 *
 * THE one identity test, asked wherever a fetched profile is about to be
 * trusted: by a sender (`checkEngine`) and by a launch before it creates a
 * pane (`sessions.launchSession`).
 *
 * - A profile is a plain object. Nothing, or a file that parses to a number, a
 *   string or a list, is not one, and is not read as "a profile that declares
 *   nothing". The store answers nothing both for a file that is absent and for
 *   one holding `null`, so this does not claim to know which.
 * - A well-formed object is still not THIS profile unless it says so. `{}`
 *   parses, declares nothing, and would otherwise read as a healthy profile
 *   with no dialogs. Every profile TangleClaw saves or validates carries its
 *   id; one that does not, or carries another's, is not trusted to say what
 *   this engine shows.
 *
 * It is identity and no more. It does not validate the profile: an object
 * carrying the right `id` and broken fields is taken as the profile.
 * @param {*} fetched - What `store.engines.get(profileId)` returned
 * @param {string} profileId - The profile id that was asked for
 * @returns {{profile: (object|null), unidentified: (object|null), detail: (string|null)}}
 *   `profile` when it is that profile; else `detail` says what was returned,
 *   and `unidentified` holds it when it is at least a plain object
 */
function identify(fetched, profileId) {
  if (!fetched || typeof fetched !== 'object' || Array.isArray(fetched)) {
    return { profile: null, unidentified: null, detail: fetched == null ? 'the store returned no profile' : 'what the store returned is not a profile' };
  }
  if (typeof fetched.id !== 'string' || fetched.id !== profileId) {
    return {
      profile: null,
      unidentified: fetched,
      detail: typeof fetched.id === 'string'
        ? `what the store returned identifies itself as "${fetched.id}"`
        : 'what the store returned does not carry an `id`'
    };
  }
  return { profile: fetched, unidentified: null, detail: null };
}

/**
 * `check`, for a sender that knows the session's ENGINE and not its profile.
 *
 * Fetching the profile is part of the look. When an engine is named, the store
 * is open, and that engine's profile cannot be fetched as THAT profile (the
 * read throws, nothing comes back, what comes back is not a plain object, or
 * it is an object whose `id` is not the string profile id that was asked for),
 * nothing is known about what its pane may be
 * showing: the same state as a declaration of which nothing could be read. It
 * is answered as `unresolved` with cause `profile`, which `withholdFor` refuses
 * for every sender, and it lifts at the first later look that fetches the
 * profile. One cause, `profile`, covers every way the fetch can fail to yield
 * the profile, because the store cannot tell a missing file from one holding
 * `null`; the remedy names the possibilities and does not assert which.
 *
 * The identity test is deliberately that and no more. It does not validate the
 * profile: an object carrying the right `id` and broken fields is taken as the
 * profile, and what those fields declare is judged by `resolve` as usual.
 *
 * Unchanged, on purpose: a send that names no engine has no profile to fetch
 * and is judged by the stored blocker alone; and a process with no store open
 * has no sessions and nothing to consult.
 * @param {string} tmuxName - The tmux session to read
 * @param {string|null} engineId - The session's engine id
 * @param {{settle?: boolean, pane?: object}} [opts] - Passed to `check`
 * @returns {object} A `check` answer
 */
function checkEngine(tmuxName, engineId, opts = {}) {
  // Through the module's own export, so the one `check` a caller (or a test)
  // sees is the one this uses.
  const look = (name, profile) => module.exports.check(name, profile, opts);
  const profileId = profileIdOf(engineId);
  if (!profileId) return look(tmuxName, null);
  let profile = null;
  let unidentified = null;
  let detail = null;
  try {
    const got = identify(_internal.engineProfile(profileId), profileId);
    profile = got.profile;
    unidentified = got.unidentified;
    detail = got.detail;
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- the fetch is part of the look; its failure is carried in the answer and refused there, not thrown at a sender
    detail = `it could not be read (${err.message || 'no reason given'})`;
  }
  if (profile) return look(tmuxName, profile);
  // With no store open there are no sessions and nothing to refuse on: the
  // look is made as it always was, on whatever object came back.
  if (!_internal.storeOpen()) return look(tmuxName, unidentified);
  log.warn('An engine profile could not be fetched before a send; the send is refused', { session: tmuxName, engineId, profileId, detail });
  const named = profileId === engineId ? `"${profileId}"` : `"${profileId}" (for engine "${engineId}")`;
  return {
    declared: false, dialog: null, suspect: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, unread: null, promptKnown: false,
    unreadable: null,
    unresolved: `engine profile ${named} is not available: ${detail}, so TangleClaw cannot tell what this session's engine may be showing`,
    unresolvedCause: 'profile'
  };
}

/**
 * THE look a sender makes: `check` or `checkEngine`, with a failure of the
 * look itself carried in the answer.
 *
 * A look can throw: a profile store that answers with something no code path
 * expected, a pane reader that fails in a way it does not catch. A sender that
 * caught that and typed anyway would be typing on no reading at all, the one
 * thing every rule here exists to prevent. So for a send that names its engine
 * while the store is open, a look that throws is answered as `unresolved` with
 * cause `look_failed`, which `withholdFor` refuses for every sender. Nothing
 * is remembered: the next look is made afresh.
 *
 * Unchanged, on purpose: a send that names no engine, and a process with no
 * store open, have nothing to consult; for those the throw is passed on to the
 * caller, which treats it as it always did.
 * @param {string} tmuxName - The tmux session to read
 * @param {{engineId?: (string|null), engineProfile?: (object|null), settle?: boolean, pane?: object}} target - The session's engine id, and its
 *   profile when the caller already holds it (a launch does); `settle` and `pane` are passed to `check`
 * @returns {object} A `check` answer
 * @throws {Error} Only for a send with no engine named, or with no store open
 */
function look(tmuxName, target = {}) {
  const engineId = target.engineId || null;
  const engineProfile = target.engineProfile || null;
  const opts = { ...(target.settle === false && { settle: false }), ...(target.pane && { pane: target.pane }) };
  try {
    return engineProfile ? module.exports.check(tmuxName, engineProfile, opts) : module.exports.checkEngine(tmuxName, engineId, opts);
  } catch (err) {
    // prawduct:allow prawduct/broad-except -- whatever failed, the look did not complete; that is carried in the answer and refused, or passed on where there is nothing to refuse on
    const named = !!(profileIdOf(engineId) || (engineProfile && engineProfile.id));
    let open = false;
    try { open = !!_internal.storeOpen(); } catch { open = false; }
    if (!named || !open) throw err;
    log.warn('The startup-dialog look failed before a send; the send is refused', { session: tmuxName, engineId, error: err.message });
    return {
      declared: false, dialog: null, suspect: null, clear: false, noncomposer: false, selector: false, midSessionQuestion: false, unread: null, promptKnown: false,
      unreadable: null,
      unresolved: `check TangleClaw makes before typing into this session could not be completed (${err.message || 'no reason given'}), so it cannot tell what the session's engine may be showing`,
      unresolvedCause: 'look_failed'
    };
  }
}

/**
 * The sentence a refused send carries, from a `withholdFor` answer.
 * @param {{code: string, label: (string|null), meaning: string, why: string}} withhold - What withholds the send
 * @returns {string}
 */
function refusalText(withhold) {
  if (!withhold.label) return `${withhold.code}: nothing was typed into the session. ${withhold.why}. ${withhold.meaning}`.trim();
  return `${withhold.code}: nothing was typed into the session, because of its engine's ${withhold.label} (${withhold.why}). ${withhold.meaning}`;
}

/** Seams a test replaces; production reads tmux and the wall clock. */
const _internal = {
  // The watch reads a pane twice a second for a whole boot, so it uses the
  // non-blocking reader: on a loaded host one synchronous read was measured at
  // 120 to 170 ms, which would hold the server's event loop for a quarter of
  // every launch. A sender's single look (`check`) reads the pane synchronously
  // where the send it guards is, and is given the pane where it is not (#4129).
  // Resolves to the capture with the cursor read alongside it, when there is one.
  capturePane: async (name, opts) => {
    const read = await require('./tmux').readPaneAsync(name, opts);
    return { ...read.cap, cursor: read.cursor || null };
  },
  capturePaneSync: (name, opts) => require('./tmux').capturePane(name, opts),
  cursorInfoSync: (name) => require('./tmux').cursorInfo(name),
  composerEmpty: (cursor, wake) => require('./medusa-wake')._composerEmpty(cursor, wake),
  // How long a half-drawn dialog is given to finish drawing before the one re-read.
  settleSync: () => require('node:child_process').execSync('sleep 0.25'),
  probeSession: (name) => require('./tmux').probeSession(name),
  engineProfiles: () => require('./store').engines.list(),
  engineProfile: (id) => require('./store').engines.get(id),
  storeOpen: () => require('./store').getDb() !== null,
  wakeProfiles: () => require('./medusa-wake').ENGINE_WAKE_PROFILES,
  paneDigest: (lines, wake) => require('./medusa-wake')._paneDigest(lines, wake),
  now: () => Date.now(),
  // Unref'd: a watch can run for the whole answer window, and a pending poll
  // must never be what keeps a stopping server (or a finished test) alive.
  sleep: (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t && typeof t.unref === 'function') t.unref(); })
};

/**
 * Watch a freshly launched pane until it is safe to type into, or known not to be.
 *
 * Two bounded stages. The boot stage reads the pane until a declared dialog is
 * up, the prompt is up, the pane is gone, or `bootWindowMs` passes. If a dialog
 * was seen, `onDialog` is called once and the answer stage keeps reading, more
 * slowly, until the prompt appears (the operator answered), the pane is gone
 * (they declined, or something typed), or `answerWindowMs` passes.
 *
 * Never throws and never rejects: a launch must not fail on its watch.
 *
 * @param {object} args
 * @param {string} args.tmuxName - The tmux session to read
 * @param {object} args.engineProfile - The engine's profile, for its declared dialogs
 * @param {{dialogs: Array<object>, problems: Array<object>, wake: (object|null), lookupFault: (string|null)}} [args.resolved] - A
 *   `resolve` snapshot the caller already took for this profile; taken here when absent
 * @param {function(object): void} [args.onDialog] - Called once, when a declared
 *   dialog is first seen, with `{code, label, meaning}`
 * @param {number} [args.bootWindowMs] - Boot stage bound
 * @param {number} [args.answerWindowMs] - Answer stage bound
 * @returns {Promise<{outcome: string, meaning: string, dialog: (object|null), waitedMs: number, unreadable?: string, lookupFault?: boolean}>}
 *   `outcome` is a key of `OUTCOME_MEANINGS`. On `unreadable`, `unreadable`
 *   says what could not be read and `lookupFault` whether the cause was a
 *   failed lookup of an inherited declaration and not a bad entry. `dialog` is the dialog that was
 *   seen, on `answered`, `unanswered`, and a `pane-gone` that followed one.
 */
async function watch(args) {
  const { tmuxName, engineProfile, onDialog } = args;
  const started = _internal.now();
  const done = (outcome, dialog = null) => ({
    outcome, meaning: OUTCOME_MEANINGS[outcome], dialog, waitedMs: _internal.now() - started
  });

  // One snapshot for the whole watch, the caller's when it already took one
  // to decide to watch at all: the decision and the watch then cannot rest on
  // two different lookups (see `resolve`).
  const { dialogs, problems, wake, lookupFault } = args.resolved || resolve(engineProfile);
  if (problems.length) return { ...done('unreadable'), unreadable: describeUnreadable(problems), lookupFault: !!lookupFault };
  if (!dialogs.length) return done('undeclared');
  if (!wake) return done('unprofiled');

  /**
   * One reading: the pane's state, or `gone` when tmux says the session ended.
   * A read that fails while the session is still there is `undecided`.
   * @returns {Promise<{state: string, dialog?: object, digest?: string}>}
   */
  const read = async (stage) => {
    let lines;
    let cursor = null;
    try {
      const cap = (await _internal.capturePane(tmuxName, { lines: CAPTURE_LINES })) || {};
      lines = cap.lines || [];
      cursor = cap.cursor || null;
    } catch {
      // prawduct:allow prawduct/broad-except -- a pane that cannot be read is asked about below, never assumed gone
      let probe = null;
      try { probe = _internal.probeSession(tmuxName); } catch { /* an unanswered probe is not a death */ }
      if (probe && probe.answered && !probe.live) return { state: 'gone' };
      return { state: 'undecided' };
    }
    // The wake monitor's digest, so "held still" means here what it means to
    // every other gate that types into a pane. That digest leaves out the
    // last glyph-led row and everything under it, and knows nothing of the
    // cursor, which is exactly what a clear reading rests on. So the reading's
    // own evidence is added (`stable`): two clear readings count as one held
    // still only if the row, its neighbours and the cursor did too.
    const digest = _internal.paneDigest(lines, wake);
    const stable = (reading) => `${digest}\u0000${reading.key || ''}`;
    // The two stages ask different questions of the same frame, on purpose.
    //
    // BOOT asks whether a dialog might still be coming. A fresh pane has no
    // history to quote a dialog from, so ANY marker text is taken as a dialog
    // on its way (`assessBoot`), and a prompt counts only with none on screen.
    //
    // ANSWER asks whether a dialog that was seen has been answered. Its text
    // can stay in the captured history after the engine moves on, so that
    // stricter rule would never see the prompt again and the launch would
    // never resume. Here the frame is judged as every later look judges it
    // (`classify`): a prompt below the last marker is the answer.
    if (stage === 'boot') {
      const boot = assessBoot(lines, dialogs, wake, cursor);
      return { ...boot, digest: stable(boot) };
    }
    const seenNow = classify(lines, dialogs, wake, cursor);
    if (seenNow.state === 'dialog') return { state: 'dialog', dialog: seenNow.dialog, digest };
    return { state: seenNow.state === 'clear' ? 'clear' : 'undecided', digest: stable(seenNow) };
  };

  // Boot stage.
  const bootDeadline = started + (args.bootWindowMs ?? BOOT_WINDOW_MS);
  let seen = null;
  let clearTicks = 0;
  let prevDigest;
  while (_internal.now() < bootDeadline) {
    const r = await read('boot');
    if (r.state === 'gone') return done('pane-gone');
    if (r.state === 'dialog') { seen = r.dialog; break; }
    // A prompt counts once it has held still: the first frame with a glyph row
    // can be one the engine is about to replace with a dialog.
    clearTicks = r.state === 'clear' ? (r.digest === prevDigest ? clearTicks + 1 : 1) : 0;
    prevDigest = r.digest;
    if (clearTicks >= CLEAR_TICKS_REQUIRED) return done('clear');
    await _internal.sleep(BOOT_POLL_MS);
  }
  if (!seen) return done('timeout');

  if (typeof onDialog === 'function') {
    try {
      onDialog(seen);
    } catch (err) {
      // prawduct:allow prawduct/broad-except -- recording the blocker must not end the watch that keeps input out of the dialog
      log.warn('Recording a startup dialog failed', { session: tmuxName, code: seen.code, error: err.message });
    }
  }

  // Answer stage.
  const answerDeadline = _internal.now() + (args.answerWindowMs ?? ANSWER_WINDOW_MS);
  clearTicks = 0;
  prevDigest = undefined;
  while (_internal.now() < answerDeadline) {
    await _internal.sleep(ANSWER_POLL_MS);
    const r = await read('answer');
    if (r.state === 'gone') return done('pane-gone', seen);
    clearTicks = r.state === 'clear' ? (r.digest === prevDigest ? clearTicks + 1 : 1) : 0;
    prevDigest = r.digest;
    if (clearTicks >= CLEAR_TICKS_REQUIRED) return done('answered', seen);
  }
  return done('unanswered', seen);
}

module.exports = {
  CAPTURE_LINES,
  BOOT_WINDOW_MS,
  ANSWER_WINDOW_MS,
  OUTCOME_MEANINGS,
  NOT_AT_PROMPT,
  DECLARATION_UNREADABLE,
  STARTUP_SCREEN_SUSPECT,
  ASK_USER_QUESTION,
  resolve,
  declared,
  unreadable,
  describeUnreadable,
  guardedDialogs,
  assessGuarded,
  reset,
  entryErrors,
  detect,
  assessBoot,
  classify,
  check,
  checkEngine,
  identify,
  look,
  profileIdOf,
  withholdFor,
  refusalText,
  promptSignatureFor,
  watch,
  _internal
};
