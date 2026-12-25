'use strict';

/**
 * Opt-in Medusa wire codecs (#3602): the setting that turns them on, what a
 * session tells the Hub about itself, and the checks on a structured message
 * in either direction.
 *
 * A sender may hand the Hub a `canonicalMessage` (a small JSON object with a
 * `kind`) beside the plain text. The Hub picks a compact wire format for it,
 * encodes it, and writes the one-line audit text a person reads. TangleClaw
 * does none of that itself.
 *
 * The rules everything here keeps (Architect ruling A-V6812-G0-LA-R5):
 *
 * - **Off unless opted in.** `codec`, `profile` and `canonicalMessage` are
 *   refused with a stable code while off, never ignored and never sent as plain
 *   text instead. A project turns them on with `medusaCodecs: true`; the
 *   literal `TANGLECLAW_MEDUSA_CODECS=1` turns them on for the whole server.
 *   Nothing in a request can turn them on.
 * - **Claims, not state.** What a structured message says never changes or
 *   authorizes a session, a control, a chunk, a merge gate or a route.
 * - **The Hub decides the format.** TangleClaw never decodes a wire text,
 *   negotiates, or retries a refused structured send as plain text.
 * - **A retry is the same request.** The Hub compares a repeated idempotency
 *   key with the codec, profile and canonical message first asked for, so
 *   {@link frameCanonicalMessage} writes one message one way whatever order its
 *   keys arrived in, and the send path forwards `auto` as `auto`.
 *
 * @module lib/medusa-codecs
 */

const { createLogger } = require('./logger');

const log = createLogger('medusa-codecs');

/**
 * The exact codec identifiers a caller may name (Invariant 3), taken from
 * Medusa's own `SignalGateRouter.js` (the 5-profile Rosetta Signal Gate) —
 * `'auto'` is the sentinel documented there ("passing an explicit profile,
 * or codec: 'auto'") that defers the choice to the Hub's own capability
 * handling (Invariant 4); it is never resolved or downgraded locally.
 * @type {ReadonlyArray<string>}
 */
const MEDUSA_CODEC_ALLOWLIST = Object.freeze([
  'auto',
  'typed-cmd-v1',
  'compact-json-v1',
  'positional-compact-v1',
  'blackboard-ref-v1',
  'hub-compiled-graph',
  'nl-baseline-v1',
  'graph-delta-v1'
]);

/**
 * The exact signal-gate profile names a caller may request (Invariant 3),
 * taken from `SignalGateRouter.js`'s own `PROFILES` list. `'fallback'` is
 * deliberately excluded: it is that router's own internal outcome for an
 * unrecognized profile or a receiver with no codec support, never a value
 * a caller asks for.
 * @type {ReadonlyArray<string>}
 */
const MEDUSA_PROFILE_ALLOWLIST = Object.freeze([
  'audit-slice',
  'reasoning-safe',
  'sprint-blackboard',
  'positional-compact',
  'stateless-cli'
]);

/** @type {number} `canonicalMessage`'s deepest allowed nesting (Invariant 3). */
const CANONICAL_MESSAGE_MAX_DEPTH = 6;
/** @type {number} Most keys any one object in `canonicalMessage` may carry. */
const CANONICAL_MESSAGE_MAX_KEYS = 64;
/** @type {number} Longest array `canonicalMessage` may contain. */
const CANONICAL_MESSAGE_MAX_ARRAY_LENGTH = 256;
/** @type {number} Longest string `canonicalMessage` may contain. */
const CANONICAL_MESSAGE_MAX_STRING_LENGTH = 4096;
/** @type {number} `canonicalMessage`'s largest allowed serialized byte size. */
const CANONICAL_MESSAGE_MAX_BYTES = 16384;

/** @type {ReadonlyArray<string>} Keys rejected anywhere in `canonicalMessage` (Invariant 3). */
const CANONICAL_MESSAGE_FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

/**
 * The limits a value is held to, and the name its refusals use.
 * @typedef {object} JsonLimits
 * @property {string} label - What the refusal calls the value.
 * @property {number} depth - Deepest allowed nesting.
 * @property {number} keys - Most keys any one object may carry.
 * @property {number} array - Longest array.
 * @property {number} string - Longest string.
 */

