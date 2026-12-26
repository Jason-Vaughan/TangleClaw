'use strict';

const { describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { installSessionsSandbox } = require('./helpers/store-sandbox');

describe('sessions — launchSession variants', () => {
  const sandbox = installSessionsSandbox();


  describe('launchSession validation', () => {
    let sessions;

    before(() => {
      sessions = require('../lib/sessions');
    });

    it('returns error for unknown project', () => {
      const result = sessions.launchSession('nonexistent');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('not found'));
    });

    it('returns error for archived project', () => {
      const projDir = path.join(sandbox.projectsDir, 'archived-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({
        name: 'archived-proj',
        path: projDir,
        engine: 'claude'
      });
      store.projects.archive(proj.id);

      const result = sessions.launchSession('archived-proj');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('archived'));
    });

    it('returns error for unavailable engine', () => {
      // An engine whose profile EXISTS but whose binary is not on this
      // machine. genesis (the old fixture) was retired in #458, and every
      // remaining bundled engine may legitimately be installed on a dev
      // box — so pin the case with a custom profile whose `which` target
      // cannot exist.
      store.engines.save({
        id: 'tc-test-unavailable',
        name: 'Unavailable Test Engine',
        command: 'tc-definitely-missing-binary',
        interactionModel: 'session',
        configFormat: { filename: null, syntax: null, generator: null },
        detection: { strategy: 'which', target: 'tc-definitely-missing-binary' },
        launch: { shellCommand: 'tc-definitely-missing-binary', args: [], env: {} },
        capabilities: {}
      });
      const projDir = path.join(sandbox.projectsDir, 'bad-engine');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({
        name: 'bad-engine',
        path: projDir,
        engine: 'tc-test-unavailable'
      });

      const result = sessions.launchSession('bad-engine');
      assert.equal(result.session, null);
      assert.ok(result.error.includes('not available'));
    });
  });


  describe('launchSessionAsync (#3216 Pillar 2)', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    const profileReconciler = require('../lib/profile-reconciler');
    let sessions;
    let originalHasSession;
    let originalCreateSession;
    let originalDetectEngine;
    let originalSnapshotExistingSessionIdsAsync;

    before(() => {
      sessions = require('../lib/sessions');
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalCreateSession = tmux.createSession;
      originalDetectEngine = enginesModule.detectEngine;
      originalSnapshotExistingSessionIdsAsync = profileReconciler.snapshotExistingSessionIdsAsync;
      // Same stubbing `describe('silent prime delivery (#103)')` uses — no
      // real tmux process, no real engine binary, so the DEFERRED launch
      // this suite flushes actually completes fast and deterministically.
      // `hasSession: () => false` matters here specifically — unlike that
      // suite's own per-test `name === '<fixed project>'` stub, this one
      // covers several different project names, and launchSession's own
      // "is this tmux name already taken" check (lib/sessions.js:1375)
      // hits the REAL tmux binary (a 5s timeout per call) for any name
      // this stub does not already claim.
      tmux.hasSession = () => false;
      tmux.createSession = () => true;
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.createSession = originalCreateSession;
      enginesModule.detectEngine = originalDetectEngine;
      profileReconciler.snapshotExistingSessionIdsAsync = originalSnapshotExistingSessionIdsAsync;
    });

    it('returns {accepted: false} synchronously for an unknown project, same message as launchSession', () => {
      const result = sessions.launchSessionAsync('nonexistent-async');
      assert.equal(result.accepted, false);
      assert.ok(result.error.includes('not found'));
    });

    it('returns {accepted: false} synchronously for an archived project', () => {
      const projDir = path.join(sandbox.projectsDir, 'archived-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'archived-async-proj', path: projDir, engine: 'claude' });
      store.projects.archive(proj.id);
      const result = sessions.launchSessionAsync('archived-async-proj');
      assert.equal(result.accepted, false);
      assert.ok(result.error.includes('archived'));
    });

    it('returns {accepted: false} synchronously when a session is already active, without running the deferred launch', async () => {
      const projDir = path.join(sandbox.projectsDir, 'already-active-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'already-active-async-proj', path: projDir, engine: 'claude' });
      const launched = sessions.launchSession('already-active-async-proj');
      assert.equal(launched.error, null, 'the synchronous launch that sets up this test must itself succeed');
      try {
        const result = sessions.launchSessionAsync('already-active-async-proj');
        assert.equal(result.accepted, false);
        assert.ok(result.error.includes('already active'));
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('accepts immediately ({accepted: true, async: true, status: "starting"}) and the deferred launchSession actually runs once flushed', async () => {
      const projDir = path.join(sandbox.projectsDir, 'accepted-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'accepted-async-proj', path: projDir, engine: 'claude' });
      try {
        const before = store.sessions.getActive(proj.id);
        assert.equal(before, null, 'nothing active yet');
        const result = sessions.launchSessionAsync('accepted-async-proj');
        assert.deepEqual(
          { accepted: result.accepted, async: result.async, status: result.status, project: result.project },
          { accepted: true, async: true, status: 'starting', project: 'accepted-async-proj' }
        );
        assert.ok(result.requestedAt, 'carries a requestedAt timestamp');
        // Nothing has launched yet -- this call returned before the
        // deferred setImmediate() has had a chance to run at all.
        assert.equal(store.sessions.getActive(proj.id), null, 'still nothing active immediately after the call returns');
        await new Promise((resolve) => setImmediate(resolve));
        const after = store.sessions.getActive(proj.id);
        assert.ok(after, 'the deferred launchSession call actually ran and created a real session');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R2 BLOCKING 2: two back-to-back calls for the SAME project in the same tick -- the first is accepted, the second is refused 409-shaped before the first\'s deferred launch ever runs', async () => {
      const projDir = path.join(sandbox.projectsDir, 'single-flight-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'single-flight-async-proj', path: projDir, engine: 'claude' });
      try {
        const first = sessions.launchSessionAsync('single-flight-async-proj');
        // Still in the SAME tick: launchSession's own `setImmediate` has
        // not run yet, so store.sessions.getActive would still read null
        // here too -- the ONLY thing that can tell these two calls apart
        // is the in-flight claim, not the session row.
        const second = sessions.launchSessionAsync('single-flight-async-proj');
        assert.equal(first.accepted, true, 'the first caller wins the claim');
        assert.equal(second.accepted, false, 'the second caller, same tick, is refused');
        assert.equal(second.code, 'ALREADY_STARTING');
        assert.equal(second.error, 'Session is already starting for this project');
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(store.sessions.getActive(proj.id), 'exactly one deferred launch actually ran');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R2 BLOCKING 2: the in-flight claim is released once the deferred launch settles, so a LATER call (not same-tick) succeeds normally', async () => {
      const projDir = path.join(sandbox.projectsDir, 'single-flight-later-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'single-flight-later-proj', path: projDir, engine: 'claude' });
      try {
        const first = sessions.launchSessionAsync('single-flight-later-proj');
        assert.equal(first.accepted, true);
        await new Promise((resolve) => setImmediate(resolve));
        const active = store.sessions.getActive(proj.id);
        assert.ok(active, 'the first deferred launch completed');
        store.sessions.kill(active.id, 'test cleanup, mid-test');
        const second = sessions.launchSessionAsync('single-flight-later-proj');
        assert.equal(second.accepted, true, 'the claim was released once the first deferred launch settled');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R2 WebUI continuation gap: onDeferredResult is called with the deferred launchSession call\'s own return value once it settles', async () => {
      const projDir = path.join(sandbox.projectsDir, 'deferred-callback-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'deferred-callback-async-proj', path: projDir, engine: 'claude' });
      try {
        const calls = [];
        const result = sessions.launchSessionAsync('deferred-callback-async-proj', {}, (deferredResult) => calls.push(deferredResult));
        assert.equal(result.accepted, true);
        assert.deepEqual(calls, [], 'not called yet -- the deferred launch has not run');
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(calls.length, 1, 'called exactly once, with the deferred launchSession call\'s own result');
        assert.equal(calls[0].error, null);
        assert.ok(calls[0].session, 'the real launchSession return value, not a placeholder');
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R3 BLOCKING 1: an ordinary launch (no model override) no longer synchronously scans this engine\'s entire session history, leaving an independent timer scheduled alongside it essentially unskewed', async () => {
      const projDir = path.join(sandbox.projectsDir, 'event-loop-responsive-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'event-loop-responsive-proj', path: projDir, engine: 'claude' });
      try {
        // An independent timer, scheduled right alongside the async launch.
        // Its OWN firing delay is the signal: under the OLD unconditional
        // lib/profile-reconciler.js#snapshotExistingSessionIds scan (~9s,
        // scaling with this engine's real session history), a deferred
        // launchSession call running inside the same single-threaded event
        // loop would have skewed this 50ms timer by nearly that whole
        // amount. Fixed (the scan is skipped entirely with no model
        // override), the skew should be negligible.
        const scheduledAt = Date.now();
        let firedAt = null;
        const independentTimer = setTimeout(() => { firedAt = Date.now(); }, 50);
        await new Promise((resolve) => {
          sessions.launchSessionAsync('event-loop-responsive-proj', {}, resolve);
        });
        // The deferred launch has now settled; give the independent timer
        // a moment to fire too, if it somehow hasn't already.
        await new Promise((resolve) => setTimeout(resolve, 100));
        clearTimeout(independentTimer);
        assert.ok(firedAt, 'the independent timer fired at all');
        const skewMs = firedAt - scheduledAt - 50;
        assert.ok(skewMs < 2000, `the independent timer's own 50ms delay must not be skewed by anywhere near the old ~9s cost (measured skew: ${skewMs}ms)`);
      } finally {
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R3: a launch that DOES request a model override still computes the real exclude-set (this fix narrows WHEN the scan runs, never what it returns when it does run)', async () => {
      const projDir = path.join(sandbox.projectsDir, 'model-override-async-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const proj = store.projects.create({ name: 'model-override-async-proj', path: projDir, engine: 'claude' });
      // #3349: the real scan reads `$CLAUDE_CONFIG_DIR/projects` (else
      // `~/.claude/projects`), the whole tree. Pointed at the operator's own
      // history this test read every transcript on the host (gigabytes on a
      // fleet machine), and its duration -- and so its bound below -- was a
      // fact about that host, not about the code. A fixture history holds
      // one transcript from this project and one from another, so the scan
      // the launch really runs can be checked for exactly what it returns.
      const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-claude-home-'));
      const transcripts = path.join(claudeHome, 'projects', 'fixture-encoded-dir');
      fs.mkdirSync(transcripts, { recursive: true });
      const ownId = 'aaaaaaaa-0000-4000-8000-000000000001';
      fs.writeFileSync(path.join(transcripts, `${ownId}.jsonl`), `${JSON.stringify({ type: 'user', cwd: projDir })}\n`);
      fs.writeFileSync(path.join(transcripts, 'bbbbbbbb-0000-4000-8000-000000000002.jsonl'), `${JSON.stringify({ type: 'user', cwd: path.join(os.tmpdir(), 'another-project') })}\n`);
      const savedClaudeHome = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = claudeHome;
      // A call-through spy: the real scan runs unchanged; this only records
      // what it was asked and what it returned.
      const realSnapshot = profileReconciler.snapshotExistingSessionIdsAsync;
      const scans = [];
      profileReconciler.snapshotExistingSessionIdsAsync = async (...args) => {
        const ids = await realSnapshot(...args);
        scans.push({ args, ids: [...ids] });
        return ids;
      };
      try {
        const calls = [];
        sessions.launchSessionAsync('model-override-async-proj', { model: 'claude-opus-5-5' }, (r) => calls.push(r));
        // Flush until the deferred call (which genuinely needs the real
        // scan for this path) settles. R4: the pre-scan itself yields every
        // 20 files (snapshotExistingSessionIdsAsync) -- poll with a
        // wall-clock bound instead of a fixed tick count.
        const deadline = Date.now() + 20000;
        while (calls.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(calls.length, 1, 'the deferred launch eventually completed');
        assert.equal(calls[0].error, null);
        assert.equal(scans.length, 1, 'a model override runs the real exclude-set scan, once');
        assert.deepEqual(scans[0].args.slice(0, 2), [projDir, 'claude'], 'for this project and its engine');
        assert.deepEqual(scans[0].ids, [ownId], 'and it returns exactly this project\'s own existing transcript, never another project\'s');
      } finally {
        profileReconciler.snapshotExistingSessionIdsAsync = realSnapshot;
        if (savedClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedClaudeHome;
        fs.rmSync(claudeHome, { recursive: true, force: true });
        const active = store.sessions.getActive(proj.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('R5: a target rotation becoming unsettled DURING the async snapshot wait fences deferred launchSession admission', async () => {
      const projDir = path.join(sandbox.projectsDir, 'snapshot-rotation-race-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const project = store.projects.create({ name: 'snapshot-rotation-race-proj', path: projDir, engine: 'claude' });
      let snapshotStartedResolve;
      const snapshotStarted = new Promise((resolve) => { snapshotStartedResolve = resolve; });
      let releaseSnapshot;
      const snapshotBarrier = new Promise((resolve) => { releaseSnapshot = resolve; });
      profileReconciler.snapshotExistingSessionIdsAsync = async () => {
        snapshotStartedResolve();
        await snapshotBarrier;
        return [];
      };

      const deferredResult = new Promise((resolve) => {
        const admitted = sessions.launchSessionAsync(
          project.name, { model: 'claude-opus-5-5' }, resolve
        );
        assert.equal(admitted.accepted, true);
      });
      await snapshotStarted;

      const launchId = `snapshot-race-${project.id}`;
      const session = store.sessions.start({
        projectId: project.id, engineId: 'claude', tmuxSession: `tc-snapshot-race-${project.id}`, primePrompt: '',
        launchSequence: { launchId, pageBudget: 10000, applicability: 'not-applicable', notApplicableReason: 'test', preflight: {}, sourceManifest: {}, steps: [] }
      });
      const now = new Date().toISOString();
      store.coordinatorRotations.insert({
        rotationId: `rot_snapshot_race_${project.id}`, attemptKey: `snapshot-race-${project.id}`,
        projectId: project.id, sessionId: session.id, launchId, engineId: 'claude', channelId: 1,
        sequenceId: 1, generation: 1, priorThreadId: 'prior-thread', checkpointSchema: 1,
        checkpointDigest: 'd'.repeat(64), checkpoint: { exchanges: [] }, inboxIds: [],
        roleId: 'role_snapshot_race', authorityVersion: 1, checkout: {}, github: [], now
      });
      store.sessions.kill(session.id, 'target rotation began during snapshot wait');
      releaseSnapshot();

      const result = await deferredResult;
      assert.equal(result.status, 409, JSON.stringify(result));
      assert.equal(result.code, 'COORDINATOR_FENCED');
      assert.equal(result.state, 'fenced');
      assert.equal(store.sessions.getActive(project.id), null, 'deferred launchSession must never execute past the fence');
    });
  });


  // #3435: the Aider overlay is applied at the launch-profile seam, so the
  // command tmux runs and the pane environment come from the same resolved
  // profile. Captured at the real tmux call, not at the overlay function.
  describe('launchSession applies the Aider launch overlay (#3435)', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    const SCRIPT = path.join(__dirname, '..', 'scripts', 'tc-aider-agent.py');
    let sessions;
    let projDir;
    let real;

    /** Launch the fixture and return what tmux was asked to create. */
    function launchCaptured(projectConfig, options = {}, { scriptPresent = false } = {}) {
      store.projectConfig.save(projDir, { engine: 'aider', ...projectConfig });
      let captured = null;
      tmux.createSessionWithTccBootstrap = (name, opts) => { captured = opts; return true; };
      const realExists = fs.existsSync;
      const existsMock = mock.method(fs, 'existsSync', (p) => (p === SCRIPT ? scriptPresent : realExists(p)));
      try {
        const result = sessions.launchSession('aider-overlay', options);
        assert.equal(result.error, null, `launch failed: ${result.error}`);
      } finally {
        existsMock.mock.restore();
        const project = store.projects.getByName('aider-overlay');
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
      assert.ok(captured, 'launchSession reached the tmux create call');
      return captured;
    }

    before(() => {
      sessions = require('../lib/sessions');
      projDir = path.join(sandbox.projectsDir, 'aider-overlay');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({ name: 'aider-overlay', path: projDir, engine: 'aider' });
    });

    beforeEach(() => {
      real = {
        hasSession: tmux.hasSession,
        createSession: tmux.createSession,
        bootstrap: tmux.createSessionWithTccBootstrap,
        detect: enginesModule.detectEngine
      };
      tmux.hasSession = () => false;
      tmux.createSession = () => true;
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/local/bin/aider' });
    });

    afterEach(() => {
      tmux.hasSession = real.hasSession;
      tmux.createSession = real.createSession;
      tmux.createSessionWithTccBootstrap = real.bootstrap;
      enginesModule.detectEngine = real.detect;
    });

    it('launches plain aider with no Ollama env when no aider settings exist', () => {
      const created = launchCaptured({});
      assert.match(created.command, /(^|[\s;'])aider( |$|')/);
      assert.ok(!created.command.includes('tc-aider-agent.py'));
      assert.ok(!('OLLAMA_API_BASE' in created.env));
      assert.ok(!('AIDER_NUM_CTX' in created.env));
    });

    it('gives plain Aider OLLAMA_API_BASE in the pane and num_ctx through the written model-settings carrier', () => {
      const created = launchCaptured({ rules: { extensions: { aider: { ollamaApiBase: 'http://monad:11434', model: 'ollama_chat/a', numCtx: 32768 } } } });
      assert.equal(created.env.OLLAMA_API_BASE, 'http://monad:11434');
      assert.ok(!('AIDER_NUM_CTX' in created.env), 'Aider has no AIDER_NUM_CTX option; the carrier carries it');
      assert.ok(!created.command.includes('tc-aider-agent.py'), 'Interactive launches never use the interpreter');
      const conf = fs.readFileSync(path.join(projDir, '.aider.conf.yml'), 'utf8');
      assert.match(conf, /^model-settings-file: "\.tangleclaw\/aider-model-settings\.yml"$/m);
      const carrier = fs.readFileSync(path.join(projDir, '.tangleclaw', 'aider-model-settings.yml'), 'utf8');
      assert.match(carrier, /^- name: "ollama_chat\/a"\n {2}extra_params:\n {4}num_ctx: 32768$/m);
    });

    it('runs the interpreter in yesAlways when the script is installed, with the same env', () => {
      const created = launchCaptured({
        rules: { extensions: { aider: { apiBase: 'http://monad:11434', model: 'ollama_chat/a', architect: true, editorModel: 'ollama_chat/e' } } }
      }, { launchMode: 'yesAlways' }, { scriptPresent: true });
      assert.ok(created.command.includes(`python3 '${SCRIPT}' --model 'ollama_chat/a' --editor-model 'ollama_chat/e'`), created.command);
      assert.ok(!created.command.includes('--architect'), 'the #3434 interpreter has no --architect; --editor-model selects architect mode');
      assert.ok(!created.command.includes('--yes-always'), 'aider\'s own flag is not part of the interpreter contract');
      assert.equal(created.env.OLLAMA_API_BASE, 'http://monad:11434');
      assert.equal(created.env.AIDER_NUM_CTX, '65536');
    });

    it('hands a generic OpenAI-compatible apiBase to the interpreter as --api-base, with no Ollama env', () => {
      const created = launchCaptured({
        rules: { extensions: { aider: { apiBase: 'http://router:4000/v1', model: 'deepseek-v3', editorModel: 'ollama_chat/stale' } } }
      }, { launchMode: 'yesAlways' }, { scriptPresent: true });
      assert.ok(created.command.includes(`python3 '${SCRIPT}' --model 'deepseek-v3' --api-base 'http://router:4000/v1'`), created.command);
      assert.ok(!created.command.includes('--editor-model'), 'architect is off, so the saved editor model is not sent');
      assert.ok(!('OLLAMA_API_BASE' in created.env));
      assert.ok(!('AIDER_NUM_CTX' in created.env));
    });

    it('runs the interpreter on Ollama\'s canonical default endpoint when no base is configured', () => {
      const created = launchCaptured({ rules: { extensions: { aider: { model: 'ollama_chat/a', numCtx: 16384 } } } },
        { launchMode: 'yesAlways' }, { scriptPresent: true });
      assert.ok(created.command.includes(`python3 '${SCRIPT}' --model 'ollama_chat/a' --ollama-api-base 'http://localhost:11434'`), created.command);
      assert.equal(created.env.AIDER_NUM_CTX, '16384');
      assert.ok(!('OLLAMA_API_BASE' in created.env), 'the default goes as argv; OLLAMA_API_BASE stays explicit-only');
    });

    it('falls back to aider --yes-always when the interpreter script is absent', () => {
      const created = launchCaptured({ rules: { extensions: { aider: { model: 'ollama_chat/a' } } } }, { launchMode: 'yesAlways' });
      assert.ok(!created.command.includes('tc-aider-agent.py'));
      assert.match(created.command, /aider --yes-always/);
    });

    it('keeps aider --yes-always when agenticShim is false', () => {
      const created = launchCaptured(
        { rules: { extensions: { aider: { model: 'ollama_chat/a', agenticShim: false } } } },
        { launchMode: 'yesAlways' }, { scriptPresent: true }
      );
      assert.ok(!created.command.includes('tc-aider-agent.py'));
      assert.match(created.command, /aider --yes-always/);
    });
  });


  describe('launchSession adopts orphaned tmux session', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    let sessions;
    let originalHasSession;
    let originalDetectEngine;
    let originalCreateSession;

    before(() => {
      sessions = require('../lib/sessions');

      // Create a project with the claude engine
      const projDir = path.join(sandbox.projectsDir, 'orphan-test');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({
        name: 'orphan-test',
        path: projDir,
        engine: 'claude'
      });
    });

    beforeEach(() => {
      originalHasSession = tmux.hasSession;
      originalDetectEngine = enginesModule.detectEngine;
      // `launchSession` calls createSession unconditionally — stubbing
      // `hasSession` alone does not stop a real engine process (#902).
      originalCreateSession = tmux.createSession;
      tmux.createSession = () => true;
    });

    afterEach(() => {
      tmux.hasSession = originalHasSession;
      tmux.createSession = originalCreateSession;
      enginesModule.detectEngine = originalDetectEngine;
      // Clean up any active sessions so tests are independent
      const project = store.projects.getByName('orphan-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
      }
    });

    it('adopts orphaned tmux session instead of failing', () => {
      // Mock: tmux session exists, engine is available
      tmux.hasSession = (name) => name === 'orphan-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const result = sessions.launchSession('orphan-test');

      assert.equal(result.error, null);
      assert.ok(result.session, 'should return a session');
      assert.equal(result.session.tmuxSession, 'orphan-test');
      assert.equal(result.session.engineId, 'claude');
    });

    it('creates the real session through createSessionWithTccBootstrap, not createSession directly (#2625)', () => {
      // Pin the call site itself, not just its effect: stub the bootstrap
      // function (not createSession, which this describe's own beforeEach
      // already stubs) and verify launchSession reaches it.
      const realBootstrap = tmux.createSessionWithTccBootstrap;
      let calledWith = null;
      tmux.createSessionWithTccBootstrap = (name, options) => { calledWith = { name, options }; return true; };
      tmux.hasSession = (name) => name === 'orphan-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      try {
        const result = sessions.launchSession('orphan-test');
        assert.equal(result.error, null);
        assert.ok(calledWith, 'launchSession must call tmux.createSessionWithTccBootstrap');
        assert.equal(calledWith.name, 'orphan-test');
        assert.equal(calledWith.options.cwd, store.projects.getByName('orphan-test').path);
      } finally {
        tmux.createSessionWithTccBootstrap = realBootstrap;
      }
    });

    it('writes project-version.txt during launch (#101 — TC owns the writer)', () => {
      tmux.hasSession = (name) => name === 'orphan-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('orphan-test');
      const cachePath = path.join(project.path, '.tangleclaw', 'project-version.txt');
      const seededPkgPath = path.join(project.path, 'package.json');
      try { fs.rmSync(cachePath, { force: true }); } catch {}
      try {
        // Seed a version source so detection has something to write.
        fs.writeFileSync(seededPkgPath, '{"version": "0.1.0"}\n');

        const result = sessions.launchSession('orphan-test');
        assert.equal(result.error, null);
        assert.ok(fs.existsSync(cachePath), 'project-version.txt should exist after launch');
        const body = fs.readFileSync(cachePath, 'utf8');
        assert.match(body, /^version: 0\.1\.0$/m);
        assert.match(body, /^source: package\.json$/m);
        assert.match(body, /^recorded_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
      } finally {
        // Test isolation (Critic MINOR): leaving the seeded package.json behind
        // would let the next test in this suite hit a different detection layer.
        try { fs.rmSync(seededPkgPath, { force: true }); } catch {}
        try { fs.rmSync(cachePath, { force: true }); } catch {}
        try { fs.rmSync(path.dirname(cachePath), { recursive: true, force: true }); } catch {}
      }
    });
  });


  // #3441, Architect Ruling A683-3441-2: launch precedence is one-shot
  // override > the project's own selection > the global default
  // (config.defaultModel/defaultEffort). Each case below sets up the
  // minimum one tier needed and lets model confirmation itself prove
  // which value `launchSession` actually resolved -- a launch refused
  // for a model named in the error is proof that value was the one
  // reaching the check, not merely stored somewhere. installTmuxGuard()
  // (file-level `before`) makes tmux unreachable, so a refusal here
  // never reaches process spawning either way.
  describe('launch precedence: one-shot override > project selection > global default (#3441)', () => {
    let savedConfig;
    // Required fresh here, same convention every other describe in this
    // file follows (e.g. `generatePrimePrompt` above) -- `sessions` is not
    // a shared variable at the outer scope.
    const sessions = require('../lib/sessions');
    const engineModels = require('../lib/engine-models');
    const engines = require('../lib/engines');
    const tmux = require('../lib/tmux');
    let realCheckSelection;
    let realResolveRetirement;
    let realDetectEngine;
    let realHasSession;
    let realCreateSession;
    beforeEach(() => {
      savedConfig = store.config.load();
      // #3441 Testament-pool finding: on a machine with no real `claude`
      // binary installed, `launchSession`'s OWN engine-availability check
      // (`engines.detectEngine(...).available`) refuses the launch before
      // ever reaching model resolution, with no `.code` set -- the exact
      // `actual: undefined` symptom a pool run surfaced that this file
      // alone, on a dev machine with Claude Code actually installed, never
      // exercises. Stubbed the same way `test/projects.test.js`'s own
      // model-launch tests already do (`engines.detectEngine =
      // detectWithCodex(...)`, `tmux.hasSession`/`createSession`), so these
      // tests reach the precedence logic under test regardless of what is
      // actually installed on the machine running them.
      realDetectEngine = engines.detectEngine;
      realHasSession = tmux.hasSession;
      realCreateSession = tmux.createSession;
      engines.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      tmux.hasSession = () => false;
      tmux.createSession = () => true;
      // Deterministic model/effort validation, independent of whichever
      // real (or any other file's leaked) `engineModels.checkSelection`
      // implementation is live: these tests are about precedence, not
      // about `checkSelection`'s own correctness (covered elsewhere).
      realCheckSelection = engineModels.checkSelection;
      realResolveRetirement = engineModels.resolveModelRetirementForLaunch;
      engineModels.checkSelection = (profile, modelId) => (typeof modelId === 'string' && modelId.includes('not-a-real')
        ? { ok: false, code: 'MODEL_NOT_OFFERED', reason: `"${modelId}" is not a model offered` }
        : { ok: true });
      engineModels.resolveModelRetirementForLaunch = () => ({ retired: false });
    });
    afterEach(() => {
      engines.detectEngine = realDetectEngine;
      tmux.hasSession = realHasSession;
      tmux.createSession = realCreateSession;
      store.config.save(savedConfig);
      engineModels.checkSelection = realCheckSelection;
      engineModels.resolveModelRetirementForLaunch = realResolveRetirement;
    });

    function makeProject(name) {
      const dir = path.join(sandbox.projectsDir, name);
      fs.mkdirSync(dir, { recursive: true });
      return store.projects.create({ name, path: dir, engine: 'claude' });
    }

    it('falls back to the global default model/effort when the project has none of its own', async () => {
      const config = store.config.load();
      config.defaultEngine = 'claude';
      config.defaultModel = 'not-a-real-global-default-model';
      config.defaultEffort = null;
      store.config.save(config);
      makeProject('v3441-global-default-proj');
      const r = sessions.launchSession('v3441-global-default-proj', {});
      assert.equal(r.code, 'MODEL_UNCONFIRMED', 'the global default reached model confirmation');
      assert.match(r.error, /not-a-real-global-default-model/);
    });

    it('the project\'s own selected model wins over the global default', async () => {
      const config = store.config.load();
      config.defaultEngine = 'claude';
      config.defaultModel = 'claude-opus-5-5';
      store.config.save(config);
      const proj = makeProject('v3441-project-wins-proj');
      store.projectConfig.save(proj.path, { model: 'not-a-real-project-model' });
      const r = sessions.launchSession('v3441-project-wins-proj', {});
      assert.equal(r.code, 'MODEL_UNCONFIRMED');
      assert.match(r.error, /not-a-real-project-model/, 'the project\'s own selection reached confirmation, not the valid global default');
    });

    it('a one-shot override wins over both the project selection and the global default', async () => {
      const config = store.config.load();
      config.defaultEngine = 'claude';
      config.defaultModel = 'claude-opus-5-5';
      store.config.save(config);
      const proj = makeProject('v3441-oneshot-wins-proj');
      store.projectConfig.save(proj.path, { model: 'claude-opus-5-5' });
      const r = sessions.launchSession('v3441-oneshot-wins-proj', { model: 'not-a-real-oneshot-model' });
      assert.equal(r.code, 'MODEL_UNCONFIRMED');
      assert.match(r.error, /not-a-real-oneshot-model/);
    });

    it('only an override that somebody picked is a new choice, in the preflight and in the launch (#4265)', async () => {
      const config = store.config.load();
      config.defaultEngine = 'claude';
      config.defaultModel = 'global-model';
      store.config.save(config);
      const asked = [];
      // Refused at once, so that nothing is launched: what counts is the question.
      engineModels.checkSelection = (_profile, id, deps = {}) => { asked.push([id, deps.newChoice]); return { ok: false, code: 'STUBBED', reason: 'stubbed' }; };
      const proj = makeProject('v4265-new-choice-proj');
      const launch = (options) => { sessions.launchSession('v4265-new-choice-proj', options); return asked.pop(); };
      const preflight = (options) => { sessions.preflightSessionLaunch('v4265-new-choice-proj', options); return asked.pop(); };
      assert.deepEqual(launch({}), ['global-model', false]);
      store.projectConfig.save(proj.path, { model: 'own-model' });
      for (const ask of [launch, preflight]) {
        assert.deepEqual(ask({}), ['own-model', false]);
        assert.deepEqual(ask({ model: 'own-model' }), ['own-model', false]);
        assert.deepEqual(ask({ model: 'other-model' }), ['other-model', true]);
      }
      assert.deepEqual(launch({ model: 'seat-model', autoRemapRetiredModel: true, retiredModelTier: 'minimum' }), ['seat-model', false], 'a utility seat runs on its engine\'s default');
      const { resolveModelRetirementForLaunch } = engineModels;
      const recent = [];
      engineModels.checkSelection = (_profile, id, deps = {}) => { recent.push([id, deps.recentList]); return { ok: false, code: 'STUBBED', reason: 'stubbed' }; };
      try {
        sessions.launchSession('v4265-new-choice-proj', {});
        engineModels.resolveModelRetirementForLaunch = () => ({ retired: true, action: 'auto-remap', replaceWith: 'next-model' });
        sessions.launchSession('v4265-new-choice-proj', { model: 'seat-model', autoRemapRetiredModel: true });
      } finally {
        engineModels.resolveModelRetirementForLaunch = resolveModelRetirementForLaunch;
      }
      assert.deepEqual(recent, [['own-model', false], ['next-model', true]], 'only the replacement of a retired model needs a recent list');
    });

    it('the global default never applies to a launch whose effective engine differs from config.defaultEngine', async () => {
      // `claude` is the only installed engine this test environment resolves
      // (`availableEngines`-style guards elsewhere in this file); a default
      // set for a DIFFERENT engine than the one this launch actually uses
      // must not leak in, per `defaultModelApplies`'s own engine check.
      const config = store.config.load();
      config.defaultEngine = 'codex';
      config.defaultModel = 'not-a-real-codex-only-model';
      store.config.save(config);
      makeProject('v3441-no-leak-proj');
      const r = sessions.launchSession('v3441-no-leak-proj', {});
      assert.notEqual(r.code, 'MODEL_UNCONFIRMED', 'a default scoped to codex must not be judged against claude');
      try {
        if (r.session) store.sessions.kill(r.session.id, 'test cleanup');
      } finally { /* best-effort */ }
    });

    it('falls through to the global default when the project\'s own model is not eligible for an engine-overridden launch (R-Gate R1 W1, PR #3498)', async () => {
      // The bug: `candidateModel` picked any truthy project model before
      // checking `ownEngineForModel`, so an eligible global default never
      // got a chance -- the launch silently skipped model validation
      // entirely instead of falling through to the configured default.
      const config = store.config.load();
      config.defaultEngine = 'codex';
      config.defaultModel = 'not-a-real-codex-default-model';
      config.defaultEffort = null;
      store.config.save(config);
      const proj = makeProject('v3441-fallthrough-proj');
      store.projectConfig.save(proj.path, { model: 'claude-opus-5-5' });
      const r = sessions.launchSession('v3441-fallthrough-proj', { engineOverride: 'codex' });
      assert.equal(r.code, 'MODEL_UNCONFIRMED', 'the ineligible project model must fall through to the global default, not be silently skipped');
      assert.match(r.error, /not-a-real-codex-default-model/);
    });
  });

  // Seen live: the engine's screen settles about 115 s after the launch in every mode and with every
  // model, while the boot watch ends after a second or runs out after 45. The first turn has to come
  // either way: nothing else shows which model runs, and until that is seen every other line is held.
  describe('the first turn of a launch whose screen settles late (#4144)', () => {
    const sessions = require('../lib/sessions');
    const engineModels = require('../lib/engine-models');
    const engines = require('../lib/engines');
    const kickoff = require('../lib/launch-kickoff');
    const reconciler = require('../lib/profile-reconciler');
    const startupDialog = require('../lib/startup-dialog');
    const tmux = require('../lib/tmux');
    const fixtures = require('./_startup-dialog-fixtures');
    const { COMPOSER, WAKE, served } = fixtures;
    const SETTLES_AT = 115_000;
    const replaced = [[tmux, { ...tmux }], [engines, { ...engines }], [engineModels, { ...engineModels }],
      [kickoff._internal, { ...kickoff._internal }], [startupDialog, { ...startupDialog }], [reconciler, { ...reconciler }]];
    let clock;
    let typed;

    beforeEach(() => {
      clock = 0;
      typed = [];
      let look = 0;
      require('./helpers/background-tmux').throughStandIns();
      Object.assign(tmux, {
        createSession: () => true,
        createSessionWithTccBootstrap: () => true,
        hasSession: () => true,
        probeSession: () => ({ live: true, answered: true, cause: null }),
        capturePane: () => served(clock < SETTLES_AT ? [`* starting ${look += 1}`, ...COMPOSER] : COMPOSER),
        sendRawKey: () => true,
        sendKeys: (name, text) => { typed.push({ at: clock, name, text }); }
      });
      engines.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      engineModels.checkSelection = () => ({ ok: true });
      engineModels.resolveModelRetirementForLaunch = () => ({ retired: false });
      reconciler.recheckUnobservedModel = () => ({ ok: false, observed: null });
      Object.assign(kickoff._internal, {
        platform: () => 'linux',
        now: () => clock,
        parseSqliteUtcMs: () => 0,
        wakeProfiles: () => ({ claude: WAKE }),
        cursorInfo: () => fixtures.cursorOf(fixtures.lastServed),
        sleep: async (ms) => { clock += ms; }
      });
    });

    afterEach(() => {
      for (const [module, real] of replaced) Object.assign(module, real);
      for (const s of store.sessions.listLiveAll()) store.sessions.kill(s.id, 'test cleanup');
      kickoff.reset();
    });

    const BOOTS = { 'clears early': { outcome: 'clear', waitedMs: 1_100 }, 'runs out': { outcome: 'timeout', waitedMs: 45_700 } };
    for (const launchMode of ['default', 'bypassPermissions']) {
      for (const model of ['claude-fable-5-1', 'claude-opus-5-6']) {
        for (const [boot, watched] of Object.entries(BOOTS)) {
          it(`${launchMode} mode, ${model}, a boot watch that ${boot}`, { timeout: 15_000 }, async () => {
            const name = `late-${launchMode}-${model}-${watched.outcome}`.toLowerCase();
            const dir = path.join(sandbox.projectsDir, name);
            fs.mkdirSync(dir, { recursive: true });
            store.projects.create({ name, path: dir, engine: 'claude' });
            store.projectConfig.save(dir, { engine: 'claude', silentPrime: true });
            startupDialog.watch = async () => {
              clock = watched.waitedMs;
              return { ...watched, dialog: null, meaning: startupDialog.OUTCOME_MEANINGS[watched.outcome] };
            };
            const settled = new Promise((resolve) => {
              const { logActivity } = kickoff._internal;
              kickoff._internal.logActivity = (entry) => { logActivity(entry); resolve(entry); };
            });

            const { session, error } = sessions.launchSession(name, { launchMode, model });
            assert.equal(error, null);
            assert.equal(sessions.injectCommand(name, 'work').code, 'MODEL_ADMISSION_HELD', 'precondition: only a launch\'s own line may go in');
            const entry = await settled;

            assert.deepEqual([entry.sessionId, entry.detail], [session.id, { observed: 'sent' }]);
            assert.equal(typed.length, 1);
            assert.match(typed[0].text, /tc start next/);
            assert.ok(typed[0].at >= SETTLES_AT && typed[0].at < SETTLES_AT + 35_000, `typed at ${typed[0].at} ms`);
          });
        }
      }
    }
  });
});
