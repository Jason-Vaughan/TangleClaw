'use strict';

/**
 * Whether the documentation covers what the server answers and what the
 * dashboard shows (#4409): every operation of the API belongs to one section of
 * the API guide, every control to one screen with a section in the manual,
 * every section says what they are for, and nothing is listed that is gone.
 *
 * It compares the two as they are, never a diff. There is no wildcard and no
 * list of known gaps: an operation is in no family, and a control on no screen,
 * until somebody writes it there, and what differs is a finding.
 *
 * What the server answers comes from two places. The route table is given as
 * it stands after the server module has loaded, so a route that is registered
 * by a loop counts like any other. What is answered before the table is asked
 * is read from the source: {@link directChecksIn} lists every condition on the
 * request's path in the server's own file, and every comparison with an `/api`
 * text anywhere. `docs/api-route-index.json` says of each what it does.
 *
 * What the dashboard shows is read from its pages and scripts: {@link controlsIn}
 * lists what a person can open, press, fill in or choose, with the fixed words
 * on it, also those a function, a table or a list hands to it.
 * `docs/ui-surfaces.json` says which screen it is on. With each screen stands a
 * digest of its controls and what was checked in its help, so that a changed
 * control brings its author back to the help.
 *
 * Its limits: a path that is put together at run time, or compared under
 * another name outside the server's own file, is not seen. Nor is a control
 * that does something else behind the same words, or a word that is put together
 * or fetched at run time. The options of a selection are not listed one by one.
 * Whether the text of a section or a reason is true is for its reviewer.
 *
 * What it cannot read is refused, not skipped.
 *
 * Pure: it reads no file. `test/release-docs-parity.test.js` and
 * `test/release-docs-parity-routes.test.js` do that for this repository.
 *
 * @module lib/surface-docs-parity
 */

const crypto = require('node:crypto');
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
  FOREIGN_PATH: 'foreign-path',
  MISSING_CONTROL: 'missing-control',
  STALE_CONTROL: 'stale-control',
  REPEATED_SCREEN: 'repeated-screen',
  OUTDATED_CHECK: 'outdated-check',
  GENERAL_REASON: 'general-reason',
  UNNAMED_SCREEN: 'screen-not-named-in-help'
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
 * Findings in a fixed order, each once.
 * @param {Finding[]} findings
 * @returns {Finding[]}
 */
function _inOrder(findings) {
  const byText = new Map(findings.map((finding) => [`${finding.kind}: ${finding.what}`, finding]));
  return [...byText.keys()].sort().map((text) => byText.get(text));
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
  return _inOrder(findings);
}

/** What stands in a scanned text where the page puts in a value at run time. */
const GAP = '…';

/** The elements a person uses, by their tag. */
const FIELDS = Object.freeze(['input', 'select', 'textarea']);
const CONTROLS = Object.freeze(['button', ...FIELDS]);

/** The roles that make an element a screen, and the ends of an id that do. */
const SCREEN_ROLES = Object.freeze(['dialog', 'alertdialog', 'tab', 'tabpanel']);
const SCREEN_ID = /^[A-Za-z…][\w…-]*(?:Panel|Drawer|Popover|Modal)$/;

/** Calls that look for an element or an event instead of making one. */
const LOOKUPS = Object.freeze(['closest', 'matches', 'querySelector', 'querySelectorAll', 'getElementsByTagName', 'find',
  'addEventListener', 'removeEventListener', 'includes', 'indexOf', 'Event', 'setAttribute', 'setAttr', 'clickHitsSelector']);

/** The properties of an element that say what a person reads on it, by the name used here. */
const PROPERTIES = Object.freeze({
  textContent: 'text', innerText: 'text', innerHTML: 'text', text: 'text', className: 'class', class: 'class', ariaLabel: 'aria-label',
  'aria-label': 'aria-label', id: 'id', type: 'type', title: 'title', placeholder: 'placeholder', name: 'name'
});

/** What an object calls the thing that its `label` names. */
const NAMES = Object.freeze(['key', 'id', 'value', 'v', 'suffix', 'inputId', 'optionsKey']);

/** The attributes a person reads. */
const READ = Object.freeze(['text', 'aria-label', 'placeholder', 'title']);

/** Methods that put an element or a text inside another element. */
const APPENDING = Object.freeze(['append', 'appendChild', 'prepend', 'replaceChildren']);

/** Functions that are asked for something by its name, beside the {@link LOOKUPS}. */
const ASKING = Object.freeze([...LOOKUPS, 'getAttribute', 'hasAttribute', 'getElementById']);

/** How deep the words on a control may stand in the elements inside it. */
const MAX_DEPTH = 3;

/** Constants that put no words on a control. */
const WORDLESS = Object.freeze(['null', 'undefined', 'true', 'false']);

