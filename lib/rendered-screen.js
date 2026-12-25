'use strict';

/**
 * Rendered virtual screen (#3547): CLI gate classification over what the pane
 * SHOWS, not over everything it has ever scrolled past.
 *
 * The chat's gate reader (`public/v6-shell.js#extractCliGates`) is handed the
 * deep peek tail — up to 2,000 lines of scrollback — and bounds itself to the
 * last six non-blank lines. That bound is a heuristic over history: an
 * assistant reply that QUOTES a dialog ("❯ 1. Yes") right above an idle
 * composer still sits inside those six lines, and prose that happens to end
 * in the words a permission prompt uses reads the same as the prompt (#3546
 * hardened the regexes; this module changes what they are run over).
 *
 * A frame here is the VISIBLE pane: its rows from the top, the cursor, the
 * height — the same read `lib/tmux.js#visiblePane` makes for the launch gate.
 * `analyze` first locates the engine's composer row (its empty-prompt
 * signature from the wake profile, a boxed glyph row, or the row under the
 * cursor). With no dialog signal below the composer the pane is AT the
 * composer: everything above it is reply content, and nothing is handed to a
 * gate classifier (`rows: []`). Otherwise the active prompt region is the
 * bottom block of the screen, never reaching above the composer, and the gate
 * is read there with the shell's own regex contract. A `RenderedScreenBuffer`
 * keeps the previous frame so a caller can see which rows were cleared and
 * how many frames a gate has been standing.
 *
 * Pure: `analyze`, `classifyGate` and the buffer touch no process. `readFrame`
 * is the one tmux reader, through injectable seams, and the only thing that
 * can throw.
 */

const { execSync } = require('node:child_process');

/** ANSI escape sequences and carriage returns, stripped the way `lib/medusa-wake.js` strips them. */
const ANSI_RE = /\u001b\[[0-9;:?]*[ -/]*[@-~]|\u001b[()][AB0-2]|\r/g;

/** A composer box rule or border row (`public/v6-shell.js`'s own `COMPOSER_RULE`). */
const RULE_RE = /^[╭╮╰╯│─━┌┐└┘├┤═║╔╗╚╝\s]+$|^[─━═]{3,}/;
/** A row led by a prompt or selector glyph, optionally inside a box border. */
const GLYPH_ROW_RE = /^\s*│?\s*[❯›>]/;
/** A glyph row carrying text after the glyph (a selected dialog row, or a composer with a draft). */
const GLYPH_TEXT_ROW_RE = /^\s*│?\s*[❯›>][\u00a0 ]+\S/;
/** An empty composer row for an engine whose wake profile is not known: the glyph alone, boxed or not. */
const EMPTY_PROMPT_RE = /^\s*│?\s*[❯›>][\u00a0 ]?\s*│?\s*$/;
/** A numbered option row of a dialog (`1. Yes`, `❯ 2. No`, `› 3) Quit`). */
const OPTION_ROW_RE = /^\s*(?:[❯›>●]\s*)?\d{1,2}[.)]\s+\S/;
/** A dialog's key hint row, as Claude Code, Codex and Antigravity draw one. */
const DIALOG_HINT_RE = /enter to confirm|esc to cancel|press enter to confirm|↑\/↓\s*Navigate|enter to select/i;
/** A row that asks something. */
const QUESTION_ROW_RE = /\?\s*$/;

/**
 * The gate regexes. The first five are `public/v6-shell.js`'s own
 * (`CLI_GATE_TRUST`, `TRUST_ACCEPT_ROW`, `TRUST_REFUSE_ROW`,
 * `CLI_GATE_PERMISSION_PHRASE`, `CLI_GATE_PERMISSION_YN_SUFFIX`,
 * `CLI_GATE_SELECTOR`), widened where a real capture the suite already holds
 * needs it: Codex's trust prompt runs on past its question mark ("Trust this
 * folder? Codex can read, edit, …"), its approval asks "Would you like to run
 * the following command?", Antigravity asks "Apply this change?", and Codex's
 * first trust option is "Trust and continue".
 */
