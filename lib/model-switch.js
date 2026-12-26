'use strict';

/**
 * Governed model/engine switch for a live TangleClaw session (#2598).
 *
 * Two modes:
 *  - **`boundary`** (default): the safe path. A target session is switched
 *    only once it is provably at a clean chunk boundary — the same facts
 *    `tc workload show` already composes (clearance, an empty inbox, a clean
 *    git tree with nothing unpushed) — so a prompt KV cache is never
 *    reprocessed mid-thread and no in-flight work is lost. Not at boundary:
 *    refused with the specific blockers, nothing touched.
 *  - **`outage-takeover`**: the unsafe-but-necessary path, for a session that
 *    has stopped answering. Nothing is asked of the session itself —
 *    whatever uncommitted work its worktree holds is first snapshotted onto a
 *    deterministic recovery branch, then the session is terminated and the
 *    project's engine is switched, so a human (or the next launch) can find
 *    the work again under a name that does not depend on remembering to look.
 *
 * Validation ({@link validateSwitchTarget}) always runs first, through
 * {@link module:lib/engine-models} when the target engine's profile declares
 * a `models` block, and is refused outright for an unknown engine or a
 * malformed model id regardless of mode.
 *
 * Built on #2188's now-merged infrastructure rather than reinventing it:
 * - The engine half persists through `store.projects.update(..., {engine_id})`;
 *   the model half persists through the SAME `project.json#model` field
 *   #2188's launch path (`lib/sessions.js#launchSession`) already reads,
 *   validates and refuses on at launch time (`MODEL_UNCONFIRMED`) — a
 *   cross-provider switch here (kill, then relaunch) needs no separate
 *   "pass the model through" plumbing because that reader already exists.
 * - A same-provider LIVE switch (no relaunch) goes through
 *   {@link module:lib/profile-reconciler} — `setDesiredProfile` +
 *   `recordCheckpoint` + `reconcile` — the same engine-agnostic, fail-closed
 *   control/verify loop #2188 built for exactly this ("is the profile
 *   actually running the one that was asked for"), under the SAME
 *   `session:<id>` resource-id convention the launch path's own post-launch
 *   verification uses, so one session's admission state is coherent however
 *   it got there. `effort` has no persisted field (none exists in #2188's
 *   schema either) — it reaches the live reconciler only; it is not written
 *   to `project.json`, and a future launch will not see it until #2188 (or a
 *   successor) adds one.
 *
 * Every side effect — reading/writing the target's config, clearing,
 * reconciling or relaunching its pane, committing its worktree, killing its
 * session — goes through an injectable `deps` entry with a real default, so
 * a test exercises the exact same decision logic production does without
 * touching a real git worktree, tmux pane, or database.
 *
 * @module lib/model-switch
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const store = require('./store');
const sessions = require('./sessions');
const engineModels = require('./engine-models');
const engines = require('./engines');
const workloadFleet = require('./workload-fleet');
const medusa = require('./medusa');
const profileReconciler = require('./profile-reconciler');
const continuity = require('./continuity');
const workload = require('./workload');
const workloadCompose = require('./workload-compose');
const governance = require('./governance-state');
const lockfile = require('./handoff-lockfile');
const handoffPublish = require('./handoff-publish');
const { newPublicationId, buildHandoffDocument } = require('./handoff-publication');
const SELF_BOUNDARY_ACTIVITY_REASONS = new Set(['turn-in-flight', 'pane-writing']);

/** The two switch modes this module knows. */
const MODES = Object.freeze(['boundary', 'outage-takeover']);

/** A model id is the same shape `lib/engine-models.js` accepts. */
const { isWellFormedModelId } = engineModels;

/** An engine id is a path segment elsewhere in this codebase; same shape here. */
const ENGINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Refuse unless `cond` holds.
 * @param {boolean} cond
 * @param {string} msg
 * @returns {void}
 */
function _need(cond, msg) {
  if (!cond) throw new Error(msg);
}

/**
 * Validate a switch target `{engine, model}` against what is actually
 * installed — through {@link module:lib/engine-models} when the target
 * engine's profile declares a `models` block, or refusing outright for an
 * unknown engine or a malformed id either field could never be.
 * @param {{engine: *, model: *}} target
 * @param {object} [deps] - Seam: `getEngineProfile` (defaults to `store.engines.get`).
 * @returns {Promise<{ok: true}|{ok: false, code: string, reason: string}>}
 */
async function validateSwitchTarget({ engine, model }, deps = {}) {
  const getEngineProfile = deps.getEngineProfile || ((id) => store.engines.get(id));
  if (typeof engine !== 'string' || !ENGINE_ID_RE.test(engine)) {
    return { ok: false, code: 'ENGINE_MALFORMED', reason: 'engine must be a short id of letters, digits, dots, hyphens or underscores' };
  }
  if (!isWellFormedModelId(model)) {
    return { ok: false, code: 'MODEL_MALFORMED', reason: 'model must be a model id (letters, digits, dots, hyphens, underscores, starting with a letter or digit)' };
  }
  let profile;
  try {
    profile = getEngineProfile(engine);
  } catch {
    profile = null;
  }
  if (!profile) {
    return { ok: false, code: 'ENGINE_UNKNOWN', reason: `"${engine}" is not an installed engine` };
  }
  // Forwarded as-is: `checkSelectionAsync`'s roster reader only looks at
  // `readFile`/`now`/`env`/`homedir`/`display`/`runAgyModels`, none of
  // which collide with this function's own `getEngineProfile` seam, so one
  // `deps` object serves both without a test needing to pass two.
  //
  // #3440 PRR-A/PRR-B R-Gate BLOCKING 1: `checkSelection` (sync) always
  // refuses ROSTER_UNAVAILABLE for an async-only roster (Antigravity's
  // `agy-models-cli`), even for a model it genuinely offers. This
  // function's one caller (`switchSessionModel`) is already async, so
  // `checkSelectionAsync` answers correctly — a REAL confirmation, not a
  // deferred guess — for every engine, sync or async roster alike.
  return engineModels.checkSelectionAsync(profile, model, { newChoice: true, ...deps });
}

/**
 * The live session for a named project, or null.
 * @param {string} sessionName - A project name (TangleClaw sessions are per-project).
 * @returns {{project: object, session: (object|null)}|null} null when the project itself does not exist.
 */
function _resolve(sessionName) {
  const project = store.projects.getByName(sessionName);
  if (!project) return null;
  return { project, session: store.sessions.getActive(project.id) };
}

/**
 * The real default boundary check: clearance from the same fleet composition
 * `tc workload show`/`tc sessions` read, an empty switchboard inbox, and a
 * clean git tree with nothing unpushed.
 * @param {{project: object, session: object}} target
 * @param {object} deps - Seams: `observer` (required — the live activity
 *   observer instance; see `lib/routes/sessions.js`'s own `register(deps)`),
 *   `execGit` (defaults to a real `execFileSync('git', …)`).
 * @returns {{atBoundary: boolean, blockers: string[], details: object}}
 */
function _defaultCheckBoundary({ project, session }, deps) {
  const blockers = [];
  const lane = workloadFleet.laneFor(session, { observer: deps.observer, projectName: project.name });
  const requester = deps.requester || {};
  const selfRequest = requester.kind === 'project'
    && requester.projectId === project.id
    && requester.sessionId === session.id;
  const receipt = lane.workload.receipt;
  const selfReceiptSafe = lane.workload.provenance === 'explicit-receipt'
    && receipt && receipt.state === 'complete' && receipt.clearance === 'safe-to-clear';
  const selfActivityDiscounted = selfRequest && lane.engine.activity === 'busy'
    && SELF_BOUNDARY_ACTIVITY_REASONS.has(lane.engine.reason);
  const governanceBlocked = ['HELD', 'STOPPED'].includes(lane.composed.availability)
    || Boolean(lane.workload.narrowing);

  let clearance = lane.composed.clearance;
  if (selfRequest) {
    if (governanceBlocked) blockers.push('self switch is blocked by HOLD, STOP, or operator narrowing');
    if (!selfReceiptSafe) blockers.push('self switch requires a current explicit complete/safe receipt');
    if (lane.engine.activity === 'busy' && !selfActivityDiscounted) {
      blockers.push(`self switch may not discount engine activity "${lane.engine.reason}"`);
    }
    if (selfActivityDiscounted && selfReceiptSafe && !governanceBlocked) clearance = receipt.clearance;
  }
  if (clearance !== 'safe-to-clear') blockers.push(`clearance is "${clearance}", not "safe-to-clear"`);

  const inbox = medusa.getMessages(session.id);
  const inboxDrained = inbox.length === 0;
  if (!inboxDrained) blockers.push(`${inbox.length} message(s) still in the switchboard inbox`);

  const execGit = deps.execGit || ((args) => execFileSync('git', args, { cwd: project.path, encoding: 'utf8' }));
  let gitClean = false;
  let noUnpushedCommits = false;
  let gitReason = null;
  try {
    const status = execGit(['status', '--porcelain']);
    gitClean = status.trim().length === 0;
    if (!gitClean) blockers.push('git worktree is not clean');
  } catch (err) {
    gitReason = `git status failed: ${err.message}`;
    blockers.push(gitReason);
  }
  try {
    const ahead = execGit(['rev-list', '@{u}..', '--count']).trim();
    noUnpushedCommits = ahead === '0';
    if (!noUnpushedCommits) blockers.push(`${ahead} unpushed commit(s)`);
  } catch (err) {
    blockers.push(`could not check for unpushed commits: ${err.message}`);
  }

  return {
    atBoundary: blockers.length === 0,
    blockers,
    details: { clearance, inboxDrained, gitClean, noUnpushedCommits }
  };
}

/**
 * Apply `{engine, model}` to a project's persisted config — `engine_id` on
 * the project row, and both `engine` and `model` in `project.json`, the
 * exact fields `lib/sessions.js#launchSession` reads at next launch
 * (#2188). No persisted field for `effort` exists in that schema; see this
 * module's own doc comment for where `effort` reaches instead (the live
 * reconciler only).
 *
 * #3216 (Pillar 3 — engine SSOT convergence): `engine` is now written into
 * `project.json` alongside `model`, unconditionally — previously only
 * `projects.engine_id` (SQLite) was updated here, leaving a `project.json`
 * file that already names an `engine` field permanently stale the moment
 * it drifted from SQLite. No existing test constrains `project.json`'s
 * exact persisted shape (checked before choosing this), so there is no
 * narrower condition to thread.
 *
 * #3216 (Pillar 3 — PRR-A R1 finding 2, centralized at R5): if loading or
 * saving `project.json` throws, BOTH SQLite's `engine_id` and the raw
 * `project.json` bytes (via `_rollbackProjectConfig`) are rolled back to
 * what `_captureProjectConfigSnapshot` recorded before this call, before
 * re-throwing — so a failure here never leaves SQLite naming the new
 * engine while `project.json` still names the old one, nor a partially
 * written/truncated `project.json` on disk (e.g. a `saveProjectConfig`
 * that writes some bytes then throws on `ENOSPC`).
 *
 * #3216 (Pillar 3 — PRR-A R5 finding 1, PR #3237): the snapshot is taken
 * HERE, not by the caller, and RETURNED — the single place a snapshot is
 * captured for a given switch attempt, reused by `switchSessionModel` for
 * every LATER failure's own `_rollbackProjectConfig` call too (previously
 * the caller took its own separate snapshot immediately before calling
 * this function, which worked but duplicated the raw-file read and left
 * two parallel, easy-to-drift snapshot mechanisms).
 *
 * #3507: a REAL engine change (`engine !== project.engineId`; a model-only
 * switch that keeps the same engine never reaches this) never carries a
 * non-default stored `defaultLaunchMode` forward — reset to `'default'`
 * here, unconditionally, even when the new engine happens to define a mode
 * of the SAME NAME. Two engines' launch modes are never assumed
 * equivalent just because their keys match (`yesAlways` on `aider` is not
 * `bypassPermissions` on `codex`/`claude` just because an operator might
 * mentally map them) — the issue's own incident was exactly a silent
 * degradation nobody could see without reading a server log; proactively
 * resetting here, with a structured warning the caller can surface,
 * replaces that silent drop with an explicit one the operator can act on
 * before ever launching on the new engine. `honorsLaunchMode` is still
 * consulted, only to make the warning's own `evidence` field honest about
 * whether the name happened to carry over.
 * @param {object} project - A project row (`id`, `path`, `engineId`).
 * @param {{engine: string, model: string}} target
 * @param {object} deps - Seams: `updateProjectEngine`, `loadProjectConfig`, `saveProjectConfig`, `getEngineProfile`.
 * @returns {{previousEngineId: string, previousConfig: (object|null), rawFile: (object|null), launchModeWarning: (object|null)}} The snapshot taken before mutating, for the caller to reuse, plus the `#3507` launch-mode-reset warning (`null` on a same-engine switch, or when nothing non-default was configured).
 * @throws {Error} Whatever `loadProjectConfig`/`saveProjectConfig` throws, after rolling back.
 */
function _applyToProjectConfig(project, { engine, model }, deps) {
  const updateProjectEngine = deps.updateProjectEngine || ((id, engineId) => store.projects.update(id, { engine_id: engineId }));
  const loadProjectConfig = deps.loadProjectConfig || ((p) => store.projectConfig.load(p));
  const saveProjectConfig = deps.saveProjectConfig || ((p, cfg) => store.projectConfig.save(p, cfg));
  const getEngineProfile = deps.getEngineProfile || ((id) => store.engines.get(id));
  const snapshot = _captureProjectConfigSnapshot(project, deps);
  const previousEngineId = project.engineId;
  const realEngineChange = engine !== previousEngineId;
  updateProjectEngine(project.id, engine);
  let launchModeWarning = null;
  try {
    const config = loadProjectConfig(project.path);
    const configuredMode = config.defaultLaunchMode;
    const nextConfig = { ...config, engine, model };
    if (realEngineChange && typeof configuredMode === 'string' && configuredMode && configuredMode !== 'default') {
      let newProfile = null;
      try {
        newProfile = getEngineProfile(engine);
      } catch {
        newProfile = null;
      }
      const nameStillHonored = engines.honorsLaunchMode(newProfile, configuredMode);
      nextConfig.defaultLaunchMode = 'default';
      launchModeWarning = {
        oldEngine: previousEngineId,
        newEngine: engine,
        configuredMode,
        appliedMode: 'default',
        reason: `Switching engines does not carry forward the autonomous launch mode "${configuredMode}" — `
          + `"${previousEngineId}" and "${engine}" launch modes are never assumed equivalent, even when a `
          + 'mode name matches. This project now launches in the default mode until reconfigured for the new engine.',
        evidence: nameStillHonored
          ? `"${engine}" also defines a launch mode named "${configuredMode}", but cross-engine mode semantics are never assumed equivalent (#3507)`
          : `"${engine}" does not define the launch mode "${configuredMode}"`
      };
    }
    saveProjectConfig(project.path, nextConfig);
  } catch (err) {
    _rollbackProjectConfig(project, snapshot, deps);
    throw err;
  }
  return { ...snapshot, launchModeWarning };
}

