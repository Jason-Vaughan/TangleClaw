'use strict';

/**
 * Rule labels (#2029).
 *
 * An operator deciding between two proposed rules has to be able to say which
 * one they mean, and the only reliable name a rule has is its database id. The
 * number an author types into a rule's text can be missing, stale or simply
 * wrong — rule #117 can open with "RULE #94" — so every surface that shows a
 * rule labels it from the id and treats the text as text.
 *
 * The browser has no bundler, so `public/api-helper.js` carries the same
 * functions (`tcRuleLabel`, `tcStripSameIdPrefix`, `tcDisplayRuleText`,
 * `tcAuthoredIdMismatch`); `test/rule-label-drift.test.js` runs both copies
 * on the same inputs.
 *
 * #3579: the canonical rule-content digest lives here too, deliberately —
 * this module requires nothing beyond node's own `crypto` and opens no
 * store, so any surface that shows a digest label (`tc rules`) can import
 * it without pulling SQLite into a client that documents itself as
 * store-free (`bin/tc`). The
 * store-backed acknowledgment that USES this digest
 * (`lib/rule-receipt-redelivery.js#recordAcknowledgedDigest`/
 * `isAlreadyAcknowledged`) stays in that module, which already needs the
 * store for other reasons — only the pure derivation moved.
 */

const crypto = require('node:crypto');

/**
 * Matches an authored "RULE #<n> — " opening, any case, any dash.
 * The id group is compared against the row's own id by the caller.
 */
const AUTHORED_PREFIX = /^\s*RULE\s*#(\d+)\s*[—–-]\s*/i;

/**
 * Normalise a rule id, refusing anything that is not a positive integer.
 * Throwing is deliberate: a renderer that reaches here without an id would
 * otherwise print an unlabelled rule, which is the defect this module ends.
 * @param {unknown} id - The rule's database id (number, or a numeric string)
 * @returns {number}
 */
function _ruleId(id) {
  const n = typeof id === 'string' && /^\d+$/.test(id.trim()) ? Number(id) : id;
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
    throw new TypeError(`a rule label needs a positive integer id, got ${String(id)}`);
  }
  return n;
}

/**
 * The label a rule is known by everywhere: "Rule #<id>".
 * @param {number|string} id - The rule's database id
 * @returns {string}
 */
function ruleLabel(id) {
  return `Rule #${_ruleId(id)}`;
}

/**
 * Drop an authored "RULE #<id> — " opening when it names this same rule, so a
 * labelled line does not read "Rule #120 — RULE #120 — …". A prefix naming a
 * different id is left in place: showing the mismatch is the point.
 * @param {number|string} id - The rule's database id
 * @param {string} content - The rule's stored text
 * @returns {string} The text to display after the label (untrimmed)
 */
function stripSameIdPrefix(id, content) {
  const text = typeof content === 'string' ? content : '';
  const m = AUTHORED_PREFIX.exec(text);
  if (m && Number(m[1]) === _ruleId(id)) return text.slice(m[0].length);
  return text;
}

/**
 * A rule as one displayable string: its label, then its text.
 * The stored content is never changed by this; it only decides what is shown.
 * @param {{id: number|string, content?: string}} rule - A session_rules row
 * @returns {string}
 */
function displayRuleText(rule) {
  if (!rule || typeof rule !== 'object') throw new TypeError('displayRuleText needs a rule object');
  const label = ruleLabel(rule.id);
  const body = stripSameIdPrefix(rule.id, rule.content).trim();
  return body ? `${label} — ${body}` : label;
}

/**
 * The number a rule's text claims for itself, when it is NOT the rule's own.
 * Only a leading "RULE #<n> — " counts: a number mentioned later in the text
 * ("supersedes: RULE #97") is a reference, not a claim. Surfaces use this to
 * flag the mismatch rather than merely leave it on the page.
 * @param {{id: number|string, content?: string}} rule - A session_rules row
 * @returns {number|null} The claimed id, or null when there is no mismatch
 */
function authoredIdMismatch(rule) {
  if (!rule || typeof rule !== 'object') throw new TypeError('authoredIdMismatch needs a rule object');
  const own = _ruleId(rule.id);
  const m = AUTHORED_PREFIX.exec(typeof rule.content === 'string' ? rule.content : '');
  return m && Number(m[1]) !== own ? Number(m[1]) : null;
}

/**
 * The full canonical digest of one rule's content (#3579): sha256 of its
 * exact UTF-8 bytes, independent of its numeric id, which rotates under
 * re-sync even when the content it names is byte-for-byte unchanged. Never
 * trimmed or otherwise normalized — any content change, however small,
 * must produce a different digest, never be silently collapsed into
 * "the same rule".
 * @param {string} content - A rule's exact stored content
 * @returns {string} 64-character lowercase hex sha256
 */
function ruleContentDigest(content) {
  return crypto.createHash('sha256').update(String(content), 'utf8').digest('hex');
}

/**
 * A short, stable human label for `tc rules`/receipt output, derived from
 * the SAME full digest {@link ruleContentDigest} computes — never a second,
 * independently-written algorithm (#3579: one derivation, reused by every
 * surface, is what keeps a `tc rules` label and the redelivery module's own
 * dedup check from silently drifting apart over time).
 * @param {string} content
 * @returns {string} The first 12 hex characters of the full digest
 */
function ruleContentDigestLabel(content) {
  return ruleContentDigest(content).slice(0, 12);
}

/**
 * The canonical identity of a SET of rules (#3579): an unambiguous,
 * length-delimited serialization of every rule's own full content digest,
 * sorted so the identity is independent of read order — two reads of the
 * same logical set, however differently ordered, must identify alike.
 * Duplicates are preserved (a multiset, not a Set): two different rules
 * that happen to share identical content both count, rather than silently
 * collapsing to one.
 *
 * Length-prefixed per digest, not bare concatenation, so the serialization
 * can never be ambiguously re-split — true regardless of whether every
 * digest in a given call happens to share one fixed width.
 * @param {string[]} contents - Each rule's exact stored content
 * @returns {string} 64-character lowercase hex sha256 of the serialized multiset
 */
function ruleSetDigest(contents) {
  const digests = contents.map(ruleContentDigest).sort();
  const serialized = digests.map((d) => `${d.length}:${d}`).join('');
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

module.exports = {
  ruleLabel, stripSameIdPrefix, displayRuleText, authoredIdMismatch,
  ruleContentDigest, ruleContentDigestLabel, ruleSetDigest
};
