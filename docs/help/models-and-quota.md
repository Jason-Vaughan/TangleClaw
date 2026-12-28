# Models and quota

Which model a session runs, how much reasoning effort it uses, and how TangleClaw watches provider usage so a fleet does not run out of quota mid-sprint.

## Choosing a model

A launch can name a model and an effort for itself; without one the project's own `model` and `effort` apply. The global `defaultModel` and `defaultEffort` come last, and only for a session that runs the global default engine. Admin-PM can be pinned to its own through the `master` settings. `null` lets the engine choose. Model ids are the provider's own (for example `claude-fable-5-1`). TangleClaw refuses an id the engine does not offer: the settings routes answer 400, and a launch is refused before it starts where the engine's model list can be read by then.

## Usage windows

**Usage** in the header opens **Usage windows**. In the Fleet View the usage meter shows the same in short; there you can enter the percentage an engine reports itself, and choose how often TangleClaw asks the engines.

The Usage panel on the dashboard shows each provider's rolling usage windows, the weekly reset schedule, and the recommended model tier for Builder lanes given what is left. A coordinator reads the same numbers through `GET /api/usage/windows` to decide how many lanes to keep busy; `GET /api/usage/probe` returns the last answer of each engine's own usage command.

## Eval audit mode and its cost

**Audit** in the header opens the **Eval audit overview**, with the projects that have it switched on and their open incidents.

A project's `evalAuditMode` turns on a session-quality judge that scores a sample of responses with a smaller judge model. Its sampling cadence, the judge model, a per-session cost cap and the retention window are all part of the setting, so the cost of auditing is visible before it is spent.

## When a model is unavailable

If the engine of a session crashed, its page shows **Engine stopped responding**: continue by hand, restart the engine, change to another one, or kill the session. Nothing happens until you choose. Where a model is about to end, Settings offers a new one for the sessions concerned.

TangleClaw checks the providers' status pages (`modelStatusIntervalMs`) and shows a provider's trouble on the engine badge of a project card. A session whose model TangleClaw could not confirm says so on its page, with a button to check it again. What the engine itself reports, such as a rate limit, is in the session's terminal. The lane's workload report should move to blocked so a coordinator can reroute the work.
