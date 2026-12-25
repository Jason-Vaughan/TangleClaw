'use strict';

/**
 * Reads every coding engine's own transcript logs and sums them into usage
 * windows, in a process of its own (#4044).
 *
 * WHY NOT IN THE SERVER. A busy host holds gigabytes of transcripts, and live
 * sessions append to theirs all the time. Reading and parsing them on the
 * server's thread paused the whole server, and under the time limit that kept
 * the pauses bearable, a pass over such a host never got to the end.
 *
 * WHY A PROCESS AND NOT A THREAD. `lib/dir-scanner-child.js` has the reason: a
 * read of a path the kernel never answers for can only be ended by killing the
 * process it runs in. `lib/dir-scanner.js` supervises this one the same way:
 * it is killed when it does not answer in time, and forked again on the next
 * request. Each request reads one engine's folder, so a folder that does not
 * answer is the only one left out.
 *
 * WHAT A PASS COSTS. The reader remembers how far it has read each file. The
 * next pass reads only what was appended since, and leaves out a file last
 * written before the earliest window begins. A pass is asked for in slices and
 * goes on where the last one stopped, so it gets to the end however slow the
 * host is. The parsed records stay here and only finished sums go to the
 * server; a child that was killed reads the logs again.
 *
 * It reads with synchronous calls: there is nothing else for this process to
 * do meanwhile. So it cannot be told that the server is gone while it reads,
 * and looks for itself before every step. The one that hangs in a read at that
 * moment stays until the read returns.
 *
 * @module lib/usage-scan-child
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

/**
 * Providers a transcript log is read for, windows are reported for,
 * `byProviderModel`/`calibration` are keyed by, and an operator calibration
 * is accepted for (#3085, Rulings A753/A758: Antigravity is first-class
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
 * The engines whose input count already includes the cached tokens (#4233), so
 * that a turn's total is its input and output. Both log that total too, and it
 * says so. The input count of the others leaves the cached tokens out.
 */
const CACHED_WITHIN_INPUT = Object.freeze(['codex', 'grok']);

/** How much of a file one step reads. */
const READ_STEP_BYTES = 1024 * 1024;

/**
 * The longest line that is looked for. The longest real one seen had 2.4 MB;
 * a file with no line end at all must not fill the memory.
 */
const MAX_LINE_BYTES = 128 * 1024 * 1024;

/** The byte every log line ends with. */
const NEWLINE = 0x0a;

/** For how many more listings a file's records are kept once no pass counts them: about ten minutes of passes. */
const KEEP_UNUSED_LISTINGS = 120;

/** The longest one `git` call may take. */
const GIT_TIMEOUT_MS = 5000;

/** How far back the sprint window falls back to when no real anchor can be found at all. */
const DEFAULT_SPRINT_FALLBACK_MS = 24 * 3600000;

// ── Finding the log files ──

/**
 * What a folder holds. A missing or unreadable one holds nothing: a host that
 * has never run one of these CLIs is the overwhelmingly common case, not a
 * fault, and a subfolder deleted while its neighbours are listed must not
 * take them with it.
 * @param {string} dir - Folder.
 * @param {object} deps - Seam: `readdir`.
 * @returns {fs.Dirent[]}
 */
