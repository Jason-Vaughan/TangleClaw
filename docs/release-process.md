# Release process

How a change in TangleClaw reaches an installed copy.

## The chain

```
Session Wrap  →  changelog.d/ fragments compiled into [Unreleased]
              →  version.json bumped + CHANGELOG promoted + fragments deleted, one commit
              →  merged to main
                                                                    ↓
                                          .github/workflows/release.yml (automatic)
                                                                    ↓
                                              annotated tag + GitHub Release
                                                                    ↓
                            update-checker polls origin tags → update beacon → Update now
```

**A merged fix is not a delivered fix.** `lib/update-checker.js` and `lib/update-applier.js` both
take the newest tag on origin as their only input, so the tag is what delivers a release. Before this
was automated, five consecutive releases (4.31.2 through 4.32.0) shipped untagged and every install
was told it was up to date (#713).

## What is automatic

`.github/workflows/release.yml` runs on any push to `main` that changes `version.json`. It first
runs the full test suite on the commit that just landed, inside the same run (`test.yml`, called as a
reusable workflow). Only if that passes does it read the version from that commit, extract the
matching `CHANGELOG.md` section, create and push an annotated `vX.Y.Z` tag, confirm the tag on
origin dereferences to that commit, and publish a GitHub Release with those notes.

**A release publishes only the exact commit it tested (#1551).** The tested commit and the released
commit are the same `GITHUB_SHA` by construction: the publishing job `needs:` the test job, so a red
or cancelled suite publishes nothing. The tag must dereference to that commit too, and the run
refuses red, naming both SHAs, when it does not:

- **An existing tag on another commit refuses**, whether or not its Release exists. With no Release,
  healing would publish code this run never tested. With a Release, the version was already released
  from a different commit, and this commit reuses its number.
- **After a push**, the tag on origin is checked again before publishing.

**Release notes are measured before anything is tagged (#2080).** `gh release create` runs after
the tag is pushed, so a body GitHub refuses would leave a tag with no Release. The run therefore
measures the exact UTF-8 bytes of the extracted notes first (`scripts/release-notes-gate.js`), and
refuses red, before any tag, push or release, when they are empty or over **120,000 bytes**. That
ceiling is conservatively below GitHub's limit and counts bytes, not characters. The notes are never
truncated. An oversized section is fixed by shortening it in `CHANGELOG.md`; "If a release did not
go out" below has the steps, because the fix is a new commit and touches the released-section lock.

That refusal should never be the first warning. `test/changelog-unreleased-size.test.js` fails the
suite once `[Unreleased]` would publish more than **110,000 bytes**. It runs the workflow's own
extractor command and counts the file that command writes, trailing newline included, so the pull
request whose entry crosses the line goes red while there is still room to condense the section or
to release what has accumulated.

The workflow never moves or deletes a tag. A refusal is for the Operator to resolve.

Only the publishing job holds `contents: write`. The workflow's default token, which the suite runs
with, is read-only.

**The release document is written once and never rewritten (#3867).** `docs/releases/vX.Y.Z.md` is
written inside the release-cut PR, before the release is merged, tagged or published, and nothing
edits it once that PR has landed. Every sentence in it therefore has to be true an hour before the
merge and still true a year after it.

- **The closing "Release state" section is fixed text.** It says where the release is recorded and
  never claims that it happened. End the rest of the document with a blank line, then append it:

  ```bash
  node -e "process.stdout.write(require('./scripts/release-doc-state').steadySection('X.Y.Z'))" >> docs/releases/vX.Y.Z.md
  ```

  `test/release-prepare-script.test.js` compares the section with that text byte for byte, so a
  changed word, or anything added after it, fails the release PR.
- **The rest is written by hand, under the same rule.** Write "TangleClaw vX.Y.Z is the release this
  pull request prepares", not "is the release candidate". Give the milestone's issue counts as they
  were "when this document was written". Name only commits that already exist, such as the candidate
  base and the merge commits of the pull requests it lists. Say what merging the release PR requires,
  and that the document does not represent those gates as approved or the release as published.

Up to v6.8.21 the workflow's last step rewrote that section after publishing and opened a PR for it
(#3533). GitHub holds CI on a PR opened with the workflow's own token until a maintainer approves it,
so that PR always needed a person. The workflow now opens no PR and holds no permission to. Documents
from v6.8.5 to v6.8.21 keep the two texts that process used, and older ones are not checked.

**Tag and Release are checked independently, never as one "already done" flag.** A run that pushed
the tag and then failed before publishing would otherwise be unrecoverable — every re-run would see
the tag, report success, and publish nothing. Because the two are separate, re-running heals a
partial release, and a tag that arrived from anywhere else still gets its Release.

**Do not tag by hand.** The repo-wide global rules describe manual tagging as a follow-up step after
a substantive merge; that guidance applies to other projects TangleClaw manages, not to this repo
(`CLAUDE.md` carries the same exception). A hand-made tag races the workflow, and can pin a commit
whose `version.json` disagrees with the tag — see "Tag and version must agree" below.

### The post-commit hook is not the tagger

`hooks/post-commit` also tags from `version.json` on `main`. It is a template TangleClaw installs
into *managed* projects (README "Git hooks"), it is opt-in here, and it is **not installed in this
repo**. It creates a *lightweight, local* tag and never pushes, so it can never deliver a release on
its own — which is part of why tagging looked like it was happening while five releases shipped
undelivered. The workflow is the tagger for this repo; if the hook were installed, its local tag
would simply be superseded, and the Release still published.

The trigger is deliberately "`version.json` changed on `main`" rather than "a wrap ran". The wrap
cannot know whether or when its bump reaches `main`: it returns before its own PR merges, that PR is
squash-merged (so the wrap commit is replaced by a different SHA), its base may be a feature branch,
and it may never merge at all. Keying on `main` means every path that lands a bump gets tagged, and
the tag always points at the commit that actually carries the version.

## What is still manual

**Bumping the version.** Only an operator-driven Session Wrap bumps `version.json` and promotes the
`[Unreleased]` CHANGELOG section. Merging PRs does not. So a release happens when you run a wrap and
that wrap's PR merges to `main` — not when feature PRs merge. A wrap that cuts first compiles every
fragment under `changelog.d/` into `[Unreleased]`, in memory, and decides the bump level on the result;
the promoted `CHANGELOG.md`, the bumped version file and the deletion of each compiled fragment land as
one commit, whose body says `Compiled N changelog fragment(s)`. A fragment the contract refuses stops
the cut at `version-bump` with the file and its code named; nothing is promoted or deleted until it is
fixed or removed.

**Logging the change.** A change records its entry as a fragment, `changelog.d/<issue>.<slug>.<type>.md`,
not as an edit under `[Unreleased]`: `docs/changelog-fragments.md` is the contract and `CONTRIBUTING.md`
says how to write one. The wrap's `changelog-update` step asks for a fragment and its coverage gate
accepts one, dirty or committed. The bump table below reads the compiled text, so a pending fragment
counts exactly as an entry written under `[Unreleased]` would.

A release cut commits all of its files or none. If the wrap's file decisions leave any release file out of
the commit (`CHANGELOG.md`, the version file or a compiled fragment), the commit step refuses before
anything is branched or staged, puts the cut back, and asks you to include every release file or choose
Release: Hold; a half-committed cut would consume fragments that never publish.

The wrap's own `changelog-update` coverage gate accepts only a fragment as proof the changelog was
maintained for a session — a direct `[Unreleased]` edit no longer satisfies it, now that the step
no longer declares `CHANGELOG.md` among its own paths (`lib/wrap-steps/changelog-coverage.js`). That
is session-level governance, independent of which pull requests get asked for a fragment, and is not
what the PR fragment gate below narrows. No pull request may add its entry directly under
`[Unreleased]` instead of a fragment: the transition period that allowed it ended once the two
pre-boundary pull requests open on 2026-10-21 (#2385, #2217) had both closed.

Whether a wrap cuts at all is the project's `releaseMode` (`docs/configuration-reference.md`):

- `off` never cuts. A project on `off` releases by a PR that bumps `version.json`, not by a wrap.
- `auto` cuts when release readiness is `ready`. Readiness holds when there is nothing to release
  (`[Unreleased]` empty and no fragment pending under `changelog.d/`), and
  when the project's active Prawduct build plan (`active_build_plan:` in `.prawduct/project-state.yaml`,
  else `.prawduct/artifacts/build-plan.md`) has an unticked box under `## Status`. A plan with no
  `## Status` section isn't judged.
  A signal that can't be read, such as a pointer to a missing plan, stops the wrap at `version-bump`
  and asks the operator to choose Cut or Hold.
- `ask` never cuts by itself: every wrap with a release to cut stops at `version-bump` and asks.

In `auto` and `ask`, the wrap modal's **Release** control decides for that wrap: Cut cuts (optionally
at a chosen level) and Hold doesn't, whatever readiness says. Auto follows the mode. A plain hold is
reported as a skipped `version-bump` step whose reason names the signal responsible. A stop is a
`needs-operator` row with the Cut / Hold choice under it; nothing is committed until you answer and
press Retry.

The wrap picks the bump level from what is in `[Unreleased]`:

| `[Unreleased]` content | Bump |
|---|---|
| `BREAKING:` / `BREAKING(` anywhere in the body | major |
| Any `### Added`, `### Changed`, `### Removed`, `### Deprecated` | minor |
| Only `### Fixed`, `### Security`, `### Internal` | patch |

## Website Sync Gate at release exit

Starting with v6.9.1, the release owner keeps **every release open until its website
sync has shipped and been verified live**. The site lives in
`Jason-Vaughan/TangleClaw-Website`. A tag, an export or a merged PR alone leaves this
gate open. Record the issue link and the live checks in the release record.

At each release cut, find or open **one** issue in that repository titled
`Sync tangleclaw.com for TangleClaw vX.Y.Z` with the `tc-release-sync` label.
Check closed issues too before retrying. Use this checklist in the issue.

- [ ] Link the release tag and commit. Summarize user-facing features, changes and
      removals in plain English for the home page, feature callouts and tips.
- [ ] From the tagged checkout, run `node scripts/export-public-help-kb.js --out <empty-dir>
      --private-names <local-json> --version X.Y.Z` with a fresh destination outside
      both checkouts. Stop on any scan refusal and fix the source. Link the reviewed
      bundle and its digest for `/docs`, including the exported `docs/help/*.md` pages,
      sanitized `settings-registry.json`, `search-index.json` and manifests. Keep the
      private-name input local.
- [ ] List each added, changed or removed control or setting and its screenshot and
      `hotspots.json` updates for the Settings Atlas at `/docs#atlas`, or write **none**.
- [ ] Link the reviewed sync PR, green CI and shipped revision. TangleClaw owns routine
      Tier 1 additions, changes, removals and bundle refreshes. Escalate major visual,
      screen or video changes to TangleVision with `needs-tv-design`.
- [ ] Verify the live `VersionBadge` and its release link against the tag. Compare live
      feature and engine names, docs pages, search results, Atlas screenshots and
      hotspots with the shipped app. Record URLs, date and results in the issue.
      Resolve any drift and recheck before closing the issue and release.

### Recurring website parity audit

For every minor release or after roughly 3–5 patches since the last audit, the PM
opens a separate `Audit: tangleclaw.com parity vs vX.Y.Z` issue in the website
repository. Compare the latest shipped tag against the same live checks above.
Record each mismatch with an owner and link the correction and live recheck.

Every Monday at 17:00 UTC the PM also performs a manual parity check against the
latest release. Record findings on the relevant sync or audit issue and follow
through on outstanding drift. This weekly check supplements both release checks
and requires no cron job or scheduling service.

## Update evidence at Gate 0

Before requesting release approval, record the expected version, full commit, schema and count comparison criteria. Map each required proof to an authorized source and verify access, including the operator handoff below. Stop if a source is missing or requires opening the live database or its sidecars outside the server.

| Proof | Source and timing |
|---|---|
| Reviewer qualifications and acceptance | Confirm access to each required reviewer's current qualification receipt and approval record. Match approvals to the exact proposed head, base and tree. |
| Pre-restart baseline | Use only the updater's offline backup (mode 0600) for the backup time, integrity, schema and seven counts. Keep these facts separate from live results. |
| Restart and release identity | Observe the new server answering. Compare `/api/health` and `/api/server-info` with the expected release and commit. Record the new start time independently and require it to follow the backup. |
| Live database | Use the fresh [verification report](api-guide.md#server-status-version-and-updates) from that same server. Only its existing database connection reads the live snapshot. |

The signed-in operator opens `/api/update/verification` on the intended dashboard origin after restart and passes only the JSON response to the external verifier on standard input. Never share cookies or request headers. The verifier trusts the operator's handoff. A saved JSON file alone cannot authenticate its source.

Require the exact `runningVersion`, full boot `startupSha` and matching `startedAt`. Compare UTC timestamps with milliseconds. Require `startedAt ≤ checkedAt ≤ receipt time` and receipt within five minutes of the new server answering. Require `quickCheck` to be `ok` and `schemaVersion` to match the release. Compare all seven integer counts in `counts` with the baseline for `projects`, `sessions`, `kaizen_items`, `release_leases`, `session_rules`, `shared_documents` and `decision_requests`.

Stop on a missing, stale or mismatched report, an unexplained count change or a refused check. A quick check scans the database and can delay other requests, so avoid polling. An isolated rehearsal can prove the route's access and output behavior. Only the fresh post-restart check verifies the deployed database.

## PR fragment gate

A pull request whose diff touches `lib/`, `server.js`, `public/` or `scripts/` must add a changelog
fragment, or carry the `Changelog: none <reason>` escape for a change with nothing to log (a revert, a
refactor an existing entry already covers). This is enforced in CI, not left to the release cut: the
repository's own test suite also checks every fragment under `changelog.d/` on every run
(`test/changelog-fragments-repo.test.js`), so a file the contract refuses fails the pull request that
adds it; and a change that ships with no entry at all is still caught by the wrap's `changelog-update`
coverage gate in the session that made it, independent of the PR-level gate below.

### What the gate checks

- **Which pull requests.** One whose diff touches `lib/`, `server.js`, `public/` or `scripts/`. A pull
  request that touches none of these (docs, tests, records) is not asked for a fragment.
- **What satisfies it.** At least one file added under `changelog.d/` whose name `parseFragmentName`
  in `lib/changelog-fragments.js` accepts: `<issue>.<slug>.<type>.md`. The name is judged, as the
  wrap's coverage gate judges it; the body is read at release preparation.
- **The escape.** The pull request body carries the exact line `Changelog: none`, followed on the same
  line by the reason. The line with no reason refuses.
- **Fail closed.** An unreadable body, an unreadable file list, or a file under `changelog.d/` whose
  name the contract refuses, each refuse. The gate never passes on missing evidence.

### Exit codes

| Exit | Meaning |
|---|---|
| `0` | pass: a valid fragment was added, the pull request touches no code path, or the escape line carries a reason |
| `1` | refused, with the reason printed: no fragment on a code change, a malformed fragment name, or the escape line without a reason |
| `4` | could not measure: the file list or the body could not be read, so nothing was judged |

### The one workflow step

A single step in `.github/workflows/test.yml`, on `pull_request` only, after the conflict-marker scan
and before the suite. The script, `scripts/changelog-fragment-gate.js`, reads the pull request's
changed files (with each one's real git status) via `gh api repos/{owner}/{repo}/pulls/<number>/files
--paginate` and the body via `gh api repos/{owner}/{repo}/pulls/<number>` — a line-count heuristic
was tried first and cannot tell a genuinely added fragment from an append-only edit of an existing
one, which only the real `added`/`modified`/`removed`/`renamed` status can. Its tests hand it a
`--files` and `--body-file` pair instead, so no test needs the network. It prints as
`scripts/release-prepare.js` does.

```yaml
      - name: Require a changelog fragment on a code change
        # A push event has no pull request to read; the gate is a pull-request contract.
        if: ${{ github.event_name == 'pull_request' }}
        env:
          GH_TOKEN: ${{ github.token }}
          PR_NUMBER: ${{ github.event.pull_request.number }}
        run: node scripts/changelog-fragment-gate.js --pr "$PR_NUMBER"
```

### The transition exception has ended

The direct-`[Unreleased]`-edit route "What is still manual" used to describe for a pre-boundary pull
request ended once the two pull requests open on 2026-10-21 (#2385, #2217) had both closed: every pull
request now logs through a fragment.

## The documentation gate

A pull request that changes only documentation, records or the version runs a short
job in `.github/workflows/test.yml` instead of the whole suite. Its last command names
`test/release-*.test.js`, so the files that compare the documentation with the code have
names that begin that way. A release that changes only the version and `CHANGELOG.md`
is judged by them too. `test/ci-workflow.test.js` fails when one of those files is
renamed or that command no longer runs it. What they compare, and what they cannot
see, is in [In-app help](in-app-help.md#what-keeps-help-true).

This gate blocks. The note about a pull request without a documentation change
(`lib/docs-parity-gate.js`) is a separate hint in the wrap drawer and blocks nothing.

### Check names before opening a pull request

Run `node scripts/retired-name-guard.js` from the repository root. The same check
runs in `test/release-docs-parity.test.js` in the small tier and the records job.
Use **Admin Fleet** for the fleet, **Admin Fleet Settings** for its settings and
**Admin-PM** for the role. A **Project Manager** coordinates one project.

The check reads dashboard source, Help, `bin/tc*`, server and library
code (including log messages and primers), scripts, product data, active docs,
root Markdown and changelog fragments. It recognizes changes in case, spacing,
punctuation, line breaks and simple string concatenation. It checks source text.
Review computed labels in the running interface as well.

- Exit 0 means the check found no retired names outside reviewed exceptions.
- Exit 1 lists the file, first line and spelling of each finding. Correct the
  displayed words and keep existing API identifiers and discovery names intact.
- Exit 2 means an input or exception needs attention. Restore missing sources
  or review the exception against its original contract before rerunning.

Published version sections of `CHANGELOG.md` and versioned notes in
`docs/releases/` are historical. The release index and unreleased entries
stay in scope. For a required historical quotation, migration hint or
compatibility identifier, ask for review of the exact path, literal context
and reason in the script's exception list. Each entry covers one occurrence.
Remove it when the reference goes away. A second use needs its own review.

## Files a release needs besides the version

Two tests fail a release PR that carries only `version.json` and the promoted `CHANGELOG.md`:
`test/readme-version-pins.test.js` (the README's `--branch vX.Y.Z` clone pins) and
`test/changelog-released-immutable.test.js` (every released section must be in
`test/fixtures/changelog-released-sections.lock.json`). The first wrap-cut release, 5.26.0, went red
on both (#1501).

The wrap covers them through the project's `releasePrepareCommand` (#1502). This install's
`.tangleclaw/project.json` sets it to `node scripts/release-prepare.js`, which moves the pins and adds
the new section to the lock. It only ever adds: a locked section that changed, or an older released
section with no lock line, stops the script and the wrap's commit, because relocking is exactly what
the lock exists to catch. It also refuses while `changelog.d/` still holds a valid fragment: it runs
after the wrap's flush, so on a correct cut the directory is already empty, and a fragment still there
is one the cut did not compile and would publish twice or never. `.tangleclaw/project.json` is not
tracked, so a fresh clone cuts releases without it until the key is set. Run by hand, the script reads
the version from `version.json`.

## If a release did not go out

**The wrap stopped after the fragments were consumed** (a halt at or after the `commit` step's
flush: the release-prepare command, a blocked file decision, `git add`, a pre-commit hook). Nothing
is committed. Before it flushes a release cut, the commit step records every release file's prior
bytes (`CHANGELOG.md`, the version file and each fragment, an untracked one included) and their
index entries, in memory and under `.tangleclaw/release-recovery/<run id>/` in the project's
TangleClaw config root, and any such halt puts the work tree back from that record, and the index
entries of those files once `git add` had run. The commit row's remediation says what was put back;
when everything was, the record is removed and Retry cuts the release again from scratch. Two cases
leave the record on disk, and `version-bump` refuses every cut while it exists, naming it, so a retry
can neither compile a fragment twice nor skip one:

- **Something could not be put back** (the remediation says so and never claims the tree is clean).
  `manifest.json` in that directory names each file's path, whether it existed, and its index entry;
  copy each file in `files/` back to the path it names, put back each index entry it lists
  (`git update-index --add --cacheinfo <mode>,<object>,<path>`, or `--force-remove -- <path>` for one
  recorded as absent), then delete the directory.
- **`git commit` was stopped by its timeout.** Nothing is put back, because the commit may still land.
  Run `git log -1` first: if the wrap commit is there, the release landed and only the wrap was cut
  short, so delete the directory; if it is not, recover as above.

Never `git checkout -- <path>` to recover: it discards unrelated uncommitted edits the files carried,
and an untracked fragment is not in `HEAD` at all. The record is the source.

Check in this order:

1. **Did `version.json` actually change on `main`?** The workflow's path filter means nothing runs
   otherwise. A wrap whose PR never merged, or which ran on a feature branch, leaves the bump
   stranded — this happened to 4.32.1 (recovered as PR #719). Compare
   `git show origin/main:version.json` against the version you expected.
2. **Did the workflow fail?** `gh run list --workflow=release.yml`. The most likely failure is a
   version bump with no matching `CHANGELOG.md` section, which fails deliberately rather than
   publishing an empty release. A red `test` job, or a tag that names a different commit, also
   stops it before anything is published (see "A release publishes only the exact commit it
   tested" above).
3. **Is the tag on origin?** `git ls-remote --tags origin | grep vX.Y.Z`. This is the exact thing
   installs poll.

How to recover depends on whether the failed run **pushed the tag**. Step 3 above tells you:
the tag is on origin or it is not.

**The tag is NOT on origin** (the run stopped before tagging: a red `test` job, a missing
`CHANGELOG.md` section, release notes refused as empty or oversized, a network error):

- **The fix is a new commit** (the usual case: a promoted CHANGELOG section, a test fix). Land it
  on `main`, then run the manual trigger (`workflow_dispatch`) **from `main`**. This is a **new
  release candidate that replaces the failed one**, not a continuation of it: it tests main's
  current head and creates the still-absent tag on that commit, which carries the same
  `version.json`. Do not re-run the original run: it checks out the old commit, which still lacks
  the fix, and fails again.
- **The notes were refused as oversized** (the `notes-gate` step). This is the new-commit
  case with one extra step, because the cut already recorded this version's section in
  `test/fixtures/changelog-released-sections.lock.json`:
  1. Confirm with step 3 that the tag is not on origin. The section was then never published, so
     it may still change. If the tag *is* on origin, stop: see the next heading.
  2. Shorten the version's section in `CHANGELOG.md`. Keep every entry; cut narration.
  3. Delete **that one version's line** from the lock file, then run
     `node scripts/release-prepare.js`. It re-adds only that line, from the shortened section, and
     still refuses if any other released section has drifted.
  4. Land both files in one commit on `main`, then dispatch from `main`.

  Do not do what the failing test seems to ask. With the section shortened and the lock untouched,
  `test/changelog-released-immutable.test.js` says to move the edits back and not relock, and
  `release-prepare.js` refuses the same way. Both are right for a section that was published,
  which this one was not. Never regenerate the whole lock: that would accept every other drift
  the lock exists to catch.
- **Nothing needed fixing** (a flaky test, a network error): open the original run and choose
  **Re-run all jobs**. That is the default. A dispatch from `main` is equivalent only while main's
  head is still that run's commit. If `main` has moved on, a dispatch releases a *different*
  candidate, so it needs an explicit Operator decision first.

**The tag IS on origin** (the run failed after pushing the tag, so the Release is missing): open the
**original** run and choose **Re-run all jobs**. A re-run keeps that run's `GITHUB_SHA` and
`GITHUB_REF`, so it re-tests the tagged commit and publishes its Release. Re-run *all* jobs, not only
the failed ones, so that commit is freshly tested. A dispatch from `main` heals it too, but only
while main's head is still the tagged commit. Once a later commit has landed, a dispatch refuses,
because the tag names an earlier commit. That refusal is intended, not a fault.

**One case a re-run cannot heal: the tag is on origin and the notes are refused as oversized.** The
workflow no longer produces this state, since the notes are measured before it tags, but a tag
pushed by an older workflow or by hand can still meet it. The re-run tests the same commit, extracts
the same notes and is refused again. Shortening the section does not help either: the fix would be
a new commit, and the tag names the old one. Do not shorten, relock, move the tag or dispatch.
Escalate to the Operator, who decides how that tag gets its Release.

**GitHub allows re-running a run for 30 days.** If a tag is on origin with no Release and the
original run can no longer be re-run, do not work around it. Stop and escalate to the Operator.
There is deliberately no way to name the commit to release by hand.

Re-running is the remedy, not a no-op: because tag and Release are checked independently, a re-run
publishes the missing Release for a tag that already exists. It only does nothing when the version is
genuinely tagged *and* released on that commit.

A dispatch aimed at any branch other than `main` exits green without doing anything, which looks
like success.

If a run refuses because a tag names a different commit, **do not move or re-create the tag by
hand.** Escalate to the Operator.

## Versions 4.31.2 – 4.31.5 are deliberately untagged

Those four shipped before tagging was automated and were never backfilled. That is a decision, not an
oversight: anyone on a 4.31.x install already sees the newest release and can update to it, because
the checker compares against the *newest* tag rather than walking the sequence. Backfilling would
make the tag history tidier and change nothing functionally, and it would mint GitHub Releases dated
long after the work. Leave them.

## Tag and version must agree

The workflow reads the version from the commit it tags, so they cannot drift. Preserve that property
in any hand-recovery: tagging a tree whose `version.json` is older than the tag makes every install
see a permanent "update available" it can never satisfy — it applies the update and still reads the
old version.

## Release automation for managed projects (#721)

Everything above is TangleClaw's OWN release chain — this repo, tagged by `.github/workflows/release.yml`.
A project TangleClaw merely MANAGES gets none of that: its wrap can bump `version.json` and promote
`[Unreleased]`, but nothing afterward tags the result, so the update path (which polls tags, not
commits) never sees the release. `lib/release-automation.js` is the opt-in, reusable core that closes
that gap for a managed project, without assuming it is this repo.

**Why it cannot just be this repo's workflow, copied.** `.github/workflows/release.yml` hardcodes
`version.json` and shells out to `scripts/release-tag-gate.js` / `scripts/release-notes-gate.js`,
neither of which exists outside this repo. A managed project may not be on GitHub at all, may not use
Actions even when it is, may keep its version in `package.json` or a configured path, and almost
certainly never asked for an automated tag — auto-tagging is a destructive surprise the moment it
publishes something nobody asked for.

**Strict opt-in.** Nothing here runs unless the project's `.tangleclaw/project.json` sets
`releaseAutomationEnabled: true`. There is no heuristic default-on.

**Version source mirrors `version-bump`'s own rungs — and is just as strict about a configured
one.** `resolveVersion` checks `versionFilePath` first; when it is configured, that file is the
ONLY candidate — it resolves or `planRelease` refuses outright, with NO fallback to `version.json`,
`package.json` or `pyproject.toml`. This matches `lib/wrap-steps/version-bump.js`'s own
`_resolveVersionSource` semantics for the exact same setting, and deliberately does NOT reuse
`lib/project-version-files.js`'s `readConfiguredVersion` (that reader is written for the dashboard's
lenient DISPLAY case and degrades to the probe on a bad configured file — correct for a display
value, wrong here: silently tagging a DIFFERENT file than the one the operator named is exactly the
failure class `version-bump`'s own docstring records a real incident of — a case-sensitive-filesystem
mismatch that bumped the wrong file). Only with no `versionFilePath`
configured does `resolveVersion` fall through to the probe (`version.json`, then `package.json`, then
`pyproject.toml`).

**Changelog path is configurable the same way.** `releaseAutomationChangelogPath` (project config)
names the changelog relative to the project root — for a monorepo's nested changelog, say — resolved
through the same containment-safe path check `versionFilePath` uses. Unset, it is `CHANGELOG.md` at
the project root. `lib/changelog-notes.js`'s `extractReleaseNotes` reads it, unmodified, which is why
it was written as a pure function with no assumption about where the file lives.

**The plan captures the exact commit, and reads release inputs from THAT commit, never the working
tree (#721).** `planRelease` reads `HEAD` once, at planning time, and refuses outright if the
resolved version file or changelog carries an uncommitted change — a quick, friendly check with
`git status --porcelain`. It then reads both files' actual content with `git show <headSha>:<path>`
rather than the working tree, which closes a gap the status check alone cannot: a gitignored file
that was never committed is invisible to `git status` (empty status reads as "clean"), so only a
read against the real commit can catch it. The captured sha travels with the plan as `headSha`, and
`applyRelease` tags THAT commit explicitly (`git tag <name> <sha>`, never implicit `HEAD`) — so a
commit landing on the branch between planning and applying can never silently retarget what gets
released.

**Non-GitHub remotes degrade; they are not refused.** `classifyRemote` reads `origin` and tells a
`github.com` remote from any other kind. `planRelease` turns that into one of three actions:
`tag-and-release` (GitHub: tag, then `gh release create`), `tag-only` (any other remote: the tag the
update-checker's poll needs, with an honest note that no Release can be published there), or a `skip`
with a stated reason — no version resolves, no changelog section for it, an uncommitted release input,
or no `origin` configured at all. `planRelease` performs no side effects; `applyRelease` carries out
what it decided, and refuses outright if the tag already exists on `origin` rather than attempting to
heal it.

**Scaffolding a workflow is a separate, caller-driven choice.** `generateReleaseWorkflow` returns a
self-contained GitHub Actions workflow (its own inline version read and notes extraction, no
dependency on this repo's `scripts/`) for a project that would rather run its tagging on GitHub's
infrastructure. It only returns text — writing it into a project's `.github/workflows/` is never
automatic, because that grants CI write permissions and spends that project's own Actions minutes.

**Not yet wired to anything that calls it automatically.** This chunk ships the library and its tests;
a wrap step or server route that calls `planRelease`/`applyRelease` after a release-cutting wrap is
future work, and `docs/configuration-reference.md`'s settings table is updated when that lands.

## Related

- `docs/adr/0002-wrap-pipeline-contract.md` — the wrap pipeline's step contract.
- `lib/changelog-notes.js` — release-notes extraction, shared by the workflow and its tests.
- `lib/release-automation.js` — opt-in release automation for managed projects (#721): version/changelog
  resolution, remote classification, tag-and-publish, and workflow template generation.
- `scripts/release-notes-gate.js` — refuses empty or oversized release notes before tagging.
- `scripts/release-tag-gate.js` — decides whether a tag on origin dereferences to the released
  commit; `test/release-workflow.test.js` pins how the workflow calls it and what publishing waits on.
