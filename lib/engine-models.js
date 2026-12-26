'use strict';

/**
 * Which models an engine may be launched with, which reasoning-effort levels
 * go with one, and whether a given selection can be confirmed right now
 * (#2188).
 *
 * An engine profile that supports model selection declares a `models` block:
 * the CLI flag, a list that ships with TangleClaw (`offered`), and the name of
 * a reader for the list the installed CLI keeps (`roster.source`).
 *
 * The CLI's own list decides (#4265). What it lists can be selected, a new
 * model included, without a TangleClaw release. Left out are the models it
 * hides, the ones our `migrations` call retired, and the ones the profile
 * denies with a reason (`models.deny`). A stored choice that the CLI has merely
 * hidden since goes on launching. Only a list that was read makes a model
 * launchable: the bundled list is what a page shows while there is none, each
 * entry marked as not confirmed. An engine whose CLI keeps no list
 * (`static-list`) offers its bundled one.
 *
 * Every question about a model is answered here, so saving a selection,
 * launching with one and listing the choices for a UI ask one predicate. Three
 * call sites restating "is this model usable" is how they would come to
 * disagree, and a disagreement here is a model offered in a dropdown that the
 * launch then refuses, or one the launch accepts that nothing offered.
 *
 * A second, independent axis sits alongside the model one: reasoning effort
 * (`effort*` functions, below the model functions in this file). An engine
 * declares an `effort` block the same shape as `models` — see that section's
 * own comment for why it is not account-gated the way a model is, and why one
 * engine (Codex) needs its levels read per-model from the same roster the
 * model axis already reads.
 *
 * Nothing in this module substitutes a model or an effort level. A selection
 * that cannot be confirmed is refused with a code and a sentence the operator
 * can act on.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createLogger } = require('./logger');
const { writeAtomic } = require('./staged-write');
const tangleclawHome = require('./tangleclaw-home');

const log = createLogger('engine-models');

/**
 * The shape of a model id TangleClaw will store or place in a launch command.
 * It starts with a letter or digit, so an id can never read as a CLI flag, and
 * holds only characters that mean nothing to a shell.
 * @type {RegExp}
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * How far ahead of this machine's clock a roster's fetch time may be and still
 * be believed. Clocks drift by seconds; a list stamped further into the future
 * than this was not fetched when it says, so its age is unknown.
 */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** A list file above this size is not read: the real ones are far below one megabyte. */
const MAX_LIST_BYTES = 8 * 1024 * 1024;

/** The longest label a page is given. */
const MAX_LABEL = 80;

/** The shape of a CLI flag a profile may name for passing the model. */
const MODEL_FLAG = /^--?[A-Za-z][A-Za-z0-9-]{0,39}$/;

/**
 * Whether a value is a model id TangleClaw accepts at all. Asked before any
 * other check, so nothing malformed reaches a roster comparison or a command.
 * @param {*} id - The candidate.
 * @returns {boolean}
 */
function isWellFormedModelId(id) {
  return typeof id === 'string' && MODEL_ID.test(id);
}

/**
 * The shape of a reasoning-effort level TangleClaw will store or place in a
 * launch command (#2188). Lowercase words only — every CLI that takes one
 * spells its levels this way (`low`, `medium`, `high`, `xhigh`, `max`,
 * `ultra`) — so, like `MODEL_ID`, this can never read as a CLI flag and holds
 * nothing a shell treats specially.
 * @type {RegExp}
 */
const EFFORT_ID = /^[a-z][a-z0-9_-]{0,20}$/;

/**
 * Whether a value is an effort level TangleClaw accepts at all.
 * @param {*} id - The candidate.
 * @returns {boolean}
 */
function isWellFormedEffortId(id) {
  return typeof id === 'string' && EFFORT_ID.test(id);
}

/**
 * A label from a CLI's output, as a page may show it: one short line of text.
 * @param {*} value
 * @param {string} id - What the model is called when it has no usable label.
 * @returns {string}
 */
function _label(value, id) {
  if (typeof value !== 'string') return id;
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, ' ').trim();
  return [...line].slice(0, MAX_LABEL).join('') || id;
}

/**
 * A CLI's version from its own list, when it has the shape of one.
 * @param {*} value
 * @returns {string|null}
 */
function _version(value) {
  return typeof value === 'string' && /^\d[0-9A-Za-z.+-]{0,39}$/.test(value) ? value : null;
}

/**
 * Where the Codex CLI keeps its model cache.
 * @param {object} [deps] - Seams: `env`, `homedir`.
 * @returns {string}
 */
function _codexModelsCachePath(deps = {}) {
  const env = deps.env || process.env;
  const home = env.CODEX_HOME || path.join((deps.homedir || os.homedir)(), '.codex');
  return path.join(home, 'models_cache.json');
}

/**
 * Where the Grok CLI keeps its model cache.
 * @param {object} [deps] - Seams: `env`, `homedir`.
 * @returns {string}
 */
function _grokModelsCachePath(deps = {}) {
  const env = deps.env || process.env;
  const home = env.GROK_HOME || path.join((deps.homedir || os.homedir)(), '.grok');
  return path.join(home, 'models_cache.json');
}

/**
 * What TangleClaw takes from Codex's cache. `codex debug models` prints the
 * same list. The reasoning levels differ by model, so they are kept with it.
 * @param {object} parsed
 * @returns {object[]|null} `null` when this is not a list.
 */
function _codexModels(parsed) {
  if (!Array.isArray(parsed.models)) return null;
  return parsed.models.filter((m) => m && isWellFormedModelId(m.slug)).map((m) => ({
    id: m.slug,
    label: _label(m.display_name, m.slug),
    hidden: m.visibility !== undefined && m.visibility !== 'list',
    successor: m.upgrade && isWellFormedModelId(m.upgrade.model) ? m.upgrade.model : null,
    effortLevels: _efforts(m.supported_reasoning_levels, 'effort'),
    defaultEffortLevel: isWellFormedEffortId(m.default_reasoning_level) ? m.default_reasoning_level : null
  }));
}

/**
 * What TangleClaw takes from Grok's cache. The file holds an API key beside
 * every model, so the fields are named here and nothing else is touched.
 * @param {object} parsed
 * @returns {object[]|null} `null` when this is not a list.
 */
function _grokModels(parsed) {
  if (!parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) return null;
  return Object.values(parsed.models).map((entry) => entry && entry.info).filter((info) => info && isWellFormedModelId(info.id)).map((info) => ({
    id: info.id,
    label: _label(info.name, info.id),
    hidden: info.hidden === true,
    successor: null,
    effortLevels: _efforts(info.reasoning_efforts, 'value'),
    defaultEffortLevel: isWellFormedEffortId(info.reasoning_effort) ? info.reasoning_effort : null
  }));
}

/**
 * The well-formed reasoning-effort levels of one model.
 * @param {*} levels
 * @param {string} field - Where an entry keeps the level.
 * @returns {string[]}
 */
function _efforts(levels, field) {
  return Array.isArray(levels) ? levels.map((level) => level && level[field]).filter(isWellFormedEffortId) : [];
}

/**
 * The lists that a CLI keeps in a file and rewrites when it starts. A profile
 * selects one by name; it never supplies a path, so an operator-edited profile
 * cannot make TangleClaw read another file.
 */
const LIST_FILES = {
  'codex-models-cache': { cli: 'Codex', path: _codexModelsCachePath, models: _codexModels, version: 'client_version' },
  'grok-models-cache': { cli: 'Grok', path: _grokModelsCachePath, models: _grokModels, version: 'grok_version' }
};

/**
 * Take the named fields out of a list file's text. Nothing keeps the text or
 * the parsed object: both hold account fields, and Grok's holds keys.
 * @param {object} file - An entry of {@link LIST_FILES}.
 * @param {string} text
 * @returns {{models: object[], fetchedAt: number, cliVersion: (string|null)}|{fault: string}}
 */
function _decode(file, text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not even the error is passed on: it can quote the file.
    return { fault: `the ${file.cli} CLI's model list could not be read: it is not valid JSON` };
  }
  const models = parsed && typeof parsed === 'object' ? file.models(parsed) : null;
  if (!models) return { fault: `the ${file.cli} CLI's model list is not in a form TangleClaw recognises` };
  return { models, fetchedAt: Date.parse(parsed.fetched_at), cliVersion: _version(parsed[file.version]) };
}

/**
 * Why a list file could not be opened, for a page.
 * @param {object} file - An entry of {@link LIST_FILES}.
 * @param {Error} err
 * @returns {{fault: string}}
 */
function _unopened(file, err) {
  return { fault: err && err.code === 'ENOENT'
    ? `the ${file.cli} CLI has no model list on this machine yet (start ${file.cli} once to create it)`
    : `the ${file.cli} CLI's model list could not be read${err && err.code ? ` (${err.code})` : ''}` };
}

/**
 * The list files as they were last decoded, by path. An unchanged file is not
 * read again; whether its list is still recent enough is asked at every use.
 * @type {Map<string, {stamp: string, list: object}>}
 */
const _decodedFiles = new Map();

/** Reads of a list file that are under way, by path, so that many askers cause one. */
const _readingFiles = new Map();

/**
 * What identifies one state of a file.
 * @param {fs.Stats} stat
 * @returns {string}
 */
function _stamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(' ');
}

/**
 * Whether a file is one TangleClaw reads at all.
 * @param {object} file - An entry of {@link LIST_FILES}.
 * @param {fs.Stats} stat
 * @returns {{fault: string}|null}
 */
function _unfit(file, stat) {
  if (!stat.isFile()) return { fault: `the ${file.cli} CLI's model list could not be read: it is not a file` };
  if (stat.size > MAX_LIST_BYTES) return { fault: `the ${file.cli} CLI's model list could not be read: it is too large` };
  return null;
}

/**
 * Decode a CLI's list file, or answer from the last time when it has not changed.
 * @param {string} source - A key of {@link LIST_FILES}.
 * @param {object} deps - Seams: `readFile`, `env`, `homedir`. A read through a seam is never kept.
 * @returns {{models: object[], fetchedAt: number, cliVersion: (string|null)}|{fault: string}}
 */
