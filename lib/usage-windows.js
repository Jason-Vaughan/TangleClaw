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
 * @module lib/usage-windows
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, execFile } = require('node:child_process');
const { createLogger } = require('./logger');

const log = createLogger('usage-windows');

/** The one time zone every reset and calendar boundary here is defined in. */
const TIME_ZONE = 'America/Los_Angeles';

/** Rolling window length, in milliseconds. */
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;

/** The weekly reset's Pacific hour (06:00) and ISO weekday (Thursday = 4 in `Intl`'s Sun=0 scheme). */
const WEEKLY_RESET_HOUR = 6;
const WEEKLY_RESET_WEEKDAY = 4;

/**
 * Providers this module reads a transcript log for, reports windows for,
 * keys `byProviderModel`/`calibration` by, and accepts an operator
 * calibration for (#3085, Rulings A753/A758: Antigravity is first-class
 * alongside Claude and Codex; #3373: Grok joins them, once
 * `usage_calibration`'s own provider CHECK admits it — see
 * `lib/store/_schema.js`'s v84->v85 migration, `_migrateUsageCalibrationGrokV85`).
 * `usage_calibration`'s own provider CHECK must admit every entry here: a
 * provider this accepts but the table refuses would pass validation and
 * then fail the INSERT.
 */
const PROVIDERS = Object.freeze(['claude', 'codex', 'antigravity', 'grok']);

/** A usage record's token fields, always present, defaulting to 0. */
const TOKEN_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens']);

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
 * Every `.jsonl` file under `dir`, found recursively. Missing or unreadable
 * directories answer with no files rather than throwing — a host that has
 * never run one of the two CLIs is the overwhelmingly common case, not a
 * fault.
 * @param {string} dir - Directory to walk.
 * @param {object} [deps] - Seam: `readdir` (defaults to `fs.readdirSync`).
 * @returns {string[]} Absolute paths.
 */
function _walkJsonlFiles(dir, deps = {}) {
  const readdir = deps.readdir || ((d) => fs.readdirSync(d, { withFileTypes: true, recursive: true }));
  let entries;
  try {
    entries = readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile || !entry.isFile()) continue;
    if (!entry.name.endsWith('.jsonl')) continue;
    const base = typeof entry.path === 'string' && entry.path ? entry.path : dir;
    out.push(path.join(base, entry.name));
  }
  return out;
}

/**
 * Read a file's lines, skipping one this process cannot read — a log file
 * being rotated or deleted mid-read must not take the whole read down.
 * @param {string} file - Absolute path.
 * @param {object} deps - Seam: `readFile` (defaults to `fs.readFileSync`).
 * @returns {string[]}
 */
function _readLines(file, deps) {
  const readFile = deps.readFile || ((f) => fs.readFileSync(f, 'utf8'));
  let text;
  try {
    text = readFile(file);
  } catch {
    return [];
  }
  return text.split('\n').filter((l) => l.trim().length > 0);
}

/**
 * Antigravity's per-conversation log directory, one level under
 * `antigravityBrainDir`, holding `transcript.jsonl` alongside two things
 * that must NEVER be read for usage accounting (#2766 BLOCKING 1/2 root
 * cause — PRR-B Round 2): `transcript_full.jsonl`, a byte-for-byte-equivalent
 * duplicate for every usage-bearing record this module cares about (verified
 * against this machine's own real brain directory — same record count, same
 * token sums, every conversation checked), and `logs/chunks/**\/*.jsonl`, a
 * further chunked duplicate of BOTH of those. A directory recursively
 * walked for every `.jsonl` file (the old behavior, shared with
 * {@link parseClaudeTranscripts}/{@link parseCodexSessions}) reads all of
 * these for every conversation — multiplying both the bytes scanned and the
 * token totals themselves several times over, which is the real reason a
 * 2.6 GB `brain` directory produced a 24.7-36.0s cold scan, not merely "a
 * lot of data": most of the data read was the same handful of records
 * copied repeatedly.
 */
const ANTIGRAVITY_TRANSCRIPT_RELATIVE_PATH = ['.system_generated', 'logs', 'transcript.jsonl'];

/**
 * The one canonical transcript file per Antigravity conversation — never
 * `transcript_full.jsonl` or anything under `logs/chunks/`, see
 * {@link ANTIGRAVITY_TRANSCRIPT_RELATIVE_PATH}. A one-level, non-recursive
 * listing of `dir`'s immediate subdirectories (each a conversation id), so
 * the expensive part of the old recursive walk — descending into every
 * conversation's `scratch/`, `.user_uploaded/`, and `.system_generated/
 * {tasks,messages,steps,logs/chunks}/` subtrees — never happens at all.
 * @param {string} dir - `antigravityBrainDir`.
 * @param {object} deps - Seam: `readdir` (defaults to a non-recursive `fs.readdirSync`).
 * @returns {string[]} Absolute paths; a conversation with no transcript file
 *   contributes its (nonexistent) path anyway — `_readLines` already treats
 *   a missing file as zero lines, same as before this helper existed.
 */
function _listAntigravityTranscriptFiles(dir, deps) {
  const readdir = deps.readdir || ((d) => fs.readdirSync(d, { withFileTypes: true }));
  let entries;
  try {
    entries = readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory || !entry.isDirectory()) continue;
    out.push(path.join(dir, entry.name, ...ANTIGRAVITY_TRANSCRIPT_RELATIVE_PATH));
  }
  return out;
}

