'use strict';

/**
 * Multi-provider usage & quota window telemetry (#2599).
 *
 * Reads what each coding-engine CLI already wrote to its own local transcript
 * log — Claude Code's per-session JSONL under `~/.claude/projects/*\/*.jsonl`
 * and Codex's rollout JSONL under `~/.codex/sessions/**\/*.jsonl` — and turns
 * per-turn token counts into rolling usage windows an operator (or a fleet
 * coordinator) can read a Builder-lane model policy off of, without either
 * CLI exposing a usage API of its own.
 *
 * Three windows, all derived from the same parsed records:
 *  - **5-hour**: a plain rolling window, `now - 5h` to `now`. No time zone.
 *  - **weekly**: anchored to the provider's reset instant — Thursday 06:00
 *    `America/Los_Angeles` — so it reports what has been spent SINCE THE LAST
 *    RESET, not an arbitrary trailing 7 days. `nextWeeklyResetAt` /
 *    `hoursUntilWeeklyReset` are derived the same way.
 *  - **monthly**: since the start of the current Pacific calendar month.
 *
 * `calibrateUsage` lets an operator correct the picture with the percentage a
 * provider's own dashboard reports (parsed-transcript totals are TOKEN
 * counts, not the provider's own, possibly weighted, quota accounting, so the
 * two can disagree) — stored in-memory by default, or in an injected store for
 * a caller that wants it to survive a restart.
 *
 * `getUsageWindows` composes all of the above into a recommended Builder
 * model-tier policy (#2599's "Conservation" vs. "Use-It-or-Lose-It" windows).
 * It recommends; it never selects one — {@link module:lib/model-switch} is
 * the only thing that actually changes a session's model.
 *
 * The server serves the same with `readUsageWindows`, which has the logs read
 * by a process of its own, {@link module:lib/usage-scan-child}, and answers
 * from the last complete read (#4044).
 *
 * How much is left, for whoever has to compare engines, is `readQuotaHeadroom`:
 * one record per window, for the CLIs here and for every other provider that
 * registers an adapter ({@link module:lib/quota-adapters}).
 *
 * @module lib/usage-windows
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const dirScanner = require('./dir-scanner');
const projectListDelivery = require('./project-list-delivery');
const { createLogger } = require('./logger');
const { registerQuotaAdapter, readQuotaHeadroom, aggregateQuotaPools } = require('./quota-adapters');
const { PROVIDERS, defaultLogDirs, createUsageReader, sumUp, earliestStart, defaultSprintStartMs } = require('./usage-scan-child');

const log = createLogger('usage-windows');

/** The one time zone every reset and calendar boundary here is defined in. */
const TIME_ZONE = 'America/Los_Angeles';

/** Rolling window length, in milliseconds. */
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;

/** The weekly reset's Pacific hour (06:00) and ISO weekday (Thursday = 4 in `Intl`'s Sun=0 scheme). */
const WEEKLY_RESET_HOUR = 6;
const WEEKLY_RESET_WEEKDAY = 4;

/**
 * The Builder model tiers #2599's policy recommends between. Not every
 * engine currently offers these as selectable models ({@link
 * module:lib/engine-models}); this is the tier vocabulary the usage policy
 * reasons in, independent of what is installed.
 */
const MODEL_TIERS = Object.freeze({
  BOUNDED: 'claude-sonnet-5-6',
  MULTI_SEAM: ['claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-1']
});

/** Below this percent of weekly headroom remaining, the policy is Conservation even inside the Use-It-or-Lose-It slot. */
const DEFAULT_LOW_HEADROOM_THRESHOLD_PCT = 15;

/**
 * Parts of an instant's Pacific wall clock.
 * @param {number} ms - Epoch milliseconds.
 * @returns {{year: number, month: number, day: number, hour: number, minute: number, weekday: number}}
 *   `weekday` is `Intl`'s Sun=0 .. Sat=6.
 */
function pacificParts(ms) {
  const parts = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    weekday: 'short'
  }).formatToParts(new Date(ms))) {
    parts[type] = value;
  }
  const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute), weekday: WEEKDAYS[parts.weekday]
  };
}

/**
 * The Pacific UTC offset, in minutes, in effect at an instant (negative: PDT
 * is -420, PST is -480).
 * @param {number} utcMs - Epoch milliseconds.
 * @returns {number}
 */
function _pacificOffsetMinutesAt(utcMs) {
  const p = pacificParts(utcMs);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((wallAsUtc - utcMs) / 60000);
}

/**
 * The epoch instant whose Pacific wall clock reads the given date and time.
 * Two-pass: the first pass's offset is usually right; a second pass catches
 * the (rare) case the correction itself crossed a DST transition.
 * @param {number} year
 * @param {number} month - 1-12.
 * @param {number} day
 * @param {number} hour
 * @param {number} minute
 * @returns {number} Epoch milliseconds.
 */
function pacificWallClockToUtcMs(year, month, day, hour, minute) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const offset1 = _pacificOffsetMinutesAt(guess);
  const actual1 = guess - offset1 * 60000;
  const offset2 = _pacificOffsetMinutesAt(actual1);
  return offset2 === offset1 ? actual1 : guess - offset2 * 60000;
}

/**
 * The next Thursday 06:00 `America/Los_Angeles` at or after `nowMs` — the
 * weekly reset instant #2599 anchors the weekly window to.
 * @param {number} nowMs - Epoch milliseconds.
 * @returns {number} Epoch milliseconds.
 */
function nextWeeklyResetAtMs(nowMs) {
  const p = pacificParts(nowMs);
  let daysAhead = (WEEKLY_RESET_WEEKDAY - p.weekday + 7) % 7;
  if (daysAhead === 0 && (p.hour > WEEKLY_RESET_HOUR || (p.hour === WEEKLY_RESET_HOUR && p.minute > 0))) {
    daysAhead = 7;
  }
  // Shift the Pacific calendar date by whole days in UTC (date-only
  // arithmetic, so DST on the way never double-counts an hour), then read
  // the shifted date's own y/m/d back out with UTC getters.
  const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day) + daysAhead * 86400000);
  return pacificWallClockToUtcMs(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate(), WEEKLY_RESET_HOUR, 0);
}

/**
 * The most recent Thursday 06:00 `America/Los_Angeles` at or before `nowMs` —
 * the instant the weekly window currently in effect actually started.
 *
 * Deliberately NOT `nextWeeklyResetAtMs(nowMs) - 7 * 86400000`: a fixed
 * 7-day millisecond subtraction is wrong for the one week each spring/fall
 * that crosses a DST transition (America/Los_Angeles shifts by an hour), and
 * is also wrong exactly AT a reset instant — subtracting 7 days from "now"
 * (which the next-reset calculation also answers as "now" when standing
 * exactly on it) would report last week's start, carrying a week that just
 * ended into the week that just began. This instead derives the boundary
 * from the same real Pacific calendar components {@link nextWeeklyResetAtMs}
 * does, so both directions agree on the same reset even across a transition.
 * @param {number} nowMs - Epoch milliseconds.
 * @returns {number} Epoch milliseconds.
 */
function previousWeeklyResetAtMs(nowMs) {
  const p = pacificParts(nowMs);
  // Minute-granularity parts, so "at or after 06:00" is just "hour >= 6" —
  // there is no finer-grained moment this function can see or needs to.
  const afterOrAtResetToday = p.hour >= WEEKLY_RESET_HOUR;
  let daysBack = (p.weekday - WEEKLY_RESET_WEEKDAY + 7) % 7;
  if (daysBack === 0 && !afterOrAtResetToday) daysBack = 7;
  const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day) - daysBack * 86400000);
  return pacificWallClockToUtcMs(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate(), WEEKLY_RESET_HOUR, 0);
}

/**
 * The start of the current Pacific calendar month, as an instant.
 * @param {number} nowMs - Epoch milliseconds.
 * @returns {number} Epoch milliseconds.
 */
function monthStartAtMs(nowMs) {
  const p = pacificParts(nowMs);
  return pacificWallClockToUtcMs(p.year, p.month, 1, 0, 0);
}

/**
 * The calibration store {@link calibrateUsage}/{@link getCalibration} use
 * absent an injected one: `usage_calibration` (schema v75), durable across a
 * restart — a calibration is an operator's standing correction, not a
 * per-process cache, so losing it on every restart would be the wrong
 * default. A caller that wants a different store (a test, in particular —
 * nothing in this file's own test suite should touch the real database)
 * injects `deps.calibrationStore` with the same `get`/`set` shape.
 * @returns {{get: function(string): (object|null), set: function(string, object): void}}
 */
function _defaultStore() {
  // Lazy: a store-free caller of the parsers alone (deps.calibrationStore
  // always supplied) must never pay for opening the database.
  const store = require('./store');
  return {
    get: (provider) => store.usageCalibration.get(provider),
    set: (provider, value) => store.usageCalibration.set(provider, value)
  };
}

/**
 * Validate a calibration input. Percentages are "remaining", 0-100.
 * @param {*} input
 * @returns {string[]} Problems; empty when usable.
 */
function _validateCalibrationInput(input) {
  const errors = [];
  if (!input || typeof input !== 'object') return ['calibration input must be an object'];
  if (!PROVIDERS.includes(input.provider)) errors.push(`provider must be one of ${PROVIDERS.join(', ')}`);
  for (const field of ['weeklyPct', 'fiveHourPct']) {
    if (input[field] === undefined || input[field] === null) continue;
    if (!(Number.isFinite(input[field]) && input[field] >= 0 && input[field] <= 100)) {
      errors.push(`${field} must be a number between 0 and 100 when present`);
    }
  }
  if (input.weeklyPct === undefined && input.fiveHourPct === undefined) {
    errors.push('at least one of weeklyPct or fiveHourPct is required');
  }
  return errors;
}

/**
 * Record an operator's percentage calibration for a provider — the remaining
 * headroom the provider's OWN dashboard reports, which parsed-transcript
 * token totals cannot derive (a provider's quota accounting can weight or cap
 * tokens differently than a raw count).
 * @param {{provider: string, weeklyPct?: number, fiveHourPct?: number, calibratedAt?: number}} input
 * @param {object} [deps] - Seams: `calibrationStore`, `now`.
 * @returns {{ok: true, calibration: object}|{ok: false, errors: string[]}}
 */
function calibrateUsage(input, deps = {}) {
  const errors = _validateCalibrationInput(input);
  if (errors.length > 0) return { ok: false, errors };
  const calStore = deps.calibrationStore || _defaultStore();
  const calibratedAt = Number.isFinite(input.calibratedAt) ? input.calibratedAt : (deps.now || Date.now)();
  const record = {
    provider: input.provider,
    weeklyPct: Number.isFinite(input.weeklyPct) ? input.weeklyPct : null,
    fiveHourPct: Number.isFinite(input.fiveHourPct) ? input.fiveHourPct : null,
    calibratedAt
  };
  calStore.set(input.provider, record);
  return { ok: true, calibration: record };
}

/**
 * The calibration on file for a provider, or null.
 * @param {string} provider
 * @param {object} [deps] - Seam: `calibrationStore`.
 * @returns {object|null}
 */
function getCalibration(provider, deps = {}) {
  const calStore = deps.calibrationStore || _defaultStore();
  return calStore.get(provider) || null;
}

/**
 * Whether a provider's calibrated weekly remaining is still above the
 * low-headroom threshold. True (headroom assumed fine) when nothing has been
 * calibrated — calibration is an operator correction, not a precondition.
 * @param {string} provider
 * @param {number} thresholdPct
 * @param {object} deps
 * @returns {boolean}
 */
function _weeklyHeadroomOk(provider, thresholdPct, deps) {
  const cal = getCalibration(provider, deps);
  if (!cal || !Number.isFinite(cal.weeklyPct)) return true;
  return cal.weeklyPct >= thresholdPct;
}

/**
 * #2599's two named windows. Conservation is Friday through Tuesday
 * (Pacific), OR calibrated weekly headroom below the threshold, OR the
 * default for any Pacific time not explicitly named by the
 * Use-It-or-Lose-It slot below — Thursday daytime, right after the reset,
 * falls here deliberately: it is the start of a fresh week, not yet the
 * pre-reset window the Use-It-or-Lose-It slot exists for.
 *
 * Use-It-or-Lose-It is Wednesday 00:00 through Thursday 06:00 (Pacific) —
 * the run-up to the weekly reset — and only while weekly headroom remains:
 * a provider already low on headroom stays in Conservation even inside this
 * slot.
 * @param {number} nowMs
 * @param {string} provider - Whose calibration gates the slot.
 * @param {number} thresholdPct
 * @param {object} deps
 * @returns {'conservation'|'use-it-or-lose-it'}
 */
function windowKind(nowMs, provider, thresholdPct, deps) {
  const p = pacificParts(nowMs);
  const inUseItSlot = p.weekday === 3 || (p.weekday === 4 && p.hour < WEEKLY_RESET_HOUR);
  if (inUseItSlot && _weeklyHeadroomOk(provider, thresholdPct, deps)) return 'use-it-or-lose-it';
  return 'conservation';
}

/**
 * The Builder model-tier recommendation for a window kind.
 * @param {'conservation'|'use-it-or-lose-it'} kind
 * @returns {{window: string, recommendedModels: string[], reservedModels: string[], reason: string}}
 */
function recommendedPolicy(kind) {
  if (kind === 'use-it-or-lose-it') {
    return {
      window: kind,
      recommendedModels: [MODEL_TIERS.BOUNDED, ...MODEL_TIERS.MULTI_SEAM],
      reservedModels: [],
      reason: 'Weekly headroom remains ahead of the Thursday 06:00 PT reset — step Builder lanes up before it resets unused.'
    };
  }
  return {
    window: kind,
    recommendedModels: [MODEL_TIERS.BOUNDED],
    reservedModels: MODEL_TIERS.MULTI_SEAM,
    reason: 'Conservation window — reserve the higher tiers for multi-seam cars and keep bounded Builder lanes on the cheaper model.'
  };
}

/**
 * One engine's usage records, read here and now, in the calling thread.
 * @param {string} provider - One of {@link PROVIDERS}.
 * @param {string|undefined} dir - Its log folder; defaults to the usual one.
 * @param {object} deps - As {@link getUsageWindows} takes them.
 * @returns {import('./usage-scan-child').UsageRecord[]}
 */
function _parseLogs(provider, dir, deps) {
  const reader = createUsageReader(deps);
  reader.advance(provider, dir || defaultLogDirs((deps.homedir || os.homedir)())[provider], { deadlineMs: deps.scanDeadlineMs });
  return reader.records(provider);
}

/**
 * Per-turn token usage from Claude Code's transcripts.
 * @param {string} [claudeProjectsDir] - Defaults to `~/.claude/projects`.
 * @param {object} [deps] - As {@link getUsageWindows} takes them.
 * @returns {import('./usage-scan-child').UsageRecord[]}
 */
function parseClaudeTranscripts(claudeProjectsDir, deps = {}) {
  return _parseLogs('claude', claudeProjectsDir, deps);
}

/**
 * Per-turn token usage from Codex's rollout session logs.
 * @param {string} [codexSessionsDir] - Defaults to `~/.codex/sessions`.
 * @param {object} [deps] - As {@link getUsageWindows} takes them.
 * @returns {import('./usage-scan-child').UsageRecord[]}
 */
function parseCodexSessions(codexSessionsDir, deps = {}) {
  return _parseLogs('codex', codexSessionsDir, deps);
}

/**
 * Per-turn token usage from Antigravity's conversation transcripts.
 * @param {string} [antigravityBrainDir] - Defaults to `~/.gemini/antigravity-cli/brain`.
 * @param {object} [deps] - As {@link getUsageWindows} takes them.
 * @returns {import('./usage-scan-child').UsageRecord[]}
 */
function parseAntigravityTranscripts(antigravityBrainDir, deps = {}) {
  return _parseLogs('antigravity', antigravityBrainDir, deps);
}

/**
 * Per-turn token usage from Grok's own `usage.json` files (#3373).
 * @param {string} [grokSessionsDir] - Defaults to `~/.grok/sessions`.
 * @param {object} [deps] - As {@link getUsageWindows} takes them.
 * @returns {import('./usage-scan-child').UsageRecord[]}
 */
function parseGrokSessions(grokSessionsDir, deps = {}) {
  return _parseLogs('grok', grokSessionsDir, deps);
}