const CLI_GATE_TRUST = /^(?:do you trust|trust) the (?:files in this folder|contents of this (?:folder|directory|project))\??\s*$|^trust this (?:folder|directory)\??(?:\s|$)/i;
const TRUST_ACCEPT_ROW = /^([❯›>])?\s*Yes, I trust this folder$/;
const TRUST_REFUSE_ROW = /^([❯›>])?\s*No, exit$/;
const CLI_GATE_PERMISSION_PHRASE = /^(?:Do you want to (?:proceed|make this edit|run this command|allow)|Allow (?:once|always|this)|Run command|Apply changes|Apply this change|Would you like to run the following command)\??\s*$/i;
const CLI_GATE_PERMISSION_YN_SUFFIX = /\((?:y\/n|Y\/n|y\/N|yes\/no)\)\s*$/i;
const CLI_GATE_SELECTOR = /[❯›>●]\s*1\.\s+(?:Yes|Allow|Proceed|Trust)/;
/** A dialog's glyph-marked option row without a number, as Antigravity draws its confirmation ("> Yes" over "  No"). */
const GLYPH_OPTION_ROW = /^[❯›>●]\s*(?:Yes|No|Allow|Proceed|Trust)\b/;
/** How many non-blank rows of the active region a gate must appear within (the shell's `CLI_GATE_SCAN_LINES`). */
const SCAN_ROWS = 6;
/** How far a permission phrase may sit from its corroborating selector row (the shell's `CLI_GATE_CORROBORATION_SPAN`). */
const CORROBORATION_SPAN = 2;

/**
 * Strip ANSI escape sequences and carriage returns from one row.
 * @param {*} row
 * @returns {string}
 */
function strip(row) {
  return String(row == null ? '' : row).replace(ANSI_RE, '');
}

/**
 * @param {string} row - A plain row.
 * @returns {boolean} Whether the row holds no visible text.
 */
function isBlank(row) {
  return !/\S/.test(row);
}

/**
 * Whether a plain row is something a dialog draws: an option row, a selector,
 * a key hint, a trust or permission phrase, a question, or a glyph row that
 * carries text (a selected option; a composer never has one BELOW it).
 * @param {string} row - A plain row.
 * @returns {boolean}
 */
function isDialogSignal(row) {
  const t = row.trim();
  if (!t) return false;
  return OPTION_ROW_RE.test(t) || CLI_GATE_SELECTOR.test(t) || DIALOG_HINT_RE.test(t)
    || CLI_GATE_TRUST.test(t) || CLI_GATE_PERMISSION_PHRASE.test(t) || CLI_GATE_PERMISSION_YN_SUFFIX.test(t)
    || TRUST_ACCEPT_ROW.test(t) || TRUST_REFUSE_ROW.test(t) || QUESTION_ROW_RE.test(t) || GLYPH_TEXT_ROW_RE.test(row);
}

/**
 * The engine's composer row, searched from the bottom of the screen up: the
 * lowest row that matches the wake profile's empty-prompt signature (or the
 * generic one when no profile is known), a glyph row drawn directly under a
 * box rule (a boxed composer holding a draft), or a glyph row the cursor sits
 * on that is not a numbered option. A glyph row with text and none of those
 * is a dialog's selected row, never the composer.
 * @param {string[]} rows - Plain rows, top first.
 * @param {number} bottom - Index of the last non-blank row.
 * @param {{y: number, visible?: (boolean|null)}|null} cursor - The cursor, when the frame carries one; a hidden one names nothing.
 * @param {{promptRe?: RegExp}|null} profile - The engine's wake profile (`lib/medusa-wake.js#ENGINE_WAKE_PROFILES`), or null.
 * @returns {number|null} The row index, or null when no composer is on screen.
 */
function locateComposer(rows, bottom, cursor, profile) {
  const promptRe = profile && profile.promptRe instanceof RegExp ? profile.promptRe : EMPTY_PROMPT_RE;
  for (let i = bottom; i >= 0; i--) {
    const row = rows[i];
    if (isBlank(row)) continue;
    if (promptRe.test(row) || EMPTY_PROMPT_RE.test(row)) return i;
    if (!GLYPH_ROW_RE.test(row) || OPTION_ROW_RE.test(row.trim())) continue;
    if (i > 0 && RULE_RE.test(rows[i - 1]) && !isBlank(rows[i - 1])) return i;
    if (cursor && cursor.visible !== false && cursor.y === i) return i;
  }
  return null;
}

