# API Guide

What the server's API is for, family by family: who uses it, how it is used and what it refuses. Every operation the server answers belongs to one section here; `docs/api-route-index.json` holds the exact list.

A session normally uses `tc`, which finds the address and sends the right headers. The `tc` Command Reference describes it. This guide is for what `tc` does not cover, and for understanding a refusal.

## How requests are asked and answered

The address is in `TANGLECLAW_API`, which each launched session has. Requests and answers are JSON. A refusal has a status, a text in `error` and a fixed word in `code`; programs should read `code`. An address nobody answers gives `404 NOT_FOUND`.

A request that changes something has to say who asks: a signed-in person, or a session by its headers `x-tangleclaw-project-id` and `x-tangleclaw-launch-id`. Without them the answer is `403 LAUNCH_BINDING_REQUIRED`; after the session was replaced it is `403 LAUNCH_BINDING_INVALID`. Many operations are the operator's alone. In a path, a word that starts with a colon stands for a value.

## Server status, version and updates

Check server health, inspect the running version and apply an update.

**Who uses it:** The dashboard, `tc freshness` and release verifiers.

**How to use it:** The operator or an authorized session can update and restart. Only the operator can pull. A dirty checkout blocks updates. Request restart separately. A wrap blocks restart with `WRAP_RESTART_BLOCKED`.

After restart, open `GET /api/update/verification` as the signed-in operator without launch headers. Pass only fresh JSON to the verifier on standard input. Match `runningVersion`, `startupSha` and `startedAt` to the new instance. Check `checkedAt`, `quickCheck` (`ok`), `schemaVersion` and seven table `counts`. Stop on refusal. Never open the live database externally.

**Paths:** `/api/health`, `/api/version`, `/api/server-info`, `/api/system`, `/api/update-status`, `/api/update/apply`, `/api/server/restart`, `/api/update/verification`

## Activity, scorecard and awareness

What happened on this install: the activity log, the scorecard of this machine's projects, and which sessions never confirmed their launch context. The page also reports here that it loaded.

**Who uses it:** The dashboard, for the sessions without confirmation and its own report. The log and the scorecard have no page; they are read by a direct request.

**How to use it:** Filter the log with `project`, `type` and `limit`. The scorecard always answers 200 and says in `status` whether it is `ok`, `stale` or `missing`.

**Paths:** `/api/activity`, `/api/scorecard`, `/api/awareness`, `/api/dashboard/boot`

## Login, password and recovery

Signing in and out, the first account of an install, changing the password, and one-time recovery codes.

**Who uses it:** People, through the login page and Settings. A session of a project has no account and does not call these.

**How to use it:** Login takes a user name and a password and sets a cookie. New recovery codes need the current password again and are shown only once. Wrong recovery codes are limited in number (`RECOVERY_RATE_LIMITED`). The first account can be made only while the install waits for one.

**Paths:** `/api/auth/login`, `/api/auth/me`, `/api/auth/password`, `/api/auth/recover`, `/api/auth/recovery-codes`

## View-only access

Lets a session look at the dashboard for a limited time without being able to change anything.

**Who uses it:** A session asks and collects; the signed-in operator approves or revokes.

**How to use it:** The session sends a reason and the hash of a secret of its own. The operator approves with the password typed again and a number of minutes. The session then exchanges the secret for a view cookie; until then it is told `VIEW_ACCESS_WAITING`. Revoking needs no password.

**Paths:** `/api/view-access`, `/api/view-access/:id/approve`, `/api/view-access/collect`

## First setup and HTTPS

What the setup wizard does: create the projects folder, find existing projects, make a certificate, put the login in front, and say what became of it. Also the repair of a Caddy file that no longer matches.

**Who uses it:** A person in the setup wizard, and the Caddy banner on the dashboard.

**How to use it:** The wizard calls these in its own order. Starting the login front restarts the server, so its result is read afterwards from `provision-status`. The Caddy repair either writes the generated file back or records that the difference is wanted.

**Paths:** `/api/setup/scan`, `/api/setup/complete`, `/api/setup/generate-cert`, `/api/https/remote-ca-plan`, `/api/caddy-drift/resolve`

## Global settings and rules

