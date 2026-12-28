'use strict';

/**
 * Do the rule files on disk hold the rules in force? (#4424)
 *
 * On Claude the rules hooks print `.tangleclaw/session-rules-<n>.json` at every
 * start, clear and compaction. Those files are a rendering of the store's rows,
 * made at launch and again after a rule change, so they can fall behind: a
 * rewrite that failed half-way, a rule set that outgrew its hooks, a file that
 * went missing. This module compares the two and says what it found.
 *
 * What it compares is the files, and nothing else. A match says that at that
 * moment every file a registered hook prints held exactly the rules in force.
 * It does not say what a hook printed, that anyone read it, or that a launch
 * was attested.
 *
 * It renders the rules again with the functions the launch and the refresh use
 * and compares whole files, byte for byte. That is what makes a match worth
 * something: a changed number, a missing line and a cut-off file all differ.
 * Only when nothing is equal does it look inside the files, and then only to
 * name what is different. What it cannot judge is `unknown`, never a match.
 *
 * It writes nothing, and calls nothing that may: the engine profile is read with
 * `store.engines.peek`, because `store.engines.get` can replace profiles on disk.
 * All of it runs in one go on the server's thread, as a refresh does, so a
 * refresh cannot come in between.
 *
 * @module lib/rules-check
 */

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const engines = require('./engines');
const store = require('./store');
const rulesChannel = require('./session-rules-channel');
const { effectiveEngineId } = require('./session-rules-refresh');
const { isUsableRule } = require('./launch-rule-drift');
const { displayRuleText, ruleSetDigest } = require('./rule-label');

/** Largest file that is read. The server reads on its only thread, and the files lie in folders others write to. */
const MAX_FILE_BYTES = 1024 * 1024;

/** Most rule numbers a match names, and most a difference names in one list. They keep the hook's text under 1,000 characters. */
const MATCH_IDS = 40;
const DETAIL_IDS = 8;

/** What the name of every script that prints rule files begins with, the retired and the Codex one included. */
const RULES_SCRIPT = 'sessionstart-rules';

/** What precedes the time in a rewritten block, and the sentence after it. */
const WRITTEN_AT = /^(?:_Rules in force: \d+|No operator-authored rule is in force for this project), as of (\S+)\. This block was rewritten /m;

/** How a block says which part of the set it is; without a part number it is the only one. */
const PART_OF = /^Operator-authored rules for this project \(part \d+ of (\d+)\)\./m;

/** Something that stops the comparison. `reason` is the word the answer carries. */
class Uncheckable extends Error {
  /**
   * @param {'profile'|'settings'|'hooks'|'file'|'layout'|'size'} reason - What could not be judged.
   */
  constructor(reason) {
    super(`the rule files cannot be checked: ${reason}`);
    this.reason = reason;
  }
}

/**
 * The profile of the engine that runs a project's session.
 *
 * It says how much one hook may print. The files were cut to that size, so a
 * wrong value would compare them with the wrong text. It counts only while the
 * installed profile equals the bundled one: otherwise the next launch or
 * refresh may cut to another size.
 * @param {object} project - The project row.
 * @returns {object} The profile.
 * @throws {Uncheckable} When the profile is missing, unreadable or not the bundled one.
 * @throws {Error} When the store cannot be read.
 */
function _profile(project) {
  const engineId = effectiveEngineId(project);
  let found = null;
  try {
    if (engineId) found = store.engines.peek(engineId);
  } catch {
    throw new Uncheckable('profile');
  }
  if (!found || !found.matchesBundled) throw new Uncheckable('profile');
  return found.profile;
}

/**
 * Read a file whole.
 * @param {string} file - Absolute path.
 * @param {'settings'|'file'} reason - What cannot be judged when this fails.
 * @returns {Buffer|null} Null only when there is no such file.
 * @throws {Uncheckable} When it is there and cannot be read, or it cannot be
 *   told whether it is there.
 */
function _read(file, reason) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Uncheckable(reason);
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Uncheckable(reason);
  }
}

/**
 * The session-start entries of one settings file.
 *
 * Every entry must have the shape the engine documents, those of others too:
 * what cannot be understood might print a rule file.
 * @param {string} file - Absolute path.
 * @returns {object[]} Empty when there is no such file, or no such entry in it.
 * @throws {Uncheckable} When the file cannot be read or has another shape.
 */