/**
 * The start index of the bottom block: walking up from `bottom`, the last
 * `SCAN_ROWS` non-blank rows, never reaching `floor` or above it.
 * @param {string[]} rows - Plain rows.
 * @param {number} bottom - Index of the last non-blank row.
 * @param {number} floor - The row the block must stay below (exclusive); -1 for none.
 * @returns {number}
 */
function blockStart(rows, bottom, floor) {
  let seen = 0;
  let start = bottom;
  for (let i = bottom; i > floor; i--) {
    if (!isBlank(rows[i])) {
      seen += 1;
      start = i;
      if (seen >= SCAN_ROWS) break;
    }
  }
  return start;
}

/**
 * The numbered options a dialog block draws, in order, as `{key, label}`.
 * @param {string[]} rows - Plain rows of the active region.
 * @returns {Array<{key: string, label: string}>}
 */
function numberedOptions(rows) {
  const options = [];
  for (const row of rows) {
    const m = /^\s*(?:[❯›>●]\s*)?(\d{1,2})[.)]\s+(.+?)\s*$/.exec(row);
    if (m) options.push({ key: m[1], label: m[2] });
  }
  return options;
}

/**
 * The CLI gate an active region shows, by the shell's own regex contract: a
 * trust dialog (its accept and refuse rows adjacent with exactly one cursor,
 * or its phrase with a numbered selector within reach), a permission prompt
 * (a `(y/n)` suffix on its own, or the phrase corroborated by a selector or
 * a glyph-marked option row within reach), or a numbered selector menu on
 * its own. Over the last `SCAN_ROWS` non-blank rows, nearest the bottom
 * first — but the permission PHRASE is looked for before any selector, so a
 * dialog's own question is the gate's text rather than its first option (the
 * shell takes whichever it meets first; the rows it is handed are the same).
 * @param {string[]} rows - Plain rows of the active region, top first.
 * @returns {{kind: ('trust'|'permission'|'selector'), text: string, options: Array<{key: string, label: string}>}|null}
 */
function classifyGate(rows) {
  const recent = rows.map((r) => r.trim()).filter(Boolean).slice(-SCAN_ROWS);
  const yes = recent.findIndex((l) => TRUST_ACCEPT_ROW.test(l));
  const no = recent.findIndex((l) => TRUST_REFUSE_ROW.test(l));
  const askedAt = recent.findIndex((l) => CLI_GATE_TRUST.test(l));
  if (yes !== -1 && no !== -1 && Math.abs(yes - no) === 1) {
    const onYes = Boolean(TRUST_ACCEPT_ROW.exec(recent[yes])[1]);
    const onNo = Boolean(TRUST_REFUSE_ROW.exec(recent[no])[1]);
    if (onYes !== onNo) {
      return {
        kind: 'trust', text: askedAt === -1 ? 'Do you trust this folder?' : recent[askedAt],
        options: [{ key: 'y', label: 'Yes, trust this folder' }, { key: 'n', label: 'No, exit' }]
      };
    }
  }
  if (askedAt !== -1 && recent.some((l, i) => Math.abs(i - askedAt) <= CORROBORATION_SPAN && CLI_GATE_SELECTOR.test(l))) {
    return { kind: 'trust', text: recent[askedAt], options: numberedOptions(recent) };
  }
  const nearest = recent.slice().reverse();
  const corroborated = (i) => nearest.some((other, j) => j !== i && Math.abs(j - i) <= CORROBORATION_SPAN
    && (CLI_GATE_SELECTOR.test(other) || GLYPH_OPTION_ROW.test(other)));
  for (let i = 0; i < nearest.length; i++) {
    const line = nearest[i];
    if (CLI_GATE_PERMISSION_YN_SUFFIX.test(line) || (CLI_GATE_PERMISSION_PHRASE.test(line) && corroborated(i))) {
      return { kind: 'permission', text: line, options: numberedOptions(recent) };
    }
  }
  const selector = nearest.find((line) => CLI_GATE_SELECTOR.test(line));
  return selector ? { kind: 'selector', text: selector, options: numberedOptions(recent) } : null;
}

