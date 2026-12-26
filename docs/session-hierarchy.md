# Session hierarchy

A standing relationship letting one project's session (the **superior**) direct another's (the
**subordinate**) within a fixed set of delegated scopes -- wrap it, clear it, or point it at work --
without the operator in the loop for every call. #1578.

This is a persistent, project-level config an operator sets up once. It is **not** a replacement
for the ephemeral, per-sprint delegated lifecycle authority a control assignment already grants
a Fleet Coordinator or ProjectManager (`CLAUDE.md`'s own #2824 mechanism): that authority lives only
as long as a sprint assignment names the caller, all-or-nothing across wrap/launch/clear. Session
hierarchy is the opposite shape -- it outlives any one sprint, and it is scoped action by action.

## Setting it up

Write `<subordinate-project-path>/.tangleclaw/session-hierarchy.json`:

```json
{
  "reportsTo": "Superior",
  "delegatedScope": ["wrap", "clear"]
}
```

- `reportsTo`: the superior project's name, or its numeric id, as a string.
- `delegatedScope`: any of `plan`, `build`, `pr`, `wrap`, `clear`. An unrecognized or
  operator-reserved entry is a validation **error**, not a silent drop -- `lib/session-hierarchy.js`'s
  `setConfig`/`normalizeHierarchyConfig` refuse to write it.

There is deliberately no SQL migration for this: it is a small JSON file per subordinate project,
the same pattern `lib/medusa-registry.js` uses for its own workspace-id registry.

## Never delegable

However `delegatedScope` is written, and whatever any OTHER authority mechanism (including the
Admin-PM, or a #2824 sprint assignment) separately grants the same caller, these never reach a
superior through this relationship:

`external_pr`, `release`, `ci`, `deploy`, `secrets`, `delete_data`, `service_restart`,
`delete_project`, `kill_session`.

The kill-session route (`DELETE /api/sessions/:project`) explicitly refuses a configured superior
with `403 SUPERIOR_ACTION_FORBIDDEN`, named so the refusal reads as "you are a configured superior,
and this is exactly the one thing that never covers" rather than a generic caller refusal.
`delete_project` (`DELETE /api/projects/:name`, `server.js`, outside every file envelope this
car has had) is already safe without any `#1578`-specific code at all: it requires
`operatorProjectCaller`, which a PROJECT-kind caller -- a configured superior included -- never
satisfies. Verified by reading the route, not assumed. It just means that route's refusal reads
as a generic operator-only one rather than a hierarchy-aware `SUPERIOR_ACTION_FORBIDDEN` -- the
same cosmetic (not security) gap `DELETE /api/sessions/:project` had before this PR named it
explicitly, left here as a legibility improvement for a future car in that file's actual scope.

## Server enforcement (what's wired today)

- `POST /api/sessions/:project/wrap` -- a configured superior with `wrap` delegated passes the
  same gate the operator/Admin-PM/#2824-delegate already use (`lib/routes/wrap.js`'s
  `_hierarchyOrLifecycleCaller`, additive: it never narrows what already worked).
- `POST /api/sessions/:project/command` with `/clear` -- a configured superior with `clear`
  delegated passes the existing governed-clear gate (`lib/routes/sessions.js`'s
  `_isDelegatedSafeClear`), under the SAME precondition #2824's own delegation already requires:
  the target lane must currently compose `AVAILABLE`/`safe-to-clear`. A busy, held, or stale lane
  refuses a configured superior exactly as it refuses anyone else.
- `DELETE /api/sessions/:project` (kill) -- always refused to a configured superior, explicitly.

## The handshake (what a superior and subordinate actually do)

A superior does not simply issue a wrap/clear mid-sentence. It sends a plain-language instruction
-- `prepare to wrap` or `prepare to clear` -- over Medusa. The subordinate commits its work, writes
its handoff notes, and replies `ready`. Only then does the superior make the real `wrap`/`clear`
call. Neither side infers consent from anything less literal than those exact phrases.

`lib/session-hierarchy.js`'s `generateSubordinateInstructions`/`generateSuperiorInstructions`
produce this handshake's text deterministically, for either side's own startup primer.

## Wired into the real startup text

The actual text a live session reads at `tc start next` (and the pasted push-mode prime) is
assembled by `lib/sessions.js`'s `_collectPrimeSections` -- the function that already builds the
`## Session Ownership`/`## Scope Guard` identity block. It calls
`launch-sequence.js#sessionHierarchyAddendum(project)` (itself built on
`operating-primer.js#appendSessionHierarchySection` and `lib/session-hierarchy.js`'s own
generators) right after the scope guard, in the same `add('identity', ...)` shape
`sessionOwnership` already uses, and appends the result whenever it is non-null. Both
`renderLaunchSteps` (pull/`tc start next`) and `generatePrimePrompt` (push) share this one call
site, so a configured subordinate or superior sees its block through either delivery path.
(Ruling A506-W2B-SCOPE-R1 widened this car's file envelope to include `lib/sessions.js` for
exactly this wiring, after the Allowed File Envelope originally excluded it.)

## Wired: Medusa sender verification

`lib/medusa.js`'s `getMessages(sessionId)` (Ruling A506-W2B-SCOPE-R2 widened this car's file
envelope to include it) annotates every returned message with `fromConfiguredSuperior`: whether
the message is from the CURRENT active session of a project the recipient answers to. Both of
these must hold:

