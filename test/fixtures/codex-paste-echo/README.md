# Codex paste-echo fixtures (#3883)

Pane rows for `tcV6ExtractLiveTurns`, the chat's terminal reader in
`public/v6-shell.js`. They are read by `test/v6-b1-shell-11.test.js`.

Each `.txt` is one pane read, one row per line, as `tmux capture-pane -p` prints
it. The server trims a capture before the chat gets it (`_exec` in
`lib/tmux.js`), and the tests trim these files the same way. Blank rows at the
top of a pane never reach the reader, so no case may depend on one.

A `.known.json` beside a fixture is the `knownUserTexts` argument: the
operator's message as the chat recorded it.

## The real pane, with its words replaced

`ta-pm-codex-pane-200x49.txt` is a live Codex pane of 200 columns by 49 rows,
captured on 2026-12-24 without `-J`, so every row is a drawn row. Its shape is
real: every glyph, indent, blank row, row width and punctuation mark is where
Codex drew it. Its words are not. In every row of prose, each letter and digit
was replaced with placeholder text of the same length and character class.

These parts keep their own text, because the reader looks for it:

- the first row, which is TangleClaw's switchboard notice
- the `▸ Worked for …` row, the rule lines, the composer, the status bar and the footer
- the labels `Attached: `, `▸ 6 tool calls · Ran`, `↳ Recap: ` and `https://`

Lines 7 to 10 are the case under test: a prompt of two rows, a blank row and an
indented `Attached:` row. Before #3883 the `Attached:` row was read as the
assistant's.

## The reconstructed panes

These are not captures. Codex draws on the alternate screen, which keeps no
scrollback, and no pane with a multi-paragraph paste was available to read.
Their shape follows the real pane above, the captures in `../codex-panes` and
the way Codex 0.178.0 draws a prompt: the first paragraph on the `›` row, every
later row indented by two, a blank row between paragraphs, bold text without its
asterisks, and an earlier row above the prompt with two blank rows between. The
message and the reply are invented.

| Files | What they hold |
|---|---|
| `multiparagraph-paste-midturn.txt`, `multiparagraph-paste-replied.txt`, `multiparagraph-paste.known.json` | An eight-paragraph paste while Codex works on it, and after the reply. The reply has an indented second row and indented `• ` bullets of its own. |
| `short-first-row.txt` | The same with a short first row, `› Hi team,`. |
| `claude-multiparagraph-paste.txt`, `claude-multiparagraph-paste.known.json` | Claude Code's shape of the paste: a `❯` row and a `⏺` reply. It pins that Claude's reading did not change. |

The hashtag line is 216 characters in the recorded text, wider than the pane,
and its row is cut at column 200 with a `…`. Codex 0.178.0 wraps a long row
instead of cutting it. The cut row stands for any row that no longer matches the
recorded text.