function _readListFile(source, deps) {
  const file = LIST_FILES[source];
  const where = file.path(deps);
  try {
    if (deps.readFile) return _decode(file, deps.readFile(where, 'utf8'));
    const stat = fs.statSync(where);
    const kept = _decodedFiles.get(where);
    if (kept && kept.stamp === _stamp(stat)) return kept.list;
    const list = _unfit(file, stat) || _decode(file, fs.readFileSync(where, 'utf8'));
    _decodedFiles.set(where, { stamp: _stamp(stat), list });
    return list;
  } catch (err) {
    return _unopened(file, err);
  }
}

/**
 * {@link _readListFile} for a caller that can wait: it holds nobody up while it
 * reads, and callers that ask at the same time share one read.
 * @param {string} source - A key of {@link LIST_FILES}.
 * @param {object} deps - As for {@link _readListFile}.
 * @returns {Promise<object>} As {@link _readListFile}.
 */
function _readListFileAsync(source, deps) {
  if (deps.readFile) return Promise.resolve(_readListFile(source, deps));
  const file = LIST_FILES[source];
  const where = file.path(deps);
  const read = async () => {
    try {
      const stat = await fs.promises.stat(where);
      const kept = _decodedFiles.get(where);
      if (kept && kept.stamp === _stamp(stat)) return kept.list;
      const list = _unfit(file, stat) || _decode(file, await fs.promises.readFile(where, 'utf8'));
      _decodedFiles.set(where, { stamp: _stamp(stat), list });
      return list;
    } catch (err) {
      return _unopened(file, err);
    } finally {
      _readingFiles.delete(where);
    }
  };
  if (!_readingFiles.has(where)) _readingFiles.set(where, read());
  return _readingFiles.get(where);
}

/**
 * Whether a list may still be used, and the answer in the shape every reader gives.
 *
 * A CLI rewrites its list when it starts, with the time it fetched it. A list
 * older than the profile's `maxAgeHours` describes what the CLI could run then,
 * and "then" is not a roster. So does one stamped in the future, whose age
 * cannot be known. The bound is provisional: long enough for a machine used
 * weekly, and a judgment until someone measures how often a CLI really
 * refreshes its list.
 *
 * A fresh list says the CLI lists the model for this account. It is not
 * evidence that a turn will be accepted; only a completed turn is.
 *
 * @param {object} rosterConfig - The profile's `models.roster` block.
 * @param {object} list - From {@link _readListFile}.
 * @param {number} now
 * @returns {{models: object[], readAt: string, source: string, cliVersion: (string|null)}|{unavailable: true, reason: string, old: (object|undefined)}}
 *   `old` is the list itself when only its age speaks against it, for {@link _listFor}.
 */
function _judgeAge(rosterConfig, list, now) {
  const unavailable = (reason, old) => ({ unavailable: true, reason, ...(old && { old }) });
  if (list.fault) return unavailable(list.fault);
  const { cli } = LIST_FILES[rosterConfig.source];
  if (!Number.isFinite(list.fetchedAt)) return unavailable(`the ${cli} CLI's model list does not say when it was fetched`);
  const read = { models: list.models, readAt: new Date(list.fetchedAt).toISOString(), source: rosterConfig.source, cliVersion: list.cliVersion };
  if (list.fetchedAt - now > FUTURE_SKEW_MS) {
    return unavailable(`the ${cli} CLI's model list is dated in the future, so its age cannot be known (check this machine's clock, then start ${cli} once)`, read);
  }
  const ageHours = (now - list.fetchedAt) / 3600000;
  if (Number.isFinite(rosterConfig.maxAgeHours) && ageHours > rosterConfig.maxAgeHours) {
    return unavailable(`the ${cli} CLI's model list was last fetched ${Math.floor(ageHours / 24)} day(s) ago (start ${cli} once to refresh it)`, read);
  }
  return read;
}

/**
 * Read the list the Codex or the Grok CLI keeps for this account.
 * @param {object} rosterConfig - The profile's `models.roster` block.
 * @param {object} [deps] - Seams: `readFile`, `now`, `env`, `homedir`.
 * @returns {object} As {@link _judgeAge}.
 */
function _readListRoster(rosterConfig, deps = {}) {
  return _judgeAge(rosterConfig, _readListFile(rosterConfig.source, deps), (deps.now || Date.now)());
}

/**
 * Read a fixed, no-I/O roster straight off the profile's own `models.roster`
 * block (#3214) — for an engine whose model names are not pulled from any
 * installed-CLI account state at all, so there is nothing to poll and
 * nothing that can go stale. Claude Code is the case this exists for: its
 * `--model` flag (`claude --help`, verified 2026-11-23) takes the SAME fixed
 * set of aliases/full ids for every account on a given CLI version — unlike
 * Codex, there is no per-account roster file or command that lists which of
 * them THIS account may actually use, so "available" here means "this CLI
 * version offers it," never "this account's subscription can use it" (that
 * gate, if a turn ever hits it, is the launch's own account-level refusal,
 * not something this module can see in advance).
 *
 * `readAt` is always `now` — a static list is never stale, so there is no
 * instant to report it was fetched AT, the way a real file-backed roster's
 * `fetched_at` is.
 *
 * @param {object} rosterConfig - The profile's `models.roster` block; its
 *   own `models` field (`Array<{id: string, label: string}>`) is this
 *   reader's entire input — not validated by `validateModelsBlock` beyond
 *   `roster.source` naming this reader, same as every other reader's own
 *   config fields.
 * @param {object} [deps] - Seam: `now`.
 * @returns {{models: Array<{id: string, label: string}>, readAt: string, source: string}}
 */
function _readStaticRoster(rosterConfig, deps = {}) {
  const now = (deps.now || Date.now)();
  const models = (rosterConfig && Array.isArray(rosterConfig.models) ? rosterConfig.models : [])
    .filter((m) => m && isWellFormedModelId(m.id))
    .map((m) => ({ id: m.id, label: typeof m.label === 'string' && m.label ? m.label : m.id }));
  return { models, readAt: new Date(now).toISOString(), source: 'static-list' };
}

/**
 * The roster readers a profile may name, for a caller that cannot wait. Each
 * one is a bounded local read: `static-list` reads no file, and the two lists
 * in files are parsed again only when the file changed (#2220 measured well
 * under 1 ms for a 356 KB one). A roster that needs a process or the network
 * is in {@link ASYNC_ROSTER_READERS}, and only its last answer is given here.
 */
const ROSTER_READERS = {
  'codex-models-cache': _readListRoster,
  'grok-models-cache': _readListRoster,
  'static-list': _readStaticRoster
};

/**
 * A page that shows agy's list has it read again when the last read is this
 * old, and a failed read is not repeated before (#3440). Unlike the readers in
 * {@link ROSTER_READERS} this one starts a process, about two seconds long.
 */
const AGY_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

/** A poll that finds agy's list this old has it read again, and does not wait. */
const AGY_LIST_OLD_MS = 24 * 3600 * 1000;

/** Someone who presses Refresh again within this time gets the answer of the first press. */
const REFRESH_MIN_INTERVAL_MS = 10 * 1000;

/** How old a CLI's list may be when the profile sets no `maxAgeHours`. */
const MAX_AGE_HOURS = 168;

/** The file in TangleClaw's own folder that keeps agy's last list, so that a launch right after a restart can be checked. */
const SAVED_AGY_LIST = 'agy-model-list.json';

/** How long `agy models` may run. */
const AGY_READ_LIMIT_MS = 10 * 1000;

/** A saved list above this size is not ours. */
const MAX_SAVED_BYTES = 1024 * 1024;

/**
 * What is known of the list that a command prints, by the command: the last
 * good one, why the last run gave none, when that run began, and the run that
 * is under way.
 * @type {Map<string, {good: (object|null), failure: (string|null), at: number, reading: (Promise<object>|null)}>}
 */
const _agyLists = new Map();

/**
 * Run a child process and resolve its stdout, or reject with the error.
 * @param {string} command
 * @param {string[]} args
 * @param {number} limitMs - A child that runs longer is killed outright: one that
 *   ignores a request to stop would never let the read end.
 * @returns {Promise<string>}
 */
function _execFileAsync(command, args, limitMs) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', timeout: limitMs, killSignal: 'SIGKILL', maxBuffer: MAX_SAVED_BYTES }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/**
 * Parse `agy models`'s roster output into this module's normalized shape.
 *
 * VERIFIED (#3440, 2026-12-01, this machine's own installed `agy` CLI):
 * `agy models` prints `Fetching available models...` on its own first
 * line, then one `<id>\t<label>` line per model (tab-separated), e.g.
 * `gemini-4-neon-high\tGemini 4 Neon (High)`. No `--json` flag exists
 * (`agy models --help` lists only `-h`/`--help`). The primary path below
 * parses that tab-separated shape; a JSON array/`{models:[...]}` fallback
 * is kept in case a future `agy` version grows a structured output mode,
 * but is attempted SECOND since it is not the format this machine's real
 * binary emits today. Either path that yields zero well-formed ids is
 * treated as nothing read, never a guessed partial list.
 * @param {string} stdout
 * @returns {Array<{id: string, label: string}>}
 */
function _parseAgyModelsOutput(stdout) {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const tabSeparated = [];
  for (const line of lines) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;
    const id = line.slice(0, tabIdx).trim();
    const label = line.slice(tabIdx + 1).trim();
    if (isWellFormedModelId(id)) tabSeparated.push({ id, label: _label(label, id) });
  }
  if (tabSeparated.length > 0) return tabSeparated;

  try {
    const parsed = JSON.parse(stdout);
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.models) ? parsed.models : null);
    if (list) {
      return list
        .map((m) => (typeof m === 'string' ? { id: m, label: m } : m))
        .filter((m) => m && isWellFormedModelId(m.id))
        .map((m) => ({ id: m.id, label: _label(m.label, m.id) }));
    }
  } catch { /* not JSON either — nothing recognisable in this output */ }
  return [];
}

/**
 * The command that prints agy's list, and where its last list is kept.
 * @param {object} rosterConfig - The profile's `models.roster` block. `command`
 *   and `args` default to `agy models` (see {@link _parseAgyModelsOutput}).
 * @param {object} deps - Seams: `savedList`, a path; `runAgyModels`, with which
 *   nothing is saved unless a path is given too.
 * @returns {{command: string, args: string[], key: string, saved: (string|null)}}
 */
