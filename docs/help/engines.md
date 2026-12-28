# Engines

An engine is the AI coding tool a session runs: Claude Code, Codex, Aider, Antigravity, Grok Build or OpenClaw, each described by an engine profile. This page covers the choices an operator makes; the [Engine Guide](../engine-guide.md) covers how profiles work and how to add one.

## Change the default engine

The global `defaultEngine` setting names the engine new projects start with and the engine Admin-PM follows when it pins none. Change the default engine from Settings in the dashboard, or with `PATCH /api/config` and a body of `{"defaultEngine": "codex"}`. The default is used only when that engine is installed; otherwise TangleClaw substitutes the first installed engine, by id, and logs the substitution. `PATCH /api/config` refuses an id that matches no engine profile; one written into the file by hand is kept, so that the typo is reported by name.

## Choosing an engine per project

**Create project** asks for a name, the engine, the launch mode and tags. **Attach project** registers a folder that exists already and leaves its files in place.

A project records its `engine` when it is created or attached: the one chosen, or else the global default at that moment. It keeps that engine when the default changes later. Change it from Project Settings, or with `PATCH /api/projects/:name` and an engine id; `null` is answered with 200 and changes nothing. Changing a project's engine resets its `defaultLaunchMode` to `default` and clears its `model` and `effort`, unless the same save names new ones, because all three belong to the engine they were chosen for.

## Launch modes

The **Launch mode** dialog asks for the mode before a launch. If you hide it while the project's own mode carries a warning, **Confirm hidden bypass launches** asks once whether you mean it.

Each engine profile declares launch modes (for example `default` and `bypassPermissions`). A project's `defaultLaunchMode` is the mode it launches in, and `showLaunchModePicker` decides whether the launcher asks first, on an engine with more than one mode, or goes straight to that mode. A mode such as `bypassPermissions` runs without asking for approval, so hiding the picker over it needs an explicit confirmation. The same mode key can mean different things on different engines, which is why a mode does not move with the project to another engine.

## Engine detection

TangleClaw detects installed engines through each profile's detection strategy and shows the result on the dashboard. A project configured for an engine that is not installed still registers; its launch refuses and says which engine is missing.

OpenClaw does not have to run on this machine. **OpenClaw connections**, behind OpenClaw in the header, lists the hosts: add one, test the connection, open its web page, copy the SSH command or end its tunnel. **Read Me** explains the setup on the other side.

## Switching an engine mid-sprint

Every fleet role is engine-agnostic. To move a lane between engines, change the project's engine and relaunch; a coordinator lane uses a governed rotation so its continuity capsule carries over. See the Continuity page for the rotation.
