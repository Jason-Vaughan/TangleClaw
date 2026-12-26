'use strict';

/**
 * #139 — Wrap pipeline runner.
 *
 * Runs the code-owned pipeline from `lib/wrap-default-pipeline.js` and
 * dispatches each step by `kind` to a handler in `lib/wrap-steps/`.
 * Single-transaction semantics per ADR 0002: server-side mutations stage
 * in `context.staged` and `context.results` until the `commit` step
 * flushes them to the project's git index. A `!ok` result from a
 * `blocker: true` step halts the pipeline immediately.
 *
 * This runner is the only wrap path — every wrap runs server-side through
 * it, with no tmux-prompt fallback and no per-project opt-out gate.
 */

const { createLogger } = require('./logger');
const store = require('./store');
const wrapStepOverrides = require('./wrap-step-overrides');
const defaultPipeline = require('./wrap-default-pipeline');
// Named separately from its `STEP_DISPATCH` entry because the webui prompt
// roster shares this handler's capture-contract predicate: the roster must
// not answer "does this step capture?" differently from the runner that acts
// on the answer.
const aiContentStep = require('./wrap-steps/ai-content');
const wrapScope = require('./wrap-scope');
const projectConfig = require('./project-config');
const governance = require('./governance-state');
const engines = require('./engines');
// Shared with the browser, which subscribes by these exact names.
const { WRAP_STREAM_EVENTS: EV } = require('../public/wrap-stream-events');

const log = createLogger('wrap-pipeline');

/**
 * Every `status` a step handler may return, plus `pending`, which the runner
 * itself assigns to steps it never reached.
 *
 * The declared vocabulary, and the only one. Adding `needs-operator` (#429)
 * took five coordinated hand-edits across two files — this list, the drawer's
 * `STATUS_META`, the skip rollup's buckets, the agent-fix predicate and a CSS
 * tone rule — and nothing failed when one was missed: an unrecognized status
 * renders pending-toned and lands in no rollup bucket, so a wrap that halted
 * would read as a wrap that was merely queued. A surface reporting a state it
 * did not measure is this train's whole subject, so the vocabulary is declared
 * here and `test/wrap-step-status-vocabulary.test.js` fails when a consumer has
 * not been taught a member.
 *
 * `not-applicable` and `capability-unavailable` (#1738) are the two outcomes
 * of a step that did not run for a reason other than "nothing to do". The first
 * says the step does not apply to this project at all. The second says it
 * applies, but the engine running this session cannot perform it, so its
 * evidence was never produced. Neither may read as passed, which is why they
 * are statuses rather than a field on `skipped`: a consumer that does not know
 * a field reads the row as a clean skip, while an unknown status fails closed.
 *
 * @type {string[]}
 */
const STEP_STATUSES = ['pending', 'running', 'done', 'blocked', 'skipped', 'needs-operator', 'not-applicable', 'capability-unavailable'];

/**
 * What a run's methodology capability means for its merge and release
 * authority (#1738). Withheld exactly when the project is onboarded to a
 * methodology the session's engine cannot run: nothing that methodology would
 * have to authorize may proceed, but the wrap itself still checkpoints.
 *
 * @param {{disposition: string, engineId: string|null, reason: string}|null} methodology
 * @returns {{state: 'withheld'|'granted', engineId: string|null, reason: string|null}}
 */
function methodologyAuthorityOf(methodology) {
  if (methodology && methodology.disposition === 'capability-unavailable') {
    return {
      state: 'withheld',
      engineId: methodology.engineId,
      reason: `${methodology.reason}. This wrap does not cut a release, arm auto-merge or merge PRs; a session whose engine can run the methodology must do that.`
    };
  }
  return { state: 'granted', engineId: methodology ? methodology.engineId : null, reason: null };
}

/**
 * How long a blocked wrap's content captures stay reusable by a Retry (#1404),
 * measured from when each block was CAPTURED, not from the last retry — so
 * retrying repeatedly cannot keep an old summary alive indefinitely. A session
 * that keeps working for longer than this has likely done work the captured
 * summary does not describe, and must be asked again.
 * @type {number}
 */
const RESUME_WINDOW_MS = 30 * 60 * 1000;