/** @type {Readonly<JsonLimits>} What a sender's `canonicalMessage` is held to. */
const CANONICAL_LIMITS = Object.freeze({
  label: 'canonicalMessage',
  depth: CANONICAL_MESSAGE_MAX_DEPTH,
  keys: CANONICAL_MESSAGE_MAX_KEYS,
  array: CANONICAL_MESSAGE_MAX_ARRAY_LENGTH,
  string: CANONICAL_MESSAGE_MAX_STRING_LENGTH
});

/**
 * What a `codecEnvelope` from the Hub is held to. Wider than the message it was
 * made from, on purpose: an envelope carries that message several times over
 * (payload, wire text, audit text, the codec's own metadata), partly as one long
 * string rather than many short ones, and nested deeper. Held to the sender's
 * limits, an accepted message over about 4 KB lost its envelope on arrival,
 * though the sender had been told it was received.
 *
 * These and the two sizes below were set from the Hub's own codecs (Medusa
 * 1.4.1), each given messages at the sender's limits: they made up to 235 KB in
 * all, 107,000 characters of text, lists of 515 and 8 levels. One codec
 * (`graph-delta-v1`) writes a record per value, so a message of thousands of tiny
 * values can still go over; it then arrives as its text alone.
 * @type {Readonly<JsonLimits>}
 */
const ENVELOPE_LIMITS = Object.freeze({
  label: 'codecEnvelope',
  depth: CANONICAL_MESSAGE_MAX_DEPTH + 3,
  keys: CANONICAL_MESSAGE_MAX_KEYS * 2,
  array: CANONICAL_MESSAGE_MAX_ARRAY_LENGTH * 4,
  string: CANONICAL_MESSAGE_MAX_STRING_LENGTH * 2
});

/** @type {number} Largest `codecEnvelope` kept, once serialized. */
const CODEC_ENVELOPE_MAX_BYTES = CANONICAL_MESSAGE_MAX_BYTES * 16;

/** @type {number} Longest of the three texts an envelope carries whole. */
const CODEC_ENVELOPE_MAX_TEXT_LENGTH = CANONICAL_MESSAGE_MAX_BYTES * 8;

/** @type {ReadonlyArray<string>} The envelope fields that hold a whole message as one string. */
const CODEC_ENVELOPE_TEXT_FIELDS = Object.freeze(['payload', 'wireText', 'humanAuditText']);

/**
 * Recursively bound a parsed JSON value — depth, key count, array length,
 * string length, and a forbidden-key check against prototype-pollution-shaped
 * keys at every level (Invariant 3). Pure: never mutates `value`.
 * @param {*} value - The value at this level (the whole message on the first call).
 * @param {number} depth - Current nesting depth (0 at the top).
 * @param {Readonly<JsonLimits>} limits - The limits to hold it to.
 * @returns {{ok: true}|{ok: false, error: string}}
 */
function _boundJson(value, depth, limits) {
  if (depth > limits.depth) {
    return { ok: false, error: `${limits.label} nests deeper than ${limits.depth} levels` };
  }
  if (typeof value === 'string') {
    if (value.length > limits.string) {
      return { ok: false, error: `${limits.label} contains a string longer than ${limits.string} characters` };
    }
    return { ok: true };
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return { ok: true };
  if (Array.isArray(value)) {
    if (value.length > limits.array) {
      return { ok: false, error: `${limits.label} contains an array longer than ${limits.array} entries` };
    }
    for (const item of value) {
      const inner = _boundJson(item, depth + 1, limits);
      if (!inner.ok) return inner;
    }
    return { ok: true };
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length > limits.keys) {
      return { ok: false, error: `${limits.label} contains an object with more than ${limits.keys} keys` };
    }
    for (const key of keys) {
      if (CANONICAL_MESSAGE_FORBIDDEN_KEYS.includes(key)) {
        return { ok: false, error: `${limits.label} contains a forbidden key "${key}"` };
      }
      const inner = _boundJson(value[key], depth + 1, limits);
      if (!inner.ok) return inner;
    }
    return { ok: true };
  }
  // undefined, a function, a symbol: not valid JSON data at all.
  return { ok: false, error: `${limits.label} must be JSON-serializable data` };
}

/**
 * Validate a caller-supplied `canonicalMessage` (Invariant 3): must already
 * be parsed JSON data (never a raw string the caller expects THIS function
 * to parse — a CLI or route layer's own JSON.parse failure is its own,
 * earlier error, reported without echoing the payload), within the depth/
 * key/array/string/byte bounds above, and free of prototype-pollution-
 * shaped keys at every level.
 * @param {*} value - The parsed `canonicalMessage` value.
 * @returns {{ok: true}|{ok: false, error: string, code: string}}
 */
