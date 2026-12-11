'use strict';

/*
 * Unit tests for the pure helpers in `public/wrap-drawer.js` (#139 Chunk 10).
 *
 * The helpers translate the runner's `pipelineResult` shape into a view
 * model that the drawer renders, plus collect retry-options out of the
 * decision-widget DOM. Mirrors the vm-sandbox pattern from
 * `frontend-api-errors.test.js` — load the helper into a sandbox once,
 * exercise the exported functions. DOM is unavailable here, but the
 * helpers are intentionally DOM-free so they're testable in pure Node.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HELPER_PATH = path.join(__dirname, '..', 'public', 'wrap-drawer.js');
const HELPER_SRC = fs.readFileSync(HELPER_PATH, 'utf8');

/**
 * Build a sandbox with a `window` shim and evaluate wrap-drawer.js into
 * it. Returns the `tcWrapDrawerHelpers` namespace attached to window.
 * @returns {object} helpers
 */
function loadHelpers() {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(HELPER_SRC, sandbox);
  return sandbox.window.tcWrapDrawerHelpers;
}

/**
 * Strip vm-context Object.prototype identity so `assert.deepStrictEqual`
 * compares structurally. Objects produced inside the vm sandbox have a
 * different `Object.prototype` than the outer test context, which
 * deepStrictEqual rejects as not-reference-equal.
 * @template T
 * @param {T} v
 * @returns {T}
 */
function plain(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

describe('wrap-drawer helpers — buildStepRow', () => {
  const H = loadHelpers();

  it('translates a done step', () => {
    const row = H.buildStepRow({
      stepId: 'commit',
      kind: 'commit',
      status: 'done',
      output: { commitSha: 'abc123def4567' },
      blockers: []
    }, { blockedAt: null });
    assert.equal(row.id, 'commit');
    assert.equal(row.kind, 'commit');
    assert.equal(row.kindLabel, 'Commit');
    assert.equal(row.status, 'done');
    assert.equal(row.statusLabel, 'Done');
    assert.equal(row.statusTone, 'done');
    assert.equal(row.detail, 'abc123def456'); // 12-char prefix
    assert.equal(row.isBlocker, false);
    assert.equal(row.warning, false);
  });

  it('#467 — commit detail appends the auto-PR outcome when autoPr is present', () => {
    const mk = (autoPr) => H.buildStepRow({
      stepId: 'commit', kind: 'commit', status: 'done',
      output: { commitSha: 'abc123def4567', autoPr }, blockers: []
    }, { blockedAt: null }).detail;

    assert.equal(
      mk({ autoMergeArmed: true, prUrl: 'https://x/pull/1', error: null, skippedReason: null }),
      'abc123def456 · wrap PR auto-merge armed');
    assert.equal(
      mk({ autoMergeArmed: false, prUrl: 'https://x/pull/1', error: 'merge arm failed', skippedReason: null }),
      'abc123def456 · wrap PR opened (auto-merge NOT armed)');
    assert.equal(
      mk({ autoMergeArmed: false, prUrl: null, error: 'git push failed', skippedReason: null }),
      'abc123def456 · wrap PR failed — branch dangling');
    assert.equal(
      mk({ autoMergeArmed: false, prUrl: null, error: null, skippedReason: 'no origin remote — nowhere to land the wrap branch' }),
      'abc123def456 · wrap PR skipped: no origin remote — nowhere to land the wrap branch');
    assert.equal(mk(null), 'abc123def456',
      'autoPr:null (no auto-branch) keeps the bare SHA detail');
  });

  it('#1502 — commit detail says whether releasePrepareCommand ran on a release cut', () => {
    const mk = (releasePrepare, autoPr = null) => H.buildStepRow({
      stepId: 'commit', kind: 'commit', status: 'done',
      output: { commitSha: 'abc123def4567', autoPr, releasePrepare }, blockers: []
    }, { blockedAt: null }).detail;

    assert.equal(mk({ status: 'done', command: 'x', paths: ['README.md', 'a.lock'] }),
      'abc123def456 · release files updated: README.md, a.lock');
    assert.equal(mk({ status: 'done', command: 'x', paths: [] }),
      'abc123def456 · releasePrepareCommand changed nothing');
    assert.equal(mk({ status: 'skipped', reason: 'no releasePrepareCommand configured' }),
      'abc123def456 · releasePrepareCommand not run: no releasePrepareCommand configured',
      'a skipped command is visible on the row, not only in the API output');
    assert.equal(
      mk({ status: 'skipped', reason: 'r' }, { autoMergeArmed: true, prUrl: 'https://x/pull/1', error: null, skippedReason: null }),
      'abc123def456 · wrap PR auto-merge armed · releasePrepareCommand not run: r',
      'the release note rides after the auto-PR outcome');
    assert.equal(mk(null), 'abc123def456', 'no release cut, no release note');
  });

  it('flags the blocking step when stepId matches blockedAt', () => {
    const row = H.buildStepRow({
      stepId: 'test',
      kind: 'test',
      status: 'blocked',
      output: { exitCode: 1 },
      blockers: ['Test suite failed (exit 1)']
    }, { blockedAt: 'test' });
    assert.equal(row.isBlocker, true);
    assert.equal(row.statusTone, 'blocked');
    assert.deepEqual(row.blockers, ['Test suite failed (exit 1)']);
  });

  it('agentResolvable: true only for a BLOCKED ai-content step (#702)', () => {
    const row = H.buildStepRow({
      stepId: 'changelog-update', kind: 'ai-content', status: 'blocked',
      output: { remediation: 'Write the entry.' }, blockers: ['no entry']
    }, { blockedAt: 'changelog-update' });
    assert.equal(row.agentResolvable, true);
  });

  it('agentResolvable: false for a blocked NON-ai-content step — a session can\'t fix a failed test by writing (#702)', () => {
    const row = H.buildStepRow({
      stepId: 'test', kind: 'test', status: 'blocked',
      output: { exitCode: 1 }, blockers: ['Test suite failed']
    }, { blockedAt: 'test' });
    assert.equal(row.agentResolvable, false);
  });

  it('agentResolvable: false for an ai-content step that is NOT the active blocker (#702)', () => {
    const row = H.buildStepRow({
      stepId: 'memory-update', kind: 'ai-content', status: 'done',
      output: {}, blockers: []
    }, { blockedAt: 'changelog-update' });
    assert.equal(row.agentResolvable, false);
  });

  it('flags warning rows from output.warning regardless of kind', () => {
    // `output.warning` is a kind-agnostic channel — any handler may set it.
    const row = H.buildStepRow({
      stepId: 'some-step',
      kind: 'project-map',
      status: 'done',
      output: { warning: true },
      blockers: []
    }, {});
    assert.equal(row.warning, true);
    assert.equal(row.isBlocker, false);
  });

  it('falls back to raw kind for unknown step kinds', () => {
    const row = H.buildStepRow({
      stepId: 'custom-1',
      kind: 'custom-future-kind',
      status: 'done',
      output: null,
      blockers: []
    }, {});
    assert.equal(row.kindLabel, 'custom-future-kind');
  });

  it('handles missing output gracefully', () => {
    const row = H.buildStepRow({
      stepId: 'lint',
      kind: 'lint',
      status: 'done',
      output: null,
      blockers: []
    }, {});
    assert.equal(row.detail, null);
    assert.equal(row.warning, false);
  });

  it('builds pr-check detail from session-scope + other-open counts', () => {
    const row = H.buildStepRow({
      stepId: 'prs',
      kind: 'pr-check',
      status: 'done',
      output: { counts: { sessionScoped: 2, otherOpen: 5 } },
      blockers: []
    }, {});
    assert.equal(row.detail, '2 session PRs, 5 other open');
  });

  it('singularizes the pr-check detail correctly', () => {
    const row = H.buildStepRow({
      stepId: 'prs',
      kind: 'pr-check',
      status: 'done',
      output: { counts: { sessionScoped: 1, otherOpen: 0 } },
      blockers: []
    }, {});
    assert.equal(row.detail, '1 session PR');
  });

  it('reads nothing from a flat pointer shape, which no handler emits', () => {
    // This fixture used to assert `→ chunk 10` from `output.current`, a shape
    // the handler has never written. It hid the real row showing nothing at all
    // for as long as it stood (#1516), so it now pins the opposite.
    const row = H.buildStepRow({
      stepId: 'priming',
      kind: 'priming-roll',
      status: 'done',
      output: { current: '10', allDone: false },
      blockers: []
    }, {});
    assert.equal(row.detail, null);
  });

  it('surfaces the chunk from the pointer shape the priming-roll handler actually emits', () => {
    const row = H.buildStepRow({
      stepId: 'next-session-prime',
      kind: 'priming-roll',
      status: 'done',
      output: { pointer: { current: { id: '05', title: 'Wrap friction' }, next: null, allDone: false }, changed: true },
      blockers: []
    }, {});
    assert.equal(row.detail, '→ chunk 05');
    const allDone = H.buildStepRow({ stepId: 'p', kind: 'priming-roll', status: 'done', output: { pointer: { current: null, allDone: true } }, blockers: [] }, {});
    assert.equal(allDone.detail, 'All chunks done');
  });

  it('names an archive candidate on the priming-roll row, done or blocked (#1516)', () => {
    const note = 'Archive candidate: train-9.md (#1416 closed) — every cited issue is closed';
    const done = H.buildStepRow({
      stepId: 'next-session-prime', kind: 'priming-roll', status: 'done',
      output: { pointer: { current: { id: '1' }, allDone: false }, warning: true, note }, blockers: []
    }, {});
    assert.equal(done.detail, `→ chunk 1 · ${note}`);
    assert.equal(done.warning, true);
    const blocked = H.buildStepRow({
      stepId: 'next-session-prime', kind: 'priming-roll', status: 'blocked',
      output: { candidates: ['a.md', 'b.md'], warning: true, note }, blockers: ['Multiple in-progress plans']
    }, {});
    assert.equal(blocked.detail, note);
  });

  it('surfaces ai-content captured field count', () => {
    const row = H.buildStepRow({
      stepId: 'memory-update',
      kind: 'ai-content',
      status: 'done',
      output: { capturedText: 'foo', parsedFields: { summary: 'x', nextSteps: 'y', learnings: 'z' } },
      blockers: []
    }, {});
    assert.equal(row.detail, 'captured 3 fields');
  });

  it('surfaces ai-content singular field count', () => {
    const row = H.buildStepRow({
      stepId: 'memory-update',
      kind: 'ai-content',
      status: 'done',
      output: { capturedText: 'foo', parsedFields: { summary: 'x' } },
      blockers: []
    }, {});
    assert.equal(row.detail, 'captured 1 field');
  });

  it('surfaces ai-content captured (no parsedFields) when text present', () => {
    const row = H.buildStepRow({
      stepId: 'memory-update',
      kind: 'ai-content',
      status: 'done',
      output: { capturedText: 'some text', parsedFields: null },
      blockers: []
    }, {});
    assert.equal(row.detail, 'captured');
  });

  it('surfaces version-bump from→to when both present', () => {
    const row = H.buildStepRow({
      stepId: 'version',
      kind: 'version-bump',
      status: 'done',
      output: { from: '3.16.2', to: '3.17.0' },
      blockers: []
    }, {});
    assert.equal(row.detail, '3.16.2 → 3.17.0');
  });

  it('surfaces version-bump skipped reason from status, with no output.skipped flag (#204)', () => {
    const row = H.buildStepRow({
      stepId: 'version',
      kind: 'version-bump',
      status: 'skipped',
      output: { reason: 'No [Unreleased] entries', detail: 'No [Unreleased] entries' },
      blockers: []
    }, {});
    assert.equal(row.detail, 'No [Unreleased] entries');
  });

  it('derives skip detail from status for any kind, even those with no skip branch (#204)', () => {
    // lint/test/ai-content previously had no `output.skipped` branch;
    // the canonical status check now surfaces their skip reason uniformly.
    const mk = (kind, output) => H.buildStepRow({ stepId: kind, kind, status: 'skipped', output, blockers: [] }, {}).detail;
    assert.equal(mk('lint', { reason: 'no lintCommand configured' }), 'no lintCommand configured');
    assert.equal(mk('test', { override: true, reason: 'user opted to skip tests' }), 'user opted to skip tests');
    assert.equal(mk('commit', { reason: 'no changes to commit' }), 'no changes to commit');
    // detail wins over reason; bare skip with no output → 'Skipped'.
    assert.equal(mk('pr-check', { detail: 'Skipped', reason: 'ignored' }), 'Skipped');
    assert.equal(mk('ai-content', null), 'Skipped');
  });

  it('does not treat a stale output.skipped on a non-skipped step as a skip (#204)', () => {
    // Canonical signal is status, not the (now-removed) output.skipped flag.
    const row = H.buildStepRow({
      stepId: 'commit', kind: 'commit', status: 'done',
      output: { skipped: true, commitSha: 'abc123def456' }, blockers: []
    }, {});
    assert.equal(row.detail, 'abc123def456'.slice(0, 12));
  });
});

describe('wrap-drawer helpers — KIND_DESCRIPTIONS (per-step help)', () => {
  const H = loadHelpers();
  // Derived from the PRODUCER, which is the only source that can grow a kind.
  // This was a hand-copied literal, so when `preflight` was added (#854) the
  // pipeline was updated and the copy was not — the guard that exists to catch
  // a kind shipping without a description skipped exactly the new kind. The
  // first fix derived it from `KIND_LABELS` instead, which is a CONSUMER in the
  // same file the guard protects: 10 keys against the dispatch table's 15, so
  // five kinds that had descriptions fell out of coverage and the guard was
  // quietly weakened inside the commit repairing it. Deriving from a consumer
  // of the map under test cannot detect a producer that outgrew it.
  const CANONICAL_KINDS = Object.keys(require('../lib/wrap-pipeline').STEP_DISPATCH);

  it('surfaces the proposal count, so a wrap that proposed rules does not look like one that did not', () => {
    const row = H.buildStepRow({
      stepId: 'rule-proposal', kind: 'rule-proposal', status: 'done',
      output: { count: 2, proposed: [{}, {}] }, blockers: []
    });
    assert.match(row.detail, /2 rules proposed/);
    assert.match(row.detail, /awaiting your review/);
  });

  it('says "1 rule" not "1 rules"', () => {
    const row = H.buildStepRow({
      stepId: 'rule-proposal', kind: 'rule-proposal', status: 'done',
      output: { count: 1, proposed: [{}] }, blockers: []
    });
    assert.match(row.detail, /1 rule proposed/);
  });

  it('renders no proposal detail when the count is absent entirely', () => {
    const row = H.buildStepRow({
      stepId: 'rule-proposal', kind: 'rule-proposal', status: 'done',
      output: {}, blockers: []
    });
    assert.equal(row.detail, null);
  });

  it('renders no proposal detail when nothing was proposed', () => {
    const row = H.buildStepRow({
      stepId: 'rule-proposal', kind: 'rule-proposal', status: 'done',
      output: { count: 0, proposed: [] }, blockers: []
    });
    assert.equal(row.detail, null);
  });

  it('appends the provisional backlog so the queue is visible (#569 proposal 3)', () => {
    const row = H.buildStepRow({
      stepId: 'rule-proposal', kind: 'rule-proposal', status: 'done',
      output: { count: 2, proposed: [{}, {}], backlog: { provisional: 3 } }, blockers: []
    });
    assert.match(row.detail, /2 rules proposed/);
    assert.match(row.detail, /3 provisional learnings building recurrence/);
  });

  it('claims no backlog when it is empty or absent', () => {
    const withZero = H.buildStepRow({
      stepId: 'rule-proposal', kind: 'rule-proposal', status: 'done',
      output: { count: 1, proposed: [{}], backlog: { provisional: 0 } }, blockers: []
    });
    assert.doesNotMatch(withZero.detail, /provisional/);
    const without = H.buildStepRow({
      stepId: 'rule-proposal', kind: 'rule-proposal', status: 'done',
      output: { count: 1, proposed: [{}] }, blockers: []
    });
    assert.doesNotMatch(without.detail, /provisional/);
  });

  it('has a non-empty help description for every canonical wrap-step kind (drift guard)', () => {
    for (const k of CANONICAL_KINDS) {
      const d = H.KIND_DESCRIPTIONS[k];
      assert.ok(typeof d === 'string' && d.trim().length > 0,
        `KIND_DESCRIPTIONS is missing a description for kind "${k}"`);
    }
  });

  it('buildStepRow surfaces the kind description as kindTooltip', () => {
    const row = H.buildStepRow(
      { stepId: 'next-session-prime', kind: 'priming-roll', status: 'skipped' }, {});
    assert.equal(row.kindTooltip, H.KIND_DESCRIPTIONS['priming-roll']);
    assert.ok(row.kindTooltip.length > 0);
  });

  it('buildStepRow returns an empty kindTooltip for an unknown kind (no crash)', () => {
    const row = H.buildStepRow({ stepId: 'x', kind: 'totally-unknown', status: 'done' }, {});
    assert.equal(row.kindTooltip, '');
  });
});

describe('wrap-drawer helpers — summarizePipelineStatus', () => {
  const H = loadHelpers();

  it('returns success + commit sha when all steps clean', () => {
    const s = H.summarizePipelineStatus({
      ok: true,
      blockedAt: null,
      results: [{ stepId: 'commit', kind: 'commit', status: 'done', output: {}, blockers: [] }],
      commitSha: 'a1b2c3d4e5f6g7h8',
      summary: null,
      error: null
    });
    assert.equal(s.tone, 'success');
    assert.equal(s.label, 'Wrap committed');
    assert.equal(s.detail, 'a1b2c3d4e5f6');
  });

  it('returns success without sha when no commit produced', () => {
    const s = H.summarizePipelineStatus({
      ok: true,
      blockedAt: null,
      results: [],
      commitSha: null,
      summary: null,
      error: null
    });
    assert.equal(s.tone, 'success');
    // #1558 reworded this banner: it now says the wrap happened.
    assert.equal(s.label, 'Wrapped — nothing new to commit');
  });

  it('returns blocked + reason when blockedAt is set', () => {
    const s = H.summarizePipelineStatus({
      ok: false,
      blockedAt: 'test',
      results: [{ stepId: 'test', kind: 'test', status: 'blocked', output: { exitCode: 1 }, blockers: ['Test suite failed'] }],
      commitSha: null,
      summary: null,
      error: null
    });
    assert.equal(s.tone, 'blocked');
    assert.equal(s.label, 'Blocked at "test"');
    assert.equal(s.detail, 'Test suite failed');
  });

  it('returns warning when ok:true but a step has output.warning', () => {
    const s = H.summarizePipelineStatus({
      ok: true,
      blockedAt: null,
      results: [
        { stepId: 'project-map', kind: 'project-map', status: 'done', output: { warning: true }, blockers: [] },
        { stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'abc' }, blockers: [] }
      ],
      commitSha: 'abc',
      summary: null,
      error: null
    });
    assert.equal(s.tone, 'warning');
    assert.equal(s.label, 'Wrap completed with warnings');
    assert.match(s.detail, /project-map/);
  });

  it('returns error when top-level error is set without blockedAt', () => {
    const s = H.summarizePipelineStatus({
      ok: false,
      blockedAt: null,
      results: [],
      commitSha: null,
      summary: null,
      error: 'wrap pipeline threw: ENOENT'
    });
    assert.equal(s.tone, 'error');
    assert.match(s.label, /failed/i);
    assert.match(s.detail, /ENOENT/);
  });

  it('returns error when input is malformed', () => {
    assert.equal(H.summarizePipelineStatus(null).tone, 'error');
    assert.equal(H.summarizePipelineStatus(undefined).tone, 'error');
  });
});

