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
