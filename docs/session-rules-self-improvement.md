# Session rules & the self-improvement loop (D1, #347)

Session rules are durable **per-project behavioral directives**: `startup` rules inject
into the project's harness config at session launch, cross-model; `wrap` rules inject
into the wrap pipeline's ai-content prompts. They are distinct from `learnings`
(AI-accumulated observations), from the structured core/extension toggles, and from the
Global rules document (`data/global-rules.md`) — which is where cross-project directives
belong. (An earlier hidden global tier of `session_rules` rows was retired in the Phase A
settings cleanup.)

- **D1a** — the store + cross-model launch injection + CRUD + a global-rules UI.
- **D1b** — the self-improvement loop: version history + rollback, learnings→rule
  promotion, autonomous edits for safe/non-conflicting cases, conflict-surfacing, and an
  independent **Critic gate** for conflicting/autonomous edits.

This doc is the **canonical, git-tracked** reference. Everything under `.claude/` is ignored
except `settings.json`, which carries the plugin install reference (#833), one hook that warns
when Prawduct did not load (#4366), and nothing machine-specific — TangleClaw's SessionStart hooks live in the ignored
`.claude/settings.local.json` (#1022). So the paste-able priming copy at
`.claude/priming/d1b-rule-review.md` is still per-clone and points here.

## Data model

- `session_rules` — `id`, `project_id` (required at the API/store layer — the global
  NULL-project tier was retired; the column stays nullable pending the Admin Fleet Settings
  surface, which plans master-scoped rows on this machinery),
  `content`, `enabled`, `created_by` (`operator` | `ai`), nullable `owner` (auth seam),
  nullable `source_learning_id` (provenance for promoted rules), timestamps.
- `session_rule_versions` — a full snapshot after **every** mutation (`create` / `update` /
  `delete` / `restore`). `version_no` is monotonic per rule; `rule_id` is a logical
  reference (no FK cascade) so **history survives a rule's deletion** for audit.
- `learnings` — `id`, `project_id`, `content`, `tier`, `source_session`,
  `confirmed_count`, timestamps. Rows are the raw material the promote loop turns into
  rules. `tier` is one of `provisional` | `active` | `reference` | `archived`
  (`store.js`'s `setTier` validator is the authority; there is deliberately no CHECK
  constraint, so `create` will accept any string — pass a valid tier). Only `active`
  learnings are injected into a session prime, and only `active` ones are eligible to
  become rule proposals.
- `session_rules.status` — `proposed` | `active` | `rejected` | `retired` (#569, #1709).
  **Orthogonal to `enabled`**: `enabled` is the operator's on/off switch for a rule they
  own, `status` is how far the rule has got through review and force. Only `active` is
  ever injected — by the launch prime, the Admin-PM, or the wrap's own prompts.
  Keeping `status` separate from `enabled` is what makes a REJECTED rule distinguishable
  from an unreviewed one; collapse them and the wrap re-proposes declined rules at every
  wrap that sees the same learning. Status moves only along `SESSION_RULE_TRANSITIONS`
  (below) — every other `(from, to)` pair is `400 INVALID_TRANSITION`.
- `session_rules.replaces_rule_id`, `superseded_by`, `retired_at`, `replacement_origin` —
  replacement/supersession provenance (#1696, #1709; see "Rule lifecycle" below).
- **A rule is named `Rule #<id>` everywhere** (#2029). Every surface derives the label from
  `session_rules.id`, never from the text: the Project Rules and Global rules lists, their
  Approve / Reject / Delete / toggle controls and status lines, the wrap drawer's proposal
  rows and summary, the `rule-proposal` step's detail, `tc rules`, the startup rules
  delivered to a session (inline, over the hook channel and in the launch step), the wrap
  rules in the wrap prompt, the Hard rules in the Admin-PM's instructions, the
  delivery ledger, and the operator-only refusal message. Admin-PM's shipped baseline,
  used only when no Hard rule is stored, has no id and renders as written. Every rule object from the API
  carries `label` (`"Rule #<id>"`). The authored text is displayed after the label; when it
  opens with a `RULE #<id> — ` prefix naming the **same** rule, that prefix is dropped from
  the display so the label is not doubled. Exactly one such prefix is dropped. A prefix naming a
  **different** id stays visible and is flagged: a *text says #<n>* badge on the lists and the
  wrap drawer, and `text says #<n>, not this rule` in `tc rules`
  (`lib/rule-label.js#authoredIdMismatch`). A number later in the text is a reference, not a claim,
  and is not flagged. Stored text is never changed, and approval still compares
  the stored text (#1053). Rules: `lib/rule-label.js` for the server, mirrored by
  `public/api-helper.js#tcRuleLabel` / `#tcDisplayRuleText` for the pages
  (`test/rule-label-drift.test.js` holds them together). A "superseded" rule **is** now
  a stored state as of #1696/#1709 — `retired`, with `superseded_by` pointing at its
  replacement where one exists — not, as before that work, an active rule the operator
  merely disabled (see "Rule lifecycle" below). It is labelled like any other.

## Rule lifecycle: retirement and replacement (#1696, #1709)

An active project rule governs sessions until an operator takes it out of force — by
**retiring** it directly, or by **replacing** it with an approved amendment. Neither
path lets AI authorship unilaterally change what governs a session; both still require
the operator's approval.

### Status transitions

`session_rules.status` moves only along this allow-list (`SESSION_RULE_TRANSITIONS` in
`lib/store/session-rules.js`, mirrored here — `test/session-rule-lifecycle.test.js` holds the two
together so they cannot drift):

```js
const SESSION_RULE_TRANSITIONS = {
  proposed: ['active', 'rejected'],
  rejected: ['active'],
  active: ['active', 'retired'],
  retired: ['active']
};
```

6 of the 16 possible `(from, to)` pairs are allowed; the other 10 are `400
INVALID_TRANSITION`, including `active → rejected` (a governing rule is retired, never
declined — only a still-pending proposal can be rejected) and creating a rule already
`retired` (nothing can be born dead). `active → active` is the no-op approval path
(`restoreOnly`) and `retired → active` is restore.

### Retiring an active rule

`PUT /api/session-rules/:id/status {status:'retired'}` — the operator only, and
password-gated like approval (an Architect ruling: taking a governing rule out of force
is the same weight of decision as putting one into force). **The password check runs
BEFORE the rule is looked up**, so a wrong or absent password answers identically
whether the target rule exists or not — a refused caller learns nothing about the rule,
an asymmetry deliberately different from the approval path (which resolves the caller
first, per main's existing precedent there).

A retired rule's text is frozen: `PUT /api/session-rules/:id` and
`POST /api/session-rules/:id/restore` both refuse a content change on a retired rule
with `409 RULE_RETIRED` — restore it to `active` first. This closes the
retire → edit → restore → switch-on hole: without it, a retired rule's text could be
rewritten while retired and then reactivated with text no operator ever approved.

### Restoring a retired rule

`PUT /api/session-rules/:id/status {status:'active'}` on a `retired` rule — the
operator only, no password required (restoring is the operator choosing to let
something govern again, not taking anything out of force). **It always comes back
`enabled: false`** — switched off, never automatically live — so turning it on is a
separate, deliberate act.

### Replacement and supersession

A new rule may name the active rule it replaces: `replacesRuleId` on
`POST /api/session-rules`, validated against the target (same project, same kind,
still `active`, no other pending replacement already naming it — `400
INVALID_REPLACES` otherwise). Approving a replacement **atomically** retires the rule
it names, in the same transaction (`replaced: {id}` on the response), or reports
`replacementSkipped: {id, reason}` when the target left force first (nothing to
retire, but the replacement still lands active). An **operator**-authored create with
`replacesRuleId` lands active immediately (this route never requests another status)
and retires its target the same way — so it carries the same delete-password gate as
retirement itself, checked before the target is looked up (Architect ruling A88; a
bound session's create always lands `proposed` regardless of `replacesRuleId`, so it
never reaches this side effect and is never asked for a password here).

At most one pending replacement per rule, enforced at both doors into a text change:

- A **second** replacement naming an already-pending target is `400 INVALID_REPLACES`
  at creation.
- An **edit or version rollback** of a rule that already has one pending is `409
  REPLACEMENT_PENDING` — approve or reject the first one before filing another
  (`pendingReplacementId` on the response names it).

Approving a replacement whose target moved out of reach between proposal and decision
is refused, not silently ignored:

- `409 REPLACEMENT_SUPERSEDED` — the target was already replaced by a **different**
  rule (two approved replacements of one rule would both govern).
- `409 REPLACEMENT_TARGET_INACTIVE` — an edit or rollback (`replacement_origin`
  `edit`/`restore`) whose target is no longer active; it has nothing left to change.

### Active-rule text changes defer to a proposal (#1696)

A content change to an **active, non-master** rule — through `PUT
/api/session-rules/:id` or `POST /api/session-rules/:id/restore` — no longer rewrites
it in place. It files a replacement proposal instead (`replacesRuleId` pointing at the
rule, `replacementOrigin` `edit` or `restore`) and answers `202` with
`replacementProposed`; the original rule is untouched and keeps governing its approved
text until that proposal is approved. This applies even to the operator's own edit —
authorship does not exempt a change to a governing rule from approval. A `proposed`
rule (one not yet active) is unaffected: its content still changes in place, `200`, no
proposal filed — it has nothing governing yet to protect. Admin-PM rules are outside this
contract; they keep their own confirmed-baseline path.

## Learnings ingestion (the DB writer, #466)

The `learnings` table is populated by the **`learnings-db-write`** wrap step
(`lib/wrap-steps/learnings-db-write.js`), which runs right after the AI-driven
`learnings-capture` step. `learnings-capture` has the AI append a
`## YYYY-MM-DD — <title>` entry to `.tangleclaw/memories/learnings.md` (the human-readable
log, the source of truth); `learnings-db-write` then parses that file's **today-dated**
entries, dedups by exact `content` against the project's existing rows (idempotent on wrap
retry), and inserts each via `store.learnings.create(... tier:'provisional' ...)`. The DB
rows are what `generatePrimePrompt` injects as "Active learnings" and what
`POST /api/session-rules/promote {learningId}` promotes into a rule. Before #466 nothing
wrote to the table, so both the prime injection and the promote loop were permanently empty.

## API

`projectId` is the project's **numeric id** (`GET /api/projects`), not its name — the
`/api/sessions/:project` routes address by name, this API does not. An unknown id is a
400 `INVALID_PROJECT_ID` on `POST`, `/promote`, `/conflicts`, `GET /api/session-rules`
and `GET /api/learnings` (#1121); a valid project with no rules returns `200 []`.

| Method & path | Purpose |
|---|---|
| `GET /api/session-rules?projectId=&kind=` | List rules |
| `POST /api/session-rules` `{content, projectId, createdBy?, replacesRuleId?, password?}` | Create (projectId required). #2013: the operator creates an active rule; a session bound to the project creates a proposal (`createdBy` is recorded as `ai` whatever the body says); anyone else is refused. `replacesRuleId` names the active rule this one replaces (#1696) — `400 INVALID_REPLACES` if the target cannot be honoured. For a bound session it files a replacement **proposal**; for the **operator** it lands active and retires the target immediately, so it needs the delete `password` too, checked before the target is looked up (Architect ruling A88) |
| `PUT /api/session-rules/:id` `{content?, enabled?}` | Update (snapshots a version). #2013: the operator only, except that a bound session may revise the text of its own project's still-proposed AI rule. `changedBy` is recorded from the caller, not the body. A content change to an **active, non-master** rule defers to a replacement proposal instead of applying in place — `202` with `replacementProposed` (#1696); a `retired` rule's content is frozen (`409 RULE_RETIRED`); a second change while one replacement is already pending is `409 REPLACEMENT_PENDING` |
| `DELETE /api/session-rules/:id` | Delete (snapshots a tombstone). #2013: the operator only, except that a bound session may withdraw its own project's still-proposed AI rule |
| `GET /api/session-rules/:id/versions` | Version history (newest first) |
| `POST /api/session-rules/:id/restore` `{versionNo}` | Roll back to a prior version. #2013: the operator only. Same #1696 deferral as the PUT above when the rollback would change an active rule's text (`202`/`replacementProposed`), the same `409 RULE_RETIRED`/`REPLACEMENT_PENDING` refusals |
| `POST /api/session-rules/promote` `{learningId, content?, projectId?}` | Promote a learning → rule (defaults to the learning's project). #2013: the operator as the caller, then the password |
| `POST /api/session-rules/conflicts` `{content, projectId?}` | Non-authoritative conflict-candidate signal |
| `PUT /api/session-rules/:id/status` `{status, expectedContent?, password?, changeReason?}` | #569 — approve (`active`) or decline (`rejected`) a proposal; #1709 — retire (`active`→`retired`) or restore (`retired`→`active`) a governing rule. Any other `(from, to)` pair is `400 INVALID_TRANSITION`. #1053 — an approval must carry `expectedContent`, the exact stored text the operator was shown: without it, `400 EXPECTED_CONTENT_REQUIRED`; when the rule no longer holds that text, `409 RULE_CONTENT_CHANGED` carrying `currentContent`, and nothing changes. A rejection needs no `expectedContent` and is never compared, and neither does a restore. The password gate is checked first on both approval and retirement, so a caller without it learns nothing about the rule — for retirement specifically, before the rule is even looked up (see "Rule lifecycle" above). #2013: approving/retiring needs the operator as the caller as well as the password; restoring needs the operator, no password; a bound session may decline its own project's still-proposed AI rule, and every other status move is the operator's. Approving a replacement proposal may also answer `409 REPLACEMENT_SUPERSEDED` or `409 REPLACEMENT_TARGET_INACTIVE` (see "Rule lifecycle" above) |
| `GET /api/learnings?projectId=&tier=` | #569 — list a project's learnings |
| `PUT /api/learnings/:id/tier` `{tier}` | #569 — operator override of a learning's tier. #2018: the operator only, because an active learning is rendered into the project's session primes |

### A rule change and the running session (#2273)

On Claude the session-start hook prints `.tangleclaw/session-rules-<n>.json` on every start,
including after a `/clear` and a compaction. The launch writes those files, and each of the six
routes above that can change the rules in force (`POST`, `PUT :id`, `DELETE :id`, `promote`,
`PUT :id/status`, `POST :id/restore`) rewrites them from the store after its write, so a cleared
session is re-delivered the rules in force at that moment: a rule approved mid-session is there,
a retired, disabled or deleted one is not. The files are rewritten when a `startup` rule enters or
leaves the set in force; a proposal, a `wrap` rule and an Admin-PM rule change nothing in
them. The rewritten block states how many rules are in force and when it was written.

The store stays the authority and `tc rules` reads it. The rule change never fails because of
the files. When they do not follow it, the route's success response carries `deliveryWarning`
and the server log says the same.

| Field | On | Type | When it is sent |
|---|---|---|---|
| `deliveryWarning` | the success response (`200`, `201` or `202`) of `POST /api/session-rules`, `PUT /api/session-rules/:id`, `DELETE /api/session-rules/:id`, `POST /api/session-rules/promote`, `PUT /api/session-rules/:id/status` and `POST /api/session-rules/:id/restore`, beside the fields the route already answers with | string: one or two sentences for a person to read, not a code | only when the change could move the rules in force **and** one of the two cases below holds. Otherwise the field is **absent** (not `null`, not an empty string), so test for its presence. An error response never carries it |

No screen shows `deliveryWarning` yet: it reaches a caller of the API and the server log.
Showing it in the dashboard is part of #2293. The two cases:

- **The files could not be rewritten.** They hold the earlier set (or, named as such, a set part
  new and part old) until the next launch of the project rewrites them.
- **The running session has no rules file, or no hook registered to print one.** A project
  launched with no rule in force has neither, and a refresh registers no hook, so the first rule
  approved for it mid-session is in force and is not re-delivered to that session after a clear
  until its next launch. The warning gives the count of rules in force. Delivering this case is
  #2293.

A refresh writes at most one file per rules hook registered for the project; a rule set that
outgrew them is named by id in the last file, with a pointer to `tc rules`. A session on an
engine that pulls its rules in the launch sequence re-reads them with `tc rules`; nothing is
rewritten for it.

### Checking the rule files (#4424)

The files can fall behind the store: a rewrite that failed half-way, a rule set that outgrew its
hooks, a file that went missing. So on Claude, with `silentPrime` on, one more session-start hook
runs on `startup`, `clear` and `compact`. `data/hooks/sessionstart-verify-rules-claude.sh` asks
`GET /api/tc/rules-check` once and prints one short text:

| Result | When | What it says |
|---|---|---|
| match | every file a registered hook prints holds exactly the rules in force | the time, the rule numbers and the set digest |
| mismatch | a rule is missing, has another text, is no longer in force or is named as not carried; a file is missing; the files are part new and part old | the rule numbers and files, and "Run `tc rules` before you act" |
| unknown | the launch is not verified, the server does not answer in time or not in the fixed form, a file or the project's settings cannot be read, a registered rules hook is not exactly one TangleClaw writes, the installed engine profile is not the one TangleClaw ships, a file is longer than one hook can hand over, or only the text around the rules differs, as after an update | the reason, and "Run `tc rules` before you act" |

The server renders the rules again with the functions the launch and the refresh use
(`lib/rules-check.js`) and compares whole files. To learn which files have a reader it looks at the
project's local and shared settings, and counts only the hooks TangleClaw itself writes. It answers
only the project's verified, current launch, and it writes nothing: no file, engine profile, ledger
row, receipt or readiness. The hook waits at most two seconds for the answer, does not try again, and
always ends with exit code 0.

What it does not do:

- It compares files at one moment. The hooks of one start run side by side, so it does not know what
  another hook printed. It does not show that anyone read the rules, and it attests no launch.
- It does not see a hook of someone else that prints a rule file in its own way, or hooks in the
  user's own settings outside the project.
- It covers this one hook. A Claude project with `silentPrime` off, and every Codex, Grok and
  Antigravity session, reads its rules by hand with `tc rules` (#4442).
- It changes nothing about the receipt of the startup delivery, which can still get lost (#4443).

## The automatic loop (#569)

Before this, the loop existed on paper only: nothing advanced a learning's tier, and
`promoteFromLearning` had a single caller — a route no UI invoked. So `## Active Learnings`
was empty on every project and rules never evolved.

1. **Capture** — `learnings-capture` writes the session's learnings to
   `.tangleclaw/memories/learnings.md`; `learnings-db-write` mirrors today-dated entries
   into the `learnings` table at `tier:'provisional'`.
2. **Recur** — when a later wrap records the *same* learning, `learnings-db-write`
   recognises it and confirms it. Recognition uses a **date-independent key** (the stored
   entry's own `## YYYY-MM-DD` heading is stripped, then whitespace and case normalized),
   because otherwise a repeated learning never matches its earlier self. The match is exact
   after normalization rather than fuzzy: a confirmation puts a learning in front of every
   future session, so a false match is worse than a missed one.
3. **Advance** — a learning seen on two different days becomes `active` and is injected
   into the next session's prime. Two sightings is the bar deliberately: `learnings.confirm`
   promotes at 2 *confirmations* (three sightings), which for exactly-matching normalized
   text almost never happens, so deferring to it would leave the gate shut.
4. **Propose** — the `rule-proposal` wrap step turns each active learning that has no rule
   yet into a `status:'proposed'` rule, carrying `source_learning_id` for provenance. It
   proposes the learning's own text; it does not ask an AI to invent rule wording, so every
   proposal traces to a specific row and needs no second unverifiable round-trip.
5. **Decide** — the operator approves or rejects. Both are recorded as versions. A rejected
   proposal is never re-proposed, which is why rejection is a recorded state rather than a
   delete.

   The review surface is the **wrap drawer**: when the `rule-proposal` step proposed
   anything, its results render as a decision widget — one row per proposal with editable
   text plus Approve / Reject. Approve saves any edit *first*, then flips the status
   (password-gated, replaying the password the wrap modal already collected; a 403 reveals
   an inline password input). The approval names the exact text it approves (#1053): if
   the rule changed after the drawer rendered, the server refuses, and the row shows the
   current text for a fresh decision. Reject needs no password. The step's row also reports the
   provisional-learnings backlog ("N provisional learnings building recurrence") so a
   young loop is distinguishable from a dead one.

   The drawer widget renders only the wrap that just ran, so the **Project Rules list**
   (Settings modal) is the *durable* decision surface: pending proposals appear there with
   a `Proposed` badge, an inert enabled-toggle, and their own Approve / Reject buttons —
   deliberately in place of Delete, because deleting a proposed row would erase the
   recorded decision and re-arm re-proposal at the next wrap. Approve there is gated by
   the same operator password (revealed inline on 403), and names the exact text the row
   showed (#1053): if the rule changed after the list rendered, the server refuses and the
   list is redrawn with the current text. Rejected rules don't render in
   the list (the record lives in the DB and the rule's version history, not the working
   list).

**The gate, stated once:** AI authorship cannot produce a governing rule on its own say-so.
`createdBy` records *authorship*, not *authority* — a rule promoted from a learning is
genuinely AI-authored, yet an operator pressing Promote must produce a live rule. Authority
is therefore carried separately, and the property is enforced at **both** doors into
`active` — creation and status change — because a gate on one entrance is not a gate.

**What that does and does not guarantee.** In the store the property is absolute: no code
path reaches `status:'active'` from AI authorship without authority being passed explicitly,
and `setStatus` refuses `changedBy:'ai'` outright.

Over HTTP, every route that creates or changes a rule first establishes WHO is calling (#2013),
using the caller model every operator-only project route uses (`sharedDocsAccess.resolveAccess`,
#1752):

- **The operator** (an authenticated dashboard session) may create a governing rule, and edit,
  disable, delete, restore, approve or reject any rule, promote a learning, and restore the
  Admin-PM's default rules.
- **A session bound to the project** (its `x-tangleclaw-project-id` and `x-tangleclaw-launch-id`
  headers, verified against a live launch) may propose a rule for its OWN project, and revise,
  withdraw or decline an AI proposal in that project, the wrap's included, while it is still
  `proposed`. What it creates is
  recorded as `createdBy:'ai'` and lands `proposed`, whatever the body claims. Once the operator
  approves a proposal, the session that wrote it has no more rights over it than any other.
- **Anyone else** — no binding, a binding that does not verify, another project's session, the
  Admin-PM — changes nothing, and is told why (`PROJECT_BINDING_REQUIRED`,
  `PROJECT_BINDING_INVALID`, `OTHER_PROJECT`, `PROJECT_READ_ONLY`, `OPERATOR_ONLY`).

Attribution follows the caller: `changedBy` in a rule's version history is `operator` for the
operator and `ai` for a session, never a value read from the request body. Before #2013 a body
could claim either, and an omitted field was recorded as the operator's.

Approval (`PUT /api/session-rules/:id/status` with `status:'active'`) and
`POST /api/session-rules/promote` also keep the **operator password** (`checkDeletePassword`).
That password is only real protection when one is configured, but neither route rests on it
alone any more: a session, or any caller that is not the operator, is refused before the password is
consulted.

**The remaining boundary, stated rather than glossed.** When the auth gate stands down (no
admin account exists yet), `resolveAccess` accepts a same-origin, browser-shaped request as the
operator, and a local process can forge those headers. That is the posture of every
operator-only route on such an install, not something peculiar to rules; once an admin account
exists, the operator is an authenticated session and it does not apply.

`findConflictCandidates` / the `/conflicts` route return active in-scope rules sharing
significant token overlap with a proposed edit. This is a **hint of what to compare**, NOT
a conflict verdict — per the ratified design, conflicts are surfaced for human judgment and
**never auto-resolved**.

## The Critic gate (in-session agent capability)

Conflicting or autonomous (AI-authored) edits must pass an **independent Critic pass**
before they land. The Critic is the `/prawduct:critic` skill — an **in-session agent
capability**; TC's server cannot summon one. On a non-Claude harness there is no in-session
Critic: **fall back to discussion + operator decision**.

### When the gate fires (proportional)
- **Conflicting** edit (`/conflicts` returns candidates, or the AI judges a conflict), OR
- **Autonomous** edit (`createdBy:'ai'`, including `promoteFromLearning`).

Trivial, non-conflicting, **operator-authored** edits skip the gate.

### Procedure (validated empirically against Prawduct 2.1.5)
1. **Detect candidates** via `POST /api/session-rules/conflicts` — a non-authoritative hint,
   not a verdict. Form your own judgment.
2. **Stage the proposal as a git-TRACKED scratch file** (e.g. repo root
   `./.d1b-proposed-rule.md`) — NOT under `.prawduct/` (gitignored → invisible to the
   Critic's `git diff`/`git status`). Include the existing in-scope rules (context), the
   proposed edit, and the three review questions (conflict? weakens a safeguard?
   over-broadens beyond the triggering learning?).
3. **Snapshot** the findings file so a build chunk's record isn't clobbered:
   `cp .prawduct/.critic-findings.json /tmp/critic-findings.bak` (if present).
4. **Invoke** `/prawduct:critic chunk` (Skill tool) — it reviews the staged file.
5. **Capture** `.prawduct/.critic-findings.json` (`findings[]`, `summary`, severities).
   BLOCKING ⇒ do not land; surface to the operator with the findings attached.
6. **Restore** the snapshot and **delete** the scratch file.
7. **Surface = discussion OR decision** (not a forced menu): prose conversation and/or an
   `AskUserQuestion`. Never auto-resolve. Whatever the operator lands is applied via the
   API and auto-versioned.

### Apply paths (all auto-snapshot a version)
A session sends its launch headers (`x-tangleclaw-project-id`, `x-tangleclaw-launch-id`) on
every one of these; without them it is refused.

- New AI rule: `POST /api/session-rules {content, projectId}` — lands `proposed`, authored `ai`
- Promote: `POST /api/session-rules/promote {learningId, ...}` — the operator, with the password
- Edit: `PUT /api/session-rules/:id {content}` — a session only on a still-proposed AI rule in its project;
  enabling, disabling and every edit to a governing rule are the operator's. An edit to a
  governing (active) rule files a replacement proposal rather than applying in place (#1696)
- Roll back: `POST /api/session-rules/:id/restore {versionNo}` — the operator; same deferral
  as Edit above when rolling an active rule back to different text

## Rule kinds + the wrap-rule self-critique trigger (CC-6, #381)

CC-6 added a **`kind`** discriminator to `session_rules` so the per-project **Project
Rules modal** can host multiple rule kinds. The self-improvement engine documented above
is unchanged — CC-6 only widens what it can sink into. (The original third kind, `mode`,
was retired in the Phase A settings cleanup: harness posture is now the structured
`defaultLaunchMode` + `showLaunchModePicker` project settings, not free-text rules.)

| kind | When it applies | Injected? |
|---|---|---|
| `startup` (default) | session start — custom priming | **yes** — on engines with a silent-prime channel, on their own SessionStart hook (`## Project Rules`), sharded when they outgrow one channel, with a `## Rules delivery` manifest in the prime pointing at them; on engines without one, in the **governance step of the launch sequence**, which serves them in full and records that they were read, with a `## Rules delivery` pointer in the prime (#1584 — `launchSequence.pasteRules`, default `pull`). A launch with no sequence still gets them inline in the prime, as before (#749) |
| `wrap` | wrap time — custom wrap behavior + the self-learning sink | **yes**, into the wrap pipeline's ai-content prompts (`## Project wrap rules`) |

- The launch-injection query (`listActiveForProject`) filters to `kind='startup'`. Rows
  predating CC-6 backfill to `startup`, so injection behavior is unchanged.
- **Both kinds are now assembled the same way (#595):** plain string concatenation into
  the prompt at assembly time — `sessions.buildStartupRulesSection` at launch,
  `_appendWrapRules` at wrap — rather than being written into a config file whose
  generation can be skipped. (The *transport* still differs afterwards: the startup
  prime reaches Claude via `.tangleclaw/session-prime.md` + the SessionStart hook, while the
  RULES themselves ride a separate SessionStart hook reading
  `.tangleclaw/session-rules-<n>.json` (#749) so neither payload can displace the other; on
  other engines they are pulled with `tc start next` as the launch sequence's governance step,
  or pasted into the pane when that project set `launchSequence.pasteRules` to `paste` or the
  launch has no sequence (#1584). What changed is that assembly no longer depends on
  owning the engine's config file.) Startup rules previously
  travelled inside the generated engine config file, which `writeEngineConfig` then skipped
  wholesale for plugin-governed projects (#1021 has since narrowed that skip to an
  operational block — rules deliberately stay out of it); the tier therefore delivered
  nothing on every governed project while still accepting writes. Each launch now records the outcome in
  the `session_rule_deliveries` ledger (`GET /api/session-rules/deliveries`; the newest five
  rows also render in the Settings modal's **Rule deliveries** block under the Project Rules
  lists, which says "Deliveries unknown" and why when the read fails), including
  attempts that did **not** arrive — without those rows a severed channel is
  indistinguishable from a project that simply has no rules.
- `POST /api/session-rules` and `/promote` accept `kind`; `GET /api/session-rules?kind=`
  filters; `/conflicts` accepts `{kind}` so a proposed wrap rule is only compared against
  other wrap rules. An invalid kind is a 400.

### The wrap-time trigger
At wrap, the AI may notice a recurring wrap-process improvement (e.g. "this project always
needs a lint pass before the wrap commit"). It proposes a **`kind='wrap'`** rule. Because
this is an **autonomous (AI-authored) edit**, it goes through the **same Critic gate** as
any `createdBy:'ai'` edit (procedure above) and is **surfaced user-gated** — never
auto-applied. Apply path: a session proposes it with `POST /api/session-rules {content, projectId,
kind:'wrap'}` and its launch headers, or the operator promotes a learning with
`/promote {learningId, kind:'wrap'}`. The accepted rule lands in the
project's **Wrap rules** box in the Project Rules modal and is auto-versioned like any other.

This keeps the contract's "self-improvement suggestions are user-gated, never auto-applied,
and rare/high-signal" rule intact — CC-6 reuses D1b's engine rather than adding a second one.

## Critic-gate provenance on the version snapshot (SR-7K2P)

**Status: built (2026-07-08). Schema v24; `critic_gate` on `session_rule_versions`.**

### Problem
Today "was this AI/autonomous edit actually gated?" is only *inferable* — cross-reference
`changed_by='ai'` on the version snapshot against the activity log and trust the procedure
was followed. There is no explicit, durable proof on the edit itself. This makes the
self-improvement loop's central safeguard (the Critic gate) unauditable without detective work.

### Constraint (why this is *attestation*, not *verification*)
The Critic gate is an **in-session AI capability** — "TC's server cannot summon one" (see
"The Critic gate" above). The server never witnesses the Critic run; the AI runs
`/prawduct:critic`, reads `.critic-findings.json`, and only then calls the apply-path API.
So the provenance is necessarily an **attestation the AI supplies at apply-time**. The
requirement is to **record** that attestation, **not enforce/verify** it (enforcement is
architecturally impossible here). An operator who audits still relies on the attestation's
honesty — but it becomes explicit and queryable rather than implicit.

### Design (decided)
- **Data model.** Add one column to `session_rule_versions` (the per-mutation snapshot — the
  natural home for per-change provenance; the current rule's gate status = its latest
  version's value, so nothing is duplicated onto `session_rules`):

  `critic_gate TEXT NOT NULL DEFAULT 'unknown' CHECK (critic_gate IN ('passed','not-required','unknown'))`

  The three states are deliberately distinct (a bare boolean can't separate them):
  | value | meaning |
  |---|---|
  | `passed` | AI/autonomous edit that the AI attests passed the Critic gate |
  | `not-required` | operator-authored (or trivial, non-conflicting) edit that legitimately skips the gate |
  | `unknown` | backfilled legacy row, or an AI edit applied with no attestation (honest "we don't know") |

  Schema bump **v23→v24**, table-rebuild migration mirroring SR-3MW8's `op` CHECK (SQLite
  can't `ALTER TABLE ADD CHECK`), preserving every row and defaulting existing rows to
  `unknown`, with a `sqlite_master` postcondition.

- **Writer default mapping** (`_snapshotSessionRule`): derive from author unless the caller
  supplies an explicit value — operator-authored → `not-required`; AI-authored → caller's
  attested value, else `unknown`. (A landed AI edit *should* be `passed` since BLOCKING ⇒
  don't land, but the writer never assumes — absence is honestly `unknown`.)

- **API.** The four apply paths accept an optional `criticGate` (enum-validated, 400 on a
  bad value): `POST /api/session-rules`, `PUT /api/session-rules/:id`,
  `POST /api/session-rules/promote`, `POST /api/session-rules/:id/restore`.
  `GET /api/session-rules/:id/versions` returns `critic_gate` per version.

- **UI.** The version-history surface shows a per-version badge (`✓ Critic-reviewed` /
  `— not required` / `? unknown`).

### Out of scope
Server-side enforcement/verification of the gate (impossible — see Constraint); version-history
pruning (SR-5T1J — now shipped, see below); any change to the gate procedure itself.

## Version-history pruning / retention (SR-5T1J)

**Status: built (2026-07-08). Keep-last-N-per-rule, pruned on write.**

### Problem
`session_rule_versions` appends a full snapshot on **every** mutation and never removes one, so
the table grows without bound. Harmless for a single operator today, but the self-improvement
loop's autonomous edits (`createdBy:'ai'`, incl. the CC-6 wrap-rule self-critique sink) are
exactly the high-edit-volume trigger the D1b Critic named — under frequent AI-proposed edits a
single rule can accrue arbitrarily many versions.

### Design (decided — operator-ratified 2026-07-08)
- **Policy: keep the newest `N` versions per `rule_id`, pruned on write.** After each snapshot
  insert, `_snapshotSessionRule` trims that rule's history to the newest `N`. Self-maintaining
  (no cron / wrap step), amortized O(1) on an indexed `rule_id`, and it bounds **row count**
  directly — the failure mode named — regardless of edit velocity (an age window would let a
  fast-churning rule stay unbounded inside the window).
- **`N` = `SESSION_RULE_VERSION_RETENTION` = 200**, a module constant (no config-UI surface —
  proportional to a watch-item). A value **≤ 0 disables pruning** (keep all — full audit). The
  `_setSessionRuleVersionRetention(n)` seam mirrors `_setBasePath`/`_setBundledGlobalRulesPath`
  for tests/embedders.
- **What is always preserved.** Pruning removes only versions **older than** the `N`-th newest
  (by `version_no`). So every restore target inside the window, the rule's **current** state
  (its latest version), and a deleted rule's **tombstone** (`op='delete'`, which is that rule's
  latest version) survive. `version_no` stays monotonic (`MAX(version_no)+1`); pruning leaves
  harmless gaps because `restore` looks a version up by **exact** `version_no`, never by
  position.

### Accepted trade-off
Restoring to a version older than the retention window is no longer possible — that snapshot is
gone (a `Version <n> not found` `NOT_FOUND`, the same error as any absent version). With `N=200`
the restore window is deep; an operator who needs unbounded audit sets `N=0`. Git history, the
`CHANGELOG`, and the `activity` log remain the durable record beyond the window.

### Out of scope
Age-based or configurable-via-UI retention; pruning across rules (the bound is intentionally
per-rule); recovering pruned versions.

## A checkout's own lessons files (#4365)

These are a third thing beside `session_rules` and the `learnings` table: short rules that a
checkout keeps for its own Claude sessions in `.claude/rules/learnings/`. The folder is git-ignored,
and nothing in it may ever be tracked: a merge that brings a tracked file of the same name overwrites
the ignored one without a word. Claude loads `core.md` into every session, and any other file only
when it reads a file that the `paths:` globs at its top match. A file without `paths:` is always
loaded.

Because every session pays for these files, `scripts/lessons-check.js` holds them to a shape:

| What | Limit |
|---|---|
| `core.md` | 12 KB, and no `paths:` |
| any other file | 16 KB, and every glob in `paths:` matches a tracked file |
| a rule | one line, `- **L-<number>** <text>`, at most 250 characters |
| a number | one rule, and one detail |

The detail is the text behind a rule: what happened, and why the rule says what it says. It stands
under `## L-<number> <title>` in a folder outside the repository, which `core.md` names in a line
`Detail folder: <path>`. That folder can serve several checkouts, so a new number is the highest one
in the folder plus one, and the detail is written there before the rule.

The check is the first step of the push gate (`scripts/pre-push-gate.js`), the only place that sees
the checkout itself; CI never has these files.

- **No lessons, or a detail folder that is not named or not on this machine:** it says so and passes.
  Without the folder, everything else is still checked.
- **Details whose rule is not in this checkout:** it says how many, and passes.
- **Faults in a checkout that was never in order:** it warns.
- **Faults in a checkout that was in order once:** it blocks the push. The first run without a fault
  leaves the file `.within-limits` beside the lessons, and that is how it knows.

It never prints the text of a rule. To run it by hand: `node scripts/lessons-check.js`.

## Known upstream gaps (escalated to the Prawduct developer)

The Critic is git-anchored (no inline/DB artifact-review mode) and writes to a single fixed
findings path. The stage-as-tracked-file + snapshot/restore pattern above is the workaround
until/if upstream adds an artifact-review mode and/or an output-path override. See
`.claude/plans/d1b-self-improvement.md` for the full question set.