function _agyCommand(rosterConfig, deps) {
  const command = (rosterConfig && rosterConfig.command) || 'agy';
  const args = (rosterConfig && Array.isArray(rosterConfig.args)) ? rosterConfig.args : ['models'];
  const saved = deps.savedList || (deps.runAgyModels ? null : path.join(tangleclawHome.baseDir(), SAVED_AGY_LIST));
  return { command, args, key: `${command} ${args.join(' ')}`, saved };
}

/**
 * What is known of a command's list. The first time, that is the saved one.
 * @param {{key: string, saved: (string|null)}} command - From {@link _agyCommand}.
 * @returns {{good: (object|null), failure: (string|null), at: number, reading: (Promise<object>|null)}}
 */
function _agyList(command) {
  if (!_agyLists.has(command.key)) {
    _agyLists.set(command.key, { good: command.saved ? _loadAgyList(command) : null, failure: null, at: -Infinity, reading: null });
  }
  return _agyLists.get(command.key);
}

/**
 * The saved list, checked like the output of a CLI. A damaged one counts as absent.
 * @param {{key: string, saved: string}} command
 * @returns {{models: object[], readAt: number, binary: (string|null)}|null}
 */
function _loadAgyList({ key, saved }) {
  try {
    const stat = fs.statSync(saved);
    if (!stat.isFile() || stat.size > MAX_SAVED_BYTES) return null;
    const kept = JSON.parse(fs.readFileSync(saved, 'utf8'));
    const readAt = Date.parse(kept.readAt);
    if (kept.command !== key || !Array.isArray(kept.models) || !Number.isFinite(readAt)) return null;
    const models = kept.models.filter((m) => m && isWellFormedModelId(m.id)).map((m) => ({ id: m.id, label: _label(m.label, m.id) }));
    return models.length > 0 ? { models, readAt, binary: typeof kept.binary === 'string' ? kept.binary : null } : null;
  } catch {
    return null; // absent, unreadable or not JSON: the list is read from the CLI again
  }
}

/**
 * Save a command's list, for its owner alone and never half written.
 * @param {{key: string, saved: string}} command
 * @param {{models: object[], readAt: number, binary: (string|null)}} good
 * @returns {void}
 */
function _saveAgyList({ key, saved }, good) {
  try {
    writeAtomic(saved, `${JSON.stringify({ command: key, readAt: new Date(good.readAt).toISOString(), binary: good.binary, models: good.models }, null, 2)}\n`,
      `${SAVED_AGY_LIST}.`, { mode: 0o600 });
  } catch (err) {
    log.warn('Could not save the Antigravity model list; after a restart it is read from the CLI again', { code: err.code || null });
  }
}

/**
 * Which build of a command is installed, so that an update of the CLI has its list read again.
 * @param {string} command - A name to look for on PATH, or a path.
 * @param {object} deps - Seam: `env`.
 * @returns {Promise<string|null>} `null` when it is not found.
 */
async function _installedBuild(command, deps) {
  const folders = command.includes('/') ? [''] : ((deps.env || process.env).PATH || '').split(path.delimiter).filter(Boolean);
  for (const folder of folders) {
    const file = path.join(folder, command);
    try {
      const stat = await fs.promises.stat(file);
      if (stat.isFile()) return `${file} ${stat.size} ${stat.mtimeMs}`;
    } catch { /* not in this folder */ }
  }
  return null;
}

/**
 * The last list agy gave, while it is recent enough.
 * @param {object} rosterConfig
 * @param {object} known - From {@link _agyList}.
 * @param {number} now
 * @returns {object} As {@link _judgeAge}. `failed` says why a later read gave
 *   nothing: the last good list goes on counting until it is too old.
 */
function _lastAgyList(rosterConfig, known, now) {
  const { good, failure } = known;
  if (!good) return { unavailable: true, reason: failure || 'the installed Antigravity CLI\'s model list has not been read yet' };
  const hours = Number.isFinite(rosterConfig.maxAgeHours) ? rosterConfig.maxAgeHours : MAX_AGE_HOURS;
  const read = { models: good.models, readAt: new Date(good.readAt).toISOString(), source: 'agy-models-cli', ...(failure && { failed: failure }) };
  const early = good.readAt - now > FUTURE_SKEW_MS;
  if (!early && now - good.readAt <= hours * 3600000) return read;
  const old = early ? 'is dated in the future, so its age cannot be known (check this machine\'s clock, then press Refresh in the model picker)'
    : `was last read ${Math.floor((now - good.readAt) / (24 * 3600000))} day(s) ago (press Refresh in the model picker)`;
  return { unavailable: true, reason: failure ? `${failure} (press Refresh in the model picker to try again)` : `the installed Antigravity CLI's model list ${old}`, old: read };
}

/**
 * Run the command and keep what it says. Askers at the same time share one run.
 * @param {object} rosterConfig
 * @param {object} deps - Seams: `runAgyModels(args): Promise<string>`, `now`, `env`, `savedList`, `readLimitMs`.
 * @returns {Promise<object>} The last good list, or why there is none. A failed
 *   run leaves the last good list standing, with `failed` saying why. It always
 *   ends: a run that hangs would leave nobody a way to renew the list.
 */
function _runAgy(rosterConfig, deps) {
  const command = _agyCommand(rosterConfig, deps);
  const known = _agyList(command);
  const now = (deps.now || Date.now)();
  const run = async () => {
    let reason = null;
    try {
      const binary = deps.runAgyModels ? null : await _installedBuild(command.command, deps);
      const models = _parseAgyModelsOutput(await (deps.runAgyModels ? deps.runAgyModels(command.args)
        : _execFileAsync(command.command, command.args, deps.readLimitMs || AGY_READ_LIMIT_MS)));
      if (models.length > 0) known.good = { models, readAt: now, binary };
      else reason = 'the installed Antigravity CLI\'s model list did not contain anything TangleClaw recognises';
    } catch (err) {
      // The code, or a seam's own words. A process's message would quote what it printed.
      const why = err.code === 'ENOENT' ? 'the CLI is not installed' : (err.killed ? 'it did not answer in time' : `it failed (${err.cmd ? err.code : err.message})`);
      reason = `the installed Antigravity CLI's model list could not be read: ${why}`;
    } finally {
      known.at = now;
      known.failure = reason;
      known.reading = null;
    }
    if (!reason && command.saved) _saveAgyList(command, known.good);
    return _lastAgyList(rosterConfig, known, now);
  };
  if (!known.reading) known.reading = run();
  return known.reading;
}

/**
 * The async roster reader for Antigravity's `agy models` (#3440), see
 * {@link ASYNC_ROSTER_READERS} for why it is not one of the synchronous ones.
 * @param {object} rosterConfig - The profile's `models.roster` block.
 * @param {object} [deps] - Seams as for {@link _runAgy}; `forceRefresh` runs the
 *   command however recent the last list is.
 * @returns {Promise<object>} As {@link _runAgy}.
 */
async function readAgyModelsCli(rosterConfig, deps = {}) {
  const known = _agyList(_agyCommand(rosterConfig, deps));
  const now = (deps.now || Date.now)();
  if (deps.forceRefresh || now - Math.max(known.at, known.good ? known.good.readAt : -Infinity) >= AGY_MODELS_CACHE_TTL_MS) return _runAgy(rosterConfig, deps);
  return _lastAgyList(rosterConfig, known, now);
}

/**
 * agy's last list for a poll, which never waits for the CLI: a list that is
 * missing, a day old or from another build of the CLI is read in the background.
 * @param {object} rosterConfig
 * @param {object} deps - As for {@link _runAgy}.
 * @returns {Promise<object>} As {@link _judgeAge}.
 */
async function _pollAgy(rosterConfig, deps) {
  const command = _agyCommand(rosterConfig, deps);
  const known = _agyList(command);
  const now = (deps.now || Date.now)();
  if (!known.reading && now - known.at >= AGY_MODELS_CACHE_TTL_MS) {
    const { good } = known;
    if (!good || now - good.readAt >= AGY_LIST_OLD_MS || (good.binary && good.binary !== await _installedBuild(command.command, deps))) _runAgy(rosterConfig, deps);
  }
  return _lastAgyList(rosterConfig, known, now);
}

/**
 * agy's last list, for a caller that cannot wait.
 * @param {object} rosterConfig
 * @param {object} deps - Seams: `now`, `savedList`, `runAgyModels`.
 * @returns {object} As {@link _judgeAge}.
 */
function _knownAgy(rosterConfig, deps) {
  return _lastAgyList(rosterConfig, _agyList(_agyCommand(rosterConfig, deps)), (deps.now || Date.now)());
}

/**
 * The rosters that take a process or the network to read (#3440): `read` waits
 * for it, `known` is the last answer for a caller that cannot wait, and `poll`
 * is that answer too, but has an old one read again in the background.
 */
const ASYNC_ROSTER_READERS = {
  'agy-models-cli': { read: readAgyModelsCli, known: _knownAgy, poll: _pollAgy }
};

/**
 * Test-only: forget what agy's list was.
 */
function _clearAgyModelsCache() {
  _agyLists.clear();
}

/**
 * Where each reader's roster lives, so the display cache (below) can key on
 * the file a reader actually reads rather than on the profile that asked —
 * two profiles naming the same reader and file must share one cached read,
 * and the key must still change when `deps` points a test at a different one.
 */
const ROSTER_CACHE_PATHS = {
  'codex-models-cache': _codexModelsCachePath,
  'grok-models-cache': _grokModelsCachePath
};

/**
 * How long a DISPLAY read of a roster may be reused before it is read again.
 * Applies only when a caller opts in (`deps.display === true`); a save and a
 * launch never do, and read `roster()` fresh every time, because a model the
 * CLI just dropped must stop being selectable at once, not up to 5s late. A
 * display read — a settings page rendering, a polled project list's
 * `modelCheck` — can tolerate this much staleness in exchange for not
 * re-parsing the same file once per request arriving inside the window.
 */
const DISPLAY_CACHE_TTL_MS = 5000;

/**
 * Display-only roster reads still inside their TTL, keyed by reader source
 * plus the cache file that source read (`_displayCacheKey`). Never consulted
 * or written by a non-display read.
 * @type {Map<string, {at: number, value: object}>}
 */
const _displayCache = new Map();