/**
 * Which content steps of a previous, BLOCKED wrap a Retry may reuse instead of
 * re-prompting (#1404).
 *
 * A Retry is a brand-new pipeline run: `runState` starts empty and every step
 * runs again from the first. For a content step that already captured, that
 * means re-asking the AI for a summary it already wrote — and because the
 * capture is armed by deleting the captureFile before the prompt (#840), an AI
 * that reasons "already done" writes nothing and the step blocks on a missing
 * file. Reusing the recorded result is the fix; deferring the delete is not,
 * because the arm would delete it anyway.
 *
 * Every condition below exists to keep this from becoming the hazard #840
 * closed — another run's content landing in this session's wrap commit:
 *   - the previous run belongs to the SAME session record;
 *   - it finished (is not running) and did not commit — a committed wrap's
 *     summary describes work that is already on the record;
 *   - it HALTED (`blockedAt`), which is the only state a Retry answers;
 *   - nobody set it aside (#4312): the session went on working after that, so
 *     what it wrote for the stopped wrap no longer describes its work;
 *   - each reused step was an `ai-content` step that finished `done` with a
 *     capture (`capturedText`), captured within `RESUME_WINDOW_MS`. The handler
 *     records `capturedAt` on its output; a result without one (recorded before
 *     that field existed) is timed from the run's finish instead.
 *
 * Returns WHY nothing was reused as well as what was, so the caller can log it:
 * a Retry that silently re-prompts looks identical to one that correctly
 * declined, and the next report from an outside install would otherwise have no
 * trace of which it was.
 *
 * Pure: the caller supplies the previous run and the clock. The result is only
 * ever built server-side — `lib/sessions.js#_runClaimedWrap` sets it AFTER
 * spreading the request's options, so an HTTP body cannot supply its own
 * captured content.
 *
 * @param {object|null} previousRun - `wrapRunRegistry.get(project)` read BEFORE the new run begins
 * @param {object} opts
 * @param {number} opts.sessionId - The session this Retry targets
 * @param {number} opts.now - Epoch ms
 * @returns {{results: Record<string, {output: object, capturedAt: number}>|null, reason: string}}
 */
function resumableContentResults(previousRun, { sessionId, now }) {
  const none = (reason) => ({ results: null, reason });
  if (!previousRun || (previousRun.runId == null && previousRun.sessionId == null)) return none('no previous run');
  if (previousRun.running) return none('previous run still in flight');
  if (previousRun.sessionId == null || previousRun.sessionId !== sessionId) return none('previous run was another session');
  if (typeof previousRun.finishedAt !== 'number') return none('previous run has no finish time');
  if (previousRun.setAside) return none('previous run was set aside');
  const pipelineResult = previousRun.result && previousRun.result.pipelineResult;
  if (!pipelineResult) return none('previous run recorded no pipeline result');
  if (pipelineResult.commitSha) return none('previous run committed');
  if (pipelineResult.ok !== false || typeof pipelineResult.blockedAt !== 'string') return none('previous run did not halt');

  const reusable = {};
  let expired = 0;
  for (const r of pipelineResult.results || []) {
    if (r.kind !== 'ai-content' || r.status !== 'done') continue;
    if (!r.output || typeof r.output.capturedText !== 'string') continue;
    const capturedAt = typeof r.output.capturedAt === 'number' ? r.output.capturedAt : previousRun.finishedAt;
    if (now < capturedAt || now - capturedAt > RESUME_WINDOW_MS) { expired += 1; continue; }
    reusable[r.stepId] = { output: r.output, capturedAt };
  }
  const count = Object.keys(reusable).length;
  if (count === 0) {
    return none(expired > 0 ? 'every capture is older than the resume window' : 'no content step had captured');
  }
  return { results: reusable, reason: `reusing ${count} captured content step${count === 1 ? '' : 's'}` };
}

/**
 * Dispatch table — maps a step `kind` to the handler module that runs it.
 * Adding a new step kind = a one-line entry here plus a sibling module
 * under `lib/wrap-steps/`. The contract for each handler:
 *
 *   `async function run(context) -> {ok, status, output, blockers, deliveryOutcome?, deliveryReason?}`
 *   where `deliveryOutcome` is `'not-accepted'|'unknown'` — there is NO
 *   `accepted`; a handler may not emit one (ADR 0002, amended 2026-09-20) — and
 *   `deliveryReason` is the sentence explaining it, both present only on a step
 *   that actually measured whether its prompt reached the engine (#1685). The
 *   reason is named here for the same purpose as the outcome: this runner builds
 *   its recorded row from an explicit field list, so a field the contract does
 *   not name is dropped at that boundary — which is exactly how `deliveryOutcome`
 *   was lost the first time it was wired.
 *
 * Where `status` is one of `STEP_STATUSES` (minus `pending`/`running`, which
 * the runner assigns) and `blockers` is an array of human-readable blocker
 * strings (rendered by the drawer as the blocked-step UX).
 *
 * @type {Record<string, {run: (context: object) => Promise<object>}>}
 */
const STEP_DISPATCH = {
  'preflight':    require('./wrap-steps/preflight'),
  'session-files': require('./wrap-steps/session-files'),
  'pr-check':     require('./wrap-steps/pr-check'),
  'pr-merge':     require('./wrap-steps/pr-merge'),
  'lint':         require('./wrap-steps/lint'),
  'test':         require('./wrap-steps/test'),
  'ai-content':   aiContentStep,
  'learnings-db-write': require('./wrap-steps/learnings-db-write'),
  'rule-proposal': require('./wrap-steps/rule-proposal'),
  'priming-roll': require('./wrap-steps/priming-roll'),
  'version-bump': require('./wrap-steps/version-bump'),
  'features-toc': require('./wrap-steps/features-toc'),
  'project-map':  require('./wrap-steps/project-map'),
  'index-describe': require('./wrap-steps/index-describe'),
  'commit':       require('./wrap-steps/commit'),
  'continuity-write': require('./wrap-steps/continuity-write'),
  'handoff-stage': require('./wrap-steps/handoff-stage')
};