/**
 * Parse a list of `.jsonl` files into records, honoring two opt-in bounds
 * (#2766 BLOCKING 1/2 — PRR-B Rounds 1-2): a cold scan across a host's full
 * transcript history can take tens of seconds, long enough to exceed `tc
 * usage windows`'s CLI timeout on the first call, and repeating that same
 * unbounded scan on a timer stalls the event loop on every refresh, not
 * just the first one.
 *
 * `deps.fileRecordCache` (a `Map`) skips re-reading and re-parsing a file
 * whose `(mtimeMs, size)` has not changed since it was last cached — the
 * dominant cost of a REPEATED scan, since almost no file changes between
 * one pass and the next. `deps.scanDeadlineMs` (an absolute `Date.now()`
 * value) stops `stat`-ing or opening any further file once that wall-clock
 * deadline passes — checked before EVERY file, including during the
 * stat-and-sort pass, not only the read-and-parse pass that follows it, so
 * a huge file COUNT cannot block past budget even before a single byte is
 * read. Files are read newest-mtime-first under a deadline, so a truncated
 * pass keeps the data most likely to matter (the 5-hour and weekly
 * windows). `deps.truncated` (an object with an `any` flag this function
 * sets, never reads) is how a truncated pass tells its caller — a caller
 * that does not pass one cannot observe it, which is fine: it is an
 * internal signal for the bound-cache wrapper, not a public contract. A
 * truncated pass returns only what it managed to read; it is the caller's
 * job (see `_getUsageWindowsCached`) to never trust that as a complete
 * snapshot. Neither bound is set by any existing caller (every test, and
 * every call through `getUsageWindows` that supplies its own `deps`), so
 * behavior is unchanged unless a caller opts in — only the bound-cache
 * wrapper does.
 * @template T
 * @param {string[]} files - Absolute paths, as discovered by the caller
 *   (recursively for Claude/Codex, one file per conversation for
 *   Antigravity — see {@link _listAntigravityTranscriptFiles}).
 * @param {object} deps
 * @param {(lines: string[], file: string) => T[]} parseFile - Parses one file's
 *   lines into that file's own records.
 * @returns {T[]}
 */
function _scanFiles(files, deps, parseFile) {
  const stat = deps.stat || fs.statSync;
  const bounded = Number.isFinite(deps.scanDeadlineMs);
  const cache = deps.fileRecordCache;
  const pastDeadline = () => bounded && Date.now() > deps.scanDeadlineMs;
  const markTruncated = () => { if (deps.truncated) deps.truncated.any = true; };
  let ordered = files;
  let stats = null;
  if (bounded || cache) {
    stats = new Map();
    const statCache = deps.statCache;
    for (const f of files) {
      // A recent cached stat is reused without a syscall at all (#2766
      // BLOCKING 2 — PRR-B Round 3): this is what lets a slow-stat pass's
      // LATER retry skip straight past everything an earlier retry already
      // paid for, rather than re-stat-ing from the start of the list and
      // hitting the deadline at the same point every time.
      const cachedStat = statCache && statCache.get(f);
      if (cachedStat && Date.now() - cachedStat.statAtMs < USAGE_WINDOWS_CACHE_TTL_MS) {
        stats.set(f, cachedStat);
        continue;
      }
      if (pastDeadline()) {
        markTruncated();
        break;
      }
      try {
        const st = stat(f);
        const entry = { mtimeMs: st.mtimeMs, size: st.size, statAtMs: Date.now() };
        stats.set(f, entry);
        if (statCache) statCache.set(f, entry);
      } catch {
        // Vanished between listing and stat (log rotation), or never
        // existed (a conversation with no transcript file yet) — dropped
        // below, same as a file `_readLines` later failed to open would be.
        if (statCache) statCache.delete(f);
      }
    }
    ordered = files.filter((f) => stats.has(f));
    if (bounded) ordered = [...ordered].sort((a, b) => stats.get(b).mtimeMs - stats.get(a).mtimeMs);
  }
  const out = [];
  for (const file of ordered) {
    if (pastDeadline()) {
      markTruncated();
      break;
    }
    if (cache) {
      const st = stats.get(file);
      const cached = cache.get(file);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        for (const r of cached.records) out.push(r);
        continue;
      }
      const records = parseFile(_readLines(file, deps), file);
      cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, records });
      for (const r of records) out.push(r);
      continue;
    }
    for (const r of parseFile(_readLines(file, deps), file)) out.push(r);
  }
  return out;
}

/**
 * One usage record this module reasons about: one turn's token counts for
 * one model, attributed to one provider.
 * @typedef {object} UsageRecord
 * @property {string} provider - `'claude'`, `'codex'`, `'antigravity'`, or `'grok'`.
 * @property {string} model - Model id as the CLI's own log names it.
 * @property {string} sessionId - The engine's own session/transcript identity
 *   (Claude: the transcript file's basename; Codex: `payload.session_id`;
 *   Antigravity: the `<conversation-id>` directory name) — `'unknown'` only
 *   where the source record itself carries nothing to key on.
 * @property {number} timestampMs - When the turn completed.
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} cacheCreationInputTokens
 * @property {number} cacheReadInputTokens
 */