The settings and the global rules that hold for the whole install, the startup prompt, the service token and mouse mode in the terminal.

**Who uses it:** The operator, through Settings. The session page switches mouse mode for its own terminal.

**How to use it:** Read the configuration with `GET`, change named fields with `PATCH`; secrets are never in the answer. The policy for messages between fleets has a route of its own and is refused in the general one (`DEDICATED_POLICY_ROUTE_REQUIRED`). A new service token takes effect in each project at its next launch. Every setting is explained in the configuration reference.

**Paths:** `/api/config`, `/api/config/medusa-cross-fleet-policy`, `/api/rules/global`, `/api/startup-prompt`, `/api/service-token`

## Session rules and learnings

The startup rules of each project with their history and state, and the learnings a rule can come from.

**Who uses it:** The operator, on the rules page. A session may propose a rule for its own project and change or withdraw its proposal; `tc rules` and `tc learnings` read them.

**How to use it:** Only the operator creates, approves, retires, restores or deletes a rule that governs. Several proposals can be decided at once. The rules shipped for the Admin-PM ask for a confirmation before they are changed. `deliveries` says which session received which set.

**Paths:** `/api/session-rules`, `/api/session-rules/:id/status`, `/api/session-rules/bulk-decide`, `/api/learnings`

## Engines, models and canaries

Which AI engines and models this install can start, their effort levels and extensions, warnings about models that end, and the check of an unknown engine build.

**Who uses it:** The launch and settings pages, and the operator for the checks of a build.

**How to use it:** `?refresh=1` looks for newly installed engines, and `models/refresh` reads an engine's list of models again. A build that was not checked can be allowed only by the operator, who gives a reason, the last version that worked and the way back.

**Paths:** `/api/engines`, `/api/engines/:id/models`, `/api/engines/:id/effort`, `/api/engines/:engineId/canary`, `/api/models/status`

## Ports

The register of network ports, so that two projects never take the same one.

**Who uses it:** Every session and service that listens on a port; `tc ports` reads the list.

**How to use it:** Lease a port before use and release it afterwards. A lease change needs the launch headers of the session, or the service token while that is switched on. `409` means that another project holds the port, or that a program without a lease listens on it. A lease that is not permanent ends unless a heartbeat renews it.

**Paths:** `/api/ports`, `/api/ports/lease`, `/api/ports/release`, `/api/ports/heartbeat`

## Usage and quota

How much of each provider's quota is used in its 5-hour, weekly and monthly window, and how full each live session's context is.

**Who uses it:** The usage window of the dashboard, coordinators, and `tc usage`.

**How to use it:** The windows are computed from the engines' own logs and are estimates. The probe asks the engine itself, on request or at the chosen interval. Only the operator records a correction, as a percentage. The windows answer carries an `ETag`. While the same reading of the logs stands, a poll whose `If-None-Match` matches it gets a `304` with no body. A full `200` answer is gzip-compressed when the request accepts gzip and the body is large enough. Within one answer the hours until the weekly reset can be up to 20 seconds old.

**Paths:** `/api/usage/windows`, `/api/usage/probe`, `/api/usage/refresh`, `/api/usage/calibrate`, `/api/usage/sessions`

## Uploads and clipboard

Files, pictures, copied text and secrets that a person hands to a session.

**Who uses it:** People, on the session page.

**How to use it:** An upload goes into the project's `.uploads` folder. A secret is sent as a file or pasted into the terminal; the list of pending secrets shows names only, and only the operator can send, see or delete one. `clipboard` returns what was last copied in the terminal.

**Paths:** `/api/upload`, `/api/uploads`, `/api/sessions/:project/clipboard`, `/api/sessions/:project/secure-clipboard`

## Projects

The projects of this install: list, create, attach a folder, import, change settings, archive and delete, and repairs of old hooks and settings files.

**Who uses it:** The operator, on the landing page. The Admin-PM may create and archive when the operator has allowed it to provision.

**How to use it:** `GET` returns a project with its state. Adding one from an existing folder is `attach`. Most changes are refused for everybody but the operator. The two scans only read; repairing is a separate call.

**Paths:** `/api/projects`, `/api/projects/:name`, `/api/projects/attach`, `/api/projects/import`, `/api/checkouts`

## Plans and stranded wraps

