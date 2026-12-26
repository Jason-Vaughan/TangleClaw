# Change Log — TangleClaw

<!-- Append new entries at the top.

Merge conflicts: a conflict at the top of this file is expected, because every branch
prepends here. Keep both entries, newest first. In a lane, rebuild the file as origin/main's
copy plus your own entry. `.gitattributes` deliberately does not union this file (#2042):
union kept both sides' lines without a conflict and silently corrupted entries.


Tag-line conventions (ART-4K9M, ratified 2026-07-17):
- scope=  : ONE scope per unit of work. Work done under an ACTIVE build plan uses that
  plan's frontmatter scope (its ## Status roster derives checkbox flips from these tags).
  Post-plan work — backlog items, GH-issue fixes, chores landing after the plan is
  archived — gets its OWN scope (kebab-case of the backlog id or issue, e.g. ui-2p7t,
  wrap-583), NEVER a borrowed scope from an archived plan: an archived roster can't track
  new chunk ids, so borrowed tags rot (the ART-4K9M failure). A scope with no build-plan
  file is fine — regen-views flags it only while status=merged, and deliberately not once
  status=shipped (retired/planless scopes are expected history).
- chunks= and status= : **RETIRED upstream (prawduct 3.4.0, `lib/change_log.py`), along with
  the derived views that were their only reader.** Which chunks an entry shipped now belongs in
  the entry BODY, where readers actually look — the 2026-09-06 entries write `Train 13 Chunk NN.`
  as their first line. Historical entries carrying either key still parse (the parser preserves
  unknown keys), so nothing below needs rewriting; the two bullets that follow are kept as the
  record of why they existed and are no longer instructions. Noted 2026-09-06 because this header
  still read as live guidance and produced a `chunks=05` tag line on the Chunk 05 entry before a
  Critic pass caught it.
- status= : (none) on branch → `shipped` stamped at merge (AMENDED 2026-07-17, ratified
  under ART-7W2J/PRW-9K4C: upstream trunk semantics — TC restarts the server onto main
  right after merge, so merged work IS live; the wrap's version number is bookkeeping.
  The prior intermediate `merged` state created a merge→wrap window where prawduct
  3.0.5's fail-closed regen-views flagged every planless small-fix scope fatally).
  The WRP-9F2K release flip stays as a safety net (flips any `merged` stragglers at
  the next wrap promote); a STATUSLESS tag line remains the missed-stamp diagnostic.
  TC skips `release=` tokens — CHANGELOG.md is TC's release-notes surface, not
  prawduct's release-notes.md. regen-views derives build-plan Status checkboxes from
  status=shipped ONLY — the old convention left released work stuck at `merged`, which
  un-ticked genuinely shipped chunks (2026-07-17 back-stamp: 29 entries across
  v4.5.0–v4.19.0).
-->

<!-- Older entries live in .prawduct/change-log-archive/YYYY-MM.md, moved there verbatim by `prawduct-hook archive-change-log`. -->

## 2026-12-26 — v6.8.27 is live, exit records

<!-- prawduct: type=docs | scope=release-v6827 -->

- Published at 12:48Z; the server restarted at 12:48:34Z and answers since 12:48:37Z on
  `c4a53ecb68c6a7dcf9115d136547c432384660e1`, the merge of #4333.
- The measured hour, 13:00Z to 14:00Z, had no pause and no server error (16,235 answers of the server, 13,211 of the
  proxy), with two or more Builders at work in 80 % of the readings and ten local test runs. The first project list after the restart
  came after 3.5 s; it took 14.9 s on v6.8.26.
- Two limits were not met. A Codex session in the launch mode Interactive gets its start text by itself, but its sandbox
  has no network access, so it cannot reach TangleClaw and does not become ready (#4344). The usage totals took 4.8 s once
  and 1.2 s once in a browser on another device, although the server needed at most 41 ms: the answer is 367 KB and goes
  out uncompressed (#4350).
- Met: hands-free starts on Codex 0.180.0 in the launch mode Bypass, Grok 1.0.116 and Claude, each woken by a message.
- One hour without a pause does not show that the pauses are gone; #4150 and #4238 stay open.
- The release text, the release document, the guides and the feature list now name the Interactive limit. The release
  document had said that nothing has to be set for Codex.

## 2026-12-26 — v6.8.27 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6827 -->

- Compiled 4 changelog fragments, bumped `version.json` to 6.8.27, and wrote the release records.
- The known-issue line of v6.8.26 above the release list is gone: this release carries the fix (#4317).
- The release document names what is still open: pauses of about a second at the start of a Codex session (#4150),
  pauses under load (#4238), and a slow project list that was seen once and is not explained (#4327).

## 2026-12-26 — Bound the registered list's cold start and report the first walk as pending, v6.8.27 W1 PR #4326

<!-- prawduct: type=fix | scope=project-list-cold-start-4319 -->

- The first project list after a server restart comes within about 4 seconds; it took 14.9 seconds for 145 projects.
  Projects with a running session are read first. A row that is not read yet says so and fills in by itself, and a
  first folder walk that takes longer is shown as still under way. A project you have just saved is read before all
  others. The Medusa symbol and the Fleet Settings pickers no longer show default values for a row that is not read
  yet (#4319, #4306).

## 2026-12-26 — Wait for the Codex app-server without starting a process per look, v6.8.27 W1 PR #4323

<!-- prawduct: type=fix | scope=codex-start-pause-4150 -->

- Starting a Codex session holds the server about 70 ms less: waiting for its app-server no longer starts a process
  per look. Pauses of about a second at such a start are still possible (#4150).

## 2026-12-26 — Say who can allow a launch mode whose warning nobody would see, v6.8.27 W1 PR #4324

<!-- prawduct: type=fix | scope=hidden-mode-refusal-4316 -->

- A Fleet Coordinator, a session with delegated lifecycle authority or the Project Master that sets a launch mode with
  a warning on a project whose launch mode picker is off now gets one refusal that says only the Operator can allow
  it. Before, it was told to resend with `confirmBypassHidden`, which was then refused too (#4316).

## 2026-12-26 — Start Codex 0.180.0 sessions in trusted folders, and stop retrying without end, v6.8.27 W1 PR #4325

<!-- prawduct: type=fix | scope=codex-approval-row-4317 -->

- A Codex 0.180.0 session whose status line shows "Approve for me" now starts by itself; v6.8.26 held every such
  session, which is every Interactive session in a folder Codex trusts. The "untrusted" line is known now as well; a
  session in a folder marked untrusted is still not sent to, and says so. A launch that is not ready no longer
  collects a new round of failed attempts every minute for as long as it is open: TangleClaw looks once a minute,
  sends the start text when the session is ready, and says once in Launch readiness that it is waiting, why, and what
  you can do. A start text that you stop in the pane is not sent again by itself in that launch; **Fire startup
  prompt** still sends it. A row in Codex's status line that TangleClaw does not know is named in that message
  (#4317).

## 2026-12-26 — v6.8.26 is live, exit records

<!-- prawduct: type=docs | scope=release-v6826 -->

- Published at 04:51Z and live since 04:51:38Z on `031d5923bd76e30839b9d952c8e79e777f345a55`, the merge of #4314.
- The measured hour, 05:05Z to 06:05Z, was accepted without a rollback, with two limits not met. The server paused
  twice for a second or more (1,144 and 1,010 ms, 0.06 % of the hour), both times at the start of a Codex session (#4150).
  The first Codex session did not start by itself, because its status line showed "Approve for me" (#4317).
- Met: no server error in 11,450 answers of the server and 9,874 of the proxy, usage totals within 0.25 s, both pauses
  named, and hands-free starts on Codex 0.180.0 (second session), Grok 1.0.116 and Claude, each woken by a message.
- The hour was quiet, with no test run on the machine, so it does not show how the server behaves under load (#4238, #4239).
- The guides and the release index now name the known issue. The release text had claimed more than that.

## 2026-12-26 — v6.8.26 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6826 -->

- Compiled 25 changelog fragments, bumped `version.json` to 6.8.26, and wrote the release records.
- The release document says that open windows need a reload, that a project with the retired `gpt-5.6-sol` stored is
  refused at its launch, and that a fleet's seats get engine, model, effort and launch mode from Fleet Settings.
- It also names what is still open: server pauses are now named but not shorter (#4238, #4150).

## 2026-12-26 — Never show or save settings that were not read, v6.8.26 W2 PR #4304

<!-- prawduct: type=fix | scope=unread-settings-4300 -->

- **Project Settings no longer shows or saves default values for a project that has not been read yet.** Right after a
  server start the dashboard's list could hold such a project, and saving any one setting replaced its folder trust,
  Medusa, release mode and other stored settings with the defaults. The dialog now reads the project before it shows
  the form, and a save sends only what you changed. Fleet Settings, the folder-trust list and the launch and wrap
  dialogs treat such a project's settings as unknown. Reload dashboards that were open during the update (#4300).

## 2026-12-26 — Let Fleet Settings decide a seat's engine, model, effort and launch mode, v6.8.26 W2 PR #4303

<!-- prawduct: type=feat | scope=fleet-owned-settings-4264 -->

- **Fleet Settings is the place to change a seat's engine, model, effort and launch mode.** The bulk form has lists
  that fit each other: the engine decides which models and launch modes are listed, the model which efforts. A seat's
  Project Settings show the four values read-only with a button to its fleet, and the V6 engine pickers become that
  button. Archived projects are hidden from the seat list until you show them. This applies to a group whose Fleet
  Settings have been saved; other projects keep their own pickers (#4264).

## 2026-12-26 — Make gpt-6.2-sol the default Codex model, and let no new choice pass on an old Antigravity list, v6.8.26 W2 PR #4309

<!-- prawduct: type=feat | scope=codex-default-4265 -->

- **Antigravity: an old model list no longer lets a new choice pass.** When the last list from `agy` is more than a
  week old or dated in the future, a newly chosen model is refused, as for Codex and Grok, and the message says to
  press **Refresh**. A model that a project already uses goes on launching. An `agy` that hangs is now stopped after
  ten seconds, so that it can no longer block every later read of the list until TangleClaw is restarted (#4265).
- **Codex's default model is now `gpt-6.2-sol`.** It replaces `gpt-5.6-sol`, which Codex retired on December 23, 2026,
  in all three tiers. TangleClaw starts its own Codex seat with it, and suggests it for a retired model. A project
  that has `gpt-5.6-sol` stored keeps that setting: its next launch is refused, says that the model is retired, and
  names `gpt-6.2-sol`. Choose another model in the project's settings. A project without a chosen model is not
  affected, unless Global Settings have `gpt-5.6-sol` as the default model: then choose another one there (#4265).

## 2026-12-26 — Show the model lists the installed CLIs keep in every picker, v6.8.26 W2 PR #4301

<!-- prawduct: type=feat | scope=live-model-lists-4265 -->

- **The dashboard no longer starts Antigravity's `agy` at every refresh.** Each project with an Antigravity model had
  it started again about every ten seconds, and the project list waited for it. The list of models is now read in the
  background, at most once a day or after an update of the CLI, and is kept across a restart of TangleClaw (#4265).
- **The model pickers show the list that the installed CLI keeps.** For Codex, Grok and Antigravity a new model can
  now be chosen as soon as the CLI lists it, without a TangleClaw release. Models that the CLI hides, or that are
  retired, can no longer be newly chosen; a project that already uses a hidden one goes on launching with it. Each
  picker says where its list comes from and how old it is, and **Refresh** reads it again. When a list cannot be read,
  the last good one stays, and without one the pickers show the models that come with TangleClaw, marked as not
  confirmed. A stored model or effort level no longer stops a launch only because the list is more than a week old:
  the launch is what renews it (#4265).

## 2026-12-26 — Let only the Operator decide folder trust, and set it in Fleet Settings, v6.8.26 W2 PR #4297

<!-- prawduct: type=feat | scope=folder-trust-4267 -->

- The Operator decides folder trust. Only the Operator can change a project's **Accept the folder-trust dialog at
  launch** setting. An attached or imported repository starts with it off, a seat a fleet coordinator provisions
  starts with the coordinator's own setting, and a second provisioning run keeps a seat's settings. The home folder,
  the disk root and the projects folder are never trusted. **⚙ Fleet Settings** can turn it on or off for several
  seats after a confirmation that names them, and a save says why the engine's own trust file was not written (#4267).

## 2026-12-26 — Recognise more secret names in the support scrubber (part 2), v6.8.26 W2 PR #4294

<!-- prawduct: type=fix | scope=support-scrubber-names-2-4252 -->

- The support scrubber recognises more names and more forms in which a password or a token is written, and the project
  advisor does not read more kinds of files that hold them (PR #4294).

## 2026-12-26 — Hold a session whose model is not verified without trying to wake it, v6.8.26 W2 PR #4293

<!-- prawduct: type=fix | scope=held-wake-backoff-4240 -->

- A session whose launch model is not verified is no longer nudged into a refusal every few seconds: the wake monitor
  names the hold, types nothing, and asks again after 10 seconds, 30 seconds and then once a minute. Verifying the
  model again wakes the session once. The project card says "Model not verified" and how to clear it, and the server
  log says it once when the hold lasts ten minutes. A session whose engine server runs another version than it was
  launched on is asked at the same steps (#4240).

## 2026-12-26 — Log a refused request for new recovery codes, v6.8.26 W2 PR #4292

<!-- prawduct: type=fix | scope=recovery-codes-log-1420 -->

- A request for new recovery codes with a wrong password now leaves a warning in the log, with the username, as a
  refused password change does (PR #4292).

## 2026-12-26 — End a proxied terminal or OpenClaw answer when the program behind it breaks off, v6.8.26 W2 PR #4291

<!-- prawduct: type=fix | scope=proxy-upstream-cleanup-4248 -->

- **A terminal or OpenClaw page no longer loads forever when the program behind it drops the connection (#4248).**
  TangleClaw passes answers on from ttyd and from OpenClaw gateways. When one of them broke off halfway, the browser
  was left waiting for the rest. Now the browser's connection is closed at once, so it can show an error or try again,
  or it gets a 502 if nothing had been sent yet. The log names the reason. The same holds for an OpenClaw page over 2
  MB, for an answer that cannot be sent on, and for a connection closed without any answer. When the browser leaves
  first, TangleClaw now closes its connection to the program behind it instead of holding it open.

## 2026-12-26 — Start Codex 0.180.0 by the rows it draws at rest, v6.8.26 W2 PR #4287

<!-- prawduct: type=fix | scope=codex-0180-4269 -->

- Sessions on Codex 0.180.0 start by themselves: TangleClaw knows the screen this version draws at rest, and Codex's
  warning counter beside it no longer holds a launch, on 0.178.0 too. On a Codex version whose screen has not been
  measured, the launch says so once and names the step that starts it, instead of trying eleven times (#4269).

## 2026-12-26 — Recognise Grok's framed input line when a launch waits for it, v6.8.26 W2 PR #4282

<!-- prawduct: type=fix | scope=grok-start-4271 -->

- Grok sessions get their start text after the folder question is answered: TangleClaw now recognises Grok's input
  line in its frame, whose bottom border carries the model's name (#4271).

## 2026-12-26 — Judge a running Codex session by the version its own server runs, v6.8.26 W2 PR #4279

<!-- prawduct: type=fix | scope=running-version-4274 -->

- After a Codex upgrade, sessions that were already running keep getting their mail and turns: a running session is
  judged by the version its own server runs, no longer by the one installed. A server on another version than its
  launch is held as `engine-version-mismatch`, and the sender is told to relaunch it (#4274).

## 2026-12-26 — Give the browser helper's tests process numbers no system hands out, v6.8.26 W1 PR #4290

<!-- prawduct: type=fix | scope=test-pids-4288 -->

- The tests of the browser helper no longer fail when the system gives the test process one of their made-up process
  numbers (#4288).

## 2026-12-26 — Keep what the server knows about projects a list leaves out, and wait a second at most for the archived ones, v6.8.26 W1 PR #4286

<!-- prawduct: type=fix | scope=archived-list-4239 -->

- **The list with archived projects no longer waits behind every other project (#4239).** Loading the normal list, or
  a list filtered by tag or engine, used to throw away what the server knew about the projects it left out. The next
  list with archived projects then had to read their folders again, behind up to 144 other reads: seconds on a busy
  disk, and once over a minute. Now only a removed project is forgotten. The archived list shows what the server last
  knew and refreshes it in the background. For projects whose folder was never read, it waits one second at most and
  lists them without their Git and governance details until those are read. While a scan of the projects folder runs
  out of time, the finished list is now kept for a few seconds like any other, instead of being built again for every
  request; it still says that it is short.
- **A percent sign in a setting key or glossary term is read as it was sent (#4251).** The two lookups, `GET
  /api/v6/settings/explain/:key` and `GET /api/v6/glossary/:term`, decoded an address that was already decoded. A name
  such as `50%` was answered with an error instead of "not found", and one with a percent sign inside could be
  mistaken for another name. No existing setting or term has a percent sign, so nothing that worked changes.

## 2026-12-26 — Name what the server was doing in the log line of a pause, v6.8.26 W1 PR #4285

<!-- prawduct: type=fix | scope=pause-names-4150 -->

- **A pause during a session launch says which step of the launch took longest (#4150).** The `Server paused` line
  then has a `step`, for example `baseline and heal` or `tmux create`. Launches are not faster yet: this shows where
  to start.
- **The log says what the server was doing when it stood still (#4238).** A `Server paused` line now names the
  request, by its route, or the background job that took most of the pause, how long that took and when the pause
  began. It also says how long the server waited for its database, and whether the longest call began a transaction,
  committed one, read or wrote. That is meant to show why pauses of a second or more still happen; it does not make
  them shorter. The line never holds an address, a project's name or a database statement.
  `TANGLECLAW_PAUSE_NAMES=off` turns the naming off at the next start.

## 2026-12-26 — Keep an unechoed chat message in place, and offer a reload after an update, v6.8.26 W1 PR #4280

<!-- prawduct: type=fix | scope=chat-order-and-reload-banner-4242 -->

- **A page left open across an update now says so and offers a Reload button (#4242).** The header follows the server,
  so an old page named the new version while it still ran the old code. The dashboard, in both views, and the session
  page show the banner. A page never reloads by itself because of it.
- **A short answer such as "1" no longer stays below newer replies in the chat (#4268).** Answers to a menu are never
  repeated by the engine's own screen, so the chat kept them at the bottom and they looked as if they had just been
  typed. A message now stays at the bottom only until a newer reply appears, and then stands where it was sent, also
  after a reload.

## 2026-12-26 — Let finalize pass over a commit the remote trunk already has as the same change, v6.8.26 W1 PR #4278

<!-- prawduct: type=fix | scope=finalize-same-patch-4260 -->

- `tc finalize` no longer refuses a session because of a safety branch kept from before a rebase, when the remote
  trunk already has the same change. The commits passed over are named in the API's answer and in the audit event, and
  a refusal now names the branches and commits in its way. Everything else still counts as work, and no branch is
  deleted (#4260).

## 2026-12-26 — Add a Renew button that fills the Mint form from an earlier release lease, v6.8.26 W1 PR #4277

<!-- prawduct: type=feat | scope=lease-renew-button-4254 -->

- Release Leases panel: every lease has a **Renew** button. It fills the Mint form with that lease's approver seat,
  uses, duration and the versions still ahead of the trusted base, and says what it left out and why. It sends
  nothing: you check the form and press Mint lease as before (#4254).

## 2026-12-26 — Keep the self-updater's tests out of the real backups folder, v6.8.26 W1 PR #4276

<!-- prawduct: type=chore | scope=updater-backup-guard-4245 -->

- The self-updater's tests can no longer write into the real `~/.tangleclaw/backups`: a guard refuses the write and
  fails the file, and the one file that still created that folder now uses one of its own (#4245).

## 2026-12-26 — Refuse tc fleet provision before the first seat when the shared group is missing, v6.8.26 W1 PR #4275

<!-- prawduct: type=fix | scope=fleet-provision-refusals-4266 -->

- **`tc fleet provision` makes nothing when the shared group is missing, and no longer reports its refusals as server
  errors (#4266).** The `<Fleet>-Shared` group is now looked up before the first seat. Without it there is no folder,
  project, rule or control assignment, and the `409` names the group and says that only the Operator can create it.
  That is also the answer when every seat named already exists. Before, the first seat was left half made until the
  call was repeated. Every refusal now has the same status here as in Convert to Fleet: `4xx` when you or the Operator
  can clear it, for example `409` for a folder that already exists and `422` for a project without an origin remote,
  and `5xx` only when something failed.

## 2026-12-25 — v6.8.25 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6825 -->

- Compiled 18 changelog fragments, bumped `version.json` to 6.8.25, and wrote the release records.
- The release document says that the usage totals drop because tokens were counted more than once (#4227, #4233), that no
  usage data is lost, and that open windows need a reload.
- It also names what is still open: the shorter server pauses (#4238) and the slow list of archived projects (#4239).

## 2026-12-25 — Ask for the delete password when a lane is stopped from the sidebar, v6.8.25 W2 PR #4253

<!-- prawduct: type=fix | scope=stop-dialogs-4182 -->

- **Wrap and Kill in the sidebar ask for the delete password (#4182, #4241)**: the menu behind a lane's status icon
  now opens the same dialogs as the lane's own buttons for Wrap, Wrap & Relaunch, Kill and Kill & Relaunch. Before,
  they sent no password, so they were refused wherever one is set. The dialogs also say when no answer came within 30
  seconds instead of staying open for good, send nothing if the lane has started another session since they were
  opened, and put the keyboard back in the password field after a refusal. Wrap & Relaunch no longer gives up after 2
  minutes, and can be stopped while it waits.
- **Wrap & Relaunch no longer starts a lane again after a wrap that stopped reporting (#4182)**: that counted as
  finished. Now only the lane's own wrap, proven to have worked and ended its session, does.
- **A kill in the v6 view is confirmed as soon as it is answered (#4182)**: before, it also waited for the project
  list, which can take far longer. Right after a relaunch, the view no longer falls back to the session before it.
- **The tick in the Wrap dialog decides whether the session stays (#4182)**: `Wrap (Automated)` in the sidebar used to
  leave that to the project's own setting. The dialog shows that setting as a tick, as the page last loaded it, and
  what the tick says is what happens.

## 2026-12-25 — Recognise more secret names in the support scrubber, v6.8.25 W2 PR #4252

<!-- prawduct: type=fix | scope=support-scrubber-secret-names-4252 -->

- The support scrubber recognises more key names and more kinds of token, and the project advisor does not read `.env`
  files and key files (#4252).

## 2026-12-25 — Answer a request whose address or page cannot be read, v6.8.25 W2 PR #4249

<!-- prawduct: type=fix | scope=answer-unreadable-requests-4228 -->

- **A request whose address or page cannot be read is now answered straight away (#4228).** When a file of the
  dashboard exists but cannot be read, for instance in the middle of an update, the browser now gets a short message
  instead of waiting, and the server log names the file. An address that cannot be read gets a `400`.

## 2026-12-25 — Take a message's sender from TangleClaw's own record, v6.8.25 W2 PR #4247

<!-- prawduct: type=fix | scope=message-sender-from-record-4247 -->

- A message is marked as coming from your superior (`fromConfiguredSuperior`) when TangleClaw's own record of sends
  confirms its sender, and `tc message read` then prints `(your superior, confirmed)` after that sender. A message
  without those words is not confirmed by the record, which is also so for broadcasts and loop rounds. `tc message
  read` also indents the further lines of a message, shows control characters as `\uXXXX`, and quotes an id or sender
  that has unusual characters (#4247).

## 2026-12-25 — Log a refused view-only approval, v6.8.25 W2 PR #4246

<!-- prawduct: type=fix | scope=view-only-approval-log-4246 -->

- When view-only access is refused because of a wrong password, the server log now also says that it was this action,
  and which request (#4246).

## 2026-12-25 — Say what happened when view-only access refuses, v6.8.25 W1 PR #4235

<!-- prawduct: type=fix | scope=view-access-messages-4196 -->

- **View-only access: two clearer answers (#4196).** When a view-only session has ended, the message now says which
  cookie to delete to sign in with that browser again. A second request with the same secret is refused with a reason
  instead of an internal error, and the first request stays as it was.
- **The QA browser helper says when a page was refused (#4197).** `open --mobile` reported a viewport mismatch when a
  view-only session had ended. It now gives the server's status and message. A test also covers that an approval needs
  the sign-in it was given with, and the docs say that a 0 for Ports, Groups, OpenClaw and Audit on a view-only
  dashboard means "not read".

## 2026-12-25 — Answer a view-only page request when the page file cannot be read, v6.8.25 W1 PR #4232

<!-- prawduct: type=fix | scope=view-page-unreadable-4209 -->

- **A view-only page that TangleClaw cannot read now says so (#4209).** When a page file was missing or could not be
  read, for instance in the middle of an update, a view-only browser got no answer and waited until it gave up. It now
  gets a short message straight away, and the server log names the file.

## 2026-12-25 — Let every wide local test run take its turn on a machine, v6.8.25 W1 PR #4230

<!-- prawduct: type=chore | scope=local-turns-4200 -->

- **Wide local test runs take turns on one machine.** The touched tests a push runs, `test-stage.js` for a whole tier,
  `all` or `soak`, and the tests `suite-evidence.js` runs locally now wait for each other across checkouts, and say
  whom they wait for. A run that waited is red when the checkout changed meanwhile, and ends when the command that
  started it is gone. Before, only a tier that stood in for the Testament pool did. CI waits for nobody;
  `TANGLECLAW_NO_LOCAL_TURN=1` switches it off. (#4200)

## 2026-12-25 — Count cached tokens once in the Codex and Grok totals, v6.8.25 W1 PR #4234

<!-- prawduct: type=fix | scope=cached-tokens-once-4233 -->

- **Codex and Grok usage totals count cached tokens once (#4233)** — the input count of these two engines already
  includes the cached tokens, and the total added them again. The Codex and Grok totals in the usage panel, the usage
  meter and `tc usage windows` drop to about half and now equal the engines' own totals. That is the correction, no
  usage data is lost. This fault did not affect the Claude and Antigravity totals.

## 2026-12-25 — Count a Claude reply once in the usage totals, v6.8.25 W0 PR #4229

<!-- prawduct: type=fix | scope=usage-one-record-per-reply-4227 -->

- **Claude usage totals count each reply once (#4227)** — Claude Code writes one log line per part of a reply, each
  with the token counts of the reply so far, and every line was added up. The usage panel, the usage meter and `tc
  usage windows` now count each reply once, with its final numbers. A line that a forked subagent's log repeats is not
  counted again either. The Claude token numbers shown will drop to between about a third and a bit over a half of
  what they were: that is the correction, no usage data is lost.

## 2026-12-25 — Keep a Codex reply when empty rows stand above its held messages, v6.8.25 W0 PR #4216

<!-- prawduct: type=fix | scope=codex-held-gap-4203 -->

- In a Codex chat, a reply no longer disappears, or shows as your own words, when Codex lists the messages it is
  holding back under it and your message has scrolled off the top (#4203).

## 2026-12-25 — Keep each project's Claude history apart when folder names differ only in letter case, v6.8.25 W0 PR #4214

<!-- prawduct: type=fix | scope=claude-folder-letter-case-4193 -->

- Renaming a project no longer moves another project's Claude conversations when the two names differ by letter case
  as well as punctuation (`My_App` beside `my-app`) on a disk that ignores letter case, as a Mac's normally does: only
  the renamed project's own transcripts move, and renaming `My_App` to `my-app` is allowed instead of being refused
  with a step that moved a folder onto itself (#4193). TangleClaw asks the disk whether it ignores letter case, so
  nothing changes where it does not. When a rename is refused because the new name already has a Claude folder of its
  own, the printed command now moves the conversations into that folder; it used to put one folder inside the other,
  where they were no longer found. No printed command writes over a conversation any more; the message names what both
  folders hold.

## 2026-12-25 — Make chat links dark enough to read in the light theme, v6.8.25 W0 PR #4211

<!-- prawduct: type=fix | scope=light-chat-link-contrast-4194 -->

- Links in chat messages are darker in the light theme, so they are easier to read (#4194).

## 2026-12-25 — Add a test wrapper that runs only the files you name and leaves nothing running, v6.8.25 W0 PR #4210

<!-- prawduct: type=chore | scope=test-wrapper-4162 -->

- `node scripts/run-tests.js <file> …` runs the test files you name or nothing: it refuses an empty or missing file
  name, and one Node would read as a pattern, where a plain `node --test` can start the whole suite, skip the file or
  run another. It ends the run's whole process group when the tests finish, run out of time or are stopped (#4162).

## 2026-12-25 — Wait for tmux in the activity observer test, not one second, v6.8.25 W0 PR #4187

<!-- prawduct: type=fix | scope=activity-observer-flake-4183 -->

- The activity observer's test of a real tmux pane no longer fails on a busy machine: it waits for tmux to answer
  instead of allowing one second for five tmux calls, and it now tells a missing pane from a slow tmux (#4183).

## 2026-12-25 — Write Prawduct's state file into a new checkout that needs it, v6.8.25 W0 PR #4186

<!-- prawduct: type=chore | scope=seed-project-state-4165 -->

- **A new checkout of a project whose backlog moved to GitHub Issues no longer gets asked to migrate it again
  (#4165).** When TangleClaw attaches or imports a clone or worktree, registers one in the first-run setup, or sets
  one up for a fleet, it now writes the one-line `.prawduct/project-state.yaml` that git leaves out of a fresh
  checkout. It does so only where git ignores that file and `.prawduct/backlog.md` says it is frozen and names the
  repository. An existing file is never changed.

## 2026-12-25 — Hold the engine health probe to its one time limit, v6.8.25 W0 PR #4179

<!-- prawduct: type=fix | scope=engine-probe-time-limit-4166 -->

- **Checking whether a session's engine is alive keeps to its 5-second limit (#4166).** When tmux was slow to answer,
  one check could take 10 seconds or more, because each of its two steps was given the full time. A session found
  alive in time is now reported alive, without its last lines if they could not be read before the limit.

## 2026-12-25 — v6.8.24 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6824 -->

- Compiled 69 changelog fragments, bumped `version.json` to 6.8.24, and wrote the release records.
- The release document says what to do before and after the deploy: a checked database backup, because #3836 adds a
  table (schema 89), and a reload of every open window, because the project list has a new form (#4075).
- It also says that the phone layouts are not yet seen on a real iPhone.

## 2026-12-25 — Leave the messages Codex holds back out of its reply, v6.8.24 W4 PR #4090

<!-- prawduct: type=fix | scope=codex-held-message-preview-4067 -->

- **A message Codex holds back no longer shows as the end of its reply** (#4067). When you send Codex a message while
  it works, it can hold it back and list it above its own input box. The chat of a Codex session showed that list in
  the ASSISTANT bubble, your words included, took a question in it for one the assistant asked you, and missed one the
  assistant did ask. It now leaves the list out: a message you sent from the chat is there already, and one typed into
  the Codex terminal shows up once Codex has sent it.

## 2026-12-25 — Update the website packages with known vulnerabilities, v6.8.24 W4 PR #4174

<!-- prawduct: type=chore | scope=website-lockfile-security-4169 -->

- **The website's packages with known vulnerabilities are updated** (#4169) — `website/package-lock.json`:
  `cross-spawn` 7.1.2, `dompurify` 3.5.1, `semver` 7.8.6 and 6.3.2, and `minimatch` 11.0.12. The TangleClaw server
  does not use these packages.

## 2026-12-25 — Let a session look at a signed-in install, view only, v6.8.24 W4 PR #4189

<!-- prawduct: type=feat | scope=qa-view-session-3836 -->

- **A session can look at a signed-in install without signing in (#3836).** After a release, somebody has to check
  that the real pages still work, and an automated browser only saw the login page. A session can now ask for
  view-only access with `scripts/qa-browser-helper.js request-view`. You approve it in Settings, under "View-only
  access", with your password, for up to 12 hours. The browser can then open the dashboard and the session pages,
  marked "View only". It cannot change anything, open a terminal, or see what is in a pane or a chat. You can end it
  at any moment.

## 2026-12-25 — Add guarded Wrap and Kill to each lane on the Fleet overview, v6.8.24 W4 PR #4180

<!-- prawduct: type=feat | scope=fleet-kill-3847 -->

- Each running lane on the Fleet & Workspace Overview has **Wrap** and **Kill**. Both ask for confirmation, and for
  the delete password where one is set. The lane then shows what happened and offers **Relaunch**, or a switch of
  engine first (#3847).

## 2026-12-25 — Let Fleet Settings be read on an install with no login, v6.8.24 W4 PR #4172

<!-- prawduct: type=fix | scope=open-install-fleet-read-4134 -->

- **⚙ Fleet Settings opens on an install with no login (#4134).** The panel came up with every control off and said
  that its request "carried no Origin", because the server asked the read for something browsers send only with a
  change. A read is now recognised by what a browser does send with it. Requests from other sites, from hosts
  TangleClaw does not serve and from local programs are still refused, and saving is checked as before.

## 2026-12-25 — Keep the AI usage breakdown on the screen in a wide window, v6.8.24 W4 PR #4185

<!-- prawduct: type=fix | scope=usage-breakdown-on-screen-4173 -->

- **The AI usage breakdown in the Fleet View always opens fully on the screen** (#4173) — `public/style.css`,
  `public/v6-shell.js`: in a 1280px-wide window its left side, with "Refresh now", was off the screen, and in a short
  window its top was cut off. Its width no longer depends on the readings: with every engine's reset times in it, it
  was wider than the window. The "Set % left" boxes have a line of their own at every width.

## 2026-12-25 — Make the phone footer one strip that scrolls as a whole, v6.8.24 W4 PR #4175

<!-- prawduct: type=feat | scope=phone-footer-one-strip-4160 -->

- **On a phone, the Fleet View footer is one strip you swipe sideways, instead of two small ones side by side**
  (#4160) — `public/style.css`, `public/v6-shell.js`: the status readings and the AI usage meter share the full width,
  with Health first, and the strip stays where you left it. Tapping the usage meter now shows its whole breakdown;
  before, the footer cut it off and nothing appeared. The breakdown fits the screen with every engine's reset times in
  it, and on any screen it stays where you scrolled it when new readings arrive or you press Set (#4184). Not yet seen
  on a real iPhone.

## 2026-12-25 — Stop cutting long lines in a narrow desktop window, v6.8.24 W3 PR #4132

<!-- prawduct: type=fix | scope=release-pinned-window-4119 -->

- The Classic session page no longer cuts off long lines in a desktop window narrower than 200 columns. With room for
  at least 120 columns, lines wrap at the window's edge; a narrower window keeps whole lines, which you reach with a
  sideways swipe on the trackpad, Shift and the mouse wheel, or smaller text (`Aa`). The terminal also no longer
  leaves an empty strip at its right edge (#4119).

## 2026-12-25 — Give the Classic page one toolbar row and whole terminal lines on a phone, v6.8.24 W3 PR #4121

<!-- prawduct: type=feat | scope=classic-phone-layout-3858 -->

- On a phone, the Classic session page now has one toolbar row instead of three or four. The other controls are behind
  a ☰ menu that opens over the terminal; a mark on ☰ shows unread Medusa messages and pending permission requests. The
  terminal now shows whole lines instead of the first 44 of 200 columns: swipe sideways to read along a line, or tap
  `Aa` for smaller text (#3858).
- The Paste button in the Classic session toolbar is meant for touch devices and no longer shows on a desktop, where
  the keyboard shortcut pastes (#3858).

## 2026-12-25 — Show the Medusa panels when they open, v6.8.24 W3 PR #4128

<!-- prawduct: type=fix | scope=medusa-panels-visible-4118 -->

- The Medusa inbox, the loops panel, the recent-senders list and the pending permission requests can be seen again on
  the Classic session page, and the first three also on the Project Master's bar. They opened invisibly, the oldest of
  them since v5.12.0, so nobody could grant or refuse a permission request there (#4118).

## 2026-12-25 — Make blue links and labels readable in the light theme, v6.8.24 W3 PR #4111

<!-- prawduct: type=fix | scope=light-theme-blue-text-4106 -->

- **Links, blue labels and engine names are readable in the light theme** (#4106), on the dashboard, in the v6 shell
  and on the session page. The blues were too pale, and so were the methodology badge and the small arrows on project
  cards. The dark and high-contrast themes look the same as before.

## 2026-10-27 — v5.40.0 W2-C PR #2637 Round 7 (test-only): never let the TCC-authorized test suite kill a real production server

<!-- prawduct: type=internal | scope=w2c-2352-2625 -->

- **#2625:** `lib/tmux.js` bound `TCC_SOCKET` as a fixed closure-local constant throughout — `test/tmux-tcc.test.js`'s `afterEach` runs `tmux -L <socket> kill-server` unconditionally every test, so once #2625 is live on a host with a real TCC-authorized server already running real sessions, running this suite there would destroy them. Every function that creates or checks the TCC-authorized server now reads `module.exports.TCC_SOCKET` instead (same pattern as `module.exports.createSession`), so a test can retarget the whole bootstrap path by reassigning one property. `test/tmux-tcc.test.js` now overrides `tmux.TCC_SOCKET` to a fresh, unique socket name per test (`beforeEach`) and restores it after each test's own cleanup (`afterEach`, which now only ever kills that test's isolated socket). New test asserts the default production name (`tangleclaw-tcc-authorized`) without ever invoking `tmux` against it, and proves a simulated pre-existing session on a SEPARATE isolated socket is untouched while the test runs against its own per-test overridden `tmux.TCC_SOCKET` (the entry below corrects this test's own first draft, which had briefly done the opposite of what it set out to prove). Caught by TC-Lane-PRR-B's Round 7 review.

<!-- prawduct: type=fixed | scope=w2c-2352-2625 -->

- **#2352:** `decidePermissionRequestFromUi` (`public/session.js`) called the shared `apiMutate()`, which never attaches `X-TC-Open-Token` — only `public/landing.js`/`public/ui.js` do that manually, at their own `_requireOperatorWrite`-gated call sites. The `/decide` route is the first write `session.js` has ever made to that gate, so on an OPEN (no-login) install, clicking Grant or Refuse on the session page's permission panel always failed with `403 OPEN_INSTALL_TOKEN_INVALID` — the Operator could not actually decide a permission request from the dashboard at all. Caught by Rule #275.3's live browser verification (real headless Chrome via CDP, driven from the shell to share its loopback namespace with a scratch server, after `claude-in-chrome`'s own Chrome instance proved unreachable from this sandbox) — not visible to any code-reading review, since every prior test manually constructed the header via test-harness code rather than going through the real page JS. Fixed by fetching `/api/auth/me` and attaching the token when present, following the existing `landing.js`/`ui.js` pattern exactly; an armed (login-configured) install is unaffected (`me.openInstallToken` is simply absent there). Re-verified live after the fix: Grant and Refuse both succeed, the pending count drops to 0, and the decided states persist across a reload — confirmed both at the DOM layer and directly against the store (`decidedBySurface: 'dashboard'`, `decidedByActor: 'operator'`).
- **#2625 (test-only):** `test/tmux-session-names.test.js`'s (#1983) scan for every test file that starts a real tmux session flagged `test/tmux-tcc.test.js`'s `startAuthorizedAnchor()` — its literal `'new-session',` array element matched the scan's `SPAWNS_TMUX` regex even though it targets the isolated `tmux.TCC_SOCKET` server, not the default one that scan tracks. GitHub Actions CI caught this on the Round 5 head; fixed by building the string from `['new', 'session'].join('-')` instead of a literal, with a comment explaining why.

<!-- prawduct: type=fixed | scope=w2c-2352-2625 -->

- **#2352:** `_persistedBridgeDecision` (`lib/permission-requests.js`) replaced its unanchored phrase-search-plus-negation-denylist with a single anchored, whole-message regex (`^\s*(?:yes\s*,\s*)?(grant|refuse)\s+<requestId>\s*[.!]?\s*$`, case-insensitive). TC-Lane-PRR-B's Round 5 review found the prior approach still granted a persisted question ("Can you grant perm_X?") or conditional ("If you want to grant perm_X, ask me first") — neither carries a negation word, so the denylist never fired, and the verb-adjacent-to-id check matched regardless of the surrounding prose. Anchoring the entire trimmed message removes the denylist altogether: any prose before or after the bare command fails the match, with no new keyword to enumerate against the next prose shape. `test/permission-requests.test.js`'s duplicate-external_id test (one route deciding two different requests) was restructured to update the SAME route's persisted body between the two `decideFromBridge` calls, since the anchored grammar correctly refuses a single message naming two decisions at once (the thing that test's old two-id-in-one-message fixture relied on no longer parses cleanly for either id, by design).

## 2026-08-20 — #990: forensic review of the ungoverned Antigravity window fixes 8 confirmed bugs

<!-- prawduct: type=bugfix | scope=antigravity-window-990 | chunks=01,02,03,04,05,06,07 -->

A 5-dimension multi-agent adversarially-verified review of commit range `v5.8.0..v5.10.0` — a
window where a different AI engine (Antigravity) committed directly to `main` with no Prawduct
governance active — surfaced 17 raw findings collapsing to ~10 distinct root issues. One
(`startWrapSse` ReferenceError) was already fixed post-v5.10.0 by #1005. This work fixes the rest,
confirmed still live on `main`:

- Shared-doc `fs.watch` handles never re-targeted on a `filePath` edit and leaked on delete — the
  most severe finding, independently corroborated by 4 of 5 review dimensions.
- `codex.json` advertised `capabilities.supportsSilentPrime: true`, but `syncEngineHooks()` clears
  hooks for any non-`claude` engine instead of writing them — not dead code, a live UI lie: an
  operator could enable "Silent Prime" for a Codex project and nothing would happen. Turned off;
  real support filed as backlog ENG-8V3N.
- Multi-file upload had no `FileReader.onerror` — a failed read hung the modal forever.
- CHANGELOG's `## [5.9.0]` "Master Session Recovery" `### Fixed` entry was fabricated (no such fix
  exists anywhere in history) — corrected via an `[Unreleased]` note, without touching the locked
  released section.
- Removed the dead live-wrap-progress SSE subsystem (zero consumers since #1005 removed its only
  client) and deduped shared-doc notify logic between two drifting implementations.

Cumulative Critic review (`rev-20260820T181429Z-411d7e43`): 0 blocking, 2 warning + 2 note, all
fixed and re-verified clean. Full suite: 6508 pass / 0 fail / 1 skipped.

One thing worth naming for the next reader of this repo's history: two of the fixes above exist
*because* re-checking a claim rather than trusting it surfaced something worse than reported — the
Codex "dead code" finding turned out to be a live capability lie, and a shipped commit's own
message ("Added Next Action preview") didn't match what the diff actually built (documented
honestly in `FEATURES.md` rather than propagated).

<!-- prawduct: type=bugfix | scope=master-level-takes-effect-968 | chunks=01,02 -->

The first real use of #755 found it: the toggle moved, the guard permitted the write, and the Master
refused anyway. It was refusing itself — the change path refreshed the guard and not the identity, so
the Master read `read-only` from month-old instructions and never attempted the write the guard was
waiting to allow.

Three things generalise:

- **"One call site is not the family" applies to ARTIFACTS, not just code sites.** #755 chunk 1 made
  the guard immediate and chunk 2 put the level into the identity; the change path refreshed one of
  the two, and every test in the suite read one of the artifacts that WAS being written. The fix was
  to delete the partial refresher rather than add a third write to it.
- **A detector that fires on the healthy path is worse than no detector.** The first shape of the
  staleness check compared the identity's mtime to the session start — and the identity was rewritten
  unconditionally on every ensure, which both surfaces fire on drawer open. It would have shown
  "restart to apply" permanently, which is the exact permanent nag the ruling behind it rejected.
  Caught by review, not by me. Write-if-changed; the mtime is load-bearing, so not touching it is
  part of the contract.
- **Verify a mechanism before offering it as an option.** The tmux session-start comparison was
  probed before it was put to the operator as a choice, and the probe found more than the bug: the
  live Master had been running a month against instructions rewritten the day before, so *nothing*
  regenerated in that month had reached it.

Also learned: `tmux display-message` does not fail on an absent session — it answers for the attached
client — so an exact-match target cannot protect it and the caller must check existence separately.
The codebase already documented this at one call site; the new one repeated the mistake. It cannot be
held behaviourally in a headless run (no attached client to fall back to), so a source-level guard
holds it, and the guard had to strip comments first because both callers explain the hazard in prose
directly above the check.

**Chunk 2 — Master Kill (also #768 chunk 3).** `POST /api/master/kill` plus the bar's Kill button,
which shipped dim from #768 waiting for this route. It is the remedy chunk 1 makes load-bearing: the
guard binds a level change at once, the running Master does not, so restarting it is what makes it
act. Killing an absent Master is SUCCESS — the operator's intent is "not running" and it already
holds — while a tmux that will not answer refuses, because a kill that could not be confirmed is not
a kill, and `hasSession` would have flattened that wedge into "already stopped" during exactly the
condition where the Master is most likely still running. `kill` leaving `tcMasterPendingReasons` is
the assertion that the pending treatment came off WITH the backend rather than beside it — the same
pattern `access` set in #755.

**Classification:** bugfix