/**
 * Parse Claude Code's per-session JSONL transcripts for per-turn token usage.
 *
 * Each assistant turn is one `{"type":"assistant","timestamp":…,"message":
 * {"model":…,"usage":{"input_tokens":…,"output_tokens":…,
 * "cache_creation_input_tokens":…,"cache_read_input_tokens":…}}}` line
 * (verified against this machine's own `~/.claude/projects/*\/*.jsonl`); any
 * other line type, or an assistant line with no `usage` block (a line that is
 * not a model turn), contributes nothing.
 * @param {string} [claudeProjectsDir] - Defaults to `~/.claude/projects`.
 * @param {object} [deps] - Seams: `readdir`, `readFile`, `homedir`.
 * @returns {UsageRecord[]}
 */
function parseClaudeTranscripts(claudeProjectsDir, deps = {}) {
  const dir = claudeProjectsDir || path.join((deps.homedir || os.homedir)(), '.claude', 'projects');
  return _scanFiles(_walkJsonlFiles(dir, deps), deps, (lines, file) => {
    const out = [];
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || obj.type !== 'assistant') continue;
      const message = obj.message;
      const usage = message && message.usage;
      if (!usage || typeof usage !== 'object') continue;
      const timestampMs = Date.parse(obj.timestamp);
      if (!Number.isFinite(timestampMs)) continue;
      out.push({
        provider: 'claude',
        model: typeof message.model === 'string' && message.model ? message.model : 'unknown',
        // The transcript file's own basename IS the session id, by Claude
        // Code's own convention (`<sessionId>.jsonl`) — the same identity
        // `lib/profile-reconciler.js#_readClaudeActiveModel` keys on.
        sessionId: path.basename(file, '.jsonl'),
        timestampMs,
        inputTokens: Number(usage.input_tokens) || 0,
        outputTokens: Number(usage.output_tokens) || 0,
        cacheCreationInputTokens: Number(usage.cache_creation_input_tokens) || 0,
        cacheReadInputTokens: Number(usage.cache_read_input_tokens) || 0
      });
    }
    return out;
  });
}

/**
 * Parse Codex's rollout JSONL session logs for per-turn token usage.
 *
 * Codex's own per-turn record (`{"type":"token_usage_record","payload":
 * {"usage":{"input_tokens":…,"output_tokens":…,"cached_input_tokens":…,
 * "cache_write_input_tokens":…}}}`) carries no model id of its own (verified
 * against this machine's own `~/.codex/sessions/**\/*.jsonl`); the model is
 * instead reported separately, in a `world_state` event's
 * `payload.state.collaboration_mode.model`. This reads each file once, in
 * order, tracking the most recently seen model and attributing every
 * `token_usage_record` after it to that model — `'unknown'` for any usage
 * record that precedes the first `world_state` in its file.
 * @param {string} [codexSessionsDir] - Defaults to `~/.codex/sessions`.
 * @param {object} [deps] - Seams: `readdir`, `readFile`, `homedir`.
 * @returns {UsageRecord[]}
 */
function parseCodexSessions(codexSessionsDir, deps = {}) {
  const dir = codexSessionsDir || path.join((deps.homedir || os.homedir)(), '.codex', 'sessions');
  return _scanFiles(_walkJsonlFiles(dir, deps), deps, (lines) => {
    const out = [];
    let currentModel = 'unknown';
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      const payload = obj.payload;
      if (obj.type === 'world_state' && payload) {
        const model = payload.state && payload.state.collaboration_mode && payload.state.collaboration_mode.model;
        if (typeof model === 'string' && model) currentModel = model;
        continue;
      }
      if (obj.type !== 'token_usage_record' || !payload || !payload.usage) continue;
      const timestampMs = Date.parse(obj.timestamp);
      if (!Number.isFinite(timestampMs)) continue;
      const usage = payload.usage;
      out.push({
        provider: 'codex',
        model: currentModel,
        // `payload.session_id` (verified against this machine's own real
        // rollout files — see this function's own doc comment).
        sessionId: typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : 'unknown',
        timestampMs,
        inputTokens: Number(usage.input_tokens) || 0,
        outputTokens: Number(usage.output_tokens) || 0,
        cacheCreationInputTokens: Number(usage.cache_write_input_tokens) || 0,
        cacheReadInputTokens: Number(usage.cached_input_tokens) || 0
      });
    }
    return out;
  });
}

/**
 * Parse Antigravity's per-conversation transcript JSONL for per-turn token
 * usage.
 *
 * Each model turn is a `{"step_index":…,"source":"MODEL","type":
 * "PLANNER_RESPONSE","created_at":…,"input_tokens":…,"output_tokens":…,
 * "cache_read_tokens":…}` line (verified against this machine's own
 * `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/
 * logs/transcript.jsonl`); every other step type (`USER_INPUT`, tool-call
 * steps, …) carries no token fields and contributes nothing. Filtered on
 * `typeof input_tokens === 'number'` rather than on `type` alone, so this
 * does not need to enumerate every step type Antigravity might ever add.
 *
 * Two fields this record shape does not have, unlike Claude's and Codex's:
 * a cache-WRITE count (only `cache_read_tokens` exists — reported as
 * `cacheCreationInputTokens: 0`, not omitted, so every `UsageRecord` keeps
 * the same shape) and a per-step model id (reported as `model: 'unknown'`
 * rather than invented from the conversation id or project config, neither
 * of which this function has access to).
 * @param {string} [antigravityBrainDir] - Defaults to `~/.gemini/antigravity-cli/brain`.
 * @param {object} [deps] - Seams: `readdir`, `readFile`, `homedir`.
 * @returns {UsageRecord[]}
 */
