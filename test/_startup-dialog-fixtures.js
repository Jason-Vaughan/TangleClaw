'use strict';

/**
 * Shared fixtures for the test/startup-dialog-*.test.js files split out of
 * the former test/startup-dialog.test.js monolith (#3491): the captured real
 * pane frames (#2128), the cursor-read stub seam, and the dialogs/wake
 * profile every split file reads from the same real engine declaration.
 *
 * Requiring this module installs the file-wide cursor-read stub
 * (`startupDialog._internal.cursorInfoSync`) as a side effect, exactly as
 * the pre-split monolith did at its own top level — every split file that
 * needs the stubbed pane fixtures below must require this module.
 */

const fs = require('node:fs');
const path = require('node:path');
const startupDialog = require('../lib/startup-dialog');

const CLAUDE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'engines', 'claude.json'), 'utf8'));
const ESC = '\u001b';

/** A word the way Claude Code draws the selected row: one colour run per word. */
const styled = (text) => text.split(' ').map((w) => `${ESC}[38;5;153m${w}${ESC}[39m`).join(' ');

/**
 * The folder trust dialog as captured on Claude Code 2.1.283, styling included
 * on the rows that carry it. The selected option is "No, exit".
 */
const TRUST_DIALOG = Object.freeze([
  '──────────────────────────────────────────────────────────────',
  ` ${ESC}[1m${ESC}[38;5;220mAccessing${ESC}[0m ${ESC}[1m${ESC}[38;5;220mworkspace:${ESC}[0m`,
  '',
  ' /private/tmp/scratch/repo',
  '',
  ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open',
  ' source project, or work from your team). If not, take a moment to review what\'s in this folder first.',
  '',
  ' Claude Code\'ll be able to read, edit, and execute files here.',
  '',
  ' Security guide',
  '',
  ` ${styled('❯ No, exit')}`,
  '   Yes, I trust this folder',
  '',
  ` ${styled('Enter to confirm · Esc to cancel')}`,
  ''
]);

/**
 * A fresh Claude Code composer row as captured on 2.1.283 (2026-10-07, an
 * empty repository, no turn taken): the glyph, its NBSP pad, and the engine's
 * own suggestion. `capture-pane` without `-e` gives the text; with `-e` the
 * suggestion is wrapped in SGR 2 (faint). The cursor sat at column 2, the
 * first input column.
 */
const SUGGESTION_ROW = '❯ Try "edit <filepath> to..."';
const SUGGESTION_CURSOR = Object.freeze({ visible: true, x: 2, y: 5, line: `❯ ${ESC}[2mTry "edit <filepath> to..."${ESC}[0m\n` });

/** Cursors stated for particular frames (`at`); any other frame gets the suggestion row's when it shows one. */
const CURSORS = new Map();

/**
 * State where the cursor is on a frame.
 * @param {string[]} lines - The frame
 * @param {object|null} cursor - The cursor `tmux.cursorInfo` would report on it
 * @returns {string[]} The same frame
 */
const at = (lines, cursor) => { CURSORS.set(lines, cursor); return lines; };

/** The cursor a pane showing these rows would report: the one stated for the frame, else on the suggestion row when it is there. */
const cursorOf = (lines) => {
  if (CURSORS.has(lines)) return CURSORS.get(lines);
  // A frame built from a stated one: the cursor is where it was on the part drawn last.
  for (const [frame, cursor] of [...CURSORS].reverse()) {
    if (lines && lines.length > frame.length && frame.every((row, i) => lines[lines.length - frame.length + i] === row)) return cursor;
  }
  return (lines || []).includes(SUGGESTION_ROW) ? SUGGESTION_CURSOR : null;
};

/** The rows the last stubbed pane read served, so the stubbed cursor read answers for the same pane. */
let lastServed = [];

/**
 * A stubbed pane read: the capture, with the cursor that goes with it.
 * @param {string[]} lines - The rows the pane shows
 * @returns {{lines: string[], alternateScreen: boolean, cursor: (object|null)}}
 */
const served = (lines) => { lastServed = lines; return { lines, alternateScreen: false, cursor: cursorOf(lines) }; };

/** Claude Code at its composer, as captured after the dialog was accepted. */
const COMPOSER = Object.freeze([
  ' ▐▛███▛█   Claude Code v2.1.283',
  '▝▜██████▀  Opus 5.5 · Claude Max',
  ' ▝▝   ▝▝   /private/tmp/scratch/repo',
  '',
  '──────────────────────────────────────────────────────────────',
  SUGGESTION_ROW,
  '──────────────────────────────────────────────────────────────',
  '  ? for shortcuts'
]);

/** A live session whose transcript quotes the dialog, with its composer below. */
const QUOTING_SESSION = Object.freeze([
  '⏺ The dialog reads:',
  '   ❯ No, exit',
  '     Yes, I trust this folder',
  '   Enter to confirm · Esc to cancel',
  '',
  '──────────────────────────────────────────────────────────────',
  '❯ ',
  '──────────────────────────────────────────────────────────────',
  '  ? for shortcuts'
]);

const DIALOGS = startupDialog.declared(CLAUDE);
const GLYPH = CLAUDE.capabilities.wake.promptGlyph;
/** Claude Code's measured prompt signature, compiled the way production compiles it. */
const WAKE = require('../lib/medusa-wake')._buildWakeProfiles([CLAUDE]).claude;
// File-wide: the cursor read answers for whichever pane the last stubbed read served.
startupDialog._internal.cursorInfoSync = () => cursorOf(lastServed);
const REAL_SEAMS = { ...startupDialog._internal };

module.exports = {
  CLAUDE, ESC, styled, TRUST_DIALOG, SUGGESTION_ROW, SUGGESTION_CURSOR,
  CURSORS, at, cursorOf, served, COMPOSER, QUOTING_SESSION,
  DIALOGS, GLYPH, WAKE, REAL_SEAMS,
  get lastServed() { return lastServed; }
};
