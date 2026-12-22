# QA browser tooling (`scripts/qa-browser-helper.js`)

A lightweight, repo-contained headless-Chrome helper for `TC-Lane-QA`, built for #3761.

## Why this exists

Two gaps were observed live, across `v6.8.15`–`v6.8.18` Gate 4 QA:

1. **`claude-in-chrome`'s `resize_window` caps at 500px and never changes
   `window.innerWidth`** (it stayed `1920` regardless of the requested size). A
   `<=390px` mobile-breakpoint check (#3788, #3721, #3801) was never actually
   exercised under those conditions — only the outer window frame shrank, never
   what the page itself observes.
2. **The `claude-in-chrome` extension disconnected mid-operation twice**
   (`v6815-gate4-smoke-qa.md`, `v6815-gate4-r2-ttyd-qa.md`), each time leaving
   2–3 QA-created tabs unreachable for Rule #535 cleanup — nothing governing
   those tabs survived the disconnect.

This tool solves both by talking to Chrome directly over the DevTools Protocol
(CDP), with no Playwright or Puppeteer dependency — this repo has no root
`package.json` and none is added for this. The entire transport is two Node
built-ins already used elsewhere in this codebase: `fetch` and the global
`WebSocket` class (`lib/medusa-listener.js` already uses the latter).

## Mobile emulation is genuine, not a resized window

`Emulation.setDeviceMetricsOverride` changes what the **page itself** observes
— `window.innerWidth`/`innerHeight`, `devicePixelRatio`, `matchMedia`
breakpoints, touch capability — not merely the outer window Chrome happens to
be drawn in. Verified live against a real headless Chrome instance during
development:

| | `window.innerWidth` | `devicePixelRatio` | touch | screenshot size |
|---|---|---|---|---|
| default | `756` | `1` | `false` | `756×469` |
| after `open ... --mobile` (this tool) | `375` | `2` | `true` | `750×1624` |

**Important, verified live:** the emulation override does **not** survive the
CDP connection that set it disconnecting — closing that WebSocket resets the
target back to its default viewport. A one-shot CLI command cannot hold a
connection open between separate `node scripts/qa-browser-helper.js ...`
invocations, so every action that needs the emulated viewport (`screenshot`,
and any future per-action command) re-applies the emulation on its **own**
fresh connection, immediately before doing its real work, rather than trusting
an earlier `open --mobile` call to have left it active. `open` only records
the intent (`mobile: true`) in the state file for those later actions to read.

## Deterministic tab lifecycle, independent of any one process's liveness

Every target this tool opens is recorded in a durable state file **the moment
the open succeeds** — never only in memory. `cleanup` re-reads that file fresh
on every invocation and closes each tracked target through Chrome's own HTTP
debugging endpoint (`GET /json/close/<targetId>`), which needs no live
WebSocket and no live launching process — only the Chrome instance itself
still listening on the tracked port. This is exactly the scenario a
`claude-in-chrome` extension disconnect leaves behind: whatever was managing
the tab is gone, but the state file survives it, and a later `cleanup` call
(from a completely fresh shell, run by anyone) still finds and closes it.

### State file

Fixed path (not a fresh temp file per run — `cleanup` must find what an
earlier, possibly-dead run opened):

```
${QA_BROWSER_HELPER_STATE:-$TMPDIR/tc-qa-browser-helper-state.json}
```

Shape:

```json
{
  "instances": [{ "port": 9222, "pid": 4242, "startedAt": "...", "headless": true, "userDataDir": "/tmp/tc-qa-browser-profile-XXXXXX" }],
  "targets": [{ "port": 9222, "targetId": "ABC123", "label": "my-check", "mobile": true, "createdAt": "..." }]
}
```

A corrupt or missing state file reads as empty rather than throwing — `cleanup`
is the command most likely to run after something else already went wrong, and
it must never itself crash on that.

## CLI

```
node scripts/qa-browser-helper.js launch [--port <n>] [--headful]
node scripts/qa-browser-helper.js open <url> [--mobile] [--label <text>] [--port <n>]
node scripts/qa-browser-helper.js screenshot <targetId> --out <path>
node scripts/qa-browser-helper.js list
node scripts/qa-browser-helper.js close <targetId>
node scripts/qa-browser-helper.js cleanup
node scripts/qa-browser-helper.js shutdown --port <n>
```

### A typical mobile-breakpoint check

```sh
node scripts/qa-browser-helper.js open "https://cursatory.tail123678.ts.net:8443/" --mobile --label "v6-shell-390px-check"
# -> {"port":9222,"targetId":"ABC123","webSocketDebuggerUrl":"..."}

node scripts/qa-browser-helper.js screenshot ABC123 --out /tmp/mobile-check.png
# -> genuine 375x812 @2x screenshot: 750x1624 PNG

node scripts/qa-browser-helper.js cleanup
# -> closes ABC123 (and anything else tracked), Rule #535-clean
```

`open` reuses the most recently launched instance if one is tracked and no
`--port` is given, or launches a fresh headless instance automatically if
none is. `shutdown --port <n>` kills the Chrome process itself and removes
its scratch profile directory — `cleanup` alone only closes targets, it never
kills the browser process.

### Chrome binary resolution

Checked in order: `QA_BROWSER_HELPER_CHROME_BIN` (explicit override) → the
macOS `Google Chrome.app` bundle → `google-chrome-stable` / `google-chrome` /
`chromium-browser` / `chromium` on `PATH`. A container with no browser
installed fails with a clear `QA_BROWSER_HELPER_NO_CHROME` error naming the
env var to set, rather than an opaque `spawn ENOENT`.

## What this tool deliberately does not do

- It does not replace `claude-in-chrome` for interactive, operator-visible QA
  sessions — it is a separate, scriptable path for the two gaps above
  specifically: genuine device emulation and crash-proof cleanup.
- It never touches the operator's real Chrome profile — every launch gets its
  own throwaway `--user-data-dir`.
- It does not manage multiple concurrent Chrome instances gracefully beyond
  what the state file already tracks; a QA flow needing more than one
  concurrent instance should pass explicit `--port` values throughout.
