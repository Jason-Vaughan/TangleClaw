'use strict';

/**
 * Grok's suggested next prompt is not typed text (#4393).
 *
 * Grok 1.0.116 offers a next prompt in its empty input box, in italics and in
 * one grey written as a true colour. The wake monitor took it for text somebody
 * typed and held every message to that session. Grok colours typed text as a
 * true colour as well, and `38;2;R;G;B` has a 2 in it, the number of "faint",
 * so the values must not be read as attributes of their own.
 *
 * The rows are the ones Grok drew (`fixtures/grok-panes`).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const wake = require('../lib/medusa-wake');
const startupDialog = require('../lib/startup-dialog');

const ENGINES = path.join(__dirname, '..', 'data', 'engines');
/** @param {string} id @returns {object} The bundled profile. */
const engine = (id) => JSON.parse(fs.readFileSync(path.join(ENGINES, `${id}.json`), 'utf8'));
const GROK = engine('grok');
const PROFILES = wake._buildWakeProfiles(fs.readdirSync(ENGINES).filter((f) => f.endsWith('.json')).map((f) => engine(f.slice(0, -5))));
const { panes } = require('./fixtures/grok-panes/grok-1.0.116.json');

/** The styled input row of a captured pane, cut where the text starts. @param {string} name @returns {string[]} */
const inputRow = (name) => panes[name].cursor.line.split('❯ ');
const PAINTED_GO = '\x1b[3m\x1b[38;2;88;88;88mgo\x1b[0m';
const TYPED = '\x1b[38;2;225;225;225m';
const FIRST_COLUMN = panes.home.cursor.x;

/**
 * What the wake monitor makes of the suggestion's pane with another input row.
 * @param {string} line - The row, styled.
 * @param {number} x - The cursor's column.
 * @returns {string} The pane gate's reason.
 */
function verdict(line, x) {
  const rows = panes.suggestion.rows.slice();
  rows[panes.suggestion.cursor.y] = wake._strip(line);
  return wake._assessPane(rows, PROFILES.grok, { x, line }).reason;
}

describe('Grok\'s suggested next prompt (#4393)', () => {
  it('the captured rows are what this is about: the suggestion, and typed text in a true colour', () => {
    assert.ok(inputRow('suggestion')[1].startsWith(PAINTED_GO));
    assert.ok(inputRow('draft')[1].startsWith(`${TYPED}draft text`));
  });

  it('the suggestion alone is an empty input box: a message goes in, and a starting session is at its prompt', () => {
    const { rows, cursor } = panes.suggestion;
    assert.equal(verdict(cursor.line, FIRST_COLUMN), 'at-prompt');
    assert.equal(wake.readComposerDraft(rows, cursor, PROFILES.grok).state, 'empty');
    const seen = startupDialog.classify(rows, startupDialog.declared(GROK), PROFILES.grok, { ...cursor, visible: true });
    assert.equal(seen.state, 'clear');
  });

  it('typed text holds the message, wherever the cursor stands in it', () => {
    const { line, x } = panes.draft.cursor;
    for (const at of [x, FIRST_COLUMN, FIRST_COLUMN + 3]) assert.equal(verdict(line, at), 'composer-has-input', `cursor at ${at}`);
  });

  it('typed text with a suggestion after it, or before it, holds the message', () => {
    const [before, after] = inputRow('suggestion');
    const rest = after.slice(PAINTED_GO.length);
    const beside = `${before}❯ ${TYPED}draft ${PAINTED_GO}${rest}`;
    for (const at of [FIRST_COLUMN + 6, FIRST_COLUMN]) assert.equal(verdict(beside, at), 'composer-has-input', `typed first, cursor at ${at}`);
    assert.equal(verdict(`${before}❯ ${PAINTED_GO}${TYPED} draft${rest}`, FIRST_COLUMN), 'composer-has-input', 'typed after it');
  });

  it('italics alone, that grey alone, and another grey in italics are typed text', () => {
    const [before, after] = inputRow('suggestion');
    const rest = after.slice(PAINTED_GO.length);
    for (const style of ['\x1b[3m', '\x1b[38;2;88;88;88m', '\x1b[3m\x1b[38;2;88;88;89m', '\x1b[3m\x1b[48;2;88;88;88m', '\x1b[3m\x1b[38;2;88;88;88m\x1b[23m', '\x1b[2m']) {
      assert.equal(verdict(`${before}❯ ${style}go\x1b[0m${rest}`, FIRST_COLUMN), 'composer-has-input', JSON.stringify(style));
    }
  });

  it('sessions TangleClaw starts have the suggestion off, by the environment of that start and for Grok alone', () => {
    assert.equal(GROK.launch.env.GROK_PROMPT_SUGGESTIONS, '0');
    for (const file of fs.readdirSync(ENGINES).filter((f) => f.endsWith('.json') && f !== 'grok.json')) {
      const { launch } = engine(file.slice(0, -5));
      assert.equal(launch && launch.env && launch.env.GROK_PROMPT_SUGGESTIONS, undefined, file);
    }
  });
});

