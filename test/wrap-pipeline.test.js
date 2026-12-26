'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { initRepo } = require('./_temp-repo');
const { cleanLaunchScope } = require('./_wrap-scope-fixture');
const { setLevel, getLevel, setConsoleStream } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const wrapDefaultPipeline = require('../lib/wrap-default-pipeline');
const wrapPipeline = require('../lib/wrap-pipeline');
const defaultPipeline = require('../lib/wrap-default-pipeline');

/**
 * Replace every real step handler with a no-op for the duration of one test.
 *
 * Derived from `STEP_DISPATCH` rather than transcribed, because a kind missing
 * from a hand-kept roster does not fail — it lets that step's REAL handler run
 * inside a unit test that believes it patched everything. Three copies of this
 * list had already fallen behind the dispatch table, so the roster reads from
 * whatever produces it (the same fix `CANONICAL_KINDS` took).
 *
 * @param {object} mod - The `lib/wrap-pipeline` module whose table to patch
 * @param {string[]} [except] - Kinds to leave alone, for a test that installs
 *   its own stub for one step and needs every OTHER step out of the way
 * @returns {function(): void} Restores every patched entry
 */
function stubRealHandlers(mod, except = []) {
  const noopRun = async () => ({ ok: true, status: 'done', output: null, blockers: [] });
  const originals = {};
  for (const kind of Object.keys(mod.STEP_DISPATCH)) {
    if (except.includes(kind)) continue;
    originals[kind] = mod.STEP_DISPATCH[kind];
    mod.STEP_DISPATCH[kind] = { run: noopRun };
  }
  return () => {
    for (const [kind, handler] of Object.entries(originals)) mod.STEP_DISPATCH[kind] = handler;
  };
}

/**
 * Run `fn` with the code-owned pipeline temporarily replaced by a mutated
 * deep copy — the seam tests use to synthesize variant pipelines now that
 * the runner no longer reads methodology templates.
 * @param {(steps: object[]) => void} mutate - Mutates the copied steps in place
 * @param {() => Promise<void>} fn
 */
async function withPipelineVariant(mutate, fn) {
  const pristine = defaultPipeline._internal.pipeline;
  const variant = JSON.parse(JSON.stringify(pristine));
  mutate(variant.steps);
  defaultPipeline._internal.pipeline = variant;
  try {
    await fn();
  } finally {
    defaultPipeline._internal.pipeline = pristine;
  }
}

describe('wrap-pipeline (#139 Chunk 3)', () => {
  let tmpDir;
  let projectPath;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wrap-pipeline-'));
    store._setBasePath(tmpDir);
    store.init();

    projectPath = path.join(tmpDir, 'pipeline-test');
    fs.mkdirSync(projectPath, { recursive: true });
    store.projects.create({
      name: 'pipeline-test',
      path: projectPath
    });
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('STEP_DISPATCH', () => {
    it('covers every step kind referenced by the contract (ADR 0002 dispatch table)', () => {
      const expected = [
        'preflight', 'session-files', 'pr-check', 'pr-merge', 'lint', 'test',
        'ai-content', 'priming-roll', 'version-bump', 'features-toc', 'project-map', 'index-describe', 'commit'
      ];
      for (const kind of expected) {
        assert.ok(wrapPipeline.STEP_DISPATCH[kind],
          `dispatch table must have a handler for kind="${kind}" (ADR 0002 step-kind table)`);
        assert.equal(typeof wrapPipeline.STEP_DISPATCH[kind].run, 'function',
          `handler for "${kind}" must expose async run(context)`);
      }
    });

    it('covers every kind the code-owned pipeline references', () => {
      // Cross-pin: anything the shipped pipeline references must dispatch.
      // If a future pipeline change adds a new kind, this test fails until
      // the dispatch table catches up.
      const kinds = new Set(defaultPipeline.steps().map((s) => s.kind));
      for (const kind of kinds) {
        assert.ok(wrapPipeline.STEP_DISPATCH[kind],
          `pipeline references kind="${kind}" but no handler exists`);
      }
    });
  });

  describe('#1685 delivery outcome threading', () => {
    it('carries a step\'s deliveryOutcome into results, and omits it where none was measured', async () => {
      // The receipt is worthless if the pipeline drops it: the drawer has to
      // tell "the prompt never became a task" from "the model is slow", and
      // this boundary is where that answer would silently disappear. It did
      // disappear when the receipt was first wired — `recorded` listed its
      // fields explicitly, so a field nobody added here was simply gone.
      const restoreHandlers = stubRealHandlers(wrapPipeline);
      const kinds = Object.keys(wrapPipeline.STEP_DISPATCH);
      const measuredKind = kinds[0];
      wrapPipeline.STEP_DISPATCH[measuredKind] = {
        run: async () => ({
          ok: true, status: 'done', output: null, blockers: [],
          deliveryOutcome: 'accepted', deliveryReason: 'the engine is working (turn-in-flight)'
        })
      };
      try {
        const result = await wrapPipeline.runWrapPipeline('pipeline-test');
        const measured = result.results.filter((r) => r.kind === measuredKind);
        assert.ok(measured.length > 0, 'the patched kind should have run at least once');
        for (const row of measured) {
          assert.equal(row.deliveryOutcome, 'accepted');
          // The reason crosses the SAME explicit-field-list hop that dropped the
          // outcome once. Unasserted, deleting either line leaves this green.
          assert.equal(row.deliveryReason, 'the engine is working (turn-in-flight)');
        }

        // Absent, not null, on every step that never asked — so no existing
        // consumer sees a new field appear on results it already reads.
        const unmeasured = result.results.filter((r) => r.kind !== measuredKind);
        for (const row of unmeasured) {
          assert.equal(Object.prototype.hasOwnProperty.call(row, 'deliveryOutcome'), false,
            `step ${row.stepId} should not carry deliveryOutcome`);
          assert.equal(Object.prototype.hasOwnProperty.call(row, 'deliveryReason'), false,
            `step ${row.stepId} should not carry deliveryReason`);
        }
      } finally { restoreHandlers(); }
    });
  });

  describe('runWrapPipeline — no-op stubs', () => {
    it('runs all stubs end-to-end and returns ok:true', async () => {
      // Chunks 4+ replaced no-op stubs with real handlers (lint, test,
      // ai-content, priming-roll, pr-check, commit) that
      // require live OS state (a configured command, a tmux session, a
      // git repo, etc). To keep this regression test focused on the
      // *runner skeleton* — "the pipeline can iterate every step end-to-
      // end and aggregate results" — we monkey-patch every real-handler
      // dispatch entry to the canonical no-op result for this test only.
      // The real-handler behavior is covered by per-handler describes
      // below.
      const restoreHandlers = stubRealHandlers(wrapPipeline);

      try {
        const result = await wrapPipeline.runWrapPipeline('pipeline-test');
        assert.equal(result.ok, true);
        assert.equal(result.blockedAt, null);
        assert.equal(result.commitSha, null);
        assert.equal(result.summary, null);
        assert.equal(result.error, null);
        // Counted off the shared pipeline, never written out: the step list
        // has grown six times since this assertion was written, and each
        // time the literal it used to carry went stale before the code did.
        assert.equal(result.results.length, defaultPipeline.steps().length, 'every pipeline step reports a result');
        for (const stepResult of result.results) {
          assert.equal(stepResult.status, 'done');
          assert.deepStrictEqual(stepResult.blockers, []);
        }
      } finally {
        restoreHandlers();
      }
    });

    it('stubbing leaves no real handler in the dispatch table', () => {
      // The hazard the derived roster removes: a kind missing from a
      // hand-kept list does not fail, it lets that step's REAL handler run
      // inside a unit test that believes it patched everything — for
      // `preflight` that means spawning `prawduct-hook`. Assert the property
      // rather than the list, so this cannot go stale the way three
      // transcribed rosters did. Mutation this catches: narrowing the helper
      // back to any fixed set of kinds.
      const before = { ...wrapPipeline.STEP_DISPATCH };
      const restore = stubRealHandlers(wrapPipeline);
      try {
        const unstubbed = Object.keys(wrapPipeline.STEP_DISPATCH)
          .filter((kind) => wrapPipeline.STEP_DISPATCH[kind] === before[kind]);
        assert.deepEqual(unstubbed, [], 'every dispatch entry must be stubbed');
      } finally {
        restore();
      }
      assert.deepEqual(wrapPipeline.STEP_DISPATCH, before, 'and restored exactly');
    });

    it('an excepted kind is the only one left real', () => {
      const before = { ...wrapPipeline.STEP_DISPATCH };
      const restore = stubRealHandlers(wrapPipeline, ['commit']);
      try {
        assert.equal(wrapPipeline.STEP_DISPATCH['commit'], before['commit'],
          'the caller installs its own stub for this one');
        assert.notEqual(wrapPipeline.STEP_DISPATCH['preflight'], before['preflight'],
          'and every other kind is out of the way — preflight spawns a process if it is not');
      } finally {
        restore();
      }
      assert.deepEqual(wrapPipeline.STEP_DISPATCH, before);
    });

    it('preserves step ID order from the code-owned pipeline', async () => {
      const result = await wrapPipeline.runWrapPipeline('pipeline-test');
      assert.deepStrictEqual(
        result.results.map((r) => r.stepId),
        defaultPipeline.steps().map((s) => s.id),
        'the runner walks the code-owned list in its declared order'
      );
    });

    it('attaches `kind` to each result for the multi-step UI (Chunk 10)', async () => {
      const result = await wrapPipeline.runWrapPipeline('pipeline-test');
      const kinds = result.results.map((r) => r.kind);
      assert.deepStrictEqual(kinds, defaultPipeline.steps().map((s) => s.kind),
        'each result carries its step\'s kind, in pipeline order');
    });

    it('runner is transactionally inert — every stub receives an empty staged scratch and no step writes to it', async () => {
      // Inertness pin (Chunk 3 Critic nit #1). Real handlers in
      // Chunks 4–9 will write to `context.staged`; the `commit` step
      // in Chunk 9 will flush. Until then `staged` must stay {} after
      // every step. We capture the live reference each stub sees and
      // assert the post-run state.
      const capturedStaged = [];
      // Patch every kind the pipeline actually uses (incl. `continuity-write`, CC-1,
      // `project-map`, PIDX slice 3, and `handoff-stage`, Train 21 #1585) so the
      // inertness check captures every step rather than letting a real handler run
      // mid-test. This roster is hand-maintained: a kind missing here runs for real,
      // and the count assertion below is what catches that.
      const wrapKinds = ['preflight', 'session-files', 'pr-check', 'pr-merge', 'lint', 'test', 'ai-content', 'learnings-db-write', 'rule-proposal', 'priming-roll', 'version-bump', 'features-toc', 'project-map', 'index-describe', 'commit', 'continuity-write', 'handoff-stage'];
      const originals = {};
      for (const kind of wrapKinds) {
        originals[kind] = wrapPipeline.STEP_DISPATCH[kind];
        wrapPipeline.STEP_DISPATCH[kind] = {
          run: async (ctx) => {
            capturedStaged.push(ctx.staged);
            return { ok: true, status: 'done', output: null, blockers: [] };
          }
        };
      }

      try {
        await wrapPipeline.runWrapPipeline('pipeline-test');
        assert.equal(capturedStaged.length, defaultPipeline.steps().length, 'every pipeline step receives a context');
        // All captured references must be the SAME object (single-transaction
        // shared scratch) AND must remain {} (no step wrote to it).
        for (let i = 0; i < capturedStaged.length; i++) {
          assert.deepStrictEqual(capturedStaged[i], {},
            `step ${i} must observe an empty staged scratch`);
          assert.strictEqual(capturedStaged[i], capturedStaged[0],
            `step ${i} must share the same staged reference as step 0 (single-transaction)`);
        }
      } finally {
        for (const kind of wrapKinds) {
          wrapPipeline.STEP_DISPATCH[kind] = originals[kind];
        }
      }
    });

  });

  // #185 — `options.onStepEvent` is the richer feed behind the live wrap
  // drawer: the run's shape first, then each step's start and settle.
  describe('runWrapPipeline — onStepEvent (#185)', () => {
    const wrapKinds = ['preflight', 'session-files', 'pr-check', 'pr-merge', 'lint', 'test', 'ai-content', 'learnings-db-write', 'rule-proposal', 'priming-roll', 'version-bump', 'features-toc', 'project-map', 'index-describe', 'commit', 'continuity-write', 'handoff-stage'];

    /**
     * Stub every dispatch handler with `decide(stepId)` and run the pipeline
     * collecting events; restores the handlers whatever happens.
     * @param {(stepId: string) => object} decide - Handler result per step id
     * @param {object} [extraOptions] - Merged into the run options
     * @returns {Promise<{events: object[], result: object}>}
     */
    async function runCollecting(decide, extraOptions) {
      const originals = {};
      for (const kind of wrapKinds) {
        originals[kind] = wrapPipeline.STEP_DISPATCH[kind];
        wrapPipeline.STEP_DISPATCH[kind] = { run: async (ctx) => decide(ctx.step.id) };
      }
      const events = [];
      try {
        const result = await wrapPipeline.runWrapPipeline('pipeline-test', {
          onStepEvent: (ev) => events.push(ev),
          ...(extraOptions || {})
        });
        return { events, result };
      } finally {
        for (const kind of wrapKinds) wrapPipeline.STEP_DISPATCH[kind] = originals[kind];
      }
    }

    it('emits run-start with every step, then step-start/step-done per step, in run order', async () => {
      const { events } = await runCollecting(() => ({ ok: true, status: 'done', output: { n: 1 }, blockers: [] }));
      const ids = defaultPipeline.steps().map((s) => s.id);
      assert.equal(events[0].type, 'run-start');
      assert.deepStrictEqual(events[0].steps.map((s) => s.stepId), ids, 'the shape names every step up front');
      assert.equal(typeof events[0].steps[0].kind, 'string');
      const expected = [];
      for (const id of ids) expected.push(['step-start', id], ['step-done', id]);
      assert.deepStrictEqual(events.slice(1).map((e) => [e.type, e.stepId]), expected,
        'each step starts before it settles, and no step settles before the previous one did');
      const done = events.find((e) => e.type === 'step-done');
      assert.equal(done.status, 'done');
      assert.deepStrictEqual(done.output, { n: 1 }, 'the settle event carries what the drawer row renders');
      assert.equal(done.halted, false);
      assert.ok(!events.some((e) => e.type === 'run-done'), 'run-done is the registry\'s to append — the runner does not know the outer result');
    });

    it('a step disabled by project config settles as a skipped step-done, with no step-start', async () => {
      // The live drawer draws one row per step of `run-start`'s shape, so a
      // disabled step that never settles leaves a row stuck on "pending" for
      // the whole wrap. Deleting this emit left the suite green: every other
      // case here runs the default pipeline, where nothing is disabled.
      const load = store.projectConfig.load;
      store.projectConfig.load = () => ({ wrapStepOverrides: { 'features-toc': { enabled: false } } });
      try {
        const { events } = await runCollecting(() => ({ ok: true, status: 'done', output: null, blockers: [] }));
        const forStep = events.filter((e) => e.stepId === 'features-toc');
        assert.deepStrictEqual(forStep.map((e) => e.type), ['step-done'],
          'a step that never ran must still settle — and must not claim it started');
        assert.equal(forStep[0].status, 'skipped');
        assert.equal(forStep[0].halted, false);
        assert.match(forStep[0].output.reason, /disabled for this project/);
        // Every step of the run-start shape reaches a terminal event, which is
        // the property the drawer actually depends on.
        const shape = events[0].steps.map((st) => st.stepId);
        const settled = events.filter((e) => e.type === 'step-done' || e.type === 'step-blocked').map((e) => e.stepId);
        assert.deepStrictEqual(settled, shape, 'no row is left pending at the end of a completed run');
      } finally {
        store.projectConfig.load = load;
      }
    });

    it('a halting failure is step-blocked with halted:true, and no event fires for the pending steps after it', async () => {
      const { events, result } = await runCollecting((id) => (
        id === 'changelog-update'
          ? { ok: false, status: 'blocked', output: null, blockers: ['stub block'] }
          : { ok: true, status: 'done', output: null, blockers: [] }
      ));
      assert.equal(result.blockedAt, 'changelog-update');
      const types = events.map((e) => [e.type, e.stepId || null]);
      assert.deepStrictEqual(types, [
        ['run-start', null],
        ['step-start', 'preflight'], ['step-done', 'preflight'],
        ['step-start', 'session-files'], ['step-done', 'session-files'],
        ['step-start', 'open-pr-check'], ['step-done', 'open-pr-check'],
        ['step-start', 'changelog-update'], ['step-blocked', 'changelog-update']
      ]);
      const blocked = events[events.length - 1];
      assert.equal(blocked.halted, true);
      assert.deepStrictEqual(blocked.blockers, ['stub block']);
      assert.equal(result.results.length, defaultPipeline.steps().length, 'the result still reports every step (pending after the halt)');
    });

    it('a non-halting failure is step-blocked with halted:false and the run carries on', async () => {
      // preflight is `blocker:false` in the shipped pipeline.
      assert.equal(defaultPipeline.steps().find((s) => s.id === 'preflight').blocker, false,
        'this test needs a non-halting step; pick another if preflight becomes a blocker');
      const { events, result } = await runCollecting((id) => (
        id === 'preflight'
          ? { ok: false, status: 'blocked', output: null, blockers: ['gates unmet'] }
          : { ok: true, status: 'done', output: null, blockers: [] }
      ));
      assert.equal(result.blockedAt, null);
      const blocked = events.find((e) => e.type === 'step-blocked');
      assert.equal(blocked.stepId, 'preflight');
      assert.equal(blocked.halted, false, 'the drawer must not paint a non-halting failure as the pipeline stopping');
      assert.ok(events.some((e) => e.type === 'step-start' && e.stepId === 'commit'), 'later steps still ran');
    });

    it('a throwing onStepEvent hook never alters the outcome', async () => {
      const { result } = await runCollecting(
        () => ({ ok: true, status: 'done', output: null, blockers: [] }),
        { onStepEvent: () => { throw new Error('spectator exploded'); } }
      );
      assert.equal(result.ok, true);
      assert.equal(result.results.length, defaultPipeline.steps().length);
    });
  });

  describe('resumableContentResults — what a Retry may reuse (#1404)', () => {
    const NOW = 10_000_000;
    const SESSION = 7;
    /** A finished, blocked run whose memory-update captured. */
    const blockedRun = (over = {}) => ({
      runId: 'run-1',
      running: false,
      sessionId: SESSION,
      finishedAt: NOW - 60_000,
      result: {
        pipelineResult: {
          ok: false,
          blockedAt: 'commit',
          commitSha: null,
          results: [
            { stepId: 'changelog-update', kind: 'ai-content', status: 'done', output: { capturedText: 'edited', parsedFields: null } },
            { stepId: 'version-bump', kind: 'version-bump', status: 'done', output: { capturedText: 'not content' } },
            { stepId: 'learnings-capture', kind: 'ai-content', status: 'skipped', output: { capturedText: 'x' } },
            { stepId: 'memory-update', kind: 'ai-content', status: 'done', output: { capturedText: '## Summary\nx', parsedFields: { summary: 'x' } } },
            { stepId: 'commit', kind: 'commit', status: 'blocked', output: null }
          ],
          ...over.pipelineResult
        }
      },
      ...over.run
    });
    const decide = (run, opts = {}) => wrapPipeline.resumableContentResults(run, { sessionId: SESSION, now: NOW, ...opts });
    const r = (run, opts) => decide(run, opts).results;

    it('says WHY nothing was reused, for every refusal — a silent re-prompt is otherwise untraceable', () => {
      const cases = [
        [null, /no previous run/],
        [{ runId: null, sessionId: null, running: false, finishedAt: null, result: null }, /no previous run/],
        [blockedRun({ run: { running: true } }), /still in flight/],
        [blockedRun({ run: { sessionId: SESSION + 1 } }), /another session/],
        [blockedRun({ run: { setAside: true } }), /set aside/],
        [blockedRun({ pipelineResult: { commitSha: 'abc' } }), /committed/],
        [blockedRun({ pipelineResult: { ok: true, blockedAt: null } }), /did not halt/],
        [blockedRun({ run: { finishedAt: NOW - wrapPipeline.RESUME_WINDOW_MS - 1 } }), /older than the resume window/]
      ];
      for (const [run, reason] of cases) {
        const d = decide(run);
        assert.equal(d.results, null);
        assert.match(d.reason, reason);
      }
      assert.match(decide(blockedRun()).reason, /reusing 2 captured content steps/);
    });

    it('reuses only ai-content steps that finished done with a capture', () => {
      const out = r(blockedRun());
      assert.deepEqual(Object.keys(out).sort(), ['changelog-update', 'memory-update']);
      assert.equal(out['memory-update'].output.parsedFields.summary, 'x');
    });

    it('reuses nothing from ANOTHER session — the #840 hazard', () => {
      assert.equal(r(blockedRun(), { sessionId: SESSION + 1 }), null);
      assert.equal(r(blockedRun({ run: { sessionId: null } })), null);
    });

    it('reuses nothing from a run that committed, succeeded, or did not halt', () => {
      assert.equal(r(blockedRun({ pipelineResult: { commitSha: 'abc123' } })), null);
      assert.equal(r(blockedRun({ pipelineResult: { ok: true, blockedAt: null } })), null);
      assert.equal(r(blockedRun({ pipelineResult: { blockedAt: null } })), null);
    });

    it('reuses nothing from a run still in flight, or with no record at all', () => {
      assert.equal(r(blockedRun({ run: { running: true } })), null);
      assert.equal(r(null), null);
      assert.equal(r({ runId: 'x', running: false, sessionId: SESSION, finishedAt: null, result: null }), null);
    });

    it('lets a capture expire RESUME_WINDOW_MS after it was captured', () => {
      const old = blockedRun({ run: { finishedAt: NOW - wrapPipeline.RESUME_WINDOW_MS - 1 } });
      assert.equal(r(old), null);
      const edge = blockedRun({ run: { finishedAt: NOW - wrapPipeline.RESUME_WINDOW_MS } });
      assert.ok(r(edge));
    });

    it('measures a re-resumed capture from its ORIGINAL capture time, so retries cannot keep it alive', () => {
      const run = blockedRun({ run: { finishedAt: NOW - 1000 } });
      run.result.pipelineResult.results[3].output.capturedAt = NOW - wrapPipeline.RESUME_WINDOW_MS - 1;
      const out = r(run);
      assert.equal(out['memory-update'], undefined, 'an old capture re-offered by a recent retry must expire');
      assert.ok(out['changelog-update'], 'a step with no carried capture time is measured from the run');
    });
  });

  describe('runWrapPipeline — a Retry reuses captured content steps (#1404)', () => {
    it('does not re-run a resumable content step, and stages its capture as the handler would', async () => {
      const restore = stubRealHandlers(wrapPipeline, ['ai-content']);
      const original = wrapPipeline.STEP_DISPATCH['ai-content'];
      const ran = [];
      const stagedSeen = {};
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async (ctx) => {
          ran.push(ctx.step.id);
          stagedSeen[ctx.step.id] = JSON.parse(JSON.stringify(ctx.staged));
          ctx.staged[ctx.step.id] = { capturedText: 'fresh', parsedFields: null };
          return { ok: true, status: 'done', output: { capturedText: 'fresh', parsedFields: null }, blockers: [] };
        }
      };
      try {
        const capturedAt = Date.now() - 1000;
        const result = await wrapPipeline.runWrapPipeline('pipeline-test', {
          resumeFrom: {
            'memory-update': { output: { capturedText: '## Summary\nold', parsedFields: { summary: 'old' } }, capturedAt }
          }
        });
        assert.ok(!ran.includes('memory-update'), 'THE PIN: a captured step must not be re-prompted on Retry');
        assert.ok(ran.includes('changelog-update'), 'a step with nothing to reuse still runs');
        const mu = result.results.find((x) => x.stepId === 'memory-update');
        assert.equal(mu.status, 'done');
        assert.equal(mu.output.resumed, true, 'the record says the result was reused, not freshly captured');
        assert.equal(mu.output.capturedAt, capturedAt);
        assert.equal(mu.output.parsedFields.summary, 'old');
      } finally {
        wrapPipeline.STEP_DISPATCH['ai-content'] = original;
        restore();
      }
    });

    it('restores the staged capture downstream steps read', async () => {
      const restore = stubRealHandlers(wrapPipeline);
      let stagedAtCommit = null;
      wrapPipeline.STEP_DISPATCH.commit = {
        run: async (ctx) => {
          stagedAtCommit = JSON.parse(JSON.stringify(ctx.staged));
          return { ok: true, status: 'done', output: null, blockers: [] };
        }
      };
      try {
        await wrapPipeline.runWrapPipeline('pipeline-test', {
          resumeFrom: { 'memory-update': { output: { capturedText: 'raw', parsedFields: { summary: 's' } }, capturedAt: Date.now() } }
        });
        assert.deepEqual(stagedAtCommit['memory-update'], { capturedText: 'raw', parsedFields: { summary: 's' } });
      } finally {
        restore();
      }
    });

    it('does not count a reused step in the "step N of M" header — the Retry\'s only prompt is step 1 of 1', async () => {
      const restore = stubRealHandlers(wrapPipeline, ['ai-content']);
      const original = wrapPipeline.STEP_DISPATCH['ai-content'];
      const progress = {};
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async (ctx) => {
          progress[ctx.step.id] = ctx.aiContentProgress;
          return { ok: true, status: 'done', output: { capturedText: 'fresh', parsedFields: null }, blockers: [] };
        }
      };
      try {
        const now = Date.now();
        await wrapPipeline.runWrapPipeline('pipeline-test', {
          resumeFrom: {
            'changelog-update': { output: { capturedText: 'a', parsedFields: null }, capturedAt: now },
            'release-recommendation': { output: { capturedText: 'r', parsedFields: null }, capturedAt: now },
            'learnings-capture': { output: { capturedText: 'b', parsedFields: null }, capturedAt: now }
          }
        });
        assert.deepEqual(progress['memory-update'], { ordinal: 1, total: 1 },
          'an AI told "step 3 of 3" may conclude steps 1 and 2 are already done');
      } finally {
        wrapPipeline.STEP_DISPATCH['ai-content'] = original;
        restore();
      }
    });

    it('an operator "Skip & note" for the step wins over reuse', async () => {
      const restore = stubRealHandlers(wrapPipeline, ['ai-content']);
      const original = wrapPipeline.STEP_DISPATCH['ai-content'];
      const ran = [];
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async (ctx) => { ran.push(ctx.step.id); return { ok: true, status: 'skipped', output: null, blockers: [] }; }
      };
      try {
        const result = await wrapPipeline.runWrapPipeline('pipeline-test', {
          skipAiContent: { 'memory-update': true },
          resumeFrom: { 'memory-update': { output: { capturedText: 'old', parsedFields: null }, capturedAt: Date.now() } }
        });
        assert.ok(ran.includes('memory-update'), 'the handler runs, so it can honour the skip');
        assert.notEqual(result.results.find((x) => x.stepId === 'memory-update').output?.resumed, true);
      } finally {
        wrapPipeline.STEP_DISPATCH['ai-content'] = original;
        restore();
      }
    });

    it('announces in run-start exactly the steps this Retry reuses, before any step moves (#1515)', async () => {
      // The drawer paints run-start's shape as pending rows. Learning a step was
      // reused only when it settles made every Retry look like a fresh wrap.
      const restore = stubRealHandlers(wrapPipeline);
      const events = [];
      try {
        const now = Date.now();
        await wrapPipeline.runWrapPipeline('pipeline-test', {
          onStepEvent: (ev) => events.push(ev),
          skipAiContent: { 'learnings-capture': true },
          resumeFrom: {
            'memory-update': { output: { capturedText: 'm', parsedFields: null }, capturedAt: now },
            'learnings-capture': { output: { capturedText: 'l', parsedFields: null }, capturedAt: now },
            commit: { output: { capturedText: 'x' }, capturedAt: now }
          }
        });
        const start = events[0];
        assert.equal(start.type, 'run-start');
        const reused = start.steps.filter((s) => s.reused === true).map((s) => s.stepId);
        assert.equal(defaultPipeline.steps().find((s) => s.id === 'learnings-capture').allowOverride, true,
          'this test needs a skippable content step; pick another if learnings-capture stops allowing a skip');
        assert.deepStrictEqual(reused, ['memory-update'],
          'the same predicate the loop reads: a skipped-and-noted step and a non-content step are not announced as reused');
        const settled = events.find((e) => e.type === 'step-done' && e.stepId === 'memory-update');
        assert.equal(settled.output.resumed, true, 'what run-start announced is what the step then did');
        for (const s of start.steps) {
          if (s.reused !== true) assert.ok(!('reused' in s), `${s.stepId} carries no reused key when it is not reused`);
        }
      } finally {
        restore();
      }
    });

    it('a run with nothing to reuse announces the plain shape (#1515)', async () => {
      const restore = stubRealHandlers(wrapPipeline);
      const events = [];
      try {
        await wrapPipeline.runWrapPipeline('pipeline-test', { onStepEvent: (ev) => events.push(ev) });
        assert.ok(events[0].steps.every((s) => Object.keys(s).sort().join() === 'kind,stepId'));
      } finally {
        restore();
      }
    });

    it('a step disabled by project config is not announced as reused, even with a capture to reuse (#1515)', async () => {
      const restore = stubRealHandlers(wrapPipeline);
      const load = store.projectConfig.load;
      store.projectConfig.load = () => ({ wrapStepOverrides: { 'memory-update': { enabled: false } } });
      const events = [];
      try {
        await wrapPipeline.runWrapPipeline('pipeline-test', {
          onStepEvent: (ev) => events.push(ev),
          resumeFrom: { 'memory-update': { output: { capturedText: 'm', parsedFields: null }, capturedAt: Date.now() } }
        });
        assert.equal(events[0].steps.find((s) => s.stepId === 'memory-update').reused, undefined);
      } finally {
        store.projectConfig.load = load;
        restore();
      }
    });

    it('never reuses for a non-content step, whatever resumeFrom names', async () => {
      const restore = stubRealHandlers(wrapPipeline);
      let commitRan = false;
      wrapPipeline.STEP_DISPATCH.commit = { run: async () => { commitRan = true; return { ok: true, status: 'done', output: null, blockers: [] }; } };
      try {
        await wrapPipeline.runWrapPipeline('pipeline-test', {
          resumeFrom: { commit: { output: { capturedText: 'x' }, capturedAt: Date.now() } }
        });
        assert.equal(commitRan, true);
      } finally {
        restore();
      }
    });
  });

  describe('runWrapPipeline — preflight errors', () => {
    it('returns ok:false when project does not exist', async () => {
      const result = await wrapPipeline.runWrapPipeline('does-not-exist');
      assert.equal(result.ok, false);
      assert.equal(result.results.length, 0);
      assert.match(result.error, /not found/i);
    });

  });

  describe('runWrapPipeline — block semantics', () => {
    it('halts the pipeline when a blocker:true step returns ok:false', async () => {
      // Inject a failing handler for one kind, restore afterwards. The
      // code-owned pipeline's first ai-content step (changelog-update)
      // ships blocker:true (#328), so no pipeline variant is needed.
      const original = wrapPipeline.STEP_DISPATCH['ai-content'];
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async () => ({ ok: false, status: 'blocked', output: null, blockers: ['simulated lint failure'] })
      };

      try {
        const result = await wrapPipeline.runWrapPipeline('pipeline-test');
        assert.equal(result.ok, false);
        assert.equal(result.blockedAt, 'changelog-update');

        const blockingResult = result.results.find((r) => r.stepId === 'changelog-update');
        assert.equal(blockingResult.status, 'blocked');
        assert.deepStrictEqual(blockingResult.blockers, ['simulated lint failure']);

        // Steps after the blocked step must be marked 'pending'.
        const blockedIdx = result.results.findIndex((r) => r.stepId === 'changelog-update');
        for (let i = blockedIdx + 1; i < result.results.length; i++) {
          assert.equal(result.results[i].status, 'pending',
            `step ${result.results[i].stepId} after block must be pending`);
        }
      } finally {
        wrapPipeline.STEP_DISPATCH['ai-content'] = original;
      }
    });

    it('an unanswered release decision halts at version-bump, before commit, and an answer lets it through (#1492)', async () => {
      const releasePath = path.join(tmpDir, 'release-ask');
      fs.mkdirSync(path.join(releasePath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(releasePath, '.tangleclaw', 'project.json'), JSON.stringify({ releaseMode: 'ask' }));
      fs.writeFileSync(path.join(releasePath, 'version.json'), JSON.stringify({ version: '1.0.0' }));
      fs.writeFileSync(path.join(releasePath, 'CHANGELOG.md'),
        '# Changelog\n\n## [Unreleased]\n\n### Fixed\n- a fix\n\n## [1.0.0] - 2026-09-01\n\n- first\n');
      store.projects.create({ name: 'release-ask', path: releasePath });

      const restore = stubRealHandlers(wrapPipeline, ['version-bump']);
      try {
        const halted = await wrapPipeline.runWrapPipeline('release-ask');
        assert.equal(halted.ok, false);
        assert.equal(halted.blockedAt, 'version-bump');
        const bump = halted.results.find((r) => r.stepId === 'version-bump');
        assert.equal(bump.status, 'needs-operator');
        assert.equal(halted.results.find((r) => r.stepId === 'commit').status, 'pending',
          'the wrap must not commit past a release question nobody answered');

        const held = await wrapPipeline.runWrapPipeline('release-ask', { release: 'hold' });
        assert.equal(held.blockedAt, null);
        assert.equal(held.results.find((r) => r.stepId === 'version-bump').status, 'skipped');
        assert.equal(held.results.find((r) => r.stepId === 'commit').status, 'done');
      } finally {
        restore();
      }
    });

    it('an AI recommendation that disagrees with ready checks halts before commit, and a Hold Retry reuses it (#1492 L2)', async () => {
      const releasePath = path.join(tmpDir, 'release-disagree');
      fs.mkdirSync(path.join(releasePath, '.tangleclaw'), { recursive: true });
      fs.writeFileSync(path.join(releasePath, '.tangleclaw', 'project.json'), JSON.stringify({ releaseMode: 'auto' }));
      fs.writeFileSync(path.join(releasePath, 'version.json'), JSON.stringify({ version: '1.0.0' }));
      fs.writeFileSync(path.join(releasePath, 'CHANGELOG.md'),
        '# Changelog\n\n## [Unreleased]\n\n### Fixed\n- a fix\n\n## [1.0.0] - 2026-09-01\n\n- first\n');
      store.projects.create({ name: 'release-disagree', path: releasePath });

      const restore = stubRealHandlers(wrapPipeline, ['version-bump', 'ai-content']);
      const original = wrapPipeline.STEP_DISPATCH['ai-content'];
      const prompted = [];
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async (ctx) => {
          prompted.push(ctx.step.id);
          if (ctx.step.id !== 'release-recommendation') {
            return { ok: true, status: 'done', output: { capturedText: 'x', parsedFields: null }, blockers: [] };
          }
          const verdict = require('../lib/wrap-steps/ai-content').preconditionVerdict(ctx.step, ctx.project, ctx.options);
          if (!verdict.open) return { ok: true, status: 'skipped', output: { reason: verdict.reason }, blockers: [] };
          return {
            ok: true,
            status: 'done',
            output: {
              capturedText: 'raw',
              parsedFields: { releaseRecommendation: 'hold', operatorIntent: '"saving state before I leave"' },
              capturedAt: Date.now()
            },
            blockers: []
          };
        }
      };
      try {
        const halted = await wrapPipeline.runWrapPipeline('release-disagree');
        assert.equal(halted.blockedAt, 'version-bump');
        const bump = halted.results.find((r) => r.stepId === 'version-bump');
        assert.equal(bump.status, 'needs-operator');
        assert.equal(bump.output.readiness.verdict, 'ready');
        assert.equal(bump.output.disagreement, true);
        assert.match(bump.output.reason, /AI recommends holding: you said "saving state before I leave"/);
        assert.equal(halted.results.find((r) => r.stepId === 'commit').status, 'pending');

        const recResult = halted.results.find((r) => r.stepId === 'release-recommendation');
        prompted.length = 0;
        const held = await wrapPipeline.runWrapPipeline('release-disagree', {
          release: 'hold',
          resumeFrom: { 'release-recommendation': { output: recResult.output, capturedAt: recResult.output.capturedAt } }
        });
        assert.ok(!prompted.includes('release-recommendation'), 'the Retry reuses the recommendation instead of asking again');
        assert.equal(held.blockedAt, null);
        const heldBump = held.results.find((r) => r.stepId === 'version-bump');
        assert.equal(heldBump.status, 'skipped');
        assert.equal(heldBump.output.decidedBy, 'operator');
        assert.equal(heldBump.output.recommendation.value, 'hold');
        assert.equal(held.results.find((r) => r.stepId === 'commit').status, 'done');
      } finally {
        wrapPipeline.STEP_DISPATCH['ai-content'] = original;
        restore();
      }
    });

    it('code-owned pipeline ships blocker:true + allowOverride:true on all 3 content steps (#328)', () => {
      const steps = defaultPipeline.steps();
      const contentIds = ['changelog-update', 'learnings-capture', 'memory-update'];
      for (const id of contentIds) {
        const step = steps.find((s) => s.id === id);
        assert.ok(step, `pipeline must declare the ${id} step`);
        assert.equal(step.kind, 'ai-content');
        assert.equal(step.blocker, true, `${id} must be a blocker so a failure halts before commit`);
        assert.equal(step.allowOverride, true, `${id} must allow the Skip & note override`);
      }
      // commit stays after them so a halt prevents the commit.
      const ids = steps.map((s) => s.id);
      assert.ok(ids.indexOf('memory-update') < ids.indexOf('commit'),
        'commit must come after the content steps for the halt to gate it');
    });

    it('does NOT halt when blocker:false step returns ok:false', async () => {
      // The runner only acts on boolean blocker:true. Enum-style
      // blockers (e.g. "errors-only") are handled inside the handler;
      // a !ok with blocker:false is informational, pipeline continues.
      const original = wrapPipeline.STEP_DISPATCH['ai-content'];
      const origCommit = wrapPipeline.STEP_DISPATCH['commit'];
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async () => ({ ok: false, status: 'done', output: null, blockers: ['informational only'] })
      };
      // Stub the real commit handler — this test's project is not a git repo.
      wrapPipeline.STEP_DISPATCH['commit'] = {
        run: async () => ({ ok: true, status: 'done', output: null, blockers: [] })
      };

      try {
        // The shipped ai-content content steps are blocker:true (#328) —
        // force them blocker:false on a pipeline variant so this test
        // exercises the runner's blocker:false branch (not the default).
        await withPipelineVariant(
          (steps) => steps.filter((s) => s.kind === 'ai-content').forEach((s) => { s.blocker = false; }),
          async () => {
            const result = await wrapPipeline.runWrapPipeline('pipeline-test');
            assert.equal(result.ok, true,
              'pipeline should complete despite a non-blocking failing step');
            assert.equal(result.blockedAt, null);
          }
        );
      } finally {
        wrapPipeline.STEP_DISPATCH['ai-content'] = original;
        wrapPipeline.STEP_DISPATCH['commit'] = origCommit;
      }
    });

    it('catches a handler that throws and treats it as a blocker (with explanatory blocker entry)', async () => {
      const original = wrapPipeline.STEP_DISPATCH['version-bump'];
      wrapPipeline.STEP_DISPATCH['version-bump'] = {
        run: async () => { throw new Error('boom from version-bump'); }
      };
      // `changelog-update` is a blocker:true ai-content step that runs
      // BEFORE version-bump (it must, or the commit flush of version-bump's
      // staged CHANGELOG snapshot would discard the AI's edit). With no live
      // session the real handler blocks there and version-bump would never
      // dispatch, so no-op it to keep this test about the throw-handling
      // contract rather than about step order.
      const originalAi = wrapPipeline.STEP_DISPATCH['ai-content'];
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async () => ({ ok: true, status: 'done', output: null, blockers: [] })
      };

      try {
        // Mark version-bump as blocker:true on a pipeline variant.
        await withPipelineVariant(
          (steps) => { steps.find((s) => s.kind === 'version-bump').blocker = true; },
          async () => {
            const result = await wrapPipeline.runWrapPipeline('pipeline-test');
            assert.equal(result.ok, false);
            assert.equal(result.blockedAt, 'version-bump');
            const blockingResult = result.results.find((r) => r.stepId === 'version-bump');
            assert.equal(blockingResult.status, 'blocked');
            assert.ok(blockingResult.blockers[0].includes('boom from version-bump'),
              'thrown error message must surface in blockers[]');
          }
        );
      } finally {
        wrapPipeline.STEP_DISPATCH['version-bump'] = original;
        wrapPipeline.STEP_DISPATCH['ai-content'] = originalAi;
      }
    });
  });

  describe('runWrapPipeline — unknown kinds', () => {
    it('skips unknown kinds without dispatching (forward-compat with future pipeline changes)', async () => {
      // Stub the real commit handler — this test's project is not a git repo.
      const origCommit = wrapPipeline.STEP_DISPATCH['commit'];
      wrapPipeline.STEP_DISPATCH['commit'] = {
        run: async () => ({ ok: true, status: 'done', output: null, blockers: [] })
      };
      // #328: ai-content content steps are blocker:true and would halt on the
      // real no-tmux handler's ok:false — stub them to isolate the
      // unknown-kind behavior this test actually asserts.
      const origAi = wrapPipeline.STEP_DISPATCH['ai-content'];
      wrapPipeline.STEP_DISPATCH['ai-content'] = {
        run: async () => ({ ok: true, status: 'done', output: null, blockers: [] })
      };

      try {
        // Add an unknown-kind step to a pipeline variant.
        await withPipelineVariant(
          (steps) => steps.unshift({ id: 'future-step', kind: 'not-yet-implemented' }),
          async () => {
            const result = await wrapPipeline.runWrapPipeline('pipeline-test');
            assert.equal(result.ok, true,
              'unknown-kind skip must not block the pipeline');
            const skipped = result.results.find((r) => r.stepId === 'future-step');
            assert.equal(skipped.status, 'skipped');
            assert.deepStrictEqual(skipped.blockers, []);
          }
        );
      } finally {
        wrapPipeline.STEP_DISPATCH['commit'] = origCommit;
        wrapPipeline.STEP_DISPATCH['ai-content'] = origAi;
      }
    });
  });
});

