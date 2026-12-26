'use strict';

/*
 * #583 — HTTP-level tests for the wrap-run single-flight + reattach
 * surface: `POST /wrap` answering 409 WRAP_IN_PROGRESS while a pipeline
 * runs, `GET /wrap/status` exposing the running/finished run, and
 * `POST /api/server/restart` refusing to kill a mid-flight wrap unless
 * forced. Mirrors the api-sessions.test.js harness (real server on an
 * ephemeral port, isolated temp store, wrap-pipeline module stubbed).
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { createServer } = require('../server');
const wrapPipelineMod = require('../lib/wrap-pipeline');
const wrapRunRegistry = require('../lib/wrap-run-registry');
const serverInfo = require('../lib/server-info');
const { operatorHeaders } = require('./_shared-docs-callers');

/**
 * Make an HTTP request to the test server.
 * @param {http.Server} server
 * @param {string} method
 * @param {string} urlPath
 * @param {object} [body]
 * @param {Record<string, string>} [callerHeaders] - Who is asking
 * @returns {Promise<{ status: number, body: object }>}
 */
function request(server, method, urlPath, body, callerHeaders = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const bodyStr = body != null ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json', ...callerHeaders };
    if (bodyStr != null) headers['Content-Length'] = Buffer.byteLength(bodyStr);
    const req = http.request(
      { hostname: '127.0.0.1', port: addr.port, path: urlPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = raw;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr != null) req.write(bodyStr);
    req.end();
  });
}

/**
 * A request from the operator's dashboard: the wrap drawer starts a wrap, and
 * the restart control is the dashboard's.
 * @param {http.Server} server
 * @param {string} method
 * @param {string} urlPath
 * @param {object} [body]
 * @returns {Promise<{ status: number, body: object }>}
 */
function operatorRequest(server, method, urlPath, body) {
  return request(server, method, urlPath, body, operatorHeaders(server));
}