describe('an extended colour is one attribute (#4393)', () => {
  /** The styling of the one character after these sequences. @param {string} styled @returns {Array<number|string>} */
  const styling = (styled) => [...wake._cells(`${styled}x`)[0].sgr];

  for (const [name, styled, want] of [
    ['a true colour', '\x1b[38;2;1;2;3m', ['38;2;1;2;3']],
    ['a palette colour, whose number may be that of an attribute', '\x1b[38;5;2m', ['38;5;2']],
    ['a background', '\x1b[48;2;90;2;3m', ['48;2;90;2;3']],
    ['with others around it in one sequence', '\x1b[1;38;2;2;2;2;3m', [1, '38;2;2;2;2', 3]],
    ['two in one sequence', '\x1b[38;5;90;48;5;2m', ['38;5;90', '48;5;2']],
    ['written with colons, with and without a colour space', '\x1b[38:2::88:2:88m\x1b[48:2:1:2:3m', ['38;2;88;2;88', '48;2;1;2;3']],
    ['a palette colour written with colons', '\x1b[2;38:5:90m', [2, '38;5;90']],
    ['cut short: no colour, and its values are not attributes', '\x1b[1;38;2;88m', [1]],
    ['cut short with colons: what follows still counts', '\x1b[38:2:88;3m', [3]],
    ['an unknown kind', '\x1b[38;7;2m', []],
    ['a new text colour replaces the old one of any kind', '\x1b[90m\x1b[38;2;1;2;3m\x1b[38;5;4m', ['38;5;4']],
    ['a text colour leaves the background', '\x1b[48;5;1m\x1b[31m\x1b[32m', ['48;5;1', 32]],
    ['the default colours end their own kind', '\x1b[38;5;1;48;5;1;58;5;1m\x1b[39m\x1b[59m', ['48;5;1']],
    ['the default background', '\x1b[48;2;1;2;3m\x1b[100m\x1b[49m', []],
    ['23 ends italics and leaves faint, 22 the other way round', '\x1b[2;3m\x1b[23m', [2]],
    ['', '\x1b[2;3m\x1b[22m', [3]],
    ['an empty list and an empty part are a reset', '\x1b[38;5;1m\x1b[m\x1b[3m\x1b[;2m', [2]]
  ]) {
    it(name || '22 ends faint and leaves italics', () => assert.deepEqual(styling(styled), want));
  }

  it('typed text in a true colour is typed text for every engine, also with the cursor back at its start', () => {
    for (const [id, profile] of Object.entries(PROFILES)) {
      const line = `${profile.promptGlyph}${profile.promptPad || ' '}\x1b[38;2;200;2;90mhello\x1b[39m`;
      assert.equal(wake._composerEmpty({ x: 2, line }, profile), false, id);
    }
  });

  it('a suggestion that is faint and coloured is still one', () => {
    const line = `❯${PROFILES.claude.promptPad}\x1b[2m\x1b[38;5;248mTry "fix lint errors"\x1b[0m`;
    assert.equal(wake._composerEmpty({ x: 2, line }, PROFILES.claude), true);
  });
});

describe('a profile names a style that one cell can have (#4393)', () => {
  /** The refusals of Grok's wake block with this `placeholderSgr`. @param {*} value @returns {string[]} */
  const errors = (value) => wake._wakeBlockErrors({ ...GROK.capabilities.wake, placeholderSgr: value });

  it('takes numbers, and attributes in force together', () => {
    for (const good of [[], [2], [90, '3;38;2;88;88;88'], ['38;5;248'], ['2;3']]) assert.deepEqual(errors(good), [], JSON.stringify(good));
  });

  it('refuses what would never match, or would match more than was meant', () => {
    for (const bad of ['', 'grey', '0', '3;0', '39', '31;32', '3;38;2;88;88', '38;2;88;88;88;', '38:2::88:88:88', '03', ' 3', null, ['3']]) {
      assert.equal(errors([bad]).length, 1, JSON.stringify(bad));
    }
  });
});