describe('wrap-pipeline step stubs (#139 Chunk 3) — all kinds now real', () => {
  // Stubs that returned the canonical no-op result existed only during
  // the #139 build-out: `lint` + `test` left in Chunk 4; `ai-content`
  // in Chunk 5; `priming-roll` in Chunk 6; `pr-check` in Chunk 8; `commit` in Chunk 9; `version-bump` was
  // the last stub and shipped its real handler in open-queue #3
  // (post-#139). Per-handler real-behavior tests live in their own
  // describe blocks above and below.
  const kinds = []; // empty after open-queue #3 closed

  for (const kind of kinds) {
    it(`${kind} returns the canonical {ok:true,status:'done',output:null,blockers:[]}`, async () => {
      const handler = require(`../lib/wrap-steps/${kind}`);
      const result = await handler.run({});
      assert.deepStrictEqual(result, { ok: true, status: 'done', output: null, blockers: [] });
    });
  }

  // Milestone pin: if a future chunk introduces a new stub, add its
  // kind to the array above so the canonical no-op shape stays
  // enforced AND the reminder to replace it is visible in this block.
  it('every wrap-step kind has a real (non-stub) handler as of open-queue #3', () => {
    assert.equal(kinds.length, 0,
      'open-queue #3 replaced the last stub; future stubs must be added to this list');
  });
});

// ── #139 Chunk 4: real `test` and `lint` step handlers ──

describe('wrap-step test (#139 Chunk 4)', () => {
  const testStep = require('../lib/wrap-steps/test');
  // The literal `124` these timeout cases assert on is the runner's own
  // constant. Importing it means a change to the convention updates the guards
  // rather than silently leaving them asserting a number nothing produces.
  const { TIMEOUT_EXIT_CODE } = require('../lib/exec');
  let tmpDir;
  let projectPath;
  let originalExec;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wrap-step-test-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    projectPath = path.join(tmpDir, 'sandbox');
    fs.mkdirSync(projectPath, { recursive: true });
    fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
    store.projects.create({
      name: 'test-step-sandbox',
      path: projectPath
    });
    originalExec = testStep._internal.execShell;
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Reset projConfig and exec stub between tests so each case starts clean.
    testStep._internal.execShell = originalExec;
    const cfgPath = path.join(projectPath, '.tangleclaw', 'project.json');
    if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
  });

  /**
   * Build a minimal context object that satisfies the handler's contract.
   * @param {object} step - Step spec (`blocker`, `allowOverride`, ...)
   * @param {object} [options] - Caller options (`skipTests`, ...)
   */
  function buildContext(step, options) {
    return {
      project: store.projects.getByName('test-step-sandbox'),
      session: null,
      step,
      previousResults: [],
      staged: {},
      options: options || {}
    };
  }

  /**
   * Write a projConfig with the given fields merged onto defaults.
   * @param {object} overrides
   */
  function writeConfig(overrides) {
    const cfgPath = path.join(projectPath, '.tangleclaw', 'project.json');
    fs.writeFileSync(cfgPath, JSON.stringify(overrides));
  }

  it('skips when projConfig.testCommand is null (default)', async () => {
    const result = await testStep.run(buildContext({ id: 'test', blocker: true }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /no testCommand/);
    assert.deepStrictEqual(result.blockers, []);
  });

  it('marks status done with exitCode 0 when the command passes', async () => {
    writeConfig({ testCommand: 'npm test' });
    testStep._internal.execShell = async (cmd, opts) => {
      assert.equal(cmd, 'npm test');
      assert.equal(opts.cwd, projectPath);
      return { exitCode: 0, stdout: 'all green\n', stderr: '', error: null };
    };
    const result = await testStep.run(buildContext({ id: 'test', blocker: true }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.deepStrictEqual(result.output, { exitCode: 0 });
    assert.deepStrictEqual(result.blockers, []);
  });

  it('returns ok:false blocked with stderr tail on non-zero exit', async () => {
    writeConfig({ testCommand: 'pytest' });
    testStep._internal.execShell = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'FAILED test_foo.py::test_bar\nAssertionError: 1 != 2\n',
      error: null
    });
    const result = await testStep.run(buildContext({ id: 'test', blocker: true }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.output.exitCode, 1);
    assert.ok(result.blockers[0].includes('Tests failed (exit 1)'));
    assert.ok(result.blockers.some((b) => b.includes('AssertionError')),
      'stderr tail must appear in blockers[]');
    // #223 — blocked output carries operator remediation for the drawer.
    assert.equal(typeof result.output.remediation, 'string');
    assert.ok(result.output.remediation.includes('skip tests'),
      'test remediation must mention the skip-tests override');
  });

  it('names a timeout as a timeout instead of as a failing suite', async () => {
    // The whole point of #894. Before the fix a killed command arrived here as
    // exitCode 1 / error null — indistinguishable from a suite that ran and
    // failed — so the operator was handed "fix the failing test(s) shown above"
    // for tests that had never produced a result.
    writeConfig({ testCommand: 'npm test' });
    testStep._internal.execShell = async () => ({
      exitCode: TIMEOUT_EXIT_CODE, stdout: '', stderr: '', error: 'timed out after 600000ms', timedOut: true
    });
    const result = await testStep.run(buildContext({ id: 'test', blocker: true }));

    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.output.exitCode, TIMEOUT_EXIT_CODE);
    assert.ok(result.blockers.some((b) => /timed out/i.test(b)),
      'the blocker must name the timeout');
    assert.ok(!result.blockers.some((b) => b.startsWith('Tests failed')),
      'nothing failed — saying so sends the operator after a failure that never happened');
    assert.doesNotMatch(result.output.remediation, /fix the failing test/i);
    assert.match(result.output.remediation, /did not finish|hangs/i);
  });

  it('keeps the failing-suite remediation for an ordinary non-zero exit', async () => {
    // The other half of the same predicate: correcting the timeout path must not
    // reclassify a genuine failure as a hang.
    writeConfig({ testCommand: 'npm test' });
    testStep._internal.execShell = async () => ({
      exitCode: 1, stdout: '', stderr: '1 failing\n', error: null, timedOut: false
    });
    const result = await testStep.run(buildContext({ id: 'test', blocker: true }));

    assert.equal(result.ok, false);
    assert.ok(result.blockers[0].includes('Tests failed (exit 1)'));
    assert.match(result.output.remediation, /fix the failing test/i);
  });

  it('honors allowOverride+skipTests by reporting skipped with override flag', async () => {
    writeConfig({ testCommand: 'npm test' });
    let execCalled = false;
    testStep._internal.execShell = async () => {
      execCalled = true;
      return { exitCode: 0, stdout: '', stderr: '', error: null };
    };
    const result = await testStep.run(buildContext(
      { id: 'test', blocker: true, allowOverride: true },
      { skipTests: true }
    ));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.equal(result.output.override, true);
    assert.equal(execCalled, false, 'must not exec when override applies');
  });

  it('ignores skipTests when step does not declare allowOverride', async () => {
    writeConfig({ testCommand: 'npm test' });
    let execCalled = false;
    testStep._internal.execShell = async () => {
      execCalled = true;
      return { exitCode: 0, stdout: '', stderr: '', error: null };
    };
    const result = await testStep.run(buildContext(
      { id: 'test', blocker: true }, // no allowOverride
      { skipTests: true }
    ));
    assert.equal(execCalled, true, 'must still exec — override not allowed by step spec');
    assert.equal(result.status, 'done');
  });
});