The plans a project serves, each with a link to hand on, and wraps whose branch was pushed but never got a pull request.

**Who uses it:** The operator, and a session for its own project.

**How to use it:** The list of plans accepts the project's number or name. A stranded wrap can be checked against GitHub again, acknowledged at its exact commit, or given a pull request.

**Paths:** `/api/projects/:project/plans`, `/api/projects/:project/stranded-wraps`

## Project documents and publishing

The documents a project shows in the dashboard, among them its five workspace pages for sprints, charter, roadmap, reports and Kaizen, and the preview of a link in the chat.

**Who uses it:** People read them in the dashboard. The operator, a Fleet Coordinator or an assigned delegate publishes, with `tc docs workspace-publish`.

**How to use it:** Publishing names the digest of the version it replaces, so a change made by somebody else is refused instead of overwritten. `/ssot/...` leads to the document in the dashboard.

**Paths:** `/api/v6/projects/:id/ssot-docs`, `/api/projects/:name/workspace/roadmap/publish`, `/ssot/:project/:docId`, `/api/v6/unfurl`

## Groups and shared documents

Groups of projects that belong together and the documents they share, with a lock for editing, a record of every revision, and notices of changes.

**Who uses it:** The operator, and sessions of the member projects; `tc docs` covers the daily use.

**How to use it:** Each request carries the launch headers. A session sees only its own groups; any other answers `404`. Lock a document before editing it and unlock it afterwards. Registering, renaming or deleting a document and changing a group are the operator's.

**Paths:** `/api/groups`, `/api/shared-docs`, `/api/shared-docs/:id/lock`, `/api/shared-docs/:id/attest`, `/api/shared-docs/:id/events`

## Session history and continuity

What earlier sessions of a project did: their list, summaries and transcripts, and a search through them.

**Who uses it:** People, on the history page of a project, and sessions that look something up.

**How to use it:** The search covers the summaries unless `scope` asks for the transcripts. One session can be opened, and its transcript searched, by its id. These routes only read.

**Paths:** `/api/continuity/:project/sessions`, `/api/continuity/:project/search`, `/api/sessions/:project/history`

## Switchboard messages

Mail between sessions: send, read, answer, close, take back, and see who can be reached and what was delivered. The same operations exist for a project's session and for the Admin-PM.

**Who uses it:** Sessions, through `tc message`, which sends the needed headers; people, in the message panel.

**How to use it:** Every write needs the launch headers of the session that acts. A message to another fleet follows the policy in Settings and may be refused with `CROSS_FLEET_FORBIDDEN`. Whoever starts an exchange closes it. The fleet-wide reads list messages that were not noticed.

Both participants’ Medusa status reads can report a `wakeBlock`. Its `reason` is `input`, `unconfirmed`, `busy` or `unreadable`. Only `input` means text was observed. The warning contains no message or terminal text.

**Paths:** `/api/sessions/:project/medusa/send`, `/api/master/medusa/send`, `/api/medusa/deliveries`, `/api/medusa/escalations`

## Chunk boundaries

Receipts for finished pieces of work: a Builder records one, a coordinator clears the session after it, and the next piece may start only when the receipt is complete.

**Who uses it:** Builders and coordinators, through `tc chunk-boundary`.

**How to use it:** Read a receipt by its id, or by assignment and chunk. Each step moves a receipt on; one that is out of order is refused. `validate-next-dispatch` only reads and answers with `ok` or a HOLD.

**Paths:** `/api/sessions/:project/chunk-boundary`, `/api/sessions/:project/chunk-boundary/:receiptId/clear-intent`, `/api/tc/chunk-boundary/reconcile`

## Governed wrap and finalize

Ending a session in a controlled way: a wrap that is asked for first and decided afterwards, and the retirement of a session that has nothing open.

**Who uses it:** The operator, and coordinators with authority over the session; a session retires itself with `tc finalize`.

**How to use it:** A request records the facts of that moment, and the decision is checked against them again before anything runs. An open request can be withdrawn. Its progress can be followed as a stream.

**Paths:** `/api/sessions/:project/governed-wrap`, `/api/sessions/:project/finalize`

## Wrapping a session