/**
 * The display cache's key for a roster read: which reader, which file it
 * would read with these `deps`, and the rest of `rosterConfig` — not the
 * engine id, so profiles that share a reader, file and config share one
 * cached read.
 *
 * The whole config, not just the file, because a reader's result can depend
 * on fields beyond which file it opens: `_judgeAge` answers
 * differently for the same file depending on `maxAgeHours` (a cache the
 * reader would call fresh for one profile could read as stale, or vice
 * versa, for another profile pointed at the same file with a different
 * bound). Two profiles that differ only in `offered` or `flag` — fields this
 * module never hands the reader — still correctly share one read.
 *
 * @param {object} rosterConfig - The profile's `models.roster` block.
 * @param {object} deps - Seams passed to the reader.
 * @returns {string}
 */
function _displayCacheKey(rosterConfig, deps) {
  const pathFor = ROSTER_CACHE_PATHS[rosterConfig.source];
  return `${rosterConfig.source}\n${pathFor ? pathFor(deps) : ''}\n${JSON.stringify(rosterConfig)}`;
}

/**
 * Problems with an optional `deny` list: what is never offered, each with the
 * reason a page gives for it.
 * @param {*} deny - An object of ids and reasons.
 * @param {string} where - What the list is called in a sentence.
 * @param {(id: *) => boolean} wellFormed
 * @returns {string[]}
 */
function _denyProblems(deny, where, wellFormed) {
  if (deny === undefined) return [];
  if (!deny || typeof deny !== 'object' || Array.isArray(deny)) return [`${where} must be an object of ids and reasons`];
  return Object.entries(deny).filter(([id, reason]) => !wellFormed(id) || typeof reason !== 'string' || !reason.trim())
    .map(([id]) => `${where} must give a reason for a valid id, and "${id}" is not one`);
}

/**
 * Why a profile denies an id, if it does.
 * @param {object} block - A `models` or an `effort` block.
 * @param {string} id
 * @returns {string|null}
 */
function _deniedReason(block, id) {
  return block.deny && Object.prototype.hasOwnProperty.call(block.deny, id) ? block.deny[id] : null;
}

/**
 * Problems with a profile's optional `models` block. An absent block is not a
 * problem: that engine offers no model selection.
 * @param {*} models - The profile's `models` value.
 * @returns {string[]} One sentence per problem; empty when the block is usable or absent.
 */
function validateModelsBlock(models) {
  if (models === undefined || models === null) return [];
  if (typeof models !== 'object' || Array.isArray(models)) return ['models must be an object'];
  const errors = [];
  if (typeof models.flag !== 'string' || !MODEL_FLAG.test(models.flag)) {
    errors.push('models.flag must be a CLI flag such as "--model"');
  }
  if (!Array.isArray(models.offered) || models.offered.length === 0) {
    errors.push('models.offered must list at least one model id');
  } else {
    for (const id of models.offered) {
      if (!isWellFormedModelId(id)) errors.push(`models.offered holds "${String(id)}", which is not a valid model id`);
    }
    if (new Set(models.offered).size !== models.offered.length) errors.push('models.offered lists a model id twice');
  }
  const source = models.roster && models.roster.source;
  const knownSource = typeof source === 'string'
    && (Object.prototype.hasOwnProperty.call(ROSTER_READERS, source) || Object.prototype.hasOwnProperty.call(ASYNC_ROSTER_READERS, source));
  if (!knownSource) {
    errors.push(`models.roster.source must name a roster reader (one of: ${[...Object.keys(ROSTER_READERS), ...Object.keys(ASYNC_ROSTER_READERS)].join(', ')})`);
  }
  errors.push(..._denyProblems(models.deny, 'models.deny', isWellFormedModelId));
  if (models.roster && models.roster.maxAgeHours !== undefined
    && !(Number.isFinite(models.roster.maxAgeHours) && models.roster.maxAgeHours > 0)) {
    errors.push('models.roster.maxAgeHours must be a positive number when present');
  }
  return errors;
}

/**
 * The profile's `models` block when it is one this module can act on.
 * @param {object|null} engineProfile - Engine profile.
 * @returns {object|null}
 */
function _usableBlock(engineProfile) {
  const block = engineProfile && engineProfile.models;
  return block && validateModelsBlock(block).length === 0 ? block : null;
}

/**
 * The problems with a `models` block that is present and cannot be used, or
 * null when the profile has no block or a usable one.
 *
 * A profile that declares a block meant to offer models. Reading a broken one
 * as "this engine offers none" would turn a typo into a silent loss of the
 * feature, and on a launch path into a model dropped without a word. So the
 * two states are kept apart: absent is a statement, broken is a fault, and a
 * fault is logged and refused.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @returns {string[]|null}
 */
function _blockFault(engineProfile) {
  const block = engineProfile && engineProfile.models;
  if (block === undefined || block === null) return null;
  const errors = validateModelsBlock(block);
  if (errors.length === 0) return null;
  // Said once per distinct fault, not once per question: a settings page that
  // asks on every render would otherwise bury the one line that matters.
  const key = `${(engineProfile && engineProfile.id) || ''}\n${errors.join('\n')}`;
  if (!_reportedFaults.has(key)) {
    _reportedFaults.add(key);
    log.warn('Engine profile declares a models block that cannot be used — model selection is refused for this engine until it is fixed', {
      engine: (engineProfile && engineProfile.id) || null,
      errors
    });
  }
  return errors;
}

/** Faults already logged, so each is reported once per process. */
const _reportedFaults = new Set();

/**
 * Where an engine stands on model selection: `none` (its profile declares no
 * `models` block), `invalid` (it declares one that cannot be used, with the
 * reasons), or `ok`.
 *
 * Three answers on purpose. A caller deciding whether to show a selector, or
 * whether a stored model still means anything, must be able to tell "this
 * engine never offered models" from "this engine's settings are broken". A
 * boolean folds the second into the first, and then a typo in a profile hides
 * the selector and drops a stored model with nothing said to the operator.
 * Every caller branches on this; none asks a yes/no question of its own.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @returns {{state: 'none'}|{state: 'invalid', errors: string[]}|{state: 'ok'}}
 */
function selectionState(engineProfile) {
  if (_usableBlock(engineProfile)) return { state: 'ok' };
  const errors = _blockFault(engineProfile);
  return errors ? { state: 'invalid', errors } : { state: 'none' };
}

/**
 * What the installed CLI reports it can run.
 *
 * Fresh by default: a save and a launch call this with no `deps.display`, and
 * get a reader invocation every time, never a cached one, so a model the CLI
 * just dropped cannot still look selectable. `deps.display === true` opts a
 * DISPLAY caller (a settings render, a polled list) into reusing a read that
 * is still within `DISPLAY_CACHE_TTL_MS` instead of invoking the reader
 * again — safe only because every reader `ROSTER_READERS` may hold is a
 * bounded local-file read (see its own doc comment), never a subprocess or
 * network call whose staleness would mean something costlier than a few
 * seconds' lag.
 *
 * An engine whose roster takes a process to read answers with the last list it
 * gave, while that is recent enough.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader; `display: true` opts into the cache above.
 * @returns {{models: Array<{id: string, label: string}>, readAt: string, source: string}|{unavailable: true, reason: string}}
 */
function roster(engineProfile, deps = {}) {
  const block = _usableBlock(engineProfile);
  if (!block) return _noRoster(engineProfile);
  const reader = ROSTER_READERS[block.roster.source];
  if (!reader) return ASYNC_ROSTER_READERS[block.roster.source].known(block.roster, deps);
  if (deps.display !== true) return reader(block.roster, deps);

  const key = _displayCacheKey(block.roster, deps);
  const now = (deps.now || Date.now)();
  const cached = _displayCache.get(key);
  if (cached && now - cached.at < DISPLAY_CACHE_TTL_MS) return cached.value;

  const value = reader(block.roster, deps);
  _displayCache.set(key, { at: now, value });
  return value;
}

/**
 * The roster of an engine that has none to read.
 * @param {object|null} engineProfile - Engine profile.
 * @returns {{unavailable: true, reason: string}}
 */
function _noRoster(engineProfile) {
  return { unavailable: true, reason: _blockFault(engineProfile)
    ? 'this engine\'s model settings are invalid'
    : 'this engine offers no model selection' };
}

/**
 * {@link roster} for the lists in files, for a caller that can wait.
 * @param {object} block - A usable `models` block.
 * @param {object} deps - As for {@link roster}.
 * @returns {Promise<object>}
 */
async function _listRosterAsync(block, deps) {
  const key = _displayCacheKey(block.roster, deps);
  const now = (deps.now || Date.now)();
  const cached = deps.display === true ? _displayCache.get(key) : null;
  if (cached && now - cached.at < DISPLAY_CACHE_TTL_MS) return cached.value;
  const value = _judgeAge(block.roster, await _readListFileAsync(block.roster.source, deps), now);
  _displayCache.set(key, { at: now, value }); // also after a fresh read, so that no page goes on with the older one
  return value;
}

/**
 * Whether confirming `modelId` for this engine REQUIRES {@link asyncRoster}
 * — true only when the model is in the bundled list, the profile's roster
 * source is async-only (#3440, PRR-A/PRR-B R-Gate BLOCKING 1) and there is no
 * list at all yet. A list that is too old is one (#4265): it answers for what is
 * stored and confirms no new choice, so nothing passes it by. A synchronous
 * caller that cannot await (a preflight gate, a launch-time
 * check already committed to a sync call chain) uses this to tell "this
 * model can never be confirmed, full stop" (false — refuse normally, the
 * existing `MODEL_NOT_OFFERED`/`MODEL_MALFORMED`/etc. codes already cover
 * it) apart from "this model is genuinely offered, but confirming it needs
 * a subprocess this call cannot make" (true — defer to the engine's own
 * post-launch reconciliation the way every other adapter without a
 * synchronous control already does, rather than refuse a launch the
 * engine can actually run).
 * @param {object|null} engineProfile - Engine profile.
 * @param {*} modelId - The model being selected.
 * @param {object} [deps] - Seams passed to the roster reader.
 * @returns {boolean}
 */
function needsAsyncConfirmation(engineProfile, modelId, deps = {}) {
  if (!isWellFormedModelId(modelId)) return false;
  const block = _usableBlock(engineProfile);
  if (!block || !block.offered.includes(modelId)) return false;
  if (!Object.prototype.hasOwnProperty.call(ASYNC_ROSTER_READERS, block.roster.source)
    || Object.prototype.hasOwnProperty.call(ROSTER_READERS, block.roster.source)) return false;
  const known = roster(engineProfile, deps);
  return known.unavailable === true && !known.old;
}

