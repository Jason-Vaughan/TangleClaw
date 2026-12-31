# `tc` Command Reference

`tc` is the command a session uses to talk to TangleClaw from inside its own terminal: who it is, what the rest of the fleet is doing, its mail, its launch context, and the state it reports.

**Applies to:** the TangleClaw version this page came with. Other versions may have a different roster; on any install, `tc --help` is the authority.

**If this page and your install disagree, your install is right.** `tc --help` prints the roster of the version you are running. Stop and use its help and error output until this page is corrected.

## Fast help

| Command | What it does |
| --- | --- |
| `tc help --json` | Prints the whole verb roster as a stable, machine-readable manifest: id, usage and summary per verb, and syntax, purpose, authority and exit codes per subcommand. For an agent to read instead of the prose. |
| `tc help search <query> [--topic <slug>] [--audience human\|nhe]` | Search live help. Quote a multiword query (up to 256 characters). The default audience is `human`. Use `nhe` for agent documentation. Cite the returned sections. |
| `tc help topics` | List available topics with their slugs. |
| `tc help topic <slug>` | Read one topic as Markdown and cited sections. Use a slug from the list. |
| `tc help setting <key> [--project <id>]` | Read registry metadata and any permitted values and provenance. Supply a positive decimal project ID for project values. A project session can name only its own project. Admin-PM can name any project. |

The four live reads use the current launch and print the server's JSON, including version and fallback information when provided. For example, try `tc help search "session rules"` or `tc help setting theme`. Omitting the project ID leaves project entries at metadata and any published defaults. The server redacts secrets and omits internal values. For a refusal, check the code on stderr and the nonzero exit status.

The forms of help:

- `tc --help` or `tc -h` prints the roster and exits 0. `tc` with no verb prints the same roster as a usage error and exits 1.
- `tc --help --json` or `tc -h --json` prints the same JSON as `tc help --json`.
- `tc <verb> --help` or `tc <verb> -h` prints that verb's usage and summary and exits 0, for every verb. It is always text, also with `--json` after it.
- `tc chunk-boundary <step> --help` or `tc chunk-boundary <step> -h` prints the usage of that one step. No other verb has help for a single subcommand.

All of these but the last, and `tc` with no verb, answer before reading the environment, so they work anywhere. Every verb depends on the identity and API variables TangleClaw exports into every session it launches (`TANGLECLAW_API`, `TANGLECLAW_PROJECT_ID`, `TANGLECLAW_LAUNCH_ID` and others), and `tc` deliberately does not guess those values when run outside a session TangleClaw launched. It is normally on `PATH` in a launched pane.

## Command families at a glance

This page lists every top-level verb `tc --help` shows, including the restricted ones. The tables below say what each command does. `queue`, `check`, `usage`, `launch`, `model`, `decision`, `merge-gate` and `roadmap` are left out of the verb list a launched session is primed with, and so is `candidate` unless the operator has the bridge on and has told every session about candidates; `tc --help` lists all of them either way.

| Family | Purpose |
| --- | --- |
| `help` | Print the offline roster or query live help and settings. |
| `whoami`, `capabilities` | Identify this session and its permitted capabilities. |
| `sessions`, `freshness` | Inspect the fleet and its checkout or launch-isolation state. |
| `message` | Exchange and account for switchboard messages. |
| `control` | Inspect or, with authority, change durable HOLD/STOP state. |
| `chunk-boundary` | Record a completed chunk, govern the clear after it, and ask whether the next chunk may be dispatched. |
| `start` | Read and attest launch context; re-read it after a clear. |
| `workload` | Report this session's work and clearance state. |
| `decision` | Record, read and answer a durable interactive decision this lane is blocked on. |
| `rotation`, `finalize`, `handoff` | Govern coordinator context rotation, session retirement, and explicit stale-handoff recovery. |
| `wrap` | Start a project's session wrap with its default answers. |
| `fleet` | Fleet Coordinator authority, provisioning of a fleet's sessions, and the lifecycle policy. |
| `capture` | Read the last lines of a session's pane. |
| `kaizen` | Record and read Observer findings and friction pings. |
| `launch` | Thread-bound canonical relaunch of ANOTHER project's session (continuity companion), with a read-only authorization/readiness check. |
| `branch` | Check whether a branch can be retired safely. |
| `queue`, `check` | Use the merge queue, and watch a named check on an exact commit. |
| `merge-gate` | Issue, acknowledge, override, list and evaluate durable merge holds, and publish the GitHub status-check projection. |
| `roadmap` | Local train-admission and incremental roadmap-sync checks, for PM dispatch preflight and the external roadmap-board generator. |
| `candidate` | Submit a verified notice candidate to the Admin-PM. |
| `bridge` | Let the authorized Admin-PM route operator messages and decide notice candidates. |
| `ports`, `docs`, `rules`, `learnings` | Discover leases and project context. |
| `usage` | Multi-provider usage & quota window telemetry, and an operator's calibration of it. |
| `model` | A governed model/engine switch for a live session. |

## The launch commands most people need

| Situation | Command | Meaning |
| --- | --- | --- |
| A newly launched session has not completed onboarding | `tc start next` | Read the next launch step. Follow the acknowledgement command printed by each step, then complete the READY attestation printed by the sequence. |
| A launch step has multiple pages | `tc start next --page <n>` | Read a specific zero-based page of the current step before acknowledging it. |
| Check whether launch onboarding is complete | `tc start status` | Show the launch cursor, acknowledgements and READY state. |
| The same already-attested session was `/clear`ed or compacted | `tc start review` | Re-read the frozen launch context without starting or changing onboarding. This refuses when the launch has not yet been attested. |
| A managed coordinator rotation is resuming | `tc rotation show`, then `tc rotation resume --receipt <file>` | Reconcile the prior checkpoint and lift the dispatch fence with a checked receipt. This is separate from ordinary session launch onboarding. |

The important distinction is: **new or unattested launch = `tc start next`; already-attested session after `/clear` or compaction = `tc start review`.**