The wrap that closes a session's work: start it, follow it, stop it, ask the session to fix a step that blocked, and see what became of the pull request.

**Who uses it:** The operator in the wrap drawer, coordinators with authority, and `tc wrap`.

**How to use it:** Start one with `POST`, then follow `status` or the stream. Stopping and setting aside name the exact run, so they never touch a newer one. A documentation note can be dismissed with a reason.

**Paths:** `/api/sessions/:project/wrap`, `/api/sessions/:project/wrap/status`, `/api/sessions/:project/wrap/cancel`, `/api/sessions/:project/wrap/pr-status`

## Merge gate

Holds that keep a pull request, branch or issue from being merged, and the question whether one may be merged now.

**Who uses it:** Coordinators and reviewers, through `tc merge-gate`.

**How to use it:** The server records who issued a hold from the caller's launch, not from the request. Only the issuer or the operator acknowledges it; an authorized coordinator may override it. Publishing the result to GitHub does nothing unless it is switched on in the request.

**Paths:** `/api/sessions/:project/merge-gate/holds`, `/api/sessions/:project/merge-gate/evaluate`

## Lifecycle handoff

The careful replacement of one session by another: checkpoint, wrap, end, start the successor, check it, take over.

**Who uses it:** Coordinators with authority over the session, and the operator; `tc handoff` finds and clears one that got stuck.

**How to use it:** A project has at most one open handoff (`LIFECYCLE_HANDOFF_IN_PROGRESS`). Each step has its own call and records what was seen. A blocker can be recorded, and an open handoff can be cancelled. Cleaning up a stale one needs the diagnosis first.

**Paths:** `/api/sessions/:project/lifecycle-handoff`, `/api/sessions/:project/lifecycle-handoff/:handoffId/takeover`

## Launch, isolation and recovery

Evidence about launches: which steps a session read, whether it runs apart from its engine's shared process, and which launches wait for a person before they may go on.

**Who uses it:** The operator, on the recovery page; coordinators read, and one with a grant may clear another project's launch.

**How to use it:** Clearing a recovery names the exact session, launch and revision. Several can be cleared in one request, which reports on each. `preflight` and `launch-check` only read. Overriding isolation is the operator's alone.

**Paths:** `/api/launch/recovery-held`, `/api/launch/isolation`, `/api/launch-sequences`, `/api/sessions/:project/launch/recovery-clear`, `/api/sessions/:project/preflight`

## Engine health, failover and model switch

Whether the engine behind a session works, and the ways out when it does not: restart it, change to another engine or model, or go on by hand.

**Who uses it:** The operator, on the session page; a coordinator with authority through `tc model switch`.

**How to use it:** Nothing is changed by itself: a failover needs `userConfirmed`. A model switch normally waits for a finished piece of work; the mode for an outage does not. The probe can be told that a long task is running.

**Paths:** `/api/sessions/:project/engine-health`, `/api/sessions/:project/engine-failover`, `/api/sessions/:project/switch-model`

## Decisions and permissions

Questions a session cannot go on without, and requests for a permission, kept until somebody answers.

**Who uses it:** A session asks, through `tc decision`. The operator answers in the dashboard.

**How to use it:** An answer repeats the digest of the question, so that it cannot land on a changed one. A session reads only its own requests. Permission requests end as granted or refused, and the receipt stays readable.

**Paths:** `/api/decisions/:decisionId/answer`, `/api/sessions/:project/decisions`, `/api/permissions/requests/:requestId/decide`

## Sessions

Start, watch, type into and end a session.

**Who uses it:** The operator and authorized project coordinators.

**How to use it:** `POST` starts and `DELETE` ends a session. `status` reports activity. `peek` shows output. Slash commands require the operator or an authorized clear (`SLASH_COMMAND_OPERATOR_ONLY`). Process lists cover OpenClaw.

Active status shows `wakeBlock` after two checks at least 90 seconds apart find the same wake blocked. UTC `since`, `reasonSince` and `observedAt` mark the wait start, current reason start and last check. Null or absent means no current warning.

Signed-in operators with CSRF proof POST `projectId`, `sessionId` and `mode` (`view` or `input`) to `raw-terminal`. Use the in-memory ticket once within 15 seconds. POST `cancel` with the view label to close.

