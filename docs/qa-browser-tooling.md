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

**No command ever leaves a tab's emulation actively applied between separate
CLI invocations — not even `open` itself.** `Emulation.setDeviceMetricsOverride`
is scoped to the CDP connection that set it: the moment that WebSocket
disconnects, Chrome reverts the target to its default viewport, verified live.
A one-shot CLI command cannot hold a connection open past its own exit, so
this is true of every command here, including `open`. What `open --mobile`
actually does, and in this order, on the ONE connection it holds open for its
own duration:

1. Create the target **blank** (`about:blank`), never navigating to the real
   `url` yet — `/json/new?<url>` navigates immediately, before this tool could
   ever apply an override, which would leave load-time JS/CSS and any
   server-side UA sniffing seeing desktop characteristics even though a later
   read would report mobile values correctly.
2. Apply the mobile device metrics, touch emulation, and UA override.
3. **Only then** navigate to the real `url`, and wait for `Page.loadEventFired`
   under that same override.
4. Run a bounded probe (`Runtime.evaluate`) confirming the loaded page actually
   reports `innerWidth`/`innerHeight`/`devicePixelRatio`/touch/`matchMedia`
   matching the mobile device — failing loudly (`QA_BROWSER_HELPER_EMULATION_MISMATCH`)
   if it does not. When the server refused the page in plain text, the error is
   `QA_BROWSER_HELPER_PAGE_REFUSED` instead, with the status and the text it sent.
5. Close its connection and exit. The record this leaves behind is just
   `{ mobile: true }` in the state file — an instruction for later commands,
   not an active, still-emulated tab.

Every LATER action against that same target (`screenshot`, and any future
per-action command) reads `mobile: true` from the state file and **re-applies**
the emulation fresh on its own new connection, immediately before doing its
real work — never trusting a prior connection (including `open`'s own) to have
left it active, because none of them do.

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

If closing a target doesn't cleanly succeed (a transient failure, or the
whole Chrome instance already gone), the record is never dropped on the
strength of that failure alone — `cleanup`/`close` independently confirm
absence via `/json/list` (or the owning Chrome process's PID being
confirmed dead) before removing anything. An unconfirmable close is reported
`ambiguous: true` and the record stays, so a tab that might still be open is
never silently forgotten.

**Recovering an untracked target.** A resource that a failed persistence
left genuinely open in Chrome but never recorded here (see compensation,
below) can still be closed directly: `close <targetId> --port <n>` performs
the real network close and confirms absence even with no state record for
that target at all — it does NOT silently report `alreadyGone` just because
this tool never heard of it. Without `--port`, an untracked target ID is
assumed to mean nothing is actually there to close.

### Concurrent invocations are safe

Every command here is a separate CLI invocation, and nothing stops two from
running at once (two parallel `open`s, an `open` racing a `cleanup`). Every
read-modify-write against the state file is guarded by an exclusive,
cross-process lock file (`<state file>.lock`), re-reading state fresh right
before writing rather than trusting a value read earlier in the same call —
an unlocked read-modify-write was verified live to lose up to 6 of 8
concurrently-opened targets' records to a last-writer-wins race before this
was added. A lock older than 10s is treated as abandoned (its holder
crashed without releasing it) and stolen rather than waited out forever;
waiting more than 5s for a live lock fails with `QA_BROWSER_HELPER_LOCK_TIMEOUT`.

Each acquisition writes a unique owner token into the lock file itself, and
releasing it only unlinks the file after confirming it still holds that
exact token — otherwise a real three-party race is possible: a holder that
pauses past the staleness window, has its lock stolen by a second holder,
then resumes with no idea it was stolen from would otherwise unconditionally
erase the SECOND holder's legitimate lock on its own (late) release,
wrongly admitting a third holder concurrently with the second.

If anything between creating a Chrome process/target and durably recording
it fails (a locked-out state write, a readiness timeout), the just-created
process/target is compensated — killed or closed — rather than left behind
as a resource nothing can ever find again, since nothing recorded it.
Compensating a target applies the same confirmed-close rigor `close` itself
does (a non-2xx close response alone is never treated as proof): if
absence genuinely can't be confirmed, the original error is reported with
an explicit, actionable addition naming the target and port to close
manually, rather than silently swallowing the gap. Compensating a
just-spawned Chrome PROCESS is identity-bound the same way `shutdown` is —
it is never signaled unless its own command line still contains the exact
`--user-data-dir` this launch just created, its profile directory is
deleted only after death is actually confirmed (not merely attempted), and
when death or identity can't be confirmed, a durable recovery note is
appended to `<state file>.orphans.log` rather than the information being
silently dropped.