/**
 * When the windows that end at an instant begin.
 * @param {number} nowMs - Epoch milliseconds.
 * @param {number|null} sprint - Start of the sprint window; null for none.
 * @returns {import('./usage-scan-child').WindowStarts}
 */
function _windowStarts(nowMs, sprint) {
  return { fiveHour: nowMs - FIVE_HOUR_MS, weekly: previousWeeklyResetAtMs(nowMs), monthly: monthStartAtMs(nowMs), sprint };
}

/**
 * One engine's fair share of the time left (#3085, Ruling A753), so that a
 * large Claude or Codex tree cannot starve the ones after it. One that
 * finishes early leaves its time to the ones still to come.
 * @param {number} endsAtMs - `Date.now()` value.
 * @param {number} turnsLeft - Engines still to come, this one included.
 * @returns {number} Milliseconds.
 */
function _fairShareMs(endsAtMs, turnsLeft) {
  return Math.max(0, endsAtMs - Date.now()) / turnsLeft;
}

/**
 * Put the engines' parts together.
 *
 * Every known provider is present even with no records (#3085, A753), so a
 * reader can tell "nothing used" from "provider not reported".
 * @param {object} parts - Per provider, as `lib/usage-scan-child.js`'s `sumUp` returns it; a missing one counts as empty.
 * @returns {{byProviderModel: object, bySession: object}} `{[provider]: {[model]: windows}}`
 *   and `{[sessionId]: {[provider]: {[model]: windows}}}`.
 */
function _joinParts(parts) {
  const byProviderModel = {};
  const bySession = new Map();
  for (const provider of PROVIDERS) {
    const { models, sessions } = parts[provider] || { models: {}, sessions: {} };
    byProviderModel[provider] = models;
    for (const [sessionId, ownModels] of Object.entries(sessions)) {
      if (!bySession.has(sessionId)) bySession.set(sessionId, {});
      bySession.get(sessionId)[provider] = ownModels;
    }
  }
  return { byProviderModel, bySession: Object.fromEntries(bySession) };
}

/**
 * What a caller gets: the windows as they were summed, with everything that
 * is cheap and may have changed since — the reset schedule, calibration and
 * the policy they lead to — taken fresh.
 * @param {{nowMs: number, byProviderModel: object, bySession: object, complete: boolean}} answer
 *   `nowMs` is where the windows end.
 * @param {object} opts - `policyProvider`, `lowHeadroomThresholdPct`, `calibrationStore`, as {@link getUsageWindows} takes them.
 * @param {number} nowMs - The clock for the schedule and the policy.
 * @returns {object}
 */
function _composeUsageWindows(answer, opts, nowMs) {
  const thresholdPct = Number.isFinite(opts.lowHeadroomThresholdPct) ? opts.lowHeadroomThresholdPct : DEFAULT_LOW_HEADROOM_THRESHOLD_PCT;
  const calibDeps = { calibrationStore: opts.calibrationStore };
  const resetAt = nextWeeklyResetAtMs(nowMs);
  const calibration = {};
  for (const provider of PROVIDERS) calibration[provider] = getCalibration(provider, calibDeps);
  return {
    generatedAt: new Date(answer.nowMs).toISOString(),
    resetSchedule: {
      nextWeeklyResetAt: new Date(resetAt).toISOString(),
      hoursUntilWeeklyReset: Math.max(0, (resetAt - nowMs) / 3600000)
    },
    byProviderModel: answer.byProviderModel,
    bySession: answer.bySession,
    calibration,
    recommendedPolicy: recommendedPolicy(windowKind(nowMs, opts.policyProvider || 'claude', thresholdPct, calibDeps)),
    complete: answer.complete
  };
}

/**
 * The full usage-window read #2599 asks for: parsed telemetry's rolling
 * windows per provider/model, the weekly reset schedule, each provider's
 * calibration (if any), and the recommended Builder model-tier policy.
 *
 * This one reads every log file here and now, in the calling thread. On a
 * busy host that takes far too long for the server, which answers with
 * {@link readUsageWindows}; this is for tests and scripts.
 * @param {object} [opts]
 * @param {string} [opts.claudeProjectsDir] - Override for {@link parseClaudeTranscripts}.
 * @param {string} [opts.codexSessionsDir] - Override for {@link parseCodexSessions}.
 * @param {string} [opts.antigravityBrainDir] - Override for {@link parseAntigravityTranscripts}.
 * @param {string} [opts.grokSessionsDir] - Override for {@link parseGrokSessions}.
 * @param {number} [opts.nowMs] - Clock; defaults to `Date.now()`.
 * @param {string} [opts.policyProvider] - Which provider's calibration gates the
 *   recommended policy's window kind. Defaults to `'claude'` — the provider
 *   whose fleet (#2599's own worked example) this policy exists for.
 * @param {number} [opts.lowHeadroomThresholdPct] - Defaults to {@link DEFAULT_LOW_HEADROOM_THRESHOLD_PCT}.
 * @param {number|null} [opts.sprintStartMs] - Each (provider, model) gets a
 *   `sprint` window summed from this instant. Left `undefined`, it is
 *   auto-resolved (this install's latest git tag, or `now - 24h`) so
 *   `windows.sprint` is always populated by default; pass `null` explicitly
 *   to opt OUT and get `sprint: null` instead, when a caller means something
 *   more specific by "sprint" than this module's own best guess.
 * @param {object} [opts.calibrationStore] - Seam; see {@link calibrateUsage}.
 * @param {object} [opts.aggregatesStore] - Seam; see {@link _defaultAggregatesStore}.
 * @param {object} [opts.deps] - Seams of `lib/usage-scan-child.js`'s `createUsageReader`
 *   and `defaultSprintStartMs`, and `homedir`. `scanDeadlineMs` is a `Date.now()` value
 *   to stop reading at; `truncated.any` is set when that cut the read short.
 * @returns {object}
 */
function getUsageWindows(opts = {}) {
  const deps = opts.deps || {};
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const starts = _windowStarts(nowMs, opts.sprintStartMs === undefined ? defaultSprintStartMs(nowMs, deps) : opts.sprintStartMs);
  const usual = defaultLogDirs((deps.homedir || os.homedir)());
  const named = {
    claude: opts.claudeProjectsDir, codex: opts.codexSessionsDir,
    antigravity: opts.antigravityBrainDir, grok: opts.grokSessionsDir
  };
  const reader = createUsageReader(deps);
  const parts = {};
  let complete = true;
  PROVIDERS.forEach((provider, i) => {
    const share = _fairShareMs(deps.scanDeadlineMs || Infinity, PROVIDERS.length - i);
    if (reader.advance(provider, named[provider] || usual[provider], { deadlineMs: Date.now() + share }) > 0) complete = false;
    parts[provider] = sumUp(reader.records(provider, earliestStart(starts)), nowMs, starts);
  });
  if (!complete && deps.truncated) deps.truncated.any = true;
  const answer = { nowMs, complete, ..._joinParts(parts) };
  // A read cut short stores nothing: `upsertMany` REPLACES the stored row for
  // each key, so partial sums would overwrite a prior complete read's numbers
  // with smaller, wrong ones (#2766 BLOCKING 2, PRR-B Round 1).
  if (complete) (opts.aggregatesStore || _defaultAggregatesStore()).upsertMany(_aggregateRows(answer));
  return _composeUsageWindows(answer, opts, nowMs);
}

// ── What the server serves (#4044) ──
//
// `lib/usage-scan-child.js` reads the logs, in a process of its own. This
// thread asks it for one slice after the other, keeps the last complete
// answer and serves that. It never reads a log file.

/** How often the standing answer is brought up to date. */
const USAGE_WINDOWS_REFRESH_INTERVAL_MS = 20000;

/** How old an answer may be before a call waits for a newer one. */
const USAGE_WINDOWS_CACHE_TTL_MS = 30000;

/** How long it waits; then it gets what there is. */
const USAGE_WINDOWS_WAIT_MS = 800;

/** The length of one slice of reading, which the engines share (#2766). Between two, the reader is free for another request. */
const USAGE_WINDOWS_SCAN_BUDGET_MS = 1500;

/** When a pass that is still not at the end is given up; the next one goes on from there. */
const USAGE_PASS_LIMIT_MS = 120000;

/** When a slice that has not answered never will: the folder hangs, and the reader is killed. */
const USAGE_SLICE_TIMEOUT_MS = 30000;

/** How far back a caller may set the start of the sprint window. */
const MAX_SPRINT_AGE_MS = 180 * 86400000;

/** How many of the sprint starts that callers name are kept at a time. */
const MAX_NAMED_SPRINT_STARTS = 4;

/**
 * The windows for one sprint start.
 * @typedef {object} UsageView
 * @property {number|undefined} sprintStartMs - Undefined: this install's latest tag.
 * @property {object|null} answer - The best one so far, as {@link _composeUsageWindows} takes it.
 * @property {number} completeAtMs - When the last complete one came, by `Date.now()`.
 * @property {Promise<void>|null} refresh - The pass under way.
 */

/** All that this thread keeps about the reading. */
const _usage = {
  /** @type {ReturnType<typeof dirScanner.createScanner>|null} */ scanner: null,
  /** @type {NodeJS.Timeout|null} */ timer: null,
  passes: 0,
  /** @type {Map<number|undefined, UsageView>} */ views: new Map(),
  /** @type {Map<string, string>} */ storedTotals: new Map()
};

/**
 * Ask the reader process, starting it if need be. The supervisor kills it when
 * it does not answer, forks it again, and logs both.
 * @param {string} op - An operation of `lib/usage-scan-child.js`.
 * @param {object} payload
 * @param {object} [opts] - As the supervisor's `request` takes them.
 * @returns {Promise<any>}
 */
function _askReader(op, payload, opts) {
  if (!_usage.scanner) {
    _usage.scanner = dirScanner.createScanner({ childPath: path.join(__dirname, 'usage-scan-child.js'), timeoutMs: USAGE_SLICE_TIMEOUT_MS });
  }
  return _usage.scanner.request(op, payload, opts);
}

/**
 * The view for a sprint start. A new one takes the place of an idle one when
 * there are too many. While all of those are being read for, it is not kept,
 * and so not read for either: its caller is told to ask again.
 * @param {number|undefined} sprintStartMs
 * @returns {UsageView}
 */
function _usageView(sprintStartMs) {
  const { views } = _usage;
  if (views.has(sprintStartMs)) return views.get(sprintStartMs);
  const view = { sprintStartMs, answer: null, completeAtMs: 0, refresh: null };
  const named = [...views.values()].filter((v) => v.sprintStartMs !== undefined);
  if (sprintStartMs !== undefined && named.length >= MAX_NAMED_SPRINT_STARTS) {
    const idle = named.find((v) => !v.refresh);
    if (!idle) return view;
    views.delete(idle.sprintStartMs);
  }
  views.set(sprintStartMs, view);
  return view;
}

/**
 * Read for a view until every engine's logs are in.
 *
 * Until there is a complete answer, every slice adds to a partial one. A
 * partial one never takes the place of a complete one, however old that is
 * (#2766 BLOCKING 2). A pass is complete when every engine's own answer says
 * so, for this pass.
 * @param {UsageView} view
 * @returns {Promise<void>}
 */
async function _runUsagePass(view) {
  const nowMs = Date.now();
  const dirs = defaultLogDirs();
  const sprint = view.sprintStartMs === undefined ? await _askReader('sprintStart', { nowMs }) : view.sprintStartMs;
  const slice = { pass: ++_usage.passes, nowMs, starts: _windowStarts(nowMs, sprint) };
  const parts = {};
  const filesLeft = {};
  let left = PROVIDERS;
  while (left.length > 0) {
    if (Date.now() - nowMs > USAGE_PASS_LIMIT_MS) {
      log.warn('The transcript logs could not be read to the end in time; the next pass goes on from there',
        { limitMs: USAGE_PASS_LIMIT_MS, filesLeft: left.map((provider) => `${provider} ${filesLeft[provider]}`).join(', ') });
      return;
    }
    const sliceEndsAtMs = Date.now() + USAGE_WINDOWS_SCAN_BUDGET_MS;
    const unfinished = [];
    for (const [i, provider] of left.entries()) {
      const dir = dirs[provider];
      const partial = !(view.answer && view.answer.complete);
      const budgetMs = _fairShareMs(sliceEndsAtMs, left.length - i);
      let part;
      try {
        part = await _askReader('read', { provider, dir, ...slice, budgetMs, partial }, { pathKey: dir, what: `reading ${dir}` });
      } catch (err) {
        // The others are still read. The supervisor has logged a reader that was killed or died.
        if (!err.tcTimedOut && !err.tcAborted) log.warn('Reading the transcript logs failed', { provider, error: err.message });
        continue;
      }
      if (part.models) parts[provider] = part;
      if (!part.complete) unfinished.push(provider);
      filesLeft[provider] = part.filesLeft;
      if (partial) view.answer = { nowMs, complete: false, ..._joinParts(parts) };
    }
    left = unfinished;
  }
  if (!PROVIDERS.every((provider) => parts[provider] && parts[provider].complete && parts[provider].pass === slice.pass)) return;
  view.answer = { nowMs, complete: true, ..._joinParts(parts) };
  view.completeAtMs = Date.now();
  if (view.sprintStartMs === undefined) _storeTotals(view.answer);
}

/**
 * Bring a view up to date, unless a pass for it is under way already.
 * @param {UsageView} view
 * @returns {Promise<void>} Resolves when the pass is over, whatever came of it.
 */
function _refreshUsage(view) {
  if (!view.refresh && _usage.views.get(view.sprintStartMs) === view) {
    view.refresh = _runUsagePass(view).catch((err) => {
      if (!err.tcTimedOut && !err.tcAborted) log.warn('Reading the usage windows failed; the last answer stays', { error: err.message });
    }).finally(() => { view.refresh = null; });
  }
  return view.refresh || Promise.resolve();
}

/**
 * The usage windows as the server serves them: what {@link getUsageWindows}
 * reports, from the last complete pass. While there is none, or it is old, a
 * call waits a moment for the pass under way and then gets what there is,
 * marked `complete: false` if no pass has got to the end yet.
 * @param {object} [opts]
 * @param {string} [opts.policyProvider] - As {@link getUsageWindows} takes it.
 * @param {number} [opts.sprintStartMs] - Start of the sprint window; defaults
 *   to this install's latest tag. One before the other windows makes the pass
 *   read the older files too, so the caller must hold it to {@link MAX_SPRINT_AGE_MS}.
 * @returns {Promise<object>}
 */
async function readUsageWindows({ policyProvider, sprintStartMs } = {}) {
  const view = _usageView(sprintStartMs);
  if (Date.now() - view.completeAtMs >= USAGE_WINDOWS_CACHE_TTL_MS) {
    let timer;
    await Promise.race([_refreshUsage(view), new Promise((resolve) => { timer = setTimeout(resolve, USAGE_WINDOWS_WAIT_MS); })]);
    clearTimeout(timer);
  }
  const nowMs = Date.now();
  return _composeUsageWindows(view.answer || { nowMs, complete: false, ..._joinParts({}) }, { policyProvider }, nowMs);
}

/**
 * How long one serialised usage answer is sent again unchanged (#4395). Its
 * `resetSchedule.hoursUntilWeeklyReset` is as of when it was serialised, so
 * this bounds how old that one figure can be. One refresh pass: `generatedAt`,
 * when the windows were summed, is already older than that by design.
 */
const USAGE_WINDOWS_PREPARED_MAX_AGE_MS = USAGE_WINDOWS_REFRESH_INTERVAL_MS;

/** How many serialised answers are kept for one pass's windows (one per policy provider, calibration, …). */
const USAGE_WINDOWS_PREPARED_PER_PASS = 8;

/**
 * Serialised answers by the windows they carry. Weak: the windows of a pass
 * that has been replaced take their answers with them.
 * @type {WeakMap<object, Map<string, {atMs: number, prep: object}>>}
 */
let _preparedByWindows = new WeakMap();

/**
 * Serialised answers by the answer object itself, for a caller that hands the
 * same object in again.
 * @type {WeakMap<object, {atMs: number, prep: object}>}
 */
let _preparedByAnswer = new WeakMap();