Admin-PM and Advisor use `POST /api/admin-fleet/raw-terminal` with only `seat` (`master` or `advisor`) and `mode`. Close with only `cancel` and the view label from the same browser session. The same sign-in, origin, CSRF and ticket rules apply. This route cannot start a session. Admin-Claude, Admin-Codex, Admin-AGY and Admin-Grok use the project route.

Admin terminals open read-only. Choose **Enable input** and confirm to type or paste. Closing, collapsing or leaving the view revokes access. Sending Admin-PM chat can open a visible read-only view to follow the reply. If Switchboard reports a draft, inspect and save it before clearing it yourself.

**Paths:** `/api/admin-fleet/raw-terminal`, `/api/sessions/:project`, `/api/sessions/:project/status`, `/api/sessions/:project/peek`, `/api/sessions/:project/command`, `/api/sessions/:project/raw-terminal`

## Release leases and receipts

The permission to release: a limited lease from the operator, the reviewers who may sign, and their signed verdicts on a pull request.

**Who uses it:** The signed-in operator grants and revokes; a reviewer's own session records its verdict.

**How to use it:** The server takes the reviewer's role from its own records, never from the request. The policy is switched on only with the digest of the approved rule. A revoked lease or role stays in the history.

**Paths:** `/api/release-leases`, `/api/release-leases/policy`, `/api/release-leases/reviewer-roles`, `/api/release-qualification-receipts`

## Coordinator roles and rotation

Which projects are coordinators, and the exchange of a coordinator's full context for a fresh one without losing its open work.

**Who uses it:** The operator assigns and revokes the role; the coordinator rotates itself with `tc rotation`.

**How to use it:** `prepare` stores a checkpoint and closes the coordinator to new work. `resume` is accepted only when the receipt of the new context agrees with what the server sees. The operator can abandon a rotation that cannot finish.

**Paths:** `/api/coordinator-roles`, `/api/rotations`, `/api/tc/rotation/prepare`, `/api/tc/rotation/resume`

## Launch context and workload of a session

What a session asks about itself: who it is, its launch steps, the other sessions, its own work report, and a look at a terminal.

**Who uses it:** Sessions, through `tc whoami`, `tc start`, `tc sessions`, `tc workload` and `tc capture`.

**How to use it:** The server checks the launch headers. The steps are read and acknowledged one page at a time; `review` reads them again and changes nothing. `/api/tc/rules-check` is for Claude's session-start hook: one line saying whether the caller's rule files on disk match the rules in force, differ, or could not be checked. It compares files only and changes nothing. Capturing another session's terminal needs a coordinator's authority, is limited in length and hides secrets. Only the operator narrows a work report.

**Paths:** `/api/tc/whoami`, `/api/tc/start/next`, `/api/tc/rules-check`, `/api/tc/sessions`, `/api/tc/workload`, `/api/tc/capture`

## Fleet coordinator and provisioning

Building and governing fleets: who may coordinate one, creating its sessions, templates, settings for a whole fleet, and when its coordinators have to be refreshed.

**Who uses it:** The operator; a Fleet Coordinator for its own fleet through `tc fleet`; the Admin-PM when it was allowed to provision.

**How to use it:** The coordinator flag is set by the operator alone. Creating several sessions answers for each of them. A configuration for many sessions is applied to all or to none. A session reads the refresh policy of its own project only.

**Paths:** `/api/tc/fleet/provision`, `/api/tc/lifecycle/status`, `/api/v6/fleets/convert`, `/api/v6/fleet-templates`

## Durable control state

HOLD and STOP: orders to a session that are stored, so that they still count after a restart.

**Who uses it:** The operator and the project's authorities give them, through `tc control`; the session acknowledges them. The git hooks ask `check`.

**How to use it:** Each order raises the assignment's generation, and a release names the holds it ends. While one is held, TangleClaw refuses its own changes for that session. It cannot stop a command that somebody types into a shell. A coordinator can ask for a pause.

**Paths:** `/api/control/assignments`, `/api/control/assignments/:id/hold`, `/api/control/mine`, `/api/control/check`, `/api/control/pause`

## Merge queue and check watches

A queue that lands pull requests in order, one step at a time, and watches that wake a session when a named check on a commit has finished.