function validateCanonicalMessage(value) {
  let bytes;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch { // prawduct:allow prawduct/broad-except -- a value JSON.stringify cannot serialize (a circular reference) is exactly as invalid as one that is too big
    return { ok: false, error: 'canonicalMessage must be JSON-serializable data', code: 'MEDUSA_CANONICAL_MESSAGE_INVALID' };
  }
  if (bytes > CANONICAL_MESSAGE_MAX_BYTES) {
    return { ok: false, error: `canonicalMessage is larger than ${CANONICAL_MESSAGE_MAX_BYTES} bytes once serialized`, code: 'MEDUSA_CANONICAL_MESSAGE_INVALID' };
  }
  const bounded = _boundJson(value, 0, CANONICAL_LIMITS);
  if (!bounded.ok) return { ok: false, error: bounded.error, code: 'MEDUSA_CANONICAL_MESSAGE_INVALID' };
  return { ok: true };
}

/**
 * Bound a `codecEnvelope` the Hub delivered (Invariant 6): a plain object,
 * within {@link ENVELOPE_LIMITS}, with no prototype-pollution-shaped key. The
 * three fields that carry a whole message as one string get their own, longer
 * limit; any other string does not.
 * @param {*} value - `message.codecEnvelope`, exactly as the Hub sent it.
 * @returns {{ok: true}|{ok: false, error: string}}
 */
function validateCodecEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'codecEnvelope must be a JSON object' };
  }
  let bytes;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch { // prawduct:allow prawduct/broad-except -- a value JSON.stringify cannot serialize is exactly as unusable as one that is too big
    return { ok: false, error: 'codecEnvelope must be JSON-serializable data' };
  }
  if (bytes > CODEC_ENVELOPE_MAX_BYTES) {
    return { ok: false, error: `codecEnvelope is larger than ${CODEC_ENVELOPE_MAX_BYTES} bytes once serialized` };
  }
  const rest = {};
  for (const key of Object.keys(value)) {
    if (CODEC_ENVELOPE_TEXT_FIELDS.includes(key) && typeof value[key] === 'string') {
      if (value[key].length > CODEC_ENVELOPE_MAX_TEXT_LENGTH) {
        return { ok: false, error: `codecEnvelope.${key} is longer than ${CODEC_ENVELOPE_MAX_TEXT_LENGTH} characters` };
      }
    } else {
      // Defined, not assigned: assigning a parsed `__proto__` key would set the
      // copy's prototype and hide the key from the check below.
      Object.defineProperty(rest, key, { value: value[key], enumerable: true });
    }
  }
  return _boundJson(rest, 0, ENVELOPE_LIMITS);
}

/**
 * Whether the opt-in Medusa wire-codec path is enabled for the whole server
 * (Invariant 1) — exact literal `'1'`, never a truthy-coerced non-empty
 * string, so `TANGLECLAW_MEDUSA_CODECS=0`/`=false`/a typo all read as off.
 * @returns {boolean}
 */
function _medusaCodecsEnabledByEnv() {
  return process.env.TANGLECLAW_MEDUSA_CODECS === '1';
}

/**
 * The single opt-in gate + validator for `codec`/`profile`/`canonicalMessage`
 * (Invariant 1, Invariant 3), run by the core send path
 * (`lib/medusa.js#sendMessage`) and, earlier, by the tracked send route
 * (`lib/medusa-send.js`), before anything is recorded or reaches the Hub.
 *
 * Absent all three fields, this is a no-op success — the legacy path is
 * untouched. Present any of the three while disabled, this fails closed
 * with a stable code rather than silently stripping them (Invariant 1).
 * @param {object} fields
 * @param {string} [fields.codec]
 * @param {string} [fields.profile]
 * @param {*} [fields.canonicalMessage] - Already-parsed JSON data, not a raw string.
 * @param {object} [opts]
 * @param {boolean} [opts.enabled] - Overrides the env-var read above (a test seam,
 *   and the one explicit per-call opt-in Invariant 1 allows alongside the env var).
 * @returns {{ok: true, fields: object}|{ok: false, error: string, code: string}}
 */