describe('wrap-drawer helpers — decisionWidgetForBlockedStep', () => {
  const H = loadHelpers();

  it('returns checkbox widget for blocked test step', () => {
    const w = H.decisionWidgetForBlockedStep({
      isBlocker: true,
      kind: 'test'
    });
    assert.equal(w.kind, 'test');
    assert.equal(w.inputType, 'checkbox');
    assert.equal(w.optionsKey, 'skipTests');
  });

  it('returns null for non-blocked rows', () => {
    const w = H.decisionWidgetForBlockedStep({
      isBlocker: false,
      kind: 'test'
    });
    assert.equal(w, null);
  });

  it('returns null for blocked steps with no recovery widget', () => {
    // lint blocked → user must fix outside drawer; no override
    const w = H.decisionWidgetForBlockedStep({
      isBlocker: true,
      kind: 'lint'
    });
    assert.equal(w, null);
  });

  it('returns a step-scoped checkbox widget for a blocked ai-content step (#328)', () => {
    const w = H.decisionWidgetForBlockedStep({
      isBlocker: true,
      kind: 'ai-content',
      id: 'memory-update'
    });
    assert.equal(w.kind, 'ai-content');
    assert.equal(w.inputType, 'checkbox');
    assert.equal(w.optionsKey, 'skipAiContent');
    assert.equal(w.stepId, 'memory-update', 'widget carries the blocked step id so retry can scope the skip');
  });

  it('returns null when stepRow is missing', () => {
    assert.equal(H.decisionWidgetForBlockedStep(null), null);
    assert.equal(H.decisionWidgetForBlockedStep(undefined), null);
  });
});