/**
 * Canonical no-op-shape result used by the runner whenever a step is
 * skipped without dispatching (e.g. unknown `kind`). Returning the
 * exact same shape every step handler returns keeps the
 * `previousResults` aggregation uniform for downstream consumers.
 * @type {{ok: boolean, status: string, output: null, blockers: string[]}}
 */
const SKIPPED_UNKNOWN_KIND = Object.freeze({
  ok: true,
  status: 'skipped',
  output: null,
  blockers: []
});

/**
 * The ordered ids of `ai-content`-kind steps whose prompt this wrap will send
 * to the session — the basis for each content prompt's self-identifying
 * "step N of M" header (#627).
 *
 * A step is counted only when it will actually prompt, so the denominator the
 * operator sees matches the prompts they see:
 *   - enabled — a step disabled by `wrapStepOverrides` never runs;
 *   - `kind === 'ai-content'` with a non-empty resolved prompt (an empty prompt
 *     is the pipeline author's self-skip marker);
 *   - not opted out for this run via `options.skipAiContent` (#3763,
 *     `aiContentStep.isSkippedByOption`) -- either the drawer's per-step map
 *     (honored only when the step declares `allowOverride`) or
 *     `tc wrap --skip-ai`'s blanket boolean, matching the handler's own guard;
 *   - on a webui/gateway session, only a step carrying both a capture contract
 *     (`captureFields` or `optionalCaptureFields` — `_hasCaptureContract`) and
 *     a `captureFile` prompts — the others honestly skip over the bridge, so
 *     counting them would inflate the total the operator sees;
 *   - not ruled out by its `precondition` (`preconditionVerdict` in the
 *     handler), judged on the facts known before the first step runs.
 *
 * `index-describe` is deliberately absent: it emits its pane prompt by
 * delegating to the ai-content handler, but only when it has describable
 * targets — a fact decided at its own pipeline position, after the earlier
 * content prompts have already gone out under a fixed denominator. It cannot
 * join an accurate count, so it self-identifies with a numberless header
 * instead (`_wrapStepHeader` in `lib/wrap-steps/ai-content.js`).
 *
 * @param {object[]} pipelineSteps - The pipeline's base step specs, in run order
 * @param {object|null} stepOverrides - The project's `wrapStepOverrides` map
 * @param {object} options - Run options (reads `skipAiContent`)
 * @param {object|null} session - Active session (its `sessionMode` picks the path)
 * @param {object} [project] - Scoped project record, for step preconditions
 * @returns {string[]} Ordered ids of the content steps that will prompt
 */
function _planAiContentPrompts(pipelineSteps, stepOverrides, options, session, project) {
  const isWebui = !!(session && session.sessionMode === 'webui');
  const ids = [];
  for (const baseStep of pipelineSteps) {
    const resolution = wrapStepOverrides.resolveStep(baseStep, stepOverrides);
    if (!resolution.enabled) continue;
    const step = resolution.step;
    if (step.kind !== 'ai-content') continue;
    if (typeof step.prompt !== 'string' || step.prompt.trim() === '') continue;
    // #3763: `aiContentStep.isSkippedByOption` recognizes BOTH shapes
    // `options.skipAiContent` can take -- the drawer's per-step map
    // (honored only for a step declaring `allowOverride`) and
    // `tc wrap --skip-ai`'s blanket boolean, which excludes every
    // ai-content step from this "step N of M" roster count too.
    if (aiContentStep.isSkippedByOption(step, options && options.skipAiContent)) continue;
    // A step a Retry reuses sends no prompt, so it is not counted (#1404).
    if (_resumePrior(step, options)) continue;
    // A step whose precondition is already closed sends no prompt, by the
    // handler's own predicate, limited to facts no earlier step can change.
    if (!aiContentStep.preconditionVerdict(step, project, options, { planning: true }).open) continue;
    if (isWebui) {
      // Through the handler's own predicate, not a local copy of it: the
      // gateway runner decides whether to prompt this step with
      // `_hasCaptureContract`, and a roster that answered differently would
      // count a different set of steps than the wrap actually prompts — the
      // operator's `step N of M` denominator, and each header's ordinal, would
      // be wrong for any step declaring only `optionalCaptureFields`.
      const hasCapture = aiContentStep._hasCaptureContract(step)
        && typeof step.captureFile === 'string' && step.captureFile.trim() !== '';
      if (!hasCapture) continue;
    }
    ids.push(step.id);
  }
  return ids;
}

/**
 * Build a fresh runner context. Each invocation gets its own context so
 * concurrent wraps (a future possibility) cannot share scratch state.
 *
 * @param {object} project - Project record from `store.projects.getByName`
 * @param {object|null} session - Active Session record (may be null in tests)
 * @param {object} step - The step spec from `wrap_pipeline.steps[]`
 * @param {object} runState - Mutable run-level state (results so far, staged changes)
 * @param {object} options - Caller-supplied options forwarded from `runWrapPipeline`
 * @returns {object} Context object handed to the step handler's `run(context)`
 */