function validateCodecFields({ codec, profile, canonicalMessage } = {}, opts = {}) {
  const named = codec !== undefined || profile !== undefined || canonicalMessage !== undefined;
  if (!named) return { ok: true, fields: {} };
  const enabled = typeof opts.enabled === 'boolean' ? opts.enabled : _medusaCodecsEnabledByEnv();
  if (!enabled) {
    return {
      ok: false,
      error: 'codec/profile/canonicalMessage require the opt-in Medusa wire-codec path (set medusaCodecs to true in the project settings, or TANGLECLAW_MEDUSA_CODECS=1 for the whole server)',
      code: 'MEDUSA_CODECS_DISABLED'
    };
  }
  if (codec !== undefined && !MEDUSA_CODEC_ALLOWLIST.includes(codec)) {
    return { ok: false, error: `codec must be one of: ${MEDUSA_CODEC_ALLOWLIST.join(', ')}`, code: 'MEDUSA_CODEC_INVALID' };
  }
  if (profile !== undefined && !MEDUSA_PROFILE_ALLOWLIST.includes(profile)) {
    return { ok: false, error: `profile must be one of: ${MEDUSA_PROFILE_ALLOWLIST.join(', ')}`, code: 'MEDUSA_PROFILE_INVALID' };
  }
  if (canonicalMessage !== undefined) {
    const bounded = validateCanonicalMessage(canonicalMessage);
    if (!bounded.ok) return bounded;
  }
  const fields = {};
  if (codec !== undefined) fields.codec = codec;
  if (profile !== undefined) fields.profile = profile;
  if (canonicalMessage !== undefined) fields.canonicalMessage = canonicalMessage;
  return { ok: true, fields };
}

// ── The structured message a sender writes ──

/** @type {ReadonlyArray<string>} The verdicts the Hub accepts on a finding or a ruling. */
const CANONICAL_VERDICTS = Object.freeze(['PASS', 'ACCEPT', 'HOLD', 'REJECT', 'APPROVED', 'DEFERRED']);

/**
 * A refusal of a structured message, in the shape {@link validateCanonicalMessage}
 * uses. The text names a field or a rule, never the message's own contents.
 * @param {string} error - What is wrong.
 * @returns {{ok: false, error: string, code: string}}
 */
function _refuse(error) {
  return { ok: false, error, code: 'MEDUSA_CANONICAL_MESSAGE_INVALID' };
}

/**
 * What a message of its kind is missing, or null when it is complete. The same
 * rules the Hub applies, asked first so a message it would refuse costs no
 * exchange. A kind with no rule here is the Hub's to accept or refuse.
 * @param {object} message - A bounded canonical message.
 * @returns {string|null} The problem, for the sender.
 */
function _kindProblem(message) {
  const { kind, verdict, findings, summary } = message;
  if (kind === 'review.findings' || kind === 'decision.verdict') {
    if (!CANONICAL_VERDICTS.includes(verdict)) {
      return `canonicalMessage of kind ${kind} needs a verdict: ${CANONICAL_VERDICTS.join(', ')}`;
    }
    if (verdict === 'HOLD' && !summary && !(Array.isArray(findings) && findings.length > 0)) {
      return `canonicalMessage of kind ${kind} with verdict HOLD needs a finding or a summary`;
    }
  }
  if (kind === 'audit.conflict' && findings !== undefined && !Array.isArray(findings)) {
    return 'canonicalMessage of kind audit.conflict needs findings to be an array when given';
  }
  return null;
}

/**
 * A copy of a JSON value with every object's keys in one order. Array order
 * carries meaning and is kept.
 * @param {*} value - Bounded JSON data.
 * @returns {*}
 */
function _sortKeys(value) {
  if (Array.isArray(value)) return value.map(_sortKeys);
  if (!value || typeof value !== 'object') return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) sorted[key] = _sortKeys(value[key]);
  return sorted;
}

/**
 * Turn what a sender wrote into the message the Hub is given: checked, addressed
 * and in one key order.
 *
 * TangleClaw fills in `from` and `to`, because it knows both: a session sends as
 * its own workspace, and the Hub refuses a structured message addressed to
 * anyone but the recipient. A value that says otherwise is refused rather than
 * corrected, so nobody is quoted as saying something they did not write.
 * @param {*} value - The parsed `canonicalMessage`, as the caller gave it.
 * @param {{from: string, to: string}} addresses - The sender's own workspace id and the recipient's.
 * @returns {{ok: true, value: object}|{ok: false, error: string, code: string}}
 */