/**
 * Read one frame: where the composer is, whether the pane is at it, the
 * active prompt region below it (or the bottom block when there is none), and
 * the gate that region shows.
 * @param {{rows: string[], cursor?: {x: number, y: number, visible: (boolean|null)}|null, alternateScreen?: boolean}} frame
 *   The visible pane: every row from the top (styling allowed; it is stripped), the cursor when known.
 * @param {{profile?: {promptRe?: RegExp}|null}} [opts] - The engine's wake profile, for its composer signature.
 * @returns {{atComposer: boolean, composerRow: (number|null), rows: string[],
 *   gate: ({kind: string, text: string, options: Array<{key: string, label: string}>}|null),
 *   bottom: number, reason: (string|null)}} `rows` are the plain rows of the active region, `[]` at the composer.
 */
function analyze(frame, opts = {}) {
  const raw = frame && Array.isArray(frame.rows) ? frame.rows : [];
  const rows = raw.map(strip);
  const cursor = frame && frame.cursor && Number.isInteger(frame.cursor.y) ? frame.cursor : null;
  let bottom = rows.length - 1;
  while (bottom >= 0 && isBlank(rows[bottom])) bottom--;
  if (bottom < 0) return { atComposer: false, composerRow: null, rows: [], gate: null, bottom: -1, reason: 'blank-screen' };
  const composerRow = locateComposer(rows, bottom, cursor, opts.profile || null);
  if (composerRow !== null) {
    const below = rows.slice(composerRow + 1, bottom + 1);
    // A hidden cursor is a dialog's (an engine hides it while a menu is up);
    // a composer always shows one. `null` (not known) decides nothing.
    const cursorHidden = cursor && cursor.visible === false;
    if (!below.some(isDialogSignal) && !cursorHidden) {
      return { atComposer: true, composerRow, rows: [], gate: null, bottom, reason: null };
    }
  }
  const start = blockStart(rows, bottom, composerRow === null ? -1 : composerRow);
  const active = rows.slice(start, bottom + 1);
  return { atComposer: false, composerRow, rows: active, gate: classifyGate(active), bottom, reason: null };
}

/**
 * The previous frame kept beside the current one, so a caller sees what
 * changed: rows that went blank (cleared), rows whose text changed, and how
 * many consecutive frames the same gate has stood.
 */
class RenderedScreenBuffer {
  constructor() {
    /** @type {string[]|null} */
    this.rows = null;
    this.frames = 0;
    this.gateFrames = 0;
    this.gateText = null;
  }

  /**
   * Take one frame and return its analysis with the frame-to-frame deltas.
   * @param {object} frame - As {@link analyze} takes it.
   * @param {object} [opts] - As {@link analyze} takes it.
   * @returns {{screen: ReturnType<typeof analyze>, clearedRows: number[], changedRows: number[], frames: number, gateFrames: number}}
   */
  apply(frame, opts = {}) {
    const screen = analyze(frame, opts);
    const rows = (frame && Array.isArray(frame.rows) ? frame.rows : []).map(strip);
    const prev = this.rows || [];
    const clearedRows = [];
    const changedRows = [];
    const n = Math.max(rows.length, prev.length);
    for (let i = 0; i < n; i++) {
      const was = prev[i] == null ? '' : prev[i];
      const now = rows[i] == null ? '' : rows[i];
      if (was === now) continue;
      changedRows.push(i);
      if (!isBlank(was) && isBlank(now)) clearedRows.push(i);
    }
    this.rows = rows;
    this.frames += 1;
    const text = screen.gate ? `${screen.gate.kind}\u0000${screen.gate.text}` : null;
    this.gateFrames = text !== null && text === this.gateText ? this.gateFrames + 1 : (text === null ? 0 : 1);
    this.gateText = text;
    return { screen, clearedRows, changedRows, frames: this.frames, gateFrames: this.gateFrames };
  }
}