/**
 * A usage answer, as {@link readUsageWindows} returns it, serialised for
 * `lib/project-list-delivery.js#sendPrepared` (#4395).
 *
 * Every read composes a new answer, but nearly all of its few hundred
 * kilobytes are the same two objects for as long as one pass stands
 * (`byProviderModel` and `bySession`). So the serialised answer, with its ETag
 * and, once asked for, its compression, is handed out again while those are
 * the same objects and everything else in the answer reads the same, compared
 * on every call. A poll then costs no serialisation, hash or compression, and
 * a caller that holds the answer gets its 304. The one figure not compared is
 * `resetSchedule.hoursUntilWeeklyReset`, which moves with the clock: it stays
 * as of the kept answer, for at most {@link USAGE_WINDOWS_PREPARED_MAX_AGE_MS}.
 * The next reset itself (`nextWeeklyResetAt`) is compared.
 *
 * The scope the answer was read for, its policy provider and sprint start, is
 * part of what is compared too, so two scopes never share an answer even where
 * their bytes would agree. How many are kept for one pass is bounded
 * ({@link USAGE_WINDOWS_PREPARED_PER_PASS}), so a provider typed into the query
 * cannot make the store grow.
 * @param {object} answer - As {@link readUsageWindows} returns it
 * @param {object} [opts]
 * @param {string} [opts.policyProvider] - As the answer was read for
 * @param {number} [opts.sprintStartMs] - As the answer was read for
 * @param {number} [opts.nowMs] - Clock
 * @returns {object} As `prepareJson` returns it
 */
function prepareUsageWindows(answer, { policyProvider, sprintStartMs, nowMs = Date.now() } = {}) {
  const fresh = (kept) => kept && nowMs >= kept.atMs && nowMs - kept.atMs < USAGE_WINDOWS_PREPARED_MAX_AGE_MS;
  const sameObject = answer && typeof answer === 'object' ? _preparedByAnswer.get(answer) : null;
  if (fresh(sameObject)) return sameObject.prep;
  const windows = answer && answer.byProviderModel;
  const sessions = answer && answer.bySession;
  if (!windows || typeof windows !== 'object' || !sessions || typeof sessions !== 'object') {
    const prep = projectListDelivery.prepareJson(answer);
    if (answer && typeof answer === 'object') _preparedByAnswer.set(answer, { atMs: nowMs, prep });
    return prep;
  }
  const schedule = answer.resetSchedule && typeof answer.resetSchedule === 'object'
    ? { nextWeeklyResetAt: answer.resetSchedule.nextWeeklyResetAt } : answer.resetSchedule;
  const key = JSON.stringify({
    scope: [policyProvider === undefined ? null : String(policyProvider), sprintStartMs === undefined ? null : sprintStartMs],
    answer: { ...answer, byProviderModel: null, bySession: null, resetSchedule: schedule }
  });
  let kept = _preparedByWindows.get(windows);
  if (!kept) { kept = new Map(); _preparedByWindows.set(windows, kept); }
  const entry = kept.get(key);
  if (fresh(entry) && entry.sessions === sessions) {
    _preparedByAnswer.set(answer, entry);
    return entry.prep;
  }
  const made = { atMs: nowMs, sessions, prep: projectListDelivery.prepareJson(answer) };
  kept.delete(key);
  kept.set(key, made);
  while (kept.size > USAGE_WINDOWS_PREPARED_PER_PASS) kept.delete(kept.keys().next().value);
  _preparedByAnswer.set(answer, made);
  return made.prep;
}

/**
 * Forget every serialised answer {@link prepareUsageWindows} keeps.
 * @returns {void}
 */
function _resetPreparedUsageWindowsForTests() {
  _preparedByWindows = new WeakMap();
  _preparedByAnswer = new WeakMap();
}

/**
 * Read the usage windows now and then regularly, so that nobody finds them
 * empty.
 * @returns {void}
 */
function startUsageWarmer() {
  if (_usage.timer) return;
  const refresh = () => { _refreshUsage(_usageView(undefined)); };
  _usage.timer = setInterval(refresh, USAGE_WINDOWS_REFRESH_INTERVAL_MS);
  _usage.timer.unref();
  refresh();
}

/**
 * Stop what {@link startUsageWarmer} started.
 * @returns {void}
 */
function stopUsageWarmer() {
  clearInterval(_usage.timer);
  _usage.timer = null;
}

/**
 * Store the totals that changed since they were last stored.
 *
 * Only those: a pass ends in thousands of rows, nearly all of them for
 * sessions long over, and writing them holds this thread for 10 to 20 ms. A
 * row's `computedAt` is therefore when its numbers last changed. After a
 * failed write everything that changed is tried again with the next answer.
 * @param {object} answer - A complete one.
 * @returns {void}
 */
function _storeTotals(answer) {
  const totals = new Map();
  const changed = _aggregateRows(answer).filter((row) => {
    const key = JSON.stringify([row.sessionId, row.provider, row.model, row.windowKind]);
    // The 5-hour window moves with the clock, so its start says nothing.
    const value = JSON.stringify([row.inputTokens, row.outputTokens, row.cacheCreationTokens, row.cacheReadTokens,
      row.windowKind === 'fiveHour' ? '' : row.windowStart]);
    totals.set(key, value);
    return _usage.storedTotals.get(key) !== value;
  });
  try {
    if (changed.length > 0) _defaultAggregatesStore().upsertMany(changed);
    _usage.storedTotals = totals;
  } catch (err) {
    log.warn('The usage totals could not be stored', { error: err.message });
  }
}

/**
 * Test-only: ends the reader and forgets everything, so each test starts
 * clean whatever an earlier one left behind.
 * @returns {Promise<void>}
 */
async function _resetUsageWindowsCacheForTests() {
  stopUsageWarmer();
  // It refuses whatever a pass under way still asks, which ends that pass.
  if (_usage.scanner) await _usage.scanner.shutdown();
  await Promise.all([..._usage.views.values()].map((view) => view.refresh));
  Object.assign(_usage, { scanner: null, passes: 0, views: new Map(), storedTotals: new Map() });
  _resetPreparedUsageWindowsForTests();
}

/**
 * Test-only: the live state, so a test can put another scanner in place or
 * look at what is kept.
 * @returns {typeof _usage}
 */
function _usageStateForTests() {
  return _usage;
}

/**
 * The default store {@link getUsageWindows} upserts computed aggregates
 * into: `store.usageWindowAggregates` (schema v76). A caller that wants a
 * different store (every test in this file's own suite) injects
 * `opts.aggregatesStore` with the same `upsertMany`/`listAll` shape.
 * @returns {{upsertMany: function(Array<object>): void, listAll: function(): Array<object>}}
 */
function _defaultAggregatesStore() {
  // Lazy, same reason the calibration default is: a store-free caller must
  // never pay for opening the database.
  const store = require('./store');
  return store.usageWindowAggregates;
}

/**
 * Flatten `byProviderModel` into the flat rows {@link module:lib/store}'s
 * `usageWindowAggregates.upsertMany` takes — one row per (provider, model,
 * window kind) actually present, `sprint` included only when it is not
 * null. `sessionId: ''` — these are the fleet-wide, per-model rows.
 * @param {object} byProviderModel - As {@link getUsageWindows} returns it.
 * @param {number} nowMs
 * @returns {Array<object>}
 */
function _flattenAggregateRows(byProviderModel, nowMs) {
  const rows = [];
  for (const [provider, byModel] of Object.entries(byProviderModel)) {
    for (const [model, windows] of Object.entries(byModel)) {
      for (const windowKindName of ['fiveHour', 'weekly', 'monthly', 'sprint']) {
        const w = windows[windowKindName];
        if (!w) continue;
        rows.push({
          sessionId: '', provider, model, windowKind: windowKindName,
          inputTokens: w.inputTokens, outputTokens: w.outputTokens,
          cacheCreationTokens: w.cacheCreationInputTokens, cacheReadTokens: w.cacheReadInputTokens,
          totalTokens: w.totalTokens, windowStart: w.windowStart, windowEnd: w.windowEnd, computedAt: nowMs
        });
      }
    }
  }
  return rows;
}

/**
 * Flatten `bySession` (#2599 BLOCKING 4, re-keyed by PRR-A Round 4 BLOCKING
 * 3) the same way {@link _flattenAggregateRows} flattens `byProviderModel`
 * — one row per (session, provider, model, window kind) actually present,
 * this time with the session's own non-empty `sessionId`. A session that
 * used two models produces two separate rows, never one combined count
 * misattributed to a single model.
 * @param {object} bySession - As {@link getUsageWindows} returns it: `{[sessionId]: {[provider]: {[model]: {fiveHour?, weekly?, sprint?}}}}`.
 * @param {number} nowMs
 * @returns {Array<object>}
 */
function _flattenSessionAggregateRows(bySession, nowMs) {
  const rows = [];
  for (const [sessionId, byProvider] of Object.entries(bySession)) {
    for (const [provider, byModel] of Object.entries(byProvider)) {
      for (const [model, windows] of Object.entries(byModel)) {
        for (const windowKindName of ['fiveHour', 'weekly', 'sprint']) {
          const w = windows[windowKindName];
          if (!w) continue;
          rows.push({
            sessionId, provider, model, windowKind: windowKindName,
            inputTokens: w.inputTokens, outputTokens: w.outputTokens,
            cacheCreationTokens: w.cacheCreationInputTokens, cacheReadTokens: w.cacheReadInputTokens,
            totalTokens: w.totalTokens, windowStart: w.windowStart, windowEnd: w.windowEnd, computedAt: nowMs
          });
        }
      }
    }
  }
  return rows;
}

/**
 * Every row an answer comes to, for `usageWindowAggregates.upsertMany`.
 * @param {object} answer - As {@link _composeUsageWindows} takes it.
 * @returns {Array<object>}
 */
function _aggregateRows({ nowMs, byProviderModel, bySession }) {
  return [..._flattenAggregateRows(byProviderModel, nowMs), ..._flattenSessionAggregateRows(bySession, nowMs)];
}

/**
 * The stored-aggregates read fallback (#2599): the last computed windows
 * {@link getUsageWindows} upserted, reshaped back into `byModel`/`bySession`
 * structures — for a caller that wants the last known numbers without
 * reparsing any transcript log (the source of truth itself, which this is a
 * cache of, never the other way around).
 * @param {{sessionId?: string}} [opts] - `sessionId` narrows to one session's
 *   own rows (returned directly, not wrapped); omitted, returns both.
 * @param {object} [deps] - Seam: `aggregatesStore`.
 * @returns {object|null} With `opts.sessionId`: that session's
 *   `{[provider]: {[model]: {fiveHour?, weekly?, sprint?}}}` — nested the
 *   same way `byModel` is, since a session that switched models (or,
 *   boundary-mode, providers) mid-session has rows under more than one —
 *   or `null` if it has no rows on file. Without it: `{byModel, bySession}`,
 *   each shaped the way {@link getUsageWindows}'s own
 *   `byProviderModel`/`bySession` are — only the window kinds actually on
 *   file for a given key are present.
 */
function getStoredAggregates(opts = {}, deps = {}) {
  const aggregatesStore = deps.aggregatesStore || _defaultAggregatesStore();
  if (opts.sessionId !== undefined) {
    const rows = aggregatesStore.listAll({ sessionId: opts.sessionId });
    if (rows.length === 0) return null;
    const out = {};
    for (const row of rows) {
      if (!out[row.provider]) out[row.provider] = {};
      if (!out[row.provider][row.model]) out[row.provider][row.model] = {};
      out[row.provider][row.model][row.windowKind] = {
        inputTokens: row.inputTokens, outputTokens: row.outputTokens,
        cacheCreationInputTokens: row.cacheCreationTokens, cacheReadInputTokens: row.cacheReadTokens,
        totalTokens: row.totalTokens, windowStart: row.windowStart, windowEnd: row.windowEnd, computedAt: row.computedAt
      };
    }
    return out;
  }
  const byModel = {};
  const bySession = {};
  for (const row of aggregatesStore.listAll()) {
    const w = {
      inputTokens: row.inputTokens, outputTokens: row.outputTokens,
      cacheCreationInputTokens: row.cacheCreationTokens, cacheReadInputTokens: row.cacheReadTokens,
      totalTokens: row.totalTokens, windowStart: row.windowStart, windowEnd: row.windowEnd, computedAt: row.computedAt
    };
    if (row.sessionId === '') {
      if (!byModel[row.provider]) byModel[row.provider] = {};
      if (!byModel[row.provider][row.model]) byModel[row.provider][row.model] = {};
      byModel[row.provider][row.model][row.windowKind] = w;
    } else {
      if (!bySession[row.sessionId]) bySession[row.sessionId] = {};
      if (!bySession[row.sessionId][row.provider]) bySession[row.sessionId][row.provider] = {};
      if (!bySession[row.sessionId][row.provider][row.model]) bySession[row.sessionId][row.provider][row.model] = {};
      bySession[row.sessionId][row.provider][row.model][row.windowKind] = w;
    }
  }
  return { byModel, bySession };
}

/**
 * Below this remaining percentage — context or either quota window — #2787's
 * own per-session reading recommends a mechanical hand-off. The operator's
 * own stated target (#2787's issue body: "hand off... at about 12% of its
 * account usage left. The same applies to context") — deliberately NOT
 * {@link DEFAULT_LOW_HEADROOM_THRESHOLD_PCT} (15), which gates a different
 * question (#2599's Builder model-tier Conservation window), not a hand-off.
 */
const DEFAULT_LOW_USAGE_HANDOFF_THRESHOLD_PCT = 12;

/**
 * Codex's one-line status row's own context item, exactly as captured on this
 * repo's own real panes (`test/pane-witness.test.js`,
 * `test/startup-control-codex.test.js`: `"Context 100% left"`; and, live, on
 * three of this fleet's own running Codex sessions on 2026-11-02: `"GPT-6-Sol
 * medium · Ready · never · Context 43% left · weekly 1% left"`).
 */
const CODEX_CONTEXT_LEFT_RE = /Context\s+(\d{1,3})%\s*left/i;

/**
 * Codex's one-line status row's own weekly-quota item, verified live on three
 * of this fleet's own running Codex sessions on 2026-11-02 (`TC-Lane-PRR-B`,
 * `TC-Lane-INT`, `TC-Lane-PRR-A`, each captured mid-session, independently):
 * `"... · Context NN% left · weekly NN% left"`, always right after the context
 * item. No 5-hour/5h item was found anywhere in any of those three sessions'
 * full scrollback (checked, not merely unobserved in one capture) — #2787's
 * own issue text and a later dispatch both named one, but neither is backed
 * by a real capture, so this module does not invent a pattern for it;
 * `fiveHourRemainingPct` still comes from operator calibration only (see
 * {@link buildSessionUsageReadings}).
 */
const CODEX_WEEKLY_LEFT_RE = /weekly\s+(\d{1,3})%\s*left/i;

/**
 * Codex's 5-hour quota item, in the same `<window> NN% left` shape as its
 * weekly item (Ruling A753 specifies this pattern, `5h` or `5-hour`). Unlike
 * {@link CODEX_WEEKLY_LEFT_RE}, no live capture of it is on record here (the
 * 2026-11-02 captures above showed none), so it is read only when a pane
 * actually carries it; otherwise `fiveHourRemainingPct` falls back to
 * operator calibration exactly as before.
 */
const CODEX_FIVE_HOUR_LEFT_RE = /(?:5h|5-hour)\s+(\d{1,3})%\s*left/i;

/**
 * Claude Code's one-line status row's own trailing `NN% left` segment, exactly
 * as captured on this repo's own real panes (`test/medusa-wake.test.js`,
 * `test/wrap-plan-mode-precheck.test.js`: `"... | Opus 5 (1M context) | 77%
 * left"`; and, live, on three of this fleet's own running Claude sessions on
 * 2026-11-02: `"<project> (<branch>) | Sonnet 5 | NN% left"`) — the segment
 * after the LAST `|` is always the context reading, not a quota one. No
 * weekly/5-hour item of any kind was found in any of those three live
 * captures; Claude Code's status row carries no quota item at all today.
 */
const CLAUDE_CONTEXT_LEFT_RE = /\|\s*(\d{1,3})%\s*left\b/;

/**
 * Grok's own context meter, top-right of its TUI (#3373): `<used>k / <max>k
 * │ [Dashboard]`, e.g. `30k / 256k │ [Dashboard]` — a used/max token PAIR in
 * "k" units, never a literal percentage the way Claude's and Codex's own
 * status rows report it, so {@link parseSessionTerminalUsage} computes
 * `contextRemainingPct` from the two captured numbers instead of reading it
 * directly out of a captured group.
 */
const GROK_CONTEXT_RE = /(\d+(?:\.\d+)?)k\s*\/\s*(\d+(?:\.\d+)?)k\s*│\s*\[Dashboard\]/i;