function parseAntigravityTranscripts(antigravityBrainDir, deps = {}) {
  const dir = antigravityBrainDir || path.join((deps.homedir || os.homedir)(), '.gemini', 'antigravity-cli', 'brain');
  return _scanFiles(_listAntigravityTranscriptFiles(dir, deps), deps, (lines, file) => {
    const out = [];
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj.input_tokens !== 'number') continue;
      const timestampMs = Date.parse(obj.created_at);
      if (!Number.isFinite(timestampMs)) continue;
      out.push({
        provider: 'antigravity',
        model: 'unknown',
        // The `<conversation-id>` directory name — three levels up from
        // `.system_generated/logs/transcript.jsonl`, verified against this
        // machine's own real layout.
        sessionId: path.basename(path.dirname(path.dirname(path.dirname(file)))),
        timestampMs,
        inputTokens: Number(obj.input_tokens) || 0,
        outputTokens: Number(obj.output_tokens) || 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: Number(obj.cache_read_tokens) || 0
      });
    }
    return out;
  });
}

/**
 * Every `usage.json` under `~/.grok/sessions/<encodedCwd>/<sessionId>/` —
 * a two-level, non-recursive listing (encoded-cwd directory, then session
 * directory), unlike Antigravity's one level, since Grok groups its own
 * sessions by working directory first (#3373). A `<sessionId>` directory
 * with no `usage.json` of its own contributes its (nonexistent) path
 * anyway — same "missing file reads as zero records" convention
 * {@link _listAntigravityTranscriptFiles} already documents.
 * @param {string} dir - `grokSessionsDir`.
 * @param {object} deps - Seam: `readdir` (defaults to a non-recursive `fs.readdirSync`).
 * @returns {string[]} Absolute paths.
 */
function _listGrokUsageFiles(dir, deps) {
  const readdir = deps.readdir || ((d) => fs.readdirSync(d, { withFileTypes: true }));
  let cwdEntries;
  try {
    cwdEntries = readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const cwdEntry of cwdEntries) {
    if (!cwdEntry.isDirectory || !cwdEntry.isDirectory()) continue;
    const cwdDir = path.join(dir, cwdEntry.name);
    let sessionEntries;
    try {
      sessionEntries = readdir(cwdDir);
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory || !sessionEntry.isDirectory()) continue;
      out.push(path.join(cwdDir, sessionEntry.name, 'usage.json'));
    }
  }
  return out;
}

/**
 * Parse Grok's per-session `usage.json` for per-turn token usage (#3373).
 *
 * Unlike Claude/Codex/Antigravity's `.jsonl` transcripts, each file here is
 * ONE JSON object: `{ turns: [{ turnNumber, endedAt, inputTokens,
 * outputTokens, cachedReadTokens, cacheCreationTokens, reasoningTokens,
 * totalTokens, modelCalls, costUsdTicks, primaryModelId }, ...] }`. Reuses
 * {@link _scanFiles} anyway (its stat-cache/deadline/file-record-cache
 * bounds apply equally well to "one JSON object per file" as to "one JSON
 * line per record") by reconstructing the whole file's text from
 * `_readLines`'s already-split, blank-line-filtered lines — safe because
 * JSON syntax never depends on blank lines for anything semantic, so
 * rejoining what is left reconstructs valid JSON for any real `usage.json`
 * on disk.
 *
 * `reasoningTokens` has no home in {@link UsageRecord}'s existing 4-field
 * shape (no other provider's parser tracks a 5th token category either —
 * Claude's own extended-thinking tokens aren't split out here), so it is
 * read nowhere, the same deliberate omission {@link
 * parseAntigravityTranscripts}'s own doc comment calls out for its missing
 * cache-write count.
 * @param {string} [grokSessionsDir] - Defaults to `~/.grok/sessions`.
 * @param {object} [deps] - Seams: `readdir`, `readFile`, `homedir`.
 * @returns {UsageRecord[]}
 */
function parseGrokSessions(grokSessionsDir, deps = {}) {
  const dir = grokSessionsDir || path.join((deps.homedir || os.homedir)(), '.grok', 'sessions');
  return _scanFiles(_listGrokUsageFiles(dir, deps), deps, (lines, file) => {
    let obj;
    try {
      obj = JSON.parse(lines.join('\n'));
    } catch {
      return [];
    }
    const turns = Array.isArray(obj && obj.turns) ? obj.turns : [];
    // The `<sessionId>` directory name — one level up from `usage.json`.
    const sessionId = path.basename(path.dirname(file));
    const out = [];
    for (const turn of turns) {
      if (!turn || typeof turn !== 'object') continue;
      const timestampMs = Date.parse(turn.endedAt);
      if (!Number.isFinite(timestampMs)) continue;
      out.push({
        provider: 'grok',
        model: typeof turn.primaryModelId === 'string' && turn.primaryModelId ? turn.primaryModelId : 'unknown',
        sessionId,
        timestampMs,
        inputTokens: Number(turn.inputTokens) || 0,
        outputTokens: Number(turn.outputTokens) || 0,
        cacheCreationInputTokens: Number(turn.cacheCreationTokens) || 0,
        cacheReadInputTokens: Number(turn.cachedReadTokens) || 0
      });
    }
    return out;
  });
}

