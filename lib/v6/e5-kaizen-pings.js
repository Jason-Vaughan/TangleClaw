'use strict';

/**
 * Mid-sprint friction pings (#3551): a one-line note about something that got
 * in the way, captured the moment it happens. A ping is not a Kaizen item. It
 * waits in `kaizen_pings` until it is promoted into the ledger with the full
 * set of fields a ledger item needs, or dismissed. Neither ever deletes it.
 *
 * Two kinds of fact sit in one row, and this module keeps them apart:
 *
 * - `id`, `created_at`, `source`, `project_id`, `session_id` and `lane` are the
 *   server's. They come from the `caller` the route verified, and a request
 *   body that names any of them is ignored.
 * - {@link CALLER_REPORTED_FIELDS} are what the caller said. Nothing here
 *   checks them against git, GitHub or a sprint, so every surface that shows
 *   them says who reported them.
 *
 * All the text is untrusted: an agent will read it later. It is held to one
 * bounded line on the way in, and shown as quoted data on the way out.
 *
 * The table is declared in `lib/store/_schema.js#_kaizenPingsDdl`. Results are
 * `{ok, code}` like the sibling {@link module:lib/v6/e5-kaizen-ledger}.
 *
 * @module lib/v6/e5-kaizen-pings
 */

const crypto = require('node:crypto');
const e5 = require('./e5-kaizen-ledger');

const PING_KINDS = Object.freeze(['ux', 'cli', 'flake', 'defect']);
const PING_STATUSES = Object.freeze(['open', 'promoted', 'dismissed']);

/** Longest value, in characters, of each piece of caller text. */
const LIMITS = Object.freeze({ summary: 280, ref: 200, sprint: 40, branch: 255, reason: 280 });

/** Row fields that hold a caller's own claim, never a fact the server checked. */
const CALLER_REPORTED_FIELDS = Object.freeze([
  'summary', 'ref', 'sprint', 'caller_reported_branch', 'caller_reported_commit'
]);

/**
 * How many pings one caller may record in each window. The first stops a
 * runaway loop, the second a slow one. Counted from the stored rows, so a
 * server restart does not reset them.
 */
const RATE_WINDOWS = Object.freeze([
  Object.freeze({ seconds: 60, max: 10 }),
  Object.freeze({ seconds: 3600, max: 60 })
]);

const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 500;

/** The ledger fields {@link promotePing} needs from its caller, as `e5.detectItem` requires them. */
const PROMOTE_REQUIRED_FIELDS = Object.freeze([
  'originSprint', 'findingId', 'defectCategory', 'rootCause', 'correctiveActionSpec', 'ownerRole', 'verificationClass', 'targetMetric'
]);
const PROMOTE_OPTIONAL_TEXT = Object.freeze(['ownerLane', 'linkedRuleId', 'logicalProjectId']);
const PROMOTE_OPTIONAL_NUMBERS = Object.freeze(['linkedIssueId', 'linkedPrId']);

/**
 * Hold a caller's text to one printable line: control characters and line
 * separators become spaces, and every character that shows nothing is dropped,
 * so a stored value cannot start a new line, or tell an agent something the
 * person reading the same line does not see.
 *
 * Two Unicode properties, because neither covers it alone: `Cf` has the marks
 * that reorder text and the tag letters, `DI` (default-ignorable) the variation
 * selectors and blank fillers. An emoji joined from several is stored apart.
 * @param {string} value
 * @returns {string}
 */
function toSingleLine(value) {
  return value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cf}\p{DI}]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/**
 * Read one optional piece of caller text.
 * @param {*} value
 * @param {number} max - Longest accepted length, in characters.
 * @returns {{ok: boolean, value: (string|null)}} `value` is null when nothing was given.
 */
function _optionalText(value, max) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, value: null };
  const text = toSingleLine(value);
  return { ok: Array.from(text).length <= max, value: text || null };
}

/** @param {string} field @returns {{ok: false, code: string, field: string}} A refusal naming the field at fault. */
function _invalid(field) {
  return { ok: false, code: 'INVALID_REQUEST', field };
}

/**
 * Whether the caller has used up a window, and how long until it may retry.
 * Each session has its own count; the Operator, who has no session, has one.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{source: string, projectId: (number|null), sessionId: (number|null)}} caller
 * @param {number} nowMs
 * @returns {number} Seconds to wait, or 0 when the ping may be recorded.
 */
function _retryAfterSeconds(db, caller, nowMs) {
  let wait = 0;
  for (const { seconds, max } of RATE_WINDOWS) {
    // The oldest ping that still fills the window: once it ages out there is room.
    const row = db.prepare(
      `SELECT created_at FROM kaizen_pings
       WHERE source = ? AND project_id IS ? AND session_id IS ? AND created_at > ?
       ORDER BY created_at DESC LIMIT 1 OFFSET ?`
    ).get(caller.source, caller.projectId, caller.sessionId, new Date(nowMs - seconds * 1000).toISOString(), max - 1);
    if (row) wait = Math.max(wait, Math.ceil((Date.parse(row.created_at) + seconds * 1000 - nowMs) / 1000), 1);
  }
  return wait;
}