describe('wrap-drawer helpers — pr-merge detail (#570)', () => {
  const H = loadHelpers();

  it('surfaces the reason a single enqueue failed', () => {
    // pr-merge never blocks, so `blockers` is always empty — this line is the
    // only place the failure reaches the operator.
    const row = H.buildStepRow({
      stepId: 'apply-pr-resolutions',
      kind: 'pr-merge',
      status: 'done',
      output: {
        warning: true,
        enqueued: 0,
        failures: ['PR #42: auto-merge could not be enqueued — Auto-merge is not allowed']
      },
      blockers: []
    }, {});
    assert.match(row.detail, /PR #42: auto-merge could not be enqueued/);
  });

  it('summarizes when several failed', () => {
    const row = H.buildStepRow({
      stepId: 'apply-pr-resolutions', kind: 'pr-merge', status: 'done',
      output: { failures: ['a', 'b'], enqueued: 0 }, blockers: []
    }, {});
    assert.equal(row.detail, '2 PRs could not be enqueued');
  });

  it('does not let a partial failure read as a total one', () => {
    const row = H.buildStepRow({
      stepId: 'apply-pr-resolutions', kind: 'pr-merge', status: 'done',
      output: { failures: ['PR #42: nope'], enqueued: 1 }, blockers: []
    }, {});
    assert.match(row.detail, /^1 enqueued; PR #42: nope$/);
  });

  it('reports the count on the happy path', () => {
    const row = H.buildStepRow({
      stepId: 'apply-pr-resolutions', kind: 'pr-merge', status: 'done',
      output: { failures: [], enqueued: 1 }, blockers: []
    }, {});
    assert.equal(row.detail, 'Auto-merge enqueued for 1 PR');
  });
});

describe('wrap-drawer helpers — prCheckResolutionWidget', () => {
  const H = loadHelpers();

  it('still offers the resolution list when the step BLOCKED on it', () => {
    // The blocked pr-check IS the unresolved-PR gate — if the widget stopped
    // rendering for blocked rows the operator would have no way to answer it.
    const w = H.prCheckResolutionWidget(
      { kind: 'pr-check', status: 'blocked', isBlocker: true },
      {
        sessionScoped: [{ number: 42, title: 'feat: x', url: 'https://x', headRefName: 'feat/x' }],
        resolutions: {}
      }
    );
    assert.ok(w, 'a blocked pr-check must still produce its resolution widget');
    assert.equal(w.prs[0].number, 42);
  });

  it('returns prs to resolve when session-scoped + unresolved', () => {
    const w = H.prCheckResolutionWidget(
      { kind: 'pr-check' },
      {
        sessionScoped: [
          { number: 42, title: 'feat: x', url: 'https://x', headRefName: 'feat/x' },
          { number: 43, title: 'fix: y', url: 'https://y', headRefName: 'fix/y' }
        ],
        resolutions: {}
      }
    );
    assert.equal(w.kind, 'pr-check');
    assert.equal(w.optionsKey, 'prHandling');
    assert.equal(w.prs.length, 2);
    assert.equal(w.prs[0].number, 42);
    assert.equal(w.prs[0].branch, 'feat/x');
  });

  it('filters out already-resolved prs', () => {
    const w = H.prCheckResolutionWidget(
      { kind: 'pr-check' },
      {
        sessionScoped: [
          { number: 42, title: 'a' },
          { number: 43, title: 'b' }
        ],
        resolutions: { '42': 'merge' }
      }
    );
    assert.equal(w.prs.length, 1);
    assert.equal(w.prs[0].number, 43);
  });

  it('returns null when no session-scoped prs', () => {
    const w = H.prCheckResolutionWidget(
      { kind: 'pr-check' },
      { sessionScoped: [], resolutions: {} }
    );
    assert.equal(w, null);
  });

  it('returns null when all prs are already resolved', () => {
    const w = H.prCheckResolutionWidget(
      { kind: 'pr-check' },
      {
        sessionScoped: [{ number: 42, title: 'a' }],
        resolutions: { '42': 'defer' }
      }
    );
    assert.equal(w, null);
  });

  it('returns null for non-pr-check kinds', () => {
    const w = H.prCheckResolutionWidget(
      { kind: 'test' },
      { sessionScoped: [{ number: 1 }] }
    );
    assert.equal(w, null);
  });
});

describe('wrap-drawer helpers — planPickerWidget (#428)', () => {
  const H = loadHelpers();

  it('returns candidates for a blocked priming-roll with candidates', () => {
    const w = H.planPickerWidget(
      { kind: 'priming-roll', status: 'blocked' },
      { candidates: ['one.md', 'two.md'], remediation: '...' }
    );
    assert.equal(w.kind, 'priming-roll');
    assert.deepEqual(w.candidates, ['one.md', 'two.md']);
  });

  it('filters out blank/non-string candidate entries', () => {
    const w = H.planPickerWidget(
      { kind: 'priming-roll', status: 'blocked' },
      { candidates: ['ok.md', '', '   ', 5, null, 'two.md'] }
    );
    assert.deepEqual(w.candidates, ['ok.md', 'two.md']);
  });

  it('returns null when the priming-roll step is not blocked', () => {
    const w = H.planPickerWidget(
      { kind: 'priming-roll', status: 'done' },
      { candidates: ['one.md'] }
    );
    assert.equal(w, null);
  });

  it('returns null when there are no candidates', () => {
    assert.equal(H.planPickerWidget({ kind: 'priming-roll', status: 'blocked' }, { remediation: 'x' }), null);
    assert.equal(H.planPickerWidget({ kind: 'priming-roll', status: 'blocked' }, { candidates: [] }), null);
  });

  it('returns null for a non-priming-roll kind', () => {
    const w = H.planPickerWidget(
      { kind: 'pr-check', status: 'blocked' },
      { candidates: ['one.md'] }
    );
    assert.equal(w, null);
  });

  it('returns null on missing/invalid rawOutput', () => {
    assert.equal(H.planPickerWidget({ kind: 'priming-roll', status: 'blocked' }, null), null);
    assert.equal(H.planPickerWidget(null, { candidates: ['x.md'] }), null);
  });
});

describe('wrap-drawer helpers — ruleProposalWidget (#569)', () => {
  const H = loadHelpers();

  it('returns the proposals for a completed rule-proposal step', () => {
    const w = H.ruleProposalWidget(
      { kind: 'rule-proposal', status: 'done' },
      { proposed: [
        { ruleId: 7, learningId: 3, content: 'always pin timestamps in tests', status: 'proposed' },
        { ruleId: 8, learningId: 4, content: 'restart the server after code changes', status: 'proposed' }
      ] }
    );
    assert.equal(w.kind, 'rule-proposal');
    // JSON round-trip: the helpers load in a vm sandbox, so their objects have
    // cross-realm prototypes deepEqual would reject on identity alone.
    assert.deepEqual(JSON.parse(JSON.stringify(w.proposals)), [
      { ruleId: 7, learningId: 3, content: 'always pin timestamps in tests' },
      { ruleId: 8, learningId: 4, content: 'restart the server after code changes' }
    ]);
  });

  it('drops malformed entries — no ruleId or blank content means nothing to address', () => {
    const w = H.ruleProposalWidget(
      { kind: 'rule-proposal', status: 'done' },
      { proposed: [
        { ruleId: 7, learningId: 3, content: 'keep me' },
        { learningId: 9, content: 'no ruleId' },
        { ruleId: 10, content: '   ' },
        null
      ] }
    );
    assert.equal(w.proposals.length, 1);
    assert.equal(w.proposals[0].ruleId, 7);
  });

  it('tolerates a missing learningId (null, still renderable)', () => {
    const w = H.ruleProposalWidget(
      { kind: 'rule-proposal', status: 'done' },
      { proposed: [{ ruleId: 7, content: 'orphan provenance' }] }
    );
    assert.equal(w.proposals[0].learningId, null);
  });

  it('returns null for a skipped rule-proposal step — nothing to review', () => {
    const w = H.ruleProposalWidget(
      { kind: 'rule-proposal', status: 'skipped' },
      { proposed: [{ ruleId: 7, content: 'x' }] }
    );
    assert.equal(w, null);
  });

  it('returns null when every entry is malformed or the list is empty', () => {
    assert.equal(H.ruleProposalWidget({ kind: 'rule-proposal', status: 'done' }, { proposed: [] }), null);
    assert.equal(H.ruleProposalWidget({ kind: 'rule-proposal', status: 'done' }, { proposed: [{ content: 'no id' }] }), null);
  });

  it('returns null for other kinds and invalid inputs', () => {
    assert.equal(H.ruleProposalWidget({ kind: 'pr-check', status: 'done' }, { proposed: [{ ruleId: 1, content: 'x' }] }), null);
    assert.equal(H.ruleProposalWidget({ kind: 'rule-proposal', status: 'done' }, null), null);
    assert.equal(H.ruleProposalWidget(null, { proposed: [{ ruleId: 1, content: 'x' }] }), null);
  });
});

describe('wrap-drawer helpers — collectOptionsFromAccessors', () => {
  const H = loadHelpers();

  it('collects skipTests when checkbox is checked', () => {
    const opts = H.collectOptionsFromAccessors({
      skipTests: () => true,
      prHandling: () => null
    });
    assert.deepEqual(plain(opts), { skipTests: true });
  });

  it('omits skipTests when checkbox is unchecked', () => {
    const opts = H.collectOptionsFromAccessors({
      skipTests: () => false,
      prHandling: () => null
    });
    assert.deepEqual(plain(opts), {});
  });

  it('builds skipAiContent map from the blocked step id (#328)', () => {
    const opts = H.collectOptionsFromAccessors({
      skipTests: () => false,
      skipAiContent: () => 'memory-update'
    });
    assert.deepEqual(plain(opts), { skipAiContent: { 'memory-update': true } });
  });

  it('omits skipAiContent when the accessor returns null (box unchecked) (#328)', () => {
    const opts = H.collectOptionsFromAccessors({
      skipTests: () => false,
      skipAiContent: () => null
    });
    assert.deepEqual(plain(opts), {});
  });
});

describe('wrap-drawer helpers — Include / Leave for uncommitted files (#1406)', () => {
  const H = loadHelpers();
  const blockedRow = (kind) => ({ id: kind, kind, isBlocker: true, status: 'blocked' });

  it('describes the per-file list for a blocked session-files or commit step, and nothing else', () => {
    const output = { foreignPaths: [{ path: 'shared.js', why: 'already uncommitted when this session launched', deleted: false }, { path: '' }] };
    for (const kind of ['session-files', 'commit']) {
      assert.deepEqual(plain(H.pathDecisionWidget(blockedRow(kind), output)), {
        kind: 'path-decisions',
        optionsKey: 'pathDecisions',
        // `secret` joined the view model in #1513: the heading has to tell a
        // credential match apart from a file the session did not change.
        // `recommendation` and the manifest fields joined in #1858; a step that
        // sends none of them gets empty values, never a guessed answer. The
        // upstream fields joined in #1868: no verdict reads as `none`, the
        // weakest, so an echoed answer can never claim more than it saw.
        // `splitRenames` joined in #1630: always present (empty array when none).
        paths: [{
          path: 'shared.js', why: 'already uncommitted when this session launched', deleted: false, secret: false,
          recommendation: null, recommendationWhy: '', upstreamVerdict: 'none', provenanceChanged: false
        }],
        splitRenames: [],
        manifest: null,
        protectedPaths: [],
        refusedIncludes: [],
        ignoreSuggestions: [],
        provenanceHeadline: '',
        alreadyUpstream: []
      });
    }
    assert.equal(H.pathDecisionWidget(blockedRow('test'), output), null);
    assert.equal(H.pathDecisionWidget(blockedRow('session-files'), { foreignPaths: [] }), null);
    assert.equal(H.pathDecisionWidget(blockedRow('session-files'), null), null);
  });

  it('collects only the two decisions the server honors', () => {
    const opts = H.collectOptionsFromAccessors({
      pathDecisions: () => ({ 'a.js': 'include', 'b.js': 'leave', 'c.js': 'commit-it-anyway' })
    });
    assert.deepEqual(plain(opts), { pathDecisions: { 'a.js': 'include', 'b.js': 'leave' } });
    assert.deepEqual(plain(H.collectOptionsFromAccessors({ pathDecisions: () => null })), {});
  });

  it('keeps an earlier answer on a later retry that asks about other files', () => {
    const acc = {};
    const first = { pathDecisions: { 'a.js': 'leave' } };
    H.accumulatePathDecisions(acc, first);
    const second = { pathDecisions: { 'b.js': 'include' } };
    H.accumulatePathDecisions(acc, second);
    assert.deepEqual(plain(second.pathDecisions), { 'a.js': 'leave', 'b.js': 'include' });
    const third = {};
    H.accumulatePathDecisions(acc, third);
    assert.deepEqual(plain(third.pathDecisions), { 'a.js': 'leave', 'b.js': 'include' });
  });

  it('a done session-files row shows the handler\'s line, and a blocked one shows none', () => {
    assert.equal(H.deriveDetail({ kind: 'session-files', status: 'done', output: { detail: 'Wrapping worktree /w · 2 changed since launch' } }),
      'Wrapping worktree /w · 2 changed since launch');
    assert.equal(H.deriveDetail({ kind: 'session-files', status: 'blocked', output: { detail: 'x', foreignPaths: [] } }), null);
  });
});

describe('wrap-drawer helpers — accumulateAiContentSkips (#328)', () => {
  const H = loadHelpers();

  it('persists an earlier skip across a later retry that skips a different step', () => {
    const acc = {};
    // Retry 1: changelog-update blocked → skipped.
    const opts1 = { skipAiContent: { 'changelog-update': true } };
    H.accumulateAiContentSkips(acc, opts1);
    assert.deepEqual(plain(opts1.skipAiContent), { 'changelog-update': true });
    // Retry 2: memory-update blocked → skipped; changelog-update must survive.
    const opts2 = { skipAiContent: { 'memory-update': true } };
    H.accumulateAiContentSkips(acc, opts2);
    assert.deepEqual(plain(opts2.skipAiContent), {
      'changelog-update': true,
      'memory-update': true
    });
  });

  it('reflects the accumulated set even on a retry that adds no new skip', () => {
    const acc = { 'changelog-update': true };
    const opts = {}; // user retried (e.g. after a manual MEMORY edit) without ticking a box
    H.accumulateAiContentSkips(acc, opts);
    assert.deepEqual(plain(opts.skipAiContent), { 'changelog-update': true });
  });

  it('leaves options untouched when nothing has ever been skipped', () => {
    const acc = {};
    const opts = { skipTests: true };
    H.accumulateAiContentSkips(acc, opts);
    assert.deepEqual(plain(opts), { skipTests: true });
    assert.equal(opts.skipAiContent, undefined);
  });

  it('returns the (mutated) accumulator', () => {
    const acc = {};
    const out = H.accumulateAiContentSkips(acc, { skipAiContent: { 'memory-update': true } });
    assert.equal(out, acc);
    assert.deepEqual(plain(acc), { 'memory-update': true });
  });

  it('collects prHandling map filtering out empty selections', () => {
    const opts = H.collectOptionsFromAccessors({
      skipTests: () => false,
      prHandling: () => ({ '42': 'merge', '43': '', '44': 'defer' })
    });
    assert.deepEqual(plain(opts.prHandling), { '42': 'merge', '44': 'defer' });
  });

  it('omits prHandling key when no PRs have a resolution', () => {
    const opts = H.collectOptionsFromAccessors({
      skipTests: () => false,
      prHandling: () => ({ '42': '', '43': '' })
    });
    assert.equal(opts.prHandling, undefined);
  });

  it('combines every option when all are present', () => {
    const opts = H.collectOptionsFromAccessors({
      skipTests: () => true,
      prHandling: () => ({ '99': 'ignore' })
    });
    assert.deepEqual(plain(opts), {
      skipTests: true,
      prHandling: { '99': 'ignore' }
    });
  });

  it('tolerates missing accessor keys', () => {
    const opts = H.collectOptionsFromAccessors({});
    assert.deepEqual(plain(opts), {});
  });
});

describe('wrap-drawer helpers — buildReportText (#268)', () => {
  const H = loadHelpers();

  it('serializes a blocked pipeline with the full step output', () => {
    const text = H.buildReportText({
      blockedAt: 'commit',
      results: [
        { stepId: 'test', kind: 'test', status: 'done', output: { exitCode: 0 }, blockers: [] },
        {
          stepId: 'commit',
          kind: 'commit',
          status: 'blocked',
          output: {},
          blockers: ['git commit failed (exit 1)', 'FAIL src/medusa/medusa-server.test.js']
        }
      ]
    });
    // Header carries the blocked status + reason (first blocker of the blocked step).
    assert.match(text, /Session Wrap — Blocked at "commit"/);
    assert.match(text, /git commit failed \(exit 1\)/);
    // Every step appears, with its status label.
    assert.match(text, /\[Done\] Run tests — test/);
    assert.match(text, /\[Blocked\] Commit — commit/);
    // The full failure output (not just the first line) is captured.
    assert.match(text, /FAIL src\/medusa\/medusa-server\.test\.js/);
  });

  it('does not throw on a malformed / empty pipeline result', () => {
    assert.match(H.buildReportText(null), /Wrap result unavailable/);
    assert.match(H.buildReportText({}), /Session Wrap —/);
    // No results array → header only, no step blocks.
    assert.equal(H.buildReportText({ commitSha: 'abc123def456' }).split('\n\n').length, 1);
  });

  it('heads the report with the displayed banner when given, not the frozen pipeline verdict', () => {
    // The pipeline result says "release pending"; the drawer has since resolved the
    // PR to merged and repainted the banner. The copied report must match the screen.
    const pipelineResult = {
      commitSha: 'f8d107c4f96c0000',
      results: [{ stepId: 'commit', kind: 'commit', status: 'done', output: {}, blockers: [] }]
    };
    const displayed = { label: 'Wrap shipped — PR merged', tone: 'success', detail: 'the release landed on the base branch' };
    const text = H.buildReportText(pipelineResult, displayed);
    assert.match(text, /Session Wrap — Wrap shipped — PR merged/);
    assert.match(text, /the release landed on the base branch/);
    assert.doesNotMatch(text, /release pending/);
    // Step blocks still render — only the header is overridden.
    assert.match(text, /\[Done\] Commit — commit/);
  });

  it('falls back to the pipeline verdict when the displayed banner is absent or malformed', () => {
    const pipelineResult = { commitSha: 'abc123def456', results: [] };
    const fromPipeline = H.buildReportText(pipelineResult);
    // A malformed override (no string label) must not head the report.
    assert.equal(H.buildReportText(pipelineResult, { tone: 'success' }), fromPipeline);
    assert.equal(H.buildReportText(pipelineResult, null), fromPipeline);
  });

  it('includes the "Skipped N of M steps" rollup so the copy matches the render (#693)', () => {
    const text = H.buildReportText({
      commitSha: 'aa11bb22cc33',
      results: [
        { stepId: 'open-pr-check', kind: 'pr-check', status: 'done', output: {}, blockers: [] },
        { stepId: 'changelog-update', kind: 'ai-content', status: 'skipped', output: { reason: 'user opted to skip changelog-update (recorded in commit body)' }, blockers: [] },
        { stepId: 'version-bump', kind: 'version-bump', status: 'skipped', output: { reason: '[Unreleased] has no entries to promote (already released or empty)' }, blockers: [] },
        { stepId: 'commit', kind: 'commit', status: 'done', output: {}, blockers: [] }
      ]
    });
    // The rollup head names the honest count, mirroring renderSkipRoll.
    assert.match(text, /Skipped 2 of 4 steps:/);
    // Each skip is listed with its kind label, id, and reason.
    assert.match(text, /- AI content \(changelog-update\) — user opted to skip changelog-update/);
    assert.match(text, /- Version bump \(version-bump\) — \[Unreleased\] has no entries to promote/);
    // The rollup sits above the per-step list, not instead of it.
    assert.ok(text.indexOf('Skipped 2 of 4 steps:') < text.indexOf('[Done] Commit — commit'),
      'the rollup heads the report, before the step blocks');
  });

  it('omits the skip rollup entirely when nothing was skipped', () => {
    const text = H.buildReportText({
      commitSha: 'dd44ee55ff66',
      results: [
        { stepId: 'commit', kind: 'commit', status: 'done', output: {}, blockers: [] }
      ]
    });
    assert.doesNotMatch(text, /Skipped \d+ of \d+ steps/);
  });
});

describe('wrap-drawer helpers — shouldStartEndedCountdown (#268)', () => {
  const H = loadHelpers();

  it('suppresses the auto-redirect countdown while the drawer is open', () => {
    assert.equal(H.shouldStartEndedCountdown({ wrapDrawerOpen: true }), false);
  });

  it('allows the countdown when the drawer is closed or state is absent', () => {
    assert.equal(H.shouldStartEndedCountdown({ wrapDrawerOpen: false }), true);
    assert.equal(H.shouldStartEndedCountdown({}), true);
    assert.equal(H.shouldStartEndedCountdown(undefined), true);
  });
});

describe('wrap-drawer helpers — status tooltips (#222)', () => {
  const H = loadHelpers();

  it('every known status has a non-empty tooltip', () => {
    for (const status of ['pending', 'running', 'done', 'blocked', 'skipped']) {
      const row = H.buildStepRow({ stepId: 's', kind: 'test', status, output: null, blockers: [] });
      assert.equal(typeof row.statusTooltip, 'string');
      assert.ok(row.statusTooltip.length > 0, `${status} must carry a tooltip`);
    }
  });

  it('unknown status falls back to an empty tooltip without throwing', () => {
    const row = H.buildStepRow({ stepId: 's', kind: 'test', status: 'weird', output: null, blockers: [] });
    assert.equal(row.statusTooltip, '');
    assert.equal(row.statusLabel, 'weird');
  });
});

describe('wrap-drawer helpers — remediation surfacing (#223)', () => {
  const H = loadHelpers();

  it('surfaces output.remediation on a blocked step', () => {
    const row = H.buildStepRow({
      stepId: 'commit',
      kind: 'commit',
      status: 'blocked',
      output: { remediation: 'Fix the pre-commit hook output, then re-run.' },
      blockers: ['git commit failed']
    });
    assert.equal(row.remediation, 'Fix the pre-commit hook output, then re-run.');
  });

  it('trims remediation and treats blank/absent/non-string as null (back-compat)', () => {
    const mk = (output) => H.buildStepRow({ stepId: 's', kind: 'test', status: 'blocked', output, blockers: [] }).remediation;
    assert.equal(mk({ remediation: '  spaced  ' }), 'spaced');
    assert.equal(mk({ remediation: '   ' }), null);
    assert.equal(mk({ remediation: 42 }), null);
    assert.equal(mk({}), null);
    assert.equal(mk(null), null);
  });

  it('buildReportText appends a "How to fix" line when remediation is present', () => {
    const text = H.buildReportText({
      blockedAt: 'commit',
      results: [
        { stepId: 'commit', kind: 'commit', status: 'blocked', output: { remediation: 'Do the thing.' }, blockers: ['boom'] }
      ]
    });
    assert.match(text, /How to fix: Do the thing\./);
  });

  it('buildReportText omits the "How to fix" line when remediation is absent', () => {
    const text = H.buildReportText({
      blockedAt: 'commit',
      results: [
        { stepId: 'commit', kind: 'commit', status: 'blocked', output: {}, blockers: ['boom'] }
      ]
    });
    assert.equal(/How to fix:/.test(text), false);
  });
});

// #2366 — a wrap PR left for the coordinator to merge needs no fixing. The
// commit step repeats its sentence as the step's own `remediation` (#2320), so
// the row has to say who merges and keep it out of "How to fix this"; every
// other close-loop remediation, which IS something to do, is shown.
describe('wrap-drawer helpers — who merges a wrap PR (#2366)', () => {
  const H = loadHelpers();
  const mergeAuthority = require('../lib/merge-authority');

  /**
   * A commit step result shaped as `lib/wrap-steps/commit.js` returns it when
   * the close-loop left the PR unarmed for `answer`.
   * @param {object} answer - A `mergeAuthority.forProject` answer
   * @returns {object}
   */
  function unarmedFor(answer) {
    const said = mergeAuthority.describe(answer, { name: 'TC-Lane-B' });
    const autoPr = {
      attempted: true, pushed: true, prUrl: 'https://github.com/o/r/pull/9',
      autoMergeArmed: false, autoMergeWithheld: null,
      mergeAuthority: { ...answer, said },
      skippedReason: null, error: null,
      remediation: `The PR is open and auto-merge was deliberately not armed. ${said}`
    };
    return {
      stepId: 'commit', kind: 'commit', status: 'done',
      output: { commitSha: 'abc123def4567', autoPr, remediation: autoPr.remediation },
      blockers: []
    };
  }

  /**
   * A commit step result whose close-loop failed with `autoPr` fields.
   * @param {object} autoPr - Close-loop fields over a not-armed default
   * @returns {object}
   */
  function closeLoop(autoPr) {
    return {
      stepId: 'commit', kind: 'commit', status: 'done',
      output: {
        commitSha: 'abc123def4567',
        autoPr: { autoMergeArmed: false, prUrl: null, error: null, skippedReason: null, mergeAuthority: null, ...autoPr }
      },
      blockers: []
    };
  }

  it('says the coordinator merges, and shows nothing under "How to fix this"', () => {
    const row = H.buildStepRow(unarmedFor({ authority: 'integrator', integrator: 'TC-Lane-INT', source: 'coordinator' }), {});
    assert.equal(row.detail, 'abc123def456 · TC-Lane-INT merges this wrap PR; auto-merge not armed');
    assert.equal(row.remediation, null);
  });

  it('says the same on the coordinator\'s own wrap', () => {
    const row = H.buildStepRow(unarmedFor({ authority: 'integrator', integrator: 'TC-Lane-B', source: 'coordinator-and-queue' }), {});
    assert.equal(row.detail, 'abc123def456 · TC-Lane-B merges this wrap PR; auto-merge not armed');
    assert.equal(row.remediation, null);
  });

  it('says who merges is unknown, and why', () => {
    const row = H.buildStepRow(unarmedFor({ authority: 'unknown', reason: 'the project settings could not be read' }), {});
    assert.equal(row.detail,
      'abc123def456 · who merges this wrap PR is unknown: the project settings could not be read');
    assert.equal(row.remediation, null);
  });

  it('names no coordinator it was not given, and invents no reason', () => {
    const detail = (ma) => H.buildStepRow(closeLoop({ prUrl: 'https://x/pull/1', mergeAuthority: ma }), {}).detail;
    assert.equal(detail({ authority: 'integrator' }), 'abc123def456 · its coordinator merges this wrap PR; auto-merge not armed');
    assert.equal(detail({ authority: 'unknown' }),
      'abc123def456 · who merges this wrap PR is unknown: no reason was given');
  });

  it('keeps the release suffix after the who-merges phrase', () => {
    const r = unarmedFor({ authority: 'integrator', integrator: 'TC-Lane-INT', source: 'coordinator' });
    r.output.releasePrepare = { status: 'skipped', reason: 'no command configured' };
    assert.equal(H.buildStepRow(r, {}).detail,
      'abc123def456 · TC-Lane-INT merges this wrap PR; auto-merge not armed · releasePrepareCommand not run: no command configured');
  });

  it('shows a failed push\'s close-loop remediation under "How to fix this"', () => {
    const fix = 'The wrap commit is safe on local branch wrap/x. Push it and open a PR manually: git push -u origin wrap/x && gh pr create --base main --head wrap/x';
    const row = H.buildStepRow(closeLoop({ error: 'git push failed', remediation: fix }), {});
    assert.equal(row.detail, 'abc123def456 · wrap PR failed — branch dangling');
    assert.equal(row.remediation, fix);
  });

  it('shows a hold refusal\'s and the methodology withhold\'s remediation too', () => {
    const held = 'The wrap branch is pushed; no PR was opened, because this lane is held. Open it only after the hold is released: gh pr create --base main --head wrap/x';
    assert.equal(H.buildStepRow(closeLoop({ pushed: true, skippedReason: 'CONTROL_HOLD: held', remediation: held }), {}).remediation, held);
    const withheld = 'The PR is open and auto-merge was deliberately not armed: no methodology. Merge it from a session that can run the methodology.';
    const row = H.buildStepRow(closeLoop({ prUrl: 'https://x/pull/1', autoMergeWithheld: 'no methodology.', remediation: withheld }), {});
    assert.equal(row.detail, 'abc123def456 · wrap PR opened, auto-merge withheld: this engine cannot run the methodology');
    assert.equal(row.remediation, withheld);
  });

  it('prefers the step\'s own remediation, and shows none when the close-loop gave none', () => {
    const r = closeLoop({ error: 'git push failed', remediation: '  from the loop  ' });
    assert.equal(H.buildStepRow(r, {}).remediation, 'from the loop', 'trimmed');
    r.output.remediation = 'from the step';
    assert.equal(H.buildStepRow(r, {}).remediation, 'from the step');
    assert.equal(H.buildStepRow(closeLoop({ error: 'git push failed', remediation: '   ' }), {}).remediation, null);
    assert.equal(H.buildStepRow(closeLoop({ prUrl: 'https://x/pull/1' }), {}).remediation, null);
  });

  it('reads `autoPr.remediation` only on the commit row', () => {
    const row = H.buildStepRow({
      stepId: 't', kind: 'test', status: 'blocked',
      output: { autoPr: { remediation: 'not this step\'s' } }, blockers: ['red']
    }, {});
    assert.equal(row.remediation, null);
  });

  it('leaves the two older not-armed lines as they were', () => {
    const detail = (ap) => H.buildStepRow(closeLoop(ap), {}).detail;
    assert.equal(detail({ prUrl: 'https://x/pull/1', error: 'merge arm failed' }),
      'abc123def456 · wrap PR opened (auto-merge NOT armed)');
    assert.equal(detail({ prUrl: 'https://x/pull/1', autoMergeWithheld: 'x' }),
      'abc123def456 · wrap PR opened, auto-merge withheld: this engine cannot run the methodology');
  });

  it('the skipped pr-merge row says why nothing was enqueued, with nothing to fix', () => {
    const reason = 'merge not enqueued for PR #9: This project\'s merges belong to TC-Lane-INT, the coordinator its settings name: TC-Lane-INT merges this pull request, and nothing arms auto-merge on it. The wrap commit is on the local branch and was not pushed.';
    const row = H.buildStepRow({
      stepId: 'pr-merge', kind: 'pr-merge', status: 'skipped',
      output: { reason, mergeAuthority: { 9: { authority: 'integrator', integrator: 'TC-Lane-INT' } }, notEnqueued: ['9'], pushed: false },
      blockers: []
    }, {});
    assert.equal(row.detail, reason);
    assert.equal(row.remediation, null);
  });

  it('the pr-merge and priming-roll tooltips name the coordinated project', () => {
    assert.match(H.KIND_DESCRIPTIONS['pr-merge'], /merges belong to a coordinator, nothing is enqueued/);
    assert.match(H.KIND_DESCRIPTIONS['priming-roll'], /works under a coordinator/);
  });
});

// #638 — a blocked wrap PR must not render as success. The commit step arms
// auto-merge and returns; the release lands only when the PR merges, so the
// drawer treats an armed-but-unmerged PR as provisional and resolves the true
// outcome (merged/pending/blocked) via GET /wrap/pr-status.
describe('wrap-drawer helpers — #638 wrap-PR reporting', () => {
  const H = loadHelpers();

  const mkResult = (autoPr) => ({
    ok: true, blockedAt: null, commitSha: 'deadbeefcafe0001', summary: null, error: null,
    results: [{ stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'deadbeefcafe0001', autoPr }, blockers: [] }]
  });

  describe('wrapPrInfo', () => {
    it('returns the armed PR handle when the commit opened a wrap PR', () => {
      const pr = H.wrapPrInfo(mkResult({ prUrl: 'https://github.com/o/r/pull/7', autoMergeArmed: true }));
      assert.equal(pr.prUrl, 'https://github.com/o/r/pull/7');
      assert.equal(pr.armed, true);
    });
    it('returns null when no wrap PR was opened (on-feature-branch or local-only)', () => {
      assert.equal(H.wrapPrInfo(mkResult(null)), null);
      assert.equal(H.wrapPrInfo(mkResult({ skippedReason: 'no origin remote' })), null);
    });
    it('surfaces a close-loop error PR (pushed but arm failed)', () => {
      const pr = H.wrapPrInfo(mkResult({ prUrl: 'u', autoMergeArmed: false, error: 'gh pr merge --auto failed' }));
      assert.equal(pr.error, 'gh pr merge --auto failed');
    });
  });

  describe('summarizePipelineStatus with a wrap PR', () => {
    it('an armed-but-unmerged wrap PR is PROVISIONAL, not success (#638 core)', () => {
      const s = H.summarizePipelineStatus(mkResult({ prUrl: 'https://github.com/o/r/pull/7', autoMergeArmed: true }));
      assert.equal(s.tone, 'provisional');
      assert.match(s.label, /pending PR merge/);
      assert.notEqual(s.tone, 'success');
    });
    it('a close-loop error is a warning naming the failure', () => {
      const s = H.summarizePipelineStatus(mkResult({ prUrl: 'u', autoMergeArmed: false, error: 'arm failed' }));
      assert.equal(s.tone, 'warning');
      assert.match(s.detail, /arm failed/);
    });
    it('a commit with NO wrap PR (local-only) is still plain success', () => {
      const s = H.summarizePipelineStatus(mkResult(null));
      assert.equal(s.tone, 'success');
      assert.equal(s.label, 'Wrap committed');
    });
  });

  describe('prOutcomeBanner', () => {
    it('merged → success', () => {
      assert.equal(H.prOutcomeBanner({ outcome: 'merged' }).tone, 'success');
    });
    it('blocked → error, never success (the #636 red-check case)', () => {
      const b = H.prOutcomeBanner({ outcome: 'blocked', state: 'OPEN', mergeStateStatus: 'BLOCKED' });
      assert.equal(b.tone, 'error');
      assert.match(b.label, /BLOCKED/);
    });
    it('closed-unmerged → error with a closed reason', () => {
      const b = H.prOutcomeBanner({ outcome: 'blocked', state: 'CLOSED' });
      assert.match(b.detail, /closed without merging/);
    });
    it('DIRTY → error with a merge-conflict reason', () => {
      const b = H.prOutcomeBanner({ outcome: 'blocked', state: 'OPEN', mergeStateStatus: 'DIRTY' });
      assert.equal(b.tone, 'error');
      assert.match(b.detail, /merge conflicts/);
    });
    it('a failed-check block (OPEN, not DIRTY) → error with a failed-check reason', () => {
      const b = H.prOutcomeBanner({ outcome: 'blocked', state: 'OPEN', mergeStateStatus: 'BLOCKED' });
      assert.equal(b.tone, 'error');
      assert.match(b.detail, /required check failed/);
    });
    it('pending → provisional', () => {
      assert.equal(H.prOutcomeBanner({ outcome: 'pending' }).tone, 'provisional');
    });
    it('pending + armed → says it lands on its own with nothing to do (#700)', () => {
      const b = H.prOutcomeBanner({ outcome: 'pending' }, true);
      assert.equal(b.tone, 'provisional');
      assert.match(b.detail, /auto-merge is armed/);
      assert.match(b.detail, /Nothing more to do/i);
    });
    it('pending + NOT armed keeps the honest hedge — no false "nothing to do" (#700)', () => {
      const b = H.prOutcomeBanner({ outcome: 'pending' }, false);
      assert.equal(b.tone, 'provisional');
      assert.doesNotMatch(b.detail, /Nothing more to do/i);
      assert.match(b.detail, /lands when its checks pass/);
    });
    // #2320 — a coordinated project's wrap PR is open and unarmed on purpose:
    // passing checks land nothing, so the hedge above would be a false sentence.
    describe('pending, in a project whose merges are not its own to decide (#2320)', () => {
      const SAID = "This project's merges belong to lane-int, the coordinator its settings name: lane-int merges this pull request, and nothing arms auto-merge on it.";

      it('says the PR waits to be merged and who merges it, and never that it lands when its checks pass', () => {
        const b = H.prOutcomeBanner({ outcome: 'pending' }, false, { authority: 'integrator', integrator: 'lane-int', said: SAID });
        assert.equal(b.tone, 'provisional');
        assert.equal(b.label, 'Wrap committed — PR open, waiting to be merged');
        assert.equal(b.detail, `auto-merge was not armed, so passing checks will not land it. ${SAID}`);
        assert.doesNotMatch(`${b.label} ${b.detail}`, /lands when its checks pass|pending checks|Nothing more to do/i);
      });

      it('still says it waits when the answer carries no sentence', () => {
        const b = H.prOutcomeBanner({ outcome: 'pending' }, false, { authority: 'unknown' });
        assert.equal(b.detail, 'auto-merge was not armed, so passing checks will not land it. It waits for whoever merges for this project.');
      });

      it('reads exactly as before when the wrap carries no merge authority', () => {
        const hedge = { label: 'Wrap committed — release pending checks', tone: 'provisional', detail: 'the PR has not merged yet; it lands when its checks pass' };
        // Spread into this realm: the helpers' objects come from the drawer's own.
        assert.deepEqual({ ...H.prOutcomeBanner({ outcome: 'pending' }, false) }, hedge);
        assert.deepEqual({ ...H.prOutcomeBanner({ outcome: 'pending' }, false, null) }, hedge);
        assert.deepEqual({ ...H.prOutcomeBanner({ outcome: 'pending' }, false, undefined) }, hedge);
      });

      it('leaves every other outcome byte for byte as it is', () => {
        const authority = { authority: 'integrator', integrator: 'lane-int', said: SAID };
        for (const [status, armed] of [
          [{ outcome: 'merged' }, false],
          [{ outcome: 'blocked', state: 'CLOSED' }, false],
          [{ outcome: 'blocked', state: 'OPEN', mergeStateStatus: 'DIRTY' }, false],
          [{ outcome: 'blocked', state: 'OPEN', mergeStateStatus: 'BLOCKED' }, false],
          [{ outcome: 'pending' }, true],
          [{ outcome: 'unknown', reason: 'gh not found' }, false],
          [null, false]
        ]) {
          assert.deepEqual(H.prOutcomeBanner(status, armed, authority), H.prOutcomeBanner(status, armed), JSON.stringify(status));
        }
      });

      it('reaches the banner from the wrap\'s own result: wrapPrInfo carries it and composeReleaseBanner passes it', () => {
        const result = { results: [{ stepId: 'commit', output: { autoPr: { prUrl: 'https://github.com/o/r/pull/7', autoMergeArmed: false, mergeAuthority: { authority: 'integrator', integrator: 'lane-int', said: SAID } } } }] };
        const pr = H.wrapPrInfo(result);
        assert.equal(pr.mergeAuthority.said, SAID);
        const banner = H.composeReleaseBanner({ label: 'Wrap committed — release pending PR merge', tone: 'provisional', detail: null, pr }, { outcome: 'pending' });
        assert.equal(banner.label, 'Wrap committed — PR open, waiting to be merged');
        assert.ok(banner.detail.includes(SAID));
        // A merged PR is a merged PR, whoever merged it.
        assert.equal(H.composeReleaseBanner({ tone: 'provisional', pr }, { outcome: 'merged' }).label, 'Wrap shipped — PR merged');
      });

      it('adds no field to the handle of a wrap PR that carries no merge authority', () => {
        const pr = H.wrapPrInfo({ results: [{ stepId: 'commit', output: { autoPr: { prUrl: 'u', autoMergeArmed: true } } }] });
        assert.equal(Object.prototype.hasOwnProperty.call(pr, 'mergeAuthority'), false);
      });
    });

    it('unknown → provisional with the probe reason', () => {
      const b = H.prOutcomeBanner({ outcome: 'unknown', reason: 'gh not found' });
      assert.equal(b.tone, 'provisional');
      assert.match(b.detail, /gh not found/);
    });
  });
});

// #702 — the prompt handed to the owning session must be a single tmux-safe
// line, carry the fix, and never coach gate-gaming.
describe('wrap-drawer helpers — composeHandbackPrompt (#702)', () => {
  const H = loadHelpers();

  it('flattens all newlines/whitespace to a single line (tmux send-keys splits on newline)', () => {
    const p = H.composeHandbackPrompt({
      id: 'changelog-update', kindLabel: 'AI content — changelog-update',
      remediation: 'Line one.\nLine two.\n\n  Indented three.'
    });
    assert.ok(!/\n/.test(p), 'no newlines survive');
    assert.ok(!/\s{2,}/.test(p), 'no runs of whitespace survive');
  });

  it('includes the step label and the remediation text', () => {
    const p = H.composeHandbackPrompt({
      id: 'changelog-update', kindLabel: 'AI content — changelog-update',
      remediation: 'Write the entry into CHANGELOG.md.'
    });
    assert.match(p, /changelog-update/);
    assert.match(p, /Write the entry into CHANGELOG\.md/);
  });

  it('instructs a genuine fix, not a placeholder to pass the gate', () => {
    const p = H.composeHandbackPrompt({ id: 'x', kindLabel: 'x', remediation: 'do it' });
    assert.match(p, /genuine|not a placeholder|never a placeholder/i);
  });

  it('tells the session not to trigger the wrap itself (v1 = operator retries)', () => {
    const p = H.composeHandbackPrompt({ id: 'x', kindLabel: 'x', remediation: 'do it' });
    assert.match(p, /do NOT trigger the wrap|Retry/i);
  });

  it('caps length below the injectCommand 4096 limit', () => {
    const p = H.composeHandbackPrompt({ id: 'x', kindLabel: 'x', remediation: 'z'.repeat(9000) });
    assert.ok(p.length <= 3800, `length ${p.length} within cap`);
    assert.match(p, /\.\.\.$/);
  });

  it('tolerates a missing/blank remediation without throwing', () => {
    const p = H.composeHandbackPrompt({ id: 'memory-update', kindLabel: 'AI content — memory-update', remediation: null });
    assert.ok(!/\n/.test(p));
    assert.match(p, /memory-update/);
  });
});

// #571 item 4 — honest skip rollup. A wrap that quietly skipped half its steps
// must say so, not read green.
describe('wrap-drawer helpers — summarizeSkips (#571 item 4)', () => {
  const H = loadHelpers();

  it('counts each status and collects skip reasons', () => {
    const roll = H.summarizeSkips({
      results: [
        { stepId: 'open-pr-check', kind: 'pr-check', status: 'done', output: {}, blockers: [] },
        { stepId: 'version-bump', kind: 'version-bump', status: 'skipped', output: { reason: 'no [Unreleased] entries' }, blockers: [] },
        { stepId: 'features-toc', kind: 'features-toc', status: 'skipped', output: { detail: '40 undescribed stubs' }, blockers: [] },
        { stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'x' }, blockers: [] }
      ]
    });
    assert.equal(roll.total, 4);
    assert.equal(roll.done, 2);
    assert.equal(roll.skipped, 2);
    assert.equal(roll.skips.length, 2);
    assert.equal(roll.skips[0].reason, 'no [Unreleased] entries');
    assert.equal(roll.skips[1].reason, '40 undescribed stubs');
  });

  it('empty/malformed input yields zeroed counts, never throws', () => {
    const roll = H.summarizeSkips(null);
    assert.equal(roll.total, 0);
    assert.equal(roll.skipped, 0);
    assert.equal(roll.skips.length, 0);
  });
});

