'use strict';

/**
 * Which models an engine may be launched with, which reasoning-effort levels
 * go with one, and whether a given selection can be confirmed right now
 * (#2188).
 *
 * An engine profile that supports model selection declares a `models` block:
 * the CLI flag, the allowlist TangleClaw offers (`offered`), and the name of a
 * reader for the roster the installed CLI reports (`roster.source`). A model is
 * selectable only when it is in BOTH. The allowlist is a deliberate decision,
 * because a CLI's roster holds entries nobody chose to offer (Codex's cache
 * lists hidden and internal models). The roster is the installed CLI's own
 * account of what it can run, read fresh each time and never cached here, so a
 * model the CLI has dropped stops being selectable without a TangleClaw
 * release.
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
 * Read the roster the Codex CLI cached for this account.
 *
 * The CLI rewrites `models_cache.json` when it starts, with the time it
 * fetched the list. A cache older than the profile's `maxAgeHours` is reported
 * unavailable: it describes what the CLI could run then, and "then" is not a
 * roster. So is one stamped in the future, whose age cannot be known. The
 * bound is provisional: long enough for a machine used weekly, and a judgment
 * until someone measures how often the CLI really refreshes the file.
 *
 * A fresh cache says the CLI lists the model for this account. It is not
 * evidence that a turn will be accepted; only a completed turn is.
 *
 * @param {object} rosterConfig - The profile's `models.roster` block.
 * @param {object} [deps] - Seams: `readFile`, `now`, `env`, `homedir`.
 * @returns {{models: Array<{id: string, label: string}>, readAt: string, source: string}|{unavailable: true, reason: string}}
 */