/**
 * Split tmux's two answers into a frame, refusing one that does not line up
 * row for row with the pane's own height (the same contract as
 * `lib/tmux.js#_parseVisiblePane`: never padded, never cut).
 * @param {string} meta - `#{pane_height},#{cursor_x},#{cursor_y},#{cursor_flag}` as tmux printed it.
 * @param {string} captured - `capture-pane -p` output, untrimmed.
 * @param {boolean} alternateScreen - Whether the pane is on its alternate screen.
 * @returns {{rows: string[], height: number, cursor: {x: number, y: number, visible: (boolean|null)}, alternateScreen: boolean}}
 * @throws {Error} When the fields are not whole numbers or the rows do not number the height.
 */
function _parseFrame(meta, captured, alternateScreen) {
  const fields = String(meta).trim().split(',');
  const [h, cx, cy] = fields.slice(0, 3).map((f) => (/^\d+$/.test(f) ? Number(f) : NaN));
  if (!Number.isInteger(h) || !Number.isInteger(cx) || !Number.isInteger(cy)) {
    throw new Error('tmux did not report the pane height and cursor');
  }
  const flag = String(fields[3] == null ? '' : fields[3]).trim();
  const visible = flag === '1' ? true : (flag === '0' ? false : null);
  const all = String(captured).split('\n');
  // tmux ends the capture with a newline, so the split leaves one empty tail.
  const rows = all.length && all[all.length - 1] === '' ? all.slice(0, -1) : all;
  if (rows.length !== h || cy < 0 || cy >= h) throw new Error('tmux did not return the visible pane row for row');
  return { rows, height: h, cursor: { x: cx, y: cy, visible }, alternateScreen: Boolean(alternateScreen) };
}

/** Injectable seams: the untrimmed exec, and tmux's own target and socket resolution. */
const _internal = {
  /**
   * Run one tmux command and return its stdout UNTRIMMED: a trimmed capture
   * has lost its leading and trailing blank rows, and with them the row
   * indexes the cursor is counted in.
   * @param {string} command
   * @returns {string}
   */
  exec(command) {
    const env = { ...process.env };
    delete env.TMUX;
    return execSync(command, { timeout: 5000, encoding: 'utf8', env });
  },
  /**
   * @param {string} session - Session name.
   * @returns {{socketFlag: string, altScreen: boolean}} Where the pane really is (TCC socket or default) and whether it is on its alternate screen.
   */
  resolveTarget(session) {
    return require('./tmux')._resolveCapturePaneTarget(session);
  },
  /**
   * @param {string} session - Session name.
   * @returns {string} The escaped `=name:` target.
   */
  target(session) {
    return require('./tmux')._escapeArg(`=${String(session)}:`);
  }
};

/**
 * Read the visible pane of a session as one frame: height and cursor from
 * `display-message`, then the visible rows from `capture-pane -p` (no range
 * flags: the visible pane only, never scrollback). Two commands, so a redraw
 * between them can misalign cursor and rows by one; a caller that must not be
 * fooled reads twice, as the launch gate does.
 * @param {string} session - tmux session name.
 * @returns {{rows: string[], height: number, cursor: {x: number, y: number, visible: (boolean|null)}, alternateScreen: boolean}}
 * @throws {Error} When tmux cannot be asked, the session is gone, or the answer does not line up.
 */
function readFrame(session) {
  const { socketFlag, altScreen } = _internal.resolveTarget(session);
  const target = _internal.target(session);
  const flag = socketFlag ? `${socketFlag}` : '';
  const meta = _internal.exec(`tmux ${flag}display-message -p -t ${target} '#{pane_height},#{cursor_x},#{cursor_y},#{cursor_flag}'`);
  const captured = _internal.exec(`tmux ${flag}capture-pane -p -t ${target}`);
  return _parseFrame(meta, captured, altScreen);
}

module.exports = {
  analyze,
  classifyGate,
  RenderedScreenBuffer,
  readFrame,
  SCAN_ROWS,
  _parseFrame,
  _internal
};