describe('wrap-step lint (#139 Chunk 4)', () => {
  const lintStep = require('../lib/wrap-steps/lint');
  const { TIMEOUT_EXIT_CODE } = require('../lib/exec');
  let tmpDir;
  let projectPath;
  let originalExec;
  let originalDetect;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wrap-step-lint-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    projectPath = path.join(tmpDir, 'sandbox');
    fs.mkdirSync(projectPath, { recursive: true });
    fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
    store.projects.create({
      name: 'lint-step-sandbox',
      path: projectPath
    });
    originalExec = lintStep._internal.execShell;
    originalDetect = lintStep._internal.detectChangedFiles;
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    lintStep._internal.execShell = originalExec;
    lintStep._internal.detectChangedFiles = originalDetect;
    const cfgPath = path.join(projectPath, '.tangleclaw', 'project.json');
    if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
  });

  /**
   * Build a minimal context for the lint handler.
   * @param {object} step
   */
  function buildContext(step) {
    return {
      project: store.projects.getByName('lint-step-sandbox'),
      session: null,
      step,
      previousResults: [],
      staged: {},
      options: {}
    };
  }

  /**
   * Write a projConfig with the given fields merged onto defaults.
   * @param {object} overrides
   */
  function writeConfig(overrides) {
    const cfgPath = path.join(projectPath, '.tangleclaw', 'project.json');
    fs.writeFileSync(cfgPath, JSON.stringify(overrides));
  }

  it('skips when projConfig.lintCommand is null', async () => {
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: 'errors-only' }));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /no lintCommand/);
  });

  it('skips when no files changed in session', async () => {
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => [];
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: 'errors-only' }));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /no in-session changes/);
  });

  it('returns ok:false blocked on exit ≠ 0 with blocker:"errors-only"', async () => {
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => ['src/foo.js', 'src/bar.js'];
    let observedCmd;
    lintStep._internal.execShell = async (cmd) => {
      observedCmd = cmd;
      return { exitCode: 1, stdout: 'src/foo.js:3 error\n', stderr: '', error: null };
    };
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: 'errors-only' }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.output.filesLinted, 2);
    assert.ok(observedCmd.includes("'src/foo.js'") && observedCmd.includes("'src/bar.js'"),
      'file paths must be single-quoted when appended to the command');
    assert.ok(observedCmd.includes(' -- '),
      '`--` end-of-options separator must precede file args (defense against filenames like "-rf.js")');
    assert.ok(result.blockers[0].includes('Lint failed (exit 1)'));
    // #223 — blocked output carries operator remediation for the drawer.
    assert.equal(typeof result.output.remediation, 'string');
    assert.ok(result.output.remediation.toLowerCase().includes('lint'),
      'lint remediation must reference fixing lint errors');
  });

  it('returns ok:true done on exit 0 (warnings or clean) with blocker:"errors-only"', async () => {
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => ['src/foo.js'];
    lintStep._internal.execShell = async () => ({
      exitCode: 0,
      stdout: 'src/foo.js:5 warning\n',
      stderr: '',
      error: null
    });
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: 'errors-only' }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(result.output.filesLinted, 1);
    assert.match(result.output.warnings, /warning/);
  });

  it('with blocker:false, exit ≠ 0 stays informational (ok:true done)', async () => {
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => ['src/foo.js'];
    lintStep._internal.execShell = async () => ({
      exitCode: 1,
      stdout: 'src/foo.js:3 error\n',
      stderr: '',
      error: null
    });
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: false }));
    assert.equal(result.ok, true, 'blocker:false must keep ok:true even on lint errors');
    assert.equal(result.status, 'done');
    assert.match(result.output.warnings, /error/);
  });

  it('names a timeout as a timeout in its BLOCKING mode too', async () => {
    // R-1 from the #894 review, and the acceptance criterion this chunk set for
    // itself: every timeout branch needs a guard that fails when reverted. The
    // informational branch had one and the blocked branch did not — and blocked
    // is lint's canonical mode (`docs/adr/0002` configures it "errors-only"), so
    // the guarded half was the half that matters less.
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => ['src/foo.js'];
    lintStep._internal.execShell = async () => ({
      exitCode: TIMEOUT_EXIT_CODE, stdout: '', stderr: '', error: 'timed out after 300000ms', timedOut: true
    });
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: true }));

    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.output.exitCode, TIMEOUT_EXIT_CODE);
    assert.ok(result.blockers.some((b) => /timed out/i.test(b)),
      'the blocker must name the timeout');
    assert.ok(!result.blockers.some((b) => /^Lint failed/.test(b)),
      'nothing was linted — saying it failed sends the operator after errors that do not exist');
    assert.doesNotMatch(result.output.remediation, /fix the lint errors/i);
  });

  it('routes a non-blocking timeout through the channel the drawer renders', async () => {
    // `public/wrap-drawer.js#buildStepRow` reads `output.warning === true` and
    // `output.remediation`. Writing only to `output.warnings` left a killed lint
    // rendering as a plain green row — correct in the payload, invisible to the
    // person it was written for.
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => ['src/foo.js'];
    lintStep._internal.execShell = async () => ({
      exitCode: TIMEOUT_EXIT_CODE, stdout: '', stderr: '', error: 'timed out after 300000ms', timedOut: true
    });
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: false }));

    assert.equal(result.ok, true, 'blocker:false still must not block');
    assert.equal(result.output.warning, true, 'the drawer keys off `warning`, not `warnings`');
    assert.match(result.output.remediation, /did not finish|hangs/i);
  });

  it('with blocker:false, a timeout still says it timed out', async () => {
    // Not blocking is the configured behaviour; staying silent about WHY is a
    // different thing. A killed lint produces no output, so the informational
    // branch would otherwise report a bare non-zero exit with empty warnings —
    // a step that never ran, presented as one that ran and had nothing to say.
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => ['src/foo.js'];
    lintStep._internal.execShell = async () => ({
      exitCode: TIMEOUT_EXIT_CODE, stdout: '', stderr: '', error: 'timed out after 300000ms', timedOut: true
    });
    const result = await lintStep.run(buildContext({ id: 'lint', blocker: false }));

    assert.equal(result.ok, true, 'blocker:false still must not block');
    // Asserted on the fields the drawer renders, not on a bare `output.timedOut`
    // flag: that flag had no production consumer at all, so a test reading it
    // proved only that the handler set a field nobody displayed. `warning` and
    // `remediation` are what `public/wrap-drawer.js#buildStepRow` reads, which
    // makes this the assertion an operator's experience actually depends on.
    assert.equal(result.output.warning, true);
    assert.match(result.output.remediation, /did not finish/i);
    assert.match(result.output.warnings, /timed out/i,
      'an informational step that was killed must still say so');
  });

  it('with blocker:false, a timeout is written to the server log as well as the drawer', async () => {
    // Both BLOCKING timeout paths log; this one did not. That made the single
    // configuration that deliberately lets the wrap continue also the only one
    // leaving no trace it was killed — the worse pairing of the two, because
    // nobody is stopped to notice and the drawer row is gone by the next wrap.
    writeConfig({ lintCommand: 'eslint' });
    lintStep._internal.detectChangedFiles = async () => ['src/foo.js'];
    lintStep._internal.execShell = async () => ({
      exitCode: TIMEOUT_EXIT_CODE, stdout: '', stderr: '', error: 'timed out after 300000ms', timedOut: true
    });

    // The suite runs at level `error`, so raise it and pin the stream to capture.
    const lines = [];
    const priorLevel = getLevel();
    setLevel('warn');
    setConsoleStream({ write: (s) => lines.push(s) });
    try {
      await lintStep.run(buildContext({ id: 'lint', blocker: false }));
    } finally {
      setConsoleStream(null);
      setLevel(priorLevel);
    }

    assert.ok(lines.some((l) => /Lint command timed out/.test(l)),
      'a killed informational lint must leave a record in the server log');
  });

  it('quotes with shellWord itself, not a second implementation (#1399)', () => {
    const { shellWord } = require('../lib/shell-word');
    assert.equal(lintStep._shellQuote, shellWord);
  });

  it('shell-quotes file paths containing spaces and single quotes', async () => {
    // Direct unit test of the quoting helper — visible from public API
    // so the test pins the contract.
    assert.equal(lintStep._shellQuote('simple.js'), "'simple.js'");
    assert.equal(lintStep._shellQuote('with space.js'), "'with space.js'");
    assert.equal(lintStep._shellQuote("it's.js"), "'it'\\''s.js'");
  });

  it('detectChangedFiles returns the working-tree change set against a real git repo', async () => {
    // Integration test — exercises the real `git status --porcelain` path
    // against a throwaway repo to guard against parsing regressions.
    const realRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wrap-step-lint-realgit-'));
    try {
      const { execSync } = require('node:child_process');
      initRepo(realRepo);
      execSync('git config user.email t@example.com && git config user.name Test',
        { cwd: realRepo, shell: '/bin/sh' });
      fs.writeFileSync(path.join(realRepo, 'tracked.js'), 'console.log(1)\n');
      execSync('git add tracked.js && git commit --quiet -m init',
        { cwd: realRepo, shell: '/bin/sh' });
      // Modify the tracked file and add an untracked one.
      fs.writeFileSync(path.join(realRepo, 'tracked.js'), 'console.log(2)\n');
      fs.writeFileSync(path.join(realRepo, 'new.js'), 'console.log(3)\n');

      const files = await originalDetect(realRepo);
      assert.ok(files.includes('tracked.js'), 'modified tracked file must appear');
      assert.ok(files.includes('new.js'), 'untracked file must appear');
    } finally {
      fs.rmSync(realRepo, { recursive: true, force: true });
    }
  });
});

describe('runWrapPipeline — "errors-only" blocker (#139 Chunk 4)', () => {
  let tmpDir;
  let projectPath;
  const wrapPipelineMod = require('../lib/wrap-pipeline');

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pipeline-errors-only-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    projectPath = path.join(tmpDir, 'project');
    fs.mkdirSync(projectPath, { recursive: true });
    store.projects.create({
      name: 'errors-only-test',
      path: projectPath
    });
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('halts the pipeline when a `blocker: "errors-only"` step returns ok:false', async () => {
    const original = wrapPipelineMod.STEP_DISPATCH['ai-content'];
    wrapPipelineMod.STEP_DISPATCH['ai-content'] = {
      run: async () => ({ ok: false, status: 'blocked', output: null, blockers: ['simulated error'] })
    };

    try {
      await withPipelineVariant(
        (steps) => { steps.find((s) => s.kind === 'ai-content').blocker = 'errors-only'; },
        async () => {
          const result = await wrapPipelineMod.runWrapPipeline('errors-only-test');
          assert.equal(result.ok, false);
          assert.equal(result.blockedAt, 'changelog-update',
            '"errors-only" must halt the pipeline on !ok');
        }
      );
    } finally {
      wrapPipelineMod.STEP_DISPATCH['ai-content'] = original;
    }
  });

  it('does NOT halt for a non-blocker enum value', async () => {
    const original = wrapPipelineMod.STEP_DISPATCH['ai-content'];
    const origCommit = wrapPipelineMod.STEP_DISPATCH['commit'];
    wrapPipelineMod.STEP_DISPATCH['ai-content'] = {
      run: async () => ({ ok: false, status: 'done', output: null, blockers: [] })
    };
    // Stub the real commit handler — this test's project is not a git repo.
    wrapPipelineMod.STEP_DISPATCH['commit'] = {
      run: async () => ({ ok: true, status: 'done', output: null, blockers: [] })
    };

    try {
      // #328: ALL ai-content content steps are blocker:true by default, and the
      // stub above returns ok:false for every ai-content step — so a later
      // still-blocker:true step would halt even if the first is set to a
      // non-enum value. Set every ai-content step to the unrecognized enum.
      await withPipelineVariant(
        (steps) => steps.filter((s) => s.kind === 'ai-content').forEach((s) => { s.blocker = 'not-a-recognized-enum'; }),
        async () => {
          const result = await wrapPipelineMod.runWrapPipeline('errors-only-test');
          assert.equal(result.ok, true,
            'unrecognized blocker enums must NOT halt — only "true" and "errors-only" do');
          assert.equal(result.blockedAt, null);
        }
      );
    } finally {
      wrapPipelineMod.STEP_DISPATCH['ai-content'] = original;
      wrapPipelineMod.STEP_DISPATCH['commit'] = origCommit;
    }
  });
});

describe('runWrapPipeline — options threading (#139 Chunk 4)', () => {
  let tmpDir;
  let projectPath;
  const wrapPipelineMod = require('../lib/wrap-pipeline');

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pipeline-options-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    projectPath = path.join(tmpDir, 'project');
    fs.mkdirSync(projectPath, { recursive: true });
    store.projects.create({
      name: 'options-test',
      path: projectPath
    });
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('forwards `options` to each step handler via context.options', async () => {
    const seen = [];
    const original = wrapPipelineMod.STEP_DISPATCH['ai-content'];
    wrapPipelineMod.STEP_DISPATCH['ai-content'] = {
      run: async (ctx) => {
        seen.push(ctx.options);
        return { ok: true, status: 'done', output: null, blockers: [] };
      }
    };

    try {
      const opts = { skipTests: true, customMarker: 'flag-A' };
      await wrapPipelineMod.runWrapPipeline('options-test', opts);
      assert.ok(seen.length >= 1, 'at least one ai-content step must run');
      for (const seenOpts of seen) {
        assert.equal(seenOpts.skipTests, true);
        assert.equal(seenOpts.customMarker, 'flag-A');
      }
    } finally {
      wrapPipelineMod.STEP_DISPATCH['ai-content'] = original;
    }
  });

  it('passes an empty object when no options are provided (handlers can read .skipTests etc safely)', async () => {
    const seen = [];
    const original = wrapPipelineMod.STEP_DISPATCH['ai-content'];
    wrapPipelineMod.STEP_DISPATCH['ai-content'] = {
      run: async (ctx) => {
        seen.push(ctx.options);
        return { ok: true, status: 'done', output: null, blockers: [] };
      }
    };

    try {
      await wrapPipelineMod.runWrapPipeline('options-test');
      for (const seenOpts of seen) {
        assert.equal(typeof seenOpts, 'object',
          'context.options must always be an object — handlers must not need to defend against undefined');
      }
    } finally {
      wrapPipelineMod.STEP_DISPATCH['ai-content'] = original;
    }
  });
});

// ── #139 Chunk 5: real `ai-content` step handler ──

describe('wrap-step ai-content — pure helpers (#139 Chunk 5)', () => {
  const aiContent = require('../lib/wrap-steps/ai-content');

  describe('_interpolatePrompt', () => {
    it('substitutes {previousMemoryBlock} with the prior memory-update step output', () => {
      const previousResults = [
        { stepId: 'memory-update', kind: 'ai-content', status: 'done',
          output: { capturedText: 'PRIOR MEMORY' } }
      ];
      const out = aiContent._interpolatePrompt(
        'Read this:\n{previousMemoryBlock}\nNow derive summary.',
        previousResults
      );
      assert.match(out, /PRIOR MEMORY/);
      assert.ok(!out.includes('{previousMemoryBlock}'),
        'token must be replaced, not duplicated');
    });

    it('substitutes with empty string when no prior memory-update result exists', () => {
      const out = aiContent._interpolatePrompt(
        'Read:\n{previousMemoryBlock}',
        []
      );
      assert.equal(out, 'Read:\n');
    });

    it('passes through unrecognized brace tokens verbatim', () => {
      const out = aiContent._interpolatePrompt('Hello {whoever}', []);
      assert.equal(out, 'Hello {whoever}');
    });

    it('returns empty string for null/empty prompt', () => {
      assert.equal(aiContent._interpolatePrompt('', []), '');
      assert.equal(aiContent._interpolatePrompt(null, []), '');
    });

    it('skips prior steps whose status is not "done"', () => {
      const previousResults = [
        { stepId: 'memory-update', kind: 'ai-content', status: 'blocked',
          output: { capturedText: 'SHOULD NOT APPEAR' } }
      ];
      const out = aiContent._interpolatePrompt('{previousMemoryBlock}', previousResults);
      assert.equal(out, '');
    });
  });

  describe('_parseFields', () => {
    it('parses ## Heading blocks against captureFields', () => {
      const raw = '## Summary\nWrap text here\n## NextSteps\nDo X then Y\n';
      const parsed = aiContent._parseFields(raw, ['summary', 'nextSteps']);
      assert.equal(parsed.summary, 'Wrap text here');
      assert.equal(parsed.nextSteps, 'Do X then Y');
    });

    it('matches headings case-insensitively', () => {
      const raw = '## SUMMARY\ncontent\n';
      const parsed = aiContent._parseFields(raw, ['summary']);
      assert.equal(parsed.summary, 'content');
    });

    it('returns empty object when captureFields are absent', () => {
      assert.deepStrictEqual(aiContent._parseFields('## anything\n', []), {});
      assert.deepStrictEqual(aiContent._parseFields('## anything\n', null), {});
    });

    it('returns empty object for empty rawOutput', () => {
      assert.deepStrictEqual(aiContent._parseFields('', ['x']), {});
    });

    it('skips ## headings whose name is not in captureFields', () => {
      const raw = '## Other\nignored\n## summary\nkept\n';
      const parsed = aiContent._parseFields(raw, ['summary']);
      assert.equal(parsed.summary, 'kept');
      assert.equal(parsed.Other, undefined);
    });

    describe('heading normalization (#201 — natural-English variants)', () => {
      it('matches "## Next Steps" (space-separated) against captureField "nextSteps"', () => {
        const raw = '## Next Steps\n- do x\n- do y\n';
        const parsed = aiContent._parseFields(raw, ['nextSteps']);
        assert.equal(parsed.nextSteps, '- do x\n- do y',
          '## Next Steps must match nextSteps — the canonical fragility from PR #200 Critic n1');
      });

      it('matches "## next-steps" (kebab) against "nextSteps"', () => {
        const raw = '## next-steps\nbody\n';
        const parsed = aiContent._parseFields(raw, ['nextSteps']);
        assert.equal(parsed.nextSteps, 'body');
      });

      it('matches "## NEXT_STEPS" (screaming snake) against "nextSteps"', () => {
        const raw = '## NEXT_STEPS\nbody\n';
        const parsed = aiContent._parseFields(raw, ['nextSteps']);
        assert.equal(parsed.nextSteps, 'body');
      });

      it('matches "## Next.Steps" (dotted) against "nextSteps"', () => {
        const raw = '## Next.Steps\nbody\n';
        const parsed = aiContent._parseFields(raw, ['nextSteps']);
        assert.equal(parsed.nextSteps, 'body');
      });

      it('still matches the exact canonical form "## nextSteps"', () => {
        const raw = '## nextSteps\nbody\n';
        const parsed = aiContent._parseFields(raw, ['nextSteps']);
        assert.equal(parsed.nextSteps, 'body', 'normalization must be a superset of equality — never narrower');
      });

      it('handles multiple captureFields with mixed-style headings simultaneously', () => {
        const raw =
          '## Summary\nshipped X\n' +
          '## Next Steps\n- a\n- b\n' +
          '## Learnings\nnone\n';
        const parsed = aiContent._parseFields(raw, ['summary', 'nextSteps', 'learnings']);
        assert.equal(parsed.summary, 'shipped X');
        assert.equal(parsed.nextSteps, '- a\n- b');
        assert.equal(parsed.learnings, 'none');
      });

      it('returns the captureField under its DECLARED key, not the heading\'s normalized form', () => {
        const raw = '## Next Steps\nbody\n';
        const parsed = aiContent._parseFields(raw, ['nextSteps']);
        // Map key must be the literal field name the caller passed in
        // ('nextSteps'), NOT the normalized form ('nextsteps') — otherwise
        // _parseFields-consuming code (the handler's missing-field check,
        // captureFields lockstep tests in test/prawduct-aicontent-prompts.test.js)
        // would have to also normalize.
        assert.equal(parsed.nextSteps, 'body');
        assert.equal(parsed.nextsteps, undefined,
          'output key must be the declared field name, not the normalized matcher key');
      });
    });

    describe('_normalizeFieldKey (#201 — helper exposed for cross-module checks)', () => {
      it('strips every non-alphanumeric character', () => {
        assert.equal(aiContent._normalizeFieldKey('Next Steps'), 'nextsteps');
        assert.equal(aiContent._normalizeFieldKey('next-steps'), 'nextsteps');
        assert.equal(aiContent._normalizeFieldKey('next_steps'), 'nextsteps');
        assert.equal(aiContent._normalizeFieldKey('next.steps'), 'nextsteps');
        assert.equal(aiContent._normalizeFieldKey('next/steps'), 'nextsteps');
        assert.equal(aiContent._normalizeFieldKey('next   steps'), 'nextsteps');
      });

      it('lowercases', () => {
        assert.equal(aiContent._normalizeFieldKey('NEXTSTEPS'), 'nextsteps');
        assert.equal(aiContent._normalizeFieldKey('NextSteps'), 'nextsteps');
      });

      it('preserves digits', () => {
        assert.equal(aiContent._normalizeFieldKey('field42'), 'field42');
        assert.equal(aiContent._normalizeFieldKey('v1.2 stuff'), 'v12stuff');
      });

      it('handles defensive inputs', () => {
        assert.equal(aiContent._normalizeFieldKey(''), '');
        assert.equal(aiContent._normalizeFieldKey(null), '');
        assert.equal(aiContent._normalizeFieldKey(undefined), '');
        assert.equal(aiContent._normalizeFieldKey(42), '42', 'numbers coerce to strings before normalization');
      });
    });
  });
});

