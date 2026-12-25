'use strict';

/**
 * `lib/rendered-screen.js` (#3547): CLI gate classification over the VISIBLE
 * pane, with the composer located first.
 *
 * Every dialog fixture is a real capture this suite already holds, cited per
 * fixture: Claude Code's permission dialog and Antigravity's confirmation
 * (`test/medusa-wake.test.js`), Codex's command approval drawn under its
 * composer (same file, codex-cli 0.156.1), Codex's folder-trust screen as one
 * visible-pane read (`test/_codex-visible-pane-fixtures.js`), and Claude
 * Code 2.1.283's folder-trust dialog with its styled selected row
 * (`test/_startup-dialog-fixtures.js`). The prose cases are the #3546 false
 * positives: a heading, a bare question, and a reply quoting a dialog, each
 * above an idle composer. Small tier: pure logic; the tmux reader runs only
 * through its stubbed seams.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const screen = require('../lib/rendered-screen');
const { CODEX_VISIBLE_PANES } = require('./_codex-visible-pane-fixtures');

const ESC = '\u001b';
const RULE = '──────────────────────────────';
const CLAUDE_FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const AG_FOOTER = '? for shortcuts                                    Gemini 3.5 Flash (Medium)';
const CX_EMPTY = '› Ask Codex to do anything';
/** The wake profiles' composer signatures, as `data/engines/*.json` declare them. */
const CLAUDE = { promptRe: /^\s*❯[\u00a0 ]?$/ };
const CODEX = { promptRe: /^\s*›[  ⠀-⣿]?Ask Codex to do anything/ };
const ANTIGRAVITY = { promptRe: /^\s*>\s*$/ };

/** test/medusa-wake.test.js: Claude Code's dialog drawn below a stale composer row. */
const CLAUDE_DIALOG = ['❯ ', RULE, CLAUDE_FOOTER, '', '  Do you want to proceed?', '❯ 1. Yes', '  2. No, and tell Claude what to do differently'];
/** test/medusa-wake.test.js: Antigravity's confirmation below its boxed composer. */
const AG_DIALOG = [RULE, '>', RULE, AG_FOOTER, '', '  Apply this change?', '> Yes', '  No', AG_FOOTER];
/** test/medusa-wake.test.js: Codex 0.156.1's command approval below the composer row it opened with. */
const CX_APPROVAL = [CX_EMPTY, '', '  Would you like to run the following command?', '', '  $ ls', '', '› 1. Yes, proceed (y)', '  2. Yes, and don\'t ask again for this command (a)', '  3. No, and tell Codex what to do differently (esc)', '', '  Press enter to confirm or esc to cancel'];
/** test/_startup-dialog-fixtures.js: Claude Code 2.1.283's trust dialog, the selected row styled one colour run per word. */
const styled = (text) => text.split(' ').map((w) => `${ESC}[38;5;153m${w}${ESC}[39m`).join(' ');
const CLAUDE_TRUST = [
  RULE, ` ${ESC}[1m${ESC}[38;5;220mAccessing${ESC}[0m ${ESC}[1m${ESC}[38;5;220mworkspace:${ESC}[0m`, '', ' /private/tmp/scratch/repo', '',
  ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open',
  ' source project, or work from your team). If not, take a moment to review what\'s in this folder first.', '',
  ' Claude Code\'ll be able to read, edit, and execute files here.', '', ' Security guide', '',
  ` ${styled('❯ No, exit')}`, '   Yes, I trust this folder', '', ` ${styled('Enter to confirm · Esc to cancel')}`, ''
];
/** An idle Claude Code composer under a reply, the way the pane ends after a turn. */
const idleClaude = (reply) => reply.concat(['', RULE, '❯ ', RULE, '  ? for shortcuts']);

/**
 * A visible-pane frame: the rows from the top, padded with blank rows to the
 * height, the cursor on the row that holds `cursorRow`'s text (or where given).
 * @param {string[]} rows
 * @param {{height?: number, y?: number, visible?: (boolean|null)}} [opts]
 * @returns {object}
 */
function frame(rows, opts = {}) {
  const height = opts.height || Math.max(rows.length, 12);
  const padded = rows.concat(Array.from({ length: height - rows.length }, () => ''));
  const y = Number.isInteger(opts.y) ? opts.y : rows.length - 1;
  return { rows: padded, height, cursor: { x: 2, y, visible: opts.visible === undefined ? true : opts.visible }, alternateScreen: false };
}