/**
 * The async counterpart to {@link roster} (#3440), for a
 * `models.roster.source` that needs a subprocess or network call —
 * `ROSTER_READERS`'s own doc comment is explicit that such a case "must be
 * read asynchronously, awaited by its caller, and never from a request this
 * module answers synchronously". Dispatches the SAME `models` block
 * `roster()` reads, through {@link ASYNC_ROSTER_READERS} instead of the
 * synchronous map — a profile names exactly one reader by `roster.source`,
 * never both, so this never duplicates a sync reader's own work. No display
 * cache of its own: a caller that wants one builds it the way this
 * module's own `DISPLAY_CACHE_TTL_MS` seam does, or relies on
 * `AGY_MODELS_CACHE_TTL_MS` already inside the one async reader that exists.
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {Promise<{models: Array<{id: string, label: string}>, readAt: string, source: string}|{unavailable: true, reason: string}>}
 */
async function asyncRoster(engineProfile, deps = {}) {
  const block = _usableBlock(engineProfile);
  if (!block) return _noRoster(engineProfile);
  const reader = ASYNC_ROSTER_READERS[block.roster.source];
  if (!reader) {
    return { unavailable: true, reason: 'this engine\'s model roster is read synchronously — call roster() instead of asyncRoster()' };
  }
  return reader.read(block.roster, deps);
}

/**
 * An engine's roster for a caller that can wait, whatever kind it is: the one
 * place that decides how it is read.
 * @param {object|null} engineProfile
 * @param {object} deps - As for {@link roster}. `poll: true` never waits for a CLI.
 * @returns {Promise<object>} As {@link roster}.
 */
async function _rosterEither(engineProfile, deps) {
  const block = _usableBlock(engineProfile);
  if (block && Object.prototype.hasOwnProperty.call(LIST_FILES, block.roster.source)) return _listRosterAsync(block, deps);
  if (!block || Object.prototype.hasOwnProperty.call(ROSTER_READERS, block.roster.source)) return roster(engineProfile, deps);
  const reader = ASYNC_ROSTER_READERS[block.roster.source];
  return deps.poll === true ? reader.poll(block.roster, deps) : reader.read(block.roster, deps);
}

/**
 * Whether an engine's CLI keeps a list, which then decides what can be
 * selected. Without one the bundled list does.
 * @param {object} block - A usable `models` block.
 * @returns {boolean}
 */
function _hasLiveList(block) {
  return block.roster.source !== 'static-list';
}

/**
 * The models of a CLI's list that may be chosen: not hidden, not retired, not denied.
 * @param {object} engineProfile - Engine profile with a usable `models` block.
 * @param {{models: object[]}} read
 * @returns {object[]}
 */
function _choices(engineProfile, read) {
  return read.models.filter((m) => !m.hidden && !resolveModelMigration(engineProfile, m.id).retired && !_deniedReason(engineProfile.models, m.id));
}

/**
 * What a page says about a model the CLI still runs but no longer shows.
 * @param {object} engineProfile
 * @param {{successor: (string|null)}} listed
 * @returns {string}
 */
function _hiddenReason(engineProfile, listed) {
  return `The installed ${_engineName(engineProfile)} CLI no longer shows this model${listed.successor ? ` and names "${listed.successor}" as its successor` : ''}.`;
}

/**
 * Where a list of models comes from, for the page that shows it.
 * @param {object} engineProfile - Engine profile with a usable `models` block.
 * @param {object} read - The roster.
 * @returns {{engine: string, kind: ('cli'|'bundled'), updated: ('cli-start'|'refresh'|'release'), readAt: (string|null), cliVersion: (string|null), reason: (string|null)}}
 *   `updated` is what brings a newer list. `reason` says why the CLI's list
 *   could not be read, or not again.
 */
function _sourceOf(engineProfile, read) {
  const block = engineProfile.models;
  const engine = _engineName(engineProfile);
  if (!_hasLiveList(block)) return { engine, kind: 'bundled', updated: 'release', readAt: null, cliVersion: null, reason: null };
  const updated = Object.prototype.hasOwnProperty.call(LIST_FILES, block.roster.source) ? 'cli-start' : 'refresh';
  if (read.unavailable) return { engine, kind: 'bundled', updated, readAt: null, cliVersion: null, reason: read.reason };
  return { engine, kind: 'cli', updated, readAt: read.readAt, cliVersion: read.cliVersion || null, reason: read.failed || null };
}

/**
 * The models to show for an engine, each with whether it can be selected now:
 * the choices the CLI lists, in its order, and after them what is bundled and
 * cannot be selected. So a page can show such a model with the reason instead
 * of leaving the operator to wonder where it went. The engine's `state` comes
 * back with the list for the same reason: an empty list from an engine whose
 * settings are broken must not look like an empty list from one that offers
 * nothing.
 *
 * `leftOut` holds what the CLI lists and no picker offers, in the same form. A
 * page looks a stored model up there, to say why it is not offered. `stays` is
 * there when a launch would let such a model through: it goes on working.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} read - The roster, when `standing` is `ok`.
 * @returns {{state: 'ok', errors: string[], models: Array<{id: string, label: string, available: boolean, reason: (string|null), stays: (boolean|undefined)}>, leftOut: object[], source: object}}
 */
function _offered(engineProfile, read) {
  const block = _usableBlock(engineProfile);
  const listed = new Map(((read.old || read).models || []).map((m) => [m.id, m]));
  const choices = read.unavailable || !_hasLiveList(block) ? [] : _choices(engineProfile, read);
  const chosen = new Set(choices.map((m) => m.id));
  const row = (id) => {
    const entry = listed.get(id);
    const { label } = entry || { label: id };
    if (!_hasLiveList(block) && entry) return { id, label, available: true, reason: null };
    const refused = _hasLiveList(block) ? _refusedReason(engineProfile, id) : null;
    const reason = refused || (read.unavailable && `Cannot be confirmed: ${read.reason}.`)
      || (entry ? _hiddenReason(engineProfile, entry) : `The installed ${_engineName(engineProfile)} CLI does not list this model for this account.`);
    const stays = !refused && _judge(engineProfile, id, read, {}).ok;
    return { id, label, available: false, reason, ...(stays && { stays }) };
  };
  const bundled = block.offered.filter((id) => !chosen.has(id));
  const models = [...choices.map(({ id, label }) => ({ id, label, available: true, reason: null })), ...bundled.map(row)];
  const leftOut = _hasLiveList(block) ? [...listed.keys()].filter((id) => !chosen.has(id) && !bundled.includes(id)).map(row) : [];
  return { state: 'ok', errors: [], models, leftOut, source: _sourceOf(engineProfile, read) };
}

/**
 * Why the profile itself rules a model out: it is retired, or denied.
 * @param {object} engineProfile - Engine profile with a usable `models` block.
 * @param {string} modelId
 * @returns {string|null} A sentence.
 */
function _refusedReason(engineProfile, modelId) {
  const migration = resolveModelMigration(engineProfile, modelId);
  if (migration.retired) return `This model has been retired. Use "${migration.replaceWith}" instead.`;
  return _deniedReason(engineProfile.models, modelId);
}

/**
 * The models to show for an engine, see {@link _offered}.
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {{state: 'none'|'invalid'|'ok', errors: string[], models: object[], source: (object|undefined)}}
 *   `models` is empty unless `state` is `ok`; `errors` is empty unless it is `invalid`.
 */
function offeredWithAvailability(engineProfile, deps = {}) {
  const standing = selectionState(engineProfile);
  if (standing.state !== 'ok') return { state: standing.state, errors: standing.errors || [], models: [] };
  return _offered(engineProfile, roster(engineProfile, deps));
}

/**
 * {@link offeredWithAvailability} for a caller that can wait, for every kind of
 * engine (#3440). A page that opens a picker uses this.
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {Promise<object>} As {@link offeredWithAvailability}.
 */
async function offeredWithAvailabilityAsync(engineProfile, deps = {}) {
  const standing = selectionState(engineProfile);
  if (standing.state !== 'ok') return { state: standing.state, errors: standing.errors || [], models: [] };
  return _offered(engineProfile, await _rosterEither(engineProfile, deps));
}

/**
 * Read an engine's list again because somebody asked for it. A list in a file
 * can only be read as the CLI last wrote it. A read that fails leaves the last
 * good list standing, and the answer's `source.reason` says so.
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {Promise<object>} As {@link offeredWithAvailability}.
 */
async function refreshModels(engineProfile, deps = {}) {
  const block = _usableBlock(engineProfile);
  if (block && block.roster.source === 'agy-models-cli') {
    const known = _agyList(_agyCommand(block.roster, deps));
    if (known.reading || (deps.now || Date.now)() - known.at >= REFRESH_MIN_INTERVAL_MS) await _runAgy(block.roster, deps);
  }
  return offeredWithAvailabilityAsync(engineProfile, { ...deps, display: false });
}

/**
 * How an engine is named in a sentence here.
 * @param {object|null} engineProfile - Engine profile.
 * @returns {string}
 */
function _engineName(engineProfile) {
  return (engineProfile && typeof engineProfile.name === 'string' && engineProfile.name) || 'engine';
}

/**
 * Refuse a selection.
 * @param {string} code
 * @param {string} reason
 * @returns {{ok: false, code: string, reason: string}}
 */
function _refuse(code, reason) {
  return { ok: false, code, reason };
}

/**
 * The refusals of a model that need no roster.
 * @param {object|null} engineProfile - Engine profile.
 * @param {*} modelId - The model being selected.
 * @returns {{ok: false, code: string, reason: string}|null}
 */
function _refusedUnread(engineProfile, modelId) {
  if (!isWellFormedModelId(modelId)) {
    return _refuse('MODEL_MALFORMED', 'a model id is letters, digits, dots, hyphens and underscores, starting with a letter or digit');
  }
  const name = _engineName(engineProfile);
  const block = _usableBlock(engineProfile);
  if (!block) {
    const fault = _blockFault(engineProfile);
    return fault
      ? _refuse('MODELS_BLOCK_INVALID', `${name}'s model settings are invalid, so no model can be selected for it: ${fault.join('; ')}`)
      : _refuse('ENGINE_HAS_NO_MODELS', `${name} offers no model selection`);
  }
  if (!_hasLiveList(block)) return block.offered.includes(modelId) ? null : _notOffered(engineProfile, modelId, block.offered);
  const reason = _refusedReason(engineProfile, modelId);
  return reason ? _refuse('MODEL_NOT_OFFERED', `"${modelId}" is not offered for ${name}: ${reason}`) : null;
}