function _buildStepContext(project, session, step, runState, options) {
  return {
    project,
    session,
    step,
    // `previousResults` is a flat array of every prior step's result —
    // used by `summary-derive` (Chunk 5) to read `memory-update`'s output.
    previousResults: runState.results.slice(),
    // `staged` is the in-memory scratch space for server-side mutations
    // that have not yet been flushed to git. Steps that mutate the
    // working tree (e.g. the `priming-roll` step in Chunk 6) write here;
    // only the `commit` step in Chunk 9 reconciles `staged` against the
    // real filesystem.
    staged: runState.staged,
    // `scope` (`lib/wrap-scope.js`) — the work tree, config root, launch baseline
    // and trunk position this run resolved before its first step.
    scope: runState.scope,
    // The wrap run this step belongs to (Train 21, #1585). Named explicitly
    // rather than left in `options` because a handoff publication is bound to
    // it, and a step reading it from the frozen control bag would make an
    // identity look like a preference.
    wrapRunId: options.wrapRunId || null,
    // #1861 — the durable HOLD/STOP check for this run's subject, set only by
    // the server's own wrap runner. A step calls it immediately before each
    // side effect; null means the run is not gated (a direct call with no runner).
    controlGate: typeof options.controlGate === 'function' ? options.controlGate : null,
    // Whether this session's engine can run the project's methodology (#1738),
    // resolved once per run so every step that reads it reads the same answer.
    methodology: runState.methodology || null,
    // `options` is the caller-supplied control bag (e.g. `skipTests` when
    // the user clicked "skip tests" in the wrap UI). Handlers honor these
    // only when the step spec opts in (e.g. `step.allowOverride === true`
    // for the `test` step in Chunk 4). Frozen so handlers cannot mutate
    // shared caller state mid-pipeline.
    options
  };
}

/**
 * Index of the first step a cancel can no longer stop the run before, or -1.
 *
 * That is the `commit` step: nothing before it commits, branches, pushes, opens
 * a PR or arms auto-merge, so a run stopped before it has taken no durable Git
 * action. (Steps before it can still edit the working tree or write local
 * state; a cancel does not undo those.) From `commit` on, stopping would leave
 * those Git actions half-done. A pipeline with no commit step has no boundary,
 * so a cancel is honoured before any step.
 *
 * @param {Array<{kind: string}>} steps - The pipeline's steps, in run order
 * @returns {number}
 */
function cancelBoundaryIndex(steps) {
  return steps.findIndex((s) => s.kind === 'commit');
}

/**
 * Run the wrap pipeline for a project. Returns a structured result the
 * frontend renders as the multi-step progress drawer.
 *
 * Pipeline semantics:
 *   - Steps run sequentially in declaration order.
 *   - A step's `blocker` field can be `true`, `false`, or an
 *     enum string (currently `"errors-only"` for `lint`). The runner
 *     halts the pipeline on `!ok` when `blocker === true` OR when
 *     `blocker === "errors-only"`. The handler is responsible for
 *     deciding what counts as an "error" in the enum case (e.g. lint
 *     `exitCode !== 0`) by returning `ok: false`; the runner then
 *     halts. `blocker === false` and any other falsy value never halt.
 *   - On block, every subsequent step is reported as `'pending'` in the
 *     result so the UI can show the user where the pipeline froze.
 *   - Steps with real handlers stage outputs in `context.staged` keyed
 *     by `step.id` (Chunk 5 `ai-content`, Chunk 6 `priming-roll`, and
 *     so on). The Chunk 9 `commit` step is the only step that flushes
 *     `staged` to the project's git index. A failed pipeline leaves
 *     `staged` populated but never reaches `commit`, so the working
 *     tree stays untouched.
 *
 * @param {string} projectName - Project name (lookup key into `store.projects`)
 * @param {object} [options] - Run options
 * @param {object} [options.session] - Override session record (used by tests to avoid tmux)
 * @param {Function} [options.admitStep] - #1707: called once at every step boundary with `{stepId, pastCancelBoundary}`; answering `'cancelled'` stops the run before that step (`cancelledAt`). Set by `sessions._runClaimedWrap`, never by a request body
 * @param {Function} [options.isCancelRequested] - #1707: read after a step halts the run, so a cancel accepted while it ran still ends the run cancelled. Same provenance as `admitStep`
 * @param {boolean} [options.skipTests] - User opted to skip the `test` step (honored only when the step declares `allowOverride: true`)
 * @param {boolean} [options.skipPreflight] - User chose "Wrap anyway" past a halting `preflight` (honored only when the step declares `allowOverride: true`); recorded in the wrap commit body
 * @param {(event: object) => void} [options.onStepEvent] - Richer progress
 *   hook (#185) — the feed behind the live wrap drawer. Receives, in order:
 *   `run-start` `{steps:[{stepId, kind, reused?}]}` (`reused: true` on a
 *   content step this Retry reuses, #1515) once the pipeline's shape is
 *   known; then per step either `step-done` for a step disabled by project
 *   config (`status:'skipped'`), or `step-start` `{stepId, kind}` followed by
 *   `step-done` / `step-blocked` `{stepId, kind, status, output, blockers, deliveryOutcome?, deliveryReason?,
 *   halted}` — `step-blocked` when the step reported `ok:false`, `halted`
 *   true when that stopped the pipeline. Steps reported `pending` after a
 *   halt get no event: they never ran, and the caller's terminal event
 *   carries the full result. The terminal `run-done` is NOT emitted here —
 *   the runner does not know the outer result; `wrapRunRegistry.finish`
 *   appends it. A throwing hook is logged and swallowed: the live drawer is
 *   a spectator and must never change what the pipeline did.
 * @returns {Promise<{
 *   ok: boolean,
 *   blockedAt: string|null,
 *   cancelledAt: string|null,
 *   results: Array<{stepId: string, kind: string, status: string, output: any, blockers: string[],
 *     deliveryOutcome?: 'not-accepted'|'unknown', deliveryReason?: string}>,
 *   commitSha: string|null,
 *   summary: object|null,
 *   error: string|null
 * }>}
 */