// #638 — the release probe must never erase a problem the pipeline already
// reported. Without composition, a wrap that "completed with warnings" got
// repainted "Wrap shipped — PR merged", re-opening the false-success class this
// work exists to close.
describe('wrap-drawer helpers — composeReleaseBanner precedence', () => {
  const H = loadHelpers();

  it('a BLOCKED release outranks everything, including a clean pipeline', () => {
    const out = H.composeReleaseBanner(
      { label: 'Wrap committed', tone: 'success', detail: 'abc' },
      { outcome: 'blocked', state: 'OPEN', mergeStateStatus: 'BLOCKED' }
    );
    assert.equal(out.tone, 'error');
    assert.match(out.label, /BLOCKED/);
  });

  it('a pipeline WARNING survives a merged release (not repainted as shipped)', () => {
    const out = H.composeReleaseBanner(
      { label: 'Wrap completed with warnings', tone: 'warning', detail: 'Warnings on: project-map' },
      { outcome: 'merged' }
    );
    assert.equal(out.tone, 'warning', 'the warning is not erased by a green release');
    assert.match(out.label, /warnings/);
    assert.match(out.detail, /release: merged/, 'but the release outcome is still reported');
  });

  it('a close-loop error survives a pending release', () => {
    const out = H.composeReleaseBanner(
      { label: 'Wrap committed — release NOT armed', tone: 'warning', detail: 'arm failed' },
      { outcome: 'pending' }
    );
    assert.equal(out.tone, 'warning');
    assert.match(out.detail, /release: pending/);
  });

  it('a clean pipeline takes the release banner as-is', () => {
    const out = H.composeReleaseBanner(
      { label: 'Wrap committed — release pending PR merge', tone: 'provisional', detail: 'sha' },
      { outcome: 'merged' }
    );
    assert.equal(out.tone, 'success');
    assert.match(out.label, /shipped/);
  });

  it('tolerates a missing base status', () => {
    const out = H.composeReleaseBanner(null, { outcome: 'pending' });
    assert.equal(out.tone, 'provisional');
  });

  it('threads the pipeline arming into a pending banner (#700)', () => {
    const armed = H.composeReleaseBanner(
      { label: 'Wrap committed — release pending PR merge', tone: 'provisional', detail: 'sha', pr: { armed: true, prUrl: 'u' } },
      { outcome: 'pending' }
    );
    assert.match(armed.detail, /auto-merge is armed/, 'armed pending says it lands on its own');

    const unarmed = H.composeReleaseBanner(
      { label: 'Wrap committed — release pending PR merge', tone: 'provisional', detail: 'sha', pr: { armed: false, prUrl: 'u' } },
      { outcome: 'pending' }
    );
    assert.doesNotMatch(unarmed.detail, /Nothing more to do/i, 'unarmed pending keeps the hedge');
  });
});