/**
 * The refusal of a model nobody offers.
 * @param {object} engineProfile
 * @param {string} modelId
 * @param {string[]} offered
 * @returns {{ok: false, code: string, reason: string}}
 */
function _notOffered(engineProfile, modelId, offered) {
  return _refuse('MODEL_NOT_OFFERED', `"${modelId}" is not a model offered for ${_engineName(engineProfile)} (offered: ${offered.join(', ')})`);
}

/**
 * The readers whose bundled models a stored choice may launch while there is no
 * list at all. Grok's model never needed a list before TangleClaw read one, and
 * its running session names its model, which is checked after the launch.
 */
const LAUNCH_WITHOUT_LIST = new Set(['grok-models-cache']);

/**
 * Whether a question needs a recent list. It does when somebody chooses now, and
 * for the replacement of a retired model. A model or an effort level that is
 * stored already does not: the launch is what has the CLI renew its list.
 * @param {object} deps - `newChoice` and `recentList`, see {@link checkSelection}.
 * @returns {boolean}
 */
function _needsRecentList(deps) {
  return deps.newChoice === true || deps.recentList === true;
}

/**
 * The list that a question about one model is answered from: the roster, or the
 * one that is too old, where that is enough.
 * @param {object} read - The roster.
 * @param {object} deps - As for {@link _needsRecentList}.
 * @returns {object} As {@link roster}, with `age` saying what is wrong with an old list.
 */
function _listFor(read, deps) {
  return read.unavailable && read.old && !_needsRecentList(deps) ? { ...read.old, age: read.reason } : read;
}

/**
 * Whether a model launches although its engine has no list at all.
 * @param {object} block - A usable `models` block.
 * @param {string} modelId
 * @param {object} deps - As for {@link _needsRecentList}.
 * @returns {boolean}
 */
function _launchesUnlisted(block, modelId, deps) {
  return !_needsRecentList(deps) && LAUNCH_WITHOUT_LIST.has(block.roster.source) && block.offered.includes(modelId);
}

/**
 * What the roster says about a model that {@link _refusedUnread} let through.
 * @param {object} engineProfile
 * @param {string} modelId
 * @param {object} read - The roster.
 * @param {object} deps - `newChoice` and `recentList`, see {@link checkSelection}.
 * @returns {{ok: true, note: (string|undefined)}|{ok: false, code: string, reason: string}}
 */
function _judge(engineProfile, modelId, read, deps) {
  const name = _engineName(engineProfile);
  const list = _listFor(read, deps);
  if (list.unavailable) {
    const unconfirmed = `"${modelId}" cannot be confirmed for ${name}: ${list.reason}`;
    return _launchesUnlisted(engineProfile.models, modelId, deps) ? { ok: true, note: `${unconfirmed}.` } : _refuse('ROSTER_UNAVAILABLE', unconfirmed);
  }
  const entry = list.models.find((m) => m.id === modelId);
  if (!entry) {
    const refusal = engineProfile.models.offered.includes(modelId)
      ? _refuse('MODEL_UNAVAILABLE', `the installed ${name} CLI does not list "${modelId}" for this account`)
      : _notOffered(engineProfile, modelId, _choices(engineProfile, list).map((m) => m.id));
    return list.age ? { ...refusal, reason: `${refusal.reason}; ${list.age}` } : refusal;
  }
  if (entry.hidden && deps.newChoice === true) {
    return _refuse('MODEL_NOT_OFFERED', `"${modelId}" cannot be chosen for ${name} any more. ${_hiddenReason(engineProfile, entry)}`);
  }
  const notes = [entry.hidden && _hiddenReason(engineProfile, entry), list.age && `"${modelId}" is only confirmed by an old list: ${list.age}.`].filter(Boolean);
  return notes.length ? { ok: true, note: notes.join(' ') } : { ok: true };
}

/**
 * Whether one model may be selected for one engine right now.
 *
 * The codes are stable and the order is the answer: the first failing check is
 * the one reported, from the cheapest and most certain (the id's shape) to the
 * one that depends on the machine (the roster).
 *
 * - `MODEL_MALFORMED` — not a model id at all.
 * - `MODELS_BLOCK_INVALID` — the engine's profile declares model settings
 *   that cannot be used. Logged with the validation errors. Never read as "no
 *   selection": a caller holding a selected model must stop here.
 * - `ENGINE_HAS_NO_MODELS` — this engine offers no model selection.
 * - `MODEL_NOT_OFFERED` — neither bundled nor listed by the CLI (this is also
 *   what a model of a different engine gets), retired, denied, or a new choice
 *   of a model the CLI hides.
 * - `ROSTER_UNAVAILABLE` — the CLI's roster could not be read, or is too old for
 *   what is asked, so nothing can be confirmed.
 * - `MODEL_UNAVAILABLE` — bundled, and the installed CLI does not list it.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {*} modelId - The model being selected.
 * @param {object} [deps] - Seams passed to the reader. `newChoice: true` when
 *   somebody is choosing the model now: one that the CLI hides is then refused,
 *   and an old list confirms nothing. Without it the model is one that is stored
 *   already. It goes on launching in both cases, with a `note` that says why
 *   that is worth a line in the log. `recentList: true` when nobody chooses, but
 *   the model is not the stored one either: the replacement of a retired model.
 * @returns {{ok: true, note: (string|undefined)}|{ok: false, code: string, reason: string}}
 */
function checkSelection(engineProfile, modelId, deps = {}) {
  return _refusedUnread(engineProfile, modelId) || _judge(engineProfile, modelId, roster(engineProfile, deps), deps);
}

/**
 * {@link checkSelection} for a caller that can wait, for every kind of engine
 * (#3440): the same codes in the same order.
 *
 * It is asked right before something acts on the model, so a roster that takes
 * a process is read again, however recent the last answer (#3440 PRR-B R2
 * BLOCKING 1): a model dropped a minute ago must not read as confirmed. With
 * `deps.display` it is a page's poll that asks, and that neither starts the CLI
 * nor waits for it.
 * @param {object|null} engineProfile - Engine profile.
 * @param {*} modelId - The model being selected.
 * @param {object} [deps] - As for {@link checkSelection}.
 * @returns {Promise<object>} As {@link checkSelection}.
 */
async function checkSelectionAsync(engineProfile, modelId, deps = {}) {
  const refusal = _refusedUnread(engineProfile, modelId);
  if (refusal) return refusal;
  const read = await _rosterEither(engineProfile, deps.display === true ? { ...deps, poll: true } : { ...deps, forceRefresh: true });
  return _judge(engineProfile, modelId, read, deps);
}

/**
 * The launch-command elements that select a model: the profile's flag, then
 * the bare id — UNQUOTED (PRR-A finding on PR #2757, #2188).
 *
 * The launch command is a shell string, and the id is the one element of it
 * that began in a request body, so it was quoted here on the reasoning that
 * the shape check already admits nothing a shell reads specially, and the
 * quotes were defense-in-depth if that shape were ever widened. That
 * reasoning did not survive contact with the actual launch path:
 * `lib/recorded-launch-command.js`'s isolation judge parses the exact
 * command string a launch is about to run and refuses any argument outside
 * `PLAIN_ARGUMENT` (`/^[A-Za-z0-9_.,:@%+\/-][A-Za-z0-9_.,:=@%+\/-]*$/`) as
 * "contains characters a shell may rewrite" — a single quote is one such
 * character, so a QUOTED model argument made every Codex launch with a
 * selected model unconditionally refused by the very isolation check #2188
 * itself depends on. `MODEL_ID` is already a strict subset of
 * `PLAIN_ARGUMENT`'s allowed set (letters, digits, `.`, `-`, `_`, all
 * plain), so the bare id needs no quoting at all to be shell-safe, and
 * quoting it was both unnecessary and the thing that broke the real launch.
 * A model that fails the shape check, or an engine with no flag, throws:
 * the caller must have asked `checkSelection` first, and returning nothing
 * here would let a launch go ahead without the model it was asked for.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {string} modelId - A model that passed `checkSelection`.
 * @returns {string[]} Two elements.
 */
function modelArgv(engineProfile, modelId) {
  const block = _usableBlock(engineProfile);
  if (!block) throw new Error('modelArgv: this engine has no model flag');
  if (!isWellFormedModelId(modelId)) throw new Error('modelArgv: not a valid model id');
  return [block.flag, modelId];
}

// ── Reasoning effort (#2188) ──────────────────────────────────────────────
//
// A second, independent launch-argument axis, parallel to the model axis
// above but not identical to it: an effort level is not account-gated the
// way a model is (nothing here needs to ask an installed CLI "do you still
// offer this"), so the `offered` allowlist alone is the answer for most
// engines. `perModel` is for a CLI whose own list (the file the model axis
// already reads) states a DIFFERENT set of reasoning levels per model, as
// Codex's and Grok's do: the levels then come from that roster. Such a block
// may still give an `offered` list, which counts while no model is chosen.
// `deny` names levels that TangleClaw never offers, each with the reason.
//
// An engine profile carries this as an `effort` block the SAME shape as
// `models` above, so every function here takes `engineProfile` and reads
// `engineProfile.effort`, exactly like the model functions read
// `engineProfile.models`. Nothing in this module writes that block onto a
// profile — `lib/engines.js` is where effort support is declared and
// attached (in memory, never to the on-disk profile JSON), because which
// levels a CLI takes and how to pass one is a launch-argument concern this
// module already owns the safety contract for, not a capability fact the
// declarative engine profile needs to carry.

/** The shape of a `-c key=value` config override an engine profile may name for passing effort. */
const EFFORT_CONFIG_KEY = /^[a-z][a-z0-9_.]{0,60}$/;

/** Faults already logged for the effort block, so each is reported once per process. */
const _reportedEffortFaults = new Set();

/**
 * Problems with an engine's optional `effort` block. An absent block is not a
 * problem: that engine offers no effort selection.
 * @param {*} effort - The profile's `effort` value.
 * @returns {string[]} One sentence per problem; empty when the block is usable or absent.
 */
