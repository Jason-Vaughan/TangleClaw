#!/usr/bin/env node
'use strict';

/**
 * Model-catalog audit (#3442): a repeatable, read-only report of how this
 * install's engine model data has drifted from a vendor's live roster, from
 * this machine's own synced engine profiles, and from stale Claude Code
 * model ids left in `public/` or stored project config -- the thing that
 * lets a vendor rotation (a model renamed or sunset) break a fleet silently
 * instead of surfacing before it does.
 *
 * Run with `node scripts/audit-engine-models.js` (add `--json` for a
 * machine-readable report). Report-only, like scripts/audit-dead-exports.js
 * and its siblings: nothing here exits non-zero or writes anything. The CI
 * gate built on top of this audit is test/model-catalog-integrity.test.js.
 *
 * Five buckets, #3442's own taxonomy:
 *   NEW                    - a vendor's live roster lists a model this
 *                            repo's data/engines/<id>.json does not name
 *                            yet, AND that id is not one the same
 *                            profile's own `migrations` declares retired
 *                            (that case is MIGRATION_CONFLICT instead).
 *                            Nothing is broken by it: the pickers show the
 *                            CLI's own list since #4265, and `offered` is
 *                            what they show when that cannot be read.
 *   RETIRED                - two deterministic, repo-only sources, never a
 *                            live probe: (a) a model id a profile's own
 *                            `migrations` block declares retired, still
 *                            present in that profile's `offered`, `defaults`,
 *                            or a tracked model-bearing UI array (see
 *                            `MODEL_BEARING_SURFACES`) -- this is the
 *                            CI-gated half, vacuous until a profile
 *                            populates a real `migrations` entry; (b) an
 *                            offered id a vendor's LIVE roster no longer
 *                            lists -- probe-dependent (never asserted from a
 *                            probe that could not run -- see
 *                            "Probe-dependent" below). EXCEPT Codex: its
 *                            cache is this one account's own roster, never a
 *                            vendor-wide fact, so an offered id simply absent
 *                            from it NEVER emits RETIRED at all -- not even
 *                            hedged. Codex can still contribute NEW (a
 *                            PRESENT live entry) or (a) above (a declared
 *                            `migrations` entry), just never a RETIRED built
 *                            from mere absence.
 *   MIGRATION_CONFLICT      - a profile's own `migrations` declares an id
 *                            retired, but a LIVE roster still lists it --
 *                            surfaced distinctly rather than as NEW, because
 *                            re-adding it to `offered` on a live roster's
 *                            say-so would silently undo a retirement nobody
 *                            has actually confirmed is wrong.
 *   LEGACY_CLAUDE_VARIANTS  - a claude-* id hardcoded in public/, this
 *                            project's own .tangleclaw/project.json, or a
 *                            TangleClaw-managed project's stored config,
 *                            that is not in data/engines/claude.json's
 *                            current `offered` list. Tracked separately
 *                            from RETIRED because it is never
 *                            vendor-confirmed -- only "this repo moved on
 *                            and something didn't follow". Swept by shape
 *                            (any claude-*-looking id) across all of
 *                            `public/`, unlike RETIRED's narrow, named,
 *                            justified inventory -- a deliberately
 *                            different, wider net for a different question.
 *   ENGINE_DRIFT            - a repo-tracked data/engines/<id>.json and this
 *                            machine's synced ~/.tangleclaw/engines/<id>.json
 *                            disagree (expected while an engine-profile car
 *                            is in flight; reported as fact, not alarm).
 *
 * Probe-dependent: NEW and live-roster RETIRED need a live CLI or its cache
 * file. Every probe here is best-effort and fails OPEN to "skipped", never
 * to a false RETIRED/NEW -- a CLI not installed on this machine, never yet
 * run, or (Codex) stale/future-dated/malformed past its own freshness
 * window, says nothing about whether a model is actually retired.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { baseDir: tangleclawBaseDir } = require('../lib/tangleclaw-home');

const REPO_ROOT = path.join(__dirname, '..');
const DEFAULT_REPO_ENGINES_DIR = path.join(REPO_ROOT, 'data', 'engines');
const DEFAULT_PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const DEFAULT_PROJECT_CONFIG_PATH = path.join(REPO_ROOT, '.tangleclaw', 'project.json');

/**
 * A Claude *model* id, as the vendor actually shapes one: a known tier
 * (`sonnet`/`opus`/`haiku`/`fable`) followed by one or more version
 * segments that each start with a digit (`-5`, `-5-5`, `-4-5-20251001`).
 * Deliberately narrower than "any claude-prefixed token": a named
 * engine-variant profile id (`claude-sonnet-reviewer`) or a config-format
 * generator id (`claude-md`) also starts with `claude-` but its tail is
 * never version-shaped, so this never matches it -- no exclusion list, and
 * so no dependency on which profiles happen to exist on whichever machine
 * runs this scan, is needed to tell the two apart.
 */
const CLAUDE_ID_TOKEN = /\bclaude-(?:sonnet|opus|haiku|fable)(?:-[0-9][a-z0-9.]*)+\b/g;