describe('api wrap-run status + single-flight (#583)', () => {
  let tmpDir;
  let server;
  let projectId;
  const realRunPipeline = wrapPipelineMod.runWrapPipeline;

  const EMPTY_PIPELINE_RESULT = Object.freeze({
    ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null
  });

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-wrap-'));
    store._setBasePath(tmpDir);
    store.init();

    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);

    const projDir = path.join(projectsDir, 'wrap-run-test');
    fs.mkdirSync(projDir, { recursive: true });
    const project = store.projects.create({
      name: 'wrap-run-test',
      path: projDir,
      engine: 'claude'
    });
    projectId = project.id;
    // The server-side pipeline (the path #583 guards) is the only wrap
    // route — the legacy NL-prompt path and its wrapV2 gate are retired.

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    wrapPipelineMod.runWrapPipeline = realRunPipeline;
    wrapRunRegistry._resetForTests();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    wrapRunRegistry._resetForTests();
    wrapPipelineMod.runWrapPipeline = realRunPipeline;
    const active = store.sessions.getActive(projectId);
    if (active) store.sessions.kill(active.id, 'test cleanup');
  });

  describe('GET /api/sessions/:project/wrap/status', () => {
    it('reports no run for a project that never wrapped (post-restart truth)', async () => {
      const res = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, {
        project: 'wrap-run-test',
        runId: null,
        running: false,
        // An absent run is not a wedged one — `false`, never omitted.
        stale: false,
        sessionId: null,
        startedAt: null,
        currentStepId: null,
        currentStepStartedAt: null,
        finishedAt: null,
        result: null,
        options: null,
        // #1708 / #1707 — no run, so no planned outcome and nothing to cancel.
        sessionOutcomePlanned: null,
        keepSource: null,
        cancellable: false,
        cancelRequested: false,
        // #1816 — a project that never wrapped has no checkpoint to recover
        // either: never interrupted, same as it is never stale.
        interrupted: false,
        interruptedStepId: null,
        interruptedCommitStarted: false,
        interruptedAt: null,
        // #4312 — and nothing that waits for an answer.
        outcome: null,
        setAside: false,
        wrapBlocked: null,
        handback: null
      });
    });

    it('reports a running run with progress, then the finished result in the stream\'s run-done shape', async () => {
      store.sessions.start({ projectId, engineId: 'claude', tmuxSession: 'wrap-run-live' });
      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      wrapPipelineMod.runWrapPipeline = async (projectName, options) => {
        // #185 — progress now travels as events; a `step-start` is what
        // moves the status pointer.
        options.onStepEvent({ type: 'step-start', stepId: 'memory-update', kind: 'ai-content' });
        await gate;
        return { ...EMPTY_PIPELINE_RESULT };
      };

      const post = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
      assert.equal(post.status, 202, 'the POST answers once the run is claimed, before the pipeline finishes');
      // Poll until the pipeline has reported its first step (bounded spin).
      let status;
      for (let i = 0; i < 2000; i++) {
        status = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
        if (status.body.running && status.body.currentStepId) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(status.body.running, true, 'status reports the in-flight run');
      assert.equal(status.body.runId, post.body.runId, 'the 202 and the status name the same run');
      assert.equal(status.body.currentStepId, 'memory-update', 'status carries pipeline progress');
      assert.equal(typeof status.body.startedAt, 'number');
      assert.match(status.body.runId, /^[0-9a-f]{32}$/, '#185 — status hands out the stream handle while running');
      assert.equal(status.body.result, null, 'no result while running');

      releaseGate();
      let after;
      for (let i = 0; i < 500; i++) {
        after = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
        if (!after.body.running) break;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.equal(after.body.running, false);
      assert.equal(typeof after.body.finishedAt, 'number');
      // The retained result is the payload a reloaded page renders.
      assert.deepEqual(Object.keys(after.body.result).sort(),
        ['captureFields', 'handoffPublication', 'ok', 'pipelineResult', 'project', 'runId', 'sessionId', 'sessionOutcome', 'status', 'wrapCommand', 'wrapSteps'],
        'status result carries the full run payload');
      assert.equal(after.body.result.runId, post.body.runId);
      // #1675 — a finished run always says what became of its handoff.
      assert.equal(typeof after.body.result.handoffPublication.state, 'string');
    });
  });

  describe('POST /api/sessions/:project/wrap — single-flight 409', () => {
    it('a concurrent wrap POST gets 409 WRAP_IN_PROGRESS and starts no second pipeline', async () => {
      store.sessions.start({ projectId, engineId: 'claude', tmuxSession: 'wrap-run-409' });
      let pipelineCalls = 0;
      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      let pipelineStarted;
      const started = new Promise((resolve) => { pipelineStarted = resolve; });
      wrapPipelineMod.runWrapPipeline = async () => {
        pipelineCalls += 1;
        pipelineStarted();
        await gate;
        return { ...EMPTY_PIPELINE_RESULT };
      };

      const first = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
      assert.equal(first.status, 202);
      let status;
      for (let i = 0; i < 50; i++) {
        status = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
        if (status.body.running) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(status.body.running, true, 'precondition: first wrap is in flight');
      await started;

      const second = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
      assert.equal(second.status, 409, 'concurrent wrap is refused');
      assert.equal(second.body.code, 'WRAP_IN_PROGRESS');
      assert.match(second.body.error, /already running/);
      assert.equal(pipelineCalls, 1, 'THE PIN: no second pipeline started');
      assert.equal(second.body.runId, first.body.runId,
        'the refusal names the running run, so a client can follow it instead of re-wrapping');

      releaseGate();
      let after;
      for (let i = 0; i < 500; i++) {
        after = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
        if (!after.body.running) break;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.equal(after.body.result.ok, true, 'the original wrap completes untouched');
    });
  });

  // #1314 — the route re-types the registry payload by hand, so a field added
  // to `get()` stops at the HTTP boundary unless someone remembers to copy it.
  // That is how the reference came to document a `stale` nobody sent. Pinning
  // the key SET (not just `stale`) is what makes the next added field fail
  // here instead of silently going missing.
  // #1805 — a stale run must not leave an old pipeline running unaccounted
  // for. Short of its own cancel boundary it is taken over automatically (the
  // takeover itself tells the displaced pipeline to stop — pinned at the
  // registry level in test/wrap-run-registry.test.js); past that boundary —
  // it may already be committing, branching or pushing — no request can make
  // a takeover safe, so it refuses instead, with no override.
  describe('POST /api/sessions/:project/wrap — a stale run past its cancel boundary refuses; short of it, takes over', () => {
    it('409s with stale:true against a stale run already past commit, with no way to override it', async () => {
      store.sessions.start({ projectId, engineId: 'claude', tmuxSession: 'wrap-run-stale-committed' });
      const realNow = wrapRunRegistry._internal.now;
      let fakeNow = realNow();
      wrapRunRegistry._internal.now = () => fakeNow;
      try {
        const claim = wrapRunRegistry.begin('wrap-run-test', 1);
        wrapRunRegistry.admitStep('wrap-run-test', claim.runId, { stepId: 'commit', pastCancelBoundary: true });
        fakeNow += wrapRunRegistry.STALE_RUN_MS;

        const refused = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
        assert.equal(refused.status, 409);
        assert.equal(refused.body.code, 'WRAP_IN_PROGRESS');
        assert.equal(refused.body.runId, claim.runId, 'names the stale run — nothing was taken over');
        assert.equal(refused.body.stale, true);
        assert.equal(wrapRunRegistry.get('wrap-run-test').runId, claim.runId, 'the stale run is untouched');

        // Still refused on a second attempt — there is no flag that overrides this.
        const stillRefused = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
        assert.equal(stillRefused.status, 409);

        // It frees itself the ordinary way: the pipeline finally finishes.
        wrapRunRegistry.finish('wrap-run-test', claim.runId, { ok: true });
        wrapPipelineMod.runWrapPipeline = async () => ({ ...EMPTY_PIPELINE_RESULT });
        const after = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
        assert.equal(after.status, 202, 'the slot is free once the run actually settles');
      } finally {
        wrapRunRegistry._internal.now = realNow;
        wrapRunRegistry._resetForTests();
      }
    });

    it('202s automatically against a stale run that never reached its cancel boundary', async () => {
      store.sessions.start({ projectId, engineId: 'claude', tmuxSession: 'wrap-run-stale-uncommitted' });
      const realNow = wrapRunRegistry._internal.now;
      let fakeNow = realNow();
      wrapRunRegistry._internal.now = () => fakeNow;
      try {
        const claim = wrapRunRegistry.begin('wrap-run-test', 1);
        fakeNow += wrapRunRegistry.STALE_RUN_MS;

        wrapPipelineMod.runWrapPipeline = async () => ({ ...EMPTY_PIPELINE_RESULT });
        const taken = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
        assert.equal(taken.status, 202, 'short of the cancel boundary, nothing needs confirming');
        assert.notEqual(taken.body.runId, claim.runId, 'a genuinely new run');
      } finally {
        wrapRunRegistry._internal.now = realNow;
        wrapRunRegistry._resetForTests();
      }
    });

    it('a live (not stale) run refuses regardless', async () => {
      store.sessions.start({ projectId, engineId: 'claude', tmuxSession: 'wrap-run-live-refuse' });
      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      wrapPipelineMod.runWrapPipeline = async () => { await gate; return { ...EMPTY_PIPELINE_RESULT }; };
      try {
        const first = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
        assert.equal(first.status, 202);
        let status;
        for (let i = 0; i < 50; i++) {
          status = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
          if (status.body.running) break;
          await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(status.body.running, true, 'precondition: live, not stale');

        const second = await operatorRequest(server, 'POST', '/api/sessions/wrap-run-test/wrap', {});
        assert.equal(second.status, 409);
        assert.equal(second.body.stale, false, 'this refusal is the live case, not the stale one');
      } finally {
        releaseGate();
        for (let i = 0; i < 500; i++) {
          const after = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
          if (!after.body.running) break;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      }
    });
  });

  // #1816 — a restart kills the pipeline and empties the in-memory registry;
  // only the durable checkpoint trail survives. `_resetForTests` plus a fresh
  // `begin`/`emit`/`admitStep` sequence stands in for "the process restarted
  // mid-wrap", since this suite cannot actually kill and relaunch the server.
  describe('GET /wrap/status — interrupted-run recovery (#1816)', () => {
    it('reports interrupted with the last step and commit state once the in-memory run is gone', async () => {
      const claim = wrapRunRegistry.begin('wrap-run-test', 1);
      wrapRunRegistry.emit('wrap-run-test', claim.runId, { type: 'step-start', stepId: 'memory-update' });
      wrapRunRegistry.emit('wrap-run-test', claim.runId, { type: 'step-done', stepId: 'memory-update' });
      wrapRunRegistry.emit('wrap-run-test', claim.runId, { type: 'step-start', stepId: 'commit' });
      wrapRunRegistry.admitStep('wrap-run-test', claim.runId, { stepId: 'commit', pastCancelBoundary: true });

      // "The process restarted": drop every in-memory run, but the durable
      // checkpoints just written are still in the SAME store this server uses.
      wrapRunRegistry._resetForTests();

      const res = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
      assert.equal(res.status, 200);
      assert.equal(res.body.running, false);
      assert.equal(res.body.runId, claim.runId);
      assert.equal(res.body.interrupted, true);
      assert.equal(res.body.interruptedStepId, 'commit');
      assert.equal(res.body.interruptedCommitStarted, true);
      assert.equal(typeof res.body.interruptedAt, 'string');
    });

    it('is not interrupted once the run actually settled before the restart', async () => {
      const claim = wrapRunRegistry.begin('wrap-run-test', 1);
      wrapRunRegistry.emit('wrap-run-test', claim.runId, { type: 'step-start', stepId: 'memory-update' });
      wrapRunRegistry.finish('wrap-run-test', claim.runId, { ...EMPTY_PIPELINE_RESULT });

      wrapRunRegistry._resetForTests();

      const res = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
      assert.equal(res.body.interrupted, false, 'finish recorded a settled marker before the simulated restart');
      assert.equal(res.body.runId, null, 'and no run at all, like any project that never wrapped');
    });
  });

  describe('GET /wrap/status forwards the registry payload whole', () => {
    it('carries every field the registry reports, stale included', async () => {
      const realNow = wrapRunRegistry._internal.now;
      let fakeNow = realNow();
      wrapRunRegistry._internal.now = () => fakeNow;
      try {
        wrapRunRegistry.begin('wrap-run-test', 1);
        const live = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
        assert.deepEqual(Object.keys(live.body).sort(),
          ['cancelRequested', 'cancellable', 'currentStepId', 'currentStepStartedAt', 'finishedAt', 'handback',
            'interrupted', 'interruptedAt', 'interruptedCommitStarted', 'interruptedStepId',
            'keepSource', 'options', 'outcome', 'project', 'result', 'runId', 'running', 'sessionId', 'sessionOutcomePlanned', 'setAside', 'stale', 'startedAt', 'wrapBlocked'],
          'the route\'s key set is the contract docs/configuration-reference.md describes');
        assert.equal(live.body.running, true);
        assert.equal(live.body.stale, false);

        fakeNow += wrapRunRegistry.STALE_RUN_MS;
        const wedged = await request(server, 'GET', '/api/sessions/wrap-run-test/wrap/status');
        assert.equal(wedged.body.running, false, 'the safe boolean for any consumer that only asks that');
        assert.equal(wedged.body.stale, true,
          'and the reason, for the drawer that must not call this a dead run');
      } finally {
        wrapRunRegistry._internal.now = realNow;
        wrapRunRegistry._resetForTests();
      }
    });
  });

  describe('POST /api/server/restart — wrap guard', () => {
    it('refuses 409 WRAP_RESTART_BLOCKED while any wrap is running (guard precedes mechanism detection)', async () => {
      // Claim a run directly — the guard reads the registry, and this keeps
      // the test independent of pipeline timing.
      wrapRunRegistry.begin('wrap-run-test', 1);
      try {
        const res = await operatorRequest(server, 'POST', '/api/server/restart', {});
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'WRAP_RESTART_BLOCKED');
        assert.match(res.body.error, /wrap-run-test/, 'refusal names the wrapping project');
      } finally {
        wrapRunRegistry._resetForTests();
      }
    });

    // #1314 — the reason this gate needed the registry's own staleness test.
    // `STALE_RUN_MS` was applied by `begin` alone, so a pipeline promise that
    // never settled left this route answering 409 for the life of the process:
    // the operator, who is usually not at this machine, permanently lost the
    // one restart control they have.
    it('lets the restart through once the running wrap is wedged past STALE_RUN_MS', async () => {
      const realNow = wrapRunRegistry._internal.now;
      const realDetect = serverInfo.detectRestartMechanism;
      let fakeNow = realNow();
      wrapRunRegistry._internal.now = () => fakeNow;
      serverInfo.detectRestartMechanism = () => null;
      try {
        wrapRunRegistry.begin('wrap-run-test', 1);
        const blocked = await operatorRequest(server, 'POST', '/api/server/restart', {});
        assert.equal(blocked.status, 409, 'a live wrap still blocks — the guard is not disabled');

        fakeNow += wrapRunRegistry.STALE_RUN_MS;
        const res = await operatorRequest(server, 'POST', '/api/server/restart', {});
        assert.equal(res.status, 501,
          'the wedged run no longer blocks: the request reached mechanism detection (stubbed null)');
      } finally {
        wrapRunRegistry._internal.now = realNow;
        serverInfo.detectRestartMechanism = realDetect;
        wrapRunRegistry._resetForTests();
      }
    });

    it('refuses when a wrap starts while the systemd re-check is running, and builds no command', async () => {
      const realDetect = serverInfo.detectRestartMechanism;
      const realConfirm = serverInfo.confirmRestartMechanism;
      const realBuild = serverInfo.buildRestartCommand;
      let built = false;
      serverInfo.detectRestartMechanism = () => 'systemctl';
      serverInfo.confirmRestartMechanism = async () => {
        wrapRunRegistry.begin('wrap-run-test', 1); // a wrap begins while systemd answers
        return { ok: true, reason: null };
      };
      serverInfo.buildRestartCommand = () => { built = true; return 'true'; };
      try {
        const res = await operatorRequest(server, 'POST', '/api/server/restart', {});
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'WRAP_RESTART_BLOCKED');
        assert.equal(built, false, 'no restart may be scheduled once a wrap is running');
      } finally {
        serverInfo.detectRestartMechanism = realDetect;
        serverInfo.confirmRestartMechanism = realConfirm;
        serverInfo.buildRestartCommand = realBuild;
        wrapRunRegistry._resetForTests();
      }
    });

    it('{"force": true} bypasses the guard (proven via a stubbed null mechanism → 501, no exec)', async () => {
      wrapRunRegistry.begin('wrap-run-test', 1);
      const realDetect = serverInfo.detectRestartMechanism;
      serverInfo.detectRestartMechanism = () => null;
      try {
        const res = await operatorRequest(server, 'POST', '/api/server/restart', { force: true });
        assert.equal(res.status, 501,
          'force reached mechanism detection (stubbed null) — the wrap guard was bypassed');
      } finally {
        serverInfo.detectRestartMechanism = realDetect;
        wrapRunRegistry._resetForTests();
      }
    });

    it('no running wrap → guard does not interfere (stubbed null mechanism → 501)', async () => {
      const realDetect = serverInfo.detectRestartMechanism;
      serverInfo.detectRestartMechanism = () => null;
      try {
        const res = await operatorRequest(server, 'POST', '/api/server/restart', {});
        assert.equal(res.status, 501, 'reaches mechanism detection with no wrap running');
      } finally {
        serverInfo.detectRestartMechanism = realDetect;
      }
    });
  });
});
