# Model rotation hotfix — rolling in a new model id or retiring a sunset one

Reversible, repo-only: every step below edits tracked files in this checkout and runs a local
script or test; nothing here restarts a live install, touches `~/.tangleclaw/tangleclaw.db`, or
calls a vendor's billing/account APIs. One operator, roughly 5 minutes once the audit has told
you what changed.

## When to use this

`node scripts/audit-engine-models.js` (or its CI gate, `test/model-catalog-integrity.test.js`)
reports a `NEW` or `RETIRED` finding for an engine — a vendor shipped a model this repo's
`data/engines/<id>.json` doesn't name yet, or dropped one this repo still names. This is the
repeatable procedure #3442 exists to make unnecessary to reinvent each time a vendor rotates.

**A `NEW` finding is not urgent for Codex, Grok or Antigravity.** Since #4265 their pickers show the
list the installed CLI keeps, so a new model can be chosen without a change here. `offered` is what
a picker shows, unconfirmed, while that list cannot be read. Claude and Aider have no such list: for
them `offered` is still what decides. A `RETIRED` finding matters for every engine, because
`migrations` is what names the replacement.

To keep a model that a CLI lists out of the pickers, add it to `models.deny` with a reason.

## When NOT to use this

- A `LEGACY_CLAUDE_VARIANTS` or `ENGINE_DRIFT` finding, with no `NEW`/`RETIRED` alongside it.
  Those are a different problem (a hardcoded id in `public/`, or this machine's
  `~/.tangleclaw/engines/` copy diverging from the repo) — see "Related findings" below.
- A `MIGRATION_CONFLICT` finding. **Do not run this procedure's "roll in a NEW model" step on
  one** — see "Related findings" below; it needs reconciliation, not a fresh `offered` entry.
- The audit's `cliProbes`/`probesSkipped` say the relevant CLI couldn't be reached at all. Install
  or update the CLI, or wait for its roster/cache file to exist on a machine that has it, before
  trusting a `NEW`/`RETIRED` finding for that engine — the audit never reports RETIRED from a
  probe that could not run, but it also can't tell you anything new from one.
- Note on Codex specifically: the audit never reports `RETIRED` for Codex from an offered id
  simply being absent from its cache, even a fresh one — that cache is one account's own roster,
  never a vendor-wide fact, so absence there is deliberately silent rather than hedged. A Codex
  id can still surface via `NEW` (the cache lists it live) or via step 3's deterministic gate (a
  `migrations` entry you've already confirmed). If you suspect Codex has genuinely sunset a
  model this repo still offers, confirm it independently (a different account/tier, or the
  vendor's own announcement) and record it as a `migrations` entry yourself — this audit will not
  tell you on its own.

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
   profile's `roster.source` is `static-list` — every other source is read from the CLI at runtime
   and never listed in the file.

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

   Once a profile's `migrations` DOES carry the entry you just confirmed, the deterministic
   `RETIRED` gate in `test/model-catalog-integrity.test.js` starts asserting against it for real:
   it fails CI if that same id is still in `offered`, a `defaults` value, or either of the two
   tracked model-bearing UI arrays (`public/ui.js`'s `ADVISOR_MODEL_PRESETS`,
   `public/api-helper.js`'s `ModelPresetList` `<datalist>`) — so step 3 isn't done until those are
   clean too, not just `offered`.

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

   Most of the gate's unit tests run against synthetic fixtures (never your edit), so they should
   already be green. The `gate:` suite at the bottom of the file DOES run against your real edit
   for one thing: `audit.findDeclaredRetiredIdsStillPresent()` with no args, against this repo's
   real `data/engines/*.json` and the two tracked UI arrays — if step 3 left a retired id in
   `offered`/`defaults`/either array, this is what catches it, and it is the one assertion in this
   file that `data/engines/*.json` can actually move. `test/engine-models.test.js` is what
   exercises the profile end to end beyond that (schema validation, `offered`/roster agreement);
   it failing on your edit means the profile itself is malformed, not that this hotfix is wrong.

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
- **`MIGRATION_CONFLICT`** — a profile's own `migrations` block declares an id retired, but the
  vendor's LIVE roster still lists it. **This is a disagreement to resolve, not a `NEW` model to
  roll in** — re-adding it to `offered` on the live roster's say-so would silently undo a
  retirement nobody has actually confirmed is wrong. Resolve by checking which side is stale:
  re-verify the live roster yourself (the id may genuinely still be there, meaning the
  `migrations` entry was premature or wrong — correct or remove it), or re-confirm the retirement
  independently (the live roster entry may be lagging a rollout — leave `offered` alone and wait).
  Never "fix" this by deleting the `migrations` entry without checking which case it is.
