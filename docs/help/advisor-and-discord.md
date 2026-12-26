# Advisor and Discord

The two surfaces that reach an operator away from the desk: the Advisor's second opinion, and the Discord operator bridge.

## The Advisor

The Advisor (Morpheus) is a second global role beside Admin-PM, the Admin Fleet's lead seat, always zero-privilege: tool-stripped at launch, with its own filesystem sandbox, never able to launch, kill or wrap a session. Ask it for a read of the fleet, never for an action.

## The Discord operator bridge

The bridge is off by default. Enabling it lets the Discord helper deliver the operator's messages to Admin-PM and post typed server notices back: work blocked and unblocked, an operator-needed exchange, a waiting decision, an idle fleet, a silent lane, and the helper's own connection. A reply typed in Discord is conversation; it approves nothing.

## Waiting on YOU decisions

A session blocked on a decision raises it as a durable request. The dashboard shows it under "Waiting on: YOU" and, with the bridge on, Discord receives a metadata-only notice, with a link to the dashboard when a remote address is configured. The project's `decisionAuthorityPolicy` records the class a decision falls back to when it names none; every class still answers through the signed-in operator, or through a server-verified release lease the operator minted.

## Switchboard messages

Sessions coordinate through the Medusa switchboard. A project's `replyGuidance` is one line that replaces the standard text on how to reply. `suppressNonActionableWakes` keeps an idle session asleep while every unread message is only a shared-document notice; an ordinary message still wakes it, also one that needs no reply, unless a sender on the same TangleClaw server sent it with `--no-wake`. A message that needs a reply stays open until the initiator closes it.

## Notification policy

Each bridge notice kind can be turned off globally or per project from the bridge settings; an opted-out project is never paged. The decision notice honours the same policy under the kind `decision-waiting`.
