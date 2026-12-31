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

## 2026-12-31 — Prepare v6.9.2 for release

<!-- prawduct: type=chore | scope=release-v692 -->

- Compile all 15 changelog fragments, record the release notes and update the version and installation instructions.
- Keep #4395, #4426 and #4468 open for live measurement and website work.

## 2026-12-31 — Include the API Guide in public Help exports, v6.9.2 PR #4486

<!-- prawduct: type=feat | scope=website-sync-4468 -->

- The export includes searchable API Guide sections and a SHA-256 integrity value. The release notification helper supports offline checks. Automatic website sync remains disabled (#4468).

## 2026-12-31 — Retire the legacy website, v6.9.2 PR #4474

<!-- prawduct: type=chore | scope=website-retirement-4444 -->

- The root `website/` directory is gone, ending the temporary exclusion described in #4423. Release owners check the standalone site’s version, Help content and Settings Atlas before closing a release (#4444).

## 2026-12-30 — Control input in Admin Fleet terminals, v6.9.2 PR #4485

<!-- prawduct: type=fix | scope=admin-terminal-4482 -->

- Terminals open read-only. Closing or collapsing a terminal ends input access and releases keyboard focus. Switchboard identifies confirmed Antigravity drafts that block delivery and leaves the text intact (#4482).

## 2026-12-30 — Search and cite Help from the CLI, v6.9.2 PR #4481

<!-- prawduct: type=feat | scope=help-kb-cli-4447 -->

- Sessions and Admin-PM can use `tc help search`, `tc help topics`, `tc help topic` and `tc help setting` for read-only results. The command roster remains available offline (#4447).

## 2026-12-30 — Stage both CLI documentation manifests, v6.9.2 PR #4480

<!-- prawduct: type=fix | scope=staged-doc-manifests-4464 -->

- After staging, `tc docs manual list` and `tc docs router role worker` work outside the repository. Restaging repairs stale or missing copies. Explicit `--file` paths still work (#4464).

## 2026-12-30 — Watch checks in an approved sibling repository, v6.9.2 PR #4479

<!-- prawduct: type=feat | scope=sibling-check-watch-4465 -->

- A planning project can use `tc check watch --repo owner/name` for a sibling in its group on the operator’s `checkWatch.siblingRepositories` list. The list starts empty. Only the registering session can receive the idle wake. Recover results with `tc check show` (#4465).

## 2026-12-30 — Open a live terminal in Modern Chat, v6.9.2 PR #4477

<!-- prawduct: type=feat | scope=true-raw-cli-4448 -->

- Signed-in operators can open **True Raw CLI** on a managed terminal with one tmux window. Each connection starts view-only. Select **Enable input** to type. The privacy mask closes the terminal because output can expose secrets (#4448).

## 2026-12-30 — Reduce repeated launch instructions, v6.9.2 PR #4478

<!-- prawduct: type=fix | scope=startup-context-4426 -->

- Sequenced Grok and Codex launches repeat less text. `tc rules` shows enabled active rules and counts omissions. Use `tc rules --all` for history and replacement links (#4426).

## 2026-12-30 — Resume an authorized assignment after reading mail, v6.9.2 PR #4476

<!-- prawduct: type=fix | scope=superior-dispatch-4460 -->

- Switchboard and CLI guidance explain how to verify an assignment, begin work and report a blocker. Workload and mail commands help recover unfinished tasks after acknowledgement (#4460).

## 2026-12-30 — Inspect a blocked Switchboard wake, v6.9.2 PR #4475

<!-- prawduct: type=fix | scope=wake-blockage-4457 -->

- Two blocked checks at least 90 seconds apart trigger a warning. **Inspect CLI** shows an available terminal without typing, clearing a draft or marking mail read (#4457).

## 2026-12-30 — Reuse unchanged usage responses, v6.9.2 PR #4473

<!-- prawduct: type=fix | scope=usage-windows-cache-4395 -->

- Unchanged responses reuse their prepared bytes and validator. A matching conditional request receives a bodyless 304. The time until the weekly reset can be up to 20 seconds old. Live timing remains to be measured (#4395).

## 2026-12-30 — Verify an update from the running server, v6.9.2 PR #4471

<!-- prawduct: type=fix | scope=post-update-verification-4463 -->

- A signed-in operator can use `/api/update/verification` to check the running version, startup commit, SQLite quick check, schema and seven table counts without opening a second connection to the live database (#4463).

## 2026-12-30 — Choose which document notices reach Admin-PM, v6.9.2 PR #4472

<!-- prawduct: type=fix | scope=admin-pm-routine-notices-4456 -->

- Admin Fleet Settings skips routine shared document notices by default and preserves saved choices. Direct messages, escalations and project inboxes are unaffected (#4456).

## 2026-12-30 — Set merge permission for a standalone project, v6.9.2 PR #4470

<!-- prawduct: type=feat | scope=may-merge-prs-4446 -->

- In Project Settings → Fleet & Authority, a signed-in Operator can enable or revoke **May merge PRs** and see whether it applies to the repository. The audited switch defaults to off, even for projects previously authorized by name. Merge method limits still apply (#4446).

## 2026-12-30 — Resume deferred coordinator rotations, v6.9.2 PR #4469

<!-- prawduct: type=fix | scope=rotation-resume-4467 -->

- Rotation recognizes both schema 90 deferral table layouts so it can finish the decision and wake the session after a refresh (#4467).

## 2026-12-29 — v6.9.1 live checks and exit records

<!-- prawduct: type=docs | scope=release-v691 -->

- v6.9.1 stays live. The measurements finished with one performance miss (#4395) and one unmet condition
  for lifting the Architect's message restriction (#4403). Neither triggered a rollback.
- The release went public at 19:33:24 UTC. The server started at 19:44:10 UTC on the merge of #4462,
  `40ccc1152c7ba81440fa5f3ce5debf7a948d56ee`. The first project list took 3,504 ms. The fifth probe
  returned the first complete list, 14,559 ms after the first probe began.
- The release code and the offline backup both showed schema 90. The backup passed the integrity check.
  The team used the server API after restart. Live schema, integrity and preservation of all seven table
  counts remain unverified (#4463).
- The first ten-minute baseline passed all 21 readings. During the measured hour from 22:05 to 23:05 UTC,
  the server logged 19,390 responses and the proxy logged 12,528. Neither logged a 5xx response. There
  were no pauses of a second or more and no project lists over four seconds. The longest list took
  607 ms at the server and 644 ms at the proxy.
- The median for compressed usage totals had to stay below 50 ms at both points. Across 54 responses
  per log it was 42 ms at the server and 51.11675 ms at the proxy. The 99th percentiles were 192 ms and
  194.8 ms respectively, both within the one-second limit. The proxy median missed again in the separate
  15-minute diagnostic at 50.703 ms, against 32 ms at the server (15 responses per log). #4395 stays open.
- Two or more Builders were active in 267 of 342 readings during the hour and 67 of 85 in the last quarter.
  Both scheduled test runs passed. Two additional readings outside those turns flagged test processes
  without identifying their source. No other database user appeared in 3,199 samples. Gaps of up to
  1.16 seconds could hide shorter uses.
- The diagnostic from 23:15 to 23:30 UTC had two or more Builders active in only 32 of 86 readings.
  A full hour under heavy load remains outstanding. Neither faster pane reads (#4417) nor faster inbox
  processing (#4419) was demonstrated at comparable load.
- The dashboard and session page showed no false alarms. No live stall or loss of connection occurred,
  so recovery remains untested (#4418). QA closed both tabs. A session using its saved Codex settings
  started, became ready and answered a message without manual intervention.
- The Architect still had a refresh due for the current session after the temporary deferral expired.
  The check could not isolate the effect of an older session. The Architect can still reply in existing
  threads while the restriction remains in place (#4403).
- The website now links to v6.9.1 and serves the updated Help pages (TangleClaw-Website #14 and #15).

## 2026-12-29 — Prepare v6.9.1 for release

<!-- prawduct: type=chore | scope=release-v691 -->

- Compiled 14 fragments and updated the version, release notes, index and README.
- Recorded the scope of the pane and connection changes, the test-server checks and the outstanding live measurements.

## 2026-12-29 — Check source for retired names, v6.9.1 W2 PR #4459

<!-- prawduct: type=test | scope=retired-names-4423 -->

- The documentation checks now flag retired names in the dashboard, command line, guides and server messages. Logs use Admin-PM for the role. Existing aliases and workspace identities still work. Review computed labels in the interface separately. The retired root `website/` directory is excluded until #4444 (#4423).

## 2026-12-28 — Recognize whole model notices, v6.9.1 W2 PR #4458

<!-- prawduct: type=fix | scope=model-notices-4421 -->

- A session is no longer flagged as running a retired model only because its assistant mentioned the words retired, deprecated or sunset in ordinary prose; the flag drives the sunset banner, the recover-retired-model action, fresh takeover eligibility and unattended Admin utility-seat recovery, so a healthy session could be acted on. The flag now needs a whole pane line in one of the known engine-refusal or model-notice forms. Limits: a line that repeats such a notice verbatim still matches, and a notice in an unfamiliar form or wrapped across two pane rows can be missed (#4421).

## 2026-12-28 — Recover a refused friction report, v6.9.1 W2 PR #4455

<!-- prawduct: type=fix | scope=report-friction-4405 -->

- Closing **Report Friction** while a line is still being sent no longer hides a later refusal. The dialog comes back with the refused line and the reason; if a fresh line is already open, that draft is kept and the earlier refusal is shown beside it; if you are typing in another field, a notice with **Bring it back** says so without taking your keys. A line with no spaces in it now wraps inside the dialog (#4405).

## 2026-12-28 — Claude rule file comparison, v6.9.1 W2 PR #4453

<!-- prawduct: type=feat | scope=rule-files-4424 -->

- A Claude session with silent prime on now says after every start, clear and compaction whether the rule files on disk match the rules in force. The line names the rules and a digest when they match, and otherwise says what differs, or that it could not check, and points to `tc rules`. It compares files only: it does not show that the rules were printed or read, and it attests nothing. Codex, Grok, Antigravity and Claude without silent prime still need `tc rules` by hand (#4424).

## 2026-12-28 — Grok suggestion and draft checks, v6.9.1 W2 PR #4452

<!-- prawduct: type=test | scope=grok-wake-4422 -->

- Added a repeatable test-server check for Medusa wakes with a captured Grok suggestion and for holding mail while a typed draft is present (#4422).

## 2026-12-28 — API Guide and manual checks, v6.9.1 W1 PR #4451

<!-- prawduct: type=docs | scope=manual-4409 -->

- On every pull request, also one that changes only documentation, tests now compare the manual with the commands and flags `tc` declares, the operations in the server's route table, the controls written in the dashboard's files and the setting defaults in the code; a new API Guide in Help describes the operations by family. `docs/in-app-help.md` lists what the comparison cannot see (#4409).

## 2026-12-28 — One message across fleets, v6.9.1 W1 PR #4450

<!-- prawduct: type=feat | scope=cross-fleet-4420 -->

- Projects can use `tc message send --cross-fleet` or `--allow-cross-fleet` for one send or reply outside their fleet. The signed-in Operator or authorized Admin-PM can block these overrides without interrupting ordinary messages (#4420, #4272).

## 2026-12-28 — Merge methods by checkout, v6.9.1 W1 PR #4449

<!-- prawduct: type=fix | scope=merge-methods-4404 -->

- The `gh`/`curl` merge-role guard now follows each repository's own merge policy instead of applying TangleClaw's true-merge rule to every repository. On an ordinary repository with no checkout setting, an authorized Integrator may request a merge, squash or rebase and the repository decides what it supports; its refusal is passed through unchanged. A checkout's `.tangleclaw/project.json` may restrict the methods for that checkout alone; under a restriction exactly one method must be named, and a setting that cannot be read refuses every method. An absent setting lifts no limit that comes from elsewhere: the two standalone projects granted merge authority by name keep their own conventions, and TangleClaw's fleet and the TangleClaw repository require a true merge commit; a setting can only narrow those limits. The guard refuses a merge when it cannot read the checkout setting or resolve the named target, or when the target differs from the checkout's `origin`. What a command merges, where and how are read from its arguments and the request's method field, never from descriptive text. Role enforcement, holds and `--match-head-commit` are unchanged; the configuration reference has the details (#4404).

## 2026-12-27 — Coordinator refresh after switching engines, v6.9.1 W1 PR #4445

<!-- prawduct: type=fix | scope=refresh-4403 -->

- After a move from Claude to Codex, a superseded or expired refresh decision with no recorded explanation from the prior Claude launch no longer blocks the coordinator or triggers an overdue alert. A later check records why if the decision predates the current launch and no refresh is due. Unresolved Codex decisions still apply after an ordinary relaunch (#4403).

## 2026-12-27 — Chunk handoffs from the command line, v6.9.1 W1 PR #4440

<!-- prawduct: type=feat | scope=chunk-boundary-4406 -->

- `tc chunk-boundary` adds nine commands for the normal v1.0.0 workflow. Builders can record a completed chunk and report readiness before and after a clear. Authorized coordinators can record their intent, request a clear and record its outcome. A clear request stops if the target session has changed. From a session launched by TangleClaw, use `show` and `list` to inspect receipts and `validate-next-dispatch` to check whether the next chunk may proceed. A HOLD exits with status 2. The server still checks permissions. Use one sender and one clear request per attempt. Until an outcome is recorded, the server cannot detect a second clear request for that attempt. There is no `supersede` command (#4406).

## 2026-12-27 — Fewer role lookups during message delivery, v6.9.1 W1 PR #4439

<!-- prawduct: type=fix | scope=wake-roles-4419 -->

- The wake monitor and the operator bridge now skip sender role lookups when they read inboxes. This saves a registry check for every project on each read with mail. Other background readers still look up roles. The inbox and roster still show roles, and the check for messages from a superior is unchanged. Every 60 timed rounds (about five minutes by default), the `medusa-wake: rounds` log entry reports how long the wake monitor held the server (#4419).

## 2026-12-27 — Background pane reads, v6.9.1 W1 PR #4431

<!-- prawduct: type=fix | scope=pane-reads-4417 -->

- Session peeks and status checks now ask tmux in the background so other requests can proceed. A status check still blocks to confirm a crash or to recheck a session that changed during both attempts. Reads of the same pane run one at a time. Each read has a five-second budget for tmux commands. Waiting for a turn or reading again can take longer. A peek discards stale results and returns `503 LIVENESS_UNKNOWN` if the pane cannot be read or the session changes twice and is still active. When a capture fails, status reports idle time as unknown. Pages sharing a reading get the same idle assessment. Strict direct checks of the default tmux server require an explicit absence message on stderr before treating a session as missing. Status checks, optional composer checks and monitors using `readPaneAsync` also require that message from the TCC server before falling back to the default server. Peek reads its main screen separately. TCC recovery keeps its previous behavior. Synchronous and background captures in the same server process now coordinate to avoid answering the same Antigravity survey twice (#4417).

## 2026-12-27 — Connection alerts after five seconds without an answer, v6.9.1 W1 PR #4430

<!-- prawduct: type=fix | scope=reconnect-4418 -->

- The dashboard and the session page no longer flash "Connection lost" and "Reconnected" when a busy host answers slowly for a few seconds. A request that gets no answer now starts a light check every two seconds, and the page reports an outage only when none of its requests has been answered for five seconds. A refusal counts as an answer. The dashboard's "Could not load the project list" waits in the same way: it shows at once when the server refuses the list, and otherwise only when the list alone stays unanswered for five seconds. A server that is really gone is still reported within a few seconds, "Retry now" works as before, and the page recovers with the first answer. (#4418)

## 2026-12-27 — Model switch timing, v6.9.1 W1 PR #4432

<!-- prawduct: type=test | scope=model-switch-4305 -->

- The model-switch test now writes the confirmation after two missed polls so a busy machine cannot exhaust a real-time deadline (#4305).

## 2026-12-27 — v6.9.0 is live, exit records

<!-- prawduct: type=docs | scope=release-v690 -->

- Published at 15:53:57Z. The old server stopped at 15:54:35.3Z, and the new one answers since 15:54:38.7Z on
  `7963b6d474228b11056100320a2285c1b336697e`, the merge of #4416. The database went from schema 89 to 90. The first
  project list after the restart took 3.5 s. The list was complete after 13.9 s by the Integrator's measure, and 14.6 s
  after the first request by QA's. During the restart the proxy answered 15 requests with 502.
- The first measured hour, from 16:15Z, was stopped at 16:28:21Z and is not complete. In 13 min 21 s the server paused
  17 times for a second or more, 2.7 s at most and 3.5 % of the time. Six of 383 project lists took over 4 s, 14.7 s at
  most, and the usage totals took 1.19 s at the 99th percentile at the proxy, where the limit is 1 s. No server error in
  6,593 answers. The computer was short of memory at the end of that stretch, and other large jobs were running.
- Before a second hour could begin, ten calm minutes were needed, with at most three attempts. Two failed, one on memory
  and one on a pause of 1.0 s. The third passed, from 19:53Z to 20:03Z.
- The second measured hour, 20:15Z to 21:15Z, met every limit: 15,301 answers of the server and 7,121 of the proxy, no
  server error, no pause of a second, no project list over 4 s (at most 933 ms at the server and 1,074 ms at the proxy),
  usage totals 0.41 s at the 99th percentile. Four sessions were started: Codex, Grok in Bypass and in its default
  mode, and Claude. All got ready and answered a message without a hand. Two or more Builders were at work in 74 % of
  QA's readings and in 65 % of the last quarter, without the runs that broke a rule.
- What the second hour does not show: the other large jobs were not running, and the sessions had fewer unread messages.
  From the update to 19:21Z the same version paused 104 times in all, the 17 above among them. 63 of them name the
  reading of a session's screen, which holds the server and is the same code as in v6.8.29 (#4417). Others name work
  that reads the messages of sessions, where v6.9.0 does more than v6.8.29 (#4419). The share of each is open. A page
  can show Disconnected during such a pause (#4418). The slower typical usage answer (#4395) stays open too.
- The repair for messages to Grok (#4393) was tried with the real Grok before the merge. In the live check no Grok
  session showed a suggestion of its own, so the case did not come up on the live server.
- Only the server may open the live database in a measured hour. In the second hour nobody else was seen, with a look
  about once a second; shorter uses can be missed. In the first hour one other process had it open for a moment, and its
  origin was not found. Between the hours two programs of the team read it directly, five times in all. At 18:38Z the
  team committed to use the API only from then on. That is a promise, not a measurement.
- Three short local checks ran without the Integrator's go, two of them in the second hour. They are not counted.
- The Architect accepted the second hour. The first stays recorded as stopped. No condition for going back was met.
- The one real Wrap & Relaunch of Admin-PM (#3876) ran at 21:37:17Z, started by the Operator. The server
  answered the wrap request with status 200 after 283 ms, which is the time of that answer and not of the whole restart.
  The 30 memory files of Admin-PM were copied and compared before. `learnings.md` grew from 10,461 to 11,988 bytes by
  three entries, `kb-gap-proposals.json` stayed the same, and no secret or launch ID was found in either. The new
  session sent its READY message at 21:46:04.7Z and named both files. No miss.
- The first reviewer moved to Grok after that. The old session ended at 21:50:28Z with nothing open. The new one was
  launched at 21:50:31Z, was ready at 21:52:21Z, took a message without a hand and confirmed the handover at 21:55Z.
  The Architect accepted the move and recorded one deviation beside it: the first turn used 70,906 of 256,000 tokens
  (27.7 %), and the ceiling of the continuity protocol is 10 %. The protocol asks such a session to stop and report the
  excess before it begins project work. The launch was not repeated.
- The two reviewers stay independent, in separate seats, but both now run on the same engine. The notice of this to the
  Operator is kept.

## 2026-12-27 — Prepare v6.9.0 for release

<!-- prawduct: type=chore | scope=release-v690 -->

- Compiled 20 changelog fragments and updated the version, release notes, index and README.
- Recorded the limits of screen masking and the Grok check, the additive schema change and the Operator decision required before release.

## 2026-12-27 — Consistent names across the bridge and guides, v6.9.0 W3 PR #4388

<!-- prawduct: type=fix | scope=admin-names-4016 -->

- The documentation and operator bridge now call the lead seat Admin-PM. Existing bridge records keep their original labels (#4016).

## 2026-12-27 — Add seats to an existing fleet, v6.9.0 W3 PR #4389

<!-- prawduct: type=feat | scope=fleet-seats-4364 -->

- **Admin-PM can add seats to a fleet that already has a Fleet Coordinator, when the Operator's switch "May set up projects and fleets" allows it.** `POST /api/v6/fleets/convert` takes it as a third caller beside the Operator and the coordinator: at most 8 seats a call, checkouts of the coordinator's own repository, in one of the coordinator's groups, answering to the coordinator. Role texts become proposed rules. Admin-PM's session, the grant, the coordinator's authority, its baton, its HOLD and its place in the group are asked for before each seat and again before the seat is governed; the baton is read and never moved. This is version 2 of the switch's list, so a switch turned on under version 1 does not cover it until it is turned off and on again. Two requests for the same seat at the same time now make it once: the other gets `NAME_COLLISION` (#4364).

## 2026-12-27 — Two longer starter walkthroughs, v6.9.0 W3 PR #3880

<!-- prawduct: type=feat | scope=quickstarts-3549 -->

- The two starter walkthroughs now go past the first launch. **Install to First
  Chat** adds rules, keeping secrets out of chat, using one tab, and when to stop
  a reply, `/clear` or wrap. **4-Seat & 10-Role Fleet Setup** adds fleet
  boundaries, who does what, passing a task over the Medusa switchboard, and the
  closing sprint report (Gate 4). Like the others, both stay hidden by default
  until someone has checked every step on a release build (#3549).

## 2026-12-27 — Operator control over provisioning, v6.9.0 W3 PR #4383

<!-- prawduct: type=feat | scope=provisioning-switch-4364 -->

- **May set up projects and fleets** starts off in Admin Fleet Settings (#4364). Only the Operator can enable it. Enabling the switch needs write access and an active API token. It asks for confirmation and takes effect immediately, independently of Save. Turning it off is always available. Lowering access also clears it.
  The switch grants API permission only. Adding seats to an existing fleet requires version 2 of the consent list. They answer to its coordinator and start in Bypass mode. Stricter Hard rules, including the initial restriction to lifecycle actions, can still prevent use. Admin-PM must act only on a request from the Operator or from the Project Manager of the fleet concerned. Admin-PM must wait for a direct instruction in the Operator's own window before archiving or unregistering a project or removing a group member. The server checks the grant. Admin-PM must check who gave the instruction.
  The page lists the actions for approval. Group changes cover the name, description and shared folder. A workspace move stops at a plan. Each change updates the authority number, which Admin-PM reads from `GET /api/master/authority` before each call. A later expansion of the list needs fresh consent. The server refuses a newly added action with `FLEET_PROVISIONING_CONSENT_OUTDATED` until the Operator reviews and approves the new list by switching off and on again.

## 2026-12-27 — Admin-PM learning after a wrap, v6.9.0 W3 PR #3876

<!-- prawduct: type=feat | scope=admin-learning-3500 -->

- **Admin-PM keeps what it learned across a Wrap & Relaunch (#3500).** The wrap now distils Admin-PM's notes and labelled
  log lines into `memory/learnings.md`, and questions the help could not answer into `memory/kb-gap-proposals.json` for a
  person to review. Entries are redacted, size-capped and stored as data; they never change rules or help. The wrap result
  reports the step as `learning`, and a failure there never stops the wrap. `GET /api/master/learnings` returns the stored
  files to the operator and the live Admin-PM only. Admin-PM's identity now names its saved handoff, its memory files,
  the live help routes, and which source wins when they disagree.

## 2026-12-27 — Help and screen sharing, v6.9.0 W3 PR #4141

<!-- prawduct: type=feat | scope=in-app-help-3486 -->

- **Help inside the dashboard.** A **?** button opens Help, where you can search the manual; Fleet View also has it as a **Help** workspace tab. In Global Settings and Project Settings a **?** explains each marked setting, with its current value, default and source where available. **Show me** opens the right window, scrolls to the control and rings it. A switch in Help hides folder paths, account and machine names, email addresses, and tailnet and home network addresses on the dashboard while you share your screen; it does not cover terminals, pictures or the address bar. (#3486)
- **Global Settings shows every row again after a search.** Clearing the search, or picking a category, left the rows the search had hidden out of sight until Settings was reopened. A search for a category name no longer opens the empty **Live-Switch Model** panel under a retired model, which made the first press of that button do nothing. (#3486)

## 2026-12-27 — Admin Fleet and Admin-PM in the app, v6.9.0 W2 PR #4114

<!-- prawduct: type=feat | scope=admin-fleet-4016 -->

- **The app uses the same names throughout** (#4016). The panel, window and drawer say Admin Fleet.
  The settings page says Admin Fleet Settings. Buttons, hints, confirmations and messages identify
  the lead seat as Admin-PM. The session page
  now shows the same names as the dashboard. Nothing you saved, no address and no command changes.

## 2026-12-27 — Static help export, v6.9.0 W2 PR #3868

<!-- prawduct: type=feat | scope=help-export-3487 -->

- `scripts/export-public-help-kb.js` exports the public help knowledge base as a static bundle for a documentation site: the `docs/help/*.md` guides, the sanitized settings registry, and a client-side `search-index.json` whose sections and slugs are exactly the in-product knowledge base's. It reads an allowlist of inputs only, exports secret and internal settings as metadata, and refuses the whole export on any leak rather than scrubbing: fleet, lane, workspace, exchange or session identifiers, credentials, private `.tangleclaw/` paths and paths of one machine, HTML comments, and any host that is not a documented example. The names of an install's own projects, machine and accounts are read from a local file (`--private-names`), and a page that uses one is refused too. `--out` is required and must be missing or empty; a target inside the checkout or on a website path is refused (#3487).

## 2026-12-27 — Read-only help routes, v6.9.0 W2 PR #3872

<!-- prawduct: type=feat | scope=help-routes-3485 -->

- Read-only help routes under `/api/v6/help/*` (Part A of #3485): `search`, `topics` and `topic/:slug` serve the one knowledge base that now holds the manual, the help pages and the settings registry together, and `setting/:key` returns a setting's registry metadata with its live value and provenance, never more than `GET /api/config` or `GET /api/projects/:name` already exposes: a secret setting reports only whether it is configured, an internal setting, or one that no settings read route returns, reports metadata alone, a setting with no stored default is called unset and never the default, and a session may inspect only its own project's settings. The same callers (signed-in operator, Admin-PM, launch-bound sessions) may now use `/api/v6/kb/search` and `/api/v6/kb/contextual-help`.

## 2026-12-27 — Choose a shared group for new seats, v6.9.0 W1 PR #4385

<!-- prawduct: type=feat | scope=shared-group-4363 -->

- **`tc fleet provision --shared-group <name|id>` puts new seats in a group that is not called `<Prefix>-Shared`.** It must be a group the Fleet Coordinator already belongs to; without one that fits, the refusal lists the coordinator's groups and names the option. `POST /api/tc/fleet/provision` and a coordinator's `POST /api/v6/fleets/convert` take it as `sharedGroup`, and the first of them now refuses fields it does not know. The command also asks for the coordinator's authority and HOLD before each seat, and says which seats are done when it stops in between (#4363).

## 2026-12-27 — Distinguish the two manager roles, v6.9.0 W1 PR #4017

<!-- prawduct: type=fix | scope=fleet-roles-3584 -->

- **Sessions can now tell a fleet's Project Manager from Admin-PM, the lead of the Admin Fleet**
  (#3584). Both were shortened to "PM", and sessions took one for the other. The text a session
  starts with now says who each one is, and explains which terms in older rules and records
  refer to Admin-PM. The message roster, `tc message read`, `tc sessions` and
  `tc sessions isolation` show the role in words: `Fleet Project Manager` or
  `Admin-PM (Admin Fleet)`. In `tc message read` a message carries the role only when TangleClaw's
  own record of sends confirms its sender. Admin-PM's own instructions now open with that name.
- **A session that reports to another is now told to act on "prepare to wrap" or "prepare to clear"
  only when `tc message read` marks the message `(your superior, confirmed)`,** and to ask back
  otherwise (#3584).

## 2026-12-27 — Report Friction, v6.9.0 W1 PR #3869

<!-- prawduct: type=feat | scope=friction-pings-3551 -->

- **Friction pings: note what got in the way, the moment it does (#3551).** `tc kaizen ping --kind ux|cli|flake|defect --summary "<one line>"` records a one-line note from any launched session, and **Report Friction** (⚑) in the Fleet View sidebar does the same for the Operator. `tc kaizen pings` lists them by sprint, status or kind. The server stamps who filed each one and when; the branch, commit, ref and sprint are shown as caller-reported. The Operator promotes a ping into the Kaizen ledger or dismisses it, and none is ever deleted. Store schema v90.

## 2026-12-27 — Searchable settings and help, v6.9.0 W1 PR #3865

<!-- prawduct: type=feat | scope=settings-registry-3484 -->

- Single-source settings and help registry (`docs/settings-registry.json`): every global and project setting with its scope, exposure (ui, api, file or internal), risk level (safe, sensitive or destructive), routes, live default and help page, rendered by `lib/help-index.js` into the same searchable knowledge base as the manual beside seven new help pages under `docs/help/`. A setting that is made by hand in `config.json` or `.tangleclaw/project.json` names its file, and one the code stores no default for says what happens while it is absent. Parity tests hold every default to the code, every dashboard claim to the dashboard's own scripts, and every settings route an entry names to what that route really saves and returns; every field the settings routes take and every row of the configuration reference has an entry or a named exclusion. Secrets and internal settings carry metadata only. The configuration reference gains the twelve settings it was missing. The knowledge-base packer now gives each ranked result a share of the remaining budget, so a short exact answer is no longer crowded out by one long guide section (#3484).

## 2026-12-27 — The dashboard stays responsive during update preparation, v6.9.0 W1 PR #4236

<!-- prawduct: type=fix | scope=update-runner-4207 -->

- Applying an update no longer stops TangleClaw while it copies the database and fetches the release: the dashboard, sessions and messages go on working. Only a restart, a second update, a pull, a change to the global rules, and work in TangleClaw's own source checkout wait until the update is done, for at most 90 seconds (#4207).

## 2026-12-27 — Local checks for lesson files, v6.9.0 W1 PR #4381

<!-- prawduct: type=chore | scope=lessons-check-4365 -->

- A push now checks the lessons files a checkout keeps for its own Claude sessions, which git ignores: their size, one line per rule, one number per rule and detail, and that each file still applies to something. It only warns until those files were in order once, and passes where there are none. Four places that pointed to such a private file now give the reason themselves (#4365).

## 2026-12-27 — Launch options follow the project's engine, v6.9.0 W1 PR #4391

<!-- prawduct: type=fix | scope=launch-dialog-4302 -->

- The launch dialog on the dashboard offers the launch modes, models and reasoning efforts of the project's own engine. Until now it showed the default engine's, so a Codex project could be offered Claude Code's modes, and a project got no dialog at all where the default engine has only one mode. The note about Codex's sandbox (#4344) now shows for a Codex project whatever the default engine is (#4302).

## 2026-12-27 — Grok wakes while a suggestion is visible, v6.9.0 W1 PR #4401

<!-- prawduct: type=fix | scope=grok-suggestion-4393 -->

- Coloured text in an engine's input box is no longer mistaken for that engine's own suggestion when the cursor stands at its start. (#4393)
- A Grok session no longer keeps its messages waiting while Grok suggests a next prompt in its empty input box. TangleClaw now tells that suggestion from typed text. It also asks Grok, for the sessions it starts, not to suggest prompts; whether Grok follows that is not confirmed yet. Your own Grok settings are not changed. (#4393)

## 2026-12-26 — v6.8.29 is live, exit records

<!-- prawduct: type=docs | scope=release-v6829 -->

- Published at 22:11Z; the server restarted at 22:15:12Z and answers since 22:15:16Z on
  `8510f14f142a0369cf7352a765ccf80607c9ede4`, the merge of #4386. The first project list after the restart took 3.5 s.
- The measured hour, 22:30Z to 23:30Z: 18,965 answers of the server and 13,991 of the proxy, no server error and no
  pause. The longest project list took 2.8 s. The usage totals took at most 0.44 s at the proxy (2.4 s with v6.8.28) and
  are 20 KB instead of 376 KB. Their typical answer became slower, 0.25 s instead of 0.04 s (#4395). On a scratch server,
  not in the hour, they came over a slow link of 1 Mbit/s after 0.27 s instead of 3.7 s.
- One point was not met, known before the hour: the launch mode picker shows its note about Codex's sandbox only where
  Codex is the default engine of the install, because it takes the launch modes of the default engine for every project
  (#4302, older than this release). The text of the GitHub Release and `docs/releases/index.md` carry the correction; the
  check for #4344 had opened the dialog directly and never pressed Launch on a Codex project.
- Load in the hour: two or more Builders were at work in 88 % of QA's readings, which also saw 14 local test runs. Four
  Builders shared the computer for them in twelve turns, by the Integrator's list; a turn can hold several runs. They
  brought held v6.9.0 pull requests up to v6.8.29. Nothing was merged.
- Starts by another session in the hour: Codex 0.180.0, Claude and Grok 1.0.116 in the launch mode Bypass got ready and
  answered a message without a hand. Grok in its own launch mode got ready, but a grey suggestion in its input box was
  taken for typed text and held the message until Escape was pressed (#4393, older than this release). Codex in the
  launch mode Interactive was started once to look at it and answered; it does not count.
- #4327 was seen a second time, in the hours of v6.8.28 before this update: one project list of 4,046 ms, after the
  first of 4,872 ms. None in the measured hour.
- Stays live, but not as a clean pass: the note in the picker is not met, the first Grok start is a miss, and the usage
  totals are only partly better. No condition for going back to v6.8.28 was reached. One hour without a pause does not
  show that the pauses are gone; #4238 and #4339 stay open.

## 2026-12-26 — v6.8.29 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6829 -->

- Compiled 8 changelog fragments, bumped `version.json` to 6.8.29, and wrote the release records.
- The known-issue line above the release list stays, with new words: v6.8.29 warns about Codex's sandbox and names it,
  and does not open it (#4344, #4367).
- The release document names what is still open: pauses of about half a second when a Codex session starts, longer ones
  at the start of a Fleet Coordinator (#4339) and while the disk is busy (#4238), and what "verified" does not promise
  (#4372).

## 2026-12-26 — Let the server go on while the check before a session launch waits, v6.8.29 W2 PR #4378

<!-- prawduct: type=fix | scope=launch-check-4359 -->

- The check before a session launch no longer holds the server while it waits for `ls`, tmux, the lookup of the engine
  or Codex's login status. The page and the other sessions go on during that time. What is checked, in which order,
  and what a refusal says stay the same. The readiness check of a project (`GET /api/sessions/:project/preflight`)
  waits in the same way, and a pause of the server names this step as `check before the launch` (#4359).

## 2026-12-26 — Name Codex's sandbox as the cause when TangleClaw cannot be reached, v6.8.29 W2 PR #4379

<!-- prawduct: type=fix | scope=codex-sandbox-cause-4344 -->

- Codex in the launch modes Interactive and Full Auto runs commands in a sandbox without network, so TangleClaw's
  commands may wait for an approval or not get through at all. The launch mode picker now says so before the start;
  when a start gets stuck before its first step, `tc start status` names the sandbox Codex really started the session
  in; and `tc` says when a connection was blocked on its own side. The line before the start stands only in the
  picker: with the picker switched off, or when another session starts Codex, nobody sees it. The advice for Full Auto
  no longer sends you to Interactive, and every way out is named with what it costs. The sandbox itself is unchanged:
  TangleClaw warns and explains, it does not open it (#4344).

## 2026-12-26 — Send four large, polled JSON answers compressed, v6.8.29 W2 PR #4370

<!-- prawduct: type=fix | scope=compressed-json-answers-4350 -->

- `GET /api/usage/windows`, `GET /api/sessions/:project/peek`, `GET /api/awareness` and `GET /api/ports` now travel
  the way `GET /api/projects` does since #4072: gzip-compressed when the client accepts it, with a weak ETag, and, for
  the peek and the ports answers, as a bodiless 304 to a poll that already holds the same answer (#4350). The usage
  windows and the awareness answer carry a reading time that moves on every read, so for those two the saving is the
  compression alone. The usage windows went out as ~367 KB of plain JSON on every poll and took seconds over a slow
  link although the server answered in ~20 ms; compressed they are a few percent of that. A client that accepts no
  compression gets the same bytes as before, and the JSON a consumer parses is unchanged.

## 2026-12-26 — Let TangleLens read the published reports, v6.8.29 W1 PR #4348

<!-- prawduct: type=fix | scope=published-reports-4340 -->

- TangleLens now has reports to answer from. It looked in a folder that TangleClaw does not ship, so on an installed
  copy every question was "unverified" and no audience session could open. It now reads the newest 12 reports from the
  public site (`https://jason-vaughan.github.io/TangleClaw/reports/`), without login data, and keeps a copy for the
  time without a network. Only a signed-in operator starts a loading: by opening the TangleLens panel or the presenter
  window, or with the new button **Load reports**. While there are no reports, the page and the server say why.
  Unpublished reports are never read. The live report of a sprint that is still running is public too, so it is read
  as well and is not marked yet; its numbers can change until the next loading (#4340).

## 2026-12-26 — Call a TangleLens answer verified only when one passage holds every word and number, v6.8.29 W1 PR #4347

<!-- prawduct: type=fix | scope=tanglelens-figures-4341 -->

- TangleLens gives the badge **verified** only when one passage of the report holds every word and every number of the
  question; only common words such as "the" and "were" are left out. "Were 99 issues closed in v6.8.26?" was
  "verified", though that report says 18. A number or a version that no passage holds now gives "unverified", in
  digits or in words, and "17.6h" is not 17. A question that names a version is verified only by the report of that
  version. Words that stand only in different passages, or inside a longer word ("pass" in "bypassed"), give
  "inferred", with their sources. So "verified" is much rarer than before; it says where the words stand, not that the
  answer is true. A passage is no longer cut in the middle of a number (#4341).

## 2026-12-26 — Warn at the start when Prawduct did not load in this repository, v6.8.29 W2 PR #4369

<!-- prawduct: type=chore | scope=prawduct-start-warning-4366 -->

- A Claude Code session started in this repository now gets a warning when Prawduct, the plugin that runs the
  repository's checks, is not installed or is switched off. When it is loaded, nothing is shown, and a start is never
  stopped (#4366).

## 2026-12-26 — Print the numbers of all releases from the reports and git, v6.8.29 W1 PR #4353

<!-- prawduct: type=feat | scope=release-trends-3398 -->

- `node scripts/release-trends.js --reports <folder>` prints a table with the numbers of all releases: issues planned
  and closed, pull requests merged, files changed, hours to the release, branches open at once, and changes accepted
  without being sent back. Each number has one definition for all releases and names its source. A number that its
  named source, the release's report or git, does not hold is shown as "missing", never as 0 and never as an estimate.
  The report contract defines three more numbers that a report may record from v6.8.28 on: decisions of the Operator,
  changes that no reviewer sent back, and findings that came back (#3398).

## 2026-12-26 — v6.8.28 is live, exit records

<!-- prawduct: type=docs | scope=release-v6828 -->

- Published at 16:25Z; the server restarted at 16:27:21Z and answers since 16:27:24Z on
  `9b7d865ff7e8a01240d657d6a710fc0a47482b02`, the merge of #4358. The update held the server for 3.1 s.
- The measured hour, 16:45Z to 17:45Z, had no server error (15,144 answers of the server, 12,890 of the proxy) and one
  pause: 1.4 s at 16:47:25Z. The first project list after the restart came after 3.5 s, the longest in the hour took
  1.9 s, and the usage totals took at most 0.3 s at the proxy.
- One limit was not met: no pause of 1 s or more. The pause came when another session started a Codex session while the
  machine was busy with tests. It was not the start of Codex, which took under half a second, but most likely the check
  before a delegated launch, whose code is the same as in v6.8.27. Which of its calls took the time is not proven (#4359).
- Load in the hour: four Builders brought the ten held v6.9.0 pull requests up to v6.8.28, each with a full Testament run
  without a failure, and 13 local test runs. Nothing was merged.
- Met: hands-free starts on Codex 0.180.0, Grok 1.0.116 and Claude in the launch mode Bypass, each woken by a message.
- Accepted without going back to v6.8.27: no condition for that was reached. One hour with one pause does not show that
  the pauses are gone; #4238, #4339 and #4359 stay open.

## 2026-12-26 — v6.8.28 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6828 -->

- Compiled 8 changelog fragments, bumped `version.json` to 6.8.28, and wrote the release records.
- The known-issue line above the release list stays: Codex in the launch mode Interactive still has no network access
  with Codex's standard settings (#4344).
- The release document names what is still open: pauses of about half a second when a Codex session starts, longer ones
  at the start of a Fleet Coordinator (#4339) and while the disk is busy (#4238).

## 2026-12-26 — Recognise more forms of secrets in the support scrubber (part 3), v6.8.28 W2 PR #4356

<!-- prawduct: type=fix | scope=scrubber-forms-4252 -->

- The support scrubber recognises more of the forms in which passwords and tokens are written, also when a text of
  several lines arrives as one log entry per line (#4252).

## 2026-12-26 — Let the server go on while a launch waits for Codex, v6.8.28 W2 PR #4338

<!-- prawduct: type=fix | scope=launch-wait-4150 -->

- Starting a Codex session holds up the server for about half a second, where it used to be up to a second and
  sometimes more: while TangleClaw waits for Codex, other pages and requests are answered. The project can be killed
  meanwhile, also from the box about a crashed engine, which stops the start; Restart and Swap in that box say that a
  session is already starting. If its settings, rules or permissions change in that moment, the start is refused with
  what changed, and can be repeated. Rotations, model switches, hand-offs, launches through the operator bridge, and
  Restart and Swap in that box still start Codex the old way (#4150).
- After a Codex update, other pages and requests are also answered while TangleClaw checks whether it supports the new
  version. A start of Codex in the old way during this check is refused and can be repeated half a minute later; after
  Restart or Swap the old session has ended by then (#4150).
- If TangleClaw stops while Codex is starting, the next start of TangleClaw ends the Codex server that was left behind
  (#4150).
- The log says how long the parts of a Codex start took, and a `Server paused` line names the part of the engine's
  start that held the server (#4150).

## 2026-12-26 — Give project creation by the Project Master the same field list as project settings, v6.8.28 W2 PR #4346

<!-- prawduct: type=fix | scope=project-create-fields-3697 -->

- Creating a project as the Project Master and changing its settings now follow the same list of fields (plus name,
  git and model when creating).

## 2026-12-26 — Show a wrap that is blocked or failed until it is answered, v6.8.28 W2 PR #4345

<!-- prawduct: type=fix | scope=blocked-wrap-shown-4312 -->

- A wrap that is blocked or fails no longer looks like a lane at rest. The lane says "wrap blocked" with the step in
  the sidebar, on the Overview, above its chat and in `tc sessions` until it is answered, and **Resolve wrap** opens
  the report with its choices. **Keep working without a wrap** ends it without committing or undoing anything. A
  report the session made before a wrap, or while a wrap ran that then stopped, no longer counts as current until
  TangleClaw restarts, which also ends the sign. Files attached in the chat are ignored by git from the start of a
  wrap, so a wrap does not stop to ask about them, except in a project that is a folder inside a larger repository,
  and except files there that are already committed (#4312).

## 2026-12-26 — Show every fleet report and the real sprint on the Reports tab, v6.8.28 W1 PR #4336

<!-- prawduct: type=fix | scope=fleet-reports-4310 -->

- The Fleet **Reports** tab lists every report in the fleet's shared `sprint-reports/` folder, also when the selected
  project has not pulled the newest release. Before, it stopped at that project's own last release. The top of the tab
  names the sprint that is running, else the newest one that has a report or is marked as shipped, with the numbers on
  record; it said "Version unknown" with zeros when the lane queue had no car table. A number that is not known shows
  a dash. A sprint newer than the running platform is no longer called a historical report. Titles and versions in the
  list no longer run together, and reports link to the fleet's own repository. A request that names only a fleet or a
  group no longer lists this install's own release notes as that fleet's (#4310).

## 2026-12-26 — Show a fleet's Sprint & Cars board only its own repository's live issues, v6.8.28 W1 PR #4343

<!-- prawduct: type=fix | scope=scoped-sprint-board-fail-closed-4330 -->

- A fleet's or project's Sprint & Cars board shows live issues only for the repository its own roadmap names. A fleet
  with no `roadmap2-data.json`, or one that names no repository, showed the host install's own GitHub issues and pull
  requests as its cars; it now shows an empty board that says why, and the summary bar keeps a gap between the stage
  counts (#4330). The page's own "Live status (GitHub)" section follows the same rule: it is drawn only under a board
  whose feed it is, so a checkout whose roadmap names another repository no longer sees this install's issues there
  either. A request naming only a fleet or group with no shared folder no longer reads this install's own lane queue,
  roadmap sync status or shipped releases as that fleet's (#4342).

## 2026-12-26 — Keep the quick database setting in the test of a held server, v6.8.28 W1 PR #4352

<!-- prawduct: type=fix | scope=pauses-test-options-4349 -->

- The test of a held server no longer fails on a machine with slow disk syncs. It started its server without the
  options that make a test's database quick, so the server needed longer than the 15 seconds it is given (#4349).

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
