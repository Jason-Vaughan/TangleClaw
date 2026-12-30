# Advisor and Discord

The two surfaces that reach an operator away from the desk: the Advisor's second opinion, and the Discord operator bridge.

## The Advisor

**Advisor** in the header opens its chat; the gear there holds its engine, its model and its Discord channel.

The Advisor (Morpheus) is a second global role beside Admin-PM, the Admin Fleet's lead seat, always zero-privilege: tool-stripped at launch, with its own filesystem sandbox, never able to launch, kill or wrap a session. Ask it for a read of the fleet, never for an action.

## The Discord operator bridge

In the global settings, **Operator bridge (Discord)** holds the channels, the projects in reach, the notices and the advisory limits. **Bridge step-up approvals** lists what was asked for in Discord and needs your yes on the dashboard.

The bridge is off by default. Enabling it lets the Discord helper deliver the operator's messages to Admin-PM and post typed server notices back: work blocked and unblocked, an operator-needed exchange, a waiting decision, an idle fleet, a silent lane, and the helper's own connection. A reply typed in Discord is conversation; it approves nothing.

## Waiting on YOU decisions

The chat's **Waiting on** panel lists what waits for you, for an AI or for a fleet member; answer an item or dismiss it. On a session's page, **Pending permission requests** lets you grant or refuse one operation.

A session blocked on a decision raises it as a durable request. The dashboard shows it under "Waiting on: YOU" and, with the bridge on, Discord receives a metadata-only notice, with a link to the dashboard when a remote address is configured. The project's `decisionAuthorityPolicy` records the class a decision falls back to when it names none; every class still answers through the signed-in operator, or through a server-verified release lease the operator minted.

## Switchboard messages

The number beside a session's Medusa switch opens the **Medusa inbox**, where you can also send a message to a session by its nickname. **Session loops** give another session a task with criteria for when it is done, and a limit for rounds and minutes.

Sessions coordinate through the Medusa switchboard. A project's `replyGuidance` is one line that replaces the standard text on how to reply. The project's `suppressNonActionableWakes` setting keeps an idle project session asleep while every unread message is only a shared-document notice; an ordinary message still wakes it, also one that needs no reply, unless a sender on the same TangleClaw server sent it with `--no-wake`. A message that needs a reply stays open until the initiator closes it.

To send a project message outside its fleet, put `--cross-fleet` or `--allow-cross-fleet` before the workspace ID. For example, `tc message send --cross-fleet --in-reply-to <message-id> <workspace-id> "Done"` opts in for that reply alone. The API equivalent is `allowCrossFleet: true`.

The global `medusaCrossFleetPolicy` defaults to `opt-in` on new and existing installations. With `blocked`, even an explicit request fails with 403 `CROSS_FLEET_FORBIDDEN`. Check `details.policyReason` for `CROSS_FLEET_BLOCKED` or `CROSS_FLEET_POLICY_UNAVAILABLE`. In either case a flag cannot help. Ordinary destinations, including same-fleet sessions and system listeners, remain reachable. This setting leaves Operator and Admin-PM sends, roster visibility and broadcasts unchanged.

## Notification policy

Each bridge notice kind can be turned off globally or per project from the bridge settings; an opted-out project is never paged. The decision notice honours the same policy under the kind `decision-waiting`.
