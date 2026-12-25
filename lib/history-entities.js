'use strict';
/**
 * The names in a history query (#3700 Phase 2). `lib/history-search.js` reads
 * numbered records (`#4036`, `rule 12`); this finds names (`Ouzel`,
 * `lib/store.js`, `NotebookLM`), and says whether a query only looks one up.
 * Whether a name is recorded is that module's question: it takes the names
 * through the gate its numbered records pass.
 *
 * A plain lower-case word is never taken for a name, because an unknown one
 * may just be another wording.
 */

const historySearch = require('./history-search');

/**
 * Whether a word is written the way identifiers are: a path or file name, an
 * underscore, a capital inside it, or letters followed by a digit.
 * @param {string} word
 * @returns {boolean}
 */
function _isIdentifier(word) {
  return /\p{L}[./]\p{L}/u.test(word) || /\p{L}_|_\p{L}/u.test(word) || /\p{Ll}\p{Lu}/u.test(word) || /^\p{L}+-?\d/u.test(word);
}

/**
 * Read what a query names.
 * @param {string} query
 * @returns {{names: string[], lookupOnly: boolean}}
 *   `lookupOnly` when nothing but a name or numbered record (and asking words) is there
 */
function readQuery(query) {
  const names = [];
  // Quoted text is a name whatever its letters, unless it is the whole query.
  const rest = historySearch._stripEntities(query).replace(/`([^`]+)`|"([^"]+)"/g, (whole, tick, quote) => {
    if (whole === query.trim()) return ` ${tick || quote} `;
    names.push((tick || quote).trim());
    return ' ';
  });
  const words = rest.split(/\s+/).map((raw) => ({
    word: raw.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, ''), endsSentence: /[.?!:]$/.test(raw)
  })).filter((w) => w.word);
  const capital = (word) => /^\p{Lu}/u.test(word) && word.length > 1;
  // In a Title Case Query a capital says nothing.
  const titleCase = words.length >= 4 && words.filter((w) => capital(w.word)).length > words.length / 2;
  let sentenceStart = true;
  for (const { word, endsSentence } of words) {
    if (_isIdentifier(word) || (capital(word) && !sentenceStart && !titleCase && !historySearch._isAsking(word))) names.push(word);
    sentenceStart = endsSentence;
  }
  const unique = [...new Set(names.filter(Boolean))];
  const named = historySearch._mentionedEntities(query).length + unique.length > 0;
  return { names: unique, lookupOnly: named && historySearch._askedAbout(query, unique).length === 0 };
}

module.exports = { readQuery };