Liveness checks (`kill(pid, 0)`) only ever treat `ESRCH` ("no such
process") as confirmed death. Any other failure — most notably `EPERM`,
meaning the process exists but this tool lacks permission to signal it —
is treated as alive-but-unprovable, never as dead: collapsing the two would
risk deleting a still-live, merely-unsignalable process's files.

**A missing or non-executable Chrome binary never crashes this tool.**
Node's own `child_process.spawn` reports that kind of failure
asynchronously, as an `'error'` event on the spawned process — not as a
thrown exception — and an `EventEmitter` with no listener for that event
turns it into an uncaught exception that kills the whole CLI process,
verified live. `launch` always attaches one, and races the normal
readiness wait against it, so a bad binary is treated as an ordinary
launch failure (compensated, reported with its real error) instead.

Killing a tracked Chrome instance never erases a DIFFERENT, concurrent
instance that happens to land on the same port while the shutdown's own
SIGTERM/SIGKILL wait (which can take several real seconds) is still
running — ports are freed and reused, so this is a real scenario, not a
hypothetical one. Only the exact instance identified at the start (by port
AND its own original pid) and only the targets that already existed at
that moment are ever removed.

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

A genuinely MISSING state file reads as a legitimate empty first-run state.
A file that EXISTS but fails to parse, or has the wrong shape, is never read
as empty — it is quarantined (renamed aside to `<path>.corrupt-<timestamp>`,
never deleted) and reported `corrupt: true`, so **every** operational
function that reads state — `cleanup`, `shutdown`, `open`, `launch`,
`close`, `list`, and `screenshot`/any other per-action command — refuses to
proceed over it, centrally, rather than each guarding it ad hoc. None of
them will report "nothing tracked," "already gone," or any other
normal-looking outcome while the signal is live — that would be
indistinguishable from the genuinely empty/healthy case and silently
launder the loss away.

**The corruption signal is durable, not one-shot.** A separate marker file
(`<path>.corrupt-marker`) records the fact independently of the quarantined
copy, so the NEXT read — even once the quarantined file is gone and the path
reads as a plain, otherwise-legitimate-looking missing file — still reports
`corrupt: true`. Nothing in this module clears it automatically, including
a later, perfectly valid write at the same path: only an explicit call to
`clearCorruptMarker()` (not exposed as its own CLI command — this is a
deliberate, rare, human-in-the-loop action) ends it, once whoever is
investigating has actually looked at the quarantined copy and decided it's
safe to move on.

## CLI

```
node scripts/qa-browser-helper.js launch [--port <n>] [--headful]
node scripts/qa-browser-helper.js open <url> [--mobile] [--label <text>] [--port <n>]
node scripts/qa-browser-helper.js screenshot <targetId> --out <path>
node scripts/qa-browser-helper.js list
node scripts/qa-browser-helper.js close <targetId> [--port <n>]
node scripts/qa-browser-helper.js cleanup
node scripts/qa-browser-helper.js shutdown --port <n>
node scripts/qa-browser-helper.js request-view --reason <text>
node scripts/qa-browser-helper.js collect-view [--url <address>] [--port <n>]
node scripts/qa-browser-helper.js end-view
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
none is. `shutdown --port <n>` ends the browser and everything it
started, including its crash handler, then removes its scratch profile
directory. It reports `shutdown: true` only when nothing is left; `reaped`
counts what it ended and lists any pid that would not stop. `cleanup` alone only
closes targets, it never kills the browser process.

### Looking at an install that asks for a login

The helper's browser is not signed in, so on an install with a login it sees the
login page and nothing else. For a check of the real pages after a release, a
session can ask the operator for **view-only access** (#3836). It never gets the
operator's password or login.

```sh
node scripts/qa-browser-helper.js request-view --reason "Check the dashboard after v6.8.24"
# The operator opens Settings, "View-only access", reads who asks and why,
# chooses for how long, and approves with their password.

node scripts/qa-browser-helper.js collect-view --url "https://<your-host>:8443/"
# -> {"port":9222,"expiresAt":"...","origin":"https://<your-host>:8443"}

node scripts/qa-browser-helper.js open "https://<your-host>:8443/" --mobile
node scripts/qa-browser-helper.js screenshot <targetId> --out /tmp/dashboard.png
node scripts/qa-browser-helper.js cleanup     # also ends the view-only session
```

Run these in the session's own pane: its launch is what tells the server which
project asks. `--url` is the address the pages will be opened at. Without it, it
is the install's local address.

**What the browser can do.** It can open the dashboard and the session pages,
which say "View only" at the top. Those pages get a short list of facts about the
server, the projects and their sessions. Ports, Groups, OpenClaw and Audit are not
on that list and show 0, which means "not read", not "none". Everything else is refused: every
change, every WebSocket (so no terminal), every other API route, and other
services behind the same address. What is in a pane or a chat is not shown, and
neither are file paths, account names or tokens. The list is in
`lib/view-session.js`, and what each entry answers is in
`lib/view-session-answers.js`.

A page that answers 500 with "could not read one of its files" is a finding about
the install, not about the page: a file under `public/` is missing or cannot be
read. The server log names it. During an update, try once more first.

**How long it lasts.**

| | |
|---|---|
| A request waits | up to 12 hours; a new one from the same project takes its place |
| An approval | 1 hour unless the operator chooses otherwise, 12 hours at most |
| A view-only session | 60 minutes, and never longer than the approval |

Until the approval ends, the project's current session can run `collect-view`
again; the new view-only session ends the one before. The operator can end an
approval at any moment in the same place in Settings. It also ends when they
change their password or sign out everywhere, and a view-only session ends with
the session that collected it. Every step is in the activity log.

A browser that still holds the cookie of an ended session is refused on every
page, the login page included. Run `collect-view` again, or, to sign in with that
browser, delete its cookie `tc_view` for that address.

**Where the secrets are.** What `request-view` makes to collect the session with
is kept in a file in the temporary folder that only your user can read
(`QA_VIEW_SECRET_FILE` names another place). The cookie goes from the server into
the browser. Neither is printed, put on a command line, or written to the state
file.

This limits what can be asked of the server through that browser. It is not a
sandbox for the session that runs the browser.

### A mid-command CDP disconnect never hangs

If the WebSocket to a target closes or errors while a `send()`/`waitForEvent()`
call is still pending — Chrome crashed, the target was closed from elsewhere,
the port became unreachable — every pending call rejects immediately with
`QA_BROWSER_HELPER_CONNECTION_CLOSED`, and any call made after that point on
the same connection rejects the same way right away rather than hanging
forever waiting for a response that can never arrive.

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