/** Which binary each engine's CLI is detected by (mirrors data/engines/<id>.json's `detection.target`). */
const ENGINE_BINARIES = { claude: 'claude', grok: 'grok', antigravity: 'agy', codex: 'codex', ollama: 'ollama' };

/**
 * Where this machine keeps its synced copy of every engine profile.
 * @param {object} [deps] - Seam: `tangleclawBaseDir`.
 * @returns {string}
 */
function localEnginesDir(deps = {}) {
  const base = deps.tangleclawBaseDir || tangleclawBaseDir;
  return path.join(base(), 'engines');
}

/**
 * Parse a JSON file, never throwing.
 * @param {string} filePath - File to read.
 * @param {object} [deps] - Seam: `readFileSync`.
 * @returns {{value: (object|null), error: (Error|null)}}
 */
function readJsonSafe(filePath, deps = {}) {
  const readFile = deps.readFileSync || fs.readFileSync;
  try {
    return { value: JSON.parse(readFile(filePath, 'utf8')), error: null };
  } catch (err) {
    return { value: null, error: err };
  }
}

/**
 * Why a CLI's cache could not be read, without the error's own words: a parse
 * error can quote the file, and Grok's holds a key beside every model.
 * @param {Error|null} error - From {@link readJsonSafe}.
 * @returns {string}
 */
function cacheFault(error) {
  if (!error) return 'could not read models_cache.json: unrecognised shape';
  return `could not read models_cache.json: ${error instanceof SyntaxError ? 'not valid JSON' : error.code || 'unreadable'}`;
}

/**
 * Record one source this audit could not read, without breaking its
 * report-only always-exit-0 contract (PRR-B R-Gate A682-3442-R2 round 2,
 * W1). A no-op when the caller passed no `deps.diagnostics` array --
 * `computeFindings` always passes one, threaded through every sub-call, so
 * a repo/public enumeration or read failure anywhere ends up in the final
 * report's `probesSkipped` instead of an uncaught throw or silent loss.
 * @param {object} deps - The deps object a caller may carry `diagnostics` on.
 * @param {string} detail - What could not be read, and why.
 */
function recordSkippedSource(deps, detail) {
  if (deps && Array.isArray(deps.diagnostics)) deps.diagnostics.push(detail);
}

/**
 * Every `<id>.json` engine profile in a directory, keyed by id. A file that
 * fails to parse is skipped (not a crash): an audit tool that cannot start
 * because one profile is mid-edit would be worse than one that reports on
 * the rest.
 * @param {string} dir - Directory of `<id>.json` profiles.
 * @param {object} [deps] - Seams: `existsSync`, `readdirSync`, `readFileSync`.
 * @returns {Object<string, object>}
 */
function listEngineProfiles(dir, deps = {}) {
  const readdir = deps.readdirSync || fs.readdirSync;
  const existsSync = deps.existsSync || fs.existsSync;
  if (!existsSync(dir)) return {};
  let names;
  try {
    names = readdir(dir);
  } catch (err) {
    recordSkippedSource(deps, `could not list ${dir}: ${err.message}`);
    return {};
  }
  const out = {};
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    const { value, error } = readJsonSafe(filePath, deps);
    if (value) {
      out[name.slice(0, -5)] = value;
    } else if (error) {
      // PRR R-Gate A682-3442-R4: a malformed or unreadable profile must not just vanish --
      // every caller comparing against "every profile" (ENGINE_DRIFT, the retired-id gate,
      // the known-profile-id exclusion sets) would otherwise silently reason from an
      // incomplete set with nothing to say so.
      recordSkippedSource(deps, `could not read ${filePath}: ${error.message}`);
    }
  }
  return out;
}

/**
 * Every repo-tracked engine-profile id (`data/engines/*.json`) -- never
 * this machine's local `~/.tangleclaw/engines/`, whose contents are
 * whatever a given machine's operator happened to create (a named variant
 * profile, say) and so differ runner to runner. `CLAUDE_ID_TOKEN` already
 * excludes named variant ids and generator ids by shape; this is a second,
 * deliberately repo-only layer for a REPO-TRACKED id that ever collides
 * with that shape, kept portable on purpose.
 * @param {object} [deps] - Seams forwarded to `listEngineProfiles`.
 * @returns {Set<string>}
 */
function knownEngineProfileIds(deps = {}) {
  return new Set(Object.keys(listEngineProfiles(deps.dataEnginesDir || DEFAULT_REPO_ENGINES_DIR, deps)));
}

/**
 * Every `configFormat.generator` id a repo-tracked engine profile declares
 * (e.g. `claude-md`). Repo-tracked only, for the same portability reason as
 * `knownEngineProfileIds`.
 * @param {object} [deps] - Seams forwarded to `listEngineProfiles`.
 * @returns {Set<string>}
 */
