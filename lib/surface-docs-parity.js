'use strict';

/**
 * Whether the documentation covers what the server answers (#4409): every
 * operation of the API belongs to one section of the API guide, every section
 * says what its operations are for, and nothing is listed that is gone.
 *
 * It compares the two as they are, never a diff. There is no wildcard and no
 * list of known gaps: an operation is in no family until somebody writes it
 * there, and what differs is a finding.
 *
 * What the server answers comes from two places. The route table is given as
 * it stands after the server module has loaded, so a route that is registered
 * by a loop counts like any other. What is answered before the table is asked
 * is read from the source: {@link directChecksIn} lists every condition on the
 * request's path in the server's own file, and every comparison with an `/api`
 * text anywhere. `docs/api-route-index.json` says of each what it does.
 *
 * Its limits: a path that is put together at run time, or compared under
 * another name outside the server's own file, is not seen. Whether the text of
 * a section is true is for its reviewer.
 *
 * What it cannot read is refused, not skipped.
 *
 * Pure: it reads no file. `test/release-docs-parity-routes.test.js` does that
 * for this repository.
 *
 * @module lib/surface-docs-parity
 */

const { DocParityError, tokenizeJs } = require('./v6/f2-code-doc-parity');
const { extractHeadings } = require('./product-manual');
const { UnreadableInput, blocksOf, sectionText } = require('./cli-docs-parity');

/** What a finding can be. */
const KINDS = Object.freeze({
  MISSING_OPERATION: 'missing-operation',
  STALE_OPERATION: 'stale-operation',
  REPEATED_OPERATION: 'repeated-operation',
  ANSWERED_TWICE: 'answered-twice',
  INTERNAL_IN_USE: 'internal-in-use',
  MISSING_DIRECT: 'missing-direct-check',
  STALE_DIRECT: 'stale-direct-check',
  WRONG_DIRECT: 'direct-check-without-its-operation',
  MISSING_SECTION: 'missing-section',
  SECTION_WITHOUT_FAMILY: 'section-without-family',
  INCOMPLETE_SECTION: 'incomplete-section',
  REPEATED_TEXT: 'repeated-text',
  LONG_SECTION: 'long-section',
  FOREIGN_PATH: 'foreign-path'
});

/**
 * The parts of a family's section, by what each begins with. The first says
 * what the operations are for and has no label.
 */
const PARTS = Object.freeze(['', '**Who uses it:**', '**How to use it:**', '**Paths:**']);

/** Fewer words than this say nothing about a family. */
const MIN_WORDS = 5;

/** A search returns about this much of a section, from its start; what is beyond it is not found by reading the result. */
const MAX_SECTION = 1000;

/** What a direct check can do with the request. */
const SERVES = Object.freeze(['operation', 'page', 'proxy', 'check']);

/**
 * One difference between the server and its documentation.
 * @typedef {object} Finding
 * @property {string} kind - One of {@link KINDS}.
 * @property {string} what
 */

/**
 * One place where code looks at the request's path itself.
 * @typedef {object} DirectCheck
 * @property {string} file
 * @property {string} block - The function it stands in.
 * @property {string} text - The condition, or the text it is compared with.
 */

/**
 * Whether a token is this punctuation.
 * @param {{type: string, value: string}|undefined} token
 * @param {string} value
 * @returns {boolean}
 */
function _is(token, value) {
  return Boolean(token) && token.type === 'punct' && token.value === value;
}

/**
 * Tokens as one text, which does not depend on spaces, line breaks or comments.
 * @param {Array<{type: string, value: string}>} tokens
 * @returns {string}
 */
function _render(tokens) {
  let text = '';
  let wasWord = false;
  for (const { type, value } of tokens) {
    const isWord = type === 'ident' || type === 'number';
    if (isWord && wasWord) text += ' ';
    if (type === 'string') text += `'${value}'`;
    else if (type === 'template') text += `\`${value}\``;
    else text += value;
    wasWord = isWord;
  }
  return text;
}

/**
 * Where the bracket that opens at `open` closes.
 * @param {Array<object>} tokens
 * @param {number} open
 * @returns {number}
 */
function _closing(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i].type !== 'punct') continue;
    if ('([{'.includes(tokens[i].value)) depth++;
    else if (')]}'.includes(tokens[i].value) && --depth === 0) return i;
  }
  return tokens.length;
}

