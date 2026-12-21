'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Codex's startup screens as one visible-pane read gives them: the pane's
 * height, the cursor's column and row, and every visible row from the top,
 * blank rows included, so a row's index IS its position on the pane. Taken
 * from the same live samples as `_codex-startup-fixtures.js` (codex-cli
 * 0.156.1, private tmux server, 2026-10-07). The row under the cursor keeps its
 * styling, as the read returns it; the others were captured unstyled. Trailing
 * spaces on each row are the only thing removed.
 *
 * `composerOperatorStatus` is a usable composer under a status line that
 * includes the run-state item (`· Ready ·`).
 *
 * `composerWarningStatus` is a usable composer whose status row ends
 * `⚠ 1 warning · f2 to view`, which Codex appends in a folder that holds its
 * own `.codex/` config. Its rows are a later read than the others: a signed-in
 * codex-cli 0.156.1 session on a scratch server, 2026-10-11, from the header
 * box down. That read kept no cursor position and no pane height, so those
 * three numbers are set here, not measured: the cursor where an empty composer
 * holds it, and the height the other panes have.
 *
 * `composerDefaultStatusSignedIn`, `composerCustomStatus` and
 * `composerSingleItemStatus` are one signed-in codex-cli 0.156.1 home on
 * 2026-10-12 (throwaway CODEX_HOME, private tmux server, a 100 by 30 pane, no
 * turn sent), read whole with the cursor: Codex's default status line, which
 * carries no run-state item; `tui.status_line = ["model", "reasoning",
 * "project-name"]`, three items and none of them `Ready`; and
 * `tui.status_line = ["model"]`, a single item, which has no separator.
 *
 * @type {Readonly<Record<string, {height: number, x: number, y: number, rows: string[]}>>}
 */
