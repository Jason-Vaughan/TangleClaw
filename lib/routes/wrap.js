'use strict';

/**
 * The `/api/sessions/:project/wrap/*` route family — start, cancel, status,
 * the live run stream, the handback and its stream, the PR-status probe and
 * manual completion — with the two payload shapers the stream's `run-done`
 * frame and `GET /wrap/status` share (`_wrapResultPayload`,
 * `_wrapStreamFrame`), moved out of `server.js` unchanged (#2248).
 *
 * `register(deps)` registers the routes through the shared kernel, in the order
 * they held in `server.js`; the entry point calls it at the position the routes
 * held, so the route table reads as before. Three gate helpers the handlers
 * call still live in `server.js` — the durable HOLD/STOP gate
 * (`controlRefused`, `controlJobSubject`) and the coordinator epoch gate
 * (`coordinatorGateRefused`) — so they arrive as `deps` rather than through a
 * require of the entry point, which would be a cycle. When the areas that own
 * them have modules of their own, this one requires them from there and
 * `register` takes nothing.
 *
 * @module lib/routes/wrap
 */

const { createLogger } = require('../logger');
const store = require('../store');
const projects = require('../projects');
const sessions = require('../sessions');
const projectConfig = require('../project-config');
const wrapHandback = require('../wrap-handback');
const wrapRunRegistry = require('../wrap-run-registry');
const governedWrap = require('../governed-wrap');
const sharedDocsAccess = require('../shared-docs-access');
const exec = require('../exec');
const docsParityGate = require('../docs-parity-gate');
const wrapPrStatus = require('../wrap-pr-status');
const { WRAP_STREAM_EVENTS } = require('../../public/wrap-stream-events');
const { route, jsonResponse, errorResponse, reqUrl, parseQuery, MESSAGE_BODY_LIMIT_BYTES } = require('./_kernel');
const { _requireSessionLifecycleCaller } = require('./_callers');
const sessionHierarchy = require('../session-hierarchy');

// The logger keeps the entry point's name so every log line this family writes
// reads exactly as it did before the move.
const log = createLogger('server');

/**
 * Shape a finished run's outcome (a `sessions.triggerWrap`-shaped result) into
 * the payload a client renders. Shared by the stream's `run-done` frame and
 * `GET /wrap/status`, so a page following the stream and a page that reloaded
 * and asked for the status render the same report — the two can't drift.
 *
 * @param {string} projectName - Route-level project name
 * @param {object} result - The run's recorded outcome
 * @returns {object} Result payload, with `sessionOutcome` (`ended`|`kept`|null)
 */
function _wrapResultPayload(projectName, result) {
  const payload = {
    ok: result.ok,
    // #185 — the run's stream handle; absent (not null) on the pre-pipeline
    // failures that never claimed a run, so the shape of those is unchanged.
    ...(typeof result.runId === 'string' ? { runId: result.runId } : {}),
    sessionId: result.sessionId,
    project: projectName,
    // NOT the `sessions.status` column — there is no such value there, and this
    // never read it. It reports the pipeline this call just started, which is
    // what `lib/wrap-run-registry.js` knows. A sweep that retires the persisted
    // session status must leave this alone (#1034).
    // #1707 — `cancelled` is its own word: an operator stopped the run and
    // nothing failed, so it must not read as a block to Retry or Skip.
    status: result.ok ? 'wrapping' : (result.outcome === 'cancelled' ? 'cancelled' : 'blocked'),
    ...(result.outcome === 'cancelled' ? { outcome: 'cancelled' } : {}),
    wrapCommand: result.wrapCommand,
    wrapSteps: result.wrapSteps,
    captureFields: result.captureFields,
    // #1558 — what the run did to the session, for the drawer's banner:
    // `ended` when it recorded the wrap and ended the session, `kept` when the
    // operator asked to keep it running, null when the run did not finish or
    // the session had already ended some other way (killed mid-wrap). A plain
    // boolean would call a killed session "still running".
    sessionOutcome: result.lifecycleCompleted === true ? 'ended' : (result.sessionKept === true ? 'kept' : null)
  };
  // #1675 — whether this run's handoff was published, and which one. Absent on
  // the pre-pipeline failures that never reached the finalizer, so their shape
  // is unchanged; a finished run always carries it.
  if (result.handoffPublication) payload.handoffPublication = result.handoffPublication;
  if (result.pipelineResult) payload.pipelineResult = result.pipelineResult;
  if (!result.ok && result.error) payload.error = result.error;
  return payload;
}

/**
 * Frame one wrap-run event as a Server-Sent Events message (#185): the
 * registry `seq` as the `id:` (what a reconnecting `EventSource` echoes back
 * as `Last-Event-ID`), the event `type` as the `event:` name, and the rest as
 * one JSON `data:` line. JSON never contains a raw newline, so a single
 * `data:` line is always a complete frame. A `run-done` event's raw result
 * is shaped through `_wrapResultPayload` — the same shaping the POST and
 * `GET /wrap/status` apply — so a client can render the stream's terminal
 * event exactly as it would render either of them. Every frame also carries
 * `sentAt`, the server time it was written.
 *
 * @param {string} projectName - Route-level project name (for the payload shape)
 * @param {{seq: number, type: string}} event - Registry event
 * @returns {string} The wire frame, terminated by the blank line SSE requires
 */
