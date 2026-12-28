'use strict';

/**
 * Whether the `tc` command reference says what `tc` has (#4409): every verb,
 * subcommand and flag has its row in the right section, no row names one that
 * is gone, and a person reading the guides is told where the reference is.
 *
 * It compares the two as they are, never a diff: a renamed flag is found twice,
 * once as missing and once as stale, and nothing depends on what a pull request
 * says about itself. There is no list of known gaps: what differs is a finding.
 *
 * Three things are compared: `tc help --json`
 * (`lib/tc-verbs.js#renderHelpManifest`), the page, and the code that takes the
 * flags. `docs/cli-help-index.json` joins them: it says which section describes
 * a verb and which commands a block of code with flags belongs to.
 *
 * Its limit: where one block of code serves several commands, the code does not
 * say which of them takes a flag. There a flag is only known to belong to the
 * block's commands. The code's flags are the string literals that are a flag
 * and nothing else, so one that is put together at run time is not seen.
 *
 * What it cannot read is refused, not skipped: a manifest without verbs or a
 * page without rows would otherwise find nothing wrong.
 *
 * Pure: it reads no file. `scripts/cli-docs-parity.js` does that.
 *
 * @module lib/cli-docs-parity
 */

const { DocParityError, tokenizeJs } = require('./v6/f2-code-doc-parity');
const { extractHeadings } = require('./product-manual');

/** A flag as a command line has it. The part after `=` is not the flag's. */
const FLAG = /(?<![\w-])--[a-z][a-z0-9-]*/g;

/** What a finding can be. */
const KINDS = Object.freeze({
  MISSING_COMMAND: 'missing-command',
  STALE_COMMAND: 'stale-command',
  MISSING_FLAG: 'missing-flag',
  STALE_FLAG: 'stale-flag',
  MISPLACED_COMMAND: 'misplaced-command',
  UNDECLARED_FLAG: 'undeclared-flag',
  UNUSED_FLAG: 'unused-flag',
  BLOCK_WITHOUT_OWNER: 'block-without-owner',
  STALE_BLOCK: 'stale-block',
  STALE_EXCEPTION: 'stale-exception',
  VERB_WITHOUT_SECTION: 'verb-without-section',
  STALE_VERB: 'stale-verb',
  MISSING_SECTION: 'missing-section',
  MISSING_IN_OVERVIEW: 'missing-in-overview',
  MISSING_HELP_FORM: 'missing-help-form',
  FIXED_VERSION: 'fixed-version',
  NO_BRIDGE: 'no-bridge'
});

/**
 * One difference between the code and the page.
 * @typedef {object} Finding
 * @property {string} kind - One of {@link KINDS}.
 * @property {string} command - Such as `tc message send`, or the section, block or text it is about.
 * @property {string|null} flag - Null when it is not about one flag.
 */

/**
 * A command as the manifest or the page has it.
 * @typedef {object} Command
 * @property {string} name - Such as `tc bridge nickname set`.
 * @property {Set<string>} flags
 * @property {Set<string>} words - The fixed words of its syntax.
 */

/** The input cannot be judged. Never to be taken for "no difference". */
class UnreadableInput extends Error {}

/**
 * The flags a text names.
 * @param {string} text
 * @returns {Set<string>}
 */
function _flagsIn(text) {
  return new Set(text.match(FLAG) || []);
}

/**
 * The fixed words of a command line, up to its first flag or placeholder.
 * @param {string} commandLine - Without a leading `tc`.
 * @returns {string[]}
 */
function _leadingWords(commandLine) {
  const words = commandLine.trim().split(/\s+/);
  const end = words.findIndex((word) => !/^[a-z0-9][a-z0-9|-]*$/.test(word));
  return end === -1 ? words : words.slice(0, end);
}

/**
 * Every spelling of words of which some name alternatives: `docs mute|default`
 * is `docs mute` and `docs default`.
 * @param {string[]} words
 * @returns {string[][]}
 */
function _spellings(words) {
  return words.reduce((all, word) => all.flatMap((before) => word.split('|').map((one) => [...before, one])), [[]]);
}

/**
 * The commands `tc help --json` declares.
 *
 * Two entries of one name are put together. A verb is a command of its own
 * only when an entry says so, or when it has no entries at all: `tc message`
 * alone does nothing.
 * @param {Array<{id: string, usage: string, subverbs: Array<{id: (string|null), syntax: string}>}>} manifest
 * @returns {Map<string, Command>}
 * @throws {UnreadableInput}
 */
