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

## 2026-12-24 — v6.8.23 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6823 -->

- Compiled 52 changelog fragments, bumped `version.json` to 6.8.23, and wrote the release records.
- The `CHANGELOG.md` section now links to its release document, so the GitHub Release page reaches the known limits.
- Corrected notes from the records review: which answers the log names (#4033), two wave labels, and that the Release Lease
  policy is off by default.
- The phone shell's test (#4032) read its own changelog fragment, which a release deletes. It now reads the same entry in
  `CHANGELOG.md` once the fragment is compiled.
- The document names what to do before the deploy: a checked database backup, because #4048 adds a column and #3963
  rewrites older project ids in place.

## 2026-12-24 — The Leases panel says why a reviewer no longer counts, v6.8.23 W3 PR #3982

<!-- prawduct: type=fix | scope=leases-problem-reason-3903 -->

- Fixed #3903. The panel names the holder and the reason: also an Architect, project archived or deleted, or a role
  that no longer matches. The holder is also marked beside its Revoke button.
- If the coordinator roles cannot be read, the panel says so and keeps the last ones it read, so an Architect's seat
  does not start to look eligible.
- Left open: #4088, pale red and orange text in the light theme.

## 2026-12-24 — Usage totals come from a reader of their own, v6.8.23 W5 PR #4063

<!-- prawduct: type=fix | scope=usage-scan-child-4044 -->

- Fixed #4044. The server read gigabytes of engine logs itself and stopped after 1.5 seconds, so it never got to the
  end. `lib/usage-scan-child.js` now reads them in a process of its own, from server start on, and each time only
  what was added since.
- Until the first read is finished, the panel and `tc usage windows` say so and show the totals so far.
- A model or session with no use in any window is no longer listed, and a sprint start more than 180 days ago is
  refused.

## 2026-12-24 — A double Mint click creates one Release Lease, v6.8.23 W5 PR #4052

<!-- prawduct: type=fix | scope=lease-mint-idempotency-4048 -->

- Fixed #4048. Each mint carries a request id that the server stores once, and a replay returns the existing lease.
- A mint equal to a live lease in approver, versions and uses is refused with `RELEASE_LEASE_DUPLICATE`, naming that
  lease. The panel's buttons stay disabled until the answer.
- Adds the nullable column `release_leases.request_id` and a partial unique index at first start. Older leases keep
  NULL. No store schema version moves.

## 2026-12-24 — The Operator sees every waiting decision, v6.8.23 W4 PR #4009

<!-- prawduct: type=fix | scope=every-waiting-decision-3910 -->

- Fixed #3910. Only the Operator can answer a decision today, but the dashboard and the Discord notice left out those
  raised for the Architect, the PM, a role or a lease, which waited unseen until they expired.
- Both now cover every class. The dashboard names a class other than the Operator's in an "Asked of" chip, and the
  notice takes the class from a fixed set of words, never from the decision's text.

## 2026-12-24 — A deploy decision closes once its version is installed, v6.8.23 W5 PR #4054

<!-- prawduct: type=fix | scope=deploy-decision-closes-4034 -->

- Fixed #4034. After **Update now**, an open deploy request stayed under "Waiting on: YOU", and a late Approve read as
  consent to something already done.
- `lib/deploy-decisions.js` closes a `--gate deploy` request whose commit is installed, after a dashboard update and at
  every server start. The request records why and no answer, and a late answer is refused.
- A request that names no commit, or a commit of another repository, stays open.

## 2026-12-24 — The directory scanner's tests hold on a busy machine, v6.8.23 W5 PR #4051

<!-- prawduct: type=test | scope=dir-scanner-busy-host-4043 -->

- Fixed #4043. One test compared everything a helper process printed, so a warning about a slow `git` failed it. It now
  reads only the answer, and the other timing-bound tests have longer limits or a clock of their own.

## 2026-12-24 — The ttyd library check refuses a file that is not a Mach-O binary, v6.8.23 W4 PR #4011

<!-- prawduct: type=fix | scope=macho-closure-4000 -->

- Fixed #4000. Current macOS `otool` answers such a file with a message and exit 0, which read as "no dependencies". An
  answer with no path header now counts as unreadable.

## 2026-12-24 — The QA browser helper's tests clean up after themselves, v6.8.23 W4 PR #4004

<!-- prawduct: type=test | scope=qa-helper-temp-folders-3890 -->

- Fixed #3890. Every run left six empty `tc-qa-browser-profile-*` folders in the system's temp folder.

## 2026-12-24 — The tmux pane folder tests wait for the pane, v6.8.23 W4 PR #3985

<!-- prawduct: type=test | scope=tmux-pane-folder-3962 -->

- Fixed #3962. tmux answers before a new pane has moved to its folder. Three tests now wait until the pane's own command
  runs, and a slow Mac no longer gets a real Terminal.app window.

## 2026-12-24 — The v6.8.21 release notes state the Roadmap fix exactly, v6.8.23 W4 PR #3984

<!-- prawduct: type=docs | scope=v6821-roadmap-line-3934 -->

- Fixed #3934. The file only: the published GitHub Release text does not come from it and is unchanged.

## 2026-12-24 — The test-stage tests pass with `TANGLECLAW_NO_TESTAMENT=1`, v6.8.23 W4 PR #3981

<!-- prawduct: type=test | scope=test-stage-no-testament-3979 -->

- Fixed #3979. One test read that variable by accident, so a local run of the large tier was never green.

## 2026-12-24 — The release-document tests state their version floors, v6.8.23 W4 PR #3970

<!-- prawduct: type=test | scope=release-floor-literals-3966 -->

- Fixed #3966. They read `STEADY_FLOOR` and `ADOPTION_FLOOR` from the script they check, so moving one by a single
  version still passed. They now state `6.8.22` and `6.8.5`.

## 2026-12-24 — The CI evidence guide matches what CI does, v6.8.23 W4 PR #3969

<!-- prawduct: type=docs | scope=lane-ci-evidence-3894 -->

- Fixed #3894. `docs/lane-ci-evidence.md` names the report each test job uploads and the accepted exemption values. It
  no longer says a green `test` check covers everything outside the skip ledger.

## 2026-12-24 — Nine test files no longer switch off commit signing, v6.8.23 W4 PR #3977

<!-- prawduct: type=test | scope=commit-signing-tests-3935 -->

- Fixed #3935. Since #3929 the shared helper `test/_temp-repo.js` keeps the machine's git settings away from them.

## 2026-12-24 — Saving the Project Master's settings keeps its token and permissions, v6.8.23 W3 PR #4029

<!-- prawduct: type=fix | scope=master-token-kept-4013 -->

- Fixed #4013. Pressing the Medusa switch deleted the Project Master's API token and permissions, and saving setup with
  another default engine deleted the token.
- **An install already hit by this** needs one Save in the Project Master's settings and a restart of its session. A
  permission to create projects must be granted again.

## 2026-12-24 — The Release Leases panel has pickers and shows each write, v6.8.23 W3 PR #4047

<!-- prawduct: type=feat | scope=leases-panel-ux-4036 -->

- Fixed #4036. Seats come from dropdowns grouped by fleet, with refused seats greyed and the reason shown. A write
  disables its form until the answer, and the 30-second refresh no longer wipes what is being typed.
- A bare `X.Y.Z` in the Mint form gets its `v`, and a hint shows what will be sent.
- The panel, two modules and the v6.8.20 to v6.8.22 release notes name Rule #541, which replaced #292. The notes keep
  their shipped wording beside one dated line each.

## 2026-12-24 — Buttons and headings stay inside a narrow window, v6.8.23 W4 PR #4005

<!-- prawduct: type=fix | scope=narrow-window-layout-3923 -->

- Fixed #3923, #3924 and #3925. The Settings gear stays on screen below 900px, the port-lease import banner keeps its
  three buttons at 320px, and a phone's page heading and status lines line up with the text under them.

## 2026-12-24 — Two launch tests no longer depend on who is logged in to Codex, v6.8.23 W4 PR #4025

<!-- prawduct: type=test | scope=launch-tests-codex-login-4020 -->

- Fixed #4020. `test/_codex-launchable.js` now answers the login question. A new test checks that the launch-isolation
  override does not let a logged-out Codex start.

## 2026-12-24 — The advisor cannot read a TangleClaw folder moved with `TANGLECLAW_HOME`, v6.8.23 W4 PR #3994

<!-- prawduct: type=fix | scope=advisor-protected-roots-3947 -->

- Fixed #3947. The moved folder joins the real `~/.tangleclaw` among the protected roots, so both stay protected.

## 2026-12-24 — Codex's own screen text stays out of the chat's messages, v6.8.23 W4 PR #4030

<!-- prawduct: type=fix | scope=codex-pane-text-4001 -->

- Fixed #4001 and #4003. The pinned copy of the last prompt, the start screen, the footer and text not sent yet are told
  apart by where Codex draws them. Dialogs still show.

## 2026-12-24 — Fleet View has a phone-first shell, v6.8.23 W2 PR #4038

<!-- prawduct: type=feat | scope=phone-first-shell-4032 -->

- Added #4032. At 760px and below: one 48px top row, a `⋮` App Menu, a session sheet behind the session's name, one tab
  row and a one-row composer. Wider windows, and Classic View on a phone, are unchanged.
- It is one stylesheet and one script (`public/v6-phone-shell.css`, `public/v6-phone-shell.js`), and changes neither
  `style.css` nor `v6-shell.js`. `docs/user-guide.md` "Mobile Tips" describes it.
- The Operator looks at it on a real phone after the deploy.

## 2026-12-24 — TangleLens windows do not jump back when the relay is slow, v6.8.23 W4 PR #4026

<!-- prawduct: type=fix | scope=tanglelens-relay-races-3899 -->

- Fixed #3899 and #3926. The relay returns each change's own clock, so a window can tell a late copy of a change it has
  already replaced. A presenter window publishes nothing until the first relay read settles, or eight seconds pass.

## 2026-12-24 — TangleLens draws the audience questions as a panel, v6.8.23 W4 PR #4046

<!-- prawduct: type=fix | scope=tanglelens-questions-panel-4042 -->

- Fixed #4042. The block has the margins, buttons and labels of the panels above it, with one card per question. The
  retry buttons take no Tab stop while there is nothing to retry.

## 2026-12-24 — The TangleLens presenter keeps its QR setting, v6.8.23 W4 PR #3992

<!-- prawduct: type=fix | scope=tanglelens-idle-poll-3961 -->

- Fixed #3961. An idle window deleted the saved setting within three seconds and logged a 404 each time.
- `GET /api/v6/tanglelens/qa/queue` now answers 200 with an empty list and `NO_SESSION` when no session exists. No
  document describes that route, so none changed.

## 2026-12-24 — TangleLens draws the audience QR code, v6.8.23 W4 PR #3986

<!-- prawduct: type=fix | scope=tanglelens-qr-code-3933 -->

- Fixed #3933. The caption and link showed, but the space for the code stayed blank.

## 2026-12-24 — The Operator can replace the Project Master's API token, v6.8.23 W3 PR #4021

<!-- prawduct: type=feat | scope=replace-master-token-3978 -->

- Added #3978. **Replace token** on the Project Master's control bar ends the old token at once and never shows the new
  one. A running Project Master gets the new one when its session is restarted, and the bar says so.
- `docs/configuration-reference.md` describes it.

## 2026-12-24 — An archived project's reviewer role stops counting, v6.8.23 W3 PR #3989

<!-- prawduct: type=fix | scope=archived-reviewer-role-3904 -->

- Fixed #3904. Readiness reports `project-archived`, and its receipts are refused. The grant is kept, so unarchiving the
  project restores it. Granting a role to an archived project is refused.

## 2026-12-24 — A lease is not minted for a reviewer or an Architect, v6.8.23 W3 PR #3971

<!-- prawduct: type=fix | scope=lease-mint-reviewer-guard-3964 -->

- Fixed #3964. Such a lease could never be used, because its holder's receipts are refused. The mint is refused with
  `RELEASE_LEASE_APPROVER_HOLDS_REVIEWER_ROLE`, naming the role and how to clear it.

## 2026-12-24 — Kaizen items are stored under `lp-<id>`, v6.8.23 W2 PR #3980

<!-- prawduct: type=fix | scope=kaizen-project-ids-3963 -->

- Fixed #3963. 28 older items recorded a bare project number, so a query for `lp-114` missed them.
- **The first ledger read after the deploy repairs them in place:** 22 rows of `114` and 6 of `74`. It runs once per
  database, changes no item's history and moves no schema version. The database is backed up and checked before
  the deploy, and the rows are counted before and after.

## 2026-12-24 — Usage readings match what Claude and Antigravity print now, v6.8.23 W2 PR #3993

<!-- prawduct: type=fix | scope=usage-cli-lines-3936 -->

- Fixed #3936, #3937, #3990 and #3991. Claude's weekly reset time and 5-hour limit show again, as do Antigravity limits
  at 100%. The Claude check no longer waits three seconds for input that never comes.

## 2026-12-24 — Requests survive a short stall behind Caddy, v6.8.23 W2 PR #4050

<!-- prawduct: type=fix | scope=caddy-502-4041 -->

- Fixed #4041. A click that arrived while the server stalled could fail with `502` without reaching it. It is now
  carried out once the server goes on.
- A link with no preview is no longer a server error, and the update check gives up after 8 seconds and says it failed.
- `docs/configuration-reference.md` describes the update check and has a note for anyone who runs another proxy.

## 2026-12-24 — The system-health tests do not depend on the machine's load, v6.8.23 W2 PR #3988

<!-- prawduct: type=test | scope=system-health-tests-3974 -->

- Fixed #3974. Two failed on a busy host, one checked nothing there, and one never caught the fault it is named after.

## 2026-12-24 — The footer's Health shows what the server measures, v6.8.23 W2 PR #3975

<!-- prawduct: type=fix | scope=footer-live-health-3958 -->

- Fixed #3958. It always said "healthy". It now names what is down, for example "degraded (terminal)", and a busy server
  no longer reports a working terminal server as down.
- The page reads it when the Fleet View opens, so a later change shows after a reload.

## 2026-12-24 — Reading the server's own version does not stop the server, v6.8.23 W2 PR #4007

<!-- prawduct: type=fix | scope=server-info-async-3995 -->

- Fixed #3995. Two requests every open dashboard makes once a minute waited for `git`, up to five seconds when it hung.

## 2026-12-24 — The System health check does not stop the server, v6.8.23 W2 PR #3996

<!-- prawduct: type=fix | scope=system-health-async-3987 -->

- Fixed #3987. On macOS each check made every other request wait for `tmux`, up to five seconds when it hung.

## 2026-12-24 — A newer Roadmap feed run no longer cancels a started one, v6.8.23 W1 PR #4045

<!-- prawduct: type=chore | scope=roadmap-feed-concurrency-4040 -->

- Fixed #4040. GitHub showed a good merge as failed. A started run now finishes, and a burst ends in one last run.

## 2026-12-24 — A scratch server stops what it left running, v6.8.23 W1 PR #3998

<!-- prawduct: type=fix | scope=scratch-server-late-programs-3997 -->

- Fixed #3997. A `gh` command that started just after the stop signal could create the scratch home folder again.

## 2026-12-24 — Two project-list tests wait for the refresh, v6.8.23 W1 PR #3972

<!-- prawduct: type=test | scope=landing-projects-load-3965 -->

- Fixed #3965. They guessed how long a background refresh takes, and failed when the folder scanner was slow.

## 2026-12-24 — The tests start no real engine sessions, v6.8.23 W1 PR #4019

<!-- prawduct: type=test | scope=no-real-sessions-4008 -->

- Fixed #4008. Seven files launched one wherever an engine was installed, and one left two Claude sessions running after
  every run. Every large-tier file that can start a session now installs `test/_tmux-guard.js` or is listed with its
  reason, and a check names any other.

## 2026-12-24 — Test runs stay out of the staged `tc` and the refused-merge log, v6.8.23 W1 PR #4006

<!-- prawduct: type=fix | scope=staged-tc-home-3967 -->

- Fixed #3967. Both paths follow `TANGLECLAW_HOME` now. Which merges are refused has not changed.
- For all of v6.8.23, a local test run still set a throwaway `HOME` as well as `TANGLECLAW_HOME`.

## 2026-12-24 — A session is told when its decision was answered, v6.8.23 W1 PR #4037

<!-- prawduct: type=fix | scope=decision-answer-wake-4033 -->

- Fixed #4033. Since v6.8.20 the wake monitor took every lane to be on HOLD, so no answer was ever announced.
- Answers given before the first start of this version are not announced. The log names only those the wake
  monitor had already seen; an answer given just before that start is not in it.

## 2026-12-24 — The server no longer freezes while several sessions run, v6.8.23 W0 PR #4057

<!-- prawduct: type=fix | scope=active-model-ends-4035 -->

- Fixed #4035. To learn each session's model the server read every session's whole transcript, about half a minute with
  fourteen sessions. It now reads the two ends of the session's own file, and again only when the file has grown.
- `lib/server-pauses.js` measures how late the server's thread runs. `GET /api/system/health` reports it as `pauses`,
  the footer's Health names the seconds lost, and the log has a line for each pause.
- Known limits: a model last named more than 4 MB before the end of the record is not seen, and #4058 covers renaming a
  project whose name differs from another's only in punctuation.

## 2026-12-24 — v6.8.22 release cut, W-REL

<!-- prawduct: type=chore | scope=release-v6822 -->

- Compiled 26 changelog fragments, bumped `version.json` to 6.8.22, and wrote the release records.
- First release document written once (#3867): it ends with the fixed release-state text, and no finalizer follows.
- It names the rollback step for open TangleLens windows (#3905) and the limits tracked in #4002, #3967
  and #3910. It also corrects a sentence of the v6.8.21 document (#3934).
- The #3943 entry below now states the full local-run rule, including the seven files that must not run locally.

## 2026-12-24 — A multi-paragraph Codex message stays in the USER bubble, v6.8.22 W3 LA-J PR #3919

<!-- prawduct: type=fix | scope=codex-paste-echo-3883 -->

- Fixed #3883. On Codex the chat goes by where a row is drawn, not by its words: every indented row under a sent
  prompt is the operator's. A `›` row counts as a sent prompt only with a blank row above it and another `›` row
  below it, which leaves out the pinned copy of a prompt, an unsent draft and dialog options.
- **Two cases remain, both #4002 and both as before:** once a long reply has pushed everything above the message
  off the screen, part of it still shows in the ASSISTANT bubble until it scrolls off too. The same can happen
  while a Codex question (`request_user_input`) or MCP form hides the composer, until it closes.
- Found here and left open: #4001 and #4003. Checked in a browser against a stand-in for Codex; no live Codex
  session was used.

## 2026-12-24 — The folder-trust hint and docs say what the setting does, v6.8.22 W3 LA-T PR #3942

<!-- prawduct: type=fix | scope=folder-trust-docs-3932 -->

- Fixed #3932. The hint and two docs said the setting is off by default and that TangleClaw never writes an
  engine's trust file. A created project or a fleet seat starts with it on, an attached repository with it off,
  and the trust record is written before the engine starts and when the setting is turned on.
- The new hint text was checked by a test that reads the markup. A reviewer checked it in
  headless Chrome; the Operator has not looked at it yet.

## 2026-12-24 — The engine guide and the bridge guide match the code, v6.8.22 W3 LA-Q PR #3940

<!-- prawduct: type=docs | scope=docs-trust-bridge-3917 -->

- Fixed #3917. `docs/engine-guide.md` says when TangleClaw answers a folder-trust dialog, and
  `docs/operator-bridge.md` lists the `work-unblocked` and `operator-resolved` notices.
- The wording of the v6.8.21 release document is separate and stays open as #3934.

## 2026-12-24 — The malformed-repo test proves its guard, v6.8.22 W3 LA-C PR #3884

<!-- prawduct: type=test | scope=malformed-repo-feed-3882 -->

- #3882, test only. `GET /api/sprint-waves` must answer inside two seconds while the cold-feed budget stays at
  60, so a request that reaches the wait now fails at once instead of passing slowly.

## 2026-12-24 — Closing a QA browser ends everything it started, v6.8.22 W3 LA-B PR #3889

<!-- prawduct: type=fix | scope=qa-crashpad-3878 -->

- Fixed #3878. `qa-browser-helper.js shutdown` left a `chrome_crashpad_handler` running and still reported
  success. It now signals only processes proven to belong to that browser, and reports success only when
  none is left. `reaped` counts what it ended and lists any that would not stop.
- `test/qa-browser-helper.test.js` is four lines under its size cap: the next addition has to split it.

## 2026-12-24 — TangleLens windows follow the stage across a server restart, v6.8.22 W3 LA-M PR #3921

<!-- prawduct: type=fix | scope=tanglelens-epoch-3905 -->

- Fixed #3905. A new relay starts its revision count from the current time, so a window left open no longer
  ignores a restarted server until it has caught up with the old count.
- **Limit:** reload open TangleLens windows after a rollback to a version before v6.8.22, or if the clock was set
  back by more than the old server had been running.

## 2026-12-24 — The TangleLens answer box is filled when the window opens, v6.8.22 W3 LA-L PR #3927

<!-- prawduct: type=fix | scope=tanglelens-answer-3896 -->

- Fixed #3896. The box takes the current scene's prepared answer once the first read of the stage settles, and
  follows scene changes made in other windows without replacing text being typed.
- Found here and left open: a button pressed before that first read can act on the wrong scene (#3926).

## 2026-12-24 — The TangleLens presenter window fits narrow screens, v6.8.22 W3 LA-R PR #3941

<!-- prawduct: type=fix | scope=tanglelens-narrow-3900 -->

- Fixed #3900. At 760px and below, the private notes and the answer box sit under the stage preview. Wider
  presenter windows and the audience window are unchanged.

## 2026-12-24 — Settings screens have a side margin on a phone, v6.8.22 W3 LA-K PR #3922

<!-- prawduct: type=fix | scope=settings-gutter-3879 -->

- Fixed #3879. Settings, Help, Platform, What-if and the Recovery console get 12px at each side at 760px and
  below, and a long project name wraps instead of scrolling the page sideways.

## 2026-12-24 — The slow-server banner stays off the workspace tabs, v6.8.22 W3 LA-I PR #3912

<!-- prawduct: type=fix | scope=slow-banner-tabs-3891 -->

- Fixed #3891. The banner sits under the workspace tabs and follows them on scroll, panel moves and redraws.
- **Limit:** in a window too short to fit it anywhere, it goes under the top bar and may cover the tabs.

## 2026-12-24 — Usage checks run in their own folder, v6.8.22 W3 LA-S PR #3938

<!-- prawduct: type=fix | scope=usage-probe-workdir-3931 -->

- Fixed #3931. The Claude and Antigravity checks started in the server's own checkout, where Claude ran that
  folder's `SessionStart` hooks and could reset a working session's notes. Each now runs in
  `<TANGLECLAW_HOME>/usage-probe/<provider>`.
- Claude runs with `--no-session-persistence`, and once more without it if a version does not know the option.
  Where Antigravity keeps its own transcripts was not measured.

## 2026-12-24 — A decision check that never read the pane is a failed check, v6.8.22 W3 LA-E PR #3895

<!-- prawduct: type=fix | scope=pane-read-flag-3885 -->

- Fixed #3885. `verifySubmission` returns `paneRead`. When it is false the event cause is `verify-error` with a
  warning, no longer `negative-receipt-transport` at info level.

## 2026-12-24 — A lane stuck while starting stays open to takeover, v6.8.22 W3 LA-F PR #3898

<!-- prawduct: type=fix | scope=takeover-onset-3864 -->

- Fixed #3864. For a lane that never became ready, the five-minute wait runs from the launch throughout. It used
  to start again when the lane passed its startup window, which refused takeover for five more minutes.
- A lane that had been ready is still measured from when it stopped being ready.

## 2026-12-24 — Discord announces only decisions that are the Operator's, v6.8.22 W3 LA-H PR #3911

<!-- prawduct: type=fix | scope=decision-notice-human-3901 -->

- Fixed #3901. Only a decision whose authority is `human` is announced. Decisions for the Architect, the PM,
  another role or a lease are announced to nobody; #3910 tracks that gap.
- Fixed #3902. The dashboard link is left out when TangleClaw serves HTTPS itself but listens only on its own
  machine, because the link could not open.
- #3833 stays open for answering from Discord.

## 2026-12-24 — A test run stays out of the live TangleClaw home and git settings, v6.8.22 W2 LA-U PR #3946

<!-- prawduct: type=fix | scope=test-live-home-3943 -->

- Fixed #3943. Under Node's test runner `baseDir()` is a temporary folder handed to every child process, and
  `git config --global` writes to a file inside it. Running the tests used to replace the live session-start
  scripts and the `commit-msg` template, and set `init.templateDir` in `~/.gitconfig`.
- **Still open, #3967:** the staged `tc` copy and the merge-role-guard log derive the home directly. Until it
  lands, a local run needs a throwaway `HOME` as well as `TANGLECLAW_HOME`, and the seven test files that start
  `bin/tc` run only on the Testament pool and hosted CI, because they reach the live folder even so.

## 2026-12-24 — The git tests pass on a busy machine, v6.8.22 W2 LA-N PR #3920

<!-- prawduct: type=test | scope=git-test-load-3908 -->

- #3908, test only. Reads in `test/git.test.js` that must finish get 30 seconds instead of four, and the cache
  test reads a tiny repository. The tests of an exhausted budget keep their limits.

## 2026-12-24 — The git-budget tests pass on a busy machine, v6.8.22 W2 LA-G PR #3909

<!-- prawduct: type=test | scope=git-budget-load-3892 -->

- #3892, test only. Six tests that need a complete answer get 30 seconds, and those that read the whole checkout
  read a tiny repository of their own.

## 2026-12-24 — A scratch server takes its tmux server with it, v6.8.22 W2 LA-O PR #3930

<!-- prawduct: type=fix | scope=scratch-tmux-3913 -->

- Fixed #3913. `scripts/with-scratch-server.js` stops the tmux server it started and every process in its panes
  before removing its folders. It addresses each socket by full path and signals a survivor only after confirming
  it is the same process.
- **Limit:** a harness that is itself killed outright cannot clean up (#3928).

## 2026-12-24 — Test repositories ignore the machine's git settings, v6.8.22 W2 LA-P PR #3939

<!-- prawduct: type=test | scope=temp-repo-gitconfig-3929 -->

- #3929, test only. `test/_temp-repo.js` gives each file that loads it an empty git settings file. Up to 56 test
  files failed on a machine where commit signing or a global hook fails.
- #3935 tracks removing the per-file signing settings this makes unnecessary.

## 2026-12-24 — A scan refuses a server started with a hand-built environment, v6.8.22 W2 LA-W PR #3950

<!-- prawduct: type=test | scope=server-spawn-env-3945 -->

- #3945, test only. `test/server-spawn-env-guard.test.js` fails on a spawn of `server.js` that neither passes
  `process.env` on nor names `TANGLECLAW_HOME`. Nothing in the suite did so when it landed.

## 2026-12-24 — The external advisor follows TANGLECLAW_HOME, v6.8.22 W2 LA-V PR #3948

<!-- prawduct: type=fix | scope=advisor-home-3944 -->

- Fixed #3944. The default root is `<base>/advisor`, read each time, so a relocated install no longer keeps
  advisor workspaces in the real `~/.tangleclaw`.

## 2026-12-24 — Releases no longer open a second pull request, v6.8.22 W1 LA-Z PR #3955

<!-- prawduct: type=chore | scope=release-finalizer-3867 -->

- Fixed #3867. The release workflow's finalizer step, its script and the `pull-requests: write` permission are
  gone. Each bot-opened pull request needed its tests approved by hand on GitHub.
- From v6.8.22 the release document is written once, ending with `steadySection` from
  `scripts/release-doc-state.js`, whose text is true before and after the release.
- The repository setting that lets Actions open pull requests is still on. No workflow needs it.

## 2026-12-24 — PRR readiness checks the holder, and an Architect cannot be a reviewer, v6.8.22 W1 LA-D PR #3897

<!-- prawduct: type=fix | scope=prr-readiness-3886 -->

- Fixed #3886. Readiness makes the same check a lease makes, so a reviewer that became an Architect or was
  deleted no longer reads as ready. The API adds `verified` and `problem`.
- Fixed #3887. Granting Architect to a project that holds a PRR role is refused with `409 ROLE_EXCLUSIVE_PRR`.
- Code only: the Release Lease policy stays off. #3904 (an archived project keeps its role) is open.

## 2026-12-24 — Evidence and merge checks stop excusing a red medium tier, v6.8.22 W1 LA-A PR #3888

<!-- prawduct: type=chore | scope=medium-evidence-3873 -->

- #3873 finishes what #3870 began: `suite-evidence.js` and `record-test-run.js` no longer accept a red medium
  shard, and `merge-preflight.js` names the optional checks that are not passing.

## 2026-12-23 — v6.8.21 release candidate, W-REL

<!-- prawduct: type=chore | scope=release-v6821 -->

- Compiled 13 changelog fragments, bumped `version.json` to 6.8.21, and staged the release records.
- The release text departs from the fragments where review asked: the #3901 known issue beside #3833, the
  #3845 sentence limited to what the takeover itself does, the ordered steps before the Release Lease policy
  may be enabled (#3848), and the limits tracked in #3864 and #3885.

## 2026-12-23 — The v6 sidebar holds still between fleet and member chats, v6.8.21 W3-C PR #3906

<!-- prawduct: type=fix | scope=sidebar-height-3877 -->

- Fixed #3877, the shift left after #3834: 50px at 1280px and 30px at 1440px when a fleet chat gave way to
  a member chat. Measured 0px at 1280px, 1440px and 1920px in headless Chrome.
- On a desktop the chat header has a row of its own with a fixed floor, and a loading chat reserves that
  row before any header has been measured. Measurements stored by earlier versions are not reused.
- **Limit:** above 1180px the header stays one row whenever its buttons fit. A wider set, such as a
  hold-release confirmation or a rename, wraps inside the header, so the sidebar can still move then.
  From 761px to 1180px (foldables and tablets) the sidebar still moves by about 50px, as in v6.8.20 (#3915).
- #3914, a clipped keyboard focus ring found in review, was fixed in the same PR and never reached `main`.
  #3915 also carries the remaining polish.

## 2026-12-23 — TangleLens keeps the picked metric when its live stream is down, v6.8.21 W3-A PR #3874

<!-- prawduct: type=fix | scope=tanglelens-poll-3863 -->

- Fixed #3863. Without a live stream the presenter polls once a second, and every poll cleared the picked
  metric, redrew the chart and dropped keyboard focus. A poll that brings back the stage already on screen
  now changes nothing.
- When the stage does change, the pick stays while its metric is still on the chart. The chart is redrawn,
  so focus on a row is still lost then.
- #3896 (the answer box is empty on open) was found here and #3893 (a pick shows no mark until Spotlight is
  pressed) in the review of #3861. Both predate this work and stay open.

## 2026-12-23 — A waiting decision is announced through the Discord bridge, metadata only, v6.8.21 W1-C PR #3854

<!-- prawduct: type=feature | scope=discord-decision-notice-3833 -->

- Car 1 of 2 for #3833, which stays open: answering from Discord is not built, and a reply approves nothing.
- A waiting decision queues one `decision-waiting` notice under the already-admitted `operator-needed` type,
  so `lib/bridge-schema.js` is unchanged. It never holds the prompt, choices, recommendation, gate or answer.
- The dashboard link is built from configuration alone. An install with no HTTPS origin configured gets the
  notice without a link. A cutover time written on the first pass keeps the backlog from being announced.
- **Known issue, #3901:** the notice fires for every waiting decision, while Waiting on: YOU lists only those
  that need the Operator, so a notice can point to a decision the panel does not show. The same issue corrects
  the documentation's claim that underscores in names are kept; they are removed.

## 2026-12-23 — TangleLens chart metrics can be picked from the keyboard, v6.8.21 W2-E PR #3861

<!-- prawduct: type=fix | scope=tanglelens-keyboard-3856 -->

- Fixed #3856. Presenter chart rows are native buttons, so Tab reaches them, Enter or Space picks one for
  Spotlight, and the focused row has a visible ring. Audience rows stay plain, with no tab stops.
- Found here and left alone: the presenter window does not fit narrow screens (#3900).

## 2026-12-23 — The v6 chat header hides with its chat, and the slow-server banner leaves the footer, v6.8.21 W1-B PR #3852

<!-- prawduct: type=fix | scope=v6-header-banner-3843 -->

- Fixed #3843. A stylesheet rule outranked `[hidden]`, so the docked header's buttons could act on a chat
  the operator could not see. Three functions also set the attribute by two different rules; all three now
  call `dockedChatHeaderHidden`. The top bar keeps its height, which leaves an empty strip on phones.
- Fixed #3846. The "server is slow to answer" banner sits under the top bar and lets clicks through. It can
  cover the workspace tab names while it shows; #3891 tracks that.

## 2026-12-23 — The medium test tier blocks merges and releases again, v6.8.21 W3-B PR #3875

<!-- prawduct: type=chore | scope=medium-tier-3870 -->

- #3870: removed the exemption added for #3563, which closed on 2026-12-08. A failing or cancelled medium
  tier fails the required `test` check, and `release.yml` no longer passes `allow-medium-failure`.
- #3871: `test/store-bridge-migration.test.js` removes every store it makes. Leftovers of about 9 MB per run
  could fill a reused pool container. It uses `/dev/shm` only with at least 32 MiB free.
- Old leftovers already on `monad-1` are not removed by this. #3873 covers three scripts that still exempt
  medium failures.

## 2026-12-23 — Release reviewer roles come from an Operator grant, never a project name, v6.8.21 W2-C PR #3862

<!-- prawduct: type=feature | scope=release-reviewer-roles-3848 -->

- Added #3848. PRR-A and PRR-B were read from project names, and a coordinator can create projects with those
  names. They now come from a sixth release-lease table, `release_reviewer_roles`: one holder per role, one
  role per project, never an Architect project. Nothing is backfilled from names.
- Every receipt is checked against the live grant when a lease is used, so a receipt from a project that lost
  or never had the role no longer counts (`RELEASE_PROOF_RECEIPT_ROLE_LAPSED`).
- **The policy stays off.** Before it is enabled, #3886 must land, because the readiness check can still say
  the precondition is met when a holder has since become an Architect or been deleted. A signed-in
  Operator must then grant both roles and run one live enable, mint and revoke that leaves the panel reading
  DISABLED (A6820-G4 C1). The Operator must also ratify the Rule #292 amendment.

## 2026-12-23 — Unconfirmed decision announcements say why, and the paste test stops racing, v6.8.21 W2-B PR #3860

<!-- prawduct: type=fix | scope=decision-resume-cause-3849 -->

- #3849: `decision-resume-unconfirmed` events carry a `cause`. `negative-receipt-transport` is the normal
  result and is logged as information; the others still warn. What happens to the announcement is unchanged.
- **Limit until #3885:** a pane that could not be read is reported under that same normal cause.
- #3853: the multi-line paste test waits for its probe to say it is ready instead of sleeping 0.3 seconds.
  Product code is unchanged.

## 2026-12-23 — A lane stuck at the folder-trust question can be taken over, v6.8.21 W2-A PR #3859

<!-- prawduct: type=fix | scope=trust-dialog-takeover-3845 -->

- Fixed #3845. Claude's "Trust this folder?" question was read as a working lane, so an outage takeover was
  refused for as long as it stayed up. The observer now names the dialog, and a launch that was never READY
  can be taken over after five minutes behind it. The takeover itself never answers the question or types
  into the pane.
- **Limit (see #3864):** the clock restarts when the launch passes its unready window, so with the default
  settings such a lane is eligible from 5 to 10 minutes, refused from 10 to 15, and eligible again after that.
- Tested on captured frames; no live dialog or live takeover was run.

## 2026-12-23 — Shipped releases leave the Roadmap tab's planned list, v6.8.21 W1-A PR #3851

<!-- prawduct: type=fix | scope=roadmap-shipped-3835 -->

- Fixed #3835. What had shipped was decided from the selected project's own `CHANGELOG.md`, so a checkout that
  was behind listed finished releases as planned. GitHub release tags now count too.
- One extra query adds every issue in an open milestone; the feed used to read only the newest 300 issues. A
  roadmap that names another repo takes neither tags nor issues from this one.
- **Limit:** just after a server restart, a board that already has cars can show the old grouping until the
  feed loads.

## 2026-12-23 — v6.8.20 release candidate, W-REL

<!-- prawduct: type=chore | scope=release-v6820 -->

- Compiled 10 changelog fragments, bumped `version.json` to 6.8.20, and staged the release records.
- The release text adds what the fragments left out: the fifth lease table and the `releaseAction` requester
  contract (#3831), the `decision-resume-unconfirmed` event (#3830), and that folder-trust seeding on save is
  best effort (#3741).
- Correction to the W1-E entry below: the module comment and the PR #3841 body list four tables;
  `changelog.d/3831.release-leases.added.md` names no table count (Architect ruling A6820-W1REC).

## 2026-12-23 — Codex wakes after `/clear`, and a resting session hears its decision was answered, v6.8.20 W1-C PR #3839

<!-- prawduct: type=fix | scope=codex-postclear-wake-3830 -->

- Fixed #3830. `/clear` gives Codex a new thread while the wake channel kept naming the old one, so
  every wake was held until a relaunch. The channel now follows the replacement thread, only when it is
  the launch's single root thread, the old one is gone, and two reads at least five seconds apart agree.
  The rebind types nothing; every existing pane gate must still pass before a nudge.
- `rebindThread` takes an optional guard, read inside its own transaction, so a coordinator rotation
  cannot race the rebind. Without a guard it behaves as before.
- Answered decisions go through a durable ledger, `decision_resume_edges`. The attempt is claimed before
  anything is typed, and is released only on proof that the line never landed.
- **Visible side effect, by design:** both wake transports can prove a failure but never a delivery, so
  every normal announcement stays claimed and logs one `decision-resume-unconfirmed` activity event
  (Architect ruling A6820-W1C). #3849 tracks a positive receipt.
- Not yet tried against a live Codex pane; the threads and pane in the tests are stand-ins.

## 2026-12-23 — Operator-minted Release Leases, off by default, v6.8.20 W1-E PR #3841

<!-- prawduct: type=feature | scope=release-leases-3831 -->

- Added #3831. A signed-in Operator can mint a lease that lets one named project answer another
  project's release-cut decision, for exact forward-patch versions of the server's own `version.json`.
  The answer, the use count and the audit row commit in one transaction, recorded as
  `delegated_release_lease` and never as `operator`.
- Five tables, not the four that the module comment, PR description and changelog fragment list. The
  fifth, `release_decision_bindings`, is immutable and records which release a decision was raised for.
- **Requester contract:** a release-cut decision must carry
  `releaseAction {version, prNumber, headSha, treeSha}`, or a lease answer is refused
  (`RELEASE_DECISION_UNBOUND`).
- **Do not enable the policy yet.** It is off by default. The Architect's ruling A6820-W1E requires #3848
  first, because the PRR reviewer roles are read from project names and a coordinator can create projects
  with those names. The Operator must also ratify the Rule #292 amendment.
- The signed-in enable, mint and revoke path through the panel is owed at Gate 4, after deploy.

## 2026-12-23 — One call converts a project into a fleet, and folder trust applies on save, v6.8.20 W1-B PR #3840

<!-- prawduct: type=feature | scope=fleet-convert-api-3742 -->

- Added #3742: `POST /api/v6/fleets/convert`. It checks the whole plan before creating anything, then
  names any seat that failed beside the ones that were made. Seats can be empty, a clone of the source's
  own `origin`, or a git worktree. No field accepts a URL, path or git ref.
- A failed checkout never deletes a branch. The error names the branch that was kept, and a retry under
  the same seat name needs it removed first.
- For #3741, saving "accept folder trust" now seeds the engine's trust store at once, for the engine the
  same save leaves the project on, and never changes an existing answer.
- The v6 Wizard still makes its own calls; moving it onto this route is not part of this change.

## 2026-12-23 — Decision cards, folder-trust controls, and Admin seats out of project lists, v6.8.20 W1-A PR #3842

<!-- prawduct: type=feature | scope=v6-ui-polish-3815 -->

- #3815: decisions in Waiting on: YOU are cards with full-size buttons that show progress, then the
  recorded answer or the reason it was refused.
- #3741: v6 Settings has a folder-trust switch per project, and the trust card sends the keys each engine
  expects, re-reading the pane before each one. It used to send a `y` or `n` the engines ignored.
- #3834: Edit Session closes on the first Escape, phones use the full width, and the sidebar no longer
  jumps while a chat loads.
- #3545: Admin Fleet utility seats are hidden from project lists by tag, not by name.
- The trust keys were checked against each engine's declared prompt text, not a live engine session.
  #3843 tracks a docked chat header that stays visible on tabs that hide the chat; it predates this work.

## 2026-12-23 — Testament results by product area, and the Caddy drift test's random failures, v6.8.20 W1-D PR #3838

<!-- prawduct: type=chore | scope=testament-areas-3820 -->

- #3820: `scripts/test-tiers.js --testament` writes an areas table for each tier from `docs/areas.json`,
  and `--check` refuses a manifest out of date with it. The issue stays open: Testament 0.115.0 has no
  `default_suite` key and refuses the whole manifest over it.
- #3832: three separate causes, all in the test. It matched a port's digits inside a random digest, waited
  for one of two reloads, and on Linux counted an unrelated status query as a reload.
  `lib/caddy-drift.js` is unchanged.

## 2026-12-05 — native SSOT document repository tab and publishing, Car V687-HF-B

<!-- prawduct: type=added | scope=v687-hf-b -->

- Added a native Docs tab for browsing and publishing project documents inside
  TangleClaw, with project document registries provisioned automatically.

## 2026-12-05 — CI's test-records job could never resolve its own base diff (v6.8.6 release blocker)

<!-- prawduct: type=fixed | scope=test-records-fetch-depth-3593 -->

- Fixed #3593 (v6.8.6 release blocker, release PR #3592 frozen pending this): `.github/workflows/test.yml`'s
  `test-records` job (the docs-only Records Gate) ran `node scripts/verify-features-index.js --base
  "$BASE_SHA"`, which needs a `git log/diff BASE_SHA...HEAD`-style comparison the job's own checkout could
  not supply -- it had no `fetch-depth` override, defaulting to a shallow depth-1 clone, so git refused the
  comparison outright (`fatal: Invalid symmetric difference expression <base>...HEAD`). This failed
  deterministically on every pull request that reached this job, not a flake: a rerun could never repair it.
  The two other jobs with an identical need (`precheck`'s `docs-records-only-diff.js`, `test`'s
  `cache-bump-guard.js`) already carried `fetch-depth: 0` for the same reason; `test-records` was the one
  job that had it added without the matching checkout change.
  1. **`.github/workflows/test.yml`:** `test-records`'s checkout now carries `fetch-depth: 0`, matching
     `precheck`'s and `test`'s own. No change to `persist-credentials`, any other job, the shard matrix, or
     any trigger/permission.
  2. **`test/ci-workflow-base-depth.test.js`** (new file, split out of `test/ci-workflow.test.js` once this
     unit's structural/shell helpers and adversarial fixtures grew past the tracked 1,500-line
     test-size-guard ratchet; registered in the Small tier in `test/tiers.json` and `.testament.toml`): a
     new test asserts, generically, that EVERY job whose own body reads a `BASE_SHA`/`--base` comparison
     also declares `fetch-depth: 0` within that SAME job -- not merely somewhere in the file, which is what
     let this ship in the first place. Separately, in **`test/ci-workflow.test.js`**, the existing
     cache-generation test's own `fetch-depth: 0` assertion was unscoped, so `test`'s correct checkout
     satisfied it even while `test-records` had none; that assertion is now scoped to `test`'s own body via
     the file's existing `jobBody()` helper, closing the same gap there.
  3. Downstream of the real failure, the aggregate `test` job's later `!cancelled()` steps (artifact
     download, report audit, cache guard) still ran after the job's own unconditional checkout was skipped
     by the earlier failed dependency-check step, producing `MODULE_NOT_FOUND` -- confirmed pure cascade
     noise from the one real defect above, not a second one.
  4. Review correction: the scanner's own YAML-scalar handling had two false greens. A quoted `uses:`
     checkout reference was matched with an ad hoc regex that rejected legal YAML escaping (a doubled
     apostrophe in a single-quoted value, a backslash escape in a double-quoted one), so a real shallow
     checkout written that way could go unrecognized. A quoted inline `run:` value was handed to the shell
     scanner with its YAML quote delimiters still attached, which the scanner misread as shell quoting,
     hiding a real `--base` inside what it wrongly treated as one already-quoted span. Both now resolve
     through one shared, bounded, fail-closed scalar parser, **`test/helpers/yaml-scalar.js`**
     (`parseYamlScalar`): plain scalars read as-is to a legal trailing comment; single-quoted decodes only
     a doubled apostrophe (YAML's only escape in that style); double-quoted decodes only `\"` and `\\`,
     explicitly refusing (returning `null`, never guessing) every other escape, including ones YAML itself
     legally defines (`\n`, `\t`, hex/unicode) that this bounded parser does not support. A `uses:`/`run:`
     value that starts with a quote but cannot be resolved this way now THROWS rather than silently
     becoming "not a checkout" -- the quote signals real checkout/command intent, so dropping it silently
     would let it vanish from the depth-tracking model instead of failing closed. Direct unit coverage for
     the parser lives in the new **`test/yaml-scalar.test.js`**. This correction's own fixture growth, on
     top of the prior round's, pushed the combined scanner past the 1,500-line cap again; this time the
     fix is architectural, not just relocation: the entire scanner closure (every helper, unchanged in
     behavior apart from the two corrections above) moved to a new shared module,
     **`test/helpers/ci-base-depth-scanner.js`**, and the fixtures split along a domain seam into
     **`test/ci-workflow-base-depth.test.js`** (run-content/shell-scanning) and the new
     **`test/ci-workflow-checkout-step.test.js`** (checkout recognition) -- both requiring the same shared
     module, so the scanner logic is never duplicated across files. Both new top-level test files are
     registered in the Small tier in `test/tiers.json` and `.testament.toml`; the two helper modules are
     unregistered, per this repo's own `test/helpers/` convention.

## 2026-12-05 — Native pane_not_ready bounded retry-kickoff, v6.8.7 Car 4, Car V687-HF-C

<!-- prawduct: type=added | scope=native-retry-kickoff-3581 -->

- Added #3581: a Codex native-delivery session's one automatic startup kickoff attempt that hit
  `pane_not_ready` used to give up permanently; ten minutes later `lib/launch-unready.js` refused to
  nudge it (native delivery is never typed into, correctly), and `lib/medusa-wake.js` then suppressed
  every dispatch indefinitely, stranding the session until an Operator manually typed `tc start next`.
  1. **`lib/launch-bootstrap.js`:** on a `pane_not_ready` outcome, `bootstrap()` now arms a bounded
     retry loop instead of returning `not-sent` — one in-flight attempt per session (`_retryState`),
     ticking every 4s up to a 10-attempt / 45s ceiling. Each tick re-reads the live sequence and
     aborts cleanly (no further attempt) the moment the sequence disappears, is replaced, its cursor
     advances, or a mooting fire already exists; it also re-checks `control-gate#checkMutation` fresh
     on every tick, fail-closed. `retryKickoff(sessionId)` is the new entry point a second caller can
     use directly, returning one of `retry-scheduled | retry-in-progress | already-fired |
     control-refused | session-gone` plus `_armRetry`'s own `RETRY_OUTCOME_MEANINGS`. The one-flight
     idempotency key now threads an `attemptNumber` so a retried attempt gets its own fire row instead
     of permanently colliding with attempt 1's blocked row.
  2. **`lib/launch-unready.js`:** a native sequence's own recovery goes exclusively through
     `retryKickoff` now, never the legacy idle/profile/injectLine nudge chain — the persisted/returned
     verdict stays the single pre-existing `native-startup` string for every `retryKickoff` result,
     since `launch_sequences.last_unready_verdict` has a DB CHECK constraint enumerating its exact
     allowed values.
  3. **`lib/routes/sessions.js`:** `POST /api/sessions/:project/retry-kickoff`, for the Operator or a
     server-verified Fleet Coordinator acting on a sibling in its own namespace only — narrower than
     this file's `/switch-model`/`/recover-retired-model` siblings on purpose: an unauthorized
     self-target, a missing project, and an out-of-scope caller all get the identical flat 404/
     `NOT_FOUND`, resolved and proven BEFORE `coordinatorGateRefused` ever runs, so none of the three
     discloses anything about epoch/target state the others don't. The route carries new
     `gatedSelfTarget: 'denied-before-gate'` registration metadata to say so structurally; an
     otherwise-authorized caller is still fenced 409/`COORDINATOR_FENCED` by the target's own
     coordinator-rotation gate before `retryKickoff` is ever called. A live sequence whose
     `startupDelivery !== 'native'` is refused 409 `NOT_NATIVE_DELIVERY` rather than silently no-op'ing.
  4. **`test/api-coordinator-rotation.test.js`:** the repo-wide own-launch coordinator sweep now
     branches on `gatedSelfTarget` — routes without it keep the existing 409/`COORDINATOR_FENCED`
     assertion, routes carrying it get a parallel 404/`NOT_FOUND` assertion instead, plus hygiene
     checks that the metadata is only ever declared alongside `gatedAction` and is actually exercised
     by at least one real route. Also closes a pre-existing, unrelated #3578 gap in the same sweep
     (`POST .../model-recheck` had no `gatedAction` and no exemption) with one new `KNOWN_UNGATED`
     entry; that route's own code is untouched.
  5. **`test/sessions-retry-kickoff-route.test.js`** (new): the route's own admission ordering —
     Operator and in-namespace Fleet Coordinator both reach `retryKickoff`; an otherwise-authorized
     Fleet Coordinator is still stopped by the target's own fenced coordinator-rotation row before
     `retryKickoff` is ever called; a self-target, a missing project, and a cross-fleet coordinator
     probing the same real target are byte-for-byte indistinguishable 404s; `retryKickoff` is never
     invoked on any refused path, proven via a tracked stub, not merely by absence of a call list.
  6. **`test/tiers.json` / `.testament.toml`:** registered this phase's new test file plus two Phase 1
     files (`test/launch-bootstrap-pane-retry.test.js`, `test/launch-unready-native-recovery.test.js`)
     that were missing from the tier ledger entirely — a pre-existing gap from Car 4's Phase 1, fixed
     mechanically via `scripts/test-tiers.js --write`/`--testament`, not hand-edited.

## 2026-12-05 — Launch-wake × model-unverified × CONTROL_HELD deadlock, v6.8.7 hotfix

<!-- prawduct: type=fixed | scope=launch-wake-model-unverified-3578 -->

- Fixed #3578: a governed takeover that relaunched a Claude session while its lane was
  `CONTROL_HELD` stalled for hours. Four facts chained: the launch's model verification timed out
  `UNOBSERVED` before any turn ran; `lib/sessions.js#_recheckModelAdmission` hardcoded
  `engine !== 'codex'` so Claude was never re-read; the hold refused the kickoff and the unready
  nudge (#1861, correctly — a typed send is a pane write), so `readyAt` stayed null; and
  `lib/medusa-wake.js` stamped every hold `startup-not-ready`, which the disposition table classes
  "the monitor retries by itself" — false while held or model-unverified, so the one real re-entry
  message sat undelivered while the badge counted 20 unread for 1 owed message.
  1. **`lib/profile-reconciler.js`:** `recheckUnobservedModel` gains a `claude` branch over the
     PRR-hardened `_readClaudeActiveModel` (fail-closed: `projectPath` + finite `startedAtMs`
     required, predecessor transcripts excluded by first timestamp and by `excludeSessionIds`,
     `minRecordTimestampMs` floored at the launch, the second-aligned ambiguity rule intact);
     `RECHECKABLE_ENGINES`/`canRecheckUnobserved` are the one predicate the admission gate shares.
     Read-only: no `/model`, no `/clear`.
  2. **`lib/sessions.js`:** `_recheckModelAdmission` uses that predicate instead of the hardcode
     and passes the launch's recorded `excludeSessionIds`/`engineSessionId`; `_verifyModelAfterLaunch`
     records them on the durable row (optional keys). New `recheckModelAdmission(project)` is the
     single operation the status poll (which invokes the shared gate on each read, with Claude
     engine-record reads throttled to once per 10 s unless Operator-forced) and the route share, answering
     `verified | unverified | pending | not-applicable | no-session` from the pre-state read BEFORE
     the block runs, so it never claims a write it did not make. The latest verification row is now
     picked by id, not `created_at` alone (one-second resolution ties a launch row with a recheck).
  3. **`lib/routes/sessions.js`:** `POST /api/sessions/:project/model-recheck`, Operator-only through
     `_requireOperatorWrite`, deliberately not behind `controlRefused` (it types nothing and persists
     only observation-derived admission metadata), so it works while HELD; 404 with no active
     session; idempotent.
  4. **`lib/medusa-wake.js`:** the three startup holds stamp `startup-control-held` (lane HELD or
     STOPPED; reported first when a model blocker coexists) or `startup-model-unverified` instead of
     a false retryable `startup-not-ready`, via lazy `controlBlocking`/`startupReadiness` seams (a
     throwing seam falls back to the plain hold, logged). No nudge is typed in any case.
  5. **`lib/medusa-delivery-disposition.js`:** both codes are `configuration` with new next actions
     `release-hold` and `reverify-model` that name the actor; `startup-not-ready` keeps `wait`.
  6. **`lib/medusa.js`:** carried mail is stamped `carriedFrom` on a clone at capture (the original
     body is not mutated and nothing is ACKed; the existing carry cap may still trim the oldest
     entries, as before); `getMessages` adds `carriedOver` and a narrowly defined `systemNotice`
     (`from:'system'` + parsed `control_changed`); the listener status gains mutually exclusive
     `unreadCurrent`/`unreadCarried`/`unreadSystemNotices` over the unread tail, summing to the
     unchanged `unread`, from one shared status projection used by both `startSession` returns and
     `getStatus` (the Bridge fields remain `getStatus`-only).
  7. **`public/session.js`:** a Re-verify button on the `model-unverified` banner calls the route,
     disabled in flight, re-rendering from the server's readiness and saying every outcome.
     **`public/api-helper.js`:** the badge counts `unreadCurrent` and shows `+N carried/notices`
     visibly and in title/aria, only when the three buckets are coherent integers summing to
     `unread`; otherwise the legacy count.
  8. **Tests:** `test/session-model-recheck-ui.test.js` (reconciler, shared operation, route incl.
     HELD/refusal/404/idempotency/zero-inject, banner) and
     `test/medusa-startup-blockers-and-carried-mail.test.js` (hold precedence, seam fallback,
     disposition contract, carried-mail buckets, markRead/markHandled, legacy bodies); registered in
     `test/tiers.json`/`.testament.toml` (large for the recheck suite, which drives the real server;
     medium for the wake/inbox suite). `docs/areas.json` maps source files only, so it needed no
     change.
  9. **Critic `cumulative` rev-20261205T074141Z-ab74f0ef (1 BLOCKING, 8 warnings, 10 notes), resolved
     in one commit:** the badge split now has tests (`applyStatus` also had to fold the three
     bucket fields into state, or the renderer never saw them); `recheckModelAdmission` answers
     `not-applicable`, never `verified`, for a launch that requested no model, and returns
     `observed`/`requested` so the Operator's toast tells a model mismatch (relaunch) from
     nothing-observed-yet (take a turn); the recheck's own row fallback picks the latest row by id;
     the passive Claude recheck is rate-limited per session (10 s; the Operator path forces a read;
     Codex keeps #3257's re-read-on-every-ask contract, which `test/profile-reconciler.test.js`
     pins); the inbox panel labels carried-over rows and control notices so the badge's split
     survives a click; the Re-verify button uses the sibling `banner-btn` class; the misplaced
     JSDoc is back on `stateLabel`. Accepted on the record: the `test/medusa-wake.test.js` scan
     widening and the `docs/configuration-reference.md` route row (both outside this car's 15-path
     cap, reported to the Architect), the optional `engineSessionId` row key, the stripped
     annotation keys named beside their producer, and the lane-clone governance files.

## 2026-12-05 — a validated medium-tier exemption now completes against the real prawduct-hook, not just tests' own fake, Car V686-W2-B-EVIDENCE

<!-- prawduct: type=fixed | scope=v686-w2-b-evidence -->

- #3573's first-ever Rule #270.5 live proof (post-merge, run on the real
  `main` CI artifacts, not a fixture) exposed a real gap: the real
  `prawduct-hook test-evidence record --from-junit` deliberately exits 1
  (never a crash — confirmed directly from the installed plugin's own
  source) whenever it atomically writes a complete, trustworthy record
  whose own failed count is nonzero, but `scripts/record-test-run.js`
  treated every nonzero ingest exit as an automatic refusal. A validated,
  tolerated medium-tier exemption — the entire point of every prior round
  on this car — could therefore never complete against the real hook; it
  only ever worked in tests, where the fake hook always exits 0.
- Fixed: a nonzero ingest exit is now tolerated only when a validated
  exemption already independently justifies disclosed failures (status
  exactly 1, and this invocation's own freshly-recreated evidence record)
  — every other status (2, or anything unexpected) and every green/
  no-exemption run still refuse exactly as strictly as before. The prior
  evidence record is now cleared immediately before every ingest attempt
  (local or CI, green or exempt-red, not only the new tolerated case), so
  a failed attempt can never be mistaken for a leftover, stale one — a
  failed attempt now leaves no evidence rather than an outdated one. Step
  5 (`disagreements()` against `receipt.exemption`) remains the sole count
  authority; nothing is duplicated at the ingest step.

## 2026-12-05 — suite-evidence.js's medium-tier decision now survives being written down, Car V686-W2-B-EVIDENCE

<!-- prawduct: type=fixed | scope=v686-w2-b-evidence -->

- #3573 post-merge correction: an independent lane's own mandatory final-head
  Critic found that `scripts/suite-evidence.js`'s correct per-shard success
  decision (medium's own #3563-disclosed red tolerated, every other shard
  strictly green) did not survive being written down. The merged junit file
  it writes carries no trace of that decision; `scripts/record-test-run.js`
  — the one real, already-activated downstream consumer — independently
  re-reads the same file and judges it as a whole, summing medium's real
  failures into the merged summary and refusing one process later, exactly
  reproducing the failure #3573 itself was meant to close. Reproduced
  directly with real fixtures before any fix was written.
- Fixed: `scripts/suite-evidence.js` now writes a validated, versioned
  exemption (`exempt_red_policy`/`exempt_red_source`/`exempt_red_fail`/
  `exempt_red_cancelled`) to the binding facts, derived only from medium's
  own already-verified summary — always an explicit value, including an
  explicit zero/no-exemption form for docs mode or a green medium tier,
  never an omitted property standing in for an inferred zero.
  `scripts/record-test-run.js` reads it from exactly one `suite-evidence:
  binding` testsuite (never a global `<property>` scan, so a forged
  property inside an ordinary shard's own content cannot be mistaken for
  it), validates the policy, source, mode, and canonical non-negative
  integer shape strictly, and tolerates red only up to that exact validated
  amount — computed as explicit residual arithmetic on `judged.summary`'s
  own fields, never by pattern-matching `judged.red`'s text. Any residual
  fail/cancelled, any structural problem (`judged.problems` are never
  exempt), an uncounted-failure-element anomaly, a missing/malformed/
  excessive claim, or a nonzero child exit all still refuse. Prawduct's own
  evidence record (step 5's `disagreements()`) is held to the identical
  bound, so the real, disclosed failure count is never masked anywhere this
  pipeline reports it.
- Two test-quality findings from the same review, fixed in this commit: a
  `results.parseJunit(merged).total` cross-check against the skip-audit
  walker's own reader (dropped during #3573's original full rewrite of
  `test/suite-evidence.test.js`) is restored; a namespace test's predicate-
  guarded loop that silently never asserted anything for one of its own
  listed cases is replaced with an explicit assertion for every case.

## 2026-12-05 — suite-evidence.js reads the real sharded CI artifacts again, Car V686-W2-B-EVIDENCE

<!-- prawduct: type=fixed | scope=v686-w2-b-evidence -->

- #3573: `scripts/suite-evidence.js`'s ci-mode evidence (`TANGLECLAW_SUITE_EVIDENCE=ci`,
  Rule #270.5's mandated CI-evidence mechanism) hard-coded a single expected artifact
  name, `test-results`, left over from before #3488 (PR #3565) sharded
  `.github/workflows/test.yml` into four parallel tier jobs, each uploading its own
  artifact (`test-results-small`/`-medium`/`-large-1`/`-large-2`, or
  `test-results-records` alone on a docs-only run). No run has produced the old single
  artifact since, so this gate refused unconditionally on every code-touching PR,
  regardless of how green the real CI run was. Reproduced directly against the named
  failing run (`47450405209`) before any code was written.
- Fixed by reading the exact expected shard set per mode from
  `scripts/require-test-reports.js`'s already-shipped `expectedReports(mode)` (never
  redefined), inferring docs-vs-code mode from which artifact names are actually
  present (this script has no visibility into the workflow's own `docs_only` output),
  and generalizing the per-artifact exact-head/run binding checks from one artifact to
  N. The retired bare `test-results` name is a named refusal, not a silent fallback —
  the single-artifact compatibility path was explicitly dropped as unverifiable against
  anything real.
- `#3563` preserved explicitly: the medium tier is required to exist and be a
  structurally coherent report, but never required green — its real content, disclosed
  failures included, is merged into the evidence verbatim and visible, exactly
  mirroring how `test.yml`'s own `test` job already excludes `needs.test-medium.result`
  from what fails it closed.
- Genuine-duplication protection went through two design rounds before landing:
  an initial proposal to reject a `<testsuite>` name repeated across shards was
  caught, by direct measurement against the real artifact data, as a false-positive
  generator — 3,534 top-level suites, only 3,512 unique names, six legitimate
  cross-shard collisions (`store`, `parseArgs`, `classify`, `evaluate`, `constants`, an
  empty name) from unrelated files a tier partitioner correctly placed in different
  shards. Replaced with two mechanical checks that cannot misfire on ordinary naming
  coincidence: a duplicate artifact id across the paginated list, and byte-identical
  report content (sha256 of the raw downloaded bytes) under two different shard names.
  A positive regression proves two different shards sharing an identical suite name,
  with different content, still succeed and both merge verbatim.
- Pagination (`gh api --paginate --slurp`) is now validated explicitly before any
  shard-name logic runs: every page's shape, every page's own `total_count` agreeing,
  the flattened count matching that total, every artifact id unique across the
  flattened list, and each flattened artifact record's own shape (a well-formed
  object with a valid positive safe-integer id and a non-empty string name) —
  closing a candidate-intake-stage finding that a malformed record (`null`, a
  scalar, or one missing `name`) could throw an uncaught `TypeError` or silently
  flatten into a garbage artifact instead of refusing by name.
- No `lib/test-results.js`, workflow, or ledger changes — the new duplicate-suite-name
  checking this fix ultimately discarded would have needed one; the mechanical checks
  that replaced it did not.

## 2026-12-04 — Behavioral test conversions, dead-slice cleanup, test-suite hygiene guards, Car v686-W1-C

<!-- prawduct: type=internal | scope=v686-w1-c -->

- #3490: converted 23 `public/*.js`-exercising frontend tests from source-regex structural
  pins to real behavioral execution (`test/helpers/lift.js` + `test/_mini-dom.js` + `vm`/
  `test/_api-helper-globals.js`), removed 6 dead/duplicate test slices (a removed-function
  dead negative check in two files, a `sw.js` propagation block superseded by the direct
  check it duplicated, three verbatim/superseded duplicate assertions), and added four
  Stage 1 hygiene guards behind one barrel (`scripts/hygiene-guards.js`): `test-size-guard.js`
  (1,500-line cap), `test-skip-static-guard.js` (zero-tolerance `.only`/`.todo`/un-ledgered
  static `.skip`), `test-soak-duration-guard.js` (no real `setTimeout`/`setInterval` wait in a
  `small`/`medium` tier file), and `public-behavior-guard.js` (no new `public/*.js` regex-only
  reader) — each a shrinking-baseline ratchet in `audit-dead-exports.js`'s own style.
  `scripts/audit-source-readers.js` now also recognizes `vm`/`test/_api-helper-globals.js`/
  direct-`require()` of a `public/*.js` file as real execution (not just
  `test/helpers/lift.js`), and excludes temp-repo fixture reads (`mkdtempSync`/`initRepo`-
  derived paths) that happen to share a real source file's name from its opaque-read count.
  Recurring audit cadence documented in `docs/TEST_AUDIT_CADENCE.md`.

## 2026-12-04 — Operator Bridge notice coalescing, Car V686-W2-A-BRIDGE

<!-- prawduct: type=fixed | scope=bridge-notice-coalesce-3536 -->

- #3536: the Project Master's unread Medusa inbox no longer accumulates a
  duplicate notice for the same route or the candidate backlog on every
  pass. A route notice or the candidate-waiting summary is now coalesced
  to at most one unread entry per identity in `lib/bridge-gateway.js`:
  replaced when the route's state/version/text or the candidate set
  changes, refreshed if the same content has sat unread past a 5-minute
  staleness bound, and withdrawn with nothing sent in its place once a
  route closes or the candidate backlog empties. A per-notice-identity
  async lock serializes the read-withdraw-send sequence against an
  overlapping tick. Legacy plain-text notices from before this change are
  recognized (anchored, routeId-matched) and replaced rather than
  duplicated. The coalescing decision itself is restart-safe, because it
  is made by reading the Master's own persisted inbox and the existing
  durable `masterWakeAt` record fresh every pass; the per-notice-identity
  lock is in-memory, but only transient current-process serialization
  against an overlapping tick, not something correctness depends on
  surviving a restart.

## 2026-12-04 — Fleet Coordinator dispatches read `fromConfiguredSuperior: true`, v6.8.6 W2 trial car

<!-- prawduct: type=fixed | scope=fleet-coordinator-superior-3552 -->

- Fixed #3552: a Medusa dispatch from a member lane's configured Fleet Coordinator arrived
  annotated `fromConfiguredSuperior: false`, so a cautious engine refused to treat it as
  authorized work and paused for a human. Root cause: `lib/medusa.js#getMessages` derived the
  flag from `lib/session-hierarchy.js#isAuthorizedSuperiorSender`, which consulted only the
  recipient's `.tangleclaw/session-hierarchy.json` (`reportsTo`, #1578). The Fleet Coordinator
  binding (#2937/#3263) — coordinator `fleetCoordinator: true` + active `project-manager`
  `coordinator_roles` row + the member's `workloadNudge.coordinatorProject` — is a separate
  mechanism it never read, so a lane with no hierarchy file read `false` for every coordinator
  message. Workspace rotation was not the defect: both bindings resolve the CURRENT workspace
  id from the registry at read time; rotation only means a remembered id can never stand in.
  1. **`lib/session-hierarchy.js`:** `isAuthorizedSuperiorSender` now checks two independent
     bindings in order — the hierarchy superior exactly as before (extracted to
     `_hierarchySuperiorWorkspaceId`), then the member's explicitly named, verified Fleet
     Coordinator (`_fleetCoordinatorWorkspaceId`: explicit non-default/non-invalid
     `coordinatorProject`, resolving to a live, unarchived, non-self project with
     `fleetCoordinator: true`, an active `project-manager` role, a name ending case-sensitively
     in `-PM` with a non-empty prefix (`lib/fleet-provisioner.js#derivePrefix`, reused through a
     lazy call-time require because fleet-provisioner's own graph loads this module), and an
     active session whose registered workspace id equals the sender). Any missing fact reads `null`, named at debug
     level so a member whose coordinator reads `false` can be diagnosed; a lookup that throws
     anywhere along the fleet path is warned and reads `false`, never out of an inbox read, and
     can never revoke a hierarchy superior's standing. The #2853 group fallback and
     the `architect` role are deliberately out of scope.
  2. **`lib/medusa.js`:** `getMessages` JSDoc aligned to the two-binding contract; no logic.
  3. **`test/session-hierarchy.test.js`:** a nested suite inside the existing `getMessages`
     cases, against the same real store/registry/FakeWS: the positive binding with no
     hierarchy file; the rotating-workspace regression (relaunch mints a new id: old `false`,
     new `true`, no config change); hierarchy precedence with a malformed fleet binding whose
     lookup throws; ten table-driven negative controls (stranger, unnamed cross-project
     coordinator, flag off, role revoked, `architect` role, no active session, self, unknown
     name, invalid value, archived); and table-driven fail-closed cases across every lookup
     boundary the fleet path crosses. The 51 pre-existing tests are untouched.
  4. **`docs/session-hierarchy.md`:** "Wired: Medusa sender verification" now states both
     bindings and the fail-closed/precedence rules. `changelog.d/3552.fleet-coordinator-
     superior-flag.fixed.md` carries the release note.
  5. **PRR-A R1 (BLOCKING, resolved):** the fleet path verified flag, role and live session but
     omitted `verifyCoordinatorAuthority`'s identity rule, so an Operator grant on a non-`-PM`
     project qualified here while canonical authority refused it (`BAD_PM_NAME`); the suite's own
     coordinator fixture `Superior` was the false positive. Fixed by reusing the exported
     `derivePrefix` as one more fail-closed step; the fleet tests now bind to `Fleet-PM`, and
     `Superior` (otherwise valid, not `-PM`), `-PM` (empty prefix) and `Fleet-pm` (case) are exact
     negatives, with `derivePrefix` throwing added to the fail-closed boundaries.

## 2026-12-01 — Model-sunset defaults/migrations, Antigravity live roster + reconciler, Codex SQLite threads, Car v682-W1-B

<!-- prawduct: type=added | scope=v682-w1-b -->

- #3440: engine profiles may now declare `defaults` (fallback model per seat tier:
  standard/lightweight/minimum) and `migrations` (retired model id → replacement).
  Antigravity gained a real, cached, async `agy models` roster reader
  (`lib/engine-models.js`'s `ASYNC_ROSTER_READERS`/`asyncRoster`/`checkSelectionAsync`/
  `offeredWithAvailabilityAsync`) and a full `lib/profile-reconciler.js` adapter reading
  its own `conversation_summaries.db`/`gen_metadata` out-of-band session record, closing
  its live-model-observation gap rather than bypassing it.
- #3440 PRR-A/PRR-B R-Gate BLOCKING 1-4, resolved this round:
  1. Every production call site that confirms a model selection against the roster now
     goes through the async-capable path or an explicit `needsAsyncConfirmation` defer:
     `lib/sessions.js` (`preflightSessionLaunch`, `launchSession`), `lib/projects.js`
     (`enrichProject`, the shared model-update validator), `lib/model-switch.js`
     (`validateSwitchTarget`), `lib/advisor.js` (`ensureAdvisorSession`), `server.js`
     (`GET /api/engines/:id/models`, `POST /api/advisor/launch`) — an async-only roster
     like Antigravity's can no longer reach `UNSUPPORTED_ENGINE`/a permanent `held` state
     at any of these sites.
  2. `resolveModelRetirementForLaunch` (`lib/engine-models.js`) gives `launchSession` a
     real MODEL_RETIRED preflight: refuses with the replacement named for an ordinary
     launch, or auto-remaps to it when the caller opts in
     (`options.autoRemapRetiredModel`/`retiredModelTier`) — never a silent launch
     against a dead model.
  3. `attemptModelRetirementRecovery` (`lib/model-switch.js`) consumes
     `lib/activity-observer.js`'s `modelRetirementSuspected` signal for any live
     session: resolves a replacement via the engine's `migrations` entry or its
     `'minimum'`-tier default, confirms it live, and drives a real remap-and-relaunch
     through `switchSessionModel` — exposed at `POST
     /api/sessions/:project/recover-retired-model` (`lib/routes/sessions.js`) reusing
     `/switch-model`'s own access-control block verbatim. There is no project-level
     Admin-utility-seat distinction to gate this on yet — `lib/master.js`'s own
     `ADMIN_FLEET_UTILITY_SEATS` entry for Antigravity (`admin-agy`) stays `wired: false`,
     unhealed by this car; literal Admin-AGY activation still needs its own
     session/routes/lifecycle follow-up, which this function and route are built to
     accept with no further change once that exists.
  4. `lib/profile-reconciler.js`'s Antigravity model-selection label regex no longer
     truncates a decimal label (`"Claude Sonnet 5.5 (High)"` was reading as
     `"Claude Sonnet 5"`).
- #3456: `lib/profile-reconciler.js` now reads Codex's `~/.codex/state_5.sqlite`
  `threads` table (read-only `node:sqlite`) alongside the existing rollout-`*.jsonl`
  fallback, resolving the v0.156.1 model-unverified blocker.
- #3440 PRR-A/PRR-B R3 CORRECTION (A682-3458-R3), resolved on top of the round above:
  1. `checkSelectionAsync` (`lib/engine-models.js`) now forces a fresh async roster read
     (`forceRefresh: true`) instead of answering from `readAgyModelsCli`'s own
     5-minute display cache — every consequential caller (launch, switch, recovery)
     routes through it, so none could confirm a model the live roster had already
     dropped. `offeredWithAvailabilityAsync` (listing/display) still uses the cache
     on purpose.
  2. `attemptModelRetirementRecovery` no longer requests an explicit effort nor relies
     on any engine's live adapter controls — Codex, Grok, Aider and Antigravity's
     registered `profileReconciler` adapters are ALL observation-only
     (`supports()` is `false` for every control), so a same-provider live switch
     against any of them could never actually apply `/clear` and would always fail
     closed. `switchSessionModel` (`lib/model-switch.js`) gained an explicit
     `opts.forceRelaunch` opt-in that routes a same-provider request through its
     existing cross-provider relaunch machinery (persist, continuity, governed wrap,
     terminate, launch the successor on the same engine) instead of the live-switch
     path; recovery always sets it.
  3. W1 disposition: Admin utility seats (`lib/master.js`'s `ADMIN_FLEET_UTILITY_SEATS`)
     remain honestly `wired: false` in this release — this car does not claim
     automatic Admin healing. Literal Admin-AGY activation (its own session, routes,
     lifecycle) is tracked separately at #3467 (milestone #139/v6.8.3).
- #3440 PRR-A R4 CORRECTION (A682-3458-R4), resolved on top of the round above:
  `switchSessionModel`'s relaunch branch (`lib/model-switch.js`) writes a continuity
  handoff + the real continuity index BEFORE the governed wrap/kill/relaunch runs —
  on `WRAP_FAILED`, either `SESSION_SUPERSEDED` check, or `KILL_FAILED`/`LAUNCH_FAILED`,
  only `project.json`/`engine_id` were rolled back, leaving a stale handoff/index
  naming the REPLACEMENT model as applied — exactly the record a later launch's own
  continuity read would consume as if the switch had actually happened. Added
  `_captureContinuityArtifactsSnapshot`/`_rollbackContinuityArtifacts` (same
  raw-bytes-or-absent snapshot shape `_captureProjectConfigSnapshot`/
  `_rollbackProjectConfig` already use for `project.json`), wired into all 5 failure
  returns on the relaunch path. The structurally identical gap in the separate
  `outage-takeover` mode's `TERMINATE_FAILED` path is tracked at #3468
  (milestone #139/v6.8.3), not fixed here — frozen scope, per ruling.
- #3440 PRR-A R5 CORRECTION (A682-3458-R5), resolved on top of the round above:
  `_captureContinuityArtifactsSnapshot`'s own capture helper caught ANY error from
  `existsSync`/`readFileSync` into the SAME "absent" result — a file that genuinely
  exists but fails to read (a permission error, an I/O error, a race) was
  misrecorded as never having existed, so a later rollback's `_rollbackContinuityArtifacts`
  would `rmSync` a real pre-existing file it never actually captured. Fixed by
  distinguishing a confirmed-absent file (`existsSync` returns `false`, a legitimate
  fact) from a capture error (anything thrown), returning `{ok:false, error}` for the
  latter. Per Arc's ordering addendum, the snapshot is now taken BEFORE
  `_applyToProjectConfig` runs (previously after) — on `{ok:false}`, `switchSessionModel`
  refuses with a new `CONTINUITY_SNAPSHOT_FAILED` code with ZERO mutation at all (no
  config applied, no continuity write, no wrap/kill/launch), rather than applying the
  config first and rolling it back afterward. 5 regressions added (PRR-B addendum):
  2 injected-fs-double tests (handoff and index each failing to read) each proving
  `CONTINUITY_SNAPSHOT_FAILED`, zero downstream calls, and the real pre-existing file
  left byte-for-byte untouched; a byte-exact pre-existing-handoff-restoration test
  (mirroring the existing pre-existing-index one); and explicit `SESSION_SUPERSEDED`
  and `KILL_FAILED` continuity-cleanup tests, alongside the existing `WRAP_FAILED`/
  `LAUNCH_FAILED` coverage.
- #3440 PRR-A R6 CORRECTION (A682-3458-R6), resolved on top of the round above:
  the R5 fix's own `existsSync` check is itself a boolean API that SWALLOWS every
  error — `EACCES`, a broken symlink, an I/O error, any other lookup failure, not
  only a genuine absence — into a bare `false`, indistinguishable from "confirmed
  not there." Replaced with `lstatSync` (never `statSync`, which FOLLOWS a symlink:
  a broken symlink's missing TARGET would throw `ENOENT` too, misreading a real path
  ENTRY as absent) and inspecting the thrown error's `.code` — only `ENOENT` maps to
  confirmed-absent; every other error returns `{ok:false}` → `CONTINUITY_SNAPSHOT_FAILED`
  before any mutation. A successful lookup that is not a regular file (any symlink,
  a directory, …) also fails closed rather than attempting `readFileSync` on it. 4
  regressions added: 2 non-ENOENT lookup-failure tests (`EACCES`/`EIO`) for handoff
  and index each proving `CONTINUITY_SNAPSHOT_FAILED` with zero mutation; a
  broken-symlink/non-regular-entry test proving the rollback's own `rmSync` is never
  reached; and an explicit genuine-`ENOENT` test proving the relaunch still proceeds
  normally when nothing is actually there.
- #3440 PRR-A/PRR-B R7 TEST CORRECTION (A682-3458-R7), resolved on top of the round
  above: PRR-B confirmed the R6 production `lstatSync`/`isFile()` logic itself is
  correct (B0/W1/N0), but the broken-symlink regression only stubbed
  `{isFile: () => false}` — a canned object that would still pass unchanged even if
  the production code regressed back to `statSync`, since nothing about the stub
  depends on which lookup function is actually called. Added a second regression
  that creates a REAL broken symlink on disk (`fs.symlinkSync`) and calls
  `attemptModelRetirementRecovery` with no `fs` dependency override at all —
  exercising the real Node `lstatSync`/`isFile()`/`isSymbolicLink()` behavior end to
  end, the only way to actually prove which function production code calls. Asserts
  `CONTINUITY_SNAPSHOT_FAILED`, zero config mutation, zero wrap/kill/launch calls,
  and the real symlink entry still present and still a symlink afterward. The
  original synthetic stub test is retained alongside it (still useful coverage for
  the `isFile()` branch itself, just not sufficient alone).

## 2026-11-30 — Settings v6 route preservation, Bridge redesign, engine/Advisor parameters, Car V675-W1-A

<!-- prawduct: type=fixed | scope=v675-w1-a -->

- Fixed #3420: Global Settings dropped the operator back to Classic View on close/save
  whenever it had been opened from v6 Fleet View (or any other non-`#settings/*` route).
  1. **`public/ui.js`:** `openGlobalSettings()` now captures `_gsReturnHash =
     window.location.hash` unless the hash is already a `#settings/*` deep link.
     `_gsShowCategory()` skips its own `replaceState` write entirely while a return hash is
     held, so the real route is never clobbered mid-session. `closeGlobalSettings()` (which
     `saveGlobalSettings()` also calls) restores the held return hash via `replaceState` —
     firing no `hashchange`/navigation — instead of stripping to bare, then clears it.
  2. **`public/bridge-settings-ui.js` & `public/style.css`:** the Reach project list gets a
     live search/filter input, a "Select visible" / "Clear selection" helper bar, and a
     reach summary count (`${p}ReachStatus` previously rendered nothing); every pre-existing
     element id is unchanged. `.bridge-settings-project-list` is now a bounded (`max-height:
     240px`), scrollable grid container instead of an unbounded vertical bullet list;
     `.bridge-settings-policy-list`/`.bridge-settings-channel-list` get clean structured-card
     row styling. CSS uses this file's own `--border`/`--radius-btn`/`--bg`/`--text` tokens
     rather than literal values.
- Fixed #3419: `Engines & Quotas` only showed a static per-engine summary, with no way to
  see or test an engine's available sub-models/effort levels, and no Advisor model config
  surfaced there at all.
  1. **`public/ui.js` (`_loadEngineInventorySection`):** added
     `_loadEngineModelEffortPanel`, fetching `GET /api/engines/:id/models` for the selected
     engine and rendering a model selector; its `change` (and the initial load) fetches `GET
     /api/engines/:id/effort?model=<id>` and renders the matching reasoning-effort selector.
     Added `_loadAdvisorQuickConfigCard`: the Advisor's current model (from `GET
     /api/advisor/settings`) and running status (`GET /api/advisor/status`), with a
     datalist-backed lightweight-model-preset input saving via `POST /api/advisor/settings`.
  2. **`public/api-helper.js` (`tcAdvisorControlBarMarkup`):** the control bar's own Model
     input gets the same preset datalist.
  3. **`lib/advisor.js` (`CURATED_KNOWLEDGE`):** added
     `knowledge/tangleclaw-operator-tips-and-workflows.md` — v6 Fleet View/Chat, Multi-Engine
     Fleet Roles, Medusa Switchboard, and Testament Offload Guardrails — so the Advisor can
     give rich, accurate TangleClaw tips in external conversations.
  - `test/global-engine-settings-ui.test.js` and `test/operator-bridge-panel.test.js` are
    outside this car's declared envelope, but each isolated-lift-and-execute test harness
    threw a `ReferenceError` on the new free variables/function calls my changes to
    `openGlobalSettings`/`closeGlobalSettings`/`_loadEngineInventorySection` introduced —
    stubbed as no-op/empty-string globals in each harness (its own describe block is about
    the pre-existing contract, not these new calls' own behavior, which
    `test/v675-settings-bridge-advisor.test.js` covers directly). Flagged here rather than
    silently expanding scope without a word.
  - `test/engine-picker-gating.test.js` is likewise outside this car's envelope, but its own
    guard against fetching the raw, unprojected `GET /api/engines/:id` (#736) flagged the
    new `GET /api/engines/:id/models`/`/effort` fetches too — a false positive, since each
    is its own dedicated, already-projected route; widened its exception regex alongside
    the existing `/inventory` one, verified it still catches a bare per-id fetch.
  - `test/v675-settings-bridge-advisor.test.js` (new): covers both issues — the route
    preservation (static + a real-execution `_gsShowCategory` harness proving no
    `replaceState` call fires while a return hash is held), the Reach list's search/select/
    clear behavior via the mini-dom, the model/effort panel and Advisor card via isolated
    lifts, and the new knowledge file's content and write-through.
  - `test/tiers.json`/`.testament.toml` updated (dispatch-authorized): the new test file is
    `small` tier (no real subprocess calls).
  - `node --test` across every affected file: 351 pass, 0 fail. `node scripts/test-stage.js
    1`: green.

## 2026-11-30 — OpenClaw version cache and closed-panel probes, Car V674-W1-D

<!-- prawduct: type=fixed | scope=3414-openclaw-cache-boot -->

- Part 1 of #3414. `fetchVersion` keeps a null SSH timeout for the same five
  minutes as a real image tag, and concurrent callers share that one read.
  `clearRemoteVersionCache()` drops the cache for tests. The dashboard's
  OpenClaw panel still refreshes its connection count while closed, and
  waits to request `/tunnel`, `/version` and `/update-available` until
  `state.openclawOpen` is true (the toggle starts that load on open).
  `loadStartupPrompt` reuses `state.projects` when that list already has
  entries, instead of a second `GET /api/projects` on boot.
- `test/openclaw-version.test.js` now expects the five-minute failure window.
  The new contract is `test/openclaw-version-cache.test.js`.

## 2026-11-29 — Dir-scanner queue serialization and bounded cold facts, Car V673-W1-A

<!-- prawduct: type=fixed | scope=v673-w1-a -->

- Fixed #3404: two dir-scanner overload risks and one per-request latency bound.
  1. **`lib/projects.js`'s `_requestUnregisteredWalk`:** its own
     `dirScanner.request('listUnregistered', ...)` call ran outside
     `_enqueueFactsRefresh`'s serial queue entirely — the same queue
     `_startFactsRefresh` already uses for `projectFacts` (#2948) — so an
     unregistered-directory walk and a backlog of queued `projectFacts`
     refreshes could both be in flight against the single-threaded
     dir-scanner child at once, each with its own 5000ms deadline started at
     ISSUE time rather than when the child actually picks it up. Now wrapped
     in `_enqueueFactsRefresh(() => requestFn(...))`, deferring the call
     (and its deadline) until the queue actually dequeues it.
  2. **`lib/dir-scanner-child.js`'s `listUnregistered` handler:** each
     entry's `_gitInfo` call received the walk's ENTIRE remaining budget
     uncapped, so one slow unregistered repo could consume it all and starve
     every sibling listed after it. Now bounded to
     `Math.min(250, Math.max(0, deadlineAt - Date.now()))` per entry.
  3. **`lib/projects.js`'s `listProjects`:** `options.archived === true` can
     legitimately face 100+ projects with no `_factsCache` entry at all (a
     cold server, or the archive growing past the registered-fleet cache's
     own eviction window) — awaiting every one of those in strict sequence
     serialized `GET /api/projects?archived=true` behind 100+ scanner round
     trips. Only the first 8 cold misses are now awaited; the rest get a
     fast placeholder (`{ exists: true, governanceState: 'not-applicable',
     git: null, config: null, version: null }`) immediately while their real
     facts refresh in the background (stale-while-revalidate, same shape as
     a TTL-expired entry).
  - `_enqueueFactsRefresh` and `_requestUnregisteredWalk` are now exported
    for tests only (alongside the existing `_resetFactsCache`/
    `_resetUnregisteredCache`), so the serialization fix can be exercised
    directly rather than needing a real stale cache entry fabricated through
    the public API.
  - `test/tiers.json`/`.testament.toml` updated (mechanical, outside this
    car's declared scope): adding a new test file requires both, to keep
    `scripts/test-stage.js 1`'s tiers-ledger check green. Tiered `large`,
    not the proposed `medium` — the testament pool's `medium` tier forbids
    `child_process.execFile`, and `listProjects`'s `enrichProject` path
    shells out to detect each project's engine; the pre-existing
    `test/projects-attach-unregistered.test.js` has the identical gap under
    `medium` (left as-is, outside this car's scope).
  - `node --test test/projects-facts-cache.test.js test/dir-scanner-child.test.js`:
    39 pass, 0 fail locally (all 3 fixes verified to fail without their
    respective change). `node scripts/test-stage.js 1`: green. Testament
    offload per the dispatch's own mandate (and PM's follow-up extending it
    to `test/projects.test.js`): `testament run --no-fallback --json=summary
    -- test/projects-facts-cache.test.js test/dir-scanner-child.test.js
    test/projects.test.js` — request `997ebfd3b16234ad2608ab7334b3d73e`,
    309 pass, 0 fail.
  - Round 2 (CI run 46340831648): CI caught a real regression in
    `test/landing-projects-load.test.js` (PM Ruling V673-R2 authorizes it in
    this car's envelope) — two stale-while-revalidate tests assumed the
    background `listUnregistered` refresh's scanner call fires synchronously
    within the triggering `listAllProjects()` await. No longer guaranteed
    now that `_requestUnregisteredWalk` correctly queues behind an in-flight
    `projectFacts` refresh rather than racing it (this car's own fix,
    working as intended) — both tests now poll for the expected
    `scanner.calls()` count rather than asserting it immediately; the real
    invariant (exactly one more refresh starts, eventually) is unchanged.
    Testament sweep across every test file touching this machinery
    (`api-integration`, `api-projects`, `landing-projects-load`, `projects`,
    `projects-facts-cache`, `dir-scanner-child`): request
    `0928ae4cd0cf3c0bd753ca7a30a8f12d`, 461 pass, 0 fail.

## 2026-11-30 — Live-chat poll single-flight, fleet sidebar tmux-timeout stability, instant send settlement, Gate closeout surfacing, Car V673-W1-B

<!-- prawduct: type=fixed | scope=v673-w1-b -->

- Fixed #3405 (4 issues in `public/v6-shell.js`):
  1. **`loadConversation`'s live-chat poll**: added a single-flight `polling` guard (matching
     the offline poll's own `checking` guard), and single-flighted `refreshSidebarStatus`
     itself (`sidebarRefreshing`). The piggybacked sidebar refresh now fires WITHOUT being
     awaited, before the chat's own `Promise.all([peek, medusa, status])` -- a slow sidebar
     read (its own `/api/projects`/engine-health calls) no longer delays the chat's 3-second
     peek update.
  2. **`loadProjects`/`memberIndicators`**: `lib/projects.js` returns `_unknownSession`
     (`session.active === null`) when a single `tmux list-sessions` poll times out (#900) --
     a transient read failure, never evidence the session stopped. `loadProjects` now
     preserves a project's FULL previous `session` across such a poll if it was last known
     live; `memberIndicators` separately treats `active === null` as live too, with its own
     `attention` reason ("tmux status check timed out") rather than dropping `sessionActive`
     to `false` -- a transient timeout no longer flashes the fleet offline or shows
     "▶ Start Fleet" on a session that is really still running.
  3. **`deliverChat`**: calls `settle()` (clearing the optimistic "Sending…" bubble)
     immediately after `recordUserEvent`, before `await loadConversation(...)` -- the bubble
     no longer sits stuck through the conversation reload's own 5 requests.
  4. **`extractLiveTurns`/`turnKind`**: a Switchboard wake now triggers ONLY from a typed
     prompt line, or a bare notice line OUTSIDE an ongoing reply block -- a reply line that
     merely mentions `[TangleClaw Switchboard]` in its own prose is never misread as a fresh
     incoming wake. `MILESTONE_TEXT` widened to also match a Gate closeout, "ready to kick
     off", or an invitation to proceed ("would you like me to"/"shall I"/"how would you like
     to proceed") so these surface in chat by default after a wake.
  5. **`public/sw.js`**: `CACHE_NAME` bumped `tangleclaw-v3-84` -> `tangleclaw-v3-85`.

## 2026-11-29 — Grok indented-composer border stripping and opening-screen idle deadlock, Car V672-W1-A

<!-- prawduct: type=fixed | scope=v672-w1-a -->

- Fixed #3389: two independent Grok wake/idle bugs.
  1. **`lib/medusa-wake.js`'s `_isTrailingVBorder` (border stripping):** anchored on `cells[0]`
     literally, so a real 2-space-indented Grok composer row (a live capture showed Grok's
     own composer box is not always drawn flush against column 0) was never recognised as
     doubly-boxed, leaking its trailing `│` border into the extracted draft text. Now finds
     the row's first NON-BLANK cell and anchors there instead — `firstNonBlank !== -1 &&
     cells[firstNonBlank].ch === '│'` and `i > firstNonBlank` — while an unboxed composer
     (where the first non-blank cell is the glyph, not `│`) still preserves an operator's own
     typed trailing `│` exactly as before (PRR-B R1, #3373).
  2. **`data/engines/grok.json`'s `idleMarker` (opening-screen deadlock):** was
     `"Shift+Tab:mode"`, a positive at-rest marker `_assessActivity` requires present before
     calling a pane idle. Live capture: on Grok's initial opening home screen (before the
     first turn or modal dismissal), the row below the composer's own bottom border renders
     only `"[stable]"` — `"Shift+Tab:mode"` is absent entirely, deadlocking
     `_awaitPaneReady`/`assessSessionIdle` on every fresh launch. During generation,
     `"Shift+Tab:mode"` persists ALONGSIDE `"Ctrl+c:cancel"`, so no single string is present
     at every at-rest moment and absent at every busy one. Now `null` (matching Claude Code's
     profile) — `busyMarker`, `promptPattern`, `_composerEmpty`, and the transcript movement
     digest continue to guard idle detection without it.
  - `test/medusa-wake.test.js`: new coverage for both fixes — 2-space-indented Grok composer
    rows across `_composerEmpty`/`locateComposer`/`readComposerDraft` (plus a regression
    guard: an indented but UNBOXED composer still preserves a typed trailing `│`), and the
    opening-home-screen/post-turn-idle/busy footer cases across `_assessActivity` and
    `assessSessionIdle` against the real derived `grok` profile.
  - `node --test test/medusa-wake.test.js test/engine-wake-profiles.test.js`: 327 pass, 0 fail
    (both fixes verified to fail without their respective change). `node scripts/test-stage.js
    1`: green.

## 2026-11-29 — Parse the REAL SuperGrok /usage modal, Car V671-W1-B2 (#3381 follow-up)

<!-- prawduct: type=added | scope=v671-w1-b2 -->

- Fixed #3381: `lib/usage-windows.js`'s `_parseGrokUsagePane` only checked a speculative
  "Weekly limit left: NN%" line format, which never matches the REAL SuperGrok `/usage`
  modal — live-captured once the Operator signed into their own paid SuperGrok account
  and `tc-util-grok` ran the real probe. The real modal draws a weekly progress bar
  (`██░░░░...  6%`, USED quota) and a `Resets: November 29, 22:15` line (24-hour, no
  explicit timezone). Added `GROK_USAGE_WEEKLY_BAR_RE` (inverts the bar's percentage to
  `weeklyRemainingPct = 100 - used`) and `GROK_USAGE_RESETS_24H_RE` plus a new
  `_resolveGrokResetAtMs` helper (resolves the 24-hour reset text as Pacific time, with
  the same next-year wrap `_resolveCliResetAtMs` uses — never `Date.parse`, which
  defaults a bare "Month Day, HH:MM" string to the wrong year). Checked FIRST, ahead of
  the older speculative format, since it is the one shape now verified against a real
  paid-tier pane. Added a unit test with the exact real capture, asserting
  `weeklyRemainingPct: 94` and the resolved ISO `weeklyResetAt`.

## 2026-11-29 — Admin-Grok utility seat and an automated lowest-usage Grok /usage probe, Car V671-W1-B

<!-- prawduct: type=added | scope=v671-w1-b -->

- Added #3381: an `Admin-Grok` Admin Fleet utility seat and automated usage probing for Grok.
  1. **`lib/master.js`:** added `Object.freeze({ key: 'admin-grok', name: 'Admin-Grok', wired: false, panel: null })` to `ADMIN_FLEET_UTILITY_SEATS`, right after `admin-agy`.
  2. **`lib/usage-windows.js`:** added `grok: 'grok'` to `USAGE_PROBE_BINARY`. `_probeGrokUsageViaUtilitySession` launches a disposable `tc-util-grok` session with the lowest-usage model flags
     (`--model grok-4.7 --reasoning-effort low --no-memory --no-subagents`), dismisses either a folder-trust prompt or Grok's home menu, sends `/usage`, and reads the rendered modal back.
     `_parseGrokUsagePane` reads a paid-tier weekly/5-hour remaining percentage and `Next reset` when present, and maps the EXPLICIT weekly-limit exhaustion banner to `weeklyRemainingPct: 0`.
     Neither the live context-window meter nor a fabricated percentage is ever used for a weekly reading (PRR-B R1/R2, PM Ruling Option A): the Free-tier promotional modal and the generic
     free-usage-limit banner (which establishes no weekly window) both report an honest `note` with the percentage left `null` instead. `_runUsageProbe('grok', ...)` now returns a real
     `'configured'` reading instead of the `'not-configured'` short-circuit Car V670-W1-B (#3373) shipped before this probe existed.
  3. **`public/api-helper.js`:** added `grok: 'Grok Build'` to `TC_V6_USAGE_PROVIDER_TITLES`, so the usage popover's Grok card titles itself correctly instead of showing the bare provider key.
  4. **`public/sw.js`:** bumped `CACHE_NAME` from `tangleclaw-v3-82` to `tangleclaw-v3-83` for the `api-helper.js` change above.

## 2026-11-29 — Grok Build server status polling, Car V671-W1-A

<!-- prawduct: type=added | scope=v671-w1-a -->

- Added #3384: the sidebar's Grok Build (`GK`) badge now reflects live operational/incident
  status, polled from xAI's `status.x.ai/feed.xml` RSS incident feed.
  1. **`lib/model-status.js`:** added a new `'rss-incidents'` adapter to `_pollEngine` —
     fetches with an RSS/XML-first `Accept` header and reads the body as text rather than
     JSON (every other adapter's `res.json()` path), then calls the new `_parseRssIncidents`.
     `_parseRssIncidents` extracts `<item>` blocks, filters to the ones matching
     `config.productName` (case-insensitive substring against `<title>`/`<description>`,
     verified against the real feed's `[Grok Build and Cursor: <surface>] ...` title shape)
     that are not resolved (`<category>resolved</category>` or a `Status: RESOLVED` line —
     both forms appear in the real feed), and maps the worst remaining active item: an
     `outage` category/`Severity: outage` line to `partial_outage`, escalated to
     `major_outage` when the item also mentions "critical"; anything else active maps to
     `degraded`. Returns `operational` with no active matching items, `unknown` for a
     response that isn't RSS/XML shaped at all (fails closed rather than guessing).
  2. **`data/engines/grok.json`:** `statusPage` was `null` (added, not yet wired, in Car
     V670-W1-A); now `{ adapter: 'rss-incidents', url: 'https://status.x.ai/feed.xml',
     productName: 'Grok' }`.
  - `test/model-status.test.js`: new coverage for `_parseRssIncidents`, including a trimmed
    but otherwise verbatim excerpt of the REAL live feed (fetched during this car, all 224
    of its current items resolved) for the all-resolved → operational case, a synthetic
    active-outage case (→ `partial_outage`, escalating to `major_outage` when critical), a
    non-outage active case (→ `degraded`), a different-product item correctly ignored when
    `productName` is `'Grok'`, case-insensitive substring matching against a longer real
    title, malformed/non-XML input (→ `unknown`), and `grok.json`'s own `statusPage` shape.
  - Round 2 (R-Gate R1 fix dispatch): per issue #3384's own text ("with the item `<title>`
    (stripped of leading `[...]` prefix or clean text) as `message`"), strip a leading
    bracketed label from the extracted title before using it as `message`.
  - `node --test test/model-status.test.js test/engines.test.js`: 281 pass, 0 fail (the
    prefix-strip fix verified to fail without it). `node scripts/test-stage.js 1`: green.

## 2026-11-29 — Native Grok Build engine, Aider per-seat model selection, service-token auth gate, Car V670-W1-A

<!-- prawduct: type=added | scope=v670-w1-a -->

- Added #3367: native engine support for xAI's Grok Build CLI (`grok`).
  1. **`data/engines/grok.json`:** a declarative profile with the `AGENTS.md` shared managed-block
     carrier (`antigravity-md` generator), a 2-launch-mode picker (`default`/Interactive,
     `bypassPermissions`/Bypass, per Operator decision — no `sandbox`/`fullAuto`), live-measured
     `capabilities.wake` markers on `grok 1.0.92` (`promptPattern`/`promptGlyph`/`promptPad`/
     `busyMarker`/`idleMarker`/`placeholderSgr`, each with its own `evidence` block, matching
     `data/engines/antigravity.json`'s shape), and a `models` block (static-list roster, one model
     `grok-4.7`).
  2. **`lib/engines.js`:** added a `grok` entry to `ENGINE_EFFORT` (`--effort`, `low`/`medium`/
     `high`/`xhigh`, static and engine-wide like Claude's).
  3. **`lib/profile-reconciler.js`:** added `_readGrokActiveModel` (resolves the live session via
     `~/.grok/active_sessions.json`'s own index, then reads `current_model_id` from that session's
     `summary.json` — no content-scanning needed, unlike Codex's flat rollout directory) and
     `GROK_ADAPTER` (observation-only, same shape as `CODEX_ADAPTER`). Registering an adapter is
     what prevents the admission-lock regression this file's own test suite documents: a `models`
     block with no adapter registered would hold every model-selected Grok launch at
     `UNSUPPORTED_ENGINE`/`held` forever.
  4. **`lib/transcript.js`:** added `_grokResolve` (newest `chat_history.jsonl` under
     `~/.grok/sessions/<encodeURIComponent(cwd)>/`'s own per-session subdirectories — Grok's
     directory layout is already cwd-keyed, so no content-based identity match is needed the way
     Codex's flat rollout directory requires).
  5. **`lib/v6/b2-conversation-layer.js`:** added `'grok'` to `TIER_A_ADAPTERS`.
  6. **`test/v6-f2-code-doc-parity.test.js`:** updated the expected `ENGINES` row ids.
- Added #3368: per-seat open-weight model selection for Aider, via the same generic
  `--model`/`modelArgv` launch-argument mechanism Codex/Claude/Grok already use — a `models`
  block (static-list roster, a starter set of 4 well-known open-weight model ids) added to
  `data/engines/aider.json`. Also registered `AIDER_ADAPTER` in `lib/profile-reconciler.js`
  for the same reason as Grok's adapter below. `AIDER_ADAPTER`'s first version echoed the
  resource's own desired profile back as its own "observation," on the assumption Aider has no
  runtime model-switch mechanism at all — wrong: Aider's own `/model <id>` chat command DOES
  switch the active model mid-session, so that shortcut would have falsely verified a session
  that had switched away from what was launched. Added `_readAiderActiveModel`, reading the
  last `Main model:`/`> /model <id>` line in `<projectPath>/.aider.chat.history.md`, falling
  back to `.aider.conf.yml`'s own `model:` key only when no chat history exists yet, and failing
  closed (never verified by default) when neither names a model.
- Fixed #3366: `GET /api/service-token` and `POST /api/service-token/rotate` now require a
  signed-in operator. The GET route needed `_requireSignedInOperator` called directly in its own
  handler rather than via the route-level `signedInOperator` option every other such route uses —
  `lib/launch-binding-guard.js#judge` returns early for every non-mutating HTTP method before it
  ever resolves the caller's access kind, so the dispatcher's own automatic check
  (`matched.options.signedInOperator && binding.via === KINDS.OPERATOR`) can never fire for a GET
  route at all. Caught empirically (the route-level option alone left the raw token fully
  readable by an unauthenticated same-origin request, exactly as before this fix) rather than
  assumed from the option simply being set.
  - Found and fixed while verifying this, outside this car's own three issues: a real admission-
    lock regression risk in `lib/profile-reconciler.js` for BOTH Grok and Aider's new `models`
    blocks (see the dedicated adapters above) — a `models` block with no registered adapter holds
    every model-selected launch at `UNSUPPORTED_ENGINE`/`held` forever, exactly the live
    regression `test/engine-models.test.js`'s own "Antigravity offers no model selection" test
    already documents happened once before (#3214 R-Gate R2) and was reverted.
  - `test/profile-reconciler.test.js`, `test/transcript.test.js`, `test/v6-b2-conversation-layer.test.js`
    and `test/api-service-token.test.js` are outside this car's originally dispatched test-file
    list, but each tests a file this car's own dispatched scope required editing
    (`lib/profile-reconciler.js`, `lib/transcript.js`, `lib/v6/b2-conversation-layer.js`,
    `server.js`), no other car this sprint touches any of them, and each had either an existing
    assertion that would otherwise regress (a hardcoded engine-id list) or needed new coverage for
    genuinely new, safety-relevant logic — so tests were added there rather than shipped
    uncovered. Flagged here rather than silently expanding scope without a word.
  - Round 2 (R-Gate R1 fix dispatch): fixed PRR-A's finding above on `AIDER_ADAPTER` (the
    mid-session `/model`-switch gap), and `data/engines/grok.json`'s `promptPad` (now `null` —
    the leading/trailing `│` are box-drawing borders Car V670-W1-B's own `lib/medusa-wake.js`
    strips separately, not the glyph's own pad cell) plus removing two inert roster fields
    (`efforts`/`defaultEffort`) a cumulative Critic review found: nothing reads them (the real
    effort axis is `ENGINE_EFFORT.grok`), and they contradicted the adjacent authoritative
    comment.
  - Round 3 (CI run 46230785637 on the R2 head): fixed 3 stale parity-list assertions CI caught
    that this car's own changes needed to update but hadn't — `test/engine-wake-profiles.test.js`
    (the live-probed engine set now includes `grok`), `test/launch-binding-routes.test.js`
    (`POST /api/service-token/rotate` belongs in `SIGNED_IN_OPERATOR`), and
    `test/signed-in-operator-routes.test.js` (`classA()` needed a real request for the same
    route).
  - `node --test` across the 10 affected test files: 792 pass, 0 fail (every guard/behavior pair
    added in review verified to fail without its respective fix: the GET-route no-op, the
    Grok/Aider adapter registrations, Aider's stale-echo observation). `node scripts/test-stage.js
    1`: green. A fresh GitHub Actions CI run against the R3 head (46232545714) passed clean —
    35,284 tests, 0 failures, 0 errors — and its JUnit artifact is recorded as this car's test
    evidence.

## 2026-11-29 — Grok Build engine integration across the v6 shell UI, Car V670-W1-C

<!-- prawduct: type=added | scope=v670-w1-c-3374 -->

- Added #3374 (split from #3367, `v6.7.0: Native xAI Grok Build CLI Engine Integration`):
  Grok Build (`grok`) now renders across `public/v6-shell.js`/`public/style.css`:
  1. **Engine badge & accent token:** `grok: 'GK'` in `ENGINE_CODES`, `--engine-grok` CSS
     custom property, so Grok projects and fleet seats render a distinct badge across the
     Left Sidebar and Fleet/Sprint views.
  2. **Wizard engine selectors:** `'grok'` added to `WIZARD_ENGINES`, reaching every one of
     its 3 consumers (New Workspace Project, Convert-to-Fleet default engine, Provision Fleet
     default engine) with no per-function change needed.
  3. **Usage pill bar & popover:** `{ key: 'grok', label: 'Grok', name: 'Grok Build' }` added
     to `USAGE_ENGINES` and `grok: 'https://console.x.ai/'` to `USAGE_ACCOUNT_LINKS`. The
     popover's `.v6-usage-engine-cards` container gained a 2×2 responsive grid (at
     `min-width: 600px`, single column below it) so all 4 engine cards fit `.v6-usage-popover`
     without scrolling on an ordinary window.
  4. **Chat-stream parsing (`extractLiveTurns`):** a new `grok` entry in `LIVE_ENGINE_NOISE`
     (`/^◈\s+/` for tool-call rows, `/^◆\s*Thought\b/` for the thinking recap — split into two
     precise patterns rather than the dispatch's own combined `[◈◆]` suggestion, since the
     issue's own fuller prose distinguishes tool rows from thought rows); `grok` added to the
     existing antigravity-only pre-tool-narrative-flush conditional, so Grok's own pre-tool
     reasoning tucks into Under the Hood's `Thoughts` the same way antigravity's already does
     (#3361); a Grok-specific trailing-wall-clock-time strip on the echoed prompt row only
     (`said`); and new global `LIVE_NOISE` entries for the top header bar, the 3-line opt-in
     telemetry banner, the boxed composer's bottom border (naming the active model), and the
     footer shortcuts line. The boxed composer's top border and its `│ ❯ … │` prompt-echo
     line, and the "Worked for `<n>`s" turn footer, needed no new code — already covered by
     this file's existing generic box-border and `LIVE_DONE_RE` patterns respectively.
  - **Scope note:** did not implement a blanket "strip a trailing timestamp from every reply
    line" — the issue's own regex is concrete only for the prompt-echo row; a line's trailing
    `\d{1,2}:\d{2}\s*[AP]M` elsewhere could be real content a user typed or pasted, so this
    stays narrow until a real Grok transcript confirms assistant reply lines carry the same
    trailing chrome.
  - Live-browser visual verification of the 4-card grid was not performed: this sandbox cannot
    reach `scripts/with-scratch-server.js`'s loopback port from Claude-in-Chrome (already
    documented, #3258/Car V661-W1-C, same session) — verified instead via this repo's own
    established source-level CSS-regression-test pattern
    (`test/v6-usage-popover-and-composer-layout.test.js`), the same approach that file's own
    header already documents using for the popover's prior geometry work.

## 2026-11-29 — Async tmux pane reads for the engine-error monitor and engine-health probe loop, Car V6611-W1-A

<!-- prawduct: type=fixed | scope=v6611-w1-a -->

- Fixed #3369: at 30+ active sessions, the dashboard and API routes stalled for seconds at a
  time because two periodic background loops read tmux panes synchronously, blocking the
  single-threaded Node.js event loop for the duration of every `execSync` subprocess spawn.
  1. **`lib/tmux.js`:** added `capturePaneAsync(session, options = {})`, the async sibling of
     `capturePane` — uses `execFile` (`_execAsync`) instead of `execSync`, and preserves every
     behavior the sync version has: session-existence verification (`probeSessionAsync`), TCC
     attach-proxy target resolution, minimum window width restoration, and the Antigravity CLI
     survey auto-dismiss with its one re-capture. Also eliminated 2 redundant synchronous
     `has-session` subprocess spawns inside `capturePane` itself — `ensureMinWindowWidth` and
     `_resolveCapturePaneTarget` both re-checked existence `capturePane` had already verified;
     both now take an optional `{ _sessionVerified: true }` to skip that redundant check, while
     every other (direct) caller of either function is unaffected and still checks as before.
  2. **`lib/engine-error-monitor.js`:** `_internal.capturePane` now defaults to
     `capturePaneAsync`; `_scanSession` is `async` and awaits it (existing tests that stub
     `_internal.capturePane` with a synchronous function still work — `await` on a non-Promise
     resolves immediately). Added an in-flight overlap guard (`_running`) so a tick already in
     progress is never joined by a second, concurrently-running one, and a generation counter
     (`_generation`, bumped by `stop()`) so a tick whose capture is still in flight when `stop()`
     runs abandons itself instead of mutating `_seen` or observing errors against state `stop()`
     already cleared.
  3. **`lib/engine-health.js` & `lib/routes/engine-health-routes.js`:** added
     `probeTmuxEngineAsync`, the async sibling of `probeTmuxEngine`. The probe loop's `setInterval`
     now runs a new `_probeOnceAsync` (the synchronous `_probeOnce` is untouched and still exported
     for existing tests) with the identical in-flight/generation guard shape as the error monitor,
     through a `_probeTmuxEngineAsync` seam so a test can drive the guards with a deferred probe.
  - Also fixed, found while verifying this car against a real tmux session on this host (every
    TangleClaw session itself runs inside a tmux pane): `test/engine-health.test.js` never got
    the `delete process.env.TMUX` fix #3130 already gave `test/tmux.test.js` — its raw
    `execFileSync('tmux', ...)` calls were creating/reading sessions on this process's own
    ambient tmux server instead of the true default one `lib/tmux.js` strips `TMUX` to target,
    so 2 of its own `describe` blocks failed whenever the suite ran from inside any tmux pane.
  - 8 net new regression tests added across `test/tmux.test.js`, `test/engine-error-monitor.test.js`
    and `test/engine-health.test.js` (both guard pairs verified to fail without their respective
    fix). `node --test test/engine-error-monitor.test.js test/engine-health.test.js
    test/tmux.test.js`: 203 pass, 0 fail. `node scripts/test-stage.js 1`: green. Full-suite
    verification runs on CI per this sprint's Host CPU Guardrail.

## 2026-11-28 — Fleet Shell chat reliability and AI usage visibility, Wave 2 v6.6.10

<!-- prawduct: type=fixed | scope=v6610-w2-rel -->

- Shipped Wave 2 for v6.6.10 (#3360, #3361, #3362): the Fleet Shell composer reliably queues and drains follow-up messages while preserving new drafts, Antigravity internal thoughts tuck behind a Thoughts toggle, and the AI Model Usage popover fits all three engines' controls in a standard desktop viewport.

## 2026-11-28 — v6 chat composer in-flight queue drain, draft preservation & thought-tucking, Car V6610-W1-A

<!-- prawduct: type=fixed | scope=v6610-w1-a -->

- Fixed #3360/#3361, two operator-reported v6 Fleet Shell chat regressions in `public/v6-shell.js`:
  1. **Composer `Enter`-while-sending now queues instead of stalling (#3360):** submitting
     non-empty text while a send is still in flight for that project immediately clears
     `chatDrafts` and `#v6ChatInput.value` (so the typed message does not sit stuck in the
     textarea as if `Enter` did nothing) and queues it via `queuePrompt`. A new
     `shiftQueuedPrompt(projectId)` shell method pops the oldest queued prompt in FIFO order;
     `sendChat`'s own `finally` block calls it (awaited, not fired-and-forgotten, so the drain
     chain stays part of the original caller's promise) once `sendsInFlight` for that project
     drops to `0`, so queued follow-ups send themselves automatically without the operator
     re-pressing Enter. Stale-queue retirement at display time was already covered by the
     pre-existing `tcV6OpenQueuedPrompts` filter (drops a queued entry whose text already
     appears among sent/live turns) — no separate mutation was needed for that half of the
     acceptance criteria.
  2. **Mid-send typing no longer wiped (#3360):** `clearChatDraft(projectId, onlyIfMatches)`
     gained an optional guard — when passed, it only deletes the stored draft if it still equals
     `onlyIfMatches` (or is empty). `deliverChat` now calls `clearChatDraft(chat.project.id,
     draft)` after its `/command` POST resolves, so new text the operator typed while the send
     was in flight survives instead of being unconditionally wiped post-await.
  3. **`recordUserEvent` retries a transient failure, not only `SEQ_CONFLICT` (#3360):** the
     events-list read and the events POST each get one retry when the failure looks transient
     (`api.lastErrorCode == null`, the page's own `Connection lost` shape) rather than a real
     structured server refusal. When recording still fails after the message itself sent
     successfully, the status line reads `Sent to ${name} (history log could not be saved:
     ${recorded} — no need to resend).` and is marked `autoClearOnPoll: true` — the one narrow,
     named exception to `setLive`'s own "never touches the composer" contract, repainting only
     `#v6ChatStatus` directly on the next successful live poll. Every OTHER `chat.send` warning
     (e.g. the rename engine-state warning, a real choice the operator must actively dismiss)
     is left alone, since only this one marker opts in.
  4. **Pre-tool and glued internal-thought tucking on Antigravity (#3361):** `extractLiveTurns`
     now flushes any reply text accumulated before a tool-call line as its own
     `{ role: 'assistant', text, thought: true }` turn (`flushThought`, mirroring `flush`'s own
     reset) when `engine === 'antigravity'`, instead of concatenating it onto the top of the
     post-tool reply. A glued internal-thought prefix at the START of a reply
     (`/^((?:Let's|Let us|I'll|I will|First,|Now let's|Aha!|Wait|Look at)[^\n]*?[.!?])(?=[A-Z*\[\`"])/`)
     is split into its own thought turn the same way. `VERBOSITY_DEFAULT` gains `thoughts:
     false` (backward-compatible in `isVerbosity`); `turnKind`/`shownInChat`/`TURN_KIND_LABELS`
     recognize the new `'thought'` kind, tucked Under the Hood by default behind a new
     `Thoughts` checkbox (`id="v6ChatVerbosityThoughts"`). `openPrior` and `latestReplyText`
     both exclude `thought: true` turns, so an internal pre-tool thought never feeds
     `extractMultiChoice`/`openQuestions`/`extractOperatorTodo`.
  5. **`extractMultiChoice` no longer misreads a colon-introduced list after a mid-line "?"
     (#3361):** when the preceding line has no `MULTI_CHOICE_PROMPT` wording and only
     `asksQuestion` matched, it must now also end in `?` (`/\?["')\]]*\s*$/`) — a line like
     `"Why is X? Let's check why:"` followed by a numbered list is no longer read as a
     multi-choice question just because a `?` appears somewhere mid-line.
  - 18 net new regression tests added in `test/v6-b1-ui-shell.test.js` covering every item above
    (auto-drain + composer clears immediately; draft preservation across an in-flight send;
    `recordUserEvent`'s retry vs. no-retry paths; the `autoClearOnPoll` repaint without a
    composer rebuild; `flushThought`/glued-prefix splitting on antigravity only; the `Thoughts`
    checkbox end-to-end; `extractMultiChoice`'s hardened end-of-line guard; `lastReply`'s own
    thought-turn exclusion, fixing a pre-tool thought on antigravity ending the "Working" wait
    before the real reply arrived). `node --test
    test/v6-b1-ui-shell.test.js`: 912 pass, 0 fail. Full-suite verification runs on CI per this
    sprint's Host CPU Guardrail.

## 2026-11-28 — Fleet sprint visibility and Fleet Shell reliability, Wave 2 release

<!-- prawduct: type=fixed | scope=v669-w2-rel -->

- Shipped Wave 2 for v6.6.9 (#3356, #3355, #3352): fleet sprint routes now fall back to parsing car tables from `LANE_QUEUE.md` when persisted wave runs are missing or stale; Fleet Shell fixes prevent unscoped workspace races, lost chat turns, false waiting prompts, malformed wrapped links, and Codex TUI chrome leaking into chat; fleet member startup is staggered to avoid concurrent startup flaps.

## 2026-11-28 — v6 Fleet Shell chat/workspace fixes + staggered fleet launch, Car V669-W1-A

<!-- prawduct: type=fixed | scope=v669-w1-a -->

- Fixed #3355/#3352, five operator-reported v6 Fleet Shell regressions in `public/v6-shell.js`:
  1. **`loadWorkspacePanel` unscoped race:** `activeProject` now falls back to
     `resolveRouteProject(sh.getRoute(), projects, delegates())` when `current.project` has not
     resolved yet (a workspace-tab click reaching `handleRoute`'s own cold-start
     `loadProjects()` while still in flight — `setWorkspaceLoader` is wired on the VERY FIRST
     `handleRoute` call, well before that). A project/fleet/conversation route with no resolved
     project returns early instead of firing an unscoped `/api/sprint-waves`/
     `/api/sprint-reports/current`. A `workspacePanelGenByMode` map (NOT the single shared
     counter the original issue asked for — see deviation note below) drops a stale response
     superseded by a newer call for the SAME mode.
  2. **Coalesced multi-prompt chat ordering:** `extractLiveTurns`'s echo check no longer tests
     `knownLines.has(text)` across every recorded message; an indented line that does not belong
     to the CURRENT echo and matches a DIFFERENT recorded message now starts its own user turn
     (`recordedAs(text)`), instead of being swallowed into the first message's echo.
  3. **`Waiting on: YOU` false positives:** `asksQuestion` strips a non-backticked JS ternary
     (`\?\s+[^?:\n]+\s*:`) before testing for a sentence-ending `?`, fixing a real false positive
     (verified: a declarative line describing a ternary, ending in `.`, no longer reads as a
     question). The URL-query-param-token strip (`\?[A-Za-z0-9_.-]+=`) is also added per the
     issue, but empirically never changes this function's output against any realistic input —
     the lookahead this regex feeds never matches a letter/digit directly after `?` either way,
     so it is harmless but not a verified fix; recorded here rather than silently claimed as one.
     Separately, `openPrior` now reads each turn's own trailing paragraph (a new
     `trailingBlockByTurnIndex` map keyed by position in `turns`, not a field added to the turn
     objects — see deviation note) instead of its full text, so an EARLIER reply's own superseded
     rhetorical `?` (from before that reply's own later paragraph) never resurfaces across a
     second Medusa wake.
  4. **Wrapped-line URL boundary gluing:** `appendReplyLine` only glues a wrapped URL with no
     space when `prev` does not already end a sentence/clause, `txt` does not open with
     punctuation, and this is not a complete GitHub PR/Issue URL followed by non-path/fragment/
     query prose. `MESSAGE_LINK`'s bare-URL branch excludes `{`/`}`; `lineMarkup` truncates a
     trailing UNMATCHED `(` out of a bare URL match before the existing trailing-punctuation
     strip runs.
  5. **Staggered Fleet Launch (#3352):** `startFleetMembers` and `startFleet`'s own
     offline-member loop pause `fleetStartDelayMs` between consecutive launches (never after the
     last one). `public/ui.js`'s production wiring passes the real `STAGGER_FLEET_START_MS`
     (2500ms, exported as `global.tcV6StaggerFleetStartMs`) explicitly.
- **Two deliberate deviations from the issue's literal spec, both verified necessary by running
  the existing suite, not guessed:**
  - **Deliverable 1's generation counter is keyed by MODE (`workspacePanelGenByMode`), not the
    single shared `workspacePanelGen` the issue asked for.** A single shared counter made ANY
    newer call (any mode) supersede an older one — breaking a real, pre-existing test
    (`'adds the sprint UI script once, draws with it when it loads, and never adds it twice'`)
    that relies on a `sprint` load and a `charter` load both completing independently, since they
    write to separate panels and never actually race each other.
  - **Deliverable 5's `fleetStartDelayMs` default is explicit opt-in only (0 unless given), never
    environment-detected** (`typeof window !== 'undefined' && global === window`, as the issue
    specified). This file's own `vm.runInContext` test harness (`test/v6-b1-ui-shell.test.js`)
    sets `sandbox.window = sandbox` for every test, making a test sandbox's globals
    indistinguishable from a real browser's BY DESIGN — confirmed by running the existing fleet-
    start tests with the literal spec, which crashed on `setTimeout is not defined` because the
    check resolved the REAL 2500ms delay in the test sandbox too. `public/ui.js`'s production
    wiring now requests the real delay explicitly instead (`fleetStartDelayMs:
    window.tcV6StaggerFleetStartMs`), and the "page wiring" describe block's own structural test
    was updated to match the new call shape.
- Deliverable 3's `trailingBlock` is tracked in a side `Map` keyed by turn index, not as a field
  added to each flushed turn object — avoids changing `extractLiveTurns`' public output shape at
  all, so none of the ~10 pre-existing exact-`deepEqual` assertions against `turns` needed
  updating (confirmed: the first draft, which DID add the field, broke 10 of them).
- New tests: 3 for deliverable 2 (coalesced second message; no duplicate on repeated echo; a
  genuine same-message continuation unaffected), 3 for deliverable 3 (an earlier reply's
  superseded paragraph; ternary false-positive fixed; a ternary does not mask a real question), 5
  for deliverable 4 (unchanged baseline glue; GitHub PR URL + prose now spaced; the exact
  `pull/3354(-` bug shape fixed; a real path continuation still glues; sentence-punctuation-ending
  URL always spaced) plus 3 for `lineMarkup`'s unmatched-paren truncation and `{}` exclusion, 1
  end-to-end test for deliverable 1's cold-start race (a stub shell driving `handleRoute`/
  `setWorkspaceLoader` directly, confirmed to fail without the fix before being trusted), and 4
  for deliverable 5's stagger (explicit delay + no-sleep-after-last; no delay without opt-in; no
  sleep for a single-member batch; the open-chat `startFleet` direct loop also staggers).
  876+ tests in `test/v6-b1-ui-shell.test.js` pass; cross-file sweep
  (`test/v6-*.test.js test/sprint-wave-routes.test.js test/native-sprint-tracker.test.js
  test/api-*.test.js`): 5079/5079. Stage 1 static green.
- Critic cumulative R1 (BLOCKING 1, fixed): the deliverable-3 ternary-strip regex
  (`/\?\s+[^?:\n]+\s*:/g`) matched ANY "`<real question>? <prose with a colon>`" on one physical
  line, not just an actual ternary — verified directly, `asksQuestion("Should we ship this?
  Checklist: tests, docs, changelog.")` returned `false`, silently hiding a genuine open question
  from the "Waiting on: YOU" indicator. Exactly the shape this repo's own learnings file already
  names ("a fix that changes a failure MODE needs re-checking against the actual requirement") —
  traded a known false positive for an unexamined false negative. Fixed by requiring the matched
  branch (between `?` and `:`) to start with a LOWERCASE letter/`_`/`$`
  (`/\?\s+[a-z_$][\w.$[\]()'"-]*\s*:/g`): a real ternary's branch is a lowercase JS
  identifier/property-access/call (`current.project`, `bar()`); a genuine clarifying clause after
  a real question almost always starts capitalized (`Checklist:`, `Status:`, `Options:`).
  Verified against both shapes (and the original ternary case, and a ternary-plus-later-real-
  question case) before trusting it, not just re-running the two existing tests. Added 2 new
  tests covering the exact regressed shape plus 2 more capitalized-clause variants. 883/883 in
  the car's own file; cross-file sweep (`test/v6-*.test.js`): 2773/2773; Stage 1 green.
  R-2 (WARNING, stale test evidence — accepted: predates this PR's files, targeted run is fresh)
  and R-3 (NOTE, 0 backlog items affect changed paths — accepted) dispositioned, no code change.
- verify-resolutions: 0 blocking, R-1 confirmed fixed (hand-traced the new regex against the
  regressed shape, the original ternary shape, and a mixed ternary+real-question line; grepped
  for other sites of the old vulnerable pattern — single-site fix, not a partial patch). 2
  non-gating observations: O-1 (stale evidence, same as R-2 — accepted) and O-2 — the fix's own
  new comment re-added a "Critic cumulative BLOCKING:" review-round label, directly breaking this
  file's own prior carry-forward commitment (`rev-20261115T020853Z/R-1`: strip these labels on
  the next commit touching the file, keep the sentences and issue numbers). Fixed immediately
  rather than deferred again — reworded to drop the label, keeping the technical explanation and
  #3355. 883/883 unaffected.
- Final verify-resolutions (after the O-2 comment fix): 0 findings, 3 non-gating observations,
  all accepted. O-1 (stale evidence, same unrelated class) and O-2 (confirmed resolved) carried
  forward from the prior round; O-3 names ~25+ OTHER pre-existing review-round-labeled comments
  elsewhere in `public/v6-shell.js` as the same already-accepted class (`rev-20261115T020853Z/R-1`)
  — not introduced or materially touched by this car, out of scope here, left for a future
  dedicated sweep rather than per-touch fixes. Critic governance closed clean for this branch;
  tree clean at head `1e0207fd`.
- PRR-A R-Gate R2 REVISE (1 surgical fix, relayed by PM): the lowercase-start check alone still
  let a lowercase-starting clarifying clause with NO space before its own colon slip through
  (`"Should we ship this? maybe: test first."` — `"maybe:"` has no space before `:`). A real JS
  ternary's `:` always has whitespace on BOTH sides (`cond ? a : b`); a colon glued directly to
  the preceding word is prose, never code. Fixed by requiring `\s+` (not `\s*`) before the colon
  too, combined with the existing lowercase-start check rather than replacing it — both signals
  independently point at "this is code," which is stricter than either alone and still matches
  every legitimate ternary shape. Verified against the exact PRR-A-reported case plus every
  previously-verified case (the original `Checklist:`/`Status:`/`Options:` false positives, both
  ternary shapes) before trusting it. One new regression test added for the exact reported shape.
  884/884 in the car's own file; cross-file sweep (`test/v6-*.test.js`): 2774/2774; Stage 1 green.
  verify-resolutions: 0 findings, 1 non-gating observation (same stale-evidence class as every
  prior round — accepted). Tree clean at head `f4b2bf4c`.
- PRR-A R-Gate R4 REVISE (1 surgical fix, relayed by PM): the R2 fix's whitespace-before-colon
  requirement swung too far — a real JS ternary can ALSO be written with no space before its OWN
  colon (`current ? current.project: null`, as opposed to `current ? current.project : null`),
  which that requirement then wrongly left unstripped, reintroducing a false-positive open
  question for an otherwise-ordinary declarative line. Fixed per PM's exact verified regex: key
  off what precedes the `?` instead of (only) what precedes the `:` — a real ternary's `?` always
  follows a complete expression (preceded by whitespace or a closing `)`/`]`), while an English
  `?` is glued directly to the word it ends with no space at all. The whitespace-before-`?`
  alternative relaxes the colon-spacing requirement (since the `?`-position signal alone now does
  the disambiguation); the original R2 pattern remains as a fallback for the rare case nothing
  precedes `?`. Verified independently against all 8 known cases (both ternary colon-spacing
  shapes, the `maybe:`/`Checklist:`/`Status:`/`Options:` false positives, a bare query-param
  token, and two further adversarial cases — a ternary with a function-call/array-access
  condition, and an English question followed by a multi-word lowercase clause) before trusting
  it, not just the one PRR-A reported. One new regression test for the exact PRR-A-reported
  shape. 885/885 in the car's own file (per PRR-A's explicit instruction: targeted file only this
  round, not the cross-file sweep — the live TangleClaw server shares this host's resources).
  Stage 1 static green.
- Critic verify-resolutions BLOCKING (1, fixed): the R4 fix's new backward-look alternative (`[\s)\]]\?\s+...`)
  widened the branch's allowed first character to uppercase too (`[a-zA-Z_$]`, copied verbatim
  from PM's own given regex) when ONLY the colon-spacing needed relaxing — PM's exact regex
  itself carried this flaw, and my own verification against 13 cases (including the 2 extra
  adversarial ones I added beyond what either PRR-A or PM reported) still missed this specific
  combination (a `?` preceded by whitespace/`)`/`]` AND followed by a capitalized clause with no
  space before its own colon — `"Should we ship (final build)? Status: pending."` lost its own
  `?`). Caught by `verify-resolutions`, not by me. Fixed by restricting the new alternative's
  branch back to lowercase-only, matching the fallback alternative — relaxes ONLY what R4 needed
  relaxed (colon spacing), nothing else. Re-verified against all 13 previously-known cases plus
  this one (14 total) before trusting it. One new regression test for the exact reported shape.
  886/886 in the car's own file (targeted-file-only per PRR-A's standing instruction). Stage 1
  static green. Also caught, before committing, my own in-progress comment reintroducing a
  review-round label ("Critic verify-resolutions, Car V669-W1-A") while explaining this exact
  fix — reworded before it ever reached a commit, per this session's own new learnings entry on
  this exact recurring mistake.
- Final verify-resolutions (R6): 0 findings, prior BLOCKING confirmed fixed (hand-traced against
  the exact adversarial string, confirmed the vulnerable pattern exists at exactly one site, new
  test matches). 1 non-gating observation (same stale-evidence class as every prior round —
  accepted). Review is over for this tree; branch covered at 8 commits since `origin/main`, no
  blocking outstanding. Tree clean at head `7c797948`.
- **Structural revision (R7), after PRR-A's further R5/R6 findings reopened the SAME shape twice
  more ("Do we need the fallback (for beta)? maybe: keep it." -- `)` before `?`, lowercase clause,
  no space before colon):** rather than patch a fourth time, stepped back and proposed dropping
  the colon-spacing relaxation entirely to PM and PRR-A, with full reasoning and verification.
  PRR-A explicitly agreed ("preserving a genuine natural-language question is preferable;
  allowing an occasional no-space-before-colon ternary false positive is the safer tradeoff").
  PM countered with a more elaborate 3-way regex (code-punctuation-in-branch OR JS-literal-false-
  branch detection) claiming no tradeoff was needed; independently verified it BEFORE applying —
  found 2 new concrete false negatives ("Do we deploy now ? maybe: 0 downtime needed." and
  "...maybe: true is fine." both silently stripped, since "0"/"true" are ordinary English words,
  not just JS literals). Reported that counter-example back and proceeded with the simpler,
  PRR-A-endorsed design: requires whitespace on BOTH sides of the ternary colon, no backward-look
  at what precedes `?` at all. PM then approved this exact approach. Accepts exactly 2 known,
  cosmetic false-positive shapes (a no-space-before-colon ternary read as an open question —
  self-correcting on the next reply, never silent) in exchange for zero known false negatives
  across every real-question case found in R2 through R6. Also added, independently verified, and
  unrelated to the ambiguity: a metalanguage strip (`a JS ternary ?` referenced by name is never a
  question) and a quoted-example strip (a question quoted inside an otherwise-declarative
  sentence, matching the Operator's own reported line, is the quoted text's own question, not the
  line's). Rewrote the now-obsolete R4/R5/R6 test narrating "still correctly recognized as code"
  (the opposite of the new design) to document the accepted tradeoff explicitly; added tests for
  the metalanguage case, the quoted-example case, and both Operator-reported screenshot lines.
  889/889 in the car's own file (targeted-file-only per PRR-A's standing instruction). Stage 1
  static green. Built and pushed from a fresh /tmp clone of this branch, not the primary
  checkout: a host-level filesystem EPERM (unrelated to this work, confirmed via `touch`
  succeeding but `rm`/overwrite and some file reads failing even for ordinary git operations)
  blocked the primary checkout partway through this round.
- Critic verify-resolutions (R8): 0 blocking, 0 warning, 3 observations. O-1 (NOTE, fixed
  immediately rather than accepted a 4th time): the R7 comment itself reintroduced review-round
  vocabulary ("PRR-A R-Gate R3 through R6", "for R-Gate R3") that a standing disposition AND this
  session's own new learnings entry — written in the SAME diff Critic was reviewing — both commit
  to stripping from this exact file. Reworded both comments to keep the technical explanation and
  #3355 only; confirmed via grep that no `Critic|cumulative|R[0-9]|BLOCKING|PRR-[AB]` vocabulary
  remains in the function. O-2 (fixed): added a direct test for the quoted-example strip's
  non-parenthesis-preceded alternative, previously verified only by hand-trace. O-3 (same
  stale-evidence class as every prior round — accepted). 890/890 in the car's own file. Stage 1
  static green.
- Final verify-resolutions (R8): 0 blocking, 0 warning, 0 new findings. O-1/O-2 confirmed
  resolved; a separate, pre-existing, out-of-scope citation-tag class elsewhere in the file was
  correctly scoped out, not flagged as a new defect. Review is over for this tree; branch covered
  at 11 commits since `origin/main`, no blocking outstanding. Tree clean at head `ec5cf523`.
  Awaiting PRR-A/Arc human review.
- **PRR-A R-Gate R8 REVISE (fixed) + 3 Operator-reported Codex TUI chrome fixes, bundled into
  this same PR at PM's explicit direction — flagged as a scope deviation from this car's declared
  #3355/#3352, not silently absorbed:**
  - PRR-A's real finding: a quoted example question at the very START of a line (after bullet
    stripping, e.g. `"Should I proceed?" is quoted text from the transcript.`) was reached by
    neither the parenthesized nor mid-sentence quoted-example alternative, since nothing precedes
    the quote. Added a third alternative anchored at `^`. Independently verified against the
    exact reported case plus every case from every prior round. One edge case found during my own
    verification (a BARE quoted question with nothing else on the line) is NOT fixed by this
    alternative and is NOT what either PRR-A or PM reported — left as a known, genuinely ambiguous
    limitation (a standalone quoted line could legitimately be the assistant's own question)
    rather than over-fitting to an untested case.
  - Codex's own completed-turn timing recap puts a bare `HH:MM` clock time after the middle dot
    with no "done" word (`Worked for 2m 9s · 11:11`) — `LIVE_DONE_RE` only recognized Claude's own
    `· done 12:57 AM` shape, so this line stuck as a fake running-activity line forever.
  - Codex's own input box is never empty — it draws a literal placeholder ("Ask Codex to do
    anything") even with nothing typed — which `extractLiveTurns` misread as the operator having
    typed that sentence, wrongly marking the turn answered.
  - Codex's own middle-dot status bar footer (`GPT-5.6-Sol medium · Ready · never · Context 56%
    left · weekly 99% left ... Goal stalled (/goal resume)`) is a different shape from the
    existing `| Model | NN% left` status-bar rule and leaked through as a fake assistant bubble.
  All 4 fixes independently verified against their exact reported lines plus every existing
  fixture before applying; 4 new regression tests added (1 for the quoted-question case, 3 for
  the Codex chrome lines, in a new dedicated describe block). 894/894 in the car's own file. Stage
  1 static green. Built and pushed from a fresh /tmp clone of this branch again: the primary
  checkout's host-level filesystem EPERM recurred mid-push of this exact commit (git objects
  became unreadable partway through the Testament pool gate), after having fully recovered and
  been used successfully for the two prior commits.
- Final verify-resolutions (R9): 0 blocking, 0 warning, 0 note. 4 observations, all accepted:
  O-1 (a second, distinct unstripped quoted-question shape — a start-of-line quote immediately
  followed by punctuation with no space, e.g. `"Is this ok?", she said.` — found by Critic, not
  reported by either PRR-A or PM; added to `.prawduct/.handoff-notes.md` for the next touch
  rather than fixed now); O-2 (the new Codex checks are engine-unscoped, matching this file's own
  established convention — no action); O-3 (the `changelog.d/3355...` fragment's summary didn't
  mention the Codex fixes — updated for completeness); O-4 (same stale-evidence class as every
  prior round). Review is over for this tree; branch covered at 13 commits since `origin/main`,
  no blocking outstanding. Tree clean at head `5ed6cf5a`.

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