function validateEffortBlock(effort) {
  if (effort === undefined || effort === null) return [];
  if (typeof effort !== 'object' || Array.isArray(effort)) return ['effort must be an object'];
  const errors = [];
  if (effort.mode !== 'flag' && effort.mode !== 'config') {
    errors.push('effort.mode must be "flag" or "config"');
  } else if (effort.mode === 'flag' && (typeof effort.flag !== 'string' || !MODEL_FLAG.test(effort.flag))) {
    errors.push('effort.flag must be a CLI flag such as "--effort" when mode is "flag"');
  } else if (effort.mode === 'config' && (typeof effort.configKey !== 'string' || !EFFORT_CONFIG_KEY.test(effort.configKey))) {
    errors.push('effort.configKey must be a config key such as "model_reasoning_effort" when mode is "config"');
  }
  errors.push(..._denyProblems(effort.deny, 'effort.deny', isWellFormedEffortId));
  if (effort.perModel !== true || effort.offered !== undefined) {
    if (!Array.isArray(effort.offered) || effort.offered.length === 0) {
      errors.push('effort.offered must list at least one effort level when perModel is not true');
    } else {
      for (const id of effort.offered) {
        if (!isWellFormedEffortId(id)) errors.push(`effort.offered holds "${String(id)}", which is not a valid effort level`);
      }
      if (new Set(effort.offered).size !== effort.offered.length) errors.push('effort.offered lists an effort level twice');
    }
  }
  return errors;
}

/**
 * The profile's `effort` block when it is one this module can act on.
 * @param {object|null} engineProfile - Engine profile.
 * @returns {object|null}
 */
function _usableEffortBlock(engineProfile) {
  const block = engineProfile && engineProfile.effort;
  return block && validateEffortBlock(block).length === 0 ? block : null;
}

/**
 * The problems with an `effort` block that is present and cannot be used, or
 * null when the profile has no block or a usable one. Mirrors `_blockFault`'s
 * reasoning for the model axis exactly: absent is a statement, broken is a
 * fault, and a fault is logged and refused rather than silently read as "no
 * selection".
 * @param {object|null} engineProfile - Engine profile.
 * @returns {string[]|null}
 */
function _effortBlockFault(engineProfile) {
  const block = engineProfile && engineProfile.effort;
  if (block === undefined || block === null) return null;
  const errors = validateEffortBlock(block);
  if (errors.length === 0) return null;
  const key = `${(engineProfile && engineProfile.id) || ''}\n${errors.join('\n')}`;
  if (!_reportedEffortFaults.has(key)) {
    _reportedEffortFaults.add(key);
    log.warn('Engine profile declares an effort block that cannot be used — effort selection is refused for this engine until it is fixed', {
      engine: (engineProfile && engineProfile.id) || null,
      errors
    });
  }
  return errors;
}

/**
 * Where an engine stands on effort selection: `none`, `invalid` (with
 * reasons), or `ok`. Same three-answer shape as `selectionState` for models,
 * for the same reason — a broken block must never read as "this engine
 * offers nothing".
 * @param {object|null} engineProfile - Engine profile.
 * @returns {{state: 'none'}|{state: 'invalid', errors: string[]}|{state: 'ok'}}
 */
function effortSelectionState(engineProfile) {
  if (_usableEffortBlock(engineProfile)) return { state: 'ok' };
  const errors = _effortBlockFault(engineProfile);
  return errors ? { state: 'invalid', errors } : { state: 'none' };
}

/**
 * The effort levels to show for an engine, each with whether it can be
 * selected now.
 *
 * For a `perModel` engine the levels come from the SAME roster read the model
 * axis uses (`roster()` above), keyed to one specific model. Without a model
 * there is nothing to give, unless the block has an `offered` list for that
 * case. For every other engine, the block's own `offered` list is the complete,
 * static answer: an effort level is not account-gated, so there is nothing
 * further to confirm against an installed CLI.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {string|null} [modelId] - The model whose effort levels are wanted; required when the block is `perModel`.
 * @param {object} [deps] - Seams passed to the roster reader (see `roster()`).
 * @returns {{state: 'none'|'invalid'|'ok', errors: string[], perModel: boolean,
 *   levels: Array<{id: string, label: string, available: boolean, reason: (string|null)}>,
 *   defaultLevel: (string|null)}}
 */
function offeredEffortsWithAvailability(engineProfile, modelId = null, deps = {}) {
  const standing = effortSelectionState(engineProfile);
  if (standing.state !== 'ok') {
    return { state: standing.state, errors: standing.errors || [], perModel: false, levels: [], defaultLevel: null };
  }
  const block = _usableEffortBlock(engineProfile);
  const perModel = block.perModel === true;
  const answer = (levels, defaultLevel = null) => ({
    state: 'ok', errors: [], perModel, defaultLevel,
    levels: levels.filter((id) => !_deniedReason(block, id)).map((id) => ({ id, label: id, available: true, reason: null }))
  });
  if (!perModel || !modelId) return answer(block.offered || []);
  const read = roster(engineProfile, deps);
  const entry = read.unavailable ? null : read.models.find((m) => m.id === modelId);
  return entry && Array.isArray(entry.effortLevels)
    ? answer(entry.effortLevels, _deniedReason(block, entry.defaultEffortLevel) ? null : entry.defaultEffortLevel || null)
    : answer([]);
}

/**
 * {@link offeredEffortsWithAvailability} for a caller that can wait. The levels
 * are not account-gated, so only the roster is worth waiting for.
 * @param {object|null} engineProfile - Engine profile.
 * @param {string|null} [modelId] - As there.
 * @param {object} [deps] - Seams passed to the roster reader.
 * @returns {Promise<object>} As there.
 */
async function offeredEffortsWithAvailabilityAsync(engineProfile, modelId = null, deps = {}) {
  const block = _usableEffortBlock(engineProfile);
  if (block && block.perModel === true && modelId) await _rosterEither(engineProfile, { ...deps, display: true, poll: true });
  return offeredEffortsWithAvailability(engineProfile, modelId, { ...deps, display: true });
}

/**
 * Whether one effort level may be selected for one engine (and, for a
 * `perModel` engine, one model) right now. Same ordered-codes contract as
 * `checkSelection` for models.
 *
 * - `EFFORT_MALFORMED` — not an effort id at all.
 * - `EFFORT_BLOCK_INVALID` — the engine's profile declares effort settings
 *   that cannot be used.
 * - `ENGINE_HAS_NO_EFFORT` — this engine offers no effort selection.
 * - `EFFORT_NEEDS_MODEL` — the engine's effort levels are per-model and no
 *   model was given to check against, and it has no list for that case.
 * - `ROSTER_UNAVAILABLE` — (perModel only) the CLI's model roster, which
 *   carries the effort levels, could not be read.
 * - `MODEL_NOT_FOUND` — (perModel only) the given model is not in that roster.
 * - `EFFORT_NOT_OFFERED` — not offered for this engine/model.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {string|null} modelId - The model the effort would apply to; required when the block is `perModel`.
 * @param {*} effortId - The effort level being selected.
 * @param {object} [deps] - As for {@link checkSelection}: `newChoice: true` when
 *   somebody is choosing the level, or the model it is for, now.
 * @returns {{ok: true}|{ok: false, code: string, reason: string}}
 */
function checkEffortSelection(engineProfile, modelId, effortId, deps = {}) {
  const refuse = _refuse;
  if (!isWellFormedEffortId(effortId)) {
    return refuse('EFFORT_MALFORMED', 'an effort level is lowercase letters, digits, hyphens and underscores, starting with a letter');
  }
  const name = _engineName(engineProfile);
  const block = _usableEffortBlock(engineProfile);
  if (!block) {
    const fault = _effortBlockFault(engineProfile);
    return fault
      ? refuse('EFFORT_BLOCK_INVALID', `${name}'s effort settings are invalid, so no effort level can be selected for it: ${fault.join('; ')}`)
      : refuse('ENGINE_HAS_NO_EFFORT', `${name} offers no effort selection`);
  }
  const denied = _deniedReason(block, effortId);
  if (denied) return refuse('EFFORT_NOT_OFFERED', `"${effortId}" is not offered for ${name}: ${denied}`);
  const list = block.perModel === true && modelId ? _listFor(roster(engineProfile, deps), deps) : null;
  const unlisted = Boolean(list && list.unavailable && block.offered && _usableBlock(engineProfile) && _launchesUnlisted(engineProfile.models, modelId, deps));
  if (block.perModel !== true || (!modelId && block.offered) || unlisted) {
    if (!block.offered.includes(effortId)) {
      return refuse('EFFORT_NOT_OFFERED', `"${effortId}" is not an effort level offered for ${name} (offered: ${block.offered.join(', ')})`);
    }
    return { ok: true };
  }
  if (!modelId) {
    return refuse('EFFORT_NEEDS_MODEL', `${name}'s effort levels depend on the selected model — select a model first`);
  }
  if (list.unavailable) {
    return refuse('ROSTER_UNAVAILABLE', `"${effortId}" cannot be confirmed for ${name}'s model "${modelId}": ${list.reason}`);
  }
  const entry = list.models.find((m) => m.id === modelId);
  if (!entry) {
    return refuse('MODEL_NOT_FOUND', `the installed ${name} CLI does not list model "${modelId}", so its effort levels cannot be confirmed`);
  }
  if (!Array.isArray(entry.effortLevels) || !entry.effortLevels.includes(effortId)) {
    return refuse('EFFORT_NOT_OFFERED', `"${effortId}" is not an effort level offered for ${name}'s model "${modelId}"`
      + (Array.isArray(entry.effortLevels) && entry.effortLevels.length ? ` (offered: ${entry.effortLevels.filter((id) => !_deniedReason(block, id)).join(', ')})` : ''));
  }
  return { ok: true };
}

/**
 * The launch-command elements that select a reasoning-effort level: a bare
 * flag pair for an engine whose CLI takes one directly (`--effort high`), or
 * a `-c key=value` config override for one that does not (Codex's
 * `model_reasoning_effort`, confirmed against its own `~/.codex/config.toml`
 * — there is no dedicated Codex flag). Both forms are UNQUOTED, for the exact
 * reason `modelArgv`'s own doc comment gives: `EFFORT_ID` and
 * `EFFORT_CONFIG_KEY` are already strict subsets of
 * `lib/recorded-launch-command.js`'s `PLAIN_ARGUMENT`, so quoting either one
 * would make `-c model_reasoning_effort=high` fail the very isolation check
 * this launch argument depends on, the same way a quoted model id once did.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {string} effortId - An effort level that passed `checkEffortSelection`.
 * @returns {string[]} Two elements.
 */