async function runWrapPipeline(projectName, options = {}) {
  const project = store.projects.getByName(projectName);
  if (!project) {
    return _failResult(`Project "${projectName}" not found`);
  }

  const pipelineSteps = defaultPipeline.steps();

  const session = options.session
    || store.sessions.getActive(project.id)
    || null;

  // Which tree this wrap works on and where its session started (#1309, #1406,
  // #1469). Resolved once, before any step, so every step judges the same session
  // in the same tree. Never read from `options`: they arrive from an HTTP body,
  // and a body that could name the work tree could point the commit anywhere.
  const scope = await _internal.resolveScope(project, session);
  const stepProject = wrapScope.stepProject(project, scope);

  // #1738 — whether this session's engine can run the project's methodology.
  // Resolved once, before any step, from the session's own engine (the attempt
  // doing the work) and the tree the steps act on. Several steps act on it —
  // preflight, version-bump, commit, pr-merge, handoff-stage — and an answer
  // that could change between them would let one step withhold what another
  // granted.
  const methodology = governance.methodologyCapability(stepProject.path, {
    engineId: governance.sessionEngineId(session, project)
  });
  const methodologyAuthority = methodologyAuthorityOf(methodology);

  const runState = { results: [], staged: {}, scope, methodology };
  let blockedAt = null;
  // #1707 — the step a cancel stopped the run before, or null. A cancel is
  // honoured only before the cancel boundary: see `cancelBoundaryIndex`.
  let cancelledAt = null;
  const boundaryIndex = cancelBoundaryIndex(pipelineSteps);

  // Per-project step overrides. Read once for the whole run so a config edit
  // landing mid-wrap cannot change the pipeline's shape between steps.
  // Advisory: a project with no readable config runs the default pipeline unmodified,
  // which is the pre-override behavior.
  let stepOverrides = null;
  // #1485 — whether this project has opted into hands-off repo footprint:
  // read once here, same as `stepOverrides` just below, from the same load.
  // Not consumed by the runner itself (the `commit` / `pr-check` steps read
  // it again on their own, from the SAME source, since each step kind's
  // handler must stay correct when called directly) — resolved here only so
  // the RUN_START announcement can tell the operator up front, the same way
  // `methodologyAuthority` already does for merge/release authority.
  let handsOffRepo = false;
  try {
    const loadedConfig = store.projectConfig.load(project.path) || {};
    stepOverrides = loadedConfig.wrapStepOverrides || null;
    handsOffRepo = engines.isHandsOffRepo(loadedConfig);
  } catch (err) { // prawduct:allow prawduct/broad-except -- the wrap must still run for a project whose config is unreadable; the failure is reported rather than swallowed
    log.warn('project config unreadable — running the wrap pipeline with no step overrides', {
      project: projectName,
      error: err.message
    });
    stepOverrides = null;
    handsOffRepo = false;
  }

  // Ordered ids of the content prompts this wrap will send, so each can carry a
  // self-identifying "step N of M" header (#627). Computed once, before the
  // loop, because the denominator must be known when the FIRST prompt fires.
  const aiContentPlan = _planAiContentPrompts(pipelineSteps, stepOverrides, options, session, stepProject);

  // #185 — announce the run's shape first, so a live drawer can paint every
  // row as pending before the first step moves. Ids and kinds, plus which steps
  // this Retry will reuse (#1515): a drawer that learns that only when each
  // reused step settles paints the whole pipeline pending first, and a Retry
  // then reads as a wrap starting over.
  _notifyStepEvent(options, projectName, {
    type: EV.RUN_START,
    steps: pipelineSteps.map((s) => _runStartEntry(s, stepOverrides, options)),
    // #1708 — whether this run will end its session if it completes, stated
    // before any step moves, so a watching operator can see it while there is
    // still time to act. `startWrap` resolved it; a run started without it says null.
    ...projectConfig.plannedSessionOutcome(options),
    // #1738 — stated before any step moves, like the session outcome: an
    // operator should know from the first frame that this wrap will not merge
    // or release, not discover it in the last row.
    methodologyAuthority,
    // #1485 — stated before any step moves, same reason: an operator should
    // know from the first frame that this is a record-only wrap (no repo
    // file-writing, commit, push or PR step will mutate anything), not
    // discover it only once `commit`/`pr-check` report their own skip.
    repoFootprint: handsOffRepo ? 'hands-off' : 'managed'
  });

  for (const [stepIndex, baseStep] of pipelineSteps.entries()) {
    const pastCancelBoundary = boundaryIndex >= 0 && stepIndex >= boundaryIndex;
    // #1861 — durable HOLD/STOP, asked again at every boundary and never
    // cached: a HOLD stored while the previous step ran stops this one even if
    // nobody has read the notice yet. A refusal halts the run as a blocked
    // step, so the operator can Retry once the lane is released.
    if (blockedAt === null && cancelledAt === null && typeof options.controlGate === 'function') {
      const refusal = options.controlGate(`wrap-step:${baseStep.id}`);
      if (refusal) {
        const { status, output, blockers } = require('./control-gate').blockedStepResult(refusal);
        const held = { stepId: baseStep.id, kind: baseStep.kind, status, output, blockers };
        runState.results.push(held);
        blockedAt = baseStep.id;
        log.info('wrap run halted by control state', { project: projectName, stoppedBefore: baseStep.id, code: refusal.code });
        _notifyStepEvent(options, projectName, { type: EV.STEP_BLOCKED, ...held, halted: true });
        continue;
      }
    }
    // #1707 — every step boundary is one admission decision, made by whoever
    // owns cancel requests (the run registry): either the run stops here, or
    // the step is admitted and, at the boundary, the run stops being
    // cancellable. One call, so a cancel can never be accepted for a run whose
    // commit step has already been admitted. Never read mid-step.
    if (blockedAt === null && cancelledAt === null && typeof options.admitStep === 'function'
        && options.admitStep({ stepId: baseStep.id, pastCancelBoundary }) === 'cancelled') {
      cancelledAt = baseStep.id;
      log.info('wrap run cancelled at a step boundary', { project: projectName, stoppedBefore: baseStep.id });
    }
    if (blockedAt !== null || cancelledAt !== null) {
      runState.results.push({
        stepId: baseStep.id,
        kind: baseStep.kind,
        status: 'pending',
        output: null,
        blockers: []
      });
      continue;
    }

    const resolution = wrapStepOverrides.resolveStep(baseStep, stepOverrides);
    const step = resolution.step;

    if (resolution.rejected.length > 0) {
      // Not silently ignored: an operator who configured a field that does
      // nothing needs a reason it did nothing, and the step still runs.
      log.warn('ignoring non-overridable wrap step override field(s)', {
        project: projectName,
        stepId: step.id,
        fields: resolution.rejected.join(', ')
      });
    }

    if (!resolution.enabled) {
      // A disabled step reports a skip rather than vanishing from the run.
      // A step absent from the results reads as a pipeline that never had it,
      // which is how a wrap ends up claiming work it did not do.
      log.info('wrap step disabled by project config', { project: projectName, stepId: step.id });
      const reason = 'disabled for this project in wrap step settings';
      const skipped = {
        stepId: step.id,
        kind: step.kind,
        status: 'skipped',
        output: { reason, detail: reason },
        blockers: []
      };
      runState.results.push(skipped);
      _notifyStepEvent(options, projectName, { type: EV.STEP_DONE, ...skipped, halted: false });
      continue;
    }

    _notifyStepEvent(options, projectName, {
      type: EV.STEP_START, stepId: step.id, kind: step.kind, pastCancelBoundary
    });

    const handler = STEP_DISPATCH[step.kind];
    let stepResult;
    const resumed = _resumedContentResult(step, runState, options);
    if (resumed) {
      log.info('wrap content step reused from the blocked run this Retry follows', {
        project: projectName, stepId: step.id
      });
      stepResult = resumed;
    } else if (!handler) {
      log.warn('Unknown wrap step kind — skipping', { project: projectName, stepId: step.id, kind: step.kind });
      stepResult = { ...SKIPPED_UNKNOWN_KIND };
    } else {
      const context = _buildStepContext(stepProject, session, step, runState, options);
      // #627 — a fixed content step carries its position so the handler can
      // prepend a "step N of M" header. Ordinal follows run order because the
      // plan was built in run order. Steps absent from the plan (including
      // `index-describe`, which delegates to the handler) get no progress and
      // the handler falls back to a numberless self-identifying header.
      const planIdx = aiContentPlan.indexOf(step.id);
      if (planIdx >= 0) {
        context.aiContentProgress = { ordinal: planIdx + 1, total: aiContentPlan.length };
      }
      try {
        stepResult = await handler.run(context);
      } catch (err) {
        log.error('Step handler threw', { project: projectName, stepId: step.id, kind: step.kind, error: err.message });
        // Throws record as `status:'blocked'` regardless of the step's
        // `blocker` field — the step's own outcome was unsuccessful — but
        // the pipeline-halt check below still respects `step.blocker ===
        // true`. So a thrown error on a `blocker:false` step leaves
        // `blockedAt: null` (pipeline `ok: true`) even though the step's
        // result reads `status: 'blocked'`. Aggregators wanting "did the
        // pipeline halt?" must check `blockedAt`, not scan
        // `results[].status` (#139 Chunk 3 Critic nit).
        stepResult = {
          ok: false,
          status: 'blocked',
          output: null,
          blockers: [`${step.kind} threw: ${err.message}`]
        };
      }
    }

    const recorded = {
      stepId: step.id,
      kind: step.kind,
      status: stepResult.status,
      output: stepResult.output,
      blockers: stepResult.blockers || [],
      // #1685 — carried only when a step actually measured delivery, so every
      // step that never asks the question stays the exact shape it was. A step
      // that DID ask must not have the answer dropped here: the drawer needs to
      // tell "the prompt never became a task" from "the model is slow", and
      // that distinction is the whole point of measuring it.
      ...(stepResult.deliveryOutcome ? { deliveryOutcome: stepResult.deliveryOutcome } : {}),
      // The reason rides with the outcome; a word without its cause is what made
      // one drawer sentence speak for four different situations.
      ...(stepResult.deliveryReason ? { deliveryReason: stepResult.deliveryReason } : {})
    };
    runState.results.push(recorded);

    // Blocker semantics:
    //   - `blocker === true`   → halt on any !ok
    //   - `blocker === "errors-only"` → halt on !ok (handler decides
    //                                    when "errors" tripped, by
    //                                    returning ok:false). Lint uses
    //                                    this to distinguish errors
    //                                    (exit ≠ 0 → ok:false) from
    //                                    warnings (exit 0 → ok:true).
    //   - anything else (false, undefined, ...) → never halt
    if ((step.blocker === true || step.blocker === 'errors-only') && !stepResult.ok) {
      blockedAt = step.id;
    }
    // #1707 — a cancel accepted while this step ran wins over the step's halt:
    // the operator asked the run to stop, so it ends cancelled, and the step's
    // own blocked result stays in the results for them to read. Only before the
    // boundary, where a cancel can have been accepted at all.
    if (blockedAt === step.id && !pastCancelBoundary
        && typeof options.isCancelRequested === 'function' && options.isCancelRequested() === true) {
      blockedAt = null;
      cancelledAt = stepIndex + 1 < pipelineSteps.length ? pipelineSteps[stepIndex + 1].id : step.id;
      log.info('wrap run cancelled over a halting step', { project: projectName, halted: step.id, stoppedBefore: cancelledAt });
    }

    // #185 — the step's outcome, after the halt decision so `halted` is a
    // fact, not a forecast. `step-blocked` follows the step's own `ok`, the
    // way the result row's `status` does; whether the pipeline stopped is
    // the separate `halted` flag (see the thrown-handler note above).
    _notifyStepEvent(options, projectName, {
      type: stepResult.ok ? EV.STEP_DONE : EV.STEP_BLOCKED,
      ...recorded,
      halted: blockedAt === step.id
    });
  }

  // Read commitSha from the commit step's output (Chunk 9). The runner
  // doesn't hardcode the step ID — any step whose result `output`
  // exposes a string `commitSha` populates the top-level field, so a
  // future pipeline with a renamed commit step still surfaces the
  // SHA without a runner edit. On a pipeline that halted before
  // reaching commit, or on a clean session that skipped commit, this
  // stays `null`.
  let commitSha = null;
  for (const r of runState.results) {
    if (r.output && typeof r.output.commitSha === 'string' && r.output.commitSha) {
      commitSha = r.output.commitSha;
      break;
    }
  }

  return {
    ok: blockedAt === null && cancelledAt === null,
    blockedAt,
    // #1707 — set only when an operator's cancel stopped the run. Distinct from
    // `blockedAt`: nothing failed, so there is nothing to Retry or Skip.
    cancelledAt,
    results: runState.results,
    commitSha,
    // #1738 — the capability this run resolved and what it allowed.
    methodology,
    methodologyAuthority,
    // Filled by the `summary-derive` ai-content step in Chunk 5; null until then.
    summary: null,
    error: null
  };
}