describe('wrap-step ai-content — handler (#139 Chunk 5)', () => {
  const aiContent = require('../lib/wrap-steps/ai-content');
  let originals;

  before(() => {
    originals = { ...aiContent._internal };
  });

  beforeEach(() => {
    // Restore every internal between tests so a stub doesn't leak.
    Object.assign(aiContent._internal, originals);
    // Default fast-sleep so the polling loop doesn't block the test runner.
    aiContent._internal.sleep = async () => {};
  });

  /**
   * Build a minimal context for the ai-content handler.
   * @param {object} step - Step spec
   * @param {object} [overrides] - Override context fields (e.g. session, previousResults)
   */
  function buildContext(step, overrides = {}) {
    return {
      project: { name: 'sandbox', path: '/tmp/sandbox', id: 1 },
      session: overrides.session !== undefined
        ? overrides.session
        : { id: 1, tmuxSession: 'tc-sandbox' },
      step,
      previousResults: overrides.previousResults || [],
      staged: overrides.staged !== undefined ? overrides.staged : {},
      options: {}
    };
  }

  it('blocks when context.session is missing', async () => {
    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'do the thing' },
      { session: null }
    ));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    // #334 split the guard: a *missing* session blocks with the generic
    // "active session" message; the tmux-specific message is reserved for a
    // non-webui session that lost its tmux (covered in wrap-step-ai-content.test.js).
    assert.match(result.blockers[0], /requires an active session/);
  });

  it('skips cleanly when step.prompt is empty (#139 Chunk 11c — placeholder semantics)', async () => {
    const result = await aiContent.run(buildContext({ id: 'memory-update' }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.deepEqual(result.blockers, []);
    assert.equal(result.output, null);
  });

  it('skips cleanly when step.prompt is whitespace-only (#139 Chunk 11c)', async () => {
    const result = await aiContent.run(buildContext({ id: 'memory-update', prompt: '   \n  ' }));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
  });

  it('skips cleanly when step.prompt is missing entirely (#139 Chunk 11c)', async () => {
    const ctx = buildContext({ id: 'memory-update' });
    delete ctx.step.prompt;
    const result = await aiContent.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
  });

  it('sends the prompt and reports done on the completion marker with adequate response (no captureFields)', async () => {
    let sentText;
    aiContent._internal.sendKeys = (sess, text) => { sentText = text; };
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => ({
      lines: ['the AI produced a meaningful response here'],
      alternateScreen: false
    });

    const staged = {};
    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'Update MEMORY.md' },
      { staged }
    ));

    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    // #627 — sent prompt carries the self-identifying header (numberless: this
    // direct run() call sets no aiContentProgress).
    assert.equal(sentText, `[TangleClaw wrap — memory-update]\n\nUpdate MEMORY.md\n\n${aiContent._completionInstruction('n0nce')}`);
    assert.equal(result.output.completedVia, 'marker');
    assert.equal(result.output.parsedFields, null);
    assert.ok(staged['memory-update'], 'must stage captured output for the commit step');
    assert.match(staged['memory-update'].capturedText, /meaningful response/);
  });

  it('blocks when AI response is too short (no captureFields validation path)', async () => {
    aiContent._internal.sendKeys = () => {};
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => ({ lines: ['ok'], alternateScreen: false });

    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'do thing' }
    ));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /too short/);
  });

  it('passes the MIN_RESPONSE_CHARS=20 boundary (exactly 20 chars trimmed → ok:true)', async () => {
    // 20 chars exactly — pin the boundary so a future "let me lower the
    // threshold by 1" change is caught.
    const exactlyTwenty = 'a'.repeat(20);
    aiContent._internal.sendKeys = () => {};
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => ({ lines: [exactlyTwenty], alternateScreen: false });

    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'do thing' }
    ));
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
  });

  it('blocks at MIN_RESPONSE_CHARS-1 (exactly 19 chars trimmed → ok:false)', async () => {
    const nineteen = 'a'.repeat(19);
    aiContent._internal.sendKeys = () => {};
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => ({ lines: [nineteen], alternateScreen: false });

    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'do thing' }
    ));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /too short \(19 chars/);
  });

  it('validates captureFields and reports done when all are present', async () => {
    aiContent._internal.sendKeys = () => {};
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => ({
      lines: [
        'AI scratchpad ramble...',
        '## Summary',
        'This session shipped Chunk 5.',
        '## NextSteps',
        'Run the Critic next.',
        '## Learnings',
        'tmux idle detection works.'
      ],
      alternateScreen: false
    });

    const staged = {};
    const result = await aiContent.run(buildContext(
      {
        id: 'summary-derive',
        prompt: 'Derive structured output.',
        captureFields: ['summary', 'nextSteps', 'learnings']
      },
      { staged }
    ));

    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(result.output.parsedFields.summary, 'This session shipped Chunk 5.');
    assert.equal(result.output.parsedFields.nextSteps, 'Run the Critic next.');
    assert.equal(result.output.parsedFields.learnings, 'tmux idle detection works.');
    assert.ok(staged['summary-derive'], 'staged under stepId');
  });

  it('blocks when a required captureField is missing or empty', async () => {
    aiContent._internal.sendKeys = () => {};
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => ({
      lines: ['## Summary', 'present', '## Learnings', ''],
      alternateScreen: false
    });

    const result = await aiContent.run(buildContext({
      id: 'summary-derive',
      prompt: 'go',
      captureFields: ['summary', 'nextSteps', 'learnings']
    }));

    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    // Both `nextSteps` (heading absent) and `learnings` (heading present but empty)
    // must surface as separate blockers.
    const blockerText = result.blockers.join('\n');
    assert.match(blockerText, /nextSteps/);
    assert.match(blockerText, /learnings/);
  });

  it('interpolates {previousMemoryBlock} into the prompt before sending', async () => {
    let sentText;
    aiContent._internal.sendKeys = (sess, text) => { sentText = text; };
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => ({
      lines: ['## Summary', 'fine', '## NextSteps', 'ok', '## Learnings', 'good'],
      alternateScreen: false
    });

    await aiContent.run(buildContext(
      {
        id: 'summary-derive',
        prompt: 'Read:\n{previousMemoryBlock}\nDerive.',
        captureFields: ['summary', 'nextSteps', 'learnings']
      },
      {
        previousResults: [
          { stepId: 'memory-update', kind: 'ai-content', status: 'done',
            output: { capturedText: 'MEM BLOCK CONTENT' } }
        ]
      }
    ));
    assert.match(sentText, /MEM BLOCK CONTENT/);
    assert.ok(!sentText.includes('{previousMemoryBlock}'));
  });

  it('blocks on timeout when the pane never shows the marker and never goes quiet', async () => {
    aiContent._internal.sendKeys = () => {};
    // A moving pane with no marker → polling loop runs until MAX_WAIT_MS elapses.
    aiContent._internal.readPaneTail = (() => { let n = 0; return () => `still working ${n++}`; })(); // a moving pane: no marker, never quiet
    aiContent._internal.capturePane = () => ({ lines: [], alternateScreen: false });

    // Skip wall-clock waiting: stub sleep to advance "time" by pretending
    // it slept for the requested interval. We monkey-patch Date.now so
    // the elapsed-time check exits the loop after one iteration.
    const realDateNow = Date.now;
    let virtualNow = realDateNow();
    Date.now = () => virtualNow;
    aiContent._internal.sleep = async (ms) => { virtualNow += ms; };
    // Also bump past INITIAL_SETTLE_MS — first sleep before the loop:
    // the stub above already advances past it.

    try {
      const result = await aiContent.run(buildContext(
        { id: 'memory-update', prompt: 'try' }
      ));
      assert.equal(result.ok, false);
      assert.equal(result.status, 'blocked');
      assert.match(result.blockers[0], /AI did not finish within/);
    } finally {
      Date.now = realDateNow;
    }
  });

  it('blocks when sendKeys throws (tmux session died before send)', async () => {
    aiContent._internal.sendKeys = () => { throw new Error('no such session'); };

    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'go' }
    ));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /Failed to send prompt to tmux: no such session/);
  });

  it('blocks when the pane read throws (tmux session died mid-poll)', async () => {
    aiContent._internal.sendKeys = () => {};
    aiContent._internal.readPaneTail = () => { throw new Error('tmux session gone'); };

    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'go' }
    ));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /Could not read the terminal while waiting for memory-update: tmux session gone/);
  });

  it('blocks when capturePane throws after the step finished', async () => {
    aiContent._internal.sendKeys = () => {};
    aiContent._internal.newNonce = () => 'n0nce';
    aiContent._internal.readPaneTail = () => 'TCWRAP-DONE n0nce'; // the AI printed its completion line
    aiContent._internal.capturePane = () => { throw new Error('capture failed'); };

    const result = await aiContent.run(buildContext(
      { id: 'memory-update', prompt: 'go' }
    ));
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /Failed to capture pane/);
  });
});


describe('wrap-step pr-check — pure helpers (#139 Chunk 8)', () => {
  const prCheck = require('../lib/wrap-steps/pr-check');

  describe('_filterPrs', () => {
    it('drops drafts by default', () => {
      const prs = [
        { number: 1, isDraft: false },
        { number: 2, isDraft: true },
        { number: 3, isDraft: false }
      ];
      const out = prCheck._filterPrs(prs, {});
      assert.deepStrictEqual(out.map((p) => p.number), [1, 3]);
    });

    it('keeps drafts when step.includeDrafts === true', () => {
      const prs = [
        { number: 1, isDraft: false },
        { number: 2, isDraft: true }
      ];
      const out = prCheck._filterPrs(prs, { includeDrafts: true });
      assert.equal(out.length, 2);
    });

    it('treats missing isDraft as not-a-draft (keeps the PR)', () => {
      const prs = [{ number: 1 }]; // isDraft absent
      assert.equal(prCheck._filterPrs(prs, {}).length, 1);
    });
  });

  describe('_partitionPrs', () => {
    it('puts PRs whose headRefName matches currentBranch in sessionScoped', () => {
      const prs = [
        { number: 1, headRefName: 'feat/x' },
        { number: 2, headRefName: 'feat/y' },
        { number: 3, headRefName: 'feat/x' }
      ];
      const out = prCheck._partitionPrs(prs, 'feat/x');
      assert.deepStrictEqual(out.sessionScoped.map((p) => p.number), [1, 3]);
      assert.deepStrictEqual(out.otherOpen.map((p) => p.number), [2]);
    });

    it('returns everything in otherOpen when currentBranch is null', () => {
      const prs = [
        { number: 1, headRefName: 'feat/x' },
        { number: 2, headRefName: 'main' }
      ];
      const out = prCheck._partitionPrs(prs, null);
      assert.deepStrictEqual(out.sessionScoped, []);
      assert.equal(out.otherOpen.length, 2);
    });

    it('handles empty input cleanly', () => {
      const out = prCheck._partitionPrs([], 'feat/x');
      assert.deepStrictEqual(out, { sessionScoped: [], otherOpen: [] });
    });

    it('puts PRs with null/empty headRefName in otherOpen (defensive pin)', () => {
      // gh can return null/empty headRefName for orphaned PRs whose
      // source branch was deleted. `null === currentBranch` is false,
      // so they correctly fall into otherOpen. Pin so a future
      // `pr.headRefName.startsWith(...)` refactor doesn't NPE.
      const out = prCheck._partitionPrs(
        [{ number: 1, headRefName: null }, { number: 2, headRefName: '' }],
        'feat/x'
      );
      assert.deepStrictEqual(out.sessionScoped, []);
      assert.equal(out.otherOpen.length, 2);
    });
  });

  describe('GH_PR_JSON_FIELDS shape pin', () => {
    it('exports the documented JSON field list (downstream-consumer contract)', () => {
      // Snapshot pin: the gh JSON fields are an exported surface and
      // downstream consumers (Chunk 9 commit step body builder; Chunk 10
      // UI renderers) rely on the shape. A rename / reorder here MUST
      // be paired with a CHANGELOG callout — this test forces the
      // conversation.
      assert.equal(
        prCheck.GH_PR_JSON_FIELDS,
        'number,title,headRefName,baseRefName,url,createdAt,isDraft,author'
      );
    });
  });

  describe('_normalizeHandling', () => {
    const sessionScoped = [
      { number: 100, headRefName: 'feat/x' },
      { number: 200, headRefName: 'feat/x' }
    ];

    it('returns empty resolutions/invalid for undefined/null prHandling', () => {
      assert.deepStrictEqual(prCheck._normalizeHandling(undefined, sessionScoped),
        { resolutions: {}, invalid: [] });
      assert.deepStrictEqual(prCheck._normalizeHandling(null, sessionScoped),
        { resolutions: {}, invalid: [] });
    });

    it('applies a string shortcut to every session-scoped PR', () => {
      const out = prCheck._normalizeHandling('merge', sessionScoped);
      assert.deepStrictEqual(out.resolutions, { 100: 'merge', 200: 'merge' });
      assert.deepStrictEqual(out.invalid, []);
    });

    it('rejects unknown string shortcuts with a clear invalid entry', () => {
      const out = prCheck._normalizeHandling('squash-bomb', sessionScoped);
      assert.deepStrictEqual(out.resolutions, {});
      assert.equal(out.invalid.length, 1);
      assert.match(out.invalid[0], /Unknown prHandling shortcut/);
    });

    it('accepts a per-PR object map', () => {
      const out = prCheck._normalizeHandling({ 100: 'merge', 200: 'defer' }, sessionScoped);
      assert.deepStrictEqual(out.resolutions, { 100: 'merge', 200: 'defer' });
      assert.deepStrictEqual(out.invalid, []);
    });

    it('flags unknown PR numbers in the object map', () => {
      const out = prCheck._normalizeHandling({ 999: 'merge' }, sessionScoped);
      assert.deepStrictEqual(out.resolutions, {});
      assert.match(out.invalid[0], /999 does not match any session-scoped open PR/);
    });

    it('flags bad handling values in the object map', () => {
      const out = prCheck._normalizeHandling({ 100: 'rebase-and-pray' }, sessionScoped);
      assert.deepStrictEqual(out.resolutions, {});
      assert.match(out.invalid[0], /prHandling\[100\].*not one of merge\|defer\|ignore/);
    });

    it('rejects array prHandling shape (must be string or object map)', () => {
      const out = prCheck._normalizeHandling(['merge'], sessionScoped);
      assert.match(out.invalid[0], /must be a string shortcut or an object map/);
    });

    it('coerces numeric keys consistently with PR number string lookup', () => {
      // Both the map key and the PR number can be number-or-string; pin
      // that the lookup normalizes both sides to string.
      const out = prCheck._normalizeHandling({ '100': 'merge' }, sessionScoped);
      assert.deepStrictEqual(out.resolutions, { 100: 'merge' });
    });
  });
});