/**
 * Snapshot of a project's persisted config, taken BEFORE
 * `_applyToProjectConfig` overwrites it — the full picture
 * `_rollbackProjectConfig` needs to restore both SQLite and `project.json`
 * exactly as they were (#3216, PRR-A R2 finding 1, PR #3237). `project.json`
 * load failures (e.g. the file doesn't exist yet) are swallowed to `null`,
 * not thrown — this is a best-effort capture, not a precondition for the
 * switch to proceed.
 *
 * #3216 (Pillar 3 — PRR-A R3 finding, PR #3237): `loadProjectConfig`'s
 * default implementation (`store.projectConfig.load`) merges in every
 * `DEFAULT_PROJECT_CONFIG` field, so `previousConfig` below is already
 * default-expanded even when the real file was absent or sparse —
 * restoring THAT object on rollback would CREATE a `project.json` where
 * none existed, or inflate a sparse one with keys it never had: lossy,
 * not a true rollback. The raw on-disk state — existence plus exact
 * bytes — is captured instead, so `_rollbackProjectConfig` can restore
 * that.
 *
 * #3216 (Pillar 3 — PRR-A R5 finding 2, PR #3237): captured
 * UNCONDITIONALLY whenever `project.path` resolves to a real filesystem
 * location — even when a custom `loadProjectConfig`/`saveProjectConfig`
 * test double is ALSO injected (e.g. one simulating a partial write that
 * truncates the real file before throwing, such as `ENOSPC` mid-write).
 * The bytes actually on disk are ground truth regardless of which seam
 * produced them; R3/R4 originally skipped this capture whenever either
 * seam was a custom double, which missed exactly this partial-write case
 * (the custom double DOES touch the real file, just not through the
 * normal path). `previousConfig` (the object-based capture above) is now
 * only a fallback for the rare case `project.path` itself is not a real,
 * readable directory at all.
 * @param {object} project - `{id, path, engineId}`
 * @param {object} deps - Seam: `loadProjectConfig`.
 * @returns {{previousEngineId: string, previousConfig: (object|null), rawFile: ({existedBefore: boolean, rawBytesBefore: (string|null)}|null)}}
 */
function _captureProjectConfigSnapshot(project, deps) {
  const loadProjectConfig = deps.loadProjectConfig || ((p) => store.projectConfig.load(p));
  let previousConfig = null;
  try {
    previousConfig = loadProjectConfig(project.path);
  } catch {
    previousConfig = null;
  }
  let rawFile = null;
  try {
    const configPath = path.join(project.path, '.tangleclaw', 'project.json');
    const existedBefore = fs.existsSync(configPath);
    rawFile = { existedBefore, rawBytesBefore: existedBefore ? fs.readFileSync(configPath, 'utf8') : null };
  } catch {
    rawFile = null;
  }
  return { previousEngineId: project.engineId, previousConfig, rawFile };
}

/**
 * Restore SQLite's `projects.engine_id` and `project.json` to what
 * `_captureProjectConfigSnapshot` recorded before this attempt's own
 * `_applyToProjectConfig` call (#3216, PRR-A R2 finding 1, PR #3237).
 *
 * Called on every failure return between a successful
 * `_applyToProjectConfig` and this switch actually completing
 * (`HANDOFF_WRITE_FAILED`, `WRAP_FAILED`, `SESSION_SUPERSEDED`,
 * `KILL_FAILED`, `LAUNCH_FAILED`, `RECONCILE_FAILED`) — without this, a
 * switch that fails partway through still left the NEW engine/model
 * live in both places even though the switch itself was refused.
 *
 * #3216 (Pillar 3 — PRR-A R3 finding, widened at R5): whenever
 * `snapshot.rawFile` was captured (now unconditional — see
 * `_captureProjectConfigSnapshot`), `project.json` is restored by
 * REWRITING THE EXACT ORIGINAL BYTES when the file existed before this
 * attempt, or by REMOVING the file entirely when it did not — never by
 * writing a default-expanded reconstruction, and never by trusting a
 * custom `saveProjectConfig` double's own semantics for a file that
 * lives on the real filesystem regardless of which seam touched it. Only
 * the rare case `project.path` itself was not a real, readable directory
 * (the raw capture itself failed) falls through to the object-based
 * round-trip via the injected `saveProjectConfig`.
 *
 * Best-effort, like `_applyToProjectConfig`'s own internal rollback: this
 * runs on an ALREADY-failing path, so a secondary failure here is
 * swallowed rather than replacing the original error the caller is about
 * to report. `previousConfig === null` in the no-`rawFile` case (the
 * snapshot's own load failed) skips the `project.json` restore — there
 * is nothing recorded to put back — but SQLite is still restored.
 * @param {object} project - `{id, path}`
 * @param {{previousEngineId: string, previousConfig: (object|null), rawFile: (object|null)}} snapshot
 * @param {object} deps - Seams: `updateProjectEngine`, `saveProjectConfig`.
 * @returns {void}
 */
function _rollbackProjectConfig(project, snapshot, deps) {
  const updateProjectEngine = deps.updateProjectEngine || ((id, engineId) => store.projects.update(id, { engine_id: engineId }));
  try {
    updateProjectEngine(project.id, snapshot.previousEngineId);
  } catch {
    // Best effort — the caller is already returning a failure for a
    // different reason; a rollback failure must not replace it.
  }
  if (snapshot.rawFile) {
    const configPath = path.join(project.path, '.tangleclaw', 'project.json');
    try {
      if (snapshot.rawFile.existedBefore) {
        fs.writeFileSync(configPath, snapshot.rawFile.rawBytesBefore);
      } else {
        fs.rmSync(configPath, { force: true });
      }
    } catch {
      // Best effort, same reasoning as above.
    }
    return;
  }
  const saveProjectConfig = deps.saveProjectConfig || ((p, cfg) => store.projectConfig.save(p, cfg));
  if (snapshot.previousConfig !== null) {
    try {
      saveProjectConfig(project.path, snapshot.previousConfig);
    } catch {
      // Best effort, same reasoning as above.
    }
  }
}

/**
 * Snapshot of a relaunch's two continuity artifacts, taken BEFORE
 * `_writeContinuity` overwrites either — the model-switch-specific JSON
 * handoff file and the REAL continuity index `lib/continuity.js#writeIndex`
 * maintains (#3440 PRR-A R4 BLOCKING 1). Same raw-bytes-or-absent shape as
 * `_captureProjectConfigSnapshot`, for the same reason: `writeIndex` fully
 * REGENERATES the index file, so restoring a parsed/reconstructed object on
 * rollback would risk losing fields this snapshot never captured (the Map,
 * in particular) — the bytes actually on disk are ground truth.
 *
 * Fails closed, distinguishing CONFIRMED ABSENT from a LOOKUP/CAPTURE
 * ERROR (#3440 PRR-A R6 BLOCKING 1, superseding the R5 fix's own
 * `existsSync`-based check): Node's `existsSync` is a boolean API that
 * SWALLOWS every error (`EACCES`, a broken symlink, an I/O error, any
 * other lookup failure — not only a genuine `ENOENT`) into a bare
 * `false`, which is indistinguishable from "confirmed not there."
 * `lstatSync` — NOT `statSync` (PRR-A R6 follow-up correction) — and
 * inspecting the THROWN error's `.code` is what actually tells the two
 * apart: `statSync` FOLLOWS a symlink, so a BROKEN symlink (a real path
 * entry whose target is missing) would throw `ENOENT` too and read as
 * "nothing is there," when a real entry exists at that path. `lstatSync`
 * operates on the path entry itself, never the target, so only its own
 * `ENOENT` is a legitimate, confirmed absence — nothing at all is there
 * to lose. A successful `lstatSync` that is NOT a regular file (a
 * symlink, a directory, a socket, …) also fails closed rather than
 * attempting to read it: `readFileSync` on a live symlink transparently
 * follows it (reintroducing the same link-vs-target confusion this
 * function exists to avoid), and on a directory throws `EISDIR` — neither
 * is a file this snapshot can safely restore bytes for. Any other thrown
 * error (from `lstatSync` itself, or from `readFileSync` on a confirmed
 * regular file) means this snapshot could not verify what is actually on
 * disk, and the caller must treat `{ok: false}` as a reason to refuse the
 * whole relaunch attempt before `_writeContinuity` — or any mutation that
 * depends on this snapshot for its own rollback — ever runs. Never
 * "proceed, nothing was there."
 * @param {object} project - `{path}`.
 * @param {string} filename - The handoff's bare filename under `.tangleclaw/`.
 * @param {object} [deps] - Seam: `fs`.
 * @returns {{ok: true, handoff: {existedBefore: boolean, rawBytesBefore: (string|null)}, index: {existedBefore: boolean, rawBytesBefore: (string|null)}}
 *   |{ok: false, error: string}}
 */
function _captureContinuityArtifactsSnapshot(project, filename, deps = {}) {
  const fsImpl = deps.fs || fs;
  const capture = (filePath) => {
    let stats;
    try {
      stats = fsImpl.lstatSync(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: true, existedBefore: false, rawBytesBefore: null };
      }
      return { ok: false, error: `could not determine whether "${filePath}" exists: ${err.message}` };
    }
    if (!stats.isFile()) {
      return { ok: false, error: `"${filePath}" exists but is not a regular file (a symlink, directory, or other entry) — cannot safely snapshot it for rollback` };
    }
    try {
      return { ok: true, existedBefore: true, rawBytesBefore: fsImpl.readFileSync(filePath, 'utf8') };
    } catch (err) {
      return { ok: false, error: `"${filePath}" exists but could not be read for a safe rollback snapshot: ${err.message}` };
    }
  };
  const handoff = capture(path.join(project.path, '.tangleclaw', filename));
  if (!handoff.ok) return { ok: false, error: handoff.error };
  const index = capture(continuity.indexPath(project.path));
  if (!index.ok) return { ok: false, error: index.error };
  return { ok: true, handoff, index };
}

/**
 * Restore both continuity artifacts to what
 * `_captureContinuityArtifactsSnapshot` recorded before this attempt's own
 * `_writeContinuity` call (#3440 PRR-A R4 BLOCKING 1) — called on every
 * failure return between a successful `_writeContinuity` and the relaunch
 * actually completing (`HANDOFF_WRITE_FAILED` when the handoff half
 * succeeded but the index half did not, `WRAP_FAILED`, `SESSION_SUPERSEDED`
 * ×2, `KILL_FAILED`/`LAUNCH_FAILED`). Without this, a relaunch that failed
 * partway through left a stale handoff/index naming the REPLACEMENT model
 * as the applied one — exactly the record a later launch's own
 * `_resumeSource`/continuity read would consume as if the switch had
 * actually happened. Deletes a file that did not exist before this
 * attempt, or restores its exact prior bytes when it did — never a
 * reconstructed object, same reasoning as `_rollbackProjectConfig`. Best
 * effort, same as that function: this runs on an already-failing path, so
 * a secondary failure here is swallowed rather than replacing the
 * original error the caller is about to report.
 * @param {object} project - `{path}`.
 * @param {string} filename - The handoff's bare filename under `.tangleclaw/`.
 * @param {{handoff: object, index: object}} snapshot
 * @param {object} [deps] - Seam: `fs`.
 * @returns {void}
 */
function _rollbackContinuityArtifacts(project, filename, snapshot, deps = {}) {
  const fsImpl = deps.fs || fs;
  const restore = (filePath, artifact) => {
    try {
      if (artifact.existedBefore) {
        fsImpl.writeFileSync(filePath, artifact.rawBytesBefore);
      } else {
        fsImpl.rmSync(filePath, { force: true });
      }
    } catch {
      // Best effort — see this function's own doc comment.
    }
  };
  restore(path.join(project.path, '.tangleclaw', filename), snapshot.handoff);
  restore(continuity.indexPath(project.path), snapshot.index);
}

/**
 * The most recently modified `.md` plan under `<projectPath>/.tangleclaw/plans`,
 * or null when there is no such directory or no plan in it. A continuity
 * handoff names this so whoever finds a relaunched or successor session can
 * locate the plan that was in progress — the same thing a `/clear` leaves
 * discoverable for free, which a kill (same- or cross-provider) does not.
 * @param {string} projectPath
 * @param {object} [deps] - Seam: `fs`.
 * @returns {string|null}
 */