**Who uses it:** The session of the queue's owner submits and advances with `tc queue`; the operator makes a queue and records its own gate. A session watches with `tc check`.

**How to use it:** The server reads PRs and checks from GitHub. Only `advance` lands work. The operator clears a stopped queue. On `POST /api/tc/check-watches`, omit `repo` for the project's origin or specify an approved sibling as `owner/name`. Other selectors return 403 (`CHECK_WATCH_REPO_DENIED`). The project owns the watch. `hostNudge` reports prompts separately from mail. `authorizationHold` names the blocked step. See [check watches](check-watch.md).

**Paths:** `/api/merge-queue`, `/api/merge-queue/entries`, `/api/merge-queue/advance`, `/api/tc/check-watches`

## Admin-PM

The session that looks after all projects: start, stop and wrap it, talk to it, send it pictures, and set what it is allowed to do. Also its helper seats and moving project folders.

**Who uses it:** The operator, on the Admin Fleet page.

**How to use it:** Its authority has three levels, and creating projects is a permission of its own; the operator sets both. Starting it twice does no harm. Moving folders is planned first and done only after the operator confirms. Its token can be replaced when it may have been seen.

Admin-PM can be listening while its CLI cannot take a wake. Read `medusa.wakeBlock` on status or `masterWakeBlock` on server info. A successful nudge clears the warning even if the message remains unread. Evidence expires after two minutes.

**Paths:** `/api/master/status`, `/api/master/ensure`, `/api/master/command`, `/api/master/authority`, `/api/master/utility-seats`

## Advisor

The session that answers questions about the projects without working on them, and a limited read of repositories for outside advisors.

**Who uses it:** The operator, in the Advisor chat and its settings.

**How to use it:** Start it with `launch`, then `send` and `peek`. The Advisor cannot change its own engine or model. The read for outside advisors works only for the repositories that are set up, and has a limit per minute and per day (`RATE_LIMIT`, `DAILY_BUDGET`).

**Paths:** `/api/advisor/launch`, `/api/advisor/send`, `/api/advisor/settings`, `/api/v6/advisor/advise`

## OpenClaw connections

Connections to OpenClaw instances on other machines: address, tunnel, version and pairing.

**Who uses it:** People, in the OpenClaw settings.

**How to use it:** Test a connection before saving it. Each one gets a local port for its tunnel (`PORT_CONFLICT`, `PORT_EXHAUSTED`). Version and folder are read over SSH. An address given as a number can be changed to a name after a confirmation.

**Paths:** `/api/openclaw/connections`, `/api/openclaw/test`, `/api/openclaw/connections/:id/tunnel`, `/api/openclaw/connections/:id/version`

## Eval audit

Quality checks of what an agent answered: scores, trends, unusual results, incidents, and how well sessions were wrapped.

**Who uses it:** People, on the audit page. OpenClaw and launched sessions send the data.

**How to use it:** `ingest` and `heartbeat` need the sender's own secret or launch and are refused with `UNAUTHORIZED` otherwise. A person can add a score and accept or dismiss an incident. The baseline can be computed again from recent scores.

**Paths:** `/api/audit/:project/scores`, `/api/audit/:project/incidents`, `/api/audit/:project/baseline`, `/api/audit/ingest`

## Operator bridge for Admin-PM

Messages the operator writes in Discord: the Admin-PM reads each one, answers it or passes it to a project, and decides which notices of sessions are posted.

**Who uses it:** The live Admin-PM, through `tc bridge`. A session offers a notice with `tc candidate` and can see what became of it.

**How to use it:** Each decision names the version that was read, so an outdated one is refused. The same request id used again changes nothing. The status, the open messages, the destinations and the nicknames can be read while the bridge is off.

**Paths:** `/api/bridge/master/routes`, `/api/bridge/master/candidates`, `/api/bridge/master/status`, `/api/bridge/session/candidates`

## Operator bridge settings

Setting up the Discord bridge: channels, who may write, short names, which projects can be reached, which notices are sent, advice limits, and confirmations for risky actions.

**Who uses it:** The operator, signed in, on the bridge settings page.

**How to use it:** Make a token for the helper, name the channels and people, then switch the bridge on. Items that could not be posted are put back or withdrawn here as well. A project can be taken out of reach.

