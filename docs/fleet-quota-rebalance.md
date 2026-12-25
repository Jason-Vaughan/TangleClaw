# Balancing a fleet by quota

A fleet can move its seats to another engine when the one they run on is low on quota, and back when
the quota returns. `lib/fleet-quota-balancer.js` decides, from the fleet's policy and the current
quota readings. `lib/fleet-rebalance-executor.js` carries the moves out. A fleet's seats are its
member projects, and a seat id is the project id as a string.

**Status.** Off until a fleet's own policy turns it on. The quota readings come from
`readQuotaHeadroom()` (#3483). In a version without it nothing moves, and the preview says so.

## In the dashboard

Open **⚙ Fleet Settings** of a fleet and go to **Quota & Model Load Balancing**.

- **Choose what to configure:** the whole fleet, a role group, or a seat inside one. A seat follows its
  role group, and the role group follows the whole fleet. Each setting says where its value comes from,
  and *Use inherited* goes back to that value. Role groups are made here, and are for balancing only.
- **Set** the primary engine and model, the ordered fallback chain, the quota levels at which seats
  move away and back, *Restore on reset*, the cooldown, the priority, and how much of a role group may
  move. Levels are the percentage of quota still left. Tick *No quota limit* for an engine that has no
  quota, such as a local model. Without a reading and without that tick, an engine never counts as
  having room.
- **Save balancing policy** saves these settings. *Save Fleet Settings* does not. If someone else changed
  the policy in the meantime, nothing is saved and your changes stay on screen.
- **The plan** lists the moves TangleClaw would make under the saved policy, why each other seat stays,
  and the next time a moved seat may go back. *Apply Recommended Rebalance* queues that plan.
- **Pin** and **Pin until reset**, on a seat, work at once.

Settings that have no control there (`maxTelemetryAgeMinutes`, the priorities each level reaches, a
target's effort and account, and the `global` layer) are kept when you save. Change them with the
routes below.

## Modes

| `fleet.mode` | What happens |
|---|---|
| `off` (default) | Nothing. Turning it off also drops the moves that are waiting. |
| `advisory` | The preview shows the moves, and the operator applies them. |
| `auto-boundary` | TangleClaw queues the moves itself. It looks once a minute. |

## When a seat moves

A queued move waits until all of this is true, so that no work is cut off:

- the seat is at rest, and its workload receipt says it is safe to clear;
- its inbox is empty, and it owes no reply;
- its worktree is clean and everything is pushed;
- its lane is not on HOLD or STOP, and no coordinator rotation is running.

The session is then wrapped and started again on the new engine. Before that, everything is decided
again from current readings: a move that is no longer wanted is dropped. A reading older than 15
minutes is refreshed first, at most every 5 minutes per engine. If there is still no current reading,
the seat stays where it is.

A move always changes the engine or the model. A fallback that is only another account (`poolId`) of the
engine and model the seat already runs is never used, because a session cannot be told which account
to use.

A seat whose quota is already used up may never come to rest. That case stays with the outage
takeover (`lib/engine-fallback-chain.js`).

**Launch mode and effort.** A launch mode is not carried from one engine to another. The seat gets the
one it had the last time it ran on that engine, or that engine's default. An effort level the new
engine does not offer is left out. The notice about the move says both.

**When a move fails**, the seat is started again on its old engine if it has no session. The move is
not tried again until the operator applies the plan again or changes the policy.

The fleet's coordinator gets a message when moves are queued, and when one is done or has failed.

## Routes

All are for the operator only. Applying and pinning also need a signed-in operator, so an install
with no login answers them with `403 LOGIN_GATE_REQUIRED`.

| Route | What it does |
|---|---|
| `GET /api/v6/fleets/:groupId/rebalance/policy` | The policy, its `revision` (0 before the first write), and each seat's engine, queued move and last move |
| `PUT /api/v6/fleets/:groupId/rebalance/policy` | `{ expectedRevision, policy }` replaces the policy. `409 REVISION_CONFLICT` when it changed since you read it. |
| `GET /api/v6/fleets/:groupId/rebalance/preview` | The moves that would be made now, the seats that stay and why, `nextRestoreAt`, and a `planId` |
| `POST /api/v6/fleets/:groupId/rebalance/apply` | `{ planId }` queues exactly the plan you saw. `409 PLAN_CHANGED` when it is a different one by now. |
| `POST /api/v6/fleets/:groupId/seats/:projectId/pin` | `{ pinned: true }` keeps a seat where it is, `{ pinned: true, untilReset: true }` until its quota starts again, `{ pinned: false }` releases it |

A pin also drops the seat's queued move. A move that is already running is not stopped, and the answer
says so in `moveRunning`.

Every change is in the activity log as `fleet.rebalance_*`: `policy_updated`, `applied`, `queued`,
`cancelled`, `moved`, `failed` and `pin`.