describe('wrap-step pr-check — handler (#139 Chunk 8)', () => {
  const prCheck = require('../lib/wrap-steps/pr-check');
  let originals;
  let projectPath;

  before(() => {
    originals = { ...prCheck._internal };
  });

  // Restore `_internal` after the suite so a sibling describe block
  // (e.g. defaultListOpenPrs JSON handling below) captures the truly-
  // original `_internal` rather than this suite's last-test stubs.
  // Without this `after` hook, the JSON handling suite's `originals`
  // snapshot would be polluted by whatever the final handler test
  // stubbed (`listOpenPrs = async () => {...}`).
  after(() => {
    Object.assign(prCheck._internal, originals);
  });

  beforeEach(() => {
    Object.assign(prCheck._internal, originals);
    projectPath = '/tmp/sandbox-pr-check';
  });

  /** Build a minimal context; stubs default to "gh present, no PRs." */
  function buildContext(step, options) {
    prCheck._internal.isGhAvailable = async () => true;
    prCheck._internal.getCurrentBranch = async () => 'feat/x';
    prCheck._internal.listOpenPrs = async () => ({ ok: true, prs: [], reason: null });
    return {
      project: { name: 'sandbox', path: projectPath, id: 1 },
      session: null,
      step,
      previousResults: [],
      staged: {},
      options: options || {}
    };
  }

  it('returns ok:true when it cannot even identify the project', async () => {
    const result = await prCheck.run({
      project: { name: 'no-path', id: 1 },
      step: { id: 'pr-check' },
      previousResults: [],
      staged: {},
      options: {}
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /requires context\.project\.path/);
  });

  it('skips with reason when gh is not available', async () => {
    const ctx = buildContext({ id: 'pr-check' });
    prCheck._internal.isGhAvailable = async () => false;
    const result = await prCheck.run(ctx);
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /gh CLI not available/);
    assert.deepStrictEqual(ctx.staged, {}, 'gh-missing must not stage anything');
  });

  it('skips with detail when gh pr list returns non-zero (no auth / not a repo)', async () => {
    const ctx = buildContext({ id: 'pr-check' });
    prCheck._internal.listOpenPrs = async () => ({
      ok: false, prs: [], reason: 'no logged-in github account', exitCode: 4
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /could not enumerate/);
    assert.match(result.output.detail, /no logged-in github account/);
    assert.equal(result.output.ghExitCode, 4);
  });

  it('done with empty buckets when there are no open PRs', async () => {
    const ctx = buildContext({ id: 'pr-check' });
    const result = await prCheck.run(ctx);
    assert.equal(result.status, 'done');
    assert.equal(result.output.counts.openTotal, 0);
    assert.equal(result.output.counts.sessionScoped, 0);
    assert.equal(result.output.counts.otherOpen, 0);
    assert.deepStrictEqual(ctx.staged, {}, 'no PRs → nothing staged');
  });

  it('BLOCKS on an unresolved session-scoped PR, surfacing both buckets', async () => {
    const ctx = buildContext({ id: 'pr-check' });
    prCheck._internal.listOpenPrs = async () => ({
      ok: true,
      prs: [
        { number: 42, title: 'WIP', headRefName: 'feat/x', isDraft: false, url: 'https://example.com/pr/42' },
        { number: 7,  title: 'other', headRefName: 'feat/y', isDraft: false, url: 'https://example.com/pr/7' }
      ],
      reason: null
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.output.counts.sessionScoped, 1);
    assert.equal(result.output.counts.otherOpen, 1);
    assert.equal(result.output.sessionScoped[0].number, 42);
    assert.equal(result.output.otherOpen[0].number, 7,
      'the other-open bucket must still render on the blocked path');
    assert.match(result.blockers[0], /PR #42 .*unresolved/);
    assert.match(result.output.remediation, /merge, defer, or ignore/);
    assert.ok(ctx.staged['pr-check'], 'session-scoped PR must stage');
    assert.equal(ctx.staged['pr-check'].sessionScoped[0].number, 42);
  });

  it('does NOT block on someone else\'s open PR (other-open is not session scope)', async () => {
    const ctx = buildContext({ id: 'pr-check' });
    prCheck._internal.listOpenPrs = async () => ({
      ok: true,
      prs: [{ number: 7, title: 'other branch', headRefName: 'feat/y', isDraft: false }],
      reason: null
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(result.output.counts.otherOpen, 1);
  });

  it('stages a shape the commit step renders — round-trip pin', async () => {
    // The gate stages; `commit` reads. They are ordered steps in one pipeline
    // with no shared type, so the handoff is only as good as this pin — and
    // reordering the gate past `commit` would silently break it.
    const commitStep = require('../lib/wrap-steps/commit');
    const ctx = buildContext({ id: 'open-pr-check' }, { prHandling: { 42: 'merge', 43: 'defer' } });
    ctx.staged = {};
    prCheck._internal.listOpenPrs = async () => ({
      ok: true,
      prs: [
        { number: 42, title: 'foo', headRefName: 'feat/x', isDraft: false },
        { number: 43, title: 'bar', headRefName: 'feat/x', isDraft: false }
      ],
      reason: null
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.ok, true);
    assert.deepStrictEqual(commitStep._buildBodyLines(ctx.staged), [
      '- Open session-scoped PRs: 2',
      '  - PR #42: merge',
      '  - PR #43: defer'
    ]);
  });

  it('holds no remote-mutating capability at all — that lives in pr-merge', async () => {
    // Stronger than "does not call it": the gate's docstring promises it never
    // touches the remote, so the ability to do so must not live in this module.
    assert.equal(prCheck._internal.enqueueAutoMerge, undefined,
      'pr-check must expose no merge seam');
    assert.equal(prCheck._applyResolutions, undefined,
      'applying resolutions belongs to pr-merge, which runs after commit');

    const ctx = buildContext({ id: 'open-pr-check' }, { prHandling: { 42: 'merge' } });
    prCheck._internal.listOpenPrs = async () => ({
      ok: true,
      prs: [{ number: 42, headRefName: 'feat/x', isDraft: false }],
      reason: null
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.output.applied, undefined, 'the gate reports decisions, not outcomes');
  });

  it('blocks when part of the request is invalid, even if the rest is valid', async () => {
    // One valid merge + one bogus PR number. A half-understood request must
    // not half-apply, so the gate blocks the whole thing.
    const ctx = buildContext({ id: 'pr-check' }, { prHandling: { 42: 'merge', 999: 'merge' } });
    prCheck._internal.listOpenPrs = async () => ({
      ok: true,
      prs: [{ number: 42, headRefName: 'feat/x', isDraft: false }],
      reason: null
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.status, 'blocked');
    assert.equal(ctx.staged['pr-check'].applied, undefined,
      'a blocked gate stages decisions only — nothing may be marked applied');
    assert.match(result.blockers[0], /999 does not match/);
  });

  it('hides drafts by default; includeDrafts=true keeps them', async () => {
    const listing = async () => ({
      ok: true,
      prs: [
        { number: 1, headRefName: 'feat/x', isDraft: false },
        { number: 2, headRefName: 'feat/x', isDraft: true }
      ],
      reason: null
    });
    // Default: drafts hidden
    const ctxDefault = buildContext({ id: 'pr-check' });
    prCheck._internal.listOpenPrs = listing;
    const def = await prCheck.run(ctxDefault);
    assert.equal(def.output.counts.openTotal, 1);
    assert.equal(def.output.counts.rawTotal, 2,
      'rawTotal must surface the unfiltered count for UI "hidden drafts" hint');

    // Opt-in: drafts kept
    const ctxOptIn = buildContext({ id: 'pr-check', includeDrafts: true });
    prCheck._internal.listOpenPrs = listing;
    const opt = await prCheck.run(ctxOptIn);
    assert.equal(opt.output.counts.openTotal, 2);
  });

  it('threads options.prHandling resolutions through to staged scratch', async () => {
    const ctx = buildContext(
      { id: 'pr-check' },
      { prHandling: { 42: 'merge' } }
    );
    prCheck._internal.listOpenPrs = async () => ({
      ok: true,
      prs: [{ number: 42, headRefName: 'feat/x', isDraft: false }],
      reason: null
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.ok, true, 'a fully-resolved PR set clears the gate');
    assert.equal(result.output.resolutions[42], 'merge');
    assert.equal(ctx.staged['pr-check'].resolutions[42], 'merge');
  });

  it('blocks on an invalid resolution even when no PR is session-scoped', async () => {
    // The caller asked for something the step cannot honor. Proceeding would
    // silently discard an operator decision, which is the defect the gate
    // exists to close — so it blocks and stages the error for the drawer.
    const ctx = buildContext(
      { id: 'pr-check' },
      { prHandling: { 999: 'merge' } }
    );
    const result = await prCheck.run(ctx);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.output.invalidHandling.length, 1);
    assert.match(result.blockers[0], /999 does not match/);
    assert.ok(ctx.staged['pr-check'], 'the invalid request must stage so the drawer can show it');
  });

  it('skips when isGhAvailable throws (always-ok contract via outer try/catch)', async () => {
    const ctx = buildContext({ id: 'pr-check' });
    prCheck._internal.isGhAvailable = async () => { throw new Error('exec spawn fail'); };
    const result = await prCheck.run(ctx);
    assert.equal(result.ok, true, 'always-ok contract MUST hold');
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /pr-check probe failed/);
    assert.match(result.output.error, /exec spawn fail/);
  });

  it('puts all PRs in otherOpen when current branch is unresolvable (null)', async () => {
    const ctx = buildContext({ id: 'pr-check' });
    prCheck._internal.getCurrentBranch = async () => null;
    prCheck._internal.listOpenPrs = async () => ({
      ok: true,
      prs: [{ number: 1, headRefName: 'feat/x', isDraft: false }],
      reason: null
    });
    const result = await prCheck.run(ctx);
    assert.equal(result.output.counts.sessionScoped, 0);
    assert.equal(result.output.counts.otherOpen, 1);
    assert.deepStrictEqual(ctx.staged, {},
      'no current branch + no session-scoped match + no resolutions → nothing staged');
  });
});

describe('wrap-step pr-merge — defaultEnqueueAutoMerge', () => {
  const prMerge = require('../lib/wrap-steps/pr-merge');
  let originals;

  before(() => {
    originals = { ...prMerge._internal };
  });

  beforeEach(() => {
    Object.assign(prMerge._internal, originals);
  });

  it('enqueues auto-merge rather than merging outright', () => {
    // The flags ARE the contract: --auto keeps branch protection and required
    // checks in charge of when the merge lands, so a wrap can never force a
    // merge over red checks. --squash keeps the default branch linear.
    let cmd = null;
    prMerge._internal.execShell = async (c) => {
      cmd = c;
      return { exitCode: 0, stdout: '', stderr: '', error: null };
    };
    return originals.enqueueAutoMerge('/tmp/x', 42).then((r) => {
      assert.equal(cmd, 'gh pr merge 42 --auto --squash --delete-branch');
      assert.deepStrictEqual(r, { ok: true, reason: null });
    });
  });

  it('reports gh\'s reason on a non-zero exit', async () => {
    prMerge._internal.execShell = async () => ({
      exitCode: 1, stdout: '', stderr: 'Auto-merge is not allowed for this repository\n', error: null
    });
    const r = await originals.enqueueAutoMerge('/tmp/x', 7);
    assert.equal(r.ok, false);
    assert.match(r.reason, /Auto-merge is not allowed/);
  });

  it('truncates a runaway gh error so the blocker stays readable', async () => {
    prMerge._internal.execShell = async () => ({
      exitCode: 1, stdout: '', stderr: 'x'.repeat(500), error: null
    });
    const r = await originals.enqueueAutoMerge('/tmp/x', 7);
    assert.equal(r.ok, false);
    assert.equal(r.reason.length, 201, '200 chars + the ellipsis marker');
    assert.ok(r.reason.endsWith('…'));
  });
});

describe('wrap-step pr-check — defaultListOpenPrs JSON handling (#139 Chunk 8)', () => {
  const prCheck = require('../lib/wrap-steps/pr-check');
  let originals;

  before(() => {
    originals = { ...prCheck._internal };
  });

  beforeEach(() => {
    Object.assign(prCheck._internal, originals);
  });

  it('reports ok:false reason when gh exits non-zero', async () => {
    prCheck._internal.exec = async () => ({
      exitCode: 4, stdout: '', stderr: 'gh: To get started with GitHub CLI, please run: gh auth login\n', error: null
    });
    const r = await originals.listOpenPrs('/tmp/x');
    assert.equal(r.ok, false);
    assert.match(r.reason, /gh auth login/);
    assert.equal(r.exitCode, 4);
  });

  it('reports ok:false reason on malformed JSON stdout', async () => {
    prCheck._internal.exec = async () => ({
      exitCode: 0, stdout: 'not-json-at-all', stderr: '', error: null
    });
    const r = await originals.listOpenPrs('/tmp/x');
    assert.equal(r.ok, false);
    assert.match(r.reason, /malformed JSON/);
  });

  it('reports ok:false reason when stdout is a JSON non-array (object/null)', async () => {
    prCheck._internal.exec = async () => ({
      exitCode: 0, stdout: '{"error":"oops"}', stderr: '', error: null
    });
    const r = await originals.listOpenPrs('/tmp/x');
    assert.equal(r.ok, false);
    assert.match(r.reason, /non-array JSON/);
  });

  it('returns ok:true with parsed PR array on happy path', async () => {
    prCheck._internal.exec = async () => ({
      exitCode: 0,
      stdout: JSON.stringify([{ number: 1, title: 'x' }]),
      stderr: '', error: null
    });
    const r = await originals.listOpenPrs('/tmp/x');
    assert.equal(r.ok, true);
    assert.equal(r.prs[0].number, 1);
  });
});

// ── #139 Chunk 9 — commit step (single-transaction flush + lastWrapSha) ──

describe('wrap-step commit — pure helpers (#139 Chunk 9)', () => {
  const commitStep = require('../lib/wrap-steps/commit');

  describe('_buildSubject', () => {
    it('extracts chunk tag from a feat/chunk-N-... branch', () => {
      const s = commitStep._buildSubject('feat/chunk-9-commit-orchestration');
      assert.equal(s, 'Session wrap (chunk 9)');
    });

    it('extracts dotted/lettered chunk ids', () => {
      assert.equal(
        commitStep._buildSubject('feat/chunk-10c.2-foo'),
        'Session wrap (chunk 10c.2)'
      );
    });

    it('falls back to branch name when no chunk tag', () => {
      assert.equal(
        commitStep._buildSubject('feat/some-feature'),
        'Session wrap on feat/some-feature'
      );
    });

    it('falls back to generic when branch is null', () => {
      assert.equal(commitStep._buildSubject(null), 'Session wrap');
    });

    it('truncates oversized subjects to MAX_SUBJECT_LEN with ellipsis', () => {
      const longBranch = 'feat/' + 'x'.repeat(200);
      const s = commitStep._buildSubject(longBranch);
      assert.ok(s.length <= commitStep.MAX_SUBJECT_LEN,
        `subject ${s.length} chars must be ≤ MAX_SUBJECT_LEN (${commitStep.MAX_SUBJECT_LEN})`);
      assert.ok(s.endsWith('…'), 'truncated subject must end with ellipsis');
    });
  });

  describe('_buildBodyLines', () => {
    it('renders the priming-roll pointer when staged', () => {
      const lines = commitStep._buildBodyLines({
        'next-session-prime': {
          primingPath: '/x/priming.md',
          newContent: 'irrelevant',
          changed: true,
          pointer: {
            current: { id: '9', title: 'Commit step', blockedOn: null },
            next: null,
            allDone: false
          }
        }
      });
      assert.deepStrictEqual(lines, ['- Priming rolled to Chunk 9 — Commit step']);
    });

    it('renders blockedOn under the priming pointer', () => {
      const lines = commitStep._buildBodyLines({
        'next-session-prime': {
          primingPath: '/x', newContent: 'x', changed: true,
          pointer: { current: { id: '5', title: 'T', blockedOn: 'dep-X' }, next: null, allDone: false }
        }
      });
      assert.deepStrictEqual(lines, [
        '- Priming rolled to Chunk 5 — T',
        '  (blocked on: dep-X)'
      ]);
    });

    it('renders allDone when the plan has no more chunks', () => {
      const lines = commitStep._buildBodyLines({
        'next-session-prime': {
          primingPath: '/x', newContent: 'x', changed: true,
          pointer: { current: null, next: null, allDone: true }
        }
      });
      assert.deepStrictEqual(lines, ['- Priming: all chunks in plan marked done (next-session-prime)']);
    });

    it('renders ai-content captures with parsed fields', () => {
      const lines = commitStep._buildBodyLines({
        'memory-update': {
          capturedText: 'long-text',
          parsedFields: { summary: 'a', nextSteps: 'b', learnings: 'c' }
        }
      });
      assert.equal(lines.length, 1);
      assert.match(lines[0], /AI content \(memory-update\): captured fields \[summary, nextSteps, learnings\]/);
    });

    it('renders ai-content captures without parsed fields as the minimal form', () => {
      const lines = commitStep._buildBodyLines({
        'learnings-capture': { capturedText: 'long-text', parsedFields: null }
      });
      assert.deepStrictEqual(lines, ['- AI content (learnings-capture): captured']);
    });

    it('renders an ai-content user-override skip as an audit line (#328)', () => {
      const lines = commitStep._buildBodyLines({
        'memory-update': { aiContentSkipped: true, stepId: 'memory-update' }
      });
      assert.deepStrictEqual(lines, ['- AI content (memory-update): skipped via user override']);
    });

    it('renders pr-check session-scoped count + per-PR resolutions', () => {
      const lines = commitStep._buildBodyLines({
        'pr-check': {
          branch: 'feat/x',
          sessionScoped: [
            { number: 42, title: 'foo' },
            { number: 43, title: 'bar' }
          ],
          resolutions: { '42': 'merge', '43': 'defer' },
          invalidHandling: []
        }
      });
      assert.deepStrictEqual(lines, [
        '- Open session-scoped PRs: 2',
        '  - PR #42: merge',
        '  - PR #43: defer'
      ]);
    });

    it('ignores staged entries that do not match any known shape', () => {
      const lines = commitStep._buildBodyLines({
        'something-future': { totallyUnrelated: 'shape' }
      });
      assert.deepStrictEqual(lines, []);
    });

    it('renders a version-bump line from staged metadata (open-queue #3)', () => {
      const lines = commitStep._buildBodyLines({
        'version-bump:version-json': {
          primingPath: '/proj/version.json',
          newContent: '{"version":"3.17.0"}\n',
          changed: true,
          oldVersion: '3.16.2',
          newVersion: '3.17.0',
          bumpLevel: 'minor'
        }
      });
      assert.deepStrictEqual(lines, ['- Bumped 3.16.2 → 3.17.0 (minor)']);
    });

    it('dedupes version-bump body line across two staged write entries (version-json + changelog)', () => {
      // version-bump stages two entries — both carry the bump metadata
      // so the body-line builder must emit exactly ONE "Bumped …" line,
      // not one per file. Pin both insertion orders to make sure the
      // dedupe holds regardless of which entry the iterator sees first.
      const stagedA = {
        'version-bump:version-json': {
          primingPath: '/proj/version.json', newContent: 'x', changed: true,
          oldVersion: '3.16.2', newVersion: '3.17.0', bumpLevel: 'minor'
        },
        'version-bump:changelog': {
          primingPath: '/proj/CHANGELOG.md', newContent: 'y', changed: true,
          oldVersion: '3.16.2', newVersion: '3.17.0', bumpLevel: 'minor'
        }
      };
      const stagedB = {
        'version-bump:changelog': stagedA['version-bump:changelog'],
        'version-bump:version-json': stagedA['version-bump:version-json']
      };
      assert.deepStrictEqual(commitStep._buildBodyLines(stagedA), ['- Bumped 3.16.2 → 3.17.0 (minor)']);
      assert.deepStrictEqual(commitStep._buildBodyLines(stagedB), ['- Bumped 3.16.2 → 3.17.0 (minor)']);
    });

    it('returns [] for null/undefined staged maps', () => {
      assert.deepStrictEqual(commitStep._buildBodyLines(null), []);
      assert.deepStrictEqual(commitStep._buildBodyLines(undefined), []);
      assert.deepStrictEqual(commitStep._buildBodyLines({}), []);
    });
  });

  describe('_buildMessage', () => {
    it('returns subject only when staged body is empty', () => {
      assert.equal(commitStep._buildMessage({}, null), 'Session wrap');
    });

    it('assembles subject + blank line + body', () => {
      const msg = commitStep._buildMessage(
        {
          'memory-update': { capturedText: 'mem', parsedFields: { summary: 's' } }
        },
        'feat/chunk-9-x'
      );
      assert.equal(
        msg,
        'Session wrap (chunk 9)\n\n- AI content (memory-update): captured fields [summary]'
      );
    });
  });

  describe('_flushStagedWrites', () => {
    it('skips entries without primingPath/newContent', () => {
      const commitStepLocal = require('../lib/wrap-steps/commit');
      const writes = [];
      const orig = { ...commitStepLocal._internal };
      commitStepLocal._internal.writeFileSync = (p, c) => writes.push({ p, c });
      commitStepLocal._internal.mkdirSync = () => {};
      try {
        const flushed = commitStepLocal._flushStagedWrites({
          'pr-check': { sessionScoped: [], resolutions: {} },
          'memory-update': { capturedText: 'x', parsedFields: null }
        });
        assert.deepStrictEqual(flushed, []);
        assert.deepStrictEqual(writes, []);
      } finally {
        Object.assign(commitStepLocal._internal, orig);
      }
    });

    it('skips entries with changed:false (idempotent re-wrap)', () => {
      const commitStepLocal = require('../lib/wrap-steps/commit');
      const writes = [];
      const orig = { ...commitStepLocal._internal };
      commitStepLocal._internal.writeFileSync = (p, c) => writes.push({ p, c });
      commitStepLocal._internal.mkdirSync = () => {};
      try {
        const flushed = commitStepLocal._flushStagedWrites({
          'next-session-prime': { primingPath: '/x.md', newContent: 'unchanged', changed: false }
        });
        assert.deepStrictEqual(flushed, []);
        assert.deepStrictEqual(writes, []);
      } finally {
        Object.assign(commitStepLocal._internal, orig);
      }
    });

    it('writes when changed is true', () => {
      const commitStepLocal = require('../lib/wrap-steps/commit');
      const writes = [];
      const mkdirs = [];
      const orig = { ...commitStepLocal._internal };
      commitStepLocal._internal.writeFileSync = (p, c) => writes.push({ p, c });
      commitStepLocal._internal.mkdirSync = (p, opts) => mkdirs.push({ p, opts });
      try {
        const flushed = commitStepLocal._flushStagedWrites({
          'next-session-prime': { primingPath: '/proj/.claude/priming/build-session.md', newContent: 'new body', changed: true }
        });
        assert.deepStrictEqual(flushed, [
          { stepId: 'next-session-prime', path: '/proj/.claude/priming/build-session.md' }
        ]);
        assert.equal(writes.length, 1);
        assert.equal(writes[0].p, '/proj/.claude/priming/build-session.md');
        assert.equal(writes[0].c, 'new body');
        assert.equal(mkdirs[0].opts.recursive, true,
          'parent directory must be created with recursive:true');
      } finally {
        Object.assign(commitStepLocal._internal, orig);
      }
    });

    it('writes when changed is missing (treated as needs-write — defensive default)', () => {
      const commitStepLocal = require('../lib/wrap-steps/commit');
      const writes = [];
      const orig = { ...commitStepLocal._internal };
      commitStepLocal._internal.writeFileSync = (p, c) => writes.push({ p, c });
      commitStepLocal._internal.mkdirSync = () => {};
      try {
        commitStepLocal._flushStagedWrites({
          x: { primingPath: '/a.md', newContent: 'b' }
        });
        assert.equal(writes.length, 1, 'missing `changed` must default to write');
      } finally {
        Object.assign(commitStepLocal._internal, orig);
      }
    });

    it('returns [] for null/undefined staged maps', () => {
      const commitStepLocal = require('../lib/wrap-steps/commit');
      assert.deepStrictEqual(commitStepLocal._flushStagedWrites(null), []);
      assert.deepStrictEqual(commitStepLocal._flushStagedWrites(undefined), []);
    });
  });
});

/** Paths the commit-handler cases write as "the session's work", tracked at init. */
const SESSION_WORK_FILES = ['changed.txt', 'change.txt', 'something.txt', 'rev-parse-test.txt', 'add-test.txt', 'TODO.md', '.tangleclaw/memories/MEMORY.md'];

describe('wrap-step commit — handler against real git repo (#139 Chunk 9)', () => {
  const commitStep = require('../lib/wrap-steps/commit');
  const { execSync } = require('node:child_process');
  let tmpDir;
  let projectPath;
  let originals;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-wrap-step-commit-'));
    originals = { ...commitStep._internal };
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Fresh sandbox repo per test — git state must not leak between cases.
    Object.assign(commitStep._internal, originals);
    projectPath = fs.mkdtempSync(path.join(tmpDir, 'repo-'));
    initRepo(projectPath);
    execSync('git config user.email t@example.com && git config user.name Test',
      { cwd: projectPath, shell: '/bin/sh' });
    fs.writeFileSync(path.join(projectPath, 'README.md'), 'init\n');
    // The files these cases' sessions write are already tracked, so each case's
    // work is an edit the commit takes unasked. A file new to the repository
    // waits for an Include/Leave decision (#1724), which is exercised in
    // `test/wrap-file-ownership.test.js`, not here.
    fs.mkdirSync(path.join(projectPath, '.tangleclaw', 'memories'), { recursive: true });
    for (const f of SESSION_WORK_FILES) fs.writeFileSync(path.join(projectPath, f), 'v0\n');
    execSync('git add -f README.md ' + SESSION_WORK_FILES.join(' ') + ' && git commit --quiet -m init',
      { cwd: projectPath, shell: '/bin/sh' });
  });

  /**
   * Build a minimal context for the commit handler. The scope records a launch on
   * a clean tree, so every uncommitted file is the session's own; ownership is
   * exercised in `test/wrap-file-ownership.test.js`.
   */
  function buildContext(staged, projectOverride) {
    return {
      project: projectOverride || { name: 'sandbox', path: projectPath, id: 1 },
      session: null,
      step: { id: 'commit', kind: 'commit', blocker: true },
      previousResults: [],
      staged: staged || {},
      options: {},
      scope: cleanLaunchScope(projectPath)
    };
  }

  it('blocks when context.project.path is missing', async () => {
    const result = await commitStep.run({
      project: { name: 'no-path', id: 1 },
      step: { id: 'commit', kind: 'commit' },
      staged: {}
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /requires context\.project\.path/);
  });

  it('skips with no commit when working tree is clean and no staged writes', async () => {
    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.equal(result.output.commitSha, null);
    assert.match(result.output.reason, /no changes to commit/);

    // Verify no new commit was added.
    const log = execSync('git log --oneline', { cwd: projectPath }).toString();
    assert.equal(log.trim().split('\n').length, 1, 'commit step must not have added a commit');
  });

  it('skips when staged priming entry has changed:false and tree is clean', async () => {
    const ctx = buildContext({
      'next-session-prime': {
        primingPath: path.join(projectPath, '.claude/priming/build-session.md'),
        newContent: 'would-not-write',
        changed: false,
        pointer: { current: { id: '1', title: 'x', blockedOn: null }, next: null, allDone: false }
      }
    });
    const result = await commitStep.run(ctx);
    assert.equal(result.status, 'skipped',
      'changed:false must not produce a write, and a clean tree must not produce a commit');
    assert.equal(fs.existsSync(path.join(projectPath, '.claude/priming/build-session.md')), false,
      'changed:false must not flush to disk');
  });

  it('flushes a priming-roll staged write and produces one commit', async () => {
    const primingPath = path.join(projectPath, '.claude/priming/build-session.md');
    const ctx = buildContext({
      'next-session-prime': {
        primingPath,
        newContent: '<!-- TANGLECLAW:PRIMING-ROLL:BEGIN -->\nActive: Chunk 9 — Commit\n<!-- TANGLECLAW:PRIMING-ROLL:END -->\n',
        changed: true,
        pointer: { current: { id: '9', title: 'Commit', blockedOn: null }, next: null, allDone: false }
      }
    });
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true, JSON.stringify(result.output && result.output.foreignPaths));
    assert.equal(result.status, 'done');
    assert.ok(result.output.commitSha, 'must capture commit SHA');
    assert.match(result.output.commitSha, /^[0-9a-f]{7,40}$/, 'SHA must be hex');
    assert.equal(fs.existsSync(primingPath), true, 'staged write must be flushed');
    assert.match(fs.readFileSync(primingPath, 'utf8'), /Chunk 9 — Commit/);
    assert.equal(result.output.flushed.length, 1);
    assert.equal(result.output.flushed[0].stepId, 'next-session-prime');

    // Exactly one new commit landed.
    const log = execSync('git log --oneline', { cwd: projectPath }).toString();
    assert.equal(log.trim().split('\n').length, 2, 'init + one wrap commit');
  });

  it('picks up a working-tree change (AI-style MEMORY.md edit) the AI made before commit step ran', async () => {
    // Simulate the ai-content step having the AI write to MEMORY.md
    // in the working tree (the AI does its own writes; capturedText is
    // just metadata staged for the commit message).
    const memoryDir = path.join(projectPath, '.tangleclaw/memories');
    fs.mkdirSync(memoryDir, { recursive: true });
    fs.writeFileSync(path.join(memoryDir, 'MEMORY.md'), '# Memory\n\n## Last Session\n…\n');

    const ctx = buildContext({
      'memory-update': {
        capturedText: 'whatever',
        parsedFields: { summary: 's' }
      }
    });
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.ok(result.output.commitSha);
    const files = execSync('git show --name-only --format= HEAD', { cwd: projectPath }).toString();
    assert.match(files, /\.tangleclaw\/memories\/MEMORY\.md/,
      'AI-written MEMORY.md must be included in the wrap commit');
  });

  it('stamps lastWrapSha with the wrap commit\'s PARENT, so it survives squash-merge (#664)', async () => {
    // The boundary is file-based on the project's own `.tangleclaw/state.json`
    // — no store DB init needed.
    fs.writeFileSync(path.join(projectPath, 'changed.txt'), 'hi\n');
    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.ok(result.output.commitSha, 'commitSha (for the UI) is still the wrap commit');
    assert.equal(result.output.stamped, true);

    const parentSha = execSync('git rev-parse HEAD~1', { cwd: projectPath }).toString().trim();
    const cfg = { lastWrapSha: require('../lib/wrap-state').readLastWrapSha(projectPath).sha };
    assert.equal(cfg.lastWrapSha, parentSha,
      'lastWrapSha must be the wrap commit PARENT (the pre-wrap tip that survives a '
      + 'squash-merge as an ancestor), not the wrap commit itself');
    assert.notEqual(cfg.lastWrapSha, result.output.commitSha,
      'stamping the wrap commit is the #664 bug — squash-merge orphans it, ballooning the next range');
  });

  it('reports the range base it replaced, for the steps that run after it (#797)', async () => {
    const wrapState = require('../lib/wrap-state');
    // The boundary the PREVIOUS wrap left. `continuity-write` runs after this
    // step and measures the session's changed set from it — and by then the
    // stamp below has overwritten it on disk, so this step has to hand it on.
    const priorBase = execSync('git rev-parse HEAD', { cwd: projectPath }).toString().trim();
    wrapState.stampLastWrapSha(projectPath, priorBase);
    // A commit of the session's own, so the wrap commit's parent is NOT the
    // recorded base — otherwise the stamp lands on the same value and the test
    // could not tell a reported base from a re-read of the current one.
    execSync('git add -A && git commit -qm "session work"', { cwd: projectPath, shell: '/bin/sh' });

    fs.writeFileSync(path.join(projectPath, 'changed.txt'), 'hi\n');
    const result = await commitStep.run(buildContext({}));
    assert.equal(result.ok, true);
    assert.equal(result.output.previousWrapSha, priorBase);
    assert.equal(result.output.previousWrapShaRead, 'recorded');
    assert.notEqual(wrapState.readLastWrapSha(projectPath).sha, priorBase,
      'the on-disk value has moved — the reported one is the only surviving copy');
  });

  it('reports a null range base on a project that has never wrapped (#797)', async () => {
    fs.writeFileSync(path.join(projectPath, 'changed.txt'), 'hi\n');
    const result = await commitStep.run(buildContext({}));
    assert.equal(result.output.previousWrapSha, null);
    assert.equal(result.output.previousWrapShaRead, 'absent',
      'positively established as absent — which is what lets a consumer act on it');
  });

  it('reports a boundary it could not READ as unreadable, not as absent (#797)', async () => {
    // `store.projectConfig.load` returns its documented defaults for a malformed
    // config rather than throwing, so the VALUE is null either way. A consumer
    // acts on the difference — on `absent` it may publish the branch range as the
    // session's work, on `unreadable` it must not, because a boundary is probably
    // sitting on disk unread — so the outcome has to be reported, not inferred.
    fs.mkdirSync(path.join(projectPath, '.tangleclaw'), { recursive: true });
    // Tracked, then damaged: an edit to a project file, not a new file the wrap
    // would stop to ask about (#1724).
    fs.writeFileSync(path.join(projectPath, '.tangleclaw', 'project.json'), '{}\n');
    execSync('git add -f .tangleclaw/project.json && git commit -qm config', { cwd: projectPath, shell: '/bin/sh' });
    fs.writeFileSync(path.join(projectPath, '.tangleclaw', 'project.json'), '{ not json');
    fs.writeFileSync(path.join(projectPath, 'changed.txt'), 'hi\n');
    const result = await commitStep.run(buildContext({}));
    assert.equal(result.ok, true, 'an unreadable config never blocks the commit');
    assert.equal(result.output.previousWrapSha, null);
    assert.equal(result.output.previousWrapShaRead, 'unreadable');
  });

  it('reports the range base on the skip path too, where no stamp moves (#797)', async () => {
    const priorBase = execSync('git rev-parse HEAD', { cwd: projectPath }).toString().trim();
    require('../lib/wrap-state').stampLastWrapSha(projectPath, priorBase);
    // Commit the state write itself, or the tree is dirty and nothing skips.
    execSync('git add -A && git commit -qm "record a boundary"', { cwd: projectPath, shell: '/bin/sh' });

    // Nothing to commit: a clean session still writes a continuity record, and
    // that record must be able to say the session changed nothing.
    const result = await commitStep.run(buildContext({}));
    assert.equal(result.status, 'skipped');
    assert.equal(result.output.commitSha, null);
    assert.equal(result.output.previousWrapSha, priorBase);
    assert.equal(result.output.previousWrapShaRead, 'recorded');
  });

  it('falls back to the wrap commit itself when it is a parentless root commit (#664)', async () => {
    // A repo whose very first commit is the wrap commit — HEAD~1 does not resolve,
    // so there is no pre-wrap base and the stamp falls back to the wrap commit.
    const rootRepo = fs.mkdtempSync(path.join(tmpDir, 'rootrepo-'));
    initRepo(rootRepo);
    execSync('git config user.email t@example.com && git config user.name Test',
      { cwd: rootRepo, shell: '/bin/sh' });
    fs.writeFileSync(path.join(rootRepo, 'first.txt'), 'hi\n');
    const ctx = buildContext({}, { name: 'rootrepo', path: rootRepo, id: 2 });
    // In a repository with no commits every file is new to it, so the one file
    // is admitted by an explicit Include (#1724).
    ctx.options = { pathDecisions: { 'first.txt': 'include' } };
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.ok(result.output.commitSha);
    assert.equal(result.output.stamped, true, 'a root-commit wrap still stamps a base');
    const cfg = { lastWrapSha: require('../lib/wrap-state').readLastWrapSha(rootRepo).sha };
    assert.equal(cfg.lastWrapSha, result.output.commitSha,
      'with no parent, the stamp falls back to the wrap commit itself');
  });

  it('returns blocked when git commit exits non-zero (pre-commit hook rejection)', async () => {
    // Install a pre-commit hook that rejects everything. The hooks directory
    // is created here: an isolated `git init` copies no template, so nothing
    // else makes it (#831).
    const hookDir = path.join(projectPath, '.git/hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    const hookPath = path.join(hookDir, 'pre-commit');
    fs.writeFileSync(hookPath, '#!/bin/sh\necho "rejected by hook" >&2\nexit 1\n');
    fs.chmodSync(hookPath, 0o755);

    fs.writeFileSync(path.join(projectPath, 'change.txt'), 'hi\n');
    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /git commit failed/);
    assert.match(result.blockers[0], /rejected by hook/);
    // #223 — blocked output carries operator remediation for the drawer.
    assert.equal(typeof result.output.remediation, 'string');
    assert.match(result.output.remediation, /pre-commit hook/);

    // No commit landed.
    const log = execSync('git log --oneline', { cwd: projectPath }).toString();
    assert.equal(log.trim().split('\n').length, 1, 'hook rejection must leave commit unmade');
  });

  it('blocks with explanatory message when git status fails (non-repo)', async () => {
    // Replace the exec internal to simulate a non-repo or git-missing
    // environment — easier to mock than to delete .git from under a
    // running test.
    commitStep._internal.exec = async () => ({
      exitCode: 128,
      stdout: '',
      stderr: 'fatal: not a git repository\n'
    });
    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /git status failed/);
    assert.match(result.blockers[0], /not a git repository/);
  });

  describe('#2008 — a project that is not a git repository', () => {
    const wrapScope = require('../lib/wrap-scope');

    /**
     * A folder with no `.git`, a staged priming write into it, and an exec seam
     * that records every command and passes it through.
     * @returns {{dir: string, primingPath: string, staged: object, calls: Array<{file: string, args: string[]}>}}
     */
    function nonRepoSandbox() {
      const dir = fs.mkdtempSync(path.join(tmpDir, 'plain-'));
      const primingPath = path.join(dir, '.claude', 'priming', 'build-session.md');
      const staged = {
        'next-session-prime': {
          primingPath,
          newContent: 'primed for the next session\n',
          changed: true,
          pointer: { current: { id: '1', title: 'x', blockedOn: null }, next: null, allDone: false }
        }
      };
      const calls = [];
      commitStep._internal.exec = async (file, args, opts) => {
        calls.push({ file, args });
        return originals.exec(file, args, opts);
      };
      return { dir, primingPath, staged, calls };
    }

    it('skips after writing the staged files, and runs no git command (T1)', async () => {
      const { dir, primingPath, staged, calls } = nonRepoSandbox();
      const project = { name: 'plain', path: dir, id: 1 };
      const scope = await wrapScope.resolve(project, null);
      assert.equal(scope.workToplevel, null, 'precondition: the folder reads as no repository');
      assert.equal(scope.workTreeProblem, null, 'precondition: and not as git failing to answer');

      const result = await commitStep.run({
        project, session: null, step: { id: 'commit', kind: 'commit', blocker: true },
        previousResults: [], staged, options: {}, scope
      });
      assert.equal(result.ok, true);
      assert.equal(result.status, 'skipped');
      assert.match(result.output.reason, /not a git repository/);
      assert.equal(result.output.commitSha, null);
      assert.deepEqual(result.blockers, []);
      assert.equal(fs.readFileSync(primingPath, 'utf8'), 'primed for the next session\n',
        'the wrap\'s own files are written in place before the skip');
      assert.deepEqual(result.output.flushed.map((f) => f.path), [primingPath]);
      assert.deepEqual(calls.filter((c) => c.file === 'git'), [],
        'no git command runs on a folder that has no repository');
    });

    it('reads a missing scope as no repository too (T2)', async () => {
      const { dir, primingPath, staged, calls } = nonRepoSandbox();
      const result = await commitStep.run({
        project: { name: 'plain', path: dir, id: 1 },
        session: null, step: { id: 'commit', kind: 'commit', blocker: true },
        previousResults: [], staged, options: {}
      });
      assert.equal(result.status, 'skipped');
      assert.match(result.output.reason, /not a git repository/);
      assert.ok(fs.existsSync(primingPath));
      assert.deepEqual(calls.filter((c) => c.file === 'git'), []);
    });

    it('still blocks when git could not be read, after the flush (T3)', async () => {
      const { dir, primingPath, staged, calls } = nonRepoSandbox();
      const scope = cleanLaunchScope(dir, { workToplevel: null, workTreeProblem: 'git timed out' });
      const result = await commitStep.run({
        project: { name: 'plain', path: dir, id: 1 },
        session: null, step: { id: 'commit', kind: 'commit', blocker: true },
        previousResults: [], staged, options: {}, scope
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'blocked');
      assert.deepEqual(result.blockers, ['git could not be read: git timed out']);
      assert.match(result.output.remediation, /could not read this project's git repository.*: git timed out\./);
      assert.ok(fs.existsSync(primingPath), 'the flush runs before the scope is judged');
      assert.deepEqual(calls.filter((c) => c.file === 'git'), [],
        'an unreadable repository is not asked again with `git status`');
    });
  });

  it('surfaces flush errors as blockers, never as runner exceptions', async () => {
    commitStep._internal.writeFileSync = () => { throw new Error('EROFS'); };
    const ctx = buildContext({
      'next-session-prime': {
        primingPath: path.join(projectPath, '.claude/priming/build-session.md'),
        newContent: 'x',
        changed: true,
        pointer: { current: { id: '1', title: 'x', blockedOn: null }, next: null, allDone: false }
      }
    });
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.match(result.blockers[0], /Failed to flush staged write/);
    assert.match(result.blockers[0], /EROFS/);
  });

  it('builds a session-content commit message from staged content', async () => {
    const primingPath = path.join(projectPath, '.claude/priming/build-session.md');
    // Simulate the AI edit AND priming staging both happening before commit.
    fs.mkdirSync(path.join(projectPath, '.tangleclaw/memories'), { recursive: true });
    fs.writeFileSync(path.join(projectPath, '.tangleclaw/memories/MEMORY.md'), '# Memory\n');
    execSync('git checkout -b feat/chunk-9-msg-test --quiet', { cwd: projectPath });

    const ctx = buildContext({
      'next-session-prime': {
        primingPath, newContent: 'pri\n', changed: true,
        pointer: { current: { id: '9', title: 'Commit step', blockedOn: null }, next: null, allDone: false }
      },
      'memory-update': { capturedText: 'mem', parsedFields: { summary: 's' } }
    });
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    const subjAndBody = execSync('git log -1 --pretty=%B', { cwd: projectPath }).toString();
    assert.match(subjAndBody, /^Session wrap \(chunk 9\)/);
    assert.match(subjAndBody, /Priming rolled to Chunk 9 — Commit step/);
    assert.match(subjAndBody, /AI content \(memory-update\): captured fields \[summary\]/);
  });

  it('uses generic subject when HEAD is detached (no branch)', async () => {
    fs.writeFileSync(path.join(projectPath, 'change.txt'), 'a\n');
    // Detach HEAD.
    const sha = execSync('git rev-parse HEAD', { cwd: projectPath }).toString().trim();
    execSync(`git checkout --quiet ${sha}`, { cwd: projectPath });

    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    const subj = execSync('git log -1 --pretty=%s', { cwd: projectPath }).toString().trim();
    assert.equal(subj, 'Session wrap',
      'detached HEAD has no branch → subject falls back to generic');
  });

  // ── Critic MINOR pins (#139 Chunk 9): failure-path test coverage ──

  it('returns ok:true with stamped:false when the boundary write throws but commit succeeded', async () => {
    // The _stampLastWrapSha path is non-fatal — the commit already landed, the
    // stamp is a hint for later range detection. Make the wrap-state write
    // throw and assert the run result stays ok:true with output.stamped:false.
    const wrapStateMod = require('../lib/wrap-state');
    const origSave = wrapStateMod.stampLastWrapSha;
    wrapStateMod.stampLastWrapSha = () => { throw new Error('EACCES from stamp mock'); };
    try {
      fs.writeFileSync(path.join(projectPath, 'something.txt'), 'x\n');
      const ctx = buildContext({});
      const result = await commitStep.run(ctx);
      assert.equal(result.ok, true, 'commit landed; stamp failure is non-fatal');
      assert.equal(result.status, 'done');
      assert.ok(result.output.commitSha, 'commit SHA still captured');
      assert.equal(result.output.stamped, false,
        'output.stamped must reflect the failure so Chunk 10 UI can surface "stamp failed"');
    } finally {
      wrapStateMod.stampLastWrapSha = origSave;
    }
  });

  it('returns ok:true with commitSha:null when git rev-parse HEAD fails after commit succeeded', async () => {
    // Critic MINOR: the rev-parse-after-commit failure path is
    // documented as non-blocking in commit.js — the commit already
    // landed, we just can't capture the SHA. Verify the run result
    // surfaces commitSha:null + stamped:false on this path.
    fs.writeFileSync(path.join(projectPath, 'rev-parse-test.txt'), 'x\n');

    // Fail BOTH post-commit SHA captures — `rev-parse HEAD` (the wrap commit, for
    // the UI) and `rev-parse ... HEAD~1` (its parent, the stamp base, #664) — while
    // the prior calls (status, add, commit) hit real git. In reality a broken git
    // fails both, and the contract under test is "no capturable SHA → no stamp".
    const realExec = commitStep._internal.exec;
    commitStep._internal.exec = async (file, args, opts) => {
      if (file === 'git' && args[0] === 'rev-parse' && (args.includes('HEAD') || args.includes('HEAD~1'))) {
        return { exitCode: 1, stdout: '', stderr: 'fake rev-parse failure' };
      }
      return realExec(file, args, opts);
    };
    try {
      const ctx = buildContext({});
      const result = await commitStep.run(ctx);
      assert.equal(result.ok, true,
        'commit landed; rev-parse failure must not block the pipeline');
      assert.equal(result.output.commitSha, null,
        'rev-parse failure → commitSha:null');
      assert.equal(result.output.stamped, false,
        'no SHA → no stamp');
      // The commit DID land — verify via git log directly.
      const log = execSync('git log --oneline', { cwd: projectPath }).toString();
      assert.equal(log.trim().split('\n').length, 2,
        'init + the wrap commit must both be present');
    } finally {
      commitStep._internal.exec = realExec;
    }
  });

  it('blocks when git add exits non-zero', async () => {
    // Critic MINOR: only `git status` and `git commit` failure paths
    // were tested. Cover `git add` failure too — completes the three-
    // path matrix.
    fs.writeFileSync(path.join(projectPath, 'add-test.txt'), 'x\n');

    const realExec = commitStep._internal.exec;
    commitStep._internal.exec = async (file, args, opts) => {
      if (file === 'git' && args[0] === 'add') {
        return { exitCode: 128, stdout: '', stderr: 'fatal: git add mock failure\n' };
      }
      return realExec(file, args, opts);
    };
    try {
      const ctx = buildContext({});
      const result = await commitStep.run(ctx);
      assert.equal(result.ok, false);
      assert.equal(result.status, 'blocked');
      assert.match(result.blockers[0], /git add failed/);
      assert.match(result.blockers[0], /git add mock failure/);
      // No new commit landed.
      const log = execSync('git log --oneline', { cwd: projectPath }).toString();
      assert.equal(log.trim().split('\n').length, 1,
        'git add failure must leave commit unmade');
    } finally {
      commitStep._internal.exec = realExec;
    }
  });

  // ============================================================
  // #264 (auto-branch on main): commit step redirects wrap commits
  // away from `main`/`master` to `wrap/<ts>-<slug>` branches unless
  // operator explicitly opts out via `options.allowDirectToMain`.
  // ============================================================

  it('#264 — auto-branches off main into wrap/<ts>-<slug> when context.options.allowDirectToMain is not set', async () => {
    // Default test repo is on the init branch named "main" or "master"
    // depending on git config. Normalize to "main" so the auto-branch
    // path fires deterministically.
    execSync('git branch -M main', { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'TODO.md'), 'work\n');
    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.output.autoBranched, true);
    assert.equal(result.output.originalBranch, 'main');
    assert.match(result.output.branch, /^wrap\/\d{14}-sandbox$/,
      'auto-branch name should be wrap/<YYYYMMDDHHmmss>-<project-slug>');
    // Verify the commit landed on the new branch, NOT on main
    const currentBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: projectPath }).toString().trim();
    assert.equal(currentBranch, result.output.branch,
      'working tree HEAD must be on the new wrap branch after auto-branch');
    const mainLog = execSync('git log main --oneline', { cwd: projectPath }).toString();
    assert.equal(mainLog.trim().split('\n').length, 1,
      'main must NOT have the wrap commit (still just the init commit)');
  });

  it('#264 — auto-branches off master too (treats master as protected like main)', async () => {
    execSync('git branch -M master', { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'TODO.md'), 'work\n');
    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.output.autoBranched, true);
    assert.equal(result.output.originalBranch, 'master');
  });

  it('#264 — allowDirectToMain:true commits directly to main (operator escape hatch)', async () => {
    execSync('git branch -M main', { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'TODO.md'), 'work\n');
    const ctx = buildContext({});
    ctx.options = { allowDirectToMain: true };
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.output.autoBranched, false);
    assert.equal(result.output.originalBranch, 'main');
    assert.equal(result.output.branch, 'main');
    const currentBranch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: projectPath }).toString().trim();
    assert.equal(currentBranch, 'main', 'escape hatch keeps HEAD on main');
  });

  it('#264 — feature branches are NEVER auto-branched (no behavioral change)', async () => {
    execSync('git checkout -b feat/some-feature', { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'TODO.md'), 'work\n');
    const ctx = buildContext({});
    const result = await commitStep.run(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.output.autoBranched, false);
    assert.equal(result.output.originalBranch, 'feat/some-feature');
    assert.equal(result.output.branch, 'feat/some-feature',
      'feature-branch wraps are unchanged');
  });

  it('#264 — auto-branch git checkout failure blocks the wrap cleanly', async () => {
    execSync('git branch -M main', { cwd: projectPath });
    fs.writeFileSync(path.join(projectPath, 'TODO.md'), 'work\n');
    // Pre-create the wrap branch name so `git checkout -b` fails with
    // "branch already exists." Mock the timestamp seam isn't exposed,
    // but pre-creating any branch whose name our generator could pick
    // works because the failing checkout returns exit ≠ 0 regardless.
    const realExec = commitStep._internal.exec;
    commitStep._internal.exec = async (file, args, opts) => {
      if (file === 'git' && args[0] === 'checkout' && args[1] === '-b') {
        return { exitCode: 128, stdout: '', stderr: 'fatal: A branch named already exists.\n' };
      }
      return realExec(file, args, opts);
    };
    try {
      const ctx = buildContext({});
      const result = await commitStep.run(ctx);
      assert.equal(result.ok, false);
      assert.equal(result.status, 'blocked');
      assert.match(result.blockers[0], /Auto-branch failed/);
      assert.match(result.blockers[1], /allowDirectToMain/,
        'block message must surface the escape-hatch option');
      // main is unchanged
      const log = execSync('git log --oneline', { cwd: projectPath }).toString();
      assert.equal(log.trim().split('\n').length, 1,
        'auto-branch failure must leave main untouched');
    } finally {
      commitStep._internal.exec = realExec;
    }
  });

});