const CODEX_VISIBLE_PANES = Object.freeze({
  trustPrompt: Object.freeze({
    height: 45,
    x: 27,
    y: 10,
    rows: Object.freeze([
      "",
      "  Folder access",
      "  /private/tmp/b4cs-gKx6QN",
      "",
      "  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a",
      "  model request. Continue only if you trust these files. Your trust decision will be saved.",
      "",
      "› 1. Trust and continue",
      "  2. Quit",
      "",
      "  \u001b[1menter\u001b[0;2m continue · \u001b[0;1mesc\u001b[0;2m quit\u001b[0m",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  updatePrompt: Object.freeze({
    height: 45,
    x: 27,
    y: 8,
    rows: Object.freeze([
      "",
      "  Update available · 0.156.1 → 0.161.0",
      "  Release notes: https://github.com/openai/codex/releases/latest",
      "",
      "› 1. Update now (runs `npm install -g @openai/codex`)",
      "  2. Skip",
      "  3. Skip until next version",
      "",
      "  \u001b[1menter\u001b[0;2m continue · \u001b[0;1mesc\u001b[0;2m skip\u001b[0m",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  openingScreen: Object.freeze({
    height: 45,
    x: 2,
    y: 8,
    rows: Object.freeze([
      "╭───────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)            │",
      "│                                       │",
      "│ model:     loading   /model to change │",
      "│ directory: /private/tmp/b4cs-gKx6QN   │",
      "╰───────────────────────────────────────╯",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  composerAfterUpdateSkipped: Object.freeze({
    height: 45,
    x: 2,
    y: 24,
    rows: Object.freeze([
      "╭─────────────────────────────────────────────────╮",
      "│ ✨ Update available! 0.156.1 -> 0.161.0         │",
      "│ Run npm install -g @openai/codex to update.     │",
      "│                                                 │",
      "│ See full release notes:                         │",
      "│ https://github.com/openai/codex/releases/latest │",
      "╰─────────────────────────────────────────────────╯",
      "",
      "╭───────────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)                │",
      "│                                           │",
      "│ model:     GPT-6-Astra   /model to change │",
      "│ directory: /private/tmp/b4cs-bBT6Y6       │",
      "╰───────────────────────────────────────────╯",
      "",
      "  To get started, describe a task or try one of these commands:",
      "",
      "  /init - create an AGENTS.md file with instructions for Codex",
      "  /status - show current session configuration",
      "  /permissions - choose what Codex is allowed to do",
      "  /model - choose what model and reasoning effort to use",
      "  /review - review any changes and find issues",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "  GPT-6-Astra default · /private/tmp/b4cs-bBT6Y6",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  composer: Object.freeze({
    height: 45,
    x: 2,
    y: 10,
    rows: Object.freeze([
      "╭───────────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)                │",
      "│                                           │",
      "│ model:     GPT-6-Astra   /model to change │",
      "│ directory: /private/tmp/b4cs-8d6DW4       │",
      "╰───────────────────────────────────────────╯",
      "",
      "  Tip: New Build faster with the Desktop app. Run 'codex app' or visit https://chatgpt.com/codex?app-landing-page=true",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "  GPT-6-Astra default · /private/tmp/b4cs-8d6DW4",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  composerOperatorStatus: Object.freeze({
    height: 45,
    x: 2,
    y: 11,
    rows: Object.freeze([
      "╭─────────────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)                  │",
      "│                                             │",
      "│ model:       GPT-6-Astra   /model to change │",
      "│ directory:   /private/tmp/b4cs-AJrg1N       │",
      "│ permissions: YOLO mode                      │",
      "╰─────────────────────────────────────────────╯",
      "",
      "  Tip: New Build faster with the Desktop app. Run 'codex app' or visit https://chatgpt.com/codex?app-landing-page=true",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "  GPT-6-Astra default · Ready · never · Context 100% left",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  composerWarningStatus: Object.freeze({
    height: 45,
    x: 2,
    y: 16,
    rows: Object.freeze([
      "╭─────────────────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)                      │",
      "│                                                 │",
      "│ model:     GPT-6-Astra   /model to change       │",
      "│ directory: /private/tmp/…/projects/probe-config │",
      "╰─────────────────────────────────────────────────╯",
      "",
      "  To get started, describe a task or try one of these commands:",
      "",
      "  /init - create an AGENTS.md file with instructions for Codex",
      "  /status - show current session configuration",
      "  /permissions - choose what Codex is allowed to do",
      "  /model - choose what model and reasoning effort to use",
      "  /review - review any changes and find issues",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "  GPT-6-Astra default · /private/tmp/tcb2186.uWGVKd/…  ⚠ 1 warning · f2 to view",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  composerDefaultStatusSignedIn: Object.freeze({
    height: 30,
    x: 2,
    y: 10,
    rows: Object.freeze([
      "╭──────────────────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)                       │",
      "│                                                  │",
      "│ model:     GPT-6-Astra   /model to change        │",
      "│ directory: /private/tmp/…/projects/probe-trusted │",
      "╰──────────────────────────────────────────────────╯",
      "",
      "  Tip: New Use /fast to enable our fastest inference with increased plan usage.",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "  GPT-6-Astra default · /private/tmp/tcb2059.ZnQN4V/projects/probe-trusted",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  composerCustomStatus: Object.freeze({
    height: 30,
    x: 2,
    y: 10,
    rows: Object.freeze([
      "╭──────────────────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)                       │",
      "│                                                  │",
      "│ model:     GPT-6-Astra   /model to change        │",
      "│ directory: /private/tmp/…/projects/probe-trusted │",
      "╰──────────────────────────────────────────────────╯",
      "",
      "  Tip: Try the Desktop app. Run 'codex app' or visit https://chatgpt.com/codex?app-landing-page=true",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "  GPT-6-Astra · default · probe-trusted",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),
  composerSingleItemStatus: Object.freeze({
    height: 30,
    x: 2,
    y: 10,
    rows: Object.freeze([
      "╭──────────────────────────────────────────────────╮",
      "│ >_ OpenAI Codex (v0.156.1)                       │",
      "│                                                  │",
      "│ model:     GPT-6-Astra   /model to change        │",
      "│ directory: /private/tmp/…/projects/probe-trusted │",
      "╰──────────────────────────────────────────────────╯",
      "",
      "  Tip: Try the Desktop app. Run 'codex app' or visit https://chatgpt.com/codex?app-landing-page=true",
      "",
      "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "",
      "  GPT-6-Astra",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      ""
    ])
  }),

  // #3776: codex-cli 0.178.0's own rest screen, live-captured (throwaway
  // CODEX_HOME, private tmux server, 2026-12-21) — no boxed header, a
  // U+2500 border row, one status row naming the model/effort/usage, then
  // the exact declared footer, matching `restRows['0.178.0']` in
  // data/engines/codex.json. Unlike every other fixture here, this
  // version's `_statusRowPattern` requires the launch thread's own model
  // (passed via the mock `thread/read`'s `model` field in the test), so
  // the status row below is written for the model literal `gpt-6.3-astra`.
  composer178: Object.freeze({
    height: 45,
    x: 2,
    y: 10,
    rows: Object.freeze([
      "", "", "", "", "", "", "", "", "", "",
      "\u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
      "────────────────────────────────────────────────────────────────────────────────────────────────",
      "  gpt-6.3-astra medium · Ready · never · Context 100% left · weekly 86% left",
      "  ← for agents · ? for shortcuts",
      "", "", "", "", "", "", "", "", "", "",
      "", "", "", "", "", "", "", "", "", "",
      "", "", "", "", "", "", "", "", "", "",
      ""
    ])
  })
});

/** The Codex versions whose screens were captured over the launch path TangleClaw uses. */
const CODEX_CHANNEL_VERSIONS = Object.freeze(['0.161.0', '0.162.0']);

/**
 * One version's captures over the `--remote` channel, from its own file under
 * `test/fixtures/codex-panes/`: signed-in codex-cli of exactly that version,
 * one `codex app-server` per launch with the pane's TUI attached to it, a
 * throwaway CODEX_HOME and a private tmux server, 2026-10-12. Nothing here is
 * shared between the two versions or copied from one to the other.
 *
 * `panes` are whole visible reads with the cursor, in the shape
 * `CODEX_VISIBLE_PANES` has. `lines` are the same reads as plain rows, as the
 * wake's pane read returns them. `turnFrames` are frames of one real turn:
 * two consecutive frames while its answer streamed, and on 0.162.0 the one
 * frame that drew the status row with no footer. `threads` are whole
 * `thread/read` answers (and one `thread/started` notification) of the
 * launch's own thread and of the title helper Codex starts after a first
 * turn, with ids and paths replaced.
 *
 * The 0.161.0 file also holds an older set under `panes`, taken from a plain
 * launch on the shared daemon. That is another launch path, with another
 * footer row, and is not returned here.
 * @param {string} version - Exact codex-cli version.
 * @returns {Readonly<{version: string, panes: object, lines: object, turnFrames: object, threads: object}>}
 */
function loadChannelFixtures(version) {
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-panes', `codex-${version}.json`), 'utf8'));
  const captured = file.channelPanes || file.panes;
  const panes = {};
  const lines = {};
  for (const [name, pane] of Object.entries(captured)) {
    panes[name] = Object.freeze({ ...pane.visible, rows: Object.freeze([...pane.visible.rows]) });
    lines[name] = Object.freeze([...pane.lines]);
  }
  const turnFrames = {};
  for (const [name, pane] of Object.entries(file.turnFrames)) {
    turnFrames[name] = Object.freeze({ ...pane.visible, rows: Object.freeze([...pane.visible.rows]), lines: Object.freeze([...pane.lines]) });
  }
  return Object.freeze({ version: file.cliVersion, panes: Object.freeze(panes), lines: Object.freeze(lines), turnFrames: Object.freeze(turnFrames), threads: file.threads });
}

/** @type {Readonly<Record<string, ReturnType<typeof loadChannelFixtures>>>} */
const CODEX_CHANNEL_FIXTURES = Object.freeze(Object.fromEntries(CODEX_CHANNEL_VERSIONS.map((version) => [version, loadChannelFixtures(version)])));

module.exports = { CODEX_VISIBLE_PANES, CODEX_CHANNEL_VERSIONS, CODEX_CHANNEL_FIXTURES };