/**
 * Whether a condition looks at the request's path.
 * @param {Array<object>} condition
 * @returns {boolean}
 */
function _looksAtPath(condition) {
  return condition.some(({ type, value }, i) => type === 'ident' && (value === 'pathname' || (value === 'url' && _is(condition[i - 1], '.'))));
}

/**
 * Whether the token at `i` is an `/api` text or pattern that something is
 * compared with, rather than one that is called or printed.
 * @param {Array<object>} tokens
 * @param {number} i
 * @returns {boolean}
 */
function _isComparedApiPath(tokens, i) {
  const { type, value } = tokens[i];
  const isText = (type === 'string' || type === 'template') && /^\/api(?:\/|$)/.test(value);
  const isPattern = type === 'regex' && /\\\/api\b/.test(value);
  if (!isText && !isPattern) return false;
  if (_is(tokens[i - 1], '=') && _is(tokens[i - 2], '=')) return true;
  if ((_is(tokens[i + 1], '=') || _is(tokens[i + 1], '!')) && _is(tokens[i + 2], '=')) return true;
  if (tokens[i - 1] && tokens[i - 1].type === 'ident' && tokens[i - 1].value === 'case') return true;
  if (isPattern && _is(tokens[i + 1], '.')) return true;
  const method = tokens[i - 2];
  return _is(tokens[i - 1], '(') && Boolean(method) && ['startsWith', 'endsWith', 'includes', 'indexOf', 'match', 'search'].includes(method.value);
}

/**
 * Every place where a source file looks at the request's path itself.
 * @param {string} source - JavaScript.
 * @param {string} file - Its name.
 * @param {boolean} isServer - Whether it is the server's own file, where any condition on the path counts.
 * @returns {DirectCheck[]} In the order of the file; two alike are two.
 * @throws {UnreadableInput} When the source cannot be read to its end.
 */