describe('runWrapPipeline — commitSha threading (#139 Chunk 9)', () => {
  const wrapPipelineMod = require('../lib/wrap-pipeline');
  let tmpDir;
  let projectPath;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pipeline-commitsha-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    projectPath = path.join(tmpDir, 'project');
    fs.mkdirSync(projectPath, { recursive: true });
    store.projects.create({
      name: 'commitsha-test',
      path: projectPath
    });
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('surfaces the commit step output.commitSha on the runner return shape', async () => {
    // Stub every other step to no-op so the runner reaches the commit step.
    const restoreHandlers = stubRealHandlers(wrapPipelineMod, ['commit']);
    const origCommit = wrapPipelineMod.STEP_DISPATCH['commit'];
    wrapPipelineMod.STEP_DISPATCH['commit'] = {
      run: async () => ({
        ok: true,
        status: 'done',
        output: { commitSha: 'deadbeefcafe1234567890abcdef01234567890a', message: 'x', flushed: [], stamped: true },
        blockers: []
      })
    };

    try {
      const result = await wrapPipelineMod.runWrapPipeline('commitsha-test');
      assert.equal(result.ok, true);
      assert.equal(result.commitSha, 'deadbeefcafe1234567890abcdef01234567890a',
        'runner must surface commit step output.commitSha at the top level');
    } finally {
      restoreHandlers();
      wrapPipelineMod.STEP_DISPATCH['commit'] = origCommit;
    }
  });

  it('keeps commitSha null when commit step skips (clean session)', async () => {
    const restoreHandlers = stubRealHandlers(wrapPipelineMod, ['commit']);
    const origCommit = wrapPipelineMod.STEP_DISPATCH['commit'];
    wrapPipelineMod.STEP_DISPATCH['commit'] = {
      run: async () => ({
        ok: true,
        status: 'skipped',
        output: { reason: 'no changes to commit', flushed: [], commitSha: null },
        blockers: []
      })
    };

    try {
      const result = await wrapPipelineMod.runWrapPipeline('commitsha-test');
      assert.equal(result.ok, true);
      assert.equal(result.commitSha, null,
        'a skipped (clean) commit step must leave runner commitSha null');
    } finally {
      restoreHandlers();
      wrapPipelineMod.STEP_DISPATCH['commit'] = origCommit;
    }
  });

  it('keeps commitSha null when the pipeline halts before reaching commit', async () => {
    const origAiContent = wrapPipelineMod.STEP_DISPATCH['ai-content'];
    const origCommit = wrapPipelineMod.STEP_DISPATCH['commit'];
    // The first ai-content step (`changelog-update`) is declared blocker:true
    // in the code-owned pipeline, so a blocked result there halts the runner
    // before commit — no pipeline mutation needed.

    wrapPipelineMod.STEP_DISPATCH['ai-content'] = {
      run: async () => ({ ok: false, status: 'blocked', output: null, blockers: ['x'] })
    };
    wrapPipelineMod.STEP_DISPATCH['commit'] = {
      run: async () => {
        throw new Error('commit step must not have run after pipeline halt');
      }
    };

    try {
      const result = await wrapPipelineMod.runWrapPipeline('commitsha-test');
      assert.equal(result.ok, false);
      assert.equal(result.commitSha, null,
        'halted pipeline must leave commitSha null');
    } finally {
      wrapPipelineMod.STEP_DISPATCH['ai-content'] = origAiContent;
      wrapPipelineMod.STEP_DISPATCH['commit'] = origCommit;
    }
  });
});

describe('runWrapPipeline — a project that is not a git repository (#2008)', () => {
  const wrapPipelineMod = require('../lib/wrap-pipeline');
  let tmpDir;
  let projectPath;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pipeline-nonrepo-'));
    store._setBasePath(path.join(tmpDir, 'store'));
    store.init();
    projectPath = path.join(tmpDir, 'project');
    fs.mkdirSync(projectPath, { recursive: true });
    store.projects.create({ name: 'nonrepo-test', path: projectPath });
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs on past a skipped commit to the steps after it (T5)', async () => {
    // Real handlers for the commit and every step after it; the rest are stubbed.
    const realKinds = ['commit', 'continuity-write', 'pr-merge', 'handoff-stage'];
    const restoreHandlers = stubRealHandlers(wrapPipelineMod, [...realKinds, 'priming-roll']);
    const origPriming = wrapPipelineMod.STEP_DISPATCH['priming-roll'];
    const primingPath = path.join(projectPath, '.claude', 'priming', 'build-session.md');
    // A content step's staged write, so the run shows it landing before the skip.
    wrapPipelineMod.STEP_DISPATCH['priming-roll'] = {
      run: async (ctx) => {
        ctx.staged[ctx.step.id] = { primingPath, newContent: 'primed\n', changed: true };
        return { ok: true, status: 'done', output: null, blockers: [] };
      }
    };
    try {
      const result = await wrapPipelineMod.runWrapPipeline('nonrepo-test');
      assert.equal(result.blockedAt, null);
      const byId = Object.fromEntries(result.results.map((r) => [r.stepId, r]));
      assert.equal(byId.commit.status, 'skipped');
      assert.match(byId.commit.output.reason, /not a git repository/);
      for (const id of ['continuity-write', 'apply-pr-resolutions', 'handoff-stage']) {
        assert.ok(byId[id], `${id} is in the run`);
        assert.notEqual(byId[id].status, 'pending', `${id} ran rather than waiting behind a halt`);
      }
      assert.equal(fs.readFileSync(primingPath, 'utf8'), 'primed\n');
    } finally {
      restoreHandlers();
      wrapPipelineMod.STEP_DISPATCH['priming-roll'] = origPriming;
    }
  });
});

