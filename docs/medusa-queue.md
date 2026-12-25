# The Medusa action queue

*Every message one session sends another is taken into a durable queue. A message that asks for something can be
turned into a work item with an owner and a status, and followed until it is done. The operator uses the **Action
Queue** screen, sessions use `tc actions`, and both use the API below. (#3508)*

## Three facts that are kept apart

| Fact | What it answers | Who changes it |
|---|---|---|
| **Delivery** | Did the message arrive? Was it read, or acknowledged? | The switchboard ([medusa-delivery.md](medusa-delivery.md)). The queue only copies it. |
| **Triage** | Has anyone decided what it asks for? `untriaged`, `linked` (it has a work item) or `no_action`. | Whoever manages the recipient's queue. |
| **Work** | What needs doing, who has it, and is it done? | Whoever manages the item's queue. |

None of them changes another. Acknowledging a message does not finish its work. Finishing the work does not
acknowledge the message. Raising or dismissing a message leaves it in the inbox, and unread if it was unread.

## How messages get in

The server compares the queue with the switchboard's own record of every send about every 30 seconds, and again before
it answers a read. That record is written whether or not the recipient is busy, so a message to a session that is
working, restarting or stopped is still taken in, once.

- **The first time it runs**, conversations that already ended are left out. Everything still open comes in, and so does
  everything sent from then on.
- **TangleClaw's own broadcasts** (sender `system`, such as a HOLD notice) are not in that record and are not taken in.
  Mail TangleClaw sends to one session through the switchboard is, and shows its sender as `system`.
- **The text of a message is never stored or returned.** Read it in the inbox with `tc message read`. The work item's
  summary is what the person or agent who raised it wrote.
- **A repeated notice is flagged, never dropped.** If the same sender sends the same recipient the same words within 24
  hours, the later message says which one it repeats (`duplicate.of`). To tell, the server keeps a keyed digest of the
  text, not the text. It can only make one while the message is still in a running session's inbox; otherwise
  `duplicate.checked` is `false`, which means "not known", not "not a repeat".

Message rows are removed only when the conversation has ended, no work item links them, and enough time has passed: 30
days for `no_action`, 90 days for `untriaged`. Work items and their history are kept.

## Work items

An item has a `summary`, `owner`, `priority` (`low`, `normal`, `high`, `urgent`), `nextAction`, `dueAt` and a `status`:
`new`, `triaged`, `in_progress`, `blocked`, `done` or `superseded`. `blocked` needs a `blockedReason`.

- **Several messages can stand behind one item.** Name them all when you raise it, add one later with `link`, or
  `merge` two items. The item merged away becomes `superseded` and points at the one that stays.
- **One message backs one item** unless you say it asks for more than one thing (`--split`). Without that, a second item
  is refused and the answer names the first.
- **Every change names the `revision` it was made from.** If someone changed the item since you read it, the change is
  refused with `QUEUE_REVISION_CONFLICT`. `tc actions` reads the current one for you.
- **Every change is recorded**: what, from what, to what, by which project and session, when, and the note given. The
  history cannot be edited or deleted.

## Who may see and change what

`tc actions access` shows the answer for you, with the reason for each line. The operator sees it for every project.

| Who | What | Reason shown |
|---|---|---|
| The operator | manages every queue | `operator` |
| The Project Master | reads every queue; manages them at access level `suggest` or `write` | `master` |
| A project | manages its own queue | `own-project` |
| A project with an active Architect or Project Manager role | manages its fleet's queues | `fleet-role:<role>` |
| Any project | reads its fleet's queues | `same-fleet` |
| A project the operator gave access | reads or manages one named queue | `grant` |
| The project that raised an item | manages it, while it stays in a queue the project can see | `raised-it` |
| The project that sent a message | reads that message's record, not the recipient's queue | `sender` |

An item belongs to its owner's queue, or while nobody owns it, to the queue of the project whose message it was raised
from. "Fleet" means what it means for messaging: projects that share a project group or a tag. Projects with neither
all count as one fleet.

**Across fleets.** A project that sent or received a message behind an item in another fleet sees a redacted row: that
the work exists, its status, priority and age. It does not see the summary, the owner, the next step, the reason it is
blocked, the history, or that other messages stand behind it. Filters and counts leave redacted rows out where they
would give those away. To everyone else in another fleet the item answers `404`, the same as one that does not exist.
A project cannot assign work to another fleet; the operator or the Master can.

## The screen

The **Action Queue** button in the dashboard header opens it. On a phone it is in the App Menu.

- **Work** lists the work items, filtered by status, owner, who asked, priority and age. Open one to change its status,
  owner, due date or next step, to merge another item into it, to take off a message that does not belong, and to read
  its history. If someone changed the item while you were editing, your edits stay on the page and are not saved over
  theirs.
- **Messages** lists what came in. **Delivery** says whether it was read, **Work** says whether anyone has decided what
  it asks for. Tick one or more, then make a work item of them, add them to one that is already open, or mark them as
  needing no action. What a message says is not shown, because the queue does not keep it: read it in the agent's session.
- **Agents and access** shows one agent's own queue, which queues it may see or change, who may see its queue, and the
  reason for each. The operator gives and takes back extra access here. That needs TangleClaw's login to be on, and a
  signed-in operator.

The counts across the top are for everything you may see, whatever the filters say. The screen reads again every 30
seconds, except while you are in a field.

## Commands

[`tc actions`](tc-cli-reference.md#medusa-action-queue) lists them all. A usual round:

```
tc actions mine
tc actions create <message-id> --summary "Fix the failing build" --owner <project-id>
tc actions update <item-id> --status in_progress
tc actions update <item-id> --status done --note "fixed in #123"
tc actions dismiss <message-id> --note "for information only"
```

`<message-id>` is either the id `tc message read` prints or the one `tc actions messages` prints.

## API

Send your launch headers, as for any other route.

| Route | What it does |
|---|---|
| `GET /api/medusa/queue` | The work items you may see, with counts. Filters: `owner` (project id or `none`), `status` (or `open`), `priority`, `minAgeSeconds`, `source` (message id, or the sending project's id), `overdue`, `limit`, `offset`. |
| `GET /api/medusa/queue/projects/:projectId` | One project's queue: the open work it owns and the messages to it nobody has triaged. |
| `GET /api/medusa/queue/messages` | The messages you may see. Filters: `disposition`, `recipient`, `sender`, `unread`, `open`, `duplicates`, `minAgeSeconds`, `limit`, `offset`. |
| `GET /api/medusa/queue/items/:itemId` | One item, the messages behind it, and its history. |
| `GET /api/medusa/queue/access` | Who may see and manage which queue, and why. |
| `POST /api/medusa/queue/items` | Raise an item: `messageIds`, `summary`, and optionally `ownerProjectId`, `priority`, `nextAction`, `dueAt`, `split`. |
| `POST /api/medusa/queue/items/:itemId` | Change one: `revision`, any item field, `note`. |
| `POST /api/medusa/queue/items/:itemId/sources` | `revision`, `messageIds` to add, `removeMessageIds` to take off. |
| `POST /api/medusa/queue/items/:itemId/merge` | `revision`, `fromItemId`, `fromRevision`, `note`. |
| `POST /api/medusa/queue/messages/disposition` | `messageIds`, `disposition` (`no_action` or `untriaged`), `note`. |
| `GET /api/medusa/queue/grants` | Live grants, for the operator and the Master. |
| `POST /api/medusa/queue/grants` | Give a project access to another's queue: `granteeProjectId`, `targetProjectId`, `level` (`read` or `manage`). A signed-in operator only. |
| `DELETE /api/medusa/queue/grants/:grantId` | Take that access back. A signed-in operator only. |

A list answers up to 50 rows, or up to 200 with `limit`, and says the `total`. An unknown filter is refused rather than
ignored. While a coordinator's session is being rotated, its changes here are refused like its other fleet commands.

`summary.messages.untriaged` counts every message nobody has decided about. `untriagedOpen` counts those whose
conversation has not ended. A notice that needs no reply ends when it is acknowledged, so the second number is the one
to watch for something waiting.

## Where it lives

`lib/medusa-queue.js` holds the tables, the intake and every access rule. `lib/medusa-queue-routes.js` works out who is
asking. `lib/medusa-queue-cli.js` is `tc actions`, and `public/medusa-queue-ui.js` is the screen. The tables (`medusa_queue_*`) are created by the module when they are
missing.