function effortArgv(engineProfile, effortId) {
  const block = _usableEffortBlock(engineProfile);
  if (!block) throw new Error('effortArgv: this engine has no effort settings');
  if (!isWellFormedEffortId(effortId)) throw new Error('effortArgv: not a valid effort id');
  if (block.mode === 'config') return ['-c', `${block.configKey}=${effortId}`];
  return [block.flag, effortId];
}

// ── Tiered defaults & sunset migrations (#3440) ──────────────────────────
//
// Two more optional, independent blocks a profile may declare alongside
// `models`/`effort`: `defaults` (which model this engine falls back to for
// each of three operator-facing seat tiers) and `migrations` (a retired
// model id mapped to its replacement). Both read straight off the on-disk
// profile — unlike `effort`, there is no reason to attach either in memory
// the way `lib/engines.js`'s `ENGINE_EFFORT` does: a model id and its
// retirement mapping are declarative facts about the engine, not a
// launch-argument shape this module needs to own the shell-safety contract
// for.

/** The three operator-facing seat tiers `defaults` may name a model for (#3440), the same vocabulary `lib/usage-windows.js`'s `MODEL_TIERS` already uses for the general usage policy. */
const DEFAULT_TIERS = Object.freeze(['standard', 'lightweight', 'minimum']);

/**
 * Problems with an engine's optional `defaults` block (#3440). An absent
 * block is not a problem: nothing here requires one.
 * @param {*} defaults - The profile's `defaults` value.
 * @returns {string[]} One sentence per problem; empty when the block is usable or absent.
 */
function validateDefaultsBlock(defaults) {
  if (defaults === undefined || defaults === null) return [];
  if (typeof defaults !== 'object' || Array.isArray(defaults)) return ['defaults must be an object'];
  const errors = [];
  for (const tier of DEFAULT_TIERS) {
    if (defaults[tier] === undefined) continue;
    if (!isWellFormedModelId(defaults[tier])) errors.push(`defaults.${tier} must be a valid model id`);
  }
  return errors;
}

/**
 * The profile's `defaults` block when it is one this module can act on.
 * @param {object|null} engineProfile - Engine profile.
 * @returns {object|null}
 */
function _usableDefaultsBlock(engineProfile) {
  const block = engineProfile && engineProfile.defaults;
  return block && validateDefaultsBlock(block).length === 0 ? block : null;
}

/**
 * The model id this engine falls back to for one of the three seat tiers
 * (#3440). Returns null when the engine declares no `defaults` block, the
 * block is invalid, the tier is unset, or the named model is not (or is no
 * longer) in `models.offered` — a default pointing at a model the engine
 * does not currently offer is exactly the drift {@link resolveModelMigration}
 * exists to catch, so this never hands back a dangling id silently.
 * @param {object|null} engineProfile - Engine profile.
 * @param {'standard'|'lightweight'|'minimum'} tier
 * @returns {string|null}
 */
function defaultModelFor(engineProfile, tier) {
  const defaults = _usableDefaultsBlock(engineProfile);
  const modelId = defaults && typeof defaults[tier] === 'string' ? defaults[tier] : null;
  if (!modelId) return null;
  const block = _usableBlock(engineProfile);
  if (block && !block.offered.includes(modelId)) return null;
  return modelId;
}

/**
 * Problems with an engine's optional `migrations` block (#3440): a map from
 * a retired model id to `{replaceWith, retiredOn}`. An absent block is not a
 * problem.
 * @param {*} migrations - The profile's `migrations` value.
 * @returns {string[]} One sentence per problem; empty when the block is usable or absent.
 */
function validateMigrationsBlock(migrations) {
  if (migrations === undefined || migrations === null) return [];
  if (typeof migrations !== 'object' || Array.isArray(migrations)) return ['migrations must be an object'];
  const errors = [];
  for (const [retiredId, entry] of Object.entries(migrations)) {
    if (!isWellFormedModelId(retiredId)) errors.push(`migrations holds "${retiredId}" as a key, which is not a valid model id`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`migrations.${retiredId} must be an object`);
      continue;
    }
    if (!isWellFormedModelId(entry.replaceWith)) errors.push(`migrations.${retiredId}.replaceWith must be a valid model id`);
    if (entry.retiredOn !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(entry.retiredOn)) {
      errors.push(`migrations.${retiredId}.retiredOn must be an ISO date (YYYY-MM-DD) when present`);
    }
  }
  return errors;
}

/**
 * The profile's `migrations` block when it is one this module can act on.
 * @param {object|null} engineProfile - Engine profile.
 * @returns {object|null}
 */
function _usableMigrationsBlock(engineProfile) {
  const block = engineProfile && engineProfile.migrations;
  return block && validateMigrationsBlock(block).length === 0 ? block : null;
}

/**
 * Whether `modelId` is a model this engine has retired (#3440), and what to
 * use instead. This is the auto-remap building block the MODEL_RETIRED
 * launch preflight needs — see {@link resolveModelRetirementForLaunch},
 * which wires it into the actual decision (`lib/sessions.js` calls that one
 * directly now, #3440 PRR-A/PRR-B R-Gate BLOCKING 2).
 * @param {object|null} engineProfile - Engine profile.
 * @param {string} modelId - The model to check.
 * @returns {{retired: true, replaceWith: string, retiredOn: (string|null)}|{retired: false}}
 */
function resolveModelMigration(engineProfile, modelId) {
  const migrations = _usableMigrationsBlock(engineProfile);
  const entry = migrations && typeof modelId === 'string' && Object.prototype.hasOwnProperty.call(migrations, modelId)
    ? migrations[modelId] : null;
  if (!entry) return { retired: false };
  return { retired: true, replaceWith: entry.replaceWith, retiredOn: typeof entry.retiredOn === 'string' ? entry.retiredOn : null };
}

/**
 * What a launch preflight should DO about a requested model, accounting for
 * retirement (#3440 PRR-A/PRR-B R-Gate BLOCKING 2 — `resolveModelMigration`
 * alone was helper-only, never consulted by any real launch path). A
 * currently-offered model needs no action here at all.
 *
 * A retired model's disposition depends on `opts.autoRemap`: true (an
 * automated/utility-seat launch that explicitly opted in) auto-remaps to
 * the migration's replacement — or, when the caller also names a seat
 * `tier` ('standard'/'lightweight'/'minimum'), prefers that tier's own
 * `defaults` entry when the profile declares one, falling back to the
 * migration's bare `replaceWith` otherwise. Anything else — including the
 * default, no `opts` at all — resolves to `'prompt'`: the launch is
 * refused with the retirement named and a suggested replacement, so an
 * interactive caller can show a picker instead of a session silently
 * booting a different model than the one actually requested. There is no
 * project-level "this is a utility seat" classification anywhere in this
 * codebase yet (`lib/master.js`'s own `ADMIN_FLEET_UTILITY_SEATS` --
 * Antigravity's entry included -- is explicitly `wired: false`, inert
 * until a follow-up car gives it a real session), so `'prompt'` is the
 * only choice this function can make on its own authority; `autoRemap`
 * exists so whichever future caller DOES know it is launching a
 * non-interactive utility seat can opt in explicitly, rather than this
 * function guessing from launch options that do not reliably distinguish
 * "automated" from "an interactive launch with no operator login
 * configured" (`options.owner` is null in both cases).
 * @param {object|null} engineProfile - Engine profile.
 * @param {string} modelId - The model being requested for this launch.
 * @param {object} [opts] - `autoRemap` (default false), `tier`
 *   ('standard'/'lightweight'/'minimum', only consulted when `autoRemap`
 *   is true).
 * @returns {{retired: false}
 *   |{retired: true, action: 'auto-remap', replaceWith: string, retiredOn: (string|null)}
 *   |{retired: true, action: 'prompt', replaceWith: string, retiredOn: (string|null)}}
 */
function resolveModelRetirementForLaunch(engineProfile, modelId, opts = {}) {
  const migration = resolveModelMigration(engineProfile, modelId);
  if (!migration.retired) return { retired: false };
  if (opts.autoRemap === true) {
    const tierDefault = typeof opts.tier === 'string' ? defaultModelFor(engineProfile, opts.tier) : null;
    return { retired: true, action: 'auto-remap', replaceWith: tierDefault || migration.replaceWith, retiredOn: migration.retiredOn };
  }
  return { retired: true, action: 'prompt', replaceWith: migration.replaceWith, retiredOn: migration.retiredOn };
}

/**
 * Test-only: empty the display-read cache. Call in `beforeEach`/`afterEach`
 * so one test's cached read cannot answer another's — the cache is
 * module-level and otherwise outlives any one test file's own fixtures.
 */
function _clearDisplayCache() {
  _displayCache.clear();
}

module.exports = {
  MODEL_ID,
  isWellFormedModelId,
  validateModelsBlock,
  selectionState,
  roster,
  asyncRoster,
  needsAsyncConfirmation,
  offeredWithAvailability,
  offeredWithAvailabilityAsync,
  refreshModels,
  checkSelection,
  checkSelectionAsync,
  modelArgv,
  EFFORT_ID,
  isWellFormedEffortId,
  validateEffortBlock,
  effortSelectionState,
  offeredEffortsWithAvailability,
  offeredEffortsWithAvailabilityAsync,
  checkEffortSelection,
  effortArgv,
  DEFAULT_TIERS,
  validateDefaultsBlock,
  defaultModelFor,
  validateMigrationsBlock,
  resolveModelMigration,
  resolveModelRetirementForLaunch,
  _internals: {
    ROSTER_READERS, ASYNC_ROSTER_READERS, FUTURE_SKEW_MS, _codexModelsCachePath, _readStaticRoster,
    readAgyModelsCli, _parseAgyModelsOutput, AGY_MODELS_CACHE_TTL_MS, _clearAgyModelsCache, MAX_LIST_BYTES, REFRESH_MIN_INTERVAL_MS,
    DISPLAY_CACHE_TTL_MS, _clearDisplayCache
  }
};