function _findActivePlanPath(projectPath, deps = {}) {
  const fsImpl = deps.fs || fs;
  const plansDir = path.join(projectPath, '.tangleclaw', 'plans');
  let entries;
  try {
    entries = fsImpl.readdirSync(plansDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let newest = null;
  for (const entry of entries) {
    if (!entry.isFile || !entry.isFile() || !entry.name.endsWith('.md')) continue;
    const full = path.join(plansDir, entry.name);
    let mtimeMs;
    try {
      mtimeMs = fsImpl.statSync(full).mtimeMs;
    } catch {
      continue;
    }
    if (!newest || mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs };
  }
  return newest ? newest.path : null;
}

/**
 * Write a deterministic continuity handoff record under
 * `<project.path>/.tangleclaw/<filename>` before a kill (same- or
 * cross-provider boundary switch, or outage-takeover) that a relaunch or
 * successor session's operator can read to pick the work back up. Best
 * effort: a write failure is logged, never thrown — a continuity NOTE must
 * not block the switch/recovery it exists to assist.
 * @param {object} project - A project row (`path`, `name`).
 * @param {string} filename - Bare filename under `.tangleclaw/`.
 * @param {object} body - Serialized as-is, plus `writtenAt`.
 * @param {object} [deps] - Seams: `fs`, `now`, `log`.
 * @returns {{written: boolean, path: string}}
 */
function _writeContinuityHandoff(project, filename, body, deps = {}) {
  const fsImpl = deps.fs || fs;
  const dir = path.join(project.path, '.tangleclaw');
  const file = path.join(dir, filename);
  const now = deps.now || Date.now;
  try {
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.writeFileSync(file, JSON.stringify({ ...body, writtenAt: new Date(now()).toISOString() }, null, 2) + '\n');
    return { written: true, path: file };
  } catch (err) {
    (deps.log || console).warn(`model-switch: could not write continuity handoff ${file}: ${err.message}`);
    return { written: false, path: file };
  }
}

/**
 * Write BOTH continuity artifacts a kill (same- or cross-provider boundary
 * switch, or outage-takeover) must leave behind before it proceeds: this
 * module's own detailed JSON handoff ({@link _writeContinuityHandoff}), and
 * the REAL continuity index (`lib/continuity.js#writeIndex`) that
 * `lib/sessions.js#_resumeSource` actually reads back at the next launch —
 * confirmed by reading that function directly, not assumed. Fails CLOSED:
 * a caller that cannot record where the work went must refuse rather than
 * kill the session anyway and lose the only trail back to it.
 * @param {object} project - A project row (`path`, `name`).
 * @param {string} filename - Bare filename for the JSON handoff under `.tangleclaw/`.
 * @param {object} jsonBody - Passed to {@link _writeContinuityHandoff}.
 * @param {{currentState: string, nextAction: string, freshness: object}} indexFields - Passed to `continuity.writeIndex`.
 * @param {object} [deps] - Seams: `writeContinuityHandoff`, `writeContinuityIndex`.
 * @returns {{ok: boolean, handoffPath: (string|null), error: (string|null)}}
 */
function _writeContinuity(project, filename, jsonBody, indexFields, deps = {}) {
  const writeContinuityHandoff = deps.writeContinuityHandoff || ((proj, fname, body) => _writeContinuityHandoff(proj, fname, body, deps));
  const writeContinuityIndex = deps.writeContinuityIndex || ((proj, fields) => continuity.writeIndex(proj.path, fields));
  // PRR-A WARNING (Round 4, #2598): `continuity.writeIndex` fully REGENERATES
  // the index file from the fields it is given — an `indexFields` with no
  // `map` key renders the Map section as empty (`renderIndex`'s own
  // behavior), silently wiping any curated Map a prior wrap had accreted.
  // `readIndexRaw` (distinct from `readIndex`) already returns the FULLY
  // PARSED existing index, or `null` if there is none — it does its own
  // `parseIndex` internally, so calling `parseIndex` on its result again
  // would throw (it expects raw text, not an already-parsed object).
  const readExistingMap = deps.readExistingMap || ((proj) => {
    const existingParsed = continuity.readIndexRaw(proj.path);
    return existingParsed && existingParsed.map ? existingParsed.map : undefined;
  });
  const handoffWrite = writeContinuityHandoff(project, filename, jsonBody);
  if (!handoffWrite.written) {
    return { ok: false, handoffPath: null, error: `could not write ${filename}` };
  }
  try {
    const mapOverride = indexFields.map !== undefined ? indexFields.map : readExistingMap(project);
    writeContinuityIndex(project, { ...indexFields, map: mapOverride });
  } catch (err) {
    return { ok: false, handoffPath: handoffWrite.path, error: `could not write the continuity index: ${err.message}` };
  }
  return { ok: true, handoffPath: handoffWrite.path, error: null };
}

/**
 * Immutably compose the outage-takeover-specific fields onto a base
 * `tc.handoff/1` document (#3579). Never mutates the object
 * `buildHandoffDocument` returns — that object is this function's input,
 * read only, and a NEW object is returned — and each field is explicitly
 * validated before the result is ever staged, the same discipline
 * `buildHandoffDocument` itself applies to its own fields, extended here
 * to the fields that module does not know about. Local to this module and
 * called from the single outage-takeover call site: no new production
 * path, no new module.
 * @param {object} baseDoc - What `buildHandoffDocument` returned
 * @param {object} fields
 * @param {number} fields.predecessorSessionId - The killed session's id; must be a positive integer
 * @param {(number|null)} fields.requesterProjectId - The requesting project's id, or null
 * @param {(string|null)} fields.reason - Why, or null
 * @param {(string|null)} fields.capsuleDigest - sha256 hex of the bespoke capsule file, or null
 * @returns {object} A new document object; `baseDoc` is left untouched
 * @throws {Error} When any field fails its own explicit validation
 */
function _buildOutageTakeoverDocument(baseDoc, fields) {
  const { predecessorSessionId, requesterProjectId, reason, capsuleDigest } = fields;
  if (!Number.isInteger(predecessorSessionId) || predecessorSessionId <= 0) {
    throw new Error(`outage-takeover predecessorSessionId must be a positive integer, got ${JSON.stringify(predecessorSessionId)}`);
  }
  if (requesterProjectId !== null && (!Number.isInteger(requesterProjectId) || requesterProjectId <= 0)) {
    throw new Error(`outage-takeover requesterProjectId must be a positive integer or null, got ${JSON.stringify(requesterProjectId)}`);
  }
  if (reason !== null && typeof reason !== 'string') {
    throw new Error(`outage-takeover reason must be a string or null, got ${JSON.stringify(reason)}`);
  }
  if (capsuleDigest !== null && (typeof capsuleDigest !== 'string' || !/^[0-9a-f]{64}$/.test(capsuleDigest))) {
    throw new Error('outage-takeover capsuleDigest must be a 64-character lowercase hex sha256, or null');
  }
  return { ...baseDoc, mode: 'outage-takeover', predecessorSessionId, requesterProjectId, reason, capsuleDigest };
}

/**
 * Stage, bind and publish a real `tc.handoff/1` checkpoint for an
 * outage-takeover (#3579) — the actual publication the launch preflight's
 * `OUTAGE_TAKEOVER` verdict and `tc start status` read, never merely the
 * bespoke continuity JSON {@link _writeContinuity} already writes alongside
 * it. Mirrors `lib/sessions.js#_finalizeHandoff`'s `keepRequested` branch
 * (stage → bind → publish, no lifecycle transition needed — a killed
 * session has none to wait for either), built directly from the
 * lower-level primitives (`buildHandoffDocument`, `lockfile.writeStaged`,
 * `store.handoffs.stage`/`markCheckpointComplete`,
 * `handoffPublish.publishHandoff`) rather than the wrap step's own
 * `stageAttempt` (`lib/wrap-steps/handoff-stage.js`), which depends on
 * wrap-only context — `scope`, `previousResults`, a run's rule manifest —
 * none of which exist in a forced takeover outside the wrap pipeline.
 *
 * Fails CLOSED at every step: any failure returns `{ok: false, ...}`
 * without ever reaching the caller's kill. A successful bind that then
 * fails to PUBLISH is deliberately NOT abandoned here either —
 * `store.handoffs.abandon` only moves a `staged` row with a NULL
 * `eligible_at` (`lib/store/handoffs.js`), so it would silently no-op once
 * bound; this mirrors `_finalizeHandoff`'s own `publish()` branch, which
 * leaves an eligible-but-unpublished attempt staged for later
 * reconciliation rather than destroying it. The caller still must not
 * proceed to kill without a durable publication, so this still answers
 * `ok: false` in that case, and the caller rolls back the bespoke
 * continuity capsule either way — an unpublished attempt's capsule should
 * not go on describing a canonical digest nobody can currently verify.
 *
 * @param {object} project - Project record
 * @param {object} session - The session being taken over FROM
 * @param {object} opts - As {@link switchSessionModel}
 * @param {{wipBranch: (string|null), planPath: (string|null), continuityHandoffPath: string}} capsule -
 *   What {@link _writeContinuity} just wrote (`handoffPath` renamed here
 *   for clarity, since this function treats it as the capsule it digests).
 * @param {object} [deps] - Seams: `now`, `writeStaged`, `stageHandoff`,
 *   `markCheckpointComplete`, `publishHandoff`, `readCapsuleFile`.
 * @returns {{ok: true, publicationId: string}|{ok: false, code: string, error: string}}
 */
function _publishOutageTakeoverHandoff(project, session, opts, capsule, deps = {}) {
  // Same seam name and semantics as `_writeContinuityHandoff`'s own
  // `deps.now` above (an epoch-ms clock, not a Date) — one meaning for one
  // key in this file.
  const nowIso = () => new Date((deps.now || Date.now)()).toISOString();
  // Deliberately NOT `deps.readFile` — `lib/engine-models.js` already reads
  // that exact key, through this SAME shared `deps` object, for the roster
  // cache JSON (`validateSwitchTarget` passes `deps` straight through). A
  // shared name here would hand this digest read the roster fixture a test
  // injects for that unrelated purpose, or vice versa.
  const readFile = deps.readCapsuleFile || fs.readFileSync;
  const wrapRunId = `outage-takeover-${crypto.randomUUID()}`;
  const publicationId = newPublicationId();

  // Best-effort cross-check only (#3579): lets a later reader confirm this
  // publication and the bespoke capsule describe the same attempt. A digest
  // that could not be computed does not block publication — the capsule
  // file's own existence was already required by the caller before this
  // function is ever reached.
  let capsuleDigest = null;
  try {
    capsuleDigest = crypto.createHash('sha256').update(readFile(capsule.continuityHandoffPath)).digest('hex');
  } catch (err) {
    // Logged, but bounded: `err.message` for a file-read failure usually
    // embeds the full path, and the file's own content is never read here
    // except to hash it — neither is safe to repeat into a log line.
    // `err.code` (ENOENT, EACCES, …) alone classifies the failure without
    // that, and the digest staying null does not block publication.
    (deps.log || console).warn(
      `model-switch: could not compute the outage-takeover capsule digest for project ${project.id} session ${session.id} (${err.code || 'unknown error'}); publishing with capsuleDigest: null`
    );
  }

  const nextAction = capsule.wipBranch
    ? `Check out or inspect branch ${capsule.wipBranch}${capsule.planPath ? ` and resume the active plan ${capsule.planPath}` : ''} (see .tangleclaw/outage-handoff.json).`
    : `Nothing was uncommitted to recover — the switch to ${opts.engine}/${opts.model} applies cleanly.`;

  let doc;
  try {
    const baseDoc = buildHandoffDocument({
      publicationId,
      projectId: project.id,
      sessionId: session.id,
      wrapRunId,
      // The PREDECESSOR's own engine — what was actually running, not the
      // target this switch is about to apply.
      engineId: governance.sessionEngineId(session, project) || opts.engine,
      kind: 'checkpoint',
      stagedAt: nowIso(),
      wrapOutcome: 'complete',
      missingEvidence: [],
      nextAction,
      resume: {
        currentState: `Outage takeover from session ${session.id}; worktree snapshot ${capsule.wipBranch ? `committed on branch ${capsule.wipBranch}` : 'was not needed (clean tree)'}${capsule.planPath ? ` (active plan: ${capsule.planPath})` : ''}.`,
        nextAction,
        freshness: { sha: null, branch: capsule.wipBranch || '', writtenAt: nowIso(), tier: 'outage-takeover' }
      },
      planRef: capsule.planPath || null
    });
    // #3579: fields `buildHandoffDocument` does not itself know about —
    // `readDocument`'s own validation (`lib/handoff-publication.js`) checks
    // only schema/publicationId/kind/worktree-shape, so extra fields pass
    // through untouched for every later reader (`lib/launch-preflight.js`'s
    // `OUTAGE_TAKEOVER` row, `tc start status`). Composed immutably and
    // explicitly validated by {@link _buildOutageTakeoverDocument}, never
    // mutated onto `baseDoc` after the fact.
    doc = _buildOutageTakeoverDocument(baseDoc, {
      predecessorSessionId: session.id,
      // #3579: `requesterProjectId` comes from the ADMISSION-time
      // `takeoverEligibility` snapshot, re-validated for ELIGIBILITY
      // immediately before this call (the `admitted`/`reassessTakeover`
      // checks above) but not re-resolved for IDENTITY. Accepted, bounded
      // debt: this field is diagnostic context for a human reading the
      // handoff, never a safety input — a stale value at worst mislabels
      // who asked, never grants an unauthorized takeover.
      requesterProjectId: (opts.takeoverEligibility && opts.takeoverEligibility.requesterProjectId) ?? null,
      reason: opts.reason || null,
      capsuleDigest
    });
  } catch (err) {
    return { ok: false, code: 'HANDOFF_DOCUMENT_INVALID', error: `could not build the outage-takeover handoff document: ${err.message}` };
  }

  let written;
  try {
    written = (deps.writeStaged || lockfile.writeStaged)(project, doc);
  } catch (err) {
    return { ok: false, code: 'HANDOFF_STAGE_WRITE_FAILED', error: `could not write the staged outage-takeover handoff: ${err.message}` };
  }

  try {
    // Arrow delegation, not a bare method extraction: `stage` reads
    // `this.getByRun`/`this.get` internally, and extracting it off
    // `store.handoffs` loses that binding (`TypeError: Cannot read
    // properties of undefined`).
    (deps.stageHandoff || ((attempt) => store.handoffs.stage(attempt)))({
      publicationId, projectId: project.id, sessionId: session.id, wrapRunId,
      kind: 'checkpoint', fileDigest: written.digest, stagedAt: doc.stagedAt
    });
  } catch (err) {
    return { ok: false, code: 'HANDOFF_STAGE_FAILED', error: `could not record the staged outage-takeover handoff: ${err.message}` };
  }

  const bound = (deps.markCheckpointComplete || ((id, run, at) => store.handoffs.markCheckpointComplete(id, run, at)))(publicationId, wrapRunId, nowIso());
  if (!bound) {
    (deps.abandonHandoff || handoffPublish.abandonHandoff)(publicationId, 'checkpoint-not-bound');
    return { ok: false, code: 'HANDOFF_BIND_FAILED', error: 'could not bind the outage-takeover handoff as eligible' };
  }

  const published = (deps.publishHandoff || handoffPublish.publishHandoff)(project, publicationId);
  if (!published.published) {
    return {
      ok: false, code: 'HANDOFF_PUBLISH_FAILED',
      error: `the outage-takeover handoff could not be published: ${published.reason || 'unknown reason'}`
    };
  }
  return { ok: true, publicationId };
}

/**
 * Bare filename of the completion marker (#3579) — a new publication alone
 * is not proof this specific attempt's kill actually completed: `current.json`
 * is frozen once published (digest-pinned), so nothing inside it can be
 * updated after the fact, and a durable completion fact needs a SEPARATE
 * file. Named here once so {@link _writeOutageTakeoverCompletionMarker},
 * `lib/launch-preflight-context.js`'s reader, and `lib/project-heal.js`'s
 * exclude pattern all agree on the one spelling.
 */
const OUTAGE_TAKEOVER_COMPLETION_MARKER = 'outage-takeover-completed.json';

/**
 * Whether `killResult` PROVES this exact call is what killed `session` —
 * never merely that it returned no error (#3579). `killSession`'s own
 * `killedByThisCall` branch (`lib/sessions.js`) returns `{session: <row>,
 * error: null}` for a row that had ALREADY ended by something else between
 * the lookup and the write (a natural crash, an unrelated wrap finishing
 * first) — same shape, same `error: null`, as a genuine kill. Only the
 * returned row's own three fields tell the two apart: the right session,
 * actually left `killed` (not `wrapped`/anything else this call did not
 * cause), and `stoppedBy` naming THIS call's own source — never any other
 * ending this row could have had instead.
 * @param {object|null} killResult - What `killSession` returned
 * @param {object} session - The session this outage-takeover is taking over FROM
 * @returns {boolean}
 */
function _killGenuinelyCompleted(killResult, session) {
  const row = killResult && killResult.session;
  return Boolean(row)
    && row.id === session.id
    && row.status === store.SESSION_STATUS.KILLED
    && row.stoppedBy === store.SESSION_STOP_SOURCES.MODEL_SWITCH;
}

/**
 * Write the durable completion marker (#3579) that proves this exact
 * outage-takeover's kill genuinely completed — the ONE fact
 * `OUTAGE_TAKEOVER`'s own verdict (`lib/launch-preflight.js`) additionally
 * requires beyond a validated current publication, because the
 * publication alone cannot distinguish "this takeover completed" from "it
 * was staged/published but the kill failed or never happened" once the
 * same predecessor session later ends for an unrelated, ordinary reason.
 *
 * Called ONLY after {@link _killGenuinelyCompleted} — never for a
 * `killResult` that merely returned no error. Best-effort and logged, not
 * fail-closed: the kill has ALREADY genuinely happened by the time this
 * runs, so a write failure here cannot be undone by refusing anything
 * further — it only means the next preflight classifies this predecessor
 * as ordinary `CRASH_RECOVERY` instead of `OUTAGE_TAKEOVER`, a degraded
 * but safe outcome, never data loss.
 * @param {object} project - Project record
 * @param {object} session - The session taken over FROM
 * @param {string} publicationId - This attempt's published handoff id
 * @param {object} [deps] - Seams: `now`, `writeMarker`, `log`
 * @returns {boolean} Whether the marker was written
 */
function _writeOutageTakeoverCompletionMarker(project, session, publicationId, deps = {}) {
  const nowIso = () => new Date((deps.now || Date.now)()).toISOString();
  const file = path.join(project.path, '.tangleclaw', OUTAGE_TAKEOVER_COMPLETION_MARKER);
  const body = { publicationId, predecessorSessionId: session.id, completedAt: nowIso() };
  try {
    (deps.writeMarker || ((f, text) => {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
    }))(file, JSON.stringify(body, null, 2) + '\n');
    return true;
  } catch (err) {
    // Bounded, same style as the capsule-digest read failure above: the
    // error's own message can embed the full path; `err.code` alone
    // classifies it.
    (deps.log || console).warn(
      `model-switch: could not write the outage-takeover completion marker for project ${project.id} session ${session.id} (${err.code || 'unknown error'}); the next preflight will classify this as CRASH_RECOVERY instead of OUTAGE_TAKEOVER`
    );
    return false;
  }
}

/**
 * The refusal for an `effort` override that names a RELAUNCH path
 * (cross-provider boundary, or outage-takeover): neither can verify it
 * reached the new process the way the live reconciler verifies `model`,
 * and #2188's launch path has no persisted `effort` field to even carry
 * it forward to. Refusing explicitly, rather than silently dropping it or
 * reporting it applied, is the whole point — #2598's target is
 * `{engine, model, effort}`, and a field this module cannot honor must say
 * so.
 * @returns {{ok: false, status: 400, code: 'EFFORT_UNSUPPORTED_ON_RELAUNCH', error: string}}
 */
function _effortUnsupportedOnRelaunch() {
  return {
    ok: false, status: 400, code: 'EFFORT_UNSUPPORTED_ON_RELAUNCH',
    error: 'Effort override cannot be verified across a full session relaunch; switch engine/model first, then apply effort via a same-provider boundary switch.'
  };
}

/**
 * Switch a live session's `{engine, model, effort}`.
 * @param {string} sessionName - The project name whose session is switched.
 * @param {object} opts
 * @param {string} opts.engine - Target engine id.
 * @param {string} opts.model - Target model id.
 * @param {string} [opts.effort] - Target effort level, when the engine takes one.
 * @param {'boundary'|'outage-takeover'} [opts.mode] - Defaults to `'boundary'`.
 * @param {string} [opts.reason] - Why, for the audit trail / kill reason.
 * @param {boolean} [opts.forceRelaunch] - Take the cross-provider relaunch
 *   path (persist + continuity + governed wrap + kill + relaunch) even
 *   though `opts.engine` equals the live session's own engine (#3440
 *   PRR-A R3 BLOCKING 1). For `attemptModelRetirementRecovery`: Codex,
 *   Grok, Aider and Antigravity's adapters are ALL observation-only
 *   (`supports()` is false for every control — see
 *   `lib/profile-reconciler.js`'s `CODEX_ADAPTER`/`GROK_ADAPTER`/
 *   `AIDER_ADAPTER`/`ANTIGRAVITY_ADAPTER`), so a same-provider LIVE switch
 *   against any of them can never satisfy `requireClear` and would always
 *   fail `RECONCILE_FAILED` — a same-provider request still needs a
 *   relaunch for these engines, exactly like a genuine cross-provider one.
 *   Deliberately an explicit opt-in, not a capability probe run for every
 *   caller: this file's own `target()`-style unit tests exercise a `'fake'`
 *   engine id with no adapter registered at all, relying on the
 *   same-provider path never consulting `getAdapter` unless `opts.effort`
 *   is set — making the probe unconditional would silently relaunch every
 *   one of those tests' same-provider cases instead of reconciling in
 *   place. `opts.effort` is refused on this path the same way a genuine
 *   cross-provider switch refuses it (see {@link _effortUnsupportedOnRelaunch})
 *   — nothing on a relaunch can verify an effort override landed.
 * @param {object} [deps] - Injected seams. `checkBoundary(target, deps)` overrides
 *   {@link _defaultCheckBoundary} (boundary mode only); `observer` is required
 *   in boundary mode unless `checkBoundary` is overridden; `refreshSession`,
 *   `killSession`, `execGit`, `updateProjectEngine`, `loadProjectConfig`,
 *   `saveProjectConfig`, `now` round out the rest.
 * @returns {Promise<{ok: true, mode: string, [wipBranch]: string, [handoff]: object}
 *   |{ok: false, status: number, code: string, error: string, [blockers]: string[]}>}
 */
/**
 * How long a launch must stay not-READY before a coordinator may take it over (#3514, Arc Gate-0).
 * @type {number}
 */
const TAKEOVER_STARTUP_NOT_READY_MS = 5 * 60 * 1000;

/** How long the launch's workload receipt must be absent or expired (#3514). */
const TAKEOVER_RECEIPT_STALE_MS = 15 * 60 * 1000;

/** The newest an engine observation must be to count as fresh evidence (#3514). */
const TAKEOVER_OBSERVATION_FRESH_MS = 2 * 60 * 1000;

/** How long the engine must have shown no working activity, or stayed unobserved (#3514). */
const TAKEOVER_IDLE_MS = 15 * 60 * 1000;

/**
 * The activity observer's own freshness window: past it, the observer reports
 * an observation as `unknown`. Read lazily to keep module load order free of
 * a require cycle.
 * @returns {number}
 */
function _observerFreshMs() {
  return require('./activity-observer').FRESH_MS;
}

/**
 * Targets with an outage-takeover in flight (PR #3529 R-Gate): one per target
 * at a time, in this process. A second request while one runs is refused
 * rather than queued — its evidence was gathered for a launch the first may be
 * replacing.
 * @type {Set<string>}
 */
const _takeoversInFlight = new Set();

/** Engine activity classes that are working evidence: a fresh one vetoes a heuristic takeover. */
const TAKEOVER_WORKING_ACTIVITY = Object.freeze(['busy', 'not-at-rest']);

/**
 * Parse a timestamp to epoch milliseconds, or null. SQLite's `datetime('now')`
 * form (UTC, no zone) is read as UTC through {@link workloadCompose.parseTime},
 * never as local time.
 * @param {*} value - ISO / SQLite timestamp string, epoch number, or nothing
 * @returns {number|null}
 */
function _epochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : workloadCompose.parseTime(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether a launch is held at an engine startup dialog, such as Claude's folder
 * trust question (#3845). Every condition is required:
 *
 * - the launch has never been READY and nothing else blocks it: it is still
 *   `starting`, or it is `needs-attention` only because its unready window
 *   passed (blocker `unready`), which is what a launch waiting at a dialog
 *   becomes. Every other blocker stays vetoed, and so does a lane that has been
 *   READY, whatever dialog text its pane shows. An unstated `readyAt` counts as
 *   not known to be never-READY;
 * - the activity is `not-at-rest`, never `busy`;
 * - the observation itself names the dialog. The observer sets the code only on
 *   a full match of a dialog the engine profile declares, and clears it when the
 *   observation goes stale. The session's stored `launchBlocker` is not read:
 *   it can outlive the dialog.
 * @param {{readinessState: string, readinessBlocker?: (string|null), readyAt?: (string|null)}} ev - The launch's evidence
 * @param {{activity: string, startupDialogCode?: (string|null)}} obs - A FRESH observation
 * @returns {boolean}
 */
function _heldAtStartupDialog(ev, obs) {
  const unreadyOnly = ev.readinessState === 'needs-attention' && ev.readinessBlocker === 'unready' && ev.readyAt === null;
  return (ev.readinessState === 'starting' || unreadyOnly) && obs.activity === 'not-at-rest'
    && typeof obs.startupDialogCode === 'string' && obs.startupDialogCode !== '';
}

/**
 * Whether a governed coordinator may take over a sibling lane (#3514): a pure
 * judgement over one launch's already-gathered evidence, so every threshold is
 * testable at its exact edge. Three paths, any one of which makes it eligible:
 *
 * 1. `terminal-error-loop` — a fresh engine observation carrying the explicit
 *    model-retirement error-loop marker (#3440). Not vetoed by working
 *    activity: an engine looping on errors is still "busy".
 * 2. `startup-not-ready` — the launch has not been READY for at least
 *    {@link TAKEOVER_STARTUP_NOT_READY_MS}.
 * 3. `stale-receipt-idle` — the launch's workload receipt has been absent or
 *    expired for at least {@link TAKEOVER_RECEIPT_STALE_MS}, AND the engine is
 *    either freshly observed at rest for at least {@link TAKEOVER_IDLE_MS}, or
 *    has gone unobserved/unknown for that long. A stale receipt alone never
 *    qualifies: a lane busy on a long task may simply not have reported.
 *
 * A fresh working observation ({@link TAKEOVER_WORKING_ACTIVITY}) vetoes paths
 * 2 and 3, with one exception (#3845): a never-READY launch whose pane is
 * freshly observed at a confirmed startup dialog ({@link _heldAtStartupDialog})
 * is waiting on a person, not working, so path 2 judges it by its own
 * threshold. A launch that is READY, has a current receipt and carries no
 * terminal marker is `healthy`.
 *
 * @param {object} ev - Evidence for ONE launch, as {@link gatherTakeoverEvidence} builds it
 * @param {number} ev.nowMs - Clock
 * @param {string} ev.readinessState - The launch's startup readiness state
 * @param {string|null} [ev.readinessBlocker] - What that state is blocked on
 * @param {string|null} [ev.readyAt] - When the launch attested READY (null: never)
 * @param {string|null} ev.notReadySince - When the CURRENT not-READY state began (null: no persisted onset)
 * @param {string} [ev.notReadyBasis] - Which persisted fact that onset came from
 * @param {string|null} ev.launchStartedAt - When the launch began
 * @param {{current: boolean, staleSince: (string|null), staleReason: (string|null)}} ev.receipt
 * @param {{activity: string, observedAt: (string|null), ageSeconds: (number|null),
 *   activitySince?: (string|null), modelRetirementSuspected?: boolean,
 *   startupDialogCode?: (string|null)}} ev.observation
 * @returns {{eligible: boolean, healthy: boolean, path: (string|null), reasons: string[]}}
 */
function assessTakeoverEligibility(ev) {
  const reasons = [];
  const obs = ev.observation || {};
  const ageMs = Number.isFinite(obs.ageSeconds) ? obs.ageSeconds * 1000 : null;
  const fresh = obs.observedAt !== null && obs.observedAt !== undefined && ageMs !== null
    && ageMs <= TAKEOVER_OBSERVATION_FRESH_MS && obs.activity !== 'unknown';
  const workingFresh = fresh && TAKEOVER_WORKING_ACTIVITY.includes(obs.activity);
  const heldAtDialog = fresh && _heldAtStartupDialog(ev, obs);
  const ready = ev.readinessState === 'ready';
  const receiptCurrent = Boolean(ev.receipt && ev.receipt.current);

  if (fresh && obs.modelRetirementSuspected === true) {
    return { eligible: true, healthy: false, path: 'terminal-error-loop', reasons: ['fresh observation carries the model-retirement error-loop marker'] };
  }
  if (ready && receiptCurrent) {
    return { eligible: false, healthy: true, path: null, reasons: ['launch is READY with a current workload receipt and no terminal marker'] };
  }
  if (workingFresh && !heldAtDialog) {
    reasons.push(`fresh engine observation is working (${obs.activity}, ${obs.ageSeconds}s old)`);
    return { eligible: false, healthy: false, path: null, reasons };
  }

  if (!ready) {
    const since = _epochMs(ev.notReadySince);
    const forMs = since === null ? null : ev.nowMs - since;
    if (forMs !== null && forMs >= TAKEOVER_STARTUP_NOT_READY_MS) {
      return { eligible: true, healthy: false, path: 'startup-not-ready', reasons: [`launch not READY (${ev.readinessState}) for ${Math.floor(forMs / 1000)}s${heldAtDialog ? `, held at a startup dialog (${obs.startupDialogCode})` : ''}`] };
    }
    reasons.push(forMs === null
      ? `launch not READY (${ev.readinessState}) with no persisted onset${ev.notReadyBasis ? ` (${ev.notReadyBasis})` : ''}, so startup-not-ready cannot apply`
      : `launch not READY (${ev.readinessState}) for ${Math.floor(forMs / 1000)}s, under ${TAKEOVER_STARTUP_NOT_READY_MS / 1000}s`);
  }

  const staleSince = receiptCurrent ? null : _epochMs(ev.receipt && ev.receipt.staleSince);
  const staleForMs = staleSince === null ? null : ev.nowMs - staleSince;
  if (receiptCurrent) {
    reasons.push('workload receipt is current');
  } else if (staleForMs === null || staleForMs < TAKEOVER_RECEIPT_STALE_MS) {
    reasons.push(`workload receipt absent/expired for ${staleForMs === null ? 'an unknown time' : `${Math.floor(staleForMs / 1000)}s`}, under ${TAKEOVER_RECEIPT_STALE_MS / 1000}s`);
  } else {
    const activitySince = _epochMs(obs.activitySince);
    const restedForMs = fresh && obs.activity === 'at-rest' && activitySince !== null ? ev.nowMs - activitySince : null;
    // When "unknown" began (PR #3529 R-Gate) — never crediting the time the
    // engine was last seen working as unknown time:
    // - a record whose own class is unknown: the observer's persisted onset;
    // - a stale observation (no duration reported): the moment the observer
    //   stopped reporting it, its observedAt + the observer's own FRESH_MS;
    // - never observed at all: the launch's start.
    const observedAtMs = _epochMs(obs.observedAt);
    const unknownSince = obs.activity !== 'unknown' ? null
      : _epochMs(obs.activitySince) !== null ? _epochMs(obs.activitySince)
        : observedAtMs !== null ? observedAtMs + _observerFreshMs()
          : _epochMs(ev.launchStartedAt);
    const unknownForMs = unknownSince === null ? null : ev.nowMs - unknownSince;
    if (restedForMs !== null && restedForMs >= TAKEOVER_IDLE_MS) {
      return { eligible: true, healthy: false, path: 'stale-receipt-idle', reasons: [`receipt absent/expired for ${Math.floor(staleForMs / 1000)}s and engine at rest for ${Math.floor(restedForMs / 1000)}s`] };
    }
    if (unknownForMs !== null && unknownForMs >= TAKEOVER_IDLE_MS) {
      return { eligible: true, healthy: false, path: 'stale-receipt-idle', reasons: [`receipt absent/expired for ${Math.floor(staleForMs / 1000)}s and engine unobserved/unknown for ${Math.floor(unknownForMs / 1000)}s`] };
    }
    reasons.push(`workload receipt absent/expired for ${Math.floor(staleForMs / 1000)}s, but the engine has no ${TAKEOVER_IDLE_MS / 1000}s idle or unknown evidence`
      + ` (activity ${obs.activity || 'unknown'}${restedForMs !== null ? `, at rest ${Math.floor(restedForMs / 1000)}s` : ''}${unknownForMs !== null ? `, unknown ${Math.floor(unknownForMs / 1000)}s` : ''})`);
  }
  return { eligible: false, healthy: false, path: null, reasons };
}

/**
 * When the launch's CURRENT not-READY state began, from a persisted onset that
 * matches it (#3514, Arc path-2 safety ruling) — never universally the launch's
 * creation, which would make a lane that was READY for hours and regressed a
 * minute ago look stuck since launch.
 *
 * - `missing-launch-sequence`: the active session's own start.
 * - never READY (`readyAt` null) and `starting`, or blocked `unready` or
 *   `launch-frozen`: the sequence's `createdAt`. The launch has been not-READY
 *   since then, so its unready window passing does not restart the clock (#3864).
 *   An `unreadyAt` before `createdAt` is bad data, and is not used to make the
 *   launch look older than it is.
 * - `unready` after having been READY, or with no readable `createdAt`: the
 *   sequence's persisted `unreadyAt`.
 * - anything else — a launch that was READY once and regressed for a dynamic
 *   model/recovery reason with no persisted onset — has no onset: path 2 is
 *   unavailable, and the lane can still qualify by path 1 or 3.
 * @param {{state: string, blocker: (string|null)}} readiness - The launch's readiness
 * @param {object|null} sequence - Its launch sequence row
 * @param {object} session - The active session row
 * @returns {{since: (string|null), basis: string}}
 */
function _notReadyOnset(readiness, sequence, session) {
  if (readiness.state === 'ready') return { since: null, basis: 'ready' };
  if (readiness.blocker === 'missing-launch-sequence') return { since: session.startedAt || null, basis: 'session-start' };
  if (!sequence) return { since: null, basis: 'no-persisted-onset' };
  const neverReady = sequence.readyAt === null || sequence.readyAt === undefined;
  if (readiness.blocker === 'unready') {
    if (neverReady && _epochMs(sequence.createdAt) !== null) return { since: sequence.createdAt, basis: 'launch-created' };
    if (_epochMs(sequence.unreadyAt) !== null) return { since: sequence.unreadyAt, basis: 'unready-at' };
    return { since: null, basis: 'no-persisted-onset' };
  }
  if (neverReady && (readiness.state === 'starting' || readiness.blocker === 'launch-frozen')) {
    return { since: sequence.createdAt || null, basis: 'launch-created' };
  }
  return { since: null, basis: neverReady ? 'no-persisted-onset' : 'regressed-without-onset' };
}

/**
 * Gather {@link assessTakeoverEligibility}'s evidence for the target session's
 * CURRENT launch only (#3514): its launch sequence, that launch's newest
 * workload receipt and its currency, and the engine observation. A receipt
 * written by any other launch counts as absent.
 *
 * Staleness start: an expired receipt is stale from `receivedAt +
 * EXPIRY_MS[state]`; an absent one (or one from another launch, or malformed)
 * from the launch's own start. A receipt superseded by a control event or a
 * wrap is never counted as stale here — a held or wrapping lane is not a
 * takeover target.
 * @param {object} project - The target project
 * @param {object} session - Its active session row
 * @param {object} deps
 * @param {{get: function(number, number=): object}} [deps.observer] - The activity observer
 * @param {number} [deps.nowMs] - Clock
 * @returns {object} The evidence, with every timestamp it used
 */
function gatherTakeoverEvidence(project, session, deps = {}) {
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const sequence = store.launchSequences.getBySession(session.id);
  const launchId = sequence ? sequence.launchId : null;
  const launchStartedAt = sequence ? sequence.createdAt : (session.startedAt || null);
  const readiness = sessions.activeStartupReadiness(project);
  const onset = _notReadyOnset(readiness, sequence, session);

  const row = launchId ? store.workloadReceipts.latestForLaunch(launchId) : null;
  const view = workload.toView(row);
  const sameLaunch = Boolean(row && row.launch_id === launchId);
  const currency = workloadCompose.receiptCurrency(sameLaunch ? view : null, {
    sessionActive: session.status === store.SESSION_STATUS.ACTIVE,
    launchLive: sameLaunch,
    controlEvents: [],
    wrapStartedAtMs: null,
    nowMs
  });
  let staleSince = null;
  if (!currency.current) {
    if (!sameLaunch || currency.staleReason === 'malformed' || currency.staleReason === null) {
      staleSince = launchStartedAt;
    } else if (currency.staleReason === 'expired') {
      const at = _epochMs(view.receivedAt);
      staleSince = at === null ? launchStartedAt : new Date(at + workloadCompose.EXPIRY_MS[view.state]).toISOString();
    }
  }

  const observation = deps.observer && typeof deps.observer.get === 'function'
    ? deps.observer.get(session.id, nowMs)
    : { activity: 'unknown', reason: 'no-observer', observedAt: null, ageSeconds: null };
  return {
    nowMs,
    observedAt: new Date(nowMs).toISOString(),
    sessionId: session.id,
    launchId,
    launchStartedAt,
    readinessState: readiness.state,
    readinessBlocker: readiness.blocker || null,
    readyAt: (sequence && sequence.readyAt) || null,
    notReadySince: onset.since,
    notReadyBasis: onset.basis,
    receipt: {
      present: sameLaunch,
      state: sameLaunch ? view.state : null,
      receivedAt: sameLaunch ? view.receivedAt : null,
      current: currency.current,
      staleReason: currency.staleReason,
      staleSince
    },
    observation: {
      activity: observation.activity,
      reason: observation.reason || null,
      observedAt: observation.observedAt || null,
      ageSeconds: Number.isFinite(observation.ageSeconds) ? observation.ageSeconds : null,
      activitySince: observation.activitySince || null,
      modelRetirementSuspected: Boolean(observation.modelRetirementSuspected),
      startupDialogCode: observation.startupDialogCode || null
    }
  };
}

async function switchSessionModel(sessionName, opts, deps = {}) {
  if ((opts && opts.mode) !== 'outage-takeover') return _switchSessionModel(sessionName, opts, deps);
  const key = String(sessionName);
  if (_takeoversInFlight.has(key)) {
    return {
      ok: false, status: 409, code: 'TAKEOVER_IN_PROGRESS',
      error: `an outage-takeover of "${sessionName}" is already in progress; nothing was done — reassess once it finishes`
    };
  }
  _takeoversInFlight.add(key);
  try {
    return await _switchSessionModel(sessionName, opts, deps);
  } finally {
    _takeoversInFlight.delete(key);
  }
}

/**
 * {@link switchSessionModel}'s body; outage-takeovers reach it one per target.
 * @param {string} sessionName - The project
 * @param {object} opts - As {@link switchSessionModel}
 * @param {object} [deps] - As {@link switchSessionModel}
 * @returns {Promise<object>}
 */
async function _switchSessionModel(sessionName, opts, deps = {}) {
  const mode = opts.mode || 'boundary';
  if (!MODES.includes(mode)) {
    return { ok: false, status: 400, code: 'MODE_INVALID', error: `mode must be one of ${MODES.join(', ')}` };
  }
  const validation = await validateSwitchTarget({ engine: opts.engine, model: opts.model }, deps);
  if (!validation.ok) {
    return { ok: false, status: 400, code: validation.code, error: validation.reason };
  }
  const resolved = _resolve(sessionName);
  if (!resolved) {
    return { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', error: `Project "${sessionName}" not found` };
  }
  const { project, session } = resolved;

  // #3216 (Pillar 3 — PRR-A R1 finding 1, R2 finding 2): shared by BOTH
  // modes below — the outage-takeover successor launch and the boundary
  // mode's cross-provider relaunch both need to verify the session row a
  // launch creates actually carries the target engine, and the
  // same-provider live switch needs to converge the ALREADY-active
  // session's own row. No `store.sessions.update`/`updateEngine` method
  // exists, so the fallback resolves to a raw SQLite UPDATE through
  // `store.getDb()` (the same `DatabaseSync` handle `lib/store/_db.js#getDb`
  // exposes for exactly this kind of health-check/escape-hatch write)
  // rather than this file reaching into `lib/store/sessions.js` to add a
  // new public method (outside this car's file scope).
  const updateSessionEngine = deps.updateSessionEngine || ((sessionId, engineId) => {
    if (store.sessions && typeof store.sessions.updateEngine === 'function') {
      return store.sessions.updateEngine(sessionId, engineId);
    }
    if (store.sessions && typeof store.sessions.update === 'function') {
      return store.sessions.update(sessionId, { engine_id: engineId });
    }
    const db = typeof store.getDb === 'function' ? store.getDb() : null;
    if (db && typeof db.prepare === 'function') {
      return db.prepare('UPDATE sessions SET engine_id = ? WHERE id = ?').run(engineId, sessionId);
    }
    return null;
  });
  const getActiveSession = deps.getActiveSession || (() => store.sessions.getActive(project.id));

  if (mode === 'outage-takeover') {
    if (!session) {
      return { ok: false, status: 409, code: 'NO_ACTIVE_SESSION', error: `"${sessionName}" has no active session to take over` };
    }
    if (opts.effort) {
      return _effortUnsupportedOnRelaunch();
    }
    // #3514 (PR #3529 R-Gate blocker 1): a coordinator takeover was admitted on
    // evidence about ONE session and launch, judged before this call's awaited
    // validation above. The lane may have relaunched since. Re-read the live
    // identity here, after the last await and before the first side effect —
    // everything from here to the kill is synchronous, so nothing can change in
    // between — and refuse, untouched, if it is not the one that was judged.
    const admitted = opts.takeoverEligibility && opts.takeoverEligibility.evidence;
    if (admitted) {
      const live = getActiveSession();
      const liveSequence = live ? (deps.getLaunchSequence || ((id) => store.launchSequences.getBySession(id)))(live.id) : null;
      const liveLaunchId = liveSequence ? liveSequence.launchId : null;
      if (!live || live.id !== admitted.sessionId || liveLaunchId !== admitted.launchId) {
        return {
          ok: false, status: 409, code: 'TAKEOVER_TARGET_CHANGED',
          error: `"${sessionName}" changed after its takeover was admitted (admitted session ${admitted.sessionId}/launch ${admitted.launchId}, live session ${live ? live.id : 'none'}/launch ${liveLaunchId}); nothing was snapshotted or terminated — reassess and retry`
        };
      }
      // The same launch may have RECOVERED during the awaited validation: judge
      // it again, now, on fresh evidence (synchronous), and act only if it is
      // still eligible and still the launch that was admitted.
      if (typeof deps.reassessTakeover === 'function') {
        const again = deps.reassessTakeover();
        const sameTarget = again && again.evidence && again.evidence.sessionId === admitted.sessionId
          && again.evidence.launchId === admitted.launchId;
        if (!again || !again.eligible || !sameTarget) {
          return {
            ok: false, status: 409,
            code: again && again.healthy ? 'TAKEOVER_TARGET_HEALTHY' : (sameTarget ? 'TAKEOVER_NOT_ELIGIBLE' : 'TAKEOVER_TARGET_CHANGED'),
            error: `"${sessionName}" is no longer eligible for takeover at the moment of acting: ${again && again.reasons ? again.reasons.join('; ') : 'no fresh verdict'}; nothing was snapshotted or terminated`,
            takeoverEligibility: again || null
          };
        }
      }
    }
    // A distinct seam name from any `deps.now` a caller might also be using
    // to stub `lib/engine-models.js`'s roster-freshness clock (reached via
    // `validateSwitchTarget` above, through the SAME `deps` object) — sharing
    // one key would make a test's branch-timestamp stub silently answer the
    // roster's freshness check too.
    const branchTimestamp = deps.branchTimestamp || Date.now;
    const execGit = deps.execGit || ((args) => execFileSync('git', args, { cwd: project.path, encoding: 'utf8' }));
    const _branchExists = (name) => {
      try {
        execGit(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
        return true;
      } catch {
        return false;
      }
    };
    // Collision-safe: two outages the same millisecond (or a prior run's
    // branch never cleaned up) must never silently reuse or overwrite a
    // name already in use.
    let wipBranch = `wip/${project.name}-outage-${branchTimestamp()}`;
    for (let i = 1; _branchExists(wipBranch); i++) wipBranch = `wip/${project.name}-outage-${branchTimestamp()}-${i}`;
    let originalBranch = null;
    try {
      originalBranch = execGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    } catch {
      // No branch to restore to (detached HEAD, or git itself unreadable) —
      // the restore-on-failure step below is skipped, not refused on.
    }
    let snapshot = { committed: false, branch: wipBranch };
    try {
      const status = execGit(['status', '--porcelain']);
      if (status.trim().length > 0) {
        // The index as it stood before `add -A` touches it (#3612 PRR-A):
        // a worktree can already carry its OWN staged content (the operator
        // ran `git add` on something before the outage) alongside unstaged
        // dirt, and `add -A` stages both indiscriminately. `write-tree`
        // captures exactly that pre-attempt index — staged/unstaged
        // distinction and all — as a tree object, with no working-tree
        // side effect, so it can be restored byte-for-byte on failure
        // regardless of what was already staged.
        const preAttemptTree = execGit(['write-tree']).trim();
        execGit(['checkout', '-b', wipBranch]);
        try {
          execGit(['add', '-A']);
          execGit(['commit', '-m', `Outage takeover snapshot (#2598): ${opts.reason || 'unresponsive session'}`]);
          snapshot.committed = true;
        } catch (commitErr) {
          // A half-made recovery branch is worse than none: leave the
          // worktree back exactly where it started rather than parked on a
          // branch that never got its snapshot commit. `read-tree` restores
          // the index to the pre-attempt snapshot (no working-tree write),
          // which is the correct fix even when nothing was staged
          // beforehand (an empty tree round-trips to no staged changes, the
          // same effect the old unconditional unstage aimed for). Only once
          // the worktree is back on the original branch is it safe to
          // delete the now-pointless wip branch; on detached HEAD at entry
          // (no originalBranch to return to) the index is still restored,
          // which is the closest available restoration.
          try { execGit(['read-tree', preAttemptTree]); } catch { /* best effort restore */ }
          if (originalBranch) {
            let restoredBranch = false;
            try { execGit(['checkout', originalBranch]); restoredBranch = true; } catch { /* best effort restore */ }
            if (restoredBranch) {
              try { execGit(['branch', '-D', wipBranch]); } catch { /* best effort restore */ }
            }
          }
          throw commitErr;
        }
      }
    } catch (err) {
      return { ok: false, status: 500, code: 'SNAPSHOT_FAILED', error: `could not snapshot the worktree: ${err.message}` };
    }
    // A continuity handoff, written BEFORE the kill: the plan a human or
    // the successor session should pick back up, named once here rather
    // than left to be rediscovered after the fact. Two artifacts, both
    // required (fails CLOSED, before the kill, if either cannot be
    // written): this module's own detailed JSON, and the REAL continuity
    // index `lib/sessions.js#_resumeSource` reads back at the successor's
    // launch (`continuity.readIndex`) — confirmed by reading that function
    // directly.
    const findActivePlanPath = deps.findActivePlanPath || ((p) => _findActivePlanPath(p, deps));
    const planPath = findActivePlanPath(project.path);
    const takeoverWipBranch = snapshot.committed ? wipBranch : null;
    // #3468: taken immediately before the write below, so a failure at
    // EITHER step that follows (`_writeContinuity` itself, or the kill)
    // can restore both continuity artifacts to their exact pre-attempt
    // state — the same `_captureContinuityArtifactsSnapshot`/
    // `_rollbackContinuityArtifacts` pair the boundary-mode relaunch below
    // already uses for its own identical kill/relaunch failures. Never the
    // git worktree snapshot above: that commit IS the recovery artifact
    // this mode exists to produce, not something to undo.
    const continuitySnapshot = _captureContinuityArtifactsSnapshot(project, 'outage-handoff.json', deps);
    if (!continuitySnapshot.ok) {
      return {
        ok: false, status: 500, code: 'CONTINUITY_SNAPSHOT_FAILED',
        error: `continuity state could not be safely snapshotted before the outage takeover: ${continuitySnapshot.error}`,
        wipBranch: takeoverWipBranch
      };
    }
    const continuityResult = _writeContinuity(
      project,
      'outage-handoff.json',
      {
        project: project.name, mode: 'outage-takeover', reason: opts.reason || null,
        sessionId: session.id, wipBranch: takeoverWipBranch, planPath,
        appliedEngine: opts.engine, appliedModel: opts.model, appliedEffort: opts.effort || null,
        // #3514: a coordinator-requested takeover records the exact evidence it was admitted on.
        takeoverEligibility: opts.takeoverEligibility || null
      },
      {
        project: project.name,
        currentState: `Outage takeover from session ${session.id}; worktree snapshot ${takeoverWipBranch ? `committed on branch ${takeoverWipBranch}` : 'was not needed (clean tree)'}${planPath ? ` (active plan: ${planPath})` : ''}.`,
        nextAction: takeoverWipBranch
          ? `Check out or inspect branch ${takeoverWipBranch}${planPath ? ` and resume the active plan ${planPath}` : ''} (see .tangleclaw/outage-handoff.json).`
          : `Nothing was uncommitted to recover — the switch to ${opts.engine}/${opts.model} applies cleanly.`,
        freshness: { sha: null, branch: takeoverWipBranch || '', writtenAt: new Date().toISOString(), tier: 'outage-takeover' }
      },
      deps
    );
    if (!continuityResult.ok) {
      // The handoff half can have written successfully while the index half
      // failed (`_writeContinuity`'s own contract) — restore both
      // regardless of which half this particular failure came from.
      _rollbackContinuityArtifacts(project, 'outage-handoff.json', continuitySnapshot, deps);
      return {
        ok: false, status: 500, code: 'HANDOFF_WRITE_FAILED',
        error: `could not record the outage-takeover handoff before terminating the session: ${continuityResult.error}`,
        wipBranch: takeoverWipBranch
      };
    }

    // #3579: the REAL `tc.handoff/1` publication this mode previously never
    // produced — `lib/launch-preflight.js`'s new `OUTAGE_TAKEOVER` verdict
    // and `tc start status` both read it, not the bespoke JSON alone. Fails
    // CLOSED, same direction as the write above: any failure here restores
    // both continuity artifacts and refuses before the kill ever runs.
    const handoffPublication = _publishOutageTakeoverHandoff(
      project, session, opts,
      { wipBranch: takeoverWipBranch, planPath, continuityHandoffPath: continuityResult.handoffPath },
      deps
    );
    if (!handoffPublication.ok) {
      _rollbackContinuityArtifacts(project, 'outage-handoff.json', continuitySnapshot, deps);
      return {
        ok: false, status: 500, code: handoffPublication.code,
        error: `${handoffPublication.error}; nothing was terminated`,
        wipBranch: takeoverWipBranch
      };
    }

    const killSession = deps.killSession || ((name, reason, source) => sessions.killSession(name, reason, source));
    const killResult = killSession(project.name, opts.reason || 'outage takeover (#2598)', store.SESSION_STOP_SOURCES.MODEL_SWITCH);
    // Terminating the wedged session is the one step this mode cannot skip:
    // switching the project's configured engine/model while that session may
    // still be alive and using the OLD config is exactly the overlap this
    // mode exists to prevent. Refuse rather than report a success that
    // silently left it running.
    if (killResult && killResult.error) {
      // #3468: TERMINATE_FAILED happens AFTER the handoff/index were
      // already written above (BEFORE the kill, by design — see that
      // write's own comment) but BEFORE `_applyToProjectConfig` ever runs
      // (below, only once the kill succeeds) — so there is no project
      // config to roll back here, only the continuity artifacts this
      // attempt wrote for a takeover that never actually happened.
      //
      // #3579: the real `tc.handoff/1` publication above is deliberately
      // left in place, unsuperseded — the publish system has no "retract a
      // current doc" operation, only supersession by a NEWER one, and
      // attempting one here is unneeded: `OUTAGE_TAKEOVER`'s own verdict
      // check (`lib/launch-preflight.js`) requires the NEWEST session to
      // read crashed/killed, which this session never does (the kill
      // failed, so it stays active) — so this publication can never be
      // consumed as a takeover, by this or any future launch. It is simply
      // superseded naturally the next time anything real publishes.
      _rollbackContinuityArtifacts(project, 'outage-handoff.json', continuitySnapshot, deps);
      return {
        ok: false, status: 500, code: 'TERMINATE_FAILED',
        error: `worktree snapshot ${snapshot.committed ? `landed on ${wipBranch}` : 'was not needed (clean tree)'}, but terminating the unresponsive session failed: ${killResult.error}`,
        wipBranch: snapshot.committed ? wipBranch : null
      };
    }
    // #3579: `killResult.error === null` alone is not proof THIS call did
    // the killing — `killSession`'s own `killedByThisCall` branch returns
    // the same `{session, error: null}` shape for a row that had ALREADY
    // ended by something else (an unrelated natural crash, a wrap that
    // finished first) between its lookup and its write. Writing the
    // completion marker on that ambiguous shape would let a later,
    // genuinely ordinary crash of this same session earn `OUTAGE_TAKEOVER`
    // for a takeover that never actually happened. Not writing it here is
    // not a refusal: the rest of this flow proceeds exactly as before,
    // either way — only the marker itself, and so only the NEXT launch's
    // classification, depends on this check.
    if (_killGenuinelyCompleted(killResult, session)) {
      _writeOutageTakeoverCompletionMarker(project, session, handoffPublication.publicationId, deps);
    }
    const outageConfigResult = _applyToProjectConfig(project, opts, deps);
    // Launching the successor is recovery convenience, not a safety step —
    // the two things this mode exists to guarantee (the work is
    // snapshotted, the wedged session is gone) already happened above. A
    // failure here is reported, not escalated into an overall refusal: there
    // is nothing left to undo, and the operator can launch it by hand with
    // the engine/model already persisted correctly.
    //
    // Deliberately NOT passed a `continuityHandoff` launch option:
    // `sessions.launchSession` has no such parameter. The successor finds
    // the handoff through the REAL mechanism instead — the continuity
    // index written above, which `_resumeSource` reads via
    // `continuity.readIndex` and folds into the next launch's own Resume
    // block, no new plumbing required.
    //
    // `continuityMode: 'continue'` IS a real, existing launchSession option
    // (unlike `continuityHandoff`) — made explicit here rather than left to
    // the same effect omitting it already has (`launchSession` only skips
    // resuming when this is exactly `'fresh'`; checked in lib/sessions.js).
    const launchSuccessor = deps.launchSuccessor || ((name, engineOverride) => sessions.launchSession(name, { engineOverride, continuityMode: 'continue' }));
    let successorLaunched = false;
    let successorError = null;
    try {
      const launchResult = launchSuccessor(project.name, opts.engine);
      successorLaunched = !launchResult || !launchResult.error;
      successorError = launchResult && launchResult.error ? launchResult.error : null;
    } catch (err) {
      successorError = err.message;
    }
    // #3216 (Pillar 3 — PRR-A R2 finding 2): verify the SUCCESSOR session
    // row this launch just created actually carries `opts.engine`, same
    // check the boundary mode's cross-provider relaunch already makes —
    // only when a successor actually launched; nothing to converge
    // against otherwise.
    let successorReport = { successorSessionId: null, successorEngine: null, successorModel: null };
    if (successorLaunched) {
      const successor = getActiveSession();
      if (successor && successor.engineId !== opts.engine) {
        updateSessionEngine(successor.id, opts.engine);
      }
      // #3514: report what the successor actually converged to, read back
      // from the stored rows rather than echoed from the request.
      const converged = getActiveSession();
      if (converged && converged.id !== session.id) {
        let configuredModel = null;
        try {
          const loadProjectConfig = deps.loadProjectConfig || ((p) => store.projectConfig.load(p));
          const cfg = loadProjectConfig(project.path);
          configuredModel = cfg && typeof cfg.model === 'string' ? cfg.model : null;
        } catch (err) {
          configuredModel = null;
          successorError = successorError || `successor model could not be read back: ${err.message}`;
        }
        successorReport = { successorSessionId: converged.id, successorEngine: converged.engineId, successorModel: configuredModel };
      }
    }
    return {
      ok: true,
      mode: 'outage-takeover',
      ...successorReport,
      // null, not the attempted name, when there was nothing to commit: a
      // caller must be able to tell "no snapshot was needed" from "a branch
      // exists" without re-deriving it from `handoff.snapshot.committed`.
      wipBranch: snapshot.committed ? wipBranch : null,
      // #3507: null on a same-engine switch, or when nothing non-default was configured.
      launchModeWarning: outageConfigResult.launchModeWarning || null,
      handoff: {
        project: project.name,
        snapshot,
        sessionTerminated: true,
        successorLaunched,
        successorError,
        planPath,
        continuityHandoffFile: continuityResult.handoffPath,
        appliedEngine: opts.engine,
        appliedModel: opts.model,
        appliedEffort: opts.effort || null,
        ...successorReport,
        takeoverEligibility: opts.takeoverEligibility || null
      }
    };
  }

  // mode === 'boundary'
  if (!session) {
    return { ok: false, status: 409, code: 'NO_ACTIVE_SESSION', error: `"${sessionName}" has no active session to switch` };
  }
  const checkBoundary = deps.checkBoundary || ((target, d) => _defaultCheckBoundary(target, d));
  const boundary = checkBoundary({ project, session }, deps);
  if (!boundary.atBoundary) {
    return {
      ok: false, status: 409, code: 'SESSION_NOT_AT_BOUNDARY',
      error: `"${sessionName}" is not at a clean chunk boundary: ${boundary.blockers.join('; ')}`,
      blockers: boundary.blockers
    };
  }

  // #3216 (Pillar 3 — engine SSOT convergence): `sameProvider` must reflect
  // what the LIVE session is actually running, not SQLite's own
  // `projects.engine_id` — the two can drift (a prior switch's relaunch
  // succeeded but a later write to `projects.engine_id` failed or raced,
  // or a session was started with an `engineOverride` never persisted
  // back). Trusting `project.engineId` alone let a genuine cross-provider
  // switch (the live session on `antigravity`, targeting `codex`)
  // misclassify as a same-provider `/clear` reconcile against the WRONG
  // engine's own adapter. `session.engineId` is the session row's own
  // field (`lib/store/sessions.js`'s `_rowToSession`, `engineId:
  // row.engine_id`) — the live source of truth — and falls back to
  // `project.engineId` only when absent (never probed here: a session
  // object this function already received either way).
  const activeEngineId = (session && typeof session.engineId === 'string' && session.engineId.trim())
    ? session.engineId.trim()
    : project.engineId;
  const sameProvider = activeEngineId === opts.engine;
  // #3440 PRR-A R3 BLOCKING 1: an explicit opt-in (see this function's own
  // doc comment) that routes a same-provider request through the relaunch
  // branch below instead of the live-switch one — never a capability probe
  // run for every caller (see the doc comment for why that would regress
  // this file's own 'fake'-engine same-provider tests).
  const needsRelaunch = !sameProvider || opts.forceRelaunch === true;
  // Checked BEFORE anything is touched: a relaunch (cross-provider, or a
  // same-provider request forced onto this path) cannot live-switch, and
  // nothing on the relaunch path can VERIFY an effort override reached the
  // new process the way the live reconciler verifies model (#2188's launch
  // path has no persisted effort field at all) — refuse explicitly rather
  // than silently drop it or report it applied when it was not.
  if (needsRelaunch && opts.effort) {
    return _effortUnsupportedOnRelaunch();
  }
  // Checked BEFORE anything is touched, same reasoning as the relaunch
  // check above but for the live-switch path (PRR-A Round 5 BLOCKING 3,
  // #2598): `CLAUDE_ADAPTER.supports('effortMode')` is `false` (effort/mode
  // is not a single explicit slash-command argument the way `/model <id>`
  // is — see that adapter's own `supports()` doc comment), and
  // `_matches()` requires `observed.effort === desired.effort` whenever
  // `desired.effort` is set. Since `observeActiveProfile` never reports an
  // `effort` field at all, that comparison can NEVER pass — without this
  // check, requesting `effort` on a same-provider switch would mutate
  // `project.json`, send `/clear` + `/model` for nothing, and
  // deterministically fail `RECONCILE_FAILED` every time.
  if (!needsRelaunch && opts.effort) {
    const getAdapter = deps.getAdapter || ((engineId) => profileReconciler.getAdapter(engineId));
    const adapter = getAdapter(opts.engine);
    if (!adapter || typeof adapter.supports !== 'function' || !adapter.supports('effortMode')) {
      return {
        ok: false, status: 400, code: 'EFFORT_UNSUPPORTED_BY_ENGINE',
        error: `Engine "${opts.engine}" does not support verified live effort switching.`
      };
    }
  }
  // #3440 PRR-A R5 BLOCKING 1 (ordering addendum): captured BEFORE
  // `_applyToProjectConfig` below, not after — fail closed with ZERO
  // mutation at all (no config applied, so nothing to roll back; no
  // continuity write; no wrap/kill/launch) when the continuity snapshot
  // itself cannot be taken safely, rather than applying the config first
  // and rolling it back afterward. Only relevant to the relaunch path —
  // the same-provider live switch never writes a continuity handoff.
  let continuitySnapshot = null;
  if (needsRelaunch) {
    continuitySnapshot = _captureContinuityArtifactsSnapshot(project, 'model-switch-handoff.json', deps);
    if (!continuitySnapshot.ok) {
      return {
        ok: false, status: 500, code: 'CONTINUITY_SNAPSHOT_FAILED',
        error: `Continuity state could not be safely snapshotted before relaunching: ${continuitySnapshot.error}`
      };
    }
  }
  // Persist BEFORE refreshing: a `/clear`, a live reconcile, or a relaunch
  // that crashes or is interrupted midway must still leave the intended
  // {engine, model} on disk — a reader (the next launch, an operator
  // checking project.json) must never see the OLD config outlive a refresh
  // that already started.
  //
  // #3216 (Pillar 3 — PRR-A R2 finding 1, centralized at R5): the
  // snapshot `_applyToProjectConfig` captures internally (and returns) is
  // reused here for every LATER failure return between this point and
  // the switch actually completing — `_rollbackProjectConfig` is called
  // at each one below, against this SAME snapshot, not a separately
  // captured one.
  const configSnapshot = _applyToProjectConfig(project, opts, deps);

  // `updateSessionEngine`/`getActiveSession` are defined once, at the top
  // of this function, and shared with the outage-takeover branch above —
  // used by both branches below (the same-provider live switch, and the
  // cross-provider relaunch's successor session).

  if (needsRelaunch) {
    // Cross-provider, or a same-provider request forced onto this path
    // (`opts.forceRelaunch`): a relaunch, not a live switch —
    // `launchSession` (#2188) reads the `model` just persisted above and
    // refuses outright if it cannot be confirmed, so no separate "pass the
    // model through" plumbing belongs here.
    //
    // A continuity handoff, written BEFORE the kill, same as outage-takeover
    // writes one — the plan in progress, named once, so a relaunch that
    // lands on a fresh context (no `/clear` ran; this IS the discontinuity)
    // does not strand it. Fails CLOSED, same reason outage-takeover's does.
    const findActivePlanPath = deps.findActivePlanPath || ((p) => _findActivePlanPath(p, deps));
    const planPath = findActivePlanPath(project.path);
    // `continuitySnapshot` was already captured (and verified `.ok`) ABOVE,
    // before `_applyToProjectConfig` ran (#3440 PRR-A R4/R5) — taken BEFORE
    // `_writeContinuity` below overwrites either artifact, so every failure
    // return from here through the relaunch actually completing can
    // restore both to their exact pre-attempt state.
    const continuityResult = _writeContinuity(
      project,
      'model-switch-handoff.json',
      {
        project: project.name, mode: 'boundary', reason: opts.reason || null,
        sessionId: session.id, planPath, appliedEngine: opts.engine, appliedModel: opts.model, appliedEffort: opts.effort || null
      },
      {
        project: project.name,
        currentState: `Governed model switch to ${opts.engine}/${opts.model} (${sameProvider ? 'forced' : 'cross-provider'} relaunch from session ${session.id})${planPath ? ` (active plan: ${planPath})` : ''}.`,
        nextAction: planPath ? `Resume the active plan ${planPath}.` : `Confirm the new session is running ${opts.engine}/${opts.model} as intended.`,
        freshness: { sha: null, branch: '', writtenAt: new Date().toISOString(), tier: 'model-switch' }
      },
      deps
    );
    if (!continuityResult.ok) {
      // The handoff half can have written successfully while the index half
      // failed (`_writeContinuity`'s own contract) — restore both regardless
      // of which half this particular failure came from.
      _rollbackContinuityArtifacts(project, 'model-switch-handoff.json', continuitySnapshot, deps);
      _rollbackProjectConfig(project, configSnapshot, deps);
      return {
        ok: false, status: 500, code: 'HANDOFF_WRITE_FAILED',
        error: `"${sessionName}"'s config was updated, but the continuity handoff could not be recorded before relaunching: ${continuityResult.error}`
      };
    }

    // Governed wrap before relaunch (PRR-A Round 4 BLOCKING 2, #2598): #2598
    // explicitly requires this be a GOVERNED wrap + relaunch, not a bare
    // kill/launch — `sessions.triggerWrap` is the full `startWrap` + wait,
    // running the real pipeline's `continuity-write` + `handoff-stage`
    // steps (on top of the model-switch-specific handoff `_writeContinuity`
    // already wrote above). Options chosen to neutralize every side effect
    // that does not belong to a model switch:
    //   - `keepSessionRunning: false` — this session is about to be killed
    //     and relaunched on the new engine regardless.
    //   - `skipTests: true` — `lib/wrap-steps/test.js` honors this directly.
    //   - `prHandling: 'defer'` — NOT `'skip'` (not a recognized value;
    //     `lib/wrap-steps/pr-check.js`'s `VALID_HANDLINGS` is only
    //     `{merge, defer, ignore}`, and an unrecognized string BLOCKS the
    //     whole wrap instead of skipping it). `'defer'` records a decision
    //     for any session-scoped open PR without merging or blocking.
    //   - `bumpLevel: 'none'` — not a real bump level either
    //     (`lib/wrap-steps/version-bump.js`'s `BUMP_LEVELS` is only
    //     `{patch, minor, major}`), but an out-of-set override makes that
    //     step report `skipped` rather than falling back to its own
    //     heuristic — exactly what a mid-switch wrap wants.
    const triggerWrap = deps.triggerWrap || ((name, wopts) => sessions.triggerWrap(name, wopts));
    const wrapRes = await triggerWrap(project.name, {
      keepSessionRunning: false, skipTests: true, prHandling: 'defer', bumpLevel: 'none'
    });
    if (!wrapRes || wrapRes.ok !== true) {
      _rollbackContinuityArtifacts(project, 'model-switch-handoff.json', continuitySnapshot, deps);
      _rollbackProjectConfig(project, configSnapshot, deps);
      return {
        ok: false, status: 500, code: 'WRAP_FAILED',
        error: (wrapRes && wrapRes.error) || 'governed wrap failed'
      };
    }
    // `wrapRes.ok` is the PIPELINE's verdict; `lifecycleCompleted` is the
    // SESSION's (PRR-A Round 5 BLOCKING 2, #2598 — `lib/sessions.js`'s own
    // `triggerWrap` doc comment says the two can disagree: "a pipeline that
    // succeeds against a session someone killed mid-wrap writes nothing").
    // `wrapRes.sessionId` is captured at the wrap's CLAIM time, never
    // re-checked against who is active now — binding it back to the
    // session THIS switch started with is what rules out a kill/relaunch
    // landing on some other session that took over mid-wrap.
    if (wrapRes.lifecycleCompleted !== true || String(wrapRes.sessionId) !== String(session.id)) {
      _rollbackContinuityArtifacts(project, 'model-switch-handoff.json', continuitySnapshot, deps);
      _rollbackProjectConfig(project, configSnapshot, deps);
      return {
        ok: false, status: 409, code: 'SESSION_SUPERSEDED',
        error: `"${sessionName}"'s session was superseded during the governed wrap (lifecycleCompleted: ${wrapRes.lifecycleCompleted}, wrap sessionId: ${wrapRes.sessionId}, expected: ${session.id}) — refusing to kill or relaunch a session this switch did not start.`
      };
    }

    const killSession = deps.killSession || ((name, reason, source) => sessions.killSession(name, reason, source));
    const launchSession = deps.launchSession || ((name, launchOpts) => sessions.launchSession(name, launchOpts));
    // `keepSessionRunning: false` above should already have ended the
    // session as part of the wrap — checked rather than assumed, because a
    // lightweight test double stubbing `triggerWrap` without ending the
    // session must not leave two sessions running after `launchSession`.
    // Checked ONCE, here, rather than inside `refreshSession`'s own
    // closure: if a DIFFERENT session is now active (one that replaced
    // this one after the wrap bound itself to the right id above, but
    // before this read), that is still a supersession this must refuse,
    // never kill the replacement or launch a third.
    const activeAfterWrap = getActiveSession();
    if (activeAfterWrap && String(activeAfterWrap.id) !== String(session.id)) {
      _rollbackContinuityArtifacts(project, 'model-switch-handoff.json', continuitySnapshot, deps);
      _rollbackProjectConfig(project, configSnapshot, deps);
      return {
        ok: false, status: 409, code: 'SESSION_SUPERSEDED',
        error: `"${sessionName}" now has a different active session (${activeAfterWrap.id}) than the one this switch started with (${session.id}) — refusing to kill it or launch a third.`
      };
    }
    const refreshSession = deps.refreshSession || ((p) => {
      if (activeAfterWrap) {
        const killRes = killSession(p.name, 'governed model switch (#2598)', store.SESSION_STOP_SOURCES.MODEL_SWITCH);
        if (killRes && killRes.error) return { ok: false, code: 'KILL_FAILED', error: killRes.error };
      }
      const launchRes = launchSession(p.name, { engineOverride: opts.engine, continuityMode: 'continue' });
      if (launchRes && launchRes.error) return { ok: false, code: 'LAUNCH_FAILED', error: launchRes.error };
      return { ok: true };
    });
    const refreshResult = refreshSession(project, session);
    if (refreshResult && refreshResult.ok === false) {
      _rollbackContinuityArtifacts(project, 'model-switch-handoff.json', continuitySnapshot, deps);
      _rollbackProjectConfig(project, configSnapshot, deps);
      return {
        ok: false, status: 500, code: refreshResult.code,
        error: `"${sessionName}"'s config was updated, but the relaunch failed: ${refreshResult.error}`
      };
    }
    // #3216 (Pillar 3 — PRR-A R1 finding 1): verify the SUCCESSOR session
    // row `launchSession` just created actually carries `opts.engine` as
    // its own `engine_id`, and converge it if not. `launchSession` sets
    // this correctly in the ordinary case (it was launched with
    // `engineOverride: opts.engine` above), so this is normally a no-op —
    // the check exists for the same reason the same-provider branch's own
    // convergence does: a later write to the row can still race or fail
    // independently of the launch that created it.
    const successor = getActiveSession();
    if (successor && successor.engineId !== opts.engine) {
      updateSessionEngine(successor.id, opts.engine);
    }
    return {
      ok: true,
      mode: 'boundary',
      sameProvider,
      appliedEngine: opts.engine,
      appliedModel: opts.model,
      appliedEffort: opts.effort || null,
      // #3507: null on a same-engine switch, or when nothing non-default was configured.
      launchModeWarning: configSnapshot.launchModeWarning || null
    };
  }

  // #3216 (Pillar 3): converge the live session row's own `engine_id` too,
  // on the rare chance it ever differs from `opts.engine` here — in the
  // ordinary case this is a no-op, since `sameProvider` above was computed
  // FROM `session.engineId`, so `session.engineId === opts.engine` already
  // holds whenever this branch is reached by a real drift scenario.
  // `updateSessionEngine` is defined once, above, and shared with the
  // cross-provider branch's own successor-session convergence.
  if (session.engineId !== opts.engine) {
    updateSessionEngine(session.id, opts.engine);
  }

  // Same-provider: a LIVE switch, through the same engine-agnostic
  // control/verify loop #2188 built for exactly this question — "is the
  // profile actually running the one that was asked for" — under the SAME
  // `session:<id>` resource-id convention the launch path's own post-launch
  // verification uses.
  const resourceId = `session:${session.id}`;
  const setDesiredProfile = deps.setDesiredProfile || ((id, profile) => profileReconciler.setDesiredProfile(id, profile));
  const recordCheckpoint = deps.recordCheckpoint || ((id, receipt) => profileReconciler.recordCheckpoint(id, receipt));
  const reconcile = deps.reconcile || ((id, tmuxSession, rdeps) => profileReconciler.reconcile(id, tmuxSession, rdeps));
  setDesiredProfile(resourceId, { engine: opts.engine, model: opts.model, effort: opts.effort || null });
  recordCheckpoint(resourceId, { safeToClear: true, generation: session.id });
  // `projectPath` + `startedAtMs` are required, not optional: the Claude
  // adapter's `observeActiveProfile` reads the engine's own out-of-band
  // transcript (never pane text) and fails CLOSED — returns null, which can
  // never match a desired profile — unless both are given (PRR-A finding,
  // `lib/profile-reconciler.js#_readClaudeActiveModel`'s own doc comment).
  // Omitting them, as an earlier version of this call did, meant this path
  // could never reach `verified` in production.
  //
  // `startedAtMs` is `session.startedAt` (the session's launch time), NOT
  // this switch's own start instant — tried the latter (PRR-A Round 3
  // BLOCKING 1's suggested fix) and it breaks every real same-provider
  // switch: `_readClaudeActiveModel` requires the transcript file's OWN
  // FIRST line, not merely some line, to be `>= startedAtMs` — a check
  // whose whole point (distinguishing a leftover file from THIS launch's
  // own) only works against a brand-new file born at launch. An already-
  // running session's file always has history from before any later
  // switch, so that check would permanently disqualify the file and
  // `observeActiveProfile` would return null forever, failing every
  // in-place switch with STILL_MISMATCHED (confirmed by running the fix
  // against the real, non-stubbed reconciler — see
  // test/model-switch.test.js's "actually sends /clear + /model" test).
  //
  // `requireClear: true` (PRR-A Round 4, #2598) is the actual fix for the
  // staleness race Round 3 named (two rapid switches with no conversation
  // turn between them can let a pre-switch model match by coincidence): it
  // tells `reconcile` to never trust the pre-control observation, so
  // `/clear` always runs, and the post-clear re-observation is scoped to
  // evidence written at or after the instant `/clear` actually applied
  // (`lib/profile-reconciler.js`'s own `minRecordTimestampMs` support,
  // added for exactly this call site — now in this car's file scope per
  // Charter A488 v1.8).
  const reconciled = await reconcile(resourceId, session.tmuxSession, {
    // `claudeHome`/`tmux`/`now`/the post-control poll seams forwarded
    // as-is from this module's own `deps`: a test that wants the REAL
    // (non-stubbed) `reconcile` to read a fake transcript directory, send
    // keys through a fake tmux, control the clock `clearAppliedAtMs` is
    // captured from, or drive the bounded post-control poll without real
    // wall-clock delay, overrides them the same way it overrides every
    // other seam here — nothing about this call invents a second deps
    // surface for them.
    claudeHome: deps.claudeHome,
    tmux: deps.tmux,
    now: deps.now,
    sleep: deps.sleep,
    // This call site's own real default (`reconcile`'s own default is `1`
    // — no retry — since most of ITS callers never had this race): a live
    // switch needs the retry budget because `/clear` + `/model` return
    // before the CLI flushes, and a clean boundary runs no new work turn
    // at all to naturally produce fresh evidence.
    postControlPollAttempts: deps.postControlPollAttempts !== undefined ? deps.postControlPollAttempts : 20,
    postControlPollMs: deps.postControlPollMs !== undefined ? deps.postControlPollMs : 50,
    currentGeneration: session.id,
    projectPath: project.path,
    startedAtMs: profileReconciler.parseLaunchTimestampMs(session.startedAt),
    requireClear: true
  });
  if (!reconciled.ok) {
    _rollbackProjectConfig(project, configSnapshot, deps);
    return {
      ok: false, status: 500, code: 'RECONCILE_FAILED',
      error: `"${sessionName}"'s config was updated, but the live session could not be confirmed on the new profile: ${reconciled.reason}`
    };
  }

  return {
    ok: true,
    mode: 'boundary',
    sameProvider,
    appliedEngine: opts.engine,
    appliedModel: opts.model,
    appliedEffort: opts.effort || null,
    // #3507: null on a same-engine switch, or when nothing non-default was configured.
    launchModeWarning: configSnapshot.launchModeWarning || null
  };
}

/**
 * Whether a coordinator/decider's silence warrants a 1-click Operator
 * escalation: it has gone unresponsive past its own timeout AND is already
 * reporting degraded, not merely slow.
 * @param {object} status
 * @param {string} status.deciderName - e.g. `'TC-Lane-PM'`.
 * @param {string} status.deciderRole - `'PM'` or `'Architect'`.
 * @param {number} status.lastDeliveryAt - Epoch ms of the last delivery that reached it.
 * @param {number} status.timeoutMs - How long a silence may run before it counts.
 * @param {('degraded'|'healthy'|'unknown')} status.health - Its own last reported health.
 * @param {object} [deps] - Seam: `now`.
 * @returns {{shouldEscalate: boolean, payload: ({kind: string, text: string, receipts: Array}|null)}}
 */
function checkDeciderOutageEscalation(status, deps = {}) {
  const now = (deps.now || Date.now)();
  const silentMs = now - status.lastDeliveryAt;
  const timedOut = silentMs > status.timeoutMs;
  const degraded = status.health === 'degraded';
  if (!timedOut || !degraded) return { shouldEscalate: false, payload: null };
  return {
    shouldEscalate: true,
    payload: {
      kind: 'operator-action-required',
      text: `${status.deciderRole} ${status.deciderName} has been silent for ${Math.round(silentMs / 60000)}m past its ${Math.round(status.timeoutMs / 60000)}m timeout and is reporting degraded health. Confirm an outage takeover (governed model/engine switch, #2598) or failover to a standing backup decider.`,
      receipts: []
    }
  };
}

/**
 * Self-heal a live session whose pane is showing a model-sunset/retirement
 * failure signature (#3440 PRR-A/PRR-B R-Gate BLOCKING 3) —
 * `lib/activity-observer.js`'s `modelRetirementSuspected` signal, which
 * that module only RECORDS, never consumes on its own; this is the
 * consumer. Resolves a replacement for the project's currently configured
 * model (the engine's own `migrations` entry when that exact model is
 * retired there, else the `'minimum'` seat-tier `defaults` fallback),
 * confirms the replacement against the LIVE roster (never switches to an
 * id the installed CLI does not actually offer right now), and drives a
 * REAL remap-and-relaunch through {@link switchSessionModel} — never a
 * cosmetic status flip.
 *
 * Always passes `forceRelaunch: true` (#3440 PRR-A R3 BLOCKING 1,
 * superseding an earlier version of this function that requested an
 * explicit `effort: 'low'` and relied on the SAME-PROVIDER live-switch
 * path): Codex, Grok, Aider and Antigravity's own registered adapters are
 * ALL observation-only (`lib/profile-reconciler.js`'s `supports()` is
 * `false` for every one of them — no `issueModel`/`issueEffortMode` is
 * ever real for these engines), so a same-provider live switch against any
 * of them could never actually confirm `/clear` ran and would always fail
 * `RECONCILE_FAILED` — this function has no reliable way to know in
 * advance which engine a given retirement signal belongs to, and a full
 * governed relaunch (persist + continuity + wrap + kill + relaunch) is
 * correct and verifiable for every engine, not only the observation-only
 * ones, so it is unconditional rather than a per-engine capability branch.
 * No effort override is requested for the same reason a genuine
 * cross-provider switch never carries one through: nothing on a relaunch
 * path can verify an effort override reached the new process.
 *
 * There is no project-level "this is an Admin utility seat" distinction in
 * this codebase to gate this on (`lib/master.js`'s own `ADMIN_FLEET_
 * UTILITY_SEATS` — Antigravity's `admin-agy` entry included — is
 * explicitly `wired: false`, inert until a follow-up car gives it a real
 * session: see that file's own section comment), so this works the same
 * way for ANY live project session, which is the real, usable "/model
 * switch and remap-and-relaunch recovery for... projects" #3440 asks for
 * even though the Admin-seat half of that sentence has nothing to wire
 * into yet (tracked at #3467, milestone v6.8.3).
 * @param {string} sessionName - The project name whose session may need recovery.
 * @param {object} deps - `observer` (required — see {@link switchSessionModel}'s
 *   own doc comment), plus everything `switchSessionModel`/`checkSelectionAsync`
 *   take (`getEngineProfile`, `loadProjectConfig`, `runAgyModels`, etc.).
 * @returns {Promise<{ok: true, from: (string|null), to: string, retiredOn: (string|null), mode: string}
 *   |{ok: false, status: number, code: string, error: string}>}
 */
async function attemptModelRetirementRecovery(sessionName, deps = {}) {
  _need(deps.observer && typeof deps.observer.get === 'function', 'observer with a get(sessionId) method is required');
  const resolved = (deps.resolve || _resolve)(sessionName);
  if (!resolved || !resolved.session) {
    return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: `No live session for project "${sessionName}"` };
  }
  const { project, session } = resolved;
  const signal = deps.observer.get(session.id);
  if (!signal || signal.modelRetirementSuspected !== true) {
    return { ok: false, status: 409, code: 'NO_RETIREMENT_SIGNAL', error: 'No model-retirement failure has been observed for this session.' };
  }
  const getEngineProfile = deps.getEngineProfile || ((id) => store.engines.get(id));
  let engineProfile;
  try {
    engineProfile = getEngineProfile(project.engineId);
  } catch {
    engineProfile = null;
  }
  if (!engineProfile) {
    return { ok: false, status: 404, code: 'ENGINE_UNKNOWN', error: `"${project.engineId}" is not an installed engine` };
  }
  const loadProjectConfig = deps.loadProjectConfig || ((p) => store.projectConfig.load(p));
  let projConfig;
  try {
    projConfig = loadProjectConfig(project.path);
  } catch {
    projConfig = null;
  }
  const currentModel = projConfig && typeof projConfig.model === 'string' && projConfig.model.trim() ? projConfig.model : null;

  let replaceWith = null;
  let retiredOn = null;
  if (currentModel) {
    const migration = engineModels.resolveModelMigration(engineProfile, currentModel);
    if (migration.retired) {
      replaceWith = migration.replaceWith;
      retiredOn = migration.retiredOn;
    }
  }
  if (!replaceWith) {
    replaceWith = engineModels.defaultModelFor(engineProfile, 'minimum');
  }
  if (!replaceWith) {
    return { ok: false, status: 422, code: 'NO_REPLACEMENT_AVAILABLE', error: `No replacement model is known for engine "${project.engineId}"` };
  }

  const check = await engineModels.checkSelectionAsync(engineProfile, replaceWith, { ...deps, recentList: true });
  if (!check.ok) {
    return { ok: false, status: 422, code: 'REPLACEMENT_UNCONFIRMED', error: `Replacement model "${replaceWith}" could not be confirmed: ${check.reason}` };
  }

  // The replacement is what the profile names, not somebody's choice (#4265).
  const result = await switchSessionModel(sessionName, {
    engine: project.engineId, model: replaceWith, mode: 'boundary', forceRelaunch: true,
    reason: `model-retirement self-heal: "${currentModel || '(none)'}" -> "${replaceWith}"${retiredOn ? ` (retired ${retiredOn})` : ''}`
  }, { ...deps, newChoice: false, recentList: true });
  if (!result.ok) return result;
  return { ok: true, from: currentModel, to: replaceWith, retiredOn, mode: result.mode };
}

module.exports = {
  validateSwitchTarget,
  switchSessionModel,
  assessTakeoverEligibility,
  gatherTakeoverEvidence,
  _notReadyOnset,
  TAKEOVER_STARTUP_NOT_READY_MS,
  TAKEOVER_RECEIPT_STALE_MS,
  TAKEOVER_OBSERVATION_FRESH_MS,
  TAKEOVER_IDLE_MS,
  attemptModelRetirementRecovery,
  checkDeciderOutageEscalation
};
