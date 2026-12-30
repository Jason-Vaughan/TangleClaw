# TangleClaw User Guide

This guide walks you through using TangleClaw — from first launch to managing AI development sessions on your projects.

## Getting Started

Install what is listed here and start the server. On the first visit the **First-run setup wizard** asks for the rest, one step at a time.

### Prerequisites

- **Node.js 22+** — required for `node:sqlite` and `node:test`
- **ttyd** — browser-based terminal emulator (`brew install ttyd`)
- **tmux** — terminal multiplexer (`brew install tmux`)
- At least one AI engine installed (e.g., `claude`, `codex`, or `aider`)

### Installation

Follow the **[Quick Start in the README](../README.md#quick-start)** — it is the single maintained
copy of the install steps, including which release to clone and the one prerequisite you must
install yourself.

This page used to repeat the commands here, cloning the default branch:

```bash
git clone https://github.com/Jason-Vaughan/TangleClaw.git   # ← don't: this takes main
```

which is exactly what the README warns against, because `main` carries partly-finished work on
authentication and network binding. Anyone who arrived here from the README's "How Do I…?" table
never saw that warning. Pointing at one copy is the fix; two copies is how they drifted apart.

The install script verifies prerequisites, generates launchd plists, loads the services, and runs a health check. On success, you'll see:

- **Landing page**: http://localhost:3102 on a new or HTTP-only install, or
  https://localhost:3102 when HTTPS is configured
- **Terminal (ttyd)**: http://localhost:3100

Both services auto-restart on crash via launchd KeepAlive.

### First Run

On first launch, TangleClaw creates `~/.tangleclaw/` with:

- `config.json` — global configuration (editable)
- `engines/` — engine profile JSON files
- `tangleclaw.db` — SQLite database for runtime state

Open http://localhost:3102 in your browser. On a fresh install, the **First-run setup wizard** will guide
you through initial configuration:

1. **Welcome** — overview of what TangleClaw does
2. **Projects Directory** — set where your project folders live (defaults to `~/Projects`).
   If that folder does not exist yet — it does not on a fresh Mac — the wizard offers to create it.
   On macOS it also warns you when the path is under `~/Documents`, `~/Desktop` or `~/Downloads`,
   which the system keeps background services out of (see below).
3. **Detect Projects** — scans the directory for existing projects (a git branch, a
   `.tangleclaw/project.json`, or a common project manifest) and lets you select which to attach
4. **Engines** — shows which AI engines are detected and lets you pick a default. **Setup stops
   here when TangleClaw can confirm none are installed**: its job is running an AI coding CLI, so
   an install without one could not launch anything. It shows the install command for each engine
   and a **Check again** button — install one in a terminal, press it, and setup continues.

   If TangleClaw cannot *read* your shell's PATH it says so and offers **Continue anyway** instead,
   because "not installed" would then be a guess rather than a finding — and being wrong about it
   would lock you out of your own setup.
5. **Preferences** — delete protection password, idle chime toggle
6. **HTTPS** — generate or select a certificate, or keep local HTTP
7. **Admin Login** — the username and password you will sign in with, or the choice to finish without one (see below; this step is not always shown)
8. **Confirm** — summary of all selections, then "Complete Setup"

The wizard only appears once; subsequent launches go straight to the landing page.

Bundled engine profiles in `data/engines/` are checked when TangleClaw lists or reads engines.
After an update changes those files, the profiles sync into the runtime directory without a
server restart. The wizard's **Check again** also forces a profile sync alongside its executable
PATH check. If a source file or runtime write is temporarily unavailable, a later read retries
the sync after access is restored.

#### The login step, and when it appears

TangleClaw puts a login in front of itself by default. There is **no default credential**. The login
is TangleClaw's own account, enforced by TangleClaw on every page, terminal and API, so it works with
or without Caddy; where it can, setup also puts Caddy in front for remote access.

The **Admin Login** step appears whenever setup needs a login — which is almost always:

| Situation | What the wizard does |
|---|---|
| No Caddy config yet, or one TangleClaw generated | Asks for a login, then configures Caddy in front |
| Caddy is not installed | Asks for a login; it is in force, and the install stays reachable from this machine only |
| A Caddy config you maintain that TangleClaw must not touch (several logins, no login, or unreadable) | Asks for a login, and leaves that config alone |
| A Caddy config you maintain, with exactly one login, and Caddy is the active ingress | Keeps that login. Asks for nothing |
| A login is already set up (an account created at a terminal beforehand) | Asks for nothing |

**Finish without a login.** Under the login form, the step offers to finish with no login, and says
what that means: **anyone who can reach this address is in**, including the terminals. TangleClaw
records the choice. It is offered only while TangleClaw cannot be reached from other machines; where it
could be (listening on every interface, or a Caddy config that serves it beyond this machine), the
step says so instead of offering it. You can add a login later from global settings (see *Adding a
login later*, below).

**Skip** finishes setup only where a login is already in place; everywhere else it is hidden, and
choosing no login is done on the login step, not by skipping it.

#### What you see at the end

After *Complete Setup*, if setup created your account, the wizard first shows its **recovery codes**
— once, with a *Copy codes* button. Save them somewhere apart from this device, then press *I have
saved these codes*. Nothing moves on until you do.

If TangleClaw is then configuring the gate it restarts itself, so the wizard waits and then tells you
one of six things:

- **Your login is in force** — with the address to open and sign in at. Note this is **not** the
  address you started on: the gate answers on `https://<your-host>:8443` by default, and TangleClaw
  itself moves to plain HTTP behind it. Use the address on screen.
- **Started, but this page can't see the result** — the expected outcome when you ran setup from
  anything other than `http://localhost:3102`, because the restart closes the address this page was
  served from. Open the address it names: **if it asks for a username and password, your login is in
  force.** If it loads without asking, it is not.
- **Started, but it hasn't reported back** — TangleClaw is still reachable here and the gate setup
  has not said how it ended. Same check applies.
- **Applied, but the login could not be confirmed** — the gate was put in place, and TangleClaw
  then could not reach the gated address to check that it answers. Different from the one above:
  the setup *did* report back. Same check settles it — open the address it names and see whether
  it asks.
- **Caddy was not put in front of TangleClaw** — the Caddy step failed, but your login is in force:
  TangleClaw still asks for it on every page, at the address you are on. It names the command that
  puts Caddy in front.
- **No login is in force** — said plainly, with what to run. TangleClaw is reachable from this
  machine only unless you have opted into a wider binding (see *Network Exposure* in Global
  Settings). This is also what you see after choosing to finish without a login.

If nothing loads at all after a cutover, `node scripts/ingress-cutover.js --rollback` puts
TangleClaw back the way it was.

### PWA Installation (Mobile)

TangleClaw works as a Progressive Web App:

- **iPhone Safari**: Tap Share → "Add to Home Screen"
- **Android Chrome**: Tap the three-dot menu → "Add to Home screen"

This gives you a full-screen app experience with no browser chrome.

## The Landing Page

The **Dashboard header** opens every global tool. The **Project list** below it (Classic View) holds a card for each project, with filters. The Fleet Shell shows the same projects differently: the **Fleet View sidebar** lists fleets and their seats, and the **Fleet View tabs** hold chat, sprint, charter, roadmap, reports, Kaizen, documents, the wizard and Help. The **System health** panel appears when something is wrong with the machine itself, and names the command that fixes it.

The landing page is your dashboard for managing projects and launching sessions.

### Header

The header shows the TangleClaw logo (served from `public/logo.png`, with app icons in `public/icons/`), version, and a collapsible system stats panel (CPU, Memory, Disk, Uptime). Tap the stats area to expand or collapse it.

The **?** button opens [Help](in-app-help.md): search, explanations for marked settings with values where available, and a switch that hides private details while you share your screen.

### System Health Panel

Directly under the header, above the project list, TangleClaw shows a **System health** panel
whenever something machine-wide needs a hand. It is hidden when there is nothing to say — a
dashboard with no problems has no health panel. Each row names one condition, what was measured,
and the one-line fix (with a Copy button, since copying out of a phone terminal is unreliable):

| Condition | What fired it | Fix |
|---|---|---|
| **Terminal (ttyd) PTY leak** | The macOS PTY pool is nearly full, or ttyd has accumulated leaked `tmux attach` clients — the cause of terminals that stop opening | `launchctl kickstart -k gui/$(id -u)/com.tangleclaw.ttyd` |
| **Full Disk Access missing** | A read of `~/Documents` never answered — what a protected folder does when the `node` TangleClaw runs has no Full Disk Access | Grant Full Disk Access to that `node`, restart the server; or keep projects outside `~/Documents`, `~/Desktop`, `~/Downloads` |
| **Server running old code** | The running process is older than the checkout on disk and the commits in between change code it loads. Commits that only touch records (docs, tests, plans) leave it clear with "no restart needed"; when the change cannot be classified it stays fired and says "restart impact unknown". On this page the stale-server banner already shows this with a Restart button, so the panel leaves it to the banner | Restart TangleClaw |
| **Medusa Bridge reachable** | One or more sessions have Medusa enabled but the Bridge is not usable — nothing on either port, only one of its two transports answering, or the Bridge itself reporting `degraded`. Silent when no session has Medusa on, since no Bridge is required then | `curl -sS http://localhost:3009/health`, then start or install the Bridge (see `docs/configuration-reference.md` for pointing TangleClaw at a non-default port) |

A row that begins **Could not check** means the measurement itself failed (ttyd not running under
launchd, `~/Documents` absent, git unreadable) and says why. That is deliberately not hidden: a
check that could not run has not said the machine is healthy. The same verdicts are available
as JSON from `GET /api/system/health`, each condition in one of three states — `fired`, `clear`,
or `unknown` with a reason. The ttyd row's `reading` also carries the counts as values —
`wedged` (confirmed wedged children), `orphanGate` and `pool` (`{used, cap}`) — each `null` when it
could not be measured, so a program can compare them without reading the `detail` text. Off macOS
the row also carries `applicable: false`.

The same answer says in `pauses` how late the server itself ran in the last minute, in milliseconds.
`p99Ms` is the delay that 99 of 100 samples stayed within, `maxMs` is the longest, and `pausedMs` adds
up the pauses of a second or more, during which nothing was answered. `pauses` is `null` until
something was measured. After such a pause the footer's Health in the Fleet View reads, for example,
`server paused 2.6 s in the last minute`, and `~/.tangleclaw/logs/tangleclaw.log` has a
`Server paused` line for each one. A part of TangleClaw that is down comes first there, for example
`degraded (terminal)`.

That line also says what the server was doing, for example
`Server paused ms=1386 at=2027-01-04T09:12:31.204Z during=POST /api/sessions/:project duringMs=1302 step=tmux create databaseMs=41 databaseCall=commit`:

- `at` is when the pause began, to about a tenth of a second.
- `during` is the request or background job that took the most of it, and `duringMs` how long that
  took. A request is named by its route, never by its address. Background work has the name of what
  started it, so a timer that a request started first is called after that request.
  `unnamed (Timeout)` is work that has no name yet, `nothing of its own (stopped or asleep)` means
  that the server had nothing to do because its process or the computer stood still, and `unknown`
  that the pause could not be matched to its work.
- `step` is there when most of the pause was the launch of a session: the step that took longest.
  `check before the launch` is the check that runs first, which looks at the folder, tmux, the engine
  and its login. Time that a launch spends waiting for an answer without holding up the server
  belongs to no step.
- `databaseMs` is how long the server waited for its database, and `databaseCall` the kind of the
  longest call: `begin`, `commit`, `read`, `write` or `other`. A long `begin` points to another
  program that has the database locked. A long `commit` is either the disk or another program that
  has the database open for reading; the line cannot tell which. A `write` that is not part of a
  transaction includes its own commit.

The line never holds an address, a project's name or the text of a database statement. To turn the
naming off, start the server with `TANGLECLAW_PAUSE_NAMES=off`; the line then says
`during=not-recorded`.

Each Codex session that starts with its own app-server also writes a line
`startupControl channel started for a launch`, with how long three parts of the start took in
milliseconds: `versionMs` to find Codex's version and that TangleClaw supports it, `startMs` to start
the app-server, and `socketMs` until it could be reached.

In the Fleet View this panel is not shown, so the footer's Health names each condition that has fired,
for example `degraded (low disk space)`; open Classic View for the details and the fix. Health turns
amber when it is anything but `healthy`. The footer refreshes about every 12 seconds and the conditions
once a minute, while the tab is in view.

On a phone the footer is one line across the full width, with Health first: swipe it sideways for the
other readings and the AI usage meter. Tap the usage meter to open its breakdown above the footer, and
tap it again to close it.

### PortHub Lease Import Banner

If TangleClaw detects an existing PortHub installation with active leases that haven't been imported yet, a banner appears at the top of the landing page offering to import those leases into TangleClaw's built-in port registry. This is a one-time migration convenience — once imported, TangleClaw manages ports directly.

### Launch Identity Banner

TangleClaw tells each session who it is through four environment variables: `TANGLECLAW_LAUNCH_ID`, `TANGLECLAW_PROJECT_ID`, `TANGLECLAW_WORKSPACE_ID` and `TANGLECLAW_ROLE`. If one of them is ever set in tmux's *global* environment (by a `tmux set-environment -g` typed by hand or run by a script), every session on that tmux server that does not set it itself inherits it. When the server starts it reads that global environment once, and the landing page shows a banner with what it found:

- **Variables found.** The banner names each one, gives the command that removes it (`tmux set-environment -g -u <NAME>`), and says when the read was made. It shows names only, never a value.
- **Could not check.** The read did not answer or failed, or the server sent no report at all. A server that has not been restarted since an update sends none, and the banner then says to restart it. This is shown as its own line. It is never treated as "none found".
- **None found.** No banner.

Nothing needs doing for TangleClaw's own sessions: every launch sets each of the four variables itself, so no pane TangleClaw launches inherits one from the global environment. Removing a stray variable matters for sessions on that tmux server that TangleClaw did not launch.

The banner has no dismiss button. The read is made only when the server starts, so after you remove the variables the banner stays until the next server restart. The same report is on `GET /api/server-info` as `launchIdentityNotice`; see [The ambient-awareness floor (`tc` on PATH)](engine-guide.md#the-ambient-awareness-floor-tc-on-path) in the engine guide.

### Behind-Origin Pull Banner

When this checkout is on a branch and behind `origin/main`, the dashboard names the number of
upstream commits and shows a command for this install's actual directory, such as
`cd '/path/to/TangleClaw' && git pull`. Copy the command shown on your dashboard; its path is
quoted for that particular install. A checkout detached at a release tag uses **Update now**
instead and does not show this banner.

The banner offers **Pull** only when the checkout is on `main`, has no local commits ahead, is
strictly behind `origin/main`, and has no tracked or untracked changes. Pressing it asks the
server to measure those conditions again before a fast-forward merge. If anything changed, the
pull is refused and the checkout stays put. A successful pull offers the server restart when a
managed restart is available, so the running process can load the new code. The Pull action is
operator-only.

### Fleet Workload

Sessions report what they are doing with `tc workload set`, and TangleClaw combines that with what each session's terminal is observed doing into one verdict per session. (`tc sessions isolation` is a different question: which sessions were started off their engine's shared background process. See the engine guide.) You see the verdict with `tc sessions` from any launched pane, or `GET /api/tc/sessions`: `AVAILABLE`, `WORKING`, `WAITING`, `BLOCKED`, `COMPLETE_NOT_CLEAR`, `HELD`, `STOPPED` or `UNKNOWN`. A session that has not reported reads as unknown, never available.

You can narrow a session's verdict (hold it at unknown, or mark it not safe to clear) through `POST /api/tc/workload/narrowing`. See [Fleet workload](fleet-workload.md). A dashboard view is deferred under the current operator UI freeze.

### Fleet Recovery

A launch whose handoff state needs recovering, in a project set to operator-cleared recovery, is held until a person clears it. Each project's **Launch readiness** panel clears its own. The **Recovery** button in the header opens a panel that lists every such launch on the install and clears several at once (#2049).

- **It needs a login.** The panel is served only to an operator signed in on an install with a login. On an install with no login it shows the server's refusal and offers no control: nothing there could show that whoever sends a fleet-wide clear is the operator. Clear each launch from its project's Launch readiness panel instead.
- **What is listed:** launches whose recovery is required in operator-cleared mode, whose session's stored status is active, in projects that are not archived. The stored status is the session row's own word; nothing checks that a pane is alive.
- **The evidence for each launch:** the project, session, launch and recovery revision; the preflight record the launch stored, whole; how the prior session ended (`killed`, `crashed` or `wrapped`, with no reason, because none is recorded); and **Work that may have been queued or in flight**, which opens to show each source. A source reads **recorded**, **none recorded** or **unknown**. "None recorded" from a pruned record is not proof that nothing happened, and each source says how complete it is. Pane input is always unknown: nothing records what was typed or queued in a pane.
- **Choose, review, clear.** Tick the launches you want, or press **Select all**, then **Review**. The review names exactly what will be sent, by the binding you read. Press **Clear** there to send it. Nothing is sent before that, and **Back to the list** keeps your selection. One batch clears at most 100 launches.
- **The result** has one line per launch: **Cleared**, **Already clear**, **Changed since you read it** (left alone; refresh and look again), **Not an operator's to clear** (an advisory launch), **Session ended**, **Not found**, **Project archived** or **Failed**. Each clear is recorded permanently under your account with the batch's id, which the result shows.
- **What each launch says afterwards** is on the second line of each result, with the time it was read: stored recovery and whether the launch is still held, the launch's step cursor, whether a READY attestation is recorded, and the session's stored status. These are observations of the stored record. They do not say what a session is doing, and **Read the launches again** can show something different. If the read straight after a clear fails, the panel says so and shows what the clear itself re-read of each launch instead: its stored recovery and whether it is still held, or that nothing is known about it. If a later read fails, the last observation stays, with its time.
- **Clearing sends nothing to a session.** It lifts the hold; it types nothing into a pane and wakes nobody.
- **If the answer is lost** (a dropped connection), send the clear again. A launch that was cleared answers **Already clear**.
- Opening the panel again reads the list again and keeps your ticks for launches still listed as they were. During a review or a result it keeps what was on screen. **Back to the list** on a result reads the list again; on a review it returns to the list as you left it, without reading.

### Coordinator Context Rotation

A Codex coordinator (Architect or ProjectManager) that needs to clear its context runs `tc rotation prepare --checkpoint <file>` instead of a bare `/clear`. TangleClaw then holds the coordinator's new dispatch, clears it once its turn ends, and binds the new thread. It tells that thread to reconcile the checkpoint and submit a receipt with `tc rotation resume`. Dispatch resumes only when the receipt checks out. If a rotation cannot finish, the operator ends it with `POST /api/tc/rotation/abandon`. See [Coordinator context rotation](coordinator-rotation.md).

### Ports Panel

Below the system stats, there's a collapsible **Ports** panel. Tap it to see all active port leases grouped by project. Each lease shows:

- **Port number** — the assigned port (e.g., 3100)
- **Service** — what the port is used for (e.g., "ttyd", "server")
- **Type badge** — "permanent" for infrastructure ports, "TTL" for time-limited leases

An owner you marked **Not a project** from the import banner (a `brew services` database, say) carries a **Not a project** badge on its group. Its **Is a project** button undoes the mark for every lease under that name; the import banner then offers the owner again.

TangleClaw manages port assignments directly in its SQLite database. Leases survive server restarts (unlike the old PortHub daemon). The panel auto-refreshes every 30 seconds.

TangleClaw also periodically scans the system for listening TCP ports using `lsof`. When you check a port's availability (via API or internally), TangleClaw will detect conflicts with ports bound by processes outside its registry — even if no lease exists for that port. This helps prevent "port already in use" errors when launching services.

### Global Rules

Below the ports panel, there's a collapsible **Global Rules** panel. These are markdown rules that apply to every project across all engines. When TangleClaw generates an engine config file (e.g., `CLAUDE.md`, `.codex.yaml`), global rules are included automatically.

- **Edit**: Expand the panel, modify the textarea, and tap **Save**
- **Revert**: restore it from git (`data/global-rules.md` is tracked). There is no Reset button: the old one called an endpoint that, since the canonical-source model (#240), returns the current content unchanged, so it looked like a revert and did nothing (#243)
- **API**: `GET /api/rules/global`, `PUT /api/rules/global` (the operator's, like the panel). `POST /api/rules/global/reset` still exists as a back-compat no-op since #240 — it returns the current content unchanged

Both global-rule API writes, including the compatibility reset route, require the operator. The Admin-PM may read project session rules but cannot mutate them; a project session cannot restore Admin-PM's default rules (#2021).

Global rules live in one git-tracked file, `data/global-rules.md` in the TangleClaw repo (#240). Saving from the panel writes that file directly; there is no bundled default and no per-install copy under `~/.tangleclaw/`. A leftover `~/.tangleclaw/global-rules.md` from an older install is ignored — if its content differs, TangleClaw backs it up next to itself and logs a warning on startup so you can merge what you still want.

### Startup Prompt

The same panel holds the **startup prompt** (#1825): the instruction a launch sends to an engine that supports native startup delivery (see `startupControl` in the [Engine guide](engine-guide.md)). It starts as `read your launch context: run tc start next`, and it should only ever ask the engine to read its launch context, never dispatch project work.

- **Edit**: change the text (at most 4096 bytes; line breaks are the only control characters allowed), tick the projects whose sessions may fire it, and tap **Save startup prompt**. Every save is a new **revision**, recording how well its author was proven: `operator-verified` with the username. A save needs a signed-in operator (#2378); a revision saved on an install with no login before then still reads `open-install-unverified`. If someone else saved in the meantime, the save is refused with the server's reason, your edits stay in the editor, and it tells you the newer revision number: a second save then replaces that revision knowingly, never silently.
- **At launch, automatically**: a launch whose engine has a supported native channel and a `tc start` sequence to read selects the **native** startup path: TangleClaw types nothing into the pane (no prime paste, no kickoff line, no unready nudge) and, once the session is ready, fires the startup prompt through the channel. One that arrived is not sent again; a turn that Codex began and that then failed can be followed by another try (below); one that you stopped in the pane is not. The launch's own bootstrap is the caller (`launch`, clearance `launch-automatic`), and the fire row's receipt is what says the prompt arrived. On Codex, ready means the session's thread is idle and its pane shows an empty composer; your status line does not have to show anything in particular, and Codex's default one works. A session that is not seen ready within 90 seconds records `blocked (pane_not_ready)` and nothing is sent. The row says what was last seen (a Codex prompt by name, typed text, a running turn), or that the pane or the channel could not be read at all, and what to do. Just before it sends, TangleClaw looks at the pane once more, so text you start typing while the session comes up is not sent over: the row is `blocked (pane_not_ready)` and you fire by hand when you are done. A blocker Codex reports (below) is recorded the same way. After a `pane_not_ready` where the pane was seen, TangleClaw tries again for up to 45 seconds. A session that is still unread after its unready window (10 minutes unless the project sets another) is then only **looked at**, about once a minute for as long as it is open, and the prompt is sent when the look finds the session ready: so if you sign in or finish what you were typing an hour later, it still starts. The **Launch readiness** panel says so once: that the start text has not been sent, why, and what you can do. It says it again only when the reason changes, at most ten times for one launch. Four things end or hold this: a start prompt that you stopped in the pane is not sent again by itself in that launch, and the panel says so once (press **Fire startup prompt** when you want it); a session that cannot be read at all is tried in at most three such rounds before it is only looked at; three sends in a row that are refused right after a look found the session ready, or whose turn failed, end the sending until the session has changed (so the same prompt can stand in the session up to three times in a row); and a HOLD or STOP on the lane sends nothing. There is no paste fallback, and you may **Fire** by hand at any time. Every other launch keeps the familiar path (`legacy`) and records, on the same panel, why it could not go native.
- **Fire on Codex**: a Codex session launched by TangleClaw runs against a per-launch app-server, and a fire delivers the prompt as an ordinary user turn in its pane. The fire record moves `pending → dispatching → accepted → applied`: *accepted* means the engine echoed this launch's digest with the prompt's exact bytes, *applied* means the turn completed. A turn waiting on an approval or a question in the pane stays `accepted` (`approval_pending` / `user_input_pending`) until you answer it there; TangleClaw never answers for you. A fire that cannot proceed is refused (`409 STARTUP_FIRE_BLOCKED`) and names why: the folder is not trusted in Codex (`trust_required`), Codex is signed out (`auth_required`), the usage window is exhausted with no credits (`quota_exhausted`), the pane has not opened its thread or is mid-turn (`engine_not_ready`), or Codex could not say (`readiness_unknown`). Nothing is sent in those cases and the same launch can be fired again once the blocker clears. A send whose answer was lost is recorded `indeterminate` and is never retried by itself. Other engines still answer `STARTUP_CONTROL_UNSUPPORTED`.
  - **A folder Codex does not trust yet** (a new project, a renamed directory): on Codex 0.156.1, 0.178.0 and 0.180.0 the fire goes without a trust entry in Codex's config when the session's thread is idle and the pane shows an empty composer. Its row in the Launch readiness panel then carries a note saying the pane showed an empty composer and no trust prompt, and that TangleClaw did not grant trust. Nothing is written to Codex's config. No trust-acceptance key is typed: the startup prompt itself reaches the pane as an ordinary user turn. Until you trust the folder in Codex, Codex leaves the folder's own `.codex/` config, hooks and exec policies switched off, so that first turn runs on your Codex home's settings. What still blocks: a folder whose entry in Codex's config says anything other than trusted, and any other Codex version, are `trust_required`; a trust dialog actually on the pane is `trust_required`; an update prompt or anything else short of an empty composer is `pane_not_ready` or `engine_not_ready`. The message says what TangleClaw read and does not claim a dialog it did not see. To clear `trust_required`, add the folder to Codex's `config.toml` as a trusted project, or run `codex` once in the folder outside TangleClaw and accept its prompt, then Fire again.
  - **When the automatic fire is held** (`pane_not_ready`): answer what the row names in the pane (Escape skips Codex's update prompt; a trust prompt seen at launch is named here too, under this code), wait for an empty composer, then press **Fire startup prompt** on the launch's row. **Whether Fire by hand gets past a screen TangleClaw does not know depends on the folder.** In a folder that Codex's config lists as trusted, your Fire skips the check of the pane and goes through. In a folder with no entry it is held on the same screen as the automatic one, however often you press it: add the folder to Codex's `config.toml` as a trusted project first, then press Fire. That holds for each case below. One case does not clear by waiting: a Codex status line configured down to a single item is not recognised as a status line, so such a launch always needs the Fire by hand. Add a second item to the status line (`/statusline` in Codex) to get the automatic fire back. That is how Codex 0.156.1 is read. On Codex 0.178.0 and 0.180.0 the status line must be one TangleClaw has measured: model with effort, `Ready`, approval mode, context and weekly usage, or, on 0.180.0, also Codex's default line (model with effort, then the folder). A warning counter beside the shortcuts row does not matter. In a pane so narrow that the status line wraps, and with the effort `persistent`, you press Fire by hand. The approval mode follows the launch mode and the folder's entry in Codex's config. On Codex 0.180.0 a session in Interactive mode shows "Ask for approval" in a folder with no entry, "Approve for me" in a trusted one and "untrusted" in one marked untrusted; the other two modes show "never". All four are measured (#4317). In a trusted folder an Interactive session on 0.180.0 gets its start text by itself, but with Codex's standard settings its sandbox gives it no network access: it cannot reach TangleClaw, and its launch does not become ready. The launch mode Bypass is not affected (#4344). A session in a folder marked untrusted is still not sent to (`trust_required`). A **status row that TangleClaw does not know** is named in the launch's row, with the step for this folder. Keep a status line switched on with these two versions: without one the pane looks as if Codex were still starting, so the session is never woken for its mail. If the row says that Codex **draws rows below its input line that TangleClaw has not measured**, your Codex is newer than what TangleClaw knows: do the step the row names. TangleClaw goes on looking but does not try to send in that case. TangleClaw also records how Codex 0.161.0 and 0.162.0 draw their screens (a second row under the status line, and that row alone while the session is still opening or resuming, which is held as not ready), but neither is a version it launches natively yet, so nothing changes for a session of theirs until one is admitted. Both were tried signed in: the startup prompt fired by itself, but while an answer is still being written those versions draw the same screen as a session at rest, and once Codex reported the answer finished TangleClaw typed its mail notice into a pane that had not yet caught up (in the test the pane was held still on purpose, by pausing Codex's own screen process; how often a real session lags that way is not known). Until TangleClaw can tell those two screens apart, neither version is admitted.
- **Who may change it**: the operator only, signed in on the dashboard. On an install with no login it cannot be changed until the login is turned on (#2378). An agent session cannot edit the prompt or the firer list, because a session that could list itself could authorize itself. The list starts empty.
- **Who may fire it**: the operator, or a session whose project is ticked **and** that currently shares a project group with the target session. To anyone else, a target they may not fire at looks exactly like one that does not exist (404), and the refused attempt is recorded.
- **Today**: Codex is the one engine with a native startup adapter (see **Fire on Codex** above). A fire at any other engine is refused as `STARTUP_CONTROL_UNSUPPORTED` and recorded. Nothing is ever typed into a pane as a fallback.
- **The launch panel**: Settings → Project Rules → **Launch readiness** shows, for each of the last five launches, which startup path it took (`native` or `legacy`), the state of its native channel, and every fire recorded against it — automatic, yours, and `denied` attempts by sessions that may not fire here — each with its outcome and typed reason. A **Fire startup prompt** button appears on the one kind of row it can act on: an active session with an open channel. It reads the current prompt revision when you press it, so a prompt saved since the panel rendered is refused rather than fired unread, and the row re-reads afterwards. The operator and Admin-PM see this block (Admin-PM may read it but never fire); a bound session reading the same route gets the launch rows without it. That boundary holds by the install's own access model: with a login armed, the operator is a signed-in session; on an install with no login, the dashboard's own page label is what marks a request as the operator's, so anything that can present that label on such an install reads what the operator reads. History is bounded: per project, the newest 200 fire rows and 100 closed channel rows of ended sessions are kept, and every row of an active session is kept regardless.
- **Reading a session's reconciliation**: on the same panel, each launch that has attested READY has a **Read the session's reconciliation** button. A session writes a reconciliation into its attestation when its launch requires one, for example when the handoff state needed recovering and the project is in advisory recovery mode. Pressing the button shows that text, with the launch and revision it was accepted against, when it was accepted, the digest of the accepted attestation, the preflight verdict and how the recovery was cleared. An attestation that carried no reconciliation says so. **The text is the session's own account.** TangleClaw checks only that it is long enough, so read it as what the session said, not as proof that it is true. It is served to a signed-in operator only: sessions cannot read it, their own included. **Reading it needs a login.** On an install with no login the panel shows a line in place of the button and the server refuses the read for everyone, because nothing there identifies a person and a session on the same machine can send a request that looks like the dashboard's. On every install the text stays out of the launch list, `tc start status`, `tc start review` and the activity log.
- **Choosing a project's recovery mode**: the same panel opens with the project's recovery mode as it stands now, above the launch rows. It says whether recoveries are **operator-cleared** (a launch that needs recovery waits until a person clears it from this panel) or **advisory** (the session clears its own by attesting with a written reconciliation), why the project is in that mode, the decision on record with when it was made, and any disagreement between that decision and the project's `.tangleclaw/project.json`. To change it, pick an option and press **Save recovery mode**. **The choice applies from the project's next launch.** A launch already started keeps the mode it froze, so a held launch stays held until it is cleared; its row names the mode it froze and says when the project's mode has since changed. What the save was told stays on the panel until you close Settings, and a failure says whether anything changed. Two limits follow from the login. A page that is not signed in while the login is enforced gets no control, and the panel says why. On an install whose login is not in force the control is not offered: choosing the mode needs a signed-in operator (#2378), and the panel says so, and that turning the login on and signing in is the way through. The decision on record says what it was taken on, whatever the login's state is now: **by a signed-in operator**, or **while TangleClaw's login was not in force, by a request with the dashboard's shape**, which identified nobody. A decision recorded before TangleClaw kept that reads `recorded as made by "operator"`, and where the login is not in force now the panel adds that the record does not say whether it was then. A project whose mode the server did not report shows **unknown**, never a default.
- **A held launch whose session has ended**: a launch still waiting for an operator's clear shows a **Clear recovery** button only while its session is active. Once that session was killed, crashed or wrapped, the row keeps the reason the launch was held and says the session has ended, with no button: there is no session left for a clear to let through, and the server refuses one (`SESSION_ENDED`). A new session of the project has a launch of its own, which is held or not on its own handoff state.
- **API**:
  - `GET /api/startup-prompt`. The operator gets the whole firer list. A bound session gets the prompt, its `textDigest` and `policyDigest`, and `callerListedAsFirer` for itself only.
  - `PUT /api/startup-prompt` with the full state, `{text, firerProjectIds, expectedRevision}` (operator only).
  - `POST /api/sessions/:project/startup-prompt/fire` with `{sessionId, sequenceId, expectedRevision, idempotencyKey}`.

  A fire names the session and its launch-sequence row, never the launch id, which is a credential. Repeating an `idempotencyKey` returns the first result instead of firing again. A launch holds at most one fire in progress, and a revision it has applied is never sent to it twice.

  Refusals use the usual `{error, code}` shape:
  - `STARTUP_PROMPT_INVALID` (400);
  - `STALE_STARTUP_PROMPT` (409, with `currentRevision`);
  - the operator-proof codes (`UNAUTHENTICATED`, `CSRF_TOKEN_INVALID`, `OPERATOR_REQUIRED`, `OPEN_INSTALL_TOKEN_INVALID`, `GATE_STATE_UNSUPPORTED`);
  - `SESSION_NOT_FOUND` (404, also for targets out of scope);
  - `LAUNCH_NOT_CURRENT`, `IDEMPOTENCY_KEY_REUSED`, `STARTUP_FIRE_IN_FLIGHT` and `STARTUP_PROMPT_ALREADY_APPLIED` (409);
  - `STARTUP_CONTROL_UNSUPPORTED` (409, with the engine and a typed `reasonCode`).

  `GET /api/launch-sequences?projectId=` carries `startupDelivery` on every row and, for the operator and Admin-PM only, a `startupControl` block: `channel` (state, adapter, engine, opened/closed, close reason, teardown — never the adapter's own state), `fires` (every row, `denied` included) and `fireable`.

### Toolbar

- **Session count**: Shows how many active sessions are running. If TangleClaw could not reach the
  tmux server for some of them, it adds "· N unknown" rather than counting those as inactive — the
  count never asserts a number it could not establish
- **Filter**: Opens the search/filter panel
- **+ New**: Opens the create project drawer

### Project Cards

Projects are displayed as compact cards. Each card shows:

- **Name** — the project directory name
- **Version badge** — the project's current version (if available), shown as a subtle badge
- **Engine badge** — which AI engine is selected (e.g., "Claude Code")
- **Git info** — branch, dirty state, last commit age. A `?` after the branch name means the
  working tree could not be read, which is **not** the same as clean — hover or tap the badge for
  the reason
- **Session indicator** — a green breathing dot when a session is active, nothing when there is no
  session, and a `?` dot when TangleClaw could not reach tmux to find out. While a session wrap is
  running the dot becomes a spinning pinwheel; if that wrap stops reporting, the pinwheel turns
  amber and freezes, and the card's detail row names the step it stalled on. Every one of these is
  deliberately distinct: an unreadable state is never drawn as an absent one, and a wrap that
  stalled is never drawn as one that finished
- **Unreadable badge** — a ⚠ marker when the project's own folder did not answer. Its git, engine
  and version details are missing rather than absent, and the badge carries the reason and, where
  there is one, the remedy
- **Peek icon** — an eye icon to quickly peek at session output without entering the session wrapper
- **Delete button** — a subtle "x" on the card (password required if configured)
- **Launch** — tap the card or launch button to enter the session

### Searching and Filtering

Use the search bar to filter projects by name. Tag pills appear below the search bar — tap a tag to filter projects with that tag.

### Creating a Project

Tap **+ New** to open the create project drawer:

1. **Name** — enter a project name (letters, numbers, hyphens, underscores only)
2. **Engine** — select an AI engine from the dropdown
3. **Tags** — optional tags for organization

The project is created in your configured `projectsDir` (default: `~/Projects`). TangleClaw scaffolds the project directory, registers ports with PortHub (if available), and generates the engine-specific config file. See the [Engine Guide](engine-guide.md) for details on custom engines.

Creation applies the same setting checks as a later project edit, including whether the selected
engine supports the requested launch mode or silent prime and whether tags are valid. If a folder
with the chosen name appears while creation is in progress, TangleClaw refuses to write into it;
choose another name or inspect the folder before trying again.

### Renaming a Project

Rename a project in its Settings while none of its sessions is running. Its Claude conversations come along.

Claude keeps a project's conversations in a folder named after the project's path, with every character but letters and digits turned into `-`. Two projects side by side can therefore share one Claude folder: `my_app` and `my-app` do, and so do `My_App` and `my-app` where the disk ignores letter case, as a Mac's normally does. TangleClaw then moves only the renamed project's own conversations. If it cannot tell whose a conversation is, it leaves it in place and gives you the command to move it yourself.

When the new name already has a Claude folder of its own, TangleClaw refuses the rename and prints the command that moves the conversations into it. The command never overwrites anything: what both folders hold, usually `memory`, stays where it is, and the message names it. Hidden files stay where they are too.

Changing only the letter case of a name (`App` to `app`) is refused on a disk that ignores it, because the new name is already there (#4215).

### Deleting a Project

Tap the delete button on a project card. If a `deletePassword` is configured, you'll need to enter it. Deletion releases registered ports and removes the project from TangleClaw's database. The project directory itself is preserved on disk.

### Attaching Existing Projects

TangleClaw shows every directory in your `projectsDir` on the landing page — not just registered ones. Unregistered directories appear with a muted style and an **Attach** button.

If the list is ever *short* — the folder could not be read, or it holds more directories than one scan can check in time — the ROOT panel says so, gives the reason and the remedy, and the count changes from "total" to "listed". A short list is never presented silently as a complete one.

Tap **Attach** to register a directory as a TangleClaw project. This:
- Reads any existing `.tangleclaw/project.json` for engine settings
- Registers the project in the database
- Creates a `.tangleclaw/project.json` if one doesn't exist

You can also attach projects in bulk during the first-run setup wizard, or via the API: `POST /api/projects/attach { "name": "project-dir-name" }`. Attaching is the operator's: a call from a session's pane or a plain script gets `403 OPERATOR_ONLY`. Use the dashboard, or send it as the signed-in operator.

Setup batch attachment and bulk import skip a name that fails the project-name rules and log a
warning. Attaching an existing project reads its `.tangleclaw/project.json`; if that file is
unreadable or malformed, TangleClaw refuses to replace it with defaults. When no file exists,
attachment creates one only if it is still absent at write time.

### Project Settings and Config Integrity

Project settings are stored in both TangleClaw's project row and the project's
`.tangleclaw/project.json`. When you save a project change, validation uses the project row's
engine, including an engine selected in that same change; a stale engine value in `project.json`
cannot make an unsupported setting appear valid. An invalid setting on an existing project is a
`400 BAD_REQUEST`. A missing project is `404 NOT_FOUND`.

If `project.json` exists but cannot be read or is not a plain JSON object, the settings update stops
with `409 PROJECT_CONFIG_UNREADABLE` instead of saving defaults over it. Inspect and repair that
file, then retry. If it becomes unreadable partway through an update, engine files may already
have changed on disk; the project row's engine and tags are written last, so check the reported
state before retrying. Legacy config migration likewise leaves an unusable file in place and
reports it as unreachable.

**Project Settings reads the project before it shows the form (#4300).** The dashboard's list can hold a
project that the server has not read yet, right after a restart for example, or one whose folder does
not answer. Such a row says `settingsUnread: true`, and its settings are only the defaults. If the
project cannot be read, the dialog says why and offers **Try again**; there is no form and nothing to
save. A save sends only what you changed in the form. Fleet Settings shows a dash for such a seat, the
folder-trust list in Settings says "Not known", and a launch reads the project first.

Generated engine config files are written by replacing a complete file, so an interrupted write
does not leave a truncated carrier. TangleClaw refuses a read-only target and follows a symlink
chain to its final file rather than replacing a link; a symlink loop is refused. Fix the file's
permissions or link target before retrying an engine-setting change.

**A fleet decides its seats' engine, model, effort and launch mode (#4264).** A project group whose
**⚙ Fleet Settings** have been saved is a governed fleet, and you change these four values of its
seats there. A seat's Project Settings show them read-only, name the fleet and have a button that
opens Fleet Settings with that seat selected. The engine pickers in the chat header, in the sidebar
and on the Overview become the same button, and the session page's settings link there. A project
that is only in a shared-document group keeps its own pickers.

In Fleet Settings, select the seats and choose the values from lists. The engine decides which models
and launch modes are listed, and the model which efforts. **— unchanged —** leaves a value as each
seat has it, and **engine default** clears it. Choosing another engine starts model, effort and launch
mode over. A launch mode that carries a warning, and that no picker would show at launch, asks once
more and names the seats. A coordinator session or the Admin-PM cannot give that answer for a
seat: if one of them sets such a mode on it, it is refused and told that only you can allow it
(#4316). A seat in two governed fleets can be changed in either: the last change counts, and the page
names the other fleet before you apply. A project that leaves a fleet keeps its values, and its own
settings can change them again.

Archived projects are left out of the seat list. **Show archived** lists them; they cannot be
selected.

Some changes come from elsewhere and are not locked: a session changing its own project, a fleet
coordinator or a delegate acting within its grant, and the move away from a retired model in Global
Settings.

**Release mode and group authority.** Project Settings offers **Agent** (cut when release checks
pass), **Operator** (pause the wrap for your Cut or Hold choice), and **Off** (the project handles
versioning itself). An unconfigured project starts in Operator mode. The old `auto` and `ask`
config values still read as Agent and Operator respectively. In a project group, the first member
set to Agent or Operator claims release authority. A second member cannot take that mode while
another holds the authority: the save returns `409 CONFLICT` and names the owner. To transfer or
clear authority, open the group's settings and choose **Release authority** there. A non-owner's
wrap cannot cut a release even if its project file says Agent or Operator. An unconfigured
non-owner resolves to Off. See [configuration reference](configuration-reference.md#per-project-configuration-projectjson)
for the saved settings (#1697, #1701, #1702).

### Auto-Detection of Existing Projects

During the setup wizard, TangleClaw scans your `projectsDir` for directories that have:

- A `.tangleclaw/project.json` file
- A git repository (one with a branch)
- A common project manifest — `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`,
  `Makefile`, `Gemfile`, `pom.xml`, `build.gradle`, `CMakeLists.txt`, `setup.py`,
  `composer.json` or `mix.exs`

These are pre-ticked for batch attachment during setup. Every other subdirectory is still listed,
just unticked — so you can attach something the markers do not recognise.

**macOS: if the scan reports that the directory did not respond.** `~/Documents`, `~/Desktop` and
`~/Downloads` are protected by macOS privacy controls (TCC). TangleClaw runs as a background
service, which has no way to ask you for access, so a read of a protected directory does not fail —
it simply never finishes. Either grant Full Disk Access to your `node` binary (System Settings →
Privacy & Security → Full Disk Access), or keep your projects somewhere outside those three
directories. The scan gives up after five seconds and tells you which it was, rather than waiting
forever.

**After you grant access, you may wait up to half a minute for the dashboard to notice.** The
project list stops re-reading a directory that has not answered — otherwise it would retry every
ten seconds forever, and each attempt leaves a stuck process behind. It tries again on its own,
starting half a minute after the last failure and backing off to at most five minutes if the
directory keeps failing. **You do not need to restart anything**; the list fills in by itself on
the next attempt that succeeds. The wizard's Scan and Create buttons are not affected — those
always read the directory for real, because you just asked them to.

### Marking Generated Files With the Project's Name

A project can mark the files TangleClaw generates for it with one comment line naming the project,
so a file found later can be traced back to the project that produced it. Open the project's
**Settings** and turn on **Mark generated files with this project's name**. It is off by default,
and while it is off every file is exactly what it would otherwise be.

The line reads `Built by TangleClaw (Project: <name>)` unless you type your own in **Provenance
line**. Only `{project}` and `{engine}` may be filled in, and a preview under the field shows the
result. Clear the field to go back to the default.

The line goes only on files TangleClaw writes whole and keeps private:

- the session prime and re-entry notes in `.tangleclaw/`, which exist only while silent prime is on;
- the UI wrap advisory in `.tangleclaw/`;
- a `.codex.yaml` or `.aider.conf.yml` that git ignores. If one becomes tracked, it loses the line
  the next time it is regenerated.

It never goes on `CLAUDE.md`, `AGENTS.md`, or any other file you own or commit. OpenClaw has no
config file, so there only the files in `.tangleclaw/` carry it.

Saving the setting rewrites nothing. Each file picks up the change the next time TangleClaw
regenerates it, which is usually the next session launch. An agent can see what the setting reaches
with `tc capabilities`, which reports it read-only.

## Sessions

In the Fleet Shell you talk to a session in its **Chat**, with an optional **True Raw CLI** view; **Chat history and recents** finds earlier conversations. The Classic View opens the **Session page** with the terminal itself. Its **Session tools** are the command bar, peek, copy and paste, upload and the secure clipboard. **Kill session** ends a session at once, without a wrap.

Admin-Claude, Admin-Codex, Admin-AGY and Admin-Grok open read-only, even from a direct link. Select **Enable input** and confirm before typing, pasting or sending a command. Switching seats or hiding the page ends that permission. Select **Open read-only** to reconnect.

Sessions are the core of TangleClaw — they're how you interact with AI engines on your projects.

### Seeing the live CLI in Modern

Chat opens by default. Expand **Chat activity** for tucked replies, reply filters and Switchboard traffic. The Medusa indicator takes you there.

Choose **True Raw CLI** for the live terminal of a running session. **Anyone looking at your screen can see unfiltered output, including secrets.** Check who can see your screen before confirming. The first connection is view only. **Full Screen** gives the terminal more room. Choose **Enable input** and confirm separately to send keystrokes and pasted text directly to the session. **Stop input** closes that connection and requests a new view-only connection. **Back to Chat** closes the terminal.

Screen-Share Privacy Mode blocks access and closes an open terminal. Changing sessions, hiding the tab, losing the connection or reloading also ends access. Reopen deliberately each time. The dashboard never remembers permission to type.

This view requires a signed-in operator, a verified managed terminal runtime and one tmux window in the current launch. Split panes in that window are supported. Sessions with multiple tmux windows are unavailable because attaching could resize another window. The Classic terminal remains a separate control. When a wake warning offers **Inspect CLI**, it scrolls to the already connected terminal.

### Launching a Session

Tap the **Launch** button on a project card. TangleClaw:

1. Generates a prime prompt from project state, active learnings, and last session summary
2. Creates a tmux session
3. Launches the selected AI engine inside it
4. Injects the prime prompt (if the engine supports it)
5. Redirects you to the session wrapper

### Launch readiness before ordinary work

A newly launched session finishes its startup steps before TangleClaw treats it as ready for ordinary tasks. While it starts, the session banner and project card show **Starting** with a step cursor. If startup needs attention, the banner names the blocker and the project card shows a **Needs attention** badge. Once the session is ready, the startup banner and project card badge disappear; `GET /api/sessions/:name/status` reports `startupReadiness.state: "ready"`. While it is starting or needs attention, the session page leaves a typed ordinary command in place instead of sending it. The server also refuses ordinary task commands with `STARTUP_NOT_READY`, and Medusa holds task-triggering nudges. An explicit startup intervention can still be sent to resolve the blocker (#1633).

Read the launch sequence in its stated order: banner, sequence, freshness and attestation, then propose the first action and stop. The prime, kickoff, and attestation pages use this same ordering (#1693). `tc start ready` is the fence after the steps have been read and acknowledged at the current revision. The attestation must state the preflight verdict shown in step 3; if it does not match, reread that step rather than guessing. READY records a durable receipt, and a later rule or shared-document drift is recorded as a separate reconciliation without changing the original READY (#1877, #2191).

In **Launch readiness**, the unready monitor shows its latest verdict and time beside the nudge count. A verdict such as `pane-busy` explains why no nudge was sent; `nudged` and `already-nudged` distinguish delivery from a repeat check (#1596). Before that, TangleClaw asks a new session to read its launch context as soon as its screen stands still. It keeps looking for that moment until the unready window opens, 10 minutes after the launch by default (#4144). For a pull-pointer prime that contains no rule text, the panel still shows whether its paste was delivered, rejected, timed out, withheld before the readiness gate, or lost its pane. That paste outcome is separate from the rule-delivery ledger (#1597).

If a handoff is damaged, corrupt, behind, or unclassified, the launch row shows the warning even when there is no applicable launch sequence. An active session in operator-cleared recovery offers **Clear recovery** to the operator; an ended session keeps the explanation but has no Clear button because clearing it cannot resume an ended session. A new session has its own launch and recovery decision (#1623).

A handoff from the previous session may carry a different Medusa workspace id: each launch receives a fresh one. Preflight matches the handoff's project identity and keeps the previous workspace id only for diagnosis. If a staged handoff file cannot be read, the launch log names the publication and read failure, and the gathered launch context lists it under `skippedStagedFiles` (#1611, #1682). Startup fire, recovery clear, and startup-prompt save use the same operator proof handling, including on an install without a login; the server still decides whether the requested action is authorized (#2148).

### The `tc` command

`tc` is the command a session uses to talk to TangleClaw from inside its own terminal. The AI
engine running in the session uses it, not you: to read its launch context, see who it is, send and
read switchboard messages, report what it is doing, and check whether a branch is safe to delete.
TangleClaw normally puts it on the session's `PATH` and exports the identity and API variables its
verbs need. `tc` does not guess those variables, so its verbs work only in a session TangleClaw
launched. `tc --help` answers anywhere, before it reads any of them: it lists every verb on the
install you are running, and the [`tc` command reference](tc-cli-reference.md) describes each one.

### The Session Wrapper

The session wrapper is your interface to the running AI session.

#### Banner

The top banner shows:

- **Back link** — return to the landing page
- **Project name** and **version**
- **Status dot** — green (connected), red (disconnected), with a breathing animation
- **Engine badge** — which engine is running; its colour follows the engine's published status (green operational, amber degraded, red outage)
- **Group pill** — the project group this project belongs to; in two or more groups, one pill counts them ("3 groups") and its popover lists each group with its members
- **Your name** — who is signed in to TangleClaw; click it for **Sign out**. On a phone the pill is the 👤 icon alone. Not shown on an install with no login
- **Pending permission requests** — when this project has requests awaiting a decision, a chip opens a panel with each request's scope and **Grant** or **Refuse**. The chip disappears after the pending requests are decided.

Every pill follows one contract: **hover** shows what kind of thing it is (*Project version*, *Session status*, *AI engine*, *Project group*, *Signed in to TangleClaw*), and **click** shows what it currently says — the engine's status message, the session's connection state, a group's member projects, or who is signed in with a Sign out button. On a phone there is no hover; the click popover repeats the label, so nothing is lost.

On a page 640px wide or less the banner is one row: the back link, the project name, the status dot, **Fleet Shell (v6)**, **Aa** and **☰**. Everything else, including what the **⋯** menu holds on a wider page, is behind **☰**, which opens over the terminal. Tap ☰ again, or the dimmed terminal, to close it; it also closes when you pick an action. A red mark on ☰ means there are unread Medusa messages, a pending permission request or a Medusa error inside (#3858).

#### Terminal Viewport

The terminal fills the main area, showing the ttyd-powered terminal where your AI engine is running. Interact with it directly — type commands, paste text, scroll output.

A session's terminal is 200 columns wide, which is more than a phone can show. On a phone the page keeps all 200 columns, so no line is cut off: swipe sideways to read along a line, up and down to scroll. **Aa** switches to smaller text and back. Held upright, that shows more rows and more of each line; held sideways, whole lines fit on most phones. The choice is remembered for each project (#3858).

A browser window with room for fewer than 120 columns (about 870px at the default text size) works the same way: move sideways with the trackpad, with Shift and the mouse wheel, or with the scrollbar, or switch to smaller text with **Aa**. In a wider window the terminal takes the window's width, and longer lines wrap instead of being cut off (#4119). Everyone who watches a session shares one terminal size. While a page or program narrower than 120 columns is attached to it as well, the terminal stays 200 columns wide, and a window with less room than that cuts longer lines until the narrow one is closed.

#### Command Bar

Open it from the banner's **⋯** menu (**☰** on a phone) → **Command bar** (the ⋯ button stays highlighted while the bar is open). The command bar lets you inject commands without touching the terminal:

- Type a command and tap **Send** (or press Enter)
- **Quick command pills** appear below the input — tap to inject common commands
- Engine-specific slash commands are included as pills (e.g., `/compact`, `/review` for Claude Code)
- Commands are sent to the tmux session via `send-keys`

The global `quickCommands` setting must be a list of objects with string `label` and `command`
fields. An invalid list is refused when saved, so it cannot break the command pills.

Direct command submissions through `POST /api/sessions/:project/command` reserve leading `/` input for the operator. A peer project or the Admin-PM gets `403 SLASH_COMMAND_OPERATOR_ONLY` for one, even if its launch is verified. When a peer or Admin-PM submits ordinary input, TangleClaw adds a sender line from its verified launch rather than trusting text in the request, and the response includes a submission receipt naming the verified caller and submission time. The caller's command can use the full 4,096-character limit; the server-added sender line does not consume that allowance (#2402). The command bar's operator slash-command pills remain available.

#### Peek

Tap **⋯** (**☰** on a phone) → **Peek** in the session banner (on the dashboard, the eye icon on a project card) to open a bottom drawer showing the last few lines of terminal output. This lets you check on progress without scrolling through the terminal. Tap refresh to update. The drawer's **Copy** button puts the whole peek text on your device's clipboard — on a phone, where the terminal itself can't be selected, this is the way to grab output (#438).

#### Copy

Tap **Copy** in the banner to put the last terminal selection on *your* device's clipboard (#438). A drag inside the terminal is copied by the engine's TUI on the TangleClaw host — it lands in the host's clipboard and in a tmux buffer, never on the phone or laptop you are viewing from. Desktop has the Option-drag gesture for a local copy (#431); touch devices have no Option key, so **Copy** reads that newest tmux buffer (`tmux show-buffer`) and hands it to the browser, then reports how many characters it copied. Nothing copied yet — or nothing since the tmux server started — shows "Nothing to copy yet" rather than an empty success. The buffer belongs to the tmux server, not to one session: it is the most recent copy from any TangleClaw session on the host, and TangleClaw's own command injections delete their delivery buffers so they never show up here. On an install upgraded from a version that did not delete them, the first press may return an older buffer (typically a switchboard nudge or command-bar send) until a fresh copy is made in the terminal — TangleClaw does not clear existing buffers, since nothing distinguishes an old delivery from something you copied.

#### Paste (touch devices)

On iPhone and other touch devices a **Paste** button appears in the session banner, on a phone behind **☰** (#402) — iOS has no Cmd-V, and its native long-press Paste menu can't reach the terminal's hidden input, so this button is the paste path. Tap it and the clipboard is read directly (iOS shows its permission bubble the first time) and inserted into the terminal as a proper paste — multi-line text gets the same bracketed-paste framing a desktop Cmd-V would. When the clipboard can't be read directly (plain-HTTP setups have no clipboard API, or you decline the permission), a small **Paste into terminal** box opens instead: long-press the box, choose Paste from the iOS menu, and tap **Insert**. The button only appears on touch devices with a tmux-backed session — desktop keeps its normal Cmd-V.

#### Upload

Tap **Upload** to send a file into the project directory. A file picker opens where you can choose any file (up to 15 MB). For image files, a preview is shown before confirming. The file is base64-encoded and sent via `POST /api/upload`. On success, the upload path is displayed so you can reference it when talking to the AI assistant (e.g., "look at `uploads/screenshot.png`"). Uploaded files are stored in the project's working directory under a managed location.

#### Chime System

When enabled, TangleClaw plays an audio chime when the session stops working and is waiting for you.

It does not simply time silence. TangleClaw reads the pane for the engine's own signals — a turn in flight, a running agent fleet — and additionally requires the transcript to have stopped changing, across consecutive polls and for at least ten seconds. A session blocked on a permission prompt counts as waiting for you, and chimes — on Claude. On antigravity/Gemini CLI a dialog also hides that engine's own at-rest marker, so those sessions still read as working until the dialog clears; that is a limit of what the terminal shows, not a setting.

Two limits worth knowing:

- **A tool call that prints nothing looks exactly like a session waiting**, to this or any reader of the terminal. The chime can still ring early during a long silent step.
- **Engines with no captured idle signature** (anything outside Claude and antigravity/Gemini CLI) fall back to the older behaviour: silence for ten seconds. The session status reports `idleReason` beginning `staleness:` when that is what answered, so the fallback is visible rather than assumed.

- Uses Web Audio API for reliable mobile playback
- Toggle with the bell in the session banner — one tap, lit while the chime is on
- Global Settings carries a **Global chime mute** that silences every session regardless
- Works on both iOS and Android

#### Settings

The settings modal lets you configure:

- **Poll interval** — how often to check session status (2s–30s)
- **Engine selector** — switch engine for next session
- **Mouse mode** — toggle tmux mouse mode on/off
- **Account** — who is signed in, and **Sign out** (see below)

#### Changing your login

**The password you sign in to TangleClaw with** belongs to your TangleClaw account. Change it in
global settings → **Your account**: enter the current password and a new one (at least 12 characters,
not a common password, not containing your username). This browser stays signed in; every other
browser signed in to your account is signed out. Your recovery codes keep working.

Forgotten the current password? Set a new one with a recovery code from the sign-in page, or at a
terminal on the machine with `node scripts/reset-admin.js --store --user <name>` (see
[Getting back into TangleClaw](recovery.md)). Either one signs out every browser on the account.

An operator at the host terminal can disable an account without deleting it using
`node scripts/reset-admin.js --disable --user <name>`. This signs that account out everywhere and
deletes its recovery codes. The command refuses to disable the last enabled account unless
`--force` is supplied; its count and write are protected by one transaction. Re-enable an account
with `node scripts/reset-admin.js --store --user <name>`. For a preview, add `--dry-run` to the
disable command. A predicted refusal exits 1, as it does for `--create-gate --dry-run`, so a
script does not mistake a refused preview for success (#1458, #1286).

#### Adding a login later

On an install with no login — you chose to finish setup without one, or it predates the login —
global settings → **Your account** says no one is signed in and offers **Add a login**. The first press
explains what happens; the second turns the login on and takes you to the sign-in page, where you
create your account (and are shown its recovery codes) or, if an account was already made at a
terminal, sign in with it. From then on every page asks for a password. Turning the login back off is
not offered from settings.

While no login is in force, the landing page says so in a standing notice under the dashboard bar:
the actions that grant or widen authority over sessions (approving session rules, changing the global
rules, granting coordinator roles, releasing a HOLD, choosing a project's recovery mode, changing the
startup prompt, and the rest of the routes listed in the configuration reference) are refused until a
login is turned on and you are signed in. Its **Add a login** button opens global settings at **Your
account**. The notice has no dismiss: it goes away on the page's next check once the login is in
force. It does not show while TangleClaw's login is stood down behind Caddy's password (fallback);
the dashboard bar's warning covers that case.

It is refused where the sign-in page could not let you in: every account on the install is disabled,
or the install once had an account that is now missing and you are not on the machine itself. Each
refusal names the terminal command that fixes it.

#### Signing out

**Sign out**, beside your name in the dashboard header (and under **Account** in a session page's
settings), ends this browser's session and goes to the sign-in page. Global settings → **Your account**
→ **Sign out everywhere** ends every session your account holds, this one included — use it after
losing a device or signing in on a machine you do not control.

**Caddy's password** — the browser pop-up that asks before any page loads — exists only on an install
where Caddy's `basic_auth` still stands in front of TangleClaw: before the first account exists, or
during a fallback. Global settings has a **Caddy password** section for changing it. It appears only
where that password is actually in force; where it is not, it says so and names the account routes
above.

Two things to know before you use it:

- **Saving signs you out of Caddy.** A browser cannot be handed new credentials, so the next page you
  load asks for the new password. Have it to hand before saving.
- **The username cannot be changed here.** It names *which* login to re-hash rather than setting one,
  so changing it in this form would leave the gate on the old name. To change a username, or to
  recover a login you have lost entirely, run `node scripts/reset-admin.js` at a terminal on the
  machine — a reset that lives behind the gate cannot help someone the gate has locked out.

There is no "current password" field, and that is deliberate rather than an oversight: the tools
available here can hash a password but cannot verify one against a stored hash, and a field that
does not check anything is theatre. What authenticates the change is that Caddy already asked you
for the current password to let you reach this screen.

#### Recovery codes

If you forget the password you sign in to TangleClaw with, a **recovery code** sets a new one from the
sign-in page — no terminal needed. Follow **Forgot your password? Use a recovery code**, enter one
code and a new password, and you are signed in.

- **You get a set of eight when you create your account.** They are shown once. Save them somewhere
  safe and apart from the device you sign in on — a password manager or printed paper.
- **Each code works once.** Using one signs out every other browser on that account, and the
  dashboard then shows a notice saying a code was used, when, and from where. Choose **That was me**
  to clear it. If it was not you, whoever used the code chose your password: set one only you know
  with another code, or with `node scripts/reset-admin.js --store --user <name>` on the machine, and
  generate new codes straight away.
- **Settings → Recovery codes** shows how many you have left and generates a new set. Generating asks
  for your current password, and the old set stops working at once.
- Accounts created at a terminal or by the setup wizard start with no codes — generate them in
  Settings.
- A code cannot turn a disabled account back on, and it cannot fix a broken login gate. For those,
  and if you lose your codes, see [Getting back into TangleClaw](recovery.md). Resetting an account at
  the terminal (`node scripts/reset-admin.js --store --user <name>`) deletes its codes; generate a new
  set once signed in.

See the [Configuration Reference](configuration-reference.md) for all config fields and API endpoints.

#### Wrapping a Session

When Admin-PM wraps, the optional `learning` step saves redacted notes in `memory/learnings.md`
and proposes help topics in `memory/kb-gap-proposals.json`. Only the Operator and the live
Admin-PM can read these files through `GET /api/master/learnings`. A failure in this step
appears in the API response and the wrap continues. The proposals await human review.

Tap **Wrap** to trigger the session wrap. This:

1. Executes the wrap pipeline's steps
2. Captures session output (summary, next steps, learnings)
3. Records the wrap in the database
4. Ends the session
5. Shows the ended bar, with **Back to Projects**, **Restart Session** and **Stay**

**Restart Session** starts the next session of the same project from the page you are on, with no
trip through the landing page (#1637). It launches the way the landing page does, with the
project's default launch mode, and the new session resumes from the handoff this wrap published.
The button appears only when TangleClaw can confirm the wrap ended the session. After a session
that was killed or crashed, the bar keeps its 10-second return to the landing page instead. If the launch is refused, the reason appears beside
the button. After a STOP you can press it again once the STOP is lifted. Stranded wraps or a tunnel
conflict have to be resolved from Back to Projects. If TangleClaw can't tell whether the launch
started (the connection dropped, or no answer came within a minute), it checks before letting you
try again, so one press never starts two sessions.

If a `deletePassword` is configured, you'll need to enter it to wrap.

**Watching it run.** As soon as the pipeline starts, a panel opens under the **Wrap** button with every step listed and paints each one as it happens — *Running* while a step is in flight, then *Done*, *Skipped*, or *Blocked* with the step's own output — and its banner says which step of how many the wrap is on. The panel does not dim the page, so the terminal stays visible and usable beside it; on a phone it is a sheet over the bottom of the screen. Close it with **×**, Escape or the Wrap button whenever you want the whole terminal: the wrap keeps running, and the Wrap button itself shows the progress, for example **Wrapping 4/12 · 1:42** (the current step, the step count, and how long that step has run). A step still running after two minutes turns the button amber with a ⚠, and its row says *Taking long — check the terminal*. Click the Wrap button to open the panel again. Nothing is decidable until the run ends, so Retry and Done appear only with the final report. If the live feed drops for good, the banner says *live progress unavailable* and the report still arrives, exactly as it would without the feed.

**Keeping the session running.** A wrap that completes ends the session unless it is told to keep it. The wrap dialog's **Keep the session running** box says so for one wrap. The project's **Keep the session running after a wrap** setting (settings modal) is what a wrap inherits when whoever started it did not say, such as another session, the Project Manager or a script. The dialog opens pre-ticked from that setting, and unticking it ends the session for that wrap. From its first moment the panel says what the run will do *if it completes*: "If this wrap completes, it will end the session (project setting)". A wrap that stops, fails or is cancelled always leaves the session running.

**Automated or manual.** The dialog's confirm button is **Wrap (Automated)** by default. An automated wrap keeps files that were already uncommitted when the session started out of the commit without asking, and holds that mode for every Retry of the wrap, including after a page reload. It changes nothing else. A credential match, the offer to stop tracking TangleClaw state, the password, a halting preflight, and the one-wrap-at-a-time rule all still stop the wrap or ask you, exactly as before. Tick **Advanced manual** to run the existing step-by-step wrap instead; the button then reads **Wrap (manual)**, and every new dialog starts automated again. Advanced manual drops only the automated mode. Your other choices keep their usual behavior: with **Keep the session running** ticked, a wrap keeps the files that were already uncommitted when the session started out of the commit, in manual mode too. The fleet sidebar's **Wrap (Automated)** runs the same automated mode. When a wrap asks about uncommitted files, **Include all** and **Leave all** under the list answer only the files you have not answered and can change; they never overwrite a choice you already made. Include all never picks a file that matched a credential rule, one upstream already has its own version of or could not check, or one the wrap recommends keeping local. The line beside the buttons names each file it left for you, and why. Neither button retries by itself: press Retry when the list is how you want it.

**Hiding versus cancelling.** While a wrap runs, **Hide** only closes the panel. The wrap keeps going, and the **Wrap** button reopens it. **Cancel wrap** stops it at the next step boundary. The step already running finishes first, and the panel names it. You can cancel only until the commit step starts. From then on the wrap may already have branched, committed, pushed or opened a PR, so Cancel gives way to "Past the point of cancellation; the wrap continues", naming the step it is on. A cancelled wrap makes no commit, branch, push, PR or auto-merge, and the session stays running. It does **not** undo the steps that already ran, so uncommitted edits or local state they wrote may remain. The report lists those steps.

**When a wrap stops and needs you.** A wrap that is blocked or fails leaves its session running and waits for your answer. The lane says **wrap blocked** (or **wrap failed**) in the sidebar, on the Fleet & Workspace Overview and above its chat, with the step it stopped at, for as long as it waits. A page that is open when it happens also shows a notice. **Resolve wrap** opens that wrap's report on the session page, where you find Include/Leave, Skip & note and Retry. Opening the report starts nothing. If the wrap has been answered in the meantime, or another one has started, the page says that this wrap is no longer open. To go on without wrapping, choose **Keep working without a wrap** in the report. The mark then goes away on every device. Nothing is committed, deleted or undone, so changes the wrap already made stay in the folder, and your next wrap starts afresh. A restart of TangleClaw also ends the mark, because a stopped wrap is held in memory only.

Files you attach in a session's chat are kept in the project under `.tangleclaw/secrets/`, and git ignores them there, so a wrap neither asks about them nor commits them. A file there that is already committed stays tracked, and its changes still show. If the project is a folder inside a larger repository, TangleClaw sets no ignore rule and a wrap still asks. Ignored files do not protect a folder: `git worktree remove` typed by hand deletes a worktree together with them, without asking.

**Long content steps.** The wait for an AI content step grows with the number of plan files in the project, up to 20 minutes for a large repository. If a step uses more than 80% of its budget and then completes, its row reports a warning; the warning does not mean it failed. A timed-out shell step stops its whole process group before the wrap proceeds. If TangleClaw cannot confirm every process stopped, the result says so rather than reporting a clean stop. The separate **Ask the session to fix this** watch still has its own shorter wait, so it may time out before a scaled content step would; read the terminal before deciding whether to retry.

**Messages and commands during a wrap.** The command bar refuses to send a command into a session while that project's wrap is running; try again after the wrap settles. Medusa messages that arrived but were not handled before a wrap ended the session are carried to the project's next session instead of being discarded.

**Plan and handoff continuity.** If the project has one build plan and its cited issues are all shipped, the priming step skips that plan instead of rolling it again. A saved `activePlan` pointing to a missing, archived or completed plan is cleared as part of the wrap, then normal plan selection continues; multiple live plans still require a choice. For a Claude session, live `.prawduct/.handoff-notes.md` are mirrored during wrap and shown by the next SessionStart hook. The mirror is removed only after that hook reads it successfully.

**Did the next session get this wrap?** A wrap that finishes normally publishes a handoff, and the next launch resumes from that publication. When a finished wrap's handoff was *not* published — a newer one was already current, the session ended before the wrap could record it, or the handoff step never ran — the drawer says **Wrap finished — handoff NOT published** with the reason, because the next session will start from an older handoff (#1675). A failed or stranded wrap PR keeps its own banner, which is worse, and names the handoff in its detail. The next session's resume proposal opens with where it came from: the publication's id, its session, the exact time it was staged and the launch verdict. When that is older than the latest session (a session crashed after it, for example), or when there is no publication and it comes from the unbound continuity index or a session summary, the proposal says so before suggesting anything. `tc start status` in that session prints the publication id and digest it read.

**New files wait for your answer.** A wrap commits the session's edits to files the project already tracks without asking. A file new to the repository is different, because a scratch script, a query dump and a real new module look the same to a wrap. A new file the session created and never committed appears in the files row as "new to the repository and never committed", and goes into the wrap only if you choose **Include**. **Leave** keeps it on disk, uncommitted. A new file the session staged with `git add` is asked about too, because staging is not a decision to publish. Files a wrap step writes itself, such as the changelog promotion, are not asked about, and neither are the files TangleClaw writes into every project: `.tangleclaw/project.json` and the engine's config file. The wrap commit and its PR list every file they carry beyond the wrap's own: the session's files, and separately the ones you included.

**A draft at the prompt is kept, not lost.** When TangleClaw types into a session (a switchboard nudge, a command-bar send, a wrap prompt), it first clears whatever is typed but not sent, because the paste would otherwise be submitted joined to it. For Claude Code, Codex and Antigravity, a draft it finds there is saved first to a private file under `~/.tangleclaw/drafts/`, one per session attempt, holding the last 20 and deleted 7 days after the session ends. The log records only a reference to the saved draft (`draftRef`) and its size, never the text. For an engine TangleClaw cannot read the prompt of, such as Aider or OpenClaw, the prompt is still cleared, and the log says the draft could not be captured.

**Wrapping a Prawduct project from another engine.** Prawduct runs only inside Claude Code. When a project that is onboarded to Prawduct is wrapped from a Codex, Aider, Antigravity or other non-Claude session, the wrap is a checkpoint. It commits the session's work and writes the handoff. When the wrap runs on the base branch, it also pushes a wrap branch and opens its PR, as any wrap does. It does not do three things only Prawduct can authorize: it does not check Prawduct's gates (the preflight row reads **Unavailable** and names the engine), it does not cut a release, and it does not merge. Auto-merge is not armed, and PRs you chose to merge are listed rather than merged. It also leaves the project's `.prawduct/` files out of the commit, and the files row says how many. From its first moment the panel says "It will not merge or release", and the finished banner reads **Wrap checkpointed — merge and release withheld**. The handoff records that the gates were not run, so it is marked degraded. The next Claude session on the project is told to run `/prawduct:doctor` (never `/prawduct:onboard`) before any Prawduct work. Nothing merges the checkpoint's PR or cuts its release automatically afterwards. The PR stays open without auto-merge, and any PR merges you chose in that wrap are not carried forward, so merge them, and cut the release, from a Claude session.

**Choosing the version bump.** The wrap dialog has a **Version bump** selector: *Auto*, *Patch*, *Minor*, or *Major*. Auto (the default) derives the bump from your `CHANGELOG.md` `[Unreleased]` content — `### Added`/`### Changed` mean minor, `### Fixed`-only means patch, a `BREAKING` marker means major. Pick an explicit level when the CHANGELOG can't imply what you want — for example a release train where the bump belongs at promote time rather than at session end. Your choice is reapplied if the wrap blocks and you retry, and resets to Auto the next time you open the dialog.

**Did it actually ship?** A wrap that commits has not necessarily *released*. When the wrap opens a PR (see protected branches below), the version bump and CHANGELOG promotion only reach `main` once that PR merges — which happens after its checks pass, and never if a required check fails. The drawer says which of these is true:

- **Wrap shipped — PR merged** — the release landed.
- **Release pending checks** — the PR hasn't merged yet; it lands when its checks pass. A PR whose required check is still *running* shows this, not "blocked" — armed auto-merge will land it once the check goes green.
- **PR open, waiting to be merged** — the PR hasn't merged and passing checks will not land it: the project works under a coordinator (see protected branches below), so the wrap armed no auto-merge and the banner says who merges it.
- **Release BLOCKED, did not ship** — a required check actually *failed*, or the branch has merge conflicts. **This is a failure**: the wrap's version bump is stranded on an unmerged branch. Fix the PR, then merge it.
- **Release not confirmed** — TangleClaw couldn't reach GitHub (no `gh`, not signed in). The outcome is genuinely unknown, not assumed good.

Use **Recheck release** in the drawer to re-query at any time — checks usually take longer than the wrap itself, so "pending" right after a wrap is normal, and Recheck flips it to "shipped" once the check passes and auto-merge lands.

**The governance preflight.** In a project that uses [prawduct](https://github.com/brookstalley/prawduct), the first step of every wrap asks prawduct for the verdict its Stop hook would give at session end — *before* any later step writes to a file. That block used to arrive halfway down the pipeline, after the changelog and version bump had already been written, leaving a half-applied wrap to sort out. **It is advisory by default:** an unmet gate is shown with prawduct's own block text and the wrap goes on, finishing as *completed with warnings*. Nothing needs a retry — the wrap's commit landed. To make an unmet gate stop the wrap instead, set `wrapStepOverrides.preflight.blocker` to `true` in the project's `.tangleclaw/project.json`; the wrap then halts at the door with your files untouched. A project with no `.prawduct/` directory skips the step without running anything.

If TangleClaw can't find prawduct's hook, or the probe is killed or refuses to run, the step reports a **skip that says the gates were not measured** — never a clean verdict for a check that never happened.

When a preflight set to block does stop the wrap, its row offers three ways on: **Ask the session to satisfy this** sends prawduct's block text to the session (see *Handing a fix to the session* below); **Copy block text** copies it for you to act on; and **Wrap anyway** retries past the gate. Wrap anyway holds for the rest of that wrap, is recorded in the commit body as the gates being *passed over*, and never reports them as clear. TangleClaw does not write prawduct's waiver file for you.

**Steps that were skipped.** If any wrap steps skipped, the drawer shows *"Skipped N of M steps"* with the reason for each, so a wrap that quietly did nothing doesn't look the same as one that did everything.

**Handing a fix to the session.** A blocked content step (changelog, learnings, memory) or a blocking preflight has an **Ask the session to fix this** button under *How to fix this*. It sends the fix to the session that ran the wrap and watches the terminal for the session to say it has finished. The row reads *Fixing in the session · 0:42* meanwhile, and so does the Wrap button (*Fixing · 0:42*), so you can close the panel and watch the terminal. When the session prints its completion line, the row says it finished and Retry lights up as **Ready: Retry** — read the session's reply first, since it may have decided the step needs a *Skip & note* rather than an entry. If the terminal goes quiet for a minute without that line, the row says the session **may be waiting on you** (and the Wrap button reads *Check terminal*): a session often stops to ask a question. TangleClaw keeps watching, so when you answer and the session finishes, Retry still lights up. If the session keeps working for five minutes without the line, the row says so and the button lets you send the fix again. Retry always works; the light is only a cue.

**When a step insists a file changed.** The steps that write your `CHANGELOG.md` and `.tangleclaw/memories/learnings.md` now check that the file actually changed. If the AI reports done without editing it, the wrap stops and asks you to decide rather than reporting success. If there's genuinely nothing to record, tick **Skip & note** — the skip is recorded in the commit body. (Retry only helps if the AI never acted; a retry looks for a *new* change, so it will stop again on an edit that already landed — and any edit already on disk still gets committed.)

**Wrap commits and protected branches.** When a wrap fires while the project is checked out on `main`/`master`, the commit step auto-branches to `wrap/<timestamp>-<project>` and commits there — and then closes the loop automatically: it pushes the wrap branch, opens a PR back to the original branch, and arms GitHub auto-merge (`--auto --squash` by default, `--delete-branch`; branch protection still gates). The merge flag is `--squash` unless the project configures `wrapMergeMethod: "merge"` or `"rebase"` in `.tangleclaw/project.json`, or states a `PR merge strategy` in `.prawduct/artifacts/project-preferences.md`. The commit row in the wrap drawer shows the outcome (e.g. `wrap PR auto-merge armed`). If any part fails — no `origin` remote, `gh` missing, auto-merge disabled on the repo — the wrap still completes and the drawer shows what to do; the checkout stays on the wrap branch so the dangling commit is visible. Opt out per project with `wrapAutoPrEnabled: false` in `<project>/.tangleclaw/project.json` if a project must never have automated pushes or PRs. **A project that works under a coordinator never has auto-merge armed by a wrap.** If its settings name one (`workloadNudge.coordinatorProject`, see the [configuration reference](configuration-reference.md)), the wrap still pushes the branch and opens the PR, but leaves it open with a *Who merges this* section naming the coordinator; the commit row names who merges first (`<coordinator> merges this wrap PR; auto-merge not armed`, or `who merges this wrap PR is unknown: <reason>`), nothing is shown under *How to fix this* because nothing needs fixing, the status banner gives the full sentence once the PR reads pending, and the checkout stays on the wrap branch. A PR the wrap was told to merge is neither pushed to nor enqueued, and its row says why. The wrap also leaves the shared priming file (`.tangleclaw/priming/build-session.md`) as it is, where it would otherwise rewrite the file's *Current build chunk* block from this checkout's plan: the `next-session-prime` row reads skipped and names the coordinator, and the next step belongs in the session's handoff. The same happens when the project's settings or its merge queue cannot be read, so that a project whose role is unknown lands nothing by itself.

**Stranded wraps.** A wrap branch that reached the remote but never got a pull request is *stranded*: its version bump, CHANGELOG promotion and index files are on the remote and haven't reached your base branch. TangleClaw records each one, with the remote, the branch and the wrap commit, and every new session is told about them at start. When there are none, the session is told that in one line. The list for a project is at `GET /api/projects/<id or name>/stranded-wraps`. Once you've dealt with one, acknowledge it with `POST /api/projects/<id or name>/stranded-wraps/ack` and `{"branch": "…", "headSha": "…"}`, using the full commit SHA shown in the list. That call, like the check and open-PR calls, is answered to the operator or to the project's own session, which sends its binding (`x-tangleclaw-project-id`, `x-tangleclaw-launch-id`); a session bound to another project gets `403 OTHER_PROJECT`. The acknowledgement records who you're signed in as and when, and it covers that commit only: if the same branch is stranded again at a new commit, it's listed again. Wraps stranded before this record existed are listed as older records with no commit SHA; acknowledge those with `"headSha": null`. Older records are shown but never counted as blocking (`counts.blocking`).

**Checking against GitHub.** After each launch, TangleClaw asks GitHub about the project's stranded wraps and its `wrap/*` branches, without holding up the launch. A stranded wrap whose branch has since merged, been deleted, or has an open pull request with every check passed is cleared: it leaves the list and stops holding launches. The check also shows two things that never hold anything up: **✕ N red CI** for a wrap pull request with failing checks, and **N no PR** for a `wrap/*` branch on GitHub with no pull request that this machine never recorded (another machine's wrap, for example). The card's detail panel has a **GitHub** row saying when it last checked and what it found, with a **Check now** button. If the check can't run (`gh` isn't installed or signed in, or GitHub can't be reached), nothing is cleared, the card shows **GitHub ?** with the time and reason, and anything shown from an earlier check says when that check was. A project with no `origin`, or one not hosted on github.com, isn't checked and shows no GitHub badge; if it has stranded wraps, the GitHub row says why it can't be checked. The check runs `gh` on the server as the account signed in there.

A stranded wrap nobody has acknowledged holds things up:

- **Launching** the project shows the stranded wraps and one button, **Acknowledge and launch**, which records the acknowledgements and starts the session in one step. Cancel leaves everything as it was. Launches through the API get the same refusal (`409 STRANDED_WRAPS`); see the API reference for the resend.
- **Wrapping** lists them in the wrap dialog, and **Wrap** stays disabled until you tick **Wrap anyway; these stay flagged**. Wrapping anyway doesn't acknowledge them, so they still hold the next launch. If a Retry is refused because a new one appeared, the drawer lists them with the same box.
- **The project card** shows an amber **⚠ N stranded** badge with the number that would hold a launch, and the card's detail panel lists them.

Older records never hold anything up. The Admin-PM is never held up by a project's stranded wraps.

**One wrap at a time, and it survives your connection.** A wrap can run for several minutes (the AI writes changelog, learnings, and memory content mid-pipeline), and it runs entirely server-side — if your connection drops, your phone locks, or you reload the page, **the wrap keeps going**. Don't re-tap Wrap: the page automatically reattaches to the running wrap (you'll see the wrapping bar; the terminal shows the wrap happening) and opens the results drawer when it finishes. Triggering a wrap while one is already running is refused ("wrap already in progress") — that's the guard working, not an error to fight. Restarting TangleClaw while a wrap is running is likewise refused with a confirmation. If it is forced through, TangleClaw records the last step reached and whether commit had started; inspect the files and any PR before retrying an interrupted wrap, especially when commit had begun.

#### Killing a Session

Tap **Kill** to forcefully terminate a session without wrapping. Use this when a session is stuck or you don't need wrap data. Password required if configured. Kill is also available from the project card on the landing page — look for the stop icon in the card row when a session is active.

**From the Fleet view.** Each running lane on the Fleet & Workspace Overview has its own **Wrap** and **Kill**. Neither acts on the first tap: a dialog names the lane, and asks for the password if one is configured. A wrong password ends nothing, and the dialog stays open so you can correct it. The dialog closes as soon as a wrap has started. The lane then shows the step it is on, and what came of the wrap when it is over. **Kill** stays available during a wrap, in case the wrap is stuck. Once a session has ended, the lane says so and offers **▶ Relaunch**. To relaunch on another engine, pick it in the lane's engine list first. If the lane has started another session since you opened the dialog, nothing is sent and the dialog says so.

**From the sidebar.** The status icon beside a lane opens a small menu. While the lane runs it offers **Wrap (Automated)**, **Wrap & Relaunch**, **Kill & Relaunch** and **Kill**, and each opens the same dialog as the lane's own buttons, password included. **Wrap & Relaunch** starts the lane again only once its wrap has worked and ended the session, however long that takes. Until then the lane shows ↻, and its menu offers **Don't relaunch**. Keep the page open meanwhile: the page does the waiting, so a closed or reloaded page starts nothing. If the wrap is blocked, fails or is cancelled, or the server cannot be asked about it, the lane is not started again and the page says why. That stays so after a Retry that works: start the lane yourself then.

**If no answer comes.** After 30 seconds the dialog says that the session may or may not have ended (or that the wrap may or may not have started), and can be closed. Look at the lane before you try again. Nothing is started again after that.

### Session Switchboard (Medusa)

TangleClaw's switchboard lets sessions message **each other** — agent to agent — instead of routing every cross-project question through you.

**Turning it on.** In a project's settings, flip **Enable Medusa session comms** (default off). New sessions of that project then register a switchboard identity at launch; the two-head control in the session banner is the per-session view. Session end (wrap or kill) tears the listener down, so nothing lingers.

**The banner control.** The two facing heads carry listener state — off / connecting / listening / error — with an accessible label (never color alone), an unread badge for inbound mail, and heads that light on arrivals and successful sends. Tap ➤ to compose: the target picker is built from the live roster of other opted-in sessions, and the result is reported honestly — **delivered**, or **queued** when the recipient is offline, never a blanket "sent".

**What the agents themselves do.** Each opted-in session is primed at launch with its workspace id and the API to read mail, mark it handled, send, and list peers. Handled mail leaves the inbox and is acknowledged upstream, so nothing re-delivers after a restart. If a peer session restarted and its workspace id rotated, sends re-resolve against the live roster and retry automatically.

Sending through a project's or the Admin-PM's Medusa route requires a current verified launch for that same participant. A session with a valid launch for another project cannot send as the project named in the URL, and a project cannot send as Admin-PM. A mismatch is refused with `403 SENDER_PROJECT_MISMATCH` before delivery; an ordinary-priority send follows the same rule (#1865, #1875).

A project can set `replyGuidance` to replace the default reply instructions in its Medusa prime, wake nudge, and engine-private carrier. With `suppressNonActionableWakes` enabled, an inbox containing only `shared_doc_updated` system notices stays readable without waking an idle session; a peer-authored message does not qualify for that skip (#2402).

Admin-PM has its own **Skip routine shared document updates** switch in **Admin Fleet Settings**. By default it keeps new routine notices out of the Admin-PM inbox and skips wakes for older notices alone. Saved settings survive upgrades. Turn the switch on and choose **Save** if an older installation still receives these updates. This leaves project subscriptions, direct messages, escalations and requests for your decision unchanged.

**Wake nudges.** When mail arrives for a session that is sitting idle, a wake monitor types a short nudge into its terminal telling it to check the inbox — but only when the pane is *provably* idle: a moving transcript, a running subagent fleet, or a half-typed line in the composer all block the nudge (your unsent draft is preserved, not submitted). A busy session is never interrupted; it simply finds its mail when it next checks.

**Switchboard message waiting.** A session can be listening while its CLI cannot take a nudge. The project session and Admin-PM show a warning when the monitor has seen the same actionable delivery blocked at least twice, at least 90 seconds apart. The warning distinguishes unsent input, uncertain readiness, a busy CLI and a failed read. It shows no draft or message text. A successful nudge ends the warning even if the message is still unread.

Choose **Inspect CLI** to bring an already connected terminal into view. This leaves keyboard focus on the button. With privacy masking on or the terminal unavailable, review the correct session manually when safe. Let work finish and save any draft before clearing it yourself. The monitor retries automatically.

**Nothing goes missing silently.** Every nudge outcome — delivered, failed, or skipped and why — lands in a delivery ledger. `GET /api/medusa/deliveries` answers the fleet question "whose newest mail was never announced," so an unannounced inbox and an empty one are distinguishable.

**Why hasn't a peer picked up?** A sending session can ask: `GET /api/sessions/<project>/medusa/peers/<workspace-id>` (or `tc message status <workspace-id>` from its pane) returns the wake monitor's latest verdict on that peer as a reason code with a plain-language `meaning` — never anything from the peer's screen — with when it was first and last observed. The codes a sender most often sees: `pane-no-prompt` (a dialog, menu or scrolled pane is up; the nudge waits for the prompt to return), `pane-composer-has-input` (someone is typing in its input box), `pane-turn-in-flight` / `pane-writing` (it is working; on Codex 0.161.0 and 0.162.0, which draw no busy row while answering, a screen with a turn drawn above the input box and no `Worked for …` or interrupted row after it is held as mid-turn too. No session of those versions is woken today, admission is tracked under #2222, and the rule reads only the visible screen, so a stall deeper than one screen is not caught), `pane-engine-starting` (its engine's own screen says it is still starting, so nothing is typed into the input box it has already drawn: its header says so, or, on a Codex version that draws no such header, the pane still shows only the rows that version opens or resumes with; the nudge follows once the engine has started), `engine-thread-settling` (its engine has only just reported idle, right after a launch or right after a turn it was seen working on; the nudge follows within a few seconds by itself), `engine-folder-untrusted` (Codex's own config has an entry for the session's folder that does not trust it, so no nudge is typed there; the recipient's operator may set that entry to trusted, which resumes nudges within a few monitor intervals, or leave it and read the mail by hand), `engine-version-mismatch` (the engine server it runs on reports another version than the session was launched on; waiting does not help, and relaunching that session restores its nudges. Installing a newer Codex does not cause this by itself: sessions already running keep getting their nudges), `wake-not-opted-in` (nothing will nudge it), `no-mail` (it has nothing unread), `nudged` (it was told and has not handled the mail yet), `not-observed` (the monitor has not looked yet), and `not-running` for an Admin-PM the monitor last found stopped. A peer that is not a TangleClaw session on this host answers `local: false` — its screen is not visible from here, so no verdict is guessed. The read is gated exactly like the roster. Ledger rows written before the `pane-no-prompt` / `pane-composer-has-input` split carry the older `pane-no-bare-prompt`, which means either of the two.

The **Admin-PM** participates too: its control bar mounts the same switchboard control on its own workspace id, with outbound messaging gated by Admin-PM's access level.

In v5.40.0, the Admin-PM can reply to a Medusa message addressed to its verified launch. A read-only Admin-PM instead receives a nudge to describe the reply the operator needs to send. Shared-document changes also notify a listening Admin-PM whose scope covers that document; if a notice stays unread, a later write sends another after the ten-minute coalescing limit. When a lane asks for operator help, the alert names its sender, priority, age and exchange id; a live coordinator or an opt-out suppresses a direct alert. A recovery notice follows a delivered block alert when the lane becomes unblocked.

Sessions that submit candidates to Admin-PM can run `tc candidate status` (or `tc candidate status <candidate-id>`) to see whether it is waiting, approved, posted or discarded. A submission already wakes Admin-PM. The status is scoped to the submitting project and does not reveal Admin-PM's rewritten message.

**Audit heartbeat callers.** `POST /api/audit/heartbeat` requires either the `audit_secret` Bearer token of a bound OpenClaw connection or an authorized TangleClaw caller. A project session using its verified launch can heartbeat only its own live session; the operator and Admin-PM can name another project's session. OpenClaw's first valid heartbeat or ingested exchange starts the watch, and watches are separated by project as well as session id, so identical remote ids in two projects cannot reset each other's telemetry. A heartbeat does not grant the caller operator or switchboard authority (#2239).

### Scoped permission requests

A project session can request one named permission scope. On that project's session page, open the **Pending permission requests** chip and inspect each request before pressing **Grant** or **Refuse**. The decision is durable and the requesting session receives a one-time receipt live when reachable; it can read the outcome later as well. A reply through the pinned Discord operator bridge can decide a request only when it names that exact request and decision. A general “yes” or “approve all” does not grant anything.

On macOS, a session launched from `~/Documents`, `~/Desktop` or `~/Downloads` may need a tmux server with permission to read that folder. If the default server cannot read it, TangleClaw starts a separate server through Terminal.app and checks that it can read the folder before creating the session there. If that check still fails, launch stops with an error. This does not grant Full Disk Access to TangleClaw's background server; follow the Full Disk Access guidance in [System Health](#system-health-panel) for that separate condition.

### Session History

Each project maintains a session history showing:

- Start time and duration
- Engine used
- Session status (wrapped, killed, crashed)
- Wrap summary (if wrapped)

For OpenClaw remote sessions, see the [OpenClaw Setup Guide](openclaw-setup.md).

## Project Groups and Shared Documents

### Groups

Project groups let you relate projects that share infrastructure or documentation. Create groups from the landing page's Groups panel (collapsible section in the dashboard bar).

### Shared Directory (Auto-Discover)

Each group can have a `sharedDir` — a directory path containing shared `.md` files. On session launch, TangleClaw scans this directory and auto-registers any new markdown files as shared documents. Already-registered files are skipped.

To set up auto-discover:
1. Edit a group and enter the shared directory path
2. Click "Sync" to trigger immediate discovery
3. New `.md` files are registered with `injectIntoConfig: true` and `injectMode: reference`

File names become document names (e.g., `NETWORK.md` becomes "NETWORK").

A session in a project that belongs to the group can also trigger sync via the API, sending its
project binding (see "Who may change shared documents" below):
```
POST /api/groups/<group-id>/sync
```

### Shared Documents

Shared documents are markdown files registered to a group. When a project belongs to a group, injectable shared docs appear in the project's engine config at session launch.

### Document Locking

Before editing a shared document's contents, lock it to prevent conflicts:
```
POST /api/shared-docs/<doc-id>/lock
x-tangleclaw-project-id: $TANGLECLAW_PROJECT_ID
x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID
{ "sessionId": <your-session-id>, "projectName": "my-project", "ttlMinutes": 30 }
```
A session locks only in its own name: `sessionId` and `projectName` must be the session and project
its launch binding verifies (`tc whoami` prints both), or the lock is refused with **403**
`LOCK_CALLER_MISMATCH` and nothing is written. The operator can name any session. `ttlMinutes` is
optional, a whole number from 1 to 120 (default 30), or the request is refused with **400**. Locks
expire when their time runs out and are auto-released when sessions wrap or are killed. A lock cannot
be renewed: a longer edit unlocks and locks again.

### Who may change shared documents

A session sends its project binding (the two headers above, both exported into every pane) on
every groups and shared-docs request, and is answered only for the groups its project belongs to;
another group's documents answer `404`. Within its own groups a session can register a document,
lock and unlock one, notify its readers, and sync the shared directory.

Changing a document's registration (its file path, name or injection settings), deleting one, and
creating, changing or deleting a group or its members are yours alone, from the dashboard. A session
that tries gets `403 OPERATOR_ONLY`, because a document's file path decides what is injected into
every member project's engine config. The Admin-PM reads every group and changes nothing.

### Served Plan Documents

Every plan or design doc a session writes to `<project>/.tangleclaw/plans/<name>.md` (or the legacy `.claude/plans/`) is served by TangleClaw at a stable URL — `/plans/<projectId>/<name>.md` — rendered as a page that follows your device's light/dark theme, with tables and code scrolling sideways inside their own box rather than the whole page. It sits behind the same access gate as the dashboard (the Caddy login in caddy mode; loopback/tailnet reach in direct mode), so the link opens from your phone and from nowhere it shouldn't. This is the floor every engine gets: a Gemini, Codex or Antigravity session can hand back a link, not just a file path, and Claude Code may still publish its richer Artifacts on top.

- The link stays the same as the file changes; reload to read the latest.
- A plan moved to `plans/archive/` answers 404 with **Plan archived**, so a stale link says why it stopped working.
- A plan is addressed by its file name alone — a path, `..`, or a symlink pointing outside the plans directory is refused.
- Sessions discover the links with `GET /api/projects/<projectId>/plans` (numeric id or project name), which returns every plan with its URL on the host you reach TangleClaw on — never `localhost`, and `url: null` with a note when TangleClaw cannot tell which host that is. `tc capabilities` names the endpoint.
- Raw HTML in a plan is shown as text, never rendered. The one styled block is a **train card**: a fenced block tagged `tc-train` whose body is one JSON object. The card shows a 🚂 row of issue cars, green when closed, and under it the train's name, a closed/total count and an optional `verified` badge. Clicking the name row expands the thesis, the issue table and the sequencing note. The Roadmap Board uses these cards. When the block gives an `href`, the 🚂 itself is a link to it, named for assistive technology (for example "Train 31 milestone on GitHub"); with no `href` it stays a plain icon.

  ````
  ```tc-train
  {"train": 1, "title": "First Install, Completed", "href": "https://github.com/<owner>/<repo>/milestone/5",
   "verified": true, "thesis": "Markdown *inline* marks allowed.",
   "cars": [{"issue": 411, "closed": false, "href": "https://github.com/<owner>/<repo>/issues/411",
             "type": "bug", "title": "Issue title"}],
   "sequencing": "Optional note."}
  ```
  ````

  Every value is escaped. Links must be absolute `https://` URLs, unknown keys are refused, and the closed/total count is computed from `cars`. A block that doesn't validate shows as code, with the reason above it.

  `train` is the card's permanent identity, printed as written (a number in its shortest form, so `13.50` shows as `13.5`), never worked out from where the block sits. It can be an integer (`16`), a number with up to two decimal places (`13.5`), or a short ID containing a letter (`"A"`, `"C-E"`). A number must be written as a JSON number, not as a string.

  Optional train fields:

  - `kind`: what the card stands for. `train` (the default) reads **Train 16: title**, `bucket` reads **Topic Bucket: title**, `pilot` reads **Pilot B2: title**, and `unconfigured` reads **Unconfigured: title**. An identity equal to the title is not printed twice. A `bucket` or `unconfigured` card must have no `train`, so a Topic Bucket never shows or borrows a train number; `train` and `pilot` cards need one.
  - `version`: a short label such as `v6`, shown as a badge.
  - `status`: one of `planned`, `ready`, `in-progress`, `blocked`, `shipped` or `sunset`, shown as a badge.
  - `owner`: the lane that owns the work, up to 60 characters, shown as **lane: name** at the end of the train's name line. Leave it out when no lane is assigned.

  A car may carry `state`: `open`, `in-progress` (amber), `in-review` (purple: a pull request is open for review), `blocked` (red), `closed` (green) or `dropped` (grey and struck through: the issue was closed as not planned). It must agree with `closed`: `closed` and `dropped` need `"closed": true`, and every other state needs `"closed": false`. Without `state`, `closed` alone decides, as before, so a closed car is only drawn as dropped when the block says so. Every car shows its state in words beside its number, for example **#2104 blocked**, so you never have to tell cars apart by colour.

  A dropped car is left out of the count on both sides: a train of five cars with one dropped and two closed reads **(2/4)**, and the expanded card adds **1 dropped**. A train whose cars were all dropped reads **(0/0)**.

  Each car is a pill showing the issue number and its state in words, such as **#2104 blocked** or **#411 open**. A long train therefore takes more lines than a row of bare numbers would.

  Press a car to open its **detail**: click it or tap it. Press it again to close it. Moving the pointer over a car does nothing. The detail appears in the row, directly under the line its car is on; the car you pressed stays where it is and the cars after it move down to make room. It gives the issue number and title, the car's state with what that state means (the same words as the legend), and the lane that owns the train when the block names an `owner`. A car may also carry `reason`, up to 300 characters, saying why it needs attention; the detail shows it as **Reason: …**. A car with no `title` and no `reason` still shows its number, state and meaning. Nothing in a detail is cut off, however long. Opening one car's detail does not close another's, so several can be open at once. The cars in a release panel work the same way.

  A car's own popover is mouse and touch only (#2185): it takes no Tab stop and is hidden from assistive technology, so a page of some 260 cars costs a keyboard or screen-reader user nothing per car. Opening the card itself — the one stop the train's name row already was — reaches every car's full detail instead: its issue table carries a **Meaning** and a **Reason** column alongside Issue, Type, State and Title, so the state's meaning and the reason it needs attention (an em dash when there is none) are both there without a second press per car.

  The cars sit on their own row above the train's name. Pressing a car never opens or closes the card; press the name row for that.
- A **release panel** is a fenced block tagged `tc-release`. It draws one planned release as a single panel: a header with the version, a status badge and the count, then one train card per workstream, in the order written. Every row shows without a click, and each card still opens to its own thesis, issue table and sequencing note.

  ```tc-release
  {
    "version": "5.32.0",
    "status": "planned",
    "trains": [
      { "kind": "train", "train": 31, "title": "Recovery", "cars": [{ "issue": 2101, "closed": true }] },
      { "kind": "bucket", "title": "Install safety", "cars": [{ "issue": 2140, "closed": false, "state": "in-review" }] }
    ]
  }
  ```

  - `version` is required and is three numbers, such as `5.32.0`: no `v`, no leading zero, no suffix. The panel adds the `v`.
  - `status` is optional and takes the same values as a train's.
  - `trains` holds 1 to 50 workstreams. Each is written exactly like a `tc-train` block and held to the same rules, with three more. `kind` must be written out and be `train` or `bucket`; a pilot or an unconfigured milestone is not release work. A workstream must have no `version`, because the release states it. No train identity may appear twice, and no two buckets may share a title (case and surrounding spaces are ignored). A release holds at most 1,000 cars in all.
  - No other key is allowed, so a block cannot supply its own total.

  The header counts the cars of every workstream, Topic Buckets included: **2/4 cars · 2 workstreams · 1 dropped** means two cars closed out of four still planned, with one more dropped and left out of both figures. A release whose cars were all dropped reads **0/0 cars** with its dropped count.

  One mistake anywhere refuses the whole block, which is then shown as code with the reason, naming the workstream (`trains[1].cars[0].href must be an absolute https URL`). A panel is never drawn with a row missing.
- A page with at least one train card or release panel shows a **legend** of the car states, once, directly above the first of them. You don't write it: TangleClaw adds it, so a plan never has to explain the colours itself. Each entry is a sample car with its state in words and what that state means:
  - **open**: not started
  - **in progress**: under way: a draft pull request, or claimed
  - **in review**: written, pull request open for review
  - **blocked**: needs attention: merge conflicts, a failed check, or labelled blocked
  - **closed**: issue closed — not proof the code is written, ready or shipped
  - **dropped**: closed as not planned

  A page whose only cards are the new cards queue or progress cards has no legend, and neither does a page whose train or release blocks were all refused.
- The **new cards queue** is a fenced block tagged `tc-queue`: `{"newDays": 14, "issues": [{"issue": 1932, "title": "…", "href": "https://…", "type": "bug", "labels": ["…"], "createdAt": "2026-09-27T09:30:00Z"}]}`, with an optional `title`.
  - It lists every open issue that is not in a train, newest first.
  - Issues filed within `newDays` are marked **new** and appear as blue pills on the card.
  - Age is worked out when the page is viewed, so an issue stops being new on its own as time passes.
  - Age never removes an issue from the queue.
- A **progress card** is a fenced block tagged `tc-progress` holding only the card's name: `{"card": "project-health"}` or `{"card": "recent-progress"}`. The block has no figures in it. They come from the scorecard that is published to this host (`<TangleClaw base>/scorecard/v1.json`) and are read each time the page is viewed, so the plan never has to be edited to stay current.
  - **Project Health** shows the open backlog, how many of those issues have gone untouched for 90+ days, and the backlog's net change. Below that is a table comparing the current window with the baseline window. **Delivery** (issues closed, PRs merged, cars and trains completed) and **Discovery / Intake** (issues opened) are shown as separate groups.
  - **Recent Progress** is a single line for today (the Pacific calendar day) and the current window. Click it to open a day-by-day table. If the scorecard's newest day is not today's date, the line says **Latest day**, so an old figure is never labelled as today's.
  - Every figure and trend is shown exactly as the scorecard states it. The page does not count or compare anything itself.
  - Times are in Pacific time (PDT/PST), never UTC. Each card says when it was last refreshed and gives both windows' names and dates.
  - If no scorecard has been published, or it cannot be read or is malformed, the card says so and shows no numbers. If it is past its refresh deadline, the numbers are shown under a **Stale** warning. Nothing publishes the scorecard yet, so until a later release adds that, both cards say that no scorecard has been published.
- Table cells never break a word, so issue numbers like `#1234` stay on one line; a wide table scrolls sideways instead.

## TangleLens: Questions About Sprint Reports

**TangleLens** answers questions from TangleClaw's own sprint reports and shows where each answer stands.
You reach it in two places:

- the **Kaizen** tab, with **Explore with AI** and **Present with AI**
- the **Presenter window**, where **Open audience questions** gives an audience a code to ask with

The presenter window also steers a second window that the audience sees. **Launch Audience Stage Window** opens it.
**Prev Scene** and **Next Scene** change the scene, **Push Answer to Stage** shows the text you typed,
**Spotlight Chart Metric** points at one value, and **Reset Stage Canvas** takes both away again. The QR buttons
hide the question code or show it small or full-screen. **Palo Alto meetup** loads a ready-made set of scenes.

### Which Reports It Reads

It reads only reports that are already public: the newest 12 on
`https://jason-vaughan.github.io/TangleClaw/reports/`. It asks that site without any login data, so it
can read there only what everybody can read. Reports in your project folders and in the shared report
folder are never read, because an audience needs no account.

- **When they load.** When you open the TangleLens panel in the Kaizen tab or the presenter window, but
  by itself at most once in ten minutes. **Load reports** in the presenter window loads them at once.
  Only a signed-in operator can start a loading. An audience question or the live-demo token never does,
  and nothing is fetched before you use TangleLens.
- **What the line in the presenter window says.** Which reports are in use and when they were read, or
  why there are none.
- **Without a network.** A copy is kept in `~/.tangleclaw/tanglelens/reports/`. If the site does not
  answer, that copy stays in use, and the line says so and gives its date.
- **A report that is no longer public.** It leaves the answers and the folder at the next loading: when its
  own page is gone, or when the site's list of reports no longer names it among the newest 12. This
  happens only while at least one other report can be read.
- **If the list names reports, but none can be read.** The site is probably publishing just then. The copy
  stays as it is, and the line says so and gives its date. Press **Load reports** again a little later.
- **If the list itself is missing or empty.** No report leaves for that reason. Each kept report is asked
  for at its own address, and the line says that the list could not be read. If the whole site is away, the
  copy stays in use, with its date in the line. If the site was taken down for good, delete the folder and
  restart TangleClaw: the reports are also held in memory, so deleting the folder alone is not enough.
- **Files you put into that folder.** They are never used: each report is checked against the list and
  the checksum of what was fetched.

### What the Badges Mean

| Badge | Meaning |
|---|---|
| **verified** | One passage of the report holds every word and number of the question. Only common words such as "the" and "were" are left out. If the question names a version, the passage stands in the report of that version. |
| **inferred** | The report has related passages, but not one that holds the whole question. |
| **unverified** | The report has no passage for the question. |

**verified** does not mean that the answer is true, or that the answer to your question is yes. It says
where the words stand. Open the source under the answer and read the passage before you rely on it.

## Discord operator bridge

TangleClaw can carry messages between the operator's Discord channel and the fleet: the Admin-PM session routes what the operator sends and decides what is posted back. It shipped in
v5.31.0 and is **off by default**. Only the operator can enable it, from the dashboard's global
settings, and enabling it is a cutover each install makes for itself.

- [The operator bridge](operator-bridge.md): what it is, what is built and its status.
- [The Discord helper](operator-bridge-helper.md): the local process that talks to
  Discord, with a quick start for a fresh install.
- [Activate the operator bridge](runbooks/activate-the-operator-bridge.md): the cutover
  runbook.

In v5.40.0 the bridge can also use one pinned direct-message channel with the same verified operator, independently of the guild channel. It is off by default. To turn it on, configure and verify the DM channel in the helper, then pin and enable the same channel in **Global Settings → Operator bridge (Discord) → DM surface**. Both sides must agree. The helper checks the channel and recipient before enabling and at each startup. Replies stay on the surface where the message arrived; a failed DM cannot fall back to the guild channel. To turn the DM surface off, disable it in both the helper and the panel. The [helper guide](operator-bridge-helper.md#6-the-dm-surface-a-second-ingress-2433) has the commands and rollback steps.

A periodic Discord Gateway resume may change the helper's “connected since” time without losing a message or indicating an outage. The helper guide explains the expected `gateway-connecting` → `gateway-resumed` sequence. If you set `MEDUSA_BRIDGE_WS_URL` explicitly to a malformed, non-WebSocket or non-loopback URL, the session listener refuses to start and reports the value and reason; it does not silently use the default Bridge.

## Mobile Tips

On a phone (760px wide or less) the Fleet View shows a phone-first shell: one 48px top bar with the `☰` fleet drawer on the left, the current session's name and status dot in the middle, and a `⋮` App Menu on the right. The App Menu holds every global tool (Classic View, Admin Fleet, Ports, Usage, Groups, OpenClaw, Audit, Recovery, Leases, Global Rules, Settings) and Sign out; tapping the session name opens its details and actions (branch and version, rename, Medusa, Under the Hood, the terminal, history, refresh and Edit Session). The tab strip stays one row, the composer is one row (⚡ Force is icon-only beside Send), and the chat gets the rest of the screen. Escape, the backdrop, or a tap on the page closes a sheet; desktop and tablet widths are unchanged.

### iPhone Safari

- Use PWA mode (Add to Home Screen) for the best experience
- The command bar appears above the keyboard when focused
- Touch targets are 44px minimum for comfortable tapping
- The dashboard works in portrait: below 600px the header pills, the toolbar (filters drop under the session count) and each card's action row wrap instead of overlapping or running off the screen edge
- Safe area insets are respected for notch/home indicator

### Android (Pixel Fold 9)

- Works in both folded and unfolded configurations
- Chrome PWA mode supported
- Scroll behavior is fixed (v2 bug resolved)

### Touch Patterns

- **Tap** — buttons, pills, cards. In the terminal, a tap focuses it and brings up the keyboard; a tap on a web address (`http` or `https`) printed in the terminal opens it in a new tab instead, and the keyboard stays down (#1572).
- **Swipe down** — pull to refresh on landing page
- **Drag** — peek drawer handle to resize; one finger in the terminal scrolls it (#443). On a phone a sideways drag in a session's Classic terminal moves along the line instead (#3858).
- **Long press** — in the terminal, starts a selection; drag to extend it and lift to get a Copy pill (#445).
- **Keyboard** — while the soft keyboard is up, the page shrinks to what is left visible so the terminal's prompt line stays above it, in the session view and in both Admin-PM terminals; dismissing the keyboard restores the layout (#1570).

## Troubleshooting

### TangleClaw Says Your Dashboard Is Exposed

If TangleClaw warns — on the dashboard, and in
`~/.tangleclaw/logs/tangleclaw.log` on every start — that it is reachable from
your whole network with no password, that warning is accurate and worth acting
on. The dashboard can open terminal sessions, so anyone who can reach the
machine can run commands as you.

This affects installs created before TangleClaw pinned its listener to
`127.0.0.1`. **Updating does not close it for you.** Closing it automatically
would take away the remote access you may be using right now, before there is a
password to put in its place — so TangleClaw keeps your binding as it was and
tells you instead. New installs are loopback-only from the start.

Confirm what you are actually bound to:

```bash
lsof -nP -iTCP:3102 -sTCP:LISTEN
```

`*:3102` means every interface. `127.0.0.1:3102` means loopback only — that is
the protected state, not a fault; do not "fix" it by widening it.

There are two ways to resolve it, and the first is better because it keeps
remote access:

1. **Set up the login gate** — a reverse proxy that puts TLS and a password in
   front of the dashboard, terminals, and APIs. See
   [deploy/INGRESS.md](../deploy/INGRESS.md). Once it is running, TangleClaw
   binds loopback automatically, because the gate is in front of it.
2. **Close the door entirely**, if you only ever use TangleClaw from the machine
   it runs on. In Settings → Network Exposure, turn *off* "Accept connections
   from the network", or set it directly:

```bash
# ~/.tangleclaw/config.json
"bindAllInterfaces": false
```

Either way, restart TangleClaw afterwards — the socket is bound once at startup,
so the change does not take effect until the process restarts.

**The terminal port is already closed.** Separately from the above, `ttyd` (port
3100) is pinned to `127.0.0.1` on every install, new or upgraded, and TangleClaw
re-pins it at startup if it finds it otherwise. Nothing addresses it directly —
TangleClaw proxies to it — so this costs you nothing and needs no action.

### Update Refuses to Run from the Current Branch

**Update now** can carry a small number of local commits onto the latest release tag when the branch's fork point from `main` is reachable from that tag. It rebases those commits; a conflict aborts the rebase and names the conflicted files. Other branch shapes are still refused. An error such as:

```text
Update not applied: refusing to update from "docs/example-recovery"
— checkout main (or a release tag) first
```

means this checkout did not qualify for that rebase path. It protects branch work; it does not mean the release is broken.

First find the TangleClaw source checkout, then inspect it before changing
branches:

```bash
cd /path/to/TangleClaw
git status --short --branch
git branch --show-current
```

Commit or stash any work reported by `git status`. If the tree is clean, return
to `main`, update it without creating a merge commit, and verify the result:

```bash
git checkout main
git fetch origin main --tags
git merge --ff-only origin/main
git status --short --branch
```

The final status should name `main` and report no modified, staged, or untracked
files. Retry **Update now**; it can then check out the advertised release
tag and restart TangleClaw.

On older 4.32-era checkouts, switching from a recovery branch to a stale local
`main` may reveal an untracked generated engine file such as `.codex.yaml`.
Current `main` ignores TangleClaw-generated engine configs, so the fast-forward
above should make the tree clean without deleting the generated file. If other
files remain, inspect and commit or stash them rather than bypassing the
updater's clean-tree guard.

### Before Deleting a Branch, Resetting, or Removing a Worktree

A local commit survives only while a named ref points at it. Before a session deletes a branch, runs `git reset --hard`, removes a worktree or "normalizes" a checkout, it should ask `tc branch check <branch>` from inside that checkout (#1878):

```
tc branch check feat/my-work          # human-readable report
tc branch check feat/my-work --json   # the same assessment, for scripts
tc branch check feat/my-work --repo /path/to/checkout
```

The check fetches and prunes the branch's remote, because a remote-tracking ref counts as evidence only straight after a fetch. It then reports the branch and its commit, its upstream and whether the fetch succeeded, the commits that exist on no other branch, tag or freshly fetched remote ref, and every worktree holding the branch with its staged, unstaged, unmerged and untracked paths. It never deletes, resets or removes anything.

| Verdict | Exit | Meaning |
|---|---|---|
| `safe` | 0 | Every commit is reachable elsewhere, no worktree holds the branch, and the fetch succeeded. |
| `preserve` | 3 | Retiring the branch would lose commits or disrupt a live worktree. Keep it. |
| `unknown` | 4 | Something could not be proven, such as a failed fetch, several remotes and no upstream, or a worktree missing from disk. Treat it as `preserve`. |

Each reason carries a stable code (for example `UNIQUE_COMMITS`, `CHECKED_OUT`, `WORKTREE_DIRTY`, `FETCH_FAILED`). For anything but `safe`, the report's next step is the same: do not delete or reset the branch, and continue in a separate clean worktree made from the freshly fetched main. A merged PR does not make a branch safe, because a commit made after the merge (a wrap commit, say) is not in it. The reflog is not a recovery plan.

A branch that a worktree still holds always reads `preserve`. To retire both, check that the tree holds nothing you need (`git -C <tree> status --porcelain --untracked-files=all --ignored`). The `--ignored` matters, because `worktree remove` deletes gitignored files such as a local plan or an `.env` without refusing. Then remove it with plain `git worktree remove <tree>`, never `--force`: git refuses a tree that has changes or untracked files. When a worktree holds the branch, the check's own next-step line spells this out. Only then check the branch. Before a `git reset --hard`, make sure the tree is clean (the same status check, since a reset discards uncommitted changes and pinning does not save them), then pin the current tip under a named branch (`git branch keep/<branch>-<date>`) so no commit is dropped. Check and retire one branch at a time: two branches that each hold the only other copy of a commit both look safe until one of them is gone.

This is a check and a rule. It runs from a TangleClaw-launched pane, because `tc` needs `TANGLECLAW_API`. Nothing yet stops a raw `git branch -D`, `reset --hard` or `worktree remove --force` typed in a shell, and TangleClaw does not retire merged branches or worktrees for you (#1267).

### Retiring a Finished Session Headlessly

A session with nothing left to decide can retire itself with no wrap drawer (#2027):

```
tc workload set complete --clearance safe-to-clear --summary "<what was finished>"
tc finalize --reason "<why>"
```

When a session finalizes itself, its pane closes during the request. The coordinator can confirm the outcome by repeating the request with `--project` and `--session`. If the pane survived, it can confirm the outcome itself with `tc finalize --session <id> --reason "<why>"`. A coordinator named in the target assignment's `authority.lifecycle` can do the same for the session that assignment is bound to, with `tc finalize --project <name> --session <id> --reason "<why>"`. The session is recorded `wrapped` and audited, and its Medusa workspace, startup channel and pane are torn down. Nothing in the checkout is committed, staged, reset or discarded, and a final handoff is published so the next launch starts cleanly.

It refuses, with nothing changed and exit 3, whenever there is still something to decide. (Exit 3 with `FINALIZE_INCOMPLETE` is different: the session is finalized, and repeating the command finishes the publishing or teardown that was left.)
- the receipt is not a current `complete` + `safe-to-clear`, or a delegated target's engine is not at rest;
- something addressed to the session is still open, or it is waiting on a reply;
- files changed since launch, or it made commits no remote has;
- the lane is held or stopped;
- a wrap is running.

Use the full wrap for those. Files that were already uncommitted when the session launched are left exactly as they were. The whole contract is in [session-finalize.md](session-finalize.md).

### While an Update Is Being Applied

TangleClaw goes on working while **Update now** fetches and checks out the new
release; the dashboard, your sessions and their messages answer as usual. Only
what would get in the way of the update waits for it: a restart, a second
update, a pull, a change to the global rules, and, if TangleClaw's own source
checkout is one of your projects, a launch, a wrap or a settings change in that
project. Such a request waits up to 90 seconds and is then refused with
"An update of TangleClaw is being applied". An update in turn waits for a wrap
or another such change that is still running in TangleClaw's own checkout.

A restart that waited is also refused when an update started with **Update now**
ended in the middle and left the checkout to be repaired by hand: the server
that is running is the one that still works. Restart when the repair is done. The
server knows this only of an update it started itself and has watched to its end.
After `scripts/apply-update.js`, read what the script printed before you restart.

Before anything is moved, the update saves a checked copy of the database in
`~/.tangleclaw/backups/`, readable by you only. It is as large as the database
itself, and like the database it can still hold rows that were deleted. What
the server records after the copy was made is in the database, not in the copy.
A file there whose name ends in `.partial` is a copy that was cut off, by a power
loss for example. Do not go back to it; the next update removes it.

### Update Blocked by Local Changes

**Update now** never moves a checkout that has uncommitted changes someone may
have written. When the source checkout is dirty, the update stops and lists the
files in the way.

It offers to discard files for you in only one case: every file on the list is
one TangleClaw can prove is its own change. Only two files can qualify, and
each needs its proof:

- `CLAUDE.md`, when your copy matches the committed one everywhere outside
  TangleClaw's own marked section.
- `.claude/settings.json`, when the whole change is TangleClaw removing hook
  entries an older version left there.

Discarding restores the committed copy. The updater never deletes a file.

Everything else stays as real work, and you have to commit or stash it
yourself. That includes everything under `.tangleclaw/`: plans, priming
prompts and memories are content someone wrote. Commit them in the TangleClaw
source checkout, then retry **Update now**.

### Your Global Rules Edits Across an Update

Edits you make in **Global Rules** on the dashboard are kept when you update,
even when the new release changes the same file. The update merges your edits
into the release's version, and it saves a copy of your file from before the
update in `~/.tangleclaw/backups/`. It tells you where that copy is before the
restart.

When your edits and the release change the same lines, the update stops before
it changes anything, and the dialog tells you what to do: open Global Rules,
copy your additions somewhere safe, remove them, update, then add them back.

The same dialog lists anything else a release would run into, each with what
to do about it:

- a file marked in git so its local changes are hidden (skip-worktree or
  assume-unchanged) that the release changes;
- a file that is not part of the install, even an ignored one, at a path the
  release adds;
- a backup that could not be saved.

In each case nothing was changed. When some other file blocks an update, the
dialog also lists your edited Global Rules as detected and kept; you do not need
to commit them.

If an update ever fails partway and TangleClaw cannot verify that it put the
install back, the dialog says manual recovery is required. It names the step
that failed and the backup copies, and it shows what it could check: the commit
and branch the install is on now, and whether your file and its git flags match
what they were. Do not update or restart until someone has looked at it.

You no longer need to mark `data/global-rules.md` as skip-worktree to keep your
rules through an update. An install that already has that mark keeps it.

### "Press to Reconnect" After an Interrupted Project Move

Moving the TangleClaw source directory while the server is running can unload
the `com.tangleclaw.server` LaunchAgent before the destination is ready. The
terminal helper may remain running, but the dashboard cannot reconnect because
the main server on port 3102 is stopped.

First, verify which copy is complete. Do not delete the original directory when
the destination is empty or only partially copied:

```bash
ls -la /path/to/original/TangleClaw
ls -la /path/to/destination/TangleClaw
plutil -p ~/Library/LaunchAgents/com.tangleclaw.server.plist
```

The plist's `WorkingDirectory` must point to a complete TangleClaw directory
containing `server.js`. If it still points to the intact original directory,
restore the unloaded service with:

```bash
launchctl bootstrap gui/$(id -u) \
  ~/Library/LaunchAgents/com.tangleclaw.server.plist
launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server
```

If `bootstrap` reports that the service is already loaded, run only the
`kickstart` command. Confirm recovery before retrying the move:

```bash
launchctl print gui/$(id -u)/com.tangleclaw.server
curl -s http://localhost:3102/api/health | python3 -m json.tool
tail -20 ~/.tangleclaw/logs/tangleclaw.log
```

A healthy response reports `"status": "ok"` and the log reports that TangleClaw
is listening on port 3102. Refresh the dashboard once if its reconnect banner
remains stale.

Before completing a later move, update or reinstall the LaunchAgent so its
`WorkingDirectory` refers to the final, fully copied location. Keep the original
copy until the health check succeeds from that location.

At startup on macOS, TangleClaw also compares its server LaunchAgent plist's
`WorkingDirectory` with the directory it is actually running from. A mismatch logs a warning
that names the plist, any other LaunchAgent plists still pointing to the old path, and stale
`httpsCertPath` or `httpsKeyPath` entries in `config.json`. This audit only reads files; update
the named paths and reload the affected LaunchAgents yourself. The warning also names HTTPS
certificate or key paths whose parent directory no longer exists.

### Dashboard Loads Blank — No Project List, Session Tabs Still Work

The page renders its chrome but no projects appear and nothing recovers, while
already-open session tabs keep working. The server is fine — it is the cached
dashboard shell in *this browser* that did not run. Every load that does boot
leaves a `Dashboard booted` line in `~/.tangleclaw/logs/tangleclaw.log` on the
server box; a `GET /` with no such line after it is the fault, seen from the
server side.

Follow [the runbook](runbooks/dashboard-blank.md) **before** reloading or
clearing anything: the browser-side evidence (console, Cache Storage, the
service worker's state) is gone the moment the condition clears, which it does
on its own. The runbook also says why bumping the service worker's
`CACHE_NAME` is not the fix.

### Dashboard Still Looks Old After the Server Moved

A dashboard tab left open for a long time can be running page code older than the server it talks to. TangleClaw keeps that from sticking in three ways (#411), and none of them needs you to open DevTools or unregister the service worker:

- **The page scripts are fetched fresh.** `landing.js` and the other core scripts are served network-first, so any reload gets the server's current copy.
- **The service worker checks for a new version** when the page loads, whenever the tab comes back to the foreground, and when the "TC server is out of date" banner first appears. When it finds one, the new worker takes over and the page reloads itself once onto the current assets.
- **Restarting from the banner reloads the page** only after the new server process answers, so the reload cannot land on a dead server and fall back to a cached copy.

If the page still looks old after that, reload it once. That is expected: a tab whose service worker has not changed keeps the code it loaded until something reloads it, and the dashboard does not show a separate "your page is older than the server" notice.

**A restart that does not seem to take is a different problem.** If "Restart TangleClaw" appears to do nothing and the uptime keeps counting, the server process itself is not recycling, and nothing above addresses that. In the incident behind #411 that symptom was fixed from a terminal (`launchctl kickstart -k gui/$UID/com.tangleclaw.server`), and its cause was never found. If you see it, capture the server log (`~/.tangleclaw/logs/tangleclaw.log`) and the `startedAt` from `/api/server-info` before and after the click, and file an issue.

### Dashboard Constantly Refreshes After Enabling HTTPS

Port 3102 serves either HTTP or HTTPS, not both. If HTTPS is enabled but the
browser opens `http://localhost:3102`, the server receives plain HTTP on its TLS
socket and returns an empty response. The dashboard can look as though it is
constantly refreshing while its requests retry.

First, open https://localhost:3102. If the browser warns about the certificate,
install/trust the mkcert root CA or accept the local certificate as appropriate.

To return a localhost-only installation to HTTP instead:

1. Set `"httpsEnabled": false` in `~/.tangleclaw/config.json`.
2. Restart the service:

   ```bash
   launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server
   ```

3. Verify the configured protocol in `~/.tangleclaw/logs/tangleclaw.log`, then
   open http://localhost:3102:

   ```bash
   tail -20 ~/.tangleclaw/logs/tangleclaw.log
   curl -s http://localhost:3102/api/health | python3 -m json.tool
   ```

Do not disable HTTPS for access from another machine; use HTTPS or the Caddy
ingress for non-localhost traffic.

### Server Won't Start

```bash
# Check if Node 22+ is available
node --version

# Check service status
launchctl list | grep tangleclaw

# View server logs
tail -50 ~/.tangleclaw/logs/tangleclaw.log

# Health check
curl -s http://localhost:3102/api/health | python3 -m json.tool
```

### The Dashboard Shows a System Health Panel

The panel (see [System Health Panel](#system-health-panel)) only appears when a known recurring
condition fired or could not be measured. Each row carries its own fix; the background for each:

- **Terminal (ttyd) PTY leak** — on macOS, `tmux attach` clients spawned by ttyd can wedge in the
  kernel's exiting state and hold `/dev/ttys*` slots until ttyd itself restarts. The ttyd watcher
  restarts it automatically once either gate trips (pool ≥ 85% full, or ≥ 20 leaked children);
  it checks as soon as the server starts and then every five minutes. The panel shows the watcher's
  own reading (the same ttyd process, the same sample), so the two never disagree about one moment.
  Sessions survive the restart — tmux servers are separate processes and the browser reconnects.

  Closing a terminal tab makes its `tmux attach` child exit, and for a moment it is in the exiting
  state like a leaked one. A restart makes every open terminal reconnect at once, so it leaves a
  burst of those. The leaked-child count therefore includes only children that are **confirmed**
  stuck: seen exiting, without a break, by checks of the same ttyd at least 30 seconds apart. How
  long a process has existed says nothing about how long it has been exiting, so a tab open for
  hours is not counted the moment it closes.
  The others are shown separately ("N more exiting but not yet confirmed wedged"), never counted, and
  never acted on, so a reconnect burst no longer blanks your terminals a second time. The pool gate
  is not affected: a full pool means no terminal can attach at all, which is worth an immediate
  restart whenever it happens.

  Every restart the watcher makes is checked: it looks for a new ttyd process afterwards and logs a
  `ttyd kickstart receipt` whose `outcome` is `ok`, `no-new-generation` (launchd accepted the
  restart but the same ttyd is still running) or `failed`. A ttyd restart the watcher did not make
  — yours, a server restart, launchd respawning a crash — is logged as `ttyd restarted outside the
  watcher`, without guessing who did it. To turn the watcher off, or move the leaked-child
  threshold, see `TANGLECLAW_TTYD_WATCHER` and `TANGLECLAW_TTYD_ORPHAN_THRESHOLD` in
  `docs/configuration-reference.md`. With the watcher off, a healthy reading shows as **Could not
  check**, never healthy, because nothing is then restarting a leaking ttyd; a full pool or leaked
  children still show as fired, with a note to restart ttyd by hand.

  The leak itself is fixed in the ttyd TangleClaw ships (#1245): after a tab closes, it keeps
  reading and discarding that terminal's last output, so the child can finish exiting. launchd
  runs it from `~/.tangleclaw/bin/ttyd`, and `deploy/install.sh` builds and installs it whenever
  it is missing, broken or out of date, so a normal install needs no extra step. If the ingress
  cutover stops with "the managed ttyd runtime … cannot be used", run
  `node scripts/ttyd-runtime.js provision` and then the cutover again (or `deploy/install.sh`, which
  in caddy mode does both); if the installer itself stops there, its
  message says what failed (see "The ttyd runtime launchd runs"
  in `docs/configuration-reference.md`). To put it in service or take it out again, follow
  [Roll out the owned ttyd runtime](runbooks/roll-out-the-owned-ttyd.md) or
  [Roll back the owned ttyd runtime](runbooks/roll-back-the-owned-ttyd.md).
  `node scripts/ttyd-runtime.js status` shows which ttyd is in use. Running the Homebrew ttyd
  instead is possible (`TANGLECLAW_TTYD_RUNTIME=homebrew`) but brings the leak back, and every
  install says so.

- **Full Disk Access missing** — the server process cannot read protected folders. A background
  (launchd-spawned) `node` gets no permission prompt; reads under `~/Documents`, `~/Desktop` and
  `~/Downloads` simply never return. Grant Full Disk Access to the exact `node` binary the
  service runs (`which node`, then System Settings → Privacy & Security → Full Disk Access), and
  restart the server so the grant applies. A brew or Node upgrade moves the binary and silently
  drops the grant — if this row reappears after an upgrade, that is why.
- **Could not check …** — the measurement failed and the row says why. It is not an all-clear.

```bash
# The same verdicts the panel renders
curl -s http://localhost:3102/api/system/health | python3 -m json.tool
```

### Leftover `dir-scanner-child` Processes

TangleClaw reads your project folders in a small helper process rather than in the server, so
a folder that never responds cannot take the whole dashboard down with it. If a folder does
stop responding, that helper is killed — but a process stuck waiting on the operating system
cannot always be killed immediately, and those can pile up.

**This is a symptom, not the problem. Fix the folder and the pile-up stops.**

```bash
# How many are there? Two is normal — one for the dashboard, one for the setup wizard.
pgrep -fl dir-scanner-child

# Which folder is not responding, and how often it has failed
grep -E "did not answer|did not exit after SIGKILL" ~/.tangleclaw/logs/tangleclaw.log | tail -20
```

The fix is whatever the log names: usually granting Full Disk Access to your `node` binary
(System Settings → Privacy & Security → Full Disk Access), or moving your projects folder
outside `~/Documents`, `~/Desktop` and `~/Downloads`. While a folder stays unreadable,
TangleClaw backs off and retries at most once every 30 seconds, widening to 5 minutes — so
the pile-up is slow, not runaway.

The usage totals have a helper of their own, `usage-scan-child`, which reads the coding
engines' logs in your home folder. One is normal. It can be busy for a minute after the server
starts, while it reads this month's logs for the first time. All of the above applies to it too.

To clear the ones already there, restart the server. Nothing else releases them:

```bash
launchctl kickstart -k gui/$(id -u)/com.tangleclaw.server
```

### Terminal Not Connecting

```bash
# Check ttyd is running
launchctl list | grep ttyd

# View ttyd logs (ttyd has no app-level log; check launchd output if needed)
launchctl list | grep ttyd

# Test ttyd directly
curl -s http://localhost:3100
```

### Session Won't Launch

- Verify the selected engine is installed: check the engine badge on the landing page (shows "available" or "not found")
- Check tmux is running: `tmux ls`
- Check server logs for error details
- **A Codex session or Codex Admin-PM that answers "TangleClaw did not start the engine"** (`LAUNCH_ISOLATION_UNVERIFIED`): the installed Codex is a version TangleClaw has not verified it can keep off Codex's shared background process, or its version could not be read. The message names the executable, the version found and the versions to install (0.156.1 or 0.157.1). Nothing was started. Codex 0.161.0 and 0.162.0 are refused this way too: measured, they keep sessions apart when started with `--no-daemon`, but TangleClaw cannot yet tell in every case when one of their sessions is still writing a long answer, so a message to it could be typed into it mid-answer. Install 0.156.1 or 0.157.1, the versions TangleClaw has verified, for example with `npm install -g @openai/codex@0.156.1`, and launch again. The one other way is the operator's launch-isolation override, which the refusal names: it starts that Codex without isolation, for the whole install or for one project, and only the operator can turn it on (see "A Session Says Its Launch Is 'NOT ISOLATED'" below for what that costs). The switches are on the dashboard: **Global Settings → Launch isolation override** for the whole install (every project and the Admin-PM), and the project's **Settings → Launch isolation override** for one project; each says what a launch under it risks, and the project's says when the install-wide one already covers it. On the launch screen the refusal carries an **Open launch isolation settings** button that opens the project's Settings at that switch. Turning a switch on needs a signed-in operator: if TangleClaw's login is not in force, the switch stays off and says a login must be in force; turning one off works either way. Turning a switch on asks first, in the browser's own confirmation, naming whom it covers and what each launch under it risks; Cancel leaves it off and sends nothing, and turning one off asks nothing. While any override is on, the dashboard's main view says so in a notice that names the install-wide override and each project, each with a button to its switch. The notice is read when the dashboard loads and after each change made on that page, so one turned on from another browser shows after a reload; if the dashboard could not read the overrides the notice says so rather than staying silent, and a page that is not the operator's shows no notice at all, which does not mean none is on. Once a verified version is installed, Codex may open on an update prompt whose default choice (Enter) runs `npm install -g @openai/codex`, which installs the newest Codex and brings this refusal back: skip it (Escape), or set `check_for_update_on_startup = false` in Codex's `config.toml` (`~/.codex/config.toml` unless `CODEX_HOME` is set) so the prompt is not drawn (measured on 0.156.1 and 0.157.1). TangleClaw does not edit that file. The refusal itself says this too, and on the launch screen it stays until you dismiss it (its Dismiss button, or Escape while one of its buttons has focus) or a newer message replaces it; the whole message is also in the launch request's answer and here. The same refusal can also come from the launch's configuration and not the version: the message then says so, and the remedy is to remove custom arguments from the Codex engine profile or launch mode. A Codex session that was already running before you upgraded TangleClaw is not examined by the check and keeps running as it was started: end it and launch it again, and do the same for the Admin-PM if it runs Codex.

### A New Session Sits at "Do You Trust This Folder?"

The first time Claude Code opens a repository it asks whether to trust the folder. TangleClaw sees
that dialog and, unless the project's setting below is on, types nothing into it, because its
default option is "No, exit" and one Enter would end the session. The session status shows the
blocker `trust_required` while it waits.

Whether TangleClaw answers is the per-project setting **Accept the folder-trust dialog at launch** in
the project's **Settings**, on the **Engine & Launch** tab. Only you, the Operator, decide it. A project
created in TangleClaw and a seat you add to a fleet start with it on. A seat a fleet coordinator
provisions starts with the coordinator's own setting, and an attached or imported repository starts
with it off, whatever its own files say. To set it for several seats at once, open **⚙ Fleet
Settings**, select the seats and choose **Folder trust**: a confirmation names the seats that change.
It cannot be turned on for your home folder, the disk root or the projects folder.

The moment you turn it on, and again before each launch of Claude Code, Codex, Grok or Antigravity,
TangleClaw writes the engine's own record that you trust the folder, so the dialog is not drawn at
all (#3702, #3741). Claude Code's `~/.claude.json` and Codex's `config.toml` are written only when
they already exist and can be read; Grok's `trusted_folders.toml` and Antigravity's
`trustedFolders.json` hold nothing but folder decisions and are created if they are missing. No
write changes an entry the file already has for the folder (a folder you marked untrusted stays
untrusted), and each write is recorded in the project's activity log: `project.folder_trust_preseeded`
when saving the setting wrote it, `launch.folder_trust_preseeded` when a launch did. If the dialog
still appears, TangleClaw answers it only if the engine declares an answer and its own folder-trust
dialog is positively visible in that live session. It checks again before each key, and records a
completed acceptance as `launch.folder_trust_accepted`. Other startup dialogs still need your
answer. Use this setting only for a folder whose contents you trust: accepting lets its hooks, MCP
servers and permission rules run.

If the engine's file could not be written when you turned it on, the save says why. Turning it off
stops TangleClaw from answering and leaves a record it already wrote in the engine's file. Claude Code
and Codex apply their own record for a repository to its subfolders and linked worktrees too, so a
worktree seat may not be asked even with the setting off.

- With the setting off, open the session and answer the dialog in the terminal. Choose "Yes, I trust
  this folder" only for a folder whose contents you trust.
- If you answer within 15 minutes of the dialog appearing, the launch carries on by itself and
  sends its first turn. After that the session still works; type to start it.
- Commands sent to the session through TangleClaw are refused with `trust_required` until the
  dialog is answered.
- If the session ended at the dialog, the project card's last-session row says so, and so does
  `lastSession.launchBlocker` in the session status. Launch again and answer the dialog.
- Claude Code asks once per repository, so a later launch into the same folder is not affected.
- If a launch stops at some other menu (a confirmation TangleClaw has no name for), it also types
  nothing and the launch's first turn is recorded as withheld with `pane_not_at_prompt`. Answer
  the menu in the terminal, then type to start the session. The same happens if someone
  had already typed at the prompt when the launch's first turn was due. Text nobody typed there (a
  terminal's own reply such as `[?1;2c`, or a switchboard line that lost its Enter) is cleared away
  instead, and the first turn is sent.
- A later command or switchboard wake is also withheld with `pane_not_at_prompt` while a positively
  identified selector row is selected. Answer or close the menu in the terminal before retrying.

### A Session Is Held Because Its Launch Model Was Not Verified

A launch that asks for a specific model is held from ordinary work until TangleClaw has seen the
engine running that model. Codex writes nothing TangleClaw can read until its first turn, so a Codex
session that has not taken a turn when the check gives up is held as `model-unverified`, even though
its pane shows the right model. Sends to it are refused with `409` (`STARTUP_NOT_READY`, or
`MODEL_ADMISSION_HELD` from the send itself); before #3673 that refusal was a `500`.

While nothing at all has been observed, a message you send yourself from the dashboard is let through
as the session's first turn (#3673). TangleClaw asks for the same proof that you are the operator as a
priority send does, records the send as `session.model-admission-operator-first-turn`, and says so in
the reply's `receipt.operatorFirstTurn`. Once the turn has run, the next check reads the engine's
record and either clears the hold or finds a different model. A session the engine was seen running
on a different model is never let through this way: relaunch it on the model you want. Messages from
other sessions keep waiting for the hold to clear.

A session can also be held after its launch is finished, when the engine is seen running another model.
Its project card then says "Model not verified", and the tooltip says how to clear it. While the hold
stands, no wake nudge is tried (`startup-model-unverified`). The check is repeated after 10 seconds, 30
seconds and then once a minute, so waiting mail is announced within about a minute of the hold clearing.
A hold that lasts 10 minutes is written to the server log once (#4240).

TangleClaw looks for the model in at most the newest 4 MB of the engine's own session record. If the
engine wrote more than that since it last named its model, the model counts as not seen until the
engine names it again, which it does as it takes its next turn.

### A Session Says Its Launch Is "NOT ISOLATED"

`tc whoami` and `tc capabilities` print a `Launch isolation:` row, and `tc start` prints it above the state step of a launch. It is the session's own reading of the command its pane was started with.

- **`NOT ISOLATED`**: the pane was started with a Codex command that shares Codex's background process with other sessions, so this session's `tc` calls may carry another launch's identity. End the session and launch it again; a new launch is checked as it starts. `tc sessions isolation` lists every running session that needs the same. **If the reason under the row says TangleClaw holds no record that the launch was started under the override**, treat it as any other `NOT ISOLATED` session: end it and launch it again. **If the reason under the row says the operator's override allowed the launch**, it was started on a Codex version TangleClaw could not verify, on purpose: it may borrow another project's TangleClaw identity, so its `tc` calls may fail or act as that other launch. Relaunching it changes nothing while the override is on and that Codex is installed; install a verified Codex version, or have the operator turn the override off, which refuses the next launch. `tc sessions isolation` marks such a session `NOT ISOLATED (operator's override)` and does not list it for relaunch, and the indented `Server's record` line says "started under the operator's override". On the dashboard the project's Settings says it too, under **Launch readiness**: "running under the operator's launch isolation override" for the project's running session, or "override unproved" when its pane runs that command and no record shows the launch was started under an override. A relaunch can isolate it only on a Codex version TangleClaw has verified; on the same version it starts the same way while the override stands, and is refused once the override is cleared. The session's own row still reads `NOT ISOLATED` with the advice to relaunch: `tc` judges only the command its pane was started with, and does not take the server's record as a fact about itself.
- **`NOT SHOWN ISOLATED`**: `tc` could not show a problem and could not rule one out. This is the ordinary row for a healthy Codex session, because `tc` never reports its own session as isolated: nothing a session holds proves which launch it is. Read the indented `Server's record` line under it, or run `tc sessions isolation`, for TangleClaw's own record of that launch.
- **`not applicable`**: the engine shares no background process. Nothing to do.

The `Server's record` line is TangleClaw's fact about the launch the session's binding names. With a verified binding it gives that record; with a binding that is not verified the server is not asked, and the line says so. Either way it is not a statement about the shell that printed it. Above a launch step the row may be cut short and end "Run tc whoami for the rest"; `tc whoami` always prints it whole. Details: [engine guide](engine-guide.md), "What a session is told about its own launch".

### Chime Not Working on Mobile

- Tap anywhere on the page first — browsers require user interaction before playing audio
- Check the bell in the session banner — it is lit when the chime is on for this session
- Check that **Global chime mute** is off in Global Settings; it silences every session
- Verify your device isn't in silent mode (iOS)

### A Project Script Cannot Reach Calendar, Contacts or a Protected Folder

A script run from inside a session cannot obtain a macOS privacy (TCC) grant: the session is a
launchd chain (`ttyd` → `tmux` → engine) whose responsible process is `ttyd`: a grant would
attach to that shared binary for every session of every project, and a grant keyed to its path
is dropped on its next upgrade — the same mechanism as the Full Disk Access hang above. The supported pattern is a project-owned
LaunchAgent that runs the script as its own process, verified with `launchctl kickstart` and the
job's own log. [macOS automations that need a privacy grant](macos-tcc-automations.md) walks
through it.

Because such a plist carries the project's absolute path, **renaming a project** in the Settings
modal reports every LaunchAgent that still names the old path in a banner on the dashboard (it
stays until dismissed). TangleClaw does not edit the plists; the page above shows the
edit-then-reload sequence.

### Resetting TangleClaw

To reset all configuration and state:

```bash
rm -rf ~/.tangleclaw
launchctl kill SIGTERM gui/$(id -u)/com.tangleclaw.server
```

TangleClaw will recreate the default config on next start.
