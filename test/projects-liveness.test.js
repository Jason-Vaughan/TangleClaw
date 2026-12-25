'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const store = require('../lib/store');
const projects = require('../lib/projects');
const engines = require('../lib/engines');
const sessions = require('../lib/sessions');
const tmux = require('../lib/tmux');

require('./_tmux-guard').installTmuxGuard();

describe('projects — session liveness through real tmux', () => {
  let tmpDir;
  let projectsDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-projects-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });

    store._setBasePath(path.join(tmpDir, 'tangleclaw'));
    store.init();

    // Set projectsDir in config
    const config = store.config.load();
    config.projectsDir = projectsDir;
    store.config.save(config);
  });

  after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });


  // Session liveness used to cost one `tmux has-session` per project, run with
  // `execSync` on the event loop with a 5s cap EACH, on the route the dashboard
  // polls every ten seconds — so a fleet's worst case scaled with its size for an
  // answer identical for every project asking (#890). These pin the count, which
  // is the claim; wall-clock would pass with the defect intact, because a healthy
  // `tmux has-session` costs a few milliseconds and the defect is that it happens
  // N times.
  describe('session liveness costs one tmux invocation per list (#890)', () => {
    const tmuxModule = require('../lib/tmux');
    const dirScanner = require('../lib/dir-scanner');

    /**
     * Run `fn` with tmux's snapshot factory counted and its exec stubbed, and
     * with the scanner answering healthily so no real child is forked.
     *
     * The REAL factory is wrapped rather than replaced, so laziness and
     * single-flight are exercised as shipped — a hand-written stand-in would
     * assert the test author's model of the snapshot instead of the snapshot.
     *
     * @param {string} stdout - What `tmux list-sessions` replies with.
     * @param {Function} fn - Test body, called with the counters.
     * @returns {Promise<any>}
     */
    async function withCountedTmux(stdout, fn) {
      const realFactory = tmuxModule.createSessionNameSnapshot;
      const realReq = dirScanner.request;
      const realInteractive = dirScanner.interactiveRequest;
      const counts = { snapshots: 0, invocations: 0 };
      tmuxModule.createSessionNameSnapshot = (options = {}) => {
        counts.snapshots++;
        return realFactory({
          ...options,
          execFn: (_file, _args, _opts, cb) => {
            counts.invocations++;
            setImmediate(() => cb(null, stdout));
          }
        });
      };
      const healthy = () => Promise.resolve({ exists: true, governanceState: 'ungoverned' });
      dirScanner.request = healthy;
      dirScanner.interactiveRequest = healthy;
      try {
        return await fn(counts);
      } finally {
        tmuxModule.createSessionNameSnapshot = realFactory;
        dirScanner.request = realReq;
        dirScanner.interactiveRequest = realInteractive;
      }
    }

    /**
     * Register a project with a live session, and return both.
     * @param {string} name - Project name.
     * @returns {{ project: object, session: object }}
     */
    function projectWithSession(name) {
      projects.createProject({ name });
      const project = store.projects.getByName(name);
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: `tc-${name}`,
        primePrompt: ''
      });
      return { project, session };
    }

    it('asks tmux ONCE for a fleet where every project has a session', async () => {
      const made = ['spawn-count-a', 'spawn-count-b', 'spawn-count-c'].map(projectWithSession);
      // Three, not two: the count has to distinguish "one for the list" from
      // "one per project", and with two projects a stray off-by-one reads the same.
      const stdout = `${made.map((m) => m.session.tmuxSession).join('\n')}\n`;
      try {
        const { counts, list } = await withCountedTmux(stdout, async (counts) => {
          const list = await projects.listProjects();
          return { counts, list };
        });

        // THE MUTATION THIS CATCHES: reverting to `tmux.hasSession` per project,
        // or building the snapshot inside `enrichProject` rather than once in
        // `listProjects`. Both still answer correctly — and both restore the
        // per-project multiplication this exists to remove.
        assert.equal(counts.invocations, 1,
          'one tmux invocation must answer the whole list');
        assert.equal(counts.snapshots, 1,
          'and one snapshot must be built for the list, not one per project');

        for (const { project } of made) {
          const enriched = list.find((p) => p.id === project.id);
          assert.ok(enriched.session && enriched.session.active === true,
            `${project.name} must still be reported as having a live session`);
        }
      } finally {
        for (const { session } of made) store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('asks tmux NOTHING for a project with no session at all', async () => {
      projects.createProject({ name: 'spawn-count-idle' });
      const project = store.projects.getByName('spawn-count-idle');
      // THE MUTATION THIS CATCHES: resolving the snapshot eagerly, in
      // `listProjects` or at the top of `enrichProject`. A fleet with nothing
      // running would then pay a tmux invocation per poll to learn nothing —
      // strictly worse than the per-project calls being replaced.
      const counts = await withCountedTmux('', async (counts) => {
        const enriched = await projects.enrichProject(store.projects.get(project.id));
        assert.equal(enriched.session, null);
        return counts;
      });

      assert.equal(counts.invocations, 0,
        'nothing may be spawned to answer a question nobody asked');
    });

    describe('the engine a member runs, for its badge (#3094, Ruling A767)', () => {
      /**
       * A project whose session runs `engineId`, deliberately not the default.
       * @param {string} name
       * @param {string} engineId
       * @returns {{project: object, session: object}}
       */
      function projectRunning(name, engineId) {
        projects.createProject({ name });
        const project = store.projects.getByName(name);
        const session = store.sessions.start({ projectId: project.id, engineId, tmuxSession: `tc-${name}`, primePrompt: '' });
        return { project, session };
      }

      it('a live session carries the engine it runs, and so does lastSessionEngineId', async () => {
        const { project, session } = projectRunning('badge-live', 'codex');
        try {
          const enriched = await withCountedTmux(`${session.tmuxSession}\n`,
            () => projects.enrichProject(store.projects.get(project.id)));
          assert.equal(enriched.session.active, true);
          assert.equal(enriched.session.engineId, 'codex');
          assert.equal(enriched.lastSessionEngineId, 'codex');
        } finally {
          store.sessions.kill(session.id, 'test cleanup');
        }
      });

      it('a session whose pane could not be read still names its engine', async () => {
        const { project, session } = projectRunning('badge-unknown', 'antigravity');
        const tmuxModuleRef = require('../lib/tmux');
        const realFactory = tmuxModuleRef.createSessionNameSnapshot;
        const dirScannerRef = require('../lib/dir-scanner');
        const realReq = dirScannerRef.request;
        dirScannerRef.request = () => Promise.resolve({ exists: true, governanceState: 'ungoverned' });
        tmuxModuleRef.createSessionNameSnapshot = () => ({ get: async () => ({ answered: false, cause: 'read-timed-out', names: new Set() }) });
        try {
          const enriched = await projects.enrichProject(store.projects.get(project.id));
          assert.equal(enriched.session.active, null, 'precondition: liveness unknown');
          assert.equal(enriched.session.engineId, 'antigravity');
        } finally {
          tmuxModuleRef.createSessionNameSnapshot = realFactory;
          dirScannerRef.request = realReq;
          store.sessions.kill(session.id, 'test cleanup');
        }
      });

      it('with no session running, lastSessionEngineId is the latest session\'s engine; with none ever, null', async () => {
        const { project, session } = projectRunning('badge-last', 'codex');
        store.sessions.kill(session.id, 'test: ended');
        const enriched = await withCountedTmux('', () => projects.enrichProject(store.projects.get(project.id)));
        assert.equal(enriched.session, null);
        assert.equal(enriched.lastSessionEngineId, 'codex');

        projects.createProject({ name: 'badge-never' });
        const never = await withCountedTmux('', () => projects.enrichProject(store.projects.getByName('badge-never')));
        assert.equal(never.lastSessionEngineId, null);
      });

      it('a session store that cannot be read leaves lastSessionEngineId null and still lists the project', async () => {
        const { project, session } = projectRunning('badge-unreadable', 'codex');
        store.sessions.kill(session.id, 'test: ended');
        const realGetLatest = store.sessions.getLatest;
        store.sessions.getLatest = () => { throw new Error('database is locked'); };
        try {
          const enriched = await withCountedTmux('', () => projects.enrichProject(store.projects.get(project.id)));
          assert.equal(enriched.name, 'badge-unreadable');
          assert.equal(enriched.lastSessionEngineId, null);
        } finally {
          store.sessions.getLatest = realGetLatest;
        }
      });
    });

    it('enrichProject with no caller-supplied snapshot answers from its own', async () => {
      // The `facts` precedent: an omitted argument makes this function do the
      // work itself, so a call site that forgets is slower and never wrong. Eight
      // single-project call sites rely on it.
      const { project, session } = projectWithSession('spawn-count-solo');
      try {
        const { counts, enriched } = await withCountedTmux(`${session.tmuxSession}\n`,
          async (counts) => ({
            counts,
            enriched: await projects.enrichProject(store.projects.get(project.id))
          }));

        assert.ok(enriched.session && enriched.session.active === true);
        assert.equal(counts.invocations, 1, 'exactly one, the same as the call it replaced');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('resolves engine availability without taking the blocking path', async () => {
      // The synchronous `detectEngine` is booby-trapped: if enrichment still
      // reaches it, the enrich fails loudly instead of passing while quietly
      // blocking the event loop once per project per poll.
      //
      // THE MUTATION THIS CATCHES: reverting the call site to
      // `engines.detectEngine(engineProfile)`. Correct output, identical
      // payload, and the defect back — which is exactly why the guard has to be
      // "which path did it take", not "was the answer right".
      projects.createProject({ name: 'spawn-count-engine' });
      const row = store.projects.getByName('spawn-count-engine');
      const realSync = engines.detectEngine;
      engines.detectEngine = () => {
        throw new Error('enrichProject must not probe engines synchronously');
      };
      try {
        const enriched = await withCountedTmux('',
          () => projects.enrichProject(row));
        assert.ok(enriched.engine, 'the engine block must still be populated');
        assert.equal(typeof enriched.engine.available, 'boolean');
      } finally {
        engines.detectEngine = realSync;
      }
    });

    it('matches the session name exactly — a longer live name is not a match', async () => {
      const { project, session } = projectWithSession('spawn-count-exact');
      try {
        // tmux reports a DIFFERENT, longer session. `hasSession` promised exact
        // matching and its callers depend on it; the snapshot must not soften it.
        //
        // THE MUTATION THIS CATCHES: answering with a `startsWith`/`includes`
        // scan over the names instead of `Set.has`, which would report this
        // project's dead session as live and hide a session that had crashed.
        const enriched = await withCountedTmux(`${session.tmuxSession}-extra\n`,
          () => projects.enrichProject(store.projects.get(project.id)));

        assert.equal(enriched.session, null,
          'a session that is not in the live set is not live, near-miss or not');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });


  // A tmux server that will not answer establishes NOTHING. Reporting its
  // silence as "no session" is the defect: every running session disappears
  // from the fleet view and the operator is told nothing is up on a machine
  // where everything is (#900).
  describe('a liveness read that could not be established is unknown, not absent (#900)', () => {
    const tmuxModule = require('../lib/tmux');
    const dirScanner = require('../lib/dir-scanner');

    /**
     * Run `fn` with tmux answering `stdout` from a stub, and the scanner healthy.
     *
     * The counting sibling of this lives with the #890 guards; this one only
     * needs the healthy answer, to show an unknown clearing once tmux replies.
     *
     * @param {string} stdout - What `tmux list-sessions` replies with.
     * @param {Function} fn - Test body.
     * @returns {Promise<any>}
     */
    async function withAnsweringTmux(stdout, fn) {
      const realFactory = tmuxModule.createSessionNameSnapshot;
      const realReq = dirScanner.request;
      const realInteractive = dirScanner.interactiveRequest;
      tmuxModule.createSessionNameSnapshot = (options = {}) => realFactory({
        ...options,
        execFn: (_file, _args, _opts, cb) => setImmediate(() => cb(null, stdout))
      });
      const healthy = () => Promise.resolve({ exists: true, governanceState: 'ungoverned' });
      dirScanner.request = healthy;
      dirScanner.interactiveRequest = healthy;
      try {
        return await fn();
      } finally {
        tmuxModule.createSessionNameSnapshot = realFactory;
        dirScanner.request = realReq;
        dirScanner.interactiveRequest = realInteractive;
      }
    }

    /**
     * Run `fn` against a REAL `tmux` on PATH that never answers, killed by the
     * snapshot's own timeout.
     *
     * Deliberately not a stubbed callback error. The behaviour under test begins
     * with recognising a killed process, and this repo has shipped three
     * hand-written models of that error shape that were all wrong (#891/#894) —
     * a stub would assert the model, not the mechanism. Only the timeout is
     * injected, by wrapping the real factory.
     *
     * @param {Function} fn - Test body.
     * @param {{onSpawn?: Function}} [opts] - `onSpawn` is called for each tmux
     *   invocation, so a caller can assert on the COUNT rather than on elapsed
     *   time. The real runner still does the work; the hook only observes.
     * @returns {Promise<any>}
     */
    async function withStalledTmux(fn, opts = {}) {
      const realFactory = tmuxModule.createSessionNameSnapshot;
      const realReq = dirScanner.request;
      const realInteractive = dirScanner.interactiveRequest;
      const realExecFile = require('node:child_process').execFile;
      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-stalled-tmux-'));
      fs.writeFileSync(path.join(binDir, 'tmux'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
      const realPath = process.env.PATH;
      process.env.PATH = `${binDir}:${realPath}`;
      tmuxModule.createSessionNameSnapshot = (options = {}) => realFactory({
        ...options,
        timeout: 300,
        execFn: (...args) => {
          if (opts.onSpawn) opts.onSpawn();
          return realExecFile(...args);
        }
      });
      const healthy = () => Promise.resolve({ exists: true, governanceState: 'ungoverned' });
      dirScanner.request = healthy;
      dirScanner.interactiveRequest = healthy;
      try {
        return await fn();
      } finally {
        process.env.PATH = realPath;
        fs.rmSync(binDir, { recursive: true, force: true });
        tmuxModule.createSessionNameSnapshot = realFactory;
        dirScanner.request = realReq;
        dirScanner.interactiveRequest = realInteractive;
      }
    }

    it('reports an active session as unknown rather than dropping it', async () => {
      projects.createProject({ name: 'wedged-tmux-active' });
      const project = store.projects.getByName('wedged-tmux-active');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'tc-wedged-tmux-active',
        primePrompt: ''
      });
      try {
        // THE MUTATION THIS CATCHES: dropping the unanswered branch, so an
        // unreadable liveness falls through to `session: null` — which is what
        // shipped before #900, and is indistinguishable on the dashboard from a
        // session that really has died.
        const enriched = await withStalledTmux(
          () => projects.enrichProject(store.projects.get(project.id)));

        assert.ok(enriched.session, 'the session must not vanish because tmux went quiet');
        assert.equal(enriched.session.active, null,
          'null, not false: nothing was established, so there is no negative to report');
        assert.deepEqual(enriched.session.incomplete, ['active']);
        assert.equal(enriched.session.cause, 'read-timed-out');
        assert.equal(enriched.session.tmuxSession, 'tc-wedged-tmux-active');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('still drops a session tmux positively said is gone', async () => {
      // The honest negative, which nothing else pins: widening the unknown test
      // from `!verdict.answered` to `verdict` passes the whole suite otherwise,
      // and a session tmux confirmed is dead would then publish `active: null`
      // — an unknown invented out of a fact.
      projects.createProject({ name: 'answered-dead-session' });
      const project = store.projects.getByName('answered-dead-session');
      const session = store.sessions.start({
        projectId: project.id,
        engineId: 'claude',
        tmuxSession: 'tc-answered-dead-session',
        primePrompt: ''
      });
      try {
        // tmux answers, and names a different session: this pane is gone.
        const enriched = await withAnsweringTmux('some-other-session\n',
          () => projects.enrichProject(store.projects.get(project.id)));

        assert.equal(enriched.session, null,
          'tmux answered — that is a fact, and it must not be softened to unknown');
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });

    it('leaves a project with no session row alone, and asks the wedged tmux nothing', async () => {
      // The unknown state must not leak onto projects that never had a session:
      // a machine with a wedged tmux and one running project must show one
      // unknown, not a fleet of them. This also re-pins #890's laziness against
      // the branch rewrite — an eager `get()` would now cost a 300ms stall per
      // sessionless project, which is worse than the spawn it replaced.
      projects.createProject({ name: 'wedged-tmux-idle' });
      const row = store.projects.getByName('wedged-tmux-idle');
      // Counted, not timed. A wall-clock assertion against the 300ms stall is a
      // race with the machine: it goes red for an eager read AND for a busy CI
      // box, and the second reads as the first. The claim is "nothing was
      // spawned", so count spawns.
      let spawns = 0;
      const enriched = await withStalledTmux(() => projects.enrichProject(row), {
        onSpawn: () => { spawns++; }
      });

      assert.equal(enriched.session, null);
      assert.equal(spawns, 0,
        'nothing may be spawned — let alone waited on — for a question nobody asked');
    });

    it('still reports a live session as live once tmux answers again', async () => {
      // The recovery half. An unknown that sticks after the server comes back is
      // the same lie in the other direction, and nothing else in this file
      // exercises the transition.
      const { project, session } = (() => {
        projects.createProject({ name: 'wedged-tmux-recovers' });
        const p = store.projects.getByName('wedged-tmux-recovers');
        return {
          project: p,
          session: store.sessions.start({
            projectId: p.id,
            engineId: 'claude',
            tmuxSession: 'tc-wedged-tmux-recovers',
            primePrompt: ''
          })
        };
      })();
      try {
        const stalled = await withStalledTmux(
          () => projects.enrichProject(store.projects.get(project.id)));
        assert.equal(stalled.session.active, null);

        const recovered = await withAnsweringTmux(`${session.tmuxSession}\n`,
          () => projects.enrichProject(store.projects.get(project.id)));
        assert.equal(recovered.session.active, true);
        assert.deepEqual(recovered.session.incomplete, [],
          'the healthy payload carries the fields too, empty — a field that appears '
          + 'only on failure makes every consumer probe for it');
        assert.equal(recovered.session.cause, null);
      } finally {
        store.sessions.kill(session.id, 'test cleanup');
      }
    });
  });


  describe('launchSession path health (#2401)', () => {
    // Real launchSession(), through every gate (archived/stopped/existing-
    // session/engine-resolution/stranded-wraps/handoff-preflight/baseline)
    // with nothing mocked except engine *availability* -- the one gate that
    // would otherwise depend on a real engine binary being on this machine's
    // PATH, the same stub this file already uses at "resolves engine
    // availability without taking the blocking path" above -- and the tmux
    // session, which would run that engine for real. Unlike
    // unarchiveProject, this is a WARNING, not a refusal (see the comment in
    // lib/sessions.js): ~30 test files across this codebase launch sessions
    // against fixtures that never touch the real filesystem at all, so a
    // blocking check here would have refused the overwhelming majority of
    // them -- confirmed empirically before settling on this design.
    function withEngineAvailable(fn) {
      const realDetect = engines.detectEngine;
      const realCreate = tmux.createSession;
      engines.detectEngine = () => ({ available: true });
      tmux.createSession = () => true;
      try {
        return fn();
      } finally {
        engines.detectEngine = realDetect;
        tmux.createSession = realCreate;
      }
    }

    it('still launches (does not refuse), carrying a pathHealthWarning, when the project path no longer exists', () => {
      projects.createProject({ name: 'launch-gone-xyz' });
      const project = store.projects.getByName('launch-gone-xyz');
      fs.rmSync(project.path, { recursive: true, force: true });
      const result = withEngineAvailable(() => sessions.launchSession('launch-gone-xyz', {}));
      try {
        assert.ok(result.session, 'the launch must still succeed');
        assert.equal(result.pathHealthWarning.code, 'PROJECT_PATH_MISSING');
        assert.match(result.pathHealthWarning.message, /no longer exists/);
      } finally {
        if (result.session) sessions.killSession('launch-gone-xyz', 'test cleanup');
      }
    });

    it('still launches, carrying a pathHealthWarning, when the path holds only TangleClaw-seeded files and no .git', () => {
      // createProject writes CHANGELOG.md + .tangleclaw/ + CLAUDE.md
      // (for the 'claude' engine) regardless of gitInit -- the directory
      // needs re-creating by hand to isolate just the no-.git condition,
      // since createProject's git init is what we're opting out of testing.
      const dir = path.join(projectsDir, 'launch-placeholder-xyz');
      store.projects.create({ name: 'launch-placeholder-xyz', path: dir, engine: 'claude', tags: [], ports: {} });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n');
      const result = withEngineAvailable(() => sessions.launchSession('launch-placeholder-xyz', {}));
      try {
        assert.ok(result.session, 'the launch must still succeed');
        assert.equal(result.pathHealthWarning.code, 'PROJECT_PATH_UNSEEDED');
      } finally {
        if (result.session) sessions.killSession('launch-placeholder-xyz', 'test cleanup');
      }
    });

    it('carries no pathHealthWarning for a normal project', () => {
      projects.createProject({ name: 'launch-healthy-xyz' });
      const result = withEngineAvailable(() => sessions.launchSession('launch-healthy-xyz', {}));
      try {
        assert.ok(result.session);
        assert.equal(result.pathHealthWarning, null);
      } finally {
        if (result.session) sessions.killSession('launch-healthy-xyz', 'test cleanup');
      }
    });

    it('skips computing the warning entirely when confirmFreshStart is set', () => {
      projects.createProject({ name: 'launch-gone-confirmed-xyz' });
      const project = store.projects.getByName('launch-gone-confirmed-xyz');
      fs.rmSync(project.path, { recursive: true, force: true });
      const result = withEngineAvailable(() =>
        sessions.launchSession('launch-gone-confirmed-xyz', { confirmFreshStart: true }));
      try {
        assert.equal(result.pathHealthWarning, null);
      } finally {
        if (result.session) sessions.killSession('launch-gone-confirmed-xyz', 'test cleanup');
      }
    });
  });
});