/*
 * #867 — the drawer and the server must classify a stranded wrap identically.
 *
 * A wrap pushed its branch, no PR was ever opened, and it sat for five days.
 * The server now warns and writes a durable row on that shape; the drawer used
 * to render it in the same neutral class as a deliberate opt-out, so the one
 * surface the operator actually watches called the failure benign. Two copies
 * of one predicate is how that happened, so these pin the copies together.
 */
describe('#867 — stranded-wrap classification agrees with the server', () => {
  const commitStep = require('../lib/wrap-steps/commit');

  /*
   * The five DISTINCT shapes the predicate can see. It reads only `pushed`,
   * `prUrl` and `autoMergeArmed`, so "push failed" and "opt-out" are the same
   * input to it and listing both would inflate the count without adding a case.
   */
  const SHAPES = [
    { name: 'armed success', ap: { pushed: true, prUrl: 'https://x/pull/1', autoMergeArmed: true } },
    { name: 'PR opened, not armed', ap: { pushed: true, prUrl: 'https://x/pull/1', autoMergeArmed: false } },
    { name: 'stranded — gh unavailable', ap: { pushed: true, prUrl: null, autoMergeArmed: false } },
    { name: 'armed but URL unparsed', ap: { pushed: true, prUrl: null, autoMergeArmed: true } },
    { name: 'nothing pushed (push failed, or opt-out)', ap: { pushed: false, prUrl: null, autoMergeArmed: false } }
  ];

  for (const { name, ap } of SHAPES) {
    it(`agrees on: ${name}`, () => {
      const { isStrandedWrap } = loadHelpers();
      assert.equal(isStrandedWrap(ap), commitStep._isStranded(ap),
        'drawer and server must never disagree about whether a branch is stranded');
    });
  }

  it('only the truly stranded shape is stranded', () => {
    const { isStrandedWrap } = loadHelpers();
    const stranded = SHAPES.filter(({ ap }) => isStrandedWrap(ap)).map(({ name }) => name);
    assert.deepEqual(stranded, ['stranded — gh unavailable']);
  });

  it('#1685 — settleLiveRow CARRIES the delivery fields off the event, and absent stays absent', () => {
    const H = loadHelpers();
    const reduce = H.reduceWrapRun || H.applyWrapEvent || null;
    // Asserted through the row builder the stream feeds, because this is the
    // last hop: the tri-state died here once already, and nothing pinned the
    // copy — deleting the line left the suite green.
    const next = { results: [], currentStepId: null, currentStepStartedAt: null, started: false, blockedAt: null };
    H.settleLiveRow(next, {
      stepId: 'ai-content', kind: 'ai-content', status: 'blocked', blockers: [],
      deliveryOutcome: 'not-accepted', deliveryReason: 'the composer is holding input'
    }, 'blocked');
    const row = next.results.find((r) => r.stepId === 'ai-content');
    assert.equal(row.deliveryOutcome, 'not-accepted');
    assert.equal(row.deliveryReason, 'the composer is holding input');

    // A step that never measured delivery must not gain the fields.
    const next2 = { results: [], currentStepId: null, currentStepStartedAt: null, started: false, blockedAt: null };
    H.settleLiveRow(next2, { stepId: 'commit', kind: 'commit', status: 'done', blockers: [] }, 'done');
    const row2 = next2.results.find((r) => r.stepId === 'commit');
    assert.equal(Object.prototype.hasOwnProperty.call(row2, 'deliveryOutcome'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(row2, 'deliveryReason'), false);
    void reduce;
  });

  it('#1685 — the delivery line explains a BLOCKED row and never pre-empts a completed one', () => {
    const { deriveDetail } = loadHelpers();

    // Blocked: the whole point. "never reached the engine" and "the model was
    // slow" are indistinguishable without this, and that confusion is the bug.
    assert.equal(deriveDetail({ kind: 'ai-content', status: 'blocked', deliveryOutcome: 'not-accepted', output: null }),
      'prompt never reached the engine — not a slow model');

    // The REASON travels, because `unknown` covers four different situations —
    // an engine that declares no vocabulary (the pane was never read at all), a
    // pane at rest with an empty composer, an unreadable pane, and a cursor that
    // never read. One fixed sentence asserted one cause for all four.
    assert.equal(
      deriveDetail({
        kind: 'ai-content', status: 'blocked', deliveryOutcome: 'unknown', output: null,
        deliveryReason: 'engine aider declares no wake vocabulary, so nothing here can observe whether the prompt became a task'
      }),
      'delivery unconfirmed — engine aider declares no wake vocabulary, so nothing here can observe whether the prompt became a task'
    );
    assert.equal(
      deriveDetail({
        kind: 'ai-content', status: 'blocked', deliveryOutcome: 'not-accepted', output: null,
        deliveryReason: "this send's own text is still in the composer on 2 consecutive reads"
      }),
      "prompt never reached the engine — this send's own text is still in the composer on 2 consecutive reads"
    );
    // No reason recorded: say less rather than assert a cause nothing measured.
    assert.equal(deriveDetail({ kind: 'ai-content', status: 'blocked', deliveryOutcome: 'unknown', output: null }),
      'delivery unconfirmed');

    // DONE with `unknown` is the case that must stay quiet. aider and openclaw
    // declare no wake vocabulary, so every send answers `unknown`; surfacing it
    // here labelled every completed step on those engines "delivery
    // unconfirmed", contradicting its own status badge and ADR 0002's promise
    // that they wrap exactly as before.
    assert.equal(deriveDetail({ kind: 'ai-content', status: 'done', deliveryOutcome: 'unknown', output: { capturedText: 'x', completedVia: 'marker' } }),
      'captured');
    assert.equal(deriveDetail({ kind: 'ai-content', status: 'done', deliveryOutcome: 'accepted', output: { capturedText: 'x', parsedFields: { summary: 's' } } }),
      'captured 1 field');

    // Absent is not a measured `unknown`: a step that never asked is untouched.
    assert.equal(deriveDetail({ kind: 'ai-content', status: 'blocked', output: null }), null);
  });

  it('an ai-content row says when its capture was reused by a Retry, not freshly written (#1404)', () => {
    const { deriveDetail } = loadHelpers();
    // #1450 — a quiet-terminal finish names itself on the row; a marker finish adds nothing.
    assert.equal(deriveDetail({ kind: 'ai-content', status: 'done', output: { capturedText: 'x', completedVia: 'marker' } }), 'captured');
    assert.equal(deriveDetail({ kind: 'ai-content', status: 'done', output: { capturedText: 'x', completedVia: 'quiet', completionNote: 'no completion marker seen — finished after 60s of an unchanged terminal' } }),
      'captured · no completion marker seen — finished after 60s of an unchanged terminal');
    const fresh = deriveDetail({ kind: 'ai-content', status: 'done', output: { capturedText: 'x', parsedFields: { summary: 's' } } });
    const reused = deriveDetail({ kind: 'ai-content', status: 'done', output: { capturedText: 'x', parsedFields: { summary: 's' }, resumed: true } });
    assert.equal(fresh, 'captured 1 field');
    assert.match(reused, /^captured 1 field · reused from the halted attempt, not re-asked$/,
      'reused content lands in the commit; the row must not read as if it was just written');
    assert.match(deriveDetail({ kind: 'ai-content', status: 'done', output: { capturedText: 'edit done', resumed: true } }),
      /^captured · reused/);
  });

  it('the commit row names the branch as left behind, not merely skipped', () => {
    const { deriveDetail } = loadHelpers();
    const line = deriveDetail({
      kind: 'commit',
      status: 'done',
      output: {
        commitSha: 'abcdef0123456789',
        autoPr: {
          pushed: true, prUrl: null, autoMergeArmed: false,
          skippedReason: 'gh CLI not available — branch pushed, PR not opened', error: null
        }
      }
    });
    assert.match(line, /NOT opened/, 'the operator must be able to tell this from a skip');
    assert.match(line, /left on origin/);
    assert.doesNotMatch(line, /^.*· wrap PR skipped:/,
      'the neutral skip wording is what hid this for five days');
  });

  // #854 — `deriveDetail`'s three-outcome `preflight` case shipped with no
  // drawer test at all: deleting the whole case left the suite green, while the
  // feature's entire operator-facing claim ("advisory — the wrap continued")
  // rests on it.
  describe('the preflight row says which of three things happened (#854)', () => {
    it('a clear probe names itself', () => {
      const { deriveDetail } = loadHelpers();
      const line = deriveDetail({
        kind: 'preflight', status: 'done',
        output: { exitCode: 0, measured: true, detail: 'prawduct gates clear' }
      });
      assert.equal(line, 'prawduct gates clear');
    });

    it('an ADVISORY block says the wrap went on, so a blocked badge is not read as a stopped wrap', () => {
      const { deriveDetail } = loadHelpers();
      const line = deriveDetail({
        kind: 'preflight', status: 'blocked',
        output: { exitCode: 2, advisory: true, warning: true, blockText: 'REFLECTION: ...' }
      });
      assert.match(line, /advisory/i);
      assert.match(line, /continued/i,
        'the whole point of the advisory default is that the wrap did not stop');
    });

    it('a HALTING block adds no line — the row IS the blocker and the banner says so', () => {
      const { deriveDetail } = loadHelpers();
      const line = deriveDetail({
        kind: 'preflight', status: 'blocked',
        output: { exitCode: 2, advisory: false, blockText: 'CRITIC: no review captured' }
      });
      assert.equal(line, null,
        'a halting block must not also claim the wrap continued');
    });
  });

  // #854 + #638/#867 — an advisory warning must not displace a release-state
  // banner. `preflight` is advisory by default and warns on any unmet gate, so
  // before this ordering every governed project's wrap hid whether its release
  // actually shipped behind "completed with warnings".
  describe('release state outranks a non-blocking warning in the banner', () => {
    /**
     * A committed pipeline result carrying an advisory preflight warning.
     * @param {object} autoPr - The commit step's close-loop outcome.
     * @returns {object} The pipeline result.
     */
    const withWarning = (autoPr) => ({
      ok: true,
      blockedAt: null,
      commitSha: 'abcdef0123456789',
      results: [
        { stepId: 'preflight', kind: 'preflight', status: 'blocked', output: { warning: true, advisory: true } },
        { stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'abcdef0123456789', autoPr } }
      ]
    });

    it('a stranded branch still says so, rather than "completed with warnings"', () => {
      const { summarizePipelineStatus } = loadHelpers();
      const out = summarizePipelineStatus(withWarning({
        pushed: true, prUrl: null, autoMergeArmed: false,
        skippedReason: 'gh CLI not available', error: null
      }));
      assert.match(out.label, /branch left on origin/,
        'the work did not ship — that outranks "there is something to read"');
    });

    it('an armed PR still reports the release as pending', () => {
      const { summarizePipelineStatus } = loadHelpers();
      const out = summarizePipelineStatus(withWarning({
        pushed: true, prUrl: 'https://github.com/x/y/pull/1', autoMergeArmed: true, error: null
      }));
      assert.match(out.label, /release pending/i);
    });

    it('an armed PR carries the warning too, rather than swallowing it', () => {
      // The two-sided defect: ordering the warning FIRST hid the release
      // state; merely moving it below made a governed project whose gate is
      // unmet and whose PR merged read as plain success, with the gate
      // nowhere. Both facts compose — release state leads, warning rides.
      const { summarizePipelineStatus } = loadHelpers();
      const out = summarizePipelineStatus(withWarning({
        pushed: true, prUrl: 'https://github.com/x/y/pull/1', autoMergeArmed: true, error: null
      }));
      assert.match(out.label, /release pending/i, 'release state still leads');
      assert.match(out.detail, /preflight/,
        'and the unmet gate is not discarded — this banner is the only place it surfaces');
    });

    it('a NOT-armed release names both the close-loop failure and the warning', () => {
      const { summarizePipelineStatus } = loadHelpers();
      const out = summarizePipelineStatus(withWarning({
        pushed: true, prUrl: null, autoMergeArmed: false, error: 'auto-merge disabled on the repo'
      }));
      assert.match(out.label, /NOT armed/);
      assert.match(out.detail, /auto-merge disabled/, 'the release failure');
      assert.match(out.detail, /preflight/, 'and the warning');
    });

    it('the merged-PR probe cannot erase the gate — the render path, not just the pre-probe banner', () => {
      // THE case the finding named, and the one the first fix missed: after
      // `GET /wrap/pr-status` answers `merged`, `composeReleaseBanner` replaces
      // a `provisional` base outright, dropping its detail. With the warning
      // living only in that string it vanished, and the operator read
      // "Wrap shipped — PR merged" in success tone for a wrap whose governance
      // gate was never met.
      const { summarizePipelineStatus, composeReleaseBanner } = loadHelpers();
      const base = summarizePipelineStatus(withWarning({
        pushed: true, prUrl: 'https://github.com/x/y/pull/1', autoMergeArmed: true, error: null
      }));
      assert.equal(base.tone, 'provisional', 'the shape rule 2 does not cover');
      assert.deepEqual(base.warnings, ['preflight'], 'carried as a field, not only in prose');

      const composed = composeReleaseBanner(base, { outcome: 'merged' });

      assert.match(composed.label, /shipped|merged/i, 'the release outcome still leads');
      assert.match(composed.detail, /preflight/,
        'and the unmet gate survives the probe that used to erase it');
      assert.notEqual(composed.tone, 'success',
        'a wrap with an unmet gate must not paint as unqualified success');
    });

    it('a merged release with no warnings is untouched, so the carry-through is not a blanket downgrade', () => {
      const { summarizePipelineStatus, composeReleaseBanner } = loadHelpers();
      const clean = summarizePipelineStatus({
        ok: true, blockedAt: null, commitSha: 'abcdef0123456789',
        results: [{ stepId: 'commit', kind: 'commit', status: 'done',
          output: { commitSha: 'abcdef0123456789', autoPr: { pushed: true, prUrl: 'https://x/1', autoMergeArmed: true, error: null } } }]
      });
      const composed = composeReleaseBanner(clean, { outcome: 'merged' });
      assert.equal(composed.tone, 'success', 'a clean release still reads as success');
      assert.doesNotMatch(composed.detail || '', /Warnings on/);
    });

    it('but a clean commit with a warning DOES report the warning', () => {
      const { summarizePipelineStatus } = loadHelpers();
      const out = summarizePipelineStatus(withWarning(null));
      assert.match(out.label, /completed with warnings/i,
        'the warning still reaches the banner when nothing about the release needs saying');
      assert.match(out.detail, /preflight/, 'and names the step');
    });
  });

  it('a stranded wrap yields a PR handle so a banner fires', () => {
    const { wrapPrInfo } = loadHelpers();
    const info = plain(wrapPrInfo({
      results: [{ output: { autoPr: { pushed: true, prUrl: null, autoMergeArmed: false, skippedReason: 'gh CLI not available', error: null } } }]
    }));
    assert.ok(info, 'returning null left the stranded case with no banner at all');
    assert.equal(info.stranded, true);
    assert.equal(info.prUrl, null);
  });

  /**
   * A finished pipeline whose commit step carried `ap`.
   * @param {object} ap - The `autoPr` result shape
   * @returns {object} pipelineResult
   */
  function pipelineWith(ap) {
    return {
      ok: true,
      commitSha: 'abcdef0123456789',
      results: [{ stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'abcdef0123456789', autoPr: ap } }]
    };
  }

  it('the BANNER warns on a stranded wrap — it reported plain success', () => {
    // The regression this pins: `wrapPrInfo` returning a handle is not enough.
    // `summarizePipelineStatus` recognised only "close-loop errored" and "a PR
    // exists"; a stranded wrap is neither, so it fell through to the success
    // return, which also discards `pr`. The handle was built and thrown away.
    const { summarizePipelineStatus } = loadHelpers();
    const status = plain(summarizePipelineStatus(pipelineWith({
      pushed: true, prUrl: null, autoMergeArmed: false,
      skippedReason: 'gh CLI not available — branch pushed, PR not opened', error: null
    })));

    assert.equal(status.tone, 'warning', 'a branch nothing will land is not a success');
    assert.match(status.label, /left on origin/);
    assert.ok(status.pr, 'the PR handle must survive onto the status — downstream painters read it');
    assert.equal(status.pr.stranded, true);
  });

  it('a normal armed wrap is still provisional, not warning', () => {
    const { summarizePipelineStatus } = loadHelpers();
    const status = plain(summarizePipelineStatus(pipelineWith({
      pushed: true, prUrl: 'https://x/pull/9', autoMergeArmed: true, skippedReason: null, error: null
    })));
    assert.equal(status.tone, 'provisional', 'the stranded branch must not swallow the armed case');
  });

  it('an opt-out wrap is still plain success — nothing was left behind', () => {
    const { summarizePipelineStatus } = loadHelpers();
    const status = plain(summarizePipelineStatus(pipelineWith({
      pushed: false, prUrl: null, autoMergeArmed: false,
      skippedReason: 'wrapAutoPrEnabled is false for this project', error: null
    })));
    assert.equal(status.tone, 'success', 'warning on a deliberate opt-out trains the warning away');
  });

  it('a deliberate opt-out still yields no handle — nothing was left behind', () => {
    const { wrapPrInfo } = loadHelpers();
    const info = wrapPrInfo({
      results: [{ output: { autoPr: { pushed: false, prUrl: null, autoMergeArmed: false, skippedReason: 'wrapAutoPrEnabled is false for this project', error: null } } }]
    });
    assert.equal(info, null, 'an opt-out pushes nothing, so there is nothing to banner about');
  });
});