function _sessionStartEntries(file) {
  const need = (holds) => { if (!holds) throw new Uncheckable('settings'); };
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const raw = _read(file, 'settings');
  if (raw === null) return [];
  let settings;
  try {
    settings = JSON.parse(raw.toString('utf8'));
  } catch {
    need(false);
  }
  need(isObject(settings));
  if (settings.hooks === undefined) return [];
  need(isObject(settings.hooks));
  const entries = settings.hooks.SessionStart;
  if (entries === undefined) return [];
  need(Array.isArray(entries));
  for (const entry of entries) {
    need(isObject(entry) && Array.isArray(entry.hooks) && (entry.matcher === undefined || typeof entry.matcher === 'string'));
    for (const hook of entry.hooks) {
      need(isObject(hook) && typeof hook.type === 'string' && (hook.type !== 'command' || typeof hook.command === 'string'));
    }
  }
  return entries;
}

/**
 * How many files the registered hooks print.
 *
 * A refresh asks how many files it may write, and passes over what it does not
 * understand. Here that would be wrong: what is passed over may print a rule
 * file nobody compared. So a hook that names a rules script counts only when it
 * is exactly what the hook sync writes, for the files 1 to n, each once. A
 * missing number, which makes the script print file 1, another matcher, another
 * install or an added field is none of that. Hooks that name no such script
 * belong to others and are left alone.
 *
 * The engine runs the hooks of both settings files of the project. The sync
 * writes the local one only, so a rules hook in the shared one is never right.
 * @param {string} projectPath - Project root.
 * @param {object} profile - The profile of the engine.
 * @returns {number} Zero when no rules hook is registered.
 * @throws {Uncheckable} When it cannot be said which files the hooks print.
 */
function _slotCount(projectPath, profile) {
  const printsRules = (entry) => JSON.stringify(entry).includes(RULES_SCRIPT);
  // What the engine shows while a hook runs may change with a version and decides nothing.
  const bare = (entry) => ({ ...entry, hooks: entry.hooks.map(({ statusMessage, ...hook }) => hook) });
  const shared = engines.SHARED_HOOK_SETTINGS_PATHS.map((file) => path.join(projectPath, file));
  const local = path.join(path.dirname(shared[0]), engines.LOCAL_SETTINGS_BASENAME);
  const found = _sessionStartEntries(local).filter(printsRules);
  const written = engines._resolveHooksObject(
    engines._buildBaselineHooks({ silentPrime: true }, profile, found.length), engines._canonicalInstallRoot()
  );
  const expected = (written.SessionStart || []).filter(printsRules);
  if (shared.flatMap(_sessionStartEntries).some(printsRules) || !isDeepStrictEqual(found.map(bare), expected.map(bare))) {
    throw new Uncheckable('hooks');
  }
  return found.length;
}

/**
 * Read one rule file.
 * @param {string} file - Absolute path.
 * @returns {{raw: Buffer, text: string}|null} The bytes and the block in them; null when there is no file.
 * @throws {Uncheckable} When it is there and is not a rule file this server writes.
 */
function _readFile(file) {
  const raw = _read(file, 'file');
  if (raw === null) return null;
  let text;
  try {
    text = JSON.parse(raw.toString('utf8')).hookSpecificOutput.additionalContext;
  } catch {
    throw new Uncheckable('file');
  }
  // Only a payload that comes out the same when wrapped again was read whole.
  if (typeof text !== 'string' || !_payload(text).equals(raw)) throw new Uncheckable('file');
  return { raw, text };
}

/**
 * The bytes of the file that carries a block.
 * @param {string} text - The block.
 * @returns {Buffer}
 */
function _payload(text) {
  return Buffer.from(rulesChannel.renderShardPayload(text), 'utf8');
}

/**
 * The time a rewritten block states.
 * @param {string} text - The block.
 * @returns {string|null} Null for a block as the launch writes it, which states none.
 */
function _writtenAt(text) {
  const m = WRITTEN_AT.exec(text);
  return m ? m[1] : null;
}

/**
 * Whether files hold exactly the given blocks, and no file is left over.
 * @param {Array<{raw: Buffer}|null>} files - One per registered hook.
 * @param {string[]} texts - The blocks, in order.
 * @returns {boolean}
 */