function frameCanonicalMessage(value, { from, to }) {
  const bounded = validateCanonicalMessage(value);
  if (!bounded.ok) return bounded;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return _refuse('canonicalMessage must be a JSON object');
  if (typeof value.kind !== 'string' || value.kind === '') return _refuse('canonicalMessage needs a kind');
  if (value.from !== undefined && value.from !== from) {
    return _refuse('canonicalMessage.from is not this session\'s own workspace id; leave it out and TangleClaw fills it in');
  }
  if (value.to !== undefined && value.to !== to) {
    return _refuse('canonicalMessage.to is not the workspace id this message is sent to; leave it out and TangleClaw fills it in');
  }
  const problem = _kindProblem(value);
  if (problem) return _refuse(problem);
  const { kind, id, from: _from, to: _to, ...rest } = value;
  return { ok: true, value: { kind, ...(id !== undefined ? { id: _sortKeys(id) } : {}), from, to, ..._sortKeys(rest) } };
}

/**
 * The same structured fields, addressed to the workspace id a stale handle
 * turned out to mean. The Hub refuses a structured message whose own `to`
 * disagrees with the request's, so the two move together or the retry of a
 * rotated handle can never succeed.
 * @param {{canonicalMessage?: *}} fields - The structured fields of the request.
 * @param {string} staleTo - The id the send first named.
 * @param {string} to - The id it is being retried against.
 * @returns {object} `fields` itself when there is nothing to change.
 */
function retargetCodecFields(fields, staleTo, to) {
  const message = fields.canonicalMessage;
  if (!message || typeof message !== 'object' || message.to !== staleTo) return fields;
  return { ...fields, canonicalMessage: { ...message, to } };
}

/**
 * One value of a structured message as it reads in a line of text.
 * @param {*} value - A scalar, or anything else a sender put there.
 * @returns {string}
 */