describe('rendered-screen (#3547) — at the composer, nothing is a gate', () => {
  it('a heading that reads like a permission prompt above an idle composer: at the composer, no rows, no gate', () => {
    const rows = idleClaude(['⏺ Here is the plan, in two steps.', '', '### How Do You Want to Proceed?']);
    const out = screen.analyze(frame(rows, { y: 5 }), { profile: CLAUDE });
    assert.equal(out.atComposer, true);
    assert.equal(out.composerRow, 5);
    assert.deepEqual(out.rows, []);
    assert.equal(out.gate, null);
  });

  it('a bare "Do you want to proceed?" in prose, no chrome, above an idle composer: at the composer', () => {
    const rows = idleClaude(['⏺ I can do that in one commit.', '  Do you want to proceed?']);
    const out = screen.analyze(frame(rows, { y: 4 }), { profile: CLAUDE });
    assert.equal(out.atComposer, true);
    assert.equal(out.gate, null);
  });

  it('a reply QUOTING a trust dialog, its hint row included, above an idle composer: at the composer', () => {
    // test/_startup-dialog-fixtures.js QUOTING_SESSION.
    const rows = ['⏺ The dialog reads:', '   ❯ No, exit', '     Yes, I trust this folder', '   Enter to confirm · Esc to cancel', '', RULE, '❯ ', RULE, '  ? for shortcuts'];
    const out = screen.analyze(frame(rows, { y: 6 }), { profile: CLAUDE });
    assert.equal(out.atComposer, true);
    assert.deepEqual(out.rows, []);
  });

  it('a reply QUOTING a numbered selector above an idle composer: the structure, not the regex, is what protects', () => {
    const quoted = ['⏺ Claude Code asked:', '   Do you want to proceed?', '   ❯ 1. Yes', '     2. No'];
    const rows = idleClaude(quoted);
    const out = screen.analyze(frame(rows, { y: 6 }), { profile: CLAUDE });
    assert.equal(out.atComposer, true);
    assert.equal(out.gate, null);
    // The same six lines, handed to the regex contract on their own, DO read
    // as a gate: that is the false positive the composer check removes.
    assert.equal(screen.classifyGate(quoted).kind, 'permission');
  });

  it('with no wake profile the generic empty-prompt signature still finds a boxed composer', () => {
    const rows = idleClaude(['⏺ Done.']);
    const out = screen.analyze(frame(rows, { y: 3 }));
    assert.equal(out.atComposer, true);
    assert.equal(out.composerRow, 3);
  });

  it('a Codex idle composer over its status row, with a question in the reply above', () => {
    const rows = ['• Updated lib/x.js', '', '  Shall I also run the suite?', '', CX_EMPTY, '', '  gpt-5 · high · ~/proj'];
    const out = screen.analyze(frame(rows, { y: 4 }), { profile: CODEX });
    assert.equal(out.atComposer, true);
    assert.equal(out.composerRow, 4);
  });

  it('a blank screen says so', () => {
    assert.deepEqual(screen.analyze(frame([''])), { atComposer: false, composerRow: null, rows: [], gate: null, bottom: -1, reason: 'blank-screen' });
    assert.equal(screen.analyze(null).reason, 'blank-screen');
  });

  it('a hidden cursor is never "at the composer", and the chrome below an empty composer is still no gate', () => {
    const rows = idleClaude(['⏺ Working on it.']);
    const out = screen.analyze(frame(rows, { y: 3, visible: false }), { profile: CLAUDE });
    assert.equal(out.atComposer, false);
    assert.equal(out.composerRow, 3);
    assert.equal(out.gate, null);
    assert.deepEqual(out.rows, [RULE, '  ? for shortcuts']);
  });
});