describe('the Include / Leave heading describes what is actually in the list (#1513)', () => {
  const H = loadHelpers();

  it('says "not changed by this session" only when that is true of every file', () => {
    const label = H.pathDecisionLabel([{ secret: false }, { secret: false }]);
    assert.equal(label, '2 uncommitted files were not changed by this session. Include in the wrap commit, or leave uncommitted? Leave never discards anything.');
  });

  it('never claims a secret match was not changed by this session', () => {
    // The defect this pins: a token pasted into a file the session DID write
    // rides this list, and the old heading told the operator it was someone
    // else's leftover — the sentence the Include decision is made against.
    const label = H.pathDecisionLabel([{ secret: true }]);
    assert.ok(!/not changed by this session/.test(label), label);
    assert.match(label, /1 file the wrap would commit matches a credential pattern/);
  });

  it('a mixed list counts both kinds instead of describing one as the other', () => {
    const label = H.pathDecisionLabel([{ secret: true }, { secret: false }, { secret: false }]);
    assert.match(label, /3 files need a decision/);
    assert.match(label, /1 matches a credential pattern/);
    assert.match(label, /2 were not changed by this session/);
  });

  it('the widget carries the secret flag through from secretRules', () => {
    const w = H.pathDecisionWidget(
      { kind: 'session-files' },
      { foreignPaths: [{ path: 'a.js', why: 'w', secretRules: ['github-token'] }, { path: 'b.js', why: 'w' }] }
    );
    assert.deepEqual(w.paths.map((p) => p.secret), [true, false]);
  });
});

describe('the commit row reports what its rescan found (#1513)', () => {
  const H = loadHelpers();

  it('says nothing when the scan found nothing', () => {
    assert.equal(H.secretScanPhrase({ flagged: [], skipped: [] }), '');
    assert.equal(H.secretScanPhrase(null), '');
  });

  it('a skipped file is visible rather than reading like a clean scan', () => {
    const phrase = H.secretScanPhrase({ flagged: [], skipped: [{ path: 'x.bin', reason: 'looks binary' }] });
    assert.equal(phrase, ' · 1 file not scanned for secrets');
  });

  it('names included and left matches separately', () => {
    const phrase = H.secretScanPhrase({
      flagged: [{ decision: 'include' }, { decision: 'leave' }, { decision: 'leave' }],
      skipped: []
    });
    assert.match(phrase, /1 secret match you included/);
    assert.match(phrase, /2 secret matches left uncommitted/);
  });
});