**This table is about THIS session's own onboarding after it has already started.** Starting or continuing a DIFFERENT project's session (a companion relaunching its target once that target's session has ended) is the `tc launch` verb — see "Companion continuity relaunch" below. The two are unrelated: this table never starts a session; `tc launch` never touches onboarding.

## Identity and discovery

Who this session is and what is around it: `tc whoami`, `tc capabilities`, `tc sessions`, `tc freshness`, `tc ports`, `tc rules` and `tc learnings`. Shared documents have their own section, [Shared documents](#shared-documents).

| Command | What it does |
| --- | --- |
| `tc whoami` | Shows this pane's resolved project/session identity, TangleClaw location and available capabilities. |
| `tc capabilities` | Lists enabled and disabled capabilities and the reason for each state. |
| `tc sessions` | Lists every live TangleClaw session visible across projects, with its composed workload state. |
| `tc sessions isolation` | Shows whether each live session was started independently of its engine's shared background process, or whether that cannot be proved. |
| `tc sessions isolation --replaced <session-id,…>` | Checks whether named older sessions were ended and their projects relaunched with isolation. The IDs are comma-separated. |
| `tc freshness` | Shows the commit of each visible live checkout and its relationship to `origin/main`. |
| `tc ports` | Shows PortHub leases. Check this before binding a port. |
| `tc rules [--all]` | Shows every enabled active rule in API order, across all kinds, with full text, ID, digest and counts of omitted rows by state. Use `tc rules --all` to include proposed, retired and disabled rules with their review and replacement notes. Both views read the same project rules. An empty project, a project with no rules in force and a failed read give distinct results. |
| `tc learnings` | Lists the project's recorded cross-session learnings. |

## Usage and quota

`tc usage` reads how much of each provider's quota is used: `tc usage windows`, `tc usage calibrate`, `tc usage refresh`, `tc usage probe` and `tc usage interval`.

| Command | What it does |
| --- | --- |
| `tc usage windows [--provider <id>] [--sprint-start <iso-date-or-epoch-ms>]` | Multi-provider usage & quota window telemetry: rolling 5-hour/weekly/monthly token windows per provider/model parsed from each engine's own local transcript log, the weekly reset schedule, and a recommended Builder model-tier policy. A model with no use since the earliest window began is not listed. While the server is still reading the logs, the answer is a partial one and says so. `--provider` limits the answer to one provider. `--sprint-start` sets where the sprint window begins, at most 180 days back; without it that is the latest version tag. Every percentage it prints is remaining capacity and is labelled `% remaining` (a missing one prints `—`); the latest probe's remaining capacity, with one indented line per sub-tier such as Claude's `fable`, follows the calibration line when the probe can be read (#3570). |
| `tc usage calibrate --provider <id> [--weekly-pct <n>] [--five-hour-pct <n>]` | Records an operator's percentage correction against a provider's own reported remaining headroom, for the weekly window, the 5-hour window or both. |
| `tc usage refresh [--provider <id>]` | Runs the automated CLI `/usage`/`/status` probe now (one provider, or all three — `claude -p "/usage"`, `agy -p "/usage"`, a disposable Codex utility session's own status row), and feeds a successful reading into the same calibration `windows`/`calibrate` already read (#3132). |
| `tc usage probe [--provider <id>]` | The probe's last-persisted reading per provider (or one), without forcing a new probe. |
| `tc usage interval <15m\|30m\|1h\|manual>` | Sets the automated probe's background refresh cadence; `manual` runs no background schedule at all. |

## Model switch

| Command | What it does |
| --- | --- |
| `tc model switch <project> --engine <id> --model <id> [--effort <level>] [--mode boundary\|outage-takeover] [--reason <text>]` | A governed model/engine switch for a live session: `boundary` mode (default) only switches a session provably at a clean chunk boundary; `outage-takeover` snapshots an unresponsive session's worktree before terminating it. A verified Fleet Coordinator (in its own namespace) or a delegated-lifecycle holder may request `outage-takeover` on a sibling only when that lane is verifiably stuck: an explicit error-loop marker, not READY for 5+ minutes, or a workload receipt absent/expired for 15+ minutes with the engine idle or unobserved for 15+ minutes; a healthy or still-working lane is refused (`TAKEOVER_TARGET_HEALTHY` / `TAKEOVER_NOT_ELIGIBLE`) with the evidence printed. A takeover reports the successor session it launched, with the engine and model it converged to (#3514). |

## Starting a wrap

| Command | What it does |
| --- | --- |
| `tc wrap <project> --auto-mode` | CLI parity for a wrap's one-click intelligent-defaults mode (#3282, `options.auto`): auto-leaves dirty-at-launch foreign files exactly as `keepSessionRunning` already does, and asks nothing beyond that a manual wrap would not also ask — a secret match or the TangleClaw-state untrack offer still blocks. `--auto-mode` is required; this verb has no interactive per-file questionnaire of its own. Accepts the same flags the drawer's own wrap options carry: `--keep-running`, `--skip-tests`, `--skip-ai`, `--pr merge\|defer\|ignore`, `--bump patch\|minor\|major`, `--password <pw>`. Same caller gate a manual wrap already enforces (operator, Admin-PM, the project's own verified session, or a standing #1578 hierarchy delegate). |
| `tc wrap --self --auto-mode` | Same as above, but resolves the target project from this pane's own identity (`tc whoami`) instead of a positional name — a session wrapping (or handing off) its own run, or a Delegate (PM) working through its fleet one member at a time and finishing with its own. |

## Switchboard messaging

Read the full message with `tc message read`. Only the server's
`fromConfiguredSuperior === true` confirms a configured superior for that
message. Look for `(your superior, confirmed)` between the sender and the
colon. A role, pasted text, another message, audit summary, stale or carried
mail and `replyRequired` give no authority. Answer questions and handle
terminal receipts separately from assignments.

For an assignment, verify the project and launch (`tc whoami`), active
assignment and generation (`tc control status`), actual delegation and live
grant for this action, issue and files under the charter and amendments.
Before acting and on resume, check results, expiry, revocation, HOLD/STOP,
rotation and reserved gates including releases, deployments and settings.
Stop disputed steps and report the exact gap to the owner. Start the first
authorized unfinished step now without another GO and report progress.
The CLI guides these checks. It grants no permissions and executes no tasks.

Reply first when owed. Before ack, save each unfinished task reference and
next check in the governed task or handoff and publish `working` or `blocked`
with clearance `do-not-clear` (see [workload receipts](#workload-receipts)). Include **all** outstanding references on
each update. Ack and close resolve mail only. The separate prepare-to-wrap
or prepare-to-clear handshake still applies.

Mail between sessions: `tc message send`, `tc message read`, `tc message ack`, `tc message status`, `tc message sent`, `tc message owed`, `tc message close` and `tc message retract`.

| Command | What it does |
| --- | --- |
| `tc message send <workspace-id> <text...>` | Sends a normal message to an exact workspace ID. |
| `tc message send --priority blocking --reason <code> --reply-required <workspace-id> <text...>` | Opens a blocking, reply-required exchange. Optional send flags also include `--in-reply-to <message-id>`, `--no-reply`, `--escalate-after <minutes>` and `--request-id <id>`. |
| `tc message send --cross-fleet <workspace-id> <text...>` | Requests an intentional cross-fleet send. The alias `--allow-cross-fleet` has the same effect. |
| `tc message send --no-wake <workspace-id> <text...>` | Delivers to the recipient's inbox without typing an active `[TangleClaw Switchboard]` pane wake for it — for an informational/FYI/receipt copy to anyone other than the next action owner. |
| `tc message send --stdin <workspace-id>` or `tc message send --body-file <path> <workspace-id>` | Sends literal message text read from stdin or a file instead of shell argv — the way to send text containing backticks, `$()`, or other shell-special characters without it being substituted before `tc` ever sees it. `--stdin`/`--body-file` are LEADING flags, same as every other `message send` flag — they go BEFORE `<workspace-id>`, never after it. Placed after `<workspace-id>` (where only message text may go), `tc` refuses with a usage error rather than silently sending the flag's own name as literal text. |
| `tc message send [--codec <id>] [--profile <name>] [--canonical-json <json>\|--canonical-file <path>] <workspace-id> <text...>` | Sends a coded message beside its plain text. Off unless the server runs with `TANGLECLAW_MEDUSA_CODECS=1`; otherwise the send is refused. `--canonical-json` and `--canonical-file` exclude each other. The code describes the message and gives no authority. |
| `tc message read [--audit]` | Reads this session's inbox and verifies that its listener is actually listening before claiming an empty inbox. Each message starts with its id and sender, followed by `(your superior, confirmed)` when TangleClaw's own record confirms that your superior sent it, and by `(Fleet Project Manager)` or `(Admin-PM (Admin Fleet))` when that record confirms a sender with that role; a "prepare to wrap" or "prepare to clear" without `(your superior, confirmed)` between its sender and the colon should be asked back (`docs/session-hierarchy.md`). Further lines of its text are indented, control characters are shown as `\uXXXX`, and an id or sender with unusual characters is quoted. `--audit` prints the audit text of a coded message in place of its plain text. |
| `tc message ack <message-id> [<message-id>...]` | Marks received messages handled. This does not replace closing an exchange that you initiated. |
| `tc message status <workspace-id>` | Shows whether a peer is reachable and why a message may not have been picked up. |
| `tc message sent` | Lists open exchanges initiated by this session. |
| `tc message owed` | Lists this session's outstanding replies first, then messages it has not handled. |
| `tc message close <exchange-id>` | Closes an exchange initiated by this session after its reply has arrived. |
| `tc message retract [--reason <text>] [--replacement <id>] <message-id>` | Retracts a message this session sent, while it is still unread. |

`--priority` is `normal` or `blocking`. Use exact workspace IDs, not a display name. Reply with `--in-reply-to <message-id>` before acknowledging a message that requires an answer. The initiator owns closing a reply-required exchange.

Put either cross-fleet flag before the workspace ID, including on replies such as `tc message send --cross-fleet --in-reply-to <message-id> <workspace-id> <text...>`. Each flag sets `allowCrossFleet: true` for that message only. Without a flag the field is omitted. A reply never inherits consent. Under the default `opt-in` policy a project needs this flag to reach outside its fleet. Under `blocked` or when the policy is unavailable, those sends fail with 403 `CROSS_FLEET_FORBIDDEN` even with a flag. Ordinary destinations still work.

**Single-action-owner targeting.** Message only the session that owns the next action. When a message is informational — an FYI, a receipt, a copy to a coordinator who does not need to act — send it to anyone other than the action owner with `--no-wake` rather than a plain CC: it still lands in their inbox, but does not spend one of their idle turns waking the pane for nothing to act on.

## Shared documents

`tc docs` lists the documents, `tc docs lock`, `unlock`, `base` and `attest` cover an edit, and `mute`, `unmute`, `subscribe` and `default` set the notices. `tc docs manual` and `tc docs router` read local manifests; `tc docs workspace-publish` publishes a project's workspace document.

Background: [shared-document revisions and notices](medusa-delivery.md#shared-document-revisions-and-notices).

| Command | What it does |
| --- | --- |
| `tc docs` | Lists the shared documents in the groups this pane may read, with this project's notice setting for each. |
| `tc docs lock <doc> [--ttl <minutes>]` | Takes the document's lock in this launch's own name (its verified session and project), for 30 minutes unless `--ttl` (1–120) says otherwise. Another session's lock refuses with exit `3` and `LOCK_CONFLICT`. |
| `tc docs unlock <doc>` | Releases the lock this session holds. Another session's lock refuses with exit `3` and `NOT_LOCK_HOLDER`. |
| `tc docs base <doc>` | Has the server observe the document and prints the digest to save before an edit. Nothing is attested yet. |
| `tc docs attest <doc> --base <saved-digest>` | Attests the edit made from the saved base. The digest must be the one `tc docs base` printed before the edit. |
| `tc docs mute\|unmute\|subscribe\|default <doc>` | Sets this project's notice setting for one document. `unmute` clears it, as `default` does. |
| `tc docs mute\|unmute\|subscribe\|default --group <group>` | Sets the same for a whole group. A document's own setting overrides its group's. |
| `tc docs manual list [--file <manifest>]` | Lists the pages and sections of the product manual as JSON. Reads the installed manifest, or the one `--file` names; asks no server. |
| `tc docs manual show <ref> [--file <manifest>]` | Shows where one page or `page#section` of the manual stands. Exits 2 when there is none. |
| `tc docs router topic <id> [--version <semver>] [--file <manifest>]` | Finds the document for a topic in the local AI document manifest, with `--version` the one valid for that version. |
| `tc docs router role <role> [--file <manifest>]` | Lists the documents meant for a role. An empty list is an answer and exits 0. |
| `tc docs router command <cmd> [--file <manifest>]` | Lists the documents about a command. An empty list exits 0 here too. |
| `tc docs workspace-publish <project> <sprints\|charter\|roadmap\|reports\|kaizen> --file <path> --base <sha256\|absent>` | Publishes one of a project's five workspace documents from a file. `--base` is the exact digest of the published version, or `absent` for the first one, so a change made by somebody else is refused instead of overwritten. The operator, a verified Fleet Coordinator or an assigned delegate may publish. Exits 3 when the server refuses. |

`<doc>` is a document's id or name, and `<group>` a group's id or name. Take the document's lock (`tc docs lock`) before `base` and release it (`tc docs unlock`) after `attest`. Attested authorship records that the lock holder named its base; it is not proof of who wrote the bytes.

## Merge queue

Background: [the merge queue](merge-queue.md).

| Command | What it does |
| --- | --- |
| `tc queue status` | Shows each queue's entries in order, each entry's state and each gate, and whose word each one is. |
| `tc queue show <entry>` | Shows one entry. |
| `tc queue submit <pr> --head <sha> --review <ref> --test <ref> --base <ref> [--operator-gate required\|none] [--queue <id>]` | As the queue's owner project, submits a pull request at an exact head with its review, test and base gates. `--operator-gate` is `none` unless given. |
| `tc queue withdraw <entry> --reason <text>` | As the owner project, withdraws an entry. |
| `tc queue advance [--queue <id>]` | As the owner project, moves the front entry one step: makes its candidate, or lands it once every gate holds. |

A submit, withdrawal or advance that got no answer in time may still be running, or may have finished: `tc` says so and exits 2. Read `tc queue status` before repeating it.

## Check watches

Background: [check watches](check-watch.md).

| Command | What it does |
| --- | --- |
| `tc check watch <pr> --sha <sha> --name <check> --due <minutes> [--repo <owner/name>]` | Registers a watch, for this session's own project, on a named check of an exact commit of a pull request. `--due` is a whole number of minutes from now. Omit `--repo` for the project's origin or select a server-authorized sibling repository. Prints the new watch's id. |
| `tc check list [--project <id>]` | Lists this project's watches, or those of a project that shares a group with it. |
| `tc check show <watch>` | Shows one watch: its state, the last read of GitHub, what became of each message, the separate host nudge status and its history. |
| `tc check cancel <watch>` | Cancels a watch of this project. |

The state is `waiting`, `ready`, `failed` or `unknown`, derived from what the server has recorded each time it is read. A refusal exits 2 with the server's code and words; a malformed command exits 1 before any request.

## Merge gate

A durable, action-scoped merge constraint record (#1717): a **hold** against `{repo, pr|branch|issue}` that blocks `merge`/`auto-merge` until acknowledged, superseded, or scoped-overridden for one named action. Goes through the live server (`/api/sessions/<project>/merge-gate/*`), so authority travels across every lane and machine that can reach it, not only the one whose file stores it.

| Command | What it does |
| --- | --- |
| `tc merge-gate hold <project> --repo <owner/name> --reason <text> --issued-by <who> [--pr <n>] [--branch <name>] [--issue <n>] [--supersedes <hold-id>]` | Issues a hold against an action identity. |
| `tc merge-gate ack <project> <hold-id> --by <who> [--note <text>]` | Acknowledges an active hold, clearing it for every action. |
| `tc merge-gate override <project> <hold-id> --by <who> --reason <text> --action <merge\|auto-merge\|release\|restart\|commit>` | Releases a hold for one named action only; it stays active for every other action. |
| `tc merge-gate list <project> [--repo <owner/name>] [--active-only true]` | Lists holds, newest first. |
| `tc merge-gate show <project> <hold-id>` | Shows one hold. |
| `tc merge-gate evaluate <project> --repo <owner/name> [--pr <n>] [--branch <name>] [--issue <n>] [--auto-merge true]` | Evaluates whether `merge` (or `auto-merge`) may proceed against an identity; exits 2 when blocked. |
| `tc merge-gate publish-status <project> --repo <owner/name> --sha <sha> [--pr <n>] [--branch <name>] [--issue <n>] [--enabled true]` | Publishes the hold state as a GitHub commit status check. Inert (`published: false, reason: 'disabled'`) unless `--enabled true`. |

## Roadmap

Local train-admission and incremental sync checks (#1894, #2259) against `lib/roadmap-admission.js`/`lib/roadmap-sync.js`, for the PM train-dispatch preflight and the external roadmap-board generator. Runs entirely in this pane's own process — never an HTTP call — the same reason `tc branch` is local rather than server-side.

| Command | What it does |
| --- | --- |
| `tc roadmap admission --candidate <file> --facts <file> [--receipt <file>] [--manifest <file>]` | Classifies a train candidate (JSON files) and validates its dispatch against the given facts; prints `{classification, reasons, manifest, admission}`. Exits 2 on a `RoadmapAdmissionError` refusal. |
| `tc roadmap sync --state <file> --issues <n,n,...> [--repo <path>] [--since <iso>]` | Fetches live issue summaries and runs one incremental sync cycle against the state file; prints `{published, changed, state}`. Does not render real roadmap HTML — `published` here means "the changed-issue set differs from the prior run." |

## Closed-loop Observer Kaizen ledger

A thin client over `/api/v6/kaizen/*` (#3324): detect an Observer Gate 4 finding, list recorded items (optionally filtered), read the Gate 0 planning feed of open/due items, or record a Gate 0 disposition. `--target-metric`, `--defect-category` and `--verification-class` (`A_DETERMINISTIC`, `B_WORKFLOW`, `C_OPERATIONAL_DRILL`, `D_LONGITUDINAL`) follow `lib/v6/e5-kaizen-ledger.js`'s own Architect-ruled schema.

| Command | What it does |
| --- | --- |
| `tc kaizen detect --origin-sprint <v> --finding-id <id> --defect-category <c> --root-cause <text> --corrective-action <text> --owner-role <role> --verification-class <class> --target-metric <text> [--owner-lane <lane>] [--issue <n>] [--pr <n>] [--rule <id>] [--logical-project <id>]` | Records a new Kaizen finding (`lifecycle_state: Detected`, `gate0_disposition: unreviewed`). `--root-cause-file <path>`, `--corrective-action-file <path>`, and `--target-metric-file <path>` can each replace their inline `--root-cause`/`--corrective-action`/`--target-metric` counterpart, to pass literal text containing shell-special characters without shell substitution. No stdin variant — three independent long-text fields can't share one stdin stream. |
| `tc kaizen list [--id <id>] [--logical-project <id>] [--origin-sprint <v>] [--lifecycle-state <s>] [--gate0-disposition <d>] [--limit <n>]` | Lists recorded items, newest first, matching every given filter — unlike `gate0-feed`, not scoped to open/due `lifecycle_state`s. |
| `tc kaizen gate0-feed [--logical-project <id>]` | Lists every open/due item a Gate 0 sprint charter must disposition before dispatch, oldest first. |
| `tc kaizen disposition <id> --disposition <scheduled\|monitoring\|deferred_with_rationale> [--rationale <text>\|--rationale-stdin\|--rationale-file <path>] [--issue <n>] [--rule <id>]` | Records the item's Gate 0 disposition. `--rationale-stdin`/`--rationale-file <path>` can replace inline `--rationale`, for literal text containing shell-special characters. `--issue`/`--rule` are folded into the rationale text as a trailing `(Issue #n, Rule <id>)` suffix — the ledger stores a linked issue/rule only at `detect` time, never on a later disposition update. |
| `tc kaizen ping --kind <ux\|cli\|flake\|defect> --summary "<one line>" [--ref <file\|pr\|issue>] [--sprint <v>]` | Records a one-line friction note the moment something gets in the way (#3551). The server stamps the id, time, project, session and lane from your verified launch. The summary (280 characters at most), ref (200) and sprint, and the branch and commit read from this checkout, are stored as caller-reported. A session may file 10 a minute and 60 an hour; past that the server answers `RATE_LIMIT` with the seconds to wait. |
| `tc kaizen pings [--sprint <v>] [--status <open\|promoted\|dismissed>] [--kind <k>] [--limit <n>]` | Lists the friction pings of every project in your fleet group, newest first. A ping filed without `--sprint` has no sprint, so `--sprint <v>` does not find it. Text a caller typed is printed as quoted, unverified data, and a character that shows nothing as its `\uXXXX` escape. Pings the Operator files from the web UI's **Report Friction** control belong to no project, so only the Operator and Admin-PM can list them. Promoting a ping into the ledger or dismissing it is the Operator's alone, through `POST /api/v6/kaizen/pings/<id>/promote` and `/dismiss`; a ping is never deleted. |

## Operator notification candidates

| Command | What it does |
| --- | --- |
| `tc candidate submit --kind <milestone\|operator-action-required> --receipt workload:<seq> (--text "<text>"\|--text-file <file>\|--stdin) [--request-id <id>]` | Offers a milestone or operator action to the Admin-PM, backed by this session's workload receipt. It posts nothing to the operator by itself. |
| `tc candidate status [<id>]` | Reads what became of a submitted candidate. |

Get `<seq>` from `tc workload show`. Repeat `--receipt workload:<seq>` to cite more of this session's receipts. `--text-file <file>` or `--stdin` can each replace `--text`, for literal text containing shell-special characters; `--request-id <id>` makes an uncertain submission safe to retry. The Admin-PM reviews, merges, rejects or approves the candidate.

<a id="operator-bridge-project-master-only"></a>

## Operator bridge (Admin-PM only)

These commands require the live Admin-PM's bridge credential. The bridge itself is described in [the operator bridge guide](operator-bridge.md). A project session uses `tc candidate submit` for a notice and `tc message` for a peer; it does not route or post through `tc bridge`. Read a route or candidate to get its current version before changing it. Route and candidate decisions require `--version <n>`, the version you last read, unless a row states otherwise. Separately, every bridge write except `circuit ack` accepts an optional `--request-id <id>`: the route and candidate decisions, the nickname changes, `requeue`, `withdraw` and `reset`. When it is left out, `tc` generates one. To retry a write whose result was uncertain, give your own `--request-id` and reuse the same one on the retry. `circuit ack` takes no `--request-id`.

| Command | What it does |
| --- | --- |
| `tc bridge status` | Shows whether the bridge is enabled and its current state. |
| `tc bridge destinations` | Lists reachable project destinations and whether they are running. |
| `tc bridge nicknames` | Lists saved destination nicknames. |
| `tc bridge nickname <name>` | Explains one nickname, its target and provenance. |
| `tc bridge nickname set <name> --to <dest> --answered-by <route-id> [--request-id <id>]` | Saves a nickname requested by the operator. |
| `tc bridge nickname rename <name> <new-name> --answered-by <route-id> [--request-id <id>]` | Renames a nickname without changing its target. |
| `tc bridge nickname forget <name> --answered-by <route-id> [--request-id <id>]` | Removes a nickname. |
| `tc bridge routes [--state <state>]` | Lists routes, oldest first, without their message bodies. |
| `tc bridge read <route-id>` | Reads one route, its held text, state and version. |
| `tc bridge route <route-id> --version <n> --to <dest> [--request-id <id>]` | Sends a held message to the chosen destination. `--answered-by <route-id>` adopts a correlated operator reply when required. |
| `tc bridge ask <route-id> --version <n> (--text "<question>"\|--text-file <file>) [--request-id <id>]` | Asks the operator a clarification while keeping the original message held. |
| `tc bridge ask-launch <route-id> --version <n> --project <project> [--request-id <id>]` | Asks whether to launch a stopped project's session; does not launch it. |
| `tc bridge launch <route-id> --version <n> --answered-by <route-id> [--request-id <id>]` | Records the correlated operator consent, then has the server launch the session and deliver the held message when ready. |
| `tc bridge decline <route-id> --version <n> --answered-by <route-id> [--request-id <id>]` | Closes a held message on the operator's no or cancel without launching or delivering it. |
| `tc bridge answer <route-id> --version <n> (--text "<text>"\|--text-file <file>) [--request-id <id>]` | Sends Admin-PM's answer to the operator. |
| `tc bridge release <route-id> --version <n> [--request-id <id>]` | Releases an unchanged operator reply that the gateway is holding. |
| `tc bridge pin <route-id> --version <n> --to <dest> [--request-id <id>]` | Pins the conversation's destination. |
| `tc bridge close <route-id> --version <n> [--request-id <id>]` | Closes a route, clears its text and withdraws any unposted item for it. |
| `tc bridge candidates` | Lists submitted notice candidates waiting for a decision. |
| `tc bridge candidate <candidate-id>` | Reads a candidate, its text, receipts and version. |
| `tc bridge approve <candidate-id> --version <n> [--request-id <id>]` | Rechecks its receipts and releases a verified notice to the operator; optional `--text` or `--text-file` supplies Admin-PM's wording. |
| `tc bridge reject <candidate-id> --version <n> [--request-id <id>]` | Rejects a candidate; nothing is posted. |
| `tc bridge merge <candidate-id> --version <n> --into <candidate-id> [--request-id <id>]` | Folds a duplicate candidate and its receipts into another candidate. |
| `tc bridge blocked` | Lists outbound items the helper could not post. |
| `tc bridge requeue <item-id> [--request-id <id>]` | Returns a set-aside item to the helper's mailbox. |
| `tc bridge withdraw <item-id> [--request-id <id>]` | Permanently withdraws an item that has not been posted. |
| `tc bridge circuit ack <episode>` | Acknowledges an open bridge configuration episode; it remains open. |
| `tc bridge reset --requeue [--request-id <id>]` or `tc bridge reset --withdraw [--request-id <id>]` | Closes the configuration episode and either retries or withdraws its set-aside items. |

`<dest>` is `master` or a reachable project's ID, name, slug or nickname. `tc bridge destinations` shows the valid values.

## Durable control state

Background: [control state](control-state.md).

| Command | What it does |
| --- | --- |
| `tc control status` | Shows whether this lane is governed by an assignment, HOLD or STOP, including its generation. |
| `tc control ack <generation>` | Acknowledges the HOLD or STOP generation shown by `status`. It does not lift the control. |
| `tc control hold <assignment-id> <reason-code>` | With lifecycle authority, places a durable hold on an assignment. |
| `tc control pause <project>` | A peer coordinator's safe-boundary pause (#2109): places a `peer-pause-request` hold on `<project>`'s open assignment — same authorization as `hold` (the assignment's `authority.hold` names this caller, or the caller is the operator, or the caller is the target itself) — and attempts one direct, best-effort pane nudge distinct from the ordinary Medusa control notice. Never kills, never touches the worktree; a busy or unreachable pane just reports the nudge as deferred — the HOLD already blocks the target's next governed mutation regardless. |
| `tc control release <assignment-id> <expected-generation> <reason-code> <hold-id...>` | With authority, releases named holds using the generation just observed. |
| `tc control stop <assignment-id> <reason-code>` | With authority, permanently stops the assignment. A new assignment is required to work again. |

## Chunk boundaries

`tc chunk-boundary` has ten steps: `create`, `ready-to-clear`, `clear-intent`, `clear`, `clear-outcome`, `ready-after-clear`, `show`, `list`, `validate-next-dispatch` and `reconcile`.

The chunk-boundary protocol from a pane. The server decides who may do what and in which order; these commands only ask it. A refusal prints the server's code and exits 2, and nothing has changed. No answer exits 2 as well. If it was missing before the change was sent, the command says that nothing was sent. If the wait ran out after that, it says that the change may have been recorded: look with `show` before you repeat it. After `clear`, record `uncertain` instead. For `reconcile`, and when the connection failed while another change was being sent, only the general API error is printed: look before you repeat it there too. `tc chunk-boundary <subverb> --help` prints that subverb's arguments. `--project <name>` names another project's lane; without it, the pane's own project is meant.

The normal course: the Builder runs `create` and `ready-to-clear`. The coordinator runs `clear-intent`, `clear` and `clear-outcome`. The Builder, back with a fresh context, runs `ready-after-clear`. Before sending the next chunk, the coordinator runs `validate-next-dispatch`.

| Command | What it does |
| --- | --- |
| `tc chunk-boundary create --assignment <assignment-id> --train <vX.Y.Z> --chunk <n> --commit <40-hex-sha> --plan <ref> --verification-file <json> --checkpoint-file <json> --reflection-complete --children-accounted --acknowledge` | Records this lane's receipt for a completed chunk. Both files hold a JSON object. The last three flags are statements only the Builder can make; none is assumed, and without all three nothing is sent. `--reflection-detail` and `--children-detail` add text. `--lane` and `--builder` default to the project's name. Repeating the same command is harmless. If the chunk already has a receipt that differs, nothing is recorded and the command exits 2. |
| `tc chunk-boundary ready-to-clear <receipt-id>` | The lane is ready for its clear. |
| `tc chunk-boundary clear-intent <receipt-id> --session <id> [--project <name>]` | The coordinator records which session it is about to clear. Nothing is typed yet. After an attempt that ended `uncertain` or `failed`, a new intent starts the next one. |
| `tc chunk-boundary clear <receipt-id> [--project <name>]` | Types `/clear` into the session the intent names. The request names the receipt, the attempt and the session. The server checks that the caller may clear the lane and that no HOLD stands, and checks all three names again right before the paste; it also asks whether the lane is safe to clear. If anything has changed, it refuses. Nothing is sent when the lane's pane cannot be read or the server does not know this kind of request. |
| `tc chunk-boundary clear-outcome <receipt-id> --outcome <success\|uncertain\|failed> [--detail <text>] [--project <name>]` | Records how the attempt ended. Only `success` lets the Builder complete the boundary. |
| `tc chunk-boundary ready-after-clear <receipt-id> [--generation <id>]` | The Builder's own word that it is back after the clear. This completes the boundary. |
| `tc chunk-boundary show <receipt-id>` | One receipt with its evidence. `--assignment <assignment-id> --chunk <n> [--project <name>]` finds it by chunk, `--json` prints it as the server holds it. |
| `tc chunk-boundary list --assignment <assignment-id> [--project <name>]` | An assignment's receipts from chunk 1 on. It ends at the first chunk without a receipt and says so. |
| `tc chunk-boundary validate-next-dispatch --assignment <assignment-id> --train <vX.Y.Z> --next-chunk <n> [--lane <name>] [--builder <name>] [--expected-commit <40-hex-sha>] [--project <name>]` | Whether the next chunk may be dispatched. Exits 0 only when it may; a HOLD exits 2 with its reason. |
| `tc chunk-boundary reconcile --assignment <assignment-id> --train <vX.Y.Z>` | Records the next completed chunk boundary when the target assignment's wrapped predecessor has a digest-matched complete final handoff consumed by its READY successor. Prints the receipt and publication IDs; API refusals are reported as failures. |

**One sender, one try.** One coordinator is responsible for an attempt and runs `clear` once: no repeat, no second sender, no plain `/clear` instead. The server does not detect a second request for the same attempt until an outcome is recorded.

- "This request did not paste /clear": it was refused before the paste. Text that stood in the pane's input line may already be gone.
- "May or may not have been typed": look at the pane. If that does not settle it, record `uncertain` and hold. A further `clear` needs a recorded outcome and a new `clear-intent`.

`reconcile` is for a completed final wrap from before receipts existed. The server reads the target assignment, wrapped predecessor, published handoff and bound successor READY receipts from durable records. The caller must be an active coordinator with lifecycle authority delegated by the target assignment. Incomplete, unrelated or replay-conflicting evidence is refused.

## Launch onboarding and re-entry

| Command | What it does |
| --- | --- |
| `tc start next` | Serves the next unacknowledged step of a new launch sequence. |
| `tc start next --page <n>` | Serves a zero-based page of the current step. |
| `tc start next --ack <step>:<revision>:<digest>` | Acknowledges the exact step/revision/digest printed by the server and advances the sequence. |
| `tc start status` | Shows the current launch sequence and READY state. |
| `tc start ready --verdict <preflight-verdict> --first-action <text>` | Attests the launch READY after every step is acknowledged. Add `--reconciliation <text>` when the launch requires it. Use the exact values/instructions printed by the sequence. |
| `tc start review [--step <n\|id>] [--page <n>]` | Read-only re-read of the frozen context for an already-attested launch after `/clear` or compaction. It never advances or re-attests the launch. |

Do not use `tc start review` as a shortcut for a fresh launch. A `NOT_READY` refusal means the correct path is `tc start next` through all steps, followed by the printed READY command.

## Workload receipts

At idle or re-entry, even with an empty inbox and nothing in `tc message owed`,
reconcile `tc workload show` with every governed task or handoff, current
control, grants and actual results. Receipts can expire or be overwritten.
Missing work in a receipt proves nothing. Check with the owner if state is
ambiguous. Resume only unfinished authorized steps. Never replay completed
actions or drop another pending task. Record completion only after verifying
terminal evidence.

Background: [fleet workload](fleet-workload.md).

| Command | What it does |
| --- | --- |
| `tc workload show` | Shows this launch's latest workload receipt and the composed availability/clearance verdict coordinators see. |
| `tc workload set <state> --clearance <clearance> --summary "<one line>" [--wait <ci\|review\|operator\|peer\|merge\|other>] [--wait-detail "<text>"] [--issue <n>]... [--pr <n>]... [--task <id>]... [--branch <name>] [--head <sha>]` | Records the lane's current work and clearability. States: `working`, `waiting-external`, `blocked`, `complete`. Clearances: `safe-to-clear`, `do-not-clear`, `unknown`. `--issue`, `--pr` and `--task` may be repeated. |

## Fleet Coordinator / Decider

A project the Operator has granted "Fleet Coordinator / Decider" authority
(#2937) may provision its own `<Prefix>-*` sibling fleet without a repeated
per-project Operator approval. See `lib/fleet-provisioner.js`'s module doc
for what provisioning does on its own authority (bind each new sibling's
control assignment and shared group), what it deliberately does NOT do
(author startup-rule content), and why.

| Command | What it does |
| --- | --- |
| `tc fleet coordinator <project-id> <on\|off>` | Turns a project's Fleet Coordinator / Decider authority on or off. Operator only — the server enforces this. |
| `tc fleet provision --member <name>[:<engine>] [--member <name>[:<engine>] ...] [--shared-group <name\|id>]` | A Fleet Coordinator's own delegated self-service: clones, registers and configures each named `<Prefix>-*` sibling from this project's own git remote, then binds its control assignment and adds it to the fleet's shared group. That is `<Prefix>-Shared`, or the group `--shared-group` names by its exact name or its id. It must be one this project is already in, and only the Operator can create it or add the project to it: without it the call is refused (409 `SHARED_GROUP_UNRESOLVED`) before anything is created, also for siblings that already exist. The refusal lists the groups this project is in; none is ever chosen for you. A sibling that already stands keeps its groups. The project's authority and HOLD are asked for before each sibling; when the call stops in between, the answer names the ones that are done, and the same command goes on from there. A 4xx answer is something you or the Operator can clear; a 5xx is a failure. |
| `tc fleet lifecycle status [--project <id>]` | The effective governed fleet-lifecycle policy (#3604), per-setting provenance (`default`/configured/`invalid`-and-fallen-back) and warnings, the current overdue-refresh fence verdict, and the active coordinator role, for one project. Defaults to the pane's own `TANGLECLAW_PROJECT_ID`; `--project <id>` reads another project's (operator only — the server enforces this). |
| `tc fleet lifecycle audit` | The same status, read-only, for every existing project at once — an audit view for existing fleets adopting the default-enforced lifecycle policy, never a bulk migration or auto-clear of them. Operator only. |
| `tc fleet lifecycle defer --key <idempotency-key> --reason "<why>" [--duration-ms <n>] [--evidence-ref <ref>]` | An explicit, policy-bounded, audited deferral of an open overdue-refresh dispatch fence (#3604's one escape valve) for the pane's own project. `rotate`/`resume` (`tc rotation`) stays the live fence-lift path for actually completing a rotation; this never starts, advances or completes one. Refuses (409) when nothing is due, when the caller holds no live `architect`/`project-manager` coordinator role, or when `--duration-ms` exceeds the resolved policy's cap. A reused `--key` with the SAME request replays idempotently; with a genuinely different one, 409s. |

## Companion continuity relaunch

`tc launch` (#3716) is how a CONTINUITY COMPANION — a Fleet Coordinator, a Project Manager with a standing `#1578` hierarchy delegation, or a session holding `#2824` delegated lifecycle authority — starts a new session for a DIFFERENT project whose prior session has ended, carrying that project's own saved engine/model/effort/launch-mode settings forward unchanged. It never touches the caller's own onboarding (that is "The launch commands most people need" above), and a project may never launch itself through it (`allowOwnProject: false`, same floor as `kill`/`wrap`).

| Command | What it does |
| --- | --- |
| `tc launch <project> --continue` | Starts a new session for `<project>` with its saved settings only. **For a delegated (non-operator, non-Admin-PM, non-self) caller this is enforced server-side, not just by this flag**: the request body must be exactly `{continuityMode: "continue"}` (and never `?async=true` on the query string either) — any engine/model/effort/launch-mode/posture override, or a non-`continue` continuity mode, is refused (403 `DELEGATED_LAUNCH_SAVED_SETTINGS_ONLY`). Refused (409 `CONFLICT`) if `<project>` already has a live session (never doubled); refused (409 `LIFECYCLE_HANDOFF_OPEN`) while a governed `#2073` lifecycle handoff is open for it, so this never races that handoff's own `launch-replacement` step; refused (409 `WRAP_RUNNING`) while its wrap pipeline is actively running; refused (503 `LIVENESS_UNKNOWN`) if its prior tmux session's liveness cannot be determined — none of these change anything. On a timed-out or otherwise ambiguous server response, this verb itself calls `launch check` to reconcile before telling you anything, rather than recommending a blind retry. |
| `tc launch check <project>` | Read-only. Reports whether YOU currently hold launch authority over `<project>` (`operator`, `master`, `delegated-lifecycle`, `session-hierarchy`, or `fleet-coordinator`) and, separately, whether it is actually ready to launch right now (an authorized source can still be not-ready — e.g. already active, an open handoff, a running wrap). When the target has an active session, the answer also carries `activeSession: {sessionId, startedAt}` — non-secret identity evidence for reconciling a prior ambiguous `tc launch` call, which `tc launch`'s own timeout handling already uses. Run this before issuing an `ARMED` receipt. |

The admitting authorities for `tc launch` are exactly: the Operator; the Admin-PM; a session named in the target's own open control assignment (`#2824`); a session the target's stored `.tangleclaw/session-hierarchy.json` names as its EXACT configured superior with `launch` in `delegatedScope` (`#1578` — a `wrap` or `clear` grant alone never implies this); or a verified Fleet Coordinator for a project inside its own fleet namespace (`#2937`/`#3507`). `kill` is never delegated through any of these paths, whatever `tc launch` or anything else grants.

**Coordinator epoch binding (#2032).** A delegated caller is bound to its OWN rotation epoch, not the target's: if the caller's project has itself rotated (a managed `/clear`/relaunch, `tc rotation`), its delegated launch authority over another project is honored only from the exact replacement thread that rotation bound — a missing, stale, mismatched or forged `x-tangleclaw-engine-thread` is refused (409 `COORDINATOR_EPOCH_MISMATCH`) on both `tc launch` and `tc launch check`, the identical gate `wrap`/`session-command` already enforce. Nothing to configure: `bin/tc` already forwards this header on every call.

## Stale lifecycle handoff recovery

This is an explicit recovery path, not a sweeper. Diagnosis changes nothing and calls a handoff mechanically stale only when its recorded replacement session is terminal, no non-abandoned coordinator rotation or other open lifecycle handoff still references that replacement, and a later session exists for the same project. Cleanup requires the exact replacement session and `updatedAt` token printed by that diagnosis, rechecks every fact in one transaction, then cancels and audits the row. Any missing, changed, or ambiguous evidence refuses without mutation.

| Command | What it does |
| --- | --- |
| `tc handoff diagnose <project> [<handoff-id>]` | Reads the named handoff, or the project's current open handoff when the id is omitted, and prints whether it is mechanically stale plus an exact cleanup command when eligible. Requires lifecycle authority over the project. |
| `tc handoff cleanup <project> <handoff-id> --replacement-session <id> --updated-at <timestamp>` | Performs the compare-and-set cleanup using facts from a fresh diagnosis. Operator or another caller already authorized for the project's lifecycle may invoke it; stale facts or renewed lifecycle relationships refuse. |

**Durable audit receipt (#3716).** Every delegated admission or refusal is recorded as an `activity_log` row (`session.delegated_launch`) naming the verified caller's project id, the target, the authorization basis, the refusal code (if any), and the resulting session/launch identity (if admitted) — never a secret. This is the audit record; the structured HTTP response and the application log line are not substitutes for it.

## Durable interactive decisions

| Command | What it does |
| --- | --- |
| `tc decision ask --prompt "<text>" --choice <c> [--choice <c> ...] --gate <gate> --authority <human\|architect\|pm\|role-based\|autonomous-within-lease> --ttl <ms>` | Records a durable decision this lane is blocked on, bound to a prompt digest. `--recommendation`, `--head` and `--reversible` are optional; `--request-id` makes a retry idempotent. |
| `tc decision list [--state waiting_decision\|answered\|expired\|superseded]` | Lists this session's decision requests, newest first. |
| `tc decision show <decision-id>` | Shows one decision request, its choices, prompt digest and (once answered) its answer and rationale, or why it was closed without one. |
| `tc decision answer <decision-id> --answer "<text>" --digest <prompt-digest>` | Answers a decision bound to its exact prompt digest. The Operator alone may answer, for every authority class including `autonomous-within-lease` — no self-answer path exists today. `--rationale` records why, for the audit trail. |

**A deploy decision closes by itself once its commit is installed (#4034).** Raise it with `--gate deploy --head <commit>`. The Operator may update from the dashboard instead of answering, so when TangleClaw installs that commit, or a version that newly brings it in, the request becomes `superseded` with the reason recorded and no answer. `tc decision show` prints the reason, and a later answer is refused (409 `DECISION_REQUEST_CLOSED`). A request that names no commit, or a commit of another repository, stays open until it is answered or its deadline passes.

## Managed coordinator rotation

Background: [coordinator rotation](coordinator-rotation.md).

| Command | What it does |
| --- | --- |
| `tc rotation prepare --checkpoint <file> [--key <attempt-key>]` | Starts a managed context rotation, records the JSON checkpoint and fences new dispatch. The checkpoint file must be outside the checkout. |
| `tc rotation show` | Shows the active rotation, checkpoint, drift, blockers and exact next action. |
| `tc rotation advance` | Advances the server-managed rotation after the old context has ended and a replacement is available. |
| `tc rotation resume --receipt <file>` | Submits the replacement context's JSON reconciliation receipt and lifts the dispatch fence. The receipt file must be outside the checkout. |

This family is for coordinator continuity, not routine worker `/clear` recovery.

## Session retirement

Background: [session finalize](session-finalize.md).

| Command | What it does |
| --- | --- |
| `tc finalize --reason "<why>"` | Finalizes this session only when its receipt is complete and safe-to-clear, it is drained and it has no unfinished work. |
| `tc finalize --session <id> --reason "<why>"` | Confirms/finalizes a named session in this pane's own project. |
| `tc finalize --project <name> --session <id> --reason "<why>"` | With lifecycle authority, or as the coordinator that project's own `workloadNudge.coordinatorProject` names (no control assignment open, checkout on trunk), finalizes a session in another project. |

Exit `3` means the finalize was refused or remains incomplete. Read its exact facts; when it says `FINALIZE_INCOMPLETE`, repeat the same command to finish.

## Branch safety

| Command | What it does |
| --- | --- |
| `tc branch check <name>` | Fetches/prunes the branch's remote and assesses whether deleting, resetting or removing its worktree would lose work. It does not mutate the branch. |
| `tc branch check <name> --json` | Returns the same assessment as structured JSON. |
| `tc branch check <name> --repo <path>` | Runs the assessment against the named repository. |

Only exit `0` means safe. Exit `3` means preserve; exit `4` means unknown. Neither is permission to delete or reset anything.

## Session capture

| Command | What it does |
| --- | --- |
| `tc capture <session-name>` | A read-only peek at a session's tmux pane buffer -- the last 80 lines by default. Diagnoses a stall or checks test progress without waking the session or spending a Medusa message. |
| `tc capture <session-name> --lines <N>` | Same, with up to `N` lines (capped at 500 -- a bound dump cannot crash the capturing agent's own context window). |

Scoped (#1774, Ruling A505-R3.1): permitted for Admin-PM, for a project session capturing its own project's pane, or for a project session holding an active `architect`/`project-manager` coordinator role capturing a different session's pane. A plain, non-coordinator session capturing another session's pane is refused (`403 CAPTURE_FORBIDDEN`) -- this was never meant to become a universal read. The server redacts secret-shaped substrings (bearer tokens, GitHub/Anthropic/OpenAI key patterns, the launch-id header) before the text leaves it, and logs a structured audit entry on every attempt, permitted or refused.

## Exit codes and failure posture

| Exit | Meaning |
| --- | --- |
| `0` | The command answered successfully; for safety checks, confirm that the documented verdict also grants the intended action. |
| `1` | Usage error (no verb, an unknown verb, a malformed command) or a missing session environment, such as `TANGLECLAW_API` not set. |
| `2` | API unreachable from this execution context, API refusal/error, or action failure. `tc` carries this as `API_UNREACHABLE_FROM_CONTEXT`: it is not proof the TangleClaw server is down -- a managed sandbox (a cloud agent's own, for one) can block localhost even while the host service is healthy. Before reporting an outage, have a host-context check made (the launchd state of `com.tangleclaw.server`, or a listening socket on the port) by the operator or the Admin-PM; until then, say the API was unreachable from here, and stop. Where the connection was blocked before it left (EPERM), the message says so and names the engine's sandbox as the likely cause: run the `tc` command alone, not joined with others, and use the engine's own approval question if it has one. `tc` also exits 2, sending nothing, when this shell's launch identity differs from the one recorded for the pane it runs in. |
| `3` | Command-specific refusal/preserve result, notably `tc finalize` refusal/incomplete or `tc branch check` preserve. |
| `4` | `tc branch check` could not prove safety. |

Never turn a refusal into permission by improvising around `tc`. Report the exact stable error code and follow the corrective instruction it prints.

## Keeping this page true

The roster behind `tc --help` is the executable truth. A change that adds, removes or alters a `tc` verb, subcommand or flag updates this page in the same change. `test/release-docs-parity.test.js` compares the two on every pull request, also one that changes only documents, and names each command or flag that one side lacks. `docs/cli-help-index.json` says which section describes each verb.