/**
 * Parse a captured pane's own context (and, for Codex, weekly and 5-hour
 * quota) reading from its status row (#2787, #3085, #3373). Never a model
 * number — `lib/profile-reconciler.js`'s own doc comments are explicit that
 * a session's active model must never be read from pane text ("never a
 * parse of `tmux.capturePane` text... retired for good"). The Codex 5-hour
 * item is read only when present ({@link CODEX_FIVE_HOUR_LEFT_RE}); Claude's
 * status row carries no quota item at all; Grok's carries no weekly/5-hour
 * item either, only the context meter.
 * @param {string} paneText - Captured pane lines, newline-joined, ANSI
 *   already stripped (this module's own caller captures with `capture-pane
 *   -p`, no `-e`, the same as the proven fixtures this parses against).
 * @param {string} engineId - `'codex'`, `'claude'`, or `'grok'`; any other
 *   value (or a missing one) is read with the Claude pattern, since every
 *   other engine this repo manages shares Claude Code's own status-row
 *   shape and none has its own proven fixture to diverge against.
 * @returns {{contextRemainingPct: number|null, weeklyRemainingPct: number|null, fiveHourRemainingPct: number|null, source: 'terminal-statusline'|null}}
 *   `weeklyRemainingPct` and `fiveHourRemainingPct` are only ever non-null
 *   for `engineId === 'codex'`.
 */
function parseSessionTerminalUsage(paneText, engineId) {
  const lines = typeof paneText === 'string' ? paneText.split('\n') : [];
  if (engineId === 'grok') {
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = GROK_CONTEXT_RE.exec(lines[i]);
      if (!m) continue;
      const usedK = Number(m[1]);
      const maxK = Number(m[2]);
      if (!Number.isFinite(usedK) || !Number.isFinite(maxK) || maxK <= 0) continue;
      const contextPct = Math.round((100 - (usedK / maxK) * 100) * 10) / 10;
      return { contextRemainingPct: contextPct, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: 'terminal-statusline' };
    }
    return { contextRemainingPct: null, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: null };
  }
  const contextRe = engineId === 'codex' ? CODEX_CONTEXT_LEFT_RE : CLAUDE_CONTEXT_LEFT_RE;
  // Bottom-up: the status row is always the pane's own last meaningful line,
  // and an engine that redraws its footer in place can leave an earlier,
  // stale match higher in the scrollback this captured.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const contextMatch = contextRe.exec(line);
    if (!contextMatch) continue;
    const contextPct = Number(contextMatch[1]);
    if (!Number.isFinite(contextPct)) continue;
    let weeklyRemainingPct = null;
    let fiveHourRemainingPct = null;
    if (engineId === 'codex') {
      const pctOf = (re) => {
        const m = re.exec(line);
        const n = m ? Number(m[1]) : NaN;
        return Number.isFinite(n) && n <= 100 ? n : null;
      };
      weeklyRemainingPct = pctOf(CODEX_WEEKLY_LEFT_RE);
      fiveHourRemainingPct = pctOf(CODEX_FIVE_HOUR_LEFT_RE);
    }
    return { contextRemainingPct: contextPct, weeklyRemainingPct, fiveHourRemainingPct, source: 'terminal-statusline' };
  }
  return { contextRemainingPct: null, weeklyRemainingPct: null, fiveHourRemainingPct: null, source: null };
}

/**
 * One line's worth of #2787's own per-session reading.
 * @typedef {object} SessionUsageReading
 * @property {number} sessionId - `store.sessions` row id.
 * @property {number} projectId
 * @property {string} projectName
 * @property {string} engine - The session's `engineId` (`'claude'`, `'codex'`, …).
 * @property {string|null} model - From the engine's own trusted out-of-band
 *   record (never pane text) — null when none could be observed.
 * @property {string} provider - Equal to `engine`, EXCEPT a Claude engine
 *   variant (`'claude-sonnet-reviewer'`, or any future `claude-*` profile)
 *   normalizes to the bare `'claude'` bucket (#3132 requirement 2, PRR-B R1
 *   BLOCKING 2) — this is what the calibration/probe lookup above actually
 *   keys on, since those are written once per fleet-wide provider, never
 *   once per engine variant.
 * @property {number|null} contextRemainingPct
 * @property {number|null} weeklyRemainingPct
 * @property {number|null} fiveHourRemainingPct
 * @property {boolean} lowUsageHandOffRecommended
 * @property {string|null} handOffReason
 * @property {'terminal-statusline'|'provider-window'|'combined'|'none'} source -
 *   `'none'` when neither a pane reading nor a calibration reading
 *   contributed anything (#2787 Round 2, Critic C4).
 * @property {string|null} observedAt - ISO timestamp, or `null` when `source`
 *   is `'none'` — there is nothing that was actually observed at any instant.
 */

/**
 * Build #2787's per-session usage/context readings: one row per live session,
 * each carrying a context-remaining reading from the session's own live pane
 * (the only place that number exists) and a quota reading from operator
 * calibration (the only quota source this repo has — see
 * {@link CODEX_CONTEXT_LEFT_RE}'s own doc comment for why a live `/status`
 * panel parse is not attempted here), combined into one hand-off
 * recommendation against a configurable threshold.
 *
 * A session this cannot read (a capture failure, no trusted model source, no
 * calibration on file) still gets a row — contributing nulls, never thrown
 * out — so one bad session never hides every other live session's own
 * reading.
 * @param {object} opts
 * @param {object[]} opts.sessions - Live session rows, `store.sessions`
 *   shape (`id`, `projectId`, `engineId`, `tmuxSession`, `startedAt`, …) —
 *   e.g. `store.sessions.listLiveAll()`.
 * @param {Map<number, object>|object[]} opts.projects - Project rows
 *   (`id`, `name`, `path`) or a `Map` keyed by `id`; either answers "what
 *   project is session X's own".
 * @param {(tmuxSession: string) => Promise<string|null>} opts.capturePaneOutput -
 *   Seam: captures a session's pane as newline-joined text, or resolves
 *   `null` on any failure (a dead tmux session, a timeout). Defaults to a
 *   real `tmux.readPaneAsync` wrapper.
 * @param {(engineId: string, tmuxSession: string, deps: object) => Promise<{engine: string, model: string}|null>} [opts.getActiveModel] -
 *   Seam: defaults to `profileReconciler._observeViaTrustedSource` — the
 *   engine's own out-of-band record, never pane text.
 * @param {(provider: string, deps?: object) => object|null} [opts.getCalibration] -
 *   Seam: defaults to this module's own {@link getCalibration}.
 * @param {number} [opts.now] - Clock; defaults to `Date.now()`.
 * @param {number} [opts.lowUsageHandoffThresholdPct] - Defaults to
 *   {@link DEFAULT_LOW_USAGE_HANDOFF_THRESHOLD_PCT}.
 * @returns {Promise<SessionUsageReading[]>}
 */
/**
 * How long a session's reading is served from cache with NO new capture at
 * all (#3332). `buildSessionUsageReadings` is driven by a dashboard poll
 * loop, and re-running a real tmux pane capture plus an engine's own active-
 * model observation on every poll — for every live session — was
 * contributing event-loop stalls that showed up as connection flapping
 * elsewhere in the same poll cycle. A reading within this window is reused
 * outright; one older than it (but still cached) is served immediately
 * while a background revalidation refreshes it for the NEXT call
 * (stale-while-revalidate) — a caller is never blocked waiting on a capture
 * that already has a usable, if slightly older, answer on file.
 */
const SESSION_USAGE_READING_SWR_TTL_MS = 5000;

/**
 * The TTL actually in effect — {@link SESSION_USAGE_READING_SWR_TTL_MS}
 * unless a test lowered it via {@link _setSessionUsageReadingSwrTtlMsForTests}.
 * A separate mutable seam, not `opts.swrTtlMs`, because the TTL is cache
 * CONFIGURATION, not a request for deterministic/uncached data the way
 * `capturePaneOutput`/`getActiveModel`/`getCalibration`/`now` are — a test
 * exercising cache aging still wants the real cache engaged, just on a
 * cheap clock, which no `opts`-level override could offer without also
 * tripping {@link _sessionUsageReadingCacheEligible} and bypassing caching
 * altogether.
 * @type {number}
 */
let _effectiveSwrTtlMs = SESSION_USAGE_READING_SWR_TTL_MS;

/**
 * Lower (or restore) the SWR TTL for a test that needs to exercise aging
 * without a real multi-second wait. Pass `null` to restore the real
 * default.
 * @param {number|null} ms
 * @returns {void}
 */
function _setSessionUsageReadingSwrTtlMsForTests(ms) {
  _effectiveSwrTtlMs = ms === null ? SESSION_USAGE_READING_SWR_TTL_MS : ms;
}

/** @type {Map<number, {reading: object, fetchedAtMs: number, identity: string}>} */
const _sessionUsageReadingCache = new Map();

/**
 * How long one round of background refreshes may hold the server before the
 * sessions still waiting are left for the next round (#4035).
 */
const SESSION_USAGE_REFRESH_BUDGET_MS = 250;

/** The budget in effect: {@link SESSION_USAGE_REFRESH_BUDGET_MS} unless a test changed it. */
let _refreshBudgetMs = SESSION_USAGE_REFRESH_BUDGET_MS;

/**
 * Change (or, with `null`, restore) the refresh budget for a test that needs a
 * round to stop early. `0` lets a round refresh exactly one session.
 * @param {number|null} ms
 * @returns {void}
 */
function _setSessionUsageRefreshBudgetMsForTests(ms) {
  _refreshBudgetMs = ms === null ? SESSION_USAGE_REFRESH_BUDGET_MS : ms;
}

/** The round of background refreshes now running, or `null`. There is only ever one. */
let _refreshRound = null;

/**
 * Refresh cached readings one session at a time, giving the event loop a turn
 * after each, until all are done or they have held the server for the budget
 * (#4035). Only the time a session holds the server counts, not the time spent
 * waiting for tmux.
 * @param {{session: object, identity: string}[]} waiting - The longest-waiting session first.
 * @param {(session: object, held: {ms: number}) => Promise<object>} computeOne
 * @returns {Promise<void>}
 */
