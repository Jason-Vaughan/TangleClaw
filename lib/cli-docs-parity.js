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
 * a verb and which commands a place in the code with flags belongs to.
 *
 * A place is a function or a constant, or the part of it that is for one
 * subcommand. A flag counts as taken only where the code lets it through: as a
 * key of a table, in a list of allowed ones, in a comparison that does not end in a
 * refusal. Where the code only reads its value, that proves nothing. All commands
 * of a place have to declare every flag it takes. Where one list serves
 * several commands and some of them make no use of a flag, the index says for
 * each flag whose it is.
 *
 * Its limits: that a list lets a flag through does not say that the command makes
 * use of it. For the flags several commands share, `test/release-docs-parity.test.js`
 * runs the commands and looks. And the code's flags are the string literals that
 * are a flag and nothing else, so one that is put together at run time is not seen.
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

/** The flag that every verb answers with its help. */
const HELP = '--help';

/** What the code calls the subcommand it was given. */
const SUBCOMMAND = 'sub';

/** The entries of a table that list the flags a subcommand takes, with a value or without. */
const LISTS = Object.freeze(['values', 'bare']);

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
 * The lines of the page outside its code blocks, and of its rows that describe a
 * command the command lines: those are the rows whose first cell starts with one
 * in backticks. One cell may give several.
 * @param {string} page - Markdown.
 * @returns {Array<{section: (string|null), commandLines: string[], text: string}>} `section` is the
 *   anchor of the level 2 heading it stands under, `text` the line without its command lines.
 * @throws {UnreadableInput} When no row describes a command.
 */