function knownGeneratorIds(deps = {}) {
  const repo = listEngineProfiles(deps.dataEnginesDir || DEFAULT_REPO_ENGINES_DIR, deps);
  const ids = new Set();
  for (const profile of Object.values(repo)) {
    const generator = profile.configFormat && profile.configFormat.generator;
    if (typeof generator === 'string' && generator) ids.add(generator);
  }
  return ids;
}

/**
 * `data/engines/claude.json`'s current `models.offered` list.
 * @param {object} [deps] - Seams forwarded to `listEngineProfiles`.
 * @returns {Set<string>}
 */
function currentClaudeOffered(deps = {}) {
  const repo = listEngineProfiles(deps.dataEnginesDir || DEFAULT_REPO_ENGINES_DIR, deps);
  const claude = repo.claude || {};
  return new Set((claude.models && claude.models.offered) || []);
}

/**
 * Where a repo-tracked engine profile and this machine's synced copy
 * disagree -- the whole profile, not only its `models` block, because a
 * profile's `defaults`/`migrations` fields are exactly what an in-flight
 * engine-profile car changes first (#3458). An engine this machine has
 * never synced locally is not a finding: nothing to compare yet.
 * @param {object} [deps] - Seams: `dataEnginesDir`, `localEnginesDir`, fs reads.
 * @returns {Array<{engine: string, kind: 'ENGINE_DRIFT', detail: string}>}
 */
function findEngineDrift(deps = {}) {
  const repo = listEngineProfiles(deps.dataEnginesDir || DEFAULT_REPO_ENGINES_DIR, deps);
  const local = listEngineProfiles(deps.localEnginesDir || localEnginesDir(deps), deps);
  const findings = [];
  for (const id of Object.keys(repo).sort()) {
    if (!(id in local)) continue;
    if (JSON.stringify(repo[id]) === JSON.stringify(local[id])) continue;
    const keys = new Set([...Object.keys(repo[id]), ...Object.keys(local[id])]);
    const changed = [...keys].filter((key) => JSON.stringify(repo[id][key]) !== JSON.stringify(local[id][key])).sort();
    findings.push({
      engine: id,
      kind: 'ENGINE_DRIFT',
      detail: `data/engines/${id}.json and ~/.tangleclaw/engines/${id}.json disagree on: ${changed.join(', ')}`
    });
  }
  return findings;
}

/**
 * Whether a CLI binary resolves on PATH, without blocking longer than a
 * detection probe should.
 * @param {string} bin - Binary name.
 * @param {object} [deps] - Seam: `execFileSync`.
 * @returns {boolean}
 */