async function _refreshOneByOne(waiting, computeOne) {
  const held = { ms: 0 };
  for (const { session, identity } of waiting) {
    try {
      const reading = await computeOne(session, held);
      _sessionUsageReadingCache.set(session.id, { reading, fetchedAtMs: Date.now(), identity });
    } catch (err) {
      log.warn('Background usage-reading refresh failed; keeping the last good reading', { session: session.id, error: err.message });
    }
    if (held.ms >= _refreshBudgetMs) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Whether a call's inputs are the plain production shape this cache exists
 * for (#3332) — same convention {@link _usageWindowsCacheEligible} already
 * uses for `getUsageWindows`: a call naming any of these injected seams is a
 * test asking for fresh, deterministic, uncached behavior, and always gets
 * a direct per-session computation with no cache involved at all.
 * @param {object} opts
 * @returns {boolean}
 */
function _sessionUsageReadingCacheEligible(opts) {
  return opts.capturePaneOutput === undefined
    && opts.getActiveModel === undefined
    && opts.getCalibration === undefined
    && opts.now === undefined;
}

/**
 * Discard every cached per-session usage reading (tests), and restore the
 * real TTL and refresh budget if a test changed them. A clean slate, not a
 * stale promise resolving into a map a later test reset, or a shortened TTL
 * leaking into a test that never touched it.
 * @returns {void}
 */
function _resetSessionUsageReadingCacheForTests() {
  _sessionUsageReadingCache.clear();
  _refreshRound = null;
  _effectiveSwrTtlMs = SESSION_USAGE_READING_SWR_TTL_MS;
  _refreshBudgetMs = SESSION_USAGE_REFRESH_BUDGET_MS;
}

/**
 * The cache's current contents (tests) — a copy, so a test cannot mutate
 * the live cache by holding onto what this returns.
 * @returns {Map<number, {reading: object, fetchedAtMs: number}>}
 */
function _sessionUsageReadingCacheForTests() {
  return new Map(_sessionUsageReadingCache);
}

/**
 * The background refresh currently in flight, if any (tests) — it runs
 * detached from the call that triggered it, so a test asserting on its
 * OUTCOME (what the cache holds once it finishes) must await this first
 * rather than racing the background work.
 * @returns {Promise<void>[]}
 */
function _pendingSessionUsageRevalidationsForTests() {
  return _refreshRound ? [_refreshRound] : [];
}

async function buildSessionUsageReadings(opts = {}) {
  const sessionsList = Array.isArray(opts.sessions) ? opts.sessions : [];
  const projectOf = (() => {
    const projects = opts.projects;
    if (projects && typeof projects.get === 'function') return (id) => projects.get(id) || null;
    const list = Array.isArray(projects) ? projects : [];
    return (id) => list.find((p) => p.id === id) || null;
  })();
  const capturePaneOutput = opts.capturePaneOutput || _defaultCapturePaneOutput;
  const getActiveModel = opts.getActiveModel || _defaultGetActiveModel;
  const getCal = opts.getCalibration || getCalibration;
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
  const thresholdPct = Number.isFinite(opts.lowUsageHandoffThresholdPct)
    ? opts.lowUsageHandoffThresholdPct : DEFAULT_LOW_USAGE_HANDOFF_THRESHOLD_PCT;
  const cacheEligible = _sessionUsageReadingCacheEligible(opts);

  const computeOne = async (session, held = { ms: 0 }) => {
    // What a call does before it first waits is time the server can do nothing else.
    const timed = (work) => {
      const startedAt = performance.now();
      try {
        return work();
      } finally {
        held.ms += performance.now() - startedAt;
      }
    };
    const project = projectOf(session.projectId);
    const engineId = session.engineId;
    // #3132 requirement 2 (PRR-B R1 BLOCKING 2): a Claude engine variant
    // (`claude-sonnet-reviewer`, or any future `claude-*` profile) must
    // still read its ACCOUNT-level quota from the shared `claude` bucket —
    // calibration and the probe both key on the bare provider name, never
    // on a per-variant engine id, so a per-variant id here would silently
    // look up a calibration/probe entry that was never written.
    const provider = /^claude(?:-|$)/i.test(engineId) ? 'claude' : engineId;

    let paneText = null;
    try {
      paneText = await timed(() => capturePaneOutput(session.tmuxSession));
    } catch (err) {
      log.warn('Failed to capture pane for a per-session usage reading', { session: session.id, error: err.message });
    }
    const { contextRemainingPct, weeklyRemainingPct: weeklyFromPane, fiveHourRemainingPct: fiveHourFromPane } = parseSessionTerminalUsage(paneText, engineId);

    let model = null;
    try {
      const observed = await timed(() => getActiveModel(engineId, session.tmuxSession, {
        projectPath: project && project.path,
        startedAtMs: _launchTimestampMs(session.startedAt)
      }));
      if (observed && typeof observed.model === 'string') model = observed.model;
    } catch (err) {
      log.warn('Failed to observe the active model for a per-session usage reading', { session: session.id, error: err.message });
    }

    // A live pane reading, where present, is preferred over the operator's
    // static calibration (#2787 Round 2 — verified live on three of this
    // fleet's own real Codex sessions on 2026-11-02): calibration fills each
    // gap only when the pane gave nothing for that window. The same holds for
    // the Codex 5-hour item (#3085), read from the pane only when present.
    let weeklyRemainingPct = weeklyFromPane;
    let fiveHourRemainingPct = fiveHourFromPane;
    let weeklyFromCal = false;
    let fiveHourFromCal = false;
    if (PROVIDERS.includes(provider)) {
      const cal = getCal(provider);
      if (cal) {
        if (weeklyRemainingPct === null && Number.isFinite(cal.weeklyPct)) { weeklyRemainingPct = cal.weeklyPct; weeklyFromCal = true; }
        if (fiveHourRemainingPct === null && Number.isFinite(cal.fiveHourPct)) { fiveHourRemainingPct = cal.fiveHourPct; fiveHourFromCal = true; }
      }
    }

    const hasContext = contextRemainingPct !== null;
    const hasPaneData = hasContext || weeklyFromPane !== null || fiveHourFromPane !== null;
    const hasCalibrationData = weeklyFromCal || fiveHourFromCal;
    // A session with NEITHER reading reports it plainly (#2787 Round 2,
    // Critic C4) rather than collapsing into 'provider-window' as an earlier
    // revision did — there is no provider-window reading to name when
    // calibration, too, came back empty.
    let source;
    if (!hasPaneData && !hasCalibrationData) source = 'none';
    else if (hasPaneData && hasCalibrationData) source = 'combined';
    else if (hasPaneData) source = 'terminal-statusline';
    else source = 'provider-window';

    const low = [];
    if (contextRemainingPct !== null && contextRemainingPct <= thresholdPct) low.push(`context ${contextRemainingPct}%`);
    if (weeklyRemainingPct !== null && weeklyRemainingPct <= thresholdPct) low.push(`weekly ${weeklyRemainingPct}%`);
    if (fiveHourRemainingPct !== null && fiveHourRemainingPct <= thresholdPct) low.push(`5-hour ${fiveHourRemainingPct}%`);

    return {
      sessionId: session.id,
      projectId: session.projectId,
      projectName: project ? project.name : null,
      engine: engineId,
      model,
      provider,
      contextRemainingPct,
      weeklyRemainingPct,
      fiveHourRemainingPct,
      lowUsageHandOffRecommended: low.length > 0,
      handOffReason: low.length > 0 ? `${low.join(', ')} at or below the ${thresholdPct}% hand-off threshold` : null,
      source,
      observedAt: source === 'none' ? null : new Date(nowMs).toISOString()
    };
  };

  if (!cacheEligible) {
    // A test named one of the injected seams: always compute fresh, same
    // behavior as before this cache existed.
    return Promise.all(sessionsList.map((session) => computeOne(session)));
  }

  const stale = [];
  const readings = sessionsList.map(async (session) => {
    // A session's numeric id is not forever unique: a wrapped session's row
    // can be deleted, and the next session to start can be assigned the
    // SAME id back. `identity` catches that — it is not merely a test
    // fixture concern, it is a real production correctness bug a bare
    // `session.id` key would have (serving an ended session's cached
    // reading to a brand-new, unrelated session that happened to reuse its
    // id before the TTL expired). `tmuxSession` + `startedAt` together
    // distinguish one session's lifetime from another's even when the id
    // is reused; neither changes for the life of a single session.
    const identity = `${session.tmuxSession}\u0000${session.startedAt}`;
    const cached = _sessionUsageReadingCache.get(session.id);
    if (cached && cached.identity === identity) {
      // Stale-while-revalidate: serve the cached reading now, and refresh it
      // in the background for the NEXT call — never let a caller block on a
      // capture when a usable, if slightly older, answer already exists.
      if (nowMs - cached.fetchedAtMs >= _effectiveSwrTtlMs) stale.push({ session, identity, fetchedAtMs: cached.fetchedAtMs });
      return cached.reading;
    }
    // No valid cache for this session yet (never cached, or the id was
    // reused by a different session since): this call pays for the real
    // capture, same as before this cache existed, and populates the cache
    // so the NEXT call within the TTL is free.
    const reading = await computeOne(session);
    _sessionUsageReadingCache.set(session.id, { reading, fetchedAtMs: Date.now(), identity });
    return reading;
  });
  // One round at a time: a call arriving while one runs starts no second capture
  // of the same session. Whatever a round leaves undone is then the longest-
  // waiting, so the next round begins with it.
  if (stale.length > 0 && !_refreshRound) {
    stale.sort((a, b) => a.fetchedAtMs - b.fetchedAtMs);
    const round = _refreshOneByOne(stale, computeOne).finally(() => { if (_refreshRound === round) _refreshRound = null; });
    _refreshRound = round;
  }
  return Promise.all(readings);
}

/**
 * The real pane capture {@link buildSessionUsageReadings} uses absent an
 * injected seam: `tmux.readPaneAsync`'s own lines, newline-joined — the exact
 * same capture `lib/activity-observer.js` and `lib/tmux.js`'s own async
 * readers use, never a second, independent tmux invocation. A capture failure
 * (dead session, timeout) resolves `null` rather than throwing, since one
 * unreadable pane must not take the whole fleet-wide reading down.
 * @param {string} tmuxSession
 * @returns {Promise<string|null>}
 */
async function _defaultCapturePaneOutput(tmuxSession) {
  // Lazy: a caller that always injects `capturePaneOutput` (every test) must
  // never pay for requiring tmux at all.
  const tmux = require('./tmux');
  try {
    const { cap } = await tmux.readPaneAsync(tmuxSession, { lines: 10 });
    return (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : null;
  } catch {
    return null;
  }
}

/**
 * The real active-model reader {@link buildSessionUsageReadings} uses absent
 * an injected seam: `lib/profile-reconciler.js`'s own trusted-source reader —
 * the engine's out-of-band transcript record, the same one `lib/model-switch.js`
 * already uses for live model detection, never a parse of pane text.
 * @param {string} engineId
 * @param {string} tmuxSession
 * @param {object} deps
 * @returns {Promise<{engine: string, model: string}|null>}
 */
async function _defaultGetActiveModel(engineId, tmuxSession, deps) {
  // Lazy, same reason as `_defaultCapturePaneOutput`.
  const profileReconciler = require('./profile-reconciler');
  return profileReconciler._observeViaTrustedSource(engineId, tmuxSession, deps);
}

/**
 * `store.sessions`' own `startedAt` is a SQLite `datetime('now')` STRING
 * (`lib/store/_schema.js`), never epoch ms — the same fact
 * `lib/model-switch.js` already converts for, via this exact function, before
 * handing it to a trusted-source reader that fails CLOSED
 * (`Number.isFinite(deps.startedAtMs)`) on anything else. Passing the raw
 * string straight through, as an earlier version of this function did, means
 * `getActiveModel`'s own default path always observes `null` in
 * production — invisible to a test that stubs `getActiveModel` directly,
 * which is exactly why the conversion lives HERE, not inside
 * {@link _defaultGetActiveModel}: every caller of `getActiveModel`, stubbed
 * or real, now sees the same already-numeric `startedAtMs`.
 * @param {*} startedAt - `session.startedAt`, as `store.sessions` serves it.
 * @returns {number} Epoch ms, or `NaN` when unparseable — `deps.startedAtMs`
 *   is simply not finite then, the same as an omitted one.
 */
function _launchTimestampMs(startedAt) {
  // Lazy, same reason as `_defaultCapturePaneOutput`.
  const profileReconciler = require('./profile-reconciler');
  return profileReconciler.parseLaunchTimestampMs(startedAt);
}

// ── #3132 backend: automated under-the-hood CLI `/usage`/`/status` probe ──
//
// Unlike {@link buildSessionUsageReadings} (a LIVE session's own pane,
// opportunistic, only ever answers while that session happens to be open),
// this probe is deliberate: it runs the CLI itself, on a schedule, so the
// footer meter has a reading even when every Builder session is wrapped.
// Verified empirically against the three real CLIs installed on this
// machine (2026-11-16), never assumed from documentation:
//  - `claude -p "/usage"` runs the local `/usage` command non-interactively
//    (no model tokens spent) and prints "Current week (all models): NN%
//    used · resets <Month> <D> at <h>:<mm><am|pm> (<tz>)" plus a parallel
//    "Current week (Fable): NN% used · ..." line.
//  - `agy -p "/usage"` (Antigravity's real binary name; `antigravity` is
//    not on PATH) does the same, printing one tab-separated row per
//    (model family, window) pair: "<family>\t<Weekly|Five Hour> Limit
//    Remaining\t<N>%\t<ISO reset>".
//  - `codex` has no non-interactive local command for this; its own
//    always-visible TUI status row ALREADY carries "Context NN% left ·
//    weekly NN% left" the moment the TUI renders, with nothing typed and no
//    prompt sent — so a disposable "utility" tmux session that starts
//    `codex`, waits for that footer, and is torn down right after reads it
//    for free. {@link parseSessionTerminalUsage} already parses this exact
//    shape (proven live by #2787/#3085); this module reuses it rather than
//    duplicating the regex.
//
// Scope note (flagged to TC-Lane-PM, Car V651-W1-B, 2026-11-17): the issue
// asks for SQLite persistence. A real table needs a new migration in
// `lib/store/_schema.js` plus a `store.usageProbe` namespace in
// `lib/store.js` — neither file is in this car's allowed scope, and the
// dispatch forbids creating new files. {@link _defaultProbeStore} is a
// durable flat-file store behind the exact `{get, set}` seam
// {@link _defaultStore} already uses for `usage_calibration`, so swapping in
// a real SQLite-backed store once scope is amended is a one-line change in
// that one function, not a redesign of anything that calls it.

/** The refresh cadences #3132 asks for; `manual` runs no background timer at all. */
const USAGE_PROBE_INTERVALS = Object.freeze({
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  manual: null
});

/** #3132's own choice ("30-minute active schedule"). */
const DEFAULT_USAGE_PROBE_INTERVAL = '30m';

/** Honest tri-state #3132 asks for: a probe result never claims `'configured'` on a failure it cannot explain. */
const USAGE_PROBE_STATUSES = Object.freeze(['configured', 'not-present', 'not-configured']);

/** The real binary each provider's probe shells out to — `antigravity` is not on PATH; the Antigravity CLI's real name is `agy`. */
const USAGE_PROBE_BINARY = Object.freeze({ claude: 'claude', codex: 'codex', antigravity: 'agy', grok: 'grok' });

/** Claude's own option for a `-p` run that saves no transcript. */
const CLAUDE_NO_TRANSCRIPT_FLAG = '--no-session-persistence';

/**
 * A Claude CLI too old for {@link CLAUDE_NO_TRANSCRIPT_FLAG} refusing it:
 * `error: unknown option '--no-session-persistence'`. The flag has to follow
 * "unknown option" on the same line, because Node repeats the whole command
 * line in `err.message` and so names the flag in every failure.
 */
const CLAUDE_NO_TRANSCRIPT_REFUSED_RE = /unknown option[^\n]*--no-session-persistence/i;

/** Month-name (3+ letters, any case) to 1-12, for parsing a CLI's human reset text. */
const _MONTH_NUMBERS = Object.freeze({
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
});

/**
 * `Current week (all models): NN% used · resets <Month> <D> at <h>[:<mm>]<am|pm> (<tz>)`
 * — verified live (`claude -p "/usage"`, 2026-11-16, two separate
 * invocations minutes apart): the `:<mm>` clause itself is sometimes absent
 * ("at 5am", not "at 4:59am") — the CLI's own text, not a capture artifact,
 * confirmed by re-running it a second time and seeing the same reset instant
 * render both ways. Minutes default to `:00` when absent; see
 * {@link _resolveCliResetAtMs}. The reset clause as a whole is optional in
 * the pattern only because a future CLI revision dropping it must not break
 * the percentage read.
 *
 * Other parts can stand between the percentage and the reset time: Claude Code
 * 2.1.358 prints `NN% used · day 3 of 7 · resets …` on this line (#3936). Any
 * such part is skipped, whatever it says, but only up to the end of the line,
 * so a line without a reset time never takes the next line's.
 *
 * A comma can stand in place of "at" (`Sep 28, 11am`). macOS writes the date
 * with "at"; Claude Code 2.1.283 on Windows printed the comma (#3990).
 */
const CLAUDE_USAGE_CLI_WEEKLY_RE = /Current week \(all models\):\s*(\d{1,3})%\s*used(?:[^\n]*?·\s*resets\s+([A-Za-z]{3,9})\s+(\d{1,2})(?:\s+at|,)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\))?/i;

/** Same shape as {@link CLAUDE_USAGE_CLI_WEEKLY_RE}, Claude's "Fable" sub-tier line. */
const CLAUDE_USAGE_CLI_FABLE_RE = /Current week \(Fable\):\s*(\d{1,3})%\s*used(?:[^\n]*?·\s*resets\s+([A-Za-z]{3,9})\s+(\d{1,2})(?:\s+at|,)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\))?/i;

/**
 * The 5-hour session window's line, same reset-clause shape as {@link
 * CLAUDE_USAGE_CLI_WEEKLY_RE}. Claude Code labels it `Current session:`, and
 * prints no such line for some accounts (#3990). The other labels, "session
 * (5h)", "session (5-hour)", "session (five-hour)", "5-hour" and "five-hour",
 * come from Car V654-W1-B's dispatch and were never seen from the real CLI;
 * those tolerate free text before the colon. Anything else in the brackets is
 * not matched: Claude names one model's limit that way on the weekly lines,
 * as in "Current week (Fable)".
 */
const CLAUDE_USAGE_CLI_FIVE_HOUR_RE = /Current\s+(?:session(?=:)|session\s*\(\s*(?:5h|5-hour|five-hour)\s*\)|5-hour|five-hour)[^:\n]*:\s*(\d{1,3})%\s*used(?:[^\n]*?·\s*resets\s+([A-Za-z]{3,9})\s+(\d{1,2})(?:\s+at|,)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\))?/i;

/**
 * An epoch instant from a CLI's own "resets <Month> <D> at <h>:<mm><am|pm>
 * (<tz>)" text, or `null` when the reset clause is absent or names a time
 * zone this function was not told how to convert. Deliberately refuses
 * rather than guesses on an unrecognized zone — `pacificWallClockToUtcMs`
 * is the only conversion this module carries, and misreading a different
 * zone as Pacific would silently shift every reset time it fed.
 * @param {number} nowMs - Clock; the resolved year is whichever of "this
 *   year" or "next year" lands closest to (and not more than a day before) this.
 * @param {string|undefined} monthName
 * @param {string|undefined} day
 * @param {string|undefined} hour12
 * @param {string|undefined} minute
 * @param {string|undefined} ampm
 * @param {string|undefined} tzName
 * @returns {number|null}
 */
function _resolveCliResetAtMs(nowMs, monthName, day, hour12, minute, ampm, tzName) {
  if (!monthName || tzName !== TIME_ZONE) return null;
  const month = _MONTH_NUMBERS[monthName.slice(0, 3).toLowerCase()];
  if (!month) return null;
  let hour = Number(hour12) % 12;
  if (/pm/i.test(ampm)) hour += 12;
  // Absent minutes ("at 5am", not "at 4:59am") mean :00 — confirmed the
  // CLI's own text varies this way, not a capture artifact; see this
  // function's own doc comment.
  const minuteNum = minute === undefined ? 0 : Number(minute);
  const dayNum = Number(day);
  if (!Number.isFinite(minuteNum) || !Number.isFinite(dayNum)) return null;
  const year = pacificParts(nowMs).year;
  let candidate = pacificWallClockToUtcMs(year, month, dayNum, hour, minuteNum);
  // A reset more than a day in the past (relative to now) names next year's
  // occurrence, not this year's — the Dec -> Jan wrap.
  if (candidate < nowMs - 86400000) candidate = pacificWallClockToUtcMs(year + 1, month, dayNum, hour, minuteNum);
  return candidate;
}

/**
 * An epoch instant from Grok's own "Resets: <Month> <D>, <HH>:<MM>" text —
 * already 24-hour, so unlike {@link _resolveCliResetAtMs} there is no
 * am/pm to convert, and no timezone name is ever printed to check against
 * `TIME_ZONE` (assumed Pacific unconditionally, #3381 follow-up — the only
 * conversion this module carries, and the only zone the dispatch that added
 * this parsing named).
 * @param {number} nowMs - Clock; the resolved year is whichever of "this
 *   year" or "next year" lands closest to (and not more than a day before) this.
 * @param {string|undefined} monthName
 * @param {string|undefined} day
 * @param {string|undefined} hour24
 * @param {string|undefined} minute
 * @returns {number|null}
 */
function _resolveGrokResetAtMs(nowMs, monthName, day, hour24, minute) {
  if (!monthName) return null;
  const month = _MONTH_NUMBERS[monthName.slice(0, 3).toLowerCase()];
  if (!month) return null;
  const hourNum = Number(hour24);
  const minuteNum = Number(minute);
  const dayNum = Number(day);
  if (!Number.isFinite(hourNum) || !Number.isFinite(minuteNum) || !Number.isFinite(dayNum)) return null;
  const year = pacificParts(nowMs).year;
  let candidate = pacificWallClockToUtcMs(year, month, dayNum, hourNum, minuteNum);
  // A reset more than a day in the past (relative to now) names next year's
  // occurrence, not this year's — the Dec -> Jan wrap, same rule as
  // _resolveCliResetAtMs.
  if (candidate < nowMs - 86400000) candidate = pacificWallClockToUtcMs(year + 1, month, dayNum, hourNum, minuteNum);
  return candidate;
}

/** @param {number|null} ms @returns {string|null} */
function _isoOrNull(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Parse `claude -p "/usage"`'s own stdout (weekly/Fable lines verified live,
 * 2026-11-16; the 5-hour session line added for #3174/Car V654-W1-B, see
 * {@link CLAUDE_USAGE_CLI_FIVE_HOUR_RE}) into this module's probe shape, or
 * `null` when none of the three lines this probe looks for is present (a CLI
 * revision that changed the wording).
 * @param {string} stdout
 * @param {number} nowMs
 * @returns {({weeklyRemainingPct: number|null, weeklyResetAt: string|null, fiveHourRemainingPct: number|null, fiveHourResetAt: string|null, subTiers: object}|null)}
 */
function _parseClaudeUsageCli(stdout, nowMs) {
  const text = typeof stdout === 'string' ? stdout : '';
  const weekly = CLAUDE_USAGE_CLI_WEEKLY_RE.exec(text);
  const fable = CLAUDE_USAGE_CLI_FABLE_RE.exec(text);
  const fiveHour = CLAUDE_USAGE_CLI_FIVE_HOUR_RE.exec(text);
  if (!weekly && !fable && !fiveHour) return null;
  const out = { weeklyRemainingPct: null, weeklyResetAt: null, fiveHourRemainingPct: null, fiveHourResetAt: null, subTiers: {} };
  if (weekly) {
    const used = Number(weekly[1]);
    if (Number.isFinite(used)) out.weeklyRemainingPct = Math.max(0, 100 - used);
    out.weeklyResetAt = _isoOrNull(_resolveCliResetAtMs(nowMs, weekly[2], weekly[3], weekly[4], weekly[5], weekly[6], weekly[7]));
  }
  if (fable) {
    const used = Number(fable[1]);
    out.subTiers.fable = {
      weeklyRemainingPct: Number.isFinite(used) ? Math.max(0, 100 - used) : null,
      weeklyResetAt: _isoOrNull(_resolveCliResetAtMs(nowMs, fable[2], fable[3], fable[4], fable[5], fable[6], fable[7]))
    };
  }
  if (fiveHour) {
    const used = Number(fiveHour[1]);
    if (Number.isFinite(used)) out.fiveHourRemainingPct = Math.max(0, 100 - used);
    out.fiveHourResetAt = _isoOrNull(_resolveCliResetAtMs(nowMs, fiveHour[2], fiveHour[3], fiveHour[4], fiveHour[5], fiveHour[6], fiveHour[7]));
  }
  return out;
}

/**
 * A reset instant as a short countdown, for a display that wants "how long
 * until this resets" rather than a raw ISO timestamp — added for #3174/Car
 * V654-W1-B alongside {@link _parseClaudeUsageCli}'s new 5-hour reset field.
 * Deterministic: takes `nowMs` rather than reading the clock itself, so a
 * caller (and its tests) controls exactly what "now" means.
 * @param {string|null|undefined} resetAtIso - An ISO instant, or anything
 *   falsy/unparseable.
 * @param {number} nowMs - Clock.
 * @returns {string} `"resets in 4h 48m"` (under a day away), `"resets in 4d
 *   16h"` (a day or more away), or `""` when `resetAtIso` is null, not a
 *   string, unparseable, or already in the past (nothing left to count down).
 */
function formatResetCountdown(resetAtIso, nowMs) {
  if (typeof resetAtIso !== 'string' || !Number.isFinite(nowMs)) return '';
  const resetMs = Date.parse(resetAtIso);
  if (!Number.isFinite(resetMs)) return '';
  const diffMs = resetMs - nowMs;
  if (diffMs < 0) return '';
  const totalMinutes = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `resets in ${days}d ${hours}h`;
  return `resets in ${hours}h ${minutes}m`;
}

/**
 * Parse `agy -p "/usage"`'s own stdout (verified live, 2026-11-16): one
 * tab-separated `<family>\t<Weekly|Five Hour> Limit Remaining\t<N>%\t<ISO
 * reset>` row per (model family, window) pair. The top-level
 * weekly/fiveHour fields report the `Gemini Models` row — Antigravity's own
 * native quota, the provider-level number the footer meter shows; every
 * other family (seen live: "Claude and GPT models") is carried in
 * `subTiers` for a per-model drill-down, never dropped. The reset time can be
 * empty, as `agy` 1.6.4 leaves it for a limit at 100% (#3991); it is then null.
 * @param {string} stdout
 * @returns {(object|null)} `null` when no row parsed (a CLI revision that changed the format).
 */
function _parseAntigravityUsageCli(stdout) {
  const text = typeof stdout === 'string' ? stdout : '';
  const rows = [];
  for (const rawLine of text.split('\n')) {
    // Not `trim()`: a row with no reset time ends in a tab, and cutting that
    // off would leave it a column short (#3991).
    const line = rawLine.trimStart();
    if (!line) continue;
    const parts = line.split('\t').map((s) => s.trim());
    if (parts.length < 4) continue;
    const [family, windowLabel, pctRaw, resetRaw] = parts;
    const pctMatch = /^(\d{1,3})%$/.exec(pctRaw);
    if (!pctMatch) continue;
    const windowKind = /five\s*hour/i.test(windowLabel) ? 'fiveHour' : (/weekly/i.test(windowLabel) ? 'weekly' : null);
    if (!windowKind) continue;
    const resetMs = Date.parse(resetRaw);
    rows.push({ family, windowKind, remainingPct: Number(pctMatch[1]), resetAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null });
  }
  if (!rows.length) return null;
  const nativeRows = rows.filter((r) => /gemini/i.test(r.family));
  const weeklyRow = nativeRows.find((r) => r.windowKind === 'weekly');
  const fiveHourRow = nativeRows.find((r) => r.windowKind === 'fiveHour');
  const subTiers = {};
  for (const row of rows) {
    if (/gemini/i.test(row.family)) continue;
    const key = row.family.replace(/\s+/g, '-').toLowerCase();
    subTiers[key] = subTiers[key] || {};
    if (row.windowKind === 'weekly') { subTiers[key].weeklyRemainingPct = row.remainingPct; subTiers[key].weeklyResetAt = row.resetAt; }
    else { subTiers[key].fiveHourRemainingPct = row.remainingPct; subTiers[key].fiveHourResetAt = row.resetAt; }
  }
  return {
    weeklyRemainingPct: weeklyRow ? weeklyRow.remainingPct : null,
    weeklyResetAt: weeklyRow ? weeklyRow.resetAt : null,
    fiveHourRemainingPct: fiveHourRow ? fiveHourRow.remainingPct : null,
    fiveHourResetAt: fiveHourRow ? fiveHourRow.resetAt : null,
    subTiers
  };
}

/** `setTimeout` as a `Promise`, for the probe's own startup waits. @param {number} ms @returns {Promise<void>} */
function _delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `child_process.execFile`, promisified — this module's own async probe
 * seam (`deps.execFileAsync`), never a second independent implementation a
 * test would have to stub differently from the sync one `_computeUsageWindows`
 * already uses elsewhere in this file.
 *
 * The child's input is closed as soon as it starts. `execFile` would leave it
 * open with nothing ever written to it, and `claude -p` waits 3 seconds for
 * input before it answers (#3937).
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [options]
 * @returns {Promise<string>} stdout.
 */
function _execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });
    // A child that could not be created for lack of file handles has no
    // `stdin`; the callback above reports why. The listener keeps an error on
    // the stream from ending the server, as `closeStdin` does in lib/exec.js.
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end();
    }
  });
}

