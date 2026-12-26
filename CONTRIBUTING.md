# Contributing to TangleClaw

Thanks for your interest in contributing to TangleClaw, the open-source, local-first AI-native SDLC orchestration platform. This document covers how to set up a development environment, run tests, and report a problem or offer a fix. Pull requests can be opened by collaborators only; [Issues Are Preferred Over Pull Requests](#issues-are-preferred-over-pull-requests) says what everyone else does instead.

## Prerequisites

- **macOS** (launchd required for service management)
- **Node.js 22+** (`node:sqlite` and `node:test` are required)
- **ttyd** (`brew install ttyd`)
- **tmux** (`brew install tmux`)
- **python3** (test-only, required) — `test/c1-plugin-migration.test.js` parses Python source with
  `ast` to check TangleClaw's install-reference constant has not drifted from the Prawduct plugin's.
  Ships with macOS; no packages needed. **Its reader tests spawn `python3` unconditionally**,
  against their own fixtures, so a missing interpreter fails them whether or not the plugin is
  installed. Only the drift comparison against the *installed* plugin is conditional, and it skips
  in exactly one case: prawduct **not installed** (no marketplace checkout) — and not even then when
  `TANGLECLAW_REQUIRE_UPSTREAM` is set, which the scheduled `upstream-drift` workflow does (#835).
  Installed-but-relocated, unparseable, or a failing `python3` all **fail** — "I could not read it"
  must never be recorded as "not applicable".

## Getting Started

```bash
git clone https://github.com/Jason-Vaughan/TangleClaw.git
cd TangleClaw
```

TangleClaw has zero npm dependencies — no `npm install` needed. You can run the server directly:

```bash
node server.js
```

Or install as a launchd service:

```bash
./deploy/install.sh
```

### Governed clones: one `project-state.yaml` per checkout

This repository is governed by the Prawduct plugin, and `.prawduct/*` is gitignored. So **a fresh
clone does not get `.prawduct/project-state.yaml`**, and every checkout (a Pilot, Builder or reviewer
clone) needs its own. Without it, Prawduct treats the frozen `.prawduct/backlog.md` as the live
backlog. The session briefing then shows advisories to "migrate 42 pending items to GitHub Issues"
and to groom "41 open backlog items".

**Never accept that migration.** The backlog already moved to GitHub Issues on 2026-08-20, and those
items are #1032–#1072. Running the migration again would create duplicate issues, and GitHub cannot
delete an issue.

TangleClaw writes the file below for you when it registers a checkout that has none, whether you attach
or import the folder, pick it in the first-run setup, or a fleet setup clones it. It never changes a
file that is already there, so an older checkout, or a clone you use without TangleClaw, still needs
the file made by hand:

```yaml
# .prawduct/project-state.yaml: per-checkout, gitignored, not a copy of another clone's.
backlog_service_repo: Jason-Vaughan/TangleClaw
```

Add other keys (for example `test_command`) only when this checkout needs them. The advisories
re-evaluate at the next session start or `/clear`.

### Install the Prawduct plugin once — adding the marketplace is not enough

This repo's `.claude/settings.json` declares the `prawduct` marketplace (`source: github`) and
references `prawduct@prawduct`. As of Claude Code v2.1.195, a project declaring an externally-sourced
marketplace plugin this way does **not** auto-load it — Claude Code adds the marketplace once you
trust the folder, but each collaborator still has to install the plugin themselves, once, before
their first session:

```bash
claude plugin install prawduct@prawduct --scope project
```

Until you do, Claude Code will tell you (it reports the plugin as not installed and prints this same
command) — but TangleClaw cannot: it detects governance from the committed install reference alone,
which is present the moment you clone, before you've installed anything. That reference says the
project is meant to be governed, not that a plugin is loaded in your current session (#1276). Run the
install command above first; don't take governance-looking advisories as evidence it already happened.

The same settings file holds one `SessionStart` hook. It tells the session when the plugin is not
installed for this clone or is switched off, and it says nothing when the plugin is there (#4366). The
text is Prawduct's own: `prawduct-hook install-tripwire` compares it, `--apply` renews it.

## Running Tests

```bash
node --test 'test/*.test.js'
```

The test suite uses `node:test` (built into Node.js 22+). Tests create temporary directories and in-memory SQLite databases — no external services needed.

To run a few files, use `node scripts/run-tests.js test/<name>.test.js …`. It refuses an empty or missing file name, where `node --test` can start the whole suite or skip the file, and it ends every process of the run ([docs/test-pyramid.md](docs/test-pyramid.md)).

A test run keeps TangleClaw's state and git's global configuration in a temporary folder of its own (#3943). While Node's test runner is in charge (it sets `NODE_TEST_CONTEXT`), `lib/tangleclaw-home.js#baseDir()` answers a fresh `tc-test-home-*` directory under the system temp dir instead of `~/.tangleclaw`, hands it to every child process through `TANGLECLAW_HOME`, and removes it when the process exits, and `lib/git-template.js` points `git config --global` at a `test-gitconfig` file inside it. So running one file with a plain `node --test` on a machine that runs TangleClaw changes neither the live hook scripts, the live Project Master nor your `~/.gitconfig`. Set `TANGLECLAW_HOME` or `GIT_CONFIG_GLOBAL` only to choose where that state goes.

The tracked `data/global-rules.md` is not part of that state: every test file, and a server that runs from the same checkout, reads the one in the repository. A test that changes the global rules must first point them at a file of its own with `store.globalRules._setBundledGlobalRulesPath()`, and reset the path afterwards. Without that, `store.globalRules.save()` refuses under the test runner (#4073).

The same suite runs in stages ([docs/test-pyramid.md](docs/test-pyramid.md)): every test file is declared `small`, `medium` or `large` in `test/tiers.json`, and one entry point runs a stage, or the whole suite, and ends every run by reconciling the junit report with the runner's own summary:

```bash
node scripts/test-stage.js 1      # static: syntax, conflict markers, strict assertions, CLAUDE.md block, tier ledger, dead exports, static ring (seconds)
node scripts/test-stage.js 2      # the tests your diff against origin/main reaches, each tier under its guard; runs Stage 3 whole when it cannot trust the selection
node scripts/test-stage.js 3      # the small tier under its guard (seconds)
node scripts/test-stage.js 4      # the medium tier under its guard (minutes)
node scripts/test-stage.js 5      # the large tier
node scripts/test-stage.js all    # the whole suite, with the arguments of the one-liner above, plus the reconciliation
```

A new test file goes into one tier of `test/tiers.json`: `node scripts/test-tiers.js --propose test/<name>.test.js` names the fastest tier its text allows, and `node scripts/test-tiers.js --testament` then regenerates `.testament.toml`, the manifest that lets a pool of machines run the tiers. Stage 1 fails until both are done.

Some tests can only run where the real thing exists — an installed engine CLI, a non-UTC timezone, a macOS host — and skip elsewhere with a printed reason. CI audits those skips: after the suite, `scripts/test-skip-audit.js` compares every skipped test against `test/skip-ledger.json` and fails on any it does not name, then writes "certified N of M" to the run summary. If you add an environment-gated test, add a ledger entry saying why it cannot run on the runner and where it does run. Every entry also needs `requires`: what a machine must have for the test to run there, chosen from the closed list in `scripts/test-skip-audit.js`; CI fails on an entry without a valid one, and [docs/lane-ci-evidence.md](docs/lane-ci-evidence.md) says what each value means. To see the audit locally:

```bash
node --test --test-reporter=junit --test-reporter-destination=test-results.xml 'test/*.test.js'
node scripts/test-skip-audit.js test-results.xml
```

To run the tests the ledger names on your own machine, and see which of them it is expected to run, use `node scripts/ci-complement.js`; [docs/lane-ci-evidence.md](docs/lane-ci-evidence.md) says how to read its lines.

### Strict assertions

Tests use `node:assert/strict`. A test in the suite fails when any `*.test.js` file under `test/`, at any depth, requires bare `node:assert` (or `assert`, the same module), and names each file and line. To ask outside the suite:

```bash
node scripts/assert-strict-guard.js
```

The fix is to change the import. If a file truly needs loose assertions, say so where it applies, on the line or the one above it. A waiver with no reason waives nothing:

```js
// prawduct:allow project/bare-assert -- <why this file needs loose assertions>
```

### The service-worker cache guard

`public/sw.js` serves most `public/*` assets cache-first, so a browser with an active service worker keeps handing out the copy it already has until `CACHE_NAME` changes. Ship a change to one of those files without bumping the generation and it is invisible to operators — who are typically remote, on a phone, with no hard-reload. It has recurred four times (#246, #271, #427, #623), and none of those four files is what the guard watches today — each has since been carved into `NETWORK_FIRST_PATHS`, and not always by its own fix — `ui.js` and `style.css` were carved for #422 some three weeks before #623 was closed by a `CACHE_NAME` bump. It watches whatever is still cache-first, recomputed from `sw.js` on every run, so files added later are covered without anyone maintaining a list.

CI decides this on the pull request, because "did a cache-first asset change" is a question about a diff and no reading of a single tree can answer it. If the check fails, it names the files:

```bash
node scripts/cache-bump-guard.js --base main
```

Two fixes are valid. Bump `CACHE_NAME` in `public/sw.js` — or, if the file should never be served from cache at all, add it to `NETWORK_FIRST_PATHS` instead. Prefer the carve-out for anything whose staleness is itself a bug: a bump tears down and reinstalls the worker in every browser, which behind a basic_auth gate once locked an operator out entirely (#710).

Two limits worth knowing. It reads **committed** history on both sides, so an uncommitted edit is invisible to it — commit, then ask. And it runs on **pull requests only**, because a push has no base to be a diff against; a direct push to `main` is therefore unguarded, which is one more reason the trivial-doc-edit exception for direct commits should stay trivial.

## Project Structure

- `server.js` — HTTP server, API routes, reverse proxy, WebSocket upgrade
- `lib/` — Core modules (store, engines, sessions, wrap pipeline, etc.)
- `lib/routes/` — One module per API route family, each registering its routes through the shared kernel `lib/routes/_kernel.js` from the position those routes hold in `server.js`; `server.js` keeps the entry point (gates, static serving, the dispatcher, server creation) and the families not yet moved. `docs/areas.json` maps every source path to one named area, so an issue can say which areas it touches and two issues can be checked for overlap by path; add a new file to the map in the same change, or `test/areas-map.test.js` fails.
- `public/` — Frontend (HTML, CSS, JS — no build step, no framework)
- `data/engines/` — Bundled engine profiles (JSON)
- `test/` — Test files matching `*.test.js`
- `docs/` — User documentation
- `deploy/` — launchd plists and install script

## Adding a New Engine

1. Create a JSON profile at `data/engines/<id>.json` (see [Engine Guide](docs/engine-guide.md) for the schema)
2. If the engine uses a config file that TangleClaw should generate, add a generator function in `lib/engines.js` and a `case` in `generateConfig()`
3. Run `engines.validateParity()` to verify all engines receive core rules and PortHub references
4. Add tests in `test/engines.test.js`

## Areas Looking for Contributions

These are features we'd love help with. Check the issues tab for related discussions. If you are a collaborator, open a new issue to propose your approach before starting. If you are not, the help that reaches us is an issue describing the problem or the design you have in mind: [Issues Are Preferred Over Pull Requests](#issues-are-preferred-over-pull-requests) says why.

### Authentication

TangleClaw currently has no user authentication — anyone who can reach the server port has full access. Adding an auth layer (session-based, token-based, or OAuth) is the single biggest security improvement the project needs. The `deletePassword` mechanism for destructive operations could serve as a starting point.

### Linux Support

The guided installer (`deploy/install.sh`) still requires macOS (launchd for service management,
plus the Homebrew-driven dependency bootstrap). A `systemd --user` unit generator/installer/verifier
already exists for service supervision on a hand-run Linux install (`lib/linux-systemd.js`,
`scripts/linux-systemd-install.js`, #1424) — what's still missing is wiring a Linux path through the
installer itself (dependency bootstrap, plist-equivalent setup, first-run wizard) so a Linux user gets
the same one-command install macOS has.

### Sidecar Controls

The sidecar currently shows read-only process status from [ClawBridge](https://github.com/Jason-Vaughan/ClawBridge). Adding controls — poll/refresh individual processes, show full output, dismiss, terminate — would make it a full process management panel.

### Mobile Terminal Scrollback

The current touch scroll shim for xterm.js works but has edge cases on iOS and Android. Better touch scroll handling or an alternative approach would improve the mobile experience significantly.

## Issues Are Preferred Over Pull Requests

**If you found a problem, please open an issue rather than a fix.** This is the opposite of the usual open-source advice, so here is the reasoning:

- **A fix from an environment we can't reproduce is hard to trust.** TangleClaw drives launchd services, tmux, and real sockets, so much of the suite needs a machine configured the way a real install is. A patch written where the suite can't fully run — a container, a sandboxed agent, a machine mid-install — can't be validated against the contract the tests define, and we'd have to re-derive it anyway.
- **Local fixes make your install diverge from what we ship.** The moment your checkout carries changes, it stops being a clean install, which is exactly what made your report valuable. A modified tree also blocks the in-product self-update, which refuses to run rather than clobber local work — so patching around a bug can strand you on the version that has it.
- **The diagnosis is the scarce part, not the patch.** Once a problem is described precisely, fixing it here is usually quick. Working out *what* is wrong on a machine we've never seen is the expensive step, and only you can do it.

**First-run and install problems are the most valuable reports of all** — we cannot reproduce first-boot state on a machine that is already installed.

**Pull requests can be opened by collaborators only.** That is a setting on this repository, so if you are not a collaborator, GitHub will not let you open one, however small the change. To offer a fix, describe it in an issue: what is wrong, why it happens, and the approach you would take. A report that leads to a fix is credited by name in the changelog.

**A fix offered as a fork branch, or as code in an issue comment, is not picked up either.** Outside code is never merged, fetched or run here, whatever route it arrives by. [Security & Contribution Guidelines](#security--contribution-guidelines) says why, and how a contribution is audited and rebuilt. What does help is a reproducible report: [Reporting Issues](#reporting-issues) lists what to include.

Two more things to know:

- **If you are a collaborator, open an issue first for anything non-trivial**, so we can agree on the approach before you invest the time.
- **Prefer describing a workaround in the issue over documenting it in the repo.** A documented workaround has to be removed again once the underlying bug is fixed, and it can outlive the bug.

## Making Changes

These steps are for collaborators, who are the only people able to open a pull request here. If you are not a collaborator, [Issues Are Preferred Over Pull Requests](#issues-are-preferred-over-pull-requests) says what to do instead.

1. Create a branch from `main`
2. Make your changes
3. Run the full test suite: `node --test 'test/*.test.js'`
4. Add a changelog fragment under `changelog.d/` describing your change — see the convention below. Do not edit `CHANGELOG.md`.
5. Submit a pull request

### Changelog fragments

`CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com/) with one addition, but a change does not edit it. It adds one file, `changelog.d/<issue>.<slug>.<type>.md`, holding one Markdown list entry (`- ` then the text; continuation lines may follow; no heading, no code fence). The release preparation compiles the fragments into `[Unreleased]` and deletes them, so parallel branches never conflict on the same lines. `docs/changelog-fragments.md` is the full contract: name grammar, body rule, ordering and refusals.

The `<type>` you choose is load-bearing: it names the subsection the entry lands under, and the release tooling derives the version bump from it.

| `<type>` | Subsection | Use for | Bump |
|---|---|---|---|
| `added` / `changed` / `removed` / `deprecated` | `### Added` / `### Changed` / `### Removed` / `### Deprecated` | user-visible behavior | minor |
| `fixed` / `security` | `### Fixed` / `### Security` | bug and security fixes | patch |
| `internal` | `### Internal` | refactors, test-only changes, tooling, CI, **documentation** | patch |

Pick by **user-visible impact**, not by how many files changed: a one-line behavior change is `changed`, a large refactor nobody notices is `internal`. Documentation-only edits go under `internal` — still logged for history, but patch-tier so doc churn doesn't inflate the minor version. There is no other type: a name outside the grammar is refused, so `docs` or `documentation` is not a fragment and the wrap's changelog gate reports it as unlogged work rather than accepting it.

Every pull request writes a fragment — the transition that once let a pre-boundary pull request add its entry directly under `[Unreleased]` has ended; `docs/release-process.md` "What is still manual" names when.

**PR fragment gate.** A pull request whose diff touches `lib/`, `server.js`, `public/` or `scripts/` must add a fragment, or carry a `Changelog: none <reason>` line in the pull request body as the escape — enforced in CI by `scripts/changelog-fragment-gate.js`, recorded word for word in `docs/release-process.md` under "PR fragment gate". A pull request that touches none of those paths is not asked for one; the suite separately checks that every file under `changelog.d/` is a valid fragment (`test/changelog-fragments-repo.test.js`), whichever pull request it ships on.

### Commit Messages

- First line: concise summary (72 chars max)
- Focus on *why*, not just *what*
- Reference issue numbers where applicable

### Code Style

- Follow the existing code style (no linter configured — match what's there)
- All functions should have JSDoc comments
- Write tests alongside implementation
- Zero npm dependencies — use the Node.js standard library (rule 7 under Security & Contribution Guidelines)

## Reporting Issues

Open an issue on GitHub with:
- What you expected to happen
- What actually happened
- Steps to reproduce
- TangleClaw version (`curl localhost:3102/api/version`)
- Node.js version (`node --version`)

### For Install, First-Run, and "It Won't Load" Problems

These are the reports we most want and least able to reproduce, so raw output beats description. Paste whatever of this you can:

```bash
launchctl list | grep tangleclaw          # services: middle column is exit status, '-' PID means not running
cat ~/.tangleclaw/logs/server.err.log     # startup crashes land here
tail -50 ~/.tangleclaw/logs/tangleclaw.log
cat ~/.tangleclaw/config.json             # redact any tokens before pasting
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3102/api/health
pwd                                       # where you cloned — matters on macOS, see below
```

Also worth mentioning:

- **Where the repo is cloned.** On macOS, a clone under `~/Documents` or `~/Desktop` sits behind a privacy boundary the launchd-spawned server may not be able to read, which can make the server fail on startup with nothing obvious on screen.
- **Whether the dashboard shows a banner**, and which one — "newer code on disk" (your checkout moved ahead of the running server) is a different problem from an update-available notification.
- **Which URL you opened**, including `http://` vs `https://`. Port 3102 serves one protocol at a time.
- **A screenshot** of anything visually wrong. It's often faster than describing it.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.

## Security & Contribution Guidelines

TangleClaw launches AI sessions that run with real permissions on real machines, so every incoming
pull request is audited as a potential supply-chain vector. None of this is a judgement about you —
it is the same process for everyone, and it is designed so that a good contribution still gets in.

Pull requests can be opened by collaborators only (see
[Issues Are Preferred Over Pull Requests](#issues-are-preferred-over-pull-requests)), so where a
point below speaks of a pull request, it is a collaborator's. If you are not a collaborator, your
contribution is the issue you write. Points 2 and 3 hold for a fix described there as they do for a
pull request, and the caution behind every point is why code offered some other way, as a fork branch
or a patch in a comment, is not fetched or run.

1. **Scope.** One issue per PR, and nothing outside it. A diff that touches files unrelated to the
   issue is closed regardless of quality: from the outside, scope overrun and probing look identical.

2. **Zero Trust — and you still get the credit.** Maintainers audit pull requests as raw text
   diffs. We do not check out contributor branches or run contributor code on our own machines.
   (CI does run your tests, in an isolated runner with a read-only token and no access to secrets.)
   If your logic is sound, we reconstruct the fix in a clean commit and credit you by name — a
   `Reported-by:` trailer, a named line in the `CHANGELOG.md` entry, and a link to your PR, because
   the reconstruction is derived from the issue and never transcribed from your diff, so the bytes
   landing are ours even though the fix is yours. A fix described in an issue is treated the same
   way: a report that leads to a fix is credited by name in the changelog.

3. **Because we reconstruct it, your explanation is worth more than your code.** The most valuable
   contribution, whether a collaborator's pull request or an issue, describes the bug precisely,
   says why it happens, and explains the approach. A clear
   description gets reconstructed and shipped. A large, clever, unexplained diff does not, however
   good it is.

4. **Forbidden files.** `data/hooks/`, `hooks/`, `scripts/`, `deploy/` and `.github/workflows/` are
   off-limits unless a maintainer has asked for a change there on a specific issue. These run on
   maintainer machines or in CI *without anyone choosing to run them*, which is what separates them
   from ordinary source. Modifications there are treated as payload and the pull request is closed.

5. **Tests are welcome, and they are executable code.** Please add tests for your change — the suite
   is `node --test 'test/*.test.js'`. They are audited line by line like any other file and
   reconstructed the same way, so keep them small and obvious.

6. **Reviewable text only.** No binary files, and no generated, minified or vendored code: none of
   them can be read as a diff, which is the only review we perform. Source must also contain no
   bidirectional control characters, no zero-width or invisible characters, and no non-ASCII
   homoglyphs standing in for ASCII in identifiers. Those three make a diff *render* differently
   from what it *executes*, which defeats a text audit by construction rather than by degree.
   Ordinary Unicode in prose, comments and string literals is fine — it is the invisible and the
   disguised that are the problem, not the non-English.

7. **No new dependencies.** Adding third-party packages introduces supply-chain risk that this
   project has deliberately designed out. TangleClaw has zero npm dependencies: any pull request
   adding a `package.json`, a lockfile, or a `node_modules` reference is rejected without further
   review. Solve it with the Node standard library, or open an issue arguing the case before
   writing code. TangleClaw does run on a few external tools (Node.js, tmux, Caddy and git among
   them), each because the product cannot work without it. ADR 0012 records that line, and that
   nothing is installed only so the repository can check itself.

Expect a rigorous review and some back-and-forth. That is not hostility — it is the same bar the
maintainers hold themselves to, and a contribution that clears it is genuinely valued.