function _readCodexModelsCache(rosterConfig, deps = {}) {
  const file = _codexModelsCachePath(deps);
  const unavailable = (reason) => ({ unavailable: true, reason });
  let parsed;
  try {
    parsed = JSON.parse((deps.readFile || fs.readFileSync)(file, 'utf8'));
  } catch (err) {
    return unavailable(err && err.code === 'ENOENT'
      ? 'the Codex CLI has no model list on this machine yet (start Codex once to create it)'
      : `the Codex CLI's model list could not be read: ${err.message}`);
  }
  if (!parsed || !Array.isArray(parsed.models)) {
    return unavailable('the Codex CLI\'s model list is not in a form TangleClaw recognises');
  }
  const fetchedAt = Date.parse(parsed.fetched_at);
  if (!Number.isFinite(fetchedAt)) {
    return unavailable('the Codex CLI\'s model list does not say when it was fetched');
  }
  const maxAgeHours = rosterConfig && Number.isFinite(rosterConfig.maxAgeHours) ? rosterConfig.maxAgeHours : null;
  const now = (deps.now || Date.now)();
  if (fetchedAt - now > FUTURE_SKEW_MS) {
    return unavailable('the Codex CLI\'s model list is dated in the future, so its age cannot be known (check this machine\'s clock, then start Codex once)');
  }
  const ageHours = (now - fetchedAt) / 3600000;
  if (maxAgeHours !== null && ageHours > maxAgeHours) {
    return unavailable(`the Codex CLI's model list was last fetched ${Math.floor(ageHours / 24)} day(s) ago (start Codex once to refresh it)`);
  }
  const models = parsed.models
    .filter((m) => m && isWellFormedModelId(m.slug))
    .map((m) => ({
      id: m.slug,
      label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
      // (#2188 effort axis) The SAME cache the Codex CLI already writes also
      // carries each model's own reasoning-effort levels (`codex debug
      // models` renders the identical JSON) — this differs by model, not by
      // a fixed per-engine set: measured 2026-11-09, gpt-5.6-sol offers
      // low/medium/high/xhigh/max/ultra while gpt-6-luna offers the same
      // minus ultra. Carried through here rather than re-read elsewhere so a
      // model and its own effort levels always come from one cache read.
      effortLevels: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((l) => l && l.effort).filter(isWellFormedEffortId)
        : [],
      defaultEffortLevel: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null
    }));
  return { models, readAt: new Date(fetchedAt).toISOString(), source: 'codex-models-cache' };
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
 * The roster readers a profile may name. A profile selects a reader by name;
 * it never supplies one, so an operator-edited profile cannot make TangleClaw
 * read an arbitrary file or run an arbitrary command to build a roster.
 *
 * Every reader here is a synchronous, bounded local-file read — the display
 * cache below assumes exactly that, and running one on the event loop is
 * fine because of it (#2220: on a 356 KB Codex cache, read + parse + filter +
 * map averages well under 1ms). A roster that spawns a subprocess or makes a
 * network call (the approved design for Antigravity's `agy models`) is NOT a
 * reader this map may hold: it must be read asynchronously, awaited by its
 * caller, and never from a request this module answers synchronously. Adding
 * one here would make every synchronous call site — including a launch,
 * which never opts into the display cache below — block the event loop on
 * work this module does not bound. `static-list` (#3214) reads no file at
 * all, so it is trivially synchronous and bounded regardless.
 */
const ROSTER_READERS = {
  'codex-models-cache': _readCodexModelsCache,
  'static-list': _readStaticRoster
};

/**
 * How long a live `agy models` read is cached before being spawned again
 * (#3440). Unlike every reader in `ROSTER_READERS` above — bounded local-
 * file reads cheap enough to run on every display/launch request — this one
 * launches a subprocess, which is exactly the case `ROSTER_READERS`'s own
 * doc comment says may NOT live in that map. The TTL keeps a repeated ask
 * (a settings render, a retry loop) from re-spawning the CLI more than once
 * per window.
 */
const AGY_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

/** Cached `agy models` reads, keyed by the exact command run. */
const _agyModelsCache = new Map();

/**
 * Run a child process and resolve its stdout, or reject with the error.
 * @param {string} command
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function _execFileAsync(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'utf8', timeout: 10000 }, (err, stdout) => {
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
    if (isWellFormedModelId(id)) tabSeparated.push({ id, label: label || id });
  }
  if (tabSeparated.length > 0) return tabSeparated;

  try {
    const parsed = JSON.parse(stdout);
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.models) ? parsed.models : null);
    if (list) {
      return list
        .map((m) => (typeof m === 'string' ? { id: m, label: m } : m))
        .filter((m) => m && isWellFormedModelId(m.id))
        .map((m) => ({ id: m.id, label: typeof m.label === 'string' && m.label ? m.label : m.id }));
    }
  } catch { /* not JSON either — nothing recognisable in this output */ }
  return [];
}

/**
 * The async roster reader for Antigravity's `agy models` (#3440) — see
 * {@link ASYNC_ROSTER_READERS}'s own doc comment for why this cannot live in
 * the synchronous {@link ROSTER_READERS} map `roster()` reads.
 * @param {object} rosterConfig - The profile's `models.roster` block.
 *   `command`/`args` default to `agy models` (VERIFIED 2026-12-01 against
 *   this machine's installed CLI — see {@link _parseAgyModelsOutput}).
 * @param {object} [deps] - `runAgyModels(args): Promise<string>` (seam;
 *   defaults to spawning the real `agy` binary), `now`, `forceRefresh`.
 * @returns {Promise<{models: Array<{id: string, label: string}>, readAt: string, source: string}|{unavailable: true, reason: string}>}
 */
async function readAgyModelsCli(rosterConfig, deps = {}) {
  const command = (rosterConfig && rosterConfig.command) || 'agy';
  const args = (rosterConfig && Array.isArray(rosterConfig.args)) ? rosterConfig.args : ['models'];
  const run = deps.runAgyModels || ((a) => _execFileAsync(command, a));
  const now = (deps.now || Date.now)();
  const key = `${command} ${args.join(' ')}`;
  const cached = _agyModelsCache.get(key);
  if (!deps.forceRefresh && cached && now - cached.at < AGY_MODELS_CACHE_TTL_MS) return cached.value;

  let stdout;
  try {
    stdout = await run(args);
  } catch (err) {
    const value = { unavailable: true, reason: `the installed Antigravity CLI's model list could not be read: ${err.message}` };
    _agyModelsCache.set(key, { at: now, value });
    return value;
  }
  const models = _parseAgyModelsOutput(stdout);
  const value = models.length > 0
    ? { models, readAt: new Date(now).toISOString(), source: 'agy-models-cli' }
    : { unavailable: true, reason: 'the installed Antigravity CLI\'s model list did not contain anything TangleClaw recognises' };
  _agyModelsCache.set(key, { at: now, value });
  return value;
}

/**
 * Async roster readers (#3440) — the subprocess/network-call counterpart to
 * {@link ROSTER_READERS}, for a `models.roster.source` that `roster()`
 * itself refuses with `unavailable` (see its own doc comment): running one
 * of these synchronously would block the event loop for however long the
 * subprocess takes, on every request, including ones that never opted into
 * the display cache. Call {@link asyncRoster} for a profile naming one.
 */
const ASYNC_ROSTER_READERS = {
  'agy-models-cli': readAgyModelsCli
};

/**
 * Test-only: empty the `agy models` read cache.
 */
function _clearAgyModelsCache() {
  _agyModelsCache.clear();
}

/**
 * Where each reader's roster lives, so the display cache (below) can key on
 * the file a reader actually reads rather than on the profile that asked —
 * two profiles naming the same reader and file must share one cached read,
 * and the key must still change when `deps` points a test at a different one.
 */
const ROSTER_CACHE_PATHS = {
  'codex-models-cache': _codexModelsCachePath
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
 * on fields beyond which file it opens: `_readCodexModelsCache` answers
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
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader; `display: true` opts into the cache above.
 * @returns {{models: Array<{id: string, label: string}>, readAt: string, source: string}|{unavailable: true, reason: string}}
 */
function roster(engineProfile, deps = {}) {
  const block = _usableBlock(engineProfile);
  if (!block) {
    return { unavailable: true, reason: _blockFault(engineProfile)
      ? 'this engine\'s model settings are invalid'
      : 'this engine offers no model selection' };
  }
  const reader = ROSTER_READERS[block.roster.source];
  if (!reader) {
    // #3440 — a profile naming an ASYNC-only source (`agy-models-cli`): this
    // synchronous entry point cannot run it (see `ROSTER_READERS`'s own doc
    // comment), so it reports unavailable rather than throwing. The caller
    // needs `asyncRoster()` instead.
    return { unavailable: true, reason: 'this engine\'s model roster can only be read asynchronously — call asyncRoster() instead of roster()' };
  }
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
 * Whether confirming `modelId` for this engine REQUIRES {@link asyncRoster}
 * — true only when the model is actually offered and the profile's roster
 * source is async-only (#3440, PRR-A/PRR-B R-Gate BLOCKING 1). A
 * synchronous caller that cannot await (a preflight gate, a launch-time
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
 * @returns {boolean}
 */
function needsAsyncConfirmation(engineProfile, modelId) {
  if (!isWellFormedModelId(modelId)) return false;
  const block = _usableBlock(engineProfile);
  if (!block || !block.offered.includes(modelId)) return false;
  return Object.prototype.hasOwnProperty.call(ASYNC_ROSTER_READERS, block.roster.source)
    && !Object.prototype.hasOwnProperty.call(ROSTER_READERS, block.roster.source);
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
  if (!block) {
    return { unavailable: true, reason: _blockFault(engineProfile)
      ? 'this engine\'s model settings are invalid'
      : 'this engine offers no model selection' };
  }
  const reader = ASYNC_ROSTER_READERS[block.roster.source];
  if (!reader) {
    return { unavailable: true, reason: 'this engine\'s model roster is read synchronously — call roster() instead of asyncRoster()' };
  }
  return reader(block.roster, deps);
}

/**
 * Either {@link roster} or {@link asyncRoster}, whichever the profile's
 * roster source actually needs — the one place that decision is made, so
 * {@link offeredWithAvailabilityAsync}/{@link checkSelectionAsync} (the only
 * callers that must work uniformly for ANY engine, not just Antigravity's)
 * never duplicate the sync/async dispatch logic {@link roster}/
 * {@link asyncRoster} already own.
 * @param {object|null} engineProfile
 * @param {object} [deps]
 * @returns {Promise<{models: Array<{id: string, label: string}>, readAt: string, source: string}|{unavailable: true, reason: string}>}
 */
async function _rosterEither(engineProfile, deps) {
  const block = _usableBlock(engineProfile);
  if (block && Object.prototype.hasOwnProperty.call(ROSTER_READERS, block.roster.source)) {
    return roster(engineProfile, deps);
  }
  return asyncRoster(engineProfile, deps);
}

/**
 * The models to show for an engine, each with whether it can be selected now.
 *
 * Every offered model is returned, including one that cannot be selected, so a
 * UI can show it as unavailable with the reason instead of leaving the
 * operator to wonder where it went. The engine's `state` comes back with the
 * list for the same reason: an empty list from an engine whose settings are
 * broken must not look like an empty list from one that offers nothing.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {{state: 'none'|'invalid'|'ok', errors: string[], models: Array<{id: string, label: string, available: boolean, reason: (string|null)}>}}
 *   `models` is empty unless `state` is `ok`; `errors` is empty unless it is `invalid`.
 */
function offeredWithAvailability(engineProfile, deps = {}) {
  const standing = selectionState(engineProfile);
  if (standing.state !== 'ok') return { state: standing.state, errors: standing.errors || [], models: [] };
  const block = _usableBlock(engineProfile);
  const read = roster(engineProfile, deps);
  const listed = new Map(read.unavailable ? [] : read.models.map((m) => [m.id, m.label]));
  const models = block.offered.map((id) => {
    if (read.unavailable) return { id, label: id, available: false, reason: `Cannot be confirmed: ${read.reason}.` };
    if (!listed.has(id)) {
      return { id, label: id, available: false, reason: `The installed ${_engineName(engineProfile)} CLI does not list this model for this account.` };
    }
    return { id, label: listed.get(id), available: true, reason: null };
  });
  return { state: 'ok', errors: [], models };
}

/**
 * Async mirror of {@link offeredWithAvailability} (#3440), for a caller that
 * does not know in advance whether this engine's roster source is sync or
 * async (uses {@link _rosterEither} rather than `roster()` directly, so it
 * answers correctly for every engine, not only Antigravity's).
 * @param {object|null} engineProfile - Engine profile.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {Promise<{state: 'none'|'invalid'|'ok', errors: string[], models: Array<{id: string, label: string, available: boolean, reason: (string|null)}>}>}
 */
async function offeredWithAvailabilityAsync(engineProfile, deps = {}) {
  const standing = selectionState(engineProfile);
  if (standing.state !== 'ok') return { state: standing.state, errors: standing.errors || [], models: [] };
  const block = _usableBlock(engineProfile);
  const read = await _rosterEither(engineProfile, deps);
  const listed = new Map(read.unavailable ? [] : read.models.map((m) => [m.id, m.label]));
  const models = block.offered.map((id) => {
    if (read.unavailable) return { id, label: id, available: false, reason: `Cannot be confirmed: ${read.reason}.` };
    if (!listed.has(id)) {
      return { id, label: id, available: false, reason: `The installed ${_engineName(engineProfile)} CLI does not list this model for this account.` };
    }
    return { id, label: listed.get(id), available: true, reason: null };
  });
  return { state: 'ok', errors: [], models };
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
 * - `MODEL_NOT_OFFERED` — not on this engine's allowlist; this is also what a
 *   model belonging to a different engine gets.
 * - `ROSTER_UNAVAILABLE` — the CLI's roster could not be read, so nothing can
 *   be confirmed.
 * - `MODEL_UNAVAILABLE` — offered, and the installed CLI does not list it.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {*} modelId - The model being selected.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {{ok: true}|{ok: false, code: string, reason: string}}
 */
function checkSelection(engineProfile, modelId, deps = {}) {
  const refuse = (code, reason) => ({ ok: false, code, reason });
  if (!isWellFormedModelId(modelId)) {
    return refuse('MODEL_MALFORMED', 'a model id is letters, digits, dots, hyphens and underscores, starting with a letter or digit');
  }
  const name = _engineName(engineProfile);
  const block = _usableBlock(engineProfile);
  if (!block) {
    const fault = _blockFault(engineProfile);
    return fault
      ? refuse('MODELS_BLOCK_INVALID', `${name}'s model settings are invalid, so no model can be selected for it: ${fault.join('; ')}`)
      : refuse('ENGINE_HAS_NO_MODELS', `${name} offers no model selection`);
  }
  if (!block.offered.includes(modelId)) {
    return refuse('MODEL_NOT_OFFERED', `"${modelId}" is not a model offered for ${name} (offered: ${block.offered.join(', ')})`);
  }
  const read = roster(engineProfile, deps);
  if (read.unavailable) {
    return refuse('ROSTER_UNAVAILABLE', `"${modelId}" cannot be confirmed for ${name}: ${read.reason}`);
  }
  if (!read.models.some((m) => m.id === modelId)) {
    return refuse('MODEL_UNAVAILABLE', `the installed ${name} CLI does not list "${modelId}" for this account`);
  }
  return { ok: true };
}

/**
 * Async mirror of {@link checkSelection} (#3440) — identical codes and
 * ordering, using {@link _rosterEither} so it answers correctly whether
 * this engine's roster is sync or async.
 *
 * Forces a fresh roster read (#3440 PRR-B R2 BLOCKING 1): this is the
 * consequential confirmation every launch/switch/recovery path calls right
 * before acting on a specific model, so it must never answer from
 * `readAgyModelsCli`'s own `AGY_MODELS_CACHE_TTL_MS` (5 minute) cache — a
 * model dropped from the live roster inside that window would otherwise
 * still read as confirmed. Centralized here rather than left to each
 * caller to remember, since every caller this answers for
 * (`launchSession`, `validateSwitchTarget`, `attemptModelRetirementRecovery`
 * via `switchSessionModel`, `enrichProject`, `ensureAdvisorSession`) is
 * exactly this "about to act on it" case. Display/listing
 * (`offeredWithAvailabilityAsync`) is deliberately NOT forced — a
 * few-minutes-stale list for a UI dropdown is an acceptable, intentional
 * trade against re-shelling out to the CLI on every render.
 * @param {object|null} engineProfile - Engine profile.
 * @param {*} modelId - The model being selected.
 * @param {object} [deps] - Seams passed to the reader.
 * @returns {Promise<{ok: true}|{ok: false, code: string, reason: string}>}
 */
async function checkSelectionAsync(engineProfile, modelId, deps = {}) {
  const refuse = (code, reason) => ({ ok: false, code, reason });
  if (!isWellFormedModelId(modelId)) {
    return refuse('MODEL_MALFORMED', 'a model id is letters, digits, dots, hyphens and underscores, starting with a letter or digit');
  }
  const name = _engineName(engineProfile);
  const block = _usableBlock(engineProfile);
  if (!block) {
    const fault = _blockFault(engineProfile);
    return fault
      ? refuse('MODELS_BLOCK_INVALID', `${name}'s model settings are invalid, so no model can be selected for it: ${fault.join('; ')}`)
      : refuse('ENGINE_HAS_NO_MODELS', `${name} offers no model selection`);
  }
  if (!block.offered.includes(modelId)) {
    return refuse('MODEL_NOT_OFFERED', `"${modelId}" is not a model offered for ${name} (offered: ${block.offered.join(', ')})`);
  }
  const read = await _rosterEither(engineProfile, { ...deps, forceRefresh: true });
  if (read.unavailable) {
    return refuse('ROSTER_UNAVAILABLE', `"${modelId}" cannot be confirmed for ${name}: ${read.reason}`);
  }
  if (!read.models.some((m) => m.id === modelId)) {
    return refuse('MODEL_UNAVAILABLE', `the installed ${name} CLI does not list "${modelId}" for this account`);
  }
  return { ok: true };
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
// engines. Codex is the one exception that makes `perModel` necessary: its
// own `models_cache.json` (the exact file `_readCodexModelsCache` above
// already reads for the model axis) states a DIFFERENT set of reasoning
// levels per model, not one fixed set for the engine, so an effort block
// that needs that must read the same roster the model axis does rather than
// declare its own `offered` list.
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
  if (effort.perModel !== true) {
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
 * For a `perModel` engine (Codex), the levels come from the SAME roster read
 * the model axis uses (`roster()` above), keyed to one specific model — an
 * effort level means nothing apart from the model it would apply to, so
 * `modelId` is required to get anything back for one. For every other
 * engine, the block's own `offered` list is the complete, static answer: an
 * effort level is not account-gated, so there is nothing further to confirm
 * against an installed CLI.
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
  if (block.perModel !== true) {
    return {
      state: 'ok', errors: [], perModel: false, defaultLevel: null,
      levels: block.offered.map((id) => ({ id, label: id, available: true, reason: null }))
    };
  }
  if (!modelId) {
    return { state: 'ok', errors: [], perModel: true, levels: [], defaultLevel: null };
  }
  const read = roster(engineProfile, deps);
  if (read.unavailable) {
    return { state: 'ok', errors: [], perModel: true, levels: [], defaultLevel: null };
  }
  const entry = read.models.find((m) => m.id === modelId);
  if (!entry || !Array.isArray(entry.effortLevels) || entry.effortLevels.length === 0) {
    return { state: 'ok', errors: [], perModel: true, levels: [], defaultLevel: null };
  }
  return {
    state: 'ok', errors: [], perModel: true,
    defaultLevel: entry.defaultEffortLevel || null,
    levels: entry.effortLevels.map((id) => ({ id, label: id, available: true, reason: null }))
  };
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
 *   model was given to check against.
 * - `ROSTER_UNAVAILABLE` — (perModel only) the CLI's model roster, which
 *   carries the effort levels, could not be read.
 * - `MODEL_NOT_FOUND` — (perModel only) the given model is not in that roster.
 * - `EFFORT_NOT_OFFERED` — not offered for this engine/model.
 *
 * @param {object|null} engineProfile - Engine profile.
 * @param {string|null} modelId - The model the effort would apply to; required when the block is `perModel`.
 * @param {*} effortId - The effort level being selected.
 * @param {object} [deps] - Seams passed to the roster reader.
 * @returns {{ok: true}|{ok: false, code: string, reason: string}}
 */
function checkEffortSelection(engineProfile, modelId, effortId, deps = {}) {
  const refuse = (code, reason) => ({ ok: false, code, reason });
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
  if (block.perModel !== true) {
    if (!block.offered.includes(effortId)) {
      return refuse('EFFORT_NOT_OFFERED', `"${effortId}" is not an effort level offered for ${name} (offered: ${block.offered.join(', ')})`);
    }
    return { ok: true };
  }
  if (!modelId) {
    return refuse('EFFORT_NEEDS_MODEL', `${name}'s effort levels depend on the selected model — select a model first`);
  }
  const read = roster(engineProfile, deps);
  if (read.unavailable) {
    return refuse('ROSTER_UNAVAILABLE', `"${effortId}" cannot be confirmed for ${name}'s model "${modelId}": ${read.reason}`);
  }
  const entry = read.models.find((m) => m.id === modelId);
  if (!entry) {
    return refuse('MODEL_NOT_FOUND', `the installed ${name} CLI does not list model "${modelId}", so its effort levels cannot be confirmed`);
  }
  if (!Array.isArray(entry.effortLevels) || !entry.effortLevels.includes(effortId)) {
    return refuse('EFFORT_NOT_OFFERED', `"${effortId}" is not an effort level offered for ${name}'s model "${modelId}"`
      + (Array.isArray(entry.effortLevels) && entry.effortLevels.length ? ` (offered: ${entry.effortLevels.join(', ')})` : ''));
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
  checkSelection,
  checkSelectionAsync,
  modelArgv,
  EFFORT_ID,
  isWellFormedEffortId,
  validateEffortBlock,
  effortSelectionState,
  offeredEffortsWithAvailability,
  checkEffortSelection,
  effortArgv,
  DEFAULT_TIERS,
  validateDefaultsBlock,
  defaultModelFor,
  validateMigrationsBlock,
  resolveModelMigration,
  resolveModelRetirementForLaunch,
  _internals: {
    ROSTER_READERS, ASYNC_ROSTER_READERS, FUTURE_SKEW_MS, _codexModelsCachePath, _readCodexModelsCache, _readStaticRoster,
    readAgyModelsCli, _parseAgyModelsOutput, AGY_MODELS_CACHE_TTL_MS, _clearAgyModelsCache,
    DISPLAY_CACHE_TTL_MS, _clearDisplayCache
  }
};