function _entriesOf(dir, deps) {
  try {
    return deps.readdir ? deps.readdir(dir) : fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * The subfolders of a folder.
 * @param {string} dir - Folder.
 * @param {object} deps - Seam: `readdir`.
 * @returns {string[]} Absolute paths.
 */
function _foldersIn(dir, deps) {
  return _entriesOf(dir, deps).filter((entry) => entry.isDirectory && entry.isDirectory()).map((entry) => path.join(dir, entry.name));
}

/**
 * Every `.jsonl` file under `dir`, at any depth.
 * @param {string} dir - Folder to walk.
 * @param {object} deps - Seam: `readdir`.
 * @returns {string[]} Absolute paths.
 */
function _walkJsonlFiles(dir, deps) {
  const out = [];
  const folders = [dir];
  while (folders.length > 0) {
    const folder = folders.pop();
    for (const entry of _entriesOf(folder, deps)) {
      if (entry.isDirectory && entry.isDirectory()) folders.push(path.join(folder, entry.name));
      else if (entry.isFile && entry.isFile() && entry.name.endsWith('.jsonl')) out.push(path.join(folder, entry.name));
    }
  }
  return out;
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
 * walked for every `.jsonl` file (the old behavior, shared with Claude and
 * Codex) reads all of these for every conversation — multiplying both the
 * bytes scanned and the token totals themselves several times over, which is
 * the real reason a 2.6 GB `brain` directory produced a 24.7-36.0s cold scan,
 * not merely "a lot of data": most of the data read was the same handful of
 * records copied repeatedly.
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
 * @param {object} deps - Seam: `readdir`.
 * @returns {string[]} Absolute paths; a conversation with no transcript file
 *   contributes its (nonexistent) path anyway — a file that cannot be opened
 *   holds no records.
 */
function _listAntigravityTranscriptFiles(dir, deps) {
  return _foldersIn(dir, deps).map((conversation) => path.join(conversation, ...ANTIGRAVITY_TRANSCRIPT_RELATIVE_PATH));
}

/**
 * Every `usage.json` under `~/.grok/sessions/<encodedCwd>/<sessionId>/` —
 * a two-level, non-recursive listing (encoded-cwd directory, then session
 * directory), unlike Antigravity's one level, since Grok groups its own
 * sessions by working directory first (#3373). A `<sessionId>` directory
 * with no `usage.json` of its own contributes its (nonexistent) path
 * anyway — same "missing file holds no records" convention
 * {@link _listAntigravityTranscriptFiles} already documents.
 * @param {string} dir - `grokSessionsDir`.
 * @param {object} deps - Seam: `readdir`.
 * @returns {string[]} Absolute paths.
 */
function _listGrokUsageFiles(dir, deps) {
  return _foldersIn(dir, deps).flatMap((cwdDir) => _foldersIn(cwdDir, deps)).map((session) => path.join(session, 'usage.json'));
}

// ── What a log says ──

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
 * @property {string} [messageId] - The reply this record is about, where a log
 *   can hold more than one record of the same reply (Claude): of those with the
 *   same id only one is counted, see {@link _oncePerReply}.
 */

/**
 * The model id Claude Code stamps on an assistant line it wrote itself (no
 * model ran): skipped by {@link _takeClaudeLine} (#4074).
 */
const SYNTHETIC_CLAUDE_MODEL = '<synthetic>';

/**
 * Claude Code: per-turn token usage from a session's JSONL transcript.
 *
 * Each assistant turn is one `{"type":"assistant","timestamp":…,"message":
 * {"model":…,"usage":{"input_tokens":…,"output_tokens":…,
 * "cache_creation_input_tokens":…,"cache_read_input_tokens":…}}}` line
 * (verified against this machine's own `~/.claude/projects/*\/*.jsonl`); any
 * other line type, or an assistant line with no `usage` block (a line that is
 * not a model turn), contributes nothing.
 *
 * One turn can be several such lines (#4227): Claude Code writes one per
 * content block, each with the reply's `message.id` and its usage so far. Each
 * gives a record with that id, and {@link _oncePerReply} keeps one of them.
 *
 * A synthetic assistant line contributes nothing either (#4074): Claude Code
 * writes an assistant message with `model: "<synthetic>"` and an all-zero
 * `usage` block when IT, not a model, authored the content -- an API error
 * relayed into the transcript, an interrupted-turn notice. No model ran, so no
 * quota was spent, and letting it through listed `<synthetic>` as a Claude
 * model with 0 tokens in `GET /api/usage/windows`.
 * @param {object} obj - One parsed line.
 * @param {{sessionId: string}} shared - What the file's lines have in common.
 * @param {UsageRecord[]} out - Where the line's record goes.
 * @returns {void}
 */
function _takeClaudeLine(obj, shared, out) {
  if (obj.type !== 'assistant') return;
  const message = obj.message;
  if (message && message.model === SYNTHETIC_CLAUDE_MODEL) return;
  const usage = message && message.usage;
  if (!usage || typeof usage !== 'object') return;
  const timestampMs = Date.parse(obj.timestamp);
  if (!Number.isFinite(timestampMs)) return;
  out.push({
    provider: 'claude',
    model: typeof message.model === 'string' && message.model ? message.model : 'unknown',
    sessionId: shared.sessionId,
    timestampMs,
    inputTokens: Number(usage.input_tokens) || 0,
    outputTokens: Number(usage.output_tokens) || 0,
    cacheCreationInputTokens: Number(usage.cache_creation_input_tokens) || 0,
    cacheReadInputTokens: Number(usage.cache_read_input_tokens) || 0,
    ...(typeof message.id === 'string' && message.id ? { messageId: message.id } : {})
  });
}

/**
 * One record per reply (#4227): of those with the same `messageId`, the one
 * with the largest output, which is the reply's final count, and the first of
 * them if several have it. A record without an id is a reply of its own.
 *
 * Over all of an engine's records at once and not file by file, since the log
 * of a subagent forked from a session repeats a line of that session's.
 * @param {UsageRecord[]} records
 * @returns {UsageRecord[]}
 */
function _oncePerReply(records) {
  const replies = new Map();
  for (const record of records) {
    const reply = record.messageId || record;
    const kept = replies.get(reply);
    if (!kept || record.outputTokens > kept.outputTokens) replies.set(reply, record);
  }
  return [...replies.values()];
}

/**
 * Codex: per-turn token usage from a rollout JSONL session log.
 *
 * Codex's own per-turn record (`{"type":"token_usage_record","payload":
 * {"usage":{"input_tokens":…,"output_tokens":…,"cached_input_tokens":…,
 * "cache_write_input_tokens":…}}}`) carries no model id of its own (verified
 * against this machine's own `~/.codex/sessions/**\/*.jsonl`); the model is
 * instead reported separately, in a `world_state` event's
 * `payload.state.collaboration_mode.model`. So the most recently seen model
 * is carried from line to line in `shared.model`, also from one pass to the
 * next, and every `token_usage_record` is attributed to it — `'unknown'` for
 * a usage record that precedes the first `world_state` in its file.
 * @param {object} obj - One parsed line.
 * @param {{model: string}} shared - The model in use so far; updated here.
 * @param {UsageRecord[]} out - Where the line's record goes.
 * @returns {void}
 */
function _takeCodexLine(obj, shared, out) {
  const payload = obj.payload;
  if (obj.type === 'world_state' && payload) {
    const model = payload.state && payload.state.collaboration_mode && payload.state.collaboration_mode.model;
    if (typeof model === 'string' && model) shared.model = model;
    return;
  }
  if (obj.type !== 'token_usage_record' || !payload || !payload.usage) return;
  const timestampMs = Date.parse(obj.timestamp);
  if (!Number.isFinite(timestampMs)) return;
  const usage = payload.usage;
  out.push({
    provider: 'codex',
    model: shared.model,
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

/**
 * Antigravity: per-turn token usage from a conversation's transcript JSONL.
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
 * @param {object} obj - One parsed line.
 * @param {{sessionId: string}} shared - What the file's lines have in common.
 * @param {UsageRecord[]} out - Where the line's record goes.
 * @returns {void}
 */
function _takeAntigravityLine(obj, shared, out) {
  if (typeof obj.input_tokens !== 'number') return;
  const timestampMs = Date.parse(obj.created_at);
  if (!Number.isFinite(timestampMs)) return;
  out.push({
    provider: 'antigravity',
    model: 'unknown',
    sessionId: shared.sessionId,
    timestampMs,
    inputTokens: Number(obj.input_tokens) || 0,
    outputTokens: Number(obj.output_tokens) || 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: Number(obj.cache_read_tokens) || 0
  });
}

/**
 * Grok: per-turn token usage from a session's `usage.json` (#3373).
 *
 * Unlike the other three, each file here is ONE JSON object: `{ turns: [{
 * turnNumber, endedAt, inputTokens, outputTokens, cachedReadTokens,
 * cacheCreationTokens, reasoningTokens, totalTokens, modelCalls,
 * costUsdTicks, primaryModelId }, ...] }`.
 *
 * `reasoningTokens` has no home in {@link UsageRecord}'s existing 4-field
 * shape (no other provider's parser tracks a 5th token category either —
 * Claude's own extended-thinking tokens aren't split out here), so it is
 * read nowhere, the same deliberate omission {@link _takeAntigravityLine}'s
 * own doc comment calls out for its missing cache-write count.
 * @param {object} obj - The parsed document.
 * @param {{sessionId: string}} shared - What the file's turns have in common.
 * @param {UsageRecord[]} out - Where the turns' records go.
 * @returns {void}
 */
function _takeGrokDocument(obj, shared, out) {
  for (const turn of Array.isArray(obj.turns) ? obj.turns : []) {
    if (!turn || typeof turn !== 'object') continue;
    const timestampMs = Date.parse(turn.endedAt);
    if (!Number.isFinite(timestampMs)) continue;
    out.push({
      provider: 'grok',
      model: typeof turn.primaryModelId === 'string' && turn.primaryModelId ? turn.primaryModelId : 'unknown',
      sessionId: shared.sessionId,
      timestampMs,
      inputTokens: Number(turn.inputTokens) || 0,
      outputTokens: Number(turn.outputTokens) || 0,
      cacheCreationInputTokens: Number(turn.cacheCreationTokens) || 0,
      cacheReadInputTokens: Number(turn.cachedReadTokens) || 0
    });
  }
}

/**
 * How each engine's logs are found and read.
 *  - `dir`: the log folder, under the home directory.
 *  - `list`: every log file in it.
 *  - `shared`: what a file's lines have in common, made once per file.
 *  - `take`: adds what one parsed line holds.
 *  - `oneDocument`: the file is a single JSON document, not one per line.
 */
const LOGS = Object.freeze({
  claude: {
    dir: ['.claude', 'projects'],
    list: _walkJsonlFiles,
    // The transcript file's own basename IS the session id, by Claude
    // Code's own convention (`<sessionId>.jsonl`) — the same identity
    // `lib/profile-reconciler.js#_readClaudeActiveModel` keys on.
    shared: (file) => ({ sessionId: path.basename(file, '.jsonl') }),
    take: _takeClaudeLine
  },
  codex: {
    dir: ['.codex', 'sessions'],
    list: _walkJsonlFiles,
    shared: () => ({ model: 'unknown' }),
    take: _takeCodexLine
  },
  antigravity: {
    dir: ['.gemini', 'antigravity-cli', 'brain'],
    list: _listAntigravityTranscriptFiles,
    // The `<conversation-id>` directory name — three levels up from
    // `.system_generated/logs/transcript.jsonl`, verified against this
    // machine's own real layout.
    shared: (file) => ({ sessionId: path.basename(path.dirname(path.dirname(path.dirname(file)))) }),
    take: _takeAntigravityLine
  },
  grok: {
    dir: ['.grok', 'sessions'],
    list: _listGrokUsageFiles,
    // The `<sessionId>` directory name — one level up from `usage.json`.
    shared: (file) => ({ sessionId: path.basename(path.dirname(file)) }),
    take: _takeGrokDocument,
    oneDocument: true
  }
});

/**
 * Where every engine keeps its logs on this host.
 * @param {string} [home] - Home directory.
 * @returns {{claude: string, codex: string, antigravity: string, grok: string}}
 */
function defaultLogDirs(home = os.homedir()) {
  return Object.fromEntries(PROVIDERS.map((provider) => [provider, path.join(home, ...LOGS[provider].dir)]));
}

// ── Reading one file, from where the last read ended ──

/**
 * What the reader knows about one log file.
 * @typedef {object} LogState
 * @property {number} mtimeMs - With `size` and `ino`: the file as the listing
 *   found it that this state was last read for.
 * @property {number} size
 * @property {number} ino
 * @property {number} parsedUpTo - Where the first line not taken in yet
 *   begins, in bytes.
 * @property {number} stepBytes - How much the next step reads.
 * @property {boolean} upToDate - Whether the file has been read to its end
 *   since then.
 * @property {object} shared - What the file's lines have in common so far.
 * @property {UsageRecord[]} records - From every line before `parsedUpTo`.
 * @property {UsageRecord[]} tail - From a last line that has no line end yet
 *   but is already complete. The next read takes that line again and
 *   replaces this.
 * @property {number} usedAt - The last listing whose pass counted this file.
 */

/**
 * What is known about a file nothing has been read of.
 * @param {string} file - Absolute path.
 * @param {object} log - The engine's entry in {@link LOGS}.
 * @returns {object} The part of a {@link LogState} that reading fills.
 */
function _nothingRead(file, log) {
  return { parsedUpTo: 0, stepBytes: READ_STEP_BYTES, upToDate: false, shared: log.shared(file), records: [], tail: [] };
}

/**
 * The state to go on from for a file as `st` shows it now: the one on record
 * when the file is unchanged or has only grown, a new one otherwise. A file
 * that got shorter, whose time went back, that is another file under the same
 * name, or that was written without growing is not the one that was read.
 * @param {string} file - Absolute path.
 * @param {fs.Stats|null} st - The file now, or null when that is unknown.
 * @param {Map<string, LogState>} states
 * @param {object} log - The engine's entry in {@link LOGS}.
 * @returns {LogState}
 */
function _stateToReadFrom(file, st, states, log) {
  const known = st ? states.get(file) : undefined;
  const sameFile = known !== undefined && known.ino === st.ino;
  if (sameFile && known.mtimeMs === st.mtimeMs && known.size === st.size) return known;
  const grew = sameFile && st.size > known.size && st.mtimeMs >= known.mtimeMs;
  const state = grew ? known : _nothingRead(file, log);
  if (st) Object.assign(state, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
  state.upToDate = false;
  states.set(file, state);
  return state;
}

/**
 * The buffer that reads go through, with room for the byte before the step.
 * One is enough: what a step reads is worked through before the next one.
 */
const _buffer = Buffer.allocUnsafe(READ_STEP_BYTES + 1);

/**
 * Up to `length` bytes of a file, from `position` on. Fewer means the file
 * ends there.
 * @param {string} file - Absolute path.
 * @param {number} position
 * @param {number} length
 * @param {object} deps - Seam: `readFile`, which gives the whole text at once.
 * @returns {Buffer} Valid until the next call.
 * @throws When the file cannot be opened or read.
 */
function _bytesAt(file, position, length, deps) {
  if (deps.readFile) return Buffer.from(deps.readFile(file)).subarray(position, position + length);
  const buffer = length > _buffer.length ? Buffer.allocUnsafe(length) : _buffer;
  const fd = fs.openSync(file, 'r');
  try {
    let filled = 0;
    while (filled < length) {
      const got = fs.readSync(fd, buffer, filled, length - filled, position + filled);
      if (got === 0) break;
      filled += got;
    }
    return buffer.subarray(0, filled);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Add what one line holds. A line that is blank, cut off or not JSON holds
 * nothing.
 * @param {Buffer} bytes - The line, without its line end.
 * @param {object} log - The engine's entry in {@link LOGS}.
 * @param {object} shared - What the file's lines have in common so far.
 * @param {UsageRecord[]} out
 * @returns {void}
 */
function _takeLine(bytes, log, shared, out) {
  let obj;
  try {
    obj = JSON.parse(bytes.toString('utf8'));
  } catch {
    return;
  }
  if (obj && typeof obj === 'object') log.take(obj, shared, out);
}

/**
 * Take in the next stretch of a file, from `state.parsedUpTo` on.
 *
 * Only whole lines move `parsedUpTo`, so a line still being written is held
 * back and read again next time. If that last line is already complete JSON it
 * is counted meanwhile, as `state.tail`: a log need not end with a line end.
 * A single JSON document is the same case, one long last line.
 * @param {string} file - Absolute path.
 * @param {LogState} state - Brought further here.
 * @param {object} log - The engine's entry in {@link LOGS}.
 * @param {object} deps - Seam: `readFile`.
 * @returns {void}
 * @throws When the file cannot be read, or only a line past all bounds is left.
 */
function _readStep(file, state, log, deps) {
  if (state.stepBytes > MAX_LINE_BYTES) throw new Error('a line without an end');
  // The byte before is read too. If no line ends there, the file was
  // rewritten since, even if it has grown past its old size by now.
  const before = state.parsedUpTo > 0 ? 1 : 0;
  const wanted = state.stepBytes + before;
  const got = _bytesAt(file, state.parsedUpTo - before, wanted, deps);
  if (before > 0 && got[0] !== NEWLINE) {
    Object.assign(state, _nothingRead(file, log));
    return;
  }
  const bytes = got.subarray(before);
  const linesEnd = log.oneDocument ? 0 : bytes.lastIndexOf(NEWLINE) + 1;
  for (let from = 0; from < linesEnd;) {
    const end = bytes.indexOf(NEWLINE, from);
    _takeLine(bytes.subarray(from, end), log, state.shared, state.records);
    from = end + 1;
  }
  state.parsedUpTo += linesEnd;
  state.tail = [];
  if (got.length === wanted) {
    // Not even one whole line: the next step looks further.
    state.stepBytes = linesEnd > 0 ? READ_STEP_BYTES : state.stepBytes * 2;
    return;
  }
  // On a copy: this line is taken again next time, from the same starting point.
  if (linesEnd < bytes.length) _takeLine(bytes.subarray(linesEnd), log, { ...state.shared }, state.tail);
  state.upToDate = true;
}

// ── Reading an engine's files, slice by slice ──

/**
 * An engine's log files as one pass found them.
 * @typedef {object} Listing
 * @property {number} pass - The pass it was made for.
 * @property {string[]} unseen - Files not looked at yet.
 * @property {Array<{file: string, st: (fs.Stats|null), state: (LogState|undefined), unreadable: (boolean|undefined)}>} files
 *   Those looked at; newest first once all are. `state` once the file is counted.
 */

/**
 * The reader: remembers every file it has read, and goes on from there.
 * @param {object} [deps] - Seams: `readdir`, `stat`, `readFile`, `fileRecordCache`.
 * @param {function(): void} [deps.beforeEachStep] - Called before a file is looked at, and before each stretch of one is read.
 * @returns {{advance: function(string, string, object=): number, records: function(string, number=): UsageRecord[]}}
 */
function createUsageReader(deps = {}) {
  const stat = deps.stat || fs.statSync;
  const beforeEachStep = deps.beforeEachStep || (() => {});
  /** @type {Map<string, LogState>} */
  const states = deps.fileRecordCache || new Map();
  /** @type {Map<string, Listing>} */
  const listings = new Map();
  let listed = 0;

  /**
   * List an engine's files for a pass, and forget what no pass has counted for
   * a while: deleted files, and those the windows have left behind.
   * @param {string} provider
   * @param {string} dir
   * @param {number} pass
   * @returns {Listing}
   */
  function list(provider, dir, pass) {
    listed += 1;
    for (const [file, state] of states) if (listed - state.usedAt > KEEP_UNUSED_LISTINGS) states.delete(file);
    const listing = { pass, unseen: LOGS[provider].list(dir, deps), files: [] };
    listings.set(provider, listing);
    return listing;
  }

  return {
    /**
     * Go on reading an engine's logs until all are in or the time is up,
     * newest first, so that a pass that is not finished yet has the data most
     * likely to matter (the 5-hour and weekly windows).
     *
     * A folder is listed once per pass, and every file in it is looked at
     * then, also one far older than any window: an old session can be taken
     * up again, and only the time of its last write tells. At least one step
     * is taken, however short the time, so every call gets further.
     * @param {string} provider - One of {@link PROVIDERS}.
     * @param {string} dir - Its log folder.
     * @param {object} [opts]
     * @param {number} [opts.pass] - Which pass this belongs to; a higher number than last time lists the folder again.
     * @param {number} [opts.cutoffMs] - Leave out a file last written before this.
     * @param {number} [opts.deadlineMs] - `Date.now()` value to stop at.
     * @returns {number} How many files are left. At 0 everything is in.
     */
    advance(provider, dir, { pass = 0, cutoffMs = -Infinity, deadlineMs = Infinity } = {}) {
      let listing = listings.get(provider);
      if (!listing || listing.pass < pass) listing = list(provider, dir, pass);

      if (listing.unseen.length > 0) {
        do {
          beforeEachStep();
          const file = listing.unseen.pop();
          let st = null;
          try {
            st = stat(file);
          } catch {
            // Gone since it was listed, or never there (a conversation with no
            // transcript yet): opening it settles that.
          }
          listing.files.push({ file, st });
        } while (listing.unseen.length > 0 && Date.now() <= deadlineMs);
        if (listing.unseen.length > 0) return listing.unseen.length + listing.files.length;
        const writtenAtMs = ({ st }) => (st ? st.mtimeMs : 0);
        listing.files.sort((a, b) => writtenAtMs(b) - writtenAtMs(a));
      }

      const log = LOGS[provider];
      const counted = listing.files.filter(({ st, unreadable }) => !unreadable && !(st && st.mtimeMs < cutoffMs));
      let left = counted.length;
      for (const entry of counted) {
        if (!entry.state) entry.state = _stateToReadFrom(entry.file, entry.st, states, log);
        entry.state.usedAt = listed;
        while (!entry.state.upToDate && !entry.unreadable) {
          beforeEachStep();
          try {
            _readStep(entry.file, entry.state, log, deps);
          } catch {
            // Rotated or deleted since it was listed, or not ours to read: it
            // must not take the pass down. The next pass tries it again.
            entry.unreadable = true;
          }
          if (Date.now() > deadlineMs) return entry.state.upToDate || entry.unreadable ? left - 1 : left;
        }
        left -= 1;
      }
      return 0;
    },

    /**
     * What {@link advance} has counted for an engine so far, each reply once.
     * @param {string} provider - One of {@link PROVIDERS}.
     * @param {number} [sinceMs] - Leave out records from before this.
     * @returns {UsageRecord[]}
     */
    records(provider, sinceMs = -Infinity) {
      const read = listings.get(provider).files.flatMap(({ state }) => (state ? [...state.records, ...state.tail] : []));
      // Only then by time: a reply's other lines may be from before `sinceMs`.
      return _oncePerReply(read).filter((record) => record.timestampMs >= sinceMs);
    }
  };
}

// ── The windows ──

/**
 * When the windows of one answer begin, in epoch milliseconds. The time zone
 * the calendar-bound ones follow is `lib/usage-windows.js`'s business; here
 * they are numbers.
 * @typedef {object} WindowStarts
 * @property {number} fiveHour
 * @property {number} weekly
 * @property {number} monthly
 * @property {number|null} sprint - Null for no sprint window.
 */

/**
 * All tokens of one record, each counted once.
 * @param {UsageRecord} record
 * @returns {number}
 */
function _totalOf(record) {
  const total = record.inputTokens + record.outputTokens;
  if (CACHED_WITHIN_INPUT.includes(record.provider)) return total;
  return total + record.cacheCreationInputTokens + record.cacheReadInputTokens;
}

/**
 * Sum every token field over the records falling in `[startMs, endMs)`. The
 * total is not always the sum of the four: see {@link CACHED_WITHIN_INPUT}.
 * @param {UsageRecord[]} records
 * @param {number} startMs
 * @param {number} endMs
 * @returns {{inputTokens: number, outputTokens: number, cacheCreationInputTokens: number,
 *   cacheReadInputTokens: number, totalTokens: number, windowStart: string, windowEnd: string}}
 */
function _sumWindow(records, startMs, endMs) {
  const sums = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, totalTokens: 0 };
  for (const r of records) {
    if (r.timestampMs < startMs || r.timestampMs >= endMs) continue;
    for (const field of TOKEN_FIELDS) sums[field] += r[field];
    sums.totalTokens += _totalOf(r);
  }
  return {
    ...sums,
    windowStart: new Date(startMs).toISOString(),
    windowEnd: new Date(endMs).toISOString()
  };
}

/**
 * For each value of a record's field, whatever `make` makes of the records that have it.
 * @param {UsageRecord[]} records
 * @param {string} field
 * @param {function(UsageRecord[]): object} make
 * @returns {object} Keyed by the field's value.
 */
function _per(field, records, make) {
  const groups = new Map();
  for (const record of records) {
    const group = groups.get(record[field]);
    if (group) group.push(record);
    else groups.set(record[field], [record]);
  }
  return Object.fromEntries([...groups].map(([value, group]) => [value, make(group)]));
}

/**
 * One engine's windows, per model and per session.
 *
 * A model or a session with no record since the earliest window began is not
 * listed: whether its file happened to be read must not show.
 * @param {UsageRecord[]} records - The engine's, from {@link earliestStart} on.
 * @param {number} nowMs - Where every window ends.
 * @param {WindowStarts} starts
 * @returns {{models: object, sessions: object}} `models` as `{[model]: {fiveHour, weekly, monthly, sprint}}`.
 *   `sessions` as `{[sessionId]: {[model]: {fiveHour, weekly, sprint}}}`:
 *   per model there too, because a session that switched models has records
 *   under more than one (#2599), and without `monthly`, because a single
 *   session rarely spans a month.
 */
function sumUp(records, nowMs, starts) {
  // Null, not a fabricated default boundary, without a sprint start: a
  // "sprint" is a Charter-dispatched span of arbitrary length, not a
  // fixed-duration calendar window this could derive on its own.
  const since = (own, startMs) => (Number.isFinite(startMs) ? _sumWindow(own, startMs, nowMs + 1) : null);
  return {
    models: _per('model', records, (own) => ({
      fiveHour: since(own, starts.fiveHour), weekly: since(own, starts.weekly),
      monthly: since(own, starts.monthly), sprint: since(own, starts.sprint)
    })),
    sessions: _per('sessionId', records, (session) => _per('model', session, (own) => ({
      fiveHour: since(own, starts.fiveHour), weekly: since(own, starts.weekly), sprint: since(own, starts.sprint)
    })))
  };
}

/**
 * The start of the earliest window. Nothing before it can change a number.
 * @param {WindowStarts} starts
 * @returns {number}
 */
function earliestStart(starts) {
  return Math.min(starts.fiveHour, starts.weekly, starts.monthly, Number.isFinite(starts.sprint) ? starts.sprint : Infinity);
}

/**
 * A default start for the sprint window when the caller gives none: the
 * timestamp of this install's own most recent git tag (`git describe --tags
 * --abbrev=0`, then that tag's commit time) — a real anchor in THIS repo's
 * own dual-sprint versioning convention (each tag IS a sprint boundary here),
 * not an invented fixed span. Falls back to `nowMs - 24h` when there is no
 * git repo, no tag, or git is unavailable or too slow — still a real instant,
 * never null, so `windows.sprint` is populated whenever a caller asks for the
 * auto-resolved default rather than an explicit `sprintStartMs`.
 * @param {number} nowMs
 * @param {object} [deps] - Seams: `execGit` (defaults to a real `execFileSync('git', …, {cwd: repoRoot})`), `repoRoot` (defaults to `process.cwd()`).
 * @returns {number}
 */
function defaultSprintStartMs(nowMs, deps = {}) {
  const repoRoot = deps.repoRoot || process.cwd();
  const execGit = deps.execGit || ((args) => childProcess.execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: GIT_TIMEOUT_MS }));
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

// ── The process ──

/**
 * What the server can ask for, by operation name.
 * @param {ReturnType<typeof createUsageReader>} reader
 * @returns {Object<string, function(object): any>}
 */
function handlersFor(reader) {
  return {
    /**
     * Work on one engine's logs for one slice. The windows come with the
     * answer that ends the pass, or with every one if `partial` asks for them.
     *
     * Every answer says which pass it belongs to, how far that has got and
     * whether it is at the end, so that the sums of an unfinished one cannot
     * be taken for the whole.
     * @param {{provider: string, dir: string, pass: number, nowMs: number, starts: WindowStarts, budgetMs: number, partial: boolean}} slice
     * @returns {{pass: number, filesLeft: number, complete: boolean, models: (object|undefined), sessions: (object|undefined)}}
     */
    read({ provider, dir, pass, nowMs, starts, budgetMs, partial }) {
      const cutoffMs = earliestStart(starts);
      const filesLeft = reader.advance(provider, dir, { pass, cutoffMs, deadlineMs: Date.now() + budgetMs });
      const answer = { pass, filesLeft, complete: filesLeft === 0 };
      return answer.complete || partial ? { ...answer, ...sumUp(reader.records(provider, cutoffMs), nowMs, starts) } : answer;
    },
    /**
     * @param {{nowMs: number}} request
     * @returns {number} See {@link defaultSprintStartMs}.
     */
    sprintStart: ({ nowMs }) => defaultSprintStartMs(nowMs)
  };
}

// Only when actually forked, never when required (see `lib/dir-scanner-child.js`).
if (require.main === module) {
  // Outlive nothing, and end by signal: `lib/dir-scanner-child.js` says why.
  const end = () => { process.kill(process.pid, 'SIGKILL'); };
  process.on('disconnect', end);
  // A process whose parent is gone has another one.
  const server = process.ppid;
  const handlers = handlersFor(createUsageReader({ beforeEachStep: () => { if (process.ppid !== server) end(); } }));
  process.on('message', ({ id, op, payload }) => {
    let reply;
    try {
      reply = { id, ok: true, value: handlers[op](payload) };
    } catch (err) { // prawduct:allow prawduct/broad-except -- top of the child's call stack; the error is reported to the supervisor, not swallowed
      reply = { id, ok: false, error: { message: err.message, code: err.code } };
    }
    // The callback keeps a server that has just gone away from being an error here.
    process.send(reply, () => {});
  });
}

module.exports = { PROVIDERS, defaultLogDirs, createUsageReader, sumUp, earliestStart, defaultSprintStartMs, handlersFor };