describe('the commit row renders its rescan outcome, not just the helper (#1513)', () => {
  const H = loadHelpers();
  const commit = (output) => H.deriveDetail({ kind: 'commit', status: 'done', output });

  it('a commit that skipped a file says so on the row', () => {
    // R-15's defect was that nothing rendered output.secretScan, so a commit
    // that could not read a file looked identical to a clean one. Pins the
    // call site, not just secretScanPhrase.
    const detail = commit({
      commitSha: 'abcdef1234567890',
      secretScan: { flagged: [], skipped: [{ path: 'x.bin', reason: 'looks binary' }] }
    });
    assert.match(detail, /1 file not scanned for secrets/);
    assert.match(detail, /^abcdef123456/);
  });

  it('a commit carrying an included match names it', () => {
    const detail = commit({
      commitSha: 'abcdef1234567890',
      secretScan: { flagged: [{ decision: 'include' }], skipped: [] }
    });
    assert.match(detail, /1 secret match you included/);
  });

  it('a clean scan adds nothing to the row', () => {
    assert.equal(commit({ commitSha: 'abcdef1234567890', secretScan: { flagged: [], skipped: [] } }), 'abcdef123456');
    assert.equal(commit({ commitSha: 'abcdef1234567890' }), 'abcdef123456');
  });
});

describe('#1675 — a finished wrap whose handoff did not publish says so', () => {
  const H = loadHelpers();
  const armed = { commitSha: 'abcdef0123456789', autoPr: { pushed: true, prUrl: 'https://x/1', autoMergeArmed: true, error: null } };
  const pr = (output) => ({
    ok: true, blockedAt: null, commitSha: output.commitSha || null,
    results: [{ stepId: 'commit', kind: 'commit', status: 'done', output, blockers: [] }]
  });
  const refused = { state: 'not-published', publicationId: 'p1', reason: 'a newer publication (p2) is already current' };

  it('leaves a published handoff\'s banner exactly as it was', () => {
    const base = plain(H.summarizePipelineStatus(pr(armed), {}));
    const withPub = plain(H.summarizePipelineStatus(pr(armed), { handoffPublication: { state: 'published', publicationId: 'p1' } }));
    assert.deepStrictEqual(withPub, base);
  });

  it('relabels an otherwise-successful wrap as a warning and keeps its PR so the release probe still runs', () => {
    const s = plain(H.summarizePipelineStatus(pr(armed), { handoffPublication: refused }));
    assert.equal(s.label, 'Wrap finished — handoff NOT published');
    assert.equal(s.tone, 'warning');
    assert.match(s.detail, /Its handoff was NOT published: a newer publication \(p2\) is already current\. The next launch will not resume from this wrap\./);
    assert.match(s.detail, /Wrap committed — release pending PR merge/, 'what the wrap did still reads');
    assert.equal(s.pr.prUrl, 'https://x/1');
    const composed = plain(H.composeReleaseBanner(s, { outcome: 'merged' }));
    assert.equal(composed.label, 'Wrap finished — handoff NOT published', 'a merged release must not repaint the warning away');
  });

  it('keeps the handoff sentence when a BLOCKED release takes the banner', () => {
    const s = H.summarizePipelineStatus(pr(armed), { handoffPublication: refused });
    const composed = plain(H.composeReleaseBanner(s, { outcome: 'blocked', state: 'CLOSED' }));
    assert.equal(composed.tone, 'error');
    assert.match(composed.label, /release BLOCKED/);
    assert.match(composed.detail, /Its handoff was NOT published/);
    const plainBlocked = plain(H.composeReleaseBanner(H.summarizePipelineStatus(pr(armed), {}), { outcome: 'blocked', state: 'CLOSED' }));
    assert.doesNotMatch(plainBlocked.detail, /handoff/, 'a published handoff adds nothing to a blocked release');
  });

  it('words an abandoned attempt in the operator\'s terms, keeping the store\'s code', () => {
    const s = plain(H.summarizePipelineStatus(pr({}), { handoffPublication: { state: 'abandoned', reason: 'lifecycle-incomplete' } }));
    assert.match(s.detail, /the session ended before the wrap could record it \(lifecycle-incomplete\)/);
  });

  it('keeps a failed or stranded PR banner, which is worse, and carries the handoff in its detail', () => {
    const failed = { commitSha: 'abcdef0123456789', autoPr: { pushed: true, prUrl: null, autoMergeArmed: false, error: 'push rejected' } };
    const s = plain(H.summarizePipelineStatus(pr(failed), { handoffPublication: refused }));
    assert.equal(s.label, 'Wrap committed — release NOT armed');
    assert.match(s.detail, /handoff was NOT published/);
  });

  it('says nothing about the handoff on a blocked, failed or cancelled run, which publishes nothing by design', () => {
    const notStaged = { handoffPublication: { state: 'not-staged', reason: 'the wrap stopped before it staged a handoff' } };
    for (const result of [
      { ok: false, blockedAt: 'commit', results: [{ stepId: 'commit', status: 'blocked', blockers: ['x'] }] },
      { ok: false, error: 'boom', results: [] },
      { ok: false, cancelledAt: 'commit', results: [] }
    ]) {
      const s = plain(H.summarizePipelineStatus(result, notStaged));
      assert.equal(/handoff/i.test(`${s.label} ${s.detail}`), false, JSON.stringify(s));
    }
  });

  it('has no note for a missing account, so an older server\'s result reads as before', () => {
    assert.equal(H.handoffPublicationNote(undefined), null);
    assert.equal(H.handoffPublicationNote({ state: 'published' }), null);
  });
});

describe('wrap-drawer helpers — safe recommendations for wrap files (#1858)', () => {
  const H = loadHelpers();
  const output = {
    foreignPaths: [
      { path: '.tangleclaw/plans/one.md', why: 'w', recommendation: 'include', recommendationWhy: 'a TangleClaw plan' },
      { path: 'scratch/x.json', why: 'w', recommendation: 'leave', recommendationWhy: 'scratch output' },
      { path: 'lib/new.js', why: 'w', recommendation: null },
      { path: 'odd.txt', why: 'w', recommendation: 'commit-anyway' }
    ],
    safetyWithheld: ['data/tangleclaw.sqlite'],
    refusedIncludes: ['data/tangleclaw.sqlite'],
    ignoreSuggestions: ['/data/tangleclaw.sqlite', '/scratch/'],
    manifest: { commit: ['mine.js'], keepLocal: [], protected: ['data/tangleclaw.sqlite'], unresolved: ['x'], refusedIncludes: [] }
  };
  const widget = H.pathDecisionWidget({ kind: 'session-files' }, output);

  it('carries the advisory recommendation, and drops one the server does not send', () => {
    assert.deepEqual(plain(widget.paths.map((p) => p.recommendation)), ['include', 'leave', null, null]);
    assert.deepEqual(plain(widget.protectedPaths), ['data/tangleclaw.sqlite']);
    assert.deepEqual(plain(widget.ignoreSuggestions), ['/data/tangleclaw.sqlite', '/scratch/']);
  });

  it('never recommends Include for a secret match, even if the server did, so Apply leaves it for the operator', () => {
    const w = H.pathDecisionWidget({ kind: 'session-files' }, { foreignPaths: [
      { path: '.tangleclaw/plans/leaky.md', why: 'w', recommendation: 'include', secretRules: ['github-token'] },
      { path: 'scratch/leaky.log', why: 'w', recommendation: 'leave', secretRules: ['github-token'] }
    ] });
    assert.deepEqual(plain(w.paths.map((p) => p.recommendation)), [null, 'leave']);
    const plan = plain(H.recommendationsToApply(w.paths, {}));
    assert.deepEqual(plan.fill, { 'scratch/leaky.log': 'leave' });
    assert.deepEqual(plan.unresolved, ['.tangleclaw/plans/leaky.md']);
  });

  it('never offers a database as a choice', () => {
    assert.ok(!widget.paths.some((p) => p.path === 'data/tangleclaw.sqlite'));
  });

  it('labels the recommendation in words, and says nothing for none', () => {
    assert.equal(H.recommendationLabel('include'), 'Include (recommended)');
    assert.equal(H.recommendationLabel('leave'), 'Keep local (recommended)');
    assert.equal(H.recommendationLabel(null), '');
  });

  it('projects the manifest before Apply: chosen answers win, recommendations fill, the rest need a choice', () => {
    const m = plain(H.projectManifest(widget, { 'scratch/x.json': 'include' }));
    assert.deepEqual(m.commit, ['mine.js', '.tangleclaw/plans/one.md', 'scratch/x.json']);
    assert.deepEqual(m.keepLocal, []);
    assert.deepEqual(m.protected, ['data/tangleclaw.sqlite']);
    assert.deepEqual(m.unresolved, ['lib/new.js', 'odd.txt']);
  });

  it('Apply fills only undecided files that have a recommendation, and never overwrites a choice', () => {
    const plan = plain(H.recommendationsToApply(widget.paths, { '.tangleclaw/plans/one.md': 'leave' }));
    assert.deepEqual(plan.fill, { 'scratch/x.json': 'leave' });
    assert.deepEqual(plan.unresolved, ['lib/new.js', 'odd.txt']);
  });

  it('prunes a remembered answer for a withheld database, and nothing else', () => {
    const acc = { 'data/tangleclaw.sqlite': 'include', 'mine.js': 'include' };
    const removed = H.pruneProtectedDecisions(acc, { results: [{ output: { safetyWithheld: ['data/tangleclaw.sqlite'] } }, { output: null }] });
    assert.deepEqual(plain(removed), ['data/tangleclaw.sqlite']);
    assert.deepEqual(plain(acc), { 'mine.js': 'include' });
    assert.deepEqual(plain(H.pruneProtectedDecisions(acc, null)), []);
  });

  it('repeats the manifest on a settled session-files or commit row only', () => {
    const manifest = { commit: ['a'], keepLocal: ['b'], protected: ['c.db'], unresolved: [] };
    const settled = H.buildStepRow({ stepId: 'commit', kind: 'commit', status: 'done', output: { manifest } }, { blockedAt: null });
    assert.deepEqual(plain(settled.manifest), { ...manifest, alreadyUpstream: [], refusedIncludes: [] });
    const blocked = H.buildStepRow({ stepId: 'commit', kind: 'commit', status: 'blocked', output: { manifest } }, { blockedAt: 'commit' });
    assert.equal(blocked.manifest, null, 'a blocked row shows the projected manifest in the decision instead');
    const other = H.buildStepRow({ stepId: 'test', kind: 'test', status: 'done', output: { manifest } }, { blockedAt: null });
    assert.equal(other.manifest, null);
  });
});

describe('wrap-drawer helpers — upstream provenance (#1868)', () => {
  const H = loadHelpers();
  const blockedRow = (kind) => ({ id: kind, kind, isBlocker: true, status: 'blocked' });
  const output = {
    provenanceHeadline: 'This checkout is 4 behind and 0 ahead of origin/main (checked just now).',
    alreadyUpstream: ['CLAUDE.md', 7],
    manifest: { commit: [], keepLocal: [], protected: [], alreadyUpstream: ['CLAUDE.md'], unresolved: ['plan.md', 'new.md'], refusedIncludes: [] },
    foreignPaths: [
      { path: 'plan.md', why: 'upstream already has its own version of this file', recommendation: 'leave',
        recommendationWhy: 'origin/main already tracks this path', upstreamVerdict: 'upstream-owns', provenanceChanged: true },
      { path: 'new.md', why: 'new', recommendation: 'include', recommendationWhy: 'project content', upstreamVerdict: 'made-up' }
    ]
  };

  it('carries the headline, the verdicts and the already-upstream files, and reads an unknown verdict as none', () => {
    const w = plain(H.pathDecisionWidget(blockedRow('session-files'), output));
    assert.equal(w.provenanceHeadline, output.provenanceHeadline);
    assert.deepEqual(w.alreadyUpstream, ['CLAUDE.md']);
    assert.equal(w.paths[0].upstreamVerdict, 'upstream-owns');
    assert.equal(w.paths[0].provenanceChanged, true);
    assert.equal(w.paths[1].upstreamVerdict, 'none');
    assert.equal(w.paths[1].provenanceChanged, false);
  });

  it('the Apply preview matches the advice shown, lists what upstream holds, and preselects nothing', () => {
    const w = H.pathDecisionWidget(blockedRow('session-files'), output);
    const m = plain(H.projectManifest(w, {}));
    assert.deepEqual(m.commit, ['new.md']);
    assert.deepEqual(m.keepLocal, ['plan.md']);
    assert.deepEqual(m.alreadyUpstream, ['CLAUDE.md']);
    assert.deepEqual(m.unresolved, []);
    const plan = plain(H.recommendationsToApply(w.paths, {}));
    assert.deepEqual(plan.fill, { 'plan.md': 'leave', 'new.md': 'include' }, 'Apply fills from the advice only on a click');
    assert.deepEqual(plain(H.normalizeManifest(output.manifest)).alreadyUpstream, ['CLAUDE.md']);
  });

  it('sends a verdict only beside an answer that is sent, and only a verdict the server knows', () => {
    const opts = plain(H.collectOptionsFromAccessors({
      pathDecisions: () => ({ 'a.md': 'include', 'b.md': 'leave' }),
      pathDecisionBasis: () => ({ 'a.md': 'upstream-owns', 'b.md': 'forged', 'c.md': 'none' })
    }));
    assert.deepEqual(opts, { pathDecisions: { 'a.md': 'include', 'b.md': 'leave' }, pathDecisionBasis: { 'a.md': 'upstream-owns' } });
    assert.deepEqual(plain(H.collectOptionsFromAccessors({ pathDecisionBasis: () => ({ 'a.md': 'none' }) })), {});
  });

  it('accumulates verdicts beside answers, and a pruned answer takes its verdict with it', () => {
    const answers = {};
    const basis = {};
    const first = { pathDecisions: { 'a.md': 'include' }, pathDecisionBasis: { 'a.md': 'none' } };
    H.accumulatePathDecisions(answers, first);
    H.accumulatePathDecisionBasis(basis, first);
    assert.deepEqual(plain(first.pathDecisionBasis), { 'a.md': 'none' });
    const removed = plain(H.pruneUpstreamDecisions(answers, basis, {
      results: [{ output: { provenanceChanged: ['a.md'], alreadyUpstream: ['gone.md'] } }]
    }));
    assert.deepEqual(removed, ['a.md']);
    assert.deepEqual(plain(answers), {});
    assert.deepEqual(plain(basis), {});
    const retry = { pathDecisions: { 'b.md': 'leave' } };
    H.accumulatePathDecisions(answers, retry);
    H.accumulatePathDecisionBasis(basis, retry);
    assert.equal(retry.pathDecisionBasis, undefined, 'no verdict is invented for an answer sent without one');
  });

  it('replays verdicts only for replayed answers', () => {
    const c = plain(H.replayChoicesFromOptions({
      pathDecisions: { 'a.md': 'include' },
      pathDecisionBasis: { 'a.md': 'upstream-owns', 'b.md': 'none', 'a2.md': 'x' }
    }));
    assert.deepEqual(c.pathDecisionBasis, { 'a.md': 'upstream-owns' });
  });
});