**Paths:** `/api/bridge/operator/status`, `/api/bridge/operator/channels`, `/api/bridge/operator/enable`, `/api/bridge/operator/step-up/pending`

## Operator bridge helper

What the separate Discord helper program asks of the server: hand in a message, fetch what has to be posted, and report how that went.

**Who uses it:** Only the helper program. Neither people nor sessions call these.

**How to use it:** Each call needs the helper's own token, which opens nothing else. The helper claims an item, reports the parts it posted, and then acknowledges it or reports the failure. The operator bridge helper guide explains how to run it.

**Paths:** `/api/bridge/helper/inbound`, `/api/bridge/helper/outbound/claim`, `/api/bridge/helper/preflight`

## Sprint waves and reports

The planning board of a release, its reports, the roadmap, and tools for reports: search, quote, present, print, and compare what-if plans.

**Who uses it:** People, on the sprint and report pages.

**How to use it:** `sync` reads the board from GitHub again. The check for overlap says whether two pieces of work touch the same files. The report tools compute an answer and store nothing.

**Paths:** `/api/sprint-waves`, `/api/sprint-reports/:version`, `/api/roadmap-feed`, `/api/v6/reports/ask`, `/api/v6/whatif/simulate`

## TangleLens

Questions about the published reports, answered from their text, and a presentation with questions from the audience.

**Who uses it:** The signed-in operator; a presenter with the live demo token; the audience, by phone, through the link with the code.

**How to use it:** Only the operator loads the reports; before that the answer is `REPORTS_NOT_PUBLISHED`. The audience reaches its page and the form to send a question, and nothing else. A question is shown only after it was approved. The picture on stage is kept in memory only.

**Paths:** `/api/v6/tanglelens/query`, `/api/v6/tanglelens/reports`, `/api/v6/tanglelens/qa/session`, `/qa/:code`

## Kaizen

The list of recurring problems with cause, remedy and proof that the remedy worked, and short notes about friction.

**Who uses it:** The operator and the Observer; any launched session records with `tc kaizen`.

**How to use it:** A session reaches only its own project's entries. An entry moves on in fixed steps and closes only when measurements prove the effect (`INVALID_TRANSITION`). The operator alone promotes or dismisses a note.

**Paths:** `/api/v6/kaizen/items`, `/api/v6/kaizen/items/:id/state`, `/api/v6/kaizen/pings`, `/api/v6/kaizen/gate0-feed`

## Help and glossary

This manual: search it, read a topic, and see what a setting does and which value it has. Also the glossary, guided tours, and a bundle for a support request.

**Who uses it:** Everybody in Help; launched sessions may search and read too. Glossary, tours and support are the operator's.

**How to use it:** Search with `q`, and choose the audience and the size of the answer. A topic returns its sections. The support bundle is cleaned of secrets on the server, and the issue is only previewed, not sent.

**Paths:** `/api/v6/help/search`, `/api/v6/help/topic/:slug`, `/api/v6/help/setting/:key`, `/api/v6/kb/search`, `/api/v6/glossary/:term`

## Settings explained and branding

The catalog of settings with an explanation of each, a test of a change before it is made, and the rules for TangleClaw's name in commits and documents.

**Who uses it:** Only the signed-in operator. The settings page of the dashboard reads the catalog; the other calls are direct requests.

**How to use it:** `explain` answers for one key, and an unknown one is refused with `UNKNOWN_SETTING`. The checks only say whether a change would be allowed; the change itself is made under Global settings.

**Paths:** `/api/v6/settings/catalog`, `/api/v6/settings/explain/:key`, `/api/v6/branding/effective`

## Documentation planes and parity

Where a document of this repository belongs, whether it may be written, which documents go into a session's context, and whether code and documents name the same things.

**Who uses it:** Only the signed-in operator, by a direct request; no page and no `tc` command calls them.

**How to use it:** The server works on its own checkout; a request names a document, never another folder. The index can be written again and checked: a difference answers `409`. The other calls only judge.

**Paths:** `/api/v6/doc-planes/classify`, `/api/v6/doc-planes/context-bundle`, `/api/v6/doc-parity/check`

## Project charter

The agreed purpose and limits of a project, in versions that have to be approved before they count.

