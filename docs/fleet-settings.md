# Fleet Settings: the Decider and the Chat Delegate

A fleet's settings name who decides for it and who speaks for it. Open them with
**⚙ Fleet Settings** on the fleet in the sidebar, or from the **Fleet & Authority**
tab of a seat's **Edit Session** window.

## The two roles

| Role | What it is for |
|---|---|
| **Decider** | Holds the fleet's authority (the baton). Only the baton holder may convert or expand the fleet. |
| **Chat Delegate** | The seat the fleet's chat is meant to talk to. It gives no authority. |

By default there is one succession chain: a primary Decider and up to two backups. The
active Decider is then also the Chat Delegate.

Tick **Separate Chat Delegate from Decider** to give the Chat Delegate a chain of its own,
for example when a front-desk seat handles chat. The two chains may share seats. Unticking
it keeps the chain you had, so ticking it again brings it back.

The panel says who the Chat Delegate is now:

| Failover policy | One chain | Separate chain |
|---|---|---|
| Manual | The baton holder | The Primary Chat Delegate, whether or not it is online |
| Automatic | The baton holder | The first seat in the chain that is online, so it returns to the primary once that is back |

A seat that has left the fleet is skipped. If no one in the separate chain is still in the
fleet, the active Decider answers. If no one in it is online, it stays with the first.

**Fleet chats do not use this setting yet.** A fleet's chat still picks its own seat: the
one last chosen for it in that browser, or else the project manager.

## The API

Both routes are for the operator only.

- `GET /api/v6/fleets/:groupId/settings` returns `settings`, `chain`, `effectiveChain`,
  `stale` and `chatDelegate`.
- `PATCH /api/v6/fleets/:groupId/settings` changes any of the fields below. Send the
  `revision` you read as `expectedRevision` (0 before the first save). If someone else has
  saved since, it answers `409 REVISION_CONFLICT` and changes nothing.

| Field | Value |
|---|---|
| `primaryDeciderId` | A project id, or `null` |
| `backupDeciderIds` | Up to two project ids, in order |
| `failoverPolicy` | `manual` or `auto-when-offline-or-rotating` |
| `batonHolderId` | A project id in the Decider chain |
| `separateChatDelegate` | `true` or `false` (the default) |
| `primaryChatDelegateId` | A project id, or `null`. Required while the chain is separate |
| `backupChatDelegateIds` | Up to two project ids, in order |
| `fleetRules` | A list of rules |

Fields you leave out keep their values. Every seat named must be in the fleet, and a chain
cannot name a seat twice. A separate chain needs a primary Decider to be separate from.

`chatDelegate` is worked out on each read, never stored:

```json
{ "projectId": 12, "source": "chat-delegate", "reason": "primary-offline", "stale": [] }
```

`source` is `decider` when the baton holder is answering. `reason` is `null`, or why it is
not the primary: `primary-offline`, `primary-rotating`, `primary-not-on-roster`,
`no-live-chat-delegate` or `no-chat-delegate-on-roster`. `stale` lists the seats in the
Chat Delegate chain that are no longer in the fleet.
