# ADR 0027: Remote Browser QA — Client-Host-Relative Loopback Boundary and `operatorHost`-Aware Defaults

**Status:** Proposed (2026-12-21). Drafted by `TC-Lane-D` (Builder) under PM dispatch (`v6.8.18`
Wave 1, Car W1-D), per the Rule Authoring Policy — Builders author rule text, the ProjectManager
coordinates only. Nothing in this ADR is itself a binding rule: it is pending Architect
ratification and Operator approval before either proposed rule text below is activated in
`data/global-rules.md`, a QA Role Overlay, or any session-rule store.
**Source:** [#3668](https://github.com/Jason-Vaughan/TangleClaw/issues/3668) (cross-fleet QA rule
gap, relayed via `TA-PM` → `Project Master`, with `TC-Lane-Arc` recommendation `b4485fc4-5754-4b3e-a370-69a8746b7571`)
and [#3635](https://github.com/Jason-Vaughan/TangleClaw/issues/3635) (Operator Directive,
2026-12-09, during `v6.8.8` Wave 1).
**Decision owner:** TangleClaw Architect (ratification) and the Operator (final approval of any
rule-file edit).
**Drafting owner:** `TC-Lane-D` (Builder), Car W1-D.

---

## Context

Two related, separately-filed gaps surfaced during live QA work on this fleet:

- **#3668** — browser automation (e.g. `claude-in-chrome`) run on a remote client or isolated
  context relative to the host running the service under test cannot navigate to `localhost`,
  `127.0.0.1`, or `::1`, even when a host-local `curl` against the same URL returns `200 OK`. The
  MagicDNS/tailnet HTTPS origin (`https://<host>.ts.net:<port>/`) succeeds immediately in the same
  situation. No existing rule states that loopback addresses are client-host-relative, so nothing
  stops a dispatch from handing a remote browser a loopback URL.
- **#3635** — during `v6.8.8` Wave 1, a Builder's isolated scratch-server smoke check opened
  `http://127.0.0.1:63072/` through a remote Chrome MCP extension connected to the Operator's
  remote computer. Because the Operator was connected over Tailscale MagicDNS, `127.0.0.1`
  resolved on the Operator's own machine, not the TangleClaw host — the tab could not load, and it
  interrupted the Operator with a dead tab.

Both are instances of the same underlying fact: **loopback is a property of the machine running
the client, not of the service being reached.** A rule naming the service's host is not enough —
the rule must also name which machine is doing the navigating.

## Already-landed supporting mechanism (verified against the live code, not assumed from the issues)

Before drafting rule text, the real code was read rather than trusting the issues' own "How"
sections at face value (per this repo's own verify-before-building discipline):

- `scripts/with-scratch-server.js` already binds its scratch server to `127.0.0.1` only (companion
  issue #3666; see its own module header and the `srv.listen(0, '127.0.0.1', ...)` call) — never
  `0.0.0.0`. Proposed Rule Addition 3 below (`#3668`) is already satisfied by this mechanism; this
  ADR documents it, not re-implements it.
- `operatorHost` is already resolved and surfaced via `tc whoami` (`lib/routes/tc.js`, the
  `operatorHost`/`operatorNote` resolution around its `whoami` handler) and threaded through
  session priming (`lib/sessions.js`'s `primeOptions.operatorHost`). A Builder's browser-QA tooling
  can read this field today. **#3635's ask is a guidance/default change — prefer headless local,
  derive any HITL display URL from this existing field — not new plumbing.** No product-code
  change is proposed here; `lib/routes/tc.js` and `lib/routes/sessions.js` are outside this car's
  file scope (`docs/*` only) and outside what either issue actually needs built.

## Proposed Rule Text — #3668 (Global / Fleet Common Core + QA Role Overlay)

1. **Loopback is client-host-relative.** `localhost`, `127.0.0.1`, and `::1` always identify the
   machine executing the client/browser; use them only when the browser and the target service
   provably share the same host/network namespace.
2. **Never hand a remote browser a loopback URL.** When dispatching browser QA to a lane whose
   browser is remote or loopback-isolated, provide an approved remote HTTPS/tailnet ingress origin
   rather than `127.0.0.1`/`localhost`.
3. **Keep backend loopback-bound; front via approved ingress.** Keep scratch/preview backend
   processes bound strictly to `127.0.0.1:<port>` (never `0.0.0.0` — security companion #3666,
   already true of `scripts/with-scratch-server.js` today) and expose test UI only through an
   approved, explicitly authorized HTTPS/tailnet reverse proxy with mandatory post-QA teardown.
4. **Evidence boundary.** Treat host `curl` as backend-only liveness evidence, never browser
   reachability proof; URL-unfurl is not a loopback/private reachability test either.

**Proposed rule targets (not edited by this ADR):** Team Common Core (Rule #280 /
`data/global-rules.md`); `TC-Lane-QA` Role Overlay (Rule #534, `A-QA-ROLE-1`). Cross-project note:
`TA-PM` tracks the parallel update to TA's own Rule #477.

## Proposed Rule Text — #3635 (Builder / Team Common Core Rule #276 §3 amendment)

1. **Default automated Builder browser QA to headless local** (Playwright/Chromium on the
   TangleClaw host) for any non-HITL smoke check — zero surprise tabs on the Operator's browser,
   whatever the local-vs-remote topology.
2. **When HITL viewing is needed and the Operator is remote** (Global Rules / `operatorHost`
   declares a remote host), never pass `127.0.0.1` or `localhost` to the Operator's browser — open
   the configured `operatorHost` URL instead (leaving a trailing space in chat links, per this
   repo's Global Rules), and close the tab when done.
3. **Product code, if any is ever added:** derive display/smoke URLs dynamically from the existing
   `operatorHost` config only — zero hardcoded hostnames or Tailscale-only assumptions (Operator
   Directive, 2026-12-09: "Do NOT hardcode Tailscale, MagicDNS, or host-specific URLs into default
   TangleClaw product code").

**Proposed rule target (not edited by this ADR):** Builder Overlay / Team Common Core Rule #276 §3.

## Consequences

- No behavior changes yet: this ADR records a drafted proposal. Until the Architect ratifies and
  the Operator approves an edit to `data/global-rules.md` and/or the QA Role Overlay, the rule text
  above governs nothing.
- Once ratified, a dispatch that hands a remote-browser lane a bare `127.0.0.1` URL becomes a
  rule violation, checkable the same way other Global Rules violations are.
- This repo's existing loopback-bind behavior (`scripts/with-scratch-server.js`, #3666) needs no
  change to comply — it already satisfies Proposed Rule Addition 3.

## Open items for ratification

- Exact wording and placement inside `data/global-rules.md`'s Team Common Core section (the
  Architect's call once ratified — this repo's `CLAUDE.md` mirrors that file and must be updated in
  the same commit per its own header comment).
- Whether `TC-Lane-QA`'s Role Overlay Rule #534 needs its own companion edit, or can simply
  reference this ADR.
- The TA fleet's parallel Rule #477 update is tracked by `TA-PM`, out of this repo's scope.