describe('bundled wrap_pipeline templates — commit step contract (#139 Chunk 9)', () => {
  // The bundled prawduct / minimal templates must declare
  // `blocker: true` on the commit step so a git failure halts the
  // pipeline. The back-compat shim ignores the `blocker` field, so
  // adding it here doesn't change the legacy NL prompt byte-equal pin.
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-pipeline-commit-bundled-'));
    store._setBasePath(tmpDir);
    store.init();
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('the commit step has blocker:true', () => {
    const commitStep = wrapDefaultPipeline.steps().find((s) => s.kind === 'commit');
    assert.ok(commitStep, 'the pipeline must have a commit step');
    assert.equal(commitStep.blocker, true,
      'commit step must declare blocker:true so failures halt the pipeline');
  });

  // Governance moved out of the wrap and into the Prawduct plugin, so the
  // `critic-check` step and its handler are gone. Rather than pin that one
  // kind's absence, pin the general contract it violated: the pipeline may not
  // declare a step kind the runner cannot dispatch. A step with no handler is
  // silently skipped at runtime, which is exactly how a pipeline ends up
  // promising a gate that never runs.
  it('#570 — the PR gate blocks and runs before commit; applying merges runs after', () => {
    const steps = wrapDefaultPipeline.steps();
    const gateIdx = steps.findIndex((s) => s.kind === 'pr-check');
    const commitIdx = steps.findIndex((s) => s.kind === 'commit');
    const applyIdx = steps.findIndex((s) => s.kind === 'pr-merge');
    assert.ok(gateIdx > -1 && commitIdx > -1 && applyIdx > -1, 'the pipeline ships all three');

    // The runner only halts on `blocker === true || "errors-only"`. Without
    // this the handler would block while the pipeline sailed past it.
    assert.equal(steps[gateIdx].blocker, true,
      'the gate must be declared blocking or it cannot halt the wrap');

    // Ordering is correctness, not taste. The gate goes first so a block
    // costs nothing — no AI prompt has fired, no commit has landed. The
    // merge goes last because it merges the PR the wrap commit belongs to,
    // and `--delete-branch` would otherwise delete the branch mid-wrap.
    assert.ok(gateIdx < commitIdx, 'the gate must block before any work lands');
    assert.ok(applyIdx > commitIdx, 'merges must be enqueued only after the wrap commit');
    assert.notEqual(steps[applyIdx].blocker, true,
      'a step after commit must not block — a halt there strands a half-finished wrap');
  });

  it('every step kind has a dispatch handler (no promised-but-unrunnable steps)', () => {
    const steps = wrapDefaultPipeline.steps();
    assert.ok(steps.length > 0, 'the pipeline must declare steps');
    for (const step of steps) {
      assert.ok(wrapPipeline.STEP_DISPATCH[step.kind],
        `step "${step.id}" is of kind "${step.kind}", which has no handler in ` +
        'STEP_DISPATCH — it would be silently skipped at wrap time');
    }
  });
});

describe('projConfig — lastWrapSha lives outside project.json (#1510)', () => {
  let tmpDir;
  let projectPath;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projconfig-lastwrapsha-'));
    projectPath = path.join(tmpDir, 'project');
    fs.mkdirSync(projectPath, { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('DEFAULT_PROJECT_CONFIG no longer carries lastWrapSha', () => {
    assert.equal(Object.prototype.hasOwnProperty.call(store.DEFAULT_PROJECT_CONFIG, 'lastWrapSha'), false,
      'a default key is written into project.json by every save, which is the churn #1510 removes');
  });

  it('a boundary carried through load/save survives, in the state file and not project.json', () => {
    const wrapState = require('../lib/wrap-state');
    const cfg = store.projectConfig.load(projectPath);
    assert.equal(cfg.lastWrapSha, undefined);
    cfg.lastWrapSha = 'abc123def456';
    store.projectConfig.save(projectPath, cfg);
    const onDisk = JSON.parse(fs.readFileSync(path.join(projectPath, '.tangleclaw', 'project.json'), 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(onDisk, 'lastWrapSha'), false);
    assert.deepEqual(wrapState.readLastWrapSha(projectPath), { sha: 'abc123def456', read: 'recorded', source: 'state', error: null });
  });
});

describe('wrap-step version-bump — pure helpers (open-queue #3, post-#139)', () => {
  const versionBump = require('../lib/wrap-steps/version-bump');

  describe('_todayIsoLocal (#205 — local-zoned date)', () => {
    it('returns YYYY-MM-DD shape (10 chars, separators in correct positions)', () => {
      const out = versionBump._todayIsoLocal();
      assert.equal(typeof out, 'string');
      assert.equal(out.length, 10, 'should be exactly 10 characters');
      assert.equal(out[4], '-', 'separator at index 4');
      assert.equal(out[7], '-', 'separator at index 7');
      assert.match(out, /^\d{4}-\d{2}-\d{2}$/);
    });

    it('returns LOCAL date (not UTC) when the host is in a non-UTC zone (#205 bug-distinguishing pin)', (t) => {
      // The bug was UTC emission; the fix uses local-zone date components.
      // To EXERCISE the bug-vs-fix distinction we need a wall-clock moment
      // where LOCAL date differs from UTC date — i.e. a host TZ with a
      // non-zero offset. On a UTC-host CI (Linux containers default to
      // UTC), local == UTC and the bug never surfaces, so the
      // distinguishing assertion is vacuous. Skip in that case; the wiring
      // pin test below still catches regressions on any host.
      if (new Date().getTimezoneOffset() === 0) {
        t.skip('host is in UTC; local-vs-UTC distinction is unobservable here');
        return;
      }

      const origDate = global.Date;
      try {
        // Pick a UTC moment that lives on a DIFFERENT calendar day than
        // the LOCAL projection of that same moment. `Date.UTC(2026, 4, 23,
        // 6, 30, 0)` = 2026-05-23 06:30 UTC. On every host with a negative
        // offset (Americas), the local projection is 2026-05-22. On every
        // host with a positive offset less than +24h (most of the world),
        // the local projection is also 2026-05-23 but at a different hour
        // — still distinguishable from UTC by `.getDate()` only on the
        // negative-offset half. To stay portable across positive-offset
        // hosts, also try a complementary moment: `Date.UTC(2026, 4, 22,
        // 18, 0, 0)` = 2026-05-22 18:00 UTC. On a Tokyo host (+09:00) this
        // is 2026-05-23 03:00 LOCAL — local IS the date-after.
        //
        // We pick whichever moment puts UTC and LOCAL on different days
        // for the host, then assert the LOCAL date matches what the
        // formatter returns AND differs from `toISOString().slice(0,10)`.
        const candidates = [
          new origDate(origDate.UTC(2026, 4, 23, 6, 30, 0)),   // negative-offset hosts split here
          new origDate(origDate.UTC(2026, 4, 22, 18, 0, 0))    // positive-offset hosts split here
        ];
        const pinned = candidates.find((m) => {
          const utcDay = m.toISOString().slice(0, 10);
          const pad = (n) => String(n).padStart(2, '0');
          const localDay = `${m.getFullYear()}-${pad(m.getMonth() + 1)}-${pad(m.getDate())}`;
          return utcDay !== localDay;
        });
        if (!pinned) {
          // Should not occur in practice — host offset would have to be
          // exactly 0 or a multiple of 24h. Defensive skip rather than a
          // false-positive failure.
          t.skip('could not construct a UTC/LOCAL date-mismatch moment for this host TZ');
          return;
        }

        global.Date = class extends origDate {
          constructor(...args) {
            super(...(args.length === 0 ? [pinned.getTime()] : args));
          }
        };

        const out = versionBump._todayIsoLocal();
        const pad = (n) => String(n).padStart(2, '0');
        const expectedLocal = `${pinned.getFullYear()}-${pad(pinned.getMonth() + 1)}-${pad(pinned.getDate())}`;
        assert.equal(out, expectedLocal,
          `must reflect local date ${expectedLocal} for the pinned UTC moment; got ${out}`);
        assert.notEqual(out, pinned.toISOString().slice(0, 10),
          'must NOT equal the UTC slice — that would mean the old bug still ships');
      } finally {
        global.Date = origDate;
      }
    });

    it('default _internal.todayIso is wired to the local-zoned helper (regression pin for #205)', () => {
      // The bug was the default factory shipping `() => new Date().toISOString().slice(0, 10)`
      // (UTC). The fix wires `_internal.todayIso` to `_todayIsoLocal`. Pin
      // the wiring so a future refactor cannot quietly revert.
      assert.equal(versionBump._internal.todayIso, versionBump._todayIsoLocal,
        '_internal.todayIso must point to _todayIsoLocal (the local-zoned formatter)');
    });
  });

  describe('_parseSemver', () => {
    it('parses canonical x.y.z', () => {
      assert.deepStrictEqual(versionBump._parseSemver('3.16.2'), { major: 3, minor: 16, patch: 2 });
      assert.deepStrictEqual(versionBump._parseSemver('0.0.1'), { major: 0, minor: 0, patch: 1 });
      assert.deepStrictEqual(versionBump._parseSemver('10.20.30'), { major: 10, minor: 20, patch: 30 });
    });

    it('returns null for invalid forms', () => {
      assert.equal(versionBump._parseSemver(''), null);
      assert.equal(versionBump._parseSemver('v3.16.2'), null, 'no `v` prefix accepted');
      assert.equal(versionBump._parseSemver('3.16'), null);
      assert.equal(versionBump._parseSemver('3.16.2-beta'), null, 'pre-release not supported');
      assert.equal(versionBump._parseSemver('not a version'), null);
      assert.equal(versionBump._parseSemver(null), null);
      assert.equal(versionBump._parseSemver(undefined), null);
    });
  });

  describe('_bumpSemver', () => {
    it('patch increments only the patch component', () => {
      assert.equal(versionBump._bumpSemver('3.16.2', 'patch'), '3.16.3');
      assert.equal(versionBump._bumpSemver('0.0.1', 'patch'), '0.0.2');
    });

    it('minor increments minor and resets patch', () => {
      assert.equal(versionBump._bumpSemver('3.16.2', 'minor'), '3.17.0');
      assert.equal(versionBump._bumpSemver('0.0.5', 'minor'), '0.1.0');
    });

    it('major increments major and resets minor + patch', () => {
      assert.equal(versionBump._bumpSemver('3.16.2', 'major'), '4.0.0');
      assert.equal(versionBump._bumpSemver('0.9.9', 'major'), '1.0.0');
    });

    it('returns null for invalid semver input', () => {
      assert.equal(versionBump._bumpSemver('not-a-version', 'patch'), null);
      assert.equal(versionBump._bumpSemver(null, 'minor'), null);
    });

    it('returns null for invalid bump level', () => {
      assert.equal(versionBump._bumpSemver('3.16.2', 'huge'), null);
      assert.equal(versionBump._bumpSemver('3.16.2', null), null);
    });
  });

  describe('_compareSemver / _classifyTopRelease (#203)', () => {
    it('_compareSemver orders by major, then minor, then patch', () => {
      const sv = (s) => versionBump._parseSemver(s);
      assert.equal(versionBump._compareSemver(sv('3.16.1'), sv('3.16.2')), -1);
      assert.equal(versionBump._compareSemver(sv('3.16.2'), sv('3.16.2')), 0);
      assert.equal(versionBump._compareSemver(sv('3.17.0'), sv('3.16.9')), 1);
      assert.equal(versionBump._compareSemver(sv('4.0.0'), sv('3.99.99')), 1);
      assert.equal(versionBump._compareSemver(sv('2.9.9'), sv('3.0.0')), -1);
    });

    it('_classifyTopRelease returns the newest release heading, not a later one', () => {
      const text = [
        '# Changelog', '',
        '## [Unreleased]', '', '### Added', '- x', '',
        '## [3.16.2] - 2026-05-13', '', '### Fixed', '- y', '',
        '## [3.16.1] - 2026-05-13'
      ].join('\n');
      const top = versionBump._classifyTopRelease(text);
      assert.equal(top.kind, 'released');
      assert.deepStrictEqual(top.version, { major: 3, minor: 16, patch: 2 });
    });

    it('_classifyTopRelease reports no release when no release heading exists', () => {
      // The date is deliberately NOT required to classify a heading as a
      // release — demanding it is what mis-blamed undated changelogs on their
      // versioning scheme — so these assert the absence of any heading at all.
      for (const empty of ['## [Unreleased]\n### Added\n- only unreleased\n', '', null, undefined]) {
        assert.equal(versionBump._classifyTopRelease(empty).kind, 'none');
      }
    });
  });

  describe('_parseUnreleased', () => {
    it('finds the [Unreleased] block and categorizes subsections', () => {
      const text = [
        '# Changelog', '',
        '## [Unreleased]', '',
        '### Added', '- New thing', '',
        '### Fixed', '- Old bug', '',
        '## [3.16.2] - 2026-05-13', '',
        '### Fixed', '- Earlier release fix'
      ].join('\n');
      const r = versionBump._parseUnreleased(text);
      assert.equal(r.ok, true);
      assert.deepStrictEqual(r.subsections, ['Added', 'Fixed']);
      assert.equal(r.hasEntries, true);
    });

    it('endIdx stops at the next ## [ heading (does not bleed past)', () => {
      const text = [
        '## [Unreleased]', '',
        '### Added', '- One', '',
        '## [1.0.0] - 2026-01-01', '',
        '### Fixed', '- Earlier fix'
      ].join('\n');
      const r = versionBump._parseUnreleased(text);
      // Subsections should only contain "Added" (from [Unreleased]), not "Fixed" from [1.0.0].
      assert.deepStrictEqual(r.subsections, ['Added']);
    });

    it('reports hasEntries:false when [Unreleased] body has only blank lines or comments', () => {
      const text = ['## [Unreleased]', '', '', '## [1.0.0] - 2026-01-01'].join('\n');
      const r = versionBump._parseUnreleased(text);
      assert.equal(r.ok, true);
      assert.equal(r.hasEntries, false);
      assert.deepStrictEqual(r.subsections, []);
    });

    it('reports ok:false when [Unreleased] heading is missing', () => {
      const text = ['# Changelog', '', '## [3.16.0] - 2026-05-12', '### Added', '- thing'].join('\n');
      const r = versionBump._parseUnreleased(text);
      assert.equal(r.ok, false);
    });

    it('handles empty / nullish input safely', () => {
      assert.equal(versionBump._parseUnreleased('').ok, false);
      assert.equal(versionBump._parseUnreleased(null).ok, false);
      assert.equal(versionBump._parseUnreleased(undefined).ok, false);
    });

    it('dedupes subsections that appear twice (legal but unusual)', () => {
      const text = [
        '## [Unreleased]', '',
        '### Added', '- One', '',
        '### Added', '- Two', '',
        '## [1.0.0] - 2026-01-01'
      ].join('\n');
      const r = versionBump._parseUnreleased(text);
      assert.deepStrictEqual(r.subsections, ['Added']);
    });

    it('recognizes the `### Internal` subsection (#231) and surfaces it alongside the Keep-a-Changelog set', () => {
      // Pin: SUBSECTION_RE must include `Internal` so the parser
      // surfaces it for the bump-level decider. The bump-level
      // exclusion happens in `_decideBumpLevel`, not here.
      const text = [
        '## [Unreleased]', '',
        '### Internal', '- Refactor: extract helper', '',
        '### Added', '- New user-visible feature', '',
        '## [1.0.0] - 2026-01-01'
      ].join('\n');
      const r = versionBump._parseUnreleased(text);
      assert.equal(r.ok, true);
      assert.equal(r.hasEntries, true);
      assert.deepStrictEqual(r.subsections, ['Internal', 'Added'],
        'both subsections must be surfaced in source order');
    });
  });

  describe('_decideBumpLevel', () => {
    function parsed(subsections, body = '') {
      return { subsections, bodyLines: body.split('\n') };
    }

    it('options.bumpLevel override wins over heuristic', () => {
      assert.equal(versionBump._decideBumpLevel(parsed(['Added']), { bumpLevel: 'patch' }), 'patch');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed']), { bumpLevel: 'major' }), 'major');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed'], 'BREAKING: change'), { bumpLevel: 'patch' }),
        'patch', 'override beats BREAKING marker');
    });

    it('rejects unknown override values and falls through to heuristic', () => {
      assert.equal(versionBump._decideBumpLevel(parsed(['Added']), { bumpLevel: 'huge' }), 'minor');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed']), { bumpLevel: '' }), 'patch');
    });

    it('BREAKING marker in body forces major (sans override)', () => {
      // Marker must look intentional — `BREAKING:` or `BREAKING(scope)`
      // — per the tightened regex (PR #202 Critic n1).
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed'], 'A line with BREAKING: api change'), {}), 'major');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed'], '- BREAKING(api): renamed thing'), {}), 'major');
      assert.equal(versionBump._decideBumpLevel(parsed(['Added'], 'normal entry'), {}), 'minor',
        'no BREAKING → falls through to subsection vote');
    });

    it('casual uppercase BREAKING without a marker does NOT force major (PR #202 Critic n1)', () => {
      // Pre-tightening, `\bBREAKING\b` would have falsely matched
      // these. New regex requires `:` or `(` immediately following
      // the BREAKING word.
      assert.equal(versionBump._decideBumpLevel(parsed(['Added'], '## NOT BREAKING — just renamed'), {}), 'minor');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed'], '- discussed BREAKING changes but none shipped'), {}), 'patch');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed'], '- BREAKING discussion was wrong'), {}), 'patch',
        'BREAKING followed by space-and-letter must NOT match');
    });

    it('minor-trigger subsections: Added, Changed, Removed, Deprecated', () => {
      assert.equal(versionBump._decideBumpLevel(parsed(['Added']), {}), 'minor');
      assert.equal(versionBump._decideBumpLevel(parsed(['Changed']), {}), 'minor');
      assert.equal(versionBump._decideBumpLevel(parsed(['Removed']), {}), 'minor');
      assert.equal(versionBump._decideBumpLevel(parsed(['Deprecated']), {}), 'minor');
    });

    it('patch-only when only Fixed or Security entries present', () => {
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed']), {}), 'patch');
      assert.equal(versionBump._decideBumpLevel(parsed(['Security']), {}), 'patch');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed', 'Security']), {}), 'patch');
    });

    it('mixed Added + Fixed → minor (Added trumps)', () => {
      assert.equal(versionBump._decideBumpLevel(parsed(['Added', 'Fixed']), {}), 'minor');
      assert.equal(versionBump._decideBumpLevel(parsed(['Fixed', 'Added']), {}), 'minor',
        'order within subsections must not matter');
    });

    it('defaults to patch when no subsections (defensive)', () => {
      assert.equal(versionBump._decideBumpLevel(parsed([]), {}), 'patch');
    });

    describe('`### Internal` subsection (#231)', () => {
      it('Internal-only [Unreleased] → patch (refactor-only releases stay at patch)', () => {
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal']), {}), 'patch');
      });

      it('Internal + Fixed → patch (both are patch-tier; no minor escalation)', () => {
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal', 'Fixed']), {}), 'patch');
        assert.equal(versionBump._decideBumpLevel(parsed(['Fixed', 'Internal']), {}), 'patch',
          'order must not matter');
      });

      it('Internal + Added → minor (user-visible Added wins; Internal does not veto)', () => {
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal', 'Added']), {}), 'minor');
        assert.equal(versionBump._decideBumpLevel(parsed(['Added', 'Internal']), {}), 'minor',
          'order must not matter');
      });

      it('Internal + Changed → minor (Changed is user-visible per Keep-a-Changelog)', () => {
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal', 'Changed']), {}), 'minor');
      });

      it('Internal + Removed → minor and Internal + Deprecated → minor (table↔test parity)', () => {
        // Pins the remaining two minor-trigger subsections against
        // Internal so the bump-level table in CLAUDE.md is fully
        // covered. Critic-recommended (#231 PR review).
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal', 'Removed']), {}), 'minor');
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal', 'Deprecated']), {}), 'minor');
      });

      it('`options.bumpLevel: \'minor\'` override on Internal-only [Unreleased] still bumps minor', () => {
        // The override path short-circuits the subsection vote (see
        // `_decideBumpLevel` precedence). Pinning this guarantees an
        // operator can still force minor on a refactor-only release
        // — #231's "stays patch by *default*" half is asserted, but
        // the override escape hatch is preserved.
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal']), { bumpLevel: 'minor' }), 'minor');
        assert.equal(versionBump._decideBumpLevel(parsed(['Internal']), { bumpLevel: 'major' }), 'major',
          'major override also wins over Internal-only patch-default');
      });

      it('BREAKING marker still wins over Internal-only body', () => {
        assert.equal(
          versionBump._decideBumpLevel(parsed(['Internal'], '- BREAKING: API renamed'), {}),
          'major',
          'BREAKING precedence is unchanged by the #231 work'
        );
      });
    });
  });

  describe('_promoteUnreleased', () => {
    it('promotes the [Unreleased] body to a dated release section', () => {
      const before = [
        '# Changelog', '',
        '## [Unreleased]', '',
        '### Added', '- New feature', '',
        '## [3.16.2] - 2026-05-13', '',
        '### Fixed', '- Old bug'
      ].join('\n');
      const after = versionBump._promoteUnreleased(before, '3.17.0', '2026-05-22');

      // [Unreleased] still present + empty
      const lines = after.split('\n');
      const unreleasedIdx = lines.findIndex((l) => /^## \[Unreleased\]/.test(l));
      const newReleaseIdx = lines.findIndex((l) => /^## \[3\.17\.0\] - 2026-05-22/.test(l));
      const oldReleaseIdx = lines.findIndex((l) => /^## \[3\.16\.2\]/.test(l));
      assert.ok(unreleasedIdx !== -1, '[Unreleased] should still exist');
      assert.ok(newReleaseIdx > unreleasedIdx, 'new release section appears after [Unreleased]');
      assert.ok(oldReleaseIdx > newReleaseIdx, 'new release section appears before the prior release');

      // [Unreleased] body is now empty (no entries between [Unreleased] and new release)
      const unreleasedBody = lines.slice(unreleasedIdx + 1, newReleaseIdx).join('\n').trim();
      assert.equal(unreleasedBody, '', 'old [Unreleased] body must be moved, not duplicated');

      // New release section carries the original Added entry
      const newReleaseBody = lines.slice(newReleaseIdx + 1, oldReleaseIdx).join('\n');
      assert.match(newReleaseBody, /### Added/);
      assert.match(newReleaseBody, /- New feature/);

      // Prior release section preserved byte-for-byte
      const priorBody = lines.slice(oldReleaseIdx).join('\n');
      assert.match(priorBody, /### Fixed/);
      assert.match(priorBody, /- Old bug/);
    });

    it('does NOT auto-insert a `> 🛟` or `> 🚀` banner (curated decision per repo convention)', () => {
      const before = [
        '## [Unreleased]', '',
        '### Fixed', '- Patch bug', '',
        '## [1.0.0] - 2026-01-01'
      ].join('\n');
      const after = versionBump._promoteUnreleased(before, '1.0.1', '2026-05-22');
      assert.ok(!/^> 🛟/m.test(after), 'must not auto-insert 🛟 bug-fix banner');
      assert.ok(!/^> 🚀/m.test(after), 'must not auto-insert 🚀 feature banner');
    });

    it('returns the input unchanged when [Unreleased] is missing', () => {
      const before = '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n### Fixed\n- thing\n';
      assert.equal(versionBump._promoteUnreleased(before, '1.0.1', '2026-05-22'), before);
    });

    it('preserves multi-paragraph entries with nested bullets', () => {
      const before = [
        '## [Unreleased]', '',
        '### Added', '',
        '- Feature with a long description',
        '  - Nested sub-point one',
        '  - Nested sub-point two',
        '',
        '- Another feature', '',
        '## [1.0.0] - 2026-01-01'
      ].join('\n');
      const after = versionBump._promoteUnreleased(before, '1.1.0', '2026-05-22');
      assert.match(after, /## \[1\.1\.0\] - 2026-05-22[\s\S]*Feature with a long description[\s\S]*Nested sub-point one[\s\S]*Nested sub-point two[\s\S]*Another feature/);
    });

    it('emits exactly one blank line between [Unreleased] heading and the new dated release heading (PR #202 Critic coverage gap)', () => {
      // Byte-exact whitespace pin — a stray double-blank-line between the
      // [Unreleased] heading and the new release heading would render
      // weirdly in `gh pr view` and look messy in editor diffs.
      const before = [
        '## [Unreleased]', '',
        '### Added', '- thing', '',
        '## [1.0.0] - 2026-01-01'
      ].join('\n');
      const after = versionBump._promoteUnreleased(before, '1.1.0', '2026-05-22');
      const lines = after.split('\n');
      const unreleasedIdx = lines.findIndex((l) => /^## \[Unreleased\]/.test(l));
      const newReleaseIdx = lines.findIndex((l) => /^## \[1\.1\.0\] - 2026-05-22/.test(l));
      assert.equal(newReleaseIdx - unreleasedIdx, 2,
        `expected exactly one blank line between [Unreleased] (line ${unreleasedIdx}) and new release (line ${newReleaseIdx}), got ${newReleaseIdx - unreleasedIdx - 1} blank line(s)`);
      assert.equal(lines[unreleasedIdx + 1].trim(), '', 'the line between must be blank');
    });

    it('promoted CHANGELOG output satisfies the structural invariants from test/changelog-structure.test.js (PR #202 Critic coverage gap)', () => {
      // Cross-file integrity pin: run the bump output through the same
      // detectors `test/changelog-structure.test.js` uses to gate the
      // real CHANGELOG.md. Regexes duplicated here (source of truth:
      // test/changelog-structure.test.js:12-13). Drift would surface as
      // a test failure in BOTH places, which is the desired symmetry.
      const RELEASE_HEADING_RE = /^## \[(\d+)\.(\d+)\.(\d+)\] - \d{4}-\d{2}-\d{2}\s*$/;
      const UNRELEASED_HEADING_RE = /^## \[Unreleased\]\s*$/;

      const before = [
        '# Changelog', '',
        '## [Unreleased]', '',
        '### Added', '- thing', '',
        '## [3.16.2] - 2026-05-13', '', '### Fixed', '- earlier', '',
        '## [3.16.1] - 2026-05-13', '', '### Fixed', '- earlier-earlier'
      ].join('\n');
      const after = versionBump._promoteUnreleased(before, '3.17.0', '2026-05-22');
      const lines = after.split('\n');

      // 1. Heading sequence: parseable + descending semver order + no dups
      const headings = [];
      lines.forEach((line) => {
        const m = line.match(RELEASE_HEADING_RE);
        if (m) headings.push({ v: [Number(m[1]), Number(m[2]), Number(m[3])], s: `${m[1]}.${m[2]}.${m[3]}` });
      });
      assert.equal(headings.length, 3, 'three released headings expected (3.17.0 + 3.16.2 + 3.16.1)');
      // Descending order
      for (let i = 1; i < headings.length; i++) {
        const a = headings[i - 1].v;
        const b = headings[i].v;
        const aGt = a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
        assert.ok(aGt || (a[0] === b[0] && a[1] === b[1] && a[2] === b[2]),
          `headings out of order: ${headings[i - 1].s} should be >= ${headings[i].s}`);
      }
      // No duplicates
      const seen = new Set();
      for (const h of headings) {
        assert.ok(!seen.has(h.s), `duplicate heading detected: ${h.s}`);
        seen.add(h.s);
      }
      // [Unreleased] still present
      assert.ok(lines.some((l) => UNRELEASED_HEADING_RE.test(l)), '[Unreleased] heading must survive promotion');
    });
  });
});

describe('wrap-step version-bump — integration with commit._flushStagedWrites (PR #202 Critic coverage gap)', () => {
  const versionBump = require('../lib/wrap-steps/version-bump');
  const commitStep = require('../lib/wrap-steps/commit');
  let tmpRoot;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-vb-flush-'));
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('two composite-keyed staged entries flush correctly through commit._flushStagedWrites', async () => {
    // Bridge test between handler + commit step: version-bump's
    // staging is duck-typed at `commit.js:_flushStagedWrites`. This
    // pin proves the two composite-keyed entries both make it to
    // disk in a single flush call.
    const projDir = fs.mkdtempSync(path.join(tmpRoot, 'proj-'));
    // #1702 changed the unconfigured default to operator — this test is
    // about the flush path, not release mode, so pin agent explicitly.
    fs.mkdirSync(path.join(projDir, '.tangleclaw'));
    fs.writeFileSync(path.join(projDir, '.tangleclaw', 'project.json'), JSON.stringify({ releaseMode: 'agent' }));
    fs.writeFileSync(path.join(projDir, 'version.json'), JSON.stringify({ version: '3.16.2', name: 'sample' }));
    fs.writeFileSync(path.join(projDir, 'CHANGELOG.md'),
      '## [Unreleased]\n\n### Added\n- A new feature\n\n## [3.16.0] - 2026-05-12\n');

    const origToday = versionBump._internal.todayIso;
    versionBump._internal.todayIso = () => '2026-05-22';
    try {
      const ctx = {
        project: { name: 'flush-bridge', path: projDir },
        step: { id: 'version-bump', kind: 'version-bump' },
        staged: {},
        options: {}
      };
      const result = await versionBump.run(ctx);
      assert.equal(result.status, 'done');

      const flushed = commitStep._flushStagedWrites(ctx.staged);
      // Both staged entries must flush (paths differ by file).
      assert.equal(flushed.length, 2, 'both staged entries must flush');
      const flushedPaths = flushed.map((f) => f.path).sort();
      assert.deepStrictEqual(flushedPaths, [
        path.join(projDir, 'CHANGELOG.md'),
        path.join(projDir, 'version.json')
      ]);

      // Confirm bytes on disk match the staged content.
      const writtenVj = JSON.parse(fs.readFileSync(path.join(projDir, 'version.json'), 'utf8'));
      assert.equal(writtenVj.version, '3.17.0', 'version.json on disk reflects the bump');
      assert.equal(writtenVj.name, 'sample', 'sibling fields preserved on disk');

      const writtenCl = fs.readFileSync(path.join(projDir, 'CHANGELOG.md'), 'utf8');
      assert.match(writtenCl, /## \[3\.17\.0\] - 2026-05-22/);
      assert.match(writtenCl, /## \[Unreleased\]/);
    } finally {
      versionBump._internal.todayIso = origToday;
    }
  });
});

// ADR 0011 (docs/adr/0011-prawduct-boundary.md): `.prawduct/` is plugin-owned
// state TangleClaw reads at agreed paths and never authors. A release promote
// must therefore stage and flush nothing under `.prawduct/`, even when the
// prawduct ledger holds lines a release might seem to want updated.
describe('wrap-step version-bump — never writes inside .prawduct/ (ADR 0011)', () => {
  const versionBump = require('../lib/wrap-steps/version-bump');
  const commitStep = require('../lib/wrap-steps/commit');
  let tmpRoot;
  let origInternal;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-vb-adr0011-'));
    origInternal = { ...versionBump._internal };
  });

  after(() => {
    Object.assign(versionBump._internal, origInternal);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    Object.assign(versionBump._internal, origInternal);
    versionBump._internal.todayIso = () => '2026-09-24';
  });

  it('a promote with a status=merged prawduct ledger stages and flushes only version + CHANGELOG', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'proj-'));
    // #1702 changed the unconfigured default to operator — this test is
    // about the ADR 0011 write boundary, not release mode.
    fs.mkdirSync(path.join(dir, '.tangleclaw'));
    fs.writeFileSync(path.join(dir, '.tangleclaw', 'project.json'), JSON.stringify({ releaseMode: 'agent' }));
    fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version: '1.2.3' }));
    fs.writeFileSync(path.join(dir, 'CHANGELOG.md'),
      '## [Unreleased]\n\n### Fixed\n- a fix\n\n## [1.2.3] - 2026-07-01\n');
    const ledgerPath = path.join(dir, '.prawduct', 'change-log.md');
    const ledger = '# Change Log\n<!-- prawduct: type=fix | chunks=42 | scope=demo | status=merged -->\n- body\n';
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, ledger);

    const c = { project: { name: 'adr0011-proj', path: dir }, step: { id: 'version-bump', kind: 'version-bump' }, staged: {}, options: {} };
    const result = await versionBump.run(c);
    assert.equal(result.status, 'done', 'the promote itself still happens');

    assert.deepStrictEqual(Object.keys(c.staged).sort(), ['version-bump:changelog', 'version-bump:version-json']);
    const prawductDir = path.join(dir, '.prawduct') + path.sep;
    for (const [key, entry] of Object.entries(c.staged)) {
      assert.ok(!String(entry.primingPath).startsWith(prawductDir), `${key} stages a write inside .prawduct/`);
    }
    assert.equal(result.output.changeLog, undefined);
    assert.equal(result.output.changeLogWarning, undefined);
    assert.doesNotMatch(result.output.detail, /stamp/i);

    const flushed = commitStep._flushStagedWrites(c.staged);
    assert.equal(flushed.length, 2, 'only version.json + CHANGELOG.md flush');
    assert.equal(fs.readFileSync(ledgerPath, 'utf8'), ledger, 'the prawduct ledger is byte-identical');
    assert.match(fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8'), /## \[1\.2\.4\] - 2026-09-24/);
  });
});

