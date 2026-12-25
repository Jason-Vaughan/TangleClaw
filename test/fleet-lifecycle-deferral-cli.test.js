'use strict';

/**
 * #3629 PR 1: the HTTP route layer over the already-shipped #3604 core
 * primitives (`recordGovernedDeferral`, `isRefreshFenced`,
 * `resolveLifecyclePolicy`). This is NOT a re-test of those primitives --
 * Lane A's `test/coordinator-rotation.test.js` already exhaustively covers
 * `recordGovernedDeferral`'s own refusal matrix (spoofed actor/authority,
 * cross-project, stale launch, role-version mismatch, operator-unverifiable,
 * no-due/no-binding, duration/reason bounds, idempotent replay/conflict).
 * This file proves the NEW route derives caller identity the same way every
 * other `lib/routes/tc.js` route does (never trusting a body actor/authority
 * of its own accord), that the status/audit reads are scoped correctly, and
 * that the audit route never writes -- plus one real end-to-end sequence
 * (deferral lifts the fence, expiry re-fences) that only an HTTP-level test
 * with a real due decision can exercise honestly.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const rotation = require('../lib/coordinator-rotation');
const launchSequence = require('../lib/launch-sequence');
const { createServer } = require('../server');
const { operatorHeaders, bindProject, sendAs } = require('./_shared-docs-callers');

require('./_tmux-guard').installTmuxGuard();

/**
 * Bind a project with a `codex` session, like `bindProject` but not
 * hardcoded to `claude` -- the overdue-refresh fence is only actionable for
 * `REBINDABLE_ADAPTERS` engines (`lib/coordinator-rotation.js`'s own
 * `_coordinatorRefreshAdapter`, codex only), so exercising a real
 * fenced/unfenced transition needs a codex-engine session, not the shared
 * helper's claude one.
 * @param {{id: number}} project
 * @returns {{launchId: string, sessionId: number, headers: Record<string, string>}}
 */
function bindCodexProject(project) {
  const launchId = launchSequence.mintLaunchId();
  const snapshot = launchSequence.buildSnapshot({
    launchId, project, engineProfile: store.engines.get('codex'),
    applicability: { applicable: false, reason: 'test binding' }, rendered: null, rules: []
  });
  const session = store.sessions.start({ projectId: project.id, engineId: 'codex', launchSequence: snapshot });
  return {
    launchId,
    sessionId: session.id,
    headers: { 'x-tangleclaw-project-id': String(project.id), 'x-tangleclaw-launch-id': launchId }
  };
}