function _hold(files, texts) {
  return texts.length <= files.length
    && files.every((file, i) => (i < texts.length ? file !== null && file.raw.equals(_payload(texts[i])) : file === null));
}

/**
 * Compare the files with the rules rendered as a launch writes them.
 * @param {Array<{raw: Buffer}|null>} files - One per registered hook.
 * @param {object[]} rules - Rules in force.
 * @param {number} maxChars - What the engine takes from one hook.
 * @returns {boolean} Whether they are equal.
 * @throws {Uncheckable} When they are equal and one block is longer than the
 *   engine takes. It then shows a preview instead, so the file proves nothing.
 *   What counts is the whole file as the hook prints it: as JSON, a quote, a
 *   backslash or a line break takes two characters.
 */
function _heldAsLaunched(files, rules, maxChars) {
  const texts = rulesChannel.buildShards(rules, maxChars).map((shard) => rulesChannel.renderShardText(shard, rules.length));
  // A launch with no rule writes no file and registers no hook.
  if (texts.length === 0) return files.length === 0;
  if (!_hold(files, texts)) return false;
  if (texts.some((text) => rulesChannel.renderShardPayload(text).length > maxChars)) throw new Uncheckable('size');
  return true;
}

/**
 * Compare the files with the rules rendered as a refresh writes them.
 * @param {Array<{raw: Buffer, text: string}|null>} files - One per registered hook.
 * @param {object[]} rules - Rules in force.
 * @param {number} maxChars - What the engine takes from one hook.
 * @returns {number[]|null} The rules the set says it does not carry, when the
 *   files are equal; null when they are not.
 */
function _heldAsRefreshed(files, rules, maxChars) {
  const writtenAt = files.length > 0 && files[0] ? _writtenAt(files[0].text) : null;
  const time = writtenAt === null ? NaN : Date.parse(writtenAt);
  if (Number.isNaN(time) || new Date(time).toISOString() !== writtenAt) return null;
  const packed = rulesChannel.packFixedSlots(rules, maxChars, files.length, { writtenAt });
  const texts = packed.length > 0 ? packed.map((slot) => slot.text) : [rulesChannel.renderNoRulesText({ writtenAt })];
  return _hold(files, texts) ? packed.flatMap((slot) => slot.omittedIds) : null;
}

/**
 * Take the lines of the rules in force out of a block.
 *
 * A line counts only when the next rule or the end of the list follows it.
 * Otherwise the longer, older text of a rule that was shortened would pass for
 * the rule in force.
 * @param {string} text - The block.
 * @param {object[]} rules - Rules in force.
 * @returns {{held: number[], rest: string}} The rules found, and the block without them.
 */
