# Engines

An engine is the AI coding tool a session runs: Claude Code, Codex, Aider, Antigravity or OpenClaw, each described by an engine profile. This page covers the choices an operator makes; the [Engine Guide](../engine-guide.md) covers how profiles work and how to add one.

## Change the default engine

The global `defaultEngine` setting names the engine new projects start with and the engine the Project Master follows when it pins none. Change the default engine from Settings in the dashboard, or with `PATCH /api/config` and a body of `{"defaultEngine": "codex"}`. The default is used only when that engine is installed; otherwise TangleClaw substitutes the first installed engine, by id, and logs the substitution. An id that matches no profile is kept as written so a typo is reported by name.

## Choosing an engine per project

A project's `engine` setting overrides the global default for that project's sessions; `null` follows the default. Set it from Project Settings or with `PATCH /api/projects/:name`. Changing a project's engine resets its `defaultLaunchMode` to `default`, because launch modes belong to the engine they were chosen for.

## Launch modes

Each engine profile declares launch modes (for example `default` and `bypassPermissions`). A project's `defaultLaunchMode` is the mode it launches in, and `showLaunchModePicker` decides whether the launcher asks or goes straight to that mode. The same mode key can mean different things on different engines, which is why a mode is always recorded beside the engine it was chosen for.

## Engine detection

TangleClaw detects installed engines through each profile's detection strategy and shows the result on the dashboard. A project configured for an engine that is not installed still registers; its launch refuses and says which engine is missing.

## Switching an engine mid-sprint

Every fleet role is engine-agnostic. To move a lane between engines, change the project's engine and relaunch; a coordinator lane uses a governed rotation so its continuity capsule carries over. See the Continuity page for the rotation.