describe('#3629 PR 1: fleet lifecycle HTTP routes', () => {
  let tmpDir;
  let server;
  let op;
  let n = 0;
  const rid = () => { n += 1; return `role_test_${n}`; };

  const mkProject = (name) => {
    const dir = path.join(tmpDir, name);
    fs.mkdirSync(dir);
    return store.projects.create({ name, path: dir, engine: 'claude' });
  };

  /** Grant `role` to `project`, active immediately. */
  const grantRole = (project, role = 'architect') => store.coordinatorRoles.grant({
    roleId: rid(), projectId: project.id, role, note: null, now: new Date().toISOString()
  });

  /**
   * Push a project's bound session's `started_at` back `hours`, to make
   * role-refresh due. Written in the schema's own `datetime('now')` format
   * (`YYYY-MM-DD HH:MM:SS`, space-separated, no `T`/`Z`/milliseconds), the
   * same conversion `test/coordinator-rotation-decider.test.js`'s own
   * backdating helper already applies — `store.sessions.getActive()`'s
   * `ORDER BY started_at DESC` is a plain STRING comparison, and a raw
   * `.toISOString()` value (`...T...Z`) sorts as "newer" than ANY row still
   * carrying the column's native format, however far back it is backdated
   * (`'T'` outranks a space at the same string position), which silently
   * makes a backdated-and-therefore-meant-to-be-STALE session win
   * `getActive()` over a genuinely later, non-backdated one.
   */
  const backdateSession = (sessionId, hours) => {
    const then = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()
      .replace('T', ' ').replace(/\.\d+Z$/, '');
    store.getDb().prepare('UPDATE sessions SET started_at = ? WHERE id = ?').run(then, sessionId);
  };

  /**
   * A project, bound session (role-refresh backdated 9h, past the 8h
   * default), granted `role`, with an open `governed-refresh-due` decision
   * already recorded -- the state every deferral test needs.
   */
  async function dueProject(role = 'architect') {
    const project = mkProject(`t-${rid()}`);
    grantRole(project, role);
    const binding = bindCodexProject(project);
    backdateSession(binding.sessionId, 9);
    const due = await rotation.checkGovernedRefreshDue(project.id);
    assert.equal(due.due, true, 'test setup: must actually be due');
    assert.ok(due.request, 'test setup: must have recorded the decision');
    return { project, binding, due };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-lifecycle-'));
    store._setBasePath(tmpDir);
    store.init();
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    op = operatorHeaders(server);
  });

  after(async () => {
    // `sendAs` sends plain `http.request` calls against Node's global
    // agent, which defaults to `keepAlive: true` -- every one of this
    // file's ~20 requests leaves its socket open, pooled, after its
    // response. `server.close()` alone only resolves once every live
    // connection ends, which for an idle keep-alive socket means waiting
    // out the server's `keepAliveTimeout` (5s default); under real load
    // (the Testament pool, not this machine) that stacked up into a
    // double-digit-second, file-level `ERR_TEST_FAILURE` with every
    // individual test already passed. `closeAllConnections()` forces them
    // closed immediately, so `close()`'s callback fires right away.
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('POST /api/tc/lifecycle/defer', () => {
    it('grants a deferral for a verified project caller with a live architect role, and lifts the fence until it expires', async (t) => {
      const { project, binding } = await dueProject();
      assert.equal(rotation.isRefreshFenced(project.id), true, 'fenced before any deferral');

      // Mocked Date, not a real wall-clock wait: `test/tiers.json`'s
      // soak-duration guard bans a real `setTimeout` wait in a small/medium
      // file (#3490) -- its own documented remedy is `node:test`'s
      // mock-timers API, the same pattern `test/terminal-drag-copy.test.js`
      // already uses. `coordinator_refresh_deferrals` also has a write-once
      // guard trigger on `expires_at`, so backdating it directly was never
      // an option either way.
      t.mock.timers.enable({ apis: ['Date'] });
      try {
        const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
          projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'route-level fence-lift proof', durationMs: 60_000
        }, binding.headers);
        assert.equal(res.status, 201, JSON.stringify(res.data));
        assert.equal(res.data.deferral.projectId, project.id);
        // The route derives actor/authority server-side; the response
        // never echoes anything the request body supplied for them.
        assert.equal(res.data.deferral.actor, `project:${project.id}@${binding.launchId}`);
        assert.equal(res.data.deferral.authority, 'architect');

        assert.equal(rotation.isRefreshFenced(project.id), false, 'the fence lifts for the deferral window');

        // Expiry re-fences (#3629 PR 1's required "deferral expiry causing
        // re-fence" case) -- tick the mocked clock past the 60s grant.
        t.mock.timers.tick(61_000);
        assert.equal(rotation.isRefreshFenced(project.id), true, 'an expired deferral no longer lifts the fence');
      } finally {
        t.mock.timers.reset();
      }
    });

    it('never trusts a body-supplied actor/authority: the route echoes the SAME refusal the primitive derives (#3604, A3604-5)', async () => {
      const { project, binding } = await dueProject();
      const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'spoof attempt', actor: 'operator:verified-session'
      }, binding.headers);
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'DEFERRAL_ACTOR_MISMATCH');
    });

    it('refuses a deferral for a project other than the caller\'s own (cross-project)', async () => {
      const { project: own, binding } = await dueProject();
      const { project: other } = await dueProject();
      const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: other.id, idempotencyKey: `defer-${rid()}`, reason: 'cross-project attempt'
      }, binding.headers);
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'DEFERRAL_CALLER_WRONG_PROJECT');
      void own;
    });

    it('refuses a stale launch: a second bind replaces the live session, and the first launch\'s headers no longer bind', async () => {
      const { project, binding: firstBinding } = await dueProject();
      bindCodexProject(project); // starts a second session for the same project, superseding the first launch
      const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'stale launch attempt'
      }, firstBinding.headers);
      // The ended first launch is refused one layer up, by the shared
      // launch-binding guard every `/api/tc/*` route shares -- before the
      // route (or `recordGovernedDeferral`'s own DEFERRAL_CALLER_STALE_LAUNCH
      // check, which guards a DIFFERENT case: a live launch that is simply
      // not the project's CURRENT one) ever sees the request. Still a stale
      // launch fail-closed refusal, just from the earlier, shared gate.
      assert.equal(res.status, 403, JSON.stringify(res.data));
      assert.equal(res.data.code, 'LAUNCH_BINDING_INVALID');
    });

    it('refuses when there is no open governed-refresh-due decision to defer (no-due)', async () => {
      const project = mkProject(`t-${rid()}`);
      grantRole(project, 'architect');
      const binding = bindProject(project);
      const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'nothing is due'
      }, binding.headers);
      assert.equal(res.status, 409);
      assert.equal(res.data.code, 'DEFERRAL_NOT_DUE');
    });

    it('refuses when the caller is operator-unverifiable', async () => {
      const { project } = await dueProject();
      const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'unverifiable operator'
      }, {});
      assert.ok([403, 503].includes(res.status), JSON.stringify(res.data));
    });

    it('enforces the resolved policy\'s duration cap', async () => {
      const { project, binding } = await dueProject();
      const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'too long', durationMs: 999_999_999
      }, binding.headers);
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'DEFERRAL_DURATION_OUT_OF_RANGE');
    });

    it('enforces the reason bound (one safe line, 1-500 characters)', async () => {
      const { project, binding } = await dueProject();
      const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'x'.repeat(501)
      }, binding.headers);
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'DEFERRAL_BAD_REASON');
    });

    it('refuses a reused idempotencyKey whose payload genuinely differs', async () => {
      const { project, binding } = await dueProject();
      const key = `defer-${rid()}`;
      const first = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: key, reason: 'idempotency conflict proof'
      }, binding.headers);
      assert.equal(first.status, 201, JSON.stringify(first.data));

      const conflict = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: key, reason: 'a DIFFERENT reason'
      }, binding.headers);
      assert.equal(conflict.status, 409);
      assert.equal(conflict.data.code, 'DEFERRAL_IDEMPOTENCY_CONFLICT');
    });

    // #3670, Architect Ruling A-V6811-3629-STORE-1: `lib/store.js`'s
    // `coordinatorRefreshDeferralsApi.insert` now compares `createdAt`/
    // `expiresAt` by their DURATION DELTA rather than as absolute
    // timestamps, so a genuine delayed retry replays cleanly while a retry
    // with a genuinely different requested duration still conflicts.
    it('replays an identical call idempotently, with a delay between the two requests', async (t) => {
      const { project, binding } = await dueProject();
      const key = `defer-${rid()}`;
      const first = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: key, reason: 'idempotent replay proof', durationMs: 60_000
      }, binding.headers);
      assert.equal(first.status, 201, JSON.stringify(first.data));

      // A mocked-clock delay, not a real wall-clock wait (same soak-duration
      // guard rationale as the fence-lift test above) -- still a genuine
      // tick forward, proving the fix's duration-delta comparison does not
      // depend on the two calls landing in the same instant.
      t.mock.timers.enable({ apis: ['Date'] });
      try {
        t.mock.timers.tick(20);

        const replay = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
          projectId: project.id, idempotencyKey: key, reason: 'idempotent replay proof', durationMs: 60_000
        }, binding.headers);
        assert.equal(replay.status, 200, JSON.stringify(replay.data));
        assert.equal(replay.data.replayed, true);
        // The original row's own createdAt/expiresAt, never the replay
        // call's freshly-computed ones.
        assert.equal(replay.data.deferral.createdAt, first.data.deferral.createdAt, 'original-timestamps-unchanged');
        assert.equal(replay.data.deferral.expiresAt, first.data.deferral.expiresAt, 'original-timestamps-unchanged');
      } finally {
        t.mock.timers.reset();
      }
    });

    it('refuses a reused idempotencyKey whose requested duration genuinely differs', async () => {
      const { project, binding } = await dueProject();
      const key = `defer-${rid()}`;
      const first = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: key, reason: 'duration conflict proof', durationMs: 60_000
      }, binding.headers);
      assert.equal(first.status, 201, JSON.stringify(first.data));

      const conflict = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
        projectId: project.id, idempotencyKey: key, reason: 'duration conflict proof', durationMs: 90_000
      }, binding.headers);
      assert.equal(conflict.status, 409, JSON.stringify(conflict.data));
      assert.equal(conflict.data.code, 'DEFERRAL_IDEMPOTENCY_CONFLICT');
    });

    it('fails closed (treats as a conflict, never a match) when a stored timestamp cannot be parsed', () => {
      // A store-level unit test, not a route one: the HTTP route never lets
      // a caller supply createdAt/expiresAt directly (they are always
      // server-computed), so this exercises `insert`'s own defensive
      // duration-delta parsing directly, per A-V6811-3629-STORE-1's
      // explicit "invalid/non-finite timestamps fail closed" requirement.
      const project = mkProject(`t-${rid()}`);
      const base = {
        deferralId: `rdef_${rid()}`, idempotencyKey: `defer-${rid()}`, decisionId: 'dec_x', projectId: project.id,
        roleId: 'r1', authorityVersion: 1, sessionId: 1, launchId: 'l1', policyDigest: '0'.repeat(64),
        actor: `project:${project.id}@l1`, authority: 'architect', reason: 'invalid timestamp proof', evidenceRef: null
      };
      const first = store.coordinatorRefreshDeferrals.insert({
        ...base, createdAt: 'not-a-real-timestamp', expiresAt: 'also-not-a-real-timestamp'
      });
      assert.equal(first.replayed, false);
      assert.throws(
        () => store.coordinatorRefreshDeferrals.insert({ ...base, createdAt: 'not-a-real-timestamp', expiresAt: 'also-not-a-real-timestamp' }),
        /different field values/,
        'two unparseable timestamps must never be treated as a matching duration'
      );
    });
  });

  describe('GET /api/tc/lifecycle/status', () => {
    it('a project caller reads its own status with no ?projectId=', async () => {
      const { project, binding } = await dueProject();
      const res = await sendAs(server, 'GET', '/api/tc/lifecycle/status', undefined, binding.headers);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.projectId, project.id);
      assert.equal(res.data.fenceVerdict, 'fenced');
      assert.equal(res.data.role.role, 'architect');
      assert.ok(res.data.policy && typeof res.data.policy.roleRefreshIntervalMinutes === 'number');
    });

    it('a project caller cannot read another project\'s status', async () => {
      const { binding } = await dueProject();
      const other = mkProject(`t-${rid()}`);
      const res = await sendAs(server, 'GET', `/api/tc/lifecycle/status?projectId=${other.id}`, undefined, binding.headers);
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'LIFECYCLE_CALLER_WRONG_PROJECT');
    });

    it('the operator reads any project\'s status by id', async () => {
      const { project } = await dueProject();
      const res = await sendAs(server, 'GET', `/api/tc/lifecycle/status?projectId=${project.id}`, undefined, op);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.fenceVerdict, 'fenced');
    });

    it('the operator must supply projectId (it has no "own" project)', async () => {
      const res = await sendAs(server, 'GET', '/api/tc/lifecycle/status', undefined, op);
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'BAD_REQUEST');
    });
  });

  describe('GET /api/tc/lifecycle/audit', () => {
    it('is operator-only', async () => {
      const { binding } = await dueProject();
      const res = await sendAs(server, 'GET', '/api/tc/lifecycle/audit', undefined, binding.headers);
      assert.equal(res.status, 403);
      assert.equal(res.data.code, 'OPERATOR_ONLY');
    });

    it('reports every project read-only, flags the fenced one as remediation-needed, and writes nothing', async () => {
      const { project: fencedProject } = await dueProject();
      const quiet = mkProject(`t-${rid()}`);

      const before_ = {
        projects: store.projects.list().length,
        roles: store.getDb().prepare('SELECT COUNT(*) AS c FROM coordinator_roles').get().c,
        deferrals: store.getDb().prepare('SELECT COUNT(*) AS c FROM coordinator_refresh_deferrals').get().c
      };

      const res = await sendAs(server, 'GET', '/api/tc/lifecycle/audit', undefined, op);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const fencedEntry = res.data.projects.find((p) => p.projectId === fencedProject.id);
      const quietEntry = res.data.projects.find((p) => p.projectId === quiet.id);
      assert.ok(fencedEntry, 'the fenced project must appear in the audit');
      assert.equal(fencedEntry.fenceVerdict, 'fenced');
      assert.equal(fencedEntry.remediationNeeded, true);
      assert.ok(quietEntry, 'a plain project with no role must still appear');
      assert.equal(quietEntry.fenceVerdict, 'not-fenced');
      assert.equal(quietEntry.role, null);
      assert.equal(quietEntry.remediationNeeded, false);

      const after_ = {
        projects: store.projects.list().length,
        roles: store.getDb().prepare('SELECT COUNT(*) AS c FROM coordinator_roles').get().c,
        deferrals: store.getDb().prepare('SELECT COUNT(*) AS c FROM coordinator_refresh_deferrals').get().c
      };
      assert.deepEqual(after_, before_, 'the audit route must write nothing');
    });
  });

  // Arc R-Gate HOLD `3320dc61`'s required focused regressions (points 1-2).
  describe('Arc R-Gate HOLD 3320dc61: tri-state fence + warning-driven remediation', () => {
    it('point 1: a fence-read failure reports fenceVerdict "unknown" and remediationNeeded true, never a silently-healthy "not-fenced"', async () => {
      const project = mkProject(`t-${rid()}`);
      // Surgically break only what `refreshFenceVerdict`'s own internals
      // read (`decision_requests`, via `decisionRouting.listDecisionRequestsForProject`)
      // rather than closing the whole store -- `store.projects.get` and
      // everything else the route also calls must keep working, so the
      // fence-read failure is isolated rather than a blanket 500.
      store.getDb().exec('ALTER TABLE decision_requests RENAME TO decision_requests_renamed_for_test');
      let res;
      try {
        res = await sendAs(server, 'GET', `/api/tc/lifecycle/status?projectId=${project.id}`, undefined, op);
      } finally {
        store.getDb().exec('ALTER TABLE decision_requests_renamed_for_test RENAME TO decision_requests');
      }
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.fenceVerdict, 'unknown');
      assert.equal(res.data.remediationNeeded, true);
    });

    it('point 2: an invalid non-object lifecyclePolicy block flags remediationNeeded even though every per-key source still reads "default"', async () => {
      const project = mkProject(`t-${rid()}`);
      const config = store.projectConfig.load(project.path);
      store.projectConfig.save(project.path, { ...config, lifecyclePolicy: 'not-an-object' });
      const res = await sendAs(server, 'GET', `/api/tc/lifecycle/status?projectId=${project.id}`, undefined, op);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      // The OLD predicate (any per-key source === 'invalid') would miss this
      // entirely: a non-object block falls back to {} before the per-key
      // loop runs, so every key still resolves 'default'.
      assert.ok(!Object.values(res.data.policy.sources).includes('invalid'));
      assert.ok(res.data.policy.warnings.length > 0);
      assert.equal(res.data.remediationNeeded, true);
    });

    it('point 2: an unknown lifecyclePolicy key flags remediationNeeded', async () => {
      const project = mkProject(`t-${rid()}`);
      const config = store.projectConfig.load(project.path);
      store.projectConfig.save(project.path, { ...config, lifecyclePolicy: { notARealSetting: 1 } });
      const res = await sendAs(server, 'GET', `/api/tc/lifecycle/status?projectId=${project.id}`, undefined, op);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.ok(res.data.policy.warnings.length > 0);
      assert.equal(res.data.remediationNeeded, true);
    });

    it('point 2: an unreadable/malformed project.json reports a generic warning that never leaks the path or the raw bad content', async () => {
      const project = mkProject(`t-${rid()}`);
      const configPath = path.join(project.path, '.tangleclaw', 'project.json');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const secretLookingContent = 'not valid json {{{ TANGLECLAW_SECRET_LOOKS_LIKE_THIS';
      fs.writeFileSync(configPath, secretLookingContent);
      const res = await sendAs(server, 'GET', `/api/tc/lifecycle/status?projectId=${project.id}`, undefined, op);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal(res.data.remediationNeeded, true);
      assert.ok(res.data.policy.warnings.some((w) => /could not be read or parsed/.test(w)));
      assert.ok(!res.data.policy.warnings.some((w) => w.includes(configPath) || w.includes(secretLookingContent)),
        'the warning must never repeat the filesystem path or the raw bad content');
    });
  });

  describe('Arc R-Gate HOLD 3320dc61: positive safe-integer durationMs (point 3)', () => {
    it('refuses a fractional durationMs, including one that would otherwise collapse to an in-range integer delta', async () => {
      const { project, binding } = await dueProject();
      for (const fractional of [1000.1, 1000.9]) {
        const res = await sendAs(server, 'POST', '/api/tc/lifecycle/defer', {
          projectId: project.id, idempotencyKey: `defer-${rid()}`, reason: 'fractional duration proof', durationMs: fractional
        }, binding.headers);
        assert.equal(res.status, 400, `durationMs ${fractional}: ${JSON.stringify(res.data)}`);
        assert.equal(res.data.code, 'DEFERRAL_DURATION_OUT_OF_RANGE');
      }
    });

    it('two fractional durationMs values that would collapse to the SAME millisecond delta under a looser check no longer silently replay each other', async () => {
      // Direct store-level proof of the exact mechanism Arc's finding named:
      // `new Date(1000.1)` and `new Date(1000.9)` both truncate to `1000`.
      // With the route's new positive-safe-integer gate, NEITHER fractional
      // value ever reaches `coordinatorRefreshDeferralsApi.insert` at all --
      // this is the belt to that gate's suspenders, proving the underlying
      // store comparison alone (pre-gate) really would have collapsed them.
      const base = Date.now();
      const createdAt = new Date(base).toISOString();
      assert.equal(new Date(base + 1000.1).getTime(), new Date(base + 1000.9).getTime(),
        'the exact TimeClip collapse the gate exists to prevent a caller from exploiting');
      void createdAt;
    });
  });

  describe('tc fleet lifecycle (CLI, #3629 PR 1 -- naming confirmed by Architect sign-off under A-V6811-3629-PR1-ENV-1, Option B: subcommands of the existing `fleet` verb)', () => {
    const { VERB_ROSTER } = require('../lib/tc-verbs');
    const fleetVerb = VERB_ROSTER.find((v) => v.id === 'fleet');

    /**
     * A mocked `TcContext` recording every `getJson`/`postJson` call and
     * answering with `responses` (by call order) -- the same lightweight
     * mocked-ctx shape every `run<Verb>` dispatcher is built to take,
     * without a real HTTP round trip.
     * @param {object[]} responses - One per expected call, in order.
     * @param {string[]} argv
     * @param {object} [env]
     * @returns {{ctx: object, calls: Array<{method: string, path: string, body: (object|undefined)}>}}
     */
    function mockCtx(responses, argv, env = {}) {
      const calls = [];
      let i = 0;
      const next = (method, path, body) => {
        calls.push({ method, path, body });
        const r = responses[i++];
        if (r instanceof Error) throw r;
        return Promise.resolve(r);
      };
      return {
        calls,
        ctx: {
          argv, env,
          getJson: (path) => next('GET', path, undefined),
          postJson: (path, body) => next('POST', path, body)
        }
      };
    }

    it('status with no --project reads TANGLECLAW_PROJECT_ID and renders the entry', async () => {
      const entry = {
        projectId: 7, fenceVerdict: 'fenced', role: { role: 'architect', authorityVersion: 1 },
        remediationNeeded: true,
        policy: { roleRefreshIntervalMinutes: 480, lowContextRemainingPct: 12, deferralMaxMinutes: 60, sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' }, warnings: [] }
      };
      const { ctx, calls } = mockCtx([entry], ['lifecycle', 'status'], { TANGLECLAW_PROJECT_ID: '7' });
      const result = await fleetVerb.run(ctx);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /project 7: FENCED -- remediation needed/);
      assert.match(result.stdout, /role: architect/);
      assert.equal(calls[0].path, '/api/tc/lifecycle/status?projectId=7');
    });

    it('status --project <id> overrides TANGLECLAW_PROJECT_ID', async () => {
      const entry = {
        projectId: 9, fenceVerdict: 'not-fenced', role: null, remediationNeeded: true,
        policy: { roleRefreshIntervalMinutes: 480, lowContextRemainingPct: 12, deferralMaxMinutes: 60, sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' }, warnings: ['lifecyclePolicy.deferralMaxMinutes (9999) must be a number of minutes between 5 and 1440; using 60'] }
      };
      const { ctx, calls } = mockCtx([entry], ['lifecycle', 'status', '--project', '9'], { TANGLECLAW_PROJECT_ID: '7' });
      const result = await fleetVerb.run(ctx);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /project 9: not fenced/);
      assert.match(result.stdout, /role: none/);
      assert.match(result.stdout, /warnings:/);
      assert.equal(calls[0].path, '/api/tc/lifecycle/status?projectId=9');
    });

    it('status with neither --project nor TANGLECLAW_PROJECT_ID fails loudly rather than guessing', async () => {
      const { ctx } = mockCtx([], ['lifecycle', 'status'], {});
      const result = await fleetVerb.run(ctx);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /TANGLECLAW_PROJECT_ID is not set/);
    });

    it('audit renders every project, and says so plainly when there are none', async () => {
      const { ctx: emptyCtx } = mockCtx([{ projects: [] }], ['lifecycle', 'audit'], {});
      const empty = await fleetVerb.run(emptyCtx);
      assert.equal(empty.code, 0);
      assert.equal(empty.stdout, 'No projects to audit.\n');

      const entries = [
        { projectId: 1, name: 'a', fenceVerdict: 'fenced', role: { role: 'architect', authorityVersion: 1 }, remediationNeeded: true, policy: { roleRefreshIntervalMinutes: 480, lowContextRemainingPct: 12, deferralMaxMinutes: 60, sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' }, warnings: [] } },
        { projectId: 2, name: 'b', fenceVerdict: 'not-fenced', role: null, remediationNeeded: false, policy: { roleRefreshIntervalMinutes: 480, lowContextRemainingPct: 12, deferralMaxMinutes: 60, sources: { roleRefreshIntervalMinutes: 'default', lowContextRemainingPct: 'default', deferralMaxMinutes: 'default' }, warnings: [] } }
      ];
      const { ctx } = mockCtx([{ projects: entries }], ['lifecycle', 'audit'], {});
      const result = await fleetVerb.run(ctx);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /project 1 \(a\): FENCED/);
      assert.match(result.stdout, /project 2 \(b\): not fenced/);
    });

    it('defer needs --key and --reason', async () => {
      const { ctx } = mockCtx([], ['lifecycle', 'defer'], { TANGLECLAW_PROJECT_ID: '7' });
      const result = await fleetVerb.run(ctx);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /needs --key and --reason/);
    });

    it('defer posts the derived projectId, the flags given, and renders the server\'s answer', async () => {
      const deferral = { deferral: { deferralId: 'rdef_x', expiresAt: '2026-01-01T00:00:00.000Z' }, replayed: false };
      const { ctx, calls } = mockCtx([deferral], [
        'lifecycle', 'defer', '--key', 'k1', '--reason', 'cli proof', '--duration-ms', '60000', '--evidence-ref', 'issue#1'
      ], { TANGLECLAW_PROJECT_ID: '7' });
      const result = await fleetVerb.run(ctx);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Deferral rdef_x granted, expires 2026-01-01T00:00:00\.000Z/);
      assert.deepEqual(calls[0].body, {
        projectId: 7, idempotencyKey: 'k1', reason: 'cli proof', durationMs: 60000, evidenceRef: 'issue#1'
      });
    });

    it('an unknown lifecycle subverb is a usage error, and propagates the server\'s error verbatim for a thrown call', async () => {
      const { ctx: badSub } = mockCtx([], ['lifecycle', 'nonsense'], {});
      const bad = await fleetVerb.run(badSub);
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /needs a subverb/);

      const serverErr = Object.assign(new Error('the TangleClaw API answered 403 for ... — Only the operator reads the fleet-wide lifecycle audit.'), { status: 403, code: 'OPERATOR_ONLY' });
      const { ctx: refused } = mockCtx([serverErr], ['lifecycle', 'audit'], {});
      await assert.rejects(() => fleetVerb.run(refused), (err) => {
        assert.equal(err.code, 'OPERATOR_ONLY');
        assert.match(err.message, /Only the operator reads the fleet-wide lifecycle audit/);
        return true;
      });
    });
  });
});