function _wrapStreamFrame(projectName, event) {
  const { seq, type, ...rest } = event;
  // `sentAt` is when this frame was written, so the page can measure its clock
  // against the server's even from a replay, whose `at` is minutes old.
  const sentAt = Date.now();
  const data = type === WRAP_STREAM_EVENTS.RUN_DONE
    ? { ...rest, sentAt, result: rest.result ? _wrapResultPayload(projectName, rest.result) : null }
    : { ...rest, sentAt };
  return `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Test seam: the `gh` runner {@link _readPrFilesAndBody} calls, swappable
 * the same way `lib/wrap-pr-status.js`'s own `_internal.exec` is — so a
 * route test never needs a real `gh` call (or network reach) to exercise
 * the docs-parity probe this route also runs, on top of the PR-outcome
 * probe `wrap-pr-status.js` already seams for the same reason.
 */
const _internal = { execGh: (args, options) => exec.execFileArgs('gh', args, options) };

/**
 * The changed files and body text of a merged/open PR, for
 * `lib/docs-parity-gate.js#evaluate` (#2886). A small, local reader rather
 * than reusing `scripts/docs-parity-gate.js#readFromGh` (which fetches the
 * same two things): that CLI's own `gh api repos/{owner}/{repo}/...` calls
 * run with no `cwd`, correct for a one-shot process launched inside the
 * target checkout (CI), wrong here where this server's own cwd is
 * TangleClaw's — the caller could be wrapping any one of several managed
 * projects. `gh pr view <ref> --json files,body` sidesteps the owner/repo
 * question entirely when `ref` is a full URL (true for every wrap PR this
 * route ever sees — `isValidPrRef` admits a number too, for which `cwd`
 * still resolves it against the right repo, same as `wrap-pr-status.js`'s
 * own `gh pr view` call just above this route uses it for).
 * @param {string} cwd - The project's own repo path.
 * @param {string} prRef - A `github.com` PR URL or number.
 * @returns {Promise<{files: string[], body: string}|null>} Null on anything unreadable.
 */
async function _readPrFilesAndBody(cwd, prRef) {
  let res;
  try {
    res = await _internal.execGh(['pr', 'view', prRef, '--json', 'files,body'], {
      cwd, timeoutMs: 15000, maxBufferBytes: 8 * 1024 * 1024
    });
  } catch (err) {
    log.warn('could not read PR files/body for docs-parity', { prRef, reason: err.message });
    return null;
  }
  if (res.exitCode !== 0) {
    log.warn('could not read PR files/body for docs-parity', { prRef, reason: exec.describeFailure(res, 'gh pr view') });
    return null;
  }
  try {
    const data = JSON.parse(res.stdout);
    const files = Array.isArray(data.files)
      ? data.files.map((f) => f && f.path).filter((p) => typeof p === 'string')
      : [];
    return { files, body: typeof data.body === 'string' ? data.body : '' };
  } catch (err) {
    log.warn('could not parse PR files/body for docs-parity', { prRef, reason: err.message });
    return null;
  }
}

/**
 * Register the wrap routes on the shared route table.
 * @param {object} deps - The gate helpers still resident in `server.js`.
 * @param {(res: object, args: {surface: string, subject: object}) => boolean} deps.controlRefused -
 *   Ask the durable HOLD/STOP gate before a governed mutation; true when refused and answered.
 * @param {(projectName: string) => object|null} deps.controlJobSubject -
 *   The job subject for a project named in a route, or null when it does not exist.
 * @param {(req: object, res: object, projectId: number|null, action: string, extra?: object) => boolean} deps.coordinatorGateRefused -
 *   Apply the coordinator epoch gate to a coordinator-authority mutation; true when refused.
 * @returns {void}
 */
function register(deps) {
  const { controlRefused, controlJobSubject, coordinatorGateRefused } = deps;

  // POST /api/sessions/:project/wrap — Start the wrap pipeline
  // Body: { password?, options? } — `options` carries the per-wrap user choices
  // the wrap modal and the drawer collected (`{skipTests, prHandling, keepSessionRunning, …}`),
  // plus `auto` (#3282): true asks the pipeline for its one-click intelligent-defaults mode
  // (`lib/wrap-steps/session-files.js#_autoLeaveEnabled`) rather than re-deriving it from
  // `keepSessionRunning` alone — `tc wrap`'s own `--auto-mode` flag (CLI parity) and a
  // delegate's own fleet-wrap orchestration (V6-022) both set it explicitly. It changes only the
  // routine dirty-at-launch-foreign-path choice; a secret match or the TangleClaw-state untrack
  // offer still blocks exactly as it does for a manual wrap, through the same caller gate above.
  // A finished run ends the session unless `keepSessionRunning` is true (#1558).
  //
  // Answers 202 the moment the run is claimed, with its `runId`; the pipeline runs
  // on and its outcome is read from the stream (`run-done`) or `GET /wrap/status`.
  // It used to hold the request open for the whole pipeline, which left a browser
  // with no handle on the run it had just started: a Retry could not attach to the
  // new run's progress, and the drawer sat on the previous run's red report until
  // the retry's response finally came back. Every refusal below is still
  // synchronous and claims nothing.
  /**
   * Whether `req`'s verified caller may perform `opts.action` against
   * `opts.targetProject` either through a standing #1578 session-hierarchy
   * delegation (checked FIRST, and silently -- it writes nothing on
   * refusal) or through the existing `_requireSessionLifecycleCaller` gate
   * (operator / Master / #2824 delegated coordinator / the project acting
   * on itself). The two are additive: a hierarchy grant never narrows what
   * `_requireSessionLifecycleCaller` already allows, and a hierarchy
   * refusal falls straight through to it unchanged.
   * @param {object} req
   * @param {object} res - Written only on eventual refusal (by the fallback gate).
   * @param {{action: string, targetProject: object|null, allowOwnProject?: boolean, body?: object}} opts
   * @returns {{allowed: true, caller: object}|null}
   */
  function _hierarchyOrLifecycleCaller(req, res, opts) {
    const access = sharedDocsAccess.resolveAccess(req);
    if (sessionHierarchy.canSuperiorExecute(opts.targetProject, access, opts.action)) {
      return { allowed: true, caller: access };
    }
    return _requireSessionLifecycleCaller(req, res, opts);
  }

  route('POST', '/api/sessions/:project/wrap', async (_req, res, params, body) => {
    // #2032: starting a wrap publishes a handoff and finalizes the session — a
    // coordinator-authority action the rotation epoch binds.
    const wrapProject = store.projects.getByName(params.project);
    if (wrapProject && coordinatorGateRefused(_req, res, wrapProject.id, 'wrap')) return;
    // #2129: the operator, the Project Master, or the project's own verified
    // session (wrapping only itself) may start a wrap -- or (#1578) a
    // session a standing hierarchy config names as this project's superior,
    // with `wrap` delegated.
    if (!_hierarchyOrLifecycleCaller(_req, res, { action: 'wrap', targetProject: wrapProject, allowOwnProject: true, body })) {
      return;
    }
    // Operator kill switch (incident 2026-07-16: wrap content steps re-fired
    // repeatedly into the session). Checked before anything else — while set,
    // no wrap can start regardless of caller. Re-enable via
    // PATCH /api/config {"wrapDisabled": false}.
    if (store.config.load().wrapDisabled === true) {
      return errorResponse(res, 503,
        'Session wrap is temporarily disabled by the operator (wrapDisabled). ' +
        'Re-enable via PATCH /api/config {"wrapDisabled": false}.',
        'WRAP_DISABLED');
    }
    const passwordCheck = projects.checkDeletePassword(body ? body.password : undefined);
    if (!passwordCheck.allowed) {
      return errorResponse(res, 403, passwordCheck.error, 'FORBIDDEN');
    }
    // #1861 — a held or stopped lane does not start a wrap. The run itself asks
    // again at every step boundary, against the assignment it was admitted under.
    const wrapSubject = controlJobSubject(params.project);
    if (wrapSubject && controlRefused(res, { surface: 'wrap-start', subject: wrapSubject })) return;

    const options = body && typeof body.options === 'object' && body.options !== null ? body.options : undefined;
    // #3282 Arc R-Gate — a present, non-boolean options.auto (e.g. the string
    // "true") must never silently read as auto: false downstream
    // (lib/wrap-steps/session-files.js#_autoLeaveEnabled's `opts.auto === true`
    // check already treats anything but the literal boolean as "not auto", so
    // without this the caller gets a manual-semantics wrap with no error at
    // all). Refused here, before any run is claimed -- the same boolean
    // contract governed-wrap's own `_optionValueProblem` already enforces for
    // a decision's `options.auto`, now held at this entry point too.
    if (options && options.auto !== undefined && typeof options.auto !== 'boolean') {
      return errorResponse(res, 400, 'options.auto must be true or false.', 'BAD_REQUEST');
    }
    const started = sessions.startWrap(params.project, options);
    if (!started.ok) {
      // #583 — server-side single-flight: a wrap pipeline is already running
      // for this project. 409 (not 500) so the frontend follows the running run
      // instead of re-triggering it; its `runId` rides along so it can.
      if (started.code === 'WRAP_IN_PROGRESS') {
        // #1805 — `wrapRun.stale` names the one case a stale run still
        // refuses: it had already passed its own cancel boundary (may be
        // committing, branching or pushing) when it went stale, so the
        // registry will not take the slot over — no request can make two
        // concurrent git mutations safe. There is no retry option for this
        // one; the slot frees itself when that pipeline finally finishes, or
        // the server restarts. A stale run that had NOT yet reached its
        // boundary is taken over automatically — `started.wrapRun` never
        // names one of those, because `begin` only refuses the kind it can't
        // safely take.
        return errorResponse(res, 409, started.error, 'WRAP_IN_PROGRESS',
          started.wrapRun && typeof started.wrapRun.runId === 'string'
            ? { runId: started.wrapRun.runId, stale: started.wrapRun.stale === true }
            : undefined);
      }
      // #1540: the stranded-wrap soft block. Nothing was claimed; the client shows
      // the items and may resend with `options.proceedPastStranded`.
      if (started.code === 'STRANDED_WRAPS') {
        return errorResponse(res, 409, started.error, 'STRANDED_WRAPS', { items: started.items });
      }
      if (started.code === 'BAD_REQUEST') {
        return errorResponse(res, 400, started.error, 'BAD_REQUEST');
      }
      // #1708: the project's keep-running setting is unreadable or not a boolean,
      // and the request did not decide. Nothing was claimed; fixing the setting,
      // or sending options.keepSessionRunning, starts the wrap.
      if (started.code === 'WRAP_KEEP_SETTING_INVALID') {
        return errorResponse(res, 409, started.error, 'WRAP_KEEP_SETTING_INVALID');
      }
      return errorResponse(res, 404, started.error, 'NOT_FOUND');
    }

    const project = encodeURIComponent(params.project);
    jsonResponse(res, 202, {
      ok: true,
      runId: started.runId,
      sessionId: started.sessionId,
      project: params.project,
      // Names the pipeline this call just started, sourced from
      // `lib/wrap-run-registry.js` — NOT the `sessions.status` column, which has
      // no such value (#1034).
      status: 'wrapping',
      // #1540: why the stranded-wrap check was skipped, or null when it ran.
      strandedUnchecked: started.strandedUnchecked || null,
      // #1708 — whether this run will end the session, and why: the request, the
      // project's `wrapKeepSessionRunning`, or the default. Stated before any step
      // moves, so a caller that did not choose can see what was chosen for it.
      sessionOutcomePlanned: started.sessionOutcomePlanned,
      keepSource: started.keepSource,
      // #3282 — whether this run was started with the one-click intelligent-
      // defaults mode (`lib/wrap-steps/session-files.js#_autoLeaveEnabled`
      // treats this exactly like `keepSessionRunning` for auto-leaving
      // dirty-at-launch foreign paths; it changes nothing else). Read back
      // from the request's own options, not re-derived, so a caller that did
      // not ask for it never sees it reported true.
      auto: options && options.auto === true,
      statusUrl: `/api/sessions/${project}/wrap/status`,
      // #1707 — where to stop this run, while it is still before its commit step.
      cancelUrl: `/api/sessions/${project}/wrap/cancel`,
      streamUrl: `/api/sessions/${project}/wrap/stream/${encodeURIComponent(started.runId)}`
    });
  }, { gatedAction: 'wrap' });

  // POST /api/sessions/:project/wrap/cancel — stop a running wrap at its next
  // step boundary (#1707). Body `{ runId }`: required, so a cancel lands only on
  // the run the caller is watching. Honoured only before the run's commit step;
  // after that the run may already have branched, committed, pushed or opened a
  // PR, and it is refused rather than left half-done. The running step always
  // finishes. Gated exactly as starting a wrap is. Not behind `wrapDisabled`:
  // that switch exists to stop wraps, and must never stop someone stopping one.
  route('POST', '/api/sessions/:project/wrap/cancel', async (_req, res, params, body) => {
    // #2129: same lifecycle-caller rule as starting a wrap.
    const cancelProject = store.projects.getByName(params.project);
    if (!_requireSessionLifecycleCaller(_req, res, { action: 'wrap', targetProject: cancelProject, allowOwnProject: true, body })) {
      return;
    }
    const passwordCheck = projects.checkDeletePassword(body ? body.password : undefined);
    if (!passwordCheck.allowed) {
      return errorResponse(res, 403, passwordCheck.error, 'FORBIDDEN');
    }
    const runId = body && typeof body.runId === 'string' ? body.runId : '';
    if (!runId) return errorResponse(res, 400, 'runId is required: the run you mean to cancel', 'BAD_REQUEST');
    const answer = sessions.cancelWrap(params.project, runId);
    if (answer.ok) {
      return jsonResponse(res, 202, {
        ok: true,
        project: params.project,
        runId: answer.runId,
        cancelRequested: true,
        // The first step that has not started, or null when the running step is its last.
        willStopBefore: answer.willStopBefore,
        // The step still running: it finishes before the run stops.
        finishingStepId: answer.finishingStepId,
        // What stopping does NOT undo: the steps that ran may have left
        // uncommitted edits or local state. The guarantee is no commit, branch,
        // push, PR or auto-merge.
        note: 'The wrap will make no commit, branch, push, PR or auto-merge. Steps that already ran are not undone: '
          + 'uncommitted edits or local state they wrote may remain.'
      });
    }
    if (answer.code === 'WRAP_NOT_CANCELLABLE') {
      return errorResponse(res, 409, answer.error, 'WRAP_NOT_CANCELLABLE', { currentStepId: answer.currentStepId });
    }
    return errorResponse(res, 404, answer.error, answer.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'WRAP_RUN_NOT_FOUND');
  });

  // POST /api/sessions/:project/wrap/set-aside — keep working without a wrap
  // (#4312). Body `{ runId }`: the stopped run the caller is looking at. It ends
  // the "wrap blocked" mark on every device and changes nothing else: no commit,
  // no deletion, and what the wrap's steps already changed stays. Gated exactly
  // as cancelling a wrap is, and like it not behind `wrapDisabled`.
  route('POST', '/api/sessions/:project/wrap/set-aside', async (_req, res, params, body) => {
    const target = store.projects.getByName(params.project);
    if (!_requireSessionLifecycleCaller(_req, res, { action: 'wrap', targetProject: target, allowOwnProject: true, body })) {
      return;
    }
    const passwordCheck = projects.checkDeletePassword(body ? body.password : undefined);
    if (!passwordCheck.allowed) {
      return errorResponse(res, 403, passwordCheck.error, 'FORBIDDEN');
    }
    const runId = body && typeof body.runId === 'string' ? body.runId : '';
    if (!runId) return errorResponse(res, 400, 'runId is required: the stopped wrap you mean', 'BAD_REQUEST');
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const answer = wrapRunRegistry.setAside(target.name, runId);
    if (answer.ok) {
      log.info('Stopped wrap set aside', { project: target.name, runId });
      return jsonResponse(res, 200, {
        ok: true,
        project: target.name,
        runId,
        note: 'The session goes on without a wrap. Nothing was committed or undone: changes the wrap already made stay in the folder.'
      });
    }
    if (answer.code === 'WRAP_NOT_STOPPED') {
      return errorResponse(res, 409, answer.outcome === null
        ? 'This wrap is still running. Cancel it instead.'
        : 'This wrap has ended and waits for no answer.', 'WRAP_NOT_STOPPED');
    }
    return errorResponse(res, 404, 'This wrap is no longer the last one of this project, so nothing was changed.', 'WRAP_RUN_NOT_FOUND');
  });

  // GET /api/sessions/:project/wrap/status — Wrap-run state (#583). Lets any
  // client (a reloaded page, another device, a page whose stream dropped)
  // follow a run: `running` + `currentStepId` while the pipeline runs, then the
  // finished run's `result` — the same payload the stream's `run-done` carries.
  // Registry is process-local: after a server restart this honestly reports no
  // run (nothing survived the restart).
  route('GET', '/api/sessions/:project/wrap/status', (_req, res, params) => {
    const status = sessions.getWrapRunStatus(params.project);
    const known = store.projects.getByName(params.project);
    const active = known ? store.sessions.getActive(known.id) : null;
    jsonResponse(res, 200, {
      project: params.project,
      // #185 — the running (or last) run's stream handle, so a client that did
      // not start the run (or lost the 202) can open its stream.
      runId: status.runId,
      running: status.running,
      // #1314 — a run claimed and never settled reports `running: false` with
      // this true. The drawer's reattach decision needs the two apart: a wedged
      // run is not "no run", and telling the operator their wrap died is a claim
      // nobody here can make.
      stale: status.stale,
      sessionId: status.sessionId,
      startedAt: status.startedAt,
      currentStepId: status.currentStepId,
      // When the current step began (server epoch ms) — the Wrap button's elapsed time.
      currentStepStartedAt: status.currentStepStartedAt,
      finishedAt: status.finishedAt,
      result: status.result ? _wrapResultPayload(params.project, status.result) : null,
      // #1492 — the choices this run was started with. A Retry replays them, and a
      // reloaded page has no other copy; a Hold it lost would read as Auto.
      options: status.options,
      // #1708 — the resolved session outcome, from the options `startWrap`
      // recorded; null for a run recorded without them.
      ...projectConfig.plannedSessionOutcome(status.options),
      // #1707 — whether POST /wrap/cancel would still be honoured, and whether
      // one already was.
      cancellable: status.cancellable === true,
      cancelRequested: status.cancelRequested === true,
      // #4312 — how the run ended (`finished`, `cancelled`, `blocked`, `failed`,
      // null while it has not), and whether a stopped one was answered with
      // POST /wrap/set-aside.
      outcome: status.outcome || null,
      setAside: status.setAside === true,
      // The same fact the project list carries as `session.wrapBlocked`: this run
      // stopped, its session is still the active one, and nobody has answered.
      wrapBlocked: wrapRunRegistry.openStop(status, active ? active.id : null),
      // #1816 — a restart cuts the pipeline off with nothing in `running` or
      // `result` to show for it; these three say the run was interrupted
      // rather than never started, where it last reported, and whether it had
      // begun committing. Only ever true while `running` is false and no `run`
      // for this `runId` exists in this process — the registry clears it the
      // moment a fresh wrap begins.
      interrupted: status.interrupted === true,
      interruptedStepId: status.interruptedStepId,
      interruptedCommitStarted: status.interruptedCommitStarted === true,
      interruptedAt: status.interruptedAt,
      // The fix handed back to the session for this run's blocked step, so a
      // reloaded page can show "Fixing…" or "Ready: Retry" without re-sending it.
      handback: wrapHandback.get(params.project, status.runId)
    });
  });

  // GET /api/sessions/:project/wrap/stream/:runId — Live wrap progress (#185),
  // as `text/event-stream`. Replays every event the run has already emitted
  // (so a subscriber arriving at step 6 sees steps 1–5 settle), then streams
  // live ones, and closes on the terminal `run-done`. A run that already
  // finished is replayed in full and closed at once. `Last-Event-ID` (what an
  // `EventSource` sends when it reconnects) resumes after that seq, so a blip
  // mid-wrap does not repaint from scratch. An unknown or foreign `runId` is a
  // 404, not an empty stream — the client falls back to polling /wrap/status.
  //
  // Same read-only surface as /wrap/status: it exposes nothing the status
  // route does not (that route hands out the runId), and it starts nothing,
  // so the wrap POST's password gate is not re-applied here. It sits behind
  // every gate the POST does at the perimeter and in `handleRequest`; in
  // particular it is NOT a Caddy auth-bypass path (test/api-wrap-stream.test.js
  // pins that parity).
  route('GET', '/api/sessions/:project/wrap/stream/:runId', (req, res, params) => {
    const lastEventId = Number.parseInt(req.headers['last-event-id'], 10);
    let open = false;
    // Every path through this route logs, because a stream that never runs is
    // quiet on the page: the client falls back to polling /wrap/status, which
    // still delivers the report, and a maintainer is left nothing to bisect from
    // "live progress never appears". These lines are the only way to tell "it
    // worked" from "it never ran" — nothing else covers the route (only
    // unmatched paths hit the generic log, and only at debug).
    const safeWrite = (text) => {
      if (!open) return;
      try {
        res.write(text);
      } catch (err) { // prawduct:allow prawduct/broad-except -- a dead socket must end this stream, never reach the process-global handler without wrap context
        log.warn('Wrap stream write failed — closing', {
          project: params.project, runId: params.runId, error: err.message
        });
        open = false;
        if (sub) sub.unsubscribe();
        res.end();
      }
    };
    // Frame construction is INSIDE the guard, not an argument to it:
    // `_wrapStreamFrame` JSON-stringifies the event, and on the replay loop below
    // a throw escaping this would run after `writeHead(200)` and attempt a second
    // response. The live path is absorbed by the registry's subscriber try/catch;
    // replay has no such net.
    const write = (event) => {
      if (!open) return;
      let frame;
      try {
        frame = _wrapStreamFrame(params.project, event);
      } catch (err) { // prawduct:allow prawduct/broad-except -- an unserializable event must drop its frame, never the response
        log.warn('Wrap stream frame could not be built — skipping it', {
          project: params.project, runId: params.runId, type: event && event.type, error: err.message
        });
        return;
      }
      safeWrite(frame);
    };
    const end = () => {
      if (open) {
        open = false;
        log.info('Wrap stream closed', { project: params.project, runId: params.runId });
        res.end();
      }
    };
    // A socket that fails mid-write does NOT throw out of `res.write` — Node
    // emits `'error'` on the response asynchronously (`process.nextTick`). With
    // no listener that is an unhandled `'error'` event, which reaches the
    // process-global handler carrying no wrap context at all, and the
    // subscription it left behind goes on feeding a dead socket for the rest of
    // the run. The synchronous `try/catch` in `write` below covers a different
    // and rarer case (a throw on an already-destroyed stream); this covers the
    // one that actually happens.
    // Declared before every closure that reads it: the handlers below were
    // registered above this line, so a synchronous `'error'` emit would have
    // TDZ-thrown inside the listener whose whole job is to keep a failure legible.
    // eslint-disable-next-line prefer-const -- assigned once, after subscribe
    let sub = null;
    res.on('error', (err) => {
      if (!open) return;
      open = false;
      log.warn('Wrap stream socket errored — dropping the subscription', {
        project: params.project, runId: params.runId, error: err.message
      });
      if (sub) sub.unsubscribe();
    });
    sub = sessions.subscribeWrapRun(params.project, params.runId, {
      afterSeq: Number.isFinite(lastEventId) ? lastEventId : 0,
      onEvent: write,
      onEnd: end
    });
    if (!sub.ok) {
      // The documented restart case, and the only refusal this route has. At
      // warn because the client silently falls back — without this line the
      // refusal is invisible on both sides.
      log.warn('Wrap stream refused — no such run for this project', {
        project: params.project, runId: params.runId
      });
      return errorResponse(res, 404,
        `No wrap run "${params.runId}" for "${params.project}" — it may predate a server restart, or the id is not this project's.`,
        'WRAP_RUN_NOT_FOUND');
    }
    log.info('Wrap stream subscribed', {
      project: params.project,
      runId: params.runId,
      replayed: sub.replay.length,
      afterSeq: Number.isFinite(lastEventId) ? lastEventId : 0,
      finished: sub.finished
    });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      // Caddy/nginx honour this to disable response buffering, which would
      // otherwise hold every frame until the run ended — the exact opposite
      // of live progress.
      'X-Accel-Buffering': 'no'
    });
    open = true;
    // A leading comment line makes the browser treat the stream as open the
    // moment headers land, so `EventSource.onopen` fires before the first
    // event rather than after it. Through the same guarded path as every other
    // write, so the one raw `res.write` in the route is not the one with no
    // error handling.
    safeWrite(': wrap stream\n\n');
    for (const event of sub.replay) write(event);
    if (sub.finished) return end();
    // The client went away (tab closed, phone locked): stop feeding a dead
    // socket. The run itself is unaffected — the pipeline never waits on
    // a subscriber.
    req.on('close', () => {
      if (open) log.info('Wrap stream client went away', { project: params.project, runId: params.runId });
      open = false;
      sub.unsubscribe();
    });
  });

  // POST /api/sessions/:project/wrap/handback — Ask the session to fix the step
  // its settled wrap blocked on, and watch for it to finish (#1312).
  // Body: { stepId, prompt } — the drawer composes the prompt; the server appends
  // the completion instruction with a fresh nonce. Answers 202 once the prompt is
  // sent; the outcome is read from the handback stream or `GET /wrap/status`.
  // Gated like `POST /command`, which it replaces for the drawer: it sends a narrower
  // thing (a prompt for one blocked step) through the same injection path.
  // The 64 KB limit covers every route that carries operator or agent PROSE into a
  // session (#1514) — the switchboard sends, the loop bodies, `/command`, this
  // handback and the wrap summary below — not a hand-kept list of the ones that
  // were noticed. A 3800-character handback of multibyte text is ~11 KB, which the
  // 10 KB default refused before the handler's own cap could answer.
  route('POST', '/api/sessions/:project/wrap/handback', async (_req, res, params, body) => {
    const handbackProject = store.projects.getByName(params.project);
    if (handbackProject && coordinatorGateRefused(_req, res, handbackProject.id, 'wrap')) return;
    // #2129: same lifecycle-caller rule as starting a wrap.
    if (!_requireSessionLifecycleCaller(_req, res, { action: 'wrap', targetProject: handbackProject, allowOwnProject: true, body })) {
      return;
    }
    const started = await wrapHandback.start(params.project, body);
    if (!started.ok) return errorResponse(res, started.status, started.error, started.code);
    const project = encodeURIComponent(params.project);
    jsonResponse(res, 202, {
      ok: true,
      project: params.project,
      handbackId: started.handbackId,
      handback: started.handback,
      statusUrl: `/api/sessions/${project}/wrap/status`,
      streamUrl: `/api/sessions/${project}/wrap/handback/stream/${encodeURIComponent(started.handbackId)}`
    });
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'wrap' });

  // GET /api/sessions/:project/wrap/handback/stream/:handbackId — the handback's
  // watch as `text/event-stream`: `handback-start`, then one terminal
  // `handback-done` carrying `state`, after which the stream closes. A handback
  // that already ended replays both and closes at once. Unknown id → 404, and
  // the client reads `GET /wrap/status` instead. Read-only, like the run stream.
  route('GET', '/api/sessions/:project/wrap/handback/stream/:handbackId', (req, res, params) => {
    let open = false;
    let sub = null;
    const close = () => {
      if (!open) return;
      open = false;
      if (sub) sub.unsubscribe();
      res.end();
    };
    const write = (event) => {
      if (!open) return;
      const { seq, type, ...rest } = event;
      const data = { ...rest, sentAt: Date.now() };
      try {
        res.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch (err) { // prawduct:allow prawduct/broad-except -- a dead socket must end this stream, never reach the process-global handler
        log.warn('Handback stream write failed — closing', { project: params.project, handbackId: params.handbackId, error: err.message });
        close();
      }
    };
    res.on('error', (err) => {
      if (!open) return;
      log.warn('Handback stream socket errored — dropping the subscription', {
        project: params.project, handbackId: params.handbackId, error: err.message
      });
      open = false;
      if (sub) sub.unsubscribe();
    });
    sub = wrapHandback.subscribe(params.project, params.handbackId, { onEvent: write, onEnd: close });
    if (!sub.ok) {
      log.warn('Handback stream refused — no such handback for this project', {
        project: params.project, handbackId: params.handbackId
      });
      return errorResponse(res, 404,
        `No handback "${params.handbackId}" for "${params.project}" — it may predate a server restart or have been replaced.`,
        'HANDBACK_NOT_FOUND');
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    open = true;
    // A comment line opens the stream in the browser before the first event.
    try {
      res.write(': handback stream\n\n');
    } catch (err) { // prawduct:allow prawduct/broad-except -- a dead socket must end this stream, never reach the process-global handler
      log.warn('Handback stream open failed — closing', { project: params.project, handbackId: params.handbackId, error: err.message });
      return close();
    }
    for (const event of sub.replay) write(event);
    if (sub.finished) return close();
    req.on('close', () => {
      open = false;
      sub.unsubscribe();
    });
  });

  // GET /api/sessions/:project/wrap/pr-status — Live wrap-PR outcome (#638). The
  // wrap's commit step arms auto-merge and reports "armed", but the release only
  // lands when GitHub merges the PR; this read-only probe lets the drawer report
  // merged / pending / blocked / unknown after the pipeline returns, so a blocked
  // release (a red required check, the #636 case) never renders as success. The
  // `url` query param is validated against a github.com PR URL / number shape in
  // `lib/wrap-pr-status.js` before it can reach `gh`.
  route('GET', '/api/sessions/:project/wrap/pr-status', async (req, res, params) => {
    const query = parseQuery(reqUrl(req).search);
    const prRef = query.url || query.pr || '';
    if (!prRef) {
      return errorResponse(res, 400, 'Missing required query param: url (the wrap PR URL or number)', 'BAD_REQUEST');
    }
    const status = await sessions.getWrapPrStatus(params.project, prRef);
    // #2886 — the docs/screenshot parity signal (#533), riding along on the
    // same probe and the same PR reference rather than a route of its own:
    // best-effort and never blocking. `docsParity` is null whenever it could
    // not be read (not a valid ref, the project is unknown, or `gh` failed) —
    // the drawer already renders `status` with nothing docs-related when
    // this is absent, so a failure here degrades to "no note", never an error
    // on what was otherwise a successful probe.
    let docsParity = null;
    const prProject = wrapPrStatus.isValidPrRef(prRef) ? store.projects.getByName(params.project) : null;
    if (prProject && prProject.path) {
      const read = await _readPrFilesAndBody(prProject.path, prRef);
      if (read) docsParity = docsParityGate.evaluate(read.files, read.body);
    }
    jsonResponse(res, 200, { project: params.project, ...status, docsParity });
  });

  // POST /api/sessions/:project/wrap/docs-parity/dismiss (#2886) — record an
  // explicit, reasoned dismissal of a fired docs-parity signal (#533) the
  // one durable way `evaluate` itself reads back: appending the `Docs: none
  // <reason>` escape line to the PR's own body via `gh pr edit`, so the
  // acknowledgment survives the next probe rather than being re-derived
  // every refresh. `lib/docs-parity-gate.js#dismissSignal` is explicit that
  // it does not persist its own result — this route is that caller. Not yet
  // called by any page: `public/session.js`, which drives every other wrap-
  // drawer button and API call, sits outside this car's authorized envelope
  // (#2884 hit the identical boundary for the bridge panels) — ready before
  // anything calls it, same posture several #2881/#2888 chunk-boundary-ui.js
  // functions started in.
  route('POST', '/api/sessions/:project/wrap/docs-parity/dismiss', async (req, res, params, body) => {
    const project = store.projects.getByName(params.project);
    if (project && coordinatorGateRefused(req, res, project.id, 'wrap')) return;
    const gate = _requireSessionLifecycleCaller(req, res, { action: 'wrap', targetProject: project, allowOwnProject: true, body });
    if (!gate) return;

    const prRef = body && typeof body.url === 'string' ? body.url : '';
    const reason = body && typeof body.reason === 'string' ? body.reason : '';
    if (!prRef) return errorResponse(res, 400, 'Missing required field: url (the wrap PR URL or number)', 'BAD_REQUEST');
    if (!wrapPrStatus.isValidPrRef(prRef)) {
      return errorResponse(res, 400, 'url is not a github.com PR URL or a number', 'BAD_REQUEST');
    }
    if (!project || !project.path) return errorResponse(res, 404, `project "${params.project}" not found`, 'NOT_FOUND');

    const read = await _readPrFilesAndBody(project.path, prRef);
    if (!read) return errorResponse(res, 502, 'Could not read this PR\'s files/body from gh.', 'UPSTREAM_UNREADABLE');

    const verdict = docsParityGate.evaluate(read.files, read.body);
    const dismissed = docsParityGate.dismissSignal(verdict, { by: _governedInitiator(gate.caller).principal, reason });
    if (!dismissed.ok) {
      return errorResponse(res, 400, dismissed.message, dismissed.code);
    }

    // #2886 I-Gate R1 Round 2 — `dismissSignal`'s own `.trim()` only strips the
    // ENDS; a reason with an embedded newline (e.g. "\nWhy docs do not
    // apply") still has one once written. `evaluate`'s `ESCAPE_LINE_RE` is
    // single-line (`[^\n]*`, `/m` flag), so the FIRST line of
    // `Docs: none <that reason>` becomes "Docs: none " with nothing after
    // it — read as blank, re-firing the signal on the very next probe this
    // dismissal was supposed to clear. Collapsed to one line before it is
    // ever written, and reflected back in the response so what the operator
    // sees matches what the PR body now says.
    const normalizedReason = dismissed.dismissedReason.replace(/[\r\n]+/g, ' ').trim();
    const newBody = `${read.body}${read.body && !read.body.endsWith('\n') ? '\n' : ''}\nDocs: none ${normalizedReason}\n`;
    let editRes;
    try {
      editRes = await _internal.execGh(['pr', 'edit', prRef, '--body', newBody], {
        cwd: project.path, timeoutMs: 15000, maxBufferBytes: 1024 * 1024
      });
    } catch (err) {
      return errorResponse(res, 502, `gh pr edit threw: ${err.message}`, 'UPSTREAM_UNREADABLE');
    }
    if (editRes.exitCode !== 0) {
      return errorResponse(res, 502, exec.describeFailure(editRes, 'gh pr edit'), 'UPSTREAM_UNREADABLE');
    }

    jsonResponse(res, 200, { project: params.project, ...dismissed, dismissedReason: normalizedReason });
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'wrap' });

  // POST /api/sessions/:project/wrap/complete — Manual wrap completion
  route('POST', '/api/sessions/:project/wrap/complete', (_req, res, params, body) => {
    const completeProject = store.projects.getByName(params.project);
    if (completeProject && coordinatorGateRefused(_req, res, completeProject.id, 'wrap')) return;
    // #2129: same lifecycle-caller rule as starting a wrap.
    if (!_requireSessionLifecycleCaller(_req, res, { action: 'wrap', targetProject: completeProject, allowOwnProject: true, body })) {
      return;
    }
    const result = sessions.completeWrap(params.project, body ? body.summary : undefined, body ? body.sessionId : undefined);
    if (result.error) {
      if (result.error.includes('not found') || result.error.includes('No active')) {
        return errorResponse(res, 404, result.error, 'NOT_FOUND');
      }
      // The session moved on between the client's observation and this request.
      // The caller's view is stale, not the server's state broken — a 500 here
      // reaches the page as a server fault, and its finalizer latches on that.
      //
      // Classified by CODE, not by matching the error prose: there are two ways to
      // be a stale view (the caller named a session that had moved on, or the right
      // one ended mid-finalize), and a second sentence to grep is how the first one
      // got missed.
      if (result.code === 'SESSION_CHANGED') {
        return errorResponse(res, 409, result.error, 'SESSION_CHANGED');
      }
      return errorResponse(res, 500, result.error, 'INTERNAL_ERROR');
    }

    jsonResponse(res, 200, {
      ok: true,
      session: result.session
    });
  }, { maxBodySize: MESSAGE_BODY_LIMIT_BYTES, gatedAction: 'wrap' });

  // #2072 Slice 1 (Architect Ruling A2072): governed background wrap. The
  // UI-origin path (operator presses Wrap -> the Project Master decides) and
  // the API-origin path (a verified coordinator decides directly) share one
  // schema and one authority gate -- the SAME `_requireSessionLifecycleCaller`
  // `action: 'wrap'` check the manual `POST /wrap` route above already applies,
  // never a second, divergent one. The decider's own principal
  // (`governedInitiator`) is read from `access`, the launch binding already
  // proved -- never from anything the request body claims.

  /**
   * The governed-wrap initiator/decider identity for the verified caller
   * this route's own `_requireSessionLifecycleCaller` call already admitted.
   * @param {{kind: string, projectId?: number}} access - From `sharedDocsAccess.resolveAccess`
   * @returns {{kind: 'operator'|'master'|'coordinator', principal: string}}
   */
  function _governedInitiator(access) {
    if (access.kind === sharedDocsAccess.KINDS.OPERATOR) return { kind: 'operator', principal: 'operator' };
    return access.kind === sharedDocsAccess.KINDS.MASTER
      ? { kind: 'master', principal: 'master' }
      : { kind: 'coordinator', principal: `project:${access.projectId}` };
  }

  // POST /api/sessions/:project/governed-wrap — open a versioned preflight
  // request, persisting the facts true right now so a later decision can be
  // checked against them rather than trusted blind.
  route('POST', '/api/sessions/:project/governed-wrap', async (req, res, params, body) => {
    const target = store.projects.getByName(params.project);
    if (target && coordinatorGateRefused(req, res, target.id, 'wrap')) return;
    if (!_requireSessionLifecycleCaller(req, res, { action: 'wrap', targetProject: target, allowOwnProject: true, body })) return;
    const access = sharedDocsAccess.resolveAccess(req);
    const r = await governedWrap.createPreflightRequest({
      projectName: params.project, initiator: _governedInitiator(access), ttlMs: body ? body.ttlMs : undefined
    });
    if (!r.ok) {
      const status = r.code === 'NOT_FOUND' ? 404 : (r.code === 'GOVERNED_WRAP_IN_PROGRESS' ? 409 : 400);
      return errorResponse(res, status, r.message, r.code, r);
    }
    jsonResponse(res, 201, { ok: true, request: r.request });
  }, { gatedAction: 'wrap' });

  // GET /api/sessions/:project/governed-wrap — the project's one open request, if any.
  route('GET', '/api/sessions/:project/governed-wrap', (req, res, params) => {
    const target = store.projects.getByName(params.project);
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    const open = governedWrap.getOpenForProject(target.id);
    if (!open) return errorResponse(res, 404, `"${params.project}" has no open governed-wrap request`, 'NOT_FOUND');
    jsonResponse(res, 200, { ok: true, request: open });
  });

  /**
   * Whether `requestId` names a governed-wrap request belonging to
   * `target`, writing a 404 that never distinguishes "does not exist" from
   * "belongs to someone else" otherwise (PRR-B I-Gate Round 1 Finding 2,
   * A-Gate Round 1 Blocking 1): the URL's `:project` authorizes the caller,
   * and this is what stops that authorization reaching a DIFFERENT
   * project's request by naming its id under a project the caller legitimately owns.
   * @param {object} res
   * @param {string} requestId
   * @param {object} target - The project the route's own URL named
   * @returns {boolean}
   */
  function _requestBelongsToTarget(res, requestId, target) {
    const existing = governedWrap.getRequest(requestId);
    if (!existing || existing.projectId !== target.id) {
      errorResponse(res, 404, `No governed-wrap request "${requestId}" for "${target ? target.name : ''}".`, 'NOT_FOUND');
      return false;
    }
    return true;
  }

  // POST /api/sessions/:project/governed-wrap/:requestId/decision — supply a
  // decision (`ready` or `needs-operator`). A `ready` decision is executed
  // immediately, after its own fresh digest revalidation
  // (`executeReadyRequest`) -- never a separate, reconsiderable step the
  // Master or coordinator could be asked to repeat or override.
  // `allowOwnProject: false` (PRR-B I-Gate Round 1 Finding 3): #2072
  // reserves a decision for the Master (UI origin) or a verified delegate
  // (coordinator origin) -- never the request's own target project, which
  // is the one thing this gate's self-wrap exception must NOT admit here.
  route('POST', '/api/sessions/:project/governed-wrap/:requestId/decision', async (req, res, params, body) => {
    const target = store.projects.getByName(params.project);
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    if (coordinatorGateRefused(req, res, target.id, 'wrap')) return;
    if (!_requireSessionLifecycleCaller(req, res, { action: 'wrap', targetProject: target, allowOwnProject: false, body })) return;
    if (!_requestBelongsToTarget(res, params.requestId, target)) return;
    const access = sharedDocsAccess.resolveAccess(req);
    const decided = governedWrap.submitDecision({
      requestId: params.requestId, principal: _governedInitiator(access).principal, decision: body ? body.decision : undefined
    });
    if (!decided.ok) {
      const status = decided.code === 'NOT_FOUND' ? 404 : (decided.code === 'GOVERNED_WRAP_NOT_AWAITING_DECISION' ? 409 : 400);
      return errorResponse(res, status, decided.message, decided.code, decided);
    }
    if (decided.request.state !== governedWrap.STATES.READY) {
      return jsonResponse(res, 200, { ok: true, request: decided.request });
    }
    const executed = await governedWrap.executeReadyRequest(params.requestId);
    if (!executed.ok) {
      const status = executed.code === 'NOT_FOUND' ? 404 : (executed.code === 'GOVERNED_WRAP_STALE' ? 409 : 409);
      return errorResponse(res, status, executed.message, executed.code, executed);
    }
    jsonResponse(res, 200, { ok: true, request: executed.request, started: executed.started });
  }, { gatedAction: 'wrap' });

  // POST /api/sessions/:project/governed-wrap/:requestId/cancel — withdraw an
  // open request before it executes.
  route('POST', '/api/sessions/:project/governed-wrap/:requestId/cancel', (req, res, params, body) => {
    const target = store.projects.getByName(params.project);
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    if (coordinatorGateRefused(req, res, target.id, 'wrap')) return;
    if (!_requireSessionLifecycleCaller(req, res, { action: 'wrap', targetProject: target, allowOwnProject: true, body })) return;
    if (!_requestBelongsToTarget(res, params.requestId, target)) return;
    const cancelled = governedWrap.cancelRequest(params.requestId, body ? body.reason : undefined);
    if (!cancelled.ok) {
      const status = cancelled.code === 'NOT_FOUND' ? 404 : 409;
      return errorResponse(res, status, cancelled.message, cancelled.code, cancelled);
    }
    jsonResponse(res, 200, { ok: true, request: cancelled.request });
  }, { gatedAction: 'wrap' });

  // GET /api/sessions/:project/governed-wrap/:requestId/stream — live SSE
  // progress for a governed-wrap request (#2881). `:project`-scoped and
  // checked through `_requestBelongsToTarget` for the same reason the
  // `/decision` and `/cancel` routes above are (PRR-B I-Gate Round 1
  // Finding 2, A-Gate Round 1 Blocking 1 on those routes): `requestId` alone
  // carries no project context, so without this check a caller could read
  // another project's governed-wrap progress by naming its id. Read-only,
  // so ungated beyond that -- the same posture the plain `GET .../governed-
  // wrap` route above already takes. `createWrapProgressStream` has no
  // `afterSeq`/resume support (its own `seq` starts fresh at 0 per call), so
  // unlike `/wrap/stream/:runId` this route ignores `Last-Event-ID` entirely.
  route('GET', '/api/sessions/:project/governed-wrap/:requestId/stream', (req, res, params) => {
    const target = store.projects.getByName(params.project);
    if (!target) return errorResponse(res, 404, `Project "${params.project}" not found`, 'NOT_FOUND');
    if (!_requestBelongsToTarget(res, params.requestId, target)) return;

    const opened = governedWrap.createWrapProgressStream(params.requestId, {
      onEvent: (frame) => write(frame),
      onEnd: () => end()
    });
    if (!opened.ok) {
      log.warn('Governed-wrap stream refused', { project: params.project, requestId: params.requestId, code: opened.code });
      return errorResponse(res, opened.code === 'NOT_FOUND' ? 404 : 400, opened.message, opened.code);
    }

    let open = false;
    const safeWrite = (text) => {
      if (!open) return;
      try {
        res.write(text);
      } catch (err) { // prawduct:allow prawduct/broad-except -- a dead socket must end this stream, never reach the process-global handler without governed-wrap context
        log.warn('Governed-wrap stream write failed — closing', {
          project: params.project, requestId: params.requestId, error: err.message
        });
        open = false;
        opened.unsubscribe();
        res.end();
      }
    };
    function write(frame) {
      if (!open) return;
      let text;
      try {
        text = governedWrap.formatWrapProgressEvent(frame.seq, frame.stage, frame.detail);
      } catch (err) { // prawduct:allow prawduct/broad-except -- an unserializable frame must drop, never the response
        log.warn('Governed-wrap stream frame could not be built — skipping it', {
          project: params.project, requestId: params.requestId, stage: frame && frame.stage, error: err.message
        });
        return;
      }
      safeWrite(text);
    }
    function end() {
      if (open) {
        open = false;
        log.info('Governed-wrap stream closed', { project: params.project, requestId: params.requestId });
        res.end();
      }
    }
    res.on('error', (err) => {
      if (!open) return;
      open = false;
      log.warn('Governed-wrap stream socket errored — dropping the subscription', {
        project: params.project, requestId: params.requestId, error: err.message
      });
      opened.unsubscribe();
    });

    log.info('Governed-wrap stream subscribed', {
      project: params.project, requestId: params.requestId, replayed: opened.replay.length, finished: opened.finished
    });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    open = true;
    safeWrite(': governed-wrap stream\n\n');
    for (const frame of opened.replay) write(frame);
    if (opened.finished) return end();
    req.on('close', () => {
      if (open) log.info('Governed-wrap stream client went away', { project: params.project, requestId: params.requestId });
      open = false;
      opened.unsubscribe();
    });
  });
}

module.exports = { register, _internal };