function isInstalled(bin, deps = {}) {
  const exec = deps.execFileSync || execFileSync;
  try {
    exec(process.platform === 'win32' ? 'where' : 'which', [bin], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Presence of every model-bearing CLI this audit knows about. Informational
 * only -- absence is reported, never treated as RETIRED.
 * @param {object} [deps] - Seam: `execFileSync`.
 * @returns {Object<string, {bin: string, installed: boolean}>}
 */
function probeInstalledClis(deps = {}) {
  const out = {};
  for (const [engine, bin] of Object.entries(ENGINE_BINARIES)) {
    out[engine] = { bin, installed: isInstalled(bin, deps) };
  }
  return out;
}

/**
 * How far ahead of this machine's clock Codex's cache's `fetched_at` may be
 * and still be believed -- mirrors `lib/engine-models.js`'s `FUTURE_SKEW_MS`
 * (clocks drift by seconds; a timestamp further in the future than this was
 * not fetched when it claims, so its age is unknown).
 */
const CODEX_CACHE_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** `data/engines/codex.json`'s own `models.roster.maxAgeHours`, used when `deps.maxAgeHours` is not supplied. */
const DEFAULT_CODEX_CACHE_MAX_AGE_HOURS = 168;

/**
 * Codex's own model cache (`~/.codex/models_cache.json`, or `$CODEX_HOME`).
 *
 * Enforces the SAME freshness contract `lib/engine-models.js`'s production
 * reader does (PRR-B R-Gate A), not a looser one: a stale, future-dated or
 * malformed cache is `unavailable`, never trusted as "this account's
 * current roster". An audit tool has MORE reason to enforce this than the
 * production path, not less -- a stale cache's absence of an id is exactly
 * what would otherwise read as a false RETIRED finding. Separately, even a
 * FRESH read is this ONE account's own roster, never a vendor-wide fact
 * (`findRosterDrift` hedges any RETIRED it builds from this reader
 * accordingly, rather than reporting it with the same confidence as a
 * roster command that is not account-scoped).
 * @param {object} [deps] - Seams: `env`, `homedir`, `codexCachePath`, `now`, `maxAgeHours`, fs reads.
 * @returns {{unavailable: true, reason: string}|{unavailable: false, models: Array<{id: string, label: string, hidden: boolean}>}}
 */
function readCodexCache(deps = {}) {
  const env = deps.env || process.env;
  const home = env.CODEX_HOME || path.join((deps.homedir || os.homedir)(), '.codex');
  const file = deps.codexCachePath || path.join(home, 'models_cache.json');
  const { value, error } = readJsonSafe(file, deps);
  if (!value || !Array.isArray(value.models)) {
    return {
      unavailable: true,
      reason: error && error.code === 'ENOENT'
        ? 'no models_cache.json on this machine yet (start Codex once to create it)'
        : cacheFault(error)
    };
  }
  const fetchedAt = Date.parse(value.fetched_at);
  if (!Number.isFinite(fetchedAt)) {
    return { unavailable: true, reason: 'models_cache.json does not say when it was fetched (missing or malformed fetched_at)' };
  }
  const now = (deps.now || Date.now)();
  if (fetchedAt - now > CODEX_CACHE_FUTURE_SKEW_MS) {
    return { unavailable: true, reason: 'models_cache.json is dated in the future, so its age cannot be trusted (check this machine\'s clock, then run Codex once)' };
  }
  const maxAgeHours = Number.isFinite(deps.maxAgeHours) ? deps.maxAgeHours : DEFAULT_CODEX_CACHE_MAX_AGE_HOURS;
  const ageHours = (now - fetchedAt) / 3600000;
  if (ageHours > maxAgeHours) {
    return {
      unavailable: true,
      reason: `models_cache.json was last fetched ${Math.floor(ageHours / 24)} day(s) ago, past the ${maxAgeHours}h freshness window (run Codex once to refresh it)`
    };
  }
  return {
    unavailable: false,
    models: value.models
      .filter((m) => m && typeof m.slug === 'string' && m.slug)
      .map((m) => ({ id: m.slug, label: m.display_name || m.slug, hidden: m.visibility === 'hide' }))
  };
}

/**
 * Grok's own model cache (`~/.grok/models_cache.json`, or `$GROK_HOME`).
 * @param {object} [deps] - Seams: `env`, `homedir`, `grokCachePath`, fs reads.
 * @returns {{unavailable: true, reason: string}|{unavailable: false, models: Array<{id: string, label: string, hidden: boolean}>}}
 */
function readGrokCache(deps = {}) {
  const env = deps.env || process.env;
  const home = env.GROK_HOME || path.join((deps.homedir || os.homedir)(), '.grok');
  const file = deps.grokCachePath || path.join(home, 'models_cache.json');
  const { value, error } = readJsonSafe(file, deps);
  if (!value || typeof value.models !== 'object' || value.models === null) {
    return {
      unavailable: true,
      reason: error && error.code === 'ENOENT'
        ? 'no models_cache.json on this machine yet (run grok once to create it)'
        : cacheFault(error)
    };
  }
  return {
    unavailable: false,
    models: Object.values(value.models)
      .map((m) => m && m.info)
      .filter((info) => info && typeof info.id === 'string' && info.id)
      .map((info) => ({ id: info.id, label: info.name || info.id, hidden: info.hidden === true }))
  };
}

/**
 * Antigravity's live roster: `agy models`, tab-separated `id\tlabel` lines.
 * No cache-file equivalent exists for Antigravity on this machine, so this
 * reader always runs the CLI live; a failure (not installed, no network, no
 * account) is reported as a skip, never as "nothing retired".
 * @param {object} [deps] - Seam: `execFileSync`.
 * @returns {{unavailable: true, reason: string}|{unavailable: false, models: Array<{id: string, label: string, hidden: boolean}>}}
 */
function readAntigravityRoster(deps = {}) {
  const exec = deps.execFileSync || execFileSync;
  let out;
  try {
    out = exec('agy', ['models'], { timeout: 20000, encoding: 'utf8' });
  } catch (err) {
    return { unavailable: true, reason: `could not run "agy models": ${err.message}` };
  }
  const models = out.split('\n')
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length >= 2 && parts[0].trim())
    .map(([id, label]) => ({ id: id.trim(), label: label.trim(), hidden: false }));
  if (models.length === 0) return { unavailable: true, reason: '"agy models" returned no parseable id/label rows' };
  return { unavailable: false, models };
}

/** Live-roster readers this audit knows how to run, keyed by engine id. */
const LIVE_ROSTER_READERS = { codex: readCodexCache, grok: readGrokCache, antigravity: readAntigravityRoster };

/**
 * NEW (a live roster lists an id the repo profile doesn't offer yet) and
 * RETIRED (the repo profile offers an id the live roster no longer lists)
 * for every engine with a live-roster reader. A hidden/internal roster
 * entry (Codex's `visibility: hide`) is never NEW -- it was never meant to
 * be offered. A reader that could not run is reported once as
 * `PROBE_SKIPPED`, not folded into either bucket.
 * @param {object} [deps] - Seams forwarded to `listEngineProfiles` and each reader.
 * @returns {Array<object>}
 */
function findRosterDrift(deps = {}) {
  const repo = listEngineProfiles(deps.dataEnginesDir || DEFAULT_REPO_ENGINES_DIR, deps);
  const findings = [];
  for (const [engine, reader] of Object.entries(LIVE_ROSTER_READERS)) {
    const profile = repo[engine] || {};
    const offered = new Set((profile.models && profile.models.offered) || []);
    const migrations = profile.migrations && typeof profile.migrations === 'object' && !Array.isArray(profile.migrations)
      ? profile.migrations
      : {};
    const readerConfig = profile.models && profile.models.roster && Number.isFinite(profile.models.roster.maxAgeHours)
      ? { ...deps, maxAgeHours: profile.models.roster.maxAgeHours }
      : deps;
    const read = reader(readerConfig);
    if (read.unavailable) {
      findings.push({ engine, kind: 'PROBE_SKIPPED', detail: read.reason });
      continue;
    }
    const liveVisible = read.models.filter((m) => !m.hidden);
    const liveIds = new Set(liveVisible.map((m) => m.id));
    for (const m of liveVisible) {
      if (offered.has(m.id)) continue;
      if (Object.prototype.hasOwnProperty.call(migrations, m.id)) {
        const replaceWith = migrations[m.id] && typeof migrations[m.id].replaceWith === 'string' ? migrations[m.id].replaceWith : null;
        findings.push({
          engine,
          kind: 'MIGRATION_CONFLICT',
          id: m.id,
          label: m.label,
          detail: `data/engines/${engine}.json's own migrations declares "${m.id}" retired`
            + `${replaceWith ? ` (replace with "${replaceWith}")` : ''}, but the live roster still lists it -- `
            + 'reconcile (confirm the retirement actually happened, or correct the migration entry); do not simply re-add it to offered'
        });
        continue;
      }
      findings.push({ engine, kind: 'NEW', id: m.id, label: m.label });
    }
    // Codex's cache is this ONE account's own roster, never a vendor-wide fact (PRR-B R-Gate
    // A682-3442-R2): an offered id simply absent from it is not evidence of anything -- not
    // even a hedged RETIRED. Only a PRESENT live entry (handled above, NEW/MIGRATION_CONFLICT)
    // or a declared `migrations` entry (handled by `findDeclaredRetiredIdsStillPresent`) may
    // ever surface a Codex retirement; absence alone never does.
    if (engine === 'codex') continue;
    for (const id of offered) {
      if (liveIds.has(id)) continue;
      findings.push({ engine, kind: 'RETIRED', id, detail: `offered by data/engines/${engine}.json but not listed by the live roster` });
    }
  }
  return findings;
}

/**
 * `public/*.js`, as `{filename: text}` -- a small shared reader so a
 * retired-id sweep and the Claude-variant sweep agree on what "public/"
 * means without duplicating the directory walk.
 * @param {object} [deps] - Seams: `publicDir`, fs reads.
 * @returns {Object<string, string>}
 */
function readPublicJsFiles(deps = {}) {
  const dir = deps.publicDir || DEFAULT_PUBLIC_DIR;
  const readdir = deps.readdirSync || fs.readdirSync;
  const readFile = deps.readFileSync || fs.readFileSync;
  const existsSync = deps.existsSync || fs.existsSync;
  if (!existsSync(dir)) return {};
  let names;
  try {
    names = readdir(dir);
  } catch (err) {
    recordSkippedSource(deps, `could not list ${dir}: ${err.message}`);
    return {};
  }
  const out = {};
  for (const name of names) {
    if (!name.endsWith('.js')) continue;
    try {
      out[name] = readFile(path.join(dir, name), 'utf8');
    } catch (err) {
      recordSkippedSource(deps, `could not read ${path.join(dir, name)}: ${err.message}`);
    }
  }
  return out;
}

/**
 * The explicit, justified inventory of model-bearing UI/probe/policy
 * surfaces the deterministic retired-id gate checks (PRR-B R-Gate
 * A682-3442-R2: item 4 round 1, "inventory/justify the tracked surfaces
 * without broad docs/test text scanning"; B1 round 2, which added the third
 * entry below after finding a production policy/probe surface the first
 * two missed). Each entry is one file this build independently found
 * hardcoding its OWN live copy of a model id, while building
 * `findLegacyClaudeVariantsInPublic` (a deliberately different, broader,
 * shape-based sweep of all of `public/` for a Claude-prefixed id, kept
 * exactly as it was already reviewed -- this inventory is additive, not a
 * replacement for it):
 *   - `public/ui.js`'s `ADVISOR_MODEL_PRESETS` array -- the Advisor
 *     settings panel's model-id autocomplete presets.
 *   - `public/api-helper.js`'s `ModelPresetList` `<datalist>` -- the SAME
 *     preset list, hand-duplicated as literal `<option value="...">` rows
 *     (confirmed identical content to `ui.js`'s array as of #3442).
 *   - `lib/usage-windows.js`'s `MODEL_TIERS` object (feeds the Builder-model
 *     recommendation policy) and its live Grok usage-probe command's
 *     `--model <id>` flag -- a RESERVED production file this car's scope
 *     does not edit; read-only, exactly like the two `public/` entries.
 * These are the only hardcoded model-id surfaces this repo has today; a new
 * one, if ever found, is a new entry here, not a wider text scan.
 * @type {Array<{path: string, extract: (text: string) => string[]}>}
 */
const MODEL_BEARING_SURFACES = [
  {
    path: 'public/ui.js',
    extract: (text) => {
      const m = text.match(/const\s+ADVISOR_MODEL_PRESETS\s*=\s*\[([^\]]*)\]/);
      if (!m) return [];
      return [...m[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((mm) => mm[1] ?? mm[2]);
    }
  },
  {
    path: 'public/api-helper.js',
    extract: (text) => {
      const m = text.match(/<datalist[^>]*ModelPresetList[^>]*>([\s\S]*?)<\/datalist>/);
      if (!m) return [];
      return [...m[1].matchAll(/<option\s+value="([^"]*)"/g)].map((mm) => mm[1]);
    }
  },
  {
    // lib/usage-windows.js (PRR-B R-Gate A682-3442-R2 round 2, B1): a RESERVED production
    // file this car's scope does not touch -- read-only, exactly like the two public/
    // extractors above, never edited. Two hardcoded surfaces in it: `MODEL_TIERS` (feeds
    // `recommendedPolicy()`'s Builder-model recommendation) and the live Grok usage-probe
    // command's `--model <id>` flag.
    path: 'lib/usage-windows.js',
    extract: (text) => {
      const ids = [];
      const tiers = text.match(/const\s+MODEL_TIERS\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/);
      if (tiers) {
        for (const mm of tiers[1].matchAll(/'([^']*)'|"([^"]*)"/g)) ids.push(mm[1] ?? mm[2]);
      }
      for (const mm of text.matchAll(/--model\s+([A-Za-z0-9][A-Za-z0-9._-]*)/g)) ids.push(mm[1]);
      return ids;
    }
  }
];

/**
 * A model id a repo-tracked profile's own `migrations` block declares
 * retired, found anywhere it should no longer be: that engine's own
 * `models.offered`, a `defaults` value, or a `MODEL_BEARING_SURFACES` entry.
 *
 * Deterministic and repo-only -- unlike `findRosterDrift`'s RETIRED, this
 * needs no live CLI or cache, because the ground truth is the profile's OWN
 * declared retirement, not a live probe. Vacuous while every profile's
 * `migrations` is empty (true on `main` as of #3442: every profile declares
 * `"migrations": {}`), and starts asserting the moment any profile
 * populates one -- the CI gate this enables is real now, not only once a
 * fixture is hand-maintained and can go stale.
 * @param {object} [deps] - Seams: `dataEnginesDir`, `repoRoot`, `diagnostics`, fs reads.
 * @returns {Array<{engine: string, kind: 'RETIRED', id: string, source: string}>}
 */
function findDeclaredRetiredIdsStillPresent(deps = {}) {
  const repo = listEngineProfiles(deps.dataEnginesDir || DEFAULT_REPO_ENGINES_DIR, deps);
  const root = deps.repoRoot || REPO_ROOT;
  const readFile = deps.readFileSync || fs.readFileSync;
  const existsSync = deps.existsSync || fs.existsSync;
  const findings = [];
  for (const [engine, profile] of Object.entries(repo)) {
    const migrations = profile.migrations && typeof profile.migrations === 'object' && !Array.isArray(profile.migrations)
      ? profile.migrations
      : {};
    for (const retiredId of Object.keys(migrations)) {
      const offered = (profile.models && Array.isArray(profile.models.offered)) ? profile.models.offered : [];
      if (offered.includes(retiredId)) {
        findings.push({ engine, kind: 'RETIRED', id: retiredId, source: `data/engines/${engine}.json models.offered` });
      }
      const defaultsValues = profile.defaults && typeof profile.defaults === 'object' ? Object.values(profile.defaults) : [];
      if (defaultsValues.includes(retiredId)) {
        findings.push({ engine, kind: 'RETIRED', id: retiredId, source: `data/engines/${engine}.json defaults` });
      }
      for (const surface of MODEL_BEARING_SURFACES) {
        const filePath = path.join(root, surface.path);
        if (!existsSync(filePath)) continue;
        let text;
        try {
          text = readFile(filePath, 'utf8');
        } catch (err) {
          recordSkippedSource(deps, `could not read ${filePath}: ${err.message}`);
          continue;
        }
        if (surface.extract(text).includes(retiredId)) {
          findings.push({ engine, kind: 'RETIRED', id: retiredId, source: surface.path });
        }
      }
    }
  }
  return findings;
}

/**
 * Every `claude-*`-shaped token in a text that is not currently offered and
 * not a known engine-profile id (a named variant such as
 * `claude-sonnet-reviewer` legitimately starts with `claude-` too).
 * @param {string} text - Text to scan.
 * @param {string} source - Label for where `text` came from, for the finding.
 * @param {Set<string>} excludeIds - Ids that are not findings (offered ∪ known profile ids).
 * @returns {Array<{kind: 'LEGACY_CLAUDE_VARIANTS', id: string, source: string}>}
 */
function scanTextForLegacyClaudeIds(text, source, excludeIds) {
  const findings = [];
  for (const id of new Set(text.match(CLAUDE_ID_TOKEN) || [])) {
    if (!excludeIds.has(id)) findings.push({ kind: 'LEGACY_CLAUDE_VARIANTS', id, source });
  }
  return findings;
}

/**
 * `public/*.js` swept for hardcoded Claude model ids that have fallen
 * behind `data/engines/claude.json`'s current `offered` list.
 * @param {object} [deps] - Seams: `publicDir`, fs reads, forwarded to the offered/known-id lookups.
 * @returns {Array<object>}
 */
function findLegacyClaudeVariantsInPublic(deps = {}) {
  const excludeIds = new Set([...currentClaudeOffered(deps), ...knownEngineProfileIds(deps), ...knownGeneratorIds(deps)]);
  const findings = [];
  for (const [name, text] of Object.entries(readPublicJsFiles(deps))) {
    findings.push(...scanTextForLegacyClaudeIds(text, `public/${name}`, excludeIds));
  }
  return findings;
}

/**
 * One `.tangleclaw/project.json`'s stored model fields (`model`,
 * `evalAuditMode.judgeModel`), checked against the current offered list.
 * Missing or unreadable is not a finding -- a project nobody has launched
 * yet, or one this process cannot reach, says nothing about drift.
 * @param {string} configPath - Path to a `project.json`.
 * @param {string} label - Label for where it came from, for the finding.
 * @param {object} [deps] - Seams forwarded to the offered/known-id lookups and fs reads.
 * @returns {Array<object>}
 */
function findLegacyClaudeVariantsInProjectConfig(configPath, label, deps = {}) {
  const { value } = readJsonSafe(configPath, deps);
  if (!value) return [];
  const excludeIds = new Set([...currentClaudeOffered(deps), ...knownEngineProfileIds(deps), ...knownGeneratorIds(deps)]);
  const candidates = [value.model, value.evalAuditMode && value.evalAuditMode.judgeModel]
    .filter((v) => typeof v === 'string' && v.startsWith('claude-'));
  const findings = [];
  for (const id of candidates) {
    if (!excludeIds.has(id)) findings.push({ kind: 'LEGACY_CLAUDE_VARIANTS', id, source: label });
  }
  return findings;
}

/**
 * Open `tangleclaw.db` genuinely read-only. `node:sqlite`'s `readOnly`
 * option is case-sensitive (PRR-A R-Gate A682-3442-R3 item 1); the
 * lowercase `readonly` this file originally used is silently IGNORED, not
 * an error, so that open was never actually enforcing read-only -- verified
 * empirically: a write through a `{ readonly: true }` connection succeeds,
 * and the identical write through `{ readOnly: true }` is refused with
 * "attempt to write a readonly database". A standalone, named function (not
 * an inline closure) so a regression test can call the REAL default opener
 * directly, not a stand-in for it.
 * @param {string} dbPath - Path to `tangleclaw.db`.
 * @returns {import('node:sqlite').DatabaseSync}
 */
function openTangleclawDbReadOnly(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(dbPath, { readOnly: true });
}

/**
 * Every live TangleClaw project's own stored model selection, read from the
 * real SQLite `projects` table (read-only) and each project's own
 * `.tangleclaw/project.json`. Skips cleanly when no TangleClaw install (or
 * no DB) exists -- a CI container, or a fresh checkout nobody has launched
 * yet, is not a finding.
 * @param {object} [deps] - Seams: `dbPath`, `openDb`, `existsSync`, forwarded reads.
 * @returns {{findings: Array<object>, skipped: (string|null)}}
 */
function findLegacyClaudeVariantsAcrossProjects(deps = {}) {
  const dbPath = deps.dbPath || path.join((deps.tangleclawBaseDir || tangleclawBaseDir)(), 'tangleclaw.db');
  const existsSync = deps.existsSync || fs.existsSync;
  if (!existsSync(dbPath)) return { findings: [], skipped: 'no tangleclaw.db on this machine' };
  const openDb = deps.openDb || openTangleclawDbReadOnly;
  let db;
  try {
    db = openDb(dbPath);
  } catch (err) {
    return { findings: [], skipped: `could not open tangleclaw.db: ${err.message}` };
  }
  let rows;
  try {
    rows = db.prepare('SELECT name, path FROM projects WHERE archived = 0').all();
  } catch (err) {
    return { findings: [], skipped: `could not read the projects table: ${err.message}` };
  } finally {
    db.close();
  }
  const findings = [];
  for (const row of rows) {
    const configPath = path.join(row.path, '.tangleclaw', 'project.json');
    findings.push(...findLegacyClaudeVariantsInProjectConfig(configPath, `${row.name} (.tangleclaw/project.json)`, deps));
  }
  return { findings, skipped: null };
}

/**
 * The complete `LEGACY_CLAUDE_VARIANTS` bucket: `public/`, this project's
 * own config, and every other live TangleClaw project's config, deduped.
 * @param {object} [deps] - Seams forwarded to each source.
 * @returns {{findings: Array<object>, skipped: (string|null)}}
 */
function findLegacyClaudeVariants(deps = {}) {
  const inPublic = findLegacyClaudeVariantsInPublic(deps);
  const inThisProject = findLegacyClaudeVariantsInProjectConfig(
    deps.projectConfigPath || DEFAULT_PROJECT_CONFIG_PATH, '.tangleclaw/project.json', deps
  );
  const acrossProjects = findLegacyClaudeVariantsAcrossProjects(deps);
  const seen = new Set();
  const findings = [...inPublic, ...inThisProject, ...acrossProjects.findings].filter((f) => {
    const key = `${f.source}\n${f.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { findings, skipped: acrossProjects.skipped };
}

/**
 * The full audit: every bucket, plus which CLI probes ran and which were
 * skipped and why.
 * @param {object} [deps] - Seams forwarded to every finder; `now` for the timestamp.
 * @returns {object}
 */
function computeFindings(deps = {}) {
  // Shared across every sub-call below, so a repo/public enumeration or read failure
  // anywhere surfaces in `probesSkipped` instead of an uncaught throw or silent loss
  // (PRR-B R-Gate A682-3442-R2 round 2, W1). `deps.diagnostics`, if the caller already
  // passed one, is respected and appended to rather than replaced.
  const diagnostics = Array.isArray(deps.diagnostics) ? deps.diagnostics : [];
  const withDiagnostics = { ...deps, diagnostics };
  const cliProbes = probeInstalledClis(withDiagnostics);
  const rosterDrift = findRosterDrift(withDiagnostics);
  const declaredRetired = findDeclaredRetiredIdsStillPresent(withDiagnostics);
  const engineDrift = findEngineDrift(withDiagnostics);
  const legacy = findLegacyClaudeVariants(withDiagnostics);
  return {
    generatedAt: new Date((deps.now || Date.now)()).toISOString(),
    cliProbes,
    findings: {
      NEW: rosterDrift.filter((f) => f.kind === 'NEW'),
      RETIRED: [...rosterDrift.filter((f) => f.kind === 'RETIRED'), ...declaredRetired],
      MIGRATION_CONFLICT: rosterDrift.filter((f) => f.kind === 'MIGRATION_CONFLICT'),
      LEGACY_CLAUDE_VARIANTS: legacy.findings,
      ENGINE_DRIFT: engineDrift
    },
    probesSkipped: [
      ...rosterDrift.filter((f) => f.kind === 'PROBE_SKIPPED').map((f) => ({ engine: f.engine, detail: f.detail })),
      ...(legacy.skipped ? [{ engine: null, detail: legacy.skipped }] : []),
      ...diagnostics.map((detail) => ({ engine: null, detail }))
    ]
  };
}

/**
 * Render an audit result as a human-readable report.
 * @param {object} result - `computeFindings`'s return value.
 * @returns {string}
 */
function formatReport(result) {
  const lines = [`Model catalog audit -- ${result.generatedAt}`, ''];
  for (const [bucket, items] of Object.entries(result.findings)) {
    lines.push(`${bucket} (${items.length})`);
    if (items.length === 0) lines.push('  (none)');
    for (const item of items) {
      const bits = [
        item.engine ? `${item.engine}:` : null,
        item.id || null,
        item.label ? `(${item.label})` : null,
        item.source ? `[${item.source}]` : null,
        item.detail ? `-- ${item.detail}` : null
      ].filter(Boolean);
      lines.push(`  ${bits.join(' ')}`);
    }
    lines.push('');
  }
  if (result.probesSkipped.length > 0) {
    lines.push(`Probes skipped (${result.probesSkipped.length}):`);
    for (const p of result.probesSkipped) lines.push(`  ${p.engine ? `${p.engine}: ` : ''}${p.detail}`);
  }
  return lines.join('\n');
}

/**
 * CLI entry point: print the audit as text, or as JSON with `--json`.
 * Always exits 0 -- this is a report, never a gate (the gate is
 * test/model-catalog-integrity.test.js).
 * @param {string[]} [argv] - Arguments after the script name.
 */
function main(argv = process.argv.slice(2)) {
  const result = computeFindings();
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(result, null, 2)}\n` : `${formatReport(result)}\n`);
}

if (require.main === module) main();

module.exports = {
  computeFindings,
  formatReport,
  findEngineDrift,
  findRosterDrift,
  findDeclaredRetiredIdsStillPresent,
  readPublicJsFiles,
  MODEL_BEARING_SURFACES,
  findLegacyClaudeVariants,
  findLegacyClaudeVariantsInPublic,
  findLegacyClaudeVariantsInProjectConfig,
  findLegacyClaudeVariantsAcrossProjects,
  openTangleclawDbReadOnly,
  probeInstalledClis,
  isInstalled,
  readCodexCache,
  readGrokCache,
  readAntigravityRoster,
  currentClaudeOffered,
  knownEngineProfileIds,
  knownGeneratorIds,
  listEngineProfiles,
  localEnginesDir
};