/**
 * The previous run's result this step will reuse on a Retry, or null (#1404).
 *
 * ONE predicate for "will this step be reused", read by both the runner and the
 * `step N of M` prompt planner (`_planAiContentPrompts`). If the planner counted
 * a reused step, a Retry's only real prompt would announce itself as "step 3 of
 * 3" to an AI that never saw steps 1 and 2 — inviting exactly the "already
 * done" reasoning this fix exists to stop.
 *
 * A skip wins over reuse, under the same conditions the handler honours it
 * (#3763, `aiContentStep.isSkippedByOption`): the drawer's "Skip & note" for
 * a step that declares `allowOverride`, or `tc wrap --skip-ai`'s blanket
 * boolean for every ai-content step.
 *
 * @param {object} step - Override-resolved step spec
 * @param {object} options - Runner options (reads `resumeFrom`, `skipAiContent`)
 * @returns {{output: object, capturedAt: number}|null}
 */
function _resumePrior(step, options) {
  if (step.kind !== 'ai-content') return null;
  const resumeFrom = options && options.resumeFrom;
  if (!resumeFrom || !Object.prototype.hasOwnProperty.call(resumeFrom, step.id)) return null;
  const prior = resumeFrom[step.id];
  if (!prior || !prior.output) return null;
  // #3763: recognizes both shapes `skipAiContent` can take -- see
  // `aiContentStep.isSkippedByOption`.
  if (aiContentStep.isSkippedByOption(step, options.skipAiContent)) return null;
  return prior;
}