function commandsOf(manifest) {
  if (!Array.isArray(manifest) || manifest.length === 0) throw new UnreadableInput('the manifest lists no verb');
  const commands = new Map();
  const add = (name, syntax) => {
    if (typeof syntax !== 'string' || !syntax.startsWith('tc ')) throw new UnreadableInput(`the manifest gives no syntax for \`${name}\``);
    const known = commands.get(name) || { name, flags: new Set(), words: new Set() };
    for (const flag of _flagsIn(syntax)) known.flags.add(flag);
    for (const spelling of _spellings(_leadingWords(syntax.slice(3)))) for (const word of spelling) known.words.add(word);
    commands.set(name, known);
  };
  for (const verb of manifest) {
    if (!verb || typeof verb.id !== 'string' || !verb.id) throw new UnreadableInput('the manifest has a verb without an id');
    const entries = Array.isArray(verb.subverbs) ? verb.subverbs : [];
    if (entries.length === 0) add(`tc ${verb.id}`, verb.usage);
    for (const entry of entries) add(entry.id ? `tc ${verb.id} ${entry.id}` : `tc ${verb.id}`, entry.syntax);
  }
  return commands;
}

/**
 * The lines of a page that are not in a code block, each with its heading if it
 * is one. Blocks are told by the rule of `extractHeadings`, so the two agree on
 * which line is a heading.
 * @param {string} page - Markdown.
 * @returns {Array<{line: string, heading: ({level: number, text: string, anchor: string}|null)}>}
 */
