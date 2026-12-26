# Stand up a multi-agent TangleClaw development fleet

Tier 2. Owner: the operator. Steps 1, 4 and 7 create directories; steps 5–11 mutate durable
TangleClaw state. **Step 3 is a live cutover of the host's control-plane daemon — it is the only
step that interrupts the running fleet, and the only one with a rollback of its own (3b).**

**This provisions a fleet that develops TangleClaw itself**, or a compatible fork. It is not a
generic fleet procedure: phase 1 repoints `com.tangleclaw.server`, which only makes sense when the
product *is* the control plane. A fleet building some other product needs a shared runtime only if
that product has one, and its launch mechanism will not be this.

## When to use this

You are starting a TangleClaw development project that several agents will work on at once — a PM,
an Architect, some Builders, a PR reviewer — on a machine that already runs TangleClaw.

**Not this runbook:** adding one agent to a fleet that already exists — see
[Adding one agent later](#adding-one-agent-later).

## Before you start

- `echo $TANGLECLAW_API` prints a URL. If it is empty you are not in a launched pane.
- Choose the fleet prefix now (`Acme` below). **Renaming a project later rotates its switchboard
  workspace id and silently orphans mail sent to the old one.**
- Phase 1 is the recommended first phase and a **hard gate before concurrent Builder dispatch or
  any smoke test against the shared server**. Naming projects, writing canon, provisioning agents
  and isolated work that does not touch the shared runtime may precede it.

## Phase 1 — the shared runtime

1. Clone into a directory **no agent will ever work in**:
   `git clone https://github.com/Jason-Vaughan/TangleClaw.git ~/Documents/Projects/Acme-Core`
   Expected: the final line reads `Resolving deltas: 100% (…), done.`

2. Record what you are about to change, and back it up to **one named file**. Absolute paths only —
   launchd does not expand `~`, and neither does PlistBuddy inside a quoted argument:

   ```sh
   CORE_DIR="$HOME/Documents/Projects/Acme-Core"
   PLIST="$HOME/Library/LaunchAgents/com.tangleclaw.server.plist"
   BACKUP="$PLIST.bak.$(date +%Y%m%dT%H%M%S)"
   cp -p "$PLIST" "$BACKUP" && cmp "$PLIST" "$BACKUP" && echo "BACKUP_OK $BACKUP"
   OLD_WD=$(launchctl print gui/$(id -u)/com.tangleclaw.server | grep 'working directory'); echo "$OLD_WD"
   curl -fsS -o /dev/null -w 'health %{http_code}\n' "$TANGLECLAW_API/api/health"
   ```
   Expected — all of:
   - `BACKUP_OK` followed by the backup path (`cmp` printing nothing means it matched)
   - the `working directory` line names the **current** checkout — this is your rollback target
   - `health 200`

   **Abort if `BACKUP_OK` did not print, or health is not 200.** Do not cut over onto an already
   broken runtime — afterwards you cannot tell your damage from what was there.

3. **Cut over. This stops the daemon the whole fleet depends on.** Validate a *candidate* copy and
   only then replace the live plist — PlistBuddy edits in place, so validating after the edit
   leaves an invalid live plist on disk:

   ```sh
   CAND="$(mktemp -t tcplist)" && cp -p "$PLIST" "$CAND" \
     && /usr/libexec/PlistBuddy -c "Set :WorkingDirectory $CORE_DIR" "$CAND" \
     && plutil -lint "$CAND" \
     && cp -p "$CAND" "$PLIST" && echo "PLIST_REPLACED"
   ```
   Expected: `plutil -lint` prints `… : OK`, then `PLIST_REPLACED`.
   If either is missing: the live plist is untouched and the daemon is still up — fix the candidate
   and repeat this step. Do not proceed.

3a. Reload, then poll until both conditions hold or the window expires:

   ```sh
   launchctl bootout gui/$(id -u)/com.tangleclaw.server 2>/dev/null
   launchctl bootstrap gui/$(id -u) "$PLIST"
   for i in $(seq 1 30); do
     WD=$(launchctl print gui/$(id -u)/com.tangleclaw.server 2>/dev/null | grep 'working directory')
     HC=$(curl -s -o /dev/null -w '%{http_code}' "$TANGLECLAW_API/api/health")
     case "$WD:$HC" in *Acme-Core*:200) echo "CUTOVER_OK"; break;; esac
     sleep 1
   done
   ```
   Expected: `CUTOVER_OK` within the loop.
   If the loop ends without it: **roll back now with step 3b.**

3b. **Rollback.** Best-effort bootout — the job may be absent if the bootstrap failed, and that is
   not an error here:

   ```sh
   launchctl bootout gui/$(id -u)/com.tangleclaw.server 2>/dev/null
   if cp -p "$BACKUP" "$PLIST" && plutil -lint "$PLIST"; then
     launchctl bootstrap gui/$(id -u) "$PLIST"
     for i in $(seq 1 30); do
       WD=$(launchctl print gui/$(id -u)/com.tangleclaw.server 2>/dev/null | grep 'working directory')
       HC=$(curl -s -o /dev/null -w '%{http_code}' "$TANGLECLAW_API/api/health")
       if [ "$WD" = "$OLD_WD" ] && [ "$HC" = "200" ]; then echo "ROLLBACK_OK"; break; fi
       sleep 1
     done
   else
     echo "BACKUP_INVALID — stop here, do not bootstrap, call the operator"
   fi
   ```
   Expected: `ROLLBACK_OK`.
   If `BACKUP_INVALID` printed: nothing further in this block ran, and the daemon is down with an
   unusable backup. Stop and call the operator — do not improvise a plist.
   If the loop expired with neither: the old runtime did not come back. Stop and call the operator.

   > The poll matches 3a's deliberately: an immediate `launchctl`/`curl` can report failure while
   > the old server is still starting, and a rollback that reports false failure invites a second,
   > worse intervention.

   Do not re-attempt the cutover until you know why it failed.

## Phase 2 — the agents

4. Resolve the configured projects directory, then clone one per role into it. Do not assume
   `~/Projects` — that is only the default for a new install (older installs may have
   `~/Documents/Projects`), and the store records a tilde it does not
   expand for you:

   ```sh
   PROJECTS_DIR=$(curl -fsS "$TANGLECLAW_API/api/config" \
     | python3 -c 'import json,sys;print(json.load(sys.stdin)["projectsDir"])')
   PROJECTS_DIR="${PROJECTS_DIR/#\~/$HOME}"
   case "$PROJECTS_DIR" in /*) [ -d "$PROJECTS_DIR" ] && echo "PROJECTS_DIR_OK $PROJECTS_DIR";; esac
   ```
   Expected: `PROJECTS_DIR_OK` followed by an absolute path that exists.
   If nothing prints: the path is relative or missing — resolve it with the operator before cloning.

   ```sh
   for role in PM Architect Builder1 Builder2 Builder3 Reviewer; do
     git clone https://github.com/Jason-Vaughan/TangleClaw.git "$PROJECTS_DIR/Acme-$role" || break
   done
   ```
   Expected: six clones, each ending `done.` The `|| break` stops the loop on the first failure
   rather than leaving a half-built fleet behind a wall of output.

> **Steps 5 and 6 are the operator's, in the dashboard.** Attaching a directory as a project is
> operator-only, and so is changing a project other than your own (#1752): from a pane, `curl`
> gets `403 OPERATOR_ONLY` or `403 OTHER_PROJECT` whatever it sends. The checks below read only
> the public roster, which any pane may.

5. Attach each directory as a project — **attach, not create.** Creating a project makes and
   scaffolds its own directory, so it cannot take one that already holds a clone. In the
   dashboard, each clone from step 4 shows as an unregistered card; press its **Attach** button.
   Then, from any pane:

   ```sh
   curl -fsS "$TANGLECLAW_API/api/projects" \
     | python3 -c 'import json,sys;print(sorted(p["name"] for p in json.load(sys.stdin)["projects"] if p["name"].startswith("Acme-") and p["registered"]))'
   ```
   Expected: the six `Acme-<role>` names.
   If one is missing: its card still shows **Attach**. A name that is already registered cannot be
   attached twice — pick another name and re-clone for that role.

6. Set each project's engine, because attach resolves the installed default rather than your
   intent: open each project's **Settings** in the dashboard and choose the engine.
   Expected: `curl -fsS "$TANGLECLAW_API/api/projects" | grep Acme-` shows the engine you chose.

## Phase 3 — canon and guardrails

> **Steps 7 and 8 are the operator's, in the dashboard.** Creating, changing or deleting a group
> and its members is operator-only (#1626): from a pane, `curl` gets `403 OPERATOR_ONLY` whatever
> it sends. Reading a group needs the pane's binding, and shows only groups its project is in, so
> run the checks below from a pane of one of the **fleet** projects, once step 8 has added it:
>
> ```sh
> BIND=(-H "x-tangleclaw-project-id: $TANGLECLAW_PROJECT_ID" -H "x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID")
> ```

7. Create the canon directory, then the group. **Absolute path — the store does not expand `~`:**

   ```sh
   mkdir -p "$HOME/Documents/Projects/Acme-Shared"; echo "$HOME/Documents/Projects/Acme-Shared"
   ```
   In the dashboard's Groups panel, create a group named `Acme-Shared` and paste the printed path
   as its shared directory.
   Expected: the group's row shows that path under its name.

   `tc fleet provision` puts new seats in `Acme-Shared` by itself. A fleet whose group has another
   name says which one: `tc fleet provision --member Acme-<role> --shared-group <name or id>`.

8. In the same panel, add every project from step 5 to the group. Then, from a fleet project's pane:

   ```sh
   GID=$(curl -fsS "$TANGLECLAW_API/api/groups" "${BIND[@]}" \
     | python3 -c 'import json,sys;print(next(g["id"] for g in json.load(sys.stdin)["groups"] if g["name"]=="Acme-Shared"))')
   curl -fsS "$TANGLECLAW_API/api/groups/$GID/members" "${BIND[@]}"
   ```
   Expected: the members list names all six, and the group's `sharedDir` (`GET /api/groups/$GID`)
   is the absolute path from step 7.
   If `GID` is empty: this pane's project is not in the group yet — add it, or use another fleet pane.

9. Put the fleet canon (`.md` files) in the shared directory, then register it with the group's
   **Sync** button in the dashboard, or from the fleet pane:
   `curl -fsS -X POST "$TANGLECLAW_API/api/groups/$GID/sync" "${BIND[@]}"`
   Expected: the response names each `.md` file found.
   If it returns `"Group has no sharedDir configured"`: step 7's verification was skipped — go back.

10. Give **each** fleet project its own copy of the live-checkout rule naming `Acme-Core`, from the
    dashboard's rules panel. A pane can instead propose it for its own project with
    `POST $TANGLECLAW_API/api/session-rules` and `"${BIND[@]}"`; that lands `proposed`, and you
    approve it in the same panel. Only the operator can create a rule that governs sessions (#2013).
    Expected: `tc rules` in a launched pane of each project prints it as active.

    > Repeating it per project is correct, not duplication. Global Rules bind *every* project on
    this install, which this does not; a shared doc is canon, not a Project Rule. Until
    group-scoped rule enforcement exists, a binding fleet directive has to be carried per project.
    **Approving a replacement rule does not retire the one it replaces (#1696)** — disable the old
    one explicitly, or both are delivered and they will contradict each other.

10a. Nominate exactly **one Integration/Release Owner** — normally the Reviewer, if the operator
    assigns that duty. Set `releaseMode` on every project accordingly: the operator in each
    project's dashboard **Settings**, or each project from its **own** pane with
    `PATCH $TANGLECLAW_API/api/projects/Acme-<role>` and `"${BIND[@]}"` (a pane may change only its
    own project, #1752):

    | project | `releaseMode` | why |
    |---|---|---|
    | the release owner | `agent` **or** `operator` | either may author the bump — the difference is who is consulted, below |
    | every other project, **including PM and Architect** | `off` | they contribute changelog entries, never version files |

    **The mode names describe who is *consulted*, not how much is automated** — read them carefully,
    because `agent` does not mean unattended. (`auto`/`ask` are the pre-#1701 spellings; they still
    work, permanently aliased to `agent`/`operator` on read and write.)

    | mode | who decides |
    |---|---|
    | `agent` | the **AI**. The `release-recommendation` wrap step runs and its answer is weighed against the readiness verdict. If the two disagree, it escalates to the operator — neither overrules the other. It proceeds on its own only when readiness says `ready` and the AI does not say hold. |
    | `operator` | the **operator**. The wrap cuts only on an explicit Cut; the AI's view is demoted to a hint in the reason. |
    | `off` | nobody — the step stops before any of this. |

    In both `agent` and `operator` a decision made in the wrap modal wins outright, so the operator
    sees a confirmation either way. Pick `agent` when you want the agent's judgement in the loop,
    `operator` when you want every cut to be your own call.

    Verify against the group's **actual members**, not a name prefix, and read the mode from
    `GET /api/projects` — the PATCH response omits `releaseMode`, so it cannot confirm this.
    A pane can read only its **own** project's `releaseMode`: every other project's row reaches it
    as the public projection (`restricted: true`, no `releaseMode`). So the check runs in each
    member's pane, and the group's answer is the roll-up of what each pane reports.

    **In every member's pane**, check that pane's own mode:

    ```sh
    curl -fsS "$TANGLECLAW_API/api/groups/$GID/members" "${BIND[@]}" -o /tmp/tc-members.json
    curl -fsS "$TANGLECLAW_API/api/projects" "${BIND[@]}" -o /tmp/tc-projects.json
    python3 - /tmp/tc-members.json /tmp/tc-projects.json "$TANGLECLAW_PROJECT_ID" <<'EOF_SCRIPT'
    import json,sys
    members=json.load(open(sys.argv[1]))["members"]
    projects={p["id"]:p for p in json.load(open(sys.argv[2]))["projects"]}
    me=int(sys.argv[3])
    mine=projects.get(me)
    if mine is None or mine.get("restricted"):
        print("SELF_WRONG", {"reason":"this pane cannot read its own row; check BIND"}); sys.exit(1)
    mode=mine.get("releaseMode")
    print(f"SELF {mine['name']}: {mode}")
    for m in members:
        if m["id"]!=me: print(f"  {m['name']}: not readable from this pane")
    if mode in ("operator","agent"): print("SELF_OK owner")
    elif mode=="off": print("SELF_OK off")
    else: print("SELF_WRONG", {"releaseMode":mode}); sys.exit(1)
    EOF_SCRIPT
    ```
    Expected: `SELF <project>: <mode>`, the group's other members each as `not readable from this
    pane`, then `SELF_OK owner` or `SELF_OK off`. Not being able to read another member is not
    agreement: this pane has said nothing about them.
    `SELF_WRONG` means this pane's mode is not `off`, `operator` or `agent` (a `null` or unrecognised
    mode counts), or that the pane could not read its own row because `BIND` was not sent. Fix it
    before any Builder wraps.

    **Then roll up across the group.** Collect one `SELF_OK` line from **every** member that
    `GET /api/groups/$GID/members` lists. The group is right when **exactly one** of them is
    `SELF_OK owner` and every other is `SELF_OK off`. A member that has not reported yet still owes
    its line: the group is not checked until it does. The operator can instead read every member's
    mode in its dashboard **Settings**.

    **Optional, one step: from the Project Master's pane only.** On an install that runs a Project
    Master, the Master sees every row whole and can judge the whole group at once. Run this only in
    the Master's own pane, and only after `tc whoami` there prints
    `Launch binding: verified (this is the live Project Master's launch).` It sends that pane's own
    role and launch id, which TangleClaw exported into it. It works from no other pane: a project
    pane's launch id stays that project's whatever role it claims, so never send these headers from
    a Builder's or any other project's pane, and use the per-pane check above there.

    ```sh
    MASTER=(-H "x-tangleclaw-role: $TANGLECLAW_ROLE" -H "x-tangleclaw-launch-id: $TANGLECLAW_LAUNCH_ID")
    curl -fsS "$TANGLECLAW_API/api/groups/$GID/members" "${MASTER[@]}" -o /tmp/tc-members.json
    curl -fsS "$TANGLECLAW_API/api/projects" "${MASTER[@]}" -o /tmp/tc-projects.json
    python3 - /tmp/tc-members.json /tmp/tc-projects.json <<'EOF_SCRIPT'
    import json,sys
    members=json.load(open(sys.argv[1]))["members"]
    projects={p["id"]:p for p in json.load(open(sys.argv[2]))["projects"]}
    if any(p.get("restricted") for p in projects.values()):
        print("MASTER_NOT_VERIFIED: a row came back restricted, so this claim was not verified; use the per-pane check"); sys.exit(1)
    missing=[m["id"] for m in members if m["id"] not in projects]
    rows=[(m["name"], projects[m["id"]].get("releaseMode")) for m in members if m["id"] in projects]
    for n,mode in rows: print(f"  {n}: {mode}")
    owners=[n for n,mode in rows if mode in ("operator","agent")]
    bad=[(n,mode) for n,mode in rows if mode not in ("operator","agent") and mode != "off"]
    if missing or len(owners)!=1 or bad:
        print("OWNER_CONFLICT", {"unresolved":missing,"owners":owners,"not_off":bad}); sys.exit(1)
    print("OWNERS_OK")
    EOF_SCRIPT
    ```
    Expected: each member listed with its mode, then `OWNERS_OK`. `MASTER_NOT_VERIFIED` means
    TangleClaw did not take this pane as the Master, so it judges nothing; fall back to the per-pane
    roll-up. If `OWNER_CONFLICT` prints, the payload says which of the three conditions failed — a
    member id that resolves to no project, more or fewer than one owner, or a non-owner whose mode
    is not `off` (a `null` or unrecognised mode counts). Fix it before any Builder wraps.

    Valid values are `off`, `agent`, `operator` (plus the permanently-aliased legacy spellings
    `auto`/`ask`); anything else is treated as `operator` with a warning, which is itself how a
    second owner appears by accident — an unrecognised mode is not `off`.

    Leave changelog updating **enabled everywhere**: each Builder still writes its own entry under
    `[Unreleased]`. Only the promotion of those entries and the `version.json` bump belong to the
    owner, who updates from `origin/main` and opens one release PR. When it merges,
    `.github/workflows/release.yml` tags and publishes — it triggers on `version.json` changing on
    `main`, not on a wrap having run.

    Core then promotes to **either a published tag or an exact accepted `main` SHA** — a release is
    the production-grade path, an accepted SHA is the integration path for shared smoke-testing
    before a release exists. Record the SHA either way. Core authors neither.

    > **This is convention, not enforcement.** Nothing in the product stops a second project being
    > set to `operator` or `agent`, and `version-bump` compares against the *local* changelog rather than
    > `origin/main` — so two owners produce colliding bumps that surface as merge conflicts. One
    > owner is the whole mechanism. Group-aware release ownership is filed as **#1697**.
    >
    > This is not hypothetical: the first run of this check against TangleClaw's own fleet found
    > **three** owners (2026-09-20). Run it on an existing fleet, not only a new one.

11. Register any port a fleet service will bind, before binding it:
    `POST $TANGLECLAW_API/api/ports/lease` with
    `{"port":<n>,"project":"Acme-<role>","service":"<what>"}` and `"${BIND[@]}"`, from a fleet
    project's pane. A lease request that does not say who is asking is refused with
    `403 LAUNCH_BINDING_REQUIRED`.
    Expected: HTTP `201`. On `409 PORT_CONFLICT` the response names the current owner, and on
    `409 PORT_IN_USE` it names the process already listening. Either way, pick another port in the
    same range, unless the listener is the fleet service you already started, in which case repeat
    with `"adoptListener": true`.

## Done when

- `launchctl print gui/$(id -u)/com.tangleclaw.server | grep 'working directory'` names `Acme-Core`.
- `curl -s -o /dev/null -w '%{http_code}\n' "$TANGLECLAW_API/api/health"` prints `200`.
- `curl -fsS "$TANGLECLAW_API/api/groups/$GID/members" "${BIND[@]}"`, from a fleet project's pane,
  lists every fleet project.
- `tc rules` in one Builder's launched pane prints the live-checkout rule, and it names `Acme-Core`
  — not that Builder's own path.
- Every group member's pane has printed 10a's `SELF_OK` line, and **exactly one** of them is
  `SELF_OK owner` while every other is `SELF_OK off` (or, on an install with a Project Master, the
  Master pane's one-step check prints `OWNERS_OK`). Inspecting a single project does not establish
  this.

## Phase 4 — running the fleet concurrently

**Use this whenever two or more fleet roles work at the same time, not only at stand-up.**

Evidenced two ways: an Architect pre-build assessment (2026-09-16) predicted these before any
swarm existed; TangleClaw's own fleet then ran them for one real overnight shift (2026-10-06/07)
and confirmed each one caught something real.

1. **One writer per workspace.** Each concurrent role gets its own clone/worktree; no two roles
   point at the same working directory.
   Expected: `ls` on each role's project path shows a distinct directory.
   If two roles share one: stop one before it writes — not a race to resolve after the fact.

2. **One chunk per session.** A Builder clears (`/clear`) between build-plan chunks — never runs
   two chunks of the same plan in one continuous session.
   Expected: `tc sessions` shows the Builder's `started` time resets between chunks.
   If a session has already run across multiple chunks: let it finish the current one, then clear
   before the next starts. Don't interrupt mid-chunk to fix this.

3. **Merge authority stays outside the Builder.** The Builder reports a chunk ready; the PM (or
   the named release owner, step 10a) runs the merge — never the Builder itself.
   Expected: the merging session's own logged report of the merge names that session, the PR and
   the head, and it is never the Builder. `gh pr view --json mergedBy` cannot show this where
   every session acts through one GitHub account: it reads the same login whoever ran the merge
   (ADR 0014, Amendment 2026-10-07). It tells sessions apart only in a fleet set up with one
   GitHub identity per role. With neither, merge authority is held by process and has no
   mechanical check.

4. **A review result is bound to the exact head it reviewed.** A later commit on the same branch
   needs a fresh Critic/PR-review result, not a reused one.
   Expected: the reviewed SHA in the evidence record matches the PR's current `headRefOid`.
   If they differ: treat the review as stale and re-run it.

5. **Route caller/auth-surface changes through the Architect before code, not after.** Any change
   touching identity, permission, or privileged-mutation checks gets a design review before a
   Builder branches. This caught three real gaps in one night, including a regression test whose
   own setup silently proved nothing.

6. **Verify a peer's claim before acting on it; don't relay it.** Hash a file yourself before
   trusting a reported digest; re-derive a count before repeating it; check a "can't message"
   report against the actual channel before treating a session as stuck. A stale self-report
   looks identical to a stuck session from the outside until checked.

> 🚧 **UNVERIFIED AT SCALE** — these six held for one overnight shift, 3–5 concurrent roles,
> human-in-the-loop PM throughout. Not proven for a larger fleet or unattended operation — the
> 2026-09-16 assessment's bounded-pilot sequence (one supervised job → controlled failure
> experiments → a bounded unattended run) is still the right next step, not something to skip past.

## Adding one agent later

Steps 4 (one clone), 5 (attach), 6 (engine), 8 (group membership), 10 (the rule) **and 10a**. The
group and the runtime already exist; do not repeat phases 1 or 7.

**10a is not optional here.** A newly attached project takes the installed default `releaseMode`,
which may not be `off` — that is exactly how the second release owner #1697 warns about appears.
Set the new project to `off` explicitly and re-run 10a's `OWNERS_OK` check across the whole group.
Only an operator-approved transfer of release ownership makes a new agent anything but `off`, and
that transfer must set the outgoing owner to `off` in the same change.

## If this doesn't work

**Before any agent has worked in the fleet**, a failed bootstrap is safe to unwind: roll back the
plist per step 3, then delete the clones and their projects.

**Once any agent has worked**, deleting directories destroys unpushed work and is not a rollback.
Roll back only the step that failed, leave the rest, and ask the operator.

If reality does not match this document — a route 404s, a field is rejected — stop and say so
rather than improvising. This procedure is derived from one install and the routes can move.

---

## Why it is shaped this way

**Core is a promotion target, not a collaborator.** No agent session works there. It advances only
from a named accepted commit or release, with a health check and a rollback. A separate clone alone
does not stop drift without those ownership rules.

**Core gates concurrency, not bootstrap.** It must exist before concurrent fleet execution against
the shared server — retrofitting means unwinding path assumptions every role has already learned.
That is #1672, still open on this install.

**One clone per agent** — isolation from shared repo-wide mutable state, and a smaller failure
radius. Worktrees stay a single agent's tool for its own branches.

Roles are convention: the `projects` table has no role column, so nothing stops a Builder editing
Core. Train 22 decides the agent-role model.

> 🚧 **UNVERIFIED** — no fleet has been stood up with this procedure end to end. Commands are
> derived from this install (`server.js` routes, `lib/projects.js`, `lib/launchagent-scan.js`), and
> the step 3 reload shape follows the repository's documented bootout/bootstrap rather than the
> `kickstart` used ad hoc on 2026-09-20. Execute it once, on a disposable fleet name, before
> relying on it.