function directChecksIn(source, file, isServer) {
  let tokens;
  try {
    tokens = tokenizeJs(source.replace(/^#!.*/, ''), file);
  } catch (err) {
    if (!(err instanceof DocParityError)) throw err;
    throw new UnreadableInput(err.message);
  }
  const blocks = blocksOf(tokens);
  const checks = [];
  let covered = -1;
  tokens.forEach((token, i) => {
    const add = (text) => checks.push({ file, block: blocks[i] || '(outside a block)', text });
    if (isServer && token.type === 'ident' && token.value === 'if' && _is(tokens[i + 1], '(') && !_is(tokens[i - 1], '.')) {
      const end = _closing(tokens, i + 1);
      const condition = tokens.slice(i + 2, end);
      if (_looksAtPath(condition)) {
        add(_render(condition));
        covered = end;
      }
    } else if (i > covered && _isComparedApiPath(tokens, i)) {
      add(token.value);
    }
  });
  return checks;
}

/**
 * Whether a value is a text that is not empty.
 * @param {*} value
 * @returns {boolean}
 */
function _isText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Whether a value is an operation as the index writes it.
 * @param {*} value
 * @returns {boolean}
 */
function _isOperation(value) {
  return _isText(value) && /^(GET|POST|PUT|PATCH|DELETE) \/[^\s*]*$/.test(value);
}

/**
 * Refuse an index that does not have its shape.
 * @param {*} index
 * @returns {void}
 * @throws {UnreadableInput}
 */
function assertRouteIndex(index) {
  const need = (ok, why) => { if (!ok) throw new UnreadableInput(`the route index ${why}`); };
  need(index && index.schema === 'tc.api-route-index/v1', 'is not a tc.api-route-index/v1');
  need(index.guide && [index.guide.page, index.guide.file, index.guide.general].every(_isText), 'names no guide');
  need(Array.isArray(index.families) && index.families.length > 0, 'lists no family');
  for (const family of index.families) {
    need(family && _isText(family.anchor), 'has a family without a section');
    need(Array.isArray(family.members) && family.members.length > 0 && family.members.every(_isOperation), `has a family without exact operations: ${family.anchor}`);
  }
  need(Array.isArray(index.internal) && index.internal.every((e) => e && _isOperation(e.operation) && _isText(e.reason)), 'has an internal operation without a name or a reason');
  need(new Set(index.internal.map((e) => e.reason)).size === index.internal.length, 'gives two internal operations one reason');
  need(Array.isArray(index.direct), 'has no list of direct checks');
  for (const e of index.direct) {
    need(e && [e.file, e.block, e.text].every(_isText) && SERVES.includes(e.serves), 'has a direct check without a file, block, text or use');
    need(e.serves === 'operation' ? _isOperation(e.operation) : _isText(e.reason), `does not say what a direct check does: ${e.file} ${e.block}`);
  }
}

/**
 * Two lists compared entry by entry: what the first has and the second lacks.
 * Two entries alike need two on the other side.
 * @param {string[]} have
 * @param {string[]} others
 * @returns {string[]}
 */
function _without(have, others) {
  const left = new Map();
  for (const text of others) left.set(text, (left.get(text) || 0) + 1);
  return have.filter((text) => {
    const n = left.get(text) || 0;
    left.set(text, n - 1);
    return n <= 0;
  });
}

/**
 * The entries of a list that are there more than once, each once.
 * @param {string[]} list
 * @returns {string[]}
 */
function _repeated(list) {
  return [...new Set(list.filter((text, i) => list.indexOf(text) !== i))];
}

/**
 * Whether a program or a guide names an operation's path, up to its first
 * parameter.
 * @param {string} operation
 * @param {string} text
 * @returns {boolean}
 */
function _isNamedIn(operation, text) {
  const pattern = operation.split(' ')[1];
  const fixed = pattern.split(':')[0];
  if (fixed !== pattern) return text.includes(fixed);
  return new RegExp(`${fixed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`).test(text);
}

/**
 * Whether a condition names exactly one operation, and this one. One that names
 * two would leave the other undocumented without a word.
 * @param {string} text - As {@link directChecksIn} gives it.
 * @param {string} operation
 * @returns {boolean}
 */
function _namesOnly(text, operation) {
  const named = [...new Set([...text.matchAll(/'([A-Z]+|\/[^']*)'/g)].map((m) => m[1]))];
  return named.sort().join(' ') === operation.split(' ').sort().join(' ');
}

/**
 * The operations the server answers before its route table, one for each check
 * that is there. Two that answer the same operation give it twice.
 * @param {string[]} found - The names of the checks in the server.
 * @param {Array<{name: string, operation: string}>} answering - Those the index says answer an operation.
 * @returns {string[]}
 */
function _answeredDirectly(found, answering) {
  const left = [...answering];
  return found.flatMap((name) => {
    const at = left.findIndex((entry) => entry.name === name);
    return at < 0 ? [] : [left.splice(at, 1)[0].operation];
  });
}

/**
 * The operations on which the server and the index differ.
 * @param {Array<{method: string, pattern: string}>} registered
 * @param {DirectCheck[]} direct
 * @param {object} index
 * @param {Array<{file: string, text: string}>} clients
 * @returns {Finding[]}
 */
function _compareOperations(registered, direct, index, clients) {
  const findings = [];
  const add = (kind, list) => { for (const what of list) findings.push({ kind, what }); };
  const nameOf = (check) => `${check.file} ${check.block}: ${check.text}`;
  const found = direct.map(nameOf);
  add(KINDS.MISSING_DIRECT, _without(found, index.direct.map(nameOf)));
  add(KINDS.STALE_DIRECT, _without(index.direct.map(nameOf), found));

  const answering = index.direct.filter((e) => e.serves === 'operation');
  add(KINDS.WRONG_DIRECT, answering.filter(({ text, operation }) => !_namesOnly(text, operation)).map(nameOf));

  const table = registered.map(({ method, pattern }) => `${method} ${pattern}`);
  const answers = [...table, ..._answeredDirectly(found, answering.map((e) => ({ name: nameOf(e), operation: e.operation })))];
  add(KINDS.ANSWERED_TWICE, _repeated(answers));
  const answered = new Set(answers);
  const listed = [...index.families.flatMap((family) => family.members), ...index.internal.map((e) => e.operation)];
  add(KINDS.REPEATED_OPERATION, _repeated(listed));
  add(KINDS.MISSING_OPERATION, [...answered].filter((operation) => !listed.includes(operation)));
  add(KINDS.STALE_OPERATION, listed.filter((operation) => !answered.has(operation)));
  for (const { operation } of index.internal) {
    add(KINDS.INTERNAL_IN_USE, clients.filter(({ text }) => _isNamedIn(operation, text)).map(({ file }) => `${operation} in ${file}`));
  }
  return findings;
}

/**
 * The parts of a family's section.
 * @param {string} text - The section with its heading.
 * @returns {Array<string|null>} In the order of {@link PARTS}, each without its label. Null for one that is not there.
 */
function _partsOf(text) {
  const paragraphs = text.split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
  return PARTS.map((label) => {
    const own = paragraphs.find((line) => (label ? line.startsWith(label) : !PARTS.some((other) => other && line.startsWith(other))));
    return own === undefined ? null : own.slice(label.length).trim();
  });
}

/**
 * What is wrong with the text of the guide.
 * @param {string} guide - Markdown.
 * @param {object} index
 * @returns {Finding[]}
 */
function _compareGuide(guide, index) {
  const findings = [];
  const add = (kind, what) => findings.push({ kind, what });
  const written = extractHeadings(guide).filter((heading) => heading.level === 2).map((heading) => heading.anchor);
  const needed = [index.guide.general, ...index.families.map((family) => family.anchor)];
  for (const anchor of _repeated(needed)) add(KINDS.REPEATED_OPERATION, `#${anchor}`);
  for (const anchor of new Set(needed)) if (!written.includes(anchor)) add(KINDS.MISSING_SECTION, `#${anchor}`);
  for (const anchor of written) if (!needed.includes(anchor)) add(KINDS.SECTION_WITHOUT_FAMILY, `#${anchor}`);

  const seen = new Map();
  for (const { anchor, members } of index.families) {
    const text = sectionText(guide, anchor);
    if (text === null) continue;
    if (text.trim().length > MAX_SECTION) add(KINDS.LONG_SECTION, `#${anchor}: ${text.trim().length} characters`);
    const parts = _partsOf(text);
    parts.slice(0, 3).forEach((part, i) => {
      if (part === null || part.split(/\s+/).filter((word) => /\w/.test(word)).length < MIN_WORDS) {
        add(KINDS.INCOMPLETE_SECTION, `#${anchor}: ${PARTS[i] || 'what it is for'}`);
      } else if (seen.has(part)) {
        add(KINDS.REPEATED_TEXT, `#${anchor} and #${seen.get(part)}`);
      } else {
        seen.set(part, anchor);
      }
    });
    const own = new Set(members.map((operation) => operation.split(' ')[1]));
    const paths = [...(parts[3] || '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    if (paths.length === 0) add(KINDS.INCOMPLETE_SECTION, `#${anchor}: ${PARTS[3]}`);
    for (const path of paths) if (!own.has(path)) add(KINDS.FOREIGN_PATH, `#${anchor}: ${path}`);
  }
  return findings;
}

/**
 * Every difference between the operations of the server and their documentation.
 * @param {object} input
 * @param {Array<{method: string, pattern: string}>} input.registered - The route table of the loaded server.
 * @param {DirectCheck[]} input.direct - What {@link directChecksIn} finds in the server and its libraries.
 * @param {object} input.index - `docs/api-route-index.json`, parsed.
 * @param {string} input.guide - The API guide, markdown.
 * @param {Array<{file: string, text: string}>} input.clients - The programs that call the API and the guides, in which no internal operation may be named.
 * @returns {Finding[]} Each difference once, in a fixed order. Empty when they agree.
 * @throws {UnreadableInput}
 */
function checkRouteDocs({ registered, direct, index, guide, clients }) {
  assertRouteIndex(index);
  if (!Array.isArray(registered) || registered.length === 0) throw new UnreadableInput('the server has no route');
  if (!Array.isArray(clients) || clients.length === 0) throw new UnreadableInput('no program or guide was given');
  const findings = [..._compareOperations(registered, direct, index, clients), ..._compareGuide(guide, index)];
  const byText = new Map(findings.map((finding) => [`${finding.kind}: ${finding.what}`, finding]));
  return [...byText.keys()].sort().map((text) => byText.get(text));
}

module.exports = { checkRouteDocs, directChecksIn };
