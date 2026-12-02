# Model rotation hotfix — rolling in a new model id or retiring a sunset one

Reversible, repo-only: every step below edits tracked files in this checkout and runs a local
script or test; nothing here restarts a live install, touches `~/.tangleclaw/tangleclaw.db`, or
calls a vendor's billing/account APIs. One operator, roughly 5 minutes once the audit has told
you what changed.

## When to use this

`node scripts/audit-engine-models.js` (or its CI gate, `test/model-catalog-integrity.test.js`)
reports a `NEW` or `RETIRED` finding for an engine — a vendor shipped a model this repo's
`data/engines/<id>.json` doesn't offer yet, or dropped one this repo still offers. This is the
repeatable procedure #3442 exists to make unnecessary to reinvent each time a vendor rotates.

## When NOT to use this

- A `LEGACY_CLAUDE_VARIANTS` or `ENGINE_DRIFT` finding, with no `NEW`/`RETIRED` alongside it.
  Those are a different problem (a hardcoded id in `public/`, or this machine's
  `~/.tangleclaw/engines/` copy diverging from the repo) — see "Related findings" below.
- The audit's `cliProbes`/`probesSkipped` say the relevant CLI couldn't be reached at all. Install
  or update the CLI, or wait for its roster/cache file to exist on a machine that has it, before
  trusting a `NEW`/`RETIRED` finding for that engine — the audit never reports RETIRED from a
  probe that could not run, but it also can't tell you anything new from one.

## Prerequisites

- A clean checkout of this repo, on a branch (this touches tracked files).
- The engine's CLI installed and runnable at least once, for a live-probed engine (Codex, Grok,
  Antigravity) — the audit reads a cache file or runs the CLI directly; see
  `scripts/audit-engine-models.js`'s own header comment for exactly what each engine probes.

## Procedure

1. **Run the audit.**

   ```sh
   node scripts/audit-engine-models.js
   ```

   Read the `NEW`/`RETIRED` sections. Each line names the engine and the model id; a `RETIRED`
   line also says which `data/engines/<id>.json` still offers it.

2. **Rolling in a `NEW` model: edit the engine's profile.**

   Open `data/engines/<engine>.json` and add the id to `models.offered`. If the live roster gave
   you a label (the audit's report shows one), carry it into `models.roster.models` only when that
   profile's `roster.source` is `static-list` — a `codex-models-cache`-sourced profile reads its
   roster from the CLI at runtime and never lists it in the file.

   Update the profile's `models.evidence.offered` (or add one) with what you just observed: the
   command you ran, the date, and the id(s) it returned. This repo's existing profiles are the
   pattern — read `data/engines/codex.json`'s or `data/engines/grok.json`'s `evidence` blocks
   before writing your own; an evidence note with no command or date is worse than none.

3. **Retiring a `RETIRED` model: remove it from `offered`, don't delete history.**

   Remove the id from `models.offered` in `data/engines/<engine>.json`. If the profile declares a
   `migrations` block (added for model-sunset handling under #3440/#3456), add an entry naming
   what replaces it and when you confirmed the retirement — but only once that block actually
   exists in `data/engines/<engine>.json` on `main`; as of #3442 none of the five profiles carry a
   populated one yet, so check first rather than assuming the field is there.

4. **Re-run the audit** to confirm the finding is gone:

   ```sh
   node scripts/audit-engine-models.js
   ```

   A `RETIRED` finding you just fixed should no longer appear for that engine. A `NEW` finding you
   just rolled in should no longer appear either — if it still does, the id you added doesn't
   match what the live roster reports (check for a typo, or a `hidden`/`visibility` entry the
   audit correctly treats as not-really-offered).

5. **Run the integrity gate and this engine's own model tests:**

   ```sh
   node --test test/model-catalog-integrity.test.js
   node --test test/engine-models.test.js
   ```

   The gate's own unit tests run against synthetic fixtures (never your edit), so they should
   already be green; its one real-repo check (the `gate:` suite at the bottom of the file) only
   covers `public/` and this project's own `.tangleclaw/project.json`, not `data/engines/*.json` —
   a profile edit alone won't move it. `test/engine-models.test.js` is what actually exercises
   `data/engines/<engine>.json` end to end (schema validation, `offered`/roster agreement); it
   failing on your edit means the profile itself is malformed, not that this hotfix is wrong.

6. **Changelog and PR.** Record the rotation the way every other change here does (a
   `changelog.d/<issue>.md` fragment per `docs/changelog-fragments.md`, PR body What/Why/Test
   plan) — this runbook does not replace that, only the detection-and-edit steps before it.

## Related findings (not this runbook)

- **`ENGINE_DRIFT`** — `data/engines/<id>.json` (repo) and `~/.tangleclaw/engines/<id>.json` (this
  machine's synced copy) disagree. Expected and harmless while an engine-profile change is
  in flight on another branch; otherwise, whichever side is stale needs the normal engine-profile
  sync path (not this runbook — nothing here writes to `~/.tangleclaw/`).
- **`LEGACY_CLAUDE_VARIANTS`** — a `claude-*`-shaped id hardcoded in `public/*.js`, this project's
  own `.tangleclaw/project.json`, or another TangleClaw-managed project's stored config, that
  `data/engines/claude.json`'s current `offered` list has moved past. This is never
  vendor-confirmed (unlike `RETIRED`) and the fix lives in whatever file hardcoded the id, which
  this runbook's scope does not cover — file an issue naming the file and the stale id, or fix it
  directly if it's in your own car's file ownership.
