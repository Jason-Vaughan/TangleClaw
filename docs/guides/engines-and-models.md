# Engines, models and reasoning effort

A project picks an **engine** (the CLI it launches). Some engines also let a
project pick an exact **model** and, independently, a **reasoning-effort
level** — both apply to the project's *next* launch, never to a session
already running (#2188).

## Model

`lib/engine-models.js` is the single owner of every model question: whether
an engine supports model selection at all, which models it offers, whether
the installed CLI actually confirms one, and the exact argv that selects it
at launch. An engine profile (`data/engines/*.json`) declares model support
with a `models` block:

```json
"models": {
  "flag": "--model",
  "offered": ["gpt-6.2-sol", "gpt-6-luna"],
  "deny": { "gpt-example": "Why TangleClaw never offers it." },
  "roster": { "source": "codex-models-cache", "maxAgeHours": 168 }
}
```

### The CLI's own list decides

Codex, Grok and Antigravity keep a list of the models an account can use.
TangleClaw reads that list, so a model that is new in the CLI appears in the
pickers without a TangleClaw release (#4265).

| `roster.source` | Where the list comes from | When it is read again |
|---|---|---|
| `codex-models-cache` | `~/.codex/models_cache.json`, or under `$CODEX_HOME` | when the file changed; Codex rewrites it when it starts |
| `grok-models-cache` | `~/.grok/models_cache.json`, or under `$GROK_HOME` | when the file changed; Grok rewrites it when it starts |
| `agy-models-cli` | the output of `agy models`, about two seconds long | when a picker opens and the last read is five minutes old, when a poll finds it a day old or `agy` was updated, and on **Refresh** |
| `static-list` | the profile itself, for a CLI that has no list (Claude, Aider) | with a TangleClaw release |

Three kinds of listed models are left out: those the CLI itself hides, those
that this profile's `migrations` call retired, and those in the optional `deny`
list, each of which gives its reason.

`offered` is the list that ships with TangleClaw. A picker shows it while the
CLI's own cannot be read, each entry marked as not confirmed, and it makes no
model launchable, with one exception: as long as there is no list at all from
`agy` or from Grok, a stored model in that engine's `offered` launches, and is
checked right after the launch. For Antigravity that also holds for a new choice.
A list that is too old is a list: it lets no new choice pass.

Every save and every launch asks the list. How old it may be depends on whether
somebody chooses now:

| Who asks | A list older than `maxAgeHours`, or dated in the future |
|---|---|
| Somebody chooses now: a save, one launch with another model or effort, a model switch. Also the replacement of a retired model | confirms nothing: refused, with what renews the list |
| The model and effort are stored already: a project's own, the global default, a utility seat's default | counts when it names them. The launch goes on, with a warning in the log. When it does not name them, the launch is refused |

Codex and Grok renew their list only when they start, so a launch that an old
list could stop would stop the one thing that renews it.

**A stored model that the CLI no longer shows** goes on launching. Only a new
choice of it is refused. One that the CLI no longer lists at all, or that is
retired, is refused at the launch with the reason. TangleClaw never moves a
project to another model by itself.

`agy`'s last good list is kept in `agy-model-list.json` in TangleClaw's own
folder, readable only by its owner, so that a launch right after a restart can be
checked. A read that fails leaves the last good list in place.

Both cache files hold account data beside the models, and Grok's holds a key at
every one. The reader copies the fields it names and keeps neither the text nor
the parsed file, and an unreadable file is reported without its content.

## Reasoning effort

Effort is a second, independent axis. It is declared in `lib/engines.js`'s
`ENGINE_EFFORT` map, **not** in the engine's profile JSON — a CLI flag and
its accepted values are a launch-argument concern this file and
`lib/engine-models.js` already own the shell-safety contract for, and
keeping it in code avoids a fourth hand-maintained JSON schema to keep in
sync by hand. `engines.resolveProfile(id)` attaches the matching block onto
whatever profile it returns, in memory only — never written back to the
loaded profile object or its source JSON.

Two shapes exist, picked per engine by how its CLI actually takes an effort
level (verified directly against each installed CLI, not assumed):

- **`mode: 'flag'`** — a bare CLI flag, e.g. Claude's `--effort <level>`.
  `offered` is a static list, the same for every model that engine runs.
- **`mode: 'config'`** — a `-c key=value` config override, for a CLI with no
  dedicated flag. Codex is the only example today: its own
  `~/.codex/config.toml` holds `model_reasoning_effort = "..."`, and there is
  no `--effort` flag at all.

`perModel: true` is for an engine whose levels differ by model, as Codex's and
Grok's do: they come from the same list as the models. They can only be answered
once a model is known, so
`engineModels.offeredEffortsWithAvailability(profile, modelId, deps)` returns an
empty list until one is given, unless the block also has an `offered` list for
that case. Grok's has one, which also counts while Grok has no list at all.

`deny` names levels that TangleClaw never offers, each with the reason. Codex's
`persistent` is one: a session at that level opens with a screen that the start
check does not know.

Antigravity's effort block is in its profile, not in `ENGINE_EFFORT`. Some of its
model ids carry an effort suffix as well (`claude-opus-5-5-high`); the `--effort`
flag decides when the two differ.

## Picker endpoints

Two read-only endpoints back the Settings modal's selectors, and a third reads
a CLI's list again — the raw `GET /api/engines/:id` introspection endpoint is
deliberately not one of them (its own comment says a browser caller must
not read it directly):

- `GET /api/engines/:id/models` — `engineModels.offeredWithAvailabilityAsync`,
  live-judged against the installed CLI. `source` names the `engine` and says
  where the list comes from (`kind`: `cli` or `bundled`), when it was read, by which version of the CLI,
  what renews it (`updated`: `cli-start`, `refresh` or `release`), and the
  `reason` when a newer one could not be read. `leftOut` holds the models that
  the CLI lists and no picker offers, so that a page can say why a stored one is
  not offered. `stays: true` at a model that is not available says that a launch
  with it goes on where it is stored.
- `POST /api/engines/:id/models/refresh` — the same answer after another read.
  For Antigravity it runs `agy models`, at most once in ten seconds, and stops
  one that runs longer than that. A failed read is not an error: the last good
  list comes back with the `reason`.
- `GET /api/engines/:id/effort?model=<id>` — `engineModels.offeredEffortsWithAvailabilityAsync`.
  `model` is required to get anything back from a `perModel` engine, and
  ignored otherwise.

Every model picker shows, under the list, where it comes from and why the chosen
model is not offered now, with **Refresh** beside it for a list that can be read
again (`tcShowModelSource` in `public/api-helper.js`). Refresh keeps what is
chosen and saves nothing. The cards for the global default and the Advisor send
the model and effort only when somebody changed them, so a stored model that
cannot be confirmed blocks no other setting. When the models cannot be read at
all, there is no picker, and a save leaves the stored choice alone.

## Persistence and launch

A project's chosen model/effort are stored in `project.json` as `model` and
`effort` (`lib/projects.js`'s `PROJECT_UPDATE_VALIDATORS`, validated against
the *intended* post-update engine — and, for effort on a `perModel` engine,
the intended model too — before anything is written). Both carry
`divergence: 'next-launch'`: saving a selection never implies a running
session changed, and `lib/sessions.js#launchSession` reads them fresh at the
start of every launch, applying them via `engineModels.modelArgv` /
`effortArgv` in `_buildLaunchCommand`. An unconfirmed selection **refuses the
launch** rather than falling back silently.

`_buildLaunchCommand` also strips any effort argument an engine's own base
launch args already carry before appending the selected one, so a profile
with an effort value baked into its defaults doesn't fight the selection on
every launch.

### One-launch override

`launchSession(options)` also accepts `options.model` / `options.effort` as
a **one-launch override**, the same shape `options.launchMode` already
gives the Launch modal for launch mode: present, it is used for just that
launch, with nothing written back to `project.json`. **Not yet wired to any
UI** — the Launch modal (`public/landing.js`) and the request body it sends
(`lib/routes/sessions.js`) are both out of this feature's scope so far; the
capability is built and tested, ready for a follow-up to connect.

## Session Banner

`public/session.js` reads the project's *next-launch* `model`/`effort`
alongside what the *running* session was actually launched with
(`project.session.launchedModel` / `.launchedEffort`, read from
`profileReconciler.getDesiredProfile('session:<id>')` — the same per-session
record `tc model switch` uses for a live boundary switch). When they differ,
a note is appended to the engine pill's existing health-status detail (its
click popover), naming both values — never replacing the health text, since
either one can finish loading first.
