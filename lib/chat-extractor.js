'use strict';

/**
 * Transcript-backed assistant extraction (#3547): the chat's live view read
 * from the engine's own session transcript where one exists, with the pane
 * as the fallback, and a rendered-screen reading of the pane's bottom rows
 * for the CLI gate — each with its provenance named.
 *
 * The chat live view (`public/v6-shell.js#extractLiveTurns`) reconstructs
 * the conversation from raw tmux scrollback: ANSI, wrapping, spinners,
 * footers and tool chrome all have to be recognised and thrown away, and
 * every engine draws them differently. Every provider that writes a
 * structured transcript already holds the same turns as records: Claude
 * Code's per-project JSONL, Codex's rollout log, Gemini CLI's chat file
 * under Antigravity, Grok's chat history, Aider's markdown log. This module
 * reads the TAIL of that transcript — the turns since the operator last
 * spoke — through the adapters `lib/transcript.js` resolves with, and hands
 * them to the client as `provenance: 'transcript'`. A provider with no local
 * transcript (OpenClaw runs on another host), a transcript not yet written,
 * or one that cannot be read answers `provenance: 'pane'` with a `reason`, and
 * the client keeps parsing the pane exactly as before. Speech only: text
 * blocks, never thinking, tool calls, tool results, or the harness's own
 * injected wrappers — the chat shows what was said, as the pane does.
 *
 * The gate half is `lib/rendered-screen.js`: the pane's VISIBLE rows and
 * cursor, read once per poll, so the client's gate classifier is handed the
 * bottom prompt region alone (nothing at all when the engine is at its
 * composer) instead of the deep scrollback tail.
 *
 * Nothing here writes: the transcript is the engine's own file and is only
 * read; the B2 conversation record is untouched (the pane is not a record,
 * and neither is this).
 */

const fs = require('node:fs');
const { createLogger } = require('./logger');
const transcript = require('./transcript');
const renderedScreen = require('./rendered-screen');

const log = createLogger('chat-extractor');

/** Injectable seams, so tests never touch a real transcript home, tmux or the clock. */
const _internal = {
  /** How many trailing bytes of a JSONL transcript one read covers: the turns since the operator last spoke sit at the end. */
  tailBytes: 512 * 1024,
  /** How long a failed resolution is remembered before the transcript is looked for again. */
  resolveTtlMs: 60 * 1000,
  /** How many sessions' screen buffers and resolutions are kept before the oldest is dropped. */
  maxEntries: 256,
  now: () => Date.now(),
  /**
   * @param {string} tmuxSession
   * @returns {object} One visible-pane frame, as `lib/rendered-screen.js#readFrame` reads it.
   */
  readFrame: (tmuxSession) => renderedScreen.readFrame(tmuxSession),
  /**
   * The engine's wake profile, for its composer signature. Required lazily:
   * the profile table is built from the engine store, which a reader of this
   * module alone must not have to open.
   * @param {string} engineId
   * @returns {object|null}
   */
  wakeProfile(engineId) {
    try {
      return require('./medusa-wake').ENGINE_WAKE_PROFILES[engineId] || null;
    } catch (err) {
      log.debug('No wake profile for the composer signature', { engineId, error: err.message });
      return null;
    }
  }
};

/** A harness's own speaker label → the two roles the chat shows. */
const ROLE_OF = Object.freeze({ user: 'user', human: 'user', assistant: 'assistant', gemini: 'assistant', model: 'assistant' });

/** A Claude Code user record that is the harness's own, not the operator's words. */
const CLAUDE_INJECTED_RE = /^\s*<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr)\b/;
/** A system-reminder block the harness appends to an operator's message. */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/** A Codex user record that is a wrapper the CLI wrote, not the operator's words. */
const CODEX_WRAPPER_RE = /^\s*<(?:environment_context|user_instructions|permissions|turn_context|collaboration_mode|turn_aborted)\b/;

/**
 * The text of a content field: a string as is, or the `text` of each block
 * that carries one. Only speech blocks do — Claude's `text` (its `thinking`,
 * `tool_use` and `tool_result` blocks carry other fields), Codex's
 * `input_text`/`output_text`, and Gemini's and Grok's untyped `{text}`.
 * @param {*} content
 * @returns {string}
 */
function _blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/**
 * One parsed transcript record → what was said, or null for a record that is
 * not speech (a tool call, a tool result, a snapshot, token counts, a
 * harness wrapper, an injected reminder).
 * @param {string} harness - Normalized harness key (`lib/transcript.js#_normalizeHarness`).
 * @param {object} obj - One parsed JSONL line.
 * @returns {{role: ('user'|'assistant'), text: string, timestamp: (string|null)}|null}
 */
