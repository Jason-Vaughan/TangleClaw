'use strict';

/**
 * Secret scanner (CC-4, #343) — flag-only detection of high-signal credential
 * patterns in text. **It never scrubs, masks, or blocks** — the Continuity
 * Contract's secret policy is "flag on detection; the operator (or assistant,
 * on request) remediates manually" (`continuity-contract.md` §"Secrets").
 *
 * The detector is deliberately a small set of HIGH-CONFIDENCE patterns rather
 * than a broad heuristic: a noisy scanner that flags every long string trains
 * the operator to ignore the badge, which defeats the purpose. Each pattern
 * matches a credential whose shape is distinctive enough that a hit is almost
 * certainly a real secret.
 *
 * **Privacy invariant:** the scanner returns the matched pattern *types* only
 * — never the matched secret value. A caller that persists or renders the
 * result (the uploads manifest, the UI badge) therefore cannot leak the
 * secret it just flagged.
 */

/**
 * High-confidence secret patterns. Each entry's `re` is matched against the
 * full text; a match contributes its `type` to the result. Patterns are
 * anchored on distinctive prefixes/structure to keep false positives low.
 * The generic assignment pattern is the only fuzzy one and requires both a
 * credential-ish key AND a long value to fire.
 * @type {Array<{ type: string, re: RegExp }>}
 */
const PATTERNS = [
  // AWS access key id (long-lived AKIA / temporary ASIA).
  { type: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  // PEM-encoded private key block (RSA/EC/OpenSSH/DSA/PGP or bare).
  { type: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  // Slack token (bot/user/app/refresh/legacy).
  { type: 'slack-token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}/ },
  // GitHub personal access tokens (classic ghp_ and fine-grained github_pat_).
  { type: 'github-token', re: /\b(?:ghp_[0-9A-Za-z]{36}\b|github_pat_[0-9A-Za-z_]{22,})/ },
  // Google API key.
  { type: 'google-api-key', re: /\bAIza[0-9A-Za-z\-_]{35}\b/ },
  // Generic `key = "long-value"` assignment. Requires a credential-ish key
  // and a 20+ char value so ordinary config (short ids, words) doesn't trip.
  {
    type: 'generic-secret',
    re: /(?:api[_-]?key|secret|token|password|passwd|access[_-]?key)["']?\s*[:=]\s*["']?[0-9A-Za-z\-_/+]{20,}/i
  }
];

/**
 * Scan a block of text for high-confidence secret patterns.
 *
 * Pure (no I/O, no logging — keeps it trivially unit-testable and safe to call
 * on untrusted upload content). Returns the matched pattern **types**, never
 * the secret values, so the result is safe to persist and render.
 *
 * @param {string} text - Text to scan (e.g. the decoded contents of a text upload)
 * @returns {{ flagged: boolean, types: string[] }} `types` is de-duplicated and
 *   sorted; `flagged` is `true` iff at least one pattern matched.
 */
function scanText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { flagged: false, types: [] };
  }

  const hits = new Set();
  for (const { type, re } of PATTERNS) {
    if (re.test(text)) {
      hits.add(type);
    }
  }

  const types = Array.from(hits).sort();
  return { flagged: types.length > 0, types };
}

/**
 * Heuristic: does this buffer look like scannable text? A NUL byte (or a high
 * density of non-text control bytes) marks it binary — PNG/PDF/zip content
 * trips this and is skipped. Cheap and conservative: false negatives (a binary
 * we skip) are acceptable for flag-only detection; false positives just waste
 * a regex pass. Shared by every caller that scans file bytes (uploads, the wrap's
 * secret check) so they agree on what "binary" means.
 * @param {Buffer} buffer
 * @returns {boolean} `false` for an empty buffer, which holds nothing to scan.
 */
function looksLikeText(buffer) {
  if (buffer.length === 0) return false;
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) return false; // NUL → definitely binary
    // Allow tab/LF/CR; count other C0 control bytes as binary signal.
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) suspicious++;
  }
  return suspicious / sample.length < 0.1;
}

/**
 * Largest file worth scanning, in bytes. Lives here beside `looksLikeText`
 * because both answer the same question — is this content worth a regex pass —
 * and every scanner (uploads, the wrap's secret check) must agree on it. Past
 * this size content is almost always generated or binary.
 */
const SCAN_SIZE_CAP = 1024 * 1024; // 1 MB

/**
 * Replace every high-confidence secret match in `text` with a marker naming
 * the pattern type — `[redacted:aws-access-key]` — so the surrounding text
 * stays readable and searchable while the value itself never travels (#3700:
 * the history index and its search results are built from this, never from
 * the raw text). Shares `PATTERNS` with {@link scanText}, so what is flagged
 * and what is redacted can never disagree. Pure, like `scanText`.
 *
 * The generic assignment pattern consumes its key as well as its value
 * (`password=…`), so the marker replaces both; keeping the key would say
 * which credential was there, which is more than a search result needs.
 *
 * @param {string} text - Text to redact
 * @returns {{ text: string, redacted: boolean, types: string[] }} `text` is
 *   the input with every match replaced; `types` is de-duplicated and sorted;
 *   `redacted` is `true` iff at least one replacement was made.
 */
function redactText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { text: typeof text === 'string' ? text : '', redacted: false, types: [] };
  }
  const hits = new Set();
  let out = text;
  for (const { type, re } of PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    const global = new RegExp(re.source, flags);
    if (!global.test(out)) continue;
    global.lastIndex = 0;
    hits.add(type);
    out = out.replace(global, `[redacted:${type}]`);
  }
  const types = Array.from(hits).sort();
  return { text: out, redacted: types.length > 0, types };
}

module.exports = { scanText, redactText, looksLikeText, SCAN_SIZE_CAP };
