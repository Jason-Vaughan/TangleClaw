'use strict';

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { initRepo } = require('./_temp-repo');
const { setLevel, setConsoleStream } = require('../lib/logger');
const store = require('../lib/store');
const { createServer, _setCutoverSpawner } = require('../server');
const { installCaddyStub } = require('./_caddy-stub');
const { installAlwaysAvailableEngine } = require('./_engine-fixture');
const engines = require('../lib/engines');
const { operatorHeaders, signInOperator } = require('./_shared-docs-callers');

/**
 * The methods a caller must be identified for (#2233). The request helper below
 * sends the operator's dashboard headers on these and leaves reads exactly as
 * they were, because a read asks nothing about who is calling.
 * @type {ReadonlySet<string>}
 */
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * The signed-in operator's write headers, once this install has a login. Until
 * then the gate stands down and the dashboard's own headers are the operator;
 * after it, only an account session is (#2233, ruling E1).
 * @type {Record<string, string>|null}
 */
let operatorSession = null;

setLevel('error');

/**
 * Make an HTTP request to the test server.
 * @param {http.Server} server
 * @param {string} method
 * @param {string} urlPath
 * @param {object} [body]
 * @returns {Promise<{ status: number, data: object }>}
 */
function request(server, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const options = {
      hostname: '127.0.0.1',
      port: addr.port,
      path: urlPath,
      method,
      headers: { 'Content-Type': 'application/json', ...(WRITES.has(method) ? (operatorSession || operatorHeaders(server)) : {}) }
    };

    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data;
        try {
          data = JSON.parse(raw);
        } catch {
          data = raw;
        }
        resolve({ status: res.statusCode, data });
      });
    });

    req.on('error', reject);

    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

