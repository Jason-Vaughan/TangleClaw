# Quota adapters

How TangleClaw learns how much is left of an engine's quota, and how to add a provider it does not
know yet.

A subscription CLI reports a percentage of a 5-hour or weekly window. A cloud account has tokens or
requests per minute, or money left in a budget. An adapter reads one provider, and
`lib/quota-adapters.js` turns every answer into the same record. `lib/usage-windows.js` exports the
three functions below and registers the adapters for Claude, Codex, Antigravity and Grok.

**Status.** The records exist, and nothing in TangleClaw acts on them yet. The fleet quota balancer
(#3480, #3481) is meant to be their first reader. There is no route and no setting for adapters:
they are registered in code.

## Write an adapter

```js
const { registerQuotaAdapter } = require('./lib/usage-windows');

registerQuotaAdapter('bedrock', async ({ signal }) => {
  const quota = await askBedrock({ signal }); // your own call
  return [
    { engine: 'claude', poolId: 'team-eu', unit: 'tpm', limit: quota.tpm, used: quota.tokensThisMinute, observedAt: quota.time },
    { engine: 'claude', poolId: 'team-eu', unit: 'usdSpend', windowKind: 'monthly', limit: 400, used: quota.spend, observedAt: quota.time }
  ];
});
```

Return one reading per pool and window. A pool is one account, API key or cloud project.

| Field | Meaning |
|---|---|
| `unit` | `percent`, `tpm`, `rpm` or `usdSpend` |
| `windowKind` | `minute`, `fiveHour`, `weekly`, `monthly` or `budget`. `tpm` and `rpm` are always `minute`. `usdSpend` is `budget` when you leave it out. |
| `remainingPct` | For `percent`: how much is left, from 0 to 100 |
| `limit`, and `used` or `remaining` | For every other unit. Give one of `used` and `remaining`, not both. |
| `engine` | The engine this pool serves. The adapter's own id when you leave it out. |
| `poolId` | A name for the pool. The adapter's own id when you leave it out. |
| `observedAt` | When the provider said so: an ISO time with a zone. Without it the age is unknown, and the reading never counts as current. |
| `resetsAt` | When the window starts again: an ISO time with a zone, or nothing |

- **Never use a key as `poolId`, or put one in an error message.** People see both.
- `registerQuotaAdapter` returns a function that takes the adapter out again. A second adapter for
  the same id is refused.
- An adapter has 15 seconds. After that `signal` aborts, and the provider counts as unanswered.

## Read the headroom

`await readQuotaHeadroom()` asks every adapter at once and resolves to
`{ nowMs, records, problems }`. It never rejects.

A record is `{ provider, engine, poolId, windowKind, unit, remainingPct, remaining, limit, resetsAt, freshnessMs }`.
`remainingPct` is always there, so records of different units can be compared. `remaining` and
`limit` are in `unit`, and `null` for `percent`. `freshnessMs` is the reading's age at `nowMs`, or
`null` when it is unknown. A reading of a minute window always has a `resetsAt`, at most one minute
after it was made, as long as its age is known.

`problems` names each provider that failed or broke the contract, and why. Such a reading yields no
record. Missing headroom must never look like headroom.

**The four CLIs.** Their adapters give the last result of the usage probe, or the operator's
calibration where that is newer. They start no probe themselves: call `refreshUsageProbe(provider)`
first when you need a younger reading. Limits for some models only, such as Claude's week for Fable,
are not in the records. `getUsageProbeSnapshot` has them.

## Compare the pools of an engine

`aggregateQuotaPools(records, { nowMs })` gives one entry per engine, so that work can move to
another pool before it moves to another engine:

- `pools`, best first. A pool has as much left as its tightest window, which `tightest` holds.
- `bestPoolId` and `remainingPct`: the best pool, and what the engine has left through it.
- `totals`: what the known pools have together, per window and unit. Percentages can't be added up,
  because they don't say how large their pool is.

A pool with a reading older than 15 minutes (`maxAgeMs`), without a known age, or from a window that
has started again since is unknown: `remainingPct` is `null`, and it comes last.