function _speech(harness, obj) {
  if (!obj || typeof obj !== 'object') return null;
  const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : null;
  let role = null;
  let text = '';
  if (harness === 'claude') {
    if ((obj.type !== 'user' && obj.type !== 'assistant') || obj.isMeta === true) return null;
    const msg = obj.message && typeof obj.message === 'object' ? obj.message : {};
    role = ROLE_OF[msg.role] || ROLE_OF[obj.type];
    text = _blocksText(msg.content);
    if (role === 'user') {
      if (CLAUDE_INJECTED_RE.test(text)) return null;
      text = text.replace(SYSTEM_REMINDER_RE, '');
    }
  } else if (harness === 'codex') {
    const payload = obj.payload;
    if (obj.type !== 'response_item' || !payload || payload.type !== 'message') return null;
    role = ROLE_OF[payload.role] || null;
    text = _blocksText(payload.content);
    if (role === 'user' && CODEX_WRAPPER_RE.test(text)) return null;
  } else if (harness === 'grok' || harness === 'antigravity') {
    role = ROLE_OF[obj.type] || null;
    text = _blocksText(obj.content);
  }
  if (!role || !text.trim()) return null;
  return { role, text: text.trim(), timestamp };
}

/**
 * The last `tailBytes` of a file as text, and whether the read began inside
 * the file (so its first line may be a fragment).
 * @param {string} file - Absolute path.
 * @param {number} tailBytes
 * @returns {{text: string, partialStart: boolean}}
 */
function _readTail(file, tailBytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString('utf8', 0, n), partialStart: start > 0 };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The speech in a transcript's tail, oldest first. Claude, Codex and Grok
 * transcripts are read from the last `tailBytes` (a fragmentary first line is
 * dropped). An Antigravity chat (one JSON document in Gemini CLI's older
 * builds, JSONL in its later ones, both read by `transcript.readMessages`)
 * and Aider's markdown log go through `readMessages` whole: the document
 * and the markdown have no line to cut at, and the two Gemini forms are told
 * apart there, not here.
 * @param {string} harness - Normalized harness key.
 * @param {string} file - Absolute transcript path.
 * @returns {Promise<{supported: boolean, messages: Array<{role: string, text: string, timestamp: (string|null)}>}>}
 */
async function _tailSpeech(harness, file) {
  const adapter = transcript.ADAPTERS[harness];
  const format = adapter ? adapter.format : null;
  if (!format) return { supported: false, messages: [] };
  if (format === 'markdown' || format === 'json') {
    const read = await transcript.readMessages(harness, file);
    const messages = read.messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text && m.text.trim())
      .map((m) => ({ role: m.role, text: m.text.trim(), timestamp: m.timestamp || null }));
    return { supported: read.supported, messages };
  }
  const { text, partialStart } = _readTail(file, _internal.tailBytes);
  const lines = text.split('\n');
  if (partialStart) lines.shift();
  const messages = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const m = _speech(harness, obj);
    if (m) messages.push(m);
  }
  return { supported: true, messages };
}

/**
 * The exchange in flight: the operator's last message and every assistant
 * turn after it.
 * @param {Array<{role: string, text: string, timestamp: (string|null)}>} messages - Oldest first.
 * @returns {{userText: (string|null), turns: Array<{role: 'assistant', text: string, timestamp: (string|null)}>}}
 */
function _sinceLastUser(messages) {
  const turns = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') return { userText: m.text, turns: turns.reverse() };
    turns.push({ role: 'assistant', text: m.text, timestamp: m.timestamp });
  }
  return { userText: null, turns: turns.reverse() };
}

/** Per active session: the resolved transcript (or the time a resolution last failed). */
const resolutions = new Map();
/** Per tmux session: the rendered-screen buffer. */
const buffers = new Map();

/**
 * Keep a map at its cap by dropping its oldest insertion.
 * @param {Map} map
 * @returns {void}
 */
function _cap(map) {
  while (map.size > _internal.maxEntries) map.delete(map.keys().next().value);
}

/**
 * The transcript file of an active session, resolved once and kept while it
 * exists; a failed resolution is retried after `resolveTtlMs`.
 * @param {{path: string}} project - The project row.
 * @param {{id: *, startedAt?: string, endedAt?: string}} active - The active session row.
 * @param {string} harness - Normalized harness key.
 * @returns {string|null}
 */