describe('wrap-step version-bump — handler (open-queue #3, post-#139)', () => {
  const versionBump = require('../lib/wrap-steps/version-bump');
  let tmpDir;
  let origInternal;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-vb-'));
    origInternal = { ...versionBump._internal };
  });

  after(() => {
    Object.assign(versionBump._internal, origInternal);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeProject(name) {
    const dir = fs.mkdtempSync(path.join(tmpDir, `${name}-`));
    return { name, path: dir };
  }

  // #1702 changed the unconfigured default to operator — tests in this block
  // whose subject is the bump mechanics (not release mode itself) opt into
  // agent explicitly, the same way they always configured it before #1702.
  function setAgentMode(project) {
    fs.mkdirSync(path.join(project.path, '.tangleclaw'), { recursive: true });
    fs.writeFileSync(path.join(project.path, '.tangleclaw', 'project.json'), JSON.stringify({ releaseMode: 'agent' }));
  }

  function freshContext(project, options) {
    return {
      project,
      step: { id: 'version-bump', kind: 'version-bump' },
      staged: {},
      options: options || {}
    };
  }

  beforeEach(() => {
    versionBump._internal.todayIso = () => '2026-05-22';
  });

  it('skips when project.path is missing', async () => {
    const result = await versionBump.run({ step: {}, staged: {}, options: {} });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'skipped');
    assert.equal(result.output.skipped, undefined, '#204: output.skipped no longer set — status is the canonical skip signal');
    assert.match(result.output.reason, /no project path/i);
  });

  it('skips when neither version.json nor package.json is present (#298)', async () => {
    const project = makeProject('no-version-json');
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'), '## [Unreleased]\n### Added\n- x\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /not version-tracked/i);
  });

  it('skips when version.json is malformed JSON', async () => {
    const project = makeProject('bad-json');
    fs.writeFileSync(path.join(project.path, 'version.json'), '{not valid');
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'), '## [Unreleased]\n### Added\n- x\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /unreadable|invalid/i);
  });

  it('skips with a neutral reason when version.json "version" is non-semver (#318)', async () => {
    const project = makeProject('non-semver');
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '2.85.0.1' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'), '## [Unreleased]\n### Added\n- x\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    // Neutral wording — no alarming "missing or non-semver"; explains it's expected.
    assert.match(result.output.reason, /isn't MAJOR\.MINOR\.PATCH semver/);
    assert.match(result.output.reason, /manages its own versioning/);
    assert.doesNotMatch(result.output.reason, /missing or non-semver/);
  });

  it('skips with a "no version field" reason when version.json lacks a version (#318)', async () => {
    const project = makeProject('no-version');
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ name: 'x' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'), '## [Unreleased]\n### Added\n- x\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /no "version" field/);
  });

  it('skips when versionBumpEnabled is false, before reading version.json (#318 opt-out)', async () => {
    const project = makeProject('optout');
    // A perfectly bumpable setup — only the opt-out should stop it.
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '1.2.3' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'), '## [Unreleased]\n### Added\n- x\n');
    store.projectConfig.save(project.path, { ...store.projectConfig.load(project.path), versionBumpEnabled: false });
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /disabled for this project/);
  });

  it('skips when CHANGELOG.md is missing', async () => {
    const project = makeProject('no-changelog');
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /CHANGELOG\.md not found/i);
  });

  it('skips when [Unreleased] section is missing', async () => {
    const project = makeProject('no-unreleased');
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '# Changelog\n\n## [3.16.0] - 2026-05-12\n### Added\n- thing\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /\[Unreleased\] section not found/i);
  });

  it('skips when [Unreleased] has no entries (already released)', async () => {
    const project = makeProject('empty-unreleased');
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n\n## [3.16.0] - 2026-05-12\n### Added\n- thing\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /no entries/i);
  });

  it('done path stages both writes and returns output with from/to/bumpLevel/detail', async () => {
    const project = makeProject('happy');
    setAgentMode(project);
    fs.writeFileSync(path.join(project.path, 'version.json'),
      JSON.stringify({ version: '3.16.2', name: 'sample' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n\n### Added\n- A new feature\n\n## [3.16.0] - 2026-05-12\n### Added\n- thing\n');
    const ctx = freshContext(project);
    const result = await versionBump.run(ctx);

    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(result.output.from, '3.16.2');
    assert.equal(result.output.to, '3.17.0', 'Added subsection → minor bump');
    assert.equal(result.output.bumpLevel, 'minor');
    assert.equal(result.output.versionFile, 'version.json', '#298: source file surfaced');
    assert.equal(result.output.detail, '3.16.2 → 3.17.0 (minor, version.json)');

    // Two staged writes under composite keys
    assert.ok(ctx.staged['version-bump:version-json'], 'version-json staging missing');
    assert.ok(ctx.staged['version-bump:changelog'], 'changelog staging missing');
    const vjEntry = ctx.staged['version-bump:version-json'];
    const clEntry = ctx.staged['version-bump:changelog'];
    assert.equal(vjEntry.primingPath, path.join(project.path, 'version.json'));
    assert.equal(clEntry.primingPath, path.join(project.path, 'CHANGELOG.md'));
    assert.equal(vjEntry.changed, true);
    assert.equal(clEntry.changed, true);
    assert.equal(vjEntry.bumpLevel, 'minor');
    assert.equal(vjEntry.oldVersion, '3.16.2');
    assert.equal(vjEntry.newVersion, '3.17.0');

    // version.json content preserves sibling fields and bumps version
    const newVj = JSON.parse(vjEntry.newContent);
    assert.equal(newVj.version, '3.17.0');
    assert.equal(newVj.name, 'sample', 'sibling fields must be preserved');

    // CHANGELOG content promoted with today's date
    assert.match(clEntry.newContent, /## \[3\.17\.0\] - 2026-05-22/);
    assert.match(clEntry.newContent, /## \[Unreleased\]/);
  });

  it('skips (drift guard #203) when newVersion is not strictly greater than CHANGELOG top released', async () => {
    // version.json trails the changelog: version.json says 3.16.0, but the
    // changelog already publishes 3.16.2 at top. A patch bump → 3.16.1 ≤
    // 3.16.2, so promoting would insert an out-of-order heading. Refuse.
    const project = makeProject('drift');
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.0' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n\n### Fixed\n- a bug\n\n## [3.16.2] - 2026-05-13\n### Fixed\n- earlier\n');
    const ctx = freshContext(project);
    const result = await versionBump.run(ctx);

    assert.equal(result.ok, true, 'must skip, never block (ADR 0002)');
    assert.equal(result.status, 'skipped');
    assert.match(result.output.reason, /refusing to bump/i);
    assert.match(result.output.reason, /3\.16\.1/, 'reason names the rejected newVersion');
    assert.match(result.output.reason, /3\.16\.2/, 'reason names the top released version');
    assert.match(result.output.reason, /drift/i);
    // No writes staged — nothing should be promoted on the drift path.
    assert.equal(ctx.staged['version-bump:version-json'], undefined);
    assert.equal(ctx.staged['version-bump:changelog'], undefined);
  });

  it('proceeds when newVersion equals top-released +1 patch (boundary — not a drift)', async () => {
    // version.json 3.16.2, top released 3.16.2, patch bump → 3.16.3 > 3.16.2: OK.
    const project = makeProject('boundary-ok');
    setAgentMode(project);
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n\n### Fixed\n- a bug\n\n## [3.16.2] - 2026-05-13\n### Fixed\n- earlier\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.status, 'done');
    assert.equal(result.output.to, '3.16.3');
  });

  it('options.bumpLevel override wins over the Added → minor heuristic', async () => {
    const project = makeProject('override');
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n### Added\n- thing\n\n## [3.16.0] - 2026-05-12\n');
    const ctx = freshContext(project, { bumpLevel: 'major' });
    const result = await versionBump.run(ctx);
    assert.equal(result.status, 'done');
    assert.equal(result.output.to, '4.0.0', 'override must win');
    assert.equal(result.output.bumpLevel, 'major');
  });

  it('BREAKING marker forces major bump without override', async () => {
    const project = makeProject('breaking');
    setAgentMode(project);
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n### Fixed\n- BREAKING: a transformative fix\n\n## [3.16.0] - 2026-05-12\n');
    const ctx = freshContext(project);
    const result = await versionBump.run(ctx);
    assert.equal(result.output.to, '4.0.0');
    assert.equal(result.output.bumpLevel, 'major');
  });

  it('idempotent on re-wrap: after a bump, a second run skips ("no entries")', async () => {
    const project = makeProject('idempotent');
    setAgentMode(project);
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n### Added\n- One feature\n\n## [3.16.0] - 2026-05-12\n');

    // First run: real wrap pipeline would have the commit step flush
    // the staged writes; here we simulate that by writing the new
    // CHANGELOG content to disk ourselves.
    const ctx1 = freshContext(project);
    const result1 = await versionBump.run(ctx1);
    assert.equal(result1.status, 'done');
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      ctx1.staged['version-bump:changelog'].newContent);
    fs.writeFileSync(path.join(project.path, 'version.json'),
      ctx1.staged['version-bump:version-json'].newContent);

    // Second run should observe empty [Unreleased] and skip
    const ctx2 = freshContext(project);
    const result2 = await versionBump.run(ctx2);
    assert.equal(result2.status, 'skipped', 'idempotent re-wrap must skip');
    assert.equal(Object.keys(ctx2.staged).length, 0, 'no staging on skip');
  });

  it('only Fixed in [Unreleased] → patch bump', async () => {
    const project = makeProject('patch-only');
    setAgentMode(project);
    fs.writeFileSync(path.join(project.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
    fs.writeFileSync(path.join(project.path, 'CHANGELOG.md'),
      '## [Unreleased]\n### Fixed\n- Bug fix\n\n## [3.16.0] - 2026-05-12\n');
    const result = await versionBump.run(freshContext(project));
    assert.equal(result.output.to, '3.16.3');
    assert.equal(result.output.bumpLevel, 'patch');
  });

  it('never blocks — runner contract is "ok:true always"', async () => {
    // Sweep every skip path verified above + the happy path; assert ok===true
    // and no blockers across the lot. This is the contract pin.
    const scenarios = [
      { setup: () => ({ step: {}, staged: {}, options: {} }) },
      { setup: () => freshContext(makeProject('no-vj')) },
      { setup: () => {
          const p = makeProject('happy-sweep');
          setAgentMode(p);
          fs.writeFileSync(path.join(p.path, 'version.json'), JSON.stringify({ version: '3.16.2' }));
          fs.writeFileSync(path.join(p.path, 'CHANGELOG.md'),
            '## [Unreleased]\n### Added\n- x\n\n## [3.16.0] - 2026-05-12\n');
          return freshContext(p);
        }
      }
    ];
    for (const { setup } of scenarios) {
      const ctx = setup();
      const result = await versionBump.run(ctx);
      assert.equal(result.ok, true, `scenario must return ok:true; got ${JSON.stringify(result)}`);
      assert.deepStrictEqual(result.blockers, [], `scenario must have empty blockers`);
    }
  });
});

// #627 — the "step N of M" denominator counts only the content prompts a wrap
// will actually send, so the number the operator sees matches the prompts they
// see. `index-describe` is excluded (it delegates conditionally at its own
// position, after the denominator is fixed) — so a normal wrap reads "of 3".
describe('_planAiContentPrompts — the content-prompt denominator (#627)', () => {
  const baseSteps = () => defaultPipeline.steps();

  it('default pipeline on a tmux session → the three fixed content steps, in order', () => {
    const plan = wrapPipeline._planAiContentPrompts(baseSteps(), null, {}, { tmuxSession: 'sess' });
    assert.deepEqual(plan, ['changelog-update', 'learnings-capture', 'memory-update']);
  });

  it('excludes index-describe — a normal wrap reads "of 3", not "of 4"', () => {
    const plan = wrapPipeline._planAiContentPrompts(baseSteps(), null, {}, { tmuxSession: 'sess' });
    assert.ok(!plan.includes('index-describe'), 'index-describe must not be counted');
    assert.equal(plan.length, 3);
  });

  it('a content step disabled by wrapStepOverrides drops out of the count', () => {
    const plan = wrapPipeline._planAiContentPrompts(
      baseSteps(), { 'learnings-capture': { enabled: false } }, {}, { tmuxSession: 'sess' }
    );
    assert.deepEqual(plan, ['changelog-update', 'memory-update']);
  });

  it('a content step opted out for this run via skipAiContent drops out', () => {
    const plan = wrapPipeline._planAiContentPrompts(
      baseSteps(), null, { skipAiContent: { 'changelog-update': true } }, { tmuxSession: 'sess' }
    );
    assert.deepEqual(plan, ['learnings-capture', 'memory-update']);
  });

  it('a webui session counts only steps the gateway can carry (captureFields + captureFile)', () => {
    const plan = wrapPipeline._planAiContentPrompts(baseSteps(), null, {}, { sessionMode: 'webui' });
    // changelog-update / learnings-capture have no captureFile → they honestly
    // skip over the bridge, so only memory-update prompts.
    assert.deepEqual(plan, ['memory-update']);
  });

  it('no session behaves like the tmux path (all three)', () => {
    const plan = wrapPipeline._planAiContentPrompts(baseSteps(), null, {}, null);
    assert.deepEqual(plan, ['changelog-update', 'learnings-capture', 'memory-update']);
  });

  it('a webui step whose capture contract is ALL optional is still counted (#1379)', () => {
    // The roster and `_runGatewayCapture` must answer "does this step capture?"
    // the same way. The handler asks `_hasCaptureContract`, which counts
    // optional fields; a roster asking `captureFields.length > 0` would drop
    // this step from the denominator while the wrap went on prompting it, so
    // the operator's "step N of M" and every later ordinal would be short by
    // one. Driven with a synthetic step because the shipped pipeline has no
    // optional-only member yet — which is exactly why the drift would ship
    // unnoticed.
    const steps = baseSteps().concat([{
      id: 'judgment-only',
      kind: 'ai-content',
      prompt: 'write the judgment blocks',
      optionalCaptureFields: ['delta'],
      captureFile: '.tangleclaw/.wrap-summary.md'
    }]);
    const plan = wrapPipeline._planAiContentPrompts(steps, null, {}, { sessionMode: 'webui' });
    assert.deepEqual(plan, ['memory-update', 'judgment-only']);
  });

  it('a webui step with capture fields but NO captureFile is still excluded', () => {
    // The other half of the predicate, pinned so widening it to optional
    // fields did not quietly drop the captureFile requirement: over the bridge
    // there is no file to read back, so such a step honestly skips.
    const steps = baseSteps().concat([{
      id: 'no-file',
      kind: 'ai-content',
      prompt: 'write something',
      optionalCaptureFields: ['delta']
    }]);
    const plan = wrapPipeline._planAiContentPrompts(steps, null, {}, { sessionMode: 'webui' });
    assert.deepEqual(plan, ['memory-update']);
  });
});