function _inline(value) {
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * One readable line for a structured message, in the same form as the audit
 * text the Hub writes. It is what a message sent without text of its own says to
 * a peer that reads plain text, and to the dashboard.
 *
 * It describes what this sender is about to send. It never stands in for the
 * Hub's `humanAuditText` on a message received.
 * @param {object} message - A framed canonical message.
 * @returns {string}
 */
function renderHumanAuditText(message) {
  const parts = [`[${_inline(message.kind)}] ${_inline(message.from)} -> ${_inline(message.to)}`];
  /**
   * Add `name=value` when the message carries a usable value.
   * @param {string} name - The label.
   * @param {*} value - The field.
   * @param {string} [prefix] - Put before the value, such as `#` for a number.
   * @returns {void}
   */
  const add = (name, value, prefix = '') => {
    if (value === undefined || value === null || value === '') return;
    const shown = Array.isArray(value) ? value.map((v) => prefix + _inline(v)).join(',') : prefix + _inline(value);
    if (shown) parts.push(`${name}=${shown}`);
  };
  /**
   * Add `name=[a, b]` when the message carries a non-empty list.
   * @param {string} name - The label.
   * @param {*} value - The field.
   * @param {string} separator - Put between the entries.
   * @returns {void}
   */
  const addList = (name, value, separator) => {
    if (Array.isArray(value) && value.length > 0) parts.push(`${name}=[${value.map(_inline).join(separator)}]`);
  };
  add('id', message.id);
  add('issue', message.issue, '#');
  add('pr', message.pr, '#');
  add('repo', message.repository);
  add('base', message.base);
  add('head', message.headRefOid);
  add('verdict', message.verdict);
  add('status', message.status);
  add('tests', message.tests);
  addList('scope', message.scope, ', ');
  addList('constraints', message.constraints, '; ');
  if (Array.isArray(message.findings) && message.findings.length > 0) parts.push(`findings=${message.findings.length}`);
  if (message.summary) parts.push(`summary="${_inline(message.summary)}"`);
  // One message, one line: a line break or a terminal control in a field would
  // let its text pass for a second message in an inbox listing.
  // eslint-disable-next-line no-control-regex -- deliberately matching control characters to remove them
  return parts.join(' | ').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ');
}

// ── What a session opts into, and what it tells the Hub ──

/**
 * The codecs a TangleClaw session can be sent, for the Hub's registration
 * record: every codec a sender may name, without the `auto` sentinel, which
 * names no format. A session reads the message text and the Hub's audit text
 * whichever of them was used.
 * @type {ReadonlyArray<string>}
 */
const SUPPORTED_CODECS = Object.freeze(MEDUSA_CODEC_ALLOWLIST.filter((codec) => codec !== 'auto'));

/**
 * How long a registration call may hold up the switchboard's own handshake.
 * Well inside the listener's 10-second handshake deadline, so a Hub that never
 * answers this call costs the session a moment and not its connection.
 * @type {number}
 */
const ADVERTISE_TIMEOUT_MS = 2000;

/**
 * Reads this module makes of the rest of TangleClaw, replaceable in a test.
 * Required when called: `lib/medusa.js` and `lib/medusa-listener.js` load this
 * module while they are loading themselves.
 */
const _deps = {
  /**
   * @param {string} projectPath - Project directory.
   * @returns {object} Its settings, defaults filled in.
   */
  loadProjectConfig: (projectPath) => require('./store').projectConfig.load(projectPath),
  /**
   * @param {number} id - Session id.
   * @returns {object|null} The session's record.
   */
  getSession: (id) => require('./store').sessions.get(id),
  /**
   * @param {string} engineId - Engine id, connection-qualified or not.
   * @returns {object|null} The engine's profile.
   */
  getEngineProfile: (engineId) => require('./engines').resolveProfile(engineId),
  /**
   * @param {number} id - Session id.
   * @returns {{model: (string|null)}|null} The model the session was launched or switched to, when one was chosen.
   */
  getBoundProfile: (id) => require('./profile-reconciler').getDesiredProfile(`session:${id}`)
};

/**
 * Whether a project may send structured messages: its own `medusaCodecs`
 * setting, or the server-wide switch. Only a literal `true` counts, and a
 * settings file that cannot be read has opted in to nothing.
 * @param {string|null|undefined} projectPath - The project's directory; none for the Project Master.
 * @returns {boolean}
 */
function codecsOptedIn(projectPath) {
  if (_medusaCodecsEnabledByEnv()) return true;
  if (!projectPath) return false;
  const config = _deps.loadProjectConfig(projectPath);
  return Boolean(config) && config.medusaCodecs === true;
}

/**
 * Whether an engine's model thinks before it answers, from what the engine's
 * profile declares (`capabilities.reasoningModel`): the entry for the model when
 * there is one, else the engine's default. An engine that declares nothing is
 * unknown, which is not the same as no.
 * @param {object|null|undefined} engineProfile - The engine's profile.
 * @param {string|null} [modelId] - The model the session is bound to, when one was chosen.
 * @returns {boolean|null} Null when the profile does not say.
 */
function deriveReasoningModel(engineProfile, modelId = null) {
  const declared = engineProfile && engineProfile.capabilities && engineProfile.capabilities.reasoningModel;
  if (!declared || typeof declared !== 'object') return null;
  const models = declared.models;
  const answer = modelId && models && Object.prototype.hasOwnProperty.call(models, modelId) ? models[modelId] : declared.default;
  return typeof answer === 'boolean' ? answer : null;
}

/**
 * The answer of {@link deriveReasoningModel} for a live session. A participant
 * that is not a session (the Project Master, the operator bridge) has no bound
 * engine to read here and is unknown. Never throws: this only advises the Hub's
 * choice of format, so failing to work it out must not stop a message.
 * @param {string|number} sessionId - The listener key.
 * @returns {boolean|null}
 */
function sessionReasoningModel(sessionId) {
  const id = Number(sessionId);
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    const session = _deps.getSession(id);
    if (!session || !session.engineId) return null;
    const bound = _deps.getBoundProfile(id);
    return deriveReasoningModel(_deps.getEngineProfile(session.engineId), bound ? bound.model : null);
  } catch (err) { // prawduct:allow prawduct/broad-except -- advice for the Hub's format choice; unknown is a complete answer, and the cause is logged
    log.warn('Could not work out whether a session\'s model is a reasoning model', { sessionId: String(sessionId), error: err.message });
    return null;
  }
}

/**
 * The name the Hub itself gives a workspace it first hears of over its socket:
 * the id without its random suffix. Registered under the same name, an opted-in
 * session reads the same in every roster as one that is not.
 * @param {string} workspaceId - The workspace id.
 * @returns {string}
 */