/**
 * Record one friction ping.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} args
 * @param {{source: ('operator'|'session'), projectId: (number|null), sessionId: (number|null), lane: (string|null)}} args.caller -
 *   Who the route verified. Never taken from the request body.
 * @param {object} args.report - The request body: `kind`, `summary`, and optionally `ref` (or `route`,
 *   the page a web report came from, stored as the ref), `sprint`, `branch` and `commitSha`.
 * @param {() => number} [args.now] - Epoch milliseconds.
 * @param {() => string} [args.newId]
 * @returns {{ok: boolean, code: string, id?: string, field?: string, retryAfterSeconds?: number}}
 */
function createPing(db, { caller, report, now = Date.now, newId = crypto.randomUUID }) {
  if (!PING_KINDS.includes(report.kind)) return _invalid('kind');
  const summary = _optionalText(report.summary, LIMITS.summary);
  if (!summary.ok || !summary.value) return _invalid('summary');
  if (report.ref != null && report.route != null) return _invalid('route');
  const ref = _optionalText(report.ref != null ? report.ref : report.route, LIMITS.ref);
  if (!ref.ok) return _invalid(report.ref != null ? 'ref' : 'route');
  const sprint = _optionalText(report.sprint, LIMITS.sprint);
  if (!sprint.ok) return _invalid('sprint');
  const branch = _optionalText(report.branch, LIMITS.branch);
  if (!branch.ok) return _invalid('branch');
  const commit = report.commitSha == null ? null : report.commitSha;
  if (commit !== null && !(typeof commit === 'string' && /^[0-9a-f]{7,64}$/i.test(commit))) return _invalid('commitSha');

  const nowMs = now();
  const retryAfterSeconds = _retryAfterSeconds(db, caller, nowMs);
  if (retryAfterSeconds > 0) return { ok: false, code: 'RATE_LIMIT', retryAfterSeconds };

  const id = newId();
  db.prepare(
    `INSERT INTO kaizen_pings (id, created_at, source, project_id, session_id, lane, kind, summary, ref, sprint,
       caller_reported_branch, caller_reported_commit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, new Date(nowMs).toISOString(), caller.source, caller.projectId, caller.sessionId, caller.lane,
    report.kind, summary.value, ref.value, sprint.value, branch.value, commit);
  return { ok: true, code: 'RECORDED', id };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {object|undefined}
 */
function getPing(db, id) {
  return db.prepare('SELECT * FROM kaizen_pings WHERE id = ?').get(id);
}

/**
 * List pings, newest first. An unknown `status`, `kind` or `limit` is refused
 * rather than ignored, so a mistyped filter never reads as "everything".
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} args
 * @param {object} args.query - `sprint`, `status`, `kind`, `limit`, each optional, as query-string text.
 * @param {string[]|null} args.logicalProjectIds - The logical projects the caller may see, or null for
 *   every ping. A scoped caller never sees the Operator's pings, which belong to no project.
 * @returns {{ok: boolean, code: string, field?: string, pings?: object[], callerReportedFields?: string[]}}
 */
function listPings(db, { query, logicalProjectIds }) {
  const clauses = [];
  const params = [];
  for (const [field, allowed] of [['status', PING_STATUSES], ['kind', PING_KINDS], ['sprint', null]]) {
    const value = query[field];
    if (value === undefined || value === '') continue;
    if (allowed && !allowed.includes(value)) return _invalid(field);
    clauses.push(`${field} = ?`);
    params.push(value);
  }
  let limit = LIST_DEFAULT_LIMIT;
  if (query.limit !== undefined && query.limit !== '') {
    if (!/^[1-9]\d{0,8}$/.test(query.limit)) return _invalid('limit');
    limit = Math.min(Number(query.limit), LIST_MAX_LIMIT);
  }
  if (logicalProjectIds !== null) {
    clauses.push(`project_id IN (SELECT legacy_project_id FROM v6_legacy_project_map
      WHERE logical_project_id IN (SELECT value FROM json_each(?)))`);
    params.push(JSON.stringify(logicalProjectIds));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const pings = db.prepare(`SELECT * FROM kaizen_pings ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(...params, limit);
  return { ok: true, code: 'LISTED', callerReportedFields: [...CALLER_REPORTED_FIELDS], pings };
}

/**
 * Promote an open ping into a Kaizen ledger item, and record the item's id on
 * the ping. Every field the ledger requires must come from the caller: a
 * one-line ping holds no root cause or corrective action, and this never fills
 * one in. The one thing added is a reference back to the ping itself. The item
 * and the ping change together or not at all.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: string, fields: object, triagedBy: string, now?: () => number, newId?: () => string}} args
 * @returns {{ok: boolean, code: string, id?: string, itemId?: string, fields?: string[]}} `fields` names what is
 *   missing or malformed.
 */
function promotePing(db, { id, fields, triagedBy, now = Date.now, newId = crypto.randomUUID }) {
  const ping = getPing(db, id);
  if (!ping) return { ok: false, code: 'NOT_FOUND' };
  if (ping.status !== 'open') return { ok: false, code: 'INVALID_TRANSITION' };

  const refs = fields.originEvidenceRefs === undefined ? [] : fields.originEvidenceRefs;
  const bad = [
    ...PROMOTE_REQUIRED_FIELDS.filter((f) => typeof fields[f] !== 'string' || !fields[f].trim()),
    ...PROMOTE_OPTIONAL_TEXT.filter((f) => fields[f] != null && typeof fields[f] !== 'string'),
    ...PROMOTE_OPTIONAL_NUMBERS.filter((f) => fields[f] != null && !(Number.isSafeInteger(fields[f]) && fields[f] > 0)),
    ...(Array.isArray(refs) && refs.every((r) => typeof r === 'string') ? [] : ['originEvidenceRefs'])
  ];
  if (bad.length) return { ok: false, code: 'INVALID_REQUEST', fields: bad };

  const at = new Date(now()).toISOString();
  const item = { originEvidenceRefs: [...refs, `kaizen-ping:${id}`], now: () => at, newId };
  for (const f of [...PROMOTE_REQUIRED_FIELDS, ...PROMOTE_OPTIONAL_TEXT, ...PROMOTE_OPTIONAL_NUMBERS]) {
    if (fields[f] != null) item[f] = fields[f];
  }
  db.exec('SAVEPOINT kaizen_ping_promote');
  try {
    const detected = e5.detectItem(db, item);
    if (detected.ok) {
      db.prepare("UPDATE kaizen_pings SET status = 'promoted', promoted_item_id = ?, triaged_at = ?, triaged_by = ? WHERE id = ?")
        .run(detected.id, at, triagedBy, id);
    }
    db.exec('RELEASE kaizen_ping_promote');
    return detected.ok ? { ok: true, code: 'PROMOTED', id, itemId: detected.id } : detected;
  } catch (err) { // prawduct:allow prawduct/broad-except -- undoes the half-made promotion, then rethrows
    db.exec('ROLLBACK TO kaizen_ping_promote');
    db.exec('RELEASE kaizen_ping_promote');
    throw err;
  }
}

/**
 * Dismiss an open ping. The row stays, with who dismissed it, when, and the
 * reason if one was given.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: string, reason?: string, triagedBy: string, now?: () => number}} args
 * @returns {{ok: boolean, code: string, id?: string, field?: string}}
 */
function dismissPing(db, { id, reason, triagedBy, now = Date.now }) {
  const text = _optionalText(reason, LIMITS.reason);
  if (!text.ok) return _invalid('reason');
  const ping = getPing(db, id);
  if (!ping) return { ok: false, code: 'NOT_FOUND' };
  if (ping.status !== 'open') return { ok: false, code: 'INVALID_TRANSITION' };
  db.prepare("UPDATE kaizen_pings SET status = 'dismissed', dismiss_reason = ?, triaged_at = ?, triaged_by = ? WHERE id = ?")
    .run(text.value, new Date(now()).toISOString(), triagedBy, id);
  return { ok: true, code: 'DISMISSED', id };
}

/** What a caller must send for each field a ping can be refused over. */
const FIELD_RULES = Object.freeze({
  kind: `kind must be one of ${PING_KINDS.join(', ')}`,
  summary: `summary is required: one line, at most ${LIMITS.summary} characters`,
  ref: `ref must be text of at most ${LIMITS.ref} characters`,
  route: `route must be text of at most ${LIMITS.ref} characters, and is not sent together with ref`,
  sprint: `sprint must be text of at most ${LIMITS.sprint} characters`,
  branch: `branch must be text of at most ${LIMITS.branch} characters`,
  commitSha: 'commitSha must be a commit hash of 7 to 64 hex characters',
  reason: `reason must be text of at most ${LIMITS.reason} characters`,
  status: `status must be one of ${PING_STATUSES.join(', ')}`,
  limit: 'limit must be a whole number above 0'
});

/**
 * Say in one sentence why a ping request was refused, so the CLI and the web
 * UI show the same words.
 * @param {{code: string, field?: string, fields?: string[], retryAfterSeconds?: number}} result
 * @returns {string}
 */
function describeRefusal(result) {
  if (result.code === 'RATE_LIMIT') return `Too many friction pings. Try again in ${result.retryAfterSeconds} seconds.`;
  if (result.code === 'NOT_FOUND') return 'No friction ping has that id.';
  if (result.code === 'INVALID_TRANSITION') return 'That friction ping was already promoted or dismissed.';
  if (result.field) return `Friction ping refused: ${FIELD_RULES[result.field]}.`;
  if (result.fields) return `Promoting a ping needs every Kaizen ledger field. Missing or malformed: ${result.fields.join(', ')}.`;
  return `The Kaizen ledger refused the item: ${result.code}. Check verificationClass and the field lengths.`;
}

module.exports = {
  PING_KINDS,
  PING_STATUSES,
  LIMITS,
  CALLER_REPORTED_FIELDS,
  RATE_WINDOWS,
  PROMOTE_REQUIRED_FIELDS,
  toSingleLine,
  createPing,
  getPing,
  listPings,
  promotePing,
  dismissPing,
  describeRefusal
};