describe('wrap-drawer helpers — #1630 split-rename pairs in pathDecisionWidget', () => {
  const H = loadHelpers();
  const blockedRow = (kind) => ({ id: kind, kind, isBlocker: true, status: 'blocked' });

  it('returns a widget with splitRenames when only splits are present (no foreignPaths)', () => {
    const output = {
      splitRenames: [{ pair: 1, staged: ['new.md'], left: ['old.md'], reason: 'decision' }]
    };
    const w = plain(H.pathDecisionWidget(blockedRow('session-files'), output));
    assert.ok(w !== null, 'widget is returned when splitRenames is non-empty and foreignPaths is absent');
    assert.deepEqual(w.splitRenames, [{ pair: 1, staged: ['new.md'], left: ['old.md'], reason: 'decision' }]);
    assert.deepEqual(w.paths, []);
  });

  it('normalizes splitRenames: defaults reason to decision, filters empties, excludes bad entries', () => {
    const output = {
      foreignPaths: [{ path: 'f.js' }],
      splitRenames: [
        { pair: 2, staged: ['a.md'], left: ['b.md'], reason: 'not-committable' },
        { pair: 3, staged: [], left: [], reason: 'decision' }, // filtered: both arrays empty
        { pair: null, staged: ['c.md'], left: ['d.md'] },      // reason defaults to 'decision'
        null                                                     // non-object: filtered
      ]
    };
    const w = plain(H.pathDecisionWidget(blockedRow('session-files'), output));
    assert.equal(w.splitRenames.length, 2, 'empty-halves entry and null entry are filtered');
    assert.equal(w.splitRenames[0].reason, 'not-committable');
    assert.equal(w.splitRenames[1].reason, 'decision', 'absent reason defaults to decision');
  });

  it('still returns null when both foreignPaths and splitRenames are empty', () => {
    assert.equal(H.pathDecisionWidget(blockedRow('session-files'), { foreignPaths: [], splitRenames: [] }), null);
    assert.equal(H.pathDecisionWidget(blockedRow('session-files'), {}), null);
  });
});

describe('wrap-drawer helpers — #2156 keep-local for owned files', () => {
  const H = loadHelpers();
  const doneRow = (kind, manifest) => ({
    id: kind, kind, status: 'done',
    output: { manifest },
    blockers: []
  });

  it('buildStepRow: keepLocalControls lists manifest.commit files for a done session-files row', () => {
    const row = plain(H.buildStepRow(doneRow('session-files', { commit: ['foo.md', 'bar.md'], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] }), {}));
    assert.deepEqual(row.keepLocalControls, ['foo.md', 'bar.md']);
  });

  it('buildStepRow: keepLocalControls is null when manifest.commit is empty', () => {
    const row = plain(H.buildStepRow(doneRow('session-files', { commit: [], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] }), {}));
    assert.equal(row.keepLocalControls, null);
  });

  it('buildStepRow: keepLocalControls is null for a done commit row (only session-files)', () => {
    const row = plain(H.buildStepRow(doneRow('commit', { commit: ['foo.md'], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] }), {}));
    assert.equal(row.keepLocalControls, null);
  });

  it('buildStepRow: keepLocalControls is null for a blocked session-files row', () => {
    const row = plain(H.buildStepRow({
      id: 'session-files', kind: 'session-files', status: 'blocked',
      output: { manifest: { commit: ['foo.md'], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] } },
      blockers: ['something']
    }, {}));
    assert.equal(row.keepLocalControls, null);
  });

  it('projectManifest: moves owned commit paths with chosen[p]==="leave" to keepLocal', () => {
    const widget = { manifest: { commit: ['owned.md', 'other.md'], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] }, paths: [] };
    const proj = plain(H.projectManifest(widget, { 'owned.md': 'leave' }));
    assert.deepEqual(proj.commit, ['other.md'], 'owned.md removed from commit');
    assert.ok(proj.keepLocal.includes('owned.md'), 'owned.md added to keepLocal');
  });

  it('projectManifest: does not move a path that is in widget.paths (foreign path)', () => {
    // foreign paths are decided by the widget.paths loop, not the owned-commit pass
    const widget = {
      manifest: { commit: ['owned.md'], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] },
      paths: [{ path: 'foreign.md', recommendation: null }]
    };
    const proj = plain(H.projectManifest(widget, { 'owned.md': 'leave', 'foreign.md': 'leave' }));
    assert.deepEqual(proj.commit, [], 'owned.md moved');
    assert.ok(proj.keepLocal.includes('owned.md'), 'owned.md is in keepLocal');
    assert.ok(proj.keepLocal.includes('foreign.md'), 'foreign.md moved by the widget.paths loop');
  });

  it('projectManifest: 3rd keepLocal arg moves paths from commit to keepLocal', () => {
    const widget = { manifest: { commit: ['owned.md', 'other.md'], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] }, paths: [] };
    const proj = plain(H.projectManifest(widget, {}, ['owned.md']));
    assert.deepEqual(proj.commit, ['other.md'], 'owned.md removed from commit');
    assert.ok(proj.keepLocal.includes('owned.md'), 'owned.md in keepLocal');
  });

  it('projectManifest: 3rd keepLocal arg does not double-add a path already in keepLocal', () => {
    const widget = { manifest: { commit: ['other.md'], keepLocal: ['already.md'], protected: [], alreadyUpstream: [], unresolved: [] }, paths: [] };
    const proj = plain(H.projectManifest(widget, {}, ['already.md']));
    assert.equal(proj.keepLocal.filter((p) => p === 'already.md').length, 1, 'already.md appears exactly once');
    assert.ok(!proj.commit.includes('already.md'), 'not in commit');
  });

  it('collectOptionsFromAccessors: keepLocalPaths merges into pathDecisions as leave', () => {
    const opts = plain(H.collectOptionsFromAccessors({
      keepLocalPaths: () => ['owned.md', 'another.md']
    }));
    assert.deepEqual(opts.pathDecisions, { 'owned.md': 'leave', 'another.md': 'leave' });
  });

  it('collectOptionsFromAccessors: keepLocalPaths merges with existing pathDecisions', () => {
    const opts = plain(H.collectOptionsFromAccessors({
      pathDecisions: () => ({ 'foreign.md': 'include' }),
      keepLocalPaths: () => ['owned.md']
    }));
    assert.deepEqual(opts.pathDecisions, { 'foreign.md': 'include', 'owned.md': 'leave' });
  });

  it('collectOptionsFromAccessors: keepLocalPaths null/empty produces no pathDecisions', () => {
    assert.equal(plain(H.collectOptionsFromAccessors({ keepLocalPaths: () => [] })).pathDecisions, undefined);
    assert.equal(plain(H.collectOptionsFromAccessors({ keepLocalPaths: () => null })).pathDecisions, undefined);
  });

  it('buildStepRow: a file already in manifest.keepLocal (prior Retry) does not appear in keepLocalControls', () => {
    // After a keep-local Retry, the file moves from commit to keepLocal on the
    // server. keepLocalControlsFor reads only manifest.commit, so the file does
    // not reappear as a toggleable control on the next done-row render.
    const row = plain(H.buildStepRow(doneRow('session-files', {
      commit: ['other.md'],
      keepLocal: ['already-kept.md'],
      protected: [], alreadyUpstream: [], unresolved: []
    }), {}));
    assert.deepEqual(row.keepLocalControls, ['other.md'],
      'only manifest.commit files appear — already-kept.md is in keepLocal, not commit');
    assert.ok(!row.keepLocalControls.includes('already-kept.md'),
      'a file already kept local on a prior Retry is absent from keepLocalControls');
  });

  it('buildStepRow: keepLocalControls lists manifest.commit files for a needs-operator session-files row', () => {
    // A461-R3: when reviewSessionFiles triggers a needs-operator pause, the row must
    // carry the same keepLocalControls as a done row so the settled drawer renders checkboxes.
    const row = plain(H.buildStepRow({
      id: 'session-files', kind: 'session-files', status: 'needs-operator',
      output: { manifest: { commit: ['owned.md', 'other.md'], keepLocal: [], protected: [], alreadyUpstream: [], unresolved: [] } },
      blockers: ['2 session files ready to commit — mark any to keep local, then Retry']
    }, {}));
    assert.deepEqual(row.keepLocalControls, ['owned.md', 'other.md'],
      'needs-operator row carries keepLocalControls so the settled drawer renders keep-local checkboxes');
  });

  it('collectOptionsFromAccessors: reviewSessionFiles:true sets options.reviewSessionFiles', () => {
    const opts = plain(H.collectOptionsFromAccessors({ reviewSessionFiles: () => true }));
    assert.equal(opts.reviewSessionFiles, true);
  });

  it('collectOptionsFromAccessors: reviewSessionFiles:false / absent does not set the option', () => {
    assert.equal(plain(H.collectOptionsFromAccessors({ reviewSessionFiles: () => false })).reviewSessionFiles, undefined);
    assert.equal(plain(H.collectOptionsFromAccessors({})).reviewSessionFiles, undefined);
  });
});

describe('wrap-drawer helpers — automated wrap (#3282)', () => {
  const H = loadHelpers();

  it('collectOptionsFromAccessors sends auto only as the literal true', () => {
    assert.equal(plain(H.collectOptionsFromAccessors({ auto: () => true })).auto, true);
    for (const v of [false, 'true', 1, null, undefined]) {
      assert.ok(!('auto' in plain(H.collectOptionsFromAccessors({ auto: () => v }))), `${String(v)} sends no auto key`);
    }
    assert.ok(!('auto' in plain(H.collectOptionsFromAccessors({}))), 'no accessor, no key');
  });

  it('collectOptionsFromAccessors keeps every other choice beside auto', () => {
    const opts = plain(H.collectOptionsFromAccessors({
      auto: () => true,
      keepSessionRunning: () => false,
      pathDecisions: () => ({ 'a.md': 'leave' }),
      pathDecisionBasis: () => ({ 'a.md': 'upstream-owns' })
    }));
    assert.deepEqual(opts, {
      auto: true, keepSessionRunning: false,
      pathDecisions: { 'a.md': 'leave' }, pathDecisionBasis: { 'a.md': 'upstream-owns' }
    });
  });

  const PATHS = [
    { path: 'plain.md', secret: false, upstreamVerdict: 'none', recommendation: null },
    { path: 'rec-include.md', secret: false, upstreamVerdict: 'none', recommendation: 'include' },
    { path: 'secret.env', secret: true, upstreamVerdict: 'none', recommendation: 'leave' },
    { path: 'owned-upstream.md', secret: false, upstreamVerdict: 'upstream-owns', recommendation: null },
    { path: 'unverified.md', secret: false, upstreamVerdict: 'unverified', recommendation: null },
    { path: 'rec-leave.md', secret: false, upstreamVerdict: 'none', recommendation: 'leave' },
    { path: 'answered.md', secret: false, upstreamVerdict: 'none', recommendation: null },
    { path: 'disabled.md', secret: false, upstreamVerdict: 'none', recommendation: null }
  ];

  it('Include all never reaches a secret, upstream-flagged, keep-local-recommended, answered or unavailable file', () => {
    const plan = plain(H.bulkPathDecisions(PATHS, { 'answered.md': 'leave' }, 'include', ['disabled.md']));
    assert.deepEqual(plan.fill, { 'plain.md': 'include', 'rec-include.md': 'include' });
    assert.deepEqual(plan.kept, ['answered.md'], 'a manual answer is kept, not overwritten');
    assert.deepEqual(plan.refused, [
      { path: 'secret.env', reason: 'secret' },
      { path: 'owned-upstream.md', reason: 'upstream' },
      { path: 'unverified.md', reason: 'upstream' },
      { path: 'rec-leave.md', reason: 'recommended-leave' },
      { path: 'disabled.md', reason: 'unavailable' }
    ]);
  });

  it('Leave all reaches every eligible unanswered file, a secret match included', () => {
    const plan = plain(H.bulkPathDecisions(PATHS, { 'answered.md': 'include' }, 'leave', ['disabled.md']));
    assert.deepEqual(Object.keys(plan.fill).sort(), [
      'owned-upstream.md', 'plain.md', 'rec-include.md', 'rec-leave.md', 'secret.env', 'unverified.md'
    ]);
    assert.ok(Object.values(plan.fill).every((v) => v === 'leave'));
    assert.deepEqual(plan.kept, ['answered.md'], 'an Include the operator chose stays an Include');
    assert.deepEqual(plan.refused, [{ path: 'disabled.md', reason: 'unavailable' }]);
  });

  it('an empty, fully answered or malformed list fills nothing', () => {
    assert.deepEqual(plain(H.bulkPathDecisions([], {}, 'include')), { fill: {}, kept: [], refused: [] });
    assert.deepEqual(plain(H.bulkPathDecisions(null, null, 'leave')), { fill: {}, kept: [], refused: [] });
    assert.deepEqual(plain(H.bulkPathDecisions(PATHS.slice(0, 1), { 'plain.md': 'include' }, 'leave')).fill, {});
    assert.deepEqual(plain(H.bulkPathDecisions(PATHS, {}, 'commit')).fill, {}, 'an unknown action does nothing');
    assert.deepEqual(plain(H.bulkPathDecisions([{ path: '' }, null, { secret: true }], {}, 'leave')).fill, {});
  });

  it('the summary names every file it would not answer, and why', () => {
    const plan = H.bulkPathDecisions(PATHS, { 'answered.md': 'leave' }, 'include', ['disabled.md']);
    const text = H.bulkPathDecisionSummary(plan, 'include');
    assert.match(text, /^Set 2 files to Include\./);
    assert.match(text, /secret\.env \(matched a credential rule\)/);
    assert.match(text, /owned-upstream\.md, unverified\.md \(upstream has its own version or could not be checked\)/);
    assert.match(text, /rec-leave\.md \(the wrap recommends keeping local\)/);
    assert.match(text, /disabled\.md \(cannot be changed right now\)/);
    assert.match(text, /Kept your answer for 1 file\./);
    assert.equal(H.bulkPathDecisionSummary({ fill: {}, kept: [], refused: [] }, 'leave'), 'No file was set to Leave.');
  });
});