/**
 * One step's entry in the `run-start` shape (#185, #1515).
 *
 * `reused: true` is set exactly when the loop will reuse the step, through the
 * same override resolution and the same `_resumePrior` predicate the loop and
 * the prompt planner read — a drawer told "will reuse" for a step that then
 * re-prompts would be a false report. A step disabled by project config is
 * never reused (the loop skips it before asking). Absent otherwise, so a run
 * with nothing to reuse announces the same shape it always did.
 *
 * @param {object} baseStep - Step spec from the default pipeline
 * @param {object|null} stepOverrides - The project's wrap step overrides
 * @param {object} options - Runner options (reads `resumeFrom`, `skipAiContent`)
 * @returns {{stepId: string, kind: string, reused?: true}}
 */
function _runStartEntry(baseStep, stepOverrides, options) {
  const entry = { stepId: baseStep.id, kind: baseStep.kind };
  const resolution = wrapStepOverrides.resolveStep(baseStep, stepOverrides);
  if (resolution.enabled && _resumePrior(resolution.step, options)) entry.reused = true;
  return entry;
}

/**
 * The reused result for one content step on a Retry, or null to run it (#1404).
 *
 * Restores the step's staged capture exactly as the handler would have staged
 * it, so the commit and continuity steps downstream cannot tell a reused
 * capture from a fresh one — and marks the result `resumed`, which the wrap
 * drawer's row detail shows (`public/wrap-drawer.js#deriveDetail`). An operator's "Skip & note" for the step wins over reuse:
 * that is a newer instruction than the capture.
 *
 * @param {object} step - Override-resolved step spec
 * @param {{staged: object}} runState - Mutable run state
 * @param {object} options - Runner options (reads `resumeFrom`, `skipAiContent`)
 * @returns {{ok: true, status: 'done', output: object, blockers: string[]}|null}
 */