describe('rendered-screen (#3547) — genuine bottom-of-screen gates classify', () => {
  it('Claude Code\'s permission dialog below a stale composer row: the rows after the composer, the gate on them', () => {
    const out = screen.analyze(frame(CLAUDE_DIALOG, { y: 0, visible: false }), { profile: CLAUDE });
    assert.equal(out.atComposer, false);
    assert.equal(out.composerRow, 0);
    assert.deepEqual(out.rows, CLAUDE_DIALOG.slice(1));
    assert.equal(out.gate.kind, 'permission');
    assert.equal(out.gate.text, 'Do you want to proceed?');
    assert.deepEqual(out.gate.options, [{ key: '1', label: 'Yes' }, { key: '2', label: 'No, and tell Claude what to do differently' }]);
  });

  it('Antigravity\'s confirmation below its boxed composer: a permission gate, its glyph row the corroboration', () => {
    const out = screen.analyze(frame(AG_DIALOG, { y: 1, visible: false }), { profile: ANTIGRAVITY });
    assert.equal(out.atComposer, false);
    assert.equal(out.composerRow, 1);
    assert.equal(out.gate.kind, 'permission');
    assert.equal(out.gate.text, 'Apply this change?');
  });

  it('Codex\'s command approval below the composer row it opened with: its question is the gate, its three options read', () => {
    const out = screen.analyze(frame(CX_APPROVAL, { y: 10 }), { profile: CODEX });
    assert.equal(out.atComposer, false);
    assert.equal(out.composerRow, 0);
    assert.equal(out.gate.kind, 'permission');
    assert.equal(out.gate.text, 'Would you like to run the following command?');
    assert.deepEqual(out.gate.options.map((o) => o.key), ['1', '2', '3']);
    assert.ok(!out.rows.includes(CX_EMPTY), 'the stale composer row is above the active region');
  });

  it('Codex\'s folder-trust screen, as one visible-pane read: a trust gate with its real options', () => {
    const pane = CODEX_VISIBLE_PANES.trustPrompt;
    const out = screen.analyze({ rows: pane.rows, height: pane.height, cursor: { x: pane.x, y: pane.y, visible: null } }, { profile: CODEX });
    assert.equal(out.atComposer, false);
    assert.equal(out.composerRow, null);
    assert.equal(out.gate.kind, 'trust');
    assert.match(out.gate.text, /^Trust this folder\?/);
    assert.deepEqual(out.gate.options, [{ key: '1', label: 'Trust and continue' }, { key: '2', label: 'Quit' }]);
  });

  it('Claude Code\'s folder-trust dialog, styled: the selected row is read through its styling, the glyph row is not a composer', () => {
    const out = screen.analyze(frame(CLAUDE_TRUST, { y: 12, visible: false }), { profile: CLAUDE });
    assert.equal(out.atComposer, false);
    assert.equal(out.composerRow, null);
    assert.equal(out.gate.kind, 'trust');
    assert.deepEqual(out.gate.options, [{ key: 'y', label: 'Yes, trust this folder' }, { key: 'n', label: 'No, exit' }]);
  });

  it('a standalone (y/n) prompt is its own corroboration', () => {
    const out = screen.analyze(frame(['Apply this diff? (y/n)'], { y: 0 }));
    assert.equal(out.gate.kind, 'permission');
    assert.equal(out.gate.text, 'Apply this diff? (y/n)');
  });

  it('a permission phrase is a gate only with a selector or option row within reach; a selector is one on its own', () => {
    assert.equal(screen.classifyGate(['Do you want to proceed?', 'a', 'b', 'c', 'd']), null);
    assert.equal(screen.classifyGate(['Do you want to proceed?', 'a', 'b', 'c', '❯ 1. Yes']).kind, 'selector');
    assert.equal(screen.classifyGate(['Do you want to proceed?', 'a', '❯ 1. Yes']).kind, 'permission');
    assert.equal(screen.classifyGate(['Apply this change?', '> Yes', '  No']).kind, 'permission');
  });

  it('the active region never reaches above the composer and never past SCAN_ROWS non-blank rows', () => {
    const tall = ['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', '', 'x8', '  Do you want to proceed?', '❯ 1. Yes', '  2. No'];
    const out = screen.analyze(frame(tall, { y: 11 }));
    assert.equal(out.rows.filter(Boolean).length, screen.SCAN_ROWS);
    assert.deepEqual(out.rows, ['x6', 'x7', '', 'x8', '  Do you want to proceed?', '❯ 1. Yes', '  2. No']);
    assert.equal(out.gate.kind, 'permission');
  });
});