function rowsOf(page) {
  const rows = [];
  let section = null;
  for (const { line, heading } of _linesOf(String(page))) {
    if (heading && heading.level <= 2) section = heading.level === 2 ? heading.anchor : null;
    const cells = _cells(line);
    if (!cells || !/^\s*`tc /.test(cells.first)) {
      rows.push({ section, commandLines: [], text: line.replaceAll('\\|', '|') });
      continue;
    }
    const commandLines = [...cells.first.matchAll(/`tc ([^`]*)`/g)].map((m) => m[1]);
    rows.push({ section, commandLines, text: `${cells.first.replace(/`tc [^`]*`/g, ' ')} ${cells.rest}` });
  }
  if (!rows.some((row) => row.commandLines.length > 0)) throw new UnreadableInput('the page has no row that describes a command');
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
 * The flags a text names beside a command line, each with the command it is said
 * of. A flag in a command line of its own, such as `tc message send --stdin`, is
 * said of that command, whatever the text around it is about. One that stands
 * alone is said of what the text is about.
 * @param {string} text
 * @param {Map<string, Command>} commands
 * @returns {Array<{flag: string, words: string[], command: (Command|null)}>} Without words it stands alone.
 *   With words and no command it is said of one that `tc` does not have.
 */
function _saidIn(text, commands) {
  const said = [];
  const alone = text.replace(/`tc ([^`]*)`/g, (_span, commandLine) => {
    for (const words of _spellings(_leadingWords(commandLine))) {
      for (const flag of _flagsIn(commandLine)) said.push({ flag, words, command: _commandFor(words, commands) });
    }
    return ' ';
  });
  for (const flag of _flagsIn(alone)) said.push({ flag, words: [], command: null });
  return said.filter(({ flag }) => flag !== HELP);
}

/**
 * What the page and the manifest do not have in common.
 *
 * Every row of a verb stands in the one section the index gives it, so that a
 * search that returns the section returns the row.
 *
 * A flag counts as described when any of its command's rows names it, also in
 * the text beside the command. Every flag the page names has to be there, in a
 * row and in any other text: one that stands alone in a row belongs to one of the
 * row's commands, one in other text to a verb of the section. A text that speaks
 * of another command's flag names it with its command.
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
  const stale = (command, flag) => findings.push({ kind: KINDS.STALE_FLAG, command, flag });
  for (const { section, commandLines, text } of rowsOf(page)) {
    const own = new Set();
    for (const commandLine of commandLines) {
      for (const words of _spellings(_leadingWords(commandLine))) {
        const command = _commandFor(words, commands);
        if (!command) {
          findings.push({ kind: KINDS.STALE_COMMAND, command: `tc ${words.join(' ')}`, flag: null });
          continue;
        }
        if (section !== verbs[command.name.split(' ')[1]]) {
          findings.push({ kind: KINDS.MISPLACED_COMMAND, command: command.name, flag: null });
        }
        own.add(command);
        if (!described.has(command.name)) described.set(command.name, new Set());
        for (const flag of _flagsIn(commandLine)) {
          described.get(command.name).add(flag);
          if (!command.flags.has(flag)) stale(command.name, flag);
        }
      }
    }
    // What a flag that stands alone may belong to, and what to call that.
    const near = commandLines.length > 0 ? [...own] : [...commands.values()].filter(({ name }) => section !== null && verbs[name.split(' ')[1]] === section);
    const where = commandLines.length > 0 ? near.map(({ name }) => name).join(', ') : `#${section || ''}`;
    for (const { flag, words, command } of _saidIn(text, commands)) {
      if (command) {
        if (!command.flags.has(flag)) stale(command.name, flag);
        else if (own.has(command)) described.get(command.name).add(flag);
      } else if (words.length > 0) {
        findings.push({ kind: KINDS.STALE_COMMAND, command: `tc ${words.join(' ')}`, flag });
      } else if (near.some(({ flags }) => flags.has(flag))) {
        for (const { name } of own) described.get(name).add(flag);
      } else if (commandLines.length === 0 || near.length > 0) {
        stale(where, flag);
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
 * Whether a token is this sign.
 * @param {{type: string, value: string}|undefined} token
 * @param {string} value
 * @returns {boolean}
 */
function _isSign(token, value) {
  return Boolean(token) && token.type === 'punct' && token.value === value;
}

/**
 * Whether the tokens from `at` are these, one after the other.
 * @param {Array<{type: string, value: string}>} tokens
 * @param {number} at
 * @param {string[]} values
 * @returns {boolean}
 */
function _areAt(tokens, at, values) {
  return values.every((value, k) => tokens[at + k] && ['ident', 'punct'].includes(tokens[at + k].type) && tokens[at + k].value === value);
}

/**
 * Where each bracket closes, and the bracket that each token stands in.
 * @param {Array<{type: string, value: string}>} tokens
 * @returns {{closes: Map<number, number>, around: number[]}} -1 for a token in no bracket.
 */
function _bracketsOf(tokens) {
  const closes = new Map();
  const around = [];
  const open = [];
  tokens.forEach((token, i) => {
    if (token.type === 'punct' && ')]}'.includes(token.value)) closes.set(open.pop(), i);
    around.push(open.length > 0 ? open[open.length - 1] : -1);
    if (token.type === 'punct' && '([{'.includes(token.value)) open.push(i);
  });
  return { closes, around };
}

/**
 * The part for certain subcommands that begins at a token: a branch such as
 * `if (sub === 'list')` or `if (WRITES[sub])`, or the entry of one in a table.
 * @param {Array<{type: string, value: string}>} tokens
 * @param {number} i
 * @param {{closes: Map<number, number>, around: number[]}} brackets
 * @returns {{name: string, end: number}|null} Its name in the index, and its last token.
 */
function _partAt(tokens, i, { closes, around }) {
  if (_areAt(tokens, i, ['if', '('])) {
    const close = closes.get(i + 1);
    const names = [];
    for (let k = i + 2; k < close; k++) {
      if (tokens[k].type !== 'ident' || tokens[k].value !== SUBCOMMAND) continue;
      if (_areAt(tokens, k + 1, ['=', '=', '=']) && tokens[k + 4].type === 'string') names.push(tokens[k + 4].value);
      else if (_isSign(tokens[k - 1], '[') && _isSign(tokens[k + 1], ']') && tokens[k - 2].type === 'ident') names.push(tokens[k - 2].value);
    }
    if (names.length === 0) return null;
    const isEnd = (token, k) => k > close && _isSign(token, ';') && around[k] === around[i];
    return { name: names.join('|'), end: _isSign(tokens[close + 1], '{') ? closes.get(close + 1) : tokens.findIndex(isEnd) };
  }
  const table = around[i];
  if (table < 1 || !['ident', 'string'].includes(tokens[i].type) || !_areAt(tokens, i + 1, [':', '{'])) return null;
  const isFrozen = _areAt(tokens, table - 4, ['Object', '.', 'freeze', '(']);
  const isConstant = _isSign(tokens[isFrozen ? table - 5 : table - 1], '=') && around[isFrozen ? table - 1 : table] === -1;
  return isConstant && !tokens[i].value.startsWith('--') ? { name: tokens[i].value, end: closes.get(i + 2) } : null;
}

/**
 * The place each token stands in: its block, with the part of it that is for
 * certain subcommands. A part inside another one does not count.
 * @param {Array<{type: string, value: string}>} tokens
 * @param {{closes: Map<number, number>, around: number[]}} brackets
 * @returns {Array<string|null>} One for each token, such as `runQueue` or `runQueue advance`.
 */
function _placesOf(tokens, brackets) {
  const blocks = blocksOf(tokens);
  let part = null;
  return tokens.map((_token, i) => {
    if (part && i > part.end) part = null;
    if (!part) part = _partAt(tokens, i, brackets);
    return blocks[i] && part ? `${blocks[i]} ${part.name}` : blocks[i];
  });
}

/**
 * Whether a list of flags says which ones are allowed: it is asked whether it
 * includes one, handed to a function that parses, or the entry of a table for
 * that. Also a list with a name that is put into such an entry.
 * @param {Array<{type: string, value: string}>} tokens
 * @param {number} open - Its opening bracket.
 * @param {{closes: Map<number, number>, around: number[]}} brackets
 * @returns {boolean}
 */
function _allows(tokens, open, { closes, around }) {
  const before = tokens[open - 1];
  if (_areAt(tokens, closes.get(open) + 1, ['.', 'includes', '('])) return !(before.type === 'ident' || _isSign(before, ')') || _isSign(before, ']'));
  if (_isSign(before, ':')) return LISTS.includes(tokens[open - 2].value);
  if (_isSign(before, ',') || _isSign(before, '(')) {
    const call = tokens[around[open] - 1];
    return _isSign(tokens[around[open]], '(') && Boolean(call) && call.type === 'ident' && /^parse[A-Z]/.test(call.value);
  }
  if (!_isSign(before, '=') || tokens[open - 2].type !== 'ident') return false;
  const { value: name } = tokens[open - 2];
  return tokens.some((token, k) => token.type === 'ident' && token.value === name
    && (_areAt(tokens, k - 3, ['.', '.', '.']) || (_isSign(tokens[k - 1], ':') && LISTS.includes(tokens[k - 2].value))));
}

/**
 * Whether a comparison with a flag lets it through. `if (a === '--x')` does, unless
 * it leads to a refusal. Before a refusal `a !== '--x'` does, as every other one is refused.
 * @param {Array<{type: string, value: string}>} tokens
 * @param {number} i - The flag.
 * @param {{closes: Map<number, number>, around: number[]}} brackets
 * @returns {boolean} False also for a flag that is not compared.
 */
function _passesComparison(tokens, i, { closes, around }) {
  const isAt = (values) => _areAt(tokens, i - 3, values) || _areAt(tokens, i + 1, values);
  let isOther = isAt(['!', '=', '=']);
  if (!isOther && !isAt(['=', '=', '='])) return false;
  for (let open = around[i]; open > 0 && _isSign(tokens[open], '('); open = around[open]) {
    if (_isSign(tokens[open - 1], '!')) isOther = !isOther;
    if (!_areAt(tokens, open - 1, ['if'])) continue;
    const then = closes.get(open) + (_isSign(tokens[closes.get(open) + 1], '{') ? 2 : 1);
    const refuses = _areAt(tokens, then, ['return', '{', 'error', ':']) || (_areAt(tokens, then, ['return', '{', 'code', ':']) && tokens[then + 4].value !== '0');
    return refuses ? isOther : true;
  }
  return true;
}

/**
 * The flags of a source file by the place they stand in: its string literals
 * that are a flag and nothing else. One inside a longer text, such as a usage
 * line, is not taken, nor one in a comment.
 * @param {string} source - JavaScript.
 * @param {string} [file] - Its name, for the error.
 * @returns {Map<string, {taken: Set<string>, read: Set<string>}>} `taken` are those the code lets
 *   through there, `read` the others.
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
  const brackets = _bracketsOf(tokens);
  const places = _placesOf(tokens, brackets);
  const found = new Map();
  const listed = new Set(); // the places that have asked a list by now: what is compared after that has passed it
  tokens.forEach((token, i) => {
    const literal = token.type === 'string' || (token.type === 'template' && !token.dynamic);
    if (!literal || !/^--[a-z][a-z0-9-]*$/.test(token.value)) return;
    const place = places[i] || '(outside a block)';
    if (!found.has(place)) found.set(place, { taken: new Set(), read: new Set() });
    const open = brackets.around[i];
    const isKey = _isSign(tokens[i + 1], ':') && (_isSign(tokens[i - 1], '{') || _isSign(tokens[i - 1], ','));
    const isLookedFor = _areAt(tokens, i - 3, ['.', 'indexOf', '(']) || _areAt(tokens, i - 3, ['.', 'includes', '(']);
    const isAllowed = open > 0 && _isSign(tokens[open], '[') && _allows(tokens, open, brackets);
    if (isAllowed) listed.add(place);
    const isTaken = isKey || isLookedFor || isAllowed || (!listed.has(place) && _passesComparison(tokens, i, brackets));
    found.get(place)[isTaken ? 'taken' : 'read'].add(token.value);
  });
  for (const { taken, read } of found.values()) for (const flag of taken) read.delete(flag);
  return found;
}

/**
 * The flags on which the code and the manifest differ. All commands the index
 * gives a place have to declare every flag it takes, and a declared flag has to be
 * taken in a place of its command. A flag that a place only reads has to be one
 * of its commands'.
 * @param {Array<object>} manifest - As {@link commandsOf} takes it.
 * @param {Array<{file: string, source: string}>} sources
 * @param {object} index - As {@link checkCliDocs} takes it.
 * @returns {Finding[]}
 * @throws {UnreadableInput}
 */
function compareSources(manifest, sources, index) {
  const commands = commandsOf(manifest);
  const findings = [];
  const add = (kind, command, flag = null) => findings.push({ kind, command, flag });
  const taken = new Map([...commands.keys()].map((name) => [name, new Set()]));
  const exceptions = new Map(index.otherFlags.map((e) => [`${e.file} ${e.block} ${e.flag}`, e]));
  const open = new Set(index.takesAny.map(({ file, block }) => `${file} ${block}`));
  for (const { file, source } of sources) {
    const owners = new Map(Object.entries(index.flagBlocks[file]));
    for (const [block, flags] of flagsInSource(source, file)) {
      const place = `${file} ${block}`;
      const owner = owners.get(block);
      const isListed = owners.delete(block);
      const [takes, reads] = [flags.taken, flags.read].map((some) => [...some].filter((flag) => !exceptions.delete(`${place} ${flag}`)));
      if (takes.length + reads.length === 0) {
        if (isListed) add(KINDS.STALE_BLOCK, place);
        continue;
      }
      if (!isListed) {
        add(KINDS.BLOCK_WITHOUT_OWNER, place);
        continue;
      }
      const named = (ids) => ids.map((id) => `tc ${id}`);
      const all = named([...new Set(Object.values(owner).flat())]);
      for (const name of all) if (!commands.has(name)) add(KINDS.STALE_COMMAND, `${place}: ${name}`);
      if (reads.length > 0 && open.delete(place)) takes.push(...reads.splice(0));
      for (const flag of takes) {
        const names = (Array.isArray(owner) ? all : named(owner[flag] || [])).filter((name) => commands.has(name));
        const takers = names.filter((name) => commands.get(name).flags.has(flag));
        if (takers.length === 0) add(KINDS.UNDECLARED_FLAG, place, flag);
        else for (const name of names) if (!takers.includes(name)) add(KINDS.UNDECLARED_FLAG, `${place}: ${name}`, flag);
        for (const name of takers) taken.get(name).add(flag);
      }
      for (const flag of reads) if (!all.some((name) => commands.has(name) && commands.get(name).flags.has(flag))) add(KINDS.UNDECLARED_FLAG, place, flag);
      if (!Array.isArray(owner)) for (const flag of Object.keys(owner)) if (!takes.includes(flag)) add(KINDS.STALE_BLOCK, place, flag);
    }
    for (const block of owners.keys()) add(KINDS.STALE_BLOCK, `${file} ${block}`);
  }
  for (const { name, flags } of commands.values()) {
    for (const flag of flags) if (!taken.get(name).has(flag)) add(KINDS.UNUSED_FLAG, name, flag);
  }
  for (const { file, block, flag } of exceptions.values()) add(KINDS.STALE_EXCEPTION, `${file} ${block}`, flag);
  for (const place of open) add(KINDS.STALE_EXCEPTION, place);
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
 * Whether a value is an object with entries, and no list.
 * @param {*} value
 * @returns {boolean}
 */
function _isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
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
  // A place has a list of commands, or one for each of its flags. None names a command twice.
  const areCommands = (list) => _areTexts(list) && new Set(list).size === list.length;
  const areOwners = (owner) => areCommands(owner) || (_isRecord(owner) && Object.values(owner).every(areCommands));
  for (const blocks of Object.values(index.flagBlocks)) need(_isRecord(blocks) && Object.values(blocks).every(areOwners), 'has a block without a command, or with one twice');
  need(Array.isArray(index.takesAny) && index.takesAny.every((e) => e && _areTexts([e.file, e.block, e.reason])), 'has a block that takes any flag without a file, block or reason');
  const seen = new Set();
  for (const e of index.takesAny) {
    const key = `${e.file} ${e.block}`;
    need(!seen.has(key), `lists ${key} twice`);
    seen.add(key);
  }
  need(Array.isArray(index.otherFlags), 'has no list of other flags');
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

module.exports = { UnreadableInput, assertIndex, blocksOf, checkCliDocs, commandsOf, describeFinding, sectionText };