function _resolveFor(project, active, harness) {
  const key = String(active.id);
  const known = resolutions.get(key);
  const now = _internal.now();
  if (known) {
    if (known.file && fs.existsSync(known.file)) return known.file;
    if (!known.file && now - known.at < _internal.resolveTtlMs) return null;
  }
  const file = transcript.resolve(harness, project.path, active);
  resolutions.delete(key);
  resolutions.set(key, { file, at: now });
  _cap(resolutions);
  return file;
}

/**
 * The transcript half of {@link liveSource}.
 * @param {object} project
 * @param {object} active
 * @param {string} harness
 * @returns {Promise<{provenance: ('transcript'|'pane'), harness: string, turns: (Array|null), userText: (string|null), reason: (string|null)}>}
 */
async function _transcriptSource(project, active, harness) {
  const pane = (reason) => ({ provenance: 'pane', harness, turns: null, userText: null, reason });
  const adapter = transcript.ADAPTERS[harness];
  if (!adapter || !adapter.format) return pane('unsupported-harness');
  if (!project || typeof project.path !== 'string') return pane('no-project-path');
  const file = _resolveFor(project, active, harness);
  if (!file) return pane('no-transcript');
  let read;
  try {
    read = await _tailSpeech(harness, file);
  } catch (err) {
    log.debug('Transcript tail unreadable', { harness, error: err.message });
    return pane('unreadable');
  }
  if (!read.supported) return pane('unsupported-harness');
  if (read.messages.length === 0) return pane('no-speech');
  const { userText, turns } = _sinceLastUser(read.messages);
  return { provenance: 'transcript', harness, turns, userText, reason: null };
}

/**
 * The rendered-screen half of {@link liveSource}: one frame of the visible
 * pane through the session's own buffer. Never throws: a pane that cannot be
 * read answers `screen: null` with the reason.
 * @param {{tmuxSession?: string, engineId?: string}} active
 * @returns {{screen: (object|null), screenReason: (string|null)}}
 */
function _screenSource(active) {
  if (!active || !active.tmuxSession) return { screen: null, screenReason: 'no-pane' };
  let frame;
  try {
    frame = _internal.readFrame(active.tmuxSession);
  } catch (err) {
    log.debug('Visible pane unreadable for the rendered screen', { session: active.tmuxSession, error: err.message });
    return { screen: null, screenReason: 'pane-unreadable' };
  }
  const key = String(active.tmuxSession);
  let buffer = buffers.get(key);
  if (!buffer) {
    buffer = new renderedScreen.RenderedScreenBuffer();
    buffers.set(key, buffer);
    _cap(buffers);
  }
  const applied = buffer.apply(frame, { profile: _internal.wakeProfile(active.engineId) });
  const s = applied.screen;
  return {
    screen: {
      provenance: 'rendered-screen',
      atComposer: s.atComposer,
      composerRow: s.composerRow,
      rows: s.rows,
      gate: s.gate,
      height: frame.height,
      cursor: frame.cursor,
      alternateScreen: Boolean(frame.alternateScreen),
      clearedRows: applied.clearedRows.length,
      gateFrames: applied.gateFrames,
      reason: s.reason
    },
    screenReason: null
  };
}

/**
 * What the chat's live view should read from, for one project's active
 * session: the transcript's turns since the operator last spoke when the
 * engine keeps a readable one, else the pane (`reason` says why), and the
 * rendered screen's bottom rows for the gate when the pane can be read.
 * @param {{project: ({id: *, name: string, path: string}|null), active: ({id: *, engineId: string, tmuxSession?: string, startedAt?: string}|null)}} args
 *   The project row and its active session row, as the store serves them.
 * @returns {Promise<{provenance: ('transcript'|'pane'), harness: (string|null),
 *   turns: (Array<{role: 'assistant', text: string, timestamp: (string|null)}>|null), userText: (string|null),
 *   reason: (string|null), screen: (object|null), screenReason: (string|null)}>}
 */
async function liveSource({ project, active }) {
  if (!active) {
    return { provenance: 'pane', harness: null, turns: null, userText: null, reason: 'no-active-session', screen: null, screenReason: 'no-active-session' };
  }
  const harness = transcript._normalizeHarness(active.engineId);
  const screen = _screenSource(active);
  const source = await _transcriptSource(project, active, harness);
  return Object.assign(source, screen);
}

/**
 * Forget every cached resolution and screen buffer (tests, and a store reset).
 * @returns {void}
 */
function _reset() {
  resolutions.clear();
  buffers.clear();
}

module.exports = {
  liveSource,
  _speech,
  _sinceLastUser,
  _tailSpeech,
  _reset,
  _internal
};