function _hubNameOf(workspaceId) {
  const cut = workspaceId.lastIndexOf('-');
  return cut > 0 ? workspaceId.slice(0, cut) : workspaceId;
}

/**
 * Tell the Hub, over `POST /workspaces/register`, which codecs a workspace can
 * be sent and whether its model is a reasoning model.
 *
 * It has to come BEFORE the socket registers the same id. The Hub keeps the
 * capabilities only on this route, and refuses it (409) for an id already on
 * record under another path, which is what its socket route leaves behind.
 *
 * The Hub requires a path and shows it to every peer, so it is given an opaque
 * one: where a project lives on this machine is not a peer's business.
 *
 * Never throws and never blocks the session: the worst outcome is a peer the
 * Hub knows less about.
 * @param {object} options
 * @param {string} options.workspaceId - The id about to register.
 * @param {boolean|null} options.reasoningModel - Left out of the call when null, which the Hub reads as no.
 * @param {string} options.baseUrl - The Hub's HTTP address.
 * @param {typeof fetch} [options.fetchImpl] - Fetch override (test seam).
 * @param {number} [options.timeoutMs] - Deadline on the call.
 * @returns {Promise<{advertised: boolean, reason: (string|null)}>} `reason` is
 *   `already-registered`, `http-<status>` or `unreachable`.
 */
async function advertiseWorkspace({ workspaceId, reasoningModel, baseUrl, fetchImpl, timeoutMs = ADVERTISE_TIMEOUT_MS }) {
  let outcome;
  try {
    const res = await (fetchImpl || fetch)(`${baseUrl}/workspaces/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        workspaceId,
        name: _hubNameOf(workspaceId),
        path: `tangleclaw:${workspaceId}`,
        supportedCodecs: SUPPORTED_CODECS,
        ...(typeof reasoningModel === 'boolean' ? { reasoningModel } : {})
      })
    });
    if (res.ok) outcome = { advertised: true, reason: null };
    else outcome = { advertised: false, reason: res.status === 409 ? 'already-registered' : `http-${res.status}` };
  } catch (err) { // prawduct:allow prawduct/broad-except -- a refused, reset or timed-out call all mean the same here, and the session must still connect
    log.debug('Medusa capability registration failed', { workspaceId, error: err.message });
    outcome = { advertised: false, reason: 'unreachable' };
  }
  if (outcome.advertised) {
    log.info('Told the Medusa Hub what this session can be sent', { workspaceId, reasoningModel });
  } else {
    log.warn('The Medusa Hub did not record what this session can be sent; plain and structured messages still work', {
      workspaceId, reason: outcome.reason
    });
  }
  return outcome;
}

/**
 * The registration a listener makes just before its socket registers, or null
 * when there is none to make: the project has not opted in, or the participant
 * is not a session. Null is synchronous on purpose, so a session that has not
 * opted in connects exactly as it did before this existed.
 * @param {object} options
 * @param {string|number} options.sessionId - The listener key.
 * @param {string} options.projectPath - The session's project directory.
 * @param {string} options.workspaceId - The id about to register.
 * @param {string} options.baseUrl - The Hub's HTTP address.
 * @param {typeof fetch} [options.fetchImpl] - Fetch override (test seam).
 * @returns {Promise<{advertised: boolean, reason: (string|null)}>|null}
 */
function advertiseSession({ sessionId, projectPath, workspaceId, baseUrl, fetchImpl }) {
  const id = Number(sessionId);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (!codecsOptedIn(projectPath)) return null;
  return advertiseWorkspace({ workspaceId, reasoningModel: sessionReasoningModel(id), baseUrl, fetchImpl });
}

module.exports = {
  MEDUSA_CODEC_ALLOWLIST,
  SUPPORTED_CODECS,
  CANONICAL_MESSAGE_MAX_DEPTH,
  CANONICAL_MESSAGE_MAX_BYTES,
  CODEC_ENVELOPE_MAX_TEXT_LENGTH,
  validateCanonicalMessage,
  validateCodecEnvelope,
  validateCodecFields,
  frameCanonicalMessage,
  retargetCodecFields,
  renderHumanAuditText,
  codecsOptedIn,
  deriveReasoningModel,
  sessionReasoningModel,
  advertiseWorkspace,
  advertiseSession,
  _deps
};
