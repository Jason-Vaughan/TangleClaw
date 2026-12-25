# The Every-10-Releases test-suite audit

*Built for #3490. This page says what the audit covers, the five guards Stage 1 now runs for it
continuously, and the cadence for the parts those guards cannot automate — reading a sample of
the suite by eye for the thing none of them can catch: a check that runs, asserts something, and
proves nothing about the code it names.*

## Why a cadence, not just the guards

The five guards below (`scripts/hygiene-guards.js`) catch *regrowth*: a new file that reintroduces
a pattern this audit already worked to retire, or an existing file that grows past a line cap. They
cannot catch the thing #928 R-1 named and #3490 fixed 23 instances of: a test that reads product
source as text and asserts a property of the TEXT, which stays green whether or not the branch it
names is reachable, correct, or still exists in the shape the assertion assumes. Finding those takes
a person reading a sample of the suite with that specific question in mind — "if I deleted the
behavior this asserts about and kept the string it matches, would this test still pass?" — which is
exactly the question a mutation would ask, and exactly what no static guard can automate.

**Cadence: once every 10 releases** (tracked informally by the Integrator against `CHANGELOG.md`'s
released-version count), pick a sample of `test/*.test.js` files — favor the oldest-converted or
largest-by-line-count, via `node scripts/test-size-guard.js` for the latter — and read each one
asking the question above. A file that fails it is a candidate for the same lift.js/`_mini-dom.js`/
`vm` conversion #3490 ran across history-drawer, master-settings, master-drawer, wrap-drawer,
openclaw-detect and the others — `test/history-drawer-uploads.test.js` and
`test/master-settings-frontend.test.js` are worked, read-first examples of the harness shapes that
convert cleanly (a lifted render function run against `test/_mini-dom.js` with real inputs; a `vm`
sandbox loading the whole shared component with `test/_api-helper-globals.js`).

## The five Stage 1 guards

The three with a baseline below are a `--check`/`--write-baseline` ratchet in the same style as the pre-existing
`scripts/audit-dead-exports.js`: a growing list fails, a baseline entry that is now stale (the file
converted, shrank, or is gone) also fails — the tracked list only ever gets smaller. Run any one
directly (`node scripts/<name>.js` for the plain report, `--check` for the Stage 1 verdict), or all
five together through the barrel:

```bash
node scripts/hygiene-guards.js --check
```

| Guard | Catches | Baseline |
|---|---|---|
| `test-skip-static-guard.js` | A static `it.only`/`describe.only`/`it.todo`/`describe.todo`, or a static `it.skip`/`describe.skip` with no ledger comment (a `#<issue>` or the word "ledger" on its own or the preceding line) | None — zero-tolerance; none exist today |
| `test-size-guard.js` | A `test/*.test.js` file over 1,500 lines | `test/test-size-baseline.json` |
| `test-fragment-name-guard.js` | A file under `test/` that names a changelog fragment waiting in `changelog.d/`. A release deletes the fragment, and the test then fails on the release commit (#4116). Look the entry up by issue number instead, or invent a name for sample data | None — zero-tolerance |
| `test-soak-duration-guard.js` | A real `setTimeout`/`setInterval` wait in a `small`/`medium` tier file (use `node:test`'s mock-timers API instead — `test/terminal-drag-copy.test.js`'s ghost-mouse-window and long-press tests are the worked example — or move a genuine real-time probe to the `large`/soak tier Lane A's `scripts/test-stage.js` hook owns) | `test/soak-duration-baseline.json` |
| `public-behavior-guard.js` | A new `test/*.test.js` file that reads a `public/*.js` file as source text with no runtime proof (`scripts/audit-source-readers.js`'s own `regex` class, filtered to `public/`) | `test/public-behavior-baseline.json` |

A baseline entry is not an open TODO assigned to whoever touches the file next — some are
legitimately-structural residue (a CSS rule, a template-interpolation placement, a cross-file
wiring check at module scope with no single function to run) that the Every-10-Releases read above
is better placed to judge case by case than a guard's blanket count.

### `audit-source-readers.js`'s own recognition

`public-behavior-guard.js` is built directly on `scripts/audit-source-readers.js#triage`'s `lift`
class, which recognizes four ways a test RUNS a shipped file instead of merely reading its text:
`test/helpers/lift.js` (brace-matched extraction), `test/_api-helper-globals.js` (a whole-file `vm`
load), `node:vm`/`vm` used directly, and a direct `require('../public/x.js')` (`public/*.js`'s own
IIFE binds to `globalThis` when `window` is absent, so a plain `require()` executes it —
`test/terminal-tap-link.test.js`'s convention, and the one `test/terminal-selection-fix.test.js`,
`test/terminal-drag-copy.test.js`, `test/terminal-touch-scroll.test.js` and
`test/select-mode-mouse.test.js` converted to in #3490). Extending this recognition is how a new
conversion's own file drops out of `public-behavior-guard.js`'s baseline on the next
`--write-baseline` — no guard-side change needed for a conversion that uses an already-recognized
mechanism.

## Changing a guard's cap or baseline

- **Shrinking a baseline** (a file converted, split, or its real-timer wait moved to mock timers):
  run the guard's own `--write-baseline` after the conversion lands, and commit the result alongside
  it — the shrink is the receipt that the conversion actually happened, not a separate step to batch
  later.
- **Raising `test-size-guard.js`'s 1,500-line cap**, or changing what counts as a "ledger comment" in
  `test-skip-static-guard.js`: a deliberate policy change, reviewed like any other, not a baseline
  edit — change the constant/pattern in the guard's own source.