/**
 * The fixed working directory this probe starts `provider`'s CLI in — never
 * a fresh scratch directory per call, so a CLI that asks a one-time "trust
 * this folder?" question (Codex does, verified live) asks it at most once
 * ever on this machine, not once per probe cycle.
 * @param {string} provider
 * @returns {string}
 */
function _usageProbeWorkdir(provider) {
  const tangleclawHome = require('./tangleclaw-home');
  const dir = path.join(tangleclawHome.baseDir(), 'usage-probe', provider);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Run `binary -p "/usage"` (Claude, Antigravity) — a non-interactive local
 * command, never a model turn, confirmed by its own instant-return latency
 * live on this machine for both.
 *
 * Starts nothing without an absolute `deps.workdir` (#3931). A child given no
 * `cwd` inherits this process's own: the server's checkout, or the checkout a
 * test runs in. Claude opens a new session there, so each probe ran that
 * folder's `SessionStart` hooks, which can reset the notes of a session still
 * at work in it, and saved one more transcript.
 *
 * Claude is also asked to save no transcript at all. A CLI too old for that
 * option exits without running, and is started once more without it.
 * @param {string} binary
 * @param {number} timeoutMs
 * @param {object} deps - `workdir`: the absolute directory to run in. Seam:
 *   `execFileAsync`.
 * @returns {Promise<{ok: true, stdout: string}|{ok: false, error: Error}>}
 */
async function _probeCliUsageViaPrint(binary, timeoutMs, deps) {
  const { workdir } = deps;
  if (typeof workdir !== 'string' || !path.isAbsolute(workdir)) {
    return { ok: false, error: new Error(`${binary} -p "/usage" was not started: its working directory must be an absolute path, not ${JSON.stringify(workdir)}`) };
  }
  const execFileAsync = deps.execFileAsync || _execFileAsync;
  const run = (args) => execFileAsync(binary, args, { cwd: workdir, timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  const plainArgs = ['-p', '/usage'];
  const isClaude = binary === USAGE_PROBE_BINARY.claude;
  try {
    let stdout;
    try {
      stdout = await run(isClaude ? [...plainArgs, CLAUDE_NO_TRANSCRIPT_FLAG] : plainArgs);
    } catch (err) {
      if (!isClaude || !CLAUDE_NO_TRANSCRIPT_REFUSED_RE.test(`${err.stderr}\n${err.message}`)) throw err;
      log.debug('This Claude CLI cannot skip saving a transcript; running the usage probe once more without that option', { flag: CLAUDE_NO_TRANSCRIPT_FLAG });
      stdout = await run(plainArgs);
    }
    return { ok: true, stdout: String(stdout) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/**
 * Codex's own probe: no non-interactive local command exists for it (checked
 * live; `codex exec`/`codex doctor` neither one surfaces quota), but its
 * TUI's own always-visible status row already carries "Context NN% left ·
 * weekly NN% left" the instant it renders — nothing typed, no prompt sent.
 * Starts a disposable utility session in `provider`'s fixed work directory
 * (so Codex's one-time "trust this folder?" dialog, if it appears, is
 * handled at most once ever), widens it past the default 80 columns (the
 * status row truncates with "…" below that, verified live), waits for the
 * TUI to render, dismisses the trust dialog if present, captures the pane,
 * and tears the session down in every case (`finally`) so a disposable
 * probe session never accumulates across cycles.
 * @param {object} deps - Seams: `tmux`, `execFileAsync`, `sessionName`,
 *   `workdir`, `startupDelayMs`, `trustDelayMs`.
 * @returns {Promise<(object|null)>} `null` when the pane carried no
 *   recognizable quota item (`parseSessionTerminalUsage` found neither).
 */
async function _probeCodexUsageViaUtilitySession(deps) {
  const tmux = deps.tmux || require('./tmux');
  const execFileAsync = deps.execFileAsync || _execFileAsync;
  const sessionName = deps.sessionName || 'tc-util-codex';
  const workdir = deps.workdir || _usageProbeWorkdir('codex');
  if (tmux.hasSession(sessionName)) {
    try { tmux.killSession(sessionName); } catch (err) { log.warn('Could not clear a stale usage-probe session', { sessionName, error: err.message }); }
  }
  tmux.createSession(sessionName, { cwd: workdir, command: USAGE_PROBE_BINARY.codex });
  try {
    // `createSession` has no width/height option (lib/tmux.js) — a detached
    // session with no attached client otherwise defaults to 80 columns,
    // which truncates Codex's own status row before the weekly figure
    // (verified live: "Context 100% left · weekly 10…").
    try {
      await execFileAsync('tmux', ['resize-window', '-t', sessionName, '-x', '220', '-y', '50']);
    } catch (err) {
      log.warn('Could not widen the Codex usage-probe pane; its status row may be truncated', { error: err.message });
    }
    await _delay(Number.isFinite(deps.startupDelayMs) ? deps.startupDelayMs : 4000);
    let { cap } = await tmux.readPaneAsync(sessionName, { lines: 15, timeout: 5000 });
    let text = (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : '';
    if (/Trust this folder/i.test(text)) {
      tmux.sendRawKey(sessionName, '1');
      tmux.sendRawKey(sessionName, 'Enter');
      await _delay(Number.isFinite(deps.trustDelayMs) ? deps.trustDelayMs : 4000);
      ({ cap } = await tmux.readPaneAsync(sessionName, { lines: 15, timeout: 5000 }));
      text = (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : '';
    }
    const parsed = parseSessionTerminalUsage(text, 'codex');
    if (parsed.source === null) return null;
    return {
      weeklyRemainingPct: parsed.weeklyRemainingPct,
      weeklyResetAt: null,
      fiveHourRemainingPct: parsed.fiveHourRemainingPct,
      fiveHourResetAt: null,
      subTiers: {}
    };
  } finally {
    try { tmux.killSession(sessionName); } catch (err) { log.warn('Could not tear down the Codex usage-probe session', { sessionName, error: err.message }); }
  }
}

/**
 * The REAL SuperGrok `/usage` modal's weekly progress bar — captured live
 * (#3381 follow-up, Operator's own paid SuperGrok account, 2026-11-29):
 * ```
 * │  Weekly limit (SuperGrok)
 * │
 * │  ██░░░░░░░░░░░░░░░░░░░░░░░░░░░░  6%
 * │  Resets: November 29, 22:15
 * ```
 * The bar + percentage is USED quota (2 of 30 blocks filled = 6% used, not
 * 6% left) — `weeklyRemainingPct = Math.max(0, 100 - usedPct)`.
 */
const GROK_USAGE_WEEKLY_BAR_RE = /Weekly limit(?:\s*\([^)]+\))?[\s\S]*?[█░▓▒]{4,}\s+(\d{1,3})%/i;
/**
 * `Resets: <Month> <D>, <HH>:<MM>` from the same real SuperGrok modal — 24-
 * hour time, no explicit timezone shown at all (assumed Pacific, same as
 * every other reset this module resolves — see {@link _resolveGrokResetAtMs}).
 */
const GROK_USAGE_RESETS_24H_RE = /Resets:\s*([A-Za-z]{3,9})\s+(\d{1,2}),\s*(\d{1,2}):(\d{2})/i;
/** A labeled weekly-remaining percentage, paid-tier `/usage` modal (#3381). */
const GROK_USAGE_WEEKLY_LEFT_RE = /Weekly limit left:\s*(\d{1,3})%/i;
const GROK_USAGE_WEEKLY_REMAINING_RE = /(?:Weekly|Current week)[^:\n]*:\s*(\d{1,3})%\s*(?:left|remaining)/i;
const GROK_USAGE_WEEKLY_USED_RE = /(\d{1,3})%\s*used/i;
/** A labeled 5-hour-remaining percentage, same three shapes as weekly. */
const GROK_USAGE_FIVE_HOUR_LEFT_RE = /5-?[Hh]our limit left:\s*(\d{1,3})%/i;
const GROK_USAGE_FIVE_HOUR_REMAINING_RE = /(?:5-?hour|five-?hour)[^:\n]*:\s*(\d{1,3})%\s*(?:left|remaining)/i;
/** `Next reset: <freeform text>`, up to a newline or a box-drawing border. */
const GROK_USAGE_NEXT_RESET_RE = /Next reset:\s*([^\n│┃]+)/i;
/**
 * The explicit weekly-limit exhaustion banner — one of the two real strings
 * `grok` 1.0.92 ships (confirmed against its own binary string table,
 * `crates/codegen/xai-grok-shell/src/extensions/usage.rs`: `"You hit your
 * weekly limit."`; PRR-B R1/#3381 — three earlier speculative phrasings,
 * "credit limit"/"spending cap"/"run out of credits", do not appear in that
 * table and have been removed). This ONE is explicitly a WEEKLY quota
 * exhaustion, so mapping it to `weeklyRemainingPct: 0` is sound.
 */
const GROK_USAGE_WEEKLY_EXHAUSTED_RE = /You hit your weekly limit/i;
/**
 * The generic free-usage-limit exhaustion banner — the OTHER real string
 * from the same table, `"You hit your free usage limit."`. Deliberately
 * NOT mapped to `weeklyRemainingPct: 0` (PRR-B R2/#3381): this text
 * establishes only that SOME free allotment is exhausted, never that it is
 * specifically a WEEKLY window or when (if ever) it resets — mapping it to
 * a weekly percentage would be the exact same category-to-weekly inference
 * PRR-B R1 already found and removed, just a narrower instance of it.
 * Reported as an honest `note` with the percentage left `null` instead.
 */
const GROK_USAGE_FREE_EXHAUSTED_RE = /You hit your free usage limit/i;
/**
 * The Free promotional tier's own `/usage` modal — captured live on `grok`
 * 1.0.92 in session `grok-test`, 2026-11-29 (see this function's own doc
 * comment for the full pane). No numeric weekly/5-hour line is printed at
 * all; this account state is reported honestly via `note`, never guessed
 * at a percentage (PRR-B R1/#3381, PM Ruling, Option A).
 */
const GROK_USAGE_FREE_TIER_RE = /Unlock all features with SuperGrok/i;

/**
 * Parse Grok's `/usage` modal pane (or whatever it rendered instead), into
 * this module's probe shape, or `null` when nothing recognizable is present
 * at all.
 *
 * Checked in this order, matching the displays Grok can render for `/usage`
 * (they are not expected to co-occur):
 *   0. **The REAL SuperGrok `/usage` modal** ({@link GROK_USAGE_WEEKLY_BAR_RE}):
 *      a progress bar reporting USED quota (inverted to remaining) and a
 *      24-hour `Resets: <Month> <D>, <HH>:<MM>` line, resolved via
 *      {@link _resolveGrokResetAtMs} — live-captured on the Operator's own
 *      paid SuperGrok account (#3381 follow-up, 2026-11-29). Checked first
 *      since it is the one shape this function has actually been verified
 *      against a real paid-tier pane.
 *   1. **The speculative "Weekly limit left: NN%" shape**: a literal weekly
 *      (and, if present, 5-hour) remaining/used percentage, plus `Next
 *      reset` if parseable as a date. `"Weekly limit left: "` and
 *      `"Next reset: "` are confirmed real labels from `grok` 1.0.92's own
 *      binary string table (`crates/codegen/xai-grok-shell/src/extensions/
 *      usage.rs`), but this exact surrounding format (a literal `NN%` right
 *      after the colon, rather than the bar above) has not itself been seen
 *      in a live capture — kept as a fallback in case a different `/usage`
 *      rendering mode uses it. That table also carries `"Monthly limit"`,
 *      `"Pay-as-you-go limit left: "` and `"Credits left: "` for OTHER
 *      account/plan shapes this function does
 *      not parse (not asked for by #3381's dispatch or its PM ruling;
 *      noted here so a future car knows they exist rather than rediscovering
 *      them from the same string table).
 *   2. **Exhaustion banners** — two distinct real strings, handled
 *      differently (PRR-B R2/#3381, a narrower repeat of the same
 *      category-to-weekly inference R1 found): `"You hit your weekly
 *      limit."` explicitly names a WEEKLY window, so it maps to
 *      `weeklyRemainingPct: 0`. `"You hit your free usage limit."` is
 *      generic — it establishes only that some free allotment is gone,
 *      never that it is weekly or when it resets — so it stays `note`-only
 *      with the percentage left `null`, exactly like the Free-tier modal
 *      below.
 *   3. **Free promotional tier**: `/usage` prints no numeric weekly/5-hour
 *      line at all, just an upgrade pitch — captured live on `grok` 1.0.92
 *      (session `grok-test`, 2026-11-29):
 *      ```
 *      main ~/D/Projects/grok-test [Click here to Upgrade]   39k / 256k │ [Dashboard]
 *      ┃  Unlock all features with SuperGrok.
 *      ┃  1 (○) Upgrade to SuperGrok        For everyday coding and productivity tasks
 *      ┃  2 (○) Upgrade to SuperGrok Plus   Significantly higher usage and rate limits
 *      ┃  3 (○) Upgrade to SuperGrok Heavy  Get the most out of Grok Build. Highest usage limits.
 *      ┃  ↑/↓ navigate · y copy   Enter:submit
 *      ```
 *      The `39k / 256k │ [Dashboard]` fragment is the tmux status bar's own
 *      LIVE CONTEXT-WINDOW meter (how much of THIS conversation's context is
 *      used), not part of the `/usage` modal and not a weekly-quota reading
 *      at all — conflating the two was PRR-B R1's BLOCKING finding on this
 *      PR's first revision (#3381): a long conversation's context fullness
 *      and a weekly rate-limit quota are unrelated measurements, and
 *      `_refreshUsageProbeUncached` persists `weeklyRemainingPct` into
 *      `usage_calibration` as if it were the latter (#3132 Req 2 forbids
 *      exactly this substitution). So neither the context meter nor a
 *      fabricated `100%` is used here: `weeklyRemainingPct`/
 *      `fiveHourRemainingPct` stay `null`, and the honest account state is
 *      carried in `note` instead, which `_runUsageProbe` passes through as
 *      the probe result's own `error`/note field.
 * @param {string} text - The captured pane, joined.
 * @param {number} nowMs
 * @returns {({weeklyRemainingPct: number|null, weeklyResetAt: string|null, fiveHourRemainingPct: number|null, fiveHourResetAt: string|null, subTiers: object, note?: string}|null)}
 */
function _parseGrokUsagePane(text, nowMs) {
  const out = { weeklyRemainingPct: null, weeklyResetAt: null, fiveHourRemainingPct: null, fiveHourResetAt: null, subTiers: {} };

  // The REAL SuperGrok modal's progress bar (#3381 follow-up, live-captured
  // on the Operator's own paid account) — checked first, since this is the
  // one shape actually verified against a real paid-tier pane.
  const weeklyBar = GROK_USAGE_WEEKLY_BAR_RE.exec(text);
  if (weeklyBar) {
    out.weeklyRemainingPct = Math.max(0, 100 - Number(weeklyBar[1]));
    const resets = GROK_USAGE_RESETS_24H_RE.exec(text);
    if (resets) out.weeklyResetAt = _isoOrNull(_resolveGrokResetAtMs(nowMs, resets[1], resets[2], resets[3], resets[4]));
    return out;
  }

  const weeklyLeft = GROK_USAGE_WEEKLY_LEFT_RE.exec(text) || GROK_USAGE_WEEKLY_REMAINING_RE.exec(text);
  const weeklyUsed = !weeklyLeft ? GROK_USAGE_WEEKLY_USED_RE.exec(text) : null;
  if (weeklyLeft || weeklyUsed) {
    out.weeklyRemainingPct = weeklyLeft ? Number(weeklyLeft[1]) : Math.max(0, 100 - Number(weeklyUsed[1]));
    const fiveHour = GROK_USAGE_FIVE_HOUR_LEFT_RE.exec(text) || GROK_USAGE_FIVE_HOUR_REMAINING_RE.exec(text);
    if (fiveHour) out.fiveHourRemainingPct = Number(fiveHour[1]);
    const nextReset = GROK_USAGE_NEXT_RESET_RE.exec(text);
    if (nextReset) out.weeklyResetAt = _isoOrNull(Date.parse(nextReset[1].trim()));
    return out;
  }

  if (GROK_USAGE_WEEKLY_EXHAUSTED_RE.test(text)) {
    out.weeklyRemainingPct = 0;
    return out;
  }

  if (GROK_USAGE_FREE_EXHAUSTED_RE.test(text)) {
    out.note = 'Grok reports the free usage limit was hit; no weekly window or reset is established by this message.';
    return out;
  }

  if (GROK_USAGE_FREE_TIER_RE.test(text)) {
    out.note = 'Free promotional tier — /usage reports no percentage limit until upgraded to SuperGrok.';
    return out;
  }
  return null;
}

/**
 * Grok's own probe: no non-interactive local command exists for it (same
 * reason as Codex — checked against the dispatch's own notes, #3381), so a
 * disposable `tc-util-grok` utility session runs with the lowest-usage model
 * flags, sends `/usage`, and its rendered modal (or whatever it rendered
 * instead — see {@link _parseGrokUsagePane}) is read back. Same shape as
 * {@link _probeCodexUsageViaUtilitySession}: fixed work directory (one-time
 * trust prompt handled at most once ever), widened window, torn down in
 * every case.
 *
 * Grok's own startup flow can show EITHER a folder-trust prompt OR a home
 * menu (`Resume session` / `New worktree`) before the composer renders — both
 * dismissed with a single Enter (the trust prompt defaults to "yes", the
 * home menu's first item is the one this probe wants). And unlike Codex's
 * instant status row, sending `/usage` can leave the composer showing
 * `│ ❯ /usage` a moment longer before the modal actually renders — one more
 * Enter plus a short wait covers that.
 * @param {object} deps - Seams: `tmux`, `execFileAsync`, `sessionName`,
 *   `workdir`, `startupDelayMs`, `trustDelayMs`, `usageDelayMs`, `now`.
 * @returns {Promise<(object|null)>} `null` when the pane carried no
 *   recognizable usage reading at all.
 */
async function _probeGrokUsageViaUtilitySession(deps) {
  const tmux = deps.tmux || require('./tmux');
  const execFileAsync = deps.execFileAsync || _execFileAsync;
  const sessionName = deps.sessionName || 'tc-util-grok';
  const workdir = deps.workdir || _usageProbeWorkdir('grok');
  const nowMs = Number.isFinite(deps.now) ? deps.now : Date.now();
  if (tmux.hasSession(sessionName)) {
    try { tmux.killSession(sessionName); } catch (err) { log.warn('Could not clear a stale usage-probe session', { sessionName, error: err.message }); }
  }
  tmux.createSession(sessionName, {
    cwd: workdir,
    command: `${USAGE_PROBE_BINARY.grok} --model grok-4.7 --reasoning-effort low --no-memory --no-subagents`
  });
  try {
    try {
      await execFileAsync('tmux', ['resize-window', '-t', sessionName, '-x', '220', '-y', '50']);
    } catch (err) {
      log.warn('Could not widen the Grok usage-probe pane; its /usage modal may be truncated', { error: err.message });
    }
    await _delay(Number.isFinite(deps.startupDelayMs) ? deps.startupDelayMs : 4000);
    let { cap } = await tmux.readPaneAsync(sessionName, { lines: 35, timeout: 5000 });
    let text = (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : '';
    if (/Do you trust the contents of this directory|Trust this folder/i.test(text)) {
      tmux.sendRawKey(sessionName, 'y');
      tmux.sendRawKey(sessionName, 'Enter');
      await _delay(Number.isFinite(deps.trustDelayMs) ? deps.trustDelayMs : 4000);
      ({ cap } = await tmux.readPaneAsync(sessionName, { lines: 35, timeout: 5000 }));
      text = (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : '';
    } else if (/Resume session|New worktree/i.test(text)) {
      tmux.sendRawKey(sessionName, 'Enter');
      await _delay(Number.isFinite(deps.trustDelayMs) ? deps.trustDelayMs : 4000);
      ({ cap } = await tmux.readPaneAsync(sessionName, { lines: 35, timeout: 5000 }));
      text = (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : '';
    }
    await tmux.sendKeysAsync(sessionName, '/usage', { engineId: 'grok', queue: true });
    await _delay(Number.isFinite(deps.usageDelayMs) ? deps.usageDelayMs : 2500);
    ({ cap } = await tmux.readPaneAsync(sessionName, { lines: 40, timeout: 5000 }));
    text = (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : '';
    if (/│\s*❯\s*\/usage/.test(text)) {
      tmux.sendRawKey(sessionName, 'Enter');
      await _delay(1500);
      ({ cap } = await tmux.readPaneAsync(sessionName, { lines: 40, timeout: 5000 }));
      text = (cap && Array.isArray(cap.lines)) ? cap.lines.join('\n') : '';
    }
    return _parseGrokUsagePane(text, nowMs);
  } finally {
    try { tmux.killSession(sessionName); } catch (err) { log.warn('Could not tear down the Grok usage-probe session', { sessionName, error: err.message }); }
  }
}

/**
 * Why a probe attempt failed, as one of #3132's own honest tri-state
 * classifications — never `'configured'` here; a caller that gets a usable
 * reading never calls this at all.
 *
 * `'not-configured'` is this function's fallback for anything it cannot
 * positively identify as "the binary is missing" — no logged-out capture of
 * any of these three CLIs was taken live to pin an exact message (doing so
 * would have cleared this machine's own real credentials), so an
 * unrecognized failure is classified the honest, conservative way rather
 * than guessed as `'configured'`.
 * @param {Error} err
 * @returns {'not-present'|'not-configured'}
 */
function _classifyUsageProbeFailure(err) {
  if (err && (err.code === 'ENOENT' || /command not found|no such file or directory/i.test(err.message || ''))) {
    return 'not-present';
  }
  return 'not-configured';
}

/**
 * One provider's probe result, in the shape {@link refreshUsageProbe} persists.
 * @param {string} provider
 * @param {'configured'|'not-present'|'not-configured'} status
 * @param {(object|null)} parsed - A parser's return shape, or `null`.
 * @param {number} nowMs
 * @param {'cli-print'|'cli-status-pane'} source
 * @param {string|null} note - A non-fatal note (parsed but empty) or the caught error's message.
 * @returns {object}
 */
function _probeResult(provider, status, parsed, nowMs, source, note) {
  if (!USAGE_PROBE_STATUSES.includes(status)) {
    throw new Error(`_probeResult: "${status}" is not one of ${USAGE_PROBE_STATUSES.join(', ')} — a probe result must never report an unrecognized status`);
  }
  return {
    provider,
    status,
    weeklyRemainingPct: parsed ? parsed.weeklyRemainingPct : null,
    weeklyResetAt: parsed ? parsed.weeklyResetAt : null,
    fiveHourRemainingPct: parsed ? parsed.fiveHourRemainingPct : null,
    fiveHourResetAt: parsed ? parsed.fiveHourResetAt : null,
    subTiers: parsed ? (parsed.subTiers || {}) : {},
    observedAt: new Date(nowMs).toISOString(),
    source: status === 'configured' ? source : 'none',
    error: note || null
  };
}

/**
 * Run one provider's probe end to end. Never throws — a probe failure is a
 * `'not-present'`/`'not-configured'` result, not an exception, so a
 * scheduled or fleet-wide refresh can always finish the providers it can
 * read even when one of them cannot be probed at all.
 *
 * Claude and Antigravity start in the provider's own fixed folder ({@link
 * _usageProbeWorkdir}), as Codex and Grok do. Left to inherit this process's
 * directory, every Claude probe opened a session in the server's checkout: its
 * `SessionStart` hooks ran and one more transcript was saved (#3931).
 * @param {string} provider
 * @param {object} [deps] - Forwarded to the provider's own prober; see
 *   {@link _probeCliUsageViaPrint} and {@link _probeCodexUsageViaUtilitySession}.
 *   `workdir` replaces the fixed folder for any provider.
 * @returns {Promise<object>}
 */
async function _runUsageProbe(provider, deps = {}) {
  const nowMs = Number.isFinite(deps.now) ? deps.now : Date.now();
  try {
    if (provider === 'codex') {
      const parsed = await _probeCodexUsageViaUtilitySession(deps);
      return _probeResult(provider, 'configured', parsed, nowMs, 'cli-status-pane',
        parsed ? null : 'The utility session ran but its status row carried no recognizable quota item.');
    }
    // #3373/#3381: Grok has no `<binary> -p "/usage"`-style CLI-print probe
    // mode at all (checked live) — like Codex, its usage is read back from a
    // disposable utility session's own rendered `/usage` modal instead of a
    // spawned-and-captured one-shot command.
    if (provider === 'grok') {
      const parsed = await _probeGrokUsageViaUtilitySession(deps);
      const note = parsed
        ? (parsed.note || null)
        : 'The Grok utility session ran /usage but carried no recognizable usage reading.';
      return _probeResult(provider, 'configured', parsed, nowMs, 'cli-status-pane', note);
    }
    const binary = USAGE_PROBE_BINARY[provider];
    const workdir = deps.workdir || _usageProbeWorkdir(provider);
    const res = await _probeCliUsageViaPrint(binary, deps.timeoutMs || 15000, { ...deps, workdir });
    if (!res.ok) throw res.error;
    const parsed = provider === 'claude' ? _parseClaudeUsageCli(res.stdout, nowMs) : _parseAntigravityUsageCli(res.stdout);
    return _probeResult(provider, 'configured', parsed, nowMs, 'cli-print',
      parsed ? null : `${binary} -p "/usage" ran but produced no recognizable output.`);
  } catch (err) {
    return _probeResult(provider, _classifyUsageProbeFailure(err), null, nowMs, 'none', err.message);
  }
}

/**
 * The probe-observation store {@link refreshUsageProbe}/{@link
 * getUsageProbeSnapshot} use absent an injected one: a durable flat JSON
 * file under this install's TangleClaw home directory, keyed by provider
 * (plus one `'_interval'` key for the configured refresh cadence) — see
 * this section's own file-header scope note for why this is not
 * `usage_calibration` or a new SQLite table. Mirrors {@link _defaultStore}'s
 * `{get, set}` shape exactly, so a caller (or a future swap to a real
 * `store.usageProbe`) never has to care which backs it.
 * @returns {{get: function(string): (object|null), set: function(string, object): void}}
 */
function _defaultProbeStore() {
  const tangleclawHome = require('./tangleclaw-home');
  const file = path.join(tangleclawHome.baseDir(), 'usage-probe-observations.json');
  const readAll = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch {
      return {};
    }
  };
  return {
    get: (key) => readAll()[key] || null,
    set: (key, value) => {
      const all = readAll();
      all[key] = value;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(all, null, 2));
    }
  };
}

/**
 * Run one provider's probe, persist the result, and — PM decision,
 * 2026-11-17 (Medusa, Car V651-W1-B) — feed a successful reading into
 * {@link calibrateUsage} too, so the EXISTING `getUsageWindows().calibration`
 * and `buildSessionUsageReadings` consumers see the probed value across a
 * session wrap without either one needing to learn about this probe at
 * all. A probe that found nothing (`weeklyRemainingPct` and
 * `fiveHourRemainingPct` both `null` — not-present/not-configured, or
 * configured but unparseable) never calls `calibrateUsage`: that function
 * itself refuses an input naming neither percentage, and a probe with
 * nothing to report should leave whatever calibration is already on file
 * alone rather than overwrite it with nulls.
 *
 * #3208 (BUG-003): a refresh that finds nothing must not overwrite a
 * PRIOR, genuinely-observed reading with nulls either — the popover and
 * footer pills would otherwise flash from a real percentage to "no data"
 * on every transient probe hiccup (a utility session slow to answer, a
 * CLI that printed nothing that one time). When the new probe has no
 * usable percentage AND the previous persisted result did, the previous
 * reading's percentages/resets/subTiers/source/status/observedAt are kept
 * verbatim, with `refreshDegraded: true` and `lastRefreshError` naming
 * why THIS attempt failed — so a consumer can show "still showing the
 * last good reading from <time>, refresh failed: <reason>" rather than a
 * blank state. A first-ever failure (no prior valid reading to fall back
 * to) still persists the raw result exactly as before — never fabricates
 * percentages that were never observed.
 * @param {string} provider
 * @param {object} [deps] - Seams: `probeStore`, `calibrationStore` (forwarded to
 *   {@link calibrateUsage}), plus everything {@link _runUsageProbe} forwards.
 * @returns {Promise<object>}
 */
async function _refreshUsageProbeUncached(provider, deps) {
  const probeStore = deps.probeStore || _defaultProbeStore();
  const prev = probeStore.get(provider) || null;
  const prevHasValidPct = Boolean(prev && (Number.isFinite(prev.weeklyRemainingPct) || Number.isFinite(prev.fiveHourRemainingPct)));

  const result = await _runUsageProbe(provider, deps);
  const hasWeekly = Number.isFinite(result.weeklyRemainingPct);
  const hasFiveHour = Number.isFinite(result.fiveHourRemainingPct);
  const resultHasValidPct = result.status === 'configured' && (hasWeekly || hasFiveHour);

  if (resultHasValidPct) {
    const toPersist = { ...result, lastSuccessObservedAt: result.observedAt, refreshDegraded: false, lastRefreshError: null };
    probeStore.set(provider, toPersist);
    calibrateUsage({
      provider,
      weeklyPct: hasWeekly ? result.weeklyRemainingPct : undefined,
      fiveHourPct: hasFiveHour ? result.fiveHourRemainingPct : undefined,
      calibratedAt: Date.parse(result.observedAt)
    }, deps);
    return toPersist;
  }

  if (prevHasValidPct) {
    const preserved = {
      ...prev,
      refreshDegraded: true,
      lastRefreshError: result.error || result.status || 'Usage probe refresh failed',
      lastRefreshAttemptedAt: result.observedAt,
      lastSuccessObservedAt: prev.lastSuccessObservedAt || prev.observedAt
    };
    probeStore.set(provider, preserved);
    return preserved;
  }

  probeStore.set(provider, result);
  return result;
}

/**
 * One in-flight {@link _refreshUsageProbeUncached} call per provider (PRR-B
 * R1 BLOCKING 1a): without this, two concurrent `refreshUsageProbe('codex')`
 * calls (the scheduler's own tick racing an operator's on-demand "↻
 * Refresh") would each independently kill-then-create the SAME
 * `tc-util-codex` session, each unaware of the other's teardown — the
 * second create can race the first's kill, or the first's `finally` kill
 * can tear down the session the SECOND call is still mid-read on.
 * @type {Map<string, Promise<object>>}
 */
const _inFlightProbes = new Map();

async function refreshUsageProbe(provider, deps = {}) {
  if (!PROVIDERS.includes(provider)) throw new Error(`refreshUsageProbe: unknown provider "${provider}"`);
  const existing = _inFlightProbes.get(provider);
  if (existing) return existing;
  const promise = _refreshUsageProbeUncached(provider, deps).finally(() => {
    // Only ever clears ITS OWN entry: by the time this runs, a later call
    // for the same provider (started after this one settled) already
    // holds a DIFFERENT promise under this key, which this must not erase.
    if (_inFlightProbes.get(provider) === promise) _inFlightProbes.delete(provider);
  });
  _inFlightProbes.set(provider, promise);
  return promise;
}

/** Test-only: clears every in-flight entry, so a failed test's leftover promise never leaks into the next one. @returns {void} */
function _resetInFlightProbesForTests() {
  _inFlightProbes.clear();
}

/**
 * Refresh every provider (#3132's `POST /api/usage/refresh` / `tc usage
 * refresh`), in parallel — one provider's probe taking the full Codex
 * utility-session startup cost never delays the other two.
 *
 * #3208: `Promise.allSettled`, not `Promise.all` — `_runUsageProbe` itself
 * never throws (every real failure already comes back as a `result`
 * object), but `refreshUsageProbe`'s own surrounding machinery
 * (`probeStore.get`/`.set`, `calibrateUsage`) can, and a single provider's
 * unexpected rejection must not take the other two providers' already-
 * successful results down with it, nor silently omit that provider from
 * the response. A rejected provider falls back to its own last-persisted
 * snapshot, marked degraded — or, lacking even that, a bare degraded
 * placeholder naming the rejection, so every provider key is always
 * present.
 * @param {object} [deps]
 * @returns {Promise<{claude: object, codex: object, antigravity: object}>}
 */
async function refreshAllUsageProbes(deps = {}) {
  const probeStore = deps.probeStore || _defaultProbeStore();
  const settled = await Promise.allSettled(PROVIDERS.map((provider) => refreshUsageProbe(provider, deps)));
  const out = {};
  settled.forEach((outcome, i) => {
    const provider = PROVIDERS[i];
    if (outcome.status === 'fulfilled') {
      out[provider] = outcome.value;
      return;
    }
    const message = (outcome.reason && outcome.reason.message) || String(outcome.reason);
    const nowIso = new Date().toISOString();
    // The rejection itself may have come from this SAME probeStore's own
    // `.set` (a write failure mid-refresh) — its `.get` reading back
    // whatever was already on file before that is a separate, unrelated
    // operation and should not be assumed to share the same fate; still
    // never let a reporting-step read crash the whole refresh if it does.
    let prev = null;
    try { prev = probeStore.get(provider); } catch { prev = null; }
    out[provider] = prev
      ? { ...prev, refreshDegraded: true, lastRefreshError: message, lastRefreshAttemptedAt: nowIso }
      : {
        provider, status: 'not-configured', weeklyRemainingPct: null, weeklyResetAt: null,
        fiveHourRemainingPct: null, fiveHourResetAt: null, subTiers: {}, observedAt: nowIso,
        source: 'none', error: message, refreshDegraded: true, lastRefreshError: message, lastRefreshAttemptedAt: nowIso
      };
  });
  return out;
}

/**
 * The last-persisted probe result(s) — without forcing a new probe, so a
 * caller that only wants "what did the last run see" (the footer meter on
 * every page load) never pays a probe's own latency.
 * @param {string} [provider] - One provider, or every provider when omitted.
 * @param {object} [deps] - Seam: `probeStore`.
 * @returns {(object|null|{claude: (object|null), codex: (object|null), antigravity: (object|null)})}
 */
function getUsageProbeSnapshot(provider, deps = {}) {
  const probeStore = deps.probeStore || _defaultProbeStore();
  if (provider) return probeStore.get(provider) || null;
  const out = {};
  for (const p of PROVIDERS) out[p] = probeStore.get(p) || null;
  return out;
}

/**
 * A subscription CLI's weekly and 5-hour window as readings for {@link
 * module:lib/quota-adapters} (#3483): the last persisted probe, or the
 * operator's own calibration where that is newer. It starts no probe. A caller
 * that needs a younger reading calls {@link refreshUsageProbe} first.
 *
 * Sub-tiers, such as Claude's own week for Fable, are left out. They limit some
 * models only, and as a window of the whole subscription they would speak for
 * all of them. {@link getUsageProbeSnapshot} has them.
 * @param {string} provider
 * @param {object} deps - Seams: `probeStore`, `calibrationStore`.
 * @returns {Array<object>} One reading per window that has a percentage.
 */
function _subscriptionReadings(provider, deps) {
  const probe = getUsageProbeSnapshot(provider, deps) || {};
  const manual = getCalibration(provider, deps) || {};
  const readings = [];
  for (const [windowKind, probed, probedReset, calibrated] of [
    ['weekly', 'weeklyRemainingPct', 'weeklyResetAt', 'weeklyPct'],
    ['fiveHour', 'fiveHourRemainingPct', 'fiveHourResetAt', 'fiveHourPct']
  ]) {
    const hasProbe = Number.isFinite(probe[probed]);
    const resetsAt = probe[probedReset] || null;
    if (Number.isFinite(manual[calibrated]) && !(hasProbe && Date.parse(probe.observedAt) >= manual.calibratedAt)) {
      // The probe's reset only fits a correction made before it: after it, another window is running.
      const sameWindow = resetsAt !== null && Date.parse(resetsAt) > manual.calibratedAt;
      readings.push({ unit: 'percent', windowKind, remainingPct: manual[calibrated], observedAt: _isoOrNull(manual.calibratedAt), resetsAt: sameWindow ? resetsAt : null });
    } else if (hasProbe) {
      readings.push({ unit: 'percent', windowKind, remainingPct: probe[probed], observedAt: probe.observedAt, resetsAt });
    }
  }
  return readings;
}

for (const provider of PROVIDERS) registerQuotaAdapter(provider, ({ deps }) => _subscriptionReadings(provider, deps));

/** @type {NodeJS.Timeout|null} */
let _usageProbeTimer = null;

/**
 * (Re)start the background scheduler at the currently configured interval,
 * replacing any timer already running. `'manual'` runs none at all.
 * @param {object} [deps]
 * @returns {void}
 */
function _restartUsageProbeScheduler(deps = {}) {
  if (_usageProbeTimer) { clearInterval(_usageProbeTimer); _usageProbeTimer = null; }
  const ms = USAGE_PROBE_INTERVALS[getUsageProbeInterval(deps)];
  if (!ms) return;
  _usageProbeTimer = setInterval(() => {
    refreshAllUsageProbes(deps).catch((err) => log.warn('Scheduled usage-probe refresh failed', { error: err.message }));
  }, ms);
  _usageProbeTimer.unref();
}

/**
 * Start the background probe scheduler if it is not already running —
 * idempotent, same pattern as {@link _startUsageWindowsWarmer}, so a caller
 * (a route handler, server startup) can call it on every request/boot
 * without spawning a second timer.
 * @param {object} [deps]
 * @returns {void}
 */
function startUsageProbeScheduler(deps = {}) {
  if (_usageProbeTimer) return;
  _restartUsageProbeScheduler(deps);
}

/**
 * Set the probe's refresh cadence (#3132: "15m/30m/1h/Manual"), persisted,
 * and immediately re-armed so a change takes effect without a restart.
 * @param {string} interval - One of {@link USAGE_PROBE_INTERVALS}'s own keys.
 * @param {object} [deps]
 * @returns {{ok: true, interval: string}|{ok: false, errors: string[]}}
 */
function setUsageProbeInterval(interval, deps = {}) {
  if (!Object.prototype.hasOwnProperty.call(USAGE_PROBE_INTERVALS, interval)) {
    return { ok: false, errors: [`interval must be one of ${Object.keys(USAGE_PROBE_INTERVALS).join(', ')}`] };
  }
  const probeStore = deps.probeStore || _defaultProbeStore();
  probeStore.set('_interval', { interval, setAt: new Date((deps.now || Date.now)()).toISOString() });
  _restartUsageProbeScheduler(deps);
  return { ok: true, interval };
}

/**
 * The probe's configured refresh cadence, defaulting to {@link
 * DEFAULT_USAGE_PROBE_INTERVAL} when nothing (or an unrecognized value) is
 * on file.
 * @param {object} [deps]
 * @returns {string}
 */
function getUsageProbeInterval(deps = {}) {
  const probeStore = deps.probeStore || _defaultProbeStore();
  const stored = probeStore.get('_interval');
  return (stored && Object.prototype.hasOwnProperty.call(USAGE_PROBE_INTERVALS, stored.interval))
    ? stored.interval : DEFAULT_USAGE_PROBE_INTERVAL;
}

/** Test-only: stop the background scheduler without caring whether it was running. @returns {void} */
function _stopUsageProbeSchedulerForTests() {
  if (_usageProbeTimer) { clearInterval(_usageProbeTimer); _usageProbeTimer = null; }
}

module.exports = {
  pacificParts,
  pacificWallClockToUtcMs,
  nextWeeklyResetAtMs,
  previousWeeklyResetAtMs,
  parseClaudeTranscripts,
  parseCodexSessions,
  parseAntigravityTranscripts,
  parseGrokSessions,
  calibrateUsage,
  getCalibration,
  windowKind,
  recommendedPolicy,
  getUsageWindows,
  readUsageWindows,
  prepareUsageWindows,
  USAGE_WINDOWS_PREPARED_MAX_AGE_MS,
  USAGE_WINDOWS_PREPARED_PER_PASS,
  _resetPreparedUsageWindowsForTests,
  startUsageWarmer,
  stopUsageWarmer,
  getStoredAggregates,
  parseSessionTerminalUsage,
  buildSessionUsageReadings,
  SESSION_USAGE_READING_SWR_TTL_MS,
  _setSessionUsageReadingSwrTtlMsForTests,
  _resetSessionUsageReadingCacheForTests,
  _sessionUsageReadingCacheForTests,
  _pendingSessionUsageRevalidationsForTests,
  _setSessionUsageRefreshBudgetMsForTests,
  MAX_SPRINT_AGE_MS,
  USAGE_WINDOWS_CACHE_TTL_MS,
  USAGE_WINDOWS_SCAN_BUDGET_MS,
  USAGE_WINDOWS_WAIT_MS,
  USAGE_PASS_LIMIT_MS,
  MAX_NAMED_SPRINT_STARTS,
  _resetUsageWindowsCacheForTests,
  _usageStateForTests,
  // #3132 backend: automated CLI usage probe.
  PROVIDERS,
  USAGE_PROBE_INTERVALS,
  USAGE_PROBE_STATUSES,
  DEFAULT_USAGE_PROBE_INTERVAL,
  refreshUsageProbe,
  refreshAllUsageProbes,
  getUsageProbeSnapshot,
  setUsageProbeInterval,
  getUsageProbeInterval,
  startUsageProbeScheduler,
  _stopUsageProbeSchedulerForTests,
  _resetInFlightProbesForTests,
  _parseClaudeUsageCli,
  _parseAntigravityUsageCli,
  _parseGrokUsagePane,
  _classifyUsageProbeFailure,
  formatResetCountdown,
  // #3483: one headroom record for subscriptions, rate limits and budgets.
  registerQuotaAdapter,
  readQuotaHeadroom,
  aggregateQuotaPools
};