function _takeOut(text, rules) {
  const held = [];
  let rest = text;
  for (const rule of rules) {
    const line = `\n- ${displayRuleText(rule)}`;
    let at = rest.indexOf(line);
    while (at !== -1) {
      const after = rest.slice(at + line.length);
      if (after === '\n' || /^\n(?:- Rule #\d|\n\*\*Rules in force: )/.test(after)) {
        held.push(rule.id);
        rest = rest.slice(0, at) + after;
        at = rest.indexOf(line, at);
      } else {
        at = rest.indexOf(line, at + 1);
      }
    }
  }
  return { held, rest };
}

/**
 * Name what differs between files that are not equal and the rules in force.
 * @param {Array<{text: string}|null>} files - One per registered hook.
 * @param {object[]} rules - Rules in force.
 * @returns {{missing: number[], changed: number[], stale: number[], omitted: number[], files: number[], mixed: boolean}}
 *   `stale` are rules a file states that are no longer in force, `files` the
 *   numbers of the files that should be there, `mixed` whether the files were
 *   written at different times.
 * @throws {Uncheckable} When every rule is there and only the text around them
 *   differs, as after an update of TangleClaw: nothing can be said either way.
 */
function _differences(files, rules) {
  const present = files.filter(Boolean);
  const inForce = new Set(rules.map((rule) => rule.id));
  const held = new Set();
  const left = new Set();
  for (const { text } of present) {
    const taken = _takeOut(text, rules);
    taken.held.forEach((id) => held.add(id));
    for (const m of taken.rest.matchAll(/^- Rule #([1-9]\d{0,9})(?= — |$)/gm)) left.add(Number(m[1]));
  }
  const stated = Math.max(1, ...present.map(({ text }) => Number((PART_OF.exec(text) || [])[1] || 1)));
  const found = {
    missing: [...inForce].filter((id) => !held.has(id) && !left.has(id)),
    changed: [...left].filter((id) => inForce.has(id)),
    stale: [...left].filter((id) => !inForce.has(id)),
    omitted: [],
    files: files.map((file, i) => (file === null ? i + 1 : 0)).filter((n) => n > 0 && n <= stated),
    mixed: new Set(present.map(({ text }) => _writtenAt(text))).size > 1
  };
  const lists = [found.missing, found.changed, found.stale, found.files];
  if (!found.mixed && lists.every((list) => list.length === 0)) throw new Uncheckable('layout');
  return found;
}

/**
 * Compare a project's rule files with its rules in force. Reads only.
 *
 * Only files a registered hook prints count. A file without a hook reaches no
 * session, so it can neither carry a rule nor stand for one.
 *
 * @param {{id: number, path: string, engineId: (string|null)}} project - The project row.
 * @param {Date} [now] - The time to state (default: now).
 * @returns {{result: 'match', at: string, ruleIds: number[], digest: string}
 *   |{result: 'mismatch', at: string, missing: number[], changed: number[], stale: number[], omitted: number[], files: number[], mixed: boolean}
 *   |{result: 'unknown', reason: string}} `at` is the time of day in UTC.
 * @throws {Error} When the store cannot be read.
 */
function checkRuleFiles(project, now = new Date()) {
  const at = now.toISOString().slice(11, 19);
  const rules = store.sessionRules.listActiveForProject(project.id).filter(isUsableRule).sort((a, b) => a.id - b.id);
  try {
    const profile = _profile(project);
    const maxChars = rulesChannel.resolveChannelBudget(profile);
    const slots = _slotCount(project.path, profile);
    const files = Array.from({ length: slots }, (_, i) => _readFile(rulesChannel.shardPath(project.path, i + 1)));
    const omitted = _heldAsLaunched(files, rules, maxChars) ? [] : _heldAsRefreshed(files, rules, maxChars);
    if (omitted === null) return { result: 'mismatch', at, ..._differences(files, rules) };
    if (omitted.length > 0) {
      return { result: 'mismatch', at, missing: [], changed: [], stale: [], omitted, files: [], mixed: false };
    }
    return { result: 'match', at, ruleIds: rules.map((rule) => rule.id), digest: ruleSetDigest(rules.map((rule) => rule.content)).slice(0, 12) };
  } catch (err) {
    if (err instanceof Uncheckable) return { result: 'unknown', reason: err.reason };
    throw err;
  }
}

/**
 * Write a list as the answer carries it: how many there are, then the first of
 * them in rising order.
 * @param {number[]} ids - Rule or file numbers.
 * @returns {string} `-` for an empty list.
 */
function _list(ids) {
  if (ids.length === 0) return '-';
  return `${ids.length}:${[...ids].sort((a, b) => a - b).slice(0, DETAIL_IDS).join(',')}`;
}

/**
 * The one line the hook reads.
 *
 * The hook is a shell script and cannot take JSON apart safely, so the answer
 * is a fixed row of fields made of digits, lower-case letters and `,:-`, with an
 * end mark. The hook holds the whole line against one pattern per result and
 * writes its own sentences: nothing of this text reaches the session as it is.
 *
 * - `tc-rules-check 1 match <time> <count> <ids|-> <digest> end`
 * - `tc-rules-check 1 mismatch <time> <missing> <changed> <stale> <omitted> <files> <whole|mixed> end`
 * - `tc-rules-check 1 unknown <reason> end`
 *
 * @param {object} verdict - From {@link checkRuleFiles}.
 * @returns {string} The line, without a line break.
 */
function answerLine(verdict) {
  const fields = {
    match: () => [verdict.at, verdict.ruleIds.length, verdict.ruleIds.slice(0, MATCH_IDS).join(',') || '-', verdict.digest],
    mismatch: () => [
      verdict.at, _list(verdict.missing), _list(verdict.changed), _list(verdict.stale), _list(verdict.omitted),
      _list(verdict.files), verdict.mixed ? 'mixed' : 'whole'
    ],
    unknown: () => [verdict.reason]
  }[verdict.result]();
  return ['tc-rules-check 1', verdict.result, ...fields, 'end'].join(' ');
}

module.exports = { checkRuleFiles, answerLine };