function _linesOf(page) {
  const headings = extractHeadings(page);
  const lines = [];
  let fence = null;
  for (const line of page.split('\n')) {
    const mark = /^\s*(```|~~~)/.exec(line);
    if (mark) {
      if (fence === null) fence = mark[1];
      else if (fence === mark[1]) fence = null;
    } else if (fence === null) {
      lines.push({ line, heading: /^#{1,6}\s+\S/.test(line) ? headings.shift() : null });
    }
  }
  return lines;
}

/**
 * The first cell of a table row, and the rest. A `\|` does not end a cell.
 * @param {string} line
 * @returns {{first: string, rest: string}|null} Null for a line that is no row.
 */
function _cells(line) {
  const row = /^\|((?:\\.|[^|\\])*)\|(.*)$/.exec(line);
  return row && { first: row[1].replaceAll('\\|', '|'), rest: row[2].replaceAll('\\|', '|') };
}

/**
 * The rows of the page that describe a command: those whose first cell starts
 * with one in backticks. One cell may give several.
 * @param {string} page - Markdown.
 * @returns {Array<{section: (string|null), commandLines: string[], text: string}>} `section` is the
 *   anchor of the level 2 heading it stands under, `text` the whole row.
 * @throws {UnreadableInput}
 */
function rowsOf(page) {
  const rows = [];
  let section = null;
  for (const { line, heading } of _linesOf(String(page))) {
    if (heading && heading.level <= 2) section = heading.level === 2 ? heading.anchor : null;
    const cells = _cells(line);
    if (!cells || !/^\s*`tc /.test(cells.first)) continue;
    const commandLines = [...cells.first.matchAll(/`tc ([^`]*)`/g)].map((m) => m[1]);
    rows.push({ section, commandLines, text: `${cells.first} ${cells.rest}` });
  }
  if (rows.length === 0) throw new UnreadableInput('the page has no row that describes a command');
  return rows;
}

/**
 * The declared command a spelling on the page means: the longest name it
 * starts with. Fixed words after that name must be in the command's syntax,
 * or the row is about a subcommand that `tc` does not have.
 * @param {string[]} words - Fixed words after `tc`.
 * @param {Map<string, Command>} commands
 * @returns {Command|null}
 */
function _commandFor(words, commands) {
  for (let n = words.length; n > 0; n--) {
    const found = commands.get(`tc ${words.slice(0, n).join(' ')}`);
    if (found) return words.slice(n).every((word) => found.words.has(word)) ? found : null;
  }
  return null;
}

/**
 * What the page and the manifest do not have in common.
 *
 * Every row of a verb stands in the one section the index gives it, so that a
 * search that returns the section returns the row.
 *
 * A flag counts as described when any of its command's rows names it, also in
 * the text beside the command. It counts as stale only where a command line
 * names it: the text may speak of another command's flag.
 * @param {Array<object>} manifest - As {@link commandsOf} takes it.
 * @param {string} page - Markdown.
 * @param {Record<string, string>} verbs - The section of each verb, by its anchor.
 * @returns {Finding[]}
 * @throws {UnreadableInput}
 */
function comparePage(manifest, page, verbs) {
  const commands = commandsOf(manifest);
  const described = new Map();
  const findings = [];
  for (const row of rowsOf(page)) {
    for (const commandLine of row.commandLines) {
      for (const words of _spellings(_leadingWords(commandLine))) {
        const command = _commandFor(words, commands);
        if (!command) {
          findings.push({ kind: KINDS.STALE_COMMAND, command: `tc ${words.join(' ')}`, flag: null });
          continue;
        }
        if (row.section !== verbs[command.name.split(' ')[1]]) {
          findings.push({ kind: KINDS.MISPLACED_COMMAND, command: command.name, flag: null });
        }
        const named = described.get(command.name) || new Set();
        for (const flag of _flagsIn(row.text)) named.add(flag);
        described.set(command.name, named);
        for (const flag of _flagsIn(commandLine)) {
          if (!command.flags.has(flag)) findings.push({ kind: KINDS.STALE_FLAG, command: command.name, flag });
        }
      }
    }
  }
  for (const { name, flags } of commands.values()) {
    const named = described.get(name);
    if (!named) findings.push({ kind: KINDS.MISSING_COMMAND, command: name, flag: null });
    else for (const flag of flags) if (!named.has(flag)) findings.push({ kind: KINDS.MISSING_FLAG, command: name, flag });
  }
  return findings;
}

/**
 * The top-level block each token stands in: the function or the constant it is
 * part of. What stands outside both has no block.
 * @param {Array<{type: string, value: string}>} tokens
 * @returns {Array<string|null>} One for each token.
 */
function blocksOf(tokens) {
  let depth = 0;
  let block = null;
  let isFunction = false;
  return tokens.map((token, i) => {
    const next = tokens[i + 1];
    if (depth === 0 && token.type === 'ident' && next && next.type === 'ident' && ['function', 'const', 'let', 'var', 'class'].includes(token.value)) {
      block = next.value;
      isFunction = token.value === 'function' || token.value === 'class';
    }
    const own = block;
    if (token.type === 'punct') {
      if ('([{'.includes(token.value)) depth++;
      else if (')]}'.includes(token.value)) depth--;
      if (depth === 0 && token.value === (isFunction ? '}' : ';')) block = null;
    }
    return own;
  });
}

/**
 * The flags a source file compares or looks up, by the block they stand in: its
 * string literals that are a flag and nothing else. One inside a longer text,
 * such as a usage line, is not taken, nor one in a comment.
 * @param {string} source - JavaScript.
 * @param {string} [file] - Its name, for the error.
 * @returns {Map<string, Set<string>>}
 * @throws {UnreadableInput} When the source cannot be read to its end.
 */
function flagsInSource(source, file = '<source>') {
  let tokens;
  try {
    tokens = tokenizeJs(source.replace(/^#!.*/, ''), file);
  } catch (err) {
    if (!(err instanceof DocParityError)) throw err;
    throw new UnreadableInput(err.message);
  }
  const blocks = blocksOf(tokens);
  const found = new Map();
  tokens.forEach((token, i) => {
    const literal = token.type === 'string' || (token.type === 'template' && !token.dynamic);
    if (!literal || !/^--[a-z][a-z0-9-]*$/.test(token.value)) return;
    const block = blocks[i] || '(outside a block)';
    found.set(block, (found.get(block) || new Set()).add(token.value));
  });
  return found;
}

/**
 * The flags on which the code and the manifest differ. A block's flag must be
 * declared by one of the commands the index gives the block, and a declared
 * flag must stand in a block of its command.
 * @param {Array<object>} manifest - As {@link commandsOf} takes it.
 * @param {Array<{file: string, source: string}>} sources
 * @param {object} index - As {@link checkCliDocs} takes it.
 * @returns {Finding[]}
 * @throws {UnreadableInput}
 */
function compareSources(manifest, sources, index) {
  const commands = commandsOf(manifest);
  const findings = [];
  const taken = new Map([...commands.keys()].map((name) => [name, new Set()]));
  const exceptions = new Map(index.otherFlags.map((e) => [`${e.file} ${e.block} ${e.flag}`, e]));
  for (const { file, source } of sources) {
    const owners = new Map(Object.entries(index.flagBlocks[file]));
    for (const [block, flags] of flagsInSource(source, file)) {
      const names = (owners.get(block) || []).map((id) => `tc ${id}`);
      const own = [...flags].filter((flag) => !exceptions.delete(`${file} ${block} ${flag}`));
      const isListed = owners.delete(block);
      if (own.length === 0) {
        if (isListed) findings.push({ kind: KINDS.STALE_BLOCK, command: `${file} ${block}`, flag: null });
        continue;
      }
      if (!isListed) {
        findings.push({ kind: KINDS.BLOCK_WITHOUT_OWNER, command: `${file} ${block}`, flag: null });
        continue;
      }
      for (const name of names) if (!commands.has(name)) findings.push({ kind: KINDS.STALE_COMMAND, command: `${file} ${block}: ${name}`, flag: null });
      for (const flag of own) {
        const takers = names.filter((name) => commands.has(name) && commands.get(name).flags.has(flag));
        if (takers.length === 0) findings.push({ kind: KINDS.UNDECLARED_FLAG, command: `${file} ${block}`, flag });
        for (const name of takers) taken.get(name).add(flag);
      }
    }
    for (const block of owners.keys()) findings.push({ kind: KINDS.STALE_BLOCK, command: `${file} ${block}`, flag: null });
  }
  for (const { name, flags } of commands.values()) {
    for (const flag of flags) if (!taken.get(name).has(flag)) findings.push({ kind: KINDS.UNUSED_FLAG, command: name, flag });
  }
  for (const { file, block, flag } of exceptions.values()) findings.push({ kind: KINDS.STALE_EXCEPTION, command: `${file} ${block}`, flag });
  return findings;
}

/**
 * The text of a section, from its heading to the next one of its level or above,
 * without its code blocks.
 * @param {string} page - Markdown.
 * @param {string} anchor
 * @returns {string|null} Null when the page has no such section.
 */
function sectionText(page, anchor) {
  const lines = [];
  let level = null;
  for (const { line, heading } of _linesOf(page)) {
    if (heading && level !== null && heading.level <= level) break;
    if (heading && heading.anchor === anchor) level = heading.level;
    if (level !== null) lines.push(line);
  }
  if (level === null) return null;
  return lines.join('\n');
}

/**
 * What the index says of the page that is not so: a verb without a section, a
 * section that is gone, a verb the overview leaves out, a form of help the page
 * does not name. Also a page that names one version, which is wrong as soon as
 * the next one is out.
 * @param {Array<object>} manifest - As {@link commandsOf} takes it.
 * @param {string} page - Markdown.
 * @param {object} index - As {@link checkCliDocs} takes it.
 * @returns {Finding[]}
 */
function compareIndex(manifest, page, index) {
  const findings = [];
  const add = (kind, command) => findings.push({ kind, command, flag: null });
  const verbs = new Set(manifest.map((verb) => verb.id));
  for (const id of verbs) if (!index.verbs[id]) add(KINDS.VERB_WITHOUT_SECTION, `tc ${id}`);
  for (const id of Object.keys(index.verbs)) if (!verbs.has(id)) add(KINDS.STALE_VERB, `tc ${id}`);

  const anchors = new Set(extractHeadings(page).filter((h) => h.level === 2).map((h) => h.anchor));
  for (const anchor of new Set(Object.values(index.verbs))) if (!anchors.has(anchor)) add(KINDS.MISSING_SECTION, `#${anchor}`);

  const overview = sectionText(page, index.reference.overview);
  if (overview === null) add(KINDS.MISSING_SECTION, `#${index.reference.overview}`);
  else {
    const listed = new Set(overview.split('\n').map(_cells).filter(Boolean).flatMap(({ first }) => [...first.matchAll(/`([a-z][a-z-]*)`/g)].map((m) => m[1])));
    for (const id of verbs) if (!listed.has(id)) add(KINDS.MISSING_IN_OVERVIEW, `tc ${id}`);
    for (const id of listed) if (!verbs.has(id)) add(KINDS.STALE_VERB, `tc ${id}`);
  }

  const help = sectionText(page, index.verbs.help || '') || '';
  for (const form of index.helpForms) if (!help.includes(`\`${form}\``)) add(KINDS.MISSING_HELP_FORM, form);

  for (const line of page.split('\n')) if (/\bapplies to\b.*\d+\.\d+\.\d+/i.test(line)) add(KINDS.FIXED_VERSION, line.trim());
  return findings;
}

/**
 * What a reader of the guide is not told. Its section names the reference by
 * its title, as Help lists it, and the command that prints the verbs. It has no
 * link: the public guides are published without the reference.
 * @param {string} guide - Markdown.
 * @param {string} page - The command reference, markdown.
 * @param {object} index - As {@link checkCliDocs} takes it.
 * @returns {Finding[]}
 * @throws {UnreadableInput}
 */
function compareGuide(guide, page, index) {
  const plain = (text) => text.replaceAll('`', '');
  const [title] = extractHeadings(page);
  if (!title || title.level !== 1) throw new UnreadableInput('the page has no title');
  const text = sectionText(guide, index.guide.anchor);
  const where = `${index.guide.file}#${index.guide.anchor}`;
  if (text === null) return [{ kind: KINDS.MISSING_SECTION, command: where, flag: null }];
  return [plain(title.text), 'tc --help']
    .filter((needed) => !plain(text).includes(needed))
    .map((needed) => ({ kind: KINDS.NO_BRIDGE, command: `${where} does not name "${needed}"`, flag: null }));
}

/**
 * One finding as text; also what makes two the same.
 * @param {Finding} finding
 * @returns {string}
 */
function describeFinding({ kind, command, flag }) {
  return `${kind}: ${command}${flag ? ` ${flag}` : ''}`;
}

/**
 * Whether a value is a list of texts that are not empty.
 * @param {*} value
 * @returns {boolean}
 */
function _areTexts(value) {
  return Array.isArray(value) && value.length > 0 && value.every((text) => typeof text === 'string' && text.trim() !== '');
}

/**
 * Refuse an index that does not have its shape.
 * @param {*} index
 * @returns {void}
 * @throws {UnreadableInput}
 */
function assertIndex(index) {
  const need = (ok, why) => { if (!ok) throw new UnreadableInput(`the index ${why}`); };
  need(index && index.schema === 'tc.cli-help-index/v1', 'is not a tc.cli-help-index/v1');
  need(index.reference && _areTexts([index.reference.file, index.reference.overview]), 'names no reference');
  need(index.guide && _areTexts([index.guide.file, index.guide.anchor]), 'names no guide');
  need(index.verbs && _areTexts(Object.values(index.verbs)), 'gives no verb a section');
  need(_areTexts(index.helpForms), 'lists no form of help');
  need(index.flagBlocks && Object.keys(index.flagBlocks).length > 0, 'lists no source');
  for (const blocks of Object.values(index.flagBlocks)) need(_areTexts(Object.values(blocks || {}).flat()) && Object.values(blocks).every(_areTexts), 'has a block without a command');
  need(Array.isArray(index.otherFlags), 'has no list of other flags');
  const seen = new Set();
  for (const e of index.otherFlags) {
    need(e && _areTexts([e.file, e.block, e.flag, e.reason]), 'has another flag without a file, block, flag or reason');
    const key = `${e.file} ${e.block} ${e.flag}`;
    need(!seen.has(key), `lists ${key} twice`);
    seen.add(key);
  }
}

/**
 * Every difference between the commands of `tc` and their documentation.
 * @param {object} input
 * @param {Array<object>} input.manifest - What `tc help --json` prints, parsed.
 * @param {object} input.index - `docs/cli-help-index.json`, parsed.
 * @param {string} input.page - The command reference.
 * @param {string} input.guide - The guide that leads to it.
 * @param {Array<{file: string, source: string}>} input.sources - One for each file in the index's `flagBlocks`.
 * @returns {Finding[]} Each difference once, in a fixed order. Empty when they agree.
 * @throws {UnreadableInput}
 */
function checkCliDocs({ manifest, index, page, guide, sources }) {
  assertIndex(index);
  const given = sources.map(({ file }) => file).sort();
  if (given.join('\n') !== Object.keys(index.flagBlocks).sort().join('\n')) throw new UnreadableInput('the sources are not the files the index lists');
  const findings = [
    ...comparePage(manifest, page, index.verbs),
    ...compareSources(manifest, sources, index),
    ...compareIndex(manifest, page, index),
    ...compareGuide(guide, page, index)
  ];
  const byText = new Map(findings.map((finding) => [describeFinding(finding), finding]));
  return [...byText.keys()].sort().map((text) => byText.get(text));
}

module.exports = { UnreadableInput, assertIndex, blocksOf, checkCliDocs, describeFinding, sectionText };
