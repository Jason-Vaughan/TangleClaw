# Models and quota

Which model a session runs, how much reasoning effort it uses, and how TangleClaw watches provider usage so a fleet does not run out of quota mid-sprint.

## Choosing a model

The global `defaultModel` and `defaultEffort` settings seed new sessions; a launch can name a different model, and the Project Master can be pinned to its own through the `master` settings. `null` lets the engine choose. Model ids are the provider's own (for example `claude-fable-5-1`); an unknown id is passed through and refused by the engine, not by TangleClaw.

## Usage windows

The Usage panel on the dashboard shows each provider's rolling usage windows, the weekly reset schedule, and the recommended model tier for Builder lanes given what is left. A coordinator reads the same numbers through `GET /api/usage/probe` to decide how many lanes to keep busy.

## Eval audit mode and its cost

A project's `evalAuditMode` turns on a session-quality judge that scores a sample of responses with a smaller judge model. Its sampling cadence, the judge model, a per-session cost cap and the retention window are all part of the setting, so the cost of auditing is visible before it is spent.

## When a model is unavailable

An engine that reports a model as unavailable or rate-limited surfaces the error on the session page and in the model-status monitor; the lane's workload report should move to blocked so a coordinator can reroute the work.