/** Words after which a slash begins a pattern and does not divide. */
const BEFORE_PATTERN = Object.freeze(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/** How each kind of token of a page's script begins and ends. A template is read part by part. */
const PAGE_TOKENS = Object.freeze({
  skip: /(?:[\s\ufeff]|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/y,
  text: /'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"/y,
  template: /(?:\\[\s\S]|\$(?!\{)|[^`\\$])*(?:`|\$\{)/y,
  pattern: /\/(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/iy,
  ident: /[A-Za-z_$][\w$]*/y,
  number: /\d[\w.]*/y
});

/**
 * The tokens of a page's script. Every fixed text is one, also each part of a
 * template between its values: `tokenizeJs` keeps only the first part, and most
 * of a page's markup stands in the others. The brackets of a value in a
 * template are round ones here.
 * @param {string} source - JavaScript.
 * @param {string} file - Its name.
 * @returns {Array<{type: 'text'|'pattern'|'ident'|'number'|'punct', value: string}>} A text without its quotes, as it is written.
 * @throws {UnreadableInput} When a text, a template or a pattern is not closed.
 */
function _pageTokens(source, file) {
  const tokens = [];
  const values = []; // the depth of the braces at which each value in a template began
  let depth = 0;
  let at = 0;
  const take = (kind) => {
    const pattern = PAGE_TOKENS[kind];
    pattern.lastIndex = at;
    const found = pattern.exec(source);
    if (found) at += found[0].length;
    return found && found[0];
  };
  const need = (kind) => {
    const from = at;
    const found = take(kind);
    if (!found) throw new UnreadableInput(`${file}: a ${kind} is not closed: ${source.slice(from, from + 40)}`);
    return found;
  };
  const template = () => {
    const part = need('template');
    const goesOn = part.endsWith('${');
    tokens.push({ type: 'text', value: part.slice(0, goesOn ? -2 : -1) });
    if (!goesOn) return;
    tokens.push({ type: 'punct', value: '(' });
    values.push(depth);
  };
  for (take('skip'); at < source.length; take('skip')) {
    const c = source[at];
    const last = tokens[tokens.length - 1];
    if (c === '\'' || c === '"') {
      tokens.push({ type: 'text', value: need('text').slice(1, -1) });
    } else if (c === '`') {
      at++;
      template();
    } else if (c === '}' && values.length > 0 && values[values.length - 1] === depth) {
      at++;
      values.pop();
      tokens.push({ type: 'punct', value: ')' });
      template();
    } else if (c === '/' && (!last || (last.type === 'ident' ? BEFORE_PATTERN.includes(last.value) : last.type === 'punct' && !')]'.includes(last.value)))) {
      tokens.push({ type: 'pattern', value: need('pattern') });
    } else {
      const ident = take('ident');
      const value = ident || take('number') || source[at++];
      if (value === '{') depth++;
      else if (value === '}') depth--;
      tokens.push({ type: ident ? 'ident' : /^\d/.test(value) ? 'number' : 'punct', value });
    }
  }
  if (values.length > 0) throw new UnreadableInput(`${file}: a template is not closed`);
  return tokens;
}

/**
 * A text as the page shows it, without the signs JavaScript needs to write it.
 * @param {string} written
 * @returns {string}
 */
function _shown(written) {
  return written.replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([\s\S]))/g, (_all, long, short, byte, sign) => {
    const code = long || short || byte;
    if (code) return String.fromCodePoint(parseInt(code, 16));
    return { n: '\n', t: '\t', '\n': '' }[sign] ?? sign;
  });
}

/**
 * The fixed texts of some tokens in their order, with a gap for the code
 * between two of them. Markup that is put together from pieces reads as one.
 * @param {Array<{type: string, value: string}>} tokens
 * @returns {string}
 */
function _fixedText(tokens) {
  let text = '';
  for (const token of tokens) {
    if (token.type === 'text') text += _shown(token.value);
    else if (!_is(token, '+') && !text.endsWith(GAP)) text += GAP;
  }
  return text;
}

/**
 * What a person reads of some markup, on one line.
 * @param {string} markup
 * @returns {string}
 */
function _readable(markup) {
  return markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').replace(/(?:… ?)+/g, '… ').trim();
}

/**
 * Whether a text has a word in it, not only a sign or a value.
 * @param {string} text
 * @returns {boolean}
 */
function _hasWord(text) {
  return /[A-Za-z]{2}/.test(text.replace(/&#?\w+;/g, ''));
}

/**
 * The attributes of a tag. Of two with one name the first counts, as in a browser.
 * @param {string} inside - What stands in the tag after its name.
 * @returns {Map<string, string>}
 */
function _attributes(inside) {
  const found = new Map();
  for (const [, name, double, single, bare] of inside.matchAll(/([A-Za-z_:][\w:.-]*…?)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    if (!found.has(name.toLowerCase())) found.set(name.toLowerCase(), double ?? single ?? bare ?? '');
  }
  return found;
}

/**
 * One control as the index writes it: its tag, its id or else what it is for in
 * the code, and the fixed texts a person reads. Without an id, a purpose and a
 * word, its classes or the variable that holds it have to do.
 * @param {string} tag
 * @param {Map<string, string>} attributes
 * @param {string} text - What stands in it or beside it.
 * @param {string} [variable]
 * @returns {string}
 */
function _describe(tag, attributes, text, variable) {
  const get = (name) => attributes.get(name) || '';
  const read = [['', text], ['aria-label: ', _readable(get('aria-label'))], ['labelled by: ', _readable(get('aria-labelledby'))], ['placeholder: ', _readable(get('placeholder'))]]
    .filter(([, value]) => value);
  if (_hasWord(get('title')) && !read.some(([, value]) => _hasWord(value))) read.push(['title: ', _readable(get('title'))]);
  let name = /\w/.test(get('id')) ? `#${get('id')}` : '';
  if (!name) {
    const purpose = [];
    if (get('onclick')) purpose.push(`onclick=${get('onclick').replace(/^event\.stopPropagation\(\); */, '').split('(')[0]}`);
    for (const key of [...attributes.keys()].filter((k) => k.startsWith('data-')).sort()) purpose.push(get(key) && get(key) !== GAP ? `${key}=${get(key)}` : key);
    if (get('name')) purpose.push(`name=${get('name')}`);
    if (get('type') === 'submit') purpose.push('submit');
    if (purpose.length === 0 && !read.some(([, value]) => _hasWord(value))) {
      purpose.push(...(variable ? [variable] : get('class').split(/\s+/).filter((c) => c && c !== GAP).map((c) => `.${c}`)));
    }
    if (purpose.length > 0) name = `[${purpose.join(' ')}]`;
  }
  const kind = tag === 'input' && get('type') ? `input:${get('type')}` : tag;
  return [kind, name, read.map(([label, value]) => label + value).join(' | ')].filter(Boolean).join(' ');
}

/**
 * One screen as the index writes it.
 * @param {string} role - Empty when only its id says that it is one.
 * @param {string} id
 * @param {string} name
 * @returns {string}
 */
function _describeScreen(role, id, name) {
  return [`screen${role && `:${role}`}`, id && `#${id}`, name || (id ? '' : '(made in code)')].filter(Boolean).join(' ');
}

/**
 * Where the element that begins before `from` ends.
 * @param {string} markup
 * @param {string} tag
 * @param {number} from
 * @returns {number} `from` itself when it does not end.
 */
function _elementEnd(markup, tag, from) {
  const tags = new RegExp(`<(/?)${tag}\\b`, 'g');
  tags.lastIndex = from;
  let depth = 1;
  for (let found = tags.exec(markup); found; found = tags.exec(markup)) {
    depth += found[1] ? -1 : 1;
    if (depth === 0) return found.index;
  }
  return from;
}

/**
 * A function that finds the label of a field: the one that names its id, the
 * one it stands in, or the one right before it that names no field.
 * @param {string} markup
 * @returns {function(string, number): string} Takes the field's id and where it stands.
 */
function _labelsOf(markup) {
  const labels = [...markup.matchAll(/<label\b((?:"[^"]*"|'[^']*'|[^"'>])*)>([\s\S]*?)(?=<\/label>|<label\b|$)/g)].map((m) => ({
    from: m.index, to: m.index + m[0].length, names: _attributes(m[1]).get('for') || '', text: _readable(m[2].replace(/<(select|textarea)\b[\s\S]*?<\/\1>/g, ' '))
  }));
  return (id, at) => {
    const own = labels.filter((label) => id && id !== GAP && label.names === id).pop();
    if (own && own.text) return own.text;
    const around = labels.find((label) => label.from < at && at < label.to);
    if (around && around.text) return around.text;
    const before = labels.filter((label) => label.to <= at).pop();
    return before && !before.names && !markup.slice(before.to, at).replace('</label>', '').includes('<') ? before.text : '';
  };
}

/**
 * The elements of some markup, without what nobody sees.
 * @param {string} source - HTML, or the fixed texts of a script.
 * @returns {{markup: string, elements: Array<{tag: string, attributes: Map<string, string>, at: number, inside: number}>}} `at` is
 *   where the element begins in `markup`, `inside` where its tag ends.
 */
function _elementsOf(source) {
  const markup = source.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(svg|style|script)\b[\s\S]*?<\/\1>/g, ' ');
  const elements = [...markup.matchAll(/<([a-z][a-z0-9]*)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>/g)]
    .map((m) => ({ tag: m[1], attributes: _attributes(m[2]), at: m.index, inside: m.index + m[0].length }));
  return { markup, elements };
}

/**
 * The words that an `aria-labelledby` leads to. An id whose element has no fixed
 * words stays as it is.
 * @param {string} ids
 * @param {Map<string, string>} labels - The words of an element by its id.
 * @returns {string}
 */
function _labelledBy(ids, labels) {
  return ids.split(/\s+/).map((id) => labels.get(id) || id).join(' ').trim();
}

/**
 * The fixed words that name a screen: those of the element it refers to, its own
 * label, and the words on a tab. The words on a tab that is a button stand in the entry
 * of the button. A dialog that says none of these goes by its first heading.
 * @param {string} role
 * @param {{tag: string, attributes: Map<string, string>}} element
 * @param {string} text - The markup inside it.
 * @returns {string}
 */
function _screenName(role, { tag, attributes }, text) {
  const names = ['aria-labelledby', 'aria-label'].map((name) => _readable(attributes.get(name) || ''));
  if (role === 'tab' && tag !== 'button') names.push(_readable(text));
  if (!names.some(Boolean) && ['dialog', 'alertdialog'].includes(role)) {
    const [, , heading] = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/.exec(text) || [];
    names.push(_readable(heading || ''));
  }
  return names.filter(Boolean).join(' | ');
}

/**
 * The screens and controls that markup holds.
 * @param {string} source - HTML, or the fixed texts of a script.
 * @param {Map<string, string>} [labels] - The words of an element by its id, for what refers to one.
 * @returns {string[]}
 */
function _inMarkup(source, labels = new Map()) {
  const { markup, elements } = _elementsOf(source);
  const labelOf = _labelsOf(markup);
  const found = [];
  for (const { tag, attributes, at, inside } of elements) {
    const get = (name) => attributes.get(name) || '';
    if (get('aria-labelledby')) attributes.set('aria-labelledby', _labelledBy(get('aria-labelledby'), labels));
    const text = () => markup.slice(inside, _elementEnd(markup, tag, inside));
    const role = get('role') || (tag === 'dialog' ? tag : '');
    if (SCREEN_ROLES.includes(role)) found.push(_describeScreen(role, get('id'), _screenName(role, { tag, attributes }, text())));
    else if (SCREEN_ID.test(get('id'))) found.push(_describeScreen('', get('id'), _screenName('', { tag, attributes }, '')));
    if (FIELDS.includes(tag)) {
      if (get('type') !== 'hidden') found.push(_describe(tag, attributes, labelOf(get('id'), at)));
    } else if (tag === 'button' || get('role') === 'button' || get('role') === 'switch') {
      found.push(_describe(tag, attributes, _readable(text())));
    }
  }
  return found;
}

/**
 * Where a value ends that begins at `from`: at one of the given signs, or at
 * the bracket that closes around it.
 * @param {Array<object>} tokens
 * @param {number} from
 * @param {string} signs
 * @returns {number}
 */
function _valueEnd(tokens, from, signs) {
  let depth = 0;
  for (let i = from; i < tokens.length; i++) {
    if (tokens[i].type !== 'punct') continue;
    const { value } = tokens[i];
    if ('([{'.includes(value)) depth++;
    else if (')]}'.includes(value) && --depth < 0) return i;
    else if (depth === 0 && signs.includes(value)) return i;
  }
  return tokens.length;
}

/**
 * Whether tokens hold an object, a block or an arrow function.
 * @param {Array<object>} tokens
 * @returns {boolean}
 */
function _holdsCode(tokens) {
  return tokens.some((token, i) => _is(token, '{') || (_is(token, '=') && _is(tokens[i + 1], '>')));
}

/**
 * The fixed texts of a value, for an attribute that code sets. Where a person
 * reads the attribute, a value without fixed texts is a gap, unless it is a
 * constant or code.
 * @param {Array<object>} tokens
 * @param {number} from
 * @param {number} to
 * @param {string} [name] - The attribute.
 * @returns {string}
 */
function _valueText(tokens, from, to, name = 'text') {
  const value = tokens.slice(from, to);
  const texts = value.filter((token) => token.type === 'text').map((token) => _shown(token.value));
  const text = texts.join(GAP).trim();
  if (text || !READ.includes(name) || value.length === 0 || _holdsCode(value)) return text;
  const [only] = value;
  const says = value.length > 1 || (only.type !== 'text' && only.type !== 'number' && !WORDLESS.includes(only.value));
  return says ? GAP : '';
}

/**
 * Add what code sets on an element. Of its texts each counts, of the rest the first.
 * @param {Map<string, string>} attributes
 * @param {string} name
 * @param {string} value
 * @returns {void}
 */
function _setAttribute(attributes, name, value) {
  const present = attributes.get(name);
  if (!present) attributes.set(name, value);
  else if (name === 'text' && value && !present.split(' / ').includes(value)) attributes.set(name, `${present} / ${value}`);
}

/**
 * What the call that makes an element says of it beside its tag.
 * @param {Array<object>} tokens
 * @param {number} from - The comma or bracket after the tag.
 * @param {number} end - Where the call closes.
 * @returns {Map<string, string>}
 */
function _givenInCall(tokens, from, end) {
  const attributes = new Map();
  for (let comma = from; comma < end;) {
    const next = _valueEnd(tokens, comma + 1, ',');
    if (_is(tokens[comma + 1], '{')) {
      for (let at = comma + 2; at < next - 1;) {
        const stop = _valueEnd(tokens, at, ',');
        const { type, value } = tokens[at];
        const name = Object.hasOwn(PROPERTIES, value) ? PROPERTIES[value] : value;
        if (['ident', 'text'].includes(type) && _is(tokens[at + 1], ':')) _setAttribute(attributes, name, _valueText(tokens, at + 2, stop, name));
        at = stop + 1;
      }
    } else {
      _setAttribute(attributes, 'text', _valueText(tokens, comma + 1, next));
    }
    comma = next;
  }
  return attributes;
}

/**
 * The variable that the call at `call` gives its element to.
 * @param {Array<object>} tokens
 * @param {number} call - The name of the function that is called.
 * @returns {string[]} Its parts, such as `ui`, `.`, `save`. Empty without one.
 */
function _variableOf(tokens, call) {
  const back = (from, stops) => {
    let i = from;
    while (i >= 0 && (tokens[i].type === 'ident' || _is(tokens[i], '.')) && !stops.includes(tokens[i].value)) i--;
    return i;
  };
  const equals = back(call, ['return']);
  if (!_is(tokens[equals], '=')) return [];
  return tokens.slice(back(equals - 1, ['const', 'let', 'var', 'else']) + 1, equals).map((token) => token.value);
}

/**
 * The words on the element that a variable holds at `at`, when the script makes
 * it there and it is no control of its own.
 * @param {Array<object>} tokens
 * @param {string} variable
 * @param {number} at
 * @param {number} depth
 * @returns {string}
 */
function _wordsInside(tokens, variable, at, depth) {
  let made = at - 1;
  while (made > 0 && !(tokens[made].type === 'ident' && tokens[made].value === variable && _is(tokens[made + 1], '=') && !_is(tokens[made + 2], '=') && !_is(tokens[made - 1], '.'))) made--;
  if (made <= 0) return '';
  const stop = Math.min(_valueEnd(tokens, made + 2, ';'), tokens.length);
  const tag = tokens.findIndex((token, i) => i >= made + 2 && i < stop && token.type === 'text');
  if (tag < 0 || !/^[a-z][a-z0-9]*$/.test(tokens[tag].value) || [...CONTROLS, 'label', 'option'].includes(tokens[tag].value)) return '';
  const call = _callAround(tokens, tag) - 1;
  if (call < 0 || tokens[call].type !== 'ident' || LOOKUPS.includes(tokens[call].value)) return '';
  const end = _valueEnd(tokens, tag, '');
  const attributes = _givenInCall(tokens, _valueEnd(tokens, tag, ','), end);
  _addSetLater(attributes, tokens, end + 1, [variable], depth + 1);
  return attributes.get('text') || '';
}

/**
 * Add the words that a call such as `appendChild` puts inside an element.
 * @param {Map<string, string>} attributes
 * @param {Array<object>} tokens
 * @param {number} from - After the opening bracket of the call.
 * @param {number} depth
 */
function _addInside(attributes, tokens, from, depth) {
  const end = _valueEnd(tokens, from, '');
  for (let at = from; at < end;) {
    const next = _valueEnd(tokens, at, ',');
    const node = tokens.findIndex((token, i) => i >= at && i < next && token.type === 'ident' && token.value === 'createTextNode' && _is(tokens[i + 1], '('));
    let words = '';
    if (node >= 0) words = _valueText(tokens, node + 2, _valueEnd(tokens, node + 2, ''));
    else if (next - at === 1 && tokens[at].type === 'text') words = _valueText(tokens, at, next);
    else if (next - at === 1 && tokens[at].type === 'ident') words = _wordsInside(tokens, tokens[at].value, from, depth);
    _setAttribute(attributes, 'text', words);
    at = next + 1;
  }
}

/**
 * Add what code sets on the element in a variable, until the variable gets another one.
 * @param {Map<string, string>} attributes
 * @param {Array<object>} tokens
 * @param {number} from
 * @param {string[]} variable
 * @returns {void}
 * @param {number} [depth] - How many elements it stands in, seen from the control.
 */
function _addSetLater(attributes, tokens, from, variable, depth = 0) {
  for (let i = from; i < tokens.length - variable.length; i++) {
    if (tokens[i].type !== 'ident' || _is(tokens[i - 1], '.') || !variable.every((part, k) => tokens[i + k].value === part)) continue;
    const at = i + variable.length;
    if (_is(tokens[at], '=') && !_is(tokens[at + 1], '=')) return;
    if (!_is(tokens[at], '.') || at + 5 >= tokens.length) continue;
    const { value } = tokens[at + 1];
    if (value === 'dataset' && _is(tokens[at + 2], '.') && _is(tokens[at + 4], '=')) {
      _setAttribute(attributes, `data-${tokens[at + 3].value}`, _valueText(tokens, at + 5, _valueEnd(tokens, at + 5, ';'), 'data'));
    } else if (value === 'setAttribute' && _is(tokens[at + 2], '(') && tokens[at + 3].type === 'text' && tokens[at + 3].value === 'aria-labelledby'
      && tokens[at + 5].type === 'ident' && _is(tokens[at + 6], '.') && tokens[at + 7] && tokens[at + 7].value === 'id') {
      _setAttribute(attributes, 'aria-labelledby', _wordsInside(tokens, tokens[at + 5].value, i, depth));
    } else if (value === 'setAttribute' && _is(tokens[at + 2], '(') && tokens[at + 3].type === 'text') {
      _setAttribute(attributes, tokens[at + 3].value, _valueText(tokens, at + 5, _valueEnd(tokens, at + 4, ''), tokens[at + 3].value));
    } else if (APPENDING.includes(value) && _is(tokens[at + 2], '(') && depth < MAX_DEPTH) {
      _addInside(attributes, tokens, at + 3, depth);
    } else if (Object.hasOwn(PROPERTIES, value) && _is(tokens[at + 2], '=') && !_is(tokens[at + 3], '=')) {
      _setAttribute(attributes, PROPERTIES[value], _valueText(tokens, at + 3, _valueEnd(tokens, at + 3, ';'), PROPERTIES[value]));
    }
  }
}

/**
 * Where the call opens that takes the text at `at` as its first argument, or as
 * its second after a plain name, also as one of two values to choose from.
 * @param {Array<object>} tokens
 * @param {number} at
 * @returns {number} -1 when the text is something else.
 */
function _callAround(tokens, at) {
  if (![',', ')', ':'].some((sign) => _is(tokens[at + 1], sign))) return -1;
  let i = at - 1;
  if (_is(tokens[i], '?') || _is(tokens[i], ':')) {
    let depth = 0;
    for (; i >= 0; i--) {
      if (tokens[i].type !== 'punct') continue;
      const { value } = tokens[i];
      if (')]}'.includes(value)) depth++;
      else if ('([{'.includes(value) && depth > 0) depth--;
      else if (depth === 0 && '([,'.includes(value)) break;
      else if (depth === 0 && '{;'.includes(value)) return -1;
    }
  }
  if (_is(tokens[i], '(')) return i;
  return _is(tokens[i], ',') && tokens[i - 1].type === 'ident' && _is(tokens[i - 2], '(') ? i - 2 : -1;
}

/**
 * The fixed words that name a screen which code makes: the label it sets on the
 * element, or the words of the element that it names as the label.
 * @param {Array<object>} tokens
 * @param {string[]} variable - What holds the element.
 * @param {number} from - Where to look from.
 * @returns {string}
 */
function _nameSetOn(tokens, variable, from) {
  if (variable.length === 0) return '';
  const attributes = new Map();
  _addSetLater(attributes, tokens, from, variable);
  return ['aria-labelledby', 'aria-label'].map((name) => _readable(attributes.get(name) || '')).filter(Boolean).join(' | ');
}

/**
 * Where a variable gets the value that it has at `at`.
 * @param {Array<object>} tokens
 * @param {string} variable
 * @param {number} at
 * @returns {number} `at` itself when that is not in the script.
 */
function _givenBefore(tokens, variable, at) {
  for (let i = at; i > 0; i--) {
    if (tokens[i].type === 'ident' && tokens[i].value === variable && _is(tokens[i + 1], '=') && !_is(tokens[i + 2], '=') && !_is(tokens[i - 1], '.')) return i;
  }
  return at;
}

/**
 * The screens and controls that code makes element by element, with the labels
 * it makes for them.
 * @param {Array<object>} tokens
 * @returns {string[]}
 */
function _madeInCode(tokens) {
  const found = [];
  tokens.forEach((token, i) => {
    if (token.type !== 'text') return;
    if (SCREEN_ROLES.includes(token.value) && _is(tokens[i - 1], ',') && tokens[i - 2].type === 'text' && tokens[i - 2].value === 'role' && _is(tokens[i - 3], '(')) {
      const holder = _is(tokens[i - 5], '.') && tokens[i - 6].type === 'ident' && !_is(tokens[i - 7], '.') ? [tokens[i - 6].value] : [];
      found.push(_describeScreen(token.value, '', _nameSetOn(tokens, holder, _givenBefore(tokens, holder[0], i) + 1)));
    } else if (token.value === 'dialog' && _is(tokens[i - 1], '(') && tokens[i - 2].type === 'ident' && tokens[i - 2].value === 'createElement') {
      found.push(_describeScreen(token.value, '', _nameSetOn(tokens, _variableOf(tokens, i - 2), i + 1)));
    } else if (SCREEN_ID.test(token.value) && _is(tokens[i - 1], '=') && tokens[i - 2].type === 'ident') {
      found.push(_describeScreen('', token.value, ''));
    } else if (CONTROLS.includes(token.value) || token.value === 'label') {
      const call = _callAround(tokens, i) - 1;
      if (call < 0 || tokens[call].type !== 'ident' || LOOKUPS.includes(tokens[call].value)) return;
      const end = _valueEnd(tokens, i, '');
      const attributes = _givenInCall(tokens, _valueEnd(tokens, i, ','), end);
      const variable = _variableOf(tokens, call);
      if (variable.length > 0) _addSetLater(attributes, tokens, end + 1, variable);
      found.push(_describe(token.value, attributes, _readable(attributes.get('text') || ''), variable.join('')));
    }
  });
  return found;
}

/**
 * The choices of a script: objects with a fixed label that also have a fixed
 * name, or say whether a control can be used or what it runs.
 * @param {Array<object>} tokens
 * @returns {string[]}
 */
function _choicesIn(tokens) {
  const found = [];
  const objects = [];
  tokens.forEach((token, i) => {
    if (_is(token, '{')) {
      objects.push(new Map());
    } else if (_is(token, '}') && objects.length > 0) {
      const object = objects.pop();
      const label = object.get('label');
      const name = NAMES.map((key) => object.get(key)).find(Boolean);
      if (label && (name || (_hasWord(label) && (object.has('disabled') || object.has('run'))))) {
        found.push(['choice', name && `[${name}]`, _readable(label)].filter(Boolean).join(' '));
      }
    } else if (['ident', 'text'].includes(token.type) && objects.length > 0 && _is(tokens[i + 1], ':') && (_is(tokens[i - 1], '{') || _is(tokens[i - 1], ','))) {
      const value = tokens[i + 2];
      objects[objects.length - 1].set(token.value, value && value.type === 'text' ? _shown(value.value) : '');
    }
  });
  return found;
}

/**
 * Where a constant's value begins, past `Object.freeze(`.
 * @param {Array<object>} tokens
 * @param {number} at
 * @returns {number}
 */
function _pastFreeze(tokens, at) {
  return tokens.slice(at, at + 4).map((token) => token.value).join('') === 'Object.freeze(' ? at + 4 : at;
}

/**
 * The words of a table whose values are all fixed texts.
 * @param {Array<object>} tokens
 * @param {number} from - After its opening bracket.
 * @returns {Array<object>|null}
 */
function _tableWords(tokens, from) {
  const end = _valueEnd(tokens, from, '');
  const words = [];
  for (let at = from; at < end;) {
    const next = _valueEnd(tokens, at, ',');
    if (next - at !== 3 || !_is(tokens[at + 1], ':') || tokens[at + 2].type !== 'text') return null;
    words.push(tokens[at + 2]);
    at = next + 1;
  }
  return words.length > 0 ? words : null;
}

/**
 * The tokens of a script with the text of a named constant, and the words of a
 * table of words, put where the script uses them.
 * @param {Array<object>} tokens
 * @returns {Array<object>}
 */
function _resolved(tokens) {
  const given = new Map(); // how often each name gets a value
  const texts = new Map();
  const tables = new Map();
  tokens.forEach((token, i) => {
    if (token.type !== 'ident' || !_is(tokens[i + 1], '=') || _is(tokens[i + 2], '=') || _is(tokens[i + 2], '>') || _is(tokens[i - 1], '.')) return;
    given.set(token.value, (given.get(token.value) || 0) + 1);
    if (!tokens[i - 1] || tokens[i - 1].type !== 'ident' || tokens[i - 1].value !== 'const') return;
    const at = _pastFreeze(tokens, i + 2);
    if (tokens[at] && tokens[at].type === 'text' && _is(tokens[at + 1], ';')) texts.set(token.value, tokens[at]);
    const words = _is(tokens[at], '{') ? _tableWords(tokens, at + 1) : null;
    if (words) tables.set(token.value, words);
  });
  const resolved = [];
  for (let i = 0; i < tokens.length; i++) {
    const { type, value } = tokens[i];
    const before = tokens[i - 1];
    const isUse = type === 'ident' && given.get(value) === 1 && !_is(before, '.')
      && !(before && before.type === 'ident' && ['const', 'let', 'var', 'function'].includes(before.value));
    if (isUse && texts.has(value) && ![':', '(', '.'].some((sign) => _is(tokens[i + 1], sign))) {
      resolved.push(texts.get(value));
    } else if (isUse && tables.has(value) && _is(tokens[i + 1], '[')) {
      const words = tables.get(value).flatMap((word, k) => (k === 0 ? [word] : [{ type: 'punct', value: ':' }, word]));
      resolved.push({ type: 'punct', value: '(' }, ...words, { type: 'punct', value: ')' });
      i = _valueEnd(tokens, i + 2, '');
    } else {
      resolved.push(tokens[i]);
    }
  }
  return resolved;
}

/**
 * The functions of a script that have a name.
 * @param {Array<object>} tokens
 * @returns {Map<string, Array<{tokens: Array<object>, from: number, to: number}>>} Their bodies, by name.
 */
function _functionsOf(tokens) {
  const found = new Map();
  tokens.forEach((token, i) => {
    if (token.type !== 'ident') return;
    let at = i + 1;
    if (!(tokens[i - 1] && tokens[i - 1].type === 'ident' && tokens[i - 1].value === 'function')) {
      if (!_is(tokens[at], '=') && !_is(tokens[at], ':')) return;
      at++;
      while (tokens[at] && tokens[at].type === 'ident' && ['async', 'function'].includes(tokens[at].value)) at++;
    }
    const inBrackets = _is(tokens[at], '(');
    if (!inBrackets && !(tokens[at] && tokens[at].type === 'ident')) return;
    const end = inBrackets ? _valueEnd(tokens, at + 1, '') : at;
    let body = null;
    if (inBrackets && _is(tokens[end + 1], '{')) body = { tokens, from: end + 2, to: _valueEnd(tokens, end + 2, '') };
    else if (_is(tokens[end + 1], '=') && _is(tokens[end + 2], '>')) body = { tokens, from: end + 3, to: _valueEnd(tokens, end + 3, ',;') };
    if (body) found.set(token.value, [...(found.get(token.value) || []), body]);
  });
  return found;
}

/**
 * A script with its functions, each of which knows its script.
 * @param {Array<object>} tokens
 * @returns {{tokens: Array<object>, functions: Map<string, object[]>}}
 */
function _scriptOf(tokens) {
  const script = { tokens, functions: _functionsOf(tokens) };
  for (const body of [...script.functions.values()].flat()) body.script = script;
  return script;
}

/**
 * Whether code makes a control whose words, in part or all, are handed to it.
 * @param {{tokens: Array<object>, from: number, to: number}} body
 * @returns {boolean}
 */
function _makesControl({ tokens, from, to }) {
  const body = tokens.slice(from, to);
  return [..._inMarkup(_fixedText(body)), ..._madeInCode(body)].some((control) => {
    if (control.startsWith('screen')) return false;
    const words = control.replace(/^\S+ ?(?:#\S+ ?|\[[^\]]*\] ?)?/, '').replace(/(?:aria-label|labelled by|placeholder|title): /g, '');
    return words.includes(GAP) || !_hasWord(words);
  });
}

/**
 * Tokens without the names that a lookup among them asks for.
 * @param {Array<object>} tokens
 * @returns {Array<object>}
 */
function _withoutLookups(tokens) {
  const kept = [];
  for (let i = 0; i < tokens.length; i++) {
    kept.push(tokens[i]);
    if (tokens[i].type === 'ident' && ASKING.includes(tokens[i].value) && _is(tokens[i + 1], '(')) i = _valueEnd(tokens, i + 2, '');
  }
  return kept;
}

/**
 * Whether a function is called at `at`, not declared.
 * @param {Array<object>} tokens
 * @param {number} at
 * @returns {boolean}
 */
function _isCall(tokens, at) {
  const before = tokens[at - 1];
  return tokens[at].type === 'ident' && _is(tokens[at + 1], '(') && !(before && before.type === 'ident' && before.value === 'function');
}

/**
 * The arguments of a call.
 * @param {Array<object>} tokens
 * @param {number} from - After its opening bracket.
 * @returns {Array<Array<object>>}
 */
function _argumentsOf(tokens, from) {
  const end = _valueEnd(tokens, from, '');
  const given = [];
  for (let at = from; at < end;) {
    const next = _valueEnd(tokens, at, ',');
    given.push(tokens.slice(at, next));
    at = next + 1;
  }
  return given;
}

/**
 * The fixed texts of each argument of a call. Objects and functions are left out.
 * @param {Array<object>} tokens
 * @param {number} from - After its opening bracket.
 * @returns {string[]}
 */
function _givenTexts(tokens, from) {
  return _argumentsOf(tokens, from).filter((value) => !_holdsCode(value)).map(_withoutLookups)
    .map((value) => _readable(_valueText(value, 0, value.length, ''))).filter(Boolean);
}

/**
 * The parameters of a function, as far as each is one name.
 * @param {{tokens: Array<object>, from: number}} body
 * @returns {string[]}
 */
function _parametersOf({ tokens, from }) {
  const last = _is(tokens[from - 1], '{') ? from - 2 : from - 3;
  if (!tokens[last]) return [];
  if (!_is(tokens[last], ')')) return tokens[last].type === 'ident' ? [tokens[last].value] : [];
  const first = _opening(tokens, last);
  return tokens.slice(first + 1, last)
    .filter((token, i) => token.type === 'ident' && (_is(tokens[first + i], '(') || _is(tokens[first + i], ','))).map((token) => token.value);
}

/**
 * Whether the function that a call names makes a control of the words it is
 * handed, itself or through one it hands a parameter on to. It is the script's
 * own function of that name, or every one of that name in the other scripts.
 * @param {string} name
 * @param {{tokens: Array<object>, functions: Map<string, object[]>}} script
 * @param {{all: Map<string, object[]>, known: Map<object[], boolean>, asked: Array<object[]>}} scripts - The
 *   functions of every script, what was found out before, and what is being asked now. This changes the last two.
 * @returns {boolean}
 */
function _putsWordsOn(name, script, scripts) {
  const { all, known, asked } = scripts;
  const own = script.functions.get(name);
  const bodies = own || all.get(name);
  if (!bodies || asked.includes(bodies)) return false;
  if (known.has(bodies)) return known.get(bodies);
  const handsOn = (body) => {
    if (_makesControl(body)) return true;
    const { tokens, from, to } = body;
    const parameters = _parametersOf(body);
    return tokens.slice(from, to).some((token, k) => _isCall(tokens, from + k)
      && _argumentsOf(tokens, from + k + 2).some((value) => value.length === 1 && value[0].type === 'ident' && parameters.includes(value[0].value))
      && _putsWordsOn(token.value, body.script, scripts));
  };
  asked.push(bodies);
  const does = own ? bodies.some(handsOn) : bodies.every(handsOn);
  asked.pop();
  // Within another question a "no" may only mean that the two call each other.
  if (does || asked.length === 0) known.set(bodies, does);
  return does;
}

/**
 * The calls that hand fixed words to a function that makes a control of them:
 * `tabBtn('convert', 'Convert to Fleet')`.
 * @param {{tokens: Array<object>, functions: Map<string, object[]>}} script
 * @param {object} scripts - As {@link _putsWordsOn} takes it.
 * @returns {string[]}
 */
function _callsWithWords(script, scripts) {
  const { tokens } = script;
  const found = [];
  tokens.forEach((token, i) => {
    if (!_isCall(tokens, i)) return;
    if (!script.functions.has(token.value) && !scripts.all.has(token.value)) return;
    const texts = _givenTexts(tokens, i + 2);
    if (texts.some(_hasWord) && _putsWordsOn(token.value, script, scripts)) found.push(`${token.value}(${texts.join(', ')})`);
  });
  return found;
}

/**
 * The names in a list, with a gap for what is not fixed.
 * @param {Array<object>} tokens
 * @param {number} from - After its opening bracket.
 * @param {number} to
 * @returns {string[]|null} Null for a list of objects, or one without a word.
 */
function _namesIn(tokens, from, to) {
  if (tokens.slice(from, to).some((token) => _is(token, '{'))) return null;
  const names = [];
  for (let at = from; at < to;) {
    const next = _valueEnd(tokens, at, ',');
    const value = tokens.slice(at, next);
    const name = value.some((token) => token.type === 'text') ? _readable(_valueText(value, 0, value.length, '')) : GAP;
    if (name && value.length > 0) names.push(name);
    at = next + 1;
  }
  return names.some(_hasWord) ? names : null;
}

/**
 * Where the bracket opens that closes at `at`.
 * @param {Array<object>} tokens
 * @param {number} at
 * @returns {number}
 */
function _opening(tokens, at) {
  let depth = 0;
  for (let i = at; i >= 0; i--) {
    if (tokens[i].type !== 'punct') continue;
    if (')]}'.includes(tokens[i].value)) depth++;
    else if ('([{'.includes(tokens[i].value) && --depth === 0) return i;
  }
  return -1;
}

/**
 * The lists of fixed names that code walks through to make a control of each:
 * `ROLES[Architect, Builder]`.
 * @param {Array<object>} tokens
 * @returns {string[]}
 */
function _listsWalked(tokens) {
  const lists = new Map();
  tokens.forEach((token, i) => {
    if (token.type !== 'ident' || !_is(tokens[i + 1], '=')) return;
    const at = _pastFreeze(tokens, i + 2);
    if (_is(tokens[at], '[')) lists.set(token.value, _namesIn(tokens, at + 1, _valueEnd(tokens, at + 1, '')));
  });
  const found = [];
  tokens.forEach((token, i) => {
    if (token.type !== 'ident') return;
    let last = i - 2; // where the list ends
    let body = { tokens, from: i + 2 };
    if (['map', 'forEach', 'flatMap'].includes(token.value) && _is(tokens[i - 1], '.') && _is(tokens[i + 1], '(')) {
      body.to = _valueEnd(tokens, i + 2, '');
    } else if (token.value === 'of') {
      last = _valueEnd(tokens, i + 1, '') - 1;
      const inBraces = _is(tokens[last + 2], '{');
      const from = last + (inBraces ? 3 : 2);
      body = { tokens, from, to: _valueEnd(tokens, from, inBraces ? '' : ';') };
    } else {
      return;
    }
    let name = '';
    let names = null;
    if (_is(tokens[last], ']')) {
      const first = _opening(tokens, last);
      const before = tokens[first - 1];
      const isLookup = before && (before.type === 'ident' ? !BEFORE_PATTERN.includes(before.value) : _is(before, ')') || _is(before, ']'));
      if (!isLookup) names = _namesIn(tokens, first + 1, last);
    } else if (tokens[last] && tokens[last].type === 'ident' && !_is(tokens[last - 1], '.')) {
      name = tokens[last].value;
      names = lists.get(name);
    }
    if (names && _makesControl(body)) found.push(`${name}[${names.join(', ')}]`);
  });
  return found;
}

/**
 * The fixed words of every element that an `aria-labelledby` leads to: those in its
 * markup, and those a script puts on it by its id.
 * @param {string[]} sources - The markup of every page and script.
 * @param {Array<{tokens: Array<object>}>} scripts
 * @returns {Map<string, string>} By the id of the element.
 */
function _labelWords(sources, scripts) {
  const read = sources.map(_elementsOf);
  const asked = read.flatMap(({ elements }) => elements.flatMap(({ attributes }) => (attributes.get('aria-labelledby') || '').split(/\s+/)));
  const words = new Map(asked.filter((id) => id && !id.includes(GAP)).map((id) => [id, []]));
  const add = (id, text) => { if (text && words.has(id) && !words.get(id).includes(text)) words.get(id).push(text); };
  for (const { markup, elements } of read) {
    for (const { tag, attributes, inside } of elements) {
      if (words.has(attributes.get('id'))) add(attributes.get('id'), _readable(markup.slice(inside, _elementEnd(markup, tag, inside))));
    }
  }
  for (const { tokens } of scripts) {
    tokens.forEach((token, i) => {
      // document.getElementById('title').textContent = 'Words';
      if (token.type !== 'ident' || token.value !== 'getElementById' || !tokens[i + 7] || tokens[i + 2].type !== 'text') return;
      if (![[1, '('], [3, ')'], [4, '.'], [6, '=']].every(([k, sign]) => _is(tokens[i + k], sign)) || _is(tokens[i + 7], '=')) return;
      const { value } = tokens[i + 5];
      if (Object.hasOwn(PROPERTIES, value) && PROPERTIES[value] === 'text') add(tokens[i + 2].value, _readable(_valueText(tokens, i + 7, _valueEnd(tokens, i + 7, ';'))));
    });
  }
  return new Map([...words].map(([id, texts]) => [id, texts.join(' / ')]));
}

/**
 * Every screen and control of the dashboard, as the index of the screens writes
 * them: what a person can open, press, fill in or choose, with the fixed texts
 * on it. A text that the page puts in only at run time shows as a gap. Where
 * code makes several controls in one place, the calls, tables and lists that
 * give them their words are listed too.
 * @param {Array<{file: string, text: string}>} files - Its pages and scripts.
 * @returns {string[]} Each with its file before it. Two alike are two.
 * @throws {UnreadableInput} When a script cannot be read to its end.
 */
function controlsIn(files) {
  const pages = files.map(({ file, text }) => {
    const isPage = file.endsWith('.html');
    const scripts = isPage ? [...text.replace(/<!--[\s\S]*?-->/g, ' ').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]) : [text];
    return {
      file,
      markup: isPage ? text : '',
      scripts: scripts.map((script) => _resolved(_pageTokens(script, file))).map(_scriptOf)
    };
  });
  const all = new Map();
  for (const { functions } of pages.flatMap((page) => page.scripts)) {
    for (const [name, bodies] of functions) all.set(name, [...(all.get(name) || []), ...bodies]);
  }
  const inAll = { all, known: new Map(), asked: [] };
  for (const script of pages.flatMap((page) => page.scripts)) script.markup = _fixedText(script.tokens);
  const labels = _labelWords(pages.flatMap(({ markup, scripts }) => [markup, ...scripts.map((script) => script.markup)]), pages.flatMap((page) => page.scripts));
  return pages.flatMap(({ file, markup, scripts }) => [
    ..._inMarkup(markup, labels),
    ...scripts.flatMap((script) => [
      ..._inMarkup(script.markup, labels), ..._madeInCode(script.tokens), ..._choicesIn(script.tokens), ..._listsWalked(script.tokens),
      ..._callsWithWords(script, inAll)
    ])
  ].map((control) => `${file}: ${control}`));
}

/** Words that say nothing about a screen. A reason needs some others. */
const GENERAL_WORDS = new Set(('a an and are as at be been before but by change changed changes check checked control controls doc docs documentation done fine for good'
  + ' has have help here in is it its label labels like looked minor n na nbsp necessary need needed needs new no none not nothing of ok okay old on only page reviewed'
  + ' same screen see small still text that the there this to todo update updated updates was were with yes').split(' '));

/** So many different words of its own a reason needs. */
const MIN_OWN_WORDS = 4;

/**
 * The digest of a screen's controls, in any order.
 * @param {Object<string, string[]>} controls - By file.
 * @returns {string} Its first twelve signs.
 */
function _controlsDigest(controls) {
  const lines = Object.entries(controls).flatMap(([file, list]) => list.map((control) => `${file}: ${control}`));
  return crypto.createHash('sha256').update(lines.sort().join('\n')).digest('hex').slice(0, 12);
}

/**
 * Refuse an index of the screens that does not have its shape.
 * @param {*} index
 * @returns {void}
 * @throws {UnreadableInput}
 */
function assertScreenIndex(index) {
  const need = (ok, why) => { if (!ok) throw new UnreadableInput(`the index of the screens ${why}`); };
  need(index && index.schema === 'tc.ui-surfaces/v1', 'is not a tc.ui-surfaces/v1');
  need(Array.isArray(index.screens) && index.screens.length > 0, 'lists no screen');
  for (const screen of index.screens) {
    need(screen && _isText(screen.title), 'has a screen without a title');
    need(_isText(screen.help) && /^[\w-]+#[\w-]+$/.test(screen.help), `names no help section for ${screen.title}`);
    need(typeof screen.checked === 'string', `has no line that says when ${screen.title} was checked`);
    const lists = screen.controls && typeof screen.controls === 'object' ? Object.values(screen.controls) : [];
    need(lists.length > 0 && lists.every((list) => Array.isArray(list) && list.length > 0 && list.every(_isText)), `lists no control for ${screen.title}`);
  }
}

/**
 * What is wrong with the line that says a screen's help was checked: a digest of
 * its controls, a colon and a reason. Another control, another digest: the old
 * line no longer holds, and the author has to look at the help again.
 * @param {object} screen
 * @param {Map<string, string>} reasons - Those of the screens before it, with their titles. This one is added.
 * @returns {Finding[]}
 */
function _compareChecked(screen, reasons) {
  const [, digest, reason] = /^(\w*):?\s*([\s\S]*)$/.exec(screen.checked);
  const findings = [];
  const expected = _controlsDigest(screen.controls);
  if (digest !== expected) findings.push({ kind: KINDS.OUTDATED_CHECK, what: `${screen.title}: its controls are ${expected} now` });
  const own = new Set(reason.toLowerCase().match(/[a-z]+/g));
  if ([...own].filter((word) => !GENERAL_WORDS.has(word)).length < MIN_OWN_WORDS) findings.push({ kind: KINDS.GENERAL_REASON, what: screen.title });
  else if (reasons.has(reason)) findings.push({ kind: KINDS.REPEATED_TEXT, what: `${screen.title} and ${reasons.get(reason)}` });
  else reasons.set(reason, screen.title);
  return findings;
}

/**
 * Every difference between the dashboard's screens and their documentation. A
 * section names its screen in bold, as a person sees it: `**Ports panel**`.
 * @param {object} input
 * @param {Array<{file: string, text: string}>} input.files - The pages and scripts of the dashboard.
 * @param {object} input.index - `docs/ui-surfaces.json`, parsed.
 * @param {Object<string, string>} input.manual - The pages of the manual by their id, markdown.
 * @returns {Finding[]} Each difference once, in a fixed order. Empty when they agree.
 * @throws {UnreadableInput}
 */
function checkScreenDocs({ files, index, manual }) {
  assertScreenIndex(index);
  const found = controlsIn(files);
  if (found.length === 0) throw new UnreadableInput('the dashboard has no control');
  const listed = index.screens.flatMap((screen) => Object.entries(screen.controls).flatMap(([file, list]) => list.map((control) => `${file}: ${control}`)));
  const findings = [];
  const add = (kind, list) => { for (const what of list) findings.push({ kind, what }); };
  add(KINDS.MISSING_CONTROL, _without(found, listed));
  add(KINDS.STALE_CONTROL, _without(listed, found));
  add(KINDS.REPEATED_SCREEN, _repeated(index.screens.map((screen) => screen.title)));
  const reasons = new Map();
  for (const screen of index.screens) {
    findings.push(..._compareChecked(screen, reasons));
    const [page, anchor] = screen.help.split('#');
    const text = Object.hasOwn(manual, page) ? sectionText(manual[page], anchor) : null;
    if (text === null) add(KINDS.MISSING_SECTION, [`${screen.title}: ${screen.help}`]);
    else if (!text.includes(`**${screen.title}**`)) add(KINDS.UNNAMED_SCREEN, [`${screen.title}: ${screen.help}`]);
  }
  return _inOrder(findings);
}

module.exports = { checkRouteDocs, checkScreenDocs, controlsIn, directChecksIn };
