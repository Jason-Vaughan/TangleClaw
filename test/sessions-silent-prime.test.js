'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setLevel } = require('../lib/logger');

setLevel('error');

const store = require('../lib/store');
const { installSessionsSandbox } = require('./helpers/store-sandbox');

describe('sessions — silent prime delivery', () => {
  const sandbox = installSessionsSandbox(undefined, {"seedPrimeTestProject":true});


  describe('silent prime delivery (#103)', () => {
    const tmux = require('../lib/tmux');
    const enginesModule = require('../lib/engines');
    let sessions;
    let originalHasSession;
    let originalDetectEngine;
    let originalCreateSession;

    before(() => {
      sessions = require('../lib/sessions');
      const projDir = path.join(sandbox.projectsDir, 'silent-prime-test');
      fs.mkdirSync(projDir, { recursive: true });
      store.projects.create({
        name: 'silent-prime-test',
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
      const project = store.projects.getByName('silent-prime-test');
      if (project) {
        const active = store.sessions.getActive(project.id);
        if (active) store.sessions.kill(active.id, 'test cleanup');
        // Clean up prime file + project config so each test starts fresh
        try { fs.rmSync(path.join(project.path, '.tangleclaw'), { recursive: true, force: true }); } catch {}
      }
      // The real `tmux kill-session` that used to run here is gone with #902.
      // It existed because these tests DID spawn a real session — the spawn is
      // now prevented rather than cleaned up after, so there is nothing to kill.
      // Reaching for a real tmux command in teardown was the tell that the
      // suite knew it was leaking and had settled for mopping up.
    });

    it('_writePrimeFile creates .tangleclaw/session-prime.md and returns its path', () => {
      const project = store.projects.getByName('silent-prime-test');
      const out = sessions._writePrimeFile(project.path, '# prime\nbody line\n');
      const expected = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(out, expected);
      assert.equal(fs.readFileSync(expected, 'utf8'), '# prime\nbody line\n');
    });

    it('_writePrimeFile creates .tangleclaw/ directory when missing', () => {
      const project = store.projects.getByName('silent-prime-test');
      const tcDir = path.join(project.path, '.tangleclaw');
      try { fs.rmSync(tcDir, { recursive: true, force: true }); } catch {}
      assert.equal(fs.existsSync(tcDir), false, 'precondition: .tangleclaw missing');

      sessions._writePrimeFile(project.path, 'body');

      assert.equal(fs.existsSync(tcDir), true);
      assert.equal(fs.existsSync(path.join(tcDir, 'session-prime.md')), true);
    });

    it('_writePrimeFile returns null when the path is unwritable (non-throwing)', () => {
      // Pass a path that cannot be created (parent is a file, not a dir).
      const fakeProject = path.join(sandbox.projectsDir, 'silent-prime-not-a-dir');
      try { fs.rmSync(fakeProject, { force: true, recursive: true }); } catch {}
      fs.writeFileSync(fakeProject, 'i am a file, not a project');
      try {
        const out = sessions._writePrimeFile(fakeProject, 'body');
        assert.equal(out, null);
      } finally {
        fs.rmSync(fakeProject, { force: true });
      }
    });

    it('_writePrimeFile writes the prime text exactly when provenance is off (ADR 0019)', () => {
      const project = store.projects.getByName('silent-prime-test');
      const out = sessions._writePrimeFile(project.path, '# prime\n', {
        config: { provenanceWatermark: { enabled: false, template: 'x {project}' } }, project: 'silent-prime-test', engine: 'claude'
      });
      assert.equal(fs.readFileSync(out, 'utf8'), '# prime\n');
    });

    it('_writePrimeFile puts one provenance line first when the project opted in, and no second on rewrite', () => {
      const project = store.projects.getByName('silent-prime-test');
      const ctx = { config: { provenanceWatermark: { enabled: true, template: null } }, project: 'silent-prime-test', engine: 'claude' };
      const out = sessions._writePrimeFile(project.path, '# prime\n', ctx);
      sessions._writePrimeFile(project.path, '# prime\n', ctx);
      assert.equal(fs.readFileSync(out, 'utf8'),
        '<!-- tangleclaw:provenance Built by TangleClaw (Project: silent-prime-test) -->\n# prime\n');
    });

    it('launchSession stamps the prime file for a project that opted in, naming the project and engine', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: true,
        provenanceWatermark: { enabled: true, template: '{project} on {engine}' }
      });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      const lines = fs.readFileSync(path.join(project.path, '.tangleclaw', 'session-prime.md'), 'utf8').split('\n');
      assert.equal(lines[0], `<!-- tangleclaw:provenance silent-prime-test on ${project.engineId} -->`);
      assert.ok(!lines[1].includes('tangleclaw:provenance'), 'exactly one provenance line');
      assert.ok(lines.slice(1).join('\n').length > 0, 'the prime itself follows');
    });

    it('launchSession keeps everything the SessionStart hook prints within the engine cap (#1888)', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude', silentPrime: true, provenanceWatermark: { enabled: true, template: null }
      });

      // A cap the prime fills exactly when nothing is reserved. Without the
      // launch reserving the companions and the provenance line, the hook
      // would print the prime plus the advisory, past the cap, and the engine
      // would inject only a preview.
      // Yieldable project state, so the prime can give up the room the reserve
      // needs. A bare fixture prime is mostly directives, which never yield, and
      // at a cap this small they could not make room for anything.
      const base = store.engines.get('claude');
      const padding = [];
      for (let i = 0; i < 12; i++) {
        padding.push(store.learnings.create({
          projectId: project.id, content: `Hook budget learning ${i}: ${'accumulated project state. '.repeat(10)}`, tier: 'active'
        }));
      }
      const cap = sessions.generatePrimePrompt(project, base).length;
      const originalGet = store.engines.get;
      store.engines.get = (id) => {
        const profile = originalGet.call(store.engines, id);
        if (!profile || id !== 'claude') return profile;
        return { ...profile, capabilities: { ...profile.capabilities, startupInjection: { maxChars: cap } } };
      };
      try {
        assert.equal(sessions.launchSession('silent-prime-test').error, null);
      } finally {
        store.engines.get = originalGet;
      }
      // The advisory is written by the engine-config sync, which a launch runs
      // or has run; write it here so the hook sees what a live project has.
      require('../lib/provenance').writeOwnedFile(path.join(project.path, '.tangleclaw', 'ui-wrap-advisory.md'),
        'ui-wrap-advisory', require('../lib/prime-hook-output').UI_WRAP_ADVISORY_TEXT,
        { config: store.projectConfig.load(project.path), project: project.name, engine: 'claude' });

      const hook = path.join(__dirname, '..', 'data', 'hooks', 'sessionstart-prime-claude.sh');
      for (const source of ['startup', 'clear']) {
        const r = require('node:child_process').spawnSync('bash', [hook], {
          env: { ...process.env, CLAUDE_PROJECT_DIR: project.path },
          input: JSON.stringify({ source }), encoding: 'utf8'
        });
        assert.ok(r.stdout.includes('tangleclaw:provenance'), 'the stamped files are what the hook printed');
        assert.ok(r.stdout.length <= cap, `${source}: the hook printed ${r.stdout.length} against a ${cap} cap`);
      }
      for (const l of padding) store.learnings.delete(l.id);
    });

    it('launchSession renders the default over a corrupt stored template and logs why, once', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude', silentPrime: true,
        provenanceWatermark: { enabled: true, template: 'Generated by TangleClaw' }
      });
      const { setLevel: setLogLevel } = require('../lib/logger');
      const logged = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      setLogLevel('warn');
      process.stdout.write = (chunk, ...rest) => { logged.push(String(chunk)); return originalWrite(chunk, ...rest); };
      let result;
      try {
        result = sessions.launchSession('silent-prime-test');
      } finally {
        process.stdout.write = originalWrite;
        setLogLevel('error');
      }
      assert.equal(result.error, null, 'a corrupt template never blocks the launch');
      const text = fs.readFileSync(path.join(project.path, '.tangleclaw', 'session-prime.md'), 'utf8');
      assert.ok(text.startsWith('<!-- tangleclaw:provenance Built by TangleClaw (Project: silent-prime-test) -->\n'));
      assert.equal(logged.filter((l) => l.includes('Provenance template ignored')).length, 1);
    });

    it('launchSession leaves the prime file unstamped when provenance is not configured', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, { engine: 'claude', silentPrime: true });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);
      const text = fs.readFileSync(path.join(project.path, '.tangleclaw', 'session-prime.md'), 'utf8');
      assert.ok(!text.includes('tangleclaw:provenance'));
    });

    it('launchSession writes prime file when projConfig.silentPrime is true', () => {
      // Mirror the orphan-adoption pattern from the launchSession tests above:
      // pretend a tmux session exists so launchSession kills+recreates rather
      // than failing on whatever stale tmux state may exist on the test host.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      // Enable silentPrime via project config
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: true
      });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), true, 'prime file should be written');
      assert.ok(fs.readFileSync(primeFile, 'utf8').length > 0, 'prime file should be non-empty');
    });

    it('launchSession does NOT write prime file when silentPrime is explicitly false', () => {
      // Mirror the orphan-adoption pattern from the launchSession tests above:
      // pretend a tmux session exists so launchSession kills+recreates rather
      // than failing on whatever stale tmux state may exist on the test host.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      // Explicit silentPrime=false — post-#129 the default is true, so the
      // test now has to be explicit about the silent-off state it's testing.
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: false
      });
      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), false, 'prime file should not be written when silent is off');
    });

    it('launchSession does NOT write prime file when engine lacks supportsSilentPrime capability', () => {
      // Stub the claude engine profile to drop the supportsSilentPrime capability,
      // then assert silentPrime=true in projConfig is ignored gracefully.
      // Mirror the orphan-adoption pattern from the launchSession tests above:
      // pretend a tmux session exists so launchSession kills+recreates rather
      // than failing on whatever stale tmux state may exist on the test host.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: true
      });

      // launchSession reads the engine profile via store.engines.get (not the
      // availability-enriched variant) — patch there so silentPrime resolves to false.
      const origGet = store.engines.get;
      store.engines.get = (id) => {
        const real = origGet(id);
        if (real && real.capabilities) {
          return { ...real, capabilities: { ...real.capabilities, supportsSilentPrime: false } };
        }
        return real;
      };
      try {
        const result = sessions.launchSession('silent-prime-test');
        assert.equal(result.error, null);
        const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
        assert.equal(fs.existsSync(primeFile), false,
          'engines without supportsSilentPrime should fall back to typed prime even if user opted in');
      } finally {
        store.engines.get = origGet;
      }
    });

    it('launchSession writes the re-entry preamble beside the prime, and removes both when silent prime goes off (#1761)', () => {
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });
      const project = store.projects.getByName('silent-prime-test');
      const reentryFile = path.join(project.path, '.tangleclaw', 'session-reentry.md');

      store.projectConfig.save(project.path, { engine: 'claude', silentPrime: true });
      assert.equal(sessions.launchSession('silent-prime-test').error, null);
      assert.equal(fs.existsSync(reentryFile), true, 'the preamble is written with the prime');
      const written = fs.readFileSync(reentryFile, 'utf8');
      assert.match(written, /not a new launch/);
      assert.ok(written.includes('silent-prime-test'), 'it names the project the session owns');

      store.projectConfig.save(project.path, { engine: 'claude', silentPrime: false });
      assert.equal(sessions.launchSession('silent-prime-test').error, null);
      assert.equal(fs.existsSync(reentryFile), false,
        'a preamble left behind would introduce a prime that no longer exists');
    });

    it('_removePrimeFile removes the re-entry preamble even when the prime is already gone (#1761)', () => {
      const project = store.projects.getByName('silent-prime-test');
      const reentryFile = sessions._writeReentryFile(project.path, project);
      assert.ok(reentryFile && fs.existsSync(reentryFile), 'precondition: preamble written');
      sessions._removePrimeFile(project.path);
      assert.equal(fs.existsSync(reentryFile), false);
    });

    it('DEFAULT_PROJECT_CONFIG.silentPrime is true (#129 — soak satisfied)', () => {
      // Pre-#129 this was false (opt-in until proven stable). After ~2 weeks of
      // soak with no regressions, the default flipped to true. Projects that
      // explicitly persisted `silentPrime: false` continue to honor that; the
      // capability gate (`engineProfile.capabilities.supportsSilentPrime`)
      // protects non-Claude engines regardless of the default.
      const projDir = path.join(sandbox.projectsDir, 'silentprime-default-check');
      fs.mkdirSync(projDir, { recursive: true });
      try {
        const cfg = store.projectConfig.load(projDir);
        assert.equal(cfg.silentPrime, true);
      } finally {
        fs.rmSync(projDir, { recursive: true, force: true });
      }
    });

    // ── Chunk 3: prime-file cleanup on silent→typed transition ──

    it('_removePrimeFile removes session-prime.md and returns true', () => {
      const project = store.projects.getByName('silent-prime-test');
      sessions._writePrimeFile(project.path, 'stale prime body');
      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), true, 'precondition: prime file written');

      const result = sessions._removePrimeFile(project.path);
      assert.equal(result, true);
      assert.equal(fs.existsSync(primeFile), false, 'prime file should be gone');
    });

    it('_removePrimeFile returns false when prime file is absent (no-op)', () => {
      const project = store.projects.getByName('silent-prime-test');
      // Ensure the file does NOT exist
      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      try { fs.unlinkSync(primeFile); } catch {}

      const result = sessions._removePrimeFile(project.path);
      assert.equal(result, false);
    });

    it('_removePrimeFile is non-throwing when unlink itself fails (exercises catch arm)', () => {
      // Pre-fix Mn2 from final Critic: the original test passed a missing path
      // and exited via the `existsSync === false` branch, never reaching the
      // catch. Stub fs.unlinkSync to throw so we genuinely test the catch path.
      const project = store.projects.getByName('silent-prime-test');
      sessions._writePrimeFile(project.path, 'will be unlinked');
      const fs2 = require('node:fs');
      const original = fs2.unlinkSync;
      fs2.unlinkSync = () => { throw new Error('simulated EACCES'); };
      try {
        const result = sessions._removePrimeFile(project.path);
        assert.equal(result, false, 'returns false when unlink throws');
      } finally {
        fs2.unlinkSync = original;
        // Real cleanup so we don't leak the prime file into other tests.
        try { fs2.unlinkSync(path.join(project.path, '.tangleclaw', 'session-prime.md')); } catch {}
      }
    });

    it('launchSession removes stale prime file when silentPrime flips to false', () => {
      // The transition path: silentPrime was on (file exists), user toggles off,
      // next session launch should clean up the stale file so the SessionStart
      // hook (still installed) doesn't replay yesterday's prime.
      tmux.hasSession = (name) => name === 'silent-prime-test';
      enginesModule.detectEngine = () => ({ available: true, path: '/usr/bin/claude' });

      const project = store.projects.getByName('silent-prime-test');
      // Pre-seed a stale prime file (from a prior silent session)
      sessions._writePrimeFile(project.path, '# stale prime from yesterday\n');
      const primeFile = path.join(project.path, '.tangleclaw', 'session-prime.md');
      assert.equal(fs.existsSync(primeFile), true, 'precondition: stale file present');

      // silentPrime now false (the off-by-default config)
      store.projectConfig.save(project.path, {
        engine: 'claude',
        silentPrime: false
      });

      const result = sessions.launchSession('silent-prime-test');
      assert.equal(result.error, null);

      assert.equal(fs.existsSync(primeFile), false,
        'stale prime file should be removed when silentPrime is off');
    });
  });
});