- **the hierarchy names the sender**: `isAuthorizedSuperiorSender` accepts its `from`, never a
  stale workspace id;
- **TangleClaw's own record of sends confirms it** (`lib/medusa-exchanges.js#recordedSenders`): a
  send bound to this message's Hub id, made by a verified launch or the signed-in operator, from
  the workspace `from` names, to this session. For mail carried over from an earlier session, the
  record must name that session's workspace and this same project.

Two independent bindings make the hierarchy name a sender (#3552), checked in this order:

1. the recipient's hierarchy config `reportsTo` superior, as above;
2. the recipient's explicitly named, verified **Fleet Coordinator**: its own `project.json`
   names the coordinator in `workloadNudge.coordinatorProject` (a default or invalid value names
   nobody; the group-membership fallback other modules use is deliberately not consulted), that
   name resolves to a live, unarchived project other than itself, the coordinator's `project.json`
   carries `fleetCoordinator: true`, the coordinator holds an active `project-manager` coordinator
   role (an `architect` role never qualifies), the coordinator's name ends case-sensitively in
   `-PM` with a non-empty prefix (the same `derivePrefix` rule `lib/fleet-provisioner.js`'s
   `verifyCoordinatorAuthority` applies, reused rather than restated), and the coordinator has an
   active session whose registered workspace id is the sender.

A coordinator's workspace id is re-minted on every launch, so a member can never trust a
remembered id; both paths resolve the current one from the registry at read time, which is what
makes a stale id read `false`. Every fact in the second path is server-owned state, never
anything the envelope claims. A missing fact reads as "not the coordinator" and is named at debug
level, so a member whose coordinator reads `false` can be diagnosed; a lookup that throws anywhere
along the path reads the same way (warned) rather than an exception out of an inbox read -- while a malformed or
failing fleet binding can never revoke a hierarchy superior's standing. This module stays deliberately
store-agnostic otherwise (every other function here works from a caller-supplied path/id alone),
so the lookup degrades to `false` rather than throwing when no SQL store is available at all --
the same posture every other optional fact in this module takes. The annotation is purely
descriptive: `lib/medusa.js` makes no authority decision itself. A consumer that treats an
incoming "prepare to wrap"/"prepare to clear" instruction as authoritative checks this flag
before acting on it.

**`false` means "not confirmed by our record". It does not mean "forged".** A superior's own
broadcast and its loop rounds have no send on record, so they read `false`, and so do the cases
listed in `docs/medusa-delivery.md` ("Limits"). A session that receives "prepare to wrap" or
"prepare to clear" with `false` should neither obey nor ignore it, but ask its superior back with
`tc message send` and act on the confirmed answer. `tc message read` prints
`(your superior, confirmed)` between the sender and the colon when the flag is `true` and nothing when it is
`false`, so a "prepare to wrap" or "prepare to clear" without that mark should be asked back. The text a
subordinate session starts with says so too.
The flag is worked out on every read, so a message read in the instant before its send is recorded
turns `true` at the next read. The message itself is shown either way, and holds, stops, wakes and
unread counts never use the flag.

## Verified, not wired (no code needed)

`delete_project` needs no `#1578`-specific code: see "Never delegable" above -- `DELETE
/api/projects/:name` already requires operator identity, which a configured superior never
satisfies. That route (in `server.js`) could still get an explicit, hierarchy-aware
`SUPERIOR_ACTION_FORBIDDEN` refusal for legibility, the same improvement `DELETE
/api/sessions/:project` got in this PR -- cosmetic, not a security gap, and left for whichever
future car's envelope actually includes `server.js`.