function _resumedContentResult(step, runState, options) {
  const prior = _resumePrior(step, options);
  if (!prior) return null;
  runState.staged[step.id] = aiContentStep.stagedFromOutput(prior.output);
  return {
    ok: true,
    status: 'done',
    output: { ...prior.output, resumed: true, capturedAt: prior.capturedAt },
    blockers: []
  };
}

/**
 * Deliver one progress event to `options.onStepEvent` (#185), swallowing a
 * throwing hook: the live drawer is a spectator, and a spectator must never
 * be able to change what it watches.
 * One site, so the swallow rule cannot be forgotten at the fourth emit.
 *
 * @param {object} options - Runner options (reads `onStepEvent`)
 * @param {string} projectName - For the warn line
 * @param {{type: string}} event - Event payload
 * @returns {void}
 */
function _notifyStepEvent(options, projectName, event) {
  if (!options || typeof options.onStepEvent !== 'function') return;
  try {
    options.onStepEvent(event);
  } catch (err) { // prawduct:allow prawduct/broad-except -- progress hook must never alter pipeline outcome; error is logged, not swallowed silently
    log.warn('onStepEvent hook threw — continuing pipeline', { project: projectName, type: event.type, stepId: event.stepId, error: err.message });
  }
}

/**
 * Build a fail-fast result for the runner's preflight errors (missing
 * project, schema absent). Returns the same shape
 * as a successful run so the frontend doesn't need to special-case the
 * preflight-failure path.
 * @param {string} error - Human-readable preflight failure reason
 * @returns {object}
 */
function _failResult(error) {
  return {
    ok: false,
    blockedAt: null,
    results: [],
    commitSha: null,
    summary: null,
    error
  };
}

/**
 * Test seams. `resolveScope` runs git and tmux probes against the project, which a
 * unit harness replaces with a fixed scope.
 */
const _internal = {
  resolveScope: (project, session) => wrapScope.resolve(project, session)
};

module.exports = {
  _internal,
  STEP_STATUSES,
  RESUME_WINDOW_MS,
  resumableContentResults,
  runWrapPipeline,
  cancelBoundaryIndex,
  methodologyAuthorityOf,
  STEP_DISPATCH,
  _planAiContentPrompts
};