**Who uses it:** The operator writes and approves. A session reads the charter of its own project or fleet.

**How to use it:** Save a version, collect the approvals it needs, then activate it. The server records who approved from the login, never from the request. An approval can be taken back. The export gives the charter as a document, and `drift-check` compares it with what exists.

**Paths:** `/api/v6/projects/:id/charter`, `/api/v6/projects/:id/charter/active`, `/api/v6/projects/:id/charter/versions`

## GitHub connection and webhook

The link between a project and its GitHub repository: connection, bound repository, milestones, approved writes, and the events GitHub sends.

**Who uses it:** The operator. The webhook is called by GitHub only.

**How to use it:** A write to GitHub needs a lease and the approval of a second signed-in person (`DISTINCT_OPERATOR_REQUIRED`); it can be previewed, and the same key never writes twice. The webhook has no login: it is accepted only with GitHub's signature over the exact bytes, and a repeated delivery is recognized.

**Paths:** `/api/v6/projects/:id/github/connection`, `/api/v6/projects/:id/github/outbox`, `/api/v6/projects/:id/g1-approvals`, `/api/v6/webhooks/github`

## Authority, grants and leases

Who may do what in a project: its policies, permissions for one operation, roles for a limited time, and access to shared resources.

**Who uses it:** Only the signed-in operator. Grants, leases and policies are changed by a direct request; no page offers it.

**How to use it:** A policy is changed with the version that was read, so two changes cannot cross. Grants and leases are given for a purpose and can be revoked or closed. `authority-drift` compares the stored policies with the project's settings.

**Paths:** `/api/v6/authority-grants`, `/api/v6/role-leases`, `/api/v6/projects/:id/authority/:key`, `/api/v6/asset-grants`

## Recovery and incidents

Keeping a project running: what to change to when a model fails, reports of incidents, checks whether the records agree with reality, and the switch that stops repeated recovery.

**Who uses it:** The operator, in the recovery console.

**How to use it:** The failover policy counts only after the operator has approved it, and each use leaves a receipt. A reset of the switch needs a reason (`REASON_REQUIRED`). Changes of a running resource are started and then settled with evidence.

**Paths:** `/api/v6/projects/:id/recovery-console`, `/api/v6/projects/:id/failover-policy`, `/api/v6/projects/:id/incidents`, `/api/v6/projects/:id/telemetry`

## Conversations and attestations

The stored conversation of a session, the record of which model really answered, and checks of the message format and of access between projects.

**Who uses it:** Only the signed-in operator. The dashboard shows a session's conversation and attestations, and the state of the message format in its settings.

**How to use it:** Secrets are removed on the server before an entry is stored. Deleting one overwrites its text and names the places where a copy may remain. An attestation belongs to one generation of a session.

**Paths:** `/api/v6/projects/:id/sessions/:sessionId/conversation/events`, `/api/v6/projects/:id/sessions/:sessionId/attestations`, `/api/v6/medusa-v2/status`

## Hierarchy of projects and resources

The order above single projects: a logical project with its fleets, resources and checkouts, and how an older project maps to it.

**Who uses it:** Only the signed-in operator. The dashboard exports the specification of a fleet; the other calls are direct requests.

**How to use it:** Create an entry, read it or the whole tree, and change its state; a change that is not allowed from the present state is refused. A project or fleet can be exported as a specification that a template can use.

**Paths:** `/api/v6/logical-projects`, `/api/v6/logical-projects/:id/hierarchy`, `/api/v6/resources`, `/api/v6/projects/:id/fleet-spec`

## Placement, sandboxing and open models

Advice before a launch: which model suits a task and the quota that is left, how far a session can be shut off on this machine, and which open models were tested.

**Who uses it:** Only the signed-in operator. The dashboard's settings show the sandbox state and the profiles; the other calls are direct requests.

**How to use it:** These calls compute an answer and start nothing. A sandbox plan refuses folders named in the request, since the server decides them (`SERVER_OWNED_FIELD`). The profiles say which optional services run and what they cost.

**Paths:** `/api/v6/placement/recommend`, `/api/v6/sandboxing/plan`, `/api/v6/openweight/catalog`, `/api/v6/operating-profiles`