/**
 * Sum every token field over the records falling in `[startMs, endMs)`.
 * @param {UsageRecord[]} records
 * @param {number} startMs
 * @param {number} endMs
 * @returns {{inputTokens: number, outputTokens: number, cacheCreationInputTokens: number,
 *   cacheReadInputTokens: number, totalTokens: number, windowStart: string, windowEnd: string}}
 */
function _sumWindow(records, startMs, endMs) {
  const sums = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
  for (const r of records) {
    if (r.timestampMs < startMs || r.timestampMs >= endMs) continue;
    for (const field of TOKEN_FIELDS) sums[field] += r[field];
  }
  return {
    ...sums,
    totalTokens: sums.inputTokens + sums.outputTokens + sums.cacheCreationInputTokens + sums.cacheReadInputTokens,
    windowStart: new Date(startMs).toISOString(),
    windowEnd: new Date(endMs).toISOString()
  };
}

/**
 * Group records by provider, then model.
 * @param {UsageRecord[]} records
 * @returns {Map<string, Map<string, UsageRecord[]>>}
 */
function _groupByProviderModel(records) {
  const byProvider = new Map();
  for (const r of records) {
    if (!byProvider.has(r.provider)) byProvider.set(r.provider, new Map());
    const byModel = byProvider.get(r.provider);
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  return byProvider;
}

/**
 * Group records by `sessionId`, then `provider`, then `model` (PRR-A Round
 * 4, #2599 BLOCKING 3) — NOT by `sessionId` alone. A session that switched
 * models mid-session (#2598's own live model switch is exactly this case)
 * has records under more than one model; grouping by `sessionId` alone and
 * attributing the whole session to its FIRST record's model silently folded
 * a later model's usage into the wrong model's bucket.
 * @param {UsageRecord[]} records
 * @returns {Map<string, Map<string, Map<string, UsageRecord[]>>>}
 */
function _groupBySession(records) {
  const bySession = new Map();
  for (const r of records) {
    if (!bySession.has(r.sessionId)) bySession.set(r.sessionId, new Map());
    const byProvider = bySession.get(r.sessionId);
    if (!byProvider.has(r.provider)) byProvider.set(r.provider, new Map());
    const byModel = byProvider.get(r.provider);
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  return bySession;
}

/**
 * Per-session rolling windows (#2599 BLOCKING 4, re-keyed by PRR-A Round 4
 * BLOCKING 3 to `(sessionId, provider, model)`) — the same `fiveHour`/
 * `weekly`/`sprint` windows {@link _windowsByProviderModel} computes
 * fleet-wide, now broken out per session so one session's own usage is
 * distinguishable from the model-level roll-up, AND per model within that
 * session, so a session that switched models mid-session gets separate
 * breakdowns for each rather than one combined count misattributed to
 * whichever model its first record happened to name. No `monthly` here: a
 * single session rarely spans a calendar month, and the fleet-wide monthly
 * figure is what a caller asking "how much this month" actually wants.
 * @param {UsageRecord[]} records
 * @param {number} nowMs
 * @param {number|null} sprintStartMs
 * @returns {object} `{[sessionId]: {[provider]: {[model]: {fiveHour, weekly, sprint}}}}`
 */
function _windowsBySession(records, nowMs, sprintStartMs) {
  const weeklyStart = previousWeeklyResetAtMs(nowMs);
  const fiveHourStart = nowMs - FIVE_HOUR_MS;
  const out = {};
  for (const [sessionId, byProvider] of _groupBySession(records)) {
    out[sessionId] = {};
    for (const [provider, byModel] of byProvider) {
      out[sessionId][provider] = {};
      for (const [model, modelRecords] of byModel) {
        out[sessionId][provider][model] = {
          fiveHour: _sumWindow(modelRecords, fiveHourStart, nowMs + 1),
          weekly: _sumWindow(modelRecords, weeklyStart, nowMs + 1),
          sprint: Number.isFinite(sprintStartMs) ? _sumWindow(modelRecords, sprintStartMs, nowMs + 1) : null
        };
      }
    }
  }
  return out;
}

/** How far back the sprint window falls back to when no real anchor can be found at all. */
const DEFAULT_SPRINT_FALLBACK_MS = 24 * 3600000;

/**
 * A default `sprintStartMs` when the caller gives none: the timestamp of
 * this install's own most recent git tag (`git describe --tags --abbrev=0`,
 * then that tag's commit time) — a real anchor in THIS repo's own dual-
 * sprint versioning convention (each tag IS a sprint boundary here), not an
 * invented fixed span. Falls back to `nowMs - 24h` when there is no git
 * repo, no tag, or git itself is unavailable — still a real instant, never
 * null, so `windows.sprint` is populated whenever a caller asks for the
 * auto-resolved default rather than an explicit `sprintStartMs`.
 * @param {number} nowMs
 * @param {object} [deps] - Seams: `execGit` (defaults to a real `execFileSync('git', …, {cwd: repoRoot})`), `repoRoot` (defaults to `process.cwd()`).
 * @returns {number}
 */
function _defaultSprintStartMs(nowMs, deps = {}) {
  const repoRoot = deps.repoRoot || process.cwd();
  const execGit = deps.execGit || ((args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }));
  try {
    const tag = execGit(['describe', '--tags', '--abbrev=0']).trim();
    const epochSeconds = execGit(['log', '-1', '--format=%ct', tag]).trim();
    const ms = Number(epochSeconds) * 1000;
    if (Number.isFinite(ms) && ms > 0) return ms;
  } catch {
    // No repo, no tag, or git unavailable — fall through to the fixed fallback.
  }
  return nowMs - DEFAULT_SPRINT_FALLBACK_MS;
}

/**
 * The three rolling windows for every (provider, model) found in `records`.
 * @param {UsageRecord[]} records
 * @param {number} nowMs
 * @returns {object} `{[provider]: {[model]: {fiveHour, weekly, monthly}}}`
 */
function _windowsByProviderModel(records, nowMs, sprintStartMs) {
  const weeklyStart = previousWeeklyResetAtMs(nowMs);
  const monthlyStart = monthStartAtMs(nowMs);
  const fiveHourStart = nowMs - FIVE_HOUR_MS;
  // Every known provider is present even with no records (#3085, A753), so a
  // reader can tell "nothing used" from "provider not reported".
  const out = {};
  for (const provider of PROVIDERS) out[provider] = {};
  for (const [provider, byModel] of _groupByProviderModel(records)) {
    if (!out[provider]) out[provider] = {};
    for (const [model, modelRecords] of byModel) {
      out[provider][model] = {
        fiveHour: _sumWindow(modelRecords, fiveHourStart, nowMs + 1),
        weekly: _sumWindow(modelRecords, weeklyStart, nowMs + 1),
        monthly: _sumWindow(modelRecords, monthlyStart, nowMs + 1),
        // Null, not a fabricated default boundary, when the caller gives no
        // sprint start: this repo's own "sprint" is a Charter-dispatched
        // span of arbitrary length (LANE_QUEUE's own Sprint/Wave sections),
        // not a fixed-duration calendar window this module could derive on
        // its own without guessing at a boundary nothing here is told.
        sprint: Number.isFinite(sprintStartMs) ? _sumWindow(modelRecords, sprintStartMs, nowMs + 1) : null
      };
    }
  }
  return out;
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
 * The full usage-window read #2599 asks for: parsed telemetry's rolling
 * windows per provider/model, the weekly reset schedule, each provider's
 * calibration (if any), and the recommended Builder model-tier policy.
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
 *   auto-resolved via {@link _defaultSprintStartMs} (this install's latest
 *   git tag, or `now - 24h`) so `windows.sprint` is always populated by
 *   default; pass `null` explicitly to opt OUT and get `sprint: null`
 *   instead, when a caller means something more specific by "sprint" than
 *   this module's own best guess.
 * @param {object} [opts.calibrationStore] - Seam; see {@link calibrateUsage}.
 * @param {object} [opts.deps] - Parse-time seams forwarded to the parsers (`readdir`, `readFile`, `homedir`).
 * @returns {object}
 */
function getUsageWindows(opts = {}) {
  if (_usageWindowsCacheEligible(opts)) return _getUsageWindowsCached(opts);
  return _computeUsageWindows(opts);
}

/**
 * How long a cached snapshot is served before the next call pays for a
 * fresh scan (#2766). The background warmer (below) runs well inside this,
 * so in steady state a caller only ever sees the cached result, never the
 * cold scan.
 */
const USAGE_WINDOWS_CACHE_TTL_MS = 30000;

/** How often the background warmer refreshes a key already in the cache. */
const USAGE_WINDOWS_REFRESH_INTERVAL_MS = 20000;

/**
 * Wall-clock budget for one scan pass behind the cache (#2766 BLOCKING 1/2 —
 * PRR-B Round 1). The cold path (the very first call, before anything is
 * cached) and every background refresh both go through
 * {@link _boundedScanDeps}, so neither one can block the event loop longer
 * than this, however large the real transcript history is — a truncated
 * pass is incomplete, not slow, and `_usageWindowsFileRecordCache` means the
 * NEXT pass (a real caller forced to compute, or the warmer 20s later) picks
 * up wherever this one left off rather than re-paying for files it already
 * parsed.
 */
const USAGE_WINDOWS_SCAN_BUDGET_MS = 1500;

/** @type {Map<string, {result: object, computedAtMs: number}>} */
const _usageWindowsCache = new Map();

/**
 * Per-file parsed-record cache, shared across every bound-cache-eligible
 * call and every warmer tick (#2766 BLOCKING 2): keyed by absolute path,
 * holding the `(mtimeMs, size)` last seen for that file and what it parsed
 * to, via {@link _scanFiles}. An unchanged file costs one `stat` on a
 * repeat pass instead of a full read-and-parse, which is what actually
 * keeps the 20s warmer cheap once a host's history is warm.
 * @type {Map<string, {mtimeMs: number, size: number, records: object[]}>}
 */
const _usageWindowsFileRecordCache = new Map();

/**
 * Per-file STAT cache (#2766 BLOCKING 2 — PRR-B Round 3): separate from
 * {@link _usageWindowsFileRecordCache} because a file can be stat-ed long
 * before it is ever read. Without this, every bounded pass re-stats from
 * the START of the file list — if `stat` work ALONE (not reading) ever
 * exceeds `USAGE_WINDOWS_SCAN_BUDGET_MS`, every retry hits the deadline at
 * the same point and NEVER reaches a later file, so `complete` never
 * becomes `true` no matter how many times the warmer ticks. A cached stat
 * younger than `USAGE_WINDOWS_CACHE_TTL_MS` is reused instead of re-stat-ed,
 * so a slow-stat pass's later retries skip what earlier ones already paid
 * for and keep moving forward through the list — monotonic progress
 * toward a complete pass, the same guarantee the record cache gives the
 * read loop. Old enough to be stale, it is re-stat-ed normally, so a real
 * change is still caught; nothing here weakens the record cache's own
 * change detection, which always compares against a freshly-seen stat.
 * @type {Map<string, {mtimeMs: number, size: number, statAtMs: number}>}
 */
const _usageWindowsStatCache = new Map();

/** @type {NodeJS.Timeout|null} */
let _usageWindowsWarmTimer = null;

/**
 * The `deps` a bounded scan runs with: the shared file-record cache, plus a
 * fresh deadline `USAGE_WINDOWS_SCAN_BUDGET_MS` from now. A new deadline
 * every call — the budget is per PASS, not a standing clock the process
 * could run out of.
 * @returns {{fileRecordCache: Map, scanDeadlineMs: number}}
 */
function _boundedScanDeps() {
  return {
    fileRecordCache: _usageWindowsFileRecordCache,
    statCache: _usageWindowsStatCache,
    scanDeadlineMs: Date.now() + USAGE_WINDOWS_SCAN_BUDGET_MS,
    // Written by `_scanFiles`, read by `_getUsageWindowsCached`/the warmer
    // through `result.complete` (#2766 BLOCKING 2) — a fresh object every
    // call, never shared across passes, so one pass's truncation can never
    // be misread as another's.
    truncated: { any: false }
  };
}

/**
 * Whether a call's inputs are the plain production shape this cache exists
 * for — no caller has ever supplied any of these: they are test-only seams
 * (a directory override, a fixed clock, an injected store) that exist
 * precisely so a test can see fresh, deterministic data on every call. A
 * call naming any of them opts out of caching entirely and always gets a
 * direct, uncached computation — the same behavior this function had before
 * #2766, so no existing caller or test observes any change.
 * @param {object} opts
 * @returns {boolean}
 */
function _usageWindowsCacheEligible(opts) {
  return opts.claudeProjectsDir === undefined
    && opts.codexSessionsDir === undefined
    && opts.antigravityBrainDir === undefined
    && opts.grokSessionsDir === undefined
    && opts.nowMs === undefined
    && opts.aggregatesStore === undefined
    && opts.calibrationStore === undefined
    && opts.sprintStartMs === undefined
    && opts.lowHeadroomThresholdPct === undefined;
}

/**
 * Bound-cache (#2766): a cold scan across this host's full transcript
 * history can take tens of seconds — long enough to exceed `tc usage
 * windows`'s CLI timeout. Only `opts.policyProvider` varies across the
 * eligible call shape, so it is the whole cache key; a fresh-enough entry is
 * returned immediately, and any other call recomputes and (re)starts the
 * background warmer so the NEXT call for that key is cheap too.
 * @param {object} opts
 * @returns {object}
 */
function _getUsageWindowsCached(opts) {
  const key = opts.policyProvider || 'claude';
  const cached = _usageWindowsCache.get(key);
  // #2766 BLOCKING 2 (PRR-B Round 1/2): an entry from a TRUNCATED pass is
  // never treated as fresh-enough, however recent — it is a known-partial
  // answer, not a complete one merely due for its next refresh, so every
  // call keeps trying (each still individually bounded by the scan budget)
  // until a pass completes. The per-file cache means each retry is cheaper
  // than the last, converging quickly rather than retrying from scratch.
  if (cached && cached.result.complete && Date.now() - cached.computedAtMs < USAGE_WINDOWS_CACHE_TTL_MS) {
    return cached.result;
  }
  const result = _computeUsageWindows({ ...opts, deps: { ...opts.deps, ..._boundedScanDeps() } });
  _startUsageWindowsWarmer();
  if (result.complete || !cached || !cached.result.complete) {
    _usageWindowsCache.set(key, { result, computedAtMs: Date.now() });
    return result;
  }
  // This pass truncated, but a PRIOR complete pass's entry is still on
  // file — serve that rather than regress to a fresher but undercounting
  // answer. The file-record cache still grew, so the next attempt is
  // cheaper and likelier to finish; nothing is lost by waiting for it.
  return cached.result;
}

/**
 * Pre-warm (#2766): proactively refreshes every key the cache already holds
 * so a caller arriving after `USAGE_WINDOWS_CACHE_TTL_MS` still finds a warm
 * entry rather than paying for the cold scan itself. Started lazily on the
 * first cache-eligible call and left running (`.unref()`'d so it never
 * holds the process open on its own); a refresh that throws (a transient
 * read error) is logged and leaves the last good entry in place rather than
 * evicting it or crashing the timer.
 */
function _startUsageWindowsWarmer() {
  if (_usageWindowsWarmTimer) return;
  _usageWindowsWarmTimer = setInterval(() => {
    for (const key of _usageWindowsCache.keys()) {
      try {
        const existing = _usageWindowsCache.get(key);
        const result = _computeUsageWindows({ policyProvider: key, deps: _boundedScanDeps() });
        // Same regression guard as the cold path (#2766 BLOCKING 2): a
        // truncated refresh must not replace an existing COMPLETE entry
        // with a worse, undercounting one.
        if (result.complete || !existing || !existing.result.complete) {
          _usageWindowsCache.set(key, { result, computedAtMs: Date.now() });
        }
      } catch (err) {
        log.warn('usage-windows background warmer failed; serving the last cached snapshot', { provider: key, error: err.message });
      }
    }
  }, USAGE_WINDOWS_REFRESH_INTERVAL_MS);
  _usageWindowsWarmTimer.unref();
}

/**
 * Test-only: drops every cached entry and stops the background warmer, so
 * each test starts from a clean cache regardless of what an earlier test
 * left behind.
 */
function _resetUsageWindowsCacheForTests() {
  _usageWindowsCache.clear();
  _usageWindowsFileRecordCache.clear();
  _usageWindowsStatCache.clear();
  if (_usageWindowsWarmTimer) {
    clearInterval(_usageWindowsWarmTimer);
    _usageWindowsWarmTimer = null;
  }
}

/**
 * Test-only: the live cache map, so a test can inspect entry counts or back-date
 * `computedAtMs` to force the next call past TTL without waiting on a real clock.
 * @returns {Map<string, {result: object, computedAtMs: number}>}
 */
function _usageWindowsCacheForTests() {
  return _usageWindowsCache;
}

/**
 * The deps one provider's scan runs with under a bounded pass (#3085, Ruling
 * A753): its fair share of whatever budget is left when its turn comes, so a
 * large Claude or Codex tree cannot spend the whole pass and starve the
 * providers scanned after it. A provider that finishes early leaves its
 * unspent time to the ones still to come. Every other dep, the caches and
 * the shared `truncated` flag included, is the same object, so truncation in
 * any slice still marks the pass. An unbounded pass is returned unchanged.
 * @param {object} deps - The pass's deps.
 * @param {number} providersLeft - This provider and the ones after it.
 * @returns {object}
 */
function _providerScanDeps(deps, providersLeft) {
  if (!Number.isFinite(deps.scanDeadlineMs)) return deps;
  const now = Date.now();
  const remaining = Math.max(0, deps.scanDeadlineMs - now);
  return { ...deps, scanDeadlineMs: now + remaining / Math.max(1, providersLeft) };
}

function _computeUsageWindows(opts) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const deps = opts.deps || {};
  const scans = [
    (d) => parseClaudeTranscripts(opts.claudeProjectsDir, d),
    (d) => parseCodexSessions(opts.codexSessionsDir, d),
    (d) => parseAntigravityTranscripts(opts.antigravityBrainDir, d),
    (d) => parseGrokSessions(opts.grokSessionsDir, d)
  ];
  const records = [];
  scans.forEach((scan, i) => {
    for (const r of scan(_providerScanDeps(deps, scans.length - i))) records.push(r);
  });
  const thresholdPct = Number.isFinite(opts.lowHeadroomThresholdPct) ? opts.lowHeadroomThresholdPct : DEFAULT_LOW_HEADROOM_THRESHOLD_PCT;
  const policyProvider = opts.policyProvider || 'claude';
  const calibDeps = { calibrationStore: opts.calibrationStore };
  const resetAt = nextWeeklyResetAtMs(nowMs);
  const kind = windowKind(nowMs, policyProvider, thresholdPct, calibDeps);

  const calibration = {};
  for (const provider of PROVIDERS) calibration[provider] = getCalibration(provider, calibDeps);

  const sprintStartMs = opts.sprintStartMs === undefined ? _defaultSprintStartMs(nowMs, deps) : opts.sprintStartMs;
  const byProviderModel = _windowsByProviderModel(records, nowMs, sprintStartMs);
  const bySession = _windowsBySession(records, nowMs, sprintStartMs);

  // #2766 BLOCKING 2 (PRR-B Round 1): `deps.truncated` is set only by the
  // bound-cache wrapper (`_boundedScanDeps`) — every other caller sees
  // `complete: true` unconditionally, unchanged from before this existed.
  // A truncated pass skips the persisted-aggregate upsert too: `upsertMany`
  // REPLACES the stored row for each (provider, model)/(session, provider,
  // model) key, so writing partial sums here would overwrite a prior
  // COMPLETE pass's numbers with smaller, wrong ones — `getStoredAggregates`
  // must keep answering from the last trustworthy pass, not this one.
  const complete = deps.truncated ? !deps.truncated.any : true;
  if (complete) {
    const aggregatesStore = opts.aggregatesStore || _defaultAggregatesStore();
    aggregatesStore.upsertMany([
      ..._flattenAggregateRows(byProviderModel, nowMs),
      ..._flattenSessionAggregateRows(bySession, nowMs)
    ]);
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    resetSchedule: {
      nextWeeklyResetAt: new Date(resetAt).toISOString(),
      hoursUntilWeeklyReset: Math.max(0, (resetAt - nowMs) / 3600000)
    },
    byProviderModel,
    bySession,
    calibration,
    recommendedPolicy: recommendedPolicy(kind),
    complete
  };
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
    tmux.sendKeys(sessionName, '/usage', { engineId: 'grok' });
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
  getStoredAggregates,
  parseSessionTerminalUsage,
  buildSessionUsageReadings,
  SESSION_USAGE_READING_SWR_TTL_MS,
  _setSessionUsageReadingSwrTtlMsForTests,
  _resetSessionUsageReadingCacheForTests,
  _sessionUsageReadingCacheForTests,
  _pendingSessionUsageRevalidationsForTests,
  _setSessionUsageRefreshBudgetMsForTests,
  USAGE_WINDOWS_CACHE_TTL_MS,
  USAGE_WINDOWS_SCAN_BUDGET_MS,
  _resetUsageWindowsCacheForTests,
  _usageWindowsCacheForTests,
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
  formatResetCountdown
};
