'use strict';

/**
 * Parse a legal, single-physical-line YAML scalar (plain, single-quoted,
 * or double-quoted) out of `text` -- the raw characters immediately
 * following a `key:` marker on one source line, exactly as written,
 * including any leading whitespace and an optional trailing YAML
 * comment (#3593). Returns the scalar's real, decoded string value, or
 * `null` when `text` is not one of these three legal one-line forms --
 * callers must treat `null` as "could not determine," never guess, and
 * this function never reads a second line to try to resolve one.
 *
 * - Plain (unquoted): the literal text up to an optional trailing
 *   comment -- a `#` preceded by whitespace ends the scalar there; a
 *   `#` with no preceding whitespace is part of the scalar's own text.
 *   No escaping exists in this style at all.
 * - Single-quoted: YAML's only escape here is a DOUBLED apostrophe
 *   (`''`), decoding to one literal apostrophe -- there is no backslash
 *   escaping whatsoever in single-quoted YAML.
 * - Double-quoted: only `\"` (-> `"`) and `\\` (-> `\`) are decoded.
 *   Every other backslash escape -- including ones YAML itself defines
 *   (`\n`, `\t`, a `\xHH` hex escape, a `\uHHHH` unicode escape) and any
 *   that are not legal YAML at all -- returns `null` immediately,
 *   deliberately bounded: decoding them correctly needs more than this
 *   parser does, and guessing (or silently dropping the backslash)
 *   would alter the value's real meaning rather than refuse it.
 *
 * Either quoted style requires its own closing quote, found on this
 * same line, followed only by optional whitespace and an optional
 * trailing comment through end of line -- an unterminated quote, or
 * anything else after the closing quote, returns `null`. A `#` INSIDE
 * either quoted style is always literal data, never a comment,
 * regardless of what precedes it.
 * @param {string} text
 * @returns {string|null}
 */
function parseYamlScalar(text) {
  const trimmed = text.replace(/^\s+/, '');
  if (trimmed === '') return null;

  if (trimmed[0] === '"') {
    let i = 1;
    let out = '';
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === '\\') {
        const next = trimmed[i + 1];
        if (next === '"' || next === '\\') {
          out += next;
          i += 2;
          continue;
        }
        return null; // unsupported or illegal escape -- refuse, never guess
      }
      if (ch === '"') {
        const rest = trimmed.slice(i + 1);
        return /^\s*(?:#.*)?$/.test(rest) ? out : null;
      }
      out += ch;
      i += 1;
    }
    return null; // unterminated
  }

  if (trimmed[0] === "'") {
    let i = 1;
    let out = '';
    while (i < trimmed.length) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        const rest = trimmed.slice(i + 1);
        return /^\s*(?:#.*)?$/.test(rest) ? out : null;
      }
      out += trimmed[i];
      i += 1;
    }
    return null; // unterminated
  }

  const commentStart = trimmed.search(/\s#/);
  const valuePart = commentStart === -1 ? trimmed : trimmed.slice(0, commentStart);
  const value = valuePart.replace(/\s+$/, '');
  return value === '' ? null : value;
}

module.exports = { parseYamlScalar };
