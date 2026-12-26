'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { liftBody } = require('./helpers/lift');
const { installSessionsSandbox } = require('./helpers/store-sandbox');

// The product types without holding the thread; the stand-ins below are the blocking functions.
require('./helpers/background-tmux').throughStandIns();

describe('sessions — wrap lifecycle', () => {
  const sandbox = installSessionsSandbox(undefined, {"seedPrimeTestProject":true});


  // The same defect on the finalize path. `completeWrap` writes the wrap
  // complete, tears down the Medusa listener, and commits the operator's
  // repository — so a tmux server too wedged to answer could end a wrap that
  // was still running and commit a working tree, on a fact nobody established
  // (#908).
  //
  // Every test here booby-traps `git.commit`. The failure mode of these guards
  // is not a wrong assertion — it is a REAL commit in a repository, so a
  // regression has to fail loudly rather than quietly write history.
  describe('finalizing a wrap is an action, never a side effect of a read (#908/#910)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    const git = require('../lib/git');
    const engines = require('../lib/engines');
    let projectId;
    let projDir;

    before(() => {
      sessions = require('../lib/sessions');
      projDir = path.join(sandbox.projectsDir, 'wedge-wrap');
      fs.mkdirSync(projDir, { recursive: true });
      projectId = store.projects.create({
        name: 'wedge-wrap', path: projDir, engine: 'claude'
      }).id;
    });

    /**
     * Start the session a wrap runs under. There is no distinct status for it:
     * a session holds `active` from launch until something ends it, and a wrap
     * in progress is one of the things that has not ended it yet (#1034).
     * @param {string} tmuxName - tmux handle to record on the row.
     * @returns {object} The session row.
     */
    function startWrapping(tmuxName) {
      const s = store.sessions.start({ projectId, engineId: 'claude', tmuxSession: tmuxName });
      return store.sessions.get(s.id);
    }

    /**
     * Clean up whatever state a test left behind.
     * @param {number} id - Session id.
     */
    function cleanup(id) {
      const row = store.sessions.get(id);
      if (row && row.status === 'active') {
        store.sessions.kill(id, 'test cleanup');
      }
    }

    it('a status read never commits the operator repository, whatever the pane says', () => {
      // The contract #910 relocated, and the reason this guard outlives the
      // `wrapping` status it was written against: reading a status used to
      // finalize a wrap — writing the session record, tearing down the Medusa
      // listener, and running a real `git commit` in the operator's repository.
      // The trap is armed as REACHABLE and counted, so "no commit" is a
      // measurement rather than an absence.
      const session = startWrapping('tc-wedge-wrap-dead');
      const realProbe = tmux.probeSession;
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      tmux.probeSession = () => ({ live: false, answered: true, cause: null });
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      try {
        const status = sessions.getSessionStatus('wedge-wrap');
        assert.notEqual(status.wrapCompleted, true,
          'a read must not report a completion it did not perform');
        assert.equal(status.wrapFinished, undefined,
          'and it has no wrap of its own to report finished');
        assert.equal(committed, 0,
          "reading a status must not commit the operator's repository");
      } finally {
        tmux.probeSession = realProbe;
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('completeWrap finalizes — the row wrapped — and commits nothing (#910, #1406)', () => {
      // Moving finalization out of the read is only correct if an action still
      // performs it, in full. A fix that just stopped auto-completing would
      // strand every finished wrap.
      //
      // It used to commit too: `git add -A` on the whole working tree, which
      // put the operator's and co-resident sessions' uncommitted work into a
      // "Session wrap" commit (#1406). The pipeline's commit step is now the only
      // wrap commit, and it commits only the session's own files.
      const session = startWrapping('tc-wedge-wrap-finalize');
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      try {
        const result = sessions.completeWrap('wedge-wrap');
        assert.equal(result.error, null);
        assert.equal(store.sessions.get(session.id).status, 'wrapped');
        assert.equal(committed, 0, 'finalizing never sweeps the working tree into a commit');
      } finally {
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('records the summary it was given, and null when it was given none', () => {
      // Absence is deliberate. The alternative — inventing a summary from raw
      // pane text — lands in the wrap commit subject and the next session's
      // prime, and a wrong summary is worse than an absent one.
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      git.isGitRepo = () => false;
      git.commit = () => ({ committed: false });
      try {
        const given = startWrapping('tc-wedge-wrap-summary');
        sessions.completeWrap('wedge-wrap', '## Summary\nDid the thing.\n');
        assert.match(store.sessions.get(given.id).wrapSummary, /Did the thing/);

        const none = startWrapping('tc-wedge-wrap-nosummary');
        sessions.completeWrap('wedge-wrap');
        assert.equal(store.sessions.get(none.id).wrapSummary, null,
          'a finalize with nothing to record records nothing, not a guess');
      } finally {
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
      }
    });

    it('refuses a finalize that names a session which is no longer current', () => {
      // This route kills tmux and commits the project repository, and it
      // resolves its target by PROJECT. Between the poll that observed a
      // finished wrap and the POST that finalizes it, a relaunch can put a
      // different session under the same name and receive both.
      const session = startWrapping('tc-wedge-wrap-identity');
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      try {
        const result = sessions.completeWrap('wedge-wrap', undefined, session.id + 999);
        assert.equal(result.session, null);
        assert.match(result.error, /no longer the current session/);
        // The code is what the route maps to 409; the prose is not. Asserted at
        // the PRODUCER, because the route test for this mapping is the only
        // other reader and it would pass against a producer that stopped
        // emitting the field.
        assert.equal(result.code, 'SESSION_CHANGED');
        assert.equal(store.sessions.get(session.id).status, 'active',
          'the session it did NOT name is left alone');
        assert.equal(committed, 0, 'and the repository is not committed');
      } finally {
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('refuses to finalize a session that ended first, and commits nothing', () => {
      // The interleaving the transition map introduced a way to get wrong: the
      // row ends between the lookup and the write. `completeWrap` resolves its
      // target, and only then wraps — so a refusal here must not be reported as
      // a completed finalize, and must not run the teardown a completed one
      // runs. The commit trap is armed as REACHABLE and counted, so "no commit"
      // is measured rather than assumed.
      const session = startWrapping('tc-wedge-wrap-raced');
      const realWrap = store.sessions.wrap;
      const realCommit = git.commit;
      const realIsRepo = git.isGitRepo;
      let committed = 0;
      git.isGitRepo = () => true;
      git.commit = () => { committed++; return { committed: true }; };
      // Kill it at the moment `completeWrap` has its target and is about to
      // write — the window an operator pressing Kill mid-wrap actually lands in.
      store.sessions.wrap = (id, summary) => {
        store.sessions.kill(id, 'killed mid-wrap');
        return realWrap.call(store.sessions, id, summary);
      };
      try {
        const result = sessions.completeWrap('wedge-wrap');
        assert.equal(result.session, null);
        assert.match(result.error, /ended before this finalize/);
        // Same reason as the identity refusal above: without this, deleting the
        // `code` from this branch leaves every test green and silently restores
        // the 500 that latches the session page's finalizer.
        assert.equal(result.code, 'SESSION_CHANGED');
        assert.equal(store.sessions.get(session.id).status, 'killed');
        assert.equal(store.sessions.get(session.id).wrapSummary, null,
          'a refused wrap records no summary');
        assert.equal(committed, 0,
          'and it does not commit the repository on behalf of a wrap that did not happen');
      } finally {
        store.sessions.wrap = realWrap;
        git.commit = realCommit;
        git.isGitRepo = realIsRepo;
        cleanup(session.id);
      }
    });

    it('accepts a finalize that names the current session, and one that names none', () => {
      // The identity check must not become a new way to fail: naming the right
      // session works, and omitting it keeps the pre-existing behaviour exactly.
      for (const name of ['tc-wedge-id-match', 'tc-wedge-id-absent']) {
        const session = startWrapping(name);
        const realCommit = git.commit;
        const realIsRepo = git.isGitRepo;
        git.isGitRepo = () => false;
        git.commit = () => ({ committed: false });
        try {
          const result = name.endsWith('match')
            ? sessions.completeWrap('wedge-wrap', undefined, session.id)
            : sessions.completeWrap('wedge-wrap');
          assert.equal(result.error, null, name);
          assert.equal(store.sessions.get(session.id).status, 'wrapped', name);
        } finally {
          git.commit = realCommit;
          git.isGitRepo = realIsRepo;
          cleanup(session.id);
        }
      }
    });

    it('launchSession clears a session whose pane tmux ANSWERED was dead, and proceeds', () => {
      // The launch-path counterpart, and it exists because a mutation proved it
      // was missing: widening the refusal from `!probe.answered` to
      // `!probe.live` survived the whole suite. That mutation would refuse every
      // launch after a session whose pane is genuinely gone — the project
      // becomes unlaunchable with nothing to un-stick it.
      const session = startWrapping('tc-wedge-wrap-dead-launch');
      const realProbe = tmux.probeSession;
      const realCreate = tmux.createSession;
      const realDetect = engines.detectEngine;
      tmux.probeSession = () => ({ live: false, answered: true, cause: null });
      tmux.createSession = () => true;
      engines.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      try {
        const result = sessions.launchSession('wedge-wrap');

        assert.equal(store.sessions.get(session.id).status, 'crashed',
          'tmux answered that the pane is gone, so the row records a death that was observed');
        assert.ok(result.session,
          'and the launch proceeds — refusing here would brick the project');
      } finally {
        tmux.probeSession = realProbe;
        tmux.createSession = realCreate;
        engines.detectEngine = realDetect;
        cleanup(session.id);
        const active = store.sessions.getActive(projectId);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });
  });


  describe('killSession recovers a stuck wrap + orphan tmux (#105)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    let originalHasSession;
    let originalKillSession;
    let killedTmux;

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalKillSession = tmux.killSession;
      killedTmux = [];
      tmux.killSession = (name) => { killedTmux.push(name); };
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.killSession = originalKillSession;
      // Cleanup any leftover live rows so tests are independent
      const project = store.projects.getByName('prime-test');
      if (project) {
        let active = store.sessions.getActive(project.id);
        while (active) {
          store.sessions.kill(active.id, 'test cleanup');
          active = store.sessions.getActive(project.id);
        }
      }
    });

    it('kills a session stuck mid-wrap when tmux is alive', () => {
      // A session holds `active` for the whole of its wrap, so "stuck mid-wrap"
      // and "running" are the same row to this button — which is the point:
      // the kill affordance exists precisely for a wrap that never finished.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-wrapping-alive'
      });
      tmux.hasSession = (name) => name === 'kill-wrapping-alive';

      const result = sessions.killSession('prime-test', 'user kill while wrapping');

      assert.equal(result.error, null);
      assert.ok(result.session, 'should return killed session');
      assert.equal(result.session.status, 'killed');
      assert.deepEqual(killedTmux, ['kill-wrapping-alive'], 'tmux session should be killed');
    });

    it('kills a session stuck mid-wrap when tmux is already dead — reconciles DB only', () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-wrapping-dead'
      });
      tmux.hasSession = () => false;

      const result = sessions.killSession('prime-test');

      assert.equal(result.error, null);
      assert.ok(result.session);
      assert.equal(result.session.status, 'killed');
      assert.deepEqual(killedTmux, [], 'should not call tmux.killSession when session is dead');
    });

    it('reports the true status when the session ended before the kill landed', () => {
      // A wrap finishing between the lookup and the write. The operator's ask is
      // met — the pane is gone — but the row says `wrapped`, and that is what
      // the caller must get back. `reconciled` is NOT set: that flag means there
      // was no row at all, and its route branch answers without a sessionId.
      const project = store.projects.getByName('prime-test');
      const session = store.sessions.start({
        projectId: project.id, engineId: 'claude', tmuxSession: 'kill-lost-the-race'
      });
      const realKill = store.sessions.kill;
      store.sessions.kill = (id, reason) => {
        store.sessions.wrap(id, 'wrapped first');
        return realKill.call(store.sessions, id, reason);
      };
      tmux.hasSession = () => true;
      try {
        const result = sessions.killSession('prime-test', 'operator pressed Kill');
        assert.equal(result.error, null);
        assert.equal(result.session.id, session.id);
        assert.equal(result.session.status, 'wrapped',
          'the row says how it actually ended, not how this call meant to end it');
        assert.notEqual(result.reconciled, true, 'a row existed — this is not orphan reconciliation');
        assert.deepEqual(killedTmux, ['kill-lost-the-race'], 'the pane still goes');
      } finally {
        store.sessions.kill = realKill;
      }
    });

    it('reconciles orphan tmux when no DB row exists', () => {
      // No live row — but tmux still has a session.
      tmux.hasSession = (name) => name === 'prime-test';

      const result = sessions.killSession('prime-test', 'cleanup orphan');

      assert.equal(result.error, null);
      assert.equal(result.session, null);
      assert.equal(result.reconciled, true);
      assert.deepEqual(killedTmux, ['prime-test'], 'orphan tmux should be killed under the project name');
    });

    it('returns NOT_FOUND-style error when no DB row and no orphan tmux', () => {
      tmux.hasSession = () => false;

      const result = sessions.killSession('prime-test');

      assert.equal(result.session, null);
      assert.ok(result.error.includes('No active session'));
      assert.ok(!result.reconciled);
      assert.deepEqual(killedTmux, []);
    });

    it('targets the most recently started row when a project somehow has two', () => {
      // Defensive: there should not normally be two live rows for one project,
      // but if a bug allows it the kill button must resolve to the one the
      // operator is looking at — the newest — rather than an older orphan.
      const project = store.projects.getByName('prime-test');
      const older = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-priority-older'
      });
      const newer = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'kill-priority-newer'
      });
      tmux.hasSession = () => true;

      const result = sessions.killSession('prime-test');

      assert.equal(result.session.id, newer.id, 'should target the newest live row');
      assert.deepEqual(killedTmux, ['kill-priority-newer']);

      store.sessions.kill(older.id, 'test cleanup');
    });
  });


  describe('completeWrap', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.completeWrap('nonexistent', 'summary');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('not found'));
    });

    it('releases document locks on wrap', () => {
      const project = store.projects.getByName('prime-test');

      // Create a group, doc, and lock
      const group = store.projectGroups.create({ name: 'WrapLockGroup' });
      store.projectGroups.addMember(group.id, project.id);
      const doc = store.sharedDocs.create({
        groupId: group.id,
        name: 'WrapLockDoc',
        filePath: '/tmp/wrap-lock.md',
        injectIntoConfig: true
      });

      // Start a session
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-lock-test'
      });

      // Acquire lock
      store.documentLocks.acquire(doc.id, session.id, 'prime-test');
      assert.ok(store.documentLocks.check(doc.id), 'Lock should be acquired');

      sessions.completeWrap('prime-test', 'test wrap');

      // Lock should be released
      assert.equal(store.documentLocks.check(doc.id), null, 'Lock should be released after wrap');

      // Clean up
      store.sharedDocs.delete(doc.id);
      store.projectGroups.delete(group.id);
    });
  });


  describe('triggerWrap (methodology-driven)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    let originalSendKeys;
    let originalHasSession;
    let sentCommand;

    // Shared empty-pipeline-result stub used by wrap-routing tests that
    // don't care about the pipeline body (only the routing contract).
    // Frozen so a test can't accidentally mutate the shared instance.
    const EMPTY_PIPELINE_RESULT = Object.freeze({
      ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null
    });

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalSendKeys = tmux.sendKeys;
      originalHasSession = tmux.hasSession;
      sentCommand = null;
      tmux.sendKeys = (name, cmd, opts) => { sentCommand = cmd; };
      tmux.hasSession = () => true;
    });

    afterEach(() => {
      tmux.sendKeys = originalSendKeys;
      tmux.hasSession = originalHasSession;
      // Cleanup live sessions
      const project = store.projects.getByName('prime-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    // Retirement pins — the legacy V1 NL-prompt-via-tmux wrap and its
    // `projConfig.wrapV2` opt-out gate are deleted (backlog WRP-2Q6H).
    // The consolidated legacy-behavior tests (byte-equal NL prompt pin,
    // wrapping-status transition, #101 no-version-protocol-in-prompt
    // pins) asserted a code path that no longer exists; these pins
    // replace them with the retired contract: every trigger routes to
    // the pipeline runner, whatever the on-disk flag says.
    it('explicit wrapV2:false on disk still routes to the pipeline runner (legacy opt-out retired)', async () => {
      const project = store.projects.getByName('prime-test');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-optout-retired-test'
      });
      store.projectConfig.save(project.path, {
        ...store.projectConfig.load(project.path),
        wrapV2: false
      });

      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      let pipelineCalls = 0;
      wrapPipelineMod.runWrapPipeline = async () => { pipelineCalls += 1; return EMPTY_PIPELINE_RESULT; };

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(pipelineCalls, 1, 'stale wrapV2:false must not divert the wrap — the pipeline is the only path');
        assert.equal(result.ok, true);
        assert.equal(result.sessionId, session.id);
        assert.equal(sentCommand, null, 'no NL prompt may be sent to tmux — the legacy sender is gone');
        assert.ok(result.pipelineResult, 'result carries the structured pipeline output');
        assert.ok(Array.isArray(result.wrapSteps), 'legacy response fields survive for the frontend poller');
        assert.ok(Array.isArray(result.captureFields));
        assert.equal(result.wrapCommand, null, 'no legacy wrapCommand exists');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        const cfg = store.projectConfig.load(project.path);
        delete cfg.wrapV2;
        store.projectConfig.save(project.path, cfg);
      }
    });

    // #101 — TC owns the project-version writer. The pipeline path
    // records the pre-wrap version directly (never by instructing the
    // AI), same contract the legacy path carried.
    it('writes project-version.txt directly during a pipeline wrap (#101)', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-tc-writer-test'
      });

      const cachePath = path.join(project.path, '.tangleclaw', 'project-version.txt');
      // Remove any prior recording so we can detect this wrap's write.
      try { fs.rmSync(cachePath, { force: true }); } catch {}

      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

      try {
        await sessions.triggerWrap('prime-test');
        assert.ok(fs.existsSync(cachePath), 'wrap should produce the version cache file');
        const body = fs.readFileSync(cachePath, 'utf8');
        assert.match(body, /^version:\s*\S+/m, 'cache file should contain a version: line');
        assert.match(body, /^source:\s*\S+/m, 'cache file should contain a source: line');
        assert.match(body, /^recorded_at:\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m, 'recorded_at should be ISO-8601 UTC');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
      }
    });

    it('routes through the wrap pipeline runner and does NOT send tmux command (#139 Chunk 3)', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-pipeline-test'
      });

      // Chunk 9 made the `commit` step a real handler — it would
      // shell out to `git status` on the test project's path, which
      // isn't a git repo. Stub it back to a no-op for this routing-
      // contract test; real commit-step behavior is covered in
      // `test/wrap-pipeline.test.js`. Also stub the other real Chunk
      // 4–8 handlers that hit live OS state (lint/test/ai-content/
      // priming-roll/pr-check) so the routing assertion
      // doesn't accidentally trip on a missing tmux session.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realKinds = ['lint', 'test', 'ai-content', 'learnings-db-write', 'rule-proposal', 'priming-roll', 'pr-check', 'pr-merge', 'commit', 'features-toc', 'project-map', 'index-describe'];
      const dispatchOrig = {};
      const noopRun = async () => ({ ok: true, status: 'done', output: null, blockers: [] });
      for (const kind of realKinds) {
        dispatchOrig[kind] = wrapPipelineMod.STEP_DISPATCH[kind];
        wrapPipelineMod.STEP_DISPATCH[kind] = { run: noopRun };
      }

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'a pipeline of no-op stubs returns ok:true');
        assert.equal(sentCommand, null, 'the wrap path must not send any tmux command');
        assert.ok(result.pipelineResult, 'the result carries the structured pipeline output');
        // The count is read off the shared pipeline, never written here. The
        // step list has grown six times, and every literal that recorded how
        // many there were went stale before the code did — the last one was
        // wrong by two, sitting directly above this assertion.
        assert.equal(result.pipelineResult.results.length,
          require('../lib/wrap-default-pipeline').steps().length,
          'every step of the code-owned pipeline reports a result');
        assert.equal(result.wrapCommand, null, 'the pipeline reports no legacy wrapCommand');
      } finally {
        for (const kind of realKinds) {
          wrapPipelineMod.STEP_DISPATCH[kind] = dispatchOrig[kind];
        }
      }
    });

    it('#334 — webui session (null tmux) routes to the wrap pipeline; ai-content steps SKIP (not halt)', async () => {
      const project = store.projects.getByName('prime-test');
      const origCfg = store.projectConfig.load(project.path);
      // WebUI/OpenClaw session: no tmux pane by design (sessions.js records
      // tmuxSession:null, sessionMode:'webui').
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: null,
        sessionMode: 'webui'
      });

      // Stub the OS-hitting handlers, but leave `ai-content` REAL so the
      // webui-skip path is exercised end-to-end. The content ai-content steps
      // are blocker:true — if the webui skip regresses, they return `blocked`
      // (no tmux) and HALT the pipeline, failing this test.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const stubbedKinds = ['lint', 'test', 'priming-roll', 'pr-check', 'pr-merge', 'commit', 'features-toc', 'project-map', 'index-describe', 'continuity-write'];
      const dispatchOrig = {};
      const noopRun = async () => ({ ok: true, status: 'done', output: null, blockers: [] });
      for (const kind of stubbedKinds) {
        dispatchOrig[kind] = wrapPipelineMod.STEP_DISPATCH[kind];
        wrapPipelineMod.STEP_DISPATCH[kind] = { run: noopRun };
      }

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'a webui wrap completes (ai-content skipped, not halted)');
        assert.notEqual(result.error && result.error.includes('No active session'), true,
          'webui session must NOT be rejected as "no active session"');
        assert.equal(sentCommand, null, 'the wrap path must not send any tmux command');
        assert.equal(result.pipelineResult.blockedAt, null, 'webui wrap did not halt at any blocker step');
        const aiSteps = result.pipelineResult.results.filter((r) => r.kind === 'ai-content');
        assert.ok(aiSteps.length >= 1, 'pipeline has ai-content steps');
        for (const s of aiSteps) {
          assert.equal(s.status, 'skipped', `ai-content step ${s.stepId} must skip on webui, not block`);
        }
      } finally {
        store.projectConfig.save(project.path, origCfg);
        for (const kind of stubbedKinds) {
          wrapPipelineMod.STEP_DISPATCH[kind] = dispatchOrig[kind];
        }
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.wrap(active.id, 'test cleanup');
      }
    });

    it('webui session with a stale wrapV2:false runs the pipeline (retired opt-out cannot strand it)', async () => {
      // Before the legacy strip, wrapV2:false + null tmux was a dead end
      // (the legacy wrap needed a pane). Now the stale key is ignored and
      // the tmux-free pipeline serves the session.
      const project = store.projects.getByName('prime-test');
      const origCfg = store.projectConfig.load(project.path);
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: null,
        sessionMode: 'webui'
      });
      store.projectConfig.save(project.path, { ...origCfg, wrapV2: false });

      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'stale opt-out must not produce an error for a webui session');
        assert.ok(result.pipelineResult, 'pipeline served the wrap');
        assert.equal(sentCommand, null, 'must not send keys to a null tmux pane');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        store.projectConfig.save(project.path, origCfg);
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.wrap(active.id, 'test cleanup');
      }
    });

    // #583 — THE incident regression pin. 2026-07-16: a wrap POST died with
    // a mid-flight server restart, the operator re-POSTed, and a second full
    // pipeline re-fired every AI content step from step 0. Client-side
    // single-flight (#519) can't span tabs/devices/reloads — the guard must
    // live server-side: one running pipeline per project, a concurrent
    // trigger rejected WITHOUT starting a second pipeline, and the finished
    // run's result retrievable after the triggering connection is gone.
    it('#583 — second triggerWrap while a wrap pipeline is in flight is rejected and starts NO second pipeline', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-single-flight-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      let pipelineCalls = 0;
      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      let pipelineStarted;
      const started = new Promise((resolve) => { pipelineStarted = resolve; });
      wrapPipelineMod.runWrapPipeline = async (projectName, options) => {
        pipelineCalls += 1;
        // Report progress like the real runner would, then hold the
        // pipeline open so the second trigger races a genuinely-running run.
        if (options && typeof options.onStepEvent === 'function') {
          options.onStepEvent({ type: 'step-start', stepId: 'changelog-update', kind: 'ai-content' });
        }
        pipelineStarted();
        await gate;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };

      try {
        // Kept running (#1558), so the same session can wrap again below.
        const first = sessions.triggerWrap('prime-test', { keepSessionRunning: true });
        assert.equal(sessions.getWrapRunStatus('prime-test').running, true, 'the slot is claimed at once');
        // The runner starts after the local git exclude is refreshed (#4312).
        await started;

        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.running, true, 'registry reports the run while in flight');
        assert.equal(status.currentStepId, 'changelog-update', 'progress hook feeds the registry');

        const second = await sessions.triggerWrap('prime-test');
        assert.equal(second.ok, false, 'concurrent wrap is rejected');
        assert.equal(second.code, 'WRAP_IN_PROGRESS', 'rejection carries the machine-readable code');
        assert.ok(second.wrapRun && typeof second.wrapRun.startedAt === 'number',
          'rejection carries the running run info (since when)');
        assert.equal(pipelineCalls, 1, 'THE PIN: the second trigger must not start a second pipeline');

        releaseGate();
        const firstResult = await first;
        assert.equal(firstResult.ok, true, 'the original wrap completes normally');

        const after = sessions.getWrapRunStatus('prime-test');
        assert.equal(after.running, false, 'registry frees the slot on completion');
        assert.ok(after.result && after.result.pipelineResult,
          'the finished result stays retrievable for a client whose POST connection died');
        assert.equal(typeof after.finishedAt, 'number', 'finishedAt recorded for freshness checks');

        // With the run finished, a NEW wrap may start (explicit human retry).
        const third = await sessions.triggerWrap('prime-test');
        assert.equal(third.ok, true, 'a fresh wrap after completion is allowed');
        assert.equal(pipelineCalls, 2, 'the fresh wrap runs a new pipeline');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('#1404 — a Retry after a blocked wrap hands the runner the captured content steps, from the server\'s own record', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'trigger-wrap-resume-test' });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      const seen = [];
      let call = 0;
      wrapPipelineMod.runWrapPipeline = async (_name, options) => {
        call += 1;
        seen.push(options.resumeFrom);
        if (call === 1) {
          return {
            ok: false, blockedAt: 'commit', commitSha: null, summary: null, error: null,
            results: [
              { stepId: 'memory-update', kind: 'ai-content', status: 'done', output: { capturedText: '## Summary\nreal', parsedFields: { summary: 'real' } }, blockers: [] },
              { stepId: 'commit', kind: 'commit', status: 'blocked', output: null, blockers: ['x'] }
            ]
          };
        }
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };
      try {
        // The first wrap tries to smuggle content in through its options — an
        // HTTP body. Nothing has been captured yet, so the server must pass null.
        await sessions.triggerWrap('prime-test', {
          resumeFrom: { 'memory-update': { output: { capturedText: 'forged', parsedFields: { summary: 'forged' } }, capturedAt: Date.now() } }
        });
        assert.equal(seen[0], null, 'THE PIN: a request body can never supply reusable content');

        // The Retry — same session, previous run blocked before committing.
        await sessions.triggerWrap('prime-test', {
          resumeFrom: { 'memory-update': { output: { capturedText: 'forged again' }, capturedAt: Date.now() } }
        });
        assert.ok(seen[1] && seen[1]['memory-update'], 'the Retry receives the blocked run\'s capture');
        assert.equal(seen[1]['memory-update'].output.capturedText, '## Summary\nreal',
          'and it is the server\'s record of that run, not the body\'s');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('#583 — a pipeline that throws still frees the single-flight slot and records the failure', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-throw-slot-test'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => { throw new Error('pipeline exploded'); };

      try {
        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, false);
        assert.match(result.error, /pipeline exploded/);

        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.running, false, 'a thrown pipeline must not leave the slot claimed');
        assert.ok(status.result && status.result.error.includes('pipeline exploded'),
          'the failure is recorded for the reattach path');

        // The slot is genuinely free — a retry starts a new pipeline.
        wrapPipelineMod.runWrapPipeline = async () => (
          { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null }
        );
        const retry = await sessions.triggerWrap('prime-test');
        assert.equal(retry.ok, true, 'retry after a thrown pipeline is not locked out');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('#185 — a throw AFTER the pipeline still settles the run and ends its subscribers', async () => {
      // `finish` is the run's only terminal transition: it clears `running`,
      // appends `run-done`, and ends every open stream subscriber. It used to
      // sit outside any `finally`, so a throw in the reporting BETWEEN the
      // pipeline returning and that call — the lifecycle transition, tmux
      // teardown, the shape lookup — left the slot claimed until the 30-minute
      // stale takeover and every SSE socket hanging with no terminal frame.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-post-pipeline-throw'
      });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapDefaultPipelineMod = require('../lib/wrap-default-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      const realShape = wrapDefaultPipelineMod.wrapShape;
      // The subscriber attaches to the run UNDER TEST, from inside the pipeline
      // stub — the only moment the run exists and is still running. A previous
      // attempt subscribed to a separate probe run and ended it before
      // `triggerWrap` ever started, so nothing observed the throw it names;
      // the assertion was true for the wrong reason, which is the same defect
      // as the dead counter it replaced.
      let ended = 0;
      let subscribed = false;
      wrapPipelineMod.runWrapPipeline = async () => {
        const { runId } = sessions.getWrapRunStatus('prime-test');
        const sub = wrapRunRegistry.subscribe('prime-test', runId, {
          onEvent: () => {},
          onEnd: () => { ended += 1; }
        });
        subscribed = sub.ok;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };
      // A throw in the reporting, not in the pipeline: the wrap itself ran.
      wrapDefaultPipelineMod.wrapShape = () => { throw new Error('reporting exploded'); };

      try {
        // The run is detached from any request now (the wrap POST answers 202),
        // so a throw has no caller to reject to: `triggerWrap` resolves with the
        // outcome the registry recorded, and the two must agree.
        const outcome = await sessions.triggerWrap('prime-test');
        assert.equal(outcome.ok, false);
        assert.match(outcome.error, /reporting threw/);

        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.result.error, outcome.error, 'the caller and the registry report the same outcome');
        assert.equal(status.running, false, 'the slot must not outlive the run');
        assert.ok(status.result && /reporting threw/.test(status.result.error),
          'and the recorded outcome names the reporting failure, not a wrap failure');
        assert.equal(subscribed, true,
          'the fixture must actually attach to the run under test, or this measures nothing');
        assert.equal(ended, 1,
          'the finally-path finish must end the open stream subscriber — a socket that '
          + 'outlives its run waits forever for a terminal frame that never comes');

        // A new wrap is not locked out.
        wrapDefaultPipelineMod.wrapShape = realShape;
        wrapPipelineMod.runWrapPipeline = async () => (
          { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null }
        );
        const retry = await sessions.triggerWrap('prime-test');
        assert.equal(retry.ok, true);
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapDefaultPipelineMod.wrapShape = realShape;
        wrapRunRegistry._resetForTests();
      }
    });

    it('startWrap returns the claimed run before the pipeline finishes, and done carries its outcome', async () => {
      // The wrap POST answers 202 from this call. If it awaited the pipeline the
      // browser would again learn the run's id only when the run was over — the
      // frozen-drawer-on-Retry shape.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'start-wrap-detached' });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realRun = wrapPipelineMod.runWrapPipeline;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      wrapPipelineMod.runWrapPipeline = async () => {
        await gate;
        return { ok: false, blockedAt: 'test', results: [], commitSha: null, summary: null, error: null };
      };
      try {
        const started = sessions.startWrap('prime-test');
        assert.equal(started.ok, true);
        assert.match(started.runId, /^[0-9a-f]{32}$/);
        const live = sessions.getWrapRunStatus('prime-test');
        assert.equal(live.running, true, 'the run is claimed and still running when startWrap returns');
        assert.equal(live.runId, started.runId);

        const second = sessions.startWrap('prime-test');
        assert.equal(second.ok, false);
        assert.equal(second.code, 'WRAP_IN_PROGRESS');
        assert.equal(second.done, undefined, 'a refusal claims nothing, so it has nothing to wait on');

        release();
        const outcome = await started.done;
        assert.equal(outcome.runId, started.runId);
        assert.equal(outcome.pipelineResult.blockedAt, 'test');
        assert.equal(sessions.getWrapRunStatus('prime-test').running, false);
      } finally {
        release();
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('startWrap refuses without claiming when there is no project or no active session', () => {
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const noProject = sessions.startWrap('no-such-project-start-wrap');
      assert.equal(noProject.ok, false);
      assert.match(noProject.error, /not found/);
      assert.equal(wrapRunRegistry.get('no-such-project-start-wrap').runId, null);
    });

    it('a throw BEFORE the pipeline runs still settles the run, and says nothing was committed', async () => {
      // The version record and the resume decision run after the claim. While
      // the POST awaited the pipeline, a throw there surfaced as a 500; with the
      // run detached it would strand the slot and reject with nobody listening.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({ projectId: project.id, engineId: 'claude', tmuxSession: 'start-wrap-prepipeline-throw' });
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const wrapRunRegistry = require('../lib/wrap-run-registry');
      wrapRunRegistry._resetForTests();
      const realResume = wrapPipelineMod.resumableContentResults;
      const realRun = wrapPipelineMod.runWrapPipeline;
      let pipelineCalls = 0;
      wrapPipelineMod.resumableContentResults = () => { throw new Error('resume exploded'); };
      wrapPipelineMod.runWrapPipeline = async () => {
        pipelineCalls += 1;
        return { ok: true, blockedAt: null, results: [], commitSha: null, summary: null, error: null };
      };
      try {
        const started = sessions.startWrap('prime-test');
        assert.equal(started.ok, true);
        const outcome = await started.done;
        assert.equal(outcome.ok, false);
        assert.match(outcome.error, /before its pipeline ran/);
        assert.equal(pipelineCalls, 0);
        const status = sessions.getWrapRunStatus('prime-test');
        assert.equal(status.running, false, 'the slot is released');
        assert.equal(status.result.error, outcome.error);
      } finally {
        wrapPipelineMod.resumableContentResults = realResume;
        wrapPipelineMod.runWrapPipeline = realRun;
        wrapRunRegistry._resetForTests();
      }
    });

    it('forwards triggerWrap options to runWrapPipeline (#139 Chunk 10)', async () => {
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-pipeline-options-test'
      });

      // Capture the options the runner receives by patching the module
      // export. The runner's full execution is exercised in
      // wrap-pipeline tests; here we only pin the options-threading
      // contract introduced in Chunk 10.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const realRun = wrapPipelineMod.runWrapPipeline;
      let receivedOptions;
      wrapPipelineMod.runWrapPipeline = async (projectName, options) => {
        receivedOptions = options;
        return {
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: null,
          summary: null,
          error: null
        };
      };

      try {
        // `keepSessionRunning` (#1558) also keeps the session for the next call.
        const opts = {
          skipTests: true,
          prHandling: { '42': 'merge' },
          keepSessionRunning: true
        };
        await sessions.triggerWrap('prime-test', opts);
        // #583 amended the threading contract: user options pass through
        // unchanged, PLUS server-owned keys ride along — the wrap-run
        // registry's progress hook, (#1404) the server's own record of what a
        // Retry may reuse, (#1707) the registry's cancel hooks, and (#1708) the
        // source of the resolved keep-running answer. Nothing else.
        const { onStepEvent, resumeFrom, wrapRunId, admitStep, isCancelRequested, controlGate, keepSource, ...userOptions } = receivedOptions;
        assert.deepEqual(userOptions, opts,
          'user options must reach runWrapPipeline unchanged');
        assert.equal(typeof onStepEvent, 'function', 'has onStepEvent');
        assert.equal(resumeFrom, null, 'no blocked predecessor for this session, so nothing to reuse');
        assert.equal(typeof admitStep, 'function', 'has the cancel admission hook');
        assert.equal(typeof isCancelRequested, 'function', 'has the cancel read');
        assert.equal(typeof controlGate, 'function', 'has the #1861 control gate');
        assert.equal(keepSource, 'request', 'the request decided keep-running');

        // Omitted options still reach the runner carrying ONLY the server's
        // keys — no user keys invented.
        receivedOptions = 'sentinel-not-set';
        await sessions.triggerWrap('prime-test');
        assert.deepEqual(Object.keys(receivedOptions).sort(),
          ['admitStep', 'controlGate', 'isCancelRequested', 'keepSessionRunning', 'keepSource', 'onStepEvent', 'resumeFrom', 'wrapRunId'],
          'omitted options add only the #583/#185 progress hook, the #1404 resume record, the #1585 run id, '
            + 'the #1707 cancel hooks and the #1708 resolved keep-running answer');
        assert.equal(receivedOptions.keepSessionRunning, false, 'resolved to the default: end the session');
        assert.equal(receivedOptions.keepSource, 'default');

        // That wrap finished and ended the session (#1558); start another.
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'trigger-wrap-pipeline-options-test-2'
        });
        receivedOptions = 'sentinel-not-set';

        // A caller-supplied hook (an HTTP body can only carry JSON,
        // but defend the seam) can never displace the registry hook.
        await sessions.triggerWrap('prime-test', { onStepEvent: 'not-a-function' });
        assert.equal(typeof receivedOptions.onStepEvent, 'function',
          'caller options must not override the registry progress hook');
      } finally {
        wrapPipelineMod.runWrapPipeline = realRun;
      }
    });

    it('wrapV2 absent from projConfig (older on-disk state) routes to the pipeline', async () => {
      // Older project.json files written before #139 don't carry a
      // `wrapV2` field. The retired flag is no longer consulted at all,
      // so absence-of-flag runs the pipeline like everything else.
      const wrapPipelineMod = require('../lib/wrap-pipeline');
      const originalRun = wrapPipelineMod.runWrapPipeline;
      wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

      const project = store.projects.getByName('prime-test');
      const cfgPath = path.join(project.path, '.tangleclaw', 'project.json');
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      // Persist a config that explicitly OMITS wrapV2.
      const cfgNoFlag = JSON.parse(JSON.stringify(store.projectConfig.load(project.path)));
      delete cfgNoFlag.wrapV2;
      fs.writeFileSync(cfgPath, JSON.stringify(cfgNoFlag, null, 2));

      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'trigger-wrap-pipeline-absent-test'
      });

      try {
        const result = await sessions.triggerWrap('prime-test');
        // The pipeline ran → no tmux command sent; pipelineResult present.
        assert.equal(sentCommand, null, 'the pipeline path must not send any tmux command');
        assert.ok(result.pipelineResult, 'absent wrapV2 must run the pipeline');
      } finally {
        wrapPipelineMod.runWrapPipeline = originalRun;
      }
    });

    // #139 Chunk 11a — session-lifecycle transition. A successful
    // wrap that produced a commit ends the session record (status
    // 'wrapped'), kills tmux, releases doc locks, and clears caches —
    // symmetric with the legacy `completeWrap` teardown minus
    // `_autoCommitIfDirty` (the pipeline's commit step already flushed). Since
    // #1558 a finished run ends the session whether or not it committed,
    // unless the operator kept it; halted and thrown runs leave it active.
    describe('wrap lifecycle transition (#139 Chunk 11a)', () => {
      let wrapPipelineMod;
      let originalRun;
      let originalKill;
      let originalReleaseBySession;
      let killCalls;
      let releaseCalls;

      beforeEach(() => {
        wrapPipelineMod = require('../lib/wrap-pipeline');
        originalRun = wrapPipelineMod.runWrapPipeline;
        originalKill = tmux.killSession;
        originalReleaseBySession = store.documentLocks.releaseBySession;
        killCalls = [];
        releaseCalls = [];
        tmux.killSession = (name) => { killCalls.push(name); };
        store.documentLocks.releaseBySession = (sid) => { releaseCalls.push(sid); return 0; };

        const project = store.projects.getByName('prime-test');
      });

      afterEach(() => {
        wrapPipelineMod.runWrapPipeline = originalRun;
        tmux.killSession = originalKill;
        store.documentLocks.releaseBySession = originalReleaseBySession;
      });

      /**
       * Stub runWrapPipeline to return a fixed result so the test can
       * pin the lifecycle behavior without exercising real step handlers.
       */
      function stubPipeline(result) {
        wrapPipelineMod.runWrapPipeline = async () => result;
      }

      it('ok + commitSha → wraps the session and runs full teardown', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-ok'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'memory-update', kind: 'ai-content', status: 'done',
              output: { parsedFields: { summary: 'wrapped via the pipeline' } }, blockers: [] }
          ],
          commitSha: 'abc123',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);

        const active = store.sessions.getActive(project.id);
        assert.equal(active, null, 'session must no longer be active');

        // getLatest orders by started_at DESC; sessions created in the
        // same second tie. Find this test's wrapped record by id.
        const wrappeds = store.sessions.list(project.id, { status: 'wrapped', limit: 100 });
        const wrapped = wrappeds.find((s) => s.id === session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.status, 'wrapped');
        assert.equal(wrapped.wrapSummary, 'wrapped via the pipeline');
        assert.deepEqual(killCalls, ['wrap-pipeline-lifecycle-ok'], 'tmux session killed');
        assert.deepEqual(releaseCalls, [session.id], 'doc locks released for this session');
        assert.equal(result.lifecycleCompleted, true, 'and it says the record was written');
      });

      it('ok + commitSha but the session was killed mid-wrap → reports no lifecycle', async () => {
        // The pipeline runs for minutes and the operator can press Kill inside
        // that window, so the row it started against can end before it finishes.
        // The transition map then refuses the wrap and NOTHING is written — so
        // `lifecycleCompleted` must be derived from that write rather than
        // asserted beside it, or the only record of the wrap says the opposite
        // of what happened.
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-raced'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'memory-update', kind: 'ai-content', status: 'done',
              output: { parsedFields: { summary: 'wrapped via the pipeline' } }, blockers: [] }
          ],
          commitSha: 'abc123',
          summary: null,
          error: null
        });
        // Kill it while the pipeline is "running" — the real window.
        wrapPipelineMod.runWrapPipeline = async () => {
          store.sessions.kill(session.id, 'operator pressed Kill mid-wrap');
          return {
            ok: true, blockedAt: null, commitSha: 'abc123', summary: null, error: null,
            results: [
              { stepId: 'memory-update', kind: 'ai-content', status: 'done',
                output: { parsedFields: { summary: 'wrapped via the pipeline' } }, blockers: [] }
            ]
          };
        };

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true, 'the PIPELINE succeeded — that part is true');
        assert.equal(result.lifecycleCompleted, false,
          'but no session record was written, and the result must say so');

        const row = store.sessions.get(session.id);
        assert.equal(row.status, 'killed');
        assert.equal(row.wrapSummary, null, 'a refused wrap records no summary');
      });

      // #1558 changed this contract: a finished run with nothing to commit is a
      // completed wrap (the session's work merged by PR first, or the wrap's
      // writes are ignored), so it ends the session like a committed one.
      it('ok + null commitSha (nothing to commit) → wraps the session and runs full teardown', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-clean'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: null,
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);
        assert.equal(result.lifecycleCompleted, true);
        assert.equal(store.sessions.getActive(project.id), null, 'session must no longer be active');
        assert.equal(findWrappedById(project.id, session.id).status, 'wrapped');
        assert.deepEqual(killCalls, ['wrap-pipeline-lifecycle-clean'], 'tmux session killed');
        assert.deepEqual(releaseCalls, [session.id], 'doc locks released for this session');
      });

      it('ok + keepSessionRunning → session stays active, with or without a commit', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-kept'
        });

        for (const commitSha of [null, 'abc123']) {
          stubPipeline({ ok: true, blockedAt: null, results: [], commitSha, summary: null, error: null });
          const result = await sessions.triggerWrap('prime-test', { keepSessionRunning: true });
          assert.equal(result.ok, true);
          assert.equal(result.lifecycleCompleted, false);
          assert.equal(result.sessionKept, true);
          assert.equal(store.sessions.getActive(project.id).id, session.id, 'session must remain active when kept');
        }
        assert.deepEqual(killCalls, [], 'tmux not killed when the session is kept');
        assert.deepEqual(releaseCalls, [], 'doc locks not released when the session is kept');
      });

      it('halted (!ok) → session stays active', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-halted'
        });

        stubPipeline({
          ok: false,
          blockedAt: 'commit',
          results: [
            { stepId: 'commit', kind: 'commit', status: 'blocked', output: null, blockers: ['pre-commit hook rejected'] }
          ],
          // Commit step that blocked never set its own output.commitSha
          // but the runner could theoretically have surfaced one from a
          // prior step. Pin: a halt always preserves the session.
          commitSha: 'abc123',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, false);
        const active = store.sessions.getActive(project.id);
        assert.ok(active, 'session must remain active on halted wrap');
        assert.deepEqual(killCalls, [], 'tmux not killed on halted wrap');
      });

      it('runner thrown → session stays active', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-thrown'
        });

        wrapPipelineMod.runWrapPipeline = async () => { throw new Error('boom'); };

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, false);
        assert.ok(result.error.includes('boom'));
        const active = store.sessions.getActive(project.id);
        assert.ok(active, 'session must remain active when the runner throws');
        assert.deepEqual(killCalls, [], 'tmux not killed when the runner throws');
      });

      /**
       * Find this test's just-wrapped session record by id. `getLatest`
       * ties on `started_at` when sessions are created in the same
       * second, so we list by status and pick by id.
       */
      function findWrappedById(projectId, sessionId) {
        const wrappeds = store.sessions.list(projectId, { status: 'wrapped', limit: 200 });
        return wrappeds.find((s) => s.id === sessionId);
      }

      it('summary: parsedFields.summary wins over capturedText', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-summary-parsed'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            // First result has capturedText only — would be a fallback hit.
            { stepId: 'changelog-update', kind: 'ai-content', status: 'done',
              output: { capturedText: 'raw text' }, blockers: [] },
            // Second result has parsedFields.summary — should win.
            { stepId: 'memory-update', kind: 'ai-content', status: 'done',
              output: { parsedFields: { summary: 'parsed summary text' } }, blockers: [] }
          ],
          commitSha: 'abc123',
          summary: null,
          error: null
        });

        await sessions.triggerWrap('prime-test');
        const wrapped = findWrappedById(project.id, session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.wrapSummary, 'parsed summary text');
      });

      it('summary: capturedText is fallback when no parsedFields.summary', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-summary-captured'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'changelog-update', kind: 'ai-content', status: 'done',
              output: { capturedText: 'just captured text' }, blockers: [] }
          ],
          commitSha: 'def456',
          summary: null,
          error: null
        });

        await sessions.triggerWrap('prime-test');
        const wrapped = findWrappedById(project.id, session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.wrapSummary, 'just captured text');
      });

      it('summary: null when no step output carries summary signal', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-summary-null'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [
            { stepId: 'commit', kind: 'commit', status: 'done', output: { commitSha: 'abc' }, blockers: [] }
          ],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        await sessions.triggerWrap('prime-test');
        const wrapped = findWrappedById(project.id, session.id);
        assert.ok(wrapped, 'wrapped session record must exist');
        assert.equal(wrapped.wrapSummary, null);
      });

      it('tmux.killSession failure is non-fatal — session still wraps', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-tmux-throws'
        });

        tmux.killSession = () => { throw new Error('tmux gone'); };

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);
        const active = store.sessions.getActive(project.id);
        assert.equal(active, null, 'session must still be wrapped despite tmux.killSession throwing');
        assert.deepEqual(releaseCalls.length, 1, 'doc-lock release still attempted after tmux failure');
      });

      it('store.sessions.wrap failure is non-fatal — teardown still runs', async () => {
        const project = store.projects.getByName('prime-test');
        const session = store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-wrap-throws'
        });

        // Stub store.sessions.wrap to throw — verifies the helper's
        // try/catch isolates the wrap call from the rest of teardown.
        const originalWrap = store.sessions.wrap;
        store.sessions.wrap = () => { throw new Error('wrap update boom'); };

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        try {
          const result = await sessions.triggerWrap('prime-test');
          // The runner returned ok:true so _runClaimedWrap also returns
          // ok:true — the wrap-update throw is swallowed inside the
          // teardown helper and surfaces only via log.warn.
          assert.equal(result.ok, true);
          assert.deepEqual(killCalls.length, 1, 'tmux kill still attempted after wrap-update failure');
          assert.deepEqual(releaseCalls.length, 1, 'doc-lock release still attempted after wrap-update failure');
        } finally {
          store.sessions.wrap = originalWrap;
          // Drain the still-active row so afterEach's cleanup doesn't trip.
          const active = store.sessions.getActive(project.id);
          if (active) originalWrap(active.id, 'test cleanup');
          else originalWrap(session.id, 'test cleanup');
        }
      });

      it('second triggerWrap after a successful wrap returns "No active session"', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-idempotent'
        });

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'first-sha',
          summary: null,
          error: null
        });

        const first = await sessions.triggerWrap('prime-test');
        assert.equal(first.ok, true, 'first wrap succeeds');

        // Second invocation: session is no longer active, so the
        // entry-point pre-check rejects before reaching the runner.
        // Pins the idempotency contract at the call-site level.
        const callCountBefore = killCalls.length;
        const second = await sessions.triggerWrap('prime-test');
        assert.equal(second.ok, false);
        assert.ok(second.error && second.error.includes('No active session'),
          'second wrap returns no-active-session error');
        assert.equal(killCalls.length, callCountBefore,
          'tmux kill must not run a second time');
      });

      it('releaseBySession failure is non-fatal — session still wraps', async () => {
        const project = store.projects.getByName('prime-test');
        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-lifecycle-locks-throw'
        });

        store.documentLocks.releaseBySession = () => { throw new Error('lock release boom'); };

        stubPipeline({
          ok: true,
          blockedAt: null,
          results: [],
          commitSha: 'abc',
          summary: null,
          error: null
        });

        const result = await sessions.triggerWrap('prime-test');
        assert.equal(result.ok, true);
        const active = store.sessions.getActive(project.id);
        assert.equal(active, null, 'session must still be wrapped despite releaseBySession throwing');
        assert.deepEqual(killCalls.length, 1, 'tmux kill still attempted after lock-release failure');
      });
    });

    // The two wrap teardowns emit the same messages, and both can touch one
    // session in a single wrap, so `path` in the structured context is the only
    // thing in the log that says which finalizer ran. Derived from the function
    // bodies rather than a list of today's strings: a log line added later is
    // covered the moment it is written, which a roster of known messages is not.
    describe('every wrap-teardown log line names its path', () => {
      const SRC = fs.readFileSync(require.resolve('../lib/sessions.js'), 'utf8');

      /**
       * Every `log.*(...)` call in a body, each sliced to its balanced close.
       * @param {string} body - A function body.
       * @returns {string[]} The call expressions.
       */
      const logCalls = (body) => {
        const out = [];
        for (let i = body.indexOf('log.'); i !== -1; i = body.indexOf('log.', i + 1)) {
          const open = body.indexOf('(', i);
          let depth = 0;
          for (let j = open; j < body.length; j++) {
            if (body[j] === '(') depth++;
            else if (body[j] === ')' && --depth === 0) { out.push(body.slice(i, j + 1)); break; }
          }
        }
        return out;
      };

      for (const [fn, path] of [['_completePipelineWrap', 'pipeline'], ['completeWrap', 'finalize']]) {
        it(`${fn} stamps path: '${path}' on all of them`, () => {
          const calls = logCalls(liftBody(SRC, `function ${fn}(`));
          assert.ok(calls.length > 0, `${fn} must emit log lines for this to pin anything`);
          for (const call of calls) {
            assert.match(call, new RegExp(`path: '${path}'`),
              `this ${fn} log line does not say which teardown it came from: ${call.slice(0, 90)}`);
          }
        });
      }
    });

    // Retirement pins for the `wrapV2` flag itself — the flag is no
    // longer seeded into fresh configs, and a fresh project (no on-disk
    // config at all) runs the pipeline. The legacy-opt-out byte-equal
    // NL-prompt pins that lived here asserted deleted behavior and were
    // consolidated into the opt-out-retired pins earlier in this block.
    describe('wrapV2 flag retired', () => {
      it('DEFAULT_PROJECT_CONFIG no longer carries a wrapV2 key', () => {
        assert.equal('wrapV2' in store.DEFAULT_PROJECT_CONFIG, false,
          'the retired flag must not be re-seeded into project configs');
      });

      it('a fresh project (no on-disk config) runs the pipeline', async () => {
        const wrapPipelineMod = require('../lib/wrap-pipeline');
        const originalRun = wrapPipelineMod.runWrapPipeline;
        wrapPipelineMod.runWrapPipeline = async () => EMPTY_PIPELINE_RESULT;

        const project = store.projects.getByName('prime-test');

        // Wipe any prior project.json so this test asserts the
        // fresh-project path.
        const cfgPath = path.join(project.path, '.tangleclaw', 'project.json');
        if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);

        store.sessions.start({
          projectId: project.id,
          engineId: 'claude',
          tmuxSession: 'wrap-pipeline-default-fresh-test'
        });

        try {
          const result = await sessions.triggerWrap('prime-test');
          assert.equal(sentCommand, null, 'the pipeline path must not send any tmux command');
          assert.ok(result.pipelineResult, 'fresh project must run the pipeline');
        } finally {
          wrapPipelineMod.runWrapPipeline = originalRun;
        }
      });
    });
  });


  describe('wrap state persistence (#91)', () => {
    let sessions;
    const tmux = require('../lib/tmux');
    let originalHasSession, originalCapturePane, originalKillSession, originalProbeSession;

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalCapturePane = tmux.capturePane;
      originalKillSession = tmux.killSession;
      originalProbeSession = tmux.probeSession;
      tmux.hasSession = () => true;
      // The wrapping path asks `probeSession`, not `hasSession` (#908) — the
      // seam moved when the branch learned to distinguish "tmux said the pane is
      // gone" from "tmux never answered". Re-pointed, not relaxed: this stub
      // still means exactly what `hasSession = () => true` meant, an ANSWERED
      // liveness of true.
      tmux.probeSession = () => ({ live: true, answered: true, cause: null });
      tmux.capturePane = () => ['line1', 'line2', 'line3'];
      tmux.killSession = () => {};
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.capturePane = originalCapturePane;
      tmux.killSession = originalKillSession;
      tmux.probeSession = originalProbeSession;
      // Cleanup live sessions
      const project = store.projects.getByName('prime-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('getSessionStatus keeps reporting a session that is mid-wrap as live', () => {
      // The wrap runs for minutes and the session page polls throughout it. The
      // row stays `active` for the duration, so the read must keep saying the
      // session is there — a read that went `active: false` mid-wrap would make
      // the page declare the session over while the pipeline was still running.
      const project = store.projects.getByName('prime-test');
      store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'wrap-stays-active-test'
      });

      const status = sessions.getSessionStatus('prime-test');
      assert.equal(status.active, true);
      assert.equal(status.wrapping, undefined,
        'this route reports no wrap state at all — the run registry is where a '
        + 'running pipeline lives, and wiring the card to it is #1034 chunk 02');
    });

    it('does not export WRAP_TIMEOUT_MS or _wrapStartTimes — server-side timeout removed', () => {
      assert.equal(sessions.WRAP_TIMEOUT_MS, undefined);
      assert.equal(sessions._wrapStartTimes, undefined);
    });
  });


  describe('getSessionHistory', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.getSessionHistory('nonexistent');
      assert.deepEqual(result.sessions, []);
      assert.ok(result.error.includes('not found'));
    });

    it('returns session history for known project', () => {
      const result = sessions.getSessionHistory('prime-test');
      assert.ok(result.sessions.length > 0);
      assert.ok(result.total > 0);
      assert.equal(result.error, null);
    });

    it('respects limit option', () => {
      const result = sessions.getSessionHistory('prime-test', { limit: 1 });
      assert.equal(result.sessions.length, 1);
    });

    it('history entries have expected fields', () => {
      const result = sessions.getSessionHistory('prime-test');
      const entry = result.sessions[0];
      assert.ok('id' in entry);
      assert.ok('engine' in entry);
      assert.ok('startedAt' in entry);
      assert.ok('status' in entry);
    });
  });
});