describe('Setup Wizard', () => {
  let caddyStub;
  let tmpDir;
  let server;
  let projectsDir;

  before(async () => {
    // Caddy must be PRESENT deterministically. detectCaddy() shells out to
    // `caddy version`, so without this the suite inherits the host's answer —
    // green on a dev Mac that has Caddy, 17 failures on CI that does not.
    caddyStub = installCaddyStub();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-setup-'));
    projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir);

    store._setBasePath(tmpDir);
    // Setup refuses to finish with no engine installed, and the bundled
    // profiles detect real CLIs — so without this the result depends on
    // what the host has, passing on a dev Mac and failing on CI.
    installAlwaysAvailableEngine(tmpDir);
    store.init();

    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    caddyStub.restore();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('config setupComplete defaults', () => {
    it('fresh config should have setupComplete: false', () => {
      // Fresh install — DEFAULT_CONFIG has setupComplete: false
      // and the config file written by init() includes it
      const config = store.config.load();
      assert.equal(config.setupComplete, false);
    });

    it('existing config without setupComplete field should default to true', () => {
      // Simulate an existing install that predates the setupComplete field
      const configFile = path.join(tmpDir, 'config.json');
      const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      delete config.setupComplete;
      fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');

      const loaded = store.config.load();
      assert.equal(loaded.setupComplete, true);
    });

    it('config with setupComplete: false should remain false', () => {
      const configFile = path.join(tmpDir, 'config.json');
      const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      config.setupComplete = false;
      fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n');

      const loaded = store.config.load();
      assert.equal(loaded.setupComplete, false);
    });
  });

  describe('GET /api/config includes setupComplete', () => {
    it('should include setupComplete in response', async () => {
      const { status, data } = await request(server, 'GET', '/api/config');
      assert.equal(status, 200);
      assert.equal(typeof data.setupComplete, 'boolean');
    });
  });

  describe('PATCH /api/config with setupComplete', () => {
    it('should accept setupComplete: true once a login exists', async () => {
      // This is the wizard's Skip path, and finishing setup through it now answers
      // to the same rule as /api/setup/complete: a machine that can run a login
      // gate must have a credential first (#710). Give the install one — the shape
      // any second run has — so this case keeps testing the field it is about.
      // The refusal itself is covered in test/auth2-setup-admin.test.js.
      const seeded = store.config.load();
      seeded.authEnabled = true;
      seeded.basicAuthUser = 'admin';
      seeded.basicAuthHash = '$2a$14$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0';
      store.config.save(seeded);
      // An install with a login has an account, and its operator is signed in to
      // it. Every write from here on in this file comes from that session.
      operatorSession = await signInOperator(server);

      const { status, data } = await request(server, 'PATCH', '/api/config', { setupComplete: true });
      assert.equal(status, 200);
      assert.equal(data.ok, true);
      assert.equal(data.config.setupComplete, true);
    });

    it('should reject non-boolean setupComplete', async () => {
      const { status, data } = await request(server, 'PATCH', '/api/config', { setupComplete: 'yes' });
      assert.equal(status, 400);
      assert.equal(data.code, 'BAD_REQUEST');
    });
  });

  // TangleClaw's whole job is launching AI coding sessions. An install that
  // finishes with no engine is a dashboard that can launch nothing — the
  // operator reaches a finished-looking product and discovers the hole at the
  // first Launch button, with nothing on screen explaining it.
  describe('setup cannot finish with no engine installed', () => {
    // Resolved lazily: `tmpDir` is assigned in `before`, which runs after this
    // describe body is evaluated.
    const engineProfile = () => path.join(tmpDir, 'engines', 'test-engine.json');

    /**
     * Run `fn` on an install where nothing is detected as installed.
     *
     * EVERY profile has to go, not just the fixture: the bundled ones are
     * seeded into this store too, and they detect real CLIs — so on a machine
     * with Claude Code installed, removing only the fixture still leaves an
     * engine available and the gate correctly does not fire. Emptying the
     * directory makes the case reproduce the same way on any host.
     */
    async function withNoEngines(fn) {
      const dir = path.join(tmpDir, 'engines');
      const stash = path.join(tmpDir, 'engines-stashed');
      fs.renameSync(dir, stash);
      fs.mkdirSync(dir);
      const config = store.config.load();
      const savedComplete = config.setupComplete;
      config.setupComplete = false;
      store.config.save(config);
      // #2696 — the gate's own fallback (engines.refreshDetectionPath, run when
      // nothing is found) force-syncs the bundled profiles (#737) regardless of
      // who called it. Left real, that resync re-seeds claude.json/codex.json
      // into the directory this fixture just emptied, and on a machine that
      // actually has them on PATH (any dev Mac) the gate sees them as installed
      // again mid-test. Stubbed the same way test/engines.test.js's own #737
      // coverage does, for exactly the duration this directory must stay empty.
      const realSyncBundled = store.engines.syncBundled;
      store.engines.syncBundled = () => {};
      // #2758 — `anyEngineInstalled` counts UNCERTAIN as installed (by design,
      // #346: an operator whose shell merely would not answer must not be
      // refused). That probe runs `process.env.SHELL || '/bin/zsh'` with
      // `-lic`/`-lc`; a minimal container with no interactive login shell at
      // all (no `zsh` on PATH) makes the probe fail, which flips this
      // fixture's intended "certainly nothing installed" into "uncertain, so
      // treat as installed" — the gate passes 200 instead of refusing 400, on
      // the container only. Force a real, fast, deterministic shell (the same
      // `fakeShell` technique test/engines.test.js's own #346/#737 coverage
      // uses) so this fixture tests the CERTAIN-not-installed case on every
      // host, not whichever shell happens to exist here.
      const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-setup-wizard-shell-'));
      const shellFile = path.join(shellDir, 'shell');
      fs.writeFileSync(shellFile, '#!/bin/sh\neval "$2"\n');
      fs.chmodSync(shellFile, 0o755);
      const savedShell = process.env.SHELL;
      process.env.SHELL = shellFile;
      engines.resetDetectionCache();
      try {
        await fn();
      } finally {
        store.engines.syncBundled = realSyncBundled;
        process.env.SHELL = savedShell;
        engines.resetDetectionCache();
        fs.rmSync(shellDir, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(stash, dir);
        const restore = store.config.load();
        restore.setupComplete = savedComplete;
        store.config.save(restore);
      }
    }

    it('refuses POST /api/setup/complete, naming what to do about it', async () => {
      await withNoEngines(async () => {
        const { status, data } = await request(server, 'POST', '/api/setup/complete', {});
        assert.equal(status, 400);
        assert.equal(data.code, 'ENGINE_REQUIRED');
        assert.match(data.error, /Install one/, 'must say what to do, not only what is wrong');
        assert.equal(store.config.load().setupComplete, false,
          'a refused completion must not have half-finished setup');
      });
    });

    it('refuses the Skip path too — the button is not the rule', async () => {
      // #710 lived exactly here: /api/setup/complete got a new predicate and
      // PATCH /api/config { setupComplete: true } kept the old one, so Skip was
      // a door beside the gate. A rule enforced on one of these two is not
      // enforced.
      await withNoEngines(async () => {
        const { status, data } = await request(server, 'PATCH', '/api/config',
          { setupComplete: true });
        assert.equal(status, 400);
        assert.equal(data.code, 'ENGINE_REQUIRED');
        assert.equal(store.config.load().setupComplete, false);
      });
    });

    it('lets setup finish once an engine is there', async () => {
      // The other half of the gate: it has to OPEN. A refusal that never lifts
      // is the trap this whole slice exists to avoid.
      const config = store.config.load();
      config.setupComplete = false;
      config.authEnabled = true;
      config.basicAuthUser = 'admin';
      config.basicAuthHash = '$2a$14$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0';
      store.config.save(config);

      const { status, data } = await request(server, 'PATCH', '/api/config', { setupComplete: true });
      assert.equal(status, 200);
      assert.equal(data.config.setupComplete, true);
    });

    it('does not refuse an already-finished install whose engine went away', async () => {
      // Uninstalling an engine later is a different problem, and refusing to
      // save settings over it would strand a working install.
      const enginePath = engineProfile();
      const saved = fs.readFileSync(enginePath, 'utf8');
      fs.unlinkSync(enginePath);
      const config = store.config.load();
      config.setupComplete = true;
      store.config.save(config);
      try {
        const { status } = await request(server, 'PATCH', '/api/config', { setupComplete: true });
        assert.equal(status, 200, 'a finished install must stay settable');
      } finally {
        fs.writeFileSync(enginePath, saved);
      }
    });
  });

  // The engine list is what the wizard's park screen renders, and the branch
  // below is the one no other test enters: every suite that hits this route runs
  // on a machine where an engine IS available, so "nothing found, and we have
  // not looked properly yet" was new behavior with no coverage.
  describe('GET /api/engines — the re-probe branch', () => {
    const engines = require('../lib/engines');

    /**
     * Run `fn` with no engine profiles and a stub login shell that COUNTS its
     * invocations.
     *
     * Counting, not timing: a shell that fails instantly makes a re-probe just
     * as fast as no probe at all, so an elapsed-time bound passes whether the
     * regression is present or not. And stubbed in every case, so none of these
     * spawn the host's real login shell — this file is careful about host
     * dependence everywhere else (the Caddy stub, the engine fixture).
     *
     * @param {(tally: () => number) => Promise<void>} fn - Receives a function
     *   returning how many times the shell has been started.
     */
    async function withNoEnginesAndStubShell(fn) {
      const dir = path.join(tmpDir, 'engines');
      const stash = path.join(tmpDir, 'engines-stashed-probe');
      const shellDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-shell-'));
      const tallyFile = path.join(shellDir, 'invocations');
      const stubShell = path.join(shellDir, 'shell');
      fs.writeFileSync(stubShell, '#!/bin/bash\necho x >> ' + tallyFile + '\nexit 1\n');
      fs.chmodSync(stubShell, 0o755);
      const savedShell = process.env.SHELL;

      process.env.SHELL = stubShell;
      fs.renameSync(dir, stash);
      fs.mkdirSync(dir);
      engines.resetDetectionCache();
      // #2696 — same reseed hazard as withNoEngines above: GET /api/engines'
      // own automatic re-probe (server.js) routes through
      // engines.refreshDetectionPath() too, and its forced bundled-profile
      // sync (#737) would repopulate this emptied directory with profiles
      // this machine's own PATH can satisfy, independent of the stub shell
      // below ever answering.
      const realSyncBundled = store.engines.syncBundled;
      store.engines.syncBundled = () => {};
      const tally = () => (fs.existsSync(tallyFile)
        ? fs.readFileSync(tallyFile, 'utf8').trim().split('\n').filter(Boolean).length
        : 0);
      try {
        await fn(tally);
      } finally {
        // Inside the finally, all of it: an assertion failure must not leak a
        // deliberately-broken SHELL into every later test in this file, turning
        // one red into a cascade.
        process.env.SHELL = savedShell;
        store.engines.syncBundled = realSyncBundled;
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(stash, dir);
        fs.rmSync(shellDir, { recursive: true, force: true });
        engines.resetDetectionCache();
      }
    }

    it('resolves the login PATH before reporting that it could not tell', async () => {
      // Unprobed + nothing available is the boot race: answering straight away
      // would report "we could not look" when the truth is "we have not looked
      // yet", which is the unknown-vs-known conflation this release removes.
      await withNoEnginesAndStubShell(async (tally) => {
        assert.equal(engines.detectionProbeAttempted(), false, 'starts unprobed');

        const { status, data } = await request(server, 'GET', '/api/engines');
        assert.equal(status, 200);
        assert.equal(engines.detectionProbeAttempted(), true,
          'the route must resolve the PATH rather than shrug');
        assert.ok(tally() > 0, 'and it really did start a shell to do it');
        assert.equal(data.detectionCertain, false,
          'the stub shell cannot answer, so it reports honestly that it could not tell');
      });
    });

    it('does not re-probe on every request when the shell cannot answer', async () => {
      // The population this branch targets — no engine detected, shell that
      // will not answer — is exactly the one sitting on the engine step
      // pressing buttons. Keyed on "did a probe SUCCEED" it would pay two shell
      // starts on every list load, forever. Mutation: key the route back on
      // detectionWasProbed and the tally grows on the second request.
      await withNoEnginesAndStubShell(async (tally) => {
        await request(server, 'GET', '/api/engines');
        assert.equal(engines.detectionWasProbed(), false, 'the shell did not answer');
        assert.equal(engines.detectionProbeAttempted(), true, 'but we did try');
        const afterFirst = tally();
        assert.ok(afterFirst > 0, 'the first request really did start a shell');

        await request(server, 'GET', '/api/engines');
        assert.equal(tally(), afterFirst,
          'a second list must not start another shell (' + afterFirst + ' then ' + tally() + ')');
      });
    });

    it('re-probes when the operator explicitly asks — that is what Check again is', async () => {
      // Distinct from the case above: the guard must not become "never look
      // again". Asserted on the tally GROWING, because the attempted flag is
      // already true by then and would pass with the refresh handler deleted.
      await withNoEnginesAndStubShell(async (tally) => {
        await request(server, 'GET', '/api/engines');
        const afterFirst = tally();

        const { status } = await request(server, 'GET', '/api/engines?refresh=1');
        assert.equal(status, 200);
        assert.ok(tally() > afterFirst,
          'an explicit re-check must actually re-check (' + afterFirst + ' then ' + tally() + ')');
      });
    });
  });

  describe('POST /api/setup/create-dir', () => {
    let savedHome;
    let fakeHome;

    before(() => {
      savedHome = process.env.HOME;
      fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-home-'));
      process.env.HOME = fakeHome;
    });

    after(() => {
      process.env.HOME = savedHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    });

    it('creates the folder and reports the resolved path', async () => {
      const { status, data } = await request(server, 'POST', '/api/setup/create-dir',
        { directory: path.join(fakeHome, 'Projects') });
      assert.equal(status, 200);
      assert.equal(data.created, true);
      assert.ok(fs.statSync(data.path).isDirectory());
    });

    it('refuses a path outside the home directory', async () => {
      // The route is reachable before any credential exists — first-run setup
      // has none — so this refusal IS the security boundary, not a convenience.
      const { status, data } = await request(server, 'POST', '/api/setup/create-dir',
        { directory: '/tmp/tc-route-should-never-exist' });
      assert.equal(status, 400);
      assert.equal(data.code, 'BAD_REQUEST');
      assert.equal(fs.existsSync('/tmp/tc-route-should-never-exist'), false);
    });

    it('requires a directory', async () => {
      const { status } = await request(server, 'POST', '/api/setup/create-dir', { directory: '  ' });
      assert.equal(status, 400);
    });
  });

  describe('POST /api/setup/scan', () => {
    it('should return 400 when directory is missing', async () => {
      const { status, data } = await request(server, 'POST', '/api/setup/scan', {});
      assert.equal(status, 400);
      assert.equal(data.code, 'BAD_REQUEST');
    });

    it('should return 400 for a blank directory rather than scanning the server itself', async () => {
      // path.resolve('') is the server's own working directory, so a blank
      // value is not "no value" — it is a scan of the install.
      const { status, data } = await request(server, 'POST', '/api/setup/scan', { directory: '   ' });
      assert.equal(status, 400);
      assert.equal(data.code, 'BAD_REQUEST');
    });

    it('should return 400 for nonexistent directory', async () => {
      const { status, data } = await request(server, 'POST', '/api/setup/scan', {
        directory: '/tmp/nonexistent-' + Date.now()
      });
      assert.equal(status, 400);
    });

    it('should return empty list for empty directory', async () => {
      const emptyDir = path.join(tmpDir, 'empty-projects');
      fs.mkdirSync(emptyDir);

      const { status, data } = await request(server, 'POST', '/api/setup/scan', {
        directory: emptyDir
      });
      assert.equal(status, 200);
      assert.ok(Array.isArray(data.projects));
      assert.equal(data.projects.length, 0);
    });

    it('should detect projects with git repos', async () => {
      // Create a project directory with a git repo
      const projDir = path.join(projectsDir, 'test-git-project');
      fs.mkdirSync(projDir, { recursive: true });
      // No try/catch: git is a hard requirement of the suite (a dozen files
      // shell out to it unconditionally), and a silent `return` here would
      // be a skip no ledger can see (#844).
      initRepo(projDir, [], { timeout: 5000 });

      const { status, data } = await request(server, 'POST', '/api/setup/scan', {
        directory: projectsDir
      });
      assert.equal(status, 200);
      assert.ok(Array.isArray(data.projects));

      const found = data.projects.find(p => p.name === 'test-git-project');
      assert.ok(found, 'Should find the git project');
      assert.ok(found.git, 'Should include git info');
      assert.equal(found.detected, true, 'Git project should be detected');
    });

    it('should include directories without markers as detected: false', async () => {
      const plainDir = path.join(projectsDir, 'test-plain-folder');
      fs.mkdirSync(plainDir, { recursive: true });

      const { status, data } = await request(server, 'POST', '/api/setup/scan', {
        directory: projectsDir
      });
      assert.equal(status, 200);

      const found = data.projects.find(p => p.name === 'test-plain-folder');
      assert.ok(found, 'Should include the plain directory');
      assert.equal(found.detected, false, 'Should be marked as not detected');
    });

    it('should detect directories with common project markers', async () => {
      const pyDir = path.join(projectsDir, 'test-python-project');
      fs.mkdirSync(pyDir, { recursive: true });
      fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "test"\n');

      const goDir = path.join(projectsDir, 'test-go-project');
      fs.mkdirSync(goDir, { recursive: true });
      fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/test\n');

      const { status, data } = await request(server, 'POST', '/api/setup/scan', {
        directory: projectsDir
      });
      assert.equal(status, 200);

      const pyFound = data.projects.find(p => p.name === 'test-python-project');
      assert.ok(pyFound, 'Should find the Python project');
      assert.equal(pyFound.detected, true, 'pyproject.toml should trigger detection');

      const goFound = data.projects.find(p => p.name === 'test-go-project');
      assert.ok(goFound, 'Should find the Go project');
      assert.equal(goFound.detected, true, 'go.mod should trigger detection');
    });

    // #859, second call site. The directory this route scans can sit under
    // ~/Documents, which TCC blocks for a launchd-spawned
    // node with no Full Disk Access — and it blocks by never completing the
    // open(), not by returning EPERM. Read synchronously that stopped the event
    // loop, so one click on wizard step 2 killed every route in the process,
    // permanently, with launchd still reporting it healthy.
    it('keeps the event loop free and answers when the directory never responds', async () => {
      const blocked = path.join(tmpDir, 'blocked-projects');
      fs.mkdirSync(blocked, { recursive: true });
      const fifo = path.join(blocked, 'pipe');
      require('node:child_process').execFileSync('mkfifo', [fifo]);

      // NO STUB. The read this route performs happens in the scanner child since
      // #883, so a stubbed `fs` in this process could not reach it — and a test
      // whose fixture cannot reach its subject passes forever. Instead the child
      // is made to block for real, on a reader-less FIFO, which occupies a
      // genuine libuv thread in a genuine blocked syscall. That is a stronger
      // fixture than the one it replaces: the loop-free assertion below is now
      // measured against work that really is stuck rather than a promise that
      // simply never settles.
      const dirScanner = require('../lib/dir-scanner');
      const hungScanner = dirScanner.createScanner({
        childPath: path.join(__dirname, '_dir-scanner-hang-child.js'),
        timeoutMs: 1500,
        exitGraceMs: 0
      });
      // The wizard's scan runs on the interactive scanner, kept separate from the
      // dashboard poll so a hung projects directory cannot kill this one's child.
      const real = dirScanner.interactiveRequest;
      dirScanner.interactiveRequest = () => hungScanner.request('hang', { fifo });

      try {
        const scan = request(server, 'POST', '/api/setup/scan', { directory: blocked });

        // A timer that fires on schedule is proof the loop stayed free while
        // the scan was outstanding — the property the whole fix is about, and
        // one no assertion about the response alone can establish.
        const timerSet = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 200));
        const drift = Date.now() - timerSet;
        assert.ok(drift < 1500,
          `the scan must not block the event loop (200ms timer took ${drift}ms)`);

        const { status, data } = await scan;
        assert.equal(status, 400, 'the request must be answered, not left hanging');
        assert.equal(data.code, 'SCAN_FAILED');
        assert.match(data.error, /Full Disk Access/,
          'the operator must be told the remedy, not just that it failed');
      } finally {
        dirScanner.interactiveRequest = real;
        await hungScanner.shutdown();
      }
    });

      });

  describe('POST /api/setup/complete', () => {
    // TangleClaw now puts a login in front of itself as the default outcome of
    // setup, so completing it on a machine that can run one requires a
    // credential and starts an ingress cutover. These cases are about config,
    // projects and delete-protection rather than about the gate, so the machine
    // is given a credential up front — the shape a real second run has — and the
    // cutover is stubbed. Without the stub the real one would rewrite launchd
    // plists and restart the developer's live server; lib/ingress-provision.js
    // refuses that from a test process, which is why forgetting shows up as a
    // failure rather than an outage.
    let cutoverCalls;
    before(() => {
      const config = store.config.load();
      config.authEnabled = true;
      config.basicAuthUser = 'admin';
      config.basicAuthHash = '$2a$14$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0';
      store.config.save(config);
      cutoverCalls = [];
      _setCutoverSpawner((opts) => { cutoverCalls.push(opts); return { ok: true, pid: 999, error: null }; });
    });

    it('starts the ingress cutover and reports the login as pending', async () => {
      await request(server, 'PATCH', '/api/config', { setupComplete: false });
      cutoverCalls.length = 0;

      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projectsDir: projectsDir
      });

      assert.equal(status, 200);
      assert.equal(cutoverCalls.length, 1, 'a provisionable machine must start the cutover');
      assert.equal(cutoverCalls[0].target, 'caddy');
      assert.equal(data.ingress.action, 'provision');
      assert.equal(data.ingress.provisioning, true);
      assert.equal(data.ingress.protection, 'pending');
      assert.ok(data.ingress.url, 'the operator needs the address the gate will listen on');
    });

    it('suppresses the HTTPS restart while a cutover is running, so the two cannot race', async () => {
      await request(server, 'PATCH', '/api/config', { setupComplete: false });
      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projectsDir: projectsDir,
        httpsEnabled: false,
        httpsCertPath: null,
        httpsKeyPath: null
      });
      assert.equal(status, 200);
      assert.equal(data.ingress.provisioning, true);
      assert.equal(data.restart, false, 'the cutover restarts the server as its own last step');
      assert.equal(data.redirectUrl, null);
    });

    it('should update config and set setupComplete', async () => {
      // Reset setupComplete to false first
      await request(server, 'PATCH', '/api/config', { setupComplete: false });

      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projectsDir: projectsDir,
        defaultEngine: 'claude',
        chimeEnabled: false
      });

      assert.equal(status, 200);
      assert.equal(data.ok, true);
      assert.equal(data.setupComplete, true);
      assert.ok(Array.isArray(data.attached));

      // Verify config was updated
      const config = store.config.load();
      assert.equal(config.setupComplete, true);
      assert.equal(config.projectsDir, projectsDir);
      assert.equal(config.chimeEnabled, false);
    });

    it('should work with no projects selected', async () => {
      await request(server, 'PATCH', '/api/config', { setupComplete: false });

      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projectsDir: projectsDir
      });

      assert.equal(status, 200);
      assert.equal(data.ok, true);
      assert.equal(data.attached.length, 0);
    });

    it('should attach selected projects', async () => {
      // Ensure project dir exists
      const projDir = path.join(projectsDir, 'attach-test');
      fs.mkdirSync(projDir, { recursive: true });

      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projectsDir: projectsDir,
        projects: [
          { name: 'attach-test', path: projDir }
        ]
      });

      assert.equal(status, 200);
      assert.ok(data.attached.includes('attach-test'), 'Should include attached project');

      // Verify project was registered
      const project = store.projects.getByName('attach-test');
      assert.ok(project, 'Project should exist in store');
      assert.equal(project.name, 'attach-test');
    });

    it('should skip already registered projects', async () => {
      // attach-test was already registered in the previous test
      const projDir = path.join(projectsDir, 'attach-test');

      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projects: [
          { name: 'attach-test', path: projDir }
        ]
      });

      assert.equal(status, 200);
      assert.equal(data.attached.length, 0);
      assert.ok(data.warnings.length > 0, 'Should have a warning about duplicate');
    });

    it('should hash deletePassword when provided', async () => {
      const { status } = await request(server, 'POST', '/api/setup/complete', {
        deletePassword: 'testpass123'
      });

      assert.equal(status, 200);

      const config = store.config.load();
      assert.ok(config.deletePassword, 'Password should be set');
      assert.ok(config.deletePassword.includes(':'), 'Password should be hashed (salt:hash format)');
      assert.notEqual(config.deletePassword, 'testpass123', 'Password should not be stored in plaintext');
    });

    it('should return 400 for non-object body', async () => {
      const { status } = await request(server, 'POST', '/api/setup/complete', null);
      assert.equal(status, 400);
    });

    it('should skip projects with non-existent paths', async () => {
      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projects: [
          { name: 'phantom-proj', path: '/tmp/definitely-does-not-exist-' + Date.now() }
        ]
      });

      assert.equal(status, 200);
      assert.equal(data.attached.length, 0, 'Should not attach phantom project');
      assert.ok(data.warnings.some(w => w.includes('phantom-proj')), 'Should have warning about skipped project');

      // Verify it wasn't registered
      assert.equal(store.projects.getByName('phantom-proj'), null);
    });

    it('should skip a batch-attached project whose name fails validateName (#2180)', async () => {
      const projDir = path.join(projectsDir, 'bad name with $ymbols');
      fs.mkdirSync(projDir, { recursive: true });

      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projects: [
          { name: 'bad name with $ymbols', path: projDir }
        ]
      });

      assert.equal(status, 200);
      assert.equal(data.attached.length, 0, 'Should not attach a project with an invalid name');
      assert.ok(data.warnings.some(w => w.includes('Skipped "bad name with $ymbols"')), 'Should warn about the skipped project');

      // Verify it wasn't registered
      assert.equal(store.projects.getByName('bad name with $ymbols'), null);
    });

    it('should handle duplicates gracefully in the same batch', async () => {
      const projDir = path.join(projectsDir, 'dup-batch-test');
      fs.mkdirSync(projDir, { recursive: true });

      const { status, data } = await request(server, 'POST', '/api/setup/complete', {
        projects: [
          { name: 'dup-batch-test', path: projDir },
          { name: 'dup-batch-test', path: projDir }
        ]
      });

      assert.equal(status, 200);
      // First should succeed, second should be skipped
      assert.equal(data.attached.filter(n => n === 'dup-batch-test').length, 1);
      assert.ok(data.warnings.some(w => w.includes('already registered')));
    });

    describe('a default engine set here does not carry the Master\'s launch mode (#2197)', () => {
      let savedConfig;
      let logLines;
      let restoreLog;

      /**
       * Store a Master block and default engine directly, as the starting
       * point of a case. Not through the route: the route is what is under test.
       * @param {object} masterBlock - Fields over a read-only, unpinned Master.
       * @param {string} [defaultEngine] - The install's default engine.
       */
      function given(masterBlock, defaultEngine = 'claude') {
        const config = store.config.load();
        config.defaultEngine = defaultEngine;
        config.master = {
          accessLevel: 'read-only', engine: null, launchMode: 'default', scope: 'all', autoStart: false,
          medusaEnabled: false, medusaWake: false, ...masterBlock
        };
        store.config.save(config);
      }

      /** @returns {string[]} The reset lines the server logged during the case. */
      const resetLines = () => logLines.filter((line) => /Master launch mode reset to default/.test(line));

      beforeEach(() => {
        savedConfig = store.config.load();
        logLines = [];
        // The server's own lines, read from the logger's stream for the case.
        setLevel('info');
        setConsoleStream({ write: (line) => { logLines.push(String(line)); return true; } });
        restoreLog = () => { setConsoleStream(null); setLevel('error'); };
      });
      afterEach(() => {
        restoreLog();
        store.config.save(savedConfig);
      });

      it('resets a mode recorded for the previous default engine, and says so in the response and the log', async () => {
        given({ launchMode: 'bypassPermissions', launchModeEngine: 'claude' });
        const { status, data } = await request(server, 'POST', '/api/setup/complete', { defaultEngine: 'codex' });
        assert.equal(status, 200);
        const config = store.config.load();
        assert.equal(config.defaultEngine, 'codex');
        assert.equal(config.master.launchMode, 'default', 'Bypass was chosen for Claude Code and must not start Codex');
        assert.equal(config.master.launchModeEngine, null);
        const said = data.warnings.filter((w) => /launch mode is reset/.test(w));
        assert.equal(said.length, 1);
        assert.match(said[0], /reset to Interactive/);
        assert.match(said[0], /Bypass was chosen for Claude Code and does not carry to Codex/);
        assert.equal(resetLines().length, 1, 'logged once');
        assert.match(resetLines()[0], /claude/);
        assert.match(resetLines()[0], /codex/);
        assert.match(resetLines()[0], /bypassPermissions/);
      });

      it('resets a mode stored with no engine recorded: it was chosen for the default engine it is leaving', async () => {
        given({ launchMode: 'bypassPermissions' });
        assert.equal(store.config.load().master.launchModeEngine ?? null, null, 'the fixture has no engine recorded');
        const { status, data } = await request(server, 'POST', '/api/setup/complete', { defaultEngine: 'codex' });
        assert.equal(status, 200);
        const config = store.config.load();
        assert.equal(config.master.launchMode, 'default');
        assert.equal(config.master.launchModeEngine, null);
        assert.ok(data.warnings.some((w) => /Bypass was chosen for Claude Code and does not carry to Codex/.test(w)));
        assert.equal(resetLines().length, 1);
      });

      it('resets the mode and keeps every other stored field of the Master, its API token included (#4013)', async () => {
        const kept = {
          accessLevel: 'write', apiTokenEnabled: true, apiToken: 'made-up-master-token', fleetProvisioningEnabled: true,
          lifecycleGeneration: 4, lifecycleUpdatedAt: '2026-01-01T00:00:00.000Z', lifecycleUpdatedBy: 'operator'
        };
        given({ ...kept, launchMode: 'bypassPermissions', launchModeEngine: 'claude' });
        const { status } = await request(server, 'POST', '/api/setup/complete', { defaultEngine: 'codex' });
        assert.equal(status, 200);
        const stored = store.config.load().master;
        assert.equal(stored.launchMode, 'default', 'the reset still happens');
        assert.equal(stored.launchModeEngine, null);
        assert.deepEqual(Object.fromEntries(Object.keys(kept).map((key) => [key, stored[key]])), kept);
      });

      it('does not touch a pinned Master', async () => {
        given({ engine: 'claude', launchMode: 'bypassPermissions', launchModeEngine: 'claude' });
        const { status, data } = await request(server, 'POST', '/api/setup/complete', { defaultEngine: 'codex' });
        assert.equal(status, 200);
        const config = store.config.load();
        assert.equal(config.defaultEngine, 'codex');
        assert.equal(config.master.engine, 'claude');
        assert.equal(config.master.launchMode, 'bypassPermissions');
        assert.equal(config.master.launchModeEngine, 'claude');
        assert.ok(!data.warnings.some((w) => /launch mode/.test(w)));
        assert.equal(resetLines().length, 0);
      });

      it('does not touch the mode when the default engine is sent unchanged, or not sent', async () => {
        for (const body of [{ defaultEngine: 'claude' }, { chimeEnabled: true }]) {
          given({ launchMode: 'bypassPermissions', launchModeEngine: 'claude' });
          const { status, data } = await request(server, 'POST', '/api/setup/complete', body);
          assert.equal(status, 200, JSON.stringify(body));
          const config = store.config.load();
          assert.equal(config.master.launchMode, 'bypassPermissions', JSON.stringify(body));
          assert.equal(config.master.launchModeEngine, 'claude');
          assert.ok(!data.warnings.some((w) => /launch mode/.test(w)));
        }
        assert.equal(resetLines().length, 0);
      });

      it('keeps a mode already recorded for the engine the default becomes', async () => {
        given({ launchMode: 'fullAuto', launchModeEngine: 'codex' });
        const { status, data } = await request(server, 'POST', '/api/setup/complete', { defaultEngine: 'codex' });
        assert.equal(status, 200);
        const config = store.config.load();
        assert.equal(config.master.launchMode, 'fullAuto');
        assert.equal(config.master.launchModeEngine, 'codex');
        assert.ok(!data.warnings.some((w) => /launch mode/.test(w)));
      });

      it('leaves a default mode as it is, with nothing to say', async () => {
        given({});
        const { status, data } = await request(server, 'POST', '/api/setup/complete', { defaultEngine: 'codex' });
        assert.equal(status, 200);
        assert.equal(store.config.load().master.launchMode, 'default');
        assert.ok(!data.warnings.some((w) => /launch mode/.test(w)));
        assert.equal(resetLines().length, 0);
      });

      it('stores nothing and resets nothing when the request is refused', async () => {
        given({ launchMode: 'bypassPermissions', launchModeEngine: 'claude' });
        const { status } = await request(server, 'POST', '/api/setup/complete', {
          defaultEngine: 'codex', httpsEnabled: true, httpsCertPath: '/nonexistent/cert.pem'
        });
        assert.equal(status, 400);
        const config = store.config.load();
        assert.equal(config.defaultEngine, 'claude');
        assert.equal(config.master.launchMode, 'bypassPermissions');
        assert.equal(resetLines().length, 0, 'a reset that was not stored is not logged');
      });
    });
  });
});