describe('rendered-screen (#3547) — the buffer keeps the previous frame', () => {
  it('counts the frames a gate has stood and reports the rows a redraw cleared', () => {
    const buf = new screen.RenderedScreenBuffer();
    const first = buf.apply(frame(CLAUDE_DIALOG, { y: 0, visible: false }), { profile: CLAUDE });
    assert.equal(first.gateFrames, 1);
    assert.equal(first.frames, 1);
    assert.deepEqual(first.clearedRows, []);
    const second = buf.apply(frame(CLAUDE_DIALOG, { y: 0, visible: false }), { profile: CLAUDE });
    assert.equal(second.gateFrames, 2);
    assert.deepEqual(second.changedRows, []);
    const answered = buf.apply(frame(['❯ ', RULE, CLAUDE_FOOTER], { y: 0 }), { profile: CLAUDE });
    assert.equal(answered.screen.atComposer, true);
    assert.equal(answered.gateFrames, 0);
    assert.deepEqual(answered.clearedRows, [4, 5, 6]);
    assert.deepEqual(answered.changedRows, [4, 5, 6]);
  });

  it('a different gate text restarts the count', () => {
    const buf = new screen.RenderedScreenBuffer();
    buf.apply(frame(['Apply this diff? (y/n)']));
    buf.apply(frame(['Apply this diff? (y/n)']));
    const other = buf.apply(frame(['Run tests? (y/n)']));
    assert.equal(other.gateFrames, 1);
  });
});

describe('rendered-screen (#3547) — the frame reader', () => {
  const real = { exec: screen._internal.exec, resolveTarget: screen._internal.resolveTarget, target: screen._internal.target };
  let commands;
  beforeEach(() => {
    commands = [];
    screen._internal.resolveTarget = () => ({ socketFlag: '-L tcc ', altScreen: false });
    screen._internal.target = (s) => `'=${s}:'`;
  });
  afterEach(() => {
    Object.assign(screen._internal, real);
  });

  it('_parseFrame lines the rows up with the height and reads the cursor flag three ways', () => {
    const captured = ['a', '', 'c'].join('\n') + '\n';
    const f = screen._parseFrame('3,2,1,1', captured, false);
    assert.deepEqual(f, { rows: ['a', '', 'c'], height: 3, cursor: { x: 2, y: 1, visible: true }, alternateScreen: false });
    assert.equal(screen._parseFrame('3,2,1,0', captured, true).cursor.visible, false);
    assert.equal(screen._parseFrame('3,2,1,', captured, true).cursor.visible, null);
    assert.equal(screen._parseFrame('3,2,1,', captured, true).alternateScreen, true);
  });

  it('_parseFrame refuses a short capture, a cursor outside the pane, and a malformed report', () => {
    assert.throws(() => screen._parseFrame('4,0,0,1', 'a\nb\nc\n', false), /row for row/);
    assert.throws(() => screen._parseFrame('3,0,3,1', 'a\nb\nc\n', false), /row for row/);
    assert.throws(() => screen._parseFrame('x,0,0,1', 'a\n', false), /height and cursor/);
    assert.throws(() => screen._parseFrame('', '', false), /height and cursor/);
  });

  it('readFrame asks tmux twice on the resolved socket, visible pane only, and keeps leading blank rows', () => {
    screen._internal.exec = (cmd) => {
      commands.push(cmd);
      return cmd.includes('display-message') ? '4,2,3,1\n' : '\n\n' + RULE + '\n❯ \n';
    };
    const f = screen.readFrame('lane-e');
    assert.equal(commands.length, 2);
    assert.match(commands[0], /^tmux -L tcc display-message -p -t '=lane-e:' '#\{pane_height\},#\{cursor_x\},#\{cursor_y\},#\{cursor_flag\}'$/);
    assert.equal(commands[1], "tmux -L tcc capture-pane -p -t '=lane-e:'");
    assert.deepEqual(f.rows, ['', '', RULE, '❯ ']);
    assert.deepEqual(f.cursor, { x: 2, y: 3, visible: true });
    assert.equal(screen.analyze(f, { profile: CLAUDE }).atComposer, true);
  });

  it('readFrame lets a tmux failure through to the caller', () => {
    screen._internal.exec = () => { throw new Error('no server running'); };
    assert.throws(() => screen.readFrame('gone'), /no server running/);
  });
});
